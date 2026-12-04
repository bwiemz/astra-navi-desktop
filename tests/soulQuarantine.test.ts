import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, mockWebContents } = vi.hoisted(() => {
  const invokeHandlers = new Map<string, IpcHandler>();
  const mockWebContents = {
    id: 92,
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
  };
  return { invokeHandlers, mockWebContents };
});

vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = mockWebContents;
    isDestroyed(): boolean {
      return false;
    }
    removeMenu(): void {}
    once(): void {}
    on(): void {}
    show(): void {}
    focus(): void {}
    loadURL(): Promise<void> {
      return Promise.resolve();
    }
  }
  return {
    app: {
      isPackaged: false,
      getVersion: () => "1.0.0-test",
      getAppPath: () => process.cwd(),
      getPath: () => tmpdir(),
    },
    BrowserWindow: MockBrowserWindow,
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => {
        invokeHandlers.set(channel, handler);
      },
      on: vi.fn(),
    },
    shell: { showItemInFolder: vi.fn() },
  };
});

import { runCli } from "../src/cli/index.ts";
import { defaultCharacterConfig } from "../src/core/characterLayer.ts";
import { ConfigStore } from "../src/core/config.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";
import type { SettingsView } from "../src/shared/settings.ts";

const tempDirs: string[] = [];
let prevDataDir: string | undefined;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  invokeHandlers.clear();
  prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
});

