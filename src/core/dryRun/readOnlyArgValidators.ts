import { isAbsolute } from "node:path";
import { isSensitivePath } from "../riskRules.ts";

export function looksLikePathToken(raw: string): boolean {
  return (
    raw === "~" ||
    raw.startsWith("~/") ||
    raw.startsWith("~\\") ||
    /^~[^/]/.test(raw) ||
    isAbsolute(raw) ||
    raw.startsWith("./") ||
    raw.startsWith("../") ||
    raw === ".." ||
    raw.includes("/") ||
    raw.includes("\\")
  );
}

const FIND_ZERO_ARG_PRIMARIES = new Set([
  "!",
  "-not",
  "-and",
  "-a",
  "-or",
  "-o",
  "(",
  ")",
  "-depth",
  "-mount",
  "-xdev",
  "-daystart",
  "-follow",
  "-nowarn",
  "-warn",
  "-ignore_readdir_race",
  "-noignore_readdir_race",
  "-empty",
  "-executable",
  "-readable",
  "-writable",
  "-nogroup",
  "-nouser",
  "-print",
  "-print0",
  "-ls",
  "-prune",
  "-true",
  "-false",
]);

const FIND_VALUE_PRIMARIES = new Set([
  "-name",
  "-iname",
  "-lname",
  "-ilname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-regex",
  "-iregex",
  "-regextype",
  "-type",
  "-xtype",
  "-maxdepth",
  "-mindepth",
  "-size",
  "-mtime",
  "-mmin",
  "-atime",
  "-amin",
  "-ctime",
  "-cmin",
  "-used",
  "-links",
  "-inum",
  "-uid",
  "-gid",
  "-user",
  "-group",
  "-perm",
  "-fstype",
]);

const FIND_PATH_PRIMARIES = new Set(["-newer", "-anewer", "-cnewer", "-samefile"]);

const GIT_ALLOWED_GLOBAL_BOOL = new Set([
  "--no-pager",
  "-P",
  "--paginate",
  "--no-optional-locks",
  "--literal-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
]);

const GIT_READONLY_SUBCMDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "describe",
  "shortlog",
  "blame",
  "grep",
  "tag",
]);

const GIT_FORBIDDEN_SUBCMD_FLAGS = new Set([
  "--ext-diff",
  "--textconv",
  "--output",
  "--orderfile",
  "--exec",
  "--exec-path",
  "--config-env",
  "--git-dir",
  "--work-tree",
  "--upload-pack",
  "--open-files-in-pager",
  "-O",
  "-f",
  "--file",
  "--contents",
  "--revs-file",
  "--ignore-revs-file",
  "--mailmap",
]);

const GIT_FORBIDDEN_SUBCMD_PREFIXES = [
  "--output=",
  "--orderfile=",
  "--exec=",
  "--exec-path=",
  "--config-env=",
  "--git-dir=",
  "--work-tree=",
  "--upload-pack=",
  "--open-files-in-pager=",
  "--file=",
  "--contents=",
  "--revs-file=",
  "--ignore-revs-file=",
  "--mailmap=",
];

function skipGitRegexToken(raw: string, start: number): number {
  if (raw[start] !== "/") return -1;
  let i = start + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "/") {
      return i + 1;
    }
    i += 1;
  }
  return -1;
}

