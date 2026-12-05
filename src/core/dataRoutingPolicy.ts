import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { extractUrlCandidateFromRef, getCrossSlashAtPlusVariants } from "./exclusionPolicy.ts";
import type { ProvenanceClass } from "./memory.ts";
import { nameOnAnotherMachineSync } from "./pathIdentity.ts";
import type { PolicyContext } from "./permissions.ts";
import {
  CANONICAL_PRIVATE_APPS,
  isBankingUrl,
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
  normalizeFileUriCandidate,
} from "./privacyDefaults.ts";
import type { ProviderKind, ProviderLocality } from "./providers/types.ts";
import {
  decodeFileUriInput,
  expandWindowsEnvPathPrefix,
  isPrivatePath,
  isSensitivePath,
  safePercentDecode,
} from "./riskRules.ts";

export type RoutingMode = "local-only" | "local-or-lan" | "cloud-redacted" | "cloud-allowed";

export interface DataRoutingRule {
  id: string;
  priority: number;
  pathGlobs?: string[];
  appNames?: string[];
  urls?: string[];
  titles?: string[];
  provenanceClasses?: ProvenanceClass[];
  dataKinds?: string[];
  mode: RoutingMode;
  reason?: string;
}

export interface DataRoutingEvaluationInput {
  paths?: readonly string[];
  /**
   * Path guesses read out of text (`mentionedPaths` of the privacy signals): compared by
   * their names only, never looked up on disk.
   */
  mentionedPaths?: readonly string[];
  apps?: readonly string[];
  urls?: readonly string[];
  titles?: readonly string[];
  provenance?: readonly ProvenanceClass[];
  dataKinds?: readonly string[];
  targetProvider?: ProviderKind;
  targetLocality: ProviderLocality;
}

export interface DataRoutingDecision {
  allowed: boolean;
  mode: RoutingMode;
  reason: string;
  matchedRuleId?: string;
}

export class DataRoutingPolicyViolationError extends Error {
  readonly decision: DataRoutingDecision;
  readonly targetLocality: ProviderLocality;
  readonly targetProvider?: ProviderKind;

  constructor(
    decision: DataRoutingDecision,
    targetLocality: ProviderLocality,
    targetProvider?: ProviderKind,
  ) {
    super(
      `Data routing policy blocked ${targetProvider ?? targetLocality} (${targetLocality}): ${decision.reason}`,
    );
    this.name = "DataRoutingPolicyViolationError";
    this.decision = decision;
    this.targetLocality = targetLocality;
    this.targetProvider = targetProvider;
  }
}

const MODE_RANK: Record<RoutingMode, number> = {
  "local-only": 4,
  "local-or-lan": 3,
  "cloud-redacted": 2,
  "cloud-allowed": 1,
};

export const DEFAULT_LOCKED_ROUTING_RULES: readonly DataRoutingRule[] = [
  {
    id: "default-finance-lock",
    priority: 1000,
    pathGlobs: ["~/finance/**"],
    dataKinds: ["finance"],
    mode: "local-only",
    reason: "Data under ~/finance/** and financial records are hard-locked to local execution.",
  },
  {
    id: "default-credentials-lock",
    priority: 1000,
    pathGlobs: [
      "**/.env",
      "**/.env.*",
      "**/*.pem",
      "**/*.key",
      "**/*.p12",
      "**/*.pfx",
      "**/*.kdbx",
      "**/*.age",
      "**/.ssh/**",
      "**/.gnupg/**",
    ],
    dataKinds: ["credentials", "secrets"],
    mode: "local-only",
    reason: "Credentials, keys, and secrets are hard-locked to local execution.",
  },
  {
    id: "default-password-managers",
    priority: 1000,
    appNames: [...CANONICAL_PRIVATE_APPS],
    mode: "local-only",
    reason: "Password manager applications are hard-locked to local execution.",
  },
  {
    id: "default-private-windows",
    priority: 1000,
    mode: "local-only",
    reason: "Private and incognito browser windows are hard-locked to local execution.",
  },
  {
    id: "default-banking-sites",
    priority: 1000,
    mode: "local-only",
    reason: "Banking and financial sites are hard-locked to local execution.",
  },
  {
    id: "default-dreaming-lock",
    priority: 1000,
    dataKinds: ["dreaming"],
    mode: "local-only",
    reason: "Idle dreaming consolidation is strictly local-only and never runs on cloud inference.",
  },
  {
    id: "default-connectors-lock",
    priority: 1000,
    dataKinds: [
      "connector",
      "connector:files",
      "connector:email",
      "connector:chat",
      "connector:browser",
      "connector:calendar",
      "connector:transcript",
      "connector:screen_timeline",
      "screen_timeline",
    ],
    mode: "local-only",
    reason: "Memory connector content and screen timeline metadata are hard-locked to local-only execution.",
  },
  {
    id: "default-tainted-local-or-redacted",
    priority: 500,
    provenanceClasses: ["outside_tainted"],
    mode: "cloud-redacted",
    reason: "Outside-tainted text requires sanitization before cloud reasoning.",
  },
];

