import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join, posix, resolve, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isBankPageHost } from "./bankingSites.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { nameOnAnotherMachineSync } from "./pathIdentity.ts";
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
import {
  isAtOrUnder,
  isFolder,
  isInDependency,
  isThere,
  PrivateFolders,
  segmentsBelow,
  STRETCH_MS,
  type FolderLook,
  type NamedPlace,
  type PlaceMatcher,
  type PrivateFolderOptions,
  type PrivatePlace,
  type PrivatePlacesFound,
} from "./exclusionPolicy/privateFolders.ts";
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

/** Names known to be clear that are kept while one command's files are gone through. */
const MAX_CLEAR_NAMES = 100_000;

/** Folders above a path that are compared with the rules, from the top. */
const MOST_ABOVE = 100;

/** Where a rule about paths applies. */
interface RulePlace {
  /** As the user wrote it. */
  pattern: string;
  /** True when it can name several places, to be looked up under `folder`. */
  wildcard: boolean;
  /** The folder the rule spells out, or the last one before its first wildcard. */
  folder: string;
  /** `folder` as paths are compared; null for a rule about any folder at all (`**` first). */
  at: string | null;
  /** True for a rule about everything in the folder it spells out. */
  whole: boolean;
  /** Of a rule with a wildcard, what follows on `folder`: without the `/**` at its end. */
  rest: string;
}

/** A pattern without the "and all that is in it" at its end. */
function withoutTail(pattern: string): string {
  return pattern.replace(/(?:\/\*\*)+\/?$|\/+$/, "");
}

const LOCKED_RULE_IDS = new Set(LOCKED_DEFAULT_EXCLUSION_RULES.map((r) => r.id));

/** What of a note the rules look at. `id`: it is a stored one, asked about again and again. */
interface MemoryToCheck {
  id?: string;
  sourceUri?: string;
  sourceExcerpt?: string;
  tags?: readonly string[];
  text?: string;
  points?: readonly string[];
  reason?: string;
  value?: string;
  subject?: string;
  field?: string;
}

interface KeptVerdict {
  rulesVersion: number;
  fields: readonly (string | undefined)[];
  /** Every path looked up on disk for the answer, and where it led. */
  paths: ReadonlyMap<string, string>;
  excluded: boolean;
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
  private rulesVersion = 0;
  /** Weak: what is kept of a note or an edge goes with it. */
  private readonly verdicts = new WeakMap<object, KeptVerdict>();
  /** The paths looked up so far for the verdict being worked out, when it is to be kept. */
  private pathsLookedUp: Map<string, string> | null = null;
  private readonly compiledPathRegexes = new Map<string, RegExp[]>();
  private readonly compiledUrlRegexes = new Map<string, RegExp[]>();
  private readonly changeListeners = new Set<() => void>();
  private readonly folderOptions: PrivateFolderOptions;
  private folders: PrivateFolders | null = null;
  private knownRulePlaces: readonly RulePlace[] | null = null;
  private wildcardRules: { patterns: ReadonlySet<string>; any: RegExp } | null = null;

