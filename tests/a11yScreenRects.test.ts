import { describe, expect, it } from "vitest";
import {
  clientOriginOf,
  controlsToScreen,
  findLayoutWindow,
  isWaylandSession,
} from "../src/core/a11yScreenRects.ts";
import type { DesktopLayout, WindowDetail } from "../src/core/desktop.ts";
import type { ControlList } from "../src/core/hands.ts";

const rel: ControlList = {
  window: "KCalc",
  more: 0,
  text: [],
  frame: { x: 0, y: 0 },
  controls: [
    { n: 1, kind: "button", name: "Six", rect: { x: 216, y: 274, width: 99, height: 55 } },
    { n: 2, kind: "button", name: "NoRect" },
  ],
};

function win(over: Partial<WindowDetail>): WindowDetail {
  return {
    id: "w",
    title: "t",
    app: "a",
    active: false,
    minimized: false,
    pid: 7,
    fullScreen: false,
    dialog: false,
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    ...over,
  };
}

describe("a11yScreenRects", () => {
  it("offsets window-relative rects by the client origin on Wayland", () => {
    const out = controlsToScreen(rel, { x: 480, y: 224 }, true);
    expect(out.controls[0]?.rect).toEqual({ x: 696, y: 498, width: 99, height: 55 });
    expect(out.controls[1]?.rect).toBeUndefined();
    expect("rect" in (out.controls[1] ?? {})).toBe(false);
    expect(rel.controls[0]?.rect).toEqual({ x: 216, y: 274, width: 99, height: 55 });
  });
  it("leaves XWayland lists (frame at the real position) alone", () => {
    const x = { ...rel, frame: { x: 480, y: 224 } };
    expect(controlsToScreen(x, { x: 480, y: 224 }, true).controls[0]?.rect?.x).toBe(216);
  });
  it("leaves lists alone off Wayland, without a frame, or without a client origin", () => {
    expect(controlsToScreen(rel, { x: 480, y: 224 }, false).controls[0]?.rect?.x).toBe(216);
    expect(
      controlsToScreen({ ...rel, frame: undefined }, { x: 480, y: 224 }, true).controls[0]?.rect?.x,
    ).toBe(216);
    expect(controlsToScreen(rel, null, true).controls[0]?.rect?.x).toBe(216);
  });
  it("converts a maximized window whose client starts below the top", () => {
    expect(controlsToScreen(rel, { x: 0, y: 28 }, true).controls[0]?.rect).toEqual({
      x: 216,
      y: 302,
      width: 99,
      height: 55,
    });
  });
  it("does nothing when the client origin is the screen origin", () => {
    expect(controlsToScreen(rel, { x: 0.5, y: 0 }, true).controls[0]?.rect?.x).toBe(216);
  });
  it("handles monitors at negative coordinates", () => {
    expect(controlsToScreen(rel, { x: -1920, y: 0 }, true).controls[0]?.rect?.x).toBe(-1704);
  });
  it("finds the layout window by pid and exact title, refusing ambiguity", () => {
    const a = win({ id: "a", title: "One", pid: 7 });
    const b = win({ id: "b", title: "Two", pid: 7 });
    const c = win({ id: "c", title: "Other", pid: 9 });
    const layout: DesktopLayout = { windows: [a, b, c], width: 1920, height: 1080 };
    expect(findLayoutWindow(layout, { pid: 7, title: "Two" })).toBe(b);
    expect(findLayoutWindow(layout, { pid: 7, title: "Three" })).toBeNull();
    expect(findLayoutWindow(layout, { pid: 9, title: "Anything" })).toBe(c);
    expect(findLayoutWindow(layout, { pid: 1, title: "One" })).toBeNull();
  });
  it("takes the client origin from clientX/clientY, falling back to x/y", () => {
    expect(clientOriginOf(win({ x: 480, y: 196, clientX: 480, clientY: 224 }))).toEqual({
      x: 480,
      y: 224,
    });
    expect(clientOriginOf(win({ x: 480, y: 196, clientY: 224 }))).toEqual({ x: 480, y: 196 });
  });
  it("detects a Wayland session from the environment", () => {
    expect(isWaylandSession({ WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
    expect(isWaylandSession({ XDG_SESSION_TYPE: "wayland" })).toBe(true);
    expect(isWaylandSession({ XDG_SESSION_TYPE: "Wayland" })).toBe(true);
    expect(isWaylandSession({ WAYLAND_DISPLAY: "  " })).toBe(false);
    expect(isWaylandSession({ DISPLAY: ":0" })).toBe(false);
  });
});
