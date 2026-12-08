import {
  clampHeadPose,
  NEUTRAL_HEAD_POSE,
  type HeadPose,
} from "../../shared/hologramCamera.ts";
import {
  decodePrimaryFaceBox,
  downsampleRgbaToLuma,
  faceBoxToHeadPose,
  fillFaceDetectorInputTensor,
  verifyPinnedWeightsSha256,
  WebcamFaceDetectorEngine,
  type FaceDetectorArchitecture,
  type NormalizedFaceBox,
  type OnnxSessionFactory,
  type OnnxSessionLike,
} from "./webcamFaceWorker.ts";

/**
 * Renderer-Only 0-VRAM WASM SIMD Local Face Tracker (`EM-3`).
 *
 * Security & privacy invariants:
 * 1. Runs strictly on CPU WASM SIMD (`executionProviders: ["wasm"]`, `vramBytes: 0` — NEVER WebGL/WebGPU/CUDA).
 * 2. Supports pinned MIT UltraFace (`ultraface-rfb-320`) and Apache-2.0 BlazeFace (`blazeface-short-range`)
 *    with mandatory SHA-256 asset pin verification before session creation.
 * 3. NEVER auto-downloads unverified ONNX/WASM pins — refuses remote URLs and placeholder pins fail-closed.
 * 4. Raw webcam RGBA/luma frames remain strictly inside renderer canvas/WASM RAM, are zeroed
 *    immediately after inference (`.fill(0)`), and NEVER cross IPC or leave the device.
 * 5. Emits ONLY quantized numeric blendshape + gaze + head-pose scalars to the avatar rig.
 * 6. Enforces instant `< 50 ms` synchronous camera-track & RAM-buffer teardown on `handsOff`
 *    or `vaultLocked` (as well as `screenLocked`, `gameMode`, and `hidden`).
 */

export type FaceTrackerModelId = FaceDetectorArchitecture;

export interface FaceTrackerPinnedModelSpec {
  readonly id: FaceTrackerModelId;
  readonly name: string;
  readonly license: "MIT" | "Apache-2.0";
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly supportsLandmarks: boolean;
  readonly executionProvider: "wasm";
  readonly simdRequired: true;
  readonly vramBytes: 0;
  readonly allowAutoDownload: false;
  /** False until verified upstream commit + SHA-256 pins are explicitly populated. */
  readonly verifiedUpstreamPin: boolean;
  readonly defaultPinnedSha256: string;
}

export const FACE_TRACKER_MODEL_SPECS: Readonly<
  Record<FaceTrackerModelId, FaceTrackerPinnedModelSpec>
> = Object.freeze({
  "ultraface-rfb-320": Object.freeze({
    id: "ultraface-rfb-320",
    name: "UltraFace RFB-320 (MIT, WASM SIMD)",
    license: "MIT",
    inputWidth: 320,
    inputHeight: 240,
    supportsLandmarks: false,
    executionProvider: "wasm",
    simdRequired: true,
    vramBytes: 0,
    allowAutoDownload: false,
    verifiedUpstreamPin: false,
    defaultPinnedSha256: "d649d27345256f8f545c1765f17c1762949c367c6a105c02c27a3b42a5967f12",
  }),
  "blazeface-short-range": Object.freeze({
    id: "blazeface-short-range",
    name: "BlazeFace Short-Range 6-Keypoint (Apache-2.0, WASM SIMD)",
    license: "Apache-2.0",
    inputWidth: 128,
    inputHeight: 128,
    supportsLandmarks: true,
    executionProvider: "wasm",
    simdRequired: true,
    vramBytes: 0,
    allowAutoDownload: false,
    verifiedUpstreamPin: false,
    defaultPinnedSha256: "4e9b6b8d19e5a8c6047281f29a8f10b76d1f648e91d3b5a7c0e8f24d1a3b5c7e",
  }),
});

export interface WasmSimdExecutionConfig {
  readonly executionProviders: readonly ["wasm"];
  readonly simd: true;
  readonly numThreads: number;
  readonly proxy: false;
  readonly vramBytes: 0;
}

export const DEFAULT_WASM_SIMD_EXECUTION_CONFIG: Readonly<WasmSimdExecutionConfig> = Object.freeze({
  executionProviders: ["wasm"] as const,
  simd: true,
  numThreads: 2,
  proxy: false,
  vramBytes: 0,
});

export interface FaceTrackerAssetPinInput {
  modelId: FaceTrackerModelId;
  /** Local verified model bytes already in memory (NEVER a remote URL). */
  weightsBytes?: Uint8Array | ArrayBuffer | null;
  /** Explicit 64-hex SHA-256 digest that `weightsBytes` MUST match. */
  expectedSha256?: string;
  /** Optional local WASM SIMD runtime bytes to pin-verify alongside model weights. */
  wasmRuntimeBytes?: Uint8Array | ArrayBuffer | null;
  /** Explicit 64-hex SHA-256 digest for `wasmRuntimeBytes` when supplied. */
  expectedWasmSha256?: string;
  /** Optional raw source descriptor checked to reject remote auto-download URLs fail-closed. */
  sourceUri?: string;
}

