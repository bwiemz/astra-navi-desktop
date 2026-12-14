import { describe, expect, it } from "vitest";
import {
  cropFor,
  drawnSideOf,
  STAGE_BODY,
  STAGE_PAGE,
  stageModeFor,
  viewBoundsFor,
} from "../src/shared/stageCrop.ts";

describe("stage crop geometry", () => {
  it("crops every layout with her body at the drawn corner", () => {
    expect(cropFor({ width: 280, height: 430 }, "bottom")).toEqual({
      x: 480,
      y: 390,
      width: 280,
      height: 430,
    });
    expect(cropFor({ width: 280, height: 430 }, "top")).toEqual({
      x: 480,
      y: 390,
      width: 280,
      height: 430,
    });
    expect(cropFor({ width: 440, height: 820 }, "bottom")).toEqual({
      x: 320,
      y: 0,
      width: 440,
      height: 820,
    });
    expect(cropFor({ width: 440, height: 820 }, "top")).toEqual({
      x: 320,
      y: 390,
      width: 440,
      height: 820,
    });
    expect(cropFor({ width: 760, height: 820 }, "bottom")).toEqual({
      x: 0,
      y: 0,
      width: 760,
      height: 820,
    });
    expect(cropFor({ width: 760, height: 820 }, "top")).toEqual({
      x: 0,
      y: 390,
      width: 760,
      height: 820,
    });
  });

  it("keeps her body at the corner on a short screen (fitted sizes)", () => {
    expect(cropFor({ width: 440, height: 800 }, "bottom")).toEqual({
      x: 320,
      y: 20,
      width: 440,
      height: 800,
    });
    expect(cropFor({ width: 760, height: 700 }, "top")).toEqual({
      x: 0,
      y: 390,
      width: 760,
      height: 700,
    });
    for (const w of [280, 300, 440, 600, 760]) {
      for (const h of [430, 500, 700, 800, 820]) {
        for (const d of ["top", "bottom"] as const) {
          const c = cropFor({ width: w, height: h }, d);
          expect(c.x + c.width).toBe(STAGE_BODY.x + STAGE_BODY.width);
          expect(d === "top" ? c.y : c.y + c.height).toBe(
            d === "top" ? STAGE_BODY.y : STAGE_BODY.y + STAGE_BODY.height,
          );
          expect(c.x).toBeGreaterThanOrEqual(0);
          expect(c.y).toBeGreaterThanOrEqual(0);
          expect(c.x + c.width).toBeLessThanOrEqual(STAGE_PAGE.width);
          expect(c.y + c.height).toBeLessThanOrEqual(STAGE_PAGE.height);
        }
      }
    }
  });

  it("clamps sizes into the page", () => {
    expect(cropFor({ width: 100, height: 100 }, "bottom")).toEqual({
      x: 480,
      y: 390,
      width: 280,
      height: 430,
    });
    expect(cropFor({ width: 2000, height: 5000 }, "bottom")).toEqual({
      x: 0,
      y: 0,
      width: 760,
      height: 820,
    });
    expect(cropFor({ width: Number.NaN, height: Number.POSITIVE_INFINITY }, "top")).toEqual({
      x: 480,
      y: 390,
      width: 280,
      height: 430,
    });
  });

  it("places the page's view at minus the crop", () => {
    expect(viewBoundsFor({ x: 320, y: 0, width: 440, height: 820 })).toEqual({
      x: -320,
      y: 0,
      width: 760,
      height: 1210,
    });
  });

  it("crops only on Linux and never when solid-docked", () => {
    expect(stageModeFor("linux", false)).toBe("crop");
    expect(stageModeFor("linux", true)).toBe("fill");
    expect(stageModeFor("win32", false)).toBe("fill");
    expect(stageModeFor("darwin", false)).toBe("fill");
  });

  it("reads the drawn side strictly", () => {
    expect(drawnSideOf("top")).toBe("top");
    for (const raw of ["bottom", "TOP", undefined, null, 1, {}])
      expect(drawnSideOf(raw)).toBe("bottom");
  });
});
