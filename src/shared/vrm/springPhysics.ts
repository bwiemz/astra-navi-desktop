import type {
  QuatTuple,
  SpringRuntimeChainState,
  SpringRuntimeJointState,
  Vec3Tuple,
  VerletSpringStepHooks,
  VrmSpringChain,
} from "./types.ts";

function sub3(a: Vec3Tuple, b: Vec3Tuple): [number, number, number] {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function len3(a: Vec3Tuple): number {
  return Math.hypot(a[0], a[1], a[2]);
}

export function norm3(a: Vec3Tuple): [number, number, number] {
  const l = len3(a);
  if (l < 1e-8) return [0, -1, 0];
  return [a[0] / l, a[1] / l, a[2] / l];
}

function dot3(a: Vec3Tuple, b: Vec3Tuple): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3Tuple, b: Vec3Tuple): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

/** Normalizes a quaternion `[x, y, z, w]` safely, returning identity if degenerate. */
export function normalizeQuat(q: QuatTuple): [number, number, number, number] {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(len) || len < 1e-8) return [0, 0, 0, 1];
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

/** Returns the conjugate (inverse) of a unit quaternion `[x, y, z, w]`. */
export function invertUnitQuat(q: QuatTuple): [number, number, number, number] {
  const u = normalizeQuat(q);
  return [-u[0], -u[1], -u[2], u[3]];
}

