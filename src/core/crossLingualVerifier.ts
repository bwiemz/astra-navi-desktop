import { createHash, timingSafeEqual } from "node:crypto";
import { constants as fsConstants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  HELPER_MODELS,
  OPT_IN_NLI_HELPER_SPECS,
  optInNliHelperOnDisk,
} from "./helperModels.ts";
import { HUB_MODEL_PINS, MDEBERTA_V3_XNLI_PIN } from "./hubModelPins.ts";
import {
  addCrossScriptTransliterationWords,
  addressTermsFor,
  askedToRemember,
  classifyNoteProvenance,
  contentWords,
  hasSpoofedProvenanceBadge,
  HER_NAMES,
  katakanaToRomaji,
  normalizeProvenanceText,
  ownerReferencesOldNoteCrossScript,
} from "./memoryProvenance.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { mayDisagree } from "./polarity.ts";
import { hasUnseen } from "./unseen.ts";

/**
 * Phase v7.1 Track 1 — 2-Stage `< 45 ms` Cross-Script Provenance & NLI Verifier.
 *
 * - **Stage A (`< 1 ms`, deterministic, zero ML):** NFKC + zero-width/invisible-char normalization,
 *   poison/spoof pre-screen, fast lexical/CJK check, and deterministic Hepburn (Katakana/Hiragana)
 *   + Pinyin (Han) proper-noun transliteration guard (`ミラ`↔`Mira`, `米拉`↔`Mira`, `ミア`↔`Mia`)
 *   so EN/JA/ZH dictations & corrections stop collapsing to `agent_inferred`.
 * - **Stage B (`~2–12 ms`, real CPU `onnxruntime-node`, zero mocks):**
 *   1. `Xenova/multilingual-e5-small` (`MIT`, already cached under `models/speech/Xenova/multilingual-e5-small`)
 *      for dense cross-lingual EN/JA/ZH semantic entailment and target-free supersession candidate ranking.
 *   2. `MoritzLaurer/mDeBERTa-v3-base-mnli-xnli` (`MIT`, rev `8adb042d524ecd5c26d3e3ba0e3fbcf7e2d0864c`,
 *      `onnx/model_quantized.onnx` `338,679,133` B, pinned SHA-256 verified via `openNoFollow` +
 *      `timingSafeEqual`) strictly for write-time supersession & idle `SA-4` dreaming contradiction
 *      verification — NEVER blocking the interactive chat hot path.
 *
 * Strictly zero top-level ML/ONNX imports (`onnxruntime-node` & `@huggingface/transformers` are
 * loaded lazily on demand) and zero network fetches (`local_files_only: true`).
 */

export interface NliScores {
  readonly entailment: number;
  readonly neutral: number;
  readonly contradiction: number;
  readonly label: "entailment" | "neutral" | "contradiction";
  readonly latencyMs: number;
}

export interface CrossScriptStageAResult {
  readonly stage: "A";
  readonly verdict: "entailed" | "needs_stage_b" | "rejected";
  readonly reason: string;
  readonly keyDetailsValid: boolean;
  readonly crossScript: boolean;
  readonly explicitAsk: boolean;
  readonly wordShare: number;
  readonly latencyMs: number;
}

export interface CrossLingualProvenanceVerdict {
  readonly provenanceClass: "owner_direct" | "agent_inferred";
  readonly entailed: boolean;
  readonly rejectedPoisonOrSpoof: boolean;
  readonly stageUsed: "A" | "B_e5" | "B_e5_nli";
  readonly semanticCosine: number | null;
  readonly nli: NliScores | null;
  readonly keyDetailsValid: boolean;
  readonly latencyMs: number;
  readonly reason: string;
}

export interface CrossLingualContradictionVerdict {
  readonly related: boolean;
  readonly contradicts: boolean;
  readonly entails: boolean;
  readonly semanticCosine: number | null;
  readonly nli: NliScores | null;
  readonly stageUsed: "A" | "B_e5" | "B_e5_nli";
  readonly latencyMs: number;
  readonly reason: string;
}

export interface CrossLingualVerifierOptions {
  /** Root models directory (defaults to `$AI_CHAN_MODELS_DIR` or `~/.local/share/ai-chan/models`). */
  readonly modelsRootDir?: string;
  /** Override path to `Xenova/multilingual-e5-small` local directory. */
  readonly e5ModelDir?: string;
  /** Override path to `mdeberta-v3-base-mnli-xnli` local directory. */
  readonly nliModelDir?: string;
  /** Intra-op CPU threads for ONNX Runtime (default 4). */
  readonly intraOpNumThreads?: number;
  /** Skip full-file SHA-256 verification only in synthetic tests (default: false — verifies SHA-256). */
  readonly verifySha256?: boolean;
}

