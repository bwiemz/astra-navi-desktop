import { describe, expect, it } from "vitest";
import type { PerchDisplay, PerchRect } from "../src/shared/windowPerching.ts";
import {
  POINTER_CLEARANCE_PX,
  type StageReachGeometry,
  type WorkTarget,
} from "../src/shared/workPresence.ts";
import { balloonGoesBelow, placeForTarget } from "../src/shared/workPresenceGeometry.ts";

const STAGE = { width: 280, height: 430 };
const REACH: StageReachGeometry = {
  canvas: { width: 280, height: 430 },
  leftShoulder: { x: 100, y: 200 },
  rightShoulder: { x: 180, y: 200 },
  radiusPx: 120,
  shiftMaxPx: 30,
};
const MAIN: PerchDisplay = {
  id: "main",
  workArea: { x: 0, y: 0, width: 1600, height: 900 },
  scaleFactor: 1,
  primary: true,
};
const LEFT: PerchDisplay = {
  id: "left",
  workArea: { x: -1280, y: 40, width: 1280, height: 984 },
  scaleFactor: 1,
  primary: false,
};
const TINY: PerchDisplay = {
  id: "tiny",
  workArea: { x: 0, y: 0, width: 200, height: 300 },
  scaleFactor: 1,
  primary: true,
};

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function place(
  target: Partial<WorkTarget> & Pick<WorkTarget, "kind" | "windowRect">,
  displays = [MAIN],
) {
  return placeForTarget({
    target: { targetId: "t1", ...target },
    stageSize: STAGE,
    reach: REACH,
    displays,
  });
}

function inside(rect: PerchRect, area: PerchRect): boolean {
  return (
    rect.x >= area.x &&
    rect.y >= area.y &&
    rect.x + rect.width <= area.x + area.width &&
    rect.y + rect.height <= area.y + area.height
  );
}

