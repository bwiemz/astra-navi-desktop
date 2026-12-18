import type { VisemeFrame } from "../../shared/visemes.ts";
import type { QuatTuple } from "../../shared/vrma.ts";

/**
 * `H2.3b`: Opt-In Neural Facial Lip-Sync (`Audio2Face-3D Regression v2.3.1`) &
 * Streaming Upper-Body Co-Speech Gesture Adapters (`DiffSHEG` / `GestureLSM`),
 * with 0-VRAM Heuristic Visemes & Procedural Poses strictly preserved as default!
 *
 * Resource & safety invariants:
 * - Default mode is ALWAYS `"heuristic-zero-vram"` (`optInOnly: true`, `defaultEnabled: false`).
 * - Opt-in GPU neural adapters require `userOptIn: true`, `>= 16 GB` VRAM tier (or verified
 *   pinned-LAN offload), `>= 2.0 GB` free VRAM headroom, `gameModeActive !== true`, and
 *   `handsOff !== true` — falling back seamlessly to 0-VRAM heuristics in 1 frame on yield/error.
 * - `Audio2Face3DAdapter` maps all 52 ARKit blendshapes + 10-channel continuous emotion vector
 *   cleanly to BOTH **VRM 1.0** standard expressions AND **PMX (MMD)** morph targets.
 * - `StreamingCoSpeechGestureAdapter` retargets streaming SMPL-X upper-body pose deltas
 *   (`spine`, `chest`, `shoulders`, `upperArms`, `lowerArms`, `hands`) to VRM humanoid
 *   quaternions with smooth interpolation and a seated/perched wrist clamp preventing hand float/clip.
 *
 * Pure TypeScript — zero top-level ML/ONNX/Babylon/`node:*` imports.
 */

// --- 1. Canonical ARKit 52 Blendshape & Emotion Vector Contract -----------

export const ARKIT_52_BLENDSHAPES = [
  "eyeBlinkLeft",
  "eyeLookDownLeft",
  "eyeLookInLeft",
  "eyeLookOutLeft",
  "eyeLookUpLeft",
  "eyeSquintLeft",
  "eyeWideLeft",
  "eyeBlinkRight",
  "eyeLookDownRight",
  "eyeLookInRight",
  "eyeLookOutRight",
  "eyeLookUpRight",
  "eyeSquintRight",
  "eyeWideRight",
  "jawForward",
  "jawLeft",
  "jawRight",
  "jawOpen",
  "mouthClose",
  "mouthFunnel",
  "mouthPucker",
  "mouthLeft",
  "mouthRight",
  "mouthSmileLeft",
  "mouthSmileRight",
  "mouthFrownLeft",
  "mouthFrownRight",
  "mouthDimpleLeft",
  "mouthDimpleRight",
  "mouthStretchLeft",
  "mouthStretchRight",
  "mouthRollLower",
  "mouthRollUpper",
  "mouthShrugLower",
  "mouthShrugUpper",
  "mouthPressLeft",
  "mouthPressRight",
  "mouthLowerDownLeft",
  "mouthLowerDownRight",
  "mouthUpperUpLeft",
  "mouthUpperUpRight",
  "browDownLeft",
  "browDownRight",
  "browInnerUp",
  "browOuterUpLeft",
  "browOuterUpRight",
  "cheekPuff",
  "cheekSquintLeft",
  "cheekSquintRight",
  "noseSneerLeft",
  "noseSneerRight",
  "tongueOut",
] as const;

export type Arkit52BlendshapeName = (typeof ARKIT_52_BLENDSHAPES)[number];
export type Arkit52Weights = Partial<Record<Arkit52BlendshapeName, number>>;

export interface Audio2FaceEmotionVector {
  amazement?: number;
  anger?: number;
  cheekiness?: number;
  disgust?: number;
  fear?: number;
  grief?: number;
  joy?: number;
  outofbreath?: number;
  pain?: number;
  sadness?: number;
}

export type NeuralModelBackend =
  | "pytorch-cuda"
  | "pytorch-cpu"
  | "onnx-cuda"
  | "onnx-cpu"
  | (string & {});

export interface Audio2Face3DFrame {
  timestampMs: number;
  arkit52: Arkit52Weights;
  emotion?: Audio2FaceEmotionVector;
  inferenceMs?: number;
  provider?: string;
  modelBackend?: NeuralModelBackend;
  paramCount?: number;
  tensorShape?: number[];
}

export type NeuralFaceInferenceSource =
  | "heuristic-zero-vram"
  | "audio-dsp-arkit52"
  | "loopback-neural"
  | "onnx-local";

export type NeuralGestureInferenceSource =
  | "heuristic-zero-vram"
  | "prosody-smplx-stream"
  | "loopback-neural"
  | "onnx-local";

export interface MappedFacialMorphTargets {
  source: "audio2face-3d-v2.3.1" | "heuristic-zero-vram";
  /** Honest telemetry identifying which inference feeder produced this frame. */
  inferenceSource?: NeuralFaceInferenceSource;
  /** Real backend reported by an external local neural worker (e.g. `"pytorch-cuda"` | `"pytorch-cpu"`). */
  modelBackend?: NeuralModelBackend | null;
  /** Inference duration in ms for this frame when available. */
  inferenceMs?: number | null;
  /** Standard VRM 1.0 preset expression weights (`aa`, `ih`, `ou`, `ee`, `oh`, `happy`, `blinkLeft`, ...). */
  vrm1: Record<string, number>;
  /** Standard MMD PMX morph target weights (`あ`, `い`, `う`, `え`, `お`, `まばたき`, `笑い`, ...). */
  pmx: Record<string, number>;
  /** Clamped ARKit-52 pass-through weights for avatars shipping full ARKit blendshapes. */
  arkit52: Record<string, number>;
}

export interface NeuralAdapterEligibilityOptions {
  userOptIn: boolean;
  totalVramGb?: number;
  freeVramGb?: number | null;
  gpuName?: string | null;
  lanPinnedVerified?: boolean;
  gameModeActive?: boolean;
  handsOff?: boolean;
  reducedMotion?: boolean;
  /** Optional loopback-only HTTP inference bridge URL (`http://127.0.0.1:<port>/...`). */
  inferenceEndpointUrl?: string;
  /** Set true when a verified local ONNX neural session is feeding frames directly. */
  onnxLocalActive?: boolean;
  /** Phase v5.2 / v7.4: selects opt-in BYO NVIDIA `Audio2Face-3D v3.0` or BYO `GestureLSM` BEAT2 checkpoint profile. */
  modelProfile?:
    | "audio2face-3d-regression-v2.3.1"
    | "audio2face-3d-v3.0-byo"
    | "gesturelsm-byo-beat2";
  /** Phase v5.2: explicit user acknowledgment of NVIDIA Open Model License for BYO weights. */
  byoNvidiaLicenseAccepted?: boolean;
  /** Phase v7.4: set true when using an opt-in BYO local co-speech gesture checkpoint (e.g. GestureLSM / BEAT2). */
  byoGestureCheckpoint?: boolean;
  /** Phase v7.4: explicit user acknowledgment of BYO gesture checkpoint & BEAT2 license audit. */
  byoGestureBeat2LicenseAccepted?: boolean;
  /** Phase v5.2 `ResourceGovernor` projected total VRAM in MiB (`> 14,848 MiB` on `<= 16 GB` GPU trips auto-downgrade). */
  projectedTotalVramMiB?: number;
  /** Phase v5.2 `ResourceGovernor` incremental GPU power draw in watts (`> 40 W` trips auto-downgrade). */
  incrementalGpuPowerWatts?: number;
}

export interface NeuralAdapterEligibility {
  eligible: boolean;
  mode: "neural-opt-in" | "heuristic-zero-vram";
  reason: string;
}

export interface NeuralFaceAdapterTelemetry extends NeuralAdapterEligibility {
  profileId: typeof AUDIO2FACE_3D_PROFILE.id;
  gpuVramGb: number;
  gpuFreeVramGb: number | null;
  gpuName: string | null;
  inferenceSource: NeuralFaceInferenceSource;
  modelBackend: NeuralModelBackend | null;
  modelProvider: string | null;
  modelParamCount: number | null;
  lastTensorShape: number[] | null;
  framesProcessed: number;
  lastInferenceMs: number | null;
  consecutiveFailures: number;
}

export interface NeuralGestureAdapterTelemetry extends NeuralAdapterEligibility {
  engine: NeuralGestureEngineId;
  gpuVramGb: number;
  gpuFreeVramGb: number | null;
  gpuName: string | null;
  inferenceSource: NeuralGestureInferenceSource;
  modelBackend: NeuralModelBackend | null;
  modelProvider: string | null;
  modelParamCount: number | null;
  lastTensorShape: number[] | null;
  framesProcessed: number;
  lastInferenceMs: number | null;
  consecutiveFailures: number;
}

export const AUDIO2FACE_3D_PROFILE = Object.freeze({
  id: "audio2face-3d-regression-v2.3.1" as const,
  name: "NVIDIA Audio2Face-3D Regression v2.3.1",
  license: "MIT / Apache-2.0 Open-Source",
  paramsMillions: 39.8,
  targetLatencyMs: 0.3,
  minVramGb: 16,
  minFreeVramGb: 2.0,
  defaultEnabled: false,
  optInOnly: true,
});

/** Phase v5.2 `ResourceGovernor` kill-criterion ceilings for GPU Talker / BYO Audio2Face-3D v3.0. */
export const NEURAL_AVATAR_16GB_VRAM_CEILING_MIB = 14_848 as const; // 14.5 GiB
export const NEURAL_AVATAR_MAX_POWER_DELTA_WATTS = 40 as const;

/**
 * Strictly opt-in BYO `Audio2Face-3D v3.0` profile (`NVIDIA-Open-Model-License`, never bundled
 * default!). Guarded by `ResourceGovernor` `<= 14.5 GB` (`14,848 MiB`) VRAM projection and
 * `<= 40 W` incremental GPU power ceiling.
 */
export const AUDIO2FACE_3D_V3_BYO_PROFILE = Object.freeze({
  id: "audio2face-3d-v3.0-byo" as const,
  name: "NVIDIA Audio2Face-3D v3.0 (Opt-In BYO)",
  license: "NVIDIA-Open-Model-License" as const,
  optInByo: true as const,
  bundledDefaultEligible: false as const,
  defaultEnabled: false as const,
  optInOnly: true as const,
  minVramGb: 16,
  minFreeVramGb: 2.0,
  estimatedVramMiB: 1_536,
  estimatedPowerDeltaWatts: 14,
  maxProjectedVramMiBOn16Gb: NEURAL_AVATAR_16GB_VRAM_CEILING_MIB,
  maxIncrementalGpuPowerWatts: NEURAL_AVATAR_MAX_POWER_DELTA_WATTS,
});

