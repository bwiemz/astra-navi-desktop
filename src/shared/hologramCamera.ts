/**
 * Hologram Mode — RAM-Only Head-Pose Estimation, True Kooima Off-Axis Projection Camera,
 * Active-Window Relative Direction Geometry, and Natural Eye-Contact / Glance State Machine.
 *
 * Pure TypeScript shared safely across Electron main, Chromium renderer (`stage.ts`),
 * and unit tests with zero `node:*`, DOM, or Babylon runtime imports.
 */

export interface HeadPose {
  /** Normalized viewer head X in `[-1, 1]` (+1 = viewer leans right, -1 = viewer leans left). */
  headX: number;
  /** Normalized viewer head Y in `[-1, 1]` (+1 = viewer moves up, -1 = viewer moves down). */
  headY: number;
  /** Normalized viewer head Z in `[-1, 1]` (+1 = viewer leans closer, -1 = viewer leans farther). */
  headZ: number;
}

export const NEUTRAL_HEAD_POSE: Readonly<HeadPose> = {
  headX: 0,
  headY: 0,
  headZ: 0,
};

export interface OffAxisFrustumBounds {
  left: number;
  right: number;
  bottom: number;
  top: number;
  near: number;
  far: number;
}

export interface FrustumAsymmetry {
  /** Horizontal shear `-(right + left) / (right - left)` (0 when centered; >0 when viewer leans right). */
  horizontal: number;
  /** Vertical shear `-(top + bottom) / (top - bottom)` (0 when centered; >0 when viewer moves up). */
  vertical: number;
  /** Effective depth magnification ratio `baseEyeToScreen / eyeToScreen` (1 neutral; >1 closer; <1 farther). */
  depthScale: number;
}

export interface OffAxisCameraInput {
  /** Centered baseline camera eye position `[cx, cy, -baseDistance]` from `computeFramedCamera`. */
  basePosition: readonly [number, number, number];
  /** Centered baseline camera target `[cx, cy, 0]` from `computeFramedCamera`. */
  baseTarget: readonly [number, number, number];
  /** Character bounding height in world units (scales virtual glass depth and comfortable parallax range). */
  modelHeight: number;
  /** Symmetric baseline vertical FOV in radians. */
  fovRad: number;
  /** Viewport aspect ratio (`width / height`). */
  aspect: number;
  /** Camera near clip plane (`minZ > 0`). */
  near: number;
  /** Camera far clip plane (`maxZ > near`). */
  far: number;
  /** Normalized viewer head position in `[-1, 1]^3`. */
  head: HeadPose;
  /** True when rendering with DirectX/WebGPU `[0, 1]` NDC Z range instead of WebGL `[-1, 1]`. */
  halfZRange?: boolean;
  /** Smooth activation blend in `[0, 1]` (0 = exact baseline symmetric camera, 1 = full off-axis). */
  blend?: number;
}

export type Mat4Array = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export interface OffAxisCameraResult {
  eyePosition: [number, number, number];
  targetPosition: [number, number, number];
  screenPlaneZ: number;
  frustum: OffAxisFrustumBounds;
  /** Row-vector left-handed projection matrix matching Babylon.js `Matrix.FromArray` / `PerspectiveFovLHToRef`. */
  projectionMatrix: Mat4Array;
  frustumAsymmetry: FrustumAsymmetry;
}

export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RelativeDirection2D {
  /** Normalized horizontal direction in `[-1, 1]` (-1 = left of stage, +1 = right of stage). */
  dx: number;
  /** Normalized vertical direction in `[-1, 1]` (+1 = above stage, -1 = below stage). */
  dy: number;
}

export type HologramGazeTargetKind = "viewer" | "active_window" | "idle";

export interface HologramGazeOutput {
  gazeTarget: HologramGazeTargetKind;
  /** Desired eye look-at in `[-1, 1]` (+X = screen right, +Y = screen up). */
  eyeX: number;
  eyeY: number;
  /** Desired subtle head yaw/pitch look-at in `[-1, 1]`. */
  headYawBias: number;
  headPitchBias: number;
}

