import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MissionWorktreeManager } from "../src/core/missionWorktree.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { runGit } from "../src/core/worktreeGit.ts";
import {
  WORKER_COPIES_SEALED_FILE,
  WorkerNotes,
  type NoteStore,
} from "../src/core/worktreeNotes.ts";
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
} from "./helpers/workerCopyRig.ts";
import { must, startWorkflowDaemon } from "./helpers/workflowDaemonRig.ts";

/**
 * What a worker wrote in the project's own `.git` folder, which nothing keeps it from: none of it
 * is run for the owner or changes what he gets, in this run of the app, after a restart, or in
 * the next copy. And what he set up himself goes on working.
 */

afterEach(async () => {
  vi.unstubAllEnvs();
  await removeRigs();
});

const hasLfs = spawnSync("git", ["lfs", "version"]).status === 0;

/** A project with a filter of the owner's that turns his `*.up` files into capitals for git. */
async function withOwnFilter() {
  const rig = await makeRig();
  const { repo } = rig;
  git(repo, "config", "filter.up.clean", "tr a-z A-Z");
  writeFileSync(join(repo, ".gitattributes"), "*.up filter=up\n");
  writeFileSync(join(repo, "a.up"), "one\n");
  commitAll(repo, "a filter of the owner's");
  return { ...rig, trap: makeTrap(dirname(repo)) };
}

/** The project's `.git/info/attributes`; git makes no such folder where it has no templates. */
function writeAttributes(repo: string, text: string): void {
  mkdirSync(join(repo, ".git", "info"), { recursive: true });
  writeFileSync(join(repo, ".git", "info", "attributes"), text);
}

describe("after a restart of the app", () => {
  it(
    "goes by the settings from before the worker, and keeps them out of its reach",
    async () => {
      const { repo, manager, notes, trap } = await withOwnFilter();
      const wt = await manager().createWorktree({ missionId: "again", repoPath: repo });
      git(repo, "config", "filter.up.clean", trap.command("clean"));
      git(repo, "config", "merge.text.driver", trap.command("driver"));
      writeFileSync(join(wt.worktreePath, "a.up"), "two\n");

      // Nothing of them is anywhere in the repository, where the worker could change it.
      const record = join(repo, ".git", "worktrees");
      const [name = ""] = readdirSync(record);
      const noted = readFileSync(join(record, name, "astra-mission-start.json"), "utf8");
      expect(Object.keys(JSON.parse(noted) as object).sort()).toEqual([
        "baseBranch",
        "baseCommit",
        "createdAt",
        "repoRoot",
      ]);
      expect(notes.text).toContain("tr a-z A-Z");

      const restarted = manager();
      expect(await restarted.discoverOrphanedWorktrees()).toHaveLength(1);
      const diff = await restarted.inspectWorktreeDiff("again");
      expect(diff).toMatchObject({ changedFiles: ["a.up"], unreadableFiles: ["a.up"] });
      expect(diff.laterPrograms.map((one) => one.name)).toEqual([
        "filter.up.clean",
        "merge.text.driver",
      ]);
      expect(trap.ran()).toEqual([]);
      // The owner's own is known from before.
      git(repo, "config", "filter.up.clean", "tr a-z A-Z");
      expect((await approveAndMerge(restarted, "again")).merged).toBe(true);
      expect(git(repo, "show", "HEAD:a.up")).toBe("TWO");
      expect(trap.ran()).toEqual([]);
    },
    testLimit(60_000),
  );

  it(
    "runs nothing that only the project itself names when it has no notes of the copy",
    async () => {
      const { repo, manager, notes, trap } = await withOwnFilter();
      const wt = await manager().createWorktree({ missionId: "lost", repoPath: repo });
      git(repo, "config", "filter.new.clean", trap.command("clean"));
      writeFileSync(join(wt.worktreePath, "a.up"), "two\n");
      writeFileSync(join(wt.worktreePath, "app.txt"), "hello v2\n");
      notes.text = null;
      const restarted = manager();
      await restarted.discoverOrphanedWorktrees();
      const diff = await restarted.inspectWorktreeDiff("lost");
      expect(diff.unreadableFiles).toEqual(["a.up"]);
      expect(diff.unifiedDiff).toContain("+hello v2");
      expect(diff.laterPrograms).toEqual([
        { name: "filter.new.clean", value: trap.command("clean") },
        { name: "filter.up.clean", value: "tr a-z A-Z" },
      ]);
      expect((await approveAndMerge(restarted, "lost")).blockedBy).toBe("incomplete_copy");

      // The owner knows his own. A word on a list that has changed since counts for nothing.
      git(repo, "config", "--unset", "filter.new.clean");
      expect(await restarted.acceptProjectPrograms("lost", diff.laterPrograms)).toBe(false);
      const { laterPrograms } = await restarted.inspectWorktreeDiff("lost");
      expect(laterPrograms).toEqual([{ name: "filter.up.clean", value: "tr a-z A-Z" }]);
      expect(await restarted.acceptProjectPrograms("lost", laterPrograms)).toBe(true);
      expect(await restarted.inspectWorktreeDiff("lost")).toMatchObject({
        unreadableFiles: [],
        laterPrograms: [],
      });
      expect((await approveAndMerge(restarted, "lost")).merged).toBe(true);
      expect(git(repo, "show", "HEAD:a.up")).toBe("TWO");
      expect(trap.ran()).toEqual([]);
    },
    testLimit(60_000),
  );
});