/**
 * Phase v7.4 strictly opt-in BYO `GestureLSM` (BEAT2) local co-speech gesture worker profile.
 * Never bundled as default; requires `userOptIn: true`, explicit `byoGestureBeat2LicenseAccepted: true`,
 * `>= 16 GB` GPU, `<= 40 W` power cap, loopback-only sidecar worker, and 1-frame Game-Mode fallback.
 */
export const GESTURELSM_BYO_BEAT2_PROFILE = Object.freeze({
  id: "gesturelsm-byo-beat2" as const,
  name: "GestureLSM Co-Speech Gesture Worker (Opt-In BYO / BEAT2)",
  license: "BYO-User-Checkpoint-BEAT2-Audit" as const,
  optInByo: true as const,
  bundledDefaultEligible: false as const,
  defaultEnabled: false as const,
  optInOnly: true as const,
  minVramGb: 16,
  minFreeVramGb: 2.0,
  estimatedVramMiB: 1_280,
  estimatedPowerDeltaWatts: 18,
  maxProjectedVramMiBOn16Gb: NEURAL_AVATAR_16GB_VRAM_CEILING_MIB,
  maxIncrementalGpuPowerWatts: NEURAL_AVATAR_MAX_POWER_DELTA_WATTS,
});

// --- Phase v5.2 AV-Sync Drift Measurement & Compensation (`|Δ_AV| <= 30 ms`) ---

export const AV_SYNC_MAX_SKEW_MS = 30 as const;

export interface AvSyncFrameMeasurement {
  readonly audioClockMs: number;
  readonly rawFrameTimestampMs: number;
  readonly compensatedTimestampMs: number;
  readonly rawSkewMs: number;
  readonly residualSkewMs: number;
  readonly within30MsBudget: boolean;
}

export interface AvSyncTelemetry {
  readonly framesMeasured: number;
  readonly withinBudgetCount: number;
  readonly passRate: number;
  readonly maxAbsResidualSkewMs: number;
  readonly lastResidualSkewMs: number;
  readonly lastRawSkewMs: number;
  readonly driftCompensationOffsetMs: number;
  readonly within30MsBudget: boolean;
}

/**
 * Clock-locked Audio-Visual drift compensator for VRM 1.0 / MMD co-speech motion
 * (`Audio2Face-3D` visemes + `GestureLSM` upper-body frames), maintaining `|Δ_AV| <= 30 ms`.
 */
export class AvSyncClockTracker {
  private readonly maxSkewMs: number;
  private readonly smoothingAlpha: number;
  private readonly maxSlewMsPerFrame: number;
  private estimatedOffsetMs = 0;
  private framesMeasured = 0;
  private withinBudgetCount = 0;
  private maxAbsResidualSkewMs = 0;
  private lastResidualSkewMs = 0;
  private lastRawSkewMs = 0;

  constructor(options: { maxSkewMs?: number; smoothingAlpha?: number; maxSlewMsPerFrame?: number } = {}) {
    this.maxSkewMs = Math.max(5, Math.min(100, options.maxSkewMs ?? AV_SYNC_MAX_SKEW_MS));
    this.smoothingAlpha = clamp(options.smoothingAlpha ?? 0.35, 0.05, 0.95);
    this.maxSlewMsPerFrame = Math.max(1, Math.min(25, options.maxSlewMsPerFrame ?? 8));
  }

  /**
   * Causally measures audio-vs-visual frame skew using the PRIOR clock-offset estimate FIRST,
   * then updates the offset estimate for SUBSEQUENT frames via bounded slew-limited EMA so
   * single-frame catastrophic desync spikes (e.g. ±500 ms) are NEVER retroactively erased!
   */
  recordFrame(audioClockMs: number, visualFrameTimestampMs: number): AvSyncFrameMeasurement {
    const safeAudio = Number.isFinite(audioClockMs) ? audioClockMs : 0;
    const safeVisual = Number.isFinite(visualFrameTimestampMs) ? visualFrameTimestampMs : safeAudio;
    const rawSkewMs = safeVisual - safeAudio;

    // 1. Causal compensation: apply ONLY the prior offset estimate to this frame.
    const priorOffsetMs = this.estimatedOffsetMs;
    const compensatedTimestampMs = safeVisual - priorOffsetMs;
    const residualSkewMs = Number((compensatedTimestampMs - safeAudio).toFixed(3));
    const absResidual = Math.abs(residualSkewMs);
    const within30MsBudget = absResidual <= this.maxSkewMs;

    // 2. Bounded causal EMA + slew-rate update for SUBSEQUENT frames only.
    const rawUpdate = (rawSkewMs - priorOffsetMs) * this.smoothingAlpha;
    const slewedUpdate = clamp(rawUpdate, -this.maxSlewMsPerFrame, this.maxSlewMsPerFrame);
    this.estimatedOffsetMs = priorOffsetMs + slewedUpdate;

    this.framesMeasured += 1;
    if (within30MsBudget) this.withinBudgetCount += 1;
    if (absResidual > this.maxAbsResidualSkewMs) this.maxAbsResidualSkewMs = absResidual;
    this.lastResidualSkewMs = residualSkewMs;
    this.lastRawSkewMs = Number(rawSkewMs.toFixed(3));

    return {
      audioClockMs: safeAudio,
      rawFrameTimestampMs: safeVisual,
      compensatedTimestampMs: Number(compensatedTimestampMs.toFixed(3)),
      rawSkewMs: this.lastRawSkewMs,
      residualSkewMs,
      within30MsBudget,
    };
  }

  getTelemetry(): AvSyncTelemetry {
    return {
      framesMeasured: this.framesMeasured,
      withinBudgetCount: this.withinBudgetCount,
      passRate:
        this.framesMeasured > 0
          ? Number((this.withinBudgetCount / this.framesMeasured).toFixed(4))
          : 1,
      maxAbsResidualSkewMs: Number(this.maxAbsResidualSkewMs.toFixed(3)),
      lastResidualSkewMs: this.lastResidualSkewMs,
      lastRawSkewMs: this.lastRawSkewMs,
      driftCompensationOffsetMs: Number(this.estimatedOffsetMs.toFixed(3)),
      within30MsBudget: this.maxAbsResidualSkewMs <= this.maxSkewMs,
    };
  }

  reset(): void {
    this.estimatedOffsetMs = 0;
    this.framesMeasured = 0;
    this.withinBudgetCount = 0;
    this.maxAbsResidualSkewMs = 0;
    this.lastResidualSkewMs = 0;
    this.lastRawSkewMs = 0;
  }
}

export const CO_SPEECH_GESTURE_PROFILES = Object.freeze({
  diffsheg: Object.freeze({
    id: "diffsheg-cvpr24" as const,
    name: "DiffSHEG Streaming Co-Speech Gestures",
    targetFps: 30,
    sentenceLatencyMs: 150,
    minVramGb: 16,
    minFreeVramGb: 2.5,
    defaultEnabled: false,
    optInOnly: true,
  }),
  gesturelsm: Object.freeze({
    id: "gesturelsm-iccv25" as const,
    name: "GestureLSM 8-Step Flow-Matching Gestures",
    targetFps: 30,
    sentenceLatencyMs: 120,
    minVramGb: 16,
    minFreeVramGb: 2.0,
    defaultEnabled: false,
    optInOnly: true,
  }),
});

export type NeuralGestureEngineId = keyof typeof CO_SPEECH_GESTURE_PROFILES;

function clamp01(v: number | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

const DEG_TO_RAD = Math.PI / 180;

function eulerDegToQuat(pitchDeg: number, yawDeg: number, rollDeg: number): QuatTuple {
  const x = (pitchDeg * DEG_TO_RAD) * 0.5;
  const y = (yawDeg * DEG_TO_RAD) * 0.5;
  const z = (rollDeg * DEG_TO_RAD) * 0.5;
  const cx = Math.cos(x);
  const sx = Math.sin(x);
  const cy = Math.cos(y);
  const sy = Math.sin(y);
  const cz = Math.cos(z);
  const sz = Math.sin(z);
  return [
    sx * cy * cz + cx * sy * sz,
    cx * sy * cz - sx * cy * sz,
    cx * cy * sz - sx * sy * cz,
    cx * cy * cz + sx * sy * sz,
  ];
}

/** Evaluates opt-in eligibility for Audio2Face-3D or DiffSHEG/GestureLSM (0-VRAM heuristic default!). */
export function evaluateNeuralAvatarAdapterEligibility(
  options: NeuralAdapterEligibilityOptions,
  requirements: { minVramGb: number; minFreeVramGb: number; label: string },
): NeuralAdapterEligibility {
  if (options.userOptIn !== true) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `${requirements.label} is strictly opt-in (off by default); using 0-VRAM heuristics.`,
    };
  }
  if (options.handsOff === true) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: "Hands-Off active; yielding neural avatar adapter to 0-VRAM heuristics.",
    };
  }
  if (options.gameModeActive === true) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: "Game Mode active; yielding GPU VRAM to game and using 0-VRAM heuristics.",
    };
  }
  if (options.reducedMotion === true) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: "Reduced-motion preference active; keeping calm heuristic motion.",
    };
  }
  if (
    options.modelProfile === "audio2face-3d-v3.0-byo" &&
    options.byoNvidiaLicenseAccepted !== true
  ) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason:
        "Audio2Face-3D v3.0 (NVIDIA Open Model License) is strictly opt-in BYO and requires explicit byoNvidiaLicenseAccepted=true; using 0-VRAM heuristics.",
    };
  }
  if (
    (options.modelProfile === "gesturelsm-byo-beat2" || options.byoGestureCheckpoint === true) &&
    options.byoGestureBeat2LicenseAccepted !== true
  ) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason:
        "BYO GestureLSM/BEAT2 co-speech checkpoint is strictly opt-in and requires explicit byoGestureBeat2LicenseAccepted=true; using 0-VRAM heuristics.",
    };
  }
  // Phase v5.2 ResourceGovernor kill-criterion: fail closed on non-finite/negative or > 40 W power telemetry.
  if (options.incrementalGpuPowerWatts !== undefined) {
    if (
      typeof options.incrementalGpuPowerWatts !== "number" ||
      !Number.isFinite(options.incrementalGpuPowerWatts) ||
      options.incrementalGpuPowerWatts < 0
    ) {
      return {
        eligible: false,
        mode: "heuristic-zero-vram",
        reason: `ResourceGovernor v5.2 fail-closed: invalid incrementalGpuPowerWatts (${String(options.incrementalGpuPowerWatts)}); using 0-VRAM heuristics.`,
      };
    }
    if (options.incrementalGpuPowerWatts > NEURAL_AVATAR_MAX_POWER_DELTA_WATTS) {
      return {
        eligible: false,
        mode: "heuristic-zero-vram",
        reason: `ResourceGovernor v5.2 kill-criterion tripped: incremental GPU power (${options.incrementalGpuPowerWatts.toFixed(1)} W) exceeds ${NEURAL_AVATAR_MAX_POWER_DELTA_WATTS} W ceiling; using 0-VRAM heuristics.`,
      };
    }
  }
  // Phase v5.2 ResourceGovernor fail-closed on non-finite/negative projectedTotalVramMiB regardless of tier.
  if (options.projectedTotalVramMiB !== undefined) {
    if (
      typeof options.projectedTotalVramMiB !== "number" ||
      !Number.isFinite(options.projectedTotalVramMiB) ||
      options.projectedTotalVramMiB < 0
    ) {
      return {
        eligible: false,
        mode: "heuristic-zero-vram",
        reason: `ResourceGovernor v5.2 fail-closed: invalid projectedTotalVramMiB (${String(options.projectedTotalVramMiB)}); using 0-VRAM heuristics.`,
      };
    }
  }
  if (options.lanPinnedVerified === true) {
    return {
      eligible: true,
      mode: "neural-opt-in",
      reason: `Approved ${requirements.label} over verified pinned-mTLS LAN.`,
    };
  }
  if (
    options.totalVramGb !== undefined &&
    (typeof options.totalVramGb !== "number" ||
      !Number.isFinite(options.totalVramGb) ||
      options.totalVramGb < 0)
  ) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `Invalid totalVramGb (${String(options.totalVramGb)}); using 0-VRAM heuristics.`,
    };
  }
  if (
    options.freeVramGb !== undefined &&
    options.freeVramGb !== null &&
    (typeof options.freeVramGb !== "number" ||
      !Number.isFinite(options.freeVramGb) ||
      options.freeVramGb < 0)
  ) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `Invalid freeVramGb (${String(options.freeVramGb)}); using 0-VRAM heuristics.`,
    };
  }
  const totalVramGb =
    typeof options.totalVramGb === "number" && Number.isFinite(options.totalVramGb)
      ? options.totalVramGb
      : 0;
  // Phase v5.2 ResourceGovernor kill-criterion: on <= 16 GB consumer GPUs, VRAM projection > 14.5 GB (14,848 MiB) auto-downgrades!
  if (
    totalVramGb <= 16 &&
    options.projectedTotalVramMiB !== undefined &&
    options.projectedTotalVramMiB > NEURAL_AVATAR_16GB_VRAM_CEILING_MIB
  ) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `ResourceGovernor v5.2 kill-criterion tripped: projected 16 GB GPU VRAM (${Math.round(options.projectedTotalVramMiB)} MiB) exceeds 14.5 GB (${NEURAL_AVATAR_16GB_VRAM_CEILING_MIB} MiB) ceiling; keeping ${requirements.label} disabled (0-VRAM heuristics).`,
    };
  }
  if (totalVramGb < requirements.minVramGb) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `${requirements.label} requires >= ${requirements.minVramGb} GB VRAM (detected ${totalVramGb.toFixed(1)} GB); using 0-VRAM heuristics.`,
    };
  }
  if (
    typeof options.freeVramGb === "number" &&
    Number.isFinite(options.freeVramGb) &&
    options.freeVramGb < requirements.minFreeVramGb
  ) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `Free VRAM (${options.freeVramGb.toFixed(2)} GB) is below ${requirements.minFreeVramGb.toFixed(1)} GB headroom; using 0-VRAM heuristics.`,
    };
  }
  return {
    eligible: true,
    mode: "neural-opt-in",
    reason: `Approved local ${requirements.label} (${totalVramGb.toFixed(1)} GB VRAM).`,
  };
}

