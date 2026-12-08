import {
  clampHeadPose,
  HeadPoseEstimator,
  NEUTRAL_HEAD_POSE,
  type HeadPose,
} from "../../shared/hologramCamera.ts";
import { PresenceTracker } from "../../shared/spatialStage.ts";

/**
 * Sandboxed Renderer WebWorker — RAM-Only ONNX Webcam Face Detection & Head-Pose Estimator (`A-6`).
 *
 * Security & privacy invariants:
 * 1. Runs strictly inside the Chromium renderer WebWorker in volatile RAM.
 * 2. ZERO raw RGB/RGBA frames ever cross Electron IPC to main or daemon, and zero frames touch disk.
 * 3. Opt-in ONNX weights MUST match their pinned SHA-256 digest before session creation (`default-OFF`).
 * 4. Every transient `Uint8Array`, `Uint8ClampedArray`, and `Float32Array` buffer is explicitly
 *    overwritten with `.fill(0)` after frame processing and on `stop()` / `dispose()`.
 * 5. When ONNX weights are absent or not consented, falls back cleanly to `32x24` grayscale luma
 *    tracking (`HeadPoseEstimator` + `PresenceTracker`) with zero network downloads.
 */

export type FaceTrackerMode = "onnx" | "luma-fallback";
export type FaceDetectorArchitecture = "ultraface-rfb-320" | "blazeface-short-range";

export interface NormalizedPoint2D {
  /** Normalized image X in `[0, 1]` (0 = left, 1 = right of raw camera image). */
  x: number;
  /** Normalized image Y in `[0, 1]` (0 = top, 1 = bottom of raw camera image). */
  y: number;
}

export interface NormalizedFaceBox {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
  confidence: number;
  leftEye?: NormalizedPoint2D | null;
  rightEye?: NormalizedPoint2D | null;
}

export interface OnnxTensorLike {
  readonly data: Float32Array;
  readonly dims: readonly number[];
}

export interface OnnxSessionLike {
  run(
    feeds: Readonly<Record<string, OnnxTensorLike>>,
  ): Promise<Readonly<Record<string, OnnxTensorLike>>>;
  release?(): Promise<void> | void;
}

export type OnnxSessionFactory = (
  weights: Uint8Array,
  architecture: FaceDetectorArchitecture,
) => Promise<OnnxSessionLike>;

export interface WebcamFaceWorkerInitMessage {
  type: "init";
  modelId?: FaceDetectorArchitecture;
  /** Pinned 64-hex SHA-256 digest from `OPT_IN_FACE_DETECTOR_PINS`. */
  expectedSha256?: string;
  /** Explicit user opt-in consent required before instantiating ONNX weights. */
  consentGranted?: boolean;
  /** Verified local model bytes transferred into worker RAM (optional; falls back to luma if omitted). */
  weights?: ArrayBuffer;
  inputWidth?: number;
  inputHeight?: number;
  awayTimeoutMs?: number;
  presentConfirmMs?: number;
}

export interface WebcamFaceWorkerFrameMessage {
  type: "frame";
  frameId: number;
  width: number;
  height: number;
  timestampMs: number;
  /** Optional RGBA bytes transferred zero-copy into the worker; zeroed immediately after inference. */
  rgba?: ArrayBuffer;
  /** Optional `32x24` (or `width*height`) grayscale luma bytes; zeroed immediately after processing. */
  luma?: ArrayBuffer;
}

export interface WebcamFaceWorkerStopMessage {
  type: "stop" | "dispose";
}

export type WebcamFaceWorkerRequest =
  | WebcamFaceWorkerInitMessage
  | WebcamFaceWorkerFrameMessage
  | WebcamFaceWorkerStopMessage;

export interface FaceTrackingResult {
  frameId: number;
  timestampMs: number;
  mode: FaceTrackerMode;
  faceDetected: boolean;
  present: boolean;
  presenceAction: "wake" | "sleep" | "none";
  confidence: number;
  headPose: HeadPose;
  box: NormalizedFaceBox | null;
  zSource: "inter-ocular" | "box-width" | "luma-spread" | "none";
}

export type WebcamFaceWorkerResponse =
  | {
      type: "ready";
      mode: FaceTrackerMode;
      modelId: FaceDetectorArchitecture | null;
      weightsVerified: boolean;
      reason: string;
    }
  | ({ type: "result" } & FaceTrackingResult)
  | {
      type: "stopped";
      disposed: boolean;
      zeroedBuffers: number;
      zeroedBytes: number;
    }
  | {
      type: "error";
      message: string;
    };