async function checkGitLineRangeArg(
  raw: string,
  checkPath: (raw: string) => Promise<string | null>,
): Promise<string | null> {
  if (raw.startsWith(":")) {
    const firstColon = raw.indexOf(":", 1);
    const lastColon = raw.lastIndexOf(":");
    if (lastColon <= 0 || firstColon <= 0) {
      if (raw === ":") return `git -L range "${raw}" is missing file path`;
      const maybePath = raw.slice(1);
      if (looksLikePathToken(maybePath) || isSensitivePath(maybePath)) {
        return checkPath(maybePath);
      }
      return null;
    }
    const firstTail = raw.slice(firstColon + 1);
    const tail = raw.slice(lastColon + 1);
    if (!firstTail || !tail) return `git -L range "${raw}" is missing file path`;
    if (
      lastColon >= 2 &&
      /^[A-Za-z]$/.test(raw[lastColon - 1] ?? "") &&
      raw[lastColon - 2] === ":" &&
      (tail.startsWith("\\") || tail.startsWith("/"))
    ) {
      const driveErr = await checkPath(raw.slice(lastColon - 1));
      if (driveErr) return driveErr;
      if (tail.startsWith("/")) {
        return checkPath(tail);
      }
      return null;
    }
    const firstErr = await checkPath(firstTail);
    if (firstErr) return firstErr;
    if (firstTail !== tail) {
      return checkPath(tail);
    }
    return null;
  }

  if (/^[A-Za-z]:[/\\]/.test(raw)) {
    return checkPath(raw);
  }

  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "/") {
      const afterRegex = skipGitRegexToken(raw, i);
      if (afterRegex === -1) {
        const lastColon = raw.lastIndexOf(":");
        if (lastColon >= 0) {
          const fallbackFile = raw.slice(lastColon + 1);
          if (!fallbackFile) return `git -L range "${raw}" is missing file path`;
          const colonErr = await checkPath(fallbackFile);
          if (colonErr) return colonErr;
        }
        if (looksLikePathToken(raw) || isSensitivePath(raw)) {
          return checkPath(raw);
        }
        return null;
      }
      i = afterRegex;
      continue;
    }
    if (ch === ":") {
      const filePart = raw.slice(i + 1);
      if (!filePart) return `git -L range "${raw}" is missing file path`;
      return checkPath(filePart);
    }
    i += 1;
  }

  if (looksLikePathToken(raw) || isSensitivePath(raw)) {
    return checkPath(raw);
  }
  return null;
}

