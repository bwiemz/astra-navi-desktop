/** The small git layer her own-code fixes use. Every call carries the safety flags and never throws on a git failure. */
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { withGitSafetySettings } from "../../gitRepoSafety.ts";
import { noHooksFolder } from "../../worktreeGit.ts";

/** Same three flags as `missionWorktree.ts`: no fsmonitor, no hooks, no external transport. */
export const CODE_FIX_GIT_FLAGS: readonly string[] = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  `core.hooksPath=${noHooksFolder(process.platform, process.execPath)}`,
  "-c",
  "protocol.ext.allow=never",
];

export type GitResult = { code: number; stdout: string; stderr: string };

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Inherited variables that would point git at another repository, index or object store than the
 * folder it is run in (R32). A caller's own `env` may still set them (Task 6's `gitIn` does).
 */
const INHERITED_LOCATION_VARS: ReadonlySet<string> = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
  "GIT_NAMESPACE",
  // A linked worktree's shared repository, and settings given through the environment, which
  // outrank the repository's own config (T10-233).
  "GIT_COMMON_DIR",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
]);

/** The numbered settings `GIT_CONFIG_COUNT` counts; dropped with it (T10-233). */
const INHERITED_CONFIG_ENTRY = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/;

function inheritedLocationVar(key: string): boolean {
  return INHERITED_LOCATION_VARS.has(key) || INHERITED_CONFIG_ENTRY.test(key);
}

/** A full commit id: 40 hex (SHA-1) or 64 (SHA-256), lowercase. */
export const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export function isCommitId(text: string): boolean {
  return COMMIT_ID.test(text);
}

/** The process env without the location variables, git's optional locks off, then the caller's. */
function gitEnv(own: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !inheritedLocationVar(key)),
  );
  // A status or diff in his checkout never rewrites his index.
  env["GIT_OPTIONAL_LOCKS"] = "0";
  return withGitSafetySettings({ ...env, ...own });
}

export function runGit(
  args: readonly string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number },
): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      [...CODE_FIX_GIT_FLAGS, ...args],
      {
        cwd: opts.cwd,
        env: gitEnv(opts.env),
        timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const code = typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr: stderr === "" ? error.message : stderr });
      },
    );
    // git may exit without reading stdin (EPIPE); that must not surface as an uncaught error.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(opts.input ?? "");
  });
}

export const SELF_REPAIR_IDENTITY = {
  name: "Astra Navi (self-repair)",
  email: "self-repair@astra-navi.invalid",
} as const;

/** Author and committer for her commits. Pair it with `-c user.name=… -c user.email=… -c commit.gpgsign=false`. */
export function identityEnv(): NodeJS.ProcessEnv {
  return {
    GIT_AUTHOR_NAME: SELF_REPAIR_IDENTITY.name,
    GIT_AUTHOR_EMAIL: SELF_REPAIR_IDENTITY.email,
    GIT_COMMITTER_NAME: SELF_REPAIR_IDENTITY.name,
    GIT_COMMITTER_EMAIL: SELF_REPAIR_IDENTITY.email,
  };
}

