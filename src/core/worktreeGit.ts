import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { withGitSafetySettings } from "./gitRepoSafety.ts";

/**
 * The one way git is run on a worker's copy and on the project the copy belongs to.
 *
 * A copy is hostile input. Git starts programs that a repository's settings name (filters, merge
 * drivers, fsmonitor, hooks, transports), and a worker can write settings: in a repository it
 * puts inside its copy, and, where nothing confines it, in the project's own `.git/config`. So:
 *
 * 1. Every call goes through `WorktreeGit`, and from there through `runGit`, which gives each one
 *    the same settings and environment. None of them needs a network, a prompt or an editor.
 * 2. A call that reads the copy's files runs in a git folder of our own (`makeOwnRepository` in
 *    `worktreeSettings.ts`), with the settings the project had before the worker started. The
 *    copy's own `.git` is only ever read as data (`worktreeRecords.ts`), and git is never sent
 *    into a repository inside the copy.
 * 3. Everything else runs in the owner's folder, or on what the owner's repository notes about
 *    the copy (`CopyRecord`). Where such a call writes or compares files, filters that were set
 *    up after the worker started are switched off (`laterFiltersOff`).
 */

const GIT_TIMEOUT_MS = 30_000;
/** Reading or writing every changed file takes longer than a question does. */
export const GIT_FILES_TIMEOUT_MS = 120_000;
/** Enough for the names of a million files. Only what git really prints takes memory. */
const GIT_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

/** Hooks that git runs for the commands used here. Newer versions of it also take them from settings. */
const HOOK_EVENTS = [
  "post-checkout",
  "post-index-change",
  "post-merge",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "reference-transaction",
] as const;

const FIXED_SETTINGS: readonly string[] = [
  "core.fsmonitor=false",
  "core.hooksPath=/dev/null",
  ...HOOK_EVENTS.map((event) => `hook.${event}.enabled=false`),
  "protocol.ext.allow=never",
  "submodule.recurse=false",
  // Git would tidy the owner's repository in the background, with programs of its settings.
  "gc.auto=0",
  "maintenance.auto=false",
  // File names are shown as they are; git would write "caf\303\251.txt" for an accent.
  "core.quotePath=false",
  // With this on, git marks each file it takes in as one it need not look at again.
  "core.ignoreStat=false",
];
const FIXED_ARGS: readonly string[] = FIXED_SETTINGS.flatMap((setting) => ["-c", setting]);

const FIXED_ENV: Readonly<Record<string, string>> = {
  // No way to another repository, so nothing a remote's settings name is started either.
  GIT_ALLOW_PROTOCOL: "none",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_EDITOR: ":",
  GIT_PAGER: "cat",
  // Nobody asked for the owner's index to be written when his folder is only looked at.
  GIT_OPTIONAL_LOCKS: "0",
  // `refs/replace` makes git show other content than the one a number stands for.
  GIT_NO_REPLACE_OBJECTS: "1",
  // Some of git's warnings are read, so they must come in English.
  LANGUAGE: "en",
};

/** For making a copy: a partial clone may still have to fetch some of the project's files. */
export const MAY_FETCH: Readonly<Record<string, string>> = {
  GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh",
  GIT_NO_LAZY_FETCH: "0",
};

/** What of the app's own `GIT_*` variables is passed on; the rest could name another repository. */
const KEPT_VARIABLE =
  /^GIT_(?:CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)|EXEC_PATH|ASKPASS|(?:SSL|SSH|HTTP|PROXY)(?:_.*)?)$/;

export interface GitExecOptions {
  cwd: string;
  timeoutMs?: number;
  env?: Readonly<Record<string, string>>;
  /** Written to the command's standard input. */
  input?: string;
}

export interface GitOutput {
  stdout: string;
  stderr: string;
}

/** Fails with an Error whose `cause` is all that git wrote about it; the message has the start. */
export type GitExecRunner = (
  args: readonly string[],
  options: GitExecOptions,
) => Promise<GitOutput>;

