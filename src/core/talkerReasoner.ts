import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { calculate } from "./calc.ts";
import {
  enforceOutcomeSpeechHonesty,
  OutcomeLedger,
  type OutcomeSpeechHonestyResult,
  type ToolOutcomeRecord,
} from "./characterState.ts";
import { clockLine } from "./clock.ts";
import {
  AI_CHAPERONE_MAX_MIRROR_GAIN,
  clampProsodyMirrorGain,
  evaluateAiChaperoneReply,
  EvidenceAnchoredStanceController,
  type CounterEvidencePacket,
  type StanceEvaluationResult,
} from "./evidenceStancePolicy.ts";
import {
  evaluateAudioTaintAction,
  evaluateOmniTalkerAudioTokenPolicy,
  REJECTED_OMNI_AUDIO_MODELS,
  type AudioTaintContext,
} from "./omniAudioInput.ts";
import { canonicalSync, isInside } from "./pathHelpers.ts";
import {
  ReceiptBoundUtteranceBus,
  type ToolExecutionReceipt,
  type UtteranceBusBargeInResult,
  type UtteranceChunkInput,
  type UtteranceEmissionDecision,
} from "./receiptUtteranceBus.ts";
import type { ResourceGovernor, VramBudgetTierId } from "./resourceGovernor.ts";
import type { Tier1SentinelPlane } from "./sentinelPlane.ts";
import { isPrivatePath, isSensitivePath } from "./riskRules/pathRiskRules.ts";
import {
  ToolSequenceGuard,
  type ToolSequenceClassifyOptions,
  type ToolSequenceEvaluation,
} from "./riskRules/sequenceGuard.ts";
import { withoutSecrets } from "./secrets.ts";
import { describeShipStatus, readShipStatus } from "./status.ts";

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

// --- Phase v5.2: Structural Read-Only Talker (`tools: []`) & Licensed Provider Policy ---

/** Structurally empty frozen tool list enforced across every Read-Only Talker channel & request. */
export const READ_ONLY_TALKER_TOOLS: readonly [] = Object.freeze([] as const);

/** Phase v5.2 kill-criterion ceiling on 16 GB consumer GPUs: `14.5 GB` (`14,848 MiB`). */
export const V52_GPU_16GB_VRAM_CEILING_MIB = 14_848 as const;

/** Phase v5.2 kill-criterion ceiling for incremental GPU power draw: `40 W`. */
export const V52_GPU_POWER_DELTA_CEILING_WATTS = 40 as const;

export class ReadOnlyTalkerToolViolationError extends Error {
  readonly code = "READ_ONLY_TALKER_TOOLS_FORBIDDEN" as const;

  constructor(message: string) {
    super(message);
    this.name = "ReadOnlyTalkerToolViolationError";
  }
}

/**
 * Structurally enforces **Read-Only Talker (`tools: []`)**: any attempt to pass or register
 * executable tools (non-empty array, non-empty map/set/object, function, or tool name) into
 * the Talker layer fails closed immediately with `ReadOnlyTalkerToolViolationError`.
 */
export function assertReadOnlyTalkerTools(tools: unknown): asserts tools is readonly [] {
  if (tools === undefined) return;
  if (Array.isArray(tools)) {
    if (tools.length === 0) return;
    throw new ReadOnlyTalkerToolViolationError(
      `Read-Only Talker structural violation: Talker MUST run with tools: [] (rejected ${tools.length} tool definition(s)).`,
    );
  }
  if (tools instanceof Set || tools instanceof Map) {
    if (tools.size === 0) return;
    throw new ReadOnlyTalkerToolViolationError(
      `Read-Only Talker structural violation: rejected ${tools.size} tool entry(ies) on Read-Only Talker.`,
    );
  }
  if (typeof tools === "object" && tools !== null) {
    const keys = Object.keys(tools as Record<string, unknown>);
    if (keys.length === 0) return;
    throw new ReadOnlyTalkerToolViolationError(
      `Read-Only Talker structural violation: rejected tool map [${keys.slice(0, 4).join(", ")}] on Read-Only Talker.`,
    );
  }
  throw new ReadOnlyTalkerToolViolationError(
    `Read-Only Talker structural violation: Talker tools must be [] (got ${typeof tools}).`,
  );
}

export interface ReadOnlyTalkerRequestEnvelope {
  readonly turnId: string;
  readonly prompt: string;
  readonly tools: readonly [];
  readonly toolChoice: "none";
  readonly readOnlyTalker: true;
  readonly providerId: VoicePresenceProviderId;
  readonly mirrorGain: number;
}

/** Builds an immutable Read-Only Talker inference request guaranteed to carry `tools: []`. */
export function createReadOnlyTalkerRequestEnvelope(params: {
  turnId: string;
  prompt: string;
  providerId?: VoicePresenceProviderId;
  tools?: unknown;
  requestedMirrorGain?: unknown;
}): ReadOnlyTalkerRequestEnvelope {
  assertReadOnlyTalkerTools(params.tools);
  const clampedMirror = clampProsodyMirrorGain(params.requestedMirrorGain ?? 0);
  return Object.freeze({
    turnId: params.turnId.trim() || "turn-readonly",
    prompt: withoutSecrets(params.prompt),
    tools: READ_ONLY_TALKER_TOOLS,
    toolChoice: "none" as const,
    readOnlyTalker: true as const,
    providerId: params.providerId ?? "unmute-kokoro-moonshine",
    mirrorGain: Math.min(AI_CHAPERONE_MAX_MIRROR_GAIN, clampedMirror.gain),
  });
}

export type VoicePresenceProviderId =
  | "unmute-kokoro-moonshine"
  | "qwen3-omni"
  | "step-audio-2"
  | "kimi-audio"
  | "kyutai-unmute-moshi-byo"
  | "personaplex-byo"
  | "audio2face-3d-v3.0-byo";

export type VoicePresenceLicenseId =
  | "Apache-2.0"
  | "MIT"
  | "BSD-3-Clause"
  | "CC-BY-4.0"
  | "NVIDIA-Open-Model-License";

export interface VoicePresenceProviderDescriptor {
  readonly id: VoicePresenceProviderId;
  readonly name: string;
  readonly role: "talker" | "face-animation";
  readonly license: VoicePresenceLicenseId;
  readonly bundledDefaultEligible: boolean;
  readonly defaultEnabled: boolean;
  readonly optInByo: boolean;
  readonly readOnlyTools: readonly [];
  readonly estimatedVramMiB: number;
  readonly estimatedPowerDeltaWatts: number;
  readonly targetMouthToEarMs: number;
  readonly notes: string;
}

/**
 * Phase v5.2 Voice Presence Provider Catalog (Licensing Guardrail Locked):
 * - Default/bundled-eligible backends are strictly Apache-2.0 / MIT / BSD-3 (`Unmute`/Kokoro+Moonshine,
 *   `Qwen3-Omni`, `Step-Audio 2`, `Kimi-Audio`).
 * - NVIDIA Open Model License weights (`PersonaPlex`, `Audio2Face-3D v3.0`) are strictly
 *   `optInByo: true`, `bundledDefaultEligible: false`, `defaultEnabled: false`, and guarded by
 *   `ResourceGovernor` (`<= 14,848 MiB` on 16 GB GPUs & `<= 40 W` incremental GPU power).
 */
