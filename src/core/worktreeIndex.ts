import { createHash } from "node:crypto";
import { existsSync, type Stats } from "node:fs";
import { lstat, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readSmallFile } from "./gitRepoSafety.ts";
import { GIT_FILES_TIMEOUT_MS, type OwnRepository, type WorktreeGit } from "./worktreeGit.ts";
import {
  GITLINK_MODE,
  gitPath,
  onDisk,
  parseIndexEntries,
  shownPath,
  type GitPath,
  type IndexEntry,
} from "./worktreeListing.ts";
import type { StartIndex } from "./worktreeNotes.ts";

/**
 * The index that a copy's files are read into. It is a file of our own, begun as a copy of the
 * worker's or of the one the last look left, so nothing in it is to be relied on: which files it
 * tells git to pass over, and which folders it calls repositories.
 */

/** Room for some two million files. */
const MAX_INDEX_BYTES = 256 * 1024 * 1024;
const NO_OBJECT = "0".repeat(40);

/** Beside a copy's folder: the index as git wrote it, before a worker started in the copy. */
export const START_INDEX_SUFFIX = ".start";

/** A nested repository that an index holds as a commit number. */
export interface NestedRepository {
  path: GitPath;
  object: string;
  skipWorktree: boolean;
}

/** Makes `to` a copy of the index `from`, if there is one. */
export async function lendIndex(from: string, to: string): Promise<void> {
  const st = await lstat(from).catch(() => null);
  if (!st?.isFile()) return;
  await writeFile(to, await readSmallFile(from, MAX_INDEX_BYTES));
  await datedLike(st, to);
}

/**
 * Git trusts a file's size and times only when they are older than the index. One that was
 * written again must therefore not look newer than before, or a quick same-size edit is missed.
 */
async function datedLike(before: Stats, index: string): Promise<void> {
  const seconds = Math.floor(before.mtimeMs / 1000);
  await utimes(index, seconds, seconds);
}

/**
 * An index may keep most of its entries in a second file, which it names by the file's checksum
 * and git looks for in its own folder. Gives `own` the one that `indexFile`, of `gitDir`, names.
 */
export async function lendSharedIndex(
  indexFile: string,
  gitDir: string,
  own: OwnRepository,
): Promise<void> {
  const shared = (await readdir(gitDir)).filter((name) =>
    /^sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(name),
  );
  if (shared.length === 0) return;
  const index = await readSmallFile(indexFile, MAX_INDEX_BYTES);
  const checksum = (name: string): Buffer => Buffer.from(name.slice(name.indexOf(".") + 1), "hex");
  const named = shared.find((name) => index.includes(checksum(name)));
  if (named === undefined) return;
  await writeFile(join(own.dir, named), await readSmallFile(join(gitDir, named), MAX_INDEX_BYTES));
}

/**
 * Git compares a file's content, not only its size and time, when the index is no newer than the
 * file by the full second. What a filter filled in then differs from what git keeps for a look
 * that can't use that filter, although nobody changed it. So a new index is written once more,
 * as soon as the clock that files get their times from has gone on by a second.
 */
export async function letIndexAge(indexFile: string): Promise<void> {
  const second = async (): Promise<number> => Math.floor((await lstat(indexFile)).mtimeMs / 1000);
  const made = await second();
  for (let attempt = 0; attempt < 4 && (await second()) === made; attempt += 1) {
    await new Promise((done) => setTimeout(done, 1005 - (Date.now() % 1000)));
    await writeFile(indexFile, await readSmallFile(indexFile, MAX_INDEX_BYTES));
  }
}

