import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";
import { DurableHtnEngine } from "../src/core/durableHtnEngine.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { buildActionPreview } from "../src/core/riskRules/actionPreview.ts";
import type { DurableHtnSnapshotView } from "../src/shared/v83DurableHtnIpc.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("P1.3 pre-approval proposed diff and exact command preview", () => {
  it("attaches unified diff preview before executing an approval-gated file edit and leaves disk untouched", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-preview-edit-"));
    tempDirs.push(dir);
    const target = join(dir, "config.txt");
    const original = "mode=safe\ntimeout=10\nretries=2\n";
    await writeFile(target, original, "utf8");

    const enc = new EncryptedStore({ dataDir: dir, passphrase: "preview-edit-test-pass" });
    const engine = new DurableHtnEngine({ encryptedStore: enc, dataDir: dir });

    const created = await engine.createMission({
      title: "Preview edit mission",
      goal: "Update timeout on line 2 of config.txt from 10 to 30",
      approvedByUser: true,
      maxDurationMs: 600_000,
      maxTokens: 10_000,
      maxLanCalls: 0,
      maxRetriesPerNode: 1,
      allowedWriteRoots: [dir],
      nodes: [
        {
          nodeId: "edit-cfg",
          title: "Edit config.txt line 2",
          capability: "CodeAct",
          estimatedDurationMs: 60_000,
          irreversibleGate: true,
          scopedInputs: {
            edits: [
              {
                op: "replace_text",
                relativePath: "config.txt",
                find: "timeout=10",
                replace: "timeout=30",
                lineNumber: 2,
              },
            ],
          },
        },
      ],
    });

    let executorRan = false;
    const step = await engine.stepMission(created.missionId, () => {
      executorRan = true;
      return { ok: true, summary: "should not run before approval" };
    });

    expect(executorRan).toBe(false);
    expect(step.state).toBe("AWAITING_USER_APPROVAL");
    expect(step.mission.pendingApprovalNodeId).toBe("edit-cfg");
    const preview = step.mission.pendingApprovalPreview;
    expect(preview).toBeDefined();
    expect(preview?.kind).toBe("file_edit");
    expect(preview?.targetPaths).toEqual(["config.txt"]);
    expect(preview?.unifiedDiff).toContain("-timeout=10");
    expect(preview?.unifiedDiff).toContain("+timeout=30");
    expect(preview?.diffSummary).toContain("config.txt");

    // Disk file must remain untouched prior to approval.
    expect(await readFile(target, "utf8")).toBe(original);
  });

  it("attaches exact command, args, and cwd preview before executing an approval-gated command node", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-preview-cmd-"));
    tempDirs.push(dir);

    const enc = new EncryptedStore({ dataDir: dir, passphrase: "preview-cmd-test-pass" });
    const engine = new DurableHtnEngine({ encryptedStore: enc, dataDir: dir });

    const created = await engine.createMission({
      title: "Preview command mission",
      goal: "Run unit tests in workspace",
      approvedByUser: true,
      maxDurationMs: 600_000,
      maxTokens: 10_000,
      maxLanCalls: 0,
      maxRetriesPerNode: 1,
      allowedWriteRoots: [dir],
      nodes: [
        {
          nodeId: "run-tests",
          title: "Execute npm test",
          capability: "build_fix",
          estimatedDurationMs: 60_000,
          irreversibleGate: true,
          scopedInputs: {
            commandSpec: {
              command: "npm",
              args: ["test", "--", "--run"],
              cwd: dir,
            },
          },
        },
      ],
    });

    let executorRan = false;
    const step = await engine.stepMission(created.missionId, () => {
      executorRan = true;
      return { ok: true, summary: "should not run before approval" };
    });

    expect(executorRan).toBe(false);
    expect(step.state).toBe("AWAITING_USER_APPROVAL");
    const preview = step.mission.pendingApprovalPreview;
    expect(preview).toBeDefined();
    expect(preview?.kind).toBe("command");
    expect(preview?.command).toBe("npm");
    expect(preview?.args).toEqual(["test", "--", "--run"]);
    expect(preview?.cwd).toBe(dir);
    expect(preview?.exactCommandLine).toBe("npm test -- --run");
  });

  it("enriches buildActionPreview with cwd on shell commands and unified diffs on edit_file", () => {
    const cmdPreview = buildActionPreview(
      "run_command",
      { command: "npm test --silent", cwd: "/tmp/example-app" },
      {},
    );
    expect(cmdPreview.previewPayload["cwd"]).toBe("/tmp/example-app");
    expect(cmdPreview.impactCard?.counterfactualDiff).toContain("/tmp/example-app");
    expect(cmdPreview.impactCard?.counterfactualDiff).toContain("npm test --silent");

    const editPreview = buildActionPreview(
      "edit_file",
      {
        path: "src/app.ts",
        oldText: "const retries = 1;\n",
        newText: "const retries = 3;\n",
      },
      {},
    );
    expect(editPreview.impactCard?.counterfactualDiff).toContain("-const retries = 1;");
    expect(editPreview.impactCard?.counterfactualDiff).toContain("+const retries = 3;");
  });

  it("renders exact command and unified diff preview safely before Approve/Reject in durableHtnPanel", async () => {
    const win = new Window();
    const g = globalThis as unknown as { document?: unknown };
    const prevDoc = g.document;
    g.document = win.document;
    try {
      const panelModPath = "../src/renderer/src/mission-control/durableHtnPanel.ts";
      const { renderDurableHtnPanel } = (await import(panelModPath)) as {
        renderDurableHtnPanel: (
          container: unknown,
          snapshot: DurableHtnSnapshotView | null | undefined,
          actions?: unknown,
        ) => void;
      };
      const container = win.document.createElement("div");
      const snapshot: DurableHtnSnapshotView = {
        vaultLocked: false,
        handsOff: false,
        storage: {
          sealedFile: "durable-htn-missions.enc",
          persisted: true,
          sealedBytes: 512,
          missionCount: 1,
          totalSideEffectsLogged: 0,
          totalIdempotencyKeys: 0,
        },
        missions: [
          {
            missionId: "m-preview",
            title: "Safe preview mission",
            goal: "Update config and verify",
            state: "AWAITING_USER_APPROVAL",
            elapsedVirtualMs: 0,
            tokensUsed: 0,
            lanCallsUsed: 0,
            replanCount: 0,
            haltReason: null,
            violationDetail: null,
            envelope: {
              missionId: "m-preview",
              keyId: "k1",
              canonicalSha256Prefix: "abcdef0123456789",
              signatureVerified: true,
              maxDurationMs: 600_000,
              maxTokens: 10_000,
              maxLanCalls: 0,
              maxRetriesPerNode: 1,
              allowedWriteRoots: ["/workspace"],
              thermalGameModeAutoPause: false,
              irreversibilitySuspendGates: true,
            },
            nodes: [
              {
                nodeId: "n1",
                seq: 0,
                title: "Apply config patch",
                capability: "CodeAct",
                estimatedDurationMs: 60_000,
                state: "awaiting_approval",
                retries: 0,
                maxRetries: 1,
                irreversibleGate: true,
                approvalStatus: "pending",
                lastOutputSummary: null,
              },
            ],
            pendingApprovalNodeId: "n1",
            pendingApprovalPreview: {
              kind: "mixed",
              targetPaths: ["config.txt"],
              command: "npm",
              args: ["test"],
              cwd: "/workspace",
              exactCommandLine: "npm test",
              diffSummary: "config.txt: 1 line(s) changed",
              unifiedDiff: "--- a/config.txt\n+++ b/config.txt\n@@ -1,1 +1,1 @@\n-timeout=10\n+timeout=30",
            },
            idempotencyKeyCount: 0,
            sideEffectLedgerCount: 0,
            loopBreakerTriggerCount: 0,
            updatedAtMs: Date.now(),
          },
        ],
        lookaheadCalibration: {
          rollingBrierScore: null,
          sampleCount: 0,
          windowSize: 20,
          threshold: 0.25,
          pruningAutoDisabled: false,
          disableReason: null,
          calibrationConfidence: 1,
        },
        lastLookaheadPreview: null,
        lastSelfTestSummary: null,
        lastUpdatedAtMs: Date.now(),
      };

      renderDurableHtnPanel(container, snapshot, {
        bridge: {
          getSnapshot: async () => snapshot,
          createMission: async () => ({ ok: true, code: "OK", message: "", snapshot }),
          stepMission: async () => ({ ok: true, code: "OK", message: "", snapshot }),
          resolveApproval: async () => ({ ok: true, code: "OK", message: "", snapshot }),
          reconcileMission: async () => ({ ok: true, code: "OK", message: "", snapshot }),
          runLookaheadPreview: async () => ({ ok: true, code: "OK", message: "", snapshot }),
          recordLookaheadOutcome: async () => ({ ok: true, code: "OK", message: "", snapshot }),
          resetLookaheadCalibration: async () => ({ ok: true, code: "OK", message: "", snapshot }),
          runChaosSelfTest: async () => ({ ok: true, code: "OK", message: "", snapshot }),
        },
        setStatus: () => undefined,
        refresh: async () => undefined,
      });

      const previewBox = container.querySelector("#dhtn-approval-preview-m-preview");
      // The question shows the command and the change whole, each in a box of its own.
      const [cmdPre, diffPre] = Array.from(previewBox?.querySelectorAll("pre") ?? []);
      const approveBtn = container.querySelector("#dhtn-approve-gate-m-preview");
      expect(previewBox).not.toBeNull();
      expect(cmdPre?.textContent).toBe("npm test");
      expect(diffPre?.textContent).toContain("-timeout=10");
      expect(diffPre?.textContent).toContain("+timeout=30");
      expect(previewBox?.textContent).toContain("/workspace");
      // Ensure preview box precedes the Approve button in DOM order.
      expect(Boolean(previewBox && approveBtn && (previewBox.compareDocumentPosition(approveBtn) & 4))).toBe(true);
    } finally {
      g.document = prevDoc;
      void win.close();
    }
  });
});