export interface BufferZeroingAudit {
  zeroedOperations: number;
  zeroedBytesTotal: number;
  activeAllocatedBuffers: number;
  weightsLoaded: boolean;
}

const HEX64_RE = /^[a-f0-9]{64}$/;

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

function roundTo(v: number, digits: number): number {
  const f = 10 ** digits;
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

/** Computes lowercase hex SHA-256 of an in-RAM buffer via WebCrypto (`crypto.subtle`). */
export async function computeSha256HexWebCrypto(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("WebCrypto SubtleCrypto is unavailable for SHA-256 verification.");
  }
  const view =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes
      : bytes.slice();
  const digestBuf = await subtle.digest("SHA-256", view as BufferSource);
  const digestArr = new Uint8Array(digestBuf);
  let hex = "";
  for (let i = 0; i < digestArr.length; i += 1) {
    hex += (digestArr[i] ?? 0).toString(16).padStart(2, "0");
  }
  digestArr.fill(0);
  return hex;
}

/** Verifies ONNX weights in volatile RAM against a pinned 64-hex SHA-256 digest. */
export async function verifyPinnedWeightsSha256(
  bytes: Uint8Array,
  expectedSha256: string,
): Promise<{ ok: boolean; actual: string }> {
  const cleanExpected = expectedSha256.trim().toLowerCase();
  if (!HEX64_RE.test(cleanExpected) || bytes.byteLength === 0) {
    return { ok: false, actual: "" };
  }
  const actual = await computeSha256HexWebCrypto(bytes);
  if (actual.length !== cleanExpected.length) {
    return { ok: false, actual };
  }
  let diff = 0;
  for (let i = 0; i < actual.length; i += 1) {
    diff |= actual.charCodeAt(i) ^ cleanExpected.charCodeAt(i);
  }
  return { ok: diff === 0, actual };
}

/**
 * Downsamples an RGBA frame into an NCHW `Float32Array` normalized as `(rgb - 127) / 128`
 * strictly into caller-provided `target` RAM buffer (zero allocations per frame).
 */
export function fillFaceDetectorInputTensor(
  rgba: Uint8Array | Uint8ClampedArray,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
  target: Float32Array,
): void {
  const plane = dstWidth * dstHeight;
  if (target.length < plane * 3 || srcWidth <= 0 || srcHeight <= 0 || plane <= 0) return;

  for (let dy = 0; dy < dstHeight; dy += 1) {
    const sy = Math.min(srcHeight - 1, Math.floor(((dy + 0.5) * srcHeight) / dstHeight));
    for (let dx = 0; dx < dstWidth; dx += 1) {
      const sx = Math.min(srcWidth - 1, Math.floor(((dx + 0.5) * srcWidth) / dstWidth));
      const srcIdx = (sy * srcWidth + sx) * 4;
      const dstIdx = dy * dstWidth + dx;
      target[dstIdx] = ((rgba[srcIdx] ?? 0) - 127) / 128;
      target[plane + dstIdx] = ((rgba[srcIdx + 1] ?? 0) - 127) / 128;
      target[plane * 2 + dstIdx] = ((rgba[srcIdx + 2] ?? 0) - 127) / 128;
    }
  }
}

/** Downsamples an RGBA frame into a `32x24` grayscale luma `Uint8Array` in volatile RAM. */
export function downsampleRgbaToLuma(
  rgba: Uint8Array | Uint8ClampedArray,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
  target: Uint8Array,
): void {
  if (target.length < dstWidth * dstHeight || srcWidth <= 0 || srcHeight <= 0) return;
  for (let dy = 0; dy < dstHeight; dy += 1) {
    const sy = Math.min(srcHeight - 1, Math.floor(((dy + 0.5) * srcHeight) / dstHeight));
    for (let dx = 0; dx < dstWidth; dx += 1) {
      const sx = Math.min(srcWidth - 1, Math.floor(((dx + 0.5) * srcWidth) / dstWidth));
      const srcIdx = (sy * srcWidth + sx) * 4;
      const r = rgba[srcIdx] ?? 0;
      const g = rgba[srcIdx + 1] ?? 0;
      const b = rgba[srcIdx + 2] ?? 0;
      target[dy * dstWidth + dx] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    }
  }
}

