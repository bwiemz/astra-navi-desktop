/**
 * Phase v5.2 Track 1 — Web Audio HRTF `PannerNode` Spatial Localization Engine
 * (`src/renderer/src/spatialHrtfAudio.ts`).
 *
 * Architectural invariants:
 * - Uses Web Audio `PannerNode` with `panningModel = "HRTF"` and `distanceModel = "inverse"`
 *   for natural binaural desktop avatar placement and multi-room handoff localization.
 * - Smoothly interpolates azimuth, elevation, and distance (both via `AudioParam.setTargetAtTime`
 *   when attached to a live `AudioContext` and via deterministic exponential smoothing in
 *   `stepInterpolation(dtSec)`) to eliminate spatial zipper noise / clicks during avatar movement
 *   or room handoff.
 * - Gracefully degrades to `StereoPannerNode` (`stereo-panner-fallback`) or `headless-noop`
 *   in headless/test/non-WebAudio environments without throwing.
 * - Pure renderer TypeScript: zero `node:*` imports.
 */

export interface SpatialAudioSphericalCoords {
  /** Horizontal azimuth in degrees (`-180..+180`; `0` = straight ahead, `-` = left, `+` = right). */
  readonly azimuthDeg: number;
  /** Vertical elevation in degrees (`-65..+65`; `0` = ear level, `+` = above, `-` = below). */
  readonly elevationDeg: number;
  /** Distance from listener in meters (`0.35..12.0`; `1.0` = nominal desktop conversation distance). */
  readonly distanceMeters: number;
}

