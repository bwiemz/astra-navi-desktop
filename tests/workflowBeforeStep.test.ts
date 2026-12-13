import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowRunner } from "../src/core/workflowRunner.ts";
import { WorkflowRecorder, type WorkflowSpec } from "../src/core/workflowRecorder.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface Rig {
  recorder: WorkflowRecorder;
  dataDir: string;
  wsDir: string;
}

async function makeRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-before-step-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const wsDir = join(root, "ws");
  await mkdir(dataDir, { recursive: true });
  await mkdir(wsDir, { recursive: true });
  return { recorder: new WorkflowRecorder({ dataDir }), dataDir, wsDir };
}

async function twoStepSpec(recorder: WorkflowRecorder): Promise<WorkflowSpec> {
  await recorder.startRecording({ name: "Two steps", requiredCapabilities: ["ui.inspect"] });
  for (const id of ["first", "second"]) {
    await recorder.recordStep({
      id,
      tier: "accessibility",
      selector: `btn:${id}`,
      capability: "ui.inspect",
    });
  }
  const spec = await recorder.stopRecording();
  await recorder.save(spec);
  return spec;
}

describe("beforeStep: the runner waits for his words before starting new work", () => {
  it("beforeStep is awaited before every step, and a pending one holds the next step", async () => {
    const { recorder, dataDir, wsDir } = await makeRig();
    const spec = await twoStepSpec(recorder);
    const ran: string[] = [];
    const runner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      recorder,
      stepExecutor: async ({ step }) => {
        ran.push(String(step.selector));
        return { ok: true, output: "ok" };
      },
      approveStep: () => true,
    });
    const hold = deferred();
    const seen: number[] = [];
    const done = runner.execute(
      spec.id,
      {},
      {
        beforeStep: async (index) => {
          seen.push(index);
          if (index === 1) await hold.promise;
        },
      },
    );
    await vi.waitFor(() => expect(seen).toEqual([0, 1]), { timeout: 4_000 });
    // Step 0 has finished; step 1 is held.
    expect(ran).toEqual(["btn:first"]);
    hold.resolve();
    const res = await done;
    expect(res.ok).toBe(true);
    expect(ran).toEqual(["btn:first", "btn:second"]);
    expect(seen).toEqual([0, 1]);
  });

  it("an abort while beforeStep waits stops the run before the next step", async () => {
    const { recorder, dataDir, wsDir } = await makeRig();
    const spec = await twoStepSpec(recorder);
    const ran: string[] = [];
    const runner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      recorder,
      stepExecutor: async ({ step }) => {
        ran.push(String(step.selector));
        return { ok: true, output: "ok" };
      },
      approveStep: () => true,
    });
    const hold = deferred();
    const stop = new AbortController();
    const seen: number[] = [];
    const done = runner.execute(
      spec.id,
      {},
      {
        signal: stop.signal,
        beforeStep: async (index) => {
          seen.push(index);
          if (index === 1) await hold.promise;
        },
      },
    );
    await vi.waitFor(() => expect(seen).toEqual([0, 1]), { timeout: 4_000 });
    stop.abort(new Error("he said stop"));
    hold.resolve();
    const res = await done;
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/^Stopped/);
    expect(res.stepResults[1]).toMatchObject({ cancelled: true });
    expect(ran).toEqual(["btn:first"]);
  });

  it("a repair attempt waits for beforeStep", async () => {
    const { recorder, dataDir, wsDir } = await makeRig();
    await recorder.startRecording({ name: "Export flow", requiredCapabilities: ["ui.click"] });
    await recorder.recordStep({
      id: "click-export",
      tier: "accessibility",
      tool: "operate",
      action: "press",
      selector: { window: "Notes", name: "Export", role: "button" },
      args: { window: "Notes", targetId: "btn-export" },
      capability: "ui.click",
    });
    const spec = await recorder.stopRecording();
    await recorder.save(spec);
    const repairModel = vi.fn(async () => ({ selector: { name: "Save As", role: "button" } }));
    const runner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      recorder,
      getWindows: async () => [{ id: "win-notes", app: "Notes", title: "Notes", active: true }],
      maxRepairAttempts: 1,
      stepExecutor: async ({ step }) => {
        const sel = step.selector as Record<string, unknown> | undefined;
        return sel?.["name"] === "Export"
          ? { ok: false, error: "Export button drifted" }
          : { ok: true, output: "ok" };
      },
      repairModel,
      approveStep: () => true,
      approveRepair: () => true,
    });
    const hold = deferred();
    let calls = 0;
    const done = runner.execute(
      spec.id,
      {},
      {
        beforeStep: async (index) => {
          expect(index).toBe(0);
          calls += 1;
          // The step's own top passes; the repair attempt's top waits.
          if (calls === 2) await hold.promise;
        },
      },
    );
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 4_000 });
    // The first try has failed, and the repair model has not been asked.
    expect(repairModel).not.toHaveBeenCalled();
    hold.resolve();
    const res = await done;
    expect(repairModel).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    // The step's top and the attempt's top, never after the failed try.
    expect(calls).toBe(2);
  });
});