function gitEnvironment(own: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(
    ([name]) => !/^GIT_/i.test(name) || KEPT_VARIABLE.test(name),
  );
  return withGitSafetySettings({ ...Object.fromEntries(inherited), ...FIXED_ENV, ...own });
}

export function runGit(args: readonly string[], options: GitExecOptions): Promise<GitOutput> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      "git",
      ["-C", options.cwd, ...FIXED_ARGS, ...args],
      {
        // Windows looks for a program in the folder it is started in first, and `options.cwd` may
        // hold a git.exe that a worker wrote.
        cwd: dirname(process.execPath),
        env: gitEnvironment(options.env),
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_OUTPUT_BYTES,
        encoding: "utf8",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || error.message || "git command failed").trim().slice(0, 400);
          const command = args.find((arg, i) => arg !== "-c" && args[i - 1] !== "-c") ?? "";
          rejectPromise(new Error(`git ${command} failed: ${detail}`, { cause: stderr }));
          return;
        }
        resolvePromise({ stdout, stderr });
      },
    );
    if (options.input !== undefined) {
      // A command that fails early closes its input; its exit says what was wrong.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    }
  });
}

/** Where the owner's repository keeps a copy's HEAD, index and history, and its own objects. */
export interface CopyRecord {
  readonly adminDir: string;
  readonly commonDir: string;
}

/** A git folder of our own that only borrows a repository's objects; see `makeOwnRepository`. */
export interface OwnRepository {
  readonly dir: string;
  readonly env: Readonly<Record<string, string>>;
}

interface CallOptions {
  timeoutMs?: number;
  env?: Readonly<Record<string, string>>;
  input?: string;
}

export class WorktreeGit {
  private readonly exec: GitExecRunner;

  constructor(exec: GitExecRunner = runGit) {
    this.exec = exec;
  }

  /** In a folder of the owner's. */
  inProject(cwd: string, args: readonly string[], options: CallOptions = {}): Promise<GitOutput> {
    return this.exec(args, { ...options, cwd });
  }

  /** On a copy's HEAD, branch and history, without its files. */
  onRecord(
    record: CopyRecord,
    args: readonly string[],
    options: CallOptions = {},
  ): Promise<GitOutput> {
    const cwd = record.adminDir;
    return this.exec(args, { ...options, cwd, env: { ...options.env, GIT_DIR: cwd } });
  }

  /** In a git folder of our own; the only calls that see a worker's files. */
  inOwn(
    own: OwnRepository,
    args: readonly string[],
    options: CallOptions = {},
  ): Promise<GitOutput> {
    return this.exec(args, { ...options, cwd: own.dir, env: { ...own.env, ...options.env } });
  }

  async commitOf(cwd: string, ref: string): Promise<string | null> {
    return this.inProject(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).then(
      ({ stdout }) => stdout.trim() || null,
      () => null,
    );
  }

  /** The branch a folder of the owner's is on, or null when its HEAD is detached. */
  async currentBranch(cwd: string): Promise<string | null> {
    return this.inProject(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then(
      ({ stdout }) => stdout.trim() || null,
      () => null,
    );
  }

  /** The last commit two commits have in common; null when there is none. */
  async sharedCommit(cwd: string, a: string | null, b: string | null): Promise<string | null> {
    if (!a || !b) return null;
    if (a === b) return a;
    return this.inProject(cwd, ["merge-base", a, b]).then(
      ({ stdout }) => stdout.trim() || null,
      () => null,
    );
  }

  async isAncestor(cwd: string, older: string, newer: string): Promise<boolean> {
    return this.inProject(cwd, ["merge-base", "--is-ancestor", older, newer]).then(
      () => true,
      () => false,
    );
  }

  /** The folder git keeps a repository's branches and objects in, shared by all its worktrees. */
  async commonDirOf(cwd: string): Promise<string | null> {
    try {
      const { stdout } = await this.inProject(cwd, ["rev-parse", "--git-common-dir"]);
      return stdout.trim() ? await realpath(resolve(cwd, stdout.trim())) : null;
    } catch {
      return null;
    }
  }
}
