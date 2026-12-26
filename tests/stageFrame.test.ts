import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { TactileTouchController } from "../src/renderer/src/spatialStage.ts";
import type { StageBounds, StageMeshBoundSource } from "../src/renderer/src/stage/types.ts";
import {
  computeDragPan,
  computeFramedCamera,
  DEFAULT_MODEL_FRAMING,
  framedHeadTopPx,
  overHerPx,
  type ModelFraming,
  STAGE_FRAME,
  unframedStagePoint,
} from "../src/shared/spatialStage.ts";

// A page's module: loaded by its path, as this half of the project has no document.
const { computeMeshBounds } = (await import(
  join(import.meta.dirname, "../src/renderer/src/stage/modelLoader.ts")
)) as {
  computeMeshBounds: (parts: readonly StageMeshBoundSource[], margin?: number) => StageBounds;
};

const FOV = (20 * Math.PI) / 180;

interface Body {
  centerX: number;
  centerY: number;
  height: number;
  width?: number;
}

/** Where a point of the model is on the 280 x 430 stage: pixels from the left and from the lower edge. */
function onStage(body: Body, framing: ModelFraming, x: number, y: number): { x: number; up: number } {
  const camera = computeFramedCamera(body, FOV, framing);
  const perUnit = STAGE_FRAME.height / 2 / (Math.abs(camera.position[2]) * Math.tan(FOV / 2));
  return {
    x: STAGE_FRAME.width / 2 + (x - camera.target[0]) * perUnit,
    up: STAGE_FRAME.height / 2 + (y - camera.target[1]) * perUnit,
  };
}
const feet = (body: Body): number => body.centerY - body.height / 2;
const head = (body: Body): number => body.centerY + body.height / 2;

// A bundled MMD character, a child-sized one, and a VRM measured in metres standing off centre.
const BODIES: Record<string, Body> = {
  "17 units tall": { centerX: 0, centerY: 8.6, height: 17.2 },
  "8 units tall": { centerX: 0, centerY: 4, height: 8 },
  "1.9 m tall, off centre": { centerX: 0.4, centerY: 1.15, height: 1.9 },
  "0.9 m tall": { centerX: 0, centerY: 0.45, height: 0.9 },
  "15 cm tall, off centre": { centerX: 0.1, centerY: 0.08, height: 0.15 },
};

