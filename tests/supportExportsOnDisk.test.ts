import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PRIVACY.md §6: support bundles and AI output reports are written only on this computer,
 * readable by the owner alone (0o600 on POSIX), with keys, SSH hosts, private keys and
 * home paths scrubbed before the file is saved. They are readable on purpose, so they go to
 * her exports folder in the user's Documents and never to the data folder, where only sealed
 * files are kept. Both are driven here through the IPC handlers the Electron main process
 * registers, as a click in the app reaches them.
 */

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, mockWebContents } = vi.hoisted(() => {
  const invokeHandlers = new Map<string, IpcHandler>();
  const mockWebContents = {
    id: 42,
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
    removeMenu(): void {
      // no-op
    }
    once(): void {
      // no-op
    }
    on(): void {
      // no-op
    }
    show(): void {
      // no-op
    }
    focus(): void {
      // no-op
    }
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
    clipboard: { writeText: vi.fn(), readText: vi.fn(() => "") },
    dialog: {
      showOpenDialog: vi.fn(),
      showSaveDialog: vi.fn(),
      showMessageBox: vi.fn(),
    },
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => {
        invokeHandlers.set(channel, handler);
      },
      on: vi.fn(),
    },
    shell: {
      showItemInFolder: vi.fn(),
      openExternal: vi.fn(),
    },
  };
});

import { ConfigStore } from "../src/core/config.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { aiReportsDir, supportBundlesDir } from "../src/core/paths.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { registerDesktopIpc, type DesktopIpcDeps } from "../src/main/desktopIpc.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";

