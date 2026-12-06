import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { assertDataDirWritable } from "./dataDirFreeze.ts";
import {
  QUARANTINE_DIR_NAME,
  withExclusiveLockFile,
  type EncryptedStore,
} from "./encryptedStore.ts";
import { openNoFollow } from "./noFollowOpen.ts";

/**
 * Which skills were imported from another assistant, kept sealed in the data folder.
 *
 * An imported skill is another program's instructions: she follows it as untrusted data. The
 * note beside it (`.astra-import-meta.json`) says so, but the skills live in her folder in
 * the user's Documents, where a sync client, a backup tool or a copy that skips dotfiles can
 * drop the note. So every import records each skill here first, before any file of it is
 * written: the name of its folder and the digest of its `SKILL.md`. A skill is treated as
 * imported when its note is there, or its folder's name is recorded, or its text is: deleting
 * the note, or the note and an edit of the text, never makes it trusted. Nothing here makes
 * one trusted either: a skill once imported stays imported.
 *
 * Where what was recorded can no longer be shown, every skill there is then is taken for an
 * imported one: while the record does not open; when it is gone though one was kept here
 * (her settings say so, or "Start fresh" set her data aside); and when a restore could not
 * open the record it replaced or the one it brought (the record it writes asks for that).
 */

/** The sealed record's name: it says what kind of record it is, nothing of what it holds. */
export const IMPORTED_SKILL_RECORD_FILE = "skill-provenance.enc";
/** The note an import writes beside each skill. */
export const IMPORTED_SKILL_NOTE = ".astra-import-meta.json";
/**
 * Held (created exclusively, with `{pid, token}` in it, and removed after) while one of her
 * programs reads the record, adds to it and writes it back: two of them adding at once (the
 * app and the service, or the CLI) each keep what the other added.
 */
export const IMPORTED_SKILL_RECORD_LOCK = "skill-provenance.lock";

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

interface ParsedRecord {
  entries: ImportedSkillEntry[];
  /** Every skill present at the next start is to be recorded as imported. */
  everyPresent: boolean;
}

function parseRecord(text: string): ParsedRecord {
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null) throw new Error("not a record");
  const { version, skills, everyPresent } = parsed as Record<string, unknown>;
  if (version !== RECORD_VERSION || !Array.isArray(skills)) throw new Error("not a record");
  if (everyPresent !== undefined && typeof everyPresent !== "boolean") {
    throw new Error("not a record");
  }
  const entries = skills.map((raw: unknown) => {
    const entry = raw as Record<string, unknown> | null;
    const folder = entry?.["folder"];
    const sha256 = entry?.["sha256"];
    if (typeof folder !== "string" || (sha256 !== null && typeof sha256 !== "string")) {
      throw new Error("not a record");
    }
    return { folder, sha256 };
  });
  return { entries, everyPresent: everyPresent === true };
}

function recordText(entries: readonly ImportedSkillEntry[], everyPresent: boolean): string {
  return JSON.stringify({
    version: RECORD_VERSION,
    skills: entries,
    ...(everyPresent ? { everyPresent: true } : {}),
  });
}

/** Entries, each kept once: one whose folder and text are both covered already adds nothing. */
class Coverage {
  readonly entries: ImportedSkillEntry[] = [];
  readonly folders = new Set<string>();
  readonly digests = new Set<string>();

