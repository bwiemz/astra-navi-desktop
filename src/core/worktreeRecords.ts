import { existsSync } from "node:fs";
import { lstat, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { readSmallFile } from "./gitRepoSafety.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import { isInside } from "./riskRules.ts";
import type { CopyRecord, WorktreeGit } from "./worktreeGit.ts";
import { keepStartIndex, letIndexAge } from "./worktreeIndex.ts";
import type { CopyNote, MergeStep, StartIndex, WorkerNotes } from "./worktreeNotes.ts";
import type { OwnersProject } from "./worktreeOwnersFolder.ts";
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

/** A copy, and the project it is one of. */
export type CopyFolders = Pick<MissionWorktreeInfo, "repoRoot" | "worktreePath">;

/** What a new copy is made with. */
export interface NewCopySettings {
  settings: StartSettings;
  /** All that git goes by in the project. */
  all: readonly ScopedSetting[];
}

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
   * To be asked before the copy is made: afterwards its worker may have changed the settings. All
   * that they say now counts, as it does for the owner's own git. Else a filter that he set up
   * while an earlier copy was waiting would be missing in each one after it.
   */
  async settingsForNewCopy(repoRoot: string): Promise<NewCopySettings> {
    const commonDir = await this.git.commonDirOf(repoRoot);
    if (commonDir === null) throw new Error(`"${repoRoot}" is not a valid git repository.`);
    const all = await settingsNow(this.git, repoRoot);
    return { settings: await startSettings(this.git, repoRoot, commonDir, all), all };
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
      for (const copy of notes.copies.keys()) if (!existsSync(copy)) notes.copies.delete(copy);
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
  async open(entry: CopyFolders): Promise<OpenCopy> {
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
    const { copies, isKnown } = await this.notes.read();
    const note = copies.get(worktreePath);
    if (note?.commonDir === record.commonDir) {
      const opened = { record, settings: note.settings, index: note.index };
      this.known.set(worktreePath, opened);
      return opened;
    }
    const opened = { record, settings: await this.guessSettings(repoRoot, isKnown), index: null };
    if (!isKnown) return opened;
    this.known.set(worktreePath, opened);
    await this.notes.change((notes) => {
      if (notes.copies.has(worktreePath)) return;
      const { settings, index } = opened;
      notes.copies.set(worktreePath, { commonDir: record.commonDir, settings, index });
    });
    return opened;
  }

  /**
   * For a copy of which nothing is noted: one from an older version of the app, or whose note is
   * lost. What the project's settings say now then counts as its start, as it did in that version.
   * While nobody can say whether there is a note (`isCertain`), a program that only the repository
   * itself names may be the worker's, and stays off until the owner has said that it is his.
   */
  private async guessSettings(repoRoot: string, isCertain: boolean): Promise<StartSettings> {
    const commonDir = await this.git.commonDirOf(repoRoot);
    if (commonDir === null) throw new Error(`"${repoRoot}" is not a valid git repository.`);
    const known = (await settingsNow(this.git, repoRoot)).filter(
      (one) => isCertain || !one.local || !startsProgram(one),
    );
    return startSettings(this.git, repoRoot, commonDir, known);
  }

  /** What a merge from a copy goes by that may not be there any more. */
  async projectOf(repoRoot: string, from: MergeStep): Promise<OwnersProject> {
    const { copies } = await this.notes.read();
    const settings =
      copies.get(from.worktreePath)?.settings ?? (await this.guessSettings(repoRoot, true));
    return { record: { commonDir: from.commonDir }, settings };
  }

  /** The programs that the project's settings name, and that are not used on the copy's files. */
  async programsInQuestion(entry: MissionWorktreeInfo): Promise<ProgramSetting[]> {
    const { settings } = await this.open(entry);
    return programsNotIn(await settingsNow(this.git, entry.repoRoot), settings);
  }

  /**
   * Notes the owner's word that the programs he was shown are his, for all copies of the project.
   * Returns false when his settings name others by now.
   */
  async accept(entry: MissionWorktreeInfo, shown: readonly ProgramSetting[]): Promise<boolean> {
    const opened = await this.open(entry);
    const now = await settingsNow(this.git, entry.repoRoot);
    const later = programsNotIn(now, opened.settings);
    const isSame =
      later.length === shown.length &&
      later.every((one, i) => one.name === shown[i]?.name && one.value === shown[i].value);
    if (!isSame) return false;
    const { commonDir } = opened.record;
    const his = new Set(later.map(({ name, value }) => fingerprint({ key: name, value })));
    await this.notes.change((notes) => {
      for (const [copy, note] of notes.copies) {
        if (note.commonDir !== commonDir) continue;
        notes.copies.set(copy, { ...note, settings: withAccepted(note.settings, now, his) });
      }
    });
    this.known.set(entry.worktreePath, opened);
    for (const [copy, open] of this.known) {
      if (open.record.commonDir !== commonDir) continue;
      this.known.set(copy, { ...open, settings: withAccepted(open.settings, now, his) });
    }
    return true;
  }

  /** To be told when a copy was deleted. */
  async forget({ worktreePath }: Pick<CopyFolders, "worktreePath">): Promise<void> {
    this.known.delete(worktreePath);
    await this.notes.change((notes) => {
      notes.copies.delete(worktreePath);
    });
  }

  /** Finishes what is left to do for a copy whose folder was taken away when the app ended. */
  async forgetGone(worktreePath: string): Promise<void> {
    const note = (await this.notes.read()).copies.get(worktreePath);
    if (!note) return;
    const record = await findRecord(note.commonDir, worktreePath);
    if (record) await rm(record.adminDir, { recursive: true, force: true }).catch(() => undefined);
    await this.forget({ worktreePath });
  }

  /** The record of a copy that is to be deleted, whatever its worker did to it. */
  async recordToDelete(entry: MissionWorktreeInfo): Promise<CopyRecord | null> {
    const known = this.known.get(entry.worktreePath);
    if (known) return known.record;
    const commonDir = await this.git.commonDirOf(entry.repoRoot);
    return commonDir === null ? null : findRecord(commonDir, entry.worktreePath);
  }
}
