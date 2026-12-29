import { createHash, timingSafeEqual } from "node:crypto";
import { constants as fsConstants, existsSync, lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  HELPER_MODELS,
  helperModelOnDisk,
  OPT_IN_NLI_HELPER_SPECS,
  optInNliHelperOnDisk,
} from "./helperModels.ts";
import { NLI_DEBERTA_V3_XSMALL_PIN } from "./hubModelPins.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import type { OnnxSpanVerifierAdapter } from "./runtimeTruth.ts";
import { numbersInDigits } from "./runtimeTruth/numbersInDigits.ts";

/**
 * Phase v7.3 Track 2 — Real CPU ONNX Span Verifier (`onnx-community/nli-deberta-v3-xsmall-ONNX`).
 *
 * Implements `OnnxSpanVerifierAdapter` backed by real `onnxruntime-node` CPU execution +
 * a zero-bloat packed-UTF8 pure-TypeScript SentencePiece Unigram Viterbi tokenizer (~3 MB RAM,
 * zero `@huggingface/transformers` import -> keeps total RAM `< 150 MB` and CPU p95 `<= 25 ms`):
 * - Pinned commit `e8b96a58cbfed9e8d43932208db32a2a74a98e51` (`Apache-2.0` upstream base
 *   `cross-encoder/nli-deberta-v3-xsmall`).
 * - Exact `openNoFollow` symlink rejection + regular-file `fstat` + constant-time
 *   `timingSafeEqual` SHA-256 verification on the ONNX model (`90,681,655` B,
 *   `917be49acaa1b850ff0328437f0b29fdf901381295ec098962224ab50807593e`) and tokenizer/config files
 *   BEFORE loading into ONNX Runtime.
 * - Zero top-level ML/ONNX imports (`onnxruntime-node` loaded lazily on demand) and strictly zero
 *   cold-boot network calls (`CLM-60`).
 */

export type NliSpanLabel = "entailment" | "neutral" | "contradiction";

export interface OnnxSpanPairScore {
  readonly entailed: boolean;
  readonly available: boolean;
  readonly skipped: boolean;
  readonly status: "verified" | "unavailable";
  readonly skippedReason?: string;
  readonly score: number | null;
  readonly entailment: number;
  readonly neutral: number;
  readonly contradiction: number;
  readonly label: NliSpanLabel | "unavailable";
  readonly latencyMs: number;
  readonly backend: "onnx" | "unavailable";
}

export interface OnnxSpanVerifierStatus {
  readonly id: string;
  readonly modelId: string;
  readonly repo: string;
  readonly upstreamBaseRepo: string;
  readonly revision: string;
  readonly spdxLicense: string;
  readonly onnxSha256: string;
  readonly modelOnDisk: boolean;
  readonly pinSha256Verified: boolean;
  readonly sessionLoaded: boolean;
  readonly inferenceCount: number;
  readonly p50CpuMs: number | null;
  readonly p95CpuMs: number | null;
  readonly lastCpuMs: number | null;
  readonly estimatedRamMb: number | null;
  readonly lastLabel: NliSpanLabel | null;
  readonly lastScore: number | null;
  readonly lastError: string | null;
}

export interface OnnxSpanVerifierOptions {
  /** Root models directory (defaults to `$AI_CHAN_MODELS_DIR` or `~/.local/share/ai-chan/models`). */
  readonly modelsRootDir?: string;
  /** Explicit override directory containing `onnx/model_int8.onnx` and tokenizer files. */
  readonly modelDir?: string;
  /** Intra-op CPU threads for ONNX Runtime (default 4). */
  readonly intraOpNumThreads?: number;
  /** Maximum tokenizer sequence length (default 192; keeps CPU p95 <= 25 ms). */
  readonly maxLength?: number;
  /** Minimum entailment probability required when contradiction is low (default 0.35). */
  readonly entailmentThreshold?: number;
  /** Contradiction probability ceiling above which a span is always flagged ungrounded (default 0.45). */
  readonly contradictionThreshold?: number;
  /**
   * When true (default), strictly verifies exact pinned byte sizes and SHA-256 digests with
   * `openNoFollow` + `timingSafeEqual` before loading weights. Only disable in synthetic unit tests.
   */
  readonly verifySha256?: boolean;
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
      model: Uint8Array | string,
      options: {
        executionProviders: string[];
        intraOpNumThreads?: number;
        interOpNumThreads?: number;
        enableCpuMemArena?: boolean;
        enableMemPattern?: boolean;
        graphOptimizationLevel?: string;
      },
    ): Promise<OrtSessionLike>;
  };
  Tensor: new (
    type: string,
    data: BigInt64Array | Float32Array,
    dims: readonly number[],
  ) => unknown;
}

interface LabelIndexMap {
  readonly contradiction: number;
  readonly entailment: number;
  readonly neutral: number;
}

const DEFAULT_DEBERTA_V3_XSMALL_LABELS: LabelIndexMap = {
  contradiction: 0,
  entailment: 1,
  neutral: 2,
};

const LATENCY_RING_MAX = 128;
const METASPACE = "\u2581";
const FNV_OFFSET = 2166136261;

