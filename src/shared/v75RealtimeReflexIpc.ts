/**
 * Type-only IPC contract for Phase v7.5 Track 2 Settings surface & Stage HUD overlay:
 *   `Settings -> Real-Time Reflex & Input`
 *   - Wayland dual-tier physical takeover selector (`zero_priv` default `~6–15 ms` vs
 *     opt-in read-only `evdev_opt_in` `< 2 ms`)
 *   - Active `ExplicitUserIntentLease` badge (auto-activated on direct untainted Owner request,
 *     redacted when vault is locked)
 *   - `ANTICHEAT_HID_LOCKED` live indicator (`0` capture frames, `0` HID syscalls, `0 MiB` VRAM)
 *   - System-0 / System-1 reflex cadence + P2A p50 / p95 / p99 telemetry & Stage HUD overlay toggle
 *   - Live atomic `TunableParams` steering (`coinBias`, `safetyMarginPx`, `pauseOnPopup`)
 *   - Fail-safe **Emergency Reflex E-Stop** (executable even while encrypted vault is locked!)
 *
 * Strictly type-only (zero runtime exports -> 0 `out/preload/chunks/`).
 */

export type WaylandTakeoverTier = "zero_priv" | "evdev_opt_in";

export interface RealtimeReflexLeaseSummary {
  readonly active: boolean;
  /** Redacted to `null` whenever vault is locked. */
  readonly targetApp: string | null;
  readonly targetPid: number | null;
  readonly controlEpoch: number;
  readonly captureFps: number;
  readonly source: "explicit_owner_intent" | "none";
}

export interface RealtimeReflexLatencyTelemetry {
  readonly activeTier: "tier_a_graph" | "tier_b_wasi" | "s1_action_dsl" | "idle";
  readonly s0CadenceHz: number;
  readonly s1CadenceHz: number;
  readonly p2aP50Ms: number;
  readonly p2aP95Ms: number;
  readonly p2aP99Ms: number;
  readonly sampleCount: number;
  readonly nightWatchInterrupts: number;
  readonly nightWatchVoids: number;
  readonly nightWatchWakes: number;
}

export interface RealtimeReflexTunableParamsView {
  readonly coinBias: number;
  readonly safetyMarginPx: number;
  readonly pauseOnPopup: boolean;
  readonly leadTimeMs: number;
  readonly dodgeThresholdTtcMs: number;
}

export interface RealtimeReflexNativeEngineStatus {
  readonly binaryFound: boolean;
  /** Basename only when unlocked (`"astra-reflex"` / `"astra-reflex.exe"`), `null` when absent or vault locked. */
  readonly binaryName: string | null;
  readonly running: boolean;
  /** Live process PID when running & unlocked; redacted to `null` when vault is locked. */
  readonly pid: number | null;
  readonly ortLoaded: boolean;
  readonly ortVersion: string | null;
  readonly cudaGraphSupported: boolean;
  readonly shmAttached: boolean;
  readonly shmBacking: "os_shm_file" | "in_process_sab";
  readonly lastError: string | null;
}

export interface RealtimeReflexStatusView {
  readonly vaultLocked: boolean;
  readonly estopActive: boolean;
  readonly estopReason: string | null;
  readonly waylandTakeoverTier: WaylandTakeoverTier;
  readonly waylandTakeoverExpectedMs: string;
  readonly hudOverlayEnabled: boolean;
  readonly s0ReflexEnabled: boolean;
  readonly s1ActionDslEnabled: boolean;
  readonly nightWatchEnabled: boolean;
  readonly antiCheatHidLocked: boolean;
  /** Redacted to `null` whenever vault is locked. */
  readonly antiCheatLockedProcess: string | null;
  readonly reflexVramMb: number;
  readonly reflexMaxVramMb: number;
  readonly brainPrefillDeferred: boolean;
  readonly nativeEngineReady: boolean;
  readonly nativeEngine: RealtimeReflexNativeEngineStatus;
  readonly activeGraphId: string | null;
  readonly intentLease: RealtimeReflexLeaseSummary;
  readonly telemetry: RealtimeReflexLatencyTelemetry;
  readonly tunableParams: RealtimeReflexTunableParamsView;
}

export interface RealtimeReflexConfigureRequest {
  readonly waylandTakeoverTier?: WaylandTakeoverTier;
  readonly hudOverlayEnabled?: boolean;
  readonly s0ReflexEnabled?: boolean;
  readonly s1ActionDslEnabled?: boolean;
  readonly nightWatchEnabled?: boolean;
  readonly simulateAntiCheatLock?: boolean;
  readonly simulateIntentLeaseApp?: string | null;
}

export interface RealtimeReflexUpdateParamsRequest {
  readonly coinBias?: number;
  readonly safetyMarginPx?: number;
  readonly pauseOnPopup?: boolean;
  readonly leadTimeMs?: number;
  readonly dodgeThresholdTtcMs?: number;
  readonly voiceDirective?: string;
}

export interface RealtimeReflexActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly status: RealtimeReflexStatusView;
}

export interface ReflexHudOverlayPayload {
  readonly visible: boolean;
  readonly estopActive: boolean;
  readonly antiCheatHidLocked: boolean;
  readonly intentLeaseActive: boolean;
  readonly intentTargetApp: string | null;
  readonly s0CadenceHz: number;
  readonly s1CadenceHz: number;
  readonly p2aP50Ms: number;
  readonly p2aP95Ms: number;
  readonly p2aP99Ms: number;
  readonly waylandTakeoverTier: WaylandTakeoverTier;
}

export interface RealtimeReflexBridge {
  status(): Promise<RealtimeReflexStatusView>;
  configure(req: RealtimeReflexConfigureRequest): Promise<RealtimeReflexActionResult>;
  updateParams(req: RealtimeReflexUpdateParamsRequest): Promise<RealtimeReflexActionResult>;
  estop(reason?: string): Promise<RealtimeReflexActionResult>;
  clearEstop(): Promise<RealtimeReflexActionResult>;
}
