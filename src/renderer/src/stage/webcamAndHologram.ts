import type { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import { Matrix, Vector3 } from "@babylonjs/core/Maths/math.vector";
import {
  computeOffAxisCamera,
  HeadPoseEstimator,
  HologramGazeController,
  NEUTRAL_HEAD_POSE,
  type FrustumAsymmetry,
  type HeadPose,
  type HologramGazeOutput,
  type HologramTelemetry,
} from "../../../shared/hologramCamera.ts";
import type {
  ActiveWindowDirection,
  WebcamPauseReason,
  WebcamPresenceStatus,
} from "../../../shared/ipc.ts";
import {
  computeFramedCamera,
  computeWebcamParallaxOffset,
  type ModelFraming,
  type PresenceTracker,
  type PresenceUpdate,
} from "../../../shared/spatialStage.ts";
import type { HologramWebcamDriver, HologramWebcamDriverStatus } from "../hologramWebcam.ts";
import type { SharedAttentionGazeSignal } from "../oculesicsGaze.ts";
import type { FaceTrackingResult } from "../webcamFaceWorker.ts";
import { approach } from "./choreography.ts";
import type { StageBounds, StageWebcamParallax } from "./types.ts";

export function classifyWebcamError(error: unknown): {
  state: WebcamPresenceStatus["state"];
  detail: string;
} {
  const name =
    error && typeof error === "object" && "name" in error && typeof error.name === "string"
      ? error.name
      : "";
  const msg = error instanceof Error ? error.message : String(error ?? "");
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return {
      state: "unavailable",
      detail: "No camera detected. Connect a webcam and toggle again.",
    };
  }
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return {
      state: "denied",
      detail: "Camera access was denied. Check OS or app camera permissions.",
    };
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return {
      state: "error",
      detail: "Camera could not be opened (it may be in use by another app).",
    };
  }
  return {
    state: "error",
    detail: msg ? `Camera error: ${msg.slice(0, 140)}` : "Camera could not be started.",
  };
}

export interface StageWebcamHologramHost {
  readonly canvas: HTMLCanvasElement;
  readonly engine: AbstractEngine;
  readonly camera: FreeCamera;
  readonly presenceTracker: PresenceTracker;
  isDisposed: () => boolean;
  isOccluded: () => boolean;
  getSleep: () => number;
  getBaseBounds: () => StageBounds;
  getFraming: () => ModelFraming;
  isOculesicsEnabled: () => boolean;
  isHandsOff: () => boolean;
  setProceduralSharedAttentionGaze: (signal: SharedAttentionGazeSignal | null) => void;
  setAsleep: (asleep: boolean) => void;
  lookAt: (x: number, y: number) => void;
  getGazeTarget: () => { x: number; y: number };
  stir: () => void;
}

/**
 * Manages RAM-only opt-in webcam presence detection, `HologramWebcamDriver` integration,
 * camera parallax, and off-axis 3D Hologram Mode frustum projection.
 */
export class StageWebcamHologramController {
  private readonly host: StageWebcamHologramHost;
  private webcamStream: MediaStream | null = null;
  private webcamVideo: HTMLVideoElement | null = null;
  private webcamTimer: number | null = null;
  private webcamToken = 0;
  private webcamPending: Promise<boolean> | null = null;
  private webcamLumaBuffer: Uint8Array | null = null;
  private webcamTrackCleanups: (() => void)[] = [];
  private webcamParallaxTarget: StageWebcamParallax = { offsetX: 0, offsetY: 0, yawDeg: 0 };
  webcamParallax: StageWebcamParallax = { offsetX: 0, offsetY: 0, yawDeg: 0 };
  private hologramEnabled = false;
  private readonly headPoseEstimator = new HeadPoseEstimator();
  private readonly hologramGaze = new HologramGazeController();
  private hologramWebcamDriver: HologramWebcamDriver | null = null;
  private hologramWebcamDriverCleanup: (() => void) | null = null;
  private faceTrackerPose: HeadPose | null = null;
  private faceTrackerPresent = false;
  activeWindowDir: ActiveWindowDirection | null = null;
  private hologramHead: HeadPose = { ...NEUTRAL_HEAD_POSE };
  private hologramBlend = 0;
  private hologramNowMs = 0;
  private lastFrustumAsymmetry: FrustumAsymmetry = { horizontal: 0, vertical: 0, depthScale: 1 };
  lastHologramGaze: HologramGazeOutput = {
    gazeTarget: "idle",
    eyeX: 0,
    eyeY: 0,
    headYawBias: 0,
    headPitchBias: 0,
  };
  private offAxisMatrixFrozen = false;
  private webcamStatus: WebcamPresenceStatus = {
    enabled: false,
    state: "off",
    detail: "Off (RAM-only — zero frames written to disk or uploaded).",
    present: false,
    pauseReason: null,
  };
  private readonly webcamStatusListeners = new Set<(status: WebcamPresenceStatus) => void>();
  private webcamFaceDir: { x: number; y: number } | null = null;