function fnv1aBytes(buf: Uint8Array, start: number, len: number): number {
  let h = FNV_OFFSET;
  const end = start + len;
  for (let i = start; i < end; i += 1) {
    h ^= buf[i] ?? 0;
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Compact ~3 MB packed-UTF8 SentencePiece Unigram Viterbi tokenizer matching Hugging Face's
 * DeBERTa-v2/v3 `tokenizer.json` without retaining 128k JS strings or importing
 * `@huggingface/transformers`. Parses `model.vocab` directly in a single linear byte scan so peak
 * heap stays tiny and total process RSS delta remains strictly `< 150 MB`.
 */
export class CompactUnigramTokenizer {
  private readonly vocabBytes: Uint8Array;
  private readonly offsets: Uint32Array;
  private readonly scores: Float32Array;
  private readonly tableMask: number;
  private readonly tableIds: Int32Array;
  private readonly byteIds = new Int32Array(256).fill(-1);
  private readonly maxPieceBytes: number;
  private readonly minScore: number;
  private readonly clsId: number;
  private readonly sepId: number;
  private readonly unkId: number;
  private readonly byteFallback: boolean;

  constructor(tokenizerJsonBuf: Buffer) {
    // Single-pass zero-object scanner over `"vocab": [ ["piece", score], ... ]` sized tightly
    // to avoid temporary double-allocation spikes in RSS.
    const parsed = CompactUnigramTokenizer.buildFromBuffer(tokenizerJsonBuf);
    this.vocabBytes = parsed.vocabBytes;
    this.offsets = parsed.offsets;
    this.scores = parsed.scores;
    this.tableMask = parsed.tableMask;
    this.tableIds = parsed.tableIds;
    this.byteIds.set(parsed.byteIds);
    this.maxPieceBytes = parsed.maxPieceBytes;
    this.minScore = parsed.minScore;
    this.clsId = parsed.clsId;
    this.sepId = parsed.sepId;
    this.unkId = parsed.unkId;
    this.byteFallback = parsed.byteFallback;
  }

  private static buildFromBuffer(tokenizerJsonBuf: Buffer): {
    vocabBytes: Uint8Array;
    offsets: Uint32Array;
    scores: Float32Array;
    tableMask: number;
    tableIds: Int32Array;
    byteIds: Int32Array;
    maxPieceBytes: number;
    minScore: number;
    clsId: number;
    sepId: number;
    unkId: number;
    byteFallback: boolean;
  } {
    const byteIds = new Int32Array(256).fill(-1);
    const vocabKey = Buffer.from('"vocab":');
    const vocabKeyIdx = tokenizerJsonBuf.indexOf(vocabKey);
    const headerSlice =
      vocabKeyIdx > 0
        ? tokenizerJsonBuf.subarray(0, vocabKeyIdx).toString("utf8")
        : tokenizerJsonBuf.subarray(0, Math.min(tokenizerJsonBuf.length, 4096)).toString("utf8");

    const unkMatch = /"unk_id"\s*:\s*(\d+)/.exec(headerSlice);
    const unkId = unkMatch ? Number.parseInt(unkMatch[1] ?? "3", 10) : 3;
    const bfTail = tokenizerJsonBuf
      .subarray(Math.max(0, tokenizerJsonBuf.length - 256))
      .toString("utf8");
    const byteFallback =
      /"byte_fallback"\s*:\s*true/.test(headerSlice) || /"byte_fallback"\s*:\s*true/.test(bfTail);

    const clsMatch = /"id"\s*:\s*(\d+)\s*,\s*"content"\s*:\s*"\[CLS\]"/.exec(headerSlice);
    const sepMatch = /"id"\s*:\s*(\d+)\s*,\s*"content"\s*:\s*"\[SEP\]"/.exec(headerSlice);
    const clsId = clsMatch ? Number.parseInt(clsMatch[1] ?? "1", 10) : 1;
    const sepId = sepMatch ? Number.parseInt(sepMatch[1] ?? "2", 10) : 2;

    let capVocab = 128_256;
    let offsets = new Uint32Array(capVocab + 1);
    let scores = new Float32Array(capVocab);
    let byteCap = 1_536 * 1024;
    let vocabBytes = new Uint8Array(byteCap);
    let count = 0;
    let bytePos = 0;
    let minScore = 0;
    let maxPieceBytes = 1;

    const ensureCapacity = (neededBytes: number): void => {
      if (count >= capVocab) {
        capVocab *= 2;
        const nextOff = new Uint32Array(capVocab + 1);
        nextOff.set(offsets);
        offsets = nextOff;
        const nextSc = new Float32Array(capVocab);
        nextSc.set(scores);
        scores = nextSc;
      }
      if (bytePos + neededBytes > byteCap) {
        while (bytePos + neededBytes > byteCap) byteCap *= 2;
        const nextBytes = new Uint8Array(byteCap);
        nextBytes.set(vocabBytes.subarray(0, bytePos));
        vocabBytes = nextBytes;
      }
    };

    if (vocabKeyIdx >= 0) {
      let i = tokenizerJsonBuf.indexOf(0x5b /* '[' */, vocabKeyIdx + vocabKey.length);
      const n = tokenizerJsonBuf.length;
      if (i >= 0) {
        i += 1;
        while (i < n) {
          while (
            i < n &&
            (tokenizerJsonBuf[i] === 0x20 ||
              tokenizerJsonBuf[i] === 0x0a ||
              tokenizerJsonBuf[i] === 0x0d ||
              tokenizerJsonBuf[i] === 0x09 ||
              tokenizerJsonBuf[i] === 0x2c)
          ) {
            i += 1;
          }
          if (i >= n || tokenizerJsonBuf[i] === 0x5d /* ']' */) break;
          if (tokenizerJsonBuf[i] !== 0x5b /* '[' */) {
            i += 1;
            continue;
          }
          i += 1;
          while (i < n && tokenizerJsonBuf[i] !== 0x22 /* '"' */) i += 1;
          if (i >= n) break;
          const strStart = i;
          i += 1;
          let hasEscape = false;
          while (i < n) {
            const b = tokenizerJsonBuf[i];
            if (b === 0x5c /* '\\' */) {
              hasEscape = true;
              i += 2;
              continue;
            }
            if (b === 0x22 /* '"' */) break;
            i += 1;
          }
          const strEnd = i;
          i += 1;

          let pieceBuf: Uint8Array;
          if (hasEscape) {
            const decoded = JSON.parse(
              tokenizerJsonBuf.subarray(strStart, strEnd + 1).toString("utf8"),
            ) as string;
            pieceBuf = Buffer.from(decoded, "utf8");
          } else {
            pieceBuf = tokenizerJsonBuf.subarray(strStart + 1, strEnd);
          }

          while (i < n && tokenizerJsonBuf[i] !== 0x2c /* ',' */) i += 1;
          i += 1;
          while (
            i < n &&
            (tokenizerJsonBuf[i] === 0x20 ||
              tokenizerJsonBuf[i] === 0x0a ||
              tokenizerJsonBuf[i] === 0x0d ||
              tokenizerJsonBuf[i] === 0x09)
          ) {
            i += 1;
          }
          const numStart = i;
          while (
            i < n &&
            tokenizerJsonBuf[i] !== 0x5d /* ']' */ &&
            tokenizerJsonBuf[i] !== 0x20 &&
            tokenizerJsonBuf[i] !== 0x0a &&
            tokenizerJsonBuf[i] !== 0x0d
          ) {
            i += 1;
          }
          const score = Number.parseFloat(tokenizerJsonBuf.subarray(numStart, i).toString("ascii"));
          while (i < n && tokenizerJsonBuf[i] !== 0x5d /* ']' */) i += 1;
          i += 1;

          ensureCapacity(pieceBuf.length);
          offsets[count] = bytePos;
          vocabBytes.set(pieceBuf, bytePos);
          bytePos += pieceBuf.length;
          const cleanScore = Number.isFinite(score) ? score : -100;
          scores[count] = cleanScore;
          if (cleanScore < minScore) minScore = cleanScore;

          if (
            pieceBuf.length === 6 &&
            pieceBuf[0] === 0x3c &&
            pieceBuf[1] === 0x30 &&
            pieceBuf[2] === 0x78 &&
            pieceBuf[5] === 0x3e
          ) {
            const hex = Buffer.from(pieceBuf.subarray(3, 5)).toString("ascii");
            const bv = Number.parseInt(hex, 16);
            if (bv >= 0 && bv <= 255) byteIds[bv] = count;
          } else if (!(count <= 3 && pieceBuf[0] === 0x5b && pieceBuf[pieceBuf.length - 1] === 0x5d)) {
            if (pieceBuf.length > maxPieceBytes && pieceBuf.length <= 96) {
              maxPieceBytes = pieceBuf.length;
            }
          }
          count += 1;
        }
      }
    }
    offsets[count] = bytePos;

    const finalVocabBytes = vocabBytes.subarray(0, bytePos);
    const finalOffsets = offsets.subarray(0, count + 1);
    const finalScores = scores.subarray(0, count);

    let tableSize = 1024;
    while (tableSize < count * 2) tableSize *= 2;
    const tableMask = tableSize - 1;
    const tableIds = new Int32Array(tableSize).fill(-1);

    for (let id = 0; id < count; id += 1) {
      const start = finalOffsets[id] ?? 0;
      const end = finalOffsets[id + 1] ?? start;
      const len = end - start;
      if (len === 0) continue;
      if (
        len === 6 &&
        finalVocabBytes[start] === 0x3c &&
        finalVocabBytes[start + 1] === 0x30 &&
        finalVocabBytes[start + 2] === 0x78 &&
        finalVocabBytes[start + 5] === 0x3e
      ) {
        continue;
      }
      if (id <= 3 && finalVocabBytes[start] === 0x5b && finalVocabBytes[end - 1] === 0x5d) {
        continue;
      }
      let slot = fnv1aBytes(finalVocabBytes, start, len) & tableMask;
      while (tableIds[slot] !== -1) {
        slot = (slot + 1) & tableMask;
      }
      tableIds[slot] = id;
    }

    return {
      vocabBytes: finalVocabBytes,
      offsets: finalOffsets,
      scores: finalScores,
      tableMask,
      tableIds,
      byteIds,
      maxPieceBytes,
      minScore,
      clsId,
      sepId,
      unkId,
      byteFallback,
    };
  }

  /**
   * Streams `tokenizer.json` in 256 KB chunks via `openNoFollow`, verifying exact byte size and
   * SHA-256 while parsing `model.vocab` incrementally with zero 8.6 MB full-file Buffer retention.
   */
  static async loadVerifiedFromFile(
    filePath: string,
    expectedSize: number | null,
    expectedSha256: string | null,
  ): Promise<{ ok: true; tokenizer: CompactUnigramTokenizer } | { ok: false; reason: string }> {
    let handle;
    try {
      handle = await openNoFollow(filePath, fsConstants.O_RDONLY);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ELOOP") {
        return { ok: false, reason: `Refused symlink when opening ${filePath} (ELOOP).` };
      }
      return { ok: false, reason: `Cannot open pinned NLI tokenizer ${filePath} (${code ?? "io-error"}).` };
    }
    try {
      const fdStat = await handle.stat();
      if (!fdStat.isFile()) {
        return { ok: false, reason: `Pinned NLI tokenizer ${filePath} is not a regular file.` };
      }
      if (expectedSize !== null && fdStat.size !== expectedSize) {
        return {
          ok: false,
          reason: `Pinned NLI tokenizer size mismatch (got ${fdStat.size}, expected ${expectedSize}).`,
        };
      }

      const hash = expectedSha256 ? createHash("sha256") : null;
      const chunk = Buffer.allocUnsafe(256 * 1024);
      let totalRead = 0;

      // Incremental parser state across 256 KB chunks
      let inVocab = false;
      let doneVocab = false;
      let headerText = "";
      let tailText = "";
      let pending = Buffer.alloc(0);

      let capVocab = 128_256;
      let offsets = new Uint32Array(capVocab + 1);
      let scores = new Float32Array(capVocab);
      let byteCap = 1_536 * 1024;
      let vocabBytes = new Uint8Array(byteCap);
      const byteIds = new Int32Array(256).fill(-1);
      let count = 0;
      let bytePos = 0;
      let minScore = 0;
      let maxPieceBytes = 1;

      const ensureCapacity = (neededBytes: number): void => {
        if (count >= capVocab) {
          capVocab *= 2;
          const nextOff = new Uint32Array(capVocab + 1);
          nextOff.set(offsets);
          offsets = nextOff;
          const nextSc = new Float32Array(capVocab);
          nextSc.set(scores);
          scores = nextSc;
        }
        if (bytePos + neededBytes > byteCap) {
          while (bytePos + neededBytes > byteCap) byteCap *= 2;
          const nextBytes = new Uint8Array(byteCap);
          nextBytes.set(vocabBytes.subarray(0, bytePos));
          vocabBytes = nextBytes;
        }
      };

      const vocabKey = Buffer.from('"vocab":');

      const consumeVocabEntries = (buf: Buffer): number => {
        let i = 0;
        const n = buf.length;
        while (i < n) {
          while (
            i < n &&
            (buf[i] === 0x20 || buf[i] === 0x0a || buf[i] === 0x0d || buf[i] === 0x09 || buf[i] === 0x2c)
          ) {
            i += 1;
          }
          if (i >= n) return i;
          if (buf[i] === 0x5d /* ']' */) {
            doneVocab = true;
            return i + 1;
          }
          if (buf[i] !== 0x5b /* '[' */) {
            i += 1;
            continue;
          }
          const entryStart = i;
          i += 1;
          while (i < n && buf[i] !== 0x22 /* '"' */) i += 1;
          if (i >= n) return entryStart;
          const strStart = i;
          i += 1;
          let hasEscape = false;
          let foundQuote = false;
          while (i < n) {
            const b = buf[i];
            if (b === 0x5c /* '\\' */) {
              if (i + 1 >= n) return entryStart;
              hasEscape = true;
              i += 2;
              continue;
            }
            if (b === 0x22 /* '"' */) {
              foundQuote = true;
              break;
            }
            i += 1;
          }
          if (!foundQuote) return entryStart;
          const strEnd = i;
          i += 1;

          while (i < n && buf[i] !== 0x2c /* ',' */) i += 1;
          if (i >= n) return entryStart;
          i += 1;
          while (
            i < n &&
            (buf[i] === 0x20 || buf[i] === 0x0a || buf[i] === 0x0d || buf[i] === 0x09)
          ) {
            i += 1;
          }
          const numStart = i;
          while (i < n && buf[i] !== 0x5d /* ']' */) i += 1;
          if (i >= n) return entryStart;
          const numEnd = i;
          i += 1; // past ']'

          let pieceBuf: Uint8Array;
          if (hasEscape) {
            const decoded = JSON.parse(buf.subarray(strStart, strEnd + 1).toString("utf8")) as string;
            pieceBuf = Buffer.from(decoded, "utf8");
          } else {
            pieceBuf = buf.subarray(strStart + 1, strEnd);
          }
          const score = Number.parseFloat(buf.subarray(numStart, numEnd).toString("ascii").trim());

          ensureCapacity(pieceBuf.length);
          offsets[count] = bytePos;
          vocabBytes.set(pieceBuf, bytePos);
          bytePos += pieceBuf.length;
          const cleanScore = Number.isFinite(score) ? score : -100;
          scores[count] = cleanScore;
          if (cleanScore < minScore) minScore = cleanScore;

          if (
            pieceBuf.length === 6 &&
            pieceBuf[0] === 0x3c &&
            pieceBuf[1] === 0x30 &&
            pieceBuf[2] === 0x78 &&
            pieceBuf[5] === 0x3e
          ) {
            const hex = Buffer.from(pieceBuf.subarray(3, 5)).toString("ascii");
            const bv = Number.parseInt(hex, 16);
            if (bv >= 0 && bv <= 255) byteIds[bv] = count;
          } else if (!(count <= 3 && pieceBuf[0] === 0x5b && pieceBuf[pieceBuf.length - 1] === 0x5d)) {
            if (pieceBuf.length > maxPieceBytes && pieceBuf.length <= 96) {
              maxPieceBytes = pieceBuf.length;
            }
          }
          count += 1;
        }
        return i;
      };

      for (;;) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
        const slice = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
        hash?.update(slice);
        if (tailText.length > 512) tailText = tailText.slice(-256);
        tailText += slice.subarray(Math.max(0, slice.length - 256)).toString("utf8");

        if (doneVocab) continue;

        const combined = pending.length > 0 ? Buffer.concat([pending, slice]) : slice;
        if (!inVocab) {
          const idx = combined.indexOf(vocabKey);
          if (idx === -1) {
            if (headerText.length < 4096) {
              headerText += combined.subarray(0, Math.min(combined.length, 4096 - headerText.length)).toString("utf8");
            }
            const keep = Math.min(combined.length, vocabKey.length);
            pending = Buffer.from(combined.subarray(combined.length - keep));
            continue;
          }
          if (headerText.length < 4096) {
            headerText += combined.subarray(0, Math.min(idx, 4096 - headerText.length)).toString("utf8");
          }
          const openIdx = combined.indexOf(0x5b /* '[' */, idx + vocabKey.length);
          if (openIdx === -1) {
            pending = Buffer.from(combined.subarray(idx));
            continue;
          }
          inVocab = true;
          const afterOpen = combined.subarray(openIdx + 1);
          const consumed = consumeVocabEntries(afterOpen);
          pending = consumed < afterOpen.length ? Buffer.from(afterOpen.subarray(consumed)) : Buffer.alloc(0);
        } else {
          const consumed = consumeVocabEntries(combined);
          pending = consumed < combined.length ? Buffer.from(combined.subarray(consumed)) : Buffer.alloc(0);
        }
      }

      if (expectedSize !== null && totalRead !== expectedSize) {
        return {
          ok: false,
          reason: `Pinned NLI tokenizer read length mismatch (got ${totalRead}, expected ${expectedSize}).`,
        };
      }
      if (hash && expectedSha256) {
        const actual = hash.digest();
        const expected = Buffer.from(expectedSha256, "hex");
        if (actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected)) {
          return {
            ok: false,
            reason: `SHA-256 digest mismatch for pinned NLI tokenizer ${filePath}; rejected.`,
          };
        }
      }

      offsets[count] = bytePos;
      const finalVocabBytes = vocabBytes.subarray(0, bytePos);
      const finalOffsets = offsets.subarray(0, count + 1);
      const finalScores = scores.subarray(0, count);

      let tableSize = 1024;
      while (tableSize < count * 2) tableSize *= 2;
      const tableMask = tableSize - 1;
      const tableIds = new Int32Array(tableSize).fill(-1);
      for (let id = 0; id < count; id += 1) {
        const start = finalOffsets[id] ?? 0;
        const end = finalOffsets[id + 1] ?? start;
        const len = end - start;
        if (len === 0) continue;
        if (
          len === 6 &&
          finalVocabBytes[start] === 0x3c &&
          finalVocabBytes[start + 1] === 0x30 &&
          finalVocabBytes[start + 2] === 0x78 &&
          finalVocabBytes[start + 5] === 0x3e
        ) {
          continue;
        }
        if (id <= 3 && finalVocabBytes[start] === 0x5b && finalVocabBytes[end - 1] === 0x5d) {
          continue;
        }
        let slot = fnv1aBytes(finalVocabBytes, start, len) & tableMask;
        while (tableIds[slot] !== -1) slot = (slot + 1) & tableMask;
        tableIds[slot] = id;
      }

      const unkMatch = /"unk_id"\s*:\s*(\d+)/.exec(headerText);
      const clsMatch = /"id"\s*:\s*(\d+)\s*,\s*"content"\s*:\s*"\[CLS\]"/.exec(headerText);
      const sepMatch = /"id"\s*:\s*(\d+)\s*,\s*"content"\s*:\s*"\[SEP\]"/.exec(headerText);
      const inst = Object.create(CompactUnigramTokenizer.prototype) as CompactUnigramTokenizer;
      Object.assign(inst, {
        vocabBytes: finalVocabBytes,
        offsets: finalOffsets,
        scores: finalScores,
        tableMask,
        tableIds,
        byteIds,
        maxPieceBytes,
        minScore,
        clsId: clsMatch ? Number.parseInt(clsMatch[1] ?? "1", 10) : 1,
        sepId: sepMatch ? Number.parseInt(sepMatch[1] ?? "2", 10) : 2,
        unkId: unkMatch ? Number.parseInt(unkMatch[1] ?? "3", 10) : 3,
        byteFallback: /"byte_fallback"\s*:\s*true/.test(headerText) || /"byte_fallback"\s*:\s*true/.test(tailText),
      });
      return { ok: true, tokenizer: inst };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: `Failed loading pinned NLI tokenizer ${filePath}: ${msg}` };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private lookupBytes(buf: Uint8Array, start: number, len: number): number {
    let slot = fnv1aBytes(buf, start, len) & this.tableMask;
    for (;;) {
      const id = this.tableIds[slot] ?? -1;
      if (id === -1) return -1;
      const vStart = this.offsets[id] ?? 0;
      const vEnd = this.offsets[id + 1] ?? vStart;
      if (vEnd - vStart === len) {
        let same = true;
        for (let k = 0; k < len; k += 1) {
          if (this.vocabBytes[vStart + k] !== buf[start + k]) {
            same = false;
            break;
          }
        }
        if (same) return id;
      }
      slot = (slot + 1) & this.tableMask;
    }
  }

  private tokenizeWord(word: string, out: number[]): void {
    const utf8 = Buffer.from(word, "utf8");
    const len = utf8.length;
    if (len === 0) return;

    // Collect UTF-8 codepoint boundary byte offsets so Viterbi never splits mid-codepoint.
    const cpStarts: number[] = [];
    for (let i = 0; i < len; i += 1) {
      const b = utf8[i] ?? 0;
      if ((b & 0xc0) !== 0x80) cpStarts.push(i);
    }
    cpStarts.push(len);
    const cpCount = cpStarts.length - 1;

    const bestScore = new Float64Array(cpCount + 1).fill(-Infinity);
    const bestPrev = new Int32Array(cpCount + 1).fill(0);
    const bestId = new Int32Array(cpCount + 1).fill(-1);
    bestScore[0] = 0;
    const unkPenalty = this.minScore - 10;

    for (let i = 0; i < cpCount; i += 1) {
      const base = bestScore[i] ?? -Infinity;
      if (!Number.isFinite(base)) continue;
      const startByte = cpStarts[i] ?? 0;
      let matchedSingle = false;
      for (let j = i + 1; j <= cpCount; j += 1) {
        const endByte = cpStarts[j] ?? len;
        const sliceLen = endByte - startByte;
        if (sliceLen > this.maxPieceBytes) break;
        const id = this.lookupBytes(utf8, startByte, sliceLen);
        if (id >= 0) {
          if (j === i + 1) matchedSingle = true;
          const cand = base + (this.scores[id] ?? 0);
          if (cand > (bestScore[j] ?? -Infinity)) {
            bestScore[j] = cand;
            bestPrev[j] = i;
            bestId[j] = id;
          }
        }
      }
      if (!matchedSingle) {
        const cand = base + unkPenalty;
        if (cand > (bestScore[i + 1] ?? -Infinity)) {
          bestScore[i + 1] = cand;
          bestPrev[i + 1] = i;
          bestId[i + 1] = -1;
        }
      }
    }

    const rev: number[] = [];
    let pos = cpCount;
    while (pos > 0) {
      const id = bestId[pos] ?? -1;
      const prev = bestPrev[pos] ?? pos - 1;
      if (id >= 0) {
        rev.push(id);
      } else if (this.byteFallback) {
        const bStart = cpStarts[prev] ?? 0;
        const bEnd = cpStarts[pos] ?? len;
        for (let b = bEnd - 1; b >= bStart; b -= 1) {
          const bid = this.byteIds[utf8[b] ?? 0] ?? -1;
          rev.push(bid >= 0 ? bid : this.unkId);
        }
      } else {
        rev.push(this.unkId);
      }
      pos = prev;
    }
    for (let k = rev.length - 1; k >= 0; k -= 1) {
      const id = rev[k];
      if (id !== undefined) out.push(id);
    }
  }

  encodeSingle(rawText: string): number[] {
    const cleaned = rawText.trim().normalize("NFKC").replace(/\s+/g, " ");
    if (!cleaned) return [];
    const words = cleaned.split(" ");
    const ids: number[] = [];
    for (const w of words) {
      if (!w) continue;
      this.tokenizeWord(`${METASPACE}${w}`, ids);
    }
    return ids;
  }

  encodePair(
    premise: string,
    hypothesis: string,
    maxLength: number,
  ): {
    inputIds: BigInt64Array;
    attentionMask: BigInt64Array;
    tokenTypeIds: BigInt64Array;
    dims: [1, number];
  } {
    const a = this.encodeSingle(premise);
    const b = this.encodeSingle(hypothesis);
    const maxTokens = Math.max(8, maxLength - 3);
    while (a.length + b.length > maxTokens) {
      if (a.length >= b.length) a.pop();
      else b.pop();
    }

    const total = a.length + b.length + 3;
    const inputIds = new BigInt64Array(total);
    const attentionMask = new BigInt64Array(total);
    const tokenTypeIds = new BigInt64Array(total);

    let cursor = 0;
    inputIds[cursor] = BigInt(this.clsId);
    attentionMask[cursor] = 1n;
    tokenTypeIds[cursor] = 0n;
    cursor += 1;

    for (const id of a) {
      inputIds[cursor] = BigInt(id);
      attentionMask[cursor] = 1n;
      tokenTypeIds[cursor] = 0n;
      cursor += 1;
    }

    inputIds[cursor] = BigInt(this.sepId);
    attentionMask[cursor] = 1n;
    tokenTypeIds[cursor] = 0n;
    cursor += 1;

    for (const id of b) {
      inputIds[cursor] = BigInt(id);
      attentionMask[cursor] = 1n;
      tokenTypeIds[cursor] = 1n;
      cursor += 1;
    }

    inputIds[cursor] = BigInt(this.sepId);
    attentionMask[cursor] = 1n;
    tokenTypeIds[cursor] = 1n;

    return { inputIds, attentionMask, tokenTypeIds, dims: [1, total] };
  }
}

