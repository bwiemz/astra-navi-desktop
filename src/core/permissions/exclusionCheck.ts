import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { extractPolicyRequestPaths, RequestPathDepthError } from "../capabilityGrants.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { resolvePath } from "../riskRules.ts";
import {
  parseShellTokens,
  ScriptBudget,
  splitRawPipelineStages,
  splitRawShellChains,
  unwrappedPipelines,
} from "../riskRules/shellUnwrap.ts";
import { ExclusionBlockedError } from "./reach/exclusionBlocked.ts";
import { isTooIntricate } from "./reach/commandReach.ts";
import { withoutLeftOut } from "./reach/fileCommands.ts";
import { MAX_PATH_LENGTH } from "./reach/operands.ts";
import { leftOutIn, withoutExcludingPathspecs } from "./reach/pathspecs.ts";
import {
  checkCommandReach,
  inBatches,
  MOST_LOOKED_UP,
  PATIENCE_MS,
  ranOutOfTime,
  stretches,
  tooIntricate,
  type PrivacyDoubt,
} from "./reach/privateReach.ts";
import { TOOLS_DEF } from "./toolsAndSets.ts";
import type { PolicyContext } from "./types.ts";

export { ExclusionBlockedError };

const URL_FIELD_NAMES = new Set([
  "url",
  "href",
  "uri",
  "endpoint",
  "address",
  "link",
  "origin",
  "site",
  "domain",
]);

const URL_FIELD_SUFFIX_RE =
  /(?:^|_|-)(?:url|uri|href|endpoint|link|origin|site|domain)s?$|(?<![A-Z])(?:Url|Uri|Href|Endpoint|Link|Origin|Site|Domain)s?$/;

function isUrlFieldName(key: string): boolean {
  const lower = key.toLowerCase();
  return URL_FIELD_NAMES.has(lower) || URL_FIELD_SUFFIX_RE.test(key);
}

const PATH_FIELD_NAMES = new Set([
  "path",
  "file",
  "filepath",
  "file_path",
  "local",
  "directory",
  "folder",
  "dir",
  "source",
  "destination",
  "dest",
  "from",
  "to",
  "cwd",
]);

const INLINE_SCRIPT_STRING_RE = /(["'])([^"'\\\r\n]{1,320})\1/g;
const REDIR_SPLIT_RE = /(?:^\d*>>?|^\d*<>?|^\d*<&|^\d*>&|^\d*<<<?)/;
const NETWORK_CLI_VERBS = new Set([
  "curl",
  "wget",
  "http",
  "https",
  "httpie",
  "xh",
  "curlie",
  "lynx",
  "w3m",
  "fetch",
  "aria2c",
  "open",
  "xdg-open",
  "kde-open",
  "kde-open5",
  "kioclient",
  "kioclient5",
  "gnome-open",
  "gvfs-open",
  "exo-open",
  "wslview",
  "sensible-browser",
  "x-www-browser",
  "start",
  "firefox",
  "firefox-esr",
  "librewolf",
  "waterfox",
  "zen-browser",
  "chromium",
  "chromium-browser",
  "chrome",
  "google-chrome",
  "google-chrome-stable",
  "google-chrome-beta",
  "google-chrome-unstable",
  "microsoft-edge",
  "microsoft-edge-stable",
  "microsoft-edge-beta",
  "microsoft-edge-dev",
  "msedge",
  "brave",
  "brave-browser",
  "vivaldi",
  "vivaldi-stable",
  "opera",
  "safari",
  "epiphany",
  "falkon",
]);
const GIT_NETWORK_SUBCOMMANDS = new Set([
  "clone",
  "fetch",
  "pull",
  "push",
  "ls-remote",
  "submodule",
  "remote",
]);
const GIT_GLOBAL_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix"]);
const SHELL_VAR_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const SHELL_VAR_DECL_VERBS = new Set(["export", "local", "readonly", "declare", "typeset", "set"]);
const SCRIPT_NETWORK_CLI_VERBS = new Set([
  "python",
  "python3",
  "node",
  "deno",
  "bun",
  "ruby",
  "perl",
  "php",
  "powershell",
  "pwsh",
]);
const URL_LIST_FIELD_NAMES = new Set(["urls", "links", "origins", "sites", "domains", "endpoints"]);
const SEARCH_CLI_VERBS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
const SEARCH_FLAGS_WITH_VALUE = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-m",
  "--max-count",
  "-A",
  "--after-context",
  "-B",
  "--before-context",
  "-C",
  "--context",
  "-g",
  "--glob",
  "--iglob",
  "-t",
  "--type",
  "-T",
  "--type-not",
  "--include",
  "--exclude",
  "--exclude-dir",
  "--label",
  "-d",
  "--directories",
  "-D",
  "--devices",
  "--max-depth",
  "--max-filesize",
  "-j",
  "--threads",
  "--engine",
  "--encoding",
  "-M",
  "--max-columns",
  "--color",
  "--colour",
  "--binary-files",
]);
const FS_CLI_VERBS = new Set([
  "ls", "dir", "find", "fd", "fdfind", "tree", "du", "grep", "egrep", "fgrep", "rg", "ag", "ack",
  "tar", "zip", "7z", "7za", "cp", "mv", "rm", "rsync", "scp", "stat", "file",
  "cat", "head", "tail", "less", "more", "wc", "sed", "awk", "strings",
  "xxd", "hexdump", "od", "base64", "sha256sum", "md5sum", "openssl",
  "python", "python3", "node", "ruby", "perl", "bash", "sh", "zsh",
]);
const INLINE_PATH_GLOB_SUFFIX_RE = /(?:\/\*\*|\/\*|\*)$/;

