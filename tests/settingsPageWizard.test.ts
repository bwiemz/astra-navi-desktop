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

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * The 60-second setup wizard and the brain download it starts, driven on the real page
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

describe("Settings: the setup wizard on a new install", () => {
  it("opens over the page, walks its four steps with what it found, and Finish marks setup done", async () => {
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
    expect(settings.text("wiz-step-indicator")).toBe("Step 1 of 4");
    expect(settings.buttonById("wiz-prev").disabled).toBe(true);
    expect(settings.isShown("wiz-finish")).toBe(false);

    // Step 1: the hardware it was given, and the room on disk for the chosen brain.
    expect(settings.text("wiz-hw-summary")).toBe(
      `Detected: ${TEST_HARDWARE.gpuName ?? ""} (7/8 GB VRAM free), 16 GB RAM, 8 threads, 40 GB/s.`,
    );
    expect(settings.text("wiz-hw-reason")).not.toBe("");
    settings.click("wiz-hw-refresh");
    expect(settings.text("wiz-hw-summary")).toBe(
      "Probing GPU VRAM, memory bandwidth, and system RAM…",
    );
    await settings.settle();
    expect(settings.text("wiz-hw-summary")).toMatch(/^Detected: /);
    expect(settings.isShown("wiz-download-box")).toBe(false);
    settings.click("wiz-preview-avatar");
    await settings.until(() => avatarShown === 1, "the avatar window to be asked for");

    // Step 2: the language is saved as it is chosen; the avatar import is asked of the app.
    settings.click("wiz-next");
    expect(settings.text("wiz-step-indicator")).toBe("Step 2 of 4");
    expect(settings.isShown("wiz-step-1")).toBe(false);
    expect(settings.isShown("wiz-step-2")).toBe(true);
    const languages = [...settings.select("wiz-language").options].map((option) => option.value);
    const other = languages.find((code) => code !== settings.config.value.language) ?? "";
    settings.choose("wiz-language", other);
    await settings.settle();
    expect(settings.config.value.language).toBe(other);
    expect(settings.select("language").value).toBe(other);
    settings.click("wiz-import-avatar");
    await settings.until(() => importAsked === 1, "the avatar import to be asked for");

    // Step 3: always listening is off until ticked; the optional installs are listed.
    settings.click("wiz-next");
    expect(settings.text("wiz-step-indicator")).toBe("Step 3 of 4");
    expect(settings.input("wiz-always-listening").checked).toBe(false);
    settings.setChecked("wiz-always-listening", true);
    await settings.settle();
    expect(settings.config.value.voice.alwaysListening).toBe(true);
    expect(settings.input("alwaysListening").checked).toBe(true);
    expect(settings.queryAll("#wiz-bootstrap-list .wiz-service-row")).toHaveLength(4);

    // Step 4: the rules check runs, and can be run again.
    settings.click("wiz-next");
    expect(settings.text("wiz-step-indicator")).toBe("Step 4 of 4");
    expect(settings.isShown("wiz-next")).toBe(false);
    expect(settings.isShown("wiz-finish")).toBe(true);
    await settings.settle();
    expect(settings.text("wiz-audit-badge")).toMatch(
      /^(PASS|REVIEW) \(\d+ critical, \d+ warnings\)$/,
    );
    expect(settings.queryAll("#wiz-audit-findings li").length).toBeGreaterThan(0);
    settings.click("wiz-audit-rerun");
    expect(settings.text("wiz-audit-badge")).toBe("Checking…");
    await settings.settle();
    expect(settings.calls("settings:run-policy-audit")).toHaveLength(2);

    // Back and forward again, then Finish.
    settings.click("wiz-prev");
    expect(settings.text("wiz-step-indicator")).toBe("Step 3 of 4");
    settings.click("wiz-next");
    expect(settings.config.value.onboardingComplete).toBe(false);
    settings.click("wiz-finish");
    await settings.settle();
    expect(settings.isShown("onboarding-wizard")).toBe(false);
    expect(settings.config.value.onboardingComplete).toBe(true);
    expect((await settings.savedConfig())["onboardingComplete"]).toBe(true);
  });

  it("stays open and says so when Finish could not be saved, and closes once it can", async () => {
    const settings = await open({ install: "new" });
    for (let step = 1; step < 4; step += 1) settings.click("wiz-next");
    expect(settings.text("wiz-finish-note")).toBe("");

    settings.failNext("settings:save", "The settings file is read-only.");
    settings.click("wiz-finish");
    await settings.settle();
    // Not finished, and the wizard is still in front to say so, with the reason.
    expect(settings.config.value.onboardingComplete).toBe(false);
    expect(settings.isShown("onboarding-wizard")).toBe(true);
    expect(settings.text("wiz-finish-note")).toContain("The settings file is read-only.");
    expect(settings.text("wiz-finish-note")).toMatch(/not marked finished/);
    expect(settings.strayErrors).toEqual([]);

    settings.click("wiz-finish");
    await settings.settle();
    expect(settings.isShown("onboarding-wizard")).toBe(false);
    expect(settings.config.value.onboardingComplete).toBe(true);
    // Opened again later, the old refusal is not still written there.
    settings.click("open-wizard");
    expect(settings.text("wiz-finish-note")).toBe("");
  });

  it("closes without finishing, stays closed while the page redraws, and reopens from its button", async () => {
    const settings = await open({ install: "new" });
    settings.click("wiz-skip");
    expect(settings.isShown("onboarding-wizard")).toBe(false);
    expect(settings.config.value.onboardingComplete).toBe(false);

    // A redraw (any saved switch) does not bring it back over the page.
    settings.setChecked("doNotDisturb", true);
    await settings.settle();
    expect(settings.isShown("onboarding-wizard")).toBe(false);

    settings.click("open-wizard");
    expect(settings.isShown("onboarding-wizard")).toBe(true);
    expect(settings.text("wiz-step-indicator")).toBe("Step 1 of 4");
    settings.click("wiz-minimize");
    expect(settings.isShown("onboarding-wizard")).toBe(false);
  });

  it("stays shut on an install that finished setup", async () => {
    const settings = await open();
    expect(settings.isShown("onboarding-wizard")).toBe(false);
    expect(settings.isShown("download-banner")).toBe(false);
  });
});

