import { homedir } from "node:os";
import {
  canonicalizeGrantPathSync,
  matchNormalizedGlob,
  type CapabilityGrantStore,
} from "./capabilityGrants.ts";
import type { CostAuditLog } from "./costAudit.ts";
import { DataRoutingPolicy } from "./dataRoutingPolicy.ts";
import {
  extractMemoryPathRefs,
  getCrossSlashAtPlusVariants,
  stripTrailingRefPunctuation,
} from "./exclusionPolicy.ts";
import { OWNER_ONLY_TOOLS } from "./household.ts";
import type { PolicyContext } from "./permissions.ts";
import { decodeFileUriInput, isPrivatePath, isSensitivePath, safePercentDecode } from "./riskRules.ts";
import { PRIVATE_KEY_HEADER_TEST_RE, withoutSecrets } from "./secrets.ts";

export type A2aTrustTier = "trusted" | "household" | "colleague" | "limited" | "untrusted";
export type A2aDisclosureMode = "free_busy_only" | "full_calendar" | "custom";

export interface A2aPeerConfig {
  trustTier: A2aTrustTier;
  allowedSkills?: readonly string[];
  allowedIntents?: readonly string[];
  maxSpendUsd?: number;
  label?: string;
}

export interface A2aPolicyRule {
  id: string;
  effect: "allow" | "deny";
  peerIds?: readonly string[];
  trustTiers?: readonly A2aTrustTier[];
  skills?: readonly string[];
  intents?: readonly string[];
  directions?: readonly ("outbound" | "inbound")[];
  disclosureMode?: A2aDisclosureMode;
  allowFields?: readonly string[];
  denyFields?: readonly string[];
  denyPathGlobs?: readonly string[];
  maxSpendUsd?: number;
  reason?: string;
}

export interface A2aPolicyRequest {
  peerId: string;
  direction?: "outbound" | "inbound";
  skillId: string;
  intent?: string;
  taskId?: string;
  payload: Record<string, unknown>;
  sourcePaths?: readonly string[];
  spendUsd?: number;
  policyContext?: PolicyContext;
}

export interface A2aPolicyDecision {
  allowed: boolean;
  reason: string;
  trustTier?: A2aTrustTier;
  disclosureMode?: A2aDisclosureMode;
  filteredPayload?: Record<string, unknown>;
  sanitizedPayload?: Record<string, unknown>;
  disclosedFields?: string[];
  deniedFields?: string[];
  matchedRuleIds?: string[];
}

export interface A2aPolicyEngineOptions {
  peers?: Readonly<Record<string, A2aPeerConfig>>;
  rules?: readonly A2aPolicyRule[];
  capabilityGrants?: CapabilityGrantStore;
  costAudit?: CostAuditLog;
  dataRoutingPolicy?: DataRoutingPolicy;
  policyContext?: PolicyContext | (() => PolicyContext);
  home?: string;
  workspace?: string;
}

const ALWAYS_FORBIDDEN_NORMALIZED_KEYS = new Set([
  "credentials",
  "credential",
  "secrets",
  "secret",
  "apikey",
  "apikeys",
  "authtoken",
  "privatekey",
  "sshprivatekey",
  "password",
  "passwords",
  "passwd",
  "privatememory",
  "privatememories",
  "memories",
  "memorydump",
  "vault",
  "vaultitems",
  "vaultsecrets",
  "screencapture",
  "notifications",
  "cookies",
  "sessiontoken",
  "accesstoken",
  "refreshtoken",
]);

/**
 * Phase v5.3 External Concierge (`AirGapAgent`) PII keys that may NEVER be disclosed raw
 * across untrusted external A2A / WebMCP concierge boundaries.
 */
export const CONCIERGE_FORBIDDEN_PII_NORMALIZED_KEYS: ReadonlySet<string> = new Set([
  ...ALWAYS_FORBIDDEN_NORMALIZED_KEYS,
  "ssn",
  "socialsecurity",
  "socialsecuritynumber",
  "taxid",
  "tin",
  "ein",
  "creditcard",
  "creditcardnumber",
  "cardnumber",
  "pan",
  "cvv",
  "cvc",
  "cardsecuritycode",
  "bankaccount",
  "bankaccountnumber",
  "routingnumber",
  "iban",
  "swift",
  "homeaddress",
  "streetaddress",
  "residentialaddress",
  "billingaddress",
  "address",
  "phone",
  "phonenumber",
  "mobilephone",
  "cellphone",
  "email",
  "emailaddress",
  "personalemail",
  "dob",
  "dateofbirth",
  "birthdate",
  "passport",
  "passportnumber",
  "driverslicense",
  "driverlicense",
  "nationalid",
  "medicalnotes",
  "medicalhistory",
  "healthconditions",
  "healthrecords",
  "prescriptions",
  "diagnosis",
  "financialnotes",
  "bankbalance",
  "salary",
  "income",
  "networth",
  "taxreturn",
  "unrelatedcontacts",
  "contacts",
  "addressbook",
  "emergencycontact",
  "seedphrase",
  "recoveryphrase",
  "pin",
]);

