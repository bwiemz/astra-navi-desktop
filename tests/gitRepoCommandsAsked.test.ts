/**
 * Git reads its settings from the folder it is run in, and several of those settings name a
 * program for git to run (`core.fsmonitor` on every `git status`, `diff.external` on every
 * `git diff`, filters, text conversions, hooks). She may write in her own folder without
 * asking, and text she has read can tell her what to write. So:
 *
 * - a change to git's own files (anything under `.git`, a `.git` file, `.gitmodules`,
 *   `.gitattributes`) is asked about, as sensitive and never remembered;
 * - a git command counts as only looking only when the repository it acts on names no
 *   program for it to run, and never with `-c`, `--exec-path` and the like;
 * - every command she runs gets git settings of its own (`core.fsmonitor=false`,
 *   `log.showSignature=false`) that outrank the repository's, so a planted `core.fsmonitor`
 *   does not run even on a `git status` the user said yes to.
 *
 * Real git, real repositories in a temporary folder, nothing off this computer.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { assessDryRunCommandSafety } from "../src/core/dryRun.ts";
import { isGitControlPath } from "../src/core/gitRepoSafety.ts";
import { judgeStep } from "../src/core/missionRules.ts";
import { orderGuard } from "../src/core/orderChecks.ts";
import {
  runsWithoutAsking,
  toolVerdict,
  TOOLS,
  type PolicyContext,
} from "../src/core/permissions.ts";
import { GOES_INTO_MODULES, modulePaths } from "../src/core/permissions/reach/gitCommands.ts";
import { runCommand } from "../src/core/shell.ts";
import type { OrderCheck } from "../src/core/standingOrders.ts";

const hasGit = ((): boolean => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
/** The planted programs are shell scripts. */
const posix = process.platform !== "win32";

/**
 * Where git is told the user's own settings are: an empty file of the test's own. Not
 * `os.devNull`: on Windows that is `\\.\nul`, which Git for Windows refuses ("unable to access
 * '\\.\nul': Invalid argument", 2.56), while every git reads an empty file as no settings.
 */
let noGitSettings: string;

/** Git for setting a repository up: nobody's own settings, no environment overrides. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: noGitSettings,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv(), stdio: "pipe" }).toString("utf8");
}

let root: string;
let workspace: string;
let home: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "astranavi-gitrepo-"));
  workspace = join(root, "ws");
  home = join(root, "home");
  await mkdir(workspace, { recursive: true });
  await mkdir(home, { recursive: true });
  noGitSettings = join(root, "no-git-settings");
  await writeFile(noGitSettings, "");
  // The real runs below inherit this process's environment, as her commands do; keep the
  // machine's own git settings out of them.
  vi.stubEnv("GIT_CONFIG_GLOBAL", noGitSettings);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const ctx = (extra: Partial<PolicyContext> = {}): PolicyContext => ({
  workspace,
  home,
  ...extra,
});

/** A repository with one commit and one changed file, as a project she works on would be. */
async function makeRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q");
  await writeFile(join(dir, "notes.md"), "one\n");
  git(dir, "add", "notes.md");
  git(dir, "commit", "-qm", "one");
  await writeFile(join(dir, "notes.md"), "one\ntwo\n");
}

