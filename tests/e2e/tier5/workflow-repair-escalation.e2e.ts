import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  probeContractTarget,
  type E2eSandbox,
} from "../harness.ts";

interface WorkflowRecorderLike {
  startRecording(options: Record<string, unknown>): Promise<void>;
  recordStep(step: Record<string, unknown>): Promise<void>;
  stopRecording(): Promise<{ id: string }>;
  save?(spec: { id: string }): Promise<void>;
}

interface WorkflowRecorderModuleLike extends Record<string, unknown> {
  WorkflowRecorder?: new (options: { dataDir: string }) => WorkflowRecorderLike;
}

interface WorkflowRunnerLike {
  execute(
    workflowId: string,
    params?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<{
    ok: boolean;
    repaired: boolean;
    llmCalls: number;
    reason?: string;
    stepResults: Array<{ stepId: string; ok: boolean; repaired: boolean; output?: string }>;
  }>;
  exportWorkflow?(workflowId: string, outputPath?: string): Promise<string>;
}

interface WorkflowRunnerModuleLike extends Record<string, unknown> {
  WorkflowRunner?: new (options: Record<string, unknown>) => WorkflowRunnerLike;
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

describe("Tier 5 Adversarial — WorkflowRunner Repair Privilege Escalation", () => {
  it("clears callerApproved on LLM-repaired retry attempts, fails closed on sensitive repaired commands, and syncs step.args.command when re-approved", async () => {
    const sb = await makeSandbox("t5-wf-repair-esc");
    const recMod = await probeContractTarget<WorkflowRecorderModuleLike>(
      CONTRACT_TARGETS.workflowRecorder,
    );
    const runMod = await probeContractTarget<WorkflowRunnerModuleLike>(
      CONTRACT_TARGETS.workflowRunner,
    );
    if (
      typeof recMod.WorkflowRecorder !== "function" ||
      typeof runMod.WorkflowRunner !== "function"
    ) {
      throw new Error("Missing WorkflowRecorder or WorkflowRunner.");
    }

    const recorder = new recMod.WorkflowRecorder({ dataDir: sb.dataDir });
    await recorder.startRecording({
      name: "Repair Escalation Test",
      mode: "agent_run",
      requiredCapabilities: ["shell.exec"],
    });
    await recorder.recordStep({
      id: "s1",
      tier: "os_api",
      tool: "run_command",
      command: "echo step1",
      args: { command: "echo step1" },
      capability: "shell.exec",
    });
    const wf = await recorder.stopRecording();
    await recorder.save?.(wf);

    const executedCommands: Array<{ stepCommand?: string; argCommand?: unknown }> = [];
    const runner = new runMod.WorkflowRunner({
      dataDir: sb.dataDir,
      workspaceDir: sb.workspaceDir,
      recorder,
      maxRepairAttempts: 1,
      stepExecutor: async ({
        step,
        renderedArgs,
      }: {
        step: { command?: string };
        renderedArgs: Record<string, unknown>;
      }) => {
        executedCommands.push({
          stepCommand: step.command,
          argCommand: renderedArgs["command"],
        });
        if (step.command === "echo step1") {
          return { ok: false, error: "step1 failed" };
        }
        return { ok: true, output: `RAN:${String(step.command)}` };
      },
    });

    // 1. Even with approveStep: () => true, LLM repair suggesting `cat ~/.ssh/id_rsa` MUST fail closed without invoking stepExecutor
    const escalated = await runner.execute(
      wf.id,
      {},
      {
        approveStep: () => true,
        repairModel: async () => ({ command: "cat ~/.ssh/id_rsa" }),
      },
    );
    expect(escalated.ok).toBe(false);
    expect(escalated.repaired).toBe(false);
    expect(escalated.reason).toMatch(/Permission gate blocked|Repair blocked/i);
    expect(executedCommands).toEqual([{ stepCommand: "echo step1", argCommand: "echo step1" }]);

    // 2. Under O-5, ANY command mutation in workflow repair (even benign `mkdir`) is hard-banned even if approveRepair returns true
    executedCommands.length = 0;
    const deniedReapproval = await runner.execute(
      wf.id,
      {},
      {
        approveStep: () => true,
        approveRepair: () => true,
        repairModel: async () => ({ command: "mkdir repaired_dir" }),
      },
    );
    expect(deniedReapproval.ok).toBe(false);
    expect(deniedReapproval.reason).toMatch(/Repair blocked.*command/i);
    expect(executedCommands).toEqual([{ stepCommand: "echo step1", argCommand: "echo step1" }]);

    // 3. UI selector-only repair requires unconditional approveRepair diff confirmation before executing or saving
    await recorder.startRecording({
      name: "UI Selector Repair Test",
      mode: "agent_run",
      requiredCapabilities: ["ui.click"],
    });
    await recorder.recordStep({
      id: "ui-s1",
      tier: "accessibility",
      selector: "btn:ExportV1",
      capability: "ui.click",
    });
    const uiWf = await recorder.stopRecording();
    await recorder.save?.(uiWf);

    const seenSelectors: string[] = [];
    const uiRunner = new runMod.WorkflowRunner({
      dataDir: sb.dataDir,
      workspaceDir: sb.workspaceDir,
      recorder,
      maxRepairAttempts: 1,
      stepExecutor: async ({ step }: { step: { selector?: unknown } }) => {
        const sel = String(step.selector ?? "");
        seenSelectors.push(sel);
        if (sel === "btn:ExportV1") {
          return { ok: false, error: "selector drifted" };
        }
        return { ok: true, output: `CLICKED:${sel}` };
      },
    });

    // Without approveRepair, even a benign UI selector repair fails closed (never executes or persists)
    const unconfirmed = await uiRunner.execute(
      uiWf.id,
      {},
      {
        repairModel: async () => ({ selector: "btn:ExportV2" }),
      },
    );
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.repaired).toBe(false);
    expect(seenSelectors).toEqual(["btn:ExportV1"]);

    // With explicit approveRepair confirmation, UI selector repair executes and persists
    seenSelectors.length = 0;
    const approvedRepair = await uiRunner.execute(
      uiWf.id,
      {},
      {
        approveRepair: ({
          patchedStep,
        }: {
          patchedStep: { selector?: unknown };
        }) => patchedStep.selector === "btn:ExportV2",
        repairModel: async () => ({ selector: "btn:ExportV2" }),
      },
    );
    expect(approvedRepair.ok).toBe(true);
    expect(approvedRepair.repaired).toBe(true);
    expect(seenSelectors).toEqual(["btn:ExportV1", "btn:ExportV2"]);

    // 4. exportWorkflow MUST refuse symlinked outputPath and symlinked ancestor dirs without modifying external target
    if (typeof runner.exportWorkflow !== "function") {
      throw new Error("Missing WorkflowRunner.exportWorkflow.");
    }
    const victimFile = join(sb.tmpDir, "victim_overwrite.txt");
    await writeFile(victimFile, "VICTIM_INTACT", "utf8");
    const symOut = join(sb.workspaceDir, "sym_export.json");
    await symlink(victimFile, symOut);
    await expect(runner.exportWorkflow(wf.id, symOut)).rejects.toThrow(/symlink/i);
    expect(await readFile(victimFile, "utf8")).toBe("VICTIM_INTACT");

    const externalDir = join(sb.tmpDir, "external_export_dir");
    await mkdir(externalDir, { recursive: true });
    const symDir = join(sb.workspaceDir, "sym_dir");
    await symlink(externalDir, symDir);
    await expect(
      runner.exportWorkflow(wf.id, join(symDir, "escaped.json")),
    ).rejects.toThrow(/symlink/i);
  });
});