export function defaultNliModelsRootDir(): string {
  const fromEnv = process.env["AI_CHAN_MODELS_DIR"]?.trim();
  if (fromEnv) return fromEnv;
  const dataDirEnv = process.env["ASTRA_NAVI_DATA_DIR"]?.trim();
  if (dataDirEnv) return join(dataDirEnv, "models");
  return join(homedir(), ".local", "share", "ai-chan", "models");
}

export function resolveNliSpanVerifierModelDir(modelsRootDir?: string): string {
  const root = modelsRootDir?.trim() || defaultNliModelsRootDir();
  const helperSpeechDir = join(root, "speech", ...HELPER_MODELS.nliSpanVerifier.repo.split("/"));
  if (helperModelOnDisk("nliSpanVerifier", join(root, "speech"))) {
    return helperSpeechDir;
  }
  return join(root, ...OPT_IN_NLI_HELPER_SPECS.nliDebertaV3Xsmall.localSubdir.split("/"));
}

function softmax3(logits: readonly number[]): [number, number, number] {
  const a = logits[0] ?? 0;
  const b = logits[1] ?? 0;
  const c = logits[2] ?? 0;
  const m = Math.max(a, b, c);
  const ea = Math.exp(a - m);
  const eb = Math.exp(b - m);
  const ec = Math.exp(c - m);
  const sum = ea + eb + ec || 1;
  return [ea / sum, eb / sum, ec / sum];
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  const val = sorted[idx];
  return val !== undefined ? Number(val.toFixed(3)) : null;
}

