import { norm3 } from "./springPhysics.ts";
import type {
  Vec3Tuple,
  ZeroGcVerletConfig,
  ZeroGcVerletConstraintInit,
  ZeroGcVerletParticleInit,
} from "./types.ts";

/**
 * Struct-of-Arrays (SoA) flat-`Float32Array` Verlet secondary-motion solver for hair strands
 * and cloth ribbons (`EM-6`). Pre-allocates all TypedArrays once in the constructor and executes
 * `step()` using strictly stack-local primitive floats — ZERO heap object or array allocations
 * per frame even at 120 Hz.
 */
export class ZeroGcVerletSolver {
  readonly particleCount: number;
  readonly constraintCount: number;

  readonly posX: Float32Array;
  readonly posY: Float32Array;
  readonly posZ: Float32Array;
  readonly prevX: Float32Array;
  readonly prevY: Float32Array;
  readonly prevZ: Float32Array;
  readonly restX: Float32Array;
  readonly restY: Float32Array;
  readonly restZ: Float32Array;
  readonly invMass: Float32Array;
  readonly drag: Float32Array;
  readonly stiffness: Float32Array;
  readonly radius: Float32Array;

  private readonly conA: Int32Array;
  private readonly conB: Int32Array;
  private readonly conLen: Float32Array;
  private readonly conStiff: Float32Array;

  private readonly maxColliders: number;
  private colliderCount = 0;
  private readonly colX: Float32Array;
  private readonly colY: Float32Array;
  private readonly colZ: Float32Array;
  private readonly colR: Float32Array;

  private gravityX: number;
  private gravityY: number;
  private gravityZ: number;
  private readonly constraintIterations: number;
  private readonly maxSubstepSec: number;
  private readonly maxSubsteps: number;
  private stepCount = 0;

  constructor(
    particles: readonly ZeroGcVerletParticleInit[],
    constraints: readonly ZeroGcVerletConstraintInit[] = [],
    config: ZeroGcVerletConfig = {},
    maxColliders = 32,
  ) {
    const n = Math.min(2048, Math.max(0, particles.length));
    this.particleCount = n;
    this.posX = new Float32Array(n);
    this.posY = new Float32Array(n);
    this.posZ = new Float32Array(n);
    this.prevX = new Float32Array(n);
    this.prevY = new Float32Array(n);
    this.prevZ = new Float32Array(n);
    this.restX = new Float32Array(n);
    this.restY = new Float32Array(n);
    this.restZ = new Float32Array(n);
    this.invMass = new Float32Array(n);
    this.drag = new Float32Array(n);
    this.stiffness = new Float32Array(n);
    this.radius = new Float32Array(n);

    for (let i = 0; i < n; i += 1) {
      const p = particles[i];
      const x = p && Number.isFinite(p.x) ? p.x : 0;
      const y = p && Number.isFinite(p.y) ? p.y : 0;
      const z = p && Number.isFinite(p.z) ? p.z : 0;
      this.posX[i] = x;
      this.posY[i] = y;
      this.posZ[i] = z;
      this.prevX[i] = x;
      this.prevY[i] = y;
      this.prevZ[i] = z;
      this.restX[i] = x;
      this.restY[i] = y;
      this.restZ[i] = z;
      this.invMass[i] = p?.pinned ? 0 : 1;
      this.drag[i] = Math.max(0, Math.min(0.99, p?.drag ?? 0.08));
      this.stiffness[i] = Math.max(0, Math.min(12, p?.stiffness ?? 1.2));
      this.radius[i] = Math.max(0, Math.min(2, p?.radius ?? 0.02));
    }

    const validConstraints: ZeroGcVerletConstraintInit[] = [];
    for (const c of constraints) {
      if (
        Number.isInteger(c.a) &&
        Number.isInteger(c.b) &&
        c.a >= 0 &&
        c.a < n &&
        c.b >= 0 &&
        c.b < n &&
        c.a !== c.b
      ) {
        validConstraints.push(c);
      }
    }
    const m = Math.min(4096, validConstraints.length);
    this.constraintCount = m;
    this.conA = new Int32Array(m);
    this.conB = new Int32Array(m);
    this.conLen = new Float32Array(m);
    this.conStiff = new Float32Array(m);

    for (let i = 0; i < m; i += 1) {
      const c = validConstraints[i];
      if (!c) continue;
      this.conA[i] = c.a;
      this.conB[i] = c.b;
      const dx = (this.posX[c.b] ?? 0) - (this.posX[c.a] ?? 0);
      const dy = (this.posY[c.b] ?? 0) - (this.posY[c.a] ?? 0);
      const dz = (this.posZ[c.b] ?? 0) - (this.posZ[c.a] ?? 0);
      const autoLen = Math.max(1e-4, Math.hypot(dx, dy, dz));
      this.conLen[i] =
        typeof c.restLength === "number" && Number.isFinite(c.restLength) && c.restLength > 0
          ? c.restLength
          : autoLen;
      this.conStiff[i] = Math.max(0.05, Math.min(1, c.stiffness ?? 1));
    }

    this.maxColliders = Math.max(1, Math.min(128, Math.trunc(maxColliders)));
    this.colX = new Float32Array(this.maxColliders);
    this.colY = new Float32Array(this.maxColliders);
    this.colZ = new Float32Array(this.maxColliders);
    this.colR = new Float32Array(this.maxColliders);

    const g = config.gravity ?? [0, -9.81, 0];
    this.gravityX = Number.isFinite(g[0]) ? g[0] : 0;
    this.gravityY = Number.isFinite(g[1]) ? g[1] : -9.81;
    this.gravityZ = Number.isFinite(g[2]) ? g[2] : 0;
    this.constraintIterations = Math.max(1, Math.min(8, Math.trunc(config.constraintIterations ?? 3)));
    this.maxSubstepSec = Math.max(1 / 240, Math.min(1 / 30, config.maxSubstepSec ?? 1 / 120));
    this.maxSubsteps = Math.max(1, Math.min(8, Math.trunc(config.maxSubsteps ?? 4)));
  }

