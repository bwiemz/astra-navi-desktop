import { readFile } from "node:fs/promises";
import { setTimeout as setTimeoutAsync } from "node:timers/promises";
import type * as TransformersModule from "@huggingface/transformers";
import { z } from "zod";
import { HELPER_MODELS, helperModelOnDisk, helperModelSizeMb } from "./helperModels.ts";
import { cosineSimilarity } from "./hygiene.ts";
import { DEFAULT_ONNX_IDLE_EVICT_MS, type ResourceGovernor } from "./resourceGovernor.ts";
import { loadFromVerifiedHub } from "./verifiedHub.ts";

let transformersPromise: Promise<typeof TransformersModule> | null = null;

function loadTransformers(): Promise<typeof TransformersModule> {
  transformersPromise ??= import("@huggingface/transformers").catch((error: unknown) => {
    transformersPromise = null;
    throw error;
  });
  return transformersPromise;
}

/** Default idle eviction window for `LocalEmbedder` ONNX pipeline (5 minutes). */
export const DEFAULT_EMBEDDER_IDLE_EVICT_MS = DEFAULT_ONNX_IDLE_EVICT_MS;
/** Conservative CPU RAM footprint estimate for `multilingual-e5-small` q8 ONNX runtime session. */
export const ESTIMATED_EMBEDDER_RAM_BYTES = 220 * 1024 * 1024;

/**
 * `not-downloaded`: the recall model is not on this computer and the user has not allowed
 * fetching it, so notes are found by their words only.
 */
export type EmbedderStatus = "ready" | "downloading" | "unavailable" | "not-downloaded";

/** How a long piece of work is done while she goes on with everything else. */
export interface EmbedPace {
  /** Asked after each batch: true while nobody waits for the result, so it may rest. */
  readonly gently: () => boolean;
  /** Aborted, the rest of the work is left. */
  readonly signal?: AbortSignal;
}

/** Turns text into a list of numbers such that texts with similar meaning get similar lists. */
export interface Embedder {
  /** @param kind Whether the texts are things to be found ("passage") or what is being looked for ("query"). */
  embed(
    texts: readonly string[],
    kind: "query" | "passage",
    pace?: EmbedPace,
  ): Promise<Float32Array[]>;
  /** Optional readiness status surfaced in Settings for semantic MCP routing. */
  status?(): EmbedderStatus;
  /** Why the model last failed to load (a download that failed, a file that did not match). */
  lastFailure?(): string | null;
  /** Optional cleanup hook freeing the in-memory ONNX runtime session when idle or shutting down. */
  dispose?(): Promise<void>;
}

export const DistilledEmbedderAdapterSchema = z.object({
  version: z.literal(1),
  dimension: z.number().int().positive(),
  scale: z.array(z.number()),
  domainCentroids: z.record(z.string(), z.array(z.number())),
});
export type DistilledEmbedderAdapter = z.infer<typeof DistilledEmbedderAdapterSchema>;

/** Builds a normalized domain-centroid adapter from teacher-verified (domain, vector) pairs. */
export function buildDistilledEmbedderAdapter(
  samples: readonly { domain: string; vector: readonly number[] }[],
): DistilledEmbedderAdapter | null {
  const first = samples.find((s) => s.vector.length > 0);
  if (!first) return null;
  const dim = first.vector.length;
  const sums = new Map<string, number[]>();
  const counts = new Map<string, number>();

  for (const sample of samples) {
    if (!sample.domain || sample.vector.length !== dim) continue;
    let acc = sums.get(sample.domain);
    if (!acc) {
      acc = new Array<number>(dim).fill(0);
      sums.set(sample.domain, acc);
    }
    for (let i = 0; i < dim; i += 1) {
      acc[i] = (acc[i] ?? 0) + (sample.vector[i] ?? 0);
    }
    counts.set(sample.domain, (counts.get(sample.domain) ?? 0) + 1);
  }
  if (sums.size === 0) return null;

  const domainCentroids: Record<string, number[]> = {};
  for (const [domain, acc] of sums.entries()) {
    const n = Math.max(1, counts.get(domain) ?? 1);
    const mean = acc.map((v) => v / n);
    const norm = Math.hypot(...mean) || 1;
    domainCentroids[domain] = mean.map((v) => Number((v / norm).toFixed(6)));
  }

  return {
    version: 1,
    dimension: dim,
    scale: new Array<number>(dim).fill(1),
    domainCentroids,
  };
}

