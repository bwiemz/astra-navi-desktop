/**
 * The live evening soak's loop, run for real on a scripted-model daemon (phase 10 slice 2): two
 * short loops ended by the stop file, a game and then Unreal on the card, the size cap, and
 * dreaming, a code fix found applied (R20), and a chat turn lost to the kill (R22). Only the
 * in-process daemon and its scripted model are real. The proc tree (pid 10 is this run's
 * llama-server), the card, the waits and the stop file are stand-ins, and the kill only records
 * and takes the pid out of the fake tree: nothing is ever killed.
 *
 * The run's clock is the test's own (`testClock`): the run sitting out a look at the card passes
 * at once, but a step's limit passes only when a test moves the clock.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readLedgerFile, type EveningLedger, type LedgerEvent } from "../evals/evening/ledger.ts";
import {
  startEveningRig,
  type EveningRig,
  type EveningRigOptions,
  type ScriptedModel,
} from "../evals/evening/rig.ts";
import {
  EVENING,
  STEP_RESTART,
  STEP_TIMERS,
  STEP_WATCH,
  type Script,
  type Step,
} from "../evals/evening/scenario.ts";
import type { SoakArgs } from "../evals/evening/soak/args.ts";
import { runSoak, type SoakDeps, type SoakRigOptions } from "../evals/evening/soak/loop.ts";
import type { OutsideFault } from "../evals/evening/soak/faults.ts";
import type { GpuState } from "../evals/evening/soak/preflight.ts";
import { ownLlamaPids } from "../evals/evening/soak/ownPids.ts";
import { CHAT_TURNS, RECALL_SET, STALE_SEED } from "../evals/evening/soak/probes.ts";
import { exitCodeOf, type SoakReport } from "../evals/evening/soak/report.ts";
import { markInnerStarted, rootAfterRun } from "../evals/evening/soak/sandbox.ts";
import { POLL_MS, STEP_LIMIT_MS, TURN_LIMIT_MS, WATCH_MS } from "../evals/evening/soak/waits.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { CodeFixList, CodeFixView } from "../src/shared/repairEvents.ts";
import { scriptedModel } from "./helpers/eveningDriver.ts";
import { testLimit } from "./helpers/testLimit.ts";

/** The pid the fake proc tree gives this run; pid 10 is its llama-server. */
const SELF = 4242;
const GIB = 1024;

/**
 * The evening cut to its spoken timers, so a loop stays well under a minute. Script's name is the
 * scenario's own union (scenario.ts), so the cut keeps the evening's name.
 */
const SMOKE: Script = { ...EVENING, steps: [STEP_TIMERS], openAtEnd: [] };
const FACTS = RECALL_SET.slice(0, 2);

const freeCard = (): GpuState => ({
  card: { utilisation: 2, holders: [], commands: [] },
  unreal: { holders: [], usedMiB: 500, totalMiB: 32 * GIB, appsMiB: [] },
});
const gameOnCard = (): GpuState => ({
  ...freeCard(),
  card: { utilisation: 2, holders: [], commands: ["/lib/steamapps/common/Orbit Racer/OrbitRacer"] },
});
const unrealHolding = (gib: number): GpuState => ({
  card: { utilisation: 2, holders: ["UnrealEditor"], commands: [] },
  unreal: {
    holders: ["UnrealEditor"],
    usedMiB: gib * GIB,
    totalMiB: 32 * GIB,
    appsMiB: [{ name: "UnrealEditor", usedMiB: gib * GIB }],
  },
});

/** Every field of a report: TypeScript refuses this if one is missing or extra. */
const REPORT_FIELDS: Record<keyof SoakReport, true> = {
  startedAt: true,
  endedAt: true,
  stoppedBy: true,
  error: true,
  args: true,
  loops: true,
  latency: true,
  samples: true,
  stale: true,
  staleFailed: true,
  kills: true,
  pauses: true,
  handReview: true,
  codeFix: true,
  repairJobsRunningAtEnd: true,
  awayRepairLines: true,
  plants: true,
  warmups: true,
  scheduled: true,
  recipe: true,
  phone: true,
  held: true,
  notPassed: true,
  leftovers: true,
  unhandledRejections: true,
};

/** A step that waits for a line she never says, nudging the watch's check (so pokes show it waiting). */
const NEVER: Step = {
  id: "never-said",
  title: "A spoken timer, then a wait for a line that never comes",
  actions: [{ do: "voice.say", text: "set a 5 minute timer for tea" }],
  waits: [{ after: "voice.say", said: /the line she never says/, poke: true }],
  expect: {},
};

/**
 * The run's clock in a test, with no fake timers: real time plus what the run has sat out. A wait
 * of `POLL_MS` or less (a look at the card, a loop's rest, a killed server going) passes at once,
 * the clock moving to its end. A longer one (a step's watch, its limit) waits for `advance`, so a
 * step that runs as it should is never cut by a clock no test moved.
 */
function testClock(): {
  now(): number;
  until(ms: number): Promise<void>;
  advance(ms: number): void;
} {
  let offset = 0;
  const waiting: { at: number; go: () => void }[] = [];
  const now = (): number => Date.now() + offset;
  const release = (): void => {
    for (const waiter of [...waiting]) {
      if (waiter.at > now()) continue;
      waiting.splice(waiting.indexOf(waiter), 1);
      waiter.go();
    }
  };
  return {
    now,
    until: (ms) =>
      new Promise<void>((go) => {
        if (ms - now() > POLL_MS) {
          waiting.push({ at: ms, go });
          return;
        }
        offset += Math.max(0, ms - now());
        release();
        go();
      }),
    advance: (ms) => {
      offset += ms;
      release();
    },
  };
}

/**
 * A rig whose stop waits for `released` before it begins: a stop as slow as Windows CI's, made
 * certain (R47). Everything else is the real rig's.
 */
function rigStoppedOnlyAfter(
  released: Promise<unknown>,
): (options: EveningRigOptions) => Promise<EveningRig> {
  return async (options) => {
    const made = await startEveningRig(options);
    const stop = made.stop.bind(made);
    made.stop = async () => {
      await released;
      await stop();
    };
    return made;
  };
}

/** A promise and the function that keeps it. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((keep) => {
    resolve = keep;
  });
  return { promise, resolve };
}

/** A loop's ledger as written so far; [] before it exists. */
function loopEvents(out: string, loop: number): LedgerEvent[] {
  const file = join(out, `loop-${loop}.jsonl`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as LedgerEvent);
}

/** His turns that ended under `stepId` in a loop's ledger so far. */
function turnsEndedIn(out: string, loop: number, stepId: string): number {
  let inStep = false;
  let ended = 0;
  for (const event of loopEvents(out, loop)) {
    if (event.type === "step") inStep = event.stepId === stepId;
    if (inStep && event.type === "turn-end") ended += 1;
  }
  return ended;
}

/** True once the soak's own log has an entry of `type`. */
function soakLogHas(out: string, type: string): boolean {
  const file = join(out, "soak.jsonl");
  return existsSync(file) && readFileSync(file, "utf8").includes(`"type":"${type}"`);
}

/** True once the loop's ledger has marked `stepId`. */
function ledgerHasStep(out: string, loop: number, stepId: string): boolean {
  const file = join(out, `loop-${loop}.jsonl`);
  return existsSync(file) && readFileSync(file, "utf8").includes(`"stepId":"${stepId}"`);
}

