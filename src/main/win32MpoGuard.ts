/**
 * Windows 11 DWM / Multi-Plane Overlay (MPO) automatic fullscreen flicker guard.
 *
 * On Windows 11, an Electron BrowserWindow using OS alpha transparency
 * (`transparent: true`, `frame: false`, `alwaysOnTop: true`) over or alongside a
 * DirectX/Vulkan fullscreen game can trigger Desktop Window Manager (DWM) MPO plane
 * demotion, black flashes, or frame-pacing stutter.
 *
 * When a fullscreen game starts on `win32` and the user's configured window mode is
 * `"floating"`, this guard temporarily overrides the effective window mode to
 * `"solid-docked"` (opaque frame, `transparent: false`, `alwaysOnTop: false`) without
 * mutating the user's persisted config, and restores `"floating"` automatically when
 * the fullscreen game ends.
 *
 * Escape hatches:
 * - `--disable-gpu-compositing` (CLI) or `ASTRA_NAVI_DISABLE_GPU_COMPOSITING=1` /
 *   `AI_CHAN_DISABLE_GPU_COMPOSITING=1` preserves Chromium's software-compositing
 *   escape hatch via `app.commandLine.appendSwitch("disable-gpu-compositing")`.
 * - `--no-win32-mpo-guard` or `ASTRA_NAVI_WIN32_MPO_GUARD=0` /
 *   `AI_CHAN_WIN32_MPO_GUARD=0` opts out of automatic fullscreen solid-docked switching.
 */

export type DesktopWindowMode = "floating" | "solid-docked";
export type WindowShowBehavior = "show" | "showInactive" | "hidden";

export interface CommandLineLike {
  hasSwitch(name: string): boolean;
  appendSwitch(name: string): void;
}

export interface Win32MpoGuardOptions {
  platform?: NodeJS.Platform;
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  configuredMode?: DesktopWindowMode;
}

export interface Win32MpoGuardState {
  readonly platform: NodeJS.Platform;
  readonly enabled: boolean;
  readonly gpuCompositingDisabled: boolean;
  readonly active: boolean;
  readonly activeGame: string | null;
  readonly configuredMode: DesktopWindowMode;
  readonly effectiveMode: DesktopWindowMode;
}

export interface Win32MpoTransition {
  readonly changed: boolean;
  readonly previousEffectiveMode: DesktopWindowMode;
  readonly effectiveMode: DesktopWindowMode;
  readonly active: boolean;
  readonly activeGame: string | null;
  readonly preserveFocus: boolean;
  readonly reason:
    "mpo-guard-engaged" | "mpo-guard-released" | "configured-mode-changed" | "unchanged";
}

function isTruthyFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function isFalsyFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off"
  );
}

/**
 * Returns true when the `--disable-gpu-compositing` escape hatch was requested via CLI
 * arguments or environment variables.
 */
export function hasDisableGpuCompositingEscapeHatch(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    argv.includes("--disable-gpu-compositing") ||
    isTruthyFlag(env["ASTRA_NAVI_DISABLE_GPU_COMPOSITING"]) ||
    isTruthyFlag(env["AI_CHAN_DISABLE_GPU_COMPOSITING"])
  );
}

/**
 * Applies Chromium's `--disable-gpu-compositing` escape hatch when requested via CLI
 * or env var, ensuring the switch is registered before `app.whenReady()`.
 */
export function applyGpuCompositingEscapeHatch(
  commandLine: CommandLineLike,
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!hasDisableGpuCompositingEscapeHatch(argv, env)) return false;
  if (!commandLine.hasSwitch("disable-gpu-compositing")) {
    commandLine.appendSwitch("disable-gpu-compositing");
  }
  return true;
}

/**
 * Automatic Win32 MPO fullscreen guard is enabled by default on `win32` unless
 * explicitly opted out via `--no-win32-mpo-guard` or `ASTRA_NAVI_WIN32_MPO_GUARD=0`.
 */