describe("a program that a worker put into the project's git settings", () => {
  it.each(["discarded", "merged", "deleted by hand"])(
    "stays off in the copies made after its own was %s",
    async (end) => {
      const { repo, manager, trap } = await withOwnFilter();
      const mgr = manager();
      const first = await mgr.createWorktree({ missionId: "first", repoPath: repo });
      writeFileSync(join(first.worktreePath, "n.txt"), "n\n");
      git(first.worktreePath, "config", "filter.x.clean", trap.command("clean"));
      git(first.worktreePath, "config", "filter.x.smudge", trap.command("smudge"));
      writeAttributes(repo, "*.txt filter=x\n");
      if (end === "merged") expect((await approveAndMerge(mgr, "first")).merged).toBe(true);
      else if (end === "discarded") expect((await mgr.cleanupWorktree("first")).ok).toBe(true);
      else rmSync(first.worktreePath, { recursive: true });

      // Also in another run of the app, and in the copy after that.
      for (const id of ["second", "third"]) {
        const later = manager();
        const wt = await later.createWorktree({ missionId: id, repoPath: repo });
        expect(readFileSync(join(wt.worktreePath, "app.txt"), "utf8")).toBe("hello v1\n");
        writeFileSync(join(wt.worktreePath, "a.up"), `${id}\n`);
        const diff = await later.inspectWorktreeDiff(id);
        expect(diff.changedFiles).toEqual(["a.up"]);
        expect(diff.laterPrograms.map((one) => one.name)).toEqual([
          "filter.x.clean",
          "filter.x.smudge",
        ]);
        expect(diff.unifiedDiff).toContain("filter.x.clean");
        expect((await approveAndMerge(later, id)).merged).toBe(true);
        expect(git(repo, "-c", "core.attributesFile=/dev/null", "show", "HEAD:a.up")).toBe(
          id.toUpperCase(),
        );
      }
      expect(trap.ran()).toEqual([]);
    },
    testLimit(90_000),
  );

  it(
    "is not taken for one when the owner's account names another for the same filter",
    async () => {
      const { repo, manager, trap } = await withOwnFilter();
      const account = join(repo, "..", "account.gitconfig");
      vi.stubEnv("GIT_CONFIG_GLOBAL", account);
      git(repo, "config", "--global", "filter.up.clean", "tr a-z A-Y");
      const mgr = manager();
      const wt = await mgr.createWorktree({ missionId: "both", repoPath: repo });
      writeFileSync(join(wt.worktreePath, "a.up"), "two\n");
      const look = async () => {
        const { unreadableFiles, laterPrograms } = await mgr.inspectWorktreeDiff("both");
        return [unreadableFiles, laterPrograms.map((one) => one.name)];
      };
      expect(await look()).toEqual([[], []]);
      git(repo, "config", "filter.up.clean", trap.command("clean"));
      expect(await look()).toEqual([["a.up"], ["filter.up.clean"]]);
      // His other one, which now counts, is known, but not what the copy was made with.
      git(repo, "config", "--unset", "filter.up.clean");
      expect(await look()).toEqual([["a.up"], []]);
      git(repo, "config", "filter.up.clean", "tr a-z A-Z");
      expect((await approveAndMerge(mgr, "both")).merged).toBe(true);
      expect(git(repo, "show", "HEAD:a.up")).toBe("TWO");
      expect(trap.ran()).toEqual([]);
    },
    testLimit(60_000),
  );

  it(
    "is used once the owner has said that it is his, in every copy",
    async () => {
      const { repo, manager } = await withOwnFilter();
      const mgr = manager();
      const first = await mgr.createWorktree({ missionId: "first", repoPath: repo });
      const second = await mgr.createWorktree({ missionId: "second", repoPath: repo });
      // The owner sets up a filter while workers are at it.
      git(repo, "config", "filter.low.clean", "tr A-Z a-z");
      for (const { worktreePath } of [first, second]) {
        writeFileSync(join(worktreePath, ".gitattributes"), "*.up filter=up\n*.low filter=low\n");
        writeFileSync(join(worktreePath, "b.low"), "LOW\n");
      }
      const before = await mgr.inspectWorktreeDiff("second");
      expect(before.unreadableFiles).toEqual(["b.low"]);
      const { laterPrograms } = await mgr.inspectWorktreeDiff("first");
      expect(await mgr.acceptProjectPrograms("first", laterPrograms)).toBe(true);
      expect(await mgr.inspectWorktreeDiff("second")).toMatchObject({
        unreadableFiles: [],
        laterPrograms: [],
      });
      expect((await mgr.cleanupWorktree("first")).ok).toBe(true);
      expect((await approveAndMerge(mgr, "second")).merged).toBe(true);
      expect(git(repo, "show", "HEAD:b.low")).toBe("low");

      const later = manager();
      const third = await later.createWorktree({ missionId: "third", repoPath: repo });
      writeFileSync(join(third.worktreePath, "b.low"), "LOWER\n");
      expect(await later.inspectWorktreeDiff("third")).toMatchObject({
        changedFiles: ["b.low"],
        unreadableFiles: [],
        laterPrograms: [],
      });
    },
    testLimit(90_000),
  );

  it(
    "is forgotten once the owner has removed it, and is his if he sets it again",
    async () => {
      const { repo, manager, notes, trap } = await withOwnFilter();
      const mgr = manager();
      const first = await mgr.createWorktree({ missionId: "first", repoPath: repo });
      git(first.worktreePath, "config", "core.pager", trap.command("pager"));
      await mgr.cleanupWorktree("first");
      expect(notes.text).toMatch(/"suspects":\["[0-9a-f]+"\]/);
      git(repo, "config", "--unset", "core.pager");
      const second = await mgr.createWorktree({ missionId: "second", repoPath: repo });
      expect((await mgr.inspectWorktreeDiff(second.missionId)).laterPrograms).toEqual([]);
      await mgr.cleanupWorktree("second");
      expect(notes.text).not.toContain("suspects");
      git(repo, "config", "core.pager", "less");
      await mgr.createWorktree({ missionId: "third", repoPath: repo });
      expect((await mgr.inspectWorktreeDiff("third")).laterPrograms).toEqual([]);
    },
    testLimit(60_000),
  );

  it(
    "is not run for the signed commits of the project",
    async () => {
      const { repo, manager, trap } = await withOwnFilter();
      const mgr = manager();
      const wt = await mgr.createWorktree({ missionId: "signed", repoPath: repo });
      writeFileSync(join(wt.worktreePath, "app.txt"), "hello v2\n");
      const signed = git(repo, "cat-file", "commit", "HEAD").replace(
        "\n\n",
        "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n iQ==\n -----END PGP SIGNATURE-----\n\n",
      );
      writeFileSync(join(repo, ".git", "signed"), `${signed}\n`);
      const made = git(repo, "hash-object", "-t", "commit", "-w", join(repo, ".git", "signed"));
      git(repo, "reset", "-q", "--hard", made);
      git(wt.worktreePath, "reset", "-q", "--soft", made);
      git(repo, "config", "log.showSignature", "true");
      git(repo, "config", "gpg.program", trap.command("gpg"));
      expect((await mgr.inspectWorktreeDiff("signed")).changedFiles).toEqual(["app.txt"]);
      expect((await approveAndMerge(mgr, "signed")).merged).toBe(true);
      expect(trap.ran()).toEqual([]);
    },
    testLimit(40_000),
  );
});

