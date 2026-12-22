import type { ToolOutcomeRecord } from "../characterState.ts";
import type { AudioTaintContext } from "../omniAudioInput.ts";
import type { ResourceGovernor, VramBudgetTierId } from "../resourceGovernor.ts";
import type {
  ToolSequenceClassifyOptions,
  ToolSequenceEvaluation,
} from "../riskRules/sequenceGuard.ts";

export interface ReadOnlyTalkerRequestEnvelope {
  readonly turnId: string;
  readonly prompt: string;
  readonly tools: readonly [];
  readonly toolChoice: "none";
  readonly readOnlyTalker: true;
  readonly providerId: VoicePresenceProviderId;
  readonly mirrorGain: number;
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
  readonly vramCeilingMiB: 14848;
  readonly incrementalGpuPowerWatts: number;
  readonly powerCeilingWatts: 40;
  readonly readOnlyTools: readonly [];
  readonly reason: string;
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

export interface System1BackchannelResult {
  turnId: string;
  text: string;
  latencyMs: number;
  sanitized: boolean;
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
