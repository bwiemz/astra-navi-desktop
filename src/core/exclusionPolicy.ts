import { existsSync, readdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";
import { isBankPageHost } from "./bankingSites.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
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
} from "./privacyDefaults.ts";
import { expandWindowsEnvPathPrefix, safePercentDecode } from "./riskRules.ts";
import {
  SAMPLE_HOME_PREFIXES,
  canonicalSync,
  cloneRule,
  decodeAndNormalizePathInput,
  decodeFileUrlInput,
  expandUrlPatternIpv6Hosts,
  globToRegExp,
  normalizePosix,
  realizeGlobPrefix,
  shellGlobToRegExp,
  urlGlobToRegExp,
  validateAppPattern,
  validatePathPattern,
  validateUrlPattern,
} from "./exclusionPolicy/pathPatterns.ts";
import {
  extractDomainCandidates,
  extractUrlCandidateFromRef,
  isEmailAddressDomainMatch,
  isFileOrUrlToken,
  isUrlUserinfoDomainMatch,
  scanDomainCandidateMatches,
  stripTrailingRefPunctuation,
} from "./exclusionPolicy/refHelpers.ts";
import {
  extractMemoryPathRefs,
  getCrossSlashAtPlusVariants,
} from "./exclusionPolicy/refExtraction.ts";
import { matchesExcludedUrl } from "./exclusionPolicy/urlMatching.ts";
import {
  persistExclusions,
  readPersistedExclusions,
  type ExclusionPersistenceContext,
} from "./exclusionPolicy/persistence.ts";
import type {
  ExclusionPolicyOptions,
  ExclusionRule,
  ExclusionRuleInput,
  ExclusionTarget,
  MemoryRefTarget,
  PrivacySignalBuckets,
} from "./exclusionPolicy/types.ts";

export type {
  ExclusionPolicyOptions,
  ExclusionRule,
  ExclusionRuleInput,
  ExclusionTarget,
  MemoryRefTarget,
  PrivacySignalBuckets,
};

export {
  stripTrailingRefPunctuation,
  extractUrlCandidateFromRef,
  extractDomainCandidates,
  getCrossSlashAtPlusVariants,
  extractMemoryPathRefs,
};

/** The user's own rules, sealed; top-level in the data folder so key rotation re-seals it. */
export const EXCLUSIONS_FILE = "exclusions.enc";
/** Where versions before this one kept them, readable. Moved in once, then deleted. */
const LEGACY_EXCLUSIONS_FILE = "exclusions.json";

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
    reason:
      "Banking and financial sites are permanently excluded. In a browser, the pages of over a thousand more banks are not looked at either.",
    locked: true,
    createdAt: "1970-01-01T00:00:00.000Z",
  },
];

