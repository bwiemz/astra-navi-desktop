import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DreamingWindowState } from "../src/core/memoryDreamer.ts";
import type { ProviderCompletionRequest } from "../src/core/providers/types.ts";
import { FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import type { FixBrainCandidate } from "../src/core/selfRepair/codeFix/brainPick.ts";
import { isCodeFixWorking, markCodeFixWorking } from "../src/core/selfRepair/codeFix/busy.ts";
import { CodeFixJournal, type CodeFixRecord } from "../src/core/selfRepair/codeFix/journal.ts";
import { countedTries } from "../src/core/selfRepair/codeFix/queue.ts";
import {
  CHECK_MS,
  CodeFixService,
  HEAT_PAUSE_MS,
  WATCH_MS,
  type CodeFixDeps,
} from "../src/core/selfRepair/codeFix/service.ts";
import type { runTry, TryOutcome } from "../src/core/selfRepair/codeFix/tryRunner.ts";
import type { TsApi } from "../src/core/selfRepair/codeFix/tsParser.ts";
import type {
  CodeFault,
  CodeFixJob,
  FixBrain,
  ReadyFix,
} from "../src/core/selfRepair/codeFix/types.ts";
import { shouldStop, windowOpen } from "../src/core/selfRepair/codeFix/window.ts";

// Code fixes run on Linux only (D11): these drive real git worktrees, the sandbox or a FIFO.
const onLinux = process.platform === "linux";

const GIB = 1024 ** 3;
const COMMIT = "a".repeat(40);
const base = { commit: COMMIT, branch: "main" };
const READY: ReadyFix = {
  base,
  patch: "diff --git a/src/a.ts b/src/a.ts\n+x\n",
  digest: "b".repeat(64),
  testPath: "tests/selfRepairCodeFix/x.test.ts",
  test: "it('x', () => {});\n",
  note: "guarded",
  checks: ["new test", "typecheck"],
  brain: "big",
  swallowsError: false,
  files: ["src/a.ts"],
};
const CANDIDATE: FixBrainCandidate = { label: "big", path: "/models/big.gguf", sizeBytes: 4 * GIB };
const AWAY: DreamingWindowState = {
  enabled: true,
  localOnly: true,
  inferenceLocalityLeavesMachine: false,
  userAway: true,
  gameActive: false,
  conversationActive: false,
  onAcPower: true,
  gpuTempC: 40,
  idleMinutes: 30,
  minIdleMinutes: 15,
};

function fault(topFrame = "src/a.ts:1"): CodeFault {
  return {
    tool: "t",
    errorName: "TypeError",
    topFrame,
    callers: ["src/b.ts:2"],
    base,
    recordedAt: 1,
  };
}

const failed = (stage: "brain" | "patch", feedback: string): TryOutcome => ({
  kind: "failed",
  stage,
  summary: `failed at ${stage}`,
  feedback,
});

type TryInput = Parameters<typeof runTry>[0];
type TryDeps = Parameters<typeof runTry>[1];
type RunCall = {
  input: TryInput;
  deps: TryDeps;
  /** Clock time the try began at, and the time its signal aborted at, or null. */
  startedAt: number;
  abortedAt: number | null;
  /** `isCodeFixWorking` for her data folder, and for another, when the try began. */
  working: boolean;
  workingElsewhere: boolean;
  settle: (outcome: TryOutcome) => void;
};
type FakeBrain = FixBrain & { stops: number };

const roots: string[] = [];
const services: CodeFixService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.stop();
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  );
}

/** Real-time wait for work that crosses file I/O, which the fake clock does not step. */
async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "codefix-service-"));
  roots.push(root);
  const checkout = join(root, "checkout");
  const dataDir = join(root, "data");
  const otherDataDir = join(root, "other-data");
  const scratchDir = join(root, "scratch");
  await mkdir(checkout);
  await mkdir(dataDir);
  // A repository of its own, so `git worktree prune` at start never looks above the temp dir.
  git(checkout, "init", "-q");
  const clock = new FakeRepairClock(1_000_000_000);
  const journal = new CodeFixJournal(join(dataDir, "codeFixes.jsonl"));
  const h = {
    clock,
    journal,
    checkout,
    dataDir,
    otherDataDir,
    scratchDir,
    /** Every record written, then the callbacks, in order. */
    events: [] as string[],
    window: { ...AWAY } as DreamingWindowState,
    /** When set, the probe's idle minutes count up from this clock time, as his idle time does. */
    leftAt: null as number | null,
    dreaming: { enabled: false, running: false, lastCheckedAt: null as number | null },
    probes: [] as number[],
    runs: [] as RunCall[],
    /** Outcomes given at once, in order; with none left a try waits to be settled or aborted. */
    script: [] as TryOutcome[],
    hook: null as ((call: RunCall) => Promise<TryOutcome>) | null,
    /** Runs once, inside the next journal read. */
    duringNextRead: null as (() => Promise<void>) | null,
    /** Runs inside each window probe, before it answers. */
    duringProbe: null as (() => void) | null,
    /** Runs inside onReady. */
    afterReady: null as (() => void) | null,
    brains: [] as FakeBrain[],
    vram: (24 * GIB) as number | null,
    server: null as { complete(req: ProviderCompletionRequest): Promise<{ text: string }> } | null,
    ts: {} as TsApi | null,
    maxAttempts: 3,
    ready: [] as CodeFixJob[],
    gaveUp: [] as CodeFixJob[],
    changed: [] as CodeFixJob[][],
  };
  const fakeRunTry: typeof runTry = (input, deps) =>
    new Promise<TryOutcome>((resolve) => {
      const call: RunCall = {
        input,
        deps,
        startedAt: clock.now(),
        abortedAt: null,
        working: isCodeFixWorking(dataDir),
        workingElsewhere: isCodeFixWorking(otherDataDir),
        settle: resolve,
      };
      h.runs.push(call);
      deps.signal.addEventListener(
        "abort",
        () => {
          call.abortedAt = clock.now();
          resolve({ kind: "interrupted" });
        },
        { once: true },
      );
      if (h.hook !== null) {
        void h.hook(call).then(resolve);
        return;
      }
      const scripted = h.script.shift();
      if (scripted !== undefined) resolve(scripted);
    });
  const deps: CodeFixDeps = {
    journal: {
      append: async (record: CodeFixRecord) => {
        await journal.append(record);
        h.events.push(record.t);
      },
      jobs: async () => {
        const during = h.duringNextRead;
        h.duringNextRead = null;
        if (during !== null) await during();
        return journal.jobs();
      },
    },
    env: { checkoutRoot: checkout, base, nodeBinary: process.execPath },
    scratchDir,
    dataDir,
    clock,
    maxAttempts: () => h.maxAttempts,
    probe: async () => {
      h.probes.push(clock.now());
      h.duringProbe?.();
      const idle = h.leftAt === null ? {} : { idleMinutes: (clock.now() - h.leftAt) / 60_000 };
      return { ...h.window, ...idle };
    },
    dreaming: () => ({ ...h.dreaming }),
    freeVramBytes: async () => h.vram,
    candidates: () => [CANDIDATE],
    managedServer: () => h.server,
    loadTs: () => h.ts,
    runTry: fakeRunTry,
    startBrain: async (candidate) => {
      const brain: FakeBrain = {
        label: candidate.label,
        stops: 0,
        ask: async () => "{}",
        stop: async () => {
          brain.stops += 1;
        },
      };
      h.brains.push(brain);
      return brain;
    },
    onChanged: (jobs) => {
      h.changed.push(jobs);
    },
    onReady: (job) => {
      h.events.push("onReady");
      h.ready.push(job);
      h.afterReady?.();
    },
    onGaveUp: (job) => {
      h.events.push("onGaveUp");
      h.gaveUp.push(job);
    },
  };
  const service = new CodeFixService(deps);
  services.push(service);
  /** The journal as a fresh process reads it. */
  const onDisk = async (): Promise<CodeFixJob[]> =>
    new CodeFixJournal(join(dataDir, "codeFixes.jsonl")).jobs();
  return { ...h, h, service, onDisk };
}

