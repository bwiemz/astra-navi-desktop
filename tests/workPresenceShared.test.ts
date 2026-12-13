import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/core/config.ts";
import { SettingsPatchSchema } from "../src/main/settingsSchema.ts";
import {
  parseStageReachGeometry,
  parseStageUiOpenState,
  parseWorkTarget,
} from "../src/shared/workPresence.ts";

const rect = { x: 10, y: 20, width: 300, height: 200 };

describe("parseWorkTarget", () => {
  it("accepts a full target and keeps exactly the known keys", () => {
    const parsed = parseWorkTarget({
      targetId: "t1",
      kind: "press",
      windowRect: rect,
      elementRect: { x: 1, y: 2, width: 3, height: 4 },
      clickPoint: { x: 5, y: 6 },
      title: "x",
    });
    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed ?? {})).toEqual([
      "targetId",
      "kind",
      "windowRect",
      "elementRect",
      "clickPoint",
    ]);
  });

  it("accepts a target without the optional parts", () => {
    const parsed = parseWorkTarget({ targetId: "t", kind: "look", windowRect: rect, extra: 1 });
    expect(parsed).toEqual({ targetId: "t", kind: "look", windowRect: rect });
  });

  it("drops unknown keys inside rects", () => {
    const parsed = parseWorkTarget({
      targetId: "t",
      kind: "type",
      windowRect: { ...rect, title: "secret" },
    });
    expect(parsed?.windowRect).toEqual(rect);
  });

  it("rejects bad input", () => {
    const ok = { targetId: "t", kind: "press", windowRect: rect };
    expect(parseWorkTarget(null)).toBeNull();
    expect(parseWorkTarget("x")).toBeNull();
    expect(parseWorkTarget({ ...ok, windowRect: { ...rect, x: Number.NaN } })).toBeNull();
    expect(parseWorkTarget({ ...ok, windowRect: { ...rect, width: -1 } })).toBeNull();
    expect(parseWorkTarget({ ...ok, windowRect: { ...rect, height: 0 } })).toBeNull();
    expect(parseWorkTarget({ ...ok, kind: "teleport" })).toBeNull();
    expect(parseWorkTarget({ ...ok, targetId: "a".repeat(65) })).toBeNull();
    expect(parseWorkTarget({ ...ok, targetId: 5 })).toBeNull();
    expect(parseWorkTarget({ kind: "press", windowRect: rect })).toBeNull();
    expect(parseWorkTarget({ targetId: "t", kind: "press" })).toBeNull();
    expect(parseWorkTarget({ ...ok, targetId: "a".repeat(64) })).not.toBeNull();
  });

  it("is strict about optional parts that are present but invalid", () => {
    const ok = { targetId: "t", kind: "press", windowRect: rect };
    expect(parseWorkTarget({ ...ok, elementRect: { x: 1, y: 1, width: 0, height: 1 } })).toBeNull();
    expect(parseWorkTarget({ ...ok, clickPoint: { x: Infinity, y: 1 } })).toBeNull();
    expect(parseWorkTarget({ ...ok, clickPoint: "x" })).toBeNull();
  });
});

describe("parseStageReachGeometry", () => {
  const good = {
    canvas: { width: 400, height: 600 },
    leftShoulder: { x: 100, y: 200 },
    rightShoulder: { x: 300, y: 200 },
    radiusPx: 150,
    shiftMaxPx: 60,
  };
  it("accepts good geometry and drops unknown keys", () => {
    expect(parseStageReachGeometry({ ...good, name: "m" })).toEqual(good);
  });
  it("rejects non-finite or malformed values", () => {
    expect(parseStageReachGeometry({ ...good, radiusPx: Number.NaN })).toBeNull();
    expect(parseStageReachGeometry({ ...good, shiftMaxPx: Infinity })).toBeNull();
    expect(parseStageReachGeometry({ ...good, canvas: { width: 0, height: 5 } })).toBeNull();
    expect(parseStageReachGeometry({ ...good, leftShoulder: undefined })).toBeNull();
    expect(parseStageReachGeometry(undefined)).toBeNull();
  });
});

describe("parseStageUiOpenState", () => {
  it("accepts booleans only", () => {
    expect(
      parseStageUiOpenState({ askOpen: true, logOpen: false, balloonOpen: true, x: 1 }),
    ).toEqual({ askOpen: true, logOpen: false, balloonOpen: true });
    expect(parseStageUiOpenState({ askOpen: 1, logOpen: false, balloonOpen: true })).toBeNull();
    expect(parseStageUiOpenState({ askOpen: true })).toBeNull();
    expect(parseStageUiOpenState(null)).toBeNull();
  });
});

describe("goWhereSheWorks setting", () => {
  it("defaults to true", () => {
    expect(ConfigSchema.parse({}).goWhereSheWorks).toBe(true);
  });
  it("is accepted by the settings patch schema", () => {
    expect(SettingsPatchSchema.safeParse({ goWhereSheWorks: false }).success).toBe(true);
    expect(SettingsPatchSchema.safeParse({ goWhereSheWorks: "no" }).success).toBe(false);
  });
});
