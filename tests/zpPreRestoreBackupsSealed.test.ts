import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EncryptedStore,
  KeyUnavailableError,
  type KeyringSecretBackend,
} from "../src/core/encryptedStore.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import { recoverEncryptedStoreAccess } from "../src/core/keyRecovery.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  isPatternStateFile,
  PROFILE_STATE_FILES,
  readPreRestoreBackupFile,
} from "../src/core/profileBackup.ts";
import { databaseFromBytes } from "../src/core/profileBackup/preRestoreCopies.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { expectModeSync } from "./helpers/posixModes.ts";

/**
 * "Nothing readable under the data folder", for the copies a profile restore keeps of what
 * it replaces (`pre-restore-backups/`): a real `AstraDaemon` builds up state, a backup of it
 * is restored over the same folder the way the settings window does it, and afterwards every
 * file under `pre-restore-backups/` has to be a sealed envelope whose bytes and names say
 * nothing of the user's data or of when the restore was, while each copy still opens to the
 * exact bytes that were replaced. The same has to hold across a key rotation, a key recovery,
 * a restore into a locked folder, a start from an older version's readable copies, and a
 * start that cannot unlock.
 */

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
const PASSPHRASE = "zp-pre-restore-backup-pass";

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function memoryKeyring(): KeyringSecretBackend & { map: Map<string, Buffer> } {
  const map = new Map<string, Buffer>();
  return {
    map,
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

interface Rig {
  root: string;
  dataDir: string;
  workspace: string;
  keyring: ReturnType<typeof memoryKeyring>;
}

async function makeRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-zp-prerestore-"));
  dirs.push(root);
  const workspace = join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  return { root, dataDir: join(root, "data"), workspace, keyring: memoryKeyring() };
}

function newDaemon(rig: Rig): AstraDaemon {
  const daemon = new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    keyring: rig.keyring,
    secretBackend: PROBE,
  });
  closers.push(() => daemon.stop());
  return daemon;
}

async function boot(rig: Rig): Promise<AstraDaemon> {
  const daemon = newDaemon(rig);
  await daemon.start();
  return daemon;
}

function storeOf(rig: Rig): EncryptedStore {
  return new EncryptedStore({ dataDir: rig.dataDir, keyring: rig.keyring, secretBackend: PROBE });
}

