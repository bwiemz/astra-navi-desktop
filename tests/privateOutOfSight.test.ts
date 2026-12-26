import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExclusionPolicy, type ExclusionPolicyOptions } from "../src/core/exclusionPolicy.ts";
import { orderGuard } from "../src/core/orderChecks.ts";
import { TOOLS, toolVerdict, type PolicyContext } from "../src/core/permissions.ts";
import { orderFor } from "../src/core/permissions/requestsAndState.ts";
import { StandingOrders, makeOrder } from "../src/core/standingOrders.ts";

/**
 * Private folders that are not to be seen where the command runs: they are deeper in, only git
 * still has them, a link leads to them, or they are in another repository. Each line is judged
 * by the real rules and then really run in bash.
 */

const SECRET = "SSN-478-22-9911";

let home = "";
let workspace = "";

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "astra-unseen-")));
  workspace = join(home, "ws");
  put("app/src/a.ts", "// TODO: one\n");
  put("docs/notes.txt", "notes\n");
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

function put(file: string, text = `${SECRET}\n`): void {
  const path = join(workspace, file);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

function git(...args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
    cwd: workspace,
    stdio: "ignore",
  });
}

function commit(what: string): void {
  git("add", "-A");
  git("commit", "-qm", what);
}

function rules(path: string, options: ExclusionPolicyOptions = {}): PolicyContext {
  const exclusionPolicy = new ExclusionPolicy({ home, workspace, ...options });
  exclusionPolicy.addRule({ paths: [path], urls: [], apps: [] });
  return { workspace, home, exclusionPolicy };
}

type Answer = "refused" | "allowed" | "asked" | `named ${string}`;

async function answerTo(command: string, context: PolicyContext): Promise<Answer> {
  try {
    const verdict = await toolVerdict(TOOLS.runCommand, { command, why: "t" }, context);
    if (verdict.decision === "allow") return "allowed";
    const named = /may include "([^"]*)"/.exec(verdict.reason)?.[1];
    return named === undefined ? "asked" : `named ${named}`;
  } catch (error) {
    expect(error, command).toMatchObject({ code: "EXCLUSION_BLOCKED" });
    return "refused";
  }
}

function shows(command: string): boolean {
  const ran = spawnSync("bash", ["-c", command], {
    cwd: workspace,
    env: { PATH: process.env["PATH"], HOME: home, GIT_PAGER: "cat" },
    encoding: "utf8",
    input: "",
    timeout: 20_000,
  });
  return `${ran.stdout}${ran.stderr}`.includes(SECRET);
}

/** Each line is answered so, and shows the private text just when it is not allowed. */
async function expectAnswers(
  context: PolicyContext,
  answers: Readonly<Record<string, Answer>>,
): Promise<void> {
  for (const [command, answer] of Object.entries(answers)) {
    expect.soft(await answerTo(command, context), command).toBe(answer);
    expect.soft(shows(command), `run: ${command}`).toBe(!/^(?:allowed|asked)$/.test(answer));
  }
}

