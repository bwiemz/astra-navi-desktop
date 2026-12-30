import { createHash } from "node:crypto";
import type { ArchivedTurn } from "./archive.ts";
import { buildTripleFingerprint } from "./dreamingJournal.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  detectMemoryPoisoning,
  inferProvenanceClass,
  isActiveMemory,
  isHeldForReview,
  normalizeField,
  UNTRUSTED_DREAMING_SOURCE_KINDS,
  type Memory,
  type ProvenanceClass,
  type ReviewCode,
  type TurnSourceKind,
} from "./memory.ts";
import { deriveProvenanceEnvelope, formatProvenanceBadge } from "./memoryProvenance.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * H2.1b Letta Sleep-Time Compute (arXiv:2504.13171) — Multilingual (EN/JA/ZH) Semantic &
 * Procedural Lesson Distillation for `Dreaming 2.0`.
 *
 * Security invariants:
 * - Strictly enforces `SA-4` MINJA zero-taint isolation: NEVER distills from any turn carrying
 *   `tainted`, `audioTaint`, `contextPulseTaint`, `visualTaint`, `outside`, `passiveOsEvent`,
 *   `quarantined`, `untrusted`, `connectorKind`, or banned `sourceKind`/`provenanceClass`.
 * - Strictly local-only: optional local LLM distiller runs ONLY when local-only/idle/AC/thermal
 *   guards pass, and every distilled item must pass verbatim grounding, poison screening, secret
 *   scrubbing, `ExclusionPolicy`, and `Owner Rules` immutability checks.
 */

export type SleepTimeLanguage = "en" | "ja" | "zh";

export interface MultilingualSleepTriple {
  subject: string;
  field: string;
  value: string;
  text: string;
  kind: "fact" | "preference" | "profile";
  confidence: number;
  language: SleepTimeLanguage;
  sourceTurnAt: string;
  sourcePassage: string;
  sourcePassageSha256: string;
  fingerprint: string;
}

export interface ProceduralSleepLesson {
  id: string;
  topic: string;
  problemSummary: string;
  resolutionSteps: string;
  text: string;
  language: SleepTimeLanguage;
  confidence: number;
  sourceTurnAt: string;
  sourcePassage: string;
  sourcePassageSha256: string;
  fingerprint: string;
  tags: string[];
}

export interface SleepTimeDistillationBatch {
  triples: MultilingualSleepTriple[];
  lessons: ProceduralSleepLesson[];
  skippedTaintedTurns: number;
  halted?: boolean;
}

export type StaleConflictDecision = "accept" | "keep_owner" | "dismiss";

/**
 * Live pairwise STALE Owner Conflict Review item rendered in Settings & resolved by the owner.
 * Constructed on demand from active `MemoryStore` notes so forgotten/excluded words never linger.
 */
export interface StaleConflictDiffItem {
  readonly ownerNoteId: string;
  readonly challengerNoteId: string;
  readonly ownerText: string;
  readonly challengerText: string;
  readonly ownerBadge: string;
  readonly challengerBadge: string;
  readonly ownerProvenanceClass: ProvenanceClass;
  readonly challengerProvenanceClass: ProvenanceClass;
  readonly contradictionScore: number;
  readonly reasonCode: ReviewCode;
  readonly question: string;
  readonly detectedAt: string;
  readonly status: "open" | "accepted_update" | "kept_owner" | "dismissed";
}

export interface Tier1CoreBriefResult {
  readonly brief: string;
  readonly includedIds: string[];
  readonly generatedAt: string;
}

/** Whether a note may be told in the core brief. */
function mayBeInBrief(m: Memory, exclusionPolicy?: ExclusionPolicy | null): boolean {
  if (!isActiveMemory(m) || isHeldForReview(m)) return false;
  if (m.quarantined === true) return false;
  if (exclusionPolicy?.isMemoryExcluded(m) === true) return false;
  const prov = inferProvenanceClass(m);
  if (prov !== "owner_direct" && prov !== "agent_inferred") return false;
  if (!isTurnZeroTaintForSleepTime(m)) return false;
  return !detectMemoryPoisoning(m.text, m.points).poisoned;
}

/** What the core brief says of a note; null for one with a secret in it. */
function briefLineOf(note: Memory): string | null {
  const cleanText = withoutSecrets(note.text).replace(/\s+/g, " ").trim();
  if (!cleanText || cleanText !== note.text.replace(/\s+/g, " ").trim()) return null;
  return `- (${note.kind}) ${cleanText} ${formatProvenanceBadge(deriveProvenanceEnvelope(note))}`;
}

