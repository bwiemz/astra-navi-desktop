import { describe, expect, it } from "vitest";
import { WindowBoxTracker, type WindowBoxHost } from "../src/renderer/src/windowBox.ts";

/**
 * The part of her fixed page that her window shows (Linux crop mode), as the page tracks it:
 * main's last `stage:crop` gives the size, the page's own drawn side gives the corner. Without a
 * crop the box is the viewport, as today.
 */

interface FakeHost extends WindowBoxHost {
  resize(width: number, height: number): void;
}

function fakeHost(width = 760, height = 1210): FakeHost {
  const listeners: (() => void)[] = [];
  return {
    innerWidth: width,
    innerHeight: height,
    addEventListener(_type, listener) {
      listeners.push(listener);
    },
    resize(nextWidth, nextHeight) {
      this.innerWidth = nextWidth;
      this.innerHeight = nextHeight;
      for (const listener of listeners) listener();
    },
  };
}

function counted(tracker: WindowBoxTracker): { readonly count: number } {
  const seen = { count: 0 };
  tracker.onSizeChange(() => {
    seen.count += 1;
  });
  return seen;
}

describe("the window box her page lays out in", () => {
  it("is the viewport by default, and a viewport resize is a size change", () => {
    const host = fakeHost(760, 800);
    const tracker = new WindowBoxTracker(host);
    const changes = counted(tracker);
    expect(tracker.isCrop()).toBe(false);
    expect(tracker.box()).toEqual({ x: 0, y: 0, width: 760, height: 800 });
    expect(tracker.size()).toEqual({ width: 760, height: 800 });

    host.resize(280, 430);
    expect(changes.count).toBe(1);
    expect(tracker.box()).toEqual({ x: 0, y: 0, width: 280, height: 430 });
    expect(tracker.size()).toEqual({ width: 280, height: 430 });
  });

  it("follows main's crop, and fires only when the window's size changes", () => {
    const host = fakeHost();
    const tracker = new WindowBoxTracker(host);
    const changes = counted(tracker);

    tracker.applyCrop({ mode: "crop", width: 440, height: 820, drawn: "bottom" });
    expect(tracker.isCrop()).toBe(true);
    expect(tracker.box()).toEqual({ x: 320, y: 0, width: 440, height: 820 });
    expect(tracker.size()).toEqual({ width: 440, height: 820 });
    expect(changes.count).toBe(1);

    tracker.applyCrop({ mode: "crop", width: 440, height: 820, drawn: "bottom" });
    expect(changes.count).toBe(1);

    // In crop mode the viewport is the fixed page: its resize says nothing about her window.
    host.resize(760, 1000);
    expect(changes.count).toBe(1);
    expect(tracker.box()).toEqual({ x: 320, y: 0, width: 440, height: 820 });
  });

  it("moves the box to her drawn side without calling it a size change", () => {
    const tracker = new WindowBoxTracker(fakeHost());
    tracker.applyCrop({ mode: "crop", width: 440, height: 820, drawn: "bottom" });
    const changes = counted(tracker);

    tracker.setDrawn("top");
    expect(tracker.box()).toEqual({ x: 320, y: 390, width: 440, height: 820 });
    expect(tracker.size()).toEqual({ width: 440, height: 820 });
    expect(changes.count).toBe(0);

    tracker.setDrawn("bottom");
    expect(tracker.box()).toEqual({ x: 320, y: 0, width: 440, height: 820 });
    expect(changes.count).toBe(0);
  });

  it("takes the drawn side from the page, never from the crop it is told", () => {
    const tracker = new WindowBoxTracker(fakeHost());
    tracker.setDrawn("top");
    tracker.applyCrop({ mode: "crop", width: 760, height: 820, drawn: "bottom" });
    expect(tracker.box()).toEqual({ x: 0, y: 390, width: 760, height: 820 });
  });

  it("keeps the compact box her body box on both sides", () => {
    const tracker = new WindowBoxTracker(fakeHost());
    tracker.applyCrop({ mode: "crop", width: 280, height: 430, drawn: "bottom" });
    expect(tracker.box()).toEqual({ x: 480, y: 390, width: 280, height: 430 });
    tracker.setDrawn("top");
    expect(tracker.box()).toEqual({ x: 480, y: 390, width: 280, height: 430 });
  });

  it("clamps a crop size outside the window's range, as main's crop does", () => {
    const tracker = new WindowBoxTracker(fakeHost());
    tracker.applyCrop({ mode: "crop", width: 2000, height: Number.NaN, drawn: "bottom" });
    expect(tracker.box()).toEqual({ x: 0, y: 390, width: 760, height: 430 });
    expect(tracker.size()).toEqual({ width: 760, height: 430 });
  });

  it("goes back to the viewport on a fill crop or none, as a size change", () => {
    const host = fakeHost(760, 800);
    const tracker = new WindowBoxTracker(host);
    tracker.applyCrop({ mode: "crop", width: 440, height: 820, drawn: "bottom" });
    const changes = counted(tracker);

    tracker.applyCrop({ mode: "fill", width: 440, height: 820, drawn: "bottom" });
    expect(tracker.isCrop()).toBe(false);
    expect(tracker.box()).toEqual({ x: 0, y: 0, width: 760, height: 800 });
    expect(changes.count).toBe(1);
    // Fill again: the viewport's own resize is the size change once more.
    host.resize(440, 820);
    expect(changes.count).toBe(2);

    tracker.applyCrop({ mode: "crop", width: 280, height: 430, drawn: "bottom" });
    expect(changes.count).toBe(3);
    tracker.applyCrop(null);
    expect(tracker.isCrop()).toBe(false);
    expect(tracker.box()).toEqual({ x: 0, y: 0, width: 440, height: 820 });
    expect(changes.count).toBe(4);
    // Fill to fill changes nothing.
    tracker.applyCrop(null);
    tracker.applyCrop({ mode: "fill", width: 1, height: 1, drawn: "top" });
    expect(changes.count).toBe(4);
  });
});
