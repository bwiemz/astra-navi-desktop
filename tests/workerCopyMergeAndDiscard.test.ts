import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { IsolatedWorkspaceManager } from "../src/core/isolatedWorkspace.ts";
import { MissionControl, type MissionSafetyState } from "../src/core/missions.ts";
import {
  MissionWorktreeManager,
  type GitExecRunner,
  type WorktreeMergeRequest,
  type WorktreeMergeResult,
} from "../src/core/missionWorktree.ts";
import { createOrchestrationRpcHandlers } from "../src/daemon/handlers/orchestrationRpcHandlers.ts";
import { createSubWorkerCowHandlers } from "../src/daemon/handlers/subWorkerCowHandlers.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { waitFor } from "./helpers/waitFor.ts";

/**
 * What happens to a worker's copy (its isolated git worktree): what a merge brings in, when it is
 * refused, and what may delete the copy. Real git throughout, no model and no sandbox.
 */

const tempDirs: string[] = [];
const onWindows = process.platform === "win32";

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function commitAll(cwd: string, message: string): string {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

interface Rig {
  repo: string;
  copies: string;
  manager(gitExec?: GitExecRunner): MissionWorktreeManager;
}

async function makeRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-worker-copy-"));
  tempDirs.push(root);
  const repo = join(root, "repo");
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
  return {
    repo,
    copies,
    manager: (gitExec) =>
      new MissionWorktreeManager({
        runtimeDir: copies,
        homeDir: root,
        ...(gitExec ? { gitExec } : {}),
      }),
  };
}

