/**
 * Shared TypeScript IPC contracts for Roadmap v6.1 Track 1:
 * - 4-Row ActionPreview Impact & Counterfactual Dry-Run Cards
 * - Plain-Language IFC & Provenance Drawer (`ShadowIfcTracker`)
 * - 1-Click Bounded Single-Target Declassification (2m / 1 use)
 * - Deterministic Per-Episode Approval Budget Circuit Breaker (3/turn, 6/episode)
 * - Live Chrome 150+ WebMCP (`document.modelContext ?? navigator.modelContext` + declarative forms)
 *   Workbench *Browser Tools* Inspector
 *
 * Strictly type-only module (zero runtime code, zero preload chunks).
 */
import type {
  ActionPreview,
  ApprovalBudgetSnapshot,
} from "../core/riskRules.ts";
import type { TaintLineageSnapshot } from "../core/shadowIfc.ts";
import type {
  RawWebMcpToolDescriptor,
  SanitizedWebMcpTool,
  WebMcpApiSurface,
  WebMcpKillSwitchState,
  WebMcpRegisterPageToolsResult,
  WebMcpSessionBinding,
} from "../core/webMcpBridge.ts";

// ─── 1. Stage Approval Preview, Taint Lineage, Declassification & Budget ─────

export interface DeclassifyTargetOnceRequest {
  /** Optional active permission request ID resolved as `"allow"` after issuing the grant. */
  readonly permissionId?: string;
  readonly toolName: string;
  readonly target: string;
  /** Optional explicit TTL override (strictly clamped to `<= 120_000` ms). */
  readonly ttlMs?: number;
}

export interface DeclassifyTargetOnceResult {
  readonly ok: boolean;
  readonly grantId?: string;
  readonly toolName?: string;
  readonly normalizedTarget?: string;
  readonly expiresAt?: number;
  readonly maxInvocations?: 1;
  /** Always true: single-target declassification NEVER clears session-wide IFC taint. */
  readonly sessionTaintIntact: true;
  readonly error?: string;
}

export interface SavedTaskActionPreviewInput {
  readonly workflowId?: string;
  readonly taskName?: string;
  readonly steps?: readonly {
    readonly id: string;
    readonly tool?: string;
    readonly command?: string;
    readonly action?: string;
    readonly args?: Record<string, string | number | boolean>;
  }[];
}

export interface SavedTaskActionPreviewResult {
  readonly ok: boolean;
  readonly taskName: string;
  readonly previewSummary: string;
  readonly stepPreviews: readonly {
    readonly stepId: string;
    readonly toolName: string;
    readonly previewKind: "listing" | "none" | "read_only";
    readonly actionPreview: ActionPreview;
  }[];
  readonly error?: string;
}

export interface ApprovalPreviewBridge {
  /** Returns live `ShadowIfcTracker` taint lineage metadata for the provenance chip & drawer. */
  getTaintLineage(): Promise<TaintLineageSnapshot>;
  /**
   * 1-click bounded single-target declassification ("Trust this exact target once — 2m / 1 use").
   * Declassifies ONLY `(toolName, normalizedTarget)` for 1 use and <= 120s while keeping
   * session-wide taint intact for every other tool and target.
   */
  declassifyTargetOnce(input: DeclassifyTargetOnceRequest): Promise<DeclassifyTargetOnceResult>;
  /** Computes a pre-flight 4-row `ActionPreview` for a saved task / workflow step list. */
  previewSavedTask(input: SavedTaskActionPreviewInput): Promise<SavedTaskActionPreviewResult>;
  /** Returns deterministic per-turn / per-episode approval budget circuit-breaker state. */
  getApprovalBudget(): Promise<ApprovalBudgetSnapshot>;
  /** Explicitly resets the approval budget circuit breaker ONLY on trusted local owner action. */
  resetApprovalBudget(): Promise<{ ok: boolean; snapshot: ApprovalBudgetSnapshot }>;
}

// ─── 2. Workbench *Browser Tools* Inspector (`WebMCP` Chrome 150+) ───────────

export interface WebMcpDiscoveredOriginSummary {
  readonly exactOrigin: string;
  readonly originHash: string;
  readonly tabId: number;
  readonly approved: boolean;
  readonly apiSurface: WebMcpApiSurface;
  readonly toolCount: number;
  readonly readOnlyCount: number;
  readonly mutatingCount: number;
  readonly declarativeCount: number;
  readonly imperativeCount: number;
  readonly mcptoxStrippedTotal: number;
  readonly lastRegisteredAtMs: number;
}

export interface WebMcpInspectorSnapshot {
  readonly killSwitch: WebMcpKillSwitchState;
  readonly origins: readonly WebMcpDiscoveredOriginSummary[];
  readonly registeredTools: readonly SanitizedWebMcpTool[];
  readonly allowedOrigins: readonly string[];
  readonly taintState: {
    readonly tainted: boolean;
    readonly summary: string;
    readonly webMcpTaintEntries: number;
  };
  readonly handsOff: boolean;
}

export interface WebMcpRegisterRequest {
  readonly binding: WebMcpSessionBinding;
  readonly tools: readonly RawWebMcpToolDescriptor[];
  readonly apiSurface?: WebMcpApiSurface;
}

export interface WebMcpPreviewActionRequest {
  readonly fullName: string;
  readonly args?: Record<string, unknown>;
}

export interface WebMcpWorkbenchBridge {
  getStatus(): Promise<WebMcpInspectorSnapshot>;
  registerPageTools(input: WebMcpRegisterRequest): Promise<WebMcpRegisterPageToolsResult>;
  disableMutations(reason?: string): Promise<WebMcpKillSwitchState>;
  resetMutations(input: {
    captainConfirmed: boolean;
    auditReason?: string;
  }): Promise<WebMcpKillSwitchState>;
  setOriginApproved(input: {
    origin: string;
    approved: boolean;
  }): Promise<{ ok: boolean; allowedOrigins: string[]; error?: string }>;
  previewToolAction(
    input: WebMcpPreviewActionRequest,
  ): Promise<{ ok: boolean; actionPreview?: ActionPreview; error?: string }>;
}
