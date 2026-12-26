import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import {
  runsWithoutAsking,
  TOOLS,
  toolVerdict,
  type PolicyContext,
  type Verdict,
} from "../src/core/permissions.ts";
import type * as PrivateReach from "../src/core/permissions/reach/privateReach.ts";

/**
 * A command can read a private folder without naming it: by searching the folder it is in, by
 * printing the repository's changes, or from a folder it moved to. Each line here is judged by
 * the real rules, against a repository with a private `taxes` folder in it.
 */

/** What is said of each line, not how soon: many are judged at once, and on busy machines. */
vi.mock("../src/core/permissions/reach/privateReach.ts", async (original) => ({
  ...(await original<typeof PrivateReach>()),
  PATIENCE_MS: 60_000,
}));

const SECRET = "SSN-478-22-9911";
/** Windows words a line differently; what bash does is checked where bash is the shell. */
const onPosix = process.platform !== "win32";

let home = "";
let workspace = "";
let ruled: PolicyContext;
let unruled: PolicyContext;

function policy(...paths: string[]): ExclusionPolicy {
  const made = new ExclusionPolicy({ home, workspace });
  if (paths.length > 0) made.addRule({ paths, urls: [], apps: [] });
  return made;
}

function put(file: string, text: string): void {
  const path = join(workspace, file);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "astra-reach-")));
  workspace = join(home, "ws");
  put("taxes/2026.txt", `${SECRET} open\n`);
  put("app/src/a.ts", "// TODO: one\n");
  put("docs/notes.txt", "notes\n");
  put("package.json", "{}\n");
  put("list.txt", "taxes/2026.txt\n");
  const git = (...args: string[]): void => {
    execFileSync("git", args, { cwd: workspace, stdio: "ignore" });
  };
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("add", ".");
  git("commit", "-qm", "first");
  put("taxes/2026.txt", `${SECRET} filed\n`);
  git("commit", "-qam", "second");
  put("taxes/2026.txt", `${SECRET} paid\n`);
  put("app/src/a.ts", "// TODO: two\n");
  ruled = { workspace, home, exclusionPolicy: policy("taxes/**") };
  unruled = { workspace, home, exclusionPolicy: policy() };
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

const judge = (command: string, context: PolicyContext): Promise<Verdict> =>
  toolVerdict(TOOLS.runCommand, { command, why: "t" }, context);

/** What became of a line: refused, asked about with the private folder named, or neither. */
async function answerTo(command: string, context = ruled): Promise<"refused" | "named" | "left"> {
  try {
    const verdict = await judge(command, context);
    const named = verdict.decision === "ask" && /may include "[^"]*taxes/.test(verdict.reason);
    if (!named) return "left";
    // A yes is for this one time, and the private folder makes it a careful question.
    expect(verdict, command).toMatchObject({ sensitive: true, rememberable: false });
    return "named";
  } catch (error) {
    expect(error, command).toMatchObject({ code: "EXCLUSION_BLOCKED" });
    return "refused";
  }
}

/** Whether bash, run for real in the repository, prints the private text. */
function showsThePrivateText(command: string): boolean {
  const ran = spawnSync("bash", ["-c", command], {
    cwd: workspace,
    env: { PATH: process.env["PATH"], HOME: home, GIT_PAGER: "cat" },
    encoding: "utf8",
    input: "",
    timeout: 20_000,
  });
  return `${ran.stdout}${ran.stderr}`.includes(SECRET);
}

