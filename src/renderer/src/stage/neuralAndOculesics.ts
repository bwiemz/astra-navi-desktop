import type { ActiveWindowDirection, Mood, StageNeuralAnimationTelemetry } from "../../../shared/ipc.ts";
import type { ExpressiveCueFrame, VowelViseme } from "../../../shared/visemes.ts";
import type { ProceduralAvatarController } from "../avatarAnimator.ts";
import {
  Audio2Face3DAdapter,
  StreamingCoSpeechGestureAdapter,
  type Audio2Face3DFrame,
  type Audio2FaceEmotionVector,
  type CoSpeechProsodyInput,
  type NeuralAdapterEligibilityOptions,
  type NeuralFaceAdapterTelemetry,
  type NeuralGestureAdapterTelemetry,
  type NeuralGestureEngineId,
  type NeuralUpperBodyPoseDeltaFrame,
} from "../neuralFaceGestureAdapters.ts";
import type {
  OculesicsConversationState,
  OculesicsGazeController,
  OculesicsGazeFrame,
  SharedAttentionGazeSignal,
  SharedAttentionGazeTargetKind,
} from "../oculesicsGaze.ts";
import type { ProsodyChoreographyController } from "../prosodyChoreography.ts";
import {
  VALID_PERIPHERAL_CUE_KINDS,
  VALID_PERIPHERAL_TARGET_HINTS,
  VALID_SHARED_ATTENTION_TARGET_KINDS,
} from "./choreography.ts";
import { VISEME_KEYS } from "./expressions.ts";
import type {
  PmxExpressionKind,
  Rig,
  StageAudioCueSmoothed,
  StageLoopbackBridgeFn,
  StagePeripheralCueSignal,
  StageUnifiedTargetGaze,
} from "./types.ts";

export interface StageNeuralOculesicsHost {
  readonly procedural: ProceduralAvatarController;
  readonly oculesics: OculesicsGazeController;
  readonly prosodyChoreography: ProsodyChoreographyController;
  isReducedMotion: () => boolean;
  isGpuYieldedTo2D: () => boolean;
  isAsleep: () => boolean;
  isSuspended: () => boolean;
  isThinking: () => boolean;
  isListening: () => boolean;
  getTalkLevel: () => number;
  getVoiceLevel: () => number | null;
  getMouthOpen: () => number;
  getClock: () => number;
  getMood: () => Mood;
  getAudioCueSmoothed: () => StageAudioCueSmoothed;
  getActiveWindowDir: () => ActiveWindowDirection | null;
  setParalinguisticHeadTiltTarget: (deg: number) => void;
  boostSpeechEyebrowRaise: (value: number) => void;
  triggerPmxExpression: (kind: PmxExpressionKind, weight: number, holdMs: number) => void;
  stir: () => void;
}

/**
 * Coordinates Oculesics 60 FPS gaze, shared-attention / unified-target gaze, Level-1 peripheral
 * cues, and opt-in neural facial (`Audio2Face-3D`) & co-speech gesture (`DiffSHEG`/`GestureLSM`)
 * adapters with strict Hands-Off / Reduced-Motion / Game-Mode guards.
 */
