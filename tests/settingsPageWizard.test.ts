import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HTMLProgressElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalEngine } from "../src/core/engine.ts";
import type * as models from "../src/core/models.ts";
import { BRAIN_MODELS, type BrainModel, type ResolvedModel } from "../src/core/models.ts";
import type { SettingsController } from "../src/main/settingsIpc.ts";
import {
  openSettingsPage,
  TEST_HARDWARE,
  type SettingsPage,
  type SettingsPageOptions,
} from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * Set-up and the brain download it starts, driven on the real page
 * (`tests/helpers/rendererHarness.ts`). The download is the engine's own (`LocalEngine`,
 * resumable, checked against its pinned SHA-256): the catalog entry is the real small
 * brain's with its address pointed at a server on 127.0.0.1 serving known bytes, as in
 * `tests/pinnedBrainDownload.test.ts`. llama.cpp is replaced by a stand-in that reports no
 * GPU and loads nothing.
 */

const stub = vi.hoisted(() => ({
  model: null as null | { url: string; sha256: string; sizeBytes: number },
}));

vi.mock("node-llama-cpp", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getLlama: async () => ({
      gpu: false,
      loadModel: async () => {
        throw new Error("test: no model is loaded here");
      },
    }),
  };
});

vi.mock("../src/core/models.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof models>();
  return {
    ...actual,
    resolveBrain: (choice: string, modelsDir: string, vram: number | null): ResolvedModel => {
      const real = actual.resolveBrain("small", modelsDir, vram);
      if (choice !== "small" || !stub.model || !real.download) {
        return actual.resolveBrain(choice as never, modelsDir, vram);
      }
      const download: BrainModel = { ...real.download, ...stub.model };
      return { ...real, download };
    },
  };
});

let page: SettingsPage | null = null;
const cleanups: (() => Promise<void>)[] = [];

async function open(options?: SettingsPageOptions): Promise<SettingsPage> {
  page = await openSettingsPage(options);
  return page;
}

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  stub.model = null;
});

/**
 * Serves the model on 127.0.0.1. With `stallAt`, the first request gets that many bytes and
 * then nothing more, so the download is still under way when Pause is pressed.
 */