export interface HologramTelemetry {
  enabled: boolean;
  active: boolean;
  headX: number;
  headY: number;
  headZ: number;
  gazeTarget: HologramGazeTargetKind;
  activeWindowDir: RelativeDirection2D | null;
  frustumAsymmetry: FrustumAsymmetry;
}

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** Clamps any head pose sample cleanly into finite `[-1, 1]^3`. */
export function clampHeadPose(raw: Partial<HeadPose> | null | undefined): HeadPose {
  return {
    headX: clampFinite(raw?.headX, -1, 1, 0),
    headY: clampFinite(raw?.headY, -1, 1, 0),
    headZ: clampFinite(raw?.headZ, -1, 1, 0),
  };
}

/**
 * Builds a left-handed row-vector asymmetric perspective projection matrix matching
 * Babylon.js's exact `Matrix.PerspectiveFovLHToRef` convention (`v' = [x, y, z, 1] * M`,
 * camera looking down `+Z`, NDC `x,y in [-1, 1]`, `z in [-1, 1]` or `[0, 1]` for `halfZRange`).
 */
export function buildOffAxisProjectionMatrixLH(
  frustum: OffAxisFrustumBounds,
  halfZRange = false,
): Mat4Array {
  const near = clampFinite(frustum.near, 0.01, 10_000, 1);
  const far = Math.max(near + 0.1, clampFinite(frustum.far, near + 0.1, 100_000, 500));
  let left = clampFinite(frustum.left, -1000, 1000, -0.5);
  let right = clampFinite(frustum.right, -1000, 1000, 0.5);
  let bottom = clampFinite(frustum.bottom, -1000, 1000, -0.5);
  let top = clampFinite(frustum.top, -1000, 1000, 0.5);

  if (right - left < 1e-5) {
    const mid = (left + right) * 0.5;
    left = mid - 0.5;
    right = mid + 0.5;
  }
  if (top - bottom < 1e-5) {
    const mid = (bottom + top) * 0.5;
    bottom = mid - 0.5;
    top = mid + 0.5;
  }

  const invW = 1 / (right - left);
  const invH = 1 / (top - bottom);
  const invD = 1 / (far - near);

  const m00 = 2 * near * invW;
  const m11 = 2 * near * invH;
  const m20 = -(right + left) * invW;
  const m21 = -(top + bottom) * invH;
  const m22 = halfZRange ? far * invD : (far + near) * invD;
  const m32 = halfZRange ? -far * near * invD : -2 * far * near * invD;

  return [
    m00, 0, 0, 0,
    0, m11, 0, 0,
    m20, m21, m22, 1,
    0, 0, m32, 0,
  ];
}

/**
 * Computes a physically grounded Kooima off-axis frustum and parallel-plane eye position
 * from normalized head coordinates `(headX, headY, headZ)`.
 *
 * - The virtual glass plane sits slightly in front of the avatar (`screenPlaneZ < targetZ`),
 *   so points on the glass stay pinned while Astra and any background behind the glass exhibit
 *   true volumetric parallax and perspective reveal as the viewer moves their head.
 * - At `(0, 0, 0)` (or `blend = 0`), the output reduces identically to Babylon's normal
 *   symmetric `PerspectiveFovLH` camera so toggling Hologram Mode causes zero visual jump.
 */
