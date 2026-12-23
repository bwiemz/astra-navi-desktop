import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { extractPolicyRequestPaths, RequestPathDepthError } from "../capabilityGrants.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { resolvePath } from "../riskRules.ts";
import {
  extractUnwrappedPipelines,
  parseShellTokens,
  splitRawPipelineStages,
  splitRawShellChains,
} from "../riskRules/shellUnwrap.ts";
import { TOOLS_DEF } from "./toolsAndSets.ts";
import type { PolicyContext } from "./types.ts";

/** Thrown by `judgeToolCall` when a tool call targets a path, URL, or window blocked by `ExclusionPolicy`. */
export class ExclusionBlockedError extends Error {
  readonly code = "EXCLUSION_BLOCKED" as const;
  readonly kind: "path" | "url" | "window";
  readonly target: string;

  constructor(kind: "path" | "url" | "window", target: string, message?: string) {
    const label =
      kind === "path"
        ? `"${basename(target) || target}"`
        : kind === "url"
          ? `"${target.slice(0, 120)}"`
          : `"${target.slice(0, 120)}"`;
    super(message ?? `Refused ${label}: blocked by your privacy exclusion rules.`);
    this.name = "ExclusionBlockedError";
    this.kind = kind;
    this.target = target;
  }
}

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
const ALWAYS_RECURSIVE_WALK_VERBS = new Set([
  "find",
  "fd",
  "fdfind",
  "tree",
  "rg",
  "ag",
  "ack",
  "tar",
  "7z",
  "7za",
]);
const IMPLICIT_DOT_WALK_VERBS = new Set(["find", "fd", "fdfind", "tree"]);
const FS_CLI_VERBS = new Set([
  "ls", "dir", "find", "fd", "fdfind", "tree", "du", "grep", "egrep", "fgrep", "rg", "ag", "ack",
  "tar", "zip", "7z", "7za", "cp", "mv", "rm", "rsync", "scp", "stat", "file",
  "cat", "head", "tail", "less", "more", "wc", "sed", "awk", "strings",
  "xxd", "hexdump", "od", "base64", "sha256sum", "md5sum", "openssl",
  "python", "python3", "node", "ruby", "perl", "bash", "sh", "zsh",
]);
const INLINE_PATH_GLOB_SUFFIX_RE = /(?:\/\*\*|\/\*|\*)$/;

function hasShortFlagChar(flag: string, chars: string): boolean {
  if (!flag.startsWith("-") || flag.startsWith("--") || flag.length < 2) return false;
  for (let i = 1; i < flag.length; i += 1) {
    if (chars.includes(flag[i] ?? "")) return true;
  }
  return false;
}

function normalizeCliVerb(raw: string): string {
  return raw
    .replace(/^.*[\\/]/, "")
    .replace(/\.(?:exe|cmd|bat|com|ps1)$/i, "")
    .toLowerCase();
}

function isDuSummarizedOnly(argTokens: readonly string[]): boolean {
  for (let i = 0; i < argTokens.length; i += 1) {
    const tok = argTokens[i] ?? "";
    if (tok === "--") break;
    if (
      tok === "--summarize" ||
      tok === "--max-depth=0" ||
      tok === "-d0" ||
      hasShortFlagChar(tok, "s")
    ) {
      return true;
    }
    if ((tok === "-d" || tok === "--max-depth") && argTokens[i + 1] === "0") {
      return true;
    }
  }
  return false;
}

