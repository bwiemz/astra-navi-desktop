import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import {
  brainChooser,
  engineAtStart,
  serveBrains,
  type BrainFileServer,
} from "./helpers/brainFileServer.ts";
import { GAMING_PC } from "./helpers/gamingPcHardware.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * "Let me talk sooner" in set-up, on the app's own handlers and engine: which files are asked
 * for, and when she changes over to the brain that arrived. The files come from this computer.
 */

let page: SettingsPage | null = null;
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  const closing = page;
  page = null;
  await closing?.close();
});

interface Rig {
  settings: SettingsPage;
  engine: LocalEngine;
  server: BrainFileServer;
  /** The names of the files that were asked for. */
  asked(): string[];
  /** All that is left of the file that comes in, and she has it. */
  arrives(): Promise<void>;
  choose(id: string): Promise<void>;
  pressDownload(): Promise<void>;
}

async function open(
  start: {
    install?: "new" | "set-up";
    here?: readonly ("small" | "standard")[];
    config?: Partial<Pick<Config, "brain" | "brainOnItsWay">>;
    whenIdle?: () => Promise<void>;
  } = {},
): Promise<Rig> {
  let engine: LocalEngine | null = null;
  let server: BrainFileServer | null = null;
  let send: SettingsPage["controller"]["sendDownloadProgress"] = () => undefined;
  const settings = await openSettingsPage({
    install: start.install ?? "set-up",
    hardwareProfile: GAMING_PC,
    seed: async ({ config }) => void (await config.update(start.config ?? {})),
    deps: async ({ config, dataDir }) => {
      const models = await import("../src/core/models.ts");
      server = await serveBrains(models);
      const modelsDir = join(dataDir, "models");
      await mkdir(modelsDir, { recursive: true });
      for (const id of start.here ?? []) {
        await writeFile(join(modelsDir, models.BRAIN_MODELS[id].fileName), server.bytesOf(id));
      }
      const made = await engineAtStart({
        config,
        modelsDir,
        ...(start.whenIdle ? { whenIdle: start.whenIdle } : {}),
        onDownload: (now) => send(now),
      });
      engine = made;
      cleanups.push(() => server?.close() ?? Promise.resolve(), () => made.dispose());
      return { engine: () => made, chooseBrain: brainChooser(config, () => made) };
    },
    beforeLoad: ({ controller }) => {
      send = (now) => controller.sendDownloadProgress(now);
    },
  });
  page = settings;
  if (!engine || !server) throw new Error("the page was opened without an engine");
  const files: BrainFileServer = server;
  const hers: LocalEngine = engine;
  return {
    settings,
    engine: hers,
    server: files,
    asked: () => files.asked.map(({ id }) => id),
    arrives: async () => {
      const before = hers.downloadState().arrived?.length ?? 0;
      await settings.until(() => files.sending() === 1, "a file to come in");
      files.finish();
      await settings.until(
        () => (hers.downloadState().arrived?.length ?? 0) > before,
        "the brain to arrive",
      );
      await settings.settle();
    },
    choose: async (id) => {
      settings.click(settings.query(`#brain-choices input[value="${id}"]`));
      await settings.settle();
    },
    pressDownload: async () => {
      settings.click("brain-get");
      await settings.settle();
    },
  };
}

/** Set-up with "Let me talk sooner", and its button pressed. */
async function sooner(start: Parameters<typeof open>[0] = {}): Promise<Rig> {
  const rig = await open({ install: "new", ...start });
  rig.settings.setChecked("wiz-early", true);
  await rig.settings.settle();
  expect(rig.asked()).toEqual([]);
  rig.settings.click("wiz-use-recommended");
  await rig.settings.until(() => rig.server.sending() === 1, "the small brain to come in");
  return rig;
}

const toCome = (tier: string, meanwhile: string): Partial<Config> => ({
  brain: meanwhile,
  brainOnItsWay: { tier, meanwhile },
});

