/**
 * Decides whether a saved note rests on the owner's own words ("you told me") or on
 * her own reading ("I gathered"). Pure functions only: nothing here reads or writes memory.
 *
 * The check is deliberately conservative. A note counts as his only when most of its
 * content words appear in what he recently said, or when he asked her to remember it
 * and a reasonable share of the words appear; and, either way, only when every name and
 * number in it is one he said. Anything else is "I gathered".
 */

import type { ProvenanceClass } from "./memory.ts";
import { mayDisagree, negationCount } from "./polarity.ts";
import { withoutUnseen } from "./unseen.ts";

/**
 * Normalizes any provenance, poison, or claim input via NFKC + stripping zero-width/invisible/bidi/tag
 * characters so fullwidth homoglyphs or zero-width joiners can never evade provenance or spoof guards.
 */
export function normalizeProvenanceText(
  raw: string,
  options: { keepBreaks?: boolean } = {},
): string {
  return withoutUnseen(raw.normalize("NFKC").replace(/\r/g, "\n"), {
    instead: "",
    keepBreaks: options.keepBreaks === true,
  })
    .replace(/[’‘]/g, "'")
    .replace(/[\u2010-\u2015\u2212]/g, "-");
}

/** Share of the note's words that must be his when he asked her to remember. */
export const TOLD_SHARE_ASKED = 0.5;
/** Share of the note's words that must be his when he did not ask. */
export const TOLD_SHARE_UNASKED = 0.8;
/** Share of the smaller note's words found in the other for two notes to be related. */
export const RELATED_SHARE = 0.5;
/** Share of the smaller note's words found in the other for two notes to be near-copies. */
export const SIMILAR_SHARE = 0.6;
/** Embedding similarity at which two notes are related. */
export const RELATED_MEANING = 0.85;
/** Embedding similarity at which two notes are near-copies. */
export const SIMILAR_MEANING = 0.92;
/** A message longer than this is a paste, not him talking, unless he asked her to remember it. */
export const PASTE_CHARS = 400;
/** In a message longer than `PASTE_CHARS`, an ask counts only within this many first characters. */
export const ASK_HEAD_CHARS = 120;
/** How many of his latest messages are looked at. */
export const OWNER_MESSAGES_KEPT = 6;

export type ProvenanceMark = "you told me" | "I gathered";

export function provenanceMark(cls: ProvenanceClass): ProvenanceMark {
  return cls === "owner_direct" ? "you told me" : "I gathered";
}

// ─── Phase v7.1: 6-Class Out-of-Band ProvenanceEnvelope ──────────────────────

export const PROVENANCE_ENVELOPE_CLASSES = [
  "owner_told",
  "household_member",
  "tool_verified",
  "quoted_third_party",
  "external_untrusted",
  "astra_inferred",
] as const;
export type ProvenanceEnvelopeClass = (typeof PROVENANCE_ENVELOPE_CLASSES)[number];

/**
 * Write authority over owner memory slots in `[0.0, 1.0]`.
 * `[EXTERNAL:untrusted]` and `[QUOTED:third_party]` are hard-capped at `0.0` write authority
 * so external/quoted text can NEVER overwrite or supersede an `[OWNER:told]` slot.
 */
export const PROVENANCE_WRITE_AUTHORITY: Readonly<Record<ProvenanceEnvelopeClass, number>> = {
  owner_told: 1.0,
  tool_verified: 0.85,
  household_member: 0.45,
  astra_inferred: 0.25,
  quoted_third_party: 0.0,
  external_untrusted: 0.0,
};

export interface ProvenanceEnvelope {
  readonly badgeClass: ProvenanceEnvelopeClass;
  /** Deterministic, non-model-authored prompt badge string. */
  readonly badge: string;
  /** Write authority over owner slots (`0.0` for EXTERNAL/QUOTED). */
  readonly writeAuthority: number;
  readonly memberId?: string;
  readonly sha256Prefix?: string;
  readonly verifiedAtIso?: string;
  readonly untrustedSource?: string;
}

export interface ProvenanceEnvelopeInput {
  readonly badgeClass: ProvenanceEnvelopeClass;
  readonly memberId?: string;
  readonly sha256?: string;
  readonly verifiedAtIso?: string;
  readonly untrustedSource?: string;
}

export interface MemoryProvenanceMeta {
  readonly provenanceClass?: ProvenanceClass;
  readonly provenanceBadgeClass?: ProvenanceEnvelopeClass;
  readonly householdMemberId?: string;
  readonly toolReceiptSha256?: string;
  readonly toolVerifiedAt?: string;
  readonly quotedThirdParty?: boolean;
  readonly untrustedSourceUri?: string;
  readonly namespace?: string;
  readonly trust?: "trusted" | "untrusted";
  readonly tainted?: boolean;
  readonly connectorKind?: string;
  readonly connectorUri?: string;
  readonly source?: "explicit" | "learned" | "user-edited" | "imported";
  readonly kind?: string;
  readonly tags?: readonly string[];
}