/** Swaps her model for a script, so a turn runs without loading anything. */
function scriptModel(daemon: AstraDaemon): void {
  const engine = daemon.getEngine();
  if (!engine) throw new Error("The daemon did not start its engine.");
  let history: ChatHistoryItem[] = [];
  const session = {
    prompt: (text: string, options: { onTextChunk?(chunk: string): void }): Promise<string> => {
      history.push({ type: "user", text });
      const reply = `Noted. ${CANARY_REPLY}`;
      options.onTextChunk?.(reply);
      history.push({ type: "model", response: [reply] });
      return Promise.resolve(reply);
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
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out.sort();
}

/** Every path under `dir`, folders included, relative to it. */
function listNames(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    out.push(entry.name);
    if (entry.isDirectory()) {
      out.push(...listNames(join(dir, entry.name)).map((name) => `${entry.name}/${name}`));
    }
  }
  return out.sort();
}

/** Why `file` is not one of `EncryptedStore`'s sealed envelopes, or null when it is one. */
function notAnEnvelope(file: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return "not JSON";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return "not an object";
  const env = parsed as Record<string, unknown>;
  if (env["version"] !== 1) return "version is not 1";
  if (env["alg"] !== "aes-256-gcm") return "alg is not aes-256-gcm";
  if (env["kdf"] !== "hkdf" && env["kdf"] !== "scrypt") return "unknown kdf";
  const b64 = (name: string): Buffer | null =>
    typeof env[name] === "string" ? Buffer.from(env[name], "base64") : null;
  if (b64("salt")?.length !== 32) return "salt is not 32 bytes";
  if (b64("iv")?.length !== 12) return "iv is not 12 bytes";
  if (b64("tag")?.length !== 16) return "tag is not 16 bytes";
  if (typeof env["ciphertext"] !== "string") return "no ciphertext";
  const known = new Set(["version", "alg", "kdf", "salt", "iv", "tag", "ciphertext", "context"]);
  const extra = Object.keys(env).filter((key) => !known.has(key));
  return extra.length > 0 ? `unexpected fields: ${extra.join(", ")}` : null;
}

function unsealedFilesUnder(dir: string): string[] {
  return listFiles(dir)
    .map((file) => ({ file, why: notAnEnvelope(file) }))
    .filter((entry) => entry.why !== null)
    .map((entry) => `${entry.file.slice(dir.length + 1)}: ${entry.why}`);
}

/** Every canary found in a file's bytes or in a file or folder name under `dir`. */
function findCanaries(dir: string): string[] {
  const needles = CANARIES.flatMap((text) => [
    { label: text, bytes: Buffer.from(text, "utf8") },
    { label: `${text} (utf16le)`, bytes: Buffer.from(text, "utf16le") },
    { label: `${text} (base64)`, bytes: Buffer.from(Buffer.from(text).toString("base64")) },
  ]);
  const hits: string[] = [];
  for (const file of listFiles(dir)) {
    if (!statSync(file).isFile()) continue;
    const buf = readFileSync(file);
    for (const needle of needles) {
      if (buf.includes(needle.bytes)) hits.push(`${file.slice(dir.length + 1)}: ${needle.label}`);
    }
  }
  for (const name of listNames(dir)) {
    for (const needle of needles) {
      if (Buffer.from(name, "utf8").includes(needle.bytes))
        hits.push(`name ${name}: ${needle.label}`);
    }
  }
  return hits;
}

/** A date or a clock time in a file or folder name: when the restore was. */
const TIME_IN_NAME = /\d{4}-\d{2}-\d{2}|\d{2}[-:]\d{2}[-:]\d{2}|\b1[6-9]\d{8}\b|\b1[6-9]\d{11}\b/;

const CANARY_NAME = "CanaryPreNameYak";
const CANARY_MEMORY = "CanaryPreMemoryHeron";
const CANARY_SAID = "CanaryPreSaidWren";
const CANARY_REPLY = "CanaryPreReplyLynx";
const CANARY_WAL = "CanaryPreWalStoat";
const CANARY_LEGACY = "CanaryPreLegacyMemoryNewt";
const CANARY_PARTIAL = "CanaryPrePartialCopyVole";
const CANARIES = [
  CANARY_NAME,
  CANARY_MEMORY,
  CANARY_SAID,
  CANARY_REPLY,
  CANARY_WAL,
  CANARY_LEGACY,
  CANARY_PARTIAL,
];

/** A real daemon builds up state that says things about the user, then stops. */
async function seed(rig: Rig): Promise<{ recoveryKey: string }> {
  const daemon = await boot(rig);
  const recoveryKey = daemon.getEncryptedStore()?.takePendingRecoveryKey();
  if (!recoveryKey) throw new Error("The first start made no recovery key.");
  const config = daemon.getConfigStore();
  await config.update({ voice: { ...config.value.voice, otherNames: [CANARY_NAME] } });
  await daemon.getMemoryStore()?.save({ kind: "fact", text: `${CANARY_MEMORY} likes tea.` });
  const brain = daemon.getBrain();
  if (!brain) throw new Error("The daemon did not start her Brain.");
  scriptModel(daemon);
  expect(brain.send(`Remember this: ${CANARY_SAID}.`)).toBe(true);
  await brain.whenIdle();
  await daemon.stop();
  return { recoveryKey };
}

const SIDE_FILES = ["her.db-wal", "her.db-shm"];

/** The bytes of every file a restore replaces, as they are in the data folder now. */
function stateFilesNow(dataDir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const names = new Set<string>([...PROFILE_STATE_FILES, ...SIDE_FILES]);
  if (existsSync(dataDir)) {
    for (const entry of readdirSync(dataDir)) {
      if (isPatternStateFile(entry)) names.add(entry);
    }
  }
  for (const name of names) {
    const path = join(dataDir, name);
    if (existsSync(path)) out.set(name, readFileSync(path));
  }
  return out;
}

async function exportArchive(rig: Rig): Promise<string> {
  const archive = join(rig.root, "profile.anprof");
  const summary = await exportProfileBackup(rig.dataDir, archive, {
    passphrase: PASSPHRASE,
    encryptedStore: storeOf(rig),
  });
  // The copies and the key they are sealed with stay on this machine.
  expect(
    summary.files.map((f) => f.name).filter((name) => /snapshot|pre-restore|copy/i.test(name)),
  ).toEqual([]);
  return archive;
}

interface Restored {
  backupDir: string;
  replaced: Map<string, Buffer>;
}

/** Restores a backup of the folder over itself, as the settings window does when unlocked. */
async function restoreOverItself(rig: Rig): Promise<Restored> {
  const archive = await exportArchive(rig);
  // Left behind by a crash and by an older version: both are replaced, so both are copied.
  await writeFile(join(rig.dataDir, "her.db-wal"), `${CANARY_WAL} wal`, { mode: 0o600 });
  await writeFile(join(rig.dataDir, "her.db-shm"), `${CANARY_WAL} shm`, { mode: 0o600 });
  await writeFile(
    join(rig.dataDir, "memory.json"),
    JSON.stringify({ version: 1, memories: [{ id: "old", kind: "fact", text: CANARY_LEGACY }] }),
    { mode: 0o600 },
  );
  const replaced = stateFilesNow(rig.dataDir);
  const result = await importProfileBackup(archive, rig.dataDir, {
    passphrase: PASSPHRASE,
    targetEncryptedStore: storeOf(rig),
  });
  if (!result.backupSnapshotDir) throw new Error("The restore kept no copy of what it replaced.");
  return { backupDir: result.backupSnapshotDir, replaced };
}

async function expectCopiesOpen(
  enc: EncryptedStore,
  backupDir: string,
  replaced: ReadonlyMap<string, Buffer>,
): Promise<void> {
  expect(replaced.size).toBeGreaterThan(0);
  for (const [name, bytes] of replaced) {
    const opened = await readPreRestoreBackupFile(enc, backupDir, name);
    expect(opened.equals(bytes), `the copy of ${name}`).toBe(true);
  }
}

function expectNothingReadable(rig: Rig): void {
  const root = join(rig.dataDir, "pre-restore-backups");
  expect(listFiles(root).length).toBeGreaterThan(0);
  expect(unsealedFilesUnder(root)).toEqual([]);
  expect(findCanaries(root)).toEqual([]);
  expect(listNames(root).filter((name) => TIME_IN_NAME.test(name))).toEqual([]);
}

describe("the copies a profile restore keeps are sealed under the data folder", () => {
  it("seals every copy of what a restore replaces, and each opens to the exact bytes", async () => {
    const rig = await makeRig();
    await seed(rig);
    const { backupDir, replaced } = await restoreOverItself(rig);

    // The state had the user's words in it, readable or not, and every kind of file.
    for (const name of ["config.enc", "her.db", "her.db-wal", "her.db-shm", "memory.json"]) {
      expect(replaced.has(name), name).toBe(true);
    }
    expect(dirname(backupDir)).toBe(join(rig.dataDir, "pre-restore-backups"));
    expect(basename(backupDir)).toMatch(/^r-[0-9a-f]{32}$/);
    expectNothingReadable(rig);
    // One sealed copy for each file that was replaced, and nothing else: no listing, no
    // SQLite side file, no half-written leftover.
    expect(readdirSync(backupDir).sort()).toEqual(
      [...replaced.keys()].map((name) => `${name}.copy.enc`).sort(),
    );
    for (const file of listFiles(backupDir)) expectModeSync(file, 0o600);
    await expectCopiesOpen(storeOf(rig), backupDir, replaced);

    // She starts on the restored state, and a start leaves the copies as they are.
    const before = listFiles(backupDir).map((file) => [file, readFileSync(file, "utf8")]);
    const again = await boot(rig);
    await again.stop();
    expect(listFiles(backupDir).map((file) => [file, readFileSync(file, "utf8")])).toEqual(before);
  }, 120_000);

  it("takes a note he has her forget out of them, and leaves every other copy as it is", async () => {
    const rig = await makeRig();
    await seed(rig);
    const { backupDir, replaced } = await restoreOverItself(rig);
    const daemon = await boot(rig);
    const memory = daemon.getMemoryStore();
    const [note] = memory?.all().filter((one) => one.text.includes(CANARY_MEMORY)) ?? [];
    if (!memory || !note) throw new Error("The restored profile does not have the note.");
    const enc = storeOf(rig);
    const WITH_NOTES = ["memory.enc", "memory-os.enc"];
    const inside = async (name: string): Promise<string> => {
      const notes = await readPreRestoreBackupFile(enc, backupDir, name);
      return enc.unseal(notes.toString("utf8"), name).toString("utf8");
    };
    const rowsOf = async (): Promise<unknown> => {
      const db = databaseFromBytes(await readPreRestoreBackupFile(enc, backupDir, "her.db"));
      const rows = db.prepare("SELECT count(*) AS n FROM memory_facts WHERE id = ?").get(note.id);
      db.close();
      return rows;
    };
    for (const name of WITH_NOTES) expect(await inside(name), name).toContain(CANARY_MEMORY);
    expect(await rowsOf()).toEqual({ n: 1 });

    await memory.forget(note.id);
    await daemon.stop();

    for (const name of WITH_NOTES) expect(await inside(name), name).not.toContain(CANARY_MEMORY);
    expect(await rowsOf()).toEqual({ n: 0 });
    expectNothingReadable(rig);
    const others = [...replaced].filter(
      ([name]) => ![...WITH_NOTES, "her.db", ...SIDE_FILES].includes(name),
    );
    await expectCopiesOpen(enc, backupDir, new Map(others));
    expect(readdirSync(backupDir).sort()).toEqual(
      [...others.map(([name]) => name), ...WITH_NOTES, "her.db"]
        .map((name) => `${name}.copy.enc`)
        .sort(),
    );
  }, 120_000);

  it("refuses a sealed copy that was changed, or moved to another name or folder", async () => {
    const rig = await makeRig();
    await seed(rig);
    const first = await restoreOverItself(rig);
    const second = await restoreOverItself(rig);
    const enc = storeOf(rig);
    expect(second.backupDir).not.toBe(first.backupDir);

    // Another restore's copy of the same file does not pass for this one's.
    await copyFile(
      join(first.backupDir, "config.enc.copy.enc"),
      join(second.backupDir, "config.enc.copy.enc"),
    );
    await expect(readPreRestoreBackupFile(enc, second.backupDir, "config.enc")).rejects.toThrow();
    // Nor does a copy of another file.
    await copyFile(
      join(first.backupDir, "her.db.copy.enc"),
      join(first.backupDir, "config.enc.copy.enc"),
    );
    await expect(readPreRestoreBackupFile(enc, first.backupDir, "config.enc")).rejects.toThrow();
    // Nor one whose bytes were changed.
    const target = join(first.backupDir, "memory.json.copy.enc");
    const envelope = JSON.parse(await readFile(target, "utf8")) as { ciphertext: string };
    const bytes = Buffer.from(envelope.ciphertext, "base64");
    bytes[0] = (bytes[0] ?? 0) ^ 0x01;
    await writeFile(target, JSON.stringify({ ...envelope, ciphertext: bytes.toString("base64") }));
    await expect(readPreRestoreBackupFile(enc, first.backupDir, "memory.json")).rejects.toThrow();
  }, 120_000);

  it("seals an older version's readable copies at the next start, once", async () => {
    const rig = await makeRig();
    await seed(rig);
    // What a restore by an older version left: a folder named after the time, holding the
    // files as they were, and a half-written copy from a restore that was cut short.
    const legacyDir = join(rig.dataDir, "pre-restore-backups", "2026-01-02T03-04-05-678Z");
    await mkdir(legacyDir, { recursive: true, mode: 0o700 });
    const replaced = new Map<string, Buffer>();
    for (const name of ["config.enc", "her.db", "memory.enc", "key-slots.json"]) {
      replaced.set(name, await readFile(join(rig.dataDir, name)));
    }
    // (Settings were a readable file then.)
    replaced.set(
      "config.json",
      Buffer.from(JSON.stringify({ voice: { otherNames: [CANARY_NAME] } })),
    );
    replaced.set("her.db-wal", Buffer.from(`${CANARY_WAL} wal`));
    replaced.set("memory.json", Buffer.from(JSON.stringify({ memories: [CANARY_LEGACY] })));
    for (const [name, bytes] of replaced) {
      await writeFile(join(legacyDir, name), bytes, { mode: 0o600 });
    }
    await writeFile(join(legacyDir, "config.json.0123456789abcdef.tmp"), CANARY_PARTIAL);
    expect(findCanaries(join(rig.dataDir, "pre-restore-backups"))).not.toEqual([]);

    const daemon = await boot(rig);
    await daemon.stop();

    expectNothingReadable(rig);
    const folders = readdirSync(join(rig.dataDir, "pre-restore-backups"));
    expect(folders).toHaveLength(1);
    expect(folders[0]).toMatch(/^r-[0-9a-f]{32}$/);
    const backupDir = join(rig.dataDir, "pre-restore-backups", folders[0] ?? "");
    expect(readdirSync(backupDir).sort()).toEqual(
      [...replaced.keys()].map((name) => `${name}.copy.enc`).sort(),
    );
    await expectCopiesOpen(storeOf(rig), backupDir, replaced);

    // The next start finds nothing left to do: not a byte of it changes.
    const sealed = listFiles(backupDir).map((file) => [file, readFileSync(file, "utf8")]);
    const again = await boot(rig);
    await again.stop();
    expect(listFiles(backupDir).map((file) => [file, readFileSync(file, "utf8")])).toEqual(sealed);
  }, 120_000);

  it("still opens the copies after the key is changed", async () => {
    const rig = await makeRig();
    await seed(rig);
    const { backupDir, replaced } = await restoreOverItself(rig);

    const before = [...rig.keyring.map.values()].map((key) => Buffer.from(key));
    const rotated = await storeOf(rig).rotateKey(randomBytes(32));
    expect(rotated.rotatedFiles).toBeGreaterThan(0);
    const after = [...rig.keyring.map.values()];
    expect(after.some((key) => !before.some((old) => old.equals(key)))).toBe(true);
    for (const old of before) {
      const stale = new EncryptedStore({ dataDir: rig.dataDir, key: old });
      await expect(readPreRestoreBackupFile(stale, backupDir, "config.enc")).rejects.toThrow();
    }

    await expectCopiesOpen(storeOf(rig), backupDir, replaced);
    const again = await boot(rig);
    await again.stop();
    expectNothingReadable(rig);
    await expectCopiesOpen(storeOf(rig), backupDir, replaced);
  }, 120_000);

  it("still opens the copies after her data is recovered with the recovery key", async () => {
    const rig = await makeRig();
    const { recoveryKey } = await seed(rig);
    const { backupDir, replaced } = await restoreOverItself(rig);

    // The keyring is lost (a new login keyring, a reinstalled system).
    rig.keyring.map.clear();
    await recoverEncryptedStoreAccess({
      dataDir: rig.dataDir,
      recoveryKey,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });

    const again = await boot(rig);
    await again.stop();
    expectNothingReadable(rig);
    await expectCopiesOpen(storeOf(rig), backupDir, replaced);
  }, 120_000);

  it("seals the copies of a restore into a locked folder with the new key", async () => {
    const rig = await makeRig();
    await seed(rig);
    const archive = await exportArchive(rig);
    // What is sealed with the lost key is set aside whole. A readable file of an older
    // version is not: the restore replaces it, so it keeps a copy.
    const notes = Buffer.from(JSON.stringify({ version: 1, memories: [{ text: CANARY_LEGACY }] }));
    await writeFile(join(rig.dataDir, "memory.json"), notes, { mode: 0o600 });

    // Her key is gone: the settings window restores through the recovery path.
    rig.keyring.map.clear();
    const result = await importProfileBackup(archive, rig.dataDir, {
      passphrase: PASSPHRASE,
      lockedRecoveryKeyring: { keyring: rig.keyring, secretBackend: PROBE },
    });
    if (!result.backupSnapshotDir) throw new Error("The restore kept no copy.");

    expectNothingReadable(rig);
    const again = await boot(rig);
    await again.stop();
    expectNothingReadable(rig);
    const opened = await readPreRestoreBackupFile(
      storeOf(rig),
      result.backupSnapshotDir,
      "memory.json",
    );
    expect(opened.equals(notes)).toBe(true);
  }, 120_000);

  it("stops a restore whose copies cannot be sealed, and puts everything back", async () => {
    const rig = await makeRig();
    await seed(rig);
    const archive = await exportArchive(rig);
    const namesBefore = listNames(rig.dataDir);
    const stateBefore = stateFilesNow(rig.dataDir);
    rig.keyring.map.clear();

    const seal = EncryptedStore.prototype.seal;
    vi.spyOn(EncryptedStore.prototype, "seal").mockImplementation(function (
      this: EncryptedStore,
      plaintext,
      context,
      salt,
    ) {
      if (context?.startsWith("pre-restore:")) throw new Error("sealing a copy failed");
      return seal.call(this, plaintext, context, salt);
    });
    await expect(
      importProfileBackup(archive, rig.dataDir, {
        passphrase: PASSPHRASE,
        lockedRecoveryKeyring: { keyring: rig.keyring, secretBackend: PROBE },
      }),
    ).rejects.toThrow("sealing a copy failed");
    vi.restoreAllMocks();

    // No readable copy was written in its place, the files are back where they were, and
    // the key made for the copies is not left beside sealed files it does not belong to.
    const root = join(rig.dataDir, "pre-restore-backups");
    expect(listFiles(root)).toEqual([]);
    expect(existsSync(join(rig.dataDir, "snapshot-key.enc"))).toBe(false);
    expect(existsSync(join(rig.dataDir, "quarantined-locked"))).toBe(false);
    expect(
      listNames(rig.dataDir).filter((name) => !name.startsWith("pre-restore-backups")),
    ).toEqual(namesBefore);
    for (const [name, bytes] of stateBefore) {
      expect(readFileSync(join(rig.dataDir, name)).equals(bytes), name).toBe(true);
    }
  }, 120_000);

  it("writes nothing when her data cannot be unlocked", async () => {
    const rig = await makeRig();
    await seed(rig);
    const archive = await exportArchive(rig);
    const legacyDir = join(rig.dataDir, "pre-restore-backups", "2026-01-02T03-04-05-678Z");
    await mkdir(legacyDir, { recursive: true, mode: 0o700 });
    await writeFile(join(legacyDir, "config.json"), `{"note":"${CANARY_NAME}"}`);
    const everything = (): [string, string][] =>
      listFiles(rig.dataDir).map((file) => [file, readFileSync(file).toString("hex")]);
    const before = everything();
    const namesBefore = listNames(rig.dataDir);

    // The keyring no longer holds her key.
    rig.keyring.map.clear();
    const locked = newDaemon(rig);
    await expect(locked.start()).rejects.toBeInstanceOf(KeyUnavailableError);
    expect(listNames(rig.dataDir)).toEqual(namesBefore);
    expect(everything()).toEqual(before);

    // A restore handed a store that cannot unlock stops before it copies or replaces a file.
    await expect(
      importProfileBackup(archive, rig.dataDir, {
        passphrase: PASSPHRASE,
        targetEncryptedStore: storeOf(rig),
      }),
    ).rejects.toBeInstanceOf(KeyUnavailableError);
    expect(listNames(rig.dataDir)).toEqual(namesBefore);
    expect(everything()).toEqual(before);
  }, 120_000);
});
