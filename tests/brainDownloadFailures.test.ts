import { readdirSync, statSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalEngine } from "../src/core/engine.ts";
import type { SettingsController } from "../src/main/settingsIpc.ts";
import { NO_BRAIN_DOWNLOAD, whyItStopped } from "../src/shared/brainDownload.ts";
import type { SettingsBridge } from "../src/shared/settings.ts";
import {
  brainChooser,
  engineAtStart,
  serveBrains,
  type BrainFileServer,
} from "./helpers/brainFileServer.ts";
import { GAMING_PC } from "./helpers/gamingPcHardware.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/** What he reads, and which button he gets, when a download of her brain comes to nothing. */

let page: SettingsPage;
let controller: SettingsController;
let server: BrainFileServer;
let modelsDir = "";
let engine: LocalEngine;

beforeEach(async () => {
  page = await openSettingsPage({
    hardwareProfile: GAMING_PC,
    seed: ({ config }) => config.update({ brain: "small" }).then(() => undefined),
    deps: ({ config }) => ({
      engine: () => engine,
      chooseBrain: brainChooser(config, () => engine),
    }),
    beforeLoad: async (context) => {
      controller = context.controller;
      modelsDir = join(context.dataDir, "models");
      await mkdir(modelsDir, { recursive: true });
      server = await serveBrains(await import("../src/core/models.ts"));
      engine = await engineAtStart({
        config: context.config,
        modelsDir,
        onDownload: (now) => controller.sendDownloadProgress(now),
      });
    },
  });
}, 60_000);

afterEach(async () => {
  await engine.dispose();
  await server.close();
  await page.close();
}, 60_000);

const until = (state: string): Promise<void> =>
  page.until(() => engine.downloadState().state === state, state);

/** Asks for the small brain, or presses the button that is there, until its file comes in. */
async function untilItComesIn(press: () => unknown): Promise<void> {
  press();
  await page.until(() => server.sending() === 1, "the file");
}

const download = (): Promise<void> =>
  untilItComesIn(() => void engine.startBackgroundDownload("small"));

/** What the notice above every page says once the download has stopped, and its buttons. */
async function whatHeReads(): Promise<{ line: string; buttons: string[]; machine: string }> {
  await until("error");
  await page.settle();
  expect(page.text("banner-dl-title")).toBe("Download stopped");
  return {
    line: page.text("banner-dl-stats").replace(/^It stopped at \d+ %, [^,]+ GB of [\d.]+ GB\. /, ""),
    buttons: ["banner-dl-toggle", "banner-dl-stop"]
      .filter((id) => page.isShown(id))
      .map((id) => page.text(id)),
    machine: page.query("#banner-dl-stats + .machine-words > p").textContent,
  };
}

const files = (): Promise<string[]> => readdir(modelsDir);

describe("a download of her brain that comes to nothing", () => {
  it("goes on where it stopped when the connection was lost", async () => {
    await download();
    await page.until(
      // A small file of its own is written anew meanwhile: it may be gone once its name is read.
      () => readdirSync(modelsDir).some((name) => (statSync(join(modelsDir, name), { throwIfNoEntry: false })?.size ?? 0) > 0),
      "its first bytes on the disk",
    );
    server.cut();
    expect(await whatHeReads()).toEqual({
      line: "The internet or the other computer did not answer.",
      buttons: ["Try again", "Cancel"],
      machine: "terminated",
    });
    await untilItComesIn(() => page.click("banner-dl-toggle"));
    expect(server.asked.at(-1)?.from).toBeGreaterThan(0);
    server.finish();
    await until("ready");
  }, 60_000);

  it("keeps nothing of a file that is not what it should be, and fetches it anew", async () => {
    await download();
    server.cut();
    await until("error");
    server.spoil(true);
    await page.settle();
    await untilItComesIn(() => page.click("banner-dl-toggle"));
    server.finish();
    const read = await whatHeReads();
    expect(read).toMatchObject({
      line: "A downloaded file is damaged or was changed, so she did not use it.",
      buttons: ["Try again", "Cancel"],
    });
    expect(read.machine).toContain("does not match the SHA-256");
    expect(await files()).toEqual([]);

    server.spoil(false);
    await untilItComesIn(() => page.click("banner-dl-toggle"));
    expect(server.asked.at(-1)?.from).toBe(0);
    server.finish();
    await until("ready");
    expect(page.isShown("download-banner")).toBe(false);
  }, 60_000);

  it("asks for nothing that does not fit on the disk, and says how much is missing", async () => {
    const { BRAIN_MODELS: catalogue } = await import("../src/core/models.ts");
    Object.assign(catalogue.small, { sizeBytes: 1e15 });
    await engine.startBackgroundDownload("small");
    const read = await whatHeReads();
    expect(read.line).toMatch(/^Not enough space: [\d.]+ GB free, it needs 1100000 GB\.$/);
    expect(read.buttons).toEqual(["Try again", "Cancel"]);
    expect(server.asked).toEqual([]);
    page.click("banner-dl-stop");
    await until("idle");
  }, 60_000);

  it("offers a brain again whose file was deleted since", async () => {
    await download();
    server.finish();
    await until("ready");
    for (const name of await files()) await rm(join(modelsDir, name));
    expect(engine.downloadState().state).toBe("idle");
    const { failureWords } = await import("../src/core/failureWords.ts");
    const refusal: unknown = await engine.session("You are Astra.").catch((error: unknown) => error);
    expect(failureWords(refusal)).toMatchObject({
      sentence: "Her brain is not on this PC yet, so she cannot answer.",
      button: "Choose a brain",
    });
    const { aichanSettings: bridge } = page.window as unknown as { aichanSettings: SettingsBridge };
    expect((await bridge.checkDiskSpace("small")).alreadyDownloaded).toBe(false);
    expect(server.asked).toHaveLength(1);
    await download();
    expect(server.asked).toHaveLength(2);
  }, 60_000);
});

describe("why a download stopped, in one sentence", () => {
  it.each([
    ["ENOSPC: no space left on device, write", "There is no space left on the disk."],
    ["fetch failed", "The internet or the other computer did not answer."],
    [
      "Model download failed with HTTP 503 (https://example.com/x.gguf).",
      "The website answered, but did not send the file.",
    ],
    ["The download was stopped by a repair.", "The download was stopped by a repair."],
    [null, "It goes on where it stopped."],
  ])("%s", (error, sentence) => {
    expect(whyItStopped({ ...NO_BRAIN_DOWNLOAD, state: "error", error })).toBe(sentence);
  });
});
