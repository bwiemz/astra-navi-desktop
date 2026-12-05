import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { EncryptedStore } from "./encryptedStore.ts";

/**
 * Which skills were imported from another assistant, kept sealed in the data folder.
 *
 * An imported skill is another program's instructions: she follows it as untrusted data. The
 * note beside it (`.astra-import-meta.json`) says so, but the skills live in her folder in
 * the user's Documents, where a sync client, a backup tool or a copy that skips dotfiles can
 * drop the note. So the daemon also records each one here, before any file of it is written:
 * the name of its folder and the digest of its `SKILL.md`. A skill is treated as imported when
 * its note is there, or its folder's name is recorded, or its text is: deleting the note, or
 * the note and an edit of the text, never makes it trusted. Nothing here makes one trusted
 * either: a skill once imported stays imported.
 */

/** The sealed record's name: it says what kind of record it is, nothing of what it holds. */
export const IMPORTED_SKILL_RECORD_FILE = "skill-provenance.enc";
/** The note an import writes beside each skill. */
export const IMPORTED_SKILL_NOTE = ".astra-import-meta.json";

const RECORD_VERSION = 1;
/**
 * The most skills the record holds. Far above any real use: past it an import is refused
 * whole, never let through with skills the record does not cover. Entries are never dropped
 * to make room, not even for a folder that is gone: one moved away and back, or restored from
 * a backup, would come back trusted.
 */
export const IMPORTED_SKILL_RECORD_LIMIT = 10_000;
/** A `SKILL.md` larger than this is not read for its digest (the loader does not read it). */
const MAX_DIGESTED_BYTES = 512 * 1024;

export interface ImportedSkillEntry {
  /** The skill's folder's name in a skills folder. */
  folder: string;
  /** The digest of its `SKILL.md` as the loader reads it, when it could be read. */
  sha256: string | null;
}

/** The digest of a skill's text, as her skill loader computes it (`parseSkillMd`). */
export function skillTextDigest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function parseEntries(text: string): ImportedSkillEntry[] {
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null) throw new Error("not a record");
  const { version, skills } = parsed as Record<string, unknown>;
  if (version !== RECORD_VERSION || !Array.isArray(skills)) throw new Error("not a record");
  return skills.map((raw: unknown) => {
    const entry = raw as Record<string, unknown> | null;
    const folder = entry?.["folder"];
    const sha256 = entry?.["sha256"];
    if (typeof folder !== "string" || (sha256 !== null && typeof sha256 !== "string")) {
      throw new Error("not a record");
    }
    return { folder, sha256 };
  });
}

/** Skills could not be recorded, so an import that needed them wrote no file of them. */
export class ImportedSkillRecordError extends Error {
  readonly code: "IMPORTED_SKILL_RECORD_FULL" | "IMPORTED_SKILL_RECORD_UNOPENED";
  constructor(code: ImportedSkillRecordError["code"], message: string) {
    super(message);
    this.code = code;
    this.name = "ImportedSkillRecordError";
  }
}

export class ImportedSkillRecord {
  private readonly enc: EncryptedStore;
  private readonly entries: ImportedSkillEntry[] = [];
  private readonly folders = new Set<string>();
  private readonly digests = new Set<string>();
  private unopened = false;
  private writing: Promise<void> = Promise.resolve();

  private constructor(enc: EncryptedStore) {
    this.enc = enc;
  }

  /**
   * Opens the record. One that is there but does not open is left as it is, never written
   * over, and while it does not open every skill is taken for an imported one: what it
   * recorded cannot be told apart from the user's own.
   */
  static async open(enc: EncryptedStore): Promise<ImportedSkillRecord> {
    const record = new ImportedSkillRecord(enc);
    try {
      const text = (await enc.readEncrypted(IMPORTED_SKILL_RECORD_FILE)).toString("utf8");
      record.remember(record.unrecorded(parseEntries(text)));
    } catch (error) {
      if (!isMissing(error)) {
        record.unopened = true;
        console.warn(
          `[skills] "${IMPORTED_SKILL_RECORD_FILE}" does not open: every skill is treated as imported, so untrusted, until it does.`,
        );
      }
    }
    return record;
  }

