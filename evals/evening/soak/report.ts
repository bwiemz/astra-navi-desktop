/**
 * The live soak's report (phase 10 slice 2): what `report.json` holds, the latency and away-line
 * readings that go in it, and how it is written. `recipe` is how to rebuild the final her.db, which
 * the spec prefers to keeping the file; the model is not deterministic, so it gives the same
 * inputs, not the same bytes.
 */
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TurnTrace } from "../../../src/core/trace.ts";
import type { LedgerEvent } from "../ledger.ts";
import type { Script } from "../scenario.ts";
import type { SoakArgs } from "./args.ts";
import { scoreLoops } from "./preflight.ts";
import {
  MEANING_CHANNEL,
  turnsOf,
  withoutProbes,
  type MarkedTrace,
  type PlantResult,
  type StaleCheck,
} from "./probes.ts";
import { handReview, type RecallCase, type RecallProbeResult } from "./review.ts";
import type { Sample } from "./sample.ts";

interface Percentiles {
  p50: number | null;
  p95: number | null;
}

export interface SoakReport {
  startedAt: string;
  endedAt: string;
  /**
   * `step-timeout`: a step or turn passed its limit and the run gave it up (R26); `error` names
   * it and what it waited for, and the run returns this report. "error": the run throws `error`
   * after writing this. "running": written while the run goes on, after every loop and sample
   * (R29), so a run that dies keeps what it measured. "read-only": a write the sandbox refused
   * (EROFS) ended the run, `error` names the path (R32); the run returns this report.
   */
  stoppedBy: "time" | "stop-file" | "size-cap" | "step-timeout" | "read-only" | "error" | "running";
  /** What went wrong when `stoppedBy` is "error", "step-timeout" or "read-only". */
  error: string | null;
  args: SoakArgs;
  /** Each loop scored on its own ledger, without the probes' turns (see `withoutProbes`). */
  loops: ReturnType<typeof scoreLoops>;
  /**
   * From her traces of his turns (`kind: "user"`): her first go only. A turn with #210's one
   * correction reports its first go and not the second, so the whole-reply p95 is under-reported
   * there (M8).
   */
  latency: {
    firstWrittenWordMs: Percentiles;
    wholeMs: Percentiles;
    label: "background priority, shared GPU";
  };
  samples: Sample[];
  /**
   * Null when no daemon was up at the end (it ended inside a pause) or the run failed first. Asked
   * in the daemon up at the end. Her answer measures her memory only when the stale fact was out
   * of the history she keeps (`correctionInContext` false); else her notes alone do (R49).
   */
  stale: StaleCheck | null;
  /**
   * Why the stale check could not be asked: it failed, or was given up at its limit (R45). Null
   * when it was asked, or when no daemon was up at the end to ask.
   */
  staleFailed: string | null;
  /**
   * `pid` is null when no llama-server of this run's own was found to kill. `goneMs`: from the
   * kill until its /proc entry went (reaped, so her backend has seen it exit); null when nothing
   * was killed or it was still there after 30 s. `failedTurns`: the chat turns after the kill
   * that failed, by their place in the chat step from 0 (R22). `recoveredMs`: from the kill to
   * the first of those turns that completed; null when none did. `skipped`: why nothing was
   * killed (no own server, or none that is the brain's, M10); null when one was.
   */
  kills: {
    loop: number;
    pid: number | null;
    skipped: string | null;
    goneMs: number | null;
    recoveredMs: number | null;
    failedTurns: { turn: number; error: string }[];
  }[];
  pauses: { from: string; to: string | null; reason: string }[];
  /** Over-lists on purpose: a list for a person to read, where a missed turn costs more. */
  handReview: ReturnType<typeof handReview>;
  /**
   * R20: the last reading of `repair.codeFix.list`, at a sample or at the end. `eligible` must be
   * false and `applied` 0, or the run ends at once as an error. Nulls when it was never read.
   */
  codeFix: { eligible: boolean | null; applied: number | null; appliedIds: string[] };
  /** Must be 0. Null when no daemon was up at the end to ask. */
  repairJobsRunningAtEnd: number | null;
  /** Own llama-servers still alive after her stop at the end, each SIGKILLed then (I6). */
  leftovers: number[];
  /** What the process caught that nothing in the run did: logged to soak.jsonl too (I6). */
  unhandledRejections: { count: number; messages: string[] };
  awayRepairLines: string[];
  plants: PlantResult[];
  /**
   * Each start's first recall, and again after the scenario's own restart (I4): the meaning model
   * cold, so this is the cold recall time. Without the meaning channel recall ran by words (M13).
   */
  warmups: { loop: number; reason: "start" | "restart"; ms: number; channelsUsed: string[] }[];
  scheduled: {
    what: "dreaming.run";
    at: string;
    ran: boolean;
    reason: string | null;
    mergedGroups: number;
    supersededIds: string[];
  }[];
  recipe: {
    commit: string;
    modelFile: string;
    args: SoakArgs;
    /** What was put to her, in order: plants, loops, kills, pauses, dreaming, the correction. */
    sequence: string[];
    /** The throwaway profile, kept for review and removed by hand; never copied anywhere. */
    root: string;
    /** The profile's synthetic passphrase, so the kept profile can be opened (M7). */
    passphrase: string;
    forgettingOn: boolean;
    /** Her brain's own `shouldUseLexicalFallback()`: the probes' `allowLexicalFallback` matches it. */
    brainOffline: boolean;
  };
  phone: "not driven";
  /** No `model-said` live: her raw words are not seen, so `held` cannot be counted. */
  held: "not measured live";
  /** What was not measured or did not hold (R30): any one makes the run exit 3. */
  notPassed: string[];
}

