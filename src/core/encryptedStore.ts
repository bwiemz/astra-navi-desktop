import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  type Dirent,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import {
  constants as fsConstants,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { noteBeforeFirstSealedWrite } from "./sealedSince.ts";
import { assertDataDirWritable, isDataDirFrozen } from "./dataDirFreeze.ts";
import {
  renameReplacing,
  renameReplacingSync,
  syncFolder,
  syncFolderSync,
  tempPathBeside,
  writeFileDurably,
  writeFileDurablySync,
  writeFlushedFile,
  writeFlushedFileSync,
} from "./durableFile.ts";
import { searchableText, tokenize, type Memory } from "./memory.ts";
import { meansNoHardLinks, openNoFollow, openNoFollowSync } from "./noFollowOpen.ts";
import { isInside } from "./riskRules.ts";
import {
  applyExtraColumns,
  listUnsealedExtraTables,
  metaFlag,
  metaText,
  readMetaDuringMigration,
  tryReadMetaDuringMigration,
  SEALED_CONTEXT,
  sealExtraColumnsSync,
  snapshotExtraColumns,
  verifyExtraColumnsSealed,
  type ExtraColumnsSnapshot,
  type RowMeta,
} from "./sealedColumns.ts";
import {
  resolveLocalSecretBackend,
  type LocalSecretBackendProbe,
  type LocalSecretBackendResolution,
} from "./secrets.ts";
import { HerStore } from "./store.ts";

const MAGIC_AAD_PREFIX = "astranavi-enc:v1:";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const SALT_LENGTH = 32;
const KEY_LENGTH = 32;
const SEALED_FIELD_PREFIX = "enc:v1:";
const DEFAULT_KEY_SLOT = "master-key";
const RECOVERY_KEY_PREFIX = "ANRK1";
const RECOVERY_KEY_CHECKSUM_DOMAIN = "astranavi-recovery-key:v1:";
export const RECOVERY_ENVELOPE_FILE = "recovery-envelope.json";
export const RECOVERY_ENVELOPE_MAGIC = "ASTRANAVI_RECOVERY_ENVELOPE_V1";
const RECOVERY_ENVELOPE_AAD = "astranavi-recovery-envelope:v1";

/**
 * The data dir's key slots: a random store id (so the OS-keyring entry does not depend on
 * the absolute path of the data dir), the data key wrapped by the passphrase (one scrypt per
 * process instead of one per write), and the data key wrapped by the recovery key that is
 * shown to the user once. Never holds a key in plaintext.
 */
export const KEY_SLOTS_FILE = "key-slots.json";
const KEY_SLOTS_MAGIC = "ASTRANAVI_KEY_SLOTS_V1";
const KEY_SLOT_AAD_PREFIX = "astranavi-key-slot:v1:";
const RECOVERY_SLOT_HKDF_INFO = "astranavi-recovery-slot:v1";
const KEY_CHANGE_SLOT_HKDF_INFO = "astranavi-key-change-slot:v1:";
const KEY_CHECK_DOMAIN = "astranavi-key-check:v1:";

/** scrypt's settings, as written down beside a key they wrap. */
export interface ScryptParams {
  N: number;
  r: number;
  p: number;
  keyLength: number;
}

/** HKDF's settings, as written down beside a key they wrap. */
interface HkdfParams {
  hash: "sha256";
  keyLength: number;
}

/**
 * The scrypt settings every passphrase was stretched with before the settings were written
 * down beside what they wrap. A passphrase slot or recovery envelope that names none was made
 * with these, and so are the per-envelope passphrase seals (older stores, portable backups),
 * which name none either.
 */
const SCRYPT_V1: Readonly<ScryptParams> = { N: 2 ** 16, r: 8, p: 1, keyLength: KEY_LENGTH };
/** What a new passphrase slot or recovery envelope is made with; written down beside it. */
const SCRYPT_FOR_NEW_KEYS: Readonly<ScryptParams> = SCRYPT_V1;
const HKDF_V1: Readonly<HkdfParams> = { hash: "sha256", keyLength: KEY_LENGTH };
/**
 * The most memory settings read from a file may ask scrypt for (it needs 128 * N * r bytes).
 * Settings past these bounds are refused as damaged, not run: a changed file must not be able
 * to make a start take minutes or all the memory there is.
 */
const SCRYPT_MAX_MEMORY = 1024 * 1024 * 1024;
const SCRYPT_MIN_LOG2_N = 14;
const SCRYPT_MAX_LOG2_N = 22;

let scryptInvocations = 0;

/** Every scrypt in this module goes through here, so the cost of passphrase mode can be measured. */
function scryptCounted(
  secret: string,
  salt: Buffer,
  params: Readonly<ScryptParams> = SCRYPT_V1,
): Buffer {
  scryptInvocations += 1;
  const memory = 128 * params.N * params.r;
  return scryptSync(secret, salt, params.keyLength, {
    N: params.N,
    r: params.r,
    p: params.p,
    // Room for scrypt's own working memory on top of what it needs.
    maxmem: Math.max(256 * 1024 * 1024, 2 * memory),
  });
}

/**
 * The scrypt settings written beside a wrapped key (`where` names it in an error), checked to
 * be ones this version can run within bounds. None written down: `SCRYPT_V1`.
 */
function scryptParamsFrom(value: unknown, where: string): ScryptParams {
  if (value === undefined) return { ...SCRYPT_V1 };
  if (!isRecord(value)) throw new Error(`Invalid ${where}: its scrypt settings are not an object.`);
  const { N, r, p, keyLength } = value;
  const whole = (x: unknown, min: number, max: number): x is number =>
    Number.isSafeInteger(x) && (x as number) >= min && (x as number) <= max;
  if (
    !whole(N, 2 ** SCRYPT_MIN_LOG2_N, 2 ** SCRYPT_MAX_LOG2_N) ||
    (N & (N - 1)) !== 0 ||
    !whole(r, 1, 32) ||
    !whole(p, 1, 16) ||
    keyLength !== KEY_LENGTH ||
    128 * N * r > SCRYPT_MAX_MEMORY
  ) {
    throw new Error(`Invalid ${where}: scrypt settings this version does not run.`);
  }
  return { N, r, p, keyLength };
}

/** The HKDF settings written beside a wrapped key: only SHA-256 to 32 bytes is made or read. */
function hkdfParamsFrom(value: unknown, where: string): HkdfParams {
  if (value === undefined) return { ...HKDF_V1 };
  if (!isRecord(value) || value["hash"] !== "sha256" || value["keyLength"] !== KEY_LENGTH) {
    throw new Error(`Invalid ${where}: HKDF settings this version does not run.`);
  }
  return { ...HKDF_V1 };
}

/** How many scrypt derivations (about 100-200 ms of blocked event loop each) this process has run. */
export function getScryptInvocationCount(): number {
  return scryptInvocations;
}

/**
 * Set only by tests, in a process of their own: the name of a point in a key change where that
 * process kills itself (SIGKILL, nothing cleaned up), to show what a crash or a power cut there
 * leaves on disk. Unset, nothing happens.
 */
export const CRASH_AT_ENV = "ASTRA_NAVI_TEST_CRASH_AT";

function crashPointForTests(point: string): void {
  if (process.env[CRASH_AT_ENV] === point) process.kill(process.pid, "SIGKILL");
}

/**
 * Set only by tests, in a process of their own: the name of a point in a key change where that
 * process stops, says `{"paused":"<point>"}` on its standard output, and goes on once a line
 * arrives on its standard input, so a test can run another of her programs in that moment.
 * Unset, nothing happens.
 */
export const PAUSE_AT_ENV = "ASTRA_NAVI_TEST_PAUSE_AT";

async function pausePointForTests(point: string): Promise<void> {
  if (process.env[PAUSE_AT_ENV] !== point) return;
  process.stdout.write(`${JSON.stringify({ paused: point })}\n`);
  await new Promise<void>((resolveGo) => {
    process.stdin.once("data", () => resolveGo());
    process.stdin.resume();
  });
  process.stdin.pause();
}

/**
 * What a slot's key is wrapped by: a passphrase (scrypt), the recovery key (HKDF), or, during
 * a key change, the other of the two data keys (`next-key`: the new key wrapped by the old one;
 * `previous-key`: the old key wrapped by the new one).
 */
type KeySlotKind = "passphrase" | "recovery" | "next-key" | "previous-key";

/**
 * What a key slot's `createdAt` holds. The key slots have to be readable before anything
 * can be unsealed, so they may not say when her key (and so her data folder) was made. The
 * field is kept, with this in it, so that an older version still reads the file.
 */
const KEY_SLOT_NO_TIME = "-";
/** Key slots read from a file that still gave a time: rewritten once her key has opened. */
const SLOTS_WITH_CLOCK_TIME = new WeakSet<object>();

interface WrappedKeySlot {
  kdf: "scrypt" | "hkdf";
  /**
   * The settings the wrapping key was derived with, read back to unwrap it, so they can be
   * raised for new slots without locking out old ones. A slot written before they were
   * recorded is read as `SCRYPT_V1` / `HKDF_V1`, which it was made with.
   */
  kdfParams: ScryptParams | HkdfParams;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  createdAt: string;
}

interface RecoveryKeySlot extends WrappedKeySlot {
  /** False until the user has confirmed they wrote the recovery key down. */
  acknowledged: boolean;
}

interface KeySlotsFile {
  magic: typeof KEY_SLOTS_MAGIC;
  version: 1;
  storeId: string;
  /** HMAC of the data key, so stale slots (from before a key change) are recognised. */
  keyCheck?: string;
  passphrase?: WrappedKeySlot;
  recovery?: RecoveryKeySlot;
  /**
   * Set while data is being re-sealed under this key (the passphrase upgrade). The slots are
   * written before any data changes, so an interrupted upgrade leaves every file readable
   * (old envelopes by the passphrase, new ones by this key) and the next start finishes it.
   */
  resealPending?: true;
  /**
   * Set while her data moves from one data key to another (`rotateKey`): written, durably,
   * before any of her data changes, and removed once all of it is under the new key. Each key
   * is wrapped by the other, so whichever of the two a start finds (the keyring is given the
   * new one partway through; the passphrase and recovery slots, and `keyCheck`, stay those of
   * the old one) opens the other, and every file opens with one of them. A crash at any point
   * leaves her data openable, and the next start finishes the change.
   */
  keyChange?: KeyChangeJournal;
}

interface KeyChangeJournal {
  /** The new data key, wrapped by the old one. */
  next: WrappedKeySlot;
  /** The old data key, wrapped by the new one. */
  previous: WrappedKeySlot;
  /** The key check of the new data key (`keyCheck` is the old one's until the change is done). */
  nextKeyCheck: string;
}

function newStoreId(): string {
  return randomBytes(16).toString("hex");
}

/** Where "Start fresh" moves locked data, each time into a new folder with a copy of its key slots. */
export const QUARANTINE_DIR_NAME = "quarantined-locked";

/**
 * Whether two key-slot files hold the same slots, whatever time an older version wrote into
 * one of them (the time is no longer kept, so a copy made then differs from the file now).
 */
function sameKeySlots(a: Buffer, b: Buffer): boolean {
  try {
    return encodeKeySlots(parseKeySlotsFile(a.toString("utf8"))).equals(
      encodeKeySlots(parseKeySlotsFile(b.toString("utf8"))),
    );
  } catch {
    return false;
  }
}

/**
 * True when "Start fresh" moved the data these key slots open aside, together with a copy of
 * exactly these slots (so they keep opening it there, and are stale here).
 */
function keySlotsWereQuarantined(dataDir: string): boolean {
  try {
    const current = readFileNoFollowSync(join(dataDir, KEY_SLOTS_FILE));
    const quarantineRoot = join(dataDir, QUARANTINE_DIR_NAME);
    if (!lstatSync(quarantineRoot).isDirectory()) return false;
    for (const entry of readdirSync(quarantineRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const copy = readFileNoFollowSync(join(quarantineRoot, entry.name, KEY_SLOTS_FILE));
        if (copy.equals(current) || sameKeySlots(copy, current)) return true;
      } catch {
        // No copy in this one.
      }
    }
  } catch {
    // No quarantine folder, or no slots.
  }
  return false;
}

/**
 * Held (created exclusively) while the one-time passphrase upgrade re-seals the data dir, so
 * two processes starting on it at once (the app and the CLI, on the first launch after an
 * update) cannot each mint a data key and seal part of the data under the losing one.
 */
export const KEY_UPGRADE_LOCK_FILE = "key-upgrade.lock";
/** How long to wait for another live process's upgrade before giving up. */
const KEY_UPGRADE_LOCK_WAIT_MS = 10 * 60 * 1000;
/** The holder touches its lock this often, so a live holder is told from an abandoned lock. */
const LOCK_HEARTBEAT_MS = 5 * 1000;
/**
 * A lock untouched for this long whose holder is gone (or never wrote itself in) is
 * abandoned. Both are required: a holder in another PID namespace (a sandboxed app next to a
 * host CLI) looks gone, but keeps touching its lock.
 */
const LOCK_STALE_MS = 60 * 1000;

/** Whether a process with this id exists (another user's included). */
export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface ExclusiveLockFileOptions {
  /**
   * The error thrown when a live holder keeps the lock past the wait, given its pid when its
   * lock says it. Without it the message is the key upgrade's own.
   */
  heldTooLong?: (holderPid: number | null) => Error;
  /**
   * How long to wait for a live holder before giving up with `heldTooLong` (the upgrade's ten
   * minutes if not given). 0: refuse at once when it is held.
   */
  waitMs?: number;
}

/**
 * Why a key change was refused: another of her programs holds the key-change lock (a change, a
 * start finishing one, or the passphrase upgrade). A lock left by a process that is gone is
 * taken over once it is a minute old.
 */
function keyChangeBusyError(holderPid: number | null): Error {
  return Object.assign(
    new Error(
      `Another of her programs${holderPid !== null ? ` (process ${holderPid})` : ""} is changing her key right now. Let it finish (or, if none is running, wait a minute), then try again. Nothing was changed.`,
    ),
    { code: "KEY_CHANGE_BUSY" },
  );
}

/**
 * Runs `fn` holding an exclusive lock file. A lock left by a process that is gone is taken
 * over; one held by a live process (this one included, for another store object) is waited for.
 * The lock holds only `{pid, token}` and is removed when `fn` settles.
 */
export async function withExclusiveLockFile<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: ExclusiveLockFileOptions = {},
): Promise<T> {
  const token = randomBytes(16).toString("hex");
  // No clock time in it: a lock left behind by a crash would say when her key was changed.
  // How old a lock is comes from the file's own modification time.
  const body = JSON.stringify({ pid: process.pid, token });
  const deadline = Date.now() + (options.waitMs ?? KEY_UPGRADE_LOCK_WAIT_MS);
  for (;;) {
    try {
      const handle = await openNoFollow(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        0o600,
      );
      try {
        await handle.writeFile(body);
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let held: Awaited<ReturnType<typeof lstat>>;
    let heldBody: Buffer;
    try {
      held = await lstat(lockPath);
      if (!held.isFile()) {
        throw new Error(`Refused non-regular lock file "${basename(lockPath)}".`);
      }
      heldBody = await readFileNoFollow(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    let holderPid: number | null = null;
    try {
      const parsed: unknown = JSON.parse(heldBody.toString("utf8"));
      if (isRecord(parsed) && typeof parsed["pid"] === "number") holderPid = parsed["pid"];
    } catch {
      // Being written right now, or abandoned half-written: judged by its age alone.
    }
    const abandoned =
      Date.now() - held.mtimeMs > LOCK_STALE_MS &&
      (holderPid === null || !processIsAlive(holderPid));
    if (abandoned) {
      // Only remove the very lock that was judged abandoned: another waiter may have taken it
      // over already, and its lock (a new token) must stay.
      const now = await lstat(lockPath).catch(() => null);
      const nowBody = now !== null ? await readFileNoFollow(lockPath).catch(() => null) : null;
      if (
        now !== null &&
        nowBody !== null &&
        now.ino === held.ino &&
        now.mtimeMs === held.mtimeMs &&
        nowBody.equals(heldBody)
      ) {
        await rm(lockPath, { force: true });
      }
      continue;
    }
    if (Date.now() >= deadline) {
      if (options.heldTooLong) throw options.heldTooLong(holderPid);
      throw new Error(
        `Another Astra Navi process${holderPid !== null ? ` (${holderPid})` : ""} has been upgrading the encryption of "${dirname(lockPath)}" for a long time. Let it finish, or stop it and start again.`,
      );
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  const heartbeat = setInterval(() => {
    const now = new Date();
    void utimes(lockPath, now, now).catch(() => undefined);
  }, LOCK_HEARTBEAT_MS);
  heartbeat.unref();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    try {
      const parsed: unknown = JSON.parse((await readFileNoFollow(lockPath)).toString("utf8"));
      if (isRecord(parsed) && parsed["token"] === token) await rm(lockPath, { force: true });
    } catch {
      // Already gone: nothing to release.
    }
  }
}

function keyCheckFor(master: Buffer, storeId: string): string {
  return createHmac("sha256", master)
    .update(`${KEY_CHECK_DOMAIN}${storeId}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

function keyMatchesCheck(master: Buffer, slots: KeySlotsFile): boolean {
  if (slots.keyCheck === undefined) return true;
  return keyMatchesCheckValue(master, slots.keyCheck, slots.storeId);
}

function keyMatchesCheckValue(master: Buffer, keyCheck: string, storeId: string): boolean {
  const expected = Buffer.from(keyCheck, "hex");
  const actual = Buffer.from(keyCheckFor(master, storeId), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function slotWrappingKey(
  kind: KeySlotKind,
  salt: Buffer,
  secret: string | Buffer,
  params: ScryptParams | HkdfParams,
): Buffer {
  if (kind === "passphrase") {
    if (typeof secret !== "string") throw new Error("A passphrase slot needs a passphrase.");
    if (!("N" in params)) throw new Error("A passphrase slot needs scrypt settings.");
    return scryptCounted(secret, salt, params);
  }
  const raw = typeof secret === "string" ? Buffer.from(secret, "utf8") : secret;
  const info =
    kind === "recovery" ? RECOVERY_SLOT_HKDF_INFO : `${KEY_CHANGE_SLOT_HKDF_INFO}${kind}`;
  return Buffer.from(hkdfSync("sha256", raw, salt, info, params.keyLength));
}

function wrapKeySlot(
  master: Buffer,
  kind: KeySlotKind,
  storeId: string,
  secret: string | Buffer,
): WrappedKeySlot {
  const salt = randomBytes(SALT_LENGTH);
  const iv = randomBytes(IV_LENGTH);
  const kdfParams = kind === "passphrase" ? { ...SCRYPT_FOR_NEW_KEYS } : { ...HKDF_V1 };
  const cipher = createCipheriv("aes-256-gcm", slotWrappingKey(kind, salt, secret, kdfParams), iv);
  cipher.setAAD(Buffer.from(`${KEY_SLOT_AAD_PREFIX}${kind}:${storeId}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(master), cipher.final()]);
  return {
    kdf: kind === "passphrase" ? "scrypt" : "hkdf",
    kdfParams,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    createdAt: KEY_SLOT_NO_TIME,
  };
}

function unwrapKeySlot(
  slot: WrappedKeySlot,
  kind: KeySlotKind,
  storeId: string,
  secret: string | Buffer,
): Buffer {
  const salt = Buffer.from(slot.salt, "base64");
  const iv = Buffer.from(slot.iv, "base64");
  const tag = Buffer.from(slot.tag, "base64");
  if (salt.length !== SALT_LENGTH || iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) {
    throw new Error(`Invalid ${kind} key slot parameters.`);
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    slotWrappingKey(kind, salt, secret, slot.kdfParams),
    iv,
  );
  decipher.setAAD(Buffer.from(`${KEY_SLOT_AAD_PREFIX}${kind}:${storeId}`, "utf8"));
  decipher.setAuthTag(tag);
  const master = Buffer.concat([
    decipher.update(Buffer.from(slot.ciphertext, "base64")),
    decipher.final(),
  ]);
  if (master.length !== KEY_LENGTH) throw new Error(`Invalid ${kind} key slot length.`);
  return master;
}

function parseWrappedKeySlot(value: unknown, kind: KeySlotKind): WrappedKeySlot {
  if (!isRecord(value)) throw new Error(`Invalid ${KEY_SLOTS_FILE}: "${kind}" is not an object.`);
  const kdf: WrappedKeySlot["kdf"] = kind === "passphrase" ? "scrypt" : "hkdf";
  if (value["kdf"] !== kdf) {
    throw new Error(`Invalid ${KEY_SLOTS_FILE}: unsupported "${kind}" KDF.`);
  }
  for (const field of ["salt", "iv", "tag", "ciphertext"] as const) {
    if (typeof value[field] !== "string" || value[field].length === 0) {
      throw new Error(`Invalid ${KEY_SLOTS_FILE}: "${kind}" is missing "${field}".`);
    }
  }
  const where = `${KEY_SLOTS_FILE} ("${kind}")`;
  // Whatever time an older version wrote is not carried on: the next write leaves it out.
  return {
    kdf,
    kdfParams:
      kdf === "scrypt"
        ? scryptParamsFrom(value["kdfParams"], where)
        : hkdfParamsFrom(value["kdfParams"], where),
    salt: value["salt"] as string,
    iv: value["iv"] as string,
    tag: value["tag"] as string,
    ciphertext: value["ciphertext"] as string,
    createdAt: KEY_SLOT_NO_TIME,
  };
}

function parseKeyChangeJournal(value: unknown): KeyChangeJournal {
  if (!isRecord(value)) throw new Error(`Invalid ${KEY_SLOTS_FILE}: "keyChange" is not an object.`);
  const nextKeyCheck = value["nextKeyCheck"];
  if (typeof nextKeyCheck !== "string" || !/^[0-9a-f]{32}$/.test(nextKeyCheck)) {
    throw new Error(`Invalid ${KEY_SLOTS_FILE}: bad "keyChange" key check.`);
  }
  return {
    next: parseWrappedKeySlot(value["next"], "next-key"),
    previous: parseWrappedKeySlot(value["previous"], "previous-key"),
    nextKeyCheck,
  };
}

function parseKeySlotsFile(raw: string): KeySlotsFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid ${KEY_SLOTS_FILE}: malformed JSON.`);
  }
  if (!isRecord(parsed) || parsed["magic"] !== KEY_SLOTS_MAGIC || parsed["version"] !== 1) {
    throw new Error(`Invalid or unsupported ${KEY_SLOTS_FILE}.`);
  }
  const storeId = parsed["storeId"];
  if (typeof storeId !== "string" || !/^[0-9a-f]{32}$/.test(storeId)) {
    throw new Error(`Invalid ${KEY_SLOTS_FILE}: bad store id.`);
  }
  const keyCheck = parsed["keyCheck"];
  if (
    keyCheck !== undefined &&
    (typeof keyCheck !== "string" || !/^[0-9a-f]{32}$/.test(keyCheck))
  ) {
    throw new Error(`Invalid ${KEY_SLOTS_FILE}: bad key check.`);
  }
  const out: KeySlotsFile = { magic: KEY_SLOTS_MAGIC, version: 1, storeId };
  if (typeof keyCheck === "string") out.keyCheck = keyCheck;
  if (parsed["passphrase"] !== undefined) {
    out.passphrase = parseWrappedKeySlot(parsed["passphrase"], "passphrase");
  }
  if (parsed["recovery"] !== undefined) {
    const recovery = parseWrappedKeySlot(parsed["recovery"], "recovery");
    const rec = parsed["recovery"] as Record<string, unknown>;
    out.recovery = { ...recovery, acknowledged: rec["acknowledged"] === true };
  }
  if (parsed["resealPending"] === true) out.resealPending = true;
  if (parsed["keyChange"] !== undefined) {
    if (typeof keyCheck !== "string") {
      throw new Error(`Invalid ${KEY_SLOTS_FILE}: a key change without the old key's check.`);
    }
    out.keyChange = parseKeyChangeJournal(parsed["keyChange"]);
  }
  for (const kind of ["passphrase", "recovery"] as const) {
    const slot = parsed[kind];
    if (isRecord(slot) && slot["createdAt"] !== KEY_SLOT_NO_TIME) SLOTS_WITH_CLOCK_TIME.add(out);
  }
  return out;
}

function readKeySlotsSync(dataDir: string): KeySlotsFile | null {
  let raw: string;
  try {
    raw = readFileNoFollowSync(join(dataDir, KEY_SLOTS_FILE)).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return parseKeySlotsFile(raw);
}

function encodeKeySlots(slots: KeySlotsFile): Buffer {
  return Buffer.from(`${JSON.stringify(slots, null, 2)}\n`, "utf8");
}

/** True when `dataDir` holds a passphrase key slot, i.e. it was set up in passphrase mode. */
export function hasPassphraseKeySlot(dataDir: string): boolean {
  if (!dataDir || typeof dataDir !== "string" || dataDir.trim() === "") return false;
  try {
    return readKeySlotsSync(resolve(dataDir))?.passphrase !== undefined;
  } catch {
    return false;
  }
}

/**
 * What a passphrase (`ASTRA_NAVI_PASSPHRASE`) can open in `dataDir`:
 * - `passphrase-slot`: the data key, wrapped by a passphrase in the key slots;
 * - `recovery-passphrase`: the data key, wrapped by the recovery passphrase set in Settings
 *   (`recovery-envelope.json`), when there is no passphrase slot;
 * - `nothing`: key slots whose data key only the OS keyring and the recovery key hold;
 * - `unset`: no key slots yet (a new data folder, or one from before key slots), slots from
 *   before the key check, or slots "Start fresh" moved the data they open away from. A
 *   passphrase then sets the data up (or opens the per-envelope seals of an older version).
 */
export function whatAPassphraseOpens(
  dataDir: string,
): "passphrase-slot" | "recovery-passphrase" | "nothing" | "unset" {
  if (!dataDir || typeof dataDir !== "string" || dataDir.trim() === "") return "unset";
  const dir = resolve(dataDir);
  let slots: KeySlotsFile | null;
  try {
    slots = readKeySlotsSync(dir);
  } catch {
    // Unreadable slots are refused when the store opens, with what is wrong with them.
    return "unset";
  }
  if (slots?.passphrase) return "passphrase-slot";
  if (!slots || slots.keyCheck === undefined) return "unset";
  if (recoveryEnvelopeIn(dir)) return "recovery-passphrase";
  if (detectExistingCiphertextSync(dir).length === 0 && keySlotsWereQuarantined(dir)) {
    return "unset";
  }
  return "nothing";
}

/**
 * Whether `passphrase` is the recovery passphrase of the data in `dataDir`: it opens
 * `recovery-envelope.json` to the key the key slots are for (either key of a key change cut
 * short). Costs one scrypt. False for anything that does not open or does not match.
 */
export function recoveryPassphraseOpens(dataDir: string, passphrase: string): boolean {
  try {
    const dir = resolve(dataDir);
    const slots = readKeySlotsSync(dir);
    if (!slots || slots.keyCheck === undefined) return false;
    const raw = readFileNoFollowSync(join(dir, RECOVERY_ENVELOPE_FILE)).toString("utf8");
    const key = unsealRecoveryEnvelopePayload(raw, passphrase);
    const change = slots.keyChange;
    return (
      keyMatchesCheck(key, slots) ||
      (change !== undefined && keyMatchesCheckValue(key, change.nextKeyCheck, slots.storeId))
    );
  } catch {
    return false;
  }
}

/** Whether `dir` holds a recovery passphrase envelope (a regular file, not a link). */
function recoveryEnvelopeIn(dir: string): boolean {
  try {
    const st = lstatSync(join(dir, RECOVERY_ENVELOPE_FILE));
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Opens the data key from `dataDir`'s recovery slot with a recovery key (`ANRK1-…`, as shown
 * on first run). Returns null when there is no recovery slot or the key does not open it.
 */
export function openRecoveryKeySlot(dataDir: string, recoveryKey: string | Buffer): Buffer | null {
  const slots = readKeySlotsSync(resolve(dataDir));
  if (!slots?.recovery) return null;
  const secret = typeof recoveryKey === "string" ? parseRecoveryKey(recoveryKey) : recoveryKey;
  try {
    const master = unwrapKeySlot(slots.recovery, "recovery", slots.storeId, secret);
    return keyMatchesCheck(master, slots) ? master : null;
  } catch {
    return null;
  }
}

/**
 * Whether `key` is the data key the key slots of `dataDir` were made for: "absent" when the
 * data dir has no key slots (or no key check), "stale" when they belong to another key.
 */
export function keySlotsStateFor(dataDir: string, key: Uint8Array): "absent" | "match" | "stale" {
  const slots = readKeySlotsSync(resolve(dataDir));
  if (!slots || slots.keyCheck === undefined) return "absent";
  return keyMatchesCheck(Buffer.from(key), slots) ? "match" : "stale";
}

/** Thrown when a sealed column holds plaintext or a ciphertext that belongs to another row. */
export class SealedFieldRejectedError extends Error {
  readonly code = "SEALED_FIELD_REJECTED" as const;
  readonly context: string;
  constructor(context: string, why: "plaintext" | "foreign", cause?: unknown) {
    super(
      why === "plaintext"
        ? `Rejected an unencrypted value in encrypted column "${context}": it was not written by this store (an older version or tampering).`
        : `Rejected an encrypted value in "${context}" that does not belong to that row or column.`,
      cause !== undefined ? { cause } : undefined,
    );
    this.name = "SealedFieldRejectedError";
    this.context = context;
  }
}

/** The AAD context of a turn column, bound to its row so ciphertexts cannot be swapped. */
export function turnFieldContext(id: number, column: "said" | "reply"): string {
  return `turn:${id}:${column}`;
}

/** Contexts turns were sealed with before they were bound to their row. */
const LEGACY_TURN_CONTEXTS: Readonly<Record<"said" | "reply", string>> = {
  said: "turn:said",
  reply: "turn:reply",
};

/**
 * The reminder shown in terminals and logged by the daemon while a recovery key has not been
 * confirmed as saved. It never contains the key: a log or service journal may keep it.
 */
export const RECOVERY_KEY_PENDING_NOTICE =
  "Your recovery key has not been saved yet. Run `astra recovery-key new` in a terminal (or use Make a New Recovery Key in Settings) and write it down: it is the only way back in if the keyring or passphrase is lost.";

export function formatRecoveryKey(key: Uint8Array): string {
  if (key.length !== KEY_LENGTH) {
    throw new Error(`Recovery key must be exactly ${KEY_LENGTH} bytes.`);
  }
  const keyBuf = Buffer.from(key);
  const checksum = createHash("sha256")
    .update(RECOVERY_KEY_CHECKSUM_DOMAIN, "utf8")
    .update(keyBuf)
    .digest()
    .subarray(0, 2);
  const hex = Buffer.concat([keyBuf, checksum]).toString("hex").toUpperCase();
  const groups = hex.match(/.{1,4}/g) ?? [];
  return `${RECOVERY_KEY_PREFIX}-${groups.join("-")}`;
}

export function parseRecoveryKey(input: string): Buffer {
  if (typeof input !== "string" || input.trim().length === 0) {
    throw new Error("Recovery key cannot be empty.");
  }
  const normalized = input.trim().toUpperCase().replace(/\s+/g, "");
  const withoutPrefix = normalized.startsWith(`${RECOVERY_KEY_PREFIX}-`)
    ? normalized.slice(RECOVERY_KEY_PREFIX.length + 1)
    : normalized.startsWith(RECOVERY_KEY_PREFIX)
      ? normalized.slice(RECOVERY_KEY_PREFIX.length)
      : null;
  if (withoutPrefix === null) {
    throw new Error(`Invalid recovery key format: expected ${RECOVERY_KEY_PREFIX}-... prefix.`);
  }
  const hex = withoutPrefix.replace(/-/g, "");
  if (!/^[0-9A-F]{68}$/.test(hex)) {
    throw new Error("Invalid recovery key length or characters.");
  }
  const key = Buffer.from(hex.slice(0, 64), "hex");
  const providedChecksum = Buffer.from(hex.slice(64, 68), "hex");
  const expectedChecksum = createHash("sha256")
    .update(RECOVERY_KEY_CHECKSUM_DOMAIN, "utf8")
    .update(key)
    .digest()
    .subarray(0, 2);
  if (!timingSafeEqual(providedChecksum, expectedChecksum)) {
    throw new Error("Invalid recovery key checksum.");
  }
  return key;
}

export function sealRecoveryEnvelopePayload(
  masterKey: Uint8Array,
  recoveryPassphrase: string,
): Buffer {
  if (masterKey.length !== KEY_LENGTH) {
    throw new Error(`Master key must be exactly ${KEY_LENGTH} bytes.`);
  }
  if (typeof recoveryPassphrase !== "string" || recoveryPassphrase.trim().length === 0) {
    throw new Error("Recovery passphrase cannot be empty or whitespace-only.");
  }
  const salt = randomBytes(SALT_LENGTH);
  const iv = randomBytes(IV_LENGTH);
  const kdfParams = { ...SCRYPT_FOR_NEW_KEYS };
  const wrappingKey = scryptCounted(recoveryPassphrase, salt, kdfParams);
  const cipher = createCipheriv("aes-256-gcm", wrappingKey, iv);
  cipher.setAAD(Buffer.from(RECOVERY_ENVELOPE_AAD, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(masterKey), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.from(
    JSON.stringify(
      {
        magic: RECOVERY_ENVELOPE_MAGIC,
        version: 1 as const,
        alg: "aes-256-gcm" as const,
        kdf: "scrypt" as const,
        kdfParams,
        salt: salt.toString("base64"),
        iv: iv.toString("base64"),
        tag: tag.toString("base64"),
        ciphertext: ciphertext.toString("base64"),
      },
      null,
      2,
    ),
    "utf8",
  );
}

export function unsealRecoveryEnvelopePayload(
  rawJsonText: string,
  recoveryPassphrase: string,
): Buffer {
  if (typeof recoveryPassphrase !== "string" || recoveryPassphrase.trim().length === 0) {
    throw new Error("Recovery passphrase cannot be empty or whitespace-only.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch {
    throw new Error("Invalid recovery envelope: malformed JSON.");
  }
  if (!isRecord(parsed)) {
    throw new Error("Invalid recovery envelope: expected JSON object.");
  }
  if (
    parsed["magic"] !== RECOVERY_ENVELOPE_MAGIC ||
    parsed["version"] !== 1 ||
    parsed["alg"] !== "aes-256-gcm" ||
    parsed["kdf"] !== "scrypt"
  ) {
    throw new Error("Unsupported or corrupted recovery envelope.");
  }
  for (const field of ["salt", "iv", "tag", "ciphertext"] as const) {
    if (typeof parsed[field] !== "string" || parsed[field].length === 0) {
      throw new Error(`Invalid recovery envelope: missing "${field}".`);
    }
  }
  const salt = Buffer.from(parsed["salt"] as string, "base64");
  const iv = Buffer.from(parsed["iv"] as string, "base64");
  const tag = Buffer.from(parsed["tag"] as string, "base64");
  const ciphertext = Buffer.from(parsed["ciphertext"] as string, "base64");
  if (salt.length !== SALT_LENGTH || iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) {
    throw new Error("Invalid recovery envelope cryptographic parameters.");
  }
  const kdfParams = scryptParamsFrom(parsed["kdfParams"], "recovery envelope");
  const wrappingKey = scryptCounted(recoveryPassphrase, salt, kdfParams);
  const decipher = createDecipheriv("aes-256-gcm", wrappingKey, iv);
  decipher.setAAD(Buffer.from(RECOVERY_ENVELOPE_AAD, "utf8"));
  decipher.setAuthTag(tag);
  const masterKey = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (masterKey.length !== KEY_LENGTH) {
    throw new Error("Recovered master key has an invalid length.");
  }
  return masterKey;
}

export type KeyUnavailableReason =
  | "keyring_unavailable"
  | "keyring_locked"
  | "key_missing_for_existing_ciphertext"
  | "passphrase_required";

/**
 * What is said when a passphrase is given for data that has none: its key is kept by the OS
 * keyring and the recovery key only, so the passphrase cannot open it, and nothing else is tried.
 */
export function noPassphraseMessage(dataDir: string): string {
  return `ASTRA_NAVI_PASSPHRASE is set, but the data in "${dataDir}" has no passphrase: its key is kept by the OS keyring and your recovery key, so a passphrase cannot open it. Unset ASTRA_NAVI_PASSPHRASE to open it with the OS keyring, or use your recovery key (astra recovery-key use), which can also give it a passphrase. Nothing was changed.`;
}

/** True for what AES-GCM reports when the key is wrong or the sealed bytes were changed. */
function isCipherAuthFailure(error: unknown): boolean {
  return error instanceof Error && /unable to authenticate data/i.test(error.message);
}

export interface KeyUnavailableErrorOptions {
  reason: KeyUnavailableReason;
  dataDir: string;
  existingCiphertextFiles: readonly string[];
  recoverySupported?: boolean;
  message?: string;
  cause?: unknown;
}

function buildKeyUnavailableMessage(
  reason: KeyUnavailableReason,
  dataDir: string,
  existingCiphertextFiles: readonly string[],
): string {
  const existing =
    existingCiphertextFiles.length > 0
      ? ` Existing encrypted data (${existingCiphertextFiles.join(", ")}) in "${dataDir}" was left untouched.`
      : "";
  switch (reason) {
    case "key_missing_for_existing_ciphertext":
      return `Encryption key is missing from the OS keyring for existing encrypted data in "${dataDir}". Refusing to generate a new key.${existing}`;
    case "keyring_locked":
      return `OS keyring is locked or failed to decrypt the master key for "${dataDir}".${existing}`;
    case "keyring_unavailable":
      return `No usable OS keyring is available to protect "${dataDir}" (on Linux, Electron found no Secret Service and only offers its insecure "basic_text" store). Either set the ASTRA_NAVI_PASSPHRASE environment variable to a passphrase of your choice and start again, or install and unlock a Secret Service provider (gnome-keyring or KWallet).${existing}`;
    case "passphrase_required":
      return `An explicit passphrase, key, or OS keyring is required to access encrypted storage in "${dataDir}".${existing}`;
  }
}

export class KeyUnavailableError extends Error {
  readonly code = "KEY_UNAVAILABLE" as const;
  readonly reason: KeyUnavailableReason;
  readonly dataDir: string;
  readonly existingCiphertextFiles: string[];
  readonly ciphertextDetected: boolean;
  readonly recoverySupported: boolean;

  constructor(options: KeyUnavailableErrorOptions) {
    const existing = [...options.existingCiphertextFiles];
    super(
      options.message ?? buildKeyUnavailableMessage(options.reason, options.dataDir, existing),
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "KeyUnavailableError";
    this.reason = options.reason;
    this.dataDir = options.dataDir;
    this.existingCiphertextFiles = existing;
    this.ciphertextDetected = existing.length > 0;
    this.recoverySupported = options.recoverySupported ?? true;
  }
}

export interface KeyAvailabilityStatus {
  available: boolean;
  reason: KeyUnavailableReason | null;
  mode: "passphrase" | "raw-key" | "os-keyring" | "unavailable";
  dataDir: string;
  existingCiphertextFiles: string[];
  ciphertextDetected: boolean;
  recoverySupported: boolean;
  message: string | null;
}

const SEALED_SQLITE_CHECKS: readonly { table: string; sql: string }[] = [
  {
    table: "turns",
    sql: "SELECT 1 AS hit FROM turns WHERE said LIKE 'enc:v1:%' OR reply LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "memory_facts",
    sql: "SELECT 1 AS hit FROM memory_facts WHERE text LIKE 'enc:v1:%' OR subject LIKE 'enc:v1:%' OR field LIKE 'enc:v1:%' OR value LIKE 'enc:v1:%' OR quarantine_reason LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "memory_edges",
    sql: "SELECT 1 AS hit FROM memory_edges WHERE source_entity LIKE 'enc:v1:%' OR relation LIKE 'enc:v1:%' OR target_entity LIKE 'enc:v1:%' OR namespace LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "owner_rules",
    sql: "SELECT 1 AS hit FROM owner_rules WHERE text LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "episodes",
    sql: "SELECT 1 AS hit FROM episodes WHERE summary LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "episode_contexts",
    sql: "SELECT 1 AS hit FROM episode_contexts WHERE window_title LIKE 'enc:v1:%' OR file_uri LIKE 'enc:v1:%' OR calendar_event LIKE 'enc:v1:%' OR participants_json LIKE 'enc:v1:%' OR transcript_excerpt LIKE 'enc:v1:%' OR url LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "connector_items",
    sql: "SELECT 1 AS hit FROM connector_items WHERE source_uri LIKE 'enc:v1:%' OR title LIKE 'enc:v1:%' OR text LIKE 'enc:v1:%' OR tags_json LIKE 'enc:v1:%' OR metadata_json LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "screen_timeline",
    sql: "SELECT 1 AS hit FROM screen_timeline WHERE app LIKE 'enc:v1:%' OR title LIKE 'enc:v1:%' OR url LIKE 'enc:v1:%' OR path LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "actions",
    sql: "SELECT 1 AS hit FROM actions WHERE detail LIKE 'enc:v1:%' LIMIT 1",
  },
];

function isBase64Byte(b: number): boolean {
  return (
    (b >= 0x41 && b <= 0x5a) || // A-Z
    (b >= 0x61 && b <= 0x7a) || // a-z
    (b >= 0x30 && b <= 0x39) || // 0-9
    b === 0x2b || // +
    b === 0x2f || // /
    b === 0x3d // =
  );
}

function checkSqliteSymlinkError(dbPath: string): Error | null {
  const targets: readonly [string, string][] = [
    [dbPath, "SQLite database"],
    [`${dbPath}-wal`, "WAL file"],
    [`${dbPath}-shm`, "SHM file"],
  ];
  for (const [candidate, label] of targets) {
    try {
      const st = lstatSync(candidate);
      if (st.isSymbolicLink()) {
        return new Error(`Refused symlink ${label} "${basename(candidate)}".`);
      }
      if (!st.isFile()) {
        return new Error(`Refused non-regular ${label} "${basename(candidate)}".`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return error instanceof Error ? error : new Error(String(error));
      }
    }
  }
  return null;
}

/**
 * Sealed files whose owner copes with a damaged copy itself, by refusing only its own
 * feature with a way to reset it, so one that does not open does not stop the start:
 * `mcp-tools.lock.enc` (`McpLockfileStore`, reset with `astra mcp reset-pins --yes`), and
 * `config-rejected.enc` (`SealedConfigFile`: settings files that were not valid, kept to be
 * looked at; one that does not open is moved aside at the start, and nothing runs on it).
 */
export const SELF_CHECKED_SEALED_FILES: ReadonlySet<string> = new Set([
  "mcp-tools.lock.enc",
  "config-rejected.enc",
]);

/**
 * The segments of her logs (`SealedLog`: the record of each reply, the examples set aside for
 * training), which are read around a damaged one, naming it; and the note of which plain files
 * are hers (`sealedSince.ts`), without which no plain file is taken for hers.
 */
const SELF_CHECKED_SEALED_NAME =
  /^(?:(?:traces|training-pairs|training-sft)(?:-\d{10})?|sealed-since)\.enc$/;

/**
 * Whether `name` is a sealed file whose owner copes with a damaged copy itself, so one that
 * does not open stops neither her start nor a key change: `SELF_CHECKED_SEALED_FILES`, her
 * logs' segments and the note of which plain files are hers (`SELF_CHECKED_SEALED_NAME`).
 */
export function isSelfCheckedSealedFile(name: string): boolean {
  return SELF_CHECKED_SEALED_FILES.has(name) || SELF_CHECKED_SEALED_NAME.test(name);
}

/**
 * What each of them is called when the user is told it no longer opens, and how it is started
 * over. A backup that leaves one out and a key change that sets one aside say the same thing.
 */
const SELF_CHECKED_RESET_WORDING: Readonly<Record<string, { what: string; reset: string }>> = {
  "mcp-tools.lock.enc": {
    what: "The MCP tool pins",
    reset:
      "Start them over with astra mcp reset-pins --yes. Each MCP server's tools are then pinned as " +
      "they are when it next connects, so check your servers are the ones you expect first.",
  },
};

/** What the user is told about a self-checked file that no longer opens and was `handled`. */
export function selfCheckedFileNotice(name: string, handled: string): string {
  const wording = SELF_CHECKED_RESET_WORDING[name];
  return wording
    ? `${wording.what} no longer open, so they were ${handled}. ${wording.reset}`
    : `"${name}" no longer opens, so it was ${handled}.`;
}

/** A sealed file that did not open at a key change, and what the user is told about it. */
export interface SetAsideSealedFile {
  name: string;
  /** The name the damaged file is kept under, beside the note that took its place. */
  keptAs: string;
  why: string;
}

/**
 * The note left in a self-checked file's place when a key change set it aside. It is not an
 * envelope, so its owner still finds a file that does not open and refuses its feature until
 * the user resets it; a missing file would instead be started over without being asked. It
 * is readable, so it holds names only: which file, and the random name it is kept under. What
 * the user is told is made from those when it is shown (`setAsideWhy`).
 */
interface SetAsideNote {
  setAside: true;
  name: string;
  keptAs: string;
}

/** The keys a note written by this version has, and no others. */
const SET_ASIDE_NOTE_KEYS = ["keptAs", "name", "setAside"] as const;

function readSetAsideNote(parsed: unknown): SetAsideNote | null {
  if (
    !isRecord(parsed) ||
    parsed["setAside"] !== true ||
    typeof parsed["name"] !== "string" ||
    typeof parsed["keptAs"] !== "string"
  ) {
    return null;
  }
  // An older version also kept its sentence (`why`) and when (`at`): neither is read, and
  // the next unlocked start rewrites such a note to names only (`dropOldClockTimes`).
  return { setAside: true, name: parsed["name"], keptAs: parsed["keptAs"] };
}

/** Whether a note holds more than this version writes (an older version's sentence or time). */
function setAsideNoteHasMore(parsed: unknown): boolean {
  return (
    isRecord(parsed) &&
    Object.keys(parsed).some((key) => !(SET_ASIDE_NOTE_KEYS as readonly string[]).includes(key))
  );
}

/** The note that takes a self-checked file's place once it is kept aside as `keptAs`. */
function setAsideNoteFor(name: string, keptAs: string): SetAsideNote {
  return { setAside: true, name, keptAs };
}

/** What the user is told about `name`, kept aside as `keptAs`: made when shown, never kept. */
function setAsideWhy(name: string, keptAs: string): string {
  return selfCheckedFileNotice(name, `set aside as "${keptAs}"`);
}

function isSetAsideNoteText(raw: string): boolean {
  try {
    return readSetAsideNote(JSON.parse(raw)) !== null;
  } catch {
    return false;
  }
}

/** A copy a sealed file's owner kept aside when it did not open: never one of hers again. */
const KEPT_ASIDE_NAME = /\.unopened-[0-9a-f]+$/;

function assertNoSymlinkFilesInDataDir(dataDir: string): void {
  if (!existsSync(dataDir)) return;
  try {
    const entries = readdirSync(dataDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.endsWith(".tmp")) continue;
      const targetPath = join(dataDir, entry.name);
      let st: Stats;
      try {
        st = lstatSync(targetPath);
      } catch {
        // Gone since the folder was read (a file another of her programs was making beside its
        // name, say), or not to be looked at: passed over, and the rest still checked. Ending the
        // whole check here left every name after it unchecked.
        continue;
      }
      if (entry.name.endsWith(".enc") || entry.name === RECOVERY_ENVELOPE_FILE) {
        if (st.isSymbolicLink()) {
          throw new Error(`Refused symlink target "${entry.name}".`);
        }
        if (!st.isFile()) {
          throw new Error(`Refused non-regular file "${entry.name}".`);
        }
      } else if (!st.isDirectory() && !st.isFile() && !st.isSymbolicLink() && !st.isSocket()) {
        throw new Error(`Refused non-regular file "${entry.name}".`);
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Refused ")) {
      throw error;
    }
    // Non-directory or unreadable; let normal callers handle.
  }
  const sqliteSymErr = checkSqliteSymlinkError(join(dataDir, "her.db"));
  if (sqliteSymErr) {
    throw sqliteSymErr;
  }
}

function extractSealedEnvelopesFromWal(
  walPath: string,
): { rawJson: string; context?: string }[] {
  let buf: Buffer;
  try {
    const st = lstatSync(walPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0) return [];
    buf = readFileNoFollowSync(walPath);
  } catch {
    return [];
  }

  const prefix = Buffer.from(SEALED_FIELD_PREFIX, "utf8");
  const found: { rawJson: string; context?: string }[] = [];
  let searchFrom = 0;

  while (searchFrom < buf.length) {
    const idx = buf.indexOf(prefix, searchFrom);
    if (idx === -1) break;
    const start = idx + prefix.length;
    searchFrom = start;

    let pos = start;
    const decodedChunks: Buffer[] = [];
    let totalDecodedBytes = 0;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closedAt = -1;
    let invalid = false;
    const maxEnd = Math.min(buf.length, start + 1024 * 1024);

    while (pos + 4 <= maxEnd) {
      const b0 = buf[pos] ?? -1;
      const b1 = buf[pos + 1] ?? -1;
      const b2 = buf[pos + 2] ?? -1;
      const b3 = buf[pos + 3] ?? -1;
      if (!isBase64Byte(b0) || !isBase64Byte(b1) || !isBase64Byte(b2) || !isBase64Byte(b3)) {
        break;
      }
      const chunkStr = buf.subarray(pos, pos + 4).toString("ascii");
      const chunkBytes = Buffer.from(chunkStr, "base64");
      if (pos === start && chunkBytes[0] !== 0x7b) {
        invalid = true;
        break;
      }
      const baseByteLen = totalDecodedBytes;
      decodedChunks.push(chunkBytes);
      totalDecodedBytes += chunkBytes.length;

      for (let i = 0; i < chunkBytes.length; i += 1) {
        const b = chunkBytes[i] ?? -1;
        if (escaped) {
          escaped = false;
          continue;
        }
        if (inString) {
          if (b === 0x5c) {
            escaped = true;
          } else if (b === 0x22) {
            inString = false;
          }
          continue;
        }
        if (b === 0x22) {
          inString = true;
        } else if (b === 0x7b) {
          depth += 1;
        } else if (b === 0x7d) {
          depth -= 1;
          if (depth === 0) {
            closedAt = baseByteLen + i + 1;
            break;
          }
          if (depth < 0) {
            invalid = true;
            break;
          }
        }
      }

      pos += 4;
      if (invalid || closedAt !== -1 || chunkStr.includes("=")) {
        break;
      }
    }

    if (!invalid && closedAt !== -1) {
      const rawJson = Buffer.concat(decodedChunks).subarray(0, closedAt).toString("utf8");
      try {
        const env = parseEnvelope(rawJson);
        found.push({ rawJson, ...(env.context ? { context: env.context } : {}) });
        searchFrom = pos;
      } catch {
        // Not a valid sealed envelope; keep scanning.
      }
    }
  }

  return found;
}

function walContainsSealedMarker(walPath: string): boolean {
  try {
    const st = lstatSync(walPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0) return false;
    const buf = readFileNoFollowSync(walPath);
    return buf.includes(Buffer.from(SEALED_FIELD_PREFIX, "utf8"));
  } catch {
    return false;
  }
}

function hasSqliteWalHeader(walPath: string): boolean {
  try {
    const st = lstatSync(walPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const buf = readFileNoFollowSync(walPath);
    if (buf.length < 4) return false;
    const magic = buf.readUInt32BE(0);
    return magic === 0x377f0682 || magic === 0x377f0683;
  } catch {
    return false;
  }
}

function withSqliteProbeHandle<T>(
  dbPath: string,
  fn: (db: DatabaseSync) => T,
):
  | { ok: true; value: T; hadWal: boolean; empty: boolean }
  | { ok: false; error: unknown; hadWal: boolean; empty: boolean; symlinkRefused?: boolean } {
  let stSize: number;
  try {
    const st = lstatSync(dbPath);
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        error: new Error(`Refused symlink SQLite database "${basename(dbPath)}".`),
        hadWal: false,
        empty: false,
        symlinkRefused: true,
      };
    }
    if (!st.isFile()) {
      return {
        ok: false,
        error: new Error(`Refused non-regular SQLite database "${basename(dbPath)}".`),
        hadWal: false,
        empty: false,
        symlinkRefused: true,
      };
    }
    stSize = st.size;
  } catch (error) {
    const sidecarSymErr = checkSqliteSymlinkError(dbPath);
    if (sidecarSymErr) {
      let walPresent: boolean;
      try {
        const wst = lstatSync(`${dbPath}-wal`);
        walPresent = wst.isSymbolicLink() || !wst.isFile();
      } catch {
        walPresent = false;
      }
      return {
        ok: false,
        error: sidecarSymErr,
        hadWal: walPresent,
        empty: false,
        symlinkRefused: true,
      };
    }
    return { ok: false, error, hadWal: false, empty: true };
  }

  const walPath = `${dbPath}-wal`;
  let walSize: number;
  try {
    const walSt = lstatSync(walPath);
    if (walSt.isSymbolicLink()) {
      return {
        ok: false,
        error: new Error(`Refused symlink WAL file "${basename(walPath)}".`),
        hadWal: true,
        empty: false,
        symlinkRefused: true,
      };
    }
    if (!walSt.isFile()) {
      return {
        ok: false,
        error: new Error(`Refused non-regular WAL file "${basename(walPath)}".`),
        hadWal: true,
        empty: false,
        symlinkRefused: true,
      };
    }
    walSize = walSt.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { ok: false, error, hadWal: true, empty: false };
    }
    walSize = 0;
  }

  const shmPath = `${dbPath}-shm`;
  try {
    const shmSt = lstatSync(shmPath);
    if (shmSt.isSymbolicLink()) {
      return {
        ok: false,
        error: new Error(`Refused symlink SHM file "${basename(shmPath)}".`),
        hadWal: walSize > 0,
        empty: false,
        symlinkRefused: true,
      };
    }
    if (!shmSt.isFile()) {
      return {
        ok: false,
        error: new Error(`Refused non-regular SHM file "${basename(shmPath)}".`),
        hadWal: walSize > 0,
        empty: false,
        symlinkRefused: true,
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { ok: false, error, hadWal: walSize > 0, empty: false };
    }
  }

  if (stSize === 0 && walSize === 0) {
    return {
      ok: false,
      error: new Error("SQLite database is empty."),
      hadWal: false,
      empty: true,
    };
  }

  if (walSize === 0) {
    // No WAL to replay: always use ?immutable=1 so read-only probing never creates -wal/-shm.
    const target = `${pathToFileURL(dbPath).href}?immutable=1`;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(target, { readOnly: true });
      return { ok: true, value: fn(db), hadWal: false, empty: false };
    } catch (error) {
      return { ok: false, error, hadWal: false, empty: false };
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close errors during read-only probe
      }
    }
  }

  // Non-empty her.db-wal: copy her.db + her.db-wal into an ephemeral 0o700 temp directory
  // so SQLite replays overflow pages & UTF-8 rows natively without creating her.db-shm in dataDir.
  let probeDir: string | null = null;
  let db: DatabaseSync | null = null;
  try {
    probeDir = mkdtempSync(join(tmpdir(), "astra-wal-probe-"));
    chmodSync(probeDir, 0o700);
    const tmpDbPath = join(probeDir, "her.db");
    const tmpWalPath = `${tmpDbPath}-wal`;
    copyFileSync(dbPath, tmpDbPath);
    copyFileSync(walPath, tmpWalPath);
    db = new DatabaseSync(tmpDbPath);
    return { ok: true, value: fn(db), hadWal: true, empty: false };
  } catch (error) {
    return { ok: false, error, hadWal: true, empty: false };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors during temp WAL probe
    }
    if (probeDir) {
      try {
        rmSync(probeDir, { recursive: true, force: true });
      } catch {
        // ignore temp dir cleanup errors
      }
    }
  }
}

function hasSealedRowsInSqlite(dbPath: string): boolean {
  if (checkSqliteSymlinkError(dbPath)) return false;
  if (!existsSync(dbPath)) return false;
  const walPath = `${dbPath}-wal`;
  const probe = withSqliteProbeHandle(dbPath, (db) => {
    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as { name?: unknown }[]
      )
        .map((row) => (typeof row.name === "string" ? row.name : ""))
        .filter(Boolean),
    );
    for (const check of SEALED_SQLITE_CHECKS) {
      if (!tables.has(check.table)) continue;
      if (db.prepare(check.sql).get() !== undefined) {
        return true;
      }
    }
    return false;
  });

  if (probe.empty || (!probe.ok && probe.symlinkRefused)) return false;
  if (probe.ok && probe.value) return true;
  if (probe.hadWal) {
    if (!probe.ok) {
      return extractSealedEnvelopesFromWal(walPath).length > 0 || walContainsSealedMarker(walPath);
    }
    if (!hasSqliteWalHeader(walPath)) {
      return extractSealedEnvelopesFromWal(walPath).length > 0 || walContainsSealedMarker(walPath);
    }
  }
  return false;
}

/**
 * Scans `dataDir` read-only for existing encrypted artifacts (`memory.enc`, `conversations.enc`,
 * any `*.enc` envelope files, and `enc:v1:` sealed rows in `her.db`) without mutating files
 * or creating WAL/SHM sidecars.
 */
export function detectExistingCiphertextSync(dataDir: string): string[] {
  if (!dataDir || typeof dataDir !== "string" || dataDir.trim() === "") return [];
  const resolvedDir = resolve(dataDir);
  if (!existsSync(resolvedDir)) return [];

  const found: string[] = [];
  try {
    const entries = readdirSync(resolvedDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".tmp")) continue;
      if (entry.name.endsWith(".enc")) {
        found.push(entry.name);
      }
    }
  } catch {
    // Non-directory or unreadable; fall through cleanly.
  }

  const dbPath = join(resolvedDir, "her.db");
  if (existsSync(dbPath) && hasSealedRowsInSqlite(dbPath)) {
    found.push("her.db");
  }

  return found.sort();
}