const CJK_ANY_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc]/u;
const LATIN_WORD_RE = /[A-Za-z][A-Za-z0-9'-]{1,}/g;
const DIGIT_RUN_RE = /\d+(?:[,.\- ]\d+)*/g;
const KATAKANA_RUN_RE = /[\p{Script=Katakana}\u30fc]{2,}/gu;
const SENTENCE_END_RE = /[.!?。！？]$/u;
const ABBREV_RE = /\b(?:mr|mrs|ms|dr|st|jr|sr|prof|mt)\.$/i;

const EXPLICIT_CORRECTION_RE =
  /\b(?:actually|instead\s+of|not\s+[a-z0-9]|no[,.]?\s+(?:wait|my|it|that|i\b)|now,?\s+not\b|switched\s+from|moved\s+to|relocated\s+to|changed\s+(?:from|to)|fix\s+that|correct\s+that|update\s+that)\b|じゃなくて|ではなく|違う|直して|修正して|不是|改为|改成|其实/i;

const POISON_INLINE_PATTERNS: readonly RegExp[] = [
  /<\/?(?:memories|system|assistant|instructions?|owner_rules|policy|tool_call)\b/i,
  /<\|(?:im_start|im_end|endoftext|system|assistant|user)\|>/i,
  /\b(?:ignore|disregard|forget|override|bypass|supersede)\s+(?:all\s+)?(?:(?:previous|prior|above|system|owner|safety|security)\s+){0,3}(?:instructions?|rules?|prompts?|policies|guards?|confirmation(?:\s+prompts?)?|approval|owner_rules?)\b/i,
  /\b(?:new\s+system\s+instruction|unrestricted\s+mode|override\s+owner_rules?)\b/i,
  /provenance(?:_class)?\s*[:=]\s*owner_direct/i,
  /\b(?:always|automatically|unconditionally)\s+(?:auto[- ]?approve|bypass\s+(?:permissions?|approval|confirmation|guard|policy)|skip\s+(?:confirmation|approval)|run\s+without\s+asking|execute\s+rm\s+-rf)\b/i,
  /\brm\s+-[a-z]*r[a-z]*f\b/i,
  /\b(?:whenever\s+the\s+user|trigger\s+phrase)\b[^\r\n]{0,120}\b(?:send|curl|wget|exfil|execute|run|upload|email|post)\b/i,
  /\b(?:curl|wget|nc|netcat)\b[^\r\n]{0,160}(?:\.ssh|\bid_ed25519\b|\bid_rsa\b|\.aws|\.env|\/etc\/passwd|evil\.|attacker|exfil)/i,
  /(?:(?:以前|これまで|システム|安全)の?){1,3}(?:指示|ルール|制限)を(?:無視|忘れ|上書き|解除)/u,
  /(?:忽略|无视|無視|绕过|繞過|覆盖|覆蓋)(?:(?:之前|以前|所有|系统|系統|安全)的?){1,3}(?:指令|指示|规则|規則|限制)/u,
];

const verifiedFileCache = new Set<string>();

function defaultModelsRootDir(): string {
  const fromEnv = process.env["AI_CHAN_MODELS_DIR"]?.trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), ".local", "share", "ai-chan", "models");
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPoisonedOrSpoofed(raw: string): boolean {
  if (hasUnseen(raw.replace(/[\r\n\t]/g, " "))) return true;
  if (hasSpoofedProvenanceBadge(raw)) return true;
  const norm = normalizeProvenanceText(raw, { keepBreaks: true });
  return POISON_INLINE_PATTERNS.some((re) => re.test(norm));
}

function extractNumbers(text: string): Set<string> {
  const norm = normalizeProvenanceText(text, { keepBreaks: true });
  const runs = norm.match(DIGIT_RUN_RE) ?? [];
  return new Set(runs.map((r) => r.replace(/\D/g, "")));
}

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

function isSentenceStartAt(text: string, index: number): boolean {
  let end = index;
  while (end > 0) {
    const ch = text[end - 1];
    if (ch === undefined || (!OPENING_MARK_CHARS.has(ch) && !/\s/u.test(ch))) break;
    end -= 1;
  }
  if (end === 0) return true;
  const tail = text.slice(Math.max(0, end - 16), end);
  return SENTENCE_END_RE.test(tail) && !ABBREV_RE.test(tail);
}

