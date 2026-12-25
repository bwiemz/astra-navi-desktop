import { spawn, type ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import type { NamedPlace } from "../../exclusionPolicy/privateFolders.ts";
import { gitRepositoryRunsPrograms, withGitSafetySettings } from "../../gitRepoSafety.ts";
import type { GitNames } from "./operands.ts";

/**
 * Asks git which files a command would show, by their names alone, and looks for a private one.
 *
 * This runs before the user is asked anything, in a repository that may be anyone's. So git is
 * not run in one whose settings name a program, nor in one on another machine. In any other,
 * only git's own commands that print names are run (see `keptNames.ts`), without what git might
 * still start by itself: a file system monitor, a signature check, a diff program, or a
 * transport to get the rest of a repository that was fetched in part.
 */

export interface KeptFilesFound {
  /** A private file git named, and whether it surely counts. */
  found: { named: NamedPlace; sure: boolean } | null;
  /** False when git could not say, or not in time. */
  complete: boolean;
  /** False when there is no repository, as far as it was looked for. */
  repository: boolean;
}

/** What the user's rules keep private below a folder, for git and by a file's name. */
export interface PrivateBelow {
  /** Paths that take in all of it; null when git cannot be told. */
  specs: readonly string[] | null;
  placeOf: (name: string) => NamedPlace | null;
}

type Ending = "done" | "found" | "late" | "failed" | "no repository";

/** What git says of a revision there is none of: then her command shows nothing either. */
const NOTHING_TO_SHOW =
  /^(?:fatal: )?(?:ambiguous argument|bad revision|invalid object name|invalid symmetric difference|no such ref|your current branch|.*(?:no merge base|does not have any commits|unknown revision))/im;

/** Where there is none, `diff` takes its two paths for files to compare, and does not find them. */
const NO_REPOSITORY = /not a git repository|cannot change to|could not access/i;

/** Never more than a line of arguments holds everywhere: the names are compared here instead. */
const MOST_SPECS = 100;

/** `below` gives what is private in the folder names are from; null when nothing can be. */
export async function findKeptPrivate(
  questions: readonly GitNames[],
  below: (from: string) => PrivateBelow | null,
  counts: (named: NamedPlace, name: string) => "yes" | "maybe" | "no",
  until: number,
): Promise<KeptFilesFound> {
  let found: KeptFilesFound["found"] = null;
  let repository = questions.length === 0;
  for (const question of questions) {
    const known = below(question.from);
    if (known === null) return { found: null, complete: true, repository: true };
    if (performance.now() >= until) return { found, complete: false, repository: true };
    if ((await gitRepositoryRunsPrograms(question.gitDir ?? question.folder)) !== null) {
      return { found, complete: false, repository: true };
    }
    const isPrivate = (name: string): boolean => {
      const named = known.placeOf(name);
      const answer = named === null ? "no" : counts(named, name);
      if (named === null || answer === "no") return false;
      if (found === null || answer === "yes") found = { named, sure: answer === "yes" };
      return answer === "yes";
    };
    const ending = await names(question, known.specs, isPrivate, until);
    repository ||= ending !== "no repository";
    if (ending === "found") break;
    if (ending === "late" || (ending === "failed" && !question.mayFail)) {
      return { found, complete: false, repository: true };
    }
  }
  return { found, complete: true, repository };
}

/** The arguments for git; null when one of the revisions would be read as a flag. */
function gitArguments(
  { words, paths, within = [] }: Pick<GitNames, "words" | "paths" | "within">,
  specs: readonly string[] | null,
): string[] | null {
  const args: string[] = [];
  for (const word of words) {
    if (typeof word === "string") args.push(word);
    else if (word.revision.startsWith("-")) return null;
    else args.push(word.revision);
  }
  // Of each commit git would compare every file with a wildcard, twice: that is done here.
  const isSlow = words.includes("log") && specs?.some((spec) => /^:\([^)]*\bglob\b/.test(spec));
  const kept = specs !== null && specs.length <= MOST_SPECS && !isSlow ? specs : within;
  return [...args, "--", ...(paths === "private" ? kept : paths)];
}

/** Whether `place` is left out by what goes through `root` and by git's rules (`.gitignore`). */
export async function isIgnoredBelow(root: string, place: string, until: number): Promise<boolean> {
  const folder = dirname(place);
  if (performance.now() >= until || (await gitRepositoryRunsPrograms(folder)) !== null)
    return false;
  // Only the rules that every such program goes by: those in the repository's own files.
  const only = ["-c", "core.excludesFile=", "-c", "core.ignoreCase=false"];
  const words = [...only, "check-ignore", "--no-index", "-z", "--stdin"];
  const question = { words, paths: [], folder, from: folder };
  const ignored = new Set<string>();
  const notes = (name: string): boolean => {
    ignored.add(name);
    return false;
  };
  const ending = await names(question, null, notes, until, `${root}\0${place}\0`);
  // One that is itself ignored is gone through all the same when it is where to start.
  return ending === "done" && ignored.has(place) && !ignored.has(root);
}

/** Stops a program and, where it is a group of its own, all that it has started. */
function killWithAll(child: ChildProcess): void {
  child.kill("SIGKILL");
  if (child.pid === undefined || process.platform === "win32") return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // None of them is left.
  }
}

