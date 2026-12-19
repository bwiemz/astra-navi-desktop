import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, parse, posix, resolve, sep } from "node:path";
import { z } from "zod";
import { writeFileDurablySync } from "./durableFile.ts";
import { readFileNoFollowSync, type EncryptedStore } from "./encryptedStore.ts";
import {
  CANONICAL_BANKING_DOMAINS,
  CANONICAL_LOCKED_SECRET_DIR_GLOBS,
  CANONICAL_LOCKED_SECRET_FILE_GLOBS,
  CANONICAL_PRIVATE_APPS,
  CANONICAL_PRIVATE_WINDOW_TITLE_PATTERNS,
  isBankingHostname,
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
  normalizeFileUriCandidate,
  normalizeLeadingEncodedUrlPrefix,
} from "./privacyDefaults.ts";
import { assertDataDirWritable } from "./dataDirFreeze.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "./sealedSince.ts";
import { decodeFileUriInput, expandWindowsEnvPathPrefix, safePercentDecode } from "./riskRules.ts";
import { memoInPathCheckScope, PureStringMemo } from "./pathCheckMemo.ts";
import { nameOnAnotherMachineSync } from "./pathIdentity.ts";

export interface ExclusionRule {
  id: string;
  apps: string[];
  urls: string[];
  paths: string[];
  titles?: string[];
  reason?: string;
  locked: boolean;
  createdAt: string;
}

export interface ExclusionRuleInput {
  id?: string;
  apps?: readonly string[];
  urls?: readonly string[];
  paths?: readonly string[];
  titles?: readonly string[];
  reason?: string;
}

export interface ExclusionTarget {
  app?: string;
  url?: string;
  path?: string;
  title?: string;
}

export interface ExclusionPolicyOptions {
  apps?: readonly string[];
  urls?: readonly string[];
  paths?: readonly string[];
  rules?: readonly ExclusionRuleInput[];
  home?: string;
  workspace?: string;
  dataDir?: string;
  /**
   * Seals the user's own rules as `exclusions.enc` (the daemon always gives one). Without it
   * (her test rigs) they stay a plain `exclusions.json`.
   */
  encryptedStore?: EncryptedStore | null;
  caseInsensitivePaths?: boolean;
}

/** The user's own rules, sealed; top-level in the data folder so key rotation re-seals it. */
export const EXCLUSIONS_FILE = "exclusions.enc";
/** Where versions before this one kept them, readable. Moved in once, then deleted. */
const LEGACY_EXCLUSIONS_FILE = "exclusions.json";

const PersistedRuleSchema = z.object({
  id: z.string().min(1).max(120),
  apps: z.array(z.string()).default([]),
  urls: z.array(z.string()).default([]),
  paths: z.array(z.string()).default([]),
  reason: z.string().max(240).optional(),
  createdAt: z.string(),
});

const PersistedExclusionsSchema = z.object({
  version: z.literal(1),
  rules: z.array(PersistedRuleSchema),
});

export const LOCKED_DEFAULT_EXCLUSION_RULES: readonly ExclusionRule[] = [
  {
    id: "locked-default-secret-dirs",
    apps: [],
    urls: [],
    paths: [...CANONICAL_LOCKED_SECRET_DIR_GLOBS],
    reason: "OS and user credential directories are permanently excluded.",
    locked: true,
    createdAt: "1970-01-01T00:00:00.000Z",
  },
  {
    id: "locked-default-secret-files",
    apps: [],
    urls: [],
    paths: [...CANONICAL_LOCKED_SECRET_FILE_GLOBS],
    reason: "Private keys, certificates, keychains, and .env files are permanently excluded.",
    locked: true,
    createdAt: "1970-01-01T00:00:00.000Z",
  },
  {
    id: "locked-default-password-managers",
    apps: [...CANONICAL_PRIVATE_APPS],
    urls: [],
    paths: [],
    reason: "Password managers and system secret prompts are permanently excluded.",
    locked: true,
    createdAt: "1970-01-01T00:00:00.000Z",
  },
  {
    id: "locked-default-private-windows",
    apps: [],
    urls: [],
    paths: [],
    titles: [...CANONICAL_PRIVATE_WINDOW_TITLE_PATTERNS],
    reason: "Private and incognito browser windows are permanently excluded.",
    locked: true,
    createdAt: "1970-01-01T00:00:00.000Z",
  },
  {
    id: "locked-default-banking-sites",
    apps: [],
    urls: [...CANONICAL_BANKING_DOMAINS],
    paths: [],
    reason: "Banking and financial sites are permanently excluded.",
    locked: true,
    createdAt: "1970-01-01T00:00:00.000Z",
  },
];

const LOCKED_RULE_IDS = new Set(LOCKED_DEFAULT_EXCLUSION_RULES.map((r) => r.id));

const CATCH_ALL_PATH_PATTERNS = new Set([
  "*",
  "**",
  "**/*",
  "/",
  "/**",
  "/*",
  "~",
  "~/",
  "~/*",
  "~/**",
]);

const CATCH_ALL_URL_PATTERNS = new Set([
  "*",
  "**",
  "*://*",
  "*://*/*",
  "http://",
  "https://",
  "http://*",
  "https://*",
  "http://*/*",
  "https://*/*",
]);

function validateAppPattern(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("ExclusionPolicy app pattern cannot be empty.");
  }
  if (trimmed === "*" || trimmed === "**" || trimmed === "*.*") {
    throw new Error(`Refused catch-all app exclusion pattern "${raw}".`);
  }
  return trimmed;
}

function collapseTrailingGlobs(p: string): string {
  let prev = p;
  for (;;) {
    const next = prev
      .replace(/(?:\/\*\*){2,}$/, "/**")
      .replace(/(?:\/\*){2,}$/, "/*")
      .replace(/\/\*\/\*\*$/, "/**")
      .replace(/\/\*\*\/\*$/, "/**");
    if (next === prev) return next;
    prev = next;
  }
}

const FILE_URI_PREFIX_RE =
  /^file:(?:\/\/|[\\/]|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i;

function decodeFileUrlInput(raw: string): string {
  const trimmed = raw.trim();
  const normalizedFileUri = normalizeFileUriCandidate(trimmed);
  const base = normalizedFileUri ?? trimmed;
  const uriDecoded = decodeFileUriInput(base);
  let decoded = safePercentDecode(uriDecoded);
  const reDecoded = decodeFileUriInput(decoded);
  if (reDecoded !== decoded) {
    decoded = safePercentDecode(reDecoded);
  }
  if (
    normalizedFileUri !== null ||
    uriDecoded !== base ||
    reDecoded !== decoded ||
    FILE_URI_PREFIX_RE.test(decoded)
  ) {
    const slashNorm = decoded.replace(/\\/g, "/");
    if (/^\/+~(?:\/|$)/.test(slashNorm)) {
      decoded = slashNorm.replace(/^\/+(?=~(?:\/|$))/, "");
    } else if (/^~(?:\/|$)/.test(slashNorm)) {
      decoded = slashNorm;
    } else if (process.platform !== "win32" && /^\/?[A-Za-z]:~(?:\/|$)/.test(slashNorm)) {
      decoded = slashNorm.replace(/^\/?[A-Za-z]:(?=~(?:\/|$))/, "");
    }
  }
  return decoded;
}

function validatePathPattern(raw: string, home: string, workspace = home): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("ExclusionPolicy path pattern cannot be empty.");
  }
  if (/^file:\/\//i.test(trimmed) && !/^file:\/\/(?:\/|localhost\/|~(?:[\\/]|$))/i.test(trimmed)) {
    throw new Error(`Refused invalid file:// exclusion pattern "${raw}".`);
  }
  const decoded = decodeFileUrlInput(trimmed).trim();
  if (!decoded) {
    throw new Error("ExclusionPolicy path pattern cannot be empty.");
  }
  const rawSlashes = decoded.replace(/\\/g, "/").replace(/\/+/g, "/");
  let slashNorm = posix.normalize(rawSlashes).replace(/(?<!\/)\/+$/, "") || "/";
  if (rawSlashes.startsWith("**/")) {
    const restNorm = posix
      .normalize(rawSlashes.slice(3))
      .replace(/^(\.\.\/)+/, "")
      .replace(/(?<!\/)\/+$/, "");
    slashNorm = restNorm && restNorm !== "." && restNorm !== ".." ? `**/${restNorm}` : "**";
  }
  const collapsedGlob = collapseTrailingGlobs(slashNorm);
  const wildcardOnlyAfterPrefix =
    /^[*/]+$/.test(slashNorm) || /^~\/[*/]+$/.test(slashNorm) || /^\/[*/]+$/.test(slashNorm);
  if (
    CATCH_ALL_PATH_PATTERNS.has(trimmed) ||
    CATCH_ALL_PATH_PATTERNS.has(slashNorm) ||
    CATCH_ALL_PATH_PATTERNS.has(collapsedGlob) ||
    wildcardOnlyAfterPrefix
  ) {
    throw new Error(`Refused catch-all or root path exclusion pattern "${raw}".`);
  }
  const normHome = posix.normalize(home.replace(/\\/g, "/").replace(/\/+/g, "/")).replace(/(?<!\/)\/+$/, "");
  const normWorkspace = posix
    .normalize(workspace.replace(/\\/g, "/").replace(/\/+/g, "/"))
    .replace(/(?<!\/)\/+$/, "");
  const homeCandidates = [slashNorm];
  if (normHome && (rawSlashes === "~" || rawSlashes.startsWith("~/"))) {
    const sub = rawSlashes === "~" ? "" : rawSlashes.slice(2);
    const expanded = posix.normalize(`${normHome}/${sub}`).replace(/(?<!\/)\/+$/, "") || "/";
    homeCandidates.push(expanded);
  } else if (
    normWorkspace &&
    !rawSlashes.startsWith("/") &&
    !rawSlashes.startsWith("**/") &&
    !/^[a-zA-Z]:\//.test(rawSlashes)
  ) {
    const expanded = posix.normalize(`${normWorkspace}/${rawSlashes}`).replace(/(?<!\/)\/+$/, "") || "/";
    homeCandidates.push(expanded);
  }
  for (const candidate of homeCandidates) {
    const candidateCollapsed = collapseTrailingGlobs(candidate);
    if (
      CATCH_ALL_PATH_PATTERNS.has(candidate) ||
      CATCH_ALL_PATH_PATTERNS.has(candidateCollapsed) ||
      /^[*/]+$/.test(candidate) ||
      /^\/[*/]+$/.test(candidate)
    ) {
      throw new Error(`Refused catch-all or root path exclusion pattern "${raw}".`);
    }
    const matchesWholeDir = (dir: string): boolean =>
      Boolean(dir) &&
      (candidateCollapsed === dir ||
        candidateCollapsed === `${dir}/*` ||
        candidateCollapsed === `${dir}/**` ||
        (candidate.startsWith(`${dir}/`) && /^[*/]+$/.test(candidate.slice(dir.length + 1))) ||
        (candidateCollapsed.endsWith("/**") &&
          candidateCollapsed.length > 3 &&
          dir.startsWith(`${candidateCollapsed.slice(0, -3)}/`)));
    if (matchesWholeDir(normHome)) {
      throw new Error(`Refused overly broad home exclusion pattern "${raw}".`);
    }
    if (matchesWholeDir(normWorkspace)) {
      throw new Error(`Refused overly broad workspace exclusion pattern "${raw}".`);
    }
  }
  return trimmed;
}

function validateUrlPattern(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("ExclusionPolicy URL pattern cannot be empty.");
  }
  const lower = trimmed.toLowerCase();
  if (CATCH_ALL_URL_PATTERNS.has(lower)) {
    throw new Error(`Refused catch-all URL exclusion pattern "${raw}".`);
  }
  return trimmed;
}

function decodeAndNormalizePathInput(rawPath: string, home: string): string {
  const val = decodeFileUrlInput(rawPath);
  let slashNorm = expandWindowsEnvPathPrefix(val)
    .replace(/\\/g, "/")
    .replace(/^\/([a-zA-Z]:\/)/, "$1")
    .replace(/^\/+(?=~(?:\/|$))/, "");
  if (process.platform !== "win32") {
    slashNorm = slashNorm.replace(/^[a-zA-Z]:(?=~(?:\/|$))/, "");
  }
  if (slashNorm === "~") return home;
  if (slashNorm.startsWith("~/")) return join(home, slashNorm.slice(2));
  return slashNorm;
}

/** Where `rawPath` really is, symlinks followed; one walk per path in a batch of checks. */
function canonicalSync(
  rawPath: string,
  home: string,
  workspace: string,
): { logical: string; real: string } {
  const found = memoInPathCheckScope(
    "exclusion-canonical",
    `${home}\0${workspace}\0${rawPath}`,
    () => walkCanonicalSync(rawPath, home, workspace),
  );
  return { ...found };
}

