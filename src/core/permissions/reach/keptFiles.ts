import { spawn, type ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import type { NamedPlace } from "../../exclusionPolicy/privateFolders.ts";
import { gitRepositoryRunsPrograms, withGitSafetySettings } from "../../gitRepoSafety.ts";
import { WHATCHANGED, type GitNames, type GitObjects } from "./operands.ts";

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

/**
 * What git says of a revision there is none of, or of a command it no longer runs: then her
 * command shows nothing either.
 */
const NOTHING_TO_SHOW =
  /^(?:fatal: )?(?:refusing to run without --i-still-use-this|unrecognized argument: --i-still-use-this|ambiguous argument|bad revision|invalid object name|invalid symmetric difference|no such ref|your current branch|.*(?:no merge base|does not have any commits|unknown revision))/im;

/** Where there is none, `diff` takes its two words for files to compare, and does not find them. */
const NO_REPOSITORY =
  /not a git repository|cannot change to|could not access|^usage: git diff --no-index/im;

/** How long one that was stopped is waited for. */
const LAST_WAIT_MS = 250;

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
  const isSlow =
    words.some((word) => word === "log" || word === WHATCHANGED) &&
    specs?.some((spec) => /^:\([^)]*\bglob\b/.test(spec));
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
  const args = gitArguments(git, specs);
  if (args === null) return Promise.resolve("failed");
  /** Files compared as such, not by commits: git has only their numbers for names. */
  const isNoFile = (name: string): boolean =>
    git.words.some((word) => typeof word !== "string" && word.revision === name) ||
    /^(?:[\da-f]{40}|[\da-f]{64})$/.test(name);
  const where = git.gitDir ? [`--git-dir=${git.gitDir}`, `--work-tree=${git.from}`] : [];
  return askGit(["-C", git.folder, ...where, ...args], "\0", input, until, (line) => {
    // Between commits `log` puts a line break in front of the next name.
    const name = line.replace(/^\n+/, "");
    if (name === "") return null;
    return isPrivate(name) ? "found" : isNoFile(name) ? "failed" : null;
  });
}

/** So many ids are compared with the history; of more than that it is not found out. */
const MOST_OBJECTS = 64;

/**
 * Whether everything named is a commit of the history she is in. A commit of another one need
 * not have its files where they are on disk: a folder can be made a history of its own.
 */
export async function areCommitsHere(objects: GitObjects, until: number): Promise<boolean> {
  const { folder, gitDir, words, lists } = objects;
  if (words.some((word) => /[\n\0]/.test(word))) return false;
  if ((await gitRepositoryRunsPrograms(gitDir ?? folder)) !== null) return false;
  const start = ["-C", folder, ...(gitDir ? [`--git-dir=${gitDir}`] : [])];
  const listed: string[] = [];
  for (const list of lists) {
    const ending = await askGit([...start, ...list], "\n", "", until, (line) => {
      if (line !== "") listed.push(line);
      return listed.length > MOST_OBJECTS ? "failed" : null;
    });
    if (ending !== "done") return false;
  }
  // What a tag is on is asked for; `:/text` would take that for a part of the text.
  const asked = [...new Set([...words, ...listed])].map((word) =>
    word.startsWith(":/") ? word : `${word}^{}`,
  );
  const commits = new Set<string>();
  const check = [...start, "cat-file", "--batch-check"];
  const said = await askGit(check, "\n", `${asked.join("\n")}\n`, until, (line) => {
    const id = /^([\da-f]+) commit \d+$/.exec(line)?.[1];
    if (id !== undefined) commits.add(id);
    // Of what is not there nothing is shown.
    else if (line !== "" && !line.endsWith(" missing")) return "failed";
    return null;
  });
  if (said !== "done") return false;
  if (commits.size === 0) return true;
  const together = [...start, "merge-base", "--octopus", "HEAD", ...commits];
  return (await askGit(together, "\n", "", until, () => null)) === "done";
}

/** Runs git, handing on what it prints piece by piece until `take` has an answer. */
function askGit(
  args: readonly string[],
  end: "\0" | "\n",
  input: string,
  until: number,
  take: (piece: string) => Ending | null,
): Promise<Ending> {
  const left = until - performance.now();
  if (left <= 0) return Promise.resolve("late");
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("git", ["--no-pager", ...args], {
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
    /** The answer, from when on nothing more that git prints counts. */
    let answer: Ending | null = null;
    let settled = false;
    let rest = "";
    let said = "";
    const settle = (ending: Ending): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(gone);
      resolve(ending);
    };
    let gone: NodeJS.Timeout | undefined;
    // Its own end is waited for as well, so that none is left at work once she has the answer:
    // but not for one that the system does not end.
    const stop = (ending: Ending): void => {
      if (answer !== null || settled) return;
      answer = ending;
      gone = setTimeout(() => settle(ending), LAST_WAIT_MS);
      killWithAll(child);
    };
    const timer = setTimeout(() => stop("late"), left);
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      if (answer !== null) return;
      const pieces = (rest + chunk).split(end);
      rest = pieces.pop() ?? "";
      for (const piece of pieces) {
        const ending = take(piece);
        if (ending !== null) return stop(ending);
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
    child.once("error", () => settle("failed"));
    child.once("exit", () => {
      if (answer !== null) settle(answer);
    });
    child.once("close", (code) => {
      // It may have ended before what it had printed was read, and that gave the answer.
      if (answer !== null) settle(answer);
      else if (code === 0 || NOTHING_TO_SHOW.test(said)) settle("done");
      else settle(NO_REPOSITORY.test(said) ? "no repository" : "failed");
    });
  });
}
