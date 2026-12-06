import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import {
  EncryptedStore,
  KeyUnavailableError,
  type KeyringSecretBackend,
} from "../src/core/encryptedStore.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import { recoverEncryptedStoreAccess } from "../src/core/keyRecovery.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { SnapshotUndoManager, type UndoResult } from "../src/core/snapshotUndo.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { asAnOlderVersionLeftIt } from "./helpers/keysAndCopiesRig.ts";

/**
 * "Nothing readable under the data folder", for the undo copies she keeps of the user's
 * files (`snapshots/`): a real `AstraDaemon` overwrites a file with her write_file tool and
 * snapshots a folder the way run_command does, and afterwards every file under `snapshots/`
 * has to be a sealed envelope whose bytes and names say nothing of the user's files, while
 * undo still puts back the exact bytes and permissions. The same has to hold across a key
 * rotation, a profile backup and restore, a key recovery, a start from an older version's
 * plain snapshots, and a start that cannot unlock.
 */

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };

/** Windows has no POSIX modes (a file reads 0o666, or 0o444 when read-only): none to put back. */
const POSIX_MODES = process.platform !== "win32";

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];

afterEach(async () => {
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
  const root = await mkdtemp(join(tmpdir(), "astra-zp-snap-"));
  dirs.push(root);
  // The folder she works in carries a canary too: a snapshot records where its files were.
  const workspace = join(root, "CanaryWorkspaceDirPuffin");
  await mkdir(workspace, { recursive: true });
  return { root, dataDir: join(root, "data"), workspace, keyring: memoryKeyring() };
}

async function boot(rig: Rig): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    keyring: rig.keyring,
    secretBackend: PROBE,
  });
  closers.push(() => daemon.stop());
  await daemon.start();
  return daemon;
}

function snapshots(daemon: AstraDaemon): SnapshotUndoManager {
  const manager = daemon.getSafetyHandle()?.snapshotUndo;
  if (!manager) throw new Error("The daemon did not start its snapshot manager.");
  return manager;
}

function rpc(daemon: AstraDaemon, name: string, params: Record<string, unknown>): Promise<unknown> {
  const handler = daemon.getRegisteredRpcHandler(name);
  if (!handler) throw new Error(`${name} is not registered`);
  return Promise.resolve(handler(params, { emitEvent: () => undefined }));
}

interface Prompted {
  text: string;
  functions: Record<string, { handler(input: unknown): Promise<unknown> }>;
}