const LOCKED_DEFAULT_RULE_IDS = new Set(DEFAULT_LOCKED_ROUTING_RULES.map((r) => r.id));

export function isLockedDefaultRuleId(id: string): boolean {
  return LOCKED_DEFAULT_RULE_IDS.has(id);
}

function cloneRule(rule: DataRoutingRule): DataRoutingRule {
  return {
    ...rule,
    ...(rule.pathGlobs ? { pathGlobs: [...rule.pathGlobs] } : {}),
    ...(rule.appNames ? { appNames: [...rule.appNames] } : {}),
    ...(rule.urls ? { urls: [...rule.urls] } : {}),
    ...(rule.titles ? { titles: [...rule.titles] } : {}),
    ...(rule.provenanceClasses ? { provenanceClasses: [...rule.provenanceClasses] } : {}),
    ...(rule.dataKinds ? { dataKinds: [...rule.dataKinds] } : {}),
  };
}

function decodeAndNormalizePathInput(
  rawPath: string,
  home: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = rawPath.trim();
  const normalizedFileUri = normalizeFileUriCandidate(trimmed);
  const effectiveInput = normalizedFileUri ?? trimmed;
  const uriDecoded = decodeFileUriInput(effectiveInput);
  let val = uriDecoded !== effectiveInput ? uriDecoded : safePercentDecode(effectiveInput);
  const reDecoded = decodeFileUriInput(val);
  if (reDecoded !== val) {
    val = reDecoded;
  }
  let slashNorm = expandWindowsEnvPathPrefix(val)
    .replace(/\\/g, "/")
    .replace(/^\/([A-Za-z]:\/)/, "$1")
    .replace(/^\/+(?=~(?:\/|$))/, "");
  if (platform !== "win32") {
    slashNorm = slashNorm.replace(/^[A-Za-z]:(?=~(?:\/|$))/, "");
  }
  if (slashNorm === "~") return home;
  if (slashNorm.startsWith("~/")) return join(home, slashNorm.slice(2));
  return slashNorm;
}

interface CanonicalAbsResult {
  path: string;
  symlinkLoop: boolean;
}

/**
 * A path on another machine, or one a link leads there (`nameOnAnotherMachineSync`), named
 * by its spelling: never looked up, since on Windows that offers the machine the account's
 * sign-in. Null for a local path.
 */
