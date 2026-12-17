import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addDetachedWorktree,
  CODE_FIX_GIT_FLAGS,
  dirtyTracked,
  headBranch,
  headCommit,
  identityEnv,
  isBranchName,
  isCommitId,
  isRemovableDir,
  removeWorktree,
  runGit,
  SELF_REPAIR_IDENTITY,
} from "../src/core/selfRepair/codeFix/git.ts";
import {
  checkEligibility,
  ciNodeMajor,
  readStartHead,
  REFUSE_BWRAP,
  REFUSE_DIRTY,
  REFUSE_NO_GIT,
  REFUSE_NO_NODE,
  REFUSE_NODE_MAJOR,
  REFUSE_NOT_LINUX,
  REFUSE_NO_TYPESCRIPT,
  REFUSE_PACKAGED,
  REFUSE_TURNED_OFF,
} from "../src/core/selfRepair/codeFix/eligibility.ts";

// Code fixes run on Linux only (D11): these drive real git worktrees, the sandbox or a FIFO.
const onLinux = process.platform === "linux";

const TEST_ID = [
  "-c",
  "commit.gpgsign=false",
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@example.invalid",
];

function git(cwd: string, ...args: string[]): string {
  // git's progress lines go to stderr; piped, they stay out of the test output (and in a failure's message).
  return execFileSync("git", [...TEST_ID, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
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

  it.skipIf(!onLinux)("addDetachedWorktree creates no branch", async () => {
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

  it("runGit drops an inherited GIT_DIR and the like, while a caller's own env still wins (R32)", async () => {
    const repo = makeRepo();
    const elsewhere = makeRepo();
    const keys = [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_CEILING_DIRECTORIES",
      "GIT_NAMESPACE",
    ];
    // Read before the planted variables would steer this file's own git calls too.
    const wantTop = git(repo, "rev-parse", "--show-toplevel").trim();
    const wantGitDir = git(repo, "rev-parse", "--absolute-git-dir").trim();
    const wantHead = git(repo, "rev-parse", "HEAD").trim();
    const outside = tmp();
    const saved = new Map(keys.map((k) => [k, process.env[k]]));
    try {
      process.env["GIT_DIR"] = join(elsewhere, ".git");
      process.env["GIT_WORK_TREE"] = elsewhere;
      process.env["GIT_INDEX_FILE"] = join(elsewhere, "no-such-index");
      process.env["GIT_OBJECT_DIRECTORY"] = join(elsewhere, "no-such-objects");
      process.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = join(elsewhere, "no-such-alternates");
      process.env["GIT_CEILING_DIRECTORIES"] = repo;
      process.env["GIT_NAMESPACE"] = "planted";
      // Each would point git at the other repository, a missing index or object store, or make
      // it stop short of the repository asked for.
      const top = await runGit(["rev-parse", "--show-toplevel"], { cwd: repo });
      expect(top.code).toBe(0);
      expect(top.stdout.trim()).toBe(wantTop);
      expect(await headCommit(repo)).toBe(wantHead);
      expect(await dirtyTracked(repo)).toEqual([]);
      const ns = await runGit(["-c", "alias.ns=!printenv GIT_NAMESPACE || echo none", "ns"], {
        cwd: repo,
      });
      expect(ns.stdout.trim()).toBe("none");
      // A caller's own env still wins (Task 6's gitIn sets GIT_DIR and GIT_WORK_TREE on purpose).
      const own = await runGit(["rev-parse", "--absolute-git-dir"], {
        cwd: outside,
        env: { GIT_DIR: join(repo, ".git"), GIT_WORK_TREE: repo },
      });
      expect(own.code).toBe(0);
      expect(own.stdout.trim()).toBe(wantGitDir);
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) Reflect.deleteProperty(process.env, k);
        else process.env[k] = v;
      }
    }
  });

  it("runGit also drops an inherited GIT_COMMON_DIR and settings given through the environment (T10-233)", async () => {
    const repo = makeRepo();
    const elsewhere = makeRepo();
    const keys = [
      "GIT_COMMON_DIR",
      "GIT_CONFIG_PARAMETERS",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0",
      "GIT_CONFIG_VALUE_0",
    ];
    const wantGitDir = git(repo, "rev-parse", "--absolute-git-dir").trim();
    const wantCommon = git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").trim();
    const saved = new Map(keys.map((k) => [k, process.env[k]]));
    try {
      process.env["GIT_COMMON_DIR"] = join(elsewhere, ".git");
      process.env["GIT_CONFIG_PARAMETERS"] = "'alias.planted'='!echo params'";
      process.env["GIT_CONFIG_COUNT"] = "1";
      process.env["GIT_CONFIG_KEY_0"] = "alias.counted";
      process.env["GIT_CONFIG_VALUE_0"] = "!echo counted";
      const common = await runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        cwd: repo,
      });
      expect(common.stdout.trim()).toBe(wantCommon);
      expect((await runGit(["rev-parse", "--absolute-git-dir"], { cwd: repo })).stdout.trim()).toBe(
        wantGitDir,
      );
      // Neither planted alias reaches git.
      expect((await runGit(["planted"], { cwd: repo })).code).not.toBe(0);
      expect((await runGit(["counted"], { cwd: repo })).code).not.toBe(0);
      // Her own safety settings still go through GIT_CONFIG_COUNT.
      const fsmonitor = await runGit(["config", "core.fsmonitor"], { cwd: repo });
      expect(fsmonitor.stdout.trim()).toBe("false");
      // A caller's own env still wins.
      const own = await runGit(["counted"], {
        cwd: repo,
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "alias.counted",
          GIT_CONFIG_VALUE_0: "!echo own",
        },
      });
      expect(own.stdout.trim()).toBe("own");
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) Reflect.deleteProperty(process.env, k);
        else process.env[k] = v;
      }
    }
  });

  it("runGit sets GIT_OPTIONAL_LOCKS=0 unless the caller overrides it (R32)", async () => {
    const repo = makeRepo();
    const show = ["-c", "alias.locks=!printenv GIT_OPTIONAL_LOCKS || echo unset", "locks"];
    expect((await runGit(show, { cwd: repo })).stdout.trim()).toBe("0");
    const own = await runGit(show, { cwd: repo, env: { GIT_OPTIONAL_LOCKS: "1" } });
    expect(own.stdout.trim()).toBe("1");
    // So a status in his checkout never rewrites his index.
    const index = join(repo, ".git", "index");
    const past = new Date(Date.now() - 3_600_000);
    writeFileSync(join(repo, "a.txt"), "one\n");
    utimesSync(join(repo, "a.txt"), past, past);
    const before = readFileSync(index);
    expect(await dirtyTracked(repo)).toEqual([]);
    expect(readFileSync(index).equals(before)).toBe(true);
  });

  it("removeWorktree removes nothing unless the folder is absolute, not /, and not the repo or above it (R32)", async () => {
    const parent = tmp();
    const repo = join(parent, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-q", "-m", "init");
    writeFileSync(join(parent, "keep.txt"), "keep\n");

    expect(isRemovableDir(repo, "")).toBe(false);
    expect(isRemovableDir(repo, "/")).toBe(false);
    expect(isRemovableDir(repo, "relative/dir")).toBe(false);
    expect(isRemovableDir(repo, repo)).toBe(false);
    expect(isRemovableDir(repo, `${repo}/`)).toBe(false);
    expect(isRemovableDir(repo, `${repo}/sub/..`)).toBe(false);
    expect(isRemovableDir(repo, parent)).toBe(false);
    expect(isRemovableDir(repo, join(tmp(), "wt"))).toBe(true);

    await removeWorktree(repo, repo);
    await removeWorktree(repo, parent);
    await removeWorktree(repo, `codefix-no-such-dir-${process.pid}`);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\n");
    expect(readFileSync(join(parent, "keep.txt"), "utf8")).toBe("keep\n");
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("addDetachedWorktree takes only a hex commit and an absolute folder, and isBranchName goes through check-ref-format --branch (R32)", async () => {
    const repo = makeRepo();
    const dir = join(tmp(), "wt");
    for (const bad of ["HEAD", "main", "--orphan", "-b", "x", "A".repeat(40), "a".repeat(41)]) {
      await expect(addDetachedWorktree(repo, dir, bad)).rejects.toThrow(/commit/);
    }
    await expect(addDetachedWorktree(repo, "wt", await headCommit(repo))).rejects.toThrow(
      /absolute/,
    );
    expect(git(repo, "worktree", "list", "--porcelain").split("\n\n").filter(Boolean)).toHaveLength(
      1,
    );
    expect(isCommitId("a".repeat(40))).toBe(true);
    expect(isCommitId("a".repeat(64))).toBe(true);
    for (const bad of ["a".repeat(39), "a".repeat(50), "A".repeat(40), `${"a".repeat(40)}\n`, ""]) {
      expect(isCommitId(bad)).toBe(false);
    }

    expect(await isBranchName(repo, "astra/fix-job_1")).toBe(true);
    git(repo, "checkout", "-q", "-b", "other");
    git(repo, "checkout", "-q", "main");
    // `@{-1}` would expand to "other"; a name must come back as itself.
    for (const bad of ["@{-1}", "-x", "--branch", "a..b", "HEAD", "x.lock", "a b", ""]) {
      expect(await isBranchName(repo, bad)).toBe(false);
    }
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

  it.skipIf(!onLinux)("accepts a clean checkout on the CI node major", async () => {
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

  it.skipIf(!onLinux)(
    "refuses dirty tracked files, a non-linux platform, a packaged root and a mismatched node major",
    async () => {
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
      expect(await checkEligibility({ ...base, ownCodeRoot: join(plain, "src"), pathEnv })).toEqual(
        {
          ok: false,
          reason: REFUSE_NO_GIT,
        },
      );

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
    },
  );

  it("readStartHead reads HEAD's commit and branch, and nothing where code fixes cannot run (T11-256)", async () => {
    const { root, own } = makeCheckout();
    const base = { ownCodeRoot: own, platform: "linux" as const, env: {} };
    expect(await readStartHead(base)).toEqual({
      commit: git(root, "rev-parse", "HEAD").trim(),
      branch: "main",
    });
    git(root, "checkout", "-q", "--detach");
    expect(await readStartHead(base)).toEqual({
      commit: git(root, "rev-parse", "HEAD").trim(),
      branch: null,
    });
    expect(await readStartHead({ ...base, platform: "win32" })).toBeNull();
    expect(await readStartHead({ ...base, env: { ASTRA_NAVI_NO_CODE_FIXES: "1" } })).toBeNull();
    expect(
      await readStartHead({ ...base, ownCodeRoot: "/opt/app/resources/app.asar/out" }),
    ).toBeNull();
    const plain = tmp();
    mkdirSync(join(plain, "src"));
    expect(await readStartHead({ ...base, ownCodeRoot: join(plain, "src") })).toBeNull();
  });

  it.skipIf(!onLinux)(
    "ASTRA_NAVI_NO_CODE_FIXES=1 turns code fixes off, checked before anything else (R59)",
    async () => {
      const { own } = makeCheckout();
      const pathEnv = fakeNode("v24.19.0");
      const base = { ownCodeRoot: own, platform: "linux" as const, probeBwrap: yes, pathEnv };
      const off = { ok: false, reason: "Code fixes are turned off for this run." };
      expect(REFUSE_TURNED_OFF).toBe("Code fixes are turned off for this run.");
      expect(await checkEligibility({ ...base, env: { ASTRA_NAVI_NO_CODE_FIXES: "1" } })).toEqual(
        off,
      );
      // Checked first: even where another refusal would also apply.
      expect(
        await checkEligibility({
          ...base,
          platform: "win32",
          env: { ASTRA_NAVI_NO_CODE_FIXES: "1" },
        }),
      ).toEqual(off);
      // Only "1" turns it off.
      expect((await checkEligibility({ ...base, env: { ASTRA_NAVI_NO_CODE_FIXES: "0" } })).ok).toBe(
        true,
      );
      expect((await checkEligibility({ ...base, env: {} })).ok).toBe(true);
      // Left out, the daemon's own environment is read.
      vi.stubEnv("ASTRA_NAVI_NO_CODE_FIXES", "1");
      try {
        expect(await checkEligibility(base)).toEqual(off);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});
