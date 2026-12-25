import { posix } from "node:path";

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

export function extractFileMutatingTargets(
  bin: string,
  args: readonly string[],
): { determinable: boolean; targets: string[]; reason?: string } {
  const positionals: string[] = [];
  let pastDoubleDash = false;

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
          if (/^-[pv]+$/.test(arg) || arg === "--parents" || arg === "--verbose" || /^--mode=.+$/.test(arg)) {
            continue;
          }
          if (/^-[pv]*m$/.test(arg) || arg === "--mode") {
            if (i + 1 >= args.length) return { determinable: false, targets: [], reason: `mkdir "${arg}" missing mode` };
            i += 1;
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
    return { determinable: true, targets: positionals };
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
        continue;
      }
      positionals.push(arg);
    }
    if (positionals.length === 0) {
      return { determinable: false, targets: [], reason: `${bin} has no determinable target paths` };
    }
    return { determinable: true, targets: positionals };
  }

  // cp, mv, ln, install
  let targetDir: string | null = null;
  let hasNoTargetDir = false;
  let isInstallDirMode = false;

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
        continue;
      }
      if (arg.startsWith("-") && !arg.startsWith("--")) {
        const chars = arg.slice(1);
        if ([...chars].every((ch) => allowedShortBool.includes(ch))) {
          if (bin === "install" && chars.includes("d")) isInstallDirMode = true;
          continue;
        }
      }
      return { determinable: false, targets: [], reason: `${bin} flag "${arg}" alters target semantics or is unsupported` };
    }
    positionals.push(arg);
  }

  const resolveInDir = (dir: string, srcs: readonly string[]): string[] | null => {
    const dests: string[] = [];
    for (const src of srcs) {
      const cleaned = src.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "");
      const base = posix.basename(cleaned);
      if (!base || base === "." || base === "..") return null;
      dests.push(posix.join(dir, base));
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
    return {
      determinable: true,
      targets: bin === "mv" ? [...positionals, ...dests] : dests,
    };
  }

  if (isInstallDirMode) {
    if (positionals.length === 0) {
      return { determinable: false, targets: [], reason: "install -d missing directory arguments" };
    }
    return { determinable: true, targets: positionals };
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
    return {
      determinable: true,
      targets: bin === "mv" ? [src, dst] : [dst],
    };
  }
  const destDir = positionals[positionals.length - 1] ?? "";
  const srcs = positionals.slice(0, -1);
  const dests = resolveInDir(destDir, srcs);
  if (!dests) {
    return { determinable: false, targets: [], reason: `${bin} multi-source destination could not be resolved` };
  }
  return {
    determinable: true,
    targets: bin === "mv" ? [...srcs, ...dests] : dests,
  };
}
