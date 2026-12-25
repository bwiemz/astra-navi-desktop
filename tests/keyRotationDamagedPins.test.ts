import { existsSync, readdirSync, rmSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import {
  EncryptedStore,
  KEY_SLOTS_FILE,
  type KeyringSecretBackend,
} from "../src/core/encryptedStore.ts";
import {
  McpLockfileStore,
  McpLockfileUnreadableError,
  mcpLockfilePath,
} from "../src/core/mcpLockfile.ts";
import { historyFile, journalFile } from "../src/core/paths.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { HerStore } from "../src/core/store.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";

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
const PASSPHRASE = "rotation-with-damaged-pins-pass";
const PINS = "mcp-tools.lock.enc";
const RESET = "astra mcp reset-pins --yes";
const FACT = "The spare key is under the blue pot.";
const CONVERSATION = [
  { type: "user", text: "Where did I leave the spare key?" },
  { type: "model", response: ["Under the blue pot."] },
];
const JOURNAL = {
  version: 1,
  turns: [{ at: "2026-12-04T10:00:00.000Z", said: "A window seat.", reply: "Noted.", did: [] }],
};

const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (closers.length > 0)
    await closers
      .pop()?.()
      .catch(() => undefined);
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-rotate-pins-"));
  dirs.push(dir);
  return dir;
}

interface Keyring extends KeyringSecretBackend {
  /** Runs once, inside the next `setSecret`, before the secret is stored. */
  beforeNextSet: (() => void) | null;
  sets: number;
}

function memoryKeyring(): Keyring {
  const map = new Map<string, Buffer>();
  const keyring: Keyring = {
    beforeNextSet: null,
    sets: 0,
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      keyring.sets += 1;
      const hook = keyring.beforeNextSet;
      keyring.beforeNextSet = null;
      hook?.();
      map.set(id, Buffer.from(secret));
    },
  };
  return keyring;
}

type DaemonKey = { keyring: KeyringSecretBackend } | { passphrase: string };

async function boot(dir: string, key: DaemonKey): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    workspaceDirOverride: join(dir, "..", "workspace"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...("keyring" in key
      ? { keyring: key.keyring, secretBackend: PROBE }
      : { encryptionPassphrase: key.passphrase }),
  });
  closers.push(() => daemon.stop());
  await daemon.start();
  return daemon;
}

/**
 * A profile her daemon made: a note (memory.enc and her.db), the conversation, the journal
 * and the pinned tools of one MCP server, each written by the class that owns it.
 */
async function makeProfile(dir: string, key: DaemonKey): Promise<void> {
  const daemon = await boot(dir, key);
  const enc = daemon.getEncryptedStore();
  if (!enc) throw new Error("The daemon has no encrypted store.");
  await daemon.getMemoryStore()?.save({ kind: "fact", text: FACT });
  await daemon.getArchive()?.add({
    at: "2026-12-04T10:00:00.000Z",
    said: "Where did I leave the spare key?",
    reply: "Under the blue pot.",
    outside: false,
  });
  await new SealedDocument(historyFile(dir), enc).write(JSON.stringify(CONVERSATION));
  await new SealedDocument(journalFile(dir), enc).write(JSON.stringify(JOURNAL));
  const pins = new McpLockfileStore({ filePath: mcpLockfilePath(dir), encryptedStore: enc });
  await pins.load();
  await pins.approveServerTools("notes-server", [
    { name: "search_notes", description: "Searches notes.", inputSchema: { type: "object" } },
  ]);
  await daemon.stop();
  expect(existsSync(join(dir, PINS))).toBe(true);
}

/** Changes one character of a sealed file's ciphertext, so it no longer opens with any key. */
async function damage(dir: string, name: string): Promise<Buffer> {
  const path = join(dir, name);
  const envelope = JSON.parse(await readFile(path, "utf8")) as { ciphertext: string };
  envelope.ciphertext = (envelope.ciphertext[0] === "A" ? "B" : "A") + envelope.ciphertext.slice(1);
  await writeFile(path, JSON.stringify(envelope));
  return readFile(path);
}