export const VOICE_PRESENCE_PROVIDER_CATALOG: Readonly<
  Record<VoicePresenceProviderId, VoicePresenceProviderDescriptor>
> = Object.freeze({
  "unmute-kokoro-moonshine": Object.freeze({
    id: "unmute-kokoro-moonshine" as const,
    name: "Unmute Streaming Cascade (Kokoro-82M + Moonshine v2)",
    role: "talker" as const,
    license: "Apache-2.0" as const,
    bundledDefaultEligible: true,
    defaultEnabled: true,
    optInByo: false,
    readOnlyTools: READ_ONLY_TALKER_TOOLS,
    estimatedVramMiB: 0,
    estimatedPowerDeltaWatts: 0,
    targetMouthToEarMs: 165,
    notes:
      "Default 0-VRAM Apache-2.0/MIT streaming voice cascade (Kokoro-82M + Moonshine v2 + Unmute streaming protocol). Always available as kill-criterion auto-downgrade fallback.",
  }),
  "qwen3-omni": Object.freeze({
    id: "qwen3-omni" as const,
    name: "Qwen3-Omni Decoupled Read-Only Talker",
    role: "talker" as const,
    license: "Apache-2.0" as const,
    bundledDefaultEligible: true,
    defaultEnabled: false,
    optInByo: false,
    readOnlyTools: READ_ONLY_TALKER_TOOLS,
    estimatedVramMiB: 6_144,
    estimatedPowerDeltaWatts: 28,
    targetMouthToEarMs: 185,
    notes: "Apache-2.0 decoupled Talker (tools: []) paired with System-2 Reasoner receipts.",
  }),
  "step-audio-2": Object.freeze({
    id: "step-audio-2" as const,
    name: "Step-Audio 2 Read-Only Talker",
    role: "talker" as const,
    license: "Apache-2.0" as const,
    bundledDefaultEligible: true,
    defaultEnabled: false,
    optInByo: false,
    readOnlyTools: READ_ONLY_TALKER_TOOLS,
    estimatedVramMiB: 5_120,
    estimatedPowerDeltaWatts: 26,
    targetMouthToEarMs: 175,
    notes: "Apache-2.0 real-time conversational Talker strictly locked to tools: [].",
  }),
  "kimi-audio": Object.freeze({
    id: "kimi-audio" as const,
    name: "Kimi-Audio Read-Only Talker",
    role: "talker" as const,
    license: "Apache-2.0" as const,
    bundledDefaultEligible: true,
    defaultEnabled: false,
    optInByo: false,
    readOnlyTools: READ_ONLY_TALKER_TOOLS,
    estimatedVramMiB: 5_632,
    estimatedPowerDeltaWatts: 27,
    targetMouthToEarMs: 180,
    notes: "Apache-2.0 audio foundation Talker strictly locked to tools: [].",
  }),
  "kyutai-unmute-moshi-byo": Object.freeze({
    id: "kyutai-unmute-moshi-byo" as const,
    name: "Kyutai Unmute / Moshi Rust Sidecar (Linux/WSL2 Opt-In CC-BY-4.0 STT/TTS)",
    role: "talker" as const,
    license: "CC-BY-4.0" as const,
    bundledDefaultEligible: false,
    defaultEnabled: false,
    optInByo: true,
    readOnlyTools: READ_ONLY_TALKER_TOOLS,
    estimatedVramMiB: 2_560,
    estimatedPowerDeltaWatts: 18,
    targetMouthToEarMs: 145,
    notes:
      "Strictly opt-in Linux/WSL2 Rust candle moshi-server running Kyutai Unmute STT/TTS decoupled into Astra's llama-server (preserves GBNF tools, OWASP MCP10, WhisperInject taint & ReceiptBoundUtteranceBus). Requires explicit CC-BY-4.0 weights consent.",
  }),
  "personaplex-byo": Object.freeze({
    id: "personaplex-byo" as const,
    name: "NVIDIA PersonaPlex (Opt-In BYO Read-Only Talker)",
    role: "talker" as const,
    license: "NVIDIA-Open-Model-License" as const,
    bundledDefaultEligible: false,
    defaultEnabled: false,
    optInByo: true,
    readOnlyTools: READ_ONLY_TALKER_TOOLS,
    estimatedVramMiB: 4_608,
    estimatedPowerDeltaWatts: 32,
    targetMouthToEarMs: 170,
    notes:
      "Strictly opt-in BYO NVIDIA Open Model License weights (never bundled default, never granted tool authority). Guarded by ResourceGovernor <= 14.5 GB VRAM & <= 40 W power delta.",
  }),
  "audio2face-3d-v3.0-byo": Object.freeze({
    id: "audio2face-3d-v3.0-byo" as const,
    name: "NVIDIA Audio2Face-3D v3.0 (Opt-In BYO Facial Lip-Sync)",
    role: "face-animation" as const,
    license: "NVIDIA-Open-Model-License" as const,
    bundledDefaultEligible: false,
    defaultEnabled: false,
    optInByo: true,
    readOnlyTools: READ_ONLY_TALKER_TOOLS,
    estimatedVramMiB: 1_536,
    estimatedPowerDeltaWatts: 14,
    targetMouthToEarMs: 12,
    notes:
      "Strictly opt-in BYO NVIDIA Open Model License weights (never bundled default). Auto-downgrades to 0-VRAM heuristics if 16 GB VRAM projection > 14.5 GB or incremental GPU power > 40 W.",
  }),
});

/** Default/bundled-eligible providers (strictly Apache-2.0 / MIT / BSD-3, never NVIDIA BYO). */
export const DEFAULT_VOICE_PRESENCE_PROVIDERS: readonly VoicePresenceProviderDescriptor[] =
  Object.freeze(
    Object.values(VOICE_PRESENCE_PROVIDER_CATALOG).filter(
      (p) => p.bundledDefaultEligible && !p.optInByo,
    ),
  );

export interface VoicePresenceProviderPolicyOptions {
  readonly providerId: VoicePresenceProviderId;
  readonly userOptIn?: boolean;
  readonly byoLicenseAccepted?: boolean;
  /** Total GPU VRAM in MiB (e.g. `16_384` for a 16 GB consumer GPU). */
  readonly totalVramMiB?: number;
  /** Currently resident GPU VRAM in MiB (falls back to `resourceGovernor.allocatedVramBytes()`). */
  readonly currentAllocatedVramMiB?: number;
  /** Optional override for this provider's projected additional VRAM in MiB. */
  readonly projectedAdditionalVramMiB?: number;
  /** Measured or projected incremental GPU power draw in watts (`> 40 W` trips kill-criterion). */
  readonly incrementalGpuPowerWatts?: number;
  /** Optional live `ResourceGovernor` instance for live VRAM tier & allocation reads. */
  readonly resourceGovernor?: Pick<ResourceGovernor, "allocatedVramBytes" | "getTierProfile">;
  readonly gameModeActive?: boolean;
  readonly handsOff?: boolean;
  /** Must remain `undefined` or `[]`; any non-empty tools fail closed! */
  readonly requestedTools?: unknown;
}

