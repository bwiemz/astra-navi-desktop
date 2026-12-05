import { spawn } from "node:child_process";
import type * as NodeFsPromises from "node:fs/promises";
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dialog } from "electron";
import { DataDirFrozenError, isDataDirFrozen } from "../src/core/dataDirFreeze.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { herRecordsOpenElsewhere } from "../src/core/keyRecovery.ts";
import { historyFile, journalFile } from "../src/core/paths.ts";
import { exportProfileBackup, readPreRestoreBackupFile } from "../src/core/profileBackup.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { HerStore } from "../src/core/store.ts";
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

/**
 * Windows, for files another program holds open: SQLite opens her.db and its side files
 * without letting them be deleted, so there a rename over one, a rename of one or its
 * removal fails (EBUSY) for as long as it is open. Elsewhere all three go through, so here
 * they are refused as Windows refuses them while `heldOpen` names the files, and every try
 * is noted in `tried`.
 */
const { windowsHold } = vi.hoisted(() => ({
  windowsHold: { heldOpen: new Set<string>(), tried: [] as string[] },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  const refused = (...paths: unknown[]): Error | null => {
    const held = paths.map(String).find((path) => windowsHold.heldOpen.has(path));
    if (held === undefined) return null;
    windowsHold.tried.push(held);
    return Object.assign(new Error(`EBUSY: resource busy or locked, '${held}'`), {
      code: "EBUSY",
    });
  };
  const rename: typeof actual.rename = (from, to) => {
    const error = refused(from, to);
    return error ? Promise.reject(error) : actual.rename(from, to);
  };
  const rm: typeof actual.rm = (path, options) => {
    const error = refused(path);
    return error ? Promise.reject(error) : actual.rm(path, options);
  };
  const unlink: typeof actual.unlink = (path) => {
    const error = refused(path);
    return error ? Promise.reject(error) : actual.unlink(path);
  };
  return {
    ...actual,
    default: { ...actual, rename, rm, unlink },
    rename,
    rm,
    unlink,
  };
});

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
const PASSPHRASE = "restore-quiesce-pass";
const BACKUP_SAID = "What did the backup's profile ask?";
const BACKUP_REPLY = "This is the reply the backup holds.";
const HERE_SAID = "What did the profile that was here ask?";
const HERE_REPLY = "The reply of the profile that was here.";
const LATE_SAID = "A question still being answered when the restore began.";
const LATE_REPLY = "A reply that finishes after the restore.";

const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];
/** Every data folder a daemon of this file was started on. */
const dataDirs: string[] = [];

