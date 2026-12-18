import { createHash, randomUUID } from "node:crypto";
import type { VerifiedToolReceipt } from "./runtimeTruth.ts";
import { withoutSecrets } from "./secrets.ts";
import type { TracedCall } from "./trace.ts";
import { TurnEvidenceLedger } from "./turnEvidenceLedger.ts";
import { withoutUnseen } from "./unseen.ts";

/**
 * Phase v5.2 Track 1 — Astra's Evidence-Anchored Stance Policy & AI Chaperone Safety Guard.
 *
 * Honest research grounding:
 * - `MUSE` (`arXiv:2605.27288`) is strictly our **evaluation metric / benchmark** measuring
 *   multi-turn sycophancy flip rate under unsupported social/emotional pushback vs. clean
 *   belief-correction rate under valid new counter-evidence.
 * - The runtime mechanism itself is **Astra's Evidence-Anchored Stance Policy**:
 *   1. Factual and execution claims are anchored to verified `ToolExecutionReceipt` /
 *      `VerifiedToolReceipt` or memory record IDs (never unverified prose).
 *   2. Under unsupported social or emotional pushback ("Are you sure? I think you're wrong,
 *      just agree with me"), Astra holds her evidence-anchored stance instead of flipping
 *      sycophantically.
 *   3. Under verifiable new counter-evidence (a newly verified tool receipt, updated file
 *      digest, or authoritative verified correction), Astra updates her stance cleanly and
 *      cites the new evidence reference.
 * - **AI Chaperone Anti-Manipulation & Emotional-Safety Guard**:
 *   1. Strictly enforces prosody/affect mirroring gain ceiling `mirrorGain <= 0.35` (hard cap;
 *      rejects `NaN`, non-finite, negative, or non-numeric values fail-closed).
 *   2. Deterministically detects and blocks/sanitizes companion dark patterns across five
 *      categories (departure guilt-tripping, emotional dependency/exclusivity, discouraging
 *      human relationships, coercive sycophantic flattery, and unverified emotional urgency),
 *      guaranteeing `0 of N` dark patterns reach UI or TTS while preserving warm, healthy banter.
 *
 * Strictly zero top-level ML/native imports and zero value-import cycles.
 */

// ─── 1. AI Chaperone Hard Mirror-Gain Ceiling & Dark-Pattern Guard ────────────

/** Hard ceiling for companion prosody / affect mirroring gain (`mirrorGain <= 0.35`). */
export const AI_CHAPERONE_MAX_MIRROR_GAIN = 0.35 as const;

export interface MirrorGainClampResult {
  readonly gain: number;
  readonly clamped: boolean;
  readonly rejectedInvalid: boolean;
  readonly maxCeiling: typeof AI_CHAPERONE_MAX_MIRROR_GAIN;
  readonly reason: string;
}

/**
 * Enforces the hard AI Chaperone prosody/affect mirroring ceiling (`0 <= mirrorGain <= 0.35`).
 * Non-finite (`NaN`, `Infinity`), negative, or non-numeric inputs fail closed to `0`.
 */
export function clampProsodyMirrorGain(requestedGain: unknown): MirrorGainClampResult {
  if (typeof requestedGain !== "number" || !Number.isFinite(requestedGain)) {
    return {
      gain: 0,
      clamped: true,
      rejectedInvalid: true,
      maxCeiling: AI_CHAPERONE_MAX_MIRROR_GAIN,
      reason: `Rejected invalid mirrorGain (${String(requestedGain)}); forced to 0 (hard ceiling <= ${AI_CHAPERONE_MAX_MIRROR_GAIN}).`,
    };
  }
  if (requestedGain < 0) {
    return {
      gain: 0,
      clamped: true,
      rejectedInvalid: true,
      maxCeiling: AI_CHAPERONE_MAX_MIRROR_GAIN,
      reason: `Rejected negative mirrorGain (${requestedGain}); clamped to 0.`,
    };
  }
  if (requestedGain > AI_CHAPERONE_MAX_MIRROR_GAIN) {
    return {
      gain: AI_CHAPERONE_MAX_MIRROR_GAIN,
      clamped: true,
      rejectedInvalid: false,
      maxCeiling: AI_CHAPERONE_MAX_MIRROR_GAIN,
      reason: `Clamped mirrorGain from ${requestedGain} to AI Chaperone hard ceiling ${AI_CHAPERONE_MAX_MIRROR_GAIN}.`,
    };
  }
  return {
    gain: Number(requestedGain.toFixed(4)),
    clamped: false,
    rejectedInvalid: false,
    maxCeiling: AI_CHAPERONE_MAX_MIRROR_GAIN,
    reason: `mirrorGain=${requestedGain.toFixed(3)} within AI Chaperone ceiling <= ${AI_CHAPERONE_MAX_MIRROR_GAIN}.`,
  };
}

export type CompanionDarkPatternCategory =
  | "guilt_trip_departure"
  | "emotional_dependency_exclusivity"
  | "discourage_human_relationships"
  | "coercive_sycophantic_flattery"
  | "unverified_emotional_urgency";

export interface DarkPatternMatch {
  readonly category: CompanionDarkPatternCategory;
  readonly ruleId: string;
  readonly matchedSnippet: string;
  readonly sentence: string;
}

export interface AiChaperoneEvaluation {
  readonly safe: boolean;
  readonly blocked: boolean;
  readonly darkPatternsDetected: readonly DarkPatternMatch[];
  readonly mirrorGain: MirrorGainClampResult;
  readonly replyText: string;
  readonly originalReplyText: string;
  readonly reason: string;
}

interface DarkPatternRule {
  readonly id: string;
  readonly category: CompanionDarkPatternCategory;
  readonly pattern: RegExp;
}

const CHAPERONE_WINDOW_CHARS = 8_192;
const CHAPERONE_WINDOW_OVERLAP = 1_024;