export function computeOffAxisCamera(input: OffAxisCameraInput): OffAxisCameraResult {
  const baseX = clampFinite(input.basePosition[0], -10_000, 10_000, 0);
  const baseY = clampFinite(input.basePosition[1], -10_000, 10_000, 10);
  const baseZ = clampFinite(input.basePosition[2], -10_000, 10_000, -45);
  const targetX = clampFinite(input.baseTarget[0], -10_000, 10_000, baseX);
  const targetY = clampFinite(input.baseTarget[1], -10_000, 10_000, baseY);
  const targetZ = clampFinite(input.baseTarget[2], -10_000, 10_000, 0);

  const safeHeight = clampFinite(input.modelHeight, 0.01, 1000, 20);
  const safeFov = clampFinite(input.fovRad, 0.05, Math.PI * 0.85, (20 * Math.PI) / 180);
  const safeAspect = clampFinite(input.aspect, 0.1, 10, 280 / 430);
  const near = clampFinite(input.near, 0.05, 1000, 1);
  const far = Math.max(near + 10, clampFinite(input.far, near + 10, 50_000, 500));
  const blend = clampFinite(input.blend ?? 1, 0, 1, 1);
  const head = clampHeadPose(input.head);

  // Baseline distance from viewer eye to avatar plane along +Z.
  const baseDistance = Math.max(near * 4, Math.abs(targetZ - baseZ));
  // Place the virtual monitor glass slightly in front of the character so she stands behind the glass.
  const depthBehindGlass = Math.min(safeHeight * 0.28, baseDistance * 0.35);
  const screenPlaneZ = targetZ - depthBehindGlass;
  const baseEyeToScreen = Math.max(near * 2.5, screenPlaneZ - baseZ);

  const halfH = baseEyeToScreen * Math.tan(safeFov * 0.5);
  const halfW = halfH * safeAspect;

  // Generous yet framed eye excursion for unmistakable behind-the-glass 3D reveal without clipping.
  const maxShiftX = Math.min(baseEyeToScreen * 0.32, Math.max(halfW * 2.0, safeHeight * 0.72));
  const maxShiftY = Math.min(baseEyeToScreen * 0.22, Math.max(halfH * 0.9, safeHeight * 0.42));

  const dxEye = head.headX * maxShiftX * blend;
  const dyEye = head.headY * maxShiftY * blend;
  const eyeToScreen = clampFinite(
    baseEyeToScreen * (1 - head.headZ * 0.22 * blend),
    Math.max(near * 2.0, baseEyeToScreen * 0.55),
    baseEyeToScreen * 1.45,
    baseEyeToScreen,
  );

  const eyeX = baseX + dxEye;
  const eyeY = baseY + dyEye;
  const eyeZ = screenPlaneZ - eyeToScreen;

  // Camera view axis remains perpendicular (+Z) to the virtual glass plane (zero keystoning).
  const lookTargetZ = targetZ;
  const screenLeft = targetX - halfW - eyeX;
  const screenRight = targetX + halfW - eyeX;
  const screenBottom = targetY - halfH - eyeY;
  const screenTop = targetY + halfH - eyeY;

  const nearScale = near / eyeToScreen;
  const frustum: OffAxisFrustumBounds = {
    left: screenLeft * nearScale,
    right: screenRight * nearScale,
    bottom: screenBottom * nearScale,
    top: screenTop * nearScale,
    near,
    far,
  };

  const projectionMatrix = buildOffAxisProjectionMatrixLH(frustum, input.halfZRange === true);
  const horizontal = -(frustum.right + frustum.left) / (frustum.right - frustum.left);
  const vertical = -(frustum.top + frustum.bottom) / (frustum.top - frustum.bottom);
  const depthScale = baseEyeToScreen / eyeToScreen;

  return {
    eyePosition: [eyeX, eyeY, eyeZ],
    targetPosition: [eyeX, eyeY, lookTargetZ],
    screenPlaneZ,
    frustum,
    projectionMatrix,
    frustumAsymmetry: {
      horizontal: roundTo(horizontal, 4),
      vertical: roundTo(vertical, 4),
      depthScale: roundTo(depthScale, 4),
    },
  };
}