function normalizeCliVerb(raw: string): string {
  return raw
    .replace(/^.*[\\/]/, "")
    .replace(/\.(?:exe|cmd|bat|com|ps1)$/i, "")
    .toLowerCase();
}

/** The subcommand of a `git` command, past the flags that stand before it. */
function gitSubcommand(argValues: readonly string[]): string {
  for (let i = 0; i < argValues.length; i += 1) {
    const tok = argValues[i] ?? "";
    if (!tok.startsWith("-")) return tok.toLowerCase();
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) i += 1;
  }
  return "";
}

/** What the line has given variables, in front of one command and before it. */
interface ShellVars {
  get(name: string): string | undefined;
}

/** What may be an address in a line that is not taken apart: no part of a host name is longer. */
const ADDRESS_RE = /(?:https?:\/\/|\b(?=[a-z0-9-]{1,63}\.[a-z]))[^\s<>"'`()[\]{}|;,]+/gi;
/** No path or address is longer: a variable written into itself is not filled in past this. */
const MAX_EXPANDED = 16_384;

function expandKnownShellVars(value: string, envVars: ShellVars): string {
  if (!value.includes("$")) return value;
  let length = value.length;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, braced, bare) => {
    const name = (braced ?? bare) as string;
    const bound = envVars.get(name);
    if (bound === undefined || length + bound.length > MAX_EXPANDED) return full;
    length += bound.length;
    return bound;
  });
}

function stripOuterQuotes(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return s.slice(1, -1);
    }
  }
  return s;
}

function isUrlLike(value: string): boolean {
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) || /^\/\/[a-z0-9.-]+/i.test(trimmed);
}

function expandCommandTokenHome(raw: string, home: string): string {
  const normalized = raw.replace(/^\$(?:HOME|\{HOME\})(?=[\\/]|$)/, "~");
  if (normalized === "~") return home;
  if (normalized.startsWith("~/") || normalized.startsWith("~\\")) {
    return join(home, normalized.slice(2));
  }
  return normalized;
}

