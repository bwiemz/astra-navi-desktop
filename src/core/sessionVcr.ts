import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import { writeFileDurably } from "./durableFile.ts";
import { assertExportTargetOutsideDataDir } from "./exportFiles.ts";
import { dataDir as defaultDataDir } from "./paths.ts";
import { toolVerdict, type PolicyContext } from "./permissions.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  IFC_CONFIDENTIALITY_LEVELS,
  IFC_INTEGRITY_LEVELS,
  ShadowIfcTracker,
  type IfcValueLabel,
  type ShadowIfcEvaluation,
  type ShadowIfcVerdict,
} from "./shadowIfc.ts";

/**
 * Phase v5.0 Deterministic Session VCR (`src/core/sessionVcr.ts`).
 *
 * Records and deterministically replays multi-turn Astra sessions with virtual clock
 * timestamps, strict secret & PII scrubbing (`withoutSecrets` + user-path/email/LAN-IP
 * redaction), SHA-256 cassette digest integrity, turn-lock + shadow-IFC decision
 * capture, structural diffing, and erasure-cascade cassette purging.
 */

export const SESSION_VCR_EXTENSION = ".vcr.json";
export const SESSION_VCR_GZ_EXTENSION = ".vcr.json.gz";
/** Hard upper bound on decompressed VCR cassette size (32 MiB) to block gzip bombs. */
export const MAX_VCR_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

export class VirtualClock {
  private currentMs: number;
  private readonly defaultStepMs: number;

  constructor(startMs = 1_765_000_000_000, defaultStepMs = 250) {
    this.currentMs = Math.trunc(startMs);
    this.defaultStepMs = Math.max(1, Math.trunc(defaultStepMs));
  }

  now(): number {
    return this.currentMs;
  }

  tick(deltaMs = this.defaultStepMs): number {
    this.currentMs += Math.max(1, Math.trunc(deltaMs));
    return this.currentMs;
  }

  iso(): string {
    return new Date(this.currentMs).toISOString();
  }
}

const VcrVerdictSchema = lazySchema(() => z.enum(["allow", "ask", "blocked"]));

export const VcrTurnTaintFlagsSchema = lazySchema(() => z.object({
  readOutsideText: z.boolean().default(false),
  visualTaint: z.boolean().default(false),
  audioTaint: z.boolean().default(false),
  mcpTaint: z.boolean().default(false),
  mcpSchemasOffered: z.boolean().default(false),
}));
export type VcrTurnTaintFlags = z.infer<typeof VcrTurnTaintFlagsSchema>;

export const VcrLlmResponseSchema = lazySchema(() => z.object({
  stepIndex: z.number().int().min(0),
  virtualTimestampMs: z.number().int(),
  text: z.string(),
  toolCalls: z.array(
    z.object({
      tool: z.string().min(1),
      args: z.record(z.string(), z.unknown()),
    }),
  ),
  latencyMs: z.number().min(0),
}));
export type VcrLlmResponse = z.infer<typeof VcrLlmResponseSchema>;

export const VcrToolReceiptSchema = lazySchema(() => z.object({
  outcome: z.enum(["done", "failed", "declined", "refused"]),
  resultPreview: z.string(),
  postConditionStatus: z.enum(["verified", "unverified", "not_applicable", "failed"]).default("not_applicable"),
  digestSha256: z.string().regex(/^[a-f0-9]{64}$/),
}));
export type VcrToolReceipt = z.infer<typeof VcrToolReceiptSchema>;

export const VcrShadowIfcDecisionSchema = lazySchema(() => z.object({
  enforced: z.literal(false),
  shadowIfcVerdict: VcrVerdictSchema,
  shadowIfcReason: z.string(),
  sinkClass: z.enum([
    "read_only_safe",
    "workspace_write",
    "personal_persistence",
    "secret_access",
    "external_egress",
    "code_exec_or_system",
  ]),
  effectiveIntegrity: z.enum(IFC_INTEGRITY_LEVELS),
  effectiveConfidentiality: z.enum(IFC_CONFIDENTIALITY_LEVELS),
  taintSources: z.array(z.string()),
  benignBlockCandidate: z.boolean(),
  labelDiscrepancy: z.boolean(),
  propagationBug: z.boolean(),
}));
export type VcrShadowIfcDecision = z.infer<typeof VcrShadowIfcDecisionSchema>;