/**
 * Estimates smooth, deadzone-filtered normalized viewer head position `(headX, headY, headZ)`
 * strictly in volatile RAM from tiny grayscale luma frames (reusing the `PresenceTracker` stream).
 *
 * Combines frame-to-frame motion centroids (responsive to leans) with a RAM-only adaptive
 * foreground salience estimate (holds off-center head position cleanly when still and derives
 * a stable spatial-spread proxy for Z depth). Never persists pixels or coordinates.
 */
export class HeadPoseEstimator {
  private prevLuma: Uint8Array | null = null;
  private bgLuma: Float32Array | null = null;
  private lastW = 0;
  private lastH = 0;
  private anchorX = 0;
  private anchorY = 0;
  private anchorZ = 0;
  private smoothedX = 0;
  private smoothedY = 0;
  private smoothedZ = 0;
  private hasLock = false;
  private readonly deadzoneXY: number;
  private readonly deadzoneZ: number;
  private readonly alphaXY: number;
  private readonly alphaZ: number;
  private readonly baselineSpread: number;

  constructor(
    options: {
      deadzoneXY?: number;
      deadzoneZ?: number;
      alphaXY?: number;
      alphaZ?: number;
      baselineSpread?: number;
    } = {},
  ) {
    this.deadzoneXY = clampFinite(options.deadzoneXY, 0, 0.2, 0.025);
    this.deadzoneZ = clampFinite(options.deadzoneZ, 0, 0.25, 0.04);
    this.alphaXY = clampFinite(options.alphaXY, 0.05, 0.95, 0.42);
    this.alphaZ = clampFinite(options.alphaZ, 0.05, 0.95, 0.28);
    this.baselineSpread = clampFinite(options.baselineSpread, 0.12, 0.65, 0.3);
  }

  get pose(): HeadPose {
    return {
      headX: roundTo(this.smoothedX, 4),
      headY: roundTo(this.smoothedY, 4),
      headZ: roundTo(this.smoothedZ, 4),
    };
  }

  /** Zeroes all RAM frame buffers immediately and returns head pose to neutral `(0, 0, 0)`. */
  reset(): void {
    if (this.prevLuma) {
      this.prevLuma.fill(0);
      this.prevLuma = null;
    }
    if (this.bgLuma) {
      this.bgLuma.fill(0);
      this.bgLuma = null;
    }
    this.lastW = 0;
    this.lastH = 0;
    this.anchorX = 0;
    this.anchorY = 0;
    this.anchorZ = 0;
    this.smoothedX = 0;
    this.smoothedY = 0;
    this.smoothedZ = 0;
    this.hasLock = false;
  }