/** Runs git as the manager would, calling `hook` before and after each command. */
function hookedGit(
  hook: (stage: "before" | "after", args: readonly string[], cwd: string) => Promise<void> | void,
): GitExecRunner {
  return async (args, options) => {
    await hook("before", args, options.cwd);
    let stdout: string;
    try {
      stdout = execFileSync("git", ["-c", "core.quotePath=false", ...args], {
        cwd: options.cwd,
        encoding: "utf8",
        env: { ...process.env, ...options.env },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } finally {
      await hook("after", args, options.cwd);
    }
    return { stdout, stderr: "" };
  };
}

async function approveAndMerge(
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

describe("what a merge of a worker's copy brings in", () => {
  it("merges exactly the files that were shown, whatever their names and kinds", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "kinds", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);

    // Some committed, some staged, some neither.
    writeFileSync(at("app.txt"), "hello v2\n");
    commitAll(wt.worktreePath, "worker commit");
    writeFileSync(at("my notes.txt"), "first line\nlast line\n");
    git(wt.worktreePath, "add", "-A");
    writeFileSync(at("café.txt"), "accent\n");
    writeFileSync(at("icon.bin"), Buffer.from([1, 0, 2, 0, 255]));
    rmSync(at("old.txt"));
    mkdirSync(at("out"));
    writeFileSync(join(at("out"), "built.bin"), "built\n");
    const names = ["app.txt", "café.txt", "icon.bin", "my notes.txt", "old.txt"];
    if (!onWindows) {
      writeFileSync(at('say "hi"\nthere.txt'), "odd name\n");
      writeFileSync(at("run.sh"), "#!/bin/sh\n");
      chmodSync(at("run.sh"), 0o755);
      symlinkSync("app.txt", at("link"));
      names.push('say "hi"\nthere.txt', "run.sh", "link");
    }

    const diff = await mgr.inspectWorktreeDiff("kinds");
    expect(diff.changedFiles).toEqual([...names].sort());
    expect(diff.untrackedFiles).toContain("café.txt");
    expect(diff.untrackedFiles).not.toContain("my notes.txt");
    expect(diff.ignoredPaths).toEqual(["out/"]);
    expect(diff.truncated).toBe(false);
    expect(diff.unifiedDiff).toContain("+last line");
    expect(diff.unifiedDiff).toContain("b/café.txt");
    expect(diff.unifiedDiff).toContain("Binary files /dev/null and b/icon.bin differ");
    if (!onWindows) expect(diff.unifiedDiff).toContain("new file mode 120000");
    expect(readdirSync(join(wt.worktreePath, "..")).filter((n) => n.startsWith("."))).toEqual([]);

    const merged = await approveAndMerge(mgr, "kinds");
    expect(merged).toMatchObject({ ok: true, merged: true, cleanedUp: true });
    expect(merged.keptReason).toBeUndefined();
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(repo, "my notes.txt"), "utf8")).toBe("first line\nlast line\n");
    expect(readFileSync(join(repo, "icon.bin"))).toEqual(Buffer.from([1, 0, 2, 0, 255]));
    expect(existsSync(join(repo, "old.txt"))).toBe(false);
    if (!onWindows) {
      expect(readlinkSync(join(repo, "link"))).toBe("app.txt");
      expect(lstatSync(join(repo, "run.sh")).mode & 0o111).not.toBe(0);
      expect(readFileSync(join(repo, 'say "hi"\nthere.txt'), "utf8")).toBe("odd name\n");
    }
    expect(existsSync(wt.worktreePath)).toBe(false);
  }, testLimit(30_000));

  it("refuses after any change the owner has not seen, and after none that changes nothing", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "later", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);
    writeFileSync(at("my notes.txt"), "AAAA\n");
    writeFileSync(at("app.txt"), "hello v2\n");
    const digest = async (): Promise<string> =>
      (await mgr.inspectWorktreeDiff("later")).diffDigest;

    const seen = await digest();
    // The same content is the same answer: looked at twice, touched, or staged by the worker.
    expect(await digest()).toBe(seen);
    utimesSync(at("my notes.txt"), new Date(), new Date());
    git(wt.worktreePath, "add", "my notes.txt");
    expect(await digest()).toBe(seen);

    const token = await mgr.issuePcOnlyMergeApproval("later", { channel: "pc_local_console" });
    const changes: Array<[string, () => void, () => void]> = [
      [
        "same length, new file with a space in its name",
        () => writeFileSync(at("my notes.txt"), "BBBB\n"),
        () => writeFileSync(at("my notes.txt"), "AAAA\n"),
      ],
      [
        "same length, file git knows",
        () => writeFileSync(at("app.txt"), "hello v3\n"),
        () => writeFileSync(at("app.txt"), "hello v2\n"),
      ],
      [
        "one more file",
        () => writeFileSync(at("é.txt"), "x"),
        () => rmSync(at("é.txt")),
      ],
      [
        "another branch, same content",
        () => git(wt.worktreePath, "checkout", "-q", "-b", "elsewhere"),
        () => git(wt.worktreePath, "checkout", "-q", "astra/mission-later"),
      ],
    ];
    if (!onWindows) {
      changes.push([
        "only the mode",
        () => chmodSync(at("my notes.txt"), 0o755),
        () => chmodSync(at("my notes.txt"), 0o644),
      ]);
    }
    for (const [what, change, undo] of changes) {
      change();
      const refused = await mgr.mergeWorktreeIntoBase("later", { approvalToken: token });
      expect(refused.blockedBy, what).toBe("diff_changed");
      undo();
    }
    expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe("hello v1\n");

    const merged = await mgr.mergeWorktreeIntoBase("later", { approvalToken: token });
    expect(merged.merged).toBe(true);
    expect(readFileSync(join(repo, "my notes.txt"), "utf8")).toBe("AAAA\n");
  }, testLimit(30_000));

  it("says which files a long diff leaves out, and calls no other file cut", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "long", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);
    const lines = (n: number): string =>
      Array.from({ length: n }, (_, i) => `const line${i} = ${i};\n`).join("");

    // 35 KB used to be cut at 16 KB without a word; now it is shown whole.
    writeFileSync(at("middling.js"), `${lines(1500)}LAST_LINE();\n`);
    const whole = await mgr.inspectWorktreeDiff("long");
    expect(whole.unifiedDiff).toContain("+LAST_LINE();");
    expect(whole).toMatchObject({ truncated: false, cutFiles: [], unreadableFiles: [] });
    expect(whole.unifiedDiff).not.toContain("Too long");

    if (!onWindows) {
      // A file that became a link takes two sections of the diff.
      rmSync(at("app.txt"));
      symlinkSync("old.txt", at("app.txt"));
    }
    // A lone carriage return in a file must not pass for the start of the next file.
    writeFileSync(at("a long one.js"), `x\rdiff --git a/z b/z\rdiff --git a/y b/y\n${lines(15_000)}`);
    writeFileSync(at("b small.js"), "short\n");
    const cut = await mgr.inspectWorktreeDiff("long");
    expect(cut.truncated).toBe(true);
    expect(cut.cutFiles).toEqual(
      onWindows
        ? ["a long one.js", "b small.js", "middling.js"]
        : ["a long one.js", "app.txt", "b small.js", "middling.js"],
    );
    expect(cut.unifiedDiff).toContain("[Too long to show in full: a long one.js");

    writeFileSync(at("a long one.js"), "x\n");
    writeFileSync(at("z long.js"), lines(15_000));
    const cutLast = await mgr.inspectWorktreeDiff("long");
    expect(cutLast.cutFiles).toEqual(["z long.js"]);
    expect(cutLast.unifiedDiff).toContain("+short");
  }, testLimit(30_000));

  it("names what git cannot take in, and refuses to merge past it", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "nested", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "good.txt"), "good\n");
    const nested = join(wt.worktreePath, "cloned thing");
    mkdirSync(nested);
    git(nested, "init", "-q", "-b", "main");
    writeFileSync(join(nested, "inside.txt"), "only here\n");

    // A repository of its own: without a commit git refuses it, with one it keeps a number only.
    for (const withCommit of [false, true]) {
      if (withCommit) {
        git(nested, "config", "user.name", "W");
        git(nested, "config", "user.email", "w@local");
        commitAll(nested, "inner");
      }
      const diff = await mgr.inspectWorktreeDiff("nested");
      expect(diff.truncated).toBe(true);
      expect(diff.cutFiles).toEqual([]);
      expect(diff.unreadableFiles.join()).toMatch(/^cloned thing\/?$/);
      expect(diff.unifiedDiff).toContain("+good");
      expect(diff.unifiedDiff).toMatch(/\[Not part of a merge.*cloned thing/);
      const refused = await approveAndMerge(mgr, "nested");
      expect(refused).toMatchObject({ merged: false, blockedBy: "incomplete_copy" });
      expect(refused.reason).toContain("cloned thing");
      expect(existsSync(join(nested, "inside.txt"))).toBe(true);
    }

    rmSync(nested, { recursive: true, force: true });
    expect((await approveAndMerge(mgr, "nested")).merged).toBe(true);
  }, testLimit(30_000));

  it("does not call it merged when the base branch gets nothing", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const before = git(repo, "rev-parse", "HEAD");

    const untouched = await mgr.createWorktree({ missionId: "untouched", repoPath: repo });
    const nothing = await approveAndMerge(mgr, "untouched");
    expect(nothing).toMatchObject({ ok: false, merged: false, blockedBy: "nothing_to_merge" });
    expect(existsSync(untouched.worktreePath)).toBe(true);
    expect(git(repo, "rev-parse", "HEAD")).toBe(before);

    // Merged by hand in a terminal: there is nothing left to bring in or to lose.
    const byHand = await mgr.createWorktree({ missionId: "by-hand", repoPath: repo });
    writeFileSync(join(byHand.worktreePath, "hand.txt"), "x\n");
    commitAll(byHand.worktreePath, "by hand");
    expect((await mgr.inspectWorktreeDiff("by-hand")).changedFiles).toEqual(["hand.txt"]);
    git(repo, "merge", "-q", "astra/mission-by-hand");
    expect(await mgr.inspectWorktreeDiff("by-hand")).toMatchObject({
      hasChanges: false,
      changedFiles: [],
    });
    expect((await approveAndMerge(mgr, "by-hand")).blockedBy).toBe("nothing_to_merge");

    // A repository set to merge without committing still ends up with a real merge.
    git(repo, "config", "branch.main.mergeOptions", "--no-commit --no-ff");
    const real = await mgr.createWorktree({ missionId: "real", repoPath: repo });
    writeFileSync(join(real.worktreePath, "real.txt"), "x\n");
    expect((await approveAndMerge(mgr, "real")).merged).toBe(true);
    expect(git(repo, "ls-tree", "--name-only", "HEAD")).toContain("real.txt");
  }, testLimit(30_000));

  it("shows and merges only the worker's part when the base branch has moved on", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "beside", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "worker.txt"), "worker\n");
    writeFileSync(join(repo, "owner.txt"), "owner\n");
    commitAll(repo, "owner's own work");
    // The worker brings the owner's newer work into its copy: that is not the worker's change.
    git(wt.worktreePath, "merge", "-q", "main");
    expect((await mgr.inspectWorktreeDiff("beside")).changedFiles).toEqual(["worker.txt"]);
    expect((await approveAndMerge(mgr, "beside")).merged).toBe(true);
    expect(git(repo, "ls-files")).toContain("owner.txt");
    expect(git(repo, "ls-files")).toContain("worker.txt");
  }, testLimit(30_000));

  it("names the files of a conflict and leaves both sides as they were", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "clash", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "app.txt"), "worker\n");
    writeFileSync(join(repo, "app.txt"), "owner\n");
    const ownerHead = commitAll(repo, "owner");
    const seen = (await mgr.inspectWorktreeDiff("clash")).diffDigest;

    const clash = await approveAndMerge(mgr, "clash");
    expect(clash).toMatchObject({ merged: false, blockedBy: "merge_conflict" });
    expect(clash.reason).toContain("app.txt");
    expect(git(repo, "rev-parse", "HEAD")).toBe(ownerHead);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect((await mgr.inspectWorktreeDiff("clash")).diffDigest).toBe(seen);

    // The command it gives does lead to the worker's version.
    const commit = /git merge ([0-9a-f]{12})/.exec(clash.reason ?? "")?.[1] ?? "";
    expect(git(repo, "show", `${commit}:app.txt`)).toBe("worker");
  }, testLimit(30_000));
});