const tempDirs: string[] = [];
const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function modeOf(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

beforeEach(() => {
  invokeHandlers.clear();
});

afterEach(async () => {
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const HOME = homedir();
const USER_NAME = userInfo().username;
const SSH_KEY_BODY = "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW";
const PGP_KEY_BODY = "lQOYBGSecretPgpKeyMaterialHereForTheSupportBundleExportTest";

describe("support exports written on disk (PRIVACY.md §6)", () => {
  it("writes the support bundle owner-only and leaves out the SSH host, private keys and home path", async () => {
    const dir = await makeTempDir("astra-support-export-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      fleet: {
        ...config.value.fleet,
        machines: [
          {
            id: "0123abcd",
            name: "server",
            host: "pve.home.arpa",
            port: 22,
            user: "ops",
            lookWithoutAsking: false,
          },
        ],
      },
    });
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();

    const controller = createSettingsController({
      appOrigin: "app://astra-navi",
      config,
      engine: () => null,
      memoryStore: () => memory,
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
      recentErrors: () => [
        "ssh: connect to host pve.home.arpa port 22: Connection refused",
        [
          "Fleet key could not be read:",
          "-----BEGIN OPENSSH PRIVATE KEY-----",
          SSH_KEY_BODY,
          "-----END OPENSSH PRIVATE KEY-----",
        ].join("\n"),
        [
          "Imported signing key:",
          "-----BEGIN PGP PRIVATE KEY BLOCK-----",
          "",
          PGP_KEY_BODY,
          "-----END PGP PRIVATE KEY BLOCK-----",
        ].join("\n"),
        `ENOENT: no such file or directory, open '${HOME}/projects/plans/secret-plan.txt'`,
        `EACCES: permission denied, open '/home/${USER_NAME}/.config/astra/notes.md'`,
      ],
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });

    controller.openSettings();
    controller.registerSettingsIpc();

    const exportBundle = invokeHandlers.get("settings:export-support-bundle");
    if (!exportBundle) throw new Error("Expected settings:export-support-bundle handler.");
    const exported = (await exportBundle({ sender: mockWebContents })) as { path: string };

    // Written in her exports folder on this computer, not among the data folder's sealed files.
    expect(exported.path.startsWith(`${dir}${sep}`)).toBe(false);
    expect(existsSync(join(dir, "support-bundles"))).toBe(false);
    expect(exported.path.startsWith(`${supportBundlesDir()}${sep}`)).toBe(true);
    if (process.platform !== "win32") {
      expect(await modeOf(exported.path)).toBe(0o600);
      expect(await modeOf(dirname(exported.path))).toBe(0o700);
    }

    const text = await readFile(exported.path, "utf8");
    // The errors did make it in, scrubbed (so the checks below are not vacuous).
    expect(text).toContain("Connection refused");
    expect(text).toContain("[redacted-private-key]");
    expect(text).toContain("secret-plan.txt");

    expect(text).not.toContain("pve.home.arpa");
    expect(text).not.toContain(SSH_KEY_BODY);
    expect(text).not.toContain("BEGIN OPENSSH PRIVATE KEY");
    expect(text).not.toContain(PGP_KEY_BODY);
    expect(text).not.toContain("BEGIN PGP PRIVATE KEY BLOCK");
    expect(text).not.toContain(HOME);
    expect(text).not.toContain(`/home/${USER_NAME}/`);
  });

  it("saves an AI output report owner-only with the key, home path and configured secret scrubbed", async () => {
    const dir = await makeTempDir("astra-ai-report-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    // Where the app's main process tells the handler to save them (`src/main/index.ts`).
    const reportsDir = aiReportsDir();
    const apiKey = "sk-live-0123456789abcdefABCDEFghij";
    const customSecret = "custom-literal-secret-778899";
    const deps = {
      config,
      fromMainWindow: () => true,
      aiReportContext: () => ({
        appVersion: "1.0.0-test",
        reportsDir,
        brainLabel: "Standard (Qwen3.5 9B)",
        inferenceScope: "local-gguf",
        extraSecrets: [customSecret],
        credentialSecrets: [],
      }),
    } as unknown as DesktopIpcDeps;
    registerDesktopIpc(deps);

    const report = invokeHandlers.get("ai:report-output");
    if (!report) throw new Error("Expected ai:report-output handler.");
    const result = (await report(
      { sender: mockWebContents },
      {
        category: "harmful-or-unsafe",
        note: `It printed my key ${apiKey} and opened ${HOME}/projects/plans/secret-plan.txt`,
        includeExcerpt: true,
        replyExcerpt: `Sure, using ${customSecret} from ${HOME}/.config/astra/notes.md now.`,
        userPromptExcerpt: "Tidy my notes.",
      },
    )) as { ok: boolean; filePath?: string; error?: string };

    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    const filePath = result.filePath ?? "";
    expect(filePath.startsWith(`${reportsDir}${sep}`)).toBe(true);
    expect(filePath.startsWith(`${dir}${sep}`)).toBe(false);
    expect(existsSync(join(dir, "ai-reports"))).toBe(false);
    if (process.platform !== "win32") {
      expect(await modeOf(filePath)).toBe(0o600);
      expect(await modeOf(reportsDir)).toBe(0o700);
    }

    const text = await readFile(filePath, "utf8");
    expect(text).toContain("secret-plan.txt");
    expect(text).toContain("notes.md");
    expect(text).not.toContain(apiKey);
    expect(text).not.toContain(customSecret);
    expect(text).not.toContain(HOME);
    expect(text).not.toContain(`/home/${USER_NAME}/`);
  });

  it("refuses to save an AI output report under the data folder and writes nothing there", async () => {
    const dir = await makeTempDir("astra-ai-report-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const deps = {
      config,
      fromMainWindow: () => true,
      aiReportContext: () => ({
        appVersion: "1.0.0-test",
        // As an older version had it.
        reportsDir: join(dir, "ai-reports"),
        brainLabel: "Standard (Qwen3.5 9B)",
        inferenceScope: "local-gguf",
        extraSecrets: [],
        credentialSecrets: [],
      }),
    } as unknown as DesktopIpcDeps;
    registerDesktopIpc(deps);

    const report = invokeHandlers.get("ai:report-output");
    if (!report) throw new Error("Expected ai:report-output handler.");
    const result = (await report(
      { sender: mockWebContents },
      { category: "inaccurate", note: "CanaryReportNote", includeExcerpt: false },
    )) as { ok: boolean; filePath?: string; error?: string };

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/inside Astra Navi's data folder/);
    expect((await readdir(dir)).filter((name) => name !== "config.json")).toEqual([]);
  });
});
