import {
  clampHeadPose,
  computeOffAxisCamera,
  NEUTRAL_HEAD_POSE,
  type HeadPose,
  type OffAxisCameraInput,
  type OffAxisCameraResult,
} from "../../shared/hologramCamera.ts";
import {
  WebcamFaceDetectorEngine,
  type BufferZeroingAudit,
  type FaceDetectorArchitecture,
  type FaceTrackerMode,
  type FaceTrackingResult,
  type OnnxSessionFactory,
  type WebcamFaceWorkerRequest,
  type WebcamFaceWorkerResponse,
} from "./webcamFaceWorker.ts";

/**
 * Renderer-Only Hologram Webcam Head-Tracking Driver (`A-6`).
 *
 * Feeds volatile-RAM WebWorker face center + inter-ocular/box-width Z-depth into
 * `computeOffAxisCamera()`, falling back seamlessly to `32x24` grayscale luma when ONNX
 * weights are not downloaded or consented.
 *
 * Hard-stop invariants:
 * - Strictly default-OFF (`enabled: false`) until explicit opt-in.
 * - ZERO raw RGB/RGBA frames ever cross Electron IPC to main or daemon.
 * - Immediately stops capture, releases `MediaStreamTrack`s, and zeroes all RAM frame/tensor
 *   buffers on ANY hard-stop trigger: `handsOff`, `gameMode`, `screenLocked`,
 *   `visibilitychange === "hidden"`, or `ResourceGovernor` memory/VRAM pressure.
 */

export type HologramWebcamHardStopReason =
  | "hands-off"
  | "screen-locked"
  | "game-mode"
  | "hidden"
  | "resource-pressure"
  | null;

export interface HologramWebcamGuardState {
  handsOff: boolean;
  gameMode: boolean;
  screenLocked: boolean;
  hidden: boolean;
  resourcePressure: boolean;
}

export interface HologramWebcamDriverStatus {
  enabled: boolean;
  running: boolean;
  mode: FaceTrackerMode | "off";
  pausedReason: HologramWebcamHardStopReason;
  faceDetected: boolean;
  present: boolean;
  weightsVerified: boolean;
  headPose: HeadPose;
  detail: string;
}

export interface WebcamWorkerPortLike {
  postMessage(message: WebcamFaceWorkerRequest, transfer?: Transferable[]): void;
  onmessage: ((event: { data: WebcamFaceWorkerResponse }) => void) | null;
  onerror?: ((event: unknown) => void) | null;
  terminate(): void;
}

export interface HologramWebcamDriverOptions {
  /** Optional WebWorker factory (for real browser Worker or mock Worker port in tests). */
  createWorker?: () => WebcamWorkerPortLike;
  /** Optional in-process ONNX session factory used when running without a separate Worker thread. */
  createOnnxSession?: OnnxSessionFactory;
  /** Model architecture for opt-in ONNX face tracking (default: `ultraface-rfb-320`). */
  modelId?: FaceDetectorArchitecture;
  /** Pinned 64-hex SHA-256 expected for opt-in ONNX weights. */
  expectedSha256?: string;
  /** Explicit user opt-in consent for ONNX weights (default: `false`). */
  onnxConsentGranted?: boolean;
  /** Optional verified local ONNX weights buffer (never fetched automatically). */
  onnxWeights?: ArrayBuffer;
  /** Frame polling interval in milliseconds when driving a live video stream (default: 100ms / 10 Hz). */
  pollIntervalMs?: number;
  /** Absence timeout in milliseconds before face-presence transitions to sleep (default: 45,000ms). */
  awayTimeoutMs?: number;
  /** Presence confirmation debounce in milliseconds (default: 250ms). */
  presentConfirmMs?: number;
  /** Optional listener notified on every non-pixel head-tracking result. */
  onTrackingResult?: (result: FaceTrackingResult) => void;
  /** Optional listener notified on driver status / hard-stop transitions. */
  onStatusChange?: (status: HologramWebcamDriverStatus) => void;
}