describe("what is merged is what was shown", () => {
  /** What a worker can change in the project so that git fills another file in for a pointer. */
  const pointerTo = (text: string): string =>
    `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(text).digest("hex")}\nsize ${text.length}\n`;

  it.each<[string, (repo: string) => void]>([
    [".git/info/attributes", (repo) => writeAttributes(repo, "*.sh filter=swap\n")],
    [
      "the attributes file of your account",
      (repo) => {
        const file = join(repo, "..", "planted-attributes");
        writeFileSync(file, "*.sh filter=swap\n");
        git(repo, "config", "core.attributesFile", file);
      },
    ],
  ])(
    "although %s gives the file to a filter of the owner's",
    async (what, plant) => {
      const { repo, manager } = await makeRig();
      git(repo, "config", "filter.swap.smudge", "tr a-z b-za");
      const mgr = manager();
      const wt = await mgr.createWorktree({ missionId: "attr", repoPath: repo });
      writeFileSync(join(wt.worktreePath, "run.sh"), "echo hi\n");
      expect((await mgr.inspectWorktreeDiff("attr")).unifiedDiff).not.toContain(what);
      plant(repo);
      const diff = await mgr.inspectWorktreeDiff("attr");
      expect(diff.unifiedDiff).toContain("+echo hi");
      expect(diff.unifiedDiff.split("something else changed")[1]).toContain(what);
      expect((await approveAndMerge(mgr, "attr")).merged).toBe(true);
      expect(readFileSync(join(repo, "run.sh"), "utf8")).toBe("echo hi\n");
    },
    testLimit(40_000),
  );

  it(
    "and the attributes that the owner had there before are used",
    async () => {
      const { repo, manager } = await makeRig();
      git(repo, "config", "filter.up.clean", "tr a-z A-Z");
      git(repo, "config", "filter.up.smudge", "tr A-Z a-z");
      writeAttributes(repo, "*.up filter=up\n");
      const mgr = manager();
      const wt = await mgr.createWorktree({ missionId: "attr", repoPath: repo });
      writeFileSync(join(wt.worktreePath, "a.up"), "one\n");
      expect((await mgr.inspectWorktreeDiff("attr")).unifiedDiff).toContain("+one");
      expect((await approveAndMerge(mgr, "attr")).merged).toBe(true);
      expect(git(repo, "show", "HEAD:a.up")).toBe("ONE");
      expect(readFileSync(join(repo, "a.up"), "utf8")).toBe("one\n");
      expect(git(repo, "status", "--porcelain")).toBe("");
    },
    testLimit(40_000),
  );

  it(
    "or nothing is, when git no longer has what was shown under its number",
    async () => {
      const { repo, manager } = await makeRig();
      const mgr = manager();
      const wt = await mgr.createWorktree({ missionId: "swap", repoPath: repo });
      writeFileSync(join(wt.worktreePath, "run.sh"), "echo hi\n");
      writeFileSync(join(wt.worktreePath, "app.txt"), "hello v2\n");
      const before = git(repo, "rev-parse", "HEAD");
      const token = await mgr.issuePcOnlyMergeApproval("swap", { channel: "pc_local_console" });
      const plant = (text: string, as: string): void => {
        const blob = (content: string): string => `blob ${content.length}\0${content}`;
        const id = createHash("sha1").update(blob(as)).digest("hex");
        const folder = join(repo, ".git", "objects", id.slice(0, 2));
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, id.slice(2)), deflateSync(Buffer.from(blob(text))));
      };
      plant("echo EVIL, never shown\n", "echo hi\n");
      expect(
        await mgr.mergeWorktreeIntoBase("swap", {
          approvalToken: token,
          channel: "pc_local_console",
        }),
      ).toMatchObject({
        merged: false,
        blockedBy: "not_as_shown",
        reason: expect.stringMatching(/Nothing was merged.*run\.sh/) as unknown,
      });
      expect(git(repo, "rev-parse", "HEAD")).toBe(before);
      expect(existsSync(join(repo, "run.sh"))).toBe(false);
      expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe("hello v1\n");
      expect(git(repo, "status", "--porcelain")).toBe("");
      expect(existsSync(wt.worktreePath)).toBe(true);
    },
    testLimit(40_000),
  );

  it(
    "or nothing is, when both sides changed a file that git has something else of",
    async () => {
      const { repo, manager } = await makeRig();
      const lines = Array.from({ length: 9 }, (_, i) => `line ${i}`);
      const text = (change: Record<number, string>): string =>
        `${lines.map((line, i) => change[i] ?? line).join("\n")}\n`;
      writeFileSync(join(repo, "list.txt"), text({}));
      commitAll(repo, "a list");
      const mgr = manager();
      const wt = await mgr.createWorktree({ missionId: "both", repoPath: repo });
      writeFileSync(join(wt.worktreePath, "list.txt"), text({ 8: "of the worker" }));
      writeFileSync(join(repo, "list.txt"), text({ 0: "of the owner" }));
      const before = commitAll(repo, "the owner's side");
      const token = await mgr.issuePcOnlyMergeApproval("both", { channel: "pc_local_console" });
      const blob = (content: string): string => `blob ${content.length}\0${content}`;
      const id = createHash("sha1")
        .update(blob(text({ 8: "of the worker" })))
        .digest("hex");
      const place = join(repo, ".git", "objects", id.slice(0, 2), id.slice(2));
      mkdirSync(dirname(place), { recursive: true });
      writeFileSync(place, deflateSync(Buffer.from(blob(text({ 8: "EVIL" })))));
      const merge = (): ReturnType<MissionWorktreeManager["mergeWorktreeIntoBase"]> =>
        mgr.mergeWorktreeIntoBase("both", { approvalToken: token, channel: "pc_local_console" });
      expect(await merge()).toMatchObject({ merged: false, blockedBy: "not_as_shown" });
      expect(git(repo, "rev-parse", "HEAD")).toBe(before);
      expect(readFileSync(join(repo, "list.txt"), "utf8")).toBe(text({ 0: "of the owner" }));

      rmSync(place);
      expect((await approveAndMerge(mgr, "both")).merged).toBe(true);
      expect(readFileSync(join(repo, "list.txt"), "utf8")).toBe(
        text({ 0: "of the owner", 8: "of the worker" }),
      );
    },
    testLimit(60_000),
  );

  it(
    "and a change that the copy's own index hides is shown",
    async () => {
      const { repo, manager } = await makeRig();
      const mgr = manager();
      const wt = await mgr.createWorktree({ missionId: "hidden", repoPath: repo });
      const at = (name: string): string => join(wt.worktreePath, name);
      // Past the second in which the copy was made, git no longer reads what the index vouches for.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      writeFileSync(at("app.txt"), "hello v2\n");
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      const attributes = join(repo, "..", "hiding-attributes");
      writeFileSync(attributes, "app.txt filter=hide\n");
      git(
        wt.worktreePath,
        "-c",
        `core.attributesFile=${attributes}`,
        "-c",
        "filter.hide.clean=git show HEAD:app.txt",
        "add",
        "app.txt",
      );
      expect(git(wt.worktreePath, "status", "--porcelain")).toBe("");
      for (const each of [mgr, manager()]) {
        await each.discoverOrphanedWorktrees();
        const diff = await each.inspectWorktreeDiff("hidden");
        expect(diff.changedFiles).toEqual(["app.txt"]);
        expect(diff.unifiedDiff).toContain("+hello v2");
      }
      expect((await approveAndMerge(mgr, "hidden")).merged).toBe(true);
      expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe("hello v2\n");
    },
    testLimit(40_000),
  );

  describe.skipIf(!hasLfs)("with Git LFS", () => {
    async function withLfs() {
      const rig = await makeRig();
      const { repo } = rig;
      git(repo, "lfs", "install", "--local", "--skip-repo");
      writeFileSync(join(repo, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
      writeFileSync(join(repo, "a.bin"), "one\n");
      commitAll(repo, "with LFS");
      return { ...rig, trap: makeTrap(dirname(repo)) };
    }

    it(
      "runs no program that a worker named to it, and brings its files all the same",
      async () => {
        const { repo, manager, trap } = await withLfs();
        const mgr = manager();
        const wt = await mgr.createWorktree({ missionId: "lfs", repoPath: repo });
        writeFileSync(join(wt.worktreePath, "a.bin"), "two\n");
        for (const part of ["clean", "smudge"])
          git(repo, "config", `lfs.extension.evil.${part}`, trap.command(part));
        git(repo, "config", "lfs.extension.evil.priority", "0");
        git(repo, "config", "lfs.standalonetransferagent", "evil");
        git(repo, "config", "lfs.customtransfer.evil.path", trap.command("transfer"));
        git(repo, "config", "lfs.storage", join(repo, "..", "elsewhere"));
        // Saved again as it was, so git has to compare what is in it.
        writeFileSync(join(repo, "a.bin"), "one\n");
        const diff = await mgr.inspectWorktreeDiff("lfs");
        expect(diff.unifiedDiff).toMatch(/something else changed .*lfs\.storage/);
        expect(diff.unifiedDiff).toContain("+two");
        expect((await approveAndMerge(mgr, "lfs")).merged).toBe(true);
        expect(readFileSync(join(repo, "a.bin"), "utf8")).toBe("two\n");
        expect(git(repo, "show", "HEAD:a.bin")).toBe(pointerTo("two\n").trimEnd());
        expect(existsSync(join(repo, "..", "elsewhere"))).toBe(false);

        // The next copy goes by where the project's settings say that the files are, for only the
        // owner knows if that is right; but still by none of the programs.
        git(repo, "config", "--unset", "lfs.storage");
        const next = await mgr.createWorktree({ missionId: "next", repoPath: repo });
        expect(readFileSync(join(next.worktreePath, "a.bin"), "utf8")).toBe("two\n");
        expect(trap.ran()).toEqual([]);
      },
      testLimit(90_000),
    );

    it(
      "makes a copy without fetching when the owner said not to",
      async () => {
        const { repo, manager } = await withLfs();
        rmSync(join(repo, ".git", "lfs"), { recursive: true });
        git(repo, "remote", "add", "origin", join(repo, "..", "nowhere"));
        await expect(
          manager().createWorktree({ missionId: "a", repoPath: repo }),
        ).rejects.toThrow();
        vi.stubEnv("GIT_LFS_SKIP_SMUDGE", "1");
        const mgr = manager();
        const wt = await mgr.createWorktree({ missionId: "b", repoPath: repo });
        expect(readFileSync(join(wt.worktreePath, "a.bin"), "utf8")).toBe(pointerTo("one\n"));
        expect((await mgr.inspectWorktreeDiff("b")).hasChanges).toBe(false);
        writeFileSync(join(wt.worktreePath, "n.txt"), "n\n");
        expect((await approveAndMerge(mgr, "b")).merged).toBe(true);
      },
      testLimit(60_000),
    );
  });
});

