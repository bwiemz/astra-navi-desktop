import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type GitExec,
  gitFileUncommitted,
  gitGrepFixed,
  gitHead,
  gitLinesChanged,
  gitRepoRoot,
  gitShowHead,
} from "../src/core/gitReadOnly";

let root = "";
let repo = "";
let plain = "";

let dates: Record<string, string> = {};
const FIRST = "2020-01-01T00:00:00Z";
const SECOND = "2020-01-02T00:00:00Z";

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
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        ...dates,
      },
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
  const lines = ["one", "two", "three", "four", "five", "six", "-x", "a.*b", "axxb"];
  writeFileSync(join(repo, "a.txt"), `${lines.join("\n")}\n`);
  writeFileSync(join(repo, "clean.txt"), "clean\n");
  writeFileSync(join(repo, "x.txt"), "in x\n");
  mkdirSync(join(repo, "sub"));
  writeFileSync(join(repo, "sub", "in.txt"), "in sub\n");
  git(repo, "add", ".");
  dates = { GIT_AUTHOR_DATE: FIRST, GIT_COMMITTER_DATE: FIRST };
  git(repo, "commit", "-q", "-m", "first");
  dates = { GIT_AUTHOR_DATE: SECOND, GIT_COMMITTER_DATE: SECOND };
  writeFileSync(join(repo, "a.txt"), `${["ONE", ...lines.slice(1)].join("\n")}\nonly-last\n`);
  git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-am", "second");
  dates = {};
  writeFileSync(join(repo, "untracked.txt"), "new\n");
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
    expect(await gitGrepFixed(repo, "a.*b")).toEqual([{ file: "a.txt", line: 8 }]); // not 9: "axxb" only matches as a regex
    expect(await gitGrepFixed(repo, "a.*b", { maxHits: 0 })).toEqual([]);
    expect(await gitGrepFixed(repo, "ONE\ntwo")).toEqual([]);
    expect(await gitGrepFixed(repo, "ONE\rtwo")).toEqual([]);
  });

  it("grep in HEAD finds a line only the last commit has", async () => {
    expect(await gitGrepFixed(repo, "only-last", { rev: "HEAD" })).toEqual([
      { file: "a.txt", line: 10 },
    ]);
    expect(await gitGrepFixed(repo, "THREE", { rev: "HEAD" })).toEqual([]);
    expect(await gitGrepFixed(repo, "THREE")).toEqual([{ file: "a.txt", line: 3 }]);
  });

  it("show head gives a file as HEAD has it, or null", async () => {
    expect(await gitShowHead(repo, "clean.txt")).toBe("clean\n");
    expect(await gitShowHead(repo, "untracked.txt")).toBeNull();
    expect(await gitShowHead(plain, "a.txt")).toBeNull();
    // a folder is not a file: refused, not listed
    expect(await gitShowHead(repo, "sub")).toBeNull();
    expect(await gitShowHead(repo, "sub/in.txt")).toBe("in sub\n");
  });

  it.skipIf(process.platform === "win32")(
    "show head is not confused by a working-tree file named like HEAD:x.txt",
    async () => {
      const decoy = join(repo, "HEAD:x.txt");
      writeFileSync(decoy, "decoy\n");
      try {
        expect(await gitShowHead(repo, "x.txt")).toBe("in x\n");
      } finally {
        rmSync(decoy);
      }
    },
  );

  it("a file with an edit is uncommitted; a clean one is not", async () => {
    expect(await gitFileUncommitted(repo, "a.txt")).toBe(true);
    expect(await gitFileUncommitted(repo, "clean.txt")).toBe(false);
  });

  it("lines changed gives the newest commit time of those lines only, not the file's", async () => {
    const first = Date.parse(FIRST);
    const second = Date.parse(SECOND);
    const changed = await gitLinesChanged(repo, "a.txt", 1, 1);
    const older = await gitLinesChanged(repo, "a.txt", 5, 6);
    expect(changed).toEqual({ newestCommitAt: second, uncommitted: false });
    expect(older).toEqual({ newestCommitAt: first, uncommitted: false });
    expect(older.newestCommitAt).toBeLessThan(second);
  });

  it("an untracked file counts as uncommitted", async () => {
    expect(await gitFileUncommitted(repo, "untracked.txt")).toBe(true);
    expect(await gitLinesChanged(repo, "untracked.txt", 1, 1)).toEqual({
      newestCommitAt: null,
      uncommitted: true,
    });
  });

  it("every git call starts with --no-optional-locks", async () => {
    const seen: (readonly string[])[] = [];
    const fail = (code: number): Promise<never> =>
      Promise.reject(Object.assign(new Error("x"), { code }));
    const spy: GitExec = (args) => {
      seen.push(args);
      const sub = args[1];
      if (sub === "rev-parse") return Promise.resolve({ stdout: "/r\n", stderr: "" });
      if (sub === "diff") return Promise.resolve({ stdout: "", stderr: "" }); // clean, so ls-files is reached
      if (sub === "ls-files") return fail(1);
      return fail(128); // grep, blame
    };
    await gitRepoRoot(repo, spy);
    await gitHead(repo, spy);
    await gitGrepFixed(repo, "x", {}, spy);
    await gitFileUncommitted(repo, "a.txt", spy);
    await gitLinesChanged(repo, "a.txt", 1, 2, spy);
    await gitShowHead(repo, "a.txt", spy);
    const subs = new Set(seen.map((args) => args[1]));
    for (const want of ["rev-parse", "grep", "diff", "ls-files", "blame", "cat-file"]) {
      expect(subs.has(want)).toBe(true);
    }
    expect(seen.length).toBeGreaterThanOrEqual(8);
    for (const args of seen) expect(args[0]).toBe("--no-optional-locks");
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
    expect(await gitFileUncommitted(plain, "a.txt")).toBe(false);
    expect(await gitLinesChanged(plain, "a.txt", 1, 2)).toEqual({
      newestCommitAt: null,
      uncommitted: false,
    });
  });
});

function failing(): Promise<{ stdout: string; stderr: string }> {
  return Promise.reject(new Error("fatal: not a git repository"));
}
