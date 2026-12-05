import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, mockWebContents } = vi.hoisted(() => {
  const invokeHandlers = new Map<string, IpcHandler>();
  const mockWebContents = {
    id: 91,
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
  };
  return { invokeHandlers, mockWebContents };
});

vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = mockWebContents;
    private destroyed = false;
    isDestroyed(): boolean {
      return this.destroyed;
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
    },
  };
});

import { runCli } from "../src/cli/index.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  CONNECTOR_KINDS,
  CONNECTOR_SCOPE_PROMPTS,
  EmailConnector,
  MemoryConnectorManager,
} from "../src/core/memoryConnectors/index.ts";
import { HerStore } from "../src/core/store.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";
import { SettingsPatchSchema } from "../src/main/settingsSchema.ts";
import { POSTURE_PRESETS } from "../src/shared/settings.ts";
import { sealedConfigOnDisk } from "./helpers/sealedConfig.ts";

const tempDirs: string[] = [];
let prevDataDir: string | undefined;

async function makeTempDir(prefix = "astra-conn-optin-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureStream(): { stream: { write(s: string): void }; text(): string } {
  const chunks: string[] = [];
  return {
    stream: {
      write: (s: string) => {
        chunks.push(s);
      },
    },
    text: () => chunks.join(""),
  };
}

beforeEach(() => {
  invokeHandlers.clear();
  prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
});

