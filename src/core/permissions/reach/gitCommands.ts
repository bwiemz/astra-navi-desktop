import { existsSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { nameOnAnotherMachineSync } from "../../pathIdentity.ts";
import {
  ANY,
  flagNames,
  hasMark,
  locate,
  ONE,
  ReadArgs,
  SET,
  STAR,
  type FlagSpec,
  type Operand,
  type Target,
} from "./operands.ts";
import type { FileReading } from "./fileCommands.ts";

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
  /** A repository's files are where `GIT_WORK_TREE` says. */
  workTree: string | null;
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
  const { home } = setting;
  let { folder, loose } = setting;
  let workTree = setting.workTree;
  let at = 0;
  for (; at < args.length && (args[at] ?? "").startsWith("-"); at += 1) {
    const read = new ReadArgs(args.slice(at, at + 2), GLOBAL_FLAGS);
    const item = read.items[0];
    if (!item || !("flag" in item)) continue;
    if (item.flag === "C") {
      const target = locate(item.value ?? "", folder, loose, home);
      folder = target.path;
      loose = target.rest.length > 0;
    } else if (item.flag === "work-tree") workTree = item.value;
    // The value stood in a word of its own.
    if (item.value !== null && read.items.length === 1 && args[at + 1] === item.value) at += 1;
  }
  const subcommand = (args[at] ?? "").toLowerCase();
  const rest = args.slice(at + 1);
  const known = workTree === null ? null : locate(workTree, folder, loose, home);
  const top = known && known.rest.length === 0 ? known.path : repositoryTop(folder);
  const git = new GitCommand(subcommand, rest, { folder, loose, home, top });
  return git.reading();
}

interface Repository {
  folder: string;
  loose: boolean;
  home: string;
  top: string;
}

class GitCommand {
  private readonly subcommand: string;
  private readonly args: readonly string[];
  private readonly at: Repository;

