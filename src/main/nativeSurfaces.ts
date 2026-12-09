import { release as defaultOsRelease } from "node:os";
import * as electron from "electron";

/**
 * Cross-OS Native Backdrop Surface Controller (`P6-4` / `NS-6.x`).
 *
 * Applies OS-native translucent backdrop materials strictly to eligible chrome
 * windows while keeping transparent 3D avatar / coach / subtitle overlays completely
 * untouched:
 *
 * - **Windows 11 (`win32`):** Calls `win.setBackgroundMaterial("mica" | "acrylic" | "tabbed" | "none")`
 *   only when the parsed OS build from `os.release()` is `>= 22621` (Win11 22H2+ full
 *   Mica / Tabbed / Acrylic support) or `>= 22000` (Win11 21H2 Mica fallback). Older
 *   builds (such as Windows 10 `19045`) stay on crisp CSS fallback without invoking DWM
 *   backdrop setters.
 * - **macOS (`darwin`):** Calls `win.setVibrancy("under-window" | "sidebar" | "hud" | null)`.
 * - **Linux (`linux`):** Never invokes visual window shape clipping and returns
 *   `{ applied: "css-fallback", material: "none" }` so Wayland/X11 themes render cleanly.
 *
 * Mandatory safety & accessibility gates:
 * 1. Transparent overlay windows (`"stage"`, `"coach"`, `"subtitles"`) are strictly
 *    refused with reason `"transparent-overlay-ineligible"` so alpha-composited avatar
 *    rendering is never corrupted.
 * 2. Automatically downgrades to `"none"` / `null` whenever
 *    `nativeTheme.prefersReducedTransparency`, `nativeTheme.shouldUseHighContrastColors`,
 *    `userReducedTransparency`, or `gameModeYield` is active, and restores cleanly when
 *    those signals clear.
 * 3. `attachNativeSurfaceController()` subscribes to `nativeTheme` `"updated"` events
 *    and guarantees zero leaked listeners via its idempotent `dispose()` teardown.
 */

export const CHROME_SURFACE_WINDOW_ROLES = [
  "settings",
  "workbench",
  "magnetic-chat",
] as const;

export const OVERLAY_SURFACE_WINDOW_ROLES = [
  "stage",
  "coach",
  "subtitles",
] as const;

export type ChromeSurfaceWindowRole = (typeof CHROME_SURFACE_WINDOW_ROLES)[number];
export type OverlaySurfaceWindowRole = (typeof OVERLAY_SURFACE_WINDOW_ROLES)[number];
export type NativeSurfaceWindowRole = ChromeSurfaceWindowRole | OverlaySurfaceWindowRole;

export type WindowsBackdropMaterial = "mica" | "acrylic" | "tabbed" | "none";
export type MacVibrancyMaterial = "under-window" | "sidebar" | "hud" | null;
export type ActiveMacVibrancyMaterial = Exclude<MacVibrancyMaterial, null>;
export type ResolvedSurfaceMaterial = WindowsBackdropMaterial | ActiveMacVibrancyMaterial;

/** Windows 11 21H2 initial release build (Mica fallback tier). */
export const WIN11_21H2_MIN_BUILD = 22000;

/** Windows 11 22H2 release build (`DWMWA_SYSTEMBACKDROP_TYPE`: Mica / Tabbed / Acrylic). */
export const WIN11_22H2_MIN_BUILD = 22621;

export const DEFAULT_WINDOWS_MATERIAL_BY_ROLE: Readonly<
  Record<ChromeSurfaceWindowRole, WindowsBackdropMaterial>
> = {
  settings: "mica",
  workbench: "tabbed",
  "magnetic-chat": "acrylic",
};

export const DEFAULT_MAC_VIBRANCY_BY_ROLE: Readonly<
  Record<ChromeSurfaceWindowRole, ActiveMacVibrancyMaterial>