async function validateGitArgs(
  args: readonly string[],
  checkPath: (raw: string) => Promise<string | null>,
): Promise<string | null> {
  let idx = 0;
  while (idx < args.length) {
    const arg = args[idx] ?? "";
    if (arg === "-C") {
      const dir = args[idx + 1];
      if (!dir) return 'git "-C" requires a directory argument';
      const err = await checkPath(dir);
      if (err) return err;
      idx += 2;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      const err = await checkPath(arg.slice(2));
      if (err) return err;
      idx += 1;
      continue;
    }
    if (GIT_ALLOWED_GLOBAL_BOOL.has(arg)) {
      idx += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return `git global option "${arg}" is simulated without live execution`;
    }
    break;
  }

  const subcmd = (args[idx] ?? "").toLowerCase();
  if (!subcmd || !GIT_READONLY_SUBCMDS.has(subcmd)) {
    return `git subcommand "${subcmd || "(none)"}" is simulated without live execution`;
  }
  const subArgs = args.slice(idx + 1);

  let hasBranchQueryFlag = false;
  let hasTagListFlag = false;
  let positionalCount = 0;
  let afterDoubleDash = false;

  for (let i = 0; i < subArgs.length; i += 1) {
    const a = subArgs[i] ?? "";
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith("-")) {
      if (
        a === "-c" ||
        a.startsWith("-c") ||
        a.startsWith("-O") ||
        a.startsWith("-f") ||
        (subcmd === "blame" && /^-[A-Za-z0-9]*S/.test(a)) ||
        (subcmd === "grep" && /^-[A-Za-df-z0-9]*[fO]/.test(a)) ||
        (subcmd !== "grep" &&
          !((subcmd === "log" || subcmd === "diff" || subcmd === "show") &&
            /^-[SGL]/.test(a)) &&
          /^-[A-Za-z0-9]*[fO]/.test(a)) ||
        GIT_FORBIDDEN_SUBCMD_FLAGS.has(a) ||
        GIT_FORBIDDEN_SUBCMD_PREFIXES.some((p) => a.startsWith(p))
      ) {
        return `git option "${a}" is simulated without live execution`;
      }
      const eqIdx = a.indexOf("=");
      if (eqIdx >= 0) {
        const val = a.slice(eqIdx + 1);
        if (looksLikePathToken(val) || isSensitivePath(val)) {
          const err = await checkPath(val);
          if (err) return err;
        }
      }
      if ((subcmd === "log" || subcmd === "blame") && a.startsWith("-L") && a.length > 2) {
        const err = await checkGitLineRangeArg(a.slice(2), checkPath);
        if (err) return err;
      }
      if (subcmd === "branch") {
        if (
          [
            "-d",
            "-D",
            "-m",
            "-M",
            "-c",
            "-C",
            "-f",
            "-t",
            "-u",
            "--force",
            "--delete",
            "--delete-merged",
            "--move",
            "--copy",
            "--edit-description",
            "--set-upstream-to",
            "--unset-upstream",
            "--track",
            "--no-track",
            "--create-reflog",
            "--no-list",
          ].includes(a) ||
          a.startsWith("--set-upstream-to=") ||
          a.startsWith("--delete-merged=") ||
          a.startsWith("--track=") ||
          (/^-[^-]/.test(a) && /[dDmMcCftu]/.test(a.slice(1)))
        ) {
          return `git branch option "${a}" is simulated without live execution`;
        }
        if (a === "-l" || a === "--list" || (/^-[alrviq]+$/.test(a) && a.includes("l"))) {
          hasBranchQueryFlag = true;
        }
      } else if (subcmd === "tag") {
        if (
          [
            "-l",
            "--list",
            "-n",
            "-i",
            "--ignore-case",
            "--no-color",
          ].includes(a) ||
          /^-n\d+$/.test(a) ||
          a.startsWith("--sort=") ||
          a.startsWith("--contains=") ||
          a.startsWith("--no-contains=") ||
          a.startsWith("--merged=") ||
          a.startsWith("--no-merged=") ||
          a.startsWith("--points-at=") ||
          a.startsWith("--format=") ||
          a.startsWith("--color=")
        ) {
          if (a === "-l" || a === "--list") hasTagListFlag = true;
        } else if (["--sort", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--color"].includes(a)) {
          if (i + 1 < subArgs.length) {
            const nextVal = subArgs[i + 1] ?? "";
            if (looksLikePathToken(nextVal) || isSensitivePath(nextVal)) {
              const err = await checkPath(nextVal);
              if (err) return err;
            }
            i += 1;
          }
        } else {
          return `git tag option "${a}" is simulated without live execution`;
        }
      } else if (
        (a === "-n" || a === "--max-count") &&
        (subcmd === "log" || subcmd === "shortlog" || subcmd === "rev-list") &&
        i + 1 < subArgs.length &&
        /^\d+$/.test(subArgs[i + 1] ?? "")
      ) {
        i += 1;
      } else if (
        a === "-U" &&
        (subcmd === "diff" || subcmd === "show" || subcmd === "log") &&
        i + 1 < subArgs.length &&
        /^\d+$/.test(subArgs[i + 1] ?? "")
      ) {
        i += 1;
      } else if (
        ["-A", "-B", "-C"].includes(a) &&
        (subcmd === "grep" || subcmd === "log" || subcmd === "show") &&
        i + 1 < subArgs.length &&
        /^\d+$/.test(subArgs[i + 1] ?? "")
      ) {
        i += 1;
      } else if (a === "-L" && (subcmd === "log" || subcmd === "blame") && i + 1 < subArgs.length) {
        const err = await checkGitLineRangeArg(subArgs[i + 1] ?? "", checkPath);
        if (err) return err;
        i += 1;
      }
      continue;
    }

    positionalCount += 1;
    if (afterDoubleDash || looksLikePathToken(a) || isSensitivePath(a)) {
      const err = await checkPath(a);
      if (err) return err;
    }
  }

  if (subcmd === "branch" && !hasBranchQueryFlag && positionalCount > 0) {
    return "git branch creation is simulated without live execution";
  }
  if (subcmd === "tag" && !hasTagListFlag && positionalCount > 0) {
    return "git tag creation is simulated without live execution";
  }
  return null;
}