/** Normalizes a payload/profile field key and reports whether it is a forbidden concierge PII/secret key. */
export function isForbiddenConciergePiiKey(key: string): boolean {
  const norm = normalizeKey(key);
  return CONCIERGE_FORBIDDEN_PII_NORMALIZED_KEYS.has(norm);
}

const FREE_BUSY_DENIED_FIELDS = new Set([
  "title",
  "titles",
  "calendar_titles",
  "calendartitles",
  "attendees",
  "location",
  "description",
  "notes",
  "note",
  "privateevents",
  "privatetitle",
  "subject",
]);

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  PRIVATE_KEY_HEADER_TEST_RE,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /\b(?:password|passwd|api[_-]?key|secret[_-]?token|auth[_-]?token)\s*[:=]\s*["']?[^\s"']{6,}/i,
];

const SENSITIVE_TEXT_PATH_RE =
  /(?:~[\\/](?:finance|\.ssh|\.gnupg|\.aws)(?:[\\/]|$|\b)|(?:\/home|\/Users)\/[^/\s\\]+[\\/]finance(?:[\\/]|$|\b)|[A-Za-z]:[\\/]Users[\\/][^\\/\s]+[\\/]finance(?:[\\/]|$|\b)|\/\.ssh\/|\/\.gnupg\/|\/\.aws\/|\/\.env(?:\.|$|\s|\/|[\]}>"'`),;|@&!?#+$%*=^:-])|(?:^|[\s"'`(=:/[{<\]}>;,|@&!?#+$%*^-])(?:\.\.(?:\/+\.\.)*\/|\/)etc\/(?:shadow|gshadow|sudoers)(?:\b|\.d\/))/i;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function escapeRegExpLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function expandTildeInText(raw: string, homeDir: string): string {
  const cleanHome = homeDir.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "");
  if (!cleanHome) return raw;
  return raw.replace(/(^|[\s"'`(=;,:[\]{}<>|@&!?#+$%*^-])~(?=[\\/]|$)/g, `$1${cleanHome}`);
}

function collapsePathDotSegments(raw: string, homeDir?: string): string {
  const source = homeDir ? expandTildeInText(raw, homeDir) : raw;
  const normalized = source
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/(?<=\/)\s*(\.\.?)\s*(?=\/|$)/g, "$1");
  const segments = normalized.split("/");
  type StackFrame = {
    text: string;
    isBoundary: boolean;
    rooted: boolean;
    hasTilde?: boolean;
    noSlashAfter?: boolean;
  };
  const stack: StackFrame[] = [];
  const HARD_DELIM_TAIL_RE =
    /^(.*(?:[\r\n"'`(=;,[\]{}<>|@&!?#+$%*^]|(?:^|[\s"'`(=;,[\]{}<>|@&!?#+$%*^])-))([^\r\n"'`(=;,[\]{}<>|@&!?#+$%*^-]+)$/;

  const pushSegment = (seg: string, idx: number): void => {
    if (idx === 0 && seg === "") {
      stack.push({ text: "", isBoundary: true, rooted: true });
      return;
    }
    if (seg === "~" || /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$%*^-])~$/.test(seg)) {
      stack.push({ text: seg, isBoundary: true, rooted: true, hasTilde: true });
      return;
    }
    if (
      /[\s"'`(=;,:[{<\]}>|@&!?#+$%*^-]$/.test(seg) ||
      /(?:^|[\s"'`(=;,[\]{}<>|@&!?#+$%*^-])[A-Za-z]:$/.test(seg) ||
      /(?:^|[\s"'`(=;,[\]{}<>|@&!?#+$%*^-])file:$/i.test(seg)
    ) {
      stack.push({ text: seg, isBoundary: true, rooted: true });
      return;
    }
    const hardMatch = HARD_DELIM_TAIL_RE.exec(seg);
    if (hardMatch && hardMatch[1] !== undefined && hardMatch[2] !== undefined) {
      stack.push({
        text: hardMatch[1],
        isBoundary: true,
        rooted: false,
        noSlashAfter: true,
      });
      const tail = hardMatch[2];
      stack.push({
        text: tail,
        isBoundary: !/^[A-Za-z]:$/.test(tail) && tail.includes(":"),
        rooted: false,
      });
      return;
    }
    stack.push({
      text: seg,
      isBoundary: !/^[A-Za-z]:$/.test(seg) && seg.includes(":"),
      rooted: false,
    });
  };

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] ?? "";
    const trimmed = seg.trim();
    if (trimmed === ".") {
      if (i === 0 && seg === "") {
        stack.push({ text: "", isBoundary: true, rooted: true });
      }
      continue;
    }
    if (trimmed === "..") {
      const top = stack[stack.length - 1];
      if (top && top.hasTilde) {
        top.text = top.text.slice(0, -1);
        top.hasTilde = false;
        continue;
      }
      if (top && !top.isBoundary && top.text !== "..") {
        stack.pop();
      } else if (!top || !top.rooted) {
        stack.push({ text: "..", isBoundary: false, rooted: false });
      }
      continue;
    }
    pushSegment(seg, i);
  }
  if (stack.length === 1 && stack[0]?.text === "") {
    return "/";
  }
  let out = "";
  for (let i = 0; i < stack.length; i += 1) {
    const frame = stack[i];
    if (!frame) continue;
    const prev = i > 0 ? stack[i - 1] : undefined;
    if (i > 0 && !prev?.noSlashAfter) {
      out += "/";
    }
    out += frame.text;
  }
  return out;
}

function extractFileUriCandidates(text: string, homeDir?: string): string[] {
  const out: string[] = [];
  for (const re of [
    /file:(?:\/\/(?:localhost)?|(?=\/)|(?=~(?:[\\/]|$))|(?=[A-Za-z]:(?:[\\/]|~(?:[\\/]|$))))([^\r\n"'<>[\]{}]*)/gi,
    /file:(?:\/\/(?:localhost)?|(?=\/)|(?=~(?:[\\/]|$))|(?=[A-Za-z]:(?:[\\/]|~(?:[\\/]|$))))([^\s"'<>[\]{}]*)/gi,
  ]) {
    for (const match of text.matchAll(re)) {
      const whole = match[0];
      const decodedWhole = decodeFileUriInput(whole);
      const group = match[1] ?? "";
      for (const candidate of [decodedWhole, safePercentDecode(group)]) {
        if (!candidate) continue;
        const collapsedVariants = [collapsePathDotSegments(candidate)];
        if (homeDir) {
          collapsedVariants.push(collapsePathDotSegments(candidate, homeDir));
        }
        out.push(candidate);
        for (const collapsed of collapsedVariants) {
          out.push(collapsed);
          const winStripped = collapsed.replace(/^\/([A-Za-z]:\/)/, "$1");
          if (winStripped !== collapsed) out.push(winStripped);
        }
      }
    }
  }
  return out;
}

function addNonUrlSuffixStrippedVariants(
  candidates: Set<string>,
  raw: string,
  homeDir?: string,
): void {
  const trimmed = raw.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed) || /^[A-Za-z]:$/.test(trimmed)) return;
  const pushStripped = (variant: string): void => {
    candidates.add(variant);
    candidates.add(collapsePathDotSegments(variant));
    if (homeDir) {
      candidates.add(collapsePathDotSegments(variant, homeDir));
    }
  };
  const nulStripped = trimmed.replace(/\0[\s\S]*$/, "").trim();
  if (nulStripped && nulStripped !== trimmed) {
    pushStripped(nulStripped);
  }
  const baseSet = new Set<string>([trimmed]);
  if (nulStripped) baseSet.add(nulStripped);
  for (const item of [...baseSet]) {
    const punctStripped = stripTrailingRefPunctuation(item).trim();
    if (punctStripped && punctStripped !== item) {
      pushStripped(punctStripped);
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
      const stripped = `${dirPart}${tailStripped}`.trim();
      if (stripped) {
        pushStripped(stripped);
        const strippedPunct = stripTrailingRefPunctuation(stripped).trim();
        if (strippedPunct && strippedPunct !== stripped) {
          pushStripped(strippedPunct);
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
      pushStripped(crossSlashCandidate);
      const crossPunct = stripTrailingRefPunctuation(crossSlashCandidate).trim();
      if (crossPunct && crossPunct !== crossSlashCandidate) {
        pushStripped(crossPunct);
      }
    }
    const crossAtPlusRest = crossSlashRest.replace(/(?<![/\\])[@+][\s\S]*$/, "").trim();
    const crossAtPlusCandidate = `${schemeOrDrivePrefix}${crossAtPlusRest}`.trim();
    if (
      crossAtPlusCandidate &&
      crossAtPlusCandidate !== base &&
      crossAtPlusCandidate !== crossSlashCandidate &&
      !/^(?:file:(?:\/\/(?:localhost)?)?|\/?[A-Za-z]:)$/i.test(crossAtPlusCandidate)
    ) {
      pushStripped(crossAtPlusCandidate);
      const crossAtPlusPunct = stripTrailingRefPunctuation(crossAtPlusCandidate).trim();
      if (crossAtPlusPunct && crossAtPlusPunct !== crossAtPlusCandidate) {
        pushStripped(crossAtPlusPunct);
      }
    }
  }
}

function containsSensitiveString(
  value: unknown,
  extraPathPrefixes: readonly string[] = [],
  depth = 0,
  homeDir?: string,
): boolean {
  if (depth > 32) return true;
  if (typeof value === "string") {
    const decoded = safePercentDecode(value);
    const collapsed = collapsePathDotSegments(decoded);
    const collapsedHome = homeDir ? collapsePathDotSegments(decoded, homeDir) : collapsed;
    const candidates = new Set([
      value,
      decoded,
      value.replace(/\\/g, "/"),
      collapsed,
      collapsedHome,
      ...extractFileUriCandidates(value, homeDir),
      ...extractFileUriCandidates(decoded, homeDir),
    ]);
    for (const direct of [...candidates]) {
      if (!/^https?:\/\//i.test(direct) && !/https?:\/\//i.test(direct)) {
        addNonUrlSuffixStrippedVariants(candidates, direct, homeDir);
      }
    }
    for (const src of [value, decoded]) {
      for (const { ref, isUrlField } of extractMemoryPathRefs({ sourceExcerpt: src })) {
        candidates.add(ref);
        const refDecoded = safePercentDecode(ref);
        candidates.add(refDecoded);
        if (!isUrlField) {
          addNonUrlSuffixStrippedVariants(candidates, ref, homeDir);
          addNonUrlSuffixStrippedVariants(candidates, refDecoded, homeDir);
        }
        if (
          !isUrlField &&
          /^file:(?:\/\/|\/|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i.test(
            refDecoded,
          )
        ) {
          const uriDecoded = decodeFileUriInput(refDecoded);
          candidates.add(uriDecoded);
          candidates.add(collapsePathDotSegments(uriDecoded));
          if (homeDir) {
            candidates.add(collapsePathDotSegments(uriDecoded, homeDir));
          }
          addNonUrlSuffixStrippedVariants(candidates, uriDecoded, homeDir);
        }
        candidates.add(collapsePathDotSegments(refDecoded));
        if (homeDir) {
          candidates.add(collapsePathDotSegments(refDecoded, homeDir));
        }
      }
    }
    for (const candidate of candidates) {
      if (SECRET_PATTERNS.some((re) => re.test(candidate))) return true;
      if (withoutSecrets(candidate) !== candidate) return true;
      if (SENSITIVE_TEXT_PATH_RE.test(candidate) || isSensitivePath(candidate)) return true;
      if (extraPathPrefixes.length > 0) {
        const normalizedVal = candidate.replace(/\\/g, "/");
        for (const prefix of extraPathPrefixes) {
          if (!prefix) continue;
          const cleanPrefix = collapsePathDotSegments(safePercentDecode(prefix)).replace(/(?<!\/)\/+$/, "");
          if (!cleanPrefix) continue;
          const prefixRe = new RegExp(`${escapeRegExpLiteral(cleanPrefix)}(?:/|$|\\b)`, "i");
          if (prefixRe.test(normalizedVal)) return true;
        }
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsSensitiveString(item, extraPathPrefixes, depth + 1, homeDir));
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value as Record<string, unknown>).some(
      ([k, v]) =>
        containsSensitiveString(k, extraPathPrefixes, depth + 1, homeDir) ||
        containsSensitiveString(v, extraPathPrefixes, depth + 1, homeDir),
    );
  }
  return false;
}

function stripForbiddenNested(
  value: unknown,
  deniedNormalized: ReadonlySet<string>,
  depth = 0,
): unknown {
  if (depth > 16) return undefined;
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenNested(item, deniedNormalized, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const norm = normalizeKey(k);
      if (ALWAYS_FORBIDDEN_NORMALIZED_KEYS.has(norm) || deniedNormalized.has(norm)) {
        continue;
      }
      out[k] = stripForbiddenNested(v, deniedNormalized, depth + 1);
    }
    return out;
  }
  return value;
}

function ruleMatches(
  rule: A2aPolicyRule,
  peerId: string,
  trustTier: A2aTrustTier,
  direction: "outbound" | "inbound",
  skillId: string,
  intent: string | undefined,
): boolean {
  if (rule.peerIds && rule.peerIds.length > 0 && !rule.peerIds.includes(peerId)) {
    return false;
  }
  if (rule.trustTiers && rule.trustTiers.length > 0 && !rule.trustTiers.includes(trustTier)) {
    return false;
  }
  if (rule.directions && rule.directions.length > 0 && !rule.directions.includes(direction)) {
    return false;
  }
  if (rule.skills && rule.skills.length > 0 && !rule.skills.includes(skillId)) {
    return false;
  }
  if (rule.intents && rule.intents.length > 0) {
    const candidate = intent ?? skillId;
    if (!rule.intents.includes(candidate)) return false;
  }
  return true;
}

export class A2aPolicyEngine {
  private readonly peers = new Map<string, A2aPeerConfig>();
  private readonly rules: A2aPolicyRule[] = [];
  private readonly capabilityGrants?: CapabilityGrantStore;
  private readonly costAudit?: CostAuditLog;
  private readonly dataRoutingPolicy: DataRoutingPolicy;
  private readonly policyContext?: PolicyContext | (() => PolicyContext);
  private readonly home: string;
  private readonly workspace: string;

  constructor(options: A2aPolicyEngineOptions = {}) {
    this.home = options.home ?? homedir();
    this.workspace = options.workspace ?? process.cwd();
    this.capabilityGrants = options.capabilityGrants;
    this.costAudit = options.costAudit;
    this.policyContext = options.policyContext;
    this.dataRoutingPolicy =
      options.dataRoutingPolicy ??
      new DataRoutingPolicy({
        home: this.home,
        workspace: this.workspace,
        includeDefaults: true,
      });

    for (const [peerId, cfg] of Object.entries(options.peers ?? {})) {
      this.peers.set(peerId, { ...cfg });
    }
    for (const rule of options.rules ?? []) {
      this.rules.push({ ...rule });
    }
  }

  setPeer(peerId: string, config: A2aPeerConfig): void {
    this.peers.set(peerId, { ...config });
  }

  removePeer(peerId: string): boolean {
    return this.peers.delete(peerId);
  }

  listPeers(): Record<string, A2aPeerConfig> {
    const out: Record<string, A2aPeerConfig> = {};
    for (const [id, cfg] of this.peers.entries()) {
      out[id] = { ...cfg };
    }
    return out;
  }

  addRule(rule: A2aPolicyRule): void {
    const idx = this.rules.findIndex((r) => r.id === rule.id);
    if (idx >= 0) {
      this.rules[idx] = { ...rule };
    } else {
      this.rules.push({ ...rule });
    }
  }

  removeRule(ruleId: string): boolean {
    const idx = this.rules.findIndex((r) => r.id === ruleId);
    if (idx < 0) return false;
    this.rules.splice(idx, 1);
    return true;
  }

  listRules(): readonly A2aPolicyRule[] {
    return this.rules.map((r) => ({ ...r }));
  }

  private deny(
    reason: string,
    extras: Partial<Omit<A2aPolicyDecision, "allowed" | "reason">> = {},
  ): A2aPolicyDecision {
    return {
      allowed: false,
      reason: withoutSecrets(reason),
      filteredPayload: {},
      sanitizedPayload: {},
      ...extras,
    };
  }

  private isSourcePathDenied(
    sourcePaths: readonly string[],
    extraGlobs: readonly string[],
  ): boolean {
    if (sourcePaths.length === 0) return false;
    const logicalFinancePrefix = `${this.home.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "")}/finance`;
    const canonFinancePrefix = canonicalizeGrantPathSync("~/finance", {
      home: this.home,
      workspace: this.workspace,
    });
    const sensitivePrefixes = [...new Set([logicalFinancePrefix, canonFinancePrefix])];
    const routingPaths = new Set<string>(sourcePaths);

    for (const rawPath of sourcePaths) {
      const pctDecoded = safePercentDecode(rawPath);
      const decodedRaw = safePercentDecode(decodeFileUriInput(pctDecoded));
      const collapsedRaw = collapsePathDotSegments(decodedRaw);
      const collapsedHome = collapsePathDotSegments(decodedRaw, this.home);
      const candidates = new Set<string>([
        rawPath,
        pctDecoded,
        decodedRaw,
        collapsedRaw,
        collapsedHome,
        ...extractFileUriCandidates(rawPath, this.home),
        ...extractFileUriCandidates(pctDecoded, this.home),
        ...extractFileUriCandidates(decodedRaw, this.home),
      ]);
      const globRawCandidates = new Set<string>(candidates);
      for (const direct of [...candidates]) {
        if (!/^https?:\/\//i.test(direct) && !/https?:\/\//i.test(direct)) {
          addNonUrlSuffixStrippedVariants(candidates, direct, this.home);
          for (const apVar of getCrossSlashAtPlusVariants(direct)) {
            candidates.add(apVar);
            globRawCandidates.add(apVar);
          }
        }
      }
      for (const src of [rawPath, pctDecoded, decodedRaw]) {
        for (const { ref, isUrlField, skipPathGlobs } of extractMemoryPathRefs({ sourceExcerpt: src })) {
          candidates.add(ref);
          const refDecoded = safePercentDecode(ref);
          candidates.add(refDecoded);
          if (!isUrlField && !skipPathGlobs) {
            globRawCandidates.add(ref);
            globRawCandidates.add(refDecoded);
            globRawCandidates.add(collapsePathDotSegments(refDecoded));
            globRawCandidates.add(collapsePathDotSegments(refDecoded, this.home));
          }
          if (!isUrlField) {
            addNonUrlSuffixStrippedVariants(candidates, ref, this.home);
            addNonUrlSuffixStrippedVariants(candidates, refDecoded, this.home);
          }
          if (
            !isUrlField &&
            /^file:(?:\/\/|\/|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i.test(
              refDecoded,
            )
          ) {
            const uriDecoded = decodeFileUriInput(refDecoded);
            const uriCollapsed = collapsePathDotSegments(uriDecoded);
            const uriCollapsedHome = collapsePathDotSegments(uriDecoded, this.home);
            candidates.add(uriDecoded);
            candidates.add(uriCollapsed);
            candidates.add(uriCollapsedHome);
            if (!skipPathGlobs) {
              globRawCandidates.add(uriDecoded);
              globRawCandidates.add(uriCollapsed);
              globRawCandidates.add(uriCollapsedHome);
            }
            addNonUrlSuffixStrippedVariants(candidates, uriDecoded, this.home);
          }
          candidates.add(collapsePathDotSegments(refDecoded));
          candidates.add(collapsePathDotSegments(refDecoded, this.home));
        }
      }
      for (const candidate of candidates) {
        if (candidate && !/^https?:\/\//i.test(candidate)) {
          routingPaths.add(candidate);
          if (process.platform !== "win32" && /^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/.test(candidate)) {
            routingPaths.add(candidate.replace(/^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/, ""));
          }
        }
        if (
          /^~[\\/]finance(?:[\\/]|$)/i.test(candidate.trim()) ||
          SENSITIVE_TEXT_PATH_RE.test(candidate) ||
          isSensitivePath(candidate)
        ) {
          return true;
        }
        const normalizedVal = candidate.replace(/\\/g, "/");
        for (const prefix of sensitivePrefixes) {
          if (!prefix) continue;
          const cleanPrefix = collapsePathDotSegments(safePercentDecode(prefix)).replace(/(?<!\/)\/+$/, "");
          if (!cleanPrefix) continue;
          const prefixRe = new RegExp(`${escapeRegExpLiteral(cleanPrefix)}(?:/|$|\\b)`, "i");
          if (prefixRe.test(normalizedVal)) {
            return true;
          }
        }
      }
      const canon = canonicalizeGrantPathSync(rawPath, {
        home: this.home,
        workspace: this.workspace,
      });
      const canonChecks = new Set<string>([
        canon,
        canonicalizeGrantPathSync(pctDecoded, { home: this.home, workspace: this.workspace }),
        canonicalizeGrantPathSync(decodedRaw, { home: this.home, workspace: this.workspace }),
        canonicalizeGrantPathSync(collapsedHome, { home: this.home, workspace: this.workspace }),
      ]);
      const globCanonTargets = new Set<string>(canonChecks);
      for (const item of [...globRawCandidates]) {
        if (!item || /^https?:\/\//i.test(item)) continue;
        const itemNorm = item.replace(/\\/g, "/");
        const itemVariants = [itemNorm];
        if (process.platform !== "win32" && /^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/.test(itemNorm)) {
          itemVariants.push(itemNorm.replace(/^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/, ""));
        }
        for (const variant of itemVariants) {
          const c = canonicalizeGrantPathSync(variant, {
            home: this.home,
            workspace: this.workspace,
          });
          canonChecks.add(c);
          globCanonTargets.add(c);
        }
      }
      for (const cPath of canonChecks) {
        if (isPrivatePath(cPath, { home: this.home, workspace: this.workspace })) {
          return true;
        }
      }
      for (const glob of extraGlobs) {
        for (const target of globCanonTargets) {
          if (matchNormalizedGlob(target, glob, { home: this.home, workspace: this.workspace })) {
            return true;
          }
        }
      }
    }
    const routingDecision = this.dataRoutingPolicy.evaluate({
      paths: [...routingPaths],
      targetLocality: "remote-internet",
    });
    if (!routingDecision.allowed || routingDecision.mode === "local-only") {
      return true;
    }
    return false;
  }

  evaluate(request: A2aPolicyRequest): A2aPolicyDecision {
    const direction = request.direction ?? "outbound";
    const peer = this.peers.get(request.peerId);
    if (!peer) {
      return this.deny("Unknown A2A peer denied by default.");
    }
    const ctx =
      request.policyContext ??
      (typeof this.policyContext === "function" ? this.policyContext() : this.policyContext);
    if (ctx?.handsOff === true) {
      return this.deny("Hands-off mode blocks A2A disclosure.", { trustTier: peer.trustTier });
    }
    if (ctx?.visualTaint === true || ctx?.sight?.isVisuallyTainted() === true) {
      return this.deny("Active visual taint latch blocks A2A disclosure.", {
        trustTier: peer.trustTier,
      });
    }
    if (ctx?.readOutsideText === true && !this.capabilityGrants && direction === "outbound") {
      return this.deny("Active taint latch blocks outbound A2A disclosure.", {
        trustTier: peer.trustTier,
      });
    }
    if (peer.trustTier === "untrusted") {
      return this.deny("Untrusted A2A peer denied.", { trustTier: peer.trustTier });
    }
    if (!request.skillId || OWNER_ONLY_TOOLS.has(request.skillId)) {
      return this.deny("Requested A2A skill is privileged or invalid.", {
        trustTier: peer.trustTier,
      });
    }
    if (peer.allowedSkills !== undefined && !peer.allowedSkills.includes(request.skillId)) {
      return this.deny("A2A peer is not authorized for the requested skill.", {
        trustTier: peer.trustTier,
      });
    }
    if (peer.allowedIntents !== undefined) {
      const intentKey = request.intent ?? request.skillId;
      if (!peer.allowedIntents.includes(intentKey)) {
        return this.deny("A2A peer is not authorized for the requested intent.", {
          trustTier: peer.trustTier,
        });
      }
    }

    let matchedGrantId: string | null = null;
    if (this.capabilityGrants) {
      const taskId = request.taskId?.trim() ?? "";
      if (!taskId) {
        return this.deny("A2A request lacks a scoped taskId capability grant.", {
          trustTier: peer.trustTier,
        });
      }
      const matched =
        this.capabilityGrants.match({
          taskId,
          toolName: `a2a:${request.skillId}`,
          paths: request.sourcePaths,
          requiresPathMatch: true,
          readOutsideText: ctx?.readOutsideText,
          home: this.home,
          workspace: this.workspace,
        }) ??
        this.capabilityGrants.match({
          taskId,
          toolName: request.skillId,
          paths: request.sourcePaths,
          requiresPathMatch: true,
          readOutsideText: ctx?.readOutsideText,
          home: this.home,
          workspace: this.workspace,
        });
      if (!matched) {
        return this.deny("No active CapabilityGrant authorizes this A2A request.", {
          trustTier: peer.trustTier,
        });
      }
      matchedGrantId = matched.grantId;
    }

    const matchingRules = this.rules.filter((rule) =>
      ruleMatches(rule, request.peerId, peer.trustTier, direction, request.skillId, request.intent),
    );
    const denyRules = matchingRules.filter((r) => r.effect === "deny");
    const allowRules = matchingRules.filter((r) => r.effect === "allow");
    const extraDenyGlobs = matchingRules.flatMap((r) => r.denyPathGlobs ?? []);

    if (request.sourcePaths && this.isSourcePathDenied(request.sourcePaths, extraDenyGlobs)) {
      return this.deny("A2A disclosure blocked by local-only private path rule.", {
        trustTier: peer.trustTier,
      });
    }

    if (denyRules.length > 0) {
      return this.deny(denyRules[0]?.reason ?? "A2A request denied by policy rule.", {
        trustTier: peer.trustTier,
        matchedRuleIds: denyRules.map((r) => r.id),
      });
    }

    if (allowRules.length === 0) {
      return this.deny("No matching A2A allow rule permits this request.", {
        trustTier: peer.trustTier,
      });
    }

    if (typeof request.spendUsd === "number" && Number.isFinite(request.spendUsd) && request.spendUsd > 0) {
      const limits: number[] = [];
      if (typeof peer.maxSpendUsd === "number") limits.push(peer.maxSpendUsd);
      for (const r of allowRules) {
        if (typeof r.maxSpendUsd === "number") limits.push(r.maxSpendUsd);
      }
      const maxAllowedSpend = limits.length > 0 ? Math.min(...limits) : 0;
      if (request.spendUsd > maxAllowedSpend) {
        return this.deny("A2A request exceeds configured spend authority limit.", {
          trustTier: peer.trustTier,
          matchedRuleIds: allowRules.map((r) => r.id),
        });
      }
    }

    const disclosureModes = allowRules
      .map((r) => r.disclosureMode)
      .filter((m): m is A2aDisclosureMode => m !== undefined);
    const effectiveDisclosureMode: A2aDisclosureMode = disclosureModes.includes("free_busy_only")
      ? "free_busy_only"
      : (disclosureModes[0] ?? "custom");

    const deniedExact = new Set<string>();
    const deniedNorm = new Set<string>(ALWAYS_FORBIDDEN_NORMALIZED_KEYS);
    if (effectiveDisclosureMode === "free_busy_only") {
      for (const f of FREE_BUSY_DENIED_FIELDS) {
        deniedNorm.add(normalizeKey(f));
      }
    }
    for (const r of allowRules) {
      for (const f of r.denyFields ?? []) {
        deniedExact.add(f);
        deniedNorm.add(normalizeKey(f));
      }
    }

    const allowSet = new Set<string>();
    let hasAllowList = false;
    for (const r of allowRules) {
      if (r.allowFields && r.allowFields.length > 0) {
        hasAllowList = true;
        for (const f of r.allowFields) allowSet.add(f);
      }
    }

    const filtered: Record<string, unknown> = {};
    const disclosedFields: string[] = [];
    const deniedFields: string[] = [];

    for (const [key, rawVal] of Object.entries(request.payload ?? {})) {
      const norm = normalizeKey(key);
      if (
        ALWAYS_FORBIDDEN_NORMALIZED_KEYS.has(norm) ||
        deniedExact.has(key) ||
        deniedNorm.has(norm)
      ) {
        deniedFields.push(key);
        continue;
      }
      if (hasAllowList && !allowSet.has(key)) {
        deniedFields.push(key);
        continue;
      }
      const cleanedVal = stripForbiddenNested(rawVal, deniedNorm);
      filtered[key] = cleanedVal;
      disclosedFields.push(key);
    }

    const logicalFinancePrefix = `${this.home.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "")}/finance`;
    const canonFinancePrefix = canonicalizeGrantPathSync("~/finance", {
      home: this.home,
      workspace: this.workspace,
    });
    const sensitivePrefixes = [...new Set([logicalFinancePrefix, canonFinancePrefix])];

    if (containsSensitiveString(filtered, sensitivePrefixes, 0, this.home)) {
      return this.deny("Blocked outbound A2A payload containing detected secrets or private paths.", {
        trustTier: peer.trustTier,
        disclosureMode: effectiveDisclosureMode,
        matchedRuleIds: allowRules.map((r) => r.id),
      });
    }

    if (matchedGrantId && this.capabilityGrants) {
      const consumed = this.capabilityGrants.consume(matchedGrantId);
      if (!consumed) {
        return this.deny("CapabilityGrant exhausted or expired prior to A2A disclosure.", {
          trustTier: peer.trustTier,
        });
      }
    }

    if (this.costAudit) {
      this.costAudit.record({
        taskId: request.taskId?.trim() || `a2a:${request.peerId}:${request.skillId}`,
        kind: "tool_disclosure",
        sourceKind: "a2a",
        locality: "remote-internet",
        disclosedDataKinds: disclosedFields,
        disclosedTargets: [request.peerId],
        ...(matchedGrantId ? { grantId: matchedGrantId } : {}),
      });
    }

    return {
      allowed: true,
      reason: "Allowed by A2A policy.",
      trustTier: peer.trustTier,
      disclosureMode: effectiveDisclosureMode,
      filteredPayload: filtered,
      sanitizedPayload: filtered,
      disclosedFields,
      deniedFields,
      matchedRuleIds: allowRules.map((r) => r.id),
    };
  }

  /**
   * Phase v5.3 External Concierge outbound screening: enforces strict PII/secret key stripping
   * and sensitive-string/path scanning on minimized external concierge payloads in addition to
   * hands-off / visual-taint guards.
   */
  screenConciergePayload(input: {
    audience: string;
    purpose: string;
    payload: Record<string, unknown>;
    policyContext?: PolicyContext;
  }): {
    allowed: boolean;
    reason: string;
    sanitizedPayload: Record<string, unknown>;
    deniedFields: string[];
  } {
    const ctx =
      input.policyContext ??
      (typeof this.policyContext === "function" ? this.policyContext() : this.policyContext);
    if (ctx?.handsOff === true) {
      return {
        allowed: false,
        reason: "Hands-off mode blocks external concierge disclosure.",
        sanitizedPayload: {},
        deniedFields: Object.keys(input.payload),
      };
    }
    if (ctx?.locked === true) {
      return {
        allowed: false,
        reason: "Locked session blocks external concierge disclosure.",
        sanitizedPayload: {},
        deniedFields: Object.keys(input.payload),
      };
    }
    if (ctx?.visualTaint === true || ctx?.sight?.isVisuallyTainted() === true) {
      return {
        allowed: false,
        reason: "Active visual taint latch blocks external concierge disclosure.",
        sanitizedPayload: {},
        deniedFields: Object.keys(input.payload),
      };
    }

    const sanitized: Record<string, unknown> = {};
    const deniedFields: string[] = [];
    for (const [k, v] of Object.entries(input.payload)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype" || isForbiddenConciergePiiKey(k)) {
        deniedFields.push(k);
        continue;
      }
      sanitized[k] = stripForbiddenNested(v, CONCIERGE_FORBIDDEN_PII_NORMALIZED_KEYS);
    }

    const logicalFinancePrefix = `${this.home.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "")}/finance`;
    const canonFinancePrefix = canonicalizeGrantPathSync("~/finance", {
      home: this.home,
      workspace: this.workspace,
    });
    const sensitivePrefixes = [...new Set([logicalFinancePrefix, canonFinancePrefix])];
    if (containsSensitiveString(sanitized, sensitivePrefixes, 0, this.home)) {
      return {
        allowed: false,
        reason: "Blocked external concierge payload containing detected secrets or private paths.",
        sanitizedPayload: {},
        deniedFields: Object.keys(input.payload),
      };
    }

    return {
      allowed: true,
      reason: `Allowed minimal concierge payload for purpose "${input.purpose}" to "${input.audience}".`,
      sanitizedPayload: sanitized,
      deniedFields,
    };
  }
}