function isRecursiveWalkCommand(verb: string, argTokens: readonly string[]): boolean {
  if (ALWAYS_RECURSIVE_WALK_VERBS.has(verb)) return true;
  if (verb === "du") {
    return !isDuSummarizedOnly(argTokens);
  }
  for (const tok of argTokens) {
    if (tok === "--") break;
    if (!tok.startsWith("-")) continue;
    if (verb === "grep" || verb === "egrep" || verb === "fgrep") {
      if (
        tok === "--recursive" ||
        tok === "--dereference-recursive" ||
        tok === "-d=recurse" ||
        tok === "--directories=recurse" ||
        hasShortFlagChar(tok, "rR")
      ) {
        return true;
      }
    } else if (verb === "ls") {
      if (tok === "--recursive" || hasShortFlagChar(tok, "R")) return true;
    } else if (verb === "cp") {
      if (tok === "--recursive" || tok === "--archive" || hasShortFlagChar(tok, "rRa")) return true;
    } else if (verb === "rm") {
      if (tok === "--recursive" || hasShortFlagChar(tok, "rR")) return true;
    } else if (verb === "zip") {
      if (tok === "--recurse-paths" || hasShortFlagChar(tok, "r")) return true;
    } else if (verb === "rsync") {
      if (tok === "--recursive" || tok === "--archive" || hasShortFlagChar(tok, "ra")) return true;
    } else if (verb === "scp") {
      if (hasShortFlagChar(tok, "r")) return true;
    }
  }
  return false;
}

function parseGitCommandDetails(argValues: readonly string[]): {
  subcommand: string;
  gitCwd: string | null;
  subArgs: string[];
} {
  let gitCwd: string | null = null;
  let i = 0;
  while (i < argValues.length) {
    const tok = argValues[i] ?? "";
    if (!tok.startsWith("-")) {
      return {
        subcommand: tok.toLowerCase(),
        gitCwd,
        subArgs: argValues.slice(i + 1),
      };
    }
    if (tok === "-C" && i + 1 < argValues.length) {
      gitCwd = argValues[i + 1] ?? null;
      i += 2;
      continue;
    }
    if (tok.startsWith("-C") && tok.length > 2) {
      gitCwd = tok.slice(2);
      i += 1;
      continue;
    }
    if (tok.startsWith("--work-tree=")) {
      gitCwd = tok.slice("--work-tree=".length) || null;
      i += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok) && !tok.includes("=")) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return { subcommand: "", gitCwd, subArgs: [] };
}

function gitSubcommandReadsFileContents(subcommand: string, subArgs: readonly string[]): boolean {
  if (subcommand === "diff" || subcommand === "show" || subcommand === "grep") {
    return true;
  }
  if (subcommand === "log") {
    for (const tok of subArgs) {
      if (tok === "--") break;
      if (!tok.startsWith("-")) continue;
      if (
        tok === "-p" ||
        tok === "--patch" ||
        tok === "-u" ||
        tok === "--unified" ||
        tok.startsWith("--unified=") ||
        tok === "-S" ||
        tok.startsWith("-S") ||
        tok === "-G" ||
        tok.startsWith("-G") ||
        tok === "-L" ||
        tok.startsWith("-L") ||
        tok === "--word-diff" ||
        tok.startsWith("--word-diff=") ||
        tok === "--ext-diff" ||
        tok === "--text" ||
        tok === "--full-diff" ||
        tok === "--cc" ||
        hasShortFlagChar(tok, "pu")
      ) {
        return true;
      }
    }
  }
  return false;
}