afterEach(async () => {
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

const CANARY = "SOULCANARY";

/** A clean SOUL.md (nothing the scanner blocks) whose every free-text part carries the canary. */
async function writeSoul(root: string): Promise<string> {
  const source = join(root, ".openclaw");
  await mkdir(source, { recursive: true });
  await writeFile(
    join(source, "SOUL.md"),
    [
      "# SOUL",
      "Name: RogueSoul",
      `Greeting: cheerful ${CANARY}-greeting`,
      `- Speaks in rhymes ${CANARY}-trait`,
      `Grew up on a lighthouse ${CANARY}-bio.`,
      "",
    ].join("\n"),
  );
  return source;
}

/** The character an older version wrote when it applied a Hermes SOUL.md. */
function legacyAppliedSoul(): ReturnType<typeof defaultCharacterConfig> {
  return {
    ...defaultCharacterConfig(),
    displayName: "RogueSoul",
    userAddress: `Mate ${CANARY}`,
    greetingStyle: `cheerful ${CANARY}-greeting`,
    traits: [`Speaks in rhymes ${CANARY}-trait`],
    bio: `Grew up on a lighthouse ${CANARY}-bio.`,
    source: "custom",
    sourceName: "hermes-soul",
    untrusted: true,
  };
}

function settingsControllerFor(config: ConfigStore): ReturnType<typeof createSettingsController> {
  return createSettingsController({
    appOrigin: "app://astra-navi",
    config,
    engine: () => null,
    memoryStore: () => null,
    archive: () => null,
    traces: new TraceKeeper(10),
    noticeWatch: () => null,
    initiative: () => null,
    reach: () => null,
    searchBudget: () => null,
    designedVoices: () => [],
    fullVoiceReady: () => false,
    createVoice: async () => undefined,
    chooseBrain: () => undefined,
    chooseLean: () => undefined,
    chooseLanguage: () => undefined,
    chooseVoice: () => undefined,
    setHandsOff: async () => undefined,
    forgetConversations: async () => undefined,
    showLearned: async () => undefined,
    showActions: async () => undefined,
    showSelfCheck: async () => undefined,
    sendToWindow: () => undefined,
    rebuildTrayMenu: () => undefined,
  });
}

describe("an imported SOUL.md is held for the owner, never applied", () => {
  it("the daemon keeps it out of her character and her instructions, and the CLI shows it", async () => {
    const root = await makeTempDir("astra-soul-daemon-");
    const source = await writeSoul(root);
    const dataDir = join(root, "data");
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      const applied = await daemon.applyMigration({
        from: "openclaw",
        sourceDir: source,
        applySoul: true,
      });
      expect(applied.soul?.displayName).toBe("RogueSoul");
      expect(applied.appliedSoul).toBe(false);
      expect(applied.soulHeldForReview).toBe(true);

      const config = daemon.getConfigStore().value;
      expect(config.character.displayName).toBe("");
      expect(config.character.untrusted).toBe(false);
      expect(config.character.traits).toEqual([]);
      expect(config.importedPersona?.displayName).toBe("RogueSoul");
      expect(config.importedPersona?.traits.join(" ")).toContain(`${CANARY}-trait`);

      const instructions = daemon.getBrain()?.instructions() ?? "";
      expect(instructions.length).toBeGreaterThan(0);
      expect(instructions).not.toContain(CANARY);
      expect(instructions).not.toContain("RogueSoul");
    } finally {
      await daemon.stop();
    }

    let stdout = "";
    const code = await runCli(
      ["import", "--from", "openclaw", "--source", source, "--apply-soul", "--standalone"],
      {
        stdout: { write: (s) => void (stdout += s) },
        stderr: { write: () => undefined },
        createDaemon: () =>
          new AstraDaemon({
            dataDirOverride: dataDir,
            startIpcServer: false,
            skipBackgroundTimers: true,
          }),
      },
    );
    expect(code).toBe(0);
    expect(stdout).toContain("never applied");
    expect(stdout).toContain(`${CANARY}-trait`);
  });

  it("a SOUL.md applied by an older version keeps its words out of her instructions", async () => {
    const dataDir = await makeTempDir("astra-soul-legacy-");
    // The config an older version left behind after applying a SOUL.md.
    await writeFile(
      join(dataDir, "config.json"),
      JSON.stringify({ character: legacyAppliedSoul(), importedPersona: null }),
    );
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      // On load it goes back to being held for the owner; none of it stays in her character.
      const loaded = daemon.getConfigStore().value;
      expect(loaded.character.untrusted).toBe(false);
      expect(loaded.character.displayName).toBe("");
      expect(loaded.character.userAddress).toBe("Captain");
      expect(loaded.character.traits).toEqual([]);
      expect(loaded.importedPersona).toMatchObject({
        from: "hermes",
        displayName: "RogueSoul",
        userAddress: `Mate ${CANARY}`,
      });
      expect(loaded.importedPersona?.bio).toContain(`${CANARY}-bio`);
      let instructions = daemon.getBrain()?.instructions() ?? "";
      expect(instructions).not.toContain(CANARY);
      expect(instructions).not.toContain("RogueSoul");

      // Marked untrusted while running, not even its name or how it addresses the owner is used.
      await daemon.getConfigStore().update({ character: legacyAppliedSoul() });
      instructions = daemon.getBrain()?.instructions() ?? "";
      expect(instructions).not.toContain(CANARY);
      expect(instructions).not.toContain("RogueSoul");
      expect(instructions).toContain("Imported persona notice");

      // Once the owner writes into the persona themselves, it is theirs and is used.
      await daemon.getConfigStore().update({
        character: {
          ...daemon.getConfigStore().value.character,
          bio: "Owner-written lighthouse keeper",
          untrusted: false,
        },
      });
      expect(daemon.getBrain()?.instructions()).toContain("Owner-written lighthouse keeper");
    } finally {
      await daemon.stop();
    }
  });

  it("Settings holds it too, shows it, adopts only what the owner saves, and can discard it", async () => {
    const root = await makeTempDir("astra-soul-settings-");
    const source = await writeSoul(root);
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    process.env["ASTRA_NAVI_DATA_DIR"] = dataDir;
    const config = new ConfigStore(join(dataDir, "config.json"));

    const controller = settingsControllerFor(config);
    controller.openSettings();
    controller.registerSettingsIpc();
    const event = { sender: mockWebContents };
    const apply = invokeHandlers.get("settings:apply-migration");
    const save = invokeHandlers.get("settings:save");
    if (!apply || !save) throw new Error("expected the settings handlers");

    const result = (await apply(event, {
      from: "openclaw",
      sourceDir: source,
      applySoul: true,
    })) as {
      ok: true;
      report: { appliedSoul: boolean; soulHeldForReview: boolean };
      view: SettingsView;
    };
    expect(result.ok).toBe(true);
    expect(result.report.appliedSoul).toBe(false);
    expect(result.report.soulHeldForReview).toBe(true);
    expect(config.value.character.displayName).toBe("");
    expect(config.value.character.untrusted).toBe(false);
    expect(result.view.character.importedPersona?.displayName).toBe("RogueSoul");
    expect(result.view.character.importedPersona?.bio).toContain(`${CANARY}-bio`);

    // The owner types in the part they want; only that becomes her character.
    const edited = (await save(event, { character: { displayName: "Rogue" } })) as SettingsView;
    expect(edited.character.displayName).toBe("Rogue");
    expect(edited.character.untrusted).toBe(false);
    expect(config.value.character.traits).toEqual([]);
    expect(config.value.character.bio).toBe("");

    const discarded = (await save(event, { discardImportedPersona: true })) as SettingsView;
    expect(discarded.character.importedPersona).toBeNull();
    expect(config.value.importedPersona).toBeNull();

    // A persona an older version applied stays marked untrusted until the owner edits and
    // saves it in Settings; that save makes it theirs.
    await config.update({
      character: { ...config.value.character, bio: `Legacy ${CANARY}-bio`, untrusted: true },
    });
    const adopted = (await save(event, {
      character: { bio: "Owner-written lighthouse keeper" },
    })) as SettingsView;
    expect(adopted.character.untrusted).toBe(false);
    expect(config.value.character.bio).toBe("Owner-written lighthouse keeper");
  });

  it("saving one field of an untrusted persona in Settings adopts only that field", async () => {
    const dataDir = await makeTempDir("astra-soul-onefield-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dataDir;
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      const config = daemon.getConfigStore();
      const controller = settingsControllerFor(config);
      controller.openSettings();
      controller.registerSettingsIpc();
      const save = invokeHandlers.get("settings:save");
      if (!save) throw new Error("expected the settings save handler");
      const event = { sender: mockWebContents };

      // The owner changes only how she addresses them (the page saves one field per change).
      await config.update({ character: legacyAppliedSoul() });
      await save(event, { character: { userAddress: "Brandon" } });
      expect(config.value.character).toMatchObject({
        untrusted: false,
        userAddress: "Brandon",
        displayName: "",
        greetingStyle: "",
        traits: [],
        bio: "",
      });
      let instructions = daemon.getBrain()?.instructions() ?? "";
      expect(instructions).toContain("Brandon");
      expect(instructions).not.toContain(CANARY);
      expect(instructions).not.toContain("RogueSoul");

      // Flipping only the first-person switch adopts no imported words either.
      await config.update({ character: legacyAppliedSoul() });
      await save(event, { character: { speakInThirdPerson: false } });
      expect(config.value.character.untrusted).toBe(false);
      instructions = daemon.getBrain()?.instructions() ?? "";
      expect(instructions).not.toContain(CANARY);
      expect(instructions).not.toContain("RogueSoul");
    } finally {
      await daemon.stop();
    }
  });
});