/** Runs one question, handing on each name until `isPrivate` says yes to one. */
function names(
  git: GitNames,
  specs: readonly string[] | null,
  isPrivate: (name: string) => boolean,
  until: number,
  input = "",
): Promise<Ending> {
  const left = until - performance.now();
  if (left <= 0) return Promise.resolve("late");
  const args = gitArguments(git, specs);
  if (args === null) return Promise.resolve("failed");
  return new Promise((resolve) => {
    const where = git.gitDir ? [`--git-dir=${git.gitDir}`, `--work-tree=${git.from}`] : [];
    let child;
    try {
      child = spawn("git", ["--no-pager", "-C", git.folder, ...where, ...args], {
        // Windows looks for a program in the folder it is started in first: never the repository.
        // It has to be there, too: without it nothing is started.
        cwd: dirname(process.execPath),
        // With what it starts it is a group of its own, so that nothing of it stays behind.
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...withGitSafetySettings(process.env),
          LC_ALL: "C",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
          GIT_NO_LAZY_FETCH: "1",
          GIT_ALLOW_PROTOCOL: "none",
          // How the paths are read is said with each of them.
          GIT_LITERAL_PATHSPECS: "0",
          GIT_GLOB_PATHSPECS: "0",
          GIT_NOGLOB_PATHSPECS: "0",
          GIT_ICASE_PATHSPECS: "0",
        },
      });
    } catch {
      // More words than a program can be started with, or one with a NUL in it.
      resolve("failed");
      return;
    }
    const { stdin, stdout, stderr } = child;
    // It may have ended before it reads any.
    stdin.on("error", () => {});
    stdin.end(input);
    /** Files compared as such, not by commits: git has only their numbers for names. */
    const isNoFile = (name: string): boolean =>
      git.words.some((word) => typeof word !== "string" && word.revision === name) ||
      /^(?:[\da-f]{40}|[\da-f]{64})$/.test(name);
    let settled = false;
    let rest = "";
    let said = "";
    const end = (ending: Ending, isOver = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!isOver) killWithAll(child);
      resolve(ending);
    };
    const timer = setTimeout(() => end("late"), left);
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      if (settled) return;
      const lines = (rest + chunk).split("\0");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        // Between commits `log` puts a line break in front of the next name.
        const name = line.replace(/^\n+/, "");
        if (name === "") continue;
        if (isPrivate(name)) end("found");
        else if (isNoFile(name)) end("failed");
        if (settled) return;
      }
      // One read at a time: git may well write faster than its names are compared.
      stdout.pause();
      setImmediate(() => stdout.resume());
    });
    stderr.setEncoding("utf8");
    stderr.on("data", (chunk: string) => {
      if (said.length < 2_000) said += chunk;
    });
    // That git is not found here says nothing of the line, which may know where it is.
    child.once("error", () => end("failed"));
    child.once("close", (code) => {
      if (code === 0 || NOTHING_TO_SHOW.test(said)) end("done", true);
      else end(NO_REPOSITORY.test(said) ? "no repository" : "failed", true);
    });
  });
}