  /** Those of `entries` not covered yet, each once. Changes nothing. */
  uncovered(entries: readonly ImportedSkillEntry[]): ImportedSkillEntry[] {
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

  /** Covers `entries` from now on. */
  take(entries: readonly ImportedSkillEntry[]): void {
    for (const entry of this.uncovered(entries)) {
      this.entries.push(entry);
      this.folders.add(entry.folder);
      if (entry.sha256 !== null) this.digests.add(entry.sha256);
    }
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** A plain folder name, as one entry of a skills folder: no path in it, never `.` or `..`. */
export function isSkillFolderName(folder: string): boolean {
  return (
    folder.length > 0 &&
    folder.length <= 255 &&
    folder !== "." &&
    folder !== ".." &&
    !/[/\\\0]/.test(folder)
  );
}

/**
 * Skills to record, as another program of hers sends them (`skills.recordImported`): each a
 * plain folder name and the hex digest of its text, or null. Throws on anything else.
 */
export function parseImportedSkillEntries(raw: unknown): ImportedSkillEntry[] {
  if (!Array.isArray(raw) || raw.length > IMPORTED_SKILL_RECORD_LIMIT) {
    throw new Error(`"skills" must be a list of at most ${IMPORTED_SKILL_RECORD_LIMIT} skills.`);
  }
  return raw.map((item: unknown) => {
    const entry =
      typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {};
    const { folder, sha256 } = entry;
    if (
      typeof folder !== "string" ||
      !isSkillFolderName(folder) ||
      (sha256 !== null && (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)))
    ) {
      throw new Error('Each skill needs a folder name and a "sha256" (hex, or null).');
    }
    return { folder, sha256 };
  });
}

/** Skills could not be recorded, so an import that needed them wrote no file of them. */
export class ImportedSkillRecordError extends Error {
  readonly code:
    "IMPORTED_SKILL_RECORD_FULL" | "IMPORTED_SKILL_RECORD_UNOPENED" | "IMPORTED_SKILL_RECORD_BUSY";
  constructor(code: ImportedSkillRecordError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.name = "ImportedSkillRecordError";
  }
}

function unopenedError(): ImportedSkillRecordError {
  return new ImportedSkillRecordError(
    "IMPORTED_SKILL_RECORD_UNOPENED",
    `The record of imported skills does not open, so no skill was recorded and nothing was imported.`,
  );
}

function unopenedForDisown(): Error {
  return new Error(
    `The record of imported skills does not open, so every skill is taken for an imported one until it does. Nothing was changed.`,
  );
}

export class ImportedSkillRecord {
  private readonly enc: EncryptedStore;
  private readonly lockPath: string;
  private readonly known = new Coverage();
  private unopened = false;
  private absent = false;
  private everyPresentAsked = false;
  private writing: Promise<void> = Promise.resolve();

  private constructor(enc: EncryptedStore) {
    this.enc = enc;
    this.lockPath = join(enc.dataDir, IMPORTED_SKILL_RECORD_LOCK);
  }

  /**
   * Opens the record. One that is there but does not open is left as it is, never written
   * over, and while it does not open every skill is taken for an imported one: what it
   * recorded cannot be told apart from the user's own.
   */
  static async open(enc: EncryptedStore): Promise<ImportedSkillRecord> {
    const record = new ImportedSkillRecord(enc);
    try {
      const parsed = parseRecord(
        (await enc.readEncrypted(IMPORTED_SKILL_RECORD_FILE)).toString("utf8"),
      );
      record.known.take(parsed.entries);
      record.everyPresentAsked = parsed.everyPresent;
    } catch (error) {
      if (isMissing(error)) record.absent = true;
      else record.markUnopened();
    }
    return record;
  }

  private markUnopened(): void {
    if (this.unopened) return;
    this.unopened = true;
    console.warn(
      `[skills] "${IMPORTED_SKILL_RECORD_FILE}" does not open: every skill is treated as imported, so untrusted, until it does.`,
    );
  }

  /** True when the record is there but does not open. */
  get damaged(): boolean {
    return this.unopened;
  }

  /** True while there is no record on disk: none when it was opened, and none written since. */
  get missing(): boolean {
    return this.absent;
  }

  /** True when the record asks for every skill present at the next start to be recorded. */
  get asksForEveryPresent(): boolean {
    return this.everyPresentAsked;
  }

  /** True when the skill in `folder`, whose `SKILL.md` has digest `sha256`, was imported. */
  isImported(folder: string, sha256: string): boolean {
    return this.unopened || this.known.folders.has(folder) || this.known.digests.has(sha256);
  }

  /**
   * Takes `entries` for imported ones in this program from now on, before they are written:
   * for skills that must not load as trusted even if the record cannot be written.
   */
  holdAsImported(entries: readonly ImportedSkillEntry[]): void {
    this.known.take(entries);
  }

  /**
   * Records skills as imported and seals the record. Resolves once it is written: an import
   * writes no file of a skill before then. Rejects, recording none of them, when the record
   * does not open or they would take it past its limit; and when the sealed write fails, the
   * record is left as it was, so the same skills are written in full when asked again.
   *
   * The record on disk is read again under `IMPORTED_SKILL_RECORD_LOCK`, whatever this program
   * already knows, and written back with all of it kept and the new entries: another program of
   * hers adding at the same moment loses nothing. What is on disk is the record: an entry this
   * program holds that is gone from it was given back to the user (`astra skills own`) and is
   * not written again, unless `entries` names it. When there is no record on disk (it went
   * missing), what this program holds is written with the new entries.
   *
   * With `settle`, the record is written even when nothing in `entries` is new, if there is
   * none on disk yet or it asks for every present skill (which this write then answers).
   */
  add(entries: readonly ImportedSkillEntry[], options: { settle?: boolean } = {}): Promise<void> {
    const run = async (): Promise<void> => {
      const settle = options.settle === true && (this.absent || this.everyPresentAsked);
      if (entries.length === 0 && !settle) return;
      if (this.unopened) throw unopenedError();
      assertDataDirWritable(this.lockPath);
      let locked = false;
      try {
        await withExclusiveLockFile(this.lockPath, async () => {
          locked = true;
          await this.addUnderLock(entries, settle);
        });
      } catch (error) {
        if (locked) throw error;
        // The lock's own message speaks of a change of her key, which this is not.
        throw new ImportedSkillRecordError(
          "IMPORTED_SKILL_RECORD_BUSY",
          `The record of imported skills could not be taken for writing (another of her programs may be holding "${IMPORTED_SKILL_RECORD_LOCK}"), so no skill was recorded and nothing was imported. Try again once it has finished.`,
          { cause: error },
        );
      }
    };
    const next = this.writing.catch(() => undefined).then(run);
    this.writing = next;
    return next;
  }

  /** `add`'s write, made while `IMPORTED_SKILL_RECORD_LOCK` is held. */
  private async addUnderLock(
    entries: readonly ImportedSkillEntry[],
    settle: boolean,
  ): Promise<void> {
    const onDisk = await this.readUnderLock();
    const all = new Coverage();
    all.take(onDisk ? onDisk.entries : this.known.entries);
    const adding = all.uncovered(entries);
    if (adding.length === 0 && !settle) {
      // Nothing to write; what another program of hers recorded is held here from now on.
      this.known.take(all.entries);
      return;
    }
    if (adding.length > 0 && all.entries.length + adding.length > IMPORTED_SKILL_RECORD_LIMIT) {
      throw new ImportedSkillRecordError(
        "IMPORTED_SKILL_RECORD_FULL",
        `The record of imported skills holds ${all.entries.length} of at most ${IMPORTED_SKILL_RECORD_LIMIT}: the ${adding.length} new ones do not fit, so none was recorded and nothing was imported.`,
      );
    }
    all.take(adding);
    // A request for every present skill stays until a settling write answers it.
    const everyPresent = !settle && (onDisk?.everyPresent ?? false);
    // Sealed first, then kept: a write that fails leaves the record as it was.
    await this.enc.writeEncrypted(
      IMPORTED_SKILL_RECORD_FILE,
      recordText(all.entries, everyPresent),
    );
    this.known.take(all.entries);
    this.absent = false;
    this.everyPresentAsked = everyPresent;
  }

  /**
   * Gives the skill in `folder` back to the user: drops every entry for that folder, and takes
   * `digests` (those of its `SKILL.md` as it is now) out of every other entry, which keeps its
   * folder. Read and written back under `IMPORTED_SKILL_RECORD_LOCK`; nothing else is dropped.
   * Resolves to how many entries were dropped or changed: 0 when none named the folder or held
   * one of the digests, and then nothing is written.
   *
   * Only `astra skills own`, run by the user in a terminal, calls this: there is no RPC, local
   * API route, tool or plugin entry for it, and a command of hers that would start that CLI is
   * shown to the user first. This program still takes the skill for an imported one: the
   * change counts from her next start.
   */
  disown(folder: string, digests: readonly string[]): Promise<number> {
    const run = async (): Promise<number> => {
      if (this.unopened) throw unopenedForDisown();
      assertDataDirWritable(this.lockPath);
      return withExclusiveLockFile(
        this.lockPath,
        async () => {
          let onDisk: ParsedRecord | null;
          try {
            onDisk = await this.readUnderLock();
          } catch {
            throw unopenedForDisown();
          }
          if (onDisk === null) {
            throw new Error(
              "There is no record of imported skills here yet: start Astra Navi once, then try again. Nothing was changed.",
            );
          }
          if (onDisk.everyPresent) {
            throw new Error(
              "The record of imported skills asks for every skill there is to be recorded as imported at her next start (a restore could not open one): start Astra Navi once, then try again. Nothing was changed.",
            );
          }
          const dropped = new Set(digests);
          const kept: ImportedSkillEntry[] = [];
          let changed = 0;
          for (const entry of onDisk.entries) {
            if (entry.folder === folder) {
              changed += 1;
            } else if (entry.sha256 !== null && dropped.has(entry.sha256)) {
              changed += 1;
              kept.push({ folder: entry.folder, sha256: null });
            } else {
              kept.push(entry);
            }
          }
          if (changed > 0) {
            await this.enc.writeEncrypted(IMPORTED_SKILL_RECORD_FILE, recordText(kept, false));
          }
          return changed;
        },
        {
          heldTooLong: () =>
            new Error(
              `Another of her programs has been holding "${IMPORTED_SKILL_RECORD_LOCK}" for a long time. Nothing was changed: try again once it has finished.`,
            ),
        },
      );
    };
    const next = this.writing.catch(() => undefined).then(run);
    // Only what comes next waits on this one, whatever its outcome: its refusal is the caller's.
    this.writing = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** The record as it is on disk now, or null when there is none. */
  private async readUnderLock(): Promise<ParsedRecord | null> {
    try {
      return parseRecord(
        (await this.enc.readEncrypted(IMPORTED_SKILL_RECORD_FILE)).toString("utf8"),
      );
    } catch (error) {
      if (isMissing(error)) return null;
      this.markUnopened();
      throw unopenedError();
    }
  }
}

/** A skill's `SKILL.md`, read without following a link; null when it is not a plain file. */
async function readSkillText(file: string): Promise<string | null> {
  const handle = await openNoFollow(file, fsConstants.O_RDONLY).catch(() => null);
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

/** The skills in `roots` whose folder passes `keep`, each with the digest of its text. */
async function skillsIn(
  roots: readonly string[],
  keep: (dir: string) => Promise<boolean>,
): Promise<ImportedSkillEntry[]> {
  const found: ImportedSkillEntry[] = [];
  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = join(root, entry.name);
      if (!(await keep(dir))) continue;
      const text = await readSkillText(join(dir, "SKILL.md"));
      found.push({ folder: entry.name, sha256: text === null ? null : skillTextDigest(text) });
    }
  }
  return found;
}

/**
 * The skills in `roots` that have an import note beside them (whatever it says, and if it is
 * a link): what the record is filled from at start, so that a skill imported by an older
 * version, or moved out of the data folder before her data was unlocked, is recorded too.
 */
export async function notedSkills(roots: readonly string[]): Promise<ImportedSkillEntry[]> {
  return skillsIn(
    roots,
    async (dir) => (await lstat(join(dir, IMPORTED_SKILL_NOTE)).catch(() => null)) !== null,
  );
}

/** Every skill folder in `roots`, as her skill loader finds them (a linked folder is not one). */
export async function skillsPresent(roots: readonly string[]): Promise<ImportedSkillEntry[]> {
  return skillsIn(roots, () => Promise.resolve(true));
}

/** True when "Start fresh" has set her data aside in `dataDir` (`quarantined-locked/`). */
export async function dataWasSetAside(dataDir: string): Promise<boolean> {
  const root = join(dataDir, QUARANTINE_DIR_NAME);
  const info = await lstat(root).catch(() => null);
  if (!info?.isDirectory()) return false;
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return entries.some((entry) => entry.isDirectory());
}

/**
 * Opens the record as her daemon starts, and fills it in before any skill is loaded: with
 * the skills that have an import note beside them, and, where what was recorded can no longer
 * be shown, with every skill folder in `roots`. That is when the record asks for it (a restore
 * that could not open a record), and when there is none though one was kept before
 * (`keptBefore`: her settings say one was, or "Start fresh" set her data aside). A record is
 * written even when it has nothing in it, so that from now on its absence means it was lost.
 * A record that does not open is left as it is (every skill is untrusted meanwhile).
 */
export async function openImportedSkillRecordAtStart(options: {
  enc: EncryptedStore;
  roots: readonly string[];
  keptBefore: boolean;
}): Promise<ImportedSkillRecord> {
  const record = await ImportedSkillRecord.open(options.enc);
  if (record.damaged) return record;
  const entries = await notedSkills(options.roots);
  const lost = record.missing && options.keptBefore;
  if (lost || record.asksForEveryPresent) {
    const present = await skillsPresent(options.roots);
    // Held now, so that none of them loads as trusted even if the write below fails.
    record.holdAsImported(present);
    entries.unshift(...present);
    console.warn(
      lost
        ? `[skills] "${IMPORTED_SKILL_RECORD_FILE}" is gone though one was kept here: every skill there is now (${present.length}) is recorded as imported, so untrusted.`
        : `[skills] a restore could not open the record of imported skills it replaced or brought: every skill there is now (${present.length}) is recorded as imported, so untrusted.`,
    );
  }
  try {
    await record.add(entries, { settle: true });
  } catch (error) {
    console.warn(
      "[skills] the record of imported skills was not written (her skills with an import note are untrusted meanwhile; tried again at the next start):",
      error instanceof Error ? error.message : error,
    );
  }
  return record;
}

/**
 * The record a profile restore writes, sealed with `sealer` (the key the folder has
 * afterwards), or null when neither the record here (`current`) nor the backup's (`restored`)
 * exists and none was lost here: every entry of both, never fewer than either. When one of
 * them is there but does not open (with its `opener`), or the one here is gone though one was
 * kept (`lostHere`), what it held cannot be shown, and the record written asks for every skill
 * present at the next start to be recorded as imported.
 */
export function restoredImportedSkillRecord(options: {
  current: { sealed: string; opener: EncryptedStore } | null;
  restored: { sealed: string; opener: EncryptedStore } | null;
  sealer: EncryptedStore;
  lostHere?: boolean;
}): Buffer | null {
  const sources = [options.current, options.restored].filter(
    (source): source is { sealed: string; opener: EncryptedStore } => source !== null,
  );
  const lostHere = options.current === null && options.lostHere === true;
  if (sources.length === 0 && !lostHere) return null;
  const all = new Coverage();
  let everyPresent = lostHere;
  for (const { sealed, opener } of sources) {
    try {
      const parsed = parseRecord(
        opener.unseal(sealed, IMPORTED_SKILL_RECORD_FILE).toString("utf8"),
      );
      all.take(parsed.entries);
      everyPresent ||= parsed.everyPresent;
    } catch {
      everyPresent = true;
    }
  }
  const envelope = options.sealer.seal(
    recordText(all.entries, everyPresent),
    IMPORTED_SKILL_RECORD_FILE,
  );
  return Buffer.from(JSON.stringify(envelope, null, 2), "utf8");
}