/** Hamilton product `a * b` of two quaternions `[x, y, z, w]` (applies `b` then `a`). */
export function multiplyQuats(a: QuatTuple, b: QuatTuple): [number, number, number, number] {
  const ax = a[0];
  const ay = a[1];
  const az = a[2];
  const aw = a[3];
  const bx = b[0];
  const by = b[1];
  const bz = b[2];
  const bw = b[3];
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/** Rotates 3D vector `v` by unit quaternion `q = [x, y, z, w]` (`v' = q * v * q^-1`). */
export function rotateVec3ByQuat(v: Vec3Tuple, q: QuatTuple): [number, number, number] {
  const u = normalizeQuat(q);
  const qx = u[0];
  const qy = u[1];
  const qz = u[2];
  const qw = u[3];
  const tx = 2 * (qy * v[2] - qz * v[1]);
  const ty = 2 * (qz * v[0] - qx * v[2]);
  const tz = 2 * (qx * v[1] - qy * v[0]);
  return [
    v[0] + qw * tx + (qy * tz - qz * ty),
    v[1] + qw * ty + (qz * tx - qx * tz),
    v[2] + qw * tz + (qx * ty - qy * tx),
  ];
}

/**
 * Shortest-arc unit quaternion `[x, y, z, w]` rotating unit direction `from` onto `to`.
 * Handles antiparallel (180°) vectors cleanly via an orthogonal fallback axis.
 */
export function quatFromUnitVectors(
  from: Vec3Tuple,
  to: Vec3Tuple,
): [number, number, number, number] {
  const f = norm3(from);
  const t = norm3(to);
  const d = dot3(f, t);
  if (d >= 1 - 1e-6) return [0, 0, 0, 1];
  if (d <= -1 + 1e-6) {
    const orthoBase: Vec3Tuple = Math.abs(f[0]) < 0.85 ? [1, 0, 0] : [0, 1, 0];
    const axis = norm3(cross3(f, orthoBase));
    return [axis[0], axis[1], axis[2], 0];
  }
  const c = cross3(f, t);
  return normalizeQuat([c[0], c[1], c[2], 1 + d]);
}

/**
 * Computes the exact parent-space local rotation quaternion for a spring bone joint
 * given its rest direction in parent space, desired world-space tail direction, parent
 * world rotation (and optional Z-mirror sign), and the joint's bind/rest local rotation.
 */
export function computeParentSpaceSpringRotation(input: {
  restDirInParent: Vec3Tuple;
  targetDirInParent: Vec3Tuple;
  restLocalRotation: QuatTuple;
}): [number, number, number, number] {
  const deltaParent = quatFromUnitVectors(input.restDirInParent, input.targetDirInParent);
  return normalizeQuat(multiplyQuats(deltaParent, input.restLocalRotation));
}

/**
 * Simulates VRM `VRMC_springBone` secondary motion (hair, ribbons, skirts, accessories)
 * using parent-space rest-axis Verlet integration and sphere/capsule collision projection
 * with pre-allocated scratch buffers (zero per-frame heap allocations inside `step()`).
 */
export class VerletSpringSolver {
  readonly chains: SpringRuntimeChainState[] = [];
  private readonly scratchHead: [number, number, number] = [0, 0, 0];
  private readonly scratchTail: [number, number, number] = [0, 0, 0];
  private readonly scratchAxis: [number, number, number] = [0, -1, 0];
  private readonly scratchColOrigin: [number, number, number] = [0, 0, 0];
  private readonly scratchColTail: [number, number, number] = [0, 0, 0];

  constructor(
    springDefs: readonly VrmSpringChain[],
    initialWorldPos: (node: number) => Vec3Tuple,
    initialParentWorldRotation?: (node: number) => QuatTuple,
    initialLocalBoneAxis?: (node: number, worldAxis: Vec3Tuple) => Vec3Tuple,
  ) {
    for (const def of springDefs) {
      const runtimeJoints: SpringRuntimeJointState[] = [];
      for (let i = 0; i < def.joints.length - 1; i += 1) {
        const j = def.joints[i];
        const next = def.joints[i + 1];
        if (!j || !next) continue;
        const headPos = initialWorldPos(j.node);
        const tailPos = initialWorldPos(next.node);
        const delta = sub3(tailPos, headPos);
        const boneLength = Math.max(0.01, len3(delta));
        const boneAxis = norm3(delta);
        const localBoneAxis = initialLocalBoneAxis
          ? norm3(initialLocalBoneAxis(j.node, boneAxis))
          : initialParentWorldRotation
            ? norm3(rotateVec3ByQuat(boneAxis, invertUnitQuat(initialParentWorldRotation(j.node))))
            : ([boneAxis[0], boneAxis[1], boneAxis[2]] as [number, number, number]);
        runtimeJoints.push({
          node: j.node,
          currentTail: [tailPos[0], tailPos[1], tailPos[2]],
          prevTail: [tailPos[0], tailPos[1], tailPos[2]],
          boneAxis,
          localBoneAxis,
          boneLength,
          joint: j,
        });
      }
      if (runtimeJoints.length > 0) {
        this.chains.push({
          name: def.name,
          joints: runtimeJoints,
          colliders: [...def.colliders],
        });
      }
    }
  }

  /**
   * Advances spring chains by `dt` seconds with zero intermediate array allocations.
   * Transforms each joint's rest axis by its parent's current world rotation/transform when supplied
   * via `hooks`, and calls `applyJointAim(node, headPos, nextTailPos)` to orient each bone.
   */
  step(
    dt: number,
    readWorldPos: (node: number) => Vec3Tuple,
    applyJointAim?: (node: number, headPos: Vec3Tuple, tailPos: Vec3Tuple) => void,
    externalForce: Vec3Tuple = [0, 0, 0],
    hooks?: VerletSpringStepHooks,
  ): void {
    const clampedDt = Math.max(0.001, Math.min(0.05, Number.isFinite(dt) ? dt : 0.016));
    const extX = Number.isFinite(externalForce[0]) ? externalForce[0] : 0;
    const extY = Number.isFinite(externalForce[1]) ? externalForce[1] : 0;
    const extZ = Number.isFinite(externalForce[2]) ? externalForce[2] : 0;
    const headScratch = this.scratchHead;
    const tailScratch = this.scratchTail;
    const axisScratch = this.scratchAxis;
    const colOriginScratch = this.scratchColOrigin;
    const colTailScratch = this.scratchColTail;

    for (let cIdx = 0; cIdx < this.chains.length; cIdx += 1) {
      const chain = this.chains[cIdx];
      if (!chain) continue;
      const joints = chain.joints;
      const colliders = chain.colliders;

      for (let idx = 0; idx < joints.length; idx += 1) {
        const state = joints[idx];
        if (!state) continue;

        let hx: number;
        let hy: number;
        let hz: number;
        if (idx === 0) {
          const wp = readWorldPos(state.node);
          hx = wp[0];
          hy = wp[1];
          hz = wp[2];
        } else {
          const prevJoint = joints[idx - 1];
          if (prevJoint) {
            hx = prevJoint.currentTail[0];
            hy = prevJoint.currentTail[1];
            hz = prevJoint.currentTail[2];
          } else {
            const wp = readWorldPos(state.node);
            hx = wp[0];
            hy = wp[1];
            hz = wp[2];
          }
        }

        // Compute normalized world rest axis into scalar registers (zero heap allocations).
        let ax: number;
        let ay: number;
        let az: number;
        if (hooks?.readRestAxisWorld) {
          const rawAxis = hooks.readRestAxisWorld(state.node, state.localBoneAxis);
          ax = rawAxis[0];
          ay = rawAxis[1];
          az = rawAxis[2];
        } else if (hooks?.readParentWorldRotation) {
          const q = hooks.readParentWorldRotation(state.node);
          const qLen = Math.hypot(q[0], q[1], q[2], q[3]);
          const qx = qLen > 1e-8 ? q[0] / qLen : 0;
          const qy = qLen > 1e-8 ? q[1] / qLen : 0;
          const qz = qLen > 1e-8 ? q[2] / qLen : 0;
          const qw = qLen > 1e-8 ? q[3] / qLen : 1;
          const vx = state.localBoneAxis[0];
          const vy = state.localBoneAxis[1];
          const vz = state.localBoneAxis[2];
          const tx = 2 * (qy * vz - qz * vy);
          const ty = 2 * (qz * vx - qx * vz);
          const tz = 2 * (qx * vy - qy * vx);
          ax = vx + qw * tx + (qy * tz - qz * ty);
          ay = vy + qw * ty + (qz * tx - qx * tz);
          az = vz + qw * tz + (qx * ty - qy * tx);
        } else {
          ax = state.boneAxis[0];
          ay = state.boneAxis[1];
          az = state.boneAxis[2];
        }
        const aLen = Math.hypot(ax, ay, az);
        if (aLen < 1e-8) {
          axisScratch[0] = 0;
          axisScratch[1] = -1;
          axisScratch[2] = 0;
        } else {
          axisScratch[0] = ax / aLen;
          axisScratch[1] = ay / aLen;
          axisScratch[2] = az / aLen;
        }

        const curX = state.currentTail[0];
        const curY = state.currentTail[1];
        const curZ = state.currentTail[2];
        const prevX = state.prevTail[0];
        const prevY = state.prevTail[1];
        const prevZ = state.prevTail[2];
        const keepInertia = 1 - state.joint.dragForce;
        const boneLen = state.boneLength;
        const stiffDt = state.joint.stiffness * clampedDt;
        const gravDt = state.joint.gravityPower * clampedDt;

        const restX = hx + axisScratch[0] * boneLen;
        const restY = hy + axisScratch[1] * boneLen;
        const restZ = hz + axisScratch[2] * boneLen;

        let nx =
          curX +
          (curX - prevX) * keepInertia +
          (restX - curX) * stiffDt +
          state.joint.gravityDir[0] * gravDt +
          extX * clampedDt;
        let ny =
          curY +
          (curY - prevY) * keepInertia +
          (restY - curY) * stiffDt +
          state.joint.gravityDir[1] * gravDt +
          extY * clampedDt;
        let nz =
          curZ +
          (curZ - prevZ) * keepInertia +
          (restZ - curZ) * stiffDt +
          state.joint.gravityDir[2] * gravDt +
          extZ * clampedDt;

        // Constrain segment to constant rest bone length.
        let dx = nx - hx;
        let dy = ny - hy;
        let dz = nz - hz;
        let dLen = Math.hypot(dx, dy, dz);
        if (dLen < 1e-8) {
          nx = hx;
          ny = hy - boneLen;
          nz = hz;
        } else {
          const inv = boneLen / dLen;
          nx = hx + dx * inv;
          ny = hy + dy * inv;
          nz = hz + dz * inv;
        }

        // Resolve sphere & capsule colliders in-place (zero allocations).
        for (let k = 0; k < colliders.length; k += 1) {
          const col = colliders[k];
          if (!col) continue;
          if (hooks?.transformColliderPoint) {
            const pt = hooks.transformColliderPoint(col.node, col.offset);
            colOriginScratch[0] = pt[0];
            colOriginScratch[1] = pt[1];
            colOriginScratch[2] = pt[2];
          } else {
            const wp = readWorldPos(col.node);
            colOriginScratch[0] = wp[0] + col.offset[0];
            colOriginScratch[1] = wp[1] + col.offset[1];
            colOriginScratch[2] = wp[2] + col.offset[2];
          }

          const minDist = col.radius + state.joint.hitRadius;
          let cx = colOriginScratch[0];
          let cy = colOriginScratch[1];
          let cz = colOriginScratch[2];

          if (col.shape === "capsule" && col.tail) {
            if (hooks?.transformColliderPoint) {
              const pt = hooks.transformColliderPoint(col.node, col.tail);
              colTailScratch[0] = pt[0];
              colTailScratch[1] = pt[1];
              colTailScratch[2] = pt[2];
            } else {
              const wp = readWorldPos(col.node);
              colTailScratch[0] = wp[0] + col.tail[0];
              colTailScratch[1] = wp[1] + col.tail[1];
              colTailScratch[2] = wp[2] + col.tail[2];
            }
            const abx = colTailScratch[0] - cx;
            const aby = colTailScratch[1] - cy;
            const abz = colTailScratch[2] - cz;
            const abLenSq = Math.max(1e-8, abx * abx + aby * aby + abz * abz);
            const proj = ((nx - cx) * abx + (ny - cy) * aby + (nz - cz) * abz) / abLenSq;
            const t = proj < 0 ? 0 : proj > 1 ? 1 : proj;
            cx += abx * t;
            cy += aby * t;
            cz += abz * t;
          }

          const cdx = nx - cx;
          const cdy = ny - cy;
          const cdz = nz - cz;
          const cdLen = Math.hypot(cdx, cdy, cdz);
          if (cdLen < minDist) {
            if (cdLen < 1e-8) {
              nx = cx;
              ny = cy - minDist;
              nz = cz;
            } else {
              const push = minDist / cdLen;
              nx = cx + cdx * push;
              ny = cy + cdy * push;
              nz = cz + cdz * push;
            }
            dx = nx - hx;
            dy = ny - hy;
            dz = nz - hz;
            dLen = Math.hypot(dx, dy, dz);
            if (dLen < 1e-8) {
              nx = hx;
              ny = hy - boneLen;
              nz = hz;
            } else {
              const inv = boneLen / dLen;
              nx = hx + dx * inv;
              ny = hy + dy * inv;
              nz = hz + dz * inv;
            }
          }
        }

        // Swap in-place without allocating new tuples!
        state.prevTail[0] = curX;
        state.prevTail[1] = curY;
        state.prevTail[2] = curZ;
        state.currentTail[0] = nx;
        state.currentTail[1] = ny;
        state.currentTail[2] = nz;

        if (applyJointAim) {
          headScratch[0] = hx;
          headScratch[1] = hy;
          headScratch[2] = hz;
          tailScratch[0] = nx;
          tailScratch[1] = ny;
          tailScratch[2] = nz;
          applyJointAim(state.node, headScratch, tailScratch);
        }
      }
    }
  }
}