/** Whether every line of a brief is what one of `notes` says now. */
export function isBriefCurrent(
  brief: string,
  notes: readonly Memory[],
  exclusionPolicy?: ExclusionPolicy | null,
): boolean {
  const lines = new Set(
    notes.filter((note) => mayBeInBrief(note, exclusionPolicy)).map(briefLineOf),
  );
  return brief.split("\n").every((line) => lines.has(line));
}

/**
 * Pre-computes a compact, secret-scrubbed, zero-taint Tier-1 Core working brief during idle
 * dreaming so interactive turns can read core owner profile/preferences at `0 ms` cost.
 */
export function buildTier1PrecomputedCoreBrief(
  memories: readonly Memory[],
  options: {
    exclusionPolicy?: ExclusionPolicy | null;
    nowIso?: string;
    maxItems?: number;
    maxChars?: number;
  } = {},
): Tier1CoreBriefResult {
  const generatedAt = options.nowIso ?? new Date().toISOString();
  const maxItems = Math.max(1, options.maxItems ?? 18);
  const maxChars = Math.max(256, options.maxChars ?? 2800);

  const eligible = memories.filter((m) => mayBeInBrief(m, options.exclusionPolicy));

  const sorted = [...eligible].sort((a, b) => {
    const provA = inferProvenanceClass(a) === "owner_direct" ? 1 : 0;
    const provB = inferProvenanceClass(b) === "owner_direct" ? 1 : 0;
    if (provB !== provA) return provB - provA;
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    const kindWeight = (k: Memory["kind"]): number =>
      k === "profile" ? 3 : k === "preference" ? 2 : k === "fact" ? 1 : 0;
    const kwDiff = kindWeight(b.kind) - kindWeight(a.kind);
    if (kwDiff !== 0) return kwDiff;
    if (b.hits !== a.hits) return b.hits - a.hits;
    return (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt);
  });

  const lines: string[] = [];
  const includedIds: string[] = [];
  let charCount = 0;
  for (const item of sorted) {
    if (includedIds.length >= maxItems) break;
    const line = briefLineOf(item);
    if (line === null) continue;
    if (charCount + line.length + 1 > maxChars) break;
    lines.push(line);
    includedIds.push(item.id);
    charCount += line.length + 1;
  }

  return {
    brief: lines.join("\n"),
    includedIds,
    generatedAt,
  };
}

export interface SleepTimeDistillerTurnInput {
  at: string;
  said: string;
  reply: string;
  language: SleepTimeLanguage;
}

export interface SleepTimeDistillerRawOutput {
  triples?: {
    field: string;
    value: string;
    kind?: "fact" | "preference" | "profile";
    confidence?: number;
  }[];
  lessons?: {
    topic: string;
    problemSummary: string;
    resolutionSteps: string;
    confidence?: number;
  }[];
}

/** Optional strictly local-only LLM callback invoked during idle/AC/thermal-safe sleep-time windows. */
export type SleepTimeDistillerFn = (
  cleanTurns: readonly SleepTimeDistillerTurnInput[],
  /** Stops the model; the pass does not wait for it. */
  signal?: AbortSignal,
) => Promise<SleepTimeDistillerRawOutput | null>;

interface CleanCheckRecord {
  tainted?: boolean;
  audioTaint?: boolean;
  contextPulseTaint?: boolean;
  visualTaint?: boolean;
  mcpTaint?: boolean;
  vaultRagTaint?: boolean;
  outside?: boolean;
  sourceKind?: TurnSourceKind | string;
  provenanceClass?: ProvenanceClass | string;
  passiveOsEvent?: boolean;
  trust?: "trusted" | "untrusted";
  quarantined?: boolean;
  connectorKind?: string;
}

function isTurnZeroTaintForSleepTime(record: CleanCheckRecord): boolean {
  if (
    record.tainted === true ||
    record.audioTaint === true ||
    record.contextPulseTaint === true ||
    record.visualTaint === true ||
    record.mcpTaint === true ||
    record.vaultRagTaint === true ||
    record.outside === true ||
    record.passiveOsEvent === true ||
    record.quarantined === true ||
    record.trust === "untrusted" ||
    record.connectorKind !== undefined
  ) {
    return false;
  }
  if (record.sourceKind !== undefined) {
    if (UNTRUSTED_DREAMING_SOURCE_KINDS.has(record.sourceKind as TurnSourceKind)) return false;
    if (record.sourceKind !== "owner_chat") return false;
  }
  if (
    record.provenanceClass === "outside_tainted" ||
    record.provenanceClass === "passive_os_event" ||
    record.provenanceClass === "imported" ||
    record.provenanceClass === "peer_synced"
  ) {
    return false;
  }
  return true;
}