// --- 2. Audio2Face-3D Regression v2.3.1 -> VRM 1.0 / PMX Morph Mapper -----

/**
 * Deterministically maps ARKit 52 blendshape weights + optional 10-channel Audio2Face-3D emotion
 * vector onto VRM 1.0 expressions AND PMX (MMD) morph targets.
 */
export function mapArkit52ToVrmAndPmx(
  arkit52: Arkit52Weights,
  emotion: Audio2FaceEmotionVector = {},
): MappedFacialMorphTargets {
  const cleanArkit: Record<string, number> = {};
  for (const name of ARKIT_52_BLENDSHAPES) {
    const val = clamp01(arkit52[name]);
    if (val > 0) cleanArkit[name] = Number(val.toFixed(4));
  }

  const jawOpen = clamp01(arkit52.jawOpen);
  const mouthClose = clamp01(arkit52.mouthClose);
  const mouthFunnel = clamp01(arkit52.mouthFunnel);
  const mouthPucker = clamp01(arkit52.mouthPucker);
  const mouthStretch = 0.5 * (clamp01(arkit52.mouthStretchLeft) + clamp01(arkit52.mouthStretchRight));
  const mouthSmile = 0.5 * (clamp01(arkit52.mouthSmileLeft) + clamp01(arkit52.mouthSmileRight));
  const mouthFrown = 0.5 * (clamp01(arkit52.mouthFrownLeft) + clamp01(arkit52.mouthFrownRight));
  const browDown = 0.5 * (clamp01(arkit52.browDownLeft) + clamp01(arkit52.browDownRight));
  const browInnerUp = clamp01(arkit52.browInnerUp);
  const eyeWide = 0.5 * (clamp01(arkit52.eyeWideLeft) + clamp01(arkit52.eyeWideRight));
  const eyeSquint = 0.5 * (clamp01(arkit52.eyeSquintLeft) + clamp01(arkit52.eyeSquintRight));
  const blinkLeft = clamp01(arkit52.eyeBlinkLeft);
  const blinkRight = clamp01(arkit52.eyeBlinkRight);
  const lookUp = 0.5 * (clamp01(arkit52.eyeLookUpLeft) + clamp01(arkit52.eyeLookUpRight));
  const lookDown = 0.5 * (clamp01(arkit52.eyeLookDownLeft) + clamp01(arkit52.eyeLookDownRight));
  const lookLeft = 0.5 * (clamp01(arkit52.eyeLookOutLeft) + clamp01(arkit52.eyeLookInRight));
  const lookRight = 0.5 * (clamp01(arkit52.eyeLookInLeft) + clamp01(arkit52.eyeLookOutRight));

  const effectiveOpen = clamp01(jawOpen * (1 - mouthClose * 0.75));
  const aa = clamp01(effectiveOpen * (1 - mouthPucker * 0.6) * (1 - mouthFunnel * 0.35));
  const ih = clamp01(mouthStretch * 0.75 + mouthSmile * 0.35 - mouthPucker * 0.5);
  const ou = clamp01(mouthPucker * 0.85 + mouthFunnel * 0.25);
  const ee = clamp01(mouthStretch * 0.55 + effectiveOpen * 0.45 * (1 - mouthFunnel));
  const oh = clamp01(mouthFunnel * 0.75 + effectiveOpen * 0.45);

  const happy = clamp01(Math.max(mouthSmile * 0.8 + eyeSquint * 0.2, clamp01(emotion.joy)));
  const angry = clamp01(Math.max(browDown * 0.75 + mouthFrown * 0.25, clamp01(emotion.anger)));
  const sad = clamp01(
    Math.max(
      browInnerUp * 0.55 + mouthFrown * 0.5,
      clamp01(emotion.sadness),
      clamp01(emotion.grief) * 0.9,
    ),
  );
  const surprised = clamp01(
    Math.max(eyeWide * 0.65 + browInnerUp * 0.35, clamp01(emotion.amazement)),
  );
  const relaxed = clamp01(clamp01(emotion.cheekiness) * 0.4 + mouthSmile * 0.25 * (1 - angry));

  const round = (x: number): number => Number(clamp01(x).toFixed(4));

  const vrm1: Record<string, number> = {
    aa: round(aa),
    ih: round(ih),
    ou: round(ou),
    ee: round(ee),
    oh: round(oh),
    blinkLeft: round(blinkLeft),
    blinkRight: round(blinkRight),
    happy: round(happy),
    angry: round(angry),
    sad: round(sad),
    relaxed: round(relaxed),
    surprised: round(surprised),
    lookUp: round(lookUp),
    lookDown: round(lookDown),
    lookLeft: round(lookLeft),
    lookRight: round(lookRight),
  };

  const pmx: Record<string, number> = {
    あ: vrm1["aa"] ?? 0,
    い: vrm1["ih"] ?? 0,
    う: vrm1["ou"] ?? 0,
    え: vrm1["ee"] ?? 0,
    お: vrm1["oh"] ?? 0,
    まばたき: round(Math.min(blinkLeft, blinkRight)),
    ウィンク: round(blinkLeft),
    ウィンク右: round(blinkRight),
    笑い: vrm1["happy"] ?? 0,
    怒り: vrm1["angry"] ?? 0,
    困る: vrm1["sad"] ?? 0,
    びっくり: vrm1["surprised"] ?? 0,
  };

  return {
    source: "audio2face-3d-v2.3.1",
    vrm1,
    pmx,
    arkit52: cleanArkit,
  };
}

/** 0-VRAM heuristic fallback mapper converting a standard `VisemeFrame` into VRM 1.0 + PMX weights. */
export function mapHeuristicVisemeToVrmAndPmx(viseme: VisemeFrame | null): MappedFacialMorphTargets {
  const aa = viseme?.viseme === "A" ? clamp01(viseme.weight) : 0;
  const ih = viseme?.viseme === "I" ? clamp01(viseme.weight) : 0;
  const ou = viseme?.viseme === "U" ? clamp01(viseme.weight) : 0;
  const ee = viseme?.viseme === "E" ? clamp01(viseme.weight) : 0;
  const oh = viseme?.viseme === "O" ? clamp01(viseme.weight) : 0;
  return {
    source: "heuristic-zero-vram",
    inferenceSource: "heuristic-zero-vram",
    vrm1: { aa, ih, ou, ee, oh },
    pmx: { あ: aa, い: ih, う: ou, え: ee, お: oh },
    arkit52: {
      jawOpen: Number(Math.max(aa, oh * 0.7, ee * 0.5).toFixed(4)),
      mouthFunnel: Number(oh.toFixed(4)),
      mouthPucker: Number(ou.toFixed(4)),
      mouthStretchLeft: Number(ih.toFixed(4)),
      mouthStretchRight: Number(ih.toFixed(4)),
    },
  };
}

/** Validates an opt-in loopback-only HTTP/HTTPS inference endpoint (fail-closed on any remote host). */
export function validateLoopbackNeuralEndpoint(rawUrl: string | undefined): URL | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export interface DspArkit52Input {
  pcm16kChunk?: Float32Array;
  visemeWeights?: Partial<Record<"A" | "I" | "U" | "E" | "O", number>>;
  dominantViseme?: VisemeFrame | null;
  energy?: number;
  mood?: string;
  emphasis?: number;
  laugh?: number;
  eyebrowRaise?: number;
  emotionHint?: Audio2FaceEmotionVector;
  timestampMs?: number;
}

/**
 * Real-time DSP spectral/formant & viseme-envelope to ARKit-52 blendshape synthesizer.
 * Runs locally with zero external server when opted in on >= 16 GB VRAM hardware,
 * and reports honest `inferenceSource: "audio-dsp-arkit52"` telemetry.
 */
