/**
 * The live evening soak's loop (phase 10 slice 2): slice 1's evenings played again and again on
 * one throwaway profile. Each loop is a new daemon over the same root, so she restarts cleanly
 * every loop and her memory carries over; each has its own ledger, scored alone. Every Nth loop
 * kills this run's own llama-server before the chat. Samples are taken on the run's clock between
 * steps, never inside one. A game, or Unreal over its share of the card, stops her until it goes.
 *
 * The stop file and `--hours` are looked at between steps and between his turns, and every minute
 * inside a step. Each step has 15 minutes and each of his turns 5 (R26): a wait that never comes
 * ends the run as `step-timeout`, never outliving `--hours` or a stop.
 *
 * Everything outside the daemon comes through `SoakDeps`: the script passes the real clock, card,
 * proc tree and stop file; the CI smoke test passes its own.
 */
import { execFile } from "node:child_process";
import { appendFile, mkdir, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Config } from "../../../src/core/config.ts";
import {
  DEFAULT_DREAM_MIN_IDLE_MINUTES,
  type DreamingReport,
  type DreamingWindowState,
} from "../../../src/core/memoryDreamer.ts";
import { resolveBrain } from "../../../src/core/models.ts";
import { modelsDir } from "../../../src/core/paths.ts";
import type { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { startEveningRig, type EveningRig, type EveningRigOptions } from "../rig.ts";
import { EVENING, EVENING_BLOCKED_RETRY, type Script } from "../scenario.ts";
import type { SoakArgs } from "./args.ts";
import { codeFixBreach, readCodeFix } from "./codeFix.ts";
import { readOnlyPath, type Fault, type OutsideFault } from "./faults.ts";
import { chatAfterKill, killAndWait } from "./kill.ts";
import { ownLlamaPids } from "./ownPids.ts";
import { whyPause } from "./preflight.ts";
import {
  RECALL_SET,
  STALE_SEED,
  STALE_V1,
  checkStale,
  plantFact,
  playChat,
  runRecallProbes,
  sayCorrection,
  warmRecall,
  type MarkedTrace,
  type PlantResult,
  type StaleCheck,
  type StaleCorrection,
} from "./probes.ts";
import { notPassed, readPlayed, writeReport, type PlayedLoop, type SoakReport } from "./report.ts";
import type { PlantedFact } from "./review.ts";
import { takeSample, type Sample } from "./sample.ts";
import {
  RunStop,
  STEP_LIMIT_MS,
  StepCut,
  TURN_LIMIT_MS,
  endCheck,
  untilCardIsFree,
  waitOutLoop,
  withinLimit,
  type EndReason,
  type TurnRunner,
  type WaitDeps,
} from "./waits.ts";

/** The outside world: the script passes the real clock, card, proc tree and stop file. */
export interface SoakDeps extends WaitDeps {
  /** Where processes are listed (`/proc` live). */
  procDir: string;
  /** This run's pid: only a llama-server whose parent it is may be killed. */
  selfPid: number;
  /** How a pid is killed; SIGKILL when absent (R7). The smoke test only records. */
  kill?: (pid: number) => void;
  /** Her code-fix list (R20); `repair.codeFix.list` when absent. The smoke test adds a job. */
  codeFixList?: (daemon: AstraDaemon) => Promise<unknown>;
  /**
   * Given the run's "stop now" once, at its start: the script's signal handler calls it on a
   * second Ctrl-C (R27), and its fault handlers (I6) naming the fault, which the report then
   * gives as the run's error, or as `read-only` for a write the sandbox refused (R32).
   */
  exposeStop?(stopNow: (fault?: OutsideFault) => Promise<void>): void;
  /** What the process's unhandled-rejection handler has caught so far (the script's, I6). */
  unhandledRejections?(): readonly Fault[];
  /** How a loop's rig starts; `startEveningRig` when absent. The smoke test holds a stop open. */
  startRig?(options: EveningRigOptions): Promise<EveningRig>;
}

/** What the caller gives each loop's rig. The loop sets the ledger, the log clock and the rest. */
export type SoakRigOptions = Omit<
  EveningRigOptions,
  "keepRoot" | "ledgerFile" | "logClockStart" | "dreamingProbe"
>;

const MINUTE = 60_000;
/** The stale fact's correction is said in the first loop that starts this far into the run. */
const CORRECTION_AFTER_MS = 120 * MINUTE;
/** Each editor build moves the rig's log clock on five minutes (rig.ts). */
const BUILD_MS = 5 * MINUTE;

/** Him away, with no turn for as long as dreaming waits: the loops are not his presence. */
const awayWithNoRecentTurn = (): Promise<Partial<DreamingWindowState>> =>
  Promise.resolve({
    userAway: true,
    gameActive: false,
    idleMinutes: DEFAULT_DREAM_MIN_IDLE_MINUTES,
  });

const builds = (script: Script): number =>
  script.steps
    .flatMap((step) => step.actions)
    .filter((action) => action.do === "build.fail" || action.do === "build.pass").length;

/** This file's own folder, inside the checkout the soak runs from. */
const OWN_DIR = dirname(fileURLToPath(import.meta.url));

/** The commit of the checkout at `cwd` (this soak's own by default, wherever it was started from). */
export async function headCommit(cwd: string = OWN_DIR): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)("git", ["rev-parse", "HEAD"], { cwd });
    return stdout.trim() || "unknown";
  } catch {
    return "unknown";
  }
}

