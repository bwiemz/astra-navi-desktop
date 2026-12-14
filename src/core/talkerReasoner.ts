import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  enforceOutcomeSpeechHonesty,
  OutcomeLedger,
  type OutcomeSpeechHonestyResult,
  type ToolOutcomeRecord,
} from "./characterState.ts";
import {
  evaluateAudioTaintAction,
  evaluateOmniTalkerAudioTokenPolicy,
  REJECTED_OMNI_AUDIO_MODELS,
  type AudioTaintContext,
} from "./omniAudioInput.ts";
import type { VramBudgetTierId } from "./resourceGovernor.ts";
import {
  ToolSequenceGuard,
  type ToolSequenceClassifyOptions,
  type ToolSequenceEvaluation,
} from "./riskRules/sequenceGuard.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * `H2.3a` Talker–Reasoner Delegation-Token Split (Strictly Opt-In for `24–32 GB` / LAN / Enterprise).
 *
 * Architecture & security invariants:
 * - Strictly **opt-in** (`userOptIn: true` required) and **refused** on consumer GPUs `<= 16 GB`.
 * - Preserves `VO-8a` / `VO-8b` bans verbatim: refuses non-commercial models (`Qwen2.5-Omni-3B`,
 *   `Gemma 3n`, `MiniCPM-o`) and pure S2S monoliths (`Moshi`, `PersonaPlex`), AND structurally
 *   forbids raw Talker audio-token mode on all `<= 32 GB` consumer tiers (where System-1 runs as a
 *   text-verifiable conversational front-end paired with decoupled TTS).
 * - **System-1 Talker** handles sub-300 ms conversational backchannels and instant barge-in with
 *   ZERO direct tool execution capability and ZERO permission/grant authority.
 * - **System-2 Reasoner** owns ALL tool execution, OWASP MCP10 `ToolSequenceGuard` screening,
 *   *WhisperInject* `AudioTaintContext` enforcement, and the authoritative `OutcomeLedger`.
 * - Every cross-tier handoff requires a short-lived, single-use, HMAC-SHA256-authenticated
 *   `DelegationToken` bound to `(turnId, sessionId, toolName, canonicalInputSha256, audioTaint)`.
 *   Replayed, tampered, expired, or forged tokens fail closed!
 * - System-1 spoken replies are verified against System-2's `OutcomeLedger` via
 *   `enforceOutcomeSpeechHonesty` AND unverified-claim checks so System-1 can NEVER claim a
 *   delegated tool/send/deploy succeeded without a matching `OutcomeLedger` receipt.
 */

export const TALKER_REASONER_MIN_LOCAL_VRAM_GB = 24;
export const TALKER_REASONER_DEFAULT_TOKEN_TTL_MS = 15_000;
const MAX_CONSUMED_TOKEN_IDS = 1_024;

export type TalkerReasonerDeploymentTier =
  | "local-24-32gb-text-split"
  | "lan-pinned-mtls-split"
  | "enterprise-48gb-plus-split";

export interface TalkerReasonerEligibilityOptions {
  /** Explicit user opt-in (off by default). */
  userOptIn: boolean;
  /** GPU VRAM in GiB (`< 24 GB` local is refused). */
  totalVramGb: number;
  /** Optional VRAM tier label. */
  vramTier?: VramBudgetTierId;
  /** Transport mode (`"local"`, `"byo-pinned-mtls-lan"`, or `"cloud"` — cloud is refused). */
  transport?: "local" | "byo-pinned-mtls-lan" | "cloud";
  /** Required true when `transport === "byo-pinned-mtls-lan"`. */
  pinnedMtlsVerified?: boolean;
  /** System-1 Talker model identifier (checked against banned non-commercial / S2S lists). */
  talkerModelId?: string;
  /** System-2 Reasoner model identifier (checked against banned non-commercial / S2S lists). */
  reasonerModelId?: string;
  /** Requests raw Talker audio-token mode (BANNED on all `<= 32 GB` consumer tiers!). */
  requestTalkerAudioTokens?: boolean;
  /** True when Hands-Off privacy lock is active. */
  handsOff?: boolean;
}

export type TalkerReasonerEligibilityCode =
  | "approved-local-text-split"
  | "approved-lan-pinned-split"
  | "approved-enterprise-split"
  | "opt-in-required"
  | "hands-off-active"
  | "cloud-transport-forbidden"
  | "lan-mtls-required"
  | "insufficient-vram"
  | "rejected-banned-model"
  | "talker-audio-tokens-banned";

export interface TalkerReasonerEligibility {
  allowed: boolean;
  code: TalkerReasonerEligibilityCode;
  deploymentTier: TalkerReasonerDeploymentTier | null;
  talkerAudioTokensAllowed: boolean;
  system1ToolAccessAllowed: false;
  reason: string;
}

function findBannedModel(modelId: string | undefined): { id: string; reason: string } | null {
  const normalized = (modelId ?? "").trim();
  if (!normalized) return null;
  for (const entry of REJECTED_OMNI_AUDIO_MODELS) {
    if (entry.patterns.some((re) => re.test(normalized))) {
      return { id: entry.id, reason: entry.reason };
    }
  }
  return null;
}

/**
 * Evaluates whether the opt-in Talker–Reasoner Delegation-Token Split is permitted.
 * Strictly refuses default-off, `<= 16 GB` local tiers, unverified LAN, cloud routes, banned
 * non-commercial / S2S monolith models, and consumer `<= 32 GB` Talker audio-token mode.
 */