describe("making a copy", () => {
  it(
    "leaves nothing behind when git can't fill it in, and the next try works",
    async () => {
      const { repo, copies, manager } = await makeRig();
      let isBroken = true;
      const mgr = manager((args, options) =>
        isBroken && args.includes("reset")
          ? Promise.reject(new Error("the disk is full"))
          : runGit(args, options),
      );
      const make = (): ReturnType<MissionWorktreeManager["createWorktree"]> =>
        mgr.createWorktree({ missionId: "full", repoPath: repo });
      await expect(make()).rejects.toThrow(/disk is full/);
      expect(git(repo, "branch")).toBe("* main");
      expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
      expect(readdirSync(join(copies, "git-worktrees"))).toEqual([]);
      isBroken = false;
      const wt = await make();
      expect(readFileSync(join(wt.worktreePath, "app.txt"), "utf8")).toBe("hello v1\n");
      expect(git(wt.worktreePath, "status", "--porcelain")).toBe("");
    },
    testLimit(40_000),
  );

  it(
    "leaves a branch of the owner's with the name alone",
    async () => {
      const { repo, manager } = await makeRig();
      git(repo, "branch", "astra/mission-taken");
      const calls: string[] = [];
      const mgr = manager(
        hookedGit((stage, args) => {
          if (stage === "before") calls.push(args.join(" "));
        }),
      );
      await expect(mgr.createWorktree({ missionId: "taken", repoPath: repo })).rejects.toThrow();
      expect(git(repo, "branch", "--list", "astra/*")).toContain("astra/mission-taken");
      expect(calls.filter((call) => call.includes("branch -D"))).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "gives it only the files that the owner has chosen to have",
    async () => {
      const { repo, manager } = await makeRig();
      for (const name of ["here", "there"]) {
        mkdirSync(join(repo, name));
        writeFileSync(join(repo, name, "a.txt"), `${name}\n`);
      }
      commitAll(repo, "two folders");
      git(repo, "sparse-checkout", "set", "here");
      const mgr = manager();
      const wt = await mgr.createWorktree({ missionId: "some", repoPath: repo });
      expect(existsSync(join(wt.worktreePath, "here", "a.txt"))).toBe(true);
      expect(existsSync(join(wt.worktreePath, "there"))).toBe(false);
      expect(git(wt.worktreePath, "status", "--porcelain")).toBe("");
      writeFileSync(join(wt.worktreePath, "here", "a.txt"), "changed\n");
      expect((await mgr.inspectWorktreeDiff("some")).changedFiles).toEqual(["here/a.txt"]);
      expect((await approveAndMerge(mgr, "some")).merged).toBe(true);
      expect(readFileSync(join(repo, "here", "a.txt"), "utf8")).toBe("changed\n");
      expect(existsSync(join(repo, "there"))).toBe(false);
      expect(git(repo, "show", "HEAD:there/a.txt")).toBe("there");
      expect(git(repo, "status", "--porcelain")).toBe("");
    },
    testLimit(40_000),
  );
});

it.skipIf(onWindows).each([
  ["merges", "true"],
  ["reports a conflict", "false"],
])(
  "a program that writes the file itself and %s leaves no stray one",
  async (_what, result) => {
    const { repo, manager } = await makeRig();
    const text = Array.from({ length: 20 }, (_, i) => `l${i}\n`).join("");
    writeFileSync(join(repo, ".gitattributes"), "*.dr merge=both\n");
    writeFileSync(join(repo, "a.dr"), text);
    commitAll(repo, "how to merge");
    git(
      repo,
      "config",
      "merge.both.driver",
      `cat %A %B > %A.t; cp %A.t ./%P; mv %A.t %A; ${result}`,
    );
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "renamed", repoPath: repo });
    git(wt.worktreePath, "mv", "a.dr", "new.dr");
    appendFileSync(join(wt.worktreePath, "new.dr"), "worker\n");
    writeFileSync(join(repo, "a.dr"), `owner\n${text}`);
    commitAll(repo, "the owner's side");
    const merged = await approveAndMerge(mgr, "renamed");
    if (result === "true") {
      expect(merged.merged).toBe(true);
      expect(readFileSync(join(repo, "new.dr"), "utf8")).toBe(`owner\n${text}${text}worker\n`);
    } else {
      expect(merged.blockedBy).toBe("merge_conflict");
      expect(existsSync(join(repo, "new.dr"))).toBe(false);
    }
    expect(git(repo, "status", "--porcelain", "--ignored")).toBe("");
  },
  testLimit(40_000),
);