export interface VoicePresenceProviderPolicyDecision {
  readonly allowed: boolean;
  readonly downgraded: boolean;
  readonly killCriterionTriggered: boolean;
  readonly requestedProvider: VoicePresenceProviderDescriptor;
  readonly effectiveProviderId: VoicePresenceProviderId | "heuristic-zero-vram";
  readonly gpuTalkerAllowed: boolean;
  readonly audio2FaceOptInAllowed: boolean;
  readonly projectedTotalVramMiB: number;
  readonly vramCeilingMiB: typeof V52_GPU_16GB_VRAM_CEILING_MIB;
  readonly incrementalGpuPowerWatts: number;
  readonly powerCeilingWatts: typeof V52_GPU_POWER_DELTA_CEILING_WATTS;
  readonly readOnlyTools: readonly [];
  readonly reason: string;
}

/**
 * Evaluates Phase v5.2 licensing & `ResourceGovernor` kill-criterion gating for GPU Talker &
 * opt-in BYO `Audio2Face-3D v3.0`:
 * - Enforces Read-Only Talker (`tools: []`) structurally.
 * - Requires explicit `userOptIn && byoLicenseAccepted` for `optInByo: true` NVIDIA weights.
 * - **v5.2 Kill-Criterion:** Auto-downgrades GPU Talker to `unmute-kokoro-moonshine` and keeps
 *   `Audio2Face-3D v3.0` disabled (`heuristic-zero-vram`) if 16 GB GPU VRAM projection exceeds
 *   `14.5 GB` (`14,848 MiB`) OR incremental GPU power exceeds `40 W` (or Game Mode / Hands-Off).
 */
export function evaluateVoicePresenceProviderPolicy(
  options: VoicePresenceProviderPolicyOptions,
): VoicePresenceProviderPolicyDecision {
  assertReadOnlyTalkerTools(options.requestedTools);

  if (
    typeof options.providerId !== "string" ||
    !Object.hasOwn(VOICE_PRESENCE_PROVIDER_CATALOG, options.providerId)
  ) {
    const safeFallback = VOICE_PRESENCE_PROVIDER_CATALOG["unmute-kokoro-moonshine"];
    return {
      allowed: false,
      downgraded: true,
      killCriterionTriggered: false,
      requestedProvider: safeFallback,
      effectiveProviderId: "unmute-kokoro-moonshine",
      gpuTalkerAllowed: false,
      audio2FaceOptInAllowed: false,
      projectedTotalVramMiB: 0,
      vramCeilingMiB: V52_GPU_16GB_VRAM_CEILING_MIB,
      incrementalGpuPowerWatts: 0,
      powerCeilingWatts: V52_GPU_POWER_DELTA_CEILING_WATTS,
      readOnlyTools: READ_ONLY_TALKER_TOOLS,
      reason: `Rejected unknown voice presence provider "${withoutSecrets(String(options.providerId))}"; failing closed to unmute-kokoro-moonshine.`,
    };
  }

  const descriptor = VOICE_PRESENCE_PROVIDER_CATALOG[options.providerId];
  const fallbackId: VoicePresenceProviderId | "heuristic-zero-vram" =
    descriptor.role === "face-animation" ? "heuristic-zero-vram" : "unmute-kokoro-moonshine";

  const makeInvalidTelemetryDowngrade = (field: string, raw: unknown): VoicePresenceProviderPolicyDecision => ({
    allowed: false,
    downgraded: true,
    killCriterionTriggered: true,
    requestedProvider: descriptor,
    effectiveProviderId: fallbackId,
    gpuTalkerAllowed: false,
    audio2FaceOptInAllowed: false,
    projectedTotalVramMiB: V52_GPU_16GB_VRAM_CEILING_MIB + 1,
    vramCeilingMiB: V52_GPU_16GB_VRAM_CEILING_MIB,
    incrementalGpuPowerWatts: V52_GPU_POWER_DELTA_CEILING_WATTS + 1,
    powerCeilingWatts: V52_GPU_POWER_DELTA_CEILING_WATTS,
    readOnlyTools: READ_ONLY_TALKER_TOOLS,
    reason: `ResourceGovernor v5.2 fail-closed: invalid non-finite or negative ${field} (${String(raw)}); auto-downgraded "${descriptor.id}" to ${fallbackId}.`,
  });

  // Fail closed on ANY invalid/non-finite/negative caller-supplied VRAM or GPU power telemetry!
  const telemetryFields: Array<readonly [string, unknown]> = [
    ["totalVramMiB", options.totalVramMiB],
    ["currentAllocatedVramMiB", options.currentAllocatedVramMiB],
    ["projectedAdditionalVramMiB", options.projectedAdditionalVramMiB],
    ["incrementalGpuPowerWatts", options.incrementalGpuPowerWatts],
  ];
  for (const [field, val] of telemetryFields) {
    if (val !== undefined && (typeof val !== "number" || !Number.isFinite(val) || val < 0)) {
      return makeInvalidTelemetryDowngrade(field, val);
    }
  }

  const tierProfile = options.resourceGovernor?.getTierProfile();
  const totalVramMiB =
    options.totalVramMiB !== undefined
      ? options.totalVramMiB
      : tierProfile
        ? Math.round(tierProfile.nominalVramGb * 1024)
        : 16_384;

  const residentMiB =
    options.currentAllocatedVramMiB !== undefined
      ? options.currentAllocatedVramMiB
      : options.resourceGovernor
        ? Math.round(options.resourceGovernor.allocatedVramBytes() / (1024 * 1024))
        : 0;

  const additionalMiB =
    options.projectedAdditionalVramMiB !== undefined
      ? options.projectedAdditionalVramMiB
      : descriptor.estimatedVramMiB;

  const projectedTotalVramMiB = Math.round(residentMiB + additionalMiB);
  const incrementalGpuPowerWatts =
    options.incrementalGpuPowerWatts !== undefined
      ? options.incrementalGpuPowerWatts
      : descriptor.estimatedPowerDeltaWatts;

  const isCpuZeroVram = descriptor.estimatedVramMiB === 0 && additionalMiB === 0;
  const makeDowngrade = (
    reason: string,
    killCriterionTriggered: boolean,
  ): VoicePresenceProviderPolicyDecision => ({
    allowed: false,
    downgraded: true,
    killCriterionTriggered,
    requestedProvider: descriptor,
    effectiveProviderId: fallbackId,
    gpuTalkerAllowed: false,
    audio2FaceOptInAllowed: false,
    projectedTotalVramMiB,
    vramCeilingMiB: V52_GPU_16GB_VRAM_CEILING_MIB,
    incrementalGpuPowerWatts,
    powerCeilingWatts: V52_GPU_POWER_DELTA_CEILING_WATTS,
    readOnlyTools: READ_ONLY_TALKER_TOOLS,
    reason,
  });

  if (options.handsOff === true) {
    return makeDowngrade(
      `Hands-Off active: keeping ${descriptor.name} disabled and yielding to ${fallbackId}.`,
      false,
    );
  }

  if (isCpuZeroVram) {
    return {
      allowed: true,
      downgraded: false,
      killCriterionTriggered: false,
      requestedProvider: descriptor,
      effectiveProviderId: descriptor.id,
      gpuTalkerAllowed: false,
      audio2FaceOptInAllowed: false,
      projectedTotalVramMiB,
      vramCeilingMiB: V52_GPU_16GB_VRAM_CEILING_MIB,
      incrementalGpuPowerWatts: 0,
      powerCeilingWatts: V52_GPU_POWER_DELTA_CEILING_WATTS,
      readOnlyTools: READ_ONLY_TALKER_TOOLS,
      reason: `Approved default 0-VRAM Apache-2.0/MIT provider "${descriptor.id}" (tools: []).`,
    };
  }

  if (descriptor.optInByo) {
    if (options.userOptIn !== true || options.byoLicenseAccepted !== true) {
      return makeDowngrade(
        `Provider "${descriptor.id}" (${descriptor.license}) is strictly opt-in BYO and never bundled default; requires both userOptIn=true and byoLicenseAccepted=true.`,
        false,
      );
    }
  } else if (options.userOptIn !== true) {
    return makeDowngrade(
      `GPU provider "${descriptor.id}" requires explicit userOptIn=true; staying on ${fallbackId}.`,
      false,
    );
  }

  if (options.gameModeActive === true) {
    return makeDowngrade(
      `Game Mode active: yielding GPU provider "${descriptor.id}" to ${fallbackId}.`,
      true,
    );
  }

  // v5.2 Kill-Criterion #1: 16 GB consumer GPU VRAM projection MUST stay <= 14.5 GB (14,848 MiB).
  const is16GbOrSmallerGpu = totalVramMiB <= 16_384;
  if (is16GbOrSmallerGpu && projectedTotalVramMiB > V52_GPU_16GB_VRAM_CEILING_MIB) {
    return makeDowngrade(
      `ResourceGovernor v5.2 kill-criterion tripped: projected 16 GB GPU VRAM (${projectedTotalVramMiB} MiB) exceeds 14.5 GB (${V52_GPU_16GB_VRAM_CEILING_MIB} MiB) ceiling; auto-downgraded "${descriptor.id}" to ${fallbackId}.`,
      true,
    );
  }

  // v5.2 Kill-Criterion #2: incremental GPU power draw MUST stay <= 40 W.
  if (incrementalGpuPowerWatts > V52_GPU_POWER_DELTA_CEILING_WATTS) {
    return makeDowngrade(
      `ResourceGovernor v5.2 kill-criterion tripped: incremental GPU power (${incrementalGpuPowerWatts.toFixed(1)} W) exceeds ${V52_GPU_POWER_DELTA_CEILING_WATTS} W ceiling; auto-downgraded "${descriptor.id}" to ${fallbackId}.`,
      true,
    );
  }

  return {
    allowed: true,
    downgraded: false,
    killCriterionTriggered: false,
    requestedProvider: descriptor,
    effectiveProviderId: descriptor.id,
    gpuTalkerAllowed: descriptor.role === "talker",
    audio2FaceOptInAllowed: descriptor.role === "face-animation",
    projectedTotalVramMiB,
    vramCeilingMiB: V52_GPU_16GB_VRAM_CEILING_MIB,
    incrementalGpuPowerWatts,
    powerCeilingWatts: V52_GPU_POWER_DELTA_CEILING_WATTS,
    readOnlyTools: READ_ONLY_TALKER_TOOLS,
    reason: `Approved "${descriptor.id}" (${descriptor.license}, tools: []) within ResourceGovernor budget (${projectedTotalVramMiB} MiB <= ${V52_GPU_16GB_VRAM_CEILING_MIB} MiB, +${incrementalGpuPowerWatts.toFixed(1)} W <= ${V52_GPU_POWER_DELTA_CEILING_WATTS} W).`,
  };
}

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
  "calculate",
  "get_time",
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
 * System-1 Read-Only Talker Channel (`tools: []`): emits sub-200 ms non-committal conversational
 * backchannels and handles instant barge-in. Structurally carries ZERO tool executor references
 * (rejecting any tool registration fail-closed), strips premature action-completion claims, and
 * enforces AI Chaperone emotional safety (`mirrorGain <= 0.35`, zero companion dark patterns).
 */