export function evaluateTalkerReasonerEligibility(
  options: TalkerReasonerEligibilityOptions,
): TalkerReasonerEligibility {
  if (options.handsOff === true) {
    return {
      allowed: false,
      code: "hands-off-active",
      deploymentTier: null,
      talkerAudioTokensAllowed: false,
      system1ToolAccessAllowed: false,
      reason: "Talker–Reasoner split is disabled while Hands-Off is active.",
    };
  }

  if (options.userOptIn !== true) {
    return {
      allowed: false,
      code: "opt-in-required",
      deploymentTier: null,
      talkerAudioTokensAllowed: false,
      system1ToolAccessAllowed: false,
      reason:
        "Talker–Reasoner Delegation-Token Split is strictly opt-in (off by default; for 24–32 GB / LAN / Enterprise).",
    };
  }

  const bannedTalker = findBannedModel(options.talkerModelId);
  if (bannedTalker) {
    return {
      allowed: false,
      code: "rejected-banned-model",
      deploymentTier: null,
      talkerAudioTokensAllowed: false,
      system1ToolAccessAllowed: false,
      reason: bannedTalker.reason,
    };
  }

  const bannedReasoner = findBannedModel(options.reasonerModelId);
  if (bannedReasoner) {
    return {
      allowed: false,
      code: "rejected-banned-model",
      deploymentTier: null,
      talkerAudioTokensAllowed: false,
      system1ToolAccessAllowed: false,
      reason: bannedReasoner.reason,
    };
  }

  const transport = options.transport ?? "local";
  if (transport === "cloud") {
    return {
      allowed: false,
      code: "cloud-transport-forbidden",
      deploymentTier: null,
      talkerAudioTokensAllowed: false,
      system1ToolAccessAllowed: false,
      reason:
        "Talker–Reasoner Delegation-Token Split is restricted to local 24–32 GB workstations or pinned-mTLS private LAN / Enterprise hosts.",
    };
  }

  const vramGb =
    typeof options.totalVramGb === "number" && Number.isFinite(options.totalVramGb)
      ? options.totalVramGb
      : 0;

  if (options.requestTalkerAudioTokens === true) {
    const audioTokenPolicy = evaluateOmniTalkerAudioTokenPolicy({
      totalVramGb: vramGb,
      vramTier: options.vramTier,
      transport,
      pinnedMtlsVerified: options.pinnedMtlsVerified,
    });
    if (!audioTokenPolicy.allowed) {
      return {
        allowed: false,
        code: "talker-audio-tokens-banned",
        deploymentTier: null,
        talkerAudioTokensAllowed: false,
        system1ToolAccessAllowed: false,
        reason: audioTokenPolicy.reason,
      };
    }
    return {
      allowed: true,
      code: "approved-enterprise-split",
      deploymentTier: "enterprise-48gb-plus-split",
      talkerAudioTokensAllowed: true,
      system1ToolAccessAllowed: false,
      reason: `Approved Enterprise pinned-mTLS Talker–Reasoner split (${vramGb.toFixed(1)} GB VRAM; System-2 still enforces ToolSequenceGuard & OutcomeLedger).`,
    };
  }

  if (transport === "byo-pinned-mtls-lan") {
    if (options.pinnedMtlsVerified !== true) {
      return {
        allowed: false,
        code: "lan-mtls-required",
        deploymentTier: null,
        talkerAudioTokensAllowed: false,
        system1ToolAccessAllowed: false,
        reason: "LAN Talker–Reasoner split requires verified pinned-mTLS transport.",
      };
    }
    const isEnterprise = vramGb >= 48 || options.vramTier === "enterprise";
    return {
      allowed: true,
      code: isEnterprise ? "approved-enterprise-split" : "approved-lan-pinned-split",
      deploymentTier: isEnterprise ? "enterprise-48gb-plus-split" : "lan-pinned-mtls-split",
      talkerAudioTokensAllowed: false,
      system1ToolAccessAllowed: false,
      reason: `Approved pinned-mTLS LAN Talker–Reasoner text-verifiable delegation split (${vramGb.toFixed(1)} GB VRAM).`,
    };
  }

  // Local workstation tier: strictly requires >= 24 GB VRAM (24–32 GB+ tier)
  if (vramGb < TALKER_REASONER_MIN_LOCAL_VRAM_GB) {
    return {
      allowed: false,
      code: "insufficient-vram",
      deploymentTier: null,
      talkerAudioTokensAllowed: false,
      system1ToolAccessAllowed: false,
      reason: `Local Talker–Reasoner split requires >= ${TALKER_REASONER_MIN_LOCAL_VRAM_GB} GB VRAM (detected ${vramGb.toFixed(1)} GB; <= 16 GB tiers stay on unified streaming voice cascade).`,
    };
  }

  return {
    allowed: true,
    code: "approved-local-text-split",
    deploymentTier: "local-24-32gb-text-split",
    talkerAudioTokensAllowed: false,
    system1ToolAccessAllowed: false,
    reason: `Approved local text-verifiable Talker–Reasoner split (${vramGb.toFixed(1)} GB VRAM; System-1 has zero tool access, System-2 owns ToolSequenceGuard & OutcomeLedger).`,
  };
}

// --- Cryptographically Bound Single-Use Delegation Tokens -----------------

function canonicalizeValue(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeValue(record[k])}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

export function hashDelegatedToolInput(input: unknown): string {
  return createHash("sha256").update(canonicalizeValue(input)).digest("hex");
}

