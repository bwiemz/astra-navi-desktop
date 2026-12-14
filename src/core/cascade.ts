import { replaceInternalCaptain } from "./characterLayer.ts";
import {
  buildEpistemicDecisionRecord,
  DEFAULT_EFE_POLICY_SCORER,
  type EpistemicDecisionRecord,
  type EpistemicDecisionRecorder,
  type PolicyScorer,
} from "./epistemicPolicySeam.ts";
import type { OpenAiServerPreset } from "./openaiBackend.ts";
import { TOOLS } from "./permissions.ts";
import {
  isLocalOnlyLocality,
  type ProviderKind,
  type ProviderLocality,
} from "./providers/types.ts";
import { GIB, type ResourceGovernor, type VramBudgetTierId } from "./resourceGovernor.ts";

/** Reason the small-to-large speculative cascade escalated a turn. */
export type EscalationReason =
  | "multi_step"
  | "low_confidence"
  | "high_impact_scope"
  | "claim_flagged";

export interface CascadeConfig {
  /** Strictly default-off until opted in by user Settings. */
  enabled: boolean;
  /** Minimum router/argument confidence required to stay on the small brain (`0..1`). */
  confidenceThreshold: number;
  escalateOnMultiStep: boolean;
  escalateOnHighImpact: boolean;
  escalateOnClaimFlag: boolean;
}

export const DEFAULT_CASCADE_CONFIG: CascadeConfig = {
  enabled: false,
  confidenceThreshold: 0.72,
  escalateOnMultiStep: true,
  escalateOnHighImpact: true,
  escalateOnClaimFlag: true,
};

/**
 * Consumer GPUs with `<= 16 GB` VRAM must never load two local GGUF model weight sets
 * simultaneously; cascades on `<= 16 GB` GPUs must escalate to a private LAN GPU or opted-in cloud model.
 */
export const DUAL_LOCAL_GGUF_MAX_FORBIDDEN_VRAM_GB = 16;

export interface CascadeEscalationTarget {
  provider: ProviderKind;
  modelId: string;
  /** Optional explicit server URL for OpenAI-compatible LAN/loopback or MLX escalation targets. */
  baseUrl?: string;
  preset?: OpenAiServerPreset;
  /** Optional 64-hex DER SHA-256 certificate pin for HTTPS private LAN escalation targets. */
  tlsCertSha256?: string;
  /** Optional bearer token / API key for a dedicated LAN escalation endpoint. */
  apiKey?: string;
  /** Optional estimated VRAM footprint in bytes when targeting a second local model. */
  estimatedVramBytes?: number;
}

export interface PlannedToolCall {
  tool: string;
  args?: Record<string, unknown>;
}

export interface CascadeInput {
  text: string;
  multiStepRequested?: boolean;
  draftConfidence?: number;
  plannedToolCalls?: readonly PlannedToolCall[];
  claimCheckFlagged?: boolean;
}

export interface CascadeDecision {
  escalate: boolean;
  reasons: EscalationReason[];
}

export interface DualLocalGgufCheckInput {
  primaryProvider: ProviderKind;
  primaryLocality: ProviderLocality;
  primaryModelId?: string;
  targetProvider: ProviderKind;
  targetLocality: ProviderLocality;
  targetModelId: string;
  /** Optional ResourceGovernor providing active VRAM tier and live slot allocation. */
  resourceGovernor?: ResourceGovernor;
  /** Optional explicit total VRAM bytes fallback when no ResourceGovernor is attached. */
  totalVramBytes?: number | null;
  /** Optional estimated VRAM bytes needed for the secondary local GGUF model. */
  estimatedTargetVramBytes?: number;
  /** Force treating the target as a second local GGUF weight set even if modelId strings match. */
  isSecondLocalGguf?: boolean;
}

export interface DualLocalGgufCheckResult {
  allowed: boolean;
  dualLocalGguf: boolean;
  tier: VramBudgetTierId | "unknown";
  vramGb: number | null;
  reason: string | null;
}

export interface CascadeEvaluationInput extends CascadeInput {
  primaryProvider?: ProviderKind;
  primaryLocality?: ProviderLocality;
  primaryModelId?: string;
  targetLocality?: ProviderLocality;
  totalVramBytes?: number | null;
  isSecondLocalGguf?: boolean;
}

export interface CascadeEvaluationResult extends CascadeDecision {
  target: CascadeEscalationTarget | null;
  blockedByVramGuard: boolean;
  vramGuardReason: string | null;
  /** H3 Seam 2: Unified `EpistemicDecisionRecord` scored inside hard VRAM/policy bounds. */
  epistemicDecision?: EpistemicDecisionRecord;
}