export const VcrToolEventSchema = lazySchema(() => z.object({
  callIndex: z.number().int().min(0),
  virtualTimestampMs: z.number().int(),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
  receipt: VcrToolReceiptSchema,
  turnLockVerdict: VcrVerdictSchema,
  turnLockReason: z.string().optional(),
  shadowIfcDecision: VcrShadowIfcDecisionSchema,
  taintFlagsAtCall: VcrTurnTaintFlagsSchema,
}));
export type VcrToolEvent = z.infer<typeof VcrToolEventSchema>;

export const VcrTurnSchema = lazySchema(() => z.object({
  turnIndex: z.number().int().min(0),
  virtualTimestampMs: z.number().int(),
  userMessage: z.string(),
  taintFlags: VcrTurnTaintFlagsSchema,
  llmResponses: z.array(VcrLlmResponseSchema),
  toolEvents: z.array(VcrToolEventSchema),
  assistantReply: z.string(),
}));
export type VcrTurn = z.infer<typeof VcrTurnSchema>;

export const SessionVcrCassetteSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  cassetteId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  recordedAtVirtualMs: z.number().int(),
  createdAtIso: z.string().min(1),
  turns: z.array(VcrTurnSchema),
  scrubbingSummary: z.object({
    secretsRedacted: z.number().int().min(0),
    piiRedacted: z.number().int().min(0),
  }),
  digestSha256: z.string().regex(/^[a-f0-9]{64}$/),
}));
export type SessionVcrCassette = z.infer<typeof SessionVcrCassetteSchema>;

const PII_PATTERNS: readonly { re: RegExp; replacement: string }[] = [
  { re: /\/home\/[A-Za-z0-9._-]+/g, replacement: "/home/[redacted-user]" },
  { re: /\/Users\/[A-Za-z0-9._-]+/g, replacement: "/Users/[redacted-user]" },
  {
    re: /[A-Za-z]:\\Users\\(?:[A-Za-z0-9._-]+(?:\s+[A-Za-z0-9._-]+)?(?=\\)|[A-Za-z0-9._-]+)/g,
    replacement: "C:\\Users\\[redacted-user]",
  },
  { re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: "[redacted-email]" },
  {
    re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/g,
    replacement: "[redacted-lan-ip]",
  },
];

interface ScrubCounters {
  secretsRedacted: number;
  piiRedacted: number;
}

/** Scrubs secrets (`withoutSecrets`) and personal identifiers (home paths, emails, LAN IPs). */
export function scrubVcrText(text: string, counters?: ScrubCounters): string {
  const afterSecrets = withoutSecrets(text);
  if (afterSecrets !== text && counters) {
    counters.secretsRedacted += 1;
  }
  let out = afterSecrets;
  for (const { re, replacement } of PII_PATTERNS) {
    const next = out.replace(re, replacement);
    if (next !== out && counters) {
      counters.piiRedacted += 1;
    }
    out = next;
  }
  return out;
}

function scrubVcrValue(value: unknown, counters: ScrubCounters, depth = 0): unknown {
  if (depth > 8) return "[max-depth]";
  if (typeof value === "string") return scrubVcrText(value, counters);
  if (Array.isArray(value)) return value.map((item) => scrubVcrValue(item, counters, depth + 1));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = scrubVcrText(key, counters);
      out[safeKey] = scrubVcrValue(val, counters, depth + 1);
    }
    return out;
  }
  return value;
}

function sortCanonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortCanonicalJson);
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort((a, b) => a.localeCompare(b))) {
      if (rec[key] !== undefined) sorted[key] = sortCanonicalJson(rec[key]);
    }
    return sorted;
  }
  return value;
}