function stripRedirectionOperators(raw: string): string[] {
  const out: string[] = [];
  const trimmed = raw.trim();
  if (!trimmed) return out;
  // A number is looked at from its first digit alone: from each of them, a long one takes its square.
  const inlineParts = trimmed.split(/(?<!\d)\d*(?:>>?|<<<?|<>)/g);
  for (const part of inlineParts) {
    const cleaned = part.replace(REDIR_SPLIT_RE, "").trim();
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function pathVariantsForExclusionCheck(rawToken: string, cwds: readonly string[], home: string): string[] {
  const clean = rawToken.trim().replace(/^["']+|["']+$/g, "");
  if (!clean || clean.length > 512) return [];
  if (clean.startsWith("file:")) return [clean];
  const expanded = expandCommandTokenHome(clean, home);
  const candidates = new Set<string>();
  const addWithProbe = (candidate: string): void => {
    const trimmed = candidate.replace(/(?<!\/)\/+$/, "") || candidate;
    candidates.add(trimmed);
    if (INLINE_PATH_GLOB_SUFFIX_RE.test(trimmed)) {
      const base = trimmed.replace(INLINE_PATH_GLOB_SUFFIX_RE, "");
      if (base && base !== "/" && base !== "~") {
        candidates.add(`${base}/__astra_excl_probe__`);
        candidates.add(base);
      }
    } else if (!trimmed.includes("\0") && trimmed !== "/" && trimmed !== "." && trimmed !== "..") {
      candidates.add(`${trimmed}/__astra_excl_probe__`);
    }
  };
  if (isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded)) {
    addWithProbe(expanded);
  } else {
    for (const cwd of cwds) {
      addWithProbe(resolve(cwd, expanded));
    }
  }
  return [...candidates];
}

interface CommandRefs {
  /** False when it has more scripts within scripts than are followed. */
  complete: boolean;
  paths: string[];
  urls: string[];
  rawBareUrls: string[];
}

/**
 * The paths and addresses a command line spells out. The folders it goes through without naming
 * what is in them are `commandReach`'s. It stops between any two commands, for others to have
 * their turn, and may be left there.
 */
function* collectCommandRefs(
  command: string,
  workspace: string,
  home: string,
): Generator<void, CommandRefs> {
  const expandedPaths = new Set<string>();
  const urls = new Set<string>();
  const rawBareUrls = new Set<string>();
  const envVars = new Map<string, string>();
  const cwdStack: string[] = [resolve(workspace)];
  const currentCwd = (): string => cwdStack[cwdStack.length - 1] ?? resolve(workspace);
  const isLeftOut = leftOutIn(command);
  const budget = new ScriptBudget();

  const addPathCandidate = (rawPath: string, cwd: string, isFsArg: boolean): void => {
    const clean = rawPath.trim();
    if (!clean || isLeftOut(clean)) return;
    if (
      clean.startsWith("file:") ||
      /[\\/]/.test(clean) ||
      clean.includes(".") ||
      clean === "~" ||
      isFsArg ||
      cwd !== resolve(workspace)
    ) {
      for (const candidate of pathVariantsForExclusionCheck(clean, [cwd], home)) {
        expandedPaths.add(candidate);
      }
    }
  };

  const pushCandidateToken = (
    tok: string,
    cwd: string,
    isNetworkVerb: boolean,
    isScriptNetworkVerb: boolean,
    isFsVerb: boolean,
    isVerbToken = false,
  ): void => {
    const trimmed = tok.trim();
    if (!trimmed) return;
    const mayReachUrl = isNetworkVerb || isScriptNetworkVerb;
    if (isUrlLike(trimmed)) {
      if (mayReachUrl) urls.add(trimmed);
      return;
    }
    if (trimmed.startsWith("file:")) {
      addPathCandidate(trimmed, cwd, true);
      return;
    }
    const eqIdx = trimmed.indexOf("=");
    if (trimmed.startsWith("-") && eqIdx > 0) {
      const rhs = trimmed.slice(eqIdx + 1).trim();
      if (rhs) pushCandidateToken(rhs, cwd, isNetworkVerb, isScriptNetworkVerb, isFsVerb);
      return;
    }
    if (trimmed.startsWith("-")) return;
    if (isNetworkVerb && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/:?#]|$)/i.test(trimmed)) {
      rawBareUrls.add(`https://${trimmed}`);
    }
    // Check inline script quoted literals (`python -c "open('taxes/2026.txt').read()"`).
    if (/["']/.test(trimmed)) {
      INLINE_SCRIPT_STRING_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = INLINE_SCRIPT_STRING_RE.exec(trimmed)) !== null) {
        const inner = m[2]?.trim() ?? "";
        if (!inner) continue;
        if (isUrlLike(inner)) {
          if (mayReachUrl) urls.add(inner);
        } else if (inner.startsWith("file:") || /[\\/]/.test(inner) || inner.includes(".")) {
          addPathCandidate(inner, cwd, true);
        }
      }
    }
    for (const part of stripRedirectionOperators(trimmed)) {
      if (isUrlLike(part)) {
        if (mayReachUrl) urls.add(part);
      } else if (part.startsWith("file:")) {
        addPathCandidate(part, cwd, true);
      } else if (!part.startsWith("-")) {
        addPathCandidate(part, cwd, isFsVerb && !isVerbToken);
      }
    }
  };

  function* processCommandTokens(
    rawTokenValues: readonly string[],
    cwd: string,
    recordEnv: boolean,
  ): Generator<void, void> {
    if (rawTokenValues.length === 0) return;
    /** What is set in front of this one command; it comes before what the line had set. */
    const own = new Map<string, string>();
    const localEnv = { get: (name: string) => own.get(name) ?? envVars.get(name) };
    let startIdx = 0;

    // Handle standalone or prefix shell variable assignments (`U=https://...; curl $U`, `export U=...`).
    const firstRaw = normalizeCliVerb(rawTokenValues[0] ?? "");
    if (SHELL_VAR_DECL_VERBS.has(firstRaw)) {
      for (let i = 1; i < rawTokenValues.length; i += 1) {
        yield;
        const tok = rawTokenValues[i] ?? "";
        if (tok.startsWith("-")) continue;
        const m = SHELL_VAR_ASSIGN_RE.exec(tok);
        if (m?.[1]) {
          const val = expandKnownShellVars(stripOuterQuotes(m[2] ?? ""), localEnv);
          own.set(m[1], val);
          if (recordEnv) envVars.set(m[1], val);
        }
      }
      return;
    }

    while (startIdx < rawTokenValues.length) {
      yield;
      const tok = rawTokenValues[startIdx] ?? "";
      const m = SHELL_VAR_ASSIGN_RE.exec(tok);
      if (!m?.[1]) break;
      const val = expandKnownShellVars(stripOuterQuotes(m[2] ?? ""), localEnv);
      own.set(m[1], val);
      // Persist pure assignments (`U=https://...`) across subsequent segments; inline prefix
      // assignments (`U=https://... curl $U`) stay scoped to this command.
      if (recordEnv && startIdx === rawTokenValues.length - 1) {
        for (const [k, v] of own) envVars.set(k, v);
      }
      startIdx += 1;
    }
    if (startIdx >= rawTokenValues.length) {
      if (recordEnv) {
        for (const [k, v] of own) envVars.set(k, v);
      }
      return;
    }

    const effectiveTokens = rawTokenValues
      .slice(startIdx)
      .map((tok) => expandKnownShellVars(tok, localEnv));
    const verb = normalizeCliVerb(effectiveTokens[0] ?? "");
    const argValues = effectiveTokens.slice(1);
    const isGioOpen =
      verb === "gio" && (argValues[0] ?? "").trim().toLowerCase() === "open";
    const isNetworkVerb =
      NETWORK_CLI_VERBS.has(verb) ||
      isGioOpen ||
      (verb === "git" && GIT_NETWORK_SUBCOMMANDS.has(gitSubcommand(argValues)));
    const isScriptNetworkVerb = SCRIPT_NETWORK_CLI_VERBS.has(verb);
    const isFsVerb = FS_CLI_VERBS.has(verb);

    if (SEARCH_CLI_VERBS.has(verb)) {
      let afterDoubleDash = false;
      let hasPattern = false;
      let skipNextAsFlagValue: "none" | "pattern" | "patternFile" | "other" = "none";

      for (const rawVal of argValues) {
        yield;
        const val = rawVal.trim();
        if (!val) continue;
        if (skipNextAsFlagValue !== "none") {
          if (skipNextAsFlagValue === "patternFile") {
            pushCandidateToken(val, cwd, false, false, true, false);
          }
          skipNextAsFlagValue = "none";
          continue;
        }
        if (!afterDoubleDash && val === "--") {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && val.startsWith("-") && val !== "-") {
          const eqIdx = val.indexOf("=");
          const flagName = eqIdx > 0 ? val.slice(0, eqIdx) : val;
          const inlineRhs = eqIdx > 0 ? val.slice(eqIdx + 1) : "";
          if (flagName === "-e" || flagName === "--regexp") {
            hasPattern = true;
            if (eqIdx < 0) skipNextAsFlagValue = "pattern";
            continue;
          }
          if (flagName === "-f" || flagName === "--file") {
            hasPattern = true;
            if (eqIdx > 0) {
              if (inlineRhs) pushCandidateToken(inlineRhs, cwd, false, false, true, false);
            } else {
              skipNextAsFlagValue = "patternFile";
            }
            continue;
          }
          if (SEARCH_FLAGS_WITH_VALUE.has(flagName)) {
            if (eqIdx < 0) skipNextAsFlagValue = "other";
            continue;
          }
          // Combined short flags such as `-rn`, `-ePAT`, `-fFILE`
          if (!val.startsWith("--") && eqIdx < 0) {
            const ePos = val.indexOf("e", 1);
            const fPos = val.indexOf("f", 1);
            if (ePos > 0 && (fPos < 0 || ePos < fPos)) {
              hasPattern = true;
              if (ePos === val.length - 1) skipNextAsFlagValue = "pattern";
              continue;
            }
            if (fPos > 0) {
              hasPattern = true;
              const rest = val.slice(fPos + 1);
              if (rest) pushCandidateToken(rest, cwd, false, false, true, false);
              else skipNextAsFlagValue = "patternFile";
              continue;
            }
          }
          continue;
        }
        if (!hasPattern) {
          // First positional argument to grep/rg/ag/ack is the search pattern, NOT a file path.
          hasPattern = true;
          continue;
        }
        pushCandidateToken(val, cwd, false, false, true, false);
      }
      return;
    }

    for (const [idx, val] of withoutLeftOut(verb, effectiveTokens).entries()) {
      yield;
      pushCandidateToken(val, cwd, isNetworkVerb, isScriptNetworkVerb, isFsVerb, idx === 0);
    }
  }

  for (const rawChain of splitRawShellChains(command)) {
    for (const rawSeg of splitRawPipelineStages(rawChain)) {
      yield;
      const tokens = parseShellTokens(rawSeg, process.platform === "win32");
      if (tokens.length === 0) continue;
      const tokenValues = tokens.map((t) => t.value);
      const first = normalizeCliVerb(tokenValues[0] ?? "");
      const segCwd = currentCwd();

      if (first === "cd" || first === "pushd") {
        const dest = tokenValues.slice(1).find((v) => v && !v.startsWith("-"));
        if (dest) {
          const expandedDest = expandCommandTokenHome(expandKnownShellVars(dest, envVars), home);
          const nextDir = isAbsolute(expandedDest)
            ? resolve(expandedDest)
            : resolve(segCwd, expandedDest);
          if (nextDir.length > MAX_PATH_LENGTH) {
            // There is no such folder: the shell stays where it is.
          } else if (first === "pushd") {
            cwdStack.push(nextDir);
          } else {
            cwdStack[cwdStack.length - 1] = nextDir;
          }
        }
      } else if (first === "popd" && cwdStack.length > 1) {
        cwdStack.pop();
      }

      yield* processCommandTokens(tokenValues, segCwd, true);

      // Unwrap nested wrappers (`sh -c "..."`, `env`, `sudo`, `xargs`, etc.) in the working
      // directory of this segment. Each script is met again in what the ones around it hold.
      const seen = new Set([tokenValues.join("\0")]);
      for (const nestedPipe of unwrappedPipelines(rawSeg, budget)) {
        yield;
        for (const tokenList of nestedPipe.flat()) {
          const values = tokenList.map((t) => t.value);
          const key = values.join("\0");
          if (seen.has(key)) continue;
          seen.add(key);
          yield* processCommandTokens(values, segCwd, false);
        }
      }

      const expandedSeg = expandKnownShellVars(rawSeg, envVars);
      const isNetworkVerb =
        NETWORK_CLI_VERBS.has(first) ||
        (first === "gio" && (tokenValues[1] ?? "").trim().toLowerCase() === "open") ||
        (first === "git" && GIT_NETWORK_SUBCOMMANDS.has(gitSubcommand(tokenValues.slice(1))));
      const isScriptNetworkVerb = SCRIPT_NETWORK_CLI_VERBS.has(first);

      // Only treat URLs inside shell segments as outbound targets for actual network/browser/script commands.
      if (isNetworkVerb || isScriptNetworkVerb) {
        for (const m of expandedSeg.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) {
          if (m[0]) urls.add(m[0]);
        }
      }
      if (!SEARCH_CLI_VERBS.has(first)) {
        INLINE_SCRIPT_STRING_RE.lastIndex = 0;
        let litMatch: RegExpExecArray | null;
        const inlineLiterals: string[] = [];
        while ((litMatch = INLINE_SCRIPT_STRING_RE.exec(expandedSeg)) !== null) {
          yield;
          const inner = litMatch[2]?.trim() ?? "";
          if (!inner || isLeftOut(inner)) continue;
          inlineLiterals.push(inner);
          if (isUrlLike(inner)) {
            if (isNetworkVerb || isScriptNetworkVerb) urls.add(inner);
          } else if (inner.startsWith("file:") || /[\\/]/.test(inner) || inner.includes(".")) {
            addPathCandidate(inner, segCwd, true);
          }
        }
        for (let i = 0; i < inlineLiterals.length; i++) {
          yield;
          let joined = inlineLiterals[i] ?? "";
          for (let j = i + 1; j < inlineLiterals.length && j - i <= 3; j++) {
            const segPart = inlineLiterals[j];
            if (!segPart || isUrlLike(segPart)) break;
            let leftEnd = joined.length;
            while (leftEnd > 0 && (joined[leftEnd - 1] === "/" || joined[leftEnd - 1] === "\\")) {
              leftEnd -= 1;
            }
            let rightStart = 0;
            while (
              rightStart < segPart.length &&
              (segPart[rightStart] === "/" || segPart[rightStart] === "\\")
            ) {
              rightStart += 1;
            }
            joined = `${joined.slice(0, leftEnd)}/${segPart.slice(rightStart)}`;
            addPathCandidate(joined, segCwd, true);
          }
        }
      }
    }
  }

  return {
    complete: budget.left > 0,
    paths: [...expandedPaths],
    urls: [...urls],
    rawBareUrls: [...rawBareUrls],
  };
}

function collectInputUrlsAndPaths(
  input: unknown,
  urls: Set<string>,
  paths: Set<string>,
  depth = 0,
): void {
  if (depth > 8 || input === null || input === undefined) return;
  if (typeof input === "string") {
    // Only collect URLs from explicit URL/address fields and network commands (never scan
    // arbitrary document content such as README markdown with a PayPal donate link).
    return;
  }
  if (Array.isArray(input)) {
    for (const item of input) collectInputUrlsAndPaths(item, urls, paths, depth + 1);
    return;
  }
  if (typeof input !== "object") return;
  for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!trimmed) continue;
      if (isUrlFieldName(key)) {
        if (/^file:/i.test(trimmed)) paths.add(trimmed);
        else urls.add(trimmed);
      } else if (lower === "target" && isUrlLike(trimmed)) {
        urls.add(trimmed);
      } else if (PATH_FIELD_NAMES.has(lower) || lower === "target") {
        paths.add(trimmed);
      }
    } else if ((URL_LIST_FIELD_NAMES.has(lower) || isUrlFieldName(key)) && Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim()) {
          const t = item.trim();
          if (/^file:/i.test(t)) paths.add(t);
          else urls.add(t);
        }
      }
    } else if (lower === "files" && Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim()) paths.add(item.trim());
      }
    } else {
      collectInputUrlsAndPaths(val, urls, paths, depth + 1);
    }
  }
}