describe("the code-fix window", () => {
  it("opens only when the dreaming gate allows it as if dreaming were on", async () => {
    const away = async (): Promise<DreamingWindowState> => ({ ...AWAY, enabled: false });
    const off = { enabled: false, running: false, lastCheckedAt: null };
    // Dreaming switched off is no reason to wait.
    expect(await windowOpen(away, off, 0)).toMatchObject({ open: true });
    const present = async (): Promise<DreamingWindowState> => ({ ...AWAY, userAway: false });
    expect(await windowOpen(present, off, 0)).toEqual({
      open: false,
      reason: "Deferred: user is currently present (not away).",
    });
    const battery = async (): Promise<DreamingWindowState> => ({ ...AWAY, onAcPower: false });
    expect(await windowOpen(battery, off, 0)).toMatchObject({ open: false });
    const broken = async (): Promise<DreamingWindowState> => {
      throw new Error("no probe");
    };
    expect(await windowOpen(broken, off, 0)).toMatchObject({ open: false });
  });

  it("waits for dreaming: not while it runs, and not before it has checked in this window", async () => {
    const now = 100 * 60_000;
    const probe = async (): Promise<DreamingWindowState> => ({ ...AWAY, idleMinutes: 30 });
    const running = await windowOpen(
      probe,
      { enabled: false, running: true, lastCheckedAt: now },
      now,
    );
    expect(running).toMatchObject({ open: false, reason: expect.stringMatching(/dreaming/i) });
    const never = await windowOpen(
      probe,
      { enabled: true, running: false, lastCheckedAt: null },
      now,
    );
    expect(never).toMatchObject({ open: false, reason: expect.stringMatching(/dreaming/i) });
    // Idle 30 minutes against dreaming's 15-minute minimum: its gate could first allow 15 minutes ago.
    const before = now - 15 * 60_000 - 1;
    const stale = await windowOpen(
      probe,
      { enabled: true, running: false, lastCheckedAt: before },
      now,
    );
    expect(stale).toMatchObject({ open: false });
    const since = await windowOpen(
      probe,
      { enabled: true, running: false, lastCheckedAt: now - 15 * 60_000 },
      now,
    );
    expect(since).toMatchObject({ open: true, state: { idleMinutes: 30 } });
  });

  it("a dreaming check in his first 15 idle minutes does not open the window; one after does (R34)", async () => {
    const now = 100 * 60_000;
    const probe = async (): Promise<DreamingWindowState> => ({
      ...AWAY,
      idleMinutes: 30,
      minIdleMinutes: 15,
    });
    const at = async (lastCheckedAt: number): Promise<boolean> =>
      (await windowOpen(probe, { enabled: true, running: false, lastCheckedAt }, now)).open;
    // 20 minutes ago he had been idle 10 minutes: dreaming's own gate said "present", so it has
    // not had its turn in this window.
    expect(await at(now - 20 * 60_000)).toBe(false);
    expect(await at(now - 15 * 60_000 - 1)).toBe(false);
    // 14 minutes ago he had been idle 16 minutes: dreaming could run then, so it has had its turn.
    expect(await at(now - 14 * 60_000)).toBe(true);
    // Without minIdleMinutes in the probe, dreaming's default minimum (15) applies.
    const bare = async (): Promise<DreamingWindowState> => ({
      ...AWAY,
      idleMinutes: 30,
      minIdleMinutes: undefined,
    });
    const bareOpen = async (lastCheckedAt: number): Promise<boolean> =>
      (await windowOpen(bare, { enabled: true, running: false, lastCheckedAt }, now)).open;
    expect(await bareOpen(now - 16 * 60_000)).toBe(false);
    expect(await bareOpen(now - 15 * 60_000)).toBe(true);
  });

  it("shouldStop names him back, a game, a chat and a hot GPU", () => {
    expect(shouldStop(AWAY)).toBeNull();
    expect(shouldStop({ ...AWAY, userAway: false })).toMatch(/back/);
    expect(shouldStop({ ...AWAY, gameActive: true })).toMatch(/game/);
    expect(shouldStop({ ...AWAY, conversationActive: true })).toMatch(/chat/);
    expect(shouldStop({ ...AWAY, gpuTempC: 72 })).toMatch(/72/);
    expect(shouldStop({ ...AWAY, gpuTempC: 71 })).toBeNull();
    // Only these stop work; the start-only guards (power, GPU busy) do not.
    expect(shouldStop({ ...AWAY, onAcPower: false, gpuBusyPercent: 99 })).toBeNull();
  });
});