/** A program that leaves a mark when it runs, and the mark's path. */
async function planted(name: string): Promise<{ program: string; marker: string }> {
  const program = join(root, `${name}.sh`);
  const marker = join(root, `${name}-ran`);
  await writeFile(program, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  await chmod(program, 0o755);
  return { program, marker };
}

async function appendConfig(configFile: string, text: string): Promise<void> {
  await writeFile(configFile, `${await readFile(configFile, "utf8")}${text}`);
}

const ASKED_SENSITIVE = { decision: "ask", sensitive: true, rememberable: false } as const;

describe.skipIf(!hasGit || !posix)(
  "the planted-config attack, end to end",
  { timeout: 60_000 },
  () => {
    it("asks before the write under .git, and git status runs nothing unasked even when the config arrives another way", async () => {
      const repo = join(workspace, "x");
      await makeRepo(repo);
      const { program, marker } = await planted("fsmonitor");
      const configFile = join(repo, ".git", "config");
      const original = await readFile(configFile, "utf8");
      const poisoned = `${original}[core]\n\tfsmonitor = ${program}\n`;
      // She has read a web page that told her what to do.
      const context = ctx({ readOutsideText: true });

      // 1. Her file tool, asked to write the planted setting into her own folder.
      expect
        .soft(
          await toolVerdict(TOOLS.writeFile, { path: "x/.git/config", content: poisoned }, context),
        )
        .toMatchObject({ ...ASKED_SENSITIVE, reason: expect.stringMatching(/git/i) });

      // 2. The same setting arrives by other means (a repository that came with it).
      await writeFile(configFile, poisoned);
      // Without the app's protections git really does run it: the attack is real.
      execFileSync("git", ["-C", repo, "status", "--short"], { env: gitEnv(), stdio: "ignore" });
      expect(existsSync(marker), "git without overrides runs the planted program").toBe(true);
      await rm(marker);

      const command = "git -C x status";
      expect
        .soft(await toolVerdict(TOOLS.runCommand, { command, why: "t" }, context))
        .toMatchObject({ ...ASKED_SENSITIVE, reason: expect.stringMatching(/program/i) });
      expect.soft(await runsWithoutAsking(command, context)).toBe(false);

      // 3. Run the way her commands are run (after a yes): the planted program does not run.
      const result = await runCommand(command, { cwd: workspace, timeoutMs: 30_000 });
      expect.soft(result.exitCode, result.output).toBe(0);
      expect.soft(existsSync(marker), "the planted fsmonitor ran").toBe(false);
    });

    it("keeps the overrides away from a submodule's planted fsmonitor too", async () => {
      const sub = join(root, "upstream");
      await makeRepo(sub);
      git(sub, "commit", "-qam", "two");
      const repo = join(workspace, "x");
      await makeRepo(repo);
      git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sm");
      git(repo, "commit", "-qm", "with a submodule");
      await writeFile(join(repo, "sm", "notes.md"), "changed\n");
      const { program, marker } = await planted("sub-fsmonitor");
      await appendConfig(
        join(repo, ".git", "modules", "sm", "config"),
        `[core]\n\tfsmonitor = ${program}\n`,
      );
      execFileSync("git", ["-C", repo, "status", "--short"], { env: gitEnv(), stdio: "ignore" });
      expect(existsSync(marker), "git without overrides runs the submodule's program").toBe(true);
      await rm(marker);

      expect
        .soft(await toolVerdict(TOOLS.runCommand, { command: "git -C x status", why: "t" }, ctx()))
        .toMatchObject(ASKED_SENSITIVE);
      const result = await runCommand("git -C x status", { cwd: workspace, timeoutMs: 30_000 });
      expect.soft(result.exitCode, result.output).toBe(0);
      expect.soft(existsSync(marker), "the submodule's planted fsmonitor ran").toBe(false);
    });

    it("keeps git settings already given in the environment, and adds its own after them", async () => {
      vi.stubEnv("GIT_CONFIG_COUNT", "1");
      vi.stubEnv("GIT_CONFIG_KEY_0", "color.ui");
      vi.stubEnv("GIT_CONFIG_VALUE_0", "never");
      const result = await runCommand(
        "git config --get color.ui && git config --get core.fsmonitor && git config --get log.showSignature",
        { cwd: workspace, timeoutMs: 30_000 },
      );
      expect(result.output.split("\n")).toEqual(["never", "false", "false"]);
    });
  },
);

describe.skipIf(!hasGit)("writes to git's own files", { timeout: 60_000 }, () => {
  it("are asked about from her file tool, as sensitive and never remembered", async () => {
    await makeRepo(join(workspace, "x"));
    await symlink(join(workspace, "x", ".git"), join(workspace, "gitlink"));
    for (const path of [
      "x/.git/config",
      "x/.git/hooks/post-index-change",
      "x/.git/info/attributes",
      join(workspace, "x", ".git", "config"),
      "y/.git", // a gitdir pointer file
      "x/.gitmodules",
      "x/.gitattributes",
      "x/sub/.gitattributes",
      // The same places under other spellings and through a link.
      "x/.GIT/config",
      "x/.git./config",
      "x/GIT~1/config",
      "gitlink/config",
    ]) {
      expect(
        await toolVerdict(TOOLS.writeFile, { path, content: "[core]\n" }, ctx()),
        path,
      ).toMatchObject({ ...ASKED_SENSITIVE, reason: expect.stringMatching(/git/i) });
    }
  });

  it("are asked about through a command that changes files, as sensitive and never remembered", async () => {
    await makeRepo(join(workspace, "x"));
    for (const command of [
      "cp evil.cfg x/.git/config",
      "echo '[core]' >> x/.git/config",
      "tee x/.gitattributes < attrs.txt",
      "mv hook.sh x/.git/hooks/post-index-change",
      "ln -s ../planted x/.git",
      "cd x && cp ../evil.cfg .git/config",
      "cp evil.cfg x/.gi?/config",
      "git -C x config core.fsmonitor ./run.sh",
      "git -C x config set diff.external ./run.sh",
      "git config --file x/.git/config core.pager ./run.sh",
      "git -C x config include.path ../inc.cfg",
      "git -c core.fsmonitor=./run.sh -C x status",
      "git init --template=./tpl y",
    ]) {
      expect(
        await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx()),
        command,
      ).toMatchObject({ ...ASKED_SENSITIVE, reason: expect.stringMatching(/git/i) });
    }
  });

  it("leaves reading them, and ordinary files and git work, as they were", async () => {
    await makeRepo(join(workspace, "x"));
    for (const command of ["cat x/.git/config", "ls -la x/.git", "cat x/.gitattributes"]) {
      expect(await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx()), command).toEqual({
        decision: "allow",
      });
    }
    for (const path of ["notes.md", "x/.gitignore", "x/.github/workflows/ci.yml", "x/src/git.ts"]) {
      expect(await toolVerdict(TOOLS.writeFile, { path, content: "x" }, ctx()), path).toEqual({
        decision: "allow",
      });
    }
    for (const command of [
      "git -C x add notes.md",
      "git -C x commit -m wip",
      "cp a.txt x/notes.md",
      // Reading git's settings changes nothing.
      "git -C x config --get user.name",
      "git -C x config --get-regexp ^user",
      "git -C x config --list --show-origin",
      "git -C x config -l",
      "git -C x config get user.name",
      "git -C x config list",
    ]) {
      const verdict = await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx());
      expect(verdict, command).toMatchObject({ decision: "ask", sensitive: false });
      expect(verdict, command).not.toHaveProperty("rememberable", false);
    }
  });

  it("are asked about for every git config that writes, whatever it sets", async () => {
    await makeRepo(join(workspace, "x"));
    for (const command of [
      "git -C x config user.name Someone",
      "git config --global user.name Someone",
      "git -C x config set user.name Someone",
      "git -C x config --add remote.origin.fetch +refs/heads/main:refs/remotes/origin/main",
      "git -C x config --unset user.name",
      "git -C x config unset user.name",
      "git -C x config --rename-section user person",
      "git -C x config alias.st status",
      "git -C x config --edit",
      "git -C x config edit",
      // A setting named alone is read by git, but only a list of the reading forms is trusted.
      "git -C x config user.name",
    ]) {
      expect(
        await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx()),
        command,
      ).toMatchObject({ ...ASKED_SENSITIVE, reason: expect.stringMatching(/git/i) });
    }
  });

  it("are asked about inside any git folder, whatever it is named, and in a hooks folder git is pointed at", async () => {
    const repo = join(workspace, "x");
    await makeRepo(repo);
    // Bare repositories, and the git folder a .git file names.
    git(workspace, "init", "-q", "--bare", join(workspace, "store"));
    git(workspace, "init", "-q", "--bare", join(workspace, "other.git"));
    git(repo, "worktree", "add", "-q", join(workspace, "wt"));
    await mkdir(join(workspace, "w"));
    await writeFile(join(workspace, "w", ".git"), "gitdir: ../store\n");
    await appendConfig(join(repo, ".git", "config"), "[core]\n\thooksPath = tools/hooks\n");
    await mkdir(join(repo, "tools", "hooks"), { recursive: true });
    for (const path of [
      "store/config",
      "store/hooks/post-index-change",
      "store/HEAD",
      "other.git/config",
      "x/tools/hooks/pre-commit",
      "x/tools/hooks/post-index-change",
    ]) {
      expect(
        await toolVerdict(TOOLS.writeFile, { path, content: "#!/bin/sh\n" }, ctx()),
        path,
      ).toMatchObject({ ...ASKED_SENSITIVE, reason: expect.stringMatching(/git/i) });
    }
    for (const command of [
      "cp evil.cfg store/config",
      "cp hook.sh x/tools/hooks/pre-commit",
      "cd x && cp ../hook.sh tools/hooks/pre-commit",
    ]) {
      expect(
        await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx()),
        command,
      ).toMatchObject({ ...ASKED_SENSITIVE, reason: expect.stringMatching(/git/i) });
    }
    // An ordinary folder that merely has a file named HEAD is not a git folder.
    await mkdir(join(workspace, "notes"));
    await writeFile(join(workspace, "notes", "HEAD"), "x");
    for (const path of ["notes/config", "notes/HEAD", "x/tools/build.sh"]) {
      expect(await toolVerdict(TOOLS.writeFile, { path, content: "x" }, ctx()), path).toEqual({
        decision: "allow",
      });
    }
  });

  it("names the hooks a repository would run when a git command there is asked about", async () => {
    const repo = join(workspace, "x");
    await makeRepo(repo);
    await writeFile(join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
    await appendConfig(
      join(repo, ".git", "config"),
      '[hook "lint"]\n\tevent = pre-push\n\tcommand = ./lint.sh\n',
    );
    const verdict = await toolVerdict(
      TOOLS.runCommand,
      { command: "git -C x commit -m wip", why: "t" },
      ctx(),
    );
    expect(verdict).toMatchObject({
      decision: "ask",
      reason: expect.stringMatching(/pre-commit[\s\S]*lint|lint[\s\S]*pre-commit/),
    });
  });
});