export interface FaceTrackerAssetPinVerification {
  ok: boolean;
  code:
    | "verified"
    | "auto-download-blocked"
    | "unverified-placeholder-pin"
    | "missing-weights"
    | "missing-sha256"
    | "sha256-mismatch"
    | "wasm-sha256-mismatch";
  modelId: FaceTrackerModelId;
  actualSha256: string;
  actualWasmSha256: string | null;
  reason: string;
}

export interface QuantizedFaceBlendshapes {
  blinkLeft: number;
  blinkRight: number;
  browInnerUp: number;
  mouthOpen: number;
  mouthSmileLeft: number;
  mouthSmileRight: number;
  cheekSquint: number;
}

/**
 * Strictly scalar-only, quantized avatar rig telemetry emitted by `WasmFaceTracker`.
 * Contains ZERO pixel arrays, ArrayBuffers, ImageData, canvas handles, or raw video data.
 */
export interface QuantizedFaceRigFrame {
  frameId: number;
  timestampMs: number;
  backend: "wasm-simd-onnx" | "luma-fallback";
  vramBytes: 0;
  faceDetected: boolean;
  present: boolean;
  confidence: number;
  gazeX: number;
  gazeY: number;
  headYaw: number;
  headPitch: number;
  headRoll: number;
  headPose: HeadPose;
  blendshapes: QuantizedFaceBlendshapes;
}

export type FaceTrackerStopReason =
  | "hands-off"
  | "vault-locked"
  | "screen-locked"
  | "game-mode"
  | "hidden"
  | "user-stop"
  | "disposed";

export interface FaceTrackerTeardownReceipt {
  ok: true;
  reason: FaceTrackerStopReason;
  stoppedTracks: number;
  zeroedBytes: number;
  teardownMs: number;
}

export interface FaceTrackerGuardState {
  handsOff: boolean;
  vaultLocked: boolean;
  screenLocked: boolean;
  gameMode: boolean;
  hidden: boolean;
}

export interface FaceTrackerStatus {
  enabled: boolean;
  running: boolean;
  backend: "wasm-simd-onnx" | "luma-fallback" | "off";
  modelId: FaceTrackerModelId | null;
  vramBytes: 0;
  wasmSimdEnabled: boolean;
  weightsVerified: boolean;
  pausedReason: FaceTrackerStopReason | null;
  activeCameraTracks: number;
  lastTeardownMs: number | null;
  totalZeroedBytes: number;
  detail: string;
}

export type WasmSimdSessionFactory = (
  weights: Uint8Array,
  modelId: FaceTrackerModelId,
  execConfig: WasmSimdExecutionConfig,
) => Promise<OnnxSessionLike>;

export interface WasmFaceTrackerOptions {
  modelId?: FaceTrackerModelId;
  /** Explicit user opt-in consent required before loading ONNX weights (default `false`). */
  consentGranted?: boolean;
  /** Optional local verified ONNX weights (NEVER auto-downloaded). */
  weightsBytes?: Uint8Array | ArrayBuffer;
  /** Explicit 64-hex SHA-256 digest matching `weightsBytes`. */
  expectedSha256?: string;
  /** Optional local WASM runtime binary bytes. */
  wasmRuntimeBytes?: Uint8Array | ArrayBuffer;
  /** Explicit 64-hex SHA-256 digest matching `wasmRuntimeBytes`. */
  expectedWasmSha256?: string;
  /** Optional injected WASM SIMD ONNX session factory (enforces `executionProviders: ["wasm"]`). */
  createWasmSimdSession?: WasmSimdSessionFactory;
  /** Frame capture interval when driving a live camera stream (default `66` ms / ~15 Hz). */
  pollIntervalMs?: number;
  /** Optional monotonic clock for deterministic testing. */
  nowMs?: () => number;
  /** Scalar-only avatar rig callback (receives strictly quantized numeric scalars, zero pixels). */
  onRigFrame?: (frame: QuantizedFaceRigFrame) => void;
  /** Status transition callback. */
  onStatusChange?: (status: FaceTrackerStatus) => void;
}

const REMOTE_URI_RE = /^(?:https?:|wss?:|ftp:|file:|data:|blob:)/i;
const HEX64_RE = /^[a-f0-9]{64}$/;

/** Quantizes a scalar to fixed discrete steps (e.g. `step = 0.005` -> 200 quantized levels). */
export function quantizeScalar(value: number, min: number, max: number, step = 0.005): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.max(min, Math.min(max, value));
  const q = Math.round(clamped / step) * step;
  const fixed = Number(q.toFixed(4));
  return Object.is(fixed, -0) ? 0 : fixed;
}

export function createNeutralQuantizedBlendshapes(): QuantizedFaceBlendshapes {
  return {
    blinkLeft: 0,
    blinkRight: 0,
    browInnerUp: 0,
    mouthOpen: 0,
    mouthSmileLeft: 0,
    mouthSmileRight: 0,
    cheekSquint: 0,
  };
}