  get totalSteps(): number {
    return this.stepCount;
  }

  /** Updates a pinned anchor particle's position in-place with zero allocations. */
  setPinnedAnchor(index: number, x: number, y: number, z: number): void {
    if (index < 0 || index >= this.particleCount) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    this.posX[index] = x;
    this.posY[index] = y;
    this.posZ[index] = z;
    this.prevX[index] = x;
    this.prevY[index] = y;
    this.prevZ[index] = z;
    this.restX[index] = x;
    this.restY[index] = y;
    this.restZ[index] = z;
  }

  /** Updates a particle's world rest target in-place without allocation. */
  setRestTarget(index: number, x: number, y: number, z: number): void {
    if (index < 0 || index >= this.particleCount) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    this.restX[index] = x;
    this.restY[index] = y;
    this.restZ[index] = z;
  }

  /** Writes sphere collider slot in-place (zero allocation). */
  setSphereCollider(slot: number, x: number, y: number, z: number, radius: number): void {
    if (slot < 0 || slot >= this.maxColliders) return;
    this.colX[slot] = Number.isFinite(x) ? x : 0;
    this.colY[slot] = Number.isFinite(y) ? y : 0;
    this.colZ[slot] = Number.isFinite(z) ? z : 0;
    this.colR[slot] = Number.isFinite(radius) && radius > 0 ? radius : 0;
    if (slot + 1 > this.colliderCount) {
      this.colliderCount = slot + 1;
    }
  }

  clearColliders(): void {
    this.colliderCount = 0;
  }