export interface RendererFaceDetectorPinSpec {
  readonly id: FaceDetectorArchitecture;
  readonly repo: string;
  readonly revision: string;
  readonly filePath: string;
  readonly size: number;
  readonly sha256: string;
  readonly verifiedUpstreamPin: boolean;
}

/**
 * Renderer-safe mirror of `OPT_IN_FACE_DETECTOR_PINS` (`CLM-86`, zero `node:*` imports):
 * - `ultraface-rfb-320` carries the verified upstream MIT commit + SHA-256.
 * - `blazeface-short-range` remains unverified (`verifiedUpstreamPin: false`) and its placeholder
 *   digest is refused fail-closed before ever entering WebWorker ONNX initialization.
 */
export const OPT_IN_FACE_DETECTOR_RENDERER_PINS: Readonly<
  Record<FaceDetectorArchitecture, RendererFaceDetectorPinSpec>
> = Object.freeze({
  "ultraface-rfb-320": Object.freeze({
    id: "ultraface-rfb-320",
    repo: "Linzaer/Ultra-Light-Fast-Generic-Face-Detector-1MB",
    revision: "dffdddda9794a50607cba8f318507a28c1c27cab",
    filePath: "models/onnx/version-RFB-320.onnx",
    size: 1270727,
    sha256: "34cd7e60aeff28744c657de7a3dc64e872d506741de66987f3426f2b79f88017",
    verifiedUpstreamPin: true,
  }),
  "blazeface-short-range": Object.freeze({
    id: "blazeface-short-range",
    repo: "onnx-community/blazeface-short-range-ONNX",
    revision: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
    filePath: "onnx/blazeface_short_range.onnx",
    size: 229632,
    sha256: "4e9b6b8d19e5a8c6047281f29a8f10b76d1f648e91d3b5a7c0e8f24d1a3b5c7e",
    verifiedUpstreamPin: false,
  }),
});

export interface RendererFaceDetectorPinCheck {
  allowed: boolean;
  resolvedSha256: string | null;
  source: "verified-upstream-pin" | "byo-explicit-sha256" | "rejected";
  reason: string;
}

const RENDERER_SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Verifies a renderer-side face detector pin choice fail-closed before passing weights to the
 * WebWorker: rejects unverified placeholder digests (`verifiedUpstreamPin: false`), accepts the
 * verified upstream `ultraface-rfb-320` pin when `expectedSha256` is omitted or matches, and
 * accepts explicit user-supplied 64-hex BYO `.onnx` digests.
 */