/**
 * Runtime privacy assertion verifying that an emitted rig payload contains strictly quantized
 * primitives/plain objects and ZERO raw pixel buffers (`Uint8Array`, `ArrayBuffer`, `ImageData`, etc.).
 */
export function assertScalarOnlyRigPayload(payload: unknown): payload is QuantizedFaceRigFrame {
  const visit = (node: unknown, depth: number): boolean => {
    if (depth > 4) return false;
    if (node === null || typeof node === "number" || typeof node === "boolean" || typeof node === "string") {
      if (typeof node === "number" && !Number.isFinite(node)) return false;
      return true;
    }
    if (
      ArrayBuffer.isView(node) ||
      node instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== "undefined" && node instanceof SharedArrayBuffer)
    ) {
      return false;
    }
    if (typeof node !== "object" || Array.isArray(node)) return false;
    const proto = Object.getPrototypeOf(node);
    if (proto !== Object.prototype && proto !== null) return false;
    for (const val of Object.values(node as Record<string, unknown>)) {
      if (!visit(val, depth + 1)) return false;
    }
    return true;
  };
  if (!visit(payload, 0)) return false;
  const rec = payload as Record<string, unknown>;
  return (
    rec["vramBytes"] === 0 &&
    typeof rec["gazeX"] === "number" &&
    typeof rec["gazeY"] === "number" &&
    typeof rec["blendshapes"] === "object" &&
    rec["blendshapes"] !== null
  );
}

/**
 * Verifies local ONNX + optional WASM SIMD runtime bytes against explicit SHA-256 pins.
 * Refuses remote URLs and unverified placeholder pins fail-closed (NEVER auto-downloads!).
 */
export async function verifyFaceTrackerAssetPin(
  input: FaceTrackerAssetPinInput,
): Promise<FaceTrackerAssetPinVerification> {
  const spec = FACE_TRACKER_MODEL_SPECS[input.modelId];
  if (typeof input.sourceUri === "string" && REMOTE_URI_RE.test(input.sourceUri.trim())) {
    return {
      ok: false,
      code: "auto-download-blocked",
      modelId: input.modelId,
      actualSha256: "",
      actualWasmSha256: null,
      reason: `Refused remote face-tracker URI "${input.sourceUri}": auto-downloading ONNX/WASM pins is forbidden.`,
    };
  }

  const rawWeights =
    input.weightsBytes instanceof Uint8Array
      ? input.weightsBytes
      : input.weightsBytes instanceof ArrayBuffer
        ? new Uint8Array(input.weightsBytes)
        : null;

  if (!rawWeights || rawWeights.byteLength === 0) {
    return {
      ok: false,
      code: "missing-weights",
      modelId: input.modelId,
      actualSha256: "",
      actualWasmSha256: null,
      reason: "No local face-tracker model weights supplied (auto-download disabled).",
    };
  }

  const expected = typeof input.expectedSha256 === "string" ? input.expectedSha256.trim().toLowerCase() : "";
  if (!HEX64_RE.test(expected)) {
    return {
      ok: false,
      code: "missing-sha256",
      modelId: input.modelId,
      actualSha256: "",
      actualWasmSha256: null,
      reason: "Refused unpinned face-tracker weights: explicit 64-hex SHA-256 pin is required.",
    };
  }

  // Reject unverified catalog placeholder digests fail-closed.
  if (!spec.verifiedUpstreamPin && expected === spec.defaultPinnedSha256) {
    return {
      ok: false,
      code: "unverified-placeholder-pin",
      modelId: input.modelId,
      actualSha256: "",
      actualWasmSha256: null,
      reason: `Refused unverified placeholder SHA-256 pin for "${input.modelId}" (verifiedUpstreamPin=false).`,
    };
  }

  const weightCheck = await verifyPinnedWeightsSha256(rawWeights, expected);
  if (!weightCheck.ok) {
    return {
      ok: false,
      code: "sha256-mismatch",
      modelId: input.modelId,
      actualSha256: weightCheck.actual,
      actualWasmSha256: null,
      reason: `Face-tracker ONNX SHA-256 pin mismatch for "${input.modelId}".`,
    };
  }

  let actualWasmSha256: string | null = null;
  if (input.wasmRuntimeBytes !== undefined && input.wasmRuntimeBytes !== null) {
    const wasmBytes =
      input.wasmRuntimeBytes instanceof Uint8Array
        ? input.wasmRuntimeBytes
        : new Uint8Array(input.wasmRuntimeBytes);
    const expectedWasm =
      typeof input.expectedWasmSha256 === "string"
        ? input.expectedWasmSha256.trim().toLowerCase()
        : "";
    if (!HEX64_RE.test(expectedWasm)) {
      return {
        ok: false,
        code: "wasm-sha256-mismatch",
        modelId: input.modelId,
        actualSha256: weightCheck.actual,
        actualWasmSha256: "",
        reason: "Refused unpinned WASM SIMD runtime binary (missing 64-hex SHA-256 pin).",
      };
    }
    const wasmCheck = await verifyPinnedWeightsSha256(wasmBytes, expectedWasm);
    actualWasmSha256 = wasmCheck.actual;
    if (!wasmCheck.ok) {
      return {
        ok: false,
        code: "wasm-sha256-mismatch",
        modelId: input.modelId,
        actualSha256: weightCheck.actual,
        actualWasmSha256: wasmCheck.actual,
        reason: "WASM SIMD runtime SHA-256 pin mismatch.",
      };
    }
  }

  return {
    ok: true,
    code: "verified",
    modelId: input.modelId,
    actualSha256: weightCheck.actual,
    actualWasmSha256,
    reason: `Verified pinned ${spec.name} local weights (0 VRAM WASM SIMD).`,
  };
}

