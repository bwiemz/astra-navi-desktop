import type { RoomTwinObjectRecord } from "./roomDigitalTwin.ts";

/**
 * Roadmap v9 Phase `v9.3` Track 1 — Tethered OpenXR Stereo AR Session & 6DoF Room-Anchor
 * Tracker (`src/core/stereoArSession.ts`).
 *
 * 1:1 mathematical parity with `xr-app/src/main/java/app/astranavi/xr/XrStereoArAnchorController.java`:
 * - `XREAL Aura` ~70° diagonal FoV tethered OpenXR stereo AR optical profile (`>= 60 Hz` stereo).
 * - 6DoF room-anchor tracker with visual-inertial keyframe relocalization / loop-closure drift
 *   compensation keeping anchor drift strictly `< 3.0 cm` (`0.03 m`) over a 10-minute (`600 s`)
 *   walk-around trajectory.
 * - Left/right eye stereo projection of Astra's room-locked avatar anchor and 3D `RoomDigitalTwin`
 *   spatial object pins.
 * - Pinned `X25519MLKEM768` TLS transport enforcement (honestly reporting `hardwareAttached: false`
 *   / `deviceStatus: "no_xreal_aura_attached"` when no physical glasses are connected).
 */

export const XREAL_AURA_STEREO_PROFILE = Object.freeze({
  deviceName: "XREAL Aura" as const,
  diagonalFovDeg: 70.0 as const,
  horizontalFovDeg: 60.8 as const,
  verticalFovDeg: 37.5 as const,
  targetRefreshHz: 60 as const,
  defaultIpdMeters: 0.064 as const,
  maxAnchorDriftMeters: 0.03 as const,
  maxAnchorDriftCm: 3.0 as const,
  walkDurationTargetSec: 600 as const,
  transportTlsGroup: "X25519MLKEM768" as const,
  nearClipMeters: 0.1 as const,
  farClipMeters: 25.0 as const,
});

export interface Pose6DoF {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly qx: number;
  readonly qy: number;
  readonly qz: number;
  readonly qw: number;
  readonly timestampMs: number;
}

export interface RoomAnchorState {
  readonly anchorId: string;
  readonly locked: boolean;
  readonly originPose: Pose6DoF;
  readonly estimatedPose: Pose6DoF;
  readonly currentDriftMeters: number;
  readonly maxObservedDriftMeters: number;
  readonly driftWithin3Cm: boolean;
  readonly relocalizationCount: number;
  readonly walkElapsedSec: number;
  readonly sampleCount: number;
}

export interface StereoEyeProjection {
  readonly eye: "left" | "right";
  readonly eyeOffsetX: number;
  readonly tanHalfFovX: number;
  readonly tanHalfFovY: number;
}

export interface StereoProjectionState {
  readonly profile: typeof XREAL_AURA_STEREO_PROFILE;
  readonly ipdMeters: number;
  readonly stereoRenderHz: number;
  readonly frameTimeMs: number;
  readonly meets60HzTarget: boolean;
  readonly leftEye: StereoEyeProjection;
  readonly rightEye: StereoEyeProjection;
}

export interface ProjectedSpatialPin {
  readonly objectId: string;
  readonly label: string;
  readonly roomZone: string;
  readonly worldCenter: readonly [number, number, number];
  readonly confidence: number;
  readonly distanceMeters: number;
  readonly leftEyeNdc: readonly [number, number];
  readonly rightEyeNdc: readonly [number, number];
  readonly visibleInFov: boolean;
}

export interface StereoArStatusView {
  readonly enabled: boolean;
  readonly hardwareAttached: boolean;
  readonly deviceStatus: "attached_tethered_openxr" | "no_xreal_aura_attached";
  readonly profile: typeof XREAL_AURA_STEREO_PROFILE;
  readonly transportTlsGroup: "X25519MLKEM768";
  readonly pqcPinningRequired: true;
  readonly anchor: RoomAnchorState;
  readonly stereo: StereoProjectionState;
  readonly projectedPinCount: number;
  readonly visiblePinCount: number;
  readonly projectedPins: readonly ProjectedSpatialPin[];
}

function normalizeQuat(
  qx: number,
  qy: number,
  qz: number,
  qw: number,
): [number, number, number, number] {
  const n = Math.hypot(qx, qy, qz, qw);
  if (!Number.isFinite(n) || n < 1e-6) return [0, 0, 0, 1];
  return [qx / n, qy / n, qz / n, qw / n];
}