> = {
  settings: "sidebar",
  workbench: "under-window",
  "magnetic-chat": "hud",
};

export type NativeSurfaceAppliedKind =
  | "win32-material"
  | "darwin-vibrancy"
  | "css-fallback"
  | "downgraded"
  | "refused";

export type NativeSurfaceReason =
  | "applied"
  | "win11-21h2-mica-fallback"
  | "transparent-overlay-ineligible"
  | "window-destroyed"
  | "prefers-reduced-transparency"
  | "high-contrast"
  | "user-reduced-transparency"
  | "game-mode-yield"
  | "unsupported-windows-build"
  | "linux-css-fallback"
  | "unsupported-platform"
  | "api-unavailable"
  | "explicit-none";

export type WindowsBackdropSupportTier = "full" | "mica-only" | "unsupported";

export interface NativeSurfaceWindowLike {
  isDestroyed?(): boolean;
  setBackgroundMaterial?(material: WindowsBackdropMaterial): void;
  setVibrancy?(type: MacVibrancyMaterial): void;
  once?(event: "closed", listener: () => void): unknown;
  off?(event: "closed", listener: () => void): unknown;
  removeListener?(event: "closed", listener: () => void): unknown;
}

export interface NativeThemeLike {
  readonly prefersReducedTransparency?: boolean;
  readonly shouldUseHighContrastColors?: boolean;
  readonly shouldUseDarkColors?: boolean;
  on(event: "updated", listener: () => void): unknown;
  off?(event: "updated", listener: () => void): unknown;
  removeListener?(event: "updated", listener: () => void): unknown;
}

export interface NativeSurfaceGates {
  readonly prefersReducedTransparency: boolean;
  readonly highContrast: boolean;
  readonly userReducedTransparency: boolean;
  readonly gameModeYield: boolean;
}

export interface NativeSurfaceDecision {
  readonly windowRole: NativeSurfaceWindowRole;
  readonly platform: NodeJS.Platform;
  readonly applied: NativeSurfaceAppliedKind;
  readonly material: ResolvedSurfaceMaterial;
  readonly vibrancy: MacVibrancyMaterial;
  readonly reason: NativeSurfaceReason;
  readonly windowsBuild: number | null;
  readonly cssFallbackRequired: boolean;
  readonly gates: NativeSurfaceGates;
}

export interface NativeSurfaceOptions {
  readonly windowRole: NativeSurfaceWindowRole;
  /** Belt-and-suspenders guard: any transparent overlay window is unconditionally refused. */
  readonly isTransparentOverlay?: boolean;
  readonly platform?: NodeJS.Platform;
  /** Override `os.release()` (useful for deterministic cross-OS tests). */
  readonly release?: string;
  /** Override Electron `nativeTheme` (useful for deterministic unit tests). */
  readonly nativeTheme?: NativeThemeLike | null;
  readonly preferredWindowsMaterial?: WindowsBackdropMaterial;
  readonly preferredMacVibrancy?: MacVibrancyMaterial;
  readonly userReducedTransparency?: boolean;
  readonly gameModeYield?: boolean;
}

export interface NativeSurfaceControllerOptions extends NativeSurfaceOptions {
  readonly onChange?: (
    next: NativeSurfaceDecision,
    previous: NativeSurfaceDecision,
  ) => void;
}

export interface NativeSurfaceController {
  getState(): NativeSurfaceDecision;
  refresh(): NativeSurfaceDecision;
  setUserReducedTransparency(enabled: boolean): NativeSurfaceDecision;
  setGameModeYield(active: boolean): NativeSurfaceDecision;
  setPreferredMaterial(preferences: {
    windowsMaterial?: WindowsBackdropMaterial;
    macVibrancy?: MacVibrancyMaterial;
  }): NativeSurfaceDecision;
  isDisposed(): boolean;
  dispose(): void;
}