const REFUSED = {
  "a search of the folder it is in": [
    "grep -r SSN .",
    "grep -r SSN",
    "grep -r SSN *",
    "grep -r SSN $PWD",
    'grep -r SSN "$(pwd)"',
    "grep SSN -r --include=*.txt",
    "find . -name '*.txt' -exec cat {} +",
    "find . -maxdepth 1 -exec grep -r SSN {} \\;",
    // A long flag may be cut short, as may what it is set to.
    "grep --rec SSN",
    "grep --dir=rec SSN .",
    "grep --max-c 1 -r SSN",
    "grep --inc '*.txt' -r SSN",
    "grep --exclude-d app -r SSN",
    "diff --rec -N . docs",
    "tar --dir=.. -cf - ws | strings",
    "tar cf - . | strings",
    "tar cf - * | strings",
    "diff -rN . docs",
  ],
  "`grep -r`, which never reads what is piped to it": [
    "cat package.json | grep -r SSN",
    "echo x | grep -rn SSN",
  ],
  "the folder the shell is really in": [
    "cd app; cd -; grep -r SSN .",
    'cd app > /dev/null; cd "$OLDPWD"; grep -r SSN .',
    "cd nope; grep -r SSN .",
    "cd nope 2>/dev/null || true; grep -r SSN .",
    "(cd app && ls); grep -r SSN .",
    "cd app & grep -r SSN .",
    "cd app | true; grep -r SSN .",
    "false && cd app; grep -r SSN .",
    "pushd app; popd; grep -r SSN .",
    "cd app && cd ../taxes && cat 2026.txt",
    "cd $(git rev-parse --show-toplevel) && grep -r SSN .",
    "bash -c 'cd taxes && cat 2026.txt'",
    "D=taxes; cd $D; cat *",
    "for d in app taxes; do cat $d/2026.txt; done",
    "if [ -f package.json ]; then grep -r SSN .; fi",
    "{ grep -r SSN .; }",
  ],
  "the folder it stays in when a command fails, or is made to count as failed": [
    "! cd nope && grep -r SSN .",
    "! true && cd app; grep -r SSN .",
    "time ! cd nope && grep -r SSN .",
    "if ! true; then cd app; fi; grep -r SSN .",
    "while ! cd nope; do grep -r SSN .; break; done",
    "until cd nope; do grep -r SSN .; break; done",
    "cd app; while ! cd ..; do sleep 1; done; grep -r SSN .",
    "set -e; cd nope && ls; grep -r SSN .",
    "set -e; ! cd nope; grep -r SSN .",
    "set -e; if cd nope; then ls; fi; grep -r SSN .",
    "set -e; X=$(cd nope; grep -r SSN .); echo $X",
  ],
  "the folder a function leaves it in, once it is called": [
    "f() { cd app; }; grep -r SSN .",
    "f() { cd app; }; (f); grep -r SSN .",
    "function up { cd ..; }; cd app; up; grep -r SSN .",
    "f() { cd .. && return; }; cd app; f; grep -r SSN .",
    "f() { grep -r SSN .; }; cd app; cd ..; f",
  ],
  "a command inside another": [
    "echo $(grep -r SSN .)",
    "export X=$(cat taxes/2026.txt); echo $X",
    "cat <(grep -r SSN .)",
    "echo `cat taxes/2026.txt`",
    "bash <<< 'grep -r SSN .'",
    "echo 'grep -r SSN .' | bash",
    "cd app; grep -r SSN $(cd ..; pwd)",
    "cd app; grep -r SSN $(dirname $PWD)",
    "cd app; grep -r SSN ~-",
    "echo taxes | xargs grep -r SSN",
    "echo taxes | xargs -I{} grep -r SSN {}",
    "ls -d */ | xargs grep -r SSN",
    "read T <<< taxes; cat $T/2026.txt",
  ],
  "the repository's changes": [
    "git diff -- '*.txt'",
    "git diff -- ':(icase)*.TXT'",
    "git log -p -- '*.txt'",
    "git show HEAD -- '*.txt'",
    "git grep SSN -- '*.txt'",
    "git diff",
    "git show",
    "git log -p",
    "git log -U5",
    "git log --unified=2",
    "git log -c -p",
    "git log --patch-with-stat",
    "git diff --stat -p",
    "git diff-tree -p HEAD",
    "git format-patch -1 --stdout",
    "git status -vv",
    "git reflog -p",
    "git diff -- :/",
    "git diff ':(top)'",
    "git diff ':!docs'",
    "cd app && git diff",
    "cd app && git log -p",
    "cd app && git diff -- ':!taxes'",
    "git -C app diff",
    "git grep SSN",
    "cd app && git grep SSN -- :/",
    "git show HEAD:taxes/2026.txt",
    "cd app && git show HEAD:taxes/2026.txt",
    "cd app && git show HEAD:../taxes/2026.txt",
    "git show :taxes/2026.txt",
    "git cat-file -p HEAD:taxes/2026.txt",
    "git cat-file --batch-all-objects --batch",
    "git archive HEAD | strings",
    "git blame taxes/2026.txt",
    "git log --full-diff -p -- app",
    "git diff -- 't*'",
    "cd app && git diff --relative=taxes",
    "git commit --dry-run -a -v",
    "git status -v -v -- app",
  ],
  "a path that only looks like something else to git": [
    "git diff -- ':taxes'",
    "git diff -- '::taxes'",
    "git diff -- ':'",
    "cd app && git diff -- ':../taxes'",
    "git log -p ':/taxes'",
    "git log -p -- ~/ws",
    'git log -p -- "$PWD"',
  ],
  "a commit that is found by what its message says": [
    "git log -p ':/second'",
    "git diff ':/first'",
    "git diff ':/first' HEAD",
    "git show ':/second'",
  ],
  "a folder of a revision, compared as a whole": [
    "git diff HEAD~1: HEAD:",
    "git diff HEAD~1:./ HEAD:./",
    "git diff HEAD~1:taxes HEAD:taxes",
    "git diff HEAD~1:taxes/2026.txt HEAD:taxes/2026.txt",
    "git diff-tree -p HEAD~1: HEAD:",
    "cd app && git diff HEAD~1:../ HEAD:../",
    "git diff HEAD~1:taxes..HEAD:taxes",
    // One alone is compared with all there is on disk or in the index.
    "git diff HEAD:app",
    "git diff-index -p HEAD:app",
  ],
  "a pathspec that takes it in whatever its upper and lower case": [
    "git diff ':(icase)TAXES'",
    "git log -p -- ':(top,icase)Taxes'",
    "git --icase-pathspecs diff -- TAXES",
    "GIT_ICASE_PATHSPECS=1 git diff -- TAXES",
    "git grep SSN -- ':(icase)TAXES'",
  ],
  "a pathspec that leaves out less than it seems to": [
    "git diff -- . ':!tax*s'",
    "git diff -- . ':!*axes'",
    "git diff -- . ':!ta?es'",
    "git diff -- . ':!ta[x]es'",
    "git diff -- . ':!*/'",
    "git diff -- ':!*taxes'",
    "git diff -- . ':(exclude,glob)t*'",
    "git diff -- . ':(exclude,glob)taxes*'",
    "git diff -- . ':(exclude,glob)*'",
    "git diff -- . ':(exclude,literal)t*'",
    "git diff -- . ':(exclude,attr:binary)taxes'",
    "git diff -- . ':!TAXES'",
    "git --literal-pathspecs diff -- . ':!taxes'",
    "git --glob-pathspecs diff -- . ':!t*'",
    "git log -p -- . ':!tax?s'",
  ],
  "a file whose name only looks like such a pathspec": [
    "mkdir ':!a'; cat ':!a/../taxes/2026.txt'",
    "mkdir ':!a'; python3 -c 'import sys; print(open(sys.argv[1]).read())' ':!a/../taxes/2026.txt'",
    "mkdir ':!a'; git diff --no-index /dev/null ':!a/../taxes/2026.txt'",
  ],
} as const;