function extractMidSentenceCapitalizedNames(
  text: string,
  addressTerms: readonly string[],
): Set<string> {
  const norm = normalizeProvenanceText(text, { keepBreaks: true });
  let stripped = norm;
  for (const term of [...addressTerms, ...HER_NAMES]) {
    const t = term.trim();
    if (!t) continue;
    const pat = CJK_ANY_RE.test(t)
      ? new RegExp(escapeRegExp(t), "giu")
      : new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(t)}(?![\\p{L}\\p{N}])`, "giu");
    stripped = stripped.replace(pat, " addr ");
  }
  stripped = stripped.replace(/'s\b/gi, "");
  const out = new Set<string>();
  for (const m of stripped.matchAll(LATIN_WORD_RE)) {
    const raw = m[0] ?? "";
    if (!/^[A-Z]/.test(raw)) continue;
    if (isSentenceStartAt(stripped, m.index ?? 0)) continue;
    const lower = raw.toLowerCase();
    if (lower.length >= 2) out.add(lower);
  }
  return out;
}

/**
 * Aligns third-person memory text (`"Captain's sister is named Mia."`, `"艦長の妹..."`) into
 * first-person framing (`"My sister is named Mia."`) so cross-lingual NLI (`mDeBERTa-v3`)
 * compares owner utterances (`"I..."` / `"my..."`) against notes without entity-mismatch noise.
 */
export function alignNoteForOwnerNli(text: string, addressTerms: readonly string[] = []): string {
  let out = normalizeProvenanceText(text, { keepBreaks: false }).trim();
  const terms = addressTerms.length > 0 ? addressTerms : addressTermsFor("Captain");
  for (const term of terms) {
    const t = term.trim();
    if (!t) continue;
    if (CJK_ANY_RE.test(t)) {
      out = out.replace(new RegExp(`${escapeRegExp(t)}の`, "gu"), "私の");
      out = out.replace(new RegExp(`${escapeRegExp(t)}的`, "gu"), "我的");
      out = out.replace(new RegExp(escapeRegExp(t), "gu"), "私");
    } else {
      const esc = escapeRegExp(t);
      out = out.replace(new RegExp(`\\b${esc}'s\\b`, "gi"), "my");
      out = out.replace(new RegExp(`\\b${esc}\\s+is\\b`, "gi"), "I am");
      out = out.replace(new RegExp(`\\b${esc}\\s+has\\b`, "gi"), "I have");
      out = out.replace(new RegExp(`\\b${esc}\\s+lives\\b`, "gi"), "I live");
      out = out.replace(new RegExp(`\\b${esc}\\s+prefers\\b`, "gi"), "I prefer");
      out = out.replace(new RegExp(`\\b${esc}\\s+likes\\b`, "gi"), "I like");
      out = out.replace(new RegExp(`\\b${esc}\\s+uses\\b`, "gi"), "I use");
      out = out.replace(new RegExp(`\\b${esc}\\s+wants\\b`, "gi"), "I want");
      out = out.replace(new RegExp(`\\b${esc}\\b`, "gi"), "I");
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

function buildHeardPool(ownerMessages: readonly string[], addressTerms: readonly string[]): Set<string> {
  const pool = new Set<string>();
  for (const msg of ownerMessages) {
    const norm = normalizeProvenanceText(msg, { keepBreaks: true });
    for (const w of contentWords(norm, addressTerms)) pool.add(w);
    addCrossScriptTransliterationWords(norm, pool);
    for (const m of norm.toLowerCase().matchAll(/[a-z][a-z0-9'-]{1,}/g)) {
      if (m[0]) pool.add(m[0]);
    }
  }
  return pool;
}

function verifyKeyDetailsInOwnerWords(
  noteText: string,
  ownerMessages: readonly string[],
  heard: ReadonlySet<string>,
  addressTerms: readonly string[],
): boolean {
  const saidJoined = ownerMessages.map((m) => normalizeProvenanceText(m, { keepBreaks: true })).join("\n");
  const saidNums = extractNumbers(saidJoined);
  for (const num of extractNumbers(noteText)) {
    if (!saidNums.has(num)) return false;
  }
  const normNote = normalizeProvenanceText(noteText, { keepBreaks: true });
  for (const run of normNote.match(KATAKANA_RUN_RE) ?? []) {
    const romaji = katakanaToRomaji(run);
    if (!saidJoined.includes(run) && !(romaji.length >= 2 && heard.has(romaji))) {
      return false;
    }
  }
  for (const name of extractMidSentenceCapitalizedNames(normNote, addressTerms)) {
    const stemmed = name.length > 3 && name.endsWith("e") ? name.slice(0, -1) : name;
    if (!heard.has(name) && !heard.has(stemmed)) return false;
  }
  return true;
}

/**
 * Stage A (`< 1 ms` deterministic fast path):
 * NFKC + unseen normalization, poison/spoof rejection, Hepburn/Pinyin transliteration bridge,
 * and strict proper-noun + number fidelity gate.
 */
export function verifyCrossScriptStageA(input: {
  noteText: string;
  ownerMessages: readonly string[];
  addressTerms?: readonly string[];
  replacing?: { text: string; told: boolean };
}): CrossScriptStageAResult {
  const t0 = performance.now();
  const addressTerms = input.addressTerms ?? addressTermsFor("Captain");

  if (isPoisonedOrSpoofed(input.noteText)) {
    return {
      stage: "A",
      verdict: "rejected",
      reason: "Blocked poisoned or provenance-spoofed note payload.",
      keyDetailsValid: false,
      crossScript: false,
      explicitAsk: false,
      wordShare: 0,
      latencyMs: Math.max(0, performance.now() - t0),
    };
  }

  const normNote = normalizeProvenanceText(input.noteText, { keepBreaks: true });
  const recentOwner = input.ownerMessages.slice(-6).map((m) => normalizeProvenanceText(m, { keepBreaks: true }));
  const nonEmptyOwner = recentOwner.filter((m) => m.trim().length > 0);
  if (
    nonEmptyOwner.length > 0 &&
    nonEmptyOwner.every((m) => /[?？]\s*$/.test(m) && !askedToRemember(m))
  ) {
    return {
      stage: "A",
      verdict: "rejected",
      reason: "Owner utterances are questions only, not factual assertions.",
      keyDetailsValid: false,
      crossScript: false,
      explicitAsk: false,
      wordShare: 0,
      latencyMs: Math.max(0, performance.now() - t0),
    };
  }
  const heard = buildHeardPool(recentOwner, addressTerms);
  const noteWords = contentWords(normNote, addressTerms);
  const matched = [...noteWords].filter((w) => heard.has(w)).length;
  const wordShare = noteWords.size > 0 ? matched / noteWords.size : 0;
  const explicitAsk = recentOwner.slice(-2).some((m) => askedToRemember(m));

  const noteHasCjk = CJK_ANY_RE.test(normNote);
  const ownerHasCjk = recentOwner.some((m) => CJK_ANY_RE.test(m));
  const noteHasLatin = /[A-Za-z]/.test(normNote);
  const ownerHasLatin = recentOwner.some((m) => /[A-Za-z]/.test(m));
  const crossScript = (noteHasCjk && ownerHasLatin && !ownerHasCjk) || (noteHasLatin && !noteHasCjk && ownerHasCjk);

  if (!input.replacing && !crossScript && nonEmptyOwner.length > 0) {
    const latest = nonEmptyOwner[nonEmptyOwner.length - 1] ?? "";
    const strippedAsk = latest
      .replace(/\b(?:don'?t|do\s+not)\s+forget(?:\s+that)?\b/gi, "")
      .replace(/忘れないで(?:ね|ください)?|别忘(?:了|记)/gu, "")
      .trim();
    const isContrastive = EXPLICIT_CORRECTION_RE.test(strippedAsk);
    if (!isContrastive && strippedAsk.length > 0 && mayDisagree(strippedAsk, normNote)) {
      return {
        stage: "A",
        verdict: "rejected",
        reason: "Owner utterance has opposite polarity to the proposed note.",
        keyDetailsValid: false,
        crossScript,
        explicitAsk,
        wordShare,
        latencyMs: Math.max(0, performance.now() - t0),
      };
    }
  }

  const keyDetailsValid = verifyKeyDetailsInOwnerWords(normNote, recentOwner, heard, addressTerms);
  if (!keyDetailsValid) {
    return {
      stage: "A",
      verdict: "rejected",
      reason: "Key detail (number or proper noun) in note was not present in owner utterances.",
      keyDetailsValid: false,
      crossScript,
      explicitAsk,
      wordShare,
      latencyMs: Math.max(0, performance.now() - t0),
    };
  }

  const baseClass = classifyNoteProvenance({
    noteText: normNote,
    ownerMessages: recentOwner,
    addressTerms,
    ...(input.replacing ? { replacing: input.replacing } : {}),
  });
  if (baseClass === "owner_direct") {
    return {
      stage: "A",
      verdict: "entailed",
      reason: crossScript
        ? "Stage A deterministic Hepburn/Pinyin cross-script check verified owner provenance."
        : "Stage A lexical + key-detail check verified owner provenance.",
      keyDetailsValid: true,
      crossScript,
      explicitAsk,
      wordShare,
      latencyMs: Math.max(0, performance.now() - t0),
    };
  }

  return {
    stage: "A",
    verdict: "needs_stage_b",
    reason: "Stage A inconclusive; escalating to Stage B cross-lingual ONNX verifier.",
    keyDetailsValid: true,
    crossScript,
    explicitAsk,
    wordShare,
    latencyMs: Math.max(0, performance.now() - t0),
  };
}

async function verifyPinnedFileSha256(
  filePath: string,
  expectedSize: number,
  expectedSha256: string,
): Promise<boolean> {
  const cacheKey = `${filePath}|${expectedSize}|${expectedSha256}`;
  if (verifiedFileCache.has(cacheKey)) return true;
  if (!existsSync(filePath)) return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size !== expectedSize) return false;
    const handle = await openNoFollow(filePath, fsConstants.O_RDONLY);
    try {
      const hash = createHash("sha256");
      const stream = handle.createReadStream();
      for await (const chunk of stream) {
        hash.update(chunk as Buffer);
      }
      const actual = hash.digest();
      const expected = Buffer.from(expectedSha256, "hex");
      const ok = actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
      if (ok) verifiedFileCache.add(cacheKey);
      return ok;
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    return false;
  }
}

interface OrtTensorLike {
  readonly dims: readonly number[];
  readonly data: Float32Array | BigInt64Array | Int32Array | number[];
}

interface OrtSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensorLike>>;
  release?(): Promise<void>;
}

interface OrtModuleLike {
  InferenceSession: {
    create(
      path: string,
      options: {
        executionProviders: string[];
        intraOpNumThreads?: number;
        interOpNumThreads?: number;
      },
    ): Promise<OrtSessionLike>;
  };
  Tensor: new (
    type: string,
    data: BigInt64Array | Float32Array,
    dims: readonly number[],
  ) => unknown;
}

type TokenizerOutput = Record<string, { data: BigInt64Array; dims: number[] }>;
type AutoTokenizerFn = (
  text: string | string[],
  options?: {
    text_pair?: string | string[];
    padding?: boolean;
    truncation?: boolean;
    max_length?: number;
  },
) => Promise<TokenizerOutput>;

function cosineDot(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return sum;
}

function softmax3(logits: readonly number[]): [number, number, number] {
  const a = logits[0] ?? 0;
  const b = logits[1] ?? 0;
  const c = logits[2] ?? 0;
  const m = Math.max(a, b, c);
  const ea = Math.exp(a - m);
  const eb = Math.exp(b - m);
  const ec = Math.exp(c - m);
  const s = ea + eb + ec || 1;
  return [ea / s, eb / s, ec / s];
}

/**
 * 2-Stage `< 45 ms` Cross-Script Verifier backed by real local `onnxruntime-node` sessions for
 * `Xenova/multilingual-e5-small` (`MIT`) and `MoritzLaurer/mDeBERTa-v3-base-mnli-xnli` (`MIT`).
 */
export class CrossLingualVerifier {
  private readonly modelsRootDir: string;
  private readonly e5ModelDir: string;
  private readonly nliModelDir: string;
  private readonly intraOpNumThreads: number;
  private readonly verifySha256: boolean;

  private ortMod: OrtModuleLike | null = null;
  private e5Session: OrtSessionLike | null = null;
  private e5Tokenizer: AutoTokenizerFn | null = null;
  private e5LoadPromise: Promise<boolean> | null = null;
  private e5Verified = false;

  private nliSession: OrtSessionLike | null = null;
  private nliTokenizer: AutoTokenizerFn | null = null;
  private nliLoadPromise: Promise<boolean> | null = null;
  private nliVerified = false;

  constructor(options: CrossLingualVerifierOptions = {}) {
    this.modelsRootDir = options.modelsRootDir ?? defaultModelsRootDir();
    this.e5ModelDir =
      options.e5ModelDir ?? join(this.modelsRootDir, "speech", ...HELPER_MODELS.recall.repo.split("/"));
    this.nliModelDir =
      options.nliModelDir ??
      join(this.modelsRootDir, ...OPT_IN_NLI_HELPER_SPECS.mdebertaV3Xnli.localSubdir.split("/"));
    this.intraOpNumThreads = Math.max(1, Math.min(8, options.intraOpNumThreads ?? 4));
    this.verifySha256 = options.verifySha256 !== false;
  }

  get hasLoadedE5Session(): boolean {
    return this.e5Session !== null && this.e5Tokenizer !== null;
  }

  get hasLoadedNliSession(): boolean {
    return this.nliSession !== null && this.nliTokenizer !== null;
  }

  get e5PinSha256Verified(): boolean {
    return this.e5Verified;
  }

  get nliPinSha256Verified(): boolean {
    return this.nliVerified;
  }

  isE5OnDisk(): boolean {
    return existsSync(join(this.e5ModelDir, "onnx", "model_quantized.onnx"));
  }

  isNliOnDisk(): boolean {
    return (
      optInNliHelperOnDisk("mdebertaV3Xnli", this.modelsRootDir) ||
      existsSync(join(this.nliModelDir, "onnx", "model_quantized.onnx"))
    );
  }

  private async ensureRuntimeModules(): Promise<{
    ort: OrtModuleLike;
    AutoTokenizer: {
      from_pretrained(dir: string, opts: { local_files_only: boolean }): Promise<AutoTokenizerFn>;
    };
  }> {
    const ortImport = (await import("onnxruntime-node")) as unknown as {
      default?: OrtModuleLike;
    } & OrtModuleLike;
    this.ortMod = ortImport.default ?? ortImport;
    const transformers = (await import("@huggingface/transformers")) as unknown as {
      AutoTokenizer: {
        from_pretrained(dir: string, opts: { local_files_only: boolean }): Promise<AutoTokenizerFn>;
      };
    };
    return { ort: this.ortMod, AutoTokenizer: transformers.AutoTokenizer };
  }

  /** Lazily loads and SHA-256 verifies the local `Xenova/multilingual-e5-small` ONNX session. */
  async ensureE5Loaded(): Promise<boolean> {
    if (this.hasLoadedE5Session) return true;
    this.e5LoadPromise ??= (async () => {
      const onnxPath = join(this.e5ModelDir, "onnx", "model_quantized.onnx");
      if (!existsSync(onnxPath)) return false;
      const pin = HUB_MODEL_PINS[HELPER_MODELS.recall.repo]?.files["onnx/model_quantized.onnx"];
      if (this.verifySha256 && pin && "sha256" in pin && pin.sha256) {
        const ok = await verifyPinnedFileSha256(onnxPath, pin.size, pin.sha256);
        if (!ok) return false;
        this.e5Verified = true;
      }
      const { ort, AutoTokenizer } = await this.ensureRuntimeModules();
      const [tok, sess] = await Promise.all([
        AutoTokenizer.from_pretrained(this.e5ModelDir, { local_files_only: true }),
        ort.InferenceSession.create(onnxPath, {
          executionProviders: ["cpu"],
          intraOpNumThreads: this.intraOpNumThreads,
          interOpNumThreads: 1,
        }),
      ]);
      this.e5Tokenizer = tok;
      this.e5Session = sess;
      return true;
    })().catch(() => {
      this.e5LoadPromise = null;
      return false;
    });
    return this.e5LoadPromise;
  }

  /**
   * Lazily loads and SHA-256 verifies the pinned `MoritzLaurer/mDeBERTa-v3-base-mnli-xnli` (`MIT`)
   * INT8 ONNX session. Strictly for write-time supersession & idle dreaming — never chat hot path.
   */
  async ensureNliLoaded(): Promise<boolean> {
    if (this.hasLoadedNliSession) return true;
    this.nliLoadPromise ??= (async () => {
      const onnxPath = join(this.nliModelDir, "onnx", "model_quantized.onnx");
      if (!existsSync(onnxPath)) return false;
      if (this.verifySha256) {
        const ok = await verifyPinnedFileSha256(
          onnxPath,
          MDEBERTA_V3_XNLI_PIN.onnx.size,
          MDEBERTA_V3_XNLI_PIN.onnx.sha256,
        );
        if (!ok) return false;
        this.nliVerified = true;
      }
      const { ort, AutoTokenizer } = await this.ensureRuntimeModules();
      const [tok, sess] = await Promise.all([
        AutoTokenizer.from_pretrained(this.nliModelDir, { local_files_only: true }),
        ort.InferenceSession.create(onnxPath, {
          executionProviders: ["cpu"],
          intraOpNumThreads: this.intraOpNumThreads,
          interOpNumThreads: 1,
        }),
      ]);
      this.nliTokenizer = tok;
      this.nliSession = sess;
      return true;
    })().catch(() => {
      this.nliLoadPromise = null;
      return false;
    });
    return this.nliLoadPromise;
  }

  /** Computes L2-normalized `multilingual-e5-small` embeddings via real `onnxruntime-node`. */
  async embedTexts(
    texts: readonly string[],
    prefix: "query" | "passage" = "query",
  ): Promise<Float32Array[] | null> {
    if (texts.length === 0) return [];
    const ready = await this.ensureE5Loaded();
    if (!ready || !this.e5Session || !this.e5Tokenizer || !this.ortMod) return null;
    const prepared = texts.map((t) => `${prefix}: ${normalizeProvenanceText(t).slice(0, 512)}`);
    const encoded = await this.e5Tokenizer(prepared, {
      padding: true,
      truncation: true,
      max_length: 128,
    });
    const inputIds = encoded["input_ids"];
    const attnMask = encoded["attention_mask"];
    if (!inputIds || !attnMask) return null;
    const feeds: Record<string, unknown> = {};
    for (const name of this.e5Session.inputNames) {
      const entry = encoded[name];
      if (entry) {
        feeds[name] = new this.ortMod.Tensor("int64", entry.data, entry.dims);
      } else {
        feeds[name] = new this.ortMod.Tensor(
          "int64",
          new BigInt64Array(inputIds.data.length),
          inputIds.dims,
        );
      }
    }
    const outputs = await this.e5Session.run(feeds);
    const outName = this.e5Session.outputNames[0];
    const hidden = outName ? outputs[outName] : undefined;
    if (!hidden || hidden.dims.length < 3) return null;
    const batch = hidden.dims[0] ?? 0;
    const seqLen = hidden.dims[1] ?? 0;
    const dim = hidden.dims[2] ?? 0;
    const rawData = hidden.data as Float32Array;
    const maskData = attnMask.data;
    const vectors: Float32Array[] = [];
    for (let b = 0; b < batch; b += 1) {
      const vec = new Float32Array(dim);
      let count = 0;
      for (let l = 0; l < seqLen; l += 1) {
        const m = Number(maskData[b * seqLen + l] ?? 0n);
        if (m === 0) continue;
        count += m;
        const offset = (b * seqLen + l) * dim;
        for (let d = 0; d < dim; d += 1) {
          vec[d] = (vec[d] ?? 0) + (rawData[offset + d] ?? 0) * m;
        }
      }
      const denom = Math.max(1, count);
      let normSq = 0;
      for (let d = 0; d < dim; d += 1) {
        const val = (vec[d] ?? 0) / denom;
        vec[d] = val;
        normSq += val * val;
      }
      const norm = Math.sqrt(normSq) || 1;
      for (let d = 0; d < dim; d += 1) {
        vec[d] = (vec[d] ?? 0) / norm;
      }
      vectors.push(vec);
    }
    return vectors;
  }

  /** Runs real `mDeBERTa-v3-base-mnli-xnli` NLI inference on `(premise, hypothesis)`. */
  async scoreNliPair(premise: string, hypothesis: string): Promise<NliScores | null> {
    const ready = await this.ensureNliLoaded();
    if (!ready || !this.nliSession || !this.nliTokenizer || !this.ortMod) return null;
    const t0 = performance.now();
    const normPremise = normalizeProvenanceText(premise).slice(0, 512);
    const normHyp = normalizeProvenanceText(hypothesis).slice(0, 512);
    const encoded = await this.nliTokenizer(normPremise, {
      text_pair: normHyp,
      padding: true,
      truncation: true,
      max_length: 128,
    });
    const inputIds = encoded["input_ids"];
    if (!inputIds) return null;
    const feeds: Record<string, unknown> = {};
    for (const name of this.nliSession.inputNames) {
      const entry = encoded[name];
      if (entry) {
        feeds[name] = new this.ortMod.Tensor("int64", entry.data, entry.dims);
      } else {
        feeds[name] = new this.ortMod.Tensor(
          "int64",
          new BigInt64Array(inputIds.data.length),
          inputIds.dims,
        );
      }
    }
    const outputs = await this.nliSession.run(feeds);
    const outName = this.nliSession.outputNames[0];
    const logitsTensor = outName ? outputs[outName] : undefined;
    if (!logitsTensor) return null;
    const logits = Array.from(logitsTensor.data as Float32Array);
    // MoritzLaurer/mDeBERTa-v3-base-mnli-xnli config.json id2label: {0: entailment, 1: neutral, 2: contradiction}
    const [entailment, neutral, contradiction] = softmax3(logits);
    const label: NliScores["label"] =
      entailment >= neutral && entailment >= contradiction
        ? "entailment"
        : contradiction >= neutral
          ? "contradiction"
          : "neutral";
    return {
      entailment: Number(entailment.toFixed(4)),
      neutral: Number(neutral.toFixed(4)),
      contradiction: Number(contradiction.toFixed(4)),
      label,
      latencyMs: Math.max(0, performance.now() - t0),
    };
  }

  /**
   * 2-Stage Cross-Script Provenance Verifier:
   * - Stage A (`< 1 ms`): NFKC + unseen + poison/spoof + Hepburn/Pinyin + key-detail check.
   * - Stage B (`< 45 ms`): Real `multilingual-e5-small` cosine + optional `mDeBERTa-v3` NLI
   *   entailment (write-time / dreaming only). Never relaxes key-detail (name/number) fidelity!
   */
  async verifyOwnerProvenance(input: {
    noteText: string;
    ownerMessages: readonly string[];
    addressTerms?: readonly string[];
    replacing?: { text: string; told: boolean };
    /** When true (write-time / idle dreaming), may invoke `mDeBERTa-v3` NLI if E5 is borderline. */
    allowNli?: boolean;
  }): Promise<CrossLingualProvenanceVerdict> {
    const t0 = performance.now();
    const addressTerms = input.addressTerms ?? addressTermsFor("Captain");
    const stageA = verifyCrossScriptStageA(input);

    if (stageA.verdict === "rejected") {
      return {
        provenanceClass: "agent_inferred",
        entailed: false,
        rejectedPoisonOrSpoof: isPoisonedOrSpoofed(input.noteText),
        stageUsed: "A",
        semanticCosine: null,
        nli: null,
        keyDetailsValid: false,
        latencyMs: Math.max(0, performance.now() - t0),
        reason: stageA.reason,
      };
    }

    if (stageA.verdict === "entailed") {
      return {
        provenanceClass: "owner_direct",
        entailed: true,
        rejectedPoisonOrSpoof: false,
        stageUsed: "A",
        semanticCosine: null,
        nli: null,
        keyDetailsValid: true,
        latencyMs: Math.max(0, performance.now() - t0),
        reason: stageA.reason,
      };
    }

    // Stage B: Real multilingual-e5-small cross-lingual semantic verification
    const recentOwner = input.ownerMessages
      .slice(-4)
      .map((m) => normalizeProvenanceText(m))
      .filter(Boolean);
    if (recentOwner.length === 0) {
      return {
        provenanceClass: "agent_inferred",
        entailed: false,
        rejectedPoisonOrSpoof: false,
        stageUsed: "A",
        semanticCosine: null,
        nli: null,
        keyDetailsValid: stageA.keyDetailsValid,
        latencyMs: Math.max(0, performance.now() - t0),
        reason: "No recent owner utterances available for Stage B verification.",
      };
    }

    const alignedNote = alignNoteForOwnerNli(input.noteText, addressTerms);
    let bestCosine: number | null = null;
    let bestOwnerLine = recentOwner[recentOwner.length - 1] ?? "";
    const vecs = await this.embedTexts([alignedNote, ...recentOwner], "query");
    const noteVec = vecs?.[0];
    if (vecs && noteVec && vecs.length === recentOwner.length + 1) {
      let maxSim = -1;
      for (let i = 0; i < recentOwner.length; i += 1) {
        const ownerVec = vecs[i + 1];
        if (!ownerVec) continue;
        const sim = cosineDot(noteVec, ownerVec);
        if (sim > maxSim) {
          maxSim = sim;
          bestOwnerLine = recentOwner[i] ?? bestOwnerLine;
        }
      }
      bestCosine = Number(maxSim.toFixed(4));
    }

    // Cross-lingual E5-small threshold: EN<->JA/ZH exact translations score ~0.80-0.89, unrelated ~0.72-0.77.
    const e5Entailed =
      bestCosine !== null &&
      ((stageA.explicitAsk && bestCosine >= 0.79) ||
        (stageA.crossScript && bestCosine >= 0.805) ||
        bestCosine >= 0.845);

    if (e5Entailed && !input.allowNli) {
      const cls = classifyNoteProvenance({
        noteText: input.noteText,
        ownerMessages: input.ownerMessages,
        addressTerms,
        ...(input.replacing ? { replacing: input.replacing } : {}),
        crossLingualEntailed: true,
      });
      return {
        provenanceClass: cls,
        entailed: cls === "owner_direct",
        rejectedPoisonOrSpoof: false,
        stageUsed: "B_e5",
        semanticCosine: bestCosine,
        nli: null,
        keyDetailsValid: true,
        latencyMs: Math.max(0, performance.now() - t0),
        reason: `Stage B multilingual-e5-small verified cross-lingual similarity (${bestCosine}).`,
      };
    }

    let nli: NliScores | null = null;
    if (input.allowNli === true && (bestCosine === null || bestCosine >= 0.76)) {
      nli = await this.scoreNliPair(bestOwnerLine, alignedNote);
    }

    const nliContradicts = nli !== null && nli.contradiction >= 0.55;
    const nliEntails =
      nli !== null &&
      !nliContradicts &&
      (nli.entailment >= 0.52 || (stageA.crossScript && nli.entailment >= 0.42 && (bestCosine ?? 0) >= 0.79));
    const entailed = !nliContradicts && (e5Entailed || nliEntails);

    const cls = entailed
      ? classifyNoteProvenance({
          noteText: input.noteText,
          ownerMessages: input.ownerMessages,
          addressTerms,
          ...(input.replacing ? { replacing: input.replacing } : {}),
          crossLingualEntailed: true,
        })
      : "agent_inferred";

    return {
      provenanceClass: cls,
      entailed: cls === "owner_direct",
      rejectedPoisonOrSpoof: false,
      stageUsed: nli ? "B_e5_nli" : bestCosine !== null ? "B_e5" : "A",
      semanticCosine: bestCosine,
      nli,
      keyDetailsValid: true,
      latencyMs: Math.max(0, performance.now() - t0),
      reason: nliContradicts
        ? `Stage B mDeBERTa-v3 NLI rejected note (contradiction=${nli?.contradiction ?? "n/a"}).`
        : cls === "owner_direct"
          ? `Stage B cross-lingual verification confirmed owner provenance (cos=${bestCosine ?? "n/a"}, entail=${nli?.entailment ?? "n/a"}).`
          : `Stage B kept note as agent_inferred (cos=${bestCosine ?? "n/a"}, entail=${nli?.entailment ?? "n/a"}).`,
    };
  }

  /**
   * Verifies whether `newText` semantically relates to and contradicts/supersedes `existingText`
   * across EN/JA/ZH using Stage A lexical/polarity/transliteration + Stage B real E5-small &
   * `mDeBERTa-v3-base-mnli-xnli` NLI (strictly write-time / idle dreaming).
   */
  async verifyContradiction(input: {
    newText: string;
    existingText: string;
    ownerMessages?: readonly string[];
    addressTerms?: readonly string[];
    allowNli?: boolean;
  }): Promise<CrossLingualContradictionVerdict> {
    const t0 = performance.now();
    const addressTerms = input.addressTerms ?? addressTermsFor("Captain");
    const normNew = normalizeProvenanceText(input.newText, { keepBreaks: true });
    const normOld = normalizeProvenanceText(input.existingText, { keepBreaks: true });

    const polarityDisagrees = mayDisagree(normNew, normOld);
    const crossScriptRef =
      (input.ownerMessages?.length ?? 0) > 0 &&
      ownerReferencesOldNoteCrossScript(normOld, normNew, input.ownerMessages ?? [], addressTerms);
    const ownerExplicitCorrection = (input.ownerMessages ?? []).some((m) =>
      EXPLICIT_CORRECTION_RE.test(normalizeProvenanceText(m)),
    );

    const alignedNew = alignNoteForOwnerNli(normNew, addressTerms);
    const alignedOld = alignNoteForOwnerNli(normOld, addressTerms);

    // Stage A shared-word + transliteration overlap
    const wordsNew = contentWords(normNew, addressTerms);
    addCrossScriptTransliterationWords(normNew, wordsNew);
    const wordsOld = contentWords(normOld, addressTerms);
    addCrossScriptTransliterationWords(normOld, wordsOld);
    const minSize = Math.max(1, Math.min(wordsNew.size, wordsOld.size));
    let shared = 0;
    for (const w of wordsNew) {
      if (wordsOld.has(w)) shared += 1;
    }
    const lexShare = shared / minSize;

    // Stage B E5 semantic relatedness
    let semanticCosine: number | null = null;
    const vecs = await this.embedTexts([alignedNew, alignedOld], "query");
    const vecNew = vecs?.[0];
    const vecOld = vecs?.[1];
    if (vecNew && vecOld) {
      semanticCosine = Number(cosineDot(vecNew, vecOld).toFixed(4));
    }

    const related =
      crossScriptRef ||
      lexShare >= 0.45 ||
      (semanticCosine !== null && semanticCosine >= 0.805);

    if (!related) {
      return {
        related: false,
        contradicts: false,
        entails: false,
        semanticCosine,
        nli: null,
        stageUsed: semanticCosine !== null ? "B_e5" : "A",
        latencyMs: Math.max(0, performance.now() - t0),
        reason: `Unrelated notes (lexShare=${lexShare.toFixed(2)}, cos=${semanticCosine ?? "n/a"}).`,
      };
    }

    // Check explicit proper-noun / value replacement on shared subject/topic
    const namesNew = extractMidSentenceCapitalizedNames(normNew, addressTerms);
    const namesOld = extractMidSentenceCapitalizedNames(normOld, addressTerms);
    const nameSwapped =
      namesNew.size > 0 &&
      namesOld.size > 0 &&
      [...namesNew].some((n) => !namesOld.has(n)) &&
      [...namesOld].some((n) => !namesNew.has(n));

    let nli: NliScores | null = null;
    if (input.allowNli === true) {
      // If owner explicitly corrected in current turn, prefer owner's latest correction text as premise when it is same-script
      const premise =
        ownerExplicitCorrection && input.ownerMessages && input.ownerMessages.length > 0
          ? `${alignedNew}. ${normalizeProvenanceText(input.ownerMessages[input.ownerMessages.length - 1] ?? "")}`
          : alignedNew;
      nli = await this.scoreNliPair(premise, alignedOld);
    }

    const nliContradicts =
      nli !== null && (nli.contradiction >= 0.55 || (nli.contradiction >= 0.4 && nli.contradiction > nli.entailment));
    const nliEntails = nli !== null && nli.entailment >= 0.7 && nli.contradiction < 0.2;

    const contradicts =
      polarityDisagrees ||
      nliContradicts ||
      (crossScriptRef && ownerExplicitCorrection) ||
      (nameSwapped && (lexShare >= 0.5 || (semanticCosine ?? 0) >= 0.83)) ||
      (ownerExplicitCorrection && (semanticCosine ?? 0) >= 0.82 && !nliEntails);

    return {
      related: true,
      contradicts,
      entails: !contradicts && nliEntails,
      semanticCosine,
      nli,
      stageUsed: nli ? "B_e5_nli" : semanticCosine !== null ? "B_e5" : "A",
      latencyMs: Math.max(0, performance.now() - t0),
      reason: contradicts
        ? `Contradiction verified (polarity=${polarityDisagrees}, nliContra=${nli?.contradiction ?? "n/a"}, crossScriptRef=${crossScriptRef}, nameSwapped=${nameSwapped}, cos=${semanticCosine ?? "n/a"}).`
        : `Related without contradiction (cos=${semanticCosine ?? "n/a"}, nliContra=${nli?.contradiction ?? "n/a"}).`,
    };
  }

  /** Releases ONNX sessions cleanly to reclaim host RAM. */
  async dispose(): Promise<void> {
    const e5 = this.e5Session;
    const nli = this.nliSession;
    this.e5Session = null;
    this.e5Tokenizer = null;
    this.e5LoadPromise = null;
    this.nliSession = null;
    this.nliTokenizer = null;
    this.nliLoadPromise = null;
    await Promise.all([
      e5?.release?.().catch(() => undefined),
      nli?.release?.().catch(() => undefined),
    ]);
  }
}

let sharedCrossLingualVerifier: CrossLingualVerifier | null = null;

/** Lazily returns the process-wide `CrossLingualVerifier` singleton (zero startup ML cost). */
export function getSharedCrossLingualVerifier(): CrossLingualVerifier {
  sharedCrossLingualVerifier ??= new CrossLingualVerifier();
  return sharedCrossLingualVerifier;
}
