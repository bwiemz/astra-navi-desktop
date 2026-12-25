import "babylon-mmd/esm/Loader/pmxLoader";
import "babylon-mmd/esm/Loader/pmdLoader";
import "babylon-mmd/esm/Loader/mmdOutlineRenderer";
import "babylon-mmd/esm/Runtime/Animation/mmdRuntimeModelAnimation";

import { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import { DirectionalLight } from "@babylonjs/core/Lights/directionalLight";
import { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Scene } from "@babylonjs/core/scene";
import type {
  ActiveWindowDirection,
  CoachOverlayStepState,
  CustomBrainDebugTelemetry,
  Mood,
  StageNeuralAnimationTelemetry,
  WebcamPauseReason,
  WebcamPresenceStatus,
} from "../../shared/ipc.ts";
import {
  AmbientRelightingEngine,
  type AmbientRelightingFrame,
  type AmbientRelightingTelemetry,
  type VolatileProbeBufferInput,
} from "../../core/ambientRelighting.ts";
import { cloneCharacterStateFrame, type CharacterStateFrame } from "../../core/characterState.ts";
import type { HologramTelemetry } from "../../shared/hologramCamera.ts";
import type { LiveSubtitlesTelemetry } from "../../shared/liveSubtitles.ts";
import type { PerchTelemetry } from "../../shared/windowPerching.ts";
import type { TacticalOfficerStatus } from "../../shared/tacticalOfficer.ts";
import type { WindowsAgentPlatformStatus } from "../../shared/windowsAgentPlatform.ts";
import type { PluginSandboxPlatformSummary } from "../../shared/wasmPluginSandbox.ts";
import { GESTURES, type Gesture } from "../../shared/gestures.ts";
import {
  blendAmbientScreenLighting,
  clampModelFraming,
  computeTimeOfDayLighting,
  DEFAULT_MODEL_FRAMING,
  facingYawForEdge,
  PresenceTracker,
  type DockEdge,
  type ModelFraming,
  type PresenceUpdate,
  type RoomScenePreset,
  type StageLightingState,
} from "../../shared/spatialStage.ts";
import {
  ScheduledVisemeTimeline,
  type ExpressiveCueFrame,
  type VisemeFrame,
} from "../../shared/visemes.ts";
import {
  IdleFlourishScheduler,
  resolveEventReaction,
  type AvatarEventKind,
  type AvatarEventReaction,
  type EmoteItem,
  type IdleLoopPreset,
} from "../../shared/avatarMotion.ts";
import type { Avatar2DDriveState, LayeredSpriteRigManifest } from "../../shared/avatar2d.ts";
import type { Canvas2DContextLike } from "./canvas2dStage.ts";
import {
  CortanaHologramController,
  MmdAnimeShaderController,
  type CortanaHologramOptions,
  type CortanaHologramShaderState,
  type EyeHighlightParallaxResult,
  type MmdAnimeShaderState,
} from "./hologramShader.ts";
import type {
  CreateStageGraphicsEngineOptions,
  StageGraphicsBackendStatus,
} from "./stageGraphicsBackend.ts";
import type { HologramWebcamDriver, HologramWebcamDriverStatus } from "./hologramWebcam.ts";
import type { FaceTrackingResult } from "./webcamFaceWorker.ts";
import {
  getStageLightingMoodState,
  stageLightingToMtoonUniforms,
  type StageLightingMood,
} from "./stageLighting.ts";
import type { AvatarAssetFormat, LoadedGlbFallbackRig } from "./glbFallbackLoader.ts";
import {
  MusicReactiveController,
  playSubtleTactileCue,
  StrictFrameRateLimiter,
  TactileSittingController,
  TactileTouchController,
  WindPhysicsModulator,
  type HighRefreshPacingDecision,
  type MusicReactiveConfig,
  type MusicReactiveFrame,
  type SittingMode,
  type SittingPlacement,
  type SittingUpdateInput,
  type StageFpsCap,
  type TouchAudioCue,
  type TouchReactionEvent,
  type TouchRegion,
  type WindPhysicsConfig,
} from "./spatialStage.ts";
import type { LoadedVrmRig } from "./vrmLoader.ts";
import { StageLayerManager, type StageLayer } from "./stageLayers.ts";
import { VrmaStageBridge } from "./vrmaStageBridge.ts";
import type { StageReachGeometry, StageWorkPresence } from "../../shared/workPresence.ts";
import {
  ProceduralAvatarController,
  sanitizeCompanionStateEnums,
  type StageCompanionStateEnums,
} from "./avatarAnimator.ts";
import type {
  Audio2Face3DFrame,
  Audio2FaceEmotionVector,
  CoSpeechProsodyInput,
  NeuralFaceAdapterTelemetry,
  NeuralGestureAdapterTelemetry,
  NeuralUpperBodyPoseDeltaFrame,
} from "./neuralFaceGestureAdapters.ts";
import {
  OculesicsGazeController,
  type OculesicsGazeFrame,
  type SharedAttentionGazeSignal,
} from "./oculesicsGaze.ts";
import {
  ProsodyChoreographyController,
  type ProsodyChoreographyTelemetry,
} from "./prosodyChoreography.ts";
import {
  computeStageHardwareScalingLevel,
  DEG,
  LIVELY_FOR_MS,
  setCoachGuideState,
  SpeechBeatDetector,
} from "./stage/choreography.ts";
import {
  createStageFaceDriverState,
  triggerPmxExpressionOnState,
} from "./stage/expressions.ts";
import {
  createStageRuntimeState,
  runStage2DFrame,
  runStageAnimateFrame,
  type StageFrameHost,
  type StageRuntimeState,
} from "./stage/frameStep.ts";
import {
  applyCharacterStateFrameToStage,
  applyToolActivityChoreographyToStage,
  attachStageViewportListeners,
  bootstrapStageEngineAndScene,
  detectReducedMotionPreference,
  hitTestStageSilhouette,
  readWindowDevicePixelRatio,
  wireStageTouchReactions,
} from "./stage/lifecycle.ts";
import {
  applyAmbientRelightingToggleToBabylonScene,
  applyAmbientRoomProbeToBabylonScene,
  applyDefaultLightingToBabylonScene,
  applyFramingToSceneMaterials,
  applyLightingToBabylonScene,
  applyShaderPresetToSceneMaterials,
  buildRoomSceneGroup,
  disposeRoomSceneGroup,
  StageTransientPropsController,
} from "./stage/lightingAndFx.ts";
import {
  attachAvatarDropTargetOnElement,
  buildGlbFallbackRig,
  buildVrmRig,
  computeMeshBounds,
  MMD_CULLING_MARGIN,
  loadAvatarBytesIntoStage,
  loadModelUrlIntoStage,
  playMotionClipBytes,
  StagePhysicsManager,
  stopActiveMotionClipOnRig,
  type StageAvatarLoadCallbacks,
} from "./stage/modelLoader.ts";
import { StageNeuralOculesicsController } from "./stage/neuralAndOculesics.ts";
import { sizeTextures } from "./stage/smallTextures.ts";
import { buildStageDebugSnapshotInfo, StageTelemetryStore } from "./stage/telemetry.ts";
import type {
  PmxExpressionKind,
  Rig,
  SpeechBeatEvent,
  StageBaseLighting,
  StageCharacterStateApplication,
  StageEmbodimentState,
  StageHardwareTier,
  StageLoopbackBridgeFn,
  StageMeshBoundSource,
  StagePeripheralCueSignal,
  StageRenderLoopStatus,
  StageTransientPropMesh,
  StageTransientPropsState,
  StageUnifiedTargetGaze,
  StageYield2DOptions,
  StageYield2DStatus,
  ToolChoreographyDirective,
} from "./stage/types.ts";
import { StageWebcamHologramController } from "./stage/webcamAndHologram.ts";
import { StageWorkPresenceController } from "./stage/workPresenceAndTravel.ts";
import { build2DDriveStateFromStage, StageYield2DController } from "./stage/yield2d.ts";

export type {
  ActiveWindowDirection,
  CoachOverlayStepState,
  StageNeuralAnimationTelemetry,
  WebcamPauseReason,
  WebcamPresenceStatus,
} from "../../shared/ipc.ts";
export type { HologramTelemetry } from "../../shared/hologramCamera.ts";
export type { LiveSubtitlesTelemetry } from "../../shared/liveSubtitles.ts";
export type { PerchTelemetry } from "../../shared/windowPerching.ts";
export type { TacticalOfficerStatus } from "../../shared/tacticalOfficer.ts";
export type { WindowsAgentPlatformStatus } from "../../shared/windowsAgentPlatform.ts";
export type { PluginSandboxPlatformSummary } from "../../shared/wasmPluginSandbox.ts";
export {
  evaluateGestureMotion,
  GESTURES,
  type Gesture,
  type GestureMotionSample,
} from "../../shared/gestures.ts";
export {
  STAGE_COMPANION_ENERGIES,
  STAGE_COMPANION_MOODS,
  STAGE_COMPANION_TRUST_TIERS,
  type CompanionMicroBlendshapes,
  type StageCompanionEnergy,
  type StageCompanionMood,
  type StageCompanionStateEnums,
  type StageCompanionTrustTier,
} from "./avatarAnimator.ts";
export {
  computeComposedIgnoreMouseEvents,
  type ClickThroughArbitrationInput,
  type ClickThroughArbitrationResult,
} from "./conversation.ts";
export type {
  CortanaHologramOptions,
  CortanaHologramShaderState,
  EyeHighlightParallaxResult,
} from "./hologramShader.ts";
export type { HighRefreshPacingDecision } from "./spatialStage.ts";
export type { StageGraphicsBackendStatus } from "./stageGraphicsBackend.ts";
export type { StageLightingMood } from "./stageLighting.ts";
export {
  buildAvatarProxyCapsules,
  computeStageHardwareScalingLevel,
  hitTestAvatarCapsules,
  projectWorldPointToViewport,
  resolveStageGazeForCharacterState,
  resolveToolActivityChoreography,
  setCoachGuideState,
  SpeechBeatDetector,
} from "./stage/choreography.ts";
export { PMX_EXPRESSION_MORPHS, RIG_BONE_KEYS } from "./stage/expressions.ts";
export type {
  AvatarProxyCapsule,
  PmxExpressionKind,
  RigBoneKey,
  SpeechBeatEvent,
  StageCharacterStateApplication,
  StageEmbodimentState,
  StageHardwareTier,
  StagePeripheralCueSignal,
  StageRenderLoopStatus,
  StageTransientPropInfo,
  StageTransientPropsState,
  StageUnifiedTargetGaze,
  StageYield2DStatus,
  ToolChoreographyDirective,
} from "./stage/types.ts";

/** The 3D character: loads the model and keeps it alive with small procedural motion. */
export class Stage {
  private readonly canvas: HTMLCanvasElement;
  private readonly canvas2d: HTMLCanvasElement | null;
  private readonly engine: AbstractEngine;
  private readonly graphicsBackendStatus: StageGraphicsBackendStatus;
  private readonly detachGraphicsBackendListeners: () => void;
  private readonly eyeHighlightParallax: EyeHighlightParallaxResult = {
    offsetX: 0,
    offsetY: 0,
    intensity: 0.72,
  };
  private readonly scene: Scene;
  private readonly camera: FreeCamera;
  private readonly skyLight: HemisphericLight;
  private readonly sunLight: DirectionalLight;
  private readonly physics: StagePhysicsManager;
  private readonly procedural = new ProceduralAvatarController();
  private readonly oculesics = new OculesicsGazeController();
  private readonly prosodyChoreography = new ProsodyChoreographyController();
  private prosodyChoreographyEnabled = true;
  private readonly neural: StageNeuralOculesicsController;
  private readonly webcamHologram: StageWebcamHologramController;
  private readonly transientProps: StageTransientPropsController;
  private readonly workPresence: StageWorkPresenceController;
  private readonly yield2d: StageYield2DController;
  private readonly telemetry = new StageTelemetryStore();
  private readonly faceState = createStageFaceDriverState();
  private readonly rt: StageRuntimeState = createStageRuntimeState();
  private readonly frameHost: StageFrameHost;
  private readonly loadHost: StageAvatarLoadCallbacks;
  private readonly presenceTracker = new PresenceTracker({
    enabled: false,
    presentConfirmMs: 350,
    motionThreshold: 0.022,
  });

  private transientPropDatapad: StageTransientPropMesh | null = null;
  private readonly cortanaHologram: CortanaHologramController;
  private readonly mmdAnimeShader = new MmdAnimeShaderController();
  private readonly ambientRelighting = new AmbientRelightingEngine();
  private rig: Rig | null = null;
  private loadToken = 0;
  private framing: ModelFraming = { ...DEFAULT_MODEL_FRAMING };
  private baseOutlineWidths = new WeakMap<object, number>();
  private baseLighting: StageBaseLighting = { skyIntensity: 0.35, sunIntensity: 0.85 };
  private roomGroup: TransformNode | null = null;
  private roomPreset: RoomScenePreset = "none";
  private lightingMode: "default" | "time-of-day" | "screen-ambient" | "mood" = "default";
  private lightingMood: StageLightingMood = "studio";
  private currentLighting: StageLightingState = computeTimeOfDayLighting(13);
  private readonly layers = new StageLayerManager();
  private readonly vrmaBridge = new VrmaStageBridge();
  private readonly idleFlourishes = new IdleFlourishScheduler(18);
  private reactionRevertTimer: number | null = null;
  private thinking = false;
  private readonly visemeTimeline = new ScheduledVisemeTimeline();
  private audioClock: (() => number) | null = null;
  private readonly speechBeat = new SpeechBeatDetector(1800);
  private touchAudioEnabled = true;
  private suspended = false;
  private gpuYieldedTo2D = false;
  private readonly detachViewportListeners: () => void;
  private hardwareTier: StageHardwareTier = "desktop";
  private appliedHardwareScalingLevel = 1;
  private readonly avatarHiddenFallbackListeners = new Set<(frame: CharacterStateFrame) => void>();
  private livelyUntil = 0;
  private frameRequest = 0;
  private paceTimer: ReturnType<typeof setTimeout> | null = null;
  private last2DFrameAtMs: number | null = null;
  private webglRenderCount = 0;
  private framesDrawn = 0;
  private countedSince = 0;
  private lowPower = false;
  /** The pictures on her. */
  private pictures: readonly BaseTexture[] = [];
  private solidBackdrop = false;
  private focusCompanySaved: { idlePreset: IdleLoopPreset; fpsCap: StageFpsCap } | null = null;
  private readonly fpsLimiter = new StrictFrameRateLimiter({ cap: 60 });
  private readonly sitting = new TactileSittingController({ mode: "off" });
  private readonly touch = new TactileTouchController();
  private readonly wind = new WindPhysicsModulator();
  private readonly music = new MusicReactiveController();
  private lastSlideOffsetPx = 0;

  readonly stageContextYield: ReturnType<StageYield2DController["createStageContextYieldHandle"]>;

  /** Sets up the scene without eagerly loading Bullet WASM (`EM-7` lazy pull-up). */
  static async create(
    canvas: HTMLCanvasElement,
    options: {
      canvas2d?: HTMLCanvasElement | null;
      hardwareTier?: StageHardwareTier;
      lowPower?: boolean;
      onBattery?: boolean;
      highRefresh120Hz?: boolean;
    } & CreateStageGraphicsEngineOptions = {},
  ): Promise<Stage> {
    const boot = await bootstrapStageEngineAndScene(canvas, options);
    return new Stage(canvas, boot.canvas2d, boot.engine, boot.scene, {
      hardwareTier: options.hardwareTier,
      lowPower: options.lowPower,
      onBattery: options.onBattery,
      highRefresh120Hz: options.highRefresh120Hz,
      graphicsBackendStatus: boot.graphicsBackendStatus,
      detachGraphicsBackendListeners: boot.detachGraphicsBackendListeners,
    });
  }

  private constructor(
    canvas: HTMLCanvasElement,
    canvas2d: HTMLCanvasElement | null,
    engine: AbstractEngine,
    scene: Scene,
    options: {
      hardwareTier?: StageHardwareTier;
      lowPower?: boolean;
      onBattery?: boolean;
      highRefresh120Hz?: boolean;
      graphicsBackendStatus: StageGraphicsBackendStatus;
      detachGraphicsBackendListeners: () => void;
    },
  ) {
    this.canvas = canvas;
    this.canvas2d = canvas2d;
    this.engine = engine;
    this.graphicsBackendStatus = options.graphicsBackendStatus;
    this.detachGraphicsBackendListeners = options.detachGraphicsBackendListeners;
    this.scene = scene;
    this.hardwareTier = options.hardwareTier ?? "desktop";
    this.lowPower = options.lowPower === true;
    this.fpsLimiter.setVramTier(this.hardwareTier);
    if (options.onBattery) this.fpsLimiter.setBatteryPower(true);
    if (options.highRefresh120Hz) this.fpsLimiter.setHighRefresh120Hz(true);
    if (this.lowPower) this.fpsLimiter.setLowPower(true);

    this.physics = new StagePhysicsManager(this.scene);
    this.cortanaHologram = new CortanaHologramController(this.scene);
    this.transientProps = new StageTransientPropsController(this.scene);
    this.scene.clearColor = new Color4(0, 0, 0, 0);
    this.scene.ambientColor = new Color3(0.5, 0.5, 0.5);

    this.camera = new FreeCamera("camera", new Vector3(0, 10, -45), this.scene);
    this.camera.fov = 20 * DEG;
    this.camera.minZ = 1;
    this.camera.maxZ = 500;
    this.camera.setTarget(new Vector3(0, 10, 0));

    this.skyLight = new HemisphericLight("sky", new Vector3(0, 1, 0), this.scene);
    this.skyLight.intensity = 0.35;
    this.sunLight = new DirectionalLight("sun", new Vector3(0.4, -1, 1), this.scene);
    this.sunLight.intensity = 0.85;

    this.webcamHologram = new StageWebcamHologramController({
      canvas: this.canvas,
      engine: this.engine,
      camera: this.camera,
      presenceTracker: this.presenceTracker,
      isDisposed: () => this.rt.disposed,
      isOccluded: () => this.rt.occluded,
      getSleep: () => this.rt.sleep,
      getBaseBounds: () => this.rt.baseBounds,
      getFraming: () => this.framing,
      isOculesicsEnabled: () => this.neural.oculesicsEnabled,
      isHandsOff: () => this.neural.handsOff,
      setProceduralSharedAttentionGaze: (signal) => this.procedural.setSharedAttentionGaze(signal),
      setAsleep: (asleep) => this.setAsleep(asleep),
      lookAt: (x, y) => this.lookAt(x, y),
      getGazeTarget: () => this.rt.gazeTarget,
      stir: () => this.stir(),
    });

    this.neural = new StageNeuralOculesicsController({
      procedural: this.procedural,
      oculesics: this.oculesics,
      prosodyChoreography: this.prosodyChoreography,
      isReducedMotion: () => this.rt.reducedMotion,
      isGpuYieldedTo2D: () => this.gpuYieldedTo2D,
      isAsleep: () => this.rt.asleep,
      isSuspended: () => this.suspended,
      isThinking: () => this.thinking,
      isListening: () => this.rt.listening,
      getTalkLevel: () => this.rt.talkLevel,
      getVoiceLevel: () => this.rt.voiceLevel,
      getMouthOpen: () => this.rt.mouthOpen,
      getClock: () => this.rt.clock,
      getMood: () => this.rt.mood,
      getAudioCueSmoothed: () => this.faceState.audioCueSmoothed,
      getActiveWindowDir: () => this.webcamHologram.activeWindowDir,
      setParalinguisticHeadTiltTarget: (deg) => {
        this.rt.paralinguisticTarget.headTiltDeg = deg;
      },
      boostSpeechEyebrowRaise: (value) => {
        this.faceState.speechCueBoost.eyebrowRaise = Math.max(
          this.faceState.speechCueBoost.eyebrowRaise,
          value,
        );
      },
      triggerPmxExpression: (kind, weight, holdMs) =>
        this.triggerPmxExpression(kind, weight, holdMs),
      stir: () => this.stir(),
    });

    this.workPresence = new StageWorkPresenceController({
      canvas: this.canvas,
      canvas2d: this.canvas2d,
      camera: this.camera,
      getRig: () => this.rig,
      is2DOnlyMode: () => this.is2DOnlyMode(),
      isReducedMotion: () => this.rt.reducedMotion,
      getBaseBounds: () => this.rt.baseBounds,
      getClock: () => this.rt.clock,
      getPerchVelocity: () => this.telemetry.perchTelemetry.velocity,
      play: (kind) => this.play(kind),
      stir: () => this.stir(),
    });

    this.yield2d = new StageYield2DController({
      canvas: this.canvas,
      canvas2d: this.canvas2d,
      layers: this.layers,
      getRig: () => this.rig,
      isGpuYieldedTo2D: () => this.gpuYieldedTo2D,
      setGpuYieldedTo2D: (yielded) => {
        this.gpuYieldedTo2D = yielded;
      },
      syncPhysicsPauseState: () => this.syncPhysicsPauseState(),
      step2DFrame: (dt) => this.step2DFrame(dt),
      canRunLoop: () => this.canRunLoop(),
      scheduleImmediateTick: () => this.scheduleImmediateTick(),
      clearLast2DFrameAt: () => {
        this.last2DFrameAtMs = null;
      },
      releaseGpuResources: () => {
        const w = typeof this.canvas.width === "number" ? this.canvas.width : 0;
        const h = typeof this.canvas.height === "number" ? this.canvas.height : 0;
        let freed = 0;
        if (w > 1 || h > 1) {
          freed = w * h * 4 * 2;
          this.canvas.width = 1;
          this.canvas.height = 1;
        }
        if (typeof (this.engine as { wipeCaches?: (bruteForce?: boolean) => void }).wipeCaches === "function") {
          (this.engine as { wipeCaches: (bruteForce?: boolean) => void }).wipeCaches(true);
        }
        return freed;
      },
      restoreGpuResources: () => {
        if (typeof this.engine.resize === "function") {
          this.engine.resize();
        }
      },
      stir: () => this.stir(),
    });
    this.stageContextYield = this.yield2d.createStageContextYieldHandle();

    this.frameHost = {
      rt: this.rt,
      engine: this.engine,
      physics: this.physics,
      procedural: this.procedural,
      oculesics: this.oculesics,
      neural: this.neural,
      webcamHologram: this.webcamHologram,
      transientProps: this.transientProps,
      workPresence: this.workPresence,
      yield2d: this.yield2d,
      telemetry: this.telemetry,
      faceState: this.faceState,
      cortanaHologram: this.cortanaHologram,
      mmdAnimeShader: this.mmdAnimeShader,
      eyeHighlightParallax: this.eyeHighlightParallax,
      visemeTimeline: this.visemeTimeline,
      idleFlourishes: this.idleFlourishes,
      sitting: this.sitting,
      wind: this.wind,
      music: this.music,
      layers: this.layers,
      vrmaBridge: this.vrmaBridge,
      getRig: () => this.rig,
      isThinking: () => this.thinking,
      isGpuYieldedTo2D: () => this.gpuYieldedTo2D,
      nowAudioSec: () => this.nowAudioSec(),
      build2DDriveState: (fallback) => this.build2DDriveState(fallback),
      syncPhysicsPauseState: () => this.syncPhysicsPauseState(),
      shouldPausePhysics: () => this.shouldPausePhysics(),
      play: (kind) => this.play(kind),
      stopMotionClip: () => this.stopMotionClip(),
      applyLightingState: (state) => this.applyLightingState(state),
      syncTransientPropDatapad: (dp) => {
        this.transientPropDatapad = dp;
      },
    };

    this.loadHost = {
      scene: this.scene,
      physics: this.physics,
      clearModel: () => this.clearModel(),
      getLoadToken: () => this.loadToken,
      isDisposed: () => this.rt.disposed,
      shouldPausePhysics: () => this.shouldPausePhysics(),
      isLowPower: () => this.lowPower,
      mountVrmRig: (vrmRig) => this.mountVrmRig(vrmRig),
      mountGlbFallbackRig: (glbRig) => this.mountGlbFallbackRig(glbRig),
      mountMmdResult: (loaded) => {
        this.rig = loaded.rig;
        this.yield2d.setCanvasVisibilityForMode(this.gpuYieldedTo2D);
        this.frameMeshes(loaded.mmdMeshes, MMD_CULLING_MARGIN);
        this.mmdAnimeShader.attachToMaterials(loaded.mmdMaterials);
        this.mmdAnimeShader.setRimLightScale(this.framing.rimLight);
        this.mmdAnimeShader.setSuppressedByHologram(this.cortanaHologram.isEnabled());
        this.cortanaHologram.attachToMaterials(loaded.mmdMaterials);
        this.pictures = loaded.pictures;
        this.syncPictureSizes();
        this.syncPhysicsPauseState();
        console.info(
          `Model loaded: ${loaded.boneCount} bones, ${loaded.morphNames.size} morphs, physics ${this.physics.hasPhysics ? "on" : "off"}.`,
          `Face morphs available: ${[...loaded.morphNames].join(" ")}`,
        );
      },
      load2DSpriteRig: (manifest, opts) => this.load2DSpriteRig(manifest, opts),
      loadModelUrl: (url) => this.loadModel(url),
    };

    // Our motion has to be written to the bones before any MMD runtime reads them each frame.
    this.scene.onBeforeAnimationsObservable.add(() => this.animate());
    this.procedural.attachOculesics(this.oculesics);
    this.procedural.attachProsodyChoreography(this.prosodyChoreography);
    const isReduced = detectReducedMotionPreference();
    this.rt.reducedMotion = isReduced;
    this.procedural.setReducedMotion(isReduced);
    this.layers.attachHost({
      canvas: this.canvas,
      scene: this.scene,
      camera: this.camera,
      skyLight: this.skyLight,
      sunLight: this.sunLight,
    });
    wireStageTouchReactions({
      touch: this.touch,
      wind: this.wind,
      isTouchAudioEnabled: () => this.touchAudioEnabled,
      setMood: (m) => this.setMood(m),
      play: (g) => this.play(g),
      setTouchSquishDeg: (deg) => {
        this.rt.touchSquishDeg = deg;
      },
      triggerPmxExpression: (k, w, h) => this.triggerPmxExpression(k, w, h),
      stir: () => this.stir(),
    });

    const viewport = attachStageViewportListeners({
      canvas: this.canvas,
      isDisposed: () => this.rt.disposed,
      onVisibilityChange: (hidden) => this.setOccluded(hidden),
      onViewportResized: () => {
        this.syncHardwareScalingLevel(true);
        this.yield2d.sync2DCanvasBackingSize();
        if (this.webcamHologram.isHologramActive()) {
          this.webcamHologram.applyOffAxisHologramCamera();
        }
        this.stir();
      },
    });
    this.rt.occluded = viewport.initialOccluded;
    this.detachViewportListeners = viewport.dispose;

    // A graphics reset empties the canvas, and at rest she draws nothing that would fill it again.
    this.engine.onContextRestoredObservable.add(() => this.stir());

    this.syncHardwareScalingLevel(false);
    this.syncPhysicsPauseState();
    this.scheduleImmediateTick();
  }

  isBulletPhysicsInitialized(): boolean {
    return this.physics.bulletWasmInitialized;
  }

  setCompanionStateEnums(input: unknown): StageCompanionStateEnums {
    const sanitized = sanitizeCompanionStateEnums(input);
    this.rt.companionState = sanitized;
    this.procedural.setCompanionStateEnums(sanitized);
    this.stir();
    return { ...sanitized };
  }

  getCompanionStateEnums(): StageCompanionStateEnums {
    return { ...this.rt.companionState };
  }

  setWhisperPeek(active: boolean, side?: "left" | "right"): void {
    const nextSide = side === "left" || side === "right" ? side : this.rt.whisperPeekSide;
    const changed = active !== this.rt.whisperPeekActive || nextSide !== this.rt.whisperPeekSide;
    this.rt.whisperPeekActive = Boolean(active);
    this.rt.whisperPeekSide = nextSide;
    this.procedural.setEdgePeek(this.rt.whisperPeekActive, this.rt.whisperPeekSide);
    if (changed) this.stir();
  }

  setReducedMotion(reduced: boolean): void {
    const next = Boolean(reduced);
    if (next === this.rt.reducedMotion) return;
    this.rt.reducedMotion = next;
    this.procedural.setReducedMotion(next);
    this.oculesics.setReducedMotion(next);
    this.cortanaHologram.setReducedMotion(next);
    this.neural.syncNeuralAdapterGuards();
    this.stir();
  }

  setOculesicsGazeEnabled(enabled: boolean): void { this.neural.setOculesicsGazeEnabled(enabled); }
  setHandsOff(handsOff: boolean): void { this.neural.setHandsOff(handsOff); }
  setSharedAttentionGaze(signal: (SharedAttentionGazeSignal & Partial<StageUnifiedTargetGaze>) | null): void {
    this.neural.setSharedAttentionGaze(signal);
  }
  setUnifiedTargetGaze(signal: StageUnifiedTargetGaze | null): void { this.neural.setUnifiedTargetGaze(signal); }
  getUnifiedTargetGaze(): StageUnifiedTargetGaze | null { return this.neural.getUnifiedTargetGaze(); }
  applyPeripheralCue(cue: StagePeripheralCueSignal): boolean { return this.neural.applyPeripheralCue(cue); }
  setNeuralLoopbackBridge(bridge: StageLoopbackBridgeFn | null): void { this.neural.setNeuralLoopbackBridge(bridge); }
  configureNeuralFaceGesture(options: Parameters<StageNeuralOculesicsController["configureNeuralFaceGesture"]>[0]): {
    face: NeuralFaceAdapterTelemetry;
    gesture: NeuralGestureAdapterTelemetry;
  } {
    return this.neural.configureNeuralFaceGesture(options);
  }
  setProsodyChoreographyEnabled(enabled: boolean): void {
    this.prosodyChoreographyEnabled = enabled;
    this.prosodyChoreography.setEnabled(enabled);
    if (!enabled) this.faceState.speechCueBoost = { eyebrowRaise: 0, headTiltDeg: 0 };
  }
  getProsodyChoreographyTelemetry(): ProsodyChoreographyTelemetry { return this.prosodyChoreography.getTelemetry(); }
  pushAudio2FaceFrame(frame: Audio2Face3DFrame): boolean { return this.neural.pushAudio2FaceFrame(frame); }
  feedNeuralAudioChunk(
    samples: Float32Array,
    sampleRate = 16_000,
    emotionHint?: Audio2FaceEmotionVector,
  ): Promise<boolean> {
    return this.neural.feedNeuralAudioChunk(samples, sampleRate, emotionHint);
  }
  feedNeuralSpeechProsody(input: Partial<CoSpeechProsodyInput> = {}): Promise<boolean> {
    return this.neural.feedNeuralSpeechProsody(input);
  }
  pushCoSpeechGestureFrame(frame: NeuralUpperBodyPoseDeltaFrame): boolean {
    return this.neural.pushCoSpeechGestureFrame(frame);
  }
  getNeuralAnimationTelemetry(): StageNeuralAnimationTelemetry { return this.neural.getNeuralAnimationTelemetry(); }
  onNeuralTelemetryChange(listener: (telemetry: StageNeuralAnimationTelemetry) => void): () => void {
    return this.neural.onNeuralTelemetryChange(listener);
  }
  getOculesicsFrame(): OculesicsGazeFrame | null { return this.neural.getOculesicsFrame(); }
  getLastPeripheralCue(): StagePeripheralCueSignal | null { return this.neural.getLastPeripheralCue(); }
  getNeuralAdapterStatus(): { face: NeuralFaceAdapterTelemetry; gesture: NeuralGestureAdapterTelemetry } {
    return this.neural.getNeuralAdapterStatus();
  }

  setMissionPropActive(active: boolean): void {
    const next = Boolean(active);
    if (next === this.rt.missionPropActive) return;
    this.rt.missionPropActive = next;
    this.stir();
  }

  getTransientPropsState(): StageTransientPropsState {
    return this.transientProps.getState();
  }

  getEmbodimentState(): StageEmbodimentState {
    return {
      seatedBlend: Number(this.procedural.getSeatedBlend().toFixed(4)),
      edgePeekBlend: Number(this.procedural.getEdgePeekBlend().toFixed(4)),
      edgePeekSide: this.rt.whisperPeekSide,
      companionState: { ...this.rt.companionState },
      microBlendshapes: { ...this.faceState.lastMicroBlendshapes },
      lastWinkSide: this.procedural.getLastWinkSide(),
      bulletPhysicsInitialized: this.physics.bulletWasmInitialized,
      clipLayeredGazeActive: this.rt.lastClipLayeredGazeActive,
      transientProps: this.transientProps.getState(),
    };
  }

  private disposeTransientProps(): void {
    this.transientProps.dispose(this.rt.reducedMotion);
    this.transientPropDatapad = this.transientProps.datapad;
  }

  private syncHardwareScalingLevel(resizeFirst = true): number {
    const dpr = readWindowDevicePixelRatio();
    const targetLevel = computeStageHardwareScalingLevel(dpr, this.hardwareTier, this.lowPower);
    if (resizeFirst) this.engine.resize();
    this.appliedHardwareScalingLevel = targetLevel;
    this.engine.setHardwareScalingLevel(targetLevel);
    return targetLevel;
  }

  setHardwareTier(tier: StageHardwareTier): number {
    this.hardwareTier = tier;
    this.fpsLimiter.setVramTier(tier);
    const level = this.syncHardwareScalingLevel(false);
    this.stir();
    return level;
  }

  getGraphicsBackendStatus(): StageGraphicsBackendStatus { return { ...this.graphicsBackendStatus }; }
  getEyeHighlightParallax(): EyeHighlightParallaxResult { return { ...this.eyeHighlightParallax }; }
  getHardwareScalingLevel(): number { return this.appliedHardwareScalingLevel; }
  getYield2DStatus(): StageYield2DStatus { return this.yield2d.getStatus(); }
  get hasModel(): boolean { return this.rig !== null || this.gpuYieldedTo2D; }

  private canRunLoop(): boolean {
    return !this.rt.disposed && this.rt.visible && !this.rt.occluded && !this.suspended;
  }

  private is2DOnlyMode(): boolean {
    return this.gpuYieldedTo2D || this.rig?.kind === "sprite2d";
  }

  private shouldPausePhysics(): boolean {
    return (
      this.rt.sleep > 0.99 ||
      this.rt.occluded ||
      this.suspended ||
      this.gpuYieldedTo2D ||
      !this.rt.visible ||
      this.rig?.kind === "sprite2d"
    );
  }

  private syncPhysicsPauseState(): void {
    this.physics.syncPhysicsPauseState(this.shouldPausePhysics());
  }

  private cancelScheduledTicks(): void {
    if (this.frameRequest !== 0 && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.frameRequest);
      this.frameRequest = 0;
    }
    if (this.paceTimer !== null) {
      clearTimeout(this.paceTimer);
      this.paceTimer = null;
    }
  }

  private scheduleImmediateTick(): void {
    if (!this.canRunLoop() || typeof requestAnimationFrame !== "function") return;
    if (this.paceTimer !== null) {
      clearTimeout(this.paceTimer);
      this.paceTimer = null;
    }
    if (this.frameRequest === 0) {
      this.frameRequest = requestAnimationFrame(this.tick);
    }
  }

  private currentPace(now: number): "lively" | "idle" | "asleep" {
    if (this.rt.asleep) return "asleep";
    if (
      this.rt.focusCompanyMode &&
      this.rt.talkLevel < 0.05 &&
      this.rt.voiceLevel === null &&
      !this.rt.gesture
    ) {
      return "idle";
    }
    const motionPlaying =
      this.rt.activeVmd !== null ||
      this.rt.vrmaClipName !== null ||
      (this.rt.lastMusicFrame?.active ?? false);
    if (
      motionPlaying ||
      now < this.livelyUntil ||
      this.rt.talkLevel > 0.05 ||
      this.rt.voiceLevel !== null
    ) {
      return "lively";
    }
    return "idle";
  }

  private scheduleNextTick(pace: "lively" | "idle" | "asleep", now: number): void {
    if (!this.canRunLoop() || typeof requestAnimationFrame !== "function") return;
    const sleepAtRest = this.rt.asleep ? this.rt.sleep >= 0.99 : this.rt.sleep <= 0.01;
    const canZeroHzSettle =
      this.neural.oculesicsEnabled &&
      this.neural.lastOculesicsFrame?.idleSettled === true &&
      this.neural.lastOculesicsFrame.recommendedRenderHz === 0 &&
      (pace === "idle" || pace === "asleep") &&
      sleepAtRest &&
      !this.thinking &&
      !this.rt.listening &&
      this.rt.talkLevel <= 0.01 &&
      this.rt.voiceLevel === null &&
      !this.rt.gesture &&
      !this.rt.activeVmd &&
      !this.rt.vrmaClipName &&
      !this.webcamHologram.isHologramActive() &&
      !(this.rt.lastMusicFrame?.active ?? false) &&
      this.neural.peripheralCueTimer === null;
    if (canZeroHzSettle) {
      this.neural.oculesicsIdleSettled = true;
      return;
    }
    this.neural.oculesicsIdleSettled = false;
    const targetFps = this.fpsLimiter.effectiveFps(pace);
    if (pace === "lively" && targetFps >= 60 && !this.is2DOnlyMode()) {
      this.frameRequest = requestAnimationFrame(this.tick);
      return;
    }
    if (this.fpsLimiter.activePacing() === "average") {
      const waitMs = this.fpsLimiter.msUntilNextFrame(now, pace);
      if (waitMs <= 4 || typeof setTimeout !== "function") {
        this.frameRequest = requestAnimationFrame(this.tick);
        return;
      }
      this.paceTimer = setTimeout(() => {
        this.paceTimer = null;
        if (!this.canRunLoop()) return;
        this.frameRequest = requestAnimationFrame(this.tick);
      }, waitMs - 4);
      return;
    }
    const intervalMs = Math.round(1000 / Math.max(1, targetFps));
    const delayMs = Math.max(4, intervalMs - 4);
    if (typeof setTimeout === "function") {
      this.paceTimer = setTimeout(() => {
        this.paceTimer = null;
        if (!this.canRunLoop()) return;
        this.frameRequest = requestAnimationFrame(this.tick);
      }, delayMs);
    } else {
      this.frameRequest = requestAnimationFrame(this.tick);
    }
  }

  private readonly tick = (now: number): void => {
    this.frameRequest = 0;
    if (!this.canRunLoop()) {
      this.syncPhysicsPauseState();
      return;
    }
    const pace = this.currentPace(now);
    if (this.fpsLimiter.shouldRender(now, pace)) {
      this.syncPhysicsPauseState();
      if (this.is2DOnlyMode()) {
        const dt =
          this.last2DFrameAtMs === null
            ? 1 / Math.max(1, this.fpsLimiter.effectiveFps(pace))
            : Math.max(0.001, Math.min(0.1, (now - this.last2DFrameAtMs) / 1000));
        this.last2DFrameAtMs = now;
        this.step2DFrame(dt);
      } else {
        this.last2DFrameAtMs = null;
        this.engine.beginFrame();
        this.scene.render();
        this.engine.endFrame();
        this.webglRenderCount += 1;
      }
      this.framesDrawn += 1;
      if (now - this.countedSince >= 10_000) {
        console.debug(
          `[stage] ${(this.framesDrawn / ((now - this.countedSince) / 1000)).toFixed(1)} frames a second (${pace}, cap ${this.fpsLimiter.getCap()}, 2d=${this.is2DOnlyMode()})`,
        );
        this.framesDrawn = 0;
        this.countedSince = now;
      }
    }
    this.scheduleNextTick(pace, now);
  };

  private stir(): void {
    const wasSettled = this.neural.oculesicsIdleSettled;
    this.neural.oculesicsIdleSettled = false;
    this.livelyUntil = performance.now() + LIVELY_FOR_MS;
    if (this.canRunLoop() && (this.paceTimer !== null || (wasSettled && this.frameRequest === 0))) {
      this.scheduleImmediateTick();
    }
  }

  setVisible(visible: boolean): void {
    if (visible === this.rt.visible) return;
    this.rt.visible = visible;
    this.syncPhysicsPauseState();
    if (!this.canRunLoop()) this.cancelScheduledTicks();
    else {
      this.livelyUntil = performance.now() + LIVELY_FOR_MS;
      this.scheduleImmediateTick();
    }
    if (this.rt.characterStateFrame) {
      this.rt.characterStateFrame = { ...this.rt.characterStateFrame, avatarVisible: visible };
    }
  }

  setOccluded(occluded: boolean): void {
    if (occluded === this.rt.occluded) return;
    this.rt.occluded = occluded;
    this.webcamHologram.setOccluded(occluded);
    this.syncPhysicsPauseState();
    if (!this.canRunLoop()) this.cancelScheduledTicks();
    else {
      this.livelyUntil = performance.now() + LIVELY_FOR_MS;
      this.scheduleImmediateTick();
    }
  }

  suspendRender(suspended = true): void {
    if (suspended === this.suspended) return;
    this.suspended = suspended;
    this.syncPhysicsPauseState();
    if (!this.canRunLoop()) this.cancelScheduledTicks();
    else {
      this.livelyUntil = performance.now() + LIVELY_FOR_MS;
      this.scheduleImmediateTick();
    }
  }

  resumeRender(): void { this.suspendRender(false); }
  async yieldGpuTo2D(options: StageYield2DOptions = {}): Promise<{
    yielded: true;
    mode: "2d-sprite";
    webglPaused: true;
  }> {
    return this.yield2d.yieldGpuTo2D(options);
  }
  restoreGpuFrom2D(): { yielded: false; webglPaused: boolean } { return this.yield2d.restoreGpuFrom2D(); }

  setFocusCompanyMode(
    active: boolean,
  ): { active: boolean; idlePreset: IdleLoopPreset; fpsCap: StageFpsCap } {
    if (active === this.rt.focusCompanyMode) {
      return {
        active: this.rt.focusCompanyMode,
        idlePreset: this.rt.idlePreset,
        fpsCap: this.fpsLimiter.getCap(),
      };
    }
    this.rt.focusCompanyMode = active;
    if (active) {
      this.focusCompanySaved = {
        idlePreset: this.rt.idlePreset,
        fpsCap: this.fpsLimiter.getCap(),
      };
      this.rt.idlePreset = "focused-stand";
      this.idleFlourishes.reset(this.rt.clock, "focused-stand");
      this.fpsLimiter.setCap(15);
      this.rt.paralinguisticTarget = { leanForward: -0.05, headTiltDeg: 0, energyScale: 0.82 };
    } else if (this.focusCompanySaved) {
      this.rt.idlePreset = this.focusCompanySaved.idlePreset;
      this.idleFlourishes.reset(this.rt.clock, this.rt.idlePreset);
      this.fpsLimiter.setCap(this.focusCompanySaved.fpsCap);
      this.focusCompanySaved = null;
      this.rt.paralinguisticTarget = { leanForward: 0, headTiltDeg: 0, energyScale: 1 };
    }
    this.stir();
    return {
      active: this.rt.focusCompanyMode,
      idlePreset: this.rt.idlePreset,
      fpsCap: this.fpsLimiter.getCap(),
    };
  }

  isFocusCompanyMode(): boolean { return this.rt.focusCompanyMode; }

  getRenderLoopStatus(): StageRenderLoopStatus {
    return {
      visible: this.rt.visible,
      occluded: this.rt.occluded,
      suspended: this.suspended,
      gpuYieldedTo2D: this.gpuYieldedTo2D,
      is2DOnly: this.is2DOnlyMode(),
      physicsPaused: this.shouldPausePhysics(),
      bulletPhysicsInitialized: this.physics.bulletWasmInitialized,
      focusCompanyMode: this.rt.focusCompanyMode,
      sleep: Number(this.rt.sleep.toFixed(4)),
      currentBlink: Number(this.faceState.currentBlink.toFixed(4)),
      webglRenderCount: this.webglRenderCount,
      twoDRenderCount: this.rt.twoDRenderCount,
      rafScheduled: this.frameRequest !== 0,
      paceTimerActive: this.paceTimer !== null,
      idleSettled: this.neural.oculesicsIdleSettled,
      recommendedRenderHz: this.neural.oculesicsIdleSettled ? 0 : 60,
    };
  }

  getAvatarVisible(): boolean { return this.rt.visible; }
  getCharacterStateFrame(): CharacterStateFrame | null {
    return this.rt.characterStateFrame ? cloneCharacterStateFrame(this.rt.characterStateFrame) : null;
  }
  onAvatarHiddenFallback(listener: (frame: CharacterStateFrame) => void): () => void {
    this.avatarHiddenFallbackListeners.add(listener);
    return () => { this.avatarHiddenFallbackListeners.delete(listener); };
  }

  applyCharacterStateFrame(frame: CharacterStateFrame): StageCharacterStateApplication {
    const prevFrame = this.rt.characterStateFrame;
    this.rt.characterStateFrame = cloneCharacterStateFrame(frame);
    const { cloned, application } = applyCharacterStateFrameToStage({
      frame,
      prevFrame,
      visible: this.rt.visible,
      activeWindowDir: this.webcamHologram.activeWindowDir,
      oculesicsEnabled: this.neural.oculesicsEnabled,
      handsOff: this.neural.handsOff,
      procedural: this.procedural,
      fallbackListeners: this.avatarHiddenFallbackListeners,
      setVisible: (v) => this.setVisible(v),
      setMood: (m) => { this.rt.mood = m; },
      setThinking: (v) => { this.thinking = v; },
      setListening: (v) => { this.rt.listening = v; },
      setParalinguisticTarget: (target) => { this.rt.paralinguisticTarget = target; },
      setGazeTarget: (target) => { this.rt.gazeTarget = target; },
      play: (g) => this.play(g),
      stir: () => this.stir(),
    });
    this.rt.characterStateFrame = cloned;
    return application;
  }

  setFpsCap(cap: StageFpsCap): StageFpsCap {
    const applied = this.fpsLimiter.setCap(cap);
    this.stir();
    return applied;
  }
  getFpsCap(): StageFpsCap { return this.fpsLimiter.getCap(); }
  setLowPowerMode(on: boolean): void {
    if (on === this.lowPower) return;
    this.lowPower = on;
    this.fpsLimiter.setLowPower(on);
    this.syncHardwareScalingLevel(false);
    this.syncPictureSizes();
    this.stir();
  }
  private syncPictureSizes(): void {
    void sizeTextures(this.pictures, () => this.lowPower);
  }
  setFullFrameRate(on: boolean): void {
    const pacing = on === true ? "average" : "strict";
    if (this.fpsLimiter.getPacing() === pacing) return;
    this.fpsLimiter.setPacing(pacing);
    this.stir();
  }
  setHighRefresh120Hz(enabled: boolean): HighRefreshPacingDecision {
    const decision = this.fpsLimiter.setHighRefresh120Hz(enabled);
    this.stir();
    return decision;
  }
  setBatteryPower(onBattery: boolean): HighRefreshPacingDecision {
    const decision = this.fpsLimiter.setBatteryPower(onBattery);
    this.stir();
    return decision;
  }
  getHighRefreshPacingPolicy(): HighRefreshPacingDecision { return this.fpsLimiter.getPacingPolicy(); }

  setSittingMode(mode: SittingMode): void { this.sitting.setMode(mode); this.stir(); }
  getSittingMode(): SittingMode { return this.sitting.getMode(); }
  updateSittingGeometry(input: SittingUpdateInput, dtSec = 1 / 60): SittingPlacement {
    const placement = this.sitting.step(dtSec, input);
    const slideVel =
      (placement.slideAsideOffsetPx - this.lastSlideOffsetPx) / Math.max(0.016, dtSec);
    this.lastSlideOffsetPx = placement.slideAsideOffsetPx;
    if (Math.abs(slideVel) > 25) {
      this.wind.injectImpulse(Math.max(-1.8, Math.min(1.8, -slideVel / 320)), 0, 0);
    }
    this.rt.dockFacingDegTarget = placement.facingYawDeg;
    if (placement.slidingAside) this.stir();
    return placement;
  }
  getSittingPlacement(): SittingPlacement | null { return this.sitting.currentPlacement(); }
  handlePointerDown(normX: number, normY: number, nowMs = performance.now()): TouchRegion {
    return this.touch.onPointerDown(normX, normY, nowMs, this.framing);
  }
  handlePointerMove(normX: number, normY: number, nowMs = performance.now()): TouchReactionEvent | null {
    return this.touch.onPointerMove(normX, normY, nowMs, this.framing);
  }
  handlePointerUp(normX: number, normY: number, nowMs = performance.now()): TouchReactionEvent | null {
    return this.touch.onPointerUp(normX, normY, nowMs, this.framing);
  }
  onTouchReaction(listener: (event: TouchReactionEvent) => void): () => void { return this.touch.onReaction(listener); }
  onTouchAudioCue(listener: (cue: TouchAudioCue, event: TouchReactionEvent) => void): () => void {
    return this.touch.onAudioCue(listener);
  }
  setTouchAudioEnabled(enabled: boolean): void { this.touchAudioEnabled = enabled; }

  triggerPmxExpression(kind: PmxExpressionKind, weight = 0.85, holdMs = 1800): void {
    triggerPmxExpressionOnState(this.faceState, this.procedural, kind, weight, holdMs);
    this.stir();
  }

  triggerPlayfulCheekReaction(): void {
    this.setMood("smug");
    this.play("perk");
    this.rt.touchSquishDeg = -3.6;
    this.triggerPmxExpression("wink", 0.95, 520);
    this.triggerPmxExpression("blush", 0.72, 2200);
    this.wind.injectImpulse(-0.4, -0.15, 0.12);
    if (this.touchAudioEnabled) {
      playSubtleTactileCue({ id: "playful-squeak", pitchHz: 680, durationMs: 115, gain: 0.08 });
    }
    this.stir();
  }

  hitTestSilhouette(clientX: number, clientY: number): boolean {
    return hitTestStageSilhouette({
      clientX,
      clientY,
      rig: this.rig,
      gpuYieldedTo2D: this.gpuYieldedTo2D,
      is2DOnlyMode: this.is2DOnlyMode(),
      canvas: this.canvas,
      canvas2d: this.canvas2d,
      touch: this.touch,
      framing: this.framing,
      camera: this.camera,
      baseBounds: this.rt.baseBounds,
      workShiftWorld: this.workPresence.workShift.world,
    });
  }

  setWindPhysics(patch: Partial<WindPhysicsConfig>): WindPhysicsConfig {
    const next = this.wind.setConfig(patch);
    this.stir();
    return next;
  }
  getWindPhysics(): WindPhysicsConfig { return this.wind.getConfig(); }
  injectWindImpulse(vx: number, vy = 0, vz = 0): void { this.wind.injectImpulse(vx, vy, vz); this.stir(); }

  setMusicReactiveEnabled(enabled: boolean): void {
    this.music.setEnabled(enabled);
    if (!enabled) this.rt.lastMusicFrame = null;
    this.stir();
  }
  setMusicReactiveConfig(patch: Partial<MusicReactiveConfig>): MusicReactiveConfig {
    const next = this.music.setConfig(patch);
    this.stir();
    return next;
  }
  feedMusicSpectrum(bins: ArrayLike<number>, nowMs = performance.now()): MusicReactiveFrame {
    const frame = this.music.feedFrequencyBins(bins, nowMs);
    this.rt.lastMusicFrame = frame;
    if (frame.active) this.stir();
    return frame;
  }
  feedAudioSpectrum(bins: ArrayLike<number>, nowMs = performance.now()): MusicReactiveFrame {
    return this.feedMusicSpectrum(bins, nowMs);
  }
  getMusicReactiveState(): { enabled: boolean; frame: MusicReactiveFrame | null } {
    return {
      enabled: this.music.enabled,
      frame: this.rt.lastMusicFrame ? { ...this.rt.lastMusicFrame } : null,
    };
  }
  feedAudioPcm(
    pcm: ArrayLike<number>,
    sampleRateHz = 16_000,
    nowMs = performance.now(),
  ): MusicReactiveFrame {
    const frame = this.music.feedPcmSamples(pcm, sampleRateHz, nowMs);
    this.rt.lastMusicFrame = frame;
    if (frame.active) this.stir();
    return frame;
  }

  setSolidBackdrop(on: boolean): void {
    if (on === this.solidBackdrop) return;
    this.solidBackdrop = on;
    if (this.roomPreset === "none") {
      this.scene.clearColor = on
        ? new Color4(0x14 / 255, 0x18 / 255, 0x24 / 255, 1)
        : new Color4(0, 0, 0, 0);
    }
    this.stir();
  }

  setDockEdge(edge: DockEdge): void {
    this.rt.dockFacingDegTarget = facingYawForEdge(edge);
    this.stir();
  }

  setRoomScene(preset: RoomScenePreset): void {
    if (preset === this.roomPreset && this.roomGroup) return;
    this.roomPreset = preset;
    this.roomGroup = disposeRoomSceneGroup(this.roomGroup);
    this.roomGroup = buildRoomSceneGroup(this.scene, preset, this.solidBackdrop);
    this.stir();
  }

  private applyLightingState(state: StageLightingState): void {
    this.currentLighting = state;
    this.baseLighting = applyLightingToBabylonScene({
      scene: this.scene,
      skyLight: this.skyLight,
      sunLight: this.sunLight,
      state,
      rimLight: this.framing.rimLight,
      rig: this.rig,
      mmdAnimeShader: this.mmdAnimeShader,
    });
    if (!this.suspended && !this.gpuYieldedTo2D) {
      this.stir();
    }
  }

  /** Applies a Controls Island Stage Lighting Mood preset while preserving 0-FPS/2D yield invariants. */
  setLightingMood(mood: StageLightingMood): StageLightingState {
    this.lightingMood = mood;
    this.lightingMode = "mood";
    const state = getStageLightingMoodState(mood);
    this.applyLightingState(state);
    return state;
  }

  getLightingMood(): StageLightingMood { return this.lightingMood; }

  /**
   * Projects a volatile RAM room-probe frame through the FLAME-free `USC-ICT/ICT-FaceKit` (`MIT`)
   * L2 (9-band SH) relighting engine (`< 2 ms` @ `60 FPS`) and applies it live to VRM 1.0 / MMD lights.
   */
  applyAmbientRoomProbe(input?: VolatileProbeBufferInput): AmbientRelightingFrame {
    const frame = input
      ? this.ambientRelighting.stepFromVolatileRoomProbe(input)
      : this.ambientRelighting.stepFromRoomEnvironment();
    this.currentLighting = frame.stageLightingState;
    this.baseLighting = applyAmbientRoomProbeToBabylonScene({
      scene: this.scene,
      skyLight: this.skyLight,
      sunLight: this.sunLight,
      probeFrame: frame,
      rimLight: this.framing.rimLight,
      rig: this.rig,
      mmdAnimeShader: this.mmdAnimeShader,
    });
    if (!this.suspended && !this.gpuYieldedTo2D) {
      this.stir();
    }
    return frame;
  }

  getAmbientRelightingTelemetry(): AmbientRelightingTelemetry {
    return this.ambientRelighting.getTelemetry();
  }

  /**
   * Live runtime toggle wired from `config.stage.ambientRelightingEnabled` via `stageEmbodiment`.
   * Enabling drives `applyAmbientRoomProbe()` immediately; disabling restores non-probe lighting.
   */
  setAmbientRelightingEnabled(enabled: boolean): AmbientRelightingTelemetry {
    if (enabled) {
      this.ambientRelighting.setEnabled(true);
      this.applyAmbientRoomProbe();
      return this.getAmbientRelightingTelemetry();
    }
    const res = applyAmbientRelightingToggleToBabylonScene({
      engine: this.ambientRelighting,
      enabled: false,
      scene: this.scene,
      skyLight: this.skyLight,
      sunLight: this.sunLight,
      rimLight: this.framing.rimLight,
      rig: this.rig,
      mmdAnimeShader: this.mmdAnimeShader,
    });
    this.baseLighting = res.baseLighting;
    if (this.lightingMode === "mood") {
      this.setLightingMood(this.lightingMood);
    } else if (this.lightingMode !== "default") {
      this.setLightingMode(this.lightingMode);
    } else if (!this.suspended && !this.gpuYieldedTo2D) {
      this.stir();
    }
    return res.telemetry;
  }

  setLightingMode(mode: "default" | "time-of-day" | "screen-ambient", now = new Date()): void {
    this.lightingMode = mode;
    if (mode === "default") {
      if (this.ambientRelighting.isEnabled) {
        this.applyAmbientRoomProbe();
        return;
      }
      this.baseLighting = applyDefaultLightingToBabylonScene({
        scene: this.scene,
        skyLight: this.skyLight,
        sunLight: this.sunLight,
        rimLight: this.framing.rimLight,
        rig: this.rig,
        mmdAnimeShader: this.mmdAnimeShader,
      });
      if (!this.suspended && !this.gpuYieldedTo2D) {
        this.stir();
      }
      return;
    }
    this.applyTimeOfDayLighting(now);
  }

  setHologramShader(enabled: boolean, options?: CortanaHologramOptions): CortanaHologramShaderState {
    const state = this.cortanaHologram.setEnabled(enabled, options);
    this.mmdAnimeShader.setSuppressedByHologram(enabled);
    if (!this.suspended && !this.gpuYieldedTo2D) {
      this.stir();
    }
    return state;
  }
  getHologramShaderState(): CortanaHologramShaderState { return this.cortanaHologram.getState(); }
  getMmdAnimeShaderState(): MmdAnimeShaderState { return this.mmdAnimeShader.getState(); }
  triggerCortanaBeamIn(durationSec?: number): CortanaHologramShaderState {
    this.cortanaHologram.triggerBeamIn(durationSec);
    if (!this.suspended && !this.gpuYieldedTo2D) this.stir();
    return this.cortanaHologram.getState();
  }
  triggerCortanaGlitchPulse(intensity?: number, durationSec?: number): CortanaHologramShaderState {
    this.cortanaHologram.triggerGlitchPulse(intensity, durationSec);
    if (!this.suspended && !this.gpuYieldedTo2D) this.stir();
    return this.cortanaHologram.getState();
  }

  setDesktopCursorDirection(dx: number, dy: number, nowMs = performance.now()): boolean {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;
    if (nowMs - this.rt.lastDesktopCursorSampleMs < 80) return false;
    this.rt.lastDesktopCursorSampleMs = nowMs;
    this.rt.desktopCursorDir = {
      dx: Math.max(-1, Math.min(1, dx)),
      dy: Math.max(-1, Math.min(1, dy)),
      updatedAtMs: nowMs,
    };
    return true;
  }
  clearDesktopCursorDirection(): void {
    this.rt.desktopCursorDir = null;
    this.rt.lastDesktopCursorSampleMs = -Infinity;
  }
  getDesktopCursorDirection(): { dx: number; dy: number } | null {
    return this.rt.desktopCursorDir
      ? { dx: this.rt.desktopCursorDir.dx, dy: this.rt.desktopCursorDir.dy }
      : null;
  }

  applyToolActivityChoreography(label: string, nowMs = performance.now()): ToolChoreographyDirective {
    this.rt.toolChoreographyActive = true;
    const { directive, nextLastAtMs } = applyToolActivityChoreographyToStage({
      label,
      nowMs,
      lastToolChoreographyAtMs: this.rt.lastToolChoreographyAtMs,
      activeWindowDir: this.webcamHologram.activeWindowDir,
      setParalinguisticTarget: (t) => { this.rt.paralinguisticTarget = t; },
      setMood: (m) => this.setMood(m),
      lookAt: (x, y) => this.lookAt(x, y),
      play: (g) => this.play(g),
      stir: () => this.stir(),
    });
    this.rt.lastToolChoreographyAtMs = nextLastAtMs;
    return directive;
  }

  applyToolOutcomeChoreography(outcome: "success" | "error" | "denied"): void {
    this.rt.toolChoreographyActive = false;
    if (outcome === "success") {
      this.rt.paralinguisticTarget = { leanForward: 0.05, headTiltDeg: 0, energyScale: 1.02 };
      this.lookAt(0, 0.05);
      this.play("nod");
    } else if (outcome === "error") {
      this.setMood("worried");
      this.rt.paralinguisticTarget = { leanForward: -0.1, headTiltDeg: -5, energyScale: 0.88 };
      this.play("shrug");
    } else {
      this.rt.paralinguisticTarget = { leanForward: 0, headTiltDeg: 0, energyScale: 0.96 };
      this.lookAt(0, 0);
    }
    this.stir();
  }

  processSpeechTextDelta(delta: string, nowMs = performance.now()): SpeechBeatEvent | null {
    if (!this.prosodyChoreographyEnabled) return null;
    const beat = this.speechBeat.push(delta, nowMs);
    if (!beat) return null;
    this.faceState.speechCueBoost = {
      eyebrowRaise: beat.eyebrowRaise,
      headTiltDeg: beat.headTiltDeg,
    };
    if (!this.rt.gesture) this.play(beat.gesture);
    this.stir();
    return beat;
  }

  resetSpeechChoreography(): void {
    this.speechBeat.reset();
    this.faceState.speechCueBoost = { eyebrowRaise: 0, headTiltDeg: 0 };
    if (this.rt.toolChoreographyActive) {
      this.rt.toolChoreographyActive = false;
      this.rt.paralinguisticTarget = { leanForward: 0, headTiltDeg: 0, energyScale: 1 };
    }
  }

  applyTimeOfDayLighting(now = new Date()): StageLightingState {
    const computed = computeTimeOfDayLighting(now);
    if (this.lightingMode !== "screen-ambient") this.applyLightingState(computed);
    else this.currentLighting = computed;
    return computed;
  }

  applyScreenAmbientColor(rgb: readonly [number, number, number], strength = 0.45): StageLightingState {
    if (this.ambientRelighting.isEnabled) {
      const frame = this.ambientRelighting.stepFromRoomEnvironment({ monitorRgb: rgb });
      this.currentLighting = frame.stageLightingState;
      this.baseLighting = applyAmbientRoomProbeToBabylonScene({
        scene: this.scene,
        skyLight: this.skyLight,
        sunLight: this.sunLight,
        probeFrame: frame,
        rimLight: this.framing.rimLight,
        rig: this.rig,
        mmdAnimeShader: this.mmdAnimeShader,
      });
      if (!this.suspended && !this.gpuYieldedTo2D) {
        this.stir();
      }
      return frame.stageLightingState;
    }
    const blended = blendAmbientScreenLighting(this.currentLighting, rgb, strength);
    this.applyLightingState(blended);
    return blended;
  }

  setHologramModeEnabled(enabled: boolean): void { this.webcamHologram.setHologramModeEnabled(enabled); }
  setActiveWindowDirection(dir: ActiveWindowDirection | null): void { this.webcamHologram.setActiveWindowDirection(dir); }
  setPerchTelemetry(telemetry: PerchTelemetry): void {
    this.telemetry.setPerchTelemetry(telemetry, {
      observeVelocity: (velocity) => this.workPresence.observePerchVelocity(velocity),
      setDockFacingDegTarget: (deg) => { this.rt.dockFacingDegTarget = deg; },
      injectWindImpulse: (vx, vy, vz) => this.wind.injectImpulse(vx, vy, vz),
      stir: () => this.stir(),
    });
  }
  getPerchTelemetry(): PerchTelemetry { return this.telemetry.getPerchTelemetry(); }
  setSubtitlesTelemetry(telemetry: LiveSubtitlesTelemetry): void { this.telemetry.setSubtitlesTelemetry(telemetry); }
  getSubtitlesTelemetry(): LiveSubtitlesTelemetry { return this.telemetry.getSubtitlesTelemetry(); }
  setTacticalTelemetry(status: TacticalOfficerStatus): void { this.telemetry.setTacticalTelemetry(status); }
  getTacticalTelemetry(): TacticalOfficerStatus { return this.telemetry.getTacticalTelemetry(); }
  setWindowsAgentTelemetry(status: WindowsAgentPlatformStatus): void { this.telemetry.setWindowsAgentTelemetry(status); }
  getWindowsAgentTelemetry(): WindowsAgentPlatformStatus { return this.telemetry.getWindowsAgentTelemetry(); }
  setPluginSandboxTelemetry(status: PluginSandboxPlatformSummary): void { this.telemetry.setPluginSandboxTelemetry(status); }
  getPluginSandboxTelemetry(): PluginSandboxPlatformSummary { return this.telemetry.getPluginSandboxTelemetry(); }
  setCustomBrainTelemetry(status: CustomBrainDebugTelemetry): void {
    this.telemetry.setCustomBrainTelemetry(status, (resolvedTier) => {
      if (resolvedTier !== this.hardwareTier) {
        this.hardwareTier = resolvedTier;
        this.syncHardwareScalingLevel(false);
      }
    });
  }
  getCustomBrainTelemetry(): CustomBrainDebugTelemetry | null { return this.telemetry.getCustomBrainTelemetry(); }

  attachHologramWebcamDriver(driver: HologramWebcamDriver | null): void { this.webcamHologram.attachHologramWebcamDriver(driver); }
  getHologramWebcamDriver(): HologramWebcamDriver | null { return this.webcamHologram.getHologramWebcamDriver(); }
  getHologramWebcamDriverStatus(): HologramWebcamDriverStatus | null { return this.webcamHologram.getHologramWebcamDriverStatus(); }
  setWebcamResourcePressure(underPressure: boolean): void { this.webcamHologram.setWebcamResourcePressure(underPressure); }
  applyFaceTrackingResult(result: FaceTrackingResult): void { this.webcamHologram.applyFaceTrackingResult(result); }
  getHologramTelemetry(): HologramTelemetry { return this.webcamHologram.getHologramTelemetry(); }
  feedPresenceFrame(luma: Uint8Array, width: number, height: number, nowMs = Date.now()): PresenceUpdate {
    return this.webcamHologram.feedPresenceFrame(luma, width, height, nowMs);
  }
  getWebcamParallaxOffset(): { offsetX: number; offsetY: number; yawDeg: number } { return this.webcamHologram.getWebcamParallaxOffset(); }
  getWebcamPresenceStatus(): WebcamPresenceStatus { return this.webcamHologram.getWebcamPresenceStatus(); }
  onWebcamStatusChange(listener: (status: WebcamPresenceStatus) => void): () => void {
    return this.webcamHologram.onWebcamStatusChange(listener);
  }
  async setWebcamPresenceEnabled(
    enabled: boolean,
    options?: { pauseReason?: WebcamPauseReason; pauseDetail?: string },
  ): Promise<boolean> {
    return this.webcamHologram.setWebcamPresenceEnabled(enabled, options);
  }

  setMood(mood: Mood): void {
    if (mood !== this.rt.mood) this.stir();
    this.rt.mood = mood;
    if (mood === "excited") this.play("perk");
  }
  setThinking(thinking: boolean): void { if (thinking !== this.thinking) this.stir(); this.thinking = thinking; }
  talk(): void { this.rt.talkUntil = this.rt.clock + 0.35; this.stir(); }
  setVoiceLevel(level: number | null): void { this.rt.voiceLevel = level; if (level !== null) this.stir(); }
  setAudioClock(clockSec: (() => number) | null): void { this.audioClock = clockSec; }
  private nowAudioSec(): number {
    const t = this.audioClock?.();
    return typeof t === "number" && Number.isFinite(t) ? t : performance.now() / 1000;
  }
  enqueueVisemeChunk(clip: {
    startAtSec: number;
    durationSec?: number;
    frames: readonly VisemeFrame[];
    cues?: readonly ExpressiveCueFrame[];
  }): void {
    if (clip.frames.length === 0 && (clip.cues?.length ?? 0) === 0) return;
    this.visemeTimeline.enqueue(clip);
    this.stir();
  }
  setVisemes(
    frames: readonly VisemeFrame[],
    startedAtMs = performance.now(),
    cues?: readonly ExpressiveCueFrame[],
  ): void {
    if (frames.length === 0 && (cues?.length ?? 0) === 0) {
      this.clearVisemes();
      return;
    }
    const startAtSec = this.audioClock
      ? this.audioClock() + Math.max(0, (startedAtMs - performance.now()) / 1000)
      : startedAtMs / 1000;
    this.visemeTimeline.replace({ frames, cues, startAtSec });
    this.stir();
  }
  clearVisemes(): void { this.visemeTimeline.clear(); }
  lookAt(x: number, y: number): void {
    this.rt.gazeTarget = { x: Math.max(-1, Math.min(1, x)), y: Math.max(-1, Math.min(1, y)) };
    this.stir();
  }
  setScreenGaze(normX: number, normY: number): void {
    const nx = Math.max(0, Math.min(1, normX));
    const ny = Math.max(0, Math.min(1, normY));
    this.lookAt((nx - 0.5) * 2, (0.5 - ny) * 2);
  }
  setListening(listening: boolean): void { if (listening !== this.rt.listening) this.stir(); this.rt.listening = listening; }
  setUserAttention(source: "voice" | "typing", active: boolean): void { this.workPresence.setUserAttention(source, active); }
  setAsleep(asleep: boolean): void {
    if (asleep === this.rt.asleep) return;
    this.rt.asleep = asleep;
    if (!asleep) this.rt.startle = 1;
    this.stir();
  }
  play(kind: Gesture): void {
    this.rt.gesture = { kind, startedAt: this.rt.clock };
    this.livelyUntil = performance.now() + GESTURES[kind] * 1000 + LIVELY_FOR_MS;
    this.stir();
  }

  setWorkPresence(msg: StageWorkPresence): void { this.workPresence.setWorkPresence(msg); }
  getReachGeometry(): StageReachGeometry | null { return this.workPresence.getReachGeometry(); }
  onReachReady(listener: (targetId: string) => void): () => void { return this.workPresence.onReachReady(listener); }
  rigKind(): "mmd" | "vrm" | "glb" | "sprite2d" | null { return this.rig?.kind ?? null; }
  setIdleLoopPreset(preset: IdleLoopPreset): void {
    this.rt.idlePreset = preset;
    this.idleFlourishes.reset(this.rt.clock, preset);
    this.stir();
  }
  getIdleLoopPreset(): IdleLoopPreset { return this.rt.idlePreset; }

  triggerEventReaction(event: AvatarEventKind): AvatarEventReaction {
    const reaction = resolveEventReaction(event);
    if (this.reactionRevertTimer !== null) {
      window.clearTimeout(this.reactionRevertTimer);
      this.reactionRevertTimer = null;
    }
    this.setMood(reaction.mood);
    this.play(reaction.gesture);
    if (reaction.mood !== "neutral" && reaction.holdMoodMs > 0) {
      this.reactionRevertTimer = window.setTimeout(() => {
        this.reactionRevertTimer = null;
        if (!this.thinking && this.rt.talkLevel < 0.05) this.setMood("neutral");
      }, reaction.holdMoodMs);
    }
    return reaction;
  }

  playEmote(emote: EmoteItem): void {
    if (emote.mood) this.setMood(emote.mood);
    if (emote.gesture) this.play(emote.gesture);
    this.stir();
  }

  async playMotionBytes(
    bytes: Uint8Array,
    options: { name?: string; format?: "vrma" | "vmd"; loop?: boolean; fadeSec?: number } = {},
  ): Promise<{ ok: true; kind: "vrma" | "vmd"; name: string } | { ok: false; reason: string }> {
    return playMotionClipBytes({
      rig: this.rig,
      scene: this.scene,
      mmdRuntime: this.physics.mmdRuntime,
      vrmaBridge: this.vrmaBridge,
      bytes,
      options,
      stopCurrent: () => this.stopMotionClip(),
      setVrmaClipName: (name) => { this.rt.vrmaClipName = name; },
      setActiveVmd: (vmd) => { this.rt.activeVmd = vmd; },
      stir: () => this.stir(),
    });
  }

  setOnMotionClipEnded(listener: (() => void) | null): void { this.rt.onMotionClipEnded = listener; }

  stopMotionClip(): void {
    stopActiveMotionClipOnRig({
      rig: this.rig,
      vrmaClipName: this.rt.vrmaClipName,
      vrmaBridge: this.vrmaBridge,
      activeVmd: this.rt.activeVmd,
    });
    this.rt.vrmaClipName = null;
    this.rt.activeVmd = null;
    this.stir();
  }

  setParalinguisticPosture(hint: { leanForward: number; headTiltDeg: number; energyScale: number }): void {
    this.rt.paralinguisticTarget = {
      leanForward: Math.max(-1, Math.min(1, hint.leanForward)),
      headTiltDeg: Math.max(-12, Math.min(12, hint.headTiltDeg)),
      energyScale: Math.max(0.6, Math.min(1.6, hint.energyScale)),
    };
    this.stir();
  }

  applyShaderPreset(preset: { outlineWidth?: number; outlineColor?: string; specularScale?: number }): void {
    applyShaderPresetToSceneMaterials({
      scene: this.scene,
      rig: this.rig,
      mmdAnimeShader: this.mmdAnimeShader,
      rimLight: this.framing.rimLight,
      preset,
    });
    this.stir();
  }

  applyAnimationPreset(preset: { breathingAmplitude?: number; talkGestureScale?: number }): void {
    if (typeof preset.breathingAmplitude === "number") {
      this.rt.breathingScale = Math.max(0.2, Math.min(2, preset.breathingAmplitude));
    }
    if (typeof preset.talkGestureScale === "number") {
      this.rt.talkGestureScale = Math.max(0.2, Math.min(2, preset.talkGestureScale));
    }
    this.stir();
  }

  clearModel(): void {
    this.workPresence.endWorkPresence();
    this.disposeTransientProps();
    this.stopMotionClip();
    this.cortanaHologram.detachRigMaterials();
    this.mmdAnimeShader.detachRigMaterials();
    this.layers.unregister("canvas-2d-avatar");
    this.loadToken += 1;
    const rig = this.rig;
    this.rig = null;
    this.pictures = [];
    this.yield2d.setCanvasVisibilityForMode(this.gpuYieldedTo2D);
    if (!rig) return;
    if (rig.kind === "mmd" && rig.mmdModel) {
      this.physics.mmdRuntime?.destroyMmdModel(rig.mmdModel);
    }
    rig.dispose();
  }

  private mountVrmRig(vrmRig: LoadedVrmRig): void {
    this.rig = buildVrmRig(vrmRig);
    this.yield2d.setCanvasVisibilityForMode(this.gpuYieldedTo2D);
    this.frameMeshes(vrmRig.meshes);
    this.cortanaHologram.attachToMaterials(vrmRig.materials);
    if (this.lightingMode !== "default") {
      vrmRig.updateLighting(stageLightingToMtoonUniforms(this.currentLighting, this.framing.rimLight));
    }
    this.syncPhysicsPauseState();
    console.info(
      `VRM ${vrmRig.meta.specVersion} model loaded (${vrmRig.meta.name}): ${vrmRig.humanNodes.size} humanoid bones, ${vrmRig.expressionNames.size} expressions, ${vrmRig.doc.springs.length} spring chains.`,
    );
  }

  private mountGlbFallbackRig(glbRig: LoadedGlbFallbackRig): void {
    this.rig = buildGlbFallbackRig(glbRig);
    this.yield2d.setCanvasVisibilityForMode(this.gpuYieldedTo2D);
    this.frameMeshes(glbRig.meshes);
    this.cortanaHologram.attachToMaterials(glbRig.materials);
    this.syncPhysicsPauseState();
    console.info(
      `glTF/GLB fallback model loaded (${glbRig.doc.name}): ${glbRig.meshes.length} mesh(es), ${glbRig.humanNodes.size} inferred bone(s), ${glbRig.morphNames.size} morph(s).`,
    );
  }

  private build2DDriveState(fallbackMouthOpen = this.rt.mouthOpen): Avatar2DDriveState {
    return build2DDriveStateFromStage({
      thinking: this.thinking,
      mood: this.rt.mood,
      rig: this.rig,
      fallbackMouthOpen,
      currentBlink: this.faceState.currentBlink,
      eyeGaze: this.rt.eyeGaze,
      webcamParallax: this.webcamHologram.webcamParallax,
      attention: this.rt.attention,
      audioCueSmoothed: this.faceState.audioCueSmoothed,
      speechCueBoost: this.faceState.speechCueBoost,
      paralinguistic: this.rt.paralinguistic,
      touchSquishDeg: this.rt.touchSquishDeg,
      lastMusicFrame: this.rt.lastMusicFrame,
      talkLevel: this.rt.talkLevel,
    });
  }

  async load2DSpriteRig(
    manifest: LayeredSpriteRigManifest,
    options: {
      ctx?: Canvas2DContextLike | null;
      baseUrl?: string;
      loadAsset?: (assetPath: string) => Promise<unknown>;
    } = {},
  ): Promise<boolean> {
    this.clearModel();
    const token = this.loadToken;
    const spriteRig = await this.yield2d.createSprite2DRig({
      manifest,
      options,
      isSuperseded: () => token !== this.loadToken,
      buildDrive: (mouthOpen) => this.build2DDriveState(mouthOpen),
    });
    if (!spriteRig) return false;
    this.rig = spriteRig;
    this.yield2d.setCanvasVisibilityForMode(true);
    this.syncPhysicsPauseState();
    this.stir();
    return true;
  }

  async loadAvatarBytes(
    bytes: Uint8Array,
    filename: string,
    options: {
      sprite2dCtx?: Canvas2DContextLike | null;
      loadSprite2dAsset?: (assetPath: string) => Promise<unknown>;
    } = {},
  ): Promise<{ ok: true; format: AvatarAssetFormat } | { ok: false; reason: string }> {
    return loadAvatarBytesIntoStage(this.loadHost, bytes, filename, options);
  }

  attachAvatarDropTarget(
    target: HTMLElement = this.canvas,
    onResult?: (
      res:
        | { ok: true; format: AvatarAssetFormat; filename: string }
        | { ok: false; reason: string; filename: string },
    ) => void,
  ): () => void {
    return attachAvatarDropTargetOnElement(
      target,
      (bytes, filename) => this.loadAvatarBytes(bytes, filename),
      onResult,
    );
  }

  async loadModel(url: string): Promise<boolean> {
    return loadModelUrlIntoStage(this.loadHost, url);
  }

  debugSnapshot(): { info: Record<string, unknown>; image: string } {
    if (this.is2DOnlyMode()) {
      this.step2DFrame(1 / 30);
    } else {
      this.engine.beginFrame();
      this.scene.render();
      this.engine.endFrame();
      this.webglRenderCount += 1;
    }
    const targetCanvas =
      this.is2DOnlyMode() && this.canvas2d && typeof this.canvas2d.toDataURL === "function"
        ? this.canvas2d
        : this.canvas;
    const image = targetCanvas.toDataURL("image/png");
    return {
      image,
      info: buildStageDebugSnapshotInfo({
        targetCanvas,
        camera: this.camera,
        scene: this.scene,
        eyeGaze: this.rt.eyeGaze,
        gaze: this.rt.gaze,
        workPresence: this.workPresence.getWorkPresenceDebugInfo(),
        travel: this.workPresence.getTravelDebugInfo(),
        gazeTarget: this.rt.gazeTarget,
        desktopCursorDir: this.getDesktopCursorDirection(),
        avatarVisible: this.rt.visible,
        mood: this.rt.mood,
        thinking: this.thinking,
        listening: this.rt.listening,
        focusCompanyMode: this.rt.focusCompanyMode,
        musicReactive: this.getMusicReactiveState(),
        renderLoop: this.getRenderLoopStatus(),
        oculesics: this.getOculesicsFrame(),
        unifiedTargetGaze: this.getUnifiedTargetGaze(),
        neuralAdapters: this.getNeuralAdapterStatus(),
        lastPeripheralCue: this.getLastPeripheralCue(),
        bulletPhysicsInitialized: this.physics.bulletWasmInitialized,
        companionState: this.getCompanionStateEnums(),
        transientProps: this.getTransientPropsState(),
        embodiment: this.getEmbodimentState(),
        yield2D: this.getYield2DStatus(),
        hardwareScalingLevel: this.appliedHardwareScalingLevel,
        characterState: this.getCharacterStateFrame(),
        webcamPresence: this.getWebcamPresenceStatus(),
        webcamParallax: this.getWebcamParallaxOffset(),
        hologram: this.getHologramTelemetry(),
        hologramWebcamDriver: this.getHologramWebcamDriverStatus(),
        hologramShader: this.getHologramShaderState(),
        mmdAnimeShader: this.getMmdAnimeShaderState(),
        telemetryStore: this.telemetry,
      }),
    };
  }

  getFraming(): ModelFraming { return { ...this.framing }; }
  setFraming(next: Partial<ModelFraming>): ModelFraming {
    this.framing = clampModelFraming({ ...this.framing, ...next });
    this.applyFraming();
    return { ...this.framing };
  }
  autoFrame(): ModelFraming {
    this.framing = { ...DEFAULT_MODEL_FRAMING };
    this.applyFraming();
    return { ...this.framing };
  }

  private applyFraming(): void {
    if (this.webcamHologram.isHologramActive()) this.webcamHologram.applyOffAxisHologramCamera();
    else this.webcamHologram.applyCameraWithParallax();
    applyFramingToSceneMaterials({
      scene: this.scene,
      skyLight: this.skyLight,
      sunLight: this.sunLight,
      baseLighting: this.baseLighting,
      framing: this.framing,
      rig: this.rig,
      mmdAnimeShader: this.mmdAnimeShader,
      baseOutlineWidths: this.baseOutlineWidths,
    });
    this.stir();
  }

  private frameMeshes(parts: readonly StageMeshBoundSource[], margin = 0): void {
    this.rt.baseBounds = computeMeshBounds(parts, margin);
    this.cortanaHologram.syncBounds(this.rt.baseBounds);
    this.applyFraming();
  }

  private step2DFrame(dt: number): void { runStage2DFrame(this.frameHost, dt); }
  private animate(): void { runStageAnimateFrame(this.frameHost); }

  registerLayer(layer: StageLayer): void { this.layers.register(layer); this.stir(); }
  unregisterLayer(id: string): boolean { return this.layers.unregister(id); }

  dispose(): void {
    if (this.rt.disposed) return;
    this.rt.disposed = true;
    this.cancelScheduledTicks();
    this.detachViewportListeners();
    if (this.reactionRevertTimer !== null) {
      window.clearTimeout(this.reactionRevertTimer);
      this.reactionRevertTimer = null;
    }
    this.neural.dispose();
    this.layers.dispose();
    this.yield2d.dispose();
    this.mmdAnimeShader.dispose();
    this.cortanaHologram.dispose();
    this.detachGraphicsBackendListeners();
    this.disposeTransientProps();
    this.webcamHologram.dispose();
    this.avatarHiddenFallbackListeners.clear();
    this.roomGroup = disposeRoomSceneGroup(this.roomGroup);
    this.clearModel();
    this.physics.dispose();
    this.engine.dispose();
  }

  showCoachStep(step: CoachOverlayStepState | null): void {
    setCoachGuideState(step);
    if (step) {
      this.play("nod");
      this.stir();
    }
  }
}
