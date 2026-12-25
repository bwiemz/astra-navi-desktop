import { existsSync, lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { nameOnAnotherMachineSync } from "../../pathIdentity.ts";
import type { FileReading } from "./fileCommands.ts";
import { KeptNames } from "./keptNames.ts";
import {
  ANY,
  flagNames,
  hasMark,
  locate,
  ReadArgs,
  type FlagSpec,
  type Operand,
} from "./operands.ts";
import {
  folderOf,
  namesOf,
  patternOf,
  readPathspec,
  type PathPattern,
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
    `since until after before author committer grep grep-reflog max-count skip diff-filter output
     date encoding src-prefix dst-prefix line-prefix rotate-to skip-to diff-algorithm anchored
     find-object ignore-matching-lines exclude min-parents max-parents`,
  ),
};
const GREP_FLAGS: FlagSpec = {
  short: "efABCm",
  attached: "O",
  long: flagNames("max-depth max-count threads after-context before-context context"),
};
const ARCHIVE_FLAGS: FlagSpec = {
  short: "o",
  long: flagNames("format output prefix remote exec add-file add-virtual-file mtime"),
};
const COMMIT_FLAGS: FlagSpec = {
  short: "mFCcSt",
  long: flagNames(
    "message file author date reuse-message reedit-message fixup squash template cleanup trailer",
  ),
};

/** Subcommands that print the changes themselves unless told to print less. */
const SHOW_CHANGES: ReadonlySet<string> = flagNames("diff show difftool");
/** Subcommands that print them when asked to. */
const MAY_SHOW_CHANGES: ReadonlySet<string> = flagNames(
  "log whatchanged reflog diff-tree diff-index diff-files stash",
);
/** Subcommands that go through changes piece by piece with `-p`, printing them. */
const PIECE_BY_PIECE: ReadonlySet<string> = flagNames("add checkout restore reset commit stash");
/** Subcommands that copy what is in the repository to somewhere the rules may not cover. */
const COPIES: ReadonlySet<string> = flagNames("fast-export bundle");
/** Subcommands that compare or search the files of the work tree, besides what git has kept. */
const IN_WORK_TREE: ReadonlySet<string> = flagNames(
  "diff difftool diff-files diff-index grep status add commit checkout restore reset stash",
);
const MAGIC_FLAG = /^(literal|glob|noglob|icase)-pathspecs$/;

const PATCH_FLAGS = [
  "p", "u", "patch", "U", "unified", "patch-with-stat", "patch-with-raw", "c", "cc", "dd",
  "remerge-diff", "binary", "L", "check",
]; // prettier-ignore
/** With one of these and none of the above, only names, sizes and counts are printed. */
const OUTLINE_FLAGS = [
  "stat", "name-only", "name-status", "numstat", "shortstat", "summary", "dirstat", "cumulative",
  "raw", "quiet", "s", "no-patch", "compact-summary",
]; // prettier-ignore

export interface GitSetting {
  folder: string;
  /** True when the shell may be in a folder below that one. */
  loose: boolean;
  home: string;
  /** What a variable of the shell holds (`GIT_DIR`), when the line sets it. */
  variable: (name: string) => string | undefined;
}

/** The top folder of the repository `folder` is in, or `folder` itself outside of one. */
export function repositoryTop(folder: string): string {
  if (nameOnAnotherMachineSync(folder) !== null) return folder;
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at;
    if (dirname(at) === at) return folder;
  }
}

export function gitReading(args: readonly string[], setting: GitSetting): FileReading {
  const { home, variable } = setting;
  let { folder, loose } = setting;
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
  for (; at < args.length && (args[at] ?? "").startsWith("-"); at += 1) {
    const read = new ReadArgs(args.slice(at, at + 2), GLOBAL_FLAGS);
    const item = read.items[0];
    if (!item || !("flag" in item)) continue;
    if (item.flag === "C") {
      const target = locate(item.value ?? "", folder, loose, home);
      folder = target.path;
      loose = target.rest.length > 0;
    } else if (item.flag === "work-tree") workTree = item.value ?? undefined;
    else if (item.flag === "git-dir") gitDir = item.value ?? undefined;
    else addMagic(item.flag);
    // The value stood in a word of its own.
    if (item.value !== null && read.items.length === 1 && args[at + 1] === item.value) at += 1;
  }
  const subcommand = (args[at] ?? "").toLowerCase();
  const rest = args.slice(at + 1);
  /** A place the line names, when it is known up front. */
  const placeOf = (text: string | undefined): string | null => {
    const place = text === undefined ? null : locate(text, folder, loose, home);
    return place && place.rest.length === 0 ? place.path : null;
  };
  const tree = placeOf(workTree);
  const kept = placeOf(gitDir);
  const own: Repository = { folder, loose, home, top: tree ?? repositoryTop(folder), magic };
  if (kept === null) return new GitCommand(subcommand, rest, own).reading();
  // Without a work tree named as well, the folder git runs in is taken for it.
  const here = { ...own, top: tree ?? folder, gitDir: kept };
  const top = basename(kept) === ".git" ? dirname(kept) : kept;
  if (tree !== null || top === folder) return new GitCommand(subcommand, rest, here).reading();
  const there = new GitCommand(subcommand, rest, { ...own, folder: top, top }).reading();
  if (!IN_WORK_TREE.has(subcommand)) return there;
  const both = new GitCommand(subcommand, rest, here).reading();
  return { operands: [...there.operands, ...both.operands] };
}

