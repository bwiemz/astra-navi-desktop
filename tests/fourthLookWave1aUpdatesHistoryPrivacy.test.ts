import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
const mockIpcHandlers = new Map<string, (ev: unknown, input?: unknown) => Promise<unknown>>();
vi.mock("electron", () => ({
  app: { getVersion: () => "1.0.0-beta.6", getAppPath: () => process.cwd() },
  ipcMain: {
    handle: (ch: string, fn: (ev: unknown, input?: unknown) => Promise<unknown>) => {
      mockIpcHandlers.set(ch, fn);
    },
    on: () => undefined,
  },
}));

import { Brain } from "../src/core/brain.ts";
import { checkBootstrapStatus } from "../src/core/bootstrap.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { ShadowIfcTracker } from "../src/core/shadowIfc.ts";
import {
  prependRecoveredLocalHistory,
  type SessionManagerHost,
} from "../src/core/engine/sessionManager.ts";
import { executeCryptographicErasure } from "../src/core/erasureCascade.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { MemoryOsStore } from "../src/core/memoryOs.ts";
import {
  clearMixedRestoreWarning,
  getLastMixedRestoreWarning,
  PRE_RESTORE_BACKUPS_DIR,
  RESTORE_JOURNAL_FILE,
} from "../src/core/profileBackup.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import {
  DEFAULT_SIGNED_MANIFEST_URL,
  signRuntimeManifest,
  type UnsignedSignedRuntimeManifest,
} from "../src/core/signedRuntimeManifest.ts";
import { checkSignedRuntimeUpdate } from "../src/core/updateCheck.ts";
import { toolVerdict } from "../src/core/permissions.ts";
import {
  MEMORY_OS_PRIVACY_IPC_CHANNELS,
  registerMemoryOsPrivacyIpc,
} from "../src/main/settingsHandlers/memoryOsPrivacyIpc.ts";