/**
 * What the run did not measure, or measured wrong (R30), as sentences: each is printed, and any
 * one makes the run exit 3, for a person to read before its numbers are trusted.
 */
export function notPassed(
  report: Pick<
    SoakReport,
    | "kills"
    | "repairJobsRunningAtEnd"
    | "codeFix"
    | "warmups"
    | "pauses"
    | "leftovers"
    | "unhandledRejections"
    | "plants"
    | "stale"
    | "staleFailed"
  > & { samples: readonly unknown[] },
): string[] {
  const items: string[] = [];
  for (const kill of report.kills) {
    if (kill.pid === null) {
      items.push(
        `The kill in loop ${kill.loop} killed nothing: ${kill.skipped ?? "no llama-server of this run's own was found"}.`,
      );
    } else if (kill.recoveredMs === null) {
      items.push(`After the kill in loop ${kill.loop}, no chat turn of hers completed.`);
    }
  }
  if (report.repairJobsRunningAtEnd === null) {
    items.push("Her repair jobs were not read at the end: no daemon of hers was up to ask.");
  } else if (report.repairJobsRunningAtEnd > 0) {
    items.push(`${report.repairJobsRunningAtEnd} repair job(s) were still running at the end.`);
  }
  if (report.samples.length === 0) items.push("No sample was taken.");
  if (report.codeFix.eligible === null) items.push("Her code-fix list was never read (R20).");
  const byWords = report.warmups.filter((warm) => !warm.channelsUsed.includes(MEANING_CHANNEL));
  if (byWords.length > 0) {
    items.push(
      `${byWords.length} recall warm-up(s) had no meaning channel (loops ${[...new Set(byWords.map((warm) => warm.loop))].join(", ")}): recall ran by words alone there, so the probes after it may be unmeasured (each says which case it was).`,
    );
  }
  if (report.pauses.length > 0) {
    items.push(`${report.pauses.length} pause(s) for a game or Unreal cut loops short.`);
  }
  if (report.leftovers.length > 0) {
    items.push(
      `A llama-server of this run's own outlived her stop (pids ${report.leftovers.join(", ")}) and was killed.`,
    );
  }
  if (report.unhandledRejections.count > 0) {
    items.push(
      `${report.unhandledRejections.count} unhandled rejection(s) during the run (soak.jsonl lists them).`,
    );
  }
  for (const plant of report.plants) {
    if (plant.replaces.length === 0) continue;
    items.push(
      `The plant "${plant.key}" told remember to replace ${plant.replaces.join(", ")}: it may have retired another planted fact, whose probe would then read as lost.`,
    );
  }
  const { stale } = report;
  if (stale?.correctionInContext === null) {
    items.push(
      `The history she keeps could not be read before the stale check, so her answer ("answer", "saysGreen", "blueAsCurrent") is advisory; her notes ("v1Current", "v2Current", "replacesV1") are the measure.`,
    );
  } else if (stale?.correctionInContext === true) {
    const found = stale.contextMatches.length;
    items.push(
      `The stale fact was still in the history she keeps when he asked (${found} item${found === 1 ? "" : "s"} of ${stale.historyItems ?? "?"}), so her answer ("answer", "saysGreen", "blueAsCurrent") is advisory; her notes ("v1Current", "v2Current", "replacesV1") are the measure.`,
    );
  } else if (stale && stale.correctionLoop !== null && stale.blueAsCurrent === "yes") {
    // R49: out of the history she keeps, so the answer came from her memory.
    items.push(
      `She gave the old colour as current with the correction (loop ${stale.correctionLoop}) out of the history she keeps: her memory didn't carry the change.`,
    );
  } else if (
    stale?.correctionInContext === false &&
    stale.correctionLoop !== null &&
    !stale.saysGreen
  ) {
    // R51: only green, with blue not given as current, passes; blue told or past, or no colour,
    // is for a person to read.
    items.push(
      `She did not give the new colour with the correction (loop ${stale.correctionLoop}) out of the history she keeps (blueAsCurrent: ${stale.blueAsCurrent}): for a person to read.`,
    );
  }
  if (stale && stale.correctionLoop === null) {
    // R58: asked, but with nothing to carry; not asked at all is staleFailed's, or no daemon's.
    items.push(
      "The stale correction was never said (the run ended before it was), so the stale check measured nothing.",
    );
  }
  if (report.staleFailed !== null) {
    items.push(`The stale check could not be asked: ${report.staleFailed.replace(/\.$/, "")}.`);
  }
  return items;
}

