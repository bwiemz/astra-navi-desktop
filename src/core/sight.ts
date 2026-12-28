import { randomUUID } from "node:crypto";
import { classifyProtectedGame, type AntiCheatBoundaryGuard } from "./antiCheatGuard.ts";
import { ExclusionPolicy } from "./exclusionPolicy.ts";
import type { WindowDetail } from "./desktop.ts";
import {
  helperModelOnDisk,
  isHelperModelNotDownloaded,
  NEVER_DOWNLOAD,
  type HelperModelKey,
  type MayDownloadHelper,
} from "./helperModels.ts";
import {
  FastOcr,
  type OcrBox,
  type OcrEngine,
} from "./ocr.ts";
import {
  DEFAULT_TILED_CHANGE_THRESHOLD,
  DEFAULT_TILED_MIN_ADJACENT_TILES,
  DEFAULT_TILED_TILE_HEIGHT,
  DEFAULT_TILED_TILE_WIDTH,
  VideoBufferWatch,
  type PixelRect,
  type VideoFrameInput,
  type VideoPushResult,
  type VisualRect,
} from "./multimodal.ts";
import type { PlatformAdapter } from "./platform/adapter.ts";
import {
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import type { ResourceGovernor } from "./resourceGovernor.ts";
import {
  DEFAULT_SAFE_WINDOW_ALLOWLIST,
  isWindowAllowlisted,
  sanitizeVisualText,
  type VisualCaptureSource,
  type VisualCaptureTarget,
} from "./riskRules.ts";
import type { VisionDescriber } from "./visionSidecar.ts";
import type { HybridVisualGrounder } from "./visualGrounder.ts";
import {
  COWORK_CAPTURE_HEIGHT as COWORK_CAPTURE_HEIGHT_CONST,
  COWORK_CAPTURE_WIDTH as COWORK_CAPTURE_WIDTH_CONST,
  DEFAULT_COWORK_INTERVAL_MS as DEFAULT_COWORK_INTERVAL_MS_CONST,
  DEFAULT_OWN_APPS,
  ESTIMATED_FLORENCE2_RAM_BYTES,
  MAX_COWORK_RING_FRAMES,
  MAX_TELEMETRY_LATENCY_SAMPLES,
  MAX_TEXT_CHARS,
  MIN_COWORK_INTERVAL_MS as MIN_COWORK_INTERVAL_MS_CONST,
  ONNX_POOL_FLORENCE2_ID,
} from "./sight/constants.ts";
import {
  evaluateCoworkFrameInternal,
  runCoworkSampleOnce,
} from "./sight/coworkEval.ts";
import {
  convertFrameToCoWorkingLuma as convertFrameToCoWorkingLumaImpl,
  findPhrase,
  maskBlackRectsOnPng,
  run,
  scaleHiDpiWindowCrop,
  tidyRecognisedText,
} from "./sight/imageOps.ts";
import {
  captureSightCoWorkingLumaFrame,
  captureSightWindowRegion,
  createSightProductionCoWorkingFrameSampler,
  recognizeSightCroppedImageBuffer,
} from "./sight/sightCapture.ts";
import {
  loadVisionPipeline,
  sightFindOnScreen,
  sightGroundTargetInWindow,
  sightLookAtScreen,
  sightLookAtWindowWithSom,
  sightRead,
  sightReadFrontWindow,
  sightReadImageBuffer,
} from "./sight/sightVision.ts";
import type {
  CaptureProviderIdentityFields,
  CaptureProviderMetadataValidationResult,
  Control,
  CoWorkingAccessibilityReadContext,
  CoWorkingAccessibilityReadResult,
  CoWorkingCaptureExecutionContext,
  CoWorkingControllerOptions,
  CoWorkingCroppedOcrContext,
  CoWorkingCroppedOcrResult,
  CoWorkingEvalHost,
  CoWorkingExternalEvent,
  CoWorkingObservation,
  CoWorkingObservationKind,
  CoWorkingPermittedScope,
  CoWorkingSampleFrameResult,
  CoWorkingSampleOutcome,
  CoWorkingSessionStartOptions,
  CoWorkingSessionStatus,
  CoWorkingSuppressionReason,
  CoWorkingTelemetrySnapshot,
  CoWorkingWindowCaptureTarget,
  CoWorkingWindowMeta,
  Described,
  CloseUp,
  ReadPictureOptions,
  Seen,
  SightCaptureHost,
  SightOptions,
  SightVisionHost,
  SomSeen,
  TextSpot,
  Vision,
  VisualTaintEvent,
  VisualTaintState,
  WindowRegionCaptureRequest,
  WindowRegionCaptureResult,
  WindowScopedCaptureCommand,
  WindowScopedCapturePayload,
  WindowVisualGroundResult,
} from "./sight/types.ts";
import {
  appMatchesName,
  buildWindowScopedCaptureCommands as buildWindowScopedCaptureCommandsImpl,
  collectProviderAppFields,
  collectProviderTitleFields,
  computeLatencyPercentile as computeLatencyPercentileImpl,
  normalizePositivePixelRect,
  validateCaptureProviderMetadata as validateCaptureProviderMetadataImpl,
} from "./sight/windowCapture.ts";
import { listOfWords, takeOut, textsIn, type WordsKept } from "./wordsKept.ts";

export {
  DEFAULT_SAFE_WINDOW_ALLOWLIST,
  isWindowAllowlisted,
  sanitizeVisualText,
  ONNX_POOL_FLORENCE2_ID,
  ESTIMATED_FLORENCE2_RAM_BYTES,
  MAX_COWORK_RING_FRAMES,
  tidyRecognisedText,
  findPhrase,
  scaleHiDpiWindowCrop,
  maskBlackRectsOnPng,
  type VisualCaptureSource,
  type VisualCaptureTarget,
  type TextSpot,
};

export type {
  Seen,
  SomSeen,
  VisualTaintEvent,
  VisualTaintState,
  SightOptions,
  WindowVisualGroundResult,
  CoWorkingWindowMeta,
  CoWorkingWindowCaptureTarget,
  CoWorkingCaptureExecutionContext,
  WindowRegionCaptureRequest,
  WindowRegionCaptureResult,
  WindowScopedCapturePayload,
  WindowScopedCaptureCommand,
  CoWorkingPermittedScope,
  CoWorkingAccessibilityReadContext,
  CoWorkingAccessibilityReadResult,
  CoWorkingCroppedOcrContext,
  CoWorkingCroppedOcrResult,
  CoWorkingExternalEvent,
  CoWorkingSuppressionReason,
  CoWorkingSampleFrameResult,
  CoWorkingObservationKind,
  CoWorkingObservation,
  CoWorkingTelemetrySnapshot,
  CoWorkingSessionStatus,
  CoWorkingSampleOutcome,
  CoWorkingControllerOptions,
  CoWorkingSessionStartOptions,
  CaptureProviderIdentityFields,
  CaptureProviderMetadataValidationResult,
};

export const DEFAULT_COWORK_INTERVAL_MS = DEFAULT_COWORK_INTERVAL_MS_CONST;
export const MIN_COWORK_INTERVAL_MS = MIN_COWORK_INTERVAL_MS_CONST;
export const COWORK_CAPTURE_WIDTH = COWORK_CAPTURE_WIDTH_CONST;
export const COWORK_CAPTURE_HEIGHT = COWORK_CAPTURE_HEIGHT_CONST;

export async function convertFrameToCoWorkingLuma(
  ...args: Parameters<typeof convertFrameToCoWorkingLumaImpl>
): ReturnType<typeof convertFrameToCoWorkingLumaImpl> {
  return convertFrameToCoWorkingLumaImpl(...args);
}

export function buildWindowScopedCaptureCommands(
  ...args: Parameters<typeof buildWindowScopedCaptureCommandsImpl>
): ReturnType<typeof buildWindowScopedCaptureCommandsImpl> {
  return buildWindowScopedCaptureCommandsImpl(...args);
}

export function validateCaptureProviderMetadata(
  ...args: Parameters<typeof validateCaptureProviderMetadataImpl>
): ReturnType<typeof validateCaptureProviderMetadataImpl> {
  return validateCaptureProviderMetadataImpl(...args);
}

export function computeLatencyPercentile(
  ...args: Parameters<typeof computeLatencyPercentileImpl>
): ReturnType<typeof computeLatencyPercentileImpl> {
  return computeLatencyPercentileImpl(...args);
}

export class CoWorkingSessionController {
  private readonly resourceGovernor?: ResourceGovernor;
  private readonly exclusionPolicySource?:
    | ExclusionPolicy
    | (() => ExclusionPolicy | null | undefined);
  private fallbackExclusionPolicy: ExclusionPolicy | null = null;
  private readonly antiCheatGuardSource?:
    | AntiCheatBoundaryGuard
    | (() => AntiCheatBoundaryGuard | null | undefined);
  private readonly isHandsOffCb?: () => boolean;
  private readonly isLockedCb?: () => boolean;
  private readonly isProtectedGameCb?: () => boolean;
  private readonly skipAppsCb?: () => readonly string[];
  private readonly getActiveWindowMetaCb?: () =>
    | Promise<CoWorkingWindowMeta | null>
    | CoWorkingWindowMeta
    | null;
  private readonly onVisualCaptureCb?: (target: VisualCaptureTarget) => { tainted: boolean };
  private readonly onObservationCb?: (observation: CoWorkingObservation) => void;
  private readonly nowMs: () => number;
  private readonly epochMs: () => number;

  private active = false;
  private sessionId: string | null = null;
  private sessionGeneration = 0;
  private startedAtMs: number | null = null;
  private lastElapsedMs = 0;
  private lastStopReason: string | null = null;
  private intervalMs = DEFAULT_COWORK_INTERVAL_MS;
  private scope: CoWorkingPermittedScope = {};
  private videoBuffer: VideoBufferWatch | null = null;
  private sampleFrameFn:
    | ((
        signal: AbortSignal,
        context?: CoWorkingCaptureExecutionContext,
      ) => Promise<CoWorkingSampleFrameResult>)
    | null = null;
  private readAccessibilityFn:
    | ((ctx: CoWorkingAccessibilityReadContext) => Promise<CoWorkingAccessibilityReadResult | null>)
    | null = null;
  private readCroppedOcrFn:
    | ((ctx: CoWorkingCroppedOcrContext) => Promise<CoWorkingCroppedOcrResult | null>)
    | null = null;
  private sessionOnObservationCb: ((observation: CoWorkingObservation) => void) | null = null;

  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private readonly activeAborts = new Set<AbortController>();

  // Live telemetry counters
  private surfaceCaptureSuspendedForGame = false;
  private framesCaptured = 0;
  private captureUnavailableReason: string | null = null;
  private framesEvaluated = 0;
  private visualChangesFlagged = 0;
  private observationsEmitted = 0;
  private reactionLatencyMsSamples: number[] = [];
  private capturesSuppressedByPrivacy = 0;
  private capturesSuppressedByGameMode = 0;
  private capturesSuppressedByScope = 0;
  private wholeScreenRequests = 0;
  private windowScopedRequests = 0;
  private discardedOutOfScopeCaptures = 0;
  private rejectedMetadataConflict = 0;
  private lateResultsDiscarded = 0;
  private excludedOverlayHits = 0;
  private periodicMotionSuppressed = 0;
  private a11yFollowUps = 0;
  private ocrFollowUps = 0;
  private externalEventsProcessed = 0;
  private governorDenials = 0;
  private lastEmittedTextNormalized = "";
  private lastEmittedControlsSig = "";

  constructor(options: CoWorkingControllerOptions = {}) {
    this.resourceGovernor = options.resourceGovernor;
    this.exclusionPolicySource = options.exclusionPolicy;
    this.antiCheatGuardSource = options.antiCheatGuard;
    this.isHandsOffCb = options.isHandsOff;
    this.isLockedCb = options.isLocked;
    this.isProtectedGameCb = options.isProtectedGameActive;
    this.skipAppsCb = options.skipApps;
    this.getActiveWindowMetaCb = options.getActiveWindowMeta;
    this.onVisualCaptureCb = options.onVisualCapture;
    this.onObservationCb = options.onObservation;
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.epochMs = options.epochMs ?? (() => Date.now());
  }

  private resolveExclusionPolicy(): ExclusionPolicy {
    const provided =
      typeof this.exclusionPolicySource === "function"
        ? this.exclusionPolicySource()
        : this.exclusionPolicySource;
    if (provided) return provided;
    this.fallbackExclusionPolicy ??= new ExclusionPolicy();
    return this.fallbackExclusionPolicy;
  }

  private resolveAntiCheatGuard(): AntiCheatBoundaryGuard | null {
    const guard =
      typeof this.antiCheatGuardSource === "function"
        ? this.antiCheatGuardSource()
        : this.antiCheatGuardSource;
    return guard ?? null;
  }

  private isHandsOff(): boolean {
    return this.isHandsOffCb?.() === true;
  }

  private isLocked(): boolean {
    return this.isLockedCb?.() === true;
  }

  private isProtectedGame(targetApp?: string, extraApps?: readonly string[]): boolean {
    if (this.isProtectedGameCb?.() === true) return true;
    const guard = this.resolveAntiCheatGuard();
    if (guard?.isVirtualHidLocked() === true) return true;
    if (targetApp && classifyProtectedGame(targetApp).protected) return true;
    if (extraApps) {
      for (const app of extraApps) {
        if (app && classifyProtectedGame(app).protected) return true;
      }
    }
    return false;
  }

  private isWindowPrivate(meta: CoWorkingWindowMeta): boolean {
    if (meta.isPrivate === true) return true;
    const appCandidates = collectProviderAppFields(meta).map((e) => e.value);
    const titleCandidates = collectProviderTitleFields(meta).map((e) => e.value);
    const skipList = this.skipAppsCb?.() ?? [];
    for (const app of appCandidates) {
      if (isPrivateAppName(app)) return true;
      if (skipList.some((skip) => appMatchesName(app, skip))) return true;
    }
    for (const title of titleCandidates) {
      if (isPrivateWindowTitle(title) || isBankingWindowTitle(title)) return true;
    }
    const policy = this.resolveExclusionPolicy();
    if (
      policy.isExcluded({
        app: meta.app,
        title: meta.title,
        ...(meta.url ? { browserAt: meta.url } : {}),
        ...(meta.path ? { path: meta.path } : {}),
      })
    ) {
      return true;
    }
    for (const app of appCandidates) {
      if (app === meta.app) continue;
      if (
        policy.isExcluded({
          app,
          title: meta.title,
          ...(meta.url ? { browserAt: meta.url } : {}),
          ...(meta.path ? { path: meta.path } : {}),
        })
      ) {
        return true;
      }
    }
    for (const title of titleCandidates) {
      if (title === meta.title) continue;
      if (
        policy.isExcluded({
          app: meta.app,
          title,
          ...(meta.url ? { browserAt: meta.url } : {}),
          ...(meta.path ? { path: meta.path } : {}),
        })
      ) {
        return true;
      }
    }
    return false;
  }

  private isOwnApp(app: string): boolean {
    const own = this.scope.ownApps && this.scope.ownApps.length > 0
      ? this.scope.ownApps
      : DEFAULT_OWN_APPS;
    return own.some((name) => appMatchesName(app, name));
  }

  private hasExplicitWindowScope(): boolean {
    return (
      (this.scope.apps !== undefined && this.scope.apps.length > 0) ||
      (this.scope.titleIncludes !== undefined && this.scope.titleIncludes.length > 0)
    );
  }

  private hasKnownWindowIdentityForScope(
    meta: CoWorkingWindowMeta | null,
  ): meta is CoWorkingWindowMeta {
    if (!meta) return false;
    if (this.scope.apps && this.scope.apps.length > 0 && !meta.app.trim()) {
      return false;
    }
    if (this.scope.titleIncludes && this.scope.titleIncludes.length > 0 && !meta.title.trim()) {
      return false;
    }
    return true;
  }

  private isWindowInPermittedScope(meta: CoWorkingWindowMeta): boolean {
    const allowedApps = this.scope.apps;
    if (allowedApps && allowedApps.length > 0) {
      if (!allowedApps.some((allowed) => appMatchesName(meta.app, allowed))) {
        return false;
      }
    }
    const titleIncludes = this.scope.titleIncludes;
    if (titleIncludes && titleIncludes.length > 0) {
      const lowerTitle = meta.title.toLowerCase();
      if (!titleIncludes.some((sub) => sub.trim() && lowerTitle.includes(sub.trim().toLowerCase()))) {
        return false;
      }
    }
    return true;
  }

  private resetTelemetry(): void {
    this.lastElapsedMs = 0;
    this.surfaceCaptureSuspendedForGame = this.isProtectedGame();
    this.framesCaptured = 0;
    this.captureUnavailableReason = null;
    this.framesEvaluated = 0;
    this.visualChangesFlagged = 0;
    this.observationsEmitted = 0;
    this.reactionLatencyMsSamples = [];
    this.capturesSuppressedByPrivacy = 0;
    this.capturesSuppressedByGameMode = 0;
    this.capturesSuppressedByScope = 0;
    this.wholeScreenRequests = 0;
    this.windowScopedRequests = 0;
    this.discardedOutOfScopeCaptures = 0;
    this.rejectedMetadataConflict = 0;
    this.lateResultsDiscarded = 0;
    this.excludedOverlayHits = 0;
    this.periodicMotionSuppressed = 0;
    this.a11yFollowUps = 0;
    this.ocrFollowUps = 0;
    this.externalEventsProcessed = 0;
    this.governorDenials = 0;
    this.lastEmittedTextNormalized = "";
    this.lastEmittedControlsSig = "";
  }

  private recordReactionLatency(latencyMs: number): void {
    const clean = Math.max(0, Number(latencyMs.toFixed(3)));
    this.reactionLatencyMsSamples.push(clean);
    if (this.reactionLatencyMsSamples.length > MAX_TELEMETRY_LATENCY_SAMPLES) {
      this.reactionLatencyMsSamples.shift();
    }
  }

  private clearRamBuffers(): void {
    this.videoBuffer?.clear();
  }

  private abortAllInFlight(): void {
    for (const ctrl of this.activeAborts) {
      ctrl.abort();
    }
    this.activeAborts.clear();
  }

  private isGenerationLive(gen: number, signal: AbortSignal): boolean {
    return (
      this.active &&
      this.videoBuffer !== null &&
      this.sessionId !== null &&
      gen === this.sessionGeneration &&
      !signal.aborted
    );
  }

  /**
   * Starts an explicit foreground co-working session with tiled visual change detection,
   * permitted scope, Astra overlay exclusion rects, and non-overlapping sampling cadence.
   */
  startSession(options: CoWorkingSessionStartOptions = {}): CoWorkingSessionStatus {
    this.stopSession("restart");

    this.sessionGeneration += 1;
    this.active = true;
    this.lastStopReason = null;
    this.sessionId = options.sessionId?.trim() || `cowork-${randomUUID()}`;
    this.startedAtMs = this.epochMs();
    const rawInterval = options.intervalMs ?? DEFAULT_COWORK_INTERVAL_MS;
    this.intervalMs = Number.isFinite(rawInterval)
      ? Math.max(MIN_COWORK_INTERVAL_MS, Math.trunc(rawInterval))
      : DEFAULT_COWORK_INTERVAL_MS;

    const scope: CoWorkingPermittedScope = {
      ...(options.scope?.apps ? { apps: [...options.scope.apps] } : {}),
      ...(options.scope?.titleIncludes ? { titleIncludes: [...options.scope.titleIncludes] } : {}),
      ...(options.scope?.permittedRegion
        ? { permittedRegion: { ...options.scope.permittedRegion } }
        : {}),
      ...(options.scope?.excludeRects
        ? { excludeRects: options.scope.excludeRects.map((r) => ({ ...r })) }
        : {}),
      ...(options.scope?.ownApps ? { ownApps: [...options.scope.ownApps] } : {}),
    };
    this.scope = scope;
    this.sampleFrameFn = options.sampleFrame ?? null;
    this.readAccessibilityFn = options.readAccessibility ?? null;
    this.readCroppedOcrFn = options.readCroppedOcr ?? null;
    this.sessionOnObservationCb = options.onObservation ?? null;

    const requestedMaxFrames =
      options.maxFrames !== undefined && Number.isFinite(options.maxFrames)
        ? Math.trunc(options.maxFrames)
        : 6;
    const boundedMaxFrames = Math.min(MAX_COWORK_RING_FRAMES, Math.max(2, requestedMaxFrames));

    this.videoBuffer = new VideoBufferWatch({
      maxFrames: boundedMaxFrames,
      mode: "tiled",
      clearOnPrivate: true,
      tiled: {
        tileWidth: options.tiled?.tileWidth ?? DEFAULT_TILED_TILE_WIDTH,
        tileHeight: options.tiled?.tileHeight ?? DEFAULT_TILED_TILE_HEIGHT,
        ...(options.tiled?.tileCols !== undefined ? { tileCols: options.tiled.tileCols } : {}),
        ...(options.tiled?.tileRows !== undefined ? { tileRows: options.tiled.tileRows } : {}),
        tileChangeThreshold:
          options.tiled?.tileChangeThreshold ?? DEFAULT_TILED_CHANGE_THRESHOLD,
        minAdjacentTiles: options.tiled?.minAdjacentTiles ?? DEFAULT_TILED_MIN_ADJACENT_TILES,
        connectivity: options.tiled?.connectivity ?? 4,
        ...(scope.excludeRects ? { excludeRects: scope.excludeRects } : {}),
        ...(scope.permittedRegion ? { permittedRegion: scope.permittedRegion } : {}),
      },
    });

    this.resetTelemetry();
    this.resourceGovernor?.admitCoWorkingTiledDetectorSentinel();

    if (this.sampleFrameFn) {
      this.timer = setInterval(() => {
        if (this.inFlight || !this.active) return;
        void this.sampleOnce();
      }, this.intervalMs);
      this.timer.unref();
    }

    return this.getStatus();
  }

  /**
   * Stops the active foreground co-working session immediately, aborts any in-flight follow-up,
   * zeroes and discards all RAM frame buffers, and returns the final telemetry snapshot.
   */
  stopSession(reason = "stopped"): CoWorkingTelemetrySnapshot {
    this.lastStopReason = reason;
    if (this.startedAtMs !== null) {
      this.lastElapsedMs = Math.max(0, this.epochMs() - this.startedAtMs);
    }
    this.sessionGeneration += 1;
    this.active = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.abortAllInFlight();
    this.inFlight = false;
    this.clearRamBuffers();
    this.sampleFrameFn = null;
    this.readAccessibilityFn = null;
    this.readCroppedOcrFn = null;
    this.sessionOnObservationCb = null;
    this.lastEmittedTextNormalized = "";
    this.lastEmittedControlsSig = "";
    const snap = this.getTelemetry();
    this.videoBuffer = null;
    this.sessionId = null;
    this.startedAtMs = null;
    return snap;
  }

  /** Dynamically updates Astra overlay / avatar exclusion rects on the live tiled detector. */
  setExcludeRects(excludeRects: readonly VisualRect[]): void {
    const copied = excludeRects.map((r) => ({ ...r }));
    this.scope = { ...this.scope, excludeRects: copied };
    this.videoBuffer?.setExcludeRects(copied);
  }

  /** Dynamically updates the permitted region of interest on the live tiled detector. */
  setPermittedRegion(permittedRegion: VisualRect | undefined): void {
    this.scope = {
      ...this.scope,
      ...(permittedRegion ? { permittedRegion: { ...permittedRegion } } : {}),
    };
    if (!permittedRegion) {
      delete this.scope.permittedRegion;
    }
    this.videoBuffer?.setPermittedRegion(permittedRegion ? { ...permittedRegion } : undefined);
  }

  /**
   * Immediately purges & zeroes RAM frame buffers and aborts any in-flight follow-up when
   * Hands-Off, vault lock, private window, or Game Mode activates asynchronously.
   */
  notifySafetyStateChanged(): void {
    if (this.isHandsOff() || this.isLocked() || this.isProtectedGame()) {
      this.clearRamBuffers();
      this.abortAllInFlight();
      if (this.isProtectedGame()) {
        this.surfaceCaptureSuspendedForGame = true;
      }
    } else {
      this.surfaceCaptureSuspendedForGame = false;
    }
  }

  getStatus(): CoWorkingSessionStatus {
    return {
      active: this.active,
      sessionId: this.sessionId,
      startedAtMs: this.startedAtMs,
      intervalMs: this.intervalMs,
      frameSamplerConfigured: this.sampleFrameFn !== null,
      timerRunning: this.active && this.timer !== null,
      framesCaptured: this.framesCaptured,
      captureUnavailableReason: this.captureUnavailableReason,
      scope: {
        ...(this.scope.apps ? { apps: [...this.scope.apps] } : {}),
        ...(this.scope.titleIncludes ? { titleIncludes: [...this.scope.titleIncludes] } : {}),
        ...(this.scope.permittedRegion
          ? { permittedRegion: { ...this.scope.permittedRegion } }
          : {}),
        ...(this.scope.excludeRects
          ? { excludeRects: this.scope.excludeRects.map((r) => ({ ...r })) }
          : {}),
        ...(this.scope.ownApps ? { ownApps: [...this.scope.ownApps] } : {}),
      },
      surfaceCaptureSuspendedForGame: this.surfaceCaptureSuspendedForGame || this.isProtectedGame(),
      bufferedFrames: this.videoBuffer?.size ?? 0,
      ...(this.lastStopReason && !this.active ? { lastStopReason: this.lastStopReason } : {}),
    };
  }

  getTelemetry(): CoWorkingTelemetrySnapshot {
    const elapsedMs =
      this.active && this.startedAtMs !== null
        ? Math.max(0, this.epochMs() - this.startedAtMs)
        : this.lastElapsedMs;
    return {
      sessionActive: this.active,
      sessionId: this.sessionId,
      startedAtMs: this.startedAtMs,
      elapsedMs,
      intervalMs: this.intervalMs,
      frameSamplerConfigured: this.sampleFrameFn !== null,
      timerRunning: this.active && this.timer !== null,
      framesCaptured: this.framesCaptured,
      captureUnavailableReason: this.captureUnavailableReason,
      surfaceCaptureSuspendedForGame: this.surfaceCaptureSuspendedForGame || this.isProtectedGame(),
      framesEvaluated: this.framesEvaluated,
      visualChangesFlagged: this.visualChangesFlagged,
      observationsEmitted: this.observationsEmitted,
      reactionLatencyMs: [...this.reactionLatencyMsSamples],
      medianReactionLatencyMs: computeLatencyPercentile(this.reactionLatencyMsSamples, 50),
      p95ReactionLatencyMs: computeLatencyPercentile(this.reactionLatencyMsSamples, 95),
      capturesSuppressedByPrivacy: this.capturesSuppressedByPrivacy,
      capturesSuppressedByGameMode: this.capturesSuppressedByGameMode,
      capturesSuppressedByScope: this.capturesSuppressedByScope,
      wholeScreenRequests: this.wholeScreenRequests,
      windowScopedRequests: this.windowScopedRequests,
      screenshotsRequested: this.wholeScreenRequests + this.windowScopedRequests,
      discardedOutOfScopeCaptures: this.discardedOutOfScopeCaptures,
      rejectedMetadataConflict: this.rejectedMetadataConflict,
      lateResultsDiscarded: this.lateResultsDiscarded,
      excludedOverlayHits: this.excludedOverlayHits,
      periodicMotionSuppressed: this.periodicMotionSuppressed,
      a11yFollowUps: this.a11yFollowUps,
      ocrFollowUps: this.ocrFollowUps,
      vlmCallsIssued: 0,
      externalEventsProcessed: this.externalEventsProcessed,
      governorDenials: this.governorDenials,
    };
  }


  /**
   * Executes one non-overlapping capture + tiled change evaluation cycle.
   * Checks Gate 1 (Hands-Off, vault lock, protected Game Mode, active window privacy/scope)
   * BEFORE calling `sampleFrame()` so `0` captures ever occur on private or game surfaces.
   */
  async sampleOnce(): Promise<CoWorkingSampleOutcome> {
    return runCoworkSampleOnce(this.evalHost());
  }

  /**
   * Evaluates a single RAM-only grayscale frame directly against the active co-working session's
   * double privacy/game gate, tiled detector, and ResourceGovernor-gated follow-up pipeline.
   */
  async evaluateFrame(frame: VideoFrameInput): Promise<CoWorkingSampleOutcome> {
    if (!this.active || !this.videoBuffer) {
      return {
        captured: false,
        changed: false,
        suppressed: true,
        suppressionReason: "session_inactive",
        emitted: false,
      };
    }
    const gen = this.sessionGeneration;
    const abort = new AbortController();
    this.activeAborts.add(abort);
    try {
      return await evaluateCoworkFrameInternal(this.evalHost(), frame, gen, abort.signal);
    } finally {
      this.activeAborts.delete(abort);
    }
  }

  /**
   * Ingests a permitted external event stream (such as Unreal/TypeScript build logs or OS/app
   * events). Continues cleanly while protected Game Mode suspends surface capture (`0` captures
   * on the game surface), while still enforcing Hands-Off, vault lock, and `ExclusionPolicy`.
   */
  pushExternalEvent(event: CoWorkingExternalEvent): {
    accepted: boolean;
    suppressionReason?: CoWorkingSuppressionReason;
    observation?: CoWorkingObservation;
  } {
    if (!this.active || !this.sessionId) {
      return { accepted: false, suppressionReason: "session_inactive" };
    }
    const startedMs = this.nowMs();
    if (this.isHandsOff()) {
      this.capturesSuppressedByPrivacy += 1;
      return { accepted: false, suppressionReason: "hands_off" };
    }
    if (this.isLocked()) {
      this.capturesSuppressedByPrivacy += 1;
      return { accepted: false, suppressionReason: "vault_locked" };
    }
    const policy = this.resolveExclusionPolicy();
    const skipList = this.skipAppsCb?.() ?? [];
    const isExcluded =
      (event.app &&
        (isPrivateAppName(event.app) ||
          skipList.some((skip) => appMatchesName(event.app ?? "", skip)))) ||
      (event.title && (isPrivateWindowTitle(event.title) || isBankingWindowTitle(event.title))) ||
      policy.isExcluded({
        ...(event.app ? { app: event.app } : {}),
        ...(event.title ? { title: event.title } : {}),
        ...(event.path ? { path: event.path } : {}),
        ...(event.url ? { browserAt: event.url } : {}),
      });
    if (isExcluded) {
      this.capturesSuppressedByPrivacy += 1;
      return { accepted: false, suppressionReason: "private_window" };
    }

    this.externalEventsProcessed += 1;
    const latencyMs = Math.max(0, Number((this.nowMs() - startedMs).toFixed(3)));
    this.recordReactionLatency(latencyMs);

    const observation: CoWorkingObservation = {
      sessionId: this.sessionId,
      atMs: event.atMs ?? this.epochMs(),
      followUpKind: "external_event",
      app: event.app ?? event.source,
      title: event.title ?? event.kind,
      text: sanitizeVisualText(event.summary, MAX_TEXT_CHARS),
      changedRegion: null,
      changedRegionNormalized: null,
      changeScore: 1,
      reactionLatencyMs: latencyMs,
      outsideText: true,
      visualTaintTripped: false,
      externalEvent: { ...event },
    };
    this.observationsEmitted += 1;
    this.emitObservation(observation);
    return { accepted: true, observation };
  }

  private emitObservation(observation: CoWorkingObservation): void {
    try {
      this.sessionOnObservationCb?.(observation);
    } catch {
      // Isolate observer exceptions.
    }
    try {
      this.onObservationCb?.(observation);
    } catch {
      // Isolate observer exceptions.
    }
  }

  private evalHost(): CoWorkingEvalHost {
    const desc = <T>(get: () => T, set?: (v: T) => void): PropertyDescriptor => ({
      get,
      ...(set ? { set } : {}),
      enumerable: true,
    });
    return Object.defineProperties(
      {
        nowMs: () => this.nowMs(),
        isHandsOff: () => this.isHandsOff(),
        isLocked: () => this.isLocked(),
        isProtectedGame: (targetApp?: string, extraApps?: readonly string[]) =>
          this.isProtectedGame(targetApp, extraApps),
        isWindowPrivate: (meta: CoWorkingWindowMeta) => this.isWindowPrivate(meta),
        isOwnApp: (app: string) => this.isOwnApp(app),
        hasExplicitWindowScope: () => this.hasExplicitWindowScope(),
        hasKnownWindowIdentityForScope: (meta: CoWorkingWindowMeta) =>
          this.hasKnownWindowIdentityForScope(meta),
        isWindowInPermittedScope: (meta: CoWorkingWindowMeta) =>
          this.isWindowInPermittedScope(meta),
        clearRamBuffers: () => this.clearRamBuffers(),
        recordReactionLatency: (latencyMs: number) => this.recordReactionLatency(latencyMs),
        isGenerationLive: (gen: number, signal: AbortSignal) => this.isGenerationLive(gen, signal),
        emitObservation: (observation: CoWorkingObservation) => this.emitObservation(observation),
      },
      {
        resourceGovernor: desc(() => this.resourceGovernor),
        getActiveWindowMetaCb: desc(() => this.getActiveWindowMetaCb),
        onVisualCaptureCb: desc(() => this.onVisualCaptureCb),
        active: desc(() => this.active),
        sessionId: desc(() => this.sessionId),
        sessionGeneration: desc(() => this.sessionGeneration),
        scope: desc(() => this.scope),
        videoBuffer: desc(() => this.videoBuffer),
        sampleFrameFn: desc(() => this.sampleFrameFn),
        readAccessibilityFn: desc(() => this.readAccessibilityFn),
        readCroppedOcrFn: desc(() => this.readCroppedOcrFn),
        activeAborts: desc(() => this.activeAborts),
        inFlight: desc(() => this.inFlight, (v) => { this.inFlight = v; }),
        surfaceCaptureSuspendedForGame: desc(() => this.surfaceCaptureSuspendedForGame, (v) => { this.surfaceCaptureSuspendedForGame = v; }),
        framesCaptured: desc(() => this.framesCaptured, (v) => { this.framesCaptured = v; }),
        captureUnavailableReason: desc(() => this.captureUnavailableReason, (v) => { this.captureUnavailableReason = v; }),
        framesEvaluated: desc(() => this.framesEvaluated, (v) => { this.framesEvaluated = v; }),
        visualChangesFlagged: desc(() => this.visualChangesFlagged, (v) => { this.visualChangesFlagged = v; }),
        observationsEmitted: desc(() => this.observationsEmitted, (v) => { this.observationsEmitted = v; }),
        capturesSuppressedByPrivacy: desc(() => this.capturesSuppressedByPrivacy, (v) => { this.capturesSuppressedByPrivacy = v; }),
        capturesSuppressedByGameMode: desc(() => this.capturesSuppressedByGameMode, (v) => { this.capturesSuppressedByGameMode = v; }),
        capturesSuppressedByScope: desc(() => this.capturesSuppressedByScope, (v) => { this.capturesSuppressedByScope = v; }),
        wholeScreenRequests: desc(() => this.wholeScreenRequests, (v) => { this.wholeScreenRequests = v; }),
        windowScopedRequests: desc(() => this.windowScopedRequests, (v) => { this.windowScopedRequests = v; }),
        discardedOutOfScopeCaptures: desc(() => this.discardedOutOfScopeCaptures, (v) => { this.discardedOutOfScopeCaptures = v; }),
        rejectedMetadataConflict: desc(() => this.rejectedMetadataConflict, (v) => { this.rejectedMetadataConflict = v; }),
        lateResultsDiscarded: desc(() => this.lateResultsDiscarded, (v) => { this.lateResultsDiscarded = v; }),
        excludedOverlayHits: desc(() => this.excludedOverlayHits, (v) => { this.excludedOverlayHits = v; }),
        periodicMotionSuppressed: desc(() => this.periodicMotionSuppressed, (v) => { this.periodicMotionSuppressed = v; }),
        a11yFollowUps: desc(() => this.a11yFollowUps, (v) => { this.a11yFollowUps = v; }),
        ocrFollowUps: desc(() => this.ocrFollowUps, (v) => { this.ocrFollowUps = v; }),
        governorDenials: desc(() => this.governorDenials, (v) => { this.governorDenials = v; }),
        lastEmittedTextNormalized: desc(() => this.lastEmittedTextNormalized, (v) => { this.lastEmittedTextNormalized = v; }),
        lastEmittedControlsSig: desc(() => this.lastEmittedControlsSig, (v) => { this.lastEmittedControlsSig = v; }),
      },
    ) as CoWorkingEvalHost;
  }
}

export class Sight {
  private readonly cacheDir: string;
  private readonly workDir: string;
  private readonly adapter?: PlatformAdapter;
  private readonly gpuBusy?: () => boolean;
  private readonly visionSidecar?: VisionDescriber;
  private readonly visualGrounder?: HybridVisualGrounder;
  private readonly ocr: FastOcr;
  private readonly videoBuffer: VideoBufferWatch;
  private safeWindowAllowlist: string[];
  private readonly onOutsideText?: (event: VisualTaintEvent) => void;
  private readonly mayDownload: MayDownloadHelper;
  private readonly onModelNeeded?: (keys: readonly HelperModelKey[]) => void;
  private readonly resourceGovernor?: ResourceGovernor;
  private readonly customVisionLoader?: () => Promise<Vision>;
  private readonly customCoWorkingCapture?: SightOptions["captureCoWorkingFrame"];
  private readonly customWindowScopedCapture?: SightOptions["windowScopedCapture"];
  private readonly customWindowRegionCapture?: SightOptions["captureWindowRegion"];
  private readonly captureCommandRunner?: SightOptions["captureCommandRunner"];
  private lastAuthoritativeWindowDetail: WindowDetail | null = null;
  private authoritativeWindowSeq = 0;
  private coWorkingController: CoWorkingSessionController | null = null;
  /** The newest things seen in the co-working session, for the page that shows them. */
  readonly coWorkingSeen: CoWorkingObservation[] = [];
  private visualTaint: VisualTaintState = {
    tainted: false,
    trippedAtMs: null,
    lastSource: null,
    lastWindow: null,
    tripCount: 0,
  };
  private videoTimer: NodeJS.Timeout | null = null;
  private videoInFlight = false;
  private vision: Promise<Vision> | null = null;
  private restTimer: NodeJS.Timeout | null = null;
  private busy = 0;

  /**
   * @param cacheDir Where the vision and OCR models are kept once downloaded.
   * @param workDir A private folder for the picture while it is being read.
   */
  constructor(cacheDir: string, workDir: string, options?: SightOptions) {
    this.cacheDir = cacheDir;
    this.workDir = workDir;
    this.adapter = options?.adapter;
    this.gpuBusy = options?.gpuBusy;
    this.visionSidecar = options?.visionSidecar;
    this.visualGrounder = options?.visualGrounder;
    this.safeWindowAllowlist = [...(options?.safeWindowAllowlist ?? DEFAULT_SAFE_WINDOW_ALLOWLIST)];
    this.onOutsideText = options?.onOutsideText;
    this.mayDownload = options?.mayDownload ?? NEVER_DOWNLOAD;
    this.onModelNeeded = options?.onModelNeeded;
    this.resourceGovernor = options?.resourceGovernor;
    this.customVisionLoader = options?.visionLoader;
    this.customCoWorkingCapture = options?.captureCoWorkingFrame;
    this.customWindowScopedCapture = options?.windowScopedCapture;
    this.customWindowRegionCapture = options?.captureWindowRegion;
    this.captureCommandRunner = options?.captureCommandRunner;
    this.ocr = new FastOcr({
      cacheDir,
      gpuBusy: options?.gpuBusy,
      resourceGovernor: options?.resourceGovernor,
    });
    this.videoBuffer = new VideoBufferWatch({
      maxFrames: options?.videoBufferMaxFrames,
      changeThreshold: options?.videoChangeThreshold,
      onSignificantChange: options?.onVideoChange,
    });
  }

  /** Returns the attached `ResourceGovernor`, if configured on this `Sight` instance. */
  getResourceGovernor(): ResourceGovernor | undefined {
    return this.resourceGovernor;
  }

  /** Returns true when the configured `gpuBusy` predicate signals an active fullscreen game/3D workload. */
  isGpuBusy(): boolean {
    return this.gpuBusy?.() === true;
  }

  /**
   * Queries the authoritative live OS window manager for the currently active foreground window.
   * Never falls back to pinned conversational targets (`SharedAttention` / `SpatialBinding`).
   * Returns `null` when no live foreground window can be verified.
   */
  async getAuthoritativeForegroundWindowMeta(): Promise<CoWorkingWindowMeta | null> {
    if (!this.adapter) return null;
    const layout = await this.adapter.windowManager.layout().catch(() => null);
    const active = layout?.windows.find((win) => win.active && !win.minimized);
    this.lastAuthoritativeWindowDetail = active ?? null;
    this.authoritativeWindowSeq += 1;
    if (!active) return null;
    const windowBounds = normalizePositivePixelRect({
      x: active.x,
      y: active.y,
      width: active.width,
      height: active.height,
    });
    const desktopBounds =
      layout && layout.width > 0 && layout.height > 0
        ? { width: Math.trunc(layout.width), height: Math.trunc(layout.height) }
        : undefined;
    return {
      app: active.app,
      title: active.title,
      ...(active.id ? { windowId: active.id } : {}),
      ...(typeof active.pid === "number" && Number.isFinite(active.pid) ? { pid: active.pid } : {}),
      ...(windowBounds ? { windowBounds } : {}),
      ...(desktopBounds ? { desktopBounds } : {}),
    };
  }

  /**
   * Creates an explicit foreground `CoWorkingSessionController` bound to this `Sight` instance's
   * `ResourceGovernor`, `gpuBusy` game-mode predicate, authoritative OS foreground window probe,
   * and visual taint latch.
   */
  createCoWorkingSession(
    options: CoWorkingControllerOptions = {},
  ): CoWorkingSessionController {
    const defaultGetActiveWindowMeta = this.adapter
      ? () => this.getAuthoritativeForegroundWindowMeta()
      : undefined;
    return new CoWorkingSessionController({
      ...options,
      ...(!options.getActiveWindowMeta && defaultGetActiveWindowMeta
        ? { getActiveWindowMeta: defaultGetActiveWindowMeta }
        : {}),
      resourceGovernor: options.resourceGovernor ?? this.resourceGovernor,
      isProtectedGameActive: () =>
        this.isGpuBusy() || options.isProtectedGameActive?.() === true,
      onVisualCapture: (target) => {
        const res = this.noteVisualCapture(target);
        options.onVisualCapture?.(target);
        return res;
      },
    });
  }

  readonly words: WordsKept = listOfWords<CoWorkingObservation>({
    all: () => this.coWorkingSeen,
    words: ({ app, title, text, controls = [], externalEvent }) => [
      app,
      title,
      text,
      ...controls.flatMap(({ name, value }) => [name, value]),
      ...textsIn(externalEvent),
    ],
    at: ({ atMs }) => atMs,
    remove: (gone) => takeOut(this.coWorkingSeen, gone),
  });

  /** Lazily initializes and returns the primary `CoWorkingSessionController` on this `Sight`. */
  getCoWorkingController(
    options?: CoWorkingControllerOptions,
  ): CoWorkingSessionController {
    if (!this.coWorkingController) {
      this.coWorkingController = this.createCoWorkingSession(options);
    }
    return this.coWorkingController;
  }

  /** Starts an explicit foreground co-working session on this `Sight` instance. */
  startCoWorkingSession(
    startOptions: CoWorkingSessionStartOptions = {},
    controllerOptions?: CoWorkingControllerOptions,
  ): CoWorkingSessionStatus {
    if (controllerOptions) {
      this.coWorkingController?.stopSession("reconfigure");
      this.coWorkingController = this.createCoWorkingSession(controllerOptions);
    }
    return this.getCoWorkingController().startSession(startOptions);
  }

  /** Stops the active foreground co-working session and zeroes all RAM frame buffers. */
  stopCoWorkingSession(reason = "stopped"): CoWorkingTelemetrySnapshot {
    return this.getCoWorkingController().stopSession(reason);
  }

  /** Returns current foreground co-working session status (zero timers created when idle). */
  getCoWorkingStatus(): CoWorkingSessionStatus {
    if (!this.coWorkingController) {
      return {
        active: false,
        sessionId: null,
        startedAtMs: null,
        intervalMs: DEFAULT_COWORK_INTERVAL_MS,
        frameSamplerConfigured: false,
        timerRunning: false,
        framesCaptured: 0,
        captureUnavailableReason: null,
        scope: {},
        surfaceCaptureSuspendedForGame: this.isGpuBusy(),
        bufferedFrames: 0,
      };
    }
    return this.coWorkingController.getStatus();
  }

  /** Returns live telemetry for the foreground co-working session (zero timers created when idle). */
  getCoWorkingTelemetry(): CoWorkingTelemetrySnapshot {
    if (!this.coWorkingController) {
      return {
        sessionActive: false,
        sessionId: null,
        startedAtMs: null,
        elapsedMs: 0,
        intervalMs: DEFAULT_COWORK_INTERVAL_MS,
        frameSamplerConfigured: false,
        timerRunning: false,
        framesCaptured: 0,
        captureUnavailableReason: null,
        surfaceCaptureSuspendedForGame: this.isGpuBusy(),
        framesEvaluated: 0,
        visualChangesFlagged: 0,
        observationsEmitted: 0,
        reactionLatencyMs: [],
        medianReactionLatencyMs: null,
        p95ReactionLatencyMs: null,
        capturesSuppressedByPrivacy: 0,
        capturesSuppressedByGameMode: 0,
        capturesSuppressedByScope: 0,
        wholeScreenRequests: 0,
        windowScopedRequests: 0,
        screenshotsRequested: 0,
        discardedOutOfScopeCaptures: 0,
        rejectedMetadataConflict: 0,
        lateResultsDiscarded: 0,
        excludedOverlayHits: 0,
        periodicMotionSuppressed: 0,
        a11yFollowUps: 0,
        ocrFollowUps: 0,
        vlmCallsIssued: 0,
        externalEventsProcessed: 0,
        governorDenials: 0,
      };
    }
    return this.coWorkingController.getTelemetry();
  }

  /**
   * Captures ONLY the permitted application window (strictly bounded to `windowId` + `windowBounds`)
   * without ever requesting a whole-screen screenshot. Atomically re-verifies foreground state
   * immediately before invoking the OS capture primitive so a pre-capture app switch aborts with
   * `0` screenshots requested and `0` discarded.
   */
  async captureWindowRegion(
    request: WindowRegionCaptureRequest,
  ): Promise<WindowRegionCaptureResult> {
    return captureSightWindowRegion(this.captureHost(), request);
  }

  async captureCoWorkingLumaFrame(options: {
    width?: number;
    height?: number;
    signal?: AbortSignal;
    windowMeta?: CoWorkingWindowMeta | null;
    permittedRegion?: VisualRect;
    windowScoped?: boolean;
    windowTarget?: CoWorkingWindowCaptureTarget;
  } = {}): Promise<{
    frame: VideoFrameInput | null;
    unavailableReason?: string;
    ownedBuffer?: boolean;
    captureMode?: "whole_screen" | "window_scoped";
    abortedBeforeCapture?: boolean;
    abortedReason?: CoWorkingSuppressionReason;
    metadataConflict?: boolean;
    metadataConflictReason?: string;
    requestedBounds?: PixelRect;
    requestedWindowId?: string;
  }> {
    return captureSightCoWorkingLumaFrame(this.captureHost(), options);
  }

  createProductionCoWorkingFrameSampler(options: {
    getWindowMeta?: () => Promise<CoWorkingWindowMeta | null> | CoWorkingWindowMeta | null;
    getPermittedRegion?: () => VisualRect | undefined;
    width?: number;
    height?: number;
  } = {}): (
    signal: AbortSignal,
    context?: CoWorkingCaptureExecutionContext,
  ) => Promise<CoWorkingSampleFrameResult> {
    return createSightProductionCoWorkingFrameSampler(this.captureHost(), options);
  }

  async recognizeCroppedImageBuffer(
    imageBuf: Buffer,
    options?: {
      crop?: VisualRect;
      signal?: AbortSignal;
      app?: string;
      title?: string;
    },
  ): Promise<{ text: string; boxes: OcrBox[]; engine: OcrEngine; ms: number }> {
    return recognizeSightCroppedImageBuffer(this.captureHost(), imageBuf, options);
  }

  pictureModelMissing(): boolean {
    return this.pictureModelState() === "not-allowed";
  }

  /**
   * Where the picture model stands, for the words that ask before a look: on this computer,
   * not here and not allowed (a look gives text only), or not here and allowed (a look
   * downloads it first).
   */
  pictureModelState(): "here" | "not-allowed" | "to-download" {
    if (helperModelOnDisk("florence2", this.cacheDir)) return "here";
    return this.mayDownload("florence2") ? "to-download" : "not-allowed";
  }

  /** A picture that went undescribed: said quietly when it is the download that is missing. */
  private undescribed(error: unknown, what: string): Described {
    if (isHelperModelNotDownloaded(error)) {
      this.onModelNeeded?.(error.keys);
      return { description: "", needsDownload: true };
    }
    console.warn(`[sight] ${what} could not be described:`, error);
    return { description: "" };
  }

  /** True once any non-allowlisted window or screen capture has tripped the visual taint latch. */
  isVisuallyTainted(): boolean {
    return this.visualTaint.tainted;
  }

  getVisualTaintState(): Readonly<VisualTaintState> {
    return {
      ...this.visualTaint,
      lastWindow: this.visualTaint.lastWindow ? { ...this.visualTaint.lastWindow } : null,
    };
  }

  getSafeWindowAllowlist(): readonly string[] {
    return [...this.safeWindowAllowlist];
  }

  setSafeWindowAllowlist(apps: readonly string[]): void {
    this.safeWindowAllowlist = [...apps];
  }

  /** Resets the per-turn visual taint latch (e.g. at the start of a fresh user turn). */
  resetVisualTaint(): void {
    this.visualTaint = {
      tainted: false,
      trippedAtMs: null,
      lastSource: null,
      lastWindow: null,
      tripCount: 0,
    };
  }

  /**
   * Evaluates a visual capture against `safeWindowAllowlist` (empty by default).
   * Any non-allowlisted capture trips the visual taint latch and invokes `onOutsideText`.
   */
  noteVisualCapture(target: VisualCaptureTarget): { tainted: boolean; event?: VisualTaintEvent } {
    if (isWindowAllowlisted(target, this.safeWindowAllowlist)) {
      return { tainted: false };
    }
    const atMs = Date.now();
    const label = target.app || target.title || target.source;
    const event: VisualTaintEvent = {
      atMs,
      source: target.source,
      ...(target.app ? { app: target.app } : {}),
      ...(target.title ? { title: target.title } : {}),
      reason: `Captured non-allowlisted visual source "${label}" (${target.source}); tripping visual prompt-injection taint latch.`,
    };
    this.visualTaint = {
      tainted: true,
      trippedAtMs: atMs,
      lastSource: target.source,
      lastWindow:
        target.app || target.title
          ? { ...(target.app ? { app: target.app } : {}), ...(target.title ? { title: target.title } : {}) }
          : null,
      tripCount: this.visualTaint.tripCount + 1,
    };
    this.onOutsideText?.(event);
    return { tainted: true, event };
  }

  /** Pushes a downsampled viewport frame into the non-persistent rolling temporal ring buffer. */
  pushVideoFrame(frame: VideoFrameInput): VideoPushResult {
    const internalCheck = validateCaptureProviderMetadata({ provider: frame });
    if (!internalCheck.valid) {
      frame.luma.fill(0);
      return { buffered: false, droppedPrivate: false, changed: false, changeScore: 0 };
    }
    const res = this.videoBuffer.pushFrame(frame);
    if (res.buffered) {
      this.noteVisualCapture({ source: "video_frame", app: frame.app, title: frame.title });
    }
    return res;
  }

  /** Returns recent non-private frames kept in the rolling buffer. */
  recentVideoFrames(count?: number): VideoFrameInput[] {
    return this.videoBuffer.recent(count);
  }

  /** Summarizes recent non-private buffered frame transitions as compact context text. */
  recentVideoContext(count = 5): string {
    const frames = this.videoBuffer.recent(count);
    if (frames.length === 0) return "";
    return frames
      .map(
        (frame) =>
          `[${new Date(frame.atMs).toISOString()}] ${frame.app}: "${frame.title}" (${frame.width}x${frame.height})`,
      )
      .join("\n");
  }

  /** Clears buffered rolling video frames immediately. */
  clearVideoBuffer(): void {
    this.videoBuffer.clear();
  }

  /** Starts a non-overlapping, throttled background sampler that never stalls a CPU core. */
  startVideoBufferLoop(options: {
    intervalMs?: number;
    sample: () => Promise<VideoFrameInput | null>;
  }): void {
    this.stopVideoBufferLoop();
    const intervalMs = Math.max(250, options.intervalMs ?? 1500);
    this.videoTimer = setInterval(() => {
      if (this.videoInFlight) return;
      this.videoInFlight = true;
      void options
        .sample()
        .then((frame) => {
          if (!frame) return;
          if (!validateCaptureProviderMetadata({ provider: frame }).valid) {
            frame.luma.fill(0);
            return;
          }
          this.videoBuffer.pushFrame(frame);
        })
        .catch((error: unknown) => {
          console.warn("[sight] video buffer sample skipped:", error);
        })
        .finally(() => {
          this.videoInFlight = false;
        });
    }, intervalMs);
    this.videoTimer.unref();
  }

  /** Stops the background video sampler without touching disk. */
  stopVideoBufferLoop(): void {
    if (this.videoTimer) clearInterval(this.videoTimer);
    this.videoTimer = null;
    this.videoInFlight = false;
  }

  private async captureWholeScreen(file: string, signal?: AbortSignal): Promise<void> {
    if (this.adapter) {
      await this.adapter.screenCapture.captureScreen(file);
      return;
    }
    await run("spectacle", ["-b", "-n", "-f", "-o", file], 15_000, signal);
  }

  private async captureActiveWindow(
    file: string,
    signal?: AbortSignal,
  ): Promise<{ app?: string; title?: string } | null> {
    if (this.adapter) {
      const layout = await this.adapter.windowManager.layout().catch(() => null);
      const active = layout?.windows.find((win) => win.active && !win.minimized);
      if (active) {
        await this.adapter.screenCapture.captureWindow(active, file);
        return { app: active.app, title: active.title };
      }
      await this.adapter.screenCapture.captureScreen(file);
      return null;
    }
    await run("spectacle", ["-b", "-n", "-a", "-o", file], 15_000, signal);
    return null;
  }


  async lookAtScreen(
    signal?: AbortSignal,
    options?: {
      question?: string;
      windowTitle?: string;
      desktop?: { width: number; height: number; originX?: number; originY?: number };
      maskRects?: readonly { x: number; y: number; width: number; height: number }[];
      /** Strips of the desktop to be read letter by letter, for `Seen.closeUpWords`. */
      closeUps?: readonly CloseUp[];
    },
  ): Promise<Seen> {
    return sightLookAtScreen(this.visionHost(), signal, options);
  }

  async lookAtWindowWithSom(options: {
    window: { x: number; y: number; width: number; height: number; title?: string; app?: string };
    desktop: { width: number; height: number; originX?: number; originY?: number };
    controls: readonly Control[];
    /** Her own windows' boxes in layout units: no mark is made on them. */
    excludeRects?: readonly { x: number; y: number; width: number; height: number }[];
    /** Private or excluded windows overlapping this window (in window-local layout units): blacked out before OCR/vision. */
    maskRects?: readonly { x: number; y: number; width: number; height: number }[];
    /** Strips of the desktop to be read letter by letter, for `Seen.closeUpWords`. */
    closeUps?: readonly CloseUp[];
    question?: string;
    signal?: AbortSignal;
  }): Promise<SomSeen> {
    return sightLookAtWindowWithSom(this.visionHost(), options);
  }

  hasVisualGrounder(): boolean {
    return this.visualGrounder !== undefined;
  }

  /**
   * Last-resort opaque-canvas coordinate grounding inside a single window.
   * Checks `shouldInvokeVisualGrounder(a11yCtx)` BEFORE capturing any screenshot.
   */

  async groundTargetInWindow(options: {
    window: { x: number; y: number; width: number; height: number; title?: string; app?: string };
    desktop: { width: number; height: number; originX?: number; originY?: number };
    controls: readonly Control[];
    targetDescription: string;
    visualGrounder?: HybridVisualGrounder;
    signal?: AbortSignal;
  }): Promise<WindowVisualGroundResult> {
    return sightGroundTargetInWindow(this.visionHost(), options);
  }

  async readFrontWindow(signal?: AbortSignal): Promise<string> {
    return sightReadFrontWindow(this.visionHost(), signal);
  }

  async findOnScreen(
    phrase: string,
    signal?: AbortSignal,
    within?: { left: number; top: number; width: number; height: number },
  ): Promise<TextSpot[]> {
    return sightFindOnScreen(this.visionHost(), phrase, signal, within);
  }

  async read(
    file: string,
    signal?: AbortSignal,
    options?: ReadPictureOptions,
  ): Promise<Seen> {
    return sightRead(this.visionHost(), file, signal, options);
  }

  async readImageBuffer(
    imageBytes: Buffer,
    options?: {
      source?: VisualCaptureSource;
      question?: string;
      maxDimensionPx?: number;
      signal?: AbortSignal;
    },
  ): Promise<Seen & { width?: number; height?: number }> {
    return sightReadImageBuffer(this.visionHost(), imageBytes, options);
  }

  async restVisionOnly(): Promise<void> {
    if (this.busy > 0) return;
    const loaded = this.vision;
    this.vision = null;
    this.resourceGovernor?.onnxPool.unregister(ONNX_POOL_FLORENCE2_ID);
    if (loaded) {
      await loaded.then((vision) => vision.model.dispose()).catch(() => undefined);
    }
  }

  /** Lets go of the vision and OCR models' memory. They load again when next needed. */
  async rest(): Promise<void> {
    this.stopVideoBufferLoop();
    this.coWorkingController?.stopSession("sight-rest");
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = null;
    if (this.busy > 0) return;
    const loaded = this.vision;
    this.vision = null;
    this.resourceGovernor?.onnxPool.unregister(ONNX_POOL_FLORENCE2_ID);
    await Promise.allSettled([
      loaded ? loaded.then((vision) => vision.model.dispose()) : Promise.resolve(),
      this.visionSidecar ? this.visionSidecar.dispose() : Promise.resolve(),
      this.ocr.rest(),
    ]);
  }

  private captureHost(): SightCaptureHost {
    const desc = <T>(get: () => T, set?: (v: T) => void): PropertyDescriptor => ({
      get,
      ...(set ? { set } : {}),
      enumerable: true,
    });
    return Object.defineProperties(
      {
        getAuthoritativeForegroundWindowMeta: () => this.getAuthoritativeForegroundWindowMeta(),
        captureWholeScreen: (file: string, signal?: AbortSignal) =>
          this.captureWholeScreen(file, signal),
        noteVisualCapture: (target: VisualCaptureTarget) => this.noteVisualCapture(target),
        captureWindowRegion: (req: WindowRegionCaptureRequest) => this.captureWindowRegion(req),
        captureCoWorkingLumaFrame: (opts?: {
          width?: number;
          height?: number;
          signal?: AbortSignal;
          windowMeta?: CoWorkingWindowMeta | null;
          permittedRegion?: VisualRect;
          windowScoped?: boolean;
          windowTarget?: CoWorkingWindowCaptureTarget;
        }) => this.captureCoWorkingLumaFrame(opts),
      },
      {
        workDir: desc(() => this.workDir),
        adapter: desc(() => this.adapter),
        ocr: desc(() => this.ocr),
        customCoWorkingCapture: desc(() => this.customCoWorkingCapture),
        customWindowScopedCapture: desc(() => this.customWindowScopedCapture),
        customWindowRegionCapture: desc(() => this.customWindowRegionCapture),
        captureCommandRunner: desc(() => this.captureCommandRunner),
        lastAuthoritativeWindowDetail: desc(() => this.lastAuthoritativeWindowDetail, (v) => { this.lastAuthoritativeWindowDetail = v; }),
        authoritativeWindowSeq: desc(() => this.authoritativeWindowSeq, (v) => { this.authoritativeWindowSeq = v; }),
      },
    ) as SightCaptureHost;
  }

  private load(): Promise<Vision> {
    return loadVisionPipeline(this.visionHost());
  }

  private visionHost(): SightVisionHost {
    const desc = <T>(get: () => T, set?: (v: T) => void): PropertyDescriptor => ({
      get,
      ...(set ? { set } : {}),
      enumerable: true,
    });
    return Object.defineProperties(
      {
        pictureModelMissing: () => this.pictureModelMissing(),
        undescribed: (error: unknown, what: string) => this.undescribed(error, what),
        noteVisualCapture: (target: VisualCaptureTarget) => this.noteVisualCapture(target),
        captureWholeScreen: (file: string, signal?: AbortSignal) =>
          this.captureWholeScreen(file, signal),
        captureActiveWindow: (file: string, signal?: AbortSignal) =>
          this.captureActiveWindow(file, signal),
        read: (
          file: string,
          signal?: AbortSignal,
          options?: { question?: string; windowTitle?: string },
        ) => this.read(file, signal, options),
        restVisionOnly: () => this.restVisionOnly(),
        rest: () => this.rest(),
      },
      {
        cacheDir: desc(() => this.cacheDir),
        workDir: desc(() => this.workDir),
        visionSidecar: desc(() => this.visionSidecar),
        visualGrounder: desc(() => this.visualGrounder),
        ocr: desc(() => this.ocr),
        mayDownload: desc(() => this.mayDownload),
        resourceGovernor: desc(() => this.resourceGovernor),
        customVisionLoader: desc(() => this.customVisionLoader),
        vision: desc(() => this.vision, (v) => { this.vision = v; }),
        restTimer: desc(() => this.restTimer, (v) => { this.restTimer = v; }),
        busy: desc(() => this.busy, (v) => { this.busy = v; }),
      },
    ) as SightVisionHost;
  }
}
