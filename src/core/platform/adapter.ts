import { join } from "node:path";
import type { AntiCheatBoundaryGuard } from "../antiCheatGuard.ts";
import type { DesktopLayout, MediaAction, NowPlaying, WindowAction, WindowDetail } from "../desktop.ts";
import type { AccessibilitySwitch } from "../accessibilitySwitch.ts";
import type { ControlList, Hands, HandsAbilities } from "../hands.ts";
import type { MonitorChild } from "../notices.ts";
import { resolveBundledRoot } from "../paths.ts";
import type { EarsProcess } from "../shipEars.ts";
import { LinuxPlatformAdapter } from "./linux.ts";
import { MacOsPlatformAdapter } from "./macos.ts";
import type {
  NativeSubstrateAdapterConfig,
  NativeSubstrateProbe,
  NativeSubstrateSupervisor,
} from "./nativeSubstrate.ts";
import { WindowsPlatformAdapter } from "./windows.ts";
import type { XdgDesktopPortalAdapter } from "./xdgPortal.ts";

export interface PlatformAudioStream {
  id: string;
  app: string;
  mediaName: string;
  volumePercent?: number;
  muted?: boolean;
  /** A stream that records (a microphone in use), as PipeWire's capture streams are. */
  capturing?: boolean;
}

export interface PlatformCompanionOverlay {
  install(options: {
    appId: string;
    title: string;
    scriptPath: string;
    margin: { right: number; bottom: number };
  }): Promise<(() => Promise<void>) | null>;
}

export interface PlatformGpuVramStatus {
  totalBytes: number;
  freeBytes: number;
  utilizationPercent?: number;
  source: "nvml" | "dxgi" | "metal" | "sysfs" | "unknown";
}

/** What the accessibility bus says is selected in the program in front. */
export type SelectionRead =
  | {
      text: string;
      toolkit: "konsole" | "firefox" | "chrome" | "gtk" | "qt" | "other";
      app: string;
      pid: number;
      /** The program's own character offset where the selection starts (for a selection
       * across objects, in its first object). */
      start: number;
      /** The program's own offset where it ends, in its own convention: for Konsole the last
       * selected cell, inclusive (measured 2026-12-15); everywhere else one past the last
       * selected character, exclusive. For a selection across objects, in its last object. */
      end: number;
      cut: boolean;
      /** Where it is, so it can be found again; absent when it was cut or that cannot be told. */
      where?: SelectionWhere;
    }
  | { none: "no-selection" | "not-on-bus" | "no-focus" | "too-big" };

/** A box in pixels, in the window's own coordinates (its client area's, on Wayland). */
export interface SelectionBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One object's part of a selection: its index path from its program, and the offsets read. */
export interface SelectionSpan {
  path: number[];
  start: number;
  end: number;
}

/**
 * Where a selection is, read from the same objects, moment and offsets as its text (R77). The
 * digest says whether the range still reads the same; it is never the text. `box` is null when
 * the program's box for it could not be read or is not to be trusted.
 */
export interface SelectionWhere {
  /** Its window's own id on the accessibility bus: no other window of the program has it. */
  frame: string;
  spans: SelectionSpan[];
  digest: string;
  box: SelectionBox | null;
}

/** The range to read again: nothing is read unless its path still leads into that window. */
export interface SelectionTarget {
  pid: number;
  frame: string;
  spans: readonly SelectionSpan[];
}

/** The same range read again: its digest and box now, or why it could not be read. */
export type SelectionExtents =
  { digest: string; box: SelectionBox | null } | { none: "gone" | "not-on-bus" };

/**
 * Strict cross-platform boundary isolating OS-specific plumbing (KWin/AT-SPI/PipeWire on
 * Linux; Win32/UIA/WGC/WASAPI/DXGI on Windows; JXA/AXUIElement/ScreenCaptureKit/Metal on
 * macOS) so `core/` safety invariants remain identical across operating systems.
 */