const CHROME_ROLE_SET: ReadonlySet<string> = new Set<string>(CHROME_SURFACE_WINDOW_ROLES);
const OVERLAY_ROLE_SET: ReadonlySet<string> = new Set<string>(OVERLAY_SURFACE_WINDOW_ROLES);

export function isEligibleChromeRole(
  role: NativeSurfaceWindowRole,
): role is ChromeSurfaceWindowRole {
  return CHROME_ROLE_SET.has(role);
}

export function isTransparentOverlayRole(
  role: NativeSurfaceWindowRole,
): role is OverlaySurfaceWindowRole {
  return OVERLAY_ROLE_SET.has(role);
}

interface ParsedWindowsRelease {
  readonly major: number;
  readonly minor: number;
  readonly build: number;
}

function parseWindowsRelease(releaseString: string): ParsedWindowsRelease | null {
  const match = /^\s*(\d+)\.(\d+)\.(\d+)/.exec(releaseString);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const build = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(build)) {
    return null;
  }
  return { major, minor, build };
}

/**
 * Extracts the Windows build number from `os.release()` (e.g. `"10.0.22621"` -> `22621`).
 * Returns `null` when the release string is not a Windows `major.minor.build` triplet.
 */
export function parseWindowsBuildNumber(releaseString: string): number | null {
  const parsed = parseWindowsRelease(releaseString);
  return parsed ? parsed.build : null;
}

/**
 * Classifies Windows DWM system backdrop capability from `os.release()`:
 * - `"full"`: Windows 11 22H2+ (`10.0.22621+` or major `> 10`) — Mica, Tabbed, Acrylic, None.
 * - `"mica-only"`: Windows 11 21H2 (`10.0.22000..22620`) — Mica fallback or None.
 * - `"unsupported"`: Windows 10 (`< 22000`), older Windows (`major < 10`), or unparseable.
 */
export function resolveWindowsBackdropTier(releaseString: string): WindowsBackdropSupportTier {
  const parsed = parseWindowsRelease(releaseString);
  if (!parsed) return "unsupported";
  if (parsed.major > 10) return "full";
  if (parsed.major < 10) return "unsupported";
  if (parsed.build >= WIN11_22H2_MIN_BUILD) return "full";
  if (parsed.build >= WIN11_21H2_MIN_BUILD) return "mica-only";
  return "unsupported";
}

function resolveDefaultNativeTheme(): NativeThemeLike | null {
  try {
    const theme = (electron as { nativeTheme?: unknown }).nativeTheme;
    if (
      typeof theme === "object" &&
      theme !== null &&
      typeof (theme as { on?: unknown }).on === "function"
    ) {
      return theme as NativeThemeLike;
    }
  } catch {
    // Partial `electron` module mocks in unit tests may omit `nativeTheme`.
  }
  return null;
}

function readGates(
  theme: NativeThemeLike | null,
  userReducedTransparency: boolean,
  gameModeYield: boolean,
): NativeSurfaceGates {
  let prefersReducedTransparency = false;
  let highContrast = false;
  if (theme) {
    try {
      prefersReducedTransparency = Boolean(theme.prefersReducedTransparency);
    } catch {
      prefersReducedTransparency = false;
    }
    try {
      highContrast = Boolean(theme.shouldUseHighContrastColors);
    } catch {
      highContrast = false;
    }
  }
  return {
    prefersReducedTransparency,
    highContrast,
    userReducedTransparency: Boolean(userReducedTransparency),
    gameModeYield: Boolean(gameModeYield),
  };
}

function firstActiveDowngradeReason(gates: NativeSurfaceGates): NativeSurfaceReason | null {
  if (gates.highContrast) return "high-contrast";
  if (gates.prefersReducedTransparency) return "prefers-reduced-transparency";
  if (gates.userReducedTransparency) return "user-reduced-transparency";
  if (gates.gameModeYield) return "game-mode-yield";
  return null;
}

