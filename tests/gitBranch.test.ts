import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ChildProcess from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnSpies = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
  exec: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcess>();
  const wrap = <K extends "spawn" | "execFile" | "exec">(name: K): (typeof real)[K] =>
    ((...args: unknown[]) => {
      spawnSpies[name](...args);
      return (real[name] as (...a: unknown[]) => unknown)(...args);
    }) as (typeof real)[K];
  return {
    ...real,
    spawn: wrap("spawn"),
    execFile: wrap("execFile"),
    exec: wrap("exec"),
  };
});

import { branchLabel, readGitBranch } from "../src/core/gitBranch.ts";

const SHA = "abc1234def5678abc1234def5678abc1234def56";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gitbranch-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function plainRepo(dir: string, head: string): Promise<void> {
  await mkdir(join(dir, ".git"), { recursive: true });
  await writeFile(join(dir, ".git", "HEAD"), head);
}

describe("readGitBranch", () => {
  it("reads the branch of a plain repository", async () => {
    await plainRepo(root, "ref: refs/heads/main\n");
    expect(await readGitBranch(root)).toEqual({ branch: "main" });
  });

  it("follows a linked worktree's .git file", async () => {
    const admin = join(root, "main", ".git", "worktrees", "wt");
    await mkdir(admin, { recursive: true });
    await writeFile(join(admin, "HEAD"), "ref: refs/heads/feature/x\n");
    await mkdir(join(root, "wt"), { recursive: true });
    await writeFile(join(root, "wt", ".git"), `gitdir: ${admin}\n`);
    expect(await readGitBranch(join(root, "wt"))).toEqual({ branch: "feature/x" });
  });

  it("reports a detached HEAD by short sha", async () => {
    await plainRepo(root, `${SHA}\n`);
    expect(await readGitBranch(root)).toEqual({ detached: "abc1234" });
  });

  it("walks up from a project in a subfolder", async () => {
    await plainRepo(root, "ref: refs/heads/dev\n");
    const project = join(root, "Games", "Orbit");
    await mkdir(project, { recursive: true });
    expect(await readGitBranch(project)).toEqual({ branch: "dev" });
  });

  it("returns null outside a repository", async () => {
    expect(await readGitBranch(root)).toBeNull();
  });

  it("returns null when HEAD is unreadable or unrecognised", async () => {
    await plainRepo(root, "garbage\n");
    expect(await readGitBranch(root)).toBeNull();
    await rm(join(root, ".git", "HEAD"));
    expect(await readGitBranch(root)).toBeNull();
  });

  it("never starts a process", async () => {
    await plainRepo(root, "ref: refs/heads/main\n");
    await readGitBranch(root);
    await readGitBranch(join(root, "nowhere"));
    expect(spawnSpies.spawn).not.toHaveBeenCalled();
    expect(spawnSpies.execFile).not.toHaveBeenCalled();
    expect(spawnSpies.exec).not.toHaveBeenCalled();
  });
});

describe("branchLabel", () => {
  it("names a branch, a detached head, or nothing", () => {
    expect(branchLabel({ branch: "main" })).toBe("main");
    expect(branchLabel({ detached: "abc1234" })).toBe("detached:abc1234");
    expect(branchLabel(null)).toBe("-");
  });
});
