import type { VisemeFrame } from "../../../shared/visemes.ts";
import type { QuatTuple } from "../../../shared/vrma.ts";

export type Arkit52BlendshapeName =
  | "eyeBlinkLeft"
  | "eyeLookDownLeft"
  | "eyeLookInLeft"
  | "eyeLookOutLeft"
  | "eyeLookUpLeft"
  | "eyeSquintLeft"
  | "eyeWideLeft"
  | "eyeBlinkRight"
  | "eyeLookDownRight"
  | "eyeLookInRight"
  | "eyeLookOutRight"
  | "eyeLookUpRight"
  | "eyeSquintRight"
  | "eyeWideRight"
  | "jawForward"
  | "jawLeft"
  | "jawRight"
  | "jawOpen"
  | "mouthClose"
  | "mouthFunnel"
  | "mouthPucker"
  | "mouthLeft"
  | "mouthRight"
  | "mouthSmileLeft"
  | "mouthSmileRight"
  | "mouthFrownLeft"
  | "mouthFrownRight"
  | "mouthDimpleLeft"
  | "mouthDimpleRight"
  | "mouthStretchLeft"
  | "mouthStretchRight"
  | "mouthRollLower"
  | "mouthRollUpper"
  | "mouthShrugLower"
  | "mouthShrugUpper"
  | "mouthPressLeft"
  | "mouthPressRight"
  | "mouthLowerDownLeft"
  | "mouthLowerDownRight"
  | "mouthUpperUpLeft"
  | "mouthUpperUpRight"
  | "browDownLeft"
  | "browDownRight"
  | "browInnerUp"
  | "browOuterUpLeft"
  | "browOuterUpRight"
  | "cheekPuff"
  | "cheekSquintLeft"
  | "cheekSquintRight"
  | "noseSneerLeft"
  | "noseSneerRight"
  | "tongueOut";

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

export type NeuralGestureEngineId = "diffsheg" | "gesturelsm";

export interface NeuralFaceAdapterTelemetry extends NeuralAdapterEligibility {
  profileId: "audio2face-3d-regression-v2.3.1";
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

export type Audio2Face3DInferenceProvider = (
  pcm16kChunk: Float32Array,
  emotionHint?: Audio2FaceEmotionVector,
) => Promise<Audio2Face3DFrame> | Audio2Face3DFrame;

export type UpperBodyGestureBone =
  | "spine"
  | "chest"
  | "upperChest"
  | "leftShoulder"
  | "rightShoulder"
  | "leftUpperArm"
  | "rightUpperArm"
  | "leftLowerArm"
  | "rightLowerArm"
  | "leftHand"
  | "rightHand";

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

export type CoSpeechGestureInferenceProvider = (
  input: CoSpeechProsodyInput,
) => Promise<NeuralUpperBodyPoseDeltaFrame> | NeuralUpperBodyPoseDeltaFrame;