describe("Settings: the brain download, with Pause and Resume", () => {
  it("starts from the wizard, pauses and resumes from its buttons, and is ready only once the file matches its checksum", async () => {
    const payload = randomBytes(512 * 1024);
    const stallAt = 200 * 1024;
    const server = await serveModel(payload, stallAt);
    stub.model = {
      url: server.url,
      sha256: createHash("sha256").update(payload).digest("hex"),
      sizeBytes: payload.length,
    };
    const { settings, modelPath } = await openWithEngine();
    const label = BRAIN_MODELS.small.label;
    expect(settings.isShown("wiz-download-box")).toBe(false);
    expect(settings.isShown("download-banner")).toBe(false);

    // The room on disk is checked for the brain chosen in the list.
    settings.choose("wiz-brain-select", "small");
    await settings.settle();
    expect(settings.text("wiz-disk-status")).toMatch(/^Disk space: .+ free \(need .+ — OK\)\.$/);

    settings.click("wiz-use-recommended");
    await settings.until(
      () => /^\d+% · /.test(settings.text("wiz-dl-stats")) && server.ranges.length === 1,
      "the download to be under way",
      20_000,
    );
    expect(settings.config.value.brain).toBe("small");
    expect(settings.text("wiz-hw-reason")).toContain('Downloading "small" in the background');
    expect(settings.text("wiz-dl-label")).toBe(label);
    expect(settings.text("wiz-dl-toggle")).toBe("Pause");
    expect(settings.isShown("download-banner")).toBe(true);
    expect(settings.text("banner-dl-title")).toBe(`Downloading ${label}…`);
    expect(settings.text("banner-dl-toggle")).toBe("Pause");
    await settings.until(
      async () => (await stat(`${modelPath}.part`).catch(() => null))?.size === stallAt,
      "the first part to be on disk",
      20_000,
    );

    // Pause, from the wizard's button: it stops, keeps what it has, and both buttons say Resume.
    settings.click("wiz-dl-toggle");
    await settings.until(
      () => settings.text("wiz-dl-toggle") === "Resume",
      "the download to pause",
      20_000,
    );
    expect(settings.text("wiz-dl-stats")).toMatch(/^Paused at \d+% \(/);
    expect(settings.text("banner-dl-title")).toBe(`Paused: ${label}`);
    expect(settings.text("banner-dl-toggle")).toBe("Resume");
    // The bar and the words give the same figure.
    const percent = Number(/^Paused at (\d+)%/.exec(settings.text("wiz-dl-stats"))?.[1]);
    expect(settings.query<HTMLProgressElement>("#banner-dl-bar").value).toBe(percent);
    expect(settings.query<HTMLProgressElement>("#wiz-dl-bar").value).toBe(percent);
    expect((await stat(`${modelPath}.part`)).size).toBe(stallAt);
    expect(existsSync(modelPath)).toBe(false);
    expect(server.ranges).toHaveLength(1);

    // Resume, from the banner's button (the wizard put away): it asks for the rest only.
    settings.click("wiz-minimize");
    settings.click("banner-dl-toggle");
    await settings.until(
      () => !settings.isShown("download-banner"),
      "the download to finish",
      30_000,
    );
    expect(server.ranges).toEqual([null, `bytes=${stallAt}-`]);
    // The banner goes once it is done; the wizard, opened again, says it is ready.
    settings.click("open-wizard");
    await settings.settle();
    expect(settings.text("wiz-dl-stats")).toMatch(/^Ready on disk \(/);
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
    await settings.until(() => settings.text("wiz-dl-toggle") === "Resume", "the pause", 20_000);
    expect(settings.strayErrors).toEqual([]);
  }, 60_000);
});