  constructor(options: ExclusionPolicyOptions = {}) {
    this.home = options.home ?? homedir();
    this.workspace = options.workspace ?? this.home;
    this.dataDir = options.dataDir ? resolve(options.dataDir) : null;
    this.encryptedStore = options.encryptedStore ?? null;
    this.folderOptions = options.folderSearch ?? {};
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

  private pathRegExpsFor(glob: string, ignoreCase = this.caseInsensitivePaths): RegExp[] {
    const key = ignoreCase === this.caseInsensitivePaths ? glob : `any case\0${glob}`;
    let regexes = this.compiledPathRegexes.get(key);
    if (!regexes) {
      const primary = globToRegExp(glob, this.home, this.workspace, ignoreCase);
      regexes = [primary];
      const realized = realizeGlobPrefix(glob, this.home, this.workspace);
      if (realized) {
        const secondary = globToRegExp(realized, this.home, this.workspace, ignoreCase);
        if (secondary.source !== primary.source) {
          regexes.push(secondary);
        }
      }
      this.compiledPathRegexes.set(key, regexes);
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
    this.rulesVersion += 1;
    this.folders = null;
    this.knownRulePlaces = null;
    this.wildcardRules = null;
    for (const listener of [...this.changeListeners]) {
      try {
        listener();
      } catch {
        // A listener's own fault must not undo or hide the rule change.
      }
    }
  }

  listRules(): ExclusionRule[] {
    return [...LOCKED_DEFAULT_EXCLUSION_RULES.map(cloneRule), ...this.customRules.map(cloneRule)];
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

  private matchesPath(rawPath: string, includeLocked = true, lostCase = false): boolean {
    return this.pathRuleFor(rawPath, includeLocked, { lostCase }) !== null;
  }

  /**
   * The pattern of the first rule that names `rawPath`: as a `place` also of one that names what
   * is in it or a folder it is in, with `lostCase` in any case (see `isExcluded`), and with
   * `asWritten` by its name alone, without a look at where links lead.
   */
  private pathRuleFor(
    rawPath: string,
    includeLocked: boolean,
    {
      lostCase = false,
      place = false,
      asWritten = false,
    }: { lostCase?: boolean; place?: boolean; asWritten?: boolean } = {},
  ): string | null {
    const trimmed = rawPath.trim();
    if (!trimmed) return null;
    const candidates = new Set<string>([trimmed]);
    for (const v of asWritten ? [] : getCrossSlashAtPlusVariants(trimmed)) {
      candidates.add(v);
    }
    if (process.platform !== "win32") {
      const decoded = decodeFileUrlInput(trimmed)
        .trim()
        .replace(/^\/([a-zA-Z]:[\\/])/, "$1");
      for (const item of [...candidates, decoded]) {
        if (/^[A-Za-z]:/.test(item)) {
          const stripped = item.replace(/^[A-Za-z]:/, "");
          if (stripped) candidates.add(stripped);
        }
      }
    }
    const ignoreCase = lostCase || this.caseInsensitivePaths;
    const rules = includeLocked
      ? [...LOCKED_DEFAULT_EXCLUSION_RULES, ...this.customRules]
      : this.customRules;
    for (const candidate of candidates) {
      const expanded = decodeAndNormalizePathInput(candidate, this.home);
      const { logical, real } = asWritten
        ? { logical: resolve(this.workspace, expanded), real: resolve(this.workspace, expanded) }
        : canonicalSync(candidate, this.home, this.workspace);
      if (!asWritten) this.pathsLookedUp?.set(candidate, real);
      const normLogical = normalizePosix(logical, ignoreCase);
      const normReal = normalizePosix(real, ignoreCase);
      const pathVariants = [normLogical, normReal];
      if (process.platform === "win32" && expanded.startsWith("/")) {
        const posixDirect = normalizePosix(posix.normalize(expanded), ignoreCase);
        if (!pathVariants.includes(posixDirect)) pathVariants.push(posixDirect);
      }
      if (place) {
        for (const path of [...pathVariants]) {
          pathVariants.push(`${path}/__astra_excl_probe__`);
          let end = path.indexOf("/", 1);
          for (let above = 0; end !== -1 && above < MOST_ABOVE; above += 1) {
            pathVariants.push(path.slice(0, end));
            end = path.indexOf("/", end + 1);
          }
        }
      }
      for (const rule of rules) {
        for (const glob of rule.paths) {
          for (const re of this.pathRegExpsFor(glob, ignoreCase)) {
            if (pathVariants.some((p) => re.test(p))) {
              return glob;
            }
          }
        }
      }
    }
    return null;
  }

  private matchesUrl(
    rawUrl: string,
    includeLocked = true,
    lostCase = false,
    isBankHost = isBankingHostname,
  ): boolean {
    return matchesExcludedUrl(rawUrl, {
      rules: includeLocked
        ? [...LOCKED_DEFAULT_EXCLUSION_RULES, ...this.customRules]
        : this.customRules,
      urlRegExpsFor: (glob) => this.urlRegExpsFor(glob),
      matchesPath: (rawPath) => this.matchesPath(rawPath, includeLocked, lostCase),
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

  /**
   * Evaluates whether an app, URL, window title, or file path is excluded by locked or user rules.
   * With `lostCase` the target is a name kept in small letters, which says nothing about the
   * capitals the path had: rules about paths are then matched in any case, on Linux too, so that
   * `~/Private/**` still hides it. That can hide a file of a folder named the same but for case.
   */
  isExcluded(target: ExclusionTarget, options: { lostCase?: boolean } = {}): boolean {
    const lostCase = options.lostCase === true;
    if (target.app !== undefined && this.matchesApp(target.app, true)) return true;
    if (target.title !== undefined && this.matchesTitle(target.title, true, target.notABank)) {
      return true;
    }
    if (target.path !== undefined && this.matchesPath(target.path, true, lostCase)) return true;
    if (target.url !== undefined && this.matchesUrl(target.url, true, lostCase)) return true;
    if (
      target.browserAt !== undefined &&
      this.matchesUrl(target.browserAt, true, lostCase, isBankPageHost)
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

  /** Whether the user's own rules keep `path` private, all that is in it, or a folder it is in. */
  isCustomExcludedPlace(path: string): boolean {
    return this.hasCustomPathRules() && this.pathRuleFor(path, false, { place: true }) !== null;
  }

  /**
   * Whether the user's own rules keep `path` private by its name as it is written. A link that
   * leads to a private place is not seen, nor a path within a text: for more names than can be
   * looked up on disk.
   */
  isCustomExcludedAsWritten(path: string): boolean {
    return this.pathRuleFor(path, false, { asWritten: true }) !== null;
  }

  /** Whether paths that differ only in upper and lower case are the same to the rules. */
  get ignoresCase(): boolean {
    return this.caseInsensitivePaths;
  }

  /** Whether the user made any rule about paths: without one, no folder needs looking through. */
  hasCustomPathRules(): boolean {
    return this.customRules.some((rule) => rule.paths.length > 0);
  }

  /** The user's own rules about paths, as they wrote them. */
  customPathPatterns(): string[] {
    return this.customRules.flatMap((rule) => rule.paths);
  }

  /**
   * The places the user's own path rules (such as `taxes/**`) name inside `rawDirPath`, for a
   * command that reads all of it (`grep -r SSN .`). A rule that spells its folder out counts
   * whether or not the folder is there; one with a wildcard in it is looked up on disk, and the
   * answer says when that could not be finished.
   */
  async findCustomExcludedUnder(rawDirPath: string, how: FolderLook): Promise<PrivatePlacesFound> {
    const trimmed = rawDirPath.trim();
    if (!trimmed || !this.hasCustomPathRules()) return { places: [], complete: true };
    const look = { ...how, since: how.since ?? performance.now() };
    const found = await this.placesUnder(trimmed, look);
    if (found.places.length > 0 || !look.followsLinks) return found;
    const beyond = await this.placesThroughLinks(trimmed, look, new Set());
    return { places: beyond.places, complete: found.complete && beyond.complete };
  }

  /** The private places that links below `dir` lead to, each by the way it is reached there. */
  private async placesThroughLinks(
    dir: string,
    look: FolderLook,
    seen: Set<string>,
  ): Promise<PrivatePlacesFound> {
    const { real } = canonicalSync(dir, this.home, this.workspace);
    const from = normalizePosix(real, this.caseInsensitivePaths);
    seen.add(from);
    const { links, complete } = await this.privateFolders().linksUnder(real, look);
    let all = complete;
    let began = performance.now();
    for (const link of links) {
      if (performance.now() - began > STRETCH_MS) {
        await nextTurn();
        began = performance.now();
      }
      if (performance.now() >= look.until) return { places: [], complete: false };
      const path = normalizePosix(link, this.caseInsensitivePaths);
      const below = segmentsBelow(path, from);
      const target = canonicalSync(link, this.home, this.workspace).real;
      const at = normalizePosix(target, this.caseInsensitivePaths);
      // What is below one of the folders gone through was looked at there.
      if ([...seen].some((folder) => isAtOrUnder(at, folder))) continue;
      const folder = await isFolder(target);
      const rule = [target, ...(folder ? [join(target, "__astra_excl_probe__")] : [])]
        .map((one) => this.pathRuleFor(one, false))
        .find((pattern) => pattern !== null);
      if (rule) {
        const written = link.replaceAll(sep, "/");
        const inDependency = isInDependency(link);
        const place = { path, written, folder, pattern: rule, inDependency };
        if (look.counts?.(below, place) ?? true) return { places: [place], complete: true };
        continue;
      }
      const maxDepth = look.maxDepth === undefined ? undefined : look.maxDepth - below.length;
      if (!folder || (maxDepth !== undefined && maxDepth <= 0)) continue;
      const beyond: FolderLook = {
        until: look.until,
        ...(look.since === undefined ? {} : { since: look.since }),
        ...(look.mayAppear ? { mayAppear: true } : {}),
        ...(maxDepth === undefined ? {} : { maxDepth }),
        counts: (further, place) => look.counts?.([...below, ...further], place) ?? true,
      };
      const found = await this.placesUnder(target, beyond);
      const further =
        found.places.length > 0 ? found : await this.placesThroughLinks(target, beyond, seen);
      if (further.places.length > 0) return further;
      all &&= found.complete && further.complete;
    }
    return { places: [], complete: all };
  }

  private async placesUnder(dir: string, look: FolderLook): Promise<PrivatePlacesFound> {
    const { logical, real } = canonicalSync(dir, this.home, this.workspace);
    const normReal = normalizePosix(real, this.caseInsensitivePaths);
    const dirs = new Set([normalizePosix(logical, this.caseInsensitivePaths), normReal]);
    const places: PrivatePlace[] = [];
    /** Folders to look through, each with the path its places are named from. */
    const toSearch = new Map<string, string>();
    for (const rule of this.rulePlaces()) {
      const { at } = rule;
      const above = at === null ? undefined : [...dirs].find((one) => isAtOrUnder(at, one));
      if (at === null || above === undefined) {
        const reachesIn = at === null || [...dirs].some((one) => isAtOrUnder(one, at));
        if (rule.wildcard && reachesIn) toSearch.set(real, normReal);
      } else if (rule.wildcard) {
        toSearch.set(rule.folder, above);
      } else {
        const absent = !(await isThere(rule.folder));
        if (absent && !look.mayAppear) continue;
        const place: PrivatePlace = {
          path: at,
          written: await this.asOnDisk(rule.folder, at),
          folder: rule.whole || (await isFolder(rule.folder)),
          pattern: rule.pattern,
          inDependency: false,
          ...(absent ? { absent } : {}),
        };
        if (look.counts?.(segmentsBelow(at, above), place) ?? true) places.push(place);
      }
    }
    if (places.length > 0) return { places, complete: true };
    const folders = this.privateFolders();
    let complete = true;
    for (const [folder, from] of toSearch) {
      if (folder !== real && toSearch.has(real)) continue;
      const found = await folders.under(folder, from, look);
      complete &&= found.complete;
      places.push(...found.places);
      if (places.length > 0) break;
    }
    return { places, complete };
  }

  private privateFolders(): PrivateFolders {
    this.folders ??= new PrivateFolders(
      this.wildcardMatcher,
      this.caseInsensitivePaths,
      this.folderOptions,
    );
    return this.folders;
  }

  /**
   * Tells the private place a file below `rawDirPath` is, or is in, by its name from there: for
   * files that need not be on disk. Null when no rule can name anything there.
   */
  privateNamesBelow(rawDirPath: string): ((name: string) => NamedPlace | null) | null {
    const { real } = canonicalSync(rawDirPath.trim(), this.home, this.workspace);
    const top = normalizePosix(real, this.caseInsensitivePaths);
    let reaches = false;
    const named = new Map<string, string>();
    for (const { wildcard, at, pattern } of this.rulePlaces()) {
      if (at !== null && !isAtOrUnder(at, top) && !isAtOrUnder(top, at)) continue;
      if (wildcard || at === null) reaches = true;
      else named.set(at, pattern);
    }
    if (!reaches && named.size === 0) return null;
    const base = real.replaceAll(sep, "/").replace(/\/$/, "");
    const clear = new Set<string>();
    return (name) => {
      // The folders on the way to it, then the file itself.
      for (let end = name.indexOf("/"); ; end = name.indexOf("/", end + 1)) {
        const part = end === -1 ? name : name.slice(0, end);
        if (!clear.has(part)) {
          const written = `${base}/${part}`;
          const path = normalizePosix(written, this.caseInsensitivePaths);
          const pattern = named.get(path) ?? this.wildcardMatcher(path);
          if (pattern !== null) {
            const inDependency = isInDependency(part);
            const place = { path, written, folder: end !== -1, pattern, inDependency };
            return { place, below: part };
          }
          if (clear.size < MAX_CLEAR_NAMES) clear.add(part);
        }
        if (end === -1) return null;
      }
    };
  }

  /**
   * What the user's path rules name in a repository, as paths for git (`:(top,glob)**\/taxes`):
   * all of it, and perhaps more. Empty when they name nothing there, null when git has no way to
   * say what they do.
   */
  privatePathspecs(rawTop: string): string[] | null {
    const { real } = canonicalSync(rawTop.trim(), this.home, this.workspace);
    const written = real.replaceAll(sep, "/").replace(/(?<=.)\/$/, "");
    const top = normalizePosix(real, this.caseInsensitivePaths);
    const how = this.caseInsensitivePaths ? ",icase" : "";
    const specs = new Set<string>();
    for (const { wildcard, folder, at, rest } of this.rulePlaces()) {
      if (at !== null && isAtOrUnder(top, at) && (!wildcard || top !== at)) {
        // All of the repository is private, or it is for the wildcard to say.
        if (wildcard) return null;
        specs.add(":(top)");
      } else if (at === null || isAtOrUnder(at, top)) {
        const way = at === null ? "" : folder.slice(written === "/" ? 1 : written.length + 1);
        if (!wildcard) {
          specs.add(`:(top${/[*?[\\]/.test(way) ? ",literal" : ""}${how})${way}`);
          continue;
        }
        // To git, `**` goes through folders only when it is all of a name.
        if (/[^/]\*\*|\*\*[^/]/.test(rest)) return null;
        const name = [way.replace(/[*?[\\]/g, "\\$&"), rest.replace(/[[\\]/g, "\\$&")]
          .filter(Boolean)
          .join("/");
        specs.add(`:(top,glob${how})${name}`).add(`:(top,glob${how})${name}/**`);
      }
    }
    return [...specs];
  }

  /** `path` with its names as they are on disk, where upper and lower case are the same. */
  private async asOnDisk(path: string, normal: string): Promise<string> {
    if (!this.caseInsensitivePaths || nameOnAnotherMachineSync(path) !== null) return path;
    const real = (await realpath(path).catch(() => path)).replaceAll(sep, "/");
    return normalizePosix(real, true) === normal ? real : path;
  }

  /** The user's path rules as places on disk; see `RulePlace`. */
  private rulePlaces(): readonly RulePlace[] {
    if (this.knownRulePlaces) return this.knownRulePlaces;
    const workspace = canonicalSync(this.workspace, this.home, this.workspace).logical;
    const found: RulePlace[] = [];
    for (const pattern of this.customRules.flatMap((rule) => rule.paths)) {
      const written = decodeAndNormalizePathInput(pattern, this.home).replace(/\\/g, "/");
      if (written.startsWith("**/")) {
        const rest = `**/${posix.normalize(written.slice(3)).replace(/^(\.\.\/)+/, "")}`;
        found.push({
          pattern,
          wildcard: true,
          folder: "",
          at: null,
          whole: false,
          rest: withoutTail(rest),
        });
        continue;
      }
      const realized = realizeGlobPrefix(pattern, this.home, this.workspace);
      for (const spelled of realized ? [written, realized.replace(/\\/g, "/")] : [written]) {
        const absolute = /^(?:\/|[a-zA-Z]:\/)/.test(spelled)
          ? spelled
          : `${workspace.replace(/\\/g, "/")}/${spelled}`;
        const full = posix.normalize(absolute).replace(/(?<!\/)\/+$/, "") || "/";
        // A wildcard that only stands for what is in the folder leaves the folder spelled out.
        const whole = /\/\*{1,2}$/.test(full);
        const core = whole ? full.replace(/\/\*{1,2}$/, "") : full;
        const wildcardAt = core.search(/[*?[]/);
        const folder =
          wildcardAt === -1 ? core : core.slice(0, core.lastIndexOf("/", wildcardAt)) || "/";
        found.push({
          pattern,
          wildcard: wildcardAt !== -1,
          folder,
          at: normalizePosix(folder, this.caseInsensitivePaths),
          whole,
          rest: wildcardAt === -1 ? "" : withoutTail(full.slice(folder.length).replace(/^\//, "")),
        });
      }
    }
    this.knownRulePlaces = found;
    return found;
  }

  /** The first wildcard rule that names a path, tried as one expression: it is asked for every entry. */
  private readonly wildcardMatcher: PlaceMatcher = (path) => {
    if (this.wildcardRules === null) {
      const patterns = new Set(
        this.rulePlaces().flatMap((rule) => (rule.wildcard ? [rule.pattern] : [])),
      );
      const sources = [...patterns].flatMap((pattern) =>
        this.pathRegExpsFor(pattern).map((re) => `(?:${re.source})`),
      );
      this.wildcardRules = { patterns, any: new RegExp(sources.join("|") || "(?!)") };
    }
    const { patterns, any } = this.wildcardRules;
    if (!any.test(path)) return null;
    for (const pattern of patterns) {
      if (this.pathRegExpsFor(pattern).some((re) => re.test(path))) return pattern;
    }
    return null;
  };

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

  /**
   * `decide()` about `subject`, a stored note or edge: worked out again only once one of its
   * `fields` has changed, a rule was added or removed, or a path looked up for the answer leads
   * somewhere else (a link made, moved or gone since). Nothing else enters into a decision, so a
   * kept one is what `decide()` would say now. Each question asks about every note several times.
   */
  keptVerdict(
    subject: object,
    fields: readonly (string | undefined)[],
    decide: () => boolean,
  ): boolean {
    const kept = this.verdicts.get(subject);
    if (
      kept !== undefined &&
      kept.rulesVersion === this.rulesVersion &&
      kept.fields.length === fields.length &&
      kept.fields.every((value, index) => value === fields[index]) &&
      this.leadWhereTheyDid(kept.paths)
    ) {
      return kept.excluded;
    }
    this.verdicts.delete(subject);
    const outer = this.pathsLookedUp;
    const paths = new Map<string, string>();
    this.pathsLookedUp = paths;
    try {
      const excluded = decide();
      this.verdicts.set(subject, { rulesVersion: this.rulesVersion, fields, paths, excluded });
      return excluded;
    } finally {
      this.pathsLookedUp = outer;
      if (outer) for (const [path, real] of paths) outer.set(path, real);
    }
  }

  private leadWhereTheyDid(paths: ReadonlyMap<string, string>): boolean {
    for (const [path, real] of paths) {
      if (canonicalSync(path, this.home, this.workspace).real !== real) return false;
    }
    return true;
  }

  /**
   * Evaluates whether a stored memory / connector record references an excluded app, URL, or path.
   * `lostCase`: every field of it is kept in small letters (see `isExcluded`).
   */
  isMemoryExcluded(memory: MemoryToCheck, options: { lostCase?: boolean } = {}): boolean {
    const lostCase = options.lostCase === true;
    if (memory.id === undefined) return this.decideMemoryExcluded(memory, lostCase);
    const tags = memory.tags ?? [];
    return this.keptVerdict(
      memory,
      [
        lostCase ? "lost case" : undefined,
        memory.sourceUri,
        memory.sourceExcerpt,
        memory.text,
        memory.reason,
        memory.value,
        memory.subject,
        memory.field,
        // Where the tags end and the points begin.
        String(tags.length),
        ...tags,
        ...(memory.points ?? []),
      ],
      () => this.decideMemoryExcluded(memory, lostCase),
    );
  }

  private decideMemoryExcluded(memory: MemoryToCheck, lostCase: boolean): boolean {
    const excluded = (target: ExclusionTarget, inSmallLetters = lostCase): boolean =>
      this.isExcluded(target, { lostCase: inSmallLetters });
    /** A tag that is a path, a URL or an app keeps its capitals; any other is kept in small letters. */
    const keepsItsCase = (tag: string): boolean =>
      /^\s*(?:app|url|path|uri):/i.test(tag) || isFileOrUrlToken(tag.trim()) !== null;
    const checkUrlRules = this.hasUrlRules();
    if (memory.sourceUri) {
      const kind = isFileOrUrlToken(memory.sourceUri);
      if (kind === "url" && excluded({ url: memory.sourceUri })) return true;
      if (kind === "path" && excluded({ path: memory.sourceUri })) return true;
      if (kind === null && excluded({ path: memory.sourceUri, url: memory.sourceUri })) {
        return true;
      }
    }
    if (memory.sourceExcerpt) {
      const kind = isFileOrUrlToken(memory.sourceExcerpt);
      if (kind === "url" && excluded({ url: memory.sourceExcerpt })) return true;
      if (kind === "path" && excluded({ path: memory.sourceExcerpt })) return true;
      for (const { ref, isUrlField } of extractMemoryPathRefs({
        sourceExcerpt: memory.sourceExcerpt,
      })) {
        if (isUrlField && excluded({ url: ref })) return true;
        if (!isUrlField) {
          if (excluded({ path: ref })) return true;
          const urlCand = extractUrlCandidateFromRef(ref);
          if (urlCand && excluded({ url: urlCand })) return true;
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
          if (excluded({ app: tag.slice(4) })) return true;
          continue;
        }
        if (lower.startsWith("url:")) {
          if (excluded({ url: tag.slice(4) })) return true;
          continue;
        }
        if (lower.startsWith("path:")) {
          if (excluded({ path: tag.slice(5) })) return true;
          continue;
        }
        if (lower.startsWith("uri:")) {
          const payload = tag.slice(4);
          const uriKind = isFileOrUrlToken(payload);
          if (uriKind === "url" && excluded({ url: payload })) return true;
          if (uriKind === "path" && excluded({ path: payload })) return true;
          if (uriKind === null && excluded({ path: payload, url: payload })) return true;
          continue;
        }
        if (lower.startsWith("title:")) {
          const payload = tag.slice(6).trim();
          if (payload && excluded({ title: payload })) return true;
        }
        if (excluded({ title: tag })) return true;
        const kind = isFileOrUrlToken(tag);
        if (kind === "url" && excluded({ url: tag })) return true;
        if (kind === "path" && excluded({ path: tag })) return true;
        if (checkUrlRules) {
          for (const domainCandidate of extractDomainCandidates(tag)) {
            if (excluded({ url: domainCandidate })) return true;
          }
        }
      }
    }
    for (const [tags, inSmallLetters] of [
      [(memory.tags ?? []).filter(keepsItsCase), lostCase],
      [(memory.tags ?? []).filter((tag) => !keepsItsCase(tag)), true],
    ] as const) {
      if (tags.length === 0) continue;
      for (const { ref, isUrlField } of extractMemoryPathRefs({ tags })) {
        if (isUrlField && excluded({ url: ref }, inSmallLetters)) return true;
        if (!isUrlField) {
          if (excluded({ path: ref }, inSmallLetters)) return true;
          const urlCand = extractUrlCandidateFromRef(ref);
          if (urlCand && excluded({ url: urlCand }, inSmallLetters)) return true;
        }
      }
    }
    const rawExcerptTrimmed = memory.sourceExcerpt?.trim() ?? "";
    for (const [fieldText, inSmallLetters] of [
      [memory.text, lostCase],
      ...(memory.points ?? []).map((point) => [point, lostCase] as const),
      [memory.reason, lostCase],
      [memory.value, lostCase],
      // Who or what a note is about is kept in small letters.
      [memory.subject, true],
      [memory.field, true],
      [memory.sourceExcerpt, lostCase],
    ] as const) {
      const trimmed = fieldText?.trim();
      if (!trimmed) continue;
      const decoded = safePercentDecode(trimmed);
      for (const variant of decoded !== trimmed ? [trimmed, decoded] : [trimmed]) {
        if (excluded({ title: variant })) return true;
        const kind = isFileOrUrlToken(variant);
        if (kind === "url" && excluded({ url: variant }, inSmallLetters)) return true;
        if (kind === "path" && excluded({ path: variant }, inSmallLetters)) return true;
        if (checkUrlRules) {
          for (const domainCandidate of extractDomainCandidates(variant)) {
            if (excluded({ url: domainCandidate })) return true;
          }
        }
      }
      if (trimmed === rawExcerptTrimmed) continue;
      const refs = extractMemoryPathRefs({ sourceExcerpt: trimmed });
      for (const { ref, isUrlField } of refs) {
        if (isUrlField) {
          if (excluded({ url: ref }, inSmallLetters)) return true;
        } else {
          const urlCand = extractUrlCandidateFromRef(ref);
          if (urlCand && excluded({ url: urlCand }, inSmallLetters)) return true;
        }
      }
      for (const { ref, isUrlField } of refs) {
        if (!isUrlField && excluded({ path: ref }, inSmallLetters)) return true;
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
      const domainSources = decodedText && decodedText !== text ? [text, decodedText] : [text];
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
      ((text.startsWith("{") && text.endsWith("}")) || (text.startsWith("[") && text.endsWith("]")))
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
        } else if (
          /^(app|appname|application|program|process|binary|exe|executable)$/.test(lowerKey)
        ) {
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
