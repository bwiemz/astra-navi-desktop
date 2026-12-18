/**
 * Type-only IPC contract for Phase v7.4 Track 2 Settings surface:
 *   `Settings -> Embodiment & XR Continuity`
 *   - 0-VRAM Prosody-Coupled Co-Speech VRM Choreography (`prosodyChoreographyEnabled`,
 *     1-frame Game-Mode fallback status, `|Δ_AV| <= 30 ms` & `0 Hz` idle telemetry,
 *     opt-in BYO GestureLSM/BEAT2 gate)
 *   - 5-Endpoint Android XR Glimmer HUD Continuity (`desktop | phone | watch | room_voice_pe | xr_hud`)
 *     + fail-closed `pcOnly` high-impact exclusion guard (`shell | file_write | credential | payment`)
 *
 * Strictly type-only (zero runtime exports -> 0 `out/preload/chunks/`).
 */
import type { ContinuityEndpoint } from "../core/continuity.ts";

export interface VrmChoreographySettingsView {
  readonly prosodyChoreographyEnabled: boolean;
  readonly mode:
    | "prosody-zero-vram"
    | "byo-neural-opt-in"
    | "game-mode-idle-fallback"
    | "disabled";
  readonly gameModeActive: boolean;
  readonly gameModeFallbackFrames: number;
  readonly idleSettled: boolean;
  readonly recommendedRenderHz: 0 | 60;
  readonly avSyncMaxAbsSkewMs: number;
  readonly avSyncWithin30Ms: boolean;
  readonly clippedFrames: number;
  readonly byoNeuralOptIn: boolean;
  readonly byoGestureBeat2Ack: boolean;
  readonly byoNeuralEligible: boolean;
  readonly byoNeuralReason: string;
  readonly byoMinVramGb: 16;
  readonly byoMaxPowerWatts: 40;
}

export interface XrContinuityEndpointSummary {
  readonly endpoint: ContinuityEndpoint;
  readonly priorityRank: number;
  readonly active: boolean;
  readonly fresh: boolean;
  readonly eligible: boolean;
  readonly reason: string;
  /** Redacted to `null` whenever vault is locked. */
  readonly deviceName: string | null;
}

export interface XrContinuitySettingsView {
  readonly xrHudEnabled: boolean;
  readonly endpointCount: 5;
  readonly activeEndpoint: ContinuityEndpoint;
  readonly epoch: number;
  readonly connectedWsClients: number;
  readonly endpoints: readonly XrContinuityEndpointSummary[];
  readonly pcOnlyGuardEnforced: true;
  readonly pcOnlyBlockedCategories: readonly ["shell", "file_write", "credential", "payment"];
  readonly xrPinningMode: "pre-transmit-sha256-der";
  readonly xrClientCoreModule: "station-client-core";
}

export interface VrmXrContinuityStatusView {
  readonly vaultLocked: boolean;
  readonly vrmChoreography: VrmChoreographySettingsView;
  readonly xrContinuity: XrContinuitySettingsView;
}

export interface VrmXrContinuityConfigureRequest {
  readonly prosodyChoreographyEnabled?: boolean;
  readonly byoNeuralOptIn?: boolean;
  readonly byoGestureBeat2Ack?: boolean;
  readonly xrHudEnabled?: boolean;
  readonly simulateGameMode?: boolean;
}

export interface VrmXrPresenceRequest {
  readonly active: boolean;
  readonly glassesWorn: boolean;
}

export interface VrmXrPcOnlyTestResult {
  readonly ok: boolean;
  readonly blocked: boolean;
  readonly code: string;
  readonly reason: string;
  readonly command: string;
  readonly status: VrmXrContinuityStatusView;
}

export interface VrmXrContinuityBridge {
  status(): Promise<VrmXrContinuityStatusView>;
  configure(req: VrmXrContinuityConfigureRequest): Promise<{
    readonly ok: boolean;
    readonly status: VrmXrContinuityStatusView;
    readonly error?: string;
  }>;
  recordXrPresence(req: VrmXrPresenceRequest): Promise<{
    readonly ok: boolean;
    readonly activeEndpoint?: ContinuityEndpoint;
    readonly epoch?: number;
    readonly status: VrmXrContinuityStatusView;
    readonly error?: string;
  }>;
  testPcOnlyGuard(req?: { readonly command?: string }): Promise<VrmXrPcOnlyTestResult>;
}