const MODEL = HELPER_MODELS.recall.repo;
export const RECALL_MODEL_NAME = HELPER_MODELS.recall.name;
/** What fetching the recall model costs (its pinned files, added up), for the words that ask. */
export const RECALL_MODEL_SIZE_MB = helperModelSizeMb("recall");

/** What of a text the model is given. */
const MAX_TEXT_CHARS = 1200;
/** How many texts it is given at once, and how many when they are as long as they may be. */
const MAX_BATCH = 64;
const MAX_BATCH_OF_LONGEST = 16;
/**
 * The model runs on the thread that does everything else. 5,000 notes in batches of 64 were 80
 * times 90 ms with one turn for the rest of the app in between: her first words came 7 seconds
 * late. At rest it is given fewer at once, and after each batch nothing for twice as long.
 */
const GENTLE_BATCH = 16;
const REST_PER_WORK = 2;
const MAX_REST_MS = 400;

/**
 * Which of the texts of these lengths go to the model together, by their places. It fills each up
 * to the longest of its batch and its memory grows with their number times that length squared:
 * 5,000 notes at once with one long one among them took more than Electron gives out, which ended
 * the app. Texts of about the same length also leave little to fill up.
 */
export function embedBatches(lengths: readonly number[], maxBatch = MAX_BATCH): number[][] {
  const most = MAX_BATCH_OF_LONGEST * MAX_TEXT_CHARS ** 2;
  const batches: number[][] = [];
  let batch: number[] = [];
  for (const [place, length] of [...lengths.entries()].sort(([, a], [, b]) => a - b)) {
    const isFull = batch.length >= maxBatch || (batch.length + 1) * length ** 2 > most;
    if (isFull && batch.length > 0) {
      batches.push(batch);
      batch = [];
    }
    batch.push(place);
  }
  return batch.length > 0 ? [...batches, batch] : batches;
}

/** Thrown instead of fetching the recall model when the user has not allowed it. */
export class RecallModelNotDownloadedError extends Error {
  constructor() {
    super(
      `The recall model (${RECALL_MODEL_NAME}) is not on this computer, and downloading it ` +
        "has not been allowed. Notes are found by their words until it is.",
    );
    this.name = "RecallModelNotDownloadedError";
  }
}

export interface LocalEmbedderOptions {
  /**
   * Whether the model may be fetched from Hugging Face when it is not on disk: the user's
   * own yes. Without it (the default) only files already here are read, and nothing is sent.
   */
  mayDownload?: () => boolean;
  /**
   * Automatically dispose the in-memory ONNX extractor after this many milliseconds of
   * inactivity (default 5 minutes; `0` disables the internal idle timer).
   */
  idleEvictMs?: number;
  /** Optional `ResourceGovernor` whose shared ONNX runtime pool tracks & evicts this embedder. */
  resourceGovernor?: ResourceGovernor;
  /** Optional callback notified whenever the ONNX pipeline is evicted or disposed. */
  onDispose?: () => void;
  /** Optional custom extractor loader (primarily for deterministic offline tests). */
  loader?: () => Promise<Extractor>;
}

export type Extractor = ((
  texts: string[],
  options: { pooling: "mean"; normalize: boolean },
) => Promise<{ dims: number[]; data: Float32Array }>) & {
  dispose?: () => Promise<void> | void;
};

const ONNX_POOL_EMBEDDER_ID = "embedder";
const MAX_QUERY_EMBED_CACHE = 32;

/**
 * A small multilingual model (about 135 MB, runs on the processor in a few milliseconds)
 * that lets a question in one language find a note written in another, and "cut this
 * clip" find a note titled "trim a video".
 */
