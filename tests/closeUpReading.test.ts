import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FastOcr } from "../src/core/ocr.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import { Sight } from "../src/core/sight.ts";

/**
 * The address of a browser is read once more by itself, enlarged. A stand-in for Tesseract keeps
 * each picture it is given and answers with one word: the size of the picture, a tenth of the way
 * in from its left and top edges.
 */

let dir = "";
let given = "";
const oldPath = process.env.PATH;

const STAND_IN = `#!${process.execPath}
const { copyFileSync, readFileSync, readdirSync } = require("node:fs");
const [file, , , mode] = process.argv.slice(2);
const png = readFileSync(file);
const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
const name = "wide" + width + "high" + height;
copyFileSync(file, ${"`${process.env.GIVEN}/${readdirSync(process.env.GIVEN).length}-${name}-psm${mode}.png`"});
const box = [width / 10, height / 10, width / 2, height / 2].map(Math.round);
console.log(["level", "page", "block", "par", "line", "word", "left", "top", "width", "height", "conf", "text"].join("\\t"));
console.log([5, 1, 1, 1, 1, 1, ...box, 95, name].join("\\t"));
`;

const picture = (width: number, height: number): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 3, background: { r: 200, g: 200, b: 200 } } })
    .png()
    .toBuffer();

describe.skipIf(process.platform === "win32")("a strip read letter by letter", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-close-up-"));
    given = join(dir, "given");
    await writeFile(join(dir, "tesseract"), STAND_IN);
    await chmod(join(dir, "tesseract"), 0o755);
    vi.stubEnv("PATH", `${dir}${delimiter}${oldPath ?? ""}`);
    vi.stubEnv("GIVEN", given);
  });
  beforeEach(async () => {
    await rm(given, { recursive: true, force: true });
    await mkdir(given);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it("is enlarged for Tesseract as asked, and told in its own pixels", async () => {
    const ocr = new FastOcr({ cacheDir: join(dir, "models"), gpuBusy: () => true });
    const close = await ocr.recognize(await picture(400, 80), { enlarge: 3 });
    expect(await readdir(given)).toEqual(["0-wide1200high240-psm11.png"]);
    expect(close.boxes).toHaveLength(1);
    expect(close.boxes[0]).toMatchObject({ text: "wide1200high240", left: 40, top: 8, right: 240, bottom: 48 });
    await ocr.recognize(await picture(400, 80), { cropTopStrip: false });
    expect(await readdir(given)).toContain("1-wide400high80-psm11.png");
    await ocr.dispose();
  });

  describe("in a look", () => {
    // Two pixels a unit, as on a scaled screen.
    const desktop = { width: 500, height: 300 };
    const strip = { x: 100, y: 50, width: 200, height: 40 };
    const adapter = {
      screenCapture: {
        captureScreen: async (out: string) => void (await writeFile(out, await picture(1000, 600))),
      },
    } as unknown as PlatformAdapter;
    const sightFor = (): Sight =>
      new Sight(join(dir, "cache"), join(dir, "work"), {
        adapter,
        visionSidecar: { describeImage: async () => "a window", dispose: async () => undefined },
      });
    const lookAtWindow = (sight: Sight, options: object) =>
      sight.lookAtWindowWithSom({
        window: { x: 100, y: 50, width: 300, height: 200, app: "chrome", title: "Page" },
        desktop,
        controls: [],
        ...options,
      });

    it("stands where it is on the desktop, and is read for the size its text has", async () => {
      const sight = sightFor();
      for (const [dpiScale, size] of [
        [1, "wide600high120"],
        [1.5, "wide400high80"],
      ] as const) {
        const closeUps = [{ ...strip, dpiScale }];
        const place = { text: size, left: 120, top: 54, right: 220, bottom: 74 };
        const inWindow = await lookAtWindow(sight, { closeUps });
        expect(inWindow.closeUpWords).toEqual([place]);
        const onScreen = await sight.lookAtScreen(undefined, { desktop, closeUps });
        expect(onScreen.closeUpWords).toEqual([place]);
        // The picture as a whole is read as ever.
        expect(onScreen.words?.map((word) => word.text)).toContain("wide1000high600");
      }
    });

    it("is not read when nobody asks, nor told when it lies outside the picture", async () => {
      const sight = sightFor();
      expect(await lookAtWindow(sight, {})).not.toHaveProperty("closeUpWords");
      const outside = { ...strip, x: 480, y: 280 };
      expect((await lookAtWindow(sight, { closeUps: [outside] })).closeUpWords).toEqual([]);
      const pictures = await readdir(given);
      expect(pictures.filter((name) => !/wide(?:600|1200)high/.test(name))).toEqual([]);
    });

    it("shows nothing of what was blacked out", async () => {
      await lookAtWindow(sightFor(), {
        closeUps: [strip],
        maskRects: [{ x: 0, y: 0, width: 100, height: 200 }],
      });
      const cut = (await readdir(given)).find((name) => name.includes("wide600high120"));
      const { data, info } = await sharp(join(given, cut ?? ""))
        .raw()
        .toBuffer({ resolveWithObject: true });
      const at = (x: number): number => data[(60 * info.width + x) * info.channels] ?? -1;
      expect([at(100), at(500)]).toEqual([0, 200]);
    });
  });
});