/** R32's end: a write the sandbox refused, named by its path, for the report and the terminal. */
function refusedWrite(path: string, error: unknown): string {
  const said = error instanceof Error ? error.message : String(error);
  return `A write to ${path} was refused: the sandbox keeps everything but the run's root and --out read-only, so something wrote outside them. The run ends here and is not tried again with a weaker sandbox. (${said})`;
}

/** The brain's model file: the managed server's own, or the `brain` choice's; null when unknown. */
function brainModelOf(config: Config): string | null {
  const managed = config.inference.managedLlamaServer?.modelPath ?? "";
  if (managed !== "") return managed;
  try {
    return resolveBrain(config.brain, modelsDir(), null).path;
  } catch {
    return null;
  }
}

/** Jobs `repair.list` shows still running: a job's outcome is null until it ends. */
function runningOf(answer: unknown): number {
  const jobs = (answer as { jobs?: unknown } | null)?.jobs;
  if (!Array.isArray(jobs)) throw new Error("repair.list gave no `jobs` list.");
  return (jobs as { outcome?: unknown }[]).filter((job) => job.outcome === null).length;
}

/** What the first daemon says of itself, for the recipe. */
type RecipeFacts = Pick<SoakReport["recipe"], "modelFile" | "forgettingOn" | "brainOffline">;

type LoopEnd = EndReason | "size-cap" | "paused" | null;

/** The rest of a loop given up between two of his turns: the run ended, or the card was taken. */
class Interrupt extends RunStop {
  readonly outcome: Exclude<LoopEnd, null>;
  constructor(outcome: Exclude<LoopEnd, null>) {
    super(`The loop was given up between two turns (${outcome}).`);
    this.outcome = outcome;
  }
}

/** What a step or turn being cut was waiting for: the rig's open waits, or her reply. */
function waitingOn(running: EveningRig | null): string {
  if (!running) return "her daemon to start";
  const open = running.ledger.openWaits();
  if (open.length > 0) return open.join("; ");
  const { events } = running.ledger;
  const lastStart = events.findLast((event) => event.type === "turn-start");
  const ended =
    lastStart?.type === "turn-start" &&
    events.some((event) => event.type === "turn-end" && event.turnId === lastStart.turnId);
  if (lastStart?.type === "turn-start" && !ended) return `her reply to "${lastStart.text}"`;
  return "its action to finish (no wait was open)";
}