export interface EncryptedEnvelope {
  version: 1;
  alg: "aes-256-gcm";
  kdf: "scrypt" | "hkdf";
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  context?: string;
}

export interface KeyringSecretBackend {
  getSecret(keyId: string): Buffer | null;
  setSecret(keyId: string, secret: Buffer): void;
}

export interface EncryptedStoreOptions {
  dataDir: string;
  passphrase?: string;
  key?: Uint8Array;
  keyFileName?: string;
  secretBackend?: LocalSecretBackendProbe;
  keyring?: KeyringSecretBackend;
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

function weekdayToken(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return WEEKDAYS[new Date(ms).getUTCDay()] ?? "";
}

function parseStringArrayJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEnvelope(raw: EncryptedEnvelope | string): EncryptedEnvelope {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new Error("Invalid encrypted envelope: malformed JSON.");
    }
  }
  if (!isRecord(obj)) {
    throw new Error("Invalid encrypted envelope: expected object.");
  }
  if (obj["version"] !== 1 || obj["alg"] !== "aes-256-gcm") {
    throw new Error("Unsupported encrypted envelope version or algorithm.");
  }
  const kdf = obj["kdf"];
  if (kdf !== "scrypt" && kdf !== "hkdf") {
    throw new Error("Unsupported encrypted envelope KDF.");
  }
  for (const field of ["salt", "iv", "tag"] as const) {
    if (typeof obj[field] !== "string" || obj[field].length === 0) {
      throw new Error(`Invalid encrypted envelope: missing "${field}".`);
    }
  }
  if (typeof obj["ciphertext"] !== "string") {
    throw new Error('Invalid encrypted envelope: missing "ciphertext".');
  }
  return {
    version: 1,
    alg: "aes-256-gcm",
    kdf,
    salt: obj["salt"] as string,
    iv: obj["iv"] as string,
    tag: obj["tag"] as string,
    ciphertext: obj["ciphertext"] as string,
    ...(typeof obj["context"] === "string" ? { context: obj["context"] } : {}),
  };
}

