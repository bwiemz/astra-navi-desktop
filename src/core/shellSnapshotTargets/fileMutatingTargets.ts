import { posix } from "node:path";
import type { ChangeWay, SnapshotTarget } from "./types.ts";

export const FILE_MUTATING_SNAPSHOT_BINS = new Set([
  "touch",
  "cp",
  "mv",
  "ln",
  "install",
  "mkdir",
  "rmdir",
  "rm",
  "truncate",
  "tee",
  "chmod",
  "chown",
  "chgrp",
  "shred",
]);

export const DD_OPERAND_PREFIXES = [
  "if=",
  "of=",
  "bs=",
  "ibs=",
  "obs=",
  "cbs=",
  "skip=",
  "iseek=",
  "seek=",
  "oseek=",
  "count=",
  "conv=",
  "iflag=",
  "oflag=",
  "status=",
];

/** The options of `cp`, `mv` and `ln` in the order given, a long one as its letter. */
function optionLetters(args: readonly string[]): string {
  const LONG: Record<string, string> = {
    "--archive": "a", "--no-dereference": "P", "--dereference": "L", "--recursive": "R",
    "--link": "l", "--symbolic-link": "s", "--symbolic": "s",
  }; // prettier-ignore
  const end = args.indexOf("--");
  return (end < 0 ? args : args.slice(0, end))
    .map((arg) => LONG[arg] ?? (/^-[^-]/.test(arg) ? arg.slice(1) : ""))
    .join("");
}

/** What `cp`, `mv` or `ln` leaves at its destination; undefined when it writes into it. */
function wayOfCopying(bin: string, letters: string, args: readonly string[]): ChangeWay | undefined {
  if (bin === "mv") return "move";
  if (bin === "ln") return "link";
  if (bin !== "cp") return undefined;
  if (/[ls]/.test(letters)) return "link";
  // The last of these counts; without any, links are only kept as links in whole folders.
  const last = /.*([adPLH])/.exec(letters)?.[1];
  if (last === undefined ? /[rR]/.test(letters) : "adP".includes(last)) return "copyLinks";
  return args.includes("--remove-destination") ? "itself" : undefined;
}

/**
 * True unless the mode given to `chmod` or `mkdir -m` certainly leaves the owner all of
 * `needed` (`rw` for a file, `rwx` for a folder).
 */
function mayLock(mode: string, needed: "rw" | "rwx"): boolean {
  if (/^[0-7]{3,4}$/.test(mode)) {
    const owner = Number(mode.at(-3));
    const bits = needed === "rw" ? 6 : 7;
    return (owner & bits) !== bits;
  }
  return !mode.split(",").every((part) => /^(?:[ugoa]*\+[rwxXst]+|[go]+[-=][rwxXst]*)$/.test(part));
}

