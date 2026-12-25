import type { RawImage } from "@huggingface/transformers";
import type { AntiCheatBoundaryGuard } from "../antiCheatGuard.ts";
import type { WindowDetail } from "../desktop.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import type { Control } from "../hands.ts";
import type { HelperModelKey, MayDownloadHelper } from "../helperModels.ts";
import type {
  NormalizedRect,
  PixelRect,
  TiledChangeAnalysis,
  TiledChangeOptions,
  VideoBufferWatch,
  VideoFrameInput,
  VideoPushResult,
  VisualRect,
} from "../multimodal.ts";
import type { FastOcr, OcrEngine, TextSpot } from "../ocr.ts";
import type { PlatformAdapter } from "../platform/adapter.ts";
import type { ResourceGovernor } from "../resourceGovernor.ts";
import type { VisualCaptureTarget, VisualCaptureSource } from "../riskRules.ts";
import type { SomMark } from "../som.ts";
import type { VisionDescriber, VisionDescribeOptions } from "../visionSidecar.ts";
import type { HybridVisualGrounder } from "../visualGrounder.ts";

export type { TextSpot };

export interface Vision {
  model: {
    generate(inputs: Record<string, unknown>): Promise<unknown>;
    dispose(): Promise<unknown>;
  };
  processor: {
    (image: RawImage): Promise<Record<string, unknown>>;
    construct_prompts(task: string): string[];
    post_process_generation(
      text: string,
      task: string,
      size: [number, number],
    ): Record<string, unknown>;
  };
  tokenizer: {
    (prompts: string[]): Record<string, unknown>;
    batch_decode(ids: unknown, options: { skip_special_tokens: boolean }): string[];
  };
}

