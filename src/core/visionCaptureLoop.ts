import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type {
  DeltaVisionEngine,
  DeltaVisionFrameInput,
  DeltaVisionTickResult,
} from "./deltaVisionEngine.ts";
import { isBankPage } from "./bankingSites.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import type { PlatformAdapter } from "./platform/adapter.ts";
import {
  CANONICAL_SENSITIVE_WINDOW_TITLE_RE,
  detectSensitiveModalWindow,
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import { isPrivate } from "./watch.ts";

/**
 * Production Continuous Vision Capture Loop (`src/core/visionCaptureLoop.ts`).
 *
 * Bridges Astra's live screen capture stack (`PlatformAdapter.screenCapture` +
 * `NativeSubstrate` / `windowManager` active-window probe, or an injectable test adapter)
 * into `DeltaVisionEngine.ingestFrame(...)` with:
 * - **Strict `CLM-60` Default OFF:** Never allocates a timer or captures a pixel on cold boot.
 * - **Hard `<= 1.0 Hz` Ambient Cadence:** Interval clamped to `>= 1,000 ms`, `unref()`-safe,
 *   single in-flight guard (zero overlapping captures or stacked VLM calls).
 * - **Zero-Capture Privacy Pre-Gate:** Evaluates vault lock, Hands-Off, Game Mode (`0` captures),
 *   `privacyDefaults.ts` (banking/incognito/password-manager/private/sensitive titles), and
 *   `ExclusionPolicy` BEFORE requesting a single pixel from the OS.
 * - **Monotonic Lifecycle Epoch + `AbortController`:** Every stop, pause, vault lock, Game Mode
 *   entry, stop-and-restart, or `dispose()` atomically increments `generationEpoch`, aborts any
 *   in-flight capture/VLM signal, clears the interval timer (`0` leaked timers), and discards
 *   late-returning frames before they reach `DeltaVisionEngine`.
 */

export const DEFAULT_VISION_CAPTURE_INTERVAL_MS = 1_000;
export const MIN_VISION_CAPTURE_INTERVAL_MS = 1_000;

export interface VisionCaptureWindowContext {
  readonly app?: string;
  readonly title?: string;
  readonly url?: string;
  readonly path?: string;
  /** True when the native substrate already redacted a sensitive window title (fail-closed -> skip). */
  readonly titleRedacted?: boolean;
}

export interface VisionCapturedFrame {
  readonly imagePng: Buffer;
  readonly lumaGrid64x36?: Uint8Array;
  readonly rawLuma?: { readonly data: Uint8Array; readonly width: number; readonly height: number };
  readonly timestampMs?: number;
  readonly label?: string;
  readonly app?: string;
  readonly windowTitle?: string;
  readonly ocrText?: string;
}

export interface VisionCaptureProvider {
  /** Probes foreground window identity BEFORE capturing pixels (enables zero-capture privacy pre-gating). */
  readActiveWindow?(signal?: AbortSignal): Promise<VisionCaptureWindowContext | null>;
  /** Captures one PNG frame (invoked ONLY after lock, Hands-Off, Game Mode, and privacy pre-gates pass). */
  captureFrame(context: {
    readonly window: VisionCaptureWindowContext | null;
    readonly signal: AbortSignal;
  }): Promise<VisionCapturedFrame | null>;
}

export type VisionCapturePrivacyBlockReason =
  | "private_app"
  | "private_title"
  | "banking_title"
  | "banking_url"
  | "sensitive_title"
  | "sensitive_modal"
  | "excluded_policy";

export type VisionCapturePrivacyVerdict =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: VisionCapturePrivacyBlockReason };

export type VisionCaptureSkipReason =
  | "not_running"
  | "disposed"
  | "overlap_in_flight"
  | "vault_locked"
  | "hands_off"
  | "game_mode_active"
  | "engine_not_accepting"
  | "no_frame"
  | "lifecycle_epoch_discarded"
  | "capture_error"
  | VisionCapturePrivacyBlockReason;

export interface VisionCaptureTickOutcome {
  readonly captured: boolean;
  readonly ingested: boolean;
  readonly skippedReason?: VisionCaptureSkipReason;
  readonly tickResult: DeltaVisionTickResult | null;
}

export interface VisionCaptureLoopStats {
  readonly running: boolean;
  readonly hasActiveTimer: boolean;
  readonly inFlight: boolean;
  readonly intervalMs: number;
  readonly generationEpoch: number;
  readonly ticksAttempted: number;
  readonly capturesPerformed: number;
  readonly framesIngested: number;
  readonly suppressedByPrivacy: number;
  readonly suppressedByGameMode: number;
  readonly suppressedByLock: number;
  readonly suppressedByHandsOff: number;
  readonly suppressedByOverlap: number;
  readonly discardedByLifecycleEpoch: number;
  readonly captureErrors: number;
}

