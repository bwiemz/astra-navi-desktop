import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve, sep, win32 } from "node:path";
import { extractMemoryPathRefs } from "./exclusionPolicy.ts";
import { isCodeRunTestsToolName } from "./ideBridge.ts";
import { memoInPathCheckScope } from "./pathCheckMemo.ts";
import { nameOnAnotherMachineSync } from "./pathIdentity.ts";
import {
  decodeFileUriInput,
  globOverlapsStartupPersistence,
  isStartupPersistencePath,
  safePercentDecode,
} from "./riskRules.ts";

export interface CapabilityGrant {
  grantId: string;
  taskId: string;
  principal?: string;
  tools: string[];
  pathGlobs?: string[];
  mcpTools?: string[];
  expiresAt: number;
  maxInvocations: number;
  remainingInvocations: number;
  revoked: boolean;
  createdAt: number;
  reason?: string;
  /**
   * Default false. Even when true, grants NEVER bypass hard blocks (`handsOff`, `away`,
   * `sequenceGuard`, `visualTaint`, `isPrivatePath`, `protectedFiles`, `"sensitive"`/`"broad"`
   * commands, `clipboard > 600` under `readOutsideText`, or outbound network/exfil tools).
   */
  allowUnderReadOutsideText?: boolean;
}

export interface IssueCapabilityGrantInput {
  taskId: string;
  /** Authenticated client identity bound to this grant (e.g. `ipc:uid:1000`, `mcp:subject`). */
  principal?: string;
  tools: readonly string[];
  pathGlobs?: readonly string[];
  mcpTools?: readonly string[];
  /** Relative TTL in ms (used when `expiresAt` is omitted). Defaults to 1 hour if neither is set. */
  ttlMs?: number;
  /** Absolute epoch ms expiration timestamp. */
  expiresAt?: number;
  /** Maximum number of executions allowed before exhaustion (default 50). */
  maxInvocations?: number;
  reason?: string;
  allowUnderReadOutsideText?: boolean;
  /** Optional home/workspace context used to canonicalize relative or `~/` globs at issue time. */
  home?: string;
  workspace?: string;
}

export interface CapabilityGrantQuery {
  taskId: string;
  principal?: string;
  /** When true, rejects grants that lack a bound `principal` as well as mismatched ones. */
  requirePrincipalMatch?: boolean;
  toolName: string;
  paths?: readonly string[];
  /** True when the tool accepts filesystem paths and every path must be bound by `pathGlobs`. */
  requiresPathMatch?: boolean;
  readOutsideText?: boolean;
  home?: string;
  workspace?: string;
  now?: number;
}

export interface CapabilityGrantStoreOptions {
  now?: () => number;
  home?: string;
}

const DEFAULT_TTL_MS = 60 * 60 * 1000;
export const MAX_GRANT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_INVOCATIONS = 50;
export const MAX_GRANT_INVOCATIONS = 500;

export const PATH_BEARING_GRANT_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "write_file",
  "find_files",
  "run_command",
  "start_mission",
  "remote",
]);

const READ_ONLY_GRANT_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "web_search",
  "read_web_page",
  "recall",
  "find_apps",
  "ship_status",
  "calculate",
  "weather",
  "find_files",
  "look_at_screen",
  "self_check",
  "listen_to_pc",
  "notifications",
  "memory_read",
  "memory_search",
  "memory_get",
  "episodic_search",
  "files_read",
]);

function isWriteCapableGrantTool(toolName: string): boolean {
  return !READ_ONLY_GRANT_TOOLS.has(toolName.trim());
}

function expandHomePath(raw: string, home: string): string {
  let norm = raw.replace(/\\/g, "/").replace(/^\/+(?=~(?:\/|$))/, "");
  if (process.platform !== "win32") {
    norm = norm.replace(/^[a-zA-Z]:(?=~(?:\/|$))/, "");
  }
  if (norm === "~") return home;
  if (norm.startsWith("~/")) {
    return join(home, norm.slice(2));
  }
  return raw;
}

/** The real path of `absPath`, symlinks followed; one walk per path in a batch of checks. */
function canonicalizeAbsPathSync(absPath: string): string {
  return memoInPathCheckScope("grant-canonical", absPath, () => walkCanonicalAbsPathSync(absPath));
}

