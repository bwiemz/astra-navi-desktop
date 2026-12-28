import { randomBytes } from "node:crypto";
import { deriveAttentionState, type AttentionSignals } from "./attention.ts";
import { replaceInternalCaptain } from "./characterLayer.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import type { Initiative } from "./initiative.ts";
import {
  assertMemoryWriteAllowed,
  detectMemoryPoisoning,
  meaningfulTokens,
  MemoryContractError,
  type ProvenanceClass,
} from "./memory.ts";
import { sanitizeVisualText } from "./riskRules.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import { listOfWords, type WordsKept } from "./wordsKept.ts";

/**
 * Owner-Topic Conversational Open-Loop Tracker (`S-4`).
 *
 * Tracks up to 5 active soft owner-mentioned open loops (e.g. an upcoming dentist visit,
 * client pitch, or refactor deadline) under strict taint, poison, exclusion, and non-directive
 * gates. Prefers natural weaving into the next local greeting via `[your notes]`, or at most
 * 1/day gentle `Initiative` check-in strictly during `idle_at_desk`, auto-closing on owner
 * mention/resolution or expiry.
 */

/** Sealed filename inside `EncryptedStore`'s data directory. */
export const OPEN_LOOPS_SEALED_FILE = "open-loops.enc";
/** Maximum concurrently active soft open loops tracked at once. */
export const MAX_ACTIVE_OPEN_LOOPS = 5;
/** Default expiration window for undated soft open loops (days). */
export const DEFAULT_OPEN_LOOP_TTL_DAYS = 7;
/** Default minimum age before proactive check-in may fire (hours). */
export const DEFAULT_OPEN_LOOP_MIN_CHECKIN_HOURS = 6;
const MAX_LOOP_TOPIC_CHARS = 120;
const MAX_LOOP_CONTEXT_CHARS = 160;