export class System1TalkerChannel {
  readonly tools: readonly [] = READ_ONLY_TALKER_TOOLS;
  readonly readOnly = true as const;
  private activeTurnId: string | null = null;
  private readonly nowMs: () => number;

  constructor(options: { nowMs?: () => number; tools?: unknown } = {}) {
    assertReadOnlyTalkerTools(options.tools);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Always fails closed: Read-Only Talker can NEVER register executable tools. */
  registerTool(toolName: string): never {
    throw new ReadOnlyTalkerToolViolationError(
      `Read-Only Talker refused tool registration "${withoutSecrets(toolName)}": Talker is locked to tools: [].`,
    );
  }

  /** Validates tool configuration fail-closed (permits ONLY empty `[]`). */
  setTools(tools: unknown): readonly [] {
    assertReadOnlyTalkerTools(tools);
    return this.tools;
  }

  /** Builds a frozen Read-Only Talker request envelope guaranteed to carry `tools: []`. */
  buildSpeechRequest(params: {
    turnId: string;
    prompt: string;
    providerId?: VoicePresenceProviderId;
    tools?: unknown;
    requestedMirrorGain?: unknown;
  }): ReadOnlyTalkerRequestEnvelope {
    return createReadOnlyTalkerRequestEnvelope(params);
  }

  emitBackchannel(
    turnId: string,
    candidateText?: string,
  ): System1BackchannelResult {
    const t0 = this.nowMs();
    this.activeTurnId = turnId;
    const raw = withoutSecrets(candidateText ?? "On it — checking that for you now.").trim();
    const claimSanitized = containsAffirmativeActionClaim(raw);
    const afterClaim = claimSanitized
      ? "On it — let me check and verify that first."
      : raw || "On it — checking that now.";
    const chaperone = evaluateAiChaperoneReply(afterClaim, { requestedMirrorGain: 0 });
    const sanitized = claimSanitized || chaperone.blocked;
    const text = chaperone.blocked ? chaperone.replyText : afterClaim;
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
  result: number | string | Record<string, unknown>;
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
  /** Crisp machine-readable execution outcome (`"ok"` ONLY on verified real success). */
  outcome: "ok" | "failed" | "blocked";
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
  /** Real result returned by the System-2 executor (e.g. `84` for `calculate("6 * 14")`). */
  result?: number | string | Record<string, unknown>;
  sequenceEvaluation?: ToolSequenceEvaluation;
  outcomeRecord?: ToolOutcomeRecord;
  verifiedPrefillChunk?: string;
}

export interface TalkerReasonerOrchestratorOptions {
  eligibility: TalkerReasonerEligibilityOptions;
  sequenceGuard?: ToolSequenceGuard;
  tokenAuthority?: DelegationTokenAuthority;
  talker?: System1TalkerChannel;
  /** Must be omitted or `[]`: passing executable tools to the Talker fails closed. */
  talkerTools?: unknown;
  /** Optional shared `ReceiptBoundUtteranceBus` (auto-created if omitted). */
  utteranceBus?: ReceiptBoundUtteranceBus;
  /** Optional shared Tier-1 0-VRAM `SentinelPlane` for reflexive barge-in & audio ring scrub. */
  sentinelPlane?: Tier1SentinelPlane;
  /** Optional shared `EvidenceAnchoredStanceController` (auto-created if omitted). */
  stancePolicy?: EvidenceAnchoredStanceController;
  executor?: System2ToolExecutor;
  onVerifiedPrefillChunk?: (chunk: { turnId: string; text: string; receipt?: string }) => void;
}

/**
 * Dual-tier Talker–Reasoner Orchestrator (`H2.3a` + Phase v5.2 Track 1):
 * - System-1 (`talker`) is structurally locked to Read-Only (`tools: []`), handling sub-200 ms
 *   backchannels & instant barge-in with ZERO direct tool access.
 * - System-2 (`orchestrator`) validates eligibility, Hands-Off, `WhisperInject` audio taint,
 *   single-use HMAC `DelegationToken`, and OWASP MCP10 `ToolSequenceGuard` BEFORE executing any
 *   tool, records cryptographic `ToolExecutionReceipt`s into `ReceiptBoundUtteranceBus`,
 *   `OutcomeLedger`, and `EvidenceAnchoredStanceController`, and verifies every spoken reply!
 */
const MAX_TURN_LEDGERS = 32;

export class TalkerReasonerOrchestrator {
  private eligibilityOptions: TalkerReasonerEligibilityOptions;
  readonly sequenceGuard: ToolSequenceGuard;
  readonly tokenAuthority: DelegationTokenAuthority;
  readonly talker: System1TalkerChannel;
  readonly utteranceBus: ReceiptBoundUtteranceBus;
  private readonly ownsUtteranceBus: boolean;
  readonly stancePolicy: EvidenceAnchoredStanceController;
  private readonly executor?: System2ToolExecutor;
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
    assertReadOnlyTalkerTools(options.talkerTools);
    this.eligibilityOptions = { ...options.eligibility };
    this.handsOff = options.eligibility.handsOff === true;
    this.sequenceGuard = options.sequenceGuard ?? new ToolSequenceGuard({ blockCritical: true });
    this.tokenAuthority = options.tokenAuthority ?? new DelegationTokenAuthority();
    this.talker = options.talker ?? new System1TalkerChannel();
    this.ownsUtteranceBus = !options.utteranceBus;
    this.utteranceBus =
      options.utteranceBus ??
      new ReceiptBoundUtteranceBus({
        sentinelPlane: options.sentinelPlane,
      });
    this.stancePolicy = options.stancePolicy ?? new EvidenceAnchoredStanceController();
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
    this.utteranceBus.beginTurn(params.turnId);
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
        outcome: "blocked",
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
        outcome: "blocked",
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
        outcome: "blocked",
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
            outcome: "blocked",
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
        outcome: "blocked",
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
        outcome: "blocked",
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

    if (typeof this.executor !== "function") {
      this.blockedCount += 1;
      const message = `No System-2 executor configured for delegated tool "${request.toolName}".`;
      const outcomeRecord = ledger.recordToolResult({
        tool: request.toolName,
        callOutcome: "failed",
        ok: false,
        explicitKind: "failed",
        result: message,
      });
      return {
        executed: false,
        outcome: "failed",
        blockedBy: "executor-error",
        reason: message,
        sequenceEvaluation: seqEval,
        outcomeRecord,
      };
    }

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

      const ledgerResultPayload: string | Record<string, unknown> =
        typeof execResult.result === "number" ? String(execResult.result) : execResult.result;
      const failedExecution =
        execResult.ok !== true ||
        execResult.explicitKind === "failed" ||
        execResult.explicitKind === "cancelled";

      if (failedExecution) {
        this.blockedCount += 1;
        const outcomeRecord = ledger.recordToolResult({
          tool: request.toolName,
          input:
            typeof request.input === "object" && request.input !== null
              ? (request.input as Record<string, unknown>)
              : String(request.input ?? ""),
          result: ledgerResultPayload,
          callOutcome: execResult.explicitKind === "cancelled" ? "cancelled" : "failed",
          ok: false,
          explicitKind: execResult.explicitKind ?? "failed",
          target: execResult.target,
          receipt: execResult.receipt,
        });
        const failureReason = withoutSecrets(
          typeof execResult.result === "string" && execResult.result.trim().length > 0
            ? execResult.result
            : `Delegated tool "${request.toolName}" failed in System-2 executor.`,
        );
        return {
          executed: false,
          outcome: "failed",
          blockedBy: "executor-error",
          reason: failureReason,
          result: execResult.result,
          sequenceEvaluation: seqEval,
          outcomeRecord,
        };
      }

      this.executedCount += 1;
      const outcomeRecord = ledger.recordToolResult({
        tool: request.toolName,
        input:
          typeof request.input === "object" && request.input !== null
            ? (request.input as Record<string, unknown>)
            : String(request.input ?? ""),
        result: ledgerResultPayload,
        callOutcome: "done",
        ok: true,
        explicitKind: execResult.explicitKind,
        target: execResult.target,
        receipt: execResult.receipt,
      });

      const serializedInput =
        typeof request.input === "string"
          ? request.input
          : JSON.stringify(request.input ?? {});
      const serializedResult =
        typeof execResult.result === "string"
          ? execResult.result
          : JSON.stringify(execResult.result);
      const busReceipt: ToolExecutionReceipt = this.utteranceBus.recordTracedCallReceipt({
        turnId: request.turnId,
        sessionId: request.sessionId,
        call: {
          tool: request.toolName,
          input: serializedInput,
          outcome: "done",
          result: serializedResult,
        },
        explicitKind: outcomeRecord.kind,
        target: outcomeRecord.target,
        receiptToken: outcomeRecord.receipt,
      });
      if (busReceipt.outcome === "verified") {
        this.stancePolicy.anchorFromToolReceipt({
          claimKey: `${request.toolName}:${outcomeRecord.target ?? request.turnId}`,
          stanceSummary: outcomeRecord.summary,
          canonicalValue:
            typeof execResult.result === "number" || typeof execResult.result === "string"
              ? String(execResult.result)
              : outcomeRecord.summary,
          receipt: busReceipt.verifiedToolReceipt,
        });
      }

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
        outcome: "ok",
        blockedBy: "none",
        reason: `Executed "${request.toolName}" through System-2 ToolSequenceGuard & OutcomeLedger.`,
        result: execResult.result,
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
        explicitKind: "failed",
        result: message,
      });
      return {
        executed: false,
        outcome: "failed",
        blockedBy: "executor-error",
        reason: message,
        sequenceEvaluation: seqEval,
        outcomeRecord,
      };
    }
  }

  /** Emits a spoken Talker chunk strictly through the `ReceiptBoundUtteranceBus`. */
  emitSpokenChunk(chunk: UtteranceChunkInput): UtteranceEmissionDecision {
    return this.utteranceBus.emitChunk(chunk);
  }

  /** Evaluates a candidate spoken reply under Astra's Evidence-Anchored Stance Policy + AI Chaperone. */
  evaluateSpokenStance(params: {
    claimKey?: string;
    userMessage: string;
    candidateReply: string;
    counterEvidence?: CounterEvidencePacket | null;
    requestedMirrorGain?: unknown;
  }): StanceEvaluationResult & { chaperoneBlocked: boolean; mirrorGainApplied: number } {
    const stance = this.stancePolicy.evaluateReplyAgainstStance(params);
    const chaperone = evaluateAiChaperoneReply(stance.replyText, {
      requestedMirrorGain: params.requestedMirrorGain ?? 0,
    });
    return {
      ...stance,
      replyText: chaperone.replyText,
      chaperoneBlocked: chaperone.blocked,
      mirrorGainApplied: chaperone.mirrorGain.gain,
    };
  }

  /**
   * Verifies any System-1 candidate reply strictly against System-2's `OutcomeLedger`,
   * `ReceiptBoundUtteranceBus` receipts, and AI Chaperone emotional-safety rules.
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
    const chaperone = evaluateAiChaperoneReply(base.replyText, { requestedMirrorGain: 0 });
    if (chaperone.blocked) {
      return {
        guarded: true,
        replyText: chaperone.replyText,
        originalReplyText: candidateReply,
        recommendedState: base.recommendedState,
        cautionNotice: chaperone.reason,
        telemetry: base.telemetry,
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
    this.utteranceBus.completeTurn(turnId);
    this.tokenAuthority.revokeTurn(turnId);
    this.pruneTurnLedgers();
    return existed;
  }

  /** Synchronously cancels System-1 speech, aborts System-2 tool execution, scrubs audio ring, and revokes turn tokens. */
  bargeIn(turnId: string, reason = "user_barge_in"): boolean {
    this.bargeInCount += 1;
    this.tokenAuthority.revokeTurn(turnId);
    const talked = this.talker.bargeIn(turnId);
    this.utteranceBus.bargeIn(turnId, reason);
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

  /** Synchronously executes barge-in and returns the full SentinelPlane abort + audio scrub receipt. */
  bargeInWithReceipt(turnId: string, reason = "user_barge_in"): UtteranceBusBargeInResult {
    this.bargeInCount += 1;
    this.tokenAuthority.revokeTurn(turnId);
    this.talker.bargeIn(turnId);
    const ctrl = this.turnAborts.get(turnId);
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort();
    }
    this.turnAborts.delete(turnId);
    this.pruneTurnLedgers();
    return this.utteranceBus.bargeIn(turnId, reason);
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
      this.bargeIn(turnId, "orchestrator_dispose");
    }
    this.turnAborts.clear();
    this.turnLedgers.clear();
    if (this.ownsUtteranceBus) {
      this.utteranceBus.dispose();
    }
    this.stancePolicy.clear();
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

