import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clampRectToWorkAreas,
  computeSnappedDrawerRect,
  DEFAULT_MAGNETIC_CHAT_CONFIG,
  deserializeMagneticChatState,
  detectMagneticSnapZone,
  evaluatePullToDetach,
  MagneticChatController,
  serializeMagneticChatState,
  type MagneticRect,
  type MagneticWorkArea,
} from "../src/renderer/src/magneticChat.ts";

const ROOT = resolve(import.meta.dirname, "..");

const SINGLE_1080P: readonly MagneticWorkArea[] = [
  { id: "primary", x: 0, y: 0, width: 1920, height: 1080, primary: true },
];

const DUAL_MONITORS: readonly MagneticWorkArea[] = [
  { id: "left-mon", x: -1920, y: 0, width: 1920, height: 1080, primary: false },
  { id: "primary", x: 0, y: 0, width: 1920, height: 1080, primary: true },
];

const CENTER_STAGE: MagneticRect = { x: 800, y: 300, width: 320, height: 480 };

describe("Magnetic Snap-and-Detach Chat Geometry (pure zero-DOM module)", () => {
  it("contains zero DOM globals, Node builtins, or unsafe HTML sinks", () => {
    const src = readFileSync(join(ROOT, "src/renderer/src/magneticChat.ts"), "utf8");
    expect(src).not.toMatch(/\b(?:window|document|HTMLElement|innerHTML|outerHTML)\b/);
    expect(src).not.toMatch(/from\s+["']node:/);
  });

  it("computes flush snapped placements on all 4 stage edges (left, right, top, bottom) with corner alignment", () => {
    const size = { width: 340, height: 400 };
    const gap = DEFAULT_MAGNETIC_CHAT_CONFIG.edgeGapPx;

    const leftEnd = computeSnappedDrawerRect(CENTER_STAGE, size, "left", "end", 0, SINGLE_1080P);
    expect(leftEnd.edge).toBe("left");
    expect(leftEnd.flipped).toBe(false);
    expect(leftEnd.rect).toEqual({
      x: CENTER_STAGE.x - gap - size.width,
      y: CENTER_STAGE.y + CENTER_STAGE.height - size.height,
      width: size.width,
      height: size.height,
    });

    const rightStart = computeSnappedDrawerRect(CENTER_STAGE, size, "right", "start", 0, SINGLE_1080P);
    expect(rightStart.edge).toBe("right");
    expect(rightStart.rect).toEqual({
      x: CENTER_STAGE.x + CENTER_STAGE.width + gap,
      y: CENTER_STAGE.y,
      width: size.width,
      height: size.height,
    });

    const topCenter = computeSnappedDrawerRect(CENTER_STAGE, { width: 300, height: 220 }, "top", "center", 0, SINGLE_1080P);
    expect(topCenter.edge).toBe("top");
    expect(topCenter.rect).toEqual({
      x: CENTER_STAGE.x + (CENTER_STAGE.width - 300) / 2,
      y: CENTER_STAGE.y - gap - 220,
      width: 300,
      height: 220,
    });

    const bottomStart = computeSnappedDrawerRect(CENTER_STAGE, { width: 300, height: 220 }, "bottom", "start", 0, SINGLE_1080P);
    expect(bottomStart.edge).toBe("bottom");
    expect(bottomStart.rect).toEqual({
      x: CENTER_STAGE.x,
      y: CENTER_STAGE.y + CENTER_STAGE.height + gap,
      width: 300,
      height: 220,
    });
  });

  it("auto-flips to the opposite edge when the requested edge is blocked by a display border", () => {
    const rightDockedStage: MagneticRect = { x: 1580, y: 580, width: 320, height: 480 };
    const placed = computeSnappedDrawerRect(
      rightDockedStage,
      { width: 340, height: 420 },
      "right",
      "end",
      0,
      SINGLE_1080P,
    );
    expect(placed.edge).toBe("left");
    expect(placed.flipped).toBe(true);
    expect(placed.rect.x + placed.rect.width).toBeLessThanOrEqual(rightDockedStage.x);
  });

  it("applies snap hysteresis cleanly: tighter enter threshold vs wider exit threshold", () => {
    const cfg = { snapEnterPx: 24, snapExitPx: 46, edgeGapPx: 12 };
    // Stage left target right edge = 800 - 12 = 788.
    // Drawer right edge at 752 -> distance = 36px (between enter=24 and exit=46).
    const drawerAt36: MagneticRect = { x: 752 - 340, y: 340, width: 340, height: 400 };

    // Approaching from detached (no current candidate): 36px > 24px -> does NOT snap yet
    expect(detectMagneticSnapZone(drawerAt36, CENTER_STAGE, null, cfg)).toBeNull();

    // Already targeting "left": 36px <= 46px -> HOLDS snap zone without chatter!
    const held = detectMagneticSnapZone(drawerAt36, CENTER_STAGE, "left", cfg);
    expect(held?.edge).toBe("left");
    expect(held?.distancePx).toBe(36);

    // Moving past exit threshold (52px > 46px) -> cleanly exits snap zone
    const drawerAt52: MagneticRect = { x: 736 - 340, y: 340, width: 340, height: 400 };
    expect(detectMagneticSnapZone(drawerAt52, CENTER_STAGE, "left", cfg)).toBeNull();

    // Zero perpendicular overlap (far below stage) -> NEVER falsely snaps to left edge
    const drawerFarBelow: MagneticRect = { x: 780 - 340, y: 950, width: 340, height: 200 };
    expect(detectMagneticSnapZone(drawerFarBelow, CENTER_STAGE, null, cfg)).toBeNull();
  });

  it("evaluates pull-to-detach distance and flick velocity while rejecting inward push and micro-jitter", () => {
    // Slow pull below distance threshold stays snapped
    expect(evaluatePullToDetach("left", -25, 0, -100, 0).detach).toBe(false);

    // Inward push toward stage NEVER detaches
    expect(evaluatePullToDetach("left", 120, 0, 1500, 0).detach).toBe(false);

    // Outward pull exceeding distance threshold detaches by "distance"
    const byDistance = evaluatePullToDetach("left", -50, 0, -120, 0);
    expect(byDistance.detach).toBe(true);
    expect(byDistance.reason).toBe("distance");

    // Fast outward flick exceeding velocity threshold (with >= minDistance) detaches by "velocity"
    const byVelocity = evaluatePullToDetach("right", 18, 0, 900, 0);
    expect(byVelocity.detach).toBe(true);
    expect(byVelocity.reason).toBe("velocity");

    // Tiny 3px velocity spike below minDistance deadzone does NOT accidentally detach
    expect(evaluatePullToDetach("right", 3, 0, 2000, 0).detach).toBe(false);
  });

  it("clamps multi-monitor coordinates (including negative left monitor) and recovers stranded offscreen bounds", () => {
    // Negative-coordinate left monitor works natively
    const leftMonClamp = clampRectToWorkAreas(
      { x: -1950, y: -20, width: 340, height: 400 },
      DUAL_MONITORS,
      10,
    );
    expect(leftMonClamp.displayId).toBe("left-mon");
    expect(leftMonClamp.rect.x).toBe(-1910);
    expect(leftMonClamp.rect.y).toBe(10);
    expect(leftMonClamp.clamped).toBe(true);

    // Stranded way off an unplugged monitor -> recovers cleanly onto primary display
    const stranded = clampRectToWorkAreas(
      { x: 4500, y: 300, width: 340, height: 400 },
      SINGLE_1080P,
      8,
    );
    expect(stranded.displayId).toBe("primary");
    expect(stranded.recoveredFromOffscreen).toBe(true);
    expect(stranded.rect.x).toBe(1920 - 8 - 340);

    // Oversized drawer larger than work area shrinks safely inside bounds
    const tinyDisplay: readonly MagneticWorkArea[] = [
      { id: "mini", x: 0, y: 0, width: 300, height: 240, primary: true },
    ];
    const shrunk = clampRectToWorkAreas({ x: 0, y: 0, width: 500, height: 600 }, tinyDisplay, 8);
    expect(shrunk.rect.width).toBe(284);
    expect(shrunk.rect.height).toBe(224);
  });

  it("runs full MagneticChatController lifecycle: slide while docked, flick-detach, free drag, magnetic re-snap, and stage follow", () => {
    const ctrl = new MagneticChatController({
      stageBounds: CENTER_STAGE,
      drawerSize: { width: 340, height: 400 },
      workAreas: DUAL_MONITORS,
      initialEdge: "left",
      initialCornerAlign: "end",
    });

    const initial = ctrl.snapshot();
    expect(initial.mode).toBe("snapped");
    expect(initial.snappedEdge).toBe("left");

    // 1. Begin drag & slide vertically along docked left edge without exceeding outward pull
    ctrl.beginDrag(500, 500, 1000);
    const slid = ctrl.updateDrag(492, 420, 1100, CENTER_STAGE, DUAL_MONITORS);
    expect(slid.justDetached).toBe(false);
    expect(slid.state.mode).toBe("snapped");
    expect(slid.state.cornerAlign).toBe("start"); // aligned flush with top of stage!

    // 2. Pull firmly left (> 44px) -> detaches smoothly into free-float mode
    const detached = ctrl.updateDrag(420, 420, 1250, CENTER_STAGE, DUAL_MONITORS);
    expect(detached.justDetached).toBe(true);
    expect(detached.detachReason).toBe("distance");
    expect(detached.state.mode).toBe("detached");
    expect(detached.state.snappedEdge).toBeNull();

    // Release far from stage -> stays detached
    const endDetached = ctrl.endDrag(CENTER_STAGE, DUAL_MONITORS);
    expect(endDetached.justSnapped).toBe(false);
    expect(endDetached.state.mode).toBe("detached");

    // Moving stage while detached does NOT drag the independent chat drawer along
    const detachedBeforeStageMove = ctrl.snapshot().drawerBounds;
    const movedStage: MagneticRect = { x: 900, y: 320, width: 320, height: 480 };
    const afterStageMoveDetached = ctrl.onStageMoved(movedStage, DUAL_MONITORS);
    expect(afterStageMoveDetached.drawerBounds).toEqual(detachedBeforeStageMove);

    // 3. Drag detached drawer into the RIGHT snap zone of movedStage -> preview activates -> release snaps!
    const cur = ctrl.snapshot().drawerBounds;
    const targetRightX = movedStage.x + movedStage.width + DEFAULT_MAGNETIC_CHAT_CONFIG.edgeGapPx + 10;
    ctrl.beginDrag(cur.x + 20, cur.y + 20, 2000);
    const approaching = ctrl.updateDrag(
      targetRightX + 20,
      movedStage.y + 40,
      2200,
      movedStage,
      DUAL_MONITORS,
    );
    expect(approaching.state.previewEdge).toBe("right");

    const snapped = ctrl.endDrag(movedStage, DUAL_MONITORS);
    expect(snapped.justSnapped).toBe(true);
    expect(snapped.state.mode).toBe("snapped");
    expect(snapped.state.snappedEdge).toBe("right");

    // 4. Stage moves while snapped -> drawer tracks stage seamlessly!
    const nextStage: MagneticRect = { x: 500, y: 200, width: 320, height: 480 };
    const followed = ctrl.onStageMoved(nextStage, DUAL_MONITORS);
    expect(followed.mode).toBe("snapped");
    expect(followed.drawerBounds.x).toBe(
      nextStage.x + nextStage.width + DEFAULT_MAGNETIC_CHAT_CONFIG.edgeGapPx,
    );
  });

  it("round-trips serialized state cleanly and rejects corrupted/hostile payloads fail-closed", () => {
    const ctrl = new MagneticChatController({
      stageBounds: CENTER_STAGE,
      drawerSize: { width: 340, height: 400 },
      workAreas: SINGLE_1080P,
      initialEdge: "bottom",
      initialCornerAlign: "center",
    });
    const serialized = serializeMagneticChatState(ctrl.snapshot());
    const json = JSON.stringify(serialized);
    const restored = deserializeMagneticChatState(json);
    expect(restored).toEqual(serialized);

    const restoredCtrl = new MagneticChatController({
      stageBounds: CENTER_STAGE,
      workAreas: SINGLE_1080P,
      restored,
    });
    expect(restoredCtrl.snapshot().mode).toBe("snapped");
    expect(restoredCtrl.snapshot().snappedEdge).toBe("bottom");

    // Corrupted/hostile inputs must fail closed (null)
    expect(deserializeMagneticChatState("{not-json")).toBeNull();
    expect(deserializeMagneticChatState({ version: 2, mode: "detached" })).toBeNull();
    expect(
      deserializeMagneticChatState({
        version: 1,
        mode: "snapped",
        snappedEdge: null,
        cornerAlign: "end",
        offsetAlongEdge: 0,
        drawerBounds: { x: 0, y: 0, width: 300, height: 300 },
        displayId: null,
      }),
    ).toBeNull();
    expect(
      deserializeMagneticChatState({
        version: 1,
        mode: "detached",
        snappedEdge: null,
        cornerAlign: "end",
        offsetAlongEdge: 0,
        drawerBounds: { x: Number.NaN, y: 0, width: 300, height: 300 },
        displayId: null,
      }),
    ).toBeNull();
    expect(
      deserializeMagneticChatState({
        version: 1,
        mode: "detached",
        snappedEdge: null,
        cornerAlign: "end",
        offsetAlongEdge: 0,
        drawerBounds: { x: 0, y: 0, width: -10, height: 300 },
        displayId: null,
      }),
    ).toBeNull();
  });
});