function walkCanonicalSync(
  rawPath: string,
  home: string,
  workspace: string,
): { logical: string; real: string } {
  const expanded = decodeAndNormalizePathInput(rawPath, home);
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(workspace, expanded);
  const rawAbs = isAbsolute(expanded) ? expanded : join(workspace, expanded);
  // On another machine, or led there by a link: never looked up (Windows would offer that
  // machine the account's sign-in), and compared by its name. See `isNetworkPath`.
  const remote = nameOnAnotherMachineSync(rawAbs);
  if (remote !== null) {
    return { logical: abs, real: sep === "\\" ? remote.replace(/\//g, "\\") : remote };
  }
  if (existsSync(rawAbs)) {
    try {
      return { logical: abs, real: realpathSync.native(rawAbs) };
    } catch {
      // Fall through to top-down walk if rawAbs disappeared or raised EACCES/ELOOP.
    }
  }
  const clean = rawAbs.replace(/\\/g, "/");
  let currentRoot = (parse(clean).root || "/").replace(/\\/g, "/");
  let currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
  const buildPath = (segs: readonly string[]): string => {
    const joined = segs.length === 0 ? currentRoot : `${currentRootPrefix}${segs.join("/")}`;
    return sep === "\\" ? joined.replace(/\//g, "\\") : joined;
  };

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
        return { logical: abs, real: candidate };
      }
      let rawTarget: string;
      try {
        rawTarget = readlinkSync(candidate);
      } catch {
        return { logical: abs, real: candidate };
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

  return { logical: abs, real: buildPath(resolvedSegs) };
}

function normalizePosix(p: string, caseInsensitive: boolean): string {
  const s = p.replace(/\\/g, "/").split(sep).join("/").replace(/(?<!\/)\/+$/, "") || "/";
  return caseInsensitive ? s.toLowerCase() : s;
}

function realizeGlobPrefix(rawGlob: string, home: string, workspace: string): string | null {
  const expanded = decodeAndNormalizePathInput(rawGlob, home);
  const slashNorm = expanded.replace(/\\/g, "/").split(sep).join("/");
  if (slashNorm.startsWith("**/")) return null;
  const wildcardIdx = slashNorm.search(/[*?[]/);
  const staticPart = wildcardIdx === -1 ? slashNorm : slashNorm.slice(0, wildcardIdx);
  const tailPart = wildcardIdx === -1 ? "" : slashNorm.slice(wildcardIdx);
  const dirPrefix =
    wildcardIdx === -1
      ? staticPart
      : staticPart.endsWith("/")
        ? staticPart.slice(0, -1) || "/"
        : staticPart.slice(0, staticPart.lastIndexOf("/"));
  if (!dirPrefix) return null;
  const { logical, real } = canonicalSync(dirPrefix, home, workspace);
  const normLog = logical.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
  const normReal = real.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
  if (normLog === normReal) return null;
  const remainderAfterPrefix =
    wildcardIdx === -1 ? "" : staticPart.slice(dirPrefix === "/" ? 0 : dirPrefix.length);
  const joinedPrefix = normReal === "/" ? "" : normReal;
  const suffix = `${remainderAfterPrefix}${tailPart}`;
  if (!suffix) return normReal;
  return suffix.startsWith("/") ? `${joinedPrefix}${suffix}` : `${joinedPrefix}/${suffix}`;
}

function globToRegExp(
  rawGlob: string,
  home: string,
  workspace: string,
  caseInsensitive: boolean,
): RegExp {
  const expanded = decodeAndNormalizePathInput(rawGlob, home);
  let pattern = expanded.replace(/\\/g, "/").split(sep).join("/");
  if (pattern.startsWith("**/")) {
    const rest = posix
      .normalize(pattern.slice(3))
      .replace(/^(\.\.\/)+/, "")
      .replace(/(?<!\/)\/+$/, "");
    pattern = rest && rest !== "." && rest !== ".." ? `**/${rest}` : "**";
  } else {
    if (!pattern.startsWith("/") && !/^[a-zA-Z]:\//.test(pattern)) {
      const normWorkspace = posix
        .normalize(workspace.replace(/\\/g, "/").split(sep).join("/"))
        .replace(/(?<!\/)\/+$/, "");
      pattern = `${normWorkspace}/${pattern}`;
    }
    pattern = posix.normalize(pattern).replace(/(?<!\/)\/+$/, "") || "/";
  }
  if (caseInsensitive) {
    pattern = pattern.toLowerCase();
  }
  const trailingGlobStar = pattern.endsWith("/**");
  const core = trailingGlobStar ? pattern.slice(0, -3) : pattern;

  // On Windows a pattern from a root with no drive (`/Ledger/**`, or `~/...` under a home
  // given without one) is on whichever drive is current: it is matched on every drive.
  let regexStr = process.platform === "win32" && /^\/(?!\/)/.test(core) ? "^(?:[A-Za-z]:)?" : "^";
  for (let i = 0; i < core.length; i += 1) {
    const ch = core[i] ?? "";
    const next = core[i + 1] ?? "";
    const afterNext = core[i + 2] ?? "";
    if (ch === "*" && next === "*") {
      if (afterNext === "/") {
        regexStr += "(?:.*/)?";
        i += 2;
      } else {
        regexStr += ".*";
        i += 1;
      }
      continue;
    }
    if (ch === "*") {
      regexStr += "[^/]*";
      continue;
    }
    if (ch === "?") {
      regexStr += "[^/]";
      continue;
    }
    if (".+^${}()|[]\\".includes(ch)) {
      regexStr += `\\${ch}`;
      continue;
    }
    regexStr += ch;
  }
  if (trailingGlobStar) {
    regexStr += "(?:/.*)?$";
  } else {
    regexStr += "$";
  }
  return new RegExp(regexStr);
}

function urlGlobToRegExp(rawGlob: string): RegExp {
  const clean = rawGlob.trim().toLowerCase().replace(/(?<!\/)\/+$/, "");
  // Allow `https://host/*` to match `https://host`, `https://host/foo`, `https://host/foo/bar`.
  const wildcardTail = clean.endsWith("/*");
  const core = wildcardTail ? clean.slice(0, -2) : clean;
  const schemeIdx = clean.indexOf("://");
  const schemePrefixLen = schemeIdx >= 0 ? schemeIdx + 3 : 0;
  const restAfterScheme = clean.slice(schemePrefixLen);
  const delimOffset = restAfterScheme.search(/[/?#]/);
  const authorityEnd = delimOffset >= 0 ? schemePrefixLen + delimOffset : clean.length;
  let regexStr = "^";
  for (let i = 0; i < core.length; i += 1) {
    const ch = core[i] ?? "";
    if (ch === "*") {
      regexStr += i < authorityEnd ? "[^/?#]*" : ".*";
    } else if (".+^${}()|[]\\?".includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  if (wildcardTail) {
    regexStr += "(?:/.*)?$";
  } else {
    regexStr += "$";
  }
  return new RegExp(regexStr);
}

function cloneRule(rule: ExclusionRule): ExclusionRule {
  return {
    id: rule.id,
    apps: [...rule.apps],
    urls: [...rule.urls],
    paths: [...rule.paths],
    ...(rule.titles && rule.titles.length > 0 ? { titles: [...rule.titles] } : {}),
    ...(rule.reason !== undefined ? { reason: rule.reason } : {}),
    locked: rule.locked,
    createdAt: rule.createdAt,
  };
}

/**
 * `text` without the run of `char` at its end. For text that came in from outside, in place of
 * `replace(/(?<!\.)\.+$/, "")`: that expression is tried from each character of a run that does not
 * reach the end, so it costs the square of the run (4000 dots in a host took 16 times as long as
 * 1000).
 */
function trimTrailing(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

const TRAILING_REF_PUNCTUATION = new Set([..."?!|@&#+$*:=^."]);
const TRAILING_REF_LABELS = ["path:", "uri:", "url:"] as const;

/**
 * `ref` without the punctuation and `path:`, `uri:` or `url:` labels (any case) at its end: what
 * `ref.replace(/(?:[.?!|@&#+$*:=^]+|(?:path|uri|url):)+$/i, "")` gives, in linear time. That
 * expression's repetition inside a repetition tries every way of splitting a run of punctuation
 * that does not reach the end, which doubles with each character: 20 dots after a path in a
 * memory's text took 130 ms, and 40 would have held her up for days.
 */
export function stripTrailingRefPunctuation(ref: string): string {
  // The earliest place from which the rest of `ref` is all such pieces, found from the end. A
  // piece is at most 5 characters long, so past 5 places with none there can be no more.
  const reaches = new Uint8Array(ref.length + 1);
  reaches[ref.length] = 1;
  let earliest = ref.length;
  for (let i = ref.length; i > 0 && i >= earliest - 5; i -= 1) {
    if (reaches[i] === 0) continue;
    earliest = i;
    if (TRAILING_REF_PUNCTUATION.has(ref[i - 1] ?? "")) reaches[i - 1] = 1;
    for (const label of TRAILING_REF_LABELS) {
      if (i >= label.length && ref.slice(i - label.length, i).toLowerCase() === label) {
        reaches[i - label.length] = 1;
      }
    }
  }
  if (reaches[0] === 1) earliest = 0;
  return ref.slice(0, earliest);
}

function safePercentDecodeNonWs(raw: string, maxPasses = 64): string {
  let cur = raw;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const next = cur.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      let dec: string;
      try {
        dec = decodeURIComponent(seq);
      } catch {
        dec = seq.replace(/%[0-9A-Fa-f]{2}/g, (one) => {
          try {
            return decodeURIComponent(one);
          } catch {
            return one;
          }
        });
      }
      return dec.replace(/\s/g, (ws) => encodeURIComponent(ws));
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function decodeAtRuns(raw: string): string {
  return raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
    const dec = safePercentDecode(seq);
    if (!dec.includes("@")) return seq;
    try {
      return dec
        .split("@")
        .map((part) => (part ? encodeURIComponent(part) : ""))
        .join("@");
    } catch {
      return seq;
    }
  });
}

const NON_SPACE_URL_SPAN_RE =
  /[^ \f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000"'`()<>[\]{},;]+/g;

function normalizeEncodedUrlPrefixesInText(raw: string): string {
  return raw
    .replace(
      /(^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?:25)*(?:20|09|0a|0d)|%)(https?)(?:%(?:25)*3a|:)(?:[/\\]|%(?:25)*(?:2f|5c)){2,}/gi,
      "$1$2://",
    )
    .replace(
      /(^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?:25)*(?:20|09|0a|0d))((?:(?!file(?::|%(?:25)*3a)|https?(?::|%(?:25)*3a))[A-Za-z0-9+._-]+(?::|%(?:25)*3a))?)((?:[/\\]|%(?:25)*(?:2f|5c)){2,})/gi,
      (match, p1: string, p2: string, slashes: string, offset: number, fullStr: string) => {
        if (/^\\+$/.test(slashes)) return match;
        if (!p2 && p1 === ":" && /(?:^|[^A-Za-z0-9+._-])(?:file|https?):$/i.test(fullStr.slice(0, offset + 1))) {
          return match;
        }
        return `${p1}${p2 ? p2.replace(/%(?:25)*3a$/i, ":") : ""}//`;
      },
    );
}

function expandBracketedIpv6HostForms(bracketHost: string): string[] {
  const lower = bracketHost.trim().toLowerCase();
  const forms = new Set<string>([lower]);
  if (!lower.startsWith("[") || !lower.endsWith("]")) {
    return [...forms];
  }
  try {
    const canon = new URL(`https://${lower}`).hostname.toLowerCase();
    if (canon) {
      forms.add(canon);
      const v4Mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/i.exec(canon);
      if (v4Mapped) {
        const hi = Number.parseInt(v4Mapped[1] ?? "0", 16);
        const lo = Number.parseInt(v4Mapped[2] ?? "0", 16);
        forms.add(
          `[::ffff:${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}]`,
        );
      }
    }
  } catch {
    // Keep literal bracketed host if WHATWG URL rejects it (e.g., wildcard patterns).
  }
  return [...forms];
}

function expandUrlPatternIpv6Hosts(rawPat: string): string[] {
  const trimmed = rawPat.trim();
  const m =
    /^([a-z*][a-z0-9+.-]*:\/\/)?([^/?#\\@]*@)?(\[[0-9a-f:.]+\])((?::(?:\d+|\*))?(?:[/?#].*)?)$/i.exec(
      trimmed,
    );
  if (!m) return [trimmed];
  const scheme = m[1] ?? "";
  const userinfo = m[2] ?? "";
  const bracketHost = m[3] ?? "";
  const rest = m[4] ?? "";
  return expandBracketedIpv6HostForms(bracketHost).map(
    (h) => `${scheme}${userinfo}${h}${rest}`,
  );
}

const PROTOCOL_RELATIVE_URL_RE =
  /^\/\/(?:[^\s/?#\\"'`()<>[\]{},;]*(?:@|%(?:25)*40))?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.?|localhost\.?|\[[0-9a-f.]*:[0-9a-f:.]*\])(?::\d+)?(?:[/\\?#]|%(?:25)*(?:2f|5c|3f|23)|$)/i;

/**
 * Extracts a normalized URL (`https://...` or `//host...`) from a ref or labeled ref
 * when its leading encoded slash/scheme prefix decodes to a network/protocol-relative URL,
 * returning `null` for plain filesystem paths and `file:` URIs.
 */
export function extractUrlCandidateFromRef(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  if (normalizeFileUriCandidate(t) !== null) {
    return null;
  }
  const decoded = safePercentDecode(t).trim();
  if (FILE_URI_PREFIX_RE.test(t) || FILE_URI_PREFIX_RE.test(decoded)) {
    return null;
  }
  const candidates = [t, normalizeLeadingEncodedUrlPrefix(t), normalizeEncodedUrlPrefixesInText(t)];
  const decodedNonWs = safePercentDecodeNonWs(t).trim();
  if (decodedNonWs && decodedNonWs !== t) {
    candidates.push(
      decodedNonWs,
      normalizeLeadingEncodedUrlPrefix(decodedNonWs),
      normalizeEncodedUrlPrefixesInText(decodedNonWs),
    );
  }
  if (/[\t\r\n]/.test(t) && !/[ \f\v\u00a0]/.test(t)) {
    const collapsed = t.replace(/[\t\r\n]+/g, "");
    if (
      collapsed &&
      !FILE_URI_PREFIX_RE.test(collapsed) &&
      normalizeFileUriCandidate(collapsed) === null
    ) {
      candidates.push(
        collapsed,
        normalizeLeadingEncodedUrlPrefix(collapsed),
        normalizeEncodedUrlPrefixesInText(collapsed),
      );
    }
  }
  for (const cand of candidates) {
    if (!cand || FILE_URI_PREFIX_RE.test(cand) || normalizeFileUriCandidate(cand) !== null) continue;
    if (/^https?:\/\//i.test(cand) || PROTOCOL_RELATIVE_URL_RE.test(cand)) {
      return cand;
    }
    const strippedLabel = cand.replace(/^(?!file:|https?:)[A-Za-z0-9+._-]+:(?=\/\/)/i, "");
    if (strippedLabel !== cand && PROTOCOL_RELATIVE_URL_RE.test(strippedLabel)) {
      return strippedLabel;
    }
  }
  return null;
}

const WINDOWS_ENV_PATH_PREFIX_RE =
  /^(?:%(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)%|\$(?:env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)|\{env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\}))[\\/]/i;

function isFileOrUrlToken(token: string): "url" | "path" | null {
  const t = token.trim();
  if (!t) return null;
  if (normalizeFileUriCandidate(t) !== null) {
    return "path";
  }
  const tStripped = t.replace(/^(?!file:|https?:)[A-Za-z0-9+._-]+:(?=\/\/)/i, "");
  const prefixNorm = normalizeLeadingEncodedUrlPrefix(t);
  const prefixNormStripped = prefixNorm.replace(/^(?!file:|https?:)[A-Za-z0-9+._-]+:(?=\/\/)/i, "");
  const decoded = safePercentDecode(t).trim();
  const decodedNonWs = safePercentDecodeNonWs(t).trim();
  const collapsed =
    /[\t\r\n]/.test(t) && !/[ \f\v\u00a0]/.test(t) ? t.replace(/[\t\r\n]+/g, "") : "";
  const collapsedPrefixNorm = collapsed ? normalizeLeadingEncodedUrlPrefix(collapsed) : "";
  if (
    (collapsed && normalizeFileUriCandidate(collapsed) !== null) ||
    (collapsedPrefixNorm && normalizeFileUriCandidate(collapsedPrefixNorm) !== null) ||
    normalizeFileUriCandidate(prefixNorm) !== null
  ) {
    return "path";
  }
  if (
    /^https?:\/\//i.test(t) ||
    PROTOCOL_RELATIVE_URL_RE.test(t) ||
    PROTOCOL_RELATIVE_URL_RE.test(tStripped) ||
    (prefixNorm !== t &&
      (/^https?:\/\//i.test(prefixNorm) ||
        PROTOCOL_RELATIVE_URL_RE.test(prefixNorm) ||
        PROTOCOL_RELATIVE_URL_RE.test(prefixNormStripped))) ||
    (decoded !== t && (/^https?:\/\//i.test(decoded) || PROTOCOL_RELATIVE_URL_RE.test(decoded))) ||
    (decodedNonWs !== t &&
      decodedNonWs !== decoded &&
      (/^https?:\/\//i.test(decodedNonWs) || PROTOCOL_RELATIVE_URL_RE.test(decodedNonWs))) ||
    (collapsed &&
      !FILE_URI_PREFIX_RE.test(collapsed) &&
      (/^https?:\/\//i.test(collapsed) ||
        PROTOCOL_RELATIVE_URL_RE.test(collapsed) ||
        /^https?:\/\//i.test(collapsedPrefixNorm) ||
        PROTOCOL_RELATIVE_URL_RE.test(collapsedPrefixNorm)))
  ) {
    return "url";
  }
  if (
    FILE_URI_PREFIX_RE.test(t) ||
    FILE_URI_PREFIX_RE.test(decoded) ||
    WINDOWS_ENV_PATH_PREFIX_RE.test(t) ||
    (decoded !== t && WINDOWS_ENV_PATH_PREFIX_RE.test(decoded)) ||
    t.startsWith("/") ||
    t === "~" ||
    t.startsWith("~/") ||
    t.startsWith("~\\") ||
    /^[a-zA-Z]:(?:[\\/]|~(?:[\\/]|$)|[^/\s:]*[\\/.])/.test(t)
  ) {
    return "path";
  }
  return null;
}

const DOMAIN_CANDIDATE_RE =
  /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\]|(?:^|[\s"'`(=;,[\]{}<>|@&!?#+$*^\\]|(?:url|uri):)\/\/)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.?(?::\d+)?(?:[/\\][^\s"'`()<>[\]{},;]*)?)(?=$|[\s"'`()<>[\]{},;?#&!@\\])/gi;

interface DomainCandidateMatch {
  candidate: string;
  line: string;
  candStart: number;
  candEnd: number;
}

function isEmailAddressDomainMatch(
  line: string,
  candStart: number,
  candidate: string,
): boolean {
  if (candStart <= 0 || line[candStart - 1] !== "@") return false;
  // Email address domains never contain URL path segments or backslashes.
  if (/[/:\\]/.test(candidate)) return false;
  let localStart = candStart - 1;
  while (localStart > 0 && /[A-Za-z0-9._%+-]/.test(line[localStart - 1] ?? "")) {
    localStart -= 1;
  }
  if (localStart === candStart - 1) return false;
  if (localStart === 0) return true;
  const prevChar = line[localStart - 1] ?? "";
  if (/[\s"'`()<>[\]{},;|&=?!#*]/.test(prevChar)) return true;
  if (prevChar === ":" && /(?:^|[\s"'`()<>[\]{},;|])mailto:$/i.test(line.slice(0, localStart))) {
    return true;
  }
  return false;
}

function isUrlUserinfoDomainMatch(
  line: string,
  candStart: number,
  candEnd: number,
): boolean {
  if (candEnd >= line.length || line[candEnd] !== "@") return false;
  let tokenStart = candStart;
  while (tokenStart > 0 && !/[\s"'`()<>[\]{},;|]/.test(line[tokenStart - 1] ?? "")) {
    tokenStart -= 1;
  }
  const tokenPrefix = line.slice(tokenStart, candStart);
  return /^(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s"'`()<>[\]{},;@]*$/i.test(tokenPrefix);
}

function scanDomainCandidateMatches(text: string): DomainCandidateMatch[] {
  const out: DomainCandidateMatch[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    DOMAIN_CANDIDATE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = DOMAIN_CANDIDATE_RE.exec(line)) !== null) {
      const rawCand = m[1] ?? "";
      const candidate = rawCand.trim().replace(/\\/g, "/");
      if (candidate) {
        const candEnd = m.index + m[0].length;
        const candStart = candEnd - rawCand.length;
        out.push({ candidate, line, candStart, candEnd });
      }
      // Step back 1 char so adjacent delimited tokens (e.g. `@host1,@host2`) are all scanned.
      if (DOMAIN_CANDIDATE_RE.lastIndex > 0) {
        DOMAIN_CANDIDATE_RE.lastIndex -= 1;
      }
    }
  }
  return out;
}

export function extractDomainCandidates(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const { candidate, line, candStart, candEnd } of scanDomainCandidateMatches(text)) {
    if (isUrlUserinfoDomainMatch(line, candStart, candEnd)) continue;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  }
  return out;
}

export interface MemoryRefTarget {
  ref: string;
  isUrlField: boolean;
  skipPathGlobs?: boolean;
}

// Both are functions of their text alone, asked again for the same text on every check of a
// memory (each search, each listing): what they found is kept for the most recent texts.
const crossSlashVariantsMemo = new PureStringMemo<readonly string[]>(2048, 4096);
const memoryPathRefsMemo = new PureStringMemo<readonly MemoryRefTarget[]>(2048, 4096);

export function getCrossSlashAtPlusVariants(rawPath: string): string[] {
  return [...crossSlashVariantsMemo.get(rawPath, () => computeCrossSlashAtPlusVariants(rawPath))];
}

function computeCrossSlashAtPlusVariants(rawPath: string): string[] {
  const trimmed = rawPath.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed) || /^[A-Za-z]:$/.test(trimmed)) return [];
  const out = new Set<string>();
  const decoded = decodeFileUrlInput(trimmed).trim();
  for (const base of new Set([trimmed, decoded])) {
    if (!base || /^https?:\/\//i.test(base) || /^[A-Za-z]:$/.test(base)) continue;
    const prefixMatch = /^(file:(?:\/\/(?:localhost)?)?(?:\/?[A-Za-z]:)?|\/?[A-Za-z]:)/i.exec(base);
    const schemeOrDrivePrefix = prefixMatch ? prefixMatch[0] : "";
    const rest = base.slice(schemeOrDrivePrefix.length);
    const strippedRest = rest
      .replace(/[:=#$?&!][\s\S]*$/, "")
      .replace(/(?<![/\\])[@+][\s\S]*$/, "")
      .trim();
    const candidate = `${schemeOrDrivePrefix}${strippedRest}`.trim();
    if (
      candidate &&
      candidate !== base &&
      !/^(?:file:(?:\/\/(?:localhost)?)?|\/?[A-Za-z]:)$/i.test(candidate)
    ) {
      out.add(candidate);
      const punct = stripTrailingRefPunctuation(candidate).trim();
      if (punct && punct !== candidate) {
        out.add(punct);
      }
    }
    for (const extracted of extractMemoryPathRefs({ sourceExcerpt: base })) {
      if (extracted.isUrlField || extracted.skipPathGlobs) continue;
      if (extracted.ref && extracted.ref !== base && extracted.ref !== trimmed) {
        out.add(extracted.ref);
      }
    }
  }
  return [...out];
}

export function extractMemoryPathRefs(
  memory: { tags?: readonly string[]; sourceExcerpt?: string },
): MemoryRefTarget[] {
  const { tags, sourceExcerpt } = memory;
  // Only plain text is remembered; anything else (from untrusted JSON, say) is worked out anew.
  const plain =
    (tags === undefined || (Array.isArray(tags) && tags.every((t) => typeof t === "string"))) &&
    (sourceExcerpt === undefined || typeof sourceExcerpt === "string");
  if (!plain) return computeMemoryPathRefs(memory);
  const key = JSON.stringify([tags ?? null, sourceExcerpt ?? null]);
  return memoryPathRefsMemo
    .get(key, () => computeMemoryPathRefs({ tags, sourceExcerpt }))
    .map((entry) => ({ ...entry }));
}

function computeMemoryPathRefs(memory: {
  tags?: readonly string[];
  sourceExcerpt?: string;
}): MemoryRefTarget[] {
  const refs: MemoryRefTarget[] = [];
  const seen = new Map<string, MemoryRefTarget>();
  const add = (rawRef: string, isUrlField: boolean, skipPathGlobs = false): void => {
    const ref = rawRef.trim();
    if (!ref) return;
    const key = `${isUrlField ? "U" : "P"}:${ref}`;
    const existing = seen.get(key);
    if (existing) {
      if (!skipPathGlobs && existing.skipPathGlobs) {
        delete existing.skipPathGlobs;
      }
      return;
    }
    const entry: MemoryRefTarget = skipPathGlobs
      ? { ref, isUrlField, skipPathGlobs: true }
      : { ref, isUrlField };
    seen.set(key, entry);
    refs.push(entry);
  };
  const addPathVariant = (rawRef: string, skipPathGlobs = false): void => {
    const ref = rawRef.trim();
    if (!ref) return;
    add(ref, false, skipPathGlobs);
    if (/^https?:\/\//i.test(ref) || /^[A-Za-z]:$/.test(ref)) return;
    const nulStripped = ref.replace(/\0[\s\S]*$/, "").trim();
    if (nulStripped && nulStripped !== ref) {
      add(nulStripped, false, skipPathGlobs);
    }
    const baseSet = new Set<string>([ref]);
    if (nulStripped) baseSet.add(nulStripped);
    for (const item of [...baseSet]) {
      const punctStripped = stripTrailingRefPunctuation(item).trim();
      if (punctStripped && punctStripped !== item) {
        add(punctStripped, false, skipPathGlobs);
        baseSet.add(punctStripped);
      }
    }
    for (const base of baseSet) {
      if (/^[A-Za-z]:$/.test(base)) continue;
      const lastSep = Math.max(base.lastIndexOf("/"), base.lastIndexOf("\\"));
      const dirPart = lastSep >= 0 ? base.slice(0, lastSep + 1) : "";
      const tail = lastSep >= 0 ? base.slice(lastSep + 1) : base;
      const tailStripped = tail.replace(/[:=#$?@!+&\0][^/\\]*$/, "").trim();
      if (tailStripped && tailStripped !== tail) {
        const candidate = `${dirPart}${tailStripped}`.trim();
        if (candidate) {
          add(candidate, false, skipPathGlobs);
          const candidatePunct = stripTrailingRefPunctuation(candidate).trim();
          if (candidatePunct && candidatePunct !== candidate) {
            add(candidatePunct, false, skipPathGlobs);
          }
        }
      }
      const prefixMatch = /^(file:(?:\/\/(?:localhost)?)?(?:\/?[A-Za-z]:)?|\/?[A-Za-z]:)/i.exec(base);
      const schemeOrDrivePrefix = prefixMatch ? prefixMatch[0] : "";
      const rest = base.slice(schemeOrDrivePrefix.length);
      const crossSlashRest = rest.replace(/[:=#$?&!][\s\S]*$/, "").trim();
      const crossSlashCandidate = `${schemeOrDrivePrefix}${crossSlashRest}`.trim();
      if (
        crossSlashCandidate &&
        crossSlashCandidate !== base &&
        !/^(?:file:(?:\/\/(?:localhost)?)?|\/?[A-Za-z]:)$/i.test(crossSlashCandidate)
      ) {
        add(crossSlashCandidate, false, skipPathGlobs);
        const crossPunct = stripTrailingRefPunctuation(crossSlashCandidate).trim();
        if (crossPunct && crossPunct !== crossSlashCandidate) {
          add(crossPunct, false, skipPathGlobs);
        }
      }
    }
  };

const CPP_SYSTEM_ROOT_SEGMENT_RE =
  /^\/+(?:etc|proc|sys|dev|var|run|root|home|Users|tmp|private|mnt|opt|srv|usr)(?:\/|$)/i;
const CPP_LEADING_SLASH_SPECIAL_TARGET_RE =
  /^\/+(?:~(?:\/|$)|[A-Za-z]:(?:\/|$|~(?:\/|$))|file:)/i;

function isCppSegmentSplit(leftRaw: string, rightRaw: string): boolean {
  const leftNorm = leftRaw.replace(/\\/g, "/");
  const rightNorm = rightRaw.replace(/\\/g, "/");
  if (!/(?:^|\/|\s)[A-Za-z][A-Za-z0-9_-]*\+\+$/.test(leftNorm)) {
    return false;
  }
  if (!rightNorm.startsWith("/")) return false;
  if (
    CPP_SYSTEM_ROOT_SEGMENT_RE.test(rightNorm) ||
    CPP_LEADING_SLASH_SPECIAL_TARGET_RE.test(rightNorm)
  ) {
    return false;
  }
  const leftTop = /^\/([^/]+)\//.exec(leftNorm)?.[1]?.toLowerCase();
  const rightTop = /^\/+([^/]+)(?:\/|$)/.exec(rightNorm)?.[1]?.toLowerCase();
  const sharesRootSegment = Boolean(leftTop && rightTop && leftTop === rightTop);
  return !sharesRootSegment;
}

  const TEXT_REF_PATTERNS: ReadonlyArray<{ re: RegExp; isUrl: boolean }> = [
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?:25)*(?:20|09|0a|0d)|%(?=https?:\/\/)|url:|uri:)(https?:\/\/(?:[^\s/?#\\"'`()<>[\]{},;]*(?:@|%(?:25)*40))?(?:\[[0-9a-f.]*:[0-9a-f:.]*\][^\s"'`()<>[\]{},;]*|[^\s"'`()<>[\]{},;]+))/gi,
      isUrl: true,
    },
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?:25)*(?:20|09|0a|0d))(?:(?!file:|https?:)[A-Za-z0-9+._-]+:)?(\/\/(?:[^\s/?#\\"'`()<>[\]{},;]*(?:@|%(?:25)*40))?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.?|localhost\.?|\[[0-9a-f.]*:[0-9a-f:.]*\])(?::\d+)?(?:(?:[/\\?#]|%(?:25)*(?:2f|5c|3f|23))[^\s"'`()<>[\]{},;]*|(?=$|[\s"'`()<>[\]{},;!]|:(?!\d))))/gi,
      isUrl: true,
    },
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?=file:)|path:|uri:|url:)(file:(?:(?:[\\/]|%(?:25)*(?:2f|5c|%3(?:2%66|5%63)))+[^\s"'`()<>[\]{},;]+|(?:(?:~|%7e)(?=[\\/\s"'`()<>[\]{},;]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?=[\\/\s"'`()<>[\]{},;]|$)))[^\s"'`()<>[\]{},;]*))/gi,
      isUrl: false,
    },
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?=~[\\/])|path:|uri:)(~[\\/][^\s"'`()<>[\]{},;]+)/gi,
      isUrl: false,
    },
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?=[A-Za-z]:[\\/])|path:|uri:)([A-Za-z]:[\\/][^\s"'`()<>[\]{},;]+)/gi,
      isUrl: false,
    },
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|path:|uri:)((?:%(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)%|\$(?:env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)|\{env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\}))[\\/][^\s"'`()<>[\]{},;]+)/gi,
      isUrl: false,
    },
    // POSIX `$HOME/…` and `${HOME}/…`, written as `~/…` wherever paths are compared.
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+*^\\-]|path:|uri:)(\$(?:HOME|\{HOME\})[\\/][^\s"'`()<>[\]{},;]+)/g,
      isUrl: false,
    },
    {
      re: /(?:^|[\s"'`(=;,[\]{}<>|@&!?#+$*^\\-]|%(?=\/)|(?:^|[\s"'`(=;,[\]{}<>|@&!?#+$*^\\-]):(?!\/\/)|(?:[^\s"'`(=;,[\]{}<>|@&!?#+$*^\\-][A-Za-z]|(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{2,}|[0-9]):(?!\/\/))(\/[^\s"'`()<>[\]{},;]+)/gi,
      isUrl: false,
    },
  ];

  const extractRefsFromText = (text: string): void => {
    if (/[\t\r\n]/.test(text)) {
      const seenCollapsed = new Set<string>();
      NON_SPACE_URL_SPAN_RE.lastIndex = 0;
      let spanMatch: RegExpExecArray | null;
      while ((spanMatch = NON_SPACE_URL_SPAN_RE.exec(text)) !== null) {
        const chunk = spanMatch[0];
        if (!/[\t\r\n]/.test(chunk)) continue;
        const parts = chunk.split(/[\t\r\n]+/);
        const pieces: string[] = [];
        let cur = "";
        const startsNewSchemeAt = (idx: number): boolean => {
          const p = parts[idx] ?? "";
          if (!p) return false;
          // Never split mid-scheme when `cur` ends with a partial `file` / `http(s)` prefix
          // (e.g. `f\tile://`, `fi\tle://`, `h\tttps://`).
          if (
            /(?:^|[^A-Za-z])(?:f|fi|fil)$/i.test(cur) &&
            /^(?:ile|le|e)(?::|%(?:25)*3a)/i.test(p)
          ) {
            return false;
          }
          if (
            /(?:^|[^A-Za-z])(?:h|ht|htt|http)$/i.test(cur) &&
            /^(?:ttps?|tps?|ps?|s)(?::|%(?:25)*3a)/i.test(p)
          ) {
            return false;
          }
          if (/^(?:https?:\/\/|file:|\/\/|[A-Za-z0-9+._-]+:\/\/)/i.test(p)) {
            return true;
          }
          // Bounded O(1) lookahead (max 8 parts / 48 chars) for split schemes across ASCII whitespace
          // (e.g. `See\nf\tile:/...` or `See\nf\tile%25%33%61///...`).
          let probe = p;
          for (let j = idx + 1; j < parts.length && j < idx + 8 && probe.length < 48; j += 1) {
            probe += parts[j] ?? "";
            if (
              /^(?:https?(?::|%(?:25)*3a)(?:\/|%2f)|file(?::|%(?:25)*3a)(?:[\\/]|%(?:25)*(?:2f|5c|%3(?:2%66|5%63))|~|%7e|[A-Za-z]:))/i.test(
                probe,
              ) ||
              normalizeFileUriCandidate(probe) !== null
            ) {
              return true;
            }
          }
          return false;
        };
        for (let i = 0; i < parts.length; i += 1) {
          const part = parts[i];
          if (!part) continue;
          if (cur && startsNewSchemeAt(i)) {
            pieces.push(cur);
            cur = part;
          } else {
            cur += part;
          }
        }
        if (cur) pieces.push(cur);

        for (const piece of pieces) {
          for (const sub of piece.split(/(?=(?:https?:\/\/|file:(?:\/\/|[\\/])))/i)) {
            if (!sub || seenCollapsed.has(sub)) continue;
            seenCollapsed.add(sub);
            const normFile = normalizeFileUriCandidate(sub);
            if (normFile) {
              addPathVariant(normFile);
              continue;
            }
            const urlCand = extractUrlCandidateFromRef(sub);
            if (urlCand) {
              add(urlCand, true);
              continue;
            }
            const subVariants = [sub];
            const subNorm = normalizeEncodedUrlPrefixesInText(sub);
            if (subNorm !== sub) subVariants.push(subNorm);
            if (sub.includes("%")) {
              const subDec = safePercentDecodeNonWs(sub);
              if (subDec !== sub) {
                subVariants.push(subDec);
                const subDecNorm = normalizeEncodedUrlPrefixesInText(subDec);
                if (subDecNorm !== subDec) subVariants.push(subDecNorm);
              }
            }
            for (const subVar of subVariants) {
              const normSubFile = normalizeFileUriCandidate(subVar);
              if (normSubFile) {
                addPathVariant(normSubFile);
                continue;
              }
              for (const { re, isUrl } of TEXT_REF_PATTERNS) {
                for (const m of subVar.matchAll(re)) {
                  const ref = m[1];
                  if (!ref) continue;
                  if (isUrl) {
                    add(ref, true);
                  } else {
                    addPathVariant(ref);
                  }
                }
              }
            }
          }
        }
      }
    }

    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      type LineMatch = {
        ref: string;
        start: number;
        tokenEnd: number;
        isUrl: boolean;
        skipPathGlobs: boolean;
      };
      const matches: LineMatch[] = [];
      const seenMatches = new Set<string>();

      const pushMatch = (
        ref: string,
        start: number,
        tokenEnd: number,
        isUrl: boolean,
        skipPathGlobs = false,
      ): void => {
        if (!isUrl && seenMatches.has(`U:${start}:${tokenEnd}`)) return;
        const mKey = `${isUrl ? "U" : "P"}:${start}:${tokenEnd}`;
        if (seenMatches.has(mKey)) return;
        seenMatches.add(mKey);
        if (isUrl) {
          add(ref, true);
        }
        matches.push({ ref, start, tokenEnd, isUrl, skipPathGlobs });
      };

      const collectInto = (
        target: string,
        offset: number,
        re: RegExp,
        isUrl: boolean,
        skipPathGlobs = false,
      ): void => {
        for (const m of target.matchAll(re)) {
          const ref = m[1];
          if (!ref) continue;
          const localStart = (m.index ?? 0) + (m[0].length - ref.length);
          const start = offset + localStart;
          const tokenEnd = start + ref.length;
          if (
            isUrl &&
            ref.startsWith("//") &&
            /(?:^|[^A-Za-z0-9+._-])(?:https?|file):$/i.test(target.slice(0, localStart))
          ) {
            continue;
          }
          if (
            offset === 0 &&
            !isUrl &&
            localStart > 0 &&
            target[localStart - 1] === "+" &&
            isCppSegmentSplit(target.slice(0, localStart), ref)
          ) {
            addPathVariant(ref, true);
            continue;
          }
          pushMatch(ref, start, tokenEnd, isUrl, skipPathGlobs);
        }
      };

      for (const { re, isUrl } of TEXT_REF_PATTERNS) {
        collectInto(line, 0, re, isUrl);
      }

      const AT_PLUS_TARGET_STICKY_RE =
        /(?:~(?:[\\/]|$)|\/|[A-Za-z]:[\\/]|(?:%(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)%|\$(?:env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)|\{env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\}))[\\/]|file:(?:\/\/|[\\/]|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$))))/iy;
      const STICKY_DELIM_REFS: ReadonlyArray<{
        kind: "http" | "proto" | "file" | "tilde" | "drive" | "env";
        re: RegExp;
        isUrl: boolean;
      }> = [
        {
          kind: "http",
          re: /https?:\/\/(?:[^\s/?#\\"'`()<>[\]{},;]*(?:@|%(?:25)*40))?(?:\[[0-9a-f.]*:[0-9a-f:.]*\][^\s"'`()<>[\]{},;]*|[^\s"'`()<>[\]{},;]+)/iy,
          isUrl: true,
        },
        {
          kind: "proto",
          re: /(?:(?!file:|https?:)[A-Za-z0-9+._-]+:)?(\/\/(?:[^\s/?#\\"'`()<>[\]{},;]*(?:@|%(?:25)*40))?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.?|localhost\.?|\[[0-9a-f.]*:[0-9a-f:.]*\])(?::\d+)?(?:(?:[/\\?#]|%(?:25)*(?:2f|5c|3f|23))[^\s"'`()<>[\]{},;]*|(?=$|[\s"'`()<>[\]{},;!]|:(?!\d))))/iy,
          isUrl: true,
        },
        {
          kind: "file",
          re: /file:(?:(?:[\\/]|%(?:25)*(?:2f|5c|%3(?:2%66|5%63)))+[^\s"'`()<>[\]{},;]+|(?:(?:~|%7e)(?=[\\/\s"'`()<>[\]{},;]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?=[\\/\s"'`()<>[\]{},;]|$)))[^\s"'`()<>[\]{},;]*)/iy,
          isUrl: false,
        },
        {
          kind: "tilde",
          re: /~[\\/][^\s"'`()<>[\]{},;]+/iy,
          isUrl: false,
        },
        {
          kind: "drive",
          re: /[A-Za-z]:[\\/][^\s"'`()<>[\]{},;]+/iy,
          isUrl: false,
        },
        {
          kind: "env",
          re: /(?:%(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)%|\$(?:env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)|\{env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\}))[\\/][^\s"'`()<>[\]{},;]+/iy,
          isUrl: false,
        },
      ];

      const initialMatches = [...matches];
      for (const m of initialMatches) {
        if (m.isUrl) continue;
        const token = line.slice(m.start, m.tokenEnd);
        for (let k = 1; k < token.length; k += 1) {
          const ch = token[k - 1] ?? "";
          const isStdDelim = ":=|?#&!$^*".includes(ch);
          let isAtPlusDelim = false;
          if (ch === "@" || ch === "+") {
            AT_PLUS_TARGET_STICKY_RE.lastIndex = k;
            isAtPlusDelim = AT_PLUS_TARGET_STICKY_RE.test(token);
          }
          if (!isStdDelim && !isAtPlusDelim) continue;
          const nextCh = token[k] ?? "";
          const afterNextCh = token[k + 1] ?? "";
          const isDoubleSlash = nextCh === "/" && afterNextCh === "/";
          if (ch === ":") {
            if (isDoubleSlash) {
              // Still extract protocol-relative URLs after `:` (e.g., `/foo://chase.com/login`),
              // but do not re-emit `//...` from `https://`, `http://`, or `file://`.
              if (!/(?:^|[^A-Za-z0-9+._-])(?:https?|file):$/i.test(token.slice(0, k))) {
                const protoEntry = STICKY_DELIM_REFS[1];
                if (protoEntry) {
                  protoEntry.re.lastIndex = k;
                  const pm = protoEntry.re.exec(token);
                  if (pm && pm[1]) {
                    pushMatch(pm[1], m.start + k, m.start + k + pm[1].length, true, false);
                  }
                }
              }
              continue;
            }
            if (
              k >= 2 &&
              /[A-Za-z]/.test(token[k - 2] ?? "") &&
              (nextCh === "/" || nextCh === "\\") &&
              (k === 2 ||
                /(?:[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|^file:(?:\/\/(?:localhost)?|[\\/]))$/i.test(
                  token.slice(0, k - 2),
                ))
            ) {
              continue;
            }
          }
          const shouldSkipPathGlobs =
            isAtPlusDelim && ch === "+" && isCppSegmentSplit(token.slice(0, k), token.slice(k));
          let matchedAny = false;
          for (const entry of STICKY_DELIM_REFS) {
            if (entry.kind === "http" && nextCh !== "h" && nextCh !== "H") continue;
            if (entry.kind === "file" && nextCh !== "f" && nextCh !== "F") continue;
            if (entry.kind === "tilde" && nextCh !== "~") continue;
            if (entry.kind === "drive" && (afterNextCh !== ":" || !/[A-Za-z]/.test(nextCh))) continue;
            if (entry.kind === "env" && nextCh !== "%" && nextCh !== "$") continue;
            if (entry.kind === "proto" && !isDoubleSlash) {
              // Only run proto sticky check if there is a `://` nearby or label prefix.
              if (ch === ":" || !/[A-Za-z0-9+._-]/.test(nextCh)) continue;
              const colonPos = token.indexOf("://", k);
              if (colonPos === -1 || colonPos - k > 64) continue;
            }
            entry.re.lastIndex = k;
            const sm = entry.re.exec(token);
            if (!sm) continue;
            const ref = entry.kind === "proto" ? sm[1] : sm[0];
            if (!ref) continue;
            const refStart = entry.kind === "proto" ? m.start + k + (sm[0].length - ref.length) : m.start + k;
            pushMatch(ref, refStart, refStart + ref.length, entry.isUrl, shouldSkipPathGlobs);
            matchedAny = true;
          }
          if (nextCh === "/" && !(ch === ":" && isDoubleSlash)) {
            if (!matchedAny || !isDoubleSlash) {
              const ref = token.slice(k);
              if (ref && (!/^\/\/[^\s"'`()<>[\]{},;]*$/.test(ref) || !matchedAny)) {
                pushMatch(ref, m.start + k, m.tokenEnd, false, shouldSkipPathGlobs);
              }
            }
          }
        }
      }

      matches.sort((a, b) => a.start - b.start || b.tokenEnd - a.tokenEnd);

      const HARD_STOP_RE = /["'`()<>[\]{},;]/g;
      const LABELED_REF_PREFIX_RE = /(?:^|[\s"'`(=;,[\]{}<>|@&!?#+$*^\\-])(?:path|uri|url):$/i;
      const MAX_INNER_SPLITS_PER_TOKEN = 16;
      const MAX_TRAILING_SPACE_SPLITS = 32;

      const findFirstMatchAtOrAfter = (pos: number): number => {
        let lo = 0;
        let hi = matches.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if ((matches[mid]?.start ?? 0) < pos) lo = mid + 1;
          else hi = mid;
        }
        return lo;
      };

      const computeTrimmedBoundary = (mStart: number, candidateStart: number): number => {
        let end = candidateStart;
        const beforeOther = line.slice(mStart, end);
        const labelMatch = /(?:path|uri|url):$/i.exec(beforeOther);
        if (labelMatch && LABELED_REF_PREFIX_RE.test(beforeOther)) {
          end -= labelMatch[0].length;
        }
        return end;
      };

      let tokenGroupEnd = 0;
      let tokenGroupStartIdx = 0;
      for (let i = 0; i < matches.length; i += 1) {
        const m = matches[i];
        if (!m) continue;
        if (m.start >= tokenGroupEnd) {
          tokenGroupStartIdx = i;
          tokenGroupEnd = m.tokenEnd;
        } else if (m.tokenEnd > tokenGroupEnd) {
          tokenGroupEnd = m.tokenEnd;
        }
        if (m.isUrl) continue;

        let boundEnd = line.length;
        const afterIdx = findFirstMatchAtOrAfter(m.tokenEnd);
        const nextMatch = afterIdx < matches.length ? matches[afterIdx] : undefined;
        if (nextMatch) {
          const candidateEnd = computeTrimmedBoundary(m.start, nextMatch.start);
          if (candidateEnd < boundEnd) {
            boundEnd = candidateEnd;
          }
        }

        // Count inner matches within [m.start, m.tokenEnd): those after this one that start
        // before its end, up to the first that starts at or after it (`afterIdx`, found by
        // halving: `matches` is sorted by start). Counting them one by one for every match
        // of a dense token made a long one cost the square of its length.
        const innerEndIdx = Math.max(i + 1, afterIdx);
        const innerCount = innerEndIdx - (i + 1);
        const isFirstInDenseGroup = i === tokenGroupStartIdx;

        if (innerCount <= MAX_INNER_SPLITS_PER_TOKEN) {
          for (let j = i + 1; j < innerEndIdx; j += 1) {
            const other = matches[j];
            if (!other || other.start <= m.start) continue;
            const subEnd = computeTrimmedBoundary(m.start, other.start);
            const sub = line.slice(m.start, subEnd).trim();
            if (sub && !/^file:(?:\/\/|[\\/])?$/i.test(sub)) {
              addPathVariant(sub, Boolean(other.skipPathGlobs));
            }
          }
        } else {
          // Dense delimiter token (e.g. `:/a`.repeat(1000)): avoid O(n^2) full-suffix/pair expansion.
          // Emit the full token once (on its first match) and only each single-segment slice [m.start, next.start).
          const nextInner = matches[i + 1];
          if (nextInner && nextInner.start > m.start && nextInner.start < m.tokenEnd) {
            const subEnd = computeTrimmedBoundary(m.start, nextInner.start);
            const sub = line.slice(m.start, subEnd).trim();
            if (sub && !/^file:(?:\/\/|[\\/])?$/i.test(sub)) {
              addPathVariant(sub, Boolean(nextInner.skipPathGlobs));
            }
          }
          if (!isFirstInDenseGroup) {
            continue;
          }
        }

        const envPrefixMatch = /^\$\{env:[A-Za-z0-9_]+\}/i.exec(line.slice(m.start));
        HARD_STOP_RE.lastIndex = m.start + (envPrefixMatch ? envPrefixMatch[0].length : 0);
        const stopMatch = HARD_STOP_RE.exec(line);
        if (stopMatch && stopMatch.index < boundEnd) {
          boundEnd = stopMatch.index;
        }
        if (boundEnd > m.tokenEnd) {
          const span = line.slice(m.start, boundEnd).trim();
          const stripped =
            boundEnd < line.length
              ? span
                  .replace(
                    /(?:\s+(?:and|or|to|from|into|onto|with|via|for|of|in|on|at|vs|->|=>|[-–—&|]+))+\s*$/i,
                    "",
                  )
                  .trim()
              : span;
          const tokenSkipPathGlobs = m.skipPathGlobs || stripped.length > m.ref.length;
          addPathVariant(m.ref, tokenSkipPathGlobs);
          if (span) {
            addPathVariant(span, m.skipPathGlobs);
            if (stripped && stripped !== span) {
              addPathVariant(stripped, m.skipPathGlobs);
            }
          }
          let spaceSplits = 0;
          for (let idx = boundEnd - 1; idx > m.tokenEnd && spaceSplits < MAX_TRAILING_SPACE_SPLITS; idx -= 1) {
            if (/\s/.test(line[idx] ?? "") && !/\s/.test(line[idx - 1] ?? "")) {
              spaceSplits += 1;
              const prefix = line.slice(m.start, idx).trim();
              if (prefix && prefix.length > m.tokenEnd - m.start) {
                const restAfterPrefix = line.slice(idx, boundEnd);
                const prefixTruncatesDir = /[\\/]/.test(restAfterPrefix);
                addPathVariant(prefix, m.skipPathGlobs || prefixTruncatesDir);
              }
            }
          }
        } else {
          addPathVariant(m.ref, m.skipPathGlobs);
        }
      }
    }
  };

  for (const rawTag of memory.tags ?? []) {
    const trimmed = rawTag.trim();
    if (!trimmed) continue;
    const prefixNorm = normalizeEncodedUrlPrefixesInText(trimmed);
    const decoded = safePercentDecode(trimmed);
    const decodedNonWs = safePercentDecodeNonWs(trimmed);
    const decodedNonWsNorm = normalizeEncodedUrlPrefixesInText(decodedNonWs);
    const tagVariants = [trimmed];
    if (prefixNorm !== trimmed) tagVariants.push(prefixNorm);
    if (decodedNonWs !== trimmed && decodedNonWs !== prefixNorm) tagVariants.push(decodedNonWs);
    if (
      decodedNonWsNorm !== trimmed &&
      decodedNonWsNorm !== prefixNorm &&
      decodedNonWsNorm !== decodedNonWs
    ) {
      tagVariants.push(decodedNonWsNorm);
    }
    if (decoded !== trimmed && decoded !== decodedNonWs && decoded !== prefixNorm) {
      tagVariants.push(decoded);
    }
    const rawLower = trimmed.toLowerCase();
    const rawUriPayload = rawLower.startsWith("uri:") ? trimmed.slice(4).trim() : "";
    const rawWasUrl =
      (rawLower.startsWith("uri:") && isFileOrUrlToken(rawUriPayload) === "url") ||
      (!rawLower.startsWith("app:") &&
        !rawLower.startsWith("path:") &&
        !rawLower.startsWith("url:") &&
        !rawLower.startsWith("uri:") &&
        isFileOrUrlToken(trimmed) === "url");
    for (const tag of tagVariants) {
      const lower = tag.toLowerCase();
      if (lower.startsWith("app:")) continue;
      if (lower.startsWith("path:")) {
        const payload = tag.slice(5);
        addPathVariant(payload);
        extractRefsFromText(payload);
        continue;
      }
      if (lower.startsWith("uri:")) {
        const payload = tag.slice(4).trim();
        const normUriFile = normalizeFileUriCandidate(payload);
        if (normUriFile) {
          addPathVariant(normUriFile);
          extractRefsFromText(normUriFile);
          continue;
        }
        const isUrlPayload = isFileOrUrlToken(payload) === "url";
        if (isUrlPayload) {
          add(payload, true);
          extractRefsFromText(payload);
        } else if (!rawWasUrl) {
          addPathVariant(payload);
          extractRefsFromText(payload);
        }
        continue;
      }
      if (lower.startsWith("url:")) {
        const payload = tag.slice(4).trim();
        const normUrlFile = normalizeFileUriCandidate(payload);
        if (normUrlFile) {
          addPathVariant(normUrlFile);
          extractRefsFromText(normUrlFile);
        } else {
          add(payload, true);
          extractRefsFromText(payload);
        }
        continue;
      }
      const normBareTagFile = normalizeFileUriCandidate(tag);
      if (normBareTagFile) {
        addPathVariant(normBareTagFile);
        extractRefsFromText(normBareTagFile);
      } else if (isFileOrUrlToken(tag) === "url") {
        add(tag, true);
        extractRefsFromText(tag);
      } else if (!rawWasUrl) {
        if (FILE_URI_PREFIX_RE.test(tag)) {
          addPathVariant(tag);
        } else if (
          WINDOWS_ENV_PATH_PREFIX_RE.test(tag) ||
          tag.startsWith("/") ||
          tag === "~" ||
          tag.startsWith("~/") ||
          tag.startsWith("~\\") ||
          /^[A-Za-z]:(?:[\\/]|~(?:[\\/]|$))/.test(tag)
        ) {
          addPathVariant(tag);
        }
        extractRefsFromText(tag);
      }
    }
  }

  const rawExcerpt = memory.sourceExcerpt?.trim();
  if (rawExcerpt) {
    const directNormFile = normalizeFileUriCandidate(rawExcerpt);
    if (directNormFile) {
      addPathVariant(directNormFile);
      extractRefsFromText(directNormFile);
    } else {
      const prefixNormExcerpt = normalizeEncodedUrlPrefixesInText(rawExcerpt);
      const decodedExcerpt = safePercentDecode(rawExcerpt);
      const decodedExcerptNonWs = safePercentDecodeNonWs(rawExcerpt);
      const decodedExcerptNonWsNorm = normalizeEncodedUrlPrefixesInText(decodedExcerptNonWs);
      const excerptVariants = [rawExcerpt];
      if (prefixNormExcerpt !== rawExcerpt) excerptVariants.push(prefixNormExcerpt);
      if (decodedExcerptNonWs !== rawExcerpt && decodedExcerptNonWs !== prefixNormExcerpt) {
        excerptVariants.push(decodedExcerptNonWs);
      }
      if (
        decodedExcerptNonWsNorm !== rawExcerpt &&
        decodedExcerptNonWsNorm !== prefixNormExcerpt &&
        decodedExcerptNonWsNorm !== decodedExcerptNonWs
      ) {
        excerptVariants.push(decodedExcerptNonWsNorm);
      }
      if (
        decodedExcerpt !== rawExcerpt &&
        decodedExcerpt !== decodedExcerptNonWs &&
        decodedExcerpt !== prefixNormExcerpt
      ) {
        excerptVariants.push(decodedExcerpt);
      }
      const rawExcerptWasUrl = isFileOrUrlToken(rawExcerpt) === "url";
      for (const excerpt of excerptVariants) {
        const normExcerptFile = normalizeFileUriCandidate(excerpt);
        if (normExcerptFile) {
          addPathVariant(normExcerptFile);
          extractRefsFromText(normExcerptFile);
        } else if (isFileOrUrlToken(excerpt) === "url") {
          add(excerpt, true);
          extractRefsFromText(excerpt);
        } else if (!rawExcerptWasUrl) {
          if (
            FILE_URI_PREFIX_RE.test(excerpt) ||
            WINDOWS_ENV_PATH_PREFIX_RE.test(excerpt) ||
            /^(?:\/|~(?:[\\/]|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i.test(excerpt)
          ) {
            addPathVariant(excerpt);
          }
          extractRefsFromText(excerpt);
        }
      }
    }
  }

  return refs;
}

function urlPatternHasExplicitPort(pattern: string): boolean {
  const afterScheme = pattern.trim().replace(/^[a-z*][a-z0-9+.-]*:\/\//i, "");
  const authority = afterScheme.split(/[/?#\\]/, 1)[0] ?? "";
  return /:\d+$|:\*$/.test(authority);
}

/**
 * Unified declarative exclusion policy enforced pre-ingestion and retroactively at retrieval
 * across `ScreenWatch`, `VaultRagIndex`, `MemoryStore`, `Recall`, and all `MemoryConnectors`.
 */
export class ExclusionPolicy {
  private readonly home: string;
  private readonly workspace: string;
  private readonly dataDir: string | null;
  private readonly encryptedStore: EncryptedStore | null;
  private readonly caseInsensitivePaths: boolean;
  private readonly customRules: ExclusionRule[] = [];
  private readonly compiledPathRegexes = new Map<string, RegExp[]>();
  private readonly compiledUrlRegexes = new Map<string, RegExp[]>();
  private readonly changeListeners = new Set<() => void>();

  constructor(options: ExclusionPolicyOptions = {}) {
    this.home = options.home ?? homedir();
    this.workspace = options.workspace ?? this.home;
    this.dataDir = options.dataDir ? resolve(options.dataDir) : null;
    this.encryptedStore = options.encryptedStore ?? null;
    this.caseInsensitivePaths =
      options.caseInsensitivePaths ??
      (process.platform === "win32" || process.platform === "darwin");

    if (this.dataDir) {
      this.loadPersisted();
    }

    const initialApps = (options.apps ?? []).map(validateAppPattern);
    const initialUrls = (options.urls ?? []).map(validateUrlPattern);
    const initialPaths = (options.paths ?? []).map((p) =>
      validatePathPattern(p, this.home, this.workspace),
    );
    if (initialApps.length > 0 || initialUrls.length > 0 || initialPaths.length > 0) {
      this.customRules.push({
        id: "initial-policy",
        apps: initialApps,
        urls: initialUrls,
        paths: initialPaths,
        reason: "Configured exclusion policy rules.",
        locked: false,
        createdAt: new Date().toISOString(),
      });
    }

    for (const rule of options.rules ?? []) {
      this.addRule(rule);
    }

    if (this.dataDir && this.customRules.length > 0 && !this.hasPersisted()) {
      this.persist();
    }
  }

  /** The readable file: all there is without an EncryptedStore, an older version's with one. */
  private get exclusionsFile(): string | null {
    return this.dataDir ? join(this.dataDir, LEGACY_EXCLUSIONS_FILE) : null;
  }

  private hasPersisted(): boolean {
    if (this.encryptedStore) {
      return existsSync(join(this.encryptedStore.dataDir, EXCLUSIONS_FILE));
    }
    const file = this.exclusionsFile;
    return file !== null && existsSync(file);
  }

  /** The readable file as an older version left it, or null. Never read through a link. */
  private readPlainFile(): Buffer | null {
    const file = this.exclusionsFile;
    if (!file || !existsSync(file)) return null;
    const st = lstatSync(file);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlinked exclusions file "${file}".`);
    }
    // Opened without following a link, so one swapped in after the look is refused too.
    return readFileNoFollowSync(file);
  }

  /**
   * Deletes the temporary copies a crash while writing the readable file left (`<12 hex>.tmp`
   * in older versions, `<16 hex>.tmp` now), and with `main` the readable file itself (only
   * ever one that is hers: see `readPersisted`).
   */
  private dropPlainFile(main: boolean): void {
    const file = this.exclusionsFile;
    if (!file || !this.dataDir) return;
    if (main) rmSync(file, { force: true });
    let names: string[];
    try {
      names = readdirSync(this.dataDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (/^exclusions\.json\.(?:[0-9a-f]{12}|[0-9a-f]{16})\.tmp$/.test(name)) {
        rmSync(join(this.dataDir, name), { force: true });
      }
    }
  }

  private parsePersisted(raw: string, from: string): z.infer<typeof PersistedExclusionsSchema> {
    const parsed = PersistedExclusionsSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      throw new Error(`Invalid exclusions file "${from}": ${parsed.error.message}`);
    }
    return parsed.data;
  }

  /**
   * The rules as kept. Sealed, a copy that is there but does not open (her data is locked,
   * or the file is damaged) throws: she does not go on with fewer exclusions than the user
   * set, nor write over them. The readable file an older version left when her data was
   * first sealed (`sealedSince.ts`) is returned with `moveIn`, which seals it, reads it back
   * and only then deletes it (called once its rules have been checked). Any other readable
   * file (an older version's after a downgrade, or one put there) is never read: it is left
   * where it is and named. One beside the sealed copy that is hers, or holds exactly the same,
   * is deleted.
   */
  private readPersisted(): {
    data: z.infer<typeof PersistedExclusionsSchema>;
    moveIn?: () => void;
  } | null {
    const enc = this.encryptedStore;
    if (!enc) {
      const raw = this.readPlainFile();
      return raw === null
        ? null
        : { data: this.parsePersisted(raw.toString("utf8"), this.exclusionsFile ?? "") };
    }
    const file = this.exclusionsFile;
    let sealed: Buffer | null = null;
    try {
      sealed = enc.readEncryptedSync(EXCLUSIONS_FILE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const legacy = this.readPlainFile();
    const hers = legacy !== null && file !== null && plainCopyIsHers(enc, file, legacy);
    if (legacy !== null && file !== null && !hers && !(sealed !== null && legacy.equals(sealed))) {
      notePlainCopyLeft(enc, file);
    }
    if (sealed !== null) {
      const data = this.parsePersisted(sealed.toString("utf8"), EXCLUSIONS_FILE);
      const same = legacy !== null && legacy.equals(sealed);
      if ((hers || same) && file !== null) noteBroughtIn(enc, file);
      this.dropPlainFile(hers || same);
      return { data };
    }
    if (legacy === null || !hers || file === null) {
      this.dropPlainFile(false);
      return null;
    }
    const legacyText = legacy.toString("utf8");
    return {
      data: this.parsePersisted(legacyText, file),
      moveIn: () => {
        enc.writeEncryptedSync(EXCLUSIONS_FILE, legacy);
        if (!enc.readEncryptedSync(EXCLUSIONS_FILE).equals(legacy)) {
          throw new Error(`Could not verify the sealed copy "${EXCLUSIONS_FILE}".`);
        }
        noteBroughtIn(enc, file);
        this.dropPlainFile(true);
      },
    };
  }

  private loadPersisted(): void {
    const persisted = this.readPersisted();
    if (!persisted) return;
    for (const rule of persisted.data.rules) {
      if (LOCKED_RULE_IDS.has(rule.id)) continue;
      this.customRules.push({
        id: rule.id,
        apps: rule.apps.map(validateAppPattern),
        urls: rule.urls.map(validateUrlPattern),
        paths: rule.paths.map((p) => validatePathPattern(p, this.home, this.workspace)),
        ...(rule.reason !== undefined ? { reason: rule.reason } : {}),
        locked: false,
        createdAt: rule.createdAt,
      });
    }
    // Only a file whose rules all stand is moved in: one that does not is left for the user.
    persisted.moveIn?.();
  }

  private persist(): void {
    const file = this.exclusionsFile;
    if (!file || !this.dataDir) return;
    const payload = JSON.stringify(
      {
        version: 1,
        rules: this.customRules.map((r) => ({
          id: r.id,
          apps: r.apps,
          urls: r.urls,
          paths: r.paths,
          ...(r.reason !== undefined ? { reason: r.reason } : {}),
          createdAt: r.createdAt,
        })),
      },
      null,
      2,
    );
    assertDataDirWritable(file);
    if (this.encryptedStore) {
      this.encryptedStore.writeEncryptedSync(EXCLUSIONS_FILE, payload);
      this.dropPlainFile(false);
      return;
    }
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    writeFileDurablySync(file, payload);
  }

  private pathRegExpsFor(glob: string): RegExp[] {
    let regexes = this.compiledPathRegexes.get(glob);
    if (!regexes) {
      const primary = globToRegExp(glob, this.home, this.workspace, this.caseInsensitivePaths);
      regexes = [primary];
      const realized = realizeGlobPrefix(glob, this.home, this.workspace);
      if (realized) {
        const secondary = globToRegExp(realized, this.home, this.workspace, this.caseInsensitivePaths);
        if (secondary.source !== primary.source) {
          regexes.push(secondary);
        }
      }
      this.compiledPathRegexes.set(glob, regexes);
    }
    return regexes;
  }

  private urlRegExpsFor(glob: string): RegExp[] {
    let regexes = this.compiledUrlRegexes.get(glob);
    if (!regexes) {
      regexes = expandUrlPatternIpv6Hosts(glob).map((variant) => urlGlobToRegExp(variant));
      this.compiledUrlRegexes.set(glob, regexes);
    }
    return regexes;
  }

  /**
   * Called after a rule is added or removed, so what is on show can be checked again at once (8A
   * hides a shown mark, M4). Returns the call that stops it. A listener that throws is skipped.
   */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private changed(): void {
    for (const listener of [...this.changeListeners]) {
      try {
        listener();
      } catch {
        // A listener's own fault must not undo or hide the rule change.
      }
    }
  }

  listRules(): ExclusionRule[] {
    return [
      ...LOCKED_DEFAULT_EXCLUSION_RULES.map(cloneRule),
      ...this.customRules.map(cloneRule),
    ];
  }

  addRule(input: ExclusionRuleInput): ExclusionRule {
    if (input.id && LOCKED_RULE_IDS.has(input.id)) {
      throw new Error(`Cannot modify locked default exclusion rule "${input.id}".`);
    }
    const apps = (input.apps ?? []).map(validateAppPattern);
    const urls = (input.urls ?? []).map(validateUrlPattern);
    const paths = (input.paths ?? []).map((p) => validatePathPattern(p, this.home, this.workspace));
    if (apps.length === 0 && urls.length === 0 && paths.length === 0) {
      throw new Error("Exclusion rule must specify at least one app, url, or path pattern.");
    }
    const id = input.id?.trim() || `excl-${randomBytes(4).toString("hex")}`;
    if (LOCKED_RULE_IDS.has(id)) {
      throw new Error(`Cannot overwrite locked default exclusion rule "${id}".`);
    }
    const rule: ExclusionRule = {
      id,
      apps,
      urls,
      paths,
      ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 240) } : {}),
      locked: false,
      createdAt: new Date().toISOString(),
    };
    const existingIdx = this.customRules.findIndex((r) => r.id === id);
    if (existingIdx >= 0) {
      this.customRules[existingIdx] = rule;
    } else {
      this.customRules.push(rule);
    }
    // In force from here, even if saving it fails below.
    this.changed();
    this.persist();
    return cloneRule(rule);
  }

  removeRule(id: string): boolean {
    if (LOCKED_RULE_IDS.has(id)) {
      throw new Error(`Cannot remove locked default exclusion rule "${id}".`);
    }
    const before = this.customRules.length;
    const filtered = this.customRules.filter((r) => r.id !== id);
    if (filtered.length === before) return false;
    this.customRules.length = 0;
    this.customRules.push(...filtered);
    this.changed();
    this.persist();
    return true;
  }

  private matchesApp(app: string): boolean {
    const trimmed = app.trim();
    if (!trimmed) return false;
    const decoded = safePercentDecode(trimmed).trim();
    if (isPrivateAppName(trimmed) || isPrivateAppName(decoded)) return true;
    const variants =
      decoded && decoded !== trimmed
        ? [trimmed.toLowerCase(), decoded.toLowerCase()]
        : [trimmed.toLowerCase()];
    for (const rule of [...LOCKED_DEFAULT_EXCLUSION_RULES, ...this.customRules]) {
      for (const pattern of rule.apps) {
        const lowerPat = pattern.toLowerCase();
        if (variants.some((v) => v === lowerPat || v.includes(lowerPat))) {
          return true;
        }
      }
    }
    return false;
  }

  private matchesPath(rawPath: string): boolean {
    const trimmed = rawPath.trim();
    if (!trimmed) return false;
    const candidates = new Set<string>([trimmed]);
    for (const v of getCrossSlashAtPlusVariants(trimmed)) {
      candidates.add(v);
    }
    if (process.platform !== "win32") {
      const decoded = decodeFileUrlInput(trimmed).trim().replace(/^\/([a-zA-Z]:[\\/])/, "$1");
      for (const item of [...candidates, decoded]) {
        if (/^[A-Za-z]:/.test(item)) {
          const stripped = item.replace(/^[A-Za-z]:/, "");
          if (stripped) candidates.add(stripped);
        }
      }
    }
    for (const candidate of candidates) {
      const expanded = decodeAndNormalizePathInput(candidate, this.home);
      const { logical, real } = canonicalSync(candidate, this.home, this.workspace);
      const normLogical = normalizePosix(logical, this.caseInsensitivePaths);
      const normReal = normalizePosix(real, this.caseInsensitivePaths);
      const pathVariants = [normLogical, normReal];
      if (process.platform === "win32" && expanded.startsWith("/")) {
        const posixDirect = normalizePosix(posix.normalize(expanded), this.caseInsensitivePaths);
        if (!pathVariants.includes(posixDirect)) pathVariants.push(posixDirect);
      }
      for (const rule of [...LOCKED_DEFAULT_EXCLUSION_RULES, ...this.customRules]) {
        for (const glob of rule.paths) {
          for (const re of this.pathRegExpsFor(glob)) {
            if (pathVariants.some((p) => re.test(p))) {
              return true;
            }
          }
        }
      }
    }
    return false;
  }

  private matchesUrl(rawUrl: string): boolean {
    const trimmed = rawUrl.trim();
    if (!trimmed) return false;
    const normalizedFileUri = normalizeFileUriCandidate(trimmed);
    if (normalizedFileUri !== null) {
      return this.matchesPath(normalizedFileUri);
    }
    const decodedTrimmed = safePercentDecode(trimmed);
    if (FILE_URI_PREFIX_RE.test(trimmed) || FILE_URI_PREFIX_RE.test(decodedTrimmed)) {
      return this.matchesPath(trimmed);
    }
    const whatwgClean = trimmed.replace(/[\t\r\n]+/g, "");
    if (!whatwgClean) return false;

    const hostCandidates = new Set<string>();
    const hostPortCandidates: Array<{ host: string; port: string }> = [];
    const seenHostPort = new Set<string>();
    const addHostPort = (host: string, port: string): void => {
      if (!host || !port) return;
      const key = `${host}|${port}`;
      if (seenHostPort.has(key)) return;
      seenHostPort.add(key);
      hostPortCandidates.push({ host, port });
    };
    const withPortCandidates = new Set<string>();
    const portlessCandidates = new Set<string>();

    const collectUrlForms = (input: string): void => {
      const fullLower = input.toLowerCase();
      withPortCandidates.add(fullLower);
      const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(input);
      try {
        const parsed = new URL(hasScheme ? input : `https://${input}`);
        let rawHostLower = parsed.hostname.toLowerCase();
        const hostWithAt = decodeAtRuns(rawHostLower);
        const hostAtIdx = hostWithAt.lastIndexOf("@");
        if (hostAtIdx >= 0) {
          rawHostLower = hostWithAt.slice(hostAtIdx + 1);
        }
        const hostLower = trimTrailing(rawHostLower, ".");
        if (hostLower) hostCandidates.add(hostLower);
        const decodedHost = trimTrailing(safePercentDecode(rawHostLower).toLowerCase(), ".");
        if (decodedHost) hostCandidates.add(decodedHost);
        const scheme = hasScheme ? parsed.protocol.toLowerCase() : "";
        const rawAuthority = parsed.host.toLowerCase();
        const afterSchemeInInput = (
          hasScheme ? input.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "") : input.replace(/^\/\/+/, "")
        ).split(/[/?#\\]/, 1)[0] ?? "";
        const authHostPortRaw = afterSchemeInInput.split("@").pop() ?? "";
        const rawBracketHostMatch = /^(\[[^\]]+\])/.exec(authHostPortRaw.toLowerCase());
        const rawBracketHost = rawBracketHostMatch?.[1] ?? "";
        if (rawBracketHost) hostCandidates.add(rawBracketHost);
        const explicitPortMatch = /:(\d+)$/.exec(authHostPortRaw);
        const explicitPort = parsed.port || explicitPortMatch?.[1] || "";
        const portSuffix = parsed.port ? `:${parsed.port}` : "";
        const explicitPortSuffix = explicitPort ? `:${explicitPort}` : "";
        const baseHosts = [hostLower, decodedHost, rawBracketHost].filter(Boolean);
        const hosts = new Set<string>();
        for (const h of baseHosts) {
          hosts.add(h);
          if (h.startsWith("[") && h.endsWith("]")) {
            for (const eh of expandBracketedIpv6HostForms(h)) {
              hosts.add(eh);
              hostCandidates.add(eh);
            }
          }
        }
        if (explicitPort) {
          for (const h of hosts) {
            addHostPort(h, explicitPort);
          }
        }
        const authorities = new Set<string>([rawAuthority].filter(Boolean));
        for (const h of hosts) {
          authorities.add(`${h}${portSuffix}`);
          if (explicitPortSuffix) {
            authorities.add(`${h}${explicitPortSuffix}`);
          }
        }
        const rawPath = parsed.pathname;
        const decodedPath = safePercentDecode(rawPath);
        const collapsedRaw = posix.normalize(
          decodedPath.replace(/\\/g, "/").replace(/\/{2,}/g, "/"),
        );
        const collapsedPath = collapsedRaw.startsWith("/") ? collapsedRaw : `/${collapsedRaw}`;
        const rawSearch = parsed.search;
        const decodedSearch = safePercentDecode(rawSearch);
        const rawHash = parsed.hash;
        const decodedHash = safePercentDecode(rawHash);

        for (const [pVar, sVar, hVar] of [
          [rawPath, rawSearch, rawHash],
          [decodedPath, decodedSearch, decodedHash],
          [collapsedPath, decodedSearch, decodedHash],
        ] as const) {
          const pLower = pVar.toLowerCase();
          const pClean = trimTrailing(pLower, "/");
          const sLower = sVar.toLowerCase();
          const hLower = hVar.toLowerCase();
          const qhLower = `${sLower}${hLower}`;
          if (hasScheme) {
            for (const authority of authorities) {
              const oap = `${authority}${pClean}`;
              const full = `${authority}${pLower}${sLower}`;
              withPortCandidates.add(`${scheme}//${oap}`);
              withPortCandidates.add(`${scheme}//${full}`);
              withPortCandidates.add(oap);
              withPortCandidates.add(full);
              if (qhLower) {
                const oapQh = `${oap}${qhLower}`;
                const fullQh = `${authority}${pLower}${qhLower}`;
                withPortCandidates.add(`${scheme}//${oapQh}`);
                withPortCandidates.add(`${scheme}//${fullQh}`);
                withPortCandidates.add(oapQh);
                withPortCandidates.add(fullQh);
              }
            }
            if (parsed.port || explicitPort) {
              for (const h of hosts) {
                const pOap = `${h}${pClean}`;
                const pFull = `${h}${pLower}${sLower}`;
                portlessCandidates.add(`${scheme}//${pOap}`);
                portlessCandidates.add(`${scheme}//${pFull}`);
                portlessCandidates.add(pOap);
                portlessCandidates.add(pFull);
                if (qhLower) {
                  const pOapQh = `${pOap}${qhLower}`;
                  const pFullQh = `${h}${pLower}${qhLower}`;
                  portlessCandidates.add(`${scheme}//${pOapQh}`);
                  portlessCandidates.add(`${scheme}//${pFullQh}`);
                  portlessCandidates.add(pOapQh);
                  portlessCandidates.add(pFullQh);
                }
              }
            }
          } else {
            for (const authority of authorities) {
              const oap = `${authority}${pClean}`;
              const full = `${authority}${pLower}${sLower}`;
              withPortCandidates.add(oap);
              withPortCandidates.add(full);
              withPortCandidates.add(`https://${oap}`);
              withPortCandidates.add(`http://${oap}`);
              withPortCandidates.add(`https://${full}`);
              withPortCandidates.add(`http://${full}`);
              if (qhLower) {
                const oapQh = `${oap}${qhLower}`;
                const fullQh = `${authority}${pLower}${qhLower}`;
                withPortCandidates.add(oapQh);
                withPortCandidates.add(fullQh);
                withPortCandidates.add(`https://${oapQh}`);
                withPortCandidates.add(`http://${oapQh}`);
                withPortCandidates.add(`https://${fullQh}`);
                withPortCandidates.add(`http://${fullQh}`);
              }
            }
            if (parsed.port || explicitPort) {
              for (const h of hosts) {
                const pOap = `${h}${pClean}`;
                const pFull = `${h}${pLower}${sLower}`;
                portlessCandidates.add(pOap);
                portlessCandidates.add(pFull);
                portlessCandidates.add(`https://${pOap}`);
                portlessCandidates.add(`http://${pOap}`);
                portlessCandidates.add(`https://${pFull}`);
                portlessCandidates.add(`http://${pFull}`);
                if (qhLower) {
                  const pOapQh = `${pOap}${qhLower}`;
                  const pFullQh = `${h}${pLower}${qhLower}`;
                  portlessCandidates.add(pOapQh);
                  portlessCandidates.add(pFullQh);
                  portlessCandidates.add(`https://${pOapQh}`);
                  portlessCandidates.add(`http://${pOapQh}`);
                  portlessCandidates.add(`https://${pFullQh}`);
                  portlessCandidates.add(`http://${pFullQh}`);
                }
              }
            }
          }
        }
      } catch {
        const hasSchemeNow = /^[a-z][a-z0-9+.-]*:\/\//i.test(input);
        const schemePrefix = hasSchemeNow
          ? `${(input.split("://", 1)[0] ?? "").toLowerCase()}://`
          : "";
        const afterScheme = (
          hasSchemeNow
            ? input.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
            : input.replace(/^\/\/+/, "")
        ).replace(/\\/g, "/");
        const delimIdx = afterScheme.search(/[/?#]/);
        const rawAuthPart = delimIdx >= 0 ? afterScheme.slice(0, delimIdx) : afterScheme;
        const rawTail = delimIdx >= 0 ? afterScheme.slice(delimIdx) : "";
        if (!/\s/.test(rawAuthPart)) {
          // Strip userinfo up to the last `@` (including `%40` / `%2540` / `%25%34%30`) before percent-decoding
          // host/path, preserving `%2F`/`%3F`/`%23`/`%5C` boundaries inside userinfo.
          const authWithAt = decodeAtRuns(rawAuthPart);
          const atIdx = authWithAt.lastIndexOf("@");
          const hostSideRaw = atIdx >= 0 ? authWithAt.slice(atIdx + 1) : authWithAt;
          const decodedHostSide = safePercentDecode(hostSideRaw).replace(/\\/g, "/");
          const decodedTail = safePercentDecode(rawTail).replace(/\\/g, "/");
          const hostDelimIdx = decodedHostSide.search(/[/?#]/);
          const hostPortRaw = (
            hostDelimIdx >= 0 ? decodedHostSide.slice(0, hostDelimIdx) : decodedHostSide
          ).trim();
          const extraTail = hostDelimIdx >= 0 ? decodedHostSide.slice(hostDelimIdx) : "";
          const fullRawTail = `${extraTail}${rawTail}`;
          const fullDecodedTail = `${extraTail}${decodedTail}`;
          if (hostPortRaw && !/\s/.test(hostPortRaw)) {
            const hostPortLower = hostPortRaw.toLowerCase();
            const hostPortMatch = hostPortLower.startsWith("[")
              ? /^(\[[^\]]+\])(?::(\d+)\.*)?$/.exec(hostPortLower)
              : /^([^:]+?)(?::(\d+)\.*)?$/.exec(hostPortLower);
            const cleanHost = trimTrailing(hostPortMatch?.[1] ?? hostPortLower, ".");
            const cleanPort = hostPortMatch?.[2] ?? "";
            if (cleanHost && !/[\s/\\?#]/.test(cleanHost)) {
              const expandedHosts =
                cleanHost.startsWith("[") && cleanHost.endsWith("]")
                  ? expandBracketedIpv6HostForms(cleanHost)
                  : [cleanHost];
              for (const h of expandedHosts) {
                hostCandidates.add(h);
                if (cleanPort) {
                  addHostPort(h, cleanPort);
                }
              }
              const splitTail = (t: string): [string, string] => {
                const qIdx = t.search(/[?#]/);
                return qIdx >= 0 ? [t.slice(0, qIdx), t.slice(qIdx)] : [t, ""];
              };
              const [rawPathOnly, rawQueryOnly] = splitTail(fullRawTail);
              const [decPathOnly, decQueryOnly] = splitTail(fullDecodedTail);
              const collapsedRaw = posix.normalize(
                (decPathOnly || "/").replace(/\\/g, "/").replace(/\/{2,}/g, "/"),
              );
              const collapsedPath = collapsedRaw.startsWith("/")
                ? collapsedRaw
                : `/${collapsedRaw}`;

              for (const [pVar, qVar] of [
                [rawPathOnly, rawQueryOnly],
                [decPathOnly, decQueryOnly],
                [collapsedPath, decQueryOnly],
              ] as const) {
                const pLower = pVar.toLowerCase();
                const pClean = trimTrailing(pLower, "/");
                const qLower = qVar.toLowerCase();
                for (const h of expandedHosts) {
                  const normAuth = cleanPort ? `${h}:${cleanPort}` : h;
                  if (hasSchemeNow) {
                    withPortCandidates.add(`${schemePrefix}${normAuth}${pClean}`);
                    withPortCandidates.add(`${schemePrefix}${normAuth}${pLower}${qLower}`);
                    withPortCandidates.add(`${normAuth}${pClean}`);
                    withPortCandidates.add(`${normAuth}${pLower}${qLower}`);
                    if (cleanPort) {
                      portlessCandidates.add(`${schemePrefix}${h}${pClean}`);
                      portlessCandidates.add(`${schemePrefix}${h}${pLower}${qLower}`);
                      portlessCandidates.add(`${h}${pClean}`);
                      portlessCandidates.add(`${h}${pLower}${qLower}`);
                    }
                  } else {
                    withPortCandidates.add(`${normAuth}${pClean}`);
                    withPortCandidates.add(`${normAuth}${pLower}${qLower}`);
                    withPortCandidates.add(`https://${normAuth}${pClean}`);
                    withPortCandidates.add(`http://${normAuth}${pClean}`);
                    withPortCandidates.add(`https://${normAuth}${pLower}${qLower}`);
                    withPortCandidates.add(`http://${normAuth}${pLower}${qLower}`);
                    if (cleanPort) {
                      portlessCandidates.add(`${h}${pClean}`);
                      portlessCandidates.add(`${h}${pLower}${qLower}`);
                      portlessCandidates.add(`https://${h}${pClean}`);
                      portlessCandidates.add(`http://${h}${pClean}`);
                      portlessCandidates.add(`https://${h}${pLower}${qLower}`);
                      portlessCandidates.add(`http://${h}${pLower}${qLower}`);
                    }
                  }
                }
              }
            }
          }
        }
      }
    };

    const normalizedInput = normalizeLeadingEncodedUrlPrefix(whatwgClean);
    collectUrlForms(normalizedInput);
    if (whatwgClean !== normalizedInput) {
      collectUrlForms(whatwgClean);
    }
    const labelSchemeMatch = /^(?!https?:)([A-Za-z0-9+._-]+):\/\//i.exec(normalizedInput);
    if (
      labelSchemeMatch &&
      (normalizedInput !== whatwgClean || !/^(?:ftp|ftps|wss?):\/\//i.test(normalizedInput))
    ) {
      collectUrlForms(`//${normalizedInput.slice(labelSchemeMatch[0].length)}`);
    }

    for (const hostLower of hostCandidates) {
      if (isBankingHostname(hostLower)) return true;
    }

    for (const rule of [...LOCKED_DEFAULT_EXCLUSION_RULES, ...this.customRules]) {
      for (const pat of rule.urls) {
        const cleanPat = pat.trim().toLowerCase().replace(/(?<!\.)\.+$/, "");
        if (
          !cleanPat.includes("://") &&
          !cleanPat.includes("/") &&
          !cleanPat.includes("?") &&
          !cleanPat.includes("#")
        ) {
          const portRuleMatch = /^(\[[^\]]+\]|[^:/?#@]+):(\d+|\*)$/.exec(cleanPat);
          if (portRuleMatch) {
            const patHost = (portRuleMatch[1] ?? "").replace(/(?<!\.)\.+$/, "");
            const patPort = portRuleMatch[2] ?? "";
            const patForms =
              patHost.startsWith("[") && patHost.endsWith("]")
                ? expandBracketedIpv6HostForms(patHost)
                : [patHost];
            for (const { host: hostLower, port: inputPort } of hostPortCandidates) {
              if (patPort !== "*" && inputPort !== patPort) continue;
              if (patHost.startsWith("*.")) {
                const suffix = patHost.slice(1);
                if (hostLower === patHost.slice(2) || hostLower.endsWith(suffix)) return true;
              } else if (
                patForms.some((p) => hostLower === p) ||
                (!patHost.startsWith("[") && hostLower.endsWith(`.${patHost}`))
              ) {
                return true;
              }
            }
            continue;
          }
          // Domain-level rule e.g. `bank.example.com`, `*.bank.example.com`, or `[::1]`
          const patForms =
            cleanPat.startsWith("[") && cleanPat.endsWith("]")
              ? expandBracketedIpv6HostForms(cleanPat)
              : [cleanPat];
          for (const hostLower of hostCandidates) {
            if (cleanPat.startsWith("*.")) {
              const suffix = cleanPat.slice(1);
              if (hostLower === cleanPat.slice(2) || hostLower.endsWith(suffix)) return true;
            } else if (
              patForms.some((p) => hostLower === p) ||
              hostLower.endsWith(`.${cleanPat}`)
            ) {
              return true;
            }
          }
          continue;
        }
        const regexes = this.urlRegExpsFor(pat);
        const allowPortless = !urlPatternHasExplicitPort(pat);
        for (const re of regexes) {
          for (const c of withPortCandidates) {
            if (re.test(c)) return true;
          }
          if (allowPortless) {
            for (const c of portlessCandidates) {
              if (re.test(c)) return true;
            }
          }
        }
      }
    }
    return false;
  }

  private matchesTitle(title: string): boolean {
    const clean = title.trim();
    if (!clean) return false;
    if (isPrivateWindowTitle(clean) || isBankingWindowTitle(clean)) return true;
    const decoded = safePercentDecode(clean).trim();
    const variants = decoded && decoded !== clean ? [clean, decoded] : [clean];
    for (const variant of variants) {
      const lower = variant.toLowerCase();
      for (const rule of [...LOCKED_DEFAULT_EXCLUSION_RULES, ...this.customRules]) {
        for (const pat of rule.titles ?? []) {
          const lowerPat = pat.trim().toLowerCase();
          if (lowerPat && lower.includes(lowerPat)) return true;
        }
      }
    }
    return false;
  }

  /** Evaluates whether an app, URL, window title, or file path is excluded by locked or user rules. */
  isExcluded(target: ExclusionTarget): boolean {
    if (target.app !== undefined && this.matchesApp(target.app)) return true;
    if (target.title !== undefined && this.matchesTitle(target.title)) return true;
    if (target.path !== undefined && this.matchesPath(target.path)) return true;
    if (target.url !== undefined && this.matchesUrl(target.url)) return true;
    return false;
  }

  private hasUrlRules(): boolean {
    return (
      this.customRules.some((r) => r.urls.length > 0) ||
      LOCKED_DEFAULT_EXCLUSION_RULES.some((r) => r.urls.length > 0)
    );
  }

  /** Evaluates whether a stored memory / connector record references an excluded app, URL, or path. */
  isMemoryExcluded(memory: {
    sourceUri?: string;
    sourceExcerpt?: string;
    tags?: readonly string[];
    text?: string;
    points?: readonly string[];
    reason?: string;
    value?: string;
    subject?: string;
    field?: string;
  }): boolean {
    const checkUrlRules = this.hasUrlRules();
    if (memory.sourceUri) {
      const kind = isFileOrUrlToken(memory.sourceUri);
      if (kind === "url" && this.isExcluded({ url: memory.sourceUri })) return true;
      if (kind === "path" && this.isExcluded({ path: memory.sourceUri })) return true;
      if (kind === null && this.isExcluded({ path: memory.sourceUri, url: memory.sourceUri })) {
        return true;
      }
    }
    if (memory.sourceExcerpt) {
      const kind = isFileOrUrlToken(memory.sourceExcerpt);
      if (kind === "url" && this.isExcluded({ url: memory.sourceExcerpt })) return true;
      if (kind === "path" && this.isExcluded({ path: memory.sourceExcerpt })) return true;
      for (const { ref, isUrlField } of extractMemoryPathRefs({
        sourceExcerpt: memory.sourceExcerpt,
      })) {
        if (isUrlField && this.isExcluded({ url: ref })) return true;
        if (!isUrlField) {
          if (this.isExcluded({ path: ref })) return true;
          const urlCand = extractUrlCandidateFromRef(ref);
          if (urlCand && this.isExcluded({ url: urlCand })) return true;
        }
      }
    }
    for (const rawTag of memory.tags ?? []) {
      const trimmed = rawTag.trim();
      if (!trimmed) continue;
      const decoded = safePercentDecode(trimmed);
      const tagVariants = decoded !== trimmed ? [trimmed, decoded] : [trimmed];
      for (const tag of tagVariants) {
        const lower = tag.toLowerCase();
        if (lower.startsWith("app:")) {
          if (this.isExcluded({ app: tag.slice(4) })) return true;
          continue;
        }
        if (lower.startsWith("url:")) {
          if (this.isExcluded({ url: tag.slice(4) })) return true;
          continue;
        }
        if (lower.startsWith("path:")) {
          if (this.isExcluded({ path: tag.slice(5) })) return true;
          continue;
        }
        if (lower.startsWith("uri:")) {
          const payload = tag.slice(4);
          const uriKind = isFileOrUrlToken(payload);
          if (uriKind === "url" && this.isExcluded({ url: payload })) return true;
          if (uriKind === "path" && this.isExcluded({ path: payload })) return true;
          if (uriKind === null && this.isExcluded({ path: payload, url: payload })) return true;
          continue;
        }
        if (lower.startsWith("title:")) {
          const payload = tag.slice(6).trim();
          if (payload && this.isExcluded({ title: payload })) return true;
        }
        if (this.isExcluded({ title: tag })) return true;
        const kind = isFileOrUrlToken(tag);
        if (kind === "url" && this.isExcluded({ url: tag })) return true;
        if (kind === "path" && this.isExcluded({ path: tag })) return true;
        if (checkUrlRules) {
          for (const domainCandidate of extractDomainCandidates(tag)) {
            if (this.isExcluded({ url: domainCandidate })) return true;
          }
        }
      }
    }
    for (const { ref, isUrlField } of extractMemoryPathRefs({ tags: memory.tags })) {
      if (isUrlField && this.isExcluded({ url: ref })) return true;
      if (!isUrlField) {
        if (this.isExcluded({ path: ref })) return true;
        const urlCand = extractUrlCandidateFromRef(ref);
        if (urlCand && this.isExcluded({ url: urlCand })) return true;
      }
    }
    const rawExcerptTrimmed = memory.sourceExcerpt?.trim() ?? "";
    for (const fieldText of [
      memory.text,
      ...(memory.points ?? []),
      memory.reason,
      memory.value,
      memory.subject,
      memory.field,
      memory.sourceExcerpt,
    ]) {
      const trimmed = fieldText?.trim();
      if (!trimmed) continue;
      const decoded = safePercentDecode(trimmed);
      for (const variant of decoded !== trimmed ? [trimmed, decoded] : [trimmed]) {
        if (this.isExcluded({ title: variant })) return true;
        const kind = isFileOrUrlToken(variant);
        if (kind === "url" && this.isExcluded({ url: variant })) return true;
        if (kind === "path" && this.isExcluded({ path: variant })) return true;
        if (checkUrlRules) {
          for (const domainCandidate of extractDomainCandidates(variant)) {
            if (this.isExcluded({ url: domainCandidate })) return true;
          }
        }
      }
      if (trimmed === rawExcerptTrimmed) continue;
      const refs = extractMemoryPathRefs({ sourceExcerpt: trimmed });
      for (const { ref, isUrlField } of refs) {
        if (isUrlField) {
          if (this.isExcluded({ url: ref })) return true;
        } else {
          const urlCand = extractUrlCandidateFromRef(ref);
          if (urlCand && this.isExcluded({ url: urlCand })) return true;
        }
      }
      for (const { ref, isUrlField } of refs) {
        if (!isUrlField && this.isExcluded({ path: ref })) return true;
      }
    }
    return false;
  }

  /** Evaluates whether an episodic record references an excluded app, URL, or path across metadata and text fields. */
  isEpisodeExcluded(episode: {
    activeApp?: string;
    summary?: string;
    context?: {
      windowTitle?: string;
      fileUri?: string;
      calendarEvent?: string;
      participants?: readonly string[];
      transcriptExcerpt?: string;
      url?: string;
    };
  }): boolean {
    if (
      this.isExcluded({
        app: episode.activeApp,
        title: episode.context?.windowTitle,
        url: episode.context?.url,
        path: episode.context?.fileUri,
      })
    ) {
      return true;
    }
    const ctx = episode.context;
    const pathAndUrlTags: string[] = [];
    if (episode.activeApp) pathAndUrlTags.push(`app:${episode.activeApp}`);
    if (ctx?.url) pathAndUrlTags.push(`url:${ctx.url}`);
    if (ctx?.fileUri) pathAndUrlTags.push(`path:${ctx.fileUri}`);
    if (pathAndUrlTags.length > 0 && this.isMemoryExcluded({ tags: pathAndUrlTags })) {
      return true;
    }
    for (const fieldText of [
      episode.summary,
      ctx?.windowTitle,
      ctx?.fileUri,
      ctx?.calendarEvent,
      ctx?.transcriptExcerpt,
      ctx?.url,
      ...(ctx?.participants ?? []),
    ]) {
      const trimmed = fieldText?.trim();
      if (!trimmed) continue;
      if (this.isMemoryExcluded({ text: trimmed, sourceExcerpt: trimmed })) {
        return true;
      }
    }
    return false;
  }

  /** Merges all excluded app names into an existing `skip()` array for `ScreenWatch` / `NoticeWatch`. */
  mergeSkipApps(baseSkip: readonly string[] = []): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    const push = (val: string): void => {
      const clean = val.trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(clean);
    };
    for (const item of baseSkip) push(item);
    for (const rule of [...LOCKED_DEFAULT_EXCLUSION_RULES, ...this.customRules]) {
      for (const app of rule.apps) push(app);
    }
    return out;
  }

  /** Filters notification records so excluded apps never reach memory or model context. */
  filterNotices<T extends { app: string }>(notices: readonly T[]): T[] {
    return notices.filter((notice) => !this.isExcluded({ app: notice.app }));
  }
}

export interface PrivacySignalBuckets {
  paths: Set<string>;
  urls: Set<string>;
  apps: Set<string>;
  titles: Set<string>;
  dataKinds: Set<string>;
}

/**
 * Recursively extracts path, URL, app, window-title, and command signals from arbitrary
 * prompts, tool inputs/outputs, or message payloads for `ExclusionPolicy` & `DataRoutingPolicy`.
 */
/**
 * Secret files a path glob in a message could reach. Each is excluded by the locked
 * rules above (`tests/privacyListsAgree.test.ts` checks that), so a glob that matches
 * one is treated as naming it: `~/.ss?/id_*` names `~/.ssh/id_rsa`.
 */
export const SECRET_SAMPLE_PATHS: readonly string[] = [
  "~/.ssh/id_rsa",
  "~/.ssh/id_ed25519",
  "~/.ssh/id_ecdsa",
  "~/.ssh/config",
  "~/.gnupg/secring.gpg",
  "~/.gnupg/private-keys-v1.d/key.key",
  "~/.aws/credentials",
  "~/.aws/config",
  "~/.azure/accessTokens.json",
  "~/.kube/config",
  "~/.password-store/site.gpg",
  "~/.cache/huggingface/token",
  "~/.huggingface/token",
  "~/.codex/auth.json",
  "~/.claude/credentials.json",
  "~/.gemini/oauth_creds.json",
  "~/.openai/token.json",
  "~/.anthropic/auth.json",
  "~/.my.cnf",
  "~/.pgpass",
  "~/.netrc",
  "~/.npmrc",
  "~/.pypirc",
  "~/.docker/config.json",
  "~/.git-credentials",
  "~/.config/gh/hosts.yml",
  "~/.config/glab-cli/config.yml",
  "~/.config/gcloud/credentials.db",
  "~/.terraform.d/credentials.tfrc.json",
  "~/.cargo/credentials.toml",
  "~/.vault-token",
  "~/.s3cfg",
  "~/.boto",
  "~/.rclone/rclone.conf",
  "~/.local/share/keyrings/login.keyring",
  "~/.env",
  "~/.env.local",
  "~/project/.env",
  "~/key.pem",
  "~/server.key",
  "~/cert.p12",
  "~/cert.pfx",
  "~/vault.kdbx",
  "~/secret.age",
];

/** Home directories a glob written from `/` could stand for. */
const SAMPLE_HOME_PREFIXES: readonly string[] = ["/home/user", "/Users/user", "/root"];

/** A shell-style glob (`*`, `**`, `?`, `[…]`, `{a,b}`) as an anchored regular expression. */
function shellGlobToRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob.charAt(i);
    if (ch === "*") {
      if (glob.charAt(i + 1) === "*") {
        source += ".*";
        i += 1;
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else if (ch === "[") {
      const close = glob.indexOf("]", i + 2);
      if (close < 0) {
        source += "\\[";
        continue;
      }
      const body = glob
        .slice(i + 1, close)
        .replace(/^!/, "^")
        .replace(/\\/g, "\\\\");
      source += `[${body}]`;
      i = close;
    } else if (ch === "{") {
      const close = glob.indexOf("}", i + 1);
      if (close < 0) {
        source += "\\{";
        continue;
      }
      const options = glob
        .slice(i + 1, close)
        .split(",")
        .map((option) => option.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      source += `(?:${options.join("|")})`;
      i = close;
    } else {
      source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

/** The `SECRET_SAMPLE_PATHS` a path glob found in a message would match. */
export function secretPathsReachedByGlob(rawPath: string): string[] {
  if (!/[*?[{]/.test(rawPath)) return [];
  const glob = expandWindowsEnvPathPrefix(rawPath.trim().replace(/\\/g, "/"));
  let re: RegExp;
  try {
    re = shellGlobToRegExp(glob);
  } catch {
    return [];
  }
  return SECRET_SAMPLE_PATHS.filter((sample) => {
    if (glob.startsWith("~/")) return re.test(sample);
    if (!glob.startsWith("/")) return false;
    return SAMPLE_HOME_PREFIXES.some((home) => re.test(`${home}${sample.slice(1)}`));
  });
}

export function collectPrivacySignalsFromValue(
  value: unknown,
  buckets: PrivacySignalBuckets,
  options: {
    treatStringsAsTitles?: boolean;
    scanAppsInStrings?: boolean;
    scanDomainCandidates?: boolean;
    exclusionPolicy?: ExclusionPolicy;
    depth?: number;
    seen?: WeakSet<object>;
  } = {},
): void {
  const depth = options.depth ?? 0;
  if (depth > 16 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return;
    for (const ref of extractMemoryPathRefs({ sourceExcerpt: text })) {
      if (ref.isUrlField) {
        buckets.urls.add(ref.ref);
      } else {
        buckets.paths.add(ref.ref);
        for (const secret of secretPathsReachedByGlob(ref.ref)) buckets.paths.add(secret);
        const urlCand = extractUrlCandidateFromRef(ref.ref);
        if (urlCand) buckets.urls.add(urlCand);
      }
    }
    for (const m of text.match(/https?:\/\/[^\s<>"')\]]+/gi) ?? []) {
      buckets.urls.add(m);
    }
    const decodedText = text.includes("%") ? safePercentDecode(text).trim() : "";
    if (options.scanDomainCandidates) {
      const domainSources =
        decodedText && decodedText !== text ? [text, decodedText] : [text];
      for (const src of domainSources) {
        for (const { candidate, line, candStart, candEnd } of scanDomainCandidateMatches(src)) {
          if (isUrlUserinfoDomainMatch(line, candStart, candEnd)) continue;
          if (isEmailAddressDomainMatch(line, candStart, candidate)) continue;
          if (
            isBankingHostname(candidate.split(/[/:?#\\]/, 1)[0] ?? "") ||
            options.exclusionPolicy?.isExcluded({ url: candidate })
          ) {
            buckets.urls.add(candidate);
          }
        }
      }
    }
    if (options.treatStringsAsTitles) {
      buckets.titles.add(text);
    }
    if (options.scanAppsInStrings) {
      const lower = text.toLowerCase();
      const lowerDecoded = decodedText && decodedText !== text ? decodedText.toLowerCase() : "";
      for (const appName of CANONICAL_PRIVATE_APPS) {
        if (lower.includes(appName) || (lowerDecoded && lowerDecoded.includes(appName))) {
          buckets.apps.add(appName);
        }
      }
      if (options.exclusionPolicy) {
        for (const rule of options.exclusionPolicy.listRules()) {
          for (const appName of rule.apps) {
            const trimmedApp = appName.trim();
            if (!trimmedApp) continue;
            const lowerApp = trimmedApp.toLowerCase();
            if (lower.includes(lowerApp) || (lowerDecoded && lowerDecoded.includes(lowerApp))) {
              buckets.apps.add(trimmedApp);
            }
          }
        }
      }
    }
    if (
      depth < 16 &&
      text.length <= 128_000 &&
      ((text.startsWith("{") && text.endsWith("}")) ||
        (text.startsWith("[") && text.endsWith("]")))
    ) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed !== null && typeof parsed === "object") {
          collectPrivacySignalsFromValue(parsed, buckets, {
            ...options,
            depth: depth + 1,
          });
        }
      } catch {
        // Ignore invalid JSON; raw string scanning above still applies.
      }
    }
    return;
  }
  if (typeof value === "object") {
    const seen = options.seen ?? new WeakSet<object>();
    if (seen.has(value)) return;
    seen.add(value);
    const nextOptions = options.seen ? options : { ...options, seen };
    if (Array.isArray(value)) {
      for (const item of value) {
        collectPrivacySignalsFromValue(item, buckets, { ...nextOptions, depth: depth + 1 });
      }
      return;
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const lowerKey = key.toLowerCase();
      if (typeof entry === "string") {
        const val = entry.trim();
        if (!val) continue;
        if (
          /^(path|file|dir|directory|target|cwd|destination|source|filename|file_?path)$/.test(
            lowerKey,
          )
        ) {
          buckets.paths.add(val);
          const normFileUri = normalizeFileUriCandidate(val);
          if (normFileUri && normFileUri !== val) {
            buckets.paths.add(normFileUri);
          }
          const urlCand = extractUrlCandidateFromRef(val);
          if (urlCand) buckets.urls.add(urlCand);
        } else if (/^(url|href|link|origin|site|domain|uri)$/.test(lowerKey)) {
          const normFileUri = normalizeFileUriCandidate(val);
          if (normFileUri !== null) buckets.paths.add(normFileUri);
          else if (/^file:/i.test(val)) buckets.paths.add(val);
          else buckets.urls.add(val);
        } else if (/^(app|appname|application|program|process|binary|exe|executable)$/.test(lowerKey)) {
          buckets.apps.add(val);
        } else if (/^(title|window|windowtitle|subject)$/.test(lowerKey)) {
          buckets.titles.add(val);
          buckets.apps.add(val);
        }
        if (lowerKey === "command" || lowerKey === "cmd") {
          buckets.dataKinds.add("command");
        }
      }
      collectPrivacySignalsFromValue(entry, buckets, {
        ...nextOptions,
        depth: depth + 1,
        scanAppsInStrings:
          options.scanAppsInStrings === true ||
          lowerKey === "command" ||
          lowerKey === "cmd" ||
          lowerKey === "window" ||
          lowerKey === "windows" ||
          lowerKey === "app" ||
          lowerKey === "title",
      });
    }
  }
}

export function collectOffMachinePrivacySignals(
  values: readonly unknown[],
  buckets: PrivacySignalBuckets,
  exclusionPolicy?: ExclusionPolicy | null,
): void {
  for (const val of values) {
    if (val === undefined || val === null) continue;
    collectPrivacySignalsFromValue(val, buckets, {
      treatStringsAsTitles: true,
      scanAppsInStrings: true,
      scanDomainCandidates: true,
      ...(exclusionPolicy ? { exclusionPolicy } : {}),
    });
  }
}

export function findExclusionPolicyViolation(
  buckets: PrivacySignalBuckets,
  exclusionPolicy: ExclusionPolicy,
): { field: "path" | "url" | "app" | "title"; value: string; reason: string } | null {
  for (const p of buckets.paths) {
    if (exclusionPolicy.isExcluded({ path: p })) {
      return {
        field: "path",
        value: p,
        reason: `Excluded path cannot be disclosed to off-machine model: ${p}`,
      };
    }
  }
  for (const u of buckets.urls) {
    if (exclusionPolicy.isExcluded({ url: u })) {
      return {
        field: "url",
        value: u,
        reason: `Excluded URL cannot be disclosed to off-machine model: ${u}`,
      };
    }
  }
  for (const app of buckets.apps) {
    if (exclusionPolicy.isExcluded({ app })) {
      return {
        field: "app",
        value: app,
        reason: `Excluded application cannot be disclosed to off-machine model: ${app}`,
      };
    }
  }
  for (const title of buckets.titles) {
    if (exclusionPolicy.isExcluded({ title })) {
      return {
        field: "title",
        value: title,
        reason: `Excluded window title cannot be disclosed to off-machine model: ${title}`,
      };
    }
  }
  return null;
}