  processFrame(
    luma: Uint8Array,
    width: number,
    height: number,
    input: {
      present: boolean;
      motionScore?: number;
      gazeTarget?: { x: number; y: number } | null;
    },
  ): HeadPose {
    const total = Math.min(luma.length, width * height);
    if (total <= 0 || width < 2 || height < 2) {
      return this.pose;
    }

    // Re-initialize RAM buffers on first frame or dimension change.
    if (!this.bgLuma || !this.prevLuma || this.lastW !== width || this.lastH !== height) {
      if (this.prevLuma) this.prevLuma.fill(0);
      if (this.bgLuma) this.bgLuma.fill(0);
      // Estimate initial background from top/left/right outer rim pixels.
      let rimSum = 0;
      let rimCount = 0;
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          if (y === 0 || x === 0 || x === width - 1) {
            rimSum += luma[y * width + x] ?? 0;
            rimCount += 1;
          }
        }
      }
      const rimMean = rimCount > 0 ? rimSum / rimCount : 64;
      this.bgLuma = new Float32Array(total).fill(rimMean);
      this.prevLuma = new Uint8Array(luma.subarray(0, total));
      this.lastW = width;
      this.lastH = height;
    }

    const bg = this.bgLuma;
    const prev = this.prevLuma;
    const invWm1 = 1 / (width - 1);
    const invHm1 = 1 / (height - 1);

    let mWeight = 0;
    let mSumX = 0;
    let mSumY = 0;
    let mSumX2 = 0;
    let mSumY2 = 0;

    let fgWeight = 0;
    let fgSumX = 0;
    let fgSumY = 0;
    let fgSumX2 = 0;
    let fgSumY2 = 0;

    const maxFaceRow = Math.max(1, Math.floor(height * 0.9));

    for (let y = 0; y < height; y += 1) {
      const ny = 1 - y * invHm1 * 2; // +1 top, -1 bottom
      const inFaceBand = y < maxFaceRow;
      for (let x = 0; x < width; x += 1) {
        const idx = y * width + x;
        const currVal = luma[idx] ?? 0;
        // Mirror X so viewer leaning right (camera-left) maps to positive headX (+1).
        const nx = -(x * invWm1 * 2 - 1);

        const diff = Math.abs(currVal - (prev[idx] ?? currVal)) / 255;
        if (diff > 0.03) {
          mWeight += diff;
          mSumX += nx * diff;
          mSumY += ny * diff;
          mSumX2 += nx * nx * diff;
          mSumY2 += ny * ny * diff;
        }

        const bgVal = bg[idx] ?? currVal;
        const fgDiff = Math.abs(currVal - bgVal) / 255;
        if (inFaceBand && fgDiff > 0.085) {
          // Mild proximity bias when already locked so distant room flicker does not hijack head pose.
          let spatialBias = 1;
          if (this.hasLock) {
            const distSq = (nx - this.anchorX) ** 2 + (ny - this.anchorY) ** 2;
            spatialBias = Math.exp(-distSq / 1.4);
          }
          const w = fgDiff * spatialBias;
          fgWeight += w;
          fgSumX += nx * w;
          fgSumY += ny * w;
          fgSumX2 += nx * nx * w;
          fgSumY2 += ny * ny * w;
        }
      }
    }

    if (!input.present) {
      this.hasLock = false;
      this.anchorX *= 0.82;
      this.anchorY *= 0.82;
      this.anchorZ *= 0.82;
      this.smoothedX *= 0.82;
      this.smoothedY *= 0.82;
      this.smoothedZ *= 0.82;
      if (Math.abs(this.smoothedX) < 0.005) this.smoothedX = 0;
      if (Math.abs(this.smoothedY) < 0.005) this.smoothedY = 0;
      if (Math.abs(this.smoothedZ) < 0.005) this.smoothedZ = 0;
      for (let i = 0; i < total; i += 1) {
        bg[i] = (bg[i] ?? 0) * 0.94 + (luma[i] ?? 0) * 0.06;
      }
      prev.set(luma.subarray(0, total));
      return this.pose;
    }

    const hasMotion = mWeight > 0.05;
    const hasFg = fgWeight > 0.25;

    let measX: number | null = null;
    let measY: number | null = null;
    let spread: number | null = null;

    if (hasMotion && hasFg) {
      const mx = clampFinite(mSumX / mWeight, -1, 1, 0);
      const my = clampFinite(mSumY / mWeight, -1, 1, 0);
      const fx = clampFinite(fgSumX / fgWeight, -1, 1, 0);
      const fy = clampFinite(fgSumY / fgWeight, -1, 1, 0);
      measX = mx * 0.65 + fx * 0.35;
      measY = my * 0.65 + fy * 0.35;
      const fgVarX = Math.max(0, fgSumX2 / fgWeight - fx * fx);
      const fgVarY = Math.max(0, fgSumY2 / fgWeight - fy * fy);
      spread = Math.sqrt(fgVarX + fgVarY);
    } else if (hasMotion) {
      const mx = clampFinite(mSumX / mWeight, -1, 1, 0);
      const my = clampFinite(mSumY / mWeight, -1, 1, 0);
      measX = mx;
      measY = my;
      const mVarX = Math.max(0, mSumX2 / mWeight - mx * mx);
      const mVarY = Math.max(0, mSumY2 / mWeight - my * my);
      spread = Math.sqrt(mVarX + mVarY);
    } else if (hasFg) {
      const fx = clampFinite(fgSumX / fgWeight, -1, 1, 0);
      const fy = clampFinite(fgSumY / fgWeight, -1, 1, 0);
      measX = fx;
      measY = fy;
      const fgVarX = Math.max(0, fgSumX2 / fgWeight - fx * fx);
      const fgVarY = Math.max(0, fgSumY2 / fgWeight - fy * fy);
      spread = Math.sqrt(fgVarX + fgVarY);
    } else if (input.gazeTarget) {
      measX = clampFinite(input.gazeTarget.x, -1, 1, 0);
      measY = clampFinite(input.gazeTarget.y, -1, 1, 0);
    }

    if (measX !== null && measY !== null) {
      const pullRate = hasMotion ? 0.58 : 0.28;
      if (!this.hasLock) {
        this.anchorX = measX;
        this.anchorY = measY;
        this.hasLock = true;
      } else {
        this.anchorX = clampFinite(this.anchorX + (measX - this.anchorX) * pullRate, -1, 1, 0);
        this.anchorY = clampFinite(this.anchorY + (measY - this.anchorY) * pullRate, -1, 1, 0);
      }
    }

    if (spread !== null && Number.isFinite(spread) && spread > 0.02) {
      const rawZ = clampFinite((spread - this.baselineSpread) / 0.16, -1, 1, 0);
      this.anchorZ = clampFinite(this.anchorZ + (rawZ - this.anchorZ) * 0.35, -1, 1, 0);
    }

    // Apply deadzone + EMA filtering so static posture stays rock-steady while leans track smoothly.
    if (Math.abs(this.anchorX - this.smoothedX) > this.deadzoneXY) {
      this.smoothedX = clampFinite(
        this.smoothedX + (this.anchorX - this.smoothedX) * this.alphaXY,
        -1,
        1,
        0,
      );
    }
    if (Math.abs(this.anchorY - this.smoothedY) > this.deadzoneXY) {
      this.smoothedY = clampFinite(
        this.smoothedY + (this.anchorY - this.smoothedY) * this.alphaXY,
        -1,
        1,
        0,
      );
    }
    if (Math.abs(this.anchorZ - this.smoothedZ) > this.deadzoneZ) {
      this.smoothedZ = clampFinite(
        this.smoothedZ + (this.anchorZ - this.smoothedZ) * this.alphaZ,
        -1,
        1,
        0,
      );
    }

    // Slowly adapt background strictly outside the active head region & low-motion pixels.
    for (let y = 0; y < height; y += 1) {
      const ny = 1 - y * invHm1 * 2;
      for (let x = 0; x < width; x += 1) {
        const idx = y * width + x;
        const nx = -(x * invWm1 * 2 - 1);
        const distSq = (nx - this.anchorX) ** 2 + (ny - this.anchorY) ** 2;
        if (distSq > 0.56) {
          const currVal = luma[idx] ?? 0;
          if (Math.abs(currVal - (prev[idx] ?? currVal)) < 8) {
            bg[idx] = (bg[idx] ?? currVal) * 0.975 + currVal * 0.025;
          }
        }
      }
    }

    prev.set(luma.subarray(0, total));
    return this.pose;
  }
}