/** The longest piece of a command that is read for names in one go, and how much two share. */
const MAX_PIECE = 16_384;
const OVERLAP = 4_096;

/** A long command in pieces that overlap, so that no path or address in it is cut in two. */
function piecesOf(command: string): string[] {
  const pieces: string[] = [];
  let at = 0;
  while (at + MAX_PIECE < command.length) {
    const end = at + MAX_PIECE;
    pieces.push(command.slice(at, end));
    const from = end - OVERLAP;
    // From the start of a word, unless there is none for longer than any path.
    const space = command.slice(from, end).search(/\s/);
    at = space === -1 ? from : from + space;
  }
  return [...pieces, command.slice(at)];
}

/** The command line a tool is given to run, if it is one that runs any. */
function commandOf(toolName: string, input: unknown): string | null {
  const runs =
    toolName === TOOLS_DEF.runCommand ||
    toolName === TOOLS_DEF.startMission ||
    toolName === TOOLS_DEF.spawnIsolatedWorker;
  if (!runs || !input || typeof input !== "object" || Array.isArray(input)) return null;
  const { command } = input as { command?: unknown };
  return typeof command === "string" && command.trim() ? command : null;
}

function assertNotCustomExcludedPath(
  policy: ExclusionPolicy,
  rawOrResolved: string,
  extraCheck?: string,
): void {
  if (
    policy.isCustomExcluded({ path: rawOrResolved }) ||
    (extraCheck !== undefined && policy.isCustomExcluded({ path: extraCheck }))
  ) {
    throw new ExclusionBlockedError("path", extraCheck ?? rawOrResolved);
  }
}