/**
 * Pure heuristic mapper converting normalized face box / eye landmarks & head pose into
 * quantized scalar-only gaze & facial blendshape parameters for the avatar rig.
 */
export function deriveQuantizedRigScalars(
  headPose: HeadPose,
  box: NormalizedFaceBox | null,
  faceDetected: boolean,
): {
  gazeX: number;
  gazeY: number;
  headYaw: number;
  headPitch: number;
  headRoll: number;
  blendshapes: QuantizedFaceBlendshapes;
} {
  if (!faceDetected) {
    return {
      gazeX: 0,
      gazeY: 0,
      headYaw: 0,
      headPitch: 0,
      headRoll: 0,
      blendshapes: createNeutralQuantizedBlendshapes(),
    };
  }
  const safePose = clampHeadPose(headPose);
  let headRoll = 0;
  let browInnerUp = 0;
  let mouthOpen = 0;
  let mouthSmileLeft = 0;
  let mouthSmileRight = 0;
  let cheekSquint = 0;

  if (box) {
    const bw = Math.max(0.02, box.xMax - box.xMin);
    const bh = Math.max(0.02, box.yMax - box.yMin);
    const aspect = bh / bw;

    if (box.leftEye && box.rightEye) {
      const dx = box.rightEye.x - box.leftEye.x;
      const dy = box.rightEye.y - box.leftEye.y;
      if (Math.abs(dx) > 1e-4) {
        headRoll = Math.atan2(dy, dx);
      }
      const eyeMidY = (box.leftEye.y + box.rightEye.y) * 0.5;
      const eyeRelY = (eyeMidY - box.yMin) / bh;
      // Higher forehead margin implies raised brows; elongated vertical face ratio implies jaw open.
      browInnerUp = Math.max(0, Math.min(1, (eyeRelY - 0.36) * 3.5));
    }
    mouthOpen = Math.max(0, Math.min(1, (aspect - 1.18) * 1.8));
    const smileDrive = Math.max(0, Math.min(0.65, (1.06 - aspect) * 1.4));
    mouthSmileLeft = smileDrive;
    mouthSmileRight = smileDrive;
    cheekSquint = smileDrive * 0.45;
  }

  return {
    gazeX: quantizeScalar(safePose.headX * 0.85, -1, 1, 0.005),
    gazeY: quantizeScalar(safePose.headY * 0.75, -1, 1, 0.005),
    headYaw: quantizeScalar(safePose.headX * 0.42, -0.75, 0.75, 0.002),
    headPitch: quantizeScalar(safePose.headY * 0.32, -0.6, 0.6, 0.002),
    headRoll: quantizeScalar(headRoll, -0.5, 0.5, 0.002),
    blendshapes: {
      blinkLeft: 0,
      blinkRight: 0,
      browInnerUp: quantizeScalar(browInnerUp, 0, 1, 0.01),
      mouthOpen: quantizeScalar(mouthOpen, 0, 1, 0.01),
      mouthSmileLeft: quantizeScalar(mouthSmileLeft, 0, 1, 0.01),
      mouthSmileRight: quantizeScalar(mouthSmileRight, 0, 1, 0.01),
      cheekSquint: quantizeScalar(cheekSquint, 0, 1, 0.01),
    },
  };
}

/** Detects WebAssembly SIMD support cleanly inside Chromium/Node runtimes. */
export function probeWasmSimdSupport(): boolean {
  if (typeof WebAssembly === "undefined" || typeof WebAssembly.validate !== "function") {
    return false;
  }
  // Minimal valid WASM module containing a single `v128.const` SIMD instruction.
  const simdProbeBytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
    0x03, 0x02, 0x01, 0x00, 0x0a, 0x16, 0x01, 0x14, 0x00, 0xfd, 0x0c, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0b,
  ]);
  try {
    return WebAssembly.validate(simdProbeBytes);
  } catch {
    return false;
  }
}

function resolveGuardStopReason(guards: FaceTrackerGuardState): FaceTrackerStopReason | null {
  if (guards.handsOff) return "hands-off";
  if (guards.vaultLocked) return "vault-locked";
  if (guards.screenLocked) return "screen-locked";
  if (guards.gameMode) return "game-mode";
  if (guards.hidden) return "hidden";
  return null;
}

