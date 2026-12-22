import {
  clampUnitWeight,
  VMC_VOWEL_KEYS,
  type VmcAvatarFrame,
  type VmcBoneEuler,
  type VmcQuaternion,
} from "../../shared/vmcBridgeIpc.ts";
import { encodeOscBundle, encodeOscMessage } from "./osc.ts";
import type { VtsParameterValue } from "./types.ts";

const RAD_TO_DEG = 180 / Math.PI;
const VTS_MAX_FACE_ANGLE_DEG = 30;

// =========================================================================
// VMC Pose / Blendshape Encoding Helpers
// =========================================================================

/**
 * Converts Euler yaw (Y), pitch (X), roll (Z) in radians into a normalized unit quaternion
 * (`{ x, y, z, w }`) matching Unity/VMC intrinsic YXZ bone rotation order.
 */
export function eulerToQuaternion(euler: VmcBoneEuler): VmcQuaternion {
  const hy = (Number.isFinite(euler.yaw) ? euler.yaw : 0) * 0.5;
  const hp = (Number.isFinite(euler.pitch) ? euler.pitch : 0) * 0.5;
  const hr = (Number.isFinite(euler.roll) ? euler.roll : 0) * 0.5;

  const cy = Math.cos(hy);
  const sy = Math.sin(hy);
  const cp = Math.cos(hp);
  const sp = Math.sin(hp);
  const cr = Math.cos(hr);
  const sr = Math.sin(hr);

  const x = cy * sp * cr + sy * cp * sr;
  const y = sy * cp * cr - cy * sp * sr;
  const z = cy * cp * sr - sy * sp * cr;
  const w = cy * cp * cr + sy * sp * sr;

  const len = Math.hypot(x, y, z, w);
  if (!Number.isFinite(len) || len === 0) {
    return { x: 0, y: 0, z: 0, w: 1 };
  }
  return { x: x / len, y: y / len, z: z / len, w: w / len };
}

/** Creates a zeroed/neutral avatar frame used for clean stop & `handsOff` neutralization. */
export function createNeutralVmcFrame(timestampSec = 0): VmcAvatarFrame {
  return {
    timestampSec,
    head: { yaw: 0, pitch: 0, roll: 0 },
    neck: { yaw: 0, pitch: 0, roll: 0 },
    headPosition: { x: 0, y: 0, z: 0 },
    neckPosition: { x: 0, y: 0, z: 0 },
    blink: 0,
    blinkLeft: 0,
    blinkRight: 0,
    visemes: { A: 0, I: 0, U: 0, E: 0, O: 0 },
  };
}