/** Keeps the index of a new copy, beside it. */
export async function keepStartIndex(indexFile: string, copy: string): Promise<StartIndex> {
  const bytes = await readSmallFile(indexFile, MAX_INDEX_BYTES);
  const { mtimeMs } = await lstat(indexFile);
  await writeFile(`${copy}${START_INDEX_SUFFIX}`, bytes, { mode: 0o600 });
  return { sha256: sha256(bytes), seconds: Math.floor(mtimeMs / 1000) };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The entries of `git ls-files -v -s -z`, by path: the mark of each, and its mode and object. */
function entriesByPath(listed: string): Map<string, { mark: string; content: string }> {
  const entries = new Map<string, { mark: string; content: string }>();
  for (const line of listed.split("\0")) {
    const tab = line.indexOf("\t");
    // `<mark> <mode> <object> <stage>`. Of a file in conflict there are up to three.
    if (tab < 0 || entries.has(line.slice(tab + 1))) continue;
    entries.set(line.slice(tab + 1), { mark: line.slice(0, 1), content: line.slice(2, tab - 2) });
  }
  return entries;
}

/**
 * Makes `own`'s index one that has what the worker's index has, but goes by nothing that it says
 * of the files on disk. Git takes a file for unchanged, without a look at it, when its size, times
 * and place are those in the index, and all of that could have been written there for another
 * file. So for these it goes by the index from before the worker started, which nobody can have
 * changed unseen, and reads every file of which that says something else.
 */
export async function lendHonestIndex(
  git: WorktreeGit,
  own: OwnRepository,
  from: { indexFile: string; copy: string; start: StartIndex | null },
): Promise<void> {
  const index = own.env["GIT_INDEX_FILE"] ?? join(own.dir, "index");
  const list = async (): Promise<string> =>
    (await git.inOwn(own, ["ls-files", "-v", "-s", "-z"], { bytes: true })).stdout;
  await lendIndex(from.indexFile, index);
  const wanted = entriesByPath(await list());
  const atStart = from.start
    ? await readSmallFile(`${from.copy}${START_INDEX_SUFFIX}`, MAX_INDEX_BYTES).catch(() => null)
    : null;
  if (from.start && atStart && sha256(atStart) === from.start.sha256) {
    await writeFile(index, atStart);
    await utimes(index, from.start.seconds, from.start.seconds);
  } else {
    await rm(index, { force: true });
  }
  const has = entriesByPath(await list());
  const lines: string[] = [];
  const marks = { "--skip-worktree": [] as GitPath[], "--no-skip-worktree": [] as GitPath[] };
  for (const [path, { mark, content }] of wanted) {
    const old = has.get(path);
    const isSame = old?.content === content;
    if (!isSame) lines.push(`${content}\t${path}\0`);
    const isSkipped = isSame && /s/i.test(old.mark);
    if (/s/i.test(mark) !== isSkipped)
      marks[isSkipped ? "--no-skip-worktree" : "--skip-worktree"].push(path as GitPath);
  }
  for (const path of has.keys()) if (!wanted.has(path)) lines.push(`0 ${NO_OBJECT}\t${path}\0`);
  if (lines.length > 0) await update(git, own, ["-z", "--index-info"], lines.join(""));
  for (const [flag, paths] of Object.entries(marks)) {
    if (paths.length > 0)
      await update(git, own, [flag, "-z", "--stdin"], paths.map((path) => `${path}\0`).join(""));
  }
}

/**
 * Takes the marks out of an index that make git pass over changed files: "assume unchanged" and
 * "skip". A worker may have set them, and what it did there would be neither shown nor merged,
 * and gone with the copy. A sparse checkout marks files as "skip" that are not on disk on
 * purpose; those marks stay, and git itself looks past them when such a file is there after all.
 * Returns the nested repositories in the index.
 */
export async function unhideFiles(
  git: WorktreeGit,
  own: OwnRepository,
  isSparse: () => Promise<boolean>,
): Promise<NestedRepository[]> {
  const { stdout } = await git.inOwn(own, ["ls-files", "-v", "-s", "-z"], { bytes: true });
  const entries = parseIndexEntries(stdout);
  const unmark = async (flag: string, marked: readonly IndexEntry[]): Promise<void> => {
    if (marked.length > 0) await update(git, own, [flag, "-z", "--stdin"], names(marked));
  };
  await unmark(
    "--no-assume-unchanged",
    entries.filter((entry) => entry.assumeUnchanged),
  );
  const skipped = entries.filter((entry) => entry.skipWorktree);
  const keepsSkipped = skipped.length > 0 && (await isSparse());
  if (!keepsSkipped) await unmark("--no-skip-worktree", skipped);
  return entries
    .filter((entry) => entry.nested)
    .map(({ path, object, skipWorktree }) => ({
      path,
      object,
      skipWorktree: skipWorktree && keepsSkipped,
    }));
}

function names(some: readonly { path: GitPath }[]): string {
  return some.map(({ path }) => `${path}\0`).join("");
}

/** Has the index say what these files hold, in the place of whatever it had there. */
export async function addEntries(
  git: WorktreeGit,
  own: OwnRepository,
  entries: ReadonlyArray<{ path: GitPath; mode: string; object: string }>,
): Promise<void> {
  const lines = entries.map(({ path, mode, object }) => `${mode} ${object}\t${path}\0`);
  await update(git, own, ["-z", "--index-info"], lines.join(""));
}

/** What names every file for git but these. */
export function allBut(paths: Iterable<GitPath>): string[] {
  const leftOut = [...paths].map((path) => `:(top,exclude,literal)${shownPath(path)}`);
  return leftOut.length > 0 ? ["--", ":/", ...leftOut] : [];
}

/** Changes entries of the index, without a look at the files that the others stand for. */
async function update(
  git: WorktreeGit,
  own: OwnRepository,
  args: readonly string[],
  input: string,
): Promise<void> {
  const index = own.env["GIT_INDEX_FILE"] ?? join(own.dir, "index");
  const before = await lstat(index).catch(() => null);
  await git.inOwn(own, ["update-index", ...args], { input, bytes: true });
  if (before) await datedLike(before, index);
}

/**
 * Takes every file under the work tree into the index: the one place that runs `git add`. Git
 * starts itself in each nested repository that the index has, with the settings it finds there,
 * which may be a worker's. So all of them are taken out first, whoever put them in: the last
 * `git add` did as well. One that is not in the index git only takes note of. `before` may take
 * files in by itself, and names those that git is to leave alone.
 *
 * Returns the nested repositories that were in the index, and why git left files out, if it did.
 */
export async function addAll(
  git: WorktreeGit,
  own: OwnRepository,
  isSparse: () => Promise<boolean>,
  timeoutMs = GIT_FILES_TIMEOUT_MS,
  before: () => Promise<Iterable<GitPath>> = async () => [],
): Promise<{ nested: NestedRepository[]; error: unknown }> {
  const nested = await unhideFiles(git, own, isSparse);
  if (nested.length > 0) {
    const gone = nested.map(({ path }) => `0 ${NO_OBJECT}\t${path}\0`).join("");
    await update(git, own, ["-z", "--index-info"], gone);
  }
  const add = ["add", "-A", "--ignore-errors", ...allBut(await before())];
  const error = await git.inOwn(own, add, { timeoutMs }).then(
    () => null,
    (reason: unknown) => reason,
  );
  return { nested, error };
}

/** Whether a folder holds any file or link at all. */
async function holdsFiles(folder: Buffer): Promise<boolean> {
  for (const entry of await readdir(folder, { withFileTypes: true, encoding: "buffer" })) {
    if (!entry.isDirectory()) return true;
    if (await holdsFiles(Buffer.concat([folder, Buffer.from("/"), entry.name]))) return true;
  }
  return false;
}

/**
 * Puts submodules back that `git add` could not find again: those never checked out, and those
 * that git ignores. Returns the folders that hold files git would pass over without a word.
 */
export async function putBack(
  git: WorktreeGit,
  own: OwnRepository,
  worktreePath: string,
  nested: readonly NestedRepository[],
): Promise<GitPath[]> {
  if (nested.length === 0) return [];
  const asBefore: NestedRepository[] = [];
  const checkedOut: NestedRepository[] = [];
  const unclear: GitPath[] = [];
  const top = await realpath(worktreePath);
  for (const one of nested) {
    const folder = onDisk(top, one.path);
    const st = await lstat(folder).catch(() => null);
    if (st === null && one.skipWorktree) asBefore.push(one);
    if (!st?.isDirectory()) continue;
    // Where a link on the way leads, git finds nothing of the copy's.
    const place = await realpath(folder, { encoding: "latin1" });
    if (place !== resolve(gitPath(top), one.path)) continue;
    if (existsSync(onDisk(top, `${one.path}/.git` as GitPath))) {
      checkedOut.push(one);
    } else {
      asBefore.push(one);
      if (await holdsFiles(folder).catch(() => true)) unclear.push(one.path);
    }
  }
  for (const one of checkedOut) {
    // Reads which commit the submodule is on, and nothing else of it.
    await update(git, own, ["--add", "-z", "--stdin"], names([one])).catch(() => {
      asBefore.push(one);
      unclear.push(one.path);
    });
  }
  if (asBefore.length > 0) {
    const lines = asBefore.map(({ path, object }) => `${GITLINK_MODE} ${object}\t${path}\0`);
    await update(git, own, ["-z", "--index-info"], lines.join(""));
  }
  const skipped = asBefore.filter((one) => one.skipWorktree);
  if (skipped.length > 0) {
    await update(git, own, ["--skip-worktree", "-z", "--stdin"], names(skipped));
  }
  return unclear;
}