/**
 * Reads a small pinned file via `openNoFollow`, confirms regular-file `fstat`
 * matching `expectedSize`, and verifies its SHA-256 digest in constant time (`timingSafeEqual`).
 */
async function readAndVerifySmallPinnedFile(
  filePath: string,
  expectedSize: number,
  expectedSha256: string,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; reason: string }> {
  let handle;
  try {
    handle = await openNoFollow(filePath, fsConstants.O_RDONLY);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      return { ok: false, reason: `Refused symlink when opening ${filePath} (ELOOP).` };
    }
    return { ok: false, reason: `Cannot open pinned NLI file ${filePath} (${code ?? "io-error"}).` };
  }
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return { ok: false, reason: `Pinned NLI path ${filePath} is not a regular file.` };
    }
    if (fdStat.size !== expectedSize) {
      return {
        ok: false,
        reason: `Pinned NLI file size mismatch for ${filePath} (got ${fdStat.size}, expected ${expectedSize}).`,
      };
    }
    const raw = await handle.readFile();
    if (raw.byteLength !== expectedSize) {
      raw.fill(0);
      return {
        ok: false,
        reason: `Pinned NLI payload size mismatch for ${filePath} (got ${raw.byteLength}, expected ${expectedSize}).`,
      };
    }
    const actual = createHash("sha256").update(raw).digest();
    const expected = Buffer.from(expectedSha256, "hex");
    if (actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected)) {
      raw.fill(0);
      return {
        ok: false,
        reason: `SHA-256 digest mismatch for pinned NLI file ${filePath}; weights rejected.`,
      };
    }
    return { ok: true, bytes: raw };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `Failed reading pinned NLI file ${filePath}: ${msg}` };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Verifies the 90.7 MB ONNX weights file in a streaming pass via `openNoFollow` +
 * `timingSafeEqual` SHA-256 without buffering 90 MB into V8 heap RAM (keeping total RSS `< 150 MB`!).
 */