export class LocalEmbedder implements Embedder {
  private readonly cacheDir: string;
  private readonly mayDownload: () => boolean;
  private readonly idleEvictMs: number;
  private readonly resourceGovernor?: ResourceGovernor;
  private readonly onDisposeCb?: () => void;
  private readonly customLoader?: () => Promise<Extractor>;
  private extractor: Promise<Extractor> | null = null;
  private loadedExtractor: Extractor | null = null;
  private adapter: DistilledEmbedderAdapter | null = null;
  private loadState: EmbedderStatus = "unavailable";
  private failure: string | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private generation = 0;
  private inFlight = 0;
  private lastUsedMs = 0;
  private readonly queryCache = new Map<string, Float32Array>();
  private readonly queryInFlight = new Map<string, Promise<Float32Array>>();

  constructor(cacheDir: string, options: LocalEmbedderOptions = {}) {
    this.cacheDir = cacheDir;
    this.mayDownload = options.mayDownload ?? (() => false);
    this.idleEvictMs = Math.max(0, options.idleEvictMs ?? DEFAULT_EMBEDDER_IDLE_EVICT_MS);
    this.resourceGovernor = options.resourceGovernor;
    this.onDisposeCb = options.onDispose;
    this.customLoader = options.loader;
  }

  status(): EmbedderStatus {
    if (this.loadState === "ready" || this.loadState === "downloading") return this.loadState;
    if (!this.mayDownload() && !this.isOnDisk()) return "not-downloaded";
    return this.loadState;
  }

  lastFailure(): string | null {
    return this.failure;
  }

  /** True while the ONNX extractor is currently resident in memory. */
  isLoaded(): boolean {
    return this.loadedExtractor !== null;
  }

  /** Epoch timestamp (ms) when the embedder was last loaded or used, or 0 if never used. */
  lastUsedTimestamp(): number {
    return this.lastUsedMs;
  }

  /** Whether every file the model needs is already in the cache folder on this computer. */
  isOnDisk(): boolean {
    return helperModelOnDisk("recall", this.cacheDir);
  }

  /**
   * Loads the model, so the first question is quick. With downloading allowed and the model
   * not here yet, this is what fetches it.
   */
  async prepare(): Promise<void> {
    await this.load();
    this.scheduleIdleEviction();
  }

