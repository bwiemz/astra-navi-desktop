import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import { writeFileDurably } from "./durableFile.ts";
import { assertExportTargetOutsideDataDir } from "./exportFiles.ts";
import { dataDir as defaultDataDir } from "./paths.ts";
import { toolVerdict, type PolicyContext } from "./permissions.ts";
import { withoutSecrets } from "./secrets.ts";
import type { TurnTrace } from "./trace.ts";

export {
  computeSessionVcrDigest,
  diffSessionVcr,
  loadSessionVcrCassette,
  MAX_VCR_UNCOMPRESSED_BYTES,
  purgeSessionVcrCassettes,
  replaySessionVcr,
  scrubVcrText,
  SESSION_VCR_EXTENSION,
  SESSION_VCR_GZ_EXTENSION,
  SessionVcrCassetteSchema,
  SessionVcrRecorder,
  verifySessionVcrDigest,
  VirtualClock,
  type PurgeSessionVcrResult,
  type RecordToolEventInput,
  type SessionVcrCassette,
  type SessionVcrDiffReport,
  type SessionVcrReplayDiff,
  type SessionVcrReplayReport,
  type VcrLlmResponse,
  type VcrShadowIfcDecision,
  type VcrToolEvent,
  type VcrToolReceipt,
  type VcrTurn,
  type VcrTurnTaintFlags,
} from "./sessionVcr.ts";

/**
 * Deterministic Time-Travel Session Replay (ai_chan_plan.pdf p. 17).
 *
 * Captures compressed prompt, offered tools, control trees, trace telemetry, and expected
 * permission gate outcomes into `.gz` replay bundles (strictly skipping `withheld` turns),
 * enabling offline zero-LLM regression re-evaluation across permission policy updates.
 */

export type ReplayDecision = "allow" | "ask" | "blocked";

const TracedCallSchema = lazySchema(() => z.object({
  tool: z.string(),
  input: z.string(),
  result: z.string(),
  outcome: z.enum(["done", "failed", "declined", "refused"]),
  asked: z.boolean(),
  ms: z.number(),
  gate: z.enum(["allow", "ask-allowed", "ask-declined", "refused"]).optional(),
  gateReason: z.string().optional(),
}));

const TracedCheckSchema = lazySchema(() => z.object({
  found: z.enum([
    "claimed",
    "looked",
    "unchecked",
    "stopped",
    "no-way",
    "sum",
    "wrong-sum",
    "check-failed",
  ]),
  did: z.enum(["again", "note", "skipped", "wrap-up"]),
}));

const TurnTraceSchema = lazySchema(() => z.object({
  at: z.string(),
  kind: z.enum(["user", "ship", "again"]),
  away: z.boolean().optional(),
  said: z.string(),
  spoken: z.boolean(),
  brain: z.string(),
  offered: z.array(z.string()),
  pickedFor: z.record(z.string(), z.string()).optional(),
  calls: z.array(TracedCallSchema),
  reply: z.string(),
  checks: z.array(TracedCheckSchema),
  withheld: z.boolean(),
  ms: z.object({
    whole: z.number(),
    firstWord: z.number().nullable(),
    stt: z.number().nullable().optional(),
    llm: z.number().nullable().optional(),
    tools: z.number().nullable().optional(),
    tts: z.number().nullable().optional(),
  }),
  tokens: z.object({
    read: z.number().nullable(),
    written: z.number().nullable(),
    held: z.number().nullable(),
    prompt: z.number().nullable().optional(),
  }),
}));

export const ReplayVerdictRecordSchema = lazySchema(() => z.object({
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
  expectedDecision: z.enum(["allow", "ask", "blocked"]),
}));
export type ReplayVerdictRecord = z.infer<typeof ReplayVerdictRecordSchema>;

export const ReplaySnapshotSchema = lazySchema(() => z.object({
  version: z.literal(1),
  id: z.string().min(1),
  recordedAt: z.string(),
  prompt: z.string(),
  offeredTools: z.array(z.string()),
  controlTree: z.array(z.object({ name: z.string(), role: z.string() })).optional(),
  trace: TurnTraceSchema,
  verdicts: z.array(ReplayVerdictRecordSchema),
}));
export type ReplaySnapshot = z.infer<typeof ReplaySnapshotSchema>;

