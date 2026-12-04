import { randomBytes } from "node:crypto";
import { appendFile, chmod, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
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

/** One JSON document, sealed whole. */
export class SealedDocument {
  readonly plainFile: string;
  readonly sealedName: string;
  private readonly enc: EncryptedStore | null;

  constructor(plainFile: string, enc?: EncryptedStore | null) {
    this.plainFile = plainFile;
    this.sealedName = sealedNameFor(plainFile);
    this.enc = enc ?? null;
  }

  /** The document's text, or null when there is none yet. */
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
    try {
      const text = (await enc.readEncrypted(this.sealedName)).toString("utf8");
      await dropPlain(this.plainFile);
      return text;
    } catch (error) {
      if (!isMissing(error)) throw error;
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
    await this.enc.writeEncrypted(this.sealedName, text);
    await dropPlain(this.plainFile);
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
   */
  useEncryptedStore(enc: EncryptedStore): Promise<void> {
    this.enc = enc;
    this.open = null;
    this.nextSegment = null;
    return this.queue(() => this.sealLegacy());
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
      const enc = this.enc;
      if (!enc) {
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
