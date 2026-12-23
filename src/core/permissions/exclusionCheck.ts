import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { extractPolicyRequestPaths, RequestPathDepthError } from "../capabilityGrants.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { resolvePath } from "../riskRules.ts";
import {
  extractUnwrappedTokenLists,
  parseShellTokens,
  splitRawShellSegments,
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
  "lynx",
  "w3m",
  "fetch",
  "aria2c",
  "open",
  "xdg-open",
  "start",
  "firefox",
  "chromium",
  "chrome",
  "google-chrome",
  "brave",
  "safari",
]);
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
  "du",
  "tar",
  "7z",
  "7za",
]);
const IMPLICIT_DOT_WALK_VERBS = new Set(["find", "fd", "fdfind", "tree", "du"]);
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

function isRecursiveWalkCommand(verb: string, argTokens: readonly string[]): boolean {
  if (ALWAYS_RECURSIVE_WALK_VERBS.has(verb)) return true;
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

function isSegmentPrecededByPipe(command: string, rawSeg: string, searchFrom: number): { precededByPipe: boolean; nextFrom: number } {
  const idx = command.indexOf(rawSeg, searchFrom);
  if (idx < 0) return { precededByPipe: false, nextFrom: searchFrom };
  let cursor = idx - 1;
  while (cursor >= 0 && /\s/.test(command[cursor] ?? "")) cursor -= 1;
  const precededByPipe =
    cursor >= 0 && command[cursor] === "|" && (cursor === 0 || command[cursor - 1] !== "|");
  return { precededByPipe, nextFrom: idx + rawSeg.length };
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
  const paths = new Set<string>();
  const fsArgPaths = new Set<string>();
  const rawRecursiveDirs = new Set<string>();
  const urls = new Set<string>();
  const rawBareUrls = new Set<string>();
  const cwds = new Set<string>([resolve(workspace)]);

  const pushCandidateToken = (
    tok: string,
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
      paths.add(trimmed);
      return;
    }
    const eqIdx = trimmed.indexOf("=");
    if (trimmed.startsWith("-") && eqIdx > 0) {
      const rhs = trimmed.slice(eqIdx + 1).trim();
      if (rhs) pushCandidateToken(rhs, isNetworkVerb, isScriptNetworkVerb, isFsVerb);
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
          paths.add(inner);
        }
      }
    }
    for (const part of stripRedirectionOperators(trimmed)) {
      if (isUrlLike(part)) {
        if (mayReachUrl) urls.add(part);
      } else if (part.startsWith("file:")) {
        paths.add(part);
      } else if (!part.startsWith("-")) {
        paths.add(part);
        if (isFsVerb && !isVerbToken) fsArgPaths.add(part);
      }
    }
  };

  const processCommandTokens = (
    rawTokenValues: readonly string[],
    precededByPipe: boolean,
  ): void => {
    if (rawTokenValues.length === 0) return;
    const verb = (rawTokenValues[0] ?? "").replace(/^.*[\\/]/, "").toLowerCase();
    const argValues = rawTokenValues.slice(1);
    const isNetworkVerb = NETWORK_CLI_VERBS.has(verb);
    const isScriptNetworkVerb = SCRIPT_NETWORK_CLI_VERBS.has(verb);
    const isFsVerb = FS_CLI_VERBS.has(verb);
    const isRecursive = isRecursiveWalkCommand(verb, argValues);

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
            pushCandidateToken(val, false, false, true, false);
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
              if (inlineRhs) pushCandidateToken(inlineRhs, false, false, true, false);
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
              if (rest) pushCandidateToken(rest, false, false, true, false);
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
        pushCandidateToken(val, false, false, true, false);
      }

      if (isRecursive) {
        if (targetPaths.length > 0) {
          for (const target of targetPaths) {
            if (target !== "-") rawRecursiveDirs.add(target);
          }
        } else if (!precededByPipe) {
          rawRecursiveDirs.add(".");
        }
      }
      return;
    }

    rawTokenValues.forEach((val, idx) => {
      pushCandidateToken(val, isNetworkVerb, isScriptNetworkVerb, isFsVerb, idx === 0);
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
            (verb === "tar" && !val.startsWith("--") && val.endsWith("f"))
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
          rawRecursiveDirs.add(part);
        }
      }
      if (explicitDirCount === 0 && IMPLICIT_DOT_WALK_VERBS.has(verb)) {
        rawRecursiveDirs.add(".");
      }
    }
  };

  let pipeScanCursor = 0;
  for (const rawSeg of splitRawShellSegments(command)) {
    const { precededByPipe, nextFrom } = isSegmentPrecededByPipe(command, rawSeg, pipeScanCursor);
    pipeScanCursor = nextFrom;
    const tokens = parseShellTokens(rawSeg, process.platform === "win32");
    if (tokens.length === 0) continue;
    const tokenValues = tokens.map((t) => t.value);
    const first = (tokenValues[0] ?? "").replace(/^.*[\\/]/, "").toLowerCase();
    const isNetworkVerb = NETWORK_CLI_VERBS.has(first);
    const isScriptNetworkVerb = SCRIPT_NETWORK_CLI_VERBS.has(first);
    if (first === "cd" || first === "pushd") {
      const dest = tokenValues.slice(1).find((v) => v && !v.startsWith("-"));
      if (dest) {
        const expanded = expandCommandTokenHome(dest, home);
        for (const base of [...cwds]) {
          cwds.add(isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded));
          if (cwds.size > 16) break;
        }
      }
    }
    processCommandTokens(tokenValues, precededByPipe);
    // Only treat URLs inside shell segments as outbound targets for actual network/browser/script commands.
    if (isNetworkVerb || isScriptNetworkVerb) {
      for (const m of rawSeg.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) {
        if (m[0]) urls.add(m[0]);
      }
    }
    if (!SEARCH_CLI_VERBS.has(first)) {
      INLINE_SCRIPT_STRING_RE.lastIndex = 0;
      let litMatch: RegExpExecArray | null;
      const inlineLiterals: string[] = [];
      while ((litMatch = INLINE_SCRIPT_STRING_RE.exec(rawSeg)) !== null) {
        const inner = litMatch[2]?.trim() ?? "";
        if (!inner) continue;
        inlineLiterals.push(inner);
        if (isUrlLike(inner)) {
          if (isNetworkVerb || isScriptNetworkVerb) urls.add(inner);
        } else if (inner.startsWith("file:") || /[\\/]/.test(inner) || inner.includes(".")) {
          paths.add(inner);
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
          paths.add(joined);
        }
      }
    }
  }

  for (const list of extractUnwrappedTokenLists(command)) {
    processCommandTokens(
      list.map((t) => t.value),
      false,
    );
  }

  const cwdList = [...cwds];
  const expandedPaths = new Set<string>();
  for (const rawPath of paths) {
    // Only test tokens that are plausible filesystem paths (avoid probing pure CLI prose/numbers).
    if (
      rawPath.startsWith("file:") ||
      /[\\/]/.test(rawPath) ||
      rawPath.includes(".") ||
      rawPath === "~" ||
      fsArgPaths.has(rawPath) ||
      cwdList.some((cwd) => cwd !== resolve(workspace))
    ) {
      for (const candidate of pathVariantsForExclusionCheck(rawPath, cwdList, home)) {
        expandedPaths.add(candidate);
      }
    }
  }

  const recursiveDirs = new Set<string>();
  for (const rawDir of rawRecursiveDirs) {
    const clean = rawDir.trim().replace(/^["']+|["']+$/g, "");
    if (!clean || clean.length > 512) continue;
    const expanded = expandCommandTokenHome(clean, home);
    if (isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded)) {
      recursiveDirs.add(expanded);
    } else {
      for (const cwd of cwdList) {
        recursiveDirs.add(resolve(cwd, expanded));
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
      if (URL_FIELD_NAMES.has(lower)) {
        if (/^file:/i.test(trimmed)) paths.add(trimmed);
        else urls.add(trimmed);
      } else if (lower === "target" && isUrlLike(trimmed)) {
        urls.add(trimmed);
      } else if (PATH_FIELD_NAMES.has(lower) || lower === "target") {
        paths.add(trimmed);
      }
    } else if (URL_LIST_FIELD_NAMES.has(lower) && Array.isArray(val)) {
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
          throw new ExclusionBlockedError("path", dir);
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