function validateRelativeName(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    trimmed.includes("..") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    basename(trimmed) !== trimmed
  ) {
    throw new Error(`Unsafe encrypted store entry name "${name}".`);
  }
  return trimmed;
}

function assertNotSymlinkSync(path: string): void {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink target "${basename(path)}".`);
    }
    if (!st.isFile()) {
      throw new Error(`Refused non-regular file "${basename(path)}".`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export async function readFileNoFollow(filePath: string): Promise<Buffer> {
  const st = await lstat(filePath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refused symlink target "${basename(filePath)}".`);
  }
  if (!st.isFile()) {
    throw new Error(`Refused non-regular file "${basename(filePath)}".`);
  }
  const nonBlock = fsConstants.O_NONBLOCK ?? 0;
  const handle = await openNoFollow(filePath, fsConstants.O_RDONLY | nonBlock);
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      throw new Error(`Refused non-regular file "${basename(filePath)}".`);
    }
    return await handle.readFile();
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export function readFileNoFollowSync(filePath: string): Buffer {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refused symlink target "${basename(filePath)}".`);
  }
  if (!st.isFile()) {
    throw new Error(`Refused non-regular file "${basename(filePath)}".`);
  }
  const nonBlock = fsConstants.O_NONBLOCK ?? 0;
  const fd = openNoFollowSync(filePath, fsConstants.O_RDONLY | nonBlock);
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new Error(`Refused non-regular file "${basename(filePath)}".`);
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Replaces `targetPath` (in her data folder `dir`) with `bytes`, mode 0600, so that it holds
 * the old bytes or all of the new ones after a crash or a power cut, and the new ones once this
 * returns (`writeFileDurablySync`).
 */
function writeAtomicPrivateFileSync(dir: string, targetPath: string, bytes: Buffer): void {
  assertDataDirWritable(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlinkSync(targetPath);
  writeFileDurablySync(targetPath, bytes);
}

/**
 * Writes `bytes` to `targetPath` only if nothing is there yet; returns false when something
 * is. The bytes go to a temporary file (mode 0600), flushed to the disk, that is hard-linked
 * into place: `link()` refuses an existing target, and the file appears complete or not at
 * all. The folder is flushed once it is there, so it stays there.
 */
function createPrivateFileExclusiveSync(dir: string, targetPath: string, bytes: Buffer): boolean {
  assertDataDirWritable(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlinkSync(targetPath);
  const tmpPath = tempPathBeside(targetPath);
  try {
    writeFlushedFileSync(tmpPath, bytes);
    try {
      linkSync(tmpPath, targetPath);
      syncFolderSync(dir);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      if (!meansNoHardLinks(error)) throw error;
    }
    // No hard links on this filesystem: the whole file is renamed into place, which shows it
    // complete or not at all, but would replace one already there. So only the one maker
    // holding `<name>.creating` puts it there, and only if there is none yet.
    return renameIntoPlaceOnceSync(tmpPath, targetPath);
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

/**
 * A `.creating` lock this old with nothing at its name was left by a maker that stopped: one
 * that holds it does so only for a look and a rename. Taken over sooner, after
 * `CREATING_LOCK_GONE_MS`, when the maker it names is gone; a maker in another sandbox looks
 * gone, so that much time is asked for even then.
 */
const CREATING_LOCK_STALE_MS = 60 * 1000;
const CREATING_LOCK_GONE_MS = 2 * 1000;
const CREATING_LOCK_POLL_MS = 20;

/** Blocks this thread for `ms` (a maker holds its `.creating` lock only for a rename). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The `{pid, token}` a `.creating` lock holds, or null when it cannot be read (yet). */
function creatingLockHolder(lockPath: string): { pid: number; token: string } | null {
  try {
    const parsed: unknown = JSON.parse(readFileNoFollowSync(lockPath).toString("utf8"));
    if (
      isRecord(parsed) &&
      typeof parsed["pid"] === "number" &&
      typeof parsed["token"] === "string"
    ) {
      return { pid: parsed["pid"], token: parsed["token"] };
    }
  } catch {
    // Gone, or being written this moment.
  }
  return null;
}

/**
 * Removes the `.creating` lock judged abandoned (`held`, holding `holder`), and no other: it is
 * moved aside first and looked at there, since another maker may have taken it over since.
 * One moved by mistake is put back (a lock taken in that moment then loses to it, and its
 * maker looks again before it puts anything in place).
 */
function takeOverCreatingLock(
  lockPath: string,
  held: Stats,
  holder: { token: string } | null,
): void {
  const aside = `${lockPath}.${randomBytes(8).toString("hex")}.stale`;
  try {
    renameSync(lockPath, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const moved = lstatSync(aside, { throwIfNoEntry: false });
  const same =
    moved !== undefined &&
    (holder !== null
      ? creatingLockHolder(aside)?.token === holder.token
      : moved.ino === held.ino && moved.mtimeMs === held.mtimeMs && moved.size === held.size);
  if (same) rmSync(aside, { force: true });
  else renameSync(aside, lockPath);
}

/**
 * Renames the complete file `tmpPath` to `targetPath` unless something is there already;
 * returns whether it did. Done holding `<target>.creating` (made with O_EXCL, holding a
 * process number and a random token), so of two makers at once only one renames and the
 * other finds its file; the one holding it looks again that the lock is still its own just
 * before it renames. A crash while it is held leaves that lock and never part of a file: the
 * next maker takes it over (see `CREATING_LOCK_STALE_MS`).
 */
function renameIntoPlaceOnceSync(tmpPath: string, targetPath: string): boolean {
  const lockPath = `${targetPath}.creating`;
  const token = randomBytes(16).toString("hex");
  const deadline = Date.now() + 2 * CREATING_LOCK_STALE_MS;
  for (;;) {
    // Another maker's file is whole at the name once it is there.
    if (lstatSync(targetPath, { throwIfNoEntry: false })) return false;
    let fd: number | null = null;
    try {
      fd = openNoFollowSync(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        0o600,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (fd !== null) {
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token }));
      } finally {
        closeSync(fd);
      }
      const stillOurs = (): boolean => creatingLockHolder(lockPath)?.token === token;
      try {
        if (stillOurs() && !lstatSync(targetPath, { throwIfNoEntry: false })) {
          // The same rename (nothing is at the name), tried again while Windows refuses it for
          // a moment because something has the new file open (a virus scan of it, say).
          renameReplacingSync(tmpPath, targetPath);
          syncFolderSync(dirname(targetPath));
          return true;
        }
      } finally {
        if (stillOurs()) rmSync(lockPath, { force: true });
      }
      // Taken over while this one held it: looked at again from the start.
      continue;
    }
    const held = lstatSync(lockPath, { throwIfNoEntry: false });
    if (!held) continue;
    if (!held.isFile()) {
      throw new Error(`Refused non-regular lock file "${basename(lockPath)}".`);
    }
    const holder = creatingLockHolder(lockPath);
    const age = Date.now() - held.mtimeMs;
    if (
      age > CREATING_LOCK_STALE_MS ||
      (age > CREATING_LOCK_GONE_MS && holder !== null && !processIsAlive(holder.pid))
    ) {
      takeOverCreatingLock(lockPath, held, holder);
      continue;
    }
    if (Date.now() > deadline) {
      throw Object.assign(
        new Error(
          `Another Astra Navi process is making "${basename(targetPath)}" and has not finished. Start again.`,
        ),
        { code: "ECREATINGBUSY" },
      );
    }
    sleepSync(CREATING_LOCK_POLL_MS);
  }
}

interface StoreRotationSnapshot {
  store: HerStore;
  turns: { id: number; said: string; reply: string }[];
  facts: {
    id: string;
    subject: string;
    field: string;
    value: string;
    text: string;
    quarantineReason: string | null;
    active: boolean;
  }[];
  edges: {
    id: string;
    sourceEntity: string;
    relation: string;
    targetEntity: string;
    namespace: string;
  }[];
  ownerRules: { id: string; text: string }[];
  episodes: { id: number; at: string; activeApp: string; summary: string }[];
  episodeContexts: {
    episodeId: number;
    windowTitle: string;
    fileUri: string;
    calendarEvent: string;
    participantsJson: string;
    transcriptExcerpt: string;
    url: string;
  }[];
  connectorItems: {
    id: string;
    sourceUri: string;
    title: string;
    text: string;
    tagsJson: string;
    metadataJson: string;
  }[];
  screenTimeline: {
    id: number;
    app: string;
    title: string;
    url: string;
    path: string;
  }[];
  actions: { id: number; detail: string }[];
  /** Columns sealed in `sealedColumns.ts` (episode apps, action tools, orders, games, vectors). */
  extra?: ExtraColumnsSnapshot;
}

/**
 * Authenticated AES-256-GCM at-rest store for Astra Navi memory, conversations,
 * and backups. Every record is sealed under one random data key (`hkdfSync` per record).
 * The data key lives in the OS keyring, or is wrapped by the user's passphrase in
 * `key-slots.json` (one `scryptSync` per process), and is also wrapped by a recovery key
 * that is shown to the user once. Fails closed without creating sibling plaintext key files.
 */
export class EncryptedStore {
  readonly dataDir: string;
  readonly secretBackendResolution: LocalSecretBackendResolution;
  /** Whether this store has written a sealed file yet (`beforeSealedWrite`). */
  private wroteSealedFile = false;

  private passphrase: string | null = null;
  private rawMasterKey: Buffer | null = null;
  private readonly keyFileName: string;
  private readonly keyring?: KeyringSecretBackend;
  private readonly hasExplicitSecretBackendProbe: boolean;
  private readonly scryptCache = new Map<string, Buffer>();
  private readonly attachedStores = new Set<HerStore>();
  private blindKeyCache: Buffer | null = null;
  private fieldSalt: Buffer | null = null;
  /**
   * Passphrase stores from before key slots (and portable `.anprof` staging) seal every
   * envelope with its own scrypt salt. Set once that has been established for this dataDir.
   */
  private legacyPassphrase = false;
  /** `undefined` until read; `null` when the data dir has no key slots. */
  private keySlotsCache: KeySlotsFile | null | undefined = undefined;
  /** The recovery key this process created and has not yet seen acknowledged. Memory only. */
  private pendingRecoverySecret: Buffer | null = null;
  /**
   * While a key change is unfinished (`keyChange` in the key slots): the data key it changes
   * from, which opens what is not re-sealed yet. Everything new is sealed with the new key.
   */
  private previousMasterKey: Buffer | null = null;
  /** Whether the key in hand has been looked at against an unfinished key change. */
  private keyChangeLooked = false;
  /** Made with the data key itself (a recovery, a staging copy): there is nowhere to read it again. */
  private readonly keyHandedIn: boolean;

  constructor(options: EncryptedStoreOptions) {
    if (!options.dataDir || typeof options.dataDir !== "string" || options.dataDir.trim() === "") {
      throw new Error("EncryptedStore requires a non-empty dataDir.");
    }
    this.dataDir = resolve(options.dataDir);

    if (options.passphrase !== undefined) {
      if (typeof options.passphrase !== "string" || options.passphrase.trim().length === 0) {
        throw new KeyUnavailableError({
          reason: "passphrase_required",
          dataDir: this.dataDir,
          existingCiphertextFiles: detectExistingCiphertextSync(this.dataDir),
          message: "EncryptedStore passphrase cannot be empty or whitespace-only.",
        });
      }
      this.passphrase = options.passphrase;
    }

    if (options.key !== undefined) {
      if (options.key.length !== KEY_LENGTH) {
        throw new Error(`EncryptedStore key must be exactly ${KEY_LENGTH} bytes.`);
      }
      this.rawMasterKey = Buffer.from(options.key);
    }
    this.keyHandedIn = options.key !== undefined;

    this.keyFileName = validateRelativeName(options.keyFileName ?? DEFAULT_KEY_SLOT);
    this.keyring = options.keyring;
    this.hasExplicitSecretBackendProbe = options.secretBackend !== undefined;
    this.secretBackendResolution = resolveLocalSecretBackend(
      options.secretBackend ?? {
        platform: process.platform,
        safeStorageAvailable: Boolean(options.keyring),
        hasSecretService: Boolean(options.keyring),
      },
    );
  }

  /** Path-bound keyring id used before key slots existed; still looked up for old stores. */
  private legacyKeyringId(): string {
    return `astranavi:${this.dataDir}:${this.keyFileName}`;
  }

  private storeKeyringId(storeId: string): string {
    return `astranavi:store:${storeId}:${this.keyFileName}`;
  }

  /**
   * The keyring id follows the data dir's random store id, so a data dir that is moved or
   * restored to another path on the same machine still finds its key.
   */
  private keyringId(): string {
    const slots = this.peekKeySlots();
    return slots ? this.storeKeyringId(slots.storeId) : this.legacyKeyringId();
  }

  getKeyringId(): string {
    return this.keyringId();
  }

  private peekKeySlots(fresh = false): KeySlotsFile | null {
    if (fresh || this.keySlotsCache === undefined) {
      this.keySlotsCache = readKeySlotsSync(this.dataDir);
    }
    return this.keySlotsCache;
  }

  private writeKeySlots(slots: KeySlotsFile): void {
    assertNoSymlinkFilesInDataDir(this.dataDir);
    writeAtomicPrivateFileSync(
      this.dataDir,
      join(this.dataDir, KEY_SLOTS_FILE),
      encodeKeySlots(slots),
    );
    this.keySlotsCache = slots;
  }

  /**
   * Creates the key slots file only if there is none yet (first run). Returns false when
   * another process created it first, so the caller adopts that one instead of sealing data
   * under a key whose slots were replaced.
   */
  private createKeySlotsExclusive(slots: KeySlotsFile): boolean {
    assertDataDirWritable(this.dataDir);
    assertNoSymlinkFilesInDataDir(this.dataDir);
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const target = join(this.dataDir, KEY_SLOTS_FILE);
    const bytes = encodeKeySlots(slots);
    const tmpPath = tempPathBeside(target);
    // On the disk before it has a name: the slots appear whole, or not at all, even after a
    // power cut (the folder is flushed once they are there).
    writeFlushedFileSync(tmpPath, bytes);
    try {
      // link() refuses an existing target, and the file appears complete or not at all.
      linkSync(tmpPath, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      if (!meansNoHardLinks(error)) throw error;
      // No hard links on this filesystem: exclusive create of the file itself, flushed.
      try {
        writeFlushedFileSync(target, bytes);
      } catch (fallbackError) {
        if ((fallbackError as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw fallbackError;
      }
    } finally {
      rmSync(tmpPath, { force: true });
    }
    syncFolderSync(this.dataDir);
    this.keySlotsCache = slots;
    return true;
  }

  /**
   * Given the data key found (in the keyring, behind a slot, or handed in), returns the key to
   * seal with. While a key change is unfinished, that is the new key whichever of the two was
   * found, and the old one is kept to open what is not re-sealed yet (`previousMasterKey`).
   * A key that is neither of the change's comes back as it is, for the caller to judge.
   */
  private adoptUnfinishedKeyChange(found: Buffer): Buffer {
    this.keyChangeLooked = true;
    this.previousMasterKey = null;
    let slots: KeySlotsFile | null;
    try {
      slots = this.peekKeySlots();
    } catch (error) {
      // A key handed in is used as it is when the slots cannot be read (a recovery from a
      // damaged key-slots.json); a key found through the slots has read them already.
      if (this.keyHandedIn) return found;
      throw error;
    }
    const change = slots?.keyChange;
    if (!slots || !change || slots.keyCheck === undefined) return found;
    const isOld = keyMatchesCheckValue(found, slots.keyCheck, slots.storeId);
    const isNew = keyMatchesCheckValue(found, change.nextKeyCheck, slots.storeId);
    if (!isOld && !isNew) return found;
    let other: Buffer;
    try {
      other = isOld
        ? unwrapKeySlot(change.next, "next-key", slots.storeId, found)
        : unwrapKeySlot(change.previous, "previous-key", slots.storeId, found);
    } catch (error) {
      throw new Error(
        `The unfinished key change recorded in ${KEY_SLOTS_FILE} of "${this.dataDir}" is damaged: the key found does not open the other one. Nothing was changed.`,
        { cause: error },
      );
    }
    const otherCheck = isOld ? change.nextKeyCheck : slots.keyCheck;
    if (!keyMatchesCheckValue(other, otherCheck, slots.storeId)) {
      throw new Error(
        `The unfinished key change recorded in ${KEY_SLOTS_FILE} of "${this.dataDir}" is damaged: its two keys do not match their checks. Nothing was changed.`,
      );
    }
    this.previousMasterKey = isOld ? Buffer.from(found) : other;
    return isOld ? other : Buffer.from(found);
  }

  /**
   * The data key the passphrase and recovery slots wrap: while a key change is unfinished, the
   * old one (its journal opens the new one from it), otherwise the one in hand.
   */
  private slotsKey(): Buffer | null {
    return this.previousMasterKey ?? this.rawMasterKey;
  }

  /** Whether a key change was cut short and is not finished yet. */
  hasUnfinishedKeyChange(): boolean {
    try {
      return this.peekKeySlots(true)?.keyChange !== undefined;
    } catch {
      return false;
    }
  }

  private lookupKeyringSecret(keyring: KeyringSecretBackend): {
    secret: Buffer | null;
    viaLegacyId: boolean;
  } {
    const slots = this.peekKeySlots();
    if (slots) {
      const byStore = keyring.getSecret(this.storeKeyringId(slots.storeId));
      if (byStore && byStore.length === KEY_LENGTH) return { secret: byStore, viaLegacyId: false };
    }
    const legacy = keyring.getSecret(this.legacyKeyringId());
    if (legacy && legacy.length === KEY_LENGTH) return { secret: legacy, viaLegacyId: true };
    return { secret: null, viaLegacyId: false };
  }

  /** Fresh key slots for `master`, keeping the store id, with a new unacknowledged recovery slot. */
  private freshKeySlots(
    master: Buffer,
    storeId: string,
    passphrase: string | null,
  ): { slots: KeySlotsFile; recoverySecret: Buffer } {
    const recoverySecret = randomBytes(KEY_LENGTH);
    const slots: KeySlotsFile = {
      magic: KEY_SLOTS_MAGIC,
      version: 1,
      storeId,
      keyCheck: keyCheckFor(master, storeId),
      ...(passphrase !== null
        ? { passphrase: wrapKeySlot(master, "passphrase", storeId, passphrase) }
        : {}),
      recovery: {
        ...wrapKeySlot(master, "recovery", storeId, recoverySecret),
        acknowledged: false,
      },
    };
    return { slots, recoverySecret };
  }

  /**
   * After the data key was obtained from the OS keyring: gives an old store a location-free
   * store id, and replaces key slots that belong to an earlier key. Best effort: the store is
   * already unlocked, and the old keyring id keeps working if this cannot be written.
   */
  private reconcileKeySlotsForKeyring(master: Buffer, viaLegacyId: boolean): void {
    // Mid key change the slots hold both keys; finishing the change writes them anew.
    if (this.previousMasterKey !== null) return;
    try {
      const slots = this.peekKeySlots();
      if (slots && keyMatchesCheck(master, slots) && slots.keyCheck !== undefined) {
        if (!slots.recovery) {
          const recoverySecret = randomBytes(KEY_LENGTH);
          this.writeKeySlots({
            ...slots,
            recovery: {
              ...wrapKeySlot(master, "recovery", slots.storeId, recoverySecret),
              acknowledged: false,
            },
          });
          this.pendingRecoverySecret = recoverySecret;
        }
      } else {
        const { slots: next, recoverySecret } = this.freshKeySlots(
          master,
          slots?.storeId ?? newStoreId(),
          null,
        );
        this.writeKeySlots(next);
        this.pendingRecoverySecret = recoverySecret;
      }
      if (viaLegacyId && this.keyring) {
        const current = this.peekKeySlots();
        if (current)
          this.keyring.setSecret(this.storeKeyringId(current.storeId), Buffer.from(master));
      }
    } catch (error) {
      console.warn("[encrypted-store] could not update key slots:", error);
    }
  }

  private unlockWithPassphrase(passphrase: string): {
    mode: "scrypt" | "hkdf";
    secret: string | Buffer;
  } {
    if (this.legacyPassphrase) return { mode: "scrypt", secret: passphrase };
    const slots = this.peekKeySlots();
    let master: Buffer | null = null;
    if (slots?.passphrase) {
      try {
        master = unwrapKeySlot(slots.passphrase, "passphrase", slots.storeId, passphrase);
      } catch (error) {
        const existingCiphertextFiles = detectExistingCiphertextSync(this.dataDir);
        // Stale only when "Start fresh" moved the data they open aside with a copy of them,
        // and nothing is encrypted here since: a mistyped passphrase never replaces them.
        if (existingCiphertextFiles.length > 0 || !keySlotsWereQuarantined(this.dataDir)) {
          throw new KeyUnavailableError({
            reason: "passphrase_required",
            dataDir: this.dataDir,
            existingCiphertextFiles,
            message: `The passphrase does not unlock the encrypted data in "${this.dataDir}". Check ASTRA_NAVI_PASSPHRASE, or recover with your ANRK1 recovery key.`,
            cause: error,
          });
        }
        console.warn(
          `[encrypted-store] the data in "${this.dataDir}" was moved aside by "Start fresh" (its key slots went with it): setting up a new key for this passphrase.`,
        );
      }
    }
    if (slots && master === null && !slots.passphrase && slots.keyCheck !== undefined) {
      master = this.unlockKeyringDataWithPassphrase(passphrase, slots);
    }
    if (slots && master !== null) {
      this.rawMasterKey = this.adoptUnfinishedKeyChange(master);
      if (!slots.recovery && this.previousMasterKey === null) {
        try {
          const recoverySecret = randomBytes(KEY_LENGTH);
          this.writeKeySlots({
            ...slots,
            recovery: {
              ...wrapKeySlot(master, "recovery", slots.storeId, recoverySecret),
              acknowledged: false,
            },
          });
          this.pendingRecoverySecret = recoverySecret;
        } catch (error) {
          console.warn("[encrypted-store] could not create a recovery key slot:", error);
        }
      }
      // The key to seal with: mid key change, the new one, whichever the slot opened.
      return { mode: "hkdf", secret: this.rawMasterKey };
    }

    if (detectExistingCiphertextSync(this.dataDir).length > 0) {
      // Sealed before key slots existed: readable with per-envelope scrypt until
      // `upgradeLegacyKeyMaterial()` re-seals it under a wrapped data key.
      this.legacyPassphrase = true;
      return { mode: "scrypt", secret: passphrase };
    }

    assertNoSymlinkFilesInDataDir(this.dataDir);
    const generated = randomBytes(KEY_LENGTH);
    const { slots: next, recoverySecret } = this.freshKeySlots(
      generated,
      slots?.storeId ?? newStoreId(),
      passphrase,
    );
    if (slots) {
      this.writeKeySlots(next);
    } else if (!this.createKeySlotsExclusive(next)) {
      // Another process set this data dir up first: use its key.
      this.keySlotsCache = undefined;
      return this.unlockWithPassphrase(passphrase);
    }
    this.pendingRecoverySecret = recoverySecret;
    this.rawMasterKey = generated;
    return { mode: "hkdf", secret: generated };
  }

  /**
   * A passphrase given for data whose key slots hold no passphrase slot: its key is kept by the
   * OS keyring and the recovery key. The passphrase opens it when it is the recovery passphrase
   * set for it in Settings (`recovery-envelope.json`). Otherwise this says plainly that the data
   * has no passphrase, and tries nothing else. Null only when "Start fresh" moved the data these
   * slots open away with a copy of them (the passphrase then sets up a new key, as it would in a
   * new folder).
   */
  private unlockKeyringDataWithPassphrase(passphrase: string, slots: KeySlotsFile): Buffer | null {
    const existingCiphertextFiles = detectExistingCiphertextSync(this.dataDir);
    let envelope: string | null = null;
    try {
      envelope = readFileNoFollowSync(join(this.dataDir, RECOVERY_ENVELOPE_FILE)).toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (envelope !== null) {
      let key: Buffer;
      try {
        key = unsealRecoveryEnvelopePayload(envelope, passphrase);
      } catch (error) {
        throw new KeyUnavailableError({
          reason: "passphrase_required",
          dataDir: this.dataDir,
          existingCiphertextFiles,
          message: `ASTRA_NAVI_PASSPHRASE does not open the data in "${this.dataDir}": the data has no passphrase of its own (its key is kept by the OS keyring), and this is not its recovery passphrase. Check it, unset it to open the data with the OS keyring, or use your recovery key: astra recovery-key use. Nothing was changed.`,
          cause: error,
        });
      }
      const change = slots.keyChange;
      if (
        !keyMatchesCheck(key, slots) &&
        !(change && keyMatchesCheckValue(key, change.nextKeyCheck, slots.storeId))
      ) {
        throw new KeyUnavailableError({
          reason: "passphrase_required",
          dataDir: this.dataDir,
          existingCiphertextFiles,
          message: `The recovery passphrase file in "${this.dataDir}" opens a key that is not this data's. Unset ASTRA_NAVI_PASSPHRASE to open the data with the OS keyring, or use your recovery key: astra recovery-key use. Nothing was changed.`,
        });
      }
      return key;
    }
    if (existingCiphertextFiles.length === 0 && keySlotsWereQuarantined(this.dataDir)) return null;
    throw new KeyUnavailableError({
      reason: "passphrase_required",
      dataDir: this.dataDir,
      existingCiphertextFiles,
      message: noPassphraseMessage(this.dataDir),
    });
  }

  private wrapKeyringError(error: unknown, existingCiphertextFiles: readonly string[]): KeyUnavailableError {
    if (error instanceof KeyUnavailableError) {
      return new KeyUnavailableError({
        reason: error.reason,
        dataDir: this.dataDir,
        existingCiphertextFiles,
        recoverySupported: error.recoverySupported,
        message: error.message,
        cause: error,
      });
    }
    return new KeyUnavailableError({
      reason: "keyring_locked",
      dataDir: this.dataDir,
      existingCiphertextFiles,
      cause: error,
    });
  }

  private ensureKeyMaterial(): { mode: "scrypt" | "hkdf"; secret: string | Buffer } {
    if (this.rawMasterKey !== null) {
      // A key handed in (a recovery, a staging copy) may be either key of a change cut short.
      if (!this.keyChangeLooked)
        this.rawMasterKey = this.adoptUnfinishedKeyChange(this.rawMasterKey);
      return { mode: "hkdf", secret: this.rawMasterKey };
    }
    if (this.passphrase !== null) {
      return this.unlockWithPassphrase(this.passphrase);
    }

    const existingCiphertextFiles = detectExistingCiphertextSync(this.dataDir);
    if (this.secretBackendResolution.backend === "os-keyring" && this.keyring) {
      let found: { secret: Buffer | null; viaLegacyId: boolean };
      try {
        found = this.lookupKeyringSecret(this.keyring);
      } catch (error) {
        throw this.wrapKeyringError(error, existingCiphertextFiles);
      }

      if (found.secret) {
        this.rawMasterKey = this.adoptUnfinishedKeyChange(Buffer.from(found.secret));
        const slots = this.peekKeySlots();
        // Mid key change, the key found was checked against one of the change's two keys.
        const slotsMatch =
          this.previousMasterKey !== null ||
          (slots?.keyCheck !== undefined && keyMatchesCheck(this.rawMasterKey, slots));
        if (!slotsMatch && existingCiphertextFiles.length > 0) {
          // The slots are about to be rewritten for this key: first prove it opens the data,
          // so a stale keyring entry can never destroy the slots that do.
          try {
            this.verifyExistingCiphertextAccess();
          } catch (error) {
            this.rawMasterKey = null;
            throw new KeyUnavailableError({
              reason: "key_missing_for_existing_ciphertext",
              dataDir: this.dataDir,
              existingCiphertextFiles,
              message: `The key the OS keyring holds for "${this.dataDir}" does not open the encrypted data there, so nothing was changed. ${slots?.passphrase !== undefined ? "Set ASTRA_NAVI_PASSPHRASE to this data's passphrase, or recover" : "Recover"} with your ANRK1 recovery key.`,
              cause: error,
            });
          }
        }
        this.reconcileKeySlotsForKeyring(this.rawMasterKey, found.viaLegacyId);
        return { mode: "hkdf", secret: this.rawMasterKey };
      }

      if (existingCiphertextFiles.length > 0) {
        if (this.peekKeySlots()?.passphrase !== undefined) {
          throw new KeyUnavailableError({
            reason: "key_missing_for_existing_ciphertext",
            dataDir: this.dataDir,
            existingCiphertextFiles,
            message: `The encrypted data in "${this.dataDir}" is protected by a passphrase. Set ASTRA_NAVI_PASSPHRASE to that passphrase and start again, or recover with your ANRK1 recovery key.`,
          });
        }
        throw new KeyUnavailableError({
          reason: "key_missing_for_existing_ciphertext",
          dataDir: this.dataDir,
          existingCiphertextFiles,
        });
      }

      assertNoSymlinkFilesInDataDir(this.dataDir);
      const generated = randomBytes(KEY_LENGTH);
      const slotsLookedUp = this.keySlotsCache ?? null;
      const existingSlots = this.peekKeySlots(true);
      if (slotsLookedUp === null && existingSlots !== null) {
        // Another process set this data dir up since the keyring was checked: use its key.
        return this.ensureKeyMaterial();
      }
      const { slots, recoverySecret } = this.freshKeySlots(
        generated,
        existingSlots?.storeId ?? newStoreId(),
        null,
      );
      try {
        this.keyring.setSecret(this.storeKeyringId(slots.storeId), generated);
      } catch (error) {
        throw this.wrapKeyringError(error, existingCiphertextFiles);
      }
      if (existingSlots) {
        this.writeKeySlots(slots);
      } else if (!this.createKeySlotsExclusive(slots)) {
        // Another process set this data dir up first (its key is in the keyring before its
        // slots are written): use that key.
        this.keySlotsCache = undefined;
        return this.ensureKeyMaterial();
      }
      this.pendingRecoverySecret = recoverySecret;
      this.rawMasterKey = generated;
      return { mode: "hkdf", secret: this.rawMasterKey };
    }

    const reason: KeyUnavailableReason =
      this.hasExplicitSecretBackendProbe || this.keyring !== undefined
        ? "keyring_unavailable"
        : existingCiphertextFiles.length > 0
          ? "key_missing_for_existing_ciphertext"
          : "passphrase_required";
    throw new KeyUnavailableError({
      reason,
      dataDir: this.dataDir,
      existingCiphertextFiles,
    });
  }

  /** How many of her sealed files open with the key in hand, and the names of those that do not. */
  private sealedFilesByWhetherTheyOpen(): { opened: number; unopened: string[] } {
    let opened = 0;
    const unopened: string[] = [];
    if (!existsSync(this.dataDir)) return { opened, unopened };
    for (const entry of readdirSync(this.dataDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.endsWith(".tmp") || !entry.name.endsWith(".enc")) continue;
      try {
        const raw = readFileNoFollowSync(join(this.dataDir, entry.name)).toString("utf8");
        if (isSetAsideNoteText(raw)) continue;
        this.unseal(raw, entry.name);
        opened += 1;
      } catch {
        unopened.push(entry.name);
      }
    }
    return { opened, unopened: unopened.sort() };
  }

  /** What is said when the key is right and something sealed with it no longer opens. */
  private damagedSealedFileError(unopened: readonly string[], cause: unknown): Error {
    const which = unopened.length > 0 ? unopened.join(", ") : "a sealed row of her.db";
    return new Error(
      `Encrypted data in "${this.dataDir}" is damaged: ${which} does not open with the key that opens the rest. Nothing was changed.`,
      { cause },
    );
  }

  /**
   * Opens `raw`, the file `name` of her data folder, to check her key. One that is not an
   * envelope at all (a readable file, another program's) is refused by its name alone, never
   * its path; one that is an envelope and does not open is left to the caller to judge (the
   * wrong key, or a damaged file).
   */
  private unsealToCheck(raw: string, name: string): void {
    try {
      this.unseal(raw, name);
    } catch (error) {
      if (isCipherAuthFailure(error)) throw error;
      const reason = error instanceof Error ? error.message.replace(/\.$/, "") : String(error);
      throw new Error(
        `"${name}" in her data folder does not open as one of her sealed files (${reason}). If it is not one of hers, move it out of the folder and try again. Nothing was changed.`,
        { cause: error },
      );
    }
  }

  private verifyExistingCiphertextAccess(): void {
    if (!existsSync(this.dataDir)) return;
    assertNoSymlinkFilesInDataDir(this.dataDir);

    const entries = readdirSync(this.dataDir, { withFileTypes: true });
    const selfChecked: string[] = [];
    let verified = 0;
    for (const entry of entries) {
      if (entry.name.endsWith(".tmp") || !entry.name.endsWith(".enc")) continue;
      if (isSelfCheckedSealedFile(entry.name)) {
        selfChecked.push(entry.name);
        continue;
      }
      const targetPath = join(this.dataDir, entry.name);
      const raw = readFileNoFollowSync(targetPath).toString("utf8");
      this.unsealToCheck(raw, entry.name);
      verified += 1;
    }
    // A damaged one of these is not taken for the wrong key once her own files have opened
    // with it: its owner refuses just that feature and says how to reset it. Alone, they are
    // all there is to tell the key by, so they are checked like any other.
    if (verified === 0) {
      for (const name of selfChecked) {
        const raw = readFileNoFollowSync(join(this.dataDir, name)).toString("utf8");
        // The note a key change left in a set-aside file's place was sealed with no key.
        if (isSetAsideNoteText(raw)) continue;
        this.unsealToCheck(raw, name);
      }
    }

    const dbPath = join(this.dataDir, "her.db");
    if (!existsSync(dbPath)) return;

    const verifiedPrefixes = new Set<string>();
    const walPath = `${dbPath}-wal`;
    let decrypting = false;
    const probe = withSqliteProbeHandle(dbPath, (db) => {
      const tables = new Set(
        (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as { name?: unknown }[]
        )
          .map((row) => (typeof row.name === "string" ? row.name : ""))
          .filter(Boolean),
      );

      if (tables.has("turns")) {
        const row = db
          .prepare(
            "SELECT id, said, reply FROM turns WHERE said LIKE 'enc:v1:%' OR reply LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as { id: number; said: string; reply: string } | undefined;
        if (row) {
          decrypting = true;
          if (typeof row.said === "string" && this.isSealedField(row.said)) {
            this.unsealTurnFieldForMigration(row.said, row.id, "said");
          }
          if (typeof row.reply === "string" && this.isSealedField(row.reply)) {
            this.unsealTurnFieldForMigration(row.reply, row.id, "reply");
          }
          decrypting = false;
          verifiedPrefixes.add("turn");
        }
      }

      if (tables.has("memory_facts")) {
        const row = db
          .prepare(
            "SELECT id, subject, field, value, text, quarantine_reason FROM memory_facts WHERE text LIKE 'enc:v1:%' OR subject LIKE 'enc:v1:%' OR field LIKE 'enc:v1:%' OR value LIKE 'enc:v1:%' OR quarantine_reason LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | {
              id: string;
              subject: string;
              field: string;
              value: string;
              text: string;
              quarantine_reason: string | null;
            }
          | undefined;
        if (row) {
          decrypting = true;
          if (typeof row.text === "string" && this.isSealedField(row.text)) {
            this.unsealField(row.text, `fact:${row.id}:text`);
          }
          if (typeof row.subject === "string" && this.isSealedField(row.subject)) {
            this.unsealField(row.subject, `fact:${row.id}:subject`);
          }
          if (typeof row.field === "string" && this.isSealedField(row.field)) {
            this.unsealField(row.field, `fact:${row.id}:field`);
          }
          if (typeof row.value === "string" && this.isSealedField(row.value)) {
            this.unsealField(row.value, `fact:${row.id}:value`);
          }
          if (typeof row.quarantine_reason === "string" && this.isSealedField(row.quarantine_reason)) {
            this.unsealField(row.quarantine_reason, `fact:${row.id}:quarantine_reason`);
          }
          decrypting = false;
          verifiedPrefixes.add("fact");
        }
      }

      if (tables.has("memory_edges")) {
        const row = db
          .prepare(
            "SELECT id, source_entity, relation, target_entity, namespace FROM memory_edges WHERE source_entity LIKE 'enc:v1:%' OR relation LIKE 'enc:v1:%' OR target_entity LIKE 'enc:v1:%' OR namespace LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | {
              id: string;
              source_entity: string;
              relation: string;
              target_entity: string;
              namespace: string;
            }
          | undefined;
        if (row) {
          decrypting = true;
          if (typeof row.source_entity === "string" && this.isSealedField(row.source_entity)) {
            this.unsealField(row.source_entity, `edge:${row.id}:source`);
          }
          if (typeof row.relation === "string" && this.isSealedField(row.relation)) {
            this.unsealField(row.relation, `edge:${row.id}:relation`);
          }
          if (typeof row.target_entity === "string" && this.isSealedField(row.target_entity)) {
            this.unsealField(row.target_entity, `edge:${row.id}:target`);
          }
          if (typeof row.namespace === "string" && this.isSealedField(row.namespace)) {
            this.unsealField(row.namespace, `edge:${row.id}:namespace`);
          }
          decrypting = false;
          verifiedPrefixes.add("edge");
        }
      }

      if (tables.has("owner_rules")) {
        const row = db
          .prepare("SELECT id, text FROM owner_rules WHERE text LIKE 'enc:v1:%' LIMIT 1")
          .get() as { id: string; text: string } | undefined;
        if (row && typeof row.text === "string" && this.isSealedField(row.text)) {
          decrypting = true;
          this.unsealField(row.text, `owner_rule:${row.id}:text`);
          decrypting = false;
          verifiedPrefixes.add("owner_rule");
        }
      }

      if (tables.has("episodes")) {
        const row = db
          .prepare("SELECT id, summary FROM episodes WHERE summary LIKE 'enc:v1:%' LIMIT 1")
          .get() as { id: number; summary: string } | undefined;
        if (row && typeof row.summary === "string" && this.isSealedField(row.summary)) {
          decrypting = true;
          this.unsealField(row.summary, `ep:${row.id}:summary`);
          decrypting = false;
          verifiedPrefixes.add("ep_summary");
        }
      }

      if (tables.has("episode_contexts")) {
        const row = db
          .prepare(
            "SELECT episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url FROM episode_contexts WHERE window_title LIKE 'enc:v1:%' OR file_uri LIKE 'enc:v1:%' OR calendar_event LIKE 'enc:v1:%' OR participants_json LIKE 'enc:v1:%' OR transcript_excerpt LIKE 'enc:v1:%' OR url LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | {
              episode_id: number;
              window_title: string;
              file_uri: string;
              calendar_event: string;
              participants_json: string;
              transcript_excerpt: string;
              url: string;
            }
          | undefined;
        if (row) {
          const fields: readonly [string, string][] = [
            [row.window_title, `ep:${row.episode_id}:window_title`],
            [row.file_uri, `ep:${row.episode_id}:file_uri`],
            [row.calendar_event, `ep:${row.episode_id}:calendar_event`],
            [row.participants_json, `ep:${row.episode_id}:participants`],
            [row.transcript_excerpt, `ep:${row.episode_id}:transcript`],
            [row.url, `ep:${row.episode_id}:url`],
          ];
          decrypting = true;
          for (const [val, ctx] of fields) {
            if (typeof val === "string" && this.isSealedField(val)) {
              this.unsealField(val, ctx);
            }
          }
          decrypting = false;
          verifiedPrefixes.add("ep_ctx");
        }
      }

      if (tables.has("connector_items")) {
        const row = db
          .prepare(
            "SELECT id, source_uri, title, text, tags_json, metadata_json FROM connector_items WHERE source_uri LIKE 'enc:v1:%' OR title LIKE 'enc:v1:%' OR text LIKE 'enc:v1:%' OR tags_json LIKE 'enc:v1:%' OR metadata_json LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | {
              id: string;
              source_uri: string;
              title: string;
              text: string;
              tags_json: string;
              metadata_json: string;
            }
          | undefined;
        if (row) {
          const fields: readonly [string, string][] = [
            [row.source_uri, `conn:${row.id}:source_uri`],
            [row.title, `conn:${row.id}:title`],
            [row.text, `conn:${row.id}:text`],
            [row.tags_json, `conn:${row.id}:tags`],
            [row.metadata_json, `conn:${row.id}:metadata`],
          ];
          decrypting = true;
          for (const [val, ctx] of fields) {
            if (typeof val === "string" && this.isSealedField(val)) {
              this.unsealField(val, ctx);
            }
          }
          decrypting = false;
          verifiedPrefixes.add("conn");
        }
      }

      if (tables.has("screen_timeline")) {
        const row = db
          .prepare(
            "SELECT id, app, title, url, path FROM screen_timeline WHERE app LIKE 'enc:v1:%' OR title LIKE 'enc:v1:%' OR url LIKE 'enc:v1:%' OR path LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | { id: number; app: string; title: string; url: string; path: string }
          | undefined;
        if (row) {
          const fields: readonly [string, string][] = [
            [row.app, `st:${row.id}:app`],
            [row.title, `st:${row.id}:title`],
            [row.url, `st:${row.id}:url`],
            [row.path, `st:${row.id}:path`],
          ];
          decrypting = true;
          for (const [val, ctx] of fields) {
            if (typeof val === "string" && this.isSealedField(val)) {
              this.unsealField(val, ctx);
            }
          }
          decrypting = false;
          verifiedPrefixes.add("st");
        }
      }

      if (tables.has("actions")) {
        const row = db
          .prepare("SELECT id, detail FROM actions WHERE detail LIKE 'enc:v1:%' LIMIT 1")
          .get() as { id: number; detail: string } | undefined;
        if (row && typeof row.detail === "string" && this.isSealedField(row.detail)) {
          decrypting = true;
          this.unsealField(row.detail, `action:${row.id}:detail`);
          decrypting = false;
          verifiedPrefixes.add("action");
        }
      }
    });

    if (!probe.ok && probe.symlinkRefused) {
      throw probe.error;
    }
    if (probe.empty) return;
    if (!probe.ok) {
      if (decrypting || !probe.hadWal) {
        throw probe.error;
      }
    }

    if (probe.hadWal && (!probe.ok || !hasSqliteWalHeader(walPath))) {
      const walEnvelopes = extractSealedEnvelopesFromWal(walPath);
      const latestByPrefix = new Map<string, { rawJson: string; context?: string }>();
      for (const env of walEnvelopes) {
        const prefix = env.context?.split(":")[0] ?? "field";
        latestByPrefix.set(prefix, env);
      }
      let unsealedFromWal = 0;
      for (const [prefix, env] of latestByPrefix.entries()) {
        if (
          (prefix === "turn" && verifiedPrefixes.has("turn")) ||
          (prefix === "fact" && verifiedPrefixes.has("fact")) ||
          (prefix === "edge" && verifiedPrefixes.has("edge")) ||
          (prefix === "owner_rule" && verifiedPrefixes.has("owner_rule")) ||
          (prefix === "action" && verifiedPrefixes.has("action")) ||
          (prefix === "conn" && verifiedPrefixes.has("conn")) ||
          (prefix === "st" && verifiedPrefixes.has("st")) ||
          (prefix === "ep" && verifiedPrefixes.has("ep_summary") && verifiedPrefixes.has("ep_ctx"))
        ) {
          continue;
        }
        this.unseal(env.rawJson, env.context);
        unsealedFromWal += 1;
      }
      if (unsealedFromWal === 0 && walContainsSealedMarker(walPath)) {
        throw new Error(
          `Encrypted WAL data in "${basename(walPath)}" could not be replayed or verified.`,
        );
      }
      if (!probe.ok && walEnvelopes.length === 0) {
        throw probe.error;
      }
    }
  }

  /**
   * Probes key availability and authenticates existing ciphertext (`.enc` envelopes and
   * sealed `her.db` rows) without creating sibling key files or WAL/SHM sidecars.
   */
  verifyKeyAccess(): KeyAvailabilityStatus {
    assertNoSymlinkFilesInDataDir(this.dataDir);
    const material = this.ensureKeyMaterial();
    if (material.mode === "scrypt") {
      this.fieldSalt ??= randomBytes(SALT_LENGTH);
      this.deriveEnvelopeKey("scrypt", this.fieldSalt, "field");
      this.getBlindKey();
      // Sealed with the passphrase itself (before key slots, or just re-sealed under a new
      // passphrase): there is no key slot to tell a wrong passphrase by, so the first file
      // that does not open is where it shows. That is the locked answer, not a cipher error.
      try {
        this.verifyExistingCiphertextAccess();
      } catch (error) {
        if (!isCipherAuthFailure(error)) throw error;
        // A passphrase that opens some of her files is the right one: what does not open
        // is damaged, and saying "wrong passphrase" would send the user after the wrong thing.
        const sealed = this.sealedFilesByWhetherTheyOpen();
        if (sealed.opened > 0) throw this.damagedSealedFileError(sealed.unopened, error);
        throw new KeyUnavailableError({
          reason: "passphrase_required",
          dataDir: this.dataDir,
          existingCiphertextFiles: detectExistingCiphertextSync(this.dataDir),
          message: `The passphrase does not unlock the encrypted data in "${this.dataDir}". Check ASTRA_NAVI_PASSPHRASE. Nothing was changed.`,
          cause: error,
        });
      }
      return this.getKeyStatus();
    }
    try {
      this.verifyExistingCiphertextAccess();
    } catch (error) {
      if (!isCipherAuthFailure(error)) throw error;
      // The key itself was checked against its slot, so this is a file that was changed.
      throw this.damagedSealedFileError(this.sealedFilesByWhetherTheyOpen().unopened, error);
    }
    // Her key opens her data: key slots that still say when they were made are written
    // again without it. Never before, so a start that cannot unlock writes nothing.
    // Read again first: another of her programs may have written the slots meanwhile.
    const slots = this.peekKeySlots(true);
    if (slots && SLOTS_WITH_CLOCK_TIME.has(slots)) this.dropClockTimeFromKeySlots(slots);
    return this.getKeyStatus();
  }

  /**
   * The tidy-up `verifyKeyAccess()` does once her key has opened her data. A check must not
   * fail because it could not run: in a folder frozen for a restore nothing more may be
   * written (`dataDirFreeze.ts`), so it is left for the next start; any other failure leaves
   * the slots as they were (the atomic write changes nothing until it is complete) and is said.
   */
  private dropClockTimeFromKeySlots(slots: KeySlotsFile): void {
    if (isDataDirFrozen(this.dataDir)) return;
    try {
      this.writeKeySlots({ ...slots });
    } catch (error) {
      console.warn(
        `[encrypted-store] the key slots still say when they were made; the next start tries again: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Returns a copy of the resolved key material (passphrase or 32-byte master key) so
   * staging operations (such as portable `.anprof` re-sealing) can run in a temp dir
   * without mutating `sourceDataDir` or the OS keyring.
   */
  getStagingKeyMaterial():
    | { mode: "passphrase"; passphrase: string }
    | { mode: "raw-key"; key: Buffer } {
    const material = this.ensureKeyMaterial();
    if (material.mode === "scrypt" && typeof material.secret === "string") {
      return { mode: "passphrase", passphrase: material.secret };
    }
    return { mode: "raw-key", key: Buffer.from(material.secret as Buffer) };
  }

  /**
   * Clones this store's resolved key material into an isolated staging directory with
   * no OS keyring handle so `rotateKey()` never mutates the live keyring.
   */
  cloneForStaging(stageDir: string): EncryptedStore {
    const material = this.getStagingKeyMaterial();
    return material.mode === "passphrase"
      ? new EncryptedStore({ dataDir: stageDir, passphrase: material.passphrase })
      : new EncryptedStore({ dataDir: stageDir, key: material.key });
  }

  /**
   * Writes a `0o600` passphrase-wrapped `recovery-envelope.json` file in `dataDir` so the
   * user can recover access if the OS keyring secret is lost. Never stores plaintext key material.
   */
  async createRecoveryEnvelope(recoveryPassphrase: string): Promise<void> {
    this.verifyKeyAccess();
    if (this.passphrase !== null || this.rawMasterKey === null) {
      throw new Error(
        "Recovery passphrase envelope is only supported when using OS keyring or raw-key mode.",
      );
    }
    const envelopeBytes = sealRecoveryEnvelopePayload(this.rawMasterKey, recoveryPassphrase);
    const targetPath = join(this.dataDir, RECOVERY_ENVELOPE_FILE);
    await this.writeAtomicPrivate(targetPath, envelopeBytes);
  }

  /**
   * Re-seals a passphrase store that predates key slots (one scrypt per envelope and per
   * process salt, so it slowed down with every session) under a random data key wrapped by
   * the same passphrase. Returns true when an upgrade ran. Safe to call on any store.
   */
  async upgradeLegacyKeyMaterial(): Promise<boolean> {
    // A key change a crash cut short is finished first, in every mode.
    const finished = await this.finishUnfinishedKeyChange();
    if (this.passphrase === null) return finished;
    this.ensureKeyMaterial();
    const needed = (): boolean =>
      this.legacyPassphrase || this.peekKeySlots(true)?.resealPending === true;
    if (!needed()) return false;
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    return withExclusiveLockFile(join(this.dataDir, KEY_UPGRADE_LOCK_FILE), async () => {
      // Another process may have upgraded (or begun to) while this one waited: look again.
      this.forgetKeyMaterial();
      this.ensureKeyMaterial();
      if (this.legacyPassphrase) {
        await this.rotateKeyHoldingLock(randomBytes(KEY_LENGTH), { keepPassphrase: true });
        return true;
      }
      // An upgrade that was interrupted after its key slots were written: finish re-sealing.
      if (needed() && this.rawMasterKey !== null) {
        await this.rotateKeyHoldingLock(Buffer.from(this.rawMasterKey), { keepPassphrase: true });
        return true;
      }
      return finished;
    });
  }

  /**
   * Finishes a key change a crash or a power cut stopped (`keyChange` in the key slots): what
   * is still sealed with the old key is re-sealed with the new one, the keyring is given the
   * new key (keyring mode) or the passphrase wraps it (passphrase mode), and the old key is
   * dropped. Until then everything opens, with one key or the other. Returns whether there
   * was one to finish. Done holding the upgrade lock, like the passphrase upgrade.
   */
  async finishUnfinishedKeyChange(): Promise<boolean> {
    this.ensureKeyMaterial();
    if (!this.hasUnfinishedKeyChange()) return false;
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    return withExclusiveLockFile(join(this.dataDir, KEY_UPGRADE_LOCK_FILE), async () => {
      // Another process may have finished it while this one waited: look again.
      if (this.keyHandedIn) {
        const key = this.rawMasterKey;
        this.keySlotsCache = undefined;
        this.keyChangeLooked = false;
        if (key !== null) this.rawMasterKey = this.adoptUnfinishedKeyChange(key);
      } else {
        this.forgetKeyMaterial();
        this.ensureKeyMaterial();
      }
      if (
        this.peekKeySlots()?.keyChange === undefined ||
        this.rawMasterKey === null ||
        this.previousMasterKey === null
      ) {
        return false;
      }
      await this.rotateKeyHoldingLock(Buffer.from(this.rawMasterKey), {
        keepPassphrase: this.passphrase !== null,
      });
      return true;
    });
  }

  /**
   * Wraps her data key (unlocked) with `passphrase` in the key slots, replacing any passphrase
   * there was, so the data opens with that passphrase (`ASTRA_NAVI_PASSPHRASE`) as well as by
   * whatever opened it now. The data key itself, the recovery slot and the keyring stay as they
   * are. On the disk before this returns.
   */
  setPassphrase(passphrase: string): void {
    if (typeof passphrase !== "string" || passphrase.trim().length === 0) {
      throw new Error("The passphrase cannot be empty or only spaces.");
    }
    assertDataDirWritable(this.dataDir);
    this.ensureKeyMaterial();
    const master = this.slotsKey();
    if (master === null) {
      throw new Error(
        "Her data is sealed with an older passphrase format: start Astra Navi once with that passphrase so it is upgraded, then set a new one.",
      );
    }
    const current = this.peekKeySlots(true);
    if (current?.resealPending) {
      throw new Error(
        "Her data is still being moved off its older passphrase format: start Astra Navi once with that passphrase to finish it first.",
      );
    }
    const storeId = current?.storeId ?? newStoreId();
    let next: KeySlotsFile;
    if (current && current.keyCheck !== undefined && keyMatchesCheck(master, current)) {
      next = { ...current, passphrase: wrapKeySlot(master, "passphrase", storeId, passphrase) };
    } else {
      const fresh = this.freshKeySlots(master, storeId, passphrase);
      next = fresh.slots;
      this.pendingRecoverySecret?.fill(0);
      this.pendingRecoverySecret = fresh.recoverySecret;
    }
    this.writeKeySlots(next);
  }

  /**
   * Drops the cached data key and key slots, so the next use reads them from disk again.
   * (Per-envelope scrypt results stay cached: they depend only on the passphrase and salt.)
   */
  private forgetKeyMaterial(): void {
    this.rawMasterKey = null;
    this.previousMasterKey = null;
    this.keyChangeLooked = false;
    this.legacyPassphrase = false;
    this.keySlotsCache = undefined;
    this.blindKeyCache = null;
    this.fieldSalt = null;
  }

  /** True when a recovery key was created for this data dir and the user has not confirmed saving it. */
  isRecoveryKeyPending(): boolean {
    try {
      const slots = this.peekKeySlots(true);
      return Boolean(slots?.recovery && !slots.recovery.acknowledged);
    } catch {
      return false;
    }
  }

  /**
   * The recovery key to show the user, while it is pending. If this process did not create
   * the current one (it is never stored in plaintext), a new one replaces it.
   */
  takePendingRecoveryKey(): string | null {
    this.ensureKeyMaterial();
    const master = this.slotsKey();
    if (master === null) return null;
    const slots = this.peekKeySlots(true);
    if (!slots?.recovery || slots.recovery.acknowledged) return null;
    if (this.pendingRecoverySecret !== null) {
      try {
        const opened = unwrapKeySlot(
          slots.recovery,
          "recovery",
          slots.storeId,
          this.pendingRecoverySecret,
        );
        if (opened.equals(master)) return formatRecoveryKey(this.pendingRecoverySecret);
      } catch {
        // Replaced by another process; make a new one below.
      }
    }
    return this.createNewRecoveryKey();
  }

  /**
   * Makes a new recovery key (the old one stops working), stores only the data key wrapped
   * by it, and returns it for showing once. It stays pending until acknowledged.
   */
  createNewRecoveryKey(): string {
    this.ensureKeyMaterial();
    const master = this.slotsKey();
    if (master === null) {
      throw new Error(
        "A recovery key can only be made once the data key is unlocked (start Astra Navi once so a passphrase store is upgraded).",
      );
    }
    const current = this.peekKeySlots(true);
    const secret = randomBytes(KEY_LENGTH);
    const storeId = current?.storeId ?? newStoreId();
    const recovery: RecoveryKeySlot = {
      ...wrapKeySlot(master, "recovery", storeId, secret),
      acknowledged: false,
    };
    const next: KeySlotsFile =
      current && current.keyCheck !== undefined && keyMatchesCheck(master, current)
        ? { ...current, recovery }
        : {
            magic: KEY_SLOTS_MAGIC,
            version: 1,
            storeId,
            keyCheck: keyCheckFor(master, storeId),
            recovery,
          };
    this.writeKeySlots(next);
    this.pendingRecoverySecret?.fill(0);
    this.pendingRecoverySecret = secret;
    return formatRecoveryKey(secret);
  }

  /**
   * Records that the user saved the recovery key. Checks that `recoveryKey` (or the one this
   * process created) really opens the data key before marking it, and forgets it from memory.
   */
  acknowledgeRecoveryKey(recoveryKey?: string): boolean {
    const slots = this.peekKeySlots(true);
    if (!slots?.recovery) return false;
    const secret =
      recoveryKey !== undefined ? parseRecoveryKey(recoveryKey) : this.pendingRecoverySecret;
    if (secret === null) return false;
    let opened: Buffer;
    try {
      opened = unwrapKeySlot(slots.recovery, "recovery", slots.storeId, secret);
    } catch {
      return false;
    }
    const master = this.slotsKey();
    if (master !== null && !opened.equals(master)) return false;
    this.writeKeySlots({ ...slots, recovery: { ...slots.recovery, acknowledged: true } });
    this.pendingRecoverySecret?.fill(0);
    this.pendingRecoverySecret = null;
    return true;
  }

  /**
   * Opens a sealed column value strictly: an empty value stays empty, but plaintext and
   * ciphertexts sealed for another row or column are rejected instead of being trusted.
   */
  openSealedField(value: string, context: string): string {
    if (value === "") return "";
    if (!this.isSealedField(value)) throw new SealedFieldRejectedError(context, "plaintext");
    try {
      return this.unsealField(value, context);
    } catch (error) {
      if (error instanceof KeyUnavailableError) throw error;
      throw new SealedFieldRejectedError(context, "foreign", error);
    }
  }

  /** Opens a turn column bound to its row (see `turnFieldContext`). */
  openTurnField(value: string, id: number, column: "said" | "reply"): string {
    return this.openSealedField(value, turnFieldContext(id, column));
  }

  /** The context a sealed field was sealed with, as recorded (authenticated) in its envelope. */
  sealedFieldContext(sealed: string): string | undefined {
    if (!this.isSealedField(sealed)) return undefined;
    try {
      const json = Buffer.from(sealed.slice(SEALED_FIELD_PREFIX.length), "base64").toString("utf8");
      return parseEnvelope(json).context;
    } catch {
      return undefined;
    }
  }

  /** Migration only: also accepts the contexts turns had before they were bound to their row. */
  unsealTurnFieldForMigration(sealed: string, id: number, column: "said" | "reply"): string {
    const recorded = this.sealedFieldContext(sealed);
    const context =
      recorded === LEGACY_TURN_CONTEXTS[column] ? recorded : turnFieldContext(id, column);
    return this.unsealField(sealed, context);
  }

  /** True when a sealed turn column still carries a context not bound to its row. */
  isLegacyTurnField(sealed: string, column: "said" | "reply"): boolean {
    return this.sealedFieldContext(sealed) === LEGACY_TURN_CONTEXTS[column];
  }

  /** Non-throwing inspection of key material availability and existing ciphertext. */
  getKeyStatus(): KeyAvailabilityStatus {
    const existingCiphertextFiles = detectExistingCiphertextSync(this.dataDir);
    const ciphertextDetected = existingCiphertextFiles.length > 0;

    if (this.passphrase !== null) {
      return {
        available: true,
        reason: null,
        mode: "passphrase",
        dataDir: this.dataDir,
        existingCiphertextFiles,
        ciphertextDetected,
        recoverySupported: true,
        message: null,
      };
    }

    if (this.rawMasterKey !== null) {
      return {
        available: true,
        reason: null,
        mode:
          this.keyring && this.secretBackendResolution.backend === "os-keyring"
            ? "os-keyring"
            : "raw-key",
        dataDir: this.dataDir,
        existingCiphertextFiles,
        ciphertextDetected,
        recoverySupported: true,
        message: null,
      };
    }

    if (this.secretBackendResolution.backend === "os-keyring" && this.keyring) {
      try {
        const existing = this.lookupKeyringSecret(this.keyring).secret;
        if (existing && existing.length === KEY_LENGTH) {
          return {
            available: true,
            reason: null,
            mode: "os-keyring",
            dataDir: this.dataDir,
            existingCiphertextFiles,
            ciphertextDetected,
            recoverySupported: true,
            message: null,
          };
        }
        if (ciphertextDetected) {
          const reason: KeyUnavailableReason = "key_missing_for_existing_ciphertext";
          return {
            available: false,
            reason,
            mode: "unavailable",
            dataDir: this.dataDir,
            existingCiphertextFiles,
            ciphertextDetected,
            recoverySupported: true,
            message: buildKeyUnavailableMessage(reason, this.dataDir, existingCiphertextFiles),
          };
        }
        return {
          available: true,
          reason: null,
          mode: "os-keyring",
          dataDir: this.dataDir,
          existingCiphertextFiles,
          ciphertextDetected: false,
          recoverySupported: true,
          message: null,
        };
      } catch (error) {
        const wrapped = this.wrapKeyringError(error, existingCiphertextFiles);
        return {
          available: false,
          reason: wrapped.reason,
          mode: "unavailable",
          dataDir: this.dataDir,
          existingCiphertextFiles,
          ciphertextDetected,
          recoverySupported: wrapped.recoverySupported,
          message: wrapped.message,
        };
      }
    }

    const reason: KeyUnavailableReason =
      this.hasExplicitSecretBackendProbe || this.keyring !== undefined
        ? "keyring_unavailable"
        : ciphertextDetected
          ? "key_missing_for_existing_ciphertext"
          : "passphrase_required";
    return {
      available: false,
      reason,
      mode: "unavailable",
      dataDir: this.dataDir,
      existingCiphertextFiles,
      ciphertextDetected,
      recoverySupported: true,
      message: buildKeyUnavailableMessage(reason, this.dataDir, existingCiphertextFiles),
    };
  }

  private deriveEnvelopeKey(kdf: "scrypt" | "hkdf", salt: Buffer, context: string): Buffer {
    if (kdf === "scrypt") {
      // Per-envelope scrypt: passphrase stores from before key slots, and portable backups.
      if (this.passphrase === null) {
        this.ensureKeyMaterial();
        throw new Error(
          "Encrypted payload requires a passphrase, but store is using keyring/raw-key mode.",
        );
      }
      const cacheKey = `${salt.toString("hex")}:${this.passphrase}`;
      let master = this.scryptCache.get(cacheKey);
      if (!master) {
        master = scryptCounted(this.passphrase, salt);
        if (this.scryptCache.size > 16) this.scryptCache.clear();
        this.scryptCache.set(cacheKey, master);
      }
      return Buffer.from(hkdfSync("sha256", master, salt, `${MAGIC_AAD_PREFIX}${context}`, KEY_LENGTH));
    }

    const material = this.ensureKeyMaterial();
    if (material.mode !== "hkdf" || typeof material.secret === "string") {
      throw new KeyUnavailableError({
        reason: "passphrase_required",
        dataDir: this.dataDir,
        existingCiphertextFiles: [],
        message: `Data in "${this.dataDir}" is sealed with a data key held by the OS keyring or a recovery key; a passphrase alone cannot open it. Unlock the OS keyring, or recover with your ANRK1 recovery key.`,
      });
    }
    return Buffer.from(
      hkdfSync("sha256", material.secret, salt, `${MAGIC_AAD_PREFIX}${context}`, KEY_LENGTH),
    );
  }

  private getBlindKey(): Buffer {
    if (this.blindKeyCache) return this.blindKeyCache;
    const material = this.ensureKeyMaterial();
    const fixedSalt = Buffer.from("astranavi-fts-blind-salt-v1", "utf8");
    const master =
      material.mode === "scrypt" && typeof material.secret === "string"
        ? scryptCounted(material.secret, fixedSalt)
        : typeof material.secret === "string"
          ? Buffer.from(material.secret, "utf8")
          : material.secret;
    this.blindKeyCache = Buffer.from(
      hkdfSync("sha256", master, fixedSalt, "astranavi-fts-blind-v1", KEY_LENGTH),
    );
    return this.blindKeyCache;
  }

  /**
   * Derives a deterministic, non-reversible HMAC token safe for FTS5 indexing when
   * SQLite columns are encrypted at rest.
   */
  blindToken(token: string): string {
    const normalized = token.trim().toLowerCase();
    if (!normalized) return "";
    const digest = createHmac("sha256", this.getBlindKey()).update(normalized, "utf8").digest("hex");
    return `bt_${digest.slice(0, 24)}`;
  }

  /** Encrypts `plaintext` into a self-contained authenticated AES-256-GCM envelope. */
  seal(plaintext: Buffer | string, context = "record", explicitSalt?: Buffer): EncryptedEnvelope {
    const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, "utf8");
    const material = this.ensureKeyMaterial();
    // Without a data key every envelope's key is scrypt of the passphrase and its salt: what
    // this process writes shares one salt (as sealed fields do), so it costs one scrypt, not
    // one per file. Each envelope still has its own IV, and the context goes into its key.
    const salt =
      explicitSalt ??
      (material.mode === "scrypt"
        ? (this.fieldSalt ??= randomBytes(SALT_LENGTH))
        : randomBytes(SALT_LENGTH));
    const iv = randomBytes(IV_LENGTH);
    const key = this.deriveEnvelopeKey(material.mode, salt, context);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`${MAGIC_AAD_PREFIX}${context}`, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      version: 1,
      alg: "aes-256-gcm",
      kdf: material.mode,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      context,
    };
  }

  /** Decrypts and authenticates an `EncryptedEnvelope` (or JSON string thereof). */
  unseal(envelopeInput: EncryptedEnvelope | string, expectedContext?: string): Buffer {
    const envelope = parseEnvelope(envelopeInput);
    const context = expectedContext ?? envelope.context ?? "record";
    if (expectedContext && envelope.context && envelope.context !== expectedContext) {
      throw new Error(`Encrypted envelope context mismatch: expected "${expectedContext}".`);
    }
    const salt = Buffer.from(envelope.salt, "base64");
    const iv = Buffer.from(envelope.iv, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    const ciphertext = Buffer.from(envelope.ciphertext, "base64");

    if (salt.length !== SALT_LENGTH || iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) {
      throw new Error("Invalid encrypted envelope: truncated or malformed cryptographic parameters.");
    }

    const open = (key: Buffer): Buffer => {
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(Buffer.from(`${MAGIC_AAD_PREFIX}${context}`, "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    };
    const key = this.deriveEnvelopeKey(envelope.kdf, salt, context);
    try {
      return open(key);
    } catch (error) {
      // Mid key change (a crash cut it short): what is not re-sealed yet opens with the old key.
      const previous = this.previousMasterKey;
      if (envelope.kdf !== "hkdf" || previous === null || !isCipherAuthFailure(error)) throw error;
      return open(
        Buffer.from(
          hkdfSync("sha256", previous, salt, `${MAGIC_AAD_PREFIX}${context}`, KEY_LENGTH),
        ),
      );
    }
  }

  /** Encrypts an individual string field (e.g. a SQLite text column) into an authenticated token. */
  sealField(plaintext: string, context = "field"): string {
    if (!this.fieldSalt) {
      this.fieldSalt = randomBytes(SALT_LENGTH);
    }
    const env = this.seal(plaintext, context, this.fieldSalt);
    return `${SEALED_FIELD_PREFIX}${Buffer.from(JSON.stringify(env), "utf8").toString("base64")}`;
  }

  /** Decrypts a field encrypted with `sealField`. */
  unsealField(sealed: string, context = "field"): string {
    if (!sealed.startsWith(SEALED_FIELD_PREFIX)) {
      throw new Error("Expected an encrypted field token.");
    }
    const json = Buffer.from(sealed.slice(SEALED_FIELD_PREFIX.length), "base64").toString("utf8");
    return this.unseal(json, context).toString("utf8");
  }

  isSealedField(value: string): boolean {
    return value.startsWith(SEALED_FIELD_PREFIX);
  }

  /** Registers an open `HerStore` so `rotateKey()` atomically re-seals SQLite columns & blind tokens. */
  registerAttachedStore(store: HerStore): void {
    this.attachedStores.add(store);
  }

  /** Unregisters a closed `HerStore`. */
  unregisterAttachedStore(store: HerStore): void {
    this.attachedStores.delete(store);
  }

  private unsealIfSealed(value: string, context: string): string {
    return this.isSealedField(value) ? this.unsealField(value, context) : value;
  }

  private resolveSafeTarget(name: string): { safeName: string; targetPath: string } {
    const safeName = validateRelativeName(name);
    const targetPath = resolve(this.dataDir, safeName);
    if (!isInside(targetPath, this.dataDir) || targetPath === this.dataDir) {
      throw new Error(`Refused path escape outside EncryptedStore dataDir: "${name}".`);
    }
    return { safeName, targetPath };
  }

  private async assertNotSymlink(path: string): Promise<void> {
    try {
      const st = await lstat(path);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlink target "${basename(path)}".`);
      }
      if (!st.isFile()) {
        throw new Error(`Refused non-regular file "${basename(path)}".`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  /**
   * Replaces `targetPath` with `bytes`, mode 0600, so that it holds the old bytes or all of
   * the new ones after a crash or a power cut, and the new ones once this returns.
   */
  private async writeAtomicPrivate(targetPath: string, bytes: Buffer): Promise<void> {
    assertDataDirWritable(targetPath);
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await this.assertNotSymlink(targetPath);
    await writeFileDurably(targetPath, bytes);
  }

  /**
   * Once, just before this store's first sealed write: which plain files in the folder are hers
   * is read or noted then (`sealedSince.ts`), while the folder is as this program of hers found
   * it. Whichever of her programs first seals a file in a folder an older version left plain
   * notes that version's files before its own file could make the folder look sealed already.
   */
  private beforeSealedWrite(): void {
    if (this.wroteSealedFile) return;
    this.wroteSealedFile = true;
    noteBeforeFirstSealedWrite(this);
  }

  /** Encrypts and atomically writes `name` inside `dataDir` with mode `0o600`. */
  async writeEncrypted(name: string, plaintext: Buffer | string): Promise<void> {
    this.beforeSealedWrite();
    const { safeName, targetPath } = this.resolveSafeTarget(name);
    const envelope = this.seal(plaintext, safeName);
    const encoded = Buffer.from(JSON.stringify(envelope, null, 2), "utf8");
    await this.writeAtomicPrivate(targetPath, encoded);
  }

  /** Synchronously encrypts and atomically writes `name` inside `dataDir` with mode `0o600`. */
  writeEncryptedSync(name: string, plaintext: Buffer | string): void {
    this.beforeSealedWrite();
    const { safeName, targetPath } = this.resolveSafeTarget(name);
    const envelope = this.seal(plaintext, safeName);
    const encoded = Buffer.from(JSON.stringify(envelope, null, 2), "utf8");
    writeAtomicPrivateFileSync(this.dataDir, targetPath, encoded);
  }

  /**
   * Seals `plaintext` into `name` only if there is no `name` yet, and returns whether this
   * call made it. For a file made once and then only read (a key that other files are sealed
   * with): when two of her programs make it at the same moment, the second finds the first's
   * in place and must go on with that one, never write over it. The sealed bytes go into a
   * temporary file first and are then hard-linked into place, which refuses an existing name
   * and makes the file appear whole or not at all.
   */
  createEncryptedSync(name: string, plaintext: Buffer | string): boolean {
    this.beforeSealedWrite();
    const { safeName, targetPath } = this.resolveSafeTarget(name);
    const encoded = Buffer.from(JSON.stringify(this.seal(plaintext, safeName), null, 2), "utf8");
    return createPrivateFileExclusiveSync(this.dataDir, targetPath, encoded);
  }

  /** Reads and decrypts `name` from `dataDir`, verifying authenticity and context binding. */
  async readEncrypted(name: string): Promise<Buffer> {
    const { safeName, targetPath } = this.resolveSafeTarget(name);
    const raw = (await readFileNoFollow(targetPath)).toString("utf8");
    return this.unseal(raw, safeName);
  }

  /** Synchronously reads and decrypts `name` from `dataDir`, verifying authenticity and context binding. */
  readEncryptedSync(name: string): Buffer {
    const { safeName, targetPath } = this.resolveSafeTarget(name);
    const raw = readFileNoFollowSync(targetPath).toString("utf8");
    return this.unseal(raw, safeName);
  }

  private applyStoreRotationSnapshot(
    snap: StoreRotationSnapshot,
    memoriesById: Map<string, Memory>,
  ): void {
    const { store } = snap;
    const hasTurnWords = store.hasTable("turn_words");
    const hasMemoryWords = store.hasTable("memory_words");
    const hasMemoryTrigrams = store.hasTable("memory_trigrams");
    const hasEpisodeWords = store.hasTable("episode_words");
    const hasConnectorWords = store.hasTable("connector_words");

    const contextByEpId = new Map(snap.episodeContexts.map((c) => [c.episodeId, c]));

    store.together(() => {
      if (snap.extra) applyExtraColumns(store, this, snap.extra);
      for (const turn of snap.turns) {
        store.run(
          "UPDATE turns SET said = ?, reply = ? WHERE id = ?",
          this.sealField(turn.said, turnFieldContext(turn.id, "said")),
          this.sealField(turn.reply, turnFieldContext(turn.id, "reply")),
          turn.id,
        );
        if (hasTurnWords) {
          store.run("DELETE FROM turn_words WHERE rowid = ?", turn.id);
          const fts = tokenize(`${turn.said} ${turn.reply}`)
            .map((t) => this.blindToken(t))
            .filter(Boolean)
            .join(" ");
          if (fts) {
            store.run("INSERT INTO turn_words (rowid, words) VALUES (?, ?)", turn.id, fts);
          }
        }
      }

      for (const fact of snap.facts) {
        store.run(
          "UPDATE memory_facts SET subject = ?, field = ?, value = ?, text = ?, quarantine_reason = ? WHERE id = ?",
          fact.subject ? this.sealField(fact.subject, `fact:${fact.id}:subject`) : "",
          fact.field ? this.sealField(fact.field, `fact:${fact.id}:field`) : "",
          fact.value ? this.sealField(fact.value, `fact:${fact.id}:value`) : "",
          this.sealField(fact.text, `fact:${fact.id}:text`),
          fact.quarantineReason
            ? this.sealField(fact.quarantineReason, `fact:${fact.id}:quarantine_reason`)
            : fact.quarantineReason,
          fact.id,
        );
        if (hasMemoryWords) {
          store.run("DELETE FROM memory_words WHERE id = ?", fact.id);
          if (fact.active) {
            const memObj = memoriesById.get(fact.id);
            const rawText = memObj
              ? searchableText(memObj)
              : [fact.text, fact.subject, fact.field, fact.value].filter(Boolean).join(" ");
            const fts = tokenize(rawText)
              .map((t) => this.blindToken(t))
              .filter(Boolean)
              .join(" ");
            if (fts) {
              store.run("INSERT INTO memory_words (id, words) VALUES (?, ?)", fact.id, fts);
            }
          }
        }
        if (hasMemoryTrigrams) {
          store.run("DELETE FROM memory_trigrams WHERE id = ?", fact.id);
        }
      }

      for (const edge of snap.edges) {
        store.run(
          "UPDATE memory_edges SET source_entity = ?, relation = ?, target_entity = ?, namespace = ? WHERE id = ?",
          this.sealField(edge.sourceEntity, `edge:${edge.id}:source`),
          this.sealField(edge.relation, `edge:${edge.id}:relation`),
          this.sealField(edge.targetEntity, `edge:${edge.id}:target`),
          edge.namespace ? this.sealField(edge.namespace, `edge:${edge.id}:namespace`) : "",
          edge.id,
        );
      }

      for (const rule of snap.ownerRules) {
        store.run(
          "UPDATE owner_rules SET text = ? WHERE id = ?",
          this.sealField(rule.text, `owner_rule:${rule.id}:text`),
          rule.id,
        );
      }

      for (const ctx of snap.episodeContexts) {
        store.run(
          `UPDATE episode_contexts
           SET window_title = ?, file_uri = ?, calendar_event = ?, participants_json = ?,
               transcript_excerpt = ?, url = ?
           WHERE episode_id = ?`,
          ctx.windowTitle
            ? this.sealField(ctx.windowTitle, `ep:${ctx.episodeId}:window_title`)
            : "",
          ctx.fileUri ? this.sealField(ctx.fileUri, `ep:${ctx.episodeId}:file_uri`) : "",
          ctx.calendarEvent
            ? this.sealField(ctx.calendarEvent, `ep:${ctx.episodeId}:calendar_event`)
            : "",
          this.sealField(ctx.participantsJson, `ep:${ctx.episodeId}:participants`),
          ctx.transcriptExcerpt
            ? this.sealField(ctx.transcriptExcerpt, `ep:${ctx.episodeId}:transcript`)
            : "",
          ctx.url ? this.sealField(ctx.url, `ep:${ctx.episodeId}:url`) : "",
          ctx.episodeId,
        );
      }

      for (const ep of snap.episodes) {
        store.run(
          "UPDATE episodes SET summary = ? WHERE id = ?",
          this.sealField(ep.summary, `ep:${ep.id}:summary`),
          ep.id,
        );
        if (hasEpisodeWords) {
          store.run("DELETE FROM episode_words WHERE episode_id = ?", ep.id);
          const ctx = contextByEpId.get(ep.id);
          const participants = ctx ? parseStringArrayJson(ctx.participantsJson) : [];
          const rawText = [
            ep.summary,
            ep.activeApp,
            weekdayToken(ep.at),
            ctx?.windowTitle ?? "",
            ctx?.fileUri ?? "",
            ctx?.calendarEvent ?? "",
            ...participants,
            ctx?.transcriptExcerpt ?? "",
            ctx?.url ?? "",
          ]
            .filter(Boolean)
            .join(" ");
          const words = tokenize(rawText)
            .map((t) => this.blindToken(t))
            .filter(Boolean)
            .join(" ");
          if (words) {
            store.run("INSERT INTO episode_words (episode_id, words) VALUES (?, ?)", ep.id, words);
          }
        }
      }

      for (const item of snap.connectorItems) {
        store.run(
          `UPDATE connector_items
           SET source_uri = ?, title = ?, text = ?, tags_json = ?, metadata_json = ?
           WHERE id = ?`,
          this.sealField(item.sourceUri, `conn:${item.id}:source_uri`),
          item.title ? this.sealField(item.title, `conn:${item.id}:title`) : "",
          this.sealField(item.text, `conn:${item.id}:text`),
          this.sealField(item.tagsJson, `conn:${item.id}:tags`),
          this.sealField(item.metadataJson, `conn:${item.id}:metadata`),
          item.id,
        );
        if (hasConnectorWords) {
          store.run("DELETE FROM connector_words WHERE id = ?", item.id);
          const rawForIndex = `${item.title} ${item.text} ${item.sourceUri}`;
          const words = tokenize(rawForIndex)
            .map((t) => this.blindToken(t))
            .filter(Boolean)
            .join(" ");
          if (words) {
            store.run("INSERT INTO connector_words (id, words) VALUES (?, ?)", item.id, words);
          }
        }
      }

      for (const st of snap.screenTimeline) {
        store.run(
          "UPDATE screen_timeline SET app = ?, title = ?, url = ?, path = ? WHERE id = ?",
          this.sealField(st.app, `st:${st.id}:app`),
          st.title ? this.sealField(st.title, `st:${st.id}:title`) : "",
          st.url ? this.sealField(st.url, `st:${st.id}:url`) : "",
          st.path ? this.sealField(st.path, `st:${st.id}:path`) : "",
          st.id,
        );
      }

      for (const act of snap.actions) {
        store.run(
          "UPDATE actions SET detail = ? WHERE id = ?",
          this.sealField(act.detail, `action:${act.id}:detail`),
          act.id,
        );
      }
    });
  }

  /**
   * Rotates the encryption key/passphrase across all encrypted files in `dataDir` AND
   * all sealed SQLite columns + FTS5 `blindToken` indexes in attached / local `HerStore`
   * databases. Reads and verifies all files and rows with the current key before mutating,
   * stages `.enc` writes, runs strict `vacuum()`, and rolls back cleanly on any failure.
   *
   * A string seals everything in the portable per-envelope scrypt format (used for `.anprof`
   * backups). A key becomes the new data key; with `keepPassphrase` the store stays unlocked
   * by its passphrase, which then wraps the new key in `key-slots.json`. Key slots that
   * wrapped the old key are replaced, and a new recovery key is made pending.
   *
   * All or nothing: a file that does not open stops it before anything is changed, and a
   * failure later puts every file, her.db, the key slots and the keyring back under the old
   * key. The one exception is a damaged `SELF_CHECKED_SEALED_FILES` file, which its owner
   * copes with: it is set aside (kept as `<name>.unopened-<random>`, with a note in its place
   * that does not open either, so its feature stays refused until the user resets it), the
   * rest is rotated, and `setAside` says what to tell the user.
   */
  /**
   * The key slots a key change writes, on the disk, before any of her data changes, so that a
   * crash at any later point leaves every file openable and the next start finishes the change.
   * Null when nothing needs saying: no key slots here (a staging copy, whose caller holds both
   * keys), the same data key again, or a change whose journal is on the disk already.
   *
   * - From one data key to another: the slots as they are (passphrase, recovery and key check
   *   still those of the old key), each key wrapped by the other (`keyChange`).
   * - From the passphrase itself (per-envelope seals, before key slots) to a data key: the
   *   passphrase wraps the new key until every envelope is re-sealed (`resealPending`), whatever
   *   holds the key afterwards.
   * - From a data key to the passphrase itself (the portable format): the passphrase wraps the
   *   old key until then, so with it both the old seals and the new ones open.
   */
  private keyChangeJournalFor(
    origKeySlots: KeySlotsFile | null,
    nextKeySlots: KeySlotsFile | null,
    prevRawMasterKey: Buffer | null,
    prevPassphrase: string | null,
    newKeyOrPassphrase: string | Uint8Array,
    keepPassphrase: boolean,
  ): KeySlotsFile | null {
    if (origKeySlots?.keyChange) return null;
    if (typeof newKeyOrPassphrase === "string") {
      if (origKeySlots === null || prevRawMasterKey === null) return null;
      const { storeId } = origKeySlots;
      return {
        ...origKeySlots,
        keyCheck: keyCheckFor(prevRawMasterKey, storeId),
        passphrase: wrapKeySlot(prevRawMasterKey, "passphrase", storeId, newKeyOrPassphrase),
        resealPending: true,
      };
    }
    const newKey = Buffer.from(newKeyOrPassphrase);
    if (prevRawMasterKey !== null && origKeySlots !== null && !prevRawMasterKey.equals(newKey)) {
      const { storeId } = origKeySlots;
      return {
        ...origKeySlots,
        keyCheck: keyCheckFor(prevRawMasterKey, storeId),
        keyChange: {
          next: wrapKeySlot(newKey, "next-key", storeId, prevRawMasterKey),
          previous: wrapKeySlot(prevRawMasterKey, "previous-key", storeId, newKey),
          nextKeyCheck: keyCheckFor(newKey, storeId),
        },
      };
    }
    if (prevRawMasterKey === null && prevPassphrase !== null && nextKeySlots !== null) {
      return {
        ...nextKeySlots,
        passphrase:
          nextKeySlots.passphrase ??
          wrapKeySlot(newKey, "passphrase", nextKeySlots.storeId, prevPassphrase),
        resealPending: true,
      };
    }
    // The same key again, kept by the passphrase: an upgrade cut short being finished.
    if (keepPassphrase && nextKeySlots !== null) return { ...nextKeySlots, resealPending: true };
    return null;
  }

  async rotateKey(
    newKeyOrPassphrase: string | Uint8Array,
    options: { store?: HerStore; keepPassphrase?: boolean } = {},
  ): Promise<{ rotatedFiles: number; rotatedStores: number; setAside: SetAsideSealedFile[] }> {
    if (typeof newKeyOrPassphrase === "string") {
      if (newKeyOrPassphrase.trim().length === 0) {
        throw new Error("EncryptedStore new passphrase cannot be empty or whitespace-only.");
      }
    } else if (newKeyOrPassphrase.length !== KEY_LENGTH) {
      throw new Error(`EncryptedStore new key must be ${KEY_LENGTH} bytes.`);
    }
    assertDataDirWritable(this.dataDir);
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    // One key change at a time, in all of her programs: the lock a start finishing a change
    // (or the passphrase upgrade) holds. Held by another, this one is refused, not queued.
    return withExclusiveLockFile(
      join(this.dataDir, KEY_UPGRADE_LOCK_FILE),
      () => this.rotateKeyHoldingLock(newKeyOrPassphrase, options),
      { waitMs: 0, heldTooLong: keyChangeBusyError },
    );
  }

  /** `rotateKey`, for a caller that holds `KEY_UPGRADE_LOCK_FILE` already. */
  private async rotateKeyHoldingLock(
    newKeyOrPassphrase: string | Uint8Array,
    options: { store?: HerStore; keepPassphrase?: boolean },
  ): Promise<{ rotatedFiles: number; rotatedStores: number; setAside: SetAsideSealedFile[] }> {
    assertDataDirWritable(this.dataDir);
    this.verifyKeyAccess();

    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    assertNoSymlinkFilesInDataDir(this.dataDir);
    const entries = await readdir(this.dataDir, { withFileTypes: true });
    const pending: { name: string; targetPath: string; plaintext: Buffer; origBytes: Buffer }[] = [];
    // Self-checked files that do not open: set aside once everything else is ready to commit.
    const damaged: { name: string; targetPath: string; origBytes: Buffer }[] = [];
    const setAside: SetAsideSealedFile[] = [];
    const memoriesById = new Map<string, Memory>();
    let origRecoveryEnvelope: Buffer | null = null;

    for (const entry of entries) {
      if (entry.name.endsWith(".tmp")) continue;
      // Kept aside because it did not open: it is not hers to re-seal, and must not stop this.
      if (KEPT_ASIDE_NAME.test(entry.name)) continue;
      // Key slots wrap the key itself and are rewritten below, not re-sealed.
      if (entry.name === KEY_SLOTS_FILE) continue;
      const targetPath = join(this.dataDir, entry.name);
      const st = await lstat(targetPath);
      if (entry.name === RECOVERY_ENVELOPE_FILE) {
        if (st.isSymbolicLink()) {
          throw new Error(`Refused symlink target "${entry.name}".`);
        }
        if (!st.isFile()) {
          throw new Error(`Refused non-regular file "${entry.name}".`);
        }
        origRecoveryEnvelope = await readFileNoFollow(targetPath);
        continue;
      }
      if (st.isDirectory()) {
        if (entry.name.endsWith(".enc")) {
          throw new Error(`Refused non-regular file "${entry.name}".`);
        }
        continue;
      }
      if (st.isSymbolicLink()) {
        if (entry.name.endsWith(".enc")) {
          throw new Error(`Refused symlink target "${entry.name}".`);
        }
        continue;
      }
      if (st.isSocket() && !entry.name.endsWith(".enc")) {
        continue;
      }
      if (!st.isFile()) {
        throw new Error(`Refused non-regular file "${entry.name}".`);
      }

      let origBytes: Buffer;
      let raw: string;
      try {
        origBytes = await readFileNoFollow(targetPath);
        raw = origBytes.toString("utf8");
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code === "ELOOP" ||
          (error instanceof Error && error.message.startsWith("Refused "))
        ) {
          throw error;
        }
        continue;
      }
      const selfChecked = isSelfCheckedSealedFile(entry.name);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        if (selfChecked) {
          damaged.push({ name: entry.name, targetPath, origBytes });
          continue;
        }
        if (entry.name.endsWith(".enc")) {
          throw new Error(`Invalid encrypted envelope in "${entry.name}".`);
        }
        continue;
      }
      if (
        !isRecord(parsed) ||
        parsed["version"] !== 1 ||
        parsed["alg"] !== "aes-256-gcm" ||
        typeof parsed["ciphertext"] !== "string"
      ) {
        if (selfChecked) {
          // Set aside by an earlier key change and not reset since: the note stays as it is.
          const note = readSetAsideNote(parsed);
          if (note) {
            setAside.push({
              name: entry.name,
              keptAs: note.keptAs,
              why: setAsideWhy(entry.name, note.keptAs),
            });
          } else damaged.push({ name: entry.name, targetPath, origBytes });
          continue;
        }
        if (entry.name.endsWith(".enc")) {
          throw new Error(`Invalid encrypted envelope in "${entry.name}".`);
        }
        continue;
      }
      let plaintext: Buffer;
      try {
        plaintext = this.unseal(raw, entry.name);
      } catch (error) {
        // Any other file that does not open stops the change, before anything is touched.
        if (!selfChecked) throw error;
        damaged.push({ name: entry.name, targetPath, origBytes });
        continue;
      }
      pending.push({ name: entry.name, targetPath, plaintext, origBytes });
      if (entry.name === "memory.enc") {
        try {
          const memFile = JSON.parse(plaintext.toString("utf8")) as { memories?: unknown };
          if (Array.isArray(memFile.memories)) {
            for (const m of memFile.memories) {
              if (isRecord(m) && typeof m["id"] === "string") {
                memoriesById.set(m["id"], m as unknown as Memory);
              }
            }
          }
        } catch {
          // Non-fatal: fallback uses columns from memory_facts.
        }
      }
    }

    const storesToRotate = new Set<HerStore>();
    for (const s of this.attachedStores) {
      if (s.isOpen) storesToRotate.add(s);
    }
    if (options.store && options.store.isOpen) {
      storesToRotate.add(options.store);
    }

    let tempStore: HerStore | null = null;
    const defaultDbPath = resolve(join(this.dataDir, "her.db"));
    if (
      existsSync(defaultDbPath) &&
      ![...storesToRotate].some(
        (s) => s.filePath !== ":memory:" && resolve(s.filePath) === defaultDbPath,
      )
    ) {
      // Reached from the app's main process too (recovery in Settings, the passphrase upgrade
      // at start): a wait for another program that holds her.db leaves the thread free.
      tempStore = await HerStore.open(defaultDbPath, { encryptedStore: this });
      storesToRotate.add(tempStore);
    }

    const storeSnapshots: StoreRotationSnapshot[] = [];

    try {
      for (const store of storesToRotate) {
        // Pre-flight strict vacuum before mutating any keys or files (catches txDepth > 0 / busy readers early).
        store.vacuum({ strict: true });

        const turns = store.hasTable("turns")
          ? store
              .all<{ id: number; said: string; reply: string }>(
                "SELECT id, said, reply FROM turns",
              )
              .map((row) => ({
                id: row.id,
                said: this.openTurnField(row.said, row.id, "said"),
                reply: this.openTurnField(row.reply, row.id, "reply"),
              }))
          : [];

        const facts = store.hasTable("memory_facts")
          ? store
              .all<{
                id: string;
                subject: string;
                field: string;
                value: string;
                text: string;
                quarantine_reason: string | null;
                meta: string;
              }>(
                "SELECT id, subject, field, value, text, quarantine_reason, meta FROM memory_facts",
              )
              .map((row) => ({
                id: row.id,
                subject: row.subject ? this.unsealIfSealed(row.subject, `fact:${row.id}:subject`) : "",
                field: row.field ? this.unsealIfSealed(row.field, `fact:${row.id}:field`) : "",
                value: row.value ? this.unsealIfSealed(row.value, `fact:${row.id}:value`) : "",
                text: this.unsealIfSealed(row.text, `fact:${row.id}:text`),
                quarantineReason:
                  row.quarantine_reason !== null
                    ? row.quarantine_reason
                      ? this.unsealIfSealed(row.quarantine_reason, `fact:${row.id}:quarantine_reason`)
                      : ""
                    : null,
                active: factMetaIsActive(
                  tryReadMetaDuringMigration(this, "memory_facts", [row.id], row.meta),
                ),
              }))
          : [];

        const edges = store.hasTable("memory_edges")
          ? store
              .all<{
                id: string;
                source_entity: string;
                relation: string;
                target_entity: string;
                namespace: string;
              }>("SELECT id, source_entity, relation, target_entity, namespace FROM memory_edges")
              .map((row) => ({
                id: row.id,
                sourceEntity: this.unsealIfSealed(row.source_entity, `edge:${row.id}:source`),
                relation: this.unsealIfSealed(row.relation, `edge:${row.id}:relation`),
                targetEntity: this.unsealIfSealed(row.target_entity, `edge:${row.id}:target`),
                namespace: row.namespace
                  ? this.unsealIfSealed(row.namespace, `edge:${row.id}:namespace`)
                  : "",
              }))
          : [];

        const ownerRules = store.hasTable("owner_rules")
          ? store
              .all<{ id: string; text: string }>("SELECT id, text FROM owner_rules")
              .map((row) => ({
                id: row.id,
                text: this.unsealIfSealed(row.text, `owner_rule:${row.id}:text`),
              }))
          : [];

        const episodes = store.hasTable("episodes")
          ? store
              .all<{ id: number; meta: string; active_app: string; summary: string }>(
                "SELECT id, meta, active_app, summary FROM episodes",
              )
              .map((row) => ({
                id: row.id,
                at:
                  metaText(readMetaDuringMigration(this, "episodes", [row.id], row.meta), "at") ??
                  "",
                activeApp: this.unsealIfSealed(row.active_app, SEALED_CONTEXT.episodeApp(row.id)),
                summary: this.unsealIfSealed(row.summary, `ep:${row.id}:summary`),
              }))
          : [];

        const episodeContexts = store.hasTable("episode_contexts")
          ? store
              .all<{
                episode_id: number;
                window_title: string;
                file_uri: string;
                calendar_event: string;
                participants_json: string;
                transcript_excerpt: string;
                url: string;
              }>(
                "SELECT episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url FROM episode_contexts",
              )
              .map((row) => ({
                episodeId: row.episode_id,
                windowTitle: row.window_title
                  ? this.unsealIfSealed(row.window_title, `ep:${row.episode_id}:window_title`)
                  : "",
                fileUri: row.file_uri
                  ? this.unsealIfSealed(row.file_uri, `ep:${row.episode_id}:file_uri`)
                  : "",
                calendarEvent: row.calendar_event
                  ? this.unsealIfSealed(row.calendar_event, `ep:${row.episode_id}:calendar_event`)
                  : "",
                participantsJson: row.participants_json
                  ? this.unsealIfSealed(row.participants_json, `ep:${row.episode_id}:participants`)
                  : "[]",
                transcriptExcerpt: row.transcript_excerpt
                  ? this.unsealIfSealed(row.transcript_excerpt, `ep:${row.episode_id}:transcript`)
                  : "",
                url: row.url ? this.unsealIfSealed(row.url, `ep:${row.episode_id}:url`) : "",
              }))
          : [];

        const connectorItems = store.hasTable("connector_items")
          ? store
              .all<{
                id: string;
                source_uri: string;
                title: string;
                text: string;
                tags_json: string;
                metadata_json: string;
              }>(
                "SELECT id, source_uri, title, text, tags_json, metadata_json FROM connector_items",
              )
              .map((row) => ({
                id: row.id,
                sourceUri: this.unsealIfSealed(row.source_uri, `conn:${row.id}:source_uri`),
                title: row.title ? this.unsealIfSealed(row.title, `conn:${row.id}:title`) : "",
                text: this.unsealIfSealed(row.text, `conn:${row.id}:text`),
                tagsJson: this.unsealIfSealed(row.tags_json, `conn:${row.id}:tags`),
                metadataJson: this.unsealIfSealed(row.metadata_json, `conn:${row.id}:metadata`),
              }))
          : [];

        const screenTimeline = store.hasTable("screen_timeline")
          ? store
              .all<{ id: number; app: string; title: string; url: string; path: string }>(
                "SELECT id, app, title, url, path FROM screen_timeline",
              )
              .map((row) => ({
                id: row.id,
                app: this.unsealIfSealed(row.app, `st:${row.id}:app`),
                title: row.title ? this.unsealIfSealed(row.title, `st:${row.id}:title`) : "",
                url: row.url ? this.unsealIfSealed(row.url, `st:${row.id}:url`) : "",
                path: row.path ? this.unsealIfSealed(row.path, `st:${row.id}:path`) : "",
              }))
          : [];

        const actions = store.hasTable("actions")
          ? store
              .all<{ id: number; detail: string }>("SELECT id, detail FROM actions")
              .map((row) => ({
                id: row.id,
                detail: this.unsealIfSealed(row.detail, `action:${row.id}:detail`),
              }))
          : [];

        storeSnapshots.push({
          store,
          turns,
          facts,
          edges,
          ownerRules,
          episodes,
          episodeContexts,
          connectorItems,
          screenTimeline,
          actions,
          extra: snapshotExtraColumns(store, this),
        });
      }

      const prevPassphrase = this.passphrase;
      const prevRawMasterKey = this.rawMasterKey ? Buffer.from(this.rawMasterKey) : null;
      const prevFieldSalt = this.fieldSalt ? Buffer.from(this.fieldSalt) : null;
      const prevBlindKeyCache = this.blindKeyCache ? Buffer.from(this.blindKeyCache) : null;
      const useOsKeyring =
        typeof newKeyOrPassphrase !== "string" &&
        this.keyring !== undefined &&
        this.secretBackendResolution.backend === "os-keyring";
      let prevKeyringSecret: Buffer | null = null;
      if (useOsKeyring && this.keyring) {
        try {
          const existingSecret = this.keyring.getSecret(this.keyringId());
          prevKeyringSecret = existingSecret ? Buffer.from(existingSecret) : prevRawMasterKey;
        } catch (error) {
          throw this.wrapKeyringError(error, detectExistingCiphertextSync(this.dataDir));
        }
      }

      const prevLegacyPassphrase = this.legacyPassphrase;
      const prevPreviousMasterKey = this.previousMasterKey
        ? Buffer.from(this.previousMasterKey)
        : null;
      const prevKeyChangeLooked = this.keyChangeLooked;
      const keepPassphrase =
        options.keepPassphrase === true &&
        typeof newKeyOrPassphrase !== "string" &&
        prevPassphrase !== null;
      // Key slots that wrapped the old key are replaced: for a new data key, by slots for it
      // (with a new pending recovery key); for the portable passphrase format, by the store id alone.
      const keySlotsPath = join(this.dataDir, KEY_SLOTS_FILE);
      const origKeySlots = this.peekKeySlots(true);
      const origKeySlotsBytes = origKeySlots ? readFileNoFollowSync(keySlotsPath) : null;
      let nextKeySlots: KeySlotsFile | null = null;
      let nextRecoverySecret: Buffer | null = null;
      if (typeof newKeyOrPassphrase === "string") {
        if (origKeySlots) {
          nextKeySlots = { magic: KEY_SLOTS_MAGIC, version: 1, storeId: origKeySlots.storeId };
        }
      } else if (origKeySlots || keepPassphrase) {
        const fresh = this.freshKeySlots(
          Buffer.from(newKeyOrPassphrase),
          origKeySlots?.storeId ?? newStoreId(),
          keepPassphrase ? prevPassphrase : null,
        );
        nextKeySlots = fresh.slots;
        nextRecoverySecret = fresh.recoverySecret;
      }
      const journal = this.keyChangeJournalFor(
        origKeySlots,
        nextKeySlots,
        prevRawMasterKey,
        prevPassphrase,
        newKeyOrPassphrase,
        keepPassphrase,
      );
      let keySlotsReplaced = false;

      const restoreInMemoryKeyState = (): void => {
        this.scryptCache.clear();
        this.passphrase = prevPassphrase;
        this.rawMasterKey = prevRawMasterKey ? Buffer.from(prevRawMasterKey) : null;
        this.previousMasterKey = prevPreviousMasterKey ? Buffer.from(prevPreviousMasterKey) : null;
        this.keyChangeLooked = prevKeyChangeLooked;
        this.fieldSalt = prevFieldSalt ? Buffer.from(prevFieldSalt) : null;
        this.blindKeyCache = prevBlindKeyCache ? Buffer.from(prevBlindKeyCache) : null;
        this.legacyPassphrase = prevLegacyPassphrase;
        this.keySlotsCache = origKeySlots;
      };

      const stagedFiles: {
        item: (typeof pending)[number];
        tmpPath: string;
      }[] = [];
      const committedRenames: typeof stagedFiles = [];
      const movedAside: { item: (typeof damaged)[number]; asidePath: string }[] = [];
      const mutatedStores: StoreRotationSnapshot[] = [];
      let keyringUpdated = false;
      let recoveryEnvelopeRemoved = false;

      try {
        // 1. Switch in-memory key material first (without touching external keyring or disk yet).
        this.scryptCache.clear();
        this.blindKeyCache = null;
        this.fieldSalt = null;
        if (typeof newKeyOrPassphrase !== "string") {
          this.passphrase = keepPassphrase ? prevPassphrase : null;
          this.rawMasterKey = Buffer.from(newKeyOrPassphrase);
          this.legacyPassphrase = false;
        } else {
          this.passphrase = newKeyOrPassphrase;
          this.rawMasterKey = null;
          this.legacyPassphrase = true;
        }
        this.keyChangeLooked = true;

        // 2. Stage all new `.enc` temp files in `dataDir` (each on the disk before it is renamed
        // into place) before mutating keyring or SQLite.
        for (const item of pending) {
          await this.assertNotSymlink(item.targetPath);
          const reWrapped = this.seal(item.plaintext, item.name);
          const encoded = Buffer.from(JSON.stringify(reWrapped, null, 2), "utf8");
          if (!this.unseal(encoded.toString("utf8"), item.name).equals(item.plaintext)) {
            throw new Error(`Key rotation verification failed for staged "${item.name}".`);
          }
          const tmpPath = tempPathBeside(item.targetPath);
          await writeFlushedFile(tmpPath, encoded);
          stagedFiles.push({ item, tmpPath });
        }

        // 2b. Before any of her data changes, the key slots say how to open both the old seals
        // and the new ones (`keyChange`, `resealPending`), on the disk: a crash from here on
        // leaves every file openable, and the next start finishes the change.
        if (journal !== null) {
          await this.writeAtomicPrivate(keySlotsPath, encodeKeySlots(journal));
          keySlotsReplaced = true;
          this.keySlotsCache = journal;
        }
        crashPointForTests("key-change:after-journal");
        await pausePointForTests("key-change:after-journal");

        // 3. Re-seal SQLite stores and strictly vacuum + truncate WAL.
        for (const snap of storeSnapshots) {
          mutatedStores.push(snap);
          this.applyStoreRotationSnapshot(snap, memoriesById);
          snap.store.vacuum({ strict: true });
        }
        crashPointForTests("key-change:after-her-db");

        // 4. Persist OS keyring secret after staging & SQLite vacuum succeed.
        if (useOsKeyring && this.keyring && typeof newKeyOrPassphrase !== "string") {
          let kept: Buffer | null;
          try {
            this.keyring.setSecret(this.keyringId(), Buffer.from(newKeyOrPassphrase));
            keyringUpdated = true;
            kept = this.keyring.getSecret(this.keyringId());
          } catch (error) {
            throw this.wrapKeyringError(error, detectExistingCiphertextSync(this.dataDir));
          }
          // The slots that end the change name no other place for the new key: a keyring that
          // took it without keeping it would leave it nowhere.
          if (!kept || !kept.equals(Buffer.from(newKeyOrPassphrase))) {
            throw new KeyUnavailableError({
              reason: "keyring_locked",
              dataDir: this.dataDir,
              existingCiphertextFiles: detectExistingCiphertextSync(this.dataDir),
              message: `The OS keyring did not keep the new key for "${this.dataDir}", so the key change was stopped. Her data opens as it did before.`,
            });
          }
        }
        crashPointForTests("key-change:after-keyring");

        // 5. Set damaged self-checked files aside, each with a note in its place; then
        // atomically finalize staged `.enc` renames and invalidate stale recovery envelope.
        for (const item of damaged) {
          // Named at random and with no time in the note: both are readable to anyone
          // holding the disk, and neither should say when her key was changed.
          const keptAs = `${item.name}.unopened-${randomBytes(8).toString("hex")}`;
          const asidePath = join(this.dataDir, keptAs);
          const note = setAsideNoteFor(item.name, keptAs);
          const why = setAsideWhy(item.name, keptAs);
          await this.assertNotSymlink(item.targetPath);
          await rename(item.targetPath, asidePath);
          movedAside.push({ item, asidePath });
          await this.writeAtomicPrivate(
            item.targetPath,
            Buffer.from(`${JSON.stringify(note, null, 2)}\n`, "utf8"),
          );
          setAside.push({ name: item.name, keptAs, why });
        }
        for (const staged of stagedFiles) {
          await this.assertNotSymlink(staged.item.targetPath);
          await renameReplacing(staged.tmpPath, staged.item.targetPath);
          committedRenames.push(staged);
        }
        if (origRecoveryEnvelope !== null) {
          const envelopePath = join(this.dataDir, RECOVERY_ENVELOPE_FILE);
          await this.assertNotSymlink(envelopePath);
          await rm(envelopePath, { force: true });
          recoveryEnvelopeRemoved = true;
        }
        // Every rename on the disk before the slots stop saying how to open the old seals.
        await syncFolder(this.dataDir);
        crashPointForTests("key-change:after-files");
        if (nextKeySlots !== null) {
          await this.writeAtomicPrivate(keySlotsPath, encodeKeySlots(nextKeySlots));
          keySlotsReplaced = true;
          this.keySlotsCache = nextKeySlots;
          if (nextRecoverySecret !== null) {
            this.pendingRecoverySecret?.fill(0);
            this.pendingRecoverySecret = nextRecoverySecret;
          }
        }
        this.previousMasterKey = null;
      } catch (error) {
        // Whether every file is back under the previous key; until it is, key slots that open
        // both keys stay in place (`keyChange`, `resealPending`): the next start finishes it.
        let rolledBack = true;
        // Clean up any unrenamed staged temp files.
        for (const staged of stagedFiles) {
          await rm(staged.tmpPath, { force: true }).catch(() => undefined);
        }
        // Best-effort restore any `.enc` files that were already renamed.
        for (const committed of committedRenames) {
          await this.writeAtomicPrivate(committed.item.targetPath, committed.item.origBytes).catch(
            () => {
              rolledBack = false;
            },
          );
        }
        // What was set aside goes back to its place, over the note left there.
        // (If it cannot be moved back it stays set aside, with its note: it opened with
        // neither key, so this leaves nothing half-rotated.)
        for (const moved of movedAside) {
          await rename(moved.asidePath, moved.item.targetPath).catch(() => {
            console.warn(
              `[encrypted-store] ${basename(moved.item.targetPath)} stays set aside as ${basename(moved.asidePath)}: it could not be moved back.`,
            );
          });
        }
        if (recoveryEnvelopeRemoved && origRecoveryEnvelope !== null) {
          await this.writeAtomicPrivate(
            join(this.dataDir, RECOVERY_ENVELOPE_FILE),
            origRecoveryEnvelope,
          ).catch(() => undefined);
        }
        // Restore in-memory key state back to the previous key.
        restoreInMemoryKeyState();
        // Best-effort restore keyring secret if it was mutated.
        if (keyringUpdated && this.keyring && prevKeyringSecret) {
          try {
            this.keyring.setSecret(this.keyringId(), Buffer.from(prevKeyringSecret));
          } catch {
            // Preserve original failure error. The keyring keeps the new key, which the
            // journal still opens the old one with.
            rolledBack = false;
          }
        }
        // Re-seal any mutated SQLite stores back to the previous key.
        for (const snap of mutatedStores) {
          try {
            this.applyStoreRotationSnapshot(snap, memoriesById);
            if (!snap.store.vacuum({ strict: false })) {
              snap.store.settle();
            }
          } catch {
            rolledBack = false;
            // Preserve original failure error.
          }
        }
        if (keySlotsReplaced && rolledBack) {
          await (
            origKeySlotsBytes !== null
              ? this.writeAtomicPrivate(keySlotsPath, origKeySlotsBytes)
              : rm(keySlotsPath, { force: true })
          ).catch(() => undefined);
        } else if (keySlotsReplaced) {
          // Looked at again at the next use: the journal on the disk opens both keys.
          this.keySlotsCache = undefined;
          this.keyChangeLooked = false;
        }
        throw error;
      }

      for (const entry of setAside) console.warn(`[encrypted-store] ${entry.why}`);
      return { rotatedFiles: pending.length, rotatedStores: storeSnapshots.length, setAside };
    } finally {
      if (tempStore && tempStore.isOpen) {
        tempStore.close();
      }
    }
  }
}

const BLIND_TOKEN_RE = /^bt_[0-9a-f]{24}$/;

/**
 * What tells one pre-migration backup from another. Random: a file name is readable to
 * anyone holding the disk, so it does not say when the migration happened.
 */
function migrationTimestamp(): string {
  return randomBytes(8).toString("hex");
}

function isRowFtsUnblinded(words: unknown): boolean {
  if (typeof words !== "string") return false;
  const trimmed = words.trim();
  if (!trimmed) return false;
  for (const tok of trimmed.split(/\s+/)) {
    if (tok && !BLIND_TOKEN_RE.test(tok)) return true;
  }
  return false;
}

function hasUnblindedFtsRows(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`SELECT ${column} AS w FROM ${table}`).all() as { w?: unknown }[];
  for (const row of rows) {
    if (isRowFtsUnblinded(row.w)) return true;
  }
  return false;
}

function listDatabaseTables(db: DatabaseSync): Set<string> {
  return new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name?: unknown }[]
    )
      .map((row) => (typeof row.name === "string" ? row.name : ""))
      .filter(Boolean),
  );
}