export function isWin32MpoGuardEnabled(
  platform: NodeJS.Platform = process.platform,
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform !== "win32") return false;
  if (argv.includes("--no-win32-mpo-guard")) return false;
  if (isFalsyFlag(env["ASTRA_NAVI_WIN32_MPO_GUARD"])) return false;
  if (isFalsyFlag(env["AI_CHAN_WIN32_MPO_GUARD"])) return false;
  return true;
}

/**
 * Chooses how a recreated main BrowserWindow should appear so fullscreen games are
 * never focus-stolen or alt-tabbed and hidden overlays stay hidden.
 */
export function resolveRecreateShowBehavior(options: {
  wasVisible: boolean;
  preserveFocus: boolean;
}): WindowShowBehavior {
  if (!options.wasVisible) return "hidden";
  return options.preserveFocus ? "showInactive" : "show";
}

export class Win32MpoFlickerGuard {
  private readonly platform: NodeJS.Platform;
  private readonly enabled: boolean;
  private readonly gpuCompositingDisabled: boolean;
  private configuredMode: DesktopWindowMode;
  private activeGame: string | null = null;

  constructor(options: Win32MpoGuardOptions = {}) {
    const argv = options.argv ?? process.argv;
    const env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.enabled = isWin32MpoGuardEnabled(this.platform, argv, env);
    this.gpuCompositingDisabled = hasDisableGpuCompositingEscapeHatch(argv, env);
    this.configuredMode = options.configuredMode ?? "floating";
  }

  /** True while the guard is actively overriding a floating overlay to solid-docked. */
  isActive(): boolean {
    return this.enabled && this.activeGame !== null && this.configuredMode === "floating";
  }

  /** Effective window mode for BrowserWindow creation and renderer backdrop state. */
  effectiveWindowMode(): DesktopWindowMode {
    return this.isActive() ? "solid-docked" : this.configuredMode;
  }

  snapshot(): Win32MpoGuardState {
    return {
      platform: this.platform,
      enabled: this.enabled,
      gpuCompositingDisabled: this.gpuCompositingDisabled,
      active: this.isActive(),
      activeGame: this.activeGame,
      configuredMode: this.configuredMode,
      effectiveMode: this.effectiveWindowMode(),
    };
  }

  /**
   * Synchronizes the user's configured window mode without overwriting it when the
   * MPO guard is active during a fullscreen game.
   */
  syncConfiguredMode(mode: DesktopWindowMode): Win32MpoTransition {
    const previousEffectiveMode = this.effectiveWindowMode();
    this.configuredMode = mode;
    const effectiveMode = this.effectiveWindowMode();
    const changed = previousEffectiveMode !== effectiveMode;
    return {
      changed,
      previousEffectiveMode,
      effectiveMode,
      active: this.isActive(),
      activeGame: this.activeGame,
      preserveFocus: true,
      reason: changed ? "configured-mode-changed" : "unchanged",
    };
  }

  /** Called when GameWatch detects an active fullscreen game starting. */
  onFullscreenGameStarted(game: string): Win32MpoTransition {
    const previousEffectiveMode = this.effectiveWindowMode();
    const cleaned = game.trim() || "fullscreen game";
    this.activeGame = cleaned;
    const effectiveMode = this.effectiveWindowMode();
    const changed = previousEffectiveMode !== effectiveMode;
    return {
      changed,
      previousEffectiveMode,
      effectiveMode,
      active: this.isActive(),
      activeGame: this.activeGame,
      preserveFocus: true,
      reason: changed ? "mpo-guard-engaged" : "unchanged",
    };
  }

  /** Called when GameWatch detects the active fullscreen game has exited. */
  onFullscreenGameEnded(): Win32MpoTransition {
    const previousEffectiveMode = this.effectiveWindowMode();
    this.activeGame = null;
    const effectiveMode = this.effectiveWindowMode();
    const changed = previousEffectiveMode !== effectiveMode;
    return {
      changed,
      previousEffectiveMode,
      effectiveMode,
      active: this.isActive(),
      activeGame: this.activeGame,
      preserveFocus: true,
      reason: changed ? "mpo-guard-released" : "unchanged",
    };
  }
}