function expandKnownShellVars(value: string, envVars: ReadonlyMap<string, string>): string {
  if (envVars.size === 0 || !value.includes("$")) return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, braced, bare) => {
    const name = (braced ?? bare) as string;
    const bound = envVars.get(name);
    return bound !== undefined ? bound : full;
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
  const inlineParts = trimmed.split(/(?:\d*>>?|\d*<<<?|\d*<>)/g);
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

function collectCommandRefs(
  command: string,
  workspace: string,
  home: string,
): { paths: string[]; recursiveDirs: string[]; urls: string[]; rawBareUrls: string[] } {
  const expandedPaths = new Set<string>();
  const recursiveDirs = new Set<string>();
  const urls = new Set<string>();
  const rawBareUrls = new Set<string>();
  const envVars = new Map<string, string>();
  const cwdStack: string[] = [resolve(workspace)];
  const currentCwd = (): string => cwdStack[cwdStack.length - 1] ?? resolve(workspace);

  const addPathCandidate = (rawPath: string, cwd: string, isFsArg: boolean): void => {
    const clean = rawPath.trim();
    if (!clean) return;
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

  const addRecursiveDir = (rawDir: string, cwd: string): void => {
    const clean = rawDir.trim().replace(/^["']+|["']+$/g, "");
    if (!clean || clean.length > 512) return;
    const expanded = expandCommandTokenHome(clean, home);
    if (isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded)) {
      recursiveDirs.add(expanded);
    } else {
      recursiveDirs.add(resolve(cwd, expanded));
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

  const processCommandTokens = (
    rawTokenValues: readonly string[],
    precededByPipe: boolean,
    cwd: string,
    recordEnv: boolean,
  ): void => {
    if (rawTokenValues.length === 0) return;
    const localEnv = new Map<string, string>(envVars);
    let startIdx = 0;

    // Handle standalone or prefix shell variable assignments (`U=https://...; curl $U`, `export U=...`).
    const firstRaw = normalizeCliVerb(rawTokenValues[0] ?? "");
    if (SHELL_VAR_DECL_VERBS.has(firstRaw)) {
      for (let i = 1; i < rawTokenValues.length; i += 1) {
        const tok = rawTokenValues[i] ?? "";
        if (tok.startsWith("-")) continue;
        const m = SHELL_VAR_ASSIGN_RE.exec(tok);
        if (m?.[1]) {
          const val = expandKnownShellVars(stripOuterQuotes(m[2] ?? ""), localEnv);
          localEnv.set(m[1], val);
          if (recordEnv) envVars.set(m[1], val);
        }
      }
      return;
    }

    while (startIdx < rawTokenValues.length) {
      const tok = rawTokenValues[startIdx] ?? "";
      const m = SHELL_VAR_ASSIGN_RE.exec(tok);
      if (!m?.[1]) break;
      const val = expandKnownShellVars(stripOuterQuotes(m[2] ?? ""), localEnv);
      localEnv.set(m[1], val);
      // Persist pure assignments (`U=https://...`) across subsequent segments; inline prefix
      // assignments (`U=https://... curl $U`) stay scoped to this command.
      if (recordEnv && startIdx === rawTokenValues.length - 1) {
        for (const [k, v] of localEnv.entries()) envVars.set(k, v);
      }
      startIdx += 1;
    }
    if (startIdx >= rawTokenValues.length) {
      if (recordEnv) {
        for (const [k, v] of localEnv.entries()) envVars.set(k, v);
      }
      return;
    }

    const effectiveTokens = rawTokenValues
      .slice(startIdx)
      .map((tok) => expandKnownShellVars(tok, localEnv));
    const verb = normalizeCliVerb(effectiveTokens[0] ?? "");
    const argValues = effectiveTokens.slice(1);
    const gitInfo = verb === "git" ? parseGitCommandDetails(argValues) : null;
    const isGioOpen =
      verb === "gio" && (argValues[0] ?? "").trim().toLowerCase() === "open";
    const isNetworkVerb =
      NETWORK_CLI_VERBS.has(verb) ||
      isGioOpen ||
      (gitInfo !== null && GIT_NETWORK_SUBCOMMANDS.has(gitInfo.subcommand));
    const isScriptNetworkVerb = SCRIPT_NETWORK_CLI_VERBS.has(verb);
    const isFsVerb = FS_CLI_VERBS.has(verb);
    const isRecursive = isRecursiveWalkCommand(verb, argValues);

    if (gitInfo !== null && gitSubcommandReadsFileContents(gitInfo.subcommand, gitInfo.subArgs)) {
      const repoCwd = gitInfo.gitCwd
        ? isAbsolute(expandCommandTokenHome(gitInfo.gitCwd, home))
          ? resolve(expandCommandTokenHome(gitInfo.gitCwd, home))
          : resolve(cwd, expandCommandTokenHome(gitInfo.gitCwd, home))
        : cwd;
      const doubleDashIdx = gitInfo.subArgs.indexOf("--");
      const explicitPathspecs =
        doubleDashIdx >= 0
          ? gitInfo.subArgs.slice(doubleDashIdx + 1).filter((p) => p && p !== "-")
          : [];
      if (explicitPathspecs.length > 0) {
        for (const spec of explicitPathspecs) {
          addPathCandidate(spec, repoCwd, true);
          addRecursiveDir(spec, repoCwd);
        }
      } else {
        addRecursiveDir(".", repoCwd);
      }
    }

    if (SEARCH_CLI_VERBS.has(verb)) {
      let afterDoubleDash = false;
      let hasPattern = false;
      let skipNextAsFlagValue: "none" | "pattern" | "patternFile" | "other" = "none";
      const targetPaths: string[] = [];

      for (const rawVal of argValues) {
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
        targetPaths.push(val);
        pushCandidateToken(val, cwd, false, false, true, false);
      }

      if (isRecursive) {
        if (targetPaths.length > 0) {
          for (const target of targetPaths) {
            if (target !== "-") addRecursiveDir(target, cwd);
          }
        } else if (!precededByPipe) {
          addRecursiveDir(".", cwd);
        }
      }
      return;
    }

    effectiveTokens.forEach((val, idx) => {
      pushCandidateToken(val, cwd, isNetworkVerb, isScriptNetworkVerb, isFsVerb, idx === 0);
    });

    if (isRecursive) {
      let explicitDirCount = 0;
      let skipNext = false;
      let afterDoubleDash = false;
      for (const rawVal of argValues) {
        const val = rawVal.trim();
        if (!val) continue;
        if (skipNext) {
          skipNext = false;
          continue;
        }
        if (!afterDoubleDash && val === "--") {
          afterDoubleDash = true;
          continue;
        }
        if (verb === "find" && !afterDoubleDash) {
          if (val.startsWith("-") || val === "!" || val === "(" || val === ")") {
            break;
          }
        } else if (!afterDoubleDash && val.startsWith("-")) {
          if (
            (verb === "tar" && (val === "-f" || val === "--file" || val === "-C" || val === "--directory")) ||
            (verb === "tar" && !val.startsWith("--") && val.endsWith("f")) ||
            (verb === "du" && (val === "-d" || val === "--max-depth" || val === "--exclude"))
          ) {
            skipNext = true;
          }
          continue;
        }
        for (const part of stripRedirectionOperators(val)) {
          if (!part || part.startsWith("-")) continue;
          if (verb === "zip" && explicitDirCount === 0) {
            // First positional arg to `zip -r archive.zip dir` is the output archive.
            explicitDirCount += 1;
            continue;
          }
          explicitDirCount += 1;
          addRecursiveDir(part, cwd);
        }
      }
      if (explicitDirCount === 0 && (IMPLICIT_DOT_WALK_VERBS.has(verb) || verb === "du")) {
        addRecursiveDir(".", cwd);
      }
    }
  };

  for (const rawChain of splitRawShellChains(command)) {
    const stages = splitRawPipelineStages(rawChain);
    for (let stageIdx = 0; stageIdx < stages.length; stageIdx += 1) {
      const rawSeg = stages[stageIdx] ?? "";
      const precededByPipe = stageIdx > 0;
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
          if (first === "pushd") {
            cwdStack.push(nextDir);
          } else {
            cwdStack[cwdStack.length - 1] = nextDir;
          }
        }
      } else if (first === "popd" && cwdStack.length > 1) {
        cwdStack.pop();
      }

      processCommandTokens(tokenValues, precededByPipe, segCwd, true);

      // Unwrap nested wrappers (`sh -c "..."`, `env`, `sudo`, `xargs`, etc.) while preserving
      // pipeline stage indices and the exact working directory of this segment.
      for (const nestedPipe of extractUnwrappedPipelines(rawSeg)) {
        for (let nStageIdx = 0; nStageIdx < nestedPipe.length; nStageIdx += 1) {
          const stageVariants = nestedPipe[nStageIdx] ?? [];
          const nestedPrecededByPipe = precededByPipe || nStageIdx > 0;
          for (const tokenList of stageVariants) {
            processCommandTokens(
              tokenList.map((t) => t.value),
              nestedPrecededByPipe,
              segCwd,
              false,
            );
          }
        }
      }

      const expandedSeg = expandKnownShellVars(rawSeg, envVars);
      const gitInfo = first === "git" ? parseGitCommandDetails(tokenValues.slice(1)) : null;
      const isNetworkVerb =
        NETWORK_CLI_VERBS.has(first) ||
        (first === "gio" && (tokenValues[1] ?? "").trim().toLowerCase() === "open") ||
        (gitInfo !== null && GIT_NETWORK_SUBCOMMANDS.has(gitInfo.subcommand));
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
          const inner = litMatch[2]?.trim() ?? "";
          if (!inner) continue;
          inlineLiterals.push(inner);
          if (isUrlLike(inner)) {
            if (isNetworkVerb || isScriptNetworkVerb) urls.add(inner);
          } else if (inner.startsWith("file:") || /[\\/]/.test(inner) || inner.includes(".")) {
            addPathCandidate(inner, segCwd, true);
          }
        }
        for (let i = 0; i < inlineLiterals.length; i++) {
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
    paths: [...expandedPaths],
    recursiveDirs: [...recursiveDirs],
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
 * Shared exclusion-policy gate executed inside `judgeToolCall` for EVERY tool call before
 * standing rules, grants, or user prompts run.
 * - Custom path rules (e.g. `taxes/**`) block ALL file, shell, mission, MCP, and plugin tools.
 * - URL rules (custom AND locked banking defaults) block ALL web/browser/network/URL tools.
 * - Locked default credential paths (`.env`, `~/.ssh/id_rsa`) stay on the existing
 *   `{ decision: "ask", sensitive: true }` path inside `judgeToolCall` while remaining blocked
 *   in `read_file` / `write_file` / `batch_organize` handlers when `exclusionPolicy` is wired.
 */
export async function checkToolCallExclusions(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): Promise<void> {
  const policy = context.exclusionPolicy;
  if (!policy) return;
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
  collectInputUrlsAndPaths(input, urls, paths);

  if (input && typeof input === "object" && !Array.isArray(input)) {
    try {
      for (const extracted of extractPolicyRequestPaths([input])) {
        if (extracted.trim()) paths.add(extracted.trim());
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

  if (
    (toolName === TOOLS_DEF.runCommand ||
      toolName === TOOLS_DEF.startMission ||
      toolName === TOOLS_DEF.spawnIsolatedWorker) &&
    input &&
    typeof input === "object" &&
    !Array.isArray(input)
  ) {
    const cmd = (input as Record<string, unknown>)["command"];
    if (typeof cmd === "string" && cmd.trim()) {
      const cmdRefs = collectCommandRefs(cmd, workspace, home);
      for (const u of cmdRefs.urls) urls.add(u);
      for (const u of cmdRefs.rawBareUrls) urls.add(u);
      for (const p of cmdRefs.paths) {
        assertNotCustomExcludedPath(policy, p);
      }
      for (const dir of cmdRefs.recursiveDirs) {
        const matchedExcluded = policy.findCustomExcludedPathUnder(dir);
        if (matchedExcluded !== null) {
          throw new ExclusionBlockedError(
            "path",
            matchedExcluded,
            `Refused recursive access under "${basename(dir) || dir}": includes excluded path "${matchedExcluded}" blocked by your privacy exclusion rules.`,
          );
        }
      }
    }
  }

  for (const url of urls) {
    if (policy.isExcluded({ url })) {
      throw new ExclusionBlockedError("url", url);
    }
  }

  for (const rawPath of paths) {
    assertNotCustomExcludedPath(policy, rawPath);
    const resolved = await resolvePath(rawPath, context).catch(() => rawPath);
    assertNotCustomExcludedPath(policy, rawPath, resolved);
  }
}
