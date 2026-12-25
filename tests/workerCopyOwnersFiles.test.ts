import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MissionWorktreeManager } from "../src/core/missionWorktree.ts";
import { runGit } from "../src/core/worktreeGit.ts";
import { gitPath, type ChangedEntry } from "../src/core/worktreeListing.ts";
import { ownersFilesInTheWay } from "../src/core/worktreeMerging.ts";
import { testLimit } from "./helpers/testLimit.ts";
import {
  approveAndMerge,
  commitAll,
  git,
  hookedGit,
  makeRig,
  onWindows,
  removeRigs,
} from "./helpers/workerCopyRig.ts";

/**
 * A merge never changes or deletes a file of the owner's that his last commit doesn't have. The
 * merge is refused, names the files, and leaves the folder as it was.
 */

afterEach(removeRigs);

/** Everything in a folder but git's own, with what it holds. */
function contentOf(root: string, folder = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(join(root, folder))) {
    if (name === ".git") continue;
    const path = folder ? `${folder}/${name}` : name;
    const st = lstatSync(join(root, path));
    if (st.isDirectory()) {
      out[path] = "(folder)";
      Object.assign(out, contentOf(root, path));
    } else {
      out[path] = st.isSymbolicLink()
        ? `-> ${readlinkSync(join(root, path))}`
        : readFileSync(join(root, path), "utf8");
    }
  }
  return out;
}