function walkCanonicalAbsPathSync(absPath: string): string {
  const finish = (p: string): string => {
    const posixPath = p.split(sep).join("/").replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
    return process.platform === "win32" ? posixPath.toLowerCase() : posixPath;
  };
  // On another machine, or led there by a link: never looked up (see `isNetworkPath`).
  const remote = nameOnAnotherMachineSync(absPath);
  if (remote !== null) return finish(remote);
  if (existsSync(absPath)) {
    try {
      return finish(realpathSync.native(absPath));
    } catch {
      // Fall through to top-down symlink walk.
    }
  }
  const clean = absPath.replace(/\\/g, "/");
  let currentRoot = (parse(clean).root || "/").replace(/\\/g, "/");
  let currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
  const buildPath = (segs: readonly string[]): string =>
    segs.length === 0 ? currentRoot : `${currentRootPrefix}${segs.join("/")}`;

  const queue = clean
    .slice(currentRoot.length)
    .split(/\/+/)
    .filter((s) => s.length > 0 && s !== ".");
  let dotDotCount = 0;
  for (const s of queue) {
    if (s === "..") dotDotCount += 1;
  }

  const resolvedSegs: string[] = [];
  let missingDepth = 0;
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (seg === undefined || seg === ".") continue;
    if (seg === "..") {
      dotDotCount -= 1;
      if (missingDepth > 0) missingDepth -= 1;
      if (resolvedSegs.length > 0) resolvedSegs.pop();
      continue;
    }
    if (missingDepth > 0) {
      if (dotDotCount === 0) {
        resolvedSegs.push(seg, ...queue);
        break;
      }
      resolvedSegs.push(seg);
      missingDepth += 1;
      continue;
    }
    resolvedSegs.push(seg);
    const candidate = buildPath(resolvedSegs);
    let st;
    try {
      st = lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        missingDepth = 1;
        if (dotDotCount === 0 && queue.length > 0) {
          resolvedSegs.push(...queue);
          break;
        }
      }
      continue;
    }
    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > 64) {
        return finish(candidate);
      }
      let rawTarget: string;
      try {
        rawTarget = readlinkSync(candidate);
      } catch {
        return finish(candidate);
      }
      let targetNorm = rawTarget.replace(/\\/g, "/");
      if (/^\/\/\?\/UNC\//i.test(targetNorm)) {
        targetNorm = `//${targetNorm.slice(8)}`;
      } else if (/^\/\/[?.]\//.test(targetNorm)) {
        targetNorm = targetNorm.slice(4);
      }
      const targetRoot = parse(targetNorm).root;
      if (targetRoot) {
        currentRoot = targetRoot.replace(/\\/g, "/");
        currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm
          .slice(targetRoot.length)
          .split(/\/+/)
          .filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else if (targetNorm.startsWith("/")) {
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else {
        resolvedSegs.pop();
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      }
    }
  }

  return finish(buildPath(resolvedSegs));
}

export function canonicalizeGrantPathSync(
  rawPath: string,
  options: { home?: string; workspace?: string } = {},
): string {
  const home = options.home ?? homedir();
  const workspace = options.workspace ?? process.cwd();
  const decoded = decodeFileUriInput(safePercentDecode(rawPath)).trim().replace(/\\/g, "/");
  const expanded = expandHomePath(decoded, home).replace(/\\/g, "/");
  if (isAbsolute(expanded)) {
    return canonicalizeAbsPathSync(expanded);
  }
  if (/^[A-Za-z]:/.test(expanded)) {
    // A drive letter never resolves relative to the workspace. On POSIX `C:/x` is a Windows
    // path; on Windows a drive-relative one (`b:x`, `b:~/x`, a bare `c:`) is read from the
    // folder that drive was last left in, never from hers. It is kept on that drive, where only
    // a glob naming that drive can match it.
    const driveInput = /^[A-Za-z]:$/.test(expanded) ? `${expanded}/` : expanded;
    const winNorm = win32.normalize(driveInput).replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "");
    return process.platform === "win32"
      ? winNorm.toLowerCase()
      : winNorm.replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase());
  }
  const resolvedWorkspace = canonicalizeAbsPathSync(resolve(workspace));
  const base = resolvedWorkspace === "/" ? "" : resolvedWorkspace.replace(/(?<![/\\])[/\\]+$/, "");
  return canonicalizeAbsPathSync(`${base}/${expanded}`);
}

function escapeRegexChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function normalizeGlobPattern(
  rawGlob: string,
  options: { home?: string; workspace?: string } = {},
): string {
  const home = options.home ?? homedir();
  const trimmed = decodeFileUriInput(safePercentDecode(rawGlob)).trim().split("\\").join("/");
  if (!trimmed) return "";

  const expanded = expandHomePath(trimmed, home).split("\\").join("/");
  // Find the first glob token so we can canonicalize the static directory prefix
  // (preventing symlinked base directories like ~/Downloads -> /mnt/data from breaking matches).
  const firstMeta = expanded.search(/[*?[\]{}]/);
  if (firstMeta === -1) {
    return canonicalizeGrantPathSync(expanded, options);
  }
  const slashBeforeMeta = expanded.lastIndexOf("/", firstMeta);
  if (slashBeforeMeta > 0) {
    const staticPrefix = expanded.slice(0, slashBeforeMeta);
    const wildcardTail = expanded.slice(slashBeforeMeta + 1);
    const canonPrefix = canonicalizeGrantPathSync(staticPrefix, options);
    const cleanPrefix = canonPrefix === "/" ? "" : canonPrefix.replace(/(?<!\/)\/+$/, "");
    const combined = `${cleanPrefix}/${wildcardTail}`;
    return process.platform === "win32" ? combined.toLowerCase() : combined;
  }
  if (slashBeforeMeta === 0) {
    return process.platform === "win32" ? expanded.toLowerCase() : expanded;
  }
  const base = options.workspace
    ? canonicalizeGrantPathSync(options.workspace, options)
    : canonicalizeGrantPathSync(".", options);
  const combined = `${base === "/" ? "" : base}/${expanded}`;
  return process.platform === "win32" ? combined.toLowerCase() : combined;
}

