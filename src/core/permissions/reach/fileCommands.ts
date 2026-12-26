import { posix } from "node:path";
import {
  ANY,
  flagNames,
  hasMark,
  isPattern,
  MAX_NAME,
  ReadArgs,
  SEEN,
  STAR,
  type FlagSpec,
  type Operand,
} from "./operands.ts";

/** What a command is fed, and what names may come out of it. */
export interface Input {
  /** True behind a pipe or with a file for its input. */
  piped: boolean;
  /** The names it may hold; `ANY` when that is not known. */
  names: readonly string[];
  /** True when it may well be only some of them (`ls | head -1`). */
  some?: true;
  /** All of it, when the line itself says what it is. */
  text?: string;
}

export interface FileReading {
  operands: Operand[];
  /** The names the command prints, for what comes after it; left out when not known. */
  prints?: readonly string[];
  /** True when it may well be only some of them. */
  some?: true;
  /** All that it prints, when the line itself says so. */
  text?: string;
  /** Commands it runs on what it finds, with `EACH` where the name goes. */
  runs?: readonly (readonly string[])[];
  /** The folder it goes to first, and runs them in. */
  base?: string;
}

/** Where a command that is run on each file has the name of it. */
export const EACH = "{}";

const GREP_FLAGS: FlagSpec = {
  short: "efmABCdD",
  long: flagNames(
    `regexp file max-count after-context before-context context include exclude exclude-dir
     exclude-from label directories devices binary-files group-separator`,
  ),
  complete: new Set(["binary"]),
};
const RIPGREP_FLAGS: FlagSpec = {
  short: "ABCEefgjmMrtTd",
  long: flagNames(
    `after-context before-context context encoding regexp file glob iglob threads max-count
     max-columns replace type type-not max-depth maxdepth max-filesize sort sortr color colors
     engine pre pre-glob ignore-file path-separator context-separator field-context-separator
     field-match-separator dfa-size-limit regex-size-limit type-add type-clear hyperlink-format
     hostname-bin`,
  ),
};
const AG_FLAGS: FlagSpec = {
  short: "ABCGgmpW",
  long: flagNames(
    `after before context file-search-regex ignore ignore-dir max-count path-to-ignore pager width
     depth workers`,
  ),
};
const ACK_FLAGS: FlagSpec = {
  short: "ABCm",
  long: flagNames(`after-context before-context context max-count output pager match`),
};
const FD_FLAGS: FlagSpec = {
  short: "tedEoScj",
  long: flagNames(
    `type extension max-depth min-depth exact-depth exclude owner size color threads
     changed-within changed-before change-newer-than change-older-than changed-after newer older
     base-directory search-path format max-results ignore-file and batch-size path-separator`,
  ),
};
/** `-x command`, `--exec=command`, and of `-Hx` what stands in front of it. */
const FD_RUNS = /^(-[^-tedEoScjxX]*)[xX](.*)$|^--exec(?:-batch)?(?:=(.*))?$/s;
/** What such a command has written where a part of the name goes: `{/}`, `{//}`, `{.}`, `{/.}`. */
const PART_OF_EACH = /\{(?:\/{1,2}|\/?\.)\}/g;
/** Flags with which `fd` still says every name it comes by. */
const FD_SAYS_ALL: ReadonlySet<string> = flagNames(
  `H hidden I no-ignore no-ignore-vcs no-ignore-parent u unrestricted L follow a absolute-path
   l list-details 0 print0 p full-path i ignore-case s case-sensitive g glob c color j threads
   d max-depth E exclude strip-cwd-prefix path-separator base-directory search-path batch-size`,
);
/** Flags by which it goes through what git is told to ignore, or by links to anywhere. */
const FD_EVERYTHING = [
  "I", "no-ignore", "no-ignore-vcs", "no-ignore-parent", "u", "unrestricted", "L", "follow",
]; // prettier-ignore
const TREE_FLAGS: FlagSpec = {
  short: "LPIoHT",
  long: flagNames("filelimit charset timefmt gitfile infofile"),
};
const DU_FLAGS: FlagSpec = {
  short: "dBXt",
  long: flagNames("max-depth block-size exclude exclude-from threshold files0-from time-style"),
};
const LS_FLAGS: FlagSpec = {
  short: "IwT",
  long: flagNames("ignore width tabsize hide block-size"),
};
const COPY_FLAGS: FlagSpec = {
  short: "tS",
  long: flagNames("target-directory suffix"),
  complete: new Set(),
};
const SCP_FLAGS: FlagSpec = { short: "cFiJloPSXD" };
const RSYNC_FLAGS: FlagSpec = {
  short: "efBTM",
  long: flagNames(
    `rsh filter exclude exclude-from include include-from files-from temp-dir compare-dest copy-dest
     link-dest partial-dir log-file log-file-format out-format password-file bwlimit block-size port
     timeout contimeout chmod chown usermap groupmap suffix backup-dir max-size min-size max-delete
     modify-window info debug rsync-path sockopts address outbuf iconv checksum-choice
     compress-level skip-compress stop-after remote-option`,
  ),
};
const TAR_FLAGS: FlagSpec = {
  short: "fCTXbgIHKLNVF",
  long: flagNames(
    `file directory files-from exclude exclude-from exclude-tag use-compress-program format
     transform xform owner group mode mtime blocking-factor strip-components listed-incremental
     newer level suffix label starting-file tape-length info-script`,
  ),
  complete: new Set(),
};
const ZIP_FLAGS: FlagSpec = { short: "btnP" };
const DIFF_FLAGS: FlagSpec = {
  short: "xXFILSWUCD",
  long: flagNames(
    `exclude exclude-from show-function-line ignore-matching-lines label starting-file width
     horizon-lines ifdef tabsize line-format palette from-file to-file`,
  ),
  complete: new Set(),
};