export interface CascadeControllerOptions {
  config?: Partial<CascadeConfig>;
  escalationTarget?: CascadeEscalationTarget;
  resourceGovernor?: ResourceGovernor;
  /** H3 Seam 2: Optional Expected Free Energy `PolicyScorer` operating inside hard VRAM bounds. */
  policyScorer?: PolicyScorer;
  /** H3 Seam 2: Optional callback recording every cascade `EpistemicDecisionRecord`. */
  onEpistemicDecision?: EpistemicDecisionRecorder;
}

export interface CascadeControllerStats {
  evaluatedTurns: number;
  escalatedTurns: number;
  blockedByVramGuard: number;
  blockedByPolicy: number;
  lastReasons: EscalationReason[];
  lastVramGuardReason: string | null;
}

const MULTI_STEP_PHRASES =
  /\b(?:and then|after that|followed by|step by step|on every machine|across (?:my |all )?servers|first .+ then)\b/i;

const ALWAYS_HIGH_IMPACT_TOOLS: ReadonlySet<string> = new Set([
  TOOLS.runCommand,
  TOOLS.writeFile,
  TOOLS.startMission,
  TOOLS.planMission,
  TOOLS.tidyStorage,
]);

/** True when a planned tool call mutates files, services, GUI programs, or remote hosts. */
export function isHighImpactCall(call: PlannedToolCall): boolean {
  if (ALWAYS_HIGH_IMPACT_TOOLS.has(call.tool)) return true;
  const action = typeof call.args?.["action"] === "string" ? call.args["action"] : "";
  if (call.tool === TOOLS.remote) {
    return action === "run" || action === "write_file" || action === "send_file" || action === "restore";
  }
  if (call.tool === TOOLS.operate) {
    return action !== "" && action !== "controls";
  }
  return call.tool.startsWith("sandbox_");
}

/** True when user phrasing indicates chained multi-step reasoning or coordination. */
export function hasMultiStepIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (MULTI_STEP_PHRASES.test(trimmed)) return true;
  return /(?:^|\n)\s*1[.)]\s+\S+[\s\S]*\n\s*2[.)]\s+\S+/.test(trimmed);
}

/**
 * Evaluates Spec §3.2 escalation rules to decide whether a turn handled initially by the
 * small router brain must escalate to the larger target model (LAN GPU or opted-in cloud).
 */
export function shouldEscalate(
  input: CascadeInput,
  config: CascadeConfig = DEFAULT_CASCADE_CONFIG,
): CascadeDecision {
  if (!config.enabled) {
    return { escalate: false, reasons: [] };
  }

  const reasons: EscalationReason[] = [];
  const calls = input.plannedToolCalls ?? [];

  if (
    config.escalateOnMultiStep &&
    (input.multiStepRequested === true || calls.length > 1 || hasMultiStepIntent(input.text))
  ) {
    reasons.push("multi_step");
  }

  if (
    input.draftConfidence !== undefined &&
    Number.isFinite(input.draftConfidence) &&
    input.draftConfidence < config.confidenceThreshold
  ) {
    reasons.push("low_confidence");
  }

  if (config.escalateOnHighImpact && calls.some(isHighImpactCall)) {
    reasons.push("high_impact_scope");
  }

  if (config.escalateOnClaimFlag && input.claimCheckFlagged === true) {
    reasons.push("claim_flagged");
  }

  return { escalate: reasons.length > 0, reasons };
}

/**
 * Enforces the `R-7` hardware safety invariant: strictly forbids stacking dual local GGUF
 * weight sets in local GPU VRAM on `<= 16 GB` GPUs via `ResourceGovernor`.
 * Escalations to private LAN GPUs (`private-lan`) or opted-in cloud models (`remote-internet`)
 * do not duplicate local VRAM weights and pass cleanly.
 */
