/**
 * A stop that lands while a workflow is repairing a failed step: the run is reported as
 * stopped (not as a plain failure), and the step counts as having reached its tool when any
 * attempt (the first try or a patched one) called it, so she says it may have partly happened.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { WorkflowRunner } from "../src/core/workflowRunner.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

async function setup(preCheckPath?: string): Promise<{
  recorder: WorkflowRecorder;
  dataDir: string;
  wsDir: string;
  specId: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "astra-stop-repair-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const wsDir = join(root, "ws");
  await mkdir(dataDir, { recursive: true });
  await mkdir(wsDir, { recursive: true });
  const recorder = new WorkflowRecorder({ dataDir });
  await recorder.startRecording({ name: "Press it", requiredCapabilities: ["ui.inspect"] });
  await recorder.recordStep({
    id: "press",
    tier: "accessibility",
    selector: "btn:OldLabel",
    capability: "ui.inspect",
    ...(preCheckPath
      ? { preCheck: { kind: "file_exists", path: join(wsDir, preCheckPath), expected: true } }
      : {}),
  });
  const spec = await recorder.stopRecording();
  await recorder.save(spec);
  return { recorder, dataDir, wsDir, specId: spec.id };
}

describe("a stop during a workflow's repair", () => {
  it("is reported as stopped when it lands while the patched step runs", async () => {
    const { recorder, dataDir, wsDir, specId } = await setup();
    const stop = new AbortController();
    const runner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      recorder,
      maxRepairAttempts: 2,
      stepExecutor: async ({ step }) => {
        if (String(step.selector) === "btn:OldLabel") {
          return { ok: false, error: "selector drifted" };
        }
        // The patched step's tool honours the stop: it gives up mid-run.
        stop.abort(new Error("he said stop"));
        return { ok: false, error: "Stopped: he said stop" };
      },
      repairModel: async () => ({ selector: "btn:NewLabel" }),
      approveRepair: () => true,
    });
    const res = await runner.execute(specId, {}, { signal: stop.signal });
    expect(res.ok).toBe(false);
    expect(res.cancelled).toBe(true);
    expect(res.stepResults[0]).toMatchObject({ cancelled: true, reachedTool: true });
  });

  it("knows a patched step ran even when the first try never reached the tool", async () => {
    const { recorder, dataDir, wsDir, specId } = await setup("ready.flag");
    const stop = new AbortController();
    let repairs = 0;
    const runner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      recorder,
      maxRepairAttempts: 2,
      // Reached only once the flag exists, by the patched step: it runs and still fails.
      stepExecutor: async () => ({ ok: false, error: "still not there" }),
      repairModel: async () => {
        repairs += 1;
        if (repairs === 1) {
          // The first try failed its pre-check, before the tool; now the patched step passes it.
          await writeFile(join(wsDir, "ready.flag"), "x");
          return { selector: "btn:NewLabel" };
        }
        // He says stop while the second repair is being worked out.
        stop.abort(new Error("he said stop"));
        throw new Error("Stopped: he said stop");
      },
      approveRepair: () => true,
    });
    const res = await runner.execute(specId, {}, { signal: stop.signal });
    expect(repairs).toBe(2);
    expect(res.cancelled).toBe(true);
    expect(res.stepResults[0]).toMatchObject({ cancelled: true, reachedTool: true });
  });
});