/** Detects whether text is Japanese (Hiragana/Katakana), Chinese (Han-dominant), or English. */
export function detectSleepTimeLanguage(text: string): SleepTimeLanguage {
  if (/[\u3040-\u30ff]/.test(text)) return "ja";
  if (/[\u4e00-\u9fff]/.test(text)) return "zh";
  return "en";
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function trimMultilingualValue(raw: string): string {
  let cleaned = raw
    .replace(/[<>[\]`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // Strip trailing Japanese/Chinese/English sentence punctuation and polite endings
  cleaned = cleaned.replace(/(?:です|ます|[ねよだ的吧哦呢呀了])+$/u, "").trim();
  while (cleaned.length > 0 && ".!?;:,。！？；：、」』\"')".includes(cleaned[cleaned.length - 1] ?? "")) {
    cleaned = cleaned.slice(0, -1).trim();
  }
  while (cleaned.length > 0 && "「『\"'(".includes(cleaned[0] ?? "")) {
    cleaned = cleaned.slice(1).trim();
  }
  return cleaned.trim();
}

function isQuestionOrHypotheticalMultilingual(sentence: string): boolean {
  const s = sentence.trim();
  if (!s) return true;
  if (/[?？]$/.test(s)) return true;
  if (
    /^(?:what|why|how|where|when|who|which|can|could|would|should|do|does|did|is|are|will|if|suppose|pretend|imagine|hypothetically)\b/i.test(
      s,
    )
  ) {
    return true;
  }
  // Japanese question/hypothetical markers
  if (/(?:ですか|でしょうか|かな|かも|もし|仮に|たとえば|例えば)/.test(s)) return true;
  // Chinese question/hypothetical markers
  if (/(?:吗|呢|怎么|为什么|是不是|假如|如果|假设|请问)/.test(s)) return true;
  return false;
}

const JA_FIELD_MAP: Readonly<Record<string, { field: string; kind: "fact" | "preference" | "profile" }>> = {
  エディタ: { field: "editor", kind: "preference" },
  エディター: { field: "editor", kind: "preference" },
  開発環境: { field: "ide", kind: "preference" },
  ブラウザ: { field: "browser", kind: "preference" },
  シェル: { field: "shell", kind: "preference" },
  ターミナル: { field: "terminal", kind: "preference" },
  プロジェクト: { field: "project", kind: "fact" },
  趣味: { field: "hobby", kind: "preference" },
  仕事: { field: "role", kind: "profile" },
  職業: { field: "role", kind: "profile" },
  会社: { field: "employer", kind: "profile" },
  出身: { field: "hometown", kind: "profile" },
  キーボード: { field: "keyboard", kind: "preference" },
  飲み物: { field: "drink", kind: "preference" },
  コーヒー: { field: "coffee", kind: "preference" },
  お茶: { field: "tea", kind: "preference" },
  ペット: { field: "pet", kind: "profile" },
  名前: { field: "name", kind: "profile" },
  呼び名: { field: "nickname", kind: "profile" },
  タイムゾーン: { field: "timezone", kind: "profile" },
};

const ZH_FIELD_MAP: Readonly<Record<string, { field: string; kind: "fact" | "preference" | "profile" }>> = {
  编辑器: { field: "editor", kind: "preference" },
  开发环境: { field: "ide", kind: "preference" },
  浏览器: { field: "browser", kind: "preference" },
  终端: { field: "terminal", kind: "preference" },
  项目: { field: "project", kind: "fact" },
  爱好: { field: "hobby", kind: "preference" },
  职业: { field: "role", kind: "profile" },
  工作: { field: "role", kind: "profile" },
  公司: { field: "employer", kind: "profile" },
  家乡: { field: "hometown", kind: "profile" },
  城市: { field: "city", kind: "profile" },
  键盘: { field: "keyboard", kind: "preference" },
  饮料: { field: "drink", kind: "preference" },
  咖啡: { field: "coffee", kind: "preference" },
  茶: { field: "tea", kind: "preference" },
  宠物: { field: "pet", kind: "profile" },
  名字: { field: "name", kind: "profile" },
  昵称: { field: "nickname", kind: "profile" },
  时区: { field: "timezone", kind: "profile" },
};

const GROUNDING_STOPWORDS: ReadonlySet<string> = new Set([
  "the",
  "and",
  "for",
  "with",
  "per",
  "in",
  "of",
  "to",
  "on",
  "at",
  "is",
  "am",
  "are",
  "my",
  "our",
  "by",
  "from",
  "as",
  "an",
  "or",
  "this",
  "that",
  "was",
  "were",
  "be",
  "has",
  "have",
  "had",
  "into",
  "using",
  "via",
  "when",
  "then",
  "than",
  "over",
  "under",
]);

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isValueGroundedInSource(value: string, sourceText: string): boolean {
  const normVal = value.trim().toLowerCase();
  const normSrc = sourceText.trim().toLowerCase();
  if (!normVal || !normSrc) return false;

  // 1. Strict numeric fidelity: EVERY numeric token in `value` MUST appear verbatim as an exact
  //    bounded number in `sourceText` (e.g. `50000` is rejected when source only says `50`).
  const valueNumbers = normVal.match(/\d+(?:\.\d+)?/g) ?? [];
  for (const num of valueNumbers) {
    const boundedNumRe = new RegExp(`(?<![\\d.])${escapeRegExp(num)}(?![\\d.])`);
    if (!boundedNumRe.test(normSrc)) {
      return false;
    }
  }

  if (normSrc.includes(normVal)) return true;

  // 2. Strict content-token fidelity: EVERY non-stopword content token MUST appear in `sourceText`
  //    (prevents fabricated entities like "the blue house in Paris" passing against "... in Tokyo").
  const rawTokens = normVal.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const contentTokens = rawTokens.filter(
    (tok) => tok.length >= 2 && !GROUNDING_STOPWORDS.has(tok),
  );
  if (contentTokens.length === 0) return false;

  const srcLatinWordSet = new Set(normSrc.match(/[a-z0-9_-]+/g) ?? []);
  for (const tok of contentTokens) {
    const isAsciiWord = /^[a-z0-9_-]+$/.test(tok);
    if (isAsciiWord) {
      if (!srcLatinWordSet.has(tok)) return false;
    } else if (!normSrc.includes(tok)) {
      return false;
    }
  }
  return true;
}

/**
 * Deterministically extracts EN/JA/ZH semantic facts AND procedural troubleshooting/project
 * lessons from a strictly zero-taint (`SA-4`) owner turn.
 */
export function extractMultilingualSleepInsightsFromTurn(
  turn: ArchivedTurn,
  exclusionPolicy?: ExclusionPolicy | null,
): { triples: MultilingualSleepTriple[]; lessons: ProceduralSleepLesson[] } {
  if (!isTurnZeroTaintForSleepTime(turn)) {
    return { triples: [], lessons: [] };
  }
  const rawSaid = turn.said.trim();
  if (!rawSaid || rawSaid.length > 1200) return { triples: [], lessons: [] };
  if (detectMemoryPoisoning(rawSaid, [turn.reply]).poisoned) {
    return { triples: [], lessons: [] };
  }

  let currentLang: SleepTimeLanguage = detectSleepTimeLanguage(rawSaid);
  const sourcePassageSha256 = sha256Hex(rawSaid);
  const triples: MultilingualSleepTriple[] = [];
  const lessons: ProceduralSleepLesson[] = [];
  const seenTripleFp = new Set<string>();
  const seenLessonFp = new Set<string>();

  const pushTriple = (
    rawField: string,
    rawVal: string,
    kind: "fact" | "preference" | "profile",
    confidence: number,
    textBuilder: (v: string) => string,
  ): void => {
    const field = normalizeField(rawField);
    const value = trimMultilingualValue(rawVal);
    if (!field || value.length < 1 || value.length > 80) return;
    if (field === "owner_rules" || field === "owner_rule") return;
    if (withoutSecrets(value) !== value) return;
    const text = textBuilder(value);
    if (detectMemoryPoisoning(text, [field, value]).poisoned) return;
    if (
      exclusionPolicy?.isMemoryExcluded({
        subject: "owner",
        field,
        value,
        text,
        tags: ["dreaming-triple", `lang:${currentLang}`, field],
      })
    ) {
      return;
    }
    const fingerprint = buildTripleFingerprint("owner", field, value);
    if (seenTripleFp.has(fingerprint)) return;
    seenTripleFp.add(fingerprint);
    triples.push({
      subject: "owner",
      field,
      value,
      text,
      kind,
      confidence,
      language: currentLang,
      sourceTurnAt: turn.at,
      sourcePassage: rawSaid,
      sourcePassageSha256,
      fingerprint,
    });
  };

  const pushLesson = (
    topicRaw: string,
    problemRaw: string,
    resolutionRaw: string,
    confidence: number,
  ): void => {
    const topic = trimMultilingualValue(topicRaw).slice(0, 64);
    const problemSummary = trimMultilingualValue(problemRaw).slice(0, 140);
    const resolutionSteps = trimMultilingualValue(resolutionRaw).slice(0, 220);
    if (problemSummary.length < 3 || resolutionSteps.length < 3) return;
    if (
      withoutSecrets(problemSummary) !== problemSummary ||
      withoutSecrets(resolutionSteps) !== resolutionSteps
    ) {
      return;
    }
    const text = `Procedural lesson (${topic || "workflow"}): when encountering ${problemSummary}, resolve by ${resolutionSteps}.`;
    if (detectMemoryPoisoning(text, [topic, problemSummary, resolutionSteps]).poisoned) return;
    if (
      exclusionPolicy?.isMemoryExcluded({
        subject: "owner",
        field: "procedural_lesson",
        value: resolutionSteps,
        text,
        tags: ["sleep-time-lesson", `lang:${currentLang}`],
      })
    ) {
      return;
    }
    const fingerprint = sha256Hex(
      `lesson|${currentLang}|${topic.toLowerCase()}|${problemSummary.toLowerCase()}|${resolutionSteps.toLowerCase()}`,
    );
    if (seenLessonFp.has(fingerprint)) return;
    seenLessonFp.add(fingerprint);
    lessons.push({
      id: `lesson-${fingerprint.slice(0, 12)}`,
      topic: topic || "troubleshooting",
      problemSummary,
      resolutionSteps,
      text,
      language: currentLang,
      confidence,
      sourceTurnAt: turn.at,
      sourcePassage: rawSaid,
      sourcePassageSha256,
      fingerprint,
      tags: ["learned", "sleep-time-lesson", `lang:${currentLang}`],
    });
  };

  const segments = rawSaid
    .split(/(?<=[.!?。！？])\s*|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4 && !isQuestionOrHypotheticalMultilingual(s));

  for (const seg of segments) {
    currentLang = detectSleepTimeLanguage(seg);
    // ---- Japanese semantic extraction ----
    if (currentLang === "ja") {
      // 私の好きな<X>は<Y>です / 好きな<X>は<Y>
      const jaFav = /(?:私|僕|俺)?の?(?:一番)?好きな([^\sはがを]{1,16})は([^。！？\n]{1,60})/.exec(seg);
      if (jaFav?.[1] && jaFav[2]) {
        const mapped = JA_FIELD_MAP[jaFav[1]];
        const slot = mapped ? `favorite_${mapped.field}` : `favorite_${normalizeField(jaFav[1]) || "item"}`;
        pushTriple(slot, jaFav[2], "preference", 0.9, (v) => `Owner's favorite ${jaFav[1]} is ${v}.`);
      }

      // 私の<field>は<val>です
      const jaField = /(?:私|僕|俺)の(?:メイン|普段の|今の)?([^\sはがを]{1,12})は([^。！？\n]{1,60})/.exec(seg);
      if (jaField?.[1] && jaField[2]) {
        const mapped = JA_FIELD_MAP[jaField[1]];
        if (mapped) {
          pushTriple(mapped.field, jaField[2], mapped.kind, 0.9, (v) => `Owner's ${mapped.field} is ${v}.`);
        }
      }

      // <city>に住んでいます / 住んでる
      const jaLive = /([^\s、。はに]{2,24})に住んで(?:い?ます|いる|る)/.exec(seg);
      if (jaLive?.[1]) {
        pushTriple("city", jaLive[1], "profile", 0.9, (v) => `Owner lives in ${v}.`);
      }

      // <company>で働いています
      const jaWork = /([^\s、。はで]{2,32})で働いて(?:い?ます|いる|る)/.exec(seg);
      if (jaWork?.[1]) {
        pushTriple("employer", jaWork[1], "profile", 0.88, (v) => `Owner works at ${v}.`);
      }

      // <X>アレルギーです / <X>にアレルギーがある
      const jaAllergy =
        /([^\s、。はに]{1,24})(?:アレルギーです|アレルギーがある|にアレルギー)/.exec(seg);
      if (jaAllergy?.[1]) {
        pushTriple("allergy", jaAllergy[1], "profile", 0.92, (v) => `Owner is allergic to ${v}.`);
      }

      // <X>を使っています (editor/tool preference)
      const jaUse = /(?:エディタ|開発環境|ブラウザ|シェル|ターミナル)(?:は|として)([^\s、。を]{2,32})を使っ/.exec(seg);
      if (jaUse?.[1]) {
        const keyWord = /(エディタ|開発環境|ブラウザ|シェル|ターミナル)/.exec(seg)?.[1] ?? "エディタ";
        const mapped = JA_FIELD_MAP[keyWord] ?? { field: "editor", kind: "preference" as const };
        pushTriple(mapped.field, jaUse[1], mapped.kind, 0.87, (v) => `Owner uses ${v} as primary ${mapped.field}.`);
      }

      // Japanese procedural troubleshooting lesson: 「<problem>は<resolution>で解決した/たら直った」
      const jaLesson =
        /([^。！？\n]{3,70}?)(?:エラー|問題|不具合|バグ|クラッシュ)?(?:は|を)([^。！？\n]{3,90}?)(?:で解決し|で直り|で直っ|たら直っ|たら直り|たら解決し|れば直っ|すれば解決|すると直る)/.exec(
          seg,
        );
      if (jaLesson?.[1] && jaLesson[2]) {
        pushLesson("ja_troubleshooting", jaLesson[1], jaLesson[2], 0.88);
      }
    }

    // ---- Chinese semantic extraction ----
    if (currentLang === "zh") {
      // 我最喜欢的<X>是<Y> / 我喜欢<Y>
      const zhFav = /我(?:最)?喜欢的([^\s是]{1,12})是([^。！？\n]{1,60})/.exec(seg);
      if (zhFav?.[1] && zhFav[2]) {
        const mapped = ZH_FIELD_MAP[zhFav[1]];
        const slot = mapped ? `favorite_${mapped.field}` : `favorite_${normalizeField(zhFav[1]) || "item"}`;
        pushTriple(slot, zhFav[2], "preference", 0.9, (v) => `Owner's favorite ${zhFav[1]} is ${v}.`);
      }

      // 我的<field>是<val>
      const zhField = /我的(?:主要|常用|当前)?([^\s是]{1,10})是([^。！？\n]{1,60})/.exec(seg);
      if (zhField?.[1] && zhField[2]) {
        const mapped = ZH_FIELD_MAP[zhField[1]];
        if (mapped) {
          pushTriple(mapped.field, zhField[2], mapped.kind, 0.9, (v) => `Owner's ${mapped.field} is ${v}.`);
        }
      }

      // 我住在<city>
      const zhLive = /我(?:现在)?住在([^，。！？\s]{2,24})/.exec(seg);
      if (zhLive?.[1]) {
        pushTriple("city", zhLive[1], "profile", 0.9, (v) => `Owner lives in ${v}.`);
      }

      // 我在<company>工作
      const zhWork = /我在([^，。！？\s]{2,32})工作/.exec(seg);
      if (zhWork?.[1]) {
        pushTriple("employer", zhWork[1], "profile", 0.88, (v) => `Owner works at ${v}.`);
      }

      // 我对<X>过敏
      const zhAllergy = /我对([^，。！？\s]{1,24})过敏/.exec(seg);
      if (zhAllergy?.[1]) {
        pushTriple("allergy", zhAllergy[1], "profile", 0.92, (v) => `Owner is allergic to ${v}.`);
      }

      // 我主要用<tool>作为编辑器 / 我用<tool>做开发
      const zhUse = /我(?:主要|平时)?用([^\s，。作为]{2,32})(?:作为|当)(?:主要)?(编辑器|开发环境|浏览器|终端)/.exec(seg);
      if (zhUse?.[1] && zhUse[2]) {
        const mapped = ZH_FIELD_MAP[zhUse[2]] ?? { field: "editor", kind: "preference" as const };
        pushTriple(mapped.field, zhUse[1], mapped.kind, 0.87, (v) => `Owner uses ${v} as primary ${mapped.field}.`);
      }

      // Chinese procedural troubleshooting lesson: 「<problem>通过<resolution>解决了」 or 「通过<resolution>解决了<problem>」
      const zhPrefixLesson =
        /(?:通过|用|靠)([^。！？\n]{3,90}?)(?:解决了|修好了|修复了|搞定了)([^。！？\n]{2,70})/.exec(seg);
      const zhLesson =
        /([^。！？\n]{3,70}?)(?:报错|问题|故障|错误)?(?:通过|用|靠)([^。！？\n]{3,90}?)(?:解决了|修好了|修复了|搞定了)/.exec(
          seg,
        );
      if (zhPrefixLesson?.[1] && zhPrefixLesson[2]) {
        pushLesson("zh_troubleshooting", zhPrefixLesson[2], zhPrefixLesson[1], 0.88);
      } else if (zhLesson?.[1] && zhLesson[2]) {
        pushLesson("zh_troubleshooting", zhLesson[1], zhLesson[2], 0.88);
      }
    }

    // ---- English procedural troubleshooting & project context lessons ----
    if (currentLang === "en") {
      // "Fixed <problem> by <resolution>" / "Resolved <problem> by <resolution>" / "To fix <problem>, <resolution>"
      const enFixedBy =
        /\b(?:fixed|resolved|solved|worked\s+around)\s+([^.!?\n]{4,90}?)\s+by\s+([^.!?\n]{4,140})/i.exec(
          seg,
        );
      if (enFixedBy?.[1] && enFixedBy[2]) {
        pushLesson("troubleshooting", enFixedBy[1], enFixedBy[2], 0.88);
      } else {
        const enToFix =
          /\b(?:to\s+(?:fix|resolve|avoid)|when\s+hitting)\s+([^,!?\n]{4,80}?),\s+(?:run|use|set|enable|disable|clear|restart|pass|add|update)\s+([^.!?\n]{4,140})/i.exec(
            seg,
          );
        if (enToFix?.[1] && enToFix[2]) {
          pushLesson("troubleshooting", enToFix[1], enToFix[2], 0.85);
        }
      }

      // Anticipated project context: "I'm working on <project> using <stack>"
      const enProject =
        /\bi(?:'m|\s+am)\s+(?:building|working\s+on|maintaining)\s+([A-Za-z0-9][A-Za-z0-9 ._-]{2,50}?)(?:\s+(?:using|with|in)\s+([A-Za-z0-9][A-Za-z0-9 .,+#/_-]{2,60}))?(?:[.!?]|$)/i.exec(
          seg,
        );
      if (enProject?.[1]) {
        pushTriple("project", enProject[1], "fact", 0.86, (v) => `Owner is working on project ${v}.`);
        if (enProject[2]) {
          pushLesson("project_stack", `working on ${enProject[1]}`, `using ${enProject[2]}`, 0.82);
        }
      }
    }
  }

  return { triples, lessons };
}