async function sealedFiles(dir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for (const name of (await readdir(dir)).sort()) {
    if (name.endsWith(".enc") || name === KEY_SLOTS_FILE) {
      files.set(name, await readFile(join(dir, name)));
    }
  }
  return files;
}

/** What `enc` reads of the profile `makeProfile` wrote; throws if any of it does not open. */
async function readProfile(dir: string, enc: EncryptedStore): Promise<void> {
  expect((await enc.readEncrypted("memory.enc")).toString("utf8")).toContain(FACT);
  expect(JSON.parse((await enc.readEncrypted("conversation.enc")).toString("utf8"))).toEqual(
    CONVERSATION,
  );
  expect(JSON.parse((await enc.readEncrypted("journal.enc")).toString("utf8"))).toEqual(JOURNAL);
  const db = new HerStore(join(dir, "her.db"), { encryptedStore: enc });
  try {
    const turn = db.all<{ id: number; said: string }>("SELECT id, said FROM turns")[0];
    if (!turn) throw new Error("her.db has no turn.");
    expect(enc.openTurnField(turn.said, turn.id, "said")).toBe("Where did I leave the spare key?");
  } finally {
    db.close();
  }
}

/** The damaged pins were set aside where the user can see them, and the note says what to do. */
async function expectPinsSetAside(dir: string, damaged: Buffer): Promise<void> {
  const aside = (await readdir(dir)).filter((name) => name.startsWith(`${PINS}.unopened-`));
  expect(aside).toHaveLength(1);
  expect(await readFile(join(dir, aside[0] ?? ""))).toEqual(damaged);
  const note = JSON.parse(await readFile(join(dir, PINS), "utf8")) as Record<string, unknown>;
  // Names only: the sentence the user is told is made when it is shown, never kept readable.
  expect(note).toEqual({ setAside: true, name: PINS, keptAs: aside[0] });
}