afterEach(async () => {
  vi.mocked(dialog.showMessageBox).mockReset();
  vi.mocked(dialog.showOpenDialog).mockReset();
  windowsHold.heldOpen.clear();
  windowsHold.tried.length = 0;
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close().catch(() => undefined);
  }
  // A test leaves her database closed: on Windows a file still open cannot be deleted, so
  // the folders below could not be removed.
  const stillOpen = dataDirs.splice(0).filter((dir) => herRecordsOpenElsewhere(dir));
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
  expect(stillOpen, "her.db is still open in these folders").toEqual([]);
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

interface StandInModel {
  /** What the model answers next. A promise holds the reply back until it settles. */
  reply: (said: string) => string | Promise<string>;
  /** False: a reply being written does not stop when she is interrupted (a stuck tool). */
  stopsWhenTold: boolean;
  /** Resolves when the model has next been given a prompt and is writing its reply. */
  untilWriting(): Promise<void>;
}

/**
 * Her daemon on `dir`, with a stand-in for the language model only: the real engine object,
 * her real Brain, Learner, archive and stores. Like the real model, the stand-in stops
 * writing when the turn is interrupted and returns what it had.
 */
async function boot(
  dir: string,
  keyring: KeyringSecretBackend,
): Promise<{ daemon: AstraDaemon; model: StandInModel }> {
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    workspaceDirOverride: join(dir, "..", `workspace-of-${basename(dir)}`),
    startIpcServer: false,
    skipBackgroundTimers: true,
    keyring,
    secretBackend: PROBE,
  });
  closers.push(() => daemon.stop());
  dataDirs.push(dir);
  await daemon.start();
  const engine = daemon.getEngine();
  if (!engine) throw new Error("The daemon has no engine.");

  let history: ChatHistoryItem[] = [];
  const waiting: (() => void)[] = [];
  const model: StandInModel = {
    reply: () => "Fine.",
    stopsWhenTold: true,
    untilWriting: () => new Promise<void>((resolve) => waiting.push(resolve)),
  };
  const session = {
    prompt: async (
      text: string,
      options: { signal?: AbortSignal; onTextChunk?(chunk: string): void },
    ): Promise<string> => {
      history.push({ type: "user", text });
      for (const tell of waiting.splice(0)) tell();
      const stopped = new Promise<string>((resolve) => {
        if (!model.stopsWhenTold) return;
        if (options.signal?.aborted) resolve("");
        options.signal?.addEventListener("abort", () => resolve(""), { once: true });
      });
      const reply = await Promise.race([Promise.resolve(model.reply(text)), stopped]);
      if (reply) options.onTextChunk?.(reply);
      history.push({ type: "model", response: reply ? [reply] : [] });
      return reply;
    },
    decide: () => Promise.resolve({ claimed: { value: 0 } }),
  };
  Object.assign(engine as unknown as Record<string, unknown>, {
    session: () => Promise.resolve(session),
    getHistory: () => history.slice(),
    setHistory: (items: ChatHistoryItem[]) => {
      history = items.filter((item) => item.type !== "system");
    },
    sideQuestion: () => Promise.resolve(null),
    brainInfo: () =>
      Promise.resolve({ label: "Standard 9B", fileName: null, onDisk: true, loaded: true }),
  } satisfies Partial<Record<keyof LocalEngine, unknown>>);
  return { daemon, model };
}

async function oneTurn(daemon: AstraDaemon, model: StandInModel, said: string, reply: string) {
  const brain = daemon.getBrain();
  if (!brain) throw new Error("The daemon has no brain.");
  model.reply = () => reply;
  expect(brain.send(said)).toBe(true);
  await brain.whenIdle();
}

interface Machines {
  root: string;
  dirA: string;
  dirB: string;
  keyringB: KeyringSecretBackend;
  archive: string;
}

/** Machine A had one exchange and was backed up. Machine B is a different, running profile. */
async function backupOfAnotherProfile(): Promise<Machines> {
  const root = await mkdtemp(join(tmpdir(), "astra-restore-quiesce-"));
  dirs.push(root);
  const dirA = join(root, "machine-a");
  const dirB = join(root, "machine-b");
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });
  const keyringA = memoryKeyring();
  const a = await boot(dirA, keyringA);
  await oneTurn(a.daemon, a.model, BACKUP_SAID, BACKUP_REPLY);
  await a.daemon.stop();
  const archive = join(root, "profile.anprof");
  await exportProfileBackup(dirA, archive, {
    passphrase: PASSPHRASE,
    encryptedStore: storeOn(dirA, keyringA),
  });
  return { root, dirA, dirB, keyringB: memoryKeyring(), archive };
}

/**
 * Settings -> Restore Profile in the app whose daemon is `daemon`, wired as the desktop
 * app wires it (src/main/index.ts): before anything is replaced she is quiesced.
 */
