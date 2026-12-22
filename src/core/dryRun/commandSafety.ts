import { homedir } from "node:os";
import { basename, isAbsolute, join, posix, resolve } from "node:path";
import type { PolicyContext } from "../permissions.ts";
import {
  canonical,
  hasShellExpansion,
  isBroadPath,
  isInside,
  isPrivatePath,
  isSensitivePath,
} from "../riskRules.ts";
import { verifyShellCommandPreExec } from "../runtimeTruth.ts";
import { gitRunsProgramFor } from "../shell.ts";
import { cmdSegments, extractShellCommandCandidates } from "../shellSnapshotTargets.ts";
import { validateReadOnlyCommandArgs } from "./readOnlyArgValidators.ts";

const DRY_RUN_WRAPPER_CMDS = new Set([
  "command",
  "env",
  "exec",
  "nohup",
  "nice",
  "ionice",
  "stdbuf",
  "timeout",
]);
const DRY_RUN_WRAPPER_VALUE_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["env", new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string", "-a", "--argv0"])],
  ["stdbuf", new Set(["-i", "--input", "-o", "--output", "-e", "--error"])],
  ["timeout", new Set(["-k", "--kill-after", "-s", "--signal"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["ionice", new Set(["-c", "--class", "-n", "--classdata"])],
  ["exec", new Set(["-a"])],
]);
const GNU_TIMEOUT_DURATION_RE =
  /^(?:[+-]?inf(?:inity)?[smhd]?|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[smhd]?|[+-]?0x(?:[0-9a-f]+(?:\.[0-9a-f]*)?|\.[0-9a-f]+)(?:p[+-]?\d+)?[smhd]?)$/i;
const DRY_RUN_WRAPPER_SHORT_FLAGS: ReadonlyMap<
  string,
  { bool: string; value: string; reject?: string }
> = new Map([
  ["env", { bool: "i0v", value: "ua", reject: "SC" }],
  ["ionice", { bool: "t", value: "cn" }],
  ["nice", { bool: "", value: "n" }],
  ["stdbuf", { bool: "", value: "ioe" }],
  ["command", { bool: "pvV", value: "" }],
  ["nohup", { bool: "", value: "" }],
  ["timeout", { bool: "v", value: "ks" }],
  ["exec", { bool: "cl", value: "a" }],
]);
const DRY_RUN_WRAPPER_ALLOWED_LONG_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["env", new Set(["--ignore-environment", "--null", "--unset"])],
  [
    "timeout",
    new Set(["--preserve-status", "--foreground", "--verbose", "--kill-after", "--signal"]),
  ],
  ["nice", new Set(["--adjustment"])],
  ["stdbuf", new Set(["--input", "--output", "--error"])],
  ["ionice", new Set(["--ignore", "--class", "--classdata"])],
]);

function isAllowedDryRunWrapperLongFlag(norm: string, flag: string): boolean {
  const allowed = DRY_RUN_WRAPPER_ALLOWED_LONG_FLAGS.get(norm);
  if (!allowed) return false;
  const eqIdx = flag.indexOf("=");
  if (eqIdx === -1) return allowed.has(flag);
  const name = flag.slice(0, eqIdx);
  if (!allowed.has(name)) return false;
  const valueFlags = DRY_RUN_WRAPPER_VALUE_FLAGS.get(norm);
  return Boolean(valueFlags?.has(name));
}

function consumesDryRunWrapperValueFlag(
  flag: string,
  valueFlags: ReadonlySet<string> | undefined,
): boolean {
  if (!valueFlags || !flag.startsWith("-") || flag === "-" || flag === "--") return false;
  if (flag.startsWith("--")) {
    return !flag.includes("=") && valueFlags.has(flag);
  }
  if (flag.length === 2) {
    return valueFlags.has(flag);
  }
  for (let i = 1; i < flag.length - 1; i += 1) {
    if (valueFlags.has(`-${flag[i]}`)) return false;
  }
  return valueFlags.has(`-${flag[flag.length - 1]}`);
}

const DRY_RUN_SAFE_READONLY_CMDS = new Set([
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
  "find",
  "git",
]);

