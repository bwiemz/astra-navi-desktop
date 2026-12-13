import type { AcousticClassification } from "../core/acousticEvents.ts";
import type { AttentionState } from "../core/attention.ts";
import type { CascadeControllerStats } from "../core/cascade.ts";
import type {
  CloudProfileCardFields,
  CloudProfileCardPreview,
  CloudProfileCardState,
} from "../core/cloudProfileCard.ts";
import type { SemanticContextPulseSnapshot } from "../core/contextPulse.ts";
import type { EpisodeKind } from "../core/episodic.ts";
import type { TurnBudgetKind } from "../core/turnBudget.ts";
import type { GuidedCoachSession } from "../core/guidedCoachCore.ts";
import type { ManagedLlamaServerStatus } from "../core/llamaServerBackend.ts";
import type { HearingHeardFrom, HearingTurn } from "./hearingTimeline.ts";

/**
 * Pure renderer/preload-safe shared IPC types and channel constants for Phase 3 Control Center
 * wiring (Track 1 panels <-> Track 2 modular IPC registrars <-> Track 4 loopback VMC bridge).
 *
 * Strictly ZERO `electron`, `node:*`, `process`, `Buffer`, or DOM runtime dependencies.
 * Preload scripts MUST use `import type` ONLY from this file (inlining channel string literals)
 * so `out/preload/chunks/` stays strictly empty.
 */

export const PHASE3_SETTINGS_IPC_CHANNELS = {
  cloudProfileCardGet: "settings:cloud-profile-card-get",
  cloudProfileCardSet: "settings:cloud-profile-card-set",
  cloudProfileCardClear: "settings:cloud-profile-card-clear",
  doctorFix: "settings:doctor-fix",
  costAuditSummary: "settings:cost-audit-summary",
  cascadeStatus: "settings:cascade-status",
  cascadeConfigure: "settings:cascade-configure",
  managedLlamaStatus: "settings:managed-llama-status",
  managedLlamaConfigure: "settings:managed-llama-configure",
  browserAgencyGet: "settings:browser-agency-get",
  browserAgencySave: "settings:browser-agency-save",
  contextPulseStatus: "settings:context-pulse-status",
  contextPulseSetEnabled: "settings:context-pulse-set-enabled",
  guidedCoachStatus: "settings:guided-coach-status",
  guidedCoachStop: "settings:guided-coach-stop",
  acousticClassifierStatus: "settings:acoustic-classifier-status",
  acousticClassifierSetEnabled: "settings:acoustic-classifier-set-enabled",
  listPassiveEpisodes: "settings:episodic-list",
  turnXrayDiagnostics: "settings:turn-xray-diagnostics",
} as const;

export type Phase3SettingsIpcChannel =
  (typeof PHASE3_SETTINGS_IPC_CHANNELS)[keyof typeof PHASE3_SETTINGS_IPC_CHANNELS];

export type CascadeFailoverMode = "local-only" | "small-to-large" | "game-mode-lan-failover";

export interface CloudProfileCardBridgeReply {
  state: CloudProfileCardState | null;
  preview: CloudProfileCardPreview | null;
}

export interface CloudProfileCardSetInput extends Partial<CloudProfileCardFields> {
  enabled?: boolean;
}

export interface CloudCostAuditSummaryView {
  offMachineCalls: number;
  blockedCalls: number;
  estimatedCostUsd: number;
  cloudProfileCardDisclosures: number;
  lastDisclosedAt?: string | null;
  sessionReadLocalOnly: boolean;
  sessionLocalOnlyReason?: string | null;
}

export interface CascadeStatusView {
  enabled: boolean;
  mode: CascadeFailoverMode;
  confidenceThreshold: number;
  targetLabel?: string | null;
  vramGuardActive?: boolean;
  stats?: CascadeControllerStats | null;
}

export interface CascadeConfigureInput {
  enabled?: boolean;
  mode?: CascadeFailoverMode;
  confidenceThreshold?: number;
}

export interface ManagedLlamaConfigureInput {
  enabled: boolean;
  enableMtp?: boolean;
}