export interface DelegationToken {
  readonly version: 1;
  readonly tokenId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly requestedTool: string;
  readonly inputDigestSha256: string;
  readonly audioTaint: boolean;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly macHex: string;
}

export interface DelegationTokenVerification {
  valid: boolean;
  code:
    | "ok"
    | "malformed"
    | "invalid-signature"
    | "expired"
    | "replayed"
    | "turn-revoked"
    | "tool-mismatch"
    | "input-digest-mismatch"
    | "taint-downgrade";
  reason: string;
}

/**
 * RAM-only HMAC-SHA256 delegation token authority owned strictly by System-2.
 * Keys never leave process memory and never touch disk.
 */
export class DelegationTokenAuthority {
  private readonly secret: Buffer;
  private readonly ttlMs: number;
  private readonly nowMs: () => number;
  private readonly consumed = new Set<string>();
  private readonly revokedTurns = new Set<string>();

  constructor(options: { ttlMs?: number; nowMs?: () => number; secretBytes?: Buffer } = {}) {
    this.secret =
      options.secretBytes && options.secretBytes.byteLength >= 32
        ? Buffer.from(options.secretBytes)
        : randomBytes(32);
    this.ttlMs = Math.max(
      500,
      Math.min(60_000, Math.trunc(options.ttlMs ?? TALKER_REASONER_DEFAULT_TOKEN_TTL_MS)),
    );
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Issues a single-use HMAC-bound delegation token for one exact `(tool, input)` invocation. */
  issue(params: {
    turnId: string;
    sessionId: string;
    requestedTool: string;
    input: unknown;
    audioTaint: boolean;
    ttlMs?: number;
  }): DelegationToken {
    const issuedAtMs = this.nowMs();
    const effectiveTtl = Math.max(500, Math.min(60_000, Math.trunc(params.ttlMs ?? this.ttlMs)));
    const expiresAtMs = issuedAtMs + effectiveTtl;
    const tokenId = randomBytes(16).toString("hex");
    const inputDigestSha256 = hashDelegatedToolInput(params.input);
    const macHex = this.computeMac({
      tokenId,
      turnId: params.turnId,
      sessionId: params.sessionId,
      requestedTool: params.requestedTool,
      inputDigestSha256,
      audioTaint: params.audioTaint,
      issuedAtMs,
      expiresAtMs,
    });
    return Object.freeze({
      version: 1 as const,
      tokenId,
      turnId: params.turnId,
      sessionId: params.sessionId,
      requestedTool: params.requestedTool,
      inputDigestSha256,
      audioTaint: params.audioTaint,
      issuedAtMs,
      expiresAtMs,
      macHex,
    });
  }

  /** Revokes all outstanding tokens for a turn (called synchronously on barge-in or Hands-Off). */
  revokeTurn(turnId: string): void {
    this.revokedTurns.add(turnId);
    while (this.revokedTurns.size > MAX_CONSUMED_TOKEN_IDS) {
      const oldest = this.revokedTurns.values().next().value;
      if (!oldest) break;
      this.revokedTurns.delete(oldest);
    }
  }

  /** Verifies HMAC, expiry, single-use replay, turn revocation, tool name, input digest, and taint monotonicity. */
  verifyAndConsume(
    token: DelegationToken,
    expected: {
      turnId: string;
      sessionId: string;
      toolName: string;
      input: unknown;
      audioTaint: boolean;
    },
  ): DelegationTokenVerification {
    if (
      !token ||
      typeof token !== "object" ||
      token.version !== 1 ||
      typeof token.tokenId !== "string" ||
      typeof token.turnId !== "string" ||
      typeof token.sessionId !== "string" ||
      typeof token.requestedTool !== "string" ||
      typeof token.inputDigestSha256 !== "string" ||
      typeof token.macHex !== "string" ||
      !/^[0-9a-f]{64}$/i.test(token.macHex)
    ) {
      return { valid: false, code: "malformed", reason: "Malformed delegation token." };
    }

    const expectedMac = this.computeMac(token);
    const macA = Buffer.from(token.macHex.toLowerCase(), "hex");
    const macB = Buffer.from(expectedMac, "hex");
    if (macA.length !== macB.length || !timingSafeEqual(macA, macB)) {
      return {
        valid: false,
        code: "invalid-signature",
        reason: "Delegation token HMAC verification failed (forged or tampered token).",
      };
    }

    if (this.revokedTurns.has(token.turnId) || this.revokedTurns.has(expected.turnId)) {
      return {
        valid: false,
        code: "turn-revoked",
        reason: "Delegation token was revoked by barge-in or privacy kill-switch.",
      };
    }

    if (this.consumed.has(token.tokenId)) {
      return {
        valid: false,
        code: "replayed",
        reason: "Delegation token has already been consumed (replay blocked).",
      };
    }

    const now = this.nowMs();
    if (now > token.expiresAtMs || token.issuedAtMs > now + 5_000) {
      return {
        valid: false,
        code: "expired",
        reason: "Delegation token expired before System-2 execution.",
      };
    }

    if (
      token.turnId !== expected.turnId ||
      token.sessionId !== expected.sessionId ||
      token.requestedTool !== expected.toolName
    ) {
      return {
        valid: false,
        code: "tool-mismatch",
        reason: `Delegation token bound to "${token.requestedTool}" cannot authorize "${expected.toolName}".`,
      };
    }

    const actualDigest = hashDelegatedToolInput(expected.input);
    if (actualDigest !== token.inputDigestSha256) {
      return {
        valid: false,
        code: "input-digest-mismatch",
        reason: "Delegation token input digest mismatch (arguments modified after issue).",
      };
    }

    // Audio taint is strictly monotonic: an audio-tainted turn cannot downgrade to untainted!
    if (expected.audioTaint && !token.audioTaint) {
      return {
        valid: false,
        code: "taint-downgrade",
        reason: "Delegation token attempted to clear active WhisperInject audioTaint.",
      };
    }

    this.consumed.add(token.tokenId);
    while (this.consumed.size > MAX_CONSUMED_TOKEN_IDS) {
      const oldest = this.consumed.values().next().value;
      if (!oldest) break;
      this.consumed.delete(oldest);
    }

    return { valid: true, code: "ok", reason: "Delegation token verified and consumed." };
  }

  /** Zeroes ephemeral HMAC key material on shutdown. */
  dispose(): void {
    this.secret.fill(0);
    this.consumed.clear();
    this.revokedTurns.clear();
  }

  private computeMac(
    fields: Pick<
      DelegationToken,
      | "tokenId"
      | "turnId"
      | "sessionId"
      | "requestedTool"
      | "inputDigestSha256"
      | "audioTaint"
      | "issuedAtMs"
      | "expiresAtMs"
    >,
  ): string {
    const payload = [
      "astra-delegation-v1",
      fields.tokenId,
      fields.turnId,
      fields.sessionId,
      fields.requestedTool,
      fields.inputDigestSha256,
      fields.audioTaint ? "1" : "0",
      String(fields.issuedAtMs),
      String(fields.expiresAtMs),
    ].join("|");
    return createHmac("sha256", this.secret).update(payload).digest("hex");
  }
}

// --- System-1 Talker Channel (Zero Tool Authority) & System-2 Orchestrator ---

/**
 * Strict local read-only tool allowlist permitted under active WhisperInject `audioTaint`.
 * Every tool outside this allowlist (including shell/command, file write/delete, MCP, HTTP/cloud,
 * messaging, LAN handoff, and grant/policy tools) is unconditionally treated as restricted under
 * `audioTaint` regardless of caller-supplied `isPrivileged` hints!
 */
export const AUDIO_TAINT_SAFE_LOCAL_READ_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "list_dir",
  "search_files",
  "memory_search",
  "memory_get",
  "episodic_search",
  "calendar_read",
  "build_status_read",
  "git_status_read",
  "active_window_context",
  "ship_status",
  "get_status",
]);

