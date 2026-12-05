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
const MAX_RECORDED = 10_000;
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
      for (const entry of parseEntries(text)) record.remember(entry);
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

  private remember(entry: ImportedSkillEntry): boolean {
    const known =
      this.folders.has(entry.folder) && (entry.sha256 === null || this.digests.has(entry.sha256));
    if (known) return false;
    this.entries.push({ folder: entry.folder, sha256: entry.sha256 });
    this.folders.add(entry.folder);
    if (entry.sha256 !== null) this.digests.add(entry.sha256);
    return true;
  }

  /**
   * Records skills as imported and seals the record. Resolves once it is written: an import
   * writes no file of a skill before then. While the record does not open, nothing is written
   * (every skill is treated as imported meanwhile).
   */
  add(entries: readonly ImportedSkillEntry[]): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.unopened) return;
      let changed = false;
      for (const entry of entries) {
        if (this.entries.length >= MAX_RECORDED) break;
        if (this.remember(entry)) changed = true;
      }
      if (!changed) return;
      await this.enc.writeEncrypted(
        IMPORTED_SKILL_RECORD_FILE,
        JSON.stringify({ version: RECORD_VERSION, skills: this.entries }),
      );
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