function compileGlobRegex(normalizedGlob: string): RegExp | null {
  if (!normalizedGlob) return null;
  // Special case: `dir/**` matches `dir` itself as well as anything beneath `dir/`.
  let pattern = normalizedGlob;
  let dirWildcardSuffix = false;
  if (pattern.endsWith("/**") && pattern.length > 3) {
    pattern = pattern.slice(0, -3);
    dirWildcardSuffix = true;
  }

  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? "";
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const after = pattern[i + 2];
        if (after === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += escapeRegexChar(ch);
    }
  }
  if (dirWildcardSuffix) {
    regex += "(?:/.*)?";
  }
  regex += "$";
  return new RegExp(regex);
}

const CHAIN_TARGET_PREFIX_RE =
  /^(?:~(?:[\\/]|$)|\/|\\|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$))|file:(?:\/\/|\/|~(?:[\\/]|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))|\.\.[\\/])/i;
const SYSTEM_ROOT_SEGMENT_RE =
  /^\/+(?:etc|proc|sys|dev|var|run|root|home|Users|tmp|private|mnt|opt|srv|usr)(?:\/|$)/i;
const LEADING_SLASH_SPECIAL_TARGET_RE =
  /^\/+(?:~(?:\/|$)|[A-Za-z]:(?:\/|$|~(?:\/|$))|file:)/i;

/**
 * Splits composite `@`/`+` path-chain escape payloads (e.g. `a.txt@~/finance/tax.pdf`,
 * `a.txt+b:%7e/finance/tax.pdf`, `pub/a.txt@file%3a/~/finance/tax.pdf`) into their
 * constituent path targets without breaking spaces, `/@org/` scoped dirs, or `c++/` dirs.
 */
export function extractCompositePathChainTargets(rawPath: string): string[] {
  const trimmed = rawPath.trim();
  if (!trimmed) return [];
  const pctDecoded = safePercentDecode(trimmed);
  const uriDecoded = decodeFileUriInput(pctDecoded);
  const variants = new Set<string>([trimmed, pctDecoded, uriDecoded]);
  const out = new Set<string>();

  for (const variant of variants) {
    if (!variant.includes("@") && !variant.includes("+")) continue;
    const splitIndices: number[] = [];
    for (let i = 0; i < variant.length; i += 1) {
      const ch = variant[i];
      if (ch !== "@" && ch !== "+") continue;
      const right = variant.slice(i + 1);
      if (!CHAIN_TARGET_PREFIX_RE.test(right)) continue;

      if (ch === "+" && i > 0) {
        const leftNorm = variant.slice(0, i).replace(/\\/g, "/");
        const rightNorm = right.replace(/\\/g, "/");
        const leftSeg = leftNorm.slice(leftNorm.lastIndexOf("/") + 1);
        const isCppSegment = /^[A-Za-z][A-Za-z0-9_-]*\+$/.test(leftSeg);
        if (isCppSegment && rightNorm.startsWith("/")) {
          const leftTop = /^\/([^/]+)\//.exec(leftNorm)?.[1]?.toLowerCase();
          const rightTop = /^\/+([^/]+)(?:\/|$)/.exec(rightNorm)?.[1]?.toLowerCase();
          const sharesRoot = Boolean(leftTop && rightTop && leftTop === rightTop);
          if (
            !sharesRoot &&
            !SYSTEM_ROOT_SEGMENT_RE.test(rightNorm) &&
            !LEADING_SLASH_SPECIAL_TARGET_RE.test(rightNorm)
          ) {
            continue;
          }
        }
      }
      splitIndices.push(i);
    }

    if (splitIndices.length === 0) continue;
    let start = 0;
    for (const idx of splitIndices) {
      const segment = variant.slice(start, idx).trim();
      if (segment) out.add(segment);
      start = idx + 1;
    }
    const tail = variant.slice(start).trim();
    if (tail) out.add(tail);
  }

  // A part written `b:~/finance` means the home folder to whoever wrote it: it is checked as
  // that too. On POSIX the drive is dropped later anyway; on Windows it is a path on drive B:,
  // and both must pass.
  for (const target of [...out]) {
    const decoded = decodeFileUriInput(safePercentDecode(target)).replace(/\\/g, "/");
    const home = /^\/?[A-Za-z]:(~(?:\/.*)?)$/s.exec(decoded)?.[1];
    if (home !== undefined) out.add(home);
  }

  return [...out];
}

export class RequestPathDepthError extends Error {
  constructor(message = "Request parameters exceed maximum nesting depth for path policy inspection.") {
    super(message);
    this.name = "RequestPathDepthError";
  }
}