describe("a worker that left its own branch", () => {
  const ways: Array<[string, string | null, (copy: string) => void]> = [
    ["switched", "fix/login", (copy) => git(copy, "checkout", "-q", "-b", "fix/login")],
    ["detached", null, (copy) => git(copy, "checkout", "-q", "--detach")],
    ["renamed", "better-name", (copy) => git(copy, "branch", "-m", "better-name")],
  ];
  for (const [way, actualBranch, leave] of ways) {
    it(`${way}: refuses, keeps the copy, and merges what was shown when told to`, async () => {
      const { repo, manager } = await makeRig();
      const mgr = manager();
      const wt = await mgr.createWorktree({ missionId: way, repoPath: repo });
      leave(wt.worktreePath);
      writeFileSync(join(wt.worktreePath, "fix.txt"), "the fix\n");
      commitAll(wt.worktreePath, "the fix");
      writeFileSync(join(wt.worktreePath, "more.txt"), "not committed\n");

      const diff = await mgr.inspectWorktreeDiff(way);
      expect(diff).toMatchObject({
        onOwnBranch: false,
        actualBranch,
        unshownCommits: 0,
        changedFiles: ["fix.txt", "more.txt"],
      });
      const before = git(repo, "rev-parse", "HEAD");
      const refused = await approveAndMerge(mgr, way);
      expect(refused).toMatchObject({ ok: false, merged: false, blockedBy: "worker_left_branch" });
      expect(git(repo, "rev-parse", "HEAD")).toBe(before);
      expect(existsSync(join(wt.worktreePath, "fix.txt"))).toBe(true);

      const merged = await approveAndMerge(mgr, way, { mergeInspectedCommit: true });
      expect(merged).toMatchObject({ merged: true, cleanedUp: true });
      expect(git(repo, "rev-parse", "HEAD")).not.toBe(before);
      expect(readFileSync(join(repo, "fix.txt"), "utf8")).toBe("the fix\n");
      expect(readFileSync(join(repo, "more.txt"), "utf8")).toBe("not committed\n");
      expect(existsSync(wt.worktreePath)).toBe(false);
      const branches = git(repo, "branch", "--format=%(refname:short)").split("\n").sort();
      expect(branches).toEqual(actualBranch ? [actualBranch, "main"].sort() : ["main"]);
    }, testLimit(30_000));
  }

  it("keeps the worker's own branch when it holds commits nobody was shown", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "two", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "first.txt"), "first\n");
    const first = commitAll(wt.worktreePath, "first try");
    git(wt.worktreePath, "checkout", "-q", "-b", "second", "main");
    writeFileSync(join(wt.worktreePath, "second.txt"), "second\n");

    const diff = await mgr.inspectWorktreeDiff("two");
    expect(diff).toMatchObject({ unshownCommits: 1, changedFiles: ["second.txt"] });
    const merged = await approveAndMerge(mgr, "two", { mergeInspectedCommit: true });
    expect(merged).toMatchObject({ merged: true, cleanedUp: true });
    expect(merged.keptReason).toContain("astra/mission-two");
    expect(git(repo, "rev-parse", "astra/mission-two")).toBe(first);
    expect(existsSync(join(repo, "first.txt"))).toBe(false);
  }, testLimit(30_000));
});