  /**
   * Disposes the in-memory ONNX feature-extraction pipeline to reclaim host CPU RAM (~220 MiB).
   * Safe to call repeatedly; a subsequent `embed()` or `prepare()` will transparently reload.
   */
  async dispose(): Promise<void> {
    this.generation += 1;
    this.clearIdleTimer();
    const pending = this.extractor;
    const ready = this.loadedExtractor;
    this.extractor = null;
    this.loadedExtractor = null;
    this.loadState = "unavailable";
    this.clearQueryCache();
    this.resourceGovernor?.onnxPool.unregister(ONNX_POOL_EMBEDDER_ID);

    let instance: Extractor | null = ready;
    if (!instance && pending) {
      instance = await pending.catch(() => null);
    }
    if (instance && typeof instance.dispose === "function") {
      await Promise.resolve(instance.dispose()).catch(() => undefined);
    }
    this.onDisposeCb?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleEviction(): void {
    this.clearIdleTimer();
    if (this.idleEvictMs <= 0 || !this.loadedExtractor || this.inFlight > 0) return;
    const gen = this.generation;
    this.idleTimer = setTimeout(() => {
      if (this.generation === gen && this.inFlight === 0) {
        void this.dispose();
      }
    }, this.idleEvictMs);
    this.idleTimer.unref();
  }

  /** Loads an optional overnight-distilled `router_adapter.json` into memory. */
  async loadDistilledAdapter(filePath: string): Promise<boolean> {
    try {
      const raw = JSON.parse(await readFile(filePath, "utf8")) as unknown;
      const parsed = DistilledEmbedderAdapterSchema.safeParse(raw);
      if (!parsed.success) return false;
      this.adapter = parsed.data;
      this.clearQueryCache();
      return true;
    } catch {
      return false;
    }
  }

  setDistilledAdapter(adapter: DistilledEmbedderAdapter | null): void {
    this.adapter = adapter;
    this.clearQueryCache();
  }

  /** Lets go of what was asked of late, which is kept only to be answered faster again. */
  clearQueryCache(): void {
    this.queryCache.clear();
    this.queryInFlight.clear();
  }

  private rememberQueryVector(key: string, vec: Float32Array, gen: number): void {
    if (this.generation !== gen) return;
    if (this.queryCache.has(key)) {
      this.queryCache.delete(key);
    } else if (this.queryCache.size >= MAX_QUERY_EMBED_CACHE) {
      const oldest = this.queryCache.keys().next().value;
      if (oldest !== undefined) this.queryCache.delete(oldest);
    }
    this.queryCache.set(key, new Float32Array(vec));
  }

  applyAdapter(vec: Float32Array): Float32Array {
    if (!this.adapter || this.adapter.dimension !== vec.length) return vec;
    const out = new Float32Array(vec.length);
    let sq = 0;
    for (let i = 0; i < vec.length; i += 1) {
      const scaled = (vec[i] ?? 0) * (this.adapter.scale[i] ?? 1);
      out[i] = scaled;
      sq += scaled * scaled;
    }
    const norm = Math.sqrt(sq);
    if (norm > 1e-8) {
      for (let i = 0; i < out.length; i += 1) out[i] = (out[i] ?? 0) / norm;
    }
    return out;
  }

  /** Scores tool domains using distilled teacher centroids if an adapter is loaded. */
  scoreDomains(queryVec: Float32Array): Record<string, number> {
    if (!this.adapter) return {};
    const adapted = this.applyAdapter(queryVec);
    const scores: Record<string, number> = {};
    for (const [domain, centroid] of Object.entries(this.adapter.domainCentroids)) {
      if (centroid.length === adapted.length) {
        scores[domain] = cosineSimilarity(Array.from(adapted), centroid);
      }
    }
    return scores;
  }

  async embed(
    texts: readonly string[],
    kind: "query" | "passage",
    pace?: EmbedPace,
  ): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    // Deduplicate and cache single-query embeddings across concurrent pre-LLM callers
    // (ToolRouter.route + Recall.relevant + skill planning) so ONNX runs once per unique query.
    if (kind === "query" && texts.length === 1) {
      const cacheKey = (texts[0] ?? "").slice(0, 1200);
      const cached = this.queryCache.get(cacheKey);
      if (cached && this.loadedExtractor) {
        this.queryCache.delete(cacheKey);
        this.queryCache.set(cacheKey, cached);
        this.lastUsedMs = Date.now();
        this.scheduleIdleEviction();
        return [new Float32Array(cached)];
      }
      const existing = this.queryInFlight.get(cacheKey);
      if (existing) {
        return [new Float32Array(await existing)];
      }
      const gen = this.generation;
      const run = this.embedUncached(texts, kind).then((vecs) => {
        const vec = vecs[0] ?? new Float32Array(0);
        this.rememberQueryVector(cacheKey, vec, gen);
        return vec;
      });
      this.queryInFlight.set(cacheKey, run);
      try {
        return [new Float32Array(await run)];
      } finally {
        if (this.queryInFlight.get(cacheKey) === run) {
          this.queryInFlight.delete(cacheKey);
        }
      }
    }
    return this.embedUncached(texts, kind, pace);
  }