describe("A key change with MCP tool pins that no longer open", () => {
  it("a daemon started with the passphrase re-seals a store from before key slots, sets the pins aside and still refuses MCP servers until they are reset", async () => {
    const dir = join(await tempDir(), "data");
    await makeProfile(dir, { passphrase: PASSPHRASE });
    // The layout a version from before key slots left: each file sealed from the passphrase.
    await new EncryptedStore({ dataDir: dir, passphrase: PASSPHRASE }).rotateKey(PASSPHRASE);
    await rm(join(dir, KEY_SLOTS_FILE));
    const damaged = await damage(dir, PINS);

    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(" "));
    });
    let daemon: AstraDaemon;
    try {
      // Her start is the passphrase change's real path: it re-seals every file once.
      daemon = await boot(dir, { passphrase: PASSPHRASE });
    } finally {
      warn.mockRestore();
    }
    expect(existsSync(join(dir, KEY_SLOTS_FILE))).toBe(true);
    expect(
      daemon
        .getMemoryStore()
        ?.all()
        .map((m) => m.text),
    ).toEqual([FACT]);
    await expectPinsSetAside(dir, damaged);
    expect(warned.join("\n")).toContain(RESET);

    // Set aside is not started over: every MCP server stays refused until the user resets.
    const hub = daemon.getMcpHub();
    if (!hub) throw new Error("The daemon has no MCP hub.");
    await expect(hub.lockfile.load()).rejects.toBeInstanceOf(McpLockfileUnreadableError);
    expect((await daemon.resetMcpPins()).reset).toBe(true);
    await expect(hub.lockfile.load()).resolves.toMatchObject({ servers: {} });
    await daemon.stop();

    // The next start has nothing left to re-seal, and what was set aside does not stop it.
    const again = await boot(dir, { passphrase: PASSPHRASE });
    expect(
      again
        .getMemoryStore()
        ?.all()
        .map((m) => m.text),
    ).toEqual([FACT]);
    await readProfile(dir, again.getEncryptedStore() as EncryptedStore);
    await again.stop();
  }, 120_000);

  it("Settings unlocks with the store passphrase and moves to the keyring, sets the pins aside and says how to reset them", async () => {
    const root = await tempDir();
    const dir = join(root, "data");
    await makeProfile(dir, { passphrase: PASSPHRASE });
    const damaged = await damage(dir, PINS);
    const keyring = memoryKeyring();

    invokeHandlers.clear();
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const config = new ConfigStore(join(root, "settings.json"));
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
      encryptedStore: () => null,
      // The desktop app has no key for this folder: it is locked until the user unlocks it.
      encryptionLockState: () => ({
        locked: true,
        reason: "key_missing_for_existing_ciphertext",
        message: "Encrypted storage is locked.",
        existingCiphertextFiles: ["memory.enc"],
        dataDir: dir,
      }),
      recoveryTargetKeyring: () => ({ keyring, secretBackend: PROBE }),
      relaunchAfterRestore: () => undefined,
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });
    controller.openSettings();
    controller.registerSettingsIpc();
    const recover = invokeHandlers.get("settings:recover-encryption");
    if (!recover) throw new Error("no IPC handler for settings:recover-encryption");

    const result = (await recover(
      { sender: settingsWebContents },
      { recoveryPassphrase: PASSPHRASE },
    )) as {
      ok: boolean;
      error?: string;
      method?: string;
      reboundToKeyring?: boolean;
      setAside?: { name: string; why: string }[];
    };
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ ok: true, method: "passphrase", reboundToKeyring: true });
    expect(result.setAside).toEqual([{ name: PINS, why: expect.stringContaining(RESET) }]);
    await expectPinsSetAside(dir, damaged);

    // The old passphrase no longer opens anything; the keyring's new key opens all of it.
    expect(() =>
      new EncryptedStore({ dataDir: dir, passphrase: PASSPHRASE }).verifyKeyAccess(),
    ).toThrow();
    const daemon = await boot(dir, { keyring });
    expect(
      daemon
        .getMemoryStore()
        ?.all()
        .map((m) => m.text),
    ).toEqual([FACT]);
    await readProfile(dir, daemon.getEncryptedStore() as EncryptedStore);
    await expect(daemon.getMcpHub()?.lockfile.load()).rejects.toBeInstanceOf(
      McpLockfileUnreadableError,
    );
  }, 120_000);

  it("a note an older version left with its sentence and time is rewritten to names only at the next start, and the pins stay refused", async () => {
    const dir = join(await tempDir(), "data");
    await makeProfile(dir, { passphrase: PASSPHRASE });
    const keptAs = `${PINS}.unopened-0123456789abcdef`;
    await writeFile(join(dir, keptAs), "pins that do not open", { mode: 0o600 });
    await writeFile(
      join(dir, PINS),
      JSON.stringify({
        setAside: true,
        name: PINS,
        keptAs,
        at: "2026-01-02T03:04:05.000Z",
        why: `"${PINS}" no longer opens, so it was set aside. Run: ${RESET}`,
      }),
      { mode: 0o600 },
    );

    const daemon = await boot(dir, { passphrase: PASSPHRASE });
    const note = JSON.parse(await readFile(join(dir, PINS), "utf8")) as Record<string, unknown>;
    expect(note).toEqual({ setAside: true, name: PINS, keptAs });
    expect(await readFile(join(dir, keptAs), "utf8")).toBe("pins that do not open");
    // Still set aside: every MCP server stays refused until the user resets.
    const hub = daemon.getMcpHub();
    if (!hub) throw new Error("The daemon has no MCP hub.");
    await expect(hub.lockfile.load()).rejects.toBeInstanceOf(McpLockfileUnreadableError);
  }, 60_000);

  it("a file kept aside earlier as .unopened does not stop a later key change", async () => {
    const dir = join(await tempDir(), "data");
    const keyring = memoryKeyring();
    await makeProfile(dir, { keyring });
    await damage(dir, PINS);
    // `astra mcp reset-pins --yes` keeps the damaged pins beside the new ones.
    const daemon = await boot(dir, { keyring });
    expect((await daemon.resetMcpPins()).reset).toBe(true);
    await daemon.stop();
    const aside = (await readdir(dir)).filter((name) => name.startsWith(`${PINS}.unopened-`));
    expect(aside).toHaveLength(1);
    const asideBytes = await readFile(join(dir, aside[0] ?? ""));

    const enc = new EncryptedStore({ dataDir: dir, keyring, secretBackend: PROBE });
    const rotated = await enc.rotateKey(Buffer.alloc(32, 0x5a));
    expect(rotated.setAside).toEqual([]);
    // It is left exactly as it was: not re-sealed, not taken for one of hers.
    expect(await readFile(join(dir, aside[0] ?? ""))).toEqual(asideBytes);
    await readProfile(dir, new EncryptedStore({ dataDir: dir, keyring, secretBackend: PROBE }));
  }, 120_000);
});