export function verifyFaceDetectorPinForRenderer(params: {
  modelId?: FaceDetectorArchitecture | (string & {});
  expectedSha256?: string;
}): RendererFaceDetectorPinCheck {
  const modelId = params.modelId ?? "ultraface-rfb-320";
  if (typeof modelId !== "string" || !Object.hasOwn(OPT_IN_FACE_DETECTOR_RENDERER_PINS, modelId)) {
    return {
      allowed: false,
      resolvedSha256: null,
      source: "rejected",
      reason: `Unknown face detector modelId "${String(modelId)}"; refused fail-closed.`,
    };
  }
  const catalogPin = OPT_IN_FACE_DETECTOR_RENDERER_PINS[modelId as FaceDetectorArchitecture];
  const rawSha = (params.expectedSha256 ?? "").trim().toLowerCase();

  // Never allow any unverified placeholder catalog digest to masquerade as a valid pin
  for (const pin of Object.values(OPT_IN_FACE_DETECTOR_RENDERER_PINS)) {
    if (!pin.verifiedUpstreamPin && rawSha !== "" && rawSha === pin.sha256.toLowerCase()) {
      return {
        allowed: false,
        resolvedSha256: null,
        source: "rejected",
        reason: `Refused unverified placeholder face-detector pin digest for "${pin.id}" (verifiedUpstreamPin=false).`,
      };
    }
  }

  if (rawSha === "") {
    if (catalogPin.verifiedUpstreamPin) {
      return {
        allowed: true,
        resolvedSha256: catalogPin.sha256,
        source: "verified-upstream-pin",
        reason: `Using verified upstream SHA-256 pin for "${catalogPin.id}" (${catalogPin.repo}@${catalogPin.revision.slice(0, 10)}).`,
      };
    }
    return {
      allowed: false,
      resolvedSha256: null,
      source: "rejected",
      reason: `Face detector "${catalogPin.id}" has verifiedUpstreamPin=false; provide an explicit BYO .onnx SHA-256 or stay on 32x24 luma.`,
    };
  }

  if (!RENDERER_SHA256_RE.test(rawSha)) {
    return {
      allowed: false,
      resolvedSha256: null,
      source: "rejected",
      reason: "Invalid face-detector SHA-256 pin (must be 64 hex characters).",
    };
  }

  if (catalogPin.verifiedUpstreamPin && rawSha === catalogPin.sha256.toLowerCase()) {
    return {
      allowed: true,
      resolvedSha256: rawSha,
      source: "verified-upstream-pin",
      reason: `Matched verified upstream SHA-256 pin for "${catalogPin.id}".`,
    };
  }

  return {
    allowed: true,
    resolvedSha256: rawSha,
    source: "byo-explicit-sha256",
    reason: `Using explicit user-pinned BYO ONNX SHA-256 for "${catalogPin.id}".`,
  };
}

/** Pure priority resolver for webcam hard-stop guardrails. */
export function resolveWebcamHardStopReason(
  state: HologramWebcamGuardState,
): HologramWebcamHardStopReason {
  if (state.handsOff) return "hands-off";
  if (state.screenLocked) return "screen-locked";
  if (state.gameMode) return "game-mode";
  if (state.hidden) return "hidden";
  if (state.resourcePressure) return "resource-pressure";
  return null;
}

function hardStopDetail(reason: Exclude<HologramWebcamHardStopReason, null>): string {
  switch (reason) {
    case "hands-off":
      return "Webcam head tracking hard-stopped: Hands-Off mode is active (RAM buffers zeroed).";
    case "screen-locked":
      return "Webcam head tracking hard-stopped: screen is locked (RAM buffers zeroed).";
    case "game-mode":
      return "Webcam head tracking hard-stopped: Game Mode is active (RAM buffers zeroed).";
    case "hidden":
      return "Webcam head tracking hard-stopped: stage window is hidden (RAM buffers zeroed).";
    case "resource-pressure":
      return "Webcam head tracking hard-stopped: ResourceGovernor pressure active (RAM buffers zeroed).";
  }
}

export class HologramWebcamDriver {
  private readonly options: HologramWebcamDriverOptions;
  private readonly guards: HologramWebcamGuardState = {
    handsOff: false,
    gameMode: false,
    screenLocked: false,
    hidden: false,
    resourcePressure: false,
  };

  private enabled = false;
  private running = false;
  private disposed = false;
  private mode: FaceTrackerMode | "off" = "off";
  private weightsVerified = false;
  private faceDetected = false;
  private present = false;
  private headPose: HeadPose = { ...NEUTRAL_HEAD_POSE };
  private lastResult: FaceTrackingResult | null = null;
  private detail = "Off (default-OFF — RAM-only Renderer WebWorker, zero IPC frames).";
  private frameCounter = 0;

  private worker: WebcamWorkerPortLike | null = null;
  private inlineEngine: WebcamFaceDetectorEngine | null = null;
  private pendingResultResolvers = new Map<number, (result: FaceTrackingResult) => void>();

  private mediaStream: MediaStream | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private captureTimer: ReturnType<typeof setInterval> | null = null;
  private captureRgbaScratch: Uint8Array | null = null;
  private visibilityCleanup: (() => void) | null = null;

