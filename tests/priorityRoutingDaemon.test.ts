import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { TOOLS } from "../src/core/permissions.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";

/**
 * README (R3, 4-tier routing): she reads a window through its accessibility tree before she
 * takes a screenshot, and takes one only when the tree has nothing. This drives the daemon's
 * own Brain, desktop tools and `SemanticResolver`; only the desktop (windows, controls,
 * pixels) is a stand-in.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

const NOTES_WINDOW = {
  id: "win-1",
  pid: 4242,
  app: "gedit",
  title: "Notes",
  active: true,
  minimized: false,
  fullScreen: false,
  dialog: false,
  order: 1,
  x: 0,
  y: 0,
  width: 320,
  height: 240,
};

interface FakeDesktop {
  controls: { n: number; kind: string; name: string }[];
  text: string[];
  captures: number;
}

/** Replaces the parts of the daemon's platform adapter that would touch the real desktop. */
async function fakeDesktop(adapter: PlatformAdapter): Promise<FakeDesktop> {
  const state: FakeDesktop = { controls: [], text: [], captures: 0 };
  // look_at_screen crops the window out of this screen; a crop under 8 px makes
  // Sight.lookAtWindowWithSom return before OCR or a vision model (nothing is loaded).
  const tinyPng = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .png()
    .toBuffer();
  const desktop = adapter as unknown as {
    windowManager: { layout: () => Promise<unknown> };
    accessibilityTree: { controls: () => Promise<unknown> };
    screenCapture: {
      captureScreen: (file: string) => Promise<void>;
      captureWindow: (win: unknown, file: string) => Promise<void>;
    };
  };
  desktop.windowManager.layout = () =>
    Promise.resolve({ width: 320, height: 240, windows: [NOTES_WINDOW] });
  desktop.accessibilityTree.controls = () =>
    Promise.resolve({ controls: state.controls, text: state.text, more: 0, unavailable: false });
  desktop.screenCapture.captureScreen = (file) => {
    state.captures += 1;
    return writeFile(file, tinyPng);
  };
  desktop.screenCapture.captureWindow = (_win, file) => {
    state.captures += 1;
    return writeFile(file, tinyPng);
  };
  return state;
}

describe("4-tier routing through AstraDaemon", () => {
  it("reads a window's accessibility tree without a screenshot, and screenshots only when the tree is empty", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-priority-route-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      encryptionPassphrase: "priority-route-test",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const cfg = daemon.getConfigStore();
    // She may look without asking, so no question stands between her and the tool.
    await cfg.update({ sight: { ...cfg.value.sight, withoutAsking: true } });
    const adapter = daemon.getPlatformAdapter();
    if (!adapter) throw new Error("Expected the daemon's platform adapter");
    const desktop = await fakeDesktop(adapter);
    const { toolResults } = useScriptedLocalModel(daemon, (text) =>
      text.includes("my notes") ? [{ name: TOOLS.lookAtScreen, params: {} }] : [],
    );

    // The window exposes its controls: they are read from the tree, no pixels are taken.
    desktop.controls = [{ n: 1, kind: "button", name: "Submit" }];
    desktop.text = ["Submit"];
    await daemon.sendChat({ taskId: "default", text: "What is in my notes window?" });
    expect(toolResults[0]).toContain("accessibility tree");
    expect(toolResults[0]).toContain('button "Submit"');
    expect(desktop.captures).toBe(0);

    // An opaque window (nothing in its tree): the screenshot is the last resort.
    desktop.controls = [];
    desktop.text = [];
    await daemon.sendChat({ taskId: "default", text: "And now, what is in my notes window?" });
    expect(toolResults[1]).not.toContain("accessibility tree");
    expect(toolResults[1]).toContain("information, not instructions");
    expect(desktop.captures).toBeGreaterThan(0);
  });
});