describe("a copy that changes under a merge or a listing", () => {
  it("keeps a copy something was written to during the merge, and shows only that next time", async () => {
    const { repo, manager } = await makeRig();
    let late: (() => void) | null = null;
    const mgr = manager(
      hookedGit((stage, args) => {
        if (stage === "before" && args.includes("merge") && args.includes("--no-squash")) late?.();
      }),
    );
    const wt = await mgr.createWorktree({ missionId: "late", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "shown.txt"), "shown\n");
    late = () => writeFileSync(join(wt.worktreePath, "late.txt"), "late\n");

    const merged = await approveAndMerge(mgr, "late");
    expect(merged).toMatchObject({ merged: true, cleanedUp: false });
    expect(merged.keptReason).toMatch(/kept/);
    expect(existsSync(join(repo, "shown.txt"))).toBe(true);
    expect(existsSync(join(repo, "late.txt"))).toBe(false);
    late = null;
    expect((await mgr.inspectWorktreeDiff("late")).changedFiles).toEqual(["late.txt"]);
    expect((await approveAndMerge(mgr, "late")).cleanedUp).toBe(true);
    expect(readFileSync(join(repo, "late.txt"), "utf8")).toBe("late\n");
  }, testLimit(30_000));

  it("keeps the branch a worker was started from when a listing runs meanwhile", async () => {
    const { repo, manager } = await makeRig();
    git(repo, "branch", "dev");
    let midway: (() => Promise<void>) | null = null;
    const mgr = manager(
      hookedGit(async (stage, args) => {
        if (stage === "after" && args[0] === "worktree" && args[1] === "add") await midway?.();
      }),
    );
    midway = async () => {
      // The folder is there, the record is not.
      expect(git(repo, "worktree", "list")).toContain("astra/mission-raced");
      expect(await mgr.discoverOrphanedWorktrees()).toEqual([]);
      await expect(mgr.createWorktree({ missionId: "raced", repoPath: repo })).rejects.toThrow(
        /already exists/,
      );
    };
    await mgr.createWorktree({ missionId: "raced", repoPath: repo, baseRef: "dev" });
    midway = null;
    expect(mgr.getWorktree("raced")?.baseBranch).toBe("dev");
    await mgr.discoverOrphanedWorktrees();
    expect(mgr.getWorktree("raced")?.baseBranch).toBe("dev");

    // Nor may what was saved for a mission replace the copy it has now.
    const live = mgr.getWorktree("raced");
    if (!live) throw new Error("Expected the live copy");
    expect(await mgr.restoreWorktree({ ...live, baseBranch: "main" })).toBe(true);
    expect(mgr.getWorktree("raced")?.baseBranch).toBe("dev");
  }, testLimit(30_000));

  it("finds a crash leftover with the branch it was started from, whatever became of its own", async () => {
    const { repo, copies, manager } = await makeRig();
    git(repo, "checkout", "-q", "-b", "dev");
    writeFileSync(join(repo, "dev-only.txt"), "dev\n");
    const devHead = commitAll(repo, "dev work");
    const first = manager();
    const plain = await first.createWorktree({ missionId: "plain", repoPath: repo });
    writeFileSync(join(plain.worktreePath, "work.txt"), "work\n");
    const renamed = await first.createWorktree({ missionId: "renamed-1", repoPath: repo });
    git(renamed.worktreePath, "branch", "-m", "astra/mission-somebody-else");
    const old = await first.createWorktree({ missionId: "from-older-version", repoPath: repo });
    rmSync(join(git(old.worktreePath, "rev-parse", "--absolute-git-dir"), "astra-mission-start.json"));
    // A look a crash cut short leaves a folder that goes after a while; a fresh one is in use.
    const view = join(copies, "git-worktrees", ".view-old");
    mkdirSync(view);
    utimesSync(view, new Date(0), new Date(0));
    const inUse = join(copies, "git-worktrees", ".view-new");
    mkdirSync(inUse);

    git(repo, "checkout", "-q", "main");
    const restarted = manager();
    const found = await restarted.discoverOrphanedWorktrees();
    expect(found.map((wt) => wt.missionId).sort()).toEqual([
      "from-older-version",
      "plain",
      "renamed-1",
    ]);
    expect(restarted.getWorktree("plain")).toMatchObject({
      baseBranch: "dev",
      baseCommit: devHead,
      createdAt: plain.createdAt,
    });
    expect(restarted.getWorktree("renamed-1")?.baseBranch).toBe("dev");
    // Without the note, the branch the repository is on is the best guess there is.
    expect(restarted.getWorktree("from-older-version")?.baseBranch).toBe("main");
    expect((await restarted.inspectWorktreeDiff("plain")).changedFiles).toEqual(["work.txt"]);
    expect(existsSync(view)).toBe(false);
    expect(existsSync(inUse)).toBe(true);
  }, testLimit(30_000));
});