export interface VisionCaptureLoopOptions {
  readonly engine: DeltaVisionEngine;
  readonly provider: VisionCaptureProvider;
  readonly isLocked: () => boolean;
  readonly isHandsOff: () => boolean;
  readonly isGameModeActive: () => boolean;
  readonly getExclusionPolicy?: () => ExclusionPolicy | undefined;
  readonly readActiveWindow?: (signal?: AbortSignal) => Promise<VisionCaptureWindowContext | null>;
  /** Ambient capture interval in ms (clamped `>= 1,000 ms` to guarantee `<= 1.0 Hz` ambient cadence). */
  readonly intervalMs?: number;
  readonly nowMs?: () => number;
  readonly onError?: (error: unknown) => void;
}

export interface PlatformVisionCaptureProviderDeps {
  readonly getPlatformAdapter: () => PlatformAdapter | null;
  readonly getScratchDir: () => string | null;
  readonly activeWindowProbe?: () => Promise<VisionCaptureWindowContext | null>;
}

/**
 * Evaluates canonical `privacyDefaults.ts`, `watch.ts` (`isPrivate`), and `ExclusionPolicy`
 * rules BEFORE capturing a single pixel.
 */
export function evaluateVisionCapturePrivacyGate(
  window: VisionCaptureWindowContext | null | undefined,
  exclusionPolicy?: ExclusionPolicy | null,
): VisionCapturePrivacyVerdict {
  if (!window) return { allowed: true };
  if (window.titleRedacted === true) {
    return { allowed: false, reason: "private_title" };
  }

  const app = (window.app ?? "").trim();
  const title = (window.title ?? "").trim();
  const url = (window.url ?? "").trim();
  const path = (window.path ?? "").trim();

  if (app && isPrivateAppName(app)) {
    return { allowed: false, reason: "private_app" };
  }
  if (title && isPrivateWindowTitle(title)) {
    return { allowed: false, reason: "private_title" };
  }
  if (title && isBankingWindowTitle(title)) {
    return { allowed: false, reason: "banking_title" };
  }
  if (title && CANONICAL_SENSITIVE_WINDOW_TITLE_RE.test(title)) {
    return { allowed: false, reason: "sensitive_title" };
  }
  if (url && isBankPage(url)) {
    return { allowed: false, reason: "banking_url" };
  }
  if (detectSensitiveModalWindow({ app, title }).detected) {
    return { allowed: false, reason: "sensitive_modal" };
  }
  if ((app || title) && isPrivate({ app, title }, [])) {
    return { allowed: false, reason: "private_title" };
  }
  if (
    exclusionPolicy &&
    (app || title || url || path) &&
    exclusionPolicy.isExcluded({
      ...(app ? { app } : {}),
      ...(title ? { title } : {}),
      ...(url ? { url } : {}),
      ...(path ? { path } : {}),
    })
  ) {
    return { allowed: false, reason: "excluded_policy" };
  }

  return { allowed: true };
}

/**
 * Production screen capture adapter bridging Astra's `PlatformAdapter` (`NativeSubstrate`
 * foreground probe + `windowManager.layout` + `screenCapture.captureScreen`) with ephemeral
 * scratch-directory PNG storage that is always unlinked in `finally` (never writes to `dataDir`).
 */