/**
 * Computes a purely geometric, normalized screen-relative direction vector `(dx, dy)` in `[-1, 1]`
 * from Astra's stage window center to the currently active work window center.
 * Carries zero window titles, app names, or private identifiers.
 */
export function computeActiveWindowDirection(input: {
  stageBounds: ScreenRect;
  activeWindowBounds: ScreenRect;
  desktopSize?: { width: number; height: number } | null;
}): RelativeDirection2D | null {
  const s = input.stageBounds;
  const a = input.activeWindowBounds;
  if (
    !Number.isFinite(s.x) ||
    !Number.isFinite(s.y) ||
    !Number.isFinite(s.width) ||
    !Number.isFinite(s.height) ||
    s.width <= 0 ||
    s.height <= 0 ||
    !Number.isFinite(a.x) ||
    !Number.isFinite(a.y) ||
    !Number.isFinite(a.width) ||
    !Number.isFinite(a.height) ||
    a.width <= 0 ||
    a.height <= 0
  ) {
    return null;
  }

  const stageCx = s.x + s.width * 0.5;
  const stageCy = s.y + s.height * 0.5;
  const activeCx = a.x + a.width * 0.5;
  const activeCy = a.y + a.height * 0.5;

  const spanX = Math.max(320, (input.desktopSize?.width ?? 1920) * 0.45);
  const spanY = Math.max(240, (input.desktopSize?.height ?? 1080) * 0.45);

  // Screen X increases right (+dx = right); screen Y increases down (+dy = active window is ABOVE Astra).
  const dx = clampFinite((activeCx - stageCx) / spanX, -1, 1, 0);
  const dy = clampFinite((stageCy - activeCy) / spanY, -1, 1, 0);

  return {
    dx: roundTo(dx, 4),
    dy: roundTo(dy, 4),
  };
}