export function checkDualLocalGgufVramGuard(
  input: DualLocalGgufCheckInput,
): DualLocalGgufCheckResult {
  const primaryLocal = isLocalOnlyLocality(input.primaryLocality);
  const targetLocal = isLocalOnlyLocality(input.targetLocality);

  // Off-machine targets (LAN GPU or opted-in cloud) never stack dual local GGUF weights.
  if (!primaryLocal || !targetLocal) {
    return {
      allowed: true,
      dualLocalGguf: false,
      tier: input.resourceGovernor ? input.resourceGovernor.getTierProfile().tier : "unknown",
      vramGb: null,
      reason: null,
    };
  }

  const primaryModel = input.primaryModelId?.trim().toLowerCase() ?? "";
  const targetModel = input.targetModelId.trim().toLowerCase();
  const sameLoadedModel =
    !input.isSecondLocalGguf &&
    input.primaryProvider === input.targetProvider &&
    primaryModel !== "" &&
    primaryModel !== "auto" &&
    primaryModel === targetModel;
  if (sameLoadedModel) {
    return {
      allowed: true,
      dualLocalGguf: false,
      tier: input.resourceGovernor ? input.resourceGovernor.getTierProfile().tier : "unknown",
      vramGb: null,
      reason: null,
    };
  }

  // Both primary and escalation target would load GGUF/local weights onto this machine's GPU.
  if (input.resourceGovernor) {
    const profile = input.resourceGovernor.getTierProfile();
    const snap = input.resourceGovernor.getSnapshot();
    const effectiveVramGb =
      snap.totalVramBytes > 0 ? snap.totalVramBytes / GIB : profile.nominalVramGb;
    const tierIs16OrLess =
      profile.tier === "8gb" || profile.tier === "12gb" || profile.tier === "16gb";
    if (tierIs16OrLess || effectiveVramGb <= DUAL_LOCAL_GGUF_MAX_FORBIDDEN_VRAM_GB) {
      return {
        allowed: false,
        dualLocalGguf: true,
        tier: profile.tier,
        vramGb: Number(effectiveVramGb.toFixed(2)),
        reason: `Dual local GGUF weight stacking is strictly forbidden on <= ${DUAL_LOCAL_GGUF_MAX_FORBIDDEN_VRAM_GB} GB VRAM (detected ${profile.tier}, ${effectiveVramGb.toFixed(1)} GiB); escalate to a private LAN GPU or opted-in cloud model instead.`,
      };
    }

    const extraBytes = input.estimatedTargetVramBytes ?? 0;
    if (snap.totalVramBytes > 0 && extraBytes > 0) {
      const remaining = snap.totalVramBytes - snap.allocatedVramBytes;
      if (remaining < extraBytes) {
        return {
          allowed: false,
          dualLocalGguf: true,
          tier: profile.tier,
          vramGb: Number(effectiveVramGb.toFixed(2)),
          reason: `Insufficient free VRAM on ${profile.tier} tier to co-load secondary local model (need ${(extraBytes / GIB).toFixed(2)} GiB, only ${(Math.max(0, remaining) / GIB).toFixed(2)} GiB unallocated).`,
        };
      }
    }

    return {
      allowed: true,
      dualLocalGguf: true,
      tier: profile.tier,
      vramGb: Number(effectiveVramGb.toFixed(2)),
      reason: null,
    };
  }

  // Without a ResourceGovernor, fail closed unless explicit totalVramBytes proves > 16 GB VRAM.
  const explicitBytes = input.totalVramBytes ?? null;
  if (explicitBytes !== null && Number.isFinite(explicitBytes) && explicitBytes > 0) {
    const vramGb = explicitBytes / GIB;
    if (vramGb > DUAL_LOCAL_GGUF_MAX_FORBIDDEN_VRAM_GB) {
      return {
        allowed: true,
        dualLocalGguf: true,
        tier: vramGb >= 48 ? "enterprise" : vramGb >= 30 ? "32gb" : "24gb",
        vramGb: Number(vramGb.toFixed(2)),
        reason: null,
      };
    }
    return {
      allowed: false,
      dualLocalGguf: true,
      tier: vramGb >= 14 ? "16gb" : vramGb >= 10 ? "12gb" : "8gb",
      vramGb: Number(vramGb.toFixed(2)),
      reason: `Dual local GGUF weight stacking is strictly forbidden on <= ${DUAL_LOCAL_GGUF_MAX_FORBIDDEN_VRAM_GB} GB VRAM (${vramGb.toFixed(1)} GiB); escalate to a private LAN GPU or opted-in cloud model instead.`,
    };
  }

  return {
    allowed: false,
    dualLocalGguf: true,
    tier: "unknown",
    vramGb: null,
    reason: `Dual local GGUF weight stacking refused without ResourceGovernor verification of > ${DUAL_LOCAL_GGUF_MAX_FORBIDDEN_VRAM_GB} GB VRAM.`,
  };
}

/**
 * Stateful coordinator for configurable Small→Large cascades (`R-7`), unifying trigger rules,
 * configurable `escalationTarget`, and the `<= 16 GB` dual-GGUF VRAM guard.
 */
