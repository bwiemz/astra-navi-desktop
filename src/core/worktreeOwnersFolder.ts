import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { readSmallFile } from "./gitRepoSafety.ts";
import {
  GIT_FILES_TIMEOUT_MS,
  type CopyRecord,
  type OwnRepository,
  type WorktreeGit,
} from "./worktreeGit.ts";
import { lendSharedIndex } from "./worktreeIndex.ts";
import {
  onDisk,
  quotedLine,
  splitNul,
  type ChangedEntry,
  type GitPath,
} from "./worktreeListing.ts";
import { makeOwnRepository, sparseCheckoutOf } from "./worktreeOwnRepository.ts";
import {
  filtersInPlace,
  programsNotIn,
  settingsNow,
  type StartSettings,
} from "./worktreeSettings.ts";

/**
 * The owner's folder, for the calls that read or write files in it. A worker may have written in
 * its `.git/config` and beside it, so they run in a git folder of our own that has his index,
 * his commit and the settings from before the worker started.
 */

const LINK_MODE = "120000";
/** Past this an object is not read into memory here; git itself merges nothing so long by lines. */
const MAX_CHECKED_BYTES = 64 * 1024 * 1024;

export const statOf = (root: string, path: GitPath): Promise<Stats | null> =>
  lstat(onDisk(root, path)).catch(() => null);

/** The repository of a folder of his, and the settings to read and write its files by. */
export interface OwnersProject {
  record: Pick<CopyRecord, "commonDir">;
  settings: StartSettings;
}

/** Makes that git folder, in `dir`, with `head` for the commit that his folder is on. */
export async function openOwnersFolder(
  git: WorktreeGit,
  dir: string,
  repoRoot: string,
  { record, settings }: OwnersProject,
  head: string,
): Promise<OwnRepository> {
  const now = await settingsNow(git, repoRoot);
  const { stdout } = await git.inProject(repoRoot, [
    "rev-parse",
    "--git-path",
    "index",
    "--git-path",
    "info/sparse-checkout",
  ]);
  const [index = "", patterns = ""] = stdout.split(/\r?\n/).map((path) => resolve(repoRoot, path));
  // Which files he has here, and which of the others git is to say nothing of, is his to change
  // at any time. Nothing is started from these.
  const exclude = await readSmallFile(join(record.commonDir, "info", "exclude")).catch(() => "");
  const excludes = now.filter(({ key }) => key === "core.excludesfile");
  const own = await makeOwnRepository(dir, {
    objects: join(record.commonDir, "objects"),
    head,
    settings: {
      ...settings,
      config: [
        ...filtersInPlace(settings.config, programsNotIn(now, settings)).filter(
          ({ key }) => key !== "core.excludesfile",
        ),
        ...excludes,
      ],
      exclude: exclude.toString("utf8"),
    },
    workTree: repoRoot,
    index,
    sparse: await sparseCheckoutOf(now, patterns),
    inWorkTree: true,
    shallowAs: record.commonDir,
  });
  await lendSharedIndex(index, dirname(index), own);
  return own;
}

/** The files in his folder that differ from its commit. */
export async function changesIn(git: WorktreeGit, own: OwnRepository): Promise<GitPath[]> {
  const { stdout } = await git.inOwn(
    own,
    ["status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--ignore-submodules=dirty"],
    { timeoutMs: GIT_FILES_TIMEOUT_MS, bytes: true },
  );
  // Each is `XY <path>`.
  return splitNul(stdout).map((line) => line.slice(3) as GitPath);
}

/**
 * Those of the files in his folder that hold something else than the merge puts there. What a
 * filter or a change of line ends made of one on its way there is the same when it turns back
 * into what git keeps. One that is missing is left out.
 */
export async function filesWithOtherContent(
  git: WorktreeGit,
  own: OwnRepository,
  repoRoot: string,
  changes: readonly ChangedEntry[],
): Promise<GitPath[]> {
  const other: GitPath[] = [];
  let files: ChangedEntry[] = [];
  for (const change of changes) {
    const { path, status, newMode, newObject } = change;
    const st = status === "D" ? null : await statOf(repoRoot, path);
    if (st?.isSymbolicLink()) {
      const target = await readlink(onDisk(repoRoot, path), { encoding: "buffer" });
      if (newMode !== LINK_MODE || objectName(target) !== newObject) other.push(path);
    } else if (st?.isFile()) {
      files.push(change);
    }
  }
  for (const as of ["--no-filters", "--filters"]) {
    if (files.length === 0) break;
    const { stdout } = await git.inOwn(
      own,
      ["hash-object", ...(as === "--no-filters" ? [as] : []), "--stdin-paths"],
      {
        input: files.map(({ path }) => quotedLine(path)).join(""),
        bytes: true,
        timeoutMs: GIT_FILES_TIMEOUT_MS,
      },
    );
    const names = stdout.trim().split(/\r?\n/);
    files = files.filter(({ newObject }, i) => names[i] !== newObject);
  }
  return [...other, ...files.map(({ path }) => path)];
}

/**
 * The changes with the number of what git really has under `newObject`, which is what it wrote.
 * That is another one only where somebody put a file in the place of an object.
 */
export async function withWhatGitHas(
  git: WorktreeGit,
  own: OwnRepository,
  changes: readonly ChangedEntry[],
): Promise<ChangedEntry[]> {
  const found: ChangedEntry[] = [];
  for (const change of changes) {
    const { stdout } = await git.inOwn(own, ["cat-file", "blob", change.newObject], {
      bytes: true,
      timeoutMs: GIT_FILES_TIMEOUT_MS,
    });
    found.push({ ...change, newObject: objectName(Buffer.from(stdout, "latin1")) });
  }
  return found;
}

/** The number git gives a file's content. */
function objectName(content: Buffer): string {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/**
 * Whether each object is what its number says. Git doesn't check that when it reads one, and who
 * may write in the repository may have put another file in the place of one.
 */
export async function areHonest(
  git: WorktreeGit,
  own: OwnRepository,
  objects: readonly string[],
): Promise<boolean> {
  const ask = (how: string, names: readonly string[]): Promise<string> =>
    git
      .inOwn(own, ["cat-file", how], {
        input: names.map((name) => `${name}\n`).join(""),
        bytes: true,
        timeoutMs: GIT_FILES_TIMEOUT_MS,
      })
      .then(({ stdout }) => stdout);
  // Each is `<object> <type> <size>`.
  const sizes = (await ask("--batch-check", objects)).split("\n").map((line) => line.split(" "));
  const blobs = sizes.filter(
    ([, type, size]) => type === "blob" && Number(size) <= MAX_CHECKED_BYTES,
  );
  while (blobs.length > 0) {
    const some: string[] = [];
    for (let total = 0; blobs.length > 0;) {
      const [name = "", , size] = blobs[0] ?? [];
      total += Number(size);
      if (some.length > 0 && total > MAX_CHECKED_BYTES) break;
      some.push(name);
      blobs.shift();
    }
    const printed = await ask("--batch", some);
    let at = 0;
    for (const name of some) {
      const start = printed.indexOf("\n", at) + 1;
      const size = Number(printed.slice(at, start).trim().split(" ")[2]);
      const content = Buffer.from(printed.slice(start, start + size), "latin1");
      if (content.length !== size || objectName(content) !== name) return false;
      at = start + size + 1;
    }
  }
  return true;
}
