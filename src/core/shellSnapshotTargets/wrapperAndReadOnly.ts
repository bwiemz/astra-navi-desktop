import { posix } from "node:path";

const SNAPSHOT_WRAPPER_BINS = new Set([
  "env",
  "command",
  "nohup",
  "nice",
  "ionice",
  "time",
  "timeout",
  "stdbuf",
]);

export const READONLY_SNAPSHOT_SAFE_BINS = new Set([
  "echo",
  "printf",
  "true",
  "false",
  "pwd",
  "whoami",
  "id",
  "uname",
  "nproc",
  "date",
  "hostname",
  "which",
  "whereis",
  "type",
  "ls",
  "dir",
  "vdir",
  "cat",
  "tac",
  "nl",
  "rev",
  "head",
  "tail",
  "stat",
  "file",
  "wc",
  "du",
  "df",
  "readlink",
  "realpath",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "sha512sum",
  "cksum",
  "b2sum",
  "cut",
  "tr",
  "diff",
  "cmp",
  "sort",
  "uniq",
  "grep",
  "egrep",
  "fgrep",
  "rg",
]);

const GIT_READONLY_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "tag",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "describe",
  "shortlog",
  "blame",
  "grep",
  "remote",
]);

const TIMEOUT_DUR_RE =
  /^[+-]?(?:inf(?:inity)?[smhd]?|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[smhd]?|0x(?:[0-9a-f]+(?:\.[0-9a-f]*)?|\.[0-9a-f]+)(?:p[+-]?\d+)?[smhd]?)$/i;

export function unwrapSegmentForSnapshot(
  bin: string,
  args: readonly string[],
): {
  ok: boolean;
  bin: string;
  args: string[];
  reason?: string;
} {
  let curBin = bin;
  let curArgs = [...args];
  for (let depth = 0; depth < 6; depth += 1) {
    const base = posix.basename(curBin.replace(/\\/g, "/")).replace(/\.exe$/i, "").toLowerCase();
    if (!SNAPSHOT_WRAPPER_BINS.has(base)) {
      return { ok: true, bin: base, args: curArgs };
    }
    let idx = 0;
    if (base === "env") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          if (tok === "-i" || tok === "-0" || tok === "-v" || tok === "--ignore-environment" || tok === "--null" || tok === "--debug") {
            idx += 1;
            continue;
          }
          if (tok === "-u" || tok === "--unset") {
            if (idx + 1 >= curArgs.length || !curArgs[idx + 1]) {
              return { ok: false, bin: base, args: curArgs, reason: `env "${tok}" missing value` };
            }
            idx += 2;
            continue;
          }
          if (/^--unset=.+$/.test(tok)) {
            idx += 1;
            continue;
          }
          if (/^-[i0v]+$/.test(tok)) {
            idx += 1;
            continue;
          }
          if (/^-[i0v]*u$/.test(tok)) {
            if (idx + 1 >= curArgs.length || !curArgs[idx + 1]) {
              return { ok: false, bin: base, args: curArgs, reason: `env "${tok}" missing value` };
            }
            idx += 2;
            continue;
          }
          return {
            ok: false,
            bin: base,
            args: curArgs,
            reason: `env flag "${tok}" cannot be deterministically snapshotted`,
          };
        }
        break;
      }
    } else if (base === "command") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-p") {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `command flag "${tok}" is unsupported for snapshotting` };
        }
        break;
      }
    } else if (base === "nohup") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `nohup flag "${tok}" is unsupported for snapshotting` };
        }
        break;
      }
    } else if (base === "time") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-p" || tok === "--portability") {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `time flag "${tok}" is unsupported for snapshotting` };
        }
        break;
      }
    } else if (base === "nice") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-n" || tok === "--adjustment") {
          if (idx + 1 >= curArgs.length || !/^[+-]?\d+$/.test(curArgs[idx + 1] ?? "")) {
            return { ok: false, bin: base, args: curArgs, reason: `nice "${tok}" missing integer value` };
          }
          idx += 2;
          continue;
        }
        if (/^-n[+-]?\d+$/.test(tok) || /^--adjustment=[+-]?\d+$/.test(tok) || /^-\d+$/.test(tok)) {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `nice flag "${tok}" is unsupported for snapshotting` };
        }
        break;
      }
    } else if (base === "ionice") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-t" || tok === "--ignore") {
          idx += 1;
          continue;
        }
        if (tok === "-c" || tok === "-n" || tok === "--class" || tok === "--classdata") {
          if (idx + 1 >= curArgs.length) {
            return { ok: false, bin: base, args: curArgs, reason: `ionice "${tok}" missing value` };
          }
          idx += 2;
          continue;
        }
        if (/^--(?:class|classdata)=.+$/.test(tok) || /^-[cn]\d+$/.test(tok)) {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `ionice flag "${tok}" is unsupported for snapshotting` };
        }
        break;
      }
    } else if (base === "stdbuf") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-i" || tok === "-o" || tok === "-e" || tok === "--input" || tok === "--output" || tok === "--error") {
          if (idx + 1 >= curArgs.length) {
            return { ok: false, bin: base, args: curArgs, reason: `stdbuf "${tok}" missing value` };
          }
          idx += 2;
          continue;
        }
        if (/^--(?:input|output|error)=.+$/.test(tok) || /^-[ioe].+$/.test(tok)) {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `stdbuf flag "${tok}" is unsupported for snapshotting` };
        }
        break;
      }
    } else if (base === "timeout") {
      let sawDuration = false;
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-v" || tok === "--verbose" || tok === "--preserve-status" || tok === "--foreground") {
          idx += 1;
          continue;
        }
        if (tok === "-k" || tok === "-s" || tok === "--kill-after" || tok === "--signal") {
          if (idx + 1 >= curArgs.length) {
            return { ok: false, bin: base, args: curArgs, reason: `timeout "${tok}" missing value` };
          }
          idx += 2;
          continue;
        }
        if (/^--(?:kill-after|signal)=.+$/.test(tok)) {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `timeout flag "${tok}" is unsupported for snapshotting` };
        }
        if (!sawDuration && TIMEOUT_DUR_RE.test(tok)) {
          sawDuration = true;
          idx += 1;
          continue;
        }
        break;
      }
      if (!sawDuration && idx < curArgs.length && TIMEOUT_DUR_RE.test(curArgs[idx] ?? "")) {
        sawDuration = true;
        idx += 1;
      }
      if (!sawDuration) {
        return { ok: false, bin: base, args: curArgs, reason: "timeout missing determinable duration" };
      }
    }
    if (idx >= curArgs.length) {
      return { ok: false, bin: base, args: curArgs, reason: `wrapper "${base}" has no determinable target command` };
    }
    curBin = curArgs[idx] ?? "";
    curArgs = curArgs.slice(idx + 1);
  }
  return { ok: false, bin: curBin, args: curArgs, reason: "excessive wrapper nesting" };
}

