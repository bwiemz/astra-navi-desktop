/**
 * Pure type definitions for Phase v5.1 Enforced Value-Level Information Flow Control
 * (`CaMeL`/`FIDES` dual-lattice IFC). Zero runtime imports or exports.
 */

export type IfcEnforcementMode = "enforced" | "shadow" | "legacy_turn_lock";

export type IfcIntegrity =
  | "untrusted_external"
  | "derived_trusted"
  | "trusted_user"
  | "trusted_system";

export type IfcConfidentiality =
  | "public"
  | "private_local"
  | "secret_credential"
  | "compartment";

export type ShadowIfcVerdict = "allow" | "ask" | "blocked";

export type IfcControlFlowPosition =
  | "tool_selector"
  | "shell_command"
  | "url_host"
  | "recipient"
  | "file_write_target"
  | "privilege_boundary";

export interface IfcControlFlowFinding {
  readonly position: IfcControlFlowPosition;
  readonly field: string;
  readonly reason: string;
}

export interface IfcKillSwitchState {
  readonly active: boolean;
  readonly reason: string | null;
  readonly triggeredAtMs: number | null;
}

export interface IfcValueLabel {
  readonly integrity: IfcIntegrity;
  readonly confidentiality: IfcConfidentiality;
  readonly provenanceChain: readonly string[];
  readonly taintSources: readonly string[];
  readonly compartments?: readonly string[];
}

export interface ShadowIfcContextSnapshot {
  readonly workspace?: string;
  readonly home?: string;
  readonly readOutsideText?: boolean;
  readonly onlyLocalReadOnlyOutsideText?: boolean;
  readonly visualTaint?: boolean;
  /** Alias for `visualTaint` set automatically on every Phase v7.3 vision-sidecar turn. */
  readonly visionTainted?: boolean;
  readonly audioTaint?: boolean;
  readonly contextPulseTaint?: boolean;
  readonly mcpTaint?: boolean;
  readonly mcpSchemasOffered?: boolean;
  readonly handsOff?: boolean;
  readonly locked?: boolean;
  readonly away?: boolean;
  readonly pointerTakenOver?: boolean;
  readonly privateDirs?: readonly string[];
  readonly protectedFiles?: readonly string[];
  readonly weatherAllowedPlaces?: readonly string[];
  readonly isKnownAddress?: (url: string) => boolean;
  /** Active enforcement mode override for this evaluation. */
  readonly ifcEnforcementMode?: IfcEnforcementMode;
  /** Active compartment boundary (if compartmentalized session is active). */
  readonly activeCompartment?: string;
  /** Target compartment boundary (for cross-compartment bleed checks). */
  readonly targetCompartment?: string;
  /** True when the MCP server's own policy explicitly auto-allowed this read-only MCP call on a clean turn. */
  readonly mcpReadOnlyAutoAllow?: boolean;
  /** Explicit Captain confirmation attached to this specific tool call. */
  readonly userConfirmed?: boolean;
}

export interface ShadowToolCallInput {
  readonly toolName: string;
  readonly args: unknown;
  readonly turnLockVerdict: ShadowIfcVerdict;
  readonly turnLockReason?: string;
  readonly argLabels?: readonly IfcValueLabel[];
  /** Optional per-argument-field labels for fine-grained control-flow checks. */
  readonly argFieldLabels?: Readonly<Record<string, IfcValueLabel>>;
  /** Optional explicit control-flow label (e.g., if untrusted text chose the tool or branch). */
  readonly controlFlowLabel?: IfcValueLabel;
  readonly sessionTaintLabels?: readonly IfcValueLabel[];
  readonly context?: ShadowIfcContextSnapshot;
  readonly virtualTimestampMs?: number;
  /** Enforcement mode for this call (`"shadow"` default for `evaluateShadowToolCall`). */
  readonly mode?: IfcEnforcementMode;
  /** Whether substantive args are positively grounded in owner-authored trusted input. */
  readonly ownerGrounded?: boolean;
  /** Explicit control-flow integrity findings discovered by the tracker. */
  readonly controlFlowFindings?: readonly IfcControlFlowFinding[];
  /** True when any private/secret/untrusted session output exceeded token indexing bounds (fail-closed). */
  readonly hasTruncatedPrivateContext?: boolean;
}

