import { resolve } from "node:path";
import { nameOnAnotherMachineSync } from "../../pathIdentity.ts";
import {
  flagNames,
  hasMark,
  STAR,
  WHATCHANGED,
  type GitNames,
  type GitQuestion,
  type ReadArg,
  type ReadArgs,
} from "./operands.ts";
import { lookUp } from "./onDisk.ts";
import { isExcludingPathspec, type PathspecMagic } from "./pathspecs.ts";

/**
 * Which files a git command shows: whether they are on disk says little, as git shows a folder
 * that was deleted, or is on another branch, and nothing of one it was never told of. For each
 * command, the git commands that say only the names of the same files (`GitNames`).
 *
 * They are kept to the places the user's rules name where that makes no difference. A flag that
 * is not known here is left out, so they may name more files than are shown, never fewer: then
 * the answer is not `sure`. What cannot be asked at all is `null`.
 */

export interface KeptIn {
  folder: string;
  /** True when the shell may be in a folder below that one. */
  loose: boolean;
  top: string;
  magic: ReadonlySet<PathspecMagic>;
  gitDir?: string;
  /** True when git may have been told of files that it is told to ignore. */
  tookIgnored?: boolean;
}

/** The names of the files a command shows; `sure` when it shows every one of them. */
export interface Names {
  names: readonly GitNames[];
  sure: boolean;
}

const NAMES = ["--name-only", "-z", "--no-renames", "--no-relative", "--no-ext-diff"];
/** Git leaves out commits a path makes no difference to in the end; the patches show them. */
const COMMITS = ["--format=", "--full-history", ...NAMES];
/** A tree without files: compared with it, a tree is all of its names. */
const NO_FILES = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Flags that say which commits are shown, and of a merge which side. */
const CHOOSING: ReadonlySet<string> = flagNames(
  `all branches tags remotes reflog walk-reflogs g not first-parent merge-base merges no-merges
   boundary m c cc dd diff-merges no-diff-merges no-walk all-match invert-grep i regexp-ignore-case E
   extended-regexp F fixed-strings P perl-regexp root cached staged`,
);
/** The same, with a value that has to be there. */
const CHOOSING_BY: ReadonlySet<string> = flagNames(
  `glob exclude since since-as-filter until after before max-age min-age author committer grep grep-reflog
   min-parents max-parents diff-filter`,
);
/** Flags that count commits, or follow them, by the paths they are given. */
const COUNTING: ReadonlySet<string> = flagNames("n max-count skip");
const BY_PATHS = ["full-diff", "follow"];
/** Flags that change only how a commit or change is shown. */
const SHOWING: ReadonlySet<string> = flagNames(
  `p u patch U unified stat patch-with-stat patch-with-raw compact-summary oneline graph decorate
   no-decorate format pretty abbrev-commit no-abbrev-commit abbrev full-index binary color no-color
   color-moved date relative-date w b a text ignore-all-space ignore-space-change ignore-blank-lines
   ignore-space-at-eol ignore-cr-at-eol word-diff word-diff-regex color-words M C B l find-renames
   find-copies find-copies-harder no-renames rename-empty name-only name-status numstat shortstat
   summary raw reverse W function-context inter-hunk-context minimal patience histogram
   diff-algorithm anchored indent-heuristic no-indent-heuristic topo-order date-order
   author-date-order src-prefix dst-prefix no-prefix default-prefix line-prefix R exit-code
   no-ext-diff ext-diff textconv no-textconv notes no-notes show-signature show-pulls source
   log-size encoding expand-tabs no-expand-tabs relative no-relative no-pager stdout o
   output-directory cover-letter signoff s no-patch include-untracked verbose v index full-diff
   follow L submodule ignore-submodules numbered decorate-refs decorate-refs-exclude color-moved-ws
   ws-error-highlight output-indicator-new output-indicator-old output-indicator-context stat-width
   stat-name-width stat-graph-width stat-count`,
);
/** Flags whose commits are named somewhere else. */
const ELSEWHERE = ["stdin", "alternate-refs", "bisect", "do-walk"];

/** False for a flag that may take the word after it for its value without this being known. */
export function isKnownFlag(item: ReadArg): boolean {
  if (!("flag" in item) || item.value !== null || /^(?:\d+$|no-)/.test(item.flag)) return true;
  return [CHOOSING, COUNTING, SHOWING].some((flags) => flags.has(item.flag));
}

interface Words {
  revisions: readonly string[];
  specs: readonly string[];
}