async function mustGit(repo: string, args: readonly string[]): Promise<string> {
  const r = await runGit(args, { cwd: repo });
  if (r.code !== 0) throw new Error(`git ${args[0] ?? ""} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

export async function headCommit(repo: string): Promise<string> {
  const out = (await mustGit(repo, ["rev-parse", "--verify", "HEAD"])).trim();
  if (!/^[0-9a-f]{40}$/.test(out)) throw new Error(`git rev-parse gave no commit: ${out}`);
  return out;
}

/** The branch HEAD is on, or null when detached. */
export async function headBranch(repo: string): Promise<string | null> {
  const r = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: repo });
  if (r.code !== 0) return null;
  const name = r.stdout.trim();
  return name === "" ? null : name;
}

/**
 * Repo-relative paths of changed tracked files (a rename gives the old and the new path). With
 * `paths`, it looks only at those paths and counts untracked files there too.
 */
export async function dirtyTracked(repo: string, paths?: readonly string[]): Promise<string[]> {
  const args =
    paths === undefined
      ? ["status", "--porcelain=v1", "-z", "--untracked-files=no"]
      : ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...paths];
  const out = await mustGit(repo, args);
  const fields = out.split("\0");
  const result: string[] = [];
  for (let i = 0; i < fields.length; i += 1) {
    const entry = fields[i] ?? "";
    if (entry.length < 4) continue;
    result.push(entry.slice(3));
    // A rename or copy is followed by its source path as its own field.
    if (entry[0] === "R" || entry[0] === "C" || entry[1] === "R" || entry[1] === "C") {
      i += 1;
      const from = fields[i];
      if (from !== undefined && from !== "") result.push(from);
    }
  }
  return result;
}

/**
 * A branch name git accepts as one (`git check-ref-format --branch`) and gives back unchanged, so
 * `@{-1}` and the like, which it expands, are refused.
 */
export async function isBranchName(repo: string, name: string): Promise<boolean> {
  if (name === "" || name.startsWith("-")) return false;
  const r = await runGit(["check-ref-format", "--branch", name], { cwd: repo });
  return r.code === 0 && r.stdout.trim() === name;
}

/** `commit` must be a full commit id and `dir` an absolute path. */
export async function addDetachedWorktree(
  repo: string,
  dir: string,
  commit: string,
): Promise<void> {
  if (!isCommitId(commit)) throw new Error(`not a commit id: ${JSON.stringify(commit)}`);
  if (!isAbsolute(dir)) throw new Error(`the worktree folder must be absolute: ${dir}`);
  await mustGit(repo, ["worktree", "add", "--detach", "--", dir, commit]);
}

/** Whether `removeWorktree` may delete `dir`: absolute, not a root, and not `repo` or above it. */
export function isRemovableDir(repo: string, dir: string): boolean {
  if (dir === "" || !isAbsolute(dir)) return false;
  const target = resolve(dir);
  if (target === parse(target).root) return false;
  const own = resolve(repo);
  return own !== target && !own.startsWith(`${target}${sep}`);
}

/**
 * Removes a worktree and its registration, and nothing else: never a `git worktree prune`, which
 * would also drop his own entries whose folders are missing (T10-235). Best effort: it never throws.
 */
export async function removeWorktree(repo: string, dir: string): Promise<void> {
  if (!isRemovableDir(repo, dir)) return;
  const first = await runGit(["worktree", "remove", "--force", "--", dir], { cwd: repo }).catch(
    () => null,
  );
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  // With its folder gone, git drops a registration it would not remove before.
  if (first?.code !== 0) {
    await runGit(["worktree", "remove", "--force", "--", dir], { cwd: repo }).catch(
      () => undefined,
    );
  }
}

/**
 * Removes every registered worktree of `repo` under the folder `under` (her own scratch folder),
 * and no other (T10-235). Best effort: it never throws.
 */
export async function removeWorktreesUnder(repo: string, under: string): Promise<void> {
  const listed = await runGit(["worktree", "list", "--porcelain", "-z"], { cwd: repo }).catch(
    () => null,
  );
  if (listed?.code !== 0) return;
  // Git may list a folder by its real path, so both spellings of hers count.
  const roots = new Set([resolve(under)]);
  try {
    roots.add(join(realpathSync(dirname(resolve(under))), basename(under)));
  } catch {
    // Her scratch folder is gone too; its plain spelling is all there is.
  }
  for (const field of listed.stdout.split("\0")) {
    if (!field.startsWith("worktree ")) continue;
    const dir = field.slice("worktree ".length);
    if ([...roots].some((root) => dir.startsWith(`${root}${sep}`))) {
      await removeWorktree(repo, dir);
    }
  }
}