export interface SpatialCartesianCoords {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface RoomHandoffSpatialTarget {
  readonly roomId: string;
  /** Direction-of-arrival in degrees (`-180..+180`, e.g. from satellite DOA or room layout). */
  readonly doaDegrees?: number;
  /** Estimated listener-to-satellite distance in meters (defaults to `1.8 m`). */
  readonly distanceMeters?: number;
  /** Elevation angle in degrees (defaults to `0`). */
  readonly elevationDeg?: number;
}

export type SpatialAudioMode = "hrtf-panner" | "stereo-panner-fallback" | "headless-noop";

export interface SpatialHrtfAudioStatus {
  readonly mode: SpatialAudioMode;
  readonly panningModel: "HRTF" | "equalpower" | "none";
  readonly distanceModel: "inverse" | "none";
  readonly currentSpherical: SpatialAudioSphericalCoords;
  readonly targetSpherical: SpatialAudioSphericalCoords;
  readonly currentPosition: SpatialCartesianCoords;
  readonly targetPosition: SpatialCartesianCoords;
  readonly activeRoomId: string | null;
  readonly smoothingTauSec: number;
  readonly supported: boolean;
}

export interface SpatialHrtfEngineOptions {
  /** Exponential smoothing time constant in seconds (default `0.065 s`, click-free). */
  readonly smoothingTauSec?: number;
  readonly refDistance?: number;
  readonly maxDistance?: number;
  readonly rolloffFactor?: number;
  readonly initialCoords?: Partial<SpatialAudioSphericalCoords>;
}

const DEG_TO_RAD = Math.PI / 180;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function normalizeAzimuthDeg(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  if (a === -180) a = 180;
  return a;
}

/** Sanitizes and bounds spherical spatial coordinates safely. */
export function sanitizeSpatialCoords(
  input: Partial<SpatialAudioSphericalCoords>,
  fallback: SpatialAudioSphericalCoords = {
    azimuthDeg: 0,
    elevationDeg: 0,
    distanceMeters: 1.0,
  },
): SpatialAudioSphericalCoords {
  return {
    azimuthDeg: Number(
      normalizeAzimuthDeg(input.azimuthDeg ?? fallback.azimuthDeg).toFixed(3),
    ),
    elevationDeg: Number(
      clamp(input.elevationDeg ?? fallback.elevationDeg, -65, 65).toFixed(3),
    ),
    distanceMeters: Number(
      clamp(input.distanceMeters ?? fallback.distanceMeters, 0.35, 12.0).toFixed(3),
    ),
  };
}

/**
 * Converts spherical `(azimuthDeg, elevationDeg, distanceMeters)` into Web Audio right-handed
 * 3D Cartesian coordinates (`+X` right, `+Y` up, `-Z` directly in front of listener).
 */
export function sphericalToCartesian(
  coords: SpatialAudioSphericalCoords,
): SpatialCartesianCoords {
  const az = normalizeAzimuthDeg(coords.azimuthDeg) * DEG_TO_RAD;
  const el = clamp(coords.elevationDeg, -65, 65) * DEG_TO_RAD;
  const d = clamp(coords.distanceMeters, 0.35, 12.0);
  const cosEl = Math.cos(el);
  return {
    x: Number((d * cosEl * Math.sin(az)).toFixed(4)),
    y: Number((d * Math.sin(el)).toFixed(4)),
    z: Number((-d * cosEl * Math.cos(az)).toFixed(4)),
  };
}

/**
 * Maps normalized desktop avatar stage coordinates (`normX` in `[-1, 1]` left-to-right,
 * `normY` in `[-1, 1]` bottom-to-top) into natural near-field HRTF spherical placement.
 */
export function desktopNormToSpatialCoords(
  normX: number,
  normY: number,
  distanceMeters = 1.05,
): SpatialAudioSphericalCoords {
  const nx = clamp(normX, -1, 1);
  const ny = clamp(normY, -1, 1);
  return sanitizeSpatialCoords({
    azimuthDeg: nx * 52,
    elevationDeg: ny * 18,
    distanceMeters,
  });
}

export interface WebAudioParamLike {
  value: number;
  setTargetAtTime?(target: number, startTime: number, timeConstant: number): unknown;
}

export interface WebAudioNodeLike {
  connect?(destination: unknown): unknown;
  disconnect?(): void;
}

export interface WebAudioPannerNodeLike extends WebAudioNodeLike {
  panningModel: "equalpower" | "HRTF";
  distanceModel: "linear" | "inverse" | "exponential";
  refDistance: number;
  maxDistance: number;
  rolloffFactor: number;
  coneInnerAngle: number;
  coneOuterAngle: number;
  coneOuterGain: number;
  positionX?: WebAudioParamLike;
  positionY?: WebAudioParamLike;
  positionZ?: WebAudioParamLike;
  setPosition?(x: number, y: number, z: number): void;
}

export interface WebAudioStereoPannerNodeLike extends WebAudioNodeLike {
  pan?: WebAudioParamLike;
}

export interface WebAudioListenerLike {
  positionX?: WebAudioParamLike;
  positionY?: WebAudioParamLike;
  positionZ?: WebAudioParamLike;
  forwardX?: WebAudioParamLike;
  forwardY?: WebAudioParamLike;
  forwardZ?: WebAudioParamLike;
  upX?: WebAudioParamLike;
  upY?: WebAudioParamLike;
  upZ?: WebAudioParamLike;
  setPosition?(x: number, y: number, z: number): void;
  setOrientation?(
    fx: number,
    fy: number,
    fz: number,
    ux: number,
    uy: number,
    uz: number,
  ): void;
}

export interface WebAudioContextLike {
  readonly currentTime: number;
  readonly destination?: WebAudioNodeLike;
  readonly listener?: WebAudioListenerLike;
  createPanner?(): WebAudioPannerNodeLike;
  createStereoPanner?(): WebAudioStereoPannerNodeLike;
}

function setParamSmoothly(
  param: WebAudioParamLike | undefined,
  value: number,
  nowSec: number,
  tauSec: number,
): void {
  if (!param) return;
  if (typeof param.setTargetAtTime === "function") {
    param.setTargetAtTime(value, nowSec, Math.max(0.005, tauSec));
  } else {
    param.value = value;
  }
}

function shortestAngleDeltaDeg(fromDeg: number, toDeg: number): number {
  return normalizeAzimuthDeg(toDeg - fromDeg);
}

/**
 * Web Audio HRTF `PannerNode` spatialization controller for Astra's voice output.
 * Supports smooth desktop placement, multi-room handoff localization, and deterministic
 * headless fallback when Web Audio `PannerNode` is unavailable.
 */
export class SpatialHrtfAudioEngine {
  private readonly smoothingTauSec: number;
  private readonly refDistance: number;
  private readonly maxDistance: number;
  private readonly rolloffFactor: number;

  private context: WebAudioContextLike | null = null;
  private pannerNode: WebAudioPannerNodeLike | null = null;
  private stereoPannerNode: WebAudioStereoPannerNodeLike | null = null;
  private mode: SpatialAudioMode = "headless-noop";

  private currentSpherical: SpatialAudioSphericalCoords;
  private targetSpherical: SpatialAudioSphericalCoords;
  private activeRoomId: string | null = null;

  constructor(options: SpatialHrtfEngineOptions = {}) {
    this.smoothingTauSec = clamp(options.smoothingTauSec ?? 0.065, 0.01, 0.5);
    this.refDistance = clamp(options.refDistance ?? 1.0, 0.25, 4.0);
    this.maxDistance = clamp(options.maxDistance ?? 12.0, 2.0, 40.0);
    this.rolloffFactor = clamp(options.rolloffFactor ?? 1.0, 0.2, 4.0);
    const init = sanitizeSpatialCoords(options.initialCoords ?? {});
    this.currentSpherical = { ...init };
    this.targetSpherical = { ...init };
  }

