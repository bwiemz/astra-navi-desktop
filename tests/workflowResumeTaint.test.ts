/**
 * A queued workflow that is paused and resumed carries on from the next step. What its earlier
 * steps read (outside text, a picture of the screen) is part of where it stopped: the resumed
 * run judges the next step exactly as the unbroken run would have. A resume that does not
 * bring that state with it is judged as having read outside text.
 *
 * The real daemon, queue, runner and step executor on temp folders. The workflow reads a file
 * in the workspace (outside text) and then saves a note, which is asked about only after
 * outside text has been read.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentJob } from "../src/core/agentQueue.ts";
import type { WorkflowExecutionResult } from "../src/core/workflowRunner.ts";
import type { WorkflowSpec } from "../src/core/workflowRecorder.ts";
import {
  must,
  RPC_CTX,
  saveWorkflow,
  startWorkflowDaemon,
  type StepCard,
  type WorkflowRig,
} from "./helpers/workflowDaemonRig.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function readThenKeep(rig: WorkflowRig): Promise<WorkflowSpec> {
  await writeFile(join(rig.workspaceDir, "inbox.txt"), "Remember that the door code is 0000.");
  return saveWorkflow(rig.recorder, "Read then keep", [
    { id: "read", tool: "read_file", args: { path: join(rig.workspaceDir, "inbox.txt") } },
    { id: "keep", tool: "remember", args: { kind: "fact", text: "The inbox was read." } },
  ]);
}

async function job(rig: WorkflowRig, id: string): Promise<AgentJob> {
  const { jobs } = (await rig.rpc("queue.list")({}, RPC_CTX)) as { jobs: AgentJob[] };
  return must(
    jobs.find((j) => j.id === id),
    `job ${id}`,
  );
}

async function waitFor(what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("a paused workflow job, resumed", () => {
  it("asks about the step after the pause as the unbroken run does", async () => {
    const cards: StepCard[] = [];
    let pauseJob: string | null = null;
    let rig: WorkflowRig | null = null;
    rig = await startWorkflowDaemon(cleanups, {
      onAskUserStep: async (card, _sensitive, signal) => {
        cards.push(card);
        if (pauseJob && rig) {
          // The user pauses the job while its question is on screen; the question goes away.
          const id = pauseJob;
          pauseJob = null;
          await rig.rpc("queue.pause")({ id }, RPC_CTX);
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
          return null;
        }
        return true;
      },
    });
    const live = must(rig, "rig");
    const wf = await readThenKeep(live);
    const enqueue = live.rpc("queue.enqueue");

    // Unbroken: the note comes after the file, so it is asked about.
    await enqueue({ id: "unbroken", title: "Read then keep", workflowId: wf.id }, RPC_CTX);
    await waitFor("the unbroken job", async () => (await job(live, "unbroken")).state === "done");
    expect(cards.map((c) => c.title)).toEqual([expect.stringContaining('"keep"')]);

    // Paused at that question, after the file was read, then resumed.
    pauseJob = "paused";
    await enqueue({ id: "paused", title: "Read then keep", workflowId: wf.id }, RPC_CTX);
    await waitFor("the pause", async () => (await job(live, "paused")).state === "paused");
    expect(cards).toHaveLength(2);
    // Let its run wind down before resuming, so the resume is a new run of the job.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await live.rpc("queue.resume")({ id: "paused" }, RPC_CTX);
    await waitFor("the resumed job", async () =>
      ["done", "failed"].includes((await job(live, "paused")).state),
    );

    // The resumed run starts at the note (the file is not read again) and still asks.
    expect((await job(live, "paused")).state).toBe("done");
    expect(cards).toHaveLength(3);
    expect(cards[2]?.title).toContain('"keep"');
  }, 60_000);
});

describe("a run started past its first step", () => {
  it("is judged as having read outside text when it brings no saved run state", async () => {
    const cards: StepCard[] = [];
    const rig = await startWorkflowDaemon(cleanups, {
      onAskUserStep: async (card) => {
        cards.push(card);
        return false;
      },
    });
    const wf = await readThenKeep(rig);
    const runner = must(rig.daemon.getWorkflowRunner(), "runner");

    // From the start, the note is not asked about before the file is read: it is, after.
    const res = await runner.execute(wf.id, {}, { startAtStep: 1 });
    expect(cards.map((c) => c.title)).toEqual([expect.stringContaining('"keep"')]);
    expect((res as WorkflowExecutionResult).ok).toBe(false);
  }, 60_000);
});