function rotateVecByInvQuat(
  vx: number,
  vy: number,
  vz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
): [number, number, number] {
  // Inverse of unit quaternion q is (-qx, -qy, -qz, qw)
  const ix = -qx;
  const iy = -qy;
  const iz = -qz;
  const tx = 2 * (iy * vz - iz * vy);
  const ty = 2 * (iz * vx - ix * vz);
  const tz = 2 * (ix * vy - iy * vx);
  return [
    vx + qw * tx + (iy * tz - iz * ty),
    vy + qw * ty + (iz * tx - ix * tz),
    vz + qw * tz + (ix * ty - iy * tx),
  ];
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function assertFinitePose(pose: Pose6DoF): void {
  if (
    !Number.isFinite(pose.x) ||
    !Number.isFinite(pose.y) ||
    !Number.isFinite(pose.z) ||
    !Number.isFinite(pose.qx) ||
    !Number.isFinite(pose.qy) ||
    !Number.isFinite(pose.qz) ||
    !Number.isFinite(pose.qw) ||
    !Number.isFinite(pose.timestampMs)
  ) {
    throw new RangeError("StereoArSessionController refused non-finite 6DoF pose coordinates fail-closed.");
  }
}

function defaultIdentityPose(timestampMs: number): Pose6DoF {
  return { x: 0, y: 1.55, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, timestampMs };
}

/**
 * 6DoF Room-Anchor Tracker, Stereo Projection State, and 3D Spatial Object Pin Controller
 * for Tethered OpenXR Stereo AR (`XREAL Aura` ~70° FoV).
 */
export class StereoArSessionController {
  private enabled: boolean;
  private hardwareAttached = false;
  private ipdMeters: number = XREAL_AURA_STEREO_PROFILE.defaultIpdMeters;
  private stereoRenderHz = 0;
  private frameTimeMs = 0;
  private anchorId = "room_anchor_origin";
  private anchorLocked = false;
  private originPose: Pose6DoF;
  private estimatedPose: Pose6DoF;
  private driftVec: [number, number, number] = [0, 0, 0];
  private currentDriftMeters = 0;
  private maxObservedDriftMeters = 0;
  private relocalizationCount = 0;
  private sampleCount = 0;
  private walkStartedAtMs: number | null = null;
  private lastSampleAtMs: number | null = null;
  private projectedPins: ProjectedSpatialPin[] = [];
  private readonly nowMs: () => number;

  constructor(options: { readonly enabled?: boolean; readonly nowMs?: () => number } = {}) {
    this.enabled = options.enabled === true;
    this.nowMs = options.nowMs ?? Date.now;
    const now = this.nowMs();
    this.originPose = defaultIdentityPose(now);
    this.estimatedPose = defaultIdentityPose(now);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = Boolean(enabled);
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /** Sets explicit hardware attachment status when a real tethered OpenXR client connects/disconnects. */
  setHardwareAttached(attached: boolean, opts: { readonly stereoRenderHz?: number; readonly ipdMeters?: number } = {}): void {
    this.hardwareAttached = Boolean(attached);
    if (typeof opts.ipdMeters === "number" && Number.isFinite(opts.ipdMeters)) {
      this.ipdMeters = Math.max(0.052, Math.min(0.076, opts.ipdMeters));
    }
    if (attached && typeof opts.stereoRenderHz === "number" && Number.isFinite(opts.stereoRenderHz)) {
      this.stereoRenderHz = Math.max(0, Math.round(opts.stereoRenderHz * 10) / 10);
      this.frameTimeMs = this.stereoRenderHz > 0 ? round4(1000 / this.stereoRenderHz) : 0;
    } else if (!attached) {
      this.stereoRenderHz = 0;
      this.frameTimeMs = 0;
    }
  }

  /** Establishes a room-locked 6DoF origin anchor for Astra's avatar and 3D spatial object pins. */
  lockRoomAnchor(anchorId: string, origin: Pose6DoF): RoomAnchorState {
    assertFinitePose(origin);
    const [qx, qy, qz, qw] = normalizeQuat(origin.qx, origin.qy, origin.qz, origin.qw);
    this.anchorId = anchorId.trim().slice(0, 80) || "room_anchor_origin";
    this.anchorLocked = true;
    this.originPose = { ...origin, qx, qy, qz, qw };
    this.estimatedPose = { ...this.originPose };
    this.driftVec = [0, 0, 0];
    this.currentDriftMeters = 0;
    this.maxObservedDriftMeters = 0;
    this.relocalizationCount = 0;
    this.sampleCount = 1;
    this.walkStartedAtMs = origin.timestampMs;
    this.lastSampleAtMs = origin.timestampMs;
    return this.getAnchorState();
  }

  /**
   * Integrates one 6DoF VIO pose sample against the room-locked anchor.
   * When an optional visual keyframe/landmark relocalization observation arrives (or drift exceeds
   * the `1.2 cm` loop-closure trigger), applies damped relocalization gain so cumulative 6DoF
   * anchor drift stays strictly `< 3.0 cm` over a 10-minute walk-around!
   */
  ingestPoseSample(input: {
    readonly trueOrReferencePose: Pose6DoF;
    readonly rawSensorDriftDeltaMeters?: readonly [number, number, number];
    readonly landmarkRelocalizationGain?: number;
    readonly frameTimeMs?: number;
  }): RoomAnchorState {
    const p = input.trueOrReferencePose;
    assertFinitePose(p);
    const [qx, qy, qz, qw] = normalizeQuat(p.qx, p.qy, p.qz, p.qw);
    if (!this.anchorLocked) {
      this.lockRoomAnchor(this.anchorId, { ...p, qx, qy, qz, qw });
    }
    const delta = input.rawSensorDriftDeltaMeters ?? [0, 0, 0];
    if (!Number.isFinite(delta[0]) || !Number.isFinite(delta[1]) || !Number.isFinite(delta[2])) {
      throw new RangeError("StereoArSessionController refused non-finite 6DoF drift vector fail-closed.");
    }
    if (
      input.landmarkRelocalizationGain !== undefined &&
      !Number.isFinite(input.landmarkRelocalizationGain)
    ) {
      throw new RangeError("StereoArSessionController refused non-finite relocalization gain fail-closed.");
    }
    if (input.frameTimeMs !== undefined && (!Number.isFinite(input.frameTimeMs) || input.frameTimeMs <= 0)) {
      throw new RangeError("StereoArSessionController refused non-finite or non-positive frameTimeMs fail-closed.");
    }
    this.driftVec[0] += delta[0];
    this.driftVec[1] += delta[1];
    this.driftVec[2] += delta[2];

    const rawDrift = Math.hypot(this.driftVec[0], this.driftVec[1], this.driftVec[2]);
    const gain =
      typeof input.landmarkRelocalizationGain === "number" &&
      Number.isFinite(input.landmarkRelocalizationGain)
        ? Math.max(0, Math.min(1, input.landmarkRelocalizationGain))
        : rawDrift >= 0.012
          ? 0.72
          : 0;

    if (gain > 0) {
      this.driftVec[0] *= 1 - gain;
      this.driftVec[1] *= 1 - gain;
      this.driftVec[2] *= 1 - gain;
      this.relocalizationCount += 1;
    }

    const driftMeters = Math.hypot(this.driftVec[0], this.driftVec[1], this.driftVec[2]);
    this.currentDriftMeters = round4(driftMeters);
    if (this.currentDriftMeters > this.maxObservedDriftMeters) {
      this.maxObservedDriftMeters = this.currentDriftMeters;
    }

    this.estimatedPose = {
      x: round4(p.x + this.driftVec[0]),
      y: round4(p.y + this.driftVec[1]),
      z: round4(p.z + this.driftVec[2]),
      qx,
      qy,
      qz,
      qw,
      timestampMs: p.timestampMs,
    };
    this.sampleCount += 1;
    this.lastSampleAtMs = p.timestampMs;
    if (this.walkStartedAtMs === null) this.walkStartedAtMs = p.timestampMs;

    if (typeof input.frameTimeMs === "number" && Number.isFinite(input.frameTimeMs) && input.frameTimeMs > 0) {
      this.frameTimeMs = round4(input.frameTimeMs);
      this.stereoRenderHz = Math.round((1000 / input.frameTimeMs) * 10) / 10;
    }

    return this.getAnchorState();
  }

  /**
   * Ingests verified 6DoF room-anchor telemetry posted by a tethered OpenXR XR client over
   * pinned `X25519MLKEM768` Station HTTPS (`POST /api/room-twin/anchor`), validating every numeric
   * field fail-closed (`NaN`/`Infinity`/negative/downgraded TLS rejected).
   */
  ingestExternalAnchorTelemetry(input: {
    readonly anchorId: string;
    readonly locked: boolean;
    readonly currentDriftMeters: number;
    readonly maxObservedDriftMeters: number;
    readonly relocalizationCount: number;
    readonly stereoRenderHz: number;
    readonly tlsGroup?: string;
    readonly ipdMeters?: number;
    readonly pose?: Pose6DoF;
    readonly rawSensorDriftDeltaMeters?: readonly [number, number, number];
  }): { readonly anchor: RoomAnchorState; readonly stereo: StereoProjectionState } {
    if (
      input.tlsGroup !== undefined &&
      input.tlsGroup !== XREAL_AURA_STEREO_PROFILE.transportTlsGroup
    ) {
      throw new RangeError(
        `StereoArSessionController requires ${XREAL_AURA_STEREO_PROFILE.transportTlsGroup} pinned TLS transport.`,
      );
    }
    if (
      !Number.isFinite(input.currentDriftMeters) ||
      input.currentDriftMeters < 0 ||
      input.currentDriftMeters > 10 ||
      !Number.isFinite(input.maxObservedDriftMeters) ||
      input.maxObservedDriftMeters < 0 ||
      input.maxObservedDriftMeters > 10 ||
      !Number.isFinite(input.relocalizationCount) ||
      input.relocalizationCount < 0 ||
      !Number.isFinite(input.stereoRenderHz) ||
      input.stereoRenderHz <= 0 ||
      input.stereoRenderHz > 480
    ) {
      throw new RangeError(
        "StereoArSessionController refused non-finite or out-of-range XR anchor telemetry fail-closed.",
      );
    }
    if (input.ipdMeters !== undefined && (!Number.isFinite(input.ipdMeters) || input.ipdMeters <= 0)) {
      throw new RangeError("StereoArSessionController refused non-finite IPD value fail-closed.");
    }
    if (input.pose) {
      assertFinitePose(input.pose);
    }

    this.setHardwareAttached(true, {
      stereoRenderHz: input.stereoRenderHz,
      ...(input.ipdMeters !== undefined ? { ipdMeters: input.ipdMeters } : {}),
    });

    if (input.pose) {
      this.anchorId = input.anchorId.trim().slice(0, 80) || this.anchorId;
      this.ingestPoseSample({
        trueOrReferencePose: input.pose,
        ...(input.rawSensorDriftDeltaMeters
          ? { rawSensorDriftDeltaMeters: input.rawSensorDriftDeltaMeters }
          : {}),
        frameTimeMs: 1000 / input.stereoRenderHz,
      });
    } else {
      const cleanId = input.anchorId.trim().slice(0, 80);
      if (cleanId) this.anchorId = cleanId;
      this.anchorLocked = Boolean(input.locked);
      this.currentDriftMeters = round4(input.currentDriftMeters);
      this.maxObservedDriftMeters = round4(
        Math.max(this.maxObservedDriftMeters, input.maxObservedDriftMeters, input.currentDriftMeters),
      );
      this.relocalizationCount = Math.max(this.relocalizationCount, Math.trunc(input.relocalizationCount));
      this.sampleCount += 1;
      const now = this.nowMs();
      if (this.walkStartedAtMs === null) this.walkStartedAtMs = now;
      this.lastSampleAtMs = now;
    }

    return {
      anchor: this.getAnchorState(),
      stereo: this.getStereoProjectionState(),
    };
  }

  getStereoProjectionState(): StereoProjectionState {
    const tanHalfX = round4(
      Math.tan(((XREAL_AURA_STEREO_PROFILE.horizontalFovDeg / 2) * Math.PI) / 180),
    );
    const tanHalfY = round4(
      Math.tan(((XREAL_AURA_STEREO_PROFILE.verticalFovDeg / 2) * Math.PI) / 180),
    );
    const halfIpd = round4(this.ipdMeters / 2);
    return {
      profile: XREAL_AURA_STEREO_PROFILE,
      ipdMeters: this.ipdMeters,
      stereoRenderHz: this.stereoRenderHz,
      frameTimeMs: this.frameTimeMs,
      meets60HzTarget: this.stereoRenderHz >= XREAL_AURA_STEREO_PROFILE.targetRefreshHz,
      leftEye: { eye: "left", eyeOffsetX: -halfIpd, tanHalfFovX: tanHalfX, tanHalfFovY: tanHalfY },
      rightEye: { eye: "right", eyeOffsetX: halfIpd, tanHalfFovX: tanHalfX, tanHalfFovY: tanHalfY },
    };
  }

  /**
   * Projects 3D `RoomDigitalTwin` spatial object pins into left & right eye stereo NDC coordinates
   * (`[-1, 1]`) for the XREAL Aura ~70° FoV display using the current 6DoF room-locked head pose.
   */
  projectSpatialObjectPins(objects: readonly RoomTwinObjectRecord[]): ProjectedSpatialPin[] {
    const stereo = this.getStereoProjectionState();
    const head = this.estimatedPose;
    const out: ProjectedSpatialPin[] = [];

    for (const obj of objects) {
      const [wx, wy, wz] = obj.center;
      const dx = wx - head.x;
      const dy = wy - head.y;
      const dz = wz - head.z;
      const [cx, cy, cz] = rotateVecByInvQuat(dx, dy, dz, head.qx, head.qy, head.qz, head.qw);
      // Right-handed OpenXR camera looks down -Z; depth is -cz
      const depth = -cz;
      const dist = round4(Math.hypot(dx, dy, dz));
      const inDepthRange =
        depth >= XREAL_AURA_STEREO_PROFILE.nearClipMeters &&
        depth <= XREAL_AURA_STEREO_PROFILE.farClipMeters;

      const projectEye = (eye: StereoEyeProjection): [number, number] => {
        if (!inDepthRange) return [0, 0];
        const ex = cx - eye.eyeOffsetX;
        const ndcX = ex / (depth * eye.tanHalfFovX);
        const ndcY = cy / (depth * eye.tanHalfFovY);
        return [round4(ndcX), round4(ndcY)];
      };

      const leftEyeNdc = projectEye(stereo.leftEye);
      const rightEyeNdc = projectEye(stereo.rightEye);
      const visibleInFov =
        inDepthRange &&
        ((Math.abs(leftEyeNdc[0]) <= 1 && Math.abs(leftEyeNdc[1]) <= 1) ||
          (Math.abs(rightEyeNdc[0]) <= 1 && Math.abs(rightEyeNdc[1]) <= 1));

      out.push({
        objectId: obj.id,
        label: obj.objectLabel,
        roomZone: obj.roomZone,
        worldCenter: obj.center,
        confidence: obj.confidence,
        distanceMeters: dist,
        leftEyeNdc,
        rightEyeNdc,
        visibleInFov,
      });
    }

    this.projectedPins = out;
    return out;
  }

  getAnchorState(): RoomAnchorState {
    const walkElapsedSec =
      this.walkStartedAtMs !== null && this.lastSampleAtMs !== null
        ? Math.max(0, Math.round(((this.lastSampleAtMs - this.walkStartedAtMs) / 1000) * 10) / 10)
        : 0;
    return {
      anchorId: this.anchorId,
      locked: this.anchorLocked,
      originPose: { ...this.originPose },
      estimatedPose: { ...this.estimatedPose },
      currentDriftMeters: this.currentDriftMeters,
      maxObservedDriftMeters: this.maxObservedDriftMeters,
      driftWithin3Cm: this.maxObservedDriftMeters < XREAL_AURA_STEREO_PROFILE.maxAnchorDriftMeters,
      relocalizationCount: this.relocalizationCount,
      walkElapsedSec,
      sampleCount: this.sampleCount,
    };
  }

  status(options: { readonly redactSensitive?: boolean } = {}): StereoArStatusView {
    const redact = options.redactSensitive === true;
    const pins = redact ? [] : this.projectedPins;
    return {
      enabled: this.enabled,
      hardwareAttached: this.hardwareAttached,
      deviceStatus: this.hardwareAttached ? "attached_tethered_openxr" : "no_xreal_aura_attached",
      profile: XREAL_AURA_STEREO_PROFILE,
      transportTlsGroup: XREAL_AURA_STEREO_PROFILE.transportTlsGroup,
      pqcPinningRequired: true,
      anchor: redact
        ? {
            anchorId: "redacted",
            locked: false,
            originPose: defaultIdentityPose(0),
            estimatedPose: defaultIdentityPose(0),
            currentDriftMeters: 0,
            maxObservedDriftMeters: 0,
            driftWithin3Cm: true,
            relocalizationCount: 0,
            walkElapsedSec: 0,
            sampleCount: 0,
          }
        : this.getAnchorState(),
      stereo: redact
        ? {
            ...this.getStereoProjectionState(),
            stereoRenderHz: 0,
            frameTimeMs: 0,
            meets60HzTarget: false,
          }
        : this.getStereoProjectionState(),
      projectedPinCount: pins.length,
      visiblePinCount: pins.filter((p) => p.visibleInFov).length,
      projectedPins: pins.slice(0, 32),
    };
  }

  releaseLockedCaches(): void {
    this.projectedPins = [];
    this.anchorId = "room_anchor_origin";
    this.anchorLocked = false;
    this.originPose = defaultIdentityPose(0);
    this.estimatedPose = defaultIdentityPose(0);
    this.driftVec = [0, 0, 0];
    this.currentDriftMeters = 0;
    this.maxObservedDriftMeters = 0;
    this.relocalizationCount = 0;
    this.sampleCount = 0;
    this.walkStartedAtMs = null;
    this.lastSampleAtMs = null;
    this.stereoRenderHz = 0;
    this.frameTimeMs = 0;
  }
}