describe("the code-fix service", () => {
  it("no job starts while dreaming is running or has not checked in this window", async () => {
    const t = await harness();
    t.h.dreaming = { enabled: true, running: true, lastCheckedAt: t.clock.now() };
    await t.service.start();
    await t.service.enqueue(fault());
    await t.clock.advance(CHECK_MS);
    expect(t.runs).toHaveLength(0);
    expect(t.service.waitingReason()).toMatch(/dreaming is running/i);

    // At the next check he has been idle 30 minutes, so dreaming's gate (15 minutes) could first
    // allow 15 minutes before it; dreaming last checked just before that.
    t.h.dreaming = {
      enabled: true,
      running: false,
      lastCheckedAt: t.clock.now() + CHECK_MS - 15 * 60_000 - 1,
    };
    await t.clock.advance(CHECK_MS);
    expect(t.runs).toHaveLength(0);
    expect(t.service.waitingReason()).toMatch(/dreaming has not checked/i);
    t.h.dreaming = { enabled: true, running: false, lastCheckedAt: null };
    await t.clock.advance(CHECK_MS);
    expect(t.runs).toHaveLength(0);

    // Once dreaming has checked in this window, the job starts.
    t.h.dreaming = { enabled: true, running: false, lastCheckedAt: t.clock.now() };
    await t.clock.advance(CHECK_MS);
    await until(() => t.runs.length === 1, "the first try");
    expect(t.service.waitingReason()).toBeNull();
  });

  it("dreaming checking in his first 15 idle minutes does not let a fix start before it (R34)", async () => {
    const t = await harness();
    await t.service.start();
    await t.service.enqueue(fault());
    // He has just left. Dreaming's tick looks at 10 idle minutes and is deferred as "present", but
    // its check time is noted all the same.
    const leftAt = t.clock.now();
    t.h.leftAt = leftAt;
    t.h.dreaming = { enabled: true, running: false, lastCheckedAt: leftAt + 10 * 60_000 };
    for (let i = 0; i < 4; i++) await t.clock.advance(CHECK_MS);
    // 20 idle minutes: the window is past dreaming's minimum, but dreaming has not had its turn.
    expect(t.clock.now() - leftAt).toBe(20 * 60_000);
    expect(t.probes).toHaveLength(4);
    expect(t.runs).toHaveLength(0);
    expect(t.service.waitingReason()).toMatch(/dreaming has not checked/i);

    // Dreaming checks after 15 idle minutes (here at 20): the next check starts the fix.
    t.h.dreaming = { enabled: true, running: false, lastCheckedAt: t.clock.now() };
    await t.clock.advance(CHECK_MS);
    await until(() => t.runs.length === 1, "the first try");
  });

  it("a heat cut-off is not counted, and no pass starts for an hour while the card cools (R35)", async () => {
    const t = await harness();
    await t.service.start();
    await t.service.enqueue(fault());
    await t.clock.advance(CHECK_MS);
    await until(() => t.runs.length === 1, "the first try");
    t.h.window = { ...AWAY, gpuTempC: 75 };
    await t.clock.advance(WATCH_MS);
    const stoppedAt = t.runs[0]?.abortedAt ?? Number.NaN;
    expect(stoppedAt).toBe(t.clock.now());
    await until(() => t.events.includes("cf-try-end"), "the try's end record");
    await until(
      () => t.clock.pendingSleeps() === 1 && !isCodeFixWorking(t.dataDir),
      "the pass to end",
    );
    expect(t.brains[0]?.stops).toBe(1);
    const job = (await t.onDisk())[0];
    expect(job?.tries[0]?.result).toBe("interrupted");
    expect(job && countedTries(job)).toBe(0);
    expect(t.service.waitingReason()).toMatch(/cooling down/i);

    // Cool again at once, but the pause holds: no window check, no try, for the hour.
    t.h.window = { ...AWAY };
    const probes = t.probes.length;
    for (let i = 0; i < HEAT_PAUSE_MS / CHECK_MS - 1; i++) await t.clock.advance(CHECK_MS);
    expect(t.clock.now() - stoppedAt).toBe(HEAT_PAUSE_MS - CHECK_MS);
    expect(t.probes).toHaveLength(probes);
    expect(t.runs).toHaveLength(1);
    expect(t.service.waitingReason()).toMatch(/cooling down/i);
    // The hour is up: the next check opens the window and the job carries on.
    await t.clock.advance(CHECK_MS);
    await until(() => t.runs.length === 2, "the try after the pause");
    expect((t.runs[1]?.startedAt ?? 0) - stoppedAt).toBe(HEAT_PAUSE_MS);
    expect(t.runs[1]?.input.n).toBe(2);
  });

  it("a stop for his return, a game or a chat starts no pause", async () => {
    for (const away of [{ userAway: false }, { gameActive: true }, { conversationActive: true }]) {
      const t = await harness();
      await t.service.start();
      await t.service.enqueue(fault());
      await t.clock.advance(CHECK_MS);
      await until(() => t.runs.length === 1, "the first try");
      t.h.window = { ...AWAY, ...away };
      await t.clock.advance(WATCH_MS);
      await until(
        () => t.clock.pendingSleeps() === 1 && !isCodeFixWorking(t.dataDir),
        "the pass to end",
      );
      expect(t.service.waitingReason()).not.toMatch(/cooling/i);
      t.h.window = { ...AWAY };
      await t.clock.advance(CHECK_MS);
      await until(() => t.runs.length === 2, "the try at the next check");
      expect((t.runs[1]?.startedAt ?? 0) - (t.runs[0]?.abortedAt ?? 0)).toBe(CHECK_MS);
      await t.service.stop();
    }
  });

  it("dreaming that starts while the window is probed keeps the job from starting", async () => {
    const t = await harness();
    t.h.duringProbe = () => {
      t.h.dreaming = { ...t.h.dreaming, running: true };
    };
    await t.service.start();
    await t.service.enqueue(fault());
    await t.clock.advance(CHECK_MS);
    expect(t.probes).toHaveLength(1);
    expect(isCodeFixWorking(t.dataDir)).toBe(false);
    expect(t.service.waitingReason()).toMatch(/dreaming is running/i);
    await until(() => t.clock.pendingSleeps() === 1, "the next check to be scheduled");
    expect(t.runs).toHaveLength(0);
  });

  it("the window closing between tries starts no further try, a replay included", async () => {
    const t = await harness();
    await t.journal.append({ t: "cf-queued", jobId: "jobA", at: 1, fault: fault("src/a.ts:1") });
    await t.journal.append({ t: "cf-queued", jobId: "jobB", at: 2, fault: fault("src/b.ts:2") });
    await t.journal.append({ t: "cf-ready", jobId: "jobB", at: 3, ready: READY });
    await t.journal.append({ t: "cf-remake", jobId: "jobB", at: 4, base });
    t.h.script = [{ kind: "passed", ready: READY }];
    // He comes back while the pass reads the journal between job A's fix and job B.
    t.h.afterReady = () => {
      t.h.duringNextRead = async () => {
        t.h.window = { ...AWAY, userAway: false };
        await t.clock.advance(WATCH_MS);
      };
    };
    await t.service.start();
    await t.clock.advance(CHECK_MS);
    await until(() => t.ready.length === 1, "job A's fix");
    await until(
      () => t.clock.pendingSleeps() === 1 && !isCodeFixWorking(t.dataDir),
      "the pass to end",
    );
    expect(t.runs.map((r) => r.input.jobId)).toEqual(["jobA"]);
    expect(t.service.waitingReason()).toMatch(/back/);
    const jobB = (await t.onDisk()).find((j) => j.id === "jobB");
    expect(jobB).toMatchObject({ state: "queued", tries: [] });
  });

  it("a stop during a try aborts it within one watch interval, kills the run, stops the brain and leaves the try uncounted", async () => {
    const t = await harness();
    await t.service.start();
    await t.service.enqueue(fault());
    await t.clock.advance(CHECK_MS);
    await until(() => t.runs.length === 1, "the first try");
    expect(t.brains).toHaveLength(1);
    const run = t.runs[0];
    if (run === undefined) throw new Error("no try");
    expect(run.deps.brain).toBe(t.brains[0]);

    // He comes back. The next watch tick must cut the try off.
    const backAt = t.clock.now();
    t.h.window = { ...AWAY, userAway: false };
    await t.clock.advance(WATCH_MS);
    expect(run.deps.signal.aborted).toBe(true);
    expect(run.abortedAt).not.toBeNull();
    expect((run.abortedAt ?? Infinity) - backAt).toBeLessThanOrEqual(WATCH_MS);
    await until(() => t.events.includes("cf-try-end"), "the try's end record");
    await until(() => !isCodeFixWorking(t.dataDir), "the working mark to clear");
    expect(t.brains[0]?.stops).toBe(1);
    expect(t.service.waitingReason()).toMatch(/back/);

    // An explicit end record (R31): the try is closed with an end time, not merely cut off.
    for (const job of [t.service.jobs()[0], (await t.onDisk())[0]]) {
      expect(job?.state).toBe("queued");
      expect(job?.tries[0]).toMatchObject({ n: 1, result: "interrupted" });
      expect(job?.tries[0]?.endedAt).not.toBeNull();
      expect(job && countedTries(job)).toBe(0);
    }

    // In the next window the job carries on with the next try number (R29) and a fresh brain.
    await until(() => t.clock.pendingSleeps() === 1, "the next check to be scheduled");
    t.h.window = { ...AWAY };
    await t.clock.advance(CHECK_MS);
    await until(() => t.runs.length === 2, "the second try");
    expect(t.runs[1]?.input.n).toBe(2);
    expect(t.brains).toHaveLength(2);
  });

  it("tries stop at maxAttempts with gave_up and onGaveUp once", async () => {
    const t = await harness();
    t.h.maxAttempts = 2;
    t.h.script = [failed("patch", "first feedback"), failed("patch", "second feedback")];
    await t.service.start();
    await t.service.enqueue(fault());
    await t.clock.advance(CHECK_MS);
    await until(() => t.gaveUp.length === 1, "the give-up");
    expect(t.runs.map((r) => [r.input.n, r.input.limit])).toEqual([
      [1, 2],
      [2, 2],
    ]);
    // Each try gets the last try's feedback, and the count of tries before it (R58).
    expect(t.runs.map((r) => r.input.feedback)).toEqual([null, "first feedback"]);
    expect(t.runs.map((r) => r.input.counted)).toEqual([0, 1]);
    expect(t.events.indexOf("cf-ended")).toBeLessThan(t.events.indexOf("onGaveUp"));
    expect(t.gaveUp[0]?.state).toBe("gave_up");
    expect((await t.onDisk())[0]?.state).toBe("gave_up");
    await until(() => !isCodeFixWorking(t.dataDir), "the pass to end");

    for (let i = 0; i < 4; i++) await t.clock.advance(CHECK_MS);
    expect(t.runs).toHaveLength(2);
    expect(t.gaveUp).toHaveLength(1);
    expect(t.events.filter((e) => e === "cf-ended")).toHaveLength(1);
  });

  it("Try again starts afresh the count the brain's temperature follows (R58)", async () => {
    const t = await harness();
    t.h.maxAttempts = 2;
    t.h.script = [failed("patch", "first feedback"), failed("patch", "second feedback")];
    await t.service.start();
    await t.service.enqueue(fault());
    await t.clock.advance(CHECK_MS);
    await until(() => t.gaveUp.length === 1, "the give-up");
    await until(() => !isCodeFixWorking(t.dataDir), "the pass to end");
    const job = t.service.jobs()[0];
    if (job === undefined) throw new Error("a job expected");
    // No outcome is scripted, so the try after Try again waits, and the count stays at three.
    await t.service.tryAgain(job.id);
    await until(() => t.clock.pendingSleeps() === 1, "the check to be scheduled");
    await t.clock.advance(CHECK_MS);
    await until(() => t.runs.length === 3, "the try after Try again");
    expect(t.runs.map((r) => r.input.counted)).toEqual([0, 1, 0]);
    // Try again also drops the feedback of the tries before it.
    expect(t.runs[2]?.input.feedback).toBeNull();
  });

  it("a pass writes cf-ready before onReady", async () => {
    const t = await harness();
    t.h.script = [{ kind: "passed", ready: READY }];
    await t.service.start();
    await t.service.enqueue(fault());
    await t.clock.advance(CHECK_MS);
    await until(() => t.ready.length === 1, "onReady");
    expect(t.events).toEqual(["cf-queued", "cf-try-start", "cf-try-end", "cf-ready", "onReady"]);
    expect(t.ready[0]).toMatchObject({ state: "ready", ready: READY });
    expect((await t.onDisk())[0]).toMatchObject({ state: "ready", ready: READY });
    // The queue is empty, so the brain is stopped and nothing more is scheduled.
    await until(() => t.brains[0]?.stops === 1, "the brain to stop");
    await until(() => t.clock.pendingSleeps() === 0, "the timers to end");
    expect(t.changed.at(-1)?.[0]?.state).toBe("ready");
  });

  it("the window is checked every 5 minutes only while a job is queued", async () => {
    const t = await harness();
    t.h.window = { ...AWAY, userAway: false };
    await t.service.start();
    expect(t.clock.pendingSleeps()).toBe(0);
    await t.clock.advance(4 * CHECK_MS);
    expect(t.probes).toEqual([]);

    await t.service.enqueue(fault());
    expect(t.clock.pendingSleeps()).toBe(1);
    const queuedAt = t.clock.now();
    await t.clock.advance(CHECK_MS - 1);
    expect(t.probes).toEqual([]);
    await t.clock.advance(1);
    expect(t.probes).toEqual([queuedAt + CHECK_MS]);
    await t.clock.advance(CHECK_MS);
    expect(t.probes).toEqual([queuedAt + CHECK_MS, queuedAt + 2 * CHECK_MS]);
    expect(t.service.waitingReason()).toMatch(/present/);

    // Nothing queued: nothing scheduled, nothing checked.
    const id = t.service.jobs()[0]?.id ?? "";
    await t.service.stopJob(id);
    expect(t.clock.pendingSleeps()).toBe(0);
    await t.clock.advance(4 * CHECK_MS);
    expect(t.probes).toHaveLength(2);
    expect(t.runs).toHaveLength(0);
  });

  it("isCodeFixWorking is true only while a try runs, per data folder", async () => {
    markCodeFixWorking("/data/a", true);
    expect(isCodeFixWorking("/data/a")).toBe(true);
    expect(isCodeFixWorking("/data/a/")).toBe(true);
    expect(isCodeFixWorking("/data/b")).toBe(false);
    markCodeFixWorking("/data/a", false);
    expect(isCodeFixWorking("/data/a")).toBe(false);

    const t = await harness();
    await t.service.start();
    await t.service.enqueue(fault());
    expect(isCodeFixWorking(t.dataDir)).toBe(false);
    await t.clock.advance(CHECK_MS);
    await until(() => t.runs.length === 1, "the first try");
    expect(t.runs[0]?.working).toBe(true);
    expect(t.runs[0]?.workingElsewhere).toBe(false);
    expect(isCodeFixWorking(t.dataDir)).toBe(true);
    expect(isCodeFixWorking(t.otherDataDir)).toBe(false);
    t.runs[0]?.settle({ kind: "passed", ready: READY });
    await until(() => t.ready.length === 1, "onReady");
    await until(() => !isCodeFixWorking(t.dataDir), "the working mark to clear");
  });

  it("when nothing fits and she runs on the managed server, that server writes the fix; when she runs in process, the job waits with a reason", async () => {
    const t = await harness();
    t.h.vram = 1 * GIB;
    const asked: ProviderCompletionRequest[] = [];
    t.h.server = {
      complete: async (req) => {
        asked.push(req);
        return { text: '{"answer":1}' };
      },
    };
    t.h.hook = async (call) => {
      const brain = call.deps.brain;
      if (brain === null) throw new Error("no brain");
      const text = await brain.ask({
        system: "s",
        user: "u",
        schema: {},
        maxTokens: 10,
        signal: call.deps.signal,
      });
      expect(text).toBe('{"answer":1}');
      return { kind: "passed", ready: { ...READY, brain: brain.label } };
    };
    await t.service.start();
    await t.service.enqueue(fault());
    await t.clock.advance(CHECK_MS);
    await until(() => t.ready.length === 1, "onReady");
    expect(t.brains).toHaveLength(0);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.dataClassification).toBe("local-only");
    expect((await t.onDisk())[0]?.tries[0]?.brain).toBe("managed server");

    const u = await harness();
    u.h.vram = 1 * GIB;
    await u.service.start();
    await u.service.enqueue(fault());
    await u.clock.advance(CHECK_MS);
    await until(() => u.service.waitingReason() !== null, "a waiting reason");
    expect(u.service.waitingReason()).toMatch(/no local brain fits/i);
    expect(u.runs).toHaveLength(0);
    expect(u.brains).toHaveLength(0);
    expect(u.service.jobs()[0]?.state).toBe("queued");
    expect(u.events).toEqual(["cf-queued"]);
    // It is checked again in the next window.
    await until(() => u.clock.pendingSleeps() === 1, "the next check to be scheduled");
    expect(isCodeFixWorking(u.dataDir)).toBe(false);
  });

  it("unknown free graphics memory or a missing TypeScript compiler makes the job wait with a reason", async () => {
    const t = await harness();
    t.h.vram = null;
    await t.service.start();
    await t.service.enqueue(fault());
    await t.clock.advance(CHECK_MS);
    await until(() => t.service.waitingReason() !== null, "a waiting reason");
    expect(t.service.waitingReason()).toMatch(/graphics memory/i);
    expect(t.runs).toHaveLength(0);

    await until(() => t.clock.pendingSleeps() === 1, "the next check to be scheduled");
    t.h.vram = 24 * GIB;
    t.h.ts = null;
    await t.clock.advance(CHECK_MS);
    await until(() => /TypeScript/.test(t.service.waitingReason() ?? ""), "the compiler reason");
    expect(t.runs).toHaveLength(0);
    // The compiler is looked for before any brain is loaded.
    expect(t.brains).toHaveLength(0);
    expect(t.events).toEqual(["cf-queued"]);
  });

  it("a brain-stage failure stops the brain, and the next try starts a fresh one", async () => {
    const t = await harness();
    t.h.script = [failed("brain", "no answer"), { kind: "passed", ready: READY }];
    await t.service.start();
    await t.service.enqueue(fault());
    await t.clock.advance(CHECK_MS);
    await until(() => t.ready.length === 1, "onReady");
    expect(t.brains).toHaveLength(2);
    expect(t.brains[0]?.stops).toBe(1);
    expect(t.runs[0]?.deps.brain).toBe(t.brains[0]);
    expect(t.runs[1]?.deps.brain).toBe(t.brains[1]);
  });

  it("a patch-stage failure keeps the brain for the next try in the same window", async () => {
    const t = await harness();
    t.h.script = [failed("patch", "bad edit"), { kind: "passed", ready: READY }];
    await t.service.start();
    await t.service.enqueue(fault());
    await t.clock.advance(CHECK_MS);
    await until(() => t.ready.length === 1, "onReady");
    expect(t.brains).toHaveLength(1);
    expect(t.runs[1]?.deps.brain).toBe(t.brains[0]);
    await until(() => t.brains[0]?.stops === 1, "the brain to stop with the queue empty");
  });

  it("a re-made job replays its fix with no brain (R30)", async () => {
    const newBase = { commit: "c".repeat(40), branch: "main" };
    const remade = { ...READY, base: newBase };
    const remadeJob = async (t: Awaited<ReturnType<typeof harness>>): Promise<void> => {
      await t.journal.append({ t: "cf-queued", jobId: "job1", at: 1, fault: fault() });
      await t.journal.append({ t: "cf-ready", jobId: "job1", at: 2, ready: READY });
      await t.journal.append({ t: "cf-remake", jobId: "job1", at: 3, base: newBase });
      t.h.script = [{ kind: "passed", ready: remade }];
      await t.service.start();
      await t.clock.advance(CHECK_MS);
      await until(() => t.ready.length === 1, "onReady");
    };

    // A brain would fit, but a replay does not load one.
    const t = await harness();
    await remadeJob(t);
    expect(t.runs[0]?.input.replay).toEqual(READY);
    expect(t.runs[0]?.input.base).toEqual(newBase);
    expect(t.runs[0]?.deps.brain).toBeNull();
    expect(t.brains).toHaveLength(0);
    expect((await t.onDisk())[0]).toMatchObject({ state: "ready", ready: remade, remake: null });
    expect((await t.onDisk())[0]?.tries[0]?.brain).toBe(READY.brain);

    // No brain could be had (no graphics memory reading, no managed server): it replays anyway.
    const u = await harness();
    u.h.vram = null;
    await remadeJob(u);
    expect(u.runs[0]?.input.replay).toEqual(READY);
    expect(u.service.waitingReason()).toBeNull();
  });

  it("a fix made on the last allowed try and re-made is replayed once, not given up, and the replay is not counted (I1)", async () => {
    const t = await harness();
    t.h.maxAttempts = 2;
    const newBase = { commit: "c".repeat(40), branch: "main" };
    const remade = { ...READY, base: newBase };
    await t.journal.append({ t: "cf-queued", jobId: "job1", at: 1, fault: fault() });
    await t.journal.append({ t: "cf-try-start", jobId: "job1", at: 2, n: 1, brain: "big" });
    await t.journal.append({
      t: "cf-try-end",
      jobId: "job1",
      at: 3,
      n: 1,
      result: "failed",
      stage: "isolate",
      summary: "x",
    });
    await t.journal.append({ t: "cf-try-start", jobId: "job1", at: 4, n: 2, brain: "big" });
    await t.journal.append({
      t: "cf-try-end",
      jobId: "job1",
      at: 5,
      n: 2,
      result: "passed",
      stage: null,
      summary: null,
    });
    await t.journal.append({ t: "cf-ready", jobId: "job1", at: 6, ready: READY });
    await t.journal.append({ t: "cf-remake", jobId: "job1", at: 7, base: newBase });
    t.h.script = [{ kind: "passed", ready: remade }];
    await t.service.start();
    await t.clock.advance(CHECK_MS);
    await until(() => t.ready.length === 1, "onReady");
    expect(t.runs).toHaveLength(1);
    expect(t.runs[0]?.input.replay).toEqual(READY);
    expect(t.gaveUp).toHaveLength(0);
    const job = (await t.onDisk())[0];
    expect(job).toMatchObject({ state: "ready", ready: remade });
    expect(job?.tries.map((x) => [x.n, x.replay])).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
    // The replay asked no brain and is no try of hers toward the limit.
    expect(job === undefined ? -1 : countedTries(job)).toBe(2);
  });

  it("gone ends the job cancelled with its reason, and no onGaveUp", async () => {
    const t = await harness();
    t.h.script = [{ kind: "gone", reason: "Its code is no longer in your folder." }];
    await t.service.start();
    await t.service.enqueue(fault());
    await t.clock.advance(CHECK_MS);
    await until(() => t.events.includes("cf-ended"), "the end record");
    const job = (await t.onDisk())[0];
    expect(job).toMatchObject({
      state: "cancelled",
      detail: "Its code is no longer in your folder.",
    });
    expect(job?.tries[0]?.endedAt).not.toBeNull();
    expect(t.gaveUp).toHaveLength(0);
    expect(t.ready).toHaveLength(0);
    await until(() => t.clock.pendingSleeps() === 0, "the timers to end");
  });

  it("stop() ends a running try with an end record, stops the brain, and leaves no timer or mark", async () => {
    const t = await harness();
    await t.service.start();
    await t.service.enqueue(fault());
    await t.clock.advance(CHECK_MS);
    await until(() => t.runs.length === 1, "the first try");
    await t.service.stop();
    expect(t.runs[0]?.deps.signal.aborted).toBe(true);
    expect(t.brains[0]?.stops).toBeGreaterThanOrEqual(1);
    expect(t.clock.pendingSleeps()).toBe(0);
    expect(isCodeFixWorking(t.dataDir)).toBe(false);
    const job = (await t.onDisk())[0];
    expect(job?.tries[0]).toMatchObject({ result: "interrupted" });
    expect(job?.tries[0]?.endedAt).not.toBeNull();

    const probes = t.probes.length;
    await t.clock.advance(12 * CHECK_MS);
    expect(t.probes).toHaveLength(probes);
    expect(t.runs).toHaveLength(1);
    // A stopped service takes no new job.
    await t.service.enqueue(fault("src/c.ts:3"));
    expect(t.clock.pendingSleeps()).toBe(0);
    expect(await t.journal.jobs()).toHaveLength(1);
  });

  it("stopJob cancels a working job and frees the window for the next; discard and tryAgain only in their states", async () => {
    const t = await harness();
    await t.service.start();
    await t.service.enqueue(fault("src/a.ts:1"));
    await t.service.enqueue(fault("src/b.ts:2"));
    const [first, second] = t.service.jobs();
    if (first === undefined || second === undefined) throw new Error("two jobs expected");
    await t.clock.advance(CHECK_MS);
    await until(() => t.runs.length === 1, "the first try");
    expect(t.runs[0]?.input.jobId).toBe(first.id);

    // Discard and Try again refuse a job in the wrong state.
    await t.service.discard(first.id);
    await t.service.tryAgain(first.id);
    await t.service.discard(second.id);
    expect(t.events.filter((e) => e === "cf-declined" || e === "cf-try-again")).toEqual([]);

    await t.service.stopJob(first.id);
    expect(t.runs[0]?.deps.signal.aborted).toBe(true);
    // The next job runs in the same window, with the same brain, without waiting for a check.
    await until(() => t.runs.length === 2, "the next job's try");
    expect(t.runs[1]?.input.jobId).toBe(second.id);
    expect(t.brains).toHaveLength(1);
    expect(t.brains[0]?.stops).toBe(0);
    const stopped = (await t.onDisk()).find((j) => j.id === first.id);
    expect(stopped).toMatchObject({ state: "cancelled", detail: "Stopped from the Repair log." });
    expect(stopped?.tries[0]).toMatchObject({ result: "interrupted" });
    // Stopping it again does nothing.
    await t.service.stopJob(first.id);
    expect(t.events.filter((e) => e === "cf-ended")).toHaveLength(1);

    t.runs[1]?.settle({ kind: "passed", ready: READY });
    await until(() => t.ready.length === 1, "onReady");
    await until(() => !isCodeFixWorking(t.dataDir), "the pass to end");
    await until(() => t.clock.pendingSleeps() === 0, "the timers to end");
    await t.service.stopJob(second.id);
    await t.service.tryAgain(second.id);
    expect(t.service.jobs().find((j) => j.id === second.id)?.state).toBe("ready");
    await t.service.discard(second.id);
    expect(t.service.jobs().find((j) => j.id === second.id)?.state).toBe("declined");
    await t.service.discard(second.id);
    await t.service.tryAgain(second.id);
    expect(t.service.jobs().find((j) => j.id === second.id)?.state).toBe("queued");
    expect(t.events.filter((e) => e === "cf-declined")).toHaveLength(1);
    expect(t.events.filter((e) => e === "cf-try-again")).toHaveLength(1);
    // Try again puts the job back in the queue, so the window is checked again.
    await until(() => t.clock.pendingSleeps() === 1, "the check to be scheduled");
  });

  it("enqueue joins the same fault, keeps a declined one quiet, refuses an invalid one, and schedules the check", async () => {
    const t = await harness();
    t.h.window = { ...AWAY, userAway: false };
    await t.service.start();
    await t.service.enqueue(fault());
    expect(t.clock.pendingSleeps()).toBe(1);
    const [job] = t.service.jobs();
    expect(job?.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    await t.service.enqueue(fault());
    expect(t.service.jobs()).toHaveLength(1);
    expect(t.service.jobs()[0]?.joined).toBe(1);
    expect(t.events).toEqual(["cf-queued", "cf-joined"]);

    await t.service.enqueue({ ...fault("src/z.ts:9"), errorName: "Error" } as never);
    await t.service.enqueue({ ...fault("src/z.ts:9"), callers: "x" } as never);
    expect(t.service.jobs()).toHaveLength(1);

    // A declined fault stays quiet.
    await t.journal.append({ t: "cf-ready", jobId: job?.id ?? "", at: 5, ready: READY });
    await t.service.discard(job?.id ?? "");
    expect(t.service.jobs()[0]?.state).toBe("declined");
    await t.service.enqueue(fault());
    expect(t.service.jobs()).toHaveLength(1);
    expect(t.events).toEqual(["cf-queued", "cf-joined", "cf-declined"]);

    // Another fault is a job of its own, with a different id.
    await t.service.enqueue(fault("src/other.ts:4"));
    const ids = t.service.jobs().map((j) => j.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it("markTold notes he was told of a ready or given-up job, in the log and the cache; a stopped service writes nothing", async () => {
    const t = await harness();
    t.h.window = { ...AWAY, userAway: false };
    await t.service.start();
    await t.service.enqueue(fault("src/a.ts:1"));
    await t.service.enqueue(fault("src/b.ts:2"));
    const [readyJob, gaveUpJob] = t.service.jobs();
    if (readyJob === undefined || gaveUpJob === undefined) throw new Error("two jobs expected");
    await t.journal.append({ t: "cf-ready", jobId: readyJob.id, at: 5, ready: READY });
    await t.journal.append({ t: "cf-ended", jobId: gaveUpJob.id, at: 6, outcome: "gave_up" });

    await t.service.markTold(readyJob.id);
    await t.service.markTold(gaveUpJob.id);
    expect(t.events).toEqual(["cf-queued", "cf-queued", "cf-told", "cf-told"]);
    const told = (jobs: CodeFixJob[] | undefined): unknown => jobs?.map((j) => [j.state, j.told]);
    const want = [
      ["ready", true],
      ["gave_up", true],
    ];
    expect(told(t.service.jobs())).toEqual(want);
    expect(told(t.changed.at(-1))).toEqual(want);
    expect(told(await t.onDisk())).toEqual(want);

    await t.service.stop();
    await t.service.markTold(readyJob.id);
    expect(t.events.filter((e) => e === "cf-told")).toHaveLength(2);
  });

  it("Apply, Undo and Discard wait for one another across jobs, not only within one (T10-229)", async () => {
    const t = await harness();
    await t.journal.append({ t: "cf-queued", jobId: "jobA", at: 1, fault: fault("src/a.ts:1") });
    await t.journal.append({ t: "cf-queued", jobId: "jobB", at: 2, fault: fault("src/b.ts:2") });
    await t.journal.append({ t: "cf-ready", jobId: "jobA", at: 3, ready: READY });
    await t.journal.append({ t: "cf-ready", jobId: "jobB", at: 4, ready: READY });
    let release = (): void => undefined;
    let inFirst = false;
    t.h.duringNextRead = () => {
      inFirst = true;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    const first = t.service.discard("jobA");
    const second = t.service.discard("jobB");
    await until(() => inFirst, "the first discard's read");
    // Job B's discard waits for job A's, though they are different jobs.
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(t.h.events.filter((e) => e === "cf-declined")).toEqual([]);
    release();
    await Promise.all([first, second]);
    const declined = (await t.onDisk()).filter((j) => j.state === "declined").map((j) => j.id);
    expect(declined).toEqual(["jobA", "jobB"]);
  });

  it("Discard, Stop and Try again say whether anything changed (T12-292)", async () => {
    const t = await harness();
    await t.journal.append({ t: "cf-queued", jobId: "jobA", at: 1, fault: fault("src/a.ts:1") });
    await t.journal.append({ t: "cf-ready", jobId: "jobA", at: 2, ready: READY });
    // A ready job cannot be stopped or tried again; it can be discarded once.
    expect(await t.service.stopJob("jobA")).toBe(false);
    expect(await t.service.tryAgain("jobA")).toBe(false);
    expect(await t.service.discard("jobA")).toBe("discarded");
    expect(await t.service.discard("jobA")).toBe("unchanged");
    expect(await t.service.tryAgain("jobA")).toBe(true);
    expect(await t.service.stopJob("jobA")).toBe(true);
    expect(await t.service.discard("no-such-job")).toBe("unchanged");
  });

  it("a start whose first read fails can be tried again, and then works (T9-207)", async () => {
    const t = await harness();
    await t.journal.append({ t: "cf-queued", jobId: "j1", at: 1, fault: fault() });
    t.h.duringNextRead = () => Promise.reject(new Error("disk said no"));
    await expect(t.service.start()).rejects.toThrow("disk said no");
    expect(t.service.jobs()).toEqual([]);
    // Tried again, the start reads the log.
    await t.service.start();
    expect(t.service.jobs().map((j) => j.id)).toEqual(["j1"]);
  });

  it.skipIf(!onLinux)(
    "start removes what a crash left: the try folders and git's record of their worktrees",
    async () => {
      const t = await harness();
      git(t.checkout, "commit", "-q", "--allow-empty", "-m", "init");
      const left = join(t.scratchDir, "code-fix", "job1-1");
      await mkdir(join(t.scratchDir, "code-fix"), { recursive: true });
      git(t.checkout, "worktree", "add", "-q", "--detach", left);
      await writeFile(join(t.scratchDir, "code-fix", "stray.txt"), "x");
      expect(git(t.checkout, "worktree", "list", "--porcelain")).toContain(left);
      await t.service.start();
      expect(existsSync(join(t.scratchDir, "code-fix"))).toBe(false);
      expect(git(t.checkout, "worktree", "list", "--porcelain")).not.toContain(left);
    },
  );

  it.skipIf(!onLinux)(
    "start leaves his own worktree entries alone, even one whose folder is missing (T10-235)",
    async () => {
      const t = await harness();
      git(t.checkout, "commit", "-q", "--allow-empty", "-m", "init");
      const his = join(t.otherDataDir, "his-worktree");
      await mkdir(t.otherDataDir, { recursive: true });
      git(t.checkout, "worktree", "add", "-q", "--detach", his);
      await rm(his, { recursive: true, force: true });
      const left = join(t.scratchDir, "code-fix", "job1-1");
      await mkdir(join(t.scratchDir, "code-fix"), { recursive: true });
      git(t.checkout, "worktree", "add", "-q", "--detach", left);
      await t.service.start();
      const listed = git(t.checkout, "worktree", "list", "--porcelain");
      expect(listed).toContain(his);
      expect(listed).not.toContain(left);
    },
  );
});