describe("Set-up: a small brain first, the better one after it", () => {
  it("fetches the small brain, then the better one, never both at once, and nothing before the button", async () => {
    const { settings, asked, arrives, server } = await sooner();
    expect(asked()).toEqual(["small"]);
    expect(settings.text("wiz-dl-label")).toBe("Downloading her brain");
    await arrives();
    await settings.until(() => server.sending() === 1, "the better brain to come in");
    expect(asked()).toEqual(["small", "standard"]);
    expect(settings.text("wiz-dl-label")).toBe(
      "She can talk already. Another brain is on its way",
    );
  }, 60_000);

  it("uses the small brain at once, and changes to the better one only when she is not speaking", async () => {
    let speaking: Promise<void> = Promise.resolve();
    const { settings, engine, arrives } = await sooner({ whenIdle: () => speaking });
    const { config } = settings;
    await arrives();
    // Written down, so that a start after this one knows that a better one is still to come.
    await settings.until(() => engine.downloadState().uses === "small", "the small brain");
    expect(config.value).toMatchObject({
      brain: "small",
      brainOnItsWay: { tier: "standard", meanwhile: "small" },
    });

    let finishReply: () => void = () => undefined;
    speaking = new Promise<void>((done) => {
      finishReply = done;
    });
    await arrives();
    expect(engine.downloadState().uses).toBe("small");
    expect(config.value.brain).toBe("small");
    finishReply();
    await settings.until(() => engine.downloadState().uses === "standard", "the better brain");
    expect(config.value).toMatchObject({ brain: "standard", brainOnItsWay: null });
  }, 60_000);

  it("writes down what he asked for, and leaves his brain alone when he chose another one since", async () => {
    const { settings, engine, arrives } = await sooner();
    expect(settings.config.value.brainOnItsWay).toMatchObject({
      tier: "standard",
      meanwhile: "auto",
    });
    settings.choose("brain", "large");
    await settings.settle();
    await arrives();
    await arrives();
    await engine.brainDownloads.whenEnded();
    expect(engine.downloadState().uses).toBe("large");
    expect(settings.config.value).toMatchObject({ brain: "large", brainOnItsWay: null });
  }, 60_000);

  it("offers what was unfinished when the app was closed, and fetches it only when he goes on", async () => {
    const { settings, asked, server } = await open({
      here: ["small"],
      config: toCome("standard", "small"),
    });
    expect(settings.isShown("download-banner")).toBe(true);
    expect(settings.text("banner-dl-stats")).toMatch(/^Paused at 0 %/);
    expect(asked()).toEqual([]);
    settings.click("banner-dl-toggle");
    await settings.until(() => server.sending() === 1, "the download to go on");
    expect(asked()).toEqual(["standard"]);
  }, 60_000);

  it("still says so when he chose another brain since, and nothing any more once he gives it up", async () => {
    const { settings, asked } = await open({
      here: ["small"],
      config: { brain: "small", brainOnItsWay: { tier: "standard", meanwhile: "auto" } },
    });
    expect(settings.text("banner-dl-title")).toBe("Download paused");
    settings.click("banner-dl-stop");
    await settings.settle();
    expect(settings.config.value).toMatchObject({ brain: "small", brainOnItsWay: null });
    expect(settings.isShown("download-banner")).toBe(false);
    expect(asked()).toEqual([]);
  }, 60_000);

  it("goes on with this download when that brain is asked for alone, and makes way for any other", async () => {
    const { settings, server, asked, choose, pressDownload } = await open({
      here: ["small"],
      config: toCome("standard", "small"),
    });
    await choose("standard");
    await pressDownload();
    await settings.until(() => server.sending() === 1, "the download to go on");
    expect(asked()).toEqual(["standard"]);
    expect(settings.config.value.brain).toBe("small");

    await choose("large");
    await pressDownload();
    await settings.until(() => asked().length === 2, "the other brain");
    await settings.until(() => server.sending() === 1, "one download alone");
    expect(asked()).toEqual(["standard", "large"]);
    // She keeps the brain she has, and waits for the one he asked for last.
    expect(settings.config.value).toMatchObject({
      brain: "small",
      brainOnItsWay: { tier: "large", meanwhile: "small" },
    });
  }, 60_000);

  it("becomes his choice again when he asks for its brain after choosing another one", async () => {
    const { settings, engine, arrives, choose, pressDownload } = await open({
      here: ["small", "standard"],
      config: toCome("large", "small"),
    });
    expect(settings.controller.settingsView().brainOnItsWay).toBe("large");
    settings.choose("brain", "standard");
    await settings.settle();
    expect(settings.controller.settingsView().brainOnItsWay).toBeNull();

    const large = settings.query('#brain-choices input[value="large"]');
    await choose("large");
    expect(settings.text("brain-get")).toBe("Go on");
    settings.buttonById("brain-get").focus();
    await pressDownload();
    expect(settings.config.value).toMatchObject({
      brain: "standard",
      brainOnItsWay: { tier: "large", meanwhile: "standard" },
    });
    await settings.until(
      () => /^It is on its way/.test(settings.text("brain-choice-note")),
      "the download to go on",
    );
    expect(settings.text("brain-choice-note")).toBe(
      "It is on its way. She changes over to it by herself as soon as it is here.",
    );
    // The button has done its part and is gone: the keyboard is at the card it was about.
    expect(settings.isShown("brain-get")).toBe(false);
    expect(settings.document.activeElement).toBe(large);

    await arrives();
    await engine.brainDownloads.whenEnded();
    expect(engine.downloadState().uses).toBe("large");
    expect(settings.config.value).toMatchObject({ brain: "large", brainOnItsWay: null });
  }, 60_000);

  it("makes way for its own small brain when only that one is wanted after another choice", async () => {
    const { settings, engine, arrives, asked, choose, pressDownload } = await open({
      here: ["standard"],
      config: { brain: "auto", brainOnItsWay: { tier: "large", meanwhile: "auto", sooner: true } },
    });
    settings.choose("brain", "standard");
    await settings.settle();
    await choose("small");
    await pressDownload();
    await arrives();
    await engine.brainDownloads.whenEnded();
    // Going on with the two would fetch the large one too, and leave the small one unused.
    expect(asked()).toEqual(["small"]);
    expect(engine.downloadState().uses).toBe("small");
    expect(settings.config.value).toMatchObject({ brain: "small", brainOnItsWay: null });
  }, 60_000);

  it("can be given up for good once it is paused", async () => {
    const { settings, engine, server, asked } = await sooner();
    expect(settings.isShown("wiz-download-box")).toBe(true);
    expect(settings.isShown("wiz-dl-stop")).toBe(false);
    settings.click("wiz-dl-toggle");
    await settings.until(() => settings.text("wiz-dl-toggle") === "Go on", "the pause");
    settings.click("wiz-dl-stop");
    await settings.settle();
    expect(settings.isShown("wiz-download-box")).toBe(false);
    expect(settings.isShown("download-banner")).toBe(false);
    expect(settings.config.value.brainOnItsWay).toBeNull();
    await engine.brainDownloads.whenEnded();
    expect(server.sending()).toBe(0);
    expect(asked()).toEqual(["small"]);
  }, 60_000);
});