/** The tables of `db` that hold values (or search words) that are not sealed. */
export function listUnsealedTablesInDatabase(db: DatabaseSync): string[] {
  const tables = listDatabaseTables(db);
  const found: string[] = [];

  if (
    tables.has("turns") &&
    db
      .prepare("SELECT 1 AS hit FROM turns WHERE said NOT LIKE 'enc:v1:%' OR reply NOT LIKE 'enc:v1:%' LIMIT 1")
      .get() !== undefined
  ) {
    found.push("turns");
  }
  if (tables.has("turn_words") && hasUnblindedFtsRows(db, "turn_words", "words")) {
    found.push("turn_words");
  }

  if (
    tables.has("memory_facts") &&
    db
      .prepare(
        `SELECT 1 AS hit FROM memory_facts
         WHERE text NOT LIKE 'enc:v1:%'
            OR (subject != '' AND subject NOT LIKE 'enc:v1:%')
            OR (field != '' AND field NOT LIKE 'enc:v1:%')
            OR (value != '' AND value NOT LIKE 'enc:v1:%')
            OR (quarantine_reason IS NOT NULL AND quarantine_reason != '' AND quarantine_reason NOT LIKE 'enc:v1:%')
         LIMIT 1`,
      )
      .get() !== undefined
  ) {
    found.push("memory_facts");
  }
  if (tables.has("memory_words") && hasUnblindedFtsRows(db, "memory_words", "words")) {
    found.push("memory_words");
  }
  if (
    tables.has("memory_trigrams") &&
    db.prepare("SELECT 1 AS hit FROM memory_trigrams LIMIT 1").get() !== undefined
  ) {
    found.push("memory_trigrams");
  }

  if (
    tables.has("memory_edges") &&
    db
      .prepare(
        `SELECT 1 AS hit FROM memory_edges
         WHERE source_entity NOT LIKE 'enc:v1:%'
            OR relation NOT LIKE 'enc:v1:%'
            OR target_entity NOT LIKE 'enc:v1:%'
            OR (namespace != '' AND namespace NOT LIKE 'enc:v1:%')
         LIMIT 1`,
      )
      .get() !== undefined
  ) {
    found.push("memory_edges");
  }

  if (
    tables.has("owner_rules") &&
    db.prepare("SELECT 1 AS hit FROM owner_rules WHERE text NOT LIKE 'enc:v1:%' LIMIT 1").get() !==
      undefined
  ) {
    found.push("owner_rules");
  }

  if (
    tables.has("episodes") &&
    db.prepare("SELECT 1 AS hit FROM episodes WHERE summary NOT LIKE 'enc:v1:%' LIMIT 1").get() !==
      undefined
  ) {
    found.push("episodes");
  }
  if (
    tables.has("episode_contexts") &&
    db
      .prepare(
        `SELECT 1 AS hit FROM episode_contexts
         WHERE (window_title != '' AND window_title NOT LIKE 'enc:v1:%')
            OR (file_uri != '' AND file_uri NOT LIKE 'enc:v1:%')
            OR (calendar_event != '' AND calendar_event NOT LIKE 'enc:v1:%')
            OR (participants_json != '' AND participants_json NOT LIKE 'enc:v1:%')
            OR (transcript_excerpt != '' AND transcript_excerpt NOT LIKE 'enc:v1:%')
            OR (url != '' AND url NOT LIKE 'enc:v1:%')
         LIMIT 1`,
      )
      .get() !== undefined
  ) {
    found.push("episode_contexts");
  }
  if (tables.has("episode_words") && hasUnblindedFtsRows(db, "episode_words", "words")) {
    found.push("episode_words");
  }

  if (
    tables.has("connector_items") &&
    db
      .prepare(
        `SELECT 1 AS hit FROM connector_items
         WHERE source_uri NOT LIKE 'enc:v1:%'
            OR (title != '' AND title NOT LIKE 'enc:v1:%')
            OR text NOT LIKE 'enc:v1:%'
            OR tags_json NOT LIKE 'enc:v1:%'
            OR metadata_json NOT LIKE 'enc:v1:%'
         LIMIT 1`,
      )
      .get() !== undefined
  ) {
    found.push("connector_items");
  }
  if (tables.has("connector_words") && hasUnblindedFtsRows(db, "connector_words", "words")) {
    found.push("connector_words");
  }

  if (
    tables.has("screen_timeline") &&
    db
      .prepare(
        `SELECT 1 AS hit FROM screen_timeline
         WHERE app NOT LIKE 'enc:v1:%'
            OR (title != '' AND title NOT LIKE 'enc:v1:%')
            OR (url != '' AND url NOT LIKE 'enc:v1:%')
            OR (path != '' AND path NOT LIKE 'enc:v1:%')
         LIMIT 1`,
      )
      .get() !== undefined
  ) {
    found.push("screen_timeline");
  }

  if (
    tables.has("actions") &&
    db.prepare("SELECT 1 AS hit FROM actions WHERE detail NOT LIKE 'enc:v1:%' LIMIT 1").get() !==
      undefined
  ) {
    found.push("actions");
  }

  // The columns sealed since (sealedColumns.ts): episode apps, action tools, orders, games, vectors.
  for (const table of listUnsealedExtraTables(db)) {
    if (!found.includes(table)) found.push(table);
  }
  return found;
}