  constructor(host: StageWebcamHologramHost) {
    this.host = host;
  }

  setOccluded(occluded: boolean): void {
    if (this.hologramWebcamDriver) {
      void this.hologramWebcamDriver.setGuardState({ hidden: occluded });
    }
  }

  setHologramModeEnabled(enabled: boolean): void {
    if (enabled === this.hologramEnabled) return;
    this.hologramEnabled = enabled;
    if (!enabled) {
      this.headPoseEstimator.reset();
      this.hologramGaze.reset();
      this.hologramHead = { ...NEUTRAL_HEAD_POSE };
      this.hologramBlend = 0;
      this.lastHologramGaze = {
        gazeTarget: "idle",
        eyeX: 0,
        eyeY: 0,
        headYawBias: 0,
        headPitchBias: 0,
      };
      this.restoreSymmetricProjection();
    }
    if (this.webcamStatus.state === "active") {
      this.emitWebcamStatus({
        ...this.webcamStatus,
        detail: this.activeWebcamDetail(this.webcamStatus.present),
      });
    }
    this.host.stir();
  }

  setActiveWindowDirection(dir: ActiveWindowDirection | null): void {
    if (!dir) {
      const hadDir = this.activeWindowDir !== null;
      this.activeWindowDir = null;
      if (this.host.isOculesicsEnabled() && !this.host.isHandsOff()) {
        this.host.setProceduralSharedAttentionGaze(null);
        if (hadDir) this.host.stir();
      }
      return;
    }
    const dx = Number.isFinite(dir.dx) ? Math.max(-1, Math.min(1, dir.dx)) : 0;
    const dy = Number.isFinite(dir.dy) ? Math.max(-1, Math.min(1, dir.dy)) : 0;
    const windowSeq = Number.isFinite(dir.windowSeq) ? Math.trunc(dir.windowSeq) : 0;
    this.activeWindowDir = { dx, dy, windowSeq };
    let updatedOculesics = false;
    if (this.host.isOculesicsEnabled() && !this.host.isHandsOff() && !this.hologramEnabled) {
      this.host.setProceduralSharedAttentionGaze({
        targetKind: "active_window",
        dx,
        dy,
        confidence: 0.8,
      });
      updatedOculesics = true;
    }
    if (this.hologramEnabled || updatedOculesics) this.host.stir();
  }

  isHologramActive(): boolean {
    const driverActive =
      this.hologramWebcamDriver !== null && this.hologramWebcamDriver.getStatus().running;
    return (
      this.hologramEnabled &&
      ((this.host.presenceTracker.enabled && this.webcamStatus.state === "active") ||
        driverActive) &&
      1 - this.host.getSleep() > 0.01
    );
  }

