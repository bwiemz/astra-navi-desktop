import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { NamedPlace } from "../../exclusionPolicy/privateFolders.ts";
import { gitRepositoryRunsPrograms, withGitSafetySettings } from "../../gitRepoSafety.ts";
import type { GitNames, GitQuestion } from "./operands.ts";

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
  found: NamedPlace | null;
  /** False when git could not say, or not in time. */
  complete: boolean;
}

/** The private place a file below a folder is, or is in, by its name; see `ExclusionPolicy`. */
export type PlaceOfName = (name: string) => NamedPlace | null;

type Ending = "done" | "found" | "late" | "failed" | "no repository";

/** `placesBelow` gives, for the folder names are from, what tells the private ones; or null. */
export async function findKeptPrivate(
  questions: readonly GitNames[],
  placesBelow: (from: string) => PlaceOfName | null,
  counts: (named: NamedPlace) => boolean,
  until: number,
): Promise<KeptFilesFound> {
  let found: NamedPlace | null = null;
  for (const git of questions) {
    const placeOf = placesBelow(git.from);
    if (placeOf === null) continue;
    if ((await gitRepositoryRunsPrograms(git.gitDir ?? git.folder)) !== null) {
      return { found: null, complete: false };
    }
    const isPrivate = (name: string): boolean => {
      const named = placeOf(name);
      if (named === null || !counts(named)) return false;
      found = named;
      return true;
    };
    let ending = await names(git, git, isPrivate, until);
    for (const question of ending === "failed" ? (git.otherwise ?? []) : []) {
      ending = await names(git, question, isPrivate, until);
      if (ending !== "done") break;
    }
    if (found !== null) return { found, complete: true };
    if (ending === "late" || (ending === "failed" && git.otherwise)) {
      return { found: null, complete: false };
    }
  }
  return { found: null, complete: true };
}

/** The arguments for git; null when one of the revisions would be read as a flag. */
export function gitArguments({ words, paths }: GitQuestion): string[] | null {
  const args: string[] = [];
  for (const word of words) {
    if (typeof word === "string") args.push(word);
    else if (word.revision.startsWith("-")) return null;
    else args.push(word.revision);
  }
  return [...args, "--", ...paths];
}

/** Runs one question, handing on each name until `isPrivate` says yes to one. */
function names(
  git: GitNames,
  question: GitQuestion,
  isPrivate: (name: string) => boolean,
  until: number,
): Promise<Ending> {
  const left = until - performance.now();
  if (left <= 0) return Promise.resolve("late");
  const args = gitArguments(question);
  if (args === null) return Promise.resolve("failed");
  return new Promise((resolve) => {
    const where = git.gitDir ? [`--git-dir=${git.gitDir}`, `--work-tree=${git.from}`] : [];
    const child = spawn("git", ["--no-pager", "-C", git.folder, ...where, ...args], {
      // Windows looks for a program in the folder it is started in first: never the repository.
      cwd: homedir(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...withGitSafetySettings(process.env),
        LC_ALL: "C",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "none",
      },
    });
    let settled = false;
    let rest = "";
    let said = "";
    const end = (ending: Ending): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve(ending);
    };
    const timer = setTimeout(() => end("late"), left);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      const lines = (rest + chunk).split("\0");
      rest = lines.pop() ?? "";
      // Between commits `log` puts a line break in front of the next name.
      if (lines.some((name) => name !== "" && isPrivate(name.replace(/^\n+/, "")))) end("found");
      // One read at a time: git may well write faster than its names are compared.
      child.stdout.pause();
      setImmediate(() => child.stdout.resume());
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (said.length < 2_000) said += chunk;
    });
    // Without git, or where there is no repository, her command shows nothing either.
    child.once("error", (error: NodeJS.ErrnoException) => {
      end(error.code === "ENOENT" ? "no repository" : "failed");
    });
    child.once("close", (code) => {
      if (code === 0) end("done");
      else end(/not a git repository|cannot change to/i.test(said) ? "no repository" : "failed");
    });
  });
}
