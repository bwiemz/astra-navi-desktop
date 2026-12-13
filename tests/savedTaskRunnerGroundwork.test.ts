/**
 * The runner pieces saved tasks stand on: previewing a spec that is not saved yet, approving
 * steps by their content-bound keys only, and removing a saved workflow.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkflowRecorder, type WorkflowSpec } from "../src/core/workflowRecorder.ts";
import { approveStepForKeys, WorkflowRunner } from "../src/core/workflowRunner.ts";

let root: string;
let recorder: WorkflowRecorder;
let runner: WorkflowRunner;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "astra-saved-task-groundwork-"));
  const dataDir = join(root, "data");
  const workspaceDir = join(root, "ws");
  await mkdir(dataDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  recorder = new WorkflowRecorder({ dataDir });
  runner = new WorkflowRunner({
    recorder,
    workspaceDir,
    stepExecutor: async () => ({ ok: true, output: "done" }),
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function recordTwoStepSpec(rec: WorkflowRecorder): Promise<WorkflowSpec> {
  const { spec } = await rec.compileLiveTraceToWorkflow({ name: "Two steps" }, [
    { tool: "run_command", args: { command: "npm test" }, ok: true },
    { tool: "run_command", args: { command: "npm run build" }, ok: true },
  ]);
  return spec;
}

describe("saved task runner groundwork", () => {
  it("previewSpec on an unsaved spec matches preview of the same spec saved", async () => {
    const spec = await recordTwoStepSpec(recorder);
    const before = await runner.previewSpec(spec, {});
    expect(before.steps).toHaveLength(2);
    await recorder.saveNew(spec);
    const after = await runner.preview(spec.id, {});
    const pick = (p: typeof before) =>
      p.steps.map((s) => [s.exactAction, s.decision, s.approvalKey]);
    expect(pick(before)).toEqual(pick(after));
  });

  it("approveStepForKeys allows only listed keys and defers the rest", async () => {
    const fallback = vi.fn(async () => false);
    const approve = approveStepForKeys(["0:step-1@abc"], fallback);
    expect(await approve({ approvalKey: "0:step-1@abc" } as never)).toBe(true);
    expect(await approve({ approvalKey: "1:step-2@def" } as never)).toBe(false);
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it("removeWorkflow deletes a saved workflow and reports unknown ids", async () => {
    const spec = await recordTwoStepSpec(recorder);
    await recorder.saveNew(spec);
    expect(await runner.removeWorkflow(spec.id)).toBe(true);
    expect((await recorder.list()).map((w) => w.id)).not.toContain(spec.id);
    expect(await runner.removeWorkflow(spec.id)).toBe(false);
  });
});
