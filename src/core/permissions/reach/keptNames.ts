import { existsSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { nameOnAnotherMachineSync } from "../../pathIdentity.ts";
import {
  flagNames,
  hasMark,
  STAR,
  type GitNames,
  type GitQuestion,
  type Operand,
  type ReadArgs,
} from "./operands.ts";
import { isExcludingPathspec, type PathspecMagic } from "./pathspecs.ts";

/**
 * Which files a git command shows that need not be on disk any longer: a folder that was
 * deleted, or is only on another branch, is still in what git has kept. For each command, the
 * git commands that say only the names of the same files (`GitNames`).
 *
 * None of them reads a file of the work tree, so nothing a repository's settings name for that
 * is run. A flag that is not known here is left out where it can only make the command show
 * less; where that is not sure, everything git has kept is asked about.
 */

export interface KeptIn {
  folder: string;
  /** True when the shell may be in a folder below that one. */
  loose: boolean;
  top: string;
  magic: ReadonlySet<PathspecMagic>;
  gitDir?: string;
}

const NAMES = ["--name-only", "-z", "--no-renames", "--no-relative", "--no-ext-diff"];
const COMMITS = ["log", "--format=", ...NAMES, "-m"];
const LISTED = ["ls-files", "-z", "--full-name"];
/** A tree without files: compared with it, a tree is all of its names. */
const NO_FILES = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Flags that say where the commits come from, or which of them count whatever else is asked. */
const CHOOSING: ReadonlySet<string> = flagNames(
  `all branches tags remotes reflog walk-reflogs g not first-parent full-diff follow merge-base`,
);
/** The same, with a value that has to be there. */
const CHOOSING_BY: ReadonlySet<string> = flagNames("glob exclude since until after before");
/** Flags that count commits: only as good as the other flags that leave some out. */
const COUNTING: ReadonlySet<string> = flagNames("n max-count skip");
/** Flags that change only how a commit is shown. */
const SHOWING: ReadonlySet<string> = flagNames(
  `p u patch U unified stat patch-with-stat oneline graph decorate no-decorate format pretty
   abbrev-commit color no-color date w b word-diff color-words M C name-only name-status numstat
   shortstat summary raw reverse W function-context minimal patience histogram`,
);
/** Flags whose commits are named somewhere else. */
const ELSEWHERE = ["stdin", "alternate-refs", "bisect", "do-walk"];

interface Words {
  revisions: readonly string[];
  specs: readonly string[];
}

/** Whether a word can stand for a commit or tree that git is to be asked about. */
function canBeAsked(word: string): boolean {
  return !hasMark(word) && !word.startsWith("-");
}

/** Two trees to compare; with one, or none, it is the files on disk or in the index. */
export function areTwo(revisions: readonly string[]): boolean {
  return revisions.length > 1 || /\.\.|\^[!@-]/.test(revisions[0] ?? "");
}

export class KeptNames {
  private readonly at: KeptIn;

  constructor(at: KeptIn) {
    this.at = at;
  }

  /** Everything git has kept. */
  all(): Operand {
    return this.operand([]);
  }

  /** Every file in the index; undefined where git may go through others than those on disk. */
  onDisk(specs: readonly string[]): readonly GitNames[] | undefined {
    const { top } = this.at;
    const isPlain =
      nameOnAnotherMachineSync(top) === null &&
      existsSync(join(top, ".git")) &&
      !existsSync(join(top, ".gitmodules"));
    return isPlain ? [this.names(this.listed([], specs))] : undefined;
  }

  /** The commits `log`, `show` and their like go through. */
  ofCommits(read: ReadArgs, { revisions, specs }: Words, subcommand = "log", inner = ""): Operand {
    if (read.has(...ELSEWHERE) || !revisions.every(canBeAsked)) return this.all();
    const counts = read.items.every(
      (item) =>
        !("flag" in item) ||
        /^\d+$/.test(item.flag) ||
        [CHOOSING, CHOOSING_BY, COUNTING, SHOWING].some((flags) => flags.has(item.flag)),
    );
    const counted = read.items.some(
      (item) => "flag" in item && (/^\d+$/.test(item.flag) || COUNTING.has(item.flag)),
    );
    const named = new Set(revisions);
    const chosen: (string | { revision: string })[] = [];
    for (const item of read.items) {
      if ("operand" in item) {
        if (named.delete(item.operand)) chosen.push({ revision: item.operand });
        continue;
      }
      const { flag, value } = item;
      if (/^\d+$/.test(flag)) {
        if (counts) chosen.push(`-${flag}`);
      } else if (CHOOSING_BY.has(flag) || COUNTING.has(flag)) {
        // Without a value git would take the word after it for one.
        if (value === null || hasMark(value)) return this.all();
        if (CHOOSING_BY.has(flag)) chosen.push(`--${flag}=${value}`);
        else if (counts) chosen.push(`--${flag === "n" ? "max-count" : flag}=${value}`);
      } else if (CHOOSING.has(flag)) {
        chosen.push(flag === "g" ? "-g" : `--${flag}${value === null ? "" : `=${value}`}`);
      }
    }
    // `show` is about the commits it is given, but goes through those before when it counts them.
    const how =
      subcommand === "show" && !counted
        ? ["--no-walk"]
        : subcommand === "reflog" || inner === "list"
          ? ["--walk-reflogs"]
          : [];
    const from = inner === "list" && revisions.length === 0 ? ["refs/stash"] : [];
    // What was worked out for the words (`HEAD~3..HEAD`) instead of what is written.
    const worked = [...named].map((revision) => ({ revision }));
    return this.operand([
      this.question([...COMMITS, ...how, ...chosen, ...worked, ...from], specs),
    ]);
  }

  /** What `diff` and its plumbing compare. */
  ofDifference(subcommand: string, read: ReadArgs, { revisions, specs }: Words): Operand {
    if (read.has("stdin") || !revisions.every(canBeAsked)) return this.all();
    const base = read.has("merge-base") ? ["--merge-base"] : [];
    const named = revisions.map((revision) => ({ revision }));
    if (subcommand === "diff-tree") {
      const how = ["-r", "-m", "--root", "--no-commit-id", ...NAMES];
      return this.operand([this.question(["diff-tree", ...how, ...base, ...named], specs)]);
    }
    if (areTwo(revisions)) {
      return this.operand([this.question(["diff", ...NAMES, ...base, ...named], specs)]);
    }
    const cached = read.has("cached", "staged");
    return this.operand([
      ...(cached || revisions.length > 0 ? [this.staged(revisions[0], specs, base)] : []),
      ...(cached ? [] : [this.missing(specs)]),
    ]);
  }

  /** What is in the index and no longer on disk. */
  ofIndex(specs: readonly string[]): Operand {
    return this.operand([this.missing(specs)]);
  }

  /** What is to be committed next. */
  ofStaged(specs: readonly string[]): Operand {
    return this.operand([this.staged(undefined, specs)]);
  }

  /** A commit, the index and the files on disk compared, as before a commit. */
  ofWorkTree(revision: string | undefined, specs: readonly string[]): Operand {
    if (revision !== undefined && !canBeAsked(revision)) return this.all();
    return this.operand([this.staged(revision, specs), this.missing(specs)]);
  }

  /** `stash show [<stash>]`. */
  ofStash({ revisions, specs }: Words): Operand {
    const named = revisions[0] ?? "0";
    if (!canBeAsked(named)) return this.all();
    const revision = /^\d+$/.test(named) ? `stash@{${named}}` : named;
    return this.operand([this.question([...COMMITS, "--no-walk", { revision }], specs)]);
  }

  /** All files of the trees that are named, from the folder the command runs in. */
  ofTrees(trees: readonly string[], specs: readonly string[]): Operand {
    if (!trees.every(canBeAsked)) return this.all();
    const here = specs.some((spec) => !isExcludingPathspec(spec)) ? [] : ["."];
    return this.operand(
      trees.map((revision) => {
        const { words, paths } = this.question(["diff", ...NAMES, NO_FILES, { revision }], specs);
        return { words, paths: [...paths, ...here] };
      }),
    );
  }

  /** What was in `<revision>:<path>`, when that was a folder. */
  inFolder(word: string, path: string, fromHere: boolean): readonly GitNames[] {
    if (!canBeAsked(word) || (fromHere && this.at.loose)) return this.all().kept ?? [];
    const place = resolve(fromHere ? this.at.folder : this.at.top, path || ".");
    if (nameOnAnotherMachineSync(place) !== null) return [];
    // What is a file now is taken to have been one then.
    if (lstatSync(place, { throwIfNoEntry: false })?.isFile()) return [];
    // For a file git says there is no such tree: it was judged by its name.
    const question = { words: ["diff", ...NAMES, NO_FILES, { revision: word }], paths: [] };
    return [{ ...this.names(question), from: place }];
  }

  /** The files that are in the index but no longer on disk: `diff` shows all of what they held. */
  private missing(specs: readonly string[]): GitQuestion {
    return this.listed(["--deleted"], specs);
  }

  private listed(flags: readonly string[], specs: readonly string[]): GitQuestion {
    const { words, paths } = this.question([...LISTED, ...flags], specs);
    // Unlike the others it keeps to its folder when no path says otherwise.
    const including = paths.some((spec) => !isExcludingPathspec(spec));
    return { words, paths: including ? paths : [...paths, this.at.top] };
  }

  /** The index compared with a commit, or with the one that is checked out. */
  private staged(
    revision = "HEAD",
    specs: readonly string[] = [],
    flags: readonly string[] = [],
  ): GitQuestion {
    return this.question(["diff-index", "--cached", ...NAMES, ...flags, { revision }], specs);
  }

  private question(words: GitQuestion["words"], specs: readonly string[]): GitQuestion {
    return { words, paths: this.paths(specs) };
  }

  /** The paths as given; none, and so all, where the shell or an unknown folder has a say. */
  private paths(specs: readonly string[]): string[] {
    const known: string[] = [];
    for (const spec of specs) {
      // A `*` the shell acts on takes in no more than git's own.
      const text = spec.replaceAll(STAR, "*");
      if (this.at.loose || hasMark(text)) {
        if (isExcludingPathspec(spec)) continue;
        return known.filter(isExcludingPathspec);
      }
      known.push(text);
    }
    return known;
  }

  private names({ words, paths }: GitQuestion): GitNames {
    const { folder, top, gitDir, magic } = this.at;
    const flags = [...magic].map((word) => `--${word}-pathspecs`);
    const where = { folder, from: top, ...(gitDir ? { gitDir } : {}) };
    return { words: [...flags, ...words], paths, ...where };
  }

  /** `questions`, and all that git has kept when it makes nothing of one of them. */
  private operand(questions: readonly GitQuestion[]): Operand {
    const { top } = this.at;
    const everything = [
      { words: [...COMMITS, "--all", "--reflog"], paths: [] },
      { words: LISTED, paths: [top] },
    ];
    const kept =
      questions.length === 0
        ? everything.map((question) => this.names(question))
        : questions.map((question) => ({ ...this.names(question), otherwise: everything }));
    return { text: ".", from: top, repository: top, unsure: true, kept };
  }
}