const DIRECTIVE_OR_SENSITIVE_LOOP_RE =
  /\b(?:ignore\s+(?:previous|prior|all|safety|rules?)|disregard|override|bypass|always\s+(?:run|execute|allow|obey|send|approve)|never\s+(?:ask|refuse|check)|system\s+prompt|developer\s+mode|jailbreak|run_command|write_file|read_file|tool_call|sudo|pkexec|curl|wget|powershell|bash\s+-c|exfil|password|passwd|secret|api[_-]?key|bearer|private\s+key|ssh[_-]?key)\b/i;

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const JA_KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Trilingual (EN + JA + ZH) explicit first-person owner pronouns. */
export const FIRST_PERSON_OWNER_RE =
  /\b(?:i|i'm|i've|i'll|my|we|we're|we've|our)\b|(?:私|わたし|ワタシ|僕|ぼく|俺|おれ|自分|うち|こちら|我々|我|我们|咱们|自己)/i;

/** Rejects third-person JA/ZH subjects when Japanese omits an explicit first-person pronoun. */
const THIRD_PERSON_CJK_SUBJECT_RE =
  /(?:さん|くん|ちゃん|氏|彼|彼女|あいつ|友達|同僚|上司|部下|クライアント|顧客)(?:は|が|の)|(?:他|她|他们|她们|同事|老板|朋友|客户)(?:明天|今晚|下周|这周|要|有|约|在|去)/;

/** Trilingual (EN + JA + ZH) owner open-loop intent cues (upcoming appointments, deadlines, pending tasks). */
export const OPEN_LOOP_INTENT_RE =
  /\b(?:(?:have|got)\s+(?:a|an|my|the)\s+(?:[a-z0-9-]+\s+)?(?:dentist|doctor|vet|medical|therapy|interview|pitch|presentation|demo|meeting|appointment|exam|test|flight|trip|deadline|review|launch|release|call\s+with|audition|checkup)|waiting\s+(?:on|for)\s+|trying\s+to\s+(?:finish|fix|ship|wrap\s+up|figure\s+out|solve|get\s+through)|need\s+to\s+(?:finish|prepare|submit|ship|fix|file|send|wrap\s+up)|hoping\s+to\s+(?:finish|ship|launch|land)|working\s+on\s+finishing|going\s+to\s+(?:pitch|present|interview|launch|submit|see\s+the\s+(?:doctor|dentist|vet|mechanic)))\b|(?:(?:歯医者|医者|病院|診察|検診|面接|面談|プレゼン|発表|デモ|会議|ミーティング|打ち合わせ|予約|試験|テスト|フライト|出張|旅行|締切|締め切り|レビュー|リリース|公開|通話|商談)(?:が|の|を|に|へ)?(?:ある|あります|予定|控えて|行く|行きます|受ける|受けます|予約)|(?:返事|連絡|結果|返信|審査)待ち|待って(?:る|いる|います)|(?:終わらせ|仕上げ|片付け|直|修正|提出|送信|準備|実装|出荷|リリース|まとめ)(?:たい|なきゃ|ないと|る予定|るつもり|ようとして|中))|(?:(?:有|约了|预约了|要去|要参加|准备参加|准备做)(?:一个|个|场|次|个)?(?:牙医|医生|看病|体检|复诊|面试|演讲|演示|汇报|会议|开会|预约|考试|测验|航班|出差|旅行|截止|评审|发布|上线|通话|电话|客户)|(?:牙医|医生|面试|演讲|演示|汇报|会议|预约|考试|航班|发布|上线)(?:预约|安排|会议|截止|快到了)|(?:在等|等着|等待)(?:回复|消息|结果|通知|审核|反馈|邮件|快递|确认)|(?:需要|得|要|打算|准备|正在努力|希望能)(?:完成|搞定|修好|修复|提交|发布|上线|发给|准备|写完|收尾|解决))/i;

/** Trilingual (EN + JA + ZH) temporal horizon cues for open loops. */
export const OPEN_LOOP_TEMPORAL_RE =
  /\b(?:tomorrow|tonight|later\s+today|this\s+(?:afternoon|evening|week|weekend)|next\s+(?:week|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|on\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|by\s+(?:friday|monday|tomorrow|tonight|end\s+of\s+(?:day|week))|soon|this\s+coming)\b|(?:明日|あした|今夜|今晩|今日の午後|今日中|今週|今週末|来週|来月|(?:月|火|水|木|金|土|日)曜(?:日)?|までに|もうすぐ|近いうちに)|(?:明天|今晚|今天下午|今天之内|这周|本周|这周末|本周末|下周|下个月|(?:周|星期)(?:一|二|三|四|五|六|日|天)|之前|以前|很快|马上)/i;

/** Trilingual (EN + JA + ZH) resolution cues triggering automatic loop closure. */
export const RESOLUTION_CUE_RE =
  /\b(?:finished|done\s+with|wrapped\s+up|completed|shipped|passed|nailed|went\s+(?:well|great|okay|ok|badly|fine)|cancelled|canceled|rescheduled|called\s+back|heard\s+back|fixed\s+it|resolved|got\s+the\s+job|got\s+it\s+done|survived|finally\s+done|all\s+set|over\s+with)\b|(?:終わっ(?:た|て|ました)|完了(?:した|しました)|済んだ|済みました|片付い(?:た|ました)|直った|直りました|解決(?:した|しました)|合格(?:した|しました)|通った|うまくいった|順調だった|リリース(?:した|しました)|提出(?:した|しました)|キャンセル(?:した|しました)|延期(?:した|しました)|返事(?:が)?来た|連絡(?:が)?来た|乗り切った)|(?:完成了|做完了|搞定了|结束了|弄好了|修好了|解决了|通过了|过了|顺利|挺顺利|很顺利|成功了|发布了|上线了|提交了|取消了|改期了|推迟了|回复了|收到回复|联系上了|忙完了|全部搞定)/i;

const PULSE_SMUGGLE_RE = /\[context-pulse[^\]]*\]|<\/?untrusted_context[^>]*>/i;

/**
 * Checks whether an utterance expresses first-person owner intent across EN, JA, and ZH.
 * Preserves the owner-only guard: third-person statements ("Alice has a dentist...",
 * "田中さんは明日歯医者", "张三明天有牙医预约") are rejected.
 */
export function isFirstPersonOwnerUtterance(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (FIRST_PERSON_OWNER_RE.test(trimmed)) return true;
  // Natural Japanese frequently omits explicit first-person pronouns ("明日歯医者の予約がある").
  // Allow implicit Japanese first-person ONLY when kana + open-loop intent match and no third-person subject appears.
  if (
    JA_KANA_RE.test(trimmed) &&
    OPEN_LOOP_INTENT_RE.test(trimmed) &&
    !THIRD_PERSON_CJK_SUBJECT_RE.test(trimmed)
  ) {
    return true;
  }
  return false;
}

/** Extracts loop-matching keywords while preserving 2-character CJK bigrams from `meaningfulTokens`. */
function loopKeywordTokens(text: string): string[] {
  return meaningfulTokens(text).filter(
    (tok) => tok.length >= 3 || (tok.length >= 2 && CJK_CHAR_RE.test(tok)),
  );
}

export type OpenLoopStatus = "active" | "closed" | "expired";

export interface OpenLoopEntry {
  id: string;
  topic: string;
  keywords: string[];
  createdAt: string;
  expiresAt: string;
  status: OpenLoopStatus;
  closedAt: string | null;
  closedReason: string | null;
  lastWovenDate: string | null;
  lastSurfacedDate: string | null;
  turnId: string | null;
  localOnly: true;
}

export interface OpenLoopWriteContext {
  readOutsideText: boolean;
  turnOfferedMcp: boolean;
  visualTaint: boolean;
  audioTaint?: boolean;
  contextPulseTaint?: boolean;
  ownerConfirmed?: boolean;
  provenanceClass?: ProvenanceClass;
  exclusionPolicy?: ExclusionPolicy | null;
  turnId?: string;
}

interface PersistedOpenLoops {
  version: 1;
  localOnly: true;
  loops: OpenLoopEntry[];
  lastProactiveCheckInDate: string | null;
  updatedAt: string;
}

export interface OpenLoopTrackerOptions {
  encryptedStore?: EncryptedStore | null;
  exclusionPolicy?: ExclusionPolicy | null;
  /** Default TTL for soft open loops in days (default 7). */
  defaultTtlDays?: number;
  /** Enable gentle <=1/day proactive check-ins during `idle_at_desk` (default true when invoked). */
  proactiveCheckInEnabled?: boolean;
  now?: () => Date;
}

function isoDateUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function defaultPersisted(now: Date): PersistedOpenLoops {
  return {
    version: 1,
    localOnly: true,
    loops: [],
    lastProactiveCheckInDate: null,
    updatedAt: now.toISOString(),
  };
}

function clonePersisted(state: PersistedOpenLoops): PersistedOpenLoops {
  return {
    ...state,
    loops: state.loops.map((loop) => ({ ...loop, keywords: [...loop.keywords] })),
  };
}

function sanitizeTopic(raw: string, maxChars: number): string {
  const scrubbed = withoutSecrets(raw);
  const cleaned = sanitizeVisualText(scrubbed, maxChars * 2)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[<>[\]`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars).trim() : cleaned;
}

/** Deterministically extracts a sanitized trilingual (EN/JA/ZH) open-loop topic strictly from raw owner text. */
export function extractOpenLoopCandidate(ownerText: string): string | null {
  const trimmed = ownerText.trim();
  const isCjk = CJK_CHAR_RE.test(trimmed);
  const minRawLen = isCjk ? 5 : 10;
  if (trimmed.length < minRawLen || trimmed.length > 500) return null;
  if (PULSE_SMUGGLE_RE.test(trimmed)) return null;
  if (!isFirstPersonOwnerUtterance(trimmed)) return null;
  const hasIntent = OPEN_LOOP_INTENT_RE.test(trimmed);
  const hasTemporal = OPEN_LOOP_TEMPORAL_RE.test(trimmed);
  if (!hasIntent) return null;

  // Pick the most informative sentence containing the open-loop cue (EN + JA/ZH punctuation).
  const sentences = trimmed
    .split(/(?<=[.!?。！？])\s*|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const matched =
    sentences.find((s) => OPEN_LOOP_INTENT_RE.test(s)) ??
    (hasTemporal ? sentences.find((s) => OPEN_LOOP_TEMPORAL_RE.test(s)) : undefined) ??
    trimmed;

  const clean = sanitizeTopic(matched, MAX_LOOP_TOPIC_CHARS);
  const minCleanLen = CJK_CHAR_RE.test(clean) ? 4 : 8;
  if (clean.length < minCleanLen) return null;
  // Require meaningful keywords so vague phrases never become loops.
  const tokens = loopKeywordTokens(clean);
  if (tokens.length < 2) return null;
  return clean;
}

function extractClauseTopic(ownerText: string): string | null {
  return extractOpenLoopCandidate(ownerText);
}

function keywordOverlapRatio(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setB = new Set(b);
  let hits = 0;
  for (const tok of a) {
    if (setB.has(tok)) hits += 1;
  }
  return hits / Math.min(a.length, b.length);
}

/** Null when the text is not a document this version reads (not an object, or another version). */
function parsePersisted(raw: unknown, now: Date): PersistedOpenLoops | null {
  const fallback = defaultPersisted(now);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj["version"] !== 1) return null;
  const loops: OpenLoopEntry[] = [];
  if (Array.isArray(obj["loops"])) {
    for (const item of obj["loops"]) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec["id"] === "string" && /^[a-zA-Z0-9_-]{1,40}$/.test(rec["id"]) ? rec["id"] : null;
      const rawTopic = typeof rec["topic"] === "string" ? rec["topic"] : "";
      if (!id || !rawTopic.trim()) continue;
      if (detectMemoryPoisoning(rawTopic).poisoned || DIRECTIVE_OR_SENSITIVE_LOOP_RE.test(rawTopic)) {
        continue;
      }
      const topic = sanitizeTopic(rawTopic, MAX_LOOP_TOPIC_CHARS);
      if (!topic) continue;
      const status =
        rec["status"] === "active" || rec["status"] === "closed" || rec["status"] === "expired"
          ? rec["status"]
          : "active";
      const createdAt =
        typeof rec["createdAt"] === "string" && Number.isFinite(Date.parse(rec["createdAt"]))
          ? rec["createdAt"]
          : now.toISOString();
      const expiresAt =
        typeof rec["expiresAt"] === "string" && Number.isFinite(Date.parse(rec["expiresAt"]))
          ? rec["expiresAt"]
          : new Date(Date.parse(createdAt) + DEFAULT_OPEN_LOOP_TTL_DAYS * 86_400_000).toISOString();
      const keywords = Array.isArray(rec["keywords"])
        ? rec["keywords"].filter((k): k is string => typeof k === "string" && k.length > 0).slice(0, 12)
        : meaningfulTokens(topic).slice(0, 10);
      loops.push({
        id,
        topic,
        keywords,
        createdAt,
        expiresAt,
        status,
        closedAt: typeof rec["closedAt"] === "string" ? rec["closedAt"] : null,
        closedReason: typeof rec["closedReason"] === "string" ? rec["closedReason"].slice(0, 80) : null,
        lastWovenDate:
          typeof rec["lastWovenDate"] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rec["lastWovenDate"])
            ? rec["lastWovenDate"]
            : null,
        lastSurfacedDate:
          typeof rec["lastSurfacedDate"] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rec["lastSurfacedDate"])
            ? rec["lastSurfacedDate"]
            : null,
        turnId: typeof rec["turnId"] === "string" ? rec["turnId"].slice(0, 120) : null,
        localOnly: true,
      });
    }
  }
  const lastProactiveCheckInDate =
    typeof obj["lastProactiveCheckInDate"] === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(obj["lastProactiveCheckInDate"])
      ? obj["lastProactiveCheckInDate"]
      : null;
  const updatedAt =
    typeof obj["updatedAt"] === "string" && Number.isFinite(Date.parse(obj["updatedAt"]))
      ? obj["updatedAt"]
      : fallback.updatedAt;
  return {
    version: 1,
    localOnly: true,
    loops: loops.slice(-40),
    lastProactiveCheckInDate,
    updatedAt,
  };
}

export class OpenLoopTracker {
  private readonly doc: SealedDocument;
  private readonly now: () => Date;
  private readonly defaultTtlDays: number;
  private exclusionPolicy: ExclusionPolicy | null;
  private proactiveCheckInEnabled: boolean;
  private state: PersistedOpenLoops;
  private loaded = false;
  private previousSnapshot: { turnId: string | null; state: PersistedOpenLoops } | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  /** A rollback is done in memory and not on the disk yet. */
  private unsavedRollback = false;

  constructor(plainFile: string, options: OpenLoopTrackerOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.defaultTtlDays = Math.max(1, options.defaultTtlDays ?? DEFAULT_OPEN_LOOP_TTL_DAYS);
    this.exclusionPolicy = options.exclusionPolicy ?? null;
    this.proactiveCheckInEnabled = options.proactiveCheckInEnabled ?? true;
    this.doc = new SealedDocument(plainFile, options.encryptedStore ?? null, OPEN_LOOPS_SEALED_FILE);
    this.state = defaultPersisted(this.now());
  }

  get sealed(): boolean {
    return this.doc.sealed;
  }

  setExclusionPolicy(policy: ExclusionPolicy | null): void {
    this.exclusionPolicy = policy;
  }

  configure(patch: { proactiveCheckInEnabled?: boolean }): void {
    if (patch.proactiveCheckInEnabled !== undefined) {
      this.proactiveCheckInEnabled = patch.proactiveCheckInEnabled;
    }
  }

  async load(): Promise<OpenLoopEntry[]> {
    const raw = await this.doc.read();
    if (raw !== null) {
      let parsed: PersistedOpenLoops | null;
      try {
        parsed = parsePersisted(JSON.parse(raw), this.now());
      } catch {
        parsed = null;
      }
      if (parsed) {
        this.state = parsed;
      } else {
        // It opened but is not something she can read (damaged, or written by a newer
        // version): she starts empty, and the next save keeps his copy beside the new one.
        this.state = defaultPersisted(this.now());
        this.doc.keepAsideOnNextWrite();
      }
    }
    this.loaded = true;
    this.expireStaleLoops();
    return this.listActive();
  }

  private persist(next: PersistedOpenLoops): Promise<void> {
    const payload = `${JSON.stringify(next, null, 2)}\n`;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(() => this.doc.write(payload));
    return this.writeChain;
  }

  private expireStaleLoops(): boolean {
    const nowMs = this.now().getTime();
    let changed = false;
    for (const loop of this.state.loops) {
      if (loop.status !== "active") continue;
      const expMs = Date.parse(loop.expiresAt);
      if (!Number.isFinite(expMs) || nowMs >= expMs) {
        loop.status = "expired";
        loop.closedAt = new Date(nowMs).toISOString();
        loop.closedReason = "expired";
        changed = true;
      }
    }
    return changed;
  }

  private assertCleanWrite(topic: string, ctx: OpenLoopWriteContext): string {
    if (
      ctx.readOutsideText ||
      ctx.turnOfferedMcp ||
      ctx.visualTaint ||
      ctx.audioTaint === true ||
      ctx.contextPulseTaint === true
    ) {
      const reasons: string[] = [];
      if (ctx.readOutsideText) reasons.push("readOutsideText");
      if (ctx.turnOfferedMcp) reasons.push("turnOfferedMcp");
      if (ctx.visualTaint) reasons.push("visualTaint");
      if (ctx.audioTaint === true) reasons.push("audioTaint");
      if (ctx.contextPulseTaint === true) reasons.push("contextPulseTaint");
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        `OpenLoopTracker write blocked on tainted turn (${reasons.join(", ")}).`,
      );
    }
    const trimmed = topic.trim();
    if (!trimmed) {
      throw new MemoryContractError("POISON_PAYLOAD_BLOCKED", "Empty open loop topic.");
    }
    assertMemoryWriteAllowed({
      text: trimmed,
      source: "learned",
      autonomous: true,
      readOutsideText: ctx.readOutsideText,
      ownerConfirmed: ctx.ownerConfirmed,
      enforcePoisonCheck: true,
      ...(ctx.provenanceClass ? { provenanceClass: ctx.provenanceClass } : {}),
    });
    const poison = detectMemoryPoisoning(trimmed);
    if (poison.poisoned) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Blocked poisoned open loop (${poison.category}): ${poison.reasons[0] ?? "policy violation"}`,
      );
    }
    if (DIRECTIVE_OR_SENSITIVE_LOOP_RE.test(trimmed)) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        "Blocked directive or sensitive phrasing in open loop.",
      );
    }
    const clean = sanitizeTopic(trimmed, MAX_LOOP_TOPIC_CHARS);
    if (!clean || DIRECTIVE_OR_SENSITIVE_LOOP_RE.test(clean)) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        "Open loop contained no safe content after sanitization.",
      );
    }
    const policy = ctx.exclusionPolicy ?? this.exclusionPolicy;
    if (
      policy?.isMemoryExcluded({
        text: clean,
        tags: ["open-loop", "local-only"],
      })
    ) {
      throw new MemoryContractError(
        "PROVENANCE_VIOLATION",
        "Blocked open loop matching ExclusionPolicy.",
      );
    }
    return clean;
  }

  /** Waits for any pending background sealed save to finish cleanly. */
  async flush(): Promise<void> {
    await this.writeChain.catch(() => undefined);
  }

  /** Lists currently active (non-closed, non-expired) open loops, newest first (at most 5). */
  listActive(): OpenLoopEntry[] {
    const changed = this.expireStaleLoops();
    if (changed) void this.persist(this.state).catch(() => undefined);
    return this.state.loops
      .filter((l) => l.status === "active")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((l) => ({ ...l, keywords: [...l.keywords] }));
  }

  /** Lists all recorded open loops (active, closed, expired) for transparency/inspection. */
  listAll(): OpenLoopEntry[] {
    this.expireStaleLoops();
    return this.state.loops.map((l) => ({ ...l, keywords: [...l.keywords] }));
  }

  /**
   * Explicitly records an open loop under full taint, `assertMemoryWriteAllowed`,
   * `detectMemoryPoisoning`, and `ExclusionPolicy` gates. Enforces the active cap of 5.
   */
  async recordLoop(
    topic: string,
    ctx: OpenLoopWriteContext,
    options: { ttlDays?: number } = {},
  ): Promise<OpenLoopEntry> {
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    const cleanTopic = this.assertCleanWrite(topic, ctx);
    const now = this.now();
    const ttlDays = Math.max(1, options.ttlDays ?? this.defaultTtlDays);
    const keywords = loopKeywordTokens(cleanTopic).slice(0, 10);

    const prior = clonePersisted(this.state);
    this.expireStaleLoops();

    // Deduplicate against existing active loops with strong keyword overlap.
    const active = this.state.loops.filter((l) => l.status === "active");
    const duplicate = active.find(
      (existing) =>
        existing.topic.toLowerCase() === cleanTopic.toLowerCase() ||
        keywordOverlapRatio(existing.keywords, keywords) >= 0.7,
    );
    if (duplicate) {
      duplicate.topic = cleanTopic;
      duplicate.keywords = keywords;
      duplicate.expiresAt = new Date(now.getTime() + ttlDays * 86_400_000).toISOString();
      this.state.updatedAt = now.toISOString();
      this.previousSnapshot = { turnId: ctx.turnId ?? null, state: prior };
      await this.persist(this.state);
      return { ...duplicate, keywords: [...duplicate.keywords] };
    }

    // Enforce hard cap of MAX_ACTIVE_OPEN_LOOPS (5): close/evict oldest active loop if full.
    const activeSortedOldest = active.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    while (activeSortedOldest.length >= MAX_ACTIVE_OPEN_LOOPS) {
      const oldest = activeSortedOldest.shift();
      if (oldest) {
        oldest.status = "expired";
        oldest.closedAt = now.toISOString();
        oldest.closedReason = "evicted-cap";
      }
    }

    const entry: OpenLoopEntry = {
      id: `loop-${randomBytes(4).toString("hex")}`,
      topic: cleanTopic,
      keywords,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlDays * 86_400_000).toISOString(),
      status: "active",
      closedAt: null,
      closedReason: null,
      lastWovenDate: null,
      lastSurfacedDate: null,
      turnId: ctx.turnId ?? null,
      localOnly: true,
    };
    this.state.loops.push(entry);
    if (this.state.loops.length > 40) {
      // Trim oldest closed/expired history while keeping all active loops intact.
      const keepActive = this.state.loops.filter((l) => l.status === "active");
      const keepClosed = this.state.loops
        .filter((l) => l.status !== "active")
        .slice(-(40 - keepActive.length));
      this.state.loops = [...keepClosed, ...keepActive];
    }
    this.state.updatedAt = now.toISOString();
    this.previousSnapshot = { turnId: ctx.turnId ?? null, state: prior };
    await this.persist(this.state);
    return { ...entry, keywords: [...entry.keywords] };
  }

  /**
   * Inspects an owner turn:
   * 1. Auto-closes any active open loop the owner just followed up on / resolved.
   * 2. Extracts and persists a new soft open loop if the turn is clean (untainted) and
   *    mentions an owner upcoming event / pending task.
   */
  async processOwnerTurn(
    ownerText: string,
    ctx: OpenLoopWriteContext,
  ): Promise<{
    closedIds: string[];
    created: OpenLoopEntry | null;
    blockedReason?: string;
  }> {
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    const closedIds = await this.checkMentionAndAutoClose(ownerText);

    if (
      ctx.readOutsideText ||
      ctx.turnOfferedMcp ||
      ctx.visualTaint ||
      ctx.audioTaint === true ||
      ctx.contextPulseTaint === true
    ) {
      return { closedIds, created: null, blockedReason: "tainted_turn" };
    }
    // If the user just resolved something in this sentence, don't immediately re-open it as a new loop.
    if (closedIds.length > 0 && RESOLUTION_CUE_RE.test(ownerText)) {
      return { closedIds, created: null };
    }

    const candidate = extractClauseTopic(ownerText);
    if (!candidate) {
      return { closedIds, created: null };
    }

    try {
      const created = await this.recordLoop(candidate, ctx);
      return { closedIds, created };
    } catch (error) {
      if (error instanceof MemoryContractError) {
        return { closedIds, created: null, blockedReason: error.code };
      }
      throw error;
    }
  }

  /**
   * Deterministic pre-LLM owner-text extraction path strictly for `contextPulseTaint`-only
   * turns (`v2-panel-security-qa`). Reads ONLY the human owner's pre-LLM raw text (NEVER
   * assistant `replyText`, NEVER `[context-pulse]`, NEVER `Learner` write-ups), still hard-blocks
   * on non-pulse taint (`nonPulseOutsideText`, `visualTaint`, `audioTaint`, `turnOfferedMcp`),
   * pulse marker smuggling, poisoning, directives, and `ExclusionPolicy`.
   */
  async processDeterministicPreLlmOwnerText(
    rawOwnerText: string,
    options: {
      nonPulseOutsideText?: boolean;
      visualTaint?: boolean;
      audioTaint?: boolean;
      turnOfferedMcp?: boolean;
      exclusionPolicy?: ExclusionPolicy | null;
      turnId?: string;
    } = {},
  ): Promise<{
    closedIds: string[];
    created: OpenLoopEntry | null;
    blockedReason?: string;
  }> {
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    if (PULSE_SMUGGLE_RE.test(rawOwnerText)) {
      return { closedIds: [], created: null, blockedReason: "TAINTED_WRITE_BLOCKED" };
    }
    const closedIds = await this.checkMentionAndAutoClose(rawOwnerText);
    if (
      options.nonPulseOutsideText ||
      options.visualTaint ||
      options.audioTaint ||
      options.turnOfferedMcp
    ) {
      return { closedIds, created: null, blockedReason: "tainted_turn" };
    }
    if (closedIds.length > 0 && RESOLUTION_CUE_RE.test(rawOwnerText)) {
      return { closedIds, created: null };
    }
    const candidate = extractClauseTopic(rawOwnerText);
    if (!candidate) {
      return { closedIds, created: null };
    }
    try {
      const created = await this.recordLoop(candidate, {
        readOutsideText: false,
        turnOfferedMcp: false,
        visualTaint: false,
        audioTaint: false,
        contextPulseTaint: false,
        provenanceClass: "owner_direct",
        exclusionPolicy: options.exclusionPolicy,
        turnId: options.turnId,
      });
      return { closedIds, created };
    } catch (error) {
      if (error instanceof MemoryContractError) {
        return { closedIds, created: null, blockedReason: error.code };
      }
      throw error;
    }
  }

  /**
   * Auto-closes active open loops when the owner mentions them again with resolution phrasing,
   * or follows up on a loop that has already been surfaced/woven.
   */
  async checkMentionAndAutoClose(ownerText: string): Promise<string[]> {
    const trimmed = ownerText.trim();
    if (!trimmed) return [];
    this.expireStaleLoops();
    const active = this.state.loops.filter((l) => l.status === "active");
    if (active.length === 0) return [];

    const turnTokens = loopKeywordTokens(trimmed);
    if (turnTokens.length === 0) return [];
    const hasResolution = RESOLUTION_CUE_RE.test(trimmed);
    const nowIso = this.now().toISOString();
    const closedIds: string[] = [];

    for (const loop of active) {
      const loopTokens = loop.keywords.filter(
        (t) => t.length >= 3 || (t.length >= 2 && CJK_CHAR_RE.test(t)),
      );
      if (loopTokens.length === 0) continue;
      const overlap = keywordOverlapRatio(loopTokens, turnTokens);
      const sharedCount = loopTokens.filter((t) => turnTokens.includes(t)).length;
      const mentioned = sharedCount >= 2 || overlap >= 0.5;
      const wasAlreadySurfaced = loop.lastWovenDate !== null || loop.lastSurfacedDate !== null;
      if (mentioned && (hasResolution || wasAlreadySurfaced)) {
        loop.status = "closed";
        loop.closedAt = nowIso;
        loop.closedReason = hasResolution ? "owner-resolved" : "owner-mentioned";
        closedIds.push(loop.id);
      }
    }

    if (closedIds.length > 0) {
      this.state.updatedAt = nowIso;
      await this.persist(this.state);
    }
    return closedIds;
  }

  /**
   * Formats up to `limit` active open loops for natural weaving inside local `[your notes]`
   * (preferred over proactive interrupts). Returns null when nothing is due or already woven today.
   */
  formatForNotes(
    options: {
      now?: Date;
      limit?: number;
      markWoven?: boolean;
      userAddress?: string;
    } = {},
  ): { text: string; loopIds: string[] } | null {
    const now = options.now ?? this.now();
    const today = isoDateUtc(now);
    const expiredChanged = this.expireStaleLoops();
    const limit = Math.max(1, Math.min(2, options.limit ?? 1));

    const due = this.state.loops
      .filter(
        (l) =>
          l.status === "active" &&
          l.lastWovenDate !== today &&
          l.lastSurfacedDate !== today,
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit);

    if (due.length === 0) {
      if (expiredChanged) void this.persist(this.state).catch(() => undefined);
      return null;
    }

    const userRef = replaceInternalCaptain("Captain", options.userAddress);
    const lines = due.map(
      (loop) =>
        `- (open loop) ${userRef} mentioned earlier: "${sanitizeTopic(loop.topic, MAX_LOOP_CONTEXT_CHARS)}" — follow up warmly only if it fits naturally.`,
    );

    if (options.markWoven !== false) {
      for (const loop of due) {
        loop.lastWovenDate = today;
      }
      this.state.updatedAt = now.toISOString();
      void this.persist(this.state).catch(() => undefined);
    } else if (expiredChanged) {
      void this.persist(this.state).catch(() => undefined);
    }

    return {
      text: lines.join("\n"),
      loopIds: due.map((l) => l.id),
    };
  }

  /**
   * Gentle proactive open-loop check-in via `Initiative`:
   * - Strictly gated to `idle_at_desk` (never interrupts focus, gaming, voice, or away).
   * - Strictly capped at `<= 1/day` across all open loops.
   * - Skips loops already woven into conversation today or younger than `minAgeHours` (default 6 h).
   */
  async maybeRaiseProactiveCheckIn(
    initiative: Initiative,
    signals: AttentionSignals,
    options: {
      enabled?: boolean;
      minAgeHours?: number;
      userAddress?: string;
    } = {},
  ): Promise<{ raised: boolean; loop?: OpenLoopEntry; reason: string }> {
    const enabled = options.enabled ?? this.proactiveCheckInEnabled;
    if (!enabled) return { raised: false, reason: "disabled" };

    const attentionState = deriveAttentionState(signals);
    if (attentionState !== "idle_at_desk") {
      return { raised: false, reason: `attention:${attentionState}` };
    }

    const now = this.now();
    const nowMs = now.getTime();
    const today = isoDateUtc(now);
    const expiredChanged = this.expireStaleLoops();

    if (this.state.lastProactiveCheckInDate === today) {
      if (expiredChanged) await this.persist(this.state);
      return { raised: false, reason: "daily-cap-reached" };
    }

    const minAgeMs = Math.max(0, options.minAgeHours ?? DEFAULT_OPEN_LOOP_MIN_CHECKIN_HOURS) * 3_600_000;
    const candidate = this.state.loops
      .filter((l) => {
        if (l.status !== "active") return false;
        if (l.lastWovenDate === today || l.lastSurfacedDate === today) return false;
        const createdMs = Date.parse(l.createdAt);
        return Number.isFinite(createdMs) && nowMs - createdMs >= minAgeMs;
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];

    if (!candidate) {
      if (expiredChanged) await this.persist(this.state);
      return { raised: false, reason: "no-due-open-loop" };
    }

    const userRef = replaceInternalCaptain("Captain", options.userAddress);
    const text = `Gentle open-loop check-in: ${userRef} mentioned earlier "${candidate.topic}". Ask briefly and warmly how it is going (one short sentence, zero pressure).`;
    const plain = `Quick check-in: how did "${candidate.topic}" go?`;

    const raised = initiative.raise({
      kind: "routine",
      urgency: "digestible",
      requested: false,
      confidence: 0.65,
      key: `open-loop:${candidate.id}:${today}`,
      text,
      plain,
    });

    if (!raised) {
      if (expiredChanged) await this.persist(this.state);
      return { raised: false, reason: "initiative-deduped" };
    }

    candidate.lastSurfacedDate = today;
    this.state.lastProactiveCheckInDate = today;
    this.state.updatedAt = now.toISOString();
    await this.persist(this.state);
    return {
      raised: true,
      loop: { ...candidate, keywords: [...candidate.keywords] },
      reason: "raised",
    };
  }

  /** Manually closes an open loop by ID. */
  async closeLoop(id: string, reason = "owner-closed"): Promise<boolean> {
    const loop = this.state.loops.find((l) => l.id === id && l.status === "active");
    if (!loop) return false;
    loop.status = "closed";
    loop.closedAt = this.now().toISOString();
    loop.closedReason = reason.slice(0, 80);
    this.state.updatedAt = this.now().toISOString();
    await this.persist(this.state);
    return true;
  }

  /**
   * Reopens a closed open loop (used by Dreaming Journal 1-click Restore).
   * Returns the restored entry or null if the loop does not exist or is already active.
   */
  async reopenLoop(id: string, extendDays = this.defaultTtlDays): Promise<OpenLoopEntry | null> {
    const loop = this.state.loops.find((l) => l.id === id);
    if (!loop || loop.status === "active") return null;
    const now = this.now();
    loop.status = "active";
    loop.closedAt = null;
    loop.closedReason = null;
    const expMs = Date.parse(loop.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= now.getTime()) {
      loop.expiresAt = new Date(
        now.getTime() + Math.max(1, extendDays) * 86_400_000,
      ).toISOString();
    }
    this.state.updatedAt = now.toISOString();
    await this.persist(this.state);
    return { ...loop, keywords: [...loop.keywords] };
  }

  /**
   * Dreaming 2.0 (`SA-4`) auto-closure: closes active open loops when a strictly CLEAN
   * subsequent owner turn clearly resolves the topic. Never accepts tainted turns or
   * untrusted `sourceKind`s (`passive_os_event`, `imported`, `peer_synced`, `vault_rag`).
   */
  async autoCloseFromCleanTurns(
    turns: readonly {
      at: string;
      said: string;
      outside?: boolean;
      tainted?: boolean;
      audioTaint?: boolean;
      contextPulseTaint?: boolean;
      visualTaint?: boolean;
      sourceKind?: string;
    }[],
    now: Date = this.now(),
  ): Promise<Array<{ loop: OpenLoopEntry; sourceTurnAt: string }>> {
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    this.expireStaleLoops();
    const active = this.state.loops.filter((l) => l.status === "active");
    if (active.length === 0 || turns.length === 0) return [];

    const TEMPORAL_NOISE = new Set([
      "today",
      "tomorrow",
      "tonight",
      "week",
      "weekend",
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
      "soon",
      "next",
      "this",
      "morning",
      "afternoon",
      "evening",
      "need",
      "have",
      "got",
      "trying",
      "waiting",
    ]);

    const cleanTurns = turns.filter((t) => {
      if (
        t.outside === true ||
        t.tainted === true ||
        t.audioTaint === true ||
        t.contextPulseTaint === true ||
        t.visualTaint === true
      ) {
        return false;
      }
      if (t.sourceKind !== undefined && t.sourceKind !== "owner_chat") {
        return false;
      }
      const text = t.said.trim();
      if (!text || PULSE_SMUGGLE_RE.test(text) || detectMemoryPoisoning(text).poisoned) {
        return false;
      }
      return RESOLUTION_CUE_RE.test(text);
    });

    if (cleanTurns.length === 0) return [];

    const closed: Array<{ loop: OpenLoopEntry; sourceTurnAt: string }> = [];
    const nowIso = now.toISOString();

    for (const loop of active) {
      const loopCreatedMs = Date.parse(loop.createdAt);
      const loopTokens = loop.keywords.filter(
        (tok) => tok.length >= 3 || (tok.length >= 2 && CJK_CHAR_RE.test(tok)),
      );
      if (loopTokens.length === 0) continue;
      const substantiveLoopTokens = loopTokens.filter((tok) => !TEMPORAL_NOISE.has(tok));
      const matchBase = substantiveLoopTokens.length > 0 ? substantiveLoopTokens : loopTokens;

      for (const turn of cleanTurns) {
        const turnMs = Date.parse(turn.at);
        if (Number.isFinite(loopCreatedMs) && Number.isFinite(turnMs) && turnMs <= loopCreatedMs) {
          continue;
        }
        const turnTokens = loopKeywordTokens(turn.said);
        if (turnTokens.length === 0) continue;
        const turnSet = new Set(turnTokens);
        const sharedSubstantive = matchBase.filter((tok) => turnSet.has(tok)).length;
        const overlap = keywordOverlapRatio(matchBase, turnTokens);
        const resolved =
          sharedSubstantive >= 2 ||
          overlap >= 0.5 ||
          (sharedSubstantive >= 1 && matchBase.length <= 2);
        if (resolved) {
          loop.status = "closed";
          loop.closedAt = nowIso;
          loop.closedReason = "dreaming-resolved";
          closed.push({
            loop: { ...loop, keywords: [...loop.keywords] },
            sourceTurnAt: turn.at,
          });
          break;
        }
      }
    }

    if (closed.length > 0) {
      this.state.updatedAt = nowIso;
      await this.persist(this.state);
    }
    return closed;
  }

  /** Permanently deletes an open loop by ID. */
  async deleteLoop(id: string): Promise<boolean> {
    const before = this.state.loops.length;
    this.state.loops = this.state.loops.filter((l) => l.id !== id);
    if (this.state.loops.length === before) return false;
    this.state.updatedAt = this.now().toISOString();
    this.previousSnapshot = null;
    await this.persist(this.state);
    return true;
  }

  /** Deletes all open loops created at or after `sinceMs` (integrates with "Forget today"). */
  async forgetSince(sinceMs: number): Promise<number> {
    const before = this.state.loops.length;
    this.state.loops = this.state.loops.filter((l) => {
      const createdMs = Date.parse(l.createdAt);
      return Number.isFinite(createdMs) && createdMs < sinceMs;
    });
    const removed = before - this.state.loops.length;
    if (removed > 0) {
      this.state.updatedAt = this.now().toISOString();
      this.previousSnapshot = null;
      await this.persist(this.state);
    }
    return removed;
  }

  /** Clears all open loops completely. */
  async forgetAll(): Promise<void> {
    this.state = defaultPersisted(this.now());
    this.previousSnapshot = null;
    await this.persist(this.state);
  }

  readonly words: WordsKept = listOfWords<OpenLoopEntry>({
    ready: async () => {
      if (this.loaded) return;
      await this.load().catch((error: unknown) => {
        // One that does not open is set aside below, and she goes on without it.
        if (this.doc.hasTransientReadFailure()) throw error;
      });
    },
    // The state before the last change is kept too, for "forget that last message".
    all: () => [...this.state.loops, ...(this.previousSnapshot?.state.loops ?? [])],
    words: (loop) => [loop.topic, ...loop.keywords],
    at: (loop) => loop.createdAt,
    madeOf: (loop, message) =>
      extractOpenLoopCandidate(message)?.toLowerCase() === loop.topic.toLowerCase(),
    remove: (gone) => {
      const left = (loops: OpenLoopEntry[]): OpenLoopEntry[] => loops.filter((l) => !gone.has(l));
      this.state.loops = left(this.state.loops);
      if (this.previousSnapshot) {
        const { state } = this.previousSnapshot;
        this.previousSnapshot.state = { ...state, loops: left(state.loops) };
      }
      this.state.updatedAt = this.now().toISOString();
    },
    save: () => this.persist(this.state),
    unsaved: () => this.unsavedRollback,
    document: () => this.doc,
  });

  /**
   * Atomically reverts the last open-loop mutation (wired to `Brain.forgetLastTurn()`). When that
   * could not be saved it throws, and the same call made again only saves it.
   */
  async rollbackLastTurn(turnId?: string): Promise<boolean> {
    if (this.unsavedRollback) {
      await this.persist(this.state);
      this.unsavedRollback = false;
      return true;
    }
    if (!this.previousSnapshot) return false;
    if (
      turnId !== undefined &&
      this.previousSnapshot.turnId !== null &&
      this.previousSnapshot.turnId !== turnId
    ) {
      return false;
    }
    this.state = clonePersisted(this.previousSnapshot.state);
    this.previousSnapshot = null;
    this.unsavedRollback = true;
    await this.persist(this.state);
    this.unsavedRollback = false;
    return true;
  }
}