export function hasUnsealedDataInDatabase(db: DatabaseSync): boolean {
  return listUnsealedTablesInDatabase(db).length > 0;
}

/**
 * Written once every row of a database is sealed and bound to its row. After that, a value
 * found unsealed was not written by this store and is refused rather than sealed.
 */
// v3: the columns of sealedColumns.ts are sealed too. A database an older build marked still
// holds them in plain text, so it is sealed once more instead of being refused.
// v4: the cost audit's seen_summary and disclosed_targets joined them.
// v5: layout 6. Every other column a row had is in its sealed `meta`, and the columns SQL
// looks rows up by hold keyed digests.
const SEALED_ROWS_MARKER = "sealed-rows:v5";

/**
 * Whether a note is one she may bring up: still valid, not set aside, not from outside text.
 * A note whose `meta` could not be read (null) is not: what cannot be checked is not indexed.
 */
function factMetaIsActive(meta: RowMeta | null): boolean {
  return (
    meta !== null &&
    metaText(meta, "validUntil") === null &&
    !metaFlag(meta, "quarantined") &&
    metaText(meta, "provenanceClass") !== "outside_tainted"
  );
}
export const ACCEPT_UNSEALED_ROWS_ENV = "ASTRA_NAVI_ACCEPT_UNSEALED_ROWS";