/**
 * Pure policy evaluator computing the native backdrop surface decision for a window
 * without invoking any Electron APIs.
 */
export function evaluateNativeSurfacePolicy(
  options: NativeSurfaceOptions,
): NativeSurfaceDecision {
  const platform = options.platform ?? process.platform;
  const theme =
    options.nativeTheme !== undefined ? options.nativeTheme : resolveDefaultNativeTheme();
  const gates = readGates(
    theme,
    options.userReducedTransparency ?? false,
    options.gameModeYield ?? false,
  );
  const windowsBuild =
    platform === "win32" ? parseWindowsBuildNumber(options.release ?? defaultOsRelease()) : null;

  // Gate 1: Transparent overlay windows are strictly ineligible so avatar/coach/subtitle
  // alpha compositing can never be corrupted by OS backdrop materials.
  if (!isEligibleChromeRole(options.windowRole) || options.isTransparentOverlay === true) {
    return {
      windowRole: options.windowRole,
      platform,
      applied: "refused",
      material: "none",
      vibrancy: null,
      reason: "transparent-overlay-ineligible",
      windowsBuild,
      cssFallbackRequired: false,
      gates,
    };
  }

  // Gate 2: Linux (Wayland/X11) uses crisp CSS surfaces and never invokes visual clipping.
  if (platform === "linux") {
    return {
      windowRole: options.windowRole,
      platform,
      applied: "css-fallback",
      material: "none",
      vibrancy: null,
      reason: "linux-css-fallback",
      windowsBuild: null,
      cssFallbackRequired: true,
      gates,
    };
  }

  // Gate 3: Windows 11 Mica / Tabbed / Acrylic (build >= 22621 full; >= 22000 Mica fallback).
  if (platform === "win32") {
    const releaseStr = options.release ?? defaultOsRelease();
    const tier = resolveWindowsBackdropTier(releaseStr);
    if (tier === "unsupported") {
      return {
        windowRole: options.windowRole,
        platform,
        applied: "css-fallback",
        material: "none",
        vibrancy: null,
        reason: "unsupported-windows-build",
        windowsBuild,
        cssFallbackRequired: true,
        gates,
      };
    }

    const downgradeReason = firstActiveDowngradeReason(gates);
    if (downgradeReason) {
      return {
        windowRole: options.windowRole,
        platform,
        applied: "downgraded",
        material: "none",
        vibrancy: null,
        reason: downgradeReason,
        windowsBuild,
        cssFallbackRequired: true,
        gates,
      };
    }

    const requested =
      options.preferredWindowsMaterial ?? DEFAULT_WINDOWS_MATERIAL_BY_ROLE[options.windowRole];
    if (requested === "none") {
      return {
        windowRole: options.windowRole,
        platform,
        applied: "downgraded",
        material: "none",
        vibrancy: null,
        reason: "explicit-none",
        windowsBuild,
        cssFallbackRequired: true,
        gates,
      };
    }

    if (tier === "mica-only" && requested !== "mica") {
      return {
        windowRole: options.windowRole,
        platform,
        applied: "win32-material",
        material: "mica",
        vibrancy: null,
        reason: "win11-21h2-mica-fallback",
        windowsBuild,
        cssFallbackRequired: false,
        gates,
      };
    }

    return {
      windowRole: options.windowRole,
      platform,
      applied: "win32-material",
      material: requested,
      vibrancy: null,
      reason: "applied",
      windowsBuild,
      cssFallbackRequired: false,
      gates,
    };
  }

  // Gate 4: macOS NSVisualEffectView Vibrancy.
  if (platform === "darwin") {
    const downgradeReason = firstActiveDowngradeReason(gates);
    if (downgradeReason) {
      return {
        windowRole: options.windowRole,
        platform,
        applied: "downgraded",
        material: "none",
        vibrancy: null,
        reason: downgradeReason,
        windowsBuild: null,
        cssFallbackRequired: true,
        gates,
      };
    }

    const requested =
      options.preferredMacVibrancy !== undefined
        ? options.preferredMacVibrancy
        : DEFAULT_MAC_VIBRANCY_BY_ROLE[options.windowRole];
    if (requested === null) {
      return {
        windowRole: options.windowRole,
        platform,
        applied: "downgraded",
        material: "none",
        vibrancy: null,
        reason: "explicit-none",
        windowsBuild: null,
        cssFallbackRequired: true,
        gates,
      };
    }

    return {
      windowRole: options.windowRole,
      platform,
      applied: "darwin-vibrancy",
      material: requested,
      vibrancy: requested,
      reason: "applied",
      windowsBuild: null,
      cssFallbackRequired: false,
      gates,
    };
  }

  return {
    windowRole: options.windowRole,
    platform,
    applied: "css-fallback",
    material: "none",
    vibrancy: null,
    reason: "unsupported-platform",
    windowsBuild: null,
    cssFallbackRequired: true,
    gates,
  };
}