interface Repository {
  folder: string;
  loose: boolean;
  home: string;
  top: string;
  magic: ReadonlySet<PathspecMagic>;
  /** Where git keeps what it knows, when the line says so. */
  gitDir?: string;
}

/** The words of a command that takes `[<revision>...] [--] [<path>...]`, told apart. */
interface Words {
  revisions: string[];
  specs: string[];
}

class GitCommand {
  private readonly subcommand: string;
  private readonly args: readonly string[];
  private readonly at: Repository;
  private readonly kept: KeptNames;

  constructor(subcommand: string, args: readonly string[], at: Repository) {
    this.subcommand = subcommand;
    this.args = args;
    this.at = at;
    this.kept = new KeptNames(at);
  }

  reading(): FileReading {
    const { subcommand, args } = this;
    if (subcommand === "rev-parse") {
      return {
        operands: [],
        ...(args.includes("--show-toplevel") ? { prints: [this.at.top] } : {}),
      };
    }
    if (subcommand === "ls-files") {
      const paths = new ReadArgs(args, { short: "xX", long: flagNames("exclude exclude-from") });
      const specs = paths.operands.map(this.spec).filter((spec) => !spec.excludes);
      return { operands: [], ...(specs.length > 0 ? { prints: specs.flatMap(namesOf) } : {}) };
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
      return { operands: read.operands.map((text) => this.fromHere(text, false)) };
    }
    if (subcommand === "format-patch" || subcommand === "range-diff") {
      const read = new ReadArgs(args, { ...CHANGE_FLAGS, short: "ov" });
      const words = this.words(read);
      const { revisions } = words;
      // A revision by itself is where the patches begin, unless their number is given.
      const since =
        revisions.length === 1 &&
        !read.has("root") &&
        !read.items.some((item) => "flag" in item && /^\d+$/.test(item.flag));
      const from = since
        ? revisions.map((one) => (one.includes("..") ? one : `${one}..HEAD`))
        : null;
      const names =
        subcommand === "range-diff"
          ? this.kept.all()
          : this.kept.ofCommits(read, from ? { ...words, revisions: from } : words);
      return { operands: [...this.scope(read), names] };
    }
    if (subcommand === "clone") {
      const from = new ReadArgs(args, { short: "bouc", long: flagNames("branch depth origin") })
        .operands[0];
      if (from === undefined || from.includes(":")) return { operands: [] };
      const { path: folder, rest } = locate(from, this.at.folder, this.at.loose, this.at.home);
      const source = { ...this.at, folder, top: folder, loose: rest.length > 0 };
      return {
        operands: [{ ...this.fromHere(from), unsure: true }, new KeptNames(source).all()],
      };
    }
    if (COPIES.has(subcommand) || (subcommand === "worktree" && args[0] === "add")) {
      return { operands: this.anythingKept() };
    }
    if (PIECE_BY_PIECE.has(subcommand) && args[0] !== "show" && args[0] !== "list") {
      const read = new ReadArgs(args, subcommand === "commit" ? COMMIT_FLAGS : {});
      const shows =
        read.has("p", "patch") ||
        (subcommand === "add" && read.has("i", "interactive", "e", "edit")) ||
        (subcommand === "commit" && read.has("dry-run") && read.has("v", "verbose"));
      return { operands: shows ? this.uncommitted(read) : [] };
    }
    if (subcommand === "status") {
      const read = new ReadArgs(args, {});
      return { operands: read.has("v", "verbose") ? this.uncommitted(read) : [] };
    }
    if (SHOW_CHANGES.has(subcommand) || MAY_SHOW_CHANGES.has(subcommand)) {
      return { operands: this.changes() };
    }
    return { operands: [] };
  }

  /** What is not committed yet, shown piece by piece. */
  private uncommitted(read: ReadArgs): Operand[] {
    const words = this.words(read);
    const revision = words.revisions[0] ?? read.values("s", "source")[0] ?? "HEAD";
    return [...this.scope(read), this.kept.ofWorkTree(revision, words.specs)];
  }