/** Flags whose values are no files, of the programs below that read what they are given. */
const READER_FLAGS: ReadonlyMap<string, FlagSpec> = new Map([
  ["head", { short: "nc", long: flagNames("lines bytes") }],
  ["tail", { short: "ncs", long: flagNames("lines bytes pid sleep-interval") }],
  ["cut", { short: "dfcb", long: flagNames("delimiter fields characters bytes") }],
  [
    "sort",
    { short: "ktST", long: flagNames("key field-separator buffer-size temporary-directory") },
  ],
  ["od", { short: "AjNtw", long: flagNames("address-radix skip-bytes read-bytes format") }],
  ["xxd", { short: "clsg" }],
  ["hexdump", { short: "nse" }],
  ["fold", { short: "w", long: flagNames("width") }],
  ["nl", { short: "bdfhilnsvw" }],
  ["column", { short: "csNo" }],
  ["awk", { short: "vF", long: flagNames("assign field-separator") }],
  ["diff", DIFF_FLAGS],
  ["colordiff", DIFF_FLAGS],
  ["bat", { short: "rlHm", long: flagNames("line-range language highlight-line style theme") }],
]);
/** Programs that show or copy what is in the files they are given. */
const READERS: ReadonlySet<string> = flagNames(
  `cat tac head tail less more wc nl sed awk gawk mawk strings xxd hexdump hd od base64 base32
   md5sum sha1sum sha224sum sha256sum sha384sum sha512sum shasum cksum b2sum sum stat file sort uniq
   cut paste join comm diff cmp colordiff jq yq bat batcat column fold fmt pr rev expand iconv gzip
   gunzip zcat bzip2 bzcat xz xzcat zstd zstdcat openssl install split`,
);
/** Of those, the ones whose first operand is a program, unless a flag brings one. */
const SCRIPT_FIRST: ReadonlyMap<string, readonly string[]> = new Map([
  ["sed", ["e", "f", "expression", "file"]],
  ["awk", ["f", "file"]],
  ["gawk", ["f", "file"]],
  ["mawk", ["f", "file"]],
  ["jq", ["f", "from-file"]],
  ["yq", ["from-file"]],
]);
/** Programs that run a script: what a wildcard names is handed to it. */
export const INTERPRETERS: ReadonlySet<string> = flagNames(
  "python python3 node deno bun ruby perl php",
);
/** Programs that hand on what comes in, with no file of their own named. */
const FILTERS: ReadonlySet<string> = flagNames("cat head tail sort uniq tee grep egrep fgrep rg");
/** Those that hand on only some of it. */
const CUTS: ReadonlySet<string> = flagNames("head tail");