function settingsOf(
  m: Machines,
  daemon: AstraDaemon,
  quiesceTimeoutMs?: number,
): {
  restore(): Promise<ProfileRestoreActionResult>;
  invoke(channel: string, payload: unknown): Promise<unknown>;
  relaunches: () => number;
} {
  invokeHandlers.clear();
  process.env["ASTRA_NAVI_DATA_DIR"] = m.dirB;
  let relaunched = 0;
  const controller = createSettingsController({
    appOrigin: "app://astra-navi",
    config: daemon.getConfigStore(),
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
    encryptedStore: () => daemon.getEncryptedStore(),
    encryptionLockState: () => null,
    beforeProfileRestore: () =>
      daemon.quiesceForProfileReplace(
        quiesceTimeoutMs === undefined ? {} : { timeoutMs: quiesceTimeoutMs },
      ),
    relaunchAfterRestore: () => {
      relaunched += 1;
    },
    sendToWindow: () => undefined,
    rebuildTrayMenu: () => undefined,
  });
  controller.openSettings();
  controller.registerSettingsIpc();
  const handler = invokeHandlers.get("settings:import-profile");
  if (!handler) throw new Error("no IPC handler for settings:import-profile");
  return {
    relaunches: () => relaunched,
    invoke: async (channel, payload) => {
      const found = invokeHandlers.get(channel);
      if (!found) throw new Error(`no IPC handler for ${channel}`);
      return found({ sender: settingsWebContents }, payload);
    },
    restore: async () => {
      vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
        canceled: false,
        filePaths: [m.archive],
      });
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false });
      return (await handler(
        { sender: settingsWebContents },
        { passphrase: PASSPHRASE },
      )) as ProfileRestoreActionResult;
    },
  };
}

interface OnDisk {
  conversation: string;
  journal: string;
  turns: string[];
}

/** What a fresh start would read from `dir`: the conversation, the journal, her.db's turns. */
async function onDisk(dir: string, keyring: KeyringSecretBackend): Promise<OnDisk> {
  const enc = storeOn(dir, keyring);
  const conversation = (await new SealedDocument(historyFile(dir), enc).read()) ?? "";
  const journal = (await new SealedDocument(journalFile(dir), enc).read()) ?? "";
  // Read from a copy: opening her database where it is would write beside it.
  const copyDir = await mkdtemp(join(tmpdir(), "astra-restore-quiesce-db-"));
  dirs.push(copyDir);
  for (const name of ["her.db", "her.db-wal"]) {
    await copyFile(join(dir, name), join(copyDir, name)).catch(() => undefined);
  }
  const db = new DatabaseSync(join(copyDir, "her.db"));
  try {
    const rows = db.prepare("SELECT id, said FROM turns ORDER BY id").all() as {
      id: number;
      said: string;
    }[];
    const turns = rows.map((turn) => enc.openTurnField(turn.said, turn.id, "said"));
    return { conversation, journal, turns };
  } finally {
    db.close();
  }
}

