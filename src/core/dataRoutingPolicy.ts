import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { extractUrlCandidateFromRef, getCrossSlashAtPlusVariants } from "./exclusionPolicy.ts";
import type { ProvenanceClass } from "./memory.ts";
import type { PolicyContext } from "./permissions.ts";
import {
  CANONICAL_PRIVATE_APPS,
  isBankingUrl,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import type { ProviderKind, ProviderLocality } from "./providers/types.ts";
import {
  canonical,
  decodeFileUriInput,
  expandWindowsEnvPathPrefix,
  isPrivatePath,
  isSensitivePath,
  resolvePath,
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
  const uriDecoded = decodeFileUriInput(trimmed);
  let val = uriDecoded !== trimmed ? uriDecoded : safePercentDecode(trimmed);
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

function canonicalAbsSync(rawAbs: string): string {
  let current = rawAbs;
  for (let pass = 0; pass < 64; pass += 1) {
    let probe = current;
    const tail: string[] = [];
    let next: string;
    for (;;) {
      try {
        next = join(realpathSync.native(probe), ...tail);
        break;
      } catch {
        const parent = dirname(probe);
        if (parent === probe) {
          next = resolve(current);
          break;
        }
        tail.unshift(basename(probe));
        probe = parent;
      }
    }
    if (next === current) {
      return next;
    }
    current = next;
  }
  return current;
}

function canonicalSync(
  rawPath: string,
  home: string,
  workspace: string,
): { logical: string; real: string } {
  const expanded = decodeAndNormalizePathInput(rawPath, home);
  const logical = isAbsolute(expanded) ? resolve(expanded) : resolve(workspace, expanded);
  let rawAbs: string;
  if (isAbsolute(expanded)) {
    rawAbs = expanded;
  } else {
    const resolvedWorkspace = canonicalAbsSync(resolve(workspace));
    const base = resolvedWorkspace === "/" ? "" : resolvedWorkspace.replace(/[/\\]+$/, "");
    rawAbs = `${base}/${expanded}`;
  }
  return { logical, real: canonicalAbsSync(rawAbs) };
}

function normalizePosix(p: string, caseInsensitive: boolean): string {
  const s = p.replace(/\\/g, "/").split(sep).join("/").replace(/\/+$/, "") || "/";
  return caseInsensitive ? s.toLowerCase() : s;
}

function compileGlobPattern(rawPattern: string, caseInsensitive: boolean): RegExp {
  let pattern = rawPattern.replace(/\\/g, "/").split(sep).join("/");
  if (caseInsensitive) {
    pattern = pattern.toLowerCase();
  }
  // Support `dir/**` matching both `dir` itself and descendants.
  const trailingGlobStar = pattern.endsWith("/**");
  const core = trailingGlobStar ? pattern.slice(0, -3) : pattern;

  let regexStr = "^";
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

  return [...patterns].map((pat) => compileGlobPattern(pat, caseInsensitive));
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

    const appsLower = (input.apps ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean);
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
          if (urls.some((u) => isBankingUrl(u))) {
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
    const expandedInputs = new Set<string>();
    const extraUrls = new Set<string>();
    for (const raw of input.paths ?? []) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      expandedInputs.add(trimmed);
      const urlCand = extractUrlCandidateFromRef(trimmed);
      if (urlCand) extraUrls.add(urlCand);
      for (const variant of getCrossSlashAtPlusVariants(trimmed)) {
        if (variant) expandedInputs.add(variant);
      }
    }
    for (const u of input.urls ?? []) {
      const trimmedUrl = u.trim();
      if (!trimmedUrl) continue;
      if (/^file:/i.test(trimmedUrl) || /^file%3a/i.test(trimmedUrl)) {
        expandedInputs.add(trimmedUrl);
      }
    }
    for (const trimmed of expandedInputs) {
      const expanded = decodeAndNormalizePathInput(trimmed, this.home, this.platform);
      const { logical, real } = canonicalSync(expanded, this.home, this.workspace);
      candidateSet.add(normalizePosix(logical, this.caseInsensitivePaths));
      candidateSet.add(normalizePosix(real, this.caseInsensitivePaths));
      if (this.platform !== "win32" && /^[A-Za-z]:/.test(expanded)) {
        const stripped = expanded.replace(/^[A-Za-z]:/, "");
        if (stripped) {
          const strippedExpanded = decodeAndNormalizePathInput(stripped, this.home, this.platform);
          const strippedCanon = canonicalSync(strippedExpanded, this.home, this.workspace);
          candidateSet.add(normalizePosix(strippedCanon.logical, this.caseInsensitivePaths));
          candidateSet.add(normalizePosix(strippedCanon.real, this.caseInsensitivePaths));
        }
      }
    }
    const effectiveInput =
      extraUrls.size > 0
        ? { ...input, urls: [...new Set([...(input.urls ?? []), ...extraUrls])] }
        : input;
    return this.evaluateWithCanonicalPaths([...candidateSet], effectiveInput);
  }

  async evaluateAsync(input: DataRoutingEvaluationInput): Promise<DataRoutingDecision> {
    const ctx: PolicyContext = this.policyContext ?? {
      workspace: this.workspace,
      home: this.home,
    };
    const expandedInputs = new Set<string>();
    const extraUrls = new Set<string>();
    for (const p of input.paths ?? []) {
      const trimmed = p.trim();
      if (!trimmed) continue;
      expandedInputs.add(trimmed);
      const urlCand = extractUrlCandidateFromRef(trimmed);
      if (urlCand) extraUrls.add(urlCand);
      for (const variant of getCrossSlashAtPlusVariants(trimmed)) {
        if (variant) expandedInputs.add(variant);
      }
    }
    for (const u of input.urls ?? []) {
      const trimmedUrl = u.trim();
      if (!trimmedUrl) continue;
      if (/^file:/i.test(trimmedUrl) || /^file%3a/i.test(trimmedUrl)) {
        expandedInputs.add(trimmedUrl);
      }
    }
    const rawPaths = [...expandedInputs];
    const candidateSet = new Set<string>();
    const resolvedWorkspace = await canonical(resolve(this.workspace)).catch(() =>
      resolve(this.workspace),
    );
    const wsBase = resolvedWorkspace === "/" ? "" : resolvedWorkspace.replace(/[/\\]+$/, "");
    await Promise.all(
      rawPaths.map(async (p) => {
        const normalized = decodeAndNormalizePathInput(p, this.home, this.platform);
        const rawAbs = isAbsolute(normalized) ? normalized : `${wsBase}/${normalized}`;
        const logical = isAbsolute(normalized)
          ? resolve(normalized)
          : resolve(this.workspace, normalized);
        const resolved = await resolvePath(normalized, ctx).catch(() => canonical(rawAbs));
        candidateSet.add(normalizePosix(logical, this.caseInsensitivePaths));
        candidateSet.add(normalizePosix(resolved, this.caseInsensitivePaths));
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
            const resolvedStripped = await resolvePath(stripped, ctx).catch(() =>
              canonical(strippedAbs),
            );
            candidateSet.add(normalizePosix(logicalStripped, this.caseInsensitivePaths));
            candidateSet.add(normalizePosix(resolvedStripped, this.caseInsensitivePaths));
          }
        }
      }),
    );
    const effectiveInput =
      extraUrls.size > 0
        ? { ...input, urls: [...new Set([...(input.urls ?? []), ...extraUrls])] }
        : input;
    return this.evaluateWithCanonicalPaths([...candidateSet], effectiveInput);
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