/** A piece of the text in a picture and where it stood, in the desktop's own units. */
export interface SeenWord {
  text: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Seen {
  /** What the picture shows, in a sentence or two. Empty when the vision model could not be used. */
  description: string;
  /** The text visible in it. */
  text: string;
  /**
   * Where that text stood, for a look at the screen. Only for telling which window an address
   * belongs to: never handed to the model.
   */
  words?: readonly SeenWord[];
  /** The same for the strips given as `ReadPictureOptions.closeUps`, read once more for themselves. */
  closeUpWords?: readonly SeenWord[];
  /** Which local visual describer produced `description`. */
  visionEngine?: "llama-mmproj" | "florence-2";
  /**
   * True when there is no description because the picture model (Florence-2) is not on this
   * computer and the user has not allowed its download.
   */
  descriptionNeedsDownload?: true;
  /** Always true when returned from visual capture: screen pixels/OCR are untrusted outside text. */
  outsideText?: true;
  /** True when this capture tripped the VPI-Bench visual taint latch (non-allowlisted window). */
  visualTaintTripped?: boolean;
}

export interface SomSeen extends Seen {
  marks: SomMark[];
  ocrMs: number;
  engine: OcrEngine;
}

export interface VisualTaintEvent {
  atMs: number;
  source: VisualCaptureSource;
  app?: string;
  title?: string;
  reason: string;
}

export interface VisualTaintState {
  tainted: boolean;
  trippedAtMs: number | null;
  lastSource: VisualCaptureSource | null;
  lastWindow: { app?: string; title?: string } | null;
  tripCount: number;
}

export interface ReadWord {
  line: string;
  text: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface SightOptions {
  adapter?: PlatformAdapter;
  gpuBusy?(): boolean;
  videoBufferMaxFrames?: number;
  videoChangeThreshold?: number;
  onVideoChange?: (event: { frame: VideoFrameInput; changeScore: number }) => void;
  /** Optional local `llama-server` + `mmproj` multimodal describer preferred over Florence-2 when ready. */
  visionSidecar?: VisionDescriber;
  /** Optional hybrid visual grounder (`UI-TARS-1.5-7B` -> `Qwen3.5-9B`) for opaque-canvas fallback only. */
  visualGrounder?: HybridVisualGrounder;
  /**
   * Optional allowlist of exact window app names exempt from tripping the visual prompt-injection
   * taint latch. Empty by default so every captured window automatically trips taint.
   */
  safeWindowAllowlist?: readonly string[];
  /** Hook invoked whenever any non-allowlisted visual capture occurs (wires directly to `noteOutsideText()`). */
  onOutsideText?: (event: VisualTaintEvent) => void;
  /**
   * Whether the picture model (Florence-2) may be fetched from Hugging Face when it is not on
   * disk: the user's own yes. Without it (the default) only files already here are read.
   */
  mayDownload?: MayDownloadHelper;
  /** Told each time a picture went undescribed because the model may not be fetched. */
  onModelNeeded?: (keys: readonly HelperModelKey[]) => void;
  /** Optional `ResourceGovernor` whose shared `onnxPool` tracks & caps Florence-2 and FastOcr RAM. */
  resourceGovernor?: ResourceGovernor;
  /** Optional custom Florence-2 vision loader (primarily for deterministic offline tests). */
  visionLoader?: () => Promise<Vision>;
  /** Optional custom co-working frame capture override returning PNG or RGBA bytes in RAM. */
  captureCoWorkingFrame?: (
    signal?: AbortSignal,
    context?: CoWorkingCaptureExecutionContext,
  ) => Promise<WindowScopedCapturePayload | null>;
  /**
   * Optional explicit window-scoped RAM capture override invoked whenever `scope.apps` /
   * `scope.titleIncludes` restricts observation to a specific application window.
   */
  windowScopedCapture?: (
    request: CoWorkingWindowCaptureTarget,
  ) => Promise<WindowScopedCapturePayload | null>;
  /**
   * Optional window-region file capture override invoked by `Sight.captureWindowRegion()`.
   * Returning `false` signals an atomic pre-capture abort (0 screenshots requested).
   */
  captureWindowRegion?: (request: WindowRegionCaptureRequest) => Promise<boolean | undefined>;
  /** Optional CLI command runner override for deterministic window-scoped OS capture tests. */
  captureCommandRunner?: (
    program: string,
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<string>;
}

/** What describing a picture came to. */
export interface Described {
  description: string;
  visionEngine?: "llama-mmproj" | "florence-2";
  needsDownload?: true;
}

export interface WindowVisualGroundResult {
  grounded: boolean;
  skippedScreenshot: boolean;
  coordinate: {
    x: number;
    y: number;
    normX: number;
    normY: number;
    windowX: number;
    windowY: number;
    confidence: number;
  } | null;
  modelUsed: string | null;
  usedFallbackModel: boolean;
  outsideTextTainted: boolean;
  reason: string;
}

export interface CoWorkingWindowMeta {
  app: string;
  title: string;
  appName?: string;
  processName?: string;
  windowTitle?: string;
  sourceApp?: string;
  windowId?: string;
  pid?: number;
  windowBounds?: PixelRect;
  desktopBounds?: { width: number; height: number };
  url?: string;
  path?: string;
  isPrivate?: boolean;
}

export interface CoWorkingWindowCaptureTarget {
  expectedApp: string;
  expectedTitle?: string;
  expectedWindowId?: string;
  expectedBounds?: PixelRect;
  desktopBounds?: { width: number; height: number };
  /**
   * Re-verifies atomically right before invoking the OS screenshot command that the live
   * foreground window still matches the permitted app/window and safety gates.
   */
  verifyStillForeground: () => Promise<boolean>;
  signal: AbortSignal;
}

export interface CoWorkingCaptureExecutionContext {
  signal: AbortSignal;
  /** True whenever `scope.apps` or `scope.titleIncludes` restricts observation to a specific window. */
  windowScoped: boolean;
  /** Permitted window identity, bounds, and atomic foreground verification hook. */
  windowTarget?: CoWorkingWindowCaptureTarget;
}

export interface WindowRegionCaptureRequest {
  file: string;
  expectedApp: string;
  expectedTitle?: string;
  expectedWindowId?: string;
  expectedBounds: PixelRect;
  desktopBounds?: { width: number; height: number };
  /** Optional live accessor read AFTER `verifyStillForeground()` so resized/moved bounds are honored. */
  getExpectedBounds?: () => PixelRect | undefined;
  /** Optional live accessor read AFTER `verifyStillForeground()` so refreshed window IDs are honored. */
  getExpectedWindowId?: () => string | undefined;
  verifyStillForeground?: () => Promise<boolean>;
  signal?: AbortSignal;
}

export interface WindowRegionCaptureResult {
  captured: boolean;
  abortedBeforeCapture: boolean;
  abortedReason?: CoWorkingSuppressionReason;
  captureMode: "window_scoped";
  requestedWindowId?: string;
  requestedBounds: PixelRect;
  commandUsed?: { program: string; args: readonly string[] };
  unavailableReason?: string;
}

export interface WindowScopedCapturePayload {
  png?: Buffer;
  rgba?: Uint8Array;
  width?: number;
  height?: number;
  app?: string;
  title?: string;
  appName?: string;
  processName?: string;
  windowTitle?: string;
  windowId?: string;
  sourceApp?: string;
  isPrivate?: boolean;
  abortedBeforeCapture?: boolean;
  abortedReason?: CoWorkingSuppressionReason;
}

export interface WindowScopedCaptureCommand {
  program: string;
  args: string[];
}

export interface CoWorkingPermittedScope {
  /** Allowed app names (case-insensitive normalized match). Empty/omitted = any non-private, non-game app. */
  apps?: readonly string[];
  /** Optional allowed window title substrings (case-insensitive). */
  titleIncludes?: readonly string[];
  /** Optional permitted capture region in pixel or normalized coords; outside motion is ignored. */
  permittedRegion?: VisualRect;
  /** Astra overlay / avatar exclusion rectangles masked out before tile scoring. */
  excludeRects?: readonly VisualRect[];
  /** App names belonging to Astra itself (never trigger self-alerts). */
  ownApps?: readonly string[];
}

export interface CoWorkingAccessibilityReadContext {
  frame: VideoFrameInput;
  changedRegion: PixelRect | null;
  changedRegionNormalized: NormalizedRect | null;
  tiled: TiledChangeAnalysis | null;
  signal: AbortSignal;
}

export interface CoWorkingAccessibilityReadResult {
  text?: string;
  controls?: readonly Control[];
  summary?: string;
}

export interface CoWorkingCroppedOcrContext {
  frame: VideoFrameInput;
  crop: PixelRect | null;
  cropNormalized: NormalizedRect | null;
  tiled: TiledChangeAnalysis | null;
  signal: AbortSignal;
}

export interface CoWorkingCroppedOcrResult {
  text: string;
  engine?: OcrEngine;
  ms?: number;
}

export interface CoWorkingExternalEvent {
  kind: "build_log" | "os_event" | "app_event";
  source: string;
  summary: string;
  app?: string;
  title?: string;
  path?: string;
  url?: string;
  atMs?: number;
  metadata?: Record<string, unknown>;
}

export type CoWorkingSuppressionReason =
  | "session_inactive"
  | "session_superseded"
  | "hands_off"
  | "vault_locked"
  | "private_window"
  | "protected_game_mode"
  | "excluded_overlay"
  | "outside_permitted_scope"
  | "metadata_conflict"
  | "governor_denied"
  | "irrelevant_periodic_animation";

export type CoWorkingSampleFrameResult =
  | VideoFrameInput
  | {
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
    }
  | null;

export type CoWorkingObservationKind =
  | "accessibility_read"
  | "cropped_ocr"
  | "tiled_signal"
  | "external_event";

export interface CoWorkingObservation {
  sessionId: string;
  atMs: number;
  followUpKind: CoWorkingObservationKind;
  app: string;
  title: string;
  text: string;
  controls?: readonly Control[];
  changedRegion: PixelRect | null;
  changedRegionNormalized: NormalizedRect | null;
  changeScore: number;
  reactionLatencyMs: number;
  outsideText: true;
  visualTaintTripped: boolean;
  externalEvent?: CoWorkingExternalEvent;
}

export interface CoWorkingTelemetrySnapshot {
  sessionActive: boolean;
  sessionId: string | null;
  startedAtMs: number | null;
  elapsedMs: number;
  intervalMs: number;
  frameSamplerConfigured: boolean;
  timerRunning: boolean;
  framesCaptured: number;
  captureUnavailableReason: string | null;
  surfaceCaptureSuspendedForGame: boolean;
  framesEvaluated: number;
  visualChangesFlagged: number;
  observationsEmitted: number;
  reactionLatencyMs: number[];
  medianReactionLatencyMs: number | null;
  p95ReactionLatencyMs: number | null;
  capturesSuppressedByPrivacy: number;
  capturesSuppressedByGameMode: number;
  capturesSuppressedByScope: number;
  wholeScreenRequests: number;
  windowScopedRequests: number;
  screenshotsRequested: number;
  discardedOutOfScopeCaptures: number;
  rejectedMetadataConflict: number;
  lateResultsDiscarded: number;
  excludedOverlayHits: number;
  periodicMotionSuppressed: number;
  a11yFollowUps: number;
  ocrFollowUps: number;
  /** Enforced invariant: co-working tiled detection NEVER issues automatic VLM calls. */
  vlmCallsIssued: 0;
  externalEventsProcessed: number;
  governorDenials: number;
}

export interface CoWorkingSessionStatus {
  active: boolean;
  sessionId: string | null;
  startedAtMs: number | null;
  intervalMs: number;
  frameSamplerConfigured: boolean;
  timerRunning: boolean;
  framesCaptured: number;
  captureUnavailableReason: string | null;
  scope: CoWorkingPermittedScope;
  surfaceCaptureSuspendedForGame: boolean;
  bufferedFrames: number;
  lastStopReason?: string;
}

export interface CoWorkingSampleOutcome {
  captured: boolean;
  changed: boolean;
  suppressed: boolean;
  suppressionReason?: CoWorkingSuppressionReason;
  discardedMidFlight?: boolean;
  emitted: boolean;
  observation?: CoWorkingObservation;
  tiled?: TiledChangeAnalysis;
}

export interface CoWorkingControllerOptions {
  resourceGovernor?: ResourceGovernor;
  exclusionPolicy?: ExclusionPolicy | (() => ExclusionPolicy | null | undefined);
  antiCheatGuard?: AntiCheatBoundaryGuard | (() => AntiCheatBoundaryGuard | null | undefined);
  isHandsOff?: () => boolean;
  isLocked?: () => boolean;
  isProtectedGameActive?: () => boolean;
  skipApps?: () => readonly string[];
  getActiveWindowMeta?: () => Promise<CoWorkingWindowMeta | null> | CoWorkingWindowMeta | null;
  onVisualCapture?: (target: VisualCaptureTarget) => { tainted: boolean };
  onObservation?: (observation: CoWorkingObservation) => void;
  /** Injectable high-resolution clock in ms for deterministic reaction latency measurements. */
  nowMs?: () => number;
  /** Injectable wall clock in epoch ms for timestamps. */
  epochMs?: () => number;
}

export interface CoWorkingSessionStartOptions {
  /** Optional caller-supplied session identifier; randomly generated when omitted. */
  sessionId?: string;
  /** Sampling cadence in ms (default `1500`, minimum `250`). */
  intervalMs?: number;
  /** Permitted app/title/region scope plus Astra overlay/avatar `excludeRects`. */
  scope?: CoWorkingPermittedScope;
  /** Optional custom tiled change-detection tuning (defaults: `16x15` tiles, `>= 0.20`, `>= 2` adjacent). */
  tiled?: Omit<TiledChangeOptions, "excludeRects" | "permittedRegion">;
  /** Max RAM-only frames held in the rolling ring buffer (default `6`, min `2`). */
  maxFrames?: number;
  /** Optional periodic frame sampler. When omitted, frames are driven via `evaluateFrame()` / `sampleOnce()`. */
  sampleFrame?: (
    signal: AbortSignal,
    context?: CoWorkingCaptureExecutionContext,
  ) => Promise<CoWorkingSampleFrameResult>;
  /** Preferred event-first follow-up: fresh OS/app accessibility read when tiled change fires. */
  readAccessibility?: (
    ctx: CoWorkingAccessibilityReadContext,
  ) => Promise<CoWorkingAccessibilityReadResult | null>;
  /** Secondary follow-up: cropped OCR strictly over the changed region when a11y is unavailable/empty. */
  readCroppedOcr?: (ctx: CoWorkingCroppedOcrContext) => Promise<CoWorkingCroppedOcrResult | null>;
  /** Optional per-session observation callback (in addition to controller-level `onObservation`). */
  onObservation?: (observation: CoWorkingObservation) => void;
}

export interface CaptureProviderIdentityFields {
  app?: string;
  appName?: string;
  processName?: string;
  sourceApp?: string;
  title?: string;
  windowTitle?: string;
  windowId?: string;
  isPrivate?: boolean;
}

export interface CaptureProviderMetadataValidationResult {
  valid: boolean;
  conflict: boolean;
  reason?: string;
  canonicalApp?: string;
  canonicalTitle?: string;
  canonicalWindowId?: string;
}

/** Host interface delegated by `CoWorkingSessionController` to `coworkEval.ts`. */
export interface CoWorkingEvalHost {
  readonly resourceGovernor?: ResourceGovernor;
  readonly getActiveWindowMetaCb?: () =>
    | Promise<CoWorkingWindowMeta | null>
    | CoWorkingWindowMeta
    | null;
  readonly onVisualCaptureCb?: (target: VisualCaptureTarget) => { tainted: boolean };
  readonly active: boolean;
  readonly sessionId: string | null;
  readonly sessionGeneration: number;
  readonly scope: CoWorkingPermittedScope;
  readonly videoBuffer: VideoBufferWatch | null;
  readonly sampleFrameFn:
    | ((
        signal: AbortSignal,
        context?: CoWorkingCaptureExecutionContext,
      ) => Promise<CoWorkingSampleFrameResult>)
    | null;
  readonly readAccessibilityFn:
    | ((ctx: CoWorkingAccessibilityReadContext) => Promise<CoWorkingAccessibilityReadResult | null>)
    | null;
  readonly readCroppedOcrFn:
    | ((ctx: CoWorkingCroppedOcrContext) => Promise<CoWorkingCroppedOcrResult | null>)
    | null;
  readonly activeAborts: Set<AbortController>;
  inFlight: boolean;
  surfaceCaptureSuspendedForGame: boolean;
  framesCaptured: number;
  captureUnavailableReason: string | null;
  framesEvaluated: number;
  visualChangesFlagged: number;
  observationsEmitted: number;
  capturesSuppressedByPrivacy: number;
  capturesSuppressedByGameMode: number;
  capturesSuppressedByScope: number;
  wholeScreenRequests: number;
  windowScopedRequests: number;
  discardedOutOfScopeCaptures: number;
  rejectedMetadataConflict: number;
  lateResultsDiscarded: number;
  excludedOverlayHits: number;
  periodicMotionSuppressed: number;
  a11yFollowUps: number;
  ocrFollowUps: number;
  governorDenials: number;
  lastEmittedTextNormalized: string;
  lastEmittedControlsSig: string;
  nowMs(): number;
  isHandsOff(): boolean;
  isLocked(): boolean;
  isProtectedGame(targetApp?: string, extraApps?: readonly string[]): boolean;
  isWindowPrivate(meta: CoWorkingWindowMeta): boolean;
  isOwnApp(app: string): boolean;
  hasExplicitWindowScope(): boolean;
  hasKnownWindowIdentityForScope(meta: CoWorkingWindowMeta): boolean;
  isWindowInPermittedScope(meta: CoWorkingWindowMeta): boolean;
  clearRamBuffers(): void;
  recordReactionLatency(latencyMs: number): void;
  isGenerationLive(gen: number, signal: AbortSignal): boolean;
  emitObservation(observation: CoWorkingObservation): void;
}

/** Host interface delegated by `Sight` to `sightCapture.ts`. */
export interface SightCaptureHost {
  readonly workDir: string;
  readonly adapter?: PlatformAdapter;
  readonly ocr: FastOcr;
  readonly customCoWorkingCapture?: SightOptions["captureCoWorkingFrame"];
  readonly customWindowScopedCapture?: SightOptions["windowScopedCapture"];
  readonly customWindowRegionCapture?: SightOptions["captureWindowRegion"];
  readonly captureCommandRunner?: SightOptions["captureCommandRunner"];
  lastAuthoritativeWindowDetail: WindowDetail | null;
  authoritativeWindowSeq: number;
  getAuthoritativeForegroundWindowMeta(): Promise<CoWorkingWindowMeta | null>;
  captureWholeScreen(file: string, signal?: AbortSignal): Promise<void>;
  noteVisualCapture(target: VisualCaptureTarget): { tainted: boolean; event?: VisualTaintEvent };
  captureWindowRegion(request: WindowRegionCaptureRequest): Promise<WindowRegionCaptureResult>;
  captureCoWorkingLumaFrame(options?: {
    width?: number;
    height?: number;
    signal?: AbortSignal;
    windowMeta?: CoWorkingWindowMeta | null;
    permittedRegion?: VisualRect;
    windowScoped?: boolean;
    windowTarget?: CoWorkingWindowCaptureTarget;
  }): Promise<{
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
  }>;
}

export interface ReadPictureOptions {
  question?: string;
  windowTitle?: string;
  /** The desktop the picture shows, when it is one: `Seen.words` is given in its units. */
  desktop?: { width: number; height: number; originX?: number; originY?: number };
  /** Strips of that desktop in which every letter counts, as in the address of a browser. */
  closeUps?: readonly CloseUp[];
}

/** A strip of the desktop, in its own units, to be read letter by letter. */
export interface CloseUp {
  x: number;
  y: number;
  width: number;
  height: number;
  /** `WindowDetail.dpiScale` of the window it belongs to. */
  dpiScale?: number;
}

/** Host interface delegated by `Sight` to `sightVision.ts`. */
export interface SightVisionHost {
  readonly cacheDir: string;
  readonly workDir: string;
  readonly visionSidecar?: VisionDescriber;
  readonly visualGrounder?: HybridVisualGrounder;
  readonly ocr: FastOcr;
  readonly mayDownload: MayDownloadHelper;
  readonly resourceGovernor?: ResourceGovernor;
  readonly customVisionLoader?: () => Promise<Vision>;
  vision: Promise<Vision> | null;
  restTimer: NodeJS.Timeout | null;
  busy: number;
  pictureModelMissing(): boolean;
  undescribed(error: unknown, what: string): Described;
  noteVisualCapture(target: VisualCaptureTarget): { tainted: boolean; event?: VisualTaintEvent };
  captureWholeScreen(file: string, signal?: AbortSignal): Promise<void>;
  captureActiveWindow(
    file: string,
    signal?: AbortSignal,
  ): Promise<{ app?: string; title?: string } | null>;
  read(
    file: string,
    signal?: AbortSignal,
    options?: ReadPictureOptions,
  ): Promise<Seen>;
  restVisionOnly(): Promise<void>;
  rest(): Promise<void>;
}

export type {
  AntiCheatBoundaryGuard,
  Control,
  ExclusionPolicy,
  HelperModelKey,
  MayDownloadHelper,
  NormalizedRect,
  OcrEngine,
  PixelRect,
  RawImage,
  TiledChangeAnalysis,
  TiledChangeOptions,
  VideoFrameInput,
  VideoPushResult,
  VisionDescribeOptions,
  VisualCaptureSource,
  VisualCaptureTarget,
  VisualRect,
};