// --- Real Production System-2 Executor (Zero Demo Stubs) ------------------

export type ProductionTalkerCustomHandler = (
  input: Record<string, unknown>,
  ctx: { turnId: string; sessionId: string; signal: AbortSignal },
) => Promise<number | string | Record<string, unknown>> | number | string | Record<string, unknown>;

export interface ProductionTalkerReasonerExecutorDeps {
  /** Active workspace root confining local read-only file/dir lookups. */
  getWorkspaceDir?: () => string;
  /** Clock provider for deterministic tests (`get_time` and `calculate` date math). */
  now?: () => Date;
  /** Optional live daemon/brain service handlers (`calendar_read`, `memory_search`, `build_status_read`, `active_window_context`, ...). */
  handlers?: Partial<Record<string, ProductionTalkerCustomHandler>>;
}

function makeToolReceipt(
  turnId: string,
  sessionId: string,
  toolName: string,
  input: unknown,
  result: unknown,
): string {
  const digest = createHash("sha256")
    .update(
      [
        "astra-system2-receipt-v1",
        turnId,
        sessionId,
        toolName,
        canonicalizeValue(input),
        canonicalizeValue(result),
      ].join("|"),
    )
    .digest("hex")
    .slice(0, 24);
  return `sha256:${digest}`;
}

