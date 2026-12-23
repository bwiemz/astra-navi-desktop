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
const FS_CLI_VERBS = new Set([
  "ls", "dir", "find", "fd", "tree", "du", "grep", "rg", "ag", "ack",
  "tar", "zip", "7z", "cp", "mv", "rm", "rsync", "scp", "stat", "file",
  "cat", "head", "tail", "less", "more", "wc", "sed", "awk", "strings",
  "xxd", "hexdump", "od", "base64", "sha256sum", "md5sum", "openssl",
  "python", "python3", "node", "ruby", "perl", "bash", "sh", "zsh",
]);
const INLINE_PATH_GLOB_SUFFIX_RE = /(?:\/\*\*|\/\*|\*)$/;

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
): { paths: string[]; urls: string[]; rawBareUrls: string[] } {
  const paths = new Set<string>();
  const fsArgPaths = new Set<string>();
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

  for (const rawSeg of splitRawShellSegments(command)) {
    const tokens = parseShellTokens(rawSeg, process.platform === "win32");
    if (tokens.length === 0) continue;
    const first = (tokens[0]?.value ?? "").replace(/^.*[\\/]/, "").toLowerCase();
    const isNetworkVerb = NETWORK_CLI_VERBS.has(first);
    const isScriptNetworkVerb = SCRIPT_NETWORK_CLI_VERBS.has(first);
    const isFsVerb = FS_CLI_VERBS.has(first);
    if (first === "cd" || first === "pushd") {
      const dest = tokens.slice(1).find((t) => t.value && !t.value.startsWith("-"))?.value;
      if (dest) {
        const expanded = expandCommandTokenHome(dest, home);
        for (const base of [...cwds]) {
          cwds.add(isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded));
          if (cwds.size > 16) break;
        }
      }
    }
    tokens.forEach((tok, idx) => {
      pushCandidateToken(tok.value, isNetworkVerb, isScriptNetworkVerb, isFsVerb, idx === 0);
    });
    // Only treat URLs inside shell segments as outbound targets for actual network/browser/script commands.
    if (isNetworkVerb || isScriptNetworkVerb) {
      for (const m of rawSeg.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) {
        if (m[0]) urls.add(m[0]);
      }
    }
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

  for (const list of extractUnwrappedTokenLists(command)) {
    const verb = (list[0]?.value ?? "").replace(/^.*[\\/]/, "").toLowerCase();
    const isNetworkVerb = NETWORK_CLI_VERBS.has(verb);
    const isScriptNetworkVerb = SCRIPT_NETWORK_CLI_VERBS.has(verb);
    const isFsVerb = FS_CLI_VERBS.has(verb);
    for (const tok of list.slice(1)) {
      pushCandidateToken(tok.value, isNetworkVerb, isScriptNetworkVerb, isFsVerb);
    }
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

  return { paths: [...expandedPaths], urls: [...urls], rawBareUrls: [...rawBareUrls] };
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
