import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, resolve } from "node:path";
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
 * 2. A call that reads or writes files, the copy's or the owner's, runs in a git folder of our
 *    own (`worktreeOwnRepository.ts`), with the settings the project had before the worker
 *    started; `CopyRecords` keeps those out of its reach. The copy's own `.git` is only ever read
 *    as data (`worktreeRecords.ts`), and git is never sent into a repository inside the copy
 *    (`addAll` in `worktreeIndex.ts`). The owner's own filters are started in his folder, not
 *    among the worker's files (`filtersForCopy`).
 * 3. What is left runs in the owner's repository, or on what that notes about the copy
 *    (`CopyRecord`): questions about commits, and moving or deleting a branch, with the hooks
 *    that settings name switched off (`hooksOff`).
 */

const GIT_TIMEOUT_MS = 30_000;
/** Reading or writing every changed file takes longer than a question does. */
export const GIT_FILES_TIMEOUT_MS = 120_000;
/** Enough for the names of a million files. Only what git really prints takes memory. */
const GIT_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

/**
 * The hooks that git runs for the commands used here. The newest versions of it know this switch
 * for hooks that settings name; for those in between see `hooksOff` in `worktreeSettings.ts`.
 */
const HOOK_EVENTS = [
  "post-checkout",
  "post-index-change",
  "post-merge",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "reference-transaction",
] as const;

/**
 * A folder for hooks that is not there and that no program can make. Git LFS writes hooks of its
 * own into this folder each time it runs as a filter. It takes a path without a drive on Windows
 * for one inside the work tree, so there it is one below a file.
 */
export function noHooksFolder(platform: NodeJS.Platform, program: string): string {
  return platform === "win32" ? `${program}/none` : "/dev/null";
}

const FIXED_SETTINGS: readonly string[] = [
  "core.fsmonitor=false",
  `core.hooksPath=${noHooksFolder(process.platform, process.execPath)}`,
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
  // A second list of which commit follows which, that git takes on trust.
  "core.commitGraph=false",
  // It has git start `gpg.program` for each signed commit that a history comes to.
  "log.showSignature=false",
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
  // `info/grafts` gives a commit other parents than it has. There is no such file.
  GIT_GRAFT_FILE: "/dev/null/none",
  // Some of git's warnings are read, so they must come in English.
  LANGUAGE: "en",
};

/** For making a copy: a partial clone may still have to fetch some of the project's files. */
export const MAY_FETCH: Readonly<Record<string, string>> = {
  GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh",
  GIT_NO_LAZY_FETCH: "0",
};

/**
 * What of the app's own `GIT_*` variables is passed on; the rest could name another repository.
 * With `GIT_LFS_SKIP_SMUDGE` the owner has said that large files are not to be fetched.
 */
const KEPT_VARIABLE =
  /^GIT_(?:CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)|EXEC_PATH|ASKPASS|LFS_(?:SKIP_SMUDGE|SKIP_DOWNLOAD_ERRORS|SET_LOCKABLE_READONLY)|(?:SSL|SSH|HTTP|PROXY)(?:_.*)?)$/;

export interface GitExecOptions {
  cwd: string;
  timeoutMs?: number;
  env?: Readonly<Record<string, string>>;
  /** Written to the command's standard input. */
  input?: string;
  /** `input` and `stdout` hold file names, one character for each byte: see `GitPath`. */
  bytes?: boolean;
}

export interface GitOutput {
  stdout: string;
  stderr: string;
}

/** The `cause` of the error that a failed call ends in; its message has the start of `stderr`. */
export interface GitFailure {
  stderr: string;
  timedOut: boolean;
}

export function failureOf(error: unknown): GitFailure {
  const cause =
    error instanceof Error ? (error.cause as Partial<GitFailure> | undefined) : undefined;
  return {
    stderr: cause?.stderr ?? (error instanceof Error ? error.message : String(error)),
    timedOut: cause?.timedOut === true,
  };
}

/** Fails with an Error whose `cause` is a `GitFailure`. */
export type GitExecRunner = (
  args: readonly string[],
  options: GitExecOptions,
) => Promise<GitOutput>;

function gitEnvironment(own: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env)
    .filter(([name]) => !/^GIT_/i.test(name) || KEPT_VARIABLE.test(name))
    .map(([name, value]) => {
      if (!/^path$/i.test(name)) return [name, value];
      // Any other entry is looked up from the folder a filter runs in, which may be a worker's.
      const isFixed = (folder: string): boolean => isAbsolute(folder.replace(/^"/, ""));
      return [name, (value ?? "").split(delimiter).filter(isFixed).join(delimiter)];
    });
  return withGitSafetySettings({ ...Object.fromEntries(inherited), ...FIXED_ENV, ...own });
}

/** How git is started, for a call that needs its output as it comes. All others use `runGit`. */
export function gitCommand(
  args: readonly string[],
  cwd: string,
  env?: Readonly<Record<string, string>>,
): { args: string[]; options: { cwd: string; env: NodeJS.ProcessEnv; windowsHide: true } } {
  return {
    args: ["-C", cwd, ...FIXED_ARGS, ...args],
    // Windows looks for a program in the folder it is started in first, and `cwd` may hold a
    // git.exe that a worker wrote.
    options: { cwd: dirname(process.execPath), env: gitEnvironment(env), windowsHide: true },
  };
}

export function runGit(args: readonly string[], options: GitExecOptions): Promise<GitOutput> {
  const encoding = options.bytes ? "latin1" : "utf8";
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const command = gitCommand(args, options.cwd, options.env);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      "git",
      command.args,
      {
        ...command.options,
        timeout: timeoutMs,
        maxBuffer: GIT_MAX_OUTPUT_BYTES,
        encoding,
      },
      (error, stdout, said) => {
        const stderr = options.bytes ? Buffer.from(said, "latin1").toString("utf8") : said;
        if (error) {
          const timedOut =
            error.killed === true && error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
          const detail = timedOut
            ? `it did not finish within ${Math.round(timeoutMs / 1000)} seconds`
            : (stderr || error.message || "git command failed").trim().slice(0, 400);
          const name = args.find((arg, i) => arg !== "-c" && args[i - 1] !== "-c") ?? "";
          const cause: GitFailure = { stderr, timedOut };
          rejectPromise(new Error(`git ${name} failed: ${detail}`, { cause }));
          return;
        }
        resolvePromise({ stdout, stderr });
      },
    );
    if (options.input !== undefined) {
      // A command that fails early closes its input; its exit says what was wrong.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input, encoding);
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
  /**
   * Where commands start, if not in `dir`: a folder of the owner's, or a copy for the one command
   * that finds a file's attributes only from there (`takeLargeFiles`).
   */
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string>>;
}

interface CallOptions {
  timeoutMs?: number;
  env?: Readonly<Record<string, string>>;
  input?: string;
  bytes?: boolean;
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

  /** In a git folder of our own; the only calls that read or write files of a project. */
  inOwn(
    own: OwnRepository,
    args: readonly string[],
    options: CallOptions = {},
  ): Promise<GitOutput> {
    const cwd = own.cwd ?? own.dir;
    return this.exec(args, { ...options, cwd, env: { ...own.env, ...options.env } });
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