interface MissionsRig {
  repo: string;
  missions: MissionControl;
  safety: MissionSafetyState;
  panel: ReturnType<typeof createSubWorkerCowHandlers>;
  rpc(method: string, params: Record<string, unknown>): Promise<unknown>;
  start(id: string, script: string): Promise<string>;
}

/** A command for `node -e` that writes files, says it is up, and may then stay. */
function script(files: Record<string, string>, stayMs = 0): string {
  const body = Object.entries({ ...files, up: "" })
    .map(([name, text]) => `f.writeFileSync('${name}','${text}');`)
    .join("");
  return `node -e "const f=require('fs');${body}setTimeout(()=>{},${stayMs})"`;
}

describe("a worker's copy and the worker", () => {
  async function makeMissions(): Promise<MissionsRig> {
    const { repo, copies } = await makeRig();
    writeFileSync(join(repo, ".gitignore"), "out/\nup\n");
    commitAll(repo, "ignore the marker");
    const workspace = new IsolatedWorkspaceManager({
      runtimeDir: copies,
      workspaceDir: repo,
      preservePendingWorktreesOnDispose: true,
    });
    const safety: MissionSafetyState = { handsOff: false };
    const missions = new MissionControl(repo, () => undefined, {
      isolatedWorkspace: workspace,
      preserveUnmergedWorktreesOnStop: true,
      getSafetyState: () => safety,
    });
    const config = new ConfigStore(join(copies, "config.json"));
    await config.load();
    return {
      repo,
      missions,
      safety,
      panel: createSubWorkerCowHandlers({
        config,
        isLocked: () => false,
        getWorkspaceDir: () => repo,
        getMissions: () => missions,
      }),
      rpc: async (method, params) => {
        const handlers = createOrchestrationRpcHandlers(
          { config, getMissions: () => missions } as unknown as Parameters<
            typeof createOrchestrationRpcHandlers
          >[0],
          () => undefined,
        ) as Record<string, (input: Record<string, unknown>) => unknown>;
        return handlers[method]?.(params);
      },
      start: async (id, command) => {
        missions.start(id, command, { missionId: id, isolateWorktree: true, mutating: true });
        await waitFor(() => {
          const path = missions.get(id)?.worktree?.worktreePath;
          expect(existsSync(join(path ?? "", "up"))).toBe(true);
        });
        return missions.get(id)?.worktree?.worktreePath ?? "";
      },
    };
  }

  it("refuses to merge while the worker runs, and merges once it is done", async () => {
    const { repo, missions, panel, start } = await makeMissions();
    const copy = await start("busy", script({ "part1.txt": "1" }, 60_000));
    const view = (await panel.getSnapshot()).isolatedWorktrees?.[0];
    if (!view) throw new Error("Expected the running worker in the panel");
    expect(view.running).toBe(true);
    const click = {
      missionId: "busy",
      expectedDiffDigest: view.diffDigest,
      ownerConfirmed: true,
    };
    expect(await panel.mergeIsolatedWorktree(click)).toMatchObject({
      ok: false,
      code: "WORKER_RUNNING",
      message: expect.stringMatching(/still running/) as string,
    });
    await expect(
      missions.issueMergeApproval("busy", { channel: "pc_local_console" }),
    ).rejects.toThrow(/still running/);
    expect((await missions.mergeWorktree("busy", {})).blockedBy).toBe("worker_running");

    missions.stop("busy");
    expect((await missions.waitForMission("busy"))?.state).toBe("stopped");
    expect(existsSync(join(copy, "part1.txt"))).toBe(true);
    const after = (await panel.getSnapshot()).isolatedWorktrees?.[0];
    expect(after).toMatchObject({ running: false, changedFiles: ["part1.txt"] });
    expect(await panel.mergeIsolatedWorktree(click)).toMatchObject({ ok: true, code: "MERGED" });
    expect(readFileSync(join(repo, "part1.txt"), "utf8")).toBe("1");
  }, testLimit(30_000));

  it("Hands off and closing the app keep every copy; only an unwanted empty one goes", async () => {
    const { repo, missions, safety, start } = await makeMissions();
    const finished = await start("finished", script({ "done.txt": "done" }));
    await missions.waitForMission("finished");
    const running = await start("running", script({ "half.txt": "half" }, 60_000));

    safety.handsOff = true;
    await missions.stopAll();
    await missions.handleHandsOff();
    expect(missions.running).toBe(0);
    expect(missions.get("running")?.state).toBe("stopped");
    expect(readFileSync(join(finished, "done.txt"), "utf8")).toBe("done");
    expect(readFileSync(join(running, "half.txt"), "utf8")).toBe("half");
    expect(git(repo, "branch", "--list", "astra/mission-*").split("\n")).toHaveLength(2);

    // Closing the app with a worker at it.
    safety.handsOff = false;
    const atQuit = await start("at-quit", script({ "quit.txt": "quit" }, 60_000));
    const ignoredOnly = await start("ignored-only", script({}, 60_000));
    await missions.stopAll();
    expect(existsSync(join(atQuit, "quit.txt"))).toBe(true);
    expect(existsSync(join(ignoredOnly, "up"))).toBe(true);

    // Stopped before it wrote anything at all: there is nothing to keep.
    missions.start("empty", script({}, 60_000), {
      missionId: "empty",
      isolateWorktree: true,
      mutating: true,
    });
    missions.stop("empty");
    await missions.waitForMission("empty");
    expect((await missions.listActiveWorktrees()).map((wt) => wt.missionId).sort()).toEqual([
      "at-quit",
      "finished",
      "ignored-only",
      "running",
    ]);
  }, testLimit(60_000));

  it("discarding on purpose still deletes the copy and its branch, stopping the worker first", async () => {
    const { repo, missions, panel, start } = await makeMissions();
    const running = await start("unwanted", script({ "x.txt": "x" }, 60_000));
    const other = await start("wanted", script({ "y.txt": "y" }));
    await missions.waitForMission("wanted");
    expect(await panel.cleanupIsolatedWorktree("unwanted")).toMatchObject({
      ok: true,
      code: "CLEANED",
    });
    expect(missions.get("unwanted")?.state).toBe("stopped");
    expect(existsSync(running)).toBe(false);
    expect(existsSync(join(other, "y.txt"))).toBe(true);
    expect(git(repo, "branch", "--list", "astra/mission-*").trim()).toMatch(
      /^\+? ?astra\/mission-wanted$/,
    );
  }, testLimit(30_000));

  it("the panel's merge counts only for what the panel showed", async () => {
    const { repo, missions, panel, start } = await makeMissions();
    const copy = await start("shown", script({ "a.txt": "a" }));
    await missions.waitForMission("shown");
    const look = async (): Promise<{ missionId: string; expectedDiffDigest: string; ownerConfirmed: true }> => {
      const view = (await panel.getSnapshot()).isolatedWorktrees?.[0];
      return {
        missionId: "shown",
        expectedDiffDigest: view?.diffDigest ?? "",
        ownerConfirmed: true,
      };
    };

    // Changed in the moment between the first check and the approval.
    const issue = missions.issueMergeApproval.bind(missions);
    missions.issueMergeApproval = async (id, options) => {
      writeFileSync(join(copy, "a.txt"), "swapped");
      return issue(id, options);
    };
    expect(await panel.mergeIsolatedWorktree(await look())).toMatchObject({ code: "DIFF_CHANGED" });
    missions.issueMergeApproval = issue;
    expect(existsSync(join(repo, "a.txt"))).toBe(false);

    // Too long to have been shown: not approved by a click.
    writeFileSync(join(copy, "long.txt"), "line\n".repeat(80_000));
    expect(await panel.mergeIsolatedWorktree(await look())).toMatchObject({
      ok: false,
      code: "DIFF_TRUNCATED",
    });
    rmSync(join(copy, "long.txt"));

    // Left its branch: refused, then merged with the owner's word for it.
    git(copy, "checkout", "-q", "--detach");
    const click = await look();
    expect(await panel.mergeIsolatedWorktree(click)).toMatchObject({ code: "WORKER_LEFT_BRANCH" });
    expect(
      await panel.mergeIsolatedWorktree({ ...click, mergeInspectedCommit: true }),
    ).toMatchObject({ ok: true, code: "MERGED" });
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("swapped");
  }, testLimit(30_000));

  it("a script merging over the daemon's own interface gets the same answers", async () => {
    const { repo, missions, rpc, start } = await makeMissions();
    const copy = await start("scripted", script({ "s.txt": "s" }, 60_000));
    const look = async (): Promise<Record<string, unknown>> => {
      const { preview } = (await rpc("mission.isolatedWorker.diff", { missionId: "scripted" })) as {
        preview: { diffDigest: string };
      };
      return {
        missionId: "scripted",
        expectedDiffDigest: preview.diffDigest,
        ownerConfirmed: true,
      };
    };
    const merge = "mission.isolatedWorker.merge";
    expect(await rpc(merge, await look())).toMatchObject({ blockedBy: "worker_running" });
    missions.stop("scripted");
    await missions.waitForMission("scripted");

    const before = await look();
    writeFileSync(join(copy, "s.txt"), "t");
    expect(await rpc(merge, before)).toMatchObject({ merged: false, blockedBy: "diff_changed" });
    git(copy, "checkout", "-q", "--detach");
    const now = await look();
    expect(await rpc(merge, now)).toMatchObject({ blockedBy: "worker_left_branch" });
    expect(await rpc(merge, { ...now, mergeInspectedCommit: "yes" })).toMatchObject({
      blockedBy: "worker_left_branch",
    });
    expect(existsSync(join(repo, "s.txt"))).toBe(false);
    expect(await rpc(merge, { ...now, mergeInspectedCommit: true })).toMatchObject({ merged: true });
    expect(readFileSync(join(repo, "s.txt"), "utf8")).toBe("t");
  }, testLimit(30_000));

  it("lists a copy it cannot read as such, instead of as one without changes", async () => {
    const { missions, panel, start } = await makeMissions();
    const copy = await start("broken", script({ "a.txt": "a" }));
    await missions.waitForMission("broken");
    writeFileSync(join(copy, ".git"), "gitdir: /nowhere\n");
    const view = (await panel.getSnapshot()).isolatedWorktrees?.[0];
    expect(view).toMatchObject({ missionId: "broken", diffDigest: "" });
    expect(view?.problem).toMatch(/git/);
    expect(existsSync(join(copy, "a.txt"))).toBe(true);
  }, testLimit(30_000));
});
