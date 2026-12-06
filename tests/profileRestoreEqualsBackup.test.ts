import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dialog } from "electron";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { McpLockfileStore, mcpLockfilePath } from "../src/core/mcpLockfile.ts";
import { historyFile, journalFile } from "../src/core/paths.ts";
import { A2A_NONCES_FILE } from "../src/core/a2aTransport.ts";
import {
  exportProfileBackup,
  keptAcrossRestore,
  PROFILE_STATE_FILES,
  readPreRestoreBackupFile,
} from "../src/core/profileBackup.ts";
import { STATION_DEVICES_FILE, STATION_TLS_FILE } from "../src/core/station.ts";
import { STATION_ACCOUNT_FILE } from "../src/core/stationAccount.ts";
import { WORKFLOW_SIGNING_KEY_FILE } from "../src/core/workflowRunner.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { loadOrCreateUserSyncIdentity } from "../src/core/sync/memorySyncBridge.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";
import type { ProfileRestoreActionResult } from "../src/shared/settings.ts";

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, settingsWebContents } = vi.hoisted(() => ({
  invokeHandlers: new Map<string, IpcHandler>(),
  settingsWebContents: {
    id: 7,
    send: () => undefined,
    setWindowOpenHandler: () => undefined,
    on: () => undefined,
  },
}));

// Settings runs in Electron's main process: its window, dialogs and IPC are stand-ins here.
vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = settingsWebContents;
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
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => {
        invokeHandlers.set(channel, handler);
      },
      on: () => undefined,
    },
    shell: { showItemInFolder: () => undefined },
  };
});

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
const PASSPHRASE = "restore-equals-backup-pass";
const PINS = "mcp-tools.lock.enc";
const OLD_CONVERSATION = [
  { type: "user", text: "The old profile's question." },
  { type: "model", response: ["The old profile's answer."] },
];
const OLD_JOURNAL = {
  version: 1,
  turns: [{ at: "2026-12-04T10:00:00.000Z", said: "Old profile.", reply: "Noted.", did: [] }],
};

const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close().catch(() => undefined);
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function memoryKeyring(): KeyringSecretBackend {
  const map = new Map<string, Buffer>();
  return {
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

function storeOn(dir: string, keyring: KeyringSecretBackend): EncryptedStore {
  return new EncryptedStore({ dataDir: dir, keyring, secretBackend: PROBE });
}

async function boot(dir: string, keyring: KeyringSecretBackend): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    workspaceDirOverride: join(dir, "..", `workspace-of-${basename(dir)}`),
    startIpcServer: false,
    skipBackgroundTimers: true,
    keyring,
    secretBackend: PROBE,
  });
  closers.push(() => daemon.stop());
  await daemon.start();
  return daemon;
}

interface Machines {
  root: string;
  dirA: string;
  dirB: string;
  keyringA: KeyringSecretBackend;
  keyringB: KeyringSecretBackend;
  archive: string;
}

async function twoMachines(): Promise<Machines> {
  const root = await mkdtemp(join(tmpdir(), "astra-restore-equals-"));
  dirs.push(root);
  const dirA = join(root, "machine-a");
  const dirB = join(root, "machine-b");
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });
  return {
    root,
    dirA,
    dirB,
    keyringA: memoryKeyring(),
    keyringB: memoryKeyring(),
    archive: join(root, "profile.anprof"),
  };
}

/** Machine A: a profile her daemon made, with one note and nothing else; then its backup. */
async function backUpMachineA(m: Machines): Promise<string[]> {
  const a = await boot(m.dirA, m.keyringA);
  await a.getMemoryStore()?.save({ kind: "fact", text: "A note from the backup." });
  await a.stop();
  const summary = await exportProfileBackup(m.dirA, m.archive, {
    passphrase: PASSPHRASE,
    encryptedStore: storeOn(m.dirA, m.keyringA),
  });
  return summary.files.map((file) => file.name);
}

async function pinTools(dir: string, enc: EncryptedStore): Promise<void> {
  const pins = new McpLockfileStore({ filePath: mcpLockfilePath(dir), encryptedStore: enc });
  await pins.load();
  await pins.approveServerTools("notes-server", [
    { name: "search_notes", description: "Searches notes.", inputSchema: { type: "object" } },
  ]);
}