async function serveModel(
  payload: Buffer,
  stallAt?: number,
): Promise<{ url: string; ranges: (string | null)[] }> {
  const ranges: (string | null)[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const range = req.headers.range ?? null;
    ranges.push(range);
    const start = Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0);
    if (start >= payload.length) {
      res.writeHead(416).end();
      return;
    }
    if (stallAt !== undefined && ranges.length === 1) {
      res.writeHead(200, { "content-length": String(payload.length) });
      res.write(payload.subarray(0, stallAt));
      return;
    }
    res.writeHead(start > 0 ? 206 : 200, {
      "content-length": String(payload.length - start),
      ...(start > 0
        ? { "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}` }
        : {}),
    });
    res.end(payload.subarray(start));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/${BRAIN_MODELS.small.fileName}`, ranges };
}

/** A new install whose Settings has the real engine, downloading into a temp folder. */
async function openWithEngine(): Promise<{ settings: SettingsPage; modelPath: string }> {
  const modelsDir = await mkdtemp(join(tmpdir(), "astra-renderer-brain-"));
  cleanups.push(() => rm(modelsDir, { recursive: true, force: true }));
  let engine: LocalEngine | null = null;
  let controller: SettingsController | null = null;
  const settings = await open({
    install: "new",
    deps: async () => {
      const { LocalEngine: Engine } = await import("../src/core/engine.ts");
      const made = new Engine({
        modelsDir,
        choice: "small",
        contextSize: 2048,
        idleUnloadMs: 0,
        onStatus: () => undefined,
        // As src/main/index.ts: each step of the download is sent to the Settings window.
        onDownloadUpdate: (download) => controller?.sendDownloadProgress(download),
      });
      engine = made;
      cleanups.push(() => made.dispose());
      return { engine: () => engine };
    },
    beforeLoad: (context) => {
      controller = context.controller;
    },
  });
  return { settings, modelPath: join(modelsDir, BRAIN_MODELS.small.fileName) };
}

const BRAIN_KEYWORDS = /download|warmup|two-stage-start|bootstrap|allow-helper/;

/** Calls that could fetch something, other than asking how a download stands. */
const fetches = (settings: SettingsPage): string[] =>
  settings
    .calls()
    .map((call) => call.channel)
    .filter((channel) => BRAIN_KEYWORDS.test(channel) && !/status|space/.test(channel));

const step = (settings: SettingsPage): string => settings.text("wiz-step-indicator");

describe("Settings: set-up on a new install", () => {
  it("opens over the page, asks one thing per step, and Finish marks set-up done", async () => {
    let avatarShown = 0;
    let importAsked = 0;
    const settings = await open({
      install: "new",
      deps: () => ({
        showAvatarWindow: () => {
          avatarShown += 1;
        },
        importModel: async () => {
          importAsked += 1;
        },
      }),
    });
    expect(settings.isShown("onboarding-wizard")).toBe(true);
    expect(step(settings)).toBe("Step 1 of 4");
    expect(settings.isShown("wiz-prev")).toBe(false);
    expect(settings.isShown("wiz-finish")).toBe(false);

    // Step 1: what suits this PC, how large it is, and the room on disk for it.
    expect(settings.text("wiz-hw-summary")).toBe(
      `I looked at your PC. With its ${TEST_HARDWARE.gpuName ?? ""}, the small brain suits it best.`,
    );
    expect(settings.text("wiz-size-line")).toBe("2.7 GB, downloaded once from Hugging Face");
    expect(settings.text("wiz-disk-status")).toMatch(/^(?:Enough|Not enough) space: .+ GB free/);
    expect(settings.text("wiz-use-recommended")).toBe("Download her brain (2.7 GB)");
    expect(settings.isShown("wiz-download-box")).toBe(false);

    // The numbers and the other choices wait under "More options".
    expect(settings.isShown("wiz-brain-select")).toBe(false);
    settings.query("#wiz-more").setAttribute("open", "");
    expect(settings.text("wiz-hw-found")).toBe("Test GPU 8GB with 8 GB, 16 GB of main memory");
    settings.click("wiz-hw-refresh");
    expect(settings.text("wiz-hw-summary")).toBe("I am looking at your PC.");
    await settings.settle();
    expect(settings.text("wiz-hw-summary")).toMatch(/^I looked at your PC\./);
    settings.click("wiz-preview-avatar");
    await settings.until(() => avatarShown === 1, "the avatar window to be asked for");

    // Step 2: what she calls the user is saved; the avatar import is asked of the app.
    settings.click("wiz-next");
    expect(step(settings)).toBe("Step 2 of 4");
    expect(settings.isShown("wiz-step-1")).toBe(false);
    expect(settings.isShown("wiz-step-2")).toBe(true);
    settings.fill("wiz-user-address", "Sam");
    await settings.settle();
    expect(settings.config.value.character.userAddress).toBe("Sam");
    expect(settings.input("char-userAddress").value).toBe("Sam");
    settings.click("wiz-import-avatar");
    await settings.until(() => importAsked === 1, "the avatar import to be asked for");

    // Step 3: the language is saved as it is chosen, listening is off until switched on, and
    // the optional installs are listed.
    settings.click("wiz-next");
    expect(step(settings)).toBe("Step 3 of 4");
    const languages = [...settings.select("wiz-language").options].map((option) => option.value);
    const other = languages.find((code) => code !== settings.config.value.language) ?? "";
    settings.choose("wiz-language", other);
    await settings.settle();
    expect(settings.config.value.language).toBe(other);
    expect(settings.select("language").value).toBe(other);
    expect(settings.input("wiz-always-listening").checked).toBe(false);
    settings.setChecked("wiz-always-listening", true);
    await settings.settle();
    expect(settings.config.value.voice.alwaysListening).toBe(true);
    expect(settings.input("alwaysListening").checked).toBe(true);
    expect(settings.queryAll("#wiz-bootstrap-list .wiz-service-row")).toHaveLength(4);

    // Step 4: whether she can answer, something to say first, and the check of her rules.
    settings.click("wiz-next");
    expect(step(settings)).toBe("Step 4 of 4");
    expect(settings.isShown("wiz-next")).toBe(false);
    expect(settings.isShown("wiz-finish")).toBe(true);
    await settings.settle();
    expect(settings.text("wiz-ready-line")).toMatch(/^I have no brain yet, so I cannot answer\./);
    expect(settings.text("wiz-stays-here")).toBe(
      "What you say stays on this PC unless you turn on an online service, and I ask before I change your files.",
    );
    expect(settings.queryAll("#wiz-first-tasks .first-task")).toHaveLength(3);
    expect(settings.text("wiz-audit-badge")).toMatch(/^(?:Checked|Look at \d+ rules?)$/);
    expect(settings.queryAll("#wiz-audit-findings li").length).toBeGreaterThan(0);
    settings.query("#wiz-audit-more").setAttribute("open", "");
    settings.click("wiz-audit-rerun");
    expect(settings.text("wiz-audit-badge")).toBe("Checking");
    await settings.settle();
    expect(settings.calls("settings:run-policy-audit")).toHaveLength(2);

    // Back and forward again, then Finish.
    settings.click("wiz-prev");
    expect(step(settings)).toBe("Step 3 of 4");
    settings.click("wiz-next");
    expect(settings.config.value.onboardingComplete).toBe(false);
    settings.click("wiz-finish");
    await settings.settle();
    expect(settings.isShown("onboarding-wizard")).toBe(false);
    expect(settings.config.value.onboardingComplete).toBe(true);
    expect((await settings.savedConfig())["onboardingComplete"]).toBe(true);
    expect(settings.strayErrors).toEqual([]);
  }, testLimit(30_000));

  it("downloads nothing when it is walked through without pressing a download button", async () => {
    const settings = await open({ install: "new" });
    for (let at = 1; at < 4; at += 1) {
      settings.click("wiz-next");
      await settings.settle();
    }
    settings.click("wiz-finish");
    await settings.settle();
    expect(settings.config.value.onboardingComplete).toBe(true);
    expect(fetches(settings)).toEqual([]);
    expect(Object.values(settings.config.value.helperModels).some(Boolean)).toBe(false);
    expect(settings.refusedRequests).toEqual([]);
  });

  it("stays open and says so when Finish could not be saved, and closes once it can", async () => {
    const settings = await open({ install: "new" });
    for (let at = 1; at < 4; at += 1) settings.click("wiz-next");
    expect(settings.text("wiz-finish-note")).toBe("");

    settings.failNext("settings:save", "The settings file is read-only.");
    settings.click("wiz-finish");
    await settings.settle();
    // Not finished, and the set-up is still in front to say so, with the reason.
    expect(settings.config.value.onboardingComplete).toBe(false);
    expect(settings.isShown("onboarding-wizard")).toBe(true);
    expect(settings.text("wiz-finish-note")).toContain("The settings file is read-only.");
    expect(settings.text("wiz-finish-note")).toMatch(/not marked finished/);
    expect(settings.strayErrors).toEqual([]);

    settings.click("wiz-finish");
    await settings.settle();
    expect(settings.isShown("onboarding-wizard")).toBe(false);
    expect(settings.config.value.onboardingComplete).toBe(true);
    // Opened again later, it starts at the beginning and the old refusal is gone.
    settings.click("open-wizard");
    expect(step(settings)).toBe("Step 1 of 4");
    expect(settings.text("wiz-finish-note")).toBe("");
  });

  it("can be left at any step, stays closed while the page redraws, and goes on where it was left", async () => {
    const settings = await open({ install: "new" });
    settings.click("wiz-next");
    settings.click("wiz-next");
    expect(step(settings)).toBe("Step 3 of 4");
    settings.click("wiz-skip");
    expect(settings.isShown("onboarding-wizard")).toBe(false);
    expect(settings.config.value.onboardingComplete).toBe(false);

    // A redraw (any saved switch) does not bring it back over the page.
    settings.setChecked("doNotDisturb", true);
    await settings.settle();
    expect(settings.isShown("onboarding-wizard")).toBe(false);

    settings.click("open-wizard");
    expect(settings.isShown("onboarding-wizard")).toBe(true);
    expect(step(settings)).toBe("Step 3 of 4");

    // Escape leaves it as well, and the page behind it can be used again.
    const main = settings.query("#control-center-main").closest("body > *");
    expect(main?.getAttribute("aria-hidden")).toBe("true");
    settings.press("wiz-next", "Escape");
    expect(settings.isShown("onboarding-wizard")).toBe(false);
    expect(main?.getAttribute("aria-hidden")).toBeNull();
  });

  it("stays shut on an install that finished set-up", async () => {
    const settings = await open();
    expect(settings.isShown("onboarding-wizard")).toBe(false);
    expect(settings.isShown("download-banner")).toBe(false);
  });

  it("offers a small brain first beside a larger one, with what both take, and starts it only on the button", async () => {
    const settings = await open({
      install: "new",
      hardwareProfile: {
        ...TEST_HARDWARE,
        gpuName: "Test GPU 24GB",
        totalVramBytes: 24 * 1024 ** 3,
        freeVramBytes: 23 * 1024 ** 3,
      },
    });
    expect(settings.text("wiz-hw-summary")).toContain("the middle brain suits it best");
    expect(settings.isShown("wiz-early-row")).toBe(true);
    expect(settings.input("wiz-early").checked).toBe(false);
    expect(settings.text("wiz-early-text")).toContain("(2.7 GB more)");
    expect(settings.text("wiz-use-recommended")).toBe("Download her brain (5.7 GB)");

    settings.setChecked("wiz-early", true);
    expect(settings.text("wiz-use-recommended")).toBe("Download her brain (8.4 GB)");
    expect(fetches(settings)).toEqual([]);

    // Refused here, so that the test fetches nothing: what is asked for is what counts.
    settings.failNext("onboarding:two-stage-start", "The models folder is read-only.");
    settings.click("wiz-use-recommended");
    await settings.settle();
    expect(settings.calls("onboarding:two-stage-start").map((call) => call.args)).toEqual([
      [{ primaryTier: "standard" }],
    ]);
    expect(settings.calls("settings:download-brain")).toEqual([]);
    expect(settings.text("wiz-hw-reason")).toBe("The models folder is read-only.");

    // The small one alone needs no smaller one before it.
    settings.query("#wiz-more").setAttribute("open", "");
    settings.choose("wiz-brain-select", "small");
    await settings.settle();
    expect(settings.isShown("wiz-early-row")).toBe(false);
    expect(settings.text("wiz-use-recommended")).toBe("Download her brain (2.7 GB)");
  });

  it("shows both parts of such a download, and says at the end that she can answer already", async () => {
    const settings = await open({ install: "new" });
    const part = (id: string, phase: string, received: number): Record<string, unknown> => ({
      artifact: { id, label: id },
      phase,
      receivedBytes: received * 1e9,
      totalBytes: 10e9,
      etaSeconds: 600,
    });
    const push = async (state: string, first: string, received: number): Promise<void> => {
      settings.push("onboarding:two-stage-progress", {
        state,
        error: null,
        stage1: part("small", first, first === "ready" ? 10 : received),
        stage2: part("standard", "downloading", first === "ready" ? received : 0),
      });
      await settings.settle();
    };
    await push("stage1-downloading", "downloading", 5);
    expect(settings.text("wiz-dl-label")).toBe("Downloading her brain");
    expect(settings.text("wiz-dl-stats")).toBe("50 %, 5.0 GB of 10 GB, about 10 minutes left");

    await push("stage1-ready-stage2-downloading", "ready", 2);
    expect(settings.text("wiz-dl-label")).toBe(
      "She can talk already. A better brain is on its way",
    );
    expect(settings.text("wiz-dl-stats")).toBe("20 %, 2.0 GB of 10 GB, about 10 minutes left");
    for (let at = 1; at < 4; at += 1) settings.click("wiz-next");
    expect(settings.text("wiz-ready-line")).toBe(
      "You can talk to me already. My better brain is still on its way.",
    );
  });
});

describe("Settings: the brain download, with Pause and Go on", () => {
  it("starts from the set-up, pauses and goes on from its buttons, and is ready only once the file matches its checksum", async () => {
    const payload = randomBytes(512 * 1024);
    const stallAt = 200 * 1024;
    const server = await serveModel(payload, stallAt);
    stub.model = {
      url: server.url,
      sha256: createHash("sha256").update(payload).digest("hex"),
      sizeBytes: payload.length,
    };
    const { settings, modelPath } = await openWithEngine();
    expect(settings.isShown("wiz-download-box")).toBe(false);
    expect(settings.isShown("download-banner")).toBe(false);

    // The room on disk is checked for the brain chosen in the list.
    settings.query("#wiz-more").setAttribute("open", "");
    settings.choose("wiz-brain-select", "small");
    await settings.settle();
    expect(settings.text("wiz-disk-status")).toMatch(/^Enough space: .+ free$/);

    settings.click("wiz-use-recommended");
    await settings.until(
      () => /^\d+ %, /.test(settings.text("wiz-dl-stats")) && server.ranges.length === 1,
      "the download to be under way",
      20_000,
    );
    expect(settings.config.value.brain).toBe("small");
    expect(settings.text("wiz-hw-reason")).toBe(
      "It goes on by itself. Let's do the rest meanwhile.",
    );
    expect(settings.text("wiz-dl-label")).toBe("Downloading her brain");
    expect(settings.text("wiz-dl-toggle")).toBe("Pause");
    expect(settings.isShown("download-banner")).toBe(true);
    expect(settings.text("banner-dl-title")).toBe("Downloading her brain");
    expect(settings.text("banner-dl-toggle")).toBe("Pause");
    await settings.until(
      async () => (await stat(`${modelPath}.part`).catch(() => null))?.size === stallAt,
      "the first part to be on disk",
      20_000,
    );

    // Pause, from the set-up's button: it stops, keeps what it has, and both buttons say "Go on".
    settings.click("wiz-dl-toggle");
    await settings.until(
      () => settings.text("wiz-dl-toggle") === "Go on",
      "the download to pause",
      20_000,
    );
    expect(settings.text("wiz-dl-stats")).toMatch(/^Paused at \d+ %, .+\. What is here is kept\.$/);
    expect(settings.text("banner-dl-title")).toBe("Download paused");
    expect(settings.text("banner-dl-toggle")).toBe("Go on");
    // The bar and the words give the same figure.
    const percent = Number(/^Paused at (\d+) %/.exec(settings.text("wiz-dl-stats"))?.[1]);
    expect(settings.query<HTMLProgressElement>("#banner-dl-bar").value).toBe(percent);
    expect(settings.query<HTMLProgressElement>("#wiz-dl-bar").value).toBe(percent);
    expect((await stat(`${modelPath}.part`)).size).toBe(stallAt);
    expect(existsSync(modelPath)).toBe(false);
    expect(server.ranges).toHaveLength(1);

    // Go on, from the notice's button (the set-up put away): it asks for the rest only.
    settings.click("wiz-skip");
    settings.click("banner-dl-toggle");
    await settings.until(
      () => !settings.isShown("download-banner"),
      "the download to finish",
      30_000,
    );
    expect(server.ranges).toEqual([null, `bytes=${stallAt}-`]);
    // The notice goes once it is done; the set-up, opened again, says it is ready.
    settings.click("open-wizard");
    await settings.settle();
    expect(settings.text("wiz-dl-stats")).toBe("It is here and checked.");
    expect(settings.isShown("wiz-dl-toggle")).toBe(false);
    expect((await readFile(modelPath)).equals(payload)).toBe(true);
    expect(existsSync(`${modelPath}.part`)).toBe(false);
    expect(settings.refusedRequests).toEqual([]);
  }, 60_000);

  it("says so when the download cannot be started, paused or resumed", async () => {
    const payload = randomBytes(64 * 1024);
    const server = await serveModel(payload, 16 * 1024);
    stub.model = {
      url: server.url,
      sha256: createHash("sha256").update(payload).digest("hex"),
      sizeBytes: payload.length,
    };
    const { settings } = await openWithEngine();
    settings.query("#wiz-more").setAttribute("open", "");
    settings.choose("wiz-brain-select", "small");
    await settings.settle();

    settings.failNext("settings:download-brain", "The models folder is read-only.");
    settings.click("wiz-use-recommended");
    await settings.settle();
    expect(settings.text("wiz-hw-reason")).toBe("The models folder is read-only.");
    expect(server.ranges).toEqual([]);

    settings.click("wiz-use-recommended");
    await settings.until(() => server.ranges.length === 1, "the download to start", 20_000);
    await settings.until(() => settings.text("wiz-dl-toggle") === "Pause", "the Pause button");
    settings.failNext("settings:download-pause", "The download did not answer.");
    settings.click("wiz-dl-toggle");
    await settings.settle();
    expect(settings.text("wiz-dl-stats")).toBe("The download did not answer.");
    expect(settings.text("banner-dl-stats")).toBe("The download did not answer.");

    // The button still works after the failure.
    settings.click("wiz-dl-toggle");
    await settings.until(() => settings.text("wiz-dl-toggle") === "Go on", "the pause", 20_000);
    expect(settings.strayErrors).toEqual([]);
  }, 60_000);
});