export function acceptUnsealedRowsFromEnv(): boolean {
  return process.env[ACCEPT_UNSEALED_ROWS_ENV] === "1";
}

/**
 * A separate confirmation, on top of `ASTRA_NAVI_ACCEPT_UNSEALED_ROWS`, before owner rules
 * found in a leftover plain memory file are adopted: they steer her behaviour.
 */
export const ACCEPT_LEFTOVER_OWNER_RULES_ENV = "ASTRA_NAVI_ACCEPT_LEFTOVER_OWNER_RULES";

export function acceptLeftoverOwnerRulesFromEnv(): boolean {
  return process.env[ACCEPT_LEFTOVER_OWNER_RULES_ENV] === "1";
}

/** True once every row of the database has been sealed (and must stay so). */
export function hasSealedRowsMarker(db: DatabaseSync): boolean {
  if (!listDatabaseTables(db).has("brought_over")) return false;
  return (
    db.prepare("SELECT 1 AS hit FROM brought_over WHERE what = ?").get(SEALED_ROWS_MARKER) !==
    undefined
  );
}

/**
 * Whether `db`, which lacks the note that every row is sealed, is a plain her.db: one without
 * any of her sealed-rows notes (an older version that sealed nothing), or one whose words (what
 * was said and replied, notes, owner rules, episode summaries, graph edges) are in the clear,
 * which an older version that sealed rows never left. An older version's her.db, sealed in
 * part, is brought forward and sealed the rest of the way; a plain one only when it is hers
 * (`sealStoreRowsInTransaction`). A note is a plain row, and words copied in sealed were hers.
 */