const REQUEST_PATH_EXACT_KEYS: ReadonlySet<string> = new Set([
  "path",
  "paths",
  "file",
  "files",
  "filepath",
  "filepaths",
  "fileuri",
  "fileuris",
  "docpath",
  "docpaths",
  "target",
  "targets",
  "targetpath",
  "targetpaths",
  "source",
  "sources",
  "sourcepath",
  "sourcepaths",
  "outpath",
  "outpaths",
  "output",
  "outputs",
  "outputpath",
  "outputpaths",
  "dest",
  "dests",
  "destpath",
  "destpaths",
  "destination",
  "destinations",
  "uri",
  "uris",
  "url",
  "urls",
  "dir",
  "dirs",
  "directory",
  "directories",
  "cwd",
  "root",
  "roots",
  "filepattern",
]);

const REQUEST_PATH_KEY_SUFFIX_RE =
  /(?:path|paths|file|files|uri|uris|dir|dirs|directory|directories|cwd|root|roots)$/i;
const PATH_SHAPED_VALUE_RE =
  /^(?:~(?:[\\/]|$)|\/|\\|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$))|file:|(?:\.\.(?:[\\/]|$))|\.(?:[\\/]))/i;
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

function normalizeRequestKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isOnlyCppRelativeTail(text: string, ref: string): boolean {
  if (!ref.startsWith("/")) return false;
  if (SYSTEM_ROOT_SEGMENT_RE.test(ref) || LEADING_SLASH_SPECIAL_TARGET_RE.test(ref)) {
    return false;
  }
  let pos = 0;
  let found = 0;
  while (pos < text.length) {
    const idx = text.indexOf(ref, pos);
    if (idx === -1) break;
    found += 1;
    const beforeNorm = text.slice(0, idx).replace(/\\/g, "/");
    if (!/(?:^|\/|\s)[A-Za-z][A-Za-z0-9_-]*\+\+$/.test(beforeNorm)) {
      return false;
    }
    pos = idx + 1;
  }
  return found > 0;
}

export function extractPolicyRequestPaths(
  sources: readonly unknown[],
  options: { maxDepth?: number } = {},
): string[] {
  const maxDepth = options.maxDepth ?? 32;
  const out = new Set<string>();
  const visited = new WeakSet<object>();

  const scanString = (raw: string, keyNorm: string | null, isPathKey: boolean): void => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const decoded = safePercentDecode(trimmed).trim();
    const candidates = decoded && decoded !== trimmed ? [trimmed, decoded] : [trimmed];
    let wholeAdded = false;

    if (isPathKey) {
      if (keyNorm === "filepattern") {
        if (candidates.some((c) => /[\\/~:]|\.\./.test(c))) {
          out.add(trimmed);
          wholeAdded = true;
        }
      } else if (
        keyNorm === "uri" ||
        keyNorm === "uris" ||
        keyNorm === "url" ||
        keyNorm === "urls" ||
        (keyNorm !== null && /(?:uri|url)s?$/i.test(keyNorm))
      ) {
        if (
          !/^(?:astra|https?):\/\//i.test(trimmed) &&
          !/^(?:astra|https?):\/\//i.test(decoded)
        ) {
          out.add(trimmed);
          wholeAdded = true;
        }
      } else {
        out.add(trimmed);
        wholeAdded = true;
      }
    }

    for (const c of candidates) {
      if (
        PATH_SHAPED_VALUE_RE.test(c) ||
        TRAVERSAL_SEGMENT_RE.test(c) ||
        extractCompositePathChainTargets(c).length > 0
      ) {
        out.add(c);
        wholeAdded = true;
      }
      const chainTargets = new Set(extractCompositePathChainTargets(c));
      for (const { ref, isUrlField, skipPathGlobs } of extractMemoryPathRefs({ sourceExcerpt: c })) {
        if (isUrlField || skipPathGlobs) continue;
        if (wholeAdded && c.startsWith(ref)) continue;
        if (ref.startsWith("/") && !chainTargets.has(ref) && isOnlyCppRelativeTail(c, ref)) {
          continue;
        }
        out.add(ref);
      }
    }
  };

  const visit = (value: unknown, keyNorm: string | null, isPathKey: boolean, depth: number): void => {
    if (depth > maxDepth) {
      throw new RequestPathDepthError();
    }
    if (typeof value === "string") {
      scanString(value, keyNorm, isPathKey);
      return;
    }
    if (Array.isArray(value)) {
      if (visited.has(value)) return;
      visited.add(value);
      for (const item of value) {
        visit(item, keyNorm, isPathKey, depth + 1);
      }
      return;
    }
    if (typeof value === "object" && value !== null) {
      if (visited.has(value)) return;
      visited.add(value);
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        scanString(k, null, false);
        const childNorm = normalizeRequestKey(k);
        const childIsPathKey =
          REQUEST_PATH_EXACT_KEYS.has(childNorm) || REQUEST_PATH_KEY_SUFFIX_RE.test(childNorm);
        visit(v, childNorm, childIsPathKey, depth + 1);
      }
    }
  };

  for (const src of sources) {
    if (src === undefined || src === null) continue;
    visit(src, null, false, 0);
  }
  return [...out];
}

