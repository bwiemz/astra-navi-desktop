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
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  type Stats,
} from "node:fs";
import { constants as fsConstants, lstat, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isDatabaseOpenHere } from "./databasesOpenHere.ts";
import { assertDataDirWritable } from "./dataDirFreeze.ts";
import { writeFileDurablySync } from "./durableFile.ts";
import { openNoFollow, openNoFollowSync } from "./noFollowOpen.ts";
import { SealedFieldRejectedError } from "./sealedFieldError.ts";

export interface LocalSecretBackendProbe {
  platform: NodeJS.Platform;
  safeStorageAvailable: boolean;
  hasSecretService?: boolean;
}

export interface LocalSecretBackendResolution {
  backend: "os-keyring" | "owner-file-0600";
  degraded: boolean;
  notice: string | null;
}

export const MAGIC_AAD_PREFIX = "astranavi-enc:v1:";
export const IV_LENGTH = 12;
export const TAG_LENGTH = 16;
export const SALT_LENGTH = 32;
export const KEY_LENGTH = 32;
export const SEALED_FIELD_PREFIX = "enc:v1:";
export const DEFAULT_KEY_SLOT = "master-key";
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
export const KEY_SLOTS_MAGIC = "ASTRANAVI_KEY_SLOTS_V1";
const KEY_SLOT_AAD_PREFIX = "astranavi-key-slot:v1:";
const RECOVERY_SLOT_HKDF_INFO = "astranavi-recovery-slot:v1";
const SLIP39_SLOT_HKDF_INFO = "astranavi-slip39-slot:v1";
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
export function scryptCounted(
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

export function crashPointForTests(point: string): void {
  if (process.env[CRASH_AT_ENV] === point) process.kill(process.pid, "SIGKILL");
}

/**
 * Set only by tests, in a process of their own: the name of a point in a key change where that
 * process stops, says `{"paused":"<point>"}` on its standard output, and goes on once a line
 * arrives on its standard input, so a test can run another of her programs in that moment.
 * Unset, nothing happens.
 */
export const PAUSE_AT_ENV = "ASTRA_NAVI_TEST_PAUSE_AT";

export async function pausePointForTests(point: string): Promise<void> {
  if (process.env[PAUSE_AT_ENV] !== point) return;
  process.stdout.write(`${JSON.stringify({ paused: point })}\n`);
  await new Promise<void>((resolveGo) => {
    process.stdin.once("data", () => resolveGo());
    process.stdin.resume();
  });
  process.stdin.pause();
}

/**
 * What a slot's key is wrapped by: a passphrase (scrypt), the recovery key (HKDF), independent
 * SLIP-0039 recovery shards (HKDF), or, during a key change, the other of the two data keys
 * (`next-key`: the new key wrapped by the old one; `previous-key`: the old key wrapped by the
 * new one).
 */
type KeySlotKind = "passphrase" | "recovery" | "slip39" | "next-key" | "previous-key";

/**
 * What a key slot's `createdAt` holds. The key slots have to be readable before anything
 * can be unsealed, so they may not say when her key (and so her data folder) was made. The
 * field is kept, with this in it, so that an older version still reads the file.
 */
const KEY_SLOT_NO_TIME = "-";
/** Key slots read from a file that still gave a time: rewritten once her key has opened. */
export const SLOTS_WITH_CLOCK_TIME = new WeakSet<object>();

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

export interface RecoveryKeySlot extends WrappedKeySlot {
  /** False until the user has confirmed they wrote the recovery key down. */
  acknowledged: boolean;
}

export interface Slip39KeySlot extends WrappedKeySlot {
  /** SHA-256 hex digest of the 256-bit SLIP-0039 master secret (zero secret bytes stored). */
  fingerprintSha256?: string;
}

export interface KeySlotsFile {
  magic: typeof KEY_SLOTS_MAGIC;
  version: 1;
  storeId: string;
  /** HMAC of the data key, so stale slots (from before a key change) are recognised. */
  keyCheck?: string;
  passphrase?: WrappedKeySlot;
  recovery?: RecoveryKeySlot;
  /**
   * Independent SLIP-0039 Shamir shard slot wrapping the same vault master key.
   * Kept strictly separate from `recovery` so generating shards NEVER overwrites the user's
   * written-down recovery key, and rotating/showing the recovery key NEVER invalidates shards.
   */
  slip39?: Slip39KeySlot;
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

export function newStoreId(): string {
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
export function keySlotsWereQuarantined(dataDir: string): boolean {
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
export function keyChangeBusyError(holderPid: number | null): Error {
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

export function keyCheckFor(master: Buffer, storeId: string): string {
  return createHmac("sha256", master)
    .update(`${KEY_CHECK_DOMAIN}${storeId}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function keyMatchesCheck(master: Buffer, slots: KeySlotsFile): boolean {
  if (slots.keyCheck === undefined) return true;
  return keyMatchesCheckValue(master, slots.keyCheck, slots.storeId);
}

export function keyMatchesCheckValue(master: Buffer, keyCheck: string, storeId: string): boolean {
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
    kind === "recovery"
      ? RECOVERY_SLOT_HKDF_INFO
      : kind === "slip39"
        ? SLIP39_SLOT_HKDF_INFO
        : `${KEY_CHANGE_SLOT_HKDF_INFO}${kind}`;
  return Buffer.from(hkdfSync("sha256", raw, salt, info, params.keyLength));
}

export function wrapKeySlot(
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

export function unwrapKeySlot(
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

export function parseKeySlotsFile(raw: string): KeySlotsFile {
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
  if (parsed["slip39"] !== undefined) {
    const slip39 = parseWrappedKeySlot(parsed["slip39"], "slip39");
    const rec = parsed["slip39"] as Record<string, unknown>;
    const fp = rec["fingerprintSha256"];
    out.slip39 = {
      ...slip39,
      ...(typeof fp === "string" && /^[0-9a-f]{64}$/i.test(fp)
        ? { fingerprintSha256: fp.toLowerCase() }
        : {}),
    };
  }
  if (parsed["resealPending"] === true) out.resealPending = true;
  if (parsed["keyChange"] !== undefined) {
    if (typeof keyCheck !== "string") {
      throw new Error(`Invalid ${KEY_SLOTS_FILE}: a key change without the old key's check.`);
    }
    out.keyChange = parseKeyChangeJournal(parsed["keyChange"]);
  }
  for (const kind of ["passphrase", "recovery", "slip39"] as const) {
    const slot = parsed[kind];
    if (isRecord(slot) && slot["createdAt"] !== KEY_SLOT_NO_TIME) SLOTS_WITH_CLOCK_TIME.add(out);
  }
  return out;
}

export function readKeySlotsSync(dataDir: string): KeySlotsFile | null {
  let raw: string;
  try {
    raw = readFileNoFollowSync(join(dataDir, KEY_SLOTS_FILE)).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return parseKeySlotsFile(raw);
}

export function encodeKeySlots(slots: KeySlotsFile): Buffer {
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
 * Opens the data key from `dataDir`'s dedicated `slip39` recovery slot using the reconstructed
 * 256-bit SLIP-0039 master secret. Falls back to `slots.recovery` ONLY for legacy beta.6 shards
 * that wrapped the standalone recovery slot before `slip39` became an independent slot.
 */
export function openSlip39KeySlot(dataDir: string, slip39Secret: Buffer): Buffer | null {
  const slots = readKeySlotsSync(resolve(dataDir));
  if (!slots) return null;
  if (slots.slip39) {
    try {
      const master = unwrapKeySlot(slots.slip39, "slip39", slots.storeId, slip39Secret);
      if (keyMatchesCheck(master, slots)) return master;
    } catch {
      // Fall through to legacy recovery slot check below in case user redeemed an older shard set.
    }
  }
  if (slots.recovery) {
    try {
      const master = unwrapKeySlot(slots.recovery, "recovery", slots.storeId, slip39Secret);
      if (keyMatchesCheck(master, slots)) return master;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * True when `dataDir`'s on-disk `key-slots.json` currently has an active `slip39` key slot
 * matching `expectedFingerprintSha256` (when provided). Used by Settings to ensure shard backup
 * status never falsely reports an active backup after rotation or legacy invalidation.
 */
export function hasActiveSlip39KeySlot(
  dataDir: string,
  expectedFingerprintSha256?: string | null,
): boolean {
  try {
    const slots = readKeySlotsSync(resolve(dataDir));
    if (!slots?.slip39) return false;
    if (
      typeof expectedFingerprintSha256 === "string" &&
      /^[0-9a-f]{64}$/i.test(expectedFingerprintSha256.trim())
    ) {
      const expected = expectedFingerprintSha256.trim().toLowerCase();
      if (!slots.slip39.fingerprintSha256) return false;
      return timingSafeEqual(
        Buffer.from(slots.slip39.fingerprintSha256, "hex"),
        Buffer.from(expected, "hex"),
      );
    }
    return true;
  } catch {
    return false;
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

export { SealedFieldRejectedError };

/** The AAD context of a turn column, bound to its row so ciphertexts cannot be swapped. */
export function turnFieldContext(id: number, column: "said" | "reply"): string {
  return `turn:${id}:${column}`;
}

/** Contexts turns were sealed with before they were bound to their row. */
export const LEGACY_TURN_CONTEXTS: Readonly<Record<"said" | "reply", string>> = {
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
export function isCipherAuthFailure(error: unknown): boolean {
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

export function buildKeyUnavailableMessage(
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

export function checkSqliteSymlinkError(dbPath: string): Error | null {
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
 * looked at; one that does not open is moved aside at the start, and nothing runs on it), and
 * `lessons.enc` (`LessonsStore`: practice lessons; one that does not open loads as none, and
 * the next save keeps the damaged copy beside the new one).
 */
export const SELF_CHECKED_SEALED_FILES: ReadonlySet<string> = new Set([
  "mcp-tools.lock.enc",
  "config-rejected.enc",
  // What she holds for later (`HeldForLater`). A damaged copy never stops a key change: it is set
  // aside. At start it is passed over when her key is checked, like the MCP pins, unless no other
  // sealed file is there to check it by; one that does not open is kept aside by its owner, who
  // starts with nothing held.
  "held-for-later.enc",
  // Her practice lessons (`LessonsStore`): one that does not open is kept aside at the next save.
  "lessons.enc",
]);

/**
 * Non-essential sealed stores whose owners handle unreadable/corrupt envelopes gracefully
 * (warning, starting empty, and moving the damaged file aside via `SealedDocument` on the next
 * write). Once at least one essential sealed file verifies the key, damage in one of these files
 * does NOT block startup. Essential keys/config/memory/identity files and unknown/foreign `.enc`
 * filenames are intentionally excluded so they still fail closed.
 */
export const NON_ESSENTIAL_RECOVERABLE_SEALED_FILES: ReadonlySet<string> = new Set([
  "reminders.enc",
  "agenda.enc",
  "commitments.enc",
  "routines.enc",
  "stories.enc",
  "open-loops.enc",
  "daily-rituals.enc",
  "search-count.enc",
  "companion-state.enc",
  "proactive-rules.enc",
  "proactive-tuning.enc",
  "project-watch-ledger.enc",
  "cloud-profile-card.enc",
  "missions.enc",
  "mission-inbox.enc",
  "mission-lease.enc",
  "voice-timers.enc",
  "offline-queue.enc",
  "offline-outbox.enc",
  "sdft-epochs.enc",
  "skill-compiler.enc",
  "compiled-skills.enc",
  "skill-evolution-ledger.enc",
  "skill-provenance.enc",
  "skill-dgm-archive.enc",
  "durable-execution.enc",
  "durable-htn-missions.enc",
  "journal.enc",
  "worker-copies.enc",
  "forget-later.enc",
  "visual-episodic-thumbs.enc",
  "memory-os.enc",
  "project-knowledge-graph.enc",
  "erasure-receipts.enc",
  "update-floor.enc",
  "updater-state.enc",
  "crash-health.enc",
  "cluster-failover.enc",
  "dreaming3-compartments.enc",
  "fast-weight-shadow.enc",
  "usage-health-pacing.enc",
  "interruption-log.enc",
  "matter-fabric.enc",
  "matter-fabric-kv.enc",
  "project-lora-adapters.enc",
  "room-digital-twin.enc",
  "rwkv-state-snapshots.enc",
  "causal-ground.enc",
  "spatial-object-memory.enc",
  "vharness-audit.enc",
  "whitebox-probes.enc",
]);

/**
 * The segments of her logs (`SealedLog`: the record of each reply, the examples set aside for
 * training, the record of each repair she tried), which are read around a damaged one, naming
 * it; and the note of which plain files are hers (`sealedSince.ts`), without which no plain
 * file is taken for hers.
 */
const SELF_CHECKED_SEALED_NAME =
  /^(?:(?:traces|training-pairs|training-sft|repairs)(?:-\d{10})?|sealed-since)\.enc$/;

/**
 * Whether `name` is a sealed file whose owner copes with a damaged copy itself, so one that
 * does not open stops neither her start nor a key change: `SELF_CHECKED_SEALED_FILES`, her
 * logs' segments (the record of replies and of repairs among them) and the note of which plain
 * files are hers (`SELF_CHECKED_SEALED_NAME`).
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
  "lessons.enc": {
    what: "Your practice lessons",
    reset:
      "Saving a lesson starts them over; the copy that did not open is kept beside the new one.",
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

export function readSetAsideNote(parsed: unknown): SetAsideNote | null {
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
export function setAsideNoteHasMore(parsed: unknown): boolean {
  return (
    isRecord(parsed) &&
    Object.keys(parsed).some((key) => !(SET_ASIDE_NOTE_KEYS as readonly string[]).includes(key))
  );
}

/** The note that takes a self-checked file's place once it is kept aside as `keptAs`. */
export function setAsideNoteFor(name: string, keptAs: string): SetAsideNote {
  return { setAside: true, name, keptAs };
}

/** What the user is told about `name`, kept aside as `keptAs`: made when shown, never kept. */
export function setAsideWhy(name: string, keptAs: string): string {
  return selfCheckedFileNotice(name, `set aside as "${keptAs}"`);
}

export function isSetAsideNoteText(raw: string): boolean {
  try {
    return readSetAsideNote(JSON.parse(raw)) !== null;
  } catch {
    return false;
  }
}

/** A copy a sealed file's owner kept aside when it did not open: never one of hers again. */
export const KEPT_ASIDE_NAME = /\.unopened-[0-9a-f]+$/;

export function assertNoSymlinkFilesInDataDir(dataDir: string): void {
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

export function extractSealedEnvelopesFromWal(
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

export function walContainsSealedMarker(walPath: string): boolean {
  try {
    const st = lstatSync(walPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0) return false;
    const buf = readFileNoFollowSync(walPath);
    return buf.includes(Buffer.from(SEALED_FIELD_PREFIX, "utf8"));
  } catch {
    return false;
  }
}

export function hasSqliteWalHeader(walPath: string): boolean {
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

/** How long a look at a database that is open here waits for whoever holds it for a moment. */
const OPEN_HERE_WAIT_MS = 5_000;

/**
 * Lets `fn` read the database at `dbPath`, with what its write-ahead log holds, and changes
 * neither it nor its side files. One that this process has open is read where it is, any other
 * with a log from a copy.
 */
export function withSqliteProbeHandle<T>(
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

  if (isDatabaseOpenHere(dbPath)) {
    // The side files are this process's own: another connection reads all that is committed.
    let live: DatabaseSync | null = null;
    try {
      live = new DatabaseSync(dbPath, { readOnly: true, timeout: OPEN_HERE_WAIT_MS });
      return { ok: true, value: fn(live), hadWal: true, empty: false };
    } catch (error) {
      return { ok: false, error, hadWal: true, empty: false };
    } finally {
      try {
        live?.close();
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

export function weekdayToken(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return WEEKDAYS[new Date(ms).getUTCDay()] ?? "";
}

export function parseStringArrayJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseEnvelope(raw: EncryptedEnvelope | string): EncryptedEnvelope {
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

export function validateRelativeName(name: string): string {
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

export function assertNotSymlinkSync(path: string): void {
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
export function writeAtomicPrivateFileSync(dir: string, targetPath: string, bytes: Buffer): void {
  assertDataDirWritable(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlinkSync(targetPath);
  writeFileDurablySync(targetPath, bytes);
}