const LOCKED_RULE_IDS = new Set(LOCKED_DEFAULT_EXCLUSION_RULES.map((r) => r.id));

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

  private persistenceContext(): ExclusionPersistenceContext {
    return {
      dataDir: this.dataDir,
      exclusionsFile: this.exclusionsFile,
      sealedFileName: EXCLUSIONS_FILE,
      encryptedStore: this.encryptedStore,
    };
  }

  private loadPersisted(): void {
    const persisted = readPersistedExclusions(this.persistenceContext());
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
    persistExclusions(this.persistenceContext(), this.customRules);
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

  private matchesApp(app: string, includeLocked = true): boolean {
    const trimmed = app.trim();
    if (!trimmed) return false;
    const decoded = safePercentDecode(trimmed).trim();
    if (includeLocked && (isPrivateAppName(trimmed) || isPrivateAppName(decoded))) return true;
    const variants =
      decoded && decoded !== trimmed
        ? [trimmed.toLowerCase(), decoded.toLowerCase()]
        : [trimmed.toLowerCase()];
    const rules = includeLocked
      ? [...LOCKED_DEFAULT_EXCLUSION_RULES, ...this.customRules]
      : this.customRules;
    for (const rule of rules) {
      for (const pattern of rule.apps) {
        const lowerPat = pattern.toLowerCase();
        if (variants.some((v) => v === lowerPat || v.includes(lowerPat))) {
          return true;
        }
      }
    }
    return false;
  }

  private matchesPath(rawPath: string, includeLocked = true): boolean {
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
    const rules = includeLocked
      ? [...LOCKED_DEFAULT_EXCLUSION_RULES, ...this.customRules]
      : this.customRules;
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
      for (const rule of rules) {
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

  private matchesUrl(rawUrl: string, includeLocked = true, isBankHost = isBankingHostname): boolean {
    return matchesExcludedUrl(rawUrl, {
      rules: includeLocked
        ? [...LOCKED_DEFAULT_EXCLUSION_RULES, ...this.customRules]
        : this.customRules,
      urlRegExpsFor: (glob) => this.urlRegExpsFor(glob),
      matchesPath: (rawPath) => this.matchesPath(rawPath, includeLocked),
      isBankHost: includeLocked ? isBankHost : null,
    });
  }

  private matchesTitle(title: string, includeLocked = true, notABank = false): boolean {
    const clean = title.trim();
    if (!clean) return false;
    if (includeLocked && isPrivateWindowTitle(clean)) return true;
    if (includeLocked && !notABank && isBankingWindowTitle(clean)) return true;
    const decoded = safePercentDecode(clean).trim();
    const variants = decoded && decoded !== clean ? [clean, decoded] : [clean];
    const rules = includeLocked
      ? [...LOCKED_DEFAULT_EXCLUSION_RULES, ...this.customRules]
      : this.customRules;
    for (const variant of variants) {
      const lower = variant.toLowerCase();
      for (const rule of rules) {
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
    if (target.app !== undefined && this.matchesApp(target.app, true)) return true;
    if (target.title !== undefined && this.matchesTitle(target.title, true, target.notABank)) {
      return true;
    }
    if (target.path !== undefined && this.matchesPath(target.path, true)) return true;
    if (target.url !== undefined && this.matchesUrl(target.url, true)) return true;
    if (
      target.browserAt !== undefined &&
      this.matchesUrl(target.browserAt, true, isBankPageHost)
    ) {
      return true;
    }
    return false;
  }

  /** Evaluates whether a target matches a user-configured custom exclusion rule (excluding locked defaults). */
  isCustomExcluded(target: ExclusionTarget): boolean {
    if (this.customRules.length === 0) return false;
    if (target.app !== undefined && this.matchesApp(target.app, false)) return true;
    if (target.title !== undefined && this.matchesTitle(target.title, false)) return true;
    if (target.path !== undefined && this.matchesPath(target.path, false)) return true;
    if (target.url !== undefined && this.matchesUrl(target.url, false)) return true;
    if (target.browserAt !== undefined && this.matchesUrl(target.browserAt, false)) return true;
    return false;
  }

  /**
   * Checks whether recursively walking `rawDirPath` (e.g. `grep -r SSN .`, `find .`) would enter
   * any user-configured custom path exclusion rule (such as `taxes/**`). Returns the matched
   * custom pattern, or `null` when no custom excluded path lives inside `rawDirPath`.
   */
  findCustomExcludedPathUnder(rawDirPath: string): string | null {
    if (this.customRules.length === 0) return null;
    const trimmed = rawDirPath.trim();
    if (!trimmed) return null;
    const { logical, real } = canonicalSync(trimmed, this.home, this.workspace);
    const dirVariants = Array.from(
      new Set([
        normalizePosix(logical, this.caseInsensitivePaths),
        normalizePosix(real, this.caseInsensitivePaths),
      ]),
    );
    const normWorkspace = normalizePosix(
      canonicalSync(this.workspace, this.home, this.workspace).logical,
      this.caseInsensitivePaths,
    );
    const normHome = normalizePosix(
      canonicalSync(this.home, this.home, this.workspace).logical,
      this.caseInsensitivePaths,
    );

    const isSameOrUnderDir = (candidatePath: string, dir: string): boolean => {
      if (candidatePath === dir) return true;
      const prefix = dir === "/" ? "/" : `${dir}/`;
      return candidatePath.startsWith(prefix);
    };

    const globMatchesInsideRealDir = (rootDir: string, regexes: readonly RegExp[]): boolean => {
      if (!existsSync(rootDir)) return false;
      const queue: { dir: string; depth: number }[] = [{ dir: rootDir, depth: 0 }];
      let visited = 0;
      const maxVisited = 10_000;
      const maxDepth = 32;
      let truncated = false;
      while (queue.length > 0) {
        if (visited >= maxVisited) {
          truncated = true;
          break;
        }
        const current = queue.shift();
        if (!current) break;
        let entries;
        try {
          entries = readdirSync(current.dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          visited += 1;
          const full = join(current.dir, entry.name);
          const normEntry = normalizePosix(full, this.caseInsensitivePaths);
          const probe = `${normEntry}/__astra_excl_probe__`;
          if (regexes.some((re) => re.test(normEntry) || re.test(probe))) {
            return true;
          }
          if (entry.isDirectory()) {
            if (current.depth < maxDepth && visited < maxVisited) {
              queue.push({ dir: full, depth: current.depth + 1 });
            } else {
              truncated = true;
            }
          }
          if (visited >= maxVisited) {
            truncated = true;
            break;
          }
        }
      }
      // Fail closed if the directory tree exceeded the scan budget without proving absence.
      return truncated;
    };

    const segmentGlobMatches = (patSeg: string, dirSeg: string): boolean => {
      if (patSeg === "*" || patSeg === "**") return true;
      if (!/[*?[]/.test(patSeg)) return patSeg === dirSeg;
      return shellGlobToRegExp(patSeg).test(dirSeg);
    };

    const dirCouldContainPatternMatch = (normPat: string, dir: string): boolean => {
      const patSegs = normPat.split("/").filter(Boolean);
      const dirSegs = dir.split("/").filter(Boolean);
      for (let i = 0; i < dirSegs.length; i += 1) {
        const pSeg = patSegs[i];
        if (pSeg === undefined) return false;
        if (pSeg === "**") return true;
        const dSeg = dirSegs[i] ?? "";
        if (!segmentGlobMatches(pSeg, dSeg)) return false;
      }
      return true;
    };

    for (const rule of this.customRules) {
      for (const glob of rule.paths) {
        const expanded = decodeAndNormalizePathInput(glob, this.home);
        const rawPattern = expanded.replace(/\\/g, "/");
        const regexes = this.pathRegExpsFor(glob);
        if (rawPattern.startsWith("**/")) {
          if (existsSync(real)) {
            if (globMatchesInsideRealDir(real, regexes)) return glob;
          } else if (dirVariants.some((d) => d === normWorkspace || d === normHome)) {
            return glob;
          }
          continue;
        }
        const candidates = [rawPattern];
        const realized = realizeGlobPrefix(glob, this.home, this.workspace);
        if (realized) candidates.push(realized.replace(/\\/g, "/"));
        for (const cand of candidates) {
          let resolvedPattern = cand;
          if (!resolvedPattern.startsWith("/") && !/^[a-zA-Z]:\//.test(resolvedPattern)) {
            resolvedPattern = `${normWorkspace}/${resolvedPattern}`;
          }
          resolvedPattern = posix.normalize(resolvedPattern).replace(/(?<!\/)\/+$/, "") || "/";
          const normPat = this.caseInsensitivePaths
            ? resolvedPattern.toLowerCase()
            : resolvedPattern;
          const wildcardIdx = normPat.search(/[*?[]/);
          const staticRaw = wildcardIdx === -1 ? normPat : normPat.slice(0, wildcardIdx);
          const staticPrefix =
            wildcardIdx === -1
              ? staticRaw
              : staticRaw.endsWith("/")
                ? staticRaw.slice(0, -1) || "/"
                : staticRaw.slice(0, staticRaw.lastIndexOf("/")) || "/";
          for (const dir of dirVariants) {
            if (isSameOrUnderDir(staticPrefix, dir)) {
              return glob;
            }
            if (
              wildcardIdx !== -1 &&
              isSameOrUnderDir(dir, staticPrefix) &&
              dirCouldContainPatternMatch(normPat, dir)
            ) {
              const probe = `${dir}/__astra_excl_probe__`;
              if (regexes.some((re) => re.test(dir) || re.test(probe))) {
                return glob;
              }
              if (!existsSync(real) || globMatchesInsideRealDir(real, regexes)) {
                return glob;
              }
            }
          }
        }
      }
    }
    return null;
  }

  /** Scans arbitrary text (window titles, OCR, DOM, control values) for an excluded URL or domain. */
  findTextExcludedUrl(text: string): string | null {
    return this.findTextExcludedUrlInternal(text, true);
  }

  /**
   * Scans free-form screen/OCR/control text for URLs matching ONLY user-configured custom URL
   * exclusion rules (never triggering locked banking defaults on incidental mentions in docs/pages).
   */
  findCustomTextExcludedUrl(text: string): string | null {
    if (!this.customRules.some((r) => r.urls.length > 0)) return null;
    return this.findTextExcludedUrlInternal(text, false);
  }

  private findTextExcludedUrlInternal(text: string, includeLocked: boolean): string | null {
    const clean = text.trim();
    if (!clean) return null;
    const check = (url: string): boolean =>
      includeLocked ? this.isExcluded({ url }) : this.isCustomExcluded({ url });
    for (const rawUrl of clean.match(/https?:\/\/[^\s<>"')\]]+/gi) ?? []) {
      const trimmed = stripTrailingRefPunctuation(rawUrl);
      if (trimmed && check(trimmed)) return trimmed;
    }
    const decoded = clean.includes("%") ? safePercentDecode(clean).trim() : "";
    const sources = decoded && decoded !== clean ? [clean, decoded] : [clean];
    for (const src of sources) {
      for (const { candidate, line, candStart, candEnd } of scanDomainCandidateMatches(src)) {
        if (isUrlUserinfoDomainMatch(line, candStart, candEnd)) continue;
        if (isEmailAddressDomainMatch(line, candStart, candidate)) continue;
        if (check(candidate)) return candidate;
      }
    }
    return null;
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
            isBankingHostname(candidate.split(/[/:?#\\]/, 1)[0] ?? "", candidate) ||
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
