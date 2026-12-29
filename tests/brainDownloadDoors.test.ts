import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine, ModelDownloadState } from "../src/core/engine.ts";
import * as models from "../src/core/models.ts";
import { buildBrainDownloadRpcHandlers } from "../src/daemon/handlers/brainDownloadRpc.ts";
import { DaemonIpcClient, DaemonIpcServer } from "../src/daemon/ipcServer.ts";
import { brainDownloadDoor, brainDownloadTeller, pickBrain } from "../src/main/brainDownloadDoor.ts";
import {
  brainNotHereWords,
  comingBrain,
  GO_ON_WITH_DOWNLOAD,
  NO_BRAIN_DOWNLOAD,
  type ComingBrain,
  type ModelDownloadStatusView,
} from "../src/shared/brainDownload.ts";
import { engineAtStart, serveBrains, type BrainFileServer } from "./helpers/brainFileServer.ts";

/**
 * The other ways to the one download of her brain: the command line, an app that is attached to
 * the background service, and the tray. Each asks the owner and shows what the owner says.
 */

let folder = "";
let config: ConfigStore;
let files: BrainFileServer;
let engine: LocalEngine;
let told: ModelDownloadState[] = [];

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "astra-brain-doors-"));
  config = new ConfigStore(join(folder, "config.json"));
  await config.load();
  await mkdir(join(folder, "models"));
  files = await serveBrains(models);
  told = [];
  engine = await engineAtStart({
    config,
    modelsDir: join(folder, "models"),
    onDownload: (now) => told.push(now),
  });
});

afterEach(async () => {
  await engine.dispose();
  await files.close();
  await rm(folder, { recursive: true, force: true });
});

/** Until the owner says so: the bytes come over a real connection. */
const until = (state: ModelDownloadState["state"]): Promise<void> =>
  vi.waitFor(() => expect(engine.downloadState().state).toBe(state), 10_000);

/** Runs `use` beside a background service that has this engine. */
async function withDaemon(use: (client: () => DaemonIpcClient) => Promise<void>): Promise<void> {
  const where = { socketPath: join(folder, "daemon.sock"), tokenFile: join(folder, "daemon.token") };
  const handlers = {
    ...buildBrainDownloadRpcHandlers(() => engine),
    "daemon.status": () => ({ ok: true }),
  };
  const server = new DaemonIpcServer({ ...where, handlers });
  await server.start();
  try {
    await use(() => new DaemonIpcClient(where));
  } finally {
    await server.stop();
  }
}

describe("astra models brain", () => {
  it("asks the download that the app shows, and says the same of it", async () => {
    await withDaemon(async (createClient) => {
      const cli = async (...words: string[]): Promise<string> => {
        const said: string[] = [];
        const out = { write: (text: string) => said.push(text) };
        await runCli(["models", "brain", ...words], {
          dataDir: folder,
          createClient,
          stdout: out as never,
          stderr: out as never,
        });
        return said.join("");
      };
      expect(await cli()).toContain('No brain is being downloaded. She uses "auto".');

      expect(await cli("download", "small")).toContain("Downloading ");
      await until("downloading");
      // She says so before her request has reached the other computer.
      await vi.waitFor(() => expect(files.sending()).toBe(1), 10_000);
      expect(files.asked.map(({ id }) => id)).toEqual(["small"]);

      const paused = await cli("pause");
      expect(paused).toContain("Paused. ");
      expect(paused).toContain("astra models brain resume");
      expect(engine.downloadState().state).toBe("paused");
      expect(JSON.parse(await cli("status", "--json"))).toMatchObject({
        via: "daemon",
        state: "paused",
        tier: "small",
      });

      await cli("resume");
      await vi.waitFor(() => expect(files.sending()).toBe(1), 10_000);
      files.cut();
      await until("error");
      expect(await cli()).toContain("The internet or the other computer did not answer.");

      await cli("resume");
      await vi.waitFor(() => expect(files.sending()).toBe(1), 10_000);
      files.finish();
      await until("ready");
      expect(await cli()).toContain("is here and checked.");
    });
  }, 60_000);

  it("fetches nothing for a word it does not know", async () => {
    await withDaemon(async (createClient) => {
      const quiet = { write: () => true };
      for (const words of [["fetch"], ["download", "no-such-brain"]]) {
        const code = await runCli(["models", "brain", ...words], {
          dataDir: folder,
          createClient,
          stdout: quiet as never,
          stderr: quiet as never,
        });
        expect(code, words.join(" ")).not.toBe(0);
      }
      expect(files.asked).toEqual([]);
      expect(engine.downloadState().state).toBe("idle");
    });
  }, 60_000);
});