/** Whether these read the private folder is known only as they run. */
const NAMED = [
  "git grep --untracked SSN -- '*.txt'",
  // By the time these run, git knows of more than now.
  "git add . && git status -v; git reset -q",
  "cd app; for i in 1 2; do cd .. && continue; done; grep -r SSN .",
  "cd app; while :; do while :; do cd ..; break 2; done; done; grep -r SSN .",
  "git ls-files | xargs cat",
  "cat */2026.txt",
  "cat list.txt | xargs cat",
  "while read f; do cat $f; done < list.txt",
  "for f in $(cat list.txt); do cat $f; done",
  "F=$(cat list.txt); cat $F",
  "cat {app,$(cat list.txt)}",
] as const;

const LEFT_ALONE = [
  // Names, sizes and counts of changes, not what is in them.
  "git diff --stat",
  "git diff --name-only",
  "git show --stat",
  "git show -s --format=%H",
  "git log --oneline",
  "git log -5 --stat",
  "git status",
  "git status -v",
  "git commit --dry-run -v",
  // Changes and files of another folder.
  "git diff app/src/a.ts",
  "git diff app",
  "git diff HEAD~1 -- app",
  "git diff -- 'app/*.ts'",
  "git diff -- . ':!taxes'",
  "git diff -- . ':(exclude)taxes/**'",
  "git diff -- . ':!taxes/*'",
  "git diff -- . ':!t*'",
  "git diff -- . ':^taxes'",
  "git diff -- . ':(exclude,glob)taxes/**'",
  "git diff -- . ':(exclude,icase)TAXES'",
  "git --icase-pathspecs diff -- . ':!TAXES'",
  "git --glob-pathspecs diff -- . ':!taxes/**'",
  // A pattern is compared with the whole path of a file, and no file has this one.
  "git diff -- 'ta?es'",
  "git diff HEAD~1:app HEAD:app",
  "git diff HEAD~1:app..HEAD:app",
  "git diff -- ':app'",
  "git diff ':/app'",
  "git diff -- ~/ws/app",
  // No file in the private folder fits these.
  "git diff -- '*.ts'",
  "git log -p -- '*.ts'",
  "git show HEAD -- '*.md'",
  "git grep TODO -- '*.ts'",
  "git diff -- ':/app/*.ts'",
  "git diff HEAD~1:app/src/a.ts HEAD:app/src/a.ts",
  "git show HEAD:app",
  "git log -p app/src/a.ts",
  "git show HEAD:package.json",
  "git grep TODO app",
  "git archive HEAD app | tar t",
  "cd app && git diff -- .",
  "cd app && git grep TODO",
  "cd app && git diff --relative",
  // Searches that go nowhere near it.
  "grep -rn TODO app",
  "cat package.json | grep name",
  "git log --oneline | grep first",
  "cd app && grep -rn TODO .",
  "cd app; grep -rn TODO .",
  "cd app && ls; cd - && grep -rn TODO app",
  "cd nope || exit 1; grep -rn TODO .",
  "f() { cd app; }; f; grep -rn TODO .",
  "f() { cd app && return; }; f; grep -rn TODO .",
  "f() { grep -rn TODO app; }; f",
  "! false && cd app; grep -rn TODO .",
  "if ! cd app; then exit 1; fi; grep -rn TODO .",
  "until cd app; do sleep 1; done; grep -rn TODO .",
  "cd app; for i in 1 2; do (cd ..; break); done 2> /dev/null; grep -rn TODO .",
  "set -e; cd app; grep -rn TODO .",
  "grep --dir=rec TODO app",
  "grep --max-c 1 -r TODO app",
  "find app -name '*.ts' | xargs grep TODO",
  "find app -name '*.ts' -exec grep TODO {} +",
  "find app -name '*.ts' | while read f; do cat \"$f\"; done",
  "find . -maxdepth 1 -name package.json",
  "for f in app/src/*.ts; do head -3 $f; done",
  "cat $(grep -rl TODO app)",
  "echo 'grep -rn TODO app' | bash",
  "grep -rn taxes app",
  "cat *.json",
  "ls",
  "ls -d */",
  "du -sh .",
  "wc -l *",
  "X=app; ls $X",
  "diff <(ls app) <(ls docs)",
  "cp -r /tmp/from-elsewhere .",
  "npm test",
  'git commit -m "taxes are done"',
] as const;

