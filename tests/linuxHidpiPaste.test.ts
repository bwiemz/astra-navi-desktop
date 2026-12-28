import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import type { Hands } from "../src/core/hands.ts";
import {
  DEFAULT_LINUX_PASTE_SETTLE_MS,
  LinuxPlatformAdapter,
  scaleLinuxWindowCrop,
} from "../src/core/platform/linux.ts";
import { scaleHiDpiWindowCrop, Sight } from "../src/core/sight.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-o2a-linux-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("O-2a: Linux clipboard paste settle delay and Linux/Sight HiDPI crop scaling", () => {
  it("waits a settle delay after ctrl+v before restoring the prior clipboard in LinuxPlatformAdapter.inputInjector.type()", async () => {
    const timeline: string[] = [];
    const fakeHands = {
      hasAntiCheatGuard: () => false,
      setAntiCheatGuard: () => undefined,
      keys: async (combo: readonly string[], times?: number) => {
        timeline.push(`keys:${combo.join("+")}x${times ?? 1}`);
      },
    } as unknown as Hands;

    const adapter = new LinuxPlatformAdapter({
      scriptDir: "/tmp/astra-test",
      hands: fakeHands,
      clipboardRead: async () => {
        timeline.push("clip:read");
        return "previous-user-clipboard";
      },
      clipboardWrite: async (text: string) => {
        timeline.push(`clip:write:${text}`);
      },
      sleep: async (ms: number) => {
        timeline.push(`sleep:${ms}`);
      },
    });

    await adapter.inputInjector.type("hello world");

    expect(DEFAULT_LINUX_PASTE_SETTLE_MS).toBeGreaterThanOrEqual(80);
    expect(timeline).toEqual([
      "clip:read",
      "clip:write:hello world",
      "keys:ctrl+vx1",
      `sleep:${DEFAULT_LINUX_PASTE_SETTLE_MS}`,
      "clip:write:previous-user-clipboard",
    ]);
  });

  it("scales LinuxPlatformAdapter.screenCapture.captureWindow crops accurately on 2x and 1.5x HiDPI displays", async () => {
    expect(
      scaleLinuxWindowCrop(
        { x: 200, y: 100, width: 600, height: 400 },
        { width: 3840, height: 2160 },
        { width: 1920, height: 1080 },
      ),
    ).toEqual({
      left: 400,
      top: 200,
      width: 1200,
      height: 800,
      scaleX: 2,
      scaleY: 2,
    });

    expect(
      scaleLinuxWindowCrop(
        { x: 100, y: 100, width: 400, height: 300 },
        { width: 2880, height: 1620 },
        { width: 1920, height: 1080 },
      ),
    ).toEqual({
      left: 150,
      top: 150,
      width: 600,
      height: 450,
      scaleX: 1.5,
      scaleY: 1.5,
    });

    // End-to-end real sharp PNG crop on a 2x HiDPI image: paint bright green at the 2x physical region
    // (400..800, 200..400) while leaving the 1x logical region (200..400, 100..200) red.
    const dir = await makeTempDir();
    const outPath = join(dir, "cropped.png");
    const greenOverlay = await sharp({
      create: { width: 400, height: 200, channels: 4, background: { r: 0, g: 220, b: 40, alpha: 1 } },
    })
      .png()
      .toBuffer();

    // With a monitor to the left or above, the desktop starts below 0.
    let origin = {};
    const adapter = new LinuxPlatformAdapter({
      scriptDir: dir,
      handsScript: join(dir, "hands.py"),
      getDesktopLayout: async () => ({ width: 500, height: 300, windows: [], ...origin }),
      runner: async (_prog, args) => {
        const dest = args[args.length - 1] ?? "";
        await sharp({
          create: { width: 1000, height: 600, channels: 4, background: { r: 220, g: 20, b: 20, alpha: 1 } },
        })
          .composite([{ input: greenOverlay, left: 400, top: 200 }])
          .png()
          .toFile(dest);
        return { stdout: "" };
      },
    });

    for (const [originX, originY] of [
      [0, 0],
      [-300, -150],
    ] as const) {
      origin = originX < 0 ? { originX, originY } : {};
      await adapter.screenCapture.captureWindow(
        {
          id: "w1",
          app: "editor",
          title: "Editor",
          pid: 100,
          active: true,
          minimized: false,
          fullScreen: false,
          dialog: false,
          x: 200 + originX,
          y: 100 + originY,
          width: 200,
          height: 100,
        },
        outPath,
      );

      const croppedMeta = await sharp(outPath).metadata();
      expect(croppedMeta.width).toBe(400);
      expect(croppedMeta.height).toBe(200);
      const stats = await sharp(outPath).stats();
      // Mean green channel >> red channel proves the 2x physical region was cropped, not the 1x red region
      expect((stats.channels[1]?.mean ?? 0)).toBeGreaterThan(200);
      expect((stats.channels[0]?.mean ?? 255)).toBeLessThan(20);
    }
  });

  it("scales Sight.lookAtWindowWithSom HiDPI crop + control rects + normalized mark centers while preserving VideoBufferWatch", async () => {
    expect(
      scaleHiDpiWindowCrop(
        { x: 200, y: 100, width: 800, height: 600 },
        { width: 1920, height: 1080 },
        { width: 3840, height: 2160 },
      ),
    ).toEqual({
      left: 400,
      top: 200,
      cropW: 1600,
      cropH: 1200,
      scaleX: 2,
      scaleY: 2,
    });

    const dir = await makeTempDir("astra-o2a-sight-");
    const mockAdapter = {
      platform: "linux" as const,
      windowManager: {
        layout: async () => ({ width: 500, height: 300, windows: [] }),
        windowAt: async () => null,
        act: async () => true,
        lockScreen: async () => undefined,
      },
      accessibilityTree: {
        controls: async () => ({ window: "", controls: [], more: 0, text: [] }),
        press: async () => ({ kind: "button", name: "" }),
        fill: async () => ({ field: "", now: "" }),
      },
      inputInjector: {
        pointer: async () => undefined,
        keys: async () => undefined,
        type: async () => undefined,
        scroll: async () => undefined,
      },
      screenCapture: {
        captureScreen: async (outPath: string) => {
          // 2x physical screenshot (1000x600) for a 500x300 logical desktop
          await sharp({
            create: { width: 1000, height: 600, channels: 4, background: { r: 24, g: 24, b: 32, alpha: 1 } },
          })
            .png()
            .toFile(outPath);
        },
        captureWindow: async () => undefined,
      },
      audioLoopback: { isAvailable: async () => false, listStreams: async () => [] },
      systemNotices: { isAvailable: async () => false },
      gameDetector: { activeFullscreenGame: async () => null },
    };

    const sight = new Sight(dir, dir, {
      adapter: mockAdapter,
      visionSidecar: {
        describeImage: async () => "Editor window with Submit button",
        dispose: async () => undefined,
      },
    });

    // Logical window: (100, 50, 300, 200) on 500x300 desktop; logical button at (200, 100, 100, 50)
    // Exact logical center = (250/500, 125/300) = (0.5, 0.4167)
    const seen = await sight.lookAtWindowWithSom({
      window: { x: 100, y: 50, width: 300, height: 200, app: "editor", title: "Doc" },
      desktop: { width: 500, height: 300 },
      controls: [
        {
          n: 1,
          kind: "button",
          name: "Submit",
          rect: { x: 200, y: 100, width: 100, height: 50 },
        },
      ],
    });
    expect(seen.marks).toHaveLength(1);
    expect(seen.marks[0]?.label).toBe("Submit");
    expect(seen.marks[0]?.box).toEqual({ x: 200, y: 100, width: 200, height: 100 });
    expect(seen.marks[0]?.center.x).toBeCloseTo(0.5, 3);
    expect(seen.marks[0]?.center.y).toBeCloseTo(125 / 300, 3);

    // Her own window, in logical units, lies over that button on the 2x screenshot: the mask
    // is scaled like the controls are, or this mark (and only this one) would survive.
    const masked = await sight.lookAtWindowWithSom({
      window: { x: 100, y: 50, width: 300, height: 200, app: "editor", title: "Doc" },
      desktop: { width: 500, height: 300 },
      controls: [
        { n: 1, kind: "button", name: "Submit", rect: { x: 200, y: 100, width: 100, height: 50 } },
        { n: 2, kind: "button", name: "Other", rect: { x: 110, y: 60, width: 50, height: 20 } },
      ],
      excludeRects: [{ x: 220, y: 110, width: 40, height: 30 }],
    });
    expect(masked.marks.map((mark) => mark.label)).toEqual(["Other"]);
    expect(masked.marks[0]?.id).toBe(1);

    // Verify VideoBufferWatch remains 100% intact on Sight (PR #13 invariant)
    const pushed = sight.pushVideoFrame({
      atMs: Date.now(),
      app: "editor",
      title: "Doc",
      width: 64,
      height: 36,
      luma: new Uint8Array(64 * 36).fill(128),
    });
    expect(pushed.buffered).toBe(true);
    expect(sight.recentVideoFrames()).toHaveLength(1);
    sight.clearVideoBuffer();
    expect(sight.recentVideoFrames()).toHaveLength(0);
  });
});