export class CascadeController {
  private config: CascadeConfig;
  private target: CascadeEscalationTarget | undefined;
  private resourceGovernor: ResourceGovernor | undefined;
  private readonly policyScorer: PolicyScorer;
  private readonly onEpistemicDecision?: EpistemicDecisionRecorder;
  private readonly recentEpistemicDecisions: EpistemicDecisionRecord[] = [];
  private evaluatedTurns = 0;
  private escalatedTurns = 0;
  private blockedByVramGuard = 0;
  private blockedByPolicy = 0;
  private lastReasons: EscalationReason[] = [];
  private lastVramGuardReason: string | null = null;

  constructor(options: CascadeControllerOptions = {}) {
    this.config = { ...DEFAULT_CASCADE_CONFIG, ...options.config };
    this.target = options.escalationTarget ? { ...options.escalationTarget } : undefined;
    this.resourceGovernor = options.resourceGovernor;
    this.policyScorer = options.policyScorer ?? DEFAULT_EFE_POLICY_SCORER;
    this.onEpistemicDecision = options.onEpistemicDecision;
  }

  configure(
    config: Partial<CascadeConfig>,
    target?: CascadeEscalationTarget | null,
  ): void {
    this.config = { ...this.config, ...config };
    if (target === null) {
      this.target = undefined;
    } else if (target !== undefined) {
      this.target = { ...target };
    }
  }

  setEscalationTarget(target: CascadeEscalationTarget | null | undefined): void {
    this.target = target ? { ...target } : undefined;
  }

  getEscalationTarget(): CascadeEscalationTarget | undefined {
    return this.target ? { ...this.target } : undefined;
  }

  getConfig(): CascadeConfig {
    return { ...this.config };
  }

  setResourceGovernor(governor: ResourceGovernor | undefined): void {
    this.resourceGovernor = governor;
  }

  evaluate(input: CascadeEvaluationInput): CascadeEvaluationResult {
    this.evaluatedTurns += 1;
    const base = shouldEscalate(input, this.config);
    this.lastReasons = [...base.reasons];
    if (!base.escalate || !this.target) {
      this.lastVramGuardReason = null;
      const uncertainty =
        typeof input.draftConfidence === "number"
          ? Math.max(0, Math.min(1, 1 - input.draftConfidence))
          : 0.2;
      const efe = this.policyScorer.scorePolicies([
        { id: "stay_local", action: "stay_local", pragmaticRisk: uncertainty * 0.4, epistemicValue: 0.1 },
      ]);
      const epistemicDecision = buildEpistemicDecisionRecord({
        domain: "cascade",
        chosenAction: "stay_local",
        uncertaintyEstimate: uncertainty,
        pragmaticRisk: efe.chosen?.pragmaticRisk ?? 0.1,
        epistemicValue: efe.chosen?.epistemicValue ?? 0.1,
        expectedFreeEnergy: efe.chosen?.expectedFreeEnergy ?? 0,
        hardBoundActive: false,
        rationale: "Small local brain sufficient; cascade escalation not triggered.",
      });
      this.recordEpistemic(epistemicDecision);
      return {
        escalate: false,
        reasons: base.reasons,
        target: null,
        blockedByVramGuard: false,
        vramGuardReason: null,
        epistemicDecision,
      };
    }

    const primaryProvider = input.primaryProvider ?? "local-llama";
    const primaryLocality =
      input.primaryLocality ?? (primaryProvider === "local-llama" ? "local-gguf" : "local-loopback");
    const targetLocality =
      input.targetLocality ??
      (this.target.provider === "local-llama"
        ? "local-gguf"
        : this.target.provider === "mlx"
          ? "local-loopback"
          : "remote-internet");

    const vramCheck = checkDualLocalGgufVramGuard({
      primaryProvider,
      primaryLocality,
      primaryModelId: input.primaryModelId,
      targetProvider: this.target.provider,
      targetLocality,
      targetModelId: this.target.modelId,
      resourceGovernor: this.resourceGovernor,
      totalVramBytes: input.totalVramBytes,
      estimatedTargetVramBytes: this.target.estimatedVramBytes,
      isSecondLocalGguf: input.isSecondLocalGguf,
    });

    const uncertainty =
      typeof input.draftConfidence === "number"
        ? Math.max(0, Math.min(1, 1 - input.draftConfidence))
        : 0.65;
    const efe = this.policyScorer.scorePolicies([
      {
        id: "stay_local",
        action: "stay_local",
        pragmaticRisk: Math.min(0.95, uncertainty + (base.reasons.includes("high_impact_scope") ? 0.25 : 0)),
        epistemicValue: 0.1,
      },
      {
        id: "escalate_large",
        action: "escalate_large",
        pragmaticRisk: 0.25,
        epistemicValue: Math.max(0.5, uncertainty),
        blockedByHardBound: !vramCheck.allowed,
        ...(vramCheck.reason ? { hardBoundReason: vramCheck.reason } : {}),
      },
    ]);

    if (!vramCheck.allowed) {
      this.blockedByVramGuard += 1;
      this.lastVramGuardReason = vramCheck.reason;
      const epistemicDecision = buildEpistemicDecisionRecord({
        domain: "cascade",
        chosenAction: "stay_local",
        uncertaintyEstimate: uncertainty,
        pragmaticRisk: efe.chosen?.pragmaticRisk ?? uncertainty,
        epistemicValue: efe.chosen?.epistemicValue ?? 0.1,
        expectedFreeEnergy: efe.chosen?.expectedFreeEnergy ?? uncertainty,
        hardBoundActive: true,
        ...(vramCheck.reason ? { hardBoundReason: vramCheck.reason } : {}),
        rationale: `Hard VRAM guard blocked escalation: ${vramCheck.reason ?? "dual-local-gguf"}.`,
      });
      this.recordEpistemic(epistemicDecision);
      return {
        escalate: false,
        reasons: base.reasons,
        target: null,
        blockedByVramGuard: true,
        vramGuardReason: vramCheck.reason,
        epistemicDecision,
      };
    }

    const epistemicDecision = buildEpistemicDecisionRecord({
      domain: "cascade",
      chosenAction: "escalate_large",
      uncertaintyEstimate: uncertainty,
      pragmaticRisk: efe.chosen?.pragmaticRisk ?? 0.25,
      epistemicValue: efe.chosen?.epistemicValue ?? uncertainty,
      expectedFreeEnergy: efe.chosen?.expectedFreeEnergy ?? 0,
      hardBoundActive: false,
      rationale: efe.reason,
    });
    this.recordEpistemic(epistemicDecision);
    this.lastVramGuardReason = null;
    return {
      escalate: true,
      reasons: base.reasons,
      target: { ...this.target },
      blockedByVramGuard: false,
      vramGuardReason: null,
      epistemicDecision,
    };
  }