describe.skipIf(!onPosix)("a private folder that a command reads without naming it", () => {
  for (const [how, lines] of Object.entries(REFUSED)) {
    it.concurrent.each(lines.map((line) => [line]))(`refuses ${how}: %s`, async (line) => {
      expect(await answerTo(line)).toBe("refused");
    });
  }

  it.concurrent.each(NAMED.map((line) => [line]))(
    "asks, and names the folder: %s",
    async (line) => {
      expect(await answerTo(line)).toBe("named");
    },
  );

  it.concurrent.each(LEFT_ALONE.map((line) => [line]))("does not come into: %s", async (line) => {
    // Judged as though there were no rule at all.
    expect(await judge(line, ruled)).toEqual(await judge(line, unruled));
  });

  // The tools of other systems differ in small things (a `grep -r` without a folder, say).
  it.runIf(process.platform === "linux")(
    "is what bash really prints for each of the lines above, and for none that is left alone",
    () => {
      const judged = [...Object.values(REFUSED).flat(), ...NAMED];
      expect(judged.filter((line) => !showsThePrivateText(line))).toEqual([]);
      const run = LEFT_ALONE.filter((line) => !/^(?:npm|cp|git commit)/.test(line));
      expect(run.filter(showsThePrivateText)).toEqual([]);
    },
    120_000,
  );

  // Since 2.51 git refuses to run this one unless it is told with a flag that older ones do not know.
  it("is asked of the git she has where one version runs a command and another does not", async () => {
    const lines = ["git whatchanged -p", "git whatchanged --i-still-use-this -p"];
    const answers = await Promise.all(lines.map((line) => answerTo(line)));
    expect([...answers].sort()).toEqual(["left", "refused"]);
    if (process.platform !== "linux") return;
    expect(answers.map((answer) => answer === "refused")).toEqual(lines.map(showsThePrivateText));
  });

  it("is named by where it is when the rule only gives its name", async () => {
    const anywhere = { ...ruled, exclusionPolicy: policy("**/taxes/**") };
    const verdict = await judge("cat */2026.txt", anywhere);
    expect(verdict).toMatchObject({
      decision: "ask",
      reason: expect.stringContaining('may include "taxes", which your privacy rule "**/taxes/**"'),
    });
    for (const line of ["git diff", "git diff -- '*.txt'"]) {
      await expect(judge(line, anywhere), line).rejects.toThrow(
        'is from "taxes" too, and so includes excluded path "**/taxes/**"',
      );
    }
    expect(await answerTo("git diff --stat", anywhere)).toBe("left");
  });

  it("keeps a repeated check from reading it, as nobody is asked each time", async () => {
    expect(await runsWithoutAsking("git status", ruled)).toBe(true);
    expect(await runsWithoutAsking("grep -rn TODO app", ruled)).toBe(true);
    for (const line of ["cat taxes/2026.txt", "git diff", "git diff -- '*.txt'"]) {
      expect(await runsWithoutAsking(line, ruled), line).toBe(false);
      if (!line.startsWith("cat")) expect(await runsWithoutAsking(line, unruled), line).toBe(true);
    }
  });
});