export interface PlatformAdapter {
  readonly platform: "linux" | "win32" | "darwin";
  readonly windowManager: {
    layout(): Promise<DesktopLayout>;
    windowAt(x: number, y: number): Promise<{ id: string; app: string; title: string } | null>;
    act(windowId: string, action: WindowAction): Promise<boolean>;
    lockScreen(): Promise<void>;
    companionOverlay?: PlatformCompanionOverlay;
  };
  readonly accessibilityTree: {
    controls(
      target: { pid: number; title: string; app?: string },
      words?: string,
    ): Promise<ControlList>;
    press(
      target: { pid: number; title: string; app?: string },
      control: { name?: string; which?: number },
    ): Promise<{ kind: string; name: string; on?: boolean }>;
    fill(
      target: { pid: number; title: string; app?: string },
      control: { name?: string; which?: number },
      text: string,
    ): Promise<{ field: string; now: string }>;
    /** What is selected in the program in front, read over the accessibility bus. Linux only. */
    readSelection?(): Promise<SelectionRead>;
    /** Reads a selection's range again by its `where`, whatever has the focus; only reads. */
    selectionExtents?(target: SelectionTarget): Promise<SelectionExtents>;
  };
  readonly inputInjector: {
    pointer(
      x: number,
      y: number,
      click?: { button: "left" | "right" | "middle"; clicks: number },
    ): Promise<void>;
    keys(combo: readonly string[], times?: number): Promise<void>;
    type(text: string): Promise<void>;
    scroll(notches: number): Promise<void>;
  };
  readonly clipboard?: {
    read(): Promise<string>;
    write(text: string): Promise<void>;
  };
  readonly media?: {
    nowPlaying(): Promise<NowPlaying[]>;
    control(action: MediaAction): Promise<NowPlaying | null>;
    getVolume(): Promise<{ percent: number; muted: boolean }>;
    setVolume(percent: number): Promise<{ percent: number; muted: boolean }>;
    setMuted(muted: boolean): Promise<{ percent: number; muted: boolean }>;
  };
  readonly screenCapture: {
    captureWindow(window: WindowDetail, outPath: string): Promise<void>;
    /**
     * Optional strictly window-bounded capture that NEVER requests a full-screen screenshot
     * (used by application-scoped co-working sessions so pixels outside the permitted window
     * are never captured).
     */
    captureWindowRegion?(window: WindowDetail, outPath: string): Promise<void>;
    captureScreen(outPath: string): Promise<void>;
  };
  readonly audioLoopback: {
    isAvailable(): Promise<boolean>;
    listStreams(): Promise<PlatformAudioStream[]>;
    spawnCapture?(source?: string): EarsProcess;
  };
  readonly systemNotices: {
    isAvailable(): Promise<boolean>;
    spawnMonitor?(): MonitorChild;
  };
  readonly gameDetector: {
    activeFullscreenGame(): Promise<string | null>;
    gpuVramStatus?(): Promise<PlatformGpuVramStatus | null>;
  };
  /** Optional persistent binary-framed native helper substrate (`O-2b`) with graceful fallback. */
  readonly nativeSubstrate?: NativeSubstrateProbe;
  abilities?(): Promise<HandsAbilities>;
  rest?(): Promise<void>;
  /** Lets go of what it started; a promise, where there is one, settles once all of it has ended. */
  dispose?(): void | Promise<void>;
}

export interface PlatformAdapterOptions {
  platform?: NodeJS.Platform;
  scriptDir: string;
  hands?: Hands;
  handsScript?: string;
  winScriptPath?: string;
  portal?: XdgDesktopPortalAdapter;
  companionOverlay?: PlatformCompanionOverlay;
  antiCheatGuard?: AntiCheatBoundaryGuard;
  nativeSubstrate?: NativeSubstrateSupervisor | NativeSubstrateAdapterConfig;
  /** The one owner of the desktop's accessibility switch (Linux hands hold it while they work). */
  accessibilitySwitch?: AccessibilitySwitch;
}

export function createPlatformAdapter(options: PlatformAdapterOptions): PlatformAdapter {
  const target = options.platform ?? process.platform;
  if (target === "win32") {
    return new WindowsPlatformAdapter({
      scriptPath:
        options.winScriptPath ?? join(resolveBundledRoot(process.cwd()), "hands", "win_hands.ps1"),
      ...(options.antiCheatGuard ? { antiCheatGuard: options.antiCheatGuard } : {}),
      ...(options.nativeSubstrate ? { nativeSubstrate: options.nativeSubstrate } : {}),
    });
  }
  if (target === "darwin") {
    return new MacOsPlatformAdapter({
      ...(options.antiCheatGuard ? { antiCheatGuard: options.antiCheatGuard } : {}),
      ...(options.nativeSubstrate ? { nativeSubstrate: options.nativeSubstrate } : {}),
    });
  }
  return new LinuxPlatformAdapter({
    scriptDir: options.scriptDir,
    hands: options.hands,
    handsScript: options.handsScript,
    portal: options.portal,
    companionOverlay: options.companionOverlay,
    ...(options.antiCheatGuard ? { antiCheatGuard: options.antiCheatGuard } : {}),
    ...(options.nativeSubstrate ? { nativeSubstrate: options.nativeSubstrate } : {}),
    ...(options.accessibilitySwitch ? { accessibilitySwitch: options.accessibilitySwitch } : {}),
  });
}

// ---------- Mobile Companion Parity Contract (Android & iOS) ----------

export type MobilePlatformName = "android" | "ios";

export type MobilePermissionKind =
  | "biometrics"
  | "camera"
  | "microphone"
  | "notifications"
  | "local_network";