/** Swaps her model for a script, so a turn runs her real tools without loading anything. */
function scriptModel(daemon: AstraDaemon): { onPrompt(prompt: Prompted): Promise<string> } {
  const engine = daemon.getEngine();
  if (!engine) throw new Error("The daemon did not start its engine.");
  let history: ChatHistoryItem[] = [];
  const script: { onPrompt(prompt: Prompted): Promise<string> } = {
    onPrompt: () => Promise.resolve("Fine."),
  };
  const session = {
    prompt: async (
      text: string,
      options: { functions: Prompted["functions"]; onTextChunk?(chunk: string): void },
    ): Promise<string> => {
      history.push({ type: "user", text });
      const reply = await script.onPrompt({ text, functions: options.functions });
      options.onTextChunk?.(reply);
      history.push({ type: "model", response: [reply] });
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
  return script;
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

interface Needle {
  label: string;
  bytes: Buffer;
}

function needlesFor(texts: readonly string[], binary: readonly Buffer[] = []): Needle[] {
  const out: Needle[] = [];
  for (const text of texts) {
    out.push({ label: text, bytes: Buffer.from(text, "utf8") });
    out.push({ label: `${text} (utf16le)`, bytes: Buffer.from(text, "utf16le") });
    out.push({
      label: `${text} (base64)`,
      bytes: Buffer.from(Buffer.from(text).toString("base64")),
    });
  }
  binary.forEach((bytes, i) => out.push({ label: `binary canary ${i}`, bytes }));
  return out;
}

/** Every canary found in a file's bytes or in a file or folder name under `dir`. */
function findCanaries(dir: string, needles: readonly Needle[]): string[] {
  const hits: string[] = [];
  for (const file of listFiles(dir)) {
    const rel = file.slice(dir.length + 1);
    if (!statSync(file).isFile()) continue;
    const buf = readFileSync(file);
    for (const needle of needles) {
      if (buf.includes(needle.bytes)) hits.push(`${rel}: ${needle.label}`);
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

/** A date or a clock time in a file or folder name: when she changed something. */
const TIME_IN_NAME = /\d{4}-\d{2}-\d{2}|\d{2}[-:]\d{2}[-:]\d{2}|\b1[6-9]\d{8}\b|\b1[6-9]\d{11}\b/;

const FILE_NAME = "CanarySnapNameIbis.md";
const OLD_TEXT = "CanarySnapContentShrew: the draft before she rewrote it.\n";
const NEW_TEXT = "Her rewrite.\n";
const DIR_NAME = "CanarySnapFolderGecko";
const NESTED_NAME = "CanarySnapNestedTern.bin";
const NESTED_TEXT_NAME = "CanarySnapNotesAuk.txt";
const NESTED_TEXT = "CanarySnapNestedTextMole lives in the folder.\n";
const TEXT_CANARIES = [
  "CanarySnapNameIbis",
  "CanarySnapContentShrew",
  DIR_NAME,
  "CanarySnapNestedTern",
  "CanarySnapNotesAuk",
  "CanarySnapNestedTextMole",
  "CanaryWorkspaceDirPuffin",
];

/** She overwrites a file with her write_file tool in a real turn; returns the snapshot's id. */
async function overwriteThroughHerTool(daemon: AstraDaemon, path: string): Promise<string> {
  const brain = daemon.getBrain();
  if (!brain) throw new Error("The daemon did not start her Brain.");
  const script = scriptModel(daemon);
  let result = "";
  script.onPrompt = async ({ functions }) => {
    result = String(await functions["write_file"]?.handler({ path, content: NEW_TEXT }));
    return "Rewritten.";
  };
  expect(brain.send("Rewrite the draft please.")).toBe(true);
  await brain.whenIdle();
  expect(result).toContain("Saved");
  expect(result).not.toContain("Undo is unavailable");
  const entry = daemon
    .getActionLog()
    ?.query({ tool: "write_file" })
    .find((action) => typeof action.snapshotId === "string");
  if (!entry?.snapshotId) throw new Error("The write was not recorded with a snapshot.");
  return entry.snapshotId;
}

describe("undo snapshots are sealed under the data folder", () => {
  it("seals the copy of a file she overwrites, and undo puts back the exact bytes", async () => {
    const rig = await makeRig();
    const daemon = await boot(rig);
    const file = join(rig.workspace, FILE_NAME);
    await writeFile(file, OLD_TEXT, { mode: 0o640 });
    await chmod(file, 0o640);

    const snapshotId = await overwriteThroughHerTool(daemon, file);
    expect(await readFile(file, "utf8")).toBe(NEW_TEXT);

    // A folder, as run_command snapshots one: a binary file, a nested text file, odd modes.
    const folder = join(rig.workspace, DIR_NAME);
    const binary = randomBytes(96 * 1024);
    // Larger than one sealed piece, so a copy kept in several pieces is put back whole.
    const large = randomBytes(9 * 1024 * 1024 + 123);
    await mkdir(join(folder, "inner"), { recursive: true });
    await writeFile(join(folder, "inner", NESTED_NAME), binary, { mode: 0o600 });
    await writeFile(join(folder, NESTED_TEXT_NAME), NESTED_TEXT, { mode: 0o644 });
    await writeFile(join(folder, "large.bin"), large, { mode: 0o640 });
    await writeFile(join(folder, "empty.txt"), "");
    const manager = snapshots(daemon);
    const folderSnap = await manager.capturePreChange({
      tool: "run_command",
      paths: [folder],
      reason: "run_command",
      workspace: rig.workspace,
    });
    expect(folderSnap.partial).toBeUndefined();
    await writeFile(join(folder, "inner", NESTED_NAME), "clobbered");
    await rm(join(folder, NESTED_TEXT_NAME));
    await writeFile(join(folder, "large.bin"), "clobbered");
    await writeFile(join(folder, "empty.txt"), "no longer empty");
    await manager.recordPostChange(folderSnap.snapshotId);

    const snapshotRoot = join(rig.dataDir, "snapshots");
    const needles = needlesFor(TEXT_CANARIES, [
      binary.subarray(0, 64),
      large.subarray(4096, 4160),
      large.subarray(large.length - 64),
    ]);
    const check = (): void => {
      expect(listFiles(snapshotRoot).length).toBeGreaterThan(0);
      expect(unsealedFilesUnder(snapshotRoot)).toEqual([]);
      expect(findCanaries(rig.dataDir, needles)).toEqual([]);
      expect(listNames(snapshotRoot).filter((name) => TIME_IN_NAME.test(name))).toEqual([]);
    };
    check();
    // The ids she hands out (they go into her action log) carry no clock time either.
    expect(snapshotId).toMatch(/^snap-[0-9a-f]+$/);
    expect(folderSnap.snapshotId).toMatch(/^snap-[0-9a-f]+$/);

    // Undo, after a restart, through the daemon's own RPC.
    await daemon.stop();
    check();
    const again = await boot(rig);
    const undone = (await rpc(again, "safety.undo", { snapshotId })) as UndoResult;
    expect(undone.error).toBeUndefined();
    expect(undone.ok).toBe(true);
    expect(await readFile(file, "utf8")).toBe(OLD_TEXT);
    if (POSIX_MODES) expect(statSync(file).mode & 0o777).toBe(0o640);

    const folderUndone = (await rpc(again, "safety.undo", {
      snapshotId: folderSnap.snapshotId,
    })) as UndoResult;
    expect(folderUndone.error).toBeUndefined();
    expect(folderUndone.ok).toBe(true);
    expect((await readFile(join(folder, "inner", NESTED_NAME))).equals(binary)).toBe(true);
    if (POSIX_MODES) {
      expect(statSync(join(folder, "inner", NESTED_NAME)).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(join(folder, NESTED_TEXT_NAME), "utf8")).toBe(NESTED_TEXT);
    expect((await readFile(join(folder, "large.bin"))).equals(large)).toBe(true);
    if (POSIX_MODES) expect(statSync(join(folder, "large.bin")).mode & 0o777).toBe(0o640);
    expect(await readFile(join(folder, "empty.txt"), "utf8")).toBe("");
    // The undo itself kept copies of what it replaced: those are sealed as well.
    check();
    await again.stop();
    check();
  }, 120_000);

  it("refuses a sealed copy that was changed on disk, and leaves the file as it is", async () => {
    const rig = await makeRig();
    const daemon = await boot(rig);
    const file = join(rig.workspace, FILE_NAME);
    await writeFile(file, OLD_TEXT);
    const snapshotId = await overwriteThroughHerTool(daemon, file);

    const snapshotRoot = join(rig.dataDir, "snapshots");
    const copies = listFiles(snapshotRoot).filter((name) => !name.includes("manifest"));
    expect(copies).toHaveLength(1);
    const copy = copies[0] ?? "";
    const envelope = JSON.parse(await readFile(copy, "utf8")) as { ciphertext: string };
    const flipped = Buffer.from(envelope.ciphertext, "base64");
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;
    await writeFile(copy, JSON.stringify({ ...envelope, ciphertext: flipped.toString("base64") }));

    const undone = (await rpc(daemon, "safety.undo", { snapshotId })) as UndoResult;
    expect(undone.ok).toBe(false);
    expect(undone.error).toMatch(/integrity/i);
    expect(await readFile(file, "utf8")).toBe(NEW_TEXT);
  }, 60_000);

  it("brings an older version's plain snapshots in once, and undo by their old id still works", async () => {
    const rig = await makeRig();
    // First start: the data folder and its key exist, as on an install being upgraded; then
    // the folder is made one no version sealing undo copies has looked at.
    await (await boot(rig)).stop();
    await asAnOlderVersionLeftIt(rig);

    // What an older version left: plain copies under a folder named for the time, with a
    // plain manifest of paths. Made by the manager without a key, which writes that layout.
    const snapshotRoot = join(rig.dataDir, "snapshots");
    const file = join(rig.workspace, FILE_NAME);
    const folder = join(rig.workspace, DIR_NAME);
    const binary = randomBytes(64 * 1024);
    await writeFile(file, OLD_TEXT, { mode: 0o640 });
    await chmod(file, 0o640);
    await mkdir(join(folder, "inner"), { recursive: true });
    await writeFile(join(folder, "inner", NESTED_NAME), binary);
    await writeFile(join(folder, NESTED_TEXT_NAME), NESTED_TEXT);
    const legacy = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot,
      home: rig.root,
      privateDirs: [rig.dataDir],
      enableNativeSnapshots: false,
    });
    const fileSnap = await legacy.capturePreChange({
      tool: "write_file",
      paths: [file],
      reason: "write_file",
      workspace: rig.workspace,
    });
    await writeFile(file, NEW_TEXT);
    await legacy.recordPostChange(fileSnap.snapshotId);
    const folderSnap = await legacy.capturePreChange({
      tool: "run_command",
      paths: [folder],
      reason: "run_command",
      workspace: rig.workspace,
    });
    await writeFile(join(folder, "inner", NESTED_NAME), "clobbered");
    await rm(join(folder, NESTED_TEXT_NAME));
    await legacy.recordPostChange(folderSnap.snapshotId);
    // A crash between writing a manifest's temporary file and renaming it left this behind.
    await writeFile(
      join(snapshotRoot, fileSnap.snapshotId, "manifest.json.4242.stray.tmp"),
      JSON.stringify({ path: file }),
    );

    const needles = needlesFor(TEXT_CANARIES, [binary.subarray(0, 64)]);
    // The premise: the older layout is readable, names and times included.
    expect(findCanaries(snapshotRoot, needles).length).toBeGreaterThan(0);
    expect(listNames(snapshotRoot).some((name) => TIME_IN_NAME.test(name))).toBe(true);
    expect(fileSnap.snapshotId).toMatch(/^snap-\d{4}-\d{2}-\d{2}T/);

    const daemon = await boot(rig);
    expect(unsealedFilesUnder(snapshotRoot)).toEqual([]);
    expect(findCanaries(rig.dataDir, needles)).toEqual([]);
    expect(listNames(snapshotRoot).filter((name) => TIME_IN_NAME.test(name))).toEqual([]);
    // Two snapshots came over, each as one folder.
    expect(readdirSync(snapshotRoot)).toHaveLength(2);

    const undone = (await rpc(daemon, "safety.undo", {
      snapshotId: fileSnap.snapshotId,
    })) as UndoResult;
    expect(undone.error).toBeUndefined();
    expect(undone.ok).toBe(true);
    expect(await readFile(file, "utf8")).toBe(OLD_TEXT);
    if (POSIX_MODES) expect(statSync(file).mode & 0o777).toBe(0o640);
    const folderUndone = (await rpc(daemon, "safety.undo", {
      snapshotId: folderSnap.snapshotId,
    })) as UndoResult;
    expect(folderUndone.error).toBeUndefined();
    expect(folderUndone.ok).toBe(true);
    expect((await readFile(join(folder, "inner", NESTED_NAME))).equals(binary)).toBe(true);
    expect(await readFile(join(folder, NESTED_TEXT_NAME), "utf8")).toBe(NESTED_TEXT);
    expect(unsealedFilesUnder(snapshotRoot)).toEqual([]);
    expect(findCanaries(rig.dataDir, needles)).toEqual([]);
  }, 120_000);

  it("still undoes after the key is changed", async () => {
    const rig = await makeRig();
    const daemon = await boot(rig);
    const file = join(rig.workspace, FILE_NAME);
    await writeFile(file, OLD_TEXT);
    const snapshotId = await overwriteThroughHerTool(daemon, file);

    await daemon.stop();

    // The key is changed while she is stopped, as a key recovery or an upgrade does it.
    const before = [...rig.keyring.map.values()].map((key) => Buffer.from(key));
    const snapshotKeyBefore = await readFile(join(rig.dataDir, "snapshot-key.enc"), "utf8");
    const enc = new EncryptedStore({
      dataDir: rig.dataDir,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });
    const rotated = await enc.rotateKey(randomBytes(32));
    expect(rotated.rotatedFiles).toBeGreaterThan(0);
    // A real change of key: the keyring holds another one, and the old one no longer opens
    // the (re-sealed) key the undo copies are sealed with.
    const after = [...rig.keyring.map.values()];
    expect(after.some((key) => !before.some((old) => old.equals(key)))).toBe(true);
    expect(await readFile(join(rig.dataDir, "snapshot-key.enc"), "utf8")).not.toBe(
      snapshotKeyBefore,
    );
    for (const old of before) {
      const stale = new EncryptedStore({ dataDir: rig.dataDir, key: old });
      expect(() => stale.readEncryptedSync("snapshot-key.enc")).toThrow();
    }

    const again = await boot(rig);
    const snapshotRoot = join(rig.dataDir, "snapshots");
    expect(unsealedFilesUnder(snapshotRoot)).toEqual([]);
    const undone = (await rpc(again, "safety.undo", { snapshotId })) as UndoResult;
    expect(undone.error).toBeUndefined();
    expect(undone.ok).toBe(true);
    expect(await readFile(file, "utf8")).toBe(OLD_TEXT);
  }, 120_000);

  it("still undoes after a profile backup is restored over the same data folder", async () => {
    const rig = await makeRig();
    const daemon = await boot(rig);
    const file = join(rig.workspace, FILE_NAME);
    await writeFile(file, OLD_TEXT);
    const snapshotId = await overwriteThroughHerTool(daemon, file);
    await daemon.stop();

    const archive = join(rig.root, "profile.anprof");
    const enc = new EncryptedStore({
      dataDir: rig.dataDir,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });
    const summary = await exportProfileBackup(rig.dataDir, archive, {
      passphrase: "zp-snapshot-backup-pass",
      encryptedStore: enc,
    });
    // The undo copies and their key stay on this machine: a backup carries neither.
    expect(summary.files.map((f) => f.name).filter((name) => /snapshot/i.test(name))).toEqual([]);
    await importProfileBackup(archive, rig.dataDir, {
      passphrase: "zp-snapshot-backup-pass",
      targetEncryptedStore: enc,
    });

    const again = await boot(rig);
    const undone = (await rpc(again, "safety.undo", { snapshotId })) as UndoResult;
    expect(undone.error).toBeUndefined();
    expect(undone.ok).toBe(true);
    expect(await readFile(file, "utf8")).toBe(OLD_TEXT);
    expect(unsealedFilesUnder(join(rig.dataDir, "snapshots"))).toEqual([]);
  }, 120_000);

  it("still undoes after her data is recovered with the recovery key on an empty keyring", async () => {
    const rig = await makeRig();
    const daemon = await boot(rig);
    const recoveryKey = daemon.getEncryptedStore()?.takePendingRecoveryKey();
    if (!recoveryKey) throw new Error("The first start made no recovery key.");
    const file = join(rig.workspace, FILE_NAME);
    await writeFile(file, OLD_TEXT);
    const snapshotId = await overwriteThroughHerTool(daemon, file);
    await daemon.stop();

    // The keyring is lost (a new login keyring, a reinstalled system).
    rig.keyring.map.clear();
    await recoverEncryptedStoreAccess({
      dataDir: rig.dataDir,
      recoveryKey,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });

    const again = await boot(rig);
    const undone = (await rpc(again, "safety.undo", { snapshotId })) as UndoResult;
    expect(undone.error).toBeUndefined();
    expect(undone.ok).toBe(true);
    expect(await readFile(file, "utf8")).toBe(OLD_TEXT);
    expect(unsealedFilesUnder(join(rig.dataDir, "snapshots"))).toEqual([]);
  }, 120_000);

  it("writes nothing and leaves old plain snapshots alone when her data cannot be unlocked", async () => {
    const rig = await makeRig();
    await (await boot(rig)).stop();
    const snapshotRoot = join(rig.dataDir, "snapshots");
    const file = join(rig.workspace, FILE_NAME);
    await writeFile(file, OLD_TEXT);
    const legacy = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot,
      home: rig.root,
      privateDirs: [rig.dataDir],
      enableNativeSnapshots: false,
    });
    await legacy.capturePreChange({
      tool: "write_file",
      paths: [file],
      reason: "write_file",
      workspace: rig.workspace,
    });
    const before = listFiles(snapshotRoot).map((name) => [
      name,
      readFileSync(name).toString("hex"),
    ]);
    const topLevelBefore = readdirSync(rig.dataDir).sort();

    // The keyring no longer holds her key.
    rig.keyring.map.clear();
    const locked = new AstraDaemon({
      dataDirOverride: rig.dataDir,
      workspaceDirOverride: rig.workspace,
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });
    closers.push(() => locked.stop());
    await expect(locked.start()).rejects.toBeInstanceOf(KeyUnavailableError);
    expect(locked.getSafetyHandle()?.snapshotUndo ?? null).toBeNull();
    expect(
      listFiles(snapshotRoot).map((name) => [name, readFileSync(name).toString("hex")]),
    ).toEqual(before);
    expect(readdirSync(rig.dataDir).sort()).toEqual(topLevelBefore);

    // A manager handed a store that cannot unlock refuses to snapshot, and writes nothing.
    const lockedStore = new EncryptedStore({
      dataDir: rig.dataDir,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });
    const refusing = new SnapshotUndoManager({
      snapshotRoot,
      home: rig.root,
      privateDirs: [rig.dataDir],
      encryptedStore: lockedStore,
    });
    await expect(
      refusing.capturePreChange({
        tool: "write_file",
        paths: [file],
        reason: "write_file",
        workspace: rig.workspace,
      }),
    ).rejects.toBeInstanceOf(KeyUnavailableError);
    expect(
      listFiles(snapshotRoot).map((name) => [name, readFileSync(name).toString("hex")]),
    ).toEqual(before);
    expect(readdirSync(rig.dataDir).sort()).toEqual(topLevelBefore);
  }, 120_000);
});