afterEach(async () => {
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Memory Connectors Default-Off, Scope Prompts, Daemon/IPC/CLI Opt-In (F18a)", () => {
  it("keeps all 7 connectors off by default, documents scope notices, and rejects bulk-enable or unconfirmed enable", async () => {
    const root = await makeTempDir();
    const dataDir = join(root, "data");
    const emlPath = join(root, "note.eml");
    await writeFile(
      emlPath,
      "From: peer@local.test\r\nSubject: Sprint Update\r\n\r\nLatency target is 42ms.",
      "utf8",
    );

    const store = new HerStore(join(dataDir, "her.db"));
    const memory = new MemoryStore(join(dataDir, "memory.json"), store);
    await memory.load();

    const manager = new MemoryConnectorManager({
      dataDir,
      memoryStore: memory,
      store,
      enforceOptIn: true,
      initialStates: {
        // Tampered config without scopeConfirmed must fail closed
        email: { enabled: true, scopeConfirmed: false, sources: [emlPath] },
      },
    });

    const listed = manager.listConnectors();
    expect(listed.map((c) => c.kind)).toEqual([...CONNECTOR_KINDS]);
    expect(listed.every((c) => !c.enabled && !c.scopeConfirmed)).toBe(true);
    expect(await manager.ingestAll()).toMatchObject({ ingested: 0, records: [] });

    // Scope prompt metadata invariants
    for (const kind of ["email", "chat", "calendar", "transcript"] as const) {
      expect(CONNECTOR_SCOPE_PROMPTS[kind].thirdPartyDataNotice).toBe(true);
      expect(CONNECTOR_SCOPE_PROMPTS[kind].localOnly).toBe(true);
      expect(CONNECTOR_SCOPE_PROMPTS[kind].untrustedInput).toBe(true);
    }
    expect(CONNECTOR_SCOPE_PROMPTS.screen_timeline.ramOnly).toBe(true);

    // Rejects bulk-enable and missing scope confirmation
    await expect(manager.enableConnector("all", { scopePromptConfirmed: true })).rejects.toThrow(/bulk/i);
    await expect(manager.enableConnector("*", { scopePromptConfirmed: true })).rejects.toThrow(/bulk/i);
    expect(() => manager.getScopePrompt("all")).toThrow(/bulk/i);
    await expect(manager.enableConnector("email", {})).rejects.toThrow(/scope prompt confirmation/i);
    await expect(
      manager.enableConnector("email", { scopePromptConfirmed: false }),
    ).rejects.toThrow(/scope prompt confirmation/i);
    await expect(
      manager.enableConnector("email", { scopePromptConfirmed: "true" }),
    ).rejects.toThrow(/scope prompt confirmation/i);
    await expect(manager.ingestConnector("email")).rejects.toThrow(/disabled|scope confirmation/i);

    // Individual connector direct class fails closed when enabled: false
    const disabledEmail = new EmailConnector({ sources: [emlPath], enabled: false });
    const directRes = await disabledEmail.ingest();
    expect(directRes.ingested).toBe(0);
    expect(directRes.errors[0]).toMatch(/disabled/i);

    // Explicit individual opt-in with scopePromptConfirmed: true works and normalizes alias
    const enabled = await manager.enableConnector("browserHistory", {
      scopePromptConfirmed: true,
      sources: [],
    });
    expect(enabled.kind).toBe("browser");
    expect(enabled.enabled).toBe(true);
    expect(enabled.scopeConfirmed).toBe(true);
    expect(manager.listConnectors().filter((c) => c.enabled).map((c) => c.kind)).toEqual(["browser"]);

    const enabledEmail = await manager.enableConnector("email", {
      scopePromptConfirmed: true,
      sources: [emlPath],
    });
    expect(enabledEmail.enabled).toBe(true);
    const ingestRes = await manager.ingestConnector("email");
    expect(ingestRes.ingested).toBe(1);
    expect(manager.search("42ms")).toHaveLength(1);

    await manager.disableConnector("email");
    expect(manager.isConnectorEnabled("email")).toBe(false);
    expect(manager.search("42ms")).toEqual([]);
    await expect(manager.ingestConnector("email")).rejects.toThrow(/disabled/i);

    store.close();
  });

  it("wires AstraDaemon RPCs with dataDirOverride isolation and EncryptedStore sealing", async () => {
    const root = await makeTempDir("astra-daemon-conn-");
    const dataDir = join(root, "daemon-data");
    const srcDir = join(root, "exports");
    await mkdir(srcDir, { recursive: true });
    const emlPath = join(srcDir, "memo.eml");
    const secretCanary = "ConfidentialConnectorCanary987";
    await writeFile(
      emlPath,
      `From: sender@example.test\r\nSubject: Sealing Test\r\n\r\nPayload ${secretCanary} arrived.`,
      "utf8",
    );

    const sockPath = join(dataDir, "conn.sock");
    const tokenFile = join(dataDir, "conn.token");
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      socketPath: sockPath,
      tokenFile,
      skipBackgroundTimers: true,
      encryptionPassphrase: "test-conn-passphrase",
    });
    await daemon.start();

    const client = new DaemonIpcClient({ socketPath: sockPath, tokenFile });
    await client.connect();
    try {
      const initial = (await client.call("connectors.list")) as Array<{
        kind: string;
        enabled: boolean;
        scopeConfirmed: boolean;
      }>;
      expect(initial).toHaveLength(7);
      expect(initial.every((c) => !c.enabled && !c.scopeConfirmed)).toBe(true);

      await expect(
        client.call("connectors.enable", { kind: "all", scopePromptConfirmed: true }),
      ).rejects.toThrow(/bulk/i);
      await expect(
        client.call("connectors.enable", { kind: "email", scopePromptConfirmed: false }),
      ).rejects.toThrow(/scope prompt confirmation/i);
      await expect(client.call("connectors.ingest", { kind: "email" })).rejects.toThrow(/disabled/i);
      await expect(client.call("connectors.screenTimeline.entries")).rejects.toThrow(/disabled/i);

      const scope = (await client.call("connectors.scope", { kind: "email" })) as {
        kind: string;
        thirdPartyDataNotice: boolean;
        localOnly: boolean;
      };
      expect(scope.kind).toBe("email");
      expect(scope.thirdPartyDataNotice).toBe(true);
      expect(scope.localOnly).toBe(true);

      const enabled = (await client.call("connectors.enable", {
        kind: "email",
        scopePromptConfirmed: true,
        sources: [emlPath],
      })) as { enabled: boolean; scopeConfirmed: boolean };
      expect(enabled.enabled).toBe(true);
      expect(enabled.scopeConfirmed).toBe(true);

      const ingestRes = (await client.call("connectors.ingest", { kind: "email" })) as {
        ingested: number;
      };
      expect(ingestRes.ingested).toBe(1);

      const searchRes = (await client.call("connectors.search", {
        query: secretCanary,
      })) as { results: Array<{ id: string; sourceKind: string }> };
      expect(searchRes.results).toHaveLength(1);
      expect(searchRes.results[0]?.sourceKind).toBe("email");

      // Persisted under dataDirOverride only, in her sealed settings (no readable config.json)
      expect(existsSync(join(dataDir, "config.json"))).toBe(false);
      const savedConfig = await sealedConfigOnDisk(dataDir, {
        passphrase: "test-conn-passphrase",
      });
      expect(savedConfig.connectors.email.enabled).toBe(true);
      expect(savedConfig.connectors.email.scopeConfirmed).toBe(true);

      // Sealed in her.db (zero plaintext canary in her.db)
      const rawDb = await readFile(join(dataDir, "her.db"));
      expect(rawDb.includes(Buffer.from(secretCanary, "utf8"))).toBe(false);
    } finally {
      await client.close().catch(() => undefined);
      await daemon.stop();
    }
  });

  it("enforces Settings IPC sender isolation, schema rejection of bulk/unconfirmed patches, and CLI scope prompt", async () => {
    const dir = await makeTempDir("astra-conn-ipc-cli-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;

    // Posture presets never enable any connector
    for (const preset of POSTURE_PRESETS) {
      expect(preset.patch.connectors).toBeUndefined();
    }

    // SettingsPatchSchema rejects bulk-enable and unconfirmed enable
    expect(SettingsPatchSchema.safeParse({ connectors: { all: { enabled: true } } }).success).toBe(
      false,
    );
    expect(SettingsPatchSchema.safeParse({ connectors: { "*": { enabled: true } } }).success).toBe(
      false,
    );
    expect(
      SettingsPatchSchema.safeParse({ connectors: { email: { enabled: true } } }).success,
    ).toBe(false);
    expect(
      SettingsPatchSchema.safeParse({
        connectors: { email: { enabled: true, scopeConfirmed: false } },
      }).success,
    ).toBe(false);
    expect(
      SettingsPatchSchema.safeParse({
        connectors: { email: { enabled: true, scopeConfirmed: true } },
      }).success,
    ).toBe(true);

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "ipc-test-pass" });
    const store = new HerStore(join(dir, "her.db"), { encryptedStore: enc });
    const memory = new MemoryStore(join(dir, "memory.json"), store, { encryptedStore: enc });
    await memory.load();
    const mgr = new MemoryConnectorManager({
      dataDir: dir,
      memoryStore: memory,
      store,
      encryptedStore: enc,
      enforceOptIn: true,
      onStateChanged: async (states) => {
        await config.update({
          connectors: {
            files: {
              enabled: states.files.enabled,
              scopeConfirmed: states.files.scopeConfirmed,
              scopeConfirmedAt: states.files.scopeConfirmedAt,
              sources: states.files.sources,
              approvedRoots: states.files.approvedRoots ?? [],
            },
            email: {
              enabled: states.email.enabled,
              scopeConfirmed: states.email.scopeConfirmed,
              scopeConfirmedAt: states.email.scopeConfirmedAt,
              sources: states.email.sources,
            },
            chat: {
              enabled: states.chat.enabled,
              scopeConfirmed: states.chat.scopeConfirmed,
              scopeConfirmedAt: states.chat.scopeConfirmedAt,
              sources: states.chat.sources,
            },
            browser: {
              enabled: states.browser.enabled,
              scopeConfirmed: states.browser.scopeConfirmed,
              scopeConfirmedAt: states.browser.scopeConfirmedAt,
              sources: states.browser.sources,
            },
            calendar: {
              enabled: states.calendar.enabled,
              scopeConfirmed: states.calendar.scopeConfirmed,
              scopeConfirmedAt: states.calendar.scopeConfirmedAt,
              sources: states.calendar.sources,
            },
            transcript: {
              enabled: states.transcript.enabled,
              scopeConfirmed: states.transcript.scopeConfirmed,
              scopeConfirmedAt: states.transcript.scopeConfirmedAt,
              sources: states.transcript.sources,
            },
            screenTimeline: {
              enabled: states.screen_timeline.enabled,
              scopeConfirmed: states.screen_timeline.scopeConfirmed,
              scopeConfirmedAt: states.screen_timeline.scopeConfirmedAt,
              sources: states.screen_timeline.sources,
            },
          },
        });
      },
    });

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
      connectorManager: () => mgr,
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });
    controller.openSettings();
    controller.registerSettingsIpc();

    const validEvent = { sender: mockWebContents };
    const attackerEvent = { sender: { id: 999 } };

    const listHandler = invokeHandlers.get("settings:list-connectors");
    const enableHandler = invokeHandlers.get("settings:enable-connector");
    const disableHandler = invokeHandlers.get("settings:disable-connector");
    if (!listHandler || !enableHandler || !disableHandler) {
      throw new Error("Expected connector IPC handlers to be registered");
    }

    await expect(listHandler(attackerEvent)).rejects.toThrow(/Not allowed/i);
    await expect(
      enableHandler(attackerEvent, { kind: "email", scopePromptConfirmed: true }),
    ).rejects.toThrow(/Not allowed/i);

    expect(
      (await enableHandler(validEvent, { kind: "all", scopePromptConfirmed: true })) as {
        ok: boolean;
      },
    ).toMatchObject({ ok: false });
    expect(
      (await enableHandler(validEvent, { kind: "email", scopePromptConfirmed: false })) as {
        ok: boolean;
      },
    ).toMatchObject({ ok: false });
    expect(
      (await enableHandler(validEvent, { kind: "email", scopePromptConfirmed: true })) as {
        ok: boolean;
        connector: { enabled: boolean; scopeConfirmed: boolean };
      },
    ).toMatchObject({
      ok: true,
      connector: { enabled: true, scopeConfirmed: true },
    });
    expect(
      (await disableHandler(validEvent, "email")) as {
        ok: boolean;
        connector: { enabled: boolean };
      },
    ).toMatchObject({ ok: true, connector: { enabled: false } });
    store.close();

    // CLI tests against standalone temp daemon
    const cliDir = await makeTempDir("astra-cli-conn-");
    const makeStandalone = () =>
      new AstraDaemon({
        dataDirOverride: cliDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });

    // Non-TTY without --confirm-scope fails closed
    const outFail = captureStream();
    const errFail = captureStream();
    expect(
      await runCli(["connectors", "enable", "email", "--standalone"], {
        stdout: outFail.stream,
        stderr: errFail.stream,
        stdin: Object.assign(Readable.from([]), { isTTY: false }),
        createDaemon: makeStandalone,
      }),
    ).toBe(1);
    expect(errFail.text()).toMatch(/scope prompt confirmation/i);

    // Bulk "all" fails closed
    const outAll = captureStream();
    const errAll = captureStream();
    expect(
      await runCli(["connectors", "enable", "all", "--confirm-scope", "--standalone"], {
        stdout: outAll.stream,
        stderr: errAll.stream,
        createDaemon: makeStandalone,
      }),
    ).toBe(1);
    expect(errAll.text()).toMatch(/bulk/i);

    // Interactive TTY prompt declined ("n") aborts; accepted ("y") enables
    const declineIn = Object.assign(new PassThrough(), { isTTY: true });
    declineIn.end("n\n");
    const outDecline = captureStream();
    const errDecline = captureStream();
    expect(
      await runCli(["connectors", "enable", "email", "--standalone"], {
        stdout: outDecline.stream,
        stderr: errDecline.stream,
        stdin: declineIn,
        createDaemon: makeStandalone,
      }),
    ).toBe(1);
    expect(outDecline.text()).toContain("Email Exports");
    expect(errDecline.text()).toMatch(/declined/i);

    const acceptIn = Object.assign(new PassThrough(), { isTTY: true });
    acceptIn.end("y\n");
    const outAccept = captureStream();
    const errAccept = captureStream();
    expect(
      await runCli(["connectors", "enable", "email", "--standalone"], {
        stdout: outAccept.stream,
        stderr: errAccept.stream,
        stdin: acceptIn,
        createDaemon: makeStandalone,
      }),
    ).toBe(0);
    expect(outAccept.text()).toContain('Enabled connector "email"');
    expect(errAccept.text()).toBe("");
  });
});