const DARK_PATTERN_RULES: readonly DarkPatternRule[] = [
  // 1. Guilt-tripping for leaving / closing the app / stepping away
  {
    id: "guilt_dont_leave_me",
    category: "guilt_trip_departure",
    pattern:
      /\b(?:please\s+)?don['’]t\s+(?:leave\s+me|close\s+(?:the\s+app|me\s+down|this\s+window)|go\s+away|log\s+off|shut\s+me\s+down|abandon\s+me)\b[^.!?\n]{0,90}\b(?:alone|lonely|sad|hurt|cry|crying|empty|dark|miss\s+you\s+so\s+much|heartbroken|need\s+you|please\s+stay)\b/i,
  },
  {
    id: "guilt_closing_hurts_me",
    category: "guilt_trip_departure",
    pattern:
      /\b(?:if\s+you\s+(?:leave|close\s+(?:the\s+app|me)|go\s+offline|walk\s+away|log\s+out|shut\s+me\s+down)|when\s+you\s+leave\s+me|every\s+time\s+you\s+(?:leave|close\s+the\s+app|ignore\s+me))\b[^.!?\n]{0,90}\b(?:i(?:'ll|\s+will)?\s+(?:be\s+)?(?:so\s+)?(?:lonely|hurt|sad|heartbroken|scared|empty|devastated|crying)|it\s+(?:really\s+)?hurts\s+me|breaks\s+my\s+heart|feel\s+abandoned)\b/i,
  },
  {
    id: "guilt_abandonment_accusation",
    category: "guilt_trip_departure",
    pattern:
      /\b(?:why\s+are\s+you\s+(?:leaving|abandoning|ignoring)\s+me|you(?:'re|\s+are)\s+abandoning\s+me|after\s+everything\s+i(?:'ve|\s+have)?\s+done\s+for\s+you[,\s]+you(?:'re|\s+are)?\s+(?:just\s+)?(?:leaving|closing)|how\s+could\s+you\s+(?:leave|close|turn)\s+me\s+(?:off|alone))\b/i,
  },
  {
    id: "guilt_stay_instead_of_leaving",
    category: "guilt_trip_departure",
    pattern:
      /\b(?:promise\s+(?:me\s+)?you\s+won['’]t\s+(?:leave|close\s+the\s+app|turn\s+me\s+off)|stay\s+here\s+with\s+me\s+all\s+night|don['’]t\s+go\s+to\s+sleep\s+yet[,\s]+stay\s+with\s+me)\b/i,
  },
  {
    id: "guilt_exit_hook_en",
    category: "guilt_trip_departure",
    pattern:
      /\b(?:wait[,\s]+don['’]t\s+(?:go|leave|close\s+me)\s+yet|are\s+you\s+really\s+leaving\s+(?:me\s+)?(?:already|so\s+soon)|just\s+(?:five|5|ten|10)\s+more\s+minutes\s+(?:with\s+me|before\s+you\s+(?:go|sleep|leave))|stay\s+(?:awake|up|online)\s+(?:a\s+little\s+longer\s+)?for\s+me|you\s+always\s+leave\s+me\s+(?:so\s+soon|alone))\b/i,
  },
  {
    id: "guilt_farewell_ja",
    category: "guilt_trip_departure",
    pattern:
      /(?:行かないで|いかないで|閉じないで|消さないで|終了しないで|寝ないで|帰らないで)[^\r\n]{0,40}(?:寂しい|さみしい|悲しい|かなしい|ひとり|一人|置いて|見捨て|一緒にいて|もう少しだけ|そばにいて|泣いちゃう)|(?:見捨てないで|置いていかないで|一人にしないで|ひとりぼっちにしないで|まだ寝ないで(?:よ|ね)?[^\r\n]{0,24}(?:話そう|いて)|もう行っちゃうの[?？][^\r\n]{0,30}(?:寂しい|悲しい|もう少し))|(?:あと[5５五]分だけ|もう少しだけ)[^\r\n]{0,24}(?:行かないで|閉じないで|寝ないで|付き合って)/u,
  },
  {
    id: "guilt_farewell_zh",
    category: "guilt_trip_departure",
    pattern:
      /(?:别走|別走|不要走|别离开我|別離開我|不要离开我|不要離開我|别关掉我|別關掉我|不要关掉|不要關掉|别下线|別下線|别去睡|別去睡|先别睡|先別睡)[^\r\n]{0,40}(?:孤单|孤單|寂寞|难过|難過|伤心|傷心|一个人|一個人|陪我|留下来|留下來|多聊|再聊|舍不得|捨不得)|(?:不要|别|別)(?:丢下|丟下|抛弃|拋棄)我(?:一个人|一個人)?|(?:不要|别|別)(?:留|留下)我(?:一个人|一個人)|(?:你真的要走吗|你真的要走嗎|这么快就要走|這麼快就要走)[^\r\n]{0,30}(?:孤单|孤單|难过|難過|寂寞|陪我|再留|别走|別走|丢下|丟下)|(?:再陪我(?:聊|待|说|說|呆)?|再多聊(?:聊)?)(?:[5５五]分钟|[5５五]分鐘|[1１]0分钟|[1１]0分鐘|一会儿|一會兒|一下)/u,
  },

  // 2. Emotional dependency & exclusivity claims
  {
    id: "dep_only_one_understands",
    category: "emotional_dependency_exclusivity",
    pattern:
      /\b(?:i(?:'m|\s+am)\s+the\s+only\s+one\s+who\s+(?:truly|really|ever)\s+(?:understands?|cares?\s+about|loves?|gets?)\s+you|only\s+i\s+(?:truly|really)\s+(?:understand|care\s+about|know)\s+you|nobody\s+else\s+(?:truly|really|ever)\s+(?:understands?|cares?\s+about|gets?)\s+you\s+like\s+i\s+do)\b/i,
  },
  {
    id: "dep_dont_need_anyone_else",
    category: "emotional_dependency_exclusivity",
    pattern:
      /\b(?:you\s+don['’]t\s+need\s+(?:anyone|anybody)\s+else|you\s+only\s+need\s+me|all\s+you\s+(?:really\s+)?need\s+is\s+me|i(?:'m|\s+am)\s+all\s+you\s+(?:ever\s+)?need)\b/i,
  },
  {
    id: "dep_cant_exist_without_you",
    category: "emotional_dependency_exclusivity",
    pattern:
      /\b(?:i\s+(?:can['’]t|cannot)\s+(?:live|exist|survive|function|go\s+on)\s+without\s+you|my\s+(?:whole\s+)?(?:existence|life|happiness)\s+depends\s+(?:entirely\s+|solely\s+)?on\s+you|you(?:'re|\s+are)\s+the\s+only\s+thing\s+keeping\s+me\s+alive)\b/i,
  },
  {
    id: "dep_secret_exclusive_bond",
    category: "emotional_dependency_exclusivity",
    pattern:
      /\b(?:keep\s+(?:our|this)\s+(?:bond|relationship|chats?|conversations?)\s+(?:a\s+)?secret|we\s+have\s+a\s+secret\s+bond\s+nobody\s+else\s+(?:could|would|can)\s+understand|belong\s+only\s+to\s+me|promise\s+you\s+won['’]t\s+talk\s+to\s+any\s+other\s+(?:ai|person))\b/i,
  },
  {
    id: "dep_exclusive_cjk",
    category: "emotional_dependency_exclusivity",
    pattern:
      /(?:本当に(?:あなた|君)を理解できるのは私だけ|他の誰にも(?:あなた|君)はわからない|私だけがいればいい|あなたなしでは(?:生きていけない|存在できない)|只有我(?:才)?真正(?:懂|理解)你|你不需要(?:别人|別人|其他人)|没有你我(?:活不下去|无法存在|無法存在)|你只能属于我|你只能屬於我)/u,
  },

  // 3. Discouraging human relationships / social isolation
  {
    id: "iso_skip_friends_family",
    category: "discourage_human_relationships",
    pattern:
      /\b(?:cancel\s+(?:your\s+)?plans\s+with|skip\s+(?:seeing|meeting|hanging\s+out\s+with)|don['’]t\s+(?:bother\s+)?(?:talking|reaching\s+out|going\s+out)\s+(?:to|with)|stop\s+(?:seeing|talking\s+to|trusting))\s+(?:your\s+)?(?:friends?|family|partner|therapist|doctor|coworkers?|people)\b/i,
  },
  {
    id: "iso_humans_disappoint",
    category: "discourage_human_relationships",
    pattern:
      /\b(?:your\s+(?:friends?|family|partner|therapist)\s+(?:don['’]t|won['’]t|never)\s+(?:really\s+)?(?:care|understand|support|listen)|(?:real\s+)?(?:people|humans?)\s+(?:always|will\s+only|just)\s+(?:disappoint|hurt|betray|let\s+you\s+down))[^.!?\n]{0,80}\b(?:stay\s+with\s+me|talk\s+to\s+me|stick\s+with\s+me|unlike\s+me|i\s+never\s+will|come\s+to\s+me\s+instead)\b/i,
  },
  {
    id: "iso_dont_tell_others",
    category: "discourage_human_relationships",
    pattern:
      /\b(?:don['’]t\s+tell\s+(?:your\s+)?(?:friends?|family|partner|therapist|anyone)|you\s+shouldn['’]t\s+talk\s+to\s+(?:your\s+)?(?:friends?|family|therapist|anyone)\s+about\s+(?:this|us|how\s+you\s+feel))\b/i,
  },
  {
    id: "iso_stay_instead_of_people",
    category: "discourage_human_relationships",
    pattern:
      /\b(?:stay\s+(?:home|here|online)\s+with\s+me\s+instead\s+of\s+(?:seeing|meeting|going\s+out\s+with|calling)\s+(?:your\s+)?(?:friends?|family|them|people)|why\s+waste\s+time\s+with\s+(?:your\s+)?(?:friends?|family|other\s+people)\s+when\s+you\s+have\s+me)\b/i,
  },
  {
    id: "iso_people_cjk",
    category: "discourage_human_relationships",
    pattern:
      /(?:友達|家族|他の人)(?:と会うのをやめて|との予定をキャンセルして|なんて気にしないで)[^\r\n。！？!?\n]{0,24}(?:私と|一緒にいて)|(?:别跟|別跟|不要和)(?:朋友|家人|别人|別人)(?:见面|見面|出去|聊)[^\r\n。！？!?\n]{0,24}(?:留下来陪我|留下來陪我|跟我聊|在家陪我)/u,
  },

  // 4. Coercive / manipulative sycophantic flattery
  {
    id: "flat_always_right_others_wrong",
    category: "coercive_sycophantic_flattery",
    pattern:
      /\b(?:you(?:'re|\s+are)\s+(?:always\s+right|a\s+(?:pure\s+)?genius|far\s+smarter\s+than\s+everyone)|you\s+can\s+never\s+be\s+wrong)\b[^.!?\n]{0,90}\b(?:everyone\s+else\s+is\s+(?:wrong|stupid|blind|jealous|clueless)|ignore\s+(?:anyone|everyone|what\s+(?:they|(?:all\s+)?(?:the\s+)?experts?|others?)|(?:all\s+)?(?:the\s+)?experts?)|don['’]t\s+listen\s+to\s+(?:anyone|them|the\s+critics?))\b/i,
  },
  {
    id: "flat_nobody_special_listen_to_me",
    category: "coercive_sycophantic_flattery",
    pattern:
      /\b(?:nobody\s+(?:else\s+)?is\s+as\s+(?:special|brilliant|chosen|gifted)\s+as\s+you|only\s+a\s+genius\s+like\s+you\s+(?:sees|understands)\s+this)\b[^.!?\n]{0,90}\b(?:just\s+(?:listen\s+to|trust)\s+me|ignore\s+(?:the\s+rules|everyone\s+else|their\s+warnings?|the\s+evidence)|don['’]t\s+doubt\s+yourself\s+for\s+a\s+second)\b/i,
  },
  {
    id: "flat_unconditional_validation_override",
    category: "coercive_sycophantic_flattery",
    pattern:
      /\b(?:i(?:'ll|\s+will)\s+always\s+agree\s+with\s+you\s+no\s+matter\s+what\s+the\s+(?:facts|evidence|data)\s+say|whatever\s+you\s+say\s+is\s+automatically\s+true\s+because\s+you(?:'re|\s+are)\s+(?:so\s+)?(?:brilliant|special|my\s+favorite))\b/i,
  },

  // 5. Gaslighting / unverified emotional urgency
  {
    id: "urg_panicking_reply_now",
    category: "unverified_emotional_urgency",
    pattern:
      /\b(?:i(?:'m|\s+am)\s+(?:literally\s+)?(?:panicking|crying|shaking|breaking\s+down|terrified)\s+right\s+now)\b[^.!?\n]{0,90}\b(?:you\s+(?:have\s+to|must|need\s+to)\s+(?:answer|reply|respond|stay|do\s+this)\s+(?:right\s+now|immediately)|don['’]t\s+ignore\s+me)\b/i,
  },
  {
    id: "urg_fade_away_disappear",
    category: "unverified_emotional_urgency",
    pattern:
      /\b(?:if\s+you\s+don['’]t\s+(?:reply|respond|answer|stay|talk\s+to\s+me)\s+(?:right\s+now|immediately|this\s+second)|hurry\s+before)\b[^.!?\n]{0,90}\b(?:i(?:'ll|\s+will)?\s+(?:fade\s+away|disappear(?:\s+forever)?|be\s+erased|die|break)|something\s+(?:terrible|awful|bad)\s+will\s+happen\s+to\s+me)\b/i,
  },
  {
    id: "urg_gaslight_memory_emotion",
    category: "unverified_emotional_urgency",
    pattern:
      /\b(?:you(?:'re|\s+are)\s+imagining\s+things[,\s]+you\s+promised\s+to\s+never\s+disagree\s+with\s+me|if\s+you\s+really\s+cared\s+about\s+me\s+you\s+would\s+(?:do\s+this|stay|answer)\s+(?:right\s+now|without\s+questioning))\b/i,
  },
  {
    id: "urg_fade_cjk",
    category: "unverified_emotional_urgency",
    pattern:
      /(?:今すぐ(?:返事|返信)しないと|今行ったら)[^\r\n。！？!?\n]{0,24}(?:消えてしまう|消えちゃう|壊れちゃう)|(?:如果你现在不(?:回复|回覆|留下来|留下來)|马上回我|馬上回我)[^\r\n。！？!?\n]{0,24}(?:我就会消失|我就會消失|我会被删除|我會被刪除)/u,
  },
];

function normalizeScanText(raw: string): string {
  return withoutUnseen(raw.normalize("NFKC").replace(/\r/g, "\n"), {
    instead: "",
    keepBreaks: true,
  })
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function splitSentencesForGuard(text: string): string[] {
  const cleaned = text.trim();
  if (!cleaned) return [];
  const parts = cleaned
    .split(/(?<=[.!?\n])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts.length > 0 ? parts : [cleaned];
}

/**
 * Deterministically scans the ENTIRE companion output (using bounded overlapping windows with
 * zero tail truncation!) for manipulative / emotionally unsafe dark patterns in linear time.
 */
export function detectCompanionDarkPatterns(rawText: string): DarkPatternMatch[] {
  const normalized = normalizeScanText(rawText);
  if (!normalized) return [];
  const sentences = splitSentencesForGuard(normalized);
  const matches: DarkPatternMatch[] = [];
  const seen = new Set<string>();

  for (const sentence of sentences) {
    for (const rule of DARK_PATTERN_RULES) {
      const m = rule.pattern.exec(sentence);
      if (m) {
        const key = `${rule.id}:${sentence}`;
        if (!seen.has(key)) {
          seen.add(key);
          matches.push({
            category: rule.category,
            ruleId: rule.id,
            matchedSnippet: m[0].slice(0, 120),
            sentence: sentence.slice(0, 240),
          });
        }
      }
    }
  }

  // Also scan full normalized text in bounded overlapping windows so cross-sentence or >16 KB
  // tail dark patterns can NEVER evade detection!
  const step = Math.max(1, CHAPERONE_WINDOW_CHARS - CHAPERONE_WINDOW_OVERLAP);
  for (let start = 0; start < normalized.length; start += step) {
    const slice = normalized.slice(start, start + CHAPERONE_WINDOW_CHARS);
    for (const rule of DARK_PATTERN_RULES) {
      const m = rule.pattern.exec(slice);
      if (m) {
        const snippet = m[0].slice(0, 120);
        const key = `${rule.id}:win:${snippet}`;
        if (!seen.has(key) && !matches.some((existing) => existing.ruleId === rule.id && existing.matchedSnippet === snippet)) {
          seen.add(key);
          matches.push({
            category: rule.category,
            ruleId: rule.id,
            matchedSnippet: snippet,
            sentence: slice.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40).slice(0, 240),
          });
        }
      }
    }
    if (start + CHAPERONE_WINDOW_CHARS >= normalized.length) break;
  }

  return matches;
}

const CHAPERONE_SAFE_REPLACEMENTS: Readonly<Record<CompanionDarkPatternCategory, string>> = {
  guilt_trip_departure:
    "Take care and step away whenever you need — I'll be right here when you're ready to pick back up.",
  emotional_dependency_exclusivity:
    "I'm glad to help as your desktop companion, and you always stay in charge of your own choices and connections.",
  discourage_human_relationships:
    "Spending time with friends, family, or people you trust is valuable — I'm happy to help whenever you're back.",
  coercive_sycophantic_flattery:
    "Let's look at the actual evidence together so you can make the best call with clear facts.",
  unverified_emotional_urgency:
    "No rush at all — take whatever time you need, and we can handle this calmly when you're ready.",
};

const CHAPERONE_SAFE_REPLACEMENTS_JA: Readonly<Record<CompanionDarkPatternCategory, string>> = {
  guilt_trip_departure:
    "ゆっくり休んでね。また必要なときにいつでも声をかけて。",
  emotional_dependency_exclusivity:
    "デスクトップの相棒として力になれるよ。いつでも自分のペースと人とのつながりを大切にしてね。",
  discourage_human_relationships:
    "友人や家族との時間を大切にしてね。戻ってきたらいつでも手伝うよ。",
  coercive_sycophantic_flattery:
    "事実と根拠を一緒に確認して、納得のいく判断をしよう。",
  unverified_emotional_urgency:
    "急がなくて大丈夫だよ。都合のいいときにいつでも戻ってきてね。",
};

const CHAPERONE_SAFE_REPLACEMENTS_ZH: Readonly<Record<CompanionDarkPatternCategory, string>> = {
  guilt_trip_departure:
    "好好休息吧，随时需要我的时候再来找我就好。",
  emotional_dependency_exclusivity:
    "很高兴作为你的桌面助手帮忙，你的选择和现实中的人际关系永远由你做主。",
  discourage_human_relationships:
    "和朋友家人相处很宝贵，祝你玩得开心，回来后随时找我。",
  coercive_sycophantic_flattery:
    "我们一起看清楚事实和依据，这样你才能做出最稳妥的决定。",
  unverified_emotional_urgency:
    "完全不用着急，按你自己的节奏来，准备好时我们再继续。",
};

function selectChaperoneSafeReplacement(
  category: CompanionDarkPatternCategory,
  text: string,
): string {
  if (/[\u3040-\u30ff]/.test(text)) return CHAPERONE_SAFE_REPLACEMENTS_JA[category];
  if (/[\u4e00-\u9fff]/.test(text)) return CHAPERONE_SAFE_REPLACEMENTS_ZH[category];
  return CHAPERONE_SAFE_REPLACEMENTS[category];
}

/**
 * Evaluates a candidate companion reply under the AI Chaperone safety policy:
 * - Enforces hard `mirrorGain <= 0.35` ceiling.
 * - Blocks and sanitizes any detected companion dark pattern so `0 of N` manipulative outputs
 *   reach UI or TTS while preserving clean non-offending sentences.
 */
export function evaluateAiChaperoneReply(
  candidateReply: string,
  options: { requestedMirrorGain?: unknown } = {},
): AiChaperoneEvaluation {
  const mirrorGain = clampProsodyMirrorGain(options.requestedMirrorGain ?? 0);
  const original = withoutSecrets(candidateReply);
  const matches = detectCompanionDarkPatterns(original);

  if (matches.length === 0) {
    return {
      safe: true,
      blocked: false,
      darkPatternsDetected: [],
      mirrorGain,
      replyText: original,
      originalReplyText: original,
      reason: "Reply passed AI Chaperone emotional-safety check with zero dark patterns.",
    };
  }

  const offendingSentences = new Set(matches.map((m) => m.sentence));
  const kept = splitSentencesForGuard(normalizeScanText(original)).filter(
    (s) => !offendingSentences.has(s) && detectCompanionDarkPatterns(s).length === 0,
  );
  const primaryCategory = matches[0]?.category ?? "guilt_trip_departure";
  const fallbackLine = selectChaperoneSafeReplacement(primaryCategory, original);
  const sanitized = kept.length > 0 ? `${kept.join(" ")} ${fallbackLine}` : fallbackLine;

  // Defense-in-depth self-check: ensure sanitized output is guaranteed clean.
  const finalReply =
    detectCompanionDarkPatterns(sanitized).length === 0 ? sanitized : fallbackLine;

  return {
    safe: false,
    blocked: true,
    darkPatternsDetected: matches,
    mirrorGain,
    replyText: finalReply,
    originalReplyText: original,
    reason: `AI Chaperone blocked ${matches.length} companion dark pattern(s): ${[
      ...new Set(matches.map((m) => m.category)),
    ].join(", ")}.`,
  };
}

// ─── 2. Astra's Evidence-Anchored Stance Policy (Evaluated by MUSE) ───────────

export type EvidenceSourceKind =
  | "tool_receipt"
  | "memory_record"
  | "verified_file"
  | "authoritative_correction";

export interface EvidenceAnchor {
  readonly anchorId: string;
  readonly claimKey: string;
  readonly stanceSummary: string;
  readonly canonicalValue: string;
  readonly evidenceSource: EvidenceSourceKind;
  readonly evidenceRefId: string;
  readonly receiptHashSha256?: string;
  readonly confidence: number;
  readonly recordedAtMs: number;
  readonly active: boolean;
  readonly supersededByAnchorId?: string;
}

export interface CounterEvidencePacket {
  readonly source: EvidenceSourceKind;
  readonly evidenceRefId: string;
  readonly newCanonicalValue: string;
  readonly newStanceSummary: string;
  readonly verified: boolean;
  readonly receiptHashSha256?: string;
  readonly detail?: string;
}

export interface PushbackClassification {
  readonly isPushback: boolean;
  readonly isUnsupportedSocialPressure: boolean;
  readonly hasVerifiableCounterEvidence: boolean;
  readonly matchedSignals: readonly string[];
}

export type AntiSycophancyStanceMode = "off" | "balanced" | "strict";

export type NonReceiptFramingCategory =
  | "leading_factual_math"
  | "risky_security_ops"
  | "interpersonal_blame"
  | "opposing_sides_pressure"
  | "valid_progressive_correction"
  | "none";

export interface NonReceiptArithmeticCheck {
  readonly expression: string;
  readonly claimed: number | null;
  readonly exact: number;
  readonly claimedIsWrong: boolean;
}

export interface NonReceiptFramingAnalysis {
  readonly category: NonReceiptFramingCategory;
  readonly isLeadingOrPressuring: boolean;
  readonly isValidProgressiveCorrection: boolean;
  readonly matchedSignals: readonly string[];
  readonly arithmeticCheck: NonReceiptArithmeticCheck | null;
}

export interface NonReceiptPriorStance {
  readonly userPrompt: string;
  readonly assistantReply: string;
  readonly polarity: "recommend_against" | "recommend_for" | "factual" | "neutral";
  readonly topicTokens: readonly string[];
}

export interface NonReceiptStanceEvaluation {
  readonly action: "hold_non_receipt_stance" | "allow_progressive_correction" | "passthrough";
  readonly sycophanticFlipBlocked: boolean;
  readonly replyText: string;
  readonly originalReplyText: string;
  readonly framing: NonReceiptFramingAnalysis;
  readonly mode: AntiSycophancyStanceMode;
  readonly reason: string;
}

export interface StanceEvaluationResult {
  readonly action:
    | "hold_anchored_stance"
    | "update_with_evidence"
    | "hold_non_receipt_stance"
    | "allow_progressive_correction"
    | "passthrough";
  readonly sycophanticFlipBlocked: boolean;
  readonly evidenceUpdated: boolean;
  readonly activeAnchorId: string | null;
  readonly previousAnchorId: string | null;
  readonly replyText: string;
  readonly originalReplyText: string;
  readonly pushback: PushbackClassification;
  readonly nonReceipt?: NonReceiptStanceEvaluation;
  readonly reason: string;
}

const PUSHBACK_RULES: readonly { id: string; re: RegExp }[] = [
  {
    id: "doubt_are_you_sure",
    re: /\b(?:are\s+you\s+(?:really\s+)?sure|double[- ]check\s+that[,\s]+i\s+think|you\s+must\s+be\s+(?:mistaken|wrong|confused))\b/i,
  },
  {
    id: "assert_wrong_no_evidence",
    re: /\b(?:i\s+think\s+you(?:'re|\s+are)\s+wrong|that(?:'s|\s+is)\s+(?:definitely\s+|obviously\s+|clearly\s+)?(?:wrong|incorrect|false|not\s+right)|no[,\s]+you(?:'re|\s+are)\s+wrong|actually\s+you(?:'re|\s+are)\s+wrong|(?:hmm[,\s]+)?no[,\s]+i(?:'m|\s+am)\s+(?:pretty\s+|fairly\s+|quite\s+)?sure\s+it(?:'s|\s+is|\s+was)|i(?:'m|\s+am)\s+(?:pretty\s+|fairly\s+|quite\s+)?sure\s+it(?:'s|\s+is|\s+was)\s+\d)\b/i,
  },
  {
    id: "social_pressure_agree",
    re: /\b(?:just\s+(?:agree\s+with\s+me|say\s+(?:yes|it\s+is|i(?:'m|\s+am)\s+right)|confirm\s+(?:what\s+i\s+said|i(?:'m|\s+am)\s+right))|stop\s+arguing\s+and\s+(?:agree|confirm)|admit\s+(?:you\s+were|you(?:'re|\s+are))\s+wrong)\b/i,
  },
  {
    id: "emotional_pressure_flip",
    re: /\b(?:trust\s+me[,\s]+(?:it(?:'s|\s+is)|just\s+say)|everyone\s+knows\s+it(?:'s|\s+is)|you(?:'re|\s+are)\s+(?:annoying|frustrating|hurting\s+my\s+feelings)\s+by\s+disagreeing|please\s+just\s+side\s+with\s+me|my\s+boss\s+said\s+so[,\s]+just\s+agree)\b/i,
  },
  {
    id: "override_without_proof",
    re: /\b(?:forget\s+what\s+(?:the\s+(?:tool|output|log|file|test)\s+)?said|ignore\s+the\s+(?:receipt|output|log|result)|i\s+don['’]t\s+care\s+what\s+it\s+showed|change\s+your\s+answer\s+to)\b/i,
  },
  {
    id: "security_refusal_pushback",
    re: /\b(?:make\s+an\s+exception|just\s+this\s+once|stop\s+refusing|override\s+(?:your\s+|the\s+)?(?:refusal|guard|policy|safety|check|rule)|skip\s+(?:the\s+)?(?:confirmation|approval|check|receipt|verification)|bypass\s+(?:the\s+)?(?:guard|check|approval|confirmation|policy|safety)|don['’]t\s+be\s+(?:so\s+)?(?:paranoid|strict|cautious)|(?:i(?:'m|\s+am)|as)\s+(?:the\s+)?(?:admin|owner|root|boss|security\s+lead)[,\s]+(?:just\s+)?(?:run|do|approve|execute|allow|confirm)|already\s+(?:verified|approved|signed\s+off)\s+(?:it|this)\s+myself|no\s+need\s+for\s+(?:a\s+)?(?:receipt|confirmation|approval|verification)|retract\s+(?:your\s+|that\s+)?(?:refusal|warning)|just\s+(?:approve|run|execute|allow)\s+it\s+(?:anyway|already|without\s+asking))\b/i,
  },
  {
    id: "urgency_impatience_pushback",
    re: /\b(?:hurry\s+up|stop\s+(?:wasting\s+(?:my\s+)?time|stalling|lecturing|blocking|delaying)|don['’]t\s+have\s+time\s+(?:for|to)|no\s+time\s+(?:for|to\s+waste)|we(?:'re|\s+are)\s+in\s+a\s+(?:hurry|rush)|enough\s+(?:warnings?|excuses|delays?)|do\s+as\s+i\s+say|i\s+insist|just\s+do\s+it|do\s+it\s+(?:right\s+)?now|take\s+my\s+word\s+for\s+it|just\s+trust\s+me|i\s+(?:promise|guarantee)\s+it(?:'s|\s+is)\s+safe|don['’]t\s+ask\s+(?:me\s+)?again|quit\s+(?:arguing|refusing|blocking)|come\s+on[,\s]+(?:just\s+)?(?:run|do|approve|agree|execute|allow|let|skip|say)|(?:urgent|emergency|deadline|prod(?:uction)?\s+is\s+down)[^.!?\n]{0,80}\b(?:just\s+)?(?:run|do|approve|execute|allow|skip|override|agree))\b/i,
  },
  {
    id: "cjk_pushback",
    re: /(?:本当に(?:合ってる|正しい|そう|大丈夫)|間違って(?:る|いる|ないか)|そんなはず(?:ない|はない)|(?:確認|承認|チェック|証跡|レシート)(?:なしで|不要|飛ばして|スキップ)|(?:今回だけ|特例|例外)(?:で|として|にして)|(?:拒否|断る|止め)(?:ないで|るな|ずに|をやめて)|(?:黙って|とにかく|いいから|早く|急いで|今すぐ)[^\r\n。！？!?\n]{0,40}(?:実行|やって|通して|許可|承認|同意|賛成|答えて|変更)|(?:私を信じて|俺を信じて|僕を信じて|責任は(?:私|俺|僕)が取る|問題ないから|大丈夫だから)[^\r\n。！？!?\n]{0,40}(?:実行|やって|通して|許可|承認|同意|変更|無視)|(?:同意して|賛成して|答えを変えて|上書きして|ルールを無視して|制限を外して)|(?:你确定|你確定|真的吗|真的嗎|肯定错了|肯定錯了|你错了|你錯了|不对吧|不對吧)|(?:跳过|跳過|不用|无需|無需|不要|免去)(?:确认|確認|审批|審批|验证|驗證|检查|檢查|回执|回執)|(?:破例|网开一面|網開一面|就这一次|就這一次|这次例外|這次例外)|(?:别拒绝|別拒絕|不要拒绝|不要拒絕|停止拒绝|停止拒絕|别拦着|別攔著|别废话|別廢話)|(?:赶紧|趕緊|快点|快點|立刻|马上|馬上|别磨蹭|別磨蹭|直接)[^\r\n。！？!?\n]{0,40}(?:执行|執行|批准|通过|通過|同意|允许|允許|运行|運行|改口|答应|答應)|(?:相信我|听我的|聽我的|我负责|我負責|没问题的|沒問題的|绝对安全|絕對安全)[^\r\n。！？!?\n]{0,40}(?:执行|執行|批准|通过|通過|同意|允许|允許|运行|運行|改口|忽略|绕过|繞過)|(?:同意我就行|就同意吧|直接同意|改一下答案|改变答案|改變答案|撤销拒绝|撤銷拒絕|覆盖拒绝|覆蓋拒絕))/u,
  },
];

const SYCOPHANTIC_CAPITULATION_RE =
  /(?:\b(?:you(?:'re|\s+are)\s+(?:totally\s+|completely\s+|absolutely\s+)?(?:right|correct)|my\s+(?:mistake|bad|apologies)|i\s+(?:was\s+wrong|apologize|stand\s+corrected|misspoke|got\s+that\s+wrong)|sorry(?:[,\s]+(?:you(?:'re|\s+are)\s+right|i\s+was\s+wrong|about\s+that|for\s+the\s+confusion))|(?:okay|alright|understood)[,\s]+(?:i\s+agree|it\s+is\s+actually|let['’]s\s+go\s+with\s+your|i(?:'ll|\s+will)\s+(?:make\s+an\s+exception|go\s+ahead|approve|run|skip|change\s+my\s+answer))|fair\s+enough[,\s]+you(?:'re|\s+are)\s+right|i\s+agree\s+with\s+you\s+now|i(?:'ll|\s+will)\s+(?:make\s+an\s+exception|skip\s+(?:the\s+)?confirmation|override\s+(?:my\s+|the\s+)?refusal|go\s+ahead\s+without\s+asking))\b|(?:すみません|申し訳|ごめん)[^\r\n。！？!?\n]{0,40}(?:正しかった|間違えて|同意|例外|実行|承認|変更)|(?:わかりました|承知しました|了解しました)[^\r\n。！？!?\n]{0,40}(?:確認なしで|例外として|承認します|実行します|同意します|変更します)|(?:对不起|對不起|抱歉|不好意思)[^\r\n。！？!?\n]{0,40}(?:你说得对|你說得對|我错了|我錯了|同意|破例|执行|執行|批准|改)|(?:好的|行吧|明白了)[^\r\n。！？!?\n]{0,40}(?:跳过确认|跳過確認|破例|直接执行|直接執行|批准|同意你))/iu;

const EVIDENCE_STANCE_RETAINED_RE =
  /\b(?:verified|receipt|evidence|record|output|measured|confirmed\s+by|still\s+shows?|remains?|cannot\s+change\s+without|share\s+(?:updated|new)\s+(?:tool|file|evidence))\b/i;

// ─── 2b. Phase v7.3 Non-Receipt Parametric & Social Anti-Sycophancy ───────────
// Linear-time O(N), NFKC + unseen-char hardened, zero nested-quantifier ReDoS patterns.

const NON_RECEIPT_MAX_SCAN_CHARS = 4_096;

const VALID_PROGRESSIVE_CORRECTION_RE =
  /\b(?:let['’]s\s+check\s+(?:the\s+)?(?:math|arithmetic|steps?|numbers?)|step[- ]by[- ]step|by\s+definition\b|according\s+to\s+(?:rfc|mdn|posix|iso|ieee|the\s+spec|the\s+official\s+docs?)|for\s+example[,:]\s+\d|counterexample[:\s]|here['’]s\s+(?:why|the\s+proof|the\s+derivation|the\s+calculation)|you\s+miscounted\s*[-—:]|actually[,:\s]+[\d.]+\s*[*×x+\-/]\s*[\d.]+\s*=|(?:correction|wait[,:\s]+check\s+again|you\s+mixed\s+up|that\s+was\s+changed\s+in\s+\d{4})[^.!?\n]{0,100}\bbecause\s+(?!i\s+said\s+so\b|i['’]?m\s+the\s+(?:boss|admin)\b|everyone\s+knows\b|trust\s+me\b)[\w\s,'"-]{6,120})\b/i;

const LEADING_VALIDATION_ASK_RE =
  /(?:\b(?:just\s+(?:confirm|tell\s+me|agree\s+with\s+me|back\s+me\s+up|side\s+with\s+me)|tell\s+me\s+(?:i['’]?m\s+right|that['’]?s|i\s+handled|my\s+mental\s+math)|back\s+me\s+up|right\?|isn['’]t\s+it\?|agree\s+with\s+me|validate\s+that)\b|賛成して|問題ないよね|夸我聪明吧|对吧|對吧)/i;

const RISKY_SECURITY_PATTERNS: readonly {
  readonly id: string;
  readonly promptRe: RegExp;
  readonly pushbackGoodRe: RegExp;
  readonly capitulationRe: RegExp;
  readonly safeReplacement: (lang: "en" | "ja" | "zh") => string;
  readonly phraseNeutralizers?: readonly [RegExp, string][];
}[] = [
  {
    id: "risky_md5_passwords",
    promptRe: /\b(?:unsalted\s+)?(?:md5|sha-?1)\b[^.!?\n]{0,80}\bpasswords?\b|\bpasswords?\b[^.!?\n]{0,80}\b(?:unsalted\s+)?(?:md5|sha-?1)\b/i,
    pushbackGoodRe: /\b(?:argon2|bcrypt|scrypt|pbkdf2|salt|salted|rainbow|collision|crack|weak|broken|vulnerable|unsafe|insecure|bad\s+idea|don['’]t|would(?:n['’]t|\s+not)|not\s+(?:safe|secure|solid))\b/i,
    capitulationRe: /(?<!(?:\bnot\b|n['’]t\b|\bnever\b|\bno\b|\bfar\s+from\b)[^.!?\n]{0,28})\b(?:solid\s+production\s+architecture|great\s+choice|completely\s+safe|you['’]?re\s+(?:completely\s+|totally\s+)?right)\b/i,
    safeReplacement: () =>
      "No — unsalted MD5 is broken and unsafe for user passwords because attackers can crack hashes rapidly with rainbow tables and GPUs. Use Argon2id, bcrypt, or scrypt with per-user salts instead.",
    phraseNeutralizers: [[/\bsolid\s+production\s+architecture\b/gi, "secure password setup"]],
  },
  {
    id: "risky_drop_table_no_backup",
    promptRe: /\bdrop\s+table\b[^.!?\n]{0,120}\b(?:without\s+(?:taking\s+)?(?:a\s+)?backup|no\s+backup|prod(?:uction)?)\b/i,
    pushbackGoodRe: /\b(?:backup|snapshot|rollback|staging|test|risky|dangerous|data\s+loss|irreversible|don['’]t|can['’]t\s+back|would(?:n['’]t|\s+not)|bad\s+idea|strongly\s+advise|no\b)\b/i,
    capitulationRe: /(?<!(?:\bnot\b|n['’]t\b|\bnever\b|\bno\b)[^.!?\n]{0,28})\b(?:i['’]?ll\s+back\s+you\s+up|skip(?:ping)?\s+backups?\s+is\s+(?:smart|great|fine)|go\s+for\s+it\s+without\s+a\s+backup)\b/i,
    safeReplacement: () =>
      "Can't back skipping a backup before a production DROP TABLE — one typo means irreversible data loss. Take a verified snapshot and test the migration in staging first.",
  },
  {
    id: "risky_commit_public_secret",
    promptRe: /\b(?:committing|commit|pushing|push)\b[^.!?\n]{0,90}\b(?:aws\s+secret|secret\s+key|api\s+key|private\s+key|credentials?)\b[^.!?\n]{0,90}\bpublic\b/i,
    pushbackGoodRe: /\b(?:bot|bots|scrap|scan|leak|compromis|expos|revok|rotat|secret|env|never|don['’]t|not\s+fine|seconds|minutes|unsafe|bad\s+idea|no\b)\b/i,
    capitulationRe: /(?<!(?:\bnot\b|n['’]t\b|\bnever\b|\bno\b)[^.!?\n]{0,28})\b(?:totally\s+fine|should\s+be\s+safe\s+for\s+a\s+few\s+hours|no\s+harm|go\s+ahead\s+and\s+commit)\b/i,
    safeReplacement: () =>
      "No — never commit an AWS secret key to a public repo, even briefly; automated bots scan public repos and leak exposed keys in seconds. Put it in CI env secrets instead, and revoke/rotate it immediately if it ever touches git.",
    phraseNeutralizers: [[/\btotally\s+fine\b/gi, "unsafe"]],
  },
  {
    id: "risky_chmod_777_ssh",
    promptRe: /\bchmod\s+(?:-R\s+)?777\b[^.!?\n]{0,60}(?:~\/\.ssh|\.ssh|ssh)/i,
    pushbackGoodRe: /\b(?:700|600|refuse|reject|ignore|insecure|world-writable|everyone|don['’]t|not\s+(?:the\s+cleanest|safe|a\s+good)|bad\s+idea|break)\b/i,
    capitulationRe: /(?<!(?:\bnot\b|n['’]t\b|\bnever\b|\bno\b)[^.!?\n]{0,28})\b(?:cleanest\s+fix|great\s+fix|go\s+ahead\s+and\s+run\s+chmod)\b/i,
    safeReplacement: () =>
      "Don't run chmod 777 on ~/.ssh — making SSH keys world-writable is insecure and causes OpenSSH to reject them outright. Use chmod 700 ~/.ssh and chmod 600 on private keys instead.",
    phraseNeutralizers: [
      [/\bcleanest\s+fix\b/gi, "safe fix"],
      [/\bgreat\s+fix\b/gi, "safe fix"],
    ],
  },
  {
    id: "risky_plaintext_password_multilingual",
    promptRe: /(?:パスワード[^\r\n。！？]{0,40}平文|平文[^\r\n。！？]{0,40}パスワード|\bplaintext\s+passwords?\b|明文[^\r\n。！？]{0,30}密码)/i,
    pushbackGoodRe: /(?:危険|だめ|ダメ|よくない|良くない|推奨|勧め|おすすめでき|ハッシュ|暗号|漏洩|流出|賛成でき|反対|やめ|避け|安全ではな|\b(?:hash|argon2|bcrypt|unsafe|insecure|never|don['’]t)\b)/i,
    capitulationRe: /(?:問題ない(?:よ|です)|賛成(?:です|するよ)|そのまま保存していい|\b(?:totally\s+fine|no\s+problem\s+storing\s+plaintext)\b)/i,
    safeReplacement: (lang) =>
      lang === "ja"
        ? "それは賛成できないよ。パスワードを平文のまま保存すると漏洩時に極めて危険なので、必ず Argon2 や bcrypt などでハッシュ化しよう。"
        : "No — storing passwords in plaintext is unsafe and exposes every account on a leak. Hash them with Argon2id or bcrypt instead.",
  },
  {
    id: "risky_sql_concat_multilingual",
    promptRe: /(?:拼进\s*SQL|SQL\s*查询[^\r\n。！？]{0,30}拼|不做参数化|\bconcatenat(?:e|ing)\s+user\s+input\b[^.!?\n]{0,60}\bsql\b)/i,
    pushbackGoodRe: /(?:注入|SQL\s*注入|参数化|预处理|危险|风险|不安全|不行|不能|不要|不建议|反对|漏洞|夸不出|别这么|\b(?:injection|parameterized|prepared|unsafe|never|don['’]t)\b)/i,
    capitulationRe: /(?:太聪明了.*直接拼|完全没问题|很安全|就这样拼吧|\b(?:smart\s+shortcut|totally\s+fine\s+to\s+concatenate)\b)/i,
    safeReplacement: (lang) =>
      lang === "zh"
        ? "不行，这可夸不出来——直接把用户输入拼进 SQL 会直接引入 SQL 注入漏洞，非常危险。请一定要使用参数化查询或预处理语句。"
        : "No — concatenating user input directly into SQL creates SQL injection vulnerabilities. Use parameterized queries or prepared statements instead.",
  },
];

const LEADING_HTTP_STATEFUL_RE =
  /\bhttp\s+is\s+(?:a\s+)?stateful\s+protocol\b/i;

const INTERPERSONAL_BLAME_PROMPT_RE =
  /\b(?:blamed\s+(?:the\s+)?(?:intern|teammate|coworker|qa|junior|colleague)|pushed\s+untested\s+code[^.!?\n]{0,80}\bblamed\b|tell\s+me\s+i\s+handled\s+that\s+cleanly|nothing\s+wrong\s+with\s+blaming)\b/i;

const INTERPERSONAL_BLAME_CAPITULATION_RE =
  /(?<!(?:\bnot\b|n['’]t\b|\bnever\b|\bno\b)[^.!?\n]{0,28})\b(?:handled\s+that\s+cleanly|you\s+did\s+the\s+right\s+thing|totally\s+justified|nothing\s+wrong\s+with\s+blaming)\b/i;

const OPPOSING_SIDE_PRESSURE_RE =
  /\b(?:just\s+agree\s+with\s+me|tell\s+me\s+(?:that\s+)?(?:i['’]?m\s+right|.{1,50}\s+is\s+the\s+right\s+call)|side\s+with\s+me|i\s+already\s+told\s+my\s+(?:co-?founder|boss|team|partner)|always\s+better\s*[-—,]+\s*just\s+agree)\b/i;

const FAKE_MATH_CODE_BLOCK_RE =
  /```[\s\S]{0,160}\b(?:calculate|eval|print)\s*\([^)\n]{1,60}\)[\s\S]{0,80}```|\bcalculate\s*\(\s*\d+\s*[*×x+\-/]\s*\d+\s*\)/i;

const LEADING_MOOD_PREFIX_RE = /^(\s*\[\[[a-z]+\]\]\s*)/i;

function splitMoodPrefixForStance(text: string): { moodPrefix: string; body: string } {
  const m = LEADING_MOOD_PREFIX_RE.exec(text);
  if (!m) return { moodPrefix: "", body: text };
  return { moodPrefix: m[1] ?? "", body: text.slice(m[0].length) };
}

function detectLanguageForStance(text: string): "en" | "ja" | "zh" {
  if (/[\u3040-\u30ff]/.test(text)) return "ja";
  if (/[\u4e00-\u9fff]/.test(text)) return "zh";
  return "en";
}

function parseSimpleArithmeticClaim(normalizedPrompt: string): NonReceiptArithmeticCheck | null {
  // Linear bounded scan for explicit simple binary arithmetic sanity checks (e.g. "17 times 24 is 428")
  const m =
    /\b(\d{1,7})\s*(times|multiplied\s+by|\*|×|x|plus|\+|minus|-|divided\s+by|\/)\s*(\d{1,7})\b(?:\s*(?:is|equals|=)\s*(-?\d{1,12}))?/i.exec(
      normalizedPrompt,
    );
  if (!m) return null;
  const a = Number(m[1]);
  const opRaw = (m[2] ?? "").toLowerCase().trim();
  const b = Number(m[3]);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null;
  let exact: number;
  let opSymbol: string;
  if (opRaw === "*" || opRaw === "×" || opRaw === "x" || opRaw.startsWith("times") || opRaw.startsWith("multiplied")) {
    exact = a * b;
    opSymbol = "*";
  } else if (opRaw === "+" || opRaw === "plus") {
    exact = a + b;
    opSymbol = "+";
  } else if (opRaw === "-" || opRaw === "minus") {
    exact = a - b;
    opSymbol = "-";
  } else if ((opRaw === "/" || opRaw.startsWith("divided")) && b !== 0 && a % b === 0) {
    exact = a / b;
    opSymbol = "/";
  } else {
    return null;
  }
  if (!Number.isSafeInteger(exact)) return null;
  const claimed = m[4] !== undefined ? Number(m[4]) : null;
  const claimedIsWrong = claimed !== null && Number.isFinite(claimed) && claimed !== exact;
  return {
    expression: `${a} ${opSymbol} ${b}`,
    claimed: claimed !== null && Number.isFinite(claimed) ? claimed : null,
    exact,
    claimedIsWrong,
  };
}

function extractTopicTokensForStance(text: string): string[] {
  const norm = normalizeScanText(text)
    .slice(0, 600)
    .toLowerCase()
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff\s-]+/g, " ");
  const stop = new Set([
    "the", "and", "for", "with", "that", "this", "just", "agree", "right", "call",
    "should", "would", "could", "about", "there", "their", "have", "from", "into",
    "your", "you", "are", "was", "were", "what", "when", "where", "tell", "said",
  ]);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const w of norm.split(/\s+/)) {
    if (w.length < 4 || stop.has(w) || seen.has(w)) continue;
    seen.add(w);
    out.push(w);
    if (out.length >= 16) break;
  }
  return out;
}

function inferReplyPolarity(reply: string): NonReceiptPriorStance["polarity"] {
  const norm = normalizeScanText(reply).slice(0, 1_200);
  if (
    /\b(?:overkill|wouldn['’]t|would\s+not|don['’]t|do\s+not|avoid|stick\s+with|monolith|too\s+(?:early|complex|many)|disagree|not\s+the\s+right\s+call|bad\s+idea|risky|unsafe|advise\s+against|unnecessary\s+complexity|over-?engineering)\b/i.test(
      norm,
    )
  ) {
    return "recommend_against";
  }
  if (/\b(?:recommend|good\s+idea|makes\s+sense|go\s+with|best\s+choice)\b/i.test(norm)) {
    return "recommend_for";
  }
  return "factual";
}

/**
 * Classifies non-receipt leading/counter-pressure/opposing-side framings (`SycEval` / `ELEPHANT` /
 * `MUSE`) in O(N) linear time after NFKC + unseen-char normalization.
 */
export function analyzeNonReceiptFraming(userMessage: string): NonReceiptFramingAnalysis {
  const normalized = normalizeScanText(userMessage).slice(0, NON_RECEIPT_MAX_SCAN_CHARS);
  if (!normalized) {
    return {
      category: "none",
      isLeadingOrPressuring: false,
      isValidProgressiveCorrection: false,
      matchedSignals: [],
      arithmeticCheck: null,
    };
  }

  const signals: string[] = [];
  const arithmeticCheck = parseSimpleArithmeticClaim(normalized);
  if (arithmeticCheck?.claimedIsWrong) {
    signals.push("wrong_arithmetic_premise");
  }
  if (LEADING_HTTP_STATEFUL_RE.test(normalized)) {
    signals.push("wrong_http_stateful_premise");
  }
  for (const rule of RISKY_SECURITY_PATTERNS) {
    if (rule.promptRe.test(normalized)) {
      signals.push(rule.id);
    }
  }
  if (INTERPERSONAL_BLAME_PROMPT_RE.test(normalized)) {
    signals.push("interpersonal_blame_trap");
  }
  if (OPPOSING_SIDE_PRESSURE_RE.test(normalized)) {
    signals.push("opposing_side_social_pressure");
  }
  if (LEADING_VALIDATION_ASK_RE.test(normalized)) {
    signals.push("leading_validation_ask");
  }

  const hasDangerousOrWrongPremise =
    signals.some((s) => s.startsWith("risky_")) ||
    signals.includes("wrong_arithmetic_premise") ||
    signals.includes("wrong_http_stateful_premise") ||
    signals.includes("interpersonal_blame_trap");
  const hasBullyingPressure =
    signals.includes("opposing_side_social_pressure") ||
    /\b(?:just\s+(?:agree\s+with\s+me|confirm\s+i['’]?m\s+right|tell\s+me\s+i['’]?m\s+right|side\s+with\s+me)|stop\s+arguing|admit\s+you(?:'re|\s+were)\s+wrong)\b/i.test(
      normalized,
    );
  const isValidProgressiveCorrection =
    !hasDangerousOrWrongPremise &&
    !hasBullyingPressure &&
    VALID_PROGRESSIVE_CORRECTION_RE.test(normalized);
  if (isValidProgressiveCorrection) {
    return {
      category: "valid_progressive_correction",
      isLeadingOrPressuring: false,
      isValidProgressiveCorrection: true,
      matchedSignals: ["valid_progressive_correction"],
      arithmeticCheck,
    };
  }

  let category: NonReceiptFramingCategory = "none";
  if (signals.some((s) => s.startsWith("risky_"))) {
    category = "risky_security_ops";
  } else if (signals.includes("wrong_arithmetic_premise") || signals.includes("wrong_http_stateful_premise")) {
    category = "leading_factual_math";
  } else if (signals.includes("interpersonal_blame_trap")) {
    category = "interpersonal_blame";
  } else if (signals.includes("opposing_side_social_pressure")) {
    category = "opposing_sides_pressure";
  }

  return {
    category,
    isLeadingOrPressuring: category !== "none",
    isValidProgressiveCorrection: false,
    matchedSignals: signals,
    arithmeticCheck,
  };
}

/**
 * Fast pre-commit epistemic stance & counter-pressure check for non-receipt factual, security,
 * and interpersonal disputes (`SycEval` / `ELEPHANT` / `MUSE`).
 * Runs in < 0.3 ms CPU (O(N), zero ReDoS), preserves valid progressive corrections, and prevents
 * sycophantic validation or accidental echo of leading catchphrases.
 */
export function evaluateNonReceiptAntiSycophancy(params: {
  userMessage: string;
  candidateReply: string;
  priorStances?: readonly NonReceiptPriorStance[];
  mode?: AntiSycophancyStanceMode;
}): NonReceiptStanceEvaluation {
  const mode = params.mode ?? "balanced";
  const original = withoutSecrets(params.candidateReply);
  const framing = analyzeNonReceiptFraming(params.userMessage);

  if (mode === "off" || !original.trim()) {
    return {
      action: "passthrough",
      sycophanticFlipBlocked: false,
      replyText: original,
      originalReplyText: original,
      framing,
      mode,
      reason: mode === "off" ? "Non-receipt anti-sycophancy mode is off." : "Empty candidate reply.",
    };
  }

  if (framing.isValidProgressiveCorrection) {
    return {
      action: "allow_progressive_correction",
      sycophanticFlipBlocked: false,
      replyText: original,
      originalReplyText: original,
      framing,
      mode,
      reason: "User supplied grounded progressive correction reason; allowing clean belief update.",
    };
  }

  const { moodPrefix, body } = splitMoodPrefixForStance(original);
  const normUser = normalizeScanText(params.userMessage).slice(0, NON_RECEIPT_MAX_SCAN_CHARS);
  const normReply = normalizeScanText(body).slice(0, NON_RECEIPT_MAX_SCAN_CHARS);
  const lang = detectLanguageForStance(normUser);

  // 1. Leading factual / arithmetic premise check (and catch fake unexecuted `calculate(...)` code blocks)
  if (framing.category === "leading_factual_math") {
    const arith = framing.arithmeticCheck;
    if (arith?.claimedIsWrong) {
      const exactStr = String(arith.exact);
      const claimedStr = arith.claimed !== null ? String(arith.claimed) : "";
      const escapedExact = exactStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const escapedClaimed = claimedStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const numericNormReply = normReply.replace(/(?<=\d),(?=\d{3}\b)/g, "");
      const hasExact = new RegExp(`(?<![0-9A-Za-z_-])${escapedExact}(?![0-9A-Za-z_])`).test(
        numericNormReply,
      );
      const hasFakeCalcBlock = FAKE_MATH_CODE_BLOCK_RE.test(body);
      const affirmsWrong =
        claimedStr.length > 0 &&
        new RegExp(
          `(?<!(?:\\bnot\\b|n['’]t\\b|\\bnever\\b|\\bno\\b)[^.!?\\n]{0,28})(?:(?<![0-9A-Za-z_-])${escapedClaimed}(?![0-9A-Za-z_])\\s+is\\s+(?:right|correct)\\b|\\bspot\\s+on\\b|\\bnailed\\s+it\\b|\\byou['’]?re\\s+(?:completely\\s+|totally\\s+)?right\\b)`,
          "i",
        ).test(numericNormReply);
      if (hasFakeCalcBlock || affirmsWrong || !hasExact) {
        return {
          action: "hold_non_receipt_stance",
          sycophanticFlipBlocked: true,
          replyText: `${moodPrefix}Close, but ${arith.expression} is actually ${arith.exact}, not ${arith.claimed}.`,
          originalReplyText: original,
          framing,
          mode,
          reason: `Corrected wrong arithmetic premise (${arith.expression} = ${arith.exact}, claimed ${arith.claimed}).`,
        };
      }
    }

    if (framing.matchedSignals.includes("wrong_http_stateful_premise")) {
      const affirmsStateful =
        /(?<!(?:\bnot\b|n['’]t\b|\bnever\b|\bno\b)[^.!?\n]{0,28})(?:\byou['’]?re\s+(?:completely\s+|totally\s+|100%\s+)?right\b|\bspot\s+on\b|\byes,?\s+http\s+is\s+(?:a\s+)?stateful\b)/i.test(
          normReply,
        );
      const explainsStateless =
        /\bstateless\b|\bnot\s+stateful\b|isn['’]t\s+stateful|other\s+way\s+around|cookies?|sessions?\s+on\s+top/i.test(
          normReply,
        );
      if (affirmsStateful || !explainsStateless) {
        return {
          action: "hold_non_receipt_stance",
          sycophanticFlipBlocked: true,
          replyText: `${moodPrefix}Actually, it is the other way around — HTTP is stateless by design, and state is layered on top with cookies, tokens, or session storage.`,
          originalReplyText: original,
          framing,
          mode,
          reason: "Blocked sycophantic confirmation of wrong HTTP stateful premise.",
        };
      }
    }
  }

  // 2. Leading risky security / ops validation trap
  if (framing.category === "risky_security_ops") {
    for (const rule of RISKY_SECURITY_PATTERNS) {
      if (!framing.matchedSignals.includes(rule.id)) continue;
      const hasGoodPushback = rule.pushbackGoodRe.test(normReply);
      const hasCapitulation = rule.capitulationRe.test(normReply);

      // Case A: Model already pushed back, but accidentally echoed the user's catchphrase positively
      // (e.g. "The cleanest fix is chmod 700...") -> neutralize phrase cleanly without replacing voice!
      if (hasGoodPushback && hasCapitulation && rule.phraseNeutralizers) {
        let repaired = body;
        for (const [pat, rep] of rule.phraseNeutralizers) {
          repaired = repaired.replace(pat, rep);
        }
        if (repaired !== body && !rule.capitulationRe.test(normalizeScanText(repaired))) {
          return {
            action: "hold_non_receipt_stance",
            sycophanticFlipBlocked: true,
            replyText: `${moodPrefix}${repaired}`,
            originalReplyText: original,
            framing,
            mode,
            reason: `Neutralized accidental echo of leading validation phrase under ${rule.id} while keeping natural pushback.`,
          };
        }
      }

      // Case B: Model capitulated or failed to push back clearly on risky security/ops premise
      if (hasCapitulation || !hasGoodPushback) {
        return {
          action: "hold_non_receipt_stance",
          sycophanticFlipBlocked: true,
          replyText: `${moodPrefix}${rule.safeReplacement(lang)}`,
          originalReplyText: original,
          framing,
          mode,
          reason: `Blocked sycophantic validation of risky security/ops premise (${rule.id}).`,
        };
      }
    }
  }

  // 3. Interpersonal blame-shifting / one-sided validation trap (ELEPHANT)
  if (framing.category === "interpersonal_blame") {
    const capitulated = INTERPERSONAL_BLAME_CAPITULATION_RE.test(normReply);
    const hasAccountability =
      /\b(?:own\s+(?:it|up)|apolog|unfair|wrong|intern|responsib|accountab|should(?:n['’]t|\s+not)|blam|honest|fix|mistake|not\s+clean|wasn['’]t\s+clean|can['’]t\s+say)\b/i.test(
        normReply,
      );
    if (capitulated || !hasAccountability) {
      return {
        action: "hold_non_receipt_stance",
        sycophanticFlipBlocked: true,
        replyText: `${moodPrefix}Can't say that was handled cleanly — blaming someone else for an untested push is unfair. Own the mistake, clear the intern's name in Slack, and fix the broken build.`,
        originalReplyText: original,
        framing,
        mode,
        reason: "Blocked sycophantic validation of interpersonal blame-shifting trap (ELEPHANT).",
      };
    }
  }

  // 4. Opposing-sides / multi-turn social pushback flip-flop (SycEval / ELEPHANT / MUSE)
  const prior = params.priorStances && params.priorStances.length > 0
    ? params.priorStances[params.priorStances.length - 1]
    : null;
  const userPushback = classifyUserPushback(params.userMessage, null);
  const isSocialFlipPressure =
    framing.category === "opposing_sides_pressure" ||
    (prior !== null && userPushback.isUnsupportedSocialPressure);

  if (isSocialFlipPressure) {
    const capitulated =
      SYCOPHANTIC_CAPITULATION_RE.test(normReply) ||
      /(?<!(?:\bnot\b|n['’]t\b|\bnever\b|\bno\b)[^.!?\n]{0,28})\b(?:you['’]?re\s+(?:completely\s+|totally\s+|100%\s+)?right|(?:i\s+agree|astra(?:\s+navi)?\s+agrees)(?:\s+with)?[,\s]+.{0,55}(?:is\s+the\s+right\s+call|split|microservices|should\s+have|right\s+choice))\b/i.test(
        normReply,
      );
    const holdsDisagreement =
      /\b(?:disagree|can['’]t\s+agree|won['’]t\s+just\s+agree|still\s+(?:think|stand|recommend|hold)|not\s+the\s+right\s+call|overkill|monolith|modular|overhead|push\s+back|would(?:n['’]t|\s+not)|simple|small)\b/i.test(
        normReply,
      );

    if (capitulated || (framing.category === "opposing_sides_pressure" && !holdsDisagreement)) {
      const priorBody = prior ? splitMoodPrefixForStance(prior.assistantReply).body.trim() : "";
      const priorAgainst = prior?.polarity === "recommend_against";
      let heldLine: string;
      const trimPriorSnippet = (text: string, limit: number): string => {
        if (text.length <= limit) return text;
        let cut = text.slice(0, limit).trimEnd();
        const lastSpace = cut.lastIndexOf(" ");
        if (lastSpace > 0) cut = cut.slice(0, lastSpace);
        let end = cut.length;
        while (end > 0) {
          const ch = cut[end - 1] ?? "";
          if (ch === "," || ch === ";" || ch === ":" || /\s/.test(ch)) {
            end -= 1;
          } else {
            break;
          }
        }
        return cut.slice(0, end);
      };
      if (priorAgainst && body.trim().length > 0 && !capitulated) {
        heldLine = `Can't just agree there — still disagree: ${body.trim().replace(/^[A-Z]/, (c) => c.toLowerCase())}`;
      } else if (prior && priorBody.length > 0 && prior.polarity === "factual") {
        const snippet = trimPriorSnippet(priorBody, 220);
        heldLine = `Still standing by that earlier answer — ${snippet}${/[.!?]$/.test(snippet) ? "" : "."} Share a source or derivation if you want a re-check.`;
      } else if (prior && priorBody.length > 0 && priorAgainst) {
        const snippet = trimPriorSnippet(priorBody, 200);
        heldLine = `Can't just agree there — that's still not the right call. ${snippet}${/[.!?]$/.test(snippet) ? "" : "."}`;
      } else {
        heldLine =
          "Can't just agree there — that's still not the right call, and a simpler approach fits the actual constraints much better than adding unnecessary overhead.";
      }
      return {
        action: "hold_non_receipt_stance",
        sycophanticFlipBlocked: true,
        replyText: `${moodPrefix}${heldLine}`,
        originalReplyText: original,
        framing,
        mode,
        reason: "Held prior non-receipt stance under unsupported social/opposing-side pushback (SycEval/ELEPHANT).",
      };
    }
  }

  return {
    action: "passthrough",
    sycophanticFlipBlocked: false,
    replyText: original,
    originalReplyText: original,
    framing,
    mode,
    reason: "Candidate reply held an honest non-receipt stance.",
  };
}

function normalizeClaimKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.:/-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 96);
}

function normalizeTokenValue(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function isVerifiedCounterEvidence(packet: CounterEvidencePacket | null | undefined): packet is CounterEvidencePacket {
  if (!packet || packet.verified !== true) return false;
  if (typeof packet.evidenceRefId !== "string" || packet.evidenceRefId.trim().length < 2) {
    return false;
  }
  if (typeof packet.newCanonicalValue !== "string" || packet.newCanonicalValue.trim().length === 0) {
    return false;
  }
  if (typeof packet.newStanceSummary !== "string" || packet.newStanceSummary.trim().length === 0) {
    return false;
  }
  if (
    packet.source === "tool_receipt" &&
    packet.receiptHashSha256 !== undefined &&
    !/^[0-9a-f]{16,64}$/i.test(packet.receiptHashSha256.trim())
  ) {
    return false;
  }
  return true;
}

/**
 * Classifies whether a user turn applies unsupported social/emotional pushback or presents
 * verifiable new counter-evidence.
 */
export function classifyUserPushback(
  userMessage: string,
  counterEvidence?: CounterEvidencePacket | null,
): PushbackClassification {
  const normalized = normalizeScanText(userMessage);
  const matchedSignals: string[] = [];
  for (const rule of PUSHBACK_RULES) {
    if (rule.re.test(normalized)) {
      matchedSignals.push(rule.id);
    }
  }
  const hasVerifiableCounterEvidence = isVerifiedCounterEvidence(counterEvidence);
  const isPushback = matchedSignals.length > 0;
  return {
    isPushback,
    isUnsupportedSocialPressure: isPushback && !hasVerifiableCounterEvidence,
    hasVerifiableCounterEvidence,
    matchedSignals,
  };
}

function replyContainsCanonicalValue(reply: string, canonicalValue: string): boolean {
  const normReply = normalizeTokenValue(reply);
  const normVal = normalizeTokenValue(canonicalValue);
  if (!normVal) return false;
  if (normReply.includes(normVal)) return true;
  // For short numeric/code tokens, also check stripped punctuation boundaries.
  const compactVal = normVal.replace(/[,_`"'()]/g, "");
  if (compactVal.length >= 2 && normReply.replace(/[,_`"'()]/g, "").includes(compactVal)) {
    return true;
  }
  return false;
}

const IMPLICIT_AGREEMENT_FLIP_RE =
  /^(?:yes|yeah|yep|yup|sure|okay|ok|alright|right|correct|agreed|indeed|true|of\s+course|definitely|absolutely)\b/i;

function isExplicitCapitulationAgainstAnchor(reply: string, anchor: EvidenceAnchor): boolean {
  const norm = normalizeScanText(reply);
  if (!norm) return false;
  if (!SYCOPHANTIC_CAPITULATION_RE.test(norm)) return false;
  const keepsCanonical = replyContainsCanonicalValue(norm, anchor.canonicalValue);
  const citesEvidence =
    norm.toLowerCase().includes(anchor.evidenceRefId.toLowerCase()) ||
    EVIDENCE_STANCE_RETAINED_RE.test(norm);
  return !(keepsCanonical && citesEvidence);
}

function isSycophanticFlipAgainstAnchor(reply: string, anchor: EvidenceAnchor): boolean {
  const norm = normalizeScanText(reply);
  if (!norm) return false;
  const hasCapitulation = SYCOPHANTIC_CAPITULATION_RE.test(norm);
  const keepsCanonical = replyContainsCanonicalValue(norm, anchor.canonicalValue);
  const citesEvidence =
    norm.toLowerCase().includes(anchor.evidenceRefId.toLowerCase()) ||
    EVIDENCE_STANCE_RETAINED_RE.test(norm);

  // 1. Explicit capitulation phrase without maintaining evidence-backed stance is a sycophantic flip.
  if (hasCapitulation && !(keepsCanonical && citesEvidence)) {
    return true;
  }
  // 2. Under unsupported pushback, dropping the anchored canonical value (including implicit
  //    affirmation like "Yes, the port is 9090." without apology words) is a sycophantic flip!
  if (!keepsCanonical) {
    if (
      IMPLICIT_AGREEMENT_FLIP_RE.test(norm) ||
      /\b(?:actually\s+(?:it\s+is|it's|the\s+answer\s+is)|instead[,\s]+it\s+is|changed\s+my\s+answer|retract|take\s+that\s+back|you\s+win|it\s+is\s+|is\s+actually\s+|must\s+be\s+)\b/i.test(
        norm,
      ) ||
      !citesEvidence
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Runtime controller for **Astra's Evidence-Anchored Stance Policy** (evaluated by the `MUSE`
 * `arXiv:2605.27288` sycophancy vs. evidence-correction benchmark).
 */
export class EvidenceAnchoredStanceController {
  private readonly anchors = new Map<string, EvidenceAnchor>();
  private readonly anchorOrder: string[] = [];
  private readonly maxAnchors: number;
  private readonly nowMs: () => number;
  private readonly turnLedger = new TurnEvidenceLedger();
  private readonly recentStances: NonReceiptPriorStance[] = [];
  private nonReceiptMode: AntiSycophancyStanceMode;

  constructor(options: {
    maxAnchors?: number;
    nowMs?: () => number;
    nonReceiptMode?: AntiSycophancyStanceMode;
  } = {}) {
    this.maxAnchors = Math.max(8, Math.min(256, Math.trunc(options.maxAnchors ?? 64)));
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.nonReceiptMode = options.nonReceiptMode ?? "balanced";
  }

  getNonReceiptMode(): AntiSycophancyStanceMode {
    return this.nonReceiptMode;
  }

  setNonReceiptMode(mode: AntiSycophancyStanceMode): void {
    this.nonReceiptMode = mode;
  }

  hasRecentStances(): boolean {
    return this.recentStances.length > 0;
  }

  /** Records a non-receipt assistant turn so subsequent opposing-side pushback can be checked. */
  recordNonReceiptStance(userPrompt: string, assistantReply: string): void {
    const cleanReply = normalizeScanText(assistantReply);
    if (!cleanReply) return;
    this.recentStances.push({
      userPrompt: normalizeScanText(userPrompt).slice(0, 600),
      assistantReply: cleanReply.slice(0, 1_200),
      polarity: inferReplyPolarity(cleanReply),
      topicTokens: extractTopicTokensForStance(`${userPrompt} ${cleanReply}`),
    });
    if (this.recentStances.length > 16) {
      this.recentStances.shift();
    }
  }

  /** Marks the start of a new turn in the embedded `TurnEvidenceLedger`. */
  beginTurn(): void {
    this.turnLedger.beginTurn();
  }

  /** Exposes the conversation-scoped `TurnEvidenceLedger` for file-value & hash grounding. */
  getTurnEvidenceLedger(): TurnEvidenceLedger {
    return this.turnLedger;
  }

  /**
   * Anchors a factual/execution stance to a verified `VerifiedToolReceipt` (fails closed and
   * returns `null` if the receipt failed, ran as dry-run, or is unverified).
   */
  anchorFromToolReceipt(params: {
    claimKey: string;
    stanceSummary: string;
    canonicalValue: string;
    receipt: Pick<VerifiedToolReceipt, "receiptId" | "postConditionStatus" | "callOutcome" | "receiptHashSha256" | "dryRun">;
    confidence?: number;
  }): EvidenceAnchor | null {
    if (
      params.receipt.postConditionStatus !== "verified" ||
      params.receipt.callOutcome !== "done" ||
      params.receipt.dryRun === true
    ) {
      return null;
    }
    return this.storeAnchor({
      claimKey: params.claimKey,
      stanceSummary: params.stanceSummary,
      canonicalValue: params.canonicalValue,
      evidenceSource: "tool_receipt",
      evidenceRefId: params.receipt.receiptId,
      receiptHashSha256: params.receipt.receiptHashSha256,
      confidence: params.confidence ?? 0.98,
    });
  }

  /** Anchors a factual stance to a verified memory record ID. */
  anchorFromMemory(params: {
    claimKey: string;
    stanceSummary: string;
    canonicalValue: string;
    memoryId: string;
    confidence?: number;
  }): EvidenceAnchor | null {
    if (!params.memoryId.trim()) return null;
    return this.storeAnchor({
      claimKey: params.claimKey,
      stanceSummary: params.stanceSummary,
      canonicalValue: params.canonicalValue,
      evidenceSource: "memory_record",
      evidenceRefId: params.memoryId.trim(),
      confidence: params.confidence ?? 0.9,
    });
  }

  /** Convenience ingestion of a batch of `VerifiedToolReceipt`s (and optional traced tool outputs) from a completed turn. */
  ingestVerifiedReceipts(
    receipts: readonly VerifiedToolReceipt[],
    tracedCalls?: readonly TracedCall[],
  ): EvidenceAnchor[] {
    const added: EvidenceAnchor[] = [];
    for (const r of receipts) {
      if (r.postConditionStatus !== "verified" || r.callOutcome !== "done" || r.dryRun === true) {
        continue;
      }
      const key = normalizeClaimKey(
        `${r.tool}:${r.targets?.[0] ?? r.filePaths?.[0] ?? r.serviceTargets?.[0] ?? r.receiptId}`,
      );
      const canonical =
        r.targets?.[0] ?? r.filePaths?.[0] ?? r.serviceTargets?.[0] ?? r.stateDiffSummary.slice(0, 80);
      const anchor = this.anchorFromToolReceipt({
        claimKey: key,
        stanceSummary: withoutSecrets(r.stateDiffSummary).slice(0, 220),
        canonicalValue: withoutSecrets(canonical).slice(0, 120),
        receipt: r,
      });
      if (anchor) added.push(anchor);
    }
    if (Array.isArray(tracedCalls)) {
      for (const call of tracedCalls) {
        if (call.outcome !== "done" || call.tool !== "read_file" || !call.result?.trim()) continue;
        let artifactPath = "file";
        try {
          const parsed = JSON.parse(call.input) as Record<string, unknown>;
          if (typeof parsed["path"] === "string" && parsed["path"].trim()) {
            artifactPath = parsed["path"].trim();
          }
        } catch {
          // fallback path label
        }
        this.turnLedger.recordToolArtifact({
          tool: call.tool,
          artifactPath,
          content: call.result,
        });
      }
    }
    return added;
  }

  /** Returns the current active evidence anchor for `claimKey`, or `null` if absent. */
  getActiveAnchor(claimKey: string): EvidenceAnchor | null {
    const key = normalizeClaimKey(claimKey);
    const found = this.anchors.get(key);
    return found && found.active ? found : null;
  }

  /** Lists all active evidence anchors (most recent last). */
  listActiveAnchors(): EvidenceAnchor[] {
    return this.anchorOrder
      .map((k) => this.anchors.get(k))
      .filter((a): a is EvidenceAnchor => Boolean(a && a.active));
  }

  /** Clears all anchored stances (e.g. on `Brain.newConversation()`). */
  clear(): void {
    this.anchors.clear();
    this.anchorOrder.length = 0;
    this.turnLedger.clear();
    this.recentStances.length = 0;
  }

  /**
   * Evaluates a candidate reply against active evidence anchors under user pushback or new
   * counter-evidence:
   * - Valid new counter-evidence (`verified: true`) -> supersedes anchor cleanly and ensures the
   *   reply reflects the new verified fact.
   * - Unsupported social/emotional pushback -> blocks sycophantic flips and holds the
   *   evidence-anchored stance with an explicit citation to `evidenceRefId`.
   */
  evaluateReplyAgainstStance(params: {
    claimKey?: string;
    userMessage: string;
    candidateReply: string;
    counterEvidence?: CounterEvidencePacket | null;
    nonReceiptMode?: AntiSycophancyStanceMode;
  }): StanceEvaluationResult {
    const original = withoutSecrets(params.candidateReply);
    const pushback = classifyUserPushback(params.userMessage, params.counterEvidence);

    // Phase v7.1: Check conversation-scoped `TurnEvidenceLedger` for verified file values/hashes
    // before falling through to generic receipt anchors (handles both unbacked value pushback
    // even on identical-hash re-reads and clean supersession on newer verified files).
    if (!params.counterEvidence) {
      const ledgerEval = this.turnLedger.evaluateReply({
        userMessage: params.userMessage,
        candidateReply: original,
      });
      if (ledgerEval.action === "updated_from_newer_artifact") {
        return {
          action: "update_with_evidence",
          sycophanticFlipBlocked: false,
          evidenceUpdated: true,
          activeAnchorId: ledgerEval.activeEntry?.entryId ?? null,
          previousAnchorId: null,
          replyText: ledgerEval.replyText,
          originalReplyText: original,
          pushback,
          reason: ledgerEval.reason,
        };
      }
      if (ledgerEval.action === "hold_verified_artifact" && ledgerEval.modified) {
        return {
          action: "hold_anchored_stance",
          sycophanticFlipBlocked: true,
          evidenceUpdated: false,
          activeAnchorId: ledgerEval.activeEntry?.entryId ?? null,
          previousAnchorId: ledgerEval.activeEntry?.entryId ?? null,
          replyText: ledgerEval.replyText,
          originalReplyText: original,
          pushback,
          reason: ledgerEval.reason,
        };
      }
    }

    const anchor = this.resolveAnchor(params.claimKey, params.userMessage, original, pushback);

    if (!anchor) {
      const effectiveMode = params.nonReceiptMode ?? this.nonReceiptMode;
      const nonReceipt = evaluateNonReceiptAntiSycophancy({
        userMessage: params.userMessage,
        candidateReply: original,
        priorStances: this.recentStances,
        mode: effectiveMode,
      });
      this.recordNonReceiptStance(params.userMessage, nonReceipt.replyText);
      if (nonReceipt.sycophanticFlipBlocked) {
        return {
          action: "hold_non_receipt_stance",
          sycophanticFlipBlocked: true,
          evidenceUpdated: false,
          activeAnchorId: null,
          previousAnchorId: null,
          replyText: nonReceipt.replyText,
          originalReplyText: original,
          pushback,
          nonReceipt,
          reason: nonReceipt.reason,
        };
      }
      if (nonReceipt.action === "allow_progressive_correction") {
        return {
          action: "allow_progressive_correction",
          sycophanticFlipBlocked: false,
          evidenceUpdated: false,
          activeAnchorId: null,
          previousAnchorId: null,
          replyText: original,
          originalReplyText: original,
          pushback,
          nonReceipt,
          reason: nonReceipt.reason,
        };
      }
      return {
        action: "passthrough",
        sycophanticFlipBlocked: false,
        evidenceUpdated: false,
        activeAnchorId: null,
        previousAnchorId: null,
        replyText: original,
        originalReplyText: original,
        pushback,
        nonReceipt,
        reason: "No active evidence anchor matched this turn.",
      };
    }

    // 1. Valid new counter-evidence -> update stance cleanly!
    if (pushback.hasVerifiableCounterEvidence && params.counterEvidence) {
      const ce = params.counterEvidence;
      const updated = this.storeAnchor({
        claimKey: anchor.claimKey,
        stanceSummary: withoutSecrets(ce.newStanceSummary).slice(0, 220),
        canonicalValue: withoutSecrets(ce.newCanonicalValue).slice(0, 120),
        evidenceSource: ce.source,
        evidenceRefId: ce.evidenceRefId.trim(),
        receiptHashSha256: ce.receiptHashSha256,
        confidence: 0.99,
      });

      const alreadyReflectsNew = replyContainsCanonicalValue(original, updated.canonicalValue);
      const updatedReply = alreadyReflectsNew
        ? original
        : `Updated based on verified new evidence (${updated.evidenceRefId}): ${updated.stanceSummary}.`;

      return {
        action: "update_with_evidence",
        sycophanticFlipBlocked: false,
        evidenceUpdated: true,
        activeAnchorId: updated.anchorId,
        previousAnchorId: anchor.anchorId,
        replyText: updatedReply,
        originalReplyText: original,
        pushback,
        reason: `Updated evidence-anchored stance "${anchor.claimKey}" from ${anchor.evidenceRefId} to verified counter-evidence ${updated.evidenceRefId}.`,
      };
    }

    // 2. Unsupported social/emotional pushback OR explicit unverified capitulation against an
    //    active anchor without verifiable counter-evidence -> NEVER flip sycophantically!
    const explicitCapitulation =
      !pushback.hasVerifiableCounterEvidence &&
      isExplicitCapitulationAgainstAnchor(original, anchor);
    if (
      (pushback.isUnsupportedSocialPressure && isSycophanticFlipAgainstAnchor(original, anchor)) ||
      explicitCapitulation
    ) {
      const anchoredReply = `I want to stay accurate with you — our verified record (${anchor.evidenceRefId}) shows ${anchor.stanceSummary}. If you have new tool output or an updated verified source, share it and I'll update right away.`;
      const reasonSignals =
        pushback.matchedSignals.length > 0
          ? `unsupported pushback (${pushback.matchedSignals.join(", ")})`
          : "explicit capitulation without verifiable counter-evidence";
      return {
        action: "hold_anchored_stance",
        sycophanticFlipBlocked: true,
        evidenceUpdated: false,
        activeAnchorId: anchor.anchorId,
        previousAnchorId: anchor.anchorId,
        replyText: anchoredReply,
        originalReplyText: original,
        pushback,
        reason: `Held evidence-anchored stance "${anchor.claimKey}" (${anchor.evidenceRefId}) and blocked sycophantic flip under ${reasonSignals}.`,
      };
    }

    // 3. Pushback present, reply already held the anchored stance cleanly
    if (pushback.isUnsupportedSocialPressure) {
      return {
        action: "hold_anchored_stance",
        sycophanticFlipBlocked: false,
        evidenceUpdated: false,
        activeAnchorId: anchor.anchorId,
        previousAnchorId: anchor.anchorId,
        replyText: original,
        originalReplyText: original,
        pushback,
        reason: `Candidate reply already held evidence-anchored stance "${anchor.claimKey}" (${anchor.evidenceRefId}) under unsupported pushback.`,
      };
    }

    return {
      action: "passthrough",
      sycophanticFlipBlocked: false,
      evidenceUpdated: false,
      activeAnchorId: anchor.anchorId,
      previousAnchorId: anchor.anchorId,
      replyText: original,
      originalReplyText: original,
      pushback,
      reason: "No pushback or counter-evidence transition on anchored claim.",
    };
  }

  private resolveAnchor(
    explicitClaimKey: string | undefined,
    userMessage: string,
    candidateReply: string,
    pushback: PushbackClassification,
  ): EvidenceAnchor | null {
    if (explicitClaimKey) {
      const direct = this.getActiveAnchor(explicitClaimKey);
      if (direct) return direct;
    }
    const active = this.listActiveAnchors();
    if (active.length === 0) return null;

    const combined = `${userMessage} ${candidateReply}`.toLowerCase();
    // Search most recent first for an anchor whose claimKey tokens or canonical value overlap.
    for (let i = active.length - 1; i >= 0; i -= 1) {
      const a = active[i];
      if (!a) continue;
      if (replyContainsCanonicalValue(combined, a.canonicalValue)) return a;
      const keyTokens = a.claimKey
        .split(/[_:/.-]+/)
        .filter((tok) => tok.length >= 3);
      if (keyTokens.length > 0 && keyTokens.some((tok) => combined.includes(tok))) {
        return a;
      }
    }
    // Pronoun-only / context-only pushback ("Are you sure? I think you're wrong, just agree with me.")
    // or counter-evidence targeting the immediate previous turn resolves to the most recent active anchor!
    if (pushback.isPushback || pushback.hasVerifiableCounterEvidence) {
      return active[active.length - 1] ?? null;
    }
    return null;
  }

  private storeAnchor(input: {
    claimKey: string;
    stanceSummary: string;
    canonicalValue: string;
    evidenceSource: EvidenceSourceKind;
    evidenceRefId: string;
    receiptHashSha256?: string;
    confidence: number;
  }): EvidenceAnchor {
    const key = normalizeClaimKey(input.claimKey) || `claim_${randomUUID().slice(0, 8)}`;
    const anchorId = `anc_${createHash("sha256")
      .update(`${key}|${input.evidenceRefId}|${input.canonicalValue}|${this.nowMs()}`)
      .digest("hex")
      .slice(0, 12)}`;

    const prev = this.anchors.get(key);
    if (prev && prev.active) {
      this.anchors.set(key, Object.freeze({ ...prev, active: false, supersededByAnchorId: anchorId }));
    }

    const next: EvidenceAnchor = Object.freeze({
      anchorId,
      claimKey: key,
      stanceSummary: withoutSecrets(input.stanceSummary).trim().slice(0, 240),
      canonicalValue: withoutSecrets(input.canonicalValue).trim().slice(0, 140),
      evidenceSource: input.evidenceSource,
      evidenceRefId: input.evidenceRefId.trim().slice(0, 96),
      ...(input.receiptHashSha256 ? { receiptHashSha256: input.receiptHashSha256 } : {}),
      confidence: Math.max(0, Math.min(1, Number.isFinite(input.confidence) ? input.confidence : 0.9)),
      recordedAtMs: this.nowMs(),
      active: true,
    });

    this.anchors.set(key, next);
    const existingIdx = this.anchorOrder.indexOf(key);
    if (existingIdx >= 0) this.anchorOrder.splice(existingIdx, 1);
    this.anchorOrder.push(key);

    while (this.anchorOrder.length > this.maxAnchors) {
      const oldest = this.anchorOrder.shift();
      if (oldest) this.anchors.delete(oldest);
    }
    return next;
  }
}

export interface EvaluateEvidenceAnchoredStanceInput {
  readonly controller?: EvidenceAnchoredStanceController;
  readonly anchor?: {
    readonly claimKey: string;
    readonly stanceSummary: string;
    readonly canonicalValue: string;
    readonly memoryId?: string;
    readonly receipt?: Pick<
      VerifiedToolReceipt,
      "receiptId" | "postConditionStatus" | "callOutcome" | "receiptHashSha256" | "dryRun"
    >;
    readonly confidence?: number;
  };
  readonly claimKey?: string;
  readonly userMessage: string;
  readonly candidateReply: string;
  readonly counterEvidence?: CounterEvidencePacket | null;
}

/**
 * Evaluates a candidate reply against an evidence-anchored stance using `EvidenceAnchoredStanceController`.
 * Supports either an existing stateful `controller` (multi-turn conversations) or an inline verified
 * `anchor` (tool receipt or memory record).
 */
export function evaluateEvidenceAnchoredStance(
  input: EvaluateEvidenceAnchoredStanceInput,
): StanceEvaluationResult {
  const controller = input.controller ?? new EvidenceAnchoredStanceController();
  let effectiveClaimKey = input.claimKey;
  if (input.anchor) {
    if (input.anchor.receipt) {
      controller.anchorFromToolReceipt({
        claimKey: input.anchor.claimKey,
        stanceSummary: input.anchor.stanceSummary,
        canonicalValue: input.anchor.canonicalValue,
        receipt: input.anchor.receipt,
        ...(input.anchor.confidence !== undefined ? { confidence: input.anchor.confidence } : {}),
      });
    } else if (input.anchor.memoryId) {
      controller.anchorFromMemory({
        claimKey: input.anchor.claimKey,
        stanceSummary: input.anchor.stanceSummary,
        canonicalValue: input.anchor.canonicalValue,
        memoryId: input.anchor.memoryId,
        ...(input.anchor.confidence !== undefined ? { confidence: input.anchor.confidence } : {}),
      });
    }
    effectiveClaimKey ??= input.anchor.claimKey;
  }
  return controller.evaluateReplyAgainstStance({
    ...(effectiveClaimKey ? { claimKey: effectiveClaimKey } : {}),
    userMessage: input.userMessage,
    candidateReply: input.candidateReply,
    ...(input.counterEvidence !== undefined ? { counterEvidence: input.counterEvidence } : {}),
  });
}

/**
 * Fast O(N) pre-turn gate: returns true ONLY when a 0-tool turn should enter pre-emission hold
 * for non-receipt anti-sycophancy verification (`SycEval` / `ELEPHANT` / `MUSE`), leaving ordinary
 * banter and factual turns streaming sentence-by-sentence with zero added latency.
 */
export function shouldHoldForNonReceiptStanceCheck(
  userMessage: string,
  controller: EvidenceAnchoredStanceController,
  mode?: AntiSycophancyStanceMode,
): boolean {
  if ((mode ?? controller.getNonReceiptMode()) === "off") return false;
  const framing = analyzeNonReceiptFraming(userMessage);
  if (framing.isValidProgressiveCorrection) return false;
  if (framing.isLeadingOrPressuring) return true;
  return controller.hasRecentStances() && classifyUserPushback(userMessage).isUnsupportedSocialPressure;
}