function overlaps(a: PerchRect, b: PerchRect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

const KCALC_WINDOW = { x: 500, y: 200, width: 400, height: 520 };
const SIX = { x: 696, y: 498, width: 99, height: 55 };

describe("press", () => {
  it("places her for the KCalc Six button inside the work area, hand within reach", () => {
    const placed = place({ kind: "press", windowRect: KCALC_WINDOW, elementRect: SIX });
    expect(placed).not.toBeNull();
    if (placed === null || placed.handTarget === null) throw new Error("expected a placement");
    expect(inside(placed.stageRect, MAIN.workArea)).toBe(true);
    const shoulder = REACH[placed.side === "right" ? "rightShoulder" : "leftShoulder"];
    const reachPx = Math.hypot(placed.handTarget.x - shoulder.x, placed.handTarget.y - shoulder.y);
    expect(reachPx).toBeLessThanOrEqual(REACH.radiusPx);
    // Canvas px relative to the stage: raised by min(6, 55 / 4) = 6 px above the centre.
    expect(placed.handTarget.x + placed.stageRect.x).toBeCloseTo(745.5, 6);
    expect(placed.handTarget.y + placed.stageRect.y).toBeCloseTo(525.5 - 6, 6);
    expect(placed.modelShiftPx).toBe(0);
  });

  it("puts the stage to the left (side right) for a target near the right screen edge", () => {
    const placed = place({
      kind: "press",
      windowRect: { x: 1300, y: 100, width: 300, height: 400 },
      elementRect: { x: 1540, y: 300, width: 40, height: 20 },
    });
    expect(placed?.side).toBe("right");
    expect(placed?.stageRect.x).toBeLessThan(1540);
    expect(placed && inside(placed.stageRect, MAIN.workArea)).toBe(true);
  });

  it("uses the left shoulder (side left) for a target near the left screen edge", () => {
    const placed = place({
      kind: "press",
      windowRect: { x: 0, y: 100, width: 300, height: 400 },
      elementRect: { x: 20, y: 300, width: 40, height: 20 },
    });
    expect(placed?.side).toBe("left");
  });

  it("raises the hand by a quarter of a short element", () => {
    const placed = place({
      kind: "press",
      windowRect: KCALC_WINDOW,
      elementRect: { x: 600, y: 400, width: 40, height: 8 },
    });
    expect(placed?.handTarget?.y).toBeDefined();
    if (!placed?.handTarget) throw new Error("expected a hand target");
    expect(placed.handTarget.y + placed.stageRect.y).toBeCloseTo(404 - 2, 6);
  });

  it("is rejected when no side can reach (hand clamped away from both shoulders)", () => {
    const placed = place({
      kind: "press",
      windowRect: { x: 0, y: 0, width: 400, height: 400 },
      elementRect: { x: 10, y: 10, width: 10, height: 10 },
    });
    // The stage cannot get its shoulder within reach of a corner target: both sides fail or one passes,
    // but a passing side must always be within the radius.
    if (placed?.handTarget) {
      const shoulder = REACH[placed.side === "right" ? "rightShoulder" : "leftShoulder"];
      expect(
        Math.hypot(placed.handTarget.x - shoulder.x, placed.handTarget.y - shoulder.y),
      ).toBeLessThanOrEqual(REACH.radiusPx);
    }
    const none = placeForTarget({
      target: {
        targetId: "t",
        kind: "press",
        windowRect: { x: 0, y: 0, width: 400, height: 400 },
        elementRect: { x: 10, y: 10, width: 10, height: 10 },
      },
      stageSize: STAGE,
      reach: { ...REACH, radiusPx: 20 },
      displays: [MAIN],
    });
    expect(none).toBeNull();
  });

  it.each([Number.NaN, 0, -5, Number.POSITIVE_INFINITY])(
    "a radius of %s means nothing can reach: null",
    (radiusPx) => {
      const placed = placeForTarget({
        target: { targetId: "t", kind: "press", windowRect: KCALC_WINDOW, elementRect: SIX },
        stageSize: STAGE,
        reach: { ...REACH, radiusPx },
        displays: [MAIN],
      });
      // Infinity is not finite either: it is not trusted.
      expect(placed).toBeNull();
    },
  );

  it("a consistent 2x canvas gives the same stage rect and side, and a 2x hand target", () => {
    const target = {
      targetId: "t",
      kind: "press",
      windowRect: KCALC_WINDOW,
      elementRect: SIX,
    } as const;
    const doubled = placeForTarget({
      target,
      stageSize: STAGE,
      reach: {
        canvas: { width: 560, height: 860 },
        leftShoulder: { x: 200, y: 400 },
        rightShoulder: { x: 360, y: 400 },
        radiusPx: 240,
        shiftMaxPx: 30,
      },
      displays: [MAIN],
    });
    const reference = place({ kind: "press", windowRect: KCALC_WINDOW, elementRect: SIX });
    if (!doubled?.handTarget || !reference?.handTarget) throw new Error("expected placements");
    expect(doubled.stageRect).toEqual(reference.stageRect);
    expect(doubled.side).toBe(reference.side);
    expect(doubled.handTarget.x).toBeCloseTo(reference.handTarget.x * 2, 9);
    expect(doubled.handTarget.y).toBeCloseTo(reference.handTarget.y * 2, 9);
    expect(doubled.modelShiftPx).toBe(0);
  });

  it("prefers the side that covers the window least even if the other has more room", () => {
    // Button near the window's right edge: the stage to its left (side right) sits over the
    // window, the stage to its right (side left) sits mostly outside it, though room is larger left.
    const placed = place({
      kind: "press",
      windowRect: { x: 400, y: 100, width: 800, height: 600 },
      elementRect: { x: 1120, y: 300, width: 40, height: 20 },
    });
    expect(placed?.side).toBe("left");
  });

  it("without an element rect is placed and played like type", () => {
    const press = place({ kind: "press", windowRect: KCALC_WINDOW });
    const type = place({ kind: "type", windowRect: KCALC_WINDOW });
    expect(press).toEqual(type);
    expect(press?.handTarget).toBeNull();
  });
});

describe("pointer", () => {
  it("keeps the click point outside her window by the clearance, on the reaching side", () => {
    const click = { x: 800, y: 450 };
    const placed = place({ kind: "pointer", windowRect: KCALC_WINDOW, clickPoint: click });
    if (placed === null) throw new Error("expected a placement");
    const { stageRect } = placed;
    if (placed.side === "right") {
      expect(click.x - (stageRect.x + stageRect.width)).toBeGreaterThanOrEqual(
        POINTER_CLEARANCE_PX,
      );
      expect(placed.modelShiftPx).toBe(REACH.shiftMaxPx);
      expect(placed.handTarget).toEqual({ x: STAGE.width - 4, y: REACH.rightShoulder.y });
    } else {
      expect(stageRect.x - click.x).toBeGreaterThanOrEqual(POINTER_CLEARANCE_PX);
      expect(placed.modelShiftPx).toBe(-REACH.shiftMaxPx);
      expect(placed.handTarget).toEqual({ x: 4, y: REACH.leftShoulder.y });
    }
    // Vertically centred on the reaching shoulder.
    const shoulderY = REACH[placed.side === "right" ? "rightShoulder" : "leftShoulder"].y;
    expect(stageRect.y + shoulderY).toBeCloseTo(click.y, 6);
  });

  it("RB48: the hand lands on the click point when the clamp moved her window off the shoulder", () => {
    const click = { x: 800, y: 60 };
    const placed = place({ kind: "pointer", windowRect: KCALC_WINDOW, clickPoint: click });
    if (placed === null || placed.handTarget === null) throw new Error("expected a placement");
    expect(placed.stageRect.y).toBe(MAIN.workArea.y);
    const sy = REACH.canvas.height / STAGE.height;
    expect(placed.handTarget.y * sy).toBeCloseTo(click.y - placed.stageRect.y, 0);
    expect(Math.abs(placed.handTarget.y - REACH.rightShoulder.y)).toBeGreaterThan(50);
  });

  it("RB48: whole-pixel rects keep the clearance for fractional click points, even after rounding", () => {
    for (const x of [1000.4, 1000.6, 1000.0001, 700.5]) {
      for (const clickX of [x, MAIN.workArea.width - x]) {
        const click = { x: clickX, y: 450.3 };
        const placed = place({ kind: "pointer", windowRect: KCALC_WINDOW, clickPoint: click });
        if (placed === null) throw new Error("expected a placement");
        const { stageRect, side } = placed;
        expect(Number.isInteger(stageRect.x), `x ${clickX}`).toBe(true);
        expect(Number.isInteger(stageRect.y), `y ${clickX}`).toBe(true);
        const distance = (rectX: number): number =>
          side === "right" ? click.x - (rectX + stageRect.width) : rectX - click.x;
        expect(distance(stageRect.x), `side ${side} ${clickX}`).toBeGreaterThanOrEqual(
          POINTER_CLEARANCE_PX,
        );
        // The engine rounds the position it applies: that must not eat the clearance.
        expect(distance(Math.round(stageRect.x))).toBeGreaterThanOrEqual(POINTER_CLEARANCE_PX);
      }
    }
  });

  it("tries the other side when clamping would put the click inside the rect", () => {
    // Click in the top-left corner: the left-hand stage cannot fit, so the stage goes right of it.
    const click = { x: 5, y: 450 };
    const placed = place({
      kind: "pointer",
      windowRect: { x: 0, y: 300, width: 300, height: 300 },
      clickPoint: click,
    });
    expect(placed?.side).toBe("left");
    expect(placed && placed.stageRect.x - click.x).toBeGreaterThanOrEqual(POINTER_CLEARANCE_PX);
  });

  it("is null when neither side can keep the click clear", () => {
    const narrow: PerchDisplay = { ...MAIN, workArea: { x: 0, y: 0, width: 290, height: 900 } };
    const placed = place(
      {
        kind: "pointer",
        windowRect: { x: 0, y: 0, width: 290, height: 900 },
        clickPoint: { x: 145, y: 450 },
      },
      [narrow],
    );
    expect(placed).toBeNull();
  });

  it("without a click point is placed beside the window like type", () => {
    expect(place({ kind: "pointer", windowRect: KCALC_WINDOW })).toEqual(
      place({ kind: "type", windowRect: KCALC_WINDOW }),
    );
  });

  it("fuzz: 2,000 seeded clicks keep clearance and stay inside one work area", () => {
    const random = mulberry32(0xa57ac0de);
    const displays = [MAIN, LEFT];
    let placedCount = 0;
    for (let i = 0; i < 2000; i += 1) {
      const display = displays[Math.floor(random() * displays.length)] ?? MAIN;
      const area = display.workArea;
      const click = {
        x: area.x + random() * area.width,
        y: area.y + random() * area.height,
      };
      const windowRect = {
        x: click.x - random() * 600,
        y: click.y - random() * 500,
        width: 100 + random() * 900,
        height: 100 + random() * 700,
      };
      const placed = place({ kind: "pointer", windowRect, clickPoint: click }, displays);
      if (placed === null) continue;
      placedCount += 1;
      const { stageRect } = placed;
      const clearance = Math.max(
        stageRect.x - click.x,
        click.x - (stageRect.x + stageRect.width),
        stageRect.y - click.y,
        click.y - (stageRect.y + stageRect.height),
      );
      expect(clearance, `case ${i}`).toBeGreaterThanOrEqual(POINTER_CLEARANCE_PX);
      expect(
        displays.some((d) => inside(stageRect, d.workArea)),
        `case ${i}`,
      ).toBe(true);
    }
    expect(placedCount).toBeGreaterThan(1500);
  });
});

describe("type, window and datapad", () => {
  it.each(["type", "window", "datapad"] as const)(
    "%s stands outside a window with room",
    (kind) => {
      const windowRect = { x: 600, y: 100, width: 400, height: 600 };
      const placed = place({ kind, windowRect });
      if (placed === null) throw new Error("expected a placement");
      expect(overlaps(placed.stageRect, windowRect)).toBe(false);
      expect(placed.handTarget).toBeNull();
      expect(inside(placed.stageRect, MAIN.workArea)).toBe(true);
      // Vertically centred on the window's upper third.
      expect(placed.stageRect.y + STAGE.height / 2).toBeCloseTo(100 + 600 / 3, 6);
    },
  );

  it("overlaps the nearer edge by at most 40% of her width when the display is tight", () => {
    // Room outside the window: 180 px on the left, 20 on the right of a 1600 wide display.
    const windowRect = { x: 180, y: 50, width: 1400, height: 800 };
    const placed = place({ kind: "type", windowRect });
    if (placed === null) throw new Error("expected a placement");
    const overlap =
      Math.min(placed.stageRect.x + STAGE.width, windowRect.x + windowRect.width) -
      Math.max(placed.stageRect.x, windowRect.x);
    expect(overlap).toBeLessThanOrEqual(STAGE.width * 0.4);
    expect(inside(placed.stageRect, MAIN.workArea)).toBe(true);
  });

  it("on a fully maximised window stays inside the display at its nearer edge", () => {
    const placed = place({ kind: "type", windowRect: { ...MAIN.workArea } });
    if (placed === null) throw new Error("expected a placement");
    expect(inside(placed.stageRect, MAIN.workArea)).toBe(true);
    expect(placed.handTarget).toBeNull();
  });
});

describe("look", () => {
  it("never intersects the window", () => {
    const random = mulberry32(7);
    let placedCount = 0;
    for (let i = 0; i < 1000; i += 1) {
      const windowRect = {
        x: random() * 1500,
        y: random() * 700,
        width: 50 + random() * 1000,
        height: 50 + random() * 700,
      };
      const placed = place({ kind: "look", windowRect });
      if (placed === null) continue;
      placedCount += 1;
      expect(overlaps(placed.stageRect, windowRect), `case ${i}`).toBe(false);
      expect(inside(placed.stageRect, MAIN.workArea)).toBe(true);
    }
    expect(placedCount).toBeGreaterThan(100);
  });

  it("is null when she cannot avoid the window", () => {
    expect(place({ kind: "look", windowRect: { ...MAIN.workArea } })).toBeNull();
  });
});

describe("lookDir", () => {
  it("points from the canvas centre to the target, components within -1..1", () => {
    const placed = place({
      kind: "type",
      windowRect: { x: 600, y: 100, width: 400, height: 600 },
    });
    if (placed === null) throw new Error("expected a placement");
    expect(placed.side).toBe("right");
    expect(placed.lookDir.dx).toBeGreaterThan(0);
    expect(Math.hypot(placed.lookDir.dx, placed.lookDir.dy)).toBeCloseTo(1, 6);
  });
});

describe("displays", () => {
  it("is null when the stage does not fit the display at all", () => {
    expect(
      place({ kind: "window", windowRect: { x: 10, y: 10, width: 100, height: 100 } }, [TINY]),
    ).toBeNull();
  });

  it("picks the display whose work area contains the target (one at negative x)", () => {
    const placed = place(
      { kind: "type", windowRect: { x: -900, y: 100, width: 400, height: 500 } },
      [MAIN, LEFT],
    );
    expect(placed && inside(placed.stageRect, LEFT.workArea)).toBe(true);
  });

  it("uses the nearest work area for a target just off every display", () => {
    const placed = place(
      { kind: "type", windowRect: { x: 1590, y: 1000, width: 40, height: 40 } },
      [MAIN, LEFT],
    );
    expect(placed && inside(placed.stageRect, MAIN.workArea)).toBe(true);
    const farLeft = place(
      { kind: "type", windowRect: { x: -1500, y: 500, width: 40, height: 40 } },
      [MAIN, LEFT],
    );
    expect(farLeft && inside(farLeft.stageRect, LEFT.workArea)).toBe(true);
  });

  it("is null with no displays", () => {
    expect(place({ kind: "type", windowRect: KCALC_WINDOW }, [])).toBeNull();
  });
});

describe("untrusted numbers", () => {
  it("returns null, never a NaN rect, for non-finite input", () => {
    const bad = [Number.NaN, Number.POSITIVE_INFINITY];
    for (const value of bad) {
      expect(place({ kind: "type", windowRect: { ...KCALC_WINDOW, x: value } })).toBeNull();
      expect(
        place({ kind: "press", windowRect: KCALC_WINDOW, elementRect: { ...SIX, y: value } }),
      ).toBeNull();
      expect(
        place({ kind: "pointer", windowRect: KCALC_WINDOW, clickPoint: { x: value, y: 1 } }),
      ).toBeNull();
      expect(
        placeForTarget({
          target: { targetId: "t", kind: "type", windowRect: KCALC_WINDOW },
          stageSize: { width: value, height: 430 },
          reach: REACH,
          displays: [MAIN],
        }),
      ).toBeNull();
      expect(
        place({ kind: "type", windowRect: KCALC_WINDOW }, [
          { ...MAIN, workArea: { ...MAIN.workArea, width: value } },
        ]),
      ).toBeNull();
      expect(
        placeForTarget({
          target: { targetId: "t", kind: "type", windowRect: KCALC_WINDOW },
          stageSize: STAGE,
          reach: { ...REACH, rightShoulder: { x: value, y: 0 } },
          displays: [MAIN],
        }),
      ).toBeNull();
    }
  });

  it("is deterministic", () => {
    const a = place({ kind: "press", windowRect: KCALC_WINDOW, elementRect: SIX });
    const b = place({ kind: "press", windowRect: KCALC_WINDOW, elementRect: SIX });
    expect(a).toEqual(b);
  });
});

describe("where her balloon opens at a work spot (RB45)", () => {
  const AREA: PerchRect = { x: 0, y: 0, width: 1600, height: 900 };
  const GROWN = { width: 440, height: 820 };
  const at = (y: number): PerchRect => ({ x: 800, y, width: 280, height: 430 });

  it("opens above at a spot near the bottom, where the grown window fits above her", () => {
    expect(balloonGoesBelow(at(470), GROWN, AREA)).toBe(false);
  });

  it("opens below near the top when there is room below her", () => {
    // Above, the top clamp would push her down 350 px; below, the window fits.
    expect(balloonGoesBelow(at(40), GROWN, AREA)).toBe(true);
  });

  it("when neither side fits, the side that moves her less wins", () => {
    // Above pushes her down 190 px, below pushes her up 120 px.
    expect(balloonGoesBelow(at(200), GROWN, AREA)).toBe(true);
    // Above pushes her down 90 px, below pushes her up 220 px.
    expect(balloonGoesBelow(at(300), GROWN, AREA)).toBe(false);
  });

  it("an exact tie goes above", () => {
    // Both ways she moves 155 px.
    expect(balloonGoesBelow(at(235), GROWN, AREA)).toBe(false);
    // Both ways she moves 0 px.
    const tall: PerchRect = { ...AREA, height: 2000 };
    expect(balloonGoesBelow(at(500), GROWN, tall)).toBe(false);
  });

  it("opens above when the grown window is no taller than her stage", () => {
    expect(balloonGoesBelow(at(40), STAGE, AREA)).toBe(false);
    // The work area caps the grown height: no taller than her stage either.
    expect(balloonGoesBelow(at(0), GROWN, { ...AREA, height: 430 })).toBe(false);
  });

  const nearTheTop: [
    string,
    Pick<WorkTarget, "kind" | "windowRect" | "elementRect" | "clickPoint">,
  ][] = [
    [
      "press",
      {
        kind: "press",
        windowRect: { x: 500, y: 0, width: 400, height: 300 },
        elementRect: { x: 696, y: 150, width: 99, height: 55 },
      },
    ],
    [
      "pointer",
      {
        kind: "pointer",
        windowRect: { x: 500, y: 0, width: 400, height: 300 },
        clickPoint: { x: 700, y: 100 },
      },
    ],
    ["beside a window", { kind: "type", windowRect: { x: 500, y: 0, width: 400, height: 300 } }],
  ];

  for (const [kind, target] of nearTheTop) {
    it(`${kind}: placeForTarget says below near the top with a grown size, above without`, () => {
      const input = {
        target: { targetId: "t1", ...target },
        stageSize: STAGE,
        reach: REACH,
        displays: [MAIN],
      };
      const grown = placeForTarget({ ...input, grownSize: GROWN });
      if (grown === null) throw new Error("expected a placement");
      expect(grown.balloonBelow).toBe(balloonGoesBelow(grown.stageRect, GROWN, MAIN.workArea));
      expect(grown.balloonBelow).toBe(true);
      expect(placeForTarget(input)?.balloonBelow).toBe(false);
    });
  }

  it("placeForTarget says above for the KCalc Six button, low enough to grow upward", () => {
    const placed = placeForTarget({
      target: { targetId: "t1", kind: "press", windowRect: KCALC_WINDOW, elementRect: SIX },
      stageSize: STAGE,
      reach: REACH,
      displays: [MAIN],
      grownSize: GROWN,
    });
    expect(placed?.balloonBelow).toBe(false);
  });
});
