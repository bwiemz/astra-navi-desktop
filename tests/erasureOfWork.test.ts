import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentQueueManager } from "../src/core/agentQueue.ts";
import { addToDeckLog, deckLogWords, readDeckLog } from "../src/core/deckLog.ts";
import { DurableExecutionStore } from "../src/core/durableCheckpoints.ts";
import { erasedHolding } from "../src/core/erasureLiveSurfaces.ts";
import { reportsHolding, ResearchDesk, type ResearchJob } from "../src/core/research.ts";
import { ERASED_FROM_RESULT, EVERYTHING, type Erased } from "../src/core/wordsKept.ts";

/**
 * What an erase and "Forget our conversations" reach of the work that goes on beside the talk:
 * jobs in the queue, runs of workflows, research, and the log she keeps for him.
 */

const GONE = "Marten Holt";
const HOLT = ((): Erased => {
  const erased = erasedHolding([GONE]);
  if (!erased) throw new Error("no words");
  return erased;
})();
const SINCE = (ms: number): Erased => ({ ...EVERYTHING, since: ms });

const dirs: string[] = [];
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function folder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-erased-work-"));
  dirs.push(dir);
  return dir;
}

interface Gate {
  readonly opened: Promise<void>;
  open(): void;
}
function gate(): Gate {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

const until = (what: () => unknown): Promise<unknown> =>
  vi.waitFor(() => expect(what()).toBeTruthy(), { timeout: 10_000 });

describe("the jobs in her queue", () => {
  async function queueWith(options: { maxConcurrency?: number } = {}): Promise<{
    queue: AgentQueueManager;
    store: DurableExecutionStore;
    onDisk: () => Promise<string>;
    stateOf: (id: string) => string | undefined;
  }> {
    const file = join(await folder(), "durable-execution.json");
    const store = new DurableExecutionStore({ statePath: file });
    const queue = new AgentQueueManager({ durableStore: store, maxConcurrency: 4, ...options });
    cleanups.push(() => queue.dispose());
    return {
      queue,
      store,
      onDisk: async () => {
        await queue.flush();
        return readFile(file, "utf8");
      },
      stateOf: (id) => queue.listSync().find((job) => job.id === id)?.state,
    };
  }

  it("an erase takes one that is done, one that waits and one that runs, and leaves the others", async () => {
    const { queue, onDisk, stateOf } = await queueWith();
    const running = gate();
    let stopped = false;
    await queue.enqueue({ id: "done", title: "Write", run: () => Promise.resolve(`To ${GONE}.`) });
    await queue.enqueue({ id: "waits", title: `Ask ${GONE}`, requiresApproval: true });
    await queue.enqueue({
      id: "runs",
      title: "Look it up",
      payload: { note: { deep: [GONE] } },
      run: async ({ signal }) => {
        signal.addEventListener("abort", () => (stopped = true));
        await running.opened;
        return `${GONE} lives in Oslo.`;
      },
    });
    await queue.enqueue({ id: "other", title: "Water it", run: () => Promise.resolve("Fine.") });
    await until(() => stateOf("done") === "done" && stateOf("other") === "done");
    expect(await onDisk()).toContain(GONE);
    expect(await queue.talkWords.find(HOLT)).toHaveLength(3);

    queue.talkWords.stop?.(HOLT);
    expect(stopped).toBe(true);
    expect(await queue.talkWords.drop(HOLT)).toMatchObject({ dropped: 3 });
    expect(queue.listSync().map(({ id }) => id)).toEqual(["other"]);
    expect(await onDisk()).not.toContain(GONE);

    // Its run comes back only now, with the name.
    running.open();
    await new Promise((later) => setTimeout(later, 20));
    expect(queue.listSync().map(({ id }) => id)).toEqual(["other"]);
    expect(await onDisk()).not.toContain(GONE);
    expect(await onDisk()).toContain("Water it");
  });

  it("a job that had nothing of it, and comes back with it, keeps the rest and says what is left out", async () => {
    const { queue, onDisk, stateOf } = await queueWith();
    const running = gate();
    const job = (id: string, says: () => string) =>
      queue.enqueue({
        id,
        title: `Read ${id}`,
        run: async ({ recordVerifiedOutcome }) => {
          await running.opened;
          await recordVerifiedOutcome({ kind: "mail", status: "verified_done", summary: says() });
          return says();
        },
      });
    await job("mail", () => `A letter of ${GONE}.`);
    await job("news", () => "It rains.");
    await job("fails", () => {
      throw new Error(`${GONE} was not at home.`);
    });
    await until(() => stateOf("fails") === "running");
    expect(await queue.talkWords.drop(HOLT)).toMatchObject({ dropped: 0 });
    running.open();
    await until(() => stateOf("mail") === "done" && stateOf("fails") === "failed");
    await until(() => stateOf("news") === "done");
    const byId = new Map(queue.listSync().map((one) => [one.id, one]));
    expect(byId.get("mail")).toMatchObject({ note: ERASED_FROM_RESULT, title: "Read mail" });
    expect(byId.get("mail")?.output).toBeUndefined();
    expect(byId.get("fails")?.error).toBe(ERASED_FROM_RESULT);
    expect(byId.get("news")).toMatchObject({ output: "It rains." });
    expect(byId.get("news")?.note).toBeUndefined();
    expect(await onDisk()).not.toContain(GONE);

    // What is done for him after the erase may name him again.
    await queue.enqueue({ id: "new", title: "New", run: () => Promise.resolve(`Met ${GONE}.`) });
    await until(() => stateOf("new") === "done");
    expect(queue.listSync().find(({ id }) => id === "new")?.output).toBe(`Met ${GONE}.`);
  });

  it("a job that is stopped keeps its place until its run has ended", async () => {
    const { queue, stateOf } = await queueWith({ maxConcurrency: 1 });
    const running = gate();
    await queue.enqueue({ id: "runs", title: `Ask ${GONE}`, run: () => running.opened });
    await queue.enqueue({ id: "next", title: "Next", run: () => Promise.resolve("Fine.") });
    await until(() => stateOf("runs") === "running");
    await queue.talkWords.drop(HOLT);
    await new Promise((later) => setTimeout(later, 20));
    expect(stateOf("next")).toBe("queued");
    running.open();
    await until(() => stateOf("next") === "done");
  });

  it("while its file is busy the erase fails, holds nothing of it any more, and can be done again", async () => {
    const { queue, store, onDisk } = await queueWith();
    const saved = new Promise<void>((resolve) => {
      queue.onEvent(({ type }) => {
        if (type === "done") resolve();
      });
    });
    await queue.enqueue({ id: "done", title: "Write", run: () => Promise.resolve(`To ${GONE}.`) });
    // A job that is done is saved twice. The second save must be over as well, or the file is busy
    // for that one instead of for the erase.
    await saved;
    const busy = vi.spyOn(store, "persist").mockRejectedValueOnce(new Error("EBUSY"));
    await expect(queue.talkWords.drop(HOLT)).rejects.toThrow("EBUSY");
    busy.mockRestore();
    expect(queue.listSync()).toEqual([]);
    expect(await onDisk()).toContain(GONE);
    await queue.talkWords.drop(HOLT);
    expect(await onDisk()).not.toContain(GONE);
  });

  it("his last message takes what it had her carry on with, and nothing he queued himself", async () => {
    const { queue, stateOf } = await queueWith();
    const said = Date.now() - 1;
    const never = gate();
    cleanups.push(() => Promise.resolve(never.open()));
    const run = (): Promise<void> => never.opened;
    await queue.enqueue({ id: "mine", title: "Sort the pictures", run });
    await queue.enqueue({ id: "carried", title: "Go on", payload: { carryOn: true }, run });
    await until(() => stateOf("carried") === "running");
    await queue.talkWords.drop(SINCE(said));
    expect(queue.listSync().map(({ id }) => id)).toEqual(["mine"]);
    await queue.talkWords.drop(SINCE(Date.now() + 1000));
    expect(queue.listSync().map(({ id }) => id)).toEqual(["mine"]);
  });

  it("forgetting the talk takes the tasks of the talk; workflows and her workers' jobs go by words only", async () => {
    const { queue, stateOf } = await queueWith();
    const run = (): Promise<string> => Promise.resolve("Fine.");
    await queue.enqueue({ id: "task", title: "Water it", run });
    await queue.enqueue({ id: "flow", title: "Backup", kind: "workflow", workflowId: "b", run });
    await queue.enqueue({ id: "worker", title: `Fix ${GONE}.cs`, kind: "isolated", run });
    await until(() => ["task", "flow", "worker"].every((id) => stateOf(id) === "done"));
    await queue.talkWords.drop(EVERYTHING);
    expect(queue.listSync().map(({ id }) => id)).toEqual(["flow", "worker"]);
    await queue.talkWords.drop(HOLT);
    expect(queue.listSync().map(({ id }) => id)).toEqual(["flow", "worker"]);
    expect(await queue.workWords.drop(HOLT)).toMatchObject({ dropped: 1 });
    expect(queue.listSync().map(({ id }) => id)).toEqual(["flow"]);
  });
});

describe("the runs of his workflows", () => {
  it("one with the words goes and is stopped, another keeps all but what it brings back of them", async () => {
    const file = join(await folder(), "durable-execution.json");
    const store = new DurableExecutionStore({ statePath: file });
    const begin = async (runId: string, workflowId: string): Promise<void> => {
      await store.initWorkflowRun({ runId, workflowId, totalSteps: 2 });
      await store.markStepRunning(runId, 0, { idempotencyKey: `${runId}-one` });
    };
    await begin("run-a", `letters to ${GONE}`);
    await begin("run-b", "backup");
    const stopped: string[] = [];
    store.stopRun = ({ runId }) => stopped.push(runId);
    expect(await store.runWords.drop(HOLT)).toMatchObject({ dropped: 1 });
    expect(stopped).toEqual(["run-a"]);
    expect(await readFile(file, "utf8")).not.toContain(GONE);

    await store.markStepVerified("run-b", 0, { output: `Saved ${GONE}.jpg` });
    await store.markStepRunning("run-b", 1, { idempotencyKey: "run-b-two" });
    await store.markStepVerified("run-b", 1, { output: "Saved boat.jpg" });
    const saved = await readFile(file, "utf8");
    expect(saved).not.toContain(GONE);
    expect(saved).toContain("Saved boat.jpg");
  });
});

describe("the research he asked for", () => {
  interface Desk {
    readonly desk: ResearchDesk;
    readonly finished: ResearchJob[];
    readonly reports: string;
    readonly answer: Gate;
    says: string;
  }
  async function desk(): Promise<Desk> {
    const workspace = await folder();
    const answer = gate();
    const finished: ResearchJob[] = [];
    const reports = join(workspace, "reports");
    const its: Desk = {
      finished,
      reports,
      answer,
      says: `## Answer\n${GONE} was sentenced for fraud in 2019 and lives in Oslo now.`,
      desk: new ResearchDesk({
        openWorker: () =>
          Promise.resolve({
            signal: new AbortController().signal,
            close: () => Promise.resolve(),
            session: {
              prompt: async () => {
                await answer.opened;
                return its.says;
              },
            },
          } as never),
        web: { search: () => Promise.resolve([]), read: () => Promise.reject(new Error("no")) },
        language: () => "en",
        reportsDir: reports,
        memory: {} as never,
        workspace,
        onFinished: (job) => finished.push(job),
      }),
    };
    cleanups.push(() => {
      answer.open();
      return its.desk.stopAll();
    });
    return its;
  }
  const files = (dir: string): Promise<string[]> => readdir(dir).catch(() => []);

  it("one under way is stopped: nothing is told and no report is written", async () => {
    const { desk: her, finished, reports, answer } = await desk();
    her.start(`What did ${GONE} do before?`, "His past");
    her.words.stop?.(HOLT);
    expect(await her.words.drop(HOLT)).toMatchObject({ dropped: 1 });
    expect(her.list()).toEqual([]);
    answer.open();
    await her.stopAll();
    expect([her.list(), finished, await files(reports)]).toEqual([[], [], []]);
  });

  it("one about something else that comes back with the words keeps no report of them", async () => {
    const { desk: her, finished, reports, answer } = await desk();
    her.start("Who built the harbour of Oslo?");
    expect(await her.words.drop(HOLT)).toMatchObject({ dropped: 0 });
    answer.open();
    await until(() => finished.length > 0);
    expect(finished[0]).toMatchObject({ state: "failed", summary: ERASED_FROM_RESULT });
    expect(await files(reports)).toEqual([]);
    expect(await her.words.find(HOLT)).toEqual([]);
  });

  it("a finished one goes from her list; the report is a file of his and is named", async () => {
    const its = await desk();
    its.answer.open();
    const { id } = its.desk.start(`What did ${GONE} do before?`, "His past");
    await until(() => its.finished.length > 0);
    its.says = "## Answer\nThe harbour was built in 1905 by the town, as its pages say.";
    its.desk.start("Who built the harbour of Oslo?");
    await until(() => its.finished.length > 1);
    await its.desk.words.drop(HOLT);
    expect(its.desk.list().map(({ question }) => question)).toEqual([
      "Who built the harbour of Oslo?",
    ]);
    expect(await files(its.reports)).toHaveLength(2);
    expect(await reportsHolding(its.reports, HOLT)).toEqual([expect.stringContaining(id)]);
    expect(await reportsHolding(its.reports, SINCE(Date.now() - 60_000))).toHaveLength(2);
    expect(await reportsHolding(its.reports, SINCE(Date.now() + 60_000))).toEqual([]);
    expect(await reportsHolding(join(its.reports, "none"), HOLT)).toEqual([]);
    // Another file he keeps there is none of hers.
    await writeFile(join(its.reports, "notes.md"), GONE);
    expect(await reportsHolding(its.reports, HOLT)).toHaveLength(1);
  });

  it("his last message takes the research it asked for, not one from before", async () => {
    const { desk: her, finished, answer } = await desk();
    her.start("Who built the harbour of Oslo?");
    await her.words.drop(SINCE(Date.now() + 1000));
    expect(her.list()).toHaveLength(1);
    await her.words.drop(SINCE(Date.now() - 1000));
    expect(her.list()).toEqual([]);
    answer.open();
    await her.stopAll();
    expect(finished).toEqual([]);
  });
});

describe("the Deck Log", () => {
  const LINE = `Signed the papers with ${GONE}`;

  it("an erase takes each line with the words, also one he wrote, and leaves the others as they are", async () => {
    const file = join(await folder(), "deck-log.md");
    await writeFile(file, `# Our log\r\n\r\n- 2026-11-02 09:15  Shipped 1.0\n${GONE} called\n`);
    await addToDeckLog(file, LINE);
    await addToDeckLog(file, "Fixed the boat");
    const words = deckLogWords(file);
    expect(await words.find(HOLT)).toHaveLength(2);
    expect(await words.drop(HOLT)).toMatchObject({ dropped: 2 });
    const left = await readDeckLog(file);
    expect(left).toMatch(
      /^# Our log\r\n\r\n- 2026-11-02 09:15 {2}Shipped 1\.0\n- \d{4}-\d\d-\d\d \d\d:\d\d {2}Fixed the boat\n$/,
    );
    expect(await words.drop(HOLT)).toMatchObject({ dropped: 0 });
    expect(await readDeckLog(file)).toBe(left);
  });

  it("a line she adds while others are taken out is not lost", async () => {
    const file = join(await folder(), "deck-log.md");
    await addToDeckLog(file, LINE);
    const words = deckLogWords(file);
    await Promise.all([words.drop(HOLT), addToDeckLog(file, "Fixed the boat"), words.drop(HOLT)]);
    const left = await readDeckLog(file);
    expect(left).toContain("Fixed the boat");
    expect(left).not.toContain(GONE);
  });

  it("his last message takes the lines it had her write, by the moment they were written", async () => {
    const file = join(await folder(), "deck-log.md");
    const minute = new Date("2026-11-02T09:15:00");
    const at = (seconds: number): Date => new Date(minute.getTime() + seconds * 1000);
    await writeFile(file, "- 2026-11-01 10:00  Older\n");
    await addToDeckLog(file, "Earlier in the same minute", at(10));
    await addToDeckLog(file, "What the message asked for", at(40));
    const words = deckLogWords(file);
    await words.drop(SINCE(at(30).getTime()));
    const left = await readDeckLog(file);
    expect(left).toContain("Earlier in the same minute");
    expect(left).toContain("Older");
    expect(left).not.toContain("What the message asked for");
  });

  it("is never read or written through a link, and is nothing where there is none", async () => {
    const dir = await folder();
    const file = join(dir, "deck-log.md");
    expect(await deckLogWords(file).drop(HOLT)).toMatchObject({ dropped: 0 });
    expect(await readdir(dir)).toEqual([]);
    await mkdir(join(dir, "his"));
    await writeFile(join(dir, "his", "letters.md"), `${GONE}\n`);
    await symlink(join(dir, "his", "letters.md"), file);
    expect(await deckLogWords(file).drop(HOLT)).toMatchObject({ dropped: 0 });
    expect(await readFile(join(dir, "his", "letters.md"), "utf8")).toBe(`${GONE}\n`);
  });
});