  /**
   * Attaches to a Web Audio `AudioContext` and connects a `PannerNode` (`panningModel = "HRTF"`,
   * `distanceModel = "inverse"`) ahead of `destination`. Falls back cleanly to `StereoPannerNode`
   * or `headless-noop` when `createPanner` is unavailable.
   */
  attach(
    context: WebAudioContextLike | null | undefined,
    destination?: WebAudioNodeLike,
  ): WebAudioNodeLike | null {
    this.detachNodesOnly();
    this.context = context ?? null;
    if (!context) {
      this.mode = "headless-noop";
      return null;
    }

    const sink = destination ?? context.destination;

    if (typeof context.createPanner === "function") {
      try {
        const panner = context.createPanner();
        panner.panningModel = "HRTF";
        panner.distanceModel = "inverse";
        panner.refDistance = this.refDistance;
        panner.maxDistance = this.maxDistance;
        panner.rolloffFactor = this.rolloffFactor;
        panner.coneInnerAngle = 360;
        panner.coneOuterAngle = 360;
        panner.coneOuterGain = 1;

        this.configureListener(context);
        if (sink && typeof panner.connect === "function") {
          panner.connect(sink);
        }
        this.pannerNode = panner;
        this.mode = "hrtf-panner";
        this.applyToAudioGraph(true);
        return panner;
      } catch {
        this.pannerNode = null;
      }
    }

    if (typeof context.createStereoPanner === "function") {
      try {
        const stereo = context.createStereoPanner();
        if (sink && typeof stereo.connect === "function") {
          stereo.connect(sink);
        }
        this.stereoPannerNode = stereo;
        this.mode = "stereo-panner-fallback";
        this.applyToAudioGraph(true);
        return stereo;
      } catch {
        this.stereoPannerNode = null;
      }
    }

    this.mode = "headless-noop";
    return null;
  }

  /** Returns the spatial input node (`PannerNode` / `StereoPannerNode`) to connect upstream audio into. */
  getInputNode(): WebAudioNodeLike | null {
    return this.pannerNode ?? this.stereoPannerNode;
  }

  /** Smoothly targets explicit spherical `(azimuthDeg, elevationDeg, distanceMeters)` coordinates. */
  setTargetSpherical(
    coords: Partial<SpatialAudioSphericalCoords>,
    options: { immediate?: boolean } = {},
  ): SpatialHrtfAudioStatus {
    this.targetSpherical = sanitizeSpatialCoords(coords, this.targetSpherical);
    if (options.immediate === true) {
      this.currentSpherical = { ...this.targetSpherical };
    }
    this.applyToAudioGraph(options.immediate === true);
    return this.getStatus();
  }

  /** Targets desktop avatar placement from normalized screen coordinates `[-1, 1]`. */
  setDesktopAvatarPlacement(
    normX: number,
    normY: number,
    distanceMeters = 1.05,
    options: { immediate?: boolean } = {},
  ): SpatialHrtfAudioStatus {
    this.activeRoomId = null;
    const coords = desktopNormToSpatialCoords(normX, normY, distanceMeters);
    return this.setTargetSpherical(coords, options);
  }

  /** Targets multi-room satellite handoff localization using room ID + DOA / distance. */
  localizeForRoomHandoff(
    target: RoomHandoffSpatialTarget,
    options: { immediate?: boolean } = {},
  ): SpatialHrtfAudioStatus {
    this.activeRoomId = target.roomId.trim() || null;
    return this.setTargetSpherical(
      {
        azimuthDeg: target.doaDegrees ?? 0,
        elevationDeg: target.elevationDeg ?? 0,
        distanceMeters: target.distanceMeters ?? 1.8,
      },
      options,
    );
  }

  /**
   * Advances deterministic exponential interpolation by `dtSec` seconds (safe at 60 FPS and in
   * headless tests without `AudioContext` clock ticks).
   */
  stepInterpolation(rawDtSec: number): SpatialHrtfAudioStatus {
    const dt = clamp(rawDtSec, 0, 0.25);
    const alpha = 1 - Math.exp(-dt / Math.max(0.005, this.smoothingTauSec));
    const dAz = shortestAngleDeltaDeg(
      this.currentSpherical.azimuthDeg,
      this.targetSpherical.azimuthDeg,
    );
    this.currentSpherical = sanitizeSpatialCoords({
      azimuthDeg: this.currentSpherical.azimuthDeg + dAz * alpha,
      elevationDeg:
        this.currentSpherical.elevationDeg +
        (this.targetSpherical.elevationDeg - this.currentSpherical.elevationDeg) * alpha,
      distanceMeters:
        this.currentSpherical.distanceMeters +
        (this.targetSpherical.distanceMeters - this.currentSpherical.distanceMeters) * alpha,
    });
    this.applyToAudioGraph(false);
    return this.getStatus();
  }