function remoteResult(rawAbs: string, normalizedInput: string): CanonicalAbsResult | null {
  const remote = nameOnAnotherMachineSync(rawAbs) ?? nameOnAnotherMachineSync(normalizedInput);
  if (remote === null) return null;
  return { path: sep === "\\" ? remote.replace(/\//g, "\\") : remote, symlinkLoop: false };
}

function canonicalAbsSync(rawAbs: string): CanonicalAbsResult {
  const normalizedInput =
    isAbsolute(rawAbs) || /^[A-Za-z]:[/\\]/.test(rawAbs) ? rawAbs : resolve(rawAbs);
  const remote = remoteResult(rawAbs, normalizedInput);
  if (remote !== null) return remote;
  if (existsSync(normalizedInput)) {
    try {
      return { path: realpathSync.native(normalizedInput), symlinkLoop: false };
    } catch {
      // Fall through to top-down walk if target disappeared or raised EACCES/ELOOP.
    }
  }
  const clean = normalizedInput.replace(/\\/g, "/");
  const initialRoot =
    parse(clean).root || (/^[A-Za-z]:\//.test(clean) ? clean.slice(0, 3) : "/");
  let currentRoot = initialRoot.replace(/\\/g, "/");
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
        return { path: candidate, symlinkLoop: true };
      }
      let rawTarget: string;
      try {
        rawTarget = readlinkSync(candidate);
      } catch {
        return { path: candidate, symlinkLoop: true };
      }
      let targetNorm = rawTarget.replace(/\\/g, "/");
      if (/^\/\/\?\/UNC\//i.test(targetNorm)) {
        targetNorm = `//${targetNorm.slice(8)}`;
      } else if (/^\/\/[?.]\//.test(targetNorm)) {
        targetNorm = targetNorm.slice(4);
      }
      const targetRoot =
        parse(targetNorm).root || (/^[A-Za-z]:\//.test(targetNorm) ? targetNorm.slice(0, 3) : "");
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
        currentRoot = "/";
        currentRootPrefix = "/";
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

  return { path: buildPath(resolvedSegs), symlinkLoop: false };
}

async function canonicalAbsAsync(rawAbs: string): Promise<CanonicalAbsResult> {
  const normalizedInput =
    isAbsolute(rawAbs) || /^[A-Za-z]:[/\\]/.test(rawAbs) ? rawAbs : resolve(rawAbs);
  const remote = remoteResult(rawAbs, normalizedInput);
  if (remote !== null) return remote;
  try {
    return { path: await realpath(normalizedInput), symlinkLoop: false };
  } catch {
    // Fall through to top-down symlink resolution for dangling targets or symlink loops.
  }
  const clean = normalizedInput.replace(/\\/g, "/");
  const initialRoot =
    parse(clean).root || (/^[A-Za-z]:\//.test(clean) ? clean.slice(0, 3) : "/");
  let currentRoot = initialRoot.replace(/\\/g, "/");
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
      st = await lstat(candidate);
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
        return { path: candidate, symlinkLoop: true };
      }
      let rawTarget: string;
      try {
        rawTarget = await readlink(candidate);
      } catch {
        return { path: candidate, symlinkLoop: true };
      }
      let targetNorm = rawTarget.replace(/\\/g, "/");
      if (/^\/\/\?\/UNC\//i.test(targetNorm)) {
        targetNorm = `//${targetNorm.slice(8)}`;
      } else if (/^\/\/[?.]\//.test(targetNorm)) {
        targetNorm = targetNorm.slice(4);
      }
      const targetRoot =
        parse(targetNorm).root || (/^[A-Za-z]:\//.test(targetNorm) ? targetNorm.slice(0, 3) : "");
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
        currentRoot = "/";
        currentRootPrefix = "/";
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

  return { path: buildPath(resolvedSegs), symlinkLoop: false };
}

function canonicalSync(
  rawPath: string,
  home: string,
  workspace: string,
  platform: NodeJS.Platform = process.platform,
): { logical: string; real: string; symlinkLoop: boolean } {
  const expanded = decodeAndNormalizePathInput(rawPath, home, platform);
  const absExpanded = isAbsolute(expanded) || (platform === "win32" && /^[A-Za-z]:[/\\]/.test(expanded));
  const logical = absExpanded ? (isAbsolute(expanded) ? resolve(expanded) : expanded) : resolve(workspace, expanded);
  let rawAbs: string;
  let wsLoop = false;
  if (absExpanded) {
    rawAbs = expanded;
  } else {
    const resolvedWorkspace = canonicalAbsSync(resolve(workspace));
    wsLoop = resolvedWorkspace.symlinkLoop;
    const base =
      resolvedWorkspace.path === "/" ? "" : resolvedWorkspace.path.replace(/[/\\]+$/, "");
    rawAbs = `${base}/${expanded}`;
  }
  const resolved = canonicalAbsSync(rawAbs);
  return { logical, real: resolved.path, symlinkLoop: wsLoop || resolved.symlinkLoop };
}

/** Where each guess made from text is by its name alone; nothing is looked up. */
function namedOnlyCandidates(
  mentions: readonly string[],
  home: string,
  workspace: string,
  platform: NodeJS.Platform,
  caseInsensitive: boolean,
): string[] {
  const out: string[] = [];
  for (const raw of mentions) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    for (const variant of [trimmed, ...getCrossSlashAtPlusVariants(trimmed)]) {
      const expanded = decodeAndNormalizePathInput(variant, home, platform);
      const drive = platform === "win32" && /^[A-Za-z]:[/\\]/.test(expanded);
      const logical = isAbsolute(expanded)
        ? resolve(expanded)
        : drive
          ? expanded
          : resolve(workspace, expanded);
      out.push(normalizePosix(logical, caseInsensitive));
    }
  }
  return out;
}

function normalizePosix(p: string, caseInsensitive: boolean): string {
  const s = p.replace(/\\/g, "/").split(sep).join("/").replace(/\/+$/, "") || "/";
  return caseInsensitive ? s.toLowerCase() : s;
}

/**
 * `anyDrive`: the pattern is a Windows path that starts at a root but names no drive. That
 * is on whichever drive is current, so the pattern is matched on every drive (`C:/...`,
 * `D:/...`) as well as with none: a lock that holds too widely, never one that does not hold.
 */
function compileGlobPattern(
  rawPattern: string,
  caseInsensitive: boolean,
  anyDrive = false,
): RegExp {
  let pattern = rawPattern.replace(/\\/g, "/").split(sep).join("/");
  if (caseInsensitive) {
    pattern = pattern.toLowerCase();
  }
  // Support `dir/**` matching both `dir` itself and descendants.
  const trailingGlobStar = pattern.endsWith("/**");
  const core = trailingGlobStar ? pattern.slice(0, -3) : pattern;

  let regexStr = anyDrive && /^\/(?!\/)/.test(core) ? "^(?:[A-Za-z]:)?" : "^";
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

function globToRegExps(
  rawGlob: string,
  home: string,
  workspace: string,
  caseInsensitive: boolean,
  platform: NodeJS.Platform = process.platform,
): RegExp[] {
  const expanded = decodeAndNormalizePathInput(rawGlob, home);
  let pattern = expanded.replace(/\\/g, "/").split(sep).join("/");
  if (!pattern.startsWith("/") && !pattern.startsWith("**/") && !/^[a-zA-Z]:\//.test(pattern)) {
    pattern = `${workspace.replace(/\\/g, "/").split(sep).join("/").replace(/\/+$/, "")}/${pattern}`;
  }

  const patterns = new Set<string>([pattern]);
  const firstMeta = pattern.search(/[*?[\]{}]/);
  if (firstMeta === -1) {
    const { logical, real } = canonicalSync(pattern, home, workspace);
    patterns.add(logical.replace(/\\/g, "/").split(sep).join("/"));
    patterns.add(real.replace(/\\/g, "/").split(sep).join("/"));
  } else {
    const slashBeforeMeta = pattern.lastIndexOf("/", firstMeta);
    if (slashBeforeMeta > 0) {
      const staticPrefix = pattern.slice(0, slashBeforeMeta);
      const wildcardTail = pattern.slice(slashBeforeMeta + 1);
      const canonPrefix = canonicalSync(staticPrefix, home, workspace)
        .real.replace(/\\/g, "/")
        .split(sep)
        .join("/")
        .replace(/\/+$/, "");
      patterns.add(`${canonPrefix === "/" ? "" : canonPrefix}/${wildcardTail}`);
    }
  }

  // On Windows a rule written from a root without a drive (`/Data/**`, or `~/...` under a
  // home given without one) is on every drive; see `compileGlobPattern`.
  return [...patterns].map((pat) => compileGlobPattern(pat, caseInsensitive, platform === "win32"));
}

function isLocalityAllowedForMode(mode: RoutingMode, locality: ProviderLocality): boolean {
  if (locality === "local-gguf" || locality === "local-loopback") {
    return true;
  }
  if (mode === "local-only") {
    return false;
  }
  if (mode === "local-or-lan") {
    return locality === "private-lan";
  }
  // "cloud-redacted" and "cloud-allowed" permit private-lan and remote-internet.
  return true;
}

export interface DataRoutingPolicyOptions {
  rules?: readonly DataRoutingRule[];
  includeDefaults?: boolean;
  home?: string;
  workspace?: string;
  policyContext?: PolicyContext;
  platform?: NodeJS.Platform;
  caseInsensitivePaths?: boolean;
}

/**
 * Evaluates user-configured and security-locked data routing rules (`local-only`,
 * `local-or-lan`, `cloud-redacted`, `cloud-allowed`) using canonicalized path matching
 * so symlinks, `..`, and `~` aliases can never bypass local-only locks such as `~/finance/**`.
 */
export class DataRoutingPolicy {
  private rules: DataRoutingRule[];
  private readonly home: string;
  private readonly workspace: string;
  private readonly policyContext?: PolicyContext;
  private readonly platform: NodeJS.Platform;
  private readonly caseInsensitivePaths: boolean;
  private preserveLockedDefaults: boolean;

  constructor(options: DataRoutingPolicyOptions = {}) {
    this.home = options.home ?? homedir();
    this.workspace = options.workspace ?? process.cwd();
    this.policyContext = options.policyContext;
    const effectivePlatform = options.platform ?? process.platform;
    this.platform = effectivePlatform;
    this.caseInsensitivePaths =
      options.caseInsensitivePaths ??
      (effectivePlatform === "win32" || effectivePlatform === "darwin");
    this.preserveLockedDefaults = options.includeDefaults !== false;
    const base = this.preserveLockedDefaults ? DEFAULT_LOCKED_ROUTING_RULES : [];
    const custom = options.rules ? [...options.rules] : [];
    this.rules = this.mergeRules(base, custom, this.preserveLockedDefaults);
  }

  private mergeRules(
    base: readonly DataRoutingRule[],
    custom: readonly DataRoutingRule[],
    preserveLockedDefaults: boolean,
  ): DataRoutingRule[] {
    const byId = new Map<string, DataRoutingRule>();
    for (const r of base) byId.set(r.id, cloneRule(r));
    for (const r of custom) {
      if (preserveLockedDefaults && LOCKED_DEFAULT_RULE_IDS.has(r.id)) continue;
      byId.set(r.id, cloneRule(r));
    }
    if (preserveLockedDefaults) {
      for (const r of DEFAULT_LOCKED_ROUTING_RULES) {
        byId.set(r.id, cloneRule(r));
      }
    }
    return [...byId.values()].sort((a, b) => b.priority - a.priority);
  }

  getHome(): string {
    return this.home;
  }

  getWorkspace(): string {
    return this.workspace;
  }

  getRules(): DataRoutingRule[] {
    return this.rules.map((r) => cloneRule(r));
  }

  setRules(rules: readonly DataRoutingRule[], preserveLockedDefaults = true): void {
    this.preserveLockedDefaults = preserveLockedDefaults;
    const base = preserveLockedDefaults ? DEFAULT_LOCKED_ROUTING_RULES : [];
    this.rules = this.mergeRules(base, rules, preserveLockedDefaults);
  }

  addRule(rule: DataRoutingRule): void {
    this.rules = this.mergeRules(this.rules, [rule], this.preserveLockedDefaults);
  }

  removeRule(id: string): boolean {
    if (this.preserveLockedDefaults && LOCKED_DEFAULT_RULE_IDS.has(id)) {
      return false;
    }
    const before = this.rules.length;
    this.rules = this.rules.filter((r) => r.id !== id);
    return this.rules.length !== before;
  }

  lockLocalGlob(glob: string, reason?: string): DataRoutingRule {
    const id = `user-local-${glob.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "rule"}`;
    const rule: DataRoutingRule = {
      id,
      priority: 1000,
      pathGlobs: [glob],
      mode: "local-only",
      reason: reason ?? `Path pattern "${glob}" is locked to local-only execution.`,
    };
    this.addRule(rule);
    return rule;
  }

  private evaluateWithCanonicalPaths(
    canonicalPaths: readonly string[],
    input: DataRoutingEvaluationInput,
    symlinkLoopPaths: readonly string[] = [],
  ): DataRoutingDecision {
    let strictestMode: RoutingMode = "cloud-allowed";
    let matchedRule: DataRoutingRule | undefined;

    // Built-in sensitive/private path invariant from riskRules.ts always locks to local-only.
    for (const p of [...canonicalPaths, ...(input.paths ?? [])]) {
      const sensitiveHit = this.policyContext
        ? isPrivatePath(p, this.policyContext)
        : isSensitivePath(p);
      if (sensitiveHit) {
        strictestMode = "local-only";
        matchedRule = {
          id: "builtin-sensitive-path",
          priority: 2000,
          mode: "local-only",
          reason: `Sensitive path "${p}" is restricted to local-only execution.`,
        };
        break;
      }
    }

    if (strictestMode !== "local-only" && symlinkLoopPaths.length > 0) {
      strictestMode = "local-only";
      matchedRule = {
        id: "builtin-symlink-loop",
        priority: 2000,
        mode: "local-only",
        reason: `Unresolvable symlink loop at "${symlinkLoopPaths[0]}" is restricted to local-only execution.`,
      };
    }

    const appsLower = [
      ...new Set(
        (input.apps ?? []).flatMap((a) => {
          const trimmed = a.trim();
          if (!trimmed) return [];
          const decoded = safePercentDecode(trimmed).trim();
          return decoded && decoded !== trimmed
            ? [trimmed.toLowerCase(), decoded.toLowerCase()]
            : [trimmed.toLowerCase()];
        }),
      ),
    ];
    const dataKindsLower = (input.dataKinds ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean);
    const provLower = (input.provenance ?? []).map((p) => String(p).trim().toLowerCase()).filter(Boolean);
    const provSet = new Set(input.provenance ?? []);

    if (
      strictestMode !== "local-only" &&
      (dataKindsLower.includes("local-only") || provLower.includes("local-only"))
    ) {
      strictestMode = "local-only";
      matchedRule = {
        id: "builtin-local-only-tag",
        priority: 2000,
        mode: "local-only",
        reason: 'Explicit "local-only" dataKind/provenance tag locks dispatch to local execution.',
      };
    }

    if (strictestMode !== "local-only") {
      for (const rule of this.rules) {
        let matches = false;

        if (rule.pathGlobs && rule.pathGlobs.length > 0 && canonicalPaths.length > 0) {
          for (const rawGlob of rule.pathGlobs) {
            const regexes = globToRegExps(
              rawGlob,
              this.home,
              this.workspace,
              this.caseInsensitivePaths,
              this.platform,
            );
            if (canonicalPaths.some((p) => regexes.some((re) => re.test(p)))) {
              matches = true;
              break;
            }
          }
        }

        if (!matches && rule.appNames && rule.appNames.length > 0 && appsLower.length > 0) {
          const ruleApps = rule.appNames.map((a) => a.trim().toLowerCase());
          if (appsLower.some((app) => ruleApps.some((ra) => app === ra || app.includes(ra)))) {
            matches = true;
          }
        }

        // The locked defaults decide with the canonical predicates, as every other
        // consumer of the private-app, private-window and banking lists does.
        if (!matches && rule.id === "default-password-managers") {
          if ((input.apps ?? []).some((app) => isPrivateAppName(app))) {
            matches = true;
          }
        }

        if (!matches && rule.dataKinds && rule.dataKinds.length > 0 && dataKindsLower.length > 0) {
          const ruleKinds = rule.dataKinds.map((k) => k.trim().toLowerCase());
          if (
            dataKindsLower.some(
              (dk) =>
                ruleKinds.includes(dk) ||
                (rule.id === "default-connectors-lock" && dk.startsWith("connector:")),
            )
          ) {
            matches = true;
          }
        }

        if (!matches && rule.id === "default-private-windows") {
          const titles = input.titles ?? [];
          if (titles.some((t) => isPrivateWindowTitle(t))) {
            matches = true;
          }
        }

        if (!matches && rule.id === "default-banking-sites") {
          const urls = input.urls ?? [];
          const titles = input.titles ?? [];
          if (urls.some((u) => isBankingUrl(u)) || titles.some((t) => isBankingWindowTitle(t))) {
            matches = true;
          }
        }

        if (!matches && rule.provenanceClasses && rule.provenanceClasses.length > 0) {
          if (rule.provenanceClasses.some((pc) => provSet.has(pc))) {
            matches = true;
          }
        }

        if (matches && MODE_RANK[rule.mode] > MODE_RANK[strictestMode]) {
          strictestMode = rule.mode;
          matchedRule = rule;
          if (strictestMode === "local-only") break;
        }
      }
    }

    const allowed = isLocalityAllowedForMode(strictestMode, input.targetLocality);
    const reason = allowed
      ? matchedRule?.reason ?? `Allowed under ${strictestMode} policy.`
      : matchedRule?.reason ??
        `Routing mode "${strictestMode}" forbids ${input.targetLocality} provider dispatch.`;

    return {
      allowed,
      mode: strictestMode,
      reason,
      ...(matchedRule ? { matchedRuleId: matchedRule.id } : {}),
    };
  }

  evaluate(input: DataRoutingEvaluationInput): DataRoutingDecision {
    const candidateSet = new Set<string>();
    const symlinkLoopPaths: string[] = [];
    const expandedInputs = new Set<string>();
    const extraUrls = new Set<string>();
    for (const raw of input.paths ?? []) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      expandedInputs.add(trimmed);
      const normFileUri = normalizeFileUriCandidate(trimmed);
      if (normFileUri) {
        expandedInputs.add(normFileUri);
      }
      const urlCand = extractUrlCandidateFromRef(trimmed);
      if (urlCand) extraUrls.add(urlCand);
      for (const variant of getCrossSlashAtPlusVariants(trimmed)) {
        if (variant) expandedInputs.add(variant);
      }
    }
    for (const u of input.urls ?? []) {
      const trimmedUrl = u.trim();
      if (!trimmedUrl) continue;
      const normFileUri = normalizeFileUriCandidate(trimmedUrl);
      if (normFileUri) {
        expandedInputs.add(normFileUri);
      } else if (/^file:/i.test(trimmedUrl) || /^file%3a/i.test(trimmedUrl)) {
        expandedInputs.add(trimmedUrl);
      }
    }
    for (const trimmed of expandedInputs) {
      const expanded = decodeAndNormalizePathInput(trimmed, this.home, this.platform);
      const { logical, real, symlinkLoop } = canonicalSync(
        expanded,
        this.home,
        this.workspace,
        this.platform,
      );
      candidateSet.add(normalizePosix(logical, this.caseInsensitivePaths));
      candidateSet.add(normalizePosix(real, this.caseInsensitivePaths));
      if (symlinkLoop) symlinkLoopPaths.push(trimmed);
      if (this.platform !== "win32" && /^[A-Za-z]:/.test(expanded)) {
        const stripped = expanded.replace(/^[A-Za-z]:/, "");
        if (stripped) {
          const strippedExpanded = decodeAndNormalizePathInput(stripped, this.home, this.platform);
          const strippedCanon = canonicalSync(
            strippedExpanded,
            this.home,
            this.workspace,
            this.platform,
          );
          candidateSet.add(normalizePosix(strippedCanon.logical, this.caseInsensitivePaths));
          candidateSet.add(normalizePosix(strippedCanon.real, this.caseInsensitivePaths));
          if (strippedCanon.symlinkLoop) symlinkLoopPaths.push(trimmed);
        }
      }
    }
    for (const named of this.namedOnly(input)) candidateSet.add(named);
    const effectiveInput =
      extraUrls.size > 0
        ? { ...input, urls: [...new Set([...(input.urls ?? []), ...extraUrls])] }
        : input;
    return this.evaluateWithCanonicalPaths([...candidateSet], effectiveInput, symlinkLoopPaths);
  }

  private namedOnly(input: DataRoutingEvaluationInput): string[] {
    return namedOnlyCandidates(
      input.mentionedPaths ?? [],
      this.home,
      this.workspace,
      this.platform,
      this.caseInsensitivePaths,
    );
  }

  async evaluateAsync(input: DataRoutingEvaluationInput): Promise<DataRoutingDecision> {
    const expandedInputs = new Set<string>();
    const extraUrls = new Set<string>();
    for (const p of input.paths ?? []) {
      const trimmed = p.trim();
      if (!trimmed) continue;
      expandedInputs.add(trimmed);
      const normFileUri = normalizeFileUriCandidate(trimmed);
      if (normFileUri) {
        expandedInputs.add(normFileUri);
      }
      const urlCand = extractUrlCandidateFromRef(trimmed);
      if (urlCand) extraUrls.add(urlCand);
      for (const variant of getCrossSlashAtPlusVariants(trimmed)) {
        if (variant) expandedInputs.add(variant);
      }
    }
    for (const u of input.urls ?? []) {
      const trimmedUrl = u.trim();
      if (!trimmedUrl) continue;
      const normFileUri = normalizeFileUriCandidate(trimmedUrl);
      if (normFileUri) {
        expandedInputs.add(normFileUri);
      } else if (/^file:/i.test(trimmedUrl) || /^file%3a/i.test(trimmedUrl)) {
        expandedInputs.add(trimmedUrl);
      }
    }
    const rawPaths = [...expandedInputs];
    const candidateSet = new Set<string>();
    const symlinkLoopPaths: string[] = [];
    const resolvedWorkspace = await canonicalAbsAsync(resolve(this.workspace));
    const wsBase =
      resolvedWorkspace.path === "/" ? "" : resolvedWorkspace.path.replace(/[/\\]+$/, "");
    await Promise.all(
      rawPaths.map(async (p) => {
        const normalized = decodeAndNormalizePathInput(p, this.home, this.platform);
        const absNorm =
          isAbsolute(normalized) || (this.platform === "win32" && /^[A-Za-z]:[/\\]/.test(normalized));
        const rawAbs = absNorm ? normalized : `${wsBase}/${normalized}`;
        const logical = absNorm
          ? isAbsolute(normalized)
            ? resolve(normalized)
            : normalized
          : resolve(this.workspace, normalized);
        const resolved = await canonicalAbsAsync(rawAbs);
        candidateSet.add(normalizePosix(logical, this.caseInsensitivePaths));
        candidateSet.add(normalizePosix(resolved.path, this.caseInsensitivePaths));
        if (resolved.symlinkLoop || (!absNorm && resolvedWorkspace.symlinkLoop)) {
          symlinkLoopPaths.push(p);
        }
        if (this.platform !== "win32" && /^[A-Za-z]:/.test(normalized)) {
          const strippedRaw = normalized.replace(/^[A-Za-z]:/, "");
          if (strippedRaw) {
            const stripped = decodeAndNormalizePathInput(
              strippedRaw,
              this.home,
              this.platform,
            );
            const strippedAbs = isAbsolute(stripped) ? stripped : `${wsBase}/${stripped}`;
            const logicalStripped = isAbsolute(stripped)
              ? resolve(stripped)
              : resolve(this.workspace, stripped);
            const resolvedStripped = await canonicalAbsAsync(strippedAbs);
            candidateSet.add(normalizePosix(logicalStripped, this.caseInsensitivePaths));
            candidateSet.add(normalizePosix(resolvedStripped.path, this.caseInsensitivePaths));
            if (resolvedStripped.symlinkLoop || (!isAbsolute(stripped) && resolvedWorkspace.symlinkLoop)) {
              symlinkLoopPaths.push(p);
            }
          }
        }
      }),
    );
    for (const named of this.namedOnly(input)) candidateSet.add(named);
    const effectiveInput =
      extraUrls.size > 0
        ? { ...input, urls: [...new Set([...(input.urls ?? []), ...extraUrls])] }
        : input;
    return this.evaluateWithCanonicalPaths([...candidateSet], effectiveInput, symlinkLoopPaths);
  }

  assertAllowed(input: DataRoutingEvaluationInput): DataRoutingDecision {
    const decision = this.evaluate(input);
    if (!decision.allowed) {
      throw new DataRoutingPolicyViolationError(
        decision,
        input.targetLocality,
        input.targetProvider,
      );
    }
    return decision;
  }

  async assertAllowedAsync(input: DataRoutingEvaluationInput): Promise<DataRoutingDecision> {
    const decision = await this.evaluateAsync(input);
    if (!decision.allowed) {
      throw new DataRoutingPolicyViolationError(
        decision,
        input.targetLocality,
        input.targetProvider,
      );
    }
    return decision;
  }
}