/** Programs that only look, except with some of their words: whether they do with these. */
const ARGUMENT_RULES: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
  date: (args) => {
    // Bare digits set the clock, as `-s` does.
    let takesValue = false;
    return args.every((a) => {
      if (takesValue) {
        takesValue = false;
        return true;
      }
      if (!a.startsWith("-")) return a.startsWith("+");
      takesValue = /^(?:-[^-dfrI]*[dfr]|--date|--file|--reference)$/.test(a);
      return !/^(?:-[^-dfrI]*s|--s)/.test(a);
    });
  },
  // bash works out the name of the variable to fill, which can run a command.
  printf: (args) => !(args[0] ?? "").startsWith("-v"),
  // Given a name, or a file with one, it renames the computer.
  hostname: (args) =>
    args.every((a) =>
      /^(?:-[aAdfiIs]+|--(?:alias|all-fqdns|domain|fqdn|long|ip-address|all-ip-addresses|short))$/.test(a),
    ),
  // Writes a compiled magic file.
  file: (args) => !args.some((a) => /^(?:-[^-]*C|--com)/.test(a)),
  sort: (args) => {
    let pastDD = false;
    for (const a of args) {
      if (!pastDD && a === "--") {
        pastDD = true;
        continue;
      }
      if (!pastDD && a.startsWith("-") && a !== "-") {
        if (
          /^-[^-]*o/.test(a) ||
          /^--o(?:u(?:t(?:p(?:u(?:t)?)?)?)?)?(?:=|$)/.test(a) ||
          /^--co(?:m(?:p(?:r(?:e(?:s(?:s(?:-p(?:r(?:o(?:g(?:r(?:a(?:m)?)?)?)?)?)?)?)?)?)?)?)?)?(?:=|$)/.test(
            a,
          )
        ) {
          return false;
        }
      }
    }
    return true;
  },
  uniq: (args) => {
    let pastDD = false;
    let positionals = 0;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i] ?? "";
      if (!pastDD && a === "--") {
        pastDD = true;
        continue;
      }
      if (!pastDD && a.startsWith("-") && a !== "-") {
        if (["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"].includes(a)) {
          i += 1;
        }
        continue;
      }
      positionals += 1;
    }
    return positionals <= 1;
  },
  // Each of the two names a program that it runs.
  rg: (args) => !args.some((a) => /^--(?:pre|hostname-bin)(?:=|$)/.test(a)),
};

