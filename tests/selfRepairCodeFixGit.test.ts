import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addDetachedWorktree,
  CODE_FIX_GIT_FLAGS,
  dirtyTracked,
  headBranch,
  headCommit,
  identityEnv,
  removeWorktree,
  runGit,
  SELF_REPAIR_IDENTITY,
} from "../src/core/selfRepair/codeFix/git.ts";
import {
  checkEligibility,
  ciNodeMajor,
  REFUSE_BWRAP,
  REFUSE_DIRTY,
  REFUSE_NO_GIT,
  REFUSE_NO_NODE,
  REFUSE_NODE_MAJOR,
  REFUSE_NOT_LINUX,
  REFUSE_NO_TYPESCRIPT,
  REFUSE_PACKAGED,
} from "../src/core/selfRepair/codeFix/eligibility.ts";

const TEST_ID = [
  "-c",
  "commit.gpgsign=false",
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@example.invalid",
];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...TEST_ID, ...args], { cwd, encoding: "utf8" });
}

let dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "codefix-git-"));
  dirs.push(d);
  return d;
}
function makeRepo(): string {
  const repo = tmp();
  git(repo, "init", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-m", "init");
  return repo;
}
function fakeNode(version: string): string {
  const bin = tmp();
  const file = join(bin, "node");
  writeFileSync(file, `#!/bin/sh\necho ${version}\n`);
  chmodSync(file, 0o755);
  return bin;
}

beforeEach(() => {
  dirs = [];
});
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("codeFix git layer", () => {
  it("exports the three safety flags", () => {
    expect(CODE_FIX_GIT_FLAGS).toHaveLength(6);
  });

  it("headBranch is null on a detached HEAD and the name on a branch", async () => {
    const repo = makeRepo();
    expect(await headBranch(repo)).toBe("main");
    const commit = await headCommit(repo);
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    git(repo, "checkout", "--detach");
    expect(await headBranch(repo)).toBeNull();
  });

  it("dirtyTracked ignores untracked files unless a path is named", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "new.txt"), "x\n");
    expect(await dirtyTracked(repo)).toEqual([]);
    expect((await dirtyTracked(repo, ["new.txt"])).join("\n")).toContain("new.txt");
    writeFileSync(join(repo, "a.txt"), "two\n");
    expect((await dirtyTracked(repo)).join("\n")).toContain("a.txt");
  });

  it("addDetachedWorktree creates no branch", async () => {
    const repo = makeRepo();
    const before = git(repo, "branch", "--list");
    const dir = join(tmp(), "wt");
    await addDetachedWorktree(repo, dir, await headCommit(repo));
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("one\n");
    expect(git(repo, "branch", "--list")).toBe(before);
    expect(await headBranch(dir)).toBeNull();
  });

  it("removeWorktree leaves no registration behind", async () => {
    const repo = makeRepo();
    const dir = join(tmp(), "wt");
    await addDetachedWorktree(repo, dir, await headCommit(repo));
    await removeWorktree(repo, dir);
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(dir);
    await expect(removeWorktree(repo, dir)).resolves.toBeUndefined();
  });

  it("identityEnv and the commit flags never use the repo's own user", async () => {
    const repo = makeRepo();
    git(repo, "config", "user.name", "Someone Else");
    git(repo, "config", "user.email", "else@example.invalid");
    writeFileSync(join(repo, "a.txt"), "three\n");
    const r = await runGit(
      [
        "-c",
        `user.name=${SELF_REPAIR_IDENTITY.name}`,
        "-c",
        `user.email=${SELF_REPAIR_IDENTITY.email}`,
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-am",
        "fix",
      ],
      { cwd: repo, env: identityEnv() },
    );
    expect(r.code).toBe(0);
    const out = git(repo, "log", "-1", "--format=%an%n%ae%n%cn%n%ce").trim().split("\n");
    expect(out).toEqual([
      SELF_REPAIR_IDENTITY.name,
      SELF_REPAIR_IDENTITY.email,
      SELF_REPAIR_IDENTITY.name,
      SELF_REPAIR_IDENTITY.email,
    ]);
  });

  it("dirtyTracked gives plain paths: modified, renamed (both), with a space, untracked at a named path", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "sp ace.txt"), "s\n");
    git(repo, "add", "sp ace.txt");
    git(repo, "commit", "-m", "space");
    writeFileSync(join(repo, "a.txt"), "changed\n");
    writeFileSync(join(repo, "sp ace.txt"), "changed\n");
    expect((await dirtyTracked(repo)).sort()).toEqual(["a.txt", "sp ace.txt"]);
    git(repo, "checkout", "a.txt", "sp ace.txt");
    git(repo, "mv", "a.txt", "b b.txt");
    expect((await dirtyTracked(repo)).sort()).toEqual(["a.txt", "b b.txt"]);
    git(repo, "reset", "-q", "--hard");
    writeFileSync(join(repo, "tests new.txt"), "x\n");
    expect(await dirtyTracked(repo, ["tests new.txt"])).toEqual(["tests new.txt"]);
  });

  it("runGit passes input to stdin and survives git exiting without reading it", async () => {
    const repo = makeRepo();
    const hashed = await runGit(["hash-object", "--stdin"], { cwd: repo, input: "hello\n" });
    expect(hashed.code).toBe(0);
    expect(hashed.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
    const big = "x".repeat(5_000_000);
    const r = await runGit(["rev-parse", "--git-dir"], { cwd: repo, input: big });
    expect(r.code).toBe(0);
    const noInput = await runGit(["hash-object", "--stdin"], { cwd: repo });
    expect(noInput.code).toBe(0);
  });

  it("runGit does not throw on a non-zero exit", async () => {
    const repo = makeRepo();
    const r = await runGit(["rev-parse", "nope-not-a-ref"], { cwd: repo });
    expect(r.code).not.toBe(0);
  });
});

