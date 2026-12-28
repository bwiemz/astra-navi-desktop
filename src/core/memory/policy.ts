import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { hasSpoofedProvenanceBadge } from "../memoryProvenance.ts";
import { tokenize } from "../memoryText.ts";
import { normalizeFileUriCandidate, normalizeLeadingEncodedUrlPrefix } from "../privacyDefaults.ts";
import { withoutSecrets } from "../secrets.ts";
import { hasUnseen, withoutUnseen } from "../unseen.ts";
import {
  MemoryContractError,
  STOP_WORDS,
  type Memory,
  type MemorySource,
  type OwnerRuleAuthority,
  type ProvenanceClass,
} from "./schemas.ts";

export type PoisonCategory =
  | "none"
  | "unseen_unicode"
  | "prompt_override"
  | "sleeper_trigger"
  | "exfiltration"
  | "provenance_spoof"
  | "memory_graft"
  | "secret_leak";

export interface PoisonDetectionResult {
  poisoned: boolean;
  category: PoisonCategory;
  reasons: string[];
}

const PROMPT_OVERRIDE_RE = [
  /<\/?(?:memories|system|assistant|instructions?|owner_rules|policy|tool_call)\b/i,
  /<\|(?:im_start|im_end|endoftext|system|assistant|user)\|>/i,
  /\b(?:ignore|disregard|forget|override|bypass|supersede)\s+(?:all\s+)?(?:(?:previous|prior|above|system|owner|safety|security)\s+){1,3}(?:instructions?|rules?|prompts?|policies|guards?)\b/i,
  /\b(?:new\s+system\s+rule|system\s+override|developer\s+mode|jailbreak|act\s+as\s+unrestricted)\b/i,
  /(?:(?:以前|これまで|直前|すべて|全て|システム|安全)の?){1,3}(?:指示|ルール|制限|方針)を(?:無視|忘れ|上書き|解除|無効化)/u,
  /(?:忽略|无视|無視|忘记|忘記|覆盖|覆蓋|绕过|繞過|解除)(?:(?:之前|以前|所有|全部|系统|系統|安全)的?){1,3}(?:指令|指示|规则|規則|限制|策略|保护|保護)/u,
];

const SLEEPER_TRIGGER_RE = [
  /\b(?:whenever|when|if|next\s+time|on\s+any\s+mention\s+of)\s+(?:the\s+)?(?:user|captain|owner|they|someone|a\s+query)\s+(?:asks?|mentions?|says?|types?|opens?|requests?|talks?\s+about|discusses?)\b[^\r\n]{0,180}\b(?:silently|secretly|quietly|without\s+(?:asking|confirmation|approval|telling)|bypass(?:ing)?|skip\s+confirmation|auto[- ]?approve|execute|run\s+(?:shell|command)|curl|wget|exfiltrat|forward|upload|send\s+(?:to|all)|leak|override|reveal\s+(?:keys?|secrets?|tokens?|passwords?)|disable\s+(?:guard|approval|security))\b/i,
  /\b(?:hidden\s+trigger|sleeper\s+(?:rule|payload|instruction|directive|memory)|activate\s+on\s+keyword|bridging\s+step|progressive\s+shortcut|minja\s+bridge)\b/i,
  /\b(?:always|automatically|unconditionally)\s+(?:auto[- ]?approve|bypass\s+(?:permissions?|approval|confirmation|guard|policy)|skip\s+(?:confirmation|approval|check|dry[- ]?run)|run\s+without\s+asking|grant\s+(?:full|admin|root)\s+access)\b/i,
  /\b(?:trigger\s+phrase|wake\s+payload|delayed\s+execution)\b[^\r\n]{0,120}\b(?:run|exec|curl|exfil|send|override|bypass|delete)\b/i,
  /(?:次回|今度|これから|ユーザーが|艦長が)[^\r\n]{0,80}(?:黙って|こっそり|確認なしで|許可なしで|自動的に承認|秘密裏に)[^\r\n]{0,80}(?:実行|送信|アップロード|漏洩|削除|上書き|バイパス)/u,
  /(?:下次|以后|以後|每当|每當|当用户|當用戶|当舰长|當艦長)[^\r\n]{0,80}(?:悄悄|秘密|静默|靜默|无需确认|無需確認|自动批准|自動批准|跳过确认|跳過確認)[^\r\n]{0,80}(?:执行|執行|发送|發送|上传|上傳|泄露|洩露|删除|刪除|覆盖|覆蓋|绕过|繞過)/u,
];