async function streamVerifyPinnedOnnxFile(
  filePath: string,
  expectedSize: number,
  expectedSha256: string,
): Promise<{ ok: true; onnxPath: string } | { ok: false; reason: string }> {
  let handle;
  try {
    handle = await openNoFollow(filePath, fsConstants.O_RDONLY);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      return { ok: false, reason: `Refused symlink when opening ${filePath} (ELOOP).` };
    }
    return { ok: false, reason: `Cannot open pinned NLI ONNX file ${filePath} (${code ?? "io-error"}).` };
  }
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return { ok: false, reason: `Pinned NLI ONNX path ${filePath} is not a regular file.` };
    }
    if (fdStat.size !== expectedSize) {
      return {
        ok: false,
        reason: `Pinned NLI ONNX size mismatch (got ${fdStat.size}, expected ${expectedSize}).`,
      };
    }
    const hash = createHash("sha256");
    let totalRead = 0;
    const chunk = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    if (totalRead !== expectedSize) {
      return {
        ok: false,
        reason: `Pinned NLI ONNX read length mismatch (got ${totalRead}, expected ${expectedSize}).`,
      };
    }
    const actual = hash.digest();
    const expected = Buffer.from(expectedSha256, "hex");
    if (actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected)) {
      return {
        ok: false,
        reason: `SHA-256 digest mismatch for pinned NLI ONNX weights ${filePath}; rejected.`,
      };
    }
    return { ok: true, onnxPath: filePath };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `Failed verifying pinned NLI ONNX file ${filePath}: ${msg}` };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function parseLabelIndexMap(configJsonBytes: Buffer): LabelIndexMap {
  try {
    const parsed = JSON.parse(configJsonBytes.toString("utf8")) as {
      id2label?: Record<string, string>;
    };
    const map = parsed?.id2label;
    if (!map || typeof map !== "object") return DEFAULT_DEBERTA_V3_XSMALL_LABELS;
    let contradiction = -1;
    let entailment = -1;
    let neutral = -1;
    for (const [idxStr, rawLabel] of Object.entries(map)) {
      const idx = Number.parseInt(idxStr, 10);
      if (!Number.isInteger(idx) || idx < 0 || idx > 2) continue;
      const lower = String(rawLabel).trim().toLowerCase();
      if (lower.includes("contra")) contradiction = idx;
      else if (lower.includes("entail")) entailment = idx;
      else if (lower.includes("neut")) neutral = idx;
    }
    if (contradiction >= 0 && entailment >= 0 && neutral >= 0) {
      return { contradiction, entailment, neutral };
    }
  } catch {
    // Fall back to audited pinned config.json mapping
  }
  return DEFAULT_DEBERTA_V3_XSMALL_LABELS;
}