  /** Returns live spatialization mode, active HRTF/distance parameters, and 3D coordinates. */
  getStatus(): SpatialHrtfAudioStatus {
    return {
      mode: this.mode,
      panningModel:
        this.mode === "hrtf-panner"
          ? "HRTF"
          : this.mode === "stereo-panner-fallback"
            ? "equalpower"
            : "none",
      distanceModel: this.mode === "hrtf-panner" ? "inverse" : "none",
      currentSpherical: { ...this.currentSpherical },
      targetSpherical: { ...this.targetSpherical },
      currentPosition: sphericalToCartesian(this.currentSpherical),
      targetPosition: sphericalToCartesian(this.targetSpherical),
      activeRoomId: this.activeRoomId,
      smoothingTauSec: this.smoothingTauSec,
      supported: this.mode !== "headless-noop",
    };
  }

  dispose(): void {
    this.detachNodesOnly();
    this.context = null;
    this.mode = "headless-noop";
    this.activeRoomId = null;
  }

  private detachNodesOnly(): void {
    try {
      this.pannerNode?.disconnect?.();
    } catch {
      // Ignore already-disconnected nodes.
    }
    try {
      this.stereoPannerNode?.disconnect?.();
    } catch {
      // Ignore already-disconnected nodes.
    }
    this.pannerNode = null;
    this.stereoPannerNode = null;
  }

  private configureListener(context: WebAudioContextLike): void {
    const listener = context.listener;
    if (!listener) return;
    const nowSec = typeof context.currentTime === "number" ? context.currentTime : 0;
    try {
      if (listener.positionX && listener.positionY && listener.positionZ) {
        setParamSmoothly(listener.positionX, 0, nowSec, 0.005);
        setParamSmoothly(listener.positionY, 0, nowSec, 0.005);
        setParamSmoothly(listener.positionZ, 0, nowSec, 0.005);
      } else if (typeof listener.setPosition === "function") {
        listener.setPosition(0, 0, 0);
      }
      if (
        listener.forwardX &&
        listener.forwardY &&
        listener.forwardZ &&
        listener.upX &&
        listener.upY &&
        listener.upZ
      ) {
        setParamSmoothly(listener.forwardX, 0, nowSec, 0.005);
        setParamSmoothly(listener.forwardY, 0, nowSec, 0.005);
        setParamSmoothly(listener.forwardZ, -1, nowSec, 0.005);
        setParamSmoothly(listener.upX, 0, nowSec, 0.005);
        setParamSmoothly(listener.upY, 1, nowSec, 0.005);
        setParamSmoothly(listener.upZ, 0, nowSec, 0.005);
      } else if (typeof listener.setOrientation === "function") {
        listener.setOrientation(0, 0, -1, 0, 1, 0);
      }
    } catch {
      // Best-effort listener setup for partial Web Audio implementations.
    }
  }

  private applyToAudioGraph(immediate: boolean): void {
    const pos = sphericalToCartesian(immediate ? this.targetSpherical : this.currentSpherical);
    const nowSec =
      this.context && typeof this.context.currentTime === "number" ? this.context.currentTime : 0;
    const tau = immediate ? 0.005 : this.smoothingTauSec;

    if (this.pannerNode) {
      const panner = this.pannerNode;
      try {
        if (panner.positionX && panner.positionY && panner.positionZ) {
          setParamSmoothly(panner.positionX, pos.x, nowSec, tau);
          setParamSmoothly(panner.positionY, pos.y, nowSec, tau);
          setParamSmoothly(panner.positionZ, pos.z, nowSec, tau);
        } else if (typeof panner.setPosition === "function") {
          panner.setPosition(pos.x, pos.y, pos.z);
        }
      } catch {
        // Ignore non-writable mock AudioParams.
      }
      return;
    }

    if (this.stereoPannerNode) {
      const az = (immediate ? this.targetSpherical : this.currentSpherical).azimuthDeg;
      const panVal = clamp(Math.sin(az * DEG_TO_RAD), -1, 1);
      try {
        setParamSmoothly(this.stereoPannerNode.pan, panVal, nowSec, tau);
      } catch {
        // Ignore non-writable mock AudioParams.
      }
    }
  }
}
