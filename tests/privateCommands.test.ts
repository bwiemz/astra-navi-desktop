import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { checkToolCallExclusions } from "../src/core/permissions/exclusionCheck.ts";

/**
 * Many everyday and less everyday command lines, each judged against a private folder: what
 * shows, copies or changes something in it is refused or put to the user with the folder's name;
 * of anything else nothing is said about it.
 */

const COMMANDS = new URL("./fixtures/private-commands.txt", import.meta.url);
/** Long enough for a busy machine: how soon it gives up is tested elsewhere. */
const PATIENCE_MS = 60_000;
const AT_ONCE = 8;

let home = "";

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "astra-commands-")));
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

function linesUnder(heading: string): string[] {
  const [, below = ""] = readFileSync(COMMANDS, "utf8").split(`\n## ${heading}\n`);
  const lines = (below.split("\n\n")[0] ?? "").split("\n").filter(Boolean);
  expect(lines.length, heading).toBeGreaterThan(20);
  return lines.map((line) => line.replace(/\\n/g, "\n").replace(/\\N/g, "\\n"));
}

/** A repository with two commits, a stash and changes; `prepare` runs before each `git add`. */
class Repository {
  readonly folder: string;

  constructor(name: string) {
    this.folder = join(home, name, "ws");
    for (const [file, text] of Object.entries({
      "app/src/a.ts": "// TODO\n",
      "app/src/b.ts": "// b\n",
      "docs/a.md": "doc\n",
      "docs/b.txt": "doc b\n",
      "build/out.js": "\n",
      "package.json": '{"name":"x","scripts":{"test":"true"}}\n',
      "README.md": "# hi\n",
    })) {
      this.put(file, text);
    }
  }

  put(file: string, text: string): void {
    const path = join(this.folder, file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  }

  putPrivate(text: string): void {
    this.put("taxes/2026.txt", `SSN ${text}\n`);
    this.put("taxes/deep/x.txt", "PRIV deep\n");
  }

  git(...args: string[]): void {
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
      cwd: this.folder,
      stdio: "ignore",
    });
  }

  /** `change` is given the number of the round, and makes what is private then. */
  history(change: (round: number) => void): void {
    this.git("init", "-q", "-b", "main");
    change(1);
    this.git("add", ".");
    this.git("commit", "-qm", "first");
    this.git("tag", "v1");
    this.git("branch", "feature");
    for (const round of [2, 3, 4]) {
      this.put("app/src/a.ts", `// TODO ${round}\n`);
      change(round);
      if (round === 2) this.git("commit", "-qam", "second");
      if (round === 3) this.git("stash", "-q");
    }
  }

  /** What is said of a private folder: nothing, that it may be read, or that it would be. */
  async answer(command: string): Promise<string> {
    const exclusionPolicy = new ExclusionPolicy({ home, workspace: this.folder });
    exclusionPolicy.addRule({ paths: ["taxes/**"], urls: [], apps: [] });
    const context = { workspace: this.folder, home: join(this.folder, ".."), exclusionPolicy };
    try {
      const input = { command, why: "t" };
      const doubt = await checkToolCallExclusions("run_command", input, context, PATIENCE_MS);
      return doubt === null ? "nothing" : doubt.notice;
    } catch (error) {
      expect(error, command).toMatchObject({ code: "EXCLUSION_BLOCKED" });
      return (error as Error).message;
    }
  }

  /** The lines of a list that are not answered as they should be. */
  async wronglyAnswered(heading: string, isRight: (answer: string) => boolean): Promise<string[]> {
    const left = linesUnder(heading);
    const wrong: string[] = [];
    const work = async (): Promise<void> => {
      for (let line = left.pop(); line !== undefined; line = left.pop()) {
        const answer = await this.answer(line);
        if (!isRight(answer)) wrong.push(`${line}  ->  ${answer}`);
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, work));
    return wrong;
  }
}

const namesIt = (answer: string): boolean =>
  /^Refused|^This may include "[^"]+", which your privacy rule|"taxes\/\*\*" keeps private\.$/.test(
    answer,
  );
const saysNothing = (answer: string): boolean => answer === "nothing";