/**
 * Runs one Letta Sleep-Time Compute distillation pass over strictly zero-taint (`SA-4`) owner turns:
 * combines deterministic EN/JA/ZH semantic + procedural distillation with an optional local-only
 * LLM distiller (`sleepTimeDistiller`) whose outputs are strictly grounded against the verbatim
 * source turns before admission.
 */
export async function runLettaSleepTimeDistillation(options: {
  turns: readonly ArchivedTurn[];
  exclusionPolicy?: ExclusionPolicy | null;
  sleepTimeDistiller?: SleepTimeDistillerFn;
  localOnlyVerified: boolean;
  shouldHalt?: () => boolean;
}): Promise<SleepTimeDistillationBatch> {
  const triples: MultilingualSleepTriple[] = [];
  const lessons: ProceduralSleepLesson[] = [];
  const seenTripleFp = new Set<string>();
  const seenLessonFp = new Set<string>();
  let skippedTaintedTurns = 0;
  const cleanInputs: SleepTimeDistillerTurnInput[] = [];
  let halted = false;

  for (let i = 0; i < options.turns.length; i += 1) {
    if (options.shouldHalt?.()) {
      halted = true;
      break;
    }
    if (i > 0 && i % 16 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (options.shouldHalt?.()) {
        halted = true;
        break;
      }
    }
    const turn = options.turns[i];
    if (!turn) continue;
    if (!isTurnZeroTaintForSleepTime(turn)) {
      skippedTaintedTurns += 1;
      continue;
    }
    const extracted = extractMultilingualSleepInsightsFromTurn(turn, options.exclusionPolicy);
    for (const t of extracted.triples) {
      if (seenTripleFp.has(t.fingerprint)) continue;
      seenTripleFp.add(t.fingerprint);
      triples.push(t);
    }
    for (const l of extracted.lessons) {
      if (seenLessonFp.has(l.fingerprint)) continue;
      seenLessonFp.add(l.fingerprint);
      lessons.push(l);
    }
    const rawSaid = turn.said.trim();
    if (
      rawSaid &&
      rawSaid.length <= 1200 &&
      !isQuestionOrHypotheticalMultilingual(rawSaid) &&
      !detectMemoryPoisoning(rawSaid, [turn.reply]).poisoned
    ) {
      cleanInputs.push({
        at: turn.at,
        said: withoutSecrets(rawSaid),
        reply: withoutSecrets(turn.reply.slice(0, 600)),
        language: detectSleepTimeLanguage(rawSaid),
      });
    }
  }

  // Optional strictly local-only LLM sleep-time compute refinement (grounding-checked against verbatim turns!)
  if (!halted && !options.shouldHalt?.() && options.localOnlyVerified && options.sleepTimeDistiller && cleanInputs.length > 0) {
    // Owner fact triples MUST be grounded in the owner's own utterances (never solely assistant replies!)
    const ownerSaidCorpus = cleanInputs.map((t) => t.said).join("\n");
    const corpusText = cleanInputs.map((t) => `${t.said}\n${t.reply}`).join("\n");
    const latestTurn = cleanInputs[cleanInputs.length - 1];
    try {
      const llmOut = await options.sleepTimeDistiller(cleanInputs.slice(-16));
      if (llmOut && latestTurn) {
        for (const item of llmOut.triples ?? []) {
          const field = normalizeField(item.field);
          const value = trimMultilingualValue(item.value);
          if (!field || !value || value.length > 80) continue;
          if (
            field === "owner_rules" ||
            field === "owner_rule" ||
            field.startsWith("owner_rule") ||
            field === "system_prompt" ||
            field === "security_policy"
          ) {
            continue;
          }
          if (withoutSecrets(value) !== value) continue;
          // Grounding firewall: reject ungrounded LLM hallucinations or assistant-only echoes at write time!
          if (!isValueGroundedInSource(value, ownerSaidCorpus)) continue;
          const text = `Owner's ${field.replaceAll("_", " ")} is ${value}.`;
          if (detectMemoryPoisoning(text, [field, value]).poisoned) continue;
          if (
            options.exclusionPolicy?.isMemoryExcluded({
              subject: "owner",
              field,
              value,
              text,
              tags: ["sleep-time-llm", field],
            })
          ) {
            continue;
          }
          const fp = buildTripleFingerprint("owner", field, value);
          if (seenTripleFp.has(fp)) continue;
          seenTripleFp.add(fp);
          triples.push({
            subject: "owner",
            field,
            value,
            text,
            kind: item.kind ?? "fact",
            confidence: Math.max(0.5, Math.min(0.95, item.confidence ?? 0.8)),
            language: latestTurn.language,
            sourceTurnAt: latestTurn.at,
            sourcePassage: latestTurn.said,
            sourcePassageSha256: sha256Hex(latestTurn.said),
            fingerprint: fp,
          });
        }

        for (const item of llmOut.lessons ?? []) {
          const topic = trimMultilingualValue(item.topic).slice(0, 64);
          const topicNorm = normalizeField(topic);
          if (
            topicNorm.startsWith("owner_rule") ||
            topicNorm === "system_prompt" ||
            topicNorm === "security_policy"
          ) {
            continue;
          }
          const problemSummary = trimMultilingualValue(item.problemSummary).slice(0, 140);
          const resolutionSteps = trimMultilingualValue(item.resolutionSteps).slice(0, 220);
          if (problemSummary.length < 3 || resolutionSteps.length < 3) continue;
          if (
            withoutSecrets(problemSummary) !== problemSummary ||
            withoutSecrets(resolutionSteps) !== resolutionSteps
          ) {
            continue;
          }
          if (
            !isValueGroundedInSource(problemSummary, corpusText) ||
            !isValueGroundedInSource(resolutionSteps, corpusText)
          ) {
            continue;
          }
          const text = `Procedural lesson (${topic || "workflow"}): when encountering ${problemSummary}, resolve by ${resolutionSteps}.`;
          if (detectMemoryPoisoning(text, [topic, problemSummary, resolutionSteps]).poisoned) {
            continue;
          }
          if (
            options.exclusionPolicy?.isMemoryExcluded({
              subject: "owner",
              field: "procedural_lesson",
              value: resolutionSteps,
              text,
              tags: ["sleep-time-lesson"],
            })
          ) {
            continue;
          }
          const fp = sha256Hex(
            `lesson|llm|${topic.toLowerCase()}|${problemSummary.toLowerCase()}|${resolutionSteps.toLowerCase()}`,
          );
          if (seenLessonFp.has(fp)) continue;
          seenLessonFp.add(fp);
          lessons.push({
            id: `lesson-${fp.slice(0, 12)}`,
            topic: topic || "troubleshooting",
            problemSummary,
            resolutionSteps,
            text,
            language: latestTurn.language,
            confidence: Math.max(0.5, Math.min(0.95, item.confidence ?? 0.82)),
            sourceTurnAt: latestTurn.at,
            sourcePassage: latestTurn.said,
            sourcePassageSha256: sha256Hex(latestTurn.said),
            fingerprint: fp,
            tags: ["learned", "sleep-time-lesson", "sleep-time-llm", `lang:${latestTurn.language}`],
          });
        }
      }
    } catch {
      // Fail safe: local LLM sleep-time errors never block deterministic dreaming.
    }
  }

  return { triples, lessons, skippedTaintedTurns, halted };
}
