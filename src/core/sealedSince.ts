import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  readdirSync,
  readSync,
} from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { detectExistingCiphertextSync } from "./cryptoPrimitives.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { openNoFollowSync } from "./noFollowOpen.ts";
import { herDbHoldsUnsealedRowsSync, isOlderSealedHerDbSync } from "./storeMigration.ts";
import type { LeftBehind } from "./transientDirs.ts";

/**
 * Whether a plain file found at the name of one she keeps sealed is hers.
 *
 * Older versions kept her conversation, journal, lists, settings, notes, reply records and the
 * rest as plain files; she keeps them sealed now. Once her data is sealed, a plain file at one
 * of those names was written by an older version after a downgrade, or put there by someone who
 * can write to the folder: either way nothing shows it is hers, so it is never read as hers. It
 * is left where it is, untouched, and named among what was left behind (`leftBehindFor`); she
 * goes on without it.
 *
 * The plain files an older version left when her data was first sealed are hers, and each is
 * brought in once. Which those are is noted at that moment, each with a digest of its bytes, in
 * `SEALED_SINCE_FILE`: a file sealed under her key and bound to its own name, so it cannot be
 * written, or another of her files put in its place, without her key. Each is crossed off once
 * it has been brought in; a file that is not on the note, or whose bytes are not the ones
 * noted, is not hers.
 *
 * When the note is not there, it is made, and what goes on it depends on the folder: one that
 * holds nothing sealed yet (a new install, or the first start after a version that sealed
 * nothing) notes every plain file of hers in it; one that holds sealed files already notes none.
 * So deleting the note never lets a plain file in: it is made again, empty. (The folder holds
 * sealed files the whole time her data is sealed; one with none left holds none of her data to
 * be mistaken for.)
 */
export const SEALED_SINCE_FILE = "sealed-since.enc";

/**
 * The names, relative to the data folder, at which an older version kept in plain form what she
 * now keeps sealed. Only files at these names are ever noted as hers.
 */
const PLAIN_NAMES: readonly string[] = [
  "memory.json",
  "conversations.jsonl",
  "conversation.json",
  "journal.json",
  "config.json",
  "exclusions.json",
  "agenda.json",
  "reminders.json",
  "missions.json",
  "routines.json",
  "compiled-skills.json",
  "offline-outbox.json",
  "search-count.json",
  "mcp-tools.lock.json",
  "traces.jsonl",
  "training-pairs.jsonl",
  "training-sft.jsonl",
  "actions.jsonl",
  "standing-orders.json",
  "play-log.json",
  "a2a-nonces.json",
  "sync-identity.json",
  "model.key",
  "her.db",
  "station/devices.json",
  "station/account.json",
  "station/cert.pem",
  "station/key.pem",
  "a2a/key.pem",
  "a2a/cert.pem",
  "workflows/.signing-key.json",
];

/** The same, for names an older version chose per thing: a workflow, a machine, a step's output. */
const PLAIN_NAME_PATTERNS: readonly RegExp[] = [
  /^workflows\/[^/]+\.json$/,
  /^fleet\/[0-9a-f]{8,40}\/(?:key|key\.pub|known_hosts)$/,
  /^mission-artifacts\/[^/]+\/[^/]+$/,
];

/** The folders those are in, looked through when the note is made. */
const PLAIN_FOLDERS: readonly string[] = [
  "station",
  "a2a",
  "workflows",
  "fleet",
  "fleet/*",
  "mission-artifacts",
  "mission-artifacts/*",
];

/** A plain file larger than this is never noted (so never brought in): no file of hers is. */
const MAX_NOTED_BYTES = 512 * 1024 * 1024;

/** How many plain files the note may list: far more than any folder of hers holds. */
const MAX_NOTED_FILES = 100_000;

interface SealedSinceNote {
  v: 1;
  /** Path relative to the data folder (with `/`) -> SHA-256 of the bytes, in hex. */
  legacy: Record<string, string>;
}

interface Gate {
  /** What may still be brought in: path -> digest. */
  legacy: Map<string, string>;
  /** Whether the note may be written (not when it did not open, nor for a reader only). */
  writable: boolean;
  /** Made by `establishSealedSince`, not only read when first needed. */
  established: boolean;
  /** What was found and left where it is: path -> what is said of it. */
  left: Map<string, LeftBehind>;
}

const gates = new WeakMap<EncryptedStore, Gate>();

/** True for a name, relative to the data folder, at which an older version kept a plain file. */
export function isPlainPredecessorName(rel: string): boolean {
  return PLAIN_NAMES.includes(rel) || PLAIN_NAME_PATTERNS.some((pattern) => pattern.test(rel));
}