  /** `diff`, `show`, `log` and the like. */
  private changes(): Operand[] {
    const { subcommand } = this;
    // `stash show`, `reflog show`: what follows is what they are asked.
    const inner = /^(?:show|list|expire|exists|delete)$/.exec(this.args[0] ?? "")?.[0] ?? "";
    const read = new ReadArgs(this.args.slice(inner === "" ? 0 : 1), CHANGE_FLAGS);
    if (subcommand === "diff" && read.has("no-index")) {
      return read.operands.map((text) => ({ text, from: this.at.folder, whole: true }));
    }
    const files = this.namedInRevisions(read);
    // `stash show` prints a summary only as long as it is told nothing else.
    const told = read.items.some(
      (item) => "flag" in item && !/^(?:u|include-untracked|only-untracked)$/.test(item.flag),
    );
    const shows =
      SHOW_CHANGES.has(subcommand) || (subcommand === "stash" && inner === "show" && told);
    if (read.has(...PATCH_FLAGS) || (shows && !read.has(...OUTLINE_FLAGS))) {
      const lines = read.values("L").filter((range) => range.includes(":"));
      if (lines.length > 0) {
        return lines.map((range) => this.fromHere(range.slice(range.lastIndexOf(":") + 1), false));
      }
      // Of a folder in a revision `show` lists the names; the others go through all of it.
      const named = subcommand === "show" ? files : files.flatMap((file) => this.allOf(file));
      const words = this.words(read);
      const others = read.operands.length - files.length;
      if (files.length > 0 && others === 0) return named;
      const names =
        inner === "show" && subcommand === "stash"
          ? this.kept.ofStash(words)
          : /^diff/.test(subcommand)
            ? this.kept.ofDifference(subcommand, read, words)
            : this.kept.ofCommits(read, words, subcommand, inner);
      return [...named, ...this.scope(read), names];
    }
    // Which changes hold a text tells something of what is in them.
    if (read.has("S", "G")) {
      return [...files, ...this.scope(read).map((operand) => ({ ...operand, unsure: true }))];
    }
    return files;
  }

  private grep(): Operand[] {
    const read = new ReadArgs(this.args, GREP_FLAGS);
    const words = read.operands.slice(read.has("e", "f") ? 0 : 1);
    const dashed = new Set(read.afterDashes ?? []);
    const files: Operand[] = [];
    const specs: string[] = [];
    const revisions: string[] = [];
    for (const word of words) {
      const named = dashed.has(word) ? null : this.fileInRevision(word);
      if (named) files.push(...this.allOf(named));
      else if (dashed.has(word) || this.isPathspec(word)) specs.push(word);
      else revisions.push(word);
    }
    if (files.length > 0 && specs.length === 0) return files;
    // Outside of the repository's own files, those it is told to ignore are searched as well.
    const ignored = read.has("no-index")
      ? !read.has("exclude-standard")
      : read.has("untracked") && read.has("no-exclude-standard");
    const operands = this.pathspecs(specs, this.fromHere(".")).map((operand) =>
      ignored ? { ...operand, ignored } : operand,
    );
    if (revisions.length > 0) operands.push(this.kept.ofTrees(revisions, specs));
    else if (read.has("cached")) operands.push(this.kept.ofIndex(specs));
    return [...files, ...operands];
  }

  /** `archive <revision> [<path>...]`, the revision itself perhaps being `HEAD:taxes`. */
  private archive(read: ReadArgs): Operand[] {
    const [tree, ...paths] = read.operands;
    const folder = tree === undefined ? null : this.fileInRevision(tree);
    if (folder) return this.allOf(folder);
    const operands = this.pathspecs(paths, this.fromHere("."));
    return tree === undefined ? operands : [...operands, this.kept.ofTrees([tree], paths)];
  }

  private catFile(): Operand[] {
    const read = new ReadArgs(this.args, { long: flagNames("path") });
    if (read.has("batch", "batch-command")) {
      return read.has("batch-all-objects") ? [this.everything()] : this.anythingKept();
    }
    if (read.has("t", "s", "e", "batch-check")) return [];
    // `cat-file -p X` and `cat-file blob X`.
    const object = read.operands.at(-1);
    if (object === undefined) return [];
    const file = this.fileInRevision(object);
    return file ? [file] : this.anythingKept();
  }

  /** Something git has, and which it is cannot be told. */
  private anythingKept(): Operand[] {
    return [{ ...this.everything(), unsure: true }, this.kept.all()];
  }

  /** The files named as `HEAD:taxes/2026.txt`. */
  private namedInRevisions(read: ReadArgs): Operand[] {
    const before = read.operands.slice(0, read.operands.length - (read.afterDashes?.length ?? 0));
    return before.flatMap((word) => this.fileInRevision(word) ?? []);
  }