/**
 * Evaluates and applies the resolved OS-native backdrop surface to `win`.
 *
 * Guarantees:
 * - Never calls `setBackgroundMaterial` or `setVibrancy` on transparent overlays
 *   (`"stage"`, `"coach"`, `"subtitles"`) or destroyed windows.
 * - Never calls `setBackgroundMaterial` on Windows builds `< 22000` or on Linux.
 * - Gracefully degrades to `{ applied: "css-fallback", material: "none" }` if the
 *   underlying Electron API is absent or throws.
 */
export function applyNativeSurface(
  win: NativeSurfaceWindowLike,
  options: NativeSurfaceOptions,
): NativeSurfaceDecision {
  const decision = evaluateNativeSurfacePolicy(options);

  if (decision.applied === "refused") {
    return decision;
  }

  if (win.isDestroyed?.()) {
    return {
      ...decision,
      applied: "refused",
      material: "none",
      vibrancy: null,
      reason: "window-destroyed",
      cssFallbackRequired: false,
    };
  }

  if (decision.applied === "css-fallback") {
    return decision;
  }

  if (decision.platform === "win32") {
    if (typeof win.setBackgroundMaterial !== "function") {
      return {
        ...decision,
        applied: "css-fallback",
        material: "none",
        vibrancy: null,
        reason: "api-unavailable",
        cssFallbackRequired: true,
      };
    }
    try {
      const mat: WindowsBackdropMaterial =
        decision.applied === "win32-material"
          ? (decision.material as WindowsBackdropMaterial)
          : "none";
      win.setBackgroundMaterial(mat);
      return decision;
    } catch {
      return {
        ...decision,
        applied: "css-fallback",
        material: "none",
        vibrancy: null,
        reason: "api-unavailable",
        cssFallbackRequired: true,
      };
    }
  }

  if (decision.platform === "darwin") {
    if (typeof win.setVibrancy !== "function") {
      return {
        ...decision,
        applied: "css-fallback",
        material: "none",
        vibrancy: null,
        reason: "api-unavailable",
        cssFallbackRequired: true,
      };
    }
    try {
      win.setVibrancy(decision.vibrancy);
      return decision;
    } catch {
      return {
        ...decision,
        applied: "css-fallback",
        material: "none",
        vibrancy: null,
        reason: "api-unavailable",
        cssFallbackRequired: true,
      };
    }
  }

  return decision;
}

function decisionChanged(a: NativeSurfaceDecision, b: NativeSurfaceDecision): boolean {
  return (
    a.applied !== b.applied ||
    a.material !== b.material ||
    a.vibrancy !== b.vibrancy ||
    a.reason !== b.reason
  );
}

function detachListener(
  emitter: {
    off?(event: "updated" | "closed", listener: () => void): unknown;
    removeListener?(event: "updated" | "closed", listener: () => void): unknown;
  },
  event: "updated" | "closed",
  listener: () => void,
): void {
  if (typeof emitter.off === "function") {
    emitter.off(event, listener);
  } else if (typeof emitter.removeListener === "function") {
    emitter.removeListener(event, listener);
  }
}