function put(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** How the base branch stands when the owner merges. */
const BASES = [
  ["where the worker started", (): void => undefined],
  [
    "moved on",
    (repo: string): void => {
      put(repo, "elsewhere.txt", "the owner went on\n");
      git(repo, "add", "elsewhere.txt");
      git(repo, "commit", "-qm", "went on");
    },
  ],
] as const;

interface Clash {
  what: string;
  /** What the project's .gitignore has. */
  ignored: string;
  owners(repo: string): void;
  workers(copy: string): void;
  named: string[];
}

const CLASHES: Clash[] = [
  {
    what: "an ignored file",
    ignored: ".env",
    owners: (repo) => put(repo, ".env", "KEY=the only copy\n"),
    workers: (copy) => {
      put(copy, ".env", "KEY=changeme\n");
      git(copy, "add", "-f", ".env");
      git(copy, "commit", "-qm", "env");
    },
    named: [".env"],
  },
  {
    what: "an ignored file that the worker stopped ignoring",
    ignored: "conf/local.json",
    owners: (repo) => put(repo, "conf/local.json", "{}\n"),
    workers: (copy) => {
      put(copy, ".gitignore", "\n");
      put(copy, "conf/local.json", '{"mine": true}\n');
    },
    named: ["conf/local.json"],
  },
  {
    what: "an ignored file where the worker made a folder",
    ignored: "cache",
    owners: (repo) => put(repo, "cache", "the owner's\n"),
    workers: (copy) => {
      put(copy, "cache/deep/a.txt", "a\n");
      git(copy, "add", "-f", "cache");
    },
    named: ["cache"],
  },
  {
    what: "an ignored folder where the worker made a file",
    ignored: "cache",
    owners: (repo) => {
      put(repo, "cache/deep/a.txt", "a\n");
      put(repo, "cache/b.txt", "b\n");
    },
    workers: (copy) => {
      put(copy, "cache", "a file\n");
      git(copy, "add", "-f", "cache");
    },
    named: ["cache/b.txt", "cache/deep/a.txt"],
  },
  ...(onWindows
    ? []
    : ([
        {
          what: "an ignored link to a folder, which the worker's file would go through",
          ignored: "data",
          owners: (repo) => {
            mkdirSync(join(repo, "..", "disk"));
            writeFileSync(join(repo, "..", "disk", "x.txt"), "the owner's\n");
            symlinkSync(join("..", "disk"), join(repo, "data"));
          },
          workers: (copy) => {
            put(copy, "data/x.txt", "the worker's\n");
            git(copy, "add", "-f", "data");
          },
          named: ["data"],
        },
        {
          what: "an ignored link that leads nowhere",
          ignored: "data",
          owners: (repo) => symlinkSync("unplugged", join(repo, "data")),
          workers: (copy) => {
            put(copy, "data", "the worker's\n");
            git(copy, "add", "-f", "data");
          },
          named: ["data"],
        },
      ] satisfies Clash[])),
];

describe("a file of the owner's where a merge would write", () => {
  const rows = CLASHES.flatMap((clash) =>
    BASES.map(([base, moveBase]) => ({ ...clash, base, moveBase })),
  );
  it.each(rows.map((row) => [row.what, row.base, row] as const))(
    "%s is left alone, with the base branch %s",
    async (_what, _base, { ignored, owners, workers, moveBase, named }) => {
      const { repo, manager } = await makeRig();
      put(repo, ".gitignore", `${ignored}\n`);
      commitAll(repo, "ignore");
      owners(repo);
      expect(git(repo, "status", "--porcelain")).toBe("");
      const mgr = manager();
      const wt = await mgr.createWorktree({ missionId: "clash", repoPath: repo });
      put(wt.worktreePath, "work.txt", "work\n");
      workers(wt.worktreePath);
      moveBase(repo);
      const before = { files: contentOf(repo), head: git(repo, "rev-parse", "HEAD") };

      const refused = await approveAndMerge(mgr, "clash");
      expect(refused).toMatchObject({ merged: false, blockedBy: "owner_files_in_the_way" });
      expect(refused.reason).toMatch(/^Nothing was merged/);
      for (const file of named) expect(refused.reason).toContain(file);
      expect({ files: contentOf(repo), head: git(repo, "rev-parse", "HEAD") }).toEqual(before);
      expect(git(repo, "status", "--porcelain")).toBe("");
      expect(existsSync(join(wt.worktreePath, "work.txt"))).toBe(true);

      // Moved out of the way, the same copy is merged.
      renameSync(join(repo, ignored), join(repo, "..", "moved-away"));
      expect(await approveAndMerge(mgr, "clash")).toMatchObject({ merged: true });
      expect(readFileSync(join(repo, "work.txt"), "utf8")).toBe("work\n");
      expect(lstatSync(join(repo, "..", "moved-away")).isDirectory()).toBe(named.length > 1);
    },
    testLimit(40_000),
  );

  /** A submodule of which the owner's folder has no repository, but files of his. */
  function plantSubmodule(repo: string): void {
    const commit = git(repo, "rev-parse", "HEAD");
    put(repo, "libs/one.txt", "one\n");
    git(repo, "add", "libs");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${commit},libs/sub`);
    git(repo, "commit", "-qm", "a submodule");
    mkdirSync(join(repo, "libs", "sub", "deep"), { recursive: true });
  }
  const REPLACED: Array<[string, (copy: string) => void]> = [
    [
      "a file in its place",
      (copy) => {
        rmSync(join(copy, "libs", "sub"), { recursive: true });
        put(copy, "libs/sub", "a file\n");
      },
    ],
    [
      "a file in place of the folder around it",
      (copy) => {
        rmSync(join(copy, "libs"), { recursive: true });
        put(copy, "libs", "a file\n");
      },
    ],
    ...(onWindows
      ? []
      : ([
          [
            "a link in its place",
            (copy) => {
              rmSync(join(copy, "libs", "sub"), { recursive: true });
              symlinkSync("one.txt", join(copy, "libs", "sub"));
            },
          ],
        ] satisfies Array<[string, (copy: string) => void]>)),
  ];
  const replacements = REPLACED.flatMap(([what, replace]) =>
    BASES.map(([base, moveBase]) => [what, base, replace, moveBase] as const),
  );

  it.each(replacements)(
    "is left alone in a submodule's folder when the worker made %s, with the base branch %s",
    async (_what, _base, replace, moveBase) => {
      const { repo, manager } = await makeRig();
      plantSubmodule(repo);
      put(repo, "libs/sub/.env", "KEY=the only copy\n");
      put(repo, "libs/sub/deep/draft.txt", "draft\n");
      expect(git(repo, "status", "--porcelain")).toBe("");
      const mgr = manager();
      const wt = await mgr.createWorktree({ missionId: "sub", repoPath: repo });
      replace(wt.worktreePath);
      put(wt.worktreePath, "work.txt", "work\n");
      moveBase(repo);
      const before = { files: contentOf(repo), head: git(repo, "rev-parse", "HEAD") };
      expect(await approveAndMerge(mgr, "sub")).toMatchObject({
        merged: false,
        blockedBy: "owner_files_in_the_way",
        reason: expect.stringContaining("libs/sub/.env, libs/sub/deep/draft.txt") as unknown,
      });
      expect({ files: contentOf(repo), head: git(repo, "rev-parse", "HEAD") }).toEqual(before);

      rmSync(join(repo, "libs", "sub", ".env"));
      rmSync(join(repo, "libs", "sub", "deep", "draft.txt"));
      expect(await approveAndMerge(mgr, "sub")).toMatchObject({ merged: true });
      expect(existsSync(join(repo, "work.txt"))).toBe(true);
      expect(git(repo, "status", "--porcelain")).toBe("");
    },
    testLimit(40_000),
  );

  it.each(REPLACED)(
    "is left alone when it came into a submodule's folder at the last moment: %s",
    async (_what, replace) => {
      const { repo, manager } = await makeRig();
      plantSubmodule(repo);
      let looks = 0;
      let when = "";
      const lost: unknown[] = [];
      const mgr = manager(
        hookedGit((stage, args, cwd) => {
          if (stage !== "before" || cwd !== repo) return;
          if (args.includes("--symbolic-full-name")) looks += 1;
          const isNow = when === "after the check" ? looks === 2 : args.includes("--ff-only");
          if (!isNow) return;
          looks = 0;
          try {
            put(repo, "libs/sub/.env", "KEY=the only copy\n");
          } catch (error) {
            // The program that writes it is told so, and nothing is lost without a word.
            lost.push(error);
          }
        }),
      );
      const wt = await mgr.createWorktree({ missionId: "late", repoPath: repo });
      replace(wt.worktreePath);
      const before = contentOf(repo);
      looks = 0;
      when = "after the check";
      expect(await approveAndMerge(mgr, "late")).toMatchObject({
        blockedBy: "owner_files_in_the_way",
        reason: expect.stringContaining("libs/sub/.env") as unknown,
      });
      expect(contentOf(repo)).toEqual({ ...before, "libs/sub/.env": "KEY=the only copy\n" });
      expect(lost).toEqual([]);

      rmSync(join(repo, "libs", "sub", ".env"));
      when = "as git starts";
      expect(await approveAndMerge(mgr, "late")).toMatchObject({ merged: true });
      expect(lost).toHaveLength(1);
      expect(git(repo, "status", "--porcelain")).toBe("");
    },
    testLimit(40_000),
  );

  it("gives a submodule's empty folder back when git does not merge after all", async () => {
    const { repo, manager } = await makeRig();
    plantSubmodule(repo);
    const mgr = manager((args, options) =>
      args.includes("--ff-only")
        ? Promise.reject(new Error("fatal: Unable to create '.git/index.lock': File exists."))
        : runGit(args, options),
    );
    const wt = await mgr.createWorktree({ missionId: "back", repoPath: repo });
    rmSync(join(wt.worktreePath, "libs", "sub"), { recursive: true });
    put(wt.worktreePath, "libs/sub", "a file\n");
    const before = contentOf(repo);
    expect(await approveAndMerge(mgr, "back")).toMatchObject({ blockedBy: "git_error" });
    expect(contentOf(repo)).toEqual(before);
    expect(git(repo, "status", "--porcelain")).toBe("");
  }, testLimit(30_000));

  it("is not touched by a second worker after a first one was merged", async () => {
    const { repo, manager } = await makeRig();
    put(repo, ".gitignore", "local.settings.json\n");
    commitAll(repo, "ignore");
    put(repo, "local.settings.json", '{"key": "the only copy"}\n');
    const mgr = manager();
    const first = await mgr.createWorktree({ missionId: "first", repoPath: repo });
    const second = await mgr.createWorktree({ missionId: "second", repoPath: repo });
    put(first.worktreePath, "first.txt", "first\n");
    put(second.worktreePath, "local.settings.json", "{}\n");
    git(second.worktreePath, "add", "-f", "local.settings.json");
    expect(await approveAndMerge(mgr, "first")).toMatchObject({ merged: true });
    expect(await approveAndMerge(mgr, "second")).toMatchObject({
      blockedBy: "owner_files_in_the_way",
      reason: expect.stringContaining("local.settings.json") as unknown,
    });
    expect(readFileSync(join(repo, "local.settings.json"), "utf8")).toContain("the only copy");
    expect(existsSync(join(repo, "first.txt"))).toBe(true);
  }, testLimit(40_000));

  it.each(["--assume-unchanged", "--skip-worktree"])(
    "is safe too when git was told to say nothing of its changes: %s",
    async (flag) => {
      const { repo, manager } = await makeRig();
      put(repo, "conf.json", "{}\n");
      commitAll(repo, "conf");
      git(repo, "update-index", flag, "conf.json");
      put(repo, "conf.json", '{"key": "the only copy"}\n');
      const mgr = manager();
      const wt = await mgr.createWorktree({ missionId: "quiet", repoPath: repo });
      put(wt.worktreePath, "conf.json", '{"port": 1}\n');
      put(wt.worktreePath, "work.txt", "work\n");
      expect(await approveAndMerge(mgr, "quiet")).toMatchObject({
        blockedBy: "owner_files_in_the_way",
        reason: expect.stringContaining("conf.json") as unknown,
      });
      expect(readFileSync(join(repo, "conf.json"), "utf8")).toContain("the only copy");
      expect(existsSync(join(repo, "work.txt"))).toBe(false);
    },
    testLimit(30_000),
  );

  it("does not stop a merge that leaves it alone", async () => {
    const { repo, manager } = await makeRig();
    put(repo, ".gitignore", ".env\nbuild/\n");
    put(repo, "src/a.txt", "a\n");
    put(repo, "old", "a file\n");
    put(repo, "lib/one.txt", "one\n");
    commitAll(repo, "more");
    put(repo, ".env", "KEY=1\n");
    put(repo, "src/build/out.txt", "built\n");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "beside", repoPath: repo });
    const copy = wt.worktreePath;
    // Beside it, in the same folder, and where git kept something else before.
    put(copy, "src/b.txt", "b\n");
    rmSync(join(copy, "old"));
    put(copy, "old/now/a-folder.txt", "folder\n");
    rmSync(join(copy, "lib"), { recursive: true });
    put(copy, "lib", "now a file\n");
    expect(await approveAndMerge(mgr, "beside")).toMatchObject({ merged: true });
    expect(contentOf(repo)).toMatchObject({
      ".env": "KEY=1\n",
      "src/build/out.txt": "built\n",
      "src/b.txt": "b\n",
      "old/now/a-folder.txt": "folder\n",
      lib: "now a file\n",
    });
    expect(git(repo, "status", "--porcelain")).toBe("");
  }, testLimit(30_000));

  it.skipIf(onWindows)("does not stop a merge that makes a real folder of a link to one", async () => {
    const { repo, manager } = await makeRig();
    put(repo, "real/x.txt", "x\n");
    put(repo, "real/deep/y.txt", "y\n");
    symlinkSync("real", join(repo, "data"));
    commitAll(repo, "a link");
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "link", repoPath: repo });
    rmSync(join(wt.worktreePath, "data"));
    put(wt.worktreePath, "data/x.txt", "a copy\n");
    put(wt.worktreePath, "data/deep/y.txt", "a copy\n");
    expect(await approveAndMerge(mgr, "link")).toMatchObject({ merged: true });
    // What the link led to is as it was.
    expect(contentOf(repo)).toMatchObject({
      "real/x.txt": "x\n",
      "real/deep/y.txt": "y\n",
      "data/x.txt": "a copy\n",
      "data/deep/y.txt": "a copy\n",
    });
    expect(git(repo, "status", "--porcelain")).toBe("");
  }, testLimit(30_000));
});

describe("something that happens in the owner's folder during a merge", () => {
  /** A manager whose last step, the one into the owner's folder, is preceded by `then`. */
  async function rigWith(
    then: (repo: string, attempt: number) => void,
  ): Promise<{ repo: string; mgr: MissionWorktreeManager }> {
    const { repo, manager } = await makeRig();
    let attempts = 0;
    const mgr = manager(
      hookedGit((stage, args) => {
        if (stage === "before" && args.includes("--ff-only")) then(repo, (attempts += 1));
      }),
    );
    return { repo, mgr };
  }

  it.each(BASES)("a file that comes up after the check is kept, with the base branch %s", async (_base, moveBase) => {
    // Enough of them that git's list of them is long.
    const same = Array.from({ length: 40 }, (_, i) => `same/a file with a longer name ${i}.txt`);
    const { repo, mgr } = await rigWith((folder) => {
      put(folder, ".env", "KEY=the only copy\n");
      for (const file of same) put(folder, file, "same\n");
    });
    put(repo, ".gitignore", ".env\n");
    commitAll(repo, "ignore");
    const wt = await mgr.createWorktree({ missionId: "late", repoPath: repo });
    put(wt.worktreePath, ".env", "KEY=changeme\n");
    put(wt.worktreePath, "app.txt", "hello v2\n");
    // The very same content is no reason to take the owner's file away either.
    for (const file of same) put(wt.worktreePath, file, "same\n");
    git(wt.worktreePath, "add", "-f", ".env");
    moveBase(repo);
    const head = git(repo, "rev-parse", "HEAD");
    expect(await approveAndMerge(mgr, "late")).toMatchObject({
      merged: false,
      blockedBy: "owner_files_in_the_way",
      reason: expect.stringMatching(/\.env, same\/a file/) as unknown,
    });
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("KEY=the only copy\n");
    for (const file of same) expect(readFileSync(join(repo, file), "utf8")).toBe("same\n");
    expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe("hello v1\n");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  }, testLimit(30_000));

  it("a commit of the owner's is merged with, not lost", async () => {
    const { repo, mgr } = await rigWith((folder, attempt) => {
      if (attempt > 1) return;
      put(folder, "owners.txt", "just now\n");
      git(folder, "add", "owners.txt");
      git(folder, "commit", "-qm", "just now");
    });
    const wt = await mgr.createWorktree({ missionId: "commit", repoPath: repo });
    put(wt.worktreePath, "work.txt", "work\n");
    expect(await approveAndMerge(mgr, "commit")).toMatchObject({ merged: true });
    expect(contentOf(repo)).toMatchObject({ "owners.txt": "just now\n", "work.txt": "work\n" });
    expect(git(repo, "status", "--porcelain")).toBe("");
  }, testLimit(30_000));

  it("a switch to another branch is noticed, and that one gets nothing", async () => {
    const { repo, manager } = await makeRig();
    // On an older commit, a step forward to the merge would be one for this branch too.
    git(repo, "branch", "other");
    let looks = 0;
    const mgr = manager(
      hookedGit((stage, args, cwd) => {
        // The second look at where the folder is comes last, right before the merge is made.
        if (stage !== "before" || cwd !== repo || !args.includes("--symbolic-full-name")) return;
        looks += 1;
        if (looks === 2) git(repo, "checkout", "-q", "other");
      }),
    );
    const wt = await mgr.createWorktree({ missionId: "switch", repoPath: repo });
    put(wt.worktreePath, "work.txt", "work\n");
    expect(await approveAndMerge(mgr, "switch")).toMatchObject({
      merged: false,
      blockedBy: "git_error",
      reason: expect.stringMatching(/You switched .* to "other"/) as unknown,
    });
    expect(git(repo, "rev-parse", "main")).toBe(git(repo, "rev-parse", "other"));
    expect(existsSync(join(repo, "work.txt"))).toBe(false);
    git(repo, "checkout", "-q", "main");
    expect(await approveAndMerge(mgr, "switch")).toMatchObject({ merged: true });
    expect(existsSync(join(repo, "work.txt"))).toBe(true);
  }, testLimit(30_000));

  it("a merge that git could write only half of is taken back, but nothing of the owner's", async () => {
    const { repo, manager } = await makeRig();
    put(repo, "gone.txt", "to be removed\n");
    put(repo, "edited.txt", "one\n");
    commitAll(repo, "more");
    let stop = true;
    const mgr = manager(async (args, options) => {
      if (stop && args.includes("--ff-only")) {
        // As far as git got, and one file the owner saved at that very moment.
        put(repo, "app.txt", "hello v2\n");
        put(repo, "new/deep/file.txt", "new\n");
        rmSync(join(repo, "gone.txt"));
        put(repo, "edited.txt", "the owner's edit\n");
        throw new Error("error: unable to write file z.txt: No space left on device");
      }
      return runGit(args, options);
    });
    const wt = await mgr.createWorktree({ missionId: "half", repoPath: repo });
    put(wt.worktreePath, "app.txt", "hello v2\n");
    put(wt.worktreePath, "new/deep/file.txt", "new\n");
    put(wt.worktreePath, "edited.txt", "two\n");
    put(wt.worktreePath, "z.txt", "z\n");
    rmSync(join(wt.worktreePath, "gone.txt"));
    const refused = await approveAndMerge(mgr, "half");
    expect(refused).toMatchObject({ merged: false, blockedBy: "git_error" });
    expect(refused.reason).toMatch(/No space left on device.*not as they were: edited\.txt/s);
    expect(contentOf(repo)).toMatchObject({
      "app.txt": "hello v1\n",
      "gone.txt": "to be removed\n",
      "edited.txt": "the owner's edit\n",
    });
    expect(existsSync(join(repo, "new"))).toBe(false);

    stop = false;
    git(repo, "checkout", "-q", "--", "edited.txt");
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(await approveAndMerge(mgr, "half")).toMatchObject({ merged: true });
    expect(contentOf(repo)).toMatchObject({ "z.txt": "z\n", "new/deep/file.txt": "new\n" });
  }, testLimit(30_000));
});

describe("ownersFilesInTheWay", () => {
  const change = (
    status: string,
    path: string,
    newMode = "100644",
    oldMode = "100644",
  ): ChangedEntry => ({
    status,
    path: gitPath(path),
    oldMode: status === "A" ? "000000" : oldMode,
    newMode: status === "D" ? "000000" : newMode,
    oldObject: "",
    newObject: "0".repeat(40),
  });

  it("names what is really there, and nothing that git has", async () => {
    const { repo } = await makeRig();
    put(repo, "a/b/c.txt", "c\n");
    put(repo, "a/kept.txt", "kept\n");
    // Changes and removals of what git keeps are git's own business.
    expect(await ownersFilesInTheWay(repo, [change("M", "app.txt"), change("D", "a/b/c.txt")])).toEqual([]);
    expect(await ownersFilesInTheWay(repo, [change("A", "new.txt"), change("A", "a/new.txt")])).toEqual([]);
    expect(await ownersFilesInTheWay(repo, [change("A", "a/kept.txt")])).toEqual(["a/kept.txt"]);
    // A folder in place of a file, and a file in place of a folder that git has all of, or not.
    expect(await ownersFilesInTheWay(repo, [change("A", "a/kept.txt/x/y")])).toEqual(["a/kept.txt"]);
    expect(
      await ownersFilesInTheWay(repo, [change("D", "a/kept.txt"), change("A", "a/kept.txt/x/y")]),
    ).toEqual([]);
    expect(await ownersFilesInTheWay(repo, [change("A", "a"), change("D", "a/b/c.txt")])).toEqual(["a/kept.txt"]);
    // An empty folder holds nothing, and a submodule goes into the folder that is there.
    mkdirSync(join(repo, "empty", "folder"), { recursive: true });
    expect(await ownersFilesInTheWay(repo, [change("A", "empty")])).toEqual([]);
    expect(await ownersFilesInTheWay(repo, [change("A", "a", "160000")])).toEqual([]);
  });

  it("knows a file by the other name that a system without upper and lower case finds it under", async () => {
    const { repo } = await makeRig();
    put(repo, "Readme.md", "the owner's\n");
    // Such a system finds `README.md` as well; a second name for the file is the same to a program.
    if (!existsSync(join(repo, "README.md"))) linkSync(join(repo, "Readme.md"), join(repo, "README.md"));
    expect(await ownersFilesInTheWay(repo, [change("A", "README.md")])).toEqual(["README.md"]);
    // The merge renames it: what is found under the new name is what git has under the old one.
    expect(
      await ownersFilesInTheWay(repo, [change("D", "Readme.md"), change("A", "README.md")]),
    ).toEqual([]);
    // Another file under a like name is not that one.
    put(repo, "NOTES.md", "the owner's notes\n");
    if (!existsSync(join(repo, "notes.md"))) {
      put(repo, "notes.md", "others\n");
      expect(
        await ownersFilesInTheWay(repo, [change("D", "notes.md"), change("A", "NOTES.md")]),
      ).toEqual(["NOTES.md"]);
    }
  });

  it("names what is in the folder of a submodule, of which git has no more than a number", async () => {
    const { repo } = await makeRig();
    put(repo, "sub/.env", "KEY=1\n");
    put(repo, "sub/.git/config", "[core]\n");
    expect(await ownersFilesInTheWay(repo, [change("T", "sub", "100644", "160000")])).toEqual([
      "sub/.env",
      "sub/.git",
    ]);
    // Its new commit goes nowhere near them, and git leaves the folder when it is taken out.
    expect(await ownersFilesInTheWay(repo, [change("M", "sub", "160000", "160000")])).toEqual([]);
    expect(await ownersFilesInTheWay(repo, [change("D", "sub", "", "160000")])).toEqual([]);
  });

  it.skipIf(onWindows)("does not take a folder it may not read for an empty one", async () => {
    const { repo } = await makeRig();
    put(repo, "locked/file.txt", "the owner's\n");
    chmodSync(join(repo, "locked"), 0o000);
    try {
      // As root nothing is locked, and the file is named.
      const looked = ownersFilesInTheWay(repo, [change("A", "locked")]);
      if (process.getuid?.() === 0) expect(await looked).toEqual(["locked/file.txt"]);
      else await expect(looked).rejects.toThrow(/EACCES/);
    } finally {
      chmodSync(join(repo, "locked"), 0o755);
    }
  });
});