describe("codeFix eligibility", () => {
  it("ciNodeMajor reads 24 from the repo's ci.yml", () => {
    const yml = readFileSync(join(__dirname, "..", ".github", "workflows", "ci.yml"), "utf8");
    expect(ciNodeMajor(yml)).toBe(24);
  });

  it("ciNodeMajor returns null when versions disagree or none exist", () => {
    expect(ciNodeMajor('node-version: "24"\nnode-version: 22\n')).toBeNull();
    expect(ciNodeMajor("name: x\n")).toBeNull();
    expect(ciNodeMajor("node-version: 24.1.0\nnode-version: '24'\n")).toBe(24);
  });

  /** A checkout whose parent of `src` is the repo, with ci.yml and a typescript package. */
  function makeCheckout(): { root: string; own: string } {
    const root = makeRepo();
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), 'node-version: "24"\n');
    mkdirSync(join(root, "node_modules", "typescript"), { recursive: true });
    writeFileSync(
      join(root, "node_modules", "typescript", "package.json"),
      '{"name":"typescript","version":"1.0.0","main":"index.js"}',
    );
    writeFileSync(join(root, "node_modules", "typescript", "index.js"), "");
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, ".gitignore"), "node_modules\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "setup");
    const own = join(root, "src");
    mkdirSync(own, { recursive: true });
    return { root, own };
  }
  const yes = () => Promise.resolve(true);

  it("accepts a clean checkout on the CI node major", async () => {
    const { root, own } = makeCheckout();
    const r = await checkEligibility({
      ownCodeRoot: own,
      platform: "linux",
      pathEnv: fakeNode("v24.19.0"),
      probeBwrap: yes,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.env.checkoutRoot).toBe(root);
      expect(r.env.base.branch).toBe("main");
      expect(r.env.base.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(r.env.nodeBinary).toContain("node");
    }
  });

  it("refuses dirty tracked files, a non-linux platform, a packaged root and a mismatched node major", async () => {
    const { root, own } = makeCheckout();
    const base = { ownCodeRoot: own, platform: "linux" as const, probeBwrap: yes };
    const pathEnv = fakeNode("v24.19.0");

    const wrongNode = await checkEligibility({ ...base, pathEnv: fakeNode("v26.1.0") });
    expect(wrongNode).toEqual({ ok: false, reason: REFUSE_NODE_MAJOR });

    expect(await checkEligibility({ ...base, platform: "win32", pathEnv })).toEqual({
      ok: false,
      reason: REFUSE_NOT_LINUX,
    });
    expect(await checkEligibility({ ...base, pathEnv: "/nonexistent-dir" })).toEqual({
      ok: false,
      reason: REFUSE_NO_NODE,
    });
    expect(
      await checkEligibility({ ...base, pathEnv, probeBwrap: () => Promise.resolve(false) }),
    ).toEqual({
      ok: false,
      reason: REFUSE_BWRAP,
    });

    writeFileSync(join(root, "a.txt"), "dirty\n");
    expect(await checkEligibility({ ...base, pathEnv })).toEqual({
      ok: false,
      reason: REFUSE_DIRTY,
    });
    git(root, "checkout", "a.txt");

    rmSync(join(root, "node_modules", "typescript"), { recursive: true });
    expect(await checkEligibility({ ...base, pathEnv })).toEqual({
      ok: false,
      reason: REFUSE_NO_TYPESCRIPT,
    });

    const plain = tmp();
    mkdirSync(join(plain, "src"));
    expect(await checkEligibility({ ...base, ownCodeRoot: join(plain, "src"), pathEnv })).toEqual({
      ok: false,
      reason: REFUSE_NO_GIT,
    });

    const packaged = await checkEligibility({
      ...base,
      ownCodeRoot: "/opt/app/resources/app.asar/out",
      pathEnv,
    });
    expect(packaged).toEqual({ ok: false, reason: REFUSE_PACKAGED });

    const reasons = new Set([
      REFUSE_NODE_MAJOR,
      REFUSE_NOT_LINUX,
      REFUSE_NO_NODE,
      REFUSE_BWRAP,
      REFUSE_DIRTY,
      REFUSE_NO_TYPESCRIPT,
      REFUSE_NO_GIT,
      REFUSE_PACKAGED,
    ]);
    expect(reasons.size).toBe(8);
  });
});