  private readonly resultListeners = new Set<(result: FaceTrackingResult) => void>();
  private readonly statusListeners = new Set<(status: HologramWebcamDriverStatus) => void>();

  constructor(options: HologramWebcamDriverOptions = {}) {
    this.options = options;
    if (options.onTrackingResult) this.resultListeners.add(options.onTrackingResult);
    if (options.onStatusChange) this.statusListeners.add(options.onStatusChange);
    this.attachVisibilityListener();
  }

  getStatus(): HologramWebcamDriverStatus {
    const pausedReason = this.enabled ? resolveWebcamHardStopReason(this.guards) : null;
    return {
      enabled: this.enabled,
      running: this.running,
      mode: this.running ? this.mode : "off",
      pausedReason,
      faceDetected: this.running && this.faceDetected,
      present: this.running && this.present,
      weightsVerified: this.weightsVerified,
      headPose: { ...this.headPose },
      detail: this.detail,
    };
  }

  getHeadPose(): HeadPose {
    return { ...this.headPose };
  }

  getLastResult(): FaceTrackingResult | null {
    return this.lastResult
      ? {
          ...this.lastResult,
          headPose: { ...this.lastResult.headPose },
          box: this.lastResult.box ? { ...this.lastResult.box } : null,
        }
      : null;
  }

  getZeroingAudit(): BufferZeroingAudit | null {
    return this.inlineEngine ? this.inlineEngine.getZeroingAudit() : null;
  }

  onResult(listener: (result: FaceTrackingResult) => void): () => void {
    this.resultListeners.add(listener);
    return () => {
      this.resultListeners.delete(listener);
    };
  }