/**
 * Attaches a live OS-theme-reactive native surface controller to a BrowserWindow.
 *
 * Subscribes to `nativeTheme` `"updated"` events and re-evaluates automatically whenever
 * `prefersReducedTransparency` or `shouldUseHighContrastColors` toggles. Returns a
 * controller with an idempotent `dispose()` teardown that detaches all listeners cleanly.
 *
 * Transparent overlays (`"stage"`, `"coach"`, `"subtitles"`) are strictly refused up front
 * without mutating the window or attaching theme listeners.
 */
export function attachNativeSurfaceController(
  win: NativeSurfaceWindowLike,
  options: NativeSurfaceControllerOptions,
): NativeSurfaceController {
  const resolvedTheme =
    options.nativeTheme !== undefined ? options.nativeTheme : resolveDefaultNativeTheme();

  let userReducedTransparency = options.userReducedTransparency ?? false;
  let gameModeYield = options.gameModeYield ?? false;
  let preferredWindowsMaterial = options.preferredWindowsMaterial;
  let preferredMacVibrancy = options.preferredMacVibrancy;
  let disposed = false;

  const currentOptions = (): NativeSurfaceOptions => ({
    windowRole: options.windowRole,
    isTransparentOverlay: options.isTransparentOverlay,
    platform: options.platform,
    release: options.release,
    nativeTheme: resolvedTheme,
    preferredWindowsMaterial,
    preferredMacVibrancy,
    userReducedTransparency,
    gameModeYield,
  });

  let state = applyNativeSurface(win, currentOptions());

  const reevaluate = (): NativeSurfaceDecision => {
    if (disposed) return state;
    const previous = state;
    const next = applyNativeSurface(win, currentOptions());
    state = next;
    if (decisionChanged(previous, next)) {
      options.onChange?.(next, previous);
    }
    return state;
  };

  let themeSubscribed = false;
  let windowCloseSubscribed = false;

  const handleThemeUpdated = (): void => {
    if (disposed) return;
    if (win.isDestroyed?.()) {
      dispose();
      return;
    }
    reevaluate();
  };

  const handleWindowClosed = (): void => {
    dispose();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (themeSubscribed && resolvedTheme) {
      detachListener(resolvedTheme, "updated", handleThemeUpdated);
      themeSubscribed = false;
    }
    if (windowCloseSubscribed) {
      detachListener(win, "closed", handleWindowClosed);
      windowCloseSubscribed = false;
    }
  };

  const canSubscribe =
    isEligibleChromeRole(options.windowRole) &&
    options.isTransparentOverlay !== true &&
    !win.isDestroyed?.();

  if (canSubscribe) {
    if (resolvedTheme && typeof resolvedTheme.on === "function") {
      resolvedTheme.on("updated", handleThemeUpdated);
      themeSubscribed = true;
    }
    if (typeof win.once === "function") {
      win.once("closed", handleWindowClosed);
      windowCloseSubscribed = true;
    }
  }

  return {
    getState: () => state,
    refresh: () => reevaluate(),
    setUserReducedTransparency: (enabled: boolean) => {
      userReducedTransparency = Boolean(enabled);
      return reevaluate();
    },
    setGameModeYield: (active: boolean) => {
      gameModeYield = Boolean(active);
      return reevaluate();
    },
    setPreferredMaterial: (preferences) => {
      if (preferences.windowsMaterial !== undefined) {
        preferredWindowsMaterial = preferences.windowsMaterial;
      }
      if (preferences.macVibrancy !== undefined) {
        preferredMacVibrancy = preferences.macVibrancy;
      }
      return reevaluate();
    },
    isDisposed: () => disposed,
    dispose,
  };
}