/** `file`'s path relative to the data folder, with `/`; null when it is not inside it. */
function relativeToDataDir(enc: EncryptedStore, file: string): string | null {
  const rel = relative(resolve(enc.dataDir), resolve(file));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep).join(posix.sep);
}

function sha256File(file: string): string | null {
  let fd: number;
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > MAX_NOTED_BYTES) return null;
    fd = openNoFollowSync(file, fsConstants.O_RDONLY);
  } catch {
    return null;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const hash = createHash("sha256");
    const chunk = Buffer.alloc(1024 * 1024);
    let total = 0;
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      total += read;
      if (total > MAX_NOTED_BYTES) return null;
      hash.update(chunk.subarray(0, read));
    }
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Every plain file of hers in `dataDir` now, with the digest of its bytes. */
function plainFilesNow(dataDir: string): Record<string, string> {
  const found: Record<string, string> = {};
  let count = 0;
  const folders = [""];
  for (const pattern of PLAIN_FOLDERS) {
    if (!pattern.endsWith("/*")) {
      folders.push(pattern);
      continue;
    }
    const parent = pattern.slice(0, -2);
    try {
      for (const entry of readdirSync(join(dataDir, parent), { withFileTypes: true })) {
        if (entry.isDirectory()) folders.push(`${parent}/${entry.name}`);
      }
    } catch {
      // not there: nothing in it
    }
  }
  for (const folder of folders) {
    let entries;
    try {
      entries = readdirSync(join(dataDir, folder), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const rel = folder ? `${folder}/${entry.name}` : entry.name;
      if (!isPlainPredecessorName(rel)) continue;
      // A her.db holding nothing in the clear (a new one) is nothing an older version left.
      if (rel === "her.db" && !herDbHoldsUnsealedRowsSync(join(dataDir, rel))) continue;
      const digest = sha256File(join(dataDir, rel));
      if (digest === null) continue;
      found[rel] = digest;
      count += 1;
      if (count >= MAX_NOTED_FILES) return found;
    }
  }
  return found;
}

function parseNote(text: string): Map<string, string> {
  const parsed = JSON.parse(text) as Partial<SealedSinceNote> | null;
  if (parsed?.v !== 1 || typeof parsed.legacy !== "object" || parsed.legacy === null) {
    throw new Error(`"${SEALED_SINCE_FILE}" is not in the expected format.`);
  }
  const legacy = new Map<string, string>();
  for (const [rel, digest] of Object.entries(parsed.legacy)) {
    if (
      typeof digest === "string" &&
      /^[0-9a-f]{64}$/.test(digest) &&
      isPlainPredecessorName(rel)
    ) {
      legacy.set(rel, digest);
    }
  }
  return legacy;
}

function encodeNote(legacy: ReadonlyMap<string, string>): string {
  const note: SealedSinceNote = { v: 1, legacy: Object.fromEntries([...legacy].sort()) };
  return JSON.stringify(note);
}

/** A file system error's code, never its message (which holds the path). */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9_]{1,40}$/.test(code) ? code : "EBADMSG";
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/**
 * Whether `dataDir` shows that her data was sealed there before: a sealed file of hers, a
 * her.db with sealed rows, or what "Start fresh" set aside. Not her key slots: a program of
 * hers that opened her key and sealed nothing (a CLI command, the app's window) leaves them,
 * and the older version's files are still all there is of her data.
 */
export function folderWasSealed(dataDir: string): boolean {
  if (detectExistingCiphertextSync(dataDir).length > 0) return true;
  return existsSync(join(dataDir, "quarantined-locked"));
}

export interface SealedSinceOptions {
  /**
   * Whether the folder held sealed files before this program wrote any: looked at by the caller
   * before it opened her key, which may write. Left out, it is looked at now.
   */
  sealedBefore?: boolean;
  /** For a reader beside a running program of hers: the note is read, never written. */
  readOnly?: boolean;
}

/**
 * Reads the note of which plain files are hers, making it when there is none (see the top of
 * this file). Her programs call it once her key opens and before anything of hers is read.
 * Later calls for the same store keep what the first one found.
 *
 * Without it (a tool of hers given a store, a key change, her test rigs), the note is read when
 * first needed; with none there, which plain files are hers is decided the same way, and the
 * note is written only when that names some (`NoteWrite`).
 */
export function establishSealedSince(enc: EncryptedStore, options: SealedSinceOptions = {}): void {
  const known = gates.get(enc);
  if (known?.established) return;
  const gate = makeGate(enc, { ...options, write: options.readOnly === true ? "never" : "always" });
  for (const [path, entry] of known?.left ?? []) {
    if (!gate.left.has(path)) gate.left.set(path, entry);
  }
  gates.set(enc, gate);
}

