import type { VisemeFrame } from "../../shared/visemes.ts";
import {
  clamp,
  clamp01,
  evaluateNeuralAvatarAdapterEligibilityImpl,
} from "./neuralFaceGestureAdapters/eligibilityAndSync.ts";
import {
  mapArkit52ToVrmAndPmxImpl,
  mapHeuristicVisemeToVrmAndPmxImpl,
  synthesizeDspArkit52FrameImpl,
} from "./neuralFaceGestureAdapters/facialMappingAndDsp.ts";
import {
  retargetSmplxUpperBodyToVrmImpl,
  synthesizeCoSpeechGestureFrameImpl,
} from "./neuralFaceGestureAdapters/gestureRetargeting.ts";
import {
  createLoopbackAudio2FaceProviderImpl,
  createLoopbackCoSpeechGestureProviderImpl,
  sanitizeUpperBodyBonesImpl,
  validateLoopbackNeuralEndpointImpl,
} from "./neuralFaceGestureAdapters/loopbackTransport.ts";
import type {
  Arkit52Weights,
  Audio2Face3DFrame,
  Audio2Face3DInferenceProvider,
  Audio2FaceEmotionVector,
  AvSyncFrameMeasurement,
  AvSyncTelemetry,
  CoSpeechGestureInferenceProvider,
  CoSpeechProsodyInput,
  DspArkit52Input,
  EulerDeltaDeg,
  MappedFacialMorphTargets,
  NeuralAdapterEligibility,
  NeuralAdapterEligibilityOptions,
  NeuralFaceAdapterTelemetry,
  NeuralFaceInferenceSource,
  NeuralGestureAdapterTelemetry,
  NeuralGestureEngineId,
  NeuralGestureInferenceSource,
  NeuralModelBackend,
  NeuralUpperBodyPoseDeltaFrame,
  RetargetedUpperBodyPose,
  UpperBodyGestureBone,
} from "./neuralFaceGestureAdapters/types.ts";

export type {
  Arkit52BlendshapeName,
  Arkit52Weights,
  Audio2Face3DFrame,
  Audio2Face3DInferenceProvider,
  Audio2FaceEmotionVector,
  AvSyncFrameMeasurement,
  AvSyncTelemetry,
  CoSpeechGestureInferenceProvider,
  CoSpeechProsodyInput,
  DspArkit52Input,
  EulerDeltaDeg,
  MappedFacialMorphTargets,
  NeuralAdapterEligibility,
  NeuralAdapterEligibilityOptions,
  NeuralFaceAdapterTelemetry,
  NeuralFaceInferenceSource,
  NeuralGestureAdapterTelemetry,
  NeuralGestureEngineId,
  NeuralGestureInferenceSource,
  NeuralModelBackend,
  NeuralUpperBodyPoseDeltaFrame,
  RetargetedUpperBodyPose,
  UpperBodyGestureBone,
} from "./neuralFaceGestureAdapters/types.ts";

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

/** Evaluates opt-in eligibility for Audio2Face-3D or DiffSHEG/GestureLSM (0-VRAM heuristic default!). */
export function evaluateNeuralAvatarAdapterEligibility(
  options: NeuralAdapterEligibilityOptions,
  requirements: { minVramGb: number; minFreeVramGb: number; label: string },
): NeuralAdapterEligibility {
  return evaluateNeuralAvatarAdapterEligibilityImpl(options, requirements, {
    max16GbVramCeilingMiB: NEURAL_AVATAR_16GB_VRAM_CEILING_MIB,
    maxPowerDeltaWatts: NEURAL_AVATAR_MAX_POWER_DELTA_WATTS,
  });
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
  return mapArkit52ToVrmAndPmxImpl(arkit52, emotion, ARKIT_52_BLENDSHAPES);
}

/** 0-VRAM heuristic fallback mapper converting a standard `VisemeFrame` into VRM 1.0 + PMX weights. */
export function mapHeuristicVisemeToVrmAndPmx(viseme: VisemeFrame | null): MappedFacialMorphTargets {
  return mapHeuristicVisemeToVrmAndPmxImpl(viseme);
}

/** Validates an opt-in loopback-only HTTP/HTTPS inference endpoint (fail-closed on any remote host). */
export function validateLoopbackNeuralEndpoint(rawUrl: string | undefined): URL | null {
  return validateLoopbackNeuralEndpointImpl(rawUrl);
}

/**
 * Real-time DSP spectral/formant & viseme-envelope to ARKit-52 blendshape synthesizer.
 * Runs locally with zero external server when opted in on >= 16 GB VRAM hardware,
 * and reports honest `inferenceSource: "audio-dsp-arkit52"` telemetry.
 */
export function synthesizeDspArkit52Frame(input: DspArkit52Input): Audio2Face3DFrame {
  return synthesizeDspArkit52FrameImpl(input);
}

export const LOOPBACK_NEURAL_FETCH_TIMEOUT_MS = 1_500;
export const MAX_LOOPBACK_NEURAL_RESPONSE_BYTES = 64 * 1024;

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
  return createLoopbackAudio2FaceProviderImpl(
    endpointUrl,
    fetchImpl,
    timeoutMs,
    MAX_LOOPBACK_NEURAL_RESPONSE_BYTES,
  );
}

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

/**
 * Synthesizes real-time SMPL-X upper-body pose deltas from live speech energy, phrase cadence,
 * prosodic emphasis, and companion mood (honest `inferenceSource: "prosody-smplx-stream"`).
 */
export function synthesizeCoSpeechGestureFrame(
  input: CoSpeechProsodyInput,
  engine: NeuralGestureEngineId = "gesturelsm",
): NeuralUpperBodyPoseDeltaFrame {
  return synthesizeCoSpeechGestureFrameImpl(input, engine);
}

/**
 * Creates a strict loopback-only HTTP DiffSHEG/GestureLSM inference provider (`127.0.0.1` / `localhost`).
 * Returns `null` fail-closed for any remote/non-loopback URL.
 * Enforces `redirect: "error"` and a bounded abort timeout to prevent loopback redirect bypasses
 * or renderer stalls.
 */
export function createLoopbackCoSpeechGestureProvider(
  endpointUrl: string,
  engine: NeuralGestureEngineId = "gesturelsm",
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs = LOOPBACK_NEURAL_FETCH_TIMEOUT_MS,
): CoSpeechGestureInferenceProvider | null {
  return createLoopbackCoSpeechGestureProviderImpl(
    endpointUrl,
    engine,
    fetchImpl,
    timeoutMs,
    MAX_LOOPBACK_NEURAL_RESPONSE_BYTES,
    UPPER_BODY_GESTURE_BONES,
  );
}

/**
 * Retargets SMPL-X upper-body euler deltas into VRM humanoid quaternions with physiological joint
 * limits AND a seated/perched wrist clamp preventing hands from floating or clipping through titlebars.
 */
export function retargetSmplxUpperBodyToVrm(
  bones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>>,
  options: { seatedBlend?: number; energyScale?: number } = {},
) {
  return retargetSmplxUpperBodyToVrmImpl(bones, options, UPPER_BODY_GESTURE_BONES);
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
    this.targetBones = sanitizeUpperBodyBonesImpl(frame.bones, UPPER_BODY_GESTURE_BONES);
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