/** How the commits are gone through. */
interface Walking {
  /** Flags in front of those that are given, which outrank them. */
  how?: readonly string[];
  /** Where to begin when no revision says so. */
  from?: readonly string[];
  /** The command that goes through them when it is not `log`. */
  command?: string;
  /** True for the commits that are named alone: what is no commit then has no files to name. */
  only?: boolean;
}

/** Whether a word can stand for a commit or tree that git is to be asked about. */
function canBeAsked(word: string): boolean {
  return !hasMark(word) && !word.startsWith("-");
}

export class KeptNames {
  private readonly at: KeptIn;

  constructor(at: KeptIn) {
    this.at = at;
  }

  /** Every file git has: what it was told of, what any commit changed, and with `added` new ones. */
  all(added = false): readonly GitNames[] {
    return [this.held(added), this.names(["log", ...COMMITS, "-m", "--all", "--reflog"])];
  }

  /** The files git was told of; with `added` those it could be told of as well. */
  held(added = false): GitNames {
    const others = added ? ["--cached", "--others"] : [];
    if (added && !this.at.tookIgnored) others.push("--exclude-standard");
    const { words, ...how } = this.names(["ls-files", "-z", "--full-name", ...others]);
    // Unlike the others it keeps to its folder when no path says otherwise.
    return { words, ...how, folder: this.at.gitDir ? this.at.folder : this.at.top };
  }

  /** The commits `log`, `show` and their like go through. */
  ofCommits(
    read: ReadArgs,
    { revisions, specs }: Words,
    { how = [], from = [], only = false, command = "log" }: Walking = {},
  ): Names | null {
    if (read.has(...ELSEWHERE) || !revisions.every(canBeAsked)) return null;
    const flags = read.items.flatMap((item) => ("flag" in item ? [item] : []));
    let sure = true;
    let byPaths = read.has(...BY_PATHS);
    const named = new Set(revisions);
    const isPlain = (word: string): boolean => !/\.\.|^\^|^:|\^[!@]|\^-\d*$/.test(word);
    const asked = (word: string): { revision: string } => ({
      revision: only && isPlain(word) ? `${word}^{commit}` : word,
    });
    const chosen: (string | { revision: string })[] = [];
    for (const item of read.items) {
      if ("operand" in item) {
        if (named.delete(item.operand)) chosen.push(asked(item.operand));
        continue;
      }
      const { flag, value } = item;
      if (/^\d+$/.test(flag) || COUNTING.has(flag)) {
        // Of an unknown number of commits some may be left out by another flag.
        if (value !== null && !/^\d+$/.test(value)) return null;
        if (value === null && !/^\d+$/.test(flag)) continue;
        byPaths = true;
        chosen.push(
          value === null ? `-${flag}` : `--${flag === "n" ? "max-count" : flag}=${value}`,
        );
      } else if (CHOOSING_BY.has(flag)) {
        // Without a value git would take the word after it for one.
        if (value === null || hasMark(value)) return null;
        chosen.push(`--${flag}=${value}`);
      } else if (flag === "remerge-diff" || flag === "diff-merges") {
        chosen.push(value === "off" || value === "none" ? "--diff-merges=off" : "-m");
        sure &&= value === "off" || value === "none";
      } else if (CHOOSING.has(flag)) {
        if (value !== null && hasMark(value)) return null;
        chosen.push(
          flag.length === 1 ? `-${flag}` : `--${flag}${value === null ? "" : `=${value}`}`,
        );
      } else if (command === WHATCHANGED && flag === "i-still-use-this") {
        chosen.push(`--${flag}`);
      } else if (!SHOWING.has(flag)) sure = false;
    }
    if (byPaths && !sure) {
      // The first few by one flag are not the first few when another is left out.
      return { names: [this.names([command, ...COMMITS, "-m", ...this.without(chosen)])], sure };
    }
    // What was worked out for the words (`HEAD~3..HEAD`) instead of what is written.
    const worked = [...named].map(asked);
    const words: (string | { revision: string })[] = [
      command,
      ...COMMITS,
      ...(byPaths ? how.filter((flag) => flag !== "--no-walk") : how),
    ];
    words.push(...chosen, ...worked, ...from);
    const follows = flags.some(({ flag }) => BY_PATHS.includes(flag));
    const paths = this.paths(specs);
    if (follows && read.has("follow")) words.push("--follow");
    if (follows && read.has("full-diff")) words.push("--full-diff");
    if (!byPaths) {
      // Read in another way than usual, they are left to be compared here.
      const within = this.at.magic.size === 0 ? paths : null;
      return { names: [{ ...this.names(words), ...(within ? { within } : {}) }], sure };
    }
    return paths === null ? null : { names: [this.names(words, paths)], sure };
  }

