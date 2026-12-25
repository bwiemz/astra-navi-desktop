import { existsSync } from "node:fs";
import { lstat, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { readSmallFile } from "./gitRepoSafety.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import { isInside } from "./riskRules.ts";
import type { CopyRecord, WorktreeGit } from "./worktreeGit.ts";
import { keepStartIndex, letIndexAge } from "./worktreeIndex.ts";
import {
  NOTHING_NOTED,
  type CopyNote,
  type StartIndex,
  type WorkerNotes,
} from "./worktreeNotes.ts";
import {
  filtersForCopy,
  fingerprint,
  programsNotIn,
  settingsNow,
  startSettings,
  startsProgram,
  withAccepted,
  type ProgramSetting,
  type ScopedSetting,
  type StartSettings,
} from "./worktreeSettings.ts";
import type { MissionWorktreeInfo } from "./worktreeTypes.ts";

/** What the owner's repository notes about its worktrees, and what the app adds to it. */

/** Kept in the copy's own record, so it goes when the copy goes. */
const START_RECORD_FILE = "astra-mission-start.json";
const MAX_START_RECORD_BYTES = 1 << 20;
const MISSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const FULL_COMMIT = /^[0-9a-f]{40}$/i;

export function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validates a mission ID suitable for safe worktree paths and `astra/mission-<id>` branch names. */
export function validateMissionWorktreeId(missionId: string): string {
  if (typeof missionId !== "string") {
    throw new Error("Mission ID must be a string.");
  }
  const trimmed = missionId.trim();
  if (
    !trimmed ||
    !MISSION_ID_RE.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock")
  ) {
    throw new Error(
      `Invalid missionId "${String(missionId).slice(0, 64)}" for isolated git worktree.`,
    );
  }
  return trimmed;
}

/** Validates a git branch/ref argument against injection, control chars, and invalid git ref syntax. */
export function validateGitRefName(ref: string): string {
  if (typeof ref !== "string") {
    throw new Error("Git ref must be a string.");
  }
  const trimmed = ref.trim();
  if (
    !trimmed ||
    hasControlChars(trimmed) ||
    trimmed.startsWith("-") ||
    !SAFE_GIT_REF_RE.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    trimmed.includes("//") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock")
  ) {
    throw new Error(`Invalid or unsafe git ref "${String(ref).slice(0, 80)}".`);
  }
  return trimmed;
}

/**
 * What a copy was started from. Whoever may write in the owner's repository may write this too,
 * so it says nothing on what is run: that is in the app's own notes (`worktreeNotes.ts`).
 */
export interface StartRecord {
  baseBranch: string;
  baseCommit: string;
  createdAt: string;
  /** The owner's folder; copies made before this was noted lack it. */
  repoRoot: string | null;
}

async function pathIn(file: string, prefix: string): Promise<string | null> {
  if (!(await lstat(file).catch(() => null))?.isFile()) return null;
  const text = await readSmallFile(file, 8192).then(
    (bytes) => bytes.toString("utf8"),
    () => "",
  );
  const path = text.startsWith(prefix) ? text.slice(prefix.length).replace(/(?<![\r\n])[\r\n]+$/, "") : "";
  // Windows would send the owner's sign-in to another machine for a mere look.
  if (!path || path.includes("\0") || path.startsWith("//") || isNetworkPath(path, "win32"))
    return null;
  return resolve(dirname(file), path);
}

/**
 * The record that a copy's `.git` file names, if git made it for this very folder: a worker can
 * write anything there, so it is read as data. The repository may not lie among the copies.
 */
export async function recordOfCopy(worktreePath: string): Promise<CopyRecord | null> {
  try {
    const named = await pathIn(join(worktreePath, ".git"), "gitdir: ");
    if (named === null) return null;
    const adminDir = await realpath(named);
    const commonDir = dirname(dirname(adminDir));
    if (basename(dirname(adminDir)) !== "worktrees") return null;
    if (isInside(commonDir, dirname(worktreePath))) return null;
    const back = await pathIn(join(adminDir, "gitdir"), "");
    if (back === null || basename(back) !== ".git") return null;
    const same = (await realpath(dirname(back))) === (await realpath(worktreePath));
    return same ? { adminDir, commonDir } : null;
  } catch {
    return null;
  }
}

async function recordsIn(commonDir: string): Promise<CopyRecord[]> {
  const names = await readdir(join(commonDir, "worktrees")).catch((): string[] => []);
  return names.map((name) => ({ adminDir: join(commonDir, "worktrees", name), commonDir }));
}

/** The record of a copy whose folder is gone or no longer names it. */
async function findRecord(commonDir: string, worktreePath: string): Promise<CopyRecord | null> {
  for (const record of await recordsIn(commonDir)) {
    const back = await pathIn(join(record.adminDir, "gitdir"), "");
    if (back === join(worktreePath, ".git")) return record;
  }
  return null;
}

/** Reads what the app noted when it made a copy; null when there is nothing usable. */
export async function readStartRecord(record: CopyRecord): Promise<StartRecord | null> {
  try {
    const file = join(record.adminDir, START_RECORD_FILE);
    if (!(await lstat(file)).isFile()) return null;
    const bytes = await readSmallFile(file, MAX_START_RECORD_BYTES);
    const noted = JSON.parse(bytes.toString("utf8")) as Record<string, unknown> | null;
    const { baseBranch, baseCommit, createdAt, repoRoot } = noted ?? {};
    if (
      typeof baseBranch !== "string" ||
      typeof baseCommit !== "string" ||
      typeof createdAt !== "string" ||
      !FULL_COMMIT.test(baseCommit) ||
      !Number.isFinite(Date.parse(createdAt))
    ) {
      return null;
    }
    return {
      baseBranch: validateGitRefName(baseBranch),
      baseCommit,
      createdAt,
      repoRoot: typeof repoRoot === "string" ? repoRoot : null,
    };
  } catch {
    return null;
  }
}

/** A copy that can be read: its record, and the project's settings from before its worker. */
export interface OpenCopy {
  record: CopyRecord;
  settings: StartSettings;
  /** Null for a copy of which the app has no such note. */
  index: StartIndex | null;
}

/** What a new copy is made with. */
export interface NewCopySettings {
  settings: StartSettings;
  /** All that git goes by in the project, but for what is in `doubtful`. */
  all: readonly ScopedSetting[];
  /** The programs that may be another worker's. */
  doubtful: readonly ProgramSetting[];
}

const prints = (some: readonly ProgramSetting[]): string[] =>
  some.map(({ name, value }) => fingerprint({ key: name, value }));

/** Keeps the records of the copies this run of the app knows, by their folder. */
export class CopyRecords {
  private readonly git: WorktreeGit;
  private readonly notes: WorkerNotes;
  private readonly known = new Map<string, OpenCopy>();

  constructor(git: WorktreeGit, notes: WorkerNotes) {
    this.git = git;
    this.notes = notes;
  }

  /**
   * To be asked before the copy is made: afterwards its worker may have changed the settings. A
   * program that they name now may already be the work of another one, and stays off until the
   * owner has said that it is his (`accept`) or has removed it: one that came up while there was
   * a copy, and, when there is a copy of which nothing is noted, each that only the repository
   * itself names. `copies` is the folder the copies are in.
   */
  async settingsForNewCopy(repoRoot: string, copies: string): Promise<NewCopySettings> {
    const commonDir = await this.git.commonDirOf(repoRoot);
    if (commonDir === null) throw new Error(`"${repoRoot}" is not a valid git repository.`);
    const [now, notes] = await Promise.all([settingsNow(this.git, repoRoot), this.notes.read()]);
    const { suspects, accepted } = notes.projects.get(commonDir) ?? NOTHING_NOTED;
    const noted = [...notes.copies].filter(([, copy]) => copy.commonDir === commonDir);
    const inGit = await this.copiesIn(commonDir, copies);
    const isAllNoted = inGit.every((copy) => notes.copies.has(copy));
    const isKnown = (one: ScopedSetting): boolean => {
      const print = fingerprint(one);
      if (!startsProgram(one) || accepted.includes(print)) return true;
      if (suspects.includes(print) || (one.local && !isAllNoted)) return false;
      return noted.every(([, copy]) => copy.settings.programs.includes(print));
    };
    const all = now.filter(isKnown);
    // One whose folder was deleted by hand stays in git's list, and would be one without a note.
    const gone = noted
      .map(([copy]) => copy)
      .filter((copy) => !existsSync(copy) && !inGit.includes(copy));
    const unknown = now.filter((one) => !isKnown(one)).map(fingerprint);
    if (gone.length > 0 || unknown.some((print) => !suspects.includes(print))) {
      await this.noteSuspects(commonDir, now, unknown, gone);
    }
    const settings = await startSettings(this.git, repoRoot, commonDir, all);
    return { settings, all, doubtful: programsNotIn(now, new Set(settings.programs)) };
  }

  /** The copies of a project that git knows of, by their folder. */
  private async copiesIn(commonDir: string, copies: string): Promise<string[]> {
    const places = (await recordsIn(commonDir)).map((record) =>
      pathIn(join(record.adminDir, "gitdir"), ""),
    );
    return (await Promise.all(places))
      .filter((place) => place !== null)
      .map((place) => dirname(place))
      .filter((copy) => dirname(copy) === copies);
  }

  /** Also forgets `gone` copies, and the suspects that the settings no longer name. */
  private async noteSuspects(
    commonDir: string,
    now: readonly ScopedSetting[],
    found: readonly string[],
    gone: readonly string[],
  ): Promise<void> {
    const named = new Set(now.filter(startsProgram).map(fingerprint));
    await this.notes.change((notes) => {
      const { suspects, accepted } = notes.projects.get(commonDir) ?? NOTHING_NOTED;
      const all = [...new Set([...suspects, ...found])].filter((print) => named.has(print));
      if (all.length + accepted.length === 0) notes.projects.delete(commonDir);
      else notes.projects.set(commonDir, { suspects: all, accepted });
      for (const copy of gone) notes.copies.delete(copy);
    });
  }

  /**
   * Notes what a new copy was started from, for when the app finds it again after a crash.
   * Without it the merge target would be whatever branch the repository is on by then.
   */
  async noteNew(info: MissionWorktreeInfo, settings: StartSettings): Promise<void> {
    const { worktreePath, repoRoot, baseBranch, baseCommit, createdAt } = info;
    const record = await recordOfCopy(worktreePath);
    if (record === null) return;
    const indexFile = join(record.adminDir, "index");
    if (filtersForCopy(settings.config, repoRoot, dirname(worktreePath)).unusable.size > 0) {
      await letIndexAge(indexFile).catch(() => undefined);
    }
    const index = await keepStartIndex(indexFile, worktreePath).catch(() => null);
    this.known.set(worktreePath, { record, settings, index });
    const note: CopyNote = { commonDir: record.commonDir, settings, index };
    await this.notes.change((notes) => {
      notes.copies.set(worktreePath, note);
    });
    // The worker can do without it; only a crash would miss it.
    await writeFile(
      join(record.adminDir, START_RECORD_FILE),
      JSON.stringify({ repoRoot, baseBranch, baseCommit, createdAt }),
      { mode: 0o600 },
    ).catch(() => undefined);
  }

  /** What is needed to read a copy. Its own `.git` must still be the file that git made. */
  async open(entry: MissionWorktreeInfo): Promise<OpenCopy> {
    const { worktreePath, repoRoot } = entry;
    const known = this.known.get(worktreePath);
    const record = await recordOfCopy(worktreePath);
    const isTheSame = known
      ? record?.adminDir === known.record.adminDir
      : record !== null && record.commonDir === (await this.git.commonDirOf(repoRoot));
    if (record === null || !isTheSame) {
      if (!existsSync(worktreePath)) {
        throw new Error(`This copy is no longer there: ${worktreePath}.`);
      }
      throw new Error(
        `The file that ties this copy to your project (.git) was changed or removed, so git can't tell what the worker did. What it wrote is still in ${worktreePath}.`,
      );
    }
    if (known) return known;
    const { copies, projects } = await this.notes.read();
    const note = copies.get(worktreePath);
    const opened =
      note?.commonDir === record.commonDir
        ? { record, settings: note.settings, index: note.index }
        : {
            record,
            settings: await this.guessSettings(repoRoot, projects.get(record.commonDir)),
            index: null,
          };
    this.known.set(worktreePath, opened);
    return opened;
  }

  /**
   * For a copy of which nothing is noted: one from an older version of the app, or whose notes
   * are lost. A program that only the repository itself names may be the worker's.
   */
  private async guessSettings(
    repoRoot: string,
    { suspects, accepted } = NOTHING_NOTED,
  ): Promise<StartSettings> {
    const commonDir = await this.git.commonDirOf(repoRoot);
    if (commonDir === null) throw new Error(`"${repoRoot}" is not a valid git repository.`);
    const known = (await settingsNow(this.git, repoRoot)).filter((one) => {
      const print = fingerprint(one);
      return (
        !startsProgram(one) || accepted.includes(print) || (!one.local && !suspects.includes(print))
      );
    });
    return startSettings(this.git, repoRoot, commonDir, known);
  }

  /**
   * Notes the owner's word that the programs he was shown are his, for all copies of the project.
   * Returns false when his settings name others by now.
   */
  async accept(entry: MissionWorktreeInfo, shown: readonly ProgramSetting[]): Promise<boolean> {
    const { record, settings } = await this.open(entry);
    const now = await settingsNow(this.git, entry.repoRoot);
    const later = programsNotIn(now, new Set(settings.programs));
    const isSame =
      later.length === shown.length &&
      later.every((one, i) => one.name === shown[i]?.name && one.value === shown[i].value);
    if (!isSame) return false;
    const { commonDir } = record;
    const his = new Set(prints(later));
    await this.notes.change((notes) => {
      const { suspects, accepted } = notes.projects.get(commonDir) ?? NOTHING_NOTED;
      notes.projects.set(commonDir, {
        suspects: suspects.filter((print) => !his.has(print)),
        accepted: [...new Set([...accepted, ...his])],
      });
      for (const [copy, note] of notes.copies) {
        if (note.commonDir !== commonDir) continue;
        notes.copies.set(copy, { ...note, settings: withAccepted(note.settings, now, his) });
      }
    });
    for (const [copy, open] of this.known) {
      if (open.record.commonDir !== commonDir) continue;
      this.known.set(copy, { ...open, settings: withAccepted(open.settings, now, his) });
    }
    return true;
  }

  /**
   * To be told when a copy was deleted: the programs that came up while it was there stay off in
   * the project's later copies as well.
   */
  async forget(entry: MissionWorktreeInfo): Promise<void> {
    const { worktreePath, repoRoot } = entry;
    const commonDir = await this.git.commonDirOf(repoRoot);
    if (commonDir === null) return;
    const { copies, projects } = await this.notes.read();
    const known = this.known.get(worktreePath);
    this.known.delete(worktreePath);
    const settings =
      known?.settings ??
      copies.get(worktreePath)?.settings ??
      (await this.guessSettings(repoRoot, projects.get(commonDir)));
    const accepted = projects.get(commonDir)?.accepted ?? [];
    const now = await settingsNow(this.git, repoRoot);
    const later = programsNotIn(now, new Set([...settings.programs, ...accepted]));
    await this.noteSuspects(commonDir, now, prints(later), [worktreePath]);
  }

  /** The record of a copy that is to be deleted, whatever its worker did to it. */
  async recordToDelete(entry: MissionWorktreeInfo): Promise<CopyRecord | null> {
    const known = this.known.get(entry.worktreePath);
    if (known) return known.record;
    const commonDir = await this.git.commonDirOf(entry.repoRoot);
    return commonDir === null ? null : findRecord(commonDir, entry.worktreePath);
  }
}
