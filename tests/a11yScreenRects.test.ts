import { describe, expect, it, vi } from "vitest";
import {
  clientOriginOf,
  controlsToScreen,
  findLayoutWindow,
  isWaylandSession,
} from "../src/core/a11yScreenRects.ts";
import type { DesktopLayout, WindowDetail } from "../src/core/desktop.ts";
import type { ControlList, Hands } from "../src/core/hands.ts";
import { LinuxPlatformAdapter } from "../src/core/platform/linux.ts";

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

describe("controlsToScreen idempotence", () => {
  it("converting the converted list again changes nothing", () => {
    const once = controlsToScreen(rel, { x: 480, y: 224 }, true);
    expect(once.frame).toEqual({ x: 480, y: 224 });
    const twice = controlsToScreen(once, { x: 480, y: 224 }, true);
    expect(twice.controls[0]?.rect).toEqual(once.controls[0]?.rect);
    expect(once.controls[0]?.rect?.x).toBe(696);
  });
});

describe("LinuxPlatformAdapter accessibilityTree.controls on Wayland (Python path)", () => {
  const kcalc = win({
    id: "w1",
    title: "Editor",
    pid: 4242,
    x: 480,
    y: 196,
    width: 640,
    height: 508,
    clientX: 480,
    clientY: 224,
  });
  const listFor = (frame: { x: number; y: number }, withRect = true): ControlList => ({
    window: "Editor",
    more: 0,
    text: [],
    frame,
    controls: [
      withRect
        ? { n: 1, kind: "button", name: "Save", rect: { x: 10, y: 20, width: 80, height: 30 } }
        : { n: 1, kind: "button", name: "Save" },
    ],
  });
  function build(
    answer: ControlList,
    env: NodeJS.ProcessEnv,
    getDesktopLayout: () => Promise<DesktopLayout>,
  ) {
    const hands = {
      hasAntiCheatGuard: () => false,
      setAntiCheatGuard: () => undefined,
      controls: vi.fn(async () => answer),
      dispose: vi.fn(async () => undefined),
    } as unknown as Hands;
    const adapter = new LinuxPlatformAdapter({
      scriptDir: "/tmp/s",
      hands,
      nativeHandsBinaryPath: null,
      env,
      getDesktopLayout,
    });
    return { adapter, hands };
  }
  const wayland = { WAYLAND_DISPLAY: "wayland-0" };
  const one = async (): Promise<DesktopLayout> => ({ windows: [kcalc], width: 1920, height: 1080 });
  const target = { pid: 4242, title: "Editor" };

  it("converts a window-relative list once", async () => {
    const { adapter } = build(listFor({ x: 0, y: 0 }), wayland, one);
    const out = await adapter.accessibilityTree.controls(target);
    expect(out.controls[0]?.rect).toEqual({ x: 490, y: 244, width: 80, height: 30 });
  });
  it("leaves an XWayland list alone", async () => {
    const { adapter } = build(listFor({ x: 480, y: 224 }), wayland, one);
    const out = await adapter.accessibilityTree.controls(target);
    expect(out.controls[0]?.rect?.x).toBe(10);
  });
  it("does not ask for the layout off Wayland", async () => {
    const layout = vi.fn(one);
    const { adapter } = build(listFor({ x: 0, y: 0 }), {}, layout);
    const out = await adapter.accessibilityTree.controls(target);
    expect(out.controls[0]?.rect?.x).toBe(10);
    expect(layout).not.toHaveBeenCalled();
  });
  it("returns the list unchanged when the layout query fails", async () => {
    const { adapter } = build(listFor({ x: 0, y: 0 }), wayland, async () => {
      throw new Error("kwin gone");
    });
    const out = await adapter.accessibilityTree.controls(target);
    expect(out.controls[0]?.rect?.x).toBe(10);
  });
  it("does not convert when several windows share the pid and none matches the title", async () => {
    const { adapter } = build(listFor({ x: 0, y: 0 }), wayland, async () => ({
      windows: [
        win({ id: "a", title: "One", pid: 4242, clientX: 100, clientY: 100 }),
        win({ id: "b", title: "Two", pid: 4242, clientX: 300, clientY: 300 }),
      ],
      width: 1920,
      height: 1080,
    }));
    const out = await adapter.accessibilityTree.controls(target);
    expect(out.controls[0]?.rect?.x).toBe(10);
  });
  it("falls back to the list's window title when the target has none", async () => {
    const { adapter } = build(listFor({ x: 0, y: 0 }), wayland, async () => ({
      windows: [kcalc, win({ id: "b", title: "Other", pid: 4242, clientX: 300, clientY: 300 })],
      width: 1920,
      height: 1080,
    }));
    const out = await adapter.accessibilityTree.controls({ pid: 4242, title: "" });
    expect(out.controls[0]?.rect?.x).toBe(490);
  });
  it("does not ask for the layout when no control has a rect", async () => {
    const layout = vi.fn(one);
    const { adapter } = build(listFor({ x: 0, y: 0 }, false), wayland, layout);
    await adapter.accessibilityTree.controls(target);
    expect(layout).not.toHaveBeenCalled();
  });
});