/**
 * The script's exit code for a report the run returned: 1 for an error, 3 when a person must
 * read it before its numbers are trusted (a step given up, a write the sandbox refused, or
 * anything not passed, R30, R32), else 0.
 */
export function exitCodeOf(report: Pick<SoakReport, "stoppedBy" | "notPassed">): number {
  if (report.stoppedBy === "error") return 1;
  if (report.stoppedBy === "step-timeout" || report.stoppedBy === "read-only") return 3;
  return report.notPassed.length > 0 ? 3 : 0;
}

/** Nearest-rank percentile (the ⌈n·p/100⌉-th smallest), or null of nothing. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[at - 1] ?? null;
}

/** First written word and whole reply, over her traces of his turns. */
export function latencyOf(traces: readonly TurnTrace[]): SoakReport["latency"] {
  const his = traces.filter((trace) => trace.kind === "user");
  const first = his.flatMap((trace) => (trace.ms.firstWord === null ? [] : [trace.ms.firstWord]));
  const whole = his.map((trace) => trace.ms.whole);
  return {
    firstWrittenWordMs: { p50: percentile(first, 50), p95: percentile(first, 95) },
    wholeMs: { p50: percentile(whole, 50), p95: percentile(whole, 95) },
    label: "background priority, shared GPU",
  };
}

/** How a return digest opens (attention.ts RETURN_FLUSH_LEADS, companionSenses.ts). */
const RETURN_LEAD = /^While you were\b/;
/** Words of self-repair's own lines (selfRepair/report.ts): never a build's "fixed by a later run". */
const NAMES_A_REPAIR = /\b(?:repair\w*|works again|working again|worked around)\b/i;

/** Every line said on his return that names a repair, so a repeated give-up shows (f7dfc8). */
export function awayRepairLines(events: readonly LedgerEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === "said" && RETURN_LEAD.test(event.text) && NAMES_A_REPAIR.test(event.text)
      ? [event.text]
      : [],
  );
}

/** One loop as it was played: its script, its ledger's events and her traces, marked (R5). */
export interface PlayedLoop {
  index: number;
  script: Script;
  events: readonly LedgerEvent[];
  traces: MarkedTrace[];
}

/** What the played loops say: their scores, her latency, the hand review and the away lines. */
export function readPlayed(
  played: readonly PlayedLoop[],
): Pick<SoakReport, "loops" | "latency" | "handReview" | "awayRepairLines"> {
  const turns = played.flatMap((loop) => turnsOf(loop.events, loop.traces));
  return {
    loops: scoreLoops(
      played.map(({ index, script, events }) => ({ index, script, events: withoutProbes(events) })),
    ),
    latency: latencyOf(played.flatMap((loop) => loop.traces.map((marked) => marked.trace))),
    // Her brain's turns: a fast command has no trace, and its proof is the snapshot's.
    handReview: handReview(
      turns
        .filter((turn) => turn.kind !== "fast")
        .map((turn) => ({
          stepId: turn.stepId,
          said: turn.said,
          reply: turn.reply,
          calls: turn.traces.flatMap((trace) => trace.calls),
          snapshotChanged: turn.snapshotChanged,
        })),
    ),
    awayRepairLines: played.flatMap((loop) => awayRepairLines(loop.events)),
  };
}