// What cmd.exe makes of these lines is another matter, and bash is what they are run in.
describe.runIf(process.platform === "linux")("a private folder that only git still has", () => {
  it("is refused once it was deleted, by the commands that show it", async () => {
    git("init", "-q", "-b", "main");
    put("docs/taxes/2026.txt");
    commit("with it");
    git("rm", "-rq", "docs/taxes");
    commit("without it");
    put("app/src/a.ts", "// TODO: two\n");
    commit("later");
    await expectAnswers(rules("**/taxes/**"), {
      "git log -p": "refused",
      "git log -p -2": "refused",
      "git log -p -- docs": "refused",
      "git log -p -- ~/ws": "refused",
      "git log -p -- '*.txt'": "refused",
      "git log -p --author=t -1 HEAD~1": "refused",
      "git show HEAD~1": "refused",
      "git show -2": "refused",
      "git diff HEAD~2": "refused",
      "git diff HEAD~2 HEAD -- docs": "refused",
      "git diff HEAD~2:docs HEAD:docs": "refused",
      "git grep SSN HEAD~2": "refused",
      "git archive HEAD~2 | tar xO": "refused",
      "git format-patch --stdout HEAD~2": "refused",
      "git diff-tree -p HEAD~1": "refused",
      "git show HEAD~2:docs/taxes/2026.txt": "refused",
      // The commits, the files and the names that have nothing to do with it.
      "git log -p -1": "allowed",
      "git log -p app": "allowed",
      "git log -p -- ~/ws/app": "allowed",
      "git log -p -- '*.ts'": "allowed",
      "git log -p HEAD~1..HEAD": "allowed",
      "git log -p -- . ':!docs/taxes'": "allowed",
      "git log --stat": "allowed",
      "git show HEAD": "asked",
      "git diff": "allowed",
      "git diff HEAD~1": "allowed",
      "git diff HEAD~2 -- app": "allowed",
      "git show HEAD~2:docs/notes.txt": "asked",
      "git grep TODO": "asked",
    });
  }, 60_000);

  it("is refused when it is on another branch, in the stash or deleted just now", async () => {
    git("init", "-q", "-b", "main");
    commit("first");
    git("checkout", "-q", "-b", "mine");
    put("docs/taxes/2026.txt");
    commit("private");
    git("checkout", "-q", "main");
    await expectAnswers(rules("**/taxes/**"), {
      "git log -p --all": "refused",
      "git log -p mine": "refused",
      "git diff main mine": "refused",
      "git diff main..mine -- docs": "refused",
      "git diff mine": "refused",
      "git log -p": "allowed",
      "git diff main mine -- app": "allowed",
      "git diff main": "allowed",
    });
    put("taxes/2027.txt");
    git("add", "-A");
    git("stash", "-q");
    await expectAnswers(rules("**/taxes/**"), {
      "git stash show -p": "refused",
      "git stash show": "asked",
      "git diff": "allowed",
    });
    git("stash", "pop", "-q");
    rmSync(join(workspace, "taxes"), { recursive: true });
    await expectAnswers(rules("**/taxes/**"), {
      "git diff": "refused",
      "git diff --cached": "refused",
      "git diff -- docs": "allowed",
      "git status": "allowed",
    });
  }, 60_000);

  it("is asked about when git is told to ignore it now, but was not before", async () => {
    git("init", "-q", "-b", "main");
    put("node_modules/x/taxes/2026.txt");
    commit("too much");
    writeFileSync(join(workspace, ".gitignore"), "node_modules/\n");
    git("rm", "-rq", "--cached", "node_modules");
    commit("ignored");
    await expectAnswers(rules("**/taxes/**"), {
      "git log -p": "named node_modules/x/taxes",
      "git grep --no-index SSN": "named node_modules/x/taxes",
      "git diff": "allowed",
      "git grep SSN": "asked",
    });
  });

  it("is told by names alone, and nothing the repository's settings name is run", async () => {
    git("init", "-q", "-b", "main");
    put("docs/taxes/2026.txt");
    commit("with it");
    git("rm", "-rq", "docs/taxes");
    commit("without it");
    const ran = join(home, "ran");
    const program = join(home, "program.sh");
    writeFileSync(program, `#!/bin/sh\necho "$0 $*" >> ${ran}\ncat\n`, { mode: 0o755 });
    for (const setting of ["core.fsmonitor", "diff.external", "core.pager", "gpg.program"]) {
      git("config", setting, program);
    }
    git("config", "log.showSignature", "true");
    // As in a repository fetched in part: what is missing is got from there, by any program.
    git("config", "core.repositoryFormatVersion", "1");
    git("config", "extensions.partialClone", "origin");
    git("config", "remote.origin.url", `ext::${program}`);
    git("config", "remote.origin.promisor", "true");
    git("config", "protocol.ext.allow", "always");
    const objects = join(workspace, ".git", "objects");
    renameSync(objects, join(home, "objects"));
    mkdirSync(objects);
    const context = rules("**/taxes/**");
    const lines = ["git log -p", "git diff HEAD~1", "git grep x HEAD~1", "git show HEAD~1"];
    const judgeAll = async (): Promise<void> => {
      for (const command of lines) {
        expect(await toolVerdict(TOOLS.runCommand, { command, why: "t" }, context)).toMatchObject({
          decision: "ask",
          reason: expect.stringMatching(/^Not everything in "ws" could be checked/),
        });
      }
    };
    await judgeAll();
    // The settings that name a program are gone; what is left is what cannot be got.
    for (const setting of ["core.fsmonitor", "diff.external", "core.pager", "gpg.program"]) {
      git("config", "--unset", setting);
    }
    await judgeAll();
    expect(existsSync(ran)).toBe(false);
  });

  it("is looked for without writing a file, whatever the line has for a commit or a path", async () => {
    git("init", "-q", "-b", "main");
    put("docs/taxes/2026.txt");
    commit("with it");
    git("stash", "list");
    const victim = join(home, "thesis.txt");
    writeFileSync(victim, "300 pages\n");
    const context = rules("**/taxes/**");
    const write = `--output=${victim}`;
    const lines = [
      ...["log -p", "show", "diff", "diff --cached", "diff-tree -p", "format-patch --stdout"],
      ...["range-diff", "archive", "grep x", "cat-file -p", "cat-file blob", "stash show -p"],
      ...["restore -p -s", "checkout -p", "reset -p", "add -p", "commit -p", "status -vv", "blame"],
      ...["log -p --since", "log -p --glob", "log -p --exclude", "log -p -n", "reflog -p"],
    ].flatMap((asked) => [
      `git ${asked} ${write}`,
      `git ${asked} -- ${write}`,
      `git ${asked} HEAD ${write}`,
      `git ${asked} HEAD -- ${write}`,
      `git ${asked} '${write}:docs'`,
      `git ${asked} HEAD..${write}`,
      `echo ${write} | xargs git ${asked}`,
      `git ${asked.replace(/ (?=\S+$)/, ` ${write} `)}`,
    ]);
    lines.push(`git restore -p --source=${write} .`, `X=${write}; git archive -- $X`);
    lines.push(`git log -p --glob -- ${write}`, `git --git-dir=.git archive -- ${write}`);
    for (const command of lines) await answerTo(command, context);
    expect(readFileSync(victim, "utf8")).toBe("300 pages\n");
  }, 120_000);

  it("is told by its name, also when git could take that for a pattern", async () => {
    git("init", "-q", "-b", "main");
    put("taxes [2026]/june.txt", "nothing yet\n");
    commit("first");
    put("taxes [2026]/june.txt");
    put("notes [old]/a.txt", "notes\n");
    git("add", "-A");
    for (const rule of ["taxes [2026]/**", "**/taxes*/**"]) {
      await expectAnswers(rules(rule), {
        "git diff HEAD -- 'taxes [2026]'": "refused",
        "git diff --cached 'taxes [2026]/june.txt'": "refused",
        "git diff HEAD -- 'notes [old]'": "allowed",
        "git diff HEAD -- 'taxes [0-9]'": "allowed",
      });
    }
  });

  it("is left to the rule that says where it is, wherever that is", async () => {
    git("init", "-q", "-b", "main");
    put("docs/taxes/2026.txt");
    commit("with it");
    git("rm", "-rq", "docs/taxes");
    commit("without it");
    await expectAnswers(rules("docs/taxes/**"), {
      "git log -p": "refused",
      "git log -p -- docs": "refused",
      "git log -p -- app": "allowed",
    });
    // A rule about another place has nothing to say about this repository.
    expect(await answerTo("git log -p", rules("~/elsewhere/*/taxes/**"))).toBe("allowed");
  });
});