  onStatusChange(listener: (status: HologramWebcamDriverStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /**
   * Computes a Kooima off-axis projection camera directly from this driver's latest
   * RAM-only head pose (or neutral `(0, 0, 0)` when stopped / hard-paused).
   */
  computeCamera(input: Omit<OffAxisCameraInput, "head">): OffAxisCameraResult {
    return computeOffAxisCamera({
      ...input,
      head: this.running && this.present ? this.headPose : NEUTRAL_HEAD_POSE,
    });
  }

  /**
   * Updates one or more hard-stop guard flags (`handsOff`, `gameMode`, `screenLocked`,
   * `hidden`, `resourcePressure`). Any `true` flag immediately stops capture and zeroes RAM buffers.
   */
  async setGuardState(patch: Partial<HologramWebcamGuardState>): Promise<HologramWebcamHardStopReason> {
    if (patch.handsOff !== undefined) this.guards.handsOff = patch.handsOff;
    if (patch.gameMode !== undefined) this.guards.gameMode = patch.gameMode;
    if (patch.screenLocked !== undefined) this.guards.screenLocked = patch.screenLocked;
    if (patch.hidden !== undefined) this.guards.hidden = patch.hidden;
    if (patch.resourcePressure !== undefined) this.guards.resourcePressure = patch.resourcePressure;

    const reason = resolveWebcamHardStopReason(this.guards);
    if (reason !== null) {
      await this.haltCaptureAndZeroBuffers(hardStopDetail(reason));
      this.emitStatus();
    } else if (this.enabled && !this.running && !this.disposed) {
      await this.startBackend();
    }
    return reason;
  }

  /**
   * Opt-in start (`enabled: true`). Respects all hard-stop guards; if any guard is active,
   * stays cleanly paused with zero camera access and zero allocated pixel buffers.
   */
  async start(override?: {
    onnxConsentGranted?: boolean;
    onnxWeights?: ArrayBuffer;
    expectedSha256?: string;
    modelId?: FaceDetectorArchitecture;
    openCameraStream?: boolean;
  }): Promise<boolean> {
    if (this.disposed) return false;
    this.enabled = true;
    if (override?.onnxConsentGranted !== undefined) {
      this.options.onnxConsentGranted = override.onnxConsentGranted;
    }
    if (override?.onnxWeights !== undefined) {
      this.options.onnxWeights = override.onnxWeights;
    }
    if (override?.expectedSha256 !== undefined) {
      this.options.expectedSha256 = override.expectedSha256;
    }
    if (override?.modelId !== undefined) {
      this.options.modelId = override.modelId;
    }

    const hardStop = resolveWebcamHardStopReason(this.guards);
    if (hardStop !== null) {
      await this.haltCaptureAndZeroBuffers(hardStopDetail(hardStop));
      this.emitStatus();
      return false;
    }

    const ok = await this.startBackend();
    if (ok && override?.openCameraStream) {
      await this.startCameraCaptureLoop();
    }
    return ok;
  }

  /** Stops webcam head tracking, releases tracks, and zeroes all RAM frame/tensor buffers. */
  async stop(): Promise<void> {
    this.enabled = false;
    await this.haltCaptureAndZeroBuffers(
      "Off (default-OFF — RAM-only Renderer WebWorker, zero IPC frames).",
    );
    this.emitStatus();
  }

  /** Permanently disposes worker/engine, removes visibility listeners, and zeroes all RAM buffers. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.enabled = false;
    if (this.visibilityCleanup) {
      this.visibilityCleanup();
      this.visibilityCleanup = null;
    }
    await this.haltCaptureAndZeroBuffers("Disposed (RAM buffers zeroed).");
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // already terminated
      }
      this.worker = null;
    }
    if (this.inlineEngine) {
      await this.inlineEngine.stop(true);
      this.inlineEngine = null;
    }
    this.emitStatus();
    this.resultListeners.clear();
    this.statusListeners.clear();
  }

  /**
   * Feeds a raw RGBA frame into the volatile-RAM WebWorker (or inline worker engine) and
   * zeroes the caller's RGBA buffer immediately once transferred/processed.
   * Refuses immediately when stopped or under any hard-stop guardrail.
   */
  async feedRgbaFrame(
    rgba: Uint8Array | Uint8ClampedArray,
    width: number,
    height: number,
    timestampMs = Date.now(),
  ): Promise<FaceTrackingResult | null> {
    if (!this.running || this.disposed || resolveWebcamHardStopReason(this.guards) !== null) {
      rgba.fill(0);
      return null;
    }
    const frameId = ++this.frameCounter;
    // Copy into an isolated ArrayBuffer and immediately zero the caller buffer so raw RGB never lingers.
    const copy = new Uint8Array(rgba.byteLength);
    copy.set(rgba);
    rgba.fill(0);

    const request: WebcamFaceWorkerRequest = {
      type: "frame",
      frameId,
      width,
      height,
      timestampMs,
      rgba: copy.buffer,
    };
    return this.dispatchFrameRequest(request, [copy.buffer]);
  }

  /**
   * Feeds a `32x24` grayscale luma frame directly into the RAM-only worker engine
   * (zeroing the input buffer immediately after processing).
   */
  async feedLumaFrame(
    luma: Uint8Array,
    width: number,
    height: number,
    timestampMs = Date.now(),
  ): Promise<FaceTrackingResult | null> {
    if (!this.running || this.disposed || resolveWebcamHardStopReason(this.guards) !== null) {
      luma.fill(0);
      return null;
    }
    const frameId = ++this.frameCounter;
    const copy = new Uint8Array(luma.byteLength);
    copy.set(luma);
    luma.fill(0);

    const request: WebcamFaceWorkerRequest = {
      type: "frame",
      frameId,
      width,
      height,
      timestampMs,
      luma: copy.buffer,
    };
    return this.dispatchFrameRequest(request, [copy.buffer]);
  }

  private async dispatchFrameRequest(
    request: Extract<WebcamFaceWorkerRequest, { type: "frame" }>,
    transfer: Transferable[],
  ): Promise<FaceTrackingResult | null> {
    if (this.worker) {
      const worker = this.worker;
      const result = await new Promise<FaceTrackingResult | null>((resolve) => {
        const timeout = setTimeout(() => {
          this.pendingResultResolvers.delete(request.frameId);
          resolve(null);
        }, 2000);
        this.pendingResultResolvers.set(request.frameId, (res) => {
          clearTimeout(timeout);
          resolve(res);
        });
        worker.postMessage(request, transfer);
      });
      if (result) this.applyResult(result);
      return result;
    }

    if (this.inlineEngine) {
      const result = await this.inlineEngine.processFrame(request);
      this.applyResult(result);
      return result;
    }
    return null;
  }

  private applyResult(result: FaceTrackingResult): void {
    if (!this.running || this.disposed) return;
    this.mode = result.mode;
    this.faceDetected = result.faceDetected;
    this.present = result.present;
    this.headPose = clampHeadPose(result.headPose);
    this.lastResult = result;
    for (const listener of this.resultListeners) {
      try {
        listener(result);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  private async startBackend(): Promise<boolean> {
    if (this.disposed) return false;
    const modelId = this.options.modelId ?? "ultraface-rfb-320";
    const pinCheck =
      this.options.onnxConsentGranted === true && this.options.onnxWeights
        ? verifyFaceDetectorPinForRenderer({
            modelId,
            expectedSha256: this.options.expectedSha256,
          })
        : null;
    if (pinCheck && !pinCheck.allowed && this.options.onnxWeights) {
      // Zero rejected weight copy and fall back cleanly to 32x24 luma without invoking ONNX.
      new Uint8Array(this.options.onnxWeights).fill(0);
    }
    const initMsg: WebcamFaceWorkerRequest = {
      type: "init",
      modelId,
      expectedSha256:
        pinCheck && pinCheck.allowed
          ? (pinCheck.resolvedSha256 ?? this.options.expectedSha256)
          : undefined,
      consentGranted:
        this.options.onnxConsentGranted === true && (!pinCheck || pinCheck.allowed),
      weights:
        this.options.onnxWeights && (!pinCheck || pinCheck.allowed)
          ? this.options.onnxWeights.slice(0)
          : undefined,
      awayTimeoutMs: this.options.awayTimeoutMs,
      presentConfirmMs: this.options.presentConfirmMs,
    };

    if (this.options.createWorker) {
      if (!this.worker) {
        this.worker = this.options.createWorker();
        this.worker.onmessage = (event) => {
          const msg = event.data;
          if (!msg) return;
          if (msg.type === "result") {
            const resolver = this.pendingResultResolvers.get(msg.frameId);
            if (resolver) {
              this.pendingResultResolvers.delete(msg.frameId);
              resolver(msg);
            } else {
              this.applyResult(msg);
            }
          }
        };
      }
      const worker = this.worker;
      const ready = await new Promise<
        Extract<WebcamFaceWorkerResponse, { type: "ready" }> | null
      >((resolve) => {
        const prevHandler = worker.onmessage;
        const timeout = setTimeout(() => {
          worker.onmessage = prevHandler;
          resolve(null);
        }, 3000);
        worker.onmessage = (event) => {
          if (event.data?.type === "ready") {
            clearTimeout(timeout);
            worker.onmessage = prevHandler;
            resolve(event.data);
          } else {
            prevHandler?.(event);
          }
        };
        const transfer = initMsg.weights ? [initMsg.weights] : [];
        worker.postMessage(initMsg, transfer);
      });
      if (!ready) return false;
      this.mode = ready.mode;
      this.weightsVerified = ready.weightsVerified;
      this.detail = ready.reason;
      this.running = true;
      this.emitStatus();
      return true;
    }

    if (!this.inlineEngine) {
      this.inlineEngine = new WebcamFaceDetectorEngine({
        createOnnxSession: this.options.createOnnxSession,
        awayTimeoutMs: this.options.awayTimeoutMs,
        presentConfirmMs: this.options.presentConfirmMs,
      });
    }
    const ready = await this.inlineEngine.init(initMsg);
    this.mode = ready.mode;
    this.weightsVerified = ready.weightsVerified;
    this.detail = ready.reason;
    this.running = true;
    this.emitStatus();
    return true;
  }

  private async startCameraCaptureLoop(): Promise<void> {
    if (
      !this.running ||
      this.disposed ||
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof document === "undefined"
    ) {
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 320 }, height: { ideal: 240 }, facingMode: "user" },
        audio: false,
      });
      if (!this.running || this.disposed || resolveWebcamHardStopReason(this.guards) !== null) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      this.mediaStream = stream;
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      this.videoEl = video;
      void video.play?.().catch(() => undefined);

      const sampleW = this.mode === "onnx" ? 320 : 32;
      const sampleH = this.mode === "onnx" ? 240 : 24;
      const canvas = document.createElement("canvas");
      canvas.width = sampleW;
      canvas.height = sampleH;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const scratch = new Uint8Array(sampleW * sampleH * 4);
      this.captureRgbaScratch = scratch;

      const intervalMs = Math.max(50, Math.min(500, this.options.pollIntervalMs ?? 100));
      this.captureTimer = setInterval(() => {
        if (!this.running || this.disposed || !ctx || video.readyState < 2) return;
        ctx.drawImage(video, 0, 0, sampleW, sampleH);
        const imageData = ctx.getImageData(0, 0, sampleW, sampleH);
        scratch.set(imageData.data.subarray(0, scratch.length));
        imageData.data.fill(0);
        void this.feedRgbaFrame(scratch, sampleW, sampleH, Date.now());
      }, intervalMs);
    } catch {
      // Camera unavailable or denied; stay cleanly inactive without crashing.
    }
  }

  private async haltCaptureAndZeroBuffers(detail: string): Promise<void> {
    this.running = false;
    this.faceDetected = false;
    this.present = false;
    this.headPose = { ...NEUTRAL_HEAD_POSE };
    this.lastResult = null;
    this.detail = detail;

    if (this.captureTimer !== null) {
      clearInterval(this.captureTimer);
      this.captureTimer = null;
    }
    if (this.videoEl) {
      try {
        this.videoEl.pause();
        this.videoEl.srcObject = null;
      } catch {
        // ignore
      }
      this.videoEl = null;
    }
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      this.mediaStream = null;
    }
    if (this.captureRgbaScratch) {
      this.captureRgbaScratch.fill(0);
      this.captureRgbaScratch = null;
    }
    for (const resolve of this.pendingResultResolvers.values()) {
      resolve({
        frameId: 0,
        timestampMs: Date.now(),
        mode: "luma-fallback",
        faceDetected: false,
        present: false,
        presenceAction: "none",
        confidence: 0,
        headPose: { ...NEUTRAL_HEAD_POSE },
        box: null,
        zSource: "none",
      });
    }
    this.pendingResultResolvers.clear();

    if (this.worker) {
      try {
        this.worker.postMessage({ type: "stop" });
      } catch {
        // ignore
      }
    }
    if (this.inlineEngine) {
      await this.inlineEngine.stop(false);
    }
  }

  private attachVisibilityListener(): void {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    if (document.visibilityState === "hidden") {
      this.guards.hidden = true;
    }
    const onVisibility = (): void => {
      const hidden = document.visibilityState === "hidden";
      void this.setGuardState({ hidden });
    };
    document.addEventListener("visibilitychange", onVisibility);
    this.visibilityCleanup = () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }

  private emitStatus(): void {
    const status = this.getStatus();
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch {
        // Isolate status listener failures.
      }
    }
  }
}