  attachHologramWebcamDriver(driver: HologramWebcamDriver | null): void {
    if (this.hologramWebcamDriverCleanup) {
      this.hologramWebcamDriverCleanup();
      this.hologramWebcamDriverCleanup = null;
    }
    this.hologramWebcamDriver = driver;
    this.faceTrackerPose = null;
    this.faceTrackerPresent = false;
    if (!driver) return;

    const unsubResult = driver.onResult((result) => {
      this.applyFaceTrackingResult(result);
    });
    const unsubStatus = driver.onStatusChange((status) => {
      if (!status.running) {
        this.faceTrackerPose = null;
        this.faceTrackerPresent = false;
        this.webcamParallaxTarget = { offsetX: 0, offsetY: 0, yawDeg: 0 };
        this.restoreSymmetricProjection();
        this.host.stir();
      }
    });
    this.hologramWebcamDriverCleanup = () => {
      unsubResult();
      unsubStatus();
    };
    if (this.host.isOccluded()) {
      void driver.setGuardState({ hidden: true });
    }
  }

  getHologramWebcamDriver(): HologramWebcamDriver | null {
    return this.hologramWebcamDriver;
  }

  getHologramWebcamDriverStatus(): HologramWebcamDriverStatus | null {
    return this.hologramWebcamDriver ? this.hologramWebcamDriver.getStatus() : null;
  }

  setWebcamResourcePressure(underPressure: boolean): void {
    if (this.hologramWebcamDriver) {
      void this.hologramWebcamDriver.setGuardState({ resourcePressure: underPressure });
    }
  }

  applyFaceTrackingResult(result: FaceTrackingResult): void {
    if (this.host.isDisposed()) return;
    if (Number.isFinite(result.timestampMs)) {
      this.hologramNowMs = Math.max(this.hologramNowMs, result.timestampMs);
    }
    if (result.presenceAction === "wake") this.host.setAsleep(false);
    else if (result.presenceAction === "sleep") this.host.setAsleep(true);

    this.faceTrackerPresent = result.present;
    this.faceTrackerPose = result.present ? { ...result.headPose } : { ...NEUTRAL_HEAD_POSE };

    if (this.hologramEnabled) {
      this.lastHologramGaze = this.hologramGaze.update({
        enabled: true,
        viewerPresent: result.present,
        head: this.faceTrackerPose,
        activeWindowDir: this.activeWindowDir,
        nowMs: this.hologramNowMs,
      });
    }
    if (result.present) {
      this.webcamParallaxTarget = computeWebcamParallaxOffset({
        x: result.headPose.headX,
        y: result.headPose.headY,
      });
      this.host.stir();
    } else if (
      this.webcamParallaxTarget.offsetX !== 0 ||
      this.webcamParallaxTarget.offsetY !== 0 ||
      this.webcamParallaxTarget.yawDeg !== 0
    ) {
      this.webcamParallaxTarget = { offsetX: 0, offsetY: 0, yawDeg: 0 };
      this.host.stir();
    }
  }

  private activeWebcamDetail(present: boolean): string {
    if (this.hologramEnabled) {
      return present
        ? "Active — Hologram Mode (off-axis 3D & eye contact in RAM only)."
        : "Active — Hologram Mode waiting for viewer in RAM only (zero frames saved).";
    }
    return present
      ? "Active — tracking presence & head parallax in RAM only."
      : "Active — waiting for motion in RAM only (zero frames saved).";
  }

  getHologramTelemetry(): HologramTelemetry {
    const active = this.isHologramActive();
    return {
      enabled: this.hologramEnabled,
      active,
      headX: Number(this.hologramHead.headX.toFixed(4)),
      headY: Number(this.hologramHead.headY.toFixed(4)),
      headZ: Number(this.hologramHead.headZ.toFixed(4)),
      gazeTarget: active ? this.lastHologramGaze.gazeTarget : "idle",
      activeWindowDir: this.activeWindowDir
        ? { dx: this.activeWindowDir.dx, dy: this.activeWindowDir.dy }
        : null,
      frustumAsymmetry: active
        ? { ...this.lastFrustumAsymmetry }
        : { horizontal: 0, vertical: 0, depthScale: 1 },
    };
  }