describe("an app attached to the background service", () => {
  it("asks the service's download, not one of its own", async () => {
    await withDaemon(async (createClient) => {
      const client = createClient();
      await client.connect();
      try {
        const door = brainDownloadDoor({ engine: () => null, attachedClient: () => client });
        expect(await door("download", { tier: "small" })).toMatchObject({ tier: "small" });
        await until("downloading");
        expect(await door("pause")).toMatchObject({ state: "paused" });
        expect(await door("cancel")).toMatchObject({ state: "idle" });
        expect(engine.downloadState().state).toBe("idle");
      } finally {
        await client.close();
      }
    });
  }, 60_000);

  it("shows no download, and starts none, while she is not running", async () => {
    const door = brainDownloadDoor({ engine: () => null });
    expect(await door("status")).toEqual(NO_BRAIN_DOWNLOAD);
    await expect(door("download", { tier: "small" })).rejects.toThrow("She is not running yet.");
  });
});

describe("a brain picked in the tray", () => {
  it("is downloaded when it is not here, and chosen when it is", async () => {
    const chosen: string[] = [];
    const app = {
      engine: () => engine,
      chooseBrain: (choice: string) => void chosen.push(choice),
      rebuildTrayMenu: vi.fn(),
    };
    await pickBrain("small", app);
    await until("downloading");
    expect(chosen).toEqual([]);
    expect(app.rebuildTrayMenu).toHaveBeenCalledOnce();

    await vi.waitFor(() => expect(files.sending()).toBe(1), 10_000);
    files.finish();
    await until("ready");
    await pickBrain("small", app);
    expect(chosen).toEqual(["small"]);
    expect(files.asked).toHaveLength(1);
  }, 60_000);
});

const at = (state: ModelDownloadStatusView["state"], more = {}): ModelDownloadStatusView => ({
  ...NO_BRAIN_DOWNLOAD,
  state,
  tier: "small",
  label: "Small",
  received: 250,
  total: 1000,
  ...more,
});

describe("what her own window is told", () => {
  it("hears of a download while it runs or waits, and once when it is over", () => {
    const sent: unknown[] = [];
    let coming: ComingBrain | null = null;
    const rebuildTrayMenu = vi.fn();
    const tell = brainDownloadTeller({
      settings: { sendDownloadProgress: () => undefined },
      getBrainDownloading: () => coming,
      setBrainDownloading: (now) => {
        coming = now;
      },
      sendToWindow: (channel, payload) => {
        if (channel === "brain:event") sent.push(payload);
      },
      appState: () => ({}),
      rebuildTrayMenu,
    });
    tell(at("idle", { uses: "auto" }));
    tell(at("downloading", { uses: "auto" }));
    tell(at("paused", { uses: "auto" }));
    expect(rebuildTrayMenu).not.toHaveBeenCalled();
    tell(at("ready", { uses: "small" }));
    tell(at("ready", { uses: "small" }));
    expect(sent).toMatchObject([
      { stage: "downloading", progress: 0.25 },
      { stage: "downloading", halted: "paused" },
      { stage: "ready", label: "Small" },
    ]);
    // The tray marks the brain she uses.
    expect(rebuildTrayMenu).toHaveBeenCalledOnce();
  });

  it("knows of no download once he gave it up", () => {
    expect(comingBrain(at("idle"))).toBeNull();
    expect(comingBrain(at("ready"))).toBeNull();
    expect(comingBrain(at("error"))).toMatchObject({ halted: "stopped", progress: 0.25 });
  });
});

describe("what a message gets while no brain is here", () => {
  it.each([
    ["downloading", "Her brain is still on its way: 25 % is here.", "Try again"],
    ["verifying", "Her brain is here and is being checked.", "Try again"],
    [
      "paused",
      "Her brain is not all here yet: its download is paused at 25 %.",
      GO_ON_WITH_DOWNLOAD,
    ],
    ["error", "Her brain is not all here yet: its download stopped at 25 %.", GO_ON_WITH_DOWNLOAD],
    ["idle", "Her brain is not on this PC yet, so she cannot answer.", "Choose a brain"],
    // It was here, and he deleted the file since.
    ["ready", "Her brain is not on this PC yet, so she cannot answer.", "Choose a brain"],
  ] as const)("%s", (state, sentence, button) => {
    expect(brainNotHereWords(at(state))).toMatchObject({ sentence, button });
  });
});