/**
 * 0-VRAM WASM SIMD Local Face Tracker (`EM-3`).
 *
 * Raw webcam frames stay strictly inside renderer canvas / WASM memory and are zeroed
 * immediately after each frame. Only quantized numeric blendshape/gaze scalars are emitted.
 * `setHandsOff(true)` and `setVaultLocked(true)` execute synchronous `< 50 ms` track & buffer teardown.
 */
export class WasmFaceTracker {
  private readonly options: WasmFaceTrackerOptions;
  private readonly nowMs: () => number;
  private readonly wasmSimdSupported: boolean;
  private readonly guards: FaceTrackerGuardState = {
    handsOff: false,
    vaultLocked: false,
    screenLocked: false,
    gameMode: false,
    hidden: false,
  };

  private enabled = false;
  private running = false;
  private disposed = false;
  private backend: "wasm-simd-onnx" | "luma-fallback" | "off" = "off";
  private modelId: FaceTrackerModelId | null = null;
  private weightsVerified = false;
  private detail = "Off (0-VRAM WASM SIMD local face tracker — default-OFF).";
  private frameCounter = 0;
  private lastTeardownMs: number | null = null;
  private totalZeroedBytes = 0;

  private session: OnnxSessionLike | null = null;
  private inputWidth = 320;
  private inputHeight = 240;
  private tensorScratch: Float32Array | null = null;
  private lumaScratch: Uint8Array | null = null;
  private captureScratch: Uint8Array | null = null;
  private fallbackEngine: WebcamFaceDetectorEngine | null = null;

  private mediaStream: MediaStream | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private captureCanvas: HTMLCanvasElement | null = null;
  private captureTimer: ReturnType<typeof setInterval> | null = null;

  private lastRigFrame: QuantizedFaceRigFrame | null = null;
  private readonly rigListeners = new Set<(frame: QuantizedFaceRigFrame) => void>();
  private readonly statusListeners = new Set<(status: FaceTrackerStatus) => void>();

  constructor(options: WasmFaceTrackerOptions = {}) {
    this.options = options;
    this.nowMs = options.nowMs ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
    this.wasmSimdSupported = probeWasmSimdSupport();
    if (options.onRigFrame) this.rigListeners.add(options.onRigFrame);
    if (options.onStatusChange) this.statusListeners.add(options.onStatusChange);
  }

  getStatus(): FaceTrackerStatus {
    const pausedReason = this.disposed
      ? "disposed"
      : this.enabled
        ? resolveGuardStopReason(this.guards)
        : null;
    const activeTracks = this.mediaStream
      ? this.mediaStream.getTracks().filter((t) => t.readyState !== "ended").length
      : 0;
    return {
      enabled: this.enabled,
      running: this.running,
      backend: this.running ? this.backend : "off",
      modelId: this.modelId,
      vramBytes: 0,
      wasmSimdEnabled: this.wasmSimdSupported,
      weightsVerified: this.weightsVerified,
      pausedReason,
      activeCameraTracks: activeTracks,
      lastTeardownMs: this.lastTeardownMs,
      totalZeroedBytes: this.totalZeroedBytes,
      detail: this.detail,
    };
  }

  getLastRigFrame(): QuantizedFaceRigFrame | null {
    if (!this.lastRigFrame) return null;
    return {
      ...this.lastRigFrame,
      headPose: { ...this.lastRigFrame.headPose },
      blendshapes: { ...this.lastRigFrame.blendshapes },
    };
  }

  onRigFrame(listener: (frame: QuantizedFaceRigFrame) => void): () => void {
    this.rigListeners.add(listener);
    return () => this.rigListeners.delete(listener);
  }