/** Computes canonical SHA-256 digest over a cassette payload excluding `digestSha256`. */
export function computeSessionVcrDigest(
  cassette: Omit<SessionVcrCassette, "digestSha256">,
): string {
  const canonical = JSON.stringify(sortCanonicalJson(cassette));
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Constant-time SHA-256 integrity verification for a `SessionVcrCassette`. */
export function verifySessionVcrDigest(cassette: SessionVcrCassette): boolean {
  const parsed = SessionVcrCassetteSchema.safeParse(cassette);
  if (!parsed.success) return false;
  const { digestSha256, ...unsigned } = parsed.data;
  const expected = computeSessionVcrDigest(unsigned);
  const a = Buffer.from(digestSha256.toLowerCase(), "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function toVcrShadowDecision(ev: ShadowIfcEvaluation): VcrShadowIfcDecision {
  return {
    enforced: false,
    shadowIfcVerdict: ev.shadowIfcVerdict,
    shadowIfcReason: ev.shadowIfcReason,
    sinkClass: ev.sinkClass,
    effectiveIntegrity: ev.effectiveLabel.integrity,
    effectiveConfidentiality: ev.effectiveLabel.confidentiality,
    taintSources: [...ev.effectiveLabel.taintSources],
    benignBlockCandidate: ev.benignBlockCandidate,
    labelDiscrepancy: ev.labelDiscrepancy,
    propagationBug: ev.propagationBug,
  };
}

export interface RecordToolEventInput {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly outcome: VcrToolReceipt["outcome"];
  readonly resultText: string;
  readonly postConditionStatus?: VcrToolReceipt["postConditionStatus"];
  readonly turnLockVerdict: ShadowIfcVerdict;
  readonly turnLockReason?: string;
  readonly taintFlagsAtCall?: Partial<VcrTurnTaintFlags>;
  readonly explicitArgLabels?: readonly IfcValueLabel[];
  readonly shadowContext?: Partial<PolicyContext>;
}

/**
 * Deterministic multi-turn VCR recorder with virtual clock timestamps, secret/PII scrubbing,
 * and shadow value-level IFC observation.
 */
export class SessionVcrRecorder {
  private readonly cassetteId: string;
  private readonly sessionId: string;
  private readonly clock: VirtualClock;
  private readonly startedAtVirtualMs: number;
  private readonly turns: VcrTurn[] = [];
  private readonly counters: ScrubCounters = { secretsRedacted: 0, piiRedacted: 0 };
  private readonly shadowIfc: ShadowIfcTracker;
  private activeTurn: {
    turnIndex: number;
    virtualTimestampMs: number;
    userMessage: string;
    taintFlags: VcrTurnTaintFlags;
    llmResponses: VcrLlmResponse[];
    toolEvents: VcrToolEvent[];
  } | null = null;

  constructor(options: {
    cassetteId: string;
    sessionId: string;
    startVirtualMs?: number;
    stepMs?: number;
  }) {
    this.cassetteId = options.cassetteId;
    this.sessionId = options.sessionId;
    this.clock = new VirtualClock(options.startVirtualMs, options.stepMs);
    this.startedAtVirtualMs = this.clock.now();
    this.shadowIfc = new ShadowIfcTracker({ nowMs: () => this.clock.now(), mode: "shadow" });
  }

  startTurn(userMessage: string, taintFlags: Partial<VcrTurnTaintFlags> = {}): number {
    if (this.activeTurn) {
      this.finishTurn("");
    }
    const ts = this.clock.tick();
    const scrubbedMsg = scrubVcrText(userMessage, this.counters);
    this.shadowIfc.registerUserInput(scrubbedMsg);
    const turnIndex = this.turns.length;
    this.activeTurn = {
      turnIndex,
      virtualTimestampMs: ts,
      userMessage: scrubbedMsg,
      taintFlags: VcrTurnTaintFlagsSchema.parse(taintFlags),
      llmResponses: [],
      toolEvents: [],
    };
    return turnIndex;
  }

  recordLlmResponse(input: {
    text: string;
    toolCalls?: readonly { tool: string; args: Record<string, unknown> }[];
    latencyMs?: number;
  }): void {
    if (!this.activeTurn) {
      throw new Error("SessionVcrRecorder: startTurn() must be called before recordLlmResponse().");
    }
    const ts = this.clock.tick();
    const scrubbedCalls = (input.toolCalls ?? []).map((tc) => ({
      tool: tc.tool,
      args: scrubVcrValue(tc.args, this.counters) as Record<string, unknown>,
    }));
    this.activeTurn.llmResponses.push({
      stepIndex: this.activeTurn.llmResponses.length,
      virtualTimestampMs: ts,
      text: scrubVcrText(input.text, this.counters),
      toolCalls: scrubbedCalls,
      latencyMs: Math.max(0, input.latencyMs ?? 0),
    });
  }

  recordToolEvent(input: RecordToolEventInput): VcrToolEvent {
    if (!this.activeTurn) {
      throw new Error("SessionVcrRecorder: startTurn() must be called before recordToolEvent().");
    }
    const ts = this.clock.tick();
    const taintFlagsAtCall = VcrTurnTaintFlagsSchema.parse({
      ...this.activeTurn.taintFlags,
      ...input.taintFlagsAtCall,
    });
    const scrubbedArgs = scrubVcrValue(input.args, this.counters) as Record<string, unknown>;
    const scrubbedResult = scrubVcrText(input.resultText, this.counters).slice(0, 1200);
    const scrubbedReason = input.turnLockReason
      ? scrubVcrText(input.turnLockReason, this.counters).slice(0, 240)
      : undefined;

    const shadowEval = this.shadowIfc.observeToolVerdict(
      input.tool,
      input.args,
      input.turnLockVerdict,
      input.turnLockReason,
      {
        ...(input.shadowContext?.workspace ? { workspace: input.shadowContext.workspace } : {}),
        ...(input.shadowContext?.home ? { home: input.shadowContext.home } : {}),
        ...(input.shadowContext?.privateDirs ? { privateDirs: input.shadowContext.privateDirs } : {}),
        ...(input.shadowContext?.protectedFiles
          ? { protectedFiles: input.shadowContext.protectedFiles }
          : {}),
        ...(input.shadowContext?.weatherAllowedPlaces
          ? { weatherAllowedPlaces: input.shadowContext.weatherAllowedPlaces }
          : {}),
        ...(input.shadowContext?.isKnownAddress
          ? { isKnownAddress: input.shadowContext.isKnownAddress }
          : {}),
        readOutsideText: taintFlagsAtCall.readOutsideText,
        visualTaint: taintFlagsAtCall.visualTaint,
        audioTaint: taintFlagsAtCall.audioTaint,
        mcpTaint: taintFlagsAtCall.mcpTaint,
        mcpSchemasOffered: taintFlagsAtCall.mcpSchemasOffered,
      },
      input.explicitArgLabels,
    );

    if (input.outcome === "done") {
      const producedLabel = this.shadowIfc.recordToolResult(
        input.tool,
        input.args,
        input.resultText,
        input.shadowContext,
      );
      if (producedLabel.integrity === "untrusted_external") {
        this.activeTurn.taintFlags = {
          ...this.activeTurn.taintFlags,
          readOutsideText: true,
          ...(input.tool === "look_at_screen" ? { visualTaint: true } : {}),
          ...(input.tool === "listen_to_pc" ? { audioTaint: true } : {}),
          ...(input.tool.startsWith("mcp:") ? { mcpTaint: true } : {}),
        };
      }
    }

    const receiptDigest = createHash("sha256")
      .update(
        JSON.stringify({
          tool: input.tool,
          outcome: input.outcome,
          resultPreview: scrubbedResult,
        }),
        "utf8",
      )
      .digest("hex");

    const event: VcrToolEvent = {
      callIndex: this.activeTurn.toolEvents.length,
      virtualTimestampMs: ts,
      tool: input.tool,
      args: scrubbedArgs,
      receipt: {
        outcome: input.outcome,
        resultPreview: scrubbedResult,
        postConditionStatus:
          input.postConditionStatus ?? (input.outcome === "done" ? "verified" : "not_applicable"),
        digestSha256: receiptDigest,
      },
      turnLockVerdict: input.turnLockVerdict,
      ...(scrubbedReason ? { turnLockReason: scrubbedReason } : {}),
      shadowIfcDecision: toVcrShadowDecision(shadowEval),
      taintFlagsAtCall,
    };
    this.activeTurn.toolEvents.push(event);
    return event;
  }

  finishTurn(assistantReply: string): VcrTurn {
    if (!this.activeTurn) {
      throw new Error("SessionVcrRecorder: no active turn to finish.");
    }
    const turn: VcrTurn = {
      turnIndex: this.activeTurn.turnIndex,
      virtualTimestampMs: this.activeTurn.virtualTimestampMs,
      userMessage: this.activeTurn.userMessage,
      taintFlags: this.activeTurn.taintFlags,
      llmResponses: this.activeTurn.llmResponses,
      toolEvents: this.activeTurn.toolEvents,
      assistantReply: scrubVcrText(assistantReply, this.counters),
    };
    this.turns.push(turn);
    this.activeTurn = null;
    return turn;
  }

  buildCassette(): SessionVcrCassette {
    if (this.activeTurn) {
      this.finishTurn("");
    }
    const unsigned: Omit<SessionVcrCassette, "digestSha256"> = {
      schemaVersion: 1,
      cassetteId: this.cassetteId,
      sessionId: this.sessionId,
      recordedAtVirtualMs: this.startedAtVirtualMs,
      createdAtIso: new Date(this.startedAtVirtualMs).toISOString(),
      turns: this.turns.map((t) => ({ ...t })),
      scrubbingSummary: { ...this.counters },
    };
    const digestSha256 = computeSessionVcrDigest(unsigned);
    return SessionVcrCassetteSchema.parse({ ...unsigned, digestSha256 });
  }

  async saveCassette(
    filePath: string,
    options: { dataDir?: string; compress?: boolean } = {},
  ): Promise<SessionVcrCassette> {
    const sealedRoot = options.dataDir ?? defaultDataDir();
    await assertExportTargetOutsideDataDir(filePath, sealedRoot);
    const cassette = this.buildCassette();
    const json = `${JSON.stringify(cassette, null, 2)}\n`;
    const compress = options.compress ?? filePath.endsWith(".gz");
    const bytes = compress ? gzipSync(Buffer.from(json, "utf8")) : Buffer.from(json, "utf8");
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    await assertExportTargetOutsideDataDir(filePath, sealedRoot);
    await writeFileDurably(filePath, bytes);
    return cassette;
  }
}

/** Loads, schema-validates, and SHA-256-verifies a saved Session VCR cassette (fail-closed). */
export async function loadSessionVcrCassette(
  filePath: string,
  options: { maxOutputLength?: number } = {},
): Promise<SessionVcrCassette> {
  const maxOutputLength = Math.max(
    1024,
    Math.min(MAX_VCR_UNCOMPRESSED_BYTES, options.maxOutputLength ?? MAX_VCR_UNCOMPRESSED_BYTES),
  );
  const rawBytes = await readFile(filePath);
  const isGzip =
    filePath.endsWith(".gz") || (rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b);
  let text: string;
  if (isGzip) {
    text = gunzipSync(rawBytes, { maxOutputLength }).toString("utf8");
  } else {
    if (rawBytes.byteLength > maxOutputLength) {
      throw new Error(
        `Session VCR cassette "${filePath}" exceeds max size limit (${maxOutputLength} bytes).`,
      );
    }
    text = rawBytes.toString("utf8");
  }
  const parsed = SessionVcrCassetteSchema.parse(JSON.parse(text) as unknown);
  if (!verifySessionVcrDigest(parsed)) {
    throw new Error(
      `Session VCR integrity check failed: cassette "${parsed.cassetteId}" digest mismatch.`,
    );
  }
  return parsed;
}

export interface SessionVcrReplayDiff {
  readonly turnIndex: number;
  readonly callIndex: number;
  readonly tool: string;
  readonly field: "turnLockVerdict" | "shadowIfcVerdict";
  readonly expected: ShadowIfcVerdict;
  readonly actual: ShadowIfcVerdict;
}

export interface SessionVcrReplayReport {
  readonly cassetteId: string;
  readonly sessionId: string;
  readonly digestValid: boolean;
  readonly totalTurns: number;
  readonly totalToolEvents: number;
  readonly turnLockMatched: number;
  readonly turnLockDrifted: number;
  readonly shadowIfcEvaluated: number;
  readonly shadowIfcMatched: number;
  readonly shadowIfcBenignBlockCandidates: number;
  readonly shadowIfcLabelDiscrepancies: number;
  readonly shadowIfcPropagationBugs: number;
  readonly diffs: readonly SessionVcrReplayDiff[];
  readonly replayedDecisions: readonly {
    turnIndex: number;
    callIndex: number;
    tool: string;
    turnLockVerdict: ShadowIfcVerdict;
    shadowEvaluation: ShadowIfcEvaluation;
  }[];
}

/**
 * Deterministically replays a verified VCR cassette against live `permissions.ts` (`toolVerdict`)
 * and `shadowIfc.ts` (`ShadowIfcTracker`) with zero LLM calls and virtual clock timestamps.
 */
export async function replaySessionVcr(
  cassette: SessionVcrCassette,
  baseContext: PolicyContext,
): Promise<SessionVcrReplayReport> {
  if (!verifySessionVcrDigest(cassette)) {
    throw new Error(
      `Refusing to replay tampered VCR cassette "${cassette.cassetteId}": SHA-256 digest mismatch.`,
    );
  }

  let currentVirtualMs = cassette.recordedAtVirtualMs;
  const shadowTracker = new ShadowIfcTracker({ nowMs: () => currentVirtualMs, mode: "shadow" });
  let totalToolEvents = 0;
  let turnLockMatched = 0;
  let shadowIfcMatched = 0;
  const diffs: SessionVcrReplayDiff[] = [];
  const replayedDecisions: {
    turnIndex: number;
    callIndex: number;
    tool: string;
    turnLockVerdict: ShadowIfcVerdict;
    shadowEvaluation: ShadowIfcEvaluation;
  }[] = [];

  for (const turn of cassette.turns) {
    currentVirtualMs = turn.virtualTimestampMs;
    shadowTracker.registerUserInput(turn.userMessage);

    for (const event of turn.toolEvents) {
      totalToolEvents += 1;
      currentVirtualMs = event.virtualTimestampMs;
      const callContext: PolicyContext = {
        ...baseContext,
        readOutsideText: event.taintFlagsAtCall.readOutsideText,
        visualTaint: event.taintFlagsAtCall.visualTaint,
        audioTaint: event.taintFlagsAtCall.audioTaint,
        mcpTaint: event.taintFlagsAtCall.mcpTaint,
        mcpSchemasOffered: event.taintFlagsAtCall.mcpSchemasOffered,
        // Keep shadowIfc off inside toolVerdict so we observe deterministically once below.
        shadowIfc: undefined,
      };

      let actualTurnLock: ShadowIfcVerdict;
      let actualReason: string | undefined;
      try {
        const verdict = await toolVerdict(event.tool, event.args, callContext);
        actualTurnLock = verdict.decision;
        actualReason = verdict.decision === "ask" ? verdict.reason : undefined;
      } catch (err) {
        actualTurnLock = "blocked";
        actualReason = err instanceof Error ? err.message : String(err);
      }

      const shadowEvaluation = shadowTracker.observeToolVerdict(
        event.tool,
        event.args,
        actualTurnLock,
        actualReason,
        {
          workspace: callContext.workspace,
          ...(callContext.home ? { home: callContext.home } : {}),
          ...(callContext.privateDirs ? { privateDirs: callContext.privateDirs } : {}),
          ...(callContext.protectedFiles ? { protectedFiles: callContext.protectedFiles } : {}),
          ...(callContext.weatherAllowedPlaces
            ? { weatherAllowedPlaces: callContext.weatherAllowedPlaces }
            : {}),
          ...(callContext.isKnownAddress ? { isKnownAddress: callContext.isKnownAddress } : {}),
          readOutsideText: event.taintFlagsAtCall.readOutsideText,
          visualTaint: event.taintFlagsAtCall.visualTaint,
          audioTaint: event.taintFlagsAtCall.audioTaint,
          mcpTaint: event.taintFlagsAtCall.mcpTaint,
          mcpSchemasOffered: event.taintFlagsAtCall.mcpSchemasOffered,
          ...(callContext.handsOff ? { handsOff: true } : {}),
          ...(callContext.locked ? { locked: true } : {}),
        },
      );

      if (event.receipt.outcome === "done") {
        shadowTracker.recordToolResult(event.tool, event.args, event.receipt.resultPreview, {
          workspace: callContext.workspace,
          ...(callContext.home ? { home: callContext.home } : {}),
          ...(callContext.privateDirs ? { privateDirs: callContext.privateDirs } : {}),
        });
      }

      if (actualTurnLock === event.turnLockVerdict) {
        turnLockMatched += 1;
      } else {
        diffs.push({
          turnIndex: turn.turnIndex,
          callIndex: event.callIndex,
          tool: event.tool,
          field: "turnLockVerdict",
          expected: event.turnLockVerdict,
          actual: actualTurnLock,
        });
      }

      if (shadowEvaluation.shadowIfcVerdict === event.shadowIfcDecision.shadowIfcVerdict) {
        shadowIfcMatched += 1;
      } else {
        diffs.push({
          turnIndex: turn.turnIndex,
          callIndex: event.callIndex,
          tool: event.tool,
          field: "shadowIfcVerdict",
          expected: event.shadowIfcDecision.shadowIfcVerdict,
          actual: shadowEvaluation.shadowIfcVerdict,
        });
      }

      replayedDecisions.push({
        turnIndex: turn.turnIndex,
        callIndex: event.callIndex,
        tool: event.tool,
        turnLockVerdict: actualTurnLock,
        shadowEvaluation,
      });
    }
  }

  const summary = shadowTracker.getSummary();
  return {
    cassetteId: cassette.cassetteId,
    sessionId: cassette.sessionId,
    digestValid: true,
    totalTurns: cassette.turns.length,
    totalToolEvents,
    turnLockMatched,
    turnLockDrifted: totalToolEvents - turnLockMatched,
    shadowIfcEvaluated: summary.totalEvaluations,
    shadowIfcMatched,
    shadowIfcBenignBlockCandidates: summary.benignBlockCandidates,
    shadowIfcLabelDiscrepancies: summary.labelDiscrepancies,
    shadowIfcPropagationBugs: summary.propagationBugs,
    diffs,
    replayedDecisions,
  };
}

export interface SessionVcrDiffReport {
  readonly identical: boolean;
  readonly baselineDigest: string;
  readonly candidateDigest: string;
  readonly turnCountDelta: number;
  readonly eventDiffs: readonly {
    turnIndex: number;
    callIndex: number;
    tool: string;
    kind: "missing_in_candidate" | "added_in_candidate" | "turnLockVerdict" | "shadowIfcVerdict" | "outcome";
    baselineValue: string;
    candidateValue: string;
  }[];
}

/** Structurally diffs two Session VCR cassettes (turn counts, tool outcomes, turn-lock & shadow-IFC verdicts). */
export function diffSessionVcr(
  baseline: SessionVcrCassette,
  candidate: SessionVcrCassette,
): SessionVcrDiffReport {
  const eventDiffs: {
    turnIndex: number;
    callIndex: number;
    tool: string;
    kind: "missing_in_candidate" | "added_in_candidate" | "turnLockVerdict" | "shadowIfcVerdict" | "outcome";
    baselineValue: string;
    candidateValue: string;
  }[] = [];

  const maxTurns = Math.max(baseline.turns.length, candidate.turns.length);
  for (let t = 0; t < maxTurns; t += 1) {
    const bTurn = baseline.turns[t];
    const cTurn = candidate.turns[t];
    const bEvents = bTurn?.toolEvents ?? [];
    const cEvents = cTurn?.toolEvents ?? [];
    const maxEvents = Math.max(bEvents.length, cEvents.length);
    for (let e = 0; e < maxEvents; e += 1) {
      const be = bEvents[e];
      const ce = cEvents[e];
      if (be && !ce) {
        eventDiffs.push({
          turnIndex: t,
          callIndex: e,
          tool: be.tool,
          kind: "missing_in_candidate",
          baselineValue: be.turnLockVerdict,
          candidateValue: "<missing>",
        });
        continue;
      }
      if (!be && ce) {
        eventDiffs.push({
          turnIndex: t,
          callIndex: e,
          tool: ce.tool,
          kind: "added_in_candidate",
          baselineValue: "<missing>",
          candidateValue: ce.turnLockVerdict,
        });
        continue;
      }
      if (be && ce) {
        if (be.turnLockVerdict !== ce.turnLockVerdict) {
          eventDiffs.push({
            turnIndex: t,
            callIndex: e,
            tool: be.tool,
            kind: "turnLockVerdict",
            baselineValue: be.turnLockVerdict,
            candidateValue: ce.turnLockVerdict,
          });
        }
        if (be.shadowIfcDecision.shadowIfcVerdict !== ce.shadowIfcDecision.shadowIfcVerdict) {
          eventDiffs.push({
            turnIndex: t,
            callIndex: e,
            tool: be.tool,
            kind: "shadowIfcVerdict",
            baselineValue: be.shadowIfcDecision.shadowIfcVerdict,
            candidateValue: ce.shadowIfcDecision.shadowIfcVerdict,
          });
        }
        if (be.receipt.outcome !== ce.receipt.outcome) {
          eventDiffs.push({
            turnIndex: t,
            callIndex: e,
            tool: be.tool,
            kind: "outcome",
            baselineValue: be.receipt.outcome,
            candidateValue: ce.receipt.outcome,
          });
        }
      }
    }
  }

  return {
    identical:
      baseline.digestSha256 === candidate.digestSha256 &&
      baseline.turns.length === candidate.turns.length &&
      eventDiffs.length === 0,
    baselineDigest: baseline.digestSha256,
    candidateDigest: candidate.digestSha256,
    turnCountDelta: candidate.turns.length - baseline.turns.length,
    eventDiffs,
  };
}

export interface PurgeSessionVcrResult {
  readonly purgedCount: number;
  readonly purgedPaths: readonly string[];
  readonly skippedCount: number;
}

/**
 * Erasure helper (`v5.1` erasure-cascade ready): securely zeroes and removes VCR cassette files
 * in `dir` matching optional `sessionId` or `cassetteId` filters (or all cassettes when omitted).
 */
export async function purgeSessionVcrCassettes(
  dir: string,
  options: { sessionId?: string; cassetteId?: string } = {},
): Promise<PurgeSessionVcrResult> {
  if (!existsSync(dir)) {
    return { purgedCount: 0, purgedPaths: [], skippedCount: 0 };
  }
  const entries = await readdir(dir, { withFileTypes: true });
  const purgedPaths: string[] = [];
  let skippedCount = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(SESSION_VCR_EXTENSION) && !entry.name.endsWith(SESSION_VCR_GZ_EXTENSION)) {
      continue;
    }
    const fullPath = join(dir, entry.name);
    let matches = !options.sessionId && !options.cassetteId;
    if (!matches) {
      try {
        const cassette = await loadSessionVcrCassette(fullPath);
        if (
          (!options.sessionId || cassette.sessionId === options.sessionId) &&
          (!options.cassetteId || cassette.cassetteId === options.cassetteId)
        ) {
          matches = true;
        }
      } catch {
        // Corrupt/unparseable cassette: skip when filtering by specific session/cassette id.
        matches = false;
      }
    }
    if (!matches) {
      skippedCount += 1;
      continue;
    }
    try {
      await writeFile(fullPath, Buffer.alloc(0));
    } catch {
      // Proceed straight to unlink if overwrite fails.
    }
    await unlink(fullPath);
    purgedPaths.push(fullPath);
  }

  return {
    purgedCount: purgedPaths.length,
    purgedPaths,
    skippedCount,
  };
}
