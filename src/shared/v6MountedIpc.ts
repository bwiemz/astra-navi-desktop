/**
 * Shared TypeScript IPC contracts for Roadmap v6.0 Track 2 mounted vertical surfaces.
 * Type-only module (zero runtime code, zero preload chunks).
 */
import type {
  CrashHealthStatus,
  CrashReportPreview,
  ExportCrashReportResult,
} from "../core/crashReport.ts";
import type { CrashpadSummary } from "../core/crashSummary.ts";
import type {
  EffectiveQuantProfileResolution,
  GpuQuantProfile,
  LlamaServerFp4Support,
  NvidiaGpuDetectionResult,
} from "../core/gpuQuantSupport.ts";
import type {
  InterruptionEventRecord,
  InterruptionTelemetrySummary,
  InterruptionUserReaction,
} from "../core/interruptionTelemetry.ts";
import type {
  ReleaseChannel,
  RollbackEvent,
  SafeModeRollbackNotice,
  SignedUpdaterStatus,
} from "../core/signedUpdater.ts";
import type {
  McpElicitationAction,
  McpElicitationUrlBanner,
  ValidatedFormField,
} from "../core/mcpElicitation.ts";
import type {
  BitemporalEpisodicRecord,
  CoreWorkingFact,
  MemoryOsStats,
  ProceduralSkillRecord,
  ResourceArtifactRecord,
  SemanticNote,
  WorkingScratchpadItem,
} from "../core/memoryOs.ts";
import type {
  ErasureCascadePreviewResult,
  ErasureCascadeReceipt,
} from "../core/erasureCascade.ts";
import type { AnlifeExportSummary, AnlifeImportSummary } from "../core/anlifeBundle.ts";

// ─── 1. Updates, Safe Mode Rollback & Zero-PII Crashpad Diagnostics ──────────

export interface GpuQuantStatusView {
  gpuDetection: NvidiaGpuDetectionResult;
  llamaFp4Support: LlamaServerFp4Support;
  resolution: EffectiveQuantProfileResolution;
}

export interface CrashpadSummariesView {
  dumpsDir: string;
  summaries: CrashpadSummary[];
  purgedRawDumps: number;
  prunedExpiredDumps: number;
}

export interface BetaDiagnosticsBridge {
  gpuQuantStatus(req?: {
    preferredQuant?: GpuQuantProfile;
    optInFp4?: boolean;
    evalNonRegressionVerified?: boolean;
    artifactAvailable?: boolean;
  }): Promise<GpuQuantStatusView>;
  updaterStatus(): Promise<SignedUpdaterStatus | null>;
  updaterSetChannel(channel: ReleaseChannel): Promise<SignedUpdaterStatus>;
  updaterRollback(
    reason?: string,
  ): Promise<{ ok: boolean; event?: RollbackEvent; reason?: string }>;
  updaterSafeModeNotice(): Promise<SafeModeRollbackNotice | null>;
  updaterDismissSafeModeNotice(): Promise<{ dismissed: boolean }>;
  crashHealthStatus(): Promise<CrashHealthStatus | null>;
  crashReportsSetEnabled(enabled: boolean): Promise<CrashHealthStatus>;
  crashReportPreview(crashId?: string): Promise<CrashReportPreview | null>;
  crashReportExport(approvalDigest: string): Promise<ExportCrashReportResult>;
  crashpadSummaries(): Promise<CrashpadSummariesView>;
  crashpadProcessNow(): Promise<CrashpadSummariesView>;
  interruptionSummary(): Promise<InterruptionTelemetrySummary | null>;
  interruptionRecordReaction(req: {
    eventId?: string;
    reaction: Exclude<InterruptionUserReaction, "pending">;
  }): Promise<InterruptionEventRecord | null>;
  interruptionExportJsonl(): Promise<string>;
}

// ─── 2. Live MCP 2026-07-28 Elicitation Interactive Modal ────────────────────

export interface McpElicitationPendingPrompt {
  readonly requestId: string;
  readonly mode: "form" | "url";
  readonly serverId: string;
  readonly message: string;
  readonly createdAtIso: string;
  readonly highImpact: boolean;
  readonly stepUpRequired: boolean;
  readonly stepUpReason?: string;
  /** Form mode fields (present when `mode === "form"`). */
  readonly fields?: readonly ValidatedFormField[];
  readonly sensitiveFields?: readonly string[];
  readonly neverAutoFillCredentials?: true;
  /** URL mode verified origin banner (present when `mode === "url"`). */
  readonly elicitationId?: string;
  readonly banner?: McpElicitationUrlBanner;
}

export interface McpElicitationDecisionPayload {
  readonly requestId: string;
  readonly action: McpElicitationAction;
  readonly content?: Readonly<Record<string, string | number | boolean>>;
  readonly explicitSensitiveConsent?: boolean;
}

export interface McpElicitationRespondResult {
  readonly ok: boolean;
  readonly requestId: string;
  readonly error?: string;
}