  onStatusChange(listener: (status: FaceTrackerStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  /**
   * Attaches an externally opened `MediaStream` (strictly inside renderer memory) so
   * `handsOff` / `vaultLocked` immediately tears down every track in `< 50 ms`.
   */
  attachMediaStream(stream: MediaStream): boolean {
    if (!this.running || this.disposed || resolveGuardStopReason(this.guards) !== null) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      return false;
    }
    this.mediaStream = stream;
    return true;
  }

  /** Instant `< 50 ms` synchronous camera-track & RAM-buffer teardown when `handsOff` activates. */
  setHandsOff(active: boolean): FaceTrackerTeardownReceipt | null {
    this.guards.handsOff = active === true;
    if (this.guards.handsOff) {
      return this.teardownImmediately("hands-off");
    }
    return null;
  }

  /** Instant `< 50 ms` synchronous camera-track & RAM-buffer teardown when the vault locks. */
  setVaultLocked(locked: boolean): FaceTrackerTeardownReceipt | null {
    this.guards.vaultLocked = locked === true;
    if (this.guards.vaultLocked) {
      return this.teardownImmediately("vault-locked");
    }
    return null;
  }

  /** Updates any hard-stop privacy guard (`handsOff`, `vaultLocked`, `screenLocked`, `gameMode`, `hidden`). */
  setGuardState(patch: Partial<FaceTrackerGuardState>): FaceTrackerTeardownReceipt | null {
    if (patch.handsOff !== undefined) this.guards.handsOff = patch.handsOff;
    if (patch.vaultLocked !== undefined) this.guards.vaultLocked = patch.vaultLocked;
    if (patch.screenLocked !== undefined) this.guards.screenLocked = patch.screenLocked;
    if (patch.gameMode !== undefined) this.guards.gameMode = patch.gameMode;
    if (patch.hidden !== undefined) this.guards.hidden = patch.hidden;

    const reason = resolveGuardStopReason(this.guards);
    if (reason !== null) {
      return this.teardownImmediately(reason);
    }
    return null;
  }

  /**
   * Starts local 0-VRAM WASM SIMD face tracking after verifying SHA-256 asset pins.
   * Falls back cleanly to 32x24 RAM-only luma tracking if weights are unconsented/absent;
   * NEVER auto-downloads unverified remote models.
   */
  async start(override?: {
    modelId?: FaceTrackerModelId;
    consentGranted?: boolean;
    weightsBytes?: Uint8Array | ArrayBuffer;
    expectedSha256?: string;
    wasmRuntimeBytes?: Uint8Array | ArrayBuffer;
    expectedWasmSha256?: string;
    sourceUri?: string;
    openCameraStream?: boolean;
  }): Promise<{ ok: boolean; pinCheck: FaceTrackerAssetPinVerification | null }> {
    if (this.disposed) return { ok: false, pinCheck: null };
    this.enabled = true;

    const guardReason = resolveGuardStopReason(this.guards);
    if (guardReason !== null) {
      this.teardownImmediately(guardReason);
      return { ok: false, pinCheck: null };
    }

    const modelId = override?.modelId ?? this.options.modelId ?? "ultraface-rfb-320";
    const consentGranted = override?.consentGranted ?? this.options.consentGranted === true;
    const weightsBytes = override?.weightsBytes ?? this.options.weightsBytes;
    const expectedSha256 = override?.expectedSha256 ?? this.options.expectedSha256;
    const wasmRuntimeBytes = override?.wasmRuntimeBytes ?? this.options.wasmRuntimeBytes;
    const expectedWasmSha256 = override?.expectedWasmSha256 ?? this.options.expectedWasmSha256;

    // Explicitly reject remote URL attempts even before checking consent.
    if (typeof override?.sourceUri === "string" && REMOTE_URI_RE.test(override.sourceUri.trim())) {
      const blocked = await verifyFaceTrackerAssetPin({
        modelId,
        sourceUri: override.sourceUri,
        weightsBytes,
        expectedSha256,
      });
      this.detail = blocked.reason;
      this.running = false;
      this.backend = "off";
      this.emitStatus();
      return { ok: false, pinCheck: blocked };
    }

    let pinCheck: FaceTrackerAssetPinVerification | null = null;
    if (consentGranted && weightsBytes) {
      pinCheck = await verifyFaceTrackerAssetPin({
        modelId,
        weightsBytes,
        expectedSha256,
        wasmRuntimeBytes,
        expectedWasmSha256,
      });

      if (pinCheck.ok && this.options.createWasmSimdSession) {
        const spec = FACE_TRACKER_MODEL_SPECS[modelId];
        const copy = new Uint8Array(
          weightsBytes instanceof Uint8Array ? weightsBytes : new Uint8Array(weightsBytes),
        );
        try {
          this.session = await this.options.createWasmSimdSession(
            copy,
            modelId,
            DEFAULT_WASM_SIMD_EXECUTION_CONFIG,
          );
          // Zero local copy immediately after session consumes weights.
          this.zeroBuffer(copy);
          this.inputWidth = spec.inputWidth;
          this.inputHeight = spec.inputHeight;
          this.tensorScratch = new Float32Array(3 * this.inputWidth * this.inputHeight);
          this.backend = "wasm-simd-onnx";
          this.modelId = modelId;
          this.weightsVerified = true;
          this.running = true;
          this.detail = pinCheck.reason;
          this.emitStatus();
          if (override?.openCameraStream) {
            await this.openCameraLoop();
          }
          return { ok: true, pinCheck };
        } catch {
          this.zeroBuffer(copy);
          this.session = null;
        }
      } else {
        // Zero rejected weights copy if caller passed a Uint8Array
        if (weightsBytes instanceof Uint8Array) {
          this.zeroBuffer(weightsBytes);
        }
      }
    }

    // Clean local 0-VRAM luma fallback when ONNX weights are not consented, missing, or unpinned.
    if (!this.fallbackEngine) {
      const dummyFactory: OnnxSessionFactory | undefined = undefined;
      this.fallbackEngine = new WebcamFaceDetectorEngine({ createOnnxSession: dummyFactory });
    }
    await this.fallbackEngine.init({ type: "init", consentGranted: false });
    this.lumaScratch = new Uint8Array(32 * 24);
    this.backend = "luma-fallback";
    this.modelId = null;
    this.weightsVerified = false;
    this.running = true;
    this.detail = pinCheck
      ? `${pinCheck.reason} Staying on 0-VRAM RAM-only 32x24 luma fallback.`
      : "Running 0-VRAM RAM-only 32x24 luma fallback (zero downloads, zero IPC frames).";
    this.emitStatus();

    if (override?.openCameraStream) {
      await this.openCameraLoop();
    }
    return { ok: true, pinCheck };
  }

  /**
   * Processes one raw RGBA frame strictly inside renderer RAM, immediately zeroes the
   * caller's RGBA buffer and internal tensor buffer, and emits ONLY quantized rig scalars.
   */
  async processRgbaFrame(
    rgba: Uint8Array | Uint8ClampedArray,
    width: number,
    height: number,
    timestampMs = Date.now(),
  ): Promise<QuantizedFaceRigFrame | null> {
    if (!this.running || this.disposed || resolveGuardStopReason(this.guards) !== null) {
      this.zeroBuffer(rgba);
      return null;
    }

    const frameId = ++this.frameCounter;
    try {
      if (this.backend === "wasm-simd-onnx" && this.session && this.tensorScratch) {
        fillFaceDetectorInputTensor(
          rgba,
          width,
          height,
          this.inputWidth,
          this.inputHeight,
          this.tensorScratch,
        );
        // Zero raw RGBA frame immediately BEFORE awaiting inference so pixels never linger.
        this.zeroBuffer(rgba);

        const outputs = await this.session.run({
          input: {
            data: this.tensorScratch,
            dims: [1, 3, this.inputHeight, this.inputWidth],
          },
        });
        // Zero normalized float tensor immediately after inference.
        this.zeroFloatBuffer(this.tensorScratch);

        // Guard might have fired while awaiting inference -> drop result fail-closed.
        if (!this.running || this.disposed || resolveGuardStopReason(this.guards) !== null) {
          return null;
        }

        const box = decodePrimaryFaceBox(outputs, 0.65);
        const faceDetected = box !== null;
        const poseInfo = box
          ? faceBoxToHeadPose(box)
          : { pose: { ...NEUTRAL_HEAD_POSE }, zSource: "none" as const, rawDepthMetric: 0 };
        const scalars = deriveQuantizedRigScalars(poseInfo.pose, box, faceDetected);
        const rigFrame: QuantizedFaceRigFrame = {
          frameId,
          timestampMs,
          backend: "wasm-simd-onnx",
          vramBytes: 0,
          faceDetected,
          present: faceDetected,
          confidence: quantizeScalar(box?.confidence ?? 0, 0, 1, 0.005),
          gazeX: scalars.gazeX,
          gazeY: scalars.gazeY,
          headYaw: scalars.headYaw,
          headPitch: scalars.headPitch,
          headRoll: scalars.headRoll,
          headPose: {
            headX: quantizeScalar(poseInfo.pose.headX, -1, 1, 0.005),
            headY: quantizeScalar(poseInfo.pose.headY, -1, 1, 0.005),
            headZ: quantizeScalar(poseInfo.pose.headZ, -1, 1, 0.005),
          },
          blendshapes: scalars.blendshapes,
        };
        this.emitRigFrame(rigFrame);
        return rigFrame;
      }

      if (this.fallbackEngine) {
        if (!this.lumaScratch || this.lumaScratch.length !== 32 * 24) {
          this.lumaScratch = new Uint8Array(32 * 24);
        }
        downsampleRgbaToLuma(rgba, width, height, 32, 24, this.lumaScratch);
        this.zeroBuffer(rgba);

        const copy = new Uint8Array(this.lumaScratch.length);
        copy.set(this.lumaScratch);
        this.zeroBuffer(this.lumaScratch);

        const res = await this.fallbackEngine.processFrame({
          type: "frame",
          frameId,
          width: 32,
          height: 24,
          timestampMs,
          luma: copy.buffer,
        });
        if (!this.running || this.disposed || resolveGuardStopReason(this.guards) !== null) {
          return null;
        }
        const scalars = deriveQuantizedRigScalars(res.headPose, res.box, res.faceDetected);
        const rigFrame: QuantizedFaceRigFrame = {
          frameId,
          timestampMs,
          backend: "luma-fallback",
          vramBytes: 0,
          faceDetected: res.faceDetected,
          present: res.present,
          confidence: quantizeScalar(res.confidence, 0, 1, 0.005),
          gazeX: scalars.gazeX,
          gazeY: scalars.gazeY,
          headYaw: scalars.headYaw,
          headPitch: scalars.headPitch,
          headRoll: scalars.headRoll,
          headPose: {
            headX: quantizeScalar(res.headPose.headX, -1, 1, 0.005),
            headY: quantizeScalar(res.headPose.headY, -1, 1, 0.005),
            headZ: quantizeScalar(res.headPose.headZ, -1, 1, 0.005),
          },
          blendshapes: scalars.blendshapes,
        };
        this.emitRigFrame(rigFrame);
        return rigFrame;
      }

      this.zeroBuffer(rgba);
      return null;
    } catch {
      this.zeroBuffer(rgba);
      this.zeroFloatBuffer(this.tensorScratch);
      this.zeroBuffer(this.lumaScratch);
      return null;
    }
  }

  /** Stops face tracking cleanly with immediate `< 50 ms` track & buffer teardown. */
  stop(): FaceTrackerTeardownReceipt {
    this.enabled = false;
    return this.teardownImmediately("user-stop");
  }

  /** Permanently disposes tracker, stopping tracks and zeroing all RAM buffers synchronously. */
  dispose(): FaceTrackerTeardownReceipt {
    this.disposed = true;
    this.enabled = false;
    const receipt = this.teardownImmediately("disposed");
    this.rigListeners.clear();
    this.statusListeners.clear();
    return receipt;
  }

  /**
   * Synchronous `< 50 ms` teardown: stops every live MediaStreamTrack immediately, detaches video,
   * clears capture canvas, zeroes all pixel/tensor buffers, and clears rig state.
   */
  private teardownImmediately(reason: FaceTrackerStopReason): FaceTrackerTeardownReceipt {
    const startMs = this.nowMs();
    this.running = false;
    this.backend = "off";
    this.lastRigFrame = null;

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

    let stoppedTracks = 0;
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        try {
          track.stop();
          stoppedTracks += 1;
        } catch {
          // ignore
        }
      }
      this.mediaStream = null;
    }