/**
 * The doubt about a command that is not looked into to its end, with the first address in it that
 * is kept private as well: whether it would be opened is then not known either.
 */
async function givenUp(
  policy: ExclusionPolicy,
  command: string,
  doubt: PrivacyDoubt,
  breathe: () => Promise<void>,
): Promise<PrivacyDoubt> {
  const seen = new Set<string>();
  for (const [address] of command.matchAll(ADDRESS_RE)) {
    if (seen.has(address)) continue;
    seen.add(address);
    await breathe();
    const url = isUrlLike(address) ? address : `https://${address}`;
    if (!policy.isExcluded({ url })) continue;
    const notice = `${doubt.notice} It also names "${address.slice(0, 200)}", which your exclusion rules keep private.`;
    return { ...doubt, notice };
  }
  return doubt;
}

/**
 * Shared exclusion-policy gate executed inside `judgeToolCall` for EVERY tool call before
 * standing rules, grants, or user prompts run.
 * - Custom path rules (e.g. `taxes/**`) block ALL file, shell, mission, MCP, and plugin tools.
 * - URL rules (custom AND locked banking defaults) block ALL web/browser/network/URL tools.
 * - A command that may take in a private place, but need not, is not refused: the doubt that is
 *   returned is then said in the question it has to be asked as.
 * - Locked default credential paths (`.env`, `~/.ssh/id_rsa`) stay on the existing
 *   `{ decision: "ask", sensitive: true }` path inside `judgeToolCall` while remaining blocked
 *   in `read_file` / `write_file` / `batch_organize` handlers when `exclusionPolicy` is wired.
 */