describe.runIf(process.platform === "linux")("what is said of a private folder", () => {
  it("is right for each line where git has it", async () => {
    const repository = new Repository("kept");
    repository.history((round) => repository.putPrivate(`PRIV${round}`));
    expect(await repository.wronglyAnswered("shows", namesIt)).toEqual([]);
    expect(await repository.wronglyAnswered("nothing", saysNothing)).toEqual([]);
  }, 120_000);

  it("is nothing for what git shows when it ignores the folder", async () => {
    const repository = new Repository("ignored");
    repository.put(".gitignore", "taxes/\n");
    repository.history((round) => repository.putPrivate(`PRIV${round}`));
    const heading = "nothing when git ignores it";
    expect(await repository.wronglyAnswered(heading, saysNothing)).toEqual([]);
    expect(await repository.answer("grep -r SSN .")).toMatch(/^Refused/);
    // With a path outside of the repository it compares what is on disk.
    for (const paths of ["app ../ws", "-U1 -- .. app"]) {
      expect(await repository.answer(`git diff ${paths}`), paths).toMatch(/^Refused/);
    }
    expect(await repository.answer("git diff app docs/../app")).toBe("nothing");
    // What goes by git's rules is told not to, or finds others when it gets there.
    for (const command of [
      "fd -HI . -x cat {}",
      "fd -u . -x cat {}",
      "fd --no-ignore-vcs . -x cat {}",
      "fd . taxes -x cat {}",
      "echo > .gitignore; fd . -x cat {}",
      "sed -i /taxes/d .gitignore; fd . -x cat {}",
      "git rm -qf .gitignore; fd . -x cat {}",
      "echo '!taxes' > .ignore; fd . -x cat {}",
      "git ls-files -o | xargs cat",
      "git ls-files --others --ignored --exclude-standard | xargs cat",
      "git grep --no-index SSN",
      "fd . */ -x cat",
      // Git is told of it all the same.
      "git add -f taxes; git diff --cached",
      "git add -Af && git commit -qm x && git show",
      "git add -f .; git ls-files | xargs cat",
      "bash -c 'git add -f .'; git diff --cached",
      "ls | xargs git add --force; git grep --cached SSN",
      "git stash -a; git stash show -p --include-untracked",
      "echo > .gitignore; git add .; git diff --cached",
      "echo '!taxes/' >> .gitignore; git add .; git diff --cached",
      "rm .gitignore; git add .; git diff --cached",
      "sed -i /taxes/d .gitignore; git add .; git diff --cached",
    ]) {
      expect(await repository.answer(command), command).toSatisfy(namesIt);
    }
    repository.put(".ignore", "!taxes\n");
    expect(await repository.answer("fd . -x cat {}")).toSatisfy(namesIt);
  }, 120_000);

  it("is nothing for a folder that is not there, unless the line may bring it back", async () => {
    const gone = new Repository("gone");
    gone.history(() => undefined);
    const heading = "nothing when it is not there";
    expect(await gone.wronglyAnswered(heading, saysNothing)).toEqual([]);

    const away = new Repository("away");
    away.history((round) => {
      if (round === 1) away.putPrivate("PRIV1");
      if (round === 2) away.git("rm", "-rqf", "taxes");
      if (round !== 3) return;
      away.putPrivate("PRIV3");
      away.git("add", "taxes");
    });
    expect(await away.answer("grep -r SSN .")).toBe("nothing");
    expect(await away.wronglyAnswered("shows what git brings back", namesIt)).toEqual([]);
  }, 120_000);

  it("is nothing for what git was not told of, unless the line tells it", async () => {
    const repository = new Repository("untold");
    repository.history(() => undefined);
    repository.putPrivate("PRIV");
    const heading = "shows once git is told of it";
    expect(await repository.wronglyAnswered(heading, namesIt)).toEqual([]);
    for (const command of [
      "git stash list; git diff --cached",
      "git branch -a; git diff --cached",
      "git remote -v; git log -p",
      "git config user.name; git log -p",
      "bash -c 'git status'; git log -p",
      "git diff $(git merge-base HEAD v1)",
      'git log -p --author="$(git config user.name)"',
      "git show $(git stash list | head -1 | cut -d: -f1)",
      "git log --oneline $(git tag | tail -1)..HEAD -p",
      "git reflog; git show",
      "git diff",
      "git diff --cached",
      "git log -p --all",
    ]) {
      expect(await repository.answer(command), command).toBe("nothing");
    }
  }, 120_000);

  it("is about the folder a link leads to, for all but the shell's own cd", async () => {
    const repository = new Repository("linked");
    const { folder } = repository;
    // `app/link/..` is the workspace, though to the shell it is `app`.
    symlinkSync("../docs", join(folder, "app/link"));
    symlinkSync(folder, join(folder, "../again"));
    symlinkSync("ws/app/src", join(folder, "../source"));
    repository.history((round) => repository.putPrivate(`PRIV${round}`));
    for (const command of [
      "git -C app/link/.. grep SSN",
      "git -C app/link -C .. diff",
      "git -C app/link diff -- ..",
      "cd app/link; git grep SSN ..",
      "cd app/link; git log -p -- ..",
      "cd -P app/link; cd ..; grep -r SSN .",
      "cd app/link; env -C .. grep -r SSN .",
      "git --git-dir=app/link/../.git log -p",
      "GIT_DIR=app/link/../.git git log -p",
      `git diff -- ${folder}/../again/taxes`,
      `cd ../again; git diff -- ${folder}`,
      "cd ../source; git diff",
      "cd ../source; git grep SSN ../..",
      "git -C ../source show",
    ]) {
      expect(await repository.answer(command), command).toMatch(/^Refused/);
    }
    expect(await repository.answer("set -P; cd app/link; cd ..; grep -r SSN .")).toSatisfy(namesIt);
    for (const command of [
      "cd app/link; cd ..; grep -r SSN .",
      "git -C app/link grep SSN",
      "cd app/link; git grep SSN",
      "cd app/link; git diff -- ../app",
      `git diff -- ${folder}/../again/app`,
      "cd ../source; git diff -- .",
      "git -C app/nope/.. diff",
    ]) {
      expect(await repository.answer(command), command).toBe("nothing");
    }
  }, 120_000);

  it("is about the files themselves where git has no repository", async () => {
    const plain = new Repository("plain");
    plain.putPrivate("PRIV");
    for (const command of [
      "git grep --no-index SSN",
      "git grep --no-index SSN taxes",
      "git diff app taxes",
      "git diff --no-index . app",
      "git init -q; git grep --no-index SSN",
    ]) {
      expect(await plain.answer(command), command).toMatch(/^Refused/);
    }
    for (const command of [
      "git grep --no-index SSN -- '*.txt'",
      "git init -q; git add .; git diff --cached",
    ]) {
      expect(await plain.answer(command), command).toSatisfy(namesIt);
    }
    for (const command of [
      "git grep --no-index SSN app",
      "git grep --no-index SSN -- ':!taxes'",
      "git diff app docs",
      "git diff --no-index app docs",
      "git status",
      // Git says that there is no repository, and shows nothing.
      "git diff",
      "git diff HEAD~1 -- .",
      "cd docs; git diff .. ':(top,exclude)taxes'",
      "git show",
      "git log -p",
      "git grep SSN",
      "git stash show -p",
      "git format-patch -1 --stdout",
      "git range-diff v1 main feature",
    ]) {
      expect(await plain.answer(command), command).toBe("nothing");
    }
  }, 120_000);

  it("is a question when only one way the line may go leads there", async () => {
    const repository = new Repository("either");
    repository.history((round) => repository.putPrivate(`PRIV${round}`));
    const either = "D=app; if [ -f nope ]; then D=taxes; fi";
    for (const rest of [
      "cat $D/*",
      "grep -rn TODO $D",
      "f() { cat $1/*; }; f $D",
      "E=$D/*; cat $E",
      "for f in $D/*; do cat $f; done",
    ]) {
      const answer = await repository.answer(`${either}; ${rest}`);
      expect(answer, rest).toMatch(/^This may include "[^"]+", which your privacy rule/);
      const each = `for D in app taxes; do ${rest}; done`;
      expect(await repository.answer(each), each).toMatch(/^Refused/);
      expect(await repository.answer(`${either}; D=docs; ${rest}`), rest).toBe("nothing");
    }
    for (const some of ["ls | head -1", "ls | grep -v taxes", "ls | sort | tail -n 1"]) {
      for (const line of [
        `grep -r x $(${some})`,
        `D=$(${some}); grep -r x $D`,
        `${some} | xargs grep -r x`,
        `${some} | xargs -I{} grep -r x {}`,
        `${some} | while read f; do grep -r x $f; done`,
      ]) {
        const answer = await repository.answer(line);
        expect(answer, line).toMatch(/^This may include "taxes", which your privacy rule/);
        const all = line.replace(some, "ls | sort");
        expect(await repository.answer(all), all).toMatch(/^Refused/);
      }
    }
  }, 120_000);

  it("comes with a command that leaves the folder out, which is let through", async () => {
    const repository = new Repository("offered");
    repository.history((round) => repository.putPrivate(`PRIV${round}`));
    appendFileSync(join(repository.folder, "docs/a.md"), "more\n");
    for (const command of [
      "git diff",
      "git diff HEAD~1",
      "git show",
      "git log -p",
      "git log -p -- .",
      "git grep -n SSN",
      "git stash show -p",
      "git format-patch --stdout HEAD~1",
      "git diff --cached HEAD~1 -- '*.txt' docs",
      "cd app && git diff",
      "cd docs; git diff ..",
      "cd docs; git log -p ..",
      "cd app/src && cd .. && git grep SSN ..",
      "git -C docs stash show -p",
      "cd ..; git --git-dir=ws/.git --work-tree=ws diff",
    ]) {
      const answer = await repository.answer(command);
      const [, offered = ""] = answer.split(" This leaves it out: ");
      expect(answer, command).toContain('is from "taxes');
      expect(await repository.answer(offered), offered).toBe("nothing");
      const ran = spawnSync("bash", ["-c", offered], {
        cwd: repository.folder,
        env: { PATH: process.env["PATH"], HOME: home, GIT_PAGER: "cat" },
        encoding: "utf8",
      });
      expect(ran.stderr, offered).toBe("");
      expect(ran.stdout, offered).not.toMatch(/PRIV/);
    }
    // No path leaves anything out of these, or it says too little to be given again.
    for (const command of [
      "git log --full-diff -p docs",
      "git stash list -p",
      "GIT_DIR=.git git diff",
    ]) {
      const answer = await repository.answer(command);
      expect(answer, command).toMatch(/^Refused/);
      expect(answer, command).not.toContain("This leaves it out");
    }
  }, 120_000);
});