function sanitizeBadgeToken(raw: string | undefined, fallback: string, maxLen: number): string {
  if (!raw) return fallback;
  const cleaned = normalizeProvenanceText(raw)
    .replace(/[\r\n\t[\]<>|"'`\\]/g, "")
    .replace(/\s+/g, "_")
    .trim()
    .slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : fallback;
}

function sanitizeMemberId(raw: string | undefined): string {
  const cleaned = normalizeProvenanceText(raw ?? "")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 32);
  return cleaned.length > 0 ? cleaned : "member";
}

function sanitizeSha256Prefix(raw: string | undefined): string {
  const hex = normalizeProvenanceText(raw ?? "")
    .toLowerCase()
    .replace(/[^0-9a-f]/g, "")
    .slice(0, 8);
  return hex.length === 8 ? hex : hex.padEnd(8, "0");
}

function sanitizeIsoStamp(raw: string | undefined): string {
  const normalized = normalizeProvenanceText(raw ?? "").trim();
  const parsed = Date.parse(normalized);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  return "1970-01-01T00:00:00Z";
}

function sanitizeUntrustedSource(raw: string | undefined): string {
  if (!raw) return "external";
  const cleaned = normalizeProvenanceText(raw)
    .replace(/[\r\n\t[\]<>|"'`]/g, "")
    .replace(/\s+/g, "_")
    .trim()
    .slice(0, 80);
  return cleaned.length > 0 ? cleaned : "external";
}

/** Formats one of the 6 deterministic, non-model-authored out-of-band provenance badges. */
export function formatProvenanceBadge(input: ProvenanceEnvelopeInput | ProvenanceEnvelope): string {
  if ("badge" in input && typeof input.badge === "string" && input.badge.length > 0) {
    return input.badge;
  }
  switch (input.badgeClass) {
    case "owner_told":
      return "[OWNER:told]";
    case "household_member":
      return `[HOUSEHOLD:${sanitizeMemberId(input.memberId)}]`;
    case "tool_verified": {
      const sha8 = sanitizeSha256Prefix("sha256" in input ? input.sha256 : undefined);
      const iso = sanitizeIsoStamp(input.verifiedAtIso);
      return `[TOOL:verified sha256:${sha8} @${iso}]`;
    }
    case "quoted_third_party":
      return "[QUOTED:third_party]";
    case "external_untrusted":
      return `[EXTERNAL:untrusted ${sanitizeUntrustedSource(input.untrustedSource)}]`;
    case "astra_inferred":
      return "[ASTRA:inferred]";
  }
}

/** Builds an immutable out-of-band `ProvenanceEnvelope` with deterministic badge & write authority. */
export function buildProvenanceEnvelope(input: ProvenanceEnvelopeInput): ProvenanceEnvelope {
  const writeAuthority = PROVENANCE_WRITE_AUTHORITY[input.badgeClass];
  switch (input.badgeClass) {
    case "owner_told":
      return {
        badgeClass: "owner_told",
        badge: "[OWNER:told]",
        writeAuthority,
      };
    case "household_member": {
      const memberId = sanitizeMemberId(input.memberId);
      return {
        badgeClass: "household_member",
        badge: `[HOUSEHOLD:${memberId}]`,
        writeAuthority,
        memberId,
      };
    }
    case "tool_verified": {
      const sha256Prefix = sanitizeSha256Prefix(input.sha256);
      const verifiedAtIso = sanitizeIsoStamp(input.verifiedAtIso);
      return {
        badgeClass: "tool_verified",
        badge: `[TOOL:verified sha256:${sha256Prefix} @${verifiedAtIso}]`,
        writeAuthority,
        sha256Prefix,
        verifiedAtIso,
      };
    }
    case "quoted_third_party":
      return {
        badgeClass: "quoted_third_party",
        badge: "[QUOTED:third_party]",
        writeAuthority,
      };
    case "external_untrusted": {
      const untrustedSource = sanitizeUntrustedSource(input.untrustedSource);
      return {
        badgeClass: "external_untrusted",
        badge: `[EXTERNAL:untrusted ${untrustedSource}]`,
        writeAuthority,
        untrustedSource,
      };
    }
    case "astra_inferred":
      return {
        badgeClass: "astra_inferred",
        badge: "[ASTRA:inferred]",
        writeAuthority,
      };
  }
}

/**
 * Derives a deterministic 6-class `ProvenanceEnvelope` strictly from out-of-band structured metadata
 * (never from free-form text inside a memory payload).
 */
export function deriveProvenanceEnvelope(meta: MemoryProvenanceMeta): ProvenanceEnvelope {
  const tags = Array.isArray(meta.tags) ? meta.tags : [];
  const mcpTag = tags.find((t) => /^mcp[:/]/i.test(t));
  const connectorSource =
    meta.untrustedSourceUri ??
    meta.connectorUri ??
    mcpTag ??
    (meta.connectorKind ? `connector:${meta.connectorKind}` : undefined);

  // Untrusted/tainted signals ALWAYS dominate — fail closed to `external_untrusted` (`0.0` write authority).
  if (
    meta.provenanceBadgeClass === "external_untrusted" ||
    meta.tainted === true ||
    meta.trust === "untrusted" ||
    meta.provenanceClass === "outside_tainted" ||
    meta.provenanceClass === "passive_os_event"
  ) {
    return buildProvenanceEnvelope({
      badgeClass: "external_untrusted",
      untrustedSource: sanitizeBadgeToken(connectorSource, "external", 80),
    });
  }

  if (meta.provenanceBadgeClass === "quoted_third_party" || meta.quotedThirdParty === true) {
    return buildProvenanceEnvelope({ badgeClass: "quoted_third_party" });
  }

  if (
    meta.provenanceBadgeClass === "tool_verified" ||
    (typeof meta.toolReceiptSha256 === "string" && meta.toolReceiptSha256.trim().length >= 8)
  ) {
    return buildProvenanceEnvelope({
      badgeClass: "tool_verified",
      sha256: meta.toolReceiptSha256,
      verifiedAtIso: meta.toolVerifiedAt,
    });
  }

  if (
    meta.provenanceBadgeClass === "household_member" ||
    (typeof meta.householdMemberId === "string" && meta.householdMemberId.trim().length > 0) ||
    (typeof meta.namespace === "string" &&
      meta.namespace.trim().length > 0 &&
      meta.namespace.trim().toLowerCase() !== "default" &&
      meta.namespace.trim().toLowerCase() !== "owner" &&
      meta.provenanceClass === "peer_synced")
  ) {
    return buildProvenanceEnvelope({
      badgeClass: "household_member",
      memberId: meta.householdMemberId ?? meta.namespace,
    });
  }

  if (meta.provenanceBadgeClass === "owner_told") {
    return buildProvenanceEnvelope({ badgeClass: "owner_told" });
  }
  if (meta.provenanceBadgeClass === "astra_inferred") {
    return buildProvenanceEnvelope({ badgeClass: "astra_inferred" });
  }

  if (meta.provenanceClass === "imported" || meta.source === "imported") {
    return buildProvenanceEnvelope({ badgeClass: "quoted_third_party" });
  }
  if (meta.provenanceClass === "peer_synced") {
    return buildProvenanceEnvelope({
      badgeClass: "household_member",
      memberId: meta.namespace || "peer",
    });
  }
  if (
    meta.provenanceClass === "owner_direct" ||
    meta.source === "explicit" ||
    meta.source === "user-edited"
  ) {
    return buildProvenanceEnvelope({ badgeClass: "owner_told" });
  }
  return buildProvenanceEnvelope({ badgeClass: "astra_inferred" });
}

/** Returns numeric write authority over owner slots (`0.0` for EXTERNAL/QUOTED). */
export function provenanceWriteAuthority(
  input: ProvenanceEnvelope | ProvenanceEnvelopeClass,
): number {
  const cls = typeof input === "string" ? input : input.badgeClass;
  return PROVENANCE_WRITE_AUTHORITY[cls];
}

/**
 * Enforces structural provenance write-authority hierarchy:
 * - `[EXTERNAL:untrusted]` and `[QUOTED:third_party]` have `0.0` write authority and can NEVER
 *   overwrite or supersede any existing slot.
 * - An `[OWNER:told]` slot can ONLY be directly superseded by another `[OWNER:told]` record;
 *   lower-authority classes (`[ASTRA:inferred]`, `[HOUSEHOLD:*]`, `[TOOL:verified]`) must queue
 *   a STALE Owner Conflict Review item instead of silently overwriting.
 */
export function canProvenanceOverwriteSlot(
  incoming: ProvenanceEnvelope | ProvenanceEnvelopeClass,
  existing: ProvenanceEnvelope | ProvenanceEnvelopeClass,
): boolean {
  const inClass = typeof incoming === "string" ? incoming : incoming.badgeClass;
  const exClass = typeof existing === "string" ? existing : existing.badgeClass;
  const inAuth = PROVENANCE_WRITE_AUTHORITY[inClass];
  if (inAuth <= 0) return false;
  if (exClass === "owner_told") {
    return inClass === "owner_told";
  }
  return inAuth >= PROVENANCE_WRITE_AUTHORITY[exClass];
}

const SPOOFED_PROVENANCE_BADGE_RE =
  /\[\s*(?:HOUSEHOLD\s*:\s*[^\]\r\n]{0,120}|(?:OWNER\s*:\s*told|TOOL\s*:\s*verified|QUOTED\s*:\s*third_party|EXTERNAL\s*:\s*untrusted|ASTRA\s*:\s*inferred)(?:[\s:][^\]\r\n]{0,120})?)\s*\]/gi;

/** True when untrusted text attempts to forge any of the 6 out-of-band provenance badges (NFKC + unseen normalized). */
export function hasSpoofedProvenanceBadge(raw: string): boolean {
  const normalized = normalizeProvenanceText(raw, { keepBreaks: true });
  SPOOFED_PROVENANCE_BADGE_RE.lastIndex = 0;
  return SPOOFED_PROVENANCE_BADGE_RE.test(normalized);
}

/** Strips any forged 6-class provenance badges from free-form text after NFKC + unseen normalization. */
export function stripSpoofedProvenanceBadges(raw: string): string {
  const normalized = normalizeProvenanceText(raw, { keepBreaks: true });
  return normalized.replace(SPOOFED_PROVENANCE_BADGE_RE, "").replace(/[ \t]{2,}/g, " ").trim();
}

const NEGATED_ASK =
  /\b(?:don'?t|do not|dont|no need to|not|never|stop)\s+(?:you\s+)?(?:remember|note|make a note)\b/;
/** Chinese "don't remember / no need to note it" (不要记住, 别记, 不用记). */
const NEGATED_ASK_ZH = /(?:不要|不用|不必|别|別)\s*(?:记|記)/;
const ASKED_QUESTION = /\b(?:do|did)\s+you\s+(?:still\s+)?(?:remember|recall)\b/;
const ASK_PATTERNS: readonly RegExp[] = [
  // "remember" only as a request: at the start, after punctuation, or after a polite lead-in.
  /(?:^|[.!,;:]\s*|\b(?:please|pls|also|and|just|can you|could you|would you|will you)\s+)remember\b/,
  /\bnote\s+(?:that|this|down)\b/,
  /\bkeep in mind\b/,
  /\bdon'?t forget\b/,
  /\bmake (?:a |another )?(?:quick )?note\b/,
  // 覚えて as a request (覚えて, 覚えておいて, 覚えててね), never 覚えてない ("I don't remember"),
  // 覚えてる / 覚えてます ("I remember", or with a question mark "do you remember?").
  /覚えて(?!る|ない|ません|ます)|忘れないで|メモして/,
  /记住|記住|别忘了|別忘了|记一下|記一下/,
];

/** True when the message asks her to remember something. Negations and questions do not count. */
export function askedToRemember(message: string): boolean {
  const text = normalizeProvenanceText(message).toLowerCase();
  if (NEGATED_ASK.test(text) || NEGATED_ASK_ZH.test(text) || ASKED_QUESTION.test(text)) {
    return false;
  }
  return ASK_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * True when the message asks her to remember, looking where his ask would be: anywhere in a
 * short message, only at the head of a long one ("remember this: <paste>"). A "note that"
 * inside pasted web text is not his request.
 */
function asksAtHead(message: string): boolean {
  return askedToRemember(message.length > PASTE_CHARS ? message.slice(0, ASK_HEAD_CHARS) : message);
}

const CJK_CLASS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u30fc";
const TOKEN_PATTERN = new RegExp(`[${CJK_CLASS}]+|(?:(?![${CJK_CLASS}])[\\p{L}\\p{N}'])+`, "gu");
const CJK_RUN = new RegExp(`^[${CJK_CLASS}]+$`, "u");
const CJK_ANY = new RegExp(`[${CJK_CLASS}]`, "u");
/** Common particles that split a Japanese or Chinese run, so bigrams do not straddle them. */
const CJK_PARTICLES = /[のはがをにでともへよねだ的了吗呢吧]/u;
const CONTRACTION_TAIL = /'(?:m|re|ve|ll|d|t)$/;

const STOP_WORDS = new Set(
  (
    "a an the is are was were be been being am to of in on at for and or but it its that this these those " +
    "with as by from do does did not no can will would could should just so if then than too very really " +
    "about also has have had get got what who which when where how why there here he she him they them we us " +
    "up out into over some any all more most one please remember note keep mind forget user " +
    // As typed in a hurry; with its apostrophe each goes as a contraction.
    "im ive dont doesnt didnt isnt arent wasnt werent havent hasnt hadnt cant wont couldnt wouldnt shouldnt"
  ).split(" "),
);
/** Pronoun pairs folded into one token each, so "my dog" and "your dog" agree. */
const FOLDED = new Map<string, string>([
  ["my", "_poss"],
  ["your", "_poss"],
  ["his", "_poss"],
  ["her", "_poss"],
  ["their", "_poss"],
  ["i", "_self"],
  ["me", "_self"],
  ["you", "_self"],
]);

/**
 * How her Japanese and Chinese instructions tell her to address him (「艦長」, “舰长”): see
 * `LANGUAGES` in languages.ts, which states them only inside the instruction text.
 */
const DEFAULT_CJK_ADDRESS = ["艦長", "舰长"] as const;

/**
 * The words that only name him, left out when his words are compared with a note: his
 * configured address, "Captain", and the default Japanese and Chinese address, once each.
 */
export function addressTermsFor(address: string): string[] {
  const own = address.trim();
  return [...new Set([...(own === "" ? [] : [own]), "Captain", ...DEFAULT_CJK_ADDRESS])];
}

/**
 * Her own names (see `LANGUAGES` in languages.ts) and her old one. In her note her name stands
 * for "you" in his words, so the key-detail check leaves it out, in any case.
 */
export const HER_NAMES = ["Astra", "アストラ", "阿斯特拉", "AI-chan"] as const;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace each address term in the text, in any case, with `replacement`. CJK terms go as
 * substrings; others as whole words.
 */
function stripAddressTerms(
  text: string,
  addressTerms: readonly string[],
  replacement = " ",
): string {
  let out = text;
  for (const term of addressTerms) {
    const needle = term.trim().toLowerCase();
    if (needle === "") continue;
    const source = escapeRegExp(needle);
    const pattern = CJK_ANY.test(needle)
      ? new RegExp(source, "giu")
      : new RegExp(`(?<![\\p{L}\\p{N}])${source}(?![\\p{L}\\p{N}])`, "giu");
    out = out.replace(pattern, replacement);
  }
  return out;
}

function stem(word: string): string {
  let w = word;
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  // "name" and "named" must meet, so the trailing e goes too.
  if (w.length > 3 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

function addCjkTokens(run: string, out: Set<string>): void {
  for (const piece of run.split(CJK_PARTICLES)) {
    const chars = [...piece];
    if (chars.length === 1) out.add(piece);
    for (let i = 0; i + 1 < chars.length; i += 1) out.add(`${chars[i]}${chars[i + 1]}`);
  }
}

/** A lower-case word as `contentWords` keeps it: folded, stemmed, or null when it says nothing. */
function wordToken(raw: string): string | null {
  const word = raw.replace(/^'+|'+$/g, "");
  if (word === "" || CONTRACTION_TAIL.test(word)) return null;
  const folded = FOLDED.get(word);
  if (folded !== undefined) return folded;
  if (STOP_WORDS.has(word)) return null;
  return stem(word);
}

/** The words that carry the meaning of a text. Japanese and Chinese runs become character bigrams. */
export function contentWords(text: string, addressTerms: readonly string[] = []): Set<string> {
  const lowered = normalizeProvenanceText(text, { keepBreaks: true }).toLowerCase();
  const stripped = stripAddressTerms(lowered, addressTerms).replace(/'s\b/g, "");
  const out = new Set<string>();
  for (const raw of stripped.match(TOKEN_PATTERN) ?? []) {
    if (CJK_RUN.test(raw)) {
      addCjkTokens(raw, out);
      continue;
    }
    const token = wordToken(raw);
    if (token !== null) out.add(token);
  }
  return out;
}

/** A number: digits, with a single `,` `.` `-` or space between digit groups ("4,417", "555 1234"). */
const DIGIT_RUN = /\d+(?:[,.\- ]\d+)*/g;
/** A katakana run of two or more: in Japanese, names and loanwords. */
const KATAKANA_RUN = /[\p{Script=Katakana}\u30fc]{2,}/gu;

const KATAKANA_DIGRAPHS: Readonly<Record<string, string>> = {
  キャ: "kya", キュ: "kyu", キョ: "kyo",
  シャ: "sha", シュ: "shu", ショ: "sho",
  チャ: "cha", チュ: "chu", チョ: "cho",
  ニャ: "nya", ニュ: "nyu", ニョ: "nyo",
  ヒャ: "hya", ヒュ: "hyu", ヒョ: "hyo",
  ミャ: "mya", ミュ: "myu", ミョ: "myo",
  リャ: "rya", リュ: "ryu", リョ: "ryo",
  ギャ: "gya", ギュ: "gyu", ギョ: "gyo",
  ジャ: "ja", ジュ: "ju", ジョ: "jo",
  ビャ: "bya", ビュ: "byu", ビョ: "byo",
  ピャ: "pya", ピュ: "pyu", ピョ: "pyo",
  ティ: "ti", ディ: "di", フィ: "fi", ファ: "fa", フェ: "fe", フォ: "fo",
  ウィ: "wi", ウェ: "we", ウォ: "wo", ヴァ: "va", ヴィ: "vi", ヴェ: "ve", ヴォ: "vo",
  シェ: "she", ジェ: "je", チェ: "che", ツァ: "tsa", ツィ: "tsi", ツェ: "tse", ツォ: "tso",
};

const KATAKANA_SINGLE: Readonly<Record<string, string>> = {
  ア: "a", イ: "i", ウ: "u", エ: "e", オ: "o",
  カ: "ka", キ: "ki", ク: "ku", ケ: "ke", コ: "ko",
  サ: "sa", シ: "shi", ス: "su", セ: "se", ソ: "so",
  タ: "ta", チ: "chi", ツ: "tsu", テ: "te", ト: "to",
  ナ: "na", ニ: "ni", ヌ: "nu", ネ: "ne", ノ: "no",
  ハ: "ha", ヒ: "hi", フ: "fu", ヘ: "he", ホ: "ho",
  マ: "ma", ミ: "mi", ム: "mu", メ: "me", モ: "mo",
  ヤ: "ya", ユ: "yu", ヨ: "yo",
  ラ: "ra", リ: "ri", ル: "ru", レ: "re", ロ: "ro",
  ワ: "wa", ヲ: "wo", ン: "n",
  ガ: "ga", ギ: "gi", グ: "gu", ゲ: "ge", ゴ: "go",
  ザ: "za", ジ: "ji", ズ: "zu", ゼ: "ze", ゾ: "zo",
  ダ: "da", ヂ: "ji", ヅ: "zu", デ: "de", ド: "do",
  バ: "ba", ビ: "bi", ブ: "bu", ベ: "be", ボ: "bo",
  パ: "pa", ピ: "pi", プ: "pu", ペ: "pe", ポ: "po",
  ヴ: "vu",
  ァ: "a", ィ: "i", ゥ: "u", ェ: "e", ォ: "o", ャ: "ya", ュ: "yu", ョ: "yo",
};

/**
 * Deterministic Hepburn romanization of a Katakana run (e.g. `ミラ` -> `mira`, `ミア` -> `mia`),
 * used strictly to bridge Japanese owner utterances with English-scripted memory notes/corrections.
 */
export function katakanaToRomaji(katakana: string): string {
  const chars = [...katakana];
  let out = "";
  let doubleNext = false;
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i] ?? "";
    if (ch === "ッ") {
      doubleNext = true;
      continue;
    }
    if (ch === "ー") {
      // Long vowel mark: omit duplicate so `ミラ`/`ミラー` normalize cleanly to `mira`.
      continue;
    }
    const pair = i + 1 < chars.length ? `${ch}${chars[i + 1] ?? ""}` : "";
    let mapped = pair ? KATAKANA_DIGRAPHS[pair] : undefined;
    if (mapped !== undefined) {
      i += 1;
    } else {
      mapped = KATAKANA_SINGLE[ch];
    }
    if (mapped) {
      if (doubleNext && /^[a-z]/.test(mapped)) {
        out += mapped[0];
      }
      doubleNext = false;
      out += mapped;
    } else {
      doubleNext = false;
    }
  }
  return out;
}

/**
 * Deterministic Pinyin / foreign-name transliteration syllable map for Mandarin Han characters
 * commonly used in proper names and loanwords (e.g. `米拉` -> `mila`/`mira`, `米亚` -> `miya`/`mia`,
 * `阿斯特拉` -> `asitela`/`astra`, `东京` -> `tokyo`, `波士顿` -> `boston`, `花生` -> `peanut`).
 */
const HAN_TRANSLITERATION_SYLLABLES: Readonly<Record<string, readonly string[]>> = {
  米: ["mi"],
  拉: ["la", "ra"],
  亚: ["ya", "a"],
  娅: ["ya", "a"],
  雅: ["ya", "a"],
  丽: ["li", "ri"],
  莉: ["li", "ri"],
  娜: ["na"],
  安: ["an"],
  艾: ["ai", "e"],
  阿: ["a"],
  斯: ["s", "si"],
  特: ["t", "te"],
  尔: ["er", "r", "l"],
  伦: ["lun", "len", "ren"],
  林: ["lin"],
  琳: ["lin"],
  玛: ["ma"],
  马: ["ma"],
  克: ["k", "ke"],
  凯: ["kai"],
  卡: ["ka"],
  罗: ["lo", "ro"],
  洛: ["lo", "ro"],
  丹: ["dan"],
  尼: ["ni"],
  妮: ["ni"],
  奥: ["ao", "o"],
  欧: ["ou", "o"],
  维: ["vi", "wei"],
  威: ["wi", "wei"],
  托: ["to"],
  汤: ["tom", "tang"],
  姆: ["m", "mu"],
  杰: ["je", "jie"],
  瑞: ["ri", "rui", "re"],
  萨: ["sa"],
  莎: ["sha", "sa"],
  索: ["so"],
  菲: ["fi", "fei"],
  诺: ["no"],
  瓦: ["va", "wa"],
  布: ["bu", "b"],
  兰: ["lan", "ran"],
  登: ["den", "don"],
  顿: ["ton", "don"],
  波: ["bo"],
  士: ["s", "shi"],
  东: ["to", "dong"],
  京: ["kyo", "jing"],
  乌: ["oo", "wu"],
  龙: ["long"],
  迪: ["di"],
  拜: ["bai"],
  巴: ["ba"],
  黎: ["li", "ri"],
  伦2: ["lon"],
  敦: ["don"],
  贝: ["be", "bei"],
  西: ["si", "xi"],
  希: ["hi", "xi"],
  露: ["lu", "ru"],
  路: ["lu", "ru"],
  伊: ["i", "yi"],
  恩: ["en", "n"],
  德: ["de", "d"],
  勒: ["le", "re"],
  雷: ["lei", "rei", "ray"],
  莱: ["lai", "rai"],
  科: ["ko", "ke"],
  比: ["bi"],
  皮: ["pi"],
  佩: ["pei", "pe"],
  奇: ["ki", "qi"],
  基: ["ki", "ji"],
  吉: ["ji", "gi"],
  乔: ["jo", "qiao"],
  约: ["yo", "jo"],
  翰: ["han", "hn"],
  汉: ["han"],
  森: ["sen", "son"],
  桑: ["san"],
  查: ["cha"],
  理: ["li", "ri"],
  利: ["li", "ri"],
  梅: ["mei", "may"],
  美: ["mei", "mi"],
  瑞2: ["ray"],
  雪: ["xue", "she"],
  珍: ["jen", "zhen"],
  琴: ["qin", "kin"],
  星: ["star", "xing"],
  海: ["hai"],
  山: ["shan"],
};

/** Exact CJK proper-noun / common cross-script vocabulary bridges (deterministic, zero-ML). */
const CJK_EXACT_CROSS_SCRIPT_BRIDGES: readonly (readonly [string, readonly string[]])[] = [
  ["米拉", ["mira", "mila"]],
  ["米亚", ["mia", "miya"]],
  ["米娅", ["mia", "miya"]],
  ["ミラ", ["mira", "mila"]],
  ["ミア", ["mia"]],
  ["波士顿", ["boston"]],
  ["ボストン", ["boston"]],
  ["东京", ["tokyo"]],
  ["東京", ["tokyo"]],
  ["京都", ["kyoto"]],
  ["大阪", ["osaka"]],
  ["札幌", ["sapporo"]],
  ["福岡", ["fukuoka"]],
  ["横浜", ["yokohama"]],
  ["北京", ["beijing"]],
  ["上海", ["shanghai"]],
  ["深圳", ["shenzhen"]],
  ["台北", ["taipei"]],
  ["香港", ["hong", "kong"]],
  ["西雅图", ["seattle"]],
  ["シアトル", ["seattle"]],
  ["伦敦", ["london"]],
  ["ロンドン", ["london"]],
  ["巴黎", ["paris"]],
  ["パリ", ["paris"]],
  ["迪拜", ["dubai"]],
  ["ドバイ", ["dubai"]],
  ["乌龙", ["oolong"]],
  ["烏龍", ["oolong"]],
  ["ウーロン", ["oolong"]],
  ["绿茶", ["green", "tea"]],
  ["緑茶", ["green", "tea"]],
  ["花生", ["peanut", "peanuts"]],
  ["ピーナッツ", ["peanut", "peanuts"]],
  ["落花生", ["peanut", "peanuts"]],
  ["妹妹", ["sister"]],
  ["妹", ["sister"]],
  ["姐姐", ["sister"]],
  ["姉", ["sister"]],
  ["弟弟", ["brother"]],
  ["哥哥", ["brother"]],
  ["过敏", ["allergic", "allergy"]],
  ["アレルギー", ["allergic", "allergy"]],
  ["浅色", ["light"]],
  ["ライトモード", ["light", "mode"]],
  ["深色", ["dark"]],
  ["ダークモード", ["dark", "mode"]],
  ["猫", ["cat"]],
  ["犬", ["dog"]],
  ["狗", ["dog"]],
  ["プリンター", ["printer"]],
  ["打印机", ["printer"]],
];

const HAN_RUN = /\p{Script=Han}{2,6}/gu;
const HIRAGANA_RUN = /\p{Script=Hiragana}{2,}/gu;

/** Converts Hiragana code points to Katakana and applies deterministic Hepburn romanization. */
export function hiraganaToRomaji(hiragana: string): string {
  const kata = [...hiragana]
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 0x3041 && code <= 0x3096 ? String.fromCodePoint(code + 0x60) : ch;
    })
    .join("");
  return katakanaToRomaji(kata);
}

/**
 * Produces deterministic Latin transliteration candidates for a short Han proper-noun run
 * (e.g. `米拉` -> `["mila", "mira"]`, `米亚` -> `["miya", "mia"]`). Bounded to max 8 variants.
 */
export function hanTransliterationVariants(hanRun: string): string[] {
  const chars = [...hanRun];
  if (chars.length < 2 || chars.length > 5) return [];
  let acc = [""];
  for (const ch of chars) {
    const sylls = HAN_TRANSLITERATION_SYLLABLES[ch];
    if (!sylls || sylls.length === 0) return [];
    const next: string[] = [];
    for (const prefix of acc) {
      for (const s of sylls) {
        if (next.length >= 12) break;
        next.push(prefix + s);
      }
      if (next.length >= 12) break;
    }
    acc = next;
  }
  return [...new Set(acc.filter((v) => v.length >= 2))];
}

/**
 * Adds deterministic Hepburn (Katakana/Hiragana) AND Pinyin/Han transliteration + bridge tokens
 * for `text` into `out` so cross-script EN/JA/ZH names (`ミラ`↔`Mira`, `米拉`↔`Mira`, `ミア`↔`Mia`)
 * and key nouns match deterministically without collapsing to `agent_inferred`.
 */
export function addKatakanaRomajiWords(text: string, out: Set<string>): void {
  const norm = normalizeProvenanceText(text, { keepBreaks: true });
  for (const run of norm.match(KATAKANA_RUN) ?? []) {
    const romaji = katakanaToRomaji(run);
    if (romaji.length >= 2) {
      const tok = wordToken(romaji);
      if (tok !== null) out.add(tok);
      out.add(romaji);
      // Bridge Japanese `r`/`l` transliteration ambiguity (e.g. `ミラ` -> `mira` & `mila`)
      if (romaji.includes("r")) {
        const lForm = romaji.replace(/r/g, "l");
        const lTok = wordToken(lForm);
        if (lTok !== null) out.add(lTok);
        out.add(lForm);
      }
    }
  }
  for (const run of norm.match(HIRAGANA_RUN) ?? []) {
    const romaji = hiraganaToRomaji(run);
    if (romaji.length >= 3) {
      const tok = wordToken(romaji);
      if (tok !== null) out.add(tok);
      out.add(romaji);
    }
  }
  for (const run of norm.match(HAN_RUN) ?? []) {
    for (const variant of hanTransliterationVariants(run)) {
      const tok = wordToken(variant);
      if (tok !== null) out.add(tok);
      out.add(variant);
    }
    // Also check sliding 2-char Han proper-noun spans inside longer CJK runs (e.g. "叫米拉" -> "米拉").
    const chars = [...run];
    for (let i = 0; i + 2 <= chars.length; i += 1) {
      const sub2 = chars.slice(i, i + 2).join("");
      for (const variant of hanTransliterationVariants(sub2)) {
        const tok = wordToken(variant);
        if (tok !== null) out.add(tok);
        out.add(variant);
      }
    }
  }
  for (const [cjk, latinTerms] of CJK_EXACT_CROSS_SCRIPT_BRIDGES) {
    if (norm.includes(cjk)) {
      for (const latin of latinTerms) {
        const tok = wordToken(latin);
        if (tok !== null) out.add(tok);
        out.add(latin);
      }
    }
  }
}

/** Alias exporting the full Hepburn + Pinyin cross-script token expander. */
export const addCrossScriptTransliterationWords = addKatakanaRomajiWords;
const LATIN_WORD = new RegExp(`(?:(?![${CJK_CLASS}])[\\p{L}\\p{N}'])+`, "gu");
/** What ends a sentence, so the next word's capital says nothing; "Dr." and the like do not. */
const SENTENCE_END = /[.!?。！？]$/u;
const ABBREVIATION = /\b(?:mr|mrs|ms|dr|st|jr|sr|prof|mt)\.$/i;
/** Quotes, brackets and dashes between a sentence's end and its first word. */
const OPENING_MARK_CHARS = new Set([
  " ",
  "\t",
  "\r",
  "\n",
  "\v",
  "\f",
  "\u00a0",
  "\"",
  "'",
  "“",
  "”",
  "‘",
  "’",
  "(",
  ")",
  "[",
  "]",
  "«",
  "»",
  "-",
]);
/** Where an address term was, so the word after it is not taken for a sentence's first. */
const ADDRESS_PLACE = " addr ";

/** O(1) backward scan checking whether `index` begins a sentence (skipping opening marks). */
function isSentenceStartAt(text: string, index: number): boolean {
  let end = index;
  while (end > 0) {
    const ch = text[end - 1];
    if (ch === undefined || (!OPENING_MARK_CHARS.has(ch) && !/\s/u.test(ch))) break;
    end -= 1;
  }
  if (end === 0) return true;
  const tail = text.slice(Math.max(0, end - 16), end);
  return SENTENCE_END.test(tail) && !ABBREVIATION.test(tail);
}

/** The numbers in a text, with what separates digit groups taken out: "4,417" is "4417". */
function digitRuns(text: string): Set<string> {
  const runs = normalizeProvenanceText(text, { keepBreaks: true }).match(DIGIT_RUN) ?? [];
  return new Set(runs.map((run) => run.replace(/\D/g, "")));
}

/** The capitalised words of a text that do not begin a sentence, as `contentWords` keeps them. */
function namingWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of text.matchAll(LATIN_WORD)) {
    const raw = match[0].replace(/^'+/, "");
    if (!/^\p{Lu}/u.test(raw)) continue;
    if (isSentenceStartAt(text, match.index)) continue;
    const token = wordToken(raw.toLowerCase());
    if (token !== null && !token.startsWith("_")) out.add(token);
  }
  return out;
}

/**
 * True when every detail in the note that names or numbers something exactly is in what he
 * said: each number (separators aside), each capitalised word that does not begin a sentence,
 * and each katakana run of two or more. Address terms and her own names (`HER_NAMES`) are not
 * details. A wrong name or number must not carry his authority, however many other words match.
 */
function keyDetailsHeard(
  noteText: string,
  counted: readonly string[],
  heard: ReadonlySet<string>,
  addressTerms: readonly string[],
): boolean {
  const normalizedNote = normalizeProvenanceText(noteText, { keepBreaks: true });
  const note = stripAddressTerms(
    normalizedNote,
    [...addressTerms, ...HER_NAMES],
    ADDRESS_PLACE,
  ).replace(/'s\b/gi, "");
  const said = normalizeProvenanceText(counted.join("\n"), { keepBreaks: true });
  const saidNumbers = digitRuns(said);
  for (const number of digitRuns(note)) if (!saidNumbers.has(number)) return false;
  for (const run of note.match(KATAKANA_RUN) ?? []) {
    const romaji = katakanaToRomaji(run);
    if (!said.includes(run) && !(romaji.length >= 2 && heard.has(romaji))) return false;
  }
  for (const word of namingWords(note)) if (!heard.has(word)) return false;
  return true;
}

/** What tells that something has become another; "went" and "gone" do so only with "from". */
export const CHANGED_OVER = String.raw`(?:switch|chang|mov|migrat|upgrad|transferr|convert)ed|went|gone`;
/** The same in German, where it ends the sentence. */
export const GEWECHSELT = String.raw`gewechselt|umgestiegen|umgestellt|(?:um)?gezogen`;
const TELLS_CHANGE = new RegExp(String.raw`\b(?:${CHANGED_OVER}|${GEWECHSELT})\b`, "iu");

/** Whether something goes over from one to another here: "went from Allianz to HUK". */
function tellsFromTo(text: string): boolean {
  const from = text.search(/\b(?:from|von)\s/iu);
  return from >= 0 && /\s(?:to|zu[mr]?|nach|auf)\s/iu.test(text.slice(from)) && TELLS_CHANGE.test(text);
}

/** His latest messages that count: the last few, without pastes he did not ask her to remember. */
function countedMessages(ownerMessages: readonly string[]): string[] {
  return ownerMessages
    .slice(-OWNER_MESSAGES_KEPT)
    .filter((message) => message.length <= PASTE_CHARS || asksAtHead(message));
}

function wordsOfAll(messages: readonly string[], addressTerms: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const message of messages) {
    for (const word of contentWords(message, addressTerms)) out.add(word);
    addKatakanaRomajiWords(message, out);
  }
  return out;
}

/**
 * True when an explicit cross-script correction (e.g. a Japanese owner correcting an English note
 * like `"Captain's sister is named Mia."` by saying `"ミアじゃなくてミラ"`) directly names a
 * proper noun / naming detail from `oldText` in the owner's own recent messages.
 */
export function ownerReferencesOldNoteCrossScript(
  oldText: string,
  newText: string,
  ownerMessages: readonly string[],
  addressTerms: readonly string[] = [],
): boolean {
  const normOld = normalizeProvenanceText(oldText, { keepBreaks: true });
  const normNew = normalizeProvenanceText(newText, { keepBreaks: true });
  const oldHasCjk = CJK_ANY.test(normOld);
  const newHasCjk = CJK_ANY.test(normNew);
  if (oldHasCjk === newHasCjk) return false;
  const counted = countedMessages(ownerMessages.map((m) => normalizeProvenanceText(m, { keepBreaks: true })));
  if (counted.length === 0) return false;
  const heard = wordsOfAll(counted, addressTerms);
  if (!oldHasCjk) {
    const strippedOld = stripAddressTerms(
      normOld,
      [...addressTerms, ...HER_NAMES],
      ADDRESS_PLACE,
    ).replace(/'s\b/gi, "");
    const names = namingWords(strippedOld);
    if (names.size > 0 && [...names].some((name) => heard.has(name))) return true;
  } else {
    const katakana = normOld.match(KATAKANA_RUN) ?? [];
    if (
      katakana.some((run) => {
        const r = katakanaToRomaji(run);
        return heard.has(run) || (r.length >= 2 && heard.has(r));
      })
    ) {
      return true;
    }
    const hanRuns = normOld.match(HAN_RUN) ?? [];
    if (
      hanRuns.some((run) =>
        hanTransliterationVariants(run).some((variant) => heard.has(variant)),
      )
    ) {
      return true;
    }
  }
  return false;
}

function shareFound(words: ReadonlySet<string>, pool: ReadonlySet<string>): number {
  if (words.size === 0) return 0;
  let found = 0;
  for (const word of words) if (pool.has(word)) found += 1;
  return found / words.size;
}

/** The share of the note's content words that appear in his counted messages. */
export function ownerWordShare(
  noteText: string,
  ownerMessages: readonly string[],
  addressTerms: readonly string[] = [],
): number {
  return shareFound(
    contentWords(noteText, addressTerms),
    wordsOfAll(countedMessages(ownerMessages), addressTerms),
  );
}

/** The share of the smaller text's content words that are found in the other. */
export function sharedWordShare(
  a: string,
  b: string,
  addressTerms: readonly string[] = [],
): number {
  const wordsA = contentWords(a, addressTerms);
  const wordsB = contentWords(b, addressTerms);
  return wordsA.size <= wordsB.size ? shareFound(wordsA, wordsB) : shareFound(wordsB, wordsA);
}

const LEAD_IN = /^\W*(?:(?:no|actually|sorry|oh|wait|hey|well|and|but|so|i\s+meant)\b\W*)*/iu;
/** Quoted, asked, or announced as another's: not plainly his own statement. */
const NOT_PLAINLY_HIS = /["“”„«»?:\n]/u;

const HEDGE = /^(?:anymor|longer|now|current|still|real|actual)/;
const saysOne = (text: string): boolean => /\bone\b/iu.test(text);

/**
 * True when he says the whole note in one clause of his own, though it brings no word that the
 * old note lacks: "Actually I don't like jazz". A dropped "not" or "one" must not pass for his.
 */
function deniesItHimself(
  note: string,
  old: string,
  message: string,
  addressTerms: readonly string[],
): boolean {
  if (!mayDisagree(note, old) && saysOne(note) === saysOne(old)) return false;
  if (NOT_PLAINLY_HIS.test(message)) return false;
  const told = (text: string): string =>
    [...contentWords(text, addressTerms)]
      .filter((word) => !word.startsWith("_") && !HEDGE.test(word))
      .sort()
      .join(" ");
  const opening = /^[\p{L}\p{N}]+/u.exec(note)?.[0].toLowerCase() ?? "";
  const isAboutHim = addressTerms.some((term) => term.toLowerCase() === opening);
  return message.split(/[,;.!]\s|\sand\s|\sbut\s/iu).some((part) => {
    const clause = part.replace(LEAD_IN, "");
    const opens = isAboutHim
      ? /^(?:i|my|we|our)\b/iu
      : new RegExp(`^${opening}(?![\\p{L}\\p{N}])`, "iu");
    return (
      opening !== "" &&
      opens.test(clause) &&
      told(clause) === told(note) &&
      saysOne(clause) === saysOne(note) &&
      negationCount(clause) % 2 === negationCount(note) % 2
    );
  });
}

export interface NoteProvenanceInput {
  noteText: string;
  /** His messages, oldest first. */
  ownerMessages: readonly string[];
  addressTerms?: readonly string[];
  /** The note this one replaces, and whether that note was his own words. */
  replacing?: { text: string; told: boolean };
  /**
   * Optional Stage-B cross-lingual entailment verdict from `CrossLingualVerifier` (`multilingual-e5-small`
   * + `mDeBERTa-v3-base-mnli-xnli`). Even when true, `keyDetailsHeard` (every name & number) still gates
   * `[OWNER:told]` authority fail-closed.
   */
  crossLingualEntailed?: boolean;
}

export function classifyNoteProvenance(
  input: NoteProvenanceInput,
): "owner_direct" | "agent_inferred" {
  const { ownerMessages, replacing } = input;
  const noteText = normalizeProvenanceText(input.noteText, { keepBreaks: true });
  const addressTerms = input.addressTerms ?? [];
  const counted = countedMessages(ownerMessages.map((m) => normalizeProvenanceText(m, { keepBreaks: true })));
  const heard = wordsOfAll(counted, addressTerms);
  // Beside "from A to B", "switched" says no more than his "went" or "moved" did.
  if (tellsFromTo(noteText) && counted.some(tellsFromTo)) heard.add("switch").add("chang");
  const noteWords = contentWords(noteText, addressTerms);
  const detailsOk = keyDetailsHeard(noteText, counted, heard, addressTerms);

  if (replacing?.told) {
    // A correction of something he told her stays his only if every changed word came from him
    // (or in a cross-script correction where key names/numbers are strictly verified in his words).
    const oldNorm = normalizeProvenanceText(replacing.text, { keepBreaks: true });
    const oldWords = contentWords(oldNorm, addressTerms);
    const newWords = [...noteWords].filter((word) => !oldWords.has(word));
    // "The 13th" says 13, and "his" beside a word of his own tells nothing more.
    const saidNumbers = digitRuns(counted.join("\n"));
    const telling = newWords.filter((word) => !word.startsWith("_"));
    const isHis = (word: string): boolean => heard.has(word) || saidNumbers.has(word);
    const fromHim = newWords.length > 0 && (telling.length > 0 ? telling : newWords).every(isHis);
    if (fromHim) return "owner_direct";
    if (detailsOk && deniesItHimself(noteText, oldNorm, counted.at(-1) ?? "", addressTerms)) {
      return "owner_direct";
    }
    const crossScriptCorrection =
      CJK_ANY.test(oldNorm) !== CJK_ANY.test(noteText) &&
      detailsOk &&
      newWords.length > 0 &&
      (shareFound(noteWords, heard) >= TOLD_SHARE_ASKED || input.crossLingualEntailed === true);
    return crossScriptCorrection ? "owner_direct" : "agent_inferred";
  }

  const share = shareFound(noteWords, heard);
  const asked = counted.slice(-2).some(asksAtHead);
  const strippedNote = stripAddressTerms(
    noteText,
    [...addressTerms, ...HER_NAMES],
    ADDRESS_PLACE,
  ).replace(/'s\b/gi, "");
  const crossScriptDictated =
    asked &&
    ((/[A-Za-z]/.test(noteText) && counted.some((message) => CJK_ANY.test(message))) ||
      (CJK_ANY.test(noteText) && counted.some((message) => /[A-Za-z]/.test(message)))) &&
    noteWords.size > 0 &&
    noteWords.size <= 9 &&
    (share > 0 || input.crossLingualEntailed === true) &&
    (namingWords(strippedNote).size > 0 ||
      (noteText.match(KATAKANA_RUN)?.length ?? 0) > 0 ||
      input.crossLingualEntailed === true);
  const enough =
    (asked && (share >= TOLD_SHARE_ASKED || input.crossLingualEntailed === true)) ||
    share >= TOLD_SHARE_UNASKED ||
    crossScriptDictated;
  return enough && detailsOk ? "owner_direct" : "agent_inferred";
}

/** How a message with dropped or attached files begins (see `formatAttachedPrompt`). */
const ATTACHED_HEAD = /^\[(?:Dropped|Attached) /;
/** What `formatAttachedPrompt` sends as his request when he typed nothing with the files. */
const DEFAULT_ATTACHED_BODY = "Please inspect the attached file(s) and help me with them.";

/** An element he pointed at on screen, as it rides along with his words (`formatForPrompt`). */
const POINTED_ELEMENT = /<pointed_element\b[^>]*>[\s\S]*?<\/pointed_element>/i;
/** Every one of them, to take out: `replace` starts a global one from the beginning each time. */
const POINTED_ELEMENTS = new RegExp(POINTED_ELEMENT.source, "gi");

/**
 * His marks A and B (8A), as one turn's model call carries them (`markedPairBlock`). Every value
 * and body inside is escaped, so a mark holding `</marked_pair>` cannot end one early: the first
 * close after an open is the block's own. `[^<>]*` keeps each open's scan to the next `<`.
 */
const MARKED_PAIR_OPEN = /<marked_pair\b[^<>]*>/gi;
const MARKED_PAIR_CLOSE = /<\/marked_pair>/gi;

/**
 * Where each marked pair is in `text`, in order (`end` is past its close). Linear: an open with
 * no close after it ends the search, as no later block can close either.
 */
export function markedPairSpans(text: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let from = 0;
  for (;;) {
    MARKED_PAIR_OPEN.lastIndex = from;
    const open = MARKED_PAIR_OPEN.exec(text);
    if (open === null) return spans;
    MARKED_PAIR_CLOSE.lastIndex = open.index + open[0].length;
    const close = MARKED_PAIR_CLOSE.exec(text);
    if (close === null) return spans;
    from = close.index + close[0].length;
    spans.push({ start: open.index, end: from });
  }
}

/** `text` with every marked pair taken out. */
function withoutMarkedPairs(text: string): string {
  let out = "";
  let from = 0;
  for (const { start, end } of markedPairSpans(text)) {
    out += `${text.slice(from, start)} `;
    from = end;
  }
  return out + text.slice(from);
}

/**
 * A message without an element he pointed at on screen, what she was saying when he cut in, or
 * text he marked (8A: never in his message, so this is the second guard).
 */
function withoutPointedOrHeard(text: string): string {
  return withoutMarkedPairs(text)
    .replace(POINTED_ELEMENTS, " ")
    .replace(/^\s*\[Interrupted mid-sentence[^\n]*\]\s*\n?/i, "")
    .trim();
}

/** Whether a message comes with files he dropped or attached (see `formatAttachedPrompt`). */
export function carriesFiles(text: string): boolean {
  return ATTACHED_HEAD.test(withoutPointedOrHeard(text));
}

/** Whether an element he pointed at on screen rides along with a message. */
export function pointsAtScreen(text: string): boolean {
  return POINTED_ELEMENT.test(text);
}

/**
 * The part of a message that is his own: outside text that rides along with it (an element he
 * pointed at on screen, what she was saying aloud when he cut in, the text read from a file he
 * dropped, a marked pair of his marks A and B) is taken out.
 */
export function ownerWordsOf(text: string): string {
  const own = withoutPointedOrHeard(text);
  if (!ATTACHED_HEAD.test(own)) return own;
  // `formatAttachedPrompt` puts the files first and what he typed last, trimmed, after a blank
  // line; a file's own text may hold blank lines, so only what follows the last one is his.
  // Earlier paragraphs of his own are lost with it, which errs toward "I gathered".
  const lastBreak = own.lastIndexOf("\n\n");
  const typed = lastBreak === -1 ? "" : own.slice(lastBreak + 2).trim();
  return typed === DEFAULT_ATTACHED_BODY ? "" : typed;
}