export function isPlainHerDb(db: DatabaseSync): boolean {
  const tables = listDatabaseTables(db);
  if (
    !tables.has("brought_over") ||
    db
      .prepare("SELECT 1 AS hit FROM brought_over WHERE what LIKE 'sealed-rows:%' LIMIT 1")
      .get() === undefined
  ) {
    return true;
  }
  const clear: readonly (readonly [string, string])[] = [
    ["turns", "said NOT LIKE 'enc:v1:%' OR reply NOT LIKE 'enc:v1:%'"],
    ["memory_facts", "text NOT LIKE 'enc:v1:%'"],
    ["owner_rules", "text NOT LIKE 'enc:v1:%'"],
    ["episodes", "summary NOT LIKE 'enc:v1:%'"],
    [
      "memory_edges",
      "source_entity NOT LIKE 'enc:v1:%' OR relation NOT LIKE 'enc:v1:%' OR target_entity NOT LIKE 'enc:v1:%'",
    ],
  ];
  return clear.some(
    ([table, where]) =>
      tables.has(table) &&
      db.prepare(`SELECT 1 AS hit FROM ${table} WHERE ${where} LIMIT 1`).get() !== undefined,
  );
}

/**
 * Whether the her.db at `dbPath` holds rows that are not sealed (one an older version left plain,
 * as opposed to a new or sealed one). Looked at without changing the file or its side files.
 */
export function herDbHoldsUnsealedRowsSync(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false;
  const probe = withSqliteProbeHandle(dbPath, (db) => hasUnsealedDataInDatabase(db));
  return probe.ok && probe.value;
}

/**
 * Whether the her.db at `dbPath` was last opened by an older version that sealed her words but
 * not yet every row (it has none of this version's note that every row is sealed, and is not
 * plain: `isPlainHerDb`). Looked at without changing the file or its side files.
 */
export function isOlderSealedHerDbSync(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false;
  const probe = withSqliteProbeHandle(
    dbPath,
    (db) => !hasSealedRowsMarker(db) && !isPlainHerDb(db),
  );
  return probe.ok && probe.value;
}

function sealedTokenContext(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.startsWith(SEALED_FIELD_PREFIX)) return undefined;
  try {
    const obj: unknown = JSON.parse(
      Buffer.from(value.slice(SEALED_FIELD_PREFIX.length), "base64").toString("utf8"),
    );
    return isRecord(obj) && typeof obj["context"] === "string" ? obj["context"] : undefined;
  } catch {
    return undefined;
  }
}

/** True when some turn is still sealed with a context that is not bound to its row. */
function hasLegacyTurnContexts(db: DatabaseSync): boolean {
  if (!listDatabaseTables(db).has("turns")) return false;
  const rows = db
    .prepare("SELECT said, reply FROM turns WHERE said LIKE 'enc:v1:%' OR reply LIKE 'enc:v1:%'")
    .all() as { said?: unknown; reply?: unknown }[];
  return rows.some(
    (row) =>
      sealedTokenContext(row.said) === LEGACY_TURN_CONTEXTS.said ||
      sealedTokenContext(row.reply) === LEGACY_TURN_CONTEXTS.reply,
  );
}

/**
 * A plain (unencrypted) file with content the encrypted store lacks sits next to it, e.g.
 * `memory.json` beside `memory.enc`. It may have been written by an older version after a
 * downgrade, or planted by anyone who can write to the folder, so it is not loaded and is
 * left untouched unless the user opts in.
 */
export class UnsealedFileRefusedError extends Error {
  readonly code = "UNSEALED_FILE_REFUSED" as const;
  readonly file: string;
  constructor(file: string, what: string, hint?: string) {
    super(
      `"${file}" is not encrypted and holds ${what} that the encrypted data does not have. It was written by an older version of Astra Navi or by someone changing the folder, so it was not loaded, and it was left untouched. To bring it in, start Astra Navi once with ${ACCEPT_UNSEALED_ROWS_ENV}=1 (it is added as new, imported entries and never replaces existing ones), or move the file out of the folder.${hint ? ` ${hint}` : ""}`,
    );
    this.name = "UnsealedFileRefusedError";
    this.file = file;
  }
}

/** Unsealed rows turned up in a database whose rows had all been sealed. Nothing was changed. */
export class UnsealedRowsRefusedError extends Error {
  readonly code = "UNSEALED_ROWS_REFUSED" as const;
  readonly tables: string[];
  constructor(tables: readonly string[]) {
    super(
      `her.db contains rows that are not encrypted (${tables.join(", ")}), although every row had been encrypted before. They were written by an older version of Astra Navi or by someone changing the file, so they were not loaded, and nothing was changed. To keep them, start Astra Navi once with ${ACCEPT_UNSEALED_ROWS_ENV}=1 and they will be encrypted.`,
    );
    this.name = "UnsealedRowsRefusedError";
    this.tables = [...tables];
  }
}

/**
 * @param unmarkedRowsAreHers Whether unsealed rows in a file without the sealed-rows note are
 *   hers (the plain her.db an older version left when her data was first sealed): otherwise
 *   they are refused too, and nothing is copied (see `sealStoreRowsInTransaction`).
 */
export function probeSqliteMigrationNeedSync(
  dbPath: string,
  layoutVersion: number,
  enc: EncryptedStore | null,
  unmarkedRowsAreHers = false,
): { foundVersion: number; needsSchemaUpgrade: boolean; needsSealMigration: boolean } {
  const probe = withSqliteProbeHandle(dbPath, (db) => {
    const foundVersion = Number(db.prepare("PRAGMA user_version").get()?.["user_version"] ?? 0);
    const needsSchemaUpgrade = foundVersion > 0 && foundVersion < layoutVersion;
    let needsSealMigration = false;
    if (enc !== null) {
      // Refused rows get no copy (nothing is changed) unless explicitly accepted.
      needsSealMigration = sealingWouldChangeRows(
        db,
        acceptUnsealedRowsFromEnv(),
        unmarkedRowsAreHers,
      );
    }
    return { foundVersion, needsSchemaUpgrade, needsSealMigration };
  });

  if (!probe.ok && probe.symlinkRefused) {
    throw probe.error;
  }
  if (probe.empty) {
    return { foundVersion: 0, needsSchemaUpgrade: false, needsSealMigration: false };
  }
  if (!probe.ok) {
    return { foundVersion: 0, needsSchemaUpgrade: false, needsSealMigration: false };
  }
  return probe.value;
}

const PRE_MIGRATION_BACKUP_RE = /^pre-migration\.[^/\\]+\.enc$/;
const PLAINTEXT_DB_BACKUP_RE = /^her\.db\.pre-v\d+\.[^/\\]+\.bak$/;

/** The pre-migration backups in `dataDir`: whole copies of earlier data, made before a migration. */
export function listPreMigrationBackups(dataDir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(resolve(dataDir), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        (PRE_MIGRATION_BACKUP_RE.test(entry.name) || PLAINTEXT_DB_BACKUP_RE.test(entry.name)),
    )
    .map((entry) => entry.name)
    .sort();
}

/**
 * Deletes the pre-migration backups in `dataDir`. They hold everything as it was before a
 * migration, so once something has been forgotten they would be the only place it survived.
 */
export async function purgePreMigrationBackups(dataDir: string): Promise<string[]> {
  const removed: string[] = [];
  for (const name of listPreMigrationBackups(dataDir)) {
    const full = join(resolve(dataDir), name);
    const st = await lstat(full).catch(() => null);
    if (!st || !st.isFile()) continue;
    await rm(full, { force: true });
    removed.push(name);
  }
  return removed;
}

/** An older version's stamp: `2026-11-02T10-11-12-123Z`, then a few random hex digits. */
const TIMED_STAMP = String.raw`\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{6,8}`;
const TIMED_BACKUP_RE = new RegExp(String.raw`^pre-migration\.([^/\\]+)\.${TIMED_STAMP}\.enc$`);
const TIMED_QUARANTINE_RE = new RegExp(`^${TIMED_STAMP}$`);
const TIMED_UNOPENED_RE = /^(.+\.unopened-)\d{13}$/;

/**
 * Writes a recovery envelope again without the time an older version recorded in it. The
 * time was never part of what is sealed, so the envelope opens as before. True when it did.
 */
async function dropRecoveryEnvelopeTime(folder: string): Promise<boolean> {
  const file = join(folder, RECOVERY_ENVELOPE_FILE);
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readFileNoFollow(file)).toString("utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!isRecord(parsed) || !("createdAt" in parsed)) return false;
  const kept = Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== "createdAt"));
  writeAtomicPrivateFileSync(folder, file, Buffer.from(JSON.stringify(kept, null, 2), "utf8"));
  return true;
}

/** The same for the copy of the key slots "Start fresh" keeps beside what it set aside. */
async function dropKeySlotsCopyTime(folder: string): Promise<boolean> {
  const file = join(folder, KEY_SLOTS_FILE);
  let raw: string;
  try {
    raw = (await readFileNoFollow(file)).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const slots = parseKeySlotsFile(raw);
  if (!SLOTS_WITH_CLOCK_TIME.has(slots)) return false;
  writeAtomicPrivateFileSync(folder, file, encodeKeySlots(slots));
  return true;
}

/**
 * Takes out the clock times an older version left readable beside her sealed files: in
 * the names of the folders "Start fresh" moved locked data into, of the files that would
 * not open and of the backups made before a migration, and inside the recovery envelope
 * and the key slots kept with data set aside. A name is readable to anyone holding the
 * disk, and these said when the user started over, when a file was found damaged and when
 * her data was brought forward. Folders and unopened files are renamed (their bytes are
 * not hers to open); a backup is sealed again under its new name, since a sealed file is
 * bound to its name, and the old one removed only once the new one reads back the same.
 * Needs her key, so it runs after her data is unlocked: a start that stays locked changes
 * nothing. Each thing is tried on its own: what cannot be replaced is left for the next
 * start and named in the error thrown at the end. Returns what was replaced.
 */
/**
 * The folder a list of rejected settings that no longer opens is moved to
 * (`sealedConfigFile.ts`). Not the data folder itself: a key change re-seals every sealed
 * file there and stops at one it cannot open.
 */
export const UNOPENED_SETTINGS_DIR = "config-rejected-unopened";
/** Larger than any set-aside note: a file this size is sealed data, never read as a note. */
const SET_ASIDE_NOTE_MAX_BYTES = 4096;
/** What a development build called a file it moved there: by the clock time. */
const TIMED_UNOPENED_SETTINGS_RE = /^(.+\.enc\.)\d{13}$/;

export async function dropOldClockTimes(enc: EncryptedStore): Promise<string[]> {
  const dataDir = resolve(enc.dataDir);
  const replaced: string[] = [];
  const failed: string[] = [];
  const untimed = (): string => randomBytes(8).toString("hex");
  const attempt = async (what: string, fn: () => Promise<boolean>): Promise<void> => {
    try {
      if (await fn()) replaced.push(what);
    } catch (error) {
      failed.push(`${what} (${error instanceof Error ? error.message : String(error)})`);
    }
  };

  let entries: Dirent[] = [];
  try {
    entries = await readdir(dataDir, { withFileTypes: true });
  } catch {
    // No data folder yet.
  }
  for (const entry of entries) {
    // A link is never followed: `isFile` is false for one.
    if (!entry.isFile()) continue;
    const unopened = TIMED_UNOPENED_RE.exec(entry.name);
    const backup = TIMED_BACKUP_RE.exec(entry.name);
    if (unopened) {
      await attempt(entry.name, async () => {
        const keptAs = `${unopened[1] ?? ""}${untimed()}`;
        // The note a key change left in the file's place names it, and said when. Written
        // first: if the rename then fails, the next start does both again.
        const owner = (unopened[1] ?? "").replace(/\.unopened-$/, "");
        const notePath = join(dataDir, owner);
        const raw = await readFileNoFollow(notePath).catch(() => null);
        if (raw !== null && isSetAsideNoteText(raw.toString("utf8"))) {
          const note = setAsideNoteFor(owner, keptAs);
          writeAtomicPrivateFileSync(
            dataDir,
            notePath,
            Buffer.from(`${JSON.stringify(note, null, 2)}\n`, "utf8"),
          );
        }
        await rename(join(dataDir, entry.name), join(dataDir, keptAs));
        return true;
      });
    } else if (backup) {
      await attempt(entry.name, async () => {
        const bytes = await enc.readEncrypted(entry.name);
        const name = `pre-migration.${backup[1] ?? "data"}.${untimed()}.enc`;
        await enc.writeEncrypted(name, bytes);
        if (!(await enc.readEncrypted(name)).equals(bytes)) {
          await rm(join(dataDir, name), { force: true });
          throw new Error("it did not read back the same under its new name");
        }
        await rm(join(dataDir, entry.name), { force: true });
        return true;
      });
    } else if (entry.name === RECOVERY_ENVELOPE_FILE) {
      await attempt(entry.name, () => dropRecoveryEnvelopeTime(dataDir));
    } else if (entry.name.endsWith(".enc")) {
      // A note an older version left in a set-aside file's place kept a sentence and when it
      // was written: rewritten to names only. A note is small; a sealed file is not read here.
      const path = join(dataDir, entry.name);
      const size = (await lstat(path).catch(() => null))?.size ?? Infinity;
      if (size > SET_ASIDE_NOTE_MAX_BYTES) continue;
      const raw = await readFileNoFollow(path).catch(() => null);
      if (raw === null) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        continue;
      }
      const note = readSetAsideNote(parsed);
      if (!note || !setAsideNoteHasMore(parsed)) continue;
      await attempt(entry.name, () => {
        writeAtomicPrivateFileSync(
          dataDir,
          path,
          Buffer.from(
            `${JSON.stringify(setAsideNoteFor(note.name, note.keptAs), null, 2)}\n`,
            "utf8",
          ),
        );
        return Promise.resolve(true);
      });
    }
  }

  const unopenedSettings = join(dataDir, UNOPENED_SETTINGS_DIR);
  let setAside: Dirent[] = [];
  try {
    if ((await lstat(unopenedSettings)).isDirectory()) {
      setAside = await readdir(unopenedSettings, { withFileTypes: true });
    }
  } catch {
    // No such folder.
  }
  for (const entry of setAside) {
    const timed = entry.isFile() ? TIMED_UNOPENED_SETTINGS_RE.exec(entry.name) : null;
    if (!timed) continue;
    await attempt(`${UNOPENED_SETTINGS_DIR}/${entry.name}`, async () => {
      await rename(
        join(unopenedSettings, entry.name),
        join(unopenedSettings, `${timed[1] ?? ""}${untimed()}`),
      );
      return true;
    });
  }

  const quarantineRoot = join(dataDir, QUARANTINE_DIR_NAME);
  let folders: Dirent[] = [];
  try {
    // A link is never followed: only a real folder of hers is looked into.
    if ((await lstat(quarantineRoot)).isDirectory()) {
      folders = await readdir(quarantineRoot, { withFileTypes: true });
    }
  } catch {
    // No such folder.
  }
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    let name = folder.name;
    if (TIMED_QUARANTINE_RE.test(name)) {
      const renamed = `q-${untimed()}`;
      await attempt(`${QUARANTINE_DIR_NAME}/${name}`, async () => {
        await rename(join(quarantineRoot, name), join(quarantineRoot, renamed));
        name = renamed;
        return true;
      });
    }
    const inside = join(quarantineRoot, name);
    await attempt(`${QUARANTINE_DIR_NAME}/${name}/${KEY_SLOTS_FILE}`, () =>
      dropKeySlotsCopyTime(inside),
    );
    await attempt(`${QUARANTINE_DIR_NAME}/${name}/${RECOVERY_ENVELOPE_FILE}`, () =>
      dropRecoveryEnvelopeTime(inside),
    );
  }
  if (failed.length > 0) {
    throw new Error(`${failed.length} could not be replaced: ${failed.join("; ")}`);
  }
  return replaced;
}

export async function createEncryptedPreMigrationBackup(
  tag: string,
  sourcePath: string,
  enc: EncryptedStore,
): Promise<{ backupName: string; sourceBytes: Buffer }> {
  const sourceBytes = await readFileNoFollow(sourcePath);
  const backupName = `pre-migration.${tag}.${migrationTimestamp()}.enc`;
  await enc.writeEncrypted(backupName, sourceBytes);
  const verified = await enc.readEncrypted(backupName);
  if (!verified.equals(sourceBytes)) {
    throw new Error(`Pre-migration encrypted backup verification failed for "${backupName}".`);
  }
  return { backupName, sourceBytes };
}