  constructor(subcommand: string, args: readonly string[], at: Repository) {
    this.subcommand = subcommand;
    this.args = args;
    this.at = at;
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
      const specs = paths.operands.map(readPathspec).filter((spec) => !spec.excludes);
      return {
        operands: [],
        ...(specs.length > 0
          ? { prints: specs.flatMap(({ text }) => [text, `${text}/${ANY}`]) }
          : {}),
      };
    }
    if (subcommand === "grep") return { operands: this.grep() };
    if (subcommand === "archive") {
      const read = new ReadArgs(args, ARCHIVE_FLAGS);
      if (read.has("l", "list")) return { operands: [] };
      return {
        operands: this.inTree(read.operands[0], read.operands.slice(1), this.fromHere(".")),
      };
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
      return { operands: this.scope(read) };
    }
    if (subcommand === "clone") {
      const from = new ReadArgs(args, { short: "bouc", long: flagNames("branch depth origin") })
        .operands[0];
      const isFolder = from !== undefined && !/:/.test(from);
      return { operands: isFolder ? [{ ...this.fromHere(from), unsure: true }] : [] };
    }
    if (COPIES.has(subcommand) || (subcommand === "worktree" && args[0] === "add")) {
      return { operands: [{ ...this.everything(), unsure: true }] };
    }
    if (PIECE_BY_PIECE.has(subcommand) && args[0] !== "show" && args[0] !== "list") {
      const read = new ReadArgs(args, subcommand === "commit" ? COMMIT_FLAGS : {});
      const shows =
        read.has("p", "patch") ||
        (subcommand === "add" && read.has("i", "interactive", "e", "edit")) ||
        (subcommand === "commit" && read.has("dry-run") && read.has("v", "verbose"));
      return { operands: shows ? this.scope(read) : [] };
    }
    if (subcommand === "status") {
      const read = new ReadArgs(args, {});
      return { operands: read.has("v", "verbose") ? this.scope(read) : [] };
    }
    if (SHOW_CHANGES.has(subcommand) || MAY_SHOW_CHANGES.has(subcommand)) {
      return { operands: this.changes() };
    }
    return { operands: [] };
  }

  /** `diff`, `show`, `log` and the like. */
  private changes(): Operand[] {
    // `stash show`, `reflog show`: what follows is what they are asked.
    const inner = /^(?:show|list|expire|exists|delete)$/.test(this.args[0] ?? "") ? 1 : 0;
    const read = new ReadArgs(this.args.slice(inner), CHANGE_FLAGS);
    const files = this.namedInRevisions(read);
    const asked = read.has(...PATCH_FLAGS);
    if (this.subcommand === "diff" && read.has("no-index")) {
      return read.operands.map((text) => ({ text, from: this.at.folder, whole: true }));
    }
    const shown = asked || (SHOW_CHANGES.has(this.subcommand) && !read.has(...OUTLINE_FLAGS));
    if (shown) {
      const lines = read.values("L").filter((range) => range.includes(":"));
      if (lines.length > 0) {
        return lines.map((range) => this.fromHere(range.slice(range.lastIndexOf(":") + 1), false));
      }
      const others = read.operands.length - files.length;
      return files.length > 0 && others === 0 ? files : [...files, ...this.scope(read)];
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
    for (const word of words) {
      const named = dashed.has(word) ? null : this.fileInRevision(word);
      if (named) files.push({ ...named, whole: true });
      else if (dashed.has(word) || this.isPathspec(word)) specs.push(word);
    }
    if (files.length > 0 && specs.length === 0) return files;
    return [...files, ...this.pathspecs(specs, this.fromHere("."))];
  }

  private catFile(): Operand[] {
    const read = new ReadArgs(this.args, { long: flagNames("path") });
    if (read.has("batch", "batch-command")) {
      const all = read.has("batch-all-objects");
      return [{ ...this.everything(), ...(all ? {} : { unsure: true }) }];
    }
    if (read.has("t", "s", "e", "batch-check")) return [];
    // `cat-file -p X` and `cat-file blob X`.
    const object = read.operands.at(-1);
    if (object === undefined) return [];
    const file = this.fileInRevision(object);
    return [file ?? { ...this.everything(), unsure: true }];
  }

  /** `<revision> <path>...`, the revision itself perhaps being `HEAD:taxes`. */
  private inTree(tree: string | undefined, paths: readonly string[], whole: Operand): Operand[] {
    const folder = tree === undefined ? null : this.fileInRevision(tree);
    if (folder) return [{ ...folder, whole: true }];
    return paths.length === 0 ? [whole] : paths.map((text) => this.fromHere(text));
  }

  /** The files named as `HEAD:taxes/2026.txt`. */
  private namedInRevisions(read: ReadArgs): Operand[] {
    const before = read.operands.slice(0, read.operands.length - (read.afterDashes?.length ?? 0));
    return before.flatMap((word) => this.fileInRevision(word) ?? []);
  }

  private fileInRevision(word: string): Operand | null {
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
    };
  }

  /** What a command that takes `[<revision>...] [--] [<path>...]` is about. */
  private scope(read: ReadArgs): Operand[] {
    const dashed = read.afterDashes ?? [];
    const before = read.operands.slice(0, read.operands.length - dashed.length);
    const shows = this.subcommand === "show";
    const specs = before.filter((word) => {
      // `show :/text` is the commit whose message says so.
      if (shows && word.startsWith(":/")) return false;
      return this.fileInRevision(word) === null && this.isPathspec(word);
    });
    const relative = read.has("relative");
    return this.pathspecs([...specs, ...dashed], relative ? this.fromHere(".") : this.everything());
  }

  /** Before `--`, a word is a path when git can tell it is one: by its look, or on disk. */
  private isPathspec(word: string): boolean {
    if (/^:[/!^(]/.test(word)) return true;
    if (word.includes(ANY)) return false;
    return hasMark(word) || /[*?[]/.test(word) || this.exists(word);
  }

  private exists(word: string): boolean {
    if (hasMark(word) || word === "") return false;
    const { path } = locate(word, this.at.folder, false, this.at.home);
    if (nameOnAnotherMachineSync(path) !== null) return false;
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  }

  private pathspecs(specs: readonly string[], none: Operand): Operand[] {
    const operands: Operand[] = [];
    const without: Target[] = [];
    for (const spec of specs) {
      const { text, fromTop, excludes } = readPathspec(spec);
      const from = fromTop ? this.at.top : this.at.folder;
      if (excludes) {
        // One that is not known up front leaves nothing out.
        if (!spec.includes(ANY) && !this.at.loose) {
          without.push(locate(text, from, false, this.at.home));
        }
      } else operands.push(fromTop ? { ...this.everything(), text } : this.fromHere(text));
    }
    if (operands.length === 0) operands.push(none);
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

/** A pathspec with its "magic" (`:/`, `:!`, `:(top,exclude)`) read off. */
function readPathspec(spec: string): { text: string; fromTop: boolean; excludes: boolean } {
  const long = /^:\(([^)]*)\)(.*)$/s.exec(spec);
  const short = long ? null : /^:([/!^]+):?(.*)$/s.exec(spec);
  const magic = long?.[1]?.split(",") ?? [];
  const text = long?.[2] ?? short?.[2] ?? spec;
  return {
    // Git's own wildcards work though the shell saw none, and `*` goes through folders.
    text: magic.includes("literal")
      ? text
      : text
          .replaceAll("*", ANY)
          .replaceAll(STAR, ANY)
          .replace(/\uE003+/g, ANY)
          .replace(/[?\uE001]/g, ONE)
          .replace(/\[|\uE002/g, SET) || ".",
    fromTop: magic.includes("top") || (short?.[1]?.includes("/") ?? false),
    excludes: magic.includes("exclude") || /[!^]/.test(short?.[1] ?? ""),
  };
}