export interface McpElicitationResolvedEvent {
  readonly requestId: string;
  readonly action: McpElicitationAction;
  readonly ok: boolean;
  readonly reason?: string;
}

export interface McpElicitationBridge {
  pending(): Promise<McpElicitationPendingPrompt[]>;
  respond(payload: McpElicitationDecisionPayload): Promise<McpElicitationRespondResult>;
  onPrompt(listener: (prompt: McpElicitationPendingPrompt) => void): () => void;
  onResolved(listener: (event: McpElicitationResolvedEvent) => void): () => void;
}

// ─── 3. Memory OS 6-Tier, 7-Surface Erasure Cascade & .anlife Bundles ────────

export interface MemoryOsCompartmentSummaryView {
  readonly compartmentId: string;
  readonly label: string;
  readonly epoch: number;
  readonly entryCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MemoryOsSnapshotView {
  readonly stats: MemoryOsStats;
  readonly tiers: {
    readonly coreFacts: CoreWorkingFact[];
    readonly scratchpad: WorkingScratchpadItem[];
    readonly episodicEvents: BitemporalEpisodicRecord[];
    readonly semanticNotes: SemanticNote[];
    readonly proceduralSkills: ProceduralSkillRecord[];
    readonly resourceArtifacts: ResourceArtifactRecord[];
    readonly compartments: MemoryOsCompartmentSummaryView[];
    readonly erasedCompartmentCount: number;
  };
}

export interface MemoryOsAddFactInput {
  readonly tier: "core" | "episodic";
  readonly keyOrEntity: string;
  readonly attribute?: string;
  readonly value: string;
  readonly compartmentId?: string;
  readonly pinned?: boolean;
}

export interface MemoryOsBridge {
  snapshot(options?: { limit?: number; compartmentId?: string }): Promise<MemoryOsSnapshotView>;
  queryTimeline(options?: {
    entity?: string;
    attribute?: string;
    query?: string;
    asOfValid?: string;
    includeSuperseded?: boolean;
    limit?: number;
  }): Promise<BitemporalEpisodicRecord[]>;
  addFact(input: MemoryOsAddFactInput): Promise<
    | { ok: true; id: string; snapshot: MemoryOsSnapshotView }
    | { ok: false; error: string }
  >;
}

export interface ErasureCascadeRunInput {
  readonly targetIds?: readonly string[];
  readonly matchTokens?: readonly string[];
  readonly compartmentId?: string;
  readonly reason: string;
}

export interface ErasureReceiptView {
  readonly receipt: ErasureCascadeReceipt;
  readonly verified: boolean;
}

export interface ErasureCascadeRunView {
  readonly ok: true;
  readonly receipt: ErasureCascadeReceipt;
  readonly verified: boolean;
  readonly complete: boolean;
  readonly incompleteSurfaces: readonly string[];
  readonly residualSurfaces: number;
  readonly totalSurfaces: 7;
}

export type ErasureCascadePreviewView =
  | { readonly ok: true; readonly preview: ErasureCascadePreviewResult }
  | { readonly ok: false; readonly error: string };

export interface ErasureCascadeBridge {
  preview(
    input: Omit<ErasureCascadeRunInput, "reason">,
  ): Promise<ErasureCascadePreviewView>;
  run(
    input: ErasureCascadeRunInput,
  ): Promise<ErasureCascadeRunView | { ok: false; error: string }>;
  listReceipts(): Promise<ErasureReceiptView[]>;
}

export interface AnlifeExportActionInput {
  readonly passphrase: string;
  readonly outputPath?: string;
}

export interface AnlifeImportActionInput {
  readonly passphrase: string;
  readonly inputPath?: string;
}

export type AnlifeExportActionResult =
  | { ok: true; canceled: false; summary: AnlifeExportSummary }
  | { ok: false; canceled: boolean; error?: string };

export type AnlifeImportActionResult =
  | { ok: true; canceled: false; summary: AnlifeImportSummary }
  | { ok: false; canceled: boolean; error?: string };

export interface AnlifeBundleBridge {
  exportBundle(input: AnlifeExportActionInput): Promise<AnlifeExportActionResult>;
  importBundle(input: AnlifeImportActionInput): Promise<AnlifeImportActionResult>;
}

export interface ExclusionRuleView {
  readonly id: string;
  readonly apps: readonly string[];
  readonly urls: readonly string[];
  readonly paths: readonly string[];
  readonly reason?: string;
  readonly locked: boolean;
  readonly createdAt: string;
}

export interface ExclusionsBridge {
  list(): Promise<{ ok: boolean; rules: ExclusionRuleView[]; error?: string }>;
  add(input: {
    apps?: readonly string[];
    urls?: readonly string[];
    paths?: readonly string[];
    reason?: string;
  }): Promise<{ ok: boolean; rule?: ExclusionRuleView; rules?: ExclusionRuleView[]; error?: string }>;
  remove(id: string): Promise<{ ok: boolean; removed?: boolean; rules?: ExclusionRuleView[]; error?: string }>;
}
