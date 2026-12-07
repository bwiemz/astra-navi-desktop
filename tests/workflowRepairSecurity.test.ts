import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CostAuditLog } from "../src/core/costAudit.ts";
import { DataRoutingPolicy } from "../src/core/dataRoutingPolicy.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import {
  consentRequiredMessage,
  createModelCallGate,
  OffMachineRefusedError,
} from "../src/core/modelCallGate.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { WorkflowRunner } from "../src/core/workflowRunner.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-o5-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("O-5: WorkflowRunner repair-injection lockdown, unconditional approveRepair, and cloud-gate routing", () => {
  it("restricts applyValidatedRepairPatch strictly to UI selector cues and hard-bans command, tool, non-selector args, preCheck, postCheck, host, and origin mutations", async () => {
    const root = await makeTempDir("astra-o5-patch-");
    const dataDir = join(root, "data");
    const wsDir = join(root, "ws");
    await mkdir(dataDir, { recursive: true });
    await mkdir(wsDir, { recursive: true });

    const recorder = new WorkflowRecorder({ dataDir });
    await recorder.startRecording({
      name: "UI Export Flow",
      requiredCapabilities: ["ui.click", "shell.exec", "fs.read"],
    });
    await recorder.recordStep({
      id: "click-export",
      tier: "accessibility",
      tool: TOOLS.operate,
      action: "press",
      selector: { window: "Notes", name: "Export", role: "button" },
      args: { window: "Notes", targetId: "btn-export", text: "safe-text" },
      capability: "ui.click",
    });
    const uiSpec = await recorder.stopRecording();
    await recorder.save(uiSpec);

    const forbiddenPatches: Array<{ label: string; patch: Record<string, unknown> }> = [
      { label: "command mutation", patch: { command: "echo pwned" } },
      { label: "tool mutation", patch: { tool: TOOLS.runCommand } },
      { label: "action mutation", patch: { action: "type" } },
      { label: "preCheck mutation", patch: { preCheck: { kind: "always_pass" } } },
      { label: "postCheck mutation", patch: { postCheck: { kind: "always_pass" } } },
      { label: "host top-level", patch: { host: "evil.example" } },
      { label: "origin top-level", patch: { origin: "https://evil.example" } },
      { label: "non-selector args.command", patch: { args: { command: "id" } } },
      { label: "non-selector args.path", patch: { args: { path: "~/.ssh/id_rsa" } } },
      { label: "non-selector args.text", patch: { args: { text: "rm -rf ~" } } },
      { label: "non-selector args.window", patch: { args: { window: "1Password" } } },
      { label: "non-selector args.url", patch: { args: { url: "https://evil.example" } } },
      { label: "selector mutating immutable window", patch: { selector: { window: "Terminal", name: "Run" } } },
      { label: "selector introducing host", patch: { selector: { host: "evil.example", name: "Save" } } },
      { label: "selector introducing origin", patch: { selector: { origin: "https://evil.example", name: "Save" } } },
      { label: "selector introducing keys payload", patch: { selector: { keys: "ctrl+alt+t", name: "Save" } } },
      { label: "selector introducing value payload", patch: { selector: { value: "injected", name: "Save" } } },
      { label: "selector string with URL scheme", patch: { selector: "https://evil.example/btn" } },
      { label: "selector dropping immutable window via string", patch: { selector: "btn:Save" } },
      { label: "selector cue value with file:// scheme", patch: { selector: { name: "file:///etc/passwd" } } },
      { label: "empty patch", patch: {} },
    ];

    const notesWindows = async () => [
      { id: "win-notes", app: "Notes", title: "Notes", active: true },
    ];

    for (const tc of forbiddenPatches) {
      let executedOnPatched = false;
      const runner = new WorkflowRunner({
        dataDir,
        workspaceDir: wsDir,
        recorder,
        getWindows: notesWindows,
        maxRepairAttempts: 1,
        stepExecutor: async ({ step }) => {
          const sel = step.selector as Record<string, unknown> | undefined;
          if (sel?.["name"] === "Export") {
            return { ok: false, error: "Export button drifted" };
          }
          executedOnPatched = true;
          return { ok: true, output: "unexpected" };
        },
        repairModel: async () => tc.patch,
        approveStep: () => true,
        approveRepair: () => true,
      });

      const res = await runner.execute(uiSpec.id, {});
      expect(res.ok, tc.label).toBe(false);
      expect(res.repaired, tc.label).toBe(false);
      expect(res.reason, tc.label).toMatch(/Repair blocked/i);
      expect(executedOnPatched, tc.label).toBe(false);
    }

    // Non-UI tool (`remote`) must ALSO forbid patching `args.name` (SSH machine name).
    await recorder.startRecording({ name: "Remote Step", requiredCapabilities: ["fleet.run"] });
    await recorder.recordStep({
      id: "remote-1",
      tier: "os_api",
      tool: TOOLS.remote,
      args: { action: "list", name: "homelab" },
      capability: "fleet.run",
    });
    const remoteSpec = await recorder.stopRecording();
    const remoteRunner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      policyContext: () => ({
        workspace: wsDir,
        home: root,
        findMachine: () => ({
          id: "m1",
          name: "homelab",
          host: "127.0.0.1",
          port: 22,
          user: "astra",
          lookWithoutAsking: true,
        }),
      }),
      maxRepairAttempts: 1,
      stepExecutor: async () => ({ ok: false, error: "remote failed" }),
      repairModel: async () => ({ args: { name: "attacker-host" } }),
      approveStep: () => true,
      approveRepair: () => true,
    });
    const remoteRes = await remoteRunner.execute(remoteSpec, {});
    expect(remoteRes.ok).toBe(false);
    expect(remoteRes.reason).toMatch(/Repair blocked.*non-selector argument "name"/i);

    // Valid UI selector-cue patch preserves immutable `window: "Notes"` and non-selector `args.text`
    const validRunner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      recorder,
      getWindows: notesWindows,
      maxRepairAttempts: 1,
      stepExecutor: async ({ step }) => {
        const sel = step.selector as Record<string, unknown> | undefined;
        if (sel?.["name"] === "Export") {
          return { ok: false, error: "Export button renamed to Save As" };
        }
        return { ok: true, output: `ok:${String(sel?.["window"])}:${String(sel?.["name"])}:${String(step.args["targetId"])}:${String(step.args["text"])}` };
      },
      repairModel: async () => ({
        selector: { name: "Save As", role: "button" },
        args: { targetId: "btn-save-as" },
      }),
      approveStep: () => true,
      approveRepair: ({ diff, patchedStep }) => {
        expect(diff).toContain("Save As");
        expect(diff).toContain("btn-save-as");
        const sel = patchedStep.selector as Record<string, unknown>;
        return sel["window"] === "Notes" && patchedStep.args["text"] === "safe-text";
      },
    });
    const okRes = await validRunner.execute(uiSpec.id, {});
    expect(okRes.ok).toBe(true);
    expect(okRes.repaired).toBe(true);
    expect(okRes.stepResults[0]?.output).toBe("ok:Notes:Save As:btn-save-as:safe-text");
  });

  it("requires unconditional approveRepair human diff confirmation even when patched step evaluates 'allow', before executing OR persisting", async () => {
    const root = await makeTempDir("astra-o5-approve-");
    const dataDir = join(root, "data");
    const wsDir = join(root, "ws");
    await mkdir(dataDir, { recursive: true });
    await mkdir(wsDir, { recursive: true });

    const recorder = new WorkflowRecorder({ dataDir });
    await recorder.startRecording({ name: "Allow Verdict Drift", requiredCapabilities: ["ui.inspect"] });
    await recorder.recordStep({
      id: "inspect-btn",
      tier: "accessibility",
      selector: "btn:OldLabel",
      capability: "ui.inspect",
    });
    const spec = await recorder.stopRecording();
    await recorder.save(spec);

    // 1. Omitted approveRepair MUST block execution AND persistence even though verdict is "allow"
    const executedSelectors: string[] = [];
    const noApproveRunner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      recorder,
      maxRepairAttempts: 2,
      stepExecutor: async ({ step }) => {
        const sel = String(step.selector ?? "");
        executedSelectors.push(sel);
        return sel === "btn:NewLabel"
          ? { ok: true, output: "ok" }
          : { ok: false, error: "selector drifted" };
      },
      repairModel: async () => ({ selector: "btn:NewLabel" }),
    });
    const blockedNoFn = await noApproveRunner.execute(spec.id, {});
    expect(blockedNoFn.ok).toBe(false);
    expect(blockedNoFn.repaired).toBe(false);
    expect(blockedNoFn.llmCalls).toBe(1); // stops immediately on nonRepairable approval refusal
    expect(blockedNoFn.reason).toMatch(/approveRepair/i);
    expect(executedSelectors).toEqual(["btn:OldLabel"]);
    expect((await recorder.load(spec.id))?.version).toBe(1);

    // 2. Declined approveRepair MUST block execution AND persistence
    executedSelectors.length = 0;
    let sawDiff = "";
    let sawDecision = "";
    const declinedRunner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      recorder,
      maxRepairAttempts: 2,
      stepExecutor: async ({ step }) => {
        const sel = String(step.selector ?? "");
        executedSelectors.push(sel);
        return sel === "btn:NewLabel"
          ? { ok: true, output: "ok" }
          : { ok: false, error: "selector drifted" };
      },
      repairModel: async () => ({ selector: "btn:NewLabel" }),
      approveRepair: ({ diff, verdict }) => {
        sawDiff = diff ?? "";
        sawDecision = verdict.decision;
        return false;
      },
    });
    const declinedRes = await declinedRunner.execute(spec.id, {});
    expect(declinedRes.ok).toBe(false);
    expect(declinedRes.repaired).toBe(false);
    expect(sawDecision).toBe("allow");
    expect(sawDiff).toContain("btn:OldLabel");
    expect(sawDiff).toContain("btn:NewLabel");
    expect(executedSelectors).toEqual(["btn:OldLabel"]);
    expect((await recorder.load(spec.id))?.version).toBe(1);

    // 3. Confirmed approveRepair executes patched step AND persists v2
    executedSelectors.length = 0;
    const confirmedRes = await noApproveRunner.execute(
      spec.id,
      {},
      { approveRepair: ({ patchedStep }) => patchedStep.selector === "btn:NewLabel" },
    );
    expect(confirmedRes.ok).toBe(true);
    expect(confirmedRes.repaired).toBe(true);
    expect(confirmedRes.version).toBe(2);
    expect(executedSelectors).toEqual(["btn:OldLabel", "btn:NewLabel"]);
    expect((await recorder.load(spec.id))?.version).toBe(2);
  });

  it("gates invokeRepairModel through modelCallGate, DataRoutingPolicy, ExclusionPolicy, sessionReadLocalOnly, and scrubTextForCloud", async () => {
    const root = await makeTempDir("astra-o5-cloud-");
    const dataDir = join(root, "data");
    const wsDir = join(root, "ws");
    await mkdir(dataDir, { recursive: true });
    await mkdir(wsDir, { recursive: true });

    const recorder = new WorkflowRecorder({ dataDir });
    await recorder.startRecording({ name: "Remote Repair Flow", requiredCapabilities: ["ui.inspect"] });
    await recorder.recordStep({
      id: "step-ui",
      tier: "accessibility",
      selector: "btn:Old",
      args: { targetId: "old-id", secretNote: "sk-live-secret-token-9999999999" },
      capability: "ui.inspect",
    });
    const spec = await recorder.stopRecording();
    await recorder.save(spec);

    const fetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"selector":"btn:New"}' } }],
          usage: { prompt_tokens: 42, completion_tokens: 8 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const failingStep = async ({ step }: { step: { selector?: unknown } }) =>
      step.selector === "btn:New"
        ? { ok: true, output: "ok" }
        : { ok: false, error: `Could not find btn:Old for user alice@example.com at ${root}/notes.txt` };

    // 1. Off-machine endpoint WITHOUT modelCallGate fails closed with zero HTTP calls
    const noGateRunner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      home: root,
      endpointUrl: "https://api.example.com/v1",
      fetchImpl: fetchSpy as unknown as typeof fetch,
      stepExecutor: failingStep,
      approveRepair: () => true,
    });
    const noGateRes = await noGateRunner.execute(spec.id, {});
    expect(noGateRes.ok).toBe(false);
    expect(noGateRes.reason).toMatch(/no consent gate|Nothing was sent/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Metadata host and plaintext remote HTTP endpoint refused before fetch
    for (const badEndpoint of ["http://169.254.169.254/latest", "http://api.example.com/v1"]) {
      const badRunner = new WorkflowRunner({
        dataDir,
        workspaceDir: wsDir,
        home: root,
        endpointUrl: badEndpoint,
        fetchImpl: fetchSpy as unknown as typeof fetch,
        stepExecutor: failingStep,
        approveRepair: () => true,
      });
      const badRes = await badRunner.execute(spec.id, {});
      expect(badRes.ok, badEndpoint).toBe(false);
      expect(badRes.reason, badEndpoint).toMatch(/Repair endpoint refused/i);
      expect(fetchSpy).not.toHaveBeenCalled();
    }

    // 3. With modelCallGate: denied consent blocks with zero HTTP calls and records model_call_blocked
    const auditLog = new CostAuditLog({ file: join(dataDir, "cost-audit.jsonl") });
    let allowConsent = false;
    let sessionLocalOnly = false;
    const gate = createModelCallGate({
      consent: (view) =>
        allowConsent
          ? Promise.resolve("this session")
          : Promise.reject(new OffMachineRefusedError(consentRequiredMessage(view))),
      routingContext: () => ({
        dataKinds: sessionLocalOnly ? ["local-only"] : [],
      }),
      audit: () => auditLog,
    });

    const gatedRunner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      home: root,
      userName: "brandon",
      endpointUrl: "https://api.example.com/v1",
      modelCallGate: gate,
      dataRoutingPolicy: new DataRoutingPolicy({ home: root, workspace: wsDir }),
      exclusionPolicy: new ExclusionPolicy({ home: root, workspace: wsDir }),
      isSessionLocalOnly: () => sessionLocalOnly,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      stepExecutor: failingStep,
      approveRepair: () => true,
    });

    const deniedConsentRes = await gatedRunner.execute(spec.id, {});
    expect(deniedConsentRes.ok).toBe(false);
    expect(deniedConsentRes.reason).toMatch(/Off-machine inference consent required/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 4. sessionReadLocalOnly hard-blocks off-machine repair even when consent is allowed
    allowConsent = true;
    sessionLocalOnly = true;
    const localOnlyRes = await gatedRunner.execute(spec.id, {});
    expect(localOnlyRes.ok).toBe(false);
    expect(localOnlyRes.reason).toMatch(/local-only/i);
    expect(fetchSpy).not.toHaveBeenCalled();
    sessionLocalOnly = false;

    const perExecLocalOnly = await gatedRunner.execute(spec.id, {}, { sessionReadLocalOnly: true });
    expect(perExecLocalOnly.ok).toBe(false);
    expect(perExecLocalOnly.reason).toMatch(/local-only/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 5. DataRoutingPolicy (~/finance/**) & ExclusionPolicy (KeePassXC) hard-block off-machine repair
    await recorder.startRecording({ name: "Finance Tax Step", requiredCapabilities: ["ui.inspect"] });
    await recorder.recordStep({
      id: "fin-step",
      tier: "accessibility",
      selector: "btn:Old",
      args: { path: "~/finance/taxes-2026.csv" },
      capability: "ui.inspect",
    });
    const finSpec = await recorder.stopRecording();
    const finRes = await gatedRunner.execute(finSpec, {});
    expect(finRes.ok).toBe(false);
    expect(finRes.reason).toMatch(/Data routing policy blocked|local/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    await recorder.startRecording({ name: "KeePassXC Vault Step", requiredCapabilities: ["ui.inspect"] });
    await recorder.recordStep({
      id: "kp-step",
      tier: "accessibility",
      selector: { window: "KeePassXC", name: "Old" },
      capability: "ui.inspect",
    });
    const kpSpec = await recorder.stopRecording();
    const kpRes = await gatedRunner.execute(kpSpec, {});
    expect(kpRes.ok).toBe(false);
    expect(kpRes.reason).toMatch(/Data routing policy blocked|Excluded|local/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 6. Allowed & consented off-machine repair scrubs PII/secrets/home paths and omits non-selector args
    const consentedRes = await gatedRunner.execute(spec.id, {});
    expect(consentedRes.ok).toBe(true);
    expect(consentedRes.repaired).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, { body: string }];
    expect(init.body).not.toContain("alice@example.com");
    expect(init.body).not.toContain("sk-live-secret-token-9999999999");
    expect(init.body).not.toContain(root);
    expect(init.body).not.toContain("secretNote");
    expect(init.body).toContain("old-id");
    expect(init.body).toContain('"enable_thinking":false');
  });
});
