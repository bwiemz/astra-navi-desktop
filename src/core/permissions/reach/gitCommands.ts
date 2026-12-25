import { existsSync, lstatSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { nameOnAnotherMachineSync } from "../../pathIdentity.ts";
import type { FileReading } from "./fileCommands.ts";
import { areTwo, KeptNames } from "./keptNames.ts";
import {
  ANY,
  flagNames,
  hasMark,
  locate,
  ReadArgs,
  writtenOut,
  type FlagSpec,
  type GitNames,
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
     find-object ignore-matching-lines exclude glob min-parents max-parents`,
  ),
  complete: new Set(),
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
  /** True when git may have changed what it keeps earlier on the line. */
  wrote: boolean;
}

export interface GitReading extends FileReading {
  subcommand: string;
}

/** The top folder of the repository `folder` is in, or `folder` itself outside of one. */
export function repositoryTop(folder: string): string {
  if (nameOnAnotherMachineSync(folder) !== null) return folder;
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at;
    if (dirname(at) === at) return folder;
  }
}

export function gitReading(line: readonly string[], setting: GitSetting): GitReading {
  const { home, variable, wrote } = setting;
  // Git takes `~` for a name like any other: the shell has written it out before.
  const args = line.map((word) => writtenOut(word, home));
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
  const own: Repository = { folder, loose, home, top: tree ?? repositoryTop(folder), magic, wrote };
  const readIn = (repository: Repository): GitReading => ({
    ...new GitCommand(subcommand, rest, repository).reading(),
    subcommand,
  });
  if (kept === null) return readIn(own);
  // Without a work tree named as well, the folder git runs in is taken for it.
  const here = { ...own, top: tree ?? folder, gitDir: kept };
  const top = basename(kept) === ".git" ? dirname(kept) : kept;
  if (tree !== null || top === folder) return readIn(here);
  const there = readIn({ ...own, folder: top, top });
  if (!IN_WORK_TREE.has(subcommand)) return there;
  return { subcommand, operands: [...there.operands, ...readIn(here).operands] };
}

interface Repository {
  folder: string;
  loose: boolean;
  home: string;
  top: string;
  magic: ReadonlySet<PathspecMagic>;
  wrote: boolean;
  /** Where git keeps what it knows, when the line says so. */
  gitDir?: string;
}

/** The words of a command that takes `[<revision>...] [--] [<path>...]`, told apart. */
interface Words {
  revisions: string[];
  /** The files and folders named in one (`HEAD:taxes/2026.txt`). */
  files: (Operand & { from: string })[];
  specs: string[];
}

/** The operands in front of `--`, without the first `skipped`. */
function wordsBefore(read: ReadArgs, skipped: number): string[] {
  return read.operands.slice(skipped, read.operands.length - (read.afterDashes?.length ?? 0));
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
      return { operands: this.eachReading(read, (words) => this.patches(read, words)) };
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
      return { operands: this.changes() };
    }
    return { operands: [] };
  }

  /**
   * `status -v` shows what is to be committed next, a second `-v` what is not as well: both of
   * the whole repository. `commit --dry-run -v` does the same with what it is told to commit.
   */
  private status(read: ReadArgs): Operand[] {
    const times = read.count("v", "verbose");
    if (times === 0) return [];
    const isCommit = this.subcommand === "commit";
    if (times > 1 || (isCommit && read.has("a", "all"))) {
      return [this.everything(), this.kept.ofWorkTree(undefined, [])];
    }
    const staged = this.kept.ofStaged([]);
    const next = { ...this.everything(), unsure: true };
    return [
      this.at.wrote ? next : { ...next, settledBy: staged.kept ?? [] },
      staged,
      ...(isCommit && read.operands.length > 0 ? this.uncommitted(read) : []),
    ];
  }

  /** What is not committed yet, shown piece by piece. */
  private uncommitted(read: ReadArgs): Operand[] {
    return this.eachReading(read, ({ revisions, specs }) => {
      const revision = revisions[0] ?? read.values("s", "source")[0];
      const names = this.kept.ofWorkTree(revision, specs);
      return [...this.scope(read, specs, this.kept.onDisk(specs)), names];
    });
  }

  /** The commits `format-patch` and `range-diff` print. */
  private patches(read: ReadArgs, words: Words): Operand[] {
    const { revisions, specs } = words;
    // A revision by itself is where the patches begin, unless their number is given.
    const since =
      revisions.length === 1 &&
      !read.has("root") &&
      !read.items.some((item) => "flag" in item && /^\d+$/.test(item.flag));
    const from = since
      ? revisions.map((one) => (one.includes("..") ? one : `${one}..HEAD`))
      : revisions;
    const names =
      this.subcommand === "range-diff"
        ? this.kept.all()
        : this.kept.ofCommits(read, { revisions: from, specs });
    return [...this.scope(read, specs, []), names];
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
      return this.eachReading(read, (words) => this.changed(read, words, inner));
    }
    return this.eachReading(read, ({ files, specs }) => {
      // Which changes hold a text tells something of what is in them.
      if (!read.has("S", "G")) return files;
      return [...files, ...this.scope(read, specs).map((one) => ({ ...one, unsure: true }))];
    });
  }

  /** What is in the changes themselves. */
  private changed(read: ReadArgs, words: Words, inner: string): Operand[] {
    const { subcommand } = this;
    const { revisions, files, specs } = words;
    // Of a folder in a revision `show` lists the names; the others go through all of it.
    const named = subcommand === "show" ? files : files.flatMap((file) => this.allOf(file));
    const compares = /^diff(?:-index|tool)?$/.test(subcommand);
    // One tree is compared with all there is on disk or in the index, even one of a folder.
    const onDisk = files.length === 1 && compares;
    if (files.length > 0 && revisions.length + specs.length === 0 && !onDisk) return named;
    const names =
      inner === "show" && subcommand === "stash"
        ? this.kept.ofStash(words)
        : onDisk && revisions.length === 0
          ? this.kept.ofIndex(specs)
          : /^diff/.test(subcommand)
            ? this.kept.ofDifference(subcommand, read, words)
            : this.kept.ofCommits(read, words, subcommand, inner);
    const throughDisk =
      onDisk || (/^diff(?!-tree)/.test(subcommand) && !areTwo(revisions) && !read.has("stdin"));
    const all = throughDisk ? this.kept.onDisk(specs) : [];
    return [...named, ...this.scope(read, specs, all), names];
  }

  private grep(): Operand[] {
    const read = new ReadArgs(this.args, GREP_FLAGS);
    const pattern = read.has("e", "f") ? 0 : 1;
    // Outside of the repository's own files, those it is told to ignore are searched as well.
    const outside = read.has("no-index", "untracked");
    const ignored = read.has("no-index")
      ? !read.has("exclude-standard")
      : read.has("untracked") && read.has("no-exclude-standard");
    return this.eachReading(
      read,
      ({ revisions, files, specs }) => {
        const named = files.flatMap((file) => this.allOf(file));
        if (files.length > 0 && specs.length === 0) return named;
        const names =
          revisions.length > 0
            ? this.kept.ofTrees(revisions, specs)
            : read.has("cached")
              ? this.kept.ofIndex(specs)
              : null;
        const all = revisions.length > 0 ? [] : outside ? undefined : this.kept.onDisk(specs);
        const operands = this.pathspecs(specs, this.fromHere("."), all);
        return [
          ...named,
          ...operands.map((operand) => (ignored ? { ...operand, ignored } : operand)),
          ...(names ? [names] : []),
        ];
      },
      pattern,
    );
  }

  /** `archive <revision> [<path>...]`, the revision itself perhaps being `HEAD:taxes`. */
  private archive(read: ReadArgs): Operand[] {
    const [tree, ...paths] = read.operands;
    const folder = tree === undefined ? null : this.fileInRevision(tree);
    if (folder) return this.allOf(folder);
    if (tree === undefined) return this.pathspecs(paths, this.fromHere("."));
    const names = this.kept.ofTrees([tree], paths);
    return [...this.pathspecs(paths, this.fromHere("."), []), names];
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

  /**
   * What `judge` makes of the words. Git alone knows whether `:/tax*` is a commit whose message
   * says so or a path: then both are judged, and the commit is only what it may be.
   */
  private eachReading(read: ReadArgs, judge: (words: Words) => Operand[], skipped = 0): Operand[] {
    const operands = judge(this.words(read, skipped));
    const before = wordsBefore(read, skipped);
    if (!before.some((word) => this.kindOf(word, read) === "either")) return operands;
    const others = judge(this.words(read, skipped, "revision"));
    return [...operands, ...others.map((operand) => ({ ...operand, unsure: true }))];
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

  /** What the changes of a command are about; for `all` see `pathspecs`. */
  private scope(read: ReadArgs, specs: readonly string[], all?: readonly GitNames[]): Operand[] {
    // All that the changes hold, once one of them has to do with the paths given.
    if (read.has("full-diff")) return [this.everything()];
    return this.pathspecs(specs, this.narrowed(read) ?? this.everything(), all);
  }

  /** The folder `--relative` keeps to, `--relative=<path>` naming it from the top. */
  private narrowed(read: ReadArgs): Operand | null {
    const last = read.items.findLast(
      (item) => "flag" in item && /^(?:no-)?relative$/.test(item.flag),
    );
    if (!last || !("flag" in last) || last.flag !== "relative") return null;
    return last.value === null ? this.fromHere(".") : { ...this.everything(), text: last.value };
  }

  /** The two ends of a range that names a path in one of them (`HEAD~1:app..HEAD:app`). */
  private endsOf(word: string): string[] {
    const at = word.indexOf("..");
    const colon = word.indexOf(":");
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
    const isPattern = (/[*?[]/.test(word) || hasMark(word)) && !/[\^@]\{/.test(word);
    return isPattern || this.exists(word) ? "path" : "revision";
  }

  private exists(word: string): boolean {
    if (hasMark(word) || word === "") return false;
    const { path } = locate(word, this.at.folder, false, this.at.home);
    if (nameOnAnotherMachineSync(path) !== null) return false;
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  }

  private readonly spec = (word: string): Pathspec => readPathspec(word, this.at.magic);

  /**
   * `none` is what is meant without any. `all` are the questions whose answers, with those of the
   * other operands, name every file a pattern takes in; undefined when nothing can say that.
   */
  private pathspecs(words: readonly string[], none: Operand, all?: readonly GitNames[]): Operand[] {
    const { top, folder, loose, wrote } = this.at;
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
        // What git says now need not hold any longer by then.
        const settled = all && !loose && !wrote ? { settledBy: all } : {};
        operands.push({
          ...this.everything(),
          text: folderOf(pattern),
          only: pattern,
          ...settled,
        });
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
