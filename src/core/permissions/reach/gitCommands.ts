import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { nameOnAnotherMachineSync } from "../../pathIdentity.ts";
import type { FileReading, Input } from "./fileCommands.ts";
import { isKnownFlag, KeptNames, type Names } from "./keptNames.ts";
import { lookUp } from "./onDisk.ts";
import {
  ANY,
  flagNames,
  hasMark,
  isPattern,
  locate,
  MAX_PATH_LENGTH,
  physical,
  ReadArgs,
  WHATCHANGED,
  writtenOut,
  type FlagSpec,
  type GitLine,
  type GitNames,
  type GitShown,
  type Operand,
} from "./operands.ts";
import {
  folderOf,
  limitsOf,
  namesOf,
  patternOf,
  readPathspec,
  type Limits,
  type Pathspec,
  type PathspecMagic,
} from "./pathspecs.ts";

/**
 * What a git command shows of the files in a repository. Git reaches further than its folder
 * suggests: most of what prints changes prints them for the whole repository, from wherever in
 * it the command runs, and a wildcard in a pathspec goes through folders.
 */

const GLOBAL_FLAGS: FlagSpec = {
  short: "Cc",
  long: flagNames("git-dir work-tree namespace super-prefix config-env attr-source"),
};
const CHANGE_FLAGS: FlagSpec = {
  short: "SGOLnI",
  attached: "UMCBXl",
  long: flagNames(
    `since since-as-filter until after before max-age min-age author committer grep grep-reflog
     max-count skip diff-filter output date encoding src-prefix dst-prefix line-prefix rotate-to
     skip-to diff-algorithm anchored find-object ignore-matching-lines exclude glob min-parents
     max-parents max-depth decorate-refs decorate-refs-exclude word-diff-regex color-moved-ws
     ws-error-highlight inter-hunk-context output-indicator-new output-indicator-old
     output-indicator-context stat-width stat-name-width stat-graph-width stat-count`,
  ),
  complete: flagNames("color color-moved word-diff decorate stat"),
};
/** `stash show` takes every word that is no flag for the stash. */
const STASH_FLAGS: FlagSpec = {
  attached: `${CHANGE_FLAGS.short}${CHANGE_FLAGS.attached}`,
};
/** Of these `-n` and the like are other flags. */
const PATCHES_FLAGS: FlagSpec = {
  ...CHANGE_FLAGS,
  short: "ov",
  long: new Set([
    ...(CHANGE_FLAGS.long ?? []),
    ...flagNames(
      `add-header base cc cover-from-description creation-factor description-file in-reply-to
       filename-max-length interdiff output-directory range-diff reroll-count signature
       signature-file start-number subject-prefix suffix to commit-list-format`,
    ),
  ]),
};
const TOOL_FLAGS: FlagSpec = {
  ...CHANGE_FLAGS,
  short: `${CHANGE_FLAGS.short}xt`,
  long: new Set([...(CHANGE_FLAGS.long ?? []), "extcmd", "tool"]),
};
const GREP_FLAGS: FlagSpec = {
  short: "efABCm",
  attached: "O",
  long: flagNames("max-depth max-count threads after-context before-context context"),
  complete: new Set(),
};
const ARCHIVE_FLAGS: FlagSpec = {
  short: "o",
  long: flagNames("format output prefix remote exec add-file add-virtual-file mtime"),
  complete: new Set(),
};
const COMMIT_FLAGS: FlagSpec = {
  short: "mFCcSt",
  long: flagNames(
    "message file author date reuse-message reedit-message fixup squash template cleanup trailer",
  ),
  complete: new Set(),
};

/** Subcommands that print the changes themselves unless told to print less. */
const SHOW_CHANGES: ReadonlySet<string> = flagNames("diff show difftool");
/** Subcommands that print them when asked to. */
const MAY_SHOW_CHANGES: ReadonlySet<string> = flagNames(
  "log whatchanged reflog diff-tree diff-index diff-files stash",
);
/** Subcommands that go through changes piece by piece with `-p`, printing them. */
const PIECE_BY_PIECE: ReadonlySet<string> = flagNames("add checkout restore reset commit stash");
/** Subcommands that take no revision among their words. */
const ONLY_PATHS: ReadonlySet<string> = flagNames("add commit status restore");
/** Subcommands that copy what is in the repository to somewhere the rules may not cover. */
const COPIES: ReadonlySet<string> = flagNames("fast-export bundle");
/** Subcommands of which each is read in its own way. */
const OTHERS: ReadonlySet<string> = flagNames(
  "annotate archive blame cat-file format-patch grep ls-files range-diff rev-parse",
);
/** Subcommands that show nothing of what is in the files, or only what is asked for above. */
const SHOWS_NONE: ReadonlySet<string> = flagNames(
  `add am apply bisect branch bugreport check-attr check-ignore check-mailmap check-ref-format
   checkout cherry cherry-pick clean clone column commit commit-graph commit-tree config
   count-objects credential describe fetch fetch-pack fmt-merge-msg for-each-ref for-each-repo fsck
   gc hash-object help index-pack init init-db interpret-trailers lfs ls-remote ls-tree mailinfo
   maintenance merge merge-base mktag mktree multi-pack-index mv name-rev notes pack-objects
   pack-refs patch-id prune prune-packed pull push read-tree rebase reflog refs remote repack
   replace rerere reset restore rev-list revert rm send-pack shortlog show-branch show-index
   show-ref sparse-checkout stash status stripspace submodule switch symbolic-ref tag
   unpack-objects update-index update-ref update-server-info var verify-commit verify-pack
   verify-tag version worktree write-tree`,
);
/** Flags of `ls-files` with which it names what it was told of, or what it could be. */
const LISTING: ReadonlySet<string> = flagNames(
  `c cached m modified d deleted o others z s stage u unmerged t v f exclude-standard full-name
   deduplicate error-unmatch abbrev eol`,
);
/** Whether git itself has a command of that name. */
export function isSubcommand(name: string): boolean {
  const known = [SHOW_CHANGES, MAY_SHOW_CHANGES, COPIES, SHOWS_NONE];
  return known.some((some) => some.has(name)) || OTHERS.has(name);
}
/** Subcommands that compare or search the files of the work tree, besides what git has kept. */
const IN_WORK_TREE: ReadonlySet<string> = flagNames(
  "diff difftool diff-files diff-index grep status add commit checkout restore reset stash",
);
/** `-C folder`s that are followed one after the other. */
const MAX_MOVES = 32;
const MAGIC_FLAG = /^(literal|glob|noglob|icase)-pathspecs$/;