export function arePathsAllowedByGlobs(
  rawPaths: readonly string[],
  pathGlobs: readonly string[],
  options: { home?: string; workspace?: string } = {},
): boolean {
  if (pathGlobs.length === 0) return true;
  const matchesTarget = (target: string): boolean => {
    const canonicalTarget = canonicalizeGrantPathSync(target, options);
    return pathGlobs.some((glob) => matchNormalizedGlob(canonicalTarget, glob, options));
  };
  return rawPaths.every((raw) => {
    if (!matchesTarget(raw)) return false;
    for (const target of extractCompositePathChainTargets(raw)) {
      if (!matchesTarget(target)) return false;
    }
    return true;
  });
}

export function matchNormalizedGlob(
  canonicalTarget: string,
  rawGlob: string,
  options: { home?: string; workspace?: string } = {},
): boolean {
  const normGlob = normalizeGlobPattern(rawGlob, options);
  const compiled = compileGlobRegex(normGlob);
  if (!compiled) return false;
  const target = process.platform === "win32" ? canonicalTarget.toLowerCase() : canonicalTarget;
  return compiled.test(target);
}

function isPureWildcardSegment(segment: string): boolean {
  return segment.length > 0 && /^[*?]+$/.test(segment);
}

function isBlanketLeafWildcardSegment(segment: string): boolean {
  if (isPureWildcardSegment(segment) || /^[*?]*(?:\.[*?]+)+$/.test(segment)) {
    return true;
  }
  if (/^\{[^{}]+\}$/.test(segment)) {
    const inner = segment
      .slice(1, -1)
      .split(",")
      .map((s) => s.trim());
    return (
      inner.length > 0 &&
      inner.some((alt) => isPureWildcardSegment(alt) || /^[*?]*(?:\.[*?]+)+$/.test(alt))
    );
  }
  return false;
}

function areAllBlanketWildcardSegments(segments: readonly string[]): boolean {
  return segments.every((segment) => isBlanketLeafWildcardSegment(segment));
}

function collapseGlobWildcardSegments(pattern: string): string {
  const decoded = decodeFileUriInput(safePercentDecode(pattern)).trim().replace(/\\/g, "/");
  if (!decoded) return "";
  if (
    decoded === "*" ||
    decoded === "**" ||
    decoded === "*.*" ||
    decoded === "mcp:*" ||
    decoded === "plugin:*"
  ) {
    return decoded;
  }
  let prefix = "";
  let rest = decoded;
  const driveMatch = /^([a-zA-Z]:)(.*)$/.exec(rest);
  if (driveMatch) {
    prefix = driveMatch[1] ?? "";
    rest = driveMatch[2] ?? "";
    if (!rest) return prefix;
  } else if (rest.startsWith("~/")) {
    prefix = "~";
    rest = rest.slice(1);
  } else if (rest === "~") {
    return "~";
  }
  const hasLeadingSlash = rest.startsWith("/");
  const rawParts = rest.split("/").filter((part) => part.length > 0 && part !== ".");
  const collapsed: string[] = [];
  for (const rawPart of rawParts) {
    if (
      rawPart === ".." &&
      collapsed.length > 0 &&
      collapsed[collapsed.length - 1] !== ".." &&
      !/[*?[\]{}]/.test(collapsed[collapsed.length - 1] ?? "")
    ) {
      collapsed.pop();
      continue;
    }
    const part = /^\*{2,}$/.test(rawPart) ? "**" : rawPart;
    const prev = collapsed[collapsed.length - 1];
    if (isPureWildcardSegment(part) && prev !== undefined && isPureWildcardSegment(prev)) {
      collapsed[collapsed.length - 1] = "**";
      continue;
    }
    collapsed.push(part);
  }
  const joined = collapsed.join("/");
  if (prefix === "~") {
    return joined ? `~/${joined}` : "~";
  }
  if (prefix) {
    return hasLeadingSlash ? `${prefix}/${joined}` : `${prefix}${joined}`;
  }
  return hasLeadingSlash ? `/${joined}` : joined;
}

