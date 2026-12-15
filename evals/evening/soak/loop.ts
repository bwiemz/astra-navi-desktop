/**
 * The live evening soak's loop (phase 10 slice 2): slice 1's evenings played again and again on
 * one throwaway profile. Each loop is a new daemon over the same root, so she restarts cleanly
 * every loop and her memory carries over; each has its own ledger, scored alone. Every Nth loop
 * kills this run's own llama-server before the chat. Samples are taken on the run's clock between
 * steps, never inside one. A game, or Unreal over its share of the card, stops her until it goes.
 *
 * Everything outside the daemon comes through `SoakDeps`: the script passes the real clock, card,
 * proc tree and stop file; the CI smoke test passes its own.
 */
import { execFile } from "node:child_process";
import { appendFile, mkdir, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { Config } from "../../../src/core/config.ts";
import {
  DEFAULT_DREAM_MIN_IDLE_MINUTES,
  type DreamingReport,
  type DreamingWindowState,
} from "../../../src/core/memoryDreamer.ts";
import { resolveBrain } from "../../../src/core/models.ts";
import { modelsDir } from "../../../src/core/paths.ts";
import type { TracedCall } from "../../../src/core/trace.ts";
import type { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { startEveningRig, type EveningRig, type EveningRigOptions } from "../rig.ts";
import { EVENING, EVENING_BLOCKED_RETRY, type Script } from "../scenario.ts";
import type { SoakArgs } from "./args.ts";
import { codeFixBreach, readCodeFix } from "./codeFix.ts";
import { killOwnLlama } from "./ownPids.ts";
import { whyPause } from "./preflight.ts";
import {
  RECALL_SET,
  STALE_SEED,
  STALE_V1,
  STEP_CHAT,
  checkStale,
  plantFacts,
  runRecallProbes,
  sayCorrection,
  warmRecall,
  type MarkedTrace,
  type PlantResult,
  type StaleCheck,
} from "./probes.ts";
import { readPlayed, writeReport, type PlayedLoop, type SoakReport } from "./report.ts";
import type { PlantedFact } from "./review.ts";
import { takeSample, type Sample } from "./sample.ts";
import { endCheck, untilCardIsFree, waitOutLoop, type EndReason, type WaitDeps } from "./waits.ts";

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

async function headCommit(): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)("git", ["rev-parse", "HEAD"]);
    return stdout.trim() || "unknown";
  } catch {
    return "unknown";
  }
}