export function createPlatformVisionCaptureProvider(
  deps: PlatformVisionCaptureProviderDeps,
): VisionCaptureProvider {
  const readActiveWindow = async (signal?: AbortSignal): Promise<VisionCaptureWindowContext | null> => {
    if (signal?.aborted) return null;
    if (deps.activeWindowProbe) {
      return deps.activeWindowProbe();
    }
    const adapter = deps.getPlatformAdapter();
    if (!adapter) return null;

    if (adapter.nativeSubstrate?.queryCursorAndWindow) {
      const nativeRes = await adapter.nativeSubstrate.queryCursorAndWindow().catch(() => null);
      if (signal?.aborted) return null;
      if (nativeRes) {
        if (nativeRes.titleRedacted) {
          return {
            ...(nativeRes.window?.app ? { app: nativeRes.window.app } : {}),
            ...(nativeRes.window?.title ? { title: nativeRes.window.title } : {}),
            titleRedacted: true,
          };
        }
        if (nativeRes.window) {
          return {
            app: nativeRes.window.app,
            title: nativeRes.window.title,
          };
        }
      }
    }

    const layout = await adapter.windowManager.layout().catch(() => null);
    if (signal?.aborted || !layout) return null;
    const active = layout.windows.find((w) => w.active && !w.minimized);
    return active ? { app: active.app, title: active.title } : null;
  };

  const captureFrame = async ({
    window,
    signal,
  }: {
    readonly window: VisionCaptureWindowContext | null;
    readonly signal: AbortSignal;
  }): Promise<VisionCapturedFrame | null> => {
    if (signal.aborted) return null;
    const adapter = deps.getPlatformAdapter();
    const scratchDir = deps.getScratchDir();
    // Never fall back to `dataDir` if transient scratch storage is unavailable.
    if (!adapter || !scratchDir) return null;

    await mkdir(scratchDir, { recursive: true, mode: 0o700 });
    if (signal.aborted) return null;

    const outPath = join(scratchDir, `delta-vision-${randomBytes(8).toString("hex")}.png`);
    try {
      await adapter.screenCapture.captureScreen(outPath);
      if (signal.aborted) return null;
      const imagePng = await readFile(outPath);
      if (signal.aborted || imagePng.length === 0) return null;
      return {
        imagePng,
        timestampMs: Date.now(),
        ...(window?.app ? { app: window.app } : {}),
        ...(window?.title ? { windowTitle: window.title } : {}),
      };
    } finally {
      await rm(outPath, { force: true }).catch(() => undefined);
    }
  };

  return {
    readActiveWindow,
    captureFrame,
  };
}

/**
 * Production interval-driven capture loop for `DeltaVisionEngine`.
 * Strictly default OFF on construction (`0` cold-boot timers, `0` cold-boot captures).
 */
export class VisionCaptureLoop {
  private readonly engine: DeltaVisionEngine;
  private readonly provider: VisionCaptureProvider;
  private readonly isLocked: () => boolean;
  private readonly isHandsOff: () => boolean;
  private readonly isGameModeActive: () => boolean;
  private readonly getExclusionPolicy?: () => ExclusionPolicy | undefined;
  private readonly readActiveWindowOverride?: (
    signal?: AbortSignal,
  ) => Promise<VisionCaptureWindowContext | null>;
  private readonly intervalMs: number;
  private readonly nowMs: () => number;
  private readonly onError?: (error: unknown) => void;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private disposed = false;
  private nextCaptureToken = 0;
  private activeCaptureToken: number | null = null;
  private activeCaptureEpoch: number | null = null;
  private generationEpoch = 0;
  private activeAbortController = new AbortController();

  private ticksAttempted = 0;
  private capturesPerformed = 0;
  private framesIngested = 0;
  private suppressedByPrivacy = 0;
  private suppressedByGameMode = 0;
  private suppressedByLock = 0;
  private suppressedByHandsOff = 0;
  private suppressedByOverlap = 0;
  private discardedByLifecycleEpoch = 0;
  private captureErrors = 0;

  constructor(options: VisionCaptureLoopOptions) {
    this.engine = options.engine;
    this.provider = options.provider;
    this.isLocked = options.isLocked;
    this.isHandsOff = options.isHandsOff;
    this.isGameModeActive = options.isGameModeActive;
    this.getExclusionPolicy = options.getExclusionPolicy;
    this.readActiveWindowOverride = options.readActiveWindow;
    // Enforce hard <= 1.0 Hz ambient cadence ceiling.
    this.intervalMs = Math.max(
      MIN_VISION_CAPTURE_INTERVAL_MS,
      Math.round(options.intervalMs ?? DEFAULT_VISION_CAPTURE_INTERVAL_MS),
    );
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onError = options.onError;
  }

