/**
 * G28: the "Full frame rate on any refresh rate" setting reaches her stage. It is off by default
 * (strict pacing), and turning it on or off in the saved settings tells the stage on the next app
 * state, the way "Low-power 3D stage" does.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { standInStage } from "./helpers/stageStandIn.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

let page: CompanionPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

describe("Full frame rate on any refresh rate reaches the stage", () => {
  it(
    "is off at first, and follows the saved setting both ways",
    async () => {
      page = await openCompanionPage();
      const stage = standInStage();
      expect(page.config.value.stageFullFrameRate).toBe(false);
      expect(stage.callsOf("setFullFrameRate").at(-1)).toEqual([false]);

      await page.config.update({ stageFullFrameRate: true });
      page.pushAppState();
      await page.settle();
      expect(stage.callsOf("setFullFrameRate").at(-1)).toEqual([true]);

      await page.config.update({ stageFullFrameRate: false });
      page.pushAppState();
      await page.settle();
      expect(stage.callsOf("setFullFrameRate").at(-1)).toEqual([false]);
    },
    testLimit(25_000),
  );
});