function gateFor(enc: EncryptedStore): Gate {
  const known = gates.get(enc);
  if (known) return known;
  const gate = makeGate(enc, { write: "when-listing" });
  gates.set(enc, gate);
  return gate;
}

/**
 * Called by `EncryptedStore` just before a store's first sealed write: which plain files are
 * hers is read, or noted when there is no note yet, while the folder is as this program of
 * hers found it (a tool of hers that seals something first in a folder an older version left
 * plain notes that version's files before its own file makes the folder look sealed).
 */
export function noteBeforeFirstSealedWrite(enc: EncryptedStore): void {
  gateFor(enc);
}

/**
 * When the note is written: `always` (her programs, once her key opens), `never` (a reader
 * beside them), or `when-listing`: a store read without `establishSealedSince` (a tool of hers
 * that opens her.db, a key change) writes it only when it notes plain files as hers. That
 * decision rests on the folder as it is before anything is brought in, which it is about to
 * change; one noting none is what a missing note means anyway.
 */
type NoteWrite = "always" | "never" | "when-listing";

function makeGate(enc: EncryptedStore, options: SealedSinceOptions & { write: NoteWrite }): Gate {
  const gate: Gate = {
    legacy: new Map(),
    writable: options.write !== "never",
    established: options.write !== "when-listing",
    left: new Map(),
  };
  try {
    gate.legacy = parseNote(enc.readEncryptedSync(SEALED_SINCE_FILE).toString("utf8"));
  } catch (error) {
    if (!isMissing(error)) {
      // A note that does not open is not written over: nothing is brought in.
      gate.writable = false;
      gate.left.set(SEALED_SINCE_FILE, {
        path: SEALED_SINCE_FILE,
        why: "unreadable",
        code: codeOf(error),
      });
      console.warn(
        `[sealed] "${SEALED_SINCE_FILE}" did not open (${codeOf(error)}); no plain file is taken for one of hers.`,
      );
      return gate;
    }
    const sealedBefore = options.sealedBefore ?? folderWasSealed(enc.dataDir);
    // Sealed before, by an older version that kept some of her files plain still (her settings
    // and lists, until her.db's present layout): the first start after it is now, and the plain
    // files are its own. Without such a her.db (a newer one, or none), a missing note was
    // removed: nothing plain is hers. To let one in, the note and her.db must both go.
    const olderVersionLeft = sealedBefore && isOlderSealedHerDbSync(join(enc.dataDir, "her.db"));
    if (!sealedBefore || olderVersionLeft) {
      gate.legacy = new Map(Object.entries(plainFilesNow(enc.dataDir)));
    }
    if (options.write === "never" || (options.write === "when-listing" && gate.legacy.size === 0)) {
      return gate;
    }
    let made: boolean;
    try {
      made = enc.createEncryptedSync(SEALED_SINCE_FILE, encodeNote(gate.legacy));
    } catch (writeError) {
      // Kept for this store all the same (a folder that may not be written to, say).
      if (options.write === "always") throw writeError;
      gate.writable = false;
      return gate;
    }
    if (!made) {
      // Made first by another program of hers: what it noted is what counts.
      gate.legacy = parseNote(enc.readEncryptedSync(SEALED_SINCE_FILE).toString("utf8"));
    } else if (olderVersionLeft && gate.legacy.size > 0) {
      console.warn(
        `[sealed] an older version's data folder: its plain files are taken in once, as hers: ${[...gate.legacy.keys()].join(", ")}.`,
      );
    } else if (sealedBefore && !olderVersionLeft) {
      console.warn(
        `[sealed] her data was sealed before there was a note of which plain files are hers (the note was removed, or her data was sealed by a version without one): no plain file at the name of one of her sealed files is read as hers.`,
      );
    }
  }
  return gate;
}

function digestOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * True when `bytes`, read from the plain file `file`, are hers: noted when her data was first
 * sealed, with these very bytes, and not brought in since.
 */
export function plainCopyIsHers(enc: EncryptedStore, file: string, bytes: Buffer): boolean {
  const rel = relativeToDataDir(enc, file);
  if (rel === null) return false;
  const noted = gateFor(enc).legacy.get(rel);
  return noted !== undefined && noted === digestOf(bytes);
}

/** The same for a file too large to be read whole here (her.db): its bytes are hashed on disk. */
export function plainFileIsHers(enc: EncryptedStore, file: string): boolean {
  const rel = relativeToDataDir(enc, file);
  if (rel === null) return false;
  const noted = gateFor(enc).legacy.get(rel);
  return noted !== undefined && noted === sha256File(file);
}

