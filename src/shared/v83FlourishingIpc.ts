import type {
  FlourishingEvaluation,
  SessionObservationInput,
  SessionPacingDecision,
  UsageHealthPacingConfig,
  UsageHealthResetResult,
  UsageHealthSummary,
} from "../core/flourishingGuard.ts";

/**
 * Shared IPC contracts for Phase v8.3 Track 2:
 *   Settings -> *Well-Being & Boundaries*
 *
 * Strictly open-core, never paywalled, 0 outbound telemetry bytes.
 *
 * Bridges:
 *   `src/core/flourishingGuard.ts` + `src/core/evidenceStancePolicy.ts`
 *     -> `src/daemon/handlers/flourishingHandlers.ts`
 *     -> `src/main/settingsHandlers/flourishingIpc.ts`
 *     -> `src/preload/settings.ts` (`window.aichanSettings.flourishing`)
 *     -> `src/renderer/src/settingsPanels/flourishingPanel.ts`
 *     -> `src/renderer/src/settings/flourishingController.ts`
 */

export interface FlourishingStatusView {
  readonly vaultLocked: boolean;
  readonly summary: UsageHealthSummary;
}

export interface FlourishingConfigureRequest {
  readonly epistemicHonestyEnabled?: boolean;
  readonly nocturnalPacingEnabled?: boolean;
  readonly nocturnalStartHour?: number;
  readonly nocturnalEndHour?: number;
  readonly dailyIntensityMinutesThreshold?: number;
  readonly consecutiveNocturnalStreakThreshold?: number;
  readonly highDisclosureTurnThreshold?: number;
  readonly socialBridgeNudgesEnabled?: boolean;
  readonly cooldownMinutes?: number;
}

export type FlourishingConfigureResult =
  | {
      readonly ok: true;
      readonly config: UsageHealthPacingConfig;
      readonly status: FlourishingStatusView;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly error: string;
      readonly status?: FlourishingStatusView;
    };

export interface FlourishingAuditReplyRequest {
  readonly userMessage?: string;
  readonly candidateReply: string;
  readonly recordAudit?: boolean;
}

export type FlourishingAuditReplyResult =
  | {
      readonly ok: true;
      readonly evaluation: FlourishingEvaluation;
      readonly status: FlourishingStatusView;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly error: string;
    };

export type FlourishingRecordSessionResult =
  | {
      readonly ok: true;
      readonly decision: SessionPacingDecision;
      readonly status: FlourishingStatusView;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly error: string;
    };

export type FlourishingResetHistoryResult =
  | {
      readonly ok: true;
      readonly reset: UsageHealthResetResult;
      readonly status: FlourishingStatusView;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly error: string;
    };

export interface FlourishingBridge {
  status(windowDays?: number): Promise<FlourishingStatusView>;
  configure(req: FlourishingConfigureRequest): Promise<FlourishingConfigureResult>;
  auditReply(req: FlourishingAuditReplyRequest): Promise<FlourishingAuditReplyResult>;
  recordSession(req: SessionObservationInput): Promise<FlourishingRecordSessionResult>;
  resetHistory(): Promise<FlourishingResetHistoryResult>;
}