const PATCH_FLAGS = [
  "p", "u", "patch", "U", "unified", "patch-with-stat", "patch-with-raw", "c", "cc", "dd",
  "remerge-diff", "binary", "L", "diff-merges",
]; // prettier-ignore
/** Of these `stash show` takes `-u` for the files git was not told of. */
const STASH_PATCH_FLAGS = PATCH_FLAGS.filter((flag) => flag !== "u");
/** What takes all of the above back when it comes after them. */
const NO_PATCH = ["s", "no-patch"];
/** With one of these and none of the above, only names, sizes and counts are printed. */
const OUTLINE_FLAGS = [
  "stat", "name-only", "name-status", "numstat", "shortstat", "summary", "dirstat", "cumulative",
  "raw", "quiet", "s", "no-patch", "compact-summary",
]; // prettier-ignore

export interface GitSetting {
  folder: string;
  /** True when the shell may be in a folder below that one. */
  loose: boolean;
  /** The folder a command starts in. */
  workspace: string;
  home: string;
  /** What a variable of the shell holds (`GIT_DIR`), when the line sets it. */
  variable: (name: string) => string | undefined;
  /** What may be another way by then: the files, or what git keeps as well. */
  changed: "nothing" | "files" | "everything";
  /** True when it may have been told of files that it is told to ignore. */
  tookIgnored: boolean;
  /** What it is fed. */
  input: Input;
  /** Takes what a step costs from what may be worked out for one line; throws at its end. */
  spend: (work: number) => void;
}

/** What git shows that is one of the names it prints, given from `folder`. */
export interface GitList {
  folder: string;
  operands: readonly Operand[];
}

export interface GitReading extends FileReading {
  subcommand: string;
  list?: GitList;
  /** True when there is none where the line says it is: if the line makes it, who knows of what. */
  isNew?: boolean;
}

function isOutside(way: string): boolean {
  return isAbsolute(way) || /^\.\.(?:[\\/]|$)/.test(way);
}

/** The top folder of the repository `folder` is in, or `folder` itself outside of one. */
function repositoryTop(folder: string): string {
  if (nameOnAnotherMachineSync(folder) !== null) return folder;
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at;
    if (dirname(at) === at) return folder;
  }
}

/** Paths of one line that are looked up for a link that leads into the repository. */
const MAX_LED_IN = 200;

/**
 * Paths that lead into the repository through a link outside of it (`~/link/app`), as they are
 * from `top`: git takes them for what is in it, and all others outside for a mistake.
 */
function ledInto(top: string, spend: GitSetting["spend"]): (word: string) => string {
  let left = MAX_LED_IN;
  return (word) => {
    if (!isAbsolute(word) || word.length > MAX_PATH_LENGTH) return word;
    const names = resolve(word).split(sep);
    if (!isOutside(relative(top, names.join(sep)))) return word;
    if (nameOnAnotherMachineSync(word) !== null) return word;
    for (let end = 2; end <= names.length; end += 1) {
      left -= 1;
      if (left < 0) return ANY;
      spend(PER_LOOKUP);
      if (physical(names.slice(0, end).join(sep)) === top) return join(top, ...names.slice(end));
    }
    return word;
  };
}

/** Whether git is told of files with this that it is otherwise told to ignore. */
export function takesIgnored(subcommand: string, line: readonly string[]): boolean {
  const read = new ReadArgs(line, {});
  if (subcommand === "add" || subcommand === "stage") return read.has("f", "force");
  if (subcommand === "stash") return read.has("a", "all");
  return subcommand === "update-index";
}

export function gitReading(line: readonly string[], setting: GitSetting): GitReading {
  const { home, variable, changed, spend } = setting;
  // Git takes `~` for a name like any other: the shell has written it out before.
  const args = line.map((word) => writtenOut(word, home));
  let { loose } = setting;
  // To git a folder is where it really is, also when the shell went there through a link.
  let folder = physical(setting.folder);
  let workTree = variable("GIT_WORK_TREE");
  let gitDir = variable("GIT_DIR");
  const magic = new Set<PathspecMagic>();
  const addMagic = (name: string): void => {
    const word = MAGIC_FLAG.exec(name)?.[1];
    if (word) magic.add(word as PathspecMagic);
  };
  for (const name of ["LITERAL", "GLOB", "NOGLOB", "ICASE"]) {
    if (/^(?!0?$|false$)/i.test(variable(`GIT_${name}_PATHSPECS`) ?? "")) {
      addMagic(`${name.toLowerCase()}-pathspecs`);
    }
  }
  let at = 0;
  let moves = 0;
  let isNowhere = false;
  for (; at < args.length && (args[at] ?? "").startsWith("-"); at += 1) {
    const read = new ReadArgs(args.slice(at, at + 2), GLOBAL_FLAGS);
    const item = read.items[0];
    if (!item || !("flag" in item)) continue;
    if (item.flag === "C") {
      moves += 1;
      if (moves > MAX_MOVES) {
        // It may end anywhere.
        folder = physical(setting.folder);
        loose = true;
        continue;
      }
      const value = item.value ?? "";
      const target = locate(value, folder, loose, home, true);
      // `nope/..` is nowhere when there is no `nope`: it is looked up as it is written.
      const written = isAbsolute(value) ? value : `${folder}/${value}`;
      isNowhere ||= !loose && !hasMark(value) && !["folder", "unknown"].includes(lookUp(written));
      folder = physical(target.path);
      loose = target.rest.length > 0;
    } else if (item.flag === "work-tree") workTree = item.value ?? undefined;
    else if (item.flag === "git-dir") gitDir = item.value ?? undefined;
    else addMagic(item.flag);
    // The value stood in a word of its own.
    if (item.value !== null && read.items.length === 1 && args[at + 1] === item.value) at += 1;
  }
  const subcommand = (args[at] ?? "").toLowerCase();
  // It does not start where there is no such folder.
  if (isNowhere && changed === "nothing") {
    return { subcommand, operands: [], prints: [] };
  }
  /** A place the line names, when it is known up front. */
  const placeOf = (text: string | undefined): string | null => {
    const place = text === undefined ? null : locate(text, folder, loose, home, true);
    return place && place.rest.length === 0 ? place.path : null;
  };
  const treePlace = placeOf(workTree);
  const tree = treePlace && physical(treePlace);
  const keptPlace = placeOf(gitDir);
  // `.git` may itself be a link: it is the folder it is in that has the files.
  const kept = keptPlace && join(physical(dirname(keptPlace)), basename(keptPlace));
  const natural =
    kept === null ? repositoryTop(folder) : basename(kept) === ".git" ? dirname(kept) : kept;
  // With only the repository named, the folder git runs in is taken for its work tree.
  const top = tree ?? (kept === null ? natural : folder);
  const rest = args.slice(at + 1).map(ledInto(top, spend));
  const { tookIgnored, input } = setting;
  const own: Repository = { folder, loose, home, top, magic, changed, tookIgnored, input, spend };
  const way = relative(setting.workspace, setting.folder);
  // What the shell's variables say is not on the line, and nothing goes to another drive.
  const isTold = variable("GIT_DIR") !== undefined || variable("GIT_WORK_TREE") !== undefined;
  const words = ["git", ...args.slice(0, at)];
  const start = isTold || isAbsolute(way) || words.some(hasMark) ? null : { folder: way, words };
  const readIn = (repository: Repository): GitReading => ({
    ...new GitCommand(subcommand, rest, repository, start).reading(),
    subcommand,
  });
  const here = kept === null ? own : { ...own, gitDir: kept };
  if (kept !== null && lookUp(kept) === "nothing") return { ...readIn(here), isNew: true };
  if (natural === top) return readIn(here);
  // What git keeps has its names from the work tree it was made in. Compared with another one,
  // any file of it may differ.
  const compared = changed === "nothing" ? "files" : changed;
  // From below that work tree a path (`../app`) is of another folder than it is from the top.
  const isBelow = folder !== top && !isOutside(relative(top, folder));
  const there = readIn({
    ...own,
    folder: natural,
    loose: loose || isBelow,
    top: natural,
    changed: compared,
  });
  if (!IN_WORK_TREE.has(subcommand)) return there;
  return { subcommand, operands: [...there.operands, ...readIn(here).operands] };
}

