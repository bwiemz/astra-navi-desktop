import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MissionWorktreeManager,
  type GitExecRunner,
  type NoteStore,
  type WorktreeMergeRequest,
  type WorktreeMergeResult,
} from "../../src/core/missionWorktree.ts";
import { runGit } from "../../src/core/worktreeGit.ts";

/** A project of the owner's and a place for workers' copies of it. Real git, no sandbox. */

/** Folders to remove after a test; `makeRig` adds its own. */
export const tempDirs: string[] = [];
export const onWindows = process.platform === "win32";

/** For `afterEach`. */
export async function removeRigs(): Promise<void> {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

export function commitAll(cwd: string, message: string): string {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

export interface Rig {
  repo: string;
  copies: string;
  /** What each `manager` goes by that comes after another, as after a restart of the app. */
  notes: NoteStore & { text: string | null };
  manager(gitExec?: GitExecRunner): MissionWorktreeManager;
}

export async function makeRig(name = "repo"): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-worker-copy-"));
  tempDirs.push(root);
  const repo = join(root, name);
  const copies = join(root, "copies");
  mkdirSync(repo);
  mkdirSync(copies);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Owner");
  git(repo, "config", "user.email", "owner@local");
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, "app.txt"), "hello v1\n");
  writeFileSync(join(repo, "old.txt"), "old\n");
  writeFileSync(join(repo, ".gitignore"), "out/\n");
  commitAll(repo, "first");
  const notes: Rig["notes"] = {
    text: null,
    read: () => Promise.resolve(notes.text),
    write: (text) => {
      notes.text = text;
      return Promise.resolve();
    },
  };
  return {
    repo,
    copies,
    notes,
    manager: (gitExec) =>
      new MissionWorktreeManager({
        runtimeDir: copies,
        homeDir: root,
        notes: () => notes,
        ...(gitExec ? { gitExec } : {}),
      }),
  };
}

/** Has a copy's own `.git` file say something else. */
export function rewriteDotGit(dotGit: string, text: string): void {
  // Git hides it on Windows, where a hidden file can be replaced but not written over.
  rmSync(dotGit);
  writeFileSync(dotGit, text);
}

export interface Trap {
  /** What git runs: a command line that notes itself and passes its input on. */
  command(name: string): string;
  ran(): string[];
}

export function makeTrap(root: string): Trap {
  const log = join(root, "ran.txt").replaceAll("\\", "/");
  return {
    command: (name) => `sh -c 'echo ${name} >> "${log}"; cat' trap`,
    ran: () => (existsSync(log) ? [...new Set(readFileSync(log, "utf8").trim().split("\n"))] : []),
  };
}

/** Runs git as the manager does, calling `hook` before and after each command. */
export function hookedGit(
  hook: (stage: "before" | "after", args: readonly string[], cwd: string) => Promise<void> | void,
): GitExecRunner {
  return async (args, options) => {
    await hook("before", args, options.cwd);
    try {
      return await runGit(args, options);
    } finally {
      await hook("after", args, options.cwd);
    }
  };
}

export async function approveAndMerge(
  manager: MissionWorktreeManager,
  id: string,
  request: WorktreeMergeRequest = {},
): Promise<WorktreeMergeResult> {
  const approvalToken = await manager.issuePcOnlyMergeApproval(id, { channel: "pc_local_console" });
  return manager.mergeWorktreeIntoBase(id, {
    approvalToken,
    channel: "pc_local_console",
    ...request,
  });
}