export function createSqlitePreMigrationBackupSync(
  dbPath: string,
  foundVersion: number,
  enc: EncryptedStore | null,
): { backupPath: string } {
  const symErr = checkSqliteSymlinkError(dbPath);
  if (symErr) throw symErr;

  const walPath = `${dbPath}-wal`;
  let walSize = 0;
  try {
    const walSt = lstatSync(walPath);
    if (walSt.isSymbolicLink()) {
      throw new Error(`Refused symlink WAL file "${basename(walPath)}".`);
    }
    if (!walSt.isFile()) {
      throw new Error(`Refused non-regular WAL file "${basename(walPath)}".`);
    }
    walSize = walSt.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  let sourceBytes: Buffer;
  if (walSize > 0) {
    let bakDir: string | null = null;
    let tmpDb: DatabaseSync | null = null;
    try {
      bakDir = mkdtempSync(join(tmpdir(), "astra-db-bak-"));
      chmodSync(bakDir, 0o700);
      const tmpDbPath = join(bakDir, "her.db");
      const tmpWalPath = `${tmpDbPath}-wal`;
      copyFileSync(dbPath, tmpDbPath);
      copyFileSync(walPath, tmpWalPath);
      tmpDb = new DatabaseSync(tmpDbPath);
      tmpDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      tmpDb.close();
      tmpDb = null;
      sourceBytes = readFileSync(tmpDbPath);
    } finally {
      if (tmpDb) {
        try {
          tmpDb.close();
        } catch {
          // ignore close errors
        }
      }
      if (bakDir) {
        try {
          rmSync(bakDir, { recursive: true, force: true });
        } catch {
          // ignore temp cleanup errors
        }
      }
    }
  } else {
    sourceBytes = readFileNoFollowSync(dbPath);
  }

  const stamp = migrationTimestamp();
  if (enc !== null) {
    const backupName = `pre-migration.her-db.${stamp}.enc`;
    enc.writeEncryptedSync(backupName, sourceBytes);
    const verified = enc.readEncryptedSync(backupName);
    if (!verified.equals(sourceBytes)) {
      throw new Error(`Pre-migration encrypted backup verification failed for "${backupName}".`);
    }
    return { backupPath: join(enc.dataDir, backupName) };
  }

  const dir = dirname(dbPath);
  const backupName = `${basename(dbPath)}.pre-v${foundVersion}.${stamp}.bak`;
  const backupPath = join(dir, backupName);
  writeAtomicPrivateFileSync(dir, backupPath, sourceBytes);
  const expectedHash = createHash("sha256").update(sourceBytes).digest("hex");
  const actualHash = createHash("sha256").update(readFileNoFollowSync(backupPath)).digest("hex");
  if (actualHash !== expectedHash) {
    throw new Error(`Pre-migration backup SHA-256 verification failed for "${backupName}".`);
  }
  return { backupPath };
}

function verifyAllSealedRowsInStore(store: HerStore, enc: EncryptedStore): void {
  const unsealOrThrow = (val: string, ctx: string): void => {
    if (!enc.isSealedField(val)) {
      throw new Error(`Expected sealed field for "${ctx}" after migration.`);
    }
    enc.unsealField(val, ctx);
  };

  if (store.hasTable("turns")) {
    for (const row of store.all<{ id: number; said: string; reply: string }>("SELECT id, said, reply FROM turns")) {
      unsealOrThrow(row.said, turnFieldContext(row.id, "said"));
      unsealOrThrow(row.reply, turnFieldContext(row.id, "reply"));
    }
  }

  if (store.hasTable("memory_facts")) {
    for (const row of store.all<{
      id: string;
      subject: string;
      field: string;
      value: string;
      text: string;
      quarantine_reason: string | null;
    }>("SELECT id, subject, field, value, text, quarantine_reason FROM memory_facts")) {
      unsealOrThrow(row.text, `fact:${row.id}:text`);
      if (row.subject) unsealOrThrow(row.subject, `fact:${row.id}:subject`);
      if (row.field) unsealOrThrow(row.field, `fact:${row.id}:field`);
      if (row.value) unsealOrThrow(row.value, `fact:${row.id}:value`);
      if (row.quarantine_reason) unsealOrThrow(row.quarantine_reason, `fact:${row.id}:quarantine_reason`);
    }
  }

  if (store.hasTable("memory_edges")) {
    for (const row of store.all<{
      id: string;
      source_entity: string;
      relation: string;
      target_entity: string;
      namespace: string;
    }>("SELECT id, source_entity, relation, target_entity, namespace FROM memory_edges")) {
      unsealOrThrow(row.source_entity, `edge:${row.id}:source`);
      unsealOrThrow(row.relation, `edge:${row.id}:relation`);
      unsealOrThrow(row.target_entity, `edge:${row.id}:target`);
      if (row.namespace) unsealOrThrow(row.namespace, `edge:${row.id}:namespace`);
    }
  }

  if (store.hasTable("owner_rules")) {
    for (const row of store.all<{ id: string; text: string }>("SELECT id, text FROM owner_rules")) {
      unsealOrThrow(row.text, `owner_rule:${row.id}:text`);
    }
  }

  if (store.hasTable("episodes")) {
    for (const row of store.all<{ id: number; summary: string }>("SELECT id, summary FROM episodes")) {
      unsealOrThrow(row.summary, `ep:${row.id}:summary`);
    }
  }

  if (store.hasTable("episode_contexts")) {
    for (const row of store.all<{
      episode_id: number;
      window_title: string;
      file_uri: string;
      calendar_event: string;
      participants_json: string;
      transcript_excerpt: string;
      url: string;
    }>(
      "SELECT episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url FROM episode_contexts",
    )) {
      if (row.window_title) unsealOrThrow(row.window_title, `ep:${row.episode_id}:window_title`);
      if (row.file_uri) unsealOrThrow(row.file_uri, `ep:${row.episode_id}:file_uri`);
      if (row.calendar_event) unsealOrThrow(row.calendar_event, `ep:${row.episode_id}:calendar_event`);
      if (row.participants_json) unsealOrThrow(row.participants_json, `ep:${row.episode_id}:participants`);
      if (row.transcript_excerpt) unsealOrThrow(row.transcript_excerpt, `ep:${row.episode_id}:transcript`);
      if (row.url) unsealOrThrow(row.url, `ep:${row.episode_id}:url`);
    }
  }

  if (store.hasTable("connector_items")) {
    for (const row of store.all<{
      id: string;
      source_uri: string;
      title: string;
      text: string;
      tags_json: string;
      metadata_json: string;
    }>("SELECT id, source_uri, title, text, tags_json, metadata_json FROM connector_items")) {
      unsealOrThrow(row.source_uri, `conn:${row.id}:source_uri`);
      if (row.title) unsealOrThrow(row.title, `conn:${row.id}:title`);
      unsealOrThrow(row.text, `conn:${row.id}:text`);
      unsealOrThrow(row.tags_json, `conn:${row.id}:tags`);
      unsealOrThrow(row.metadata_json, `conn:${row.id}:metadata`);
    }
  }

  if (store.hasTable("screen_timeline")) {
    for (const row of store.all<{ id: number; app: string; title: string; url: string; path: string }>(
      "SELECT id, app, title, url, path FROM screen_timeline",
    )) {
      unsealOrThrow(row.app, `st:${row.id}:app`);
      if (row.title) unsealOrThrow(row.title, `st:${row.id}:title`);
      if (row.url) unsealOrThrow(row.url, `st:${row.id}:url`);
      if (row.path) unsealOrThrow(row.path, `st:${row.id}:path`);
    }
  }

  if (store.hasTable("actions")) {
    for (const row of store.all<{ id: number; detail: string }>("SELECT id, detail FROM actions")) {
      unsealOrThrow(row.detail, `action:${row.id}:detail`);
    }
  }
}

/**
 * Whether opening `db` with a key may have anything to decide about its rows: some are not
 * sealed, or it lacks the note that every row was. A look only, taken without the write lock:
 * what is then done is decided again under it (`sealStoreRowsInTransaction`).
 */
export function storeMayNeedSealing(db: DatabaseSync): boolean {
  return !hasSealedRowsMarker(db) || hasUnsealedDataInDatabase(db) || hasLegacyTurnContexts(db);
}

/**
 * Whether sealing would change rows of `db` (so a copy of it is kept first), as opposed to
 * refusing them or only noting that every row is sealed. A look only. `unmarkedRowsAreHers`
 * as for `sealStoreRowsInTransaction`.
 */
export function sealingWouldChangeRows(
  db: DatabaseSync,
  acceptUnsealedRows: boolean = acceptUnsealedRowsFromEnv(),
  unmarkedRowsAreHers = false,
): boolean {
  const plain = hasUnsealedDataInDatabase(db);
  if (!plain && !hasLegacyTurnContexts(db)) return false;
  if (acceptUnsealedRows) return true;
  if (hasSealedRowsMarker(db)) return false;
  return !plain || unmarkedRowsAreHers || !isPlainHerDb(db);
}

/**
 * Seals plaintext rows and binds turn ciphertexts to their rows, once. After that has been
 * recorded, rows found unsealed are refused (`UnsealedRowsRefusedError`) instead of being
 * sealed and trusted, unless `acceptUnsealedRows` (or ASTRA_NAVI_ACCEPT_UNSEALED_ROWS=1).
 * Takes the write lock to decide and to do it; vacuums afterwards when it sealed anything.
 */
export function migrateStorePlaintextToSealedSync(
  store: HerStore,
  db: DatabaseSync,
  enc: EncryptedStore,
  options: { acceptUnsealedRows?: boolean; unmarkedRowsAreHers?: boolean } = {},
): boolean {
  if (!storeMayNeedSealing(db)) return false;
  const { sealed } = store.together(() => sealStoreRowsInTransaction(store, db, enc, options));
  if (sealed) store.vacuum({ strict: true });
  return sealed;
}

/**
 * What `migrateStorePlaintextToSealedSync` does, within a transaction the caller holds: the
 * write lock, taken before anything is looked at. Whether every row was already sealed, and
 * which are not, is read here and not before: another program opening the same file may have
 * sealed it meanwhile, and a plain row that turns up after that must be refused, not sealed and
 * trusted. Everything is checked to open before the caller commits, so a failure undoes it
 * whole. `sealed` says whether rows were changed (the caller then vacuums, once committed);
 * `markerBefore`, whether every row had been sealed before.
 *
 * A file without that note whose rows are not sealed, and that is a plain her.db
 * (`isPlainHerDb`), is sealed only when `unmarkedRowsAreHers` (the one an older version left
 * when her data was first sealed, as it was then: `sealedSince.ts`). Any other (an older
 * plain her.db put in place of hers) is refused the same way, untouched, unless accepted.
 */
export function sealStoreRowsInTransaction(
  store: HerStore,
  db: DatabaseSync,
  enc: EncryptedStore,
  options: { acceptUnsealedRows?: boolean; unmarkedRowsAreHers?: boolean } = {},
): { sealed: boolean; markerBefore: boolean } {
  if (!db.isTransaction) {
    throw new Error("Sealing her.db rows needs the write lock: call it inside store.together.");
  }
  const markerPresent = hasSealedRowsMarker(db);
  const unsealedTables = listUnsealedTablesInDatabase(db);
  const legacyTurns = hasLegacyTurnContexts(db);
  const accepted = options.acceptUnsealedRows ?? acceptUnsealedRowsFromEnv();
  if (markerPresent && (unsealedTables.length > 0 || legacyTurns)) {
    if (!accepted) {
      throw new UnsealedRowsRefusedError([
        ...unsealedTables,
        ...(legacyTurns && !unsealedTables.includes("turns") ? ["turns"] : []),
      ]);
    }
  }
  if (
    !markerPresent &&
    unsealedTables.length > 0 &&
    !options.unmarkedRowsAreHers &&
    !accepted &&
    isPlainHerDb(db)
  ) {
    throw new UnsealedRowsRefusedError(unsealedTables);
  }
  if (unsealedTables.length === 0 && !legacyTurns) {
    if (!markerPresent && store.hasTable("brought_over")) {
      store.noteBroughtOver(SEALED_ROWS_MARKER);
    }
    return { sealed: false, markerBefore: markerPresent };
  }

  const decode = (val: string, ctx: string): string =>
    enc.isSealedField(val) ? enc.unsealField(val, ctx) : val;

  // A savepoint within the caller's transaction.
  store.together(() => {
    // 1. turns + turn_words
    if (store.hasTable("turns")) {
      const hasTurnWords = store.hasTable("turn_words");
      const turnWordsMap = new Map<number, string>();
      if (hasTurnWords) {
        for (const row of store.all<{ rowid: number; words: string }>("SELECT rowid, words FROM turn_words")) {
          turnWordsMap.set(row.rowid, row.words);
        }
      }
      for (const row of store.all<{ id: number; said: string; reply: string }>(
        "SELECT id, said, reply FROM turns",
      )) {
        const saidSealed = enc.isSealedField(row.said);
        const replySealed = enc.isSealedField(row.reply);
        const saidBound = saidSealed && !enc.isLegacyTurnField(row.said, "said");
        const replyBound = replySealed && !enc.isLegacyTurnField(row.reply, "reply");
        const plainSaid = saidSealed
          ? enc.unsealTurnFieldForMigration(row.said, row.id, "said")
          : row.said;
        const plainReply = replySealed
          ? enc.unsealTurnFieldForMigration(row.reply, row.id, "reply")
          : row.reply;
        if (!saidBound || !replyBound) {
          store.run(
            "UPDATE turns SET said = ?, reply = ? WHERE id = ?",
            saidBound ? row.said : enc.sealField(plainSaid, turnFieldContext(row.id, "said")),
            replyBound ? row.reply : enc.sealField(plainReply, turnFieldContext(row.id, "reply")),
            row.id,
          );
        }
        if (hasTurnWords) {
          const existingFts = turnWordsMap.get(row.id);
          if (!saidSealed || !replySealed || isRowFtsUnblinded(existingFts)) {
            store.run("DELETE FROM turn_words WHERE rowid = ?", row.id);
            const blinded = tokenize(`${plainSaid} ${plainReply}`)
              .map((t) => enc.blindToken(t))
              .filter(Boolean)
              .join(" ");
            if (blinded) {
              store.run("INSERT INTO turn_words (rowid, words) VALUES (?, ?)", row.id, blinded);
            }
          }
        }
      }
    }

    // 2. memory_facts + memory_words + memory_trigrams
    if (store.hasTable("memory_facts")) {
      const hasMemoryWords = store.hasTable("memory_words");
      const memWordsMap = new Map<string, string>();
      if (hasMemoryWords) {
        for (const row of store.all<{ id: string; words: string }>("SELECT id, words FROM memory_words")) {
          memWordsMap.set(row.id, row.words);
        }
      }
      for (const row of store.all<{
        id: string;
        subject: string;
        field: string;
        value: string;
        text: string;
        quarantine_reason: string | null;
        meta: string;
      }>("SELECT id, subject, field, value, text, quarantine_reason, meta FROM memory_facts")) {
        const textSealed = enc.isSealedField(row.text);
        const subjSealed = !row.subject || enc.isSealedField(row.subject);
        const fieldSealed = !row.field || enc.isSealedField(row.field);
        const valSealed = !row.value || enc.isSealedField(row.value);
        const qReasonSealed =
          row.quarantine_reason === null ||
          row.quarantine_reason === "" ||
          enc.isSealedField(row.quarantine_reason);

        const plainText = decode(row.text, `fact:${row.id}:text`);
        const plainSubj = row.subject ? decode(row.subject, `fact:${row.id}:subject`) : "";
        const plainField = row.field ? decode(row.field, `fact:${row.id}:field`) : "";
        const plainVal = row.value ? decode(row.value, `fact:${row.id}:value`) : "";
        const plainQReason =
          row.quarantine_reason && row.quarantine_reason !== ""
            ? decode(row.quarantine_reason, `fact:${row.id}:quarantine_reason`)
            : row.quarantine_reason;

        if (!textSealed || !subjSealed || !fieldSealed || !valSealed || !qReasonSealed) {
          store.run(
            "UPDATE memory_facts SET subject = ?, field = ?, value = ?, text = ?, quarantine_reason = ? WHERE id = ?",
            plainSubj ? (subjSealed ? row.subject : enc.sealField(plainSubj, `fact:${row.id}:subject`)) : "",
            plainField ? (fieldSealed ? row.field : enc.sealField(plainField, `fact:${row.id}:field`)) : "",
            plainVal ? (valSealed ? row.value : enc.sealField(plainVal, `fact:${row.id}:value`)) : "",
            textSealed ? row.text : enc.sealField(plainText, `fact:${row.id}:text`),
            plainQReason
              ? qReasonSealed && row.quarantine_reason !== null
                ? row.quarantine_reason
                : enc.sealField(plainQReason, `fact:${row.id}:quarantine_reason`)
              : plainQReason,
            row.id,
          );
        }

        if (hasMemoryWords) {
          const existingFts = memWordsMap.get(row.id);
          if (
            !textSealed ||
            !subjSealed ||
            !fieldSealed ||
            !valSealed ||
            isRowFtsUnblinded(existingFts)
          ) {
            store.run("DELETE FROM memory_words WHERE id = ?", row.id);
            const active = factMetaIsActive(
              tryReadMetaDuringMigration(enc, "memory_facts", [row.id], row.meta),
            );
            if (active) {
              const rawText = [plainText, plainSubj, plainField, plainVal].filter(Boolean).join(" ");
              const blinded = tokenize(rawText)
                .map((t) => enc.blindToken(t))
                .filter(Boolean)
                .join(" ");
              if (blinded) {
                store.run("INSERT INTO memory_words (id, words) VALUES (?, ?)", row.id, blinded);
              }
            }
          }
        }
      }
    }
    if (store.hasTable("memory_trigrams")) {
      store.run("DELETE FROM memory_trigrams");
    }

    // 3. memory_edges
    if (store.hasTable("memory_edges")) {
      for (const row of store.all<{
        id: string;
        source_entity: string;
        relation: string;
        target_entity: string;
        namespace: string;
      }>("SELECT id, source_entity, relation, target_entity, namespace FROM memory_edges")) {
        const srcOk = enc.isSealedField(row.source_entity);
        const relOk = enc.isSealedField(row.relation);
        const tgtOk = enc.isSealedField(row.target_entity);
        const nsOk = !row.namespace || enc.isSealedField(row.namespace);
        if (!srcOk || !relOk || !tgtOk || !nsOk) {
          store.run(
            "UPDATE memory_edges SET source_entity = ?, relation = ?, target_entity = ?, namespace = ? WHERE id = ?",
            srcOk ? row.source_entity : enc.sealField(row.source_entity, `edge:${row.id}:source`),
            relOk ? row.relation : enc.sealField(row.relation, `edge:${row.id}:relation`),
            tgtOk ? row.target_entity : enc.sealField(row.target_entity, `edge:${row.id}:target`),
            row.namespace
              ? nsOk
                ? row.namespace
                : enc.sealField(row.namespace, `edge:${row.id}:namespace`)
              : "",
            row.id,
          );
        }
      }
    }

    // 4. owner_rules
    if (store.hasTable("owner_rules")) {
      for (const row of store.all<{ id: string; text: string }>("SELECT id, text FROM owner_rules")) {
        if (!enc.isSealedField(row.text)) {
          store.run(
            "UPDATE owner_rules SET text = ? WHERE id = ?",
            enc.sealField(row.text, `owner_rule:${row.id}:text`),
            row.id,
          );
        }
      }
    }

    // 5. episode_contexts + episodes + episode_words
    const ctxPlainMap = new Map<
      number,
      {
        windowTitle: string;
        fileUri: string;
        calendarEvent: string;
        participants: string[];
        transcriptExcerpt: string;
        url: string;
        wasUnsealed: boolean;
      }
    >();
    if (store.hasTable("episode_contexts")) {
      for (const row of store.all<{
        episode_id: number;
        window_title: string;
        file_uri: string;
        calendar_event: string;
        participants_json: string;
        transcript_excerpt: string;
        url: string;
      }>(
        "SELECT episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url FROM episode_contexts",
      )) {
        const wtOk = !row.window_title || enc.isSealedField(row.window_title);
        const fuOk = !row.file_uri || enc.isSealedField(row.file_uri);
        const ceOk = !row.calendar_event || enc.isSealedField(row.calendar_event);
        const pjOk = !row.participants_json || enc.isSealedField(row.participants_json);
        const teOk = !row.transcript_excerpt || enc.isSealedField(row.transcript_excerpt);
        const urlOk = !row.url || enc.isSealedField(row.url);

        const windowTitle = row.window_title
          ? decode(row.window_title, `ep:${row.episode_id}:window_title`)
          : "";
        const fileUri = row.file_uri ? decode(row.file_uri, `ep:${row.episode_id}:file_uri`) : "";
        const calendarEvent = row.calendar_event
          ? decode(row.calendar_event, `ep:${row.episode_id}:calendar_event`)
          : "";
        const participantsJson = row.participants_json
          ? decode(row.participants_json, `ep:${row.episode_id}:participants`)
          : "[]";
        const transcriptExcerpt = row.transcript_excerpt
          ? decode(row.transcript_excerpt, `ep:${row.episode_id}:transcript`)
          : "";
        const url = row.url ? decode(row.url, `ep:${row.episode_id}:url`) : "";

        const wasUnsealed = !wtOk || !fuOk || !ceOk || !pjOk || !teOk || !urlOk;
        if (wasUnsealed) {
          store.run(
            `UPDATE episode_contexts
             SET window_title = ?, file_uri = ?, calendar_event = ?, participants_json = ?,
                 transcript_excerpt = ?, url = ?
             WHERE episode_id = ?`,
            windowTitle
              ? wtOk
                ? row.window_title
                : enc.sealField(windowTitle, `ep:${row.episode_id}:window_title`)
              : "",
            fileUri
              ? fuOk
                ? row.file_uri
                : enc.sealField(fileUri, `ep:${row.episode_id}:file_uri`)
              : "",
            calendarEvent
              ? ceOk
                ? row.calendar_event
                : enc.sealField(calendarEvent, `ep:${row.episode_id}:calendar_event`)
              : "",
            pjOk
              ? row.participants_json
              : enc.sealField(participantsJson, `ep:${row.episode_id}:participants`),
            transcriptExcerpt
              ? teOk
                ? row.transcript_excerpt
                : enc.sealField(transcriptExcerpt, `ep:${row.episode_id}:transcript`)
              : "",
            url ? (urlOk ? row.url : enc.sealField(url, `ep:${row.episode_id}:url`)) : "",
            row.episode_id,
          );
        }
        ctxPlainMap.set(row.episode_id, {
          windowTitle,
          fileUri,
          calendarEvent,
          participants: parseStringArrayJson(participantsJson),
          transcriptExcerpt,
          url,
          wasUnsealed,
        });
      }
    }

    if (store.hasTable("episodes")) {
      const hasEpWords = store.hasTable("episode_words");
      const epWordsMap = new Map<number, string>();
      if (hasEpWords) {
        for (const row of store.all<{ episode_id: number; words: string }>(
          "SELECT episode_id, words FROM episode_words",
        )) {
          epWordsMap.set(row.episode_id, row.words);
        }
      }
      for (const ep of store.all<{ id: number; meta: string; active_app: string; summary: string }>(
        "SELECT id, meta, active_app, summary FROM episodes",
      )) {
        const sumOk = enc.isSealedField(ep.summary);
        const plainSummary = sumOk ? enc.unsealField(ep.summary, `ep:${ep.id}:summary`) : ep.summary;
        if (!sumOk) {
          store.run(
            "UPDATE episodes SET summary = ? WHERE id = ?",
            enc.sealField(plainSummary, `ep:${ep.id}:summary`),
            ep.id,
          );
        }
        if (hasEpWords) {
          const ctx = ctxPlainMap.get(ep.id);
          const existingFts = epWordsMap.get(ep.id);
          if (!sumOk || ctx?.wasUnsealed || isRowFtsUnblinded(existingFts)) {
            store.run("DELETE FROM episode_words WHERE episode_id = ?", ep.id);
            const rawText = [
              plainSummary,
              enc.isSealedField(ep.active_app)
                ? enc.unsealField(ep.active_app, SEALED_CONTEXT.episodeApp(ep.id))
                : ep.active_app,
              weekdayToken(
                metaText(readMetaDuringMigration(enc, "episodes", [ep.id], ep.meta), "at") ?? "",
              ),
              ctx?.windowTitle ?? "",
              ctx?.fileUri ?? "",
              ctx?.calendarEvent ?? "",
              ...(ctx?.participants ?? []),
              ctx?.transcriptExcerpt ?? "",
              ctx?.url ?? "",
            ]
              .filter(Boolean)
              .join(" ");
            const blinded = tokenize(rawText)
              .map((t) => enc.blindToken(t))
              .filter(Boolean)
              .join(" ");
            if (blinded) {
              store.run("INSERT INTO episode_words (episode_id, words) VALUES (?, ?)", ep.id, blinded);
            }
          }
        }
      }
    }

    // 6. connector_items + connector_words
    if (store.hasTable("connector_items")) {
      const hasConnWords = store.hasTable("connector_words");
      const connWordsMap = new Map<string, string>();
      if (hasConnWords) {
        for (const row of store.all<{ id: string; words: string }>(
          "SELECT id, words FROM connector_words",
        )) {
          connWordsMap.set(row.id, row.words);
        }
      }
      for (const item of store.all<{
        id: string;
        source_uri: string;
        title: string;
        text: string;
        tags_json: string;
        metadata_json: string;
      }>("SELECT id, source_uri, title, text, tags_json, metadata_json FROM connector_items")) {
        const uriOk = enc.isSealedField(item.source_uri);
        const titleOk = !item.title || enc.isSealedField(item.title);
        const textOk = enc.isSealedField(item.text);
        const tagsOk = enc.isSealedField(item.tags_json);
        const metaOk = enc.isSealedField(item.metadata_json);

        const plainUri = decode(item.source_uri, `conn:${item.id}:source_uri`);
        const plainTitle = item.title ? decode(item.title, `conn:${item.id}:title`) : "";
        const plainText = decode(item.text, `conn:${item.id}:text`);
        const plainTags = decode(item.tags_json, `conn:${item.id}:tags`);
        const plainMeta = decode(item.metadata_json, `conn:${item.id}:metadata`);

        if (!uriOk || !titleOk || !textOk || !tagsOk || !metaOk) {
          store.run(
            `UPDATE connector_items
             SET source_uri = ?, title = ?, text = ?, tags_json = ?, metadata_json = ?
             WHERE id = ?`,
            uriOk ? item.source_uri : enc.sealField(plainUri, `conn:${item.id}:source_uri`),
            plainTitle
              ? titleOk
                ? item.title
                : enc.sealField(plainTitle, `conn:${item.id}:title`)
              : "",
            textOk ? item.text : enc.sealField(plainText, `conn:${item.id}:text`),
            tagsOk ? item.tags_json : enc.sealField(plainTags, `conn:${item.id}:tags`),
            metaOk ? item.metadata_json : enc.sealField(plainMeta, `conn:${item.id}:metadata`),
            item.id,
          );
        }

        if (hasConnWords) {
          const existingFts = connWordsMap.get(item.id);
          if (!uriOk || !titleOk || !textOk || isRowFtsUnblinded(existingFts)) {
            store.run("DELETE FROM connector_words WHERE id = ?", item.id);
            const rawForIndex = `${plainTitle} ${plainText} ${plainUri}`;
            const blinded = tokenize(rawForIndex)
              .map((t) => enc.blindToken(t))
              .filter(Boolean)
              .join(" ");
            if (blinded) {
              store.run("INSERT INTO connector_words (id, words) VALUES (?, ?)", item.id, blinded);
            }
          }
        }
      }
    }

    // 7. screen_timeline
    if (store.hasTable("screen_timeline")) {
      for (const row of store.all<{ id: number; app: string; title: string; url: string; path: string }>(
        "SELECT id, app, title, url, path FROM screen_timeline",
      )) {
        const appOk = enc.isSealedField(row.app);
        const titleOk = !row.title || enc.isSealedField(row.title);
        const urlOk = !row.url || enc.isSealedField(row.url);
        const pathOk = !row.path || enc.isSealedField(row.path);
        if (!appOk || !titleOk || !urlOk || !pathOk) {
          store.run(
            "UPDATE screen_timeline SET app = ?, title = ?, url = ?, path = ? WHERE id = ?",
            appOk ? row.app : enc.sealField(row.app, `st:${row.id}:app`),
            row.title ? (titleOk ? row.title : enc.sealField(row.title, `st:${row.id}:title`)) : "",
            row.url ? (urlOk ? row.url : enc.sealField(row.url, `st:${row.id}:url`)) : "",
            row.path ? (pathOk ? row.path : enc.sealField(row.path, `st:${row.id}:path`)) : "",
            row.id,
          );
        }
      }
    }

    // 8. actions
    if (store.hasTable("actions")) {
      for (const row of store.all<{ id: number; detail: string }>("SELECT id, detail FROM actions")) {
        if (!enc.isSealedField(row.detail)) {
          store.run(
            "UPDATE actions SET detail = ? WHERE id = ?",
            enc.sealField(row.detail, `action:${row.id}:detail`),
            row.id,
          );
        }
      }
    }

    // 9. episode apps, action tools and outcomes, standing orders, games, vectors
    sealExtraColumnsSync(store, enc);

    if (store.hasTable("brought_over")) {
      store.noteBroughtOver(SEALED_ROWS_MARKER);
    }
    // What the rows were before is still in the file until a vacuum has run: owed from this
    // commit on, at every open until it finishes (`HerStore.vacuumOwed`).
    store.noteVacuumOwed();
  });

  // Before the caller commits: a migration that left anything unsealed, or sealed anything
  // that does not open again, is undone whole.
  if (hasUnsealedDataInDatabase(db)) {
    throw new Error("Plaintext-to-sealed SQLite migration left unsealed rows.");
  }
  verifyAllSealedRowsInStore(store, enc);
  verifyExtraColumnsSealed(store, enc);
  return { sealed: true, markerBefore: markerPresent };
}