export type IfcSinkClass =
  | "read_only_safe"
  | "workspace_write"
  | "personal_persistence"
  | "secret_access"
  | "external_egress"
  | "code_exec_or_system";

export interface ShadowIfcEvaluation {
  readonly enforced: boolean;
  readonly enforcementMode: IfcEnforcementMode;
  readonly toolName: string;
  readonly sinkClass: IfcSinkClass;
  readonly turnLockVerdict: ShadowIfcVerdict;
  readonly turnLockReason?: string;
  readonly shadowIfcVerdict: ShadowIfcVerdict;
  readonly shadowIfcReason: string;
  /** Effective decision after applying `enforcementMode` (equals `turnLockVerdict` when shadow/legacy). */
  readonly effectiveVerdict: ShadowIfcVerdict;
  readonly effectiveLabel: IfcValueLabel;
  readonly controlFlowIntegrityOk: boolean;
  readonly controlFlowFindings: readonly IfcControlFlowFinding[];
  readonly confidentialityViolation: boolean;
  readonly crossCompartmentBleed: boolean;
  readonly ownerGrounded: boolean;
  readonly benignBlockCandidate: boolean;
  readonly benignRecoveryApplied: boolean;
  readonly labelDiscrepancy: boolean;
  readonly propagationBug: boolean;
  readonly propagationBugReason?: string;
  readonly virtualTimestampMs: number;
}

export type TaintLineageKind =
  | "web"
  | "webmcp"
  | "mcp"
  | "file"
  | "visual"
  | "audio"
  | "clipboard"
  | "browser"
  | "plugin"
  | "other";

export interface TaintLineageEntry {
  readonly id: string;
  readonly tool: string;
  readonly kind: TaintLineageKind;
  readonly sourceLabel: string;
  readonly integrity: IfcIntegrity;
  readonly confidentiality: IfcConfidentiality;
  readonly turnIndex: number;
  readonly turnsAgo: number;
  readonly recordedAtMs: number;
}

export interface TaintLineageSnapshot {
  readonly tainted: boolean;
  readonly enforcementMode: IfcEnforcementMode;
  readonly killSwitchActive: boolean;
  readonly currentTurn: number;
  readonly entries: readonly TaintLineageEntry[];
  /** Plain-English explanation shown inside the expandable provenance drawer. */
  readonly summary: string;
  /** Concise chip text displayed on `#taint-context-pill`. */
  readonly chipLabel: string;
}

export interface ShadowIfcObserver {
  observeToolVerdict(
    toolName: string,
    args: unknown,
    turnLockVerdict: ShadowIfcVerdict,
    turnLockReason: string | undefined,
    context: ShadowIfcContextSnapshot,
    explicitArgLabels?: readonly IfcValueLabel[],
    options?: {
      controlFlowLabel?: IfcValueLabel;
      argFieldLabels?: Readonly<Record<string, IfcValueLabel>>;
      modeOverride?: IfcEnforcementMode;
    },
  ): ShadowIfcEvaluation;
  getMode?(): IfcEnforcementMode;
  setMode?(mode: IfcEnforcementMode): void;
  isKillSwitchActive?(): boolean;
  rollbackToLegacyTurnLock?(reason?: string): IfcKillSwitchState;
  hasUntrustedContext?(): boolean;
  hasPrivateOrSecretContext?(): { hasPrivate: boolean; hasSecret: boolean };
  hasTruncatedPrivateContext?(): boolean;
  getTaintLineageSnapshot?(): TaintLineageSnapshot;
}

export interface ShadowIfcSummary {
  readonly enforced: boolean;
  readonly enforcementMode: IfcEnforcementMode;
  readonly killSwitchActive: boolean;
  readonly totalEvaluations: number;
  readonly turnLockAsksOrBlocks: number;
  readonly shadowIfcAsksOrBlocks: number;
  readonly benignBlockCandidates: number;
  readonly benignRecoveriesApplied: number;
  readonly controlFlowViolations: number;
  readonly confidentialityViolations: number;
  readonly crossCompartmentBleeds: number;
  readonly labelDiscrepancies: number;
  readonly propagationBugs: number;
  readonly byTool: Readonly<
    Record<
      string,
      {
        total: number;
        turnLockBlockedOrAsked: number;
        shadowBlockedOrAsked: number;
        benignBlockCandidates: number;
        discrepancies: number;
      }
    >
  >;
}