export async function validateReadOnlyCommandArgs(
  bin: string,
  args: readonly string[],
  checkPath: (raw: string) => Promise<string | null>,
): Promise<string | null> {
  // Check any --flag=VALUE RHS that looks like a path or sensitive filename across all commands
  for (const a of args) {
    if (a.startsWith("--")) {
      const eqIdx = a.indexOf("=");
      if (eqIdx >= 0) {
        const val = a.slice(eqIdx + 1);
        if (looksLikePathToken(val) || isSensitivePath(val)) {
          const err = await checkPath(val);
          if (err) return err;
        }
      }
    }
  }

  if (bin === "git") {
    return validateGitArgs(args, checkPath);
  }

  if (bin === "find") {
    let idx = 0;
    while (idx < args.length) {
      const a = args[idx] ?? "";
      if (a.startsWith("-") || a === "!" || a === "(" || a === ")") break;
      const err = await checkPath(a);
      if (err) return err;
      idx += 1;
    }
    while (idx < args.length) {
      const a = args[idx] ?? "";
      if (FIND_ZERO_ARG_PRIMARIES.has(a)) {
        idx += 1;
        continue;
      }
      if (FIND_VALUE_PRIMARIES.has(a)) {
        if (idx + 1 >= args.length) return `find "${a}" missing value`;
        idx += 2;
        continue;
      }
      if (FIND_PATH_PRIMARIES.has(a)) {
        const p = args[idx + 1];
        if (!p) return `find "${a}" missing path`;
        const err = await checkPath(p);
        if (err) return err;
        idx += 2;
        continue;
      }
      return `find primary "${a}" is simulated without live execution`;
    }
    return null;
  }

  if (bin === "echo") {
    for (const a of args) {
      if (looksLikePathToken(a) || isSensitivePath(a)) {
        const err = await checkPath(a);
        if (err) return err;
      }
    }
    return null;
  }

  if (bin === "printf") {
    for (const a of args) {
      if (a.startsWith("-")) {
        return `printf flag "${a}" is simulated without live execution`;
      }
      if (looksLikePathToken(a) || isSensitivePath(a)) {
        const err = await checkPath(a);
        if (err) return err;
      }
    }
    return null;
  }

  if (bin === "true" || bin === "false" || bin === "whoami") {
    if (args.length > 0) {
      return `command "${bin}" with arguments is simulated without live execution`;
    }
    return null;
  }

  if (bin === "pwd") {
    for (const a of args) {
      if (!["-L", "-P", "--logical", "--physical"].includes(a)) {
        return `pwd argument "${a}" is simulated without live execution`;
      }
    }
    return null;
  }

  if (bin === "id") {
    for (const a of args) {
      if (
        !/^-[ugGnrza]+$/.test(a) &&
        !["--user", "--group", "--groups", "--name", "--real", "--zero"].includes(a)
      ) {
        return `id argument "${a}" is simulated without live execution`;
      }
    }
    return null;
  }

  if (bin === "uname") {
    for (const a of args) {
      if (
        !/^-[asnrvmpoi]+$/.test(a) &&
        ![
          "--all",
          "--kernel-name",
          "--nodename",
          "--kernel-release",
          "--kernel-version",
          "--machine",
          "--processor",
          "--hardware-platform",
          "--operating-system",
        ].includes(a)
      ) {
        return `uname argument "${a}" is simulated without live execution`;
      }
    }
    return null;
  }

  if (bin === "nproc") {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i] ?? "";
      if (a === "--all" || /^--ignore=\d+$/.test(a)) continue;
      if (a === "--ignore" && /^\d+$/.test(args[i + 1] ?? "")) {
        i += 1;
        continue;
      }
      return `nproc argument "${a}" is simulated without live execution`;
    }
    return null;
  }

  if (bin === "date") {
    for (const a of args) {
      if (
        ["-u", "--utc", "--universal", "-R", "--rfc-email", "--rfc-2822"].includes(a) ||
        /^-I(?:date|hours|minutes|seconds|ns)?$/.test(a) ||
        /^--iso-8601(?:=(?:date|hours|minutes|seconds|ns))?$/.test(a) ||
        a.startsWith("+")
      ) {
        continue;
      }
      return `date argument "${a}" is simulated without live execution`;
    }
    return null;
  }

  if (bin === "hostname") {
    for (const a of args) {
      if (
        !["-s", "-f", "-i", "-I", "--short", "--fqdn", "--ip-address", "--all-ip-addresses"].includes(
          a,
        )
      ) {
        return `hostname argument "${a}" is simulated without live execution`;
      }
    }
    return null;
  }

  if (bin === "which" || bin === "whereis" || bin === "type") {
    const allowedFlags =
      bin === "which"
        ? /^-[a]+$/
        : bin === "whereis"
          ? /^-[bmsuf]+$/
          : /^-[afpPt]+$/;
    for (const a of args) {
      if (a.startsWith("-")) {
        if (!allowedFlags.test(a)) {
          return `${bin} flag "${a}" is simulated without live execution`;
        }
        continue;
      }
      // A `:` makes a drive (`c:notes.txt`) on Windows, where cmd.exe's own `type` reads it.
      if (/[/\\:]/.test(a) || a.startsWith("~") || a.startsWith(".")) {
        return `${bin} path argument "${a}" is simulated without live execution`;
      }
    }
    return null;
  }

  if (bin === "tr") {
    let afterDD = false;
    for (const a of args) {
      if (!afterDD && a === "--") {
        afterDD = true;
        continue;
      }
      if (!afterDD && a.startsWith("-")) {
        if (
          !/^-[cCdst]+$/.test(a) &&
          !["--complement", "--delete", "--squeeze-repeats", "--truncate-set1"].includes(a)
        ) {
          return `tr flag "${a}" is simulated without live execution`;
        }
        continue;
      }
      if (looksLikePathToken(a) || isSensitivePath(a)) {
        const err = await checkPath(a);
        if (err) return err;
      }
    }
    return null;
  }

  // Remaining commands take files/directories as positional args
  const positionals: string[] = [];
  let uniqDashCount = 0;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? "";
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (afterDoubleDash || !a.startsWith("-") || a === "-") {
      if (a !== "-") {
        positionals.push(a);
      } else if (bin === "uniq") {
        uniqDashCount += 1;
      }
      continue;
    }

    // Per-command flag validation
    if (bin === "ls" || bin === "dir" || bin === "vdir") {
      if (
        /^-[aAbBcCdDfFgGhHiIkKlLmMnNoOpPqQrRsStTuUvVxX1]+$/.test(a) ||
        [
          "--all",
          "--almost-all",
          "--author",
          "--escape",
          "--classify",
          "--directory",
          "--dired",
          "--full-time",
          "--group-directories-first",
          "--human-readable",
          "--si",
          "--dereference",
          "--ignore-backups",
          "--inode",
          "--kibibytes",
          "--numeric-uid-gid",
          "--literal",
          "--hide-control-chars",
          "--show-control-chars",
          "--quote-name",
          "--reverse",
          "--recursive",
          "--size",
        ].includes(a) ||
        /^--(?:color|sort|time|time-style|width|tabsize)=/.test(a)
      ) {
        continue;
      }
      if (["-w", "--width", "-T", "--tabsize"].includes(a) && /^\d+$/.test(args[i + 1] ?? "")) {
        i += 1;
        continue;
      }
      if (["-I", "--ignore", "--hide"].includes(a) && i + 1 < args.length) {
        i += 1;
        continue;
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (bin === "cat" || bin === "tac" || bin === "nl" || bin === "rev") {
      if (
        bin === "cat" &&
        (/^-[AbeEnstTuv]+$/.test(a) ||
          [
            "--show-all",
            "--number-nonblank",
            "--show-ends",
            "--number",
            "--squeeze-blank",
            "--show-tabs",
            "--show-nonprinting",
          ].includes(a))
      ) {
        continue;
      }
      if (bin === "tac") {
        if (/^-[br]+$/.test(a) || ["--before", "--regex"].includes(a)) continue;
        if (["-s", "--separator"].includes(a) && i + 1 < args.length) {
          i += 1;
          continue;
        }
      }
      if (bin === "nl") {
        if (/^-[bhp]+$/.test(a)) continue;
        if (/^-[bfhnswvil].+/.test(a)) continue;
        if (["-b", "-f", "-h", "-n", "-s", "-w", "-v", "-i", "-l"].includes(a) && i + 1 < args.length) {
          i += 1;
          continue;
        }
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (bin === "head" || bin === "tail") {
      if (
        /^-[qvcz]+$/.test(a) ||
        /^-\d+$/.test(a) ||
        /^-[nc][+-]?\d+[bkmgtpezyBKMGTP]*$/.test(a) ||
        ["--quiet", "--silent", "--verbose", "--zero-terminated"].includes(a) ||
        /^--(?:lines|bytes)=[+-]?\d+[bkmgtpezyBKMGTP]*$/.test(a)
      ) {
        continue;
      }
      if (
        ["-n", "-c", "--lines", "--bytes"].includes(a) &&
        /^[+-]?\d+[bkmgtpezyBKMGTP]*$/.test(args[i + 1] ?? "")
      ) {
        i += 1;
        continue;
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (bin === "stat") {
      if (
        /^-[Ltf]+$/.test(a) ||
        ["--dereference", "--terse", "--file-system"].includes(a) ||
        /^--(?:format|printf)=/.test(a)
      ) {
        continue;
      }
      if (["-c", "--format"].includes(a) && i + 1 < args.length) {
        i += 1;
        continue;
      }
      return `stat flag "${a}" is simulated without live execution`;
    }

    if (bin === "file") {
      if (
        /^-[biLzNkpv]+$/.test(a) ||
        [
          "--brief",
          "--mime",
          "--mime-type",
          "--mime-encoding",
          "--dereference",
          "--uncompress",
          "--no-pad",
          "--preserve-date",
        ].includes(a)
      ) {
        continue;
      }
      return `file flag "${a}" is simulated without live execution`;
    }

    if (bin === "wc") {
      if (
        /^-[cmlLw]+$/.test(a) ||
        ["--bytes", "--chars", "--lines", "--max-line-length", "--words"].includes(a)
      ) {
        continue;
      }
      return `wc flag "${a}" is simulated without live execution`;
    }

    if (bin === "du") {
      if (
        /^-[abchHklmsSx0]+$/.test(a) ||
        /^-d\d+$/.test(a) ||
        /^--max-depth=\d+$/.test(a) ||
        [
          "--all",
          "--apparent-size",
          "--bytes",
          "--total",
          "--human-readable",
          "--si",
          "--summarize",
          "--separate-dirs",
          "--one-file-system",
          "--null",
        ].includes(a)
      ) {
        continue;
      }
      if (["-d", "--max-depth"].includes(a) && /^\d+$/.test(args[i + 1] ?? "")) {
        i += 1;
        continue;
      }
      return `du flag "${a}" is simulated without live execution`;
    }

    if (bin === "df") {
      if (
        /^-[aBhHiklmpPTx]+$/.test(a) ||
        [
          "--all",
          "--human-readable",
          "--si",
          "--inodes",
          "--local",
          "--portability",
          "--print-type",
          "--total",
        ].includes(a) ||
        /^--(?:type|exclude-type)=/.test(a)
      ) {
        continue;
      }
      if (["-t", "--type", "-x", "--exclude-type"].includes(a) && i + 1 < args.length) {
        i += 1;
        continue;
      }
      return `df flag "${a}" is simulated without live execution`;
    }

    if (bin === "readlink" || bin === "realpath") {
      if (
        /^-[femsqzn]+$/.test(a) ||
        [
          "--canonicalize",
          "--canonicalize-existing",
          "--canonicalize-missing",
          "--no-newline",
          "--quiet",
          "--silent",
          "--zero",
          "--strip",
          "--no-symlinks",
        ].includes(a)
      ) {
        continue;
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (
      bin === "md5sum" ||
      bin === "sha1sum" ||
      bin === "sha256sum" ||
      bin === "sha512sum" ||
      bin === "cksum" ||
      bin === "b2sum"
    ) {
      if (
        /^-[btcwqz]+$/.test(a) ||
        ["--binary", "--text", "--check", "--quiet", "--status", "--warn", "--strict", "--zero", "--tag"].includes(
          a,
        )
      ) {
        continue;
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (bin === "cut") {
      if (
        /^-[nsz]+$/.test(a) ||
        /^-[bcfd].+$/.test(a) ||
        ["--only-delimited", "--complement", "--zero-terminated"].includes(a) ||
        /^--(?:bytes|characters|delimiter|fields|output-delimiter)=/.test(a)
      ) {
        continue;
      }
      if (
        [
          "-b",
          "-c",
          "-f",
          "-d",
          "--bytes",
          "--characters",
          "--delimiter",
          "--fields",
          "--output-delimiter",
        ].includes(a) &&
        i + 1 < args.length
      ) {
        i += 1;
        continue;
      }
      return `cut flag "${a}" is simulated without live execution`;
    }

    if (bin === "diff" || bin === "cmp") {
      if (
        bin === "diff" &&
        (/^-[ucrqsiwbBNlndpT]+$/.test(a) ||
          /^-U\d+$/.test(a) ||
          /^--unified(?:=\d+)?$/.test(a) ||
          [
            "--recursive",
            "--brief",
            "--report-identical-files",
            "--ignore-case",
            "--ignore-all-space",
            "--ignore-space-change",
            "--ignore-blank-lines",
            "--new-file",
            "--minimal",
            "--side-by-side",
          ].includes(a))
      ) {
        continue;
      }
      if (bin === "diff" && a === "-U" && /^\d+$/.test(args[i + 1] ?? "")) {
        i += 1;
        continue;
      }
      if (
        bin === "cmp" &&
        (/^-[bls]+$/.test(a) ||
          ["--print-bytes", "--verbose", "--quiet", "--silent"].includes(a) ||
          /^--ignore-initial=/.test(a))
      ) {
        continue;
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (bin === "sort") {
      if (
        /^-[bdfghiMnRrVuzcC]+$/.test(a) ||
        /^-[kt].+$/.test(a) ||
        [
          "--reverse",
          "--numeric-sort",
          "--general-numeric-sort",
          "--human-numeric-sort",
          "--month-sort",
          "--random-sort",
          "--version-sort",
          "--unique",
          "--ignore-case",
          "--dictionary-order",
          "--ignore-leading-blanks",
          "--ignore-nonprinting",
          "--stable",
          "--zero-terminated",
          "--check",
        ].includes(a) ||
        /^--(?:key|field-separator)=/.test(a)
      ) {
        continue;
      }
      if (["-k", "-t", "--key", "--field-separator"].includes(a) && i + 1 < args.length) {
        i += 1;
        continue;
      }
      return `sort flag "${a}" is simulated without live execution`;
    }

    if (bin === "uniq") {
      if (
        /^-[cdDiuz]+$/.test(a) ||
        /^-[fsw]\d+$/.test(a) ||
        ["--count", "--repeated", "--unique", "--ignore-case", "--zero-terminated"].includes(a) ||
        /^--all-repeated(?:=.*)?$/.test(a) ||
        /^--(?:skip-fields|skip-chars|check-chars)=\d+$/.test(a)
      ) {
        continue;
      }
      if (
        ["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"].includes(a) &&
        /^\d+$/.test(args[i + 1] ?? "")
      ) {
        i += 1;
        continue;
      }
      return `uniq flag "${a}" is simulated without live execution`;
    }

    if (bin === "grep" || bin === "egrep" || bin === "fgrep") {
      if (
        /^-[ivnclLHhoqswxrREFPZ]+$/.test(a) ||
        /^-[mABC]\d+$/.test(a) ||
        /^-e.+$/.test(a) ||
        [
          "--line-number",
          "--ignore-case",
          "--invert-match",
          "--count",
          "--files-with-matches",
          "--files-without-match",
          "--only-matching",
          "--word-regexp",
          "--fixed-strings",
          "--extended-regexp",
          "--perl-regexp",
          "--recursive",
          "--dereference-recursive",
          "--no-filename",
          "--with-filename",
          "--quiet",
          "--silent",
          "--null",
        ].includes(a) ||
        /^--(?:color|regexp|max-count|after-context|before-context|context|include|exclude|exclude-dir)=/.test(
          a,
        )
      ) {
        continue;
      }
      if (
        [
          "-m",
          "-A",
          "-B",
          "-C",
          "-e",
          "--regexp",
          "--max-count",
          "--after-context",
          "--before-context",
          "--context",
          "--include",
          "--exclude",
          "--exclude-dir",
        ].includes(a) &&
        i + 1 < args.length
      ) {
        i += 1;
        continue;
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (bin === "rg") {
      if (
        /^-[ivnclHIoqwFSsLRau]+$/.test(a) ||
        /^-[ABCmMj]\d+$/.test(a) ||
        /^-[etTg].+$/.test(a) ||
        [
          "--files",
          "--files-with-matches",
          "--files-without-match",
          "--smart-case",
          "--ignore-case",
          "--case-sensitive",
          "--word-regexp",
          "--fixed-strings",
          "--hidden",
          "--no-ignore",
          "--json",
          "--line-number",
          "--no-heading",
          "--with-filename",
          "--no-filename",
          "--count",
          "--only-matching",
        ].includes(a) ||
        /^--(?:color|sort|after-context|before-context|context|max-count|regexp|type|type-not|glob|threads|max-columns)=/.test(
          a,
        )
      ) {
        continue;
      }
      if (
        [
          "-A",
          "-B",
          "-C",
          "-m",
          "-M",
          "-j",
          "-e",
          "-t",
          "-T",
          "-g",
          "--after-context",
          "--before-context",
          "--context",
          "--max-count",
          "--regexp",
          "--type",
          "--type-not",
          "--glob",
          "--threads",
          "--max-columns",
        ].includes(a) &&
        i + 1 < args.length
      ) {
        i += 1;
        continue;
      }
      return `rg flag "${a}" is simulated without live execution`;
    }

    return `${bin} flag "${a}" is simulated without live execution`;
  }

  if (bin === "uniq" && positionals.length + uniqDashCount > 1) {
    return "uniq with an output file argument is simulated without live execution";
  }

  for (const pos of positionals) {
    const err = await checkPath(pos);
    if (err) return err;
  }
  return null;
}