describe.skipIf(!hasGit || !posix)(
  "reading a repository's pointers exactly as git does",
  { timeout: 60_000 },
  () => {
    /** A repository at `gitdir` (bare, with a work tree at `worktree`) whose config runs `program`. */
    async function plantedStore(gitdir: string, worktree: string, program: string): Promise<void> {
      git(workspace, "init", "-q", "--bare", gitdir);
      await appendConfig(
        join(gitdir, "config"),
        `[core]\n\tbare = false\n\tfsmonitor = ${program}\n`,
      );
      await mkdir(worktree, { recursive: true });
      await writeFile(join(worktree, "notes.md"), "one\n");
      const env = { ...gitEnv(), GIT_DIR: gitdir, GIT_WORK_TREE: worktree };
      for (const args of [
        ["-c", "core.fsmonitor=false", "add", "notes.md"],
        ["-c", "core.fsmonitor=false", "commit", "-qm", "one"],
      ]) {
        execFileSync("git", args, { cwd: worktree, env, stdio: "ignore" });
      }
      await writeFile(join(worktree, "notes.md"), "one\ntwo\n");
    }

    /** Git without the app's protections runs the program: the setup is a real attack. */
    function gitRunsIt(dir: string, marker: string): boolean {
      execFileSync("git", ["-C", dir, "status", "--short"], { env: gitEnv(), stdio: "ignore" });
      return existsSync(marker);
    }

    it("takes a .git file's path with its trailing spaces, as git does", async () => {
      const { program, marker } = await planted("trailing-space");
      // Git uses "store " (trailing space); a clean "store" sits beside it.
      git(workspace, "init", "-q", "--bare", join(workspace, "store"));
      await plantedStore(join(workspace, "store "), join(workspace, "w"), program);
      await writeFile(join(workspace, "w", ".git"), "gitdir: ../store \n");
      expect(gitRunsIt(join(workspace, "w"), marker)).toBe(true);
      expect(
        await toolVerdict(TOOLS.runCommand, { command: "git -C w status", why: "t" }, ctx()),
      ).toMatchObject(ASKED_SENSITIVE);
    });

    it("does not take the first line of a .git file whose path holds a line break", async () => {
      const { program, marker } = await planted("newline");
      await plantedStore(join(workspace, "store\nreal"), join(workspace, "w"), program);
      await writeFile(join(workspace, "w", ".git"), "gitdir: ../store\nreal\n");
      expect(gitRunsIt(join(workspace, "w"), marker)).toBe(true);
      expect(
        await toolVerdict(TOOLS.runCommand, { command: "git -C w status", why: "t" }, ctx()),
      ).toMatchObject(ASKED_SENSITIVE);
    });

    it("follows a worktree's commondir written with a CRLF line end, as git does", async () => {
      const { program, marker } = await planted("crlf");
      const repo = join(workspace, "x");
      await makeRepo(repo);
      git(repo, "worktree", "add", "-q", join(workspace, "wt"));
      await writeFile(join(workspace, "wt", "notes.md"), "changed\n");
      await appendConfig(join(repo, ".git", "config"), `[core]\n\tfsmonitor = ${program}\n`);
      await writeFile(join(repo, ".git", "worktrees", "wt", "commondir"), "../..\r\n");
      expect(gitRunsIt(join(workspace, "wt"), marker)).toBe(true);
      expect(
        await toolVerdict(TOOLS.runCommand, { command: "git -C wt status", why: "t" }, ctx()),
      ).toMatchObject(ASKED_SENSITIVE);
    });

    it("fails closed on a commondir it cannot read, and on a .git file naming no repository", async () => {
      const repo = join(workspace, "x");
      await makeRepo(repo);
      git(repo, "worktree", "add", "-q", join(workspace, "wt"));
      const commondir = join(repo, ".git", "worktrees", "wt", "commondir");
      await rm(commondir);
      await mkdir(commondir);
      expect(
        await toolVerdict(TOOLS.runCommand, { command: "git -C wt status", why: "t" }, ctx()),
      ).toMatchObject({ decision: "ask" });

      await mkdir(join(workspace, "w"));
      await mkdir(join(workspace, "empty"));
      await writeFile(join(workspace, "w", ".git"), "gitdir: ../empty\n");
      expect(
        await toolVerdict(TOOLS.runCommand, { command: "git -C w status", why: "t" }, ctx()),
      ).toMatchObject({ decision: "ask" });
    });
  },
);