  /** True when the record is there but does not open. */
  get damaged(): boolean {
    return this.unopened;
  }

  /** True when the skill in `folder`, whose `SKILL.md` has digest `sha256`, was imported. */
  isImported(folder: string, sha256: string): boolean {
    return this.unopened || this.folders.has(folder) || this.digests.has(sha256);
  }

  /** Those of `entries` not recorded yet, each once. Changes nothing. */
  private unrecorded(entries: readonly ImportedSkillEntry[]): ImportedSkillEntry[] {
    const folders = new Set(this.folders);
    const digests = new Set(this.digests);
    const fresh: ImportedSkillEntry[] = [];
    for (const { folder, sha256 } of entries) {
      if (folders.has(folder) && (sha256 === null || digests.has(sha256))) continue;
      fresh.push({ folder, sha256 });
      folders.add(folder);
      if (sha256 !== null) digests.add(sha256);
    }
    return fresh;
  }

  private remember(fresh: readonly ImportedSkillEntry[]): void {
    for (const entry of fresh) {
      this.entries.push(entry);
      this.folders.add(entry.folder);
      if (entry.sha256 !== null) this.digests.add(entry.sha256);
    }
  }

  /**
   * Records skills as imported and seals the record. Resolves once it is written: an import
   * writes no file of a skill before then. Rejects, recording none of them, when the record
   * does not open or they would take it past its limit; and when the sealed write fails, the
   * record is left as it was, so the same skills are written in full when asked again.
   */
  add(entries: readonly ImportedSkillEntry[]): Promise<void> {
    const run = async (): Promise<void> => {
      const fresh = this.unrecorded(entries);
      if (fresh.length === 0) return;
      if (this.unopened) {
        throw new ImportedSkillRecordError(
          "IMPORTED_SKILL_RECORD_UNOPENED",
          `The record of imported skills does not open, so no skill was recorded and nothing was imported.`,
        );
      }
      if (this.entries.length + fresh.length > IMPORTED_SKILL_RECORD_LIMIT) {
        throw new ImportedSkillRecordError(
          "IMPORTED_SKILL_RECORD_FULL",
          `The record of imported skills holds ${this.entries.length} of at most ${IMPORTED_SKILL_RECORD_LIMIT}: the ${fresh.length} new ones do not fit, so none was recorded and nothing was imported.`,
        );
      }
      // Sealed first, then kept: a write that fails leaves the record as it was.
      await this.enc.writeEncrypted(
        IMPORTED_SKILL_RECORD_FILE,
        JSON.stringify({ version: RECORD_VERSION, skills: [...this.entries, ...fresh] }),
      );
      this.remember(fresh);
    };
    const next = this.writing.catch(() => undefined).then(run);
    this.writing = next;
    return next;
  }
}

/** A skill's `SKILL.md`, read without following a link; null when it is not a plain file. */
async function readSkillText(file: string): Promise<string | null> {
  const handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)).catch(
    () => null,
  );
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_DIGESTED_BYTES) return null;
    return await handle.readFile("utf8");
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * The skills in `roots` that have an import note beside them (whatever it says, and if it is
 * a link): what the record is filled from at start, so that a skill imported without the
 * daemon, or moved out of the data folder before her data was unlocked, is recorded too.
 */
export async function notedSkills(roots: readonly string[]): Promise<ImportedSkillEntry[]> {
  const found: ImportedSkillEntry[] = [];
  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = join(root, entry.name);
      if (!(await lstat(join(dir, IMPORTED_SKILL_NOTE)).catch(() => null))) continue;
      const text = await readSkillText(join(dir, "SKILL.md"));
      found.push({ folder: entry.name, sha256: text === null ? null : skillTextDigest(text) });
    }
  }
  return found;
}