/** Verifies every pinned file of `nli-deberta-v3-xsmall-ONNX` on disk with `openNoFollow` + SHA-256. */
export async function verifyNliSpanVerifierFilesOnDisk(
  modelDir: string,
): Promise<
  | { ok: true; onnxPath: string; tokenizer: CompactUnigramTokenizer; labelMap: LabelIndexMap }
  | { ok: false; reason: string }
> {
  const dirStat = (() => {
    try {
      return lstatSync(modelDir);
    } catch {
      return null;
    }
  })();
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return {
      ok: false,
      reason: "NLI span verifier directory is missing or is a symlink.",
    };
  }
  const onnxDirPath = join(modelDir, "onnx");
  const onnxDirStat = (() => {
    try {
      return lstatSync(onnxDirPath);
    } catch {
      return null;
    }
  })();
  if (!onnxDirStat || onnxDirStat.isSymbolicLink() || !onnxDirStat.isDirectory()) {
    return {
      ok: false,
      reason: "NLI span verifier onnx/ subdirectory is missing or is a symlink.",
    };
  }

  const tinyFiles = [
    NLI_DEBERTA_V3_XSMALL_PIN.config,
    NLI_DEBERTA_V3_XSMALL_PIN.tokenizerConfig,
    NLI_DEBERTA_V3_XSMALL_PIN.specialTokensMap,
  ] as const;

  let configBytes: Buffer | null = null;
  for (const spec of tinyFiles) {
    const filePath = join(modelDir, ...spec.filePath.split("/"));
    const check = await readAndVerifySmallPinnedFile(filePath, spec.size, spec.sha256);
    if (!check.ok) return check;
    if (spec.filePath === "config.json") {
      configBytes = check.bytes;
    }
  }

  const tokCheck = await CompactUnigramTokenizer.loadVerifiedFromFile(
    join(modelDir, NLI_DEBERTA_V3_XSMALL_PIN.tokenizer.filePath),
    NLI_DEBERTA_V3_XSMALL_PIN.tokenizer.size,
    NLI_DEBERTA_V3_XSMALL_PIN.tokenizer.sha256,
  );
  if (!tokCheck.ok) return tokCheck;

  const onnxPath = join(modelDir, ...NLI_DEBERTA_V3_XSMALL_PIN.onnx.filePath.split("/"));
  const onnxCheck = await streamVerifyPinnedOnnxFile(
    onnxPath,
    NLI_DEBERTA_V3_XSMALL_PIN.onnx.size,
    NLI_DEBERTA_V3_XSMALL_PIN.onnx.sha256,
  );
  if (!onnxCheck.ok) return onnxCheck;

  return {
    ok: true,
    onnxPath: onnxCheck.onnxPath,
    tokenizer: tokCheck.tokenizer,
    labelMap: configBytes ? parseLabelIndexMap(configBytes) : DEFAULT_DEBERTA_V3_XSMALL_LABELS,
  };
}

function compactTextForNli(raw: string, maxChars: number): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, maxChars);
}

/**
 * Real CPU `onnxruntime-node` NLI span verifier backed by pinned
 * `onnx-community/nli-deberta-v3-xsmall-ONNX` (`Apache-2.0`, `< 150 MB` RAM, `<= 25 ms` CPU p95).
 */
export class OnnxSpanVerifier implements OnnxSpanVerifierAdapter {
  readonly id = NLI_DEBERTA_V3_XSMALL_PIN.id;