export interface BrowserAgencyConfigView {
  interactiveBrowserActionsEnabled: boolean;
  allowlist: readonly string[];
  userCdpUrl?: string;
}

export interface BrowserAgencySavePatch {
  interactiveBrowserActionsEnabled?: boolean;
  allowlist?: readonly string[];
}

export interface GuidedCoachStatusView {
  active: boolean;
  blockedReason?: "hands-off" | "anti-cheat" | "fullscreen-game" | null;
  session?: GuidedCoachSession | null;
}

export interface AcousticClassifierStatusView {
  enabled: boolean;
  narrowedOnly: boolean;
  lastEvent?: AcousticClassification | null;
}

export interface PassiveEpisodeTimelineItem {
  id: number | string;
  at: string;
  kind: EpisodeKind | string;
  activeApp: string;
  contextBucket: string;
  summary: string;
}

export interface TurnXrayDiagnosticsSnapshot {
  /** Heard-her-after for the latest spoken turn (ms), from the hearing record. */
  ttfaMs: number | null;
  /** Which moment `ttfaMs` was measured at. */
  heardFrom?: HearingHeardFrom;
  /** Up to the last 10 spoken turns, newest first. Numbers and route only, no text. */
  recentHearing?: HearingTurn[];
  /** First words on screen (ms) when the latest turn was typed, not spoken. */
  firstTextMs?: number | null;
  /** True when the latest turn was typed, so `ttfaMs` is null and there is no audio time. */
  latestTyped?: boolean;
  /** Attached to a separate service: the first result is not measured here. */
  firstResultUnmeasured?: true;
  /** The latest turn ran out of its time budget (null or absent: it did not). */
  budgetStop?: {
    kind: TurnBudgetKind;
    limitMs: number;
    usedMs: number;
    notStarted: string[];
  } | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  cpuRamUsedMb: number | null;
  cpuRamCapMb: number | null;
  onnxPoolLoaded: number | null;
  onnxPoolCapacity: number | null;
  activeTier: string | null;
  cascadeRoute: string | null;
  aecErleDb: number | null;
  attentionState: AttentionState | null;
  queuedDigestCount?: number;
  takenAt?: string;
}

export type ManagedLlamaStatusBridgeView = ManagedLlamaServerStatus;
export type ContextPulseBridgeSnapshot = SemanticContextPulseSnapshot;

/**
 * Validates and normalizes browser agency allowlist entries fail-closed.
 * Rejects unsafe schemes (`javascript:`, `data:`, `file:`, `vbscript:`, `blob:`),
 * whitespace, HTML punctuation, and overly long or duplicate items.
 */
export function normalizeBrowserAgencyAllowlist(
  rawEntries: readonly unknown[],
  maxEntries = 64,
): { ok: true; values: string[] } | { ok: false; error: string } {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawEntries) {
    if (typeof item !== "string") {
      return { ok: false, error: "Allowlist entries must be strings." };
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > 300) {
      return { ok: false, error: "Allowlist entry must be 300 characters or fewer." };
    }
    if (/[\s<>'"`]/.test(trimmed)) {
      return { ok: false, error: "Allowlist entries cannot contain spaces or HTML punctuation." };
    }
    if (/^(?:javascript|data|file|vbscript|blob):/i.test(trimmed)) {
      return { ok: false, error: "Refused unsafe URL scheme in browser allowlist." };
    }
    let normalized: string;
    if (trimmed.includes("://")) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          return { ok: false, error: "Only http:// and https:// origins may be allowlisted." };
        }
        if (!parsed.hostname) {
          return { ok: false, error: "Origin must include a hostname." };
        }
        normalized = parsed.origin.toLowerCase();
      } catch {
        return { ok: false, error: "Invalid URL origin in browser allowlist." };
      }
    } else {
      const host = trimmed.toLowerCase();
      if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/.test(host)) {
        return { ok: false, error: "Invalid hostname in browser allowlist." };
      }
      normalized = host;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
      if (out.length > maxEntries) {
        return { ok: false, error: `Browser allowlist cannot exceed ${maxEntries} entries.` };
      }
    }
  }
  return { ok: true, values: out };
}