interface Repository {
  folder: string;
  loose: boolean;
  home: string;
  top: string;
  magic: ReadonlySet<PathspecMagic>;
  changed: GitSetting["changed"];
  tookIgnored: boolean;
  input: Input;
  spend: GitSetting["spend"];
  /** Where git keeps what it knows, when the line says so. */
  gitDir?: string;
}

/** A file or folder as it was in a revision, `word` being the word that says so. */
type InRevision = Operand & { from: string; word?: string };

/** The words of a command that takes `[<revision>...] [--] [<path>...]`, told apart. */
interface Words {
  revisions: string[];
  /** The files and folders named in one (`HEAD:taxes/2026.txt`). */
  files: InRevision[];
  specs: string[];
}

/** The operands in front of `--`, without the first `skipped`. */
function wordsBefore(read: ReadArgs, skipped: number): string[] {
  return read.operands.slice(skipped, read.operands.length - (read.afterDashes?.length ?? 0));
}

/** What `git show` makes of a merge unless it is told otherwise. */
const ONLY_NAMED = ["--no-walk", "--cc"];
const MAX_SMALL_BYTES = 64 * 1024;
/** So many objects that are fed to git are looked at one by one. */
const MOST_FED = 32;
/** What looking one path up costs and reading one pathspec, in the measure of `GitSetting.spend`. */
const PER_LOOKUP = 45;
const PER_PATHSPEC = 30;