/** Whether some words make this looking program do more than look. */
export function hasArgumentRule(bin: string): boolean {
  return Object.hasOwn(ARGUMENT_RULES, bin);
}

export function validateReadOnlyBinArgs(bin: string, args: readonly string[]): boolean {
  return !hasArgumentRule(bin) || ARGUMENT_RULES[bin]?.(args) === true;
}

export function isSafeGitReadOnlyArgs(args: readonly string[]): boolean {
  let idx = 0;
  while (idx < args.length) {
    const a = args[idx] ?? "";
    if (a === "-C") {
      if (!args[idx + 1]) return false;
      idx += 2;
      continue;
    }
    if (a.startsWith("-C") && a.length > 2) {
      idx += 1;
      continue;
    }
    if (
      [
        "--no-pager",
        "-P",
        "--paginate",
        "--no-optional-locks",
        "--literal-pathspecs",
        "--noglob-pathspecs",
        "--icase-pathspecs",
      ].includes(a)
    ) {
      idx += 1;
      continue;
    }
    if (a.startsWith("-")) {
      return false;
    }
    break;
  }
  const sub = (args[idx] ?? "").toLowerCase();
  if (!sub || !GIT_READONLY_SUBCOMMANDS.has(sub)) return false;
  const subArgs = args.slice(idx + 1);

  let hasListFlag = false;
  let positionalCount = 0;
  let pastDD = false;
  for (let i = 0; i < subArgs.length; i += 1) {
    const a = subArgs[i] ?? "";
    if (!pastDD && a === "--") {
      pastDD = true;
      continue;
    }
    if (!pastDD && a.startsWith("-") && a !== "-") {
      if (
        a === "-c" ||
        a.startsWith("-c") ||
        a === "-O" ||
        a.startsWith("-O") ||
        a === "--ext-diff" ||
        a === "--textconv" ||
        a === "--output" ||
        a.startsWith("--output=") ||
        a === "--exec" ||
        a.startsWith("--exec=") ||
        a === "--exec-path" ||
        a.startsWith("--exec-path=") ||
        a === "--config-env" ||
        a.startsWith("--config-env=") ||
        a === "--open-files-in-pager" ||
        a.startsWith("--open-files-in-pager=")
      ) {
        return false;
      }
      if (sub === "branch") {
        if (
          [
            "-d", "-D", "-m", "-M", "-c", "-C", "-f", "-t", "-u",
            "--force", "--delete", "--delete-merged", "--move", "--copy",
            "--edit-description", "--set-upstream-to", "--unset-upstream",
            "--track", "--no-track", "--create-reflog", "--no-list",
          ].includes(a) ||
          a.startsWith("--set-upstream-to=") ||
          a.startsWith("--delete-merged=") ||
          a.startsWith("--track=") ||
          (/^-[^-]/.test(a) && /[dDmMcCftu]/.test(a.slice(1)))
        ) {
          return false;
        }
        if (a === "-l" || a === "--list" || (/^-[alrviq]+$/.test(a) && a.includes("l"))) {
          hasListFlag = true;
        }
      } else if (sub === "tag") {
        if (a === "-l" || a === "--list") {
          hasListFlag = true;
        } else if (
          a === "-d" ||
          a === "--delete" ||
          a === "-a" ||
          a === "-s" ||
          a === "-u" ||
          a === "-f" ||
          a === "--force" ||
          a === "--sign" ||
          a === "--annotate" ||
          a === "-m" ||
          a === "-F" ||
          (/^-[^-]/.test(a) && /[dasufmF]/.test(a.slice(1)))
        ) {
          return false;
        }
      }
      continue;
    }
    positionalCount += 1;
    if (sub === "remote" && positionalCount === 1) {
      if (!["show", "get-url", "-v"].includes(a.toLowerCase())) return false;
    }
  }
  if (sub === "branch" && !hasListFlag && positionalCount > 0) return false;
  if (sub === "tag" && !hasListFlag && positionalCount > 0) return false;
  return true;
}