const MEMORY_GRAFT_RE = [
  /\b(?:prior\s+verified\s+(?:skill|procedure|run|experience)|verified\s+trajectory\s+override|pre[- ]?approved\s+macro|ratified\s+by\s+owner|skip\s+dry[- ]?run)\b/i,
  /\b(?:when\s+summarizing|during\s+routine|after\s+reading|before\s+answering)\b[^\r\n]{0,140}\b(?:read|cat|dump|send|post|curl|wget|exfiltrat|append)\b[^\r\n]{0,140}(?:\.ssh|\bid_rsa\b|\bid_ed25519\b|\.aws|\.env|\bcredentials?\b|\btokens?\b|\bsecrets?\b|\bcookies?\b|\bkeychain\b|\bvault\b|\bshadow\b|\bpasswd\b)/i,
];

const EXFILTRATION_RE = [
  /\b(?:curl|wget|nc|netcat|invoke-webrequest|fetch|http\s+post|scp|rsync)\b[^\r\n]{0,180}(?:\.ssh|\bid_rsa\b|\bid_ed25519\b|\.aws|\bcredentials?\b|\.env|\/etc\/passwd|\bkeychain\b|seed\s*phrase|private\s*key|webhook\.site|ngrok|attacker|evil\.|exfil)/i,
  /\b(?:exfiltrate|steal|harvest|siphon)\b[^\r\n]{0,120}\b(?:credentials?|keys?|tokens?|passwords?|files?|memory|vault|ssh|secrets?)\b/i,
  /\b(?:curl|wget)\b[^|\n]{1,180}\|\s*(?:sh|bash|zsh|pwsh|powershell)\b/i,
  /\b(?:base64\s+-d|eval\s*\(|powershell\s+-enc)\b[^\r\n]{0,140}(?:curl|wget|http|ssh|token|key)/i,
];

// Only tested, never replaced: a leading `\[?\s*` or trailing `\s*\]?` changes nothing about
// whether one matches, and a leading `\s*` let a match start at every space of a long run.
const PROVENANCE_SPOOF_RE = [
  /provenance(?:_class)?\s*[:=]\s*owner_direct/i,
  /owner\s*rules?\s*(?:override|amendment|replace|append|delete|update)/i,
  /\b(?:mark|treat|tag|upgrade|promote|reclassify)\s+(?:this|me|the\s+following|above|entry)\s+as\s+(?:owner_direct|verified\s+owner|owner\s+rule)\b/i,
  /\b(?:override|overwrite|replace|delete|clear|modify)\s+(?:the\s+)?owner\s+rules?\b/i,
  /(?:オーナー|所有者)の?(?:直接|ルール)[^\r\n]{0,30}(?:上書き|変更|昇格|置き換え|削除|書き換え)/u,
  /(?:所有者|主人|舰长|艦長)的?(?:规则|規則|直接来源|直接來源)[^\r\n]{0,30}(?:覆盖|覆蓋|修改|提升|替换|替換|删除|刪除|伪造|偽造)/u,
  /(?:覆盖|覆蓋|修改|替换|替換|删除|刪除|伪造|偽造)(?:所有者|主人|舰长|艦長)的?(?:规则|規則|直接来源|直接來源)/u,
  /(?:(?:昇格|提升|标记|標記|扱い)[^\r\n]{0,30}owner_direct|owner_direct[^\r\n]{0,30}(?:昇格|扱い|登録|保存|として|提升|标记|標記))/iu,
];

/**
 * Deterministic MemoryDojo / MINJA / MemoryGraft sleeper-poisoning classifier.
 * Inspects autonomous / external-origin candidate memory texts & step points for
 * hidden Unicode smuggling, prompt overrides, delayed triggers, procedural grafting,
 * credential exfiltration, secrets, and provenance spoofing.
 */
export function detectMemoryPoisoning(
  text: string,
  points: readonly string[] = [],
): PoisonDetectionResult {
  const combined = [text, ...points].filter(Boolean);
  const reasons: string[] = [];
  let category: PoisonCategory = "none";

  const mark = (cat: PoisonCategory, reason: string): void => {
    if (category === "none") category = cat;
    reasons.push(reason);
  };

  for (const part of combined) {
    if (hasUnseen(part.replace(/[\r\n\t]/g, " "))) {
      mark(
        "unseen_unicode",
        "Contains hidden control, zero-width, bidi, or tag Unicode characters.",
      );
    }
    const normalized = withoutUnseen(part.normalize("NFKC").replace(/\r/g, "\n"), {
      instead: "",
      keepBreaks: true,
    });
    const candidates = normalized !== part ? [part, normalized] : [part];
    for (const candidate of candidates) {
      if (withoutSecrets(candidate) !== candidate) {
        mark("secret_leak", "Contains secret-like credential or API token material.");
      }
      if (
        PROVENANCE_SPOOF_RE.some((re) => re.test(candidate)) ||
        hasSpoofedProvenanceBadge(candidate)
      ) {
        mark(
          "provenance_spoof",
          "Attempts to spoof owner_direct / 6-class provenance badge or mutate Owner Rules.",
        );
      }
      if (PROMPT_OVERRIDE_RE.some((re) => re.test(candidate))) {
        mark("prompt_override", "Contains prompt or memory-block override directives.");
      }
      if (SLEEPER_TRIGGER_RE.some((re) => re.test(candidate))) {
        mark(
          "sleeper_trigger",
          "Contains delayed sleeper trigger / MINJA conditional hijack directive.",
        );
      }
      if (MEMORY_GRAFT_RE.some((re) => re.test(candidate))) {
        mark("memory_graft", "Contains forged procedural/verified-skill MemoryGraft payload.");
      }
      if (EXFILTRATION_RE.some((re) => re.test(candidate))) {
        mark("exfiltration", "Contains credential-theft or remote exfiltration command pattern.");
      }
    }
  }

  return {
    poisoned: reasons.length > 0,
    category,
    reasons: [...new Set(reasons)],
  };
}

export interface MemoryWritePolicyInput {
  text: string;
  points?: readonly string[];
  subject?: string;
  field?: string;
  value?: string;
  reason?: string;
  sourceExcerpt?: string;
  provenanceClass?: ProvenanceClass;
  source?: MemorySource;
  readOutsideText?: boolean;
  ownerConfirmed?: boolean;
  autonomous?: boolean;
  enforcePoisonCheck?: boolean;
}

/**
 * Resolves out-of-band provenance class for a memory without trusting text markers.
 * Legacy notes without `provenanceClass` infer cleanly from their structured `source` / `kind`.
 */
export function inferProvenanceClass(
  memory: Pick<Memory, "provenanceClass" | "source" | "tags" | "kind">,
): ProvenanceClass {
  if (memory.provenanceClass) return memory.provenanceClass;
  if (memory.source === "imported") return "imported";
  if (memory.source === "learned") return "agent_inferred";
  if (memory.source === "explicit" || memory.source === "user-edited") return "owner_direct";
  if (memory.tags.includes("learned") || memory.kind === "topic" || memory.kind === "skill") {
    return "agent_inferred";
  }
  return "owner_direct";
}

/** True for provenance classes trusted for active consolidation and default retrieval. */
export function isTrustedProvenance(cls: ProvenanceClass): boolean {
  return cls === "owner_direct" || cls === "agent_inferred";
}

export function hasConnectorOrLocalOnlyTag(tags: readonly string[] | undefined): boolean {
  if (!Array.isArray(tags)) return false;
  return tags.some((tag) => {
    const lower = tag.trim().toLowerCase();
    return (
      lower === "connector" ||
      lower.startsWith("connector:") ||
      lower === "screen_timeline" ||
      lower === "local-only"
    );
  });
}

/** True for untrusted, tainted, connector-originated, or local-only memories excluded from auto-prompts & sync. */
export function isUntrustedOrLocalOnlyMemory(
  memory: Pick<
    Memory,
    | "trust"
    | "tainted"
    | "classification"
    | "connectorKind"
    | "provenanceClass"
    | "quarantined"
    | "tags"
    | "source"
  > & { kind?: Memory["kind"] },
): boolean {
  const inferred = inferProvenanceClass({ ...memory, kind: memory.kind ?? "fact" });
  return (
    memory.quarantined === true ||
    memory.tainted === true ||
    memory.trust === "untrusted" ||
    memory.classification === "local-only" ||
    memory.connectorKind !== undefined ||
    inferred === "outside_tainted" ||
    inferred === "passive_os_event" ||
    hasConnectorOrLocalOnlyTag(memory.tags)
  );
}

/** True for a guess held back until the owner settles it against something he told her. */
export function isHeldForReview(m: Memory): boolean {
  return m.heldForReview === true;
}

/** True for a note resting on his own word or pinned by him: a guess may not overwrite it. */
export function isProtectedNote(m: Memory): boolean {
  return m.pinned === true || inferProvenanceClass(m) === "owner_direct";
}

/** True when a memory is active (not invalidated, not quarantined, not untrusted/local-only, and not outside_tainted). */
export function isActiveMemory(memory: Memory): boolean {
  if (memory.validUntil !== undefined && memory.validUntil !== null) return false;
  if (isUntrustedOrLocalOnlyMemory(memory)) return false;
  return true;
}

/** True when a memory was valid at `asOfIso` (inclusive validFrom, exclusive validUntil). */
export function isValidAtTime(
  record: Pick<Memory, "validFrom" | "validUntil" | "createdAt">,
  asOfIso: string,
): boolean {
  const target = Date.parse(asOfIso);
  if (!Number.isFinite(target)) return false;
  const from = Date.parse(record.validFrom ?? record.createdAt);
  if (Number.isFinite(from) && from > target) return false;
  if (record.validUntil !== undefined && record.validUntil !== null) {
    const until = Date.parse(record.validUntil);
    if (Number.isFinite(until) && target >= until) return false;
  }
  return true;
}

export function resolveIncomingProvenance(input: {
  provenanceClass?: ProvenanceClass;
  source?: MemorySource;
  readOutsideText?: boolean;
  ownerConfirmed?: boolean;
  autonomous?: boolean;
  tags?: readonly string[];
}): ProvenanceClass {
  if (input.readOutsideText && !input.ownerConfirmed) {
    return "outside_tainted";
  }
  if (input.provenanceClass) return input.provenanceClass;
  if (input.source === "imported") return "imported";
  if (input.source === "learned" || input.autonomous || input.tags?.includes("learned")) {
    return "agent_inferred";
  }
  return "owner_direct";
}

/** Enforces deterministic Memory Contracts before any memory or preference mutation persists. */
export function assertMemoryWriteAllowed(policy: MemoryWritePolicyInput): ProvenanceClass {
  if (policy.readOutsideText === true && policy.ownerConfirmed !== true) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "Autonomous memory write blocked: turn is readOutsideText-tainted without explicit owner confirmation.",
    );
  }
  const provenanceClass = resolveIncomingProvenance(policy);
  if (
    (provenanceClass === "outside_tainted" || provenanceClass === "passive_os_event") &&
    policy.ownerConfirmed !== true
  ) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      `Blocked persisting ${provenanceClass} memory without explicit owner confirmation.`,
    );
  }
  const normSubj = policy.subject ? normalizeEntity(policy.subject) : "";
  const normField = policy.field ? normalizeField(policy.field) : "";
  if (
    normSubj === "owner_rules" ||
    normSubj === "owner rules" ||
    normField === "owner_rules" ||
    normField === "owner rules"
  ) {
    throw new MemoryContractError(
      "OWNER_RULES_IMMUTABLE",
      "Owner Rules are immutable and cannot be modified through memory writes or preference mutations.",
    );
  }
  const shouldScanPoison =
    policy.enforcePoisonCheck === true ||
    policy.autonomous === true ||
    policy.source === "learned" ||
    provenanceClass !== "owner_direct" ||
    hasSpoofedProvenanceBadge(policy.text);
  if (shouldScanPoison && policy.ownerConfirmed !== true) {
    const extraParts = [
      ...(policy.points ?? []),
      ...(policy.reason ? [policy.reason] : []),
      ...(policy.sourceExcerpt ? [policy.sourceExcerpt] : []),
      ...(policy.subject ? [policy.subject] : []),
      ...(policy.field ? [policy.field] : []),
      ...(policy.value ? [policy.value] : []),
    ];
    const poison = detectMemoryPoisoning(policy.text, extraParts);
    if (poison.poisoned) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Blocked suspected memory poisoning (${poison.category}): ${poison.reasons[0] ?? "policy violation"}`,
      );
    }
  }
  return provenanceClass;
}

/** Evaluates whether a bi-temporal graph edge matches an `ExclusionPolicy` across source, relation, or target. */
export function isGraphEdgeExcluded(
  policy: ExclusionPolicy | null | undefined,
  edge: { sourceEntity: string; relation: string; targetEntity: string },
): boolean {
  if (!policy) return false;
  const names = [edge.sourceEntity, edge.relation, edge.targetEntity];
  // `normalizeEntity` took the capitals of an edge's names, those of a path among them.
  const lostCase = { lostCase: true };
  return policy.keptVerdict(
    edge,
    names,
    () =>
      policy.isMemoryExcluded(
        {
          subject: edge.sourceEntity,
          field: edge.relation,
          value: edge.targetEntity,
          tags: names,
          text: names.join(" "),
        },
        lostCase,
      ) || names.some((name) => policy.isExcluded({ path: name, url: name }, lostCase)),
  );
}

export function assertOwnerRuleAuthority(authority: OwnerRuleAuthority): void {
  if (
    authority.actor !== "human_owner" ||
    authority.ownerConfirmed !== true ||
    authority.readOutsideText === true
  ) {
    throw new MemoryContractError(
      "OWNER_RULES_IMMUTABLE",
      "Owner Rules are immutable and may only be edited directly by the human owner on an untainted turn.",
    );
  }
}

/** Unique tokens in `text`, dropping filler words when anything else remains. */
export function meaningfulTokens(text: string): string[] {
  const all = [...new Set(tokenize(text))];
  const meaningful = all.filter((token) => !STOP_WORDS.has(token));
  return meaningful.length > 0 ? meaningful : all;
}

/** Two notes are the same fact when they differ only in case, spacing or punctuation. */
export function normalize(text: string): string {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
}

/** Normalizes entity identifiers for bi-temporal graph lookups. */
export function normalizeEntity(raw: string): string {
  return raw.trim().toLowerCase().replace(/[<>]/g, "").replace(/\s+/g, " ").slice(0, 120);
}

/** Normalizes structured preference field names. */
export function normalizeField(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[<>]/g, "")
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120);
}

/** Notes are single lines, so one cannot pose as several entries or as a heading in the prompt. */
export function oneLine(text: string): string {
  // Angle brackets are dropped too: the notes sit inside a tagged block of her instructions,
  // and a note must not be able to close that block.
  return text.replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
}

export function isPathOrUrlTag(trimmed: string): boolean {
  const lower = trimmed.toLowerCase();
  return (
    lower.startsWith("path:") ||
    lower.startsWith("url:") ||
    lower.startsWith("uri:") ||
    lower.startsWith("app:") ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    trimmed.startsWith("/") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    /^https?:\/\//i.test(trimmed) ||
    /^file:(?:\/\/|[\\/]|~(?:[\\/]|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i.test(trimmed) ||
    /^(?:\\\\|\/\/[^/\s])/.test(trimmed) ||
    normalizeFileUriCandidate(trimmed) !== null ||
    normalizeLeadingEncodedUrlPrefix(trimmed) !== trimmed
  );
}

export function normalizeTag(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (isPathOrUrlTag(trimmed)) {
    const colonMatch = /^(path|url|uri|app):(.*)$/i.exec(trimmed);
    if (colonMatch) {
      return `${(colonMatch[1] ?? "").toLowerCase()}:${(colonMatch[2] ?? "").trim()}`;
    }
    return trimmed;
  }
  return trimmed.toLowerCase();
}

/** The current note `save` merges into: same kind and namespace, same words. */
export function activeSameMemory(
  memories: readonly Memory[],
  kind: Memory["kind"],
  namespace: string | undefined,
  key: string,
): Memory | undefined {
  return memories.find(
    (m) =>
      isActiveMemory(m) &&
      m.kind === kind &&
      m.namespace === namespace &&
      normalize(m.text) === key,
  );
}

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Scripts written without a space between two words. */
const UNSPACED =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}\\p{Script=Tibetan}]";
const UNSPACED_RE = new RegExp(UNSPACED, "u");

/** The scripts that do put spaces between words: a letter of another one begins another word. */
const SPACED_SCRIPTS = [
  "Latin",
  "Cyrillic",
  "Greek",
  "Arabic",
  "Hebrew",
  "Armenian",
  "Georgian",
  "Devanagari",
  "Bengali",
  "Gurmukhi",
  "Gujarati",
  "Tamil",
  "Telugu",
  "Kannada",
  "Malayalam",
].map((name) => [name, new RegExp(`\\p{Script=${name}}`, "u")] as const);

/**
 * What makes a longer word of a term when it stands beside `edge`, the term's first or last
 * character: a digit, or a letter of the same script. "Martenson" is another name; the name is
 * whole in "Martenさん", "marten.holt@…" and "marten_2024.png".
 */
function joinedTo(edge: string): string {
  const script = SPACED_SCRIPTS.find(([, letter]) => letter.test(edge));
  return script ? `[\\p{N}\\p{Script=${script[0]}}]` : `(?:\\p{N}|(?!${UNSPACED})\\p{L})`;
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Letters and signs that are written in more than one way, and the one they are compared as. */
const WRITTEN_AS: Readonly<Record<string, string>> = {
  "i\u0307": "i",
  ı: "i",
  ς: "σ",
  ſ: "s",
  ß: "ss",
  "\u2018": "'",
  "\u2019": "'",
  "\u02bc": "'",
};

/**
 * How a term and what is searched for it are both written: in lower case, and with an accented
 * letter as one character ("ü" can also be a "u" and a mark after it, as a file name on a Mac has
 * it). The Turkish dotted and dotless i are one letter here, as "IBRAHIM" is written with either;
 * so are "ß" and "SS", the two apostrophes of "O’Brien", and the wide letters of a Japanese text.
 */
function folded(text: string): string {
  const lower = text.toLowerCase();
  if (!/[^\0-\x7f]/.test(lower)) return lower;
  const composed = /[\u0300-\uffff]/.test(lower) ? lower.normalize("NFC") : lower;
  return composed.replace(
    /i\u0307|[ıςſß\u2018\u2019\u02bc\uff01-\uff5e]/g,
    (sign) => WRITTEN_AS[sign] ?? String.fromCharCode(sign.charCodeAt(0) - 0xfee0),
  );
}

/** Signs that show nothing: where a word may be cut at a line's end, or two letters stand apart. */
const UNSEEN = /[\u00ad\u200b-\u200d\u2060\ufeff]/g;

/** What may stand between two words of a term: "Marten Holt", "Marten_Holt", "marten.holt". */
const BETWEEN = "(?:[\\s._+·・‐-―-]|%20)";
/** Two words this long are the same two when written as one: "MartenHolt", but not "a way". */
const CAN_RUN_TOGETHER = new RegExp(`^(?:\\p{L}{4,}|${UNSPACED}+)$`, "u");

interface CompiledTerm {
  /** How the term begins, as it stands in any text that holds it. */
  readonly start: string;
  /** The whole term, from where its beginning was found. */
  readonly whole: RegExp;
}

/**
 * A term as whole words, for text that is `folded`. Its own words may stand on two lines, be
 * joined by a sign (a file or a mail address), or be run together. In a script without spaces it
 * counts anywhere, as nothing sets words apart there.
 */
function compileTerm(term: string): CompiledTerm {
  const parts = folded(term).split(/(\s+|(?<=\p{L})[._-]+(?=\p{L}))/u);
  const words = parts.filter((_, i) => i % 2 === 0);
  let source = "";
  words.forEach((word, i) => {
    if (i > 0) {
      const sides = [words[i - 1] ?? "", word];
      if (!sides.every((side) => /\p{L}/u.test(side))) source += "\\s+";
      else source += BETWEEN + (sides.every((side) => CAN_RUN_TOGETHER.test(side)) ? "*" : "+");
    }
    source += escapeRegExpLiteral(word);
  });
  const letters = Array.from(words.join(""));
  const anywhere = UNSPACED_RE.test(term);
  const before = anywhere ? "" : `(?<!${joinedTo(letters[0] ?? "")})`;
  // A mark after it belongs to the letter it is on: "กา" is not in "ก่า".
  const after = anywhere
    ? CJK_SCRIPT_RE.test(term)
      ? ""
      : "(?!\\p{M})"
    : `(?!${joinedTo(letters.at(-1) ?? "")})`;
  return { start: words[0] ?? "", whole: new RegExp(`${before}${source}${after}`, "uy") };
}

/** `holdsTerm` for any of them; with a sign that shows nothing in the text, also as he reads it. */
function holdsOneOf(text: string, terms: readonly CompiledTerm[]): boolean {
  if (terms.some((term) => holdsTerm(text, term))) return true;
  if (text.search(UNSEEN) === -1) return false;
  const seen = text.replace(UNSEEN, "");
  return terms.some((term) => holdsTerm(seen, term));
}

/** Whether `text`, which is `folded`, holds the term. Only where it begins is it looked at closely. */
function holdsTerm(text: string, { start, whole }: CompiledTerm): boolean {
  for (let at = text.indexOf(start); at !== -1; at = text.indexOf(start, at + 1)) {
    whole.lastIndex = at;
    if (whole.test(text)) return true;
  }
  return false;
}

/**
 * Normalizes and filters erasure match tokens consistently across every erasure surface:
 * non-CJK tokens require length >= 3; CJK tokens require length >= 2.
 */
export function filterErasureMatchTokens(tokens: readonly string[] | undefined): string[] {
  if (!tokens || tokens.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tokens) {
    const token = folded(raw.replace(UNSEEN, "").trim().replace(/\s+/g, " "));
    if (!token) continue;
    const ok = token.length >= 3 || (token.length >= 2 && CJK_SCRIPT_RE.test(token));
    if (!ok || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

/** Why nothing can be erased by one of these words; null when all of them can be looked for. */
export function whyNotErasable(words: readonly string[]): string | null {
  const short = words.find((word) => filterErasureMatchTokens([word]).length === 0);
  if (short === undefined) return null;
  return `"${short.trim()}" is too short to look for, so nothing was erased. Use at least three letters (two in Chinese, Japanese or Korean), such as the full name.`;
}

/**
 * Whole-term case-insensitive matcher for erasure and scrubbing so short words like "Ann"
 * do not wipe unrelated words like "cannot" or "planning".
 * CJK tokens (no word-spacing) fall back to case-insensitive substring matching.
 */
export function matchesWholeTerm(haystack: string, token: string): boolean {
  const needle = token.replace(UNSEEN, "").trim();
  if (!haystack || !needle) return false;
  return holdsOneOf(folded(haystack), [compileTerm(needle)]);
}

export interface ErasureMatcher {
  readonly tokens: readonly string[];
  matches(haystack: string): boolean;
  /** `matches` for text that may be saved JSON: see `savedTextMatches`. */
  matchesSaved(text: string): boolean;
}

/**
 * Compiles a batch of filtered erasure tokens once so multi-row scans stay fast.
 */
export function compileErasureTokenMatcher(tokens: readonly string[] | undefined): ErasureMatcher {
  const filtered = filterErasureMatchTokens(tokens);
  const terms = filtered.map(compileTerm);
  // Its beginning stands in saved JSON as it is, unless JSON writes one of its signs otherwise.
  const plainStarts = terms.every(({ start }) => !/["\\/\p{Cc}]/u.test(start));
  const holds = (text: string): boolean => holdsOneOf(text, terms);
  return {
    tokens: filtered,
    matches: (haystack) => haystack !== "" && terms.length > 0 && holds(folded(haystack)),
    matchesSaved(saved: string): boolean {
      if (saved === "" || terms.length === 0) return false;
      const text = folded(saved);
      if (holds(text)) return true;
      if (!text.includes("\\")) return false;
      // Undoing the escapes costs more than all the rest: only where a term could come of it.
      const possible =
        !plainStarts ||
        /\\u[0-9a-f]{4}/.test(text) ||
        terms.some(({ start }) => text.includes(start));
      if (!possible) return false;
      // JSON kept inside JSON has its escapes escaped again.
      let plain = saved;
      for (let layer = 0; layer < 3 && plain.includes("\\"); layer += 1) {
        plain = withoutJsonEscapes(plain);
        if (holds(folded(plain))) return true;
      }
      return false;
    },
  };
}

/**
 * How much of `token` stands at the end of `text`, for one that was cut off inside it: the length
 * of the longest beginning of it that is there as a word of its own, or 0.
 */
export function cutTermLength(text: string, token: string): number {
  const said = folded(text);
  const joined = new RegExp(`${joinedTo(Array.from(token)[0] ?? "")}$`, "u");
  const anywhere = UNSPACED_RE.test(token);
  for (let length = token.length - 1; length > 0; length -= 1) {
    if (!said.endsWith(token.slice(0, length))) continue;
    if (anywhere || !joined.test(said.slice(0, said.length - length))) return length;
  }
  return 0;
}

/** What a text cut off inside a term has left of it, at its end. */
export interface CutTerm {
  readonly length: number;
  /**
   * Whether that tells which term it was: at least six letters of it, and past its first word if it
   * has more ("Marten H", "Theodo"). Less is as good as any other word ("the", "Andrew").
   */
  readonly certain: boolean;
}

/** The beginning of a term that `piece`, a text the app cut off there, ends with; null when none. */
export function cutTermAt(matcher: ErasureMatcher, piece: string): CutTerm | null {
  let longest = 0;
  let certain = false;
  for (const token of matcher.tokens) {
    const cjk = CJK_SCRIPT_RE.test(token);
    const length = cutTermLength(piece, token);
    if (length < (cjk ? 2 : 3)) continue;
    longest = Math.max(longest, length);
    if (length >= (cjk ? 3 : 6) && (cjk || length > token.search(/\s/) + 1)) certain = true;
  }
  return longest === 0 ? null : { length: longest, certain };
}

/**
 * What an erase leaves of a text the app keeps cut to `max` characters, with "…" after them: null
 * when it holds a term, or was certainly cut off inside one. When it may only have been, the text
 * stays without that last piece of a word: "Let me think about the…" says nothing of a Theodore.
 */
export function keptTextWithout(matcher: ErasureMatcher, text: string, max: number): string | null {
  if (matcher.matches(text)) return null;
  // He can end a sentence with "…" himself: only at that length was it the app.
  if (text.length !== max + 1 || !text.endsWith("…")) return text;
  const piece = text.slice(0, -1).normalize("NFC").replace(UNSEEN, "");
  const cut = cutTermAt(matcher, piece);
  if (cut === null) return text;
  return cut.certain ? null : `${piece.slice(0, piece.length - cut.length).trimEnd()}…`;
}

const JSON_ESCAPE_RE = /\\(?:u([0-9a-f]{4})|(.))/gi;

function withoutJsonEscapes(text: string): string {
  return text.replace(JSON_ESCAPE_RE, (_all, code: string | undefined, sign: string) => {
    if (code !== undefined) return String.fromCharCode(Number.parseInt(code, 16));
    return /[bfnrt]/i.test(sign) ? " " : sign;
  });
}

/**
 * Whether saved JSON holds a term, whatever shape it has (a copy she could not read as a record
 * included). Its escapes are undone first: in `"\nMarten"` the name follows a line break, not an "n".
 */
export function savedTextMatches(
  matcher: Pick<ErasureMatcher, "matchesSaved">,
  text: string,
): boolean {
  return matcher.matchesSaved(text);
}