const ROOT = resolve(import.meta.dirname, "..");
const activeDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  activeDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of activeDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Fourth Look Wave 1A: updates fallback, dual Android keys, history/erase locks, restart taint, mixed-restore dismiss, browser-bridge ID", () => {
  it("Settings update check omits explicit manifestUrl so pre-release GitHub fallback finds beta releases after HTTP 404", async () => {
    const ipcSrc = await readFile(
      join(ROOT, "src/main/settingsHandlers/diagnosticsUpdatesIpc.ts"),
      "utf8",
    );
    const checkUpdatesBlock = ipcSrc.slice(
      ipcSrc.indexOf('ipcMain.handle("settings:check-updates"'),
      ipcSrc.indexOf('ipcMain.handle("settings:clear-safe-mode"'),
    );
    expect(checkUpdatesBlock).toContain("checkSignedRuntimeUpdate({");
    expect(checkUpdatesBlock).not.toContain("manifestUrl:");

    // Live verification of the exact checkSignedRuntimeUpdate path without manifestUrl:
    // /releases/latest/download/... returns 404 (all releases are pre-releases), then
    // the fallback queries GitHub releases API and validates the signed pre-release manifest.
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const now = Date.UTC(2026, 11, 23, 12, 0, 0);
    const payload: UnsignedSignedRuntimeManifest = {
      schemaVersion: 1,
      appVersion: "1.0.0-beta.7",
      tag: "v1.0.0-beta.7",
      sequenceNumber: 25,
      minimumSafeVersion: "1.0.0-beta.1",
      minCompanionProtocolVersion: 1,
      rollbackFloor: 24,
      issuedAt: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 14 * 24 * 60 * 60 * 1000).toISOString(),
      releaseUrl: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.0.0-beta.7",
      artifacts: [
        {
          kind: "app",
          id: "astra-navi-linux-x64",
          version: "1.0.0-beta.7",
          platform: "linux",
          arch: "x64",
          format: "AppImage",
          url: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.0.0-beta.7/AstraNavi-1.0.0-beta.7-x86_64.AppImage",
          sha256: "a".repeat(64),
          sizeBytes: 1024,
          osSignaturePolicy: "ed25519-only",
        },
      ],
    };
    const signedManifest = signRuntimeManifest(payload, privateKeyPem);
    const requestedUrls: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url === DEFAULT_SIGNED_MANIFEST_URL) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.includes("/repos/bwiemz/astra-navi-desktop/releases")) {
        return new Response(
          JSON.stringify([
            {
              tag_name: "v1.0.0-beta.7",
              draft: false,
              prerelease: true,
              assets: [
                {
                  name: "runtime-manifest.json",
                  browser_download_url:
                    "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.0.0-beta.7/runtime-manifest.json",
                },
              ],
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1.0.0-beta.7/runtime-manifest.json")) {
        return new Response(JSON.stringify(signedManifest), { status: 200 });
      }
      return new Response("unexpected", { status: 404 });
    }) as unknown as typeof fetch;

    const result = await checkSignedRuntimeUpdate({
      currentVersion: "1.0.0-beta.6",
      trustedPublicKeysPem: [publicKeyPem],
      env: {},
      exists: () => false,
      fetchImpl: mockFetch,
      nowMs: () => now,
    });
    expect(result.status).toBe("update-available");
    expect(result.latestVersion).toBe("1.0.0-beta.7");
    expect(requestedUrls[0]).toBe(DEFAULT_SIGNED_MANIFEST_URL);
    expect(requestedUrls.some((u) => u.endsWith("/v1.0.0-beta.7/runtime-manifest.json"))).toBe(true);
  });

  it("recovers locked disk conversation into local history only, never leaking it to an isolated off-machine session", () => {
    let localHistory: ChatHistoryItem[] = [];
    let routedChatHistory: ChatHistoryItem[] = [
      { type: "system", text: "System prompt" },
      { type: "user", text: "Turn 1 on cloud/cluster" },
      { type: "model", response: ["Reply 1 on cloud/cluster"] },
    ];
    let routedSyncedCount = 0;

    const fakeHost = {
      getHistoryRef: () => localHistory,
      setHistoryRef: (items: ChatHistoryItem[]) => {
        localHistory = items;
      },
      getLoaded: () => null,
      getRoutedSession: () => ({
        key: "home-cluster:chat:peer-1",
        label: "peer-1",
        session: {
          getChatHistory: () => routedChatHistory,
          setChatHistory: (items: ChatHistoryItem[]) => {
            routedChatHistory = items;
          },
        },
      }),
      isRoutedStale: () => false,
      isRoutedSessionWasIsolated: () => true,
      getRoutedSessionSyncedCount: () => routedSyncedCount,
      setRoutedSessionSyncedCount: (n: number) => {
        routedSyncedCount = n;
      },
      getRemoteSession: () => null,
      isRemoteStale: () => false,
      isRemoteSessionWasIsolated: () => false,
    } as unknown as SessionManagerHost;

    const recovered: ChatHistoryItem[] = [
      { type: "user", text: "Private earlier chat from disk" },
      { type: "model", response: ["Earlier private reply"] },
    ];
    prependRecoveredLocalHistory(fakeHost, recovered);

    // Recovered history MUST sit strictly in localHistory and NEVER enter routedChatHistory.
    expect(localHistory.map((m) => (m.type === "user" ? m.text : ""))).toContain(
      "Private earlier chat from disk",
    );
    expect(JSON.stringify(routedChatHistory)).not.toContain("Private earlier chat from disk");
    expect(routedChatHistory).toHaveLength(3);
  });

  it("waits for locked conversation save/merge before compacting so older conversation is never overwritten", async () => {
    const dir = await makeTempDir("astra-fl4-compact-lock-");
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "compact-lock-passphrase" });
    const config = new ConfigStore(join(dir, "config.json"));
    const memory = new MemoryStore(join(dir, "memory.json"), undefined, { encryptedStore: enc });
    const historyFile = join(dir, "conversation.json");

    // Seed an older saved conversation on disk.
    const olderTurns: ChatHistoryItem[] = [
      { type: "user", text: "Older project architecture decision: use SQLite WAL." },
      { type: "model", response: ["Noted — SQLite WAL is locked in."] },
    ];
    const seedDoc = new SealedDocument(historyFile, enc, "conversation.enc");
    await seedDoc.write(
      JSON.stringify({
        version: 2,
        localOnly: false,
        lanOwnerHandoffBlocked: false,
        items: olderTurns,
        turnTaints: [{ outsideText: false, externalOutsideText: false, visualTaint: false }],
      }),
    );

    // Simulate EBUSY lock on startup read, releasing right when saveHistory retries.
    let busyReadsRemaining = 1;
    const origRead = SealedDocument.prototype.read;
    let releaseSaveRead!: () => void;
    const saveReadGate = new Promise<void>((r) => {
      releaseSaveRead = r;
    });
    vi.spyOn(SealedDocument.prototype, "read").mockImplementation(async function (
      this: SealedDocument,
    ) {
      if (this.sealedName === "conversation.enc") {
        if (busyReadsRemaining > 0) {
          busyReadsRemaining -= 1;
          const err = Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
          (this as unknown as { transientReadFailed: boolean }).transientReadFailed = true;
          throw err;
        }
        await saveReadGate;
      }
      return origRead.call(this);
    });

    let liveHistory: ChatHistoryItem[] = [];
    const summarisedInputs: string[] = [];
    const engine = {
      getHistory: () => liveHistory.slice(),
      setHistory: (items: ChatHistoryItem[]) => {
        liveHistory = items.slice();
      },
      prependRecoveredLocalHistory: (items: readonly ChatHistoryItem[]) => {
        liveHistory = [...items, ...liveHistory];
        return true;
      },
      meter: () => ({ size: 120, held: 115, used: 115 }),
      countTokens: (text: string) => Math.max(1, Math.ceil(text.length / 3)),
      sideQuestion: async (_inst: string, text: string) => {
        summarisedInputs.push(text);
        return "Summary retaining Older project architecture decision (SQLite WAL).";
      },
      restingNow: () => undefined,
      inferenceLocality: () => ({ scope: "local-gguf", leavesMachine: false, label: "local" }),
      effectiveLocality: () => ({ scope: "local-gguf", leavesMachine: false, label: "local" }),
      isSessionLocalOnly: () => false,
    } as unknown as LocalEngine;

    const brain = new Brain({
      config,
      memory,
      environment: {
        userName: "owner",
        home: dir,
        workspace: dir,
        osName: "Linux",
        desktop: "kde",
        commands: new Set(),
      },
      engine,
      historyFile,
      encryptedStore: enc,
      emit: () => undefined,
    });

    // Startup load fails transiently (EBUSY).
    await brain.loadSavedConversationOnce();
    // User sends several messages while locked.
    liveHistory = [
      { type: "user", text: "Message A ".repeat(15) },
      { type: "model", response: ["Reply A ".repeat(15)] },
      { type: "user", text: "Message B ".repeat(15) },
      { type: "model", response: ["Reply B ".repeat(15)] },
      { type: "user", text: "Message C ".repeat(15) },
      { type: "model", response: ["Reply C ".repeat(15)] },
    ];

    // Kick off saveHistory + makeRoom concurrently (just like finishReply does).
    const savePromise = brain.saveHistory();
    const makeRoomPromise = (brain as unknown as { makeRoom: () => Promise<void> }).makeRoom();
    releaseSaveRead();
    await Promise.all([savePromise, makeRoomPromise]);
    await (brain as unknown as { saveChain: Promise<void> }).saveChain;

    // Older disk message MUST have been merged before compaction ran (either still in liveHistory
    // or passed into the summariser input — never silently lost!).
    expect(summarisedInputs.length).toBeGreaterThan(0);
    const combinedEvidence = `${JSON.stringify(liveHistory)}\n${summarisedInputs.join("\n")}`;
    expect(combinedEvidence).toContain("Older project architecture decision");
  });

  it("reports incomplete erasure honestly when conversation.enc is busy and strips queued erasure before merging on unlock", async () => {
    const dir = await makeTempDir("astra-fl4-erase-lock-");
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "erase-lock-passphrase" });
    const config = new ConfigStore(join(dir, "config.json"));
    const memory = new MemoryStore(join(dir, "memory.json"), undefined, { encryptedStore: enc });
    const memoryOs = new MemoryOsStore({ encryptedStore: enc });
    const historyFile = join(dir, "conversation.json");

    const seedDoc = new SealedDocument(historyFile, enc, "conversation.enc");
    await seedDoc.write(
      JSON.stringify({
        version: 2,
        localOnly: false,
        lanOwnerHandoffBlocked: false,
        items: [
          { type: "user", text: "Remember CobaltValkyrie for tomorrow." },
          { type: "model", response: ["Got it, CobaltValkyrie noted."] },
          { type: "user", text: "Also remind me to water the plants." },
          { type: "model", response: ["Sure, watering plants noted."] },
        ],
        turnTaints: [
          { outsideText: false, externalOutsideText: false, visualTaint: false },
          { outsideText: false, externalOutsideText: false, visualTaint: false },
        ],
      }),
    );

    let locked = true;
    const origRead = SealedDocument.prototype.read;
    vi.spyOn(SealedDocument.prototype, "read").mockImplementation(async function (
      this: SealedDocument,
    ) {
      if (this.sealedName === "conversation.enc" && locked) {
        (this as unknown as { transientReadFailed: boolean }).transientReadFailed = true;
        throw Object.assign(new Error("EBUSY: file locked"), { code: "EBUSY" });
      }
      return origRead.call(this);
    });

    let liveHistory: ChatHistoryItem[] = [];
    const engine = {
      getHistory: () => liveHistory.slice(),
      setHistory: (items: ChatHistoryItem[]) => {
        liveHistory = items.slice();
      },
      prependRecoveredLocalHistory: (items: readonly ChatHistoryItem[]) => {
        liveHistory = [...items, ...liveHistory];
        return true;
      },
      refresh: () => undefined,
      restingNow: () => undefined,
      isSessionLocalOnly: () => false,
    } as unknown as LocalEngine;

    const brain = new Brain({
      config,
      memory,
      environment: {
        userName: "owner",
        home: dir,
        workspace: dir,
        osName: "Linux",
        desktop: "kde",
        commands: new Set(),
      },
      engine,
      historyFile,
      encryptedStore: enc,
      emit: () => undefined,
    });

    await brain.loadSavedConversationOnce();

    // Wire real memoryOsPrivacyIpc handler to inspect the exact IPC view Settings receives.
    mockIpcHandlers.clear();
    registerMemoryOsPrivacyIpc({
      config,
      assertSettingsWindow: () => undefined,
      assertDataUnlocked: () => undefined,
      getDataDir: () => dir,
      getMemoryOs: () => memoryOs,
      getErasureReceiptStore: () =>
        ({
          listReceipts: async () => [],
          appendReceipt: async () => undefined,
          latestReceiptHash: async () => null,
        }) as never,
      getMemoryStore: () => memory,
      getEncryptedStore: () => enc,
      executeDaemonErasureCascade: async (req) =>
        executeCryptographicErasure({
          ...req,
          requestedBy: "owner",
          surfaces: {
            memoryOs,
            memoryStore: memory,
            encryptedStore: enc,
            dataDir: dir,
            brain,
          },
        }),
    });

    const runHandler = mockIpcHandlers.get(MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureCascadeRun);
    if (!runHandler) throw new Error("Expected erasureCascadeRun IPC handler to be registered");
    const busyRes = (await runHandler({}, { matchTokens: ["CobaltValkyrie"], reason: "forget" })) as {
      ok: true;
      complete: boolean;
      incompleteSurfaces: string[];
      residualSurfaces: number;
    };
    expect(busyRes.ok).toBe(true);
    expect(busyRes.complete).toBe(false);
    expect(busyRes.incompleteSurfaces).toContain("conversation");
    expect(busyRes.residualSurfaces).toBeGreaterThanOrEqual(1);

    // Verify Settings UI renders "Not erased — try again" when incomplete.
    const panelSrc = await readFile(
      join(ROOT, "src/renderer/src/settings/memoryOsPrivacyPanel.ts"),
      "utf8",
    );
    expect(panelSrc).toContain("Not erased — try again");

    // Now release the lock and send a new message/save: CobaltValkyrie must NOT come back!
    locked = false;
    liveHistory = [
      { type: "user", text: "Hello after unlock" },
      { type: "model", response: ["Hi there!"] },
    ];
    await brain.saveHistory();

    expect(JSON.stringify(liveHistory)).not.toContain("CobaltValkyrie");
    expect(JSON.stringify(liveHistory)).toContain("water the plants");
    const savedOnDisk = await new SealedDocument(historyFile, enc, "conversation.enc").read();
    expect(savedOnDisk ?? "").not.toContain("CobaltValkyrie");
    expect(savedOnDisk ?? "").toContain("water the plants");
  });

  it("keeps ls and git status auto-allowed after restart when saved conversation only read local workspace files", async () => {
    const dir = await makeTempDir("astra-fl4-restart-taint-");
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "restart-taint-passphrase" });
    const config = new ConfigStore(join(dir, "config.json"));
    const memory = new MemoryStore(join(dir, "memory.json"), undefined, { encryptedStore: enc });
    const historyFile = join(dir, "conversation.json");

    // Persist a conversation whose only taint came from a local workspace file read (externalOutsideText: false).
    const doc = new SealedDocument(historyFile, enc, "conversation.enc");
    await doc.write(
      JSON.stringify({
        version: 2,
        localOnly: false,
        lanOwnerHandoffBlocked: true,
        items: [
          { type: "user", text: "Read package.json" },
          { type: "model", response: ["Read package.json."] },
        ],
        turnTaints: [{ outsideText: true, externalOutsideText: false, visualTaint: false }],
      }),
    );

    let liveHistory: ChatHistoryItem[] = [];
    const engine = {
      getHistory: () => liveHistory.slice(),
      setHistory: (items: ChatHistoryItem[]) => {
        liveHistory = items.slice();
      },
      prependRecoveredLocalHistory: (items: readonly ChatHistoryItem[]) => {
        liveHistory = [...items, ...liveHistory];
        return true;
      },
      isSessionLocalOnly: () => false,
    } as unknown as LocalEngine;

    const brain = new Brain({
      config,
      memory,
      environment: {
        userName: "owner",
        home: dir,
        workspace: dir,
        osName: "Linux",
        desktop: "kde",
        commands: new Set(),
      },
      engine,
      historyFile,
      encryptedStore: enc,
      emit: () => undefined,
    });

    await brain.loadSavedConversationOnce();
    expect((brain as unknown as { readOutsideText: boolean }).readOutsideText).toBe(true);
    expect((brain as unknown as { externalOutsideText: boolean }).externalOutsideText).toBe(false);

    const shadowIfc = (brain as unknown as { shadowIfc: ShadowIfcTracker }).shadowIfc;
    const policy = {
      workspace: dir,
      home: dir,
      privateDirs: [],
      platform: "linux" as const,
      readOutsideText: true,
      onlyLocalReadOnlyOutsideText: !(brain as unknown as { externalOutsideText: boolean })
        .externalOutsideText,
      shadowIfc,
      ifcEnforcementMode: "enforced" as const,
    };
    expect((await toolVerdict("run_command", { command: "git status" }, policy)).decision).toBe(
      "allow",
    );
    expect((await toolVerdict("run_command", { command: "ls" }, policy)).decision).toBe("allow");
    expect(
      (
        await toolVerdict("run_command", { command: "git status" }, {
          ...policy,
          onlyLocalReadOnlyOutsideText: false,
        })
      ).decision,
    ).toBe("ask");

    // Whereas a saved conversation with external web/MCP taint (externalOutsideText: true) still prompts.
    await doc.write(
      JSON.stringify({
        version: 2,
        localOnly: false,
        lanOwnerHandoffBlocked: true,
        items: [
          { type: "user", text: "Fetch web page" },
          { type: "model", response: ["Fetched web page."] },
        ],
        turnTaints: [{ outsideText: true, externalOutsideText: true, visualTaint: false }],
      }),
    );
    const brain2 = new Brain({
      config,
      memory,
      environment: {
        userName: "owner",
        home: dir,
        workspace: dir,
        osName: "Linux",
        desktop: "kde",
        commands: new Set(),
      },
      engine,
      historyFile,
      encryptedStore: enc,
      emit: () => undefined,
    });
    await brain2.loadSavedConversationOnce();
    expect((brain2 as unknown as { externalOutsideText: boolean }).externalOutsideText).toBe(true);
  });

  it("preserves original detectedAt for pending restore journals and lets users dismiss mixed-restore warnings permanently", async () => {
    const dir = await makeTempDir("astra-fl4-mixed-dismiss-");
    const backupsDir = join(dir, PRE_RESTORE_BACKUPS_DIR);
    await mkdir(backupsDir, { recursive: true });

    // An old restore-in-progress.json must report its recorded startedAt rather than fabricating "now".
    const oldStart = "2026-12-01T08:30:00.000Z";
    await writeFile(
      join(backupsDir, RESTORE_JOURNAL_FILE),
      JSON.stringify({ version: 1, startedAt: oldStart, hadFiles: [], restoreNames: [] }),
      "utf8",
    );
    const inProgressWarning = getLastMixedRestoreWarning(dir);
    expect(inProgressWarning?.detectedAt).toBe(oldStart);
    await rm(join(backupsDir, RESTORE_JOURNAL_FILE), { force: true });

    // A restore-failed-<ts>.json warning is cleared cleanly by clearMixedRestoreWarning().
    const failedFile = join(backupsDir, "restore-failed-1797000000000.json");
    await writeFile(
      failedFile,
      JSON.stringify({
        version: 1,
        mixedWarning: {
          detectedAt: "2026-12-10T10:00:00.000Z",
          reason: "Previous restore could not roll back one file.",
          failedFiles: ["memory.enc"],
          journalFile: "restore-failed-1797000000000.json",
          recoveryCopiesDir: null,
        },
      }),
      "utf8",
    );
    expect(getLastMixedRestoreWarning(dir)?.detectedAt).toBe("2026-12-10T10:00:00.000Z");

    await clearMixedRestoreWarning(dir);
    expect(getLastMixedRestoreWarning(dir)).toBeNull();
    expect(existsSync(failedFile)).toBe(false);
  });

  it("checkBootstrapStatus flags beta 6 browser-bridge manifests with a mismatched Chromium extension ID as not ready", async () => {
    const dir = await makeTempDir("astra-fl4-bridge-id-");
    const home = join(dir, "home");
    const xdgConfig = join(home, ".config");
    const dataRoot = join(dir, "data");
    const launcherDir = join(dataRoot, "browser-bridge");
    const chromeHostsDir = join(xdgConfig, "google-chrome", "NativeMessagingHosts");
    await mkdir(launcherDir, { recursive: true });
    await mkdir(chromeHostsDir, { recursive: true });

    const launcherPath = join(launcherDir, "astra-navi-dom-bridge");
    await writeFile(launcherPath, "#!/usr/bin/env sh\n", "utf8");
    const manifestPath = join(chromeHostsDir, "app.astranavi.dom_bridge.json");

    // Stale beta 6 extension ID
    await writeFile(
      manifestPath,
      JSON.stringify({
        name: "app.astranavi.dom_bridge",
        description: "legacy",
        path: launcherPath,
        type: "stdio",
        allowed_origins: ["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"],
      }),
      "utf8",
    );
    const staleStatus = await checkBootstrapStatus({
      platform: "linux",
      home,
      xdgConfigHome: xdgConfig,
      dataRoot,
      modelsRoot: join(dir, "models"),
      appRoot: ROOT,
    });
    expect(staleStatus.browserBridge.ready).toBe(false);
    expect(staleStatus.browserBridge.detail).toMatch(/outdated extension ID/i);

    // Deterministic current extension ID
    const { DEFAULT_CHROMIUM_EXTENSION_ORIGIN } = await import("../browser-bridge/install-host.mjs");
    await writeFile(
      manifestPath,
      JSON.stringify({
        name: "app.astranavi.dom_bridge",
        description: "current",
        path: launcherPath,
        type: "stdio",
        allowed_origins: [DEFAULT_CHROMIUM_EXTENSION_ORIGIN],
      }),
      "utf8",
    );
    const okStatus = await checkBootstrapStatus({
      platform: "linux",
      home,
      xdgConfigHome: xdgConfig,
      dataRoot,
      modelsRoot: join(dir, "models"),
      appRoot: ROOT,
    });
    expect(okStatus.browserBridge.ready).toBe(true);
  });
});