  /** What `diff` and its plumbing compare. */
  ofDifference(read: ReadArgs, revisions: readonly string[], subcommand = "diff"): Names | null {
    if (read.has("stdin") || !revisions.every(canBeAsked)) return null;
    const chosen: string[] = [];
    let sure = true;
    for (const item of read.items) {
      if (!("flag" in item)) continue;
      const { flag, value } = item;
      if (flag === "diff-filter") {
        if (value === null || hasMark(value)) return null;
        chosen.push(`--diff-filter=${value}`);
      } else if (/^(?:cached|staged|merge-base)$/.test(flag)) chosen.push(`--${flag}`);
      else if (subcommand === "diff-tree" && /^(?:m|c|cc|root)$/.test(flag)) {
        chosen.push(flag.length === 1 ? `-${flag}` : `--${flag}`);
      } else if (!SHOWING.has(flag)) sure = false;
    }
    const start =
      subcommand === "diff-tree"
        ? ["diff-tree", "-r", "--no-commit-id"]
        : ["diff", "--no-textconv"];
    const named = revisions.map((revision) => ({ revision }));
    return { names: [this.names([...start, ...NAMES, ...chosen, ...named])], sure };
  }

  /** The files on disk and in the index compared, or the index and a commit. */
  ofWorkTree(): GitNames {
    return this.names(["diff", "--no-textconv", ...NAMES]);
  }

  ofStaged(revision?: string): GitNames | null {
    if (revision !== undefined && !canBeAsked(revision)) return null;
    const named = revision === undefined ? [] : [{ revision }];
    return this.names(["diff", "--no-textconv", "--cached", ...NAMES, ...named]);
  }

  /** The commit `stash show [<stash>]` is about, compared with the one it was made on. */
  ofStash(named = "0", untracked: "only" | "too" | "maybe" | "no" = "no"): Names | null {
    if (!canBeAsked(named)) return null;
    const stash = /^\d+$/.test(named) ? `stash@{${named}}` : named;
    const words = [{ revision: `${stash}^1` }, { revision: stash }];
    const changes = this.names(["diff", ...NAMES, ...words]);
    const others = {
      ...this.names(["diff", ...NAMES, NO_FILES, { revision: `${stash}^3` }]),
      mayFail: true,
    };
    return {
      names: [...(untracked === "only" ? [] : [changes]), ...(untracked === "no" ? [] : [others])],
      sure: untracked !== "maybe",
    };
  }

  /** All files of the trees that are named. */
  ofTrees(trees: readonly string[]): Names | null {
    if (!trees.every(canBeAsked)) return null;
    const names = trees.map((revision) => this.names(["diff", ...NAMES, NO_FILES, { revision }]));
    return { names, sure: true };
  }

  /** What was in `<revision>:<path>`, when that was a folder. */
  inFolder(word: string, path: string, fromHere: boolean): readonly GitNames[] {
    if (!canBeAsked(word) || (fromHere && this.at.loose)) return this.all();
    const place = resolve(fromHere ? this.at.folder : this.at.top, path || ".");
    if (nameOnAnotherMachineSync(place) !== null) return [];
    // What is a file now is taken to have been one then.
    if (lookUp(place, false) === "file") return [];
    // For a file git says there is no such tree: it was judged by its name.
    const names = this.names(["diff", ...NAMES, NO_FILES, { revision: word }], []);
    return [{ ...names, from: place, mayFail: true }];
  }

  /** The commits without the flags that count them. */
  private without(chosen: GitQuestion["words"]): GitQuestion["words"] {
    return chosen.filter(
      (word) => typeof word !== "string" || !/^-(?:\d+$|-(?:max-count|skip)=)/.test(word),
    );
  }

  /** The paths as given, for git; null where the shell or an unknown folder has a say in them. */
  private paths(specs: readonly string[]): string[] | null {
    const flags = [...this.at.magic];
    const known: string[] = [];
    for (const spec of specs) {
      const text = spec.replaceAll(STAR, "*");
      if (hasMark(text) && isExcludingPathspec(spec)) continue;
      if (this.at.loose || hasMark(text) || (text !== spec && flags.length > 0)) return null;
      known.push(text);
      // To the shell it is the names of folders as well, with all that is in them.
      if (text !== spec) known.push(`${text}/*`);
    }
    return known;
  }

  private names(words: GitQuestion["words"], paths: GitQuestion["paths"] = "private"): GitNames {
    const { folder, top, gitDir, magic } = this.at;
    const flags = paths === "private" ? [] : [...magic].map((word) => `--${word}-pathspecs`);
    return { words: [...flags, ...words], paths, folder, from: top, ...(gitDir ? { gitDir } : {}) };
  }
}