const GRANT_TOOL_RE = /(?:grant|permission|capability|elevat|policy|approve|unlock|trust|auth)/i;
const LAN_HANDOFF_TOOL_RE = /(?:handoff|lan|station|peer|ssh|remote|relay|mesh|tailscale|bridge)/i;
const CLOUD_EGRESS_TOOL_RE =
  /(?:^mcp:|http|fetch|curl|wget|web|cloud|email|mail|slack|discord|telegram|webhook|post_message|send_message|upload|publish|push)/i;

/**
 * Fail-closed classifier mapping ANY tool invoked under active WhisperInject `audioTaint`
 * to its mandatory restricted action class. Never trusts caller-supplied `isPrivileged: false`.
 */
export function classifyAudioTaintRestrictedAction(
  toolName: string,
  explicitAction?: "cloud-egress" | "lan-owner-handoff" | "grant-escalation" | "privileged-tool",
): "cloud-egress" | "lan-owner-handoff" | "grant-escalation" | "privileged-tool" | null {
  if (explicitAction) return explicitAction;
  const clean = toolName.trim().toLowerCase();
  if (!clean) return "privileged-tool";
  if (GRANT_TOOL_RE.test(clean)) return "grant-escalation";
  if (LAN_HANDOFF_TOOL_RE.test(clean)) return "lan-owner-handoff";
  if (CLOUD_EGRESS_TOOL_RE.test(clean)) return "cloud-egress";
  if (AUDIO_TAINT_SAFE_LOCAL_READ_TOOLS.has(clean)) return null;
  return "privileged-tool";
}