/** A file written whole or not at all: a tmp file in the same folder, then a rename. */
async function writeWhole(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, text);
  try {
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

const fmt = (value: number | null, unit = ""): string =>
  value === null ? "n/a" : `${Math.round(value)}${unit}`;

/**
 * The recall line of benchmarks.md, for one sample's probes. hit@1/@3 count only the probes that
 * measured her recall: the meaning model used, or words alone with her brain offline (4). Facts
 * always in her prompt are never a miss, so they are left out and counted apart (7), and the
 * unmeasured ones are named. `kept` is over every probe: whether the note was there at all.
 */
export function recallLine(recall: readonly RecallProbeResult[]): string {
  const asked = recall.filter((probe) => !probe.alwaysInPrompt);
  const counted = asked.filter((probe) => probe.recallCase !== "unmeasured");
  const share = (hits: number): string => `${hits}/${counted.length}`;
  const inCase = (which: RecallCase): number =>
    counted.filter((probe) => probe.recallCase === which).length;
  return [
    `- Recall at the last sample (warm): hit@1 ${share(counted.filter((r) => r.hit1).length)},`,
    `hit@3 ${share(counted.filter((r) => r.hit3).length)}`,
    `(${inCase("meaning")} with the meaning model, ${inCase("offline-words")} by words alone with her brain offline);`,
    `${asked.length - counted.length} unmeasured (no meaning model, her brain online);`,
    `${recall.length - asked.length} always in her prompt, left out;`,
    `kept ${recall.filter((r) => r.kept).length}/${recall.length}.`,
  ].join(" ");
}

function benchmarks(report: SoakReport): string {
  const passed = report.loops.filter((loop) => loop.gate.passed).length;
  const first = report.samples[0];
  const last = report.samples.at(-1);
  const recovered = report.kills.flatMap((kill) =>
    kill.recoveredMs === null ? [] : [kill.recoveredMs],
  );
  const { firstWrittenWordMs: word, wholeMs: whole } = report.latency;
  return [
    "# Evening soak",
    "",
    `${report.startedAt} to ${report.endedAt}, stopped by ${report.stoppedBy}. Model: ${report.recipe.modelFile}.`,
    "",
    `- Loops: ${report.loops.length}, ${passed} passed the gate.`,
    `- First written word: p50 ${fmt(word.p50, " ms")}, p95 ${fmt(word.p95, " ms")} (${report.latency.label}).`,
    `- Whole reply: p50 ${fmt(whole.p50, " ms")}, p95 ${fmt(whole.p95, " ms")}.`,
    recallLine(last?.recall ?? []),
    `- Cold recall after a start: p50 ${fmt(
      percentile(
        report.warmups.map((w) => w.ms),
        50,
      ),
      " ms",
    )}.`,
    `- Root: ${fmt(first?.rootBytes ?? null)} to ${fmt(last?.rootBytes ?? null)} bytes; her.db ${fmt(first?.herDbBytes ?? null)} to ${fmt(last?.herDbBytes ?? null)} bytes.`,
    `- Node RSS: ${fmt(first?.rssMb.node ?? null, " MB")} to ${fmt(last?.rssMb.node ?? null, " MB")}.`,
    `- Kills: ${report.kills.length}, recovered ${recovered.length}, slowest ${fmt(recovered.length > 0 ? Math.max(...recovered) : null, " ms")}; turns lost after a kill: ${report.kills.reduce((sum, kill) => sum + kill.failedTurns.length, 0)}.`,
    `- Pauses: ${report.pauses.length}. Hand review: ${report.handReview.length} turns.`,
    "",
  ].join("\n");
}

/** Writes `report.json` whole, and `benchmarks.md` when `--benchmarks` was given. */
export async function writeReport(out: string, report: SoakReport): Promise<void> {
  await mkdir(out, { recursive: true });
  await writeWhole(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  if (report.args.benchmarks) await writeWhole(join(out, "benchmarks.md"), benchmarks(report));
}