/** The brain's model file by name (no folder): the managed server's own, or the `brain` choice's. */
function modelFileOf(config: Config): string {
  const managed = config.inference.managedLlamaServer?.modelPath ?? "";
  if (managed !== "") return basename(managed);
  try {
    return basename(resolveBrain(config.brain, modelsDir(), null).path);
  } catch {
    return config.brain;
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
  let correction = null as TracedCall[] | null;
  let stale = null as StaleCheck | null;
  let codeFix: SoakReport["codeFix"] = { eligible: null, applied: null, appliedIds: [] };
  let runningAtEnd = null as number | null;
  let firstRig = null as RecipeFacts | null;
  let root = null as string | null;
  let rig = null as EveningRig | null;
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
    await running?.stop();
  }

  /** Stops her first, so the card is free before anything else, then waits for it to clear. */
  async function pause(reason: string): Promise<EndReason | null> {
    await stopRig();
    const entry: SoakReport["pauses"][number] = { from: iso(deps.now()), to: null, reason };
    pauses.push(entry);
    sequence.push(`pause: ${reason}`);
    await log("pause", entry);
    const end = await untilCardIsFree(deps, whyEnd);
    if (end) return end;
    entry.to = iso(deps.now());
    await log("resume", entry);
    return null;
  }

  /** Between two steps: the card first, then a sample when one is due, then the size cap. */
  async function boundary(index: number, running: EveningRig): Promise<LoopEnd> {
    const reason = whyPause(await deps.gpuState());
    if (reason !== null) return (await pause(reason)) ?? "paused";
    // Whatever she said since the last step is filed in this loop's ledger.
    await running.snapshot();
    if (deps.now() < nextSampleAt) return null;
    const { daemon } = running;
    const sample = await takeSample(daemon, {
      loop: index,
      root: root ?? "",
      recall: () => runRecallProbes(daemon, facts, true),
    });
    samples.push(sample);
    await log("sample", { sample });
    await guardCodeFixes(daemon);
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
    let marker: (() => number) | null = null;
    // Each build's header must be newer than the last loop's, or the watch misreads it (R2).
    logClock = Math.max(deps.now(), logClock);
    const started = await startEveningRig({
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
    marker = () => started.ledger.mark();
    rig = started;
    logClock += (builds(script) + 1) * BUILD_MS;
    played.push({ index, script, events: started.ledger.events, traces: marked });
    return { running: started, scripted: base.scriptedModel !== undefined };
  }

  /** What the first daemon says of itself, for the recipe. */
  function describeFirst(daemon: AstraDaemon, scripted: boolean): void {
    const config = daemon.getConfigStore().value;
    firstRig = {
      modelFile: scripted ? "scripted" : modelFileOf(config),
      forgettingOn: config.tier10.nightlyHygiene,
      brainOffline: daemon.getOfflineCoordinator()?.shouldUseLexicalFallback() === true,
    };
  }

  async function playLoop(index: number): Promise<LoopEnd> {
    const script = scripts[index % scripts.length];
    if (!script) throw new Error("runSoak needs at least one script.");
    const loopStart = deps.now();
    const marked: MarkedTrace[] = [];
    const { running, scripted } = await startLoopRig(index, script, marked);
    const traces = (): readonly MarkedTrace[] => marked;
    // The meaning model is cold after every start: warmed before anything else (point 3).
    warmups.push({ loop: index, ...(await warmRecall(running.daemon)) });
    // `dreaming.run` does nothing with forgetting off: Settings' own switch, on every daemon.
    if (args.dreaming) await running.daemon.invokeRpc("dreaming.setEnabled", { enabled: true });
    if (firstRig === null) describeFirst(running.daemon, scripted);
    if (index === 0) {
      plants = await plantFacts(running, [...facts, STALE_V1], traces);
      sequence.push(...[...facts, STALE_V1].map((fact) => `plant: ${fact.say}`));
    }
    if (correction === null && loopStart - startedAtMs >= CORRECTION_AFTER_MS) {
      correction = await sayCorrection(running, traces);
      sequence.push(`correction: ${STALE_SEED.correction}`);
    }
    sequence.push(`loop ${index}: ${script.name}, then chat`);
    for (const step of script.steps) {
      await running.runStep(step);
      const end = await boundary(index, running);
      if (end) return end;
    }
    let kill: SoakReport["kills"][number] | null = null;
    let killedAt = 0;
    if (index % args.killEvery === args.killEvery - 1) {
      const pid = deps.kill
        ? await killOwnLlama(deps.procDir, deps.selfPid, deps.kill)
        : await killOwnLlama(deps.procDir, deps.selfPid);
      killedAt = deps.now();
      kill = { loop: index, pid, recoveredMs: null };
      kills.push(kill);
      sequence.push(`kill: llama-server ${pid ?? "(none of ours found)"}`);
      await log("kill", kill);
    }
    // Recovered when the first chat turn after the kill has ended.
    await running.runStep(STEP_CHAT, () => {
      if (kill !== null && kill.pid !== null && kill.recoveredMs === null) {
        kill.recoveredMs = deps.now() - killedAt;
      }
      return Promise.resolve();
    });
    const end = await boundary(index, running);
    if (end) return end;
    if (args.dreaming) {
      const at = iso(deps.now());
      const dream = (await running.daemon.invokeRpc("dreaming.run")) as DreamingReport;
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
      deps,
      loopEnd,
      () => nextSampleAt,
      whyEnd,
      () => boundary(index, running),
    );
  }

  let stoppedBy: SoakReport["stoppedBy"];
  let failure: unknown = null;
  try {
    for (let index = 0; ; index += 1) {
      const end = whyEnd();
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
      await log("loop", { index });
      const outcome = await playLoop(index);
      if (outcome === "paused" || outcome === null) continue;
      stoppedBy = outcome;
      break;
    }
    // A run that ends inside a pause has no daemon up, and starts none on a card that is taken.
    const running = rig;
    if (running) {
      stale = await checkStale(
        running.daemon,
        running,
        correction === null ? null : { calls: correction },
      );
      sequence.push(`check: ${STALE_SEED.query}`);
      await guardCodeFixes(running.daemon);
      runningAtEnd = runningOf(await running.daemon.invokeRpc("repair.list"));
    }
  } catch (error) {
    stoppedBy = "error";
    failure = error;
  } finally {
    try {
      await stopRig();
    } catch (error) {
      failure ??= error;
      stoppedBy = "error";
    }
  }

  const report: SoakReport = {
    startedAt: iso(startedAtMs),
    endedAt: iso(deps.now()),
    stoppedBy,
    error: failure === null ? null : failure instanceof Error ? failure.message : String(failure),
    args,
    ...readPlayed(played),
    samples,
    stale,
    kills,
    pauses,
    codeFix,
    repairJobsRunningAtEnd: runningAtEnd,
    plants,
    warmups,
    scheduled,
    recipe: {
      commit,
      modelFile: firstRig?.modelFile ?? "(no loop started)",
      args,
      sequence,
      root: root ?? "(no loop started)",
      forgettingOn: firstRig?.forgettingOn ?? false,
      brainOffline: firstRig?.brainOffline ?? false,
    },
    phone: "not driven",
    held: "not measured live",
  };
  await writeReport(args.out, report);
  if (failure !== null) throw failure;
  return report;
}