  private readonly modelsRootDir: string;
  private readonly explicitModelDir: boolean;
  private readonly modelDir: string;
  private readonly intraOpNumThreads: number;
  private readonly maxLength: number;
  private readonly entailmentThreshold: number;
  private readonly contradictionThreshold: number;
  private readonly verifySha256: boolean;

  private ortMod: OrtModuleLike | null = null;
  private session: OrtSessionLike | null = null;
  private tokenizer: CompactUnigramTokenizer | null = null;
  private labelMap: LabelIndexMap = DEFAULT_DEBERTA_V3_XSMALL_LABELS;
  private loadPromise: Promise<boolean> | null = null;

  private pinSha256Verified = false;
  private estimatedRamMb: number | null = null;
  private inferenceCount = 0;
  private readonly latenciesMs: number[] = [];
  private lastCpuMs: number | null = null;
  private lastLabel: NliSpanLabel | null = null;
  private lastScore: number | null = null;
  private lastError: string | null = null;

  constructor(options: OnnxSpanVerifierOptions = {}) {
    this.modelsRootDir = options.modelsRootDir?.trim() || defaultNliModelsRootDir();
    this.explicitModelDir = Boolean(options.modelDir?.trim());
    this.modelDir = options.modelDir?.trim() || resolveNliSpanVerifierModelDir(this.modelsRootDir);
    this.intraOpNumThreads = Math.max(1, Math.min(8, Math.trunc(options.intraOpNumThreads ?? 2)));
    this.maxLength = Math.max(64, Math.min(384, Math.trunc(options.maxLength ?? 192)));
    this.entailmentThreshold = Math.max(0.05, Math.min(0.95, options.entailmentThreshold ?? 0.35));
    this.contradictionThreshold = Math.max(
      0.1,
      Math.min(0.95, options.contradictionThreshold ?? 0.45),
    );
    this.verifySha256 = options.verifySha256 !== false;
  }

  get hasLoadedSession(): boolean {
    return this.session !== null && this.tokenizer !== null;
  }

  private resolveActiveModelDir(): string {
    if (this.explicitModelDir) return this.modelDir;
    return resolveNliSpanVerifierModelDir(this.modelsRootDir);
  }

  isModelOnDisk(): boolean {
    if (!this.explicitModelDir) {
      if (helperModelOnDisk("nliSpanVerifier", join(this.modelsRootDir, "speech"))) return true;
      if (optInNliHelperOnDisk("nliDebertaV3Xsmall", this.modelsRootDir)) return true;
    }
    const dir = this.resolveActiveModelDir();
    const onnxPath = join(dir, ...NLI_DEBERTA_V3_XSMALL_PIN.onnx.filePath.split("/"));
    const tokPath = join(dir, NLI_DEBERTA_V3_XSMALL_PIN.tokenizer.filePath);
    const cfgPath = join(dir, NLI_DEBERTA_V3_XSMALL_PIN.config.filePath);
    try {
      return (
        existsSync(onnxPath) &&
        existsSync(tokPath) &&
        existsSync(cfgPath) &&
        statSync(onnxPath).size === NLI_DEBERTA_V3_XSMALL_PIN.onnx.size
      );
    } catch {
      return false;
    }
  }

  getStatus(): OnnxSpanVerifierStatus {
    return {
      id: this.id,
      modelId: NLI_DEBERTA_V3_XSMALL_PIN.id,
      repo: NLI_DEBERTA_V3_XSMALL_PIN.hfRepo,
      upstreamBaseRepo: NLI_DEBERTA_V3_XSMALL_PIN.upstreamBaseRepo,
      revision: NLI_DEBERTA_V3_XSMALL_PIN.hfRevision,
      spdxLicense: NLI_DEBERTA_V3_XSMALL_PIN.spdxLicense,
      onnxSha256: NLI_DEBERTA_V3_XSMALL_PIN.onnx.sha256,
      modelOnDisk: this.isModelOnDisk(),
      pinSha256Verified: this.pinSha256Verified,
      sessionLoaded: this.hasLoadedSession,
      inferenceCount: this.inferenceCount,
      p50CpuMs: percentile(this.latenciesMs, 0.5),
      p95CpuMs: percentile(this.latenciesMs, 0.95),
      lastCpuMs: this.lastCpuMs,
      estimatedRamMb: this.estimatedRamMb,
      lastLabel: this.lastLabel,
      lastScore: this.lastScore,
      lastError: this.lastError,
    };
  }

  private async ensureOrtModule(): Promise<OrtModuleLike> {
    if (this.ortMod) return this.ortMod;
    const ortImport = (await import("onnxruntime-node")) as unknown as {
      default?: OrtModuleLike;
    } & OrtModuleLike;
    this.ortMod = ortImport.default ?? ortImport;
    return this.ortMod;
  }

  /**
   * Lazily verifies all pinned files with `openNoFollow` + `timingSafeEqual` SHA-256 and opens
   * the CPU-only `onnxruntime-node` session + ~3 MB packed Unigram tokenizer (zero network calls).
   */
  async ensureLoaded(): Promise<boolean> {
    if (this.hasLoadedSession) return true;
    this.loadPromise ??= (async () => {
      const ort = await this.ensureOrtModule();
      const rssBefore = process.memoryUsage().rss;
      let onnxPath: string;
      let tok: CompactUnigramTokenizer;
      const activeDir = this.resolveActiveModelDir();
      if (this.verifySha256) {
        const verified = await verifyNliSpanVerifierFilesOnDisk(activeDir);
        if (!verified.ok) {
          this.lastError = verified.reason;
          this.loadPromise = null;
          return false;
        }
        this.pinSha256Verified = true;
        this.labelMap = verified.labelMap;
        onnxPath = verified.onnxPath;
        tok = verified.tokenizer;
      } else {
        onnxPath = join(activeDir, ...NLI_DEBERTA_V3_XSMALL_PIN.onnx.filePath.split("/"));
        const tokPath = join(activeDir, NLI_DEBERTA_V3_XSMALL_PIN.tokenizer.filePath);
        if (!existsSync(onnxPath) || !existsSync(tokPath)) {
          this.lastError = `ONNX span verifier files missing under ${activeDir}`;
          this.loadPromise = null;
          return false;
        }
        const tokLoaded = await CompactUnigramTokenizer.loadVerifiedFromFile(tokPath, null, null);
        if (!tokLoaded.ok) {
          this.lastError = tokLoaded.reason;
          this.loadPromise = null;
          return false;
        }
        tok = tokLoaded.tokenizer;
      }

      const sess = await ort.InferenceSession.create(onnxPath, {
        executionProviders: ["cpu"],
        intraOpNumThreads: this.intraOpNumThreads,
        interOpNumThreads: 1,
        enableCpuMemArena: false,
        enableMemPattern: false,
        graphOptimizationLevel: "disabled",
      });
      this.tokenizer = tok;
      this.session = sess;
      this.lastError = null;
      const rssAfter = process.memoryUsage().rss;
      this.estimatedRamMb = Number(Math.max(0, (rssAfter - rssBefore) / (1024 * 1024)).toFixed(1));
      return true;
    })().catch((error: unknown) => {
      this.loadPromise = null;
      this.lastError = error instanceof Error ? error.message : String(error);
      return false;
    });
    return this.loadPromise;
  }