  private bumpEpoch(reason: string): number {
    this.generationEpoch += 1;
    // Release any abandoned in-flight capture token from the superseded epoch so a slow/hanging
    // old capture can neither deadlock the restarted epoch nor clobber a new capture's overlap lock.
    this.activeCaptureToken = null;
    this.activeCaptureEpoch = null;
    const prev = this.activeAbortController;
    this.activeAbortController = new AbortController();
    if (!prev.signal.aborted) {
      prev.abort(new Error(`VisionCaptureLoop transition: ${reason}`));
    }
    return this.generationEpoch;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private isPermittedToRun(): boolean {
    return (
      !this.disposed &&
      !this.isLocked() &&
      !this.isHandsOff() &&
      !this.isGameModeActive() &&
      this.engine.isAcceptingAmbientObservations()
    );
  }

  /** Starts the `unref()`-safe `<= 1 Hz` ambient capture interval (no-op & 0 timers when gated). */
  start(): boolean {
    if (!this.isPermittedToRun()) {
      this.clearTimer();
      this.running = false;
      return false;
    }
    if (this.running && this.timer !== null) {
      return true;
    }
    this.bumpEpoch("start");
    this.running = true;
    this.timer = setInterval(() => {
      void this.captureOnce();
    }, this.intervalMs);
    this.timer.unref?.();
    return true;
  }

  /** Atomically stops the capture timer, increments `generationEpoch`, and aborts any in-flight capture. */
  stop(reason = "stopped"): void {
    this.running = false;
    this.clearTimer();
    this.bumpEpoch(reason);
  }

  /** Permanently tears down the capture loop on `daemon.stop()` (`0` leaked timers). */
  dispose(): void {
    this.disposed = true;
    this.stop("disposed");
  }

  isRunning(): boolean {
    return this.running && this.timer !== null;
  }

  hasActiveTimer(): boolean {
    return this.timer !== null;
  }

  getGenerationEpoch(): number {
    return this.generationEpoch;
  }

  stats(): VisionCaptureLoopStats {
    return {
      running: this.isRunning(),
      hasActiveTimer: this.timer !== null,
      inFlight: this.activeCaptureToken !== null && this.activeCaptureEpoch === this.generationEpoch,
      intervalMs: this.intervalMs,
      generationEpoch: this.generationEpoch,
      ticksAttempted: this.ticksAttempted,
      capturesPerformed: this.capturesPerformed,
      framesIngested: this.framesIngested,
      suppressedByPrivacy: this.suppressedByPrivacy,
      suppressedByGameMode: this.suppressedByGameMode,
      suppressedByLock: this.suppressedByLock,
      suppressedByHandsOff: this.suppressedByHandsOff,
      suppressedByOverlap: this.suppressedByOverlap,
      discardedByLifecycleEpoch: this.discardedByLifecycleEpoch,
      captureErrors: this.captureErrors,
    };
  }

  /**
   * Executes one privacy-pre-gated capture-and-ingest cycle with single in-flight overlap protection
   * and monotonic `generationEpoch` fencing across every `await`.
   */
  async captureOnce(): Promise<VisionCaptureTickOutcome> {
    this.ticksAttempted += 1;

    if (this.disposed) {
      return { captured: false, ingested: false, skippedReason: "disposed", tickResult: null };
    }
    if (this.activeCaptureToken !== null && this.activeCaptureEpoch === this.generationEpoch) {
      this.suppressedByOverlap += 1;
      return {
        captured: false,
        ingested: false,
        skippedReason: "overlap_in_flight",
        tickResult: null,
      };
    }

    // Strict pre-capture gate BEFORE touching pixels or invoking OS capture providers!
    if (this.isLocked()) {
      this.suppressedByLock += 1;
      return { captured: false, ingested: false, skippedReason: "vault_locked", tickResult: null };
    }
    if (this.isHandsOff()) {
      this.suppressedByHandsOff += 1;
      return { captured: false, ingested: false, skippedReason: "hands_off", tickResult: null };
    }
    if (this.isGameModeActive()) {
      this.suppressedByGameMode += 1;
      return {
        captured: false,
        ingested: false,
        skippedReason: "game_mode_active",
        tickResult: null,
      };
    }
    if (!this.engine.isAcceptingAmbientObservations()) {
      return {
        captured: false,
        ingested: false,
        skippedReason: "engine_not_accepting",
        tickResult: null,
      };
    }

    const capturedLoopEpoch = this.generationEpoch;
    const capturedEngineEpoch = this.engine.getGenerationEpoch();
    const signal = this.activeAbortController.signal;

    const isStale = (): boolean =>
      this.disposed ||
      capturedLoopEpoch !== this.generationEpoch ||
      capturedEngineEpoch !== this.engine.getGenerationEpoch() ||
      signal.aborted ||
      this.isLocked() ||
      this.isHandsOff() ||
      this.isGameModeActive() ||
      !this.engine.isAcceptingAmbientObservations();

    const myToken = ++this.nextCaptureToken;
    this.activeCaptureToken = myToken;
    this.activeCaptureEpoch = capturedLoopEpoch;
    try {
      const readWin = this.readActiveWindowOverride ?? this.provider.readActiveWindow;
      const activeWin = readWin ? await readWin(signal) : null;
      if (isStale()) {
        this.discardedByLifecycleEpoch += 1;
        return {
          captured: false,
          ingested: false,
          skippedReason: "lifecycle_epoch_discarded",
          tickResult: null,
        };
      }

      const preVerdict = evaluateVisionCapturePrivacyGate(
        activeWin,
        this.getExclusionPolicy?.() ?? null,
      );
      if (!preVerdict.allowed) {
        this.suppressedByPrivacy += 1;
        return {
          captured: false,
          ingested: false,
          skippedReason: preVerdict.reason,
          tickResult: null,
        };
      }

      // Re-verify lock / Hands-Off / Game Mode atomically right before capture!
      if (isStale()) {
        this.discardedByLifecycleEpoch += 1;
        return {
          captured: false,
          ingested: false,
          skippedReason: "lifecycle_epoch_discarded",
          tickResult: null,
        };
      }

      this.capturesPerformed += 1;
      const frame = await this.provider.captureFrame({ window: activeWin, signal });
      if (isStale()) {
        this.discardedByLifecycleEpoch += 1;
        return {
          captured: true,
          ingested: false,
          skippedReason: "lifecycle_epoch_discarded",
          tickResult: null,
        };
      }
      if (!frame) {
        return { captured: true, ingested: false, skippedReason: "no_frame", tickResult: null };
      }

      // Post-capture TOCTOU active-window re-verification + captured frame metadata privacy check:
      // if the user switched into a banking, incognito, password-manager, or excluded window while
      // the OS screenshot was in flight, discard the frame BEFORE it ever reaches DeltaVisionEngine!
      const postWin = readWin ? await readWin(signal) : null;
      if (isStale()) {
        this.discardedByLifecycleEpoch += 1;
        return {
          captured: true,
          ingested: false,
          skippedReason: "lifecycle_epoch_discarded",
          tickResult: null,
        };
      }
      if (postWin) {
        const postLiveVerdict = evaluateVisionCapturePrivacyGate(
          postWin,
          this.getExclusionPolicy?.() ?? null,
        );
        if (!postLiveVerdict.allowed) {
          this.suppressedByPrivacy += 1;
          return {
            captured: true,
            ingested: false,
            skippedReason: postLiveVerdict.reason,
            tickResult: null,
          };
        }
      }

      const postVerdict = evaluateVisionCapturePrivacyGate(
        {
          app: frame.app ?? postWin?.app ?? activeWin?.app,
          title: frame.windowTitle ?? postWin?.title ?? activeWin?.title,
          url: postWin?.url ?? activeWin?.url,
          path: postWin?.path ?? activeWin?.path,
          titleRedacted: postWin?.titleRedacted ?? activeWin?.titleRedacted,
        },
        this.getExclusionPolicy?.() ?? null,
      );
      if (!postVerdict.allowed) {
        this.suppressedByPrivacy += 1;
        return {
          captured: true,
          ingested: false,
          skippedReason: postVerdict.reason,
          tickResult: null,
        };
      }

      const frameInput: DeltaVisionFrameInput = {
        imagePng: frame.imagePng,
        ...(frame.lumaGrid64x36 ? { lumaGrid64x36: frame.lumaGrid64x36 } : {}),
        ...(frame.rawLuma ? { rawLuma: frame.rawLuma } : {}),
        timestampMs: frame.timestampMs ?? this.nowMs(),
        ...(frame.label ? { label: frame.label } : {}),
        ...(frame.app ?? activeWin?.app ? { app: frame.app ?? activeWin?.app } : {}),
        ...(frame.windowTitle ?? activeWin?.title
          ? { windowTitle: frame.windowTitle ?? activeWin?.title }
          : {}),
        ...(frame.ocrText ? { ocrText: frame.ocrText } : {}),
        signal,
      };

      const tickResult = await this.engine.ingestFrame(frameInput);
      if (tickResult.skippedReason === "lifecycle_epoch_discarded") {
        this.discardedByLifecycleEpoch += 1;
        return {
          captured: true,
          ingested: false,
          skippedReason: "lifecycle_epoch_discarded",
          tickResult,
        };
      }

      this.framesIngested += 1;
      return {
        captured: true,
        ingested: true,
        tickResult,
      };
    } catch (err) {
      if (isStale()) {
        this.discardedByLifecycleEpoch += 1;
        return {
          captured: false,
          ingested: false,
          skippedReason: "lifecycle_epoch_discarded",
          tickResult: null,
        };
      }
      this.captureErrors += 1;
      this.onError?.(err);
      return {
        captured: false,
        ingested: false,
        skippedReason: "capture_error",
        tickResult: null,
      };
    } finally {
      if (this.activeCaptureToken === myToken) {
        this.activeCaptureToken = null;
        this.activeCaptureEpoch = null;
      }
    }
  }
}