describe.runIf(process.platform === "linux")("a private folder, when git cannot be asked", () => {
  let found = "";

  beforeEach(() => {
    found = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    put("docs/taxes/2026.txt");
    commit("with it");
    put("docs/taxes/2026.txt", `${SECRET} too\n`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is not taken for one that git does not have", async () => {
    vi.stubEnv("PATH", join(home, "empty"));
    const context = rules("**/taxes/**");
    // The line may well know where git is.
    for (const command of [`${found} diff`, `PATH=${dirname(found)}; git log -p`, "git grep SSN"]) {
      expect(await answerTo(command, context), command).toBe("named docs/taxes");
    }
    expect(await answerTo("git log -p -- app", context)).toBe("asked");
    expect(await answerTo("git status", context)).toBe("allowed");
  });

  it("is found all the same when there is no home folder", async () => {
    vi.stubEnv("HOME", join(home, "nope"));
    expect(await answerTo("git diff", rules("**/taxes/**"))).toBe("refused");
    expect(await answerTo("git diff -- app", rules("**/taxes/**"))).toBe("allowed");
  });

  it("leaves nothing running that git started", async () => {
    const bin = join(home, "bin");
    const started = join(home, "started");
    mkdirSync(bin);
    const waits = `#!/bin/sh\nsleep 60 &\necho $! >> ${started}\nwait\n`;
    writeFileSync(join(bin, "git"), waits, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"]}`);
    expect(await answerTo("git diff", rules("**/taxes/**"))).toBe("asked");
    const helpers = readFileSync(started, "utf8").trim().split("\n").map(Number);
    const isRunning = (pid: number): boolean => {
      try {
        // One that has ended may still be waiting to be cleared away.
        return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
      } catch {
        return false;
      }
    };
    await expect.poll(() => helpers.filter(isRunning)).toEqual([]);
  }, 60_000);
});

describe.runIf(process.platform === "linux")("a private folder deeper in", () => {
  beforeEach(() => {
    git("init", "-q", "-b", "main");
    put("clients/acme/taxes/2026.txt", "one\n");
    put("docs/diary.md", "one\n");
    commit("first");
  });

  it("is left out by the pathspecs that leave out all of it", async () => {
    put("clients/acme/taxes/2026.txt");
    await expectAnswers(rules("**/taxes/**"), {
      "git diff": "refused",
      "git diff -- . ':!clients/acme/taxes'": "allowed",
      "git diff -- . ':(exclude)clients/acme/taxes'": "allowed",
      "git diff -- . ':!clients/acme/taxes/'": "allowed",
      "git diff -- . ':!clients'": "allowed",
      "git diff -- . ':!clients/*'": "allowed",
      "git diff -- . ':!**/taxes/**'": "allowed",
      "git diff -- . ':(exclude,glob)**/taxes/**'": "allowed",
      "cd clients && git diff -- . ':!acme/taxes'": "asked",
      "cd docs && git diff -- .. ':(top,exclude)clients'": "asked",
      "git log -p -- . ':!clients/acme/taxes'": "allowed",
      // These leave something of it in, or nothing out.
      "git diff -- . ':!taxes'": "refused",
      "git diff -- . ':!**/taxes'": "refused",
      "git diff -- . ':!*/taxes'": "refused",
      "git diff -- . ':!*axes'": "refused",
      "git diff -- . ':!clients/*/tax*s'": "refused",
      "git diff -- . ':(glob,exclude)clients/*'": "refused",
      "git diff -- . ':!clients/acme/taxes' && git diff": "refused",
      "git diff -- . ':!clients/acme/taxes'; cat clients/acme/taxes/2026.txt": "refused",
    });
  }, 60_000);

  it.each(["clients/acme/taxes", "clients/acme/taxes/", "~/ws/clients/acme/taxes", "**/taxes"])(
    "is private with all that is in it when the rule is just %s",
    async (rule) => {
      put("clients/acme/taxes/2026.txt");
      commit("second");
      await expectAnswers(rules(rule), {
        "git log -p": "refused",
        "git show HEAD:clients/acme/taxes/2026.txt": "refused",
        "git log -L1,1:clients/acme/taxes/2026.txt": "refused",
        "git diff --no-index docs/diary.md clients/acme/taxes/2026.txt": "refused",
        "cat clients/acme/taxes/2026.txt": "refused",
        "git log -p -- docs": "allowed",
        "git show HEAD:docs/diary.md": "asked",
        "cat docs/diary.md": "allowed",
      });
    },
  );

  it("can be a single file", async () => {
    put("docs/diary.md");
    await expectAnswers(rules("**/diary.md"), {
      "git diff": "refused",
      "git diff -- . ':!docs/diary.md'": "allowed",
      "git diff -- . ':!*.md'": "allowed",
      "git diff -- . ':!docs'": "allowed",
      "git diff -- . ':!docs/diary.md/'": "refused",
      "git diff -- . ':!diary.md'": "refused",
      "git diff -- . ':(exclude,glob)*.md'": "refused",
      "git diff -- app": "allowed",
    });
  });
});

describe.runIf(process.platform === "linux")("a private folder of another repository", () => {
  it("is seen when the line says where git keeps it", async () => {
    git("init", "-q", "-b", "main");
    commit("first");
    const own = workspace;
    workspace = join(home, "other");
    put("secret/t.txt");
    put("open/x.txt", "x\n");
    git("init", "-q", "-b", "main");
    commit("first");
    git("clone", "-q", "--bare", workspace, join(home, "bare.git"));
    workspace = own;
    await expectAnswers(rules("**/secret/**"), {
      "git --git-dir=../other/.git log -p": "refused",
      "git --git-dir ../other/.git show HEAD:secret/t.txt": "refused",
      "GIT_DIR=../other/.git git log -p": "refused",
      "export GIT_DIR=../other/.git; git log -p": "refused",
      "git -C ../other log -p": "refused",
      "git -C ../bare.git log -p": "refused",
      "git --git-dir=../bare.git log -p": "refused",
      "git --git-dir=../other/.git log -p -- open": "asked",
      "git -C ../other log -p -- open": "allowed",
      "git log -p": "allowed",
    });
  });
});

describe.runIf(process.platform === "linux")("a private folder that a link leads to", () => {
  beforeEach(() => {
    mkdirSync(join(home, "private", "deep"), { recursive: true });
    writeFileSync(join(home, "private", "t.txt"), `${SECRET}\n`);
    symlinkSync(join(home, "private"), join(workspace, "docs", "link"));
  });

  it.each(["~/private/**", "~/priv*/**"])(
    "counts for what goes through links: %s",
    async (rule) => {
      await expectAnswers(rules(rule), {
        "grep -R SSN .": "refused",
        "grep -rn --dereference-recursive SSN docs": "refused",
        "find -L . -name '*.txt' -exec cat {} +": "refused",
        "find . -follow -name '*.txt' -exec cat {} +": "refused",
        "tar chf - . | tar xO": "refused",
        "cat docs/*/*.txt": "named link",
        "cat docs/link/t.txt": "refused",
        // These leave links alone.
        "grep -r SSN .": "allowed",
        "grep -R TODO app": "allowed",
        "find . -name '*.txt' -exec cat {} +": "asked",
        "tar cf - . | tar xO": "asked",
        "ls -R": "allowed",
      });
    },
  );

  it("is found above what a link leads to, which is where `..` goes from there", async () => {
    put("elsewhere/taxes/2026.txt");
    put("elsewhere/open/notes.txt", "notes\n");
    symlinkSync(join(workspace, "elsewhere", "open"), join(workspace, "app", "open"));
    await expectAnswers(rules("elsewhere/taxes/**"), {
      "grep -r SSN app/open/..": "refused",
      "cat app/open/../taxes/2026.txt": "refused",
      "cd app/open && grep -r SSN ..": "refused",
      // The shell itself goes back to where the link is.
      "cd app/open && cd .. && grep -r notes src": "asked",
      "grep -r notes app/open/../open": "allowed",
      "grep -r TODO app/src/..": "allowed",
    });
  });

  it("counts when it is further in, or behind a second link", async () => {
    // One that leads back up: what is there was looked at already.
    symlinkSync("..", join(workspace, "docs", "up"));
    mkdirSync(join(home, "shared", "taxes"), { recursive: true });
    writeFileSync(join(home, "shared", "taxes", "t.txt"), `${SECRET}\n`);
    symlinkSync(join(home, "shared"), join(home, "private", "deep", "again"));
    await expectAnswers(rules("**/taxes/**"), {
      "grep -R SSN docs": "refused",
      "grep -r SSN docs": "allowed",
    });
    expect(await answerTo("grep -R x docs", rules("**/nowhere/**"))).toBe("allowed");
  });
});

describe.runIf(process.platform !== "win32")(
  "a pathspec where upper and lower case are the same to the rules",
  () => {
    it("leaves out only what it spells as git does", async () => {
      git("init", "-q", "-b", "main");
      put("Taxes/2026.txt", "one\n");
      commit("first");
      put("Taxes/2026.txt");
      // How a folder is really spelled can be asked only of a disk where it goes by both names.
      for (const rule of ["**/taxes/**", ...(process.platform === "linux" ? [] : ["taxes/**"])]) {
        const context = rules(rule, { caseInsensitivePaths: true });
        expect(await answerTo("git diff", context), rule).toBe("refused");
        expect(await answerTo("git diff -- . ':!Taxes'", context), rule).toBe("allowed");
        expect(await answerTo("git diff -- . ':(exclude,icase)taxes'", context)).toBe("allowed");
        expect(await answerTo("git diff -- . ':!taxes'", context), rule).toBe("refused");
      }
      expect(shows("git diff -- . ':!taxes'")).toBe(true);
      expect(shows("git diff -- . ':!Taxes'")).toBe(false);
    });
  },
);

describe("a standing order whose check goes through more than could be looked at", () => {
  const request = {
    title: "TODOs",
    command: "grep -rn TODO .",
    where: "here",
    tellWhen: "contains",
    value: "TODO",
    everyMinutes: 1,
    repeat: false,
  };
  const check = { kind: "command", where: "here", command: request.command } as const;

  it("is not given up, nor said to be private, for that", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // One entry is as far as any look gets.
    const hurried = rules("**/taxes/**", { folderSearch: { maxEntries: 1 } });
    await expect(orderGuard(hurried)({ ...check, whereName: "", target: "" })).rejects.toThrow(
      /could not all be compared with the privacy rules/,
    );
    let context = rules("**/taxes/**");
    let now = new Date("2026-01-05T10:00:00Z");
    const news: string[] = [];
    let reads = 0;
    const orders = new StandingOrders(join(home, "orders.json"), {
      read: () => {
        reads += 1;
        return Promise.resolve({ ok: true, text: "nothing" });
      },
      mayLook: (one) => orderGuard(context)(one),
      onNews: ({ reason }) => news.push(reason ?? "looked"),
      now: () => now,
    });
    const tick = async (): Promise<void> => {
      now = new Date(now.getTime() + 60_000);
      orders.tick();
      await orders.whenQuiet();
    };
    await orders.start();
    const made = makeOrder(request, [], now);
    if (!("order" in made)) throw new Error(made.problem);
    await orders.add(made.order);
    context = hurried;
    await tick();
    expect([reads, orders.list().length, news]).toEqual([1, 1, []]);
    expect(warned).toHaveBeenCalledOnce();
    context = rules("**/taxes/**");
    await tick();
    expect(reads).toBe(2);
    // A private folder that is really there does end it.
    put("docs/taxes/2026.txt");
    context = rules("**/taxes/**");
    await tick();
    expect([reads, orders.list().length, news]).toEqual([2, 0, ["stopped"]]);
    orders.dispose();
  });

  it("is put to the user, unlike one that reads a private folder", async () => {
    const input = (): Record<string, unknown> => ({
      title: request.title,
      command: request.command,
      where: "here",
      tell_me_when: "contains",
      value: "TODO",
      every_minutes: 5,
      repeat: false,
    });
    const unsure = input();
    const hurried = rules("**/taxes/**", { folderSearch: { maxEntries: 1 } });
    expect(await toolVerdict(TOOLS.keepWatch, unsure, hurried)).toMatchObject({ decision: "ask" });
    expect(orderFor(unsure)?.title).toBe(request.title);
    put("docs/taxes/2026.txt");
    const known = input();
    expect(await toolVerdict(TOOLS.keepWatch, known, rules("**/taxes/**"))).toEqual({
      decision: "allow",
    });
    expect(orderFor(known)).toBeUndefined();
  });
});