/** A setting that has git show such changes, or that sends it to another file for more. */
export const GOES_INTO_MODULES = /^[^\S\r\n]*(?:submodule\s*=\s*"?d|\[\s*include)/im;

/** What is in a file, if there is one; null when it cannot be read. */
function smallFile(file: string): string | null {
  if (nameOnAnotherMachineSync(file) !== null) return "";
  try {
    const found = lstatSync(file, { throwIfNoEntry: false });
    if (!found) return "";
    return found.isFile() && found.size <= MAX_SMALL_BYTES ? readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

/** Each `path = folder` in it, with or without quotes. Somebody else wrote the file, so it is read in one pass. */
export function modulePaths(text: string): string[] {
  return text.split(/[\r\n]+/).flatMap((line) => {
    const equals = line.indexOf("=");
    if (equals < 0 || line.slice(0, equals).trim() !== "path") return [];
    const folder = line.slice(equals + 1).trim().replace(/^"|"$/g, "");
    return folder === "" || folder.includes('"') ? [] : [folder];
  });
}

class GitCommand {
  private readonly subcommand: string;
  private readonly args: readonly string[];
  private readonly at: Repository;
  private readonly kept: KeptNames;
  private readonly onDiskNow = new Map<string, boolean>();
  private intoModules: boolean | null = null;
  /** The words in front of the subcommand; null when they do not say it all. */
  private readonly start: GitLine | null;

  constructor(subcommand: string, args: readonly string[], at: Repository, start: GitLine | null) {
    this.subcommand = subcommand;
    this.args = args;
    this.at = at;
    this.kept = new KeptNames(at);
    this.start = start;
  }

  reading(): Omit<GitReading, "subcommand"> {
    const { subcommand, args } = this;
    if (subcommand === "rev-parse") {
      if (args.includes("--show-toplevel")) return { operands: [], prints: [this.at.top] };
      const [object = "", ...more] = args.filter(
        (arg) => !/^--(?:verify|quiet|short(?:=\d+)?|end-of-options)$|^-q$/.test(arg),
      );
      // The id it prints stands for nothing else than what it is asked for by name.
      const isNamed = more.length === 0 && !object.startsWith("-");
      const file = isNamed ? this.fileInRevision(object) : null;
      return { operands: [], ...(file ? { prints: [object] } : {}) };
    }
    if (subcommand === "ls-files") {
      const read = new ReadArgs(args, { short: "xX", long: flagNames("exclude exclude-from") });
      const list = this.listed(read);
      return { operands: [], prints: this.namesIn(read.operands), ...(list ? { list } : {}) };
    }
    if (subcommand === "grep") return { operands: this.grep() };
    if (subcommand === "archive") {
      const read = new ReadArgs(args, ARCHIVE_FLAGS);
      return { operands: read.has("l", "list") ? [] : this.archive(read) };
    }
    if (subcommand === "cat-file") return { operands: this.catFile() };
    if (subcommand === "blame" || subcommand === "annotate") {
      const read = new ReadArgs(args, {
        short: "LS",
        attached: "MC",
        long: flagNames("since date"),
      });
      const files = read.operands.map((text) => this.fromHere(text, false));
      return { operands: [...files, ...this.otherObjects(read)] };
    }
    if (subcommand === "format-patch" || subcommand === "range-diff") {
      const read = new ReadArgs(args, PATCHES_FLAGS);
      const patches = this.eachReading(read, (words) => this.patches(read, words));
      return { operands: [...patches, ...this.otherObjects(read)] };
    }
    if (subcommand === "clone") {
      const from = new ReadArgs(args, { short: "bouc", long: flagNames("branch depth origin") })
        .operands[0];
      const source = from?.replace(/^file:\/\//, "");
      if (source === undefined || source.includes(":")) return { operands: [] };
      const { path: folder, rest } = locate(source, this.at.folder, this.at.loose, this.at.home);
      const cloned = { ...this.at, folder, top: folder, loose: rest.length > 0 };
      return {
        operands: [
          { ...this.fromHere(source), unsure: true },
          { text: ".", from: folder, shown: anyOfThem(new KeptNames(cloned).all()) },
        ],
      };
    }
    if (COPIES.has(subcommand) || (subcommand === "worktree" && args[0] === "add")) {
      return { operands: this.anythingKept() };
    }
    if (PIECE_BY_PIECE.has(subcommand) && args[0] !== "show" && args[0] !== "list") {
      const read = new ReadArgs(args, subcommand === "commit" ? COMMIT_FLAGS : {});
      const shows =
        read.has("p", "patch") ||
        (subcommand === "add" && read.has("i", "interactive", "e", "edit"));
      if (shows) return { operands: this.uncommitted(read) };
      // It says what is going to be committed as `status` does.
      const isStatus = subcommand === "commit" && read.has("dry-run");
      return { operands: isStatus ? this.status(read) : [] };
    }
    if (subcommand === "status") {
      return { operands: this.status(new ReadArgs(args, {})) };
    }
    if (SHOW_CHANGES.has(subcommand) || MAY_SHOW_CHANGES.has(subcommand)) {
      const read = new ReadArgs(args, CHANGE_FLAGS);
      const { specs } = this.words(read);
      // It names files from the top, wherever it runs.
      const isHere = this.at.folder === this.at.top || read.has("relative");
      const operands = this.changes();
      if (!read.has("name-only")) return { operands };
      const prints = this.namesIn(isHere ? specs : []);
      if (!subcommand.startsWith("diff-") && subcommand !== "diff") return { operands, prints };
      const named = this.eachReading(read, (words) => this.changed(read, words, ""));
      const folder = read.has("relative") ? this.at.folder : this.at.top;
      return { operands, prints, list: { folder, operands: named } };
    }
    // Any other is a name someone gave to a command (`alias.d = diff`), or to a program.
    return { operands: subcommand === "" || SHOWS_NONE.has(subcommand) ? [] : this.anythingKept() };
  }

  /** What `ls-files` names, as something git shows; null when git is not to be asked for it. */
  private listed(read: ReadArgs): GitList | null {
    const { folder, top, loose, changed } = this.at;
    const others = read.has("o", "others");
    const isKnown =
      read.items.every((item) => "operand" in item || LISTING.has(item.flag)) &&
      (folder === top || !read.has("full-name")) &&
      // Of the files it was not told of there may be others by then.
      (!others || (read.has("exclude-standard") && changed === "nothing"));
    if (loose || !isKnown) return null;
    const names = namesOnly(this.kept.held(others));
    const limits = this.limits(read.operands, null, ".");
    return { folder, operands: this.shows(names, limits, { command: null }) };
  }

  /** The files a list of names is about, for what is done with them next. */
  private namesIn(specs: readonly string[]): string[] {
    const named = specs.map(this.spec).filter((spec) => !spec.excludes);
    return named.length === 0 ? [`./${ANY}`] : named.flatMap(namesOf);
  }

  /**
   * `status -v` shows what is to be committed next, a second `-v` what is not as well: both of
   * the whole repository. `commit --dry-run -v` does the same with what it is told to commit.
   */
  private status(read: ReadArgs): Operand[] {
    const times = read.count("v", "verbose");
    if (times === 0) return [];
    const isCommit = this.subcommand === "commit";
    const isAll = times > 1 || (isCommit && read.has("a", "all"));
    // The paths it is given say what is listed, not what is shown.
    const limits = this.limits([]);
    const command = ["git", "diff", isAll ? "HEAD" : "--cached"];
    return [
      ...this.shows(namesOnly(this.kept.ofStaged()), limits, { command }),
      ...(isAll
        ? this.shows(namesOnly(this.kept.ofWorkTree()), limits, { command, disk: true })
        : []),
      ...(isCommit && read.operands.length > 0 ? this.uncommitted(read) : []),
    ];
  }

  /** What is not committed yet, shown piece by piece. */
  private uncommitted(read: ReadArgs): Operand[] {
    const pieces = this.eachReading(read, ({ revisions, specs }) => {
      const revision = revisions[0] ?? read.values("s", "source")[0];
      const limits = this.limits(specs);
      const { subcommand } = this;
      const isIndex =
        subcommand === "reset" || (subcommand === "restore" && read.has("S", "staged"));
      // `add` is about what is not staged yet, and so are these two without a revision.
      const isDisk =
        subcommand === "add" ||
        (revision === undefined && !isIndex && /^(?:checkout|restore)$/.test(subcommand));
      const isBoth = subcommand === "restore" && read.has("W", "worktree");
      return [
        ...(isDisk ? [] : this.shows(namesOnly(this.kept.ofStaged(revision)), limits)),
        ...(isIndex && !isBoth
          ? []
          : this.shows(namesOnly(this.kept.ofWorkTree()), limits, { disk: true })),
      ];
    });
    return [...pieces, ...this.otherObjects(read, 0, read.values("s", "source"))];
  }

  /** The commits `format-patch` and `range-diff` print. */
  private patches(read: ReadArgs, { revisions, specs }: Words): Operand[] {
    const limits = this.limits(specs, read);
    if (this.subcommand === "range-diff") {
      const ranges =
        revisions.length === 3
          ? [`${revisions[0]}..${revisions[1]}`, `${revisions[0]}..${revisions[2]}`]
          : revisions;
      const names = this.kept.ofCommits(read, { revisions: ranges, specs });
      // It shows only what is different between the two ranges.
      return this.shows(names && { ...names, sure: false }, limits);
    }
    // A revision by itself is where the patches begin, unless their number is given.
    const since =
      revisions.length === 1 &&
      !read.has("root") &&
      !read.items.some((item) => "flag" in item && /^\d+$/.test(item.flag));
    const from = since
      ? revisions.map((one) => (one.includes("..") ? one : `${one}..HEAD`))
      : revisions;
    return this.shows(
      this.kept.ofCommits(read, { revisions: from, specs }, { how: ["--no-merges"] }),
      limits,
    );
  }

  /** `diff`, `show`, `log` and the like. */
  private changes(): Operand[] {
    const { subcommand } = this;
    // `stash show`, `reflog show`: what follows is what they are asked.
    const inner = /^(?:show|list|expire|exists|delete)$/.exec(this.args[0] ?? "")?.[0] ?? "";
    const isTool = subcommand === "difftool";
    const read = new ReadArgs(
      this.args.slice(inner === "" ? 0 : 1),
      isTool ? TOOL_FLAGS : subcommand === "stash" && inner === "show" ? STASH_FLAGS : CHANGE_FLAGS,
    );
    if (isTool && read.has("tool-help")) return [];
    // Cut short, `--no-index` is another flag of `diff`.
    const isDisk = read.items.some((item) => "flag" in item && item.flag === "no-index");
    if (subcommand === "diff" && (isDisk || this.areFiles(read.operands))) {
      return read.operands.map((text) => ({ text, from: this.at.folder, whole: true }));
    }
    // `stash show` prints a summary only as long as it is told nothing else.
    const told =
      read.afterDashes !== null ||
      read.items.some(
        (item) => "flag" in item && !/^(?:u|include-untracked|only-untracked)$/.test(item.flag),
      );
    const isStash = subcommand === "stash" && inner === "show";
    const byItself = SHOW_CHANGES.has(subcommand) || (isStash && told);
    const last = (flags: readonly string[]): number =>
      read.items.findLastIndex((item) => "flag" in item && flags.includes(item.flag));
    const patched = last(isStash ? STASH_PATCH_FLAGS : PATCH_FLAGS);
    // With only the names asked for git leaves out the patch, whichever comes last, unless it is
    // told in between to show nothing (`-s`, or any beginning of `--no-patch`).
    const isNames =
      read.has("name-only", "name-status") &&
      !read.items.some((item) => "flag" in item && /^(?:L|s|no-.*)$/.test(item.flag));
    const shows =
      patched === -1
        ? byItself && last(OUTLINE_FLAGS) === -1
        : patched > last(NO_PATCH) && !isNames;
    if (shows) {
      const lines = read.values("L").filter((range) => range.includes(":"));
      const operands =
        lines.length > 0
          ? lines.map((range) => this.fromHere(range.slice(range.lastIndexOf(":") + 1), false))
          : this.eachReading(read, (words) => this.changed(read, words, inner));
      return [...operands, ...this.otherObjects(read)];
    }
    // Which changes hold a text tells something of what is in them, and so do lines at fault.
    if (!read.has("S", "G", "check")) {
      const named = this.eachReading(read, (words) => this.named(words.files));
      // Of a file that is named by itself `show` prints all, whatever it is told to leave out.
      return subcommand === "show" ? [...named, ...this.otherObjects(read)] : named;
    }
    const searched = this.eachReading(read, (words) => this.changed(read, words, inner));
    return [...searched.map((one) => ({ ...one, unsure: true })), ...this.otherObjects(read)];
  }

  /** Whether `diff` compares these as it does without a repository: two paths, one outside. */
  private areFiles(words: readonly string[]): boolean {
    const { folder, loose, home, top } = this.at;
    // A wildcard may well stand for two.
    if (words.length !== 2 && !words.some(hasMark)) return false;
    if (words.some((word) => this.isOnlySpec(word))) return false;
    const depth = relative(top, folder).split(sep).filter(Boolean).length;
    return words.some((word) => {
      if (isOutside(relative(top, locate(word, folder, loose, home).path))) return true;
      // `../ws` is outside as well, though it leads back in: git goes by what is written.
      let left = isAbsolute(word) ? Infinity : depth;
      return word.split("/").some((name) => {
        if (name !== "" && name !== ".") left += name === ".." ? -1 : 1;
        return left < 0;
      });
    });
  }

  /** Whether a word is a pathspec and no file (`:(exclude)taxes`), which stops such a comparison. */
  private isOnlySpec(word: string): boolean {
    const { folder, loose, home } = this.at;
    if (!word.startsWith(":") || loose || hasMark(word)) return false;
    return lookUp(locate(word, folder, loose, home).path, false) === "nothing";
  }

  /** What is in the changes themselves. */
  private changed(read: ReadArgs, words: Words, inner: string): Operand[] {
    const { subcommand, kept } = this;
    const { revisions, files, specs } = words;
    // Of a folder in a revision `show` lists the names; the others go through all of it.
    const named =
      subcommand === "show" ? this.named(files) : files.flatMap((file) => this.allOf(file));
    const isDiff = /^diff/.test(subcommand);
    // One tree is compared with all there is on disk or in the index, even one of a folder.
    const isCompared = files.length === 1 && isDiff;
    if (files.length > 0 && revisions.length + specs.length === 0 && !isCompared) return named;
    const limits = this.limits(specs, read);
    if (inner === "show" && subcommand === "stash") {
      const [stash = "stash@{0}"] = revisions;
      const revision = /^\d+$/.test(stash) ? `stash@{${stash}}` : stash;
      const untracked = read.has("only-untracked")
        ? "only"
        : read.has("u", "include-untracked")
          ? "too"
          : "no";
      const command = ["diff", `${revision}^1`, revision];
      return [...named, ...this.shows(kept.ofStash(revision, untracked), limits, { command })];
    }
    if (isCompared) {
      return [
        ...named,
        ...this.shows({ names: [kept.held()], sure: true }, limits, { disk: true }),
      ];
    }
    if (isDiff) {
      const disk =
        subcommand !== "diff-tree" && !areTwo(revisions) && !read.has("cached", "staged");
      const names = kept.ofDifference(read, revisions, subcommand);
      const areFiles =
        subcommand === "diff" &&
        revisions.length === 0 &&
        specs.length === 2 &&
        !specs.some((spec) => this.isOnlySpec(spec));
      return [...named, ...this.shows(names, limits, { disk, areFiles })];
    }
    const how =
      subcommand === "show"
        ? { how: ONLY_NAMED, only: true }
        : inner === "list"
          ? {
              how: ["-g", "-m", "--first-parent"],
              from: revisions.length === 0 ? ["refs/stash"] : [],
            }
          : subcommand === "reflog"
            ? { how: ["-g"] }
            : subcommand === WHATCHANGED && this.isItself()
              ? { command: WHATCHANGED }
              : {};
    // `stash list` takes no paths, and to these two it is the commits that a path chooses.
    const takesPaths = inner !== "list" && !read.has("full-diff", "follow");
    const names = kept.ofCommits(read, words, how);
    return [...named, ...this.shows(names, limits, takesPaths ? {} : { command: null })];
  }

  /** Whether nothing in front of the subcommand can have it stand for another (`-c alias.x=y`). */
  private isItself(): boolean {
    return this.start?.words.every((word) => !/^-c$|^--config-env/.test(word)) === true;
  }

  private grep(): Operand[] {
    const read = new ReadArgs(this.args, GREP_FLAGS);
    const pattern = read.has("e", "f") ? 0 : 1;
    // Outside of the repository's own files, those it is told to ignore are searched as well.
    const outside = read.has("no-index", "untracked");
    const ignored = read.has("no-index")
      ? !read.has("exclude-standard")
      : read.has("untracked") && read.has("no-exclude-standard");
    const operands = this.eachReading(
      read,
      ({ revisions, files, specs }) => {
        const named = files.flatMap((file) => this.allOf(file));
        if (files.length > 0 && specs.length === 0) return named;
        const limits = this.limits(specs, null, ".");
        if (outside && revisions.length === 0) {
          const operands = this.onDisk(specs, limits);
          const how = ignored ? { ignored } : { notIgnored: true as const };
          return [...named, ...operands.map((one) => ({ ...one, ...how }))];
        }
        const names =
          revisions.length > 0
            ? this.kept.ofTrees(revisions)
            : { names: [this.kept.held()], sure: true };
        return [...named, ...this.shows(names, limits, { disk: revisions.length === 0 })];
      },
      pattern,
    );
    return [...operands, ...this.otherObjects(read, pattern)];
  }

  /** `archive <revision> [<path>...]`, the revision itself perhaps being `HEAD:taxes`. */
  private archive(read: ReadArgs): Operand[] {
    const [tree, ...paths] = read.operands;
    if (tree === undefined) return [];
    const folder = this.fileInRevision(tree);
    const operands = folder
      ? this.allOf(folder)
      : this.shows(this.kept.ofTrees([tree]), this.limits(paths, null, "."));
    return [...operands, ...this.otherWithin([tree], paths)];
  }

  private catFile(): Operand[] {
    const read = new ReadArgs(this.args, { long: flagNames("path") });
    // A flag may be cut short, but none of these for another.
    const flags = read.items.flatMap((item) => ("flag" in item ? [item.flag] : []));
    const takes = flags.filter((flag) => flag === "batch" || flag.startsWith("batch-co"));
    if (takes.length > 0) {
      if (!flags.some((flag) => flag.startsWith("batch-a"))) return this.fedObjects();
      const everything = { names: this.kept.all(false), sure: true };
      return this.shows(everything, this.limits([]), { command: null });
    }
    if (read.has("t", "s", "e") || flags.some((flag) => flag.startsWith("batch"))) return [];
    // `cat-file -p X` and `cat-file blob X`.
    const object = read.operands.at(-1);
    return object === undefined ? [] : this.objectShown(object);
  }

  /** The objects `cat-file --batch` is told of by what it is fed, one on each line. */
  private fedObjects(): Operand[] {
    const { piped, names, text } = this.at.input;
    if (!piped) return this.anythingKept();
    const lines = text === undefined ? names : text.split("\n").filter(Boolean);
    if (lines.length > MOST_FED || lines.some(hasMark)) return this.anythingKept();
    // `contents X`, for `--batch-command`; what follows a name may be anything.
    const words = lines.map((line) => line.replace(/^(?:contents|info)\s+/, "").split(/\s/, 1)[0]);
    return words.flatMap((word) => (word ? this.objectShown(word) : []));
  }

  private objectShown(object: string): Operand[] {
    // A commit says who made it, a tree what its files are called.
    if (/^(?:HEAD|@)(?:[~^@][^:]*)?$/.test(object) && !hasMark(object)) return [];
    const file = this.fileInRevision(object);
    return file ? [...this.named([file]), ...this.otherThanCommits([object])] : this.anythingKept();
  }

  /** What the line names in `read` that need not be a commit, with what its flags take together. */
  private otherObjects(read: ReadArgs, skipped = 0, more: readonly string[] = []): Operand[] {
    const words = wordsBefore(read, skipped)
      .flatMap((one) => this.endsOf(one))
      .filter((word) => this.fileInRevision(word) !== null || this.kindOf(word, read) !== "path");
    const { specs } = this.words(read, skipped);
    return [
      ...this.otherWithin(words, specs, read),
      ...this.otherThanCommits(more, listsOf(this.subcommand, read)),
    ];
  }

  /**
   * The same where paths say what is shown. What only the running shell knows is then taken for
   * the commit it is meant to be (`git diff $(git merge-base main HEAD) -- src`).
   */
  private otherWithin(
    words: readonly string[],
    specs: readonly string[],
    read: ReadArgs | null = null,
  ): Operand[] {
    if (specs.length === 0) return this.otherThanCommits(words);
    const isFilledIn = (word: string): boolean => hasMark(word) && !word.includes(":");
    const limits = this.limits(specs, read);
    return [
      ...this.otherThanCommits(words.filter(isFilledIn)).map((one) => ({ ...one, limits })),
      ...this.otherThanCommits(words.filter((word) => !isFilledIn(word))),
    ];
  }

  /**
   * Files are judged by the names they have in a commit. In a tree or file that is named by
   * itself, and in a history of its own, they have others: only git knows what a word stands for.
   */
  private otherThanCommits(
    words: readonly string[],
    lists: readonly (readonly string[])[] = [],
  ): Operand[] {
    const { folder, gitDir, loose, changed } = this.at;
    const named = [...new Set(words.flatMap(objectsIn))].filter((word) => !IS_HERE.test(word));
    if (named.length + lists.length === 0) return [];
    const isKnown = !loose && changed !== "everything" && !named.some(hasMark);
    const unlessCommits = { words: named, lists, folder, ...(gitDir ? { gitDir } : {}) };
    const shown: GitShown = {
      ...anyOfThem(this.kept.all(changed === "everything")),
      ...(isKnown ? { unlessCommits } : {}),
    };
    return [{ ...this.fromTop("."), shown }];
  }

  /** Something git has, and which it is cannot be told. */
  private anythingKept(): Operand[] {
    return this.shows(null, this.limits([]), { command: null });
  }

  /** What a word names in a revision or in the index (`HEAD:taxes/2026.txt`), by its name alone. */
  private fileInRevision(word: string): InRevision | null {
    const index = /^:(?:[0-3]:)?(?![/!^(])(.+)$/s.exec(word);
    const colon = index ? -1 : colonIn(word);
    const inRevision = colon > 0;
    const path = index?.[1] ?? (inRevision ? word.slice(colon + 1) : undefined);
    if (path === undefined || (inRevision && this.exists(word))) return null;
    const here = path.startsWith("./") || path.startsWith("../");
    return {
      text: path === "" ? "." : path,
      from: here ? this.at.folder : this.at.top,
      repository: this.at.top,
      ...(inRevision ? { word } : {}),
    };
  }

  /** What is named in a revision, without all that is in it. */
  private named(files: readonly InRevision[]): Operand[] {
    return files.flatMap((file) => {
      const { word, text } = file;
      const named = nameOnly([file]);
      // The shell looks for its wildcards on disk: git finds nothing by them.
      if (!hasMark(text) || isPattern(text)) return named;
      const { kept } = this;
      const tree = word?.slice(0, colonIn(word));
      const names = tree === undefined ? namesOnly(kept.held()) : kept.ofTrees([tree]);
      // Up to there it is known; git takes `..` further on for a name like any other.
      const folder = /^(?:[^\uE000-\uF8FF/]*\/)*/.exec(text)?.[0] ?? "";
      const limits = this.limits([/^\.\.?\//.test(folder) ? folder : `:(top,literal)${folder}`]);
      const how = { command: null };
      return [...named, ...this.shows(names && { ...names, sure: false }, limits, how)];
    });
  }

  /** A file named in a revision, or everything in it when it was a folder there. */
  private allOf({ word, ...file }: InRevision): Operand[] {
    if (word === undefined) return [{ ...file, whole: true }];
    const now = this.kept.inFolder(word, file.text, file.from !== this.at.top);
    const names = { names: now, sure: now.length === 1 };
    return [file, ...this.shows(names, null, { command: null })];
  }

  /**
   * What `judge` makes of the words. Git alone knows whether `:/tax*` is a commit whose message
   * says so or a path: then both are judged, and the commit is only what it may be.
   */
  private eachReading(read: ReadArgs, judge: (words: Words) => Operand[], skipped = 0): Operand[] {
    if (this.isMistaken(wordsBefore(read, skipped), read)) return [];
    const operands = judge(this.words(read, skipped));
    const before = wordsBefore(read, skipped);
    if (!before.some((word) => this.kindOf(word, read) === "either")) return operands;
    const others = judge(this.words(read, skipped, "revision"));
    return [...operands, ...others.map((operand) => ({ ...operand, unsure: true }))];
  }

  /**
   * Whether git only says that there is no file of such a name: in front of `--` it looks for one,
   * from the folder it runs in, for `:!taxes` too.
   */
  private isMistaken(words: readonly string[], read: ReadArgs): boolean {
    const { loose, changed } = this.at;
    if (loose || changed !== "nothing" || read.afterDashes !== null) return false;
    if (PIECE_BY_PIECE.has(this.subcommand)) return false;
    // After a flag that is not known here the word may be its value.
    if (this.subcommand !== "grep" && !read.items.every(isKnownFlag)) return false;
    return words.some((word) => {
      const name = /^:[!^](?![/!^(:])([^*?[\\]+)$/.exec(word)?.[1];
      return name !== undefined && !hasMark(name) && this.isNowhere(name);
    });
  }

  private words(read: ReadArgs, skipped = 0, either: "path" | "revision" = "path"): Words {
    const words: Words = { revisions: [], files: [], specs: [] };
    for (const word of wordsBefore(read, skipped).flatMap((one) => this.endsOf(one))) {
      const file = this.fileInRevision(word);
      const kind = this.kindOf(word, read);
      if (file) words.files.push(file);
      else if ((kind === "either" ? either : kind) === "path") words.specs.push(word);
      else words.revisions.push(word);
    }
    words.specs.push(...(read.afterDashes ?? []));
    return words;
  }

  /** What of the repository a command is about: `none` when no path says so. */
  private limits(specs: readonly string[], read: ReadArgs | null = null, none = ":/"): Limits {
    this.at.spend(specs.length * PER_PATHSPEC);
    // All that the changes hold, once one of them has to do with the paths given.
    if (read?.has("full-diff", "follow")) return limitsOf([], ":/", this.at);
    const last = read?.items.findLast(
      (item) => "flag" in item && /^(?:no-)?relative$/.test(item.flag),
    );
    // The folder `--relative` keeps to, `--relative=<path>` naming it from the top.
    const narrowed =
      last && "flag" in last && last.flag === "relative"
        ? last.value === null
          ? "."
          : `:(top,literal)${last.value}`
        : none;
    return limitsOf(specs, narrowed, this.at);
  }

  /**
   * What git shows, as far as it is within `limits`. `disk` for what is on disk, compared with or
   * searched for what git has; `areFiles` for two paths that are compared as they are on disk where
   * there is no repository; null for what git cannot be asked.
   */
  private shows(
    names: Names | null,
    limits: Limits | null,
    how: { command?: readonly string[] | null; disk?: boolean; areFiles?: boolean } = {},
  ): Operand[] {
    const { loose, changed } = this.at;
    const { command = [this.subcommand, ...this.args], disk = false, areFiles = false } = how;
    if (names?.names.length === 0) return [];
    const isKnown = names !== null && !loose;
    const later =
      changed === "everything" || (changed === "files" && disk && isKnown)
        ? changed === "everything"
          ? this.kept.all(true)
          : [this.kept.held()]
        : undefined;
    const now = isKnown ? names.names : this.kept.all(loose);
    const shown: GitShown = {
      now,
      ...(later ? { later } : {}),
      sure: isKnown && names.sure && changed !== "everything",
      elsewhere: changed === "everything" ? "unknown" : areFiles ? "files" : "nothing",
      // Read literally, no path says what to leave out.
      command:
        !command || !this.start || command.some(hasMark) || this.at.magic.has("literal")
          ? null
          : { ...this.start, words: [...this.start.words, ...command] },
    };
    const within = limits ? { limits } : {};
    return [
      { ...this.fromTop("."), ...within, shown },
      // The folder may be in a repository of its own.
      ...(loose ? [{ ...this.fromHere("."), unsure: true }] : []),
      ...this.modules().map((text) => ({ ...this.fromTop(text), ...within, unsure: true })),
      ...(this.goesIntoModules()
        ? [{ ...this.fromTop("."), ...within, unsure: true, inModules: true as const }]
        : []),
    ];
  }

  /**
   * Whether the changes in the repositories inside this one are shown as well: git has only one
   * name for each of those, whatever of it is private.
   */
  private goesIntoModules(): boolean {
    this.intoModules ??=
      this.at.changed === "everything" ||
      this.args.some((arg) => arg.startsWith("--submodule=d")) ||
      this.start === null ||
      this.start.words.some((word) => /^diff\.submodule=\s*d|^--config-env/i.test(word)) ||
      this.settings().some((text) => text === null || GOES_INTO_MODULES.test(text));
    return this.intoModules;
  }

  /** What is in the files that say how git is set up; null for one that cannot be read. */
  private settings(): (string | null)[] {
    const { home, top, gitDir } = this.at;
    const own = process.env["GIT_CONFIG_GLOBAL"];
    const general = process.env["XDG_CONFIG_HOME"] || join(home, ".config");
    const files = [
      join(gitDir ?? join(top, ".git"), "config"),
      ...(own ? [own] : [join(home, ".gitconfig"), join(general, "git", "config")]),
      ...(process.platform === "win32" ? [] : ["/etc/gitconfig"]),
    ];
    this.at.spend(files.length * PER_LOOKUP);
    // In a further work tree `.git` is a file, and the settings are where that says.
    const isElsewhere = !gitDir && lookUp(join(top, ".git")) === "file";
    return [...files.map(smallFile), ...(isElsewhere ? [null] : [])];
  }

  /** The folders of the repositories inside this one, which git can be told to go through. */
  private modules(): string[] {
    const text = smallFile(join(this.at.top, ".gitmodules"));
    return text === null ? ["."] : modulePaths(text);
  }

  /** What a search that goes past what git has takes in. */
  private onDisk(specs: readonly string[], limits: Limits): Operand[] {
    const { folder, top, loose } = this.at;
    if (loose) return [this.fromHere(".")];
    const folders = specs.map(this.spec).flatMap((spec) => {
      if (spec.excludes) return [];
      const pattern = patternOf(spec, folder, top);
      return [pattern ? folderOf(pattern) : "."];
    });
    const here = relative(top, folder).split(sep).join("/") || ".";
    return [...new Set(folders.length === 0 ? [here] : folders)].map((text) => ({
      ...this.fromTop(text),
      limits,
    }));
  }

  /** The two ends of a range that names a path in one of them (`HEAD~1:app..HEAD:app`). */
  private endsOf(word: string): string[] {
    const at = word.indexOf("..");
    const colon = colonIn(word);
    if (at === -1 || colon < 1 || this.exists(resolve(this.at.top, word.slice(colon + 1)))) {
      return [word];
    }
    const from = word.slice(0, at);
    const to = word.slice(at).replace(/^\.{2,3}/, "");
    // `HEAD:../app` is a folder further up.
    if (/[:/]$/.test(from) && /^(?:\/|$)/.test(to)) return [word];
    return [from || "HEAD", to || "HEAD"];
  }

  /** What git takes a word before `--` for: by its look, or by what is on disk. */
  private kindOf(word: string, read: ReadArgs): "path" | "revision" | "either" {
    if (ONLY_PATHS.has(this.subcommand)) return "path";
    if (/^:\/./s.test(word)) {
      // `:/text` is the commit whose message says so, before it is a file at the top.
      const name = word.slice(2);
      if (read.afterDashes !== null) return "revision";
      if (this.exists(resolve(this.at.top, name))) return "path";
      if (!hasMark(name) && !/[*?[\\]/.test(name)) return "revision";
      // No message is searched for a pattern that begins with "any number of".
      return /^[*?]/.test(name) ? "path" : "either";
    }
    if (/^:[/!^(]/.test(word)) return "path";
    if (read.afterDashes !== null || word.includes(ANY)) return "revision";
    // `HEAD^{/fix.*}` and `main@{yesterday}` are revisions.
    const hasPattern = (/[*?[]/.test(word) || hasMark(word)) && !/[\^@]\{/.test(word);
    return hasPattern || this.exists(word) ? "path" : "revision";
  }

  /** Whether it is certain that there is nothing by that name. */
  private isNowhere(word: string): boolean {
    this.at.spend(PER_LOOKUP);
    return lookUp(locate(word, this.at.folder, false, this.at.home).path, false) === "nothing";
  }

  private exists(word: string): boolean {
    if (hasMark(word) || word === "" || word.length > MAX_PATH_LENGTH) return false;
    const known = this.onDiskNow.get(word);
    if (known !== undefined) return known;
    const { path } = locate(word, this.at.folder, false, this.at.home);
    this.at.spend(PER_LOOKUP);
    // One in a folder git may not look into is an error to it, whatever it is taken for.
    const isThere = ["file", "folder"].includes(lookUp(path, false));
    this.onDiskNow.set(word, isThere);
    return isThere;
  }

  private readonly spec = (word: string): Pathspec => readPathspec(word, this.at.magic);

  private fromTop(text: string): Operand {
    return { text, from: this.at.top, whole: true, repository: this.at.top };
  }

  private fromHere(text: string, whole = true): Operand {
    const { folder, loose, top } = this.at;
    return { text, from: folder, whole, repository: top, ...(loose ? { loose } : {}) };
  }
}

/** What is named in a revision, without all that is in it. */
function nameOnly(files: readonly InRevision[]): Operand[] {
  return files.map((file) => {
    const named: Operand & { word?: string } = { ...file };
    delete named.word;
    return named;
  });
}

/** The commit she is on and those before it, and what was put aside from there. */
const IS_HERE = /^(?:HEAD|@|(?:refs\/)?stash(?:@\{\d+\})?)(?:[~^]\d*)*$/;

/** Where the path begins that is named in a revision (`main@{12:30}:app`); -1 without one. */
function colonIn(word: string): number {
  let depth = 0;
  for (let at = 0; at < word.length; at += 1) {
    const char = word[at];
    if (char === "{" && /[\^@]/.test(word[at - 1] ?? "")) depth += 1;
    else if (char === "}" && depth > 0) depth -= 1;
    else if (char === ":" && depth === 0) return at;
  }
  return -1;
}

/** What a word names for git to look at: the ends of a range, and of a path what it is in. */
function objectsIn(word: string): string[] {
  if (word.startsWith(":")) return word.startsWith(":/") ? [word] : [];
  const colon = colonIn(word);
  const revision = (colon === -1 ? word : word.slice(0, colon)).replace(/^\^/, "");
  const ends = /[\^@]\{[^}]*\.\.[^}]*\}/.test(revision) ? [revision] : revision.split(/\.{2,3}/);
  return ends.map(
    (end) =>
      end
        .replace(/\^(?:[!@]|-\d*)$/, "")
        .replace(/(?:\^\{(?:commit|tree|object|tag|blob|)\})+$/, "") || "HEAD",
  );
}

/** The git commands that say which objects a command shows that takes them by a flag. */
function listsOf(subcommand: string, read: ReadArgs): string[][] {
  const flags = read.items.flatMap((item) =>
    "flag" in item && /^(?:all|branches|tags|remotes|glob|exclude)$/.test(item.flag)
      ? [`--${item.flag}${item.value === null ? "" : `=${item.value}`}`]
      : [],
  );
  const goesBack = subcommand === "reflog" || read.has("g", "walk-reflogs", "reflog");
  return [
    ...(flags.length > 0 ? [["rev-parse", ...flags]] : []),
    ...(goesBack ? [["log", "-g", "--format=%H"]] : []),
  ];
}

/** What is shown when it may be any of the files that are named. */
function anyOfThem(now: readonly GitNames[]): GitShown {
  return { now, sure: false, elsewhere: "nothing", command: null };
}

function namesOnly(question: GitNames | null): Names | null {
  return question && { names: [question], sure: true };
}

/** Two trees to compare; with one, or none, it is the files on disk or in the index. */
function areTwo(revisions: readonly string[]): boolean {
  return revisions.length > 1 || /\.\.|\^[!@-]/.test(revisions[0] ?? "");
}
