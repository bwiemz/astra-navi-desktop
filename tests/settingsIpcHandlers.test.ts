import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dialog } from "electron";
import type { SyncSettingsSummaryView } from "../src/shared/settings.ts";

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
    private destroyed = false;
    isDestroyed(): boolean {
      return this.destroyed;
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

import { ConfigStore } from "../src/core/config.ts";
import {
  detectExistingCiphertextSync,
  EncryptedStore,
  type KeyringSecretBackend,
  parseRecoveryKey,
} from "../src/core/encryptedStore.ts";
import { hasRecoveryEnvelope } from "../src/core/keyRecovery.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { createMissionControlIpc } from "../src/main/missionControlIpc.ts";
import {
  createSettingsController,
  resolveProbeApiKey,
  resolveSavedInferenceApiKey,
} from "../src/main/settingsIpc.ts";
import type { Brain } from "../src/core/brain.ts";
import type { SettingsView } from "../src/shared/settings.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];
const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe("Real Settings IPC Handlers (createSettingsController)", () => {
  it("enforces sender isolation, redacts API keys, guards saved key by origin on Test, and edits memory without unloading the model", async () => {
    const dir = await makeTempDir("astra-settings-ipc-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      inference: {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "https://trusted.example/v1",
        model: "qwen3.5:9b",
        apiKey: "sk-super-secret-prod-999",
      },
      mcp: {
        servers: [
          {
            id: "ha",
            name: "Home Assistant",
            transport: "http",
            enabled: true,
            url: "http://127.0.0.1:8123/mcp",
            headers: { Authorization: "Bearer mcp-secret-token-777" },
            readOnlyAutoAllow: false,
          },
        ],
      },
    });
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();

    let memoryChangedCalls = 0;
    let characterChangedCalls = 0;
    const probeRequests: { url: string; auth: string | null }[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      probeRequests.push({ url, auth: headers.get("authorization") });
      return new Response(JSON.stringify({ data: [{ id: "qwen3.5:9b" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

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
      onMemoryChanged: () => {
        memoryChangedCalls += 1;
      },
      onCharacterChanged: () => {
        characterChangedCalls += 1;
      },
      probeFetch: mockFetch,
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });

    controller.openSettings();
    controller.registerSettingsIpc();

    const validEvent = { sender: mockWebContents };
    const attackerEvent = { sender: { id: 999 } };

    // 1. Unauthorized sender from another window is rejected on every sensitive handler.
    const loadHandler = invokeHandlers.get("settings:load");
    const saveHandler = invokeHandlers.get("settings:save");
    const testInfHandler = invokeHandlers.get("settings:test-inference");
    const memAddHandler = invokeHandlers.get("settings:memory-add");
    const memUpdateHandler = invokeHandlers.get("settings:memory-update");
    const memPinHandler = invokeHandlers.get("settings:memory-pin");
    const memForgetHandler = invokeHandlers.get("settings:memory-forget");
    const exportBundleHandler = invokeHandlers.get("settings:export-support-bundle");

    if (
      !loadHandler ||
      !saveHandler ||
      !testInfHandler ||
      !memAddHandler ||
      !memUpdateHandler ||
      !memPinHandler ||
      !memForgetHandler ||
      !exportBundleHandler
    ) {
      throw new Error("Expected all settings IPC handlers to register.");
    }

    await expect(Promise.resolve().then(() => loadHandler(attackerEvent))).rejects.toThrow(/Not allowed/i);
    await expect(Promise.resolve().then(() => testInfHandler(attackerEvent, {}))).rejects.toThrow(
      /Not allowed/i,
    );

    // 2. settings:load exposes hasApiKey: true while NEVER exposing the raw secret key.
    const view = (await loadHandler(validEvent)) as SettingsView;
    expect(view.inference.hasApiKey).toBe(true);
    expect(JSON.stringify(view)).not.toContain("sk-super-secret-prod-999");

    // 3. settings:test-inference ONLY sends saved API key when target origin === saved origin!
    const sameOriginProbe = (await testInfHandler(validEvent, {
      baseUrl: "https://trusted.example/v1",
      apiKey: "",
    })) as { ok: boolean };
    expect(sameOriginProbe.ok).toBe(true);
    expect(probeRequests.at(-1)?.auth).toBe("Bearer sk-super-secret-prod-999");

    // Different host (attacker URL) with blank typed key MUST NOT receive saved key!
    const diffHostProbe = (await testInfHandler(validEvent, {
      baseUrl: "https://attacker.example/v1",
      apiKey: "",
    })) as { ok: boolean };
    expect(diffHostProbe.ok).toBe(true);
    expect(probeRequests.at(-1)?.auth).toBeNull();

    // Different port on loopback MUST NOT receive saved key either!
    expect(
      resolveProbeApiKey(
        "http://127.0.0.1:9999/v1",
        "",
        "http://127.0.0.1:11434/v1",
        "saved-local-key",
      ),
    ).toBe("");

    // Plaintext http:// to a public internet host is blocked before any network call!
    const countBeforeHttp = probeRequests.length;
    const plainHttpProbe = (await testInfHandler(validEvent, {
      baseUrl: "http://public-api.example/v1",
      apiKey: "",
    })) as { ok: boolean; error?: string };
    expect(plainHttpProbe.ok).toBe(false);
    expect(plainHttpProbe.error).toMatch(/https:\/\//i);
    expect(probeRequests.length).toBe(countBeforeHttp);

    // 4. settings:save also rejects plaintext http:// to internet hosts.
    await expect(
      saveHandler(validEvent, {
        inference: {
          provider: "openai-compatible",
          baseUrl: "http://api.openai.com/v1",
          model: "gpt-4o",
        },
      }),
    ).rejects.toThrow(/https:\/\//i);

    // 5. settings:memory-{add,pin,update,forget} trigger onMemoryChanged (lightweight refresh),
    //    NEVER onCharacterChanged / model unload!
    const added = (await memAddHandler(validEvent, {
      kind: "fact",
      text: "Uses Arch Linux on desktop",
      pinned: false,
    })) as { ok: boolean; snapshot: { entries: { id: string; text: string; pinned?: boolean }[] } };
    expect(added.ok).toBe(true);
    const noteId = added.snapshot.entries[0]?.id ?? "";
    expect(noteId).toBeTruthy();

    const pinned = (await memPinHandler(validEvent, { id: noteId, pinned: true })) as {
      ok: boolean;
      snapshot: { entries: { id: string; pinned?: boolean }[] };
    };
    expect(pinned.ok).toBe(true);
    expect(pinned.snapshot.entries[0]?.pinned).toBe(true);

    const updated = (await memUpdateHandler(validEvent, {
      id: noteId,
      text: "Uses Arch Linux + KDE Wayland",
    })) as { ok: boolean; snapshot: { entries: { text: string }[] } };
    expect(updated.ok).toBe(true);
    expect(updated.snapshot.entries[0]?.text).toBe("Uses Arch Linux + KDE Wayland");

    const forgotten = (await memForgetHandler(validEvent, noteId)) as {
      ok: boolean;
      snapshot: { entries: unknown[] };
    };
    expect(forgotten.ok).toBe(true);
    expect(forgotten.snapshot.entries).toHaveLength(0);

    expect(memoryChangedCalls).toBe(4);
    expect(characterChangedCalls).toBe(0);

    // 6. settings:export-support-bundle redacts BOTH inference API key AND MCP secret header on disk!
    const exported = (await exportBundleHandler(validEvent)) as { path: string; bytes: number };
    const bundleText = await readFile(exported.path, "utf8");
    expect(bundleText).not.toContain("sk-super-secret-prod-999");
    expect(bundleText).not.toContain("mcp-secret-token-777");

    // 7. Changing inference baseUrl to a different origin via settings:save MUST clear the old API key!
    expect(
      resolveSavedInferenceApiKey(
        "https://trusted.example/v1",
        "sk-super-secret-prod-999",
        "https://trusted.example/api/v1",
        undefined,
      ),
    ).toBe("sk-super-secret-prod-999");
    const afterOriginSwitch = (await saveHandler(validEvent, {
      inference: {
        baseUrl: "https://other-provider.example/v1",
      },
    })) as SettingsView;
    expect(afterOriginSwitch.inference.hasApiKey).toBe(false);
    expect(config.value.inference.apiKey).toBe("");

    // 8. Mission Control memory IPC handlers (upsert, pin, delete) MUST mark Brain instructions dirty!
    let dirtyCalls = 0;
    const mc = createMissionControlIpc({
      appOrigin: "app://astra-navi",
      config,
      dataDir: () => dir,
      workspaceDir: join(dir, "ws"),
      board: () => null,
      approvalDesk: () => null,
      memoryStore: () => memory,
      episodic: () => null,
      orders: () => null,
      skills: () => null,
      traces: new TraceKeeper(),
      recall: () => null,
      brain: () =>
        ({
          markInstructionsDirty: () => {
            dirtyCalls += 1;
          },
        }) as unknown as Brain,
      isAuthorizedSender: (ev) => (ev.sender as unknown) === mockWebContents,
    });
    mc.registerIpc();
    const mcUpsert = invokeHandlers.get("mc:memory-upsert");
    const mcPin = invokeHandlers.get("mc:memory-pin");
    const mcDelete = invokeHandlers.get("mc:memory-delete");
    if (!mcUpsert || !mcPin || !mcDelete) {
      throw new Error("Expected Mission Control memory IPC handlers to register.");
    }
    const created = (await mcUpsert(validEvent, {
      kind: "fact",
      text: "Prefers dark mode in IDE",
    })) as { ok: boolean };
    expect(created.ok).toBe(true);
    const mcNoteId = memory.all()[0]?.id ?? "";
    expect(mcNoteId).toBeTruthy();
    expect((await mcPin(validEvent, mcNoteId, true) as { ok: boolean }).ok).toBe(true);
    expect((await mcUpsert(validEvent, { id: mcNoteId, kind: "fact", text: "Prefers dark mode everywhere" }) as { ok: boolean }).ok).toBe(true);
    expect((await mcDelete(validEvent, mcNoteId) as { ok: boolean }).ok).toBe(true);
    expect(dirtyCalls).toBe(4);
  });

  it("scrubs providers.{openai,anthropic,gemini}.apiKey, short/numeric secrets, and custom endpoints from exported support bundles", async () => {
    const dir = await makeTempDir("astra-settings-bundle-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      providers: {
        openai: {
          enabled: false,
          baseUrl: "https://custom-openai-gw.example/v1",
          model: "gpt-4.1",
          apiKey: "sk-openai-live-987654",
        },
        anthropic: {
          enabled: false,
          baseUrl: "https://custom-anthropic-gw.example",
          model: "claude-sonnet-4-5",
          apiKey: "k9x",
        },
        gemini: {
          enabled: false,
          baseUrl: "https://custom-gemini-gw.example",
          model: "gemini-2.5-flash",
          apiKey: "4829",
        },
      },
      agenda: {
        calendars: [
          {
            name: "Private Cal",
            source: "https://cal.example.net/feed/secret-calendar-slug.ics?token=caltok",
          },
        ],
        headsUpMinutes: 15,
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
        "OpenAI request failed with key sk-openai-live-987654 on https://custom-openai-gw.example/v1",
        "Anthropic short key k9x rejected at https://custom-anthropic-gw.example",
        "Gemini numeric key 4829 rejected at https://custom-gemini-gw.example",
        "Calendar fetch failed for https://cal.example.net/feed/secret-calendar-slug.ics?token=caltok",
      ],
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });

    controller.openSettings();
    controller.registerSettingsIpc();

    const exportBundleHandler = invokeHandlers.get("settings:export-support-bundle");
    if (!exportBundleHandler) throw new Error("Expected settings:export-support-bundle handler.");
    const exported = (await exportBundleHandler({ sender: mockWebContents })) as { path: string };
    const bundleText = await readFile(exported.path, "utf8");

    expect(bundleText).not.toContain("sk-openai-live-987654");
    expect(bundleText).not.toContain("k9x");
    expect(bundleText).not.toContain("4829");
    expect(bundleText).not.toContain("custom-openai-gw.example");
    expect(bundleText).not.toContain("custom-anthropic-gw.example");
    expect(bundleText).not.toContain("custom-gemini-gw.example");
    expect(bundleText).not.toContain("secret-calendar-slug.ics");
  });

  it("Make a New Recovery Key hands out a recovery-slot key in keyring and passphrase mode, never the raw data key", async () => {
    const keyringMap = new Map<string, Buffer>();
    const keyring: KeyringSecretBackend = {
      getSecret: (id) => {
        const val = keyringMap.get(id);
        return val ? Buffer.from(val) : null;
      },
      setSecret: (id, secret) => {
        keyringMap.set(id, Buffer.from(secret));
      },
    };
    const probe = {
      platform: "linux" as const,
      safeStorageAvailable: true,
      hasSecretService: true,
    };

    for (const mode of ["os-keyring", "passphrase"] as const) {
      invokeHandlers.clear();
      const dir = await makeTempDir(`astra-settings-new-recovery-${mode}-`);
      process.env["ASTRA_NAVI_DATA_DIR"] = dir;
      const enc =
        mode === "os-keyring"
          ? new EncryptedStore({ dataDir: dir, keyring, secretBackend: probe })
          : new EncryptedStore({ dataDir: dir, passphrase: "settings-new-recovery-pass" });
      enc.verifyKeyAccess();
      // The first-run key was shown and saved; the user now wants a new one.
      expect(enc.acknowledgeRecoveryKey(enc.takePendingRecoveryKey() ?? "")).toBe(true);
      const config = new ConfigStore(join(dir, "config.json"));
      await config.load();
      const controller = createSettingsController({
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
        encryptedStore: () => enc,
        encryptionLockState: () => null,
        sendToWindow: () => undefined,
        rebuildTrayMenu: () => undefined,
      });
      controller.openSettings();
      controller.registerSettingsIpc();
      const event = { sender: mockWebContents };
      const load = invokeHandlers.get("settings:load");
      const makeNew = invokeHandlers.get("settings:reveal-recovery-key");
      const acknowledge = invokeHandlers.get("settings:acknowledge-recovery-key");
      if (!load || !makeNew || !acknowledge) throw new Error("Expected recovery key handlers.");

      expect(((await load(event)) as SettingsView).encryption?.canRevealRecoveryKey).toBe(true);
      const made = (await makeNew(event)) as { ok: boolean; recoveryKey?: string; error?: string };
      expect(made.error).toBeUndefined();
      expect(made.recoveryKey).toMatch(/^ANRK1-/);
      // Not the raw data key, in either mode: used as one, it opens nothing she sealed.
      const sealedProbe = enc.sealField("recovery probe", "recovery-key-probe");
      const openedAsDataKey = (key: Buffer): string =>
        new EncryptedStore({
          dataDir: join(dir, `raw-key-probe-${key.toString("hex").slice(0, 8)}`),
          key,
        }).openSealedField(sealedProbe, "recovery-key-probe");
      expect(() => openedAsDataKey(parseRecoveryKey(made.recoveryKey ?? ""))).toThrow();
      // Control: the data key the keyring holds does open it that way.
      if (mode === "os-keyring") {
        const [dataKey] = [...keyringMap.values()];
        if (!dataKey) throw new Error("no data key in the keyring");
        expect(openedAsDataKey(dataKey)).toBe("recovery probe");
      }
      // It is the recovery slot's key: pending until confirmed, and confirming it works.
      expect(((await load(event)) as SettingsView).encryption?.recoveryKeyPending).toBe(true);
      const confirmed = (await acknowledge(event, { recoveryKey: made.recoveryKey })) as {
        ok: boolean;
      };
      expect(confirmed.ok).toBe(true);
      expect(((await load(event)) as SettingsView).encryption?.recoveryKeyPending).toBe(false);
    }
  });

  it("enforces mandatory .anprof passphrases, sender isolation, and full key-recovery & quarantine IPC flows (F12)", async () => {
    const dir = await makeTempDir("astra-settings-enc-ipc-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;

    const keyringMap = new Map<string, Buffer>();
    const keyring: KeyringSecretBackend = {
      getSecret: (id) => {
        const val = keyringMap.get(id);
        return val ? Buffer.from(val) : null;
      },
      setSecret: (id, secret) => {
        keyringMap.set(id, Buffer.from(secret));
      },
    };
    const probe = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };

    const enc = new EncryptedStore({ dataDir: dir, keyring, secretBackend: probe });
    enc.verifyKeyAccess();
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"), undefined, { encryptedStore: enc });
    await memory.load();
    await memory.save({ kind: "fact", text: "Settings IPC recovery secret", pinned: true });

    let lockedState: {
      locked: boolean;
      reason: string | null;
      message: string | null;
      existingCiphertextFiles: string[];
      dataDir: string;
    } | null = null;
    let activeEnc: EncryptedStore | null = enc;
    let beforeRestoreCalls = 0;
    let relaunchCalls = 0;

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
      encryptedStore: () => activeEnc,
      encryptionLockState: () => lockedState,
      recoveryTargetKeyring: () => ({ keyring, secretBackend: probe }),
      beforeProfileRestore: async () => {
        beforeRestoreCalls += 1;
      },
      relaunchAfterRestore: () => {
        relaunchCalls += 1;
      },
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });

    controller.openSettings();
    controller.registerSettingsIpc();

    const validEvent = { sender: mockWebContents };
    const attackerEvent = { sender: { id: 999 } };

    const requireHandler = (name: string): IpcHandler => {
      const h = invokeHandlers.get(name);
      if (!h) throw new Error(`Expected IPC handler "${name}"`);
      return h;
    };
    const loadHandler = requireHandler("settings:load");
    const encStatusHandler = requireHandler("settings:encryption-status");
    const revealKeyHandler = requireHandler("settings:reveal-recovery-key");
    const setRecPassHandler = requireHandler("settings:set-recovery-passphrase");
    const recoverHandler = requireHandler("settings:recover-encryption");
    const quarantineHandler = requireHandler("settings:quarantine-locked-data");
    const exportProfileHandler = requireHandler("settings:export-profile");
    const importProfileHandler = requireHandler("settings:import-profile");

    // 1. Unauthorized sender rejected on all new recovery/backup handlers
    for (const h of [
      encStatusHandler,
      revealKeyHandler,
      setRecPassHandler,
      recoverHandler,
      quarantineHandler,
      exportProfileHandler,
      importProfileHandler,
    ]) {
      await expect(Promise.resolve().then(() => h(attackerEvent, {}))).rejects.toThrow(
        /Not allowed from here/i,
      );
    }

    // 2. settings:load exposes encryption metadata but NEVER raw recovery key
    const view = (await loadHandler(validEvent)) as SettingsView;
    expect(view.encryption?.locked).toBe(false);
    expect(view.encryption?.mode).toBe("os-keyring");
    expect(view.encryption?.canRevealRecoveryKey).toBe(true);
    expect(JSON.stringify(view)).not.toContain("ANRK1-");

    // 3. Reveal recovery key & set recovery passphrase while unlocked
    const revealed = revealKeyHandler(validEvent) as { ok: boolean; recoveryKey?: string };
    expect(revealed.ok).toBe(true);
    expect(revealed.recoveryKey).toMatch(/^ANRK1-/);
    expect(JSON.stringify(await loadHandler(validEvent))).not.toContain(revealed.recoveryKey ?? "");

    const badSetPass = (await setRecPassHandler(validEvent, { passphrase: "   " })) as {
      ok: boolean;
      error?: string;
    };
    expect(badSetPass.ok).toBe(false);
    const goodSetPass = (await setRecPassHandler(validEvent, {
      passphrase: "ipc-recovery-pass",
    })) as { ok: boolean };
    expect(goodSetPass.ok).toBe(true);
    expect(hasRecoveryEnvelope(dir)).toBe(true);

    // 4. settings:export-profile rejects missing/whitespace passphrase BEFORE showSaveDialog
    const saveSpy = vi.mocked(dialog.showSaveDialog);
    const openSpy = vi.mocked(dialog.showOpenDialog);
    const msgSpy = vi.mocked(dialog.showMessageBox);
    saveSpy.mockClear();
    openSpy.mockClear();
    msgSpy.mockClear();

    const emptyExp = (await exportProfileHandler(validEvent, { passphrase: "   " })) as {
      ok: boolean;
      error?: string;
    };
    expect(emptyExp.ok).toBe(false);
    expect(emptyExp.error).toMatch(/passphrase/i);
    expect(saveSpy).not.toHaveBeenCalled();

    const backupOut = join(dir, "..", "ipc-exported.anprof");
    saveSpy.mockResolvedValueOnce({ canceled: false, filePath: backupOut });
    const okExp = (await exportProfileHandler(validEvent, {
      passphrase: "ipc-backup-pass",
    })) as { ok: boolean; path?: string };
    expect(okExp.ok).toBe(true);
    expect(existsSync(backupOut)).toBe(true);

    // 5. settings:import-profile rejects wrong passphrase BEFORE confirmation or beforeProfileRestore
    openSpy.mockResolvedValue({ canceled: false, filePaths: [backupOut] });
    const badImp = (await importProfileHandler(validEvent, {
      passphrase: "wrong-backup-pass",
    })) as { ok: boolean; error?: string };
    expect(badImp.ok).toBe(false);
    expect(msgSpy).not.toHaveBeenCalled();
    expect(beforeRestoreCalls).toBe(0);

    // 6. Simulate locked state (key lost from keyring) -> recover via recovery passphrase, then quarantine
    keyringMap.clear();
    activeEnc = null;
    lockedState = {
      locked: true,
      reason: "key_missing_for_existing_ciphertext",
      message: "Key missing.",
      existingCiphertextFiles: detectExistingCiphertextSync(dir),
      dataDir: dir,
    };

    const lockedReveal = revealKeyHandler(validEvent) as { ok: boolean };
    expect(lockedReveal.ok).toBe(false);

    const wrongRec = (await recoverHandler(validEvent, {
      recoveryPassphrase: "wrong-ipc-recovery-pass",
    })) as { ok: boolean };
    expect(wrongRec.ok).toBe(false);
    expect(keyringMap.size).toBe(0);

    const okRec = (await recoverHandler(validEvent, {
      recoveryPassphrase: "ipc-recovery-pass",
    })) as { ok: boolean; method?: string; reboundToKeyring?: boolean };
    expect(okRec.ok).toBe(true);
    expect(okRec.method).toBe("recovery-envelope");
    expect(okRec.reboundToKeyring).toBe(true);
    expect(keyringMap.size).toBe(1);

    // Quarantine requires exact "RESET"
    const badQuar = (await quarantineHandler(validEvent, { confirmText: "reset" })) as {
      ok: boolean;
    };
    expect(badQuar.ok).toBe(false);
    const okQuar = (await quarantineHandler(validEvent, { confirmText: "RESET" })) as {
      ok: boolean;
      quarantineDir?: string | null;
      movedFiles?: string[];
    };
    expect(okQuar.ok).toBe(true);
    expect(okQuar.quarantineDir).toBeTruthy();
    expect(detectExistingCiphertextSync(dir)).toEqual([]);

    await rm(backupOut, { force: true });
    expect(relaunchCalls).toBeGreaterThanOrEqual(0);
  });

  it(
    "refuses locked-boot settings:import-profile without quarantining when OS keyring is unavailable, target has symlink trap, keyring write fails, or archive is raw encrypted, and succeeds cleanly on valid portable .anprof",
    { timeout: testLimit(15_000) },
    async () => {
    const root = await makeTempDir("astra-ipc-locked-import-");
    const sourceDir = join(root, "source");
    const lockedDir = join(root, "locked-target");
    await mkdir(sourceDir, { recursive: true });
    await mkdir(lockedDir, { recursive: true });

    const { ConfigStore } = await import("../src/core/config.ts");
    const {
      detectExistingCiphertextSync,
      EncryptedStore,
    } = await import("../src/core/encryptedStore.ts");
    const { hasRecoveryEnvelope } = await import("../src/core/keyRecovery.ts");
    const { MemoryStore } = await import("../src/core/memory.ts");
    const { exportProfileBackup } = await import("../src/core/profileBackup.ts");
    const { HerStore } = await import("../src/core/store.ts");
    const { TraceKeeper } = await import("../src/core/trace.ts");
    const { createSettingsController } = await import("../src/main/settingsIpc.ts");

    // Seed portable backup from sourceDir
    const sourceKeyringMap = new Map<string, Buffer>();
    const sourceKeyring = {
      getSecret: (id: string) => {
        const v = sourceKeyringMap.get(id);
        return v ? Buffer.from(v) : null;
      },
      setSecret: (id: string, secret: Buffer) => {
        sourceKeyringMap.set(id, Buffer.from(secret));
      },
    };
    const sourceEnc = new EncryptedStore({
      dataDir: sourceDir,
      keyring: sourceKeyring,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
    });
    const sourceDb = new HerStore(join(sourceDir, "her.db"), { encryptedStore: sourceEnc });
    const sourceMem = new MemoryStore(join(sourceDir, "memory.json"), sourceDb, {
      encryptedStore: sourceEnc,
    });
    await sourceMem.load();
    await sourceMem.save({ kind: "fact", text: "Restored portable memory from backup", pinned: true });
    sourceDb.close();

    const portableAnprof = join(root, "portable.anprof");
    await exportProfileBackup(sourceDir, portableAnprof, {
      passphrase: "portable-pass",
      encryptedStore: sourceEnc,
    });

    const rawAnprof = join(root, "raw-encrypted.anprof");
    await exportProfileBackup(sourceDir, rawAnprof, {
      passphrase: "raw-pass",
    });

    // Seed lockedDir with encrypted data + recovery-envelope.json, then clear its keyring
    const targetKeyringMap = new Map<string, Buffer>();
    let failSetSecret = false;
    const targetKeyring = {
      getSecret: (id: string) => {
        const v = targetKeyringMap.get(id);
        return v ? Buffer.from(v) : null;
      },
      setSecret: (id: string, secret: Buffer) => {
        if (failSetSecret) throw new Error("Keyring write locked");
        targetKeyringMap.set(id, Buffer.from(secret));
      },
    };
    const lockedSeedEnc = new EncryptedStore({
      dataDir: lockedDir,
      keyring: targetKeyring,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
    });
    const lockedDb = new HerStore(join(lockedDir, "her.db"), { encryptedStore: lockedSeedEnc });
    const lockedMem = new MemoryStore(join(lockedDir, "memory.json"), lockedDb, {
      encryptedStore: lockedSeedEnc,
    });
    await lockedMem.load();
    await lockedMem.save({ kind: "fact", text: "Old locked memory", pinned: true });
    await lockedSeedEnc.createRecoveryEnvelope("old-recovery-pass");
    lockedDb.close();
    targetKeyringMap.clear();

    const config = new ConfigStore(join(lockedDir, "config.json"));
    await config.load();
    await config.update({ brain: "small" });

    let currentProbe = {
      platform: "linux" as const,
      safeStorageAvailable: false,
      hasSecretService: false,
    };

    const controller = createSettingsController({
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
      encryptedStore: () => null,
      encryptionLockState: () => ({
        locked: true,
        reason: "keyring_unavailable",
        message: "Keyring unavailable.",
        existingCiphertextFiles: detectExistingCiphertextSync(lockedDir),
        dataDir: lockedDir,
      }),
      recoveryTargetKeyring: () => ({ keyring: targetKeyring, secretBackend: currentProbe }),
      relaunchAfterRestore: () => undefined,
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });

    controller.openSettings();
    controller.registerSettingsIpc();

    const validEvent = { sender: mockWebContents };
    const importProfileHandler = invokeHandlers.get("settings:import-profile");
    expect(importProfileHandler).toBeDefined();
    if (!importProfileHandler) return;

    const openSpy = vi.mocked(dialog.showOpenDialog);
    const msgSpy = vi.mocked(dialog.showMessageBox);
    msgSpy.mockResolvedValue({ response: 0, checkboxChecked: false });

    // IPC-3: Unavailable OS keyring -> fails closed with ZERO mutations and NO quarantined-locked/
    openSpy.mockResolvedValueOnce({ canceled: false, filePaths: [portableAnprof] });
    const ipc3 = (await importProfileHandler(validEvent, { passphrase: "portable-pass" })) as {
      ok: boolean;
      error?: string;
    };
    expect(ipc3.ok).toBe(false);
    expect(existsSync(join(lockedDir, "memory.enc"))).toBe(true);
    expect(existsSync(join(lockedDir, "her.db"))).toBe(true);
    expect(hasRecoveryEnvelope(lockedDir)).toBe(true);
    expect(existsSync(join(lockedDir, "quarantined-locked"))).toBe(false);
    expect(targetKeyringMap.size).toBe(0);

    // IPC-4: Usable OS keyring + symlink trap on config.json -> fails closed with ZERO mutations and NO quarantined-locked/
    currentProbe = { platform: "linux", safeStorageAvailable: true, hasSecretService: true };
    if (process.platform !== "win32") {
      const cfgBackup = await readFile(join(lockedDir, "config.json"));
      const outside = join(root, "outside-config.json");
      await writeFile(outside, cfgBackup);
      await rm(join(lockedDir, "config.json"));
      await symlink(outside, join(lockedDir, "config.json"));

      openSpy.mockResolvedValueOnce({ canceled: false, filePaths: [portableAnprof] });
      const ipc4 = (await importProfileHandler(validEvent, { passphrase: "portable-pass" })) as {
        ok: boolean;
        error?: string;
      };
      expect(ipc4.ok).toBe(false);
      expect(ipc4.error).toMatch(/symlink|Unsafe restore path/i);
      expect(existsSync(join(lockedDir, "memory.enc"))).toBe(true);
      expect(existsSync(join(lockedDir, "her.db"))).toBe(true);
      expect(hasRecoveryEnvelope(lockedDir)).toBe(true);
      expect(existsSync(join(lockedDir, "quarantined-locked"))).toBe(false);
      expect(targetKeyringMap.size).toBe(0);

      await rm(join(lockedDir, "config.json"));
      await writeFile(join(lockedDir, "config.json"), cfgBackup);
    }

    // Raw encrypted .anprof during locked boot without original keyring key -> rejected without quarantine
    openSpy.mockResolvedValueOnce({ canceled: false, filePaths: [rawAnprof] });
    const rawLocked = (await importProfileHandler(validEvent, { passphrase: "raw-pass" })) as {
      ok: boolean;
      error?: string;
    };
    expect(rawLocked.ok).toBe(false);
    expect(rawLocked.error).toMatch(/raw encrypted/i);
    expect(existsSync(join(lockedDir, "memory.enc"))).toBe(true);
    expect(existsSync(join(lockedDir, "her.db"))).toBe(true);
    expect(hasRecoveryEnvelope(lockedDir)).toBe(true);
    expect(existsSync(join(lockedDir, "quarantined-locked"))).toBe(false);

    // Keyring write failure during setSecret() -> fails closed without quarantine
    failSetSecret = true;
    openSpy.mockResolvedValueOnce({ canceled: false, filePaths: [portableAnprof] });
    const writeFail = (await importProfileHandler(validEvent, { passphrase: "portable-pass" })) as {
      ok: boolean;
      error?: string;
    };
    expect(writeFail.ok).toBe(false);
    expect(existsSync(join(lockedDir, "memory.enc"))).toBe(true);
    expect(existsSync(join(lockedDir, "her.db"))).toBe(true);
    expect(hasRecoveryEnvelope(lockedDir)).toBe(true);
    expect(existsSync(join(lockedDir, "quarantined-locked"))).toBe(false);
    failSetSecret = false;

    // Valid locked-boot portable .anprof restore -> quarantines old locked files and re-seals under new OS keyring
    openSpy.mockResolvedValueOnce({ canceled: false, filePaths: [portableAnprof] });
    const okRestore = (await importProfileHandler(validEvent, { passphrase: "portable-pass" })) as {
      ok: boolean;
      result?: { restoredFiles: string[] };
    };
    expect(okRestore.ok).toBe(true);
    expect(okRestore.result?.restoredFiles).toContain("memory.enc");
    expect(existsSync(join(lockedDir, "quarantined-locked"))).toBe(true);
    expect(hasRecoveryEnvelope(lockedDir)).toBe(false);
    expect(targetKeyringMap.size).toBe(1);

    const unlockedEnc = new EncryptedStore({
      dataDir: lockedDir,
      keyring: targetKeyring,
      secretBackend: currentProbe,
    });
    unlockedEnc.verifyKeyAccess();
    const restoredDb = new HerStore(join(lockedDir, "her.db"), { encryptedStore: unlockedEnc });
    const restoredMem = new MemoryStore(join(lockedDir, "memory.json"), restoredDb, {
      encryptedStore: unlockedEnc,
    });
    await restoredMem.load();
    expect(restoredMem.all().some((m) => m.text === "Restored portable memory from backup")).toBe(
      true,
    );
    restoredDb.close();
  });

  it("enforces listener opt-in defaults, sender isolation, bind policy, and token redaction in Settings IPC", async () => {
    const dir = await makeTempDir("astra-settings-listeners-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    let listenerSyncCalls = 0;
    const leakedErrors: string[] = [];
    const controller = createSettingsController({
      appOrigin: "app://astra-navi",
      config,
      engine: () => null,
      memoryStore: () => null,
      archive: () => null,
      traces: new TraceKeeper(5),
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
      recentErrors: () => leakedErrors,
      onListenersChanged: async () => {
        listenerSyncCalls += 1;
      },
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });

    controller.openSettings();
    controller.registerSettingsIpc();

    const validEvent = { sender: mockWebContents };
    const rogueEvent = { sender: { id: 999 } };

    const loadHandler = invokeHandlers.get("settings:load");
    const saveHandler = invokeHandlers.get("settings:save");
    const genTokenHandler = invokeHandlers.get("settings:generate-listener-token");
    const clearTokenHandler = invokeHandlers.get("settings:clear-listener-token");
    const exportBundleHandler = invokeHandlers.get("settings:export-support-bundle");
    if (!loadHandler || !saveHandler || !genTokenHandler || !clearTokenHandler || !exportBundleHandler) {
      throw new Error("Expected listener settings IPC handlers");
    }

    // Sender isolation on new handlers
    await expect(genTokenHandler(rogueEvent, "localApi")).rejects.toThrow(/Not allowed/i);
    await expect(clearTokenHandler(rogueEvent, "localApi")).rejects.toThrow(/Not allowed/i);

    // Defaults are all off with no token
    const initialView = (await loadHandler(validEvent)) as SettingsView;
    expect(initialView.listeners.localApi.enabled).toBe(false);
    expect(initialView.listeners.localApi.hasToken).toBe(false);
    expect(initialView.listeners.mcpServer.enabled).toBe(false);
    expect(initialView.listeners.a2a.enabled).toBe(false);
    expect(initialView.listeners.a2a.lanOptIn).toBe(false);
    expect(initialView.listeners.wyoming.enabled).toBe(false);
    expect(initialView.listeners.wyoming.lanOptIn).toBe(false);

    // Cannot enable Local API before a token is generated
    await expect(
      saveHandler(validEvent, { listeners: { localApi: { enabled: true } } }),
    ).rejects.toThrow(/token/i);

    // Loopback-only enforcement for localApi and mcpServer
    await expect(
      saveHandler(validEvent, { listeners: { localApi: { host: "0.0.0.0" } } }),
    ).rejects.toThrow(/loopback/i);
    await expect(
      saveHandler(validEvent, { listeners: { mcpServer: { host: "192.168.1.50" } } }),
    ).rejects.toThrow(/loopback/i);

    // LAN opt-in & public host rejection for a2a & wyoming
    await expect(
      saveHandler(validEvent, { listeners: { a2a: { host: "192.168.1.50" } } }),
    ).rejects.toThrow(/lanOptIn/i);
    await expect(
      saveHandler(validEvent, { listeners: { wyoming: { host: "8.8.8.8", lanOptIn: true } } }),
    ).rejects.toThrow(/private LAN/i);
    await expect(
      saveHandler(validEvent, {
        listeners: { a2a: { host: "169.254.169.254", lanOptIn: true } },
      }),
    ).rejects.toThrow();

    // A weak token typed into config.json by hand cannot be turned on: Settings says why.
    await config.update({
      listeners: {
        ...config.value.listeners,
        localApi: { ...config.value.listeners.localApi, bearerToken: "my-local-api-token" },
      },
    });
    await expect(
      saveHandler(validEvent, { listeners: { localApi: { enabled: true } } }),
    ).rejects.toThrow(/Local API token is too weak \(it is 18 characters long/);

    // Generate token returns raw token once, never exposes it in settings:load or support bundle
    const genRes = (await genTokenHandler(validEvent, "localApi")) as {
      ok: boolean;
      token: string;
      view: SettingsView;
    };
    expect(genRes.ok).toBe(true);
    expect(genRes.token).toMatch(/^astra_tok_/);
    expect(genRes.view.listeners.localApi.hasToken).toBe(true);
    expect(JSON.stringify(genRes.view)).not.toContain(genRes.token);

    const reloadedView = (await loadHandler(validEvent)) as SettingsView;
    expect(reloadedView.listeners.localApi.hasToken).toBe(true);
    expect(JSON.stringify(reloadedView)).not.toContain(genRes.token);

    // Enable localApi and valid LAN opt-in for wyoming
    const enabledView = (await saveHandler(validEvent, {
      listeners: {
        localApi: { enabled: true, port: 47955 },
      },
    })) as SettingsView;
    expect(enabledView.listeners.localApi.enabled).toBe(true);
    expect(enabledView.listeners.localApi.port).toBe(47955);
    expect(listenerSyncCalls).toBeGreaterThanOrEqual(1);

    // Patch and load mcpServer allowedNamespaces & allowedVisibilities without exposing tokens
    const mcpGen = (await genTokenHandler(validEvent, "mcpServer")) as {
      ok: boolean;
      token: string;
    };
    expect(mcpGen.ok).toBe(true);
    const mcpScopedView = (await saveHandler(validEvent, {
      listeners: {
        mcpServer: {
          enabled: true,
          allowedNamespaces: ["work"],
          allowedVisibilities: ["shared"],
        },
      },
    })) as SettingsView;
    expect(mcpScopedView.listeners.mcpServer.enabled).toBe(true);
    expect(mcpScopedView.listeners.mcpServer.allowedNamespaces).toEqual(["work"]);
    expect(mcpScopedView.listeners.mcpServer.allowedVisibilities).toEqual(["shared"]);
    expect(JSON.stringify(mcpScopedView)).not.toContain(mcpGen.token);

    // The daemon cannot serve MCP over its own stdin, so Settings refuses to enable stdio.
    await expect(
      saveHandler(validEvent, { listeners: { mcpServer: { transport: "stdio" } } }),
    ).rejects.toThrow(/stdio/i);

    const wyomingGen = (await genTokenHandler(validEvent, "wyoming")) as {
      ok: boolean;
      token: string;
    };
    expect(wyomingGen.ok).toBe(true);
    const wyomingLanView = (await saveHandler(validEvent, {
      listeners: { wyoming: { enabled: true, lanOptIn: true, host: "192.168.1.77" } },
    })) as SettingsView;
    expect(wyomingLanView.listeners.wyoming.enabled).toBe(true);
    expect(wyomingLanView.listeners.wyoming.lanOptIn).toBe(true);
    expect(wyomingLanView.listeners.wyoming.host).toBe("192.168.1.77");

    // Support bundle export scrubs all listener tokens
    leakedErrors.push(`Local API auth failed for token ${genRes.token}`);
    leakedErrors.push(`Wyoming auth failed for token ${wyomingGen.token}`);
    const exportRes = (await exportBundleHandler(validEvent)) as {
      path: string;
      bytes: number;
      redactions: number;
    };
    expect(exportRes.path).toBeTruthy();
    const bundleRaw = await readFile(exportRes.path, "utf8");
    expect(bundleRaw).not.toContain(genRes.token);
    expect(bundleRaw).not.toContain(wyomingGen.token);

    // Clearing token disables listener and clears secret
    const clearedView = (await clearTokenHandler(validEvent, "localApi")) as SettingsView;
    expect(clearedView.listeners.localApi.enabled).toBe(false);
    expect(clearedView.listeners.localApi.hasToken).toBe(false);
    expect(config.value.listeners.localApi.bearerToken).toBe("");
  });

  it("refuses to turn on MCP or Wyoming with a weak token, or A2A without one, and changes nothing", async () => {
    const dir = await makeTempDir("astra-settings-weak-listeners-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    let listenerSyncCalls = 0;
    const controller = createSettingsController({
      appOrigin: "app://astra-navi",
      config,
      engine: () => null,
      memoryStore: () => null,
      archive: () => null,
      traces: new TraceKeeper(5),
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
      recentErrors: () => [],
      onListenersChanged: async () => {
        listenerSyncCalls += 1;
      },
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });
    controller.openSettings();
    controller.registerSettingsIpc();
    const saveHandler = invokeHandlers.get("settings:save");
    const genTokenHandler = invokeHandlers.get("settings:generate-listener-token");
    if (!saveHandler || !genTokenHandler)
      throw new Error("Expected listener settings IPC handlers");
    const validEvent = { sender: mockWebContents };

    // Tokens typed into config.json by hand: one too short, one long but patterned.
    await config.update({
      listeners: {
        ...config.value.listeners,
        mcpServer: { ...config.value.listeners.mcpServer, bearerToken: "mcp-token-1" },
        wyoming: {
          ...config.value.listeners.wyoming,
          authToken: `astra_tok_${"w".repeat(40)}`,
        },
      },
    });
    await expect(
      saveHandler(validEvent, { listeners: { mcpServer: { enabled: true } } }),
    ).rejects.toThrow(
      "The MCP server token is too weak (it is 11 characters long, and a token needs at least 32). Generate a new one.",
    );
    await expect(
      saveHandler(validEvent, { listeners: { wyoming: { enabled: true } } }),
    ).rejects.toThrow(
      /^The Wyoming token is too weak \(it is not random enough: .*Generate a new one\.$/,
    );
    // A2A with no token at all.
    await expect(
      saveHandler(validEvent, { listeners: { a2a: { enabled: true } } }),
    ).rejects.toThrow("Generate a bearer token before enabling A2A.");
    expect(config.value.listeners.mcpServer.enabled).toBe(false);
    expect(config.value.listeners.wyoming.enabled).toBe(false);
    expect(config.value.listeners.a2a.enabled).toBe(false);
    expect(listenerSyncCalls).toBe(0);

    // A generated token turns each one on.
    for (const target of ["mcpServer", "wyoming", "a2a"] as const) {
      const gen = (await genTokenHandler(validEvent, target)) as { ok: boolean };
      expect(gen.ok).toBe(true);
    }
    const view = (await saveHandler(validEvent, {
      listeners: {
        mcpServer: { enabled: true },
        wyoming: { enabled: true },
        a2a: { enabled: true },
      },
    })) as SettingsView;
    expect(view.listeners.mcpServer.enabled).toBe(true);
    expect(view.listeners.wyoming.enabled).toBe(true);
    expect(view.listeners.a2a.enabled).toBe(true);
    expect(listenerSyncCalls).toBeGreaterThan(0);
  });

  it("wires offline reduced mode controls, connectivity check, outbox replay, sync summary, and multi-connector guard (F19c-3)", async () => {
    const dir = await makeTempDir("astra-offline-ipc-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const configFilePath = join(dir, "config.json");
    const { ConfigStore } = await import("../src/core/config.ts");
    const { OfflineCoordinator } = await import("../src/core/offlineCoordinator.ts");
    const { createSettingsController } = await import("../src/main/settingsIpc.ts");
    const { SettingsPatchSchema } = await import("../src/main/settingsSchema.ts");

    const config = new ConfigStore(configFilePath);
    await config.load();

    let probeShouldSucceed = true;
    const offlineCoord = new OfflineCoordinator({
      outboxFile: join(dir, "outbox.json"),
      initialOnline: true,
      autoDetect: true,
      forcedOffline: false,
      probeConnectivity: async () => probeShouldSucceed,
      onReplayJob: async () => true,
    });
    await offlineCoord.load();
    await offlineCoord.enqueueDeferredJob({ kind: "cloud_sync", payload: { sample: 1 } });

    const ctrl = createSettingsController({
      appOrigin: "app://astra-navi",
      config,
      engine: () => null,
      memoryStore: () => null,
      archive: () => null,
      traces: new TraceKeeper(5),
      noticeWatch: () => null,
      initiative: () => null,
      reach: () => null,
      searchBudget: () => null,
      designedVoices: () => [],
      fullVoiceReady: () => false,
      offlineState: () => offlineCoord.getState(),
      onOfflineChanged: () => {
        offlineCoord.setForcedOffline(config.value.offline.forced);
        offlineCoord.setAutoDetect(config.value.offline.autoDetect);
      },
      checkConnectivity: () => offlineCoord.checkConnectivity({ forceProbe: true }),
      replayOfflineOutbox: () => offlineCoord.replayOutbox(),
      syncStatus: () => ({
        initialized: false,
        nodeId: null,
        pairedPeers: 0,
        recordCount: 0,
        listenerEnabled: false,
        listenerRunning: false,
        listenerUrl: null,
      }),
      chooseBrain: () => undefined,
      chooseLanguage: () => undefined,
      chooseLean: () => undefined,
      chooseVoice: () => undefined,
      createVoice: async () => undefined,
      setHandsOff: async () => undefined,
      forgetConversations: async () => undefined,
      showLearned: async () => undefined,
      showActions: async () => undefined,
      showSelfCheck: async () => undefined,
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });

    ctrl.registerSettingsIpc();
    ctrl.openSettings();

    const validEvent = { sender: mockWebContents };
    const loadHandler = invokeHandlers.get("settings:load");
    const saveHandler = invokeHandlers.get("settings:save");
    const checkHandler = invokeHandlers.get("settings:check-connectivity");
    const replayHandler = invokeHandlers.get("settings:replay-offline-outbox");
    expect(loadHandler).toBeTypeOf("function");
    expect(saveHandler).toBeTypeOf("function");
    expect(checkHandler).toBeTypeOf("function");
    expect(replayHandler).toBeTypeOf("function");
    if (!loadHandler || !saveHandler || !checkHandler || !replayHandler) return;

    const initial = (await loadHandler(validEvent)) as {
      offline: { online: boolean; forced: boolean; autoDetect: boolean; queuedJobs: number };
      sync: { initialized: boolean; pairedPeers: number; listenerEnabled: boolean };
    };
    expect(initial.offline.online).toBe(true);
    expect(initial.offline.forced).toBe(false);
    expect(initial.offline.autoDetect).toBe(true);
    expect(initial.offline.queuedJobs).toBe(1);
    expect(initial.sync.initialized).toBe(false);
    expect(initial.sync.listenerEnabled).toBe(false);

    // Force offline + disable autoDetect via settings:save
    const forcedView = (await saveHandler(validEvent, {
      offline: { forced: true, autoDetect: false },
    })) as { offline: { online: boolean; forced: boolean; autoDetect: boolean; mode: string } };
    expect(forcedView.offline.forced).toBe(true);
    expect(forcedView.offline.autoDetect).toBe(false);
    expect(forcedView.offline.online).toBe(false);
    expect(forcedView.offline.mode).toBe("offline_reduced");

    // Replay skips while forced offline
    const skippedReplay = (await replayHandler(validEvent)) as {
      replayed: number;
      remaining: number;
      skippedOffline: boolean;
    };
    expect(skippedReplay.skippedOffline).toBe(true);
    expect(skippedReplay.remaining).toBe(1);

    // Clear forced offline and check connectivity probe + replay outbox
    await saveHandler(validEvent, { offline: { forced: false } });
    probeShouldSucceed = false;
    const offlineProbe = (await checkHandler(validEvent)) as {
      state: { online: boolean; reachable: boolean | null };
    };
    // Auto-detect is off now: the check reports the network unreachable and leaves the app
    // online, since nothing would look again to bring it back.
    expect(offlineProbe.state.reachable).toBe(false);
    expect(offlineProbe.state.online).toBe(true);

    probeShouldSucceed = true;
    const onlineProbe = (await checkHandler(validEvent)) as {
      state: { online: boolean; queuedJobs: number };
    };
    expect(onlineProbe.state.online).toBe(true);
    expect(onlineProbe.state.queuedJobs).toBe(0);

    // M5.1 Cleanup #4: SettingsPatchSchema rejects enabling >1 connector in one patch
    const multiConn = SettingsPatchSchema.safeParse({
      connectors: {
        email: { enabled: true, scopeConfirmed: true },
        chat: { enabled: true, scopeConfirmed: true },
      },
    });
    expect(multiConn.success).toBe(false);
  });

  it("enforces trusted Settings sender isolation, bind policy, locked-data refusal, and zero secret exposure for sync pairing IPC", async () => {
    const dir = await makeTempDir("astra-sync-ipc-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const configFilePath = join(dir, "config.json");
    const { ConfigStore } = await import("../src/core/config.ts");
    const { createSettingsController } = await import("../src/main/settingsIpc.ts");

    const config = new ConfigStore(configFilePath);
    await config.load();
    let locked = false;

    const ctrl = createSettingsController({
      appOrigin: "app://astra-navi",
      config,
      engine: () => null,
      memoryStore: () => null,
      archive: () => null,
      traces: new TraceKeeper(5),
      noticeWatch: () => null,
      initiative: () => null,
      reach: () => null,
      searchBudget: () => null,
      designedVoices: () => [],
      fullVoiceReady: () => false,
      encryptionLockState: () =>
        locked
          ? {
              locked: true,
              reason: "keyring-locked",
              message: "Locked",
              existingCiphertextFiles: ["her.db"],
              dataDir: dir,
            }
          : null,
      syncStatus: () =>
        ({
          initialized: true,
          nodeId: "desktop-0123456789abcdef0123456789abcdef",
          fingerprint: "abcdef0123456789",
          pairedPeers: 0,
          peers: [],
          recordCount: 2,
          lastSyncAt: null,
          listenerEnabled: config.value.listeners.sync.enabled,
          listenerRunning: false,
          listenerUrl: null,
          listenerHost: config.value.listeners.sync.host,
          listenerPort: config.value.listeners.sync.port,
          listenerLanOptIn: config.value.listeners.sync.lanOptIn,
          listenerError: null,
          activeCode: null,
          pendingIncoming: null,
          pendingOutgoing: null,
          // Extra secret-bearing fields that must NEVER pass through to Settings renderer:
          identity: {
            nodeId: "desktop-0123456789abcdef0123456789abcdef",
            ed25519PrivateKeyPem: "-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----",
            x25519PrivateKeyPem: "-----BEGIN PRIVATE KEY-----\nSECRET2\n-----END PRIVATE KEY-----",
            rootKeyHex: "deadbeef".repeat(8),
          },
        }) as unknown as SyncSettingsSummaryView,
      syncPairBegin: async () => ({
        code: "ABCD-EFGH-JKMN",
        endpoint: "http://127.0.0.1:47825",
        nodeId: "desktop-0123456789abcdef0123456789abcdef",
        fingerprint: "abcdef0123456789",
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      }),
      syncPairCancel: () => true,
      syncPairConfirmIncoming: async () => ({
        status: "awaiting_peer",
        pending: {
          nodeId: "desktop-fedcba9876543210fedcba9876543210",
          label: "Peer",
          endpoint: "",
          fingerprint: "1122334455667788",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          localApproval: "approved",
          joinerConfirmed: false,
        },
      }),
      syncPairRejectIncoming: () => true,
      syncPairJoinStart: async () => ({
        ticket: "ticket-1",
        nodeId: "desktop-fedcba9876543210fedcba9876543210",
        label: "Peer",
        endpoint: "http://127.0.0.1:47825",
        fingerprint: "1122334455667788",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      syncPairJoinConfirm: async () => ({
        nodeId: "desktop-fedcba9876543210fedcba9876543210",
        label: "Peer",
        endpoint: "http://127.0.0.1:47825",
        fingerprint: "1122334455667788",
      }),
      syncPairJoinCancel: () => true,
      syncRunNow: async () => ({
        exported: 1,
        skipped: 0,
        tombstones: 0,
        episodesExported: 0,
        episodeTombstones: 0,
        syncedPeers: 1,
        appliedFromPeers: 0,
        memoryApplied: 0,
        memoryRejected: 0,
        errors: [],
      }),
      syncUnpairPeer: async (peerId) => ({ ok: true, peerId }),
      chooseBrain: () => undefined,
      chooseLanguage: () => undefined,
      chooseLean: () => undefined,
      chooseVoice: () => undefined,
      createVoice: async () => undefined,
      setHandsOff: async () => undefined,
      forgetConversations: async () => undefined,
      showLearned: async () => undefined,
      showActions: async () => undefined,
      showSelfCheck: async () => undefined,
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });

    ctrl.registerSettingsIpc();
    ctrl.openSettings();

    const validEvent = { sender: mockWebContents };
    const untrustedEvent = { sender: { send: vi.fn() } };

    // Every settings:sync-* IPC handler rejects untrusted/companion-window senders.
    const syncChannels: Array<[string, unknown[]]> = [
      ["settings:sync-status", []],
      ["settings:sync-pair-begin", []],
      ["settings:sync-pair-cancel", []],
      ["settings:sync-pair-confirm-incoming", [{ nodeId: "desktop-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]],
      ["settings:sync-pair-reject-incoming", [{}]],
      ["settings:sync-pair-join-start", [{ endpoint: "http://127.0.0.1:47825", code: "ABCD-EFGH-JKMN" }]],
      ["settings:sync-pair-join-confirm", [{ ticket: "ticket-1" }]],
      ["settings:sync-pair-join-cancel", [{}]],
      ["settings:sync-run", []],
      ["settings:sync-unpair", [{ peerId: "desktop-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]],
    ];
    for (const [channel, args] of syncChannels) {
      const handler = invokeHandlers.get(channel);
      expect(handler, `handler registered for ${channel}`).toBeTypeOf("function");
      await expect(
        Promise.resolve().then(() => handler?.(untrustedEvent, ...args)),
        `untrusted sender rejected for ${channel}`,
      ).rejects.toThrow("Not allowed from here.");
    }

    // Zero private keys / extra identity fields leak through settings:sync-status or settings:load.
    const statusPayload = await invokeHandlers.get("settings:sync-status")?.(validEvent);
    const serialized = JSON.stringify(statusPayload);
    expect(serialized).not.toContain("PRIVATE KEY");
    expect(serialized).not.toContain("rootKeyHex");
    expect(serialized).not.toContain("deadbeef");
    expect(statusPayload).not.toHaveProperty("identity");

    // Listener bind validation enforces loopback default & explicit lanOptIn for private LAN.
    const saveHandler = invokeHandlers.get("settings:save");
    await expect(
      saveHandler?.(validEvent, { listeners: { sync: { host: "192.168.1.44" } } }),
    ).rejects.toThrow(/lanOptIn/);
    await expect(
      saveHandler?.(validEvent, { listeners: { sync: { host: "0.0.0.0", lanOptIn: true } } }),
    ).rejects.toThrow();
    await expect(
      saveHandler?.(validEvent, { listeners: { sync: { host: "8.8.8.8", lanOptIn: true } } }),
    ).rejects.toThrow();
    await saveHandler?.(validEvent, {
      listeners: { sync: { enabled: true, lanOptIn: true, host: "192.168.1.44", port: 47825 } },
    });
    expect(config.value.listeners.sync).toMatchObject({
      enabled: true,
      lanOptIn: true,
      host: "192.168.1.44",
      port: 47825,
    });

    // Locked-data state refuses sync pairing / sync actions cleanly without throwing uncaught errors.
    locked = true;
    const lockedBegin = (await invokeHandlers.get("settings:sync-pair-begin")?.(validEvent)) as {
      ok: boolean;
      error?: string;
    };
    expect(lockedBegin.ok).toBe(false);
    expect(lockedBegin.error).toMatch(/locked/i);
    const lockedRun = (await invokeHandlers.get("settings:sync-run")?.(validEvent)) as {
      ok: boolean;
      error?: string;
    };
    expect(lockedRun.ok).toBe(false);
    expect(lockedRun.error).toMatch(/locked/i);
  });
});