  private fileInRevision(word: string): (Operand & { from: string }) | null {
    const index = /^:(?:[0-3]:)?(?![/!^(])(.+)$/s.exec(word);
    const inRevision = index ? null : /^([^:]+):(.*)$/s.exec(word);
    const path = index?.[1] ?? inRevision?.[2];
    if (path === undefined || (inRevision && this.exists(word))) return null;
    const here = path.startsWith("./") || path.startsWith("../");
    return {
      text: path === "" ? "." : path,
      from: here ? this.at.folder : this.at.top,
      repository: this.at.top,
      lists: true,
      ...(inRevision ? { kept: this.kept.inFolder(word, path, here) } : {}),
    };
  }

  /** A file named in a revision, or everything in it when it was a folder there. */
  private allOf({ kept, ...file }: Operand): Operand[] {
    return [
      { ...file, whole: true },
      ...(kept ? [{ text: ".", from: this.at.top, unsure: true, kept }] : []),
    ];
  }

  private words(read: ReadArgs): Words {
    const dashed = read.afterDashes ?? [];
    const before = read.operands.slice(0, read.operands.length - dashed.length);
    const revisions: string[] = [];
    const specs: string[] = [];
    for (const word of before) {
      if (this.fileInRevision(word) !== null) continue;
      // `show :/text` is the commit whose message says so.
      const isMessage = this.subcommand === "show" && word.startsWith(":/");
      if (!isMessage && this.isPathspec(word)) specs.push(word);
      else revisions.push(word);
    }
    return { revisions, specs: [...specs, ...dashed] };
  }

  /** What a command that takes `[<revision>...] [--] [<path>...]` is about. */
  private scope(read: ReadArgs): Operand[] {
    // All that the changes hold, once one of them has to do with the paths given.
    if (read.has("full-diff")) return [this.everything()];
    const { specs } = this.words(read);
    return this.pathspecs(specs, this.narrowed(read) ?? this.everything());
  }

  /** The folder `--relative` keeps to, `--relative=<path>` naming it from the top. */
  private narrowed(read: ReadArgs): Operand | null {
    const last = read.items.findLast(
      (item) => "flag" in item && /^(?:no-)?relative$/.test(item.flag),
    );
    if (!last || !("flag" in last) || last.flag !== "relative") return null;
    return last.value === null ? this.fromHere(".") : { ...this.everything(), text: last.value };
  }

  /** Before `--`, a word is a path when git can tell it is one: by its look, or on disk. */
  private isPathspec(word: string): boolean {
    if (/^:[/!^(]/.test(word)) return true;
    if (word.includes(ANY)) return false;
    // `HEAD^{/fix.*}` and `main@{yesterday}` are revisions.
    return (/[*?[]/.test(word) || hasMark(word)) && !/[\^@]\{/.test(word)
      ? true
      : this.exists(word);
  }

  private exists(word: string): boolean {
    if (hasMark(word) || word === "") return false;
    const { path } = locate(word, this.at.folder, false, this.at.home);
    if (nameOnAnotherMachineSync(path) !== null) return false;
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  }

  private readonly spec = (word: string): Pathspec => readPathspec(word, this.at.magic);

  private pathspecs(words: readonly string[], none: Operand): Operand[] {
    const { top, folder, loose } = this.at;
    const operands: Operand[] = [];
    const without: PathPattern[] = [];
    let including = false;
    for (const word of words) {
      const spec = this.spec(word);
      // Where it is from a folder that is not known, or what it is, cannot be told.
      const pattern = loose && !spec.fromTop ? null : patternOf(spec, folder, top);
      if (spec.excludes) {
        // One that is not known up front leaves nothing out.
        if (pattern) without.push(pattern);
        continue;
      }
      including = true;
      const compared = spec.wildcards !== "none" || spec.ignoresCase;
      if (compared && pattern) {
        operands.push({ ...this.everything(), text: folderOf(pattern), only: pattern });
      }
      // What the shell itself makes of it are names; so is what git does not take for a pattern.
      if (!compared || !pattern || hasMark(word)) {
        const text = spec.path || ".";
        operands.push(spec.fromTop ? { ...this.everything(), text } : this.fromHere(text));
      }
    }
    if (!including) operands.push(none);
    return without.length === 0 ? operands : operands.map((operand) => ({ ...operand, without }));
  }

  private everything(): Operand {
    return { text: ".", from: this.at.top, whole: true, repository: this.at.top };
  }

  private fromHere(text: string, whole = true): Operand {
    const { folder, loose, top } = this.at;
    return { text, from: folder, whole, repository: top, ...(loose ? { loose } : {}) };
  }
}