/** Settings -> Restore Profile on the app whose data folder is `dir`: that file, confirmed. */
async function restoreThroughSettings(
  m: Machines,
  dir: string,
  enc: EncryptedStore,
): Promise<ProfileRestoreActionResult> {
  invokeHandlers.clear();
  process.env["ASTRA_NAVI_DATA_DIR"] = dir;
  const config = new ConfigStore(join(m.root, `settings-of-${basename(dir)}.json`));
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
    beforeProfileRestore: async () => undefined,
    relaunchAfterRestore: () => undefined,
    sendToWindow: () => undefined,
    rebuildTrayMenu: () => undefined,
  });
  controller.openSettings();
  controller.registerSettingsIpc();
  const handler = invokeHandlers.get("settings:import-profile");
  if (!handler) throw new Error("no IPC handler for settings:import-profile");
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
    canceled: false,
    filePaths: [m.archive],
  });
  vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false });
  return (await handler(
    { sender: settingsWebContents },
    { passphrase: PASSPHRASE },
  )) as ProfileRestoreActionResult;
}

function restored(result: ProfileRestoreActionResult) {
  if (!result.ok) throw new Error(`Restore failed: ${result.error ?? "canceled"}`);
  return result.result;
}

describe("After a restore the profile is the backup's", () => {
  it("takes out every sealed and state file of the old profile that the backup does not hold, and keeps a copy", async () => {
    const m = await twoMachines();
    const inBackup = await backUpMachineA(m);
    expect(inBackup).not.toContain("conversation.enc");

    // Machine B has been used: a conversation, a journal, her lists, plain state files, and
    // sealed files no backup holds (reply records, a mission's step output, a copy made
    // before a migration), all sealed with B's key.
    await (await boot(m.dirB, m.keyringB)).stop();
    const encB = storeOn(m.dirB, m.keyringB);
    await new SealedDocument(historyFile(m.dirB), encB).write(JSON.stringify(OLD_CONVERSATION));
    await new SealedDocument(journalFile(m.dirB), encB).write(JSON.stringify(OLD_JOURNAL));
    const oldSealed = [
      "conversation.enc",
      "journal.enc",
      "compiled-skills.enc",
      "offline-outbox.enc",
      "agenda.enc",
      "reminders.enc",
      "missions.enc",
      "routines.enc",
      "traces.enc",
      "traces-0000000001.enc",
      "training-pairs.enc",
      "mission-artifact.m1.step-1-try-1.txt.enc",
      "pre-migration.memory.2026-01-01T00-00-00-000Z-abcd1234.enc",
    ];
    const writtenHere = new Set<string>();
    for (const name of oldSealed) {
      if (existsSync(join(m.dirB, name))) continue;
      await encB.writeEncrypted(name, `old ${name}`);
      writtenHere.add(name);
    }
    const oldPlain = ["exclusions.json", "standing-orders.json", "play-log.json", "agenda.json"];
    for (const name of oldPlain) await writeFile(join(m.dirB, name), `{"old":"${name}"}`);
    // This device's own sync keys and paired devices are not the profile's: they stay.
    const syncNodeId = loadOrCreateUserSyncIdentity(undefined, m.dirB, encB).nodeId;
    expect(existsSync(join(m.dirB, "sync-identity.enc"))).toBe(true);

    const result = restored(await restoreThroughSettings(m, m.dirB, encB));
    // Every profile state file and every sealed file now in the folder came from the backup,
    // but for this computer's key slots and sync identity, the note of which plain files in
    // this folder are hers, and the key of this computer's that the copies below are sealed
    // with (with the note, made just before it, of what an older version left in this
    // computer's snapshot folder).
    const present = (await readdir(m.dirB)).filter(
      (name) => name.endsWith(".enc") || PROFILE_STATE_FILES.some((known) => known === name),
    );
    expect(present.sort()).toEqual(
      [
        ...inBackup,
        "key-slots.json",
        "sealed-since.enc",
        "snapshot-key.enc",
        "snapshot-upgrade.enc",
        "sync-identity.enc",
      ].sort(),
    );
    expect((await readdir(m.dirB)).filter((name) => name.startsWith("her.db-"))).toEqual([]);

    expect(result.restoredFiles.sort()).toEqual([...inBackup].sort());
    expect(result.removedFiles).toEqual([...oldSealed, ...oldPlain].sort());

    // Nothing was thrown away: each is in the snapshot the restore made first.
    const snapshot = result.backupSnapshotDir;
    if (!snapshot) throw new Error("The restore made no snapshot.");
    // Each is there as a sealed copy: a profile state file as it was, and a sealed file that
    // no backup holds opened with her key first, so its copy still opens after her key is
    // changed.
    expect((await readdir(snapshot)).sort()).toEqual(
      expect.arrayContaining([...oldSealed, ...oldPlain].map((name) => `${name}.copy.enc`).sort()),
    );
    expect((await readdir(snapshot)).every((name) => name.endsWith(".copy.enc"))).toBe(true);
    for (const name of oldPlain) {
      expect((await readPreRestoreBackupFile(encB, snapshot, name)).toString("utf8")).toBe(
        `{"old":"${name}"}`,
      );
    }
    const notStateFiles = [...writtenHere].filter(
      (name) => !PROFILE_STATE_FILES.some((known) => known === name),
    );
    expect(notStateFiles).toContain("traces-0000000001.enc");
    for (const name of notStateFiles) {
      expect((await readPreRestoreBackupFile(encB, snapshot, name)).toString("utf8")).toBe(
        `old ${name}`,
      );
    }
    expect(
      JSON.parse(
        encB
          .unseal(
            (await readPreRestoreBackupFile(encB, snapshot, "conversation.enc")).toString("utf8"),
            "conversation.enc",
          )
          .toString("utf8"),
      ),
    ).toEqual(OLD_CONVERSATION);

    // Her next start is the backup's profile: its note, and none of the old conversation.
    const b = await boot(m.dirB, m.keyringB);
    expect(
      b
        .getMemoryStore()
        ?.all()
        .map((note) => note.text),
    ).toEqual(["A note from the backup."]);
    expect(b.getLearner()?.waiting).toBe(0);
    expect(
      loadOrCreateUserSyncIdentity(undefined, m.dirB, storeOn(m.dirB, m.keyringB)).nodeId,
    ).toBe(syncNodeId);
    expect(await new SealedDocument(historyFile(m.dirB), storeOn(m.dirB, m.keyringB)).read()).toBe(
      null,
    );
  }, 120_000);

  it("leaves this computer's own sealed files where they are: Station pairing, SSH keys, workflows, nonces and the search count", async () => {
    const m = await twoMachines();
    await backUpMachineA(m);
    await (await boot(m.dirB, m.keyringB)).stop();
    const encB = storeOn(m.dirB, m.keyringB);
    // No backup carries these (README: re-pair after a restore on another machine). On the
    // machine they belong to, a restore that moved them away would unpair every phone, lose
    // her SSH keys and recorded workflows, and let an old A2A message be replayed.
    const ownFiles = [
      STATION_TLS_FILE,
      STATION_DEVICES_FILE,
      STATION_ACCOUNT_FILE,
      WORKFLOW_SIGNING_KEY_FILE,
      // A recorded workflow, and one under the name an earlier build gave it.
      "workflow-0123456789abcdef.enc",
      "workflow-morning-report.enc",
      "fleet-0123456789abcdef.enc",
      A2A_NONCES_FILE,
      "search-count.enc",
    ];
    for (const name of ownFiles) {
      expect(keptAcrossRestore(name), name).toBe(true);
      await encB.writeEncrypted(name, `this computer's ${name}`);
    }
    // A sealed file that only looks like one of them is the old profile's, and goes.
    const lookalikes = ["fleet-notes.enc", "station-tls-old.enc"];
    for (const name of lookalikes) {
      expect(keptAcrossRestore(name), name).toBe(false);
      await encB.writeEncrypted(name, `old ${name}`);
    }

    const result = restored(await restoreThroughSettings(m, m.dirB, encB));
    for (const name of ownFiles) {
      expect(result.removedFiles, name).not.toContain(name);
      expect((await encB.readEncrypted(name)).toString("utf8"), name).toBe(
        `this computer's ${name}`,
      );
    }
    for (const name of lookalikes) {
      expect(result.removedFiles, name).toContain(name);
      expect(existsSync(join(m.dirB, name)), name).toBe(false);
    }
  }, 120_000);

  it("keeps this computer's MCP tool pins when the backup holds none, and says so", async () => {
    const m = await twoMachines();
    const inBackup = await backUpMachineA(m);
    expect(inBackup).not.toContain(PINS);

    await (await boot(m.dirB, m.keyringB)).stop();
    const encB = storeOn(m.dirB, m.keyringB);
    await pinTools(m.dirB, encB);
    const pinsBefore = await readFile(join(m.dirB, PINS));

    const result = restored(await restoreThroughSettings(m, m.dirB, encB));
    // A missing pin file would have every server pinned afresh, unasked, at its next connect.
    // The pins already here still refuse a server whose tools changed, so they stay.
    expect(await readFile(join(m.dirB, PINS))).toEqual(pinsBefore);
    expect(result.removedFiles).not.toContain(PINS);
    expect(result.notes).toEqual([
      expect.stringMatching(/holds no MCP tool pins.*already had were kept.*astra mcp pending/),
    ]);
    // The user is shown it before the app restarts.
    expect(JSON.stringify(vi.mocked(dialog.showMessageBox).mock.calls)).toContain(
      "holds no MCP tool pins",
    );

    const pins = new McpLockfileStore({
      filePath: mcpLockfilePath(m.dirB),
      encryptedStore: storeOn(m.dirB, m.keyringB),
    });
    await pins.load();
    expect(pins.hasServer("notes-server")).toBe(true);
  }, 120_000);

  it("says that pins which no longer open were kept, and how to reset them", async () => {
    const m = await twoMachines();
    await backUpMachineA(m);
    await (await boot(m.dirB, m.keyringB)).stop();
    const encB = storeOn(m.dirB, m.keyringB);
    await pinTools(m.dirB, encB);
    const envelope = JSON.parse(await readFile(join(m.dirB, PINS), "utf8")) as {
      ciphertext: string;
    };
    envelope.ciphertext =
      (envelope.ciphertext[0] === "A" ? "B" : "A") + envelope.ciphertext.slice(1);
    await writeFile(join(m.dirB, PINS), JSON.stringify(envelope));

    const result = restored(await restoreThroughSettings(m, m.dirB, encB));
    expect(existsSync(join(m.dirB, PINS))).toBe(true);
    expect(result.notes).toEqual([expect.stringContaining("astra mcp reset-pins --yes")]);
  }, 120_000);

  it("restores the backup's own pins over the old ones, with nothing to say", async () => {
    const m = await twoMachines();
    const a = await boot(m.dirA, m.keyringA);
    await a.stop();
    const encA = storeOn(m.dirA, m.keyringA);
    const pinsA = new McpLockfileStore({ filePath: mcpLockfilePath(m.dirA), encryptedStore: encA });
    await pinsA.load();
    await pinsA.approveServerTools("backup-server", [
      { name: "list_files", description: "Lists files.", inputSchema: { type: "object" } },
    ]);
    await exportProfileBackup(m.dirA, m.archive, { passphrase: PASSPHRASE, encryptedStore: encA });

    await (await boot(m.dirB, m.keyringB)).stop();
    const encB = storeOn(m.dirB, m.keyringB);
    await pinTools(m.dirB, encB);

    const result = restored(await restoreThroughSettings(m, m.dirB, encB));
    expect(result.notes).toEqual([]);
    const pins = new McpLockfileStore({
      filePath: mcpLockfilePath(m.dirB),
      encryptedStore: storeOn(m.dirB, m.keyringB),
    });
    await pins.load();
    expect(pins.hasServer("backup-server")).toBe(true);
    expect(pins.hasServer("notes-server")).toBe(false);
  }, 120_000);

  it("says nothing about pins when neither has any and the backup names no MCP server", async () => {
    const m = await twoMachines();
    await backUpMachineA(m);
    await (await boot(m.dirB, m.keyringB)).stop();
    const result = restored(await restoreThroughSettings(m, m.dirB, storeOn(m.dirB, m.keyringB)));
    expect(result.notes).toEqual([]);
    expect(existsSync(join(m.dirB, PINS))).toBe(false);
  }, 120_000);
});