  feedPresenceFrame(
    luma: Uint8Array,
    width: number,
    height: number,
    nowMs = Date.now(),
  ): PresenceUpdate {
    const update = this.host.presenceTracker.processFrame(luma, width, height, nowMs);
    if (!update.enabled) return update;
    if (Number.isFinite(nowMs)) {
      this.hologramNowMs = Math.max(this.hologramNowMs, nowMs);
    }
    if (update.action === "wake") this.host.setAsleep(false);
    else if (update.action === "sleep") this.host.setAsleep(true);

    if (this.hologramEnabled) {
      const pose = this.headPoseEstimator.processFrame(luma, width, height, {
        present: update.present,
        motionScore: update.motionScore,
        gazeTarget: update.gazeTarget,
      });
      this.lastHologramGaze = this.hologramGaze.update({
        enabled: true,
        viewerPresent: update.present,
        head: pose,
        activeWindowDir: this.activeWindowDir,
        nowMs: this.hologramNowMs,
      });
      if (update.present) {
        this.webcamParallaxTarget = computeWebcamParallaxOffset({
          x: pose.headX,
          y: pose.headY,
        });
        this.host.stir();
      } else if (
        this.webcamParallaxTarget.offsetX !== 0 ||
        this.webcamParallaxTarget.offsetY !== 0 ||
        this.webcamParallaxTarget.yawDeg !== 0
      ) {
        this.webcamParallaxTarget = { offsetX: 0, offsetY: 0, yawDeg: 0 };
        this.host.stir();
      }
    } else if (update.present && update.gazeTarget) {
      this.webcamParallaxTarget = computeWebcamParallaxOffset(update.gazeTarget);
      this.host.lookAt(update.gazeTarget.x, update.gazeTarget.y);
      this.webcamFaceDir = { ...this.host.getGazeTarget() };
      this.host.stir();
    } else if (!update.present) {
      this.webcamFaceDir = null;
      if (
        this.webcamParallaxTarget.offsetX !== 0 ||
        this.webcamParallaxTarget.offsetY !== 0 ||
        this.webcamParallaxTarget.yawDeg !== 0
      ) {
        this.webcamParallaxTarget = { offsetX: 0, offsetY: 0, yawDeg: 0 };
        this.host.stir();
      }
    }
    if (this.webcamStatus.state === "active" && this.webcamStatus.present !== update.present) {
      this.emitWebcamStatus({
        enabled: true,
        state: "active",
        detail: this.activeWebcamDetail(update.present),
        present: update.present,
        pauseReason: null,
      });
    }
    return update;
  }

  getWebcamParallaxOffset(): StageWebcamParallax {
    return { ...this.webcamParallax };
  }

  getWebcamPresenceStatus(): WebcamPresenceStatus {
    return { ...this.webcamStatus };
  }

  onWebcamStatusChange(listener: (status: WebcamPresenceStatus) => void): () => void {
    this.webcamStatusListeners.add(listener);
    return () => {
      this.webcamStatusListeners.delete(listener);
    };
  }

  private emitWebcamStatus(next: WebcamPresenceStatus): void {
    const same =
      this.webcamStatus.enabled === next.enabled &&
      this.webcamStatus.state === next.state &&
      this.webcamStatus.detail === next.detail &&
      this.webcamStatus.present === next.present &&
      this.webcamStatus.pauseReason === next.pauseReason;
    this.webcamStatus = { ...next };
    if (same) return;
    for (const listener of this.webcamStatusListeners) {
      try {
        listener({ ...this.webcamStatus });
      } catch {
        // Isolate listener failures from render/capture loop.
      }
    }
  }