/** Crosses `file` off the note once it has been brought in: it is not brought in again. */
export function noteBroughtIn(enc: EncryptedStore, file: string): void {
  const rel = relativeToDataDir(enc, file);
  const gate = gateFor(enc);
  if (rel === null || !gate.legacy.delete(rel) || !gate.writable) return;
  try {
    enc.writeEncryptedSync(SEALED_SINCE_FILE, encodeNote(gate.legacy));
  } catch (error) {
    // Crossed off here; on disk at the next one, or never brought in again anyway once its
    // plain file is gone.
    console.warn(`[sealed] "${SEALED_SINCE_FILE}" could not be updated (${codeOf(error)}).`);
  }
}

/**
 * Notes that the plain file `file` is not hers and was left where it is, unread: it is named
 * among what was left behind (`leftBehindFor`), and said once.
 */
export function notePlainCopyLeft(enc: EncryptedStore, file: string): void {
  const rel = relativeToDataDir(enc, file);
  const gate = gateFor(enc);
  const path = rel ?? "(outside the data folder)";
  if (gate.left.has(path)) return;
  gate.left.set(path, { path, why: "not-recognised" });
  console.warn(
    `[sealed] "${path}" is not encrypted, and nothing shows it is hers (an older version wrote it after a downgrade, or someone put it there): it was not read, and was left where it is. Move it out of the data folder once you have looked at it.`,
  );
}

/**
 * Notes that `file`, one of her own sealed files, did not open and was left where it is (a
 * damaged segment of a log): named among what was left behind, with an error code only.
 */
export function noteSealedFileDamaged(enc: EncryptedStore, file: string, error: unknown): void {
  const rel = relativeToDataDir(enc, file) ?? "(outside the data folder)";
  const gate = gateFor(enc);
  if (gate.left.has(rel)) return;
  const code = codeOf(error);
  gate.left.set(rel, { path: rel, why: "unreadable", code });
  console.warn(
    `[sealed] "${rel}" is damaged and did not open (${code}); it was left where it is, and the rest was read without it.`,
  );
}

/** What was found under her names and left where it is (see `notePlainCopyLeft`). */
export function leftBehindFor(enc: EncryptedStore | null): LeftBehind[] {
  if (!enc) return [];
  const gate = gates.get(enc);
  return gate ? [...gate.left.values()] : [];
}

/**
 * For a store on a scratch folder (a backup's files staged to be sealed again): `files`, as
 * they are there now, are hers, vouched for by what put them there (her own data folder, or
 * the backup the user chose to restore). For that store only; nothing is written.
 */
export function vouchForStagedFiles(enc: EncryptedStore, files: readonly string[]): void {
  const legacy = new Map<string, string>();
  for (const file of files) {
    const rel = relativeToDataDir(enc, file);
    const digest = sha256File(file);
    if (rel !== null && digest !== null) legacy.set(rel, digest);
  }
  gates.set(enc, { legacy, writable: false, established: true, left: new Map() });
}

/**
 * The note, sealed, with the plain files a profile restore puts in the data folder from an older
 * version's backup noted as hers, to be brought in once at the next start: the user chose to
 * restore them, from a backup sealed with its passphrase. `files` are paths relative to the data
 * folder, each with its bytes as restored. Null when none of them is such a file. The caller
 * writes it in place (`SEALED_SINCE_FILE`) with the rest of what it restores.
 */
export function sealedSinceNoteWithRestored(
  enc: EncryptedStore,
  files: readonly { name: string; bytes: Buffer }[],
): Buffer | null {
  const plain = files.filter((file) => isPlainPredecessorName(file.name));
  if (plain.length === 0) return null;
  let legacy = new Map<string, string>();
  try {
    legacy = parseNote(enc.readEncryptedSync(SEALED_SINCE_FILE).toString("utf8"));
  } catch {
    // None, or one that does not open (it belonged to the profile that was here): made anew.
  }
  for (const file of plain) legacy.set(file.name, digestOf(file.bytes));
  gates.delete(enc);
  return Buffer.from(JSON.stringify(enc.seal(encodeNote(legacy), SEALED_SINCE_FILE), null, 2));
}

/** Writes `sealedSinceNoteWithRestored` in place at once: for setting a folder up by hand. */
export function noteRestoredPlainFiles(
  enc: EncryptedStore,
  files: readonly { name: string; bytes: Buffer }[],
): void {
  const note = sealedSinceNoteWithRestored(enc, files);
  if (note === null) return;
  enc.writeEncryptedSync(SEALED_SINCE_FILE, enc.unseal(note.toString("utf8"), SEALED_SINCE_FILE));
}