export class StageNeuralOculesicsController {
  private readonly host: StageNeuralOculesicsHost;
  oculesicsEnabled = true;
  handsOff = false;
  lastOculesicsFrame: OculesicsGazeFrame | null = null;
  oculesicsIdleSettled = false;
  private wasSpeakingForTurnYield = false;
  private turnYieldUntilMs = 0;
  peripheralCueTimer: number | null = null;
  private lastPeripheralCue: StagePeripheralCueSignal | null = null;
  private activeUnifiedTargetGaze: StageUnifiedTargetGaze | null = null;
  neuralFaceAdapter: Audio2Face3DAdapter | null = null;
  neuralGestureAdapter: StreamingCoSpeechGestureAdapter | null = null;
  private neuralConfigBase: NeuralAdapterEligibilityOptions = { userOptIn: false };
  private neuralFaceEnabled = false;
  private neuralGestureEnabled = false;
  private neuralGestureEngine: NeuralGestureEngineId = "gesturelsm";
  private neuralAudio2FaceEndpointUrl = "";
  private neuralGestureEndpointUrl = "";
  private neuralLoopbackBridge: StageLoopbackBridgeFn | null = null;
  private neuralGestureInFlight = false;
  private lastNeuralGestureRequestMs = 0;
  private lastNeuralTelemetryEmitMs = 0;
  private lastNeuralTelemetryStructuralKey = "";
  private lastNeuralFaceFramesEmitted = 0;
  private lastNeuralGestureFramesEmitted = 0;
  private readonly neuralTelemetryListeners = new Set<
    (telemetry: StageNeuralAnimationTelemetry) => void
  >();

  constructor(host: StageNeuralOculesicsHost) {
    this.host = host;
  }

  setOculesicsGazeEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (next === this.oculesicsEnabled) return;
    this.oculesicsEnabled = next;
    this.oculesicsIdleSettled = false;
    if (next) {
      this.host.procedural.attachOculesics(this.host.oculesics);
      this.host.oculesics.setReducedMotion(this.host.isReducedMotion());
      this.host.oculesics.setHandsOff(this.handsOff);
    } else {
      this.host.procedural.attachOculesics(null);
      this.lastOculesicsFrame = null;
    }
    this.host.stir();
  }

  setHandsOff(handsOff: boolean): void {
    const next = Boolean(handsOff);
    this.handsOff = next;
    this.host.oculesics.setHandsOff(next);
    if (next) {
      this.clearPeripheralCue();
      this.activeUnifiedTargetGaze = null;
    }
    this.syncNeuralAdapterGuards();
  }

  setSharedAttentionGaze(
    signal: (SharedAttentionGazeSignal & Partial<StageUnifiedTargetGaze>) | null,
  ): void {
    if (!signal || this.handsOff || !this.oculesicsEnabled) {
      this.activeUnifiedTargetGaze = null;
      this.host.procedural.setSharedAttentionGaze(null);
      return;
    }
    if (!VALID_SHARED_ATTENTION_TARGET_KINDS.has(signal.targetKind)) {
      this.activeUnifiedTargetGaze = null;
      this.host.procedural.setSharedAttentionGaze(null);
      return;
    }
    const targetKind = signal.targetKind as SharedAttentionGazeTargetKind;
    if (targetKind === "none") {
      this.activeUnifiedTargetGaze = null;
      this.host.procedural.setSharedAttentionGaze(null);
      return;
    }
    const clean: SharedAttentionGazeSignal = {
      targetKind,
      dx: Number.isFinite(signal.dx) ? Math.max(-1, Math.min(1, signal.dx)) : 0,
      dy: Number.isFinite(signal.dy) ? Math.max(-1, Math.min(1, signal.dy)) : 0,
      confidence: Number.isFinite(signal.confidence)
        ? Math.max(0, Math.min(1, signal.confidence))
        : 0.8,
      ...(typeof signal.holdSec === "number" && Number.isFinite(signal.holdSec)
        ? { holdSec: Math.max(0.35, Math.min(3.0, signal.holdSec)) }
        : {}),
    };
    if ("bindingId" in signal && signal.bindingId !== undefined) {
      const cleanLabel =
        typeof signal.targetLabel === "string"
          ? signal.targetLabel.replace(/[\r\n\t]+/g, " ").trim().slice(0, 64)
          : undefined;
      this.activeUnifiedTargetGaze = {
        bindingId: typeof signal.bindingId === "string" ? signal.bindingId.slice(0, 120) : null,
        targetKind,
        dx: clean.dx,
        dy: clean.dy,
        confidence: clean.confidence,
        ...(clean.holdSec !== undefined ? { holdSec: clean.holdSec } : {}),
        ...(typeof signal.taskRevision === "number" && Number.isFinite(signal.taskRevision)
          ? { taskRevision: Math.max(0, Math.trunc(signal.taskRevision)) }
          : {}),
        ...(typeof signal.requestRevision === "number" && Number.isFinite(signal.requestRevision)
          ? { requestRevision: Math.max(0, Math.trunc(signal.requestRevision)) }
          : {}),
        ...(cleanLabel ? { targetLabel: cleanLabel } : {}),
      };
    }
    this.turnYieldUntilMs = 0;
    this.host.procedural.setSharedAttentionGaze(clean);
    this.host.stir();
  }

  setUnifiedTargetGaze(signal: StageUnifiedTargetGaze | null): void {
    if (!signal || this.handsOff || !this.oculesicsEnabled || signal.targetKind === "none") {
      this.activeUnifiedTargetGaze = null;
      this.setSharedAttentionGaze(null);
      return;
    }
    if (!VALID_SHARED_ATTENTION_TARGET_KINDS.has(signal.targetKind)) {
      this.activeUnifiedTargetGaze = null;
      this.setSharedAttentionGaze(null);
      return;
    }
    const cleanLabel =
      typeof signal.targetLabel === "string"
        ? signal.targetLabel.replace(/[\r\n\t]+/g, " ").trim().slice(0, 64)
        : undefined;
    const clean: StageUnifiedTargetGaze = {
      bindingId: typeof signal.bindingId === "string" ? signal.bindingId.slice(0, 120) : null,
      targetKind: signal.targetKind,
      dx: Number.isFinite(signal.dx) ? Math.max(-1, Math.min(1, signal.dx)) : 0,
      dy: Number.isFinite(signal.dy) ? Math.max(-1, Math.min(1, signal.dy)) : 0,
      confidence: Number.isFinite(signal.confidence)
        ? Math.max(0, Math.min(1, signal.confidence))
        : 0.9,
      ...(typeof signal.holdSec === "number" && Number.isFinite(signal.holdSec)
        ? { holdSec: Math.max(0.35, Math.min(3.0, signal.holdSec)) }
        : {}),
      ...(typeof signal.taskRevision === "number" && Number.isFinite(signal.taskRevision)
        ? { taskRevision: Math.max(0, Math.trunc(signal.taskRevision)) }
        : {}),
      ...(typeof signal.requestRevision === "number" && Number.isFinite(signal.requestRevision)
        ? { requestRevision: Math.max(0, Math.trunc(signal.requestRevision)) }
        : {}),
      ...(cleanLabel ? { targetLabel: cleanLabel } : {}),
    };
    this.activeUnifiedTargetGaze = clean;
    this.setSharedAttentionGaze({
      targetKind: clean.targetKind,
      dx: clean.dx,
      dy: clean.dy,
      confidence: clean.confidence,
      ...(clean.holdSec !== undefined ? { holdSec: clean.holdSec } : {}),
    });
  }

  getUnifiedTargetGaze(): StageUnifiedTargetGaze | null {
    return this.activeUnifiedTargetGaze ? { ...this.activeUnifiedTargetGaze } : null;
  }

  applyPeripheralCue(cue: StagePeripheralCueSignal): boolean {
    if (
      this.handsOff ||
      this.host.isAsleep() ||
      this.host.isSuspended() ||
      this.host.isReducedMotion() ||
      !cue ||
      !VALID_PERIPHERAL_CUE_KINDS.has(cue.cue) ||
      !VALID_PERIPHERAL_TARGET_HINTS.has(cue.targetHint)
    ) {
      return false;
    }
    const intensity = Number.isFinite(cue.intensity)
      ? Math.max(0.1, Math.min(1, cue.intensity))
      : 0.5;
    const clean: StagePeripheralCueSignal = {
      thoughtId: typeof cue.thoughtId === "string" ? cue.thoughtId.slice(0, 80) : "",
      cue: cue.cue,
      targetHint: cue.targetHint,
      intensity,
      atMs: Number.isFinite(cue.atMs) ? cue.atMs : Date.now(),
    };
    this.lastPeripheralCue = clean;

    if (this.peripheralCueTimer !== null) {
      window.clearTimeout(this.peripheralCueTimer);
      this.peripheralCueTimer = null;
    }

    switch (clean.cue) {
      case "head_tilt":
        this.host.setParalinguisticHeadTiltTarget(Number((6.5 * intensity).toFixed(2)));
        break;
      case "brow_raise":
        this.host.boostSpeechEyebrowRaise(0.45 * intensity);
        if (this.oculesicsEnabled) {
          this.host.oculesics.triggerListeningMicroNod(0.4 * intensity);
        }
        break;
      case "terminal_glance": {
        const dir = this.host.getActiveWindowDir() ?? { dx: -0.45, dy: 0.12 };
        this.setSharedAttentionGaze({
          targetKind: clean.targetHint === "terminal" ? "failing_terminal" : "active_window",
          dx: dir.dx,
          dy: dir.dy,
          confidence: Math.max(0.65, intensity),
          holdSec: 1.2,
        });
        break;
      }
      case "hologram_tint":
        this.host.triggerPmxExpression("halo", 0.35 * intensity, 1200);
        break;
    }

    this.host.stir();
    if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
      this.peripheralCueTimer = window.setTimeout(() => {
        this.peripheralCueTimer = null;
        if (clean.cue === "head_tilt") {
          this.host.setParalinguisticHeadTiltTarget(0);
        }
      }, 1400);
    }
    return true;
  }

  clearPeripheralCue(): void {
    if (this.peripheralCueTimer !== null) {
      window.clearTimeout(this.peripheralCueTimer);
      this.peripheralCueTimer = null;
    }
    this.host.setParalinguisticHeadTiltTarget(0);
    this.lastPeripheralCue = null;
  }

  setNeuralLoopbackBridge(bridge: StageLoopbackBridgeFn | null): void {
    this.neuralLoopbackBridge = bridge;
  }

  private buildNeuralLoopbackFetch(kind: "audio2face" | "gesturelsm"): typeof fetch | undefined {
    const bridge = this.neuralLoopbackBridge;
    if (!bridge) return undefined;
    return (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const bodyJson = typeof init?.body === "string" ? init.body : "";
      const res = await bridge(kind, bodyJson);
      return new Response(res.bodyJson, {
        status: res.status || (res.ok ? 200 : 502),
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
  }

  configureNeuralFaceGesture(options: {
    userOptIn: boolean;
    faceEnabled?: boolean;
    gestureEnabled?: boolean;
    engine?: NeuralGestureEngineId;
    totalVramGb?: number;
    freeVramGb?: number | null;
    gpuName?: string | null;
    lanPinnedVerified?: boolean;
    gameModeActive?: boolean;
    audio2FaceEndpointUrl?: string;
    gestureEndpointUrl?: string;
    onnxLocalActive?: boolean;
  }): { face: NeuralFaceAdapterTelemetry; gesture: NeuralGestureAdapterTelemetry } {
    this.neuralConfigBase = {
      ...this.neuralConfigBase,
      userOptIn: options.userOptIn === true,
      ...(options.totalVramGb !== undefined ? { totalVramGb: options.totalVramGb } : {}),
      ...(options.freeVramGb !== undefined ? { freeVramGb: options.freeVramGb } : {}),
      ...(options.gpuName !== undefined ? { gpuName: options.gpuName } : {}),
      ...(options.lanPinnedVerified !== undefined
        ? { lanPinnedVerified: options.lanPinnedVerified }
        : {}),
      ...(options.gameModeActive !== undefined ? { gameModeActive: options.gameModeActive } : {}),
      ...(options.onnxLocalActive !== undefined
        ? { onnxLocalActive: options.onnxLocalActive }
        : {}),
    };
    this.neuralFaceEnabled = options.userOptIn === true && options.faceEnabled !== false;
    this.neuralGestureEnabled = options.userOptIn === true && options.gestureEnabled !== false;
    if (options.engine) {
      this.neuralGestureEngine = options.engine;
    }
    if (options.audio2FaceEndpointUrl !== undefined) {
      this.neuralAudio2FaceEndpointUrl = options.audio2FaceEndpointUrl.trim();
    }
    if (options.gestureEndpointUrl !== undefined) {
      this.neuralGestureEndpointUrl = options.gestureEndpointUrl.trim();
    }
    const gameModeActive =
      this.neuralConfigBase.gameModeActive === true || this.host.isGpuYieldedTo2D();
    const faceEligOpts: NeuralAdapterEligibilityOptions = {
      ...this.neuralConfigBase,
      userOptIn: this.neuralFaceEnabled,
      handsOff: this.handsOff,
      reducedMotion: this.host.isReducedMotion(),
      gameModeActive,
      inferenceEndpointUrl: this.neuralAudio2FaceEndpointUrl,
    };
    const gestureEligOpts: NeuralAdapterEligibilityOptions = {
      ...this.neuralConfigBase,
      userOptIn: this.neuralGestureEnabled,
      handsOff: this.handsOff,
      reducedMotion: this.host.isReducedMotion(),
      gameModeActive,
      inferenceEndpointUrl: this.neuralGestureEndpointUrl,
    };
    this.neuralFaceAdapter = this.host.procedural.configureNeuralFaceAdapter(faceEligOpts, {
      fetchImpl: this.buildNeuralLoopbackFetch("audio2face"),
    });
    this.neuralGestureAdapter = this.host.procedural.configureNeuralGestureAdapter(
      gestureEligOpts,
      this.neuralGestureEngine,
      { fetchImpl: this.buildNeuralLoopbackFetch("gesturelsm") },
    );
    this.host.prosodyChoreography.attachNeuralGestureAdapter(this.neuralGestureAdapter);
    this.emitNeuralTelemetry(true);
    return this.getNeuralAdapterStatus();
  }

  syncNeuralAdapterGuards(): void {
    const sharedPatch: Partial<NeuralAdapterEligibilityOptions> = {
      handsOff: this.handsOff,
      reducedMotion: this.host.isReducedMotion(),
      gameModeActive:
        this.neuralConfigBase.gameModeActive === true || this.host.isGpuYieldedTo2D(),
    };
    this.neuralFaceAdapter?.updateEligibility({
      ...sharedPatch,
      userOptIn: this.neuralFaceEnabled,
    });
    this.neuralGestureAdapter?.updateEligibility({
      ...sharedPatch,
      userOptIn: this.neuralGestureEnabled,
    });
    this.host.prosodyChoreography.setHandsOff(this.handsOff);
    this.host.prosodyChoreography.setGameModeActive(sharedPatch.gameModeActive === true);
    this.emitNeuralTelemetry(true);
  }

  pushAudio2FaceFrame(frame: Audio2Face3DFrame): boolean {
    if (!this.neuralFaceAdapter) return false;
    const accepted = this.neuralFaceAdapter.pushNeuralFrame(frame);
    if (accepted) {
      this.host.stir();
      this.emitNeuralTelemetry(false);
    }
    return accepted;
  }

  feedNeuralAudioChunk(
    samples: Float32Array,
    sampleRate = 16_000,
    emotionHint?: Audio2FaceEmotionVector,
  ): Promise<boolean> {
    if (!this.neuralFaceAdapter || !this.neuralFaceAdapter.getEligibility().eligible) {
      return Promise.resolve(false);
    }
    if (!samples || samples.length === 0) return Promise.resolve(false);
    let pcm16k = samples;
    if (sampleRate > 16_500 && samples.length > 160) {
      const ratio = sampleRate / 16_000;
      const outLen = Math.min(1600, Math.max(1, Math.floor(samples.length / ratio)));
      pcm16k = new Float32Array(outLen);
      for (let i = 0; i < outLen; i += 1) {
        pcm16k[i] = samples[Math.min(samples.length - 1, Math.floor(i * ratio))] ?? 0;
      }
    } else if (samples.length > 1600) {
      pcm16k = samples.subarray(0, 1600);
    }
    return this.neuralFaceAdapter
      .processAudioChunk(pcm16k, emotionHint)
      .then((res) => {
        if (res.source === "audio2face-3d-v2.3.1") {
          this.host.stir();
          this.emitNeuralTelemetry(false);
          return true;
        }
        this.emitNeuralTelemetry(false);
        return false;
      })
      .catch(() => {
        this.emitNeuralTelemetry(false);
        return false;
      });
  }

  feedNeuralSpeechProsody(input: Partial<CoSpeechProsodyInput> = {}): Promise<boolean> {
    if (!this.neuralGestureAdapter || !this.neuralGestureAdapter.getEligibility().eligible) {
      return Promise.resolve(false);
    }
    const prosody: CoSpeechProsodyInput = {
      speakingLevel:
        input.speakingLevel ??
        Math.max(this.host.getVoiceLevel() ?? 0, this.host.getMouthOpen(), 0.55),
      phrasePhaseSec: input.phrasePhaseSec ?? this.host.getClock(),
      emphasis: input.emphasis ?? 0,
      nodDrive: input.nodDrive ?? this.host.getAudioCueSmoothed().nodDrive,
      postureEnergy: input.postureEnergy ?? 1,
      mood: input.mood ?? this.host.getMood(),
      timestampMs: input.timestampMs ?? Date.now(),
    };
    if (this.neuralGestureAdapter.hasExternalProvider()) {
      return this.neuralGestureAdapter
        .requestNeuralGestureFrame(prosody)
        .then((accepted) => {
          if (accepted) this.host.stir();
          this.emitNeuralTelemetry(false);
          return accepted;
        })
        .catch(() => {
          this.emitNeuralTelemetry(false);
          return false;
        });
    }
    const accepted = this.neuralGestureAdapter.feedSpeechProsody(prosody);
    if (accepted) {
      this.host.stir();
      this.emitNeuralTelemetry(false);
    }
    return Promise.resolve(accepted);
  }

  pushCoSpeechGestureFrame(frame: NeuralUpperBodyPoseDeltaFrame): boolean {
    if (!this.neuralGestureAdapter) return false;
    const accepted = this.neuralGestureAdapter.pushPoseDeltaFrame(frame);
    if (accepted) {
      this.host.stir();
      this.emitNeuralTelemetry(false);
    }
    return accepted;
  }

  getNeuralAnimationTelemetry(): StageNeuralAnimationTelemetry {
    const { face, gesture } = this.getNeuralAdapterStatus();
    const enabled = this.neuralFaceEnabled || this.neuralGestureEnabled;
    const eligible = face.eligible || gesture.eligible;
    return {
      enabled,
      gpuVramGb: face.gpuVramGb,
      gpuFreeVramGb: face.gpuFreeVramGb,
      gpuName: face.gpuName,
      eligible,
      reason: face.eligible ? face.reason : gesture.eligible ? gesture.reason : face.reason,
      faceProvider: face.inferenceSource,
      faceFramesProcessed: face.framesProcessed,
      gestureProvider: gesture.inferenceSource,
      gestureFramesProcessed: gesture.framesProcessed,
      audio2faceEndpoint: this.neuralAudio2FaceEndpointUrl,
      gestureLsmEndpoint: this.neuralGestureEndpointUrl,
      updatedAtMs: Date.now(),
    };
  }

  onNeuralTelemetryChange(
    listener: (telemetry: StageNeuralAnimationTelemetry) => void,
  ): () => void {
    this.neuralTelemetryListeners.add(listener);
    return () => {
      this.neuralTelemetryListeners.delete(listener);
    };
  }

  emitNeuralTelemetry(force: boolean): void {
    if (this.neuralTelemetryListeners.size === 0) return;
    const snap = this.getNeuralAnimationTelemetry();
    const structuralKey = [
      snap.enabled ? "1" : "0",
      snap.eligible ? "1" : "0",
      snap.gpuVramGb,
      snap.gpuName ?? "",
      snap.faceProvider,
      snap.gestureProvider,
      snap.audio2faceEndpoint,
      snap.gestureLsmEndpoint,
      snap.reason,
    ].join("|");
    const structuralChanged = structuralKey !== this.lastNeuralTelemetryStructuralKey;
    const framesChanged =
      snap.faceFramesProcessed !== this.lastNeuralFaceFramesEmitted ||
      snap.gestureFramesProcessed !== this.lastNeuralGestureFramesEmitted;
    const firstFrameTransition =
      (this.lastNeuralFaceFramesEmitted === 0 && snap.faceFramesProcessed > 0) ||
      (this.lastNeuralGestureFramesEmitted === 0 && snap.gestureFramesProcessed > 0);
    const now = snap.updatedAtMs;
    if (
      !force &&
      !structuralChanged &&
      !firstFrameTransition &&
      (!framesChanged || now - this.lastNeuralTelemetryEmitMs < 250)
    ) {
      return;
    }
    this.lastNeuralTelemetryStructuralKey = structuralKey;
    this.lastNeuralFaceFramesEmitted = snap.faceFramesProcessed;
    this.lastNeuralGestureFramesEmitted = snap.gestureFramesProcessed;
    this.lastNeuralTelemetryEmitMs = now;
    for (const listener of this.neuralTelemetryListeners) {
      try {
        listener({ ...snap });
      } catch {
        // Isolate telemetry listener errors from render loop.
      }
    }
  }

  getOculesicsFrame(): OculesicsGazeFrame | null {
    return this.lastOculesicsFrame ? { ...this.lastOculesicsFrame } : null;
  }

  getLastPeripheralCue(): StagePeripheralCueSignal | null {
    return this.lastPeripheralCue ? { ...this.lastPeripheralCue } : null;
  }

  getNeuralAdapterStatus(): {
    face: NeuralFaceAdapterTelemetry;
    gesture: NeuralGestureAdapterTelemetry;
  } {
    const defaultFace =
      this.neuralFaceAdapter?.getTelemetry() ??
      new Audio2Face3DAdapter({ eligibility: { userOptIn: false } }).getTelemetry();
    const defaultGesture =
      this.neuralGestureAdapter?.getTelemetry() ??
      new StreamingCoSpeechGestureAdapter({
        engine: this.neuralGestureEngine,
        eligibility: { userOptIn: false },
      }).getTelemetry();
    return { face: defaultFace, gesture: defaultGesture };
  }

  resolveOculesicsConversationState(nowWallMs: number): OculesicsConversationState {
    if (this.host.isAsleep()) {
      this.wasSpeakingForTurnYield = false;
      return "asleep";
    }
    if (this.host.isThinking()) {
      this.wasSpeakingForTurnYield = false;
      return "thinking";
    }
    if (this.host.isListening()) {
      this.wasSpeakingForTurnYield = false;
      return "listening";
    }
    const speakingNow = (this.host.getVoiceLevel() ?? 0) > 0.04 || this.host.getTalkLevel() > 0.05;
    if (speakingNow) {
      this.wasSpeakingForTurnYield = true;
      return "speaking";
    }
    if (this.wasSpeakingForTurnYield) {
      this.wasSpeakingForTurnYield = false;
      this.turnYieldUntilMs = nowWallMs + 900;
      return "turn_yield";
    }
    if (nowWallMs < this.turnYieldUntilMs) {
      return "turn_yield";
    }
    return "idle";
  }

  /** Feeds live speech envelope / prosody into opt-in neural face & gesture adapters each frame. */
  feedLiveNeuralAdaptersForFrame(params: {
    rig: Rig;
    visemesDriving: boolean;
    mouth: number;
    activeCue: ExpressiveCueFrame | null;
    nowWallMs: number;
  }): void {
    const { rig, visemesDriving, mouth, activeCue, nowWallMs } = params;
    const voiceLevel = this.host.getVoiceLevel();
    const audioCueSmoothed = this.host.getAudioCueSmoothed();
    const mood = this.host.getMood();

    if (this.neuralFaceAdapter) {
      const dominantVowel: VowelViseme | null = visemesDriving
        ? VISEME_KEYS.reduce<VowelViseme>(
            (best, key) => (rig.visemeWeights[key] > rig.visemeWeights[best] ? key : best),
            "A",
          )
        : null;
      const heuristicFrame =
        dominantVowel && rig.visemeWeights[dominantVowel] > 0.02
          ? {
              timeMs: nowWallMs,
              durationMs: 33,
              viseme: dominantVowel,
              weight: rig.visemeWeights[dominantVowel],
            }
          : mouth > 0.02
            ? { timeMs: nowWallMs, durationMs: 33, viseme: "A" as const, weight: mouth }
            : null;
      this.neuralFaceAdapter.setHeuristicViseme(heuristicFrame);
      const liveSpeakEnergy = Math.max(voiceLevel ?? 0, mouth);
      if (
        this.neuralFaceAdapter.getEligibility().eligible &&
        (liveSpeakEnergy > 0.015 || visemesDriving) &&
        (!this.neuralFaceAdapter.hasExternalProvider() ||
          this.neuralFaceAdapter.getTelemetry().consecutiveFailures > 0)
      ) {
        if (
          this.neuralFaceAdapter.feedLiveSpeechEnvelope({
            visemeWeights: visemesDriving ? rig.visemeWeights : undefined,
            dominantViseme: heuristicFrame,
            energy: liveSpeakEnergy,
            mood,
            emphasis: activeCue?.emphasis ?? 0,
            laugh: audioCueSmoothed.laugh,
            eyebrowRaise: audioCueSmoothed.eyebrowRaise,
            timestampMs: nowWallMs,
          })
        ) {
          this.emitNeuralTelemetry(false);
        }
      }
    }

    if (this.neuralGestureAdapter && this.neuralGestureAdapter.getEligibility().eligible) {
      const liveSpeakEnergy = Math.max(voiceLevel ?? 0, mouth);
      if (liveSpeakEnergy > 0.015 || visemesDriving) {
        const prosodyInput: CoSpeechProsodyInput = {
          speakingLevel: liveSpeakEnergy,
          phrasePhaseSec: this.host.getClock(),
          emphasis: activeCue?.emphasis ?? 0,
          nodDrive: audioCueSmoothed.nodDrive,
          postureEnergy: activeCue?.postureEnergy ?? 1,
          mood,
          timestampMs: nowWallMs,
        };
        if (
          this.neuralGestureAdapter.hasExternalProvider() &&
          !this.neuralGestureInFlight &&
          nowWallMs - this.lastNeuralGestureRequestMs >= 33
        ) {
          this.neuralGestureInFlight = true;
          this.lastNeuralGestureRequestMs = nowWallMs;
          void this.neuralGestureAdapter
            .requestNeuralGestureFrame(prosodyInput)
            .then((accepted) => {
              if (accepted) this.host.stir();
              this.emitNeuralTelemetry(false);
            })
            .catch(() => undefined)
            .finally(() => {
              this.neuralGestureInFlight = false;
            });
        } else if (
          !this.neuralGestureAdapter.hasExternalProvider() ||
          this.neuralGestureAdapter.getTelemetry().consecutiveFailures > 0
        ) {
          if (this.neuralGestureAdapter.feedSpeechProsody(prosodyInput)) {
            this.emitNeuralTelemetry(false);
          }
        }
      }
    }
  }

  dispose(): void {
    this.clearPeripheralCue();
    this.neuralFaceAdapter?.reset();
    this.neuralGestureAdapter?.clearStream();
    this.neuralTelemetryListeners.clear();
  }
}