  private async embedUncached(
    texts: readonly string[],
    kind: "query" | "passage",
    pace?: EmbedPace,
  ): Promise<Float32Array[]> {
    this.inFlight += 1;
    this.clearIdleTimer();
    let poolAcquired = false;
    try {
      const extract = await this.load();
      poolAcquired = this.resourceGovernor?.onnxPool.acquire(ONNX_POOL_EMBEDDER_ID) ?? false;
      this.lastUsedMs = Date.now();
      // This model was trained with these two prefixes and matches poorly without them.
      const given = texts.map((text) => `${kind}: ${text.slice(0, MAX_TEXT_CHARS)}`);
      const vectors: Float32Array[] = given.map(() => new Float32Array(0));
      const lengths = given.map((text) => text.length);
      for (const batch of embedBatches(lengths, pace?.gently() ? GENTLE_BATCH : MAX_BATCH)) {
        pace?.signal?.throwIfAborted();
        const began = performance.now();
        const output = await extract(
          batch.map((place) => given[place] ?? ""),
          { pooling: "mean", normalize: true },
        );
        const width = output.dims[1] ?? 0;
        batch.forEach((place, row) => {
          vectors[place] = this.applyAdapter(output.data.slice(row * width, (row + 1) * width));
        });
        if (pace?.gently()) {
          const restMs = Math.min(MAX_REST_MS, (performance.now() - began) * REST_PER_WORK);
          await setTimeoutAsync(restMs, undefined, pace.signal ? { signal: pace.signal } : {});
        }
      }
      return vectors;
    } finally {
      if (poolAcquired) {
        this.resourceGovernor?.onnxPool.release(ONNX_POOL_EMBEDDER_ID);
      }
      this.inFlight = Math.max(0, this.inFlight - 1);
      if (this.inFlight === 0) {
        this.scheduleIdleEviction();
      }
    }
  }

  private load(): Promise<Extractor> {
    if (!this.extractor) {
      const mayDownload = this.mayDownload();
      // Not here and not allowed: refused before the library is asked, so nothing is fetched.
      if (!this.customLoader && !mayDownload && !this.isOnDisk()) {
        return Promise.reject(new RecallModelNotDownloadedError());
      }
      this.loadState = "downloading";
      const gen = this.generation;
      // Only the pinned files of the model, each checked against its digest (verifiedHub.ts).
      // Files already here are read and checked without asking anyone; one that is missing or
      // does not match its pin is fetched only once the user has allowed it.
      const loading = (async (): Promise<Extractor> => {
        await this.resourceGovernor?.onnxPool.prepareAllocation({
          id: ONNX_POOL_EMBEDDER_ID,
          label: `Recall Embedder (${RECALL_MODEL_NAME})`,
          estimatedRamBytes: ESTIMATED_EMBEDDER_RAM_BYTES,
        });
        if (this.generation !== gen) {
          throw new Error("Embedder load cancelled during ONNX pool preparation.");
        }
        if (this.customLoader) {
          return this.customLoader();
        }
        const { env, pipeline } = await loadTransformers();
        return loadFromVerifiedHub(
          env,
          { repos: [MODEL], cacheDir: this.cacheDir, mayDownload },
          () =>
            pipeline("feature-extraction", MODEL, {
              device: "cpu",
              dtype: "q8",
            }) as unknown as Promise<Extractor>,
        );
      })();
      this.extractor = loading;
      loading.then(
        (ext) => {
          if (this.extractor !== loading || this.generation !== gen) {
            if (typeof ext.dispose === "function") {
              void Promise.resolve(ext.dispose()).catch(() => undefined);
            }
            return;
          }
          this.loadedExtractor = ext;
          this.loadState = "ready";
          this.failure = null;
          this.lastUsedMs = Date.now();
          this.resourceGovernor?.onnxPool.register({
            id: ONNX_POOL_EMBEDDER_ID,
            label: `Recall Embedder (${RECALL_MODEL_NAME})`,
            owner: "embedder",
            executionProvider: "cpu",
            estimatedRamBytes: ESTIMATED_EMBEDDER_RAM_BYTES,
            estimatedVramBytes: 0,
            idleEvictMs: this.idleEvictMs,
            priority: 20,
            dispose: () => this.dispose(),
          });
        },
        (error: unknown) => {
          if (this.extractor !== loading || this.generation !== gen) return;
          this.extractor = null;
          this.loadedExtractor = null;
          this.loadState = "unavailable";
          this.failure = error instanceof Error ? error.message : String(error);
        },
      );
    }
    return this.extractor;
  }
}