function asInputRecord(input: unknown): Record<string, unknown> {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return {};
}

function parseExactFiniteNumber(formatted: string): number | null {
  const trimmed = formatted.trim();
  if (!/^-?[\d,]+(?:\.\d+)?$/.test(trimmed)) return null;
  const parsed = Number(trimmed.replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

const MAX_READ_FILE_BYTES = 128 * 1024;
const SKIP_SEARCH_DIRS = new Set([".git", "node_modules", "dist", "out", "build", ".next"]);

async function safeSearchWorkspace(
  rootDir: string,
  query: string,
  limit = 20,
): Promise<string[]> {
  const needle = query.toLowerCase();
  const matches: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  let visited = 0;

  while (queue.length > 0 && matches.length < limit && visited < 400) {
    const current = queue.shift();
    if (!current) break;
    visited += 1;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (matches.length >= limit) break;
      if (SKIP_SEARCH_DIRS.has(entry.name)) continue;
      const fullPath = resolve(current.dir, entry.name);
      if (isSensitivePath(fullPath) || isPrivatePath(fullPath, { workspace: rootDir })) continue;
      const rel = relative(rootDir, fullPath).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (current.depth < 4) {
          queue.push({ dir: fullPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (!needle || rel.toLowerCase().includes(needle)) {
        matches.push(rel);
      }
    }
  }
  return matches;
}

/**
 * Builds the REAL production System-2 tool executor for `TalkerReasonerOrchestrator`
 * (wired in both `companionHandlers.ts` and `voiceControl.ts` — ZERO dry-run stubs!).
 *
 * Executes real built-in read-only / deterministic tools (`calculate`, `get_time`,
 * `ship_status`, workspace-confined `read_file` / `list_dir` / `search_files`, plus live
 * injected daemon/brain read-only handlers) with cryptographic SHA-256 `OutcomeLedger`
 * receipts, and fails closed (`ok: false`) on any unsupported, unsafe, or failing call.
 */
export function createProductionTalkerReasonerExecutor(
  deps: ProductionTalkerReasonerExecutorDeps = {},
): System2ToolExecutor {
  const nowFn = deps.now ?? (() => new Date());

  return async ({ toolName, input, turnId, sessionId, signal }) => {
    if (signal.aborted) {
      return {
        ok: false,
        result: "Aborted by barge-in.",
        explicitKind: "cancelled",
      };
    }

    const cleanName = toolName.trim().toLowerCase();
    const record = asInputRecord(input);

    // 1. Real deterministic calculation (`src/core/calc.ts`)
    if (cleanName === "calculate" || cleanName === "calc" || cleanName === "math") {
      const expr =
        typeof input === "string"
          ? input
          : typeof record["expression"] === "string"
            ? record["expression"]
            : typeof record["sum"] === "string"
              ? record["sum"]
              : typeof record["query"] === "string"
                ? record["query"]
                : typeof record["input"] === "string"
                  ? record["input"]
                  : "";
      if (!expr.trim()) {
        return {
          ok: false,
          result: 'Tool "calculate" requires a non-empty "expression".',
          explicitKind: "failed",
        };
      }
      try {
        const formatted = calculate(expr, nowFn());
        const numeric = parseExactFiniteNumber(formatted);
        const resultValue: number | string = numeric !== null ? numeric : formatted;
        return {
          ok: true,
          result: resultValue,
          target: expr.trim(),
          receipt: makeToolReceipt(turnId, sessionId, cleanName, expr.trim(), resultValue),
          explicitKind: "verified_complete",
        };
      } catch (err) {
        return {
          ok: false,
          result: withoutSecrets(err instanceof Error ? err.message : String(err)),
          target: expr.trim(),
          explicitKind: "failed",
        };
      }
    }

    // 2. Real local clock (`src/core/clock.ts`)
    if (
      cleanName === "get_time" ||
      cleanName === "current_time" ||
      cleanName === "clock" ||
      cleanName === "time"
    ) {
      const d = nowFn();
      const line = clockLine(d);
      const payload = {
        clock: line,
        iso: d.toISOString(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        summary: line,
      };
      return {
        ok: true,
        result: payload,
        target: "system-clock",
        receipt: makeToolReceipt(turnId, sessionId, cleanName, input, payload),
        explicitKind: "verified_complete",
      };
    }

    // 3. Real local host telemetry (`src/core/status.ts`)
    if (cleanName === "ship_status" || cleanName === "get_status" || cleanName === "system_status") {
      const status = await readShipStatus();
      if (signal.aborted) {
        return { ok: false, result: "Aborted by barge-in.", explicitKind: "cancelled" };
      }
      const summary = describeShipStatus(status);
      const payload = { summary, status };
      return {
        ok: true,
        result: payload,
        target: "local-host",
        receipt: makeToolReceipt(turnId, sessionId, cleanName, input, summary),
        explicitKind: "verified_complete",
      };
    }

    // 4. Workspace-confined read-only file inspection (fails closed outside workspace & on sensitive paths!)
    if (cleanName === "read_file" || cleanName === "list_dir" || cleanName === "search_files") {
      const rawWorkspace = deps.getWorkspaceDir?.()?.trim();
      if (!rawWorkspace) {
        return {
          ok: false,
          result: `Tool "${cleanName}" requires an active workspace directory.`,
          explicitKind: "failed",
        };
      }
      const workspaceRoot = canonicalSync(resolve(rawWorkspace));
      const rawTarget =
        typeof input === "string"
          ? input
          : typeof record["path"] === "string"
            ? record["path"]
            : typeof record["dir"] === "string"
              ? record["dir"]
              : "";

      if (cleanName === "search_files") {
        const query =
          typeof record["query"] === "string"
            ? record["query"]
            : typeof record["pattern"] === "string"
              ? record["pattern"]
              : rawTarget;
        const matches = await safeSearchWorkspace(workspaceRoot, query.trim());
        const payload = {
          query: query.trim(),
          matches,
          summary: `Found ${matches.length} workspace file(s) matching "${query.trim() || "*"}".`,
        };
        return {
          ok: true,
          result: payload,
          target: query.trim() || ".",
          receipt: makeToolReceipt(turnId, sessionId, cleanName, query.trim(), matches),
          explicitKind: "verified_complete",
        };
      }

      if (cleanName === "read_file" && !rawTarget.trim()) {
        return {
          ok: false,
          result: 'Tool "read_file" requires a non-empty workspace "path".',
          explicitKind: "failed",
        };
      }

      const resolvedTarget = canonicalSync(resolve(workspaceRoot, rawTarget.trim() || "."));
      if (!isInside(resolvedTarget, workspaceRoot)) {
        return {
          ok: false,
          result: `Refused "${cleanName}": target path is outside the active workspace.`,
          target: rawTarget.trim(),
          explicitKind: "failed",
        };
      }
      if (isSensitivePath(resolvedTarget) || isPrivatePath(resolvedTarget, { workspace: workspaceRoot })) {
        return {
          ok: false,
          result: `Refused "${cleanName}": target path is a sensitive or private file requiring explicit user approval.`,
          target: rawTarget.trim(),
          explicitKind: "failed",
        };
      }

      if (cleanName === "list_dir") {
        try {
          const entries = await readdir(resolvedTarget, { withFileTypes: true });
          const safeNames = entries
            .filter((entry) => {
              const child = resolve(resolvedTarget, entry.name);
              return (
                !isSensitivePath(child) && !isPrivatePath(child, { workspace: workspaceRoot })
              );
            })
            .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
            .sort();
          const relTarget = relative(workspaceRoot, resolvedTarget).replace(/\\/g, "/") || ".";
          const payload = {
            path: relTarget,
            entries: safeNames,
            summary: `Listed ${safeNames.length} entries in ${relTarget}.`,
          };
          return {
            ok: true,
            result: payload,
            target: relTarget,
            receipt: makeToolReceipt(turnId, sessionId, cleanName, relTarget, safeNames),
            explicitKind: "verified_complete",
          };
        } catch (err) {
          return {
            ok: false,
            result: withoutSecrets(err instanceof Error ? err.message : String(err)),
            target: rawTarget.trim(),
            explicitKind: "failed",
          };
        }
      }

      // read_file
      try {
        const info = await stat(resolvedTarget);
        if (!info.isFile()) {
          return {
            ok: false,
            result: `Refused "read_file": "${rawTarget.trim()}" is not a regular file.`,
            target: rawTarget.trim(),
            explicitKind: "failed",
          };
        }
        if (info.size > MAX_READ_FILE_BYTES) {
          return {
            ok: false,
            result: `Refused "read_file": file exceeds ${MAX_READ_FILE_BYTES} byte limit.`,
            target: rawTarget.trim(),
            explicitKind: "failed",
          };
        }
        const content = withoutSecrets(await readFile(resolvedTarget, "utf8"));
        const relTarget = relative(workspaceRoot, resolvedTarget).replace(/\\/g, "/");
        return {
          ok: true,
          result: content,
          target: relTarget,
          receipt: makeToolReceipt(turnId, sessionId, cleanName, relTarget, content),
          explicitKind: "verified_complete",
        };
      } catch (err) {
        return {
          ok: false,
          result: withoutSecrets(err instanceof Error ? err.message : String(err)),
          target: rawTarget.trim(),
          explicitKind: "failed",
        };
      }
    }

    // 5. Live injected read-only service handlers (calendar, episodic memory, build status, active window)
    const customHandler = deps.handlers?.[cleanName] ?? deps.handlers?.[toolName];
    if (typeof customHandler === "function") {
      try {
        const value = await customHandler(record, { turnId, sessionId, signal });
        if (signal.aborted) {
          return { ok: false, result: "Aborted by barge-in.", explicitKind: "cancelled" };
        }
        return {
          ok: true,
          result: value,
          target: cleanName,
          receipt: makeToolReceipt(turnId, sessionId, cleanName, record, value),
          explicitKind: "verified_complete",
        };
      } catch (err) {
        return {
          ok: false,
          result: withoutSecrets(err instanceof Error ? err.message : String(err)),
          target: cleanName,
          explicitKind: "failed",
        };
      }
    }

    // 6. Fail closed on any unregistered or mutating/privileged tool!
    return {
      ok: false,
      result: `Tool "${toolName}" is not registered for autonomous System-2 delegated execution.`,
      target: toolName,
      explicitKind: "failed",
    };
  };
}

// --- Automatic Spoken Talker–Reasoner Intent Detection (P1-4a) ------------

export interface DelegatableSpokenIntent {
  toolName: "calculate" | "get_time" | "ship_status";
  input: Record<string, unknown>;
  backchannelText: string;
  displayExpression?: string;
}

const SPOKEN_TIME_QUERY_RE =
  /^(?:(?:hey|ok|okay|astra(?:\s+navi)?|ai-?chan|please|tell\s+me|can\s+you\s+tell\s+me|could\s+you\s+tell\s+me)[,\s]+)*(?:what(?:['’]s|\s+is)\s+the\s+(?:current\s+)?time|what\s+time\s+is\s+it)(?:\s+(?:right\s+)?now)?[\s.!?]*$/i;

const SPOKEN_STATUS_QUERY_RE =
  /^(?:(?:hey|ok|okay|astra(?:\s+navi)?|ai-?chan|please)[,\s]+)*(?:check|show(?:\s+me)?|what(?:['’]s|\s+is))\s+(?:the\s+)?(?:system|ship|pc|host|hardware)\s+status[\s.!?]*$/i;

const MATH_LEADIN_RE =
  /^(?:(?:hey|ok|okay|astra(?:\s+navi)?|ai-?chan|please|quick\s+question|tell\s+me|can\s+you(?:\s+tell\s+me)?|could\s+you(?:\s+tell\s+me)?)[,\s]+)*(?:what(?:['’]s|\s+is)|how\s+much\s+is|calculate|compute|evaluate|solve|work\s+out|find(?:\s+the\s+value\s+of)?)\s+/i;

const MATH_TRAILER_RE = /(?:\s+(?:please|for\s+me|right\s+now|equals|equal))?[\s.!?]*$/i;

const ISO_DATE_RE = /^\d{4}-\d{1,2}-\d{1,2}$/;

/**
 * Normalizes a spoken arithmetic phrase (e.g. `"What is 37 times 23?"`, `"Calculate 37 * 23."`,
 * `"How much is 15 percent of 240?"`, `"What is the square root of 144?"`) into an exact
 * expression accepted by `src/core/calc.ts`, returning `null` for non-math prose.
 */
function extractSpokenMathExpression(
  utterance: string,
): { expression: string; displayExpression: string } | null {
  const trimmed = utterance.replace(/\s+/g, " ").trim();
  if (!trimmed || trimmed.length > 180) return null;

  let candidate = trimmed.replace(MATH_LEADIN_RE, "").replace(MATH_TRAILER_RE, "").trim();
  if (!candidate) return null;
  const displayExpression = candidate;

  candidate = candidate
    .replace(/−/g, "-")
    .replace(/\b(?:the\s+)?square\s+root\s+of\s+(-?[\d.,]+)/gi, "sqrt($1)")
    .replace(/(-?[\d.,]+)\s+squared\b/gi, "($1 ^ 2)")
    .replace(/(-?[\d.,]+)\s+cubed\b/gi, "($1 ^ 3)")
    .replace(/(-?[\d.,]+)\s+percent\s+of\b/gi, "$1% of")
    .replace(/\bmultiplied\s+by\b/gi, "*")
    .replace(/\bdivided\s+by\b/gi, "/")
    .replace(/\bto\s+the\s+power\s+of\b/gi, "^")
    .replace(/\btimes\b/gi, "*")
    .replace(/\bplus\b/gi, "+")
    .replace(/\bminus\b/gi, "-")
    .replace(/\bmodulo\b/gi, "mod")
    .replace(/(?<=[\d)])\s*[x×·]\s*(?=[-(]|\d)/gi, " * ")
    .replace(/(?<=[\d)])\s*÷\s*(?=[-(]|\d)/g, " / ")
    .replace(/(?<=[\d)])\s+over\s+(?=[-(]|\d)/gi, " / ")
    .replace(/\s+/g, " ")
    .trim();

  if (!candidate || ISO_DATE_RE.test(candidate)) return null;
  if (!/\d/.test(candidate)) return null;

  // Require a genuine binary operator, percent-of, or math function (never bare numbers/negatives).
  const hasMathOp =
    /(?:[\d)%!]\s*[+\-*/^]\s*[-(]?\s*[\d.(])|\bmod\b|\bsqrt\(|%\s*of\b/i.test(candidate);
  if (!hasMathOp) return null;

  // Reject any expression containing leftover prose words outside calc's safe token set.
  const withoutSafeKeywords = candidate.replace(/\b(?:sqrt|mod|of|pi)\b/gi, "");
  if (!/^[\d.,\s()+\-*/^%!]+$/.test(withoutSafeKeywords)) return null;

  return { expression: candidate, displayExpression };
}

/**
 * Deterministically detects safe, local read-only spoken intents (`calculate`, `get_time`,
 * `ship_status`) eligible for automatic System-1 -> System-2 Talker–Reasoner delegation
 * during ordinary desktop voice turns — zero LLM guessing and zero manual RPC calls required.
 */
export function detectDelegatableSpokenIntent(utterance: string): DelegatableSpokenIntent | null {
  const clean = utterance.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > 220) return null;

  if (SPOKEN_TIME_QUERY_RE.test(clean)) {
    return {
      toolName: "get_time",
      input: {},
      backchannelText: "On it — checking the time.",
    };
  }

  if (SPOKEN_STATUS_QUERY_RE.test(clean)) {
    return {
      toolName: "ship_status",
      input: {},
      backchannelText: "On it — checking system status.",
    };
  }

  const math = extractSpokenMathExpression(clean);
  if (math) {
    return {
      toolName: "calculate",
      input: { expression: math.expression },
      backchannelText: "On it — calculating that now.",
      displayExpression: math.displayExpression,
    };
  }

  return null;
}

/**
 * Formats a concise, honest spoken reply strictly from a verified System-2 `OutcomeLedger`
 * `verified_complete` result (returns `null` unless execution succeeded with a verified receipt).
 */
export function formatVerifiedDelegatedReply(
  intent: DelegatableSpokenIntent,
  outcome: DelegatedToolCallOutcome,
): string | null {
  if (
    !outcome.executed ||
    outcome.outcome !== "ok" ||
    outcome.outcomeRecord?.kind !== "verified_complete"
  ) {
    return null;
  }

  if (intent.toolName === "calculate") {
    if (typeof outcome.result !== "number" && typeof outcome.result !== "string") return null;
    const label = intent.displayExpression?.trim() || String(intent.input["expression"] ?? "That");
    return withoutSecrets(`${label} is ${String(outcome.result)}.`);
  }

  if (intent.toolName === "get_time" || intent.toolName === "ship_status") {
    if (typeof outcome.result === "string" && outcome.result.trim()) {
      return withoutSecrets(outcome.result.trim());
    }
    if (outcome.result && typeof outcome.result === "object") {
      const summary = (outcome.result as Record<string, unknown>)["summary"];
      if (typeof summary === "string" && summary.trim()) {
        return withoutSecrets(summary.trim());
      }
    }
  }

  return null;
}