export const SEARCHES: ReadonlySet<string> = flagNames("grep egrep fgrep rgrep ugrep rg ag ack");

export function readsFiles(verb: string): boolean {
  return READERS.has(verb) || WALKS.has(verb) || INTERPRETERS.has(verb);
}

const HERE = ".";
/** How a program is told to go through the links it meets in a folder. */
const LINK_FLAGS: ReadonlyMap<string, readonly string[]> = new Map([
  ["rg", ["L", "follow"]],
  ["ag", ["f", "follow"]],
  ["ack", ["follow"]],
  ["fd", ["L", "follow"]],
  ["tree", ["l"]],
  ["du", ["L", "dereference"]],
  ["ls", ["L", "dereference"]],
  ["tar", ["h", "dereference"]],
  ["cp", ["L", "dereference"]],
  ["rsync", ["L", "k", "copy-links", "copy-unsafe-links", "copy-dirlinks"]],
]);

/** What an operand says when links below it are gone through as well. */
function links(follows: boolean): Pick<Operand, "followsLinks"> {
  return follows ? { followsLinks: true } : {};
}

function toldToFollow(verb: string, read: ReadArgs): Pick<Operand, "followsLinks"> {
  return links(read.has(...(LINK_FLAGS.get(verb) ?? [])));
}

/** How a program is told by name what to leave out. */
const LEAVING_OUT: ReadonlyMap<string, readonly string[]> = new Map([
  ["tar", ["--exclude"]],
  ["gtar", ["--exclude"]],
  ["bsdtar", ["--exclude"]],
  ["du", ["--exclude"]],
  ["rsync", ["--exclude"]],
  ["diff", ["-x", "--exclude"]],
  ["colordiff", ["-x", "--exclude"]],
  ["fd", ["-E", "--exclude"]],
  ["fdfind", ["-E", "--exclude"]],
  ["ls", ["-I", "--ignore"]],
  ["tree", ["-I"]],
]);

/** The words of a command without the names of what it leaves out: nothing is read by those. */
export function withoutLeftOut(verb: string, words: readonly string[]): readonly string[] {
  const flags = LEAVING_OUT.get(verb);
  if (!flags) return words;
  return words.filter(
    (word, i) =>
      !flags.includes(words[i - 1] ?? "") && !flags.some((flag) => word.startsWith(`${flag}=`)),
  );
}