export function synthesizeDspArkit52Frame(input: DspArkit52Input): Audio2Face3DFrame {
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  let rms = clamp01(input.energy);
  let zcrNorm = 0.25;
  let lowBandRatio = 0.5;

  if (input.pcm16kChunk && input.pcm16kChunk.length > 0) {
    const pcm = input.pcm16kChunk;
    let sumSq = 0;
    let zeroCrossings = 0;
    let lowSum = 0;
    let diffSum = 0;
    let prev = pcm[0] ?? 0;
    let lp = prev;
    for (let i = 0; i < pcm.length; i += 1) {
      const s = pcm[i] ?? 0;
      sumSq += s * s;
      if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) zeroCrossings += 1;
      lp += 0.18 * (s - lp);
      lowSum += Math.abs(lp);
      diffSum += Math.abs(s - prev);
      prev = s;
    }
    const measuredRms = Math.sqrt(sumSq / pcm.length);
    rms = Math.max(rms, clamp01(measuredRms * 4.2));
    zcrNorm = clamp01((zeroCrossings / pcm.length) * 4.0);
    lowBandRatio = clamp01(lowSum / Math.max(1e-5, lowSum + diffSum * 0.7));
  }

  const vw = input.visemeWeights;
  const dom = input.dominantViseme;
  const wA = clamp01(vw?.A ?? (dom?.viseme === "A" ? dom.weight : 0));
  const wI = clamp01(vw?.I ?? (dom?.viseme === "I" ? dom.weight : 0));
  const wU = clamp01(vw?.U ?? (dom?.viseme === "U" ? dom.weight : 0));
  const wE = clamp01(vw?.E ?? (dom?.viseme === "E" ? dom.weight : 0));
  const wO = clamp01(vw?.O ?? (dom?.viseme === "O" ? dom.weight : 0));
  const hasExplicitViseme = Math.max(wA, wI, wU, wE, wO) > 0.02;

  // Spectral formant approximation when driven directly by raw PCM without explicit vowel frames
  const formantA = hasExplicitViseme ? wA : clamp01(rms * (1 - zcrNorm * 0.45) * 0.95);
  const formantI = hasExplicitViseme ? wI : clamp01(rms * zcrNorm * 0.85);
  const formantU = hasExplicitViseme ? wU : clamp01(rms * lowBandRatio * (1 - zcrNorm) * 0.75);
  const formantE = hasExplicitViseme ? wE : clamp01(rms * zcrNorm * 0.55);
  const formantO = hasExplicitViseme ? wO : clamp01(rms * lowBandRatio * 0.65);

  const emphasis = clamp01(input.emphasis);
  const laugh = clamp01(input.laugh);
  const browRaise = clamp01(input.eyebrowRaise);
  const mood = (input.mood ?? "neutral").toLowerCase();

  const moodSmile = mood === "happy" || mood === "playful" || mood === "warm" ? 0.36 : 0;
  const moodFrown = mood === "sad" || mood === "concerned" ? 0.28 : 0;
  const moodBrowDown = mood === "angry" || mood === "focused" ? 0.24 : 0;
  const moodSurprise = mood === "surprised" ? 0.45 : 0;

  const jawOpen = clamp01(
    Math.max(formantA * 0.92, formantO * 0.68, formantE * 0.56, rms * 0.72) + emphasis * 0.12,
  );
  const mouthFunnel = clamp01(formantO * 0.85 + formantU * 0.35);
  const mouthPucker = clamp01(formantU * 0.9 + formantO * 0.2);
  const mouthStretch = clamp01(formantI * 0.82 + formantE * 0.48);
  const smile = clamp01(moodSmile + laugh * 0.55 + formantI * 0.16);
  const cheekSquint = clamp01(smile * 0.55 + laugh * 0.35);
  const upperLip = clamp01(jawOpen * 0.26 + emphasis * 0.14);
  const lowerLip = clamp01(jawOpen * 0.38 + formantA * 0.18);
  const browInnerUp = clamp01(browRaise * 0.75 + emphasis * 0.22 + moodSurprise * 0.6 + moodFrown * 0.35);
  const browOuterUp = clamp01(browRaise * 0.55 + moodSurprise * 0.5);

  const emotion: Audio2FaceEmotionVector = {
    ...(input.emotionHint ?? {}),
    ...(smile > 0.15 ? { joy: Math.max(input.emotionHint?.joy ?? 0, smile) } : {}),
    ...(moodSurprise > 0.1 ? { amazement: Math.max(input.emotionHint?.amazement ?? 0, moodSurprise) } : {}),
    ...(moodFrown > 0.1 ? { sadness: Math.max(input.emotionHint?.sadness ?? 0, moodFrown) } : {}),
    ...(moodBrowDown > 0.1 && mood === "angry"
      ? { anger: Math.max(input.emotionHint?.anger ?? 0, moodBrowDown) }
      : {}),
  };

  const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
  return {
    timestampMs: input.timestampMs ?? Date.now(),
    arkit52: {
      jawOpen,
      mouthClose: clamp01((1 - jawOpen) * 0.25),
      mouthFunnel,
      mouthPucker,
      mouthStretchLeft: mouthStretch,
      mouthStretchRight: mouthStretch,
      mouthSmileLeft: smile,
      mouthSmileRight: smile,
      mouthFrownLeft: moodFrown,
      mouthFrownRight: moodFrown,
      mouthUpperUpLeft: upperLip,
      mouthUpperUpRight: upperLip,
      mouthLowerDownLeft: lowerLip,
      mouthLowerDownRight: lowerLip,
      cheekSquintLeft: cheekSquint,
      cheekSquintRight: cheekSquint,
      browInnerUp,
      browOuterUpLeft: browOuterUp,
      browOuterUpRight: browOuterUp,
      browDownLeft: moodBrowDown,
      browDownRight: moodBrowDown,
      eyeWideLeft: clamp01(moodSurprise * 0.5 + emphasis * 0.12),
      eyeWideRight: clamp01(moodSurprise * 0.5 + emphasis * 0.12),
      eyeSquintLeft: cheekSquint * 0.45,
      eyeSquintRight: cheekSquint * 0.45,
    },
    emotion,
    inferenceMs: Math.max(0.05, Number((t1 - t0).toFixed(3))),
  };
}

export const LOOPBACK_NEURAL_FETCH_TIMEOUT_MS = 1_500;
export const MAX_LOOPBACK_NEURAL_RESPONSE_BYTES = 64 * 1024;

/**
 * Reads a loopback JSON response with a strict hard byte cap (`<= maxBytes`) so a rogue or
 * misbehaving local sidecar can NEVER exhaust renderer RAM with a chunk-bomb payload.
 */
async function readBoundedJsonResponse<T>(
  response: Response,
  maxBytes = MAX_LOOPBACK_NEURAL_RESPONSE_BYTES,
): Promise<T> {
  const declaredLen = response.headers?.get?.("content-length");
  if (declaredLen !== null && declaredLen !== undefined) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      try {
        await response.body?.cancel?.();
      } catch {
        // best-effort cancel
      }
      throw new Error(`Loopback neural response exceeds ${maxBytes} byte cap.`);
    }
  }
  const body = response.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const decoder = new TextDecoder("utf-8");
    let totalBytes = 0;
    let text = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`Loopback neural response stream exceeded ${maxBytes} byte cap.`);
          }
          text += decoder.decode(value, { stream: true });
        }
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(text) as T;
  }
  if (typeof response.text === "function") {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error(`Loopback neural response text exceeded ${maxBytes} byte cap.`);
    }
    return JSON.parse(text) as T;
  }
  return (await response.json()) as T;
}

function parseNeuralWorkerMetadata(raw: unknown): {
  provider?: string;
  modelBackend?: NeuralModelBackend;
  paramCount?: number;
  tensorShape?: number[];
  inferenceMs?: number;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const payload = raw as Record<string, unknown>;
  const out: {
    provider?: string;
    modelBackend?: NeuralModelBackend;
    paramCount?: number;
    tensorShape?: number[];
    inferenceMs?: number;
  } = {};
  if (typeof payload["provider"] === "string" && payload["provider"].trim()) {
    out.provider = payload["provider"].trim().slice(0, 80);
  }
  if (typeof payload["modelBackend"] === "string" && payload["modelBackend"].trim()) {
    out.modelBackend = payload["modelBackend"].trim().slice(0, 48);
  }
  if (
    typeof payload["paramCount"] === "number" &&
    Number.isInteger(payload["paramCount"]) &&
    payload["paramCount"] >= 0
  ) {
    out.paramCount = payload["paramCount"];
  }
  if (
    Array.isArray(payload["tensorShape"]) &&
    payload["tensorShape"].length > 0 &&
    payload["tensorShape"].length <= 8 &&
    payload["tensorShape"].every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0)
  ) {
    out.tensorShape = [...(payload["tensorShape"] as number[])];
  }
  if (
    typeof payload["inferenceMs"] === "number" &&
    Number.isFinite(payload["inferenceMs"]) &&
    payload["inferenceMs"] >= 0
  ) {
    out.inferenceMs = payload["inferenceMs"];
  }
  return out;
}

/**
 * Creates a strict loopback-only HTTP Audio2Face-3D inference provider (`127.0.0.1` / `localhost`).
 * Returns `null` fail-closed for any remote/non-loopback URL.
 * Enforces `redirect: "error"` and a bounded abort timeout to prevent loopback redirect bypasses
 * or renderer stalls.
 */