  private recordEpistemic(record: EpistemicDecisionRecord): void {
    this.recentEpistemicDecisions.push(record);
    if (this.recentEpistemicDecisions.length > 100) {
      this.recentEpistemicDecisions.splice(0, this.recentEpistemicDecisions.length - 100);
    }
    this.onEpistemicDecision?.(record);
  }

  /** Returns recent H3 Seam 2 `EpistemicDecisionRecord`s emitted by this cascade controller. */
  getRecentEpistemicDecisions(): readonly EpistemicDecisionRecord[] {
    return [...this.recentEpistemicDecisions];
  }

  recordEscalated(): void {
    this.escalatedTurns += 1;
  }

  recordPolicyBlock(): void {
    this.blockedByPolicy += 1;
  }

  getStats(): CascadeControllerStats {
    return {
      evaluatedTurns: this.evaluatedTurns,
      escalatedTurns: this.escalatedTurns,
      blockedByVramGuard: this.blockedByVramGuard,
      blockedByPolicy: this.blockedByPolicy,
      lastReasons: [...this.lastReasons],
      lastVramGuardReason: this.lastVramGuardReason,
    };
  }
}

/**
 * Thrown before the first step of an escalated session sends anything, when the
 * escalation may not happen (no consent for that model, or policy keeps the turn here).
 * The cascade then keeps the reply it already has instead of failing the turn.
 */
export class EscalationRefusedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "EscalationRefusedError";
  }
}

/**
 * Builds the seamless escalation handoff prompt for the larger target model after the small brain
 * already spoke or retrieved initial tool context, preventing duplicate opening filler.
 */
export function buildStitchPrompt(
  originalPrompt: string,
  spokenAck: string,
  toolResults: readonly { tool: string; result: string }[],
  userAddress?: string,
): string {
  const sections: string[] = [
    replaceInternalCaptain(
      "Continue seamlessly for Captain without repeating the opening acknowledgment already spoken.",
      userAddress,
    ),
    `Original request:\n${originalPrompt.trim()}`,
  ];
  const ack = spokenAck.trim();
  if (ack) {
    sections.push(`Already spoken to user (do not repeat verbatim):\n${ack}`);
  }
  if (toolResults.length > 0) {
    const formatted = toolResults
      .map((entry, idx) => `${idx + 1}. [${entry.tool}]: ${entry.result.slice(0, 1200)}`)
      .join("\n");
    sections.push(`Initial tool observations already gathered:\n${formatted}`);
  }
  return sections.join("\n\n");
}
