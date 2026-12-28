/**
 * Type-only IPC contract for Phase v6.1 Track 2:
 *   - Hardware-Fit Badge assessment
 *   - Strictly Loopback (`127.0.0.1`) Local Server Auto-Discovery & explicit user-click bind
 *   - Two-Stage `< 90s` Instant-Warmup Pipeline with turn-boundary hot-swap
 *   - Unified "Review & Share Beta Report" Drawer (read-only scrubbed preview -> save / GitHub link)
 *
 * Zero runtime code (guarantees 0 `out/preload/chunks/`).
 */
import type { AiReportCategory } from "../core/aiReport.ts";
import type { UnifiedBetaReportPreview } from "../core/betaReport.ts";
import type { HardwareFitAssessment } from "../core/hardwareFit.ts";
import type {
  LocalServerDiscoveryResult,
  LocalServerKind,
} from "../core/localServerDiscovery.ts";
import type { TwoStageOnboardingSnapshot } from "../core/twoStageOnboarding.ts";
import type { SettingsView } from "./settings.ts";

export interface BindLocalServerRequest {
  readonly serverKind: LocalServerKind;
  readonly baseUrl: string;
  readonly model: string;
  readonly explicitUserClick: boolean;
}

export type BindLocalServerResult =
  | {
      readonly ok: true;
      readonly boundServer: {
        readonly serverKind: LocalServerKind;
        readonly baseUrl: string;
        readonly model: string;
      };
      readonly view: SettingsView;
    }
  | { readonly ok: false; readonly error: string };

export interface TwoStageWarmupStartRequest {
  readonly primaryTier?: string;
}

export interface BetaReportPreviewRequest {
  readonly category?: AiReportCategory;
  readonly note?: string;
  readonly includeAiExcerpt?: boolean;
  readonly includeSupportBundle?: boolean;
  readonly includeCrashpad?: boolean;
  readonly includeReplay?: boolean;
}

export type BetaReportSaveResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly bytes: number;
      readonly previewDigest: string;
    }
  | { readonly ok: false; readonly error: string };

export type BetaReportGithubOpenResult =
  | { readonly ok: true; readonly url: string; readonly truncated: boolean }
  | { readonly ok: false; readonly error: string };

export interface OnboardingShippingBridge {
  assessHardwareFit(tier?: string): Promise<HardwareFitAssessment>;
  discoverLocalServers(): Promise<LocalServerDiscoveryResult>;
  bindLocalServer(req: BindLocalServerRequest): Promise<BindLocalServerResult>;
  /**
   * The same download as `settings:download-*`, told in its two parts. `null` while her engine
   * runs in the daemon.
   */
  twoStageStatus(): Promise<TwoStageOnboardingSnapshot | null>;
  twoStageStart(req?: TwoStageWarmupStartRequest): Promise<TwoStageOnboardingSnapshot | null>;
  twoStagePause(): Promise<TwoStageOnboardingSnapshot | null>;
  twoStageResume(): Promise<TwoStageOnboardingSnapshot | null>;
  twoStageCancel(): Promise<TwoStageOnboardingSnapshot | null>;
  previewBetaReport(req?: BetaReportPreviewRequest): Promise<UnifiedBetaReportPreview>;
  saveBetaReport(previewDigest: string): Promise<BetaReportSaveResult>;
  openBetaReportGithubIssue(previewDigest: string): Promise<BetaReportGithubOpenResult>;
}