export async function runSoak(
  args: SoakArgs,
  deps: SoakDeps,
  rigOptions: (loop: number) => SoakRigOptions,
  scripts: readonly Script[] = [EVENING, EVENING_BLOCKED_RETRY],
  facts: readonly PlantedFact[] = RECALL_SET,
): Promise<SoakReport> {
  await mkdir(args.out, { recursive: true });
  // Ledgers are appended: a second run into the same folder would mix its loops with the first's.
  if ((await readdir(args.out)).some((name) => /^(?:loop-\d+\.jsonl|soak\.jsonl)$/.test(name))) {
    throw new Error(`${args.out} already holds a soak run; give a new --out.`);
  }
  const startedAtMs = deps.now();
  const iso = (ms: number): string => new Date(ms).toISOString();
  const commit = await headCommit();
  const soakLog = join(args.out, "soak.jsonl");
  /** One line per event as it happens, so a run that dies keeps what it had. */
  const log = (type: string, data: object): Promise<void> =>
    appendFile(soakLog, `${JSON.stringify({ type, at: iso(deps.now()), ...data })}\n`);

  const played: PlayedLoop[] = [];
  const samples: Sample[] = [];
  const kills: SoakReport["kills"] = [];
  const pauses: SoakReport["pauses"] = [];
  const warmups: SoakReport["warmups"] = [];
  const scheduled: SoakReport["scheduled"] = [];
  const sequence: string[] = [];
  // Set inside the loop's closures: typed so, or TypeScript reads them as null for good.
  let plants: PlantResult[] = [];
  let correction = null as StaleCorrection | null;
  let stale = null as StaleCheck | null;
  let staleFailed = null as string | null;
  let codeFix: SoakReport["codeFix"] = { eligible: null, applied: null, appliedIds: [] };
  let runningAtEnd = null as number | null;
  let firstRig = null as RecipeFacts | null;
  /** The brain's model file, which the kill looks for in a server's command line (M10). */
  let brainModel = null as string | null;
  let passphrase = null as string | null;
  /** The daemon the meaning model was last warmed in: a new one (a restart) is cold (I4). */
  let warmedDaemon = null as AstraDaemon | null;
  let leftovers: number[] = [];
  let root = null as string | null;
  let rig = null as EveningRig | null;
  /** Her rig's stop in flight, shared, so every caller waits for the same one to end. */
  let stopping: Promise<void> = Promise.resolve();
  /** Set by `stopNow`: whatever fails after it is that stop, not a fault of hers. */
  let stoppedNow = false;
  /** A fault outside the run that stopped it (the script's uncaught exception, I6). */
  let outsideFault = null as OutsideFault | null;
  let nextSampleAt = startedAtMs;
  let logClock = startedAtMs;

  const whyEnd = endCheck(args, deps, startedAtMs);
  const codeFixList =
    deps.codeFixList ?? ((daemon: AstraDaemon) => daemon.invokeRpc("repair.codeFix.list"));

  /** R20: a fix applied, or code fixes able to run, ends the run at once. RPC errors pass up. */
  async function guardCodeFixes(daemon: AstraDaemon): Promise<void> {
    const reading = readCodeFix(await codeFixList(daemon));
    codeFix = reading;
    await log("code-fix", reading);
    const breach = codeFixBreach(reading);
    if (breach !== null) throw new Error(breach);
  }

  async function stopRig(): Promise<void> {
    const running = rig;
    rig = null;
    if (running) stopping = running.stop();
    await stopping;
  }

  /**
   * Every look at the run's end: `whyEnd()`, which reads the stop file, then a stop from outside
   * (R47, R48). Once one has come it throws, though her rig may still be stopping, so nothing more
   * is started on it; the outer catch reads that as the run's end, as for any failure after it.
   */
  function lookAtEnd(): EndReason | null {
    const end = whyEnd();
    if (stoppedNow) throw new RunStop("Stopped from outside.");
    return end;
  }

  let stopCame: () => void = () => undefined;
  const stoppedFromOutside = new Promise<void>((resolve) => {
    stopCame = resolve;
  });
  /** What the pause and the loop's wait sleep on: cut short by a stop from outside (R48). */
  const waitDeps: WaitDeps = {
    now: () => deps.now(),
    gpuState: () => deps.gpuState(),
    stopRequested: () => deps.stopRequested(),
    until: (ms) => Promise.race([deps.until(ms), stoppedFromOutside]),
  };

  deps.exposeStop?.(async (fault) => {
    stoppedNow = true;
    stopCame();
    if (fault !== undefined) outsideFault ??= fault;
    await stopRig();
  });

  /**
   * The run's end as a step's watch reads it: `whyEnd()`, then a stop from outside as the stop
   * file, as the outer catch names it (I1). Never throws: the watch runs on its own.
   */
  const endOrStopped = (): EndReason | null => whyEnd() ?? (stoppedNow ? "stop-file" : null);

  /**
   * `work` within its limit, cut at the limit or (with `watchEnd`) at the run's end or a stop from
   * outside (R26, I1). The watch still looks only every `WATCH_MS`: a start under way when a stop
   * comes runs on, so the look after it stops what it made, and the watch gives up one that hangs.
   */
  const limited = <T>(
    name: string,
    limitMs: number,
    watchEnd: boolean,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> =>
    withinLimit(
      deps,
      endOrStopped,
      { name, limitMs, watchEnd, waitingOn: () => waitingOn(rig) },
      stopRig,
      work,
    );

  /** One recall with a long patience, so the probes after it are warm (point 3, I4, M13). */
  async function warm(index: number, running: EveningRig, reason: "start" | "restart") {
    const { daemon } = running;
    const warmed = await limited(`the recall warm-up after a ${reason}`, TURN_LIMIT_MS, true, () =>
      warmRecall(daemon),
    );
    warmedDaemon = daemon;
    const entry = { loop: index, reason, ...warmed };
    warmups.push(entry);
    await log("warm-up", entry);
  }

  /**
   * R29's report while the run goes on. A failed write is logged and the run goes on: the next
   * one, or the final one, writes it whole; only the final write may fail the run (R35, N2).
   */
  async function writeRunning(): Promise<void> {
    try {
      await writeReport(args.out, reportNow("running", null));
    } catch (error) {
      await log("report-write-failed", { error: String(error) }).catch(() => undefined);
    }
  }

  /** R30: once she has answered, her brain must be on a llama-server of this run's own. */
  async function requireOwnServer(daemon: AstraDaemon): Promise<void> {
    if ((await ownLlamaPids(deps.procDir, deps.selfPid)).length > 0) return;
    const { inference } = daemon.getConfigStore().value;
    throw new Error(
      `After her first planted turn no llama-server of this run's own is running (inference ${inference.provider}, local engine ${inference.localEngine ?? "(default)"}): her brain did not run on the run's own server, so nothing measured would be hers on it. The product may have fallen back to its built-in engine.`,
    );
  }

  /** I6: own llama-servers still alive after her stop are SIGKILLed and reported. */
  async function killLeftovers(): Promise<number[]> {
    const left = await ownLlamaPids(deps.procDir, deps.selfPid);
    const kill = deps.kill ?? ((pid: number) => process.kill(pid, "SIGKILL"));
    for (const pid of left) {
      try {
        kill(pid);
      } catch (error) {
        await log("leftover-kill-failed", { pid, error: String(error) }).catch(() => undefined);
      }
    }
    if (left.length > 0) await log("leftovers", { pids: left }).catch(() => undefined);
    return left;
  }

  /** Between two of his turns: the run's end, then the card, as between two steps (I1, M12). */
  async function betweenTurns(): Promise<void> {
    const end = lookAtEnd();
    if (end) throw new Interrupt(end);
    const reason = whyPause(await deps.gpuState());
    if (reason !== null) throw new Interrupt((await pause(reason)) ?? "paused");
  }

  const runTurn: TurnRunner = async (what, turn) => {
    await betweenTurns();
    return limited(what, TURN_LIMIT_MS, true, turn);
  };

  /** Stops her first, so the card is free before anything else, then waits for it to clear. */
  async function pause(reason: string): Promise<EndReason | null> {
    await stopRig();
    const entry: SoakReport["pauses"][number] = { from: iso(deps.now()), to: null, reason };
    pauses.push(entry);
    sequence.push(`pause: ${reason}`);
    await log("pause", entry);
    const end = await untilCardIsFree(waitDeps, lookAtEnd);
    if (end) return end;
    entry.to = iso(deps.now());
    await log("resume", entry);
    return null;
  }

  /** Between two steps: the run's end, the card, then a sample when one is due, then the size cap. */
  async function boundary(index: number, running: EveningRig): Promise<LoopEnd> {
    const end = lookAtEnd();
    if (end) return end;
    const reason = whyPause(await deps.gpuState());
    if (reason !== null) return (await pause(reason)) ?? "paused";
    // Whatever she said since the last step is filed in this loop's ledger.
    await running.snapshot();
    // The scenario's own restart left a cold meaning model: warmed before any sample (I4).
    if (running.daemon !== warmedDaemon) await warm(index, running, "restart");
    if (deps.now() < nextSampleAt) return null;
    const { daemon } = running;
    // A sample is a measurement: only its own limit cuts it, never a stop that comes meanwhile.
    const sample = await limited("the sample", STEP_LIMIT_MS, false, () =>
      takeSample(daemon, {
        loop: index,
        root: root ?? "",
        recall: () => runRecallProbes(daemon, facts, true),
      }),
    );
    samples.push(sample);
    await log("sample", { sample });
    await limited("the code-fix check", TURN_LIMIT_MS, false, () => guardCodeFixes(daemon));
    await writeRunning();
    nextSampleAt = deps.now() + args.sampleMinutes * MINUTE;
    return sample.rootBytes > args.maxRootGib * 2 ** 30 ? "size-cap" : null;
  }

  /** A new daemon on the shared root, with this loop's own ledger and log clock. */
  async function startLoopRig(
    index: number,
    script: Script,
    marked: MarkedTrace[],
  ): Promise<{ running: EveningRig; scripted: boolean }> {
    const base = rigOptions(index);
    if (root !== null && base.root !== root) {
      throw new Error(
        `Loop ${index} asked for root ${base.root}, not ${root}: every loop shares one.`,
      );
    }
    root = base.root;
    passphrase ??= base.passphrase;
    let marker: (() => number) | null = null;
    // Each build's header must be newer than the last loop's, or the watch misreads it (R2).
    logClock = Math.max(deps.now(), logClock);
    const started = await limited("starting her daemon", STEP_LIMIT_MS, true, async (signal) => {
      const made = await (deps.startRig ?? startEveningRig)({
        ...base,
        keepRoot: true,
        ledgerFile: join(args.out, `loop-${index}.jsonl`),
        logClockStart: logClock,
        // R5: each trace with the ledger's length when it came, the one clock both share.
        onTrace: (trace) => {
          marked.push({ mark: marker?.() ?? 0, trace });
          base.onTrace?.(trace);
        },
        ...(args.dreaming ? { dreamingProbe: awayWithNoRecentTurn } : {}),
      });
      // Up only after the start was given up: nothing else will stop it.
      if (signal.aborted) await made.stop();
      return made;
    });
    marker = () => started.ledger.mark();
    rig = started;
    logClock += (builds(script) + 1) * BUILD_MS;
    played.push({ index, script, events: started.ledger.events, traces: marked });
    return { running: started, scripted: base.scriptedModel !== undefined };
  }

  /**
   * The stale check, past the run's end: only its own limit cuts it. One that fails, or is given
   * up at that limit, is recorded in `staleFailed` and the run goes on to the end checks with its
   * own end reason (R45): the cut leaves her daemon up for them, and the run stops it after. A stop
   * from outside, or a write the sandbox refused (R32), still ends the run as before.
   */
  async function askStale(running: EveningRig): Promise<StaleCheck | null> {
    try {
      const check = await withinLimit(
        deps,
        whyEnd,
        {
          name: "the stale check",
          limitMs: TURN_LIMIT_MS,
          watchEnd: false,
          waitingOn: () => waitingOn(rig),
        },
        () => Promise.resolve(),
        () => checkStale(running.daemon, running, correction),
      );
      sequence.push(`check: ${STALE_SEED.query}`);
      await log("stale-check", {
        correctionLoop: check.correctionLoop,
        sameDaemon: check.sameDaemon,
        correctionInContext: check.correctionInContext,
        historyItems: check.historyItems,
      });
      return check;
    } catch (error) {
      const ownCut = error instanceof StepCut && error.by === "step-timeout";
      const stop = stoppedNow || (error instanceof RunStop && !ownCut);
      if (stop || readOnlyPath(error) !== null) throw error;
      staleFailed = error instanceof Error ? error.message : String(error);
      await log("stale-check-failed", { message: staleFailed });
      return null;
    }
  }

  /** What the first daemon says of itself, for the recipe. */
  function describeFirst(daemon: AstraDaemon, scripted: boolean): void {
    const config = daemon.getConfigStore().value;
    brainModel = scripted ? null : brainModelOf(config);
    firstRig = {
      modelFile: scripted ? "scripted" : brainModel === null ? config.brain : basename(brainModel),
      forgettingOn: config.tier10.nightlyHygiene,
      brainOffline: daemon.getOfflineCoordinator()?.shouldUseLexicalFallback() === true,
    };
  }

  /** What has to be planted, in order: the recall set, then the stale seed's first version. */
  const toPlant = [...facts, STALE_V1];

  /**
   * Plants what is not planted yet, one turn at a time with the run's checks between. A pause or
   * a stop between two plants leaves the rest for the next loop's new rig, as a pause cuts any
   * loop short.
   */
  async function plantRest(running: EveningRig, traces: () => readonly MarkedTrace[]) {
    for (const fact of toPlant.slice(plants.length)) {
      plants = [
        ...plants,
        await runTurn(`the plant "${fact.key}"`, () => plantFact(running, fact, traces)),
      ];
      sequence.push(`plant: ${fact.say}`);
      if (plants.length === 1) await requireOwnServer(running.daemon);
    }
  }

  async function playLoop(index: number): Promise<LoopEnd> {
    const script = scripts[index % scripts.length];
    if (!script) throw new Error("runSoak needs at least one script.");
    // Nothing is started once the run has ended, though the card came free meanwhile (I1).
    const before = lookAtEnd();
    if (before) return before;
    // Logged only once it begins: a loop the run ended before leaves no entry.
    await log("loop", { index });
    const loopStart = deps.now();
    const marked: MarkedTrace[] = [];
    const { running, scripted } = await startLoopRig(index, script, marked);
    // A stop that came while she started: her rig is the run's by now, so its stop takes her down,
    // and nothing is played on her (I1).
    const started = lookAtEnd();
    if (started) return started;
    try {
      return await playStarted(index, script, loopStart, running, scripted, marked);
    } catch (error) {
      // Given up between two of his turns: the loop ends there, as at a step boundary.
      if (error instanceof Interrupt) return error.outcome;
      throw error;
    }
  }

  async function playStarted(
    index: number,
    script: Script,
    loopStart: number,
    running: EveningRig,
    scripted: boolean,
    marked: MarkedTrace[],
  ): Promise<LoopEnd> {
    const traces = (): readonly MarkedTrace[] => marked;
    // The meaning model is cold after every start: warmed before anything else (point 3).
    await warm(index, running, "start");
    // `dreaming.run` does nothing with forgetting off: Settings' own switch, on every daemon.
    if (args.dreaming) await running.daemon.invokeRpc("dreaming.setEnabled", { enabled: true });
    if (firstRig === null) describeFirst(running.daemon, scripted);
    await plantRest(running, traces);
    if (correction === null && loopStart - startedAtMs >= CORRECTION_AFTER_MS) {
      // Which daemon hears it is kept: the check says whether it was asked in that one (3).
      const { daemon } = running;
      const calls = await runTurn("the stale correction", () => sayCorrection(running, traces));
      correction = { loop: index, daemon, calls };
      sequence.push(`correction: ${STALE_SEED.correction}`);
    }
    sequence.push(`loop ${index}: ${script.name}, then chat`);
    for (const step of script.steps) {
      await limited(`step "${step.id}"`, STEP_LIMIT_MS, true, () => running.runStep(step));
      const end = await boundary(index, running);
      if (end) return end;
    }
    let chatted = false;
    if (index % args.killEvery === args.killEvery - 1) {
      // R22: waits until the server is gone, so her next turn starts a new one (kill.ts).
      const { kill, killedAt } = await killAndWait(index, deps, brainModel);
      kills.push(kill);
      sequence.push(`kill: llama-server ${kill.pid ?? `(none: ${kill.skipped ?? "?"})`}`);
      await log("kill", kill);
      if (kill.pid !== null) {
        await chatAfterKill(running, kill, () => deps.now() - killedAt, runTurn);
        await log("kill-chat", kill);
        chatted = true;
      }
    }
    // Only the chat after a real kill may lose a turn; anywhere else a failed turn ends the run.
    if (!chatted) await playChat(running, runTurn);
    const end = await boundary(index, running);
    if (end) return end;
    if (args.dreaming) {
      const at = iso(deps.now());
      const dream = await limited("dreaming.run", STEP_LIMIT_MS, true, async () => {
        const answer: unknown = await running.daemon.invokeRpc("dreaming.run");
        return answer as DreamingReport;
      });
      const entry = {
        what: "dreaming.run" as const,
        at,
        ran: dream.ran,
        reason: dream.reason,
        mergedGroups: dream.mergedGroups.length,
        supersededIds: [...dream.supersededIds],
      };
      scheduled.push(entry);
      sequence.push("dreaming.run");
      await log("scheduled", entry);
    }
    const loopEnd = loopStart + args.loopMinutes * MINUTE;
    return waitOutLoop(
      waitDeps,
      loopEnd,
      () => nextSampleAt,
      lookAtEnd,
      () => boundary(index, running),
    );
  }

  let stoppedBy: SoakReport["stoppedBy"];
  let failure: unknown = null;
  /**
   * Why a run that returns its report ended early: a step-timeout's message (R26), or a write
   * the sandbox refused (R32). The report's error; the run still returns the report.
   */
  let cutShort = null as string | null;
  try {
    for (let index = 0; ; index += 1) {
      const end = lookAtEnd();
      if (end) {
        stoppedBy = end;
        break;
      }
      // The last loop's daemon stays up through its wait; the next loop starts a new one.
      await stopRig();
      const reason = whyPause(await deps.gpuState());
      const ended = reason === null ? null : await pause(reason);
      if (ended) {
        stoppedBy = ended;
        break;
      }
      const outcome = await playLoop(index);
      // R29: what the loop measured is on disk before the next one starts.
      await writeRunning();
      if (outcome === "paused" || outcome === null) continue;
      stoppedBy = outcome;
      break;
    }
    // A run that ends inside a pause has no daemon up, and starts none on a card that is taken.
    // The end checks are past the run's end on purpose: only their own limit cuts them.
    const running = rig;
    if (running) {
      // Asked in the daemon up at the end, whichever heard the correction (R43): no new daemon,
      // which would read the chat back anyway. Whether her answer counts is read just before
      // the question, from the history she keeps (R49). Before the end checks, so they cover it.
      stale = await askStale(running);
      await limited("the end checks", TURN_LIMIT_MS, false, async () => {
        await guardCodeFixes(running.daemon);
        runningAtEnd = runningOf(await running.daemon.invokeRpc("repair.list"));
      });
    }
  } catch (error) {
    if (stoppedNow) {
      // Stopped from outside (a second Ctrl-C): what failed after it is that stop, not hers.
      stoppedBy = whyEnd() ?? "stop-file";
    } else if (error instanceof StepCut) {
      stoppedBy = error.by;
      sequence.push(`cut: ${error.message}`);
      await log("cut", { by: error.by, message: error.message }).catch(() => undefined);
      if (error.by === "step-timeout") cutShort = error.message;
    } else if (readOnlyPath(error) !== null) {
      // R32: never retried, and never run again under a weaker sandbox.
      stoppedBy = "read-only";
      cutShort = refusedWrite(readOnlyPath(error) ?? "", error);
      await log("read-only", { message: cutShort }).catch(() => undefined);
    } else {
      stoppedBy = "error";
      failure = error;
    }
  } finally {
    try {
      await stopRig();
    } catch (error) {
      failure ??= error;
      stoppedBy = "error";
    }
    leftovers = await killLeftovers();
  }
  if (outsideFault !== null && failure === null) {
    if (outsideFault.readOnlyPath === null) {
      stoppedBy = "error";
      failure = new Error(outsideFault.message);
    } else {
      stoppedBy = "read-only";
      cutShort = refusedWrite(outsideFault.readOnlyPath, outsideFault.message);
    }
  }

  const report = reportNow(
    stoppedBy,
    failure === null ? cutShort : failure instanceof Error ? failure.message : String(failure),
  );
  await writeReport(args.out, report);
  if (failure !== null) throw failure;
  return report;

  /** The report as it stands: "running" after each loop and sample (R29), whole at the end. */
  function reportNow(state: SoakReport["stoppedBy"], error: string | null): SoakReport {
    const faults = deps.unhandledRejections?.() ?? [];
    const body: Omit<SoakReport, "notPassed"> = {
      startedAt: iso(startedAtMs),
      endedAt: iso(deps.now()),
      stoppedBy: state,
      error,
      args,
      ...readPlayed(played),
      samples,
      stale,
      staleFailed,
      kills,
      pauses,
      codeFix,
      repairJobsRunningAtEnd: runningAtEnd,
      leftovers,
      unhandledRejections: {
        count: faults.length,
        messages: faults.slice(0, 50).map((fault) => fault.message),
      },
      plants,
      warmups,
      scheduled,
      recipe: {
        commit,
        modelFile: firstRig?.modelFile ?? "(no loop started)",
        args,
        sequence,
        root: root ?? "(no loop started)",
        passphrase: passphrase ?? "(no loop started)",
        forgettingOn: firstRig?.forgettingOn ?? false,
        brainOffline: firstRig?.brainOffline ?? false,
      },
      phone: "not driven",
      held: "not measured live",
    };
    return { ...body, notPassed: state === "running" ? [] : notPassed(body) };
  }
}
