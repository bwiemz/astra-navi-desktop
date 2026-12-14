/** The small git layer her own-code fixes use. Every call carries the safety flags and never throws on a git failure. */
import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { withGitSafetySettings } from "../../gitRepoSafety.ts";

/** Same three flags as `missionWorktree.ts`: no fsmonitor, no hooks, no external transport. */
export const CODE_FIX_GIT_FLAGS: readonly string[] = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "protocol.ext.allow=never",
];

export type GitResult = { code: number; stdout: string; stderr: string };

const DEFAULT_TIMEOUT_MS = 30_000;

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
        env: withGitSafetySettings({ ...process.env, ...opts.env }),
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

/** git's stdout; throws when git fails. */
export async function mustGit(repo: string, args: readonly string[]): Promise<string> {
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

export async function addDetachedWorktree(
  repo: string,
  dir: string,
  commit: string,
): Promise<void> {
  await mustGit(repo, ["worktree", "add", "--detach", dir, commit]);
}

/** Removes a worktree and its registration. Best effort: it never throws. */
export async function removeWorktree(repo: string, dir: string): Promise<void> {
  await runGit(["worktree", "remove", "--force", dir], { cwd: repo }).catch(() => undefined);
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  await runGit(["worktree", "prune"], { cwd: repo }).catch(() => undefined);
}
