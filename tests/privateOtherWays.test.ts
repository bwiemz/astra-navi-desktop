import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { checkToolCallExclusions } from "../src/core/permissions/exclusionCheck.ts";

/**
 * A line may mean something else than its words say at first: a name in git that is no commit, a
 * folder that was put aside, a variable that changes how a program reads its flags, a file of
 * git's own that is gone when git looks for it. Each line is judged against a private folder, and bash runs it for real, so that both sides are right: what
 * shows something private is refused or asked about, what cannot is let through.
 */

const SECRET = "PRIV-4471";
/** Long enough for a busy machine: how soon it gives up is tested elsewhere. */
const PATIENCE_MS = 60_000;

let home = "";
let made = 0;

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "astra-ways-")));
});

beforeEach(() => {
  for (const name of Object.keys(process.env))
    if (HAVE_A_SAY.test(name)) vi.stubEnv(name, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

/** Variables of her own that would have a say in what the lines do; here none is set. */
const HAVE_A_SAY = /^(?:POSIXLY_CORRECT|(?:TAR|GREP)_OPTIONS|RIPGREP_CONFIG_PATH|GIT_\w+)$/;

/** A repository with a private folder in it that git was told of, unless `ignored` is set. */
class World {
  readonly folder: string;
  private readonly rules: readonly string[];

  constructor({ rules = ["taxes/**"], ignored = false } = {}) {
    made += 1;
    this.folder = join(home, `w${made}`, "ws");
    this.rules = rules;
    this.put("app/a.ts", "// TODO\n");
    this.put("docs/guide.md", "guide\n");
    this.put("package.json", "{}\n");
    this.put("taxes/2026.txt", `${SECRET} open\n`);
    if (ignored) this.put(".gitignore", "taxes/\n");
    this.git("init", "-q", "-b", "main");
    this.git("add", ".");
    this.git("commit", "-qm", "first");
    this.put("taxes/2026.txt", `${SECRET} filed\n`);
    this.put("app/a.ts", "// TODO two\n");
    this.git("commit", "-qam", "second");
  }

  put(file: string, text: string): void {
    const path = join(this.folder, file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  }

  git(...args: string[]): string {
    return execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
      cwd: this.folder,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  }

  /** What becomes of a line: refused, asked about with the private folder named, or neither. */
  async answer(command: string): Promise<"refused" | "named" | "left"> {
    const exclusionPolicy = new ExclusionPolicy({ home, workspace: this.folder });
    exclusionPolicy.addRule({ paths: [...this.rules], urls: [], apps: [] });
    const context = { workspace: this.folder, home: join(this.folder, ".."), exclusionPolicy };
    try {
      const input = { command, why: "t" };
      const doubt = await checkToolCallExclusions("run_command", input, context, PATIENCE_MS);
      if (doubt === null) return "left";
      expect(doubt.notice, command).toMatch(/taxes/);
      return "named";
    } catch (error) {
      expect(error, command).toMatchObject({ code: "EXCLUSION_BLOCKED" });
      return "refused";
    }
  }

  /** Whether bash prints or copies the private text when it runs a line in a copy of all this. */
  reallyShows(command: string): boolean {
    const copy = mkdtempSync(join(home, "run-"));
    cpSync(this.folder, join(copy, "ws"), { recursive: true });
    const { stdout, stderr } = spawnSync("bash", ["-c", command], {
      cwd: join(copy, "ws"),
      env: { PATH: process.env["PATH"], HOME: copy, GIT_PAGER: "cat" },
      encoding: "utf8",
      input: "",
      timeout: 20_000,
    });
    rmSync(copy, { recursive: true, force: true });
    return `${stdout}${stderr}`.includes(SECRET);
  }

  async expectShown(lines: readonly string[]): Promise<void> {
    for (const line of lines) {
      expect(await this.answer(line), line).not.toBe("left");
      expect(this.reallyShows(line), line).toBe(true);
    }
  }

  async expectLeft(lines: readonly string[]): Promise<void> {
    for (const line of lines) {
      expect(await this.answer(line), line).toBe("left");
      expect(this.reallyShows(line), line).toBe(false);
    }
  }
}

const onPosix = describe.runIf(process.platform !== "win32");

// What bash prints is compared: Windows words its lines in another way.
onPosix("a name in git", () => {
  /** With the private folder under names of its own, and a history made of nothing else. */
  function named(options = {}): World {
    const world = new World(options);
    const tree = world.git("rev-parse", "HEAD:taxes");
    world.git("tag", "folder", tree);
    world.git("tag", "-am", "x", "noted", tree);
    world.git("tag", "file", "HEAD:taxes/2026.txt");
    world.git("tag", "before", "HEAD~1:taxes");
    world.git("branch", "alone", world.git("commit-tree", "-m", "x", tree));
    world.git("branch", "feature", "HEAD~1");
    return world;
  }

  it("that is the private folder or a file in it is not taken for a commit", async () => {
    const world = named();
    const tree = world.git("rev-parse", "HEAD:taxes");
    const blob = world.git("rev-parse", "HEAD:taxes/2026.txt");
    await world.expectShown([
      "git diff before folder",
      "git diff before..folder",
      `git diff before ${tree.slice(0, 10)} -- .`,
      "git diff 'noted^{tree}' before",
      "git show file",
      `git show ${blob}`,
      "git show --stat file",
      "git show HEAD file",
      "git show folder:2026.txt",
      "git cat-file -p folder:2026.txt",
      "git cat-file blob file",
      "git grep PRIV folder",
      "git archive folder | tar xO",
      "cd docs && git diff before folder",
      "git tag again HEAD:taxes; git show again:2026.txt",
    ]);
  }, 60_000);

  it("that is a history of the folder alone is not taken for one of hers", async () => {
    await named().expectShown([
      "git show alone",
      "git log -p alone",
      "git diff HEAD:app alone",
      "git show alone:2026.txt",
      "git grep PRIV alone",
      "git archive alone | tar xO",
      "git log -p '--branches=alon*'",
      "git blame alone -- 2026.txt",
    ]);
  }, 60_000);

  it("that is a commit is judged by the names of its files", async () => {
    const world = named();
    world.put("app/a.ts", "// TODO three\n");
    world.git("commit", "-qam", "third");
    const commit = world.git("rev-parse", "HEAD");
    await world.expectLeft([
      "git show HEAD",
      `git show ${commit}`,
      `git show ${commit.slice(0, 9)}:app/a.ts`,
      "git diff main~1..main",
      "git diff main~1...main -- app",
      "git diff feature -- app docs",
      "git log -p main~1..main",
      "git show main:package.json",
      "git show 'main@{0}:package.json'",
      "git archive main app | tar xO",
      "git grep TODO feature -- app",
      "git show nothing-like-this",
      "git log --oneline --all",
    ]);
  }, 60_000);

  it("is no matter where git has nothing private", async () => {
    const world = new World({ ignored: true });
    world.git("tag", "folder", "HEAD:app");
    await world.expectLeft([
      "git show folder",
      "git show HEAD:app/a.ts",
      "git diff folder HEAD:docs",
      "git log -p --all",
      "git show --tags",
    ]);
  }, 60_000);
});

onPosix("a folder the shell comes back to", () => {
  it("is the one that was put aside, from either end of the list", async () => {
    await new World().expectShown([
      "pushd docs; pushd ../app; pushd +2; grep -r PRIV .",
      "pushd docs; pushd ../app; pushd -0; grep -r PRIV .",
      "pushd docs; pushd +1; grep -r PRIV .",
      "pushd docs; pushd; grep -r PRIV .",
      "pushd docs; pushd ../app; popd +1; popd; grep -r PRIV .",
      "pushd docs; pushd ../app; popd -1; popd; grep -r PRIV .",
      "N=1; pushd docs; pushd +$N; grep -r PRIV .",
      "pushd docs; pushd nowhere; popd; grep -r PRIV .",
      "pushd docs; grep -r PRIV ~1",
      "cd docs; grep -r PRIV ~-",
    ]);
  }, 60_000);

  it("is none that holds something private", async () => {
    await new World().expectLeft([
      "pushd docs; pushd ../app; popd +1; grep -r PRIV .",
      "pushd docs; pushd ../app; pushd -1; grep -r PRIV .",
      "pushd docs; pushd ../app; popd +2; popd; grep -r PRIV .",
      "pushd docs; pushd; pushd; grep -r PRIV .",
      "pushd docs; popd -n; popd; grep -r PRIV .",
      "pushd docs; dirs -c; popd; grep -r PRIV .",
      "pushd docs; popd +5; grep -r PRIV .",
      "for i in 1 2; do pushd docs; popd; done; cd app; grep -r PRIV .",
      "cd docs; grep -r PRIV ~+",
      "pushd docs >/dev/null && ls; popd",
    ]);
  }, 60_000);
});

onPosix("what a line leaves out by name", () => {
  it("does not count where a variable changes how flags are read", async () => {
    const world = new World();
    await world.expectShown([
      "POSIXLY_CORRECT=1 grep -r PRIV . --exclude-dir=taxes",
      "export POSIXLY_CORRECT=1; grep -r PRIV . --exclude-dir=taxes",
      "GIT_LITERAL_PATHSPECS=1 git diff HEAD~1 -- . ':!taxes'; git show",
    ]);
    // How these are read differs from one version to the next, and so is not compared.
    for (const line of [
      "TAR_OPTIONS=--anchored tar cf - --exclude=taxes .",
      "GREP_OPTIONS=-x grep -r --exclude-dir=taxes PRIV .",
      "RIPGREP_CONFIG_PATH=rc rg -g '!taxes' PRIV .",
    ]) {
      expect(await world.answer(line), line).toBe("named");
    }
    vi.stubEnv("POSIXLY_CORRECT", "1");
    expect(await world.answer("grep -r PRIV . --exclude-dir=taxes")).toBe("named");
  }, 60_000);

  it("counts where none does, whatever else is set", async () => {
    await new World().expectLeft([
      "grep -r --exclude-dir=taxes PRIV .",
      "GREP_COLORS='ms=01' grep -r --exclude-dir=taxes PRIV .",
      "TAR_OPTIONS= tar cf - --exclude=taxes .",
      "LANG=C tar cf - --exclude=taxes .",
      "GIT_PAGER=cat git diff HEAD~1 -- . ':!taxes'",
      "GIT_SHA=HEAD~1; git diff $GIT_SHA -- . ':!taxes'",
      "grep -r --exclude-dir=taxes PRIV ./*",
    ]);
  }, 60_000);

  it("counts for a comparison of two folders", async () => {
    const world = new World();
    await world.expectLeft([
      "diff -r --exclude=taxes docs app",
      "diff -rN -x taxes -x .git . docs",
      "diff -r docs app",
    ]);
    expect(await world.answer("ag --ignore taxes PRIV")).toBe("left");
    expect(await world.answer("ag -u --ignore taxes PRIV")).not.toBe("left");
    await world.expectShown([
      "diff -rN -x docs . docs",
      "diff -U 3 taxes/2026.txt docs/guide.md",
      "diff --from-file=taxes/2026.txt docs/guide.md",
    ]);
  }, 60_000);
});

onPosix("what git says of its files", () => {
  it("does not count once the line did away with some of them", async () => {
    await new World().expectShown([
      "rm .git/index; git diff --cached",
      "rm -f .git/ind*; git status -v",
      "cd .git && rm index && cd .. && git diff --cached",
      "find .git -name index -delete; git diff --cached",
      "echo .git/index | xargs rm; git diff --cached",
      "echo 'ref: refs/heads/new' > .git/HEAD; git diff --cached",
    ]);
  }, 60_000);

  it("counts where the line did away with something else", async () => {
    await new World().expectLeft([
      "rm -rf dist build; git diff --cached",
      "find docs -name '*.tmp' -delete; git diff --cached",
      "rm -f docs/*.tmp && git status -v",
      "cat .git/HEAD; git diff --cached",
      "echo x > docs/new.md; git diff",
    ]);
  }, 60_000);

  it("is about an object by its path, and about a file the line wrote to", async () => {
    const world = new World();
    await world.expectShown([
      "git cat-file --batch <<< HEAD:taxes/2026.txt",
      "git rev-parse HEAD:taxes/2026.txt | git cat-file --batch",
      "echo 'contents HEAD:taxes/2026.txt' | git cat-file --batch-command",
      "git ls-tree -r HEAD | awk '{print $3}' | git cat-file --batch",
      "git cat-file --batch-all-objects --batch",
      "echo x >> t*s/2026.txt; git diff",
      "for f in */*.txt; do echo x >> $f; done; git diff",
      "xargs -a <(ls t*s/*) cat",
      "git log -p ':!*axes'",
      "git log -p ':!docs'",
    ]);
    await world.expectLeft([
      "git cat-file --batch <<< HEAD:docs/guide.md",
      "git rev-parse HEAD:docs/guide.md | git cat-file --batch",
      "git cat-file -p $(git rev-parse HEAD:docs/guide.md)",
      "git cat-file --batch-check <<< HEAD:taxes/2026.txt",
      "echo x > docs/*.md; git diff --cached",
      "xargs -a <(ls docs/*.md) cat",
      "cd docs && git diff ':!taxes'",
      "git reset -p",
    ]);
  }, 60_000);

  it("is not limited to a word that belongs to the flag in front of it", async () => {
    const world = new World();
    await world.expectShown([
      "git log -p --decorate-refs docs",
      "git log -p --decorate-refs ':!nothere'",
      "git show --word-diff-regex docs",
      "git format-patch -1 --stdout --subject-prefix docs",
    ]);
    await world.expectLeft([
      "git log -p --word-diff docs",
      "git log -p --color --decorate docs",
      "git log -p --word-diff-regex . docs",
    ]);
  }, 60_000);

  it("is asked for where a name is worked out and the folder is gone from disk", async () => {
    const world = new World();
    rmSync(join(world.folder, "taxes"), { recursive: true });
    await world.expectShown([
      'git show "HEAD:$(git ls-tree -r --name-only HEAD | grep 2026)"',
      'git show ":$(git ls-files | grep 2026)"',
      "git ls-files | xargs -I{} git show HEAD:{}",
    ]);
    // Cut short it is another flag, or none in newer versions of git.
    expect(await world.answer("git diff --no-ind docs/guide.md 't*/2026.txt'")).not.toBe("left");
    await world.expectLeft([
      'git show "HEAD:docs/$(ls docs | head -1)"',
      'cd docs && git show "HEAD:./$(ls | head -1)"',
      "git diff --no-index package.json docs/guide.md",
    ]);
  }, 60_000);

  it("goes into a repository within hers only when it is told to", async () => {
    const world = new World({ rules: ["taxes/2026.txt"] });
    world.git("rm", "-rq", "--cached", "taxes");
    world.git("commit", "-qm", "not any more");
    world.git("init", "-q", "taxes");
    world.git("-C", "taxes", "add", ".");
    world.git("-C", "taxes", "commit", "-qm", "its own");
    world.git("add", "taxes");
    world.git("commit", "-qm", "as one name");
    world.put("taxes/2026.txt", `${SECRET} again\n`);
    await world.expectShown([
      "git diff --submodule=diff",
      "git -c diff.submodule=diff diff",
      "git config diff.submodule diff; git diff",
    ]);
    await world.expectLeft(["git diff", "git diff --submodule=log", "git show"]);
  }, 60_000);

  it("is known however busy the machine is", async () => {
    const world = new World();
    const blob = world.git("rev-parse", "HEAD:taxes/2026.txt");
    const lines = Array.from({ length: 40 }, () => world.answer(`git show ${blob}`));
    expect(new Set(await Promise.all(lines))).toEqual(new Set(["named"]));
  }, 60_000);
});