/** `windows`: a `\` parts the names of a path as `/` does. */
export function extractFileMutatingTargets(
  bin: string,
  args: readonly string[],
  windows: boolean = process.platform === "win32",
): { determinable: boolean; targets: SnapshotTarget[]; reason?: string } {
  const positionals: string[] = [];
  let pastDoubleDash = false;
  let locks: NonNullable<SnapshotTarget["locks"]> | false = false;
  /** Each a place on its own, changed in the same way. */
  const each = (
    paths: readonly string[],
    how: Omit<SnapshotTarget, "path" | "includeIfMissing"> = {},
  ): SnapshotTarget[] =>
    paths.map((path) => ({
      path,
      includeIfMissing: true,
      ...how,
      ...(locks ? { locks } : {}),
    }));

  if (bin === "rm" || bin === "rmdir" || bin === "mkdir" || bin === "touch" || bin === "tee" || bin === "shred" || bin === "truncate") {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i] ?? "";
      if (!pastDoubleDash && arg === "--") {
        pastDoubleDash = true;
        continue;
      }
      if (!pastDoubleDash && arg.startsWith("-") && arg !== "-") {
        if (bin === "rm") {
          if (
            /^-[fiIrRdv]+$/.test(arg) ||
            ["--force", "--interactive", "--recursive", "--dir", "--verbose", "--no-preserve-root", "--preserve-root", "--one-file-system"].includes(arg)
          ) {
            continue;
          }
          return { determinable: false, targets: [], reason: `rm flag "${arg}" is unsupported for snapshotting` };
        }
        if (bin === "rmdir") {
          if (arg === "-v" || arg === "--verbose" || arg === "--ignore-fail-on-non-empty") {
            continue;
          }
          return { determinable: false, targets: [], reason: `rmdir flag "${arg}" is unsupported for snapshotting` };
        }
        if (bin === "mkdir") {
          if (/^-[pv]+$/.test(arg) || arg === "--parents" || arg === "--verbose") {
            continue;
          }
          const mode = /^--mode=(.+)$/.exec(arg)?.[1];
          if (mode !== undefined) {
            locks ||= mayLock(mode, "rwx");
            continue;
          }
          if (/^-[pv]*m$/.test(arg) || arg === "--mode") {
            if (i + 1 >= args.length) return { determinable: false, targets: [], reason: `mkdir "${arg}" missing mode` };
            i += 1;
            locks ||= mayLock(args[i] ?? "", "rwx");
            continue;
          }
          return { determinable: false, targets: [], reason: `mkdir flag "${arg}" is unsupported for snapshotting` };
        }
        if (bin === "touch") {
          if (/^-[acmh]+$/.test(arg) || ["--no-create", "--no-dereference"].includes(arg) || /^--(?:time|date|reference)=.+$/.test(arg)) {
            continue;
          }
          if (/^-[acmh]*[dtr]$/.test(arg) || arg === "--date" || arg === "--reference") {
            if (i + 1 >= args.length) return { determinable: false, targets: [], reason: `touch "${arg}" missing value` };
            i += 1;
            continue;
          }
          return { determinable: false, targets: [], reason: `touch flag "${arg}" is unsupported for snapshotting` };
        }
        if (bin === "tee") {
          if (/^-[aip]+$/.test(arg) || ["--append", "--ignore-interrupts", "--output-error"].includes(arg) || /^--output-error=.+$/.test(arg)) {
            continue;
          }
          return { determinable: false, targets: [], reason: `tee flag "${arg}" is unsupported for snapshotting` };
        }
        if (bin === "shred") {
          if (/^-[fuvzx]+$/.test(arg) || ["--force", "--verbose", "--zero", "--exact", "--remove"].includes(arg) || /^--(?:remove|iterations|size|random-source)=.+$/.test(arg)) {
            continue;
          }
          if (arg === "-n" || arg === "-s" || arg === "--iterations" || arg === "--size" || arg === "--random-source") {
            if (i + 1 >= args.length) return { determinable: false, targets: [], reason: `shred "${arg}" missing value` };
            i += 1;
            continue;
          }
          return { determinable: false, targets: [], reason: `shred flag "${arg}" is unsupported for snapshotting` };
        }
        if (bin === "truncate") {
          if (/^-[co]+$/.test(arg) || ["--no-create", "--io-blocks"].includes(arg) || /^--(?:size|reference)=.+$/.test(arg)) {
            continue;
          }
          if (arg === "-s" || arg === "--size" || arg === "-r" || arg === "--reference") {
            if (i + 1 >= args.length) return { determinable: false, targets: [], reason: `truncate "${arg}" missing value` };
            i += 1;
            continue;
          }
          return { determinable: false, targets: [], reason: `truncate flag "${arg}" is unsupported for snapshotting` };
        }
      }
      positionals.push(arg);
    }
    if (bin !== "tee" && positionals.length === 0) {
      return { determinable: false, targets: [], reason: `${bin} has no target paths` };
    }
    return {
      determinable: true,
      targets: each(positionals, {
        ...(bin === "rm" || bin === "rmdir" || bin === "mkdir" ? { way: "itself" } : {}),
        ...(bin === "mkdir" ? { onlyNew: true } : {}),
      }),
    };
  }

  if (bin === "chmod" || bin === "chown" || bin === "chgrp") {
    let hasReference = false;
    let hasModeOrOwner = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i] ?? "";
      if (!pastDoubleDash && arg === "--") {
        pastDoubleDash = true;
        continue;
      }
      if (!pastDoubleDash && arg.startsWith("-") && arg !== "-") {
        if (bin === "chmod" && !hasReference && !hasModeOrOwner && /^-[rwxXstugo]+$/.test(arg)) {
          hasModeOrOwner = true;
          locks = true;
          continue;
        }
        if (arg.startsWith("--reference=")) {
          const val = arg.slice("--reference=".length);
          if (!val) return { determinable: false, targets: [], reason: `${bin} --reference= missing path` };
          hasReference = true;
          continue;
        }
        if (arg === "--reference") {
          const val = args[i + 1];
          if (!val) return { determinable: false, targets: [], reason: `${bin} --reference missing path` };
          hasReference = true;
          i += 1;
          continue;
        }
        if (bin !== "chmod" && (arg === "--from" || arg.startsWith("--from="))) {
          if (arg === "--from") {
            if (i + 1 >= args.length) return { determinable: false, targets: [], reason: `${bin} --from missing value` };
            i += 1;
          }
          continue;
        }
        const boolRe = bin === "chmod" ? /^-[cfvR]+$/ : /^-[cfvRhHLP]+$/;
        const longBools =
          bin === "chmod"
            ? ["--changes", "--silent", "--quiet", "--verbose", "--recursive", "--preserve-root", "--no-preserve-root"]
            : ["--changes", "--silent", "--quiet", "--verbose", "--recursive", "--no-dereference", "--dereference", "--preserve-root", "--no-preserve-root"];
        if (boolRe.test(arg) || longBools.includes(arg)) {
          continue;
        }
        return { determinable: false, targets: [], reason: `${bin} flag "${arg}" is unsupported for snapshotting` };
      }
      if (!hasReference && !hasModeOrOwner) {
        hasModeOrOwner = true;
        locks = bin !== "chmod" || mayLock(arg, "rw") || (mayLock(arg, "rwx") && "folder");
        continue;
      }
      positionals.push(arg);
    }
    if (positionals.length === 0) {
      return { determinable: false, targets: [], reason: `${bin} has no determinable target paths` };
    }
    locks ||= hasReference;
    return { determinable: true, targets: each(positionals) };
  }

  // cp, mv, ln, install
  // The shell leaves a `~` after an option's `=` as it is: a folder of that name.
  if (args.some((arg) => arg.startsWith("--target-directory=~"))) {
    return { determinable: false, targets: [], reason: `${bin} target folder starts with a plain ~` };
  }
  let targetDir: string | null = null;
  let hasNoTargetDir = false;
  let isInstallDirMode = false;
  /** `ln -n`: a link to a folder is replaced itself. */
  let replacesLinks = false;

  const allowedShortBool =
    bin === "cp"
      ? "afirRplsLPdHuvx"
      : bin === "mv"
        ? "finuv"
        : bin === "ln"
          ? "finsLPrv"
          : "CdDpsv";

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!pastDoubleDash && arg === "--") {
      pastDoubleDash = true;
      continue;
    }
    if (!pastDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (arg === "-T" || arg === "--no-target-directory") {
        hasNoTargetDir = true;
        continue;
      }
      if (arg.startsWith("--target-directory=")) {
        if (targetDir !== null) {
          return { determinable: false, targets: [], reason: `${bin} multiple target directories` };
        }
        const val = arg.slice("--target-directory=".length);
        if (!val) return { determinable: false, targets: [], reason: `${bin} --target-directory= empty` };
        targetDir = val;
        continue;
      }
      if (arg === "--target-directory" || arg === "-t") {
        if (targetDir !== null) {
          return { determinable: false, targets: [], reason: `${bin} multiple target directories` };
        }
        const val = args[i + 1];
        if (!val) return { determinable: false, targets: [], reason: `${bin} ${arg} missing directory` };
        targetDir = val;
        i += 1;
        continue;
      }
      if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 2) {
        const chars = arg.slice(1);
        const prefixChars = chars.slice(0, -1);
        const lastChar = chars[chars.length - 1] ?? "";
        if (
          lastChar === "t" &&
          [...prefixChars].every((ch) => allowedShortBool.includes(ch))
        ) {
          if (targetDir !== null) {
            return { determinable: false, targets: [], reason: `${bin} multiple target directories` };
          }
          const val = args[i + 1];
          if (!val) return { determinable: false, targets: [], reason: `${bin} ${arg} missing directory` };
          targetDir = val;
          if (bin === "install" && prefixChars.includes("d")) isInstallDirMode = true;
          i += 1;
          continue;
        }
      }
      if (bin === "install" && (arg === "-m" || arg === "-o" || arg === "-g" || arg === "--mode" || arg === "--owner" || arg === "--group")) {
        if (i + 1 >= args.length) return { determinable: false, targets: [], reason: `install "${arg}" missing value` };
        i += 1;
        continue;
      }
      // `--strip-program` runs any program: it is one of the options refused below.
      if (bin === "install" && /^--(?:mode|owner|group)=.+$/.test(arg)) {
        continue;
      }
      if (
        (bin === "cp" &&
          (["--archive", "--force", "--interactive", "--no-clobber", "--recursive", "--preserve", "--link", "--symbolic-link", "--dereference", "--no-dereference", "--verbose", "--update", "--one-file-system", "--remove-destination", "--strip-trailing-slashes", "--reflink"].includes(arg) ||
            /^--(?:preserve|reflink|sparse)=.+$/.test(arg))) ||
        (bin === "mv" &&
          ["--force", "--interactive", "--no-clobber", "--update", "--verbose", "--strip-trailing-slashes"].includes(arg)) ||
        (bin === "ln" &&
          ["--force", "--interactive", "--no-dereference", "--symbolic", "--logical", "--physical", "--relative", "--verbose"].includes(arg)) ||
        (bin === "install" &&
          ["--compare", "--directory", "--preserve-timestamps", "--strip", "--verbose"].includes(arg))
      ) {
        if (bin === "install" && arg === "--directory") isInstallDirMode = true;
        if (bin === "ln" && arg === "--no-dereference") replacesLinks = true;
        continue;
      }
      if (arg.startsWith("-") && !arg.startsWith("--")) {
        const chars = arg.slice(1);
        if ([...chars].every((ch) => allowedShortBool.includes(ch))) {
          if (bin === "install" && chars.includes("d")) isInstallDirMode = true;
          if (bin === "ln" && chars.includes("n")) replacesLinks = true;
          continue;
        }
      }
      return { determinable: false, targets: [], reason: `${bin} flag "${arg}" alters target semantics or is unsupported` };
    }
    positionals.push(arg);
  }

  const letters = optionLetters(args);
  const way = wayOfCopying(bin, letters, args);
  /** `src` ends up at `path`. */
  const put = (path: string, src: string): SnapshotTarget => ({
    path,
    includeIfMissing: true,
    ...(way === undefined ? {} : { way }),
    // A symbolic link holds a name, and nothing of the file.
    ...(way === "link" && letters.includes("s") ? {} : { from: [src] }),
  });
  const moved = (srcs: readonly string[]): SnapshotTarget[] =>
    bin === "mv" ? each(srcs, { way: "itself" }) : [];

  const resolveInDir = (dir: string, srcs: readonly string[]): SnapshotTarget[] | null => {
    const dests: SnapshotTarget[] = [];
    for (const src of srcs) {
      const cleaned = (windows ? src.replace(/\\/g, "/") : src).replace(/(?<!\/)\/+$/, "");
      const base = posix.basename(cleaned);
      if (!base || base === "." || base === "..") return null;
      // Behind a link, `..` is not the folder that the text names.
      const folder = /(?:^|\/)\.\.(?:\/|$)/.test(dir) ? `${dir}/${base}` : posix.join(dir, base);
      dests.push(put(folder, src));
    }
    return dests;
  };

  if (targetDir !== null) {
    if (hasNoTargetDir || isInstallDirMode || positionals.length === 0) {
      return { determinable: false, targets: [], reason: `${bin} target-directory arguments are ambiguous` };
    }
    const dests = resolveInDir(targetDir, positionals);
    if (!dests) {
      return { determinable: false, targets: [], reason: `${bin} source basename could not be resolved in target directory` };
    }
    return { determinable: true, targets: [...moved(positionals), ...dests] };
  }

  if (isInstallDirMode) {
    if (positionals.length === 0) {
      return { determinable: false, targets: [], reason: "install -d missing directory arguments" };
    }
    return { determinable: true, targets: each(positionals) };
  }

  if (positionals.length < 2) {
    return { determinable: false, targets: [], reason: `${bin} requires source and destination` };
  }
  if (hasNoTargetDir && positionals.length !== 2) {
    return { determinable: false, targets: [], reason: `${bin} -T requires exactly two operands` };
  }
  if (positionals.length === 2) {
    const src = positionals[0] ?? "";
    const dst = positionals[1] ?? "";
    const [within] = hasNoTargetDir ? [] : (resolveInDir(dst, [src]) ?? []);
    const target: SnapshotTarget = {
      ...put(dst, src),
      ...(within ? { inFolder: within.path } : {}),
      ...(replacesLinks && !dst.endsWith("/") ? { linkIsNoFolder: true } : {}),
    };
    return { determinable: true, targets: [...moved([src]), target] };
  }
  const destDir = positionals[positionals.length - 1] ?? "";
  const srcs = positionals.slice(0, -1);
  const dests = resolveInDir(destDir, srcs);
  if (!dests) {
    return { determinable: false, targets: [], reason: `${bin} multi-source destination could not be resolved` };
  }
  return { determinable: true, targets: [...moved(srcs), ...dests] };
}