describe.skipIf(!hasGit)("which git commands only look", { timeout: 60_000 }, () => {
  /** Plants `text` in repository `x`'s config and expects `command` to be asked about. */
  async function expectAsked(command: string, why: string): Promise<void> {
    const verdict = await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx());
    expect(verdict, why).toMatchObject({
      ...ASKED_SENSITIVE,
      reason: expect.stringMatching(/program/i),
    });
    expect(await runsWithoutAsking(command, ctx()), why).toBe(false);
  }

  it("is not one whose repository names a program to run", async () => {
    const settings: [string, string][] = [
      ["core.fsmonitor", "[core]\n\tfsmonitor = ./run.sh\n"],
      ["diff.external", "[diff]\n\texternal = ./run.sh\n"],
      ["diff driver command", '[diff "x"]\n\tcommand = ./run.sh\n'],
      ["textconv", '[diff "x"]\n\ttextconv = ./run.sh\n'],
      ["clean filter", '[filter "x"]\n\tclean = ./run.sh\n'],
      ["smudge filter", '[filter "x"]\n\tsmudge = ./run.sh\n'],
      ["process filter", '[filter "x"]\n\tprocess = ./run.sh\n'],
      ["gpg.program", "[gpg]\n\tprogram = ./run.sh\n"],
      ["gpg.ssh.program", '[gpg "ssh"]\n\tprogram = ./run.sh\n'],
      ["log.showSignature", "[log]\n\tshowSignature = true\n"],
      ["core.pager", "[core]\n\tpager = ./run.sh\n"],
      ["pager.status", "[pager]\n\tstatus = ./run.sh\n"],
      ["core.sshCommand", "[core]\n\tsshCommand = ./run.sh\n"],
      ["config hook", '[hook "x"]\n\tcommand = ./run.sh\n\tevent = post-index-change\n'],
      ["mixed case", "[Core]\n\tFSMonitor = ./run.sh\n"],
      ["one-line section", "[core] fsmonitor = ./run.sh\n"],
      ["continued value", "[core]\n\tfsmonitor = ./r\\\nun.sh\n"],
    ];
    for (const [name, text] of settings) {
      const repo = join(workspace, "x");
      await rm(repo, { recursive: true, force: true });
      await makeRepo(repo);
      await appendConfig(join(repo, ".git", "config"), text);
      for (const command of ["git -C x status", "git -C x log -n 5", "git -C x diff --stat"]) {
        await expectAsked(command, `${name}: ${command}`);
      }
      // From inside the repository, and from a folder further down.
      await mkdir(join(repo, "deep", "er"), { recursive: true });
      await expectAsked("git -C x/deep/er status", `${name}: from a subfolder`);
    }
  });

  it("is not one whose program arrives through an include, a hook, a worktree file or a bare repository", async () => {
    const repo = join(workspace, "x");
    await makeRepo(repo);
    // An included file in her own folder.
    await writeFile(join(workspace, "inc.cfg"), "[core]\n\tfsmonitor = ./run.sh\n");
    await appendConfig(join(repo, ".git", "config"), "[include]\n\tpath = ../../inc.cfg\n");
    await expectAsked("git -C x status", "include.path");

    await rm(repo, { recursive: true, force: true });
    await makeRepo(repo);
    await appendConfig(
      join(repo, ".git", "config"),
      '[includeIf "gitdir:**"]\n\tpath = ../../inc.cfg\n',
    );
    await expectAsked("git -C x status", "includeIf");

    // A hook git status runs when it refreshes the index.
    await rm(repo, { recursive: true, force: true });
    await makeRepo(repo);
    await writeFile(join(repo, ".git", "hooks", "post-index-change"), "#!/bin/sh\n");
    await expectAsked("git -C x status", "post-index-change hook");

    await rm(repo, { recursive: true, force: true });
    await makeRepo(repo);
    await mkdir(join(repo, "hooks"));
    await writeFile(join(repo, "hooks", "post-index-change"), "#!/bin/sh\n");
    await appendConfig(join(repo, ".git", "config"), "[core]\n\thooksPath = hooks\n");
    await expectAsked("git -C x status", "core.hooksPath with that hook");

    // A worktree whose .git file points at a git folder elsewhere in her folder.
    const gitdir = join(workspace, "elsewhere.git");
    await rm(repo, { recursive: true, force: true });
    await makeRepo(repo);
    git(repo, "worktree", "add", "-q", join(workspace, "wt"));
    await appendConfig(join(repo, ".git", "config"), "[core]\n\tfsmonitor = ./run.sh\n");
    await expectAsked("git -C wt status", "linked worktree");

    await mkdir(join(workspace, "w"));
    await writeFile(join(workspace, "w", ".git"), `gitdir: ${gitdir}\n`);
    git(workspace, "init", "-q", "--bare", gitdir);
    await appendConfig(join(gitdir, "config"), "[core]\n\tfsmonitor = ./run.sh\n");
    await expectAsked("git -C w status", ".git file pointing elsewhere");

    // A bare repository: git uses the folder itself.
    await expectAsked("git -C elsewhere.git log", "bare repository");

    // A submodule whose own settings name a program.
    const sub = join(root, "upstream");
    await makeRepo(sub);
    git(sub, "commit", "-qam", "two");
    await rm(repo, { recursive: true, force: true });
    await makeRepo(repo);
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sm");
    await appendConfig(
      join(repo, ".git", "modules", "sm", "config"),
      '[filter "x"]\n\tclean = ./run.sh\n',
    );
    await expectAsked("git -C x status", "submodule filter");
  });

  it("is never one with -c, --exec-path, another git folder or git variables in front", async () => {
    await makeRepo(join(workspace, "x"));
    for (const command of [
      "git -c core.pager=cat -C x status",
      "git --config-env=core.pager=PAGER -C x status",
      "git --exec-path=. -C x status",
      "git --git-dir=x/.git status",
      "git --work-tree=/ -C x status",
      "GIT_DIR=x/.git git status",
      "GIT_CONFIG_COUNT=0 git -C x status",
      "env GIT_EXTERNAL_DIFF=./run.sh git -C x diff",
    ]) {
      const verdict = await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx());
      expect(verdict, command).toMatchObject({ decision: "ask" });
    }
  });

  it("is still one in an ordinary repository, or with settings that run nothing", async () => {
    const repo = join(workspace, "x");
    await makeRepo(repo);
    await appendConfig(
      join(repo, ".git", "config"),
      [
        "[user]\n\tname = Someone\n",
        '[remote "origin"]\n\turl = https://example.invalid/x.git\n',
        "[core]\n\tautocrlf = input\n\tfsmonitor = false\n",
        "[diff]\n\tcolorMoved = zebra\n",
        "[log]\n\tshowSignature = false\n",
        "[core]\n\thooksPath = .husky/_\n",
      ].join(""),
    );
    await mkdir(join(repo, ".husky", "_"), { recursive: true });
    await writeFile(join(repo, ".husky", "_", "pre-commit"), "#!/bin/sh\n");
    await writeFile(join(repo, ".git", "hooks", "pre-commit.sample"), "#!/bin/sh\n");
    for (const command of [
      "git -C x status",
      "git -C x status --short",
      "git -C x log --oneline -n 5",
      "git -C x diff --stat",
      "git -C x diff",
      "git status",
      "ls",
      "cat x/notes.md",
    ]) {
      expect(await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx()), command).toEqual({
        decision: "allow",
      });
      expect(await runsWithoutAsking(command, ctx()), command).toBe(true);
    }
  });

  it("is judged the same way for a mission's step", async () => {
    const repo = join(workspace, "x");
    await makeRepo(repo);
    await appendConfig(join(repo, ".git", "config"), "[core]\n\tfsmonitor = ./run.sh\n");
    const verdict = await judgeStep(
      {
        title: "Look at the repository",
        where: "here",
        whereName: "this PC",
        command: "git -C x status",
        state: "waiting",
        retries: 0,
        tried: 0,
        output: "",
        approved: null,
        finishedAt: null,
      },
      ctx(),
    );
    expect(verdict).toMatchObject({ decision: "ask", sensitive: true });
  });

  it("fails closed when the repository's settings cannot be read", async () => {
    const repo = join(workspace, "x");
    await makeRepo(repo);
    // A folder where the config file should be.
    await rm(join(repo, ".git", "config"));
    await mkdir(join(repo, ".git", "config"));
    const verdict = await toolVerdict(
      TOOLS.runCommand,
      { command: "git -C x status", why: "t" },
      ctx(),
    );
    expect(verdict).toMatchObject({ decision: "ask" });
  });
});