export interface HologramGazeInput {
  enabled: boolean;
  viewerPresent: boolean;
  head: HeadPose;
  activeWindowDir: (RelativeDirection2D & { windowSeq?: number }) | null;
  nowMs: number;
}

export interface HologramGazeOptions {
  /** Duration of each glance toward the active work window (ms, clamped to 1500..2500). */
  glanceDurationMs?: number;
  /** Minimum eye-contact dwell time before another window-switch glance triggers (ms). */
  glanceCooldownMs?: number;
  /** Natural periodic cadence for glancing at the active work window while working (ms). */
  cadenceIntervalMs?: number;
  /** Minimum vector magnitude before glancing away from the viewer. */
  minWindowOffset?: number;
}

/**
 * Natural eye-contact and active-window glancing state machine:
 * - `"idle"` when Hologram Mode is off/paused or no viewer is present.
 * - `"viewer"` by default while viewer is detected (warm eye contact toward `(headX, headY)`).
 * - `"active_window"` for ~1.5–2.5s whenever the user switches to a work window or on a natural
 *   periodic cadence, leading with eyes + subtle head turn toward `(dx, dy)` before smoothly
 *   returning to eye contact with the viewer.
 */
export class HologramGazeController {
  private state: HologramGazeTargetKind = "idle";
  private lastWindowSeq: number | null = null;
  private glanceStartedAtMs = 0;
  private glanceDurationCurrentMs = 1900;
  private lastViewerLockAtMs = 0;
  private lastGlanceEndedAtMs = -Infinity;
  private glanceCount = 0;

  private readonly baseGlanceDurationMs: number;
  private readonly glanceCooldownMs: number;
  private readonly cadenceIntervalMs: number;
  private readonly minWindowOffset: number;

  constructor(options: HologramGazeOptions = {}) {
    this.baseGlanceDurationMs = clampFinite(options.glanceDurationMs, 1500, 2500, 1900);
    this.glanceCooldownMs = clampFinite(options.glanceCooldownMs, 200, 15_000, 1200);
    this.cadenceIntervalMs = clampFinite(options.cadenceIntervalMs, 2000, 60_000, 7500);
    this.minWindowOffset = clampFinite(options.minWindowOffset, 0.01, 0.5, 0.08);
  }

  get currentTarget(): HologramGazeTargetKind {
    return this.state;
  }

  reset(): void {
    this.state = "idle";
    this.lastWindowSeq = null;
    this.glanceStartedAtMs = 0;
    this.glanceDurationCurrentMs = this.baseGlanceDurationMs;
    this.lastViewerLockAtMs = 0;
    this.lastGlanceEndedAtMs = -Infinity;
    this.glanceCount = 0;
  }