function tick(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Another of her programs with her.db in `dir` open (her background service, an `astra`
 * command): a process of its own that opens the database as they do, reads from it, and
 * keeps it open until `close` is called. While it is open, renaming or removing her.db or
 * its side files fails as it does on Windows (`windowsHold`).
 */
async function heldOpenElsewhere(dir: string): Promise<{ close(): Promise<void> }> {
  const script = [
    'const { DatabaseSync } = require("node:sqlite");',
    "const db = new DatabaseSync(process.argv[1]);",
    'db.prepare("SELECT count(*) AS n FROM sqlite_master").get();',
    'process.stdout.write("open\\n");',
    'process.stdin.on("end", () => { db.close(); process.exit(0); });',
    "process.stdin.resume();",
  ].join("\n");
  const child = spawn(process.execPath, ["-e", script, join(dir, "her.db")], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  closers.push(async () => {
    child.kill();
    await exited;
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("exit", (code) => reject(new Error(`The holder exited early (${String(code)}).`)));
  });
  const real = await realpath(dir);
  for (const name of ["her.db", "her.db-wal", "her.db-shm"]) {
    windowsHold.heldOpen.add(join(dir, name));
    windowsHold.heldOpen.add(join(real, name));
  }
  return {
    close: async () => {
      child.stdin.end();
      await exited;
      windowsHold.heldOpen.clear();
    },
  };
}

/** Waits until the exchange that ended with `reply` is saved: a reply ends before its save does. */
async function untilSaved(dir: string, keyring: KeyringSecretBackend, reply: string) {
  await vi.waitFor(
    async () => {
      const now = await onDisk(dir, keyring);
      expect(now.conversation).toContain(reply);
      expect(now.journal).toContain(reply);
    },
    { timeout: 10_000, interval: 25 },
  );
}

describe("A profile restore from Settings while she is in the middle of a reply", () => {
  it("stops her first, so the reply that was being written cannot save over the restored profile", async () => {
    const m = await backupOfAnotherProfile();
    const { daemon, model } = await boot(m.dirB, m.keyringB);
    await oneTurn(daemon, model, HERE_SAID, HERE_REPLY);
    const brain = daemon.getBrain();
    const liveStore = daemon.getEncryptedStore();
    const liveConfig = daemon.getConfigStore();
    if (!brain || !liveStore) throw new Error("The daemon did not start.");

    // A second reply is being written when the user confirms the restore.
    let finishLate: (reply: string) => void = () => undefined;
    model.reply = () =>
      new Promise<string>((resolve) => {
        finishLate = resolve;
      });
    const writing = model.untilWriting();
    expect(brain.send(LATE_SAID)).toBe(true);
    await writing;
    expect(brain.isTurnActive()).toBe(true);

    const settings = settingsOf(m, daemon);
    const result = await settings.restore();
    expect(result.ok ? null : result.error).toBeNull();

    // The model lets go of its reply now, in the moment before the app restarts, and anything
    // else she had going gets time to finish.
    finishLate(LATE_REPLY);
    await tick(400);
    expect(settings.relaunches()).toBe(1);

    // What the next start reads is the backup's profile, and only that.
    const now = await onDisk(m.dirB, m.keyringB);
    expect(now.conversation).toContain(BACKUP_REPLY);
    expect(now.conversation).not.toContain(HERE_SAID);
    expect(now.conversation).not.toContain(LATE_SAID);
    expect(now.journal).toContain(BACKUP_SAID);
    expect(now.journal).not.toContain(LATE_SAID);
    expect(now.turns).toEqual([BACKUP_SAID]);

    // She took no new turn once the restore began, and every later write is refused: through
    // the store she had, a new one on the same folder, her settings and her database.
    expect(brain.send("Are you still there?")).toBe(false);
    expect(daemon.getBrain()).toBeNull();
    expect(isDataDirFrozen(m.dirB)).toBe(true);
    await expect(liveStore.writeEncrypted("conversation.enc", "late")).rejects.toBeInstanceOf(
      DataDirFrozenError,
    );
    expect(() => liveStore.writeEncryptedSync("journal.enc", "late")).toThrow(DataDirFrozenError);
    await expect(
      new SealedDocument(historyFile(m.dirB), storeOn(m.dirB, m.keyringB)).write("late"),
    ).rejects.toBeInstanceOf(DataDirFrozenError);
    await expect(liveConfig.update({ handsOff: true })).rejects.toBeInstanceOf(DataDirFrozenError);
    expect(() => new HerStore(join(m.dirB, "her.db"), { encryptedStore: liveStore })).toThrow(
      DataDirFrozenError,
    );
    expect(await onDisk(m.dirB, m.keyringB)).toEqual(now);
    expect((await readdir(m.dirB)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // The reply she was stopped in the middle of is not lost: it was saved before anything
    // was replaced, and is in the snapshot of the profile that was here.
    if (!result.ok || !result.result.backupSnapshotDir) throw new Error("No snapshot was made.");
    // (The snapshot holds a sealed copy of the sealed file, as it does of every file.)
    const keptFile = await readPreRestoreBackupFile(
      liveStore,
      result.result.backupSnapshotDir,
      "conversation.enc",
    );
    const kept = liveStore.unseal(keptFile.toString("utf8"), "conversation.enc").toString("utf8");
    expect(kept).toContain(HERE_REPLY);
    expect(kept).toContain(LATE_SAID);
  }, 120_000);

  it("is refused, with nothing touched and her still working, when the reply does not stop in time", async () => {
    const m = await backupOfAnotherProfile();
    const { daemon, model } = await boot(m.dirB, m.keyringB);
    await oneTurn(daemon, model, HERE_SAID, HERE_REPLY);
    const brain = daemon.getBrain();
    if (!brain) throw new Error("The daemon did not start.");
    await untilSaved(m.dirB, m.keyringB, HERE_REPLY);
    const before = await onDisk(m.dirB, m.keyringB);

    // This reply does not stop when told to (a tool that will not be interrupted).
    let finishLate: (reply: string) => void = () => undefined;
    model.stopsWhenTold = false;
    model.reply = () =>
      new Promise<string>((resolve) => {
        finishLate = resolve;
      });
    const writing = model.untilWriting();
    expect(brain.send(LATE_SAID)).toBe(true);
    await writing;

    const settings = settingsOf(m, daemon, 300);
    const result = await settings.restore();
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toMatch(/Nothing was changed/);
    await tick(400);
    expect(settings.relaunches()).toBe(0);

    // The profile that was here is untouched: no backup file, no snapshot, nothing frozen.
    expect(isDataDirFrozen(m.dirB)).toBe(false);
    expect(await readdir(m.dirB)).not.toContain("pre-restore-backups");
    expect((await onDisk(m.dirB, m.keyringB)).turns).toEqual(before.turns);
    expect((await onDisk(m.dirB, m.keyringB)).conversation).not.toContain(BACKUP_REPLY);

    // She goes on as before: the stuck reply ends, and she takes the next message.
    finishLate(LATE_REPLY);
    await brain.whenIdle();
    await oneTurn(daemon, model, "And one more question.", "One more answer.");
    await daemon.stop();
    const after = await onDisk(m.dirB, m.keyringB);
    expect(after.conversation).toContain("One more answer.");
    expect(after.turns).toContain("And one more question.");
  }, 120_000);

  it("tells the user and restarts when the restore fails after she was stopped, with the profile as it was", async () => {
    const m = await backupOfAnotherProfile();
    const { daemon, model } = await boot(m.dirB, m.keyringB);
    await oneTurn(daemon, model, HERE_SAID, HERE_REPLY);
    await untilSaved(m.dirB, m.keyringB, HERE_REPLY);
    const before = await onDisk(m.dirB, m.keyringB);
    // Something the restore refuses to write through, found only once it begins.
    await symlink(join(m.root, "elsewhere"), join(m.dirB, "agenda.enc"));

    const settings = settingsOf(m, daemon);
    const result = await settings.restore();
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toMatch(/symlink/i);

    // She was stopped for it, so the app cannot simply go on: the user is told, then it restarts.
    const told = JSON.stringify(vi.mocked(dialog.showMessageBox).mock.calls);
    expect(told).toContain("Your profile was not restored");
    expect(told).toContain("Your profile is as it was before.");
    await tick(400);
    expect(settings.relaunches()).toBe(1);
    expect(isDataDirFrozen(m.dirB)).toBe(true);

    await rm(join(m.dirB, "agenda.enc"));
    expect(await onDisk(m.dirB, m.keyringB)).toEqual(before);
  }, 120_000);

  it("is refused, and the app restarts, when she cannot be shut down in time: nothing is replaced and nothing more is written", async () => {
    const m = await backupOfAnotherProfile();
    const { daemon, model } = await boot(m.dirB, m.keyringB);
    await oneTurn(daemon, model, HERE_SAID, HERE_REPLY);
    await untilSaved(m.dirB, m.keyringB, HERE_REPLY);
    const before = await onDisk(m.dirB, m.keyringB);
    const liveStore = daemon.getEncryptedStore();
    const brain = daemon.getBrain();
    if (!liveStore || !brain) throw new Error("The daemon did not start.");
    // A part of her that does not finish stopping, until the end of the test.
    let subsystemStarted = false;
    let letGo: () => void = () => undefined;
    daemon.registerSubsystem("stuck", {
      start: () => {
        subsystemStarted = true;
      },
      stop: () =>
        new Promise<void>((resolve) => {
          letGo = resolve;
        }),
    });
    await vi.waitFor(() => expect(subsystemStarted).toBe(true));
    await tick(20);

    const settings = settingsOf(m, daemon, 300);
    const result = await settings.restore();
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toMatch(/could not be shut down completely/);
    expect(JSON.stringify(vi.mocked(dialog.showMessageBox).mock.calls)).toContain(
      "Your profile was not restored",
    );
    await tick(400);
    expect(settings.relaunches()).toBe(1);

    // Nothing of the backup was written and no snapshot was made; whatever of her is still
    // running takes no message and can write nothing until the restart.
    expect(await readdir(m.dirB)).not.toContain("pre-restore-backups");
    expect(await onDisk(m.dirB, m.keyringB)).toEqual(before);
    expect(isDataDirFrozen(m.dirB)).toBe(true);
    expect(brain.send("Are you still there?")).toBe(false);
    await expect(liveStore.writeEncrypted("conversation.enc", "late")).rejects.toBeInstanceOf(
      DataDirFrozenError,
    );

    // Her database stays open until the shutdown that was begun finishes; once the stuck part
    // lets go it does, and her database is closed with nothing more written.
    expect(daemon.getStore()).not.toBeNull();
    letGo();
    await vi.waitFor(() => expect(daemon.getStore()).toBeNull(), { timeout: 10_000 });
    expect(await onDisk(m.dirB, m.keyringB)).toEqual(before);
  }, 120_000);

  it("is refused, and the app restarts, when shutting her down breaks off partway: her database may still be open", async () => {
    const m = await backupOfAnotherProfile();
    const { daemon, model } = await boot(m.dirB, m.keyringB);
    await oneTurn(daemon, model, HERE_SAID, HERE_REPLY);
    await untilSaved(m.dirB, m.keyringB, HERE_REPLY);
    const before = await onDisk(m.dirB, m.keyringB);
    // One step of the shutdown throws: the steps after it (her Brain, her database) are
    // not taken.
    Object.assign(daemon as unknown as { platformAdapter: unknown }, {
      platformAdapter: {
        dispose: () => {
          throw new Error("Simulated failure letting go of the desktop.");
        },
      },
    });

    const settings = settingsOf(m, daemon);
    const result = await settings.restore();
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toMatch(/could not be shut down completely/);
    await tick(400);
    expect(settings.relaunches()).toBe(1);

    expect(await readdir(m.dirB)).not.toContain("pre-restore-backups");
    expect(isDataDirFrozen(m.dirB)).toBe(true);
    // Her database was indeed left open. Shut down for good now, she still wrote nothing.
    expect(daemon.getStore()).not.toBeNull();
    Object.assign(daemon as unknown as { platformAdapter: unknown }, { platformAdapter: null });
    await daemon.stop();
    expect(await onDisk(m.dirB, m.keyringB)).toEqual(before);
  }, 120_000);

  it("is refused, with nothing replaced, while another of her programs has her database open", async () => {
    const m = await backupOfAnotherProfile();
    const { daemon, model } = await boot(m.dirB, m.keyringB);
    await oneTurn(daemon, model, HERE_SAID, HERE_REPLY);
    await untilSaved(m.dirB, m.keyringB, HERE_REPLY);
    const before = await onDisk(m.dirB, m.keyringB);
    // Her background service, or an astra command, has her.db open. Stopping her in this app
    // does not close it there. (On Windows it then cannot be replaced or removed; elsewhere
    // it can, and that program would go on with the profile that was here.)
    const holder = await heldOpenElsewhere(m.dirB);

    const settings = settingsOf(m, daemon);
    const result = await settings.restore();
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toMatch(/open in another of her programs/);
    expect(result.ok ? "" : result.error).toMatch(/Nothing was changed/);
    // Nothing was tried on the open database or its side files.
    expect(windowsHold.tried).toEqual([]);
    const told = JSON.stringify(vi.mocked(dialog.showMessageBox).mock.calls);
    expect(told).toContain("Your profile was not restored");
    expect(told).toContain("Your profile is as it was before.");
    await tick(400);
    expect(settings.relaunches()).toBe(1);

    await holder.close();
    expect(await readdir(m.dirB)).not.toContain("pre-restore-backups");
    expect(await onDisk(m.dirB, m.keyringB)).toEqual(before);
  }, 120_000);

  it("refuses to recover a key or to move her files to quarantine while her data is unlocked and she is running", async () => {
    const m = await backupOfAnotherProfile();
    const { daemon, model } = await boot(m.dirB, m.keyringB);
    await oneTurn(daemon, model, HERE_SAID, HERE_REPLY);
    await untilSaved(m.dirB, m.keyringB, HERE_REPLY);
    const filesBefore = (await readdir(m.dirB)).sort();

    const settings = settingsOf(m, daemon);
    const recovered = (await settings.invoke("settings:recover-encryption", {
      recoveryPassphrase: "any passphrase at all",
    })) as { ok: boolean; error?: string };
    expect(recovered).toEqual({ ok: false, error: expect.stringMatching(/already unlocked/) });
    const moved = (await settings.invoke("settings:quarantine-locked-data", {
      confirmText: "RESET",
    })) as { ok: boolean; error?: string };
    expect(moved).toEqual({ ok: false, error: expect.stringMatching(/unlocked/) });

    await tick(400);
    expect(settings.relaunches()).toBe(0);
    expect((await readdir(m.dirB)).sort()).toEqual(filesBefore);
    // She is untouched and goes on.
    await oneTurn(daemon, model, "And one more question.", "One more answer.");
    expect(daemon.getArchive()?.count).toBe(2);
  }, 120_000);
});

describe("Forgetting past exchanges while she is in the middle of a reply", () => {
  async function running(): Promise<{ daemon: AstraDaemon; model: StandInModel }> {
    const root = await mkdtemp(join(tmpdir(), "astra-forget-inflight-"));
    dirs.push(root);
    const dir = join(root, "data");
    await mkdir(dir, { recursive: true });
    const started = await boot(dir, memoryKeyring());
    await started.daemon.getConfigStore().update({ keepTraces: true });
    await oneTurn(started.daemon, started.model, HERE_SAID, HERE_REPLY);
    expect(started.daemon.getArchive()?.count).toBe(1);
    return started;
  }

  it("stops the reply first, so it is not put on record the moment after everything was erased", async () => {
    const { daemon, model } = await running();
    const brain = daemon.getBrain();
    if (!brain) throw new Error("The daemon did not start.");
    let finishLate: (reply: string) => void = () => undefined;
    model.reply = () =>
      new Promise<string>((resolve) => {
        finishLate = resolve;
      });
    const writing = model.untilWriting();
    expect(brain.send(LATE_SAID)).toBe(true);
    await writing;

    await daemon.forgetPastExchanges();
    finishLate(LATE_REPLY);
    await brain.whenIdle();
    await tick(200);

    expect(daemon.getArchive()?.count).toBe(0);
    expect(await daemon.getTraceFile().readAll()).toEqual([]);
    expect(daemon.traces.list()).toEqual([]);
    // She goes on, and what is said from now on is kept as before.
    await oneTurn(daemon, model, "And one more question.", "One more answer.");
    await tick(200);
    expect(daemon.getArchive()?.count).toBe(1);
  }, 120_000);

  it("waits for an exchange that was still being kept, so it is erased with the rest", async () => {
    const { daemon, model } = await running();
    const embedder = daemon.getRecall()?.embedder as
      { embed: (texts: readonly string[], kind?: string) => Promise<Float32Array[]> } | undefined;
    if (!embedder) throw new Error("The daemon has no embedder.");
    // Keeping an exchange first turns it into numbers; here that takes a while.
    let finishEmbedding: () => void = () => undefined;
    const real = embedder.embed.bind(embedder);
    embedder.embed = async (texts, kind) => {
      await new Promise<void>((resolve) => {
        finishEmbedding = resolve;
      });
      return real(texts, kind);
    };
    await oneTurn(daemon, model, LATE_SAID, LATE_REPLY);
    expect(daemon.getArchive()?.count).toBe(1);

    const forgetting = daemon.forgetPastExchanges();
    await tick(50);
    finishEmbedding();
    embedder.embed = real;
    await forgetting;
    await tick(200);
    expect(daemon.getArchive()?.count).toBe(0);
  }, 120_000);
});