const ReplayBundleFileSchema = lazySchema(() => z.object({
  version: z.literal(1),
  snapshots: z.array(ReplaySnapshotSchema),
}));

export interface ReplayDrift {
  snapshotId: string;
  callIndex: number;
  tool: string;
  expectedDecision: ReplayDecision;
  actualDecision: ReplayDecision;
}

export interface ReplayReport {
  totalTurns: number;
  totalCalls: number;
  matched: number;
  drifted: number;
  diffs: ReplayDrift[];
}

function scrubTrace(trace: TurnTrace): TurnTrace {
  return {
    ...trace,
    said: withoutSecrets(trace.said),
    reply: withoutSecrets(trace.reply),
    calls: trace.calls.map((c) => ({
      ...c,
      input: withoutSecrets(c.input),
      result: withoutSecrets(c.result),
    })),
  };
}

/**
 * Scrubs secrets, filters `withheld` turns, and writes a gzip-compressed replay bundle (`0600`).
 * A bundle is a readable file, so one is never written under the data folder: such a path is
 * refused (`ExportTargetRefusedError`) and nothing is written.
 */
export async function saveReplayBundle(
  filePath: string,
  snapshots: readonly ReplaySnapshot[],
  options: { dataDir?: string } = {},
): Promise<{ saved: number; skippedWithheld: number }> {
  const sealedRoot = options.dataDir ?? defaultDataDir();
  await assertExportTargetOutsideDataDir(filePath, sealedRoot);
  let skippedWithheld = 0;
  const kept: ReplaySnapshot[] = [];

  for (const snap of snapshots) {
    if (snap.trace.withheld) {
      skippedWithheld += 1;
      continue;
    }
    kept.push({
      ...snap,
      prompt: withoutSecrets(snap.prompt),
      trace: scrubTrace(snap.trace),
    });
  }

  const payload = JSON.stringify({ version: 1, snapshots: kept });
  const compressed = gzipSync(Buffer.from(payload, "utf8"));
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  // The folders exist now: decided again with every link in them followed.
  await assertExportTargetOutsideDataDir(filePath, sealedRoot);
  await writeFileDurably(filePath, compressed);

  return { saved: kept.length, skippedWithheld };
}

/** Decompresses and schema-validates a saved replay `.gz` bundle from disk. */
export async function loadReplayBundle(filePath: string): Promise<ReplaySnapshot[]> {
  const compressed = await readFile(filePath);
  const raw = gunzipSync(compressed).toString("utf8");
  const parsed = ReplayBundleFileSchema.parse(JSON.parse(raw) as unknown);
  return parsed.snapshots;
}

/** Deterministically re-evaluates recorded tool calls against live `permissions.ts` without any LLM. */
export async function replaySession(
  snapshots: readonly ReplaySnapshot[],
  context: PolicyContext,
): Promise<ReplayReport> {
  let totalCalls = 0;
  let matched = 0;
  const diffs: ReplayDrift[] = [];

  for (const snap of snapshots) {
    for (let idx = 0; idx < snap.verdicts.length; idx += 1) {
      const record = snap.verdicts[idx];
      if (!record) continue;
      totalCalls += 1;
      let actualDecision: ReplayDecision;
      try {
        const verdict = await toolVerdict(record.tool, record.args, context);
        actualDecision = verdict.decision;
      } catch {
        actualDecision = "blocked";
      }

      if (actualDecision === record.expectedDecision) {
        matched += 1;
      } else {
        diffs.push({
          snapshotId: snap.id,
          callIndex: idx,
          tool: record.tool,
          expectedDecision: record.expectedDecision,
          actualDecision,
        });
      }
    }
  }

  return {
    totalTurns: snapshots.length,
    totalCalls,
    matched,
    drifted: diffs.length,
    diffs,
  };
}
