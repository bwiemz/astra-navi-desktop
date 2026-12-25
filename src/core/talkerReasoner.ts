import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  enforceOutcomeSpeechHonesty,
  OutcomeLedger,
  type OutcomeSpeechHonestyResult,
} from "./characterState.ts";
import {
  AI_CHAPERONE_MAX_MIRROR_GAIN,
  clampProsodyMirrorGain,
  evaluateAiChaperoneReply,
  EvidenceAnchoredStanceController,
  type CounterEvidencePacket,
  type StanceEvaluationResult,
} from "./evidenceStancePolicy.ts";
import {
  evaluateOmniTalkerAudioTokenPolicy,
  type AudioTaintContext,
} from "./omniAudioInput.ts";
import {
  ReceiptBoundUtteranceBus,
  type UtteranceBusBargeInResult,
  type UtteranceChunkInput,
  type UtteranceEmissionDecision,
} from "./receiptUtteranceBus.ts";
import { backedByItsWords } from "./runtimeTruth/receiptMatching.ts";
import type { Tier1SentinelPlane } from "./sentinelPlane.ts";
import { ToolSequenceGuard } from "./riskRules/sequenceGuard.ts";
import { withoutSecrets } from "./secrets.ts";
import { verifySurfaceActionClaimsSync } from "./unifiedActionVerification.ts";
import { runExecuteDelegatedTool } from "./talkerReasoner/delegatedExecution.ts";
import {
  AUDIO_TAINT_SAFE_LOCAL_READ_TOOLS,
  MAX_CONSUMED_TOKEN_IDS,
  MAX_TURN_LEDGERS,
  classifyAudioTaintRestrictedAction,
  containsAffirmativeActionClaim,
  findBannedModel,
  hashDelegatedToolInput,
} from "./talkerReasoner/helpers.ts";
import { buildProductionTalkerReasonerExecutor } from "./talkerReasoner/productionExecutor.ts";
import type {
  DelegatedToolCallOutcome,
  DelegatedToolCallRequest,
  DelegationToken,
  DelegationTokenVerification,
  ProductionTalkerCustomHandler,
  ProductionTalkerReasonerExecutorDeps,
  ReadOnlyTalkerRequestEnvelope,
  System1BackchannelResult,
  System2ToolExecutionResult,
  System2ToolExecutor,
  TalkerReasonerDeploymentTier,
  TalkerReasonerEligibility,
  TalkerReasonerEligibilityCode,
  TalkerReasonerEligibilityOptions,
  VoicePresenceLicenseId,
  VoicePresenceProviderDescriptor,
  VoicePresenceProviderId,
  VoicePresenceProviderPolicyDecision,
  VoicePresenceProviderPolicyOptions,
} from "./talkerReasoner/types.ts";

export {
  AUDIO_TAINT_SAFE_LOCAL_READ_TOOLS,
  classifyAudioTaintRestrictedAction,
  containsAffirmativeActionClaim,
  hashDelegatedToolInput,
};

export type {
  DelegatedToolCallOutcome,
  DelegatedToolCallRequest,
  DelegationToken,
  DelegationTokenVerification,
  ProductionTalkerCustomHandler,
  ProductionTalkerReasonerExecutorDeps,
  ReadOnlyTalkerRequestEnvelope,
  System1BackchannelResult,
  System2ToolExecutionResult,
  System2ToolExecutor,
  TalkerReasonerDeploymentTier,
  TalkerReasonerEligibility,
  TalkerReasonerEligibilityCode,
  TalkerReasonerEligibilityOptions,
  VoicePresenceLicenseId,
  VoicePresenceProviderDescriptor,
  VoicePresenceProviderId,
  VoicePresenceProviderPolicyDecision,
  VoicePresenceProviderPolicyOptions,
};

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
    return runExecuteDelegatedTool(
      {
        handsOff: this.handsOff,
        locked: this.locked,
        sequenceGuard: this.sequenceGuard,
        utteranceBus: this.utteranceBus,
        stancePolicy: this.stancePolicy,
        turnAborts: this.turnAborts,
        executor: this.executor,
        onVerifiedPrefillChunk: this.onVerifiedPrefillChunk,
        ensureLedger: (turnId) => this.ensureLedger(turnId),
        getEligibility: () => this.getEligibility(),
        verifyAndConsumeToken: (token, expected) =>
          this.tokenAuthority.verifyAndConsume(token, expected),
        onBlocked: () => {
          this.blockedCount += 1;
        },
        onExecuted: () => {
          this.executedCount += 1;
        },
      },
      request,
    );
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
    const turnReceipts = this.utteranceBus.getTurnVerifiedToolReceipts(turnId);
    const base = enforceOutcomeSpeechHonesty(candidateReply, ledger, {
      backed: (clause) => backedByItsWords(clause, turnReceipts),
    });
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
    // Asked even with nothing done: "Done, Wi-Fi is off" is a claim without a word for a deed.
    const unified = verifySurfaceActionClaimsSync({
      surface: "voice",
      text: base.replyText,
      receipts: turnReceipts,
      outcomeLedger: ledger,
    });
    if (!unified.verified) {
      return {
        guarded: true,
        replyText: unified.text,
        originalReplyText: candidateReply,
        recommendedState: summary.recommendedState,
        cautionNotice: unified.reason,
        telemetry: base.telemetry,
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
  return buildProductionTalkerReasonerExecutor(deps);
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