export async function checkToolCallExclusions(
  toolName: string,
  input: unknown,
  context: PolicyContext,
  patienceMs = PATIENCE_MS,
): Promise<PrivacyDoubt | null> {
  const policy = context.exclusionPolicy;
  if (!policy) return null;
  const until = performance.now() + patienceMs;
  const breathe = stretches();
  // Without a rule about paths there is nothing to compare any with.
  const hasPathRules = policy.hasCustomPathRules();
  const home = context.home ?? homedir();
  const workspace = context.workspace || home;

  if (toolName === TOOLS_DEF.lookAtScreen && input && typeof input === "object" && !Array.isArray(input)) {
    const winQuery = (input as Record<string, unknown>)["window"];
    if (typeof winQuery === "string" && winQuery.trim()) {
      const trimmed = winQuery.trim();
      if (
        policy.isCustomExcluded({ title: trimmed, app: trimmed }) ||
        policy.findTextExcludedUrl(trimmed) !== null
      ) {
        throw new ExclusionBlockedError("window", trimmed);
      }
    }
  }

  const urls = new Set<string>();
  const paths = new Set<string>();
  const command = commandOf(toolName, input);
  if (hasPathRules && command !== null && isTooIntricate(command)) {
    return givenUp(policy, command, tooIntricate(policy), breathe);
  }
  collectInputUrlsAndPaths(input, urls, paths);

  if (input && typeof input === "object" && !Array.isArray(input)) {
    const given = (input as Record<string, unknown>)["command"];
    const [line, ...further] =
      typeof given === "string" ? piecesOf(withoutExcludingPathspecs(given)) : [];
    const read = line === undefined ? input : { ...input, command: line };
    try {
      for (const source of [read, ...further.map((command) => ({ command }))]) {
        await breathe();
        for (const extracted of extractPolicyRequestPaths([source])) {
          if (extracted.trim()) paths.add(extracted.trim());
        }
      }
    } catch (err) {
      if (err instanceof RequestPathDepthError) {
        throw new ExclusionBlockedError("path", toolName);
      }
      throw err;
    }
  }

  if (toolName === TOOLS_DEF.batchOrganize && input && typeof input === "object" && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    const rawDir = typeof rec["directory"] === "string" ? rec["directory"].trim() : "";
    const scope = typeof rec["scope"] === "string" ? rec["scope"].trim() : "";
    if (!rawDir) {
      paths.add(scope === "screenshots" ? join(home, "Pictures", "Screenshots") : join(home, "Downloads"));
    }
  }

  /** Only a command names so much that it is not all compared in time. */
  const isLate = (): boolean => command !== null && performance.now() >= until;
  const commandPaths: string[] = [];
  let isRead = true;
  if (command !== null) {
    await breathe();
    const reading = collectCommandRefs(command, workspace, home);
    let read = reading.next();
    for (; !read.done; read = reading.next()) {
      await breathe();
      if (hasPathRules && isLate()) {
        return givenUp(policy, command, ranOutOfTime(policy), breathe);
      }
    }
    isRead = read.value.complete;
    for (const url of [...read.value.urls, ...read.value.rawBareUrls]) urls.add(url);
    commandPaths.push(...read.value.paths);
  }

  for (const url of urls) {
    await breathe();
    if (policy.isExcluded({ url })) {
      throw new ExclusionBlockedError("url", url);
    }
  }
  if (!hasPathRules) return null;

  const onDisk = commandPaths.slice(0, MOST_LOOKED_UP);
  const compared =
    (await inBatches(onDisk, (path) => assertNotCustomExcludedPath(policy, path), isLate, breathe)) &&
    (await inBatches(
      commandPaths.slice(MOST_LOOKED_UP),
      (path) => {
        if (policy.isCustomExcludedAsWritten(path)) throw new ExclusionBlockedError("path", path);
      },
      isLate,
      breathe,
    ));
  if (!compared) return ranOutOfTime(policy);
  for (const rawPath of paths) {
    await breathe();
    if (isLate()) return ranOutOfTime(policy);
    assertNotCustomExcludedPath(policy, rawPath);
    // Nothing on any disk has a longer path, so there is nothing it leads to.
    if (rawPath.length > MAX_PATH_LENGTH) continue;
    const resolved = await resolvePath(rawPath, context).catch(() => rawPath);
    assertNotCustomExcludedPath(policy, rawPath, resolved);
  }
  if (command === null) return null;
  await breathe();
  const doubt = await checkCommandReach(policy, command, resolve(workspace), home, until);
  if (doubt) return doubt;
  return isRead && onDisk.length === commandPaths.length ? null : tooIntricate(policy);
}
