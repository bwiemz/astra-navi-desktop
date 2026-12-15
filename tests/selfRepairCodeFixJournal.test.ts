import { mkdtemp, rm, appendFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CHECK_NAMES } from "../src/core/selfRepair/codeFix/checks.ts";
import { CodeFixJournal, type CodeFixRecord } from "../src/core/selfRepair/codeFix/journal.ts";
import {
  admit,
  countedTries,
  DECLINE_QUIET_MS,
  faultKey,
  nextQueued,
  nextTryNumber,
} from "../src/core/selfRepair/codeFix/queue.ts";
import type { CodeFault, ReadyFix } from "../src/core/selfRepair/codeFix/types.ts";
import { ERROR_NAMES } from "../src/core/selfRepair/signature.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fileIn(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codefix-journal-"));
  dirs.push(dir);
  return join(dir, "codeFixes.jsonl");
}

const COMMIT = "a".repeat(40);
const base = { commit: COMMIT, branch: "main" };
function fault(
  topFrame = "src/a.ts:1",
  errorName: CodeFault["errorName"] = "TypeError",
): CodeFault {
  return { tool: "t", errorName, topFrame, callers: ["src/b.ts:2"], base, recordedAt: 1 };
}
const READY: ReadyFix = {
  base,
  patch: "diff --git a/src/a.ts b/src/a.ts\n+x\n",
  digest: "b".repeat(64),
  testPath: "tests/a.test.ts",
  test: "it('x', () => {});\n",
  note: "guarded",
  checks: ["new test", "typecheck"],
  brain: "small",
  swallowsError: false,
  files: ["src/a.ts"],
};

const queued = (jobId: string, at: number, f = fault()): CodeFixRecord => ({
  t: "cf-queued",
  jobId,
  at,
  fault: f,
});

async function put(j: CodeFixJournal, ...rs: CodeFixRecord[]): Promise<void> {
  for (const r of rs) await j.append(r);
}