function expandUserHome(raw: string, home: string): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(home, raw.slice(2));
  return raw;
}

function isAllowedBinaryToken(rawTok: string, windows: boolean): boolean {
  if (!rawTok || rawTok.includes("\\")) return false;
  // On Windows `/bin` is a folder at the top of the drive, not the system's own, and `c:ls`
  // a program in drive C:'s current folder: only a bare name is let through there.
  if (windows) return !/[/:]/.test(rawTok);
  if (!rawTok.includes("/")) return true;
  const dir = posix.dirname(rawTok);
  return dir === "/bin" || dir === "/usr/bin";
}

function isAllowedDiscardRedirect(
  redir: { op: string; target: string },
  windows: boolean,
): boolean {
  // On Windows output is thrown away into NUL; `/dev/null` there is a file of that name at
  // the top of the drive.
  if (windows) {
    return (
      (redir.op === ">" || redir.op === "1>" || redir.op === "2>") && /^nul$/i.test(redir.target)
    );
  }
  return (
    (redir.op === ">" || redir.op === "1>" || redir.op === "2>" || redir.op === "&>") &&
    redir.target === "/dev/null"
  );
}

/** One command of a line as the dry run reads it. */
interface DryRunSegment {
  /** The program's name and the words it is handed. */
  words: string[];
  redirects: { op: string; target: string }[];
  /** `NAME=value` words in front of the program (a POSIX shell's; cmd.exe has none). */
  envAssignments: string[];
}

/** True when a `'` stands outside double quotes, where cmd.exe hands it on as written. */
function hasBareSingleQuote(command: string): boolean {
  let quoted = false;
  for (const char of command) {
    if (char === '"') quoted = !quoted;
    else if (char === "'" && !quoted) return true;
  }
  return false;
}

const COMPLEX_SHELL_REASON = "complex shell syntax is simulated without live execution";

/**
 * The commands of a line and the words each program is handed, or why they cannot be known.
 * The line must be plain to a POSIX shell: no comment, no `&` alone, no empty command. On
 * Windows her commands run in cmd.exe, which keeps a backslash as written (`C:\secret.txt`,
 * which a POSIX reading makes `C:secret.txt`, a name in her folder) and does not take `'` for
 * a quote; there the words are cmd.exe's (`cmdSegments`, quotes taken off as the program
 * takes them off). A line is refused there when cmd.exe reads it by rules not followed here,
 * splits it into other commands than a POSIX shell would (`a; b` is one command to cmd.exe),
 * or has a `'` outside double quotes: cmd.exe hands that on, and a program may take it off
 * (one built on Cygwin or MSYS2, as Git's tools are) or keep it, so what it is handed is not
 * known.
 */
function readDryRunLine(command: string, windows: boolean): DryRunSegment[] | string {
  const parsed = extractShellCommandCandidates(command);
  if (!parsed.ok || parsed.hasComment || parsed.hasBackgroundAmp || parsed.hasEmptyChain) {
    return COMPLEX_SHELL_REASON;
  }
  if (!windows) {
    return parsed.segments.map((seg) => ({
      words: [seg.bin, ...seg.args].filter(Boolean),
      redirects: seg.redirects,
      envAssignments: seg.envAssignments,
    }));
  }
  if (hasBareSingleQuote(command)) {
    return "cmd.exe, which runs commands on Windows, hands a single quote on as written, and a program may or may not take it for a quote, so what it is handed cannot be known";
  }
  const cmd = cmdSegments(command);
  if (cmd === null || cmd.length !== parsed.segments.length) return COMPLEX_SHELL_REASON;
  return cmd.map((seg) => ({ words: seg.words, redirects: seg.redirects, envAssignments: [] }));
}

/**
 * Validates whether a shell command is safe to execute inside an ephemeral dry-run
 * workspace clone under `isolatedOnly: true` (strict fail-closed read-only allowlist:
 * no shell expansions, URLs, env assignments, write redirections, unlisted binaries/wrappers,
 * or out-of-workspace/sensitive/private path targets). Each word is checked as the program is
 * handed it: on Windows (`windows`, the system the command runs on) as cmd.exe reads the line
 * (see `readDryRunLine`).
 */