describe("where she stands on her stage", () => {
  it.each(Object.entries(BODIES))("draws a character %s as tall as any other, with the feet on the ring", (_, body) => {
    const down = onStage(body, DEFAULT_MODEL_FRAMING, body.centerX, feet(body));
    const up = onStage(body, DEFAULT_MODEL_FRAMING, body.centerX, head(body));
    expect(down.up).toBeCloseTo(56, 5);
    expect(up.up - down.up).toBeCloseTo(232, 5);
    expect(down.x).toBeCloseTo(140, 5);
  });

  it("has her feet in the middle of the ring, and the plate that says what she does below it", async () => {
    const css = await readFile(join(import.meta.dirname, "../src/renderer/src/style.css"), "utf8");
    const px = (rule: string, of: string): number => {
      const body = new RegExp(`\\n${rule.replaceAll(".", "\\.")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
      const value = new RegExp(`\\n {2}${of}: (?:calc\\()?(\\d+)px`).exec(body)?.[1];
      expect(value, `${of} of ${rule}`).toBeDefined();
      return Number(value);
    };
    const ring = px(".grip", "bottom");
    expect(ring + px(".grip", "height") / 2).toBe(STAGE_FRAME.feet);
    // It grows from its middle, to two lines of its words: 40px at most, whatever the text size.
    expect(css).toMatch(/\n\.status-pill \{[^}]*font-size: min\(var\(--t-small\), 16px\);/);
    expect(css).toMatch(/\n\.status-pill \{[^}]*transform: translate\(-50%, 50%\);/);
    const middle = px(".status-pill", "bottom");
    expect(middle + 20).toBeLessThan(ring);
    expect(middle - 20).toBeGreaterThanOrEqual(0);
    expect(css).toMatch(/\n\.status-pill-label \{[^}]*-webkit-line-clamp: 2;/);
  });

  it("keeps the feet on the ring while she is made larger or smaller", () => {
    const body = BODIES["17 units tall"] as Body;
    for (const scale of [0.45, 0.8, 1.3, 1.5]) {
      const framing = { ...DEFAULT_MODEL_FRAMING, scale };
      expect(onStage(body, framing, 0, feet(body)).up, `scale ${scale}`).toBeCloseTo(56, 5);
      expect(framedHeadTopPx(framing), `scale ${scale}`).toBeCloseTo(56 + 232 * scale, 5);
    }
  });

  it("keeps her head on the stage when she is too large for it", () => {
    const body = BODIES["17 units tall"] as Body;
    const framing = { ...DEFAULT_MODEL_FRAMING, scale: 2.2 };
    expect(onStage(body, framing, 0, head(body)).up).toBeCloseTo(430 - 12, 5);
    expect(framedHeadTopPx(framing)).toBeCloseTo(430 - 12, 5);
    expect(onStage(body, framing, 0, feet(body)).up).toBeLessThan(0);
  });

  it("starts what she says a little above her head, whatever size she is given", () => {
    for (const scale of [0.9, 1, 1.3]) {
      const framing = { ...DEFAULT_MODEL_FRAMING, scale };
      expect(overHerPx(framing) - framedHeadTopPx(framing), `scale ${scale}`).toBeCloseTo(45, 0);
    }
    expect(overHerPx(null)).toBe(overHerPx(DEFAULT_MODEL_FRAMING));
    // Never so low that the room above her is hers alone, and never out of the compact window.
    expect(overHerPx({ ...DEFAULT_MODEL_FRAMING, scale: 0.45 })).toBe(240);
    expect(overHerPx({ ...DEFAULT_MODEL_FRAMING, scale: 2.2 })).toBe(STAGE_FRAME.height - 10);
  });

  it("draws a character with wide wings smaller instead of cutting them off", () => {
    const winged: Body = { centerX: 0, centerY: 5, height: 10, width: 30 };
    expect(onStage(winged, DEFAULT_MODEL_FRAMING, -15, 5).x).toBeGreaterThanOrEqual(-0.001);
    expect(onStage(winged, DEFAULT_MODEL_FRAMING, 15, 5).x).toBeLessThanOrEqual(280.001);
    expect(onStage(winged, DEFAULT_MODEL_FRAMING, 0, 0).up).toBeCloseTo(56, 5);
    // A character with the arms held out is not: the usual size has room for them.
    const armsOut: Body = { centerX: 0, centerY: 5, height: 10, width: 10.5 };
    expect(onStage(armsOut, DEFAULT_MODEL_FRAMING, 0, 10).up).toBeCloseTo(56 + 232, 5);
  });

  it("stands between the camera's two ends, however small the character is", () => {
    for (const [name, body] of Object.entries(BODIES)) {
      for (const scale of [0.45, 1, 2.2]) {
        const camera = computeFramedCamera(body, FOV, { ...DEFAULT_MODEL_FRAMING, scale });
        const distance = Math.abs(camera.position[2]);
        expect(camera.minZ, `${name} at ${scale}`).toBeLessThan(distance - body.height / 2);
        expect(camera.maxZ, `${name} at ${scale}`).toBeGreaterThan(distance + body.height / 2);
      }
    }
    // A character of the usual size keeps the depth the stage has always had.
    const usual = computeFramedCamera(BODIES["17 units tall"] as Body, FOV, DEFAULT_MODEL_FRAMING);
    expect(usual.minZ).toBe(1);
  });

  it("moves her exactly as far as the pointer drags her", () => {
    const body = BODIES["8 units tall"] as Body;
    for (const scale of [0.7, 1, 1.5]) {
      const start = { ...DEFAULT_MODEL_FRAMING, scale };
      const moved = { ...start, ...computeDragPan(start, 40, -25, 430, scale) };
      const from = onStage(body, start, 0, 4);
      const to = onStage(body, moved, 0, 4);
      expect(to.x - from.x, `scale ${scale}`).toBeCloseTo(40, 5);
      expect(to.up - from.up, `scale ${scale}`).toBeCloseTo(25, 5);
    }
  });

  it("finds the same part of her under the pointer after she was made larger and moved", () => {
    const body = BODIES["17 units tall"] as Body;
    const framing = { ...DEFAULT_MODEL_FRAMING, scale: 1.4, offsetX: 0.12, offsetY: -0.05 };
    const y = feet(body) + body.height * 0.9;
    const now = onStage(body, framing, 1, y);
    const before = onStage(body, DEFAULT_MODEL_FRAMING, 1, y);
    const point = unframedStagePoint(now.x / 280, 1 - now.up / 430, framing);
    expect(point.y).toBeCloseTo(1 - before.up / 430, 5);
    expect(new TactileTouchController().hitTest(now.x / 280, 1 - now.up / 430, framing)).toBe("head");
    // The empty stage over her head is not her.
    expect(new TactileTouchController().hitTest(0.5, 0.15)).toBe("none");
    expect(new TactileTouchController().hitTest(0.5, 0.15, framing)).toBe("none");
  });
});

describe("how tall a loaded character is", () => {
  const box = (min: number[], max: number[]): StageMeshBoundSource =>
    ({
      getBoundingInfo: () => ({
        boundingBox: {
          minimumWorld: { x: min[0], y: min[1], z: min[2] },
          maximumWorld: { x: max[0], y: max[1], z: max[2] },
        },
      }),
      getVerticesData: () => null,
    }) as unknown as StageMeshBoundSource;

  it("takes off what the loader added around an MMD model for its physics", () => {
    // 17 units tall and 13 wide in the file; the loader's boxes are 10 larger on every side.
    const parts = [box([-16.5, -10, -12], [16.5, 27, 12])];
    expect(computeMeshBounds(parts, 10)).toEqual({ height: 17, centerX: 0, centerY: 8.5, width: 13 });
    // A VRM's boxes are the character's own.
    expect(computeMeshBounds([box([-0.4, 0, 0], [0.4, 1.7, 0.2])])).toEqual({
      height: 1.7,
      centerX: 0,
      centerY: 0.85,
      width: 0.8,
    });
  });

  it("measures a character smaller than one unit as it is", () => {
    const small = computeMeshBounds([box([-0.2, 0.1, 0], [0.2, 0.7, 0.2])]);
    expect(small.height).toBeCloseTo(0.6, 9);
    expect(small.centerY).toBeCloseTo(0.4, 9);
  });

  it("takes the usual height for a file without a body", () => {
    expect(computeMeshBounds([])).toMatchObject({ height: 20, centerY: 10 });
    expect(computeMeshBounds([box([0, 0, 0], [0, 0, 0])]).height).toBe(20);
  });
});

describe("framings saved by an older version", () => {
  const MODEL = "ab12cd34ab12cd34";
  const withStore = async (
    saved: Record<string, unknown>,
    check: (store: ConfigStore, file: string) => Promise<void>,
  ): Promise<void> => {
    const dir = await mkdtemp(join(tmpdir(), "astra-frame-"));
    try {
      const file = join(dir, "config.json");
      await writeFile(file, JSON.stringify(saved), "utf8");
      const store = new ConfigStore(file);
      await store.load();
      await check(store, file);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  const framing = { scale: 1.6, offsetX: 0.2, offsetY: -0.3, rimLight: 1.4, outlineThickness: 0.5 };

  it("puts her back on the ring once and keeps her light and outline", async () => {
    await withStore({ avatarFraming: { [MODEL]: framing } }, async (store, file) => {
      expect(store.value.avatarFraming[MODEL]).toEqual({ ...framing, scale: 1, offsetX: 0, offsetY: 0 });
      const kept = { ...framing, scale: 1.2 };
      await store.update({ avatarFraming: { [MODEL]: kept } });
      await store.whenSaved();
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ avatarFraming: { [MODEL]: kept } });
      const again = new ConfigStore(file);
      await again.load();
      expect(again.value.avatarFraming[MODEL]).toEqual(kept);
    });
  });

  it("leaves a framing measured from the ring as it is", async () => {
    await withStore(
      { avatarFraming: { [MODEL]: framing }, avatarFramingFromRing: true },
      async (store) => {
        expect(store.value.avatarFraming[MODEL]).toEqual(framing);
      },
    );
  });
});