export type MobilePermissionStatus = "granted" | "denied" | "prompt" | "unavailable";

export interface MobilePlatformCapabilities {
  biometrics: boolean;
  cameraBorrow: boolean;
  pushToTalk: boolean;
  offlineOutbox: boolean;
  backgroundPolling: boolean;
  notifications: boolean;
  mdnsDiscovery: boolean;
}

export interface MobileDiscoveredStation {
  id: string;
  name: string;
  baseUrl: string;
  certFingerprintSha256?: string;
}

export interface MobileCameraRequest {
  purpose: "document_scan" | "two_factor_qr" | "snapshot";
  facing?: "back" | "front";
  maxDimensionPx?: number;
  timeoutMs?: number;
}

export type MobileCameraResult =
  | {
      ok: true;
      mimeType: "image/jpeg" | "image/png";
      dataBase64: string;
      width: number;
      height: number;
      capturedAt: string;
    }
  | {
      ok: false;
      unsupported?: boolean;
      cancelled?: boolean;
      error: string;
    };

export interface MobileVoiceCapture {
  pcm16Base64: string;
  sampleRateHz: number;
  channels: 1;
  durationMs: number;
}

export interface MobileOutboxEntry {
  id: string;
  kind: "say" | "command" | "note";
  text: string;
  commandPayload?: Record<string, unknown>;
  createdAt: string;
}

export interface MobileServiceState {
  platform: MobilePlatformName;
  pairedStationId: string | null;
  pollingEnabled: boolean;
  outboxCount: number;
  hasSealedKey: boolean;
  recordingVoice: boolean;
}

/**
 * Cross-platform mobile runtime parity contract for the Android (`phone-app`) and iOS
 * (`ios-app`) companions, keeping biometric key sealing, pinned LAN station discovery, camera
 * borrow, 16 kHz PTT, offline outbox, and alert polling typed. The E2E suites drive her Station
 * with a TypeScript implementation of it (`tests/helpers/mobileStandIn.ts`); the desktop itself
 * ships none.
 */
export interface MobileRuntimeAdapter {
  readonly platform: MobilePlatformName;
  capabilities(): MobilePlatformCapabilities;
  readonly stationLink: {
    discoverStations(): Promise<MobileDiscoveredStation[]>;
    isPrivateLanUrl(url: string): boolean;
    verifyPinnedCert(expectedSha256Hex: string, presentedSha256Hex: string): boolean;
  };
  readonly permissions: {
    check(kind: MobilePermissionKind): Promise<MobilePermissionStatus>;
    request(kind: MobilePermissionKind): Promise<MobilePermissionStatus>;
  };
  readonly biometrics: {
    isAvailable(): Promise<boolean>;
    hasSealedKey(): Promise<boolean>;
    sealKey(key: string): Promise<void>;
    unlock(reason: string): Promise<{ ok: boolean; key?: string; error?: string }>;
    signApprovalChallenge?(
      digestHex: string,
      reason: string,
    ): Promise<{
      ok: boolean;
      signatureBase64?: string;
      attestationType: "biometric" | "pin";
      error?: string;
    }>;
    forgetKey(): Promise<void>;
  };
  readonly camera: {
    isAvailable(): Promise<boolean>;
    borrowFrame(req: MobileCameraRequest): Promise<MobileCameraResult>;
  };
  readonly voice: {
    isAvailable(): Promise<boolean>;
    startPushToTalk(opts?: { sampleRateHz?: 16000 }): Promise<void>;
    stopPushToTalk(): Promise<MobileVoiceCapture | null>;
    cancelPushToTalk(): Promise<void>;
  };
  readonly outbox: {
    enqueue(item: {
      text: string;
      kind?: "say" | "command" | "note";
      commandPayload?: Record<string, unknown>;
    }): Promise<MobileOutboxEntry>;
    list(): Promise<MobileOutboxEntry[]>;
    takeAll(): Promise<MobileOutboxEntry[]>;
    flush(target: { baseUrl: string; bearerToken: string }): Promise<{
      sent: number;
      remaining: number;
    }>;
  };
  readonly notifications: {
    isPollingEnabled(): Promise<boolean>;
    setPollingEnabled(enabled: boolean, alertToken?: string): Promise<void>;
    presentAlert(alert: {
      id: string;
      title: string;
      body: string;
      approvalId?: string;
    }): Promise<void>;
  };
  readonly lifecycle: {
    state(): Promise<MobileServiceState>;
    scheduleBackgroundPolling(intervalMinutes?: number): Promise<{
      scheduled: boolean;
      mechanism: "job_scheduler" | "bg_app_refresh" | "none";
    }>;
    cancelBackgroundPolling(): Promise<void>;
  };
}