  /**
   * Advances all hair/cloth particles by `dtSec` with strictly ZERO heap allocations.
   */
  step(dtSec: number, windX = 0, windY = 0, windZ = 0): void {
    if (this.particleCount === 0) return;
    const clampedDt =
      Number.isFinite(dtSec) && dtSec > 0 ? Math.min(0.05, dtSec) : this.maxSubstepSec;
    const substeps = Math.max(
      1,
      Math.min(this.maxSubsteps, Math.ceil(clampedDt / this.maxSubstepSec)),
    );
    const h = clampedDt / substeps;
    const h2 = h * h;
    const wx = Number.isFinite(windX) ? windX : 0;
    const wy = Number.isFinite(windY) ? windY : 0;
    const wz = Number.isFinite(windZ) ? windZ : 0;
    const gx = this.gravityX + wx;
    const gy = this.gravityY + wy;
    const gz = this.gravityZ + wz;

    const n = this.particleCount;
    const m = this.constraintCount;
    const posX = this.posX;
    const posY = this.posY;
    const posZ = this.posZ;
    const prevX = this.prevX;
    const prevY = this.prevY;
    const prevZ = this.prevZ;
    const restX = this.restX;
    const restY = this.restY;
    const restZ = this.restZ;
    const invMass = this.invMass;
    const drag = this.drag;
    const stiffness = this.stiffness;
    const radius = this.radius;
    const conA = this.conA;
    const conB = this.conB;
    const conLen = this.conLen;
    const conStiff = this.conStiff;
    const colCount = this.colliderCount;
    const colX = this.colX;
    const colY = this.colY;
    const colZ = this.colZ;
    const colR = this.colR;

    const dampingScale = h * 60;
    for (let s = 0; s < substeps; s += 1) {
      // 1. Frame-rate-independent Verlet integration + Hookean rest-pose spring pull
      for (let i = 0; i < n; i += 1) {
        if ((invMass[i] ?? 0) === 0) continue;
        const cx = posX[i] ?? 0;
        const cy = posY[i] ?? 0;
        const cz = posZ[i] ?? 0;
        const damp = Math.max(0.5, 1 - (drag[i] ?? 0.08) * dampingScale);
        const st = Math.min(0.35, (stiffness[i] ?? 1.2) * 12 * h2);
        const nx = cx + (cx - (prevX[i] ?? cx)) * damp + ((restX[i] ?? cx) - cx) * st + gx * h2;
        const ny = cy + (cy - (prevY[i] ?? cy)) * damp + ((restY[i] ?? cy) - cy) * st + gy * h2;
        const nz = cz + (cz - (prevZ[i] ?? cz)) * damp + ((restZ[i] ?? cz) - cz) * st + gz * h2;
        prevX[i] = cx;
        prevY[i] = cy;
        prevZ[i] = cz;
        posX[i] = nx;
        posY[i] = ny;
        posZ[i] = nz;
      }

      // 2. Distance & cloth-bend constraint relaxation
      for (let iter = 0; iter < this.constraintIterations; iter += 1) {
        for (let c = 0; c < m; c += 1) {
          const ia = conA[c] ?? 0;
          const ib = conB[c] ?? 0;
          const wa = invMass[ia] ?? 0;
          const wb = invMass[ib] ?? 0;
          const wSum = wa + wb;
          if (wSum <= 0) continue;
          const ax = posX[ia] ?? 0;
          const ay = posY[ia] ?? 0;
          const az = posZ[ia] ?? 0;
          const bx = posX[ib] ?? 0;
          const by = posY[ib] ?? 0;
          const bz = posZ[ib] ?? 0;
          const dx = bx - ax;
          const dy = by - ay;
          const dz = bz - az;
          const dist = Math.hypot(dx, dy, dz);
          if (dist < 1e-7) continue;
          const diff = ((dist - (conLen[c] ?? dist)) / dist) * (conStiff[c] ?? 1);
          const corrA = (wa / wSum) * diff;
          const corrB = (wb / wSum) * diff;
          if (wa > 0) {
            posX[ia] = ax + dx * corrA;
            posY[ia] = ay + dy * corrA;
            posZ[ia] = az + dz * corrA;
          }
          if (wb > 0) {
            posX[ib] = bx - dx * corrB;
            posY[ib] = by - dy * corrB;
            posZ[ib] = bz - dz * corrB;
          }
        }

        // 3. Sphere collider push-out
        for (let k = 0; k < colCount; k += 1) {
          const cr = colR[k] ?? 0;
          if (cr <= 0) continue;
          const ox = colX[k] ?? 0;
          const oy = colY[k] ?? 0;
          const oz = colZ[k] ?? 0;
          for (let i = 0; i < n; i += 1) {
            if ((invMass[i] ?? 0) === 0) continue;
            const minDist = cr + (radius[i] ?? 0);
            const dx = (posX[i] ?? 0) - ox;
            const dy = (posY[i] ?? 0) - oy;
            const dz = (posZ[i] ?? 0) - oz;
            const distSq = dx * dx + dy * dy + dz * dz;
            if (distSq < minDist * minDist) {
              const dist = Math.sqrt(distSq);
              if (dist < 1e-7) {
                posY[i] = oy + minDist;
              } else {
                const scale = minDist / dist;
                posX[i] = ox + dx * scale;
                posY[i] = oy + dy * scale;
                posZ[i] = oz + dz * scale;
              }
            }
          }
        }
      }
    }
    this.stepCount += 1;
  }

  /** Helper factory for a single hair strand or cloth ribbon anchored at `(rootX, rootY, rootZ)`. */
  static createStrand(options: {
    root: Vec3Tuple;
    segmentCount: number;
    segmentLength: number;
    direction?: Vec3Tuple;
    drag?: number;
    stiffness?: number;
    bendStiffness?: number;
    radius?: number;
    config?: ZeroGcVerletConfig;
  }): ZeroGcVerletSolver {
    const segs = Math.max(1, Math.min(64, Math.trunc(options.segmentCount)));
    const segLen = Math.max(0.01, options.segmentLength);
    const dir = norm3(options.direction ?? [0, -1, 0]);
    const particles: ZeroGcVerletParticleInit[] = [];
    const constraints: ZeroGcVerletConstraintInit[] = [];
    for (let i = 0; i <= segs; i += 1) {
      particles.push({
        x: options.root[0] + dir[0] * segLen * i,
        y: options.root[1] + dir[1] * segLen * i,
        z: options.root[2] + dir[2] * segLen * i,
        pinned: i === 0,
        drag: options.drag ?? 0.08,
        stiffness: options.stiffness ?? 1.2,
        radius: options.radius ?? 0.02,
      });
      if (i > 0) {
        constraints.push({ a: i - 1, b: i, restLength: segLen, stiffness: 1 });
      }
      if (i > 1 && (options.bendStiffness ?? 0.35) > 0) {
        constraints.push({
          a: i - 2,
          b: i,
          restLength: segLen * 2,
          stiffness: options.bendStiffness ?? 0.35,
        });
      }
    }
    return new ZeroGcVerletSolver(particles, constraints, options.config);
  }
}
