/**
 * Shared IPC contracts for Roadmap v9 Phase `v9.2` Track 1:
 * Taint-Partitioned Dual-Head Native Omni & IFC-Isolated Fast-Weight
 * (`Titans`/`TTT-E2E`/`Mamba-3`/`Huginn`) Shadow-State Runtime
 * (`src/shared/v92OmniShadowIpc.ts`).
 *
 * Pure types + channel constants so `src/preload/workbench.ts` keeps 0 `out/preload/chunks/`.
 */

export const OMNI_SHADOW_IPC_CHANNELS = {
  snapshot: "omni-shadow:snapshot",
  rollbackShadow: "omni-shadow:rollback-shadow",
  zeroizeState: "omni-shadow:zeroize-state",
  selectEngineProfile: "omni-shadow:select-engine-profile",
  runSelfTest: "omni-shadow:run-self-test",
} as const;

export type OmniHeadMode = "thinker_talker_split_fallback" | "native_dual_head_omni";

export type OmniWatermarkBarrierState = "open" | "holding_for_policy" | "committed" | "blocked";

export type OmniAudioProvenanceTag = "OWNER_VERIFIED_SPEECH" | "AMBIENT_AUDIO_UNTRUSTED";

export type FastWeightProvenance =
  | "owner_trusted"
  | "mcp_untrusted"
  | "web_untrusted"
  | "vision_untrusted"
  | "ambient_audio_untrusted";

export type OmniShadowEngineProfileId =
  | "speculative-ar-default"
  | "lumine2-streaming"
  | "rwkv7-o1-recurrent"
  | "block-diffusion-optin"
  | "mamba3-mimo-optin"
  | "titans-shadow-optin"
  | "huginn-looped-optin";

export interface OmniPartitionAuditEventView {
  readonly eventId: string;
  readonly turnId: string;
  readonly kind:
    | "backchannel_emitted"
    | "tool_barrier_opened"
    | "premature_audio_blocked"
    | "policy_watermark_committed"
    | "policy_watermark_denied"
    | "ambient_audio_tagged"
    | "ambient_tool_blocked"
    | "gbnf_invalid_rejected";
  readonly provenanceTag: OmniAudioProvenanceTag | null;
  readonly toolName: string | null;
  readonly watermarkId: string | null;
  readonly latencyMs: number | null;
  readonly detail: string;
  readonly timestampMs: number;
}

export interface DualHeadOmniTelemetryView {
  readonly omniHeadMode: OmniHeadMode;
  readonly nativeDualHeadGraduated: boolean;
  readonly fallbackReason: string | null;
  readonly activeBarrierState: OmniWatermarkBarrierState;
  readonly activeBarrierTurnId: string | null;
  readonly activeWatermarkId: string | null;
  readonly backchannelTargetMs: number;
  readonly hasSamples: boolean;
  readonly backchannelCount: number;
  readonly backchannelP50Ms: number | null;
  readonly backchannelP95Ms: number | null;
  readonly lastBackchannelMs: number | null;
  readonly toolBarriersOpenedCount: number;
  readonly policyWatermarksCommittedCount: number;
  readonly policyWatermarksDeniedCount: number;
  readonly prematureAudioBlockedCount: number;
  readonly prematureAudioLeakedCount: 0;
  readonly ambientAudioTaintTaggedCount: number;
  readonly ambientToolEscalationsBlockedCount: number;
  readonly gbnfValidatedCount: number;
  readonly gbnfValidCount: number;
  readonly gbnfRejectedCount: number;
  readonly gbnfValidityRate: number | null;
  readonly recentEvents: readonly OmniPartitionAuditEventView[];
}

export interface FastWeightShadowRollbackEventView {
  readonly eventId: string;
  readonly turnId: string;
  readonly provenance: FastWeightProvenance;
  readonly engineProfile: OmniShadowEngineProfileId;
  readonly reason: string;
  readonly preSha256: string;
  readonly shadowPoisonedSha256: string;
  readonly postSha256: string;
  readonly mutatedBytesDiscarded: number;
  readonly survivingPoisonedBytes: 0;
  readonly byteIdenticalVerified: boolean;
  readonly rollbackLatencyMs: number;
  readonly timestampMs: number;
}

export interface FastWeightShadowStateView {
  readonly sealedFile: string;
  readonly persisted: boolean;
  readonly sealedBytes: number;
  readonly tensorByteLength: number;
  readonly baseSha256: string | null;
  readonly stateEpoch: number;
  readonly erasureEpoch: number;
  readonly activeShadowTurnCount: number;
  readonly activeShadowTurnIds: readonly string[];
  readonly totalShadowTurnsIsolated: number;
  readonly totalTrustedCommits: number;
  readonly totalRollbacks: number;
  readonly totalTaintAutoRollbacks: number;
  readonly totalMutatedBytesDiscarded: number;
  readonly totalSurvivingPoisonedBytes: 0;
  readonly lastRollbackByteIdentical: boolean | null;
  readonly lastZeroizedAtMs: number | null;
  readonly lastZeroizedBytes: number;
  readonly rollbackHistory: readonly FastWeightShadowRollbackEventView[];
}

export interface OmniShadowEngineSummaryView {
  readonly requestedProfile: OmniShadowEngineProfileId;
  readonly activeProfile: OmniShadowEngineProfileId;
  readonly fallbackOccurred: boolean;
  readonly fallbackCode: string | null;
  readonly fallbackReason: string | null;
  readonly nextGenProfiles: readonly {
    readonly id: "mamba3-mimo-optin" | "titans-shadow-optin" | "huginn-looped-optin";
    readonly label: string;
    readonly selectable: boolean;
    readonly active: boolean;
    readonly reason: string;
  }[];
}

export interface OmniShadowSnapshotView {
  readonly vaultLocked: boolean;
  readonly omni: DualHeadOmniTelemetryView;
  readonly shadowState: FastWeightShadowStateView;
  readonly engine: OmniShadowEngineSummaryView;
  readonly lastSelfTestSummary: string | null;
  readonly lastUpdatedAtMs: number;
}

export interface OmniShadowActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly snapshot: OmniShadowSnapshotView;
}

export interface OmniShadowWorkbenchBridge {
  getSnapshot(): Promise<OmniShadowSnapshotView>;
  rollbackShadow(reason?: string): Promise<OmniShadowActionResult>;
  zeroizeState(reason?: string): Promise<OmniShadowActionResult>;
  selectEngineProfile(profile: OmniShadowEngineProfileId): Promise<OmniShadowActionResult>;
  runSelfTest(): Promise<OmniShadowActionResult>;
}