/** What an operand says when folders are left out by their names alone, as they are written. */
function skipping(names: readonly string[]): Pick<Operand, "skips"> {
  const skips = names.filter(
    (name) => /[^.]/.test(name) && !/[\\/*?[\]{}!]/.test(name) && !hasMark(name),
  );
  return skips.length > 0 ? { skips } : {};
}

/**
 * The names that ripgrep's globs leave out: of two that fit a file the last one counts, and
 * `--iglob` comes after all others wherever it stands.
 */
function leftOutBy(globs: readonly string[]): string[] {
  const last = globs.findLastIndex((glob) => !glob.startsWith("!"));
  return globs
    .slice(last + 1)
    .map((glob) => glob.replace(/^!\*\*\/([^/]+)\/\*\*$|^!(?:\*\*\/)?([^/]+)\/?$/, "$1$2"));
}

/** What a search is told to leave out by name. */
function namesLeftOut(verb: string, read: ReadArgs): string[] {
  if (verb === "rg") return leftOutBy([...read.values("g", "glob"), ...read.values("iglob")]);
  if (verb !== "ag") return read.has("include-dir") ? [] : read.values("exclude-dir", "ignore-dir");
  // Told to search all files, it goes by none of these.
  const isAll = read.has("a", "t", "u", "all-types", "all-text", "unrestricted");
  return isAll ? [] : read.values("ignore", "ignore-dir");
}

/** `grep`, `rg` and their like: a pattern, then files and folders. */
function search(verb: string, args: readonly string[], input: Input): FileReading {
  const isGrep = verb.endsWith("grep");
  const read = new ReadArgs(
    args,
    isGrep ? GREP_FLAGS : verb === "rg" ? RIPGREP_FLAGS : verb === "ag" ? AG_FLAGS : ACK_FLAGS,
  );
  if (read.has("version", "help") || (verb === "rg" && read.has("type-list"))) {
    return { operands: [] };
  }
  const listsFiles =
    (verb === "rg" && read.has("files")) ||
    (verb === "ag" && read.values("g").length > 0) ||
    (verb === "ack" && read.has("f"));
  const hasPattern = listsFiles || read.has("e", "f", "regexp", "file", "match");
  const files = read.operands.slice(hasPattern ? 0 : 1);
  const patternFiles = verb === "ag" || verb === "ack" ? [] : read.values("f", "file");
  const recursive =
    !isGrep ||
    verb === "rgrep" ||
    read.has("r", "R", "recursive", "dereference-recursive") ||
    read.values("d", "directories").some((how) => /^=?rec/.test(how));
  const depth = numberOf(
    read.values("max-depth", "maxdepth", "depth", ...(verb === "rg" ? ["d"] : [])),
  );
  const left = skipping(namesLeftOut(verb, read));
  const how = {
    ...(isGrep ? links(read.has("R", "dereference-recursive")) : toldToFollow(verb, read)),
    ...left,
  };
  // `./*`: of the folders the shell names for it as well, but not of `*/` and `*/.`.
  const skipsNamed = (text: string): boolean =>
    isGrep && left.skips !== undefined && isPattern(text) && !/[\\/]\.{0,2}$/.test(text);
  const operands: Operand[] = patternFiles.map((text) => ({ text }));
  // Flags that are known only as the line runs may make it look through folders.
  const mayRecurse = !recursive && args.some((arg) => arg === ANY);
  for (const text of files) {
    if (text === "-") continue;
    operands.push({
      text,
      ...(recursive || mayRecurse ? { whole: true, ...how } : {}),
      ...(skipsNamed(text) ? { skipsNamed: true } : {}),
      ...(mayRecurse ? { unsure: true } : {}),
      ...(depth === null ? {} : { maxDepth: depth }),
    });
  }
  if (files.length > 0 || !recursive) {
    const filters = files.length === 0 && input.piped;
    return {
      operands,
      ...(filters
        ? { prints: input.names, some: true }
        : recursive && depth === null
          ? { prints: [SEEN] }
          : {}),
    };
  }
  // `grep -r` never reads what is piped to it; the others do, but for a list of files.
  if (input.piped && !isGrep && !listsFiles) {
    return { operands, prints: input.names, some: true };
  }
  operands.push({
    text: HERE,
    whole: true,
    ...how,
    ...(depth === null ? {} : { maxDepth: depth }),
  });
  return { operands, ...(depth === null ? { prints: [SEEN] } : {}) };
}

function numberOf(values: readonly string[]): number | null {
  const last = values.at(-1);
  return last !== undefined && /^\d+$/.test(last) ? Number(last) : null;
}

/** The folders `find` starts from, and how deep it goes. */
function find(args: readonly string[]): FileReading {
  if (args.some((arg) => /^--?(?:version|help)$/.test(arg))) return { operands: [] };
  let at = 0;
  let follows = args.includes("-follow");
  for (; /^-(?:[HLP]|O\d?|D)$/.test(args[at] ?? ""); at += args[at] === "-D" ? 2 : 1) {
    if (/^-[HLP]$/.test(args[at] ?? "")) follows = args[at] === "-L";
  }
  const roots: string[] = [];
  for (; at < args.length && !/^(?:-.|[(!,])/.test(args[at] ?? ""); at += 1)
    roots.push(args[at] ?? "");
  if (roots.length === 0) roots.push(HERE);
  // What it runs may have flags of the same name, and of its own the last one counts.
  const own: string[] = [];
  for (; at < args.length; at += 1) {
    if (/^-(?:exec|ok)(?:dir)?$/.test(args[at] ?? "")) {
      while (at < args.length && args[at] !== ";" && args[at] !== "+") at += 1;
    } else own.push(args[at] ?? "");
  }
  const depthAt = own.lastIndexOf("-maxdepth");
  const depth = depthAt === -1 ? null : numberOf([own[depthAt + 1] ?? ""]);
  return walked(roots, depth, links(follows));
}

/** Folders listed all the way down, or to `depth`. */
function walked(
  folders: readonly string[],
  depth: number | null,
  how: Pick<Operand, "followsLinks" | "skips">,
): FileReading {
  return {
    operands: folders.map((text) => ({
      text,
      whole: true,
      ...how,
      ...(depth === null ? {} : { maxDepth: depth }),
    })),
    prints:
      depth === null
        ? [SEEN]
        : depth > 1
          ? folders.map((text) => `${text}/${ANY}`)
          : folders.flatMap((text) =>
              depth === 0 ? [text] : [text, `${text}/${STAR}`, `${text}/.${STAR}`],
            ),
  };
}

const maybe = (operand: Operand): Operand => ({ ...operand, unsure: true });

/** The words of `fd` that are its own, and the commands it is to run on what it finds. */
function fdRuns(args: readonly string[]): { own: string[]; runs: string[][] } {
  const own: string[] = [];
  const runs: string[][] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    if (arg === "--") return { own: [...own, ...args.slice(at)], runs };
    const [run, before, short, long] = FD_RUNS.exec(arg) ?? [];
    if (run === undefined) {
      own.push(arg);
      continue;
    }
    if (before && before !== "-") own.push(before);
    const attached = short || long;
    // All that follows is the command's, flags as well, unless it was written right behind.
    const end = attached ? at + 1 : args.indexOf(";", at + 1);
    const words = attached ? [attached] : args.slice(at + 1, end === -1 ? undefined : end);
    if (words.length > 0) {
      const isGiven = words.some((word) => word.replace(PART_OF_EACH, EACH).includes(EACH));
      runs.push(
        [...words, ...(isGiven ? [] : [EACH])].map((word) => word.replace(PART_OF_EACH, ANY)),
      );
    }
    if (!attached) at = end === -1 ? args.length : end;
  }
  return { own, runs };
}

function fd(args: readonly string[]): FileReading {
  const { own, runs } = fdRuns(args);
  const read = new ReadArgs(own, FD_FLAGS);
  if (read.has("version", "help")) return { operands: [] };
  const named = read.values("search-path");
  const base = read.values("base-directory").at(-1);
  const folders = named.length > 0 ? named : read.operands.slice(1);
  const left = read.values("E", "exclude");
  const how = { ...toldToFollow("fd", read), ...skipping(left) };
  const reading = walked(
    (folders.length > 0 ? folders : [HERE]).map((folder) => inFolder(base ?? "", folder)),
    numberOf(read.values("d", "max-depth", "exact-depth")),
    how,
  );
  // It says only the names that fit its pattern, and those may all be elsewhere.
  const saysAll =
    /^\.?$/.test(read.operands[0] ?? "") &&
    read.items.every((item) => "operand" in item || FD_SAYS_ALL.has(item.flag)) &&
    (how.skips?.length ?? 0) === left.length;
  const operands = reading.operands.map((operand) => ({
    ...operand,
    ...(saysAll ? {} : { unsure: true }),
    ...(read.has(...FD_EVERYTHING) ? {} : { notIgnored: true as const }),
  }));
  return { ...reading, operands, runs, ...(base === undefined ? {} : { base }) };
}

function tar(args: readonly string[]): FileReading {
  const first = args[0] ?? "";
  let words = args;
  if (/^[A-Za-z]+$/.test(first)) {
    // The old spelling, `tar czf out.tgz src`: the letters' values follow one after the other.
    const values = args.slice(1);
    words = [
      ...[...first].flatMap((letter) =>
        TAR_FLAGS.short?.includes(letter) ? [`-${letter}`, values.shift() ?? ""] : [`-${letter}`],
      ),
      ...values,
    ];
  }
  const read = new ReadArgs(words, TAR_FLAGS);
  const packs = read.has(
    "c", "r", "u", "A", "d", "create", "append", "update", "catenate", "concatenate", "diff",
    "compare",
  ); // prettier-ignore
  if (!packs) return { operands: [] };
  const operands: Operand[] = [];
  let how: Omit<Operand, "text"> = { whole: true, ...toldToFollow("tar", read) };
  // Only at the start of a path when it is told so.
  const isAnchored = read.has("anchored");
  const left: string[] = [];
  let from = "";
  for (const item of read.items) {
    if ("operand" in item) operands.push({ text: inFolder(from, item.operand), ...how });
    else if (item.flag === "C" || item.flag === "directory")
      from = from.length > MAX_NAME ? ANY : inFolder(from, item.value ?? "");
    else if (item.flag === "exclude" && !isAnchored) {
      // It holds for what is named after it, and for nothing in front of it.
      left.push(...(skipping([item.value ?? ""]).skips ?? []));
      how = { ...how, skips: left.slice() };
    } else if (item.flag === "T" || item.flag === "files-from") {
      operands.push({ text: inFolder(from, ANY), ...how });
    }
  }
  return { operands };
}

function inFolder(folder: string, text: string): string {
  return folder === "" || /^(?:[/~]|[A-Za-z]:)/.test(text) ? text : `${folder}/${text}`;
}

function zip(args: readonly string[]): FileReading {
  // What to leave out or take in comes last, up to the next flag.
  const words: string[] = [];
  let listing = false;
  for (const arg of args) {
    if (/^-(?:[a-zA-Z]*[xi]|-exclude|-include)$/.test(arg)) listing = true;
    else if (arg.startsWith("-") || arg === "@") listing = false;
    if (!listing) words.push(arg);
  }
  const read = new ReadArgs(words, ZIP_FLAGS);
  const whole = read.has("r", "R", "recurse-paths", "recurse-patterns");
  const how = { whole, ...links(whole && !read.has("y", "symlinks")) };
  const operands: Operand[] = read.operands
    .slice(1)
    .map((text) => ({ text: text === "@" ? ANY : text, ...how }));
  if (read.has("@")) operands.push({ text: ANY, ...how });
  return { operands };
}

/** `cp`, `mv` and their like: everything but the last operand is read. */
function copy(verb: string, args: readonly string[]): FileReading {
  const read = new ReadArgs(
    args,
    verb === "rsync" ? RSYNC_FLAGS : verb === "scp" ? SCP_FLAGS : COPY_FLAGS,
  );
  const whole =
    verb === "mv" ||
    read.has("r", "recursive") ||
    (verb !== "scp" && read.has("a", "archive")) ||
    (verb === "cp" && read.has("R"));
  const intoFlag = verb === "cp" || verb === "mv" ? read.has("t", "target-directory") : false;
  const sources = intoFlag ? read.operands : read.operands.slice(0, -1);
  // Of several rules for a name the first one counts, and any flag may bring some.
  const isPlain = verb === "rsync" && !read.has("include", "include-from", "filter", "f", "F");
  const how = {
    whole,
    ...(verb === "scp" ? links(whole) : toldToFollow(verb, read)),
    ...skipping(isPlain ? read.values("exclude") : []),
  };
  const operands: Operand[] = sources
    .filter((text) => !/^(?:[\w.@-]{2,}:|rsync:\/\/)/.test(text))
    .map((text) => ({ text, ...how }));
  if (read.has("files-from")) operands.push({ text: ANY, ...how });
  return { operands };
}

type Walk = (args: readonly string[], verb: string) => FileReading;

const WALKS: ReadonlyMap<string, Walk> = new Map<string, Walk>([
  ["find", find],
  ["fd", fd],
  ["fdfind", fd],
  ["tar", tar],
  ["gtar", tar],
  ["bsdtar", tar],
  ["zip", zip],
  ["cp", (args, verb) => copy(verb, args)],
  ["mv", (args, verb) => copy(verb, args)],
  ["scp", (args, verb) => copy(verb, args)],
  ["rsync", (args, verb) => copy(verb, args)],
  ["ls", list],
  ["dir", list],
  [
    "tree",
    (args) => {
      const read = new ReadArgs(args, TREE_FLAGS);
      if (read.has("version", "help")) return { operands: [] };
      const folders = read.operands;
      const reading = walked(folders.length > 0 ? folders : [HERE], numberOf(read.values("L")), {
        ...toldToFollow("tree", read),
        ...skipping(read.values("I").flatMap((names) => names.split("|"))),
      });
      // What it is told to leave out may be all that is private.
      return read.has("I") ? { ...reading, operands: reading.operands.map(maybe) } : reading;
    },
  ],
  [
    "du",
    (args) => {
      const read = new ReadArgs(args, DU_FLAGS);
      if (read.has("version", "help")) return { operands: [] };
      const folders = read.operands.length > 0 ? read.operands : [HERE];
      if (read.has("s", "summarize")) return { operands: folders.map((text) => ({ text })) };
      return walked(folders, numberOf(read.values("d", "max-depth")), {
        ...toldToFollow("du", read),
        ...skipping(read.values("exclude")),
      });
    },
  ],
  [
    "rm",
    (args) => {
      const read = new ReadArgs(args, {});
      const whole = read.has("r", "R", "recursive");
      return { operands: read.operands.map((text) => ({ text, whole })) };
    },
  ],
  [
    "7z",
    (args) => ({
      operands: /^[au]$/.test(args[0] ?? "")
        ? new ReadArgs(args.slice(1), {}).operands
            .slice(1)
            .map((text) => ({ text, whole: true, ...links(!args.includes("-snl")) }))
        : [],
    }),
  ],
]);

function list(args: readonly string[]): FileReading {
  const read = new ReadArgs(args, LS_FLAGS);
  if (read.has("version", "help")) return { operands: [] };
  const named = read.operands;
  if (read.has("d", "directory")) {
    return { operands: named.map((text) => ({ text })), prints: named.length > 0 ? named : [HERE] };
  }
  const folders = named.length > 0 ? named : [HERE];
  const how = skipping(read.values("I", "ignore"));
  if (read.has("R", "recursive")) {
    return walked(folders, null, { ...toldToFollow("ls", read), ...how });
  }
  return {
    operands: folders.map((text) => ({ text, lists: true, ...how })),
    prints: [STAR, `.${STAR}`, ...named.filter(hasMark)],
  };
}

/** No more than this is written out of what `printf` makes of its words. */
const MAX_PRINTED = 20_000;

/** `echo` and `printf`: names that the shell fills in, and the text they print. */
function said(verb: "echo" | "printf", args: readonly string[]): FileReading {
  const escapes = verb === "printf" || args.some((arg) => /^-n?e/.test(arg));
  const words = args.filter((arg) => !/^-[neE]+$/.test(arg));
  const operands = words
    .filter((text) => hasMark(text) && !text.includes(ANY))
    .map((text) => ({ text, lists: false }));
  const text = verb === "printf" ? formatted(words) : words.join(" ");
  // `\x74` is a letter it does not show here.
  if (text === null || (escapes && /\\(?![nt])/.test(text))) return { operands, prints: [ANY] };
  const lines = escapes ? text.replaceAll("\\n", "\n").replaceAll("\\t", "\t") : text;
  return {
    operands,
    ...(hasMark(lines) ? {} : { text: lines }),
    prints: lines.split(/\s+/).filter(Boolean),
  };
}

/** What `printf` prints: its first word again and again, until all others are filled in. */
function formatted([format = "", ...values]: readonly string[]): string | null {
  if (hasMark(format) || /%[^%sbdiq]/.test(format)) return null;
  const holes = format.match(/%[sbdiq]/g)?.length ?? 0;
  const rounds = holes === 0 ? 1 : Math.max(1, Math.ceil(values.length / holes));
  if (rounds * format.length > MAX_PRINTED) return null;
  let at = 0;
  const fill = (_: string, kind: string): string => (kind === "%" ? "%" : (values[at++] ?? ""));
  return Array.from({ length: rounds }, () => format.replace(/%(.)/gs, fill)).join("");
}

/** What a program that works on files reads, by its arguments; null for any other program. */
export function fileReading(
  verb: string,
  args: readonly string[],
  input: Input,
): FileReading | null {
  if (SEARCHES.has(verb)) return search(verb, args, input);
  const walk = WALKS.get(verb === "7za" ? "7z" : verb);
  if (walk) return walk(args, verb);
  if (READERS.has(verb)) {
    const read = new ReadArgs(args, READER_FLAGS.get(verb) ?? {});
    const scriptFlags = SCRIPT_FIRST.get(verb);
    const files = read.operands.slice(scriptFlags && !read.has(...scriptFlags) ? 1 : 0);
    const isDiff = verb === "diff" || verb === "colordiff";
    const whole = isDiff && read.has("r", "recursive");
    const how = {
      whole,
      ...links(whole && !read.has("no-dereference")),
      ...skipping(isDiff ? read.values("x", "exclude") : []),
    };
    if (isDiff) files.push(...read.values("from-file", "to-file"));
    // Of a folder that is on one side only it says the name, not what is in it.
    const isEach = read.has("N", "new-file", "unidirectional-new-file");
    const passes = files.length === 0 && input.piped && FILTERS.has(verb);
    return {
      operands: files
        .filter((text) => text !== "-")
        .flatMap((text) =>
          whole && !isEach ? [{ text }, { text, ...how, unsure: true }] : [{ text, ...how }],
        ),
      ...(passes ? { prints: input.names } : {}),
      ...(passes && (input.some || CUTS.has(verb)) ? { some: true } : {}),
    };
  }
  if (INTERPRETERS.has(verb)) {
    return {
      operands: args
        .filter((text) => hasMark(text) && !text.includes(ANY) && !text.startsWith("-"))
        .map((text) => ({ text })),
    };
  }
  if (verb === "echo" || verb === "printf") return said(verb, args);
  if (verb === "dirname" || verb === "basename") {
    const [name = "", ending = ""] = args.filter((arg) => !arg.startsWith("-"));
    const part = verb === "dirname" ? posix.dirname(name) : posix.basename(name, ending);
    return { operands: [], prints: [name.includes(ANY) ? ANY : part] };
  }
  if (verb === "realpath" || verb === "readlink") {
    return { operands: [], prints: args.filter((arg) => !arg.startsWith("-")) };
  }
  if (verb === "tee") {
    const operands = args.filter((arg) => !arg.startsWith("-")).map((text) => ({ text }));
    return { operands, prints: input.names, ...(input.some ? { some: true } : {}) };
  }
  if (verb === "dd") {
    return {
      operands: args.flatMap((arg) => (/^[io]f=/.test(arg) ? [{ text: arg.slice(3) }] : [])),
    };
  }
  return null;
}
