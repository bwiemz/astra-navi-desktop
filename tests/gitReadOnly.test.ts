import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  gitFileUncommitted,
  gitGrepFixed,
  gitHead,
  gitLinesChanged,
  gitRepoRoot,
} from "../src/core/gitReadOnly";

let root = "";
let repo = "";
let plain = "";

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    "git",
    [
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      ...args,
    ],
    {
      cwd,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      stdio: "ignore",
    },
  );
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "gitro-"));
  repo = join(root, "repo");
  plain = join(root, "plain");
  execFileSync("mkdir", [repo, plain]);
  git(repo, "init", "-q");
  const lines = ["one", "two", "three", "four", "five", "six", "-x", "a.*b"];
  writeFileSync(join(repo, "a.txt"), `${lines.join("\n")}\n`);
  writeFileSync(join(repo, "clean.txt"), "clean\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "first");
  writeFileSync(join(repo, "a.txt"), `${["ONE", ...lines.slice(1)].join("\n")}\nonly-last\n`);
  git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-am", "second");
  // an uncommitted edit on line 3
  writeFileSync(
    join(repo, "a.txt"),
    `${["ONE", "two", "THREE", ...lines.slice(3)].join("\n")}\nonly-last\n`,
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("gitReadOnly", () => {
  it("finds the repo root and a short head", async () => {
    expect(await gitRepoRoot(repo)).toMatch(/repo$/);
    expect(await gitHead(repo)).toMatch(/^[0-9a-f]{4,}$/);
  });

  it("grep finds a fixed string, even one starting with a dash or holding regex characters", async () => {
    expect(await gitGrepFixed(repo, "-x")).toEqual([{ file: "a.txt", line: 7 }]);
    expect(await gitGrepFixed(repo, "a.*b")).toEqual([{ file: "a.txt", line: 8 }]);
    expect(await gitGrepFixed(repo, "a.*b", { maxHits: 0 })).toEqual([]);
  });

  it("grep in HEAD finds a line only the last commit has", async () => {
    expect(await gitGrepFixed(repo, "only-last", { rev: "HEAD" })).toEqual([
      { file: "a.txt", line: 9 },
    ]);
    expect(await gitGrepFixed(repo, "THREE", { rev: "HEAD" })).toEqual([]);
    expect(await gitGrepFixed(repo, "THREE")).toEqual([{ file: "a.txt", line: 3 }]);
  });

  it("a file with an edit is uncommitted; a clean one is not", async () => {
    expect(await gitFileUncommitted(repo, "a.txt")).toBe(true);
    expect(await gitFileUncommitted(repo, "clean.txt")).toBe(false);
  });

  it("lines changed gives the newest commit time of those lines only, not the file's", async () => {
    const whole = await gitLinesChanged(repo, "a.txt", 1, 1);
    const later = await gitLinesChanged(repo, "a.txt", 5, 6);
    expect(whole.uncommitted).toBe(false);
    expect(later.uncommitted).toBe(false);
    expect(whole.newestCommitAt).toBeGreaterThan(1_000_000_000_000);
    expect(later.newestCommitAt).toBeLessThanOrEqual(whole.newestCommitAt as number);
  });

  it("uncommitted lines are reported as uncommitted and do not count as a commit time", async () => {
    const r = await gitLinesChanged(repo, "a.txt", 3, 3);
    expect(r.uncommitted).toBe(true);
    expect(r.newestCommitAt).toBeNull();
    const mixed = await gitLinesChanged(repo, "a.txt", 2, 3);
    expect(mixed.uncommitted).toBe(true);
    expect(mixed.newestCommitAt).not.toBeNull();
  });

  it("outside a repository every helper answers null, false or empty, never throws", async () => {
    expect(await gitRepoRoot(plain, failing)).toBeNull();
    expect(await gitHead(plain, failing)).toBeNull();
    expect(await gitGrepFixed(plain, "x", {}, failing)).toEqual([]);
    expect(await gitFileUncommitted(plain, "a.txt", failing)).toBe(false);
    expect(await gitLinesChanged(plain, "a.txt", 1, 2, failing)).toEqual({
      newestCommitAt: null,
      uncommitted: false,
    });
    expect(await gitGrepFixed(plain, "x")).toEqual([]);
  });
});

function failing(): Promise<{ stdout: string; stderr: string }> {
  return Promise.reject(new Error("fatal: not a git repository"));
}