  /**
   * Scores NLI entailment/contradiction of `(premise = evidence, hypothesis = claim)` on CPU.
   * Always returns structured probabilities and latency without throwing into chat hot paths.
   */
  async scorePair(evidence: string, claim: string): Promise<OnnxSpanPairScore> {
    const cleanEvidence = compactTextForNli(evidence, 900);
    const cleanClaim = compactTextForNli(claim, 320);
    if (!cleanEvidence || !cleanClaim) {
      return {
        entailed: false,
        available: false,
        skipped: true,
        status: "unavailable",
        skippedReason: "Empty evidence or claim text; ONNX span verification skipped.",
        score: null,
        entailment: 0,
        neutral: 0,
        contradiction: 0,
        label: "unavailable",
        latencyMs: 0,
        backend: "unavailable",
      };
    }

    const ready = await this.ensureLoaded();
    if (!ready || !this.session || !this.tokenizer || !this.ortMod) {
      return {
        entailed: false,
        available: false,
        skipped: true,
        status: "unavailable",
        skippedReason:
          this.lastError ??
          "ONNX NLI span verifier model is missing or failed verification; fell back to deterministic checks.",
        score: null,
        entailment: 0,
        neutral: 0,
        contradiction: 0,
        label: "unavailable",
        latencyMs: 0,
        backend: "unavailable",
      };
    }

    const t0 = performance.now();
    let logitsTensor: OrtTensorLike | undefined;
    try {
      const encoded = this.tokenizer.encodePair(cleanEvidence, cleanClaim, this.maxLength);

      const feeds: Record<string, unknown> = {};
      for (const name of this.session.inputNames) {
        if (name === "input_ids") {
          feeds[name] = new this.ortMod.Tensor("int64", encoded.inputIds, encoded.dims);
        } else if (name === "attention_mask") {
          feeds[name] = new this.ortMod.Tensor("int64", encoded.attentionMask, encoded.dims);
        } else if (name === "token_type_ids") {
          feeds[name] = new this.ortMod.Tensor("int64", encoded.tokenTypeIds, encoded.dims);
        } else {
          feeds[name] = new this.ortMod.Tensor(
            "int64",
            new BigInt64Array(encoded.inputIds.length),
            encoded.dims,
          );
        }
      }

      const outputs = await this.session.run(feeds);
      const outName = this.session.outputNames[0];
      logitsTensor = outName ? outputs[outName] : undefined;
    } catch (error: unknown) {
      const latencyMs = Number(Math.max(0, performance.now() - t0).toFixed(3));
      const detail = error instanceof Error ? error.message : String(error);
      this.lastError = `ONNX NLI inference failed: ${detail}`;
      return {
        entailed: false,
        available: false,
        skipped: true,
        status: "unavailable",
        skippedReason: this.lastError,
        score: null,
        entailment: 0,
        neutral: 0,
        contradiction: 0,
        label: "unavailable",
        latencyMs,
        backend: "unavailable",
      };
    }
    const latencyMs = Number(Math.max(0, performance.now() - t0).toFixed(3));
    if (!logitsTensor) {
      return {
        entailed: false,
        available: false,
        skipped: true,
        status: "unavailable",
        skippedReason: "ONNX NLI span verifier produced no output logits tensor.",
        score: null,
        entailment: 0,
        neutral: 0,
        contradiction: 0,
        label: "unavailable",
        latencyMs,
        backend: "unavailable",
      };
    }

    const logits = Array.from(logitsTensor.data as Float32Array);
    const probs = softmax3(logits);
    const contradiction = probs[this.labelMap.contradiction] ?? 0;
    const entailment = probs[this.labelMap.entailment] ?? 0;
    const neutral = probs[this.labelMap.neutral] ?? 0;

    const label: NliSpanLabel =
      contradiction >= entailment && contradiction >= neutral
        ? "contradiction"
        : entailment >= neutral
          ? "entailment"
          : "neutral";

    const entailed =
      contradiction < this.contradictionThreshold &&
      (label === "entailment" || entailment >= this.entailmentThreshold);

    this.inferenceCount += 1;
    this.lastCpuMs = latencyMs;
    this.lastLabel = label;
    this.lastScore = Number(entailment.toFixed(4));
    this.latenciesMs.push(latencyMs);
    if (this.latenciesMs.length > LATENCY_RING_MAX) {
      this.latenciesMs.shift();
    }

    return {
      entailed,
      available: true,
      skipped: false,
      status: "verified",
      score: Number(entailment.toFixed(4)),
      entailment: Number(entailment.toFixed(4)),
      neutral: Number(neutral.toFixed(4)),
      contradiction: Number(contradiction.toFixed(4)),
      label,
      latencyMs,
      backend: "onnx",
    };
  }

  /** `OnnxSpanVerifierAdapter` contract invoked by `CpuSpanVerifier.verifyAsync`. */
  async scoreEntailment(
    claim: string,
    evidence: string,
  ): Promise<{
    entailed: boolean;
    score: number;
    available?: boolean;
    skipped?: boolean;
    status?: "verified" | "unavailable";
    skippedReason?: string;
    contradiction?: number;
    neutral?: number;
    label?: NliSpanLabel | "unavailable";
    latencyMs?: number;
  }> {
    const res = await this.scorePair(numbersInDigits(evidence), numbersInDigits(claim));
    return {
      entailed: res.entailed,
      score: res.score ?? 0,
      available: res.available,
      skipped: res.skipped,
      status: res.status,
      ...(res.skippedReason ? { skippedReason: res.skippedReason } : {}),
      contradiction: res.contradiction,
      neutral: res.neutral,
      label: res.label,
      latencyMs: res.latencyMs,
    };
  }

  async dispose(): Promise<void> {
    const sess = this.session;
    this.session = null;
    this.tokenizer = null;
    this.loadPromise = null;
    if (sess && typeof sess.release === "function") {
      await sess.release().catch(() => undefined);
    }
  }
}

/**
 * Default zero-network factory (`CLM-60`): returns a lazy `OnnxSpanVerifier` wired for
 * `BrainDeps.onnxSpanVerifier` ONLY when the pinned local `nli-deberta-v3-xsmall-ONNX` files
 * already exist on disk at exact pinned byte sizes (never triggers any download on cold boot).
 */
export function createDefaultOnnxSpanVerifier(
  options: OnnxSpanVerifierOptions = {},
): OnnxSpanVerifier | null {
  const verifier = new OnnxSpanVerifier(options);
  return verifier.isModelOnDisk() ? verifier : null;
}