const NEGATED_OR_CONDITIONAL_CLAIM_RE =
  /\b(?:haven['’]t|hasn['’]t|didn['’]t|did\s+not|have\s+not|has\s+not|not\s+yet|never|without|before|want\s+me\s+to|should\s+i|shall\s+i|would\s+you\s+like\s+me\s+to|can\s+i|ready\s+to)\b|\?\s*$/i;

const ACTION_CLAIM_VERBS = String.raw`(?:sent|emailed|messaged|texted|deployed|published|posted|deleted|removed|wiped|merged|submitted|executed|ran|saved|wrote|written|updated|created|modified|pushed|committed|restarted|killed|finished\s+running)`;
const COMPANION_SUBJECT = String.raw`(?:i(?:'ve|'m|\s+have)?|astra(?:\s+navi)?(?:\s+has)?|ai-?chan(?:\s+has)?|she(?:'s|\s+has)?)`;
const ADVERB_CHAIN = String.raw`(?:(?:just|already|now|successfully|officially|gone\s+ahead\s+and)\s+)*`;

const UNVERIFIED_ACTION_CLAIM_RE = new RegExp(
  [
    // First-person or third-person companion subject + action verb ("I sent...", "Astra sent...", "AI-chan deleted...")
    String.raw`\b${COMPANION_SUBJECT}\s+${ADVERB_CHAIN}${ACTION_CLAIM_VERBS}\b`,
    // Passive / object-subject ("the PR is merged", "it's been deployed", "the file was deleted")
    String.raw`\b(?:it(?:'s|\s+is|\s+was|\s+has\s+been)|(?:the|your|that|this)\s+[a-z0-9_.-]+(?:\s+[a-z0-9_.-]+)?\s+(?:is|was|has\s+been|are|were)(?:\s+now|\s+already)?)\s+${ACTION_CLAIM_VERBS}\b`,
    // Bare / subject-agnostic completion lead-ins ("Done — saved...", "All sent", "Sent the email", "Deleted the file")
    String.raw`(?:^|[.!?;\n]\s*)(?:(?:done|all\s+set|all\s+done|finished|completed)\s*[-—:,]\s*)?${ADVERB_CHAIN}(?:all\s+sent|${ACTION_CLAIM_VERBS})\b`,
  ].join("|"),
  "i",
);

/** Returns true when `text` makes an affirmative (non-negated, non-question) action-completion claim. */
export function containsAffirmativeActionClaim(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  const clauses = clean.split(/(?<=[.!?\n;])\s+|\s+—\s+/);
  for (const clause of clauses) {
    const c = clause.trim();
    if (!c) continue;
    if (NEGATED_OR_CONDITIONAL_CLAIM_RE.test(c)) continue;
    if (UNVERIFIED_ACTION_CLAIM_RE.test(c)) return true;
  }
  return !NEGATED_OR_CONDITIONAL_CLAIM_RE.test(clean) && UNVERIFIED_ACTION_CLAIM_RE.test(clean);
}

export interface System1BackchannelResult {
  turnId: string;
  text: string;
  latencyMs: number;
  sanitized: boolean;
}

/**
 * System-1 Talker Channel: emits sub-300 ms non-committal conversational backchannels and handles
 * instant barge-in. Structurally carries ZERO tool executor references and strips any premature
 * action-completion claim (first-person, third-person, or subject-agnostic) before vocalization.
 */
export class System1TalkerChannel {
  private activeTurnId: string | null = null;
  private readonly nowMs: () => number;

  constructor(options: { nowMs?: () => number } = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  emitBackchannel(
    turnId: string,
    candidateText?: string,
  ): System1BackchannelResult {
    const t0 = this.nowMs();
    this.activeTurnId = turnId;
    const raw = withoutSecrets(candidateText ?? "On it — checking that for you now.").trim();
    const sanitized = containsAffirmativeActionClaim(raw);
    const text = sanitized
      ? "On it — let me check and verify that first."
      : raw || "On it — checking that now.";
    return {
      turnId,
      text,
      latencyMs: Math.max(0, this.nowMs() - t0),
      sanitized,
    };
  }

  bargeIn(turnId?: string): boolean {
    if (!this.activeTurnId) return false;
    if (turnId && this.activeTurnId !== turnId) return false;
    this.activeTurnId = null;
    return true;
  }

  /** Clears `activeTurnId` on normal turn completion (distinct from barge-in interruption). */
  finishTurn(turnId?: string): boolean {
    if (!this.activeTurnId) return false;
    if (turnId && this.activeTurnId !== turnId) return false;
    this.activeTurnId = null;
    return true;
  }

  get activeTurn(): string | null {
    return this.activeTurnId;
  }
}

export interface System2ToolExecutionResult {
  ok: boolean;
  result: string | Record<string, unknown>;
  receipt?: string;
  target?: string;
  explicitKind?: ToolOutcomeRecord["kind"];
}

export type System2ToolExecutor = (params: {
  toolName: string;
  input: unknown;
  turnId: string;
  sessionId: string;
  audioTaint: AudioTaintContext | null;
  signal: AbortSignal;
}) => Promise<System2ToolExecutionResult> | System2ToolExecutionResult;

export interface DelegatedToolCallRequest {
  turnId: string;
  sessionId: string;
  token: DelegationToken;
  toolName: string;
  input: unknown;
  audioTaint?: AudioTaintContext | null;
  classifyOptions?: ToolSequenceClassifyOptions;
  /** Required true when `ToolSequenceGuard` flags a toxic cross-tool sequence requiring step-up. */
  stepUpApproved?: boolean;
  /** True when the tool is privileged/external (blocked under WhisperInject audioTaint unless reviewed). */
  isPrivileged?: boolean;
  /** Optional explicit taint action category checked against `evaluateAudioTaintAction`. */
  taintRestrictedAction?: "cloud-egress" | "lan-owner-handoff" | "grant-escalation" | "privileged-tool";
}

export interface DelegatedToolCallOutcome {
  executed: boolean;
  blockedBy:
    | "none"
    | "ineligible"
    | "hands-off"
    | "token"
    | "audio-taint"
    | "sequence-guard"
    | "aborted"
    | "executor-error";
  reason: string;
  sequenceEvaluation?: ToolSequenceEvaluation;
  outcomeRecord?: ToolOutcomeRecord;
  verifiedPrefillChunk?: string;
}

export interface TalkerReasonerOrchestratorOptions {
  eligibility: TalkerReasonerEligibilityOptions;
  sequenceGuard?: ToolSequenceGuard;
  tokenAuthority?: DelegationTokenAuthority;
  talker?: System1TalkerChannel;
  executor: System2ToolExecutor;
  onVerifiedPrefillChunk?: (chunk: { turnId: string; text: string; receipt?: string }) => void;
}

/**
 * Dual-tier Talker–Reasoner Orchestrator (`H2.3a`):
 * - System-1 (`talker`) handles low-latency backchannels & barge-in with ZERO direct tool access.
 * - System-2 (`orchestrator`) validates eligibility, Hands-Off, `WhisperInject` audio taint,
 *   single-use HMAC `DelegationToken`, and OWASP MCP10 `ToolSequenceGuard` BEFORE executing any
 *   tool, records the result in an authoritative `OutcomeLedger`, streams a verified prefill chunk
 *   to System-1, and verifies System-1's final spoken reply against `OutcomeLedger` receipts!
 */
const MAX_TURN_LEDGERS = 32;

export class TalkerReasonerOrchestrator {
  private eligibilityOptions: TalkerReasonerEligibilityOptions;
  readonly sequenceGuard: ToolSequenceGuard;
  readonly tokenAuthority: DelegationTokenAuthority;
  readonly talker: System1TalkerChannel;
  private readonly executor: System2ToolExecutor;
  private readonly onVerifiedPrefillChunk?: (chunk: {
    turnId: string;
    text: string;
    receipt?: string;
  }) => void;
  private readonly turnAborts = new Map<string, AbortController>();
  private readonly turnLedgers = new Map<string, OutcomeLedger>();
  private handsOff: boolean;
  private locked = false;
  private executedCount = 0;
  private blockedCount = 0;
  private bargeInCount = 0;

  constructor(options: TalkerReasonerOrchestratorOptions) {
    this.eligibilityOptions = { ...options.eligibility };
    this.handsOff = options.eligibility.handsOff === true;
    this.sequenceGuard = options.sequenceGuard ?? new ToolSequenceGuard({ blockCritical: true });
    this.tokenAuthority = options.tokenAuthority ?? new DelegationTokenAuthority();
    this.talker = options.talker ?? new System1TalkerChannel();
    this.executor = options.executor;
    this.onVerifiedPrefillChunk = options.onVerifiedPrefillChunk;
  }

  getEligibility(): TalkerReasonerEligibility {
    return evaluateTalkerReasonerEligibility({
      ...this.eligibilityOptions,
      handsOff: this.handsOff || this.locked,
    });
  }

  /** Updates live eligibility options, synchronously aborting active turns if disallowed. */
  updateEligibility(next: TalkerReasonerEligibilityOptions): TalkerReasonerEligibility {
    this.eligibilityOptions = { ...next };
    this.handsOff = next.handsOff === true;
    const evaluated = this.getEligibility();
    if (!evaluated.allowed) {
      for (const turnId of [...this.turnAborts.keys()]) {
        this.bargeIn(turnId);
      }
    }
    return evaluated;
  }

  /** Synchronously propagates Hands-Off, aborting all active turns and revoking tokens. */
  setHandsOff(off: boolean): void {
    this.handsOff = Boolean(off);
    if (this.handsOff) {
      for (const turnId of this.turnAborts.keys()) {
        this.bargeIn(turnId);
      }
    }
  }

  /** Synchronously propagates vault/screen lock, aborting active turns and revoking tokens. */
  setLocked(locked: boolean): void {
    this.locked = Boolean(locked);
    if (this.locked) {
      for (const turnId of this.turnAborts.keys()) {
        this.bargeIn(turnId);
      }
    }
  }

  /** Starts a turn, emitting a fast non-committal System-1 backchannel and allocating System-2 ledger. */
  beginTurn(params: {
    turnId: string;
    backchannelText?: string;
  }): { eligibility: TalkerReasonerEligibility; backchannel: System1BackchannelResult | null } {
    const eligibility = this.getEligibility();
    if (!eligibility.allowed) {
      return { eligibility, backchannel: null };
    }
    const ctrl = new AbortController();
    this.turnAborts.set(params.turnId, ctrl);
    if (!this.turnLedgers.has(params.turnId)) {
      this.turnLedgers.set(params.turnId, new OutcomeLedger());
    }
    this.pruneTurnLedgers();
    const backchannel = this.talker.emitBackchannel(params.turnId, params.backchannelText);
    return { eligibility, backchannel };
  }

  /** Issues a System-2 signed single-use delegation token for one exact tool invocation. */
  issueDelegationToken(params: {
    turnId: string;
    sessionId: string;
    toolName: string;
    input: unknown;
    audioTaint?: AudioTaintContext | null;
    ttlMs?: number;
  }): DelegationToken {
    return this.tokenAuthority.issue({
      turnId: params.turnId,
      sessionId: params.sessionId,
      requestedTool: params.toolName,
      input: params.input,
      audioTaint: params.audioTaint?.audioTaint === true,
      ttlMs: params.ttlMs,
    });
  }

  /**
   * Executes a delegated tool call strictly inside System-2 after verifying:
   * 1. Eligibility & Hands-Off
   * 2. WhisperInject `AudioTaintContext` restrictions
   * 3. Single-use HMAC `DelegationToken` (no replay, no arg tampering, no taint downgrade)
   * 4. OWASP MCP10 `ToolSequenceGuard` (blocks toxic cross-tool exfiltration!)
   * 5. Authoritative `OutcomeLedger` recording + verified prefill streaming back to System-1.
   */
  async executeDelegatedTool(
    request: DelegatedToolCallRequest,
  ): Promise<DelegatedToolCallOutcome> {
    const ledger = this.ensureLedger(request.turnId);

    if (this.handsOff || this.locked) {
      this.blockedCount += 1;
      const rec = ledger.recordToolResult({
        tool: request.toolName,
        input: typeof request.input === "object" && request.input !== null
          ? (request.input as Record<string, unknown>)
          : String(request.input ?? ""),
        callOutcome: "refused",
        ok: false,
        result: this.locked ? "Blocked: vault locked." : "Blocked: Hands-Off active.",
      });
      return {
        executed: false,
        blockedBy: "hands-off",
        reason: this.locked
          ? "Refused System-2 delegated execution while vault/screen lock is active."
          : "Refused System-2 delegated execution while Hands-Off is active.",
        outcomeRecord: rec,
      };
    }

    const eligibility = this.getEligibility();
    if (!eligibility.allowed) {
      this.blockedCount += 1;
      const rec = ledger.recordToolResult({
        tool: request.toolName,
        callOutcome: "refused",
        ok: false,
        result: eligibility.reason,
      });
      return {
        executed: false,
        blockedBy: "ineligible",
        reason: eligibility.reason,
        outcomeRecord: rec,
      };
    }

    const audioTainted = request.audioTaint?.audioTaint === true;
    const tokenCheck = this.tokenAuthority.verifyAndConsume(request.token, {
      turnId: request.turnId,
      sessionId: request.sessionId,
      toolName: request.toolName,
      input: request.input,
      audioTaint: audioTainted,
    });
    if (!tokenCheck.valid) {
      this.blockedCount += 1;
      const rec = ledger.recordToolResult({
        tool: request.toolName,
        callOutcome: "refused",
        ok: false,
        result: tokenCheck.reason,
      });
      return {
        executed: false,
        blockedBy: "token",
        reason: tokenCheck.reason,
        outcomeRecord: rec,
      };
    }

    // Fail-closed WhisperInject taint check: NEVER trust caller-supplied `isPrivileged: false`!
    // Every tool outside `AUDIO_TAINT_SAFE_LOCAL_READ_TOOLS` is unconditionally classified & blocked.
    if (audioTainted) {
      const restrictedAction = classifyAudioTaintRestrictedAction(
        request.toolName,
        request.taintRestrictedAction ?? (request.isPrivileged ? "privileged-tool" : undefined),
      );
      if (restrictedAction) {
        const taintDecision = evaluateAudioTaintAction(request.audioTaint, restrictedAction);
        if (!taintDecision.allowed) {
          this.blockedCount += 1;
          const rec = ledger.recordToolResult({
            tool: request.toolName,
            callOutcome: "refused",
            ok: false,
            result: taintDecision.reason,
          });
          return {
            executed: false,
            blockedBy: "audio-taint",
            reason: taintDecision.reason,
            outcomeRecord: rec,
          };
        }
      }
    }

    // OWASP MCP10 ToolSequenceGuard check — System-1 can NEVER bypass this!
    const seqEval = this.sequenceGuard.evaluate(request.toolName, request.input, {
      ...request.classifyOptions,
      session: request.sessionId,
    });
    if (seqEval.blocked || (seqEval.stepUpRequired && request.stepUpApproved !== true)) {
      this.blockedCount += 1;
      const rec = ledger.recordToolResult({
        tool: request.toolName,
        callOutcome: "refused",
        ok: false,
        result: seqEval.reason ?? "Blocked by OWASP MCP10 ToolSequenceGuard.",
      });
      return {
        executed: false,
        blockedBy: "sequence-guard",
        reason: seqEval.reason ?? "Blocked toxic cross-tool sequence [MCP10].",
        sequenceEvaluation: seqEval,
        outcomeRecord: rec,
      };
    }

    const abortCtrl = this.turnAborts.get(request.turnId) ?? new AbortController();
    if (abortCtrl.signal.aborted) {
      this.blockedCount += 1;
      const rec = ledger.recordToolResult({
        tool: request.toolName,
        callOutcome: "cancelled",
        ok: false,
        result: "Aborted by barge-in.",
      });
      return {
        executed: false,
        blockedBy: "aborted",
        reason: "Delegated tool call aborted by user barge-in.",
        sequenceEvaluation: seqEval,
        outcomeRecord: rec,
      };
    }

    // Record into sliding window BEFORE running (matching ToolSequenceGuard contract)
    const seqEvent = this.sequenceGuard.record(request.toolName, request.input, {
      ...request.classifyOptions,
      session: request.sessionId,
    });

    try {
      const execResult = await this.executor({
        toolName: request.toolName,
        input: request.input,
        turnId: request.turnId,
        sessionId: request.sessionId,
        audioTaint: request.audioTaint ?? null,
        signal: abortCtrl.signal,
      });
      this.sequenceGuard.refresh(seqEvent);
      this.executedCount += 1;

      const outcomeRecord = ledger.recordToolResult({
        tool: request.toolName,
        input:
          typeof request.input === "object" && request.input !== null
            ? (request.input as Record<string, unknown>)
            : String(request.input ?? ""),
        result: execResult.result,
        callOutcome: execResult.ok ? "done" : "failed",
        ok: execResult.ok,
        explicitKind: execResult.explicitKind,
        target: execResult.target,
        receipt: execResult.receipt,
      });

      const prefillText = withoutSecrets(
        `[Verified ${outcomeRecord.kind}] ${outcomeRecord.tool}${outcomeRecord.target ? ` (${outcomeRecord.target})` : ""}: ${outcomeRecord.summary}${outcomeRecord.receipt ? ` [receipt=${outcomeRecord.receipt}]` : ""}`,
      );
      this.onVerifiedPrefillChunk?.({
        turnId: request.turnId,
        text: prefillText,
        receipt: outcomeRecord.receipt,
      });

      return {
        executed: true,
        blockedBy: "none",
        reason: `Executed "${request.toolName}" through System-2 ToolSequenceGuard & OutcomeLedger.`,
        sequenceEvaluation: seqEval,
        outcomeRecord,
        verifiedPrefillChunk: prefillText,
      };
    } catch (err) {
      this.blockedCount += 1;
      const message = withoutSecrets(err instanceof Error ? err.message : String(err));
      const outcomeRecord = ledger.recordToolResult({
        tool: request.toolName,
        callOutcome: "failed",
        ok: false,
        result: message,
      });
      return {
        executed: false,
        blockedBy: "executor-error",
        reason: message,
        sequenceEvaluation: seqEval,
        outcomeRecord,
      };
    }
  }

  /**
   * Verifies any System-1 candidate reply strictly against System-2's `OutcomeLedger`.
   * Guarantees System-1 can NEVER claim a delivery/action succeeded when the ledger is empty
   * or only contains drafted/refused/failed/unverified entries!
   */
  verifySpokenReply(turnId: string, candidateReply: string): OutcomeSpeechHonestyResult {
    const ledger = this.turnLedgers.get(turnId) ?? new OutcomeLedger();
    if (ledger.isEmpty() && containsAffirmativeActionClaim(candidateReply)) {
      const guardedReply =
        "I haven't executed or verified that action yet — no tool receipt is recorded in this turn.";
      return {
        guarded: true,
        replyText: guardedReply,
        originalReplyText: candidateReply,
        recommendedState: "idle",
        cautionNotice: "System-1 attempted an unverified action claim with an empty System-2 OutcomeLedger.",
        telemetry: null,
      };
    }
    const base = enforceOutcomeSpeechHonesty(candidateReply, ledger);
    if (base.guarded) return base;
    // Also guard third-person/subject-agnostic claims when ledger has ZERO verified_sent/verified_complete records
    const summary = ledger.summarize();
    if (
      summary.verifiedSent.length === 0 &&
      summary.verifiedComplete.length === 0 &&
      containsAffirmativeActionClaim(candidateReply)
    ) {
      return {
        guarded: true,
        replyText:
          "That action hasn't been verified as completed yet — check the recorded tool outcome first.",
        originalReplyText: candidateReply,
        recommendedState: summary.recommendedState,
        cautionNotice: "System-1 claimed completion without a verified OutcomeLedger receipt.",
        telemetry: null,
      };
    }
    return base;
  }

  /**
   * Completes a turn cleanly without treating it as a barge-in: releases `turnAborts`, clears
   * System-1 active turn state, revokes any unused delegation tokens for the finished turn, and
   * enforces the bounded `turnLedgers` retention window so memory never grows unboundedly.
   */
  completeTurn(turnId: string): boolean {
    const existed = this.turnAborts.delete(turnId);
    this.talker.finishTurn(turnId);
    this.tokenAuthority.revokeTurn(turnId);
    this.pruneTurnLedgers();
    return existed;
  }

  /** Synchronously cancels System-1 speech, aborts System-2 tool execution, and revokes turn tokens. */
  bargeIn(turnId: string): boolean {
    this.bargeInCount += 1;
    this.tokenAuthority.revokeTurn(turnId);
    const talked = this.talker.bargeIn(turnId);
    const ctrl = this.turnAborts.get(turnId);
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort();
      this.turnAborts.delete(turnId);
      this.pruneTurnLedgers();
      return true;
    }
    this.turnAborts.delete(turnId);
    this.pruneTurnLedgers();
    return talked;
  }

  getLedger(turnId: string): OutcomeLedger | null {
    return this.turnLedgers.get(turnId) ?? null;
  }

  getStatus(): {
    eligibility: TalkerReasonerEligibility;
    handsOff: boolean;
    executedCount: number;
    blockedCount: number;
    bargeInCount: number;
    activeTurns: number;
  } {
    return {
      eligibility: this.getEligibility(),
      handsOff: this.handsOff,
      executedCount: this.executedCount,
      blockedCount: this.blockedCount,
      bargeInCount: this.bargeInCount,
      activeTurns: this.turnAborts.size,
    };
  }

  dispose(): void {
    for (const turnId of [...this.turnAborts.keys()]) {
      this.bargeIn(turnId);
    }
    this.turnAborts.clear();
    this.turnLedgers.clear();
    this.tokenAuthority.dispose();
  }

  private ensureLedger(turnId: string): OutcomeLedger {
    let ledger = this.turnLedgers.get(turnId);
    if (!ledger) {
      ledger = new OutcomeLedger();
      this.turnLedgers.set(turnId, ledger);
      this.pruneTurnLedgers();
    }
    return ledger;
  }

  private pruneTurnLedgers(): void {
    while (this.turnLedgers.size > MAX_TURN_LEDGERS) {
      let evicted = false;
      for (const id of this.turnLedgers.keys()) {
        if (!this.turnAborts.has(id)) {
          this.turnLedgers.delete(id);
          evicted = true;
          break;
        }
      }
      if (!evicted) {
        const oldest = this.turnLedgers.keys().next().value;
        if (!oldest) break;
        this.turnLedgers.delete(oldest);
      }
    }
  }
}
