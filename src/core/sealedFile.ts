import { randomBytes } from "node:crypto";
import { appendFile, chmod, lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { assertDataDirWritable } from "./dataDirFreeze.ts";
import { readFileNoFollow, type EncryptedStore } from "./encryptedStore.ts";

/**
 * Files of hers that used to be plain JSON (the conversation so far, the journal of turns
 * not yet written up, the opt-in records of each reply) kept sealed by `EncryptedStore`
 * instead, each under its own name in the store's folder: `conversation.json` becomes
 * `conversation.enc`. `rotateKey()` re-seals every such file, so they need nothing of their
 * own when the key changes.
 *
 * An older version's plaintext file is read once, sealed, checked, and deleted. Once a sealed
 * copy exists, a plaintext file of the same name that turns up again is deleted unread.
 * Without an `EncryptedStore` (her test rigs, the developer scripts) they stay plain files.
 */

/** `conversation.json` -> `conversation.enc`, `traces.jsonl` -> `traces.enc`. */
export function sealedNameFor(plainFile: string): string {
  return `${basename(plainFile).replace(/\.jsonl?$/i, "")}.enc`;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function writePlainPrivate(file: string, text: string): Promise<void> {
  assertDataDirWritable(file);
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, text, { encoding: "utf8", mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Deletes the plaintext file and the temporary file an older version wrote beside it. */
async function dropPlain(plainFile: string): Promise<void> {
  await rm(plainFile, { force: true });
  await rm(`${plainFile}.tmp`, { force: true });
}

/**
 * Older versions also wrote `<file>.<8 hex>.tmp` and then renamed it into place: a crash
 * between the two left a full plaintext copy behind, which nothing else would ever remove.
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
    if (name.startsWith(stem) && /^[0-9a-f]{8}\.tmp$/.test(name.slice(stem.length))) {
      await rm(join(folder, name), { force: true });
    }
  }
}

/** One JSON document, sealed whole. */
export class SealedDocument {
  readonly plainFile: string;
  readonly sealedName: string;
  private readonly enc: EncryptedStore | null;
  /** The sealed copy was there but did not open: it is moved aside, never written over. */
  private unopened = false;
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

  /**
   * The document's text, or null when there is none yet. Throws when the sealed copy is
   * there but does not open; the next `write` then keeps it beside the new one (see there).
   */
  async read(): Promise<string | null> {
    const enc = this.enc;
    if (!enc) {
      try {
        return (await readFileNoFollow(this.plainFile)).toString("utf8");
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    }
    await this.sweep();
    try {
      const text = (await enc.readEncrypted(this.sealedName)).toString("utf8");
      this.unopened = false;
      await dropPlain(this.plainFile);
      return text;
    } catch (error) {
      if (!isMissing(error)) {
        this.unopened = true;
        throw error;
      }
    }
    let legacy: Buffer;
    try {
      legacy = await readFileNoFollow(this.plainFile);
    } catch (error) {
      if (isMissing(error)) {
        await rm(`${this.plainFile}.tmp`, { force: true });
        return null;
      }
      throw error;
    }
    await enc.writeEncrypted(this.sealedName, legacy);
    if (!(await enc.readEncrypted(this.sealedName)).equals(legacy)) {
      throw new Error(`Could not verify the sealed copy "${this.sealedName}".`);
    }
    await dropPlain(this.plainFile);
    return legacy.toString("utf8");
  }

  async write(text: string): Promise<void> {
    if (!this.enc) {
      await writePlainPrivate(this.plainFile, text);
      return;
    }
    if (this.unopened) {
      // A list that would not open was read as empty: what is written now would replace it.
      // It is kept instead, under a name no reader or key rotation takes for one of hers.
      // (Named at random, not by the time: the name is readable to anyone holding the disk.)
      const aside = `${this.sealedName}.unopened-${randomBytes(8).toString("hex")}`;
      try {
        await rename(join(this.enc.dataDir, this.sealedName), join(this.enc.dataDir, aside));
        console.warn(`[sealed] "${this.sealedName}" did not open; it is kept as "${aside}".`);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      this.unopened = false;
    }
    await this.sweep();
    await this.enc.writeEncrypted(this.sealedName, text);
    await dropPlain(this.plainFile);
  }

  /** Where a copy may be: the sealed one and an older version's plain one, or only the plain. */
  private copies(): string[] {
    return this.enc ? [join(this.enc.dataDir, this.sealedName), this.plainFile] : [this.plainFile];
  }

  /** True when there is a copy on disk, sealed or plain, whether or not it opens. */
  async exists(): Promise<boolean> {
    for (const copy of this.copies()) {
      try {
        await lstat(copy);
        return true;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return false;
  }

  /** Deletes the document, the sealed copy and any plain one. True when there was one. */
  async remove(): Promise<boolean> {
    let existed = false;
    for (const copy of this.copies()) {
      try {
        await rm(copy);
        existed = true;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    await rm(`${this.plainFile}.tmp`, { force: true });
    this.unopened = false;
    return existed;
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
 * A file of one JSON record to a line, appended to. Sealed, it is kept in segments: the
 * open one (`traces.enc`) and closed ones (`traces-0000000001.enc`, numbered in the order they
 * were closed), each sealed whole, so an append re-seals at most one segment however long the
 * record grows.
 */
export class SealedLog {
  readonly plainFile: string;
  private readonly stem: string;
  private readonly segmentChars: number;
  private enc: EncryptedStore | null = null;
  /** The open segment's text, once read. */
  private open: string | null = null;
  /** The number the next closed segment takes, once the folder has been looked at. */
  private nextSegment: number | null = null;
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

  private async closedName(enc: EncryptedStore): Promise<string> {
    if (this.nextSegment === null) {
      let last = 0;
      for (const name of await this.segmentNames(enc)) {
        const number = this.segmentNumber(name);
        if (number !== null && number > last) last = number;
      }
      this.nextSegment = last + 1;
    }
    const name = `${this.stem}-${String(this.nextSegment).padStart(SEGMENT_DIGITS, "0")}.enc`;
    this.nextSegment += 1;
    return name;
  }

  private segmentNumber(name: string): number | null {
    const digits = name.slice(this.stem.length + 1, -".enc".length);
    return name.startsWith(`${this.stem}-`) && /^\d+$/.test(digits) ? Number(digits) : null;
  }

  /**
   * From now on records are sealed with `enc`. A plaintext file left by an older version is
   * sealed as a closed segment and deleted. Resolves once that is done.
   *
   * With `readOnly`, nothing on disk is changed, now or later: the plaintext file is read
   * where it is, and `append` and `clear` refuse. For a reader beside a running daemon (the
   * export script), which must not number a segment the daemon may be numbering too.
   */
  useEncryptedStore(enc: EncryptedStore, options: { readOnly?: boolean } = {}): Promise<void> {
    this.enc = enc;
    this.open = null;
    this.nextSegment = null;
    this.readOnly = options.readOnly === true;
    if (this.readOnly) return this.whenWritten();
    return this.queue(() => this.sealLegacy());
  }

  private refuseIfReadOnly(): void {
    if (this.readOnly) throw new Error(`"${this.stem}" was opened to be read only.`);
  }

  private queue(work: () => Promise<void>): Promise<void> {
    this.writing = this.writing.catch(() => undefined).then(work);
    return this.writing;
  }

  private async sealLegacy(): Promise<void> {
    const enc = this.enc;
    if (!enc) return;
    let legacy: Buffer;
    try {
      legacy = await readFileNoFollow(this.plainFile);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    if (legacy.length > 0) {
      const name = await this.closedName(enc);
      await enc.writeEncrypted(name, legacy);
      if (!(await enc.readEncrypted(name)).equals(legacy)) {
        throw new Error(`Could not verify the sealed copy "${name}".`);
      }
    }
    await rm(this.plainFile, { force: true });
  }

  private async readOpen(enc: EncryptedStore): Promise<string> {
    if (this.open !== null) return this.open;
    try {
      this.open = (await enc.readEncrypted(this.openName)).toString("utf8");
    } catch (error) {
      if (!isMissing(error)) throw error;
      this.open = "";
    }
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
      let current = await this.readOpen(enc);
      if (current.length > 0 && current.length + lines.length > this.segmentChars) {
        await enc.writeEncrypted(await this.closedName(enc), current);
        current = "";
      }
      current += lines;
      await enc.writeEncrypted(this.openName, current);
      this.open = current;
    });
  }

  private async segmentNames(enc: EncryptedStore): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(enc.dataDir);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    // Zero-padded numbers, so sorting the names puts them in the order they were closed.
    const closed = names.filter((name) => this.segmentNumber(name) !== null).sort();
    return names.includes(this.openName) ? [...closed, this.openName] : closed;
  }

  /** Every record, oldest first. Lines that are not JSON are skipped. */
  async readAll(): Promise<unknown[]> {
    await this.writing.catch(() => undefined);
    const texts: string[] = [];
    const enc = this.enc;
    if (enc) {
      // Read only, an older version's plaintext file has not been sealed: it is the oldest part.
      if (this.readOnly) {
        try {
          texts.push((await readFileNoFollow(this.plainFile)).toString("utf8"));
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      }
      for (const name of await this.segmentNames(enc)) {
        texts.push((await enc.readEncrypted(name)).toString("utf8"));
      }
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

  /** Deletes every segment and the plaintext file, once anything being written has been. */
  clear(): Promise<void> {
    return this.queue(async () => {
      this.refuseIfReadOnly();
      await rm(this.plainFile, { force: true });
      const enc = this.enc;
      if (enc) {
        for (const name of await this.segmentNames(enc)) {
          await rm(join(enc.dataDir, name), { force: true });
        }
      }
      this.open = enc ? "" : null;
      this.nextSegment = null;
    });
  }

  /** Resolves when everything handed over so far has been written (or has failed). */
  whenWritten(): Promise<void> {
    return this.writing.catch(() => undefined);
  }
}
