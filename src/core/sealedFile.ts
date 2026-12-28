import { randomBytes } from "node:crypto";
import { appendFile, chmod, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { assertDataDirWritable } from "./dataDirFreeze.ts";
import { writeFileDurably } from "./durableFile.ts";
import { KeyUnavailableError, readFileNoFollow, type EncryptedStore } from "./encryptedStore.ts";
import {
  establishSealedSince,
  noteBroughtIn,
  notePlainCopyLeft,
  noteSealedFileDamaged,
  plainCopyIsHers,
} from "./sealedSince.ts";

/**
 * Files of hers that used to be plain JSON (the conversation so far, the journal of turns
 * not yet written up, the opt-in records of each reply) kept sealed by `EncryptedStore`
 * instead, each under its own name in the store's folder: `conversation.json` becomes
 * `conversation.enc`. `rotateKey()` re-seals every such file, so they need nothing of their
 * own when the key changes.
 *
 * The plaintext file an older version left when her data was first sealed is read once,
 * sealed, checked, and deleted. Any other plaintext file at that name is never read as hers:
 * it is left where it is and named among what was left behind (`sealedSince.ts`). Without an
 * `EncryptedStore` (her test rigs, the developer scripts) they stay plain files.
 */

/** `conversation.json` -> `conversation.enc`, `traces.jsonl` -> `traces.enc`. */
export function sealedNameFor(plainFile: string): string {
  return `${basename(plainFile).replace(/\.jsonl?$/i, "")}.enc`;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

const READ_LOCK_RETRY_DELAYS_MS = [25, 75, 150] as const;
const TRANSIENT_SEALED_READ_CODES = new Set([
  "EBUSY",
  "EAGAIN",
  "EACCES",
  "EPERM",
  "EMFILE",
  "ENFILE",
  "ETXTBSY",
]);

/** True when a sealed read failure is caused by a transient OS file lock / descriptor error. */
export function isTransientSealedReadError(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; depth < 4 && cur !== null && cur !== undefined; depth += 1) {
    if (typeof cur === "object") {
      const code = (cur as { code?: unknown }).code;
      if (typeof code === "string" && TRANSIENT_SEALED_READ_CODES.has(code)) return true;
      cur = (cur as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

async function readWithLockRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const delay = READ_LOCK_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransientSealedReadError(error)) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function writePlainPrivate(file: string, text: string): Promise<void> {
  assertDataDirWritable(file);
  await mkdir(dirname(file), { recursive: true });
  await writeFileDurably(file, text);
}

/** Deletes the plaintext file and the temporary file an older version wrote beside it. */
async function dropPlain(plainFile: string): Promise<void> {
  await rm(plainFile, { force: true });
  await rm(`${plainFile}.tmp`, { force: true });
}

/**
 * What a plain save writes beside `<file>` before renaming it into place, after `<file>.`:
 * `<8 hex>.tmp` in older versions, `<16 hex>.tmp` now (`writeFileDurably`).
 */
const PLAIN_TEMPORARY = /^(?:[0-9a-f]{8}|[0-9a-f]{16})\.tmp$/;

/**
 * A plain save writes a temporary file and then renames it into place: a crash between the
 * two left a full plaintext copy behind, which nothing else would ever remove.
 */
async function dropStrayTemporaries(plainFile: string): Promise<void> {
  const folder = dirname(plainFile);
  const stem = `${basename(plainFile)}.`;
  let names: string[];
  try {
    names = await readdir(folder);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(stem) && PLAIN_TEMPORARY.test(name.slice(stem.length))) {
      await rm(join(folder, name), { force: true });
    }
  }
}

/** What is at a plain file's name: nothing, its bytes, or something that is not a file to read. */
type PlainCopy = { found: "none" } | { found: "bytes"; bytes: Buffer } | { found: "other" };

async function readPlainCopy(plainFile: string): Promise<PlainCopy> {
  try {
    return { found: "bytes", bytes: await readFileNoFollow(plainFile) };
  } catch (error) {
    return isMissing(error) ? { found: "none" } : { found: "other" };
  }
}

/**
 * Does `work` again, waiting longer each time, until it succeeds: a file another program has
 * open is free a moment later, and what the owner asked for must not wait for his next click.
 */
export class RetryWhenFree {
  private timer: NodeJS.Timeout | null = null;
  private attempt = 0;
  private stopped = false;
  private readonly work: () => Promise<void>;
  private readonly delaysMs: readonly number[];

  constructor(
    work: () => Promise<void>,
    delaysMs: readonly number[] = [250, 1_000, 2_000, 5_000, 10_000, 30_000],
  ) {
    this.work = work;
    this.delaysMs = delaysMs;
  }

  /** Tries again after the next delay (the last one is repeated). */
  schedule(): void {
    if (this.timer || this.stopped) return;
    const delay = this.delaysMs[Math.min(this.attempt, this.delaysMs.length - 1)] ?? 30_000;
    this.attempt += 1;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.work().then(
        () => this.settle(),
        () => this.schedule(),
      );
    }, delay);
    this.timer.unref?.();
  }

  /** It is done, or no longer wanted: the next `schedule` begins with the first delay. */
  settle(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.attempt = 0;
  }

  /** No more tries (she is stopping). */
  stop(): void {
    this.stopped = true;
    this.settle();
  }
}

/** What an erase came to in the copies kept aside (`SealedDocument.dropKeptAside`). */
export interface KeptAsideErasure {
  /** The copies that held it, deleted. */
  readonly dropped: number;
  /** The copies that do not open, still there: any of them may hold it. */
  readonly unopened: number;
}

/**
 * What is left after an erase, `left` places that still hold it. A copy that could not be looked
 * into counts too, and is named apart: erasing again does not help there, "forget it" does.
 */
export function leftAfterErase(
  left: number,
  { unopened }: Pick<KeptAsideErasure, "unopened">,
): { residualCount: number; uncheckedCopies?: number } {
  return {
    residualCount: left + unopened,
    ...(unopened > 0 ? { uncheckedCopies: unopened } : {}),
  };
}

/** The full paths of the copies of the file `name` that were moved aside in `folder`. */
export async function copiesSetAside(folder: string, name: string): Promise<string[]> {
  const stem = `${name}.unopened-`;
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  return names
    .filter((other) => other.startsWith(stem) && /^[0-9a-f]+$/.test(other.slice(stem.length)))
    .map((other) => join(folder, other));
}

/**
 * What a copy moved aside holds: "" when that is nothing, null when it does not open. Throws when
 * that can't be told now, as while another program has it open.
 */
export async function openCopySetAside(
  file: string,
  enc: EncryptedStore | null,
  sealedName: string,
): Promise<string | null> {
  try {
    const bytes = await readFileNoFollow(file);
    // What a power cut leaves of a file being written: nothing is in it.
    if (bytes.every((byte) => byte === 0)) return "";
    // Sealed under the document's own name, which is what it opens as.
    return enc
      ? enc.unseal(bytes.toString("utf8"), sealedName).toString("utf8")
      : bytes.toString("utf8");
  } catch (error) {
    if (isTransientSealedReadError(error) || error instanceof KeyUnavailableError) throw error;
    return isMissing(error) ? "" : null;
  }
}

/** One JSON document, sealed whole. */
export class SealedDocument {
  readonly plainFile: string;
  readonly sealedName: string;
  private readonly enc: EncryptedStore | null;
  /** The sealed copy was there but did not open: it is moved aside, never written over. */
  private unopened = false;
  /** Its owner read it and could not use it (`keepAsideOnNextWrite`): moved aside the same way. */
  private unread = false;
  /** Last read failed due to a transient lock or locked vault key: never set aside or overwrite. */
  private transientReadFailed = false;
  private swept = false;

  /**
   * @param sealedName The sealed copy's name in the store's folder, when the plain file's
   *   own name would not say whose it is there (`station/devices.json` is kept as
   *   `station-devices.enc`). Left out, it is `sealedNameFor(plainFile)`.
   */
  constructor(plainFile: string, enc?: EncryptedStore | null, sealedName?: string) {
    this.plainFile = plainFile;
    this.sealedName = sealedName ?? sealedNameFor(plainFile);
    this.enc = enc ?? null;
  }

  /** True when her data is kept sealed here, false when this is a plain file (her test rigs). */
  get sealed(): boolean {
    return this.enc !== null;
  }

  /** True when the last read failed due to a transient lock or locked vault key. */
  hasTransientReadFailure(): boolean {
    return this.transientReadFailed;
  }

  /** True when the copy on disk could not be used, so the next `write` moves it aside first. */
  get movesAsideOnNextWrite(): boolean {
    return this.unopened || this.unread;
  }

  /**
   * The document's text, or null when there is none yet. Throws when the sealed copy is
   * there but does not open; the next `write` then keeps it beside the new one (see there).
   *
   * A plain file at the plain name is read only when it is hers (`plainCopyIsHers`: what an
   * older version left when her data was first sealed), and is then sealed, checked, and
   * deleted. Any other is left where it is, unread, and named among what was left behind: the
   * document is what the sealed copy holds, or nothing.
   */
  async read(): Promise<string | null> {
    const enc = this.enc;
    if (!enc) {
      try {
        const bytes = await readWithLockRetry(() => readFileNoFollow(this.plainFile));
        this.transientReadFailed = false;
        return bytes.toString("utf8");
      } catch (error) {
        if (isMissing(error)) {
          this.transientReadFailed = false;
          return null;
        }
        if (isTransientSealedReadError(error)) {
          this.transientReadFailed = true;
        }
        throw error;
      }
    }
    await this.sweep();
    let sealed: Buffer | null = null;
    try {
      sealed = await readWithLockRetry(() => enc.readEncrypted(this.sealedName));
      this.unopened = false;
      this.transientReadFailed = false;
    } catch (error) {
      if (isMissing(error)) {
        this.unopened = false;
        this.transientReadFailed = false;
      } else if (isTransientSealedReadError(error) || error instanceof KeyUnavailableError) {
        // Transient lock or locked vault key: never mark as damaged or move aside.
        this.unopened = false;
        this.transientReadFailed = true;
        throw error;
      } else {
        this.unopened = true;
        this.transientReadFailed = false;
        throw error;
      }
    }
    const plain = await readPlainCopy(this.plainFile);
    if (sealed !== null) {
      await this.settlePlainBeside(enc, sealed, plain);
      return sealed.toString("utf8");
    }
    if (plain.found === "none") {
      await rm(`${this.plainFile}.tmp`, { force: true });
      return null;
    }
    if (plain.found === "other" || !plainCopyIsHers(enc, this.plainFile, plain.bytes)) {
      notePlainCopyLeft(enc, this.plainFile);
      return null;
    }
    await enc.writeEncrypted(this.sealedName, plain.bytes);
    if (!(await enc.readEncrypted(this.sealedName)).equals(plain.bytes)) {
      throw new Error(`Could not verify the sealed copy "${this.sealedName}".`);
    }
    noteBroughtIn(enc, this.plainFile);
    await dropPlain(this.plainFile);
    return plain.bytes.toString("utf8");
  }

  /**
   * A plain copy found beside the sealed one. Hers (an older version's, sealed already by a
   * start that stopped before deleting it), or one holding exactly what the sealed copy holds,
   * is deleted; any other is left where it is, unread.
   */
  private async settlePlainBeside(
    enc: EncryptedStore,
    sealed: Buffer,
    plain: PlainCopy,
  ): Promise<void> {
    if (plain.found === "none") return;
    if (
      plain.found === "bytes" &&
      (plain.bytes.equals(sealed) || plainCopyIsHers(enc, this.plainFile, plain.bytes))
    ) {
      noteBroughtIn(enc, this.plainFile);
      await dropPlain(this.plainFile);
      return;
    }
    notePlainCopyLeft(enc, this.plainFile);
  }

  /**
   * The copy on disk opened, but its owner could not use what it holds: the text did not
   * parse, a newer version wrote it, or reading it dropped some of what it holds. What the
   * owner writes next would replace it, so that write first moves it aside, as a copy that did
   * not open is moved (see `write`): it is never written over or deleted. A later read does not
   * undo this, as the owner's reading decides it and not the bytes opening; the next write or
   * `remove` does. Nothing is moved when there is no copy.
   */
  keepAsideOnNextWrite(): void {
    this.unread = true;
  }

  /** Moves a copy that could not be used aside now, as the next `write` would. */
  async setAside(): Promise<void> {
    if (this.unopened) await this.moveAside("did not open");
    else if (this.unread) await this.moveAside("could not be read");
  }

  /** Writes the document whole. A plain file at the plain name is not touched (see `read`). */
  async write(text: string): Promise<void> {
    if (this.transientReadFailed) {
      throw new Error(
        `Refused to overwrite "${this.sealedName}" after a transient read failure; retry reading once the file lock clears.`,
      );
    }
    await this.setAside();
    if (!this.enc) {
      await writePlainPrivate(this.plainFile, text);
      return;
    }
    await this.sweep();
    await this.enc.writeEncrypted(this.sealedName, text);
    await rm(`${this.plainFile}.tmp`, { force: true });
  }

  /**
   * Writes the document whole over whatever is there, opened or not: for the owner's "forget
   * it". Nothing of what was there is kept: copies kept aside earlier and a plain copy that is
   * hers are deleted too. When the copy cannot be written over yet (another program has it
   * open, her key is locked) it throws, and that copy stays protected from `write` as it was.
   */
  async replace(text: string): Promise<void> {
    if (this.enc) {
      await this.sweep();
      await this.enc.writeEncrypted(this.sealedName, text);
      if (await this.plainCopyIsHers()) {
        noteBroughtIn(this.enc, this.plainFile);
        await dropPlain(this.plainFile);
      }
      await rm(`${this.plainFile}.tmp`, { force: true });
    } else {
      await writePlainPrivate(this.plainFile, text);
    }
    this.unopened = false;
    this.unread = false;
    this.transientReadFailed = false;
    for (const aside of await this.keptAside()) await rm(aside, { force: true });
  }

  /**
   * Deletes each copy kept aside (see `moveAside`) that opens and whose text `matches`. One that
   * does not open is left, and counted: a damaged one can still give most of what it holds to
   * whoever has her key, and one sealed under an earlier key opens again with it. With
   * `everything` it goes as well.
   */
  async dropKeptAside(
    matches: (text: string) => boolean,
    everything = false,
  ): Promise<KeptAsideErasure> {
    let dropped = 0;
    let unopened = 0;
    for (const aside of await this.keptAside()) {
      const text = await openCopySetAside(aside, this.enc, this.sealedName);
      if (text === null && !everything) {
        unopened += 1;
        continue;
      }
      if (text === "" || (text !== null && !matches(text))) continue;
      assertDataDirWritable(aside);
      await rm(aside, { force: true });
      dropped += 1;
    }
    return { dropped, unopened };
  }

  /** The full paths of the copies of this document that were moved aside. */
  private keptAside(): Promise<string[]> {
    return this.enc
      ? copiesSetAside(this.enc.dataDir, this.sealedName)
      : copiesSetAside(dirname(this.plainFile), basename(this.plainFile));
  }

  /** Whether the plain file at the plain name is a copy of hers (any plain file, without a store). */
  private async plainCopyIsHers(): Promise<boolean> {
    const plain = await readPlainCopy(this.plainFile);
    if (plain.found !== "bytes") return false;
    return this.enc === null || plainCopyIsHers(this.enc, this.plainFile, plain.bytes);
  }

  /** True when there is a copy of hers on disk, sealed or plain, whether or not it opens. */
  async exists(): Promise<boolean> {
    if (this.enc) {
      try {
        await lstat(join(this.enc.dataDir, this.sealedName));
        return true;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return this.plainCopyIsHers();
  }

  /**
   * Deletes the document: the sealed copy, and a plain one that is hers. A plain file that is
   * not hers is left where it is (see `read`). True when there was a copy of hers.
   */
  async remove(): Promise<boolean> {
    let existed = false;
    if (this.enc) {
      try {
        await rm(join(this.enc.dataDir, this.sealedName));
        existed = true;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    if (await this.plainCopyIsHers()) {
      if (this.enc) noteBroughtIn(this.enc, this.plainFile);
      await rm(this.plainFile, { force: true });
      existed = true;
    } else if (this.enc && (await readPlainCopy(this.plainFile)).found !== "none") {
      notePlainCopyLeft(this.enc, this.plainFile);
    }
    await rm(`${this.plainFile}.tmp`, { force: true });
    this.unopened = false;
    this.unread = false;
    this.transientReadFailed = false;
    return existed;
  }

  /**
   * A list that would not open, or that its owner could not read, was read as empty: what is
   * written now would replace it. It is kept instead, under a name no reader or key rotation
   * takes for one of hers (`KEPT_ASIDE_NAME`). (Named at random, not by the time: the name is
   * readable to anyone holding the disk.)
   */
  private async moveAside(why: string): Promise<void> {
    const folder = this.enc ? this.enc.dataDir : dirname(this.plainFile);
    const name = this.enc ? this.sealedName : basename(this.plainFile);
    const aside = `${name}.unopened-${randomBytes(8).toString("hex")}`;
    // A restore under way refuses the write that follows: the copy stays where it is too.
    assertDataDirWritable(join(folder, name));
    try {
      await rename(join(folder, name), join(folder, aside));
      console.warn(`[sealed] "${name}" ${why}; it is kept as "${aside}".`);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    this.unopened = false;
    this.unread = false;
  }

  private async sweep(): Promise<void> {
    if (this.swept) return;
    this.swept = true;
    await dropStrayTemporaries(this.plainFile);
  }
}

export interface SealedLogOptions {
  /** A segment is closed, and a new one begun, once it would grow past this many characters. */
  segmentChars?: number;
}

const DEFAULT_SEGMENT_CHARS = 1024 * 1024;
const SEGMENT_DIGITS = 10;

/**
 * The first line of the open segment: the number it is closed under. Not JSON, so a reader
 * that takes a record from each JSON line (an earlier version's) passes over it.
 */
const OPEN_HEADER_RE = /^#sealed-log seq=(\d{1,10})\n/;

/** The open segment: the number it is closed under, and its records. */
interface OpenSegment {
  seq: number;
  text: string;
}

/**
 * A file of one JSON record to a line, appended to. Sealed, it is kept in segments: the
 * open one (`traces.enc`) and closed ones (`traces-0000000001.enc`, numbered in the order they
 * were closed), each sealed whole, so an append re-seals at most one segment however long the
 * record grows.
 *
 * An append is whole or not there after a crash, and a record is in exactly one segment: the
 * open segment carries the number it is to be closed under. Closing it writes the closed
 * segment under that number; until the open segment has been written afresh, a closed segment
 * of its number says that what it holds was closed already, and it is not read again.
 */
export class SealedLog {
  readonly plainFile: string;
  private readonly stem: string;
  private readonly segmentChars: number;
  private enc: EncryptedStore | null = null;
  /** The open segment, once read. */
  private open: OpenSegment | null = null;
  /** The highest number a closed segment has, once the folder has been looked at. */
  private lastClosed = 0;
  private writing: Promise<void> = Promise.resolve();
  private readOnly = false;

  constructor(plainFile: string, options: SealedLogOptions = {}) {
    this.plainFile = plainFile;
    this.stem = sealedNameFor(plainFile).replace(/\.enc$/, "");
    this.segmentChars = Math.max(1, options.segmentChars ?? DEFAULT_SEGMENT_CHARS);
  }

  private get openName(): string {
    return `${this.stem}.enc`;
  }

  private closedName(seq: number): string {
    return `${this.stem}-${String(seq).padStart(SEGMENT_DIGITS, "0")}.enc`;
  }

  private segmentNumber(name: string): number | null {
    const digits = name.slice(this.stem.length + 1, -".enc".length);
    return name.startsWith(`${this.stem}-`) && name.endsWith(".enc") && /^\d+$/.test(digits)
      ? Number(digits)
      : null;
  }

  /**
   * From now on records are sealed with `enc`. A plaintext file an older version left is
   * sealed as a closed segment and deleted when it is hers (`sealedSince.ts`); any other is
   * left where it is, unread. Resolves once that is done.
   *
   * With `readOnly`, nothing on disk is changed, now or later: a plaintext file of hers is
   * read where it is, and `append` and `clear` refuse. For a reader beside a running daemon
   * (the export script), which must not number a segment the daemon may be numbering too.
   */
  useEncryptedStore(enc: EncryptedStore, options: { readOnly?: boolean } = {}): Promise<void> {
    this.enc = enc;
    this.open = null;
    this.lastClosed = 0;
    this.readOnly = options.readOnly === true;
    if (this.readOnly) {
      // Which plain files are hers is read, never noted, from here (`sealedSince.ts`).
      establishSealedSince(enc, { readOnly: true });
      return this.whenWritten();
    }
    return this.queue(() => this.sealLegacy());
  }

  private refuseIfReadOnly(): void {
    if (this.readOnly) throw new Error(`"${this.stem}" was opened to be read only.`);
  }

  private queue(work: () => Promise<void>): Promise<void> {
    this.writing = this.writing.catch(() => undefined).then(work);
    return this.writing;
  }

  /** Whether some closed segment holds exactly `bytes` (an older version's file, sealed once). */
  private async closedSegmentHolds(enc: EncryptedStore, bytes: Buffer): Promise<boolean> {
    for (const name of await this.closedNames(enc)) {
      try {
        if ((await enc.readEncrypted(name)).equals(bytes)) return true;
      } catch {
        // one that does not open holds nothing to compare
      }
    }
    return false;
  }

  private async sealLegacy(): Promise<void> {
    const enc = this.enc;
    if (!enc) return;
    const plain = await readPlainCopy(this.plainFile);
    if (plain.found === "none") return;
    if (plain.found === "other" || !plainCopyIsHers(enc, this.plainFile, plain.bytes)) {
      notePlainCopyLeft(enc, this.plainFile);
      return;
    }
    const legacy = plain.bytes;
    // A start that sealed it and stopped before deleting it left it in a closed segment.
    if (legacy.length > 0 && !(await this.closedSegmentHolds(enc, legacy))) {
      const open = await this.readOpen(enc);
      // Older than the open segment's records: they take its number, so they are read before
      // them. The open segment is given the next one first, so a stop between the two writes
      // leaves each record in one segment.
      const seq = open.seq;
      if (open.text !== "") {
        const moved = { seq: Math.max(this.lastClosed, open.seq) + 1, text: open.text };
        await enc.writeEncrypted(this.openName, `#sealed-log seq=${moved.seq}\n${moved.text}`);
        this.open = moved;
      }
      const name = this.closedName(seq);
      await enc.writeEncrypted(name, legacy);
      if (!(await enc.readEncrypted(name)).equals(legacy)) {
        throw new Error(`Could not verify the sealed copy "${name}".`);
      }
      this.lastClosed = Math.max(this.lastClosed, seq);
      if (open.text === "") this.open = { seq: this.lastClosed + 1, text: "" };
    }
    noteBroughtIn(enc, this.plainFile);
    await rm(this.plainFile, { force: true });
  }

  /** The closed segments' names, oldest first. */
  private async closedNames(enc: EncryptedStore): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(enc.dataDir);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    // Zero-padded numbers, so sorting the names puts them in the order they were closed.
    return names.filter((name) => this.segmentNumber(name) !== null).sort();
  }

  /**
   * What the open segment `raw` (null: there is none) holds, beside the closed segments
   * `closed` (oldest first). `stale` when its records were closed already: a closed segment
   * has its number, or (written by an earlier version, which numbered nothing) the newest
   * closed segment holds the very same records.
   */
  private async resolveOpen(
    enc: EncryptedStore,
    raw: string | null,
    closed: readonly string[],
  ): Promise<OpenSegment & { stale: boolean }> {
    const numbers = new Set(closed.map((name) => this.segmentNumber(name) ?? 0));
    const last = Math.max(0, ...numbers);
    const fresh = { seq: last + 1, text: "", stale: false };
    if (raw === null) return fresh;
    const header = OPEN_HEADER_RE.exec(raw);
    if (header) {
      const seq = Number(header[1]);
      if (numbers.has(seq)) return { ...fresh, stale: true };
      return { seq, text: raw.slice(header[0].length), stale: false };
    }
    const newest = closed.at(-1);
    if (raw !== "" && newest !== undefined) {
      try {
        if ((await enc.readEncrypted(newest)).toString("utf8") === raw) {
          return { ...fresh, stale: true };
        }
      } catch {
        // a damaged closed segment is named where it is read
      }
    }
    return { seq: last + 1, text: raw, stale: false };
  }

  private async readOpen(enc: EncryptedStore): Promise<OpenSegment> {
    if (this.open !== null) return this.open;
    const closed = await this.closedNames(enc);
    let raw: string | null = null;
    try {
      raw = (await readWithLockRetry(() => enc.readEncrypted(this.openName))).toString("utf8");
    } catch (error) {
      // One the system could not read (its permissions, a disk error, transient lock, or locked key)
      // is never taken for damaged.
      const code = (error as NodeJS.ErrnoException).code;
      if (
        error instanceof KeyUnavailableError ||
        isTransientSealedReadError(error) ||
        (typeof code === "string" && /^E[A-Z0-9]+$/.test(code) && code !== "ENOENT")
      ) {
        throw error;
      }
      if (!isMissing(error)) {
        // It does not open: it is kept as it is, beside the new one, never written over.
        noteSealedFileDamaged(enc, join(enc.dataDir, this.openName), error);
        const aside = `${this.openName}.unopened-${randomBytes(8).toString("hex")}`;
        await rename(join(enc.dataDir, this.openName), join(enc.dataDir, aside));
      }
    }
    const open = await this.resolveOpen(enc, raw, closed);
    for (const name of closed) {
      this.lastClosed = Math.max(this.lastClosed, this.segmentNumber(name) ?? 0);
    }
    this.open = { seq: open.seq, text: open.text };
    return this.open;
  }

  /** Adds lines (each ending in "\n") to the end. Resolves once they are written. */
  append(lines: string): Promise<void> {
    return this.queue(async () => {
      this.refuseIfReadOnly();
      const enc = this.enc;
      if (!enc) {
        assertDataDirWritable(this.plainFile);
        await mkdir(dirname(this.plainFile), { recursive: true });
        await appendFile(this.plainFile, lines, { encoding: "utf8", mode: 0o600 });
        // The mode above only counts when the file is new; one made earlier is put right.
        await chmod(this.plainFile, 0o600);
        return;
      }
      let open = await this.readOpen(enc);
      if (open.text.length > 0 && open.text.length + lines.length > this.segmentChars) {
        // Closed under its own number: should she stop before the open segment is written
        // again, that closed segment says its records were closed (`resolveOpen`).
        await enc.writeEncrypted(this.closedName(open.seq), open.text);
        this.lastClosed = Math.max(this.lastClosed, open.seq);
        open = { seq: this.lastClosed + 1, text: "" };
        this.open = open;
      }
      const text = open.text + lines;
      await enc.writeEncrypted(this.openName, `#sealed-log seq=${open.seq}\n${text}`);
      this.open = { seq: open.seq, text };
    });
  }

  /**
   * Every record, oldest first. Lines that are not JSON are skipped. A segment that does not
   * open is left where it is and named among what was left behind (`noteSealedFileDamaged`);
   * the others are read without it.
   */
  async readAll(): Promise<unknown[]> {
    await this.writing.catch(() => undefined);
    const texts: string[] = [];
    const enc = this.enc;
    if (enc) {
      // Read only, an older version's plaintext file of hers has not been sealed: it is the
      // oldest part.
      if (this.readOnly) {
        const plain = await readPlainCopy(this.plainFile);
        if (plain.found === "bytes" && plainCopyIsHers(enc, this.plainFile, plain.bytes)) {
          texts.push(plain.bytes.toString("utf8"));
        } else if (plain.found !== "none") {
          notePlainCopyLeft(enc, this.plainFile);
        }
      }
      const closed = await this.closedNames(enc);
      for (const name of closed) {
        const text = await this.readSegment(enc, name);
        if (text !== null) texts.push(text);
      }
      const raw = await this.readSegment(enc, this.openName);
      const open = await this.resolveOpen(enc, raw, closed);
      if (!open.stale) texts.push(open.text);
    } else {
      try {
        texts.push((await readFileNoFollow(this.plainFile)).toString("utf8"));
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    const records: unknown[] = [];
    for (const text of texts) {
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          records.push(JSON.parse(line) as unknown);
        } catch {
          // a damaged line is skipped, the rest of the record stands
        }
      }
    }
    return records;
  }

  /** The records the open segment has on the disk; null when it is not there. */
  private async savedOpenText(enc: EncryptedStore): Promise<string | null> {
    try {
      const raw = (await readWithLockRetry(() => enc.readEncrypted(this.openName))).toString(
        "utf8",
      );
      return raw.replace(OPEN_HEADER_RE, "");
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  /** One segment's text; null when it is not there, or does not open (then it is named). */
  private async readSegment(enc: EncryptedStore, name: string): Promise<string | null> {
    try {
      return (await enc.readEncrypted(name)).toString("utf8");
    } catch (error) {
      if (!isMissing(error)) noteSealedFileDamaged(enc, join(enc.dataDir, name), error);
      return null;
    }
  }

  /**
   * Takes out every record `goes` says yes to, and deletes each segment set aside that holds
   * one. A line that is no JSON is handed over as it is. Throws while a segment can't be read or
   * written: what is done stays done, and the same call made again goes on from there.
   */
  async dropRecords(goes: (record: unknown) => boolean): Promise<KeptAsideErasure> {
    let dropped = 0;
    let unopened = 0;
    const without = (text: string): string => {
      const lines = text.split("\n");
      const kept = lines.filter((line) => {
        if (!line.trim()) return true;
        let record: unknown = line;
        try {
          record = JSON.parse(line);
        } catch {
          // damaged, and still readable to whoever opens it
        }
        return !goes(record);
      });
      dropped += lines.length - kept.length;
      return kept.length === lines.length ? text : kept.join("\n");
    };
    await this.queue(async () => {
      this.refuseIfReadOnly();
      const enc = this.enc;
      if (!enc) {
        const plain = await readPlainCopy(this.plainFile);
        if (plain.found !== "bytes") return;
        const text = plain.bytes.toString("utf8");
        const left = without(text);
        if (left !== text) await writeFileDurably(this.plainFile, left);
        return;
      }
      // Read first: a segment that does not open is set aside by it.
      const open = await this.readOpen(enc);
      for (const name of await this.closedNames(enc)) {
        let text: string;
        try {
          text = (await readWithLockRetry(() => enc.readEncrypted(name))).toString("utf8");
        } catch (error) {
          if (isTransientSealedReadError(error) || error instanceof KeyUnavailableError)
            throw error;
          if (!isMissing(error)) unopened += 1;
          continue;
        }
        const left = without(text);
        if (left !== text) await enc.writeEncrypted(name, left);
      }
      const left = without(open.text);
      // Compared with what is on the disk: records that were closed already can still be in it.
      const saved = await this.savedOpenText(enc);
      if (saved !== null && saved !== left) {
        await enc.writeEncrypted(this.openName, `#sealed-log seq=${open.seq}\n${left}`);
      }
      this.open = { seq: open.seq, text: left };
      for (const aside of await copiesSetAside(enc.dataDir, this.openName)) {
        const text = await openCopySetAside(aside, enc, this.openName);
        if (text === null) unopened += 1;
        else if (text.split("\n").some((line) => line.trim() !== "" && goes(line))) {
          await rm(aside, { force: true });
          dropped += 1;
        }
      }
    });
    return { dropped, unopened };
  }

  /**
   * Deletes every segment, the ones set aside too, and a plaintext file of hers, once anything
   * being written has been. A plaintext file that is not hers is left where it is.
   */
  clear(): Promise<void> {
    return this.queue(async () => {
      this.refuseIfReadOnly();
      const enc = this.enc;
      if (enc) {
        const plain = await readPlainCopy(this.plainFile);
        if (plain.found === "bytes" && plainCopyIsHers(enc, this.plainFile, plain.bytes)) {
          noteBroughtIn(enc, this.plainFile);
          await rm(this.plainFile, { force: true });
        }
        // The open segment first: its number is what says its records were closed already, so
        // removed after the closed ones, a stop between would bring its records back.
        for (const name of [this.openName, ...(await this.closedNames(enc))]) {
          await rm(join(enc.dataDir, name), { force: true });
        }
        for (const aside of await copiesSetAside(enc.dataDir, this.openName)) {
          await rm(aside, { force: true });
        }
      } else {
        await rm(this.plainFile, { force: true });
      }
      this.open = null;
      this.lastClosed = 0;
    });
  }

  /** Resolves when everything handed over so far has been written (or has failed). */
  whenWritten(): Promise<void> {
    return this.writing.catch(() => undefined);
  }
}