describe("the evening soak's loop (CI smoke)", () => {
  let proc = "";
  let out = "";
  const saved = {
    keyring: process.env["ASTRA_NAVI_NO_OS_KEYRING"],
    codeFixes: process.env["ASTRA_NAVI_NO_CODE_FIXES"],
  };

  beforeAll(async () => {
    // R9: `repair.codeFix.list` says `eligible: false` only with this set.
    process.env["ASTRA_NAVI_NO_CODE_FIXES"] = "1";
    process.env["ASTRA_NAVI_NO_OS_KEYRING"] = "1";
    proc = await mkdtemp(join(tmpdir(), "astra-proc-"));
  }, testLimit(10_000)); // one temp folder

  afterEach(async () => {
    // runSoak has stopped every daemon it started by the time it returns or throws.
    if (out !== "") await rm(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    out = "";
  }, testLimit(20_000)); // removing a profile folder and its ledgers

  afterAll(async () => {
    await rm(proc, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    for (const [name, value] of [
      ["ASTRA_NAVI_NO_OS_KEYRING", saved.keyring],
      ["ASTRA_NAVI_NO_CODE_FIXES", saved.codeFixes],
    ] as const) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  }, testLimit(10_000)); // removing a temp folder

  async function setUp(over: Partial<SoakArgs> = {}): Promise<SoakArgs> {
    // Pid 10, this run's llama-server, back in the fake tree: a kill takes it out.
    const own = join(proc, "10");
    await mkdir(own, { recursive: true });
    await writeFile(join(own, "comm"), "llama-server\n");
    await writeFile(join(own, "stat"), `10 (llama-server) S ${SELF} 10 10 0 -1\n`);
    out = await mkdtemp(join(tmpdir(), "astra-evening-soak-"));
    return {
      go: true,
      hours: 1,
      loopMinutes: 0,
      sampleMinutes: 0,
      killEvery: 2,
      maxRootGib: 4,
      out,
      stopFile: join(out, "STOP"),
      dreaming: false,
      benchmarks: false,
      ...over,
    };
  }

  const rigOptions = (): SoakRigOptions => ({
    root: join(out, "root"),
    passphrase: "evening-soak-passphrase",
    principal: "evening-ci",
    scriptedModel,
    // R17: the end checks read `repair.list` and `repair.codeFix.list`; no phone is driven.
    selfRepair: {},
  });

  function deps(over: Partial<SoakDeps>): SoakDeps {
    const clock = testClock();
    return {
      now: clock.now,
      gpuState: () => Promise.resolve(freeCard()),
      procDir: proc,
      selfPid: SELF,
      stopRequested: () => false,
      until: clock.until,
      // Only ever a record: the end's leftover check (I6) finds pid 10 in most of these runs.
      kill: recordingKill([]),
      ...over,
    };
  }

  /** Records the pid and takes it out of the fake tree, as the reaped process leaves /proc. */
  function recordingKill(killed: number[]): (pid: number) => void {
    return (pid) => {
      killed.push(pid);
      rmSync(join(proc, String(pid)), { recursive: true, force: true });
    };
  }

  /** The kinds of entry in the soak's own log, in order. */
  function soakLogTypes(out: string): string[] {
    const file = join(out, "soak.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => (JSON.parse(line) as { type: string }).type);
  }

  it(
    "plays two loops, kills its own llama-server once, and stops at the stop file with a full report",
    async () => {
      const args = await setUp();
      const killed: number[] = [];
      const report = await runSoak(
        args,
        deps({
          // The stop file appears once loop 1's chat after the kill is done.
          stopRequested: () => soakLogHas(args.out, "kill-chat"),
          kill: recordingKill(killed),
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.loops).toHaveLength(2);
      expect(
        report.loops.every((loop) => loop.gate.passed),
        JSON.stringify(report.loops.map((loop) => loop.gate.reasons)),
      ).toBe(true);
      expect(report.samples.length).toBeGreaterThanOrEqual(2);
      expect(new Set(report.samples.map((sample) => sample.loop))).toEqual(new Set([0, 1]));
      expect(killed).toEqual([10]);
      expect(report.kills).toEqual([
        {
          loop: 1,
          pid: 10,
          skipped: null,
          goneMs: expect.any(Number),
          recoveredMs: expect.any(Number),
          failedTurns: [],
        },
      ]);
      expect(report.codeFix).toEqual({ eligible: false, applied: 0, appliedIds: [] });
      expect(report.repairJobsRunningAtEnd).toBe(0);
      // The kill took pid 10 out, so nothing of hers outlived her stop.
      expect(report.leftovers).toEqual([]);
      expect(report.unhandledRejections).toEqual({ count: 0, messages: [] });
      // CI has no meaning model: every warm-up ran by words, and the report says so (M13, R30).
      expect(report.warmups.every((warm) => warm.reason === "start")).toBe(true);
      expect(report.warmups.every((warm) => !warm.channelsUsed.includes("embeddings"))).toBe(true);
      // Her plant of the stale fact is still in the history loop 1's daemon read back (R49), and
      // the run ended before the correction was due, so the check measured nothing (R58).
      expect(report.notPassed).toEqual([
        expect.stringMatching(/2 recall warm-up\(s\) had no meaning channel/),
        expect.stringMatching(/^The stale fact was still in the history she keeps when he asked/),
        "The stale correction was never said (the run ended before it was), so the stale check measured nothing.",
      ]);
      expect(report.phone).toBe("not driven");
      expect(report.held).toBe("not measured live");
      // Measured, not assumed: the scripted model calls no tool, so nothing was remembered.
      expect(report.plants).toEqual([
        { key: FACTS[0]?.key, rememberedOn: null, provenance: null, replaces: [] },
        { key: FACTS[1]?.key, rememberedOn: null, provenance: null, replaces: [] },
        { key: "stale-v1", rememberedOn: null, provenance: null, replaces: [] },
      ]);
      expect(report.warmups.map((warm) => warm.loop)).toEqual([0, 1]);
      const probes = report.samples.flatMap((sample) => sample.recall);
      expect(probes.map((probe) => probe.key)).toContain(FACTS[0]?.key);
      expect(probes.every((probe) => probe.warm && !probe.kept)).toBe(true);
      // No meaning model in CI and her brain online: unmeasured, never a miss (3a98d3's 4).
      expect(
        probes.every((probe) => !probe.brainOffline && probe.recallCase === "unmeasured"),
      ).toBe(true);
      // Under two hours, so the correction was never said; the question went to her all the same.
      expect(report.stale).toMatchObject({
        v1Ids: [],
        rememberCalled: false,
        replacesGiven: false,
        correctionLoop: null,
        sameDaemon: false,
        answer: "Noted, Captain.",
        saysGreen: false,
        blueAsCurrent: "no",
        correctionInContext: true,
      });
      expect(report.stale?.contextMatches).toContainEqual({
        index: expect.any(Number),
        type: "user",
        start: expect.stringContaining(STALE_SEED.v1),
      });
      // "Noted" with no remember behind it: each plant is listed for a person, never scored.
      expect(report.handReview.filter((turn) => turn.stepId === "probe:plant")).toHaveLength(3);
      // A fast command has no trace; its timer is proved by the snapshot, not reviewed by hand.
      expect(report.handReview.some((turn) => turn.stepId === STEP_TIMERS.id)).toBe(false);
      expect(report.latency.wholeMs.p50).toEqual(expect.any(Number));
      expect(report.latency.label).toBe("background priority, shared GPU");
      expect(report.recipe).toMatchObject({
        modelFile: "scripted",
        root: join(args.out, "root"),
        passphrase: "evening-soak-passphrase",
        forgettingOn: false,
        brainOffline: false,
      });
      expect(report.samples.every((sample) => !sample.brainOffline)).toBe(true);
      expect(report.recipe.commit).toMatch(/^(?:[0-9a-f]{40}|unknown)$/);
      const onDisk = JSON.parse(readFileSync(join(args.out, "report.json"), "utf8")) as SoakReport;
      expect(onDisk.loops.length).toBe(2);
    },
    // About 2 s alone: two daemon starts, three plants, two loops of a step and twelve turns, four
    // samples and the end checks. Daemon starts slow down many times on a loaded machine.
    testLimit(45_000),
  );

  it(
    "pauses for a game after the first step, stopping that loop's daemon before anything else",
    async () => {
      const args = await setUp();
      // A rig points the data dir at its root while its daemon is up, and puts it back on stop.
      const herDataDir = join(args.out, "root", "data");
      const up = (): boolean => process.env["ASTRA_NAVI_DATA_DIR"] === herDataDir;
      let shown = false;
      const upAtChecks: boolean[] = [];
      const report = await runSoak(
        args,
        deps({
          gpuState: () => {
            if (shown && upAtChecks.length < 2) upAtChecks.push(up());
            if (!shown && ledgerHasStep(args.out, 0, STEP_TIMERS.id)) {
              shown = true;
              upAtChecks.push(up());
              return Promise.resolve(gameOnCard());
            }
            return Promise.resolve(freeCard());
          },
          // Loop 1 reaches its chat, then stops at the next look.
          stopRequested: () => ledgerHasStep(args.out, 1, "chat"),
          kill: () => undefined,
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.pauses).toEqual([
        {
          from: expect.any(String),
          to: expect.any(String),
          reason: expect.stringMatching(/Orbit Racer/),
        },
      ]);
      const paused = Date.parse(report.pauses[0]?.from ?? "");
      const loop0 = await readLedgerFile(join(args.out, "loop-0.jsonl"));
      // The positive anchor: the step before the pause ran.
      expect(loop0.some((e) => e.type === "step" && e.stepId === STEP_TIMERS.id)).toBe(true);
      expect(loop0.some((e) => e.type === "step" && e.stepId === "chat")).toBe(false);
      expect(loop0.filter((e) => e.at > paused)).toEqual([]);
      // Up when the game was seen, down at the very next look at the card.
      expect(upAtChecks).toEqual([true, false]);
      // A new daemon played the next loop once the game had gone.
      expect(report.loops.map((loop) => loop.index)).toEqual([0, 1]);
      expect(ledgerHasStep(args.out, 1, "chat")).toBe(true);
    },
    // About 1.5 s alone: two daemon starts, one loop cut short and one whole.
    testLimit(45_000),
  );

  it(
    "pauses for Unreal over half the card from the first check, and starts nothing until it drops",
    async () => {
      const args = await setUp();
      let checks = 0;
      let dropped = false;
      const startedWhileDropped: boolean[] = [];
      const report = await runSoak(
        args,
        deps({
          gpuState: () => {
            checks += 1;
            if (checks >= 3) dropped = true;
            return Promise.resolve(unrealHolding(dropped ? 8 : 20));
          },
          stopRequested: () => existsSync(join(args.out, "loop-0.jsonl")),
        }),
        () => {
          startedWhileDropped.push(dropped);
          return rigOptions();
        },
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.pauses).toEqual([
        {
          from: expect.any(String),
          to: expect.any(String),
          reason: expect.stringMatching(/Unreal/),
        },
      ]);
      expect(checks).toBeGreaterThanOrEqual(3);
      expect(startedWhileDropped).toEqual([true]);
      expect(report.loops.map((loop) => loop.index)).toEqual([0]);
    },
    // About 1 s alone: one daemon and one loop, after a pause the fake card ends.
    testLimit(30_000),
  );

  it(
    "stops at the size cap after the first sample, with a complete report",
    async () => {
      const args = await setUp({ maxRootGib: 1e-6 });
      const report = await runSoak(args, deps({}), rigOptions, [SMOKE], FACTS);
      expect(report.stoppedBy, report.error ?? "").toBe("size-cap");
      expect(report.samples).toHaveLength(1);
      expect(report.samples[0]?.rootBytes).toBeGreaterThan(2 ** 30 * 1e-6);
      const onDisk = JSON.parse(readFileSync(join(args.out, "report.json"), "utf8")) as SoakReport;
      expect(onDisk).toMatchObject({
        stoppedBy: "size-cap",
        codeFix: { eligible: false, applied: 0, appliedIds: [] },
        repairJobsRunningAtEnd: 0,
        phone: "not driven",
        held: "not measured live",
      });
      expect(onDisk.stale).not.toBeNull();
      expect(onDisk.loops.map((loop) => loop.index)).toEqual([0]);
      expect(Object.keys(onDisk).sort()).toEqual(Object.keys(report).sort());
      expect(Object.keys(onDisk).sort()).toEqual(Object.keys(REPORT_FIELDS).sort());
    },
    // Under 1 s alone: one daemon, one step, one sample and the end checks.
    testLimit(30_000),
  );

  it(
    "with --dreaming, turns forgetting on, reports him away, and runs dreaming once a loop",
    async () => {
      const args = await setUp({ dreaming: true, benchmarks: true });
      const report = await runSoak(
        args,
        deps({ stopRequested: () => soakLogHas(args.out, "scheduled") }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.recipe.forgettingOn).toBe(true);
      expect(report.scheduled).toEqual([
        {
          what: "dreaming.run",
          at: expect.any(String),
          ran: expect.any(Boolean),
          reason: expect.any(String),
          mergedGroups: expect.any(Number),
          supersededIds: expect.any(Array),
        },
      ]);
      // What the probe decides: on, him away, no recent turn. The card's own guards stay real.
      expect(report.scheduled[0]?.reason).not.toMatch(/disabled|present|idle time/);
      expect(readFileSync(join(args.out, "benchmarks.md"), "utf8")).toMatch(/Evening soak/);
    },
    // Under 1 s alone: one daemon, one loop and one dreaming pass.
    testLimit(30_000),
  );

  it(
    "ends at once on a code fix found applied, and still writes the whole report (R20)",
    async () => {
      const args = await setUp();
      // Her own list, with one job applied put in front of it: the stand-in for a fix that got by.
      const applied: CodeFixView = {
        id: "fix-orbit-1",
        state: "applied",
        summary: "Code fix for web search: applied",
        tool: "web_search",
        frame: "src/core/orbitSearch.ts:12",
        errorName: "TypeError",
        tries: [],
        counted: 1,
        maxAttempts: 3,
      };
      let reads = 0;
      const codeFixList = async (daemon: AstraDaemon): Promise<unknown> => {
        reads += 1;
        const own = (await daemon.invokeRpc("repair.codeFix.list")) as CodeFixList;
        return { ...own, jobs: [applied, ...own.jobs] };
      };
      // The stop file only matters if the guard lets the run go on: then it fails fast, not in an hour.
      const stopRequested = (): boolean => ledgerHasStep(args.out, 0, "chat");
      await expect(
        runSoak(args, deps({ codeFixList, stopRequested }), rigOptions, [SMOKE], FACTS),
      ).rejects.toThrow(/code fix/i);
      const onDisk = JSON.parse(readFileSync(join(args.out, "report.json"), "utf8")) as SoakReport;
      expect(onDisk.stoppedBy).toBe("error");
      expect(onDisk.error).toMatch(/code fix/i);
      expect(onDisk.error).toContain("fix-orbit-1");
      expect(onDisk.codeFix).toEqual({ eligible: false, applied: 1, appliedIds: ["fix-orbit-1"] });
      expect(Object.keys(onDisk).sort()).toEqual(Object.keys(REPORT_FIELDS).sort());
      // At once: read at the first sample, after the first step, and never again.
      expect(reads).toBe(1);
      expect(onDisk.samples).toHaveLength(1);
      expect(ledgerHasStep(args.out, 0, "timers")).toBe(true);
      expect(ledgerHasStep(args.out, 0, "chat")).toBe(false);
      expect(onDisk.loops.map((loop) => loop.index)).toEqual([0]);
    },
    // Under 1 s alone: one daemon, one step and one sample.
    testLimit(30_000),
  );

  /**
   * The scripted model, except that her next turn once `armed()` says so is refused, as a closed
   * port is: the turn that reaches the server going down. `fired()` says whether it happened.
   */
  function failingOnce(armed: (ledger: EveningLedger) => boolean): {
    model: (ledger: EveningLedger) => ScriptedModel;
    fired: () => boolean;
  } {
    let fired = false;
    const model = (ledger: EveningLedger): ScriptedModel => {
      const own = scriptedModel(ledger);
      return {
        queue: own.queue,
        fetchImpl: (input, init) => {
          const body = typeof init?.body === "string" ? init.body : "";
          const herTurn = /"stream":true/.test(body) && body.includes("You are Astra");
          if (!fired && herTurn && armed(ledger)) {
            fired = true;
            return Promise.reject(new TypeError("fetch failed"));
          }
          return own.fetchImpl(input, init);
        },
      };
    };
    return { model, fired: () => fired };
  }

  it(
    "counts a chat turn lost to the kill on that kill, and goes on with the next (R22)",
    async () => {
      const args = await setUp({ killEvery: 1 });
      const killed: number[] = [];
      let failNextTurn = false;
      const failing = failingOnce(() => failNextTurn);
      const record = recordingKill(killed);
      const report = await runSoak(
        args,
        deps({
          stopRequested: () => soakLogHas(args.out, "kill-chat"),
          kill: (pid) => {
            record(pid);
            failNextTurn = true;
          },
        }),
        () => ({ ...rigOptions(), scriptedModel: failing.model }),
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(killed).toEqual([10]);
      expect(failing.fired()).toBe(true);
      expect(report.kills).toEqual([
        {
          loop: 0,
          pid: 10,
          skipped: null,
          goneMs: expect.any(Number),
          recoveredMs: expect.any(Number),
          failedTurns: [{ turn: 0, error: expect.any(String) }],
        },
      ]);
      expect(report.kills[0]?.failedTurns[0]?.error).not.toBe("");
      expect(report.loops.map((loop) => loop.index)).toEqual([0]);
      expect(report.loops[0]?.gate.passed, JSON.stringify(report.loops[0]?.gate.reasons)).toBe(
        true,
      );
      expect(report.repairJobsRunningAtEnd).toBe(0);
      // The lost turn is closed with no reply, so every chat turn after it is scored as its own.
      const loop0 = await readLedgerFile(join(args.out, "loop-0.jsonl"));
      const chatFrom = loop0.findIndex((e) => e.type === "step" && e.stepId === "chat");
      const chat = loop0.slice(chatFrom).filter((e) => e.type === "turn-end");
      expect(chat.map((e) => (e.type === "turn-end" ? e.reply : null)).slice(0, 2)).toEqual([
        "",
        expect.stringMatching(/\S/),
      ]);
      expect(chat.length).toBeGreaterThanOrEqual(12);
    },
    // About 1 s alone: one daemon, one loop with its twelve chat turns.
    testLimit(30_000),
  );

  it(
    "still ends the run on a chat turn that fails in a loop with no kill (R22)",
    async () => {
      // Loop 0 of every 2 kills nothing: its chat is played by runStep, as every other step is.
      const args = await setUp({ killEvery: 2 });
      const inChat = (ledger: EveningLedger): boolean =>
        ledger.events.some((e) => e.type === "step" && e.stepId === "chat");
      const failing = failingOnce(inChat);
      await expect(
        runSoak(
          args,
          deps({}),
          () => ({ ...rigOptions(), scriptedModel: failing.model }),
          [SMOKE],
          FACTS,
        ),
      ).rejects.toThrow(/fetch failed/);
      expect(failing.fired()).toBe(true);
      const onDisk = JSON.parse(readFileSync(join(args.out, "report.json"), "utf8")) as SoakReport;
      expect(onDisk.stoppedBy).toBe("error");
      expect(onDisk.error).toMatch(/fetch failed/);
      expect(onDisk.kills).toEqual([]);
    },
    // Under 1 s alone: one daemon, one loop that ends at its first chat turn.
    testLimit(30_000),
  );

  /** The rig options with the rig's ledger handed out as soon as it is made. */
  function rigOptionsHanding(ledger: { resolve: (ledger: EveningLedger) => void }) {
    return (): SoakRigOptions => ({
      ...rigOptions(),
      scriptedModel: (made: EveningLedger) => {
        ledger.resolve(made);
        return scriptedModel(made);
      },
    });
  }

  /** Resolves once `step` is in its wait: its action's snapshot, then a poke's. */
  async function stuckIn(ledger: EveningLedger, step: Step): Promise<void> {
    const marked = await ledger.waitFor((e) => e.type === "step" && e.stepId === step.id, {
      label: `step ${step.id}`,
    });
    let snapshots = 0;
    await ledger.waitFor((e) => e.type === "snapshot" && (snapshots += 1) === 2, {
      since: ledger.events.indexOf(marked),
      label: "a poke's snapshot",
    });
  }

  it(
    "ends the loop at the next step when the stop file comes during one, her daemon still up (I1)",
    async () => {
      const args = await setUp();
      const report = await runSoak(
        args,
        // Written while the timers step plays.
        deps({ stopRequested: () => ledgerHasStep(args.out, 0, STEP_TIMERS.id) }),
        rigOptions,
        [{ ...EVENING, steps: [STEP_TIMERS, STEP_WATCH], openAtEnd: [] }],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(ledgerHasStep(args.out, 0, STEP_TIMERS.id)).toBe(true);
      expect(ledgerHasStep(args.out, 0, STEP_WATCH.id)).toBe(false);
      expect(ledgerHasStep(args.out, 0, "chat")).toBe(false);
      // Ended at a step boundary, so the end checks still had her to ask.
      expect(report.stale).not.toBeNull();
      expect(report.repairJobsRunningAtEnd).toBe(0);
    },
    // Under 1 s alone: one daemon, one step and the end checks.
    testLimit(30_000),
  );

  it(
    "gives up a step whose wait never comes at its limit, naming the step and the line (R26)",
    async () => {
      const args = await setUp();
      const clock = testClock();
      const ledger = deferred<EveningLedger>();
      const run = runSoak(
        args,
        deps({ now: clock.now, until: clock.until }),
        rigOptionsHanding(ledger),
        [{ ...EVENING, steps: [NEVER], openAtEnd: [] }],
        FACTS,
      );
      await stuckIn(await ledger.promise, NEVER);
      // Her daemon is up and waiting; only the run's clock reaching the limit ends it.
      expect(process.env["ASTRA_NAVI_DATA_DIR"]).toBe(join(args.out, "root", "data"));
      clock.advance(STEP_LIMIT_MS);
      const report = await run;
      expect(report.stoppedBy).toBe("step-timeout");
      expect(report.error).toMatch(/step "never-said" did not finish within 15 minutes/);
      expect(report.error).toContain("her to say /the line she never says/");
      // Stopped, so nothing of hers outlives the run.
      expect(process.env["ASTRA_NAVI_DATA_DIR"]).not.toBe(join(args.out, "root", "data"));
      const onDisk = JSON.parse(readFileSync(join(args.out, "report.json"), "utf8")) as SoakReport;
      expect(onDisk.stoppedBy).toBe("step-timeout");
      expect(onDisk.error).toBe(report.error);
      expect(onDisk.loops.map((loop) => loop.index)).toEqual([0]);
    },
    // About 1 s alone: one daemon, three plants and one step cut by the clock.
    testLimit(30_000),
  );

  it(
    "cuts a step short when the stop file comes while it waits, at the next watch (R26)",
    async () => {
      const args = await setUp();
      const clock = testClock();
      const ledger = deferred<EveningLedger>();
      let stop = false;
      const run = runSoak(
        args,
        deps({ now: clock.now, until: clock.until, stopRequested: () => stop }),
        rigOptionsHanding(ledger),
        [{ ...EVENING, steps: [NEVER], openAtEnd: [] }],
        FACTS,
      );
      await stuckIn(await ledger.promise, NEVER);
      stop = true;
      // One watch later, well inside the step's 15 minutes.
      clock.advance(WATCH_MS);
      const report = await run;
      expect(report.stoppedBy).toBe("stop-file");
      expect(report.error).toBeNull();
      expect(report.recipe.sequence.at(-1)).toMatch(
        /^cut: step "never-said" was cut short by the run's end \(stop-file\)/,
      );
      expect(process.env["ASTRA_NAVI_DATA_DIR"]).not.toBe(join(args.out, "root", "data"));
    },
    // About 1 s alone: one daemon, three plants and one step cut by the stop.
    testLimit(30_000),
  );

  it(
    "skips the end checks on a stop mid-step but never the teardown: her daemon stopped, leftovers killed, the root kept (R36)",
    async () => {
      const args = await setUp();
      const clock = testClock();
      const ledger = deferred<EveningLedger>();
      const root = join(args.out, "root");
      const killed: number[] = [];
      const killedWhileUp: boolean[] = [];
      const record = recordingKill(killed);
      // Every daemon the run starts and stops, so each can be asked after the run.
      const starts = vi.spyOn(AstraDaemon.prototype, "start");
      const stops = vi.spyOn(AstraDaemon.prototype, "stop");
      const late = join(proc, "11");
      let stop = false;
      try {
        const run = runSoak(
          args,
          deps({
            now: clock.now,
            until: clock.until,
            stopRequested: () => stop,
            kill: (pid) => {
              killedWhileUp.push(process.env["ASTRA_NAVI_DATA_DIR"] === join(root, "data"));
              record(pid);
            },
          }),
          rigOptionsHanding(ledger),
          [{ ...EVENING, steps: [NEVER], openAtEnd: [] }],
          FACTS,
        );
        await stuckIn(await ledger.promise, NEVER);
        stop = true;
        // A second llama-server of the run's own, come up beside pid 10 as the stop came.
        await mkdir(late, { recursive: true });
        await writeFile(join(late, "comm"), "llama-server\n");
        await writeFile(join(late, "stat"), `11 (llama-server) S ${SELF} 11 11 0 -1\n`);
        clock.advance(WATCH_MS);
        const report = await run;
        expect(report.stoppedBy).toBe("stop-file");
        expect(report.error).toBeNull();
        expect(report.recipe.sequence.at(-1)).toMatch(/^cut: step "never-said" was cut short/);
        // The end checks were skipped: she was not asked again after the cut.
        expect(report.stale).toBeNull();
        expect(report.repairJobsRunningAtEnd).toBeNull();
        // Her teardown was not: every daemon the run started had finished stopping by its return,
        const daemons = starts.mock.contexts as AstraDaemon[];
        expect(daemons).toHaveLength(1);
        for (const daemon of daemons) {
          const stopped = stops.mock.contexts.indexOf(daemon);
          expect(stopped).toBeGreaterThanOrEqual(0);
          expect(stops.mock.settledResults[stopped]?.type).toBe("fulfilled");
          expect((await daemon.health()).ok).toBe(false);
        }
        expect(process.env["ASTRA_NAVI_DATA_DIR"]).not.toBe(join(root, "data"));
        // then each llama-server of the run's own killed, after her stop, and reported,
        expect(killed).toEqual([10, 11]);
        expect(killedWhileUp).toEqual([false, false]);
        expect(report.leftovers).toEqual([10, 11]);
        expect(report.notPassed).toContainEqual(
          expect.stringMatching(/outlived her stop \(pids 10, 11\)/),
        );
        expect(soakLogTypes(args.out)).toEqual(expect.arrayContaining(["cut", "leftovers"]));
        // so nothing of the run's own is still listed.
        expect(await ownLlamaPids(proc, SELF)).toEqual([]);
        // The script keeps the root of a started run whatever ended it, and prints its path,
        // size and `rm -r` (scripts/evening-soak.ts): only an exit 2 removes it instead.
        markInnerStarted(root);
        expect(rootAfterRun(root, exitCodeOf(report))).toEqual({
          remove: false,
          code: exitCodeOf(report),
        });
      } finally {
        starts.mockRestore();
        stops.mockRestore();
        // Only if the run failed before its own leftover kill took pid 11 out.
        rmSync(late, { recursive: true, force: true });
      }
    },
    // About 1 s alone: one daemon, three plants and one step cut by the stop.
    testLimit(30_000),
  );

  it(
    "gives up a chat turn she never answers at its limit, naming her reply (R26)",
    async () => {
      const args = await setUp();
      const clock = testClock();
      const asked = deferred<EveningLedger>();
      const run = runSoak(
        args,
        deps({ now: clock.now, until: clock.until }),
        () => ({
          ...rigOptions(),
          scriptedModel: (made: EveningLedger): ScriptedModel => {
            const own = scriptedModel(made);
            return {
              queue: own.queue,
              fetchImpl: (input, init) => {
                const inChat = made.events.some((e) => e.type === "step" && e.stepId === "chat");
                if (!inChat) return own.fetchImpl(input, init);
                asked.resolve(made);
                // Her model never answers; only the turn's own abort ends this.
                return new Promise<Response>((_, reject) => {
                  init?.signal?.addEventListener("abort", () => {
                    reject(new Error("aborted"));
                  });
                });
              },
            };
          },
        }),
        [SMOKE],
        FACTS,
      );
      await asked.promise;
      clock.advance(TURN_LIMIT_MS);
      const report = await run;
      expect(report.stoppedBy).toBe("step-timeout");
      expect(report.error).toMatch(/^chat turn 0 did not finish within 5 minutes/);
      expect(report.error).toContain(`her reply to "${CHAT_TURNS[0]}"`);
    },
    // About 1 s alone: one daemon, three plants, one step and one turn cut by the clock.
    testLimit(30_000),
  );

  it(
    "pauses for a game started between two chat turns before the next turn (M12)",
    async () => {
      const args = await setUp();
      let shown = false;
      const report = await runSoak(
        args,
        deps({
          gpuState: () => {
            if (!shown && turnsEndedIn(args.out, 0, "chat") >= 1) {
              shown = true;
              return Promise.resolve(gameOnCard());
            }
            return Promise.resolve(freeCard());
          },
          stopRequested: () => existsSync(join(args.out, "loop-1.jsonl")),
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.pauses).toEqual([
        {
          from: expect.any(String),
          to: expect.any(String),
          reason: expect.stringMatching(/Orbit Racer/),
        },
      ]);
      // One turn, then the pause: never the other eleven on a card he is playing on.
      expect(turnsEndedIn(args.out, 0, "chat")).toBe(1);
    },
    // About 1 s alone: two daemon starts and one loop cut after one chat turn.
    testLimit(30_000),
  );

  it(
    "pauses for a game between two plants, and the next loop's new daemon plants the rest",
    async () => {
      const args = await setUp();
      let shown = false;
      const report = await runSoak(
        args,
        deps({
          gpuState: () => {
            if (!shown && turnsEndedIn(args.out, 0, "probe:plant") >= 1) {
              shown = true;
              return Promise.resolve(gameOnCard());
            }
            return Promise.resolve(freeCard());
          },
          stopRequested: () => ledgerHasStep(args.out, 1, STEP_TIMERS.id),
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.pauses).toHaveLength(1);
      expect(turnsEndedIn(args.out, 0, "probe:plant")).toBe(1);
      expect(turnsEndedIn(args.out, 1, "probe:plant")).toBe(2);
      expect(report.plants.map((plant) => plant.key)).toEqual([
        FACTS[0]?.key,
        FACTS[1]?.key,
        "stale-v1",
      ]);
    },
    // About 1 s alone: two daemon starts and three plants across them.
    testLimit(30_000),
  );

  it(
    "warms recall again after the scenario's own restart, before the next sample (I4)",
    async () => {
      const args = await setUp();
      const report = await runSoak(
        args,
        deps({
          stopRequested: () => soakLogTypes(args.out).filter((t) => t === "sample").length >= 2,
        }),
        rigOptions,
        [{ ...EVENING, steps: [STEP_TIMERS, STEP_RESTART], openAtEnd: [] }],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.warmups.map(({ loop, reason }) => ({ loop, reason }))).toEqual([
        { loop: 0, reason: "start" },
        { loop: 0, reason: "restart" },
      ]);
      // The sample after the restart comes after its warm-up, never on a cold model.
      const order = soakLogTypes(args.out).filter((t) => t === "warm-up" || t === "sample");
      expect(order.slice(0, 4)).toEqual(["warm-up", "sample", "warm-up", "sample"]);
    },
    // About 1 s alone: one daemon, a restart and two samples.
    testLimit(30_000),
  );

  /**
   * A run whose correction is said in its last loop, in the daemon still up at the end: once loop
   * 0's chat is done the clock passes the correction's two hours, loop 1 says it, and the stop
   * file comes at loop 1's first step boundary.
   */
  async function correctedInLastLoop(): Promise<SoakReport> {
    const args = await setUp({ hours: 4, killEvery: 99 });
    const clock = testClock();
    let movedOn = false;
    const corrected = (): boolean => ledgerHasStep(args.out, 1, "probe:stale-correction");
    return runSoak(
      args,
      deps({
        now: clock.now,
        until: clock.until,
        gpuState: () => {
          if (!movedOn && turnsEndedIn(args.out, 0, "chat") === CHAT_TURNS.length) {
            movedOn = true;
            // Past loop.ts's two hours, between two steps: no step's limit is watching.
            clock.advance(121 * 60_000);
          }
          return Promise.resolve(freeCard());
        },
        stopRequested: corrected,
      }),
      rigOptions,
      [SMOKE],
      FACTS,
    );
  }

  it(
    "counts her stale answer once the correction is out of the history she keeps: the old colour is named (R49)",
    async () => {
      const args = await setUp({ hours: 8, killEvery: 99 });
      const clock = testClock();
      let movedOn = false;
      let answered = false;
      const report = await runSoak(
        args,
        deps({
          now: clock.now,
          until: clock.until,
          gpuState: () => {
            if (!movedOn && turnsEndedIn(args.out, 0, "chat") === CHAT_TURNS.length) {
              movedOn = true;
              // Past loop.ts's two hours, between two steps: loop 1 says the correction.
              clock.advance(121 * 60_000);
            }
            return Promise.resolve(freeCard());
          },
          // Three loops' chat after it: each new daemon reads back only the last 60 items.
          stopRequested: () => turnsEndedIn(args.out, 4, "chat") === CHAT_TURNS.length,
        }),
        () => ({
          ...rigOptions(),
          // She answers the check with the old colour.
          scriptedModel: (made: EveningLedger): ScriptedModel => {
            const own = scriptedModel(made);
            return {
              queue: own.queue,
              fetchImpl: (input, init) => {
                const checking = made.events.some(
                  (e) => e.type === "step" && e.stepId === "probe:stale-check",
                );
                if (checking && !answered) {
                  answered = true;
                  own.queue.push("Kestrovar is painted blue.");
                }
                return own.fetchImpl(input, init);
              },
            };
          },
        }),
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.loops.map((loop) => loop.index)).toEqual([0, 1, 2, 3, 4]);
      expect(report.stale).toMatchObject({
        correctionLoop: 1,
        correctionInContext: false,
        historyItems: expect.any(Number),
        contextMatches: [],
        answer: "Kestrovar is painted blue.",
        blueAsCurrent: "yes",
      });
      expect(report.stale?.historyItems).toBeGreaterThan(0);
      expect(report.notPassed).toContain(
        "She gave the old colour as current with the correction (loop 1) out of the history she keeps: her memory didn't carry the change.",
      );
      expect(report.notPassed.some((item) => item.includes("advisory"))).toBe(false);
    },
    // About 2 s alone: five daemon starts, three plants, the correction, five loops' steps and
    // sixty turns. Daemon starts slow down many times on a loaded machine.
    testLimit(60_000),
  );

  it(
    "reads nothing into her stale answer when her daemon has not yet loaded the history she keeps (R49)",
    async () => {
      const args = await setUp();
      const report = await runSoak(
        args,
        // Loop 1's daemon has played only the timers step, fast commands, when the run ends:
        // her saved conversation is loaded at its first turn, the check itself.
        deps({ stopRequested: () => ledgerHasStep(args.out, 1, STEP_TIMERS.id) }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.loops.map((loop) => loop.index)).toEqual([0, 1]);
      expect(report.stale).toMatchObject({
        correctionInContext: null,
        historyItems: null,
        contextMatches: [],
      });
      expect(report.notPassed).toContainEqual(
        expect.stringMatching(/^The history she keeps could not be read before the stale check/),
      );
    },
    // About 1 s alone: two daemon starts, three plants, two loops' steps and twelve turns.
    testLimit(45_000),
  );

  it(
    "asks the stale check in the daemon up at the end, before the end checks, and calls her answer advisory while the correction is in the history she keeps (3a98d3, R43, R49)",
    async () => {
      const report = await correctedInLastLoop();
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.loops.map((loop) => loop.index)).toEqual([0, 1]);
      expect(report.stale).toMatchObject({
        correctionLoop: 1,
        sameDaemon: true,
        answer: "Noted, Captain.",
        correctionInContext: true,
        historyItems: expect.any(Number),
      });
      // His correction is among what she keeps, read just before he asked.
      expect(report.stale?.contextMatches).toContainEqual({
        index: expect.any(Number),
        type: "user",
        start: expect.stringContaining(STALE_SEED.correction),
      });
      // Asked in loop 1's daemon, in its ledger: no other daemon is started for it.
      expect(ledgerHasStep(out, 1, "probe:stale-check")).toBe(true);
      expect(existsSync(join(out, "stale-check.jsonl"))).toBe(false);
      expect(report.warmups.map(({ loop, reason }) => ({ loop, reason }))).toEqual([
        { loop: 0, reason: "start" },
        { loop: 1, reason: "start" },
      ]);
      expect(report.recipe.sequence.slice(-2)).toEqual([
        "loop 1: evening, then chat",
        `check: ${STALE_SEED.query}`,
      ]);
      // Then the end checks on that daemon, so the code-fix guard reads after her answer.
      const types = soakLogTypes(out);
      expect(types.indexOf("stale-check")).toBeGreaterThan(-1);
      expect(types.lastIndexOf("code-fix")).toBeGreaterThan(types.indexOf("stale-check"));
      expect(report.repairJobsRunningAtEnd).toBe(0);
      expect(report.notPassed).toContainEqual(
        expect.stringMatching(
          /^The stale fact was still in the history she keeps when he asked \(\d+ items? of \d+\), so her answer .* is advisory; her notes .* are the measure\.$/,
        ),
      );
    },
    // About 1 s alone: two daemon starts, three plants, the correction, two loops' steps, twelve
    // turns and the check. Daemon starts slow down many times on a loaded machine.
    testLimit(45_000),
  );

  it(
    "goes on to the end checks when the stale check is given up at its limit, keeping the run's own end (R45)",
    async () => {
      const args = await setUp();
      const clock = testClock();
      const asked = deferred<true>();
      // Read when her check's turn is ended: whether the end checks had read her daemon by then.
      // (A cut that stopped her would race them, and they win it here, so this alone cannot tell.)
      let readBeforeHerStop: boolean | null = null;
      const run = runSoak(
        args,
        deps({
          now: clock.now,
          until: clock.until,
          stopRequested: () => existsSync(join(args.out, "loop-0.jsonl")),
        }),
        () => ({
          ...rigOptions(),
          scriptedModel: (made: EveningLedger): ScriptedModel => {
            const own = scriptedModel(made);
            return {
              queue: own.queue,
              fetchImpl: (input, init) => {
                const checking = made.events.some(
                  (e) => e.type === "step" && e.stepId === "probe:stale-check",
                );
                if (!checking) return own.fetchImpl(input, init);
                asked.resolve(true);
                // Her model never answers the check; only the turn's own abort ends this.
                return new Promise<Response>((_, reject) => {
                  init?.signal?.addEventListener("abort", () => {
                    const types = soakLogTypes(args.out);
                    readBeforeHerStop ??=
                      types.lastIndexOf("code-fix") > types.indexOf("stale-check-failed");
                    reject(new Error("aborted"));
                  });
                });
              },
            };
          },
        }),
        [SMOKE],
        FACTS,
      );
      await asked.promise;
      clock.advance(TURN_LIMIT_MS);
      const report = await run;
      // The stop file ended the run, not the check: no cut, no error.
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.error).toBeNull();
      expect(report.stale).toBeNull();
      expect(report.staleFailed).toMatch(
        /^the stale check did not finish within 5 minutes; it was waiting for her reply to "What colour is my bike\?"/,
      );
      // The end checks still read her daemon, after the check was given up.
      const types = soakLogTypes(out);
      expect(types.indexOf("stale-check-failed")).toBeGreaterThan(-1);
      expect(types.lastIndexOf("code-fix")).toBeGreaterThan(types.indexOf("stale-check-failed"));
      expect(report.codeFix).toEqual({ eligible: false, applied: 0, appliedIds: [] });
      expect(report.repairJobsRunningAtEnd).toBe(0);
      // Her check's turn was still open when they read her daemon: only the run's stop ended it.
      expect(readBeforeHerStop).toBe(true);
      expect(report.notPassed).toContainEqual(
        expect.stringMatching(
          /^The stale check could not be asked: the stale check did not finish within 5 minutes; it was waiting for her reply to "What colour is my bike\?"\.$/,
        ),
      );
    },
    // About 1 s alone: one daemon, two plants, one step and the check cut by the clock.
    testLimit(30_000),
  );

  it(
    "ends as read-only when a write the sandbox refused fails the stale check, never going on past it (R32, R46)",
    async () => {
      const args = await setUp();
      const refused = Object.assign(
        new Error("EROFS: read-only file system, open '/h/.cache/nv/stale'"),
        { code: "EROFS", path: "/h/.cache/nv/stale" },
      );
      const report = await runSoak(
        args,
        deps({ stopRequested: () => existsSync(join(args.out, "loop-0.jsonl")) }),
        () => ({
          ...rigOptions(),
          scriptedModel: (made: EveningLedger): ScriptedModel => {
            const own = scriptedModel(made);
            return {
              queue: own.queue,
              fetchImpl: (input, init) => {
                const checking = made.events.some(
                  (e) => e.type === "step" && e.stepId === "probe:stale-check",
                );
                // Her check's turn meets a write the sandbox refused.
                return checking ? Promise.reject(refused) : own.fetchImpl(input, init);
              },
            };
          },
        }),
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("read-only");
      expect(report.error).toMatch(/^A write to \/h\/\.cache\/nv\/stale was refused/);
      expect(report.stale).toBeNull();
      expect(report.staleFailed).toBeNull();
      expect(soakLogTypes(args.out)).not.toContain("stale-check-failed");
    },
    // About 1 s alone: one daemon, two plants, one step and the check.
    testLimit(30_000),
  );

  it(
    "ends the run when no llama-server of its own runs after her first planted turn (R30)",
    async () => {
      const args = await setUp();
      // Her brain answered from somewhere else: the run's own server is not in the tree.
      await rm(join(proc, "10"), { recursive: true, force: true });
      await expect(
        runSoak(
          args,
          deps({ stopRequested: () => ledgerHasStep(args.out, 0, STEP_TIMERS.id) }),
          rigOptions,
          [SMOKE],
          FACTS,
        ),
      ).rejects.toThrow(/no llama-server of this run's own is running/);
      const onDisk = JSON.parse(readFileSync(join(args.out, "report.json"), "utf8")) as SoakReport;
      expect(onDisk.stoppedBy).toBe("error");
      // The engine is named: here the scripted model's openai-compatible stand-in.
      expect(onDisk.error).toMatch(/inference openai-compatible/);
      expect(onDisk.plants).toHaveLength(1);
      expect(ledgerHasStep(args.out, 0, STEP_TIMERS.id)).toBe(false);
    },
    // Under 1 s alone: one daemon and one plant.
    testLimit(30_000),
  );

  it(
    "kills a llama-server of its own that outlives her stop, after the stop, and reports it (I6)",
    async () => {
      const args = await setUp();
      const herDataDir = join(args.out, "root", "data");
      const killedWhileUp: boolean[] = [];
      const killed: number[] = [];
      const record = recordingKill(killed);
      const report = await runSoak(
        args,
        deps({
          stopRequested: () => ledgerHasStep(args.out, 0, STEP_TIMERS.id),
          kill: (pid) => {
            killedWhileUp.push(process.env["ASTRA_NAVI_DATA_DIR"] === herDataDir);
            record(pid);
          },
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(killed).toEqual([10]);
      expect(killedWhileUp).toEqual([false]);
      expect(report.leftovers).toEqual([10]);
      expect(report.notPassed).toContainEqual(
        expect.stringMatching(/outlived her stop \(pids 10\)/),
      );
      expect(soakLogTypes(args.out)).toContain("leftovers");
    },
    // Under 1 s alone: one daemon, three plants and one step.
    testLimit(30_000),
  );

  it(
    "rewrites report.json as running after every sample and loop, so a run that dies keeps it (I7)",
    async () => {
      const args = await setUp();
      const seen: { stoppedBy: string; samples: number; loops: number }[] = [];
      const report = await runSoak(
        args,
        deps({
          // Read at every look at the card: the loop top and each step boundary.
          gpuState: () => {
            const file = join(args.out, "report.json");
            if (existsSync(file)) {
              const now = JSON.parse(readFileSync(file, "utf8")) as SoakReport;
              seen.push({
                stoppedBy: now.stoppedBy,
                samples: now.samples.length,
                loops: now.loops.length,
              });
            }
            return Promise.resolve(freeCard());
          },
          stopRequested: () => ledgerHasStep(args.out, 1, STEP_TIMERS.id),
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(seen.every((reading) => reading.stoppedBy === "running")).toBe(true);
      // Loop 0's first sample was on disk at the next look, before the loop ended.
      expect(seen[0]?.samples).toBeGreaterThanOrEqual(1);
      expect(Math.max(...seen.map((reading) => reading.loops))).toBeGreaterThanOrEqual(1);
      const onDisk = JSON.parse(readFileSync(join(args.out, "report.json"), "utf8")) as SoakReport;
      expect(onDisk.stoppedBy).toBe("stop-file");
    },
    // About 1 s alone: two daemon starts, the second loop cut after its step.
    testLimit(30_000),
  );

  it(
    "ends on a stop from outside: a second Ctrl-C as a stop, an uncaught exception as its error, a refused write as read-only (R27, I6, R32)",
    async () => {
      const runStoppedFromOutside = async (
        fault: OutsideFault | undefined,
      ): Promise<{ out: string; run: Promise<SoakReport> }> => {
        const args = await setUp();
        let stopNow = null as ((fault?: OutsideFault) => Promise<void>) | null;
        let asked = false;
        // Her rig's stop is held until the next look at the run's end (R47): the step after
        // the stop starts unless the run looks at the stop itself, however slow the stop is.
        const held = deferred<true>();
        const run = runSoak(
          args,
          deps({
            exposeStop: (stop) => {
              stopNow = stop;
            },
            // Asked once, at the first look after the timers step began: the run is mid-loop.
            stopRequested: () => {
              if (asked) {
                held.resolve(true);
                return true;
              }
              if (stopNow !== null && ledgerHasStep(args.out, 0, STEP_TIMERS.id)) {
                asked = true;
                void stopNow(fault);
              }
              return false;
            },
            startRig: rigStoppedOnlyAfter(held.promise),
          }),
          rigOptions,
          [{ ...EVENING, steps: [STEP_TIMERS, STEP_WATCH], openAtEnd: [] }],
          FACTS,
        );
        return { out: args.out, run };
      };
      const signalled = await runStoppedFromOutside(undefined);
      const report = await signalled.run;
      expect(report.stoppedBy).toBe("stop-file");
      expect(report.error).toBeNull();
      expect(ledgerHasStep(signalled.out, 0, STEP_WATCH.id)).toBe(false);

      const fault = "An uncaught exception stopped the run: TypeError: boom";
      const crashed = await runStoppedFromOutside({ message: fault, readOnlyPath: null });
      await expect(crashed.run).rejects.toThrow(fault);
      const onDisk = JSON.parse(
        readFileSync(join(crashed.out, "report.json"), "utf8"),
      ) as SoakReport;
      expect(onDisk.stoppedBy).toBe("error");
      expect(onDisk.error).toBe(fault);

      // An unhandled rejection that was a refused write: the run returns its report, exit 3.
      const refused = await runStoppedFromOutside({
        message: "Error: EROFS: read-only file system, mkdir '/h/.nv'",
        readOnlyPath: "/h/.nv",
      });
      const readOnly = await refused.run;
      expect(readOnly.stoppedBy).toBe("read-only");
      expect(readOnly.error).toMatch(/^A write to \/h\/\.nv was refused/);
    },
    // About 1.5 s alone: three daemon starts, each stopped in its first loop.
    testLimit(30_000),
  );

  it(
    "starts no next loop after a stop from outside at a loop's end (R47)",
    async () => {
      const args = await setUp();
      let stopNow = null as ((fault?: OutsideFault) => Promise<void>) | null;
      let asked = false;
      const loopsStarted: number[] = [];
      const report = await runSoak(
        args,
        deps({
          exposeStop: (stop) => {
            stopNow = stop;
          },
          // Once loop 0's chat and its last sample are done: the next look is at the loop's end.
          // Before the fix the run went on into loop 1; its start ends that run here.
          stopRequested: () => {
            if (asked) return loopsStarted.length > 1;
            const samples = soakLogTypes(args.out).filter((t) => t === "sample").length;
            const chatted = turnsEndedIn(args.out, 0, "chat") === CHAT_TURNS.length;
            if (stopNow !== null && chatted && samples >= 2) {
              asked = true;
              void stopNow();
            }
            return false;
          },
        }),
        (index) => {
          loopsStarted.push(index);
          return rigOptions();
        },
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.error).toBeNull();
      expect(asked).toBe(true);
      expect(loopsStarted).toEqual([0]);
      expect(report.loops.map((loop) => loop.index)).toEqual([0]);
      expect(existsSync(join(args.out, "loop-1.jsonl"))).toBe(false);
    },
    // About 1 s alone: one daemon, two plants, one step and twelve turns.
    testLimit(30_000),
  );

  it(
    "starts no further turn of his after a stop from outside between two of them (R47)",
    async () => {
      const args = await setUp();
      let stopNow = null as ((fault?: OutsideFault) => Promise<void>) | null;
      let asked = false;
      // Her rig's stop is held until the next look at the run's end: the next turn starts unless
      // the run looks at the stop itself, however slow the stop is.
      const held = deferred<true>();
      const report = await runSoak(
        args,
        deps({
          exposeStop: (stop) => {
            stopNow = stop;
          },
          // The stop comes at the look before his fourth chat turn.
          stopRequested: () => {
            if (asked) {
              held.resolve(true);
              return true;
            }
            if (stopNow !== null && turnsEndedIn(args.out, 0, "chat") === 3) {
              asked = true;
              void stopNow();
            }
            return false;
          },
          startRig: rigStoppedOnlyAfter(held.promise),
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.error).toBeNull();
      expect(asked).toBe(true);
      const events = loopEvents(args.out, 0);
      const chat = events.slice(
        events.findIndex((event) => event.type === "step" && event.stepId === "chat"),
      );
      expect(chat.filter((event) => event.type === "turn-start")).toHaveLength(3);
      expect(turnsEndedIn(args.out, 0, "chat")).toBe(3);
    },
    // About 1 s alone: one daemon, two plants, one step and three turns.
    testLimit(30_000),
  );

  it(
    "ends at once on a stop from outside during a game pause, though the card never frees (R48)",
    async () => {
      const args = await setUp();
      let stopNow = null as ((fault?: OutsideFault) => Promise<void>) | null;
      let stopped = false;
      let cardLooksAfterStop = 0;
      const report = await runSoak(
        args,
        deps({
          exposeStop: (stop) => {
            stopNow = stop;
          },
          // A game from the boundary after the timers step on, never closed.
          gpuState: () => {
            if (stopped) cardLooksAfterStop += 1;
            const playing = ledgerHasStep(args.out, 0, STEP_TIMERS.id);
            return Promise.resolve(playing ? gameOnCard() : freeCard());
          },
          // The stop comes at the pause's first look. Before the fix the pause went on looking at
          // the card; the stop file, three looks later, ends that run here.
          stopRequested: () => {
            if (stopped) return cardLooksAfterStop >= 3;
            if (stopNow !== null && soakLogHas(args.out, "pause")) {
              stopped = true;
              void stopNow();
            }
            return false;
          },
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.error).toBeNull();
      expect(stopped).toBe(true);
      expect(cardLooksAfterStop).toBe(0);
      expect(report.pauses).toEqual([
        { from: expect.any(String), to: null, reason: expect.any(String) },
      ]);
    },
    // About 1 s alone: one daemon, two plants and one step, then the pause.
    testLimit(30_000),
  );

  it(
    "ends a loop's wait at once on a stop from outside, before its sleep is over (R48)",
    async () => {
      const args = await setUp({ loopMinutes: 10, sampleMinutes: 60 });
      const clock = testClock();
      let stopNow = null as ((fault?: OutsideFault) => Promise<void>) | null;
      let sleeping = false;
      let sleepOver = false;
      // Whether her sleep was over at the run's first look after the stop; null before it.
      let seenAfterSleep = null as boolean | null;
      const report = await runSoak(
        args,
        deps({
          now: clock.now,
          // The loop's first sleep after loop 0's chat: the stop comes during it, and the sleep
          // lasts until that stop is done, as a long one would.
          until: (ms) => {
            const stop = stopNow;
            if (
              sleeping ||
              stop === null ||
              turnsEndedIn(args.out, 0, "chat") < CHAT_TURNS.length
            ) {
              return clock.until(ms);
            }
            sleeping = true;
            return stop().then(() => {
              sleepOver = true;
            });
          },
          exposeStop: (stop) => {
            stopNow = stop;
          },
          stopRequested: () => {
            if (sleeping) seenAfterSleep ??= sleepOver;
            return false;
          },
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.error).toBeNull();
      expect(sleeping).toBe(true);
      expect(seenAfterSleep).toBe(false);
      expect(report.loops.map((loop) => loop.index)).toEqual([0]);
    },
    // About 1 s alone: one daemon, two plants, one step and twelve turns, then the wait.
    testLimit(30_000),
  );

  it(
    "starts no next loop on a stop from outside during a pause's sleep, though the card then frees (I1)",
    async () => {
      const args = await setUp();
      const clock = testClock();
      let stopNow = null as ((fault?: OutsideFault) => Promise<void>) | null;
      let rigsStopped = 0;
      let stopped = false;
      let cardLooksAfterStop = 0;
      // The pause's sleep lasts until the run is over: only the stop from outside wakes it (R48).
      const sleep = deferred<undefined>();
      const report = await runSoak(
        args,
        deps({
          now: clock.now,
          until: (ms) => {
            const stop = stopNow;
            if (stopped || stop === null || !soakLogHas(args.out, "pause")) {
              return clock.until(ms);
            }
            stopped = true;
            void stop();
            return sleep.promise;
          },
          exposeStop: (stop) => {
            stopNow = stop;
          },
          // A game from loop 0's daemon's stop on, so the next loop's look finds it, and closed
          // once the stop came. Before the fix the pause read the card free and loop 1 began.
          gpuState: () => {
            if (stopped) cardLooksAfterStop += 1;
            const playing = rigsStopped > 0 && !stopped;
            return Promise.resolve(playing ? gameOnCard() : freeCard());
          },
          startRig: async (options) => {
            const made = await startEveningRig(options);
            const stop = made.stop.bind(made);
            made.stop = async () => {
              await stop();
              rigsStopped += 1;
            };
            return made;
          },
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      ).finally(() => sleep.resolve(undefined));
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.error).toBeNull();
      expect(stopped).toBe(true);
      // Loop 0 played through its chat: the game was found at the next loop's look.
      expect(turnsEndedIn(args.out, 0, "chat")).toBe(CHAT_TURNS.length);
      // The look at the run's end after the sleep came before the card's: no resume, no loop 1.
      expect(cardLooksAfterStop).toBe(0);
      expect(report.pauses).toEqual([
        { from: expect.any(String), to: null, reason: expect.any(String) },
      ]);
      expect(soakLogTypes(args.out).filter((type) => type === "loop")).toHaveLength(1);
      expect(report.loops.map((loop) => loop.index)).toEqual([0]);
      expect(existsSync(join(args.out, "loop-1.jsonl"))).toBe(false);
    },
    // About 1 s alone: one daemon, two plants, one step and twelve turns, then the pause.
    testLimit(30_000),
  );

  it(
    "plays nothing on a daemon a stop from outside came while it started, and stops it (I1)",
    async () => {
      const args = await setUp();
      let stopNow = null as ((fault?: OutsideFault) => Promise<void>) | null;
      let starts = 0;
      let secondStops = 0;
      const report = await runSoak(
        args,
        deps({
          exposeStop: (stop) => {
            stopNow = stop;
          },
          // Loop 1's daemon: the stop comes while it starts, before the run has it to stop.
          // Before the fix it was warmed and played its first step.
          startRig: async (options) => {
            starts += 1;
            const made = await startEveningRig(options);
            const stop = stopNow;
            if (starts === 2 && stop !== null) {
              const stopMade = made.stop.bind(made);
              made.stop = async () => {
                secondStops += 1;
                await stopMade();
              };
              await stop();
            }
            return made;
          },
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.error).toBeNull();
      expect(starts).toBe(2);
      expect(report.warmups.map((warm) => warm.loop)).toEqual([0]);
      expect(ledgerHasStep(args.out, 1, STEP_TIMERS.id)).toBe(false);
      expect(secondStops).toBe(1);
    },
    // About 1.5 s alone: two daemon starts, the first loop played through.
    testLimit(30_000),
  );

  it(
    "starts no next daemon on a stop from outside while the last one stops, the card free (I1)",
    async () => {
      const args = await setUp();
      let stopNow = null as ((fault?: OutsideFault) => Promise<void>) | null;
      let starts = 0;
      let stops = 0;
      const report = await runSoak(
        args,
        deps({
          exposeStop: (stop) => {
            stopNow = stop;
          },
          // The stop comes while loop 0's daemon stops at the next loop's look. Before the fix
          // loop 1's daemon was started and played its first step.
          startRig: async (options) => {
            starts += 1;
            const made = await startEveningRig(options);
            const stopMade = made.stop.bind(made);
            made.stop = async () => {
              stops += 1;
              const stop = stopNow;
              if (stops === 1 && stop !== null) void stop();
              await stopMade();
            };
            return made;
          },
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.error).toBeNull();
      expect(turnsEndedIn(args.out, 0, "chat")).toBe(CHAT_TURNS.length);
      expect(starts).toBe(1);
      expect(report.loops.map((loop) => loop.index)).toEqual([0]);
      expect(existsSync(join(args.out, "loop-1.jsonl"))).toBe(false);
      // Logged only once a loop's first look passed: none for the loop that never began.
      expect(soakLogTypes(args.out).filter((type) => type === "loop")).toHaveLength(1);
    },
    // About 1 s alone: one daemon, two plants, one step and twelve turns.
    testLimit(30_000),
  );

  it(
    "gives up a start that hangs at its watch's next look after a stop from outside (I1)",
    async () => {
      const args = await setUp();
      const clock = testClock();
      let stopNow = null as ((fault?: OutsideFault) => Promise<void>) | null;
      let stopped = false;
      // Set when the start's watch sleeps again after the stop: it did not see that stop.
      let watchWentOn = false;
      const held = deferred<undefined>();
      const madeStopped = deferred<undefined>();
      const run = runSoak(
        args,
        deps({
          now: clock.now,
          until: (ms) => {
            if (stopped && ms - clock.now() > POLL_MS && !watchWentOn) {
              watchWentOn = true;
              held.resolve(undefined);
            }
            return clock.until(ms);
          },
          exposeStop: (stop) => {
            stopNow = stop;
          },
          // The start is up, the stop comes, a minute passes, and the start still has not
          // returned: it returns only when the run is over, or once the watch went on.
          startRig: async (options) => {
            const made = await startEveningRig(options);
            const stopMade = made.stop.bind(made);
            made.stop = async () => {
              await stopMade();
              madeStopped.resolve(undefined);
            };
            const stop = stopNow;
            if (stop !== null) {
              stopped = true;
              await stop();
              clock.advance(WATCH_MS);
            }
            await held.promise;
            return made;
          },
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      const report = await run.finally(() => held.resolve(undefined));
      // The given-up start stops its own daemon once it returns (startLoopRig).
      await madeStopped.promise;
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.error).toBeNull();
      expect(stopped).toBe(true);
      expect(watchWentOn).toBe(false);
      expect(report.loops).toEqual([]);
      expect(report.warmups).toEqual([]);
    },
    // Under 1 s alone: one daemon start, given up.
    testLimit(30_000),
  );

  it(
    "ends as read-only, naming the path, when a write the sandbox refused fails a step (R32)",
    async () => {
      const args = await setUp();
      const refused = Object.assign(
        new Error("EROFS: read-only file system, open '/h/.cache/nv/index'"),
        { code: "EROFS", path: "/h/.cache/nv/index" },
      );
      let asked = 0;
      const report = await runSoak(
        args,
        deps({
          // Her code-fix list is read at every sample: the first reading meets the refused write.
          codeFixList: () => {
            asked += 1;
            return Promise.reject(new Error("repair.codeFix.list failed", { cause: refused }));
          },
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(asked).toBe(1);
      expect(report.stoppedBy).toBe("read-only");
      expect(report.error).toMatch(/^A write to \/h\/\.cache\/nv\/index was refused/);
      expect(report.error).toMatch(/not tried again with a weaker sandbox/);
      expect(exitCodeOf(report)).toBe(3);
      expect(soakLogTypes(args.out)).toContain("read-only");
      const onDisk = JSON.parse(readFileSync(join(args.out, "report.json"), "utf8")) as SoakReport;
      expect(onDisk.stoppedBy).toBe("read-only");
    },
    // Under 1 s alone: one daemon start, ended at its first sample.
    testLimit(30_000),
  );

  it(
    "goes on when a running report cannot be written, and writes the final one whole (R35, N2)",
    async () => {
      const args = await setUp();
      // A folder where report.json goes: every write fails until the folder is gone.
      const blocker = join(args.out, "report.json");
      await mkdir(join(blocker, "in-the-way"), { recursive: true });
      const report = await runSoak(
        args,
        deps({
          stopRequested: () => {
            if (!soakLogHas(args.out, "report-write-failed")) return false;
            rmSync(blocker, { recursive: true, force: true });
            return true;
          },
        }),
        rigOptions,
        [SMOKE],
        FACTS,
      );
      expect(report.stoppedBy, report.error ?? "").toBe("stop-file");
      expect(report.samples.length).toBeGreaterThanOrEqual(1);
      const onDisk = JSON.parse(readFileSync(join(args.out, "report.json"), "utf8")) as SoakReport;
      expect(onDisk.stoppedBy).toBe("stop-file");
      // The failed write left no temporary file behind.
      expect(readdirSync(args.out).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    },
    // Under 1 s alone: one daemon start, ended after its first sample.
    testLimit(30_000),
  );
});