function boxIou(a: NormalizedFaceBox, b: NormalizedFaceBox): number {
  const ix1 = Math.max(a.xMin, b.xMin);
  const iy1 = Math.max(a.yMin, b.yMin);
  const ix2 = Math.min(a.xMax, b.xMax);
  const iy2 = Math.min(a.yMax, b.yMax);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a.xMax - a.xMin) * Math.max(0, a.yMax - a.yMin);
  const areaB = Math.max(0, b.xMax - b.xMin) * Math.max(0, b.yMax - b.yMin);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Decodes UltraFace (`scores [1, N, 2]`, `boxes [1, N, 4]`) or BlazeFace (`scores`, `boxes`,
 * optional `keypoints [1, N, 12]`) ONNX output tensors and returns the highest-priority primary face.
 */
export function decodePrimaryFaceBox(
  outputs: Readonly<Record<string, OnnxTensorLike>>,
  scoreThreshold = 0.65,
  iouThreshold = 0.35,
): NormalizedFaceBox | null {
  const scoresTensor = outputs["scores"] ?? outputs["confidences"] ?? outputs["logits"];
  const boxesTensor = outputs["boxes"] ?? outputs["regressors"];
  if (!scoresTensor || !boxesTensor) return null;

  const scores = scoresTensor.data;
  const boxes = boxesTensor.data;
  const keypoints = outputs["keypoints"]?.data ?? null;

  const boxCount = Math.floor(boxes.length / 4);
  if (boxCount <= 0) return null;
  const scoreStride = scores.length >= boxCount * 2 ? 2 : 1;

  const candidates: NormalizedFaceBox[] = [];
  for (let i = 0; i < boxCount; i += 1) {
    const confidence =
      scoreStride === 2 ? (scores[i * 2 + 1] ?? 0) : (scores[i] ?? 0);
    if (!Number.isFinite(confidence) || confidence < scoreThreshold) continue;

    const xMin = clamp(boxes[i * 4] ?? 0, 0, 1);
    const yMin = clamp(boxes[i * 4 + 1] ?? 0, 0, 1);
    const xMax = clamp(boxes[i * 4 + 2] ?? 0, 0, 1);
    const yMax = clamp(boxes[i * 4 + 3] ?? 0, 0, 1);
    const bw = xMax - xMin;
    const bh = yMax - yMin;
    if (bw < 0.03 || bh < 0.03 || bw > 0.98 || bh > 0.98) continue;

    let leftEye: NormalizedPoint2D | null = null;
    let rightEye: NormalizedPoint2D | null = null;
    if (keypoints && keypoints.length >= (i + 1) * 4) {
      const kpStride = keypoints.length >= boxCount * 12 ? 12 : 4;
      const base = i * kpStride;
      const lx = keypoints[base];
      const ly = keypoints[base + 1];
      const rx = keypoints[base + 2];
      const ry = keypoints[base + 3];
      if (
        typeof lx === "number" &&
        typeof ly === "number" &&
        typeof rx === "number" &&
        typeof ry === "number" &&
        Number.isFinite(lx) &&
        Number.isFinite(ly) &&
        Number.isFinite(rx) &&
        Number.isFinite(ry)
      ) {
        leftEye = { x: clamp(lx, 0, 1), y: clamp(ly, 0, 1) };
        rightEye = { x: clamp(rx, 0, 1), y: clamp(ry, 0, 1) };
      }
    }

    candidates.push({
      xMin,
      yMin,
      xMax,
      yMax,
      confidence,
      ...(leftEye && rightEye ? { leftEye, rightEye } : {}),
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.confidence - a.confidence);

  // Greedy NMS
  const kept: NormalizedFaceBox[] = [];
  for (const cand of candidates) {
    if (kept.every((k) => boxIou(k, cand) < iouThreshold)) {
      kept.push(cand);
    }
  }

  // Prefer the closest/most prominent primary viewer face (area * confidence).
  let best = kept[0] ?? null;
  let bestScore = -1;
  for (const box of kept) {
    const area = (box.xMax - box.xMin) * (box.yMax - box.yMin);
    const metric = Math.sqrt(Math.max(0.0001, area)) * box.confidence;
    if (metric > bestScore) {
      bestScore = metric;
      best = box;
    }
  }
  return best;
}

/**
 * Converts a normalized detected face box (+ optional inter-ocular eye landmarks)
 * into a mirrored normalized `HeadPose` in `[-1, 1]^3` for `computeOffAxisCamera()`.
 */
export function faceBoxToHeadPose(
  box: NormalizedFaceBox,
  calibration: {
    baselineBoxWidth?: number;
    baselineInterOcular?: number;
  } = {},
): { pose: HeadPose; zSource: "inter-ocular" | "box-width"; rawDepthMetric: number } {
  const cx = (box.xMin + box.xMax) * 0.5;
  const cy = (box.yMin + box.yMax) * 0.5;

  // Mirror X so viewer leaning viewer-right (camera-left, cx < 0.5) yields positive headX (+1).
  const headX = clamp(-(cx * 2 - 1), -1, 1);
  // Upward head motion (cy < 0.5) yields positive headY (+1).
  const headY = clamp(1 - cy * 2, -1, 1);

  const hasEyes =
    box.leftEye !== null &&
    box.leftEye !== undefined &&
    box.rightEye !== null &&
    box.rightEye !== undefined;

  if (hasEyes && box.leftEye && box.rightEye) {
    const iod = Math.hypot(box.rightEye.x - box.leftEye.x, box.rightEye.y - box.leftEye.y);
    const baseline = clamp(calibration.baselineInterOcular ?? 0.11, 0.04, 0.35);
    const headZ = clamp((iod - baseline) / (baseline * 0.55), -1, 1);
    return {
      pose: clampHeadPose({
        headX: roundTo(headX, 4),
        headY: roundTo(headY, 4),
        headZ: roundTo(headZ, 4),
      }),
      zSource: "inter-ocular",
      rawDepthMetric: iod,
    };
  }

  const bw = Math.max(0.02, box.xMax - box.xMin);
  const bh = Math.max(0.02, box.yMax - box.yMin);
  const geomWidth = Math.sqrt(bw * bh);
  const baseline = clamp(calibration.baselineBoxWidth ?? 0.26, 0.08, 0.65);
  const headZ = clamp((geomWidth - baseline) / (baseline * 0.55), -1, 1);
  return {
    pose: clampHeadPose({
      headX: roundTo(headX, 4),
      headY: roundTo(headY, 4),
      headZ: roundTo(headZ, 4),
    }),
    zSource: "box-width",
    rawDepthMetric: geomWidth,
  };
}

/**
 * Face-presence hysteresis state machine (`A-6`):
 * Uses real face presence (NOT raw pixel diff!) so a viewer sitting completely still reading
 * never triggers a 45-second false sleep. Sleeps only after continuous face absence >= `awayTimeoutMs`.
 */
export class FacePresenceHysteresis {
  private _present = false;
  private firstSeenAtMs: number | null = null;
  private lastSeenAtMs: number | null = null;
  private readonly presentConfirmMs: number;
  private readonly awayTimeoutMs: number;

  constructor(options: { presentConfirmMs?: number; awayTimeoutMs?: number } = {}) {
    this.presentConfirmMs = Math.max(0, options.presentConfirmMs ?? 250);
    this.awayTimeoutMs = Math.max(500, options.awayTimeoutMs ?? 45_000);
  }

  get present(): boolean {
    return this._present;
  }

  reset(): void {
    this._present = false;
    this.firstSeenAtMs = null;
    this.lastSeenAtMs = null;
  }

  update(
    faceDetected: boolean,
    nowMs: number,
  ): { present: boolean; action: "wake" | "sleep" | "none" } {
    let action: "wake" | "sleep" | "none" = "none";
    if (faceDetected) {
      this.lastSeenAtMs = nowMs;
      if (this.firstSeenAtMs === null) {
        this.firstSeenAtMs = nowMs;
      }
      if (!this._present && nowMs - this.firstSeenAtMs >= this.presentConfirmMs) {
        this._present = true;
        action = "wake";
      }
    } else {
      this.firstSeenAtMs = null;
      if (
        this._present &&
        this.lastSeenAtMs !== null &&
        nowMs - this.lastSeenAtMs >= this.awayTimeoutMs
      ) {
        this._present = false;
        action = "sleep";
      }
    }
    return { present: this._present, action };
  }
}

export interface WebcamFaceDetectorEngineOptions {
  /** Optional injected ONNX session loader (defaults to optional `onnxruntime-web` if available). */
  createOnnxSession?: OnnxSessionFactory;
  awayTimeoutMs?: number;
  presentConfirmMs?: number;
  scoreThreshold?: number;
  smoothingAlphaXY?: number;
  smoothingAlphaZ?: number;
  deadzoneXY?: number;
  deadzoneZ?: number;
}

/**
 * Core stateful RAM-only webcam head-tracking engine running inside `webcamFaceWorker.ts`
 * (and directly instantiable in unit tests).
 */
export class WebcamFaceDetectorEngine {
  private mode: FaceTrackerMode = "luma-fallback";
  private modelId: FaceDetectorArchitecture | null = null;
  private weightsVerified = false;
  private session: OnnxSessionLike | null = null;
  private inputWidth = 320;
  private inputHeight = 240;

  // All transient pixel/tensor/weight buffers tracked for deterministic `.fill(0)` zeroing.
  private tensorBuffer: Float32Array | null = null;
  private lumaBuffer: Uint8Array | null = null;
  private weightsCopy: Uint8Array | null = null;

  private readonly headPoseFallback = new HeadPoseEstimator();
  private presenceFallback: PresenceTracker;
  private facePresence: FacePresenceHysteresis;

  private smoothedPose: HeadPose = { ...NEUTRAL_HEAD_POSE };
  private baselineBoxWidth = 0.26;
  private baselineInterOcular = 0.11;
  private baselineSamples = 0;

  private readonly createOnnxSession?: OnnxSessionFactory;
  private readonly scoreThreshold: number;
  private readonly alphaXY: number;
  private readonly alphaZ: number;
  private readonly deadzoneXY: number;
  private readonly deadzoneZ: number;

  private zeroedOperations = 0;
  private zeroedBytesTotal = 0;
  private disposed = false;

  constructor(options: WebcamFaceDetectorEngineOptions = {}) {
    this.createOnnxSession = options.createOnnxSession;
    this.scoreThreshold = clamp(options.scoreThreshold ?? 0.65, 0.2, 0.99);
    this.alphaXY = clamp(options.smoothingAlphaXY ?? 0.45, 0.05, 0.95);
    this.alphaZ = clamp(options.smoothingAlphaZ ?? 0.3, 0.05, 0.95);
    this.deadzoneXY = clamp(options.deadzoneXY ?? 0.02, 0, 0.2);
    this.deadzoneZ = clamp(options.deadzoneZ ?? 0.03, 0, 0.25);

    this.presenceFallback = new PresenceTracker({
      enabled: true,
      presentConfirmMs: options.presentConfirmMs ?? 400,
      awayTimeoutMs: options.awayTimeoutMs ?? 45_000,
      motionThreshold: 0.02,
    });
    this.facePresence = new FacePresenceHysteresis({
      presentConfirmMs: options.presentConfirmMs ?? 250,
      awayTimeoutMs: options.awayTimeoutMs ?? 45_000,
    });
  }

  get currentMode(): FaceTrackerMode {
    return this.mode;
  }

  get isWeightsVerified(): boolean {
    return this.weightsVerified;
  }

  getZeroingAudit(): BufferZeroingAudit {
    let activeAllocatedBuffers = 0;
    if (this.tensorBuffer) activeAllocatedBuffers += 1;
    if (this.lumaBuffer) activeAllocatedBuffers += 1;
    if (this.weightsCopy) activeAllocatedBuffers += 1;
    return {
      zeroedOperations: this.zeroedOperations,
      zeroedBytesTotal: this.zeroedBytesTotal,
      activeAllocatedBuffers,
      weightsLoaded: this.session !== null,
    };
  }

  private zeroUint8(buf: Uint8Array | Uint8ClampedArray | null): number {
    if (!buf || buf.byteLength === 0) return 0;
    buf.fill(0);
    this.zeroedOperations += 1;
    this.zeroedBytesTotal += buf.byteLength;
    return buf.byteLength;
  }

  private zeroFloat32(buf: Float32Array | null): number {
    if (!buf || buf.byteLength === 0) return 0;
    buf.fill(0);
    this.zeroedOperations += 1;
    this.zeroedBytesTotal += buf.byteLength;
    return buf.byteLength;
  }

  async init(
    msg: WebcamFaceWorkerInitMessage,
  ): Promise<{
    mode: FaceTrackerMode;
    modelId: FaceDetectorArchitecture | null;
    weightsVerified: boolean;
    reason: string;
  }> {
    await this.stop(false);
    this.disposed = false;

    if (msg.awayTimeoutMs !== undefined || msg.presentConfirmMs !== undefined) {
      this.facePresence = new FacePresenceHysteresis({
        awayTimeoutMs: msg.awayTimeoutMs,
        presentConfirmMs: msg.presentConfirmMs,
      });
      this.presenceFallback = new PresenceTracker({
        enabled: true,
        awayTimeoutMs: msg.awayTimeoutMs,
        presentConfirmMs: msg.presentConfirmMs,
        motionThreshold: 0.02,
      });
    } else {
      this.presenceFallback.setEnabled(true);
    }

    const incomingBytes = msg.weights ? new Uint8Array(msg.weights) : null;
    const arch: FaceDetectorArchitecture = msg.modelId ?? "ultraface-rfb-320";

    if (!msg.consentGranted) {
      if (incomingBytes) this.zeroUint8(incomingBytes);
      this.mode = "luma-fallback";
      this.modelId = null;
      this.weightsVerified = false;
      return {
        mode: "luma-fallback",
        modelId: null,
        weightsVerified: false,
        reason: "ONNX face detector is opt-in (default-OFF); using 32x24 RAM luma fallback.",
      };
    }

    if (!incomingBytes || incomingBytes.byteLength === 0) {
      this.mode = "luma-fallback";
      this.modelId = null;
      this.weightsVerified = false;
      return {
        mode: "luma-fallback",
        modelId: null,
        weightsVerified: false,
        reason: "ONNX face detector weights are not downloaded; using 32x24 RAM luma fallback.",
      };
    }

    if (!msg.expectedSha256) {
      this.zeroUint8(incomingBytes);
      this.mode = "luma-fallback";
      this.modelId = null;
      this.weightsVerified = false;
      return {
        mode: "luma-fallback",
        modelId: null,
        weightsVerified: false,
        reason: "Refused unpinned ONNX weights (missing expected SHA-256); using 32x24 RAM luma fallback.",
      };
    }

    const check = await verifyPinnedWeightsSha256(incomingBytes, msg.expectedSha256);
    if (!check.ok) {
      this.zeroUint8(incomingBytes);
      this.mode = "luma-fallback";
      this.modelId = null;
      this.weightsVerified = false;
      return {
        mode: "luma-fallback",
        modelId: null,
        weightsVerified: false,
        reason: `ONNX face detector SHA-256 mismatch (got ${check.actual || "invalid"}); weights zeroed, falling back to 32x24 luma.`,
      };
    }

    const sessionFactory = this.createOnnxSession;
    if (!sessionFactory) {
      this.zeroUint8(incomingBytes);
      this.mode = "luma-fallback";
      this.modelId = null;
      this.weightsVerified = false;
      return {
        mode: "luma-fallback",
        modelId: null,
        weightsVerified: false,
        reason: "ONNX Runtime Web session backend unavailable; using 32x24 RAM luma fallback.",
      };
    }

    try {
      this.weightsCopy = incomingBytes;
      this.session = await sessionFactory(incomingBytes, arch);
      this.inputWidth = Math.max(64, Math.min(640, msg.inputWidth ?? (arch === "blazeface-short-range" ? 128 : 320)));
      this.inputHeight = Math.max(64, Math.min(480, msg.inputHeight ?? (arch === "blazeface-short-range" ? 128 : 240)));
      this.tensorBuffer = new Float32Array(3 * this.inputWidth * this.inputHeight);
      this.mode = "onnx";
      this.modelId = arch;
      this.weightsVerified = true;
      return {
        mode: "onnx",
        modelId: arch,
        weightsVerified: true,
        reason: `Loaded verified ${arch} ONNX model in volatile WebWorker RAM.`,
      };
    } catch (error) {
      this.zeroUint8(incomingBytes);
      this.weightsCopy = null;
      this.session = null;
      this.mode = "luma-fallback";
      this.modelId = null;
      this.weightsVerified = false;
      return {
        mode: "luma-fallback",
        modelId: null,
        weightsVerified: false,
        reason: `ONNX session init failed (${error instanceof Error ? error.message : String(error)}); using 32x24 RAM luma fallback.`,
      };
    }
  }

  async processFrame(msg: WebcamFaceWorkerFrameMessage): Promise<FaceTrackingResult> {
    if (this.disposed) {
      if (msg.rgba) this.zeroUint8(new Uint8Array(msg.rgba));
      if (msg.luma) this.zeroUint8(new Uint8Array(msg.luma));
      return {
        frameId: msg.frameId,
        timestampMs: msg.timestampMs,
        mode: "luma-fallback",
        faceDetected: false,
        present: false,
        presenceAction: "none",
        confidence: 0,
        headPose: { ...NEUTRAL_HEAD_POSE },
        box: null,
        zSource: "none",
      };
    }

    const rgbaView = msg.rgba ? new Uint8Array(msg.rgba) : null;
    const lumaInputView = msg.luma ? new Uint8Array(msg.luma) : null;

    try {
      if (this.mode === "onnx" && this.session && rgbaView && this.tensorBuffer) {
        fillFaceDetectorInputTensor(
          rgbaView,
          msg.width,
          msg.height,
          this.inputWidth,
          this.inputHeight,
          this.tensorBuffer,
        );
        const outputs = await this.session.run({
          input: {
            data: this.tensorBuffer,
            dims: [1, 3, this.inputHeight, this.inputWidth],
          },
        });
        // Zero input tensor immediately after inference so pixel values never linger in RAM.
        this.zeroFloat32(this.tensorBuffer);

        const box = decodePrimaryFaceBox(outputs, this.scoreThreshold);
        const presence = this.facePresence.update(box !== null, msg.timestampMs);

        if (box) {
          const raw = faceBoxToHeadPose(box, {
            baselineBoxWidth: this.baselineBoxWidth,
            baselineInterOcular: this.baselineInterOcular,
          });
          // Calibrate neutral baseline Z slowly over the first 6 centered samples.
          if (
            this.baselineSamples < 6 &&
            Math.abs(raw.pose.headX) < 0.35 &&
            Math.abs(raw.pose.headY) < 0.35
          ) {
            const blend = 1 / (this.baselineSamples + 2);
            if (raw.zSource === "inter-ocular") {
              this.baselineInterOcular += (raw.rawDepthMetric - this.baselineInterOcular) * blend;
            } else {
              this.baselineBoxWidth += (raw.rawDepthMetric - this.baselineBoxWidth) * blend;
            }
            this.baselineSamples += 1;
          }
          this.applySmoothedPose(raw.pose);
          return {
            frameId: msg.frameId,
            timestampMs: msg.timestampMs,
            mode: "onnx",
            faceDetected: true,
            present: presence.present,
            presenceAction: presence.action,
            confidence: roundTo(box.confidence, 4),
            headPose: { ...this.smoothedPose },
            box,
            zSource: raw.zSource,
          };
        }

        // Face momentarily absent: decay gently once absent/sleeping; keep calm pose while present.
        if (!presence.present) {
          this.decayPoseTowardNeutral(0.75);
        }
        return {
          frameId: msg.frameId,
          timestampMs: msg.timestampMs,
          mode: "onnx",
          faceDetected: false,
          present: presence.present,
          presenceAction: presence.action,
          confidence: 0,
          headPose: { ...this.smoothedPose },
          box: null,
          zSource: "none",
        };
      }

      // Fallback path: 32x24 RAM-only luma processing (no ONNX weights required).
      const lumaW = lumaInputView ? msg.width : 32;
      const lumaH = lumaInputView ? msg.height : 24;
      const needed = lumaW * lumaH;
      if (!this.lumaBuffer || this.lumaBuffer.length !== needed) {
        this.zeroUint8(this.lumaBuffer);
        this.lumaBuffer = new Uint8Array(needed);
      }
      if (lumaInputView) {
        this.lumaBuffer.set(lumaInputView.subarray(0, needed));
      } else if (rgbaView) {
        downsampleRgbaToLuma(rgbaView, msg.width, msg.height, lumaW, lumaH, this.lumaBuffer);
      } else {
        this.lumaBuffer.fill(0);
      }

      this.presenceFallback.setEnabled(true);
      const update = this.presenceFallback.processFrame(
        this.lumaBuffer,
        lumaW,
        lumaH,
        msg.timestampMs,
      );
      const pose = this.headPoseFallback.processFrame(this.lumaBuffer, lumaW, lumaH, {
        present: update.present,
        motionScore: update.motionScore,
        gazeTarget: update.gazeTarget,
      });
      this.zeroUint8(this.lumaBuffer);
      this.smoothedPose = { ...pose };

      return {
        frameId: msg.frameId,
        timestampMs: msg.timestampMs,
        mode: "luma-fallback",
        faceDetected: update.present,
        present: update.present,
        presenceAction: update.action,
        confidence: update.present ? 0.5 : 0,
        headPose: { ...pose },
        box: null,
        zSource: update.present ? "luma-spread" : "none",
      };
    } finally {
      // Strictly zero every caller-transferred pixel buffer immediately after processing.
      if (rgbaView) this.zeroUint8(rgbaView);
      if (lumaInputView) this.zeroUint8(lumaInputView);
    }
  }

  /** Stops tracking, releases any ONNX session, and zeroes all RAM pixel/tensor/weight buffers. */
  async stop(dispose = false): Promise<{ zeroedBuffers: number; zeroedBytes: number }> {
    let zeroedBuffers = 0;
    let zeroedBytes = 0;

    if (this.tensorBuffer) {
      zeroedBytes += this.zeroFloat32(this.tensorBuffer);
      zeroedBuffers += 1;
      this.tensorBuffer = null;
    }
    if (this.lumaBuffer) {
      zeroedBytes += this.zeroUint8(this.lumaBuffer);
      zeroedBuffers += 1;
      this.lumaBuffer = null;
    }
    if (this.weightsCopy) {
      zeroedBytes += this.zeroUint8(this.weightsCopy);
      zeroedBuffers += 1;
      this.weightsCopy = null;
    }
    if (this.session) {
      const s = this.session;
      this.session = null;
      try {
        await s.release?.();
      } catch {
        // Ignore ONNX session cleanup errors during shutdown.
      }
    }

    this.headPoseFallback.reset();
    this.presenceFallback.setEnabled(false);
    this.facePresence.reset();
    this.smoothedPose = { ...NEUTRAL_HEAD_POSE };
    this.baselineSamples = 0;
    this.mode = "luma-fallback";
    this.modelId = null;
    this.weightsVerified = false;
    if (dispose) this.disposed = true;
    return { zeroedBuffers, zeroedBytes };
  }

  private applySmoothedPose(next: HeadPose): void {
    if (Math.abs(next.headX - this.smoothedPose.headX) > this.deadzoneXY) {
      this.smoothedPose.headX = roundTo(
        clamp(this.smoothedPose.headX + (next.headX - this.smoothedPose.headX) * this.alphaXY, -1, 1),
        4,
      );
    }
    if (Math.abs(next.headY - this.smoothedPose.headY) > this.deadzoneXY) {
      this.smoothedPose.headY = roundTo(
        clamp(this.smoothedPose.headY + (next.headY - this.smoothedPose.headY) * this.alphaXY, -1, 1),
        4,
      );
    }
    if (Math.abs(next.headZ - this.smoothedPose.headZ) > this.deadzoneZ) {
      this.smoothedPose.headZ = roundTo(
        clamp(this.smoothedPose.headZ + (next.headZ - this.smoothedPose.headZ) * this.alphaZ, -1, 1),
        4,
      );
    }
  }

  private decayPoseTowardNeutral(factor: number): void {
    this.smoothedPose.headX = roundTo(this.smoothedPose.headX * factor, 4);
    this.smoothedPose.headY = roundTo(this.smoothedPose.headY * factor, 4);
    this.smoothedPose.headZ = roundTo(this.smoothedPose.headZ * factor, 4);
    if (Math.abs(this.smoothedPose.headX) < 0.005) this.smoothedPose.headX = 0;
    if (Math.abs(this.smoothedPose.headY) < 0.005) this.smoothedPose.headY = 0;
    if (Math.abs(this.smoothedPose.headZ) < 0.005) this.smoothedPose.headZ = 0;
  }
}

/** Creates a message handler binding `WebcamFaceDetectorEngine` to any WebWorker-like `postMessage`. */
export function createWebcamFaceWorkerHandler(
  postMessageFn: (response: WebcamFaceWorkerResponse) => void,
  options: WebcamFaceDetectorEngineOptions = {},
): {
  engine: WebcamFaceDetectorEngine;
  handleMessage(message: WebcamFaceWorkerRequest): Promise<void>;
} {
  const engine = new WebcamFaceDetectorEngine(options);
  return {
    engine,
    async handleMessage(message: WebcamFaceWorkerRequest): Promise<void> {
      try {
        if (message.type === "init") {
          const info = await engine.init(message);
          postMessageFn({ type: "ready", ...info });
          return;
        }
        if (message.type === "frame") {
          const result = await engine.processFrame(message);
          postMessageFn({ type: "result", ...result });
          return;
        }
        if (message.type === "stop" || message.type === "dispose") {
          const stats = await engine.stop(message.type === "dispose");
          postMessageFn({
            type: "stopped",
            disposed: message.type === "dispose",
            zeroedBuffers: stats.zeroedBuffers,
            zeroedBytes: stats.zeroedBytes,
          });
        }
      } catch (error) {
        postMessageFn({
          type: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

interface WorkerGlobalLike {
  postMessage?: (message: WebcamFaceWorkerResponse) => void;
  onmessage?: ((event: { data: WebcamFaceWorkerRequest }) => void) | null;
}

// Auto-bind only when executing directly inside a browser WebWorker global scope.
if (typeof self !== "undefined" && typeof window === "undefined") {
  const scope = self as unknown as WorkerGlobalLike;
  if (typeof scope.postMessage === "function") {
    const post = scope.postMessage.bind(scope);
    const { handleMessage } = createWebcamFaceWorkerHandler(post);
    scope.onmessage = (event) => {
      if (event?.data && typeof event.data === "object") {
        void handleMessage(event.data);
      }
    };
  }
}