  stopWebcamPresence(): void {
    this.webcamToken += 1;
    this.webcamPending = null;
    if (this.webcamTimer !== null && typeof window !== "undefined") {
      window.clearInterval(this.webcamTimer);
    }
    this.webcamTimer = null;
    for (const cleanup of this.webcamTrackCleanups.splice(0)) {
      cleanup();
    }
    if (this.webcamVideo) {
      try {
        this.webcamVideo.pause();
        this.webcamVideo.srcObject = null;
      } catch {
        // Ignore teardown errors in headless or closed documents.
      }
      this.webcamVideo = null;
    }
    if (this.webcamStream) {
      for (const track of this.webcamStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Track may already be stopped.
        }
      }
      this.webcamStream = null;
    }
    if (this.webcamLumaBuffer) {
      this.webcamLumaBuffer.fill(0);
      this.webcamLumaBuffer = null;
    }
    this.headPoseEstimator.reset();
    this.hologramGaze.reset();
    this.hologramHead = { ...NEUTRAL_HEAD_POSE };
    this.hologramBlend = 0;
    this.lastHologramGaze = {
      gazeTarget: "idle",
      eyeX: 0,
      eyeY: 0,
      headYawBias: 0,
      headPitchBias: 0,
    };
    this.webcamParallaxTarget = { offsetX: 0, offsetY: 0, yawDeg: 0 };
    this.restoreSymmetricProjection();
    this.host.stir();
  }

  async setWebcamPresenceEnabled(
    enabled: boolean,
    options?: { pauseReason?: WebcamPauseReason; pauseDetail?: string },
  ): Promise<boolean> {
    if (this.host.isDisposed()) {
      this.host.presenceTracker.setEnabled(false);
      this.stopWebcamPresence();
      return false;
    }

    if (!enabled) {
      this.host.presenceTracker.setEnabled(false);
      this.stopWebcamPresence();
      const pauseReason = options?.pauseReason ?? null;
      if (this.hologramWebcamDriver) {
        if (pauseReason === "hands-off") {
          void this.hologramWebcamDriver.setGuardState({ handsOff: true });
        } else if (pauseReason === "game-mode") {
          void this.hologramWebcamDriver.setGuardState({ gameMode: true });
        } else if (pauseReason === "screen-locked") {
          void this.hologramWebcamDriver.setGuardState({ screenLocked: true });
        } else if (pauseReason === "hidden") {
          void this.hologramWebcamDriver.setGuardState({ hidden: true });
        } else {
          void this.hologramWebcamDriver.stop();
        }
      }
      if (pauseReason !== null) {
        this.emitWebcamStatus({
          enabled: true,
          state: "paused",
          detail: options?.pauseDetail ?? "Paused (camera released).",
          present: false,
          pauseReason,
        });
      } else {
        this.emitWebcamStatus({
          enabled: false,
          state: "off",
          detail: "Off (RAM-only — zero frames written to disk or uploaded).",
          present: false,
          pauseReason: null,
        });
      }
      return false;
    }

    // Idempotent when a live camera stream is already running.
    if (
      this.host.presenceTracker.enabled &&
      this.webcamStream &&
      this.webcamStream.getTracks().some((t) => t.readyState !== "ended")
    ) {
      return true;
    }
    if (this.webcamPending) {
      return this.webcamPending;
    }

    this.stopWebcamPresence();
    this.host.presenceTracker.setEnabled(true);
    const token = ++this.webcamToken;

    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      this.host.presenceTracker.setEnabled(false);
      this.emitWebcamStatus({
        enabled: true,
        state: "unavailable",
        detail: "Camera API is unavailable in this environment.",
        present: false,
        pauseReason: null,
      });
      return false;
    }

    this.emitWebcamStatus({
      enabled: true,
      state: "starting",
      detail: "Starting local webcam presence…",
      present: false,
      pauseReason: null,
    });

    const startPromise = (async (): Promise<boolean> => {
      try {
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 160 }, height: { ideal: 120 }, facingMode: "user" },
            audio: false,
          });
        } catch (firstError) {
          const errName =
            firstError && typeof firstError === "object" && "name" in firstError
              ? String(firstError.name)
              : "";
          if (errName === "OverconstrainedError" || errName === "ConstraintNotSatisfiedError") {
            stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
          } else {
            throw firstError;
          }
        }
        if (
          this.host.isDisposed() ||
          token !== this.webcamToken ||
          !this.host.presenceTracker.enabled
        ) {
          for (const t of stream.getTracks()) t.stop();
          return false;
        }
        this.webcamStream = stream;
        for (const track of stream.getTracks()) {
          const onEnded = (): void => {
            if (this.host.isDisposed() || token !== this.webcamToken) return;
            this.host.presenceTracker.setEnabled(false);
            this.stopWebcamPresence();
            this.emitWebcamStatus({
              enabled: true,
              state: "unavailable",
              detail: "Camera disconnected. Reconnect a webcam and toggle again.",
              present: false,
              pauseReason: null,
            });
          };
          track.addEventListener?.("ended", onEnded);
          this.webcamTrackCleanups.push(() => {
            track.removeEventListener?.("ended", onEnded);
          });
        }
        const video = document.createElement("video");
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        this.webcamVideo = video;
        void video.play?.().catch(() => undefined);
        const sampleCanvas = document.createElement("canvas");
        sampleCanvas.width = 32;
        sampleCanvas.height = 24;
        const ctx = sampleCanvas.getContext("2d", { willReadFrequently: true });
        const luma = new Uint8Array(32 * 24);
        this.webcamLumaBuffer = luma;
        this.webcamTimer = window.setInterval(() => {
          if (
            this.host.isDisposed() ||
            token !== this.webcamToken ||
            !ctx ||
            video.readyState < 2
          ) {
            return;
          }
          ctx.drawImage(video, 0, 0, 32, 24);
          const rgba = ctx.getImageData(0, 0, 32, 24).data;
          for (let i = 0; i < luma.length; i += 1) {
            const base = i * 4;
            luma[i] = Math.round(
              0.299 * (rgba[base] ?? 0) +
                0.587 * (rgba[base + 1] ?? 0) +
                0.114 * (rgba[base + 2] ?? 0),
            );
          }
          this.feedPresenceFrame(luma, 32, 24, Date.now());
        }, 125);
        this.emitWebcamStatus({
          enabled: true,
          state: "active",
          detail: this.activeWebcamDetail(this.host.presenceTracker.present),
          present: this.host.presenceTracker.present,
          pauseReason: null,
        });
        return true;
      } catch (error) {
        if (this.host.isDisposed() || token !== this.webcamToken) return false;
        this.host.presenceTracker.setEnabled(false);
        this.stopWebcamPresence();
        const classified = classifyWebcamError(error);
        this.emitWebcamStatus({
          enabled: true,
          state: classified.state,
          detail: classified.detail,
          present: false,
          pauseReason: null,
        });
        return false;
      } finally {
        if (token === this.webcamToken) {
          this.webcamPending = null;
        }
      }
    })();

    this.webcamPending = startPromise;
    return startPromise;
  }

  /** Where the webcam sees his face (x right, y up, -1..1), while hologram or presence tracks it. */
  trackedFaceDir(): { x: number; y: number } | null {
    if (this.isHologramActive() && this.lastHologramGaze.gazeTarget !== "idle") {
      return { x: this.hologramHead.headX, y: this.hologramHead.headY };
    }
    const tracking = this.host.presenceTracker.enabled && this.host.presenceTracker.present;
    return tracking ? this.webcamFaceDir : null;
  }

  private getViewportAspect(): number {
    const raw =
      typeof this.host.engine.getAspectRatio === "function"
        ? this.host.engine.getAspectRatio(this.host.camera)
        : 0;
    if (Number.isFinite(raw) && raw > 0.05) return raw;
    if (this.host.canvas.width > 0 && this.host.canvas.height > 0) {
      return this.host.canvas.width / this.host.canvas.height;
    }
    return 280 / 430;
  }

  restoreSymmetricProjection(): void {
    if (this.offAxisMatrixFrozen) {
      this.host.camera.unfreezeProjectionMatrix();
      this.offAxisMatrixFrozen = false;
    }
    this.lastFrustumAsymmetry = { horizontal: 0, vertical: 0, depthScale: 1 };
    this.applyCameraWithParallax();
    this.host.camera.getProjectionMatrix(true);
  }

  applyOffAxisHologramCamera(): void {
    const baseBounds = this.host.getBaseBounds();
    const framing = this.host.getFraming();
    const cam = computeFramedCamera(baseBounds, this.host.camera.fov, framing);
    const safeHeight = Math.max(1, Number.isFinite(baseBounds.height) ? baseBounds.height : 20);
    const offAxis = computeOffAxisCamera({
      basePosition: cam.position,
      baseTarget: cam.target,
      modelHeight: safeHeight,
      fovRad: this.host.camera.fov,
      aspect: this.getViewportAspect(),
      near: this.host.camera.minZ,
      far: cam.maxZ,
      head: this.hologramHead,
      halfZRange: Boolean(this.host.engine.isNDCHalfZRange),
      blend: this.hologramBlend,
    });
    this.host.camera.position = new Vector3(
      offAxis.eyePosition[0],
      offAxis.eyePosition[1],
      offAxis.eyePosition[2],
    );
    this.host.camera.setTarget(
      new Vector3(
        offAxis.targetPosition[0],
        offAxis.targetPosition[1],
        offAxis.targetPosition[2],
      ),
    );
    this.host.camera.maxZ = cam.maxZ;
    this.host.camera.freezeProjectionMatrix(Matrix.FromArray(offAxis.projectionMatrix));
    this.offAxisMatrixFrozen = true;
    this.lastFrustumAsymmetry = offAxis.frustumAsymmetry;
  }

  applyCameraWithParallax(): void {
    const baseBounds = this.host.getBaseBounds();
    const framing = this.host.getFraming();
    const cam = computeFramedCamera(baseBounds, this.host.camera.fov, framing);
    const safeHeight = Math.max(1, Number.isFinite(baseBounds.height) ? baseBounds.height : 20);
    const px = this.webcamParallax.offsetX * safeHeight * 1.4;
    const py = this.webcamParallax.offsetY * safeHeight * 1.4;
    if (Math.abs(px) < 1e-5 && Math.abs(py) < 1e-5) {
      this.host.camera.position = new Vector3(cam.position[0], cam.position[1], cam.position[2]);
      this.host.camera.setTarget(new Vector3(cam.target[0], cam.target[1], cam.target[2]));
    } else {
      this.host.camera.position = new Vector3(
        cam.position[0] + px,
        cam.position[1] + py,
        cam.position[2],
      );
      this.host.camera.setTarget(
        new Vector3(cam.target[0] + px * 0.35, cam.target[1] + py * 0.35, cam.target[2]),
      );
    }
    this.host.camera.maxZ = cam.maxZ;
  }

  stepWebcamParallax(dt: number): void {
    const awakeParallax = 1 - this.host.getSleep();
    const driverRunning =
      this.hologramWebcamDriver !== null && this.hologramWebcamDriver.getStatus().running;
    const active = (this.host.presenceTracker.enabled || driverRunning) && awakeParallax > 0.01;
    const hologramActive = this.isHologramActive();

    const targetX = active ? this.webcamParallaxTarget.offsetX * awakeParallax : 0;
    const targetY = active ? this.webcamParallaxTarget.offsetY * awakeParallax : 0;
    const targetYaw = active ? this.webcamParallaxTarget.yawDeg * awakeParallax : 0;
    const prevX = this.webcamParallax.offsetX;
    const prevY = this.webcamParallax.offsetY;
    const prevYaw = this.webcamParallax.yawDeg;
    this.webcamParallax.offsetX = approach(prevX, targetX, 6.5, dt);
    this.webcamParallax.offsetY = approach(prevY, targetY, 6.5, dt);
    this.webcamParallax.yawDeg = approach(prevYaw, targetYaw, 6.5, dt);
    if (Math.abs(this.webcamParallax.offsetX) < 1e-5 && targetX === 0) {
      this.webcamParallax.offsetX = 0;
    }
    if (Math.abs(this.webcamParallax.offsetY) < 1e-5 && targetY === 0) {
      this.webcamParallax.offsetY = 0;
    }
    if (Math.abs(this.webcamParallax.yawDeg) < 1e-4 && targetYaw === 0) {
      this.webcamParallax.yawDeg = 0;
    }

    if (hologramActive) {
      this.hologramNowMs += dt * 1000;
      const viewerPresent = driverRunning
        ? this.faceTrackerPresent
        : this.host.presenceTracker.present;
      const targetPose = viewerPresent
        ? driverRunning && this.faceTrackerPose
          ? this.faceTrackerPose
          : this.headPoseEstimator.pose
        : NEUTRAL_HEAD_POSE;
      const prevHX = this.hologramHead.headX;
      const prevHY = this.hologramHead.headY;
      const prevHZ = this.hologramHead.headZ;
      const prevBlend = this.hologramBlend;
      this.hologramHead.headX = approach(prevHX, targetPose.headX * awakeParallax, 8.5, dt);
      this.hologramHead.headY = approach(prevHY, targetPose.headY * awakeParallax, 8.5, dt);
      this.hologramHead.headZ = approach(prevHZ, targetPose.headZ * awakeParallax, 6.0, dt);
      this.hologramBlend = approach(prevBlend, awakeParallax, 6.5, dt);
      if (Math.abs(this.hologramHead.headX) < 1e-4 && targetPose.headX === 0) {
        this.hologramHead.headX = 0;
      }
      if (Math.abs(this.hologramHead.headY) < 1e-4 && targetPose.headY === 0) {
        this.hologramHead.headY = 0;
      }
      if (Math.abs(this.hologramHead.headZ) < 1e-4 && targetPose.headZ === 0) {
        this.hologramHead.headZ = 0;
      }
      const prevGaze = this.lastHologramGaze.gazeTarget;
      this.lastHologramGaze = this.hologramGaze.update({
        enabled: true,
        viewerPresent,
        head: this.hologramHead,
        activeWindowDir: this.activeWindowDir,
        nowMs: this.hologramNowMs,
      });
      this.applyOffAxisHologramCamera();
      const headMoved =
        Math.abs(this.hologramHead.headX - prevHX) > 1e-4 ||
        Math.abs(this.hologramHead.headY - prevHY) > 1e-4 ||
        Math.abs(this.hologramHead.headZ - prevHZ) > 1e-4 ||
        Math.abs(this.hologramBlend - prevBlend) > 1e-4 ||
        this.lastHologramGaze.gazeTarget !== prevGaze;
      if (headMoved) {
        this.host.stir();
      }
      return;
    }

    if (this.offAxisMatrixFrozen || this.hologramBlend > 0) {
      this.hologramBlend = 0;
      this.hologramHead = { ...NEUTRAL_HEAD_POSE };
      this.lastHologramGaze = {
        gazeTarget: "idle",
        eyeX: 0,
        eyeY: 0,
        headYawBias: 0,
        headPitchBias: 0,
      };
      this.restoreSymmetricProjection();
    }

    const moved =
      Math.abs(this.webcamParallax.offsetX - prevX) > 1e-5 ||
      Math.abs(this.webcamParallax.offsetY - prevY) > 1e-5 ||
      Math.abs(this.webcamParallax.yawDeg - prevYaw) > 1e-4;
    if (moved) {
      this.applyCameraWithParallax();
      this.host.stir();
    }
  }

  dispose(): void {
    this.hologramEnabled = false;
    this.activeWindowDir = null;
    if (this.hologramWebcamDriverCleanup) {
      this.hologramWebcamDriverCleanup();
      this.hologramWebcamDriverCleanup = null;
    }
    if (this.hologramWebcamDriver) {
      void this.hologramWebcamDriver.dispose();
      this.hologramWebcamDriver = null;
    }
    this.faceTrackerPose = null;
    this.faceTrackerPresent = false;
    this.host.presenceTracker.setEnabled(false);
    this.stopWebcamPresence();
    this.webcamStatusListeners.clear();
  }
}
