import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join, parse, posix, resolve, sep } from "node:path";
import { normalizeFileUriCandidate } from "../privacyDefaults.ts";
import { decodeFileUriInput, expandWindowsEnvPathPrefix, safePercentDecode } from "../riskRules.ts";
import { memoInPathCheckScope } from "../pathCheckMemo.ts";
import { nameOnAnotherMachineSync } from "../pathIdentity.ts";
import type { ExclusionRule } from "./types.ts";

export const CATCH_ALL_PATH_PATTERNS = new Set([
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

export const CATCH_ALL_URL_PATTERNS = new Set([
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

export function validateAppPattern(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("ExclusionPolicy app pattern cannot be empty.");
  }
  if (trimmed === "*" || trimmed === "**" || trimmed === "*.*") {
    throw new Error(`Refused catch-all app exclusion pattern "${raw}".`);
  }
  return trimmed;
}

export function collapseTrailingGlobs(p: string): string {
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

export const FILE_URI_PREFIX_RE =
  /^file:(?:\/\/|[\\/]|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i;

export function decodeFileUrlInput(raw: string): string {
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

export function validatePathPattern(raw: string, home: string, workspace = home): string {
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

export function validateUrlPattern(raw: string): string {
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

export function decodeAndNormalizePathInput(rawPath: string, home: string): string {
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
export function canonicalSync(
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

/**
 * What stands at `path`, a link not followed. The folders above many names are the same few, so
 * in a batch of checks each is asked about once.
 */
function entryKindSync(path: string): "link" | "other" | "missing" | "unreadable" {
  return memoInPathCheckScope("exclusion-entry", path, () => {
    try {
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (st === undefined) return "missing";
      return st.isSymbolicLink() ? "link" : "other";
    } catch (err) {
      return (err as NodeJS.ErrnoException | null)?.code === "ENOTDIR" ? "missing" : "unreadable";
    }
  });
}

export function walkCanonicalSync(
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
    const entry = entryKindSync(candidate);
    if (entry === "missing") {
      missingDepth = 1;
      if (dotDotCount === 0 && queue.length > 0) {
        resolvedSegs.push(...queue);
        break;
      }
      continue;
    }
    if (entry === "link") {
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

export function normalizePosix(p: string, caseInsensitive: boolean): string {
  const s = p.replace(/\\/g, "/").split(sep).join("/").replace(/(?<!\/)\/+$/, "") || "/";
  return caseInsensitive ? s.toLowerCase() : s;
}

export function realizeGlobPrefix(rawGlob: string, home: string, workspace: string): string | null {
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

export function globToRegExp(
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

export function urlGlobToRegExp(rawGlob: string): RegExp {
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

export function cloneRule(rule: ExclusionRule): ExclusionRule {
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
export function trimTrailing(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

export function safePercentDecodeNonWs(raw: string, maxPasses = 64): string {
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

export function decodeAtRuns(raw: string): string {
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

export function expandBracketedIpv6HostForms(bracketHost: string): string[] {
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

export function expandUrlPatternIpv6Hosts(rawPat: string): string[] {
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

export const WINDOWS_ENV_PATH_PREFIX_RE =
  /^(?:%(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)%|\$(?:env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)|\{env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\}))[\\/]/i;

export function urlPatternHasExplicitPort(pattern: string): boolean {
  const afterScheme = pattern.trim().replace(/^[a-z*][a-z0-9+.-]*:\/\//i, "");
  const authority = afterScheme.split(/[/?#\\]/, 1)[0] ?? "";
  return /:\d+$|:\*$/.test(authority);
}

/** Home directories a glob written from `/` could stand for. */
export const SAMPLE_HOME_PREFIXES: readonly string[] = ["/home/user", "/Users/user", "/root"];

/** A shell-style glob (`*`, `**`, `?`, `[…]`, `{a,b}`) as an anchored regular expression. */
export function shellGlobToRegExp(glob: string): RegExp {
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