function isBlanketWildcardPattern(pattern: string): boolean {
  const collapsed = collapseGlobWildcardSegments(pattern);
  if (!collapsed) return false;
  if (
    collapsed === "*.*" ||
    collapsed === "mcp:*" ||
    collapsed === "plugin:*" ||
    collapsed === "/" ||
    collapsed === "~"
  ) {
    return true;
  }
  let rest = collapsed;
  if (/^[a-zA-Z]:/.test(rest)) {
    rest = rest.slice(2);
    if (!rest || rest === "/") return true;
  } else if (rest.startsWith("~/")) {
    rest = rest.slice(2);
  }
  const parts = rest.split("/").filter(Boolean);
  if (parts.length === 0 || areAllBlanketWildcardSegments(parts)) {
    return true;
  }
  const first = parts[0]?.toLowerCase();
  if (
    (collapsed.startsWith("/") || /^[a-zA-Z]:\//.test(collapsed)) &&
    (first === "users" || first === "home") &&
    areAllBlanketWildcardSegments(parts.slice(1))
  ) {
    return true;
  }
  return false;
}

function isBlanketNormalizedPathGlob(rawGlob: string, normalizedGlob: string, home?: string): boolean {
  if (isBlanketWildcardPattern(rawGlob) || isBlanketWildcardPattern(normalizedGlob)) return true;
  const collapsedNorm = collapseGlobWildcardSegments(normalizedGlob);
  const homeNorm = (home ? canonicalizeAbsPathSync(home) : canonicalizeAbsPathSync(homedir())).replace(
    /(?<!\/)\/+$/,
    "",
  );
  if (homeNorm) {
    if (collapsedNorm === homeNorm) return true;
    const prefix = `${homeNorm}/`;
    const cmpCollapsed = process.platform === "win32" ? collapsedNorm.toLowerCase() : collapsedNorm;
    const cmpPrefix = process.platform === "win32" ? prefix.toLowerCase() : prefix;
    if (cmpCollapsed.startsWith(cmpPrefix)) {
      const tailParts = collapsedNorm.slice(prefix.length).split("/").filter(Boolean);
      if (areAllBlanketWildcardSegments(tailParts)) return true;
    }
  }
  return false;
}

function matchToolScope(grantTools: readonly string[], toolName: string): boolean {
  for (const raw of grantTools) {
    const pattern = raw.trim();
    if (!pattern) continue;
    if (pattern === "*" || pattern === "*.*" || pattern === "plugin:*") continue;
    if (pattern === toolName) return true;
    if (pattern === "mcp:*" && toolName.startsWith("mcp:")) return true;
    if (
      pattern.endsWith(".*") &&
      pattern.length > 2 &&
      toolName.startsWith(pattern.slice(0, -1))
    ) {
      return true;
    }
  }
  return false;
}

function matchMcpScope(mcpPatterns: readonly string[], toolName: string): boolean {
  if (!toolName.startsWith("mcp:")) return true;
  const bare = toolName.slice("mcp:".length);
  for (const raw of mcpPatterns) {
    const pattern = raw.trim();
    if (!pattern) continue;
    if (pattern === "*" || pattern === "*.*" || pattern === "mcp:*") continue;
    if (pattern === toolName || pattern === bare) {
      return true;
    }
    const normalizedPattern = pattern.startsWith("mcp:") ? pattern.slice("mcp:".length) : pattern;
    if (normalizedPattern.endsWith(".*") && normalizedPattern.length > 2) {
      const serverPrefix = normalizedPattern.slice(0, -1); // includes trailing "."
      if (bare.startsWith(serverPrefix)) return true;
    }
  }
  return false;
}

function cloneGrant(grant: CapabilityGrant): CapabilityGrant {
  return {
    ...grant,
    tools: [...grant.tools],
    ...(grant.pathGlobs ? { pathGlobs: [...grant.pathGlobs] } : {}),
    ...(grant.mcpTools ? { mcpTools: [...grant.mcpTools] } : {}),
  };
}

/**
 * In-memory store for task-scoped, time-limited, invocation-capped CapabilityGrants (F6.1).
 *
 * `match()` is strictly read-only so policy checks (`toolVerdict()`) and dry-run previews
 * never consume quota; `consume()` is called only immediately prior to live tool execution.
 */
export class CapabilityGrantStore {
  private readonly grants = new Map<string, CapabilityGrant>();
  private readonly nowFn: () => number;
  private readonly defaultHome: string | undefined;

  constructor(options: CapabilityGrantStoreOptions = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    this.defaultHome = options.home;
  }

  issue(input: IssueCapabilityGrantInput): CapabilityGrant {
    const taskId = input.taskId.trim();
    if (!taskId) {
      throw new Error("CapabilityGrant requires a non-empty taskId.");
    }
    let principal: string | undefined;
    if (input.principal !== undefined) {
      principal = input.principal.trim();
      if (!principal) {
        throw new Error("CapabilityGrant principal cannot be empty when specified.");
      }
    }
    const tools = [...new Set(input.tools.map((t) => t.trim()).filter(Boolean))];
    if (tools.length === 0) {
      throw new Error("CapabilityGrant requires at least one tool.");
    }
    const mcpTools = input.mcpTools?.map((m) => m.trim()).filter(Boolean);
    if (mcpTools) {
      for (const m of mcpTools) {
        if (m === "*" || m === "*.*" || m === "mcp:*") {
          throw new Error(`CapabilityGrant rejects wildcard mcpTools pattern "${m}".`);
        }
      }
    }
    for (const tool of tools) {
      if (tool === "*" || tool === "*.*" || tool === "plugin:*") {
        throw new Error(`CapabilityGrant rejects wildcard tool scope "${tool}".`);
      }
      if (tool === "mcp:*" && (!mcpTools || mcpTools.length === 0)) {
        throw new Error(
          'CapabilityGrant rejects unconstrained "mcp:*" without an explicit mcpTools allowlist.',
        );
      }
      if (tool.includes("*") && tool !== "mcp:*" && (!tool.endsWith(".*") || tool.length <= 2)) {
        throw new Error(`CapabilityGrant rejects wildcard tool pattern "${tool}".`);
      }
    }

    const createdAt = this.nowFn();
    let expiresAt: number;
    if (input.expiresAt !== undefined) {
      if (typeof input.expiresAt !== "number" || !Number.isFinite(input.expiresAt)) {
        throw new Error("CapabilityGrant expiresAt must be a finite number.");
      }
      const delta = input.expiresAt - createdAt;
      if (delta <= 0 || delta > MAX_GRANT_TTL_MS) {
        throw new Error(
          `CapabilityGrant expiresAt must be between 1ms and ${MAX_GRANT_TTL_MS}ms from creation.`,
        );
      }
      expiresAt = input.expiresAt;
    } else if (input.ttlMs !== undefined) {
      if (typeof input.ttlMs !== "number" || !Number.isFinite(input.ttlMs)) {
        throw new Error("CapabilityGrant ttlMs must be a finite number.");
      }
      if (input.ttlMs <= 0 || input.ttlMs > MAX_GRANT_TTL_MS) {
        throw new Error(
          `CapabilityGrant ttlMs must be > 0 and <= ${MAX_GRANT_TTL_MS}ms.`,
        );
      }
      expiresAt = createdAt + input.ttlMs;
    } else {
      expiresAt = createdAt + DEFAULT_TTL_MS;
    }

    let maxInvocations: number;
    if (input.maxInvocations !== undefined) {
      if (typeof input.maxInvocations !== "number" || !Number.isFinite(input.maxInvocations)) {
        throw new Error("CapabilityGrant maxInvocations must be a finite number.");
      }
      const floored = Math.floor(input.maxInvocations);
      if (floored < 1 || floored > MAX_GRANT_INVOCATIONS) {
        throw new Error(
          `CapabilityGrant maxInvocations must be between 1 and ${MAX_GRANT_INVOCATIONS}.`,
        );
      }
      maxInvocations = floored;
    } else {
      maxInvocations = DEFAULT_MAX_INVOCATIONS;
    }

    const home = input.home ?? this.defaultHome;
    const rawGlobs = input.pathGlobs?.map((g) => g.trim()).filter(Boolean);
    if (tools.some((t) => PATH_BEARING_GRANT_TOOLS.has(t))) {
      if (!rawGlobs || rawGlobs.length === 0) {
        throw new Error(
          "CapabilityGrant requires non-empty pathGlobs for path-bearing tools.",
        );
      }
    }
    const hasWriteTool = tools.some(isWriteCapableGrantTool);
    if (hasWriteTool && rawGlobs) {
      for (const rawGlob of rawGlobs) {
        if (
          isStartupPersistencePath(rawGlob) ||
          globOverlapsStartupPersistence(rawGlob, { home, workspace: input.workspace })
        ) {
          throw new Error(
            "CapabilityGrant cannot authorize write access targeting startup or autostart folders.",
          );
        }
      }
    }
    if (rawGlobs) {
      for (const rawGlob of rawGlobs) {
        if (isBlanketWildcardPattern(rawGlob)) {
          throw new Error(`CapabilityGrant rejects blanket wildcard pathGlob "${rawGlob}".`);
        }
      }
    }
    const pathGlobs = rawGlobs?.map((g) =>
      normalizeGlobPattern(g, { home, workspace: input.workspace }),
    );
    if (hasWriteTool && pathGlobs) {
      for (const normGlob of pathGlobs) {
        if (
          isStartupPersistencePath(normGlob) ||
          globOverlapsStartupPersistence(normGlob, { home, workspace: input.workspace })
        ) {
          throw new Error(
            "CapabilityGrant cannot authorize write access targeting startup or autostart folders.",
          );
        }
      }
    }
    if (rawGlobs && pathGlobs) {
      for (let idx = 0; idx < pathGlobs.length; idx += 1) {
        const normGlob = pathGlobs[idx] ?? "";
        const rawGlob = rawGlobs[idx] ?? normGlob;
        if (isBlanketNormalizedPathGlob(rawGlob, normGlob, home)) {
          throw new Error(`CapabilityGrant rejects blanket wildcard pathGlob "${rawGlob}".`);
        }
      }
    }

    const grant: CapabilityGrant = {
      grantId: `grant-${randomUUID()}`,
      taskId,
      ...(principal ? { principal } : {}),
      tools,
      ...(pathGlobs && pathGlobs.length > 0 ? { pathGlobs } : {}),
      ...(mcpTools && mcpTools.length > 0 ? { mcpTools } : {}),
      expiresAt,
      maxInvocations,
      remainingInvocations: maxInvocations,
      revoked: false,
      createdAt,
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      ...(input.allowUnderReadOutsideText === true ? { allowUnderReadOutsideText: true } : {}),
    };
    this.grants.set(grant.grantId, grant);
    return cloneGrant(grant);
  }

  get(grantId: string): CapabilityGrant | null {
    const found = this.grants.get(grantId);
    return found ? cloneGrant(found) : null;
  }

  private isGrantActive(grant: CapabilityGrant, now: number): boolean {
    return !grant.revoked && now < grant.expiresAt && grant.remainingInvocations > 0;
  }

  /**
   * Read-only lookup: returns the first active grant matching `query`, or `null`.
   * Does NOT decrement `remainingInvocations`.
   */
  match(query: CapabilityGrantQuery, now = query.now ?? this.nowFn()): CapabilityGrant | null {
    const taskId = query.taskId.trim();
    if (!taskId) return null;
    if (isCodeRunTestsToolName(query.toolName)) return null;
    const home = query.home ?? this.defaultHome;
    if (isWriteCapableGrantTool(query.toolName) && query.paths && query.paths.length > 0) {
      const touchesStartup = (target: string): boolean => {
        if (isStartupPersistencePath(target)) return true;
        const canonicalTarget = canonicalizeGrantPathSync(target, {
          home,
          workspace: query.workspace,
        });
        return isStartupPersistencePath(canonicalTarget);
      };
      for (const raw of query.paths) {
        if (touchesStartup(raw)) return null;
        for (const chainTarget of extractCompositePathChainTargets(raw)) {
          if (touchesStartup(chainTarget)) return null;
        }
      }
    }

    const queryPrincipal = query.principal?.trim() || undefined;
    for (const grant of this.grants.values()) {
      if (grant.taskId !== taskId) continue;
      if (grant.principal) {
        if (!queryPrincipal || grant.principal !== queryPrincipal) continue;
      } else if (query.requirePrincipalMatch) {
        continue;
      }
      if (!this.isGrantActive(grant, now)) continue;
      if (query.readOutsideText === true && grant.allowUnderReadOutsideText !== true) continue;
      if (!matchToolScope(grant.tools, query.toolName)) continue;

      if (query.toolName.startsWith("mcp:") && grant.mcpTools && grant.mcpTools.length > 0) {
        if (!matchMcpScope(grant.mcpTools, query.toolName)) continue;
      }

      const pathGlobs = grant.pathGlobs;
      if (PATH_BEARING_GRANT_TOOLS.has(query.toolName) && (!pathGlobs || pathGlobs.length === 0)) {
        continue;
      }
      if (pathGlobs && pathGlobs.length > 0) {
        const rawPaths = query.paths ?? [];
        if (query.requiresPathMatch && rawPaths.length === 0) continue;
        if (rawPaths.length > 0) {
          const matchesTarget = (target: string): boolean => {
            const canonicalTarget = canonicalizeGrantPathSync(target, {
              home,
              workspace: query.workspace,
            });
            return pathGlobs.some((glob) =>
              matchNormalizedGlob(canonicalTarget, glob, { home, workspace: query.workspace }),
            );
          };
          const allMatch = rawPaths.every((raw) => {
            if (!matchesTarget(raw)) return false;
            for (const target of extractCompositePathChainTargets(raw)) {
              if (!matchesTarget(target)) return false;
            }
            return true;
          });
          if (!allMatch) continue;
        }
      }

      return cloneGrant(grant);
    }

    return null;
  }

  /**
   * Atomically verifies `grantId` is still active and decrements `remainingInvocations`.
   * Fails closed (returns `false`) if revoked, expired, or exhausted.
   */
  consume(grantId: string, now = this.nowFn()): boolean {
    const grant = this.grants.get(grantId);
    if (!grant) return false;
    if (!this.isGrantActive(grant, now)) return false;
    grant.remainingInvocations -= 1;
    if (grant.remainingInvocations < 0) {
      grant.remainingInvocations = 0;
      return false;
    }
    return true;
  }

  revokeGrant(grantId: string, principal?: string): boolean {
    const grant = this.grants.get(grantId);
    if (!grant || grant.revoked) return false;
    if (principal !== undefined && grant.principal && grant.principal !== principal.trim()) {
      return false;
    }
    grant.revoked = true;
    return true;
  }

  revokeTask(taskId: string, principal?: string): number {
    const target = taskId.trim();
    if (!target) return 0;
    let count = 0;
    for (const grant of this.grants.values()) {
      if (grant.taskId === target && !grant.revoked) {
        if (principal !== undefined && grant.principal && grant.principal !== principal.trim()) {
          continue;
        }
        grant.revoked = true;
        count += 1;
      }
    }
    return count;
  }

  pruneExpired(now = this.nowFn()): number {
    let removed = 0;
    for (const [id, grant] of this.grants.entries()) {
      if (grant.revoked || now >= grant.expiresAt || grant.remainingInvocations <= 0) {
        this.grants.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  listActive(taskId?: string, now = this.nowFn()): CapabilityGrant[] {
    const filterTask = taskId?.trim();
    const active: CapabilityGrant[] = [];
    for (const grant of this.grants.values()) {
      if (filterTask && grant.taskId !== filterTask) continue;
      if (this.isGrantActive(grant, now)) {
        active.push(cloneGrant(grant));
      }
    }
    return active;
  }
}
