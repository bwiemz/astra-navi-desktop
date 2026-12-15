import { describe, expect, it } from "vitest";
import {
  OculesicsGazeController,
  type OculesicsGazeFrame,
} from "../src/renderer/src/oculesicsGaze.ts";

/**
 * While another gaze holds her eyes (the stage's layered gaze, RB32: her reaching hand, him while
 * he speaks or types, a work look), oculesics adds no aim of its own: no thinking aversion,
 * rhetorical side-glance or shared-attention glance. Blinks, micro-saccades and nods go on.
 */

const DT = 1 / 60;

function stepFor(oculesics: OculesicsGazeController, seconds: number): OculesicsGazeFrame[] {
  const frames: OculesicsGazeFrame[] = [];
  for (let i = 0; i < Math.round(seconds / DT); i += 1) frames.push(oculesics.step(DT));
  return frames;
}

/** Her own aim, without the micro-saccades: where her eye and head springs point. */
function aim(frame: OculesicsGazeFrame): number {
  return Math.max(
    Math.abs(frame.eyeYawDeg - frame.microSaccadeYawDeg),
    Math.abs(frame.eyePitchDeg - frame.microSaccadePitchDeg),
    Math.abs(frame.headYawDeg),
    Math.abs(frame.headPitchDeg - frame.listeningNodDeg),
  );
}

describe("oculesics while another gaze holds her eyes", () => {
  it("adds no thinking aversion while held, and keeps blinking and micro-saccades", () => {
    const oculesics = new OculesicsGazeController({ seed: 1337 });
    oculesics.setGazeHeld(true);
    oculesics.setConversationState("thinking");
    const frames = stepFor(oculesics, 6);
    const settled = frames.slice(30);
    expect(Math.max(...settled.map(aim))).toBeLessThan(0.5);
    expect(settled.some((f) => Math.abs(f.microSaccadeYawDeg) > 0.1)).toBe(true);
    expect(Math.max(...frames.map((f) => f.blinkLeft))).toBeGreaterThan(0.5);
  });

  it("does not claim mutual gaze while held, which listening claims without a hold", () => {
    const free = new OculesicsGazeController({ seed: 5 });
    free.setConversationState("listening");
    expect(stepFor(free, 0.5).at(-1)?.mutualGazeLock).toBe(true);

    const held = new OculesicsGazeController({ seed: 5 });
    held.setGazeHeld(true);
    held.setConversationState("listening");
    expect(stepFor(held, 0.5).at(-1)?.mutualGazeLock).toBe(false);
  });

  it("keeps nodding while he speaks, though a glance comes while held", () => {
    const oculesics = new OculesicsGazeController({ seed: 9 });
    oculesics.setGazeHeld(true);
    oculesics.setConversationState("listening");
    oculesics.setSharedAttentionTarget({
      targetKind: "active_window",
      dx: 1,
      dy: 0,
      confidence: 0.8,
      holdSec: 3,
    });
    const frames = stepFor(oculesics, 2.5);
    expect(Math.max(...frames.map((f) => f.listeningNodDeg))).toBeGreaterThan(1);
  });

  it("averts again once released", () => {
    const oculesics = new OculesicsGazeController({ seed: 1337 });
    oculesics.setConversationState("thinking");
    oculesics.setGazeHeld(true);
    stepFor(oculesics, 1);
    oculesics.setGazeHeld(false);
    const last = stepFor(oculesics, 1.5).at(-1);
    if (!last) throw new Error("no frame");
    expect(last.headPitchDeg + last.eyePitchDeg).toBeGreaterThan(4);
  });

  it("drops a shared-attention glance that arrives while held, rather than saving it for later", () => {
    const oculesics = new OculesicsGazeController({ seed: 7 });
    oculesics.setGazeHeld(true);
    oculesics.setSharedAttentionTarget({
      targetKind: "active_window",
      dx: 1,
      dy: 0,
      confidence: 0.8,
      holdSec: 1.1,
    });
    const held = stepFor(oculesics, 1.5);
    expect(Math.max(...held.slice(30).map(aim))).toBeLessThan(0.5);
    oculesics.setGazeHeld(false);
    const after = stepFor(oculesics, 1);
    expect(Math.max(...after.map((f) => Math.abs(f.headYawDeg)))).toBeLessThan(0.5);
  });

  it("drops the rhetorical side-glance while she speaks and is held", () => {
    const oculesics = new OculesicsGazeController({ seed: 11 });
    oculesics.setGazeHeld(true);
    oculesics.setConversationState("speaking");
    // The side-glance comes 3.3-4.6 s into every 4.6 s cycle: two whole cycles.
    const frames = stepFor(oculesics, 9.2);
    expect(Math.max(...frames.slice(30).map(aim))).toBeLessThan(0.5);
  });

  it("still closes her eyes when asleep while held", () => {
    const oculesics = new OculesicsGazeController({ seed: 3 });
    oculesics.setGazeHeld(true);
    oculesics.setConversationState("asleep");
    const last = stepFor(oculesics, 1.5).at(-1);
    expect(last?.blinkLeft).toBe(1);
    expect(last?.headPitchDeg).toBeLessThan(-3);
  });
});
