/**
 * The live soak's report (phase 10 slice 2): what `report.json` holds, the latency and away-line
 * readings that go in it, and how it is written. `recipe` is how to rebuild the final her.db, which
 * the spec prefers to keeping the file; the model is not deterministic, so it gives the same
 * inputs, not the same bytes.
 */
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TurnTrace } from "../../../src/core/trace.ts";
import type { LedgerEvent } from "../ledger.ts";
import type { Script } from "../scenario.ts";
import type { SoakArgs } from "./args.ts";
import { scoreLoops } from "./preflight.ts";
import {
  turnsOf,
  withoutProbes,
  type MarkedTrace,
  type PlantResult,
  type StaleCheck,
} from "./probes.ts";
import { handReview } from "./review.ts";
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
   * after writing this.
   */
  stoppedBy: "time" | "stop-file" | "size-cap" | "step-timeout" | "error";
  /** What went wrong when `stoppedBy` is "error" or "step-timeout". */
  error: string | null;
  args: SoakArgs;
  /** Each loop scored on its own ledger, without the probes' turns (see `withoutProbes`). */
  loops: ReturnType<typeof scoreLoops>;
  /** From her traces of his turns (`kind: "user"`): her second goes are inside their turn. */
  latency: {
    firstWrittenWordMs: Percentiles;
    wholeMs: Percentiles;
    label: "background priority, shared GPU";
  };
  samples: Sample[];
  /** Null when no daemon was up at the end (it ended inside a pause) or the run failed first. */
  stale: StaleCheck | null;
  /**
   * `pid` is null when no llama-server of this run's own was found to kill. `goneMs`: from the
   * kill until its /proc entry went (reaped, so her backend has seen it exit); null when nothing
   * was killed or it was still there after 30 s. `failedTurns`: the chat turns after the kill
   * that failed, by their place in the chat step from 0 (R22). `recoveredMs`: from the kill to
   * the first of those turns that completed; null when none did.
   */
  kills: {
    loop: number;
    pid: number | null;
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
  awayRepairLines: string[];
  plants: PlantResult[];
  /** Each start's first recall: the meaning model cold, so this is the cold recall time. */
  warmups: { loop: number; ms: number }[];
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
    forgettingOn: boolean;
    /** Her brain's own `shouldUseLexicalFallback()`: the probes' `allowLexicalFallback` matches it. */
    brainOffline: boolean;
  };
  phone: "not driven";
  /** No `model-said` live: her raw words are not seen, so `held` cannot be counted. */
  held: "not measured live";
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
  await rename(tmp, path);
}

const fmt = (value: number | null, unit = ""): string =>
  value === null ? "n/a" : `${Math.round(value)}${unit}`;

function benchmarks(report: SoakReport): string {
  const passed = report.loops.filter((loop) => loop.gate.passed).length;
  const first = report.samples[0];
  const last = report.samples.at(-1);
  const recall = last?.recall ?? [];
  const share = (hits: number): string => `${hits}/${recall.length}`;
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
    `- Recall at the last sample (warm): hit@1 ${share(recall.filter((r) => r.hit1).length)}, hit@3 ${share(recall.filter((r) => r.hit3).length)}, kept ${share(recall.filter((r) => r.kept).length)}.`,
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