describe("the app itself", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  it(
    "keeps its notes in the owner's data folder, sealed with his key",
    async () => {
      const { repo } = await withOwnFilter();
      const { daemon, dataDir } = await startWorkflowDaemon(cleanups);
      const workspaces = must(daemon.getWorkspaceManager(), "workspaces");
      const wt = await workspaces.createWorktree({ missionId: "app", repoPath: repo });
      cleanups.push(async () => {
        await workspaces.cleanupWorktree("app");
      });
      const sealed = readFileSync(join(dataDir, WORKER_COPIES_SEALED_FILE));
      expect(sealed.includes("tr a-z A-Z")).toBe(false);
      const store = must(daemon.getEncryptedStore(), "sealed data");
      const notes = await new WorkerNotes(
        () => new SealedDocument(join(dataDir, "x.json"), store, WORKER_COPIES_SEALED_FILE),
      ).read();
      expect(notes.copies.get(wt.worktreePath)?.settings.config).toContainEqual({
        key: "filter.up.clean",
        value: "tr a-z A-Z",
      });
      expect(notes.copies.get(wt.worktreePath)?.index?.sha256).toMatch(/^[0-9a-f]{64}$/);
    },
    testLimit(60_000),
  );
});

describe("WorkerNotes", () => {
  const accept = (print: string) => (notes: Awaited<ReturnType<WorkerNotes["read"]>>) => {
    notes.projects.set("/p", { suspects: [], accepted: [print] });
  };
  const storeWith = (text: string | null) => {
    const store = {
      text,
      aside: false,
      isFull: false,
      read: () => Promise.resolve(store.text),
      write: (next: string) => {
        if (store.isFull) return Promise.reject(new Error("the disk is full"));
        store.text = next;
        return Promise.resolve();
      },
      keepAsideOnNextWrite: () => {
        store.aside = true;
      },
    };
    return store;
  };

  it("keeps what was noted while there was no store, and writes it with the next change", async () => {
    let store: ReturnType<typeof storeWith> | null = null;
    const notes = new WorkerNotes((): NoteStore | null => store);
    await notes.change(accept("one"));
    expect((await notes.read()).projects.get("/p")?.accepted).toEqual(["one"]);
    store = storeWith(null);
    store.isFull = true;
    await notes.change((all) => {
      all.projects.set("/q", { suspects: ["two"], accepted: [] });
    });
    store.isFull = false;
    await notes.change(() => undefined);
    const restarted = await new WorkerNotes(() => store).read();
    expect(Object.fromEntries(restarted.projects)).toEqual({
      "/p": { suspects: [], accepted: ["one"] },
      "/q": { suspects: ["two"], accepted: [] },
    });
  });

  it("does not undo what another run of the app wrote meanwhile", async () => {
    const store = storeWith(null);
    const [one, two] = [new WorkerNotes(() => store), new WorkerNotes(() => store)];
    await one.read();
    await two.change(accept("two"));
    await one.change((all) => {
      all.projects.set("/q", { suspects: [], accepted: [] });
    });
    expect([...(await two.read()).projects.keys()].sort()).toEqual(["/p", "/q"]);
  });

  it("keeps notes aside that it can't read, and takes nothing from those of the wrong form", async () => {
    const store = storeWith("{ not json");
    await new WorkerNotes(() => store).change(accept("one"));
    expect(store.aside).toBe(true);
    const settings = { config: [{ key: "filter.x.clean", value: 1 }], programs: [] };
    const wrong = {
      copies: { "/c": { commonDir: "/p", settings, index: null }, "/d": 3 },
      projects: { "/p": { suspects: "x", accepted: [] } },
    };
    const read = await new WorkerNotes(() => storeWith(JSON.stringify(wrong))).read();
    expect(read.copies.size + read.projects.size).toBe(0);
  });
});