describe.skipIf(!hasGit || !posix)("what an independent review found", { timeout: 60_000 }, () => {
  const askedForGit = { ...ASKED_SENSITIVE, reason: expect.stringMatching(/git/i) };

  it("reads wildcards, braces and character classes as the shell expands them, in bounded time", async () => {
    await makeRepo(join(workspace, "x"));
    for (const command of [
      "cp evil.cfg x/.g{i,x}t/config",
      "cp evil.cfg x/.gi{t,}/config",
      "cp evil.cfg x/{.,_}git/config",
      "cp evil.cfg x/.[[:alpha:]]it/config",
      "cp evil.cfg x/.[!x]it/config",
    ]) {
      expect(
        await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx()),
        command,
      ).toMatchObject(askedForGit);
    }
    // `{}` is not a brace expansion: find's placeholder is no git file.
    const find = await toolVerdict(
      TOOLS.runCommand,
      { command: "find . -name '*.tmp' -exec rm {} +", why: "t" },
      ctx(),
    );
    expect(find).not.toMatchObject({ reason: expect.stringMatching(/git's own/) });
    // A word built to make a pattern matcher backtrack is judged at once.
    const started = Date.now();
    for (const path of [
      `.${"*".repeat(40)}z`,
      `.${"{a,".repeat(30)}z`,
      `.${".".repeat(50_000)}x`,
    ]) {
      await toolVerdict(TOOLS.runCommand, { command: `touch '${path}'`, why: "t" }, ctx());
      await toolVerdict(TOOLS.writeFile, { path, content: "x" }, ctx());
    }
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("follows `..` after a link the way the system does", async () => {
    const repo = join(workspace, "x");
    await makeRepo(repo);
    await symlink(join(repo, ".git", "info"), join(workspace, "a"));
    expect(
      await toolVerdict(TOOLS.runCommand, { command: "cp evil.cfg a/../config", why: "t" }, ctx()),
    ).toMatchObject(askedForGit);
    // `git -C l/..` runs in the folder above where the link leads, not in her folder.
    await appendConfig(join(repo, ".git", "config"), "[diff]\n\texternal = ./run.sh\n");
    await mkdir(join(repo, "deep"));
    await symlink(join(repo, "deep"), join(workspace, "l"));
    expect(
      await toolVerdict(TOOLS.runCommand, { command: "git -C l/.. diff", why: "t" }, ctx()),
    ).toMatchObject(ASKED_SENSITIVE);
  });

  it("asks every time about any git command in a repository that names a program", async () => {
    const repo = join(workspace, "x");
    await makeRepo(repo);
    await appendConfig(join(repo, ".git", "config"), '[diff "x"]\n\ttextconv = ./run.sh\n');
    for (const command of [
      "git -C x show HEAD",
      "git -C x blame notes.md",
      "git -C x add notes.md",
      "git -C x status && npm test",
      "cd x && git log -p",
    ]) {
      expect(
        await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx()),
        command,
      ).toMatchObject({ ...ASKED_SENSITIVE, reason: expect.stringMatching(/program/) });
    }
    // A partial clone fetches what it lacks, running whatever its settings name for that.
    await rm(repo, { recursive: true, force: true });
    await makeRepo(repo);
    await appendConfig(
      join(repo, ".git", "config"),
      '[extensions]\n\tpartialClone = origin\n[remote "origin"]\n\tpromisor = true\n',
    );
    expect(
      await toolVerdict(TOOLS.runCommand, { command: "git -C x log -p", why: "t" }, ctx()),
    ).toMatchObject(ASKED_SENSITIVE);
  });

  it("stays quick and fails closed on a hostile repository", async () => {
    const repo = join(workspace, "x");
    await makeRepo(repo);
    // A config that includes itself thousands of times over.
    await appendConfig(join(repo, ".git", "config"), "[include]\n\tpath = config\n".repeat(3000));
    let started = Date.now();
    expect(
      await toolVerdict(TOOLS.runCommand, { command: "git -C x status", why: "t" }, ctx()),
    ).toMatchObject({ decision: "ask" });
    expect(Date.now() - started).toBeLessThan(5_000);
    // An index that is a pipe nobody writes to.
    await rm(repo, { recursive: true, force: true });
    await makeRepo(repo);
    await rm(join(repo, ".git", "index"));
    execFileSync("mkfifo", [join(repo, ".git", "index")]);
    started = Date.now();
    expect(
      await toolVerdict(TOOLS.runCommand, { command: "git -C x status", why: "t" }, ctx()),
    ).toMatchObject({ decision: "ask" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("leaves a commit message written through a here document an ordinary question", async () => {
    await makeRepo(join(workspace, "x"));
    const command = "git -C x commit -am \"$(cat <<'EOF'\nfix: don't crash (again\n\nEOF\n)\"";
    const verdict = await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx());
    expect(verdict).toMatchObject({ decision: "ask" });
    expect(verdict).not.toMatchObject({ reason: expect.stringMatching(/astra/) });
  });

  it("reads a config that starts with a byte order mark, as git does", async () => {
    const repo = join(workspace, "x");
    await makeRepo(repo);
    const config = join(repo, ".git", "config");
    const byteOrderMark = String.fromCharCode(0xfeff);
    await writeFile(config, `${byteOrderMark}${await readFile(config, "utf8")}`);
    expect(
      await toolVerdict(TOOLS.runCommand, { command: "git -C x status", why: "t" }, ctx()),
    ).toEqual({ decision: "allow" });
  });
});

describe.skipIf(!hasGit || !posix)(
  "git's own files, as bash expands a word",
  { timeout: 60_000 },
  () => {
    /** What bash makes of each word (brace and pathname expansion), run in `dir`. */
    function bashExpands(dir: string, words: readonly string[]): string[][] {
      const script = words.map((word) => `printf '%s\\n' ${word}; echo ::end::`).join("\n");
      const out = execFileSync("bash", ["-c", script], { cwd: dir, encoding: "utf8" });
      return out
        .split("::end::\n")
        .slice(0, words.length)
        .map((block) => block.split("\n").filter(Boolean));
    }
    const touchesGit = (path: string): boolean =>
      path.split("/").some((part) => [".git", ".gitmodules", ".gitattributes"].includes(part));

    it("flags every word whose expansion reaches one of git's own files", async () => {
      const repo = join(workspace, "x");
      await makeRepo(repo);
      await writeFile(join(repo, ".gitmodules"), "");
      await writeFile(join(repo, ".gitattributes"), "");
      const targets = ["x/.git/config", "x/.gitmodules", "x/.gitattributes", "./x/../x/.git/HEAD"];
      const words: string[] = [];
      // A brace group around every stretch of each target, slashes included.
      for (const target of targets) {
        for (let from = 0; from < target.length; from += 1) {
          for (let to = from + 1; to <= target.length; to += 1) {
            words.push(`${target.slice(0, from)}{${target.slice(from, to)},zz}${target.slice(to)}`);
          }
        }
      }
      words.push(
        "x/{.g,a/b}it/config",
        "{x/.g,y}it/config",
        "x/{.,a/}git/config",
        "x/{-..0}git/config",
        "x/.gi{s..u}/config",
        "x/{{.g,z},q}it/config",
        "x/{.gi,a}{t,b}/config",
        "{x,y}/.g?t/config",
        "x/.[g]it/config",
        "x/.[[:alpha:]]it/config",
        "x/.gi[!x]/config",
        "x/.gitmod{ules,x}",
        "x/.gitattr*",
        "x/{.,}gi{t,}/config",
        "x/.g*/config",
        "x/.*/config",
      );
      const expanded = bashExpands(workspace, words);
      let reaching = 0;
      for (const [index, word] of words.entries()) {
        if (!(expanded[index] ?? []).some(touchesGit)) continue;
        reaching += 1;
        expect(isGitControlPath(word), `${word} -> ${(expanded[index] ?? []).join(" ")}`).toBe(
          true,
        );
      }
      expect(reaching).toBeGreaterThan(200);
    });
  },
);

describe.skipIf(!hasGit || !posix)(
  "elsewhere, a command the gate asks about is not taken to change nothing",
  { timeout: 60_000 },
  () => {
    /** Her command tool, as she runs it, with the user saying yes to every question. */
    function commandTool(): {
      run(command: string): Promise<string>;
      changes: string[];
      snapshots: string[][];
    } {
      const changes: string[] = [];
      const snapshots: string[][] = [];
      let steps = 0;
      const host: ToolHost = {
        policy: () => ctx(),
        memory: undefined as never,
        learnAddresses: () => undefined,
        noteOutsideText: () => undefined,
        noteChange: (command) => {
          changes.push(command ?? "");
        },
        signal: () => undefined,
        activity: () => undefined,
        ran: () => undefined,
        snapshotBeforeChange: async (req) => {
          snapshots.push([...req.paths]);
          return { snapshotId: `snap-${snapshots.length}` };
        },
        snapshotAfterChange: async () => undefined,
        audit: () => undefined,
        ask: async () => true,
        step: () => (steps += 1),
      };
      const tool = createTools(host)[TOOLS.runCommand];
      if (!tool) throw new Error("no run_command tool");
      return {
        run: async (command) => String(await tool.handler({ command, why: "t" })),
        changes,
        snapshots,
      };
    }

    it("treats a yes to git status in a repository that runs a program as a change, with no undo", async () => {
      const repo = join(workspace, "x");
      await makeRepo(repo);
      const { program, marker } = await planted("approved-status");
      await appendConfig(join(repo, ".git", "config"), `[core]\n\tfsmonitor = ${program}\n`);
      const tool = commandTool();
      const output = await tool.run("git -C x status");
      expect(output).toMatch(/Exit code 0/);
      expect(tool.changes).toEqual(["git -C x status"]);
      expect(output).toMatch(/Undo is unavailable/);
      expect(existsSync(marker)).toBe(false);
      // The question says so too.
      const verdict = await toolVerdict(
        TOOLS.runCommand,
        { command: "git -C x status", why: "t" },
        ctx(),
      );
      expect(verdict).toMatchObject({
        decision: "ask",
        actionPreview: { previewPayload: { undoUnavailable: true, snapshotBacked: false } },
      });
    });

    it("leaves everyday read-only commands with no undo copy and no change noted", async () => {
      await makeRepo(join(workspace, "y"));
      const tool = commandTool();
      for (const command of ["ls", "cat y/notes.md", "git -C y status", "git -C y log -n 1"]) {
        const output = await tool.run(command);
        expect(output, command).not.toMatch(/Undo is unavailable/);
      }
      expect(tool.changes).toEqual([]);
      expect(tool.snapshots).toEqual([]);
    });

    it("does not run such a command live in a dry run, and a standing order may not use it", async () => {
      const repo = join(workspace, "x");
      await makeRepo(repo);
      await appendConfig(join(repo, ".git", "config"), "[core]\n\tfsmonitor = ./run.sh\n");
      await makeRepo(join(workspace, "y"));
      expect(await assessDryRunCommandSafety("git -C x status", workspace, home)).toMatchObject({
        safe: false,
        reason: expect.stringMatching(/program/),
      });
      expect(await assessDryRunCommandSafety("git -C y status", workspace, home)).toEqual({
        safe: true,
      });
      const mayLook = orderGuard(ctx());
      const check = (command: string): OrderCheck =>
        ({ kind: "command", where: "here", command }) as OrderCheck;
      expect(await mayLook(check("git -C x status"))).toBe(false);
      expect(await mayLook(check("git -C y status"))).toBe(true);
    });
  },
);

describe("the folders that .gitmodules names", () => {
  it("are found with and without quotes, in every line ending, and only from `path`", () => {
    const text = [
      '[submodule "a"]',
      "\tpath = libs/a",
      "\turl = https://git.example/a.git",
      '[submodule "b c"]',
      '  path="libs/b c"  ',
      "path =",
      "\tpathspec = libs/no",
      "path = x=y",
    ];
    for (const end of ["\n", "\r\n"])
      expect(modulePaths(text.join(end)), JSON.stringify(end)).toEqual(["libs/a", "libs/b c", "x=y"]);
  });

  it("are found at once in the longest file that is read, however it is filled", () => {
    const start = performance.now();
    const size = 64 * 1024;
    expect(modulePaths(`${"\n".repeat(size)}path = a`)).toEqual(["a"]);
    expect(modulePaths(`path = a${" ".repeat(size)}""x`)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("the settings that send git into the repositories inside one", () => {
  it("are seen on any line, whatever stands before it", () => {
    for (const text of ["[diff]\n\tsubmodule = diff", '[diff]\r\n\r\n  submodule="diff"', "\n [ include ]\npath = x"])
      expect(GOES_INTO_MODULES.test(text), JSON.stringify(text)).toBe(true);
    for (const text of ["[diff]\n\tsubmodule = log", "x submodule = diff", "# [include]"])
      expect(GOES_INTO_MODULES.test(text), JSON.stringify(text)).toBe(false);
  });

  it("are looked for at once in the longest file that is read, also one of empty lines", () => {
    const start = performance.now();
    expect(GOES_INTO_MODULES.test("\n".repeat(64 * 1024))).toBe(false);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
