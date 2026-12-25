import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { nameOnAnotherMachineSync } from "../../pathIdentity.ts";
import {
  flagNames,
  hasMark,
  STAR,
  type GitNames,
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
/** A tree without files: compared with it, a tree is all of its names. */
const NO_FILES = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Flags that say where the commits come from, or which of them count whatever else is asked. */
const CHOOSING: ReadonlySet<string> = flagNames(
  `all branches tags remotes glob exclude reflog walk-reflogs g not first-parent since until after
   before full-diff follow merge-base`,
);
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

export class KeptNames {
  private readonly at: KeptIn;

  constructor(at: KeptIn) {
    this.at = at;
  }

  /** Everything git has kept. */
  all(): Operand {
    return this.operand([]);
  }

  /** The commits `log`, `show` and their like go through. */
  ofCommits(read: ReadArgs, { revisions, specs }: Words, subcommand = "log", inner = ""): Operand {
    if (read.has(...ELSEWHERE) || revisions.some(hasMark)) return this.all();
    const counts = read.items.every(
      (item) =>
        !("flag" in item) ||
        /^\d+$/.test(item.flag) ||
        [CHOOSING, COUNTING, SHOWING].some((flags) => flags.has(item.flag)),
    );
    const counted = read.items.some(
      (item) => "flag" in item && (/^\d+$/.test(item.flag) || COUNTING.has(item.flag)),
    );
    const named = new Set(revisions);
    const chosen = read.items.flatMap((item) => {
      if ("operand" in item) return named.delete(item.operand) ? [item.operand] : [];
      const { flag, value } = item;
      if (/^\d+$/.test(flag)) return counts ? [`-${flag}`] : [];
      if (!CHOOSING.has(flag) && !(counts && COUNTING.has(flag))) return [];
      return [
        flag.length === 1
          ? `-${flag}${value ?? ""}`
          : `--${flag}${value === null ? "" : `=${value}`}`,
      ];
    });
    // `show` is about the commits it is given, but goes through those before when it counts them.
    const how =
      subcommand === "show" && !counted
        ? ["--no-walk"]
        : subcommand === "reflog" || inner === "list"
          ? ["--walk-reflogs"]
          : [];
    const from = inner === "list" && revisions.length === 0 ? ["refs/stash"] : [];
    // What was worked out for the words (`HEAD~3..HEAD`) instead of what is written.
    const worked = [...named];
    return this.operand([
      [...COMMITS, ...how, ...chosen, ...worked, ...from, ...this.paths(specs)],
    ]);
  }

  /** What `diff` and its plumbing compare. */
  ofDifference(subcommand: string, read: ReadArgs, { revisions, specs }: Words): Operand {
    if (read.has("stdin") || revisions.some(hasMark)) return this.all();
    const paths = this.paths(specs);
    const base = read.has("merge-base") ? ["--merge-base"] : [];
    if (subcommand === "diff-tree") {
      const how = ["-r", "-m", "--root", "--no-commit-id", ...NAMES];
      return this.operand([["diff-tree", ...how, ...base, ...revisions, ...paths]]);
    }
    const [revision] = revisions;
    // Two trees; with one, or none, it is the files on disk and in the index that are compared.
    if (revisions.length > 1 || /\.\.|\^[!@-]/.test(revision ?? "")) {
      return this.operand([["diff", ...NAMES, ...base, ...revisions, ...paths]]);
    }
    const cached = read.has("cached", "staged");
    return this.operand([
      ...(cached || revision !== undefined
        ? [["diff-index", "--cached", ...NAMES, ...base, revision ?? "HEAD", ...paths]]
        : []),
      ...(cached ? [] : [this.missing(specs)]),
    ]);
  }

  /** What is in the index and no longer on disk. */
  ofIndex(specs: readonly string[]): Operand {
    return this.operand([this.missing(specs)]);
  }

  /** A commit, the index and the files on disk compared, as before a commit. */
  ofWorkTree(revision: string, specs: readonly string[]): Operand {
    if (hasMark(revision)) return this.all();
    return this.operand([
      ["diff-index", "--cached", ...NAMES, revision, ...this.paths(specs)],
      this.missing(specs),
    ]);
  }

  /** `stash show [<stash>]`. */
  ofStash({ revisions, specs }: Words): Operand {
    const named = revisions[0] ?? "0";
    if (hasMark(named)) return this.all();
    const stash = /^\d+$/.test(named) ? `stash@{${named}}` : named;
    return this.operand([[...COMMITS, "--no-walk", stash, ...this.paths(specs)]]);
  }

  /** All files of the trees that are named, from the folder the command runs in. */
  ofTrees(trees: readonly string[], specs: readonly string[]): Operand {
    if (trees.some(hasMark)) return this.all();
    const paths = this.paths(specs);
    const here = specs.some((spec) => !isExcludingPathspec(spec)) ? [] : ["."];
    return this.operand(trees.map((tree) => ["diff", ...NAMES, NO_FILES, tree, ...paths, ...here]));
  }

  /** What was in `<revision>:<path>`, when that was a folder. */
  inFolder(word: string, path: string, fromHere: boolean): readonly GitNames[] {
    if (hasMark(word) || (fromHere && this.at.loose)) return this.all().kept ?? [];
    const place = resolve(fromHere ? this.at.folder : this.at.top, path || ".");
    if (nameOnAnotherMachineSync(place) !== null) return [];
    // What is a file now is taken to have been one then.
    if (lstatSync(place, { throwIfNoEntry: false })?.isFile()) return [];
    // For a file git says there is no such tree: it was judged by its name.
    return [{ ...this.names(["diff", ...NAMES, NO_FILES, word]), from: place }];
  }

  /** The files that are in the index but no longer on disk: `diff` shows all of what they held. */
  private missing(specs: readonly string[]): string[] {
    const paths = this.paths(specs);
    // Unlike the others it keeps to its folder when it is only told what to leave out.
    const including = specs.some((spec) => !isExcludingPathspec(spec));
    return [
      "ls-files",
      "--deleted",
      "-z",
      "--full-name",
      ...paths,
      ...(including ? [] : [this.at.top]),
    ];
  }

  /** The paths as given; none, and so all, where the shell or an unknown folder has a say. */
  private paths(specs: readonly string[]): string[] {
    const known: string[] = [];
    for (const spec of specs) {
      // A `*` the shell acts on takes in no more than git's own.
      const text = spec.replaceAll(STAR, "*");
      if (this.at.loose || hasMark(text)) {
        if (isExcludingPathspec(spec)) continue;
        return ["--", ...known.filter(isExcludingPathspec)];
      }
      known.push(text);
    }
    return ["--", ...known];
  }

  private names(args: readonly string[]): GitNames {
    const { folder, top, gitDir, magic } = this.at;
    const flags = [...magic].map((word) => `--${word}-pathspecs`);
    return { args: [...flags, ...args], folder, from: top, ...(gitDir ? { gitDir } : {}) };
  }

  /** `commands`, and all that git has kept when it makes nothing of one of them. */
  private operand(commands: readonly (readonly string[])[]): Operand {
    const { top } = this.at;
    const everything = [
      [...COMMITS, "--all", "--reflog"],
      ["ls-files", "-z", "--full-name", "--", top],
    ];
    const kept =
      commands.length === 0
        ? everything.map((args) => this.names(args))
        : commands.map((args) => ({ ...this.names(args), otherwise: everything }));
    return { text: ".", from: top, repository: top, unsure: true, kept };
  }
}
