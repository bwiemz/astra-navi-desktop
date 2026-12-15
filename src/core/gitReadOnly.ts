/**
 * Read-only git questions: where a repo is, what its head is, where a fixed string sits, and when
 * some lines last changed. Args arrays only, never a shell; every helper answers null, false or
 * empty when git fails (outside a repo, timeout, no match) and never throws. Nothing is logged.
 */
import { defaultReadOnlyGitExec } from "./directHands.ts";

export type GitExec = (
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
) => Promise<{ stdout: string; stderr: string }>;

const DEFAULT_MAX_HITS = 20;
const ZERO_SHA = /^0+$/;

function exitCodeOf(error: unknown): number | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : null;
}

export async function gitRepoRoot(
  dir: string,
  exec: GitExec = defaultReadOnlyGitExec,
): Promise<string | null> {
  try {
    const { stdout } = await exec(["--no-optional-locks", "rev-parse", "--show-toplevel"], dir);
    const root = stdout.trim();
    return root.length > 0 ? root : null;
  } catch {
    return null;
  }
}

/** The short sha of HEAD, or null (not a repo, or no commit yet). */
export async function gitHead(
  repo: string,
  exec: GitExec = defaultReadOnlyGitExec,
): Promise<string | null> {
  try {
    const { stdout } = await exec(["--no-optional-locks", "rev-parse", "--short", "HEAD"], repo);
    const sha = stdout.trim();
    return sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Where a fixed string (not a pattern) occurs; file paths are relative to the repo root. An empty
 * answer means the mark cannot be anchored here: no match, too many hits for git's output limit,
 * a multi-line needle, or git failing. It never throws.
 */
export async function gitGrepFixed(
  repo: string,
  needle: string,
  opts: { rev?: "HEAD"; maxHits?: number } = {},
  exec: GitExec = defaultReadOnlyGitExec,
): Promise<{ file: string; line: number }[]> {
  const maxHits = opts.maxHits ?? DEFAULT_MAX_HITS;
  // git splits a newline inside -e into several OR-ed patterns, which would give wrong hits.
  if (needle.length === 0 || maxHits <= 0 || /[\r\n]/.test(needle)) return [];
  const args = ["--no-optional-locks", "grep", "-F", "-n", "-I", "-z", "--no-color", "-e", needle];
  if (opts.rev === "HEAD") args.push("HEAD");
  args.push("--");
  let stdout: string;
  try {
    ({ stdout } = await exec(args, repo));
  } catch {
    return []; // exit 1 is "no match"; anything else is not worth a guess
  }
  const hits: { file: string; line: number }[] = [];
  for (const row of stdout.split("\n")) {
    // With -z the file name ends at a NUL, so a ':' in the name cannot confuse the split.
    const nul = row.indexOf("\0");
    if (nul <= 0) continue;
    let file = row.slice(0, nul);
    if (opts.rev === "HEAD" && file.startsWith("HEAD:")) file = file.slice("HEAD:".length);
    const line = Number.parseInt(row.slice(nul + 1), 10);
    if (!Number.isInteger(line) || line < 1) continue;
    hits.push({ file, line });
    if (hits.length >= maxHits) break;
  }
  return hits;
}

/**
 * A file's text as HEAD has it (path relative to the repo root), or null: no such file, not a file
 * (a folder or a submodule), too large, or git failing. `cat-file` reads one object name and takes
 * no paths, so a working-tree file named like `HEAD:x` cannot be mistaken for it, and a folder is
 * refused instead of listed.
 */
export async function gitShowHead(
  repo: string,
  file: string,
  exec: GitExec = defaultReadOnlyGitExec,
): Promise<string | null> {
  try {
    const { stdout } = await exec(
      ["--no-optional-locks", "cat-file", "blob", `HEAD:${file}`],
      repo,
    );
    return stdout;
  } catch {
    return null;
  }
}

/** A file git does not track counts as uncommitted. False outside a repo or on any failure. */
async function isUntracked(repo: string, file: string, exec: GitExec): Promise<boolean> {
  try {
    await exec(["--no-optional-locks", "ls-files", "--error-unmatch", "--", file], repo);
    return false;
  } catch (error) {
    return exitCodeOf(error) === 1;
  }
}

/** True when the file differs from HEAD (staged or not). False outside a repo. */
export async function gitFileUncommitted(
  repo: string,
  file: string,
  exec: GitExec = defaultReadOnlyGitExec,
): Promise<boolean> {
  // Outside a repo `git diff` falls back to a no-index compare and exits 1, so ask first.
  if ((await gitRepoRoot(repo, exec)) === null) return false;
  try {
    await exec(["--no-optional-locks", "diff", "--quiet", "HEAD", "--", file], repo);
  } catch (error) {
    return exitCodeOf(error) === 1;
  }
  return isUntracked(repo, file, exec);
}

/**
 * When the lines start..end (1-based, inclusive) were last committed, in milliseconds since the
 * epoch, and whether any of them is not committed yet. Uncommitted lines never count toward the time.
 */
export async function gitLinesChanged(
  repo: string,
  file: string,
  start: number,
  end: number,
  exec: GitExec = defaultReadOnlyGitExec,
): Promise<{ newestCommitAt: number | null; uncommitted: boolean }> {
  const none = { newestCommitAt: null, uncommitted: false };
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return none;
  let stdout: string;
  try {
    ({ stdout } = await exec(
      ["--no-optional-locks", "blame", "--porcelain", "-L", `${start},${end}`, "--", file],
      repo,
    ));
  } catch {
    if (await isUntracked(repo, file, exec)) return { newestCommitAt: null, uncommitted: true };
    return none;
  }
  let uncommitted = false;
  let newest: number | null = null;
  let current: string | null = null;
  for (const row of stdout.split("\n")) {
    const header = /^([0-9a-f]{40,64}) \d+ \d+/.exec(row);
    if (header) {
      current = header[1] ?? null;
      if (current !== null && ZERO_SHA.test(current)) uncommitted = true;
      continue;
    }
    const time = /^committer-time (\d+)$/.exec(row);
    if (time && current !== null && !ZERO_SHA.test(current)) {
      const ms = Number(time[1]) * 1000;
      if (newest === null || ms > newest) newest = ms;
    }
  }
  return { newestCommitAt: newest, uncommitted };
}