export function createLoopbackAudio2FaceProvider(
  endpointUrl: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs = LOOPBACK_NEURAL_FETCH_TIMEOUT_MS,
): Audio2Face3DInferenceProvider | null {
  const validated = validateLoopbackNeuralEndpoint(endpointUrl);
  if (!validated || typeof fetchImpl !== "function") return null;
  const targetUrl = validated.toString();
  const effectiveTimeoutMs = Math.max(50, Math.min(15_000, Math.trunc(timeoutMs)));
  return async (pcm16kChunk: Float32Array, emotionHint?: Audio2FaceEmotionVector) => {
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
    try {
      const response = await fetchImpl(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        signal: controller.signal,
        body: JSON.stringify({
          sampleRate: 16_000,
          samples: Array.from(pcm16kChunk.subarray(0, Math.min(pcm16kChunk.length, 1600))),
          emotionHint: emotionHint ?? {},
        }),
      });
      if (!response.ok) {
        throw new Error(`Audio2Face loopback bridge returned HTTP ${response.status}`);
      }
      const payload = await readBoundedJsonResponse<Partial<Audio2Face3DFrame>>(response);
      const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
      const meta = parseNeuralWorkerMetadata(payload);
      return {
        timestampMs: typeof payload.timestampMs === "number" ? payload.timestampMs : Date.now(),
        arkit52: payload.arkit52 && typeof payload.arkit52 === "object" ? payload.arkit52 : {},
        ...(payload.emotion ? { emotion: payload.emotion } : {}),
        ...(meta.provider ? { provider: meta.provider } : {}),
        ...(meta.modelBackend ? { modelBackend: meta.modelBackend } : {}),
        ...(meta.paramCount !== undefined ? { paramCount: meta.paramCount } : {}),
        ...(meta.tensorShape ? { tensorShape: meta.tensorShape } : {}),
        inferenceMs:
          meta.inferenceMs !== undefined
            ? meta.inferenceMs
            : Math.max(0.1, Number((t1 - t0).toFixed(3))),
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

export type Audio2Face3DInferenceProvider = (
  pcm16kChunk: Float32Array,
  emotionHint?: Audio2FaceEmotionVector,
) => Promise<Audio2Face3DFrame> | Audio2Face3DFrame;

/**
 * Opt-in `Audio2Face-3D Regression v2.3.1` adapter with 0-VRAM heuristic visemes as default.
 */
export class Audio2Face3DAdapter {
  private eligibilityOptions: NeuralAdapterEligibilityOptions;
  private readonly fetchImpl?: typeof fetch;
  private readonly fetchTimeoutMs?: number;
  private infer?: Audio2Face3DInferenceProvider;
  private configuredProviderSource: Exclude<NeuralFaceInferenceSource, "heuristic-zero-vram">;
  private latestFrame: Audio2Face3DFrame | null = null;
  private latestFrameSource: NeuralFaceInferenceSource = "heuristic-zero-vram";
  private latestFrameAtMs = 0;
  private latestHeuristicViseme: VisemeFrame | null = null;
  private lastInferenceMs: number | null = null;
  private lastModelBackend: NeuralModelBackend | null = null;
  private lastModelProvider: string | null = null;
  private lastModelParamCount: number | null = null;
  private lastTensorShape: number[] | null = null;
  private consecutiveFailures = 0;
  private framesProcessed = 0;
  private readonly avSync = new AvSyncClockTracker();

  constructor(
    options: {
      eligibility?: NeuralAdapterEligibilityOptions;
      infer?: Audio2Face3DInferenceProvider;
      inferenceSource?: Exclude<NeuralFaceInferenceSource, "heuristic-zero-vram">;
      fetchImpl?: typeof fetch;
      fetchTimeoutMs?: number;
    } = {},
  ) {
    this.fetchImpl = options.fetchImpl;
    this.fetchTimeoutMs = options.fetchTimeoutMs;
    this.eligibilityOptions = {
      userOptIn: false,
      ...(options.eligibility ?? {}),
    };
    if (options.infer) {
      this.infer = options.infer;
      this.configuredProviderSource =
        options.inferenceSource ??
        (options.eligibility?.onnxLocalActive ? "onnx-local" : "loopback-neural");
    } else if (options.eligibility?.inferenceEndpointUrl) {
      const loopback = createLoopbackAudio2FaceProvider(
        options.eligibility.inferenceEndpointUrl,
        options.fetchImpl,
        options.fetchTimeoutMs,
      );
      if (loopback) {
        this.infer = loopback;
        this.configuredProviderSource = "loopback-neural";
      } else {
        this.configuredProviderSource = "audio-dsp-arkit52";
      }
    } else {
      this.configuredProviderSource = options.eligibility?.onnxLocalActive
        ? "onnx-local"
        : "audio-dsp-arkit52";
    }
  }

  hasExternalProvider(): boolean {
    return this.infer !== undefined;
  }

  updateEligibility(patch: Partial<NeuralAdapterEligibilityOptions>): NeuralAdapterEligibility {
    const prevUrl = this.eligibilityOptions.inferenceEndpointUrl;
    this.eligibilityOptions = { ...this.eligibilityOptions, ...patch };
    if (
      patch.inferenceEndpointUrl !== undefined &&
      patch.inferenceEndpointUrl !== prevUrl
    ) {
      this.consecutiveFailures = 0;
      this.framesProcessed = 0;
      this.clearModelMetadata();
      const loopback = createLoopbackAudio2FaceProvider(
        patch.inferenceEndpointUrl,
        this.fetchImpl,
        this.fetchTimeoutMs,
      );
      if (loopback) {
        this.infer = loopback;
        this.configuredProviderSource = "loopback-neural";
        if (this.latestFrameSource === "audio-dsp-arkit52") {
          this.latestFrame = null;
          this.latestFrameSource = "heuristic-zero-vram";
        }
      } else {
        this.infer = undefined;
        this.configuredProviderSource = this.eligibilityOptions.onnxLocalActive
          ? "onnx-local"
          : "audio-dsp-arkit52";
        if (this.latestFrameSource === "loopback-neural") {
          this.latestFrame = null;
          this.latestFrameSource = "heuristic-zero-vram";
        }
      }
    } else if (patch.onnxLocalActive === true && !this.infer) {
      this.configuredProviderSource = "onnx-local";
    }
    const elig = this.getEligibility();
    if (!elig.eligible) {
      this.latestFrame = null;
      this.latestFrameSource = "heuristic-zero-vram";
      this.clearModelMetadata();
    }
    return elig;
  }

  private clearModelMetadata(): void {
    this.lastModelBackend = null;
    this.lastModelProvider = null;
    this.lastModelParamCount = null;
    this.lastTensorShape = null;
  }

  private captureFrameMetadata(frame: Audio2Face3DFrame): void {
    this.lastModelBackend = frame.modelBackend ?? null;
    this.lastModelProvider = frame.provider ?? null;
    this.lastModelParamCount =
      typeof frame.paramCount === "number" && Number.isInteger(frame.paramCount)
        ? frame.paramCount
        : null;
    this.lastTensorShape =
      Array.isArray(frame.tensorShape) && frame.tensorShape.length > 0
        ? [...frame.tensorShape]
        : null;
  }

  getEligibility(): NeuralAdapterEligibility {
    return evaluateNeuralAvatarAdapterEligibility(this.eligibilityOptions, {
      minVramGb: AUDIO2FACE_3D_PROFILE.minVramGb,
      minFreeVramGb: AUDIO2FACE_3D_PROFILE.minFreeVramGb,
      label: AUDIO2FACE_3D_PROFILE.name,
    });
  }

  /** Feeds a 0-VRAM heuristic viseme fallback frame. */
  setHeuristicViseme(viseme: VisemeFrame | null): void {
    this.latestHeuristicViseme = viseme;
  }

  /** Feeds a pre-decoded Audio2Face-3D frame (or drops it cleanly when neural mode is ineligible). */
  pushNeuralFrame(
    frame: Audio2Face3DFrame,
    source?: Exclude<NeuralFaceInferenceSource, "heuristic-zero-vram">,
  ): boolean {
    if (!this.getEligibility().eligible) {
      this.latestFrame = null;
      this.latestFrameSource = "heuristic-zero-vram";
      return false;
    }
    this.latestFrame = frame;
    this.latestFrameSource = source ?? this.configuredProviderSource;
    this.latestFrameAtMs = frame.timestampMs || Date.now();
    this.framesProcessed += 1;
    if (typeof frame.inferenceMs === "number" && Number.isFinite(frame.inferenceMs)) {
      this.lastInferenceMs = frame.inferenceMs;
    }
    this.captureFrameMetadata(frame);
    return true;
  }

  /**
   * Production live-speech DSP ARKit-52 feeder invoked by the stage when Astra speaks and
   * no external loopback/ONNX frame has arrived within the last 250 ms.
   */
  feedLiveSpeechEnvelope(input: DspArkit52Input): boolean {
    if (!this.getEligibility().eligible) {
      this.latestFrame = null;
      this.latestFrameSource = "heuristic-zero-vram";
      return false;
    }
    const nowMs = input.timestampMs ?? Date.now();
    // When a healthy external loopback/ONNX provider is configured, let it own live inference
    // instead of overwriting telemetry with DSP fallback between PCM chunks.
    if (this.infer && this.consecutiveFailures === 0) {
      return false;
    }
    // Do not overwrite a fresh loopback/ONNX external neural frame.
    if (
      this.latestFrame &&
      (this.latestFrameSource === "loopback-neural" || this.latestFrameSource === "onnx-local") &&
      nowMs - this.latestFrameAtMs < 250
    ) {
      return false;
    }
    const peakViseme = Math.max(
      input.visemeWeights?.A ?? 0,
      input.visemeWeights?.I ?? 0,
      input.visemeWeights?.U ?? 0,
      input.visemeWeights?.E ?? 0,
      input.visemeWeights?.O ?? 0,
      input.dominantViseme?.weight ?? 0,
    );
    const activeEnergy = Math.max(clamp01(input.energy), peakViseme);
    if (activeEnergy <= 0.01 && !input.pcm16kChunk) {
      if (this.latestFrameSource === "audio-dsp-arkit52") {
        this.latestFrame = null;
      }
      return false;
    }
    const frame = synthesizeDspArkit52Frame({ ...input, timestampMs: nowMs });
    this.latestFrame = frame;
    this.latestFrameSource = "audio-dsp-arkit52";
    this.latestFrameAtMs = nowMs;
    this.framesProcessed += 1;
    this.lastInferenceMs = frame.inferenceMs ?? this.lastInferenceMs;
    this.clearModelMetadata();
    return true;
  }

  /** Runs the pluggable Audio2Face-3D provider (or live DSP ARKit-52 synthesizer) on a 16 kHz audio chunk. */
  async processAudioChunk(
    pcm16kChunk: Float32Array,
    emotionHint?: Audio2FaceEmotionVector,
  ): Promise<MappedFacialMorphTargets> {
    if (!this.getEligibility().eligible) {
      this.latestFrame = null;
      this.latestFrameSource = "heuristic-zero-vram";
      return mapHeuristicVisemeToVrmAndPmx(this.latestHeuristicViseme);
    }
    if (!this.infer) {
      const frame = synthesizeDspArkit52Frame({
        pcm16kChunk,
        dominantViseme: this.latestHeuristicViseme,
        emotionHint,
      });
      this.consecutiveFailures = 0;
      this.lastInferenceMs = frame.inferenceMs ?? 0.1;
      this.clearModelMetadata();
      this.latestFrame = frame;
      this.latestFrameSource = "audio-dsp-arkit52";
      this.latestFrameAtMs = frame.timestampMs;
      this.framesProcessed += 1;
      return {
        ...mapArkit52ToVrmAndPmx(frame.arkit52, frame.emotion ?? emotionHint),
        inferenceSource: "audio-dsp-arkit52",
        modelBackend: null,
        inferenceMs: this.lastInferenceMs,
      };
    }
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    try {
      const frame = await this.infer(pcm16kChunk, emotionHint);
      this.consecutiveFailures = 0;
      this.lastInferenceMs =
        frame.inferenceMs ??
        Math.max(0, (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0);
      this.captureFrameMetadata(frame);
      this.latestFrame = frame;
      this.latestFrameSource = this.configuredProviderSource;
      this.latestFrameAtMs = frame.timestampMs || Date.now();
      this.framesProcessed += 1;
      return {
        ...mapArkit52ToVrmAndPmx(frame.arkit52, frame.emotion ?? emotionHint),
        inferenceSource: this.latestFrameSource,
        modelBackend: this.lastModelBackend,
        inferenceMs: this.lastInferenceMs,
      };
    } catch {
      this.consecutiveFailures += 1;
      this.latestFrame = null;
      this.latestFrameSource = "heuristic-zero-vram";
      this.clearModelMetadata();
      return mapHeuristicVisemeToVrmAndPmx(this.latestHeuristicViseme);
    }
  }

  /** Samples current VRM 1.0 + PMX morph weights synchronously at 60 FPS. */
  sampleMorphTargets(): MappedFacialMorphTargets {
    if (this.latestFrame && this.getEligibility().eligible) {
      return {
        ...mapArkit52ToVrmAndPmx(this.latestFrame.arkit52, this.latestFrame.emotion),
        inferenceSource: this.latestFrameSource,
        modelBackend: this.lastModelBackend,
        inferenceMs: this.lastInferenceMs,
      };
    }
    return mapHeuristicVisemeToVrmAndPmx(this.latestHeuristicViseme);
  }

  getTelemetry(): NeuralFaceAdapterTelemetry {
    const eligibility = this.getEligibility();
    const totalVramGb =
      typeof this.eligibilityOptions.totalVramGb === "number" &&
      Number.isFinite(this.eligibilityOptions.totalVramGb)
        ? Number(this.eligibilityOptions.totalVramGb.toFixed(1))
        : 0;
    const freeVramGb =
      typeof this.eligibilityOptions.freeVramGb === "number" &&
      Number.isFinite(this.eligibilityOptions.freeVramGb)
        ? Number(this.eligibilityOptions.freeVramGb.toFixed(1))
        : null;
    const activeSource: NeuralFaceInferenceSource = !eligibility.eligible
      ? "heuristic-zero-vram"
      : this.latestFrameSource !== "heuristic-zero-vram"
        ? this.latestFrameSource
        : this.infer && this.consecutiveFailures > 0
          ? "heuristic-zero-vram"
          : this.configuredProviderSource;
    return {
      ...eligibility,
      profileId: AUDIO2FACE_3D_PROFILE.id,
      gpuVramGb: totalVramGb,
      gpuFreeVramGb: freeVramGb,
      gpuName: this.eligibilityOptions.gpuName ?? null,
      inferenceSource: activeSource,
      modelBackend: activeSource === "heuristic-zero-vram" ? null : this.lastModelBackend,
      modelProvider: activeSource === "heuristic-zero-vram" ? null : this.lastModelProvider,
      modelParamCount: activeSource === "heuristic-zero-vram" ? null : this.lastModelParamCount,
      lastTensorShape:
        activeSource === "heuristic-zero-vram" || !this.lastTensorShape
          ? null
          : [...this.lastTensorShape],
      framesProcessed: this.framesProcessed,
      lastInferenceMs: this.lastInferenceMs,
      consecutiveFailures: this.consecutiveFailures,
    };
  }

  getStatus(): NeuralFaceAdapterTelemetry & {
    eligibility: NeuralAdapterEligibility;
  } {
    const telemetry = this.getTelemetry();
    return {
      ...telemetry,
      eligibility: {
        eligible: telemetry.eligible,
        mode: telemetry.mode,
        reason: telemetry.reason,
      },
    };
  }

  /** Synchronizes the latest Audio2Face-3D/heuristic frame against the audio playback clock (`|Δ_AV| <= 30 ms`). */
  syncAudioClock(audioClockMs: number, frameTimestampMs?: number): AvSyncFrameMeasurement {
    const visualTs =
      frameTimestampMs ?? (this.latestFrame ? this.latestFrameAtMs : audioClockMs);
    return this.avSync.recordFrame(audioClockMs, visualTs);
  }

  /** Returns live AV-sync drift compensation telemetry for facial animation frames. */
  getAvSyncTelemetry(): AvSyncTelemetry {
    return this.avSync.getTelemetry();
  }

  reset(): void {
    this.latestFrame = null;
    this.latestFrameSource = "heuristic-zero-vram";
    this.latestHeuristicViseme = null;
    this.avSync.reset();
    this.clearModelMetadata();
  }
}

// --- 3. DiffSHEG / GestureLSM Streaming Upper-Body Co-Speech Gestures -----

export const UPPER_BODY_GESTURE_BONES = [
  "spine",
  "chest",
  "upperChest",
  "leftShoulder",
  "rightShoulder",
  "leftUpperArm",
  "rightUpperArm",
  "leftLowerArm",
  "rightLowerArm",
  "leftHand",
  "rightHand",
] as const;

export type UpperBodyGestureBone = (typeof UPPER_BODY_GESTURE_BONES)[number];

export interface EulerDeltaDeg {
  pitchDeg: number;
  yawDeg: number;
  rollDeg: number;
}

export interface NeuralUpperBodyPoseDeltaFrame {
  timestampMs: number;
  engine: NeuralGestureEngineId;
  /** Per-bone upper-body pose deltas in degrees (SMPL-X retargeted). */
  bones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>>;
  /** Optional overall expressiveness weight in `[0, 1]`. */
  energy?: number;
  inferenceMs?: number;
  provider?: string;
  modelBackend?: NeuralModelBackend;
  paramCount?: number;
  tensorShape?: number[];
}

export interface RetargetedUpperBodyPose {
  source: "diffsheg" | "gesturelsm" | "heuristic-zero-vram";
  inferenceSource?: NeuralGestureInferenceSource;
  modelBackend?: NeuralModelBackend | null;
  inferenceMs?: number | null;
  boneRotations: Partial<Record<UpperBodyGestureBone, QuatTuple>>;
  /** Smoothed upper-body Euler deltas (degrees) before quaternion conversion for downstream FK clearance clamping. */
  smoothedEulerDegrees?: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>>;
  clampedForSeatedPerch: boolean;
}

export interface CoSpeechProsodyInput {
  speakingLevel: number;
  phrasePhaseSec: number;
  emphasis?: number;
  nodDrive?: number;
  postureEnergy?: number;
  mood?: string;
  timestampMs?: number;
}

/**
 * Synthesizes real-time SMPL-X upper-body pose deltas from live speech energy, phrase cadence,
 * prosodic emphasis, and companion mood (honest `inferenceSource: "prosody-smplx-stream"`).
 */
export function synthesizeCoSpeechGestureFrame(
  input: CoSpeechProsodyInput,
  engine: NeuralGestureEngineId = "gesturelsm",
): NeuralUpperBodyPoseDeltaFrame {
  const energy = clamp01(input.speakingLevel);
  const emphasis = clamp01(input.emphasis);
  const posture = clamp(input.postureEnergy ?? 1, 0.4, 1.4);
  const phase = Number.isFinite(input.phrasePhaseSec) ? input.phrasePhaseSec : 0;
  const mood = (input.mood ?? "neutral").toLowerCase();
  const moodLift =
    mood === "happy" || mood === "playful" || mood === "bright"
      ? 1.2
      : mood === "sad" || mood === "calm"
        ? 0.65
        : 1.0;
  const amp = clamp(energy * posture * moodLift + emphasis * 0.25, 0, 1.35);

  const beatPrimary = Math.sin(phase * 3.4);
  const beatCounter = Math.cos(phase * 2.3 + 0.5);
  const beatWrist = Math.sin(phase * 5.2 + 0.8);

  return {
    timestampMs: input.timestampMs ?? Date.now(),
    engine,
    energy: clamp01(amp),
    bones: {
      spine: {
        pitchDeg: beatPrimary * 2.2 * amp,
        yawDeg: beatCounter * 3.1 * amp,
        rollDeg: beatPrimary * 1.4 * amp,
      },
      chest: {
        pitchDeg: (beatPrimary * 3.0 + (input.nodDrive ?? 0) * 2.5) * amp,
        yawDeg: beatCounter * 4.5 * amp,
        rollDeg: -beatPrimary * 2.0 * amp,
      },
      leftShoulder: {
        pitchDeg: beatPrimary * 2.4 * amp,
        yawDeg: -1.5 * amp,
        rollDeg: 2.2 * amp,
      },
      rightShoulder: {
        pitchDeg: -beatPrimary * 2.4 * amp,
        yawDeg: 1.5 * amp,
        rollDeg: -2.2 * amp,
      },
      leftUpperArm: {
        pitchDeg: 6 + beatPrimary * 9.5 * amp,
        yawDeg: beatCounter * 5.0 * amp,
        rollDeg: 6 + Math.abs(beatPrimary) * 8.0 * amp,
      },
      rightUpperArm: {
        pitchDeg: 7 - beatPrimary * 10.5 * amp,
        yawDeg: -beatCounter * 5.5 * amp,
        rollDeg: -6 - Math.abs(beatCounter) * 8.5 * amp,
      },
      leftLowerArm: {
        pitchDeg: 16 + (beatPrimary * 0.5 + 0.5) * 18 * amp,
        yawDeg: beatCounter * 6 * amp,
        rollDeg: beatWrist * 4 * amp,
      },
      rightLowerArm: {
        pitchDeg: 18 + (-beatPrimary * 0.5 + 0.5) * 20 * amp,
        yawDeg: -beatCounter * 6 * amp,
        rollDeg: -beatWrist * 4 * amp,
      },
      leftHand: {
        pitchDeg: beatWrist * 12 * amp,
        yawDeg: beatCounter * 7 * amp,
        rollDeg: beatPrimary * 9 * amp,
      },
      rightHand: {
        pitchDeg: -beatWrist * 13 * amp,
        yawDeg: -beatCounter * 7 * amp,
        rollDeg: -beatPrimary * 9 * amp,
      },
    },
  };
}

export type CoSpeechGestureInferenceProvider = (
  input: CoSpeechProsodyInput,
) => Promise<NeuralUpperBodyPoseDeltaFrame> | NeuralUpperBodyPoseDeltaFrame;

/**
 * Creates a strict loopback-only HTTP DiffSHEG/GestureLSM inference provider (`127.0.0.1` / `localhost`).
 * Returns `null` fail-closed for any remote/non-loopback URL.
 * Enforces `redirect: "error"` and a bounded abort timeout to prevent loopback redirect bypasses
 * or renderer stalls.
 */
/** Strictly sanitizes untrusted sidecar/caller upper-body pose deltas (prototype-pollution & NaN safe). */
function sanitizeUpperBodyBones(
  raw: unknown,
): Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>> {
  const clean: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean;
  const obj = raw as Record<string, unknown>;
  for (const bone of UPPER_BODY_GESTURE_BONES) {
    if (!Object.prototype.hasOwnProperty.call(obj, bone)) continue;
    const entry = obj[bone];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const pitchDeg = typeof rec["pitchDeg"] === "number" && Number.isFinite(rec["pitchDeg"]) ? rec["pitchDeg"] : 0;
    const yawDeg = typeof rec["yawDeg"] === "number" && Number.isFinite(rec["yawDeg"]) ? rec["yawDeg"] : 0;
    const rollDeg = typeof rec["rollDeg"] === "number" && Number.isFinite(rec["rollDeg"]) ? rec["rollDeg"] : 0;
    clean[bone] = { pitchDeg, yawDeg, rollDeg };
  }
  return clean;
}

export function createLoopbackCoSpeechGestureProvider(
  endpointUrl: string,
  engine: NeuralGestureEngineId = "gesturelsm",
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs = LOOPBACK_NEURAL_FETCH_TIMEOUT_MS,
): CoSpeechGestureInferenceProvider | null {
  const validated = validateLoopbackNeuralEndpoint(endpointUrl);
  if (!validated || typeof fetchImpl !== "function") return null;
  const targetUrl = validated.toString();
  const effectiveTimeoutMs = Math.max(50, Math.min(15_000, Math.trunc(timeoutMs)));
  return async (input: CoSpeechProsodyInput) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
    try {
      const response = await fetchImpl(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        signal: controller.signal,
        body: JSON.stringify({ engine, ...input }),
      });
      if (!response.ok) {
        throw new Error(`Co-speech gesture loopback bridge returned HTTP ${response.status}`);
      }
      const payload = await readBoundedJsonResponse<Partial<NeuralUpperBodyPoseDeltaFrame>>(response);
      const meta = parseNeuralWorkerMetadata(payload);
      return {
        timestampMs: typeof payload.timestampMs === "number" ? payload.timestampMs : Date.now(),
        engine: payload.engine === "diffsheg" || payload.engine === "gesturelsm" ? payload.engine : engine,
        bones: sanitizeUpperBodyBones(payload.bones),
        ...(typeof payload.energy === "number" ? { energy: payload.energy } : {}),
        ...(meta.provider ? { provider: meta.provider } : {}),
        ...(meta.modelBackend ? { modelBackend: meta.modelBackend } : {}),
        ...(meta.paramCount !== undefined ? { paramCount: meta.paramCount } : {}),
        ...(meta.tensorShape ? { tensorShape: meta.tensorShape } : {}),
        ...(meta.inferenceMs !== undefined ? { inferenceMs: meta.inferenceMs } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Retargets SMPL-X upper-body euler deltas into VRM humanoid quaternions with physiological joint
 * limits AND a seated/perched wrist clamp preventing hands from floating or clipping through titlebars.
 */
export function retargetSmplxUpperBodyToVrm(
  bones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>>,
  options: { seatedBlend?: number; energyScale?: number } = {},
): { boneRotations: Partial<Record<UpperBodyGestureBone, QuatTuple>>; clampedForSeatedPerch: boolean } {
  const seated = clamp(options.seatedBlend ?? 0, 0, 1);
  const scale = clamp(options.energyScale ?? 1, 0, 1.5);
  const boneRotations: Partial<Record<UpperBodyGestureBone, QuatTuple>> = {};
  let clampedForSeatedPerch = false;

  for (const bone of UPPER_BODY_GESTURE_BONES) {
    const raw = bones[bone];
    if (!raw) continue;
    const rawPitch = Number.isFinite(raw.pitchDeg) ? raw.pitchDeg : 0;
    const rawYaw = Number.isFinite(raw.yawDeg) ? raw.yawDeg : 0;
    const rawRoll = Number.isFinite(raw.rollDeg) ? raw.rollDeg : 0;
    let pitch = clamp(rawPitch * scale, -45, 45);
    let yaw = clamp(rawYaw * scale, -45, 45);
    let roll = clamp(rawRoll * scale, -45, 45);

    if (bone === "spine" || bone === "chest" || bone === "upperChest") {
      pitch = clamp(pitch, -14, 14);
      yaw = clamp(yaw, -18, 18);
      roll = clamp(roll, -12, 12);
    } else if (bone === "leftUpperArm" || bone === "rightUpperArm") {
      // Prevent perched/seated arms from pitching downward into the titlebar or splaying out
      const maxDownPitch = seated > 0.25 ? 18 : 38;
      const clampedPitch = clamp(pitch, -32, maxDownPitch);
      const maxRoll = seated > 0.25 ? 24 : 42;
      const clampedRoll = clamp(roll, -maxRoll, maxRoll);
      if (clampedPitch !== pitch || clampedRoll !== roll) clampedForSeatedPerch = true;
      pitch = clampedPitch;
      roll = clampedRoll;
    } else if (bone === "leftLowerArm" || bone === "rightLowerArm") {
      // Natural elbow flexion only (never hyperextend backward)
      const minFlex = seated > 0.25 ? 8 : 0;
      const clampedPitch = clamp(pitch, minFlex, 85);
      if (clampedPitch !== pitch) clampedForSeatedPerch = true;
      pitch = clampedPitch;
      yaw = clamp(yaw, -20, 20);
      roll = clamp(roll, -15, 15);
    } else if (bone === "leftHand" || bone === "rightHand") {
      const wristCap = seated > 0.25 ? 18 : 30;
      const clampedPitch = clamp(pitch, -wristCap, wristCap);
      const clampedRoll = clamp(roll, -wristCap, wristCap);
      if (clampedPitch !== pitch || clampedRoll !== roll) clampedForSeatedPerch = true;
      pitch = clampedPitch;
      yaw = clamp(yaw, -20, 20);
      roll = clampedRoll;
    }

    boneRotations[bone] = eulerDegToQuat(pitch, yaw, roll);
  }

  return { boneRotations, clampedForSeatedPerch };
}

/**
 * Opt-in streaming `DiffSHEG` / `GestureLSM` upper-body co-speech gesture adapter.
 * Defaults strictly to 0-VRAM procedural heuristic gestures (`source: "heuristic-zero-vram"`).
 */
export class StreamingCoSpeechGestureAdapter {
  private engine: NeuralGestureEngineId;
  private eligibilityOptions: NeuralAdapterEligibilityOptions;
  private readonly fetchImpl?: typeof fetch;
  private readonly fetchTimeoutMs?: number;
  private infer?: CoSpeechGestureInferenceProvider;
  private configuredProviderSource: Exclude<NeuralGestureInferenceSource, "heuristic-zero-vram">;
  private targetBones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>> = {};
  private smoothedBones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>> = {};
  private hasNeuralFrame = false;
  private latestFrameSource: NeuralGestureInferenceSource = "heuristic-zero-vram";
  private latestFrameAtMs = 0;
  private lastInferenceMs: number | null = null;
  private lastModelBackend: NeuralModelBackend | null = null;
  private lastModelProvider: string | null = null;
  private lastModelParamCount: number | null = null;
  private lastTensorShape: number[] | null = null;
  private consecutiveFailures = 0;
  private framesProcessed = 0;
  private elapsedSec = 0;
  private readonly avSync = new AvSyncClockTracker();

  constructor(
    options: {
      engine?: NeuralGestureEngineId;
      eligibility?: NeuralAdapterEligibilityOptions;
      infer?: CoSpeechGestureInferenceProvider;
      inferenceSource?: Exclude<NeuralGestureInferenceSource, "heuristic-zero-vram">;
      fetchImpl?: typeof fetch;
      fetchTimeoutMs?: number;
    } = {},
  ) {
    this.engine = options.engine ?? "gesturelsm";
    this.fetchImpl = options.fetchImpl;
    this.fetchTimeoutMs = options.fetchTimeoutMs;
    this.eligibilityOptions = {
      userOptIn: false,
      ...(options.eligibility ?? {}),
    };
    if (options.infer) {
      this.infer = options.infer;
      this.configuredProviderSource =
        options.inferenceSource ??
        (options.eligibility?.onnxLocalActive ? "onnx-local" : "loopback-neural");
    } else if (options.eligibility?.inferenceEndpointUrl) {
      const loopback = createLoopbackCoSpeechGestureProvider(
        options.eligibility.inferenceEndpointUrl,
        this.engine,
        options.fetchImpl,
        options.fetchTimeoutMs,
      );
      if (loopback) {
        this.infer = loopback;
        this.configuredProviderSource = "loopback-neural";
      } else {
        this.configuredProviderSource = "prosody-smplx-stream";
      }
    } else {
      this.configuredProviderSource = options.eligibility?.onnxLocalActive
        ? "onnx-local"
        : "prosody-smplx-stream";
    }
  }

  hasExternalProvider(): boolean {
    return this.infer !== undefined;
  }

  setEngine(engine: NeuralGestureEngineId): void {
    this.engine = engine;
  }

  updateEligibility(patch: Partial<NeuralAdapterEligibilityOptions>): NeuralAdapterEligibility {
    const prevUrl = this.eligibilityOptions.inferenceEndpointUrl;
    this.eligibilityOptions = { ...this.eligibilityOptions, ...patch };
    if (
      patch.inferenceEndpointUrl !== undefined &&
      patch.inferenceEndpointUrl !== prevUrl
    ) {
      this.consecutiveFailures = 0;
      this.framesProcessed = 0;
      this.clearModelMetadata();
      const loopback = createLoopbackCoSpeechGestureProvider(
        patch.inferenceEndpointUrl,
        this.engine,
        this.fetchImpl,
        this.fetchTimeoutMs,
      );
      if (loopback) {
        this.infer = loopback;
        this.configuredProviderSource = "loopback-neural";
        if (this.latestFrameSource === "prosody-smplx-stream") {
          this.hasNeuralFrame = false;
          this.latestFrameSource = "heuristic-zero-vram";
        }
      } else {
        this.infer = undefined;
        this.configuredProviderSource = this.eligibilityOptions.onnxLocalActive
          ? "onnx-local"
          : "prosody-smplx-stream";
        if (this.latestFrameSource === "loopback-neural") {
          this.hasNeuralFrame = false;
          this.latestFrameSource = "heuristic-zero-vram";
        }
      }
    } else if (patch.onnxLocalActive === true && !this.infer) {
      this.configuredProviderSource = "onnx-local";
    }
    const elig = this.getEligibility();
    if (!elig.eligible) {
      this.targetBones = {};
      this.smoothedBones = {};
      this.hasNeuralFrame = false;
      this.latestFrameSource = "heuristic-zero-vram";
      this.clearModelMetadata();
    }
    return elig;
  }

  private clearModelMetadata(): void {
    this.lastModelBackend = null;
    this.lastModelProvider = null;
    this.lastModelParamCount = null;
    this.lastTensorShape = null;
  }

  private captureFrameMetadata(frame: NeuralUpperBodyPoseDeltaFrame): void {
    this.lastModelBackend = frame.modelBackend ?? null;
    this.lastModelProvider = frame.provider ?? null;
    this.lastModelParamCount =
      typeof frame.paramCount === "number" && Number.isInteger(frame.paramCount)
        ? frame.paramCount
        : null;
    this.lastTensorShape =
      Array.isArray(frame.tensorShape) && frame.tensorShape.length > 0
        ? [...frame.tensorShape]
        : null;
  }

  getEligibility(): NeuralAdapterEligibility {
    const profile = CO_SPEECH_GESTURE_PROFILES[this.engine];
    return evaluateNeuralAvatarAdapterEligibility(this.eligibilityOptions, {
      minVramGb: profile.minVramGb,
      minFreeVramGb: profile.minFreeVramGb,
      label: profile.name,
    });
  }

  /** Pushes one streamed DiffSHEG / GestureLSM upper-body pose-delta frame (30 Hz -> 60 FPS smoothed). */
  pushPoseDeltaFrame(
    frame: NeuralUpperBodyPoseDeltaFrame,
    source?: Exclude<NeuralGestureInferenceSource, "heuristic-zero-vram">,
  ): boolean {
    if (!this.getEligibility().eligible) {
      this.hasNeuralFrame = false;
      this.targetBones = {};
      this.latestFrameSource = "heuristic-zero-vram";
      return false;
    }
    this.engine = frame.engine;
    this.targetBones = sanitizeUpperBodyBones(frame.bones);
    this.hasNeuralFrame = true;
    this.latestFrameSource = source ?? this.configuredProviderSource;
    this.latestFrameAtMs = frame.timestampMs || Date.now();
    this.framesProcessed += 1;
    if (typeof frame.inferenceMs === "number" && Number.isFinite(frame.inferenceMs)) {
      this.lastInferenceMs = frame.inferenceMs;
    }
    this.captureFrameMetadata(frame);
    return true;
  }

  /**
   * Production live-speech prosody/cadence/mood feeder generating per-frame SMPL-X upper-body
   * pose deltas when opted in on >= 16 GB VRAM hardware. Returns `false` when silent or ineligible.
   */
  feedSpeechProsody(input: CoSpeechProsodyInput): boolean {
    if (!this.getEligibility().eligible) {
      this.hasNeuralFrame = false;
      this.targetBones = {};
      this.latestFrameSource = "heuristic-zero-vram";
      return false;
    }
    const nowMs = input.timestampMs ?? Date.now();
    // When a healthy external loopback/ONNX provider is configured, let it own live inference.
    if (this.infer && this.consecutiveFailures === 0) {
      return false;
    }
    // Preserve fresh external loopback/ONNX neural frames when streaming.
    if (
      this.hasNeuralFrame &&
      (this.latestFrameSource === "loopback-neural" || this.latestFrameSource === "onnx-local") &&
      nowMs - this.latestFrameAtMs < 250
    ) {
      return false;
    }
    if (clamp01(input.speakingLevel) <= 0.01) {
      if (this.latestFrameSource === "prosody-smplx-stream") {
        this.targetBones = {};
      }
      return false;
    }
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const frame = synthesizeCoSpeechGestureFrame({ ...input, timestampMs: nowMs }, this.engine);
    const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
    this.targetBones = { ...frame.bones };
    this.hasNeuralFrame = true;
    this.latestFrameSource = "prosody-smplx-stream";
    this.latestFrameAtMs = nowMs;
    this.lastInferenceMs = Math.max(0.05, Number((t1 - t0).toFixed(3)));
    this.clearModelMetadata();
    this.framesProcessed += 1;
    return true;
  }

  /** Queries optional loopback/ONNX co-speech gesture provider asynchronously, falling back cleanly on error. */
  async requestNeuralGestureFrame(input: CoSpeechProsodyInput): Promise<boolean> {
    if (!this.getEligibility().eligible) return false;
    if (!this.infer) return this.feedSpeechProsody(input);
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    try {
      const frame = await this.infer(input);
      const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
      this.consecutiveFailures = 0;
      this.lastInferenceMs =
        typeof frame.inferenceMs === "number" && Number.isFinite(frame.inferenceMs)
          ? frame.inferenceMs
          : Math.max(0.05, Number((t1 - t0).toFixed(3)));
      return this.pushPoseDeltaFrame(frame, this.configuredProviderSource);
    } catch {
      this.consecutiveFailures += 1;
      this.hasNeuralFrame = false;
      this.latestFrameSource = "heuristic-zero-vram";
      this.clearModelMetadata();
      return false;
    }
  }

  /** Synchronizes the latest co-speech gesture frame against the audio playback clock (`|Δ_AV| <= 30 ms`). */
  syncAudioClock(audioClockMs: number, frameTimestampMs?: number): AvSyncFrameMeasurement {
    const visualTs =
      frameTimestampMs ?? (this.hasNeuralFrame ? this.latestFrameAtMs : audioClockMs);
    return this.avSync.recordFrame(audioClockMs, visualTs);
  }

  /** Returns live AV-sync drift compensation telemetry for co-speech upper-body gestures. */
  getAvSyncTelemetry(): AvSyncTelemetry {
    return this.avSync.getTelemetry();
  }

  /** Clears neural gesture stream cleanly back to 0-VRAM heuristic rest. */
  clearStream(): void {
    this.targetBones = {};
    this.hasNeuralFrame = false;
    this.latestFrameSource = "heuristic-zero-vram";
    this.avSync.reset();
    this.clearModelMetadata();
  }

  getTelemetry(): NeuralGestureAdapterTelemetry {
    const eligibility = this.getEligibility();
    const totalVramGb =
      typeof this.eligibilityOptions.totalVramGb === "number" &&
      Number.isFinite(this.eligibilityOptions.totalVramGb)
        ? Number(this.eligibilityOptions.totalVramGb.toFixed(1))
        : 0;
    const freeVramGb =
      typeof this.eligibilityOptions.freeVramGb === "number" &&
      Number.isFinite(this.eligibilityOptions.freeVramGb)
        ? Number(this.eligibilityOptions.freeVramGb.toFixed(1))
        : null;
    const activeSource: NeuralGestureInferenceSource = !eligibility.eligible
      ? "heuristic-zero-vram"
      : this.latestFrameSource !== "heuristic-zero-vram"
        ? this.latestFrameSource
        : this.infer && this.consecutiveFailures > 0
          ? "heuristic-zero-vram"
          : this.configuredProviderSource;
    return {
      ...eligibility,
      engine: this.engine,
      gpuVramGb: totalVramGb,
      gpuFreeVramGb: freeVramGb,
      gpuName: this.eligibilityOptions.gpuName ?? null,
      inferenceSource: activeSource,
      modelBackend: activeSource === "heuristic-zero-vram" ? null : this.lastModelBackend,
      modelProvider: activeSource === "heuristic-zero-vram" ? null : this.lastModelProvider,
      modelParamCount: activeSource === "heuristic-zero-vram" ? null : this.lastModelParamCount,
      lastTensorShape:
        activeSource === "heuristic-zero-vram" || !this.lastTensorShape
          ? null
          : [...this.lastTensorShape],
      framesProcessed: this.framesProcessed,
      lastInferenceMs: this.lastInferenceMs,
      consecutiveFailures: this.consecutiveFailures,
    };
  }

  getStatus(): NeuralGestureAdapterTelemetry & {
    eligibility: NeuralAdapterEligibility;
  } {
    const telemetry = this.getTelemetry();
    return {
      ...telemetry,
      eligibility: {
        eligible: telemetry.eligible,
        mode: telemetry.mode,
        reason: telemetry.reason,
      },
    };
  }

  /** Steps upper-body pose smoothing at 60 FPS, retargeting to VRM humanoid quaternions. */
  step(
    rawDtSec: number,
    options: { speakingLevel?: number; seatedBlend?: number } = {},
  ): RetargetedUpperBodyPose {
    const dt = clamp(rawDtSec, 0, 0.1);
    this.elapsedSec += dt;
    const alpha = 1 - Math.exp(-14 * dt);
    const eligible = this.getEligibility().eligible;

    if (eligible && this.hasNeuralFrame) {
      for (const bone of UPPER_BODY_GESTURE_BONES) {
        const goal = this.targetBones[bone] ?? { pitchDeg: 0, yawDeg: 0, rollDeg: 0 };
        const cur = this.smoothedBones[bone] ?? { pitchDeg: 0, yawDeg: 0, rollDeg: 0 };
        this.smoothedBones[bone] = {
          pitchDeg: cur.pitchDeg + (goal.pitchDeg - cur.pitchDeg) * alpha,
          yawDeg: cur.yawDeg + (goal.yawDeg - cur.yawDeg) * alpha,
          rollDeg: cur.rollDeg + (goal.rollDeg - cur.rollDeg) * alpha,
        };
      }
      const retargeted = retargetSmplxUpperBodyToVrm(this.smoothedBones, {
        seatedBlend: options.seatedBlend,
      });
      const smoothedEulerDegrees: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>> = {};
      for (const bone of UPPER_BODY_GESTURE_BONES) {
        const entry = this.smoothedBones[bone];
        if (entry) {
          smoothedEulerDegrees[bone] = { ...entry };
        }
      }
      return {
        source: this.engine,
        inferenceSource: this.latestFrameSource,
        modelBackend: this.lastModelBackend,
        inferenceMs: this.lastInferenceMs,
        boneRotations: retargeted.boneRotations,
        smoothedEulerDegrees,
        clampedForSeatedPerch: retargeted.clampedForSeatedPerch,
      };
    }

    // 1-frame Game-Mode / Hands-Off instant fallback: drop immediately to 0-VRAM idle posture
    if (this.eligibilityOptions.gameModeActive === true || this.eligibilityOptions.handsOff === true) {
      this.targetBones = {};
      this.smoothedBones = {};
      this.hasNeuralFrame = false;
      this.latestFrameSource = "heuristic-zero-vram";
      return {
        source: "heuristic-zero-vram",
        inferenceSource: "heuristic-zero-vram",
        boneRotations: {},
        smoothedEulerDegrees: {},
        clampedForSeatedPerch: false,
      };
    }

    // 0-VRAM default heuristic co-speech micro-gestures driven by vocal amplitude
    const voice = clamp01(options.speakingLevel);
    const heuristicBones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>> =
      voice > 0.05 && !this.eligibilityOptions.reducedMotion
        ? {
            chest: {
              pitchDeg: Math.sin(this.elapsedSec * 3.1) * 2.4 * voice,
              yawDeg: Math.cos(this.elapsedSec * 2.2) * 3.0 * voice,
              rollDeg: Math.sin(this.elapsedSec * 1.7) * 1.6 * voice,
            },
            leftLowerArm: {
              pitchDeg: 14 + Math.sin(this.elapsedSec * 4.2) * 8 * voice,
              yawDeg: 0,
              rollDeg: 0,
            },
            rightLowerArm: {
              pitchDeg: 14 + Math.cos(this.elapsedSec * 4.2) * 8 * voice,
              yawDeg: 0,
              rollDeg: 0,
            },
          }
        : {};
    const retargeted = retargetSmplxUpperBodyToVrm(heuristicBones, {
      seatedBlend: options.seatedBlend,
    });
    return {
      source: "heuristic-zero-vram",
      inferenceSource: "heuristic-zero-vram",
      boneRotations: retargeted.boneRotations,
      clampedForSeatedPerch: retargeted.clampedForSeatedPerch,
    };
  }
}