export async function assessDryRunCommandSafetyImpl(
  command: string,
  targetDir: string,
  home = homedir(),
  options?: { privateDirs?: readonly string[]; windows?: boolean },
): Promise<{ safe: boolean; reason?: string }> {
  const windows = options?.windows ?? process.platform === "win32";
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { safe: false, reason: "empty or invalid shell command" };
  }
  const careCheck = verifyShellCommandPreExec(trimmed);
  if (careCheck.verdict === "block") {
    return {
      safe: false,
      reason: `CARE pre-execution verifier blocked command (${careCheck.riskFlags.join(", ")})`,
    };
  }
  if (hasShellExpansion(trimmed, windows)) {
    return { safe: false, reason: "shell expansion or globbing is not allowed in isolated dry-run" };
  }
  if (trimmed.includes("://")) {
    return { safe: false, reason: "network URLs are not allowed in isolated dry-run" };
  }
  const segments = readDryRunLine(trimmed, windows);
  if (typeof segments === "string") {
    return { safe: false, reason: segments };
  }

  const targetCanonical = await canonical(resolve(targetDir));
  const ctx: PolicyContext = {
    workspace: targetCanonical,
    home,
    privateDirs: options?.privateDirs,
  };

  const checkPathContainment = async (rawPath: string): Promise<string | null> => {
    if (/^~[^/\\]/.test(rawPath)) {
      return `other-user home path "${rawPath}" is not allowed`;
    }
    // On Windows `a:b.txt` is b.txt in the folder drive A: was last left in (git reads it so
    // too), and `c:notes.txt` one in C:'s: neither is her folder for certain.
    if (windows && /^[A-Za-z]:(?![/\\])/.test(rawPath)) {
      return `target "${rawPath}" escapes dry-run workspace containment`;
    }
    if (process.platform !== "win32" && /^[A-Za-z]:/.test(rawPath)) {
      if (
        /^[A-Za-z]:[/\\]/.test(rawPath) ||
        trimmed.includes(`${rawPath.slice(0, 2)}\\`)
      ) {
        return `target "${rawPath}" escapes dry-run workspace containment`;
      }
    }
    if (isSensitivePath(rawPath)) {
      return `sensitive path "${rawPath}" is not allowed in isolated dry-run`;
    }
    const expanded = expandUserHome(rawPath, home);
    const abs = isAbsolute(expanded) ? expanded : resolve(targetCanonical, expanded);
    const resolved = await canonical(abs);
    if (
      !isInside(resolved, targetCanonical) ||
      isSensitivePath(resolved) ||
      isPrivatePath(resolved, ctx) ||
      isBroadPath(resolved, home)
    ) {
      return `target "${rawPath}" escapes dry-run workspace containment`;
    }
    return null;
  };

  for (const seg of segments) {
    if (seg.envAssignments.length > 0) {
      return {
        safe: false,
        reason: `environment variable assignments (${seg.envAssignments[0]}) are not allowed in isolated dry-run`,
      };
    }
    for (const redir of seg.redirects) {
      if (!isAllowedDiscardRedirect(redir, windows)) {
        return {
          safe: false,
          reason: `redirection "${redir.op} ${redir.target}" is simulated without live execution`,
        };
      }
    }

    const segTokens = seg.words;
    let idx = 0;
    let effectiveBin = "";
    let effectiveBinIdx = -1;
    while (idx < segTokens.length) {
      const tok = segTokens[idx] ?? "";
      if (!isAllowedBinaryToken(tok, windows)) {
        return {
          safe: false,
          reason: `path-qualified binary "${tok}" is simulated without live execution`,
        };
      }
      const norm = basename(tok.replace(/\\/g, "/")).toLowerCase();
      if (!DRY_RUN_WRAPPER_CMDS.has(norm)) {
        effectiveBin = norm;
        effectiveBinIdx = idx;
        break;
      }
      const valueFlags = DRY_RUN_WRAPPER_VALUE_FLAGS.get(norm);
      const shortSpec = DRY_RUN_WRAPPER_SHORT_FLAGS.get(norm);
      idx += 1;
      let optionsEnded = false;
      let sawTimeoutDuration = false;
      while (idx < segTokens.length) {
        const next = segTokens[idx] ?? "";
        if (norm === "timeout" && sawTimeoutDuration) {
          break;
        }
        if (!optionsEnded && next === "--") {
          optionsEnded = true;
          idx += 1;
          if (norm !== "env" && norm !== "timeout") {
            break;
          }
          continue;
        }
        if (!optionsEnded && next.startsWith("--")) {
          if (!isAllowedDryRunWrapperLongFlag(norm, next)) {
            return {
              safe: false,
              reason: `command "${norm} ${next}" is simulated without live execution`,
            };
          }
          idx += 1;
          if (consumesDryRunWrapperValueFlag(next, valueFlags)) {
            if (idx >= segTokens.length) {
              return {
                safe: false,
                reason: `command "${norm} ${next}" is missing required argument`,
              };
            }
            idx += 1;
          }
          continue;
        }
        if (!optionsEnded && next.startsWith("-")) {
          if (next === "-") {
            if (norm === "env") {
              idx += 1;
              continue;
            }
            return {
              safe: false,
              reason: `command "${norm} -" is simulated without live execution`,
            };
          }
          if (norm === "nice" && /^[+-]\d+$/.test(next)) {
            idx += 1;
            continue;
          }
          if (!shortSpec) {
            return {
              safe: false,
              reason: `command "${norm} ${next}" is simulated without live execution`,
            };
          }
          let expectValue = false;
          for (let fi = 1; fi < next.length; fi += 1) {
            const ch = next[fi] ?? "";
            if (shortSpec.reject?.includes(ch)) {
              return {
                safe: false,
                reason: `command "${norm} ${next}" is simulated without live execution`,
              };
            }
            if (shortSpec.value.includes(ch)) {
              if (fi === next.length - 1) {
                expectValue = true;
              }
              break;
            }
            if (shortSpec.bool.includes(ch)) {
              continue;
            }
            return {
              safe: false,
              reason: `command "${norm} ${next}" is simulated without live execution`,
            };
          }
          idx += 1;
          if (expectValue) {
            if (idx >= segTokens.length) {
              return {
                safe: false,
                reason: `command "${norm} ${next}" is missing required argument`,
              };
            }
            idx += 1;
          }
          continue;
        }
        if (norm === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
          return {
            safe: false,
            reason: `environment variable assignment "${next}" is not allowed in isolated dry-run`,
          };
        }
        if (norm === "timeout") {
          if (!GNU_TIMEOUT_DURATION_RE.test(next.trim())) {
            return {
              safe: false,
              reason: `command "timeout ${next}" has invalid duration operand`,
            };
          }
          sawTimeoutDuration = true;
          idx += 1;
          break;
        }
        break;
      }
      if (norm === "timeout" && !sawTimeoutDuration) {
        return {
          safe: false,
          reason: 'command "timeout" is missing duration operand',
        };
      }
    }

    if (
      !effectiveBin ||
      effectiveBin.startsWith("-") ||
      !DRY_RUN_SAFE_READONLY_CMDS.has(effectiveBin) ||
      // cmd.exe runs its own `date`, which sets the clock from its words or its input.
      (windows && effectiveBin === "date")
    ) {
      return {
        safe: false,
        reason: `command "${effectiveBin || (segTokens[0] ?? "")}" is simulated without live execution`,
      };
    }

    const effectiveArgs = segTokens.slice(effectiveBinIdx + 1);
    const argError = await validateReadOnlyCommandArgs(
      effectiveBin,
      effectiveArgs,
      checkPathContainment,
    );
    if (argError) {
      return { safe: false, reason: argError };
    }
    // Git reads the repository's own settings, which can name a program for it to run.
    if (effectiveBin === "git") {
      const found = await gitRunsProgramFor(effectiveArgs, targetDir);
      if (found !== null) {
        return {
          safe: false,
          reason: `the repository's git settings name a program for git to run (${found})`,
        };
      }
    }
  }

  return { safe: true };
}