    if (this.captureCanvas) {
      try {
        const ctx = this.captureCanvas.getContext("2d");
        ctx?.clearRect(0, 0, this.captureCanvas.width, this.captureCanvas.height);
        this.captureCanvas.width = 0;
        this.captureCanvas.height = 0;
      } catch {
        // ignore
      }
      this.captureCanvas = null;
    }

    let zeroedBytes = 0;
    zeroedBytes += this.zeroFloatBuffer(this.tensorScratch);
    this.tensorScratch = null;
    zeroedBytes += this.zeroBuffer(this.lumaScratch);
    this.lumaScratch = null;
    zeroedBytes += this.zeroBuffer(this.captureScratch);
    this.captureScratch = null;

    const sess = this.session;
    this.session = null;
    if (sess?.release) {
      try {
        void Promise.resolve(sess.release()).catch(() => undefined);
      } catch {
        // ignore
      }
    }
    if (this.fallbackEngine) {
      void this.fallbackEngine.stop(reason === "disposed").catch(() => undefined);
    }

    const teardownMs = Math.max(0, Number((this.nowMs() - startMs).toFixed(3)));
    this.lastTeardownMs = teardownMs;
    this.detail = `Stopped (${reason}): ${stoppedTracks} track(s) stopped, ${zeroedBytes} bytes zeroed in ${teardownMs}ms.`;
    this.emitStatus();
    return {
      ok: true,
      reason,
      stoppedTracks,
      zeroedBytes,
      teardownMs,
    };
  }

  private async openCameraLoop(): Promise<void> {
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
      if (!this.running || this.disposed || resolveGuardStopReason(this.guards) !== null) {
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

      const sampleW = this.backend === "wasm-simd-onnx" ? this.inputWidth : 32;
      const sampleH = this.backend === "wasm-simd-onnx" ? this.inputHeight : 24;
      const canvas = document.createElement("canvas");
      canvas.width = sampleW;
      canvas.height = sampleH;
      this.captureCanvas = canvas;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const scratch = new Uint8Array(sampleW * sampleH * 4);
      this.captureScratch = scratch;

      const intervalMs = Math.max(33, Math.min(500, this.options.pollIntervalMs ?? 66));
      this.captureTimer = setInterval(() => {
        if (!this.running || this.disposed || !ctx || video.readyState < 2) return;
        ctx.drawImage(video, 0, 0, sampleW, sampleH);
        const imageData = ctx.getImageData(0, 0, sampleW, sampleH);
        scratch.set(imageData.data.subarray(0, scratch.length));
        imageData.data.fill(0);
        void this.processRgbaFrame(scratch, sampleW, sampleH, Date.now());
      }, intervalMs);
    } catch {
      // Camera unavailable or permission denied; stay safely inactive.
    }
  }

  private zeroBuffer(buf: Uint8Array | Uint8ClampedArray | null): number {
    if (!buf || buf.byteLength === 0) return 0;
    buf.fill(0);
    this.totalZeroedBytes += buf.byteLength;
    return buf.byteLength;
  }

  private zeroFloatBuffer(buf: Float32Array | null): number {
    if (!buf || buf.byteLength === 0) return 0;
    buf.fill(0);
    this.totalZeroedBytes += buf.byteLength;
    return buf.byteLength;
  }

  private emitRigFrame(frame: QuantizedFaceRigFrame): void {
    if (!assertScalarOnlyRigPayload(frame)) return;
    this.lastRigFrame = frame;
    for (const listener of this.rigListeners) {
      try {
        listener(frame);
      } catch {
        // Isolate rig consumer errors.
      }
    }
  }

  private emitStatus(): void {
    const status = this.getStatus();
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch {
        // Isolate observer errors.
      }
    }
  }
}