describe("code-fix journal and queue", () => {
  it("keeps every error name and check name the code knows, from the same lists (T7-172)", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    for (const [i, errorName] of ERROR_NAMES.entries()) {
      await put(j, queued(`e${i}`, 10 + i, fault(`src/e${i}.ts:1`, errorName)));
    }
    await put(j, {
      t: "cf-ready",
      jobId: "e0",
      at: 20,
      ready: { ...READY, checks: [...CHECK_NAMES] },
    });
    const jobs = await new CodeFixJournal(file).jobs();
    expect(jobs.map((x) => x.fault.errorName)).toEqual([...ERROR_NAMES]);
    expect(jobs[0]?.ready?.checks).toEqual([...CHECK_NAMES]);
  });

  it("records round-trip and an invalid record is skipped", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    await put(
      j,
      queued("job1", 10),
      { t: "cf-joined", jobId: "job1", at: 11 },
      { t: "cf-queued", jobId: "bad id!", at: 12, fault: fault() },
      { t: "cf-queued", jobId: "job2", at: 13, fault: { ...fault(), callers: undefined } as never },
      {
        t: "cf-queued",
        jobId: "job3",
        at: 14,
        fault: { ...fault(), base: { commit: "ABC", branch: null } },
      },
      { t: "cf-try-start", jobId: "job1", at: Number.NaN, n: 1, brain: "small" },
      { t: "cf-try-start", jobId: "job1", at: 15, n: 0, brain: "small" },
    );
    const jobs = await new CodeFixJournal(file).jobs();
    expect(jobs.map((x) => x.id)).toEqual(["job1"]);
    expect(jobs[0]).toMatchObject({
      state: "queued",
      joined: 1,
      createdAt: 10,
      base,
      tries: [],
      told: false,
    });
    expect(jobs[0]?.fault).toEqual(fault());
  });

  it("scrubs credential tokens from outside text before writing", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    const token = "ghp_" + "a".repeat(36);
    await put(j, queued("job1", 1, { ...fault(), message: `boom ${token}` }));
    expect(await readFile(file, "utf8")).not.toContain(token);
  });

  it("a restart during a try folds the job back to queued with that try uncounted", async () => {
    const file = await fileIn();
    const writer = new CodeFixJournal(file);
    await put(writer, queued("job1", 1), {
      t: "cf-try-start",
      jobId: "job1",
      at: 2,
      n: 1,
      brain: "small",
    });
    // The instance that wrote the start sees the try live (R25).
    const live = (await writer.jobs())[0];
    expect(live?.state).toBe("working");
    expect(live?.tries[0]).toMatchObject({ result: null, endedAt: null });
    // A fresh instance over the same file is a restart: the try was cut off.
    const after = (await new CodeFixJournal(file).jobs())[0];
    expect(after?.state).toBe("queued");
    expect(after?.tries[0]).toMatchObject({ result: "interrupted", endedAt: null });
    expect(after && countedTries(after)).toBe(0);
    // Ending the try on the writer closes it for good.
    await writer.append({
      t: "cf-try-end",
      jobId: "job1",
      at: 3,
      n: 1,
      result: "failed",
      stage: "verify",
      summary: "no",
    });
    const ended = (await writer.jobs())[0];
    expect(ended?.state).toBe("queued");
    expect(ended && countedTries(ended)).toBe(1);
    expect(ended?.tries[0]).toMatchObject({
      result: "failed",
      stage: "verify",
      summary: "no",
      endedAt: 3,
    });
  });

  it("a ready fix survives a reload with its patch, digest and test intact", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    await put(
      j,
      queued("job1", 1),
      { t: "cf-try-start", jobId: "job1", at: 2, n: 1, brain: "small" },
      { t: "cf-try-end", jobId: "job1", at: 3, n: 1, result: "passed", stage: null, summary: null },
      { t: "cf-ready", jobId: "job1", at: 4, ready: READY },
      { t: "cf-told", jobId: "job1", at: 5 },
    );
    const job = (await new CodeFixJournal(file).jobs())[0];
    expect(job?.state).toBe("ready");
    expect(job?.ready).toEqual(READY);
    expect(job?.told).toBe(true);
    expect(job && countedTries(job)).toBe(1);
  });

  it("the same fault joins the open job, ready included", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    await put(j, queued("job1", 1));
    const f = fault();
    expect(faultKey(f)).toBe("TypeError|src/a.ts:1");
    expect(admit(await j.jobs(), f, 5)).toEqual({ kind: "join", jobId: "job1" });
    expect(admit(await j.jobs(), fault("src/other.ts:9"), 5)).toEqual({ kind: "new" });
    expect(admit(await j.jobs(), fault("src/a.ts:1", "RangeError"), 5)).toEqual({ kind: "new" });
    await put(j, { t: "cf-ready", jobId: "job1", at: 6, ready: READY });
    expect(admit(await j.jobs(), f, 7)).toEqual({ kind: "join", jobId: "job1" });
  });

  it("the same fault joins an applied fix the running code does not hold yet, and not one undone (I2)", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    const commit = "d".repeat(40);
    await put(
      j,
      queued("job1", 1),
      { t: "cf-ready", jobId: "job1", at: 2, ready: READY },
      {
        t: "cf-applied",
        jobId: "job1",
        at: 3,
        commit,
        branch: "astra/fix-job1",
        detachedHead: false,
      },
    );
    const f = fault();
    const notRunning = (): boolean => true;
    const running = (): boolean => false;
    expect(admit(await j.jobs(), f, 5, notRunning)).toEqual({ kind: "applied", jobId: "job1" });
    // Left out, or once her running code holds the fix, it came back after all: a new job.
    expect(admit(await j.jobs(), f, 5)).toEqual({ kind: "new" });
    expect(admit(await j.jobs(), f, 5, running)).toEqual({ kind: "new" });
    expect(admit(await j.jobs(), fault("src/other.ts:9"), 5, notRunning)).toEqual({ kind: "new" });
    // A join is counted on the applied job.
    await put(j, { t: "cf-joined", jobId: "job1", at: 6 });
    expect((await j.jobs())[0]?.joined).toBe(1);
    // Undone: the fix is out of his folder again, so the fault is a job of its own.
    await put(j, { t: "cf-undone", jobId: "job1", at: 7, commit: "e".repeat(40) });
    expect(admit(await j.jobs(), f, 8, notRunning)).toEqual({ kind: "new" });
    // The undo's time is kept, so a start can tell it ran (T12-288).
    expect((await j.jobs())[0]?.undone).toEqual({ commit: "e".repeat(40), at: 7 });
  });

  it("a declined fault is quiet for 30 days, and Try again ends the quiet", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    await put(
      j,
      queued("job1", 1),
      { t: "cf-ready", jobId: "job1", at: 2, ready: READY },
      { t: "cf-declined", jobId: "job1", at: 1000 },
    );
    const f = fault();
    const jobs = await j.jobs();
    expect(jobs[0]?.state).toBe("declined");
    expect(admit(jobs, f, 1000 + DECLINE_QUIET_MS - 1)).toEqual({
      kind: "quiet",
      until: 1000 + DECLINE_QUIET_MS,
    });
    expect(admit(jobs, f, 1000 + DECLINE_QUIET_MS)).toEqual({ kind: "new" });
    await put(j, { t: "cf-try-again", jobId: "job1", at: 2000 });
    const again = await j.jobs();
    expect(again[0]).toMatchObject({ state: "queued", ready: null, endedAt: null });
    expect(admit(again, f, 3000)).toEqual({ kind: "join", jobId: "job1" });
  });

  it("nextQueued is oldest first, ties by file order", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    await put(
      j,
      queued("late", 50, fault("src/c.ts:1")),
      queued("old", 10, fault("src/a.ts:1")),
      queued("tie", 10, fault("src/b.ts:1")),
    );
    expect(nextQueued(await j.jobs())?.id).toBe("old");
    await put(j, { t: "cf-ended", jobId: "old", at: 60, outcome: "cancelled", detail: "x" });
    const jobs = await j.jobs();
    expect(jobs.find((x) => x.id === "old")).toMatchObject({
      state: "cancelled",
      detail: "x",
      endedAt: 60,
    });
    expect(nextQueued(jobs)?.id).toBe("tie");
    expect(nextQueued([])).toBeNull();
  });

  it("Try again restarts the try count, a re-make does not, and undo keeps the job applied", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    const fail = (n: number, at: number): CodeFixRecord => ({
      t: "cf-try-end",
      jobId: "job1",
      at,
      n,
      result: "failed",
      stage: "patch",
      summary: null,
    });
    const start = (n: number, at: number): CodeFixRecord => ({
      t: "cf-try-start",
      jobId: "job1",
      at,
      n,
      brain: "small",
    });
    await put(j, queued("job1", 1), start(1, 2), fail(1, 3), start(2, 4), fail(2, 5));
    await put(j, { t: "cf-ended", jobId: "job1", at: 6, outcome: "gave_up" });
    let job = (await j.jobs())[0];
    expect(job).toMatchObject({ state: "gave_up", endedAt: 6 });
    expect(job && countedTries(job)).toBe(2);
    await put(j, { t: "cf-try-again", jobId: "job1", at: 7 }, start(3, 8), fail(3, 9));
    job = (await j.jobs())[0];
    expect(job?.tries).toHaveLength(3);
    expect(job && countedTries(job)).toBe(1);

    const newBase = { commit: "c".repeat(40), branch: null };
    await put(
      j,
      { t: "cf-ready", jobId: "job1", at: 10, ready: READY },
      { t: "cf-remake", jobId: "job1", at: 11, base: newBase },
    );
    job = (await j.jobs())[0];
    expect(job).toMatchObject({ state: "queued", base: newBase, ready: null });
    expect(job?.fault.base).toEqual(base);
    expect(job && countedTries(job)).toBe(1);

    await put(
      j,
      { t: "cf-ready", jobId: "job1", at: 12, ready: READY },
      {
        t: "cf-applied",
        jobId: "job1",
        at: 13,
        commit: "d".repeat(40),
        branch: "fix/x",
        detachedHead: false,
      },
      { t: "cf-undone", jobId: "job1", at: 14, commit: "e".repeat(40) },
    );
    job = (await j.jobs())[0];
    expect(job).toMatchObject({
      state: "applied",
      applied: { commit: "d".repeat(40), branch: "fix/x", detachedHead: false },
      undone: { commit: "e".repeat(40) },
    });
  });

  it("an applied fix keeps when it went in, from its cf-applied record (R54)", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    const pass: CodeFixRecord[] = [
      { t: "cf-try-start", jobId: "job1", at: 2, n: 1, brain: "small" },
      { t: "cf-try-end", jobId: "job1", at: 3, n: 1, result: "passed", stage: null, summary: null },
      { t: "cf-ready", jobId: "job1", at: 4, ready: READY },
    ];
    const applied = (at: number): CodeFixRecord => ({
      t: "cf-applied",
      jobId: "job1",
      at,
      commit: "d".repeat(40),
      branch: "astra/fix-job1",
      detachedHead: true,
    });
    // A second cf-applied once applied makes no move, so the first time stands.
    await put(
      j,
      queued("job1", 1),
      ...pass,
      applied(1_765_000_000_000),
      applied(1_765_000_999_000),
    );
    const job = (await new CodeFixJournal(file).jobs())[0];
    expect(job?.applied).toEqual({
      commit: "d".repeat(40),
      branch: "astra/fix-job1",
      detachedHead: true,
      at: 1_765_000_000_000,
    });
  });

  it("told is for the outcome it follows: a fix made again after Try again or a re-make is untold (R47)", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    const pass = (n: number, at: number): CodeFixRecord[] => [
      { t: "cf-try-start", jobId: "job1", at, n, brain: "small" },
      { t: "cf-try-end", jobId: "job1", at, n, result: "passed", stage: null, summary: null },
      { t: "cf-ready", jobId: "job1", at, ready: READY },
    ];
    const reread = async () => (await new CodeFixJournal(file).jobs())[0];
    await put(j, queued("job1", 1), ...pass(1, 2), { t: "cf-told", jobId: "job1", at: 3 });
    expect(await reread()).toMatchObject({ state: "ready", told: true });

    await put(
      j,
      { t: "cf-declined", jobId: "job1", at: 4 },
      { t: "cf-try-again", jobId: "job1", at: 5 },
      ...pass(2, 6),
    );
    expect(await reread()).toMatchObject({ state: "ready", told: false });

    const newBase = { commit: "c".repeat(40), branch: null };
    await put(
      j,
      { t: "cf-told", jobId: "job1", at: 7 },
      { t: "cf-remake", jobId: "job1", at: 8, base: newBase },
      ...pass(3, 9),
    );
    expect(await reread()).toMatchObject({ state: "ready", base: newBase, told: false });
    await put(j, { t: "cf-told", jobId: "job1", at: 10 });
    expect(await reread()).toMatchObject({ state: "ready", told: true });
  });

  it("a give-up after Try again is untold again, though he was told of the first (R47)", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    const fail = (n: number, at: number): CodeFixRecord[] => [
      { t: "cf-try-start", jobId: "job1", at, n, brain: "small" },
      { t: "cf-try-end", jobId: "job1", at, n, result: "failed", stage: "patch", summary: null },
    ];
    const gaveUp: CodeFixRecord = { t: "cf-ended", jobId: "job1", at: 3, outcome: "gave_up" };
    const reread = async () => (await new CodeFixJournal(file).jobs())[0];
    await put(j, queued("job1", 1), ...fail(1, 2), gaveUp, { t: "cf-told", jobId: "job1", at: 4 });
    expect(await reread()).toMatchObject({ state: "gave_up", told: true });

    await put(j, { t: "cf-try-again", jobId: "job1", at: 5 }, ...fail(2, 6), { ...gaveUp, at: 7 });
    expect(await reread()).toMatchObject({ state: "gave_up", told: false });
    await put(j, { t: "cf-told", jobId: "job1", at: 8 });
    expect(await reread()).toMatchObject({ state: "gave_up", told: true });
  });

  it("ignores a move that makes no sense and a record for an unknown job", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    await put(
      j,
      { t: "cf-joined", jobId: "ghost", at: 1 },
      queued("job1", 2),
      {
        t: "cf-applied",
        jobId: "job1",
        at: 3,
        commit: "d".repeat(40),
        branch: "b",
        detachedHead: false,
      },
      { t: "cf-declined", jobId: "job1", at: 4 },
      { t: "cf-told", jobId: "job1", at: 5 },
      { t: "cf-joined", jobId: "job1", at: 6 },
    );
    const jobs = await j.jobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ state: "queued", applied: null, told: false, joined: 1 });
  });

  it("keeps records valid after a torn line in the file", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    await put(j, queued("job1", 1));
    await appendFile(file, "not json\n");
    await put(j, { t: "cf-joined", jobId: "job1", at: 2 });
    expect((await new CodeFixJournal(file).jobs())[0]?.joined).toBe(1);
  });

  it("after a restart a start that reuses the interrupted try's number is live and its end applies", async () => {
    const file = await fileIn();
    await put(new CodeFixJournal(file), queued("job1", 1), {
      t: "cf-try-start",
      jobId: "job1",
      at: 2,
      n: 1,
      brain: "small",
    });
    const second = new CodeFixJournal(file);
    expect(nextTryNumber((await second.jobs())[0] as never)).toBe(2);
    await second.append({ t: "cf-try-start", jobId: "job1", at: 3, n: 1, brain: "large" });
    let job = (await second.jobs())[0];
    expect(job?.state).toBe("working");
    expect(job?.tries).toHaveLength(1);
    expect(job?.tries[0]).toMatchObject({ n: 1, brain: "large", result: null, startedAt: 3 });
    await second.append({
      t: "cf-try-end",
      jobId: "job1",
      at: 4,
      n: 1,
      result: "failed",
      stage: "patch",
      summary: null,
    });
    job = (await second.jobs())[0];
    expect(job?.tries[0]).toMatchObject({ result: "failed", endedAt: 4 });
    expect(job?.state).toBe("queued");
    // A repeat of a try that has a real result stays ignored.
    await second.append({ t: "cf-try-start", jobId: "job1", at: 5, n: 1, brain: "x" });
    expect((await second.jobs())[0]?.tries[0]?.brain).toBe("large");
  });

  it("a re-made job keeps the fix it replays until a try reaches a verdict (R30)", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    const newBase = { commit: "c".repeat(40), branch: "main" };
    const start = (n: number, at: number): CodeFixRecord => ({
      t: "cf-try-start",
      jobId: "job1",
      at,
      n,
      brain: "small",
    });
    const end = (
      n: number,
      at: number,
      result: "failed" | "passed" | "interrupted",
    ): CodeFixRecord => ({
      t: "cf-try-end",
      jobId: "job1",
      at,
      n,
      result,
      stage: result === "failed" ? "patch" : null,
      summary: null,
    });
    await put(j, queued("job1", 1), start(1, 2), end(1, 3, "passed"), {
      t: "cf-ready",
      jobId: "job1",
      at: 4,
      ready: READY,
    });
    expect((await j.jobs())[0]?.remake).toBeNull();
    await put(j, { t: "cf-remake", jobId: "job1", at: 5, base: newBase });
    let job = (await j.jobs())[0];
    expect(job).toMatchObject({ state: "queued", base: newBase, ready: null, remake: READY });

    // An interrupted replay is retried as a replay: the fix to replay is kept, and a reload keeps it.
    await put(j, start(2, 6), end(2, 7, "interrupted"));
    expect((await j.jobs())[0]?.remake).toEqual(READY);
    await put(j, start(3, 8));
    // A restart cuts try 3 off; the restarted instance carries on.
    const restarted = new CodeFixJournal(file);
    job = (await restarted.jobs())[0];
    expect(job?.tries.at(-1)?.result).toBe("interrupted");
    expect(job).toMatchObject({ state: "queued", remake: READY });

    // A replay that failed is not replayed again: the next try is a normal one.
    await put(restarted, start(4, 9), end(4, 10, "failed"));
    job = (await restarted.jobs())[0];
    expect(job).toMatchObject({ state: "queued", remake: null });
    expect((await new CodeFixJournal(file).jobs())[0]?.remake).toBeNull();

    // A replay that passed is cleared by its cf-ready.
    const file2 = await fileIn();
    const k = new CodeFixJournal(file2);
    await put(
      k,
      queued("job1", 1),
      { t: "cf-ready", jobId: "job1", at: 2, ready: READY },
      { t: "cf-remake", jobId: "job1", at: 3, base: newBase },
    );
    expect((await k.jobs())[0]?.remake).toEqual(READY);
    const remade = { ...READY, base: newBase };
    await put(k, { t: "cf-ready", jobId: "job1", at: 4, ready: remade });
    expect((await k.jobs())[0]).toMatchObject({ state: "ready", ready: remade, remake: null });

    // A cf-ended clears it, and so does Try again.
    await put(
      k,
      { t: "cf-remake", jobId: "job1", at: 5, base: newBase },
      { t: "cf-ended", jobId: "job1", at: 6, outcome: "gave_up" },
    );
    expect((await k.jobs())[0]).toMatchObject({ state: "gave_up", remake: null });
  });

  it("nextTryNumber is one past the highest, and Try again does not reuse numbers", async () => {
    const file = await fileIn();
    const j = new CodeFixJournal(file);
    await put(j, queued("job1", 1));
    expect(nextTryNumber((await j.jobs())[0] as never)).toBe(1);
    await put(
      j,
      { t: "cf-try-start", jobId: "job1", at: 2, n: 1, brain: "small" },
      {
        t: "cf-try-end",
        jobId: "job1",
        at: 3,
        n: 1,
        result: "interrupted",
        stage: null,
        summary: null,
      },
      { t: "cf-ended", jobId: "job1", at: 4, outcome: "gave_up" },
      { t: "cf-try-again", jobId: "job1", at: 5 },
    );
    const job = (await j.jobs())[0];
    expect(job?.tries).toHaveLength(1);
    expect(job && nextTryNumber(job)).toBe(2);
    expect(job && countedTries(job)).toBe(0);
  });
});