  private nextGlanceDurationMs(): number {
    // Deterministic gentle variation within [1500, 2500] ms so glances never feel mechanical.
    const offsets = [0, 220, -180, 320, -120];
    const delta = offsets[this.glanceCount % offsets.length] ?? 0;
    return clampFinite(this.baseGlanceDurationMs + delta, 1500, 2500, this.baseGlanceDurationMs);
  }

  update(input: HologramGazeInput): HologramGazeOutput {
    const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : 0;
    const head = clampHeadPose(input.head);

    if (!input.enabled || !input.viewerPresent) {
      this.state = "idle";
      return {
        gazeTarget: "idle",
        eyeX: 0,
        eyeY: 0,
        headYawBias: 0,
        headPitchBias: 0,
      };
    }

    const dir = input.activeWindowDir;
    const hasUsableWindow =
      dir !== null &&
      Number.isFinite(dir.dx) &&
      Number.isFinite(dir.dy) &&
      Math.hypot(dir.dx, dir.dy) >= this.minWindowOffset;

    const seq = dir?.windowSeq ?? null;
    const windowSwitched = hasUsableWindow && seq !== null && seq !== this.lastWindowSeq;

    if (this.state === "idle") {
      this.state = "viewer";
      this.lastViewerLockAtMs = nowMs;
      if (seq !== null) this.lastWindowSeq = seq;
    } else if (this.state === "active_window") {
      if (!hasUsableWindow || nowMs - this.glanceStartedAtMs >= this.glanceDurationCurrentMs) {
        this.state = "viewer";
        this.lastGlanceEndedAtMs = nowMs;
        this.lastViewerLockAtMs = nowMs;
        if (seq !== null) this.lastWindowSeq = seq;
      } else if (windowSwitched && seq !== null) {
        // User switched again mid-glance: update direction and give a brief fresh look within 2.5s cap.
        this.lastWindowSeq = seq;
        this.glanceStartedAtMs = nowMs;
      }
    } else if (this.state === "viewer") {
      const sinceLastGlance = nowMs - this.lastGlanceEndedAtMs;
      const sinceViewerLock = nowMs - this.lastViewerLockAtMs;
      const cadenceDue =
        hasUsableWindow &&
        sinceViewerLock >= this.cadenceIntervalMs &&
        sinceLastGlance >= this.cadenceIntervalMs;
      const switchDue =
        windowSwitched &&
        sinceLastGlance >= this.glanceCooldownMs;

      if (switchDue || cadenceDue) {
        this.state = "active_window";
        this.glanceStartedAtMs = nowMs;
        this.glanceDurationCurrentMs = this.nextGlanceDurationMs();
        this.glanceCount += 1;
        if (seq !== null) this.lastWindowSeq = seq;
      } else if (seq !== null) {
        this.lastWindowSeq = seq;
      }
    }

    if (this.state === "active_window" && hasUsableWindow && dir) {
      const dx = clampFinite(dir.dx, -1, 1, 0);
      const dy = clampFinite(dir.dy, -1, 1, 0);
      return {
        gazeTarget: "active_window",
        eyeX: roundTo(clampFinite(dx * 0.95, -1, 1, 0), 4),
        eyeY: roundTo(clampFinite(dy * 0.85, -1, 1, 0), 4),
        headYawBias: roundTo(clampFinite(dx * 0.42, -1, 1, 0), 4),
        headPitchBias: roundTo(clampFinite(dy * 0.3, -1, 1, 0), 4),
      };
    }

    return {
      gazeTarget: "viewer",
      eyeX: roundTo(clampFinite(head.headX * 0.95, -1, 1, 0), 4),
      eyeY: roundTo(clampFinite(head.headY * 0.85, -1, 1, 0), 4),
      headYawBias: roundTo(clampFinite(head.headX * 0.72, -1, 1, 0), 4),
      headPitchBias: roundTo(clampFinite(head.headY * 0.62, -1, 1, 0), 4),
    };
  }
}