/** Encodes a `VmcAvatarFrame` as a complete VMC Protocol OSC `#bundle`. */
export function buildVmcFrameBundle(
  frame: VmcAvatarFrame,
  fallbackTimestampSec = performance.now() / 1000,
): Buffer {
  const messages: Buffer[] = [];

  if (frame.head) {
    const q = eulerToQuaternion(frame.head);
    const p = frame.headPosition ?? { x: 0, y: 0, z: 0 };
    messages.push(
      encodeOscMessage("/VMC/Ext/Bone/Pos", [
        { type: "s", value: "Head" },
        { type: "f", value: p.x },
        { type: "f", value: p.y },
        { type: "f", value: p.z },
        { type: "f", value: q.x },
        { type: "f", value: q.y },
        { type: "f", value: q.z },
        { type: "f", value: q.w },
      ]),
    );
  }

  if (frame.neck) {
    const q = eulerToQuaternion(frame.neck);
    const p = frame.neckPosition ?? { x: 0, y: 0, z: 0 };
    messages.push(
      encodeOscMessage("/VMC/Ext/Bone/Pos", [
        { type: "s", value: "Neck" },
        { type: "f", value: p.x },
        { type: "f", value: p.y },
        { type: "f", value: p.z },
        { type: "f", value: q.x },
        { type: "f", value: q.y },
        { type: "f", value: q.z },
        { type: "f", value: q.w },
      ]),
    );
  }

  let hasBlend = false;
  const pushBlend = (name: string, weight: number): void => {
    hasBlend = true;
    messages.push(
      encodeOscMessage("/VMC/Ext/Blend/Val", [
        { type: "s", value: name },
        { type: "f", value: clampUnitWeight(weight) },
      ]),
    );
  };

  if (frame.blink !== undefined) pushBlend("Blink", frame.blink);
  if (frame.blinkLeft !== undefined) pushBlend("Blink_L", frame.blinkLeft);
  if (frame.blinkRight !== undefined) pushBlend("Blink_R", frame.blinkRight);

  if (frame.visemes) {
    for (const vowel of VMC_VOWEL_KEYS) {
      const w = frame.visemes[vowel];
      if (w !== undefined) {
        pushBlend(vowel, w);
      }
    }
  }

  if (frame.expressions) {
    for (const [name, weight] of Object.entries(frame.expressions)) {
      pushBlend(name, weight);
    }
  }

  if (hasBlend) {
    messages.push(encodeOscMessage("/VMC/Ext/Blend/Apply", []));
  }

  const ts =
    frame.timestampSec !== undefined && Number.isFinite(frame.timestampSec)
      ? Math.max(0, frame.timestampSec)
      : Math.max(0, fallbackTimestampSec);
  messages.push(encodeOscMessage("/VMC/Ext/T", [{ type: "f", value: ts }]));

  return encodeOscBundle(messages);
}

function clampRange(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return 0;
  if (val < min) return min;
  if (val > max) return max;
  return val;
}

/** Maps a `VmcAvatarFrame` into VTube Studio `InjectParameterDataRequest` parameter values. */
export function buildVtsParameterValues(frame: VmcAvatarFrame): VtsParameterValue[] {
  const params: VtsParameterValue[] = [];
  const seen = new Set<string>();
  const addParam = (id: string, value: number): void => {
    if (seen.has(id)) return;
    seen.add(id);
    params.push({ id, value });
  };

  if (frame.head) {
    addParam("FaceAngleX", clampRange(frame.head.yaw * RAD_TO_DEG, -VTS_MAX_FACE_ANGLE_DEG, VTS_MAX_FACE_ANGLE_DEG));
    addParam("FaceAngleY", clampRange(frame.head.pitch * RAD_TO_DEG, -VTS_MAX_FACE_ANGLE_DEG, VTS_MAX_FACE_ANGLE_DEG));
    addParam("FaceAngleZ", clampRange(frame.head.roll * RAD_TO_DEG, -VTS_MAX_FACE_ANGLE_DEG, VTS_MAX_FACE_ANGLE_DEG));
  }

  if (frame.blink !== undefined || frame.blinkLeft !== undefined) {
    const leftBlink = clampUnitWeight(frame.blinkLeft ?? frame.blink ?? 0);
    addParam("EyeOpenLeft", Number((1 - leftBlink).toFixed(4)));
  }
  if (frame.blink !== undefined || frame.blinkRight !== undefined) {
    const rightBlink = clampUnitWeight(frame.blinkRight ?? frame.blink ?? 0);
    addParam("EyeOpenRight", Number((1 - rightBlink).toFixed(4)));
  }

  if (frame.visemes) {
    let maxVowel = 0;
    for (const vowel of VMC_VOWEL_KEYS) {
      const w = frame.visemes[vowel];
      if (w !== undefined) {
        const clamped = clampUnitWeight(w);
        if (clamped > maxVowel) maxVowel = clamped;
        addParam(`Voice${vowel}`, clamped);
      }
    }
    addParam("MouthOpen", maxVowel);
  }

  if (frame.expressions) {
    for (const [name, weight] of Object.entries(frame.expressions)) {
      addParam(name, clampUnitWeight(weight));
    }
  }

  return params;
}