describe("A key change is all or nothing", () => {
  it("any other file that does not open stops it before anything is changed", async () => {
    const dir = join(await tempDir(), "data");
    const keyring = memoryKeyring();
    await makeProfile(dir, { keyring });
    const damagedPins = await damage(dir, PINS);
    await damage(dir, "conversation.enc");
    const before = await sealedFiles(dir);
    const setsBefore = keyring.sets;

    const enc = new EncryptedStore({ dataDir: dir, keyring, secretBackend: PROBE });
    await expect(enc.rotateKey(Buffer.alloc(32, 0x5a))).rejects.toThrow();

    // Nothing moved: every sealed file and the key slots are byte for byte what they were,
    // the keyring was not written, and the damaged pins are still in their place.
    expect(await sealedFiles(dir)).toEqual(before);
    expect(keyring.sets).toBe(setsBefore);
    expect(await readFile(join(dir, PINS))).toEqual(damagedPins);
    expect(
      (await readdir(dir)).filter((n) => n.includes(".unopened-") || n.endsWith(".tmp")),
    ).toEqual([]);
  }, 120_000);

  it("a failure halfway through replacing the files leaves every one of them readable with the old key", async () => {
    const dir = join(await tempDir(), "data");
    const keyring = memoryKeyring();
    await makeProfile(dir, { keyring });
    const damagedPins = await damage(dir, PINS);
    const before = await sealedFiles(dir);

    // The keyring is written after every new file is staged and her.db is re-sealed, just
    // before the staged files replace the old ones. One staged file vanishes at that moment,
    // so replacing them fails partway through.
    const enc = new EncryptedStore({ dataDir: dir, keyring, secretBackend: PROBE });
    let staged: string[] = [];
    keyring.beforeNextSet = () => {
      staged = readdirSync(dir).filter((name) => name.endsWith(".tmp"));
      const last = staged[staged.length - 1];
      if (last) rmSync(join(dir, last));
    };
    await expect(enc.rotateKey(Buffer.alloc(32, 0x5a))).rejects.toThrow(/ENOENT/);
    expect(staged.length).toBeGreaterThan(2);

    // Rolled back: the same files, the same key slots, nothing staged or set aside left over,
    // and the damaged pins back in their place.
    const after = await sealedFiles(dir);
    expect([...after.keys()]).toEqual([...before.keys()]);
    expect(after.get(KEY_SLOTS_FILE)).toEqual(before.get(KEY_SLOTS_FILE));
    expect(await readFile(join(dir, PINS))).toEqual(damagedPins);
    expect(
      (await readdir(dir)).filter((n) => n.includes(".unopened-") || n.endsWith(".tmp")),
    ).toEqual([]);
    // The store that tried, and a fresh one on the keyring's (old) key, read all of it.
    await readProfile(dir, enc);
    await readProfile(dir, new EncryptedStore({ dataDir: dir, keyring, secretBackend: PROBE }));
    expect(() =>
      new EncryptedStore({ dataDir: dir, key: Buffer.alloc(32, 0x5a) }).readEncryptedSync(
        "memory.enc",
      ),
    ).toThrow();

    // Tried again with nothing in the way, it goes through.
    const rotated = await enc.rotateKey(Buffer.alloc(32, 0x5a));
    expect(rotated.setAside.map((entry) => entry.name)).toEqual([PINS]);
    await readProfile(dir, new EncryptedStore({ dataDir: dir, keyring, secretBackend: PROBE }));
  }, 120_000);
});
