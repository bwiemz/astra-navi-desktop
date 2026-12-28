import { lstat, mkdir, rm, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { renameReplacing, syncFolder } from "./durableFile.ts";
import {
  openResumablePartFile,
  resolveResumablePartPath,
  withDownloadTurn,
} from "./modelBundle.ts";
import {
  BRAIN_MODELS,
  VISION_SIDECAR_MODELS,
  findCatalogEntry,
  pickAutomatically,
  type BrainModel,
} from "./models.ts";
import {
  PinnedDigestMismatchError,
  fileMatchesPin,
  isWellFormedPin,
  recordPinVerified,
  verifiedMarkerPath,
  type PinnedDigest,
} from "./pinnedDigest.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Zero-Friction `< 90s` Two-Stage Instant-Warmup Pipeline (`Phase v6.1`).
 *
 * - **Stage 1 (Instant Warmup):** Downloads ~500 MB `Qwen3.5-0.8B-Q4_K_M.gguf` first with
 *   HTTP `Range` `.part` resumption + mandatory full-file `pinnedDigest.ts` SHA-256 verification
 *   so Astra replies live in `< 90s` on a 100 Mbps link (or `< 15s` when bound to a local server).
 * - **Stage 2 (Background Primary Upgrade):** Downloads the hardware-recommended primary model
 *   (`4B` / `9B` / `27B` / `xl`) in the background via HTTP `Range` `.part` resumption (with
 *   optional Hugging Face Xet CAS chunk-cache headers/metadata AND mandatory full-file
 *   `pinnedDigest.ts` SHA-256 verification) and hot-swaps cleanly at a turn boundary without
 *   dropping conversation state!
 * - **Cold-Boot Silence (`CLM-60`):** ZERO network calls or disk writes until explicitly started.
 */

export interface OnboardingModelArtifact {
  readonly id: string;
  readonly label: string;
  readonly fileName: string;
  readonly url: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface XetCasHeaderMetadata {
  readonly requestedChunkCache: boolean;
  readonly xetHash: string | null;
  readonly chunkCacheStatus: string | null;
  readonly linkedEtag: string | null;
  readonly contentRange: string | null;
}

export type StageDownloadPhase =
  | "idle"
  | "downloading"
  | "paused"
  | "verifying"
  | "ready"
  | "error"
  | "cancelled";

export interface StageDownloadState {
  readonly stage: 1 | 2;
  readonly artifact: OnboardingModelArtifact;
  readonly destPath: string;
  readonly phase: StageDownloadPhase;
  readonly receivedBytes: number;
  readonly totalBytes: number;
  readonly resumedFromBytes: number;
  readonly bytesPerSec: number;
  readonly etaSeconds: number | null;
  readonly xetCas: XetCasHeaderMetadata | null;
  readonly verifiedSha256: string | null;
  readonly error: string | null;
}

export type HotSwapState =
  | "none"
  | "stage1-active"
  | "queued-for-turn-boundary"
  | "swapped"
  | "local-server-active";

export interface ActiveOnboardingModel {
  readonly stage: 1 | 2 | "local-server";
  readonly id: string;
  readonly label: string;
  readonly pathOrUrl: string;
  readonly sha256: string | null;
  readonly activatedAt: string;
}

export interface HotSwapRecord {
  readonly at: string;
  readonly fromModelId: string | null;
  readonly toModelId: string;
  readonly toPath: string;
  readonly waitedForTurnId: string | null;
  readonly preservedConversationTurns: number;
}

export interface TwoStageOnboardingSnapshot {
  readonly state:
    | "idle"
    | "stage1-downloading"
    | "stage1-ready-stage2-downloading"
    | "queued-hotswap"
    | "complete"
    | "paused"
    | "error"
    | "cancelled";
  readonly stage1: StageDownloadState | null;
  readonly stage2: StageDownloadState | null;
  readonly activeModel: ActiveOnboardingModel | null;
  readonly hotSwapState: HotSwapState;
  readonly activeTurnId: string | null;
  readonly conversationTurnCount: number;
  readonly hotSwapHistory: readonly HotSwapRecord[];
  readonly startedAt: string | null;
  readonly stage1ReadyElapsedMs: number | null;
  readonly stage2ReadyElapsedMs: number | null;
  readonly error: string | null;
}

export interface ResumableDownloadOptions {
  readonly artifact: OnboardingModelArtifact;
  readonly destPath: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  /** Enable optional Hugging Face Xet CAS chunk-cache headers/metadata (default `true`). */
  readonly enableXetCasHeaders?: boolean;
  /** Allowed download origins (defaults to Hugging Face + official GitHub release origins). */
  readonly allowedOrigins?: readonly string[];
  readonly onProgress?: (progress: {
    receivedBytes: number;
    totalBytes: number;
    resumedFromBytes: number;
    bytesPerSec: number;
    etaSeconds: number | null;
    xetCas?: XetCasHeaderMetadata;
  }) => void;
}

export interface ResumableDownloadResult {
  readonly ok: true;
  readonly destPath: string;
  readonly sizeBytes: number;
  readonly resumedFromBytes: number;
  readonly alreadyVerified: boolean;
  readonly sha256: string;
  readonly xetCas: XetCasHeaderMetadata | null;
}

export const DEFAULT_ALLOWED_MODEL_ORIGINS: readonly string[] = [
  "https://huggingface.co",
  "https://cdn-lfs.huggingface.co",
  "https://cdn-lfs-us-1.huggingface.co",
  "https://cdn-lfs-eu-1.huggingface.co",
  "https://cas-bridge.xethub.hf.co",
  "https://transfer.xethub.hf.co",
  "https://github.com",
  "https://objects.githubusercontent.com",
] as const;

const MAX_REDIRECTS = 5;

/** Default Stage 1 (~500 MB) instant-warmup artifact pinned in `src/core/models.ts`. */
export function getDefaultStage1Artifact(): OnboardingModelArtifact {
  const compact = VISION_SIDECAR_MODELS.compact;
  return {
    id: compact.id,
    label: "Instant Warmup (Qwen3.5 0.8B)",
    fileName: compact.modelFileName,
    url: compact.modelUrl,
    sizeBytes: compact.modelSizeBytes,
    sha256: compact.modelSha256,
  };
}

/** Resolves the Stage 2 hardware-recommended primary artifact from `src/core/models.ts`. */
export function resolveStage2PrimaryArtifact(
  choice: "auto" | BrainModel["id"] | string,
  totalVramBytes: number | null,
): OnboardingModelArtifact {
  const named: BrainModel | undefined =
    choice === "small" || choice === "standard" || choice === "large" || choice === "xl"
      ? BRAIN_MODELS[choice]
      : findCatalogEntry(choice)?.model;
  const model = named ?? pickAutomatically(totalVramBytes);
  return {
    // The name it is chosen by, which for a model of the catalogue is not the model's own.
    id: named ? choice : model.id,
    label: model.label,
    fileName: model.fileName,
    url: model.url,
    sizeBytes: model.sizeBytes,
    sha256: model.sha256,
  };
}

function validateAllowedDownloadUrl(rawUrl: string, allowedOrigins: readonly string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid model download URL: ${withoutSecrets(rawUrl)}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Refused model download URL containing embedded credentials.");
  }
  const originLower = parsed.origin.toLowerCase();
  const allowed = allowedOrigins.some((candidate) => {
    try {
      return new URL(candidate).origin.toLowerCase() === originLower;
    } catch {
      return false;
    }
  });
  if (!allowed) {
    throw new Error(
      `Refused model download from untrusted origin "${withoutSecrets(parsed.origin)}".`,
    );
  }
  return parsed;
}

function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(header.trim());
  if (!match?.[1]) return null;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

async function fetchWithPinnedRedirects(
  url: string,
  headers: Record<string, string>,
  allowedOrigins: readonly string[],
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Response> {
  let current = validateAllowedDownloadUrl(url, allowedOrigins).toString();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetchImpl(current, {
      method: "GET",
      redirect: "manual",
      headers,
      signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!loc) {
        throw new Error(`HTTP ${res.status} redirect without Location header.`);
      }
      const nextUrl = new URL(loc, current).toString();
      current = validateAllowedDownloadUrl(nextUrl, allowedOrigins).toString();
      continue;
    }
    return res;
  }
  throw new Error(`Exceeded maximum redirect hops (${MAX_REDIRECTS}) while downloading model.`);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates that an onboarding artifact `fileName` is a single safe basename with zero path
 * separators, traversal segments, drive specifiers, or control characters, and resolves strictly
 * inside `modelsDir`.
 */
export function resolveSafeArtifactPath(modelsDir: string, fileName: string): string {
  if (typeof fileName !== "string") {
    throw new Error("Refused non-string model artifact fileName.");
  }
  const trimmed = fileName.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== fileName ||
    trimmed.length > 255 ||
    hasControlChar(trimmed) ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    trimmed.includes("..") ||
    basename(trimmed) !== trimmed
  ) {
    throw new Error(
      `Refused unsafe model artifact fileName "${withoutSecrets(String(fileName).slice(0, 80))}".`,
    );
  }
  const root = resolve(modelsDir);
  const candidate = resolve(root, trimmed);
  const rel = relative(root, candidate);
  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith("..") ||
    rel.includes("/") ||
    rel.includes("\\") ||
    isAbsolute(rel)
  ) {
    throw new Error(
      `Refused model artifact path escaping modelsDir: "${withoutSecrets(trimmed)}".`,
    );
  }
  return candidate;
}

async function assertNotSymlink(filePath: string): Promise<number> {
  const st = await lstat(filePath).catch(() => null);
  if (!st) return 0;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refused symlink or non-regular file at download path: ${filePath}`);
  }
  return st.size;
}

/**
 * Downloads a SHA-256-pinned model artifact via HTTP `Range` `.part` resumption with optional
 * Hugging Face Xet CAS chunk-cache headers/metadata, then enforces mandatory full-file
 * `pinnedDigest.ts` SHA-256 verification before atomically moving `.part` into `destPath`.
 */
export async function downloadPinnedFileWithRange(
  options: ResumableDownloadOptions,
): Promise<ResumableDownloadResult> {
  const digest: PinnedDigest = { sha256: options.artifact.sha256.trim().toLowerCase() };
  if (!isWellFormedPin(digest)) {
    throw new Error(
      `Artifact "${options.artifact.label}" lacks a well-formed 64-hex SHA-256 pin; download refused.`,
    );
  }

  const destPath = resolveSafeArtifactPath(dirname(resolve(options.destPath)), options.artifact.fileName);
  if (destPath !== resolve(options.destPath)) {
    throw new Error(
      `Refused download destination mismatch for artifact "${withoutSecrets(options.artifact.fileName)}".`,
    );
  }
  return withDownloadTurn(destPath, () => downloadPinnedFileInTurn(options, destPath, digest));
}

async function downloadPinnedFileInTurn(
  options: ResumableDownloadOptions,
  destPath: string,
  digest: PinnedDigest,
): Promise<ResumableDownloadResult> {
  const partPath = resolveResumablePartPath(destPath);
  const allowedOrigins = options.allowedOrigins ?? DEFAULT_ALLOWED_MODEL_ORIGINS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const enableXet = options.enableXetCasHeaders !== false;

  // It may have been stopped while another download of this file had its turn.
  options.signal?.throwIfAborted();
  await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });

  // Fast path: if already on disk and verified against pinned SHA-256, reuse immediately.
  const existingDestSize = await assertNotSymlink(destPath);
  if (existingDestSize > 0) {
    const existingCheck = await fileMatchesPin(destPath, digest, options.signal);
    if (existingCheck.ok) {
      await recordPinVerified(destPath, digest);
      return {
        ok: true,
        destPath,
        sizeBytes: existingDestSize,
        resumedFromBytes: existingDestSize,
        alreadyVerified: true,
        sha256: existingCheck.actual,
        xetCas: null,
      };
    }
    // Tampered or truncated existing file -> purge before re-downloading.
    await rm(destPath, { force: true });
    await rm(verifiedMarkerPath(destPath), { force: true });
  }

  let existingPartBytes = await assertNotSymlink(partPath);
  if (existingPartBytes > options.artifact.sizeBytes && options.artifact.sizeBytes > 0) {
    await rm(partPath, { force: true });
    existingPartBytes = 0;
  }

  const reqHeaders: Record<string, string> = {};
  if (enableXet) {
    reqHeaders["X-Xet-Chunk-Cache"] = "enabled";
  }
  if (existingPartBytes > 0) {
    reqHeaders["Range"] = `bytes=${existingPartBytes}-`;
  }

  let response = await fetchWithPinnedRedirects(
    options.artifact.url,
    reqHeaders,
    allowedOrigins,
    fetchImpl,
    options.signal,
  );

  // Handle HTTP 416 Range Not Satisfiable (either already complete in .part or invalid offset).
  if (response.status === 416 && existingPartBytes > 0) {
    await response.body?.cancel().catch(() => undefined);
    const partCheck = await fileMatchesPin(partPath, digest, options.signal);
    if (partCheck.ok) {
      await renameReplacing(partPath, destPath);
      await syncFolder(dirname(destPath));
      await recordPinVerified(destPath, digest);
      return {
        ok: true,
        destPath,
        sizeBytes: existingPartBytes,
        resumedFromBytes: existingPartBytes,
        alreadyVerified: false,
        sha256: partCheck.actual,
        xetCas: {
          requestedChunkCache: enableXet,
          xetHash: null,
          chunkCacheStatus: null,
          linkedEtag: null,
          contentRange: null,
        },
      };
    }
    await rm(partPath, { force: true });
    existingPartBytes = 0;
    delete reqHeaders["Range"];
    response = await fetchWithPinnedRedirects(
      options.artifact.url,
      reqHeaders,
      allowedOrigins,
      fetchImpl,
      options.signal,
    );
  }

  if (!response.ok && response.status !== 206) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `Model download for "${options.artifact.label}" failed with HTTP ${response.status}.`,
    );
  }

  const isPartialAppend = response.status === 206 && existingPartBytes > 0;
  const resumedFromBytes = isPartialAppend ? existingPartBytes : 0;
  if (!isPartialAppend && existingPartBytes > 0) {
    await rm(partPath, { force: true });
  }

  const xetCas: XetCasHeaderMetadata = {
    requestedChunkCache: enableXet,
    xetHash: response.headers.get("x-xet-hash"),
    chunkCacheStatus: response.headers.get("x-xet-chunk-cache"),
    linkedEtag: response.headers.get("x-linked-etag") ?? response.headers.get("etag"),
    contentRange: response.headers.get("content-range"),
  };

  const contentLengthHeader = Number(response.headers.get("content-length") ?? "0");
  const totalBytes =
    parseContentRangeTotal(response.headers.get("content-range")) ??
    (Number.isFinite(contentLengthHeader) && contentLengthHeader > 0
      ? resumedFromBytes + contentLengthHeader
      : options.artifact.sizeBytes);

  const startedAt = Date.now();
  let receivedBytes = resumedFromBytes;

  let handle: FileHandle;
  try {
    handle = await openResumablePartFile(partPath, isPartialAppend);
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }

  try {
    const reader = response.body?.getReader();
    if (reader) {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (next.value && next.value.byteLength > 0) {
          const buf = Buffer.from(
            next.value.buffer,
            next.value.byteOffset,
            next.value.byteLength,
          );
          await handle.write(buf);
          receivedBytes += buf.byteLength;
          const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
          const sessionBytes = Math.max(0, receivedBytes - resumedFromBytes);
          const bytesPerSec = Math.round(sessionBytes / elapsedSec);
          const remaining = Math.max(0, totalBytes - receivedBytes);
          const etaSeconds = bytesPerSec > 0 ? Math.ceil(remaining / bytesPerSec) : null;
          options.onProgress?.({
            receivedBytes,
            totalBytes,
            resumedFromBytes,
            bytesPerSec,
            etaSeconds,
            xetCas,
          });
        }
      }
    } else {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.byteLength > 0) {
        await handle.write(buf);
      }
      receivedBytes += buf.byteLength;
      options.onProgress?.({
        receivedBytes,
        totalBytes,
        resumedFromBytes,
        bytesPerSec: Math.max(1, buf.byteLength),
        etaSeconds: 0,
        xetCas,
      });
    }
    await handle.sync();
  } finally {
    await handle.close().catch(() => undefined);
  }

  // Mandatory full-file `pinnedDigest.ts` SHA-256 verification BEFORE durable atomic rename!
  const verified = await fileMatchesPin(partPath, digest, options.signal);
  if (!verified.ok) {
    await rm(partPath, { force: true });
    await rm(destPath, { force: true });
    await rm(verifiedMarkerPath(destPath), { force: true });
    throw new PinnedDigestMismatchError(options.artifact.label, digest, verified.actual, true);
  }

  await renameReplacing(partPath, destPath);
  await syncFolder(dirname(destPath));
  await recordPinVerified(destPath, digest);

  return {
    ok: true,
    destPath,
    sizeBytes: receivedBytes,
    resumedFromBytes,
    alreadyVerified: false,
    sha256: verified.actual,
    xetCas,
  };
}

export interface TwoStageOnboardingManagerOptions {
  readonly modelsDir: string;
  readonly fetchImpl?: typeof fetch;
  readonly allowedOrigins?: readonly string[];
  readonly enableXetCasHeaders?: boolean;
  readonly nowMs?: () => number;
  readonly onProgress?: (snapshot: TwoStageOnboardingSnapshot) => void;
  /** Fetches one file, resumes it and checks it. Left out: `downloadPinnedFileWithRange`. */
  readonly fetchFile?: (
    file: ResumableDownloadOptions,
  ) => Promise<Pick<ResumableDownloadResult, "destPath" | "sizeBytes" | "sha256"> &
    Partial<ResumableDownloadResult>>;
  /** Invoked when Stage 1 becomes ready or when Stage 2 hot-swaps cleanly at a turn boundary. */
  readonly onActivateModel?: (
    model: ActiveOnboardingModel,
    context: { isHotSwap: boolean; waitedForTurnId: string | null },
  ) => Promise<void> | void;
}

/** Progress is told at most this often; a change of state is told at once. */
const TELL_PROGRESS_EVERY_MS = 200;

/** Bytes are coming in, or are being checked against the pin. */
const isFetching = (stage: StageDownloadState | null): stage is StageDownloadState =>
  stage?.phase === "downloading" || stage?.phase === "verifying";

const sizeOf = (path: string): Promise<number> =>
  stat(path).then(
    (file) => file.size,
    () => 0,
  );

/** What is on the disk of one file: all of it, or the part an earlier download left. */
const bytesHere = async ({ destPath, totalBytes }: StageDownloadState): Promise<number> =>
  Math.min(
    totalBytes,
    (await sizeOf(destPath)) || (await sizeOf(resolveResumablePartPath(destPath))),
  );

export interface StartTwoStageWarmupInput {
  /** `null`: there is no first one, only the brain he asked for. */
  readonly stage1Artifact?: OnboardingModelArtifact | null;
  readonly stage2Artifact?: OnboardingModelArtifact;
  readonly primaryTier?: "auto" | BrainModel["id"] | string;
  readonly totalVramBytes?: number | null;
}

/**
 * Coordinates the Two-Stage Instant-Warmup Pipeline (`0.8B` Stage 1 -> background primary
 * Stage 2 -> clean turn-boundary hot-swap preserving conversation state).
 *
 * Zero network activity or filesystem writes until `start()` is explicitly called.
 */
export class TwoStageOnboardingManager {
  private readonly options: TwoStageOnboardingManagerOptions;
  private readonly nowMs: () => number;
  private abortController: AbortController | null = null;
  private runningPromise: Promise<TwoStageOnboardingSnapshot> | null = null;
  /** Asked for while a stopped run was still ending. A later pause or cancel takes it back. */
  private startAfterRun: StartTwoStageWarmupInput | null = null;
  private lastStartInput: StartTwoStageWarmupInput | null = null;

  private overallState: TwoStageOnboardingSnapshot["state"] = "idle";
  private stage1: StageDownloadState | null = null;
  private stage2: StageDownloadState | null = null;
  private activeModel: ActiveOnboardingModel | null = null;
  private pendingStage2Ready: ActiveOnboardingModel | null = null;
  private hotSwapState: HotSwapState = "none";
  private activeTurnId: string | null = null;
  private conversationTurnCount = 0;
  private hotSwapHistory: HotSwapRecord[] = [];
  private startedAtMs: number | null = null;
  private stage1ReadyElapsedMs: number | null = null;
  private stage2ReadyElapsedMs: number | null = null;
  private lastError: string | null = null;
  private progressToldAtMs = 0;

  constructor(options: TwoStageOnboardingManagerOptions) {
    this.options = options;
    this.nowMs = options.nowMs ?? Date.now;
  }

  getSnapshot(): TwoStageOnboardingSnapshot {
    return {
      state: this.overallState,
      stage1: this.stage1 ? { ...this.stage1 } : null,
      stage2: this.stage2 ? { ...this.stage2 } : null,
      activeModel: this.activeModel ? { ...this.activeModel } : null,
      hotSwapState: this.hotSwapState,
      activeTurnId: this.activeTurnId,
      conversationTurnCount: this.conversationTurnCount,
      hotSwapHistory: this.hotSwapHistory.map((h) => ({ ...h })),
      startedAt: this.startedAtMs !== null ? new Date(this.startedAtMs).toISOString() : null,
      stage1ReadyElapsedMs: this.stage1ReadyElapsedMs,
      stage2ReadyElapsedMs: this.stage2ReadyElapsedMs,
      error: this.lastError,
    };
  }

  private emit(): void {
    this.progressToldAtMs = this.nowMs();
    this.options.onProgress?.(this.getSnapshot());
  }

  /** What `downloadPinnedFileWithRange` reports for one of the two files, for each piece of it. */
  private noteProgress(
    at: "stage1" | "stage2",
    signal: AbortSignal,
  ): NonNullable<ResumableDownloadOptions["onProgress"]> {
    return ({ receivedBytes, totalBytes, resumedFromBytes, bytesPerSec, etaSeconds, xetCas }) => {
      const stage = this[at];
      // Pieces that were on their way when it was paused or given up change nothing.
      if (signal.aborted || !isFetching(stage)) return;
      const phase = totalBytes > 0 && receivedBytes >= totalBytes ? "verifying" : "downloading";
      this[at] = {
        ...stage,
        phase,
        receivedBytes,
        totalBytes,
        resumedFromBytes,
        bytesPerSec,
        etaSeconds,
        xetCas: xetCas ?? null,
      };
      if (
        phase !== stage.phase ||
        this.nowMs() - this.progressToldAtMs >= TELL_PROGRESS_EVERY_MS
      ) {
        this.emit();
      }
    };
  }

  /** Marks an active conversation turn so a finishing Stage 2 download NEVER interrupts mid-turn. */
  beginTurn(turnId: string): void {
    const clean = turnId.trim();
    if (!clean) throw new Error("turnId must be non-empty.");
    this.activeTurnId = clean;
    this.emit();
  }

  /**
   * Marks the active conversation turn finished. If Stage 2 completed while this turn was running,
   * executes the turn-boundary hot-swap immediately without dropping conversation state!
   */
  async endTurn(turnId: string): Promise<HotSwapRecord | null> {
    if (this.activeTurnId !== turnId) {
      return null;
    }
    this.activeTurnId = null;
    this.conversationTurnCount += 1;

    if (this.pendingStage2Ready) {
      const nextModel = this.pendingStage2Ready;
      this.pendingStage2Ready = null;
      return this.performHotSwap(nextModel, turnId);
    }
    this.emit();
    return null;
  }

  private async performHotSwap(
    nextModel: ActiveOnboardingModel,
    waitedForTurnId: string | null,
  ): Promise<HotSwapRecord> {
    const prevId = this.activeModel?.id ?? null;
    await this.options.onActivateModel?.(nextModel, {
      isHotSwap: prevId !== null,
      waitedForTurnId,
    });
    this.activeModel = nextModel;
    this.hotSwapState = "swapped";
    this.overallState = "complete";
    const record: HotSwapRecord = {
      at: new Date(this.nowMs()).toISOString(),
      fromModelId: prevId,
      toModelId: nextModel.id,
      toPath: nextModel.pathOrUrl,
      waitedForTurnId,
      preservedConversationTurns: this.conversationTurnCount,
    };
    this.hotSwapHistory.push(record);
    this.emit();
    return record;
  }

  /** Marks an explicitly user-bound local server (`127.0.0.1`) active immediately (`< 15s`). */
  markLocalServerBound(input: {
    readonly serverId: string;
    readonly label: string;
    readonly baseUrl: string;
    readonly model: string;
  }): TwoStageOnboardingSnapshot {
    this.cancel();
    this.activeModel = {
      stage: "local-server",
      id: `${input.serverId}:${input.model}`,
      label: `${input.label} — ${input.model}`,
      pathOrUrl: input.baseUrl,
      sha256: null,
      activatedAt: new Date(this.nowMs()).toISOString(),
    };
    this.hotSwapState = "local-server-active";
    this.overallState = "complete";
    this.lastError = null;
    this.emit();
    return this.getSnapshot();
  }

  pause(): TwoStageOnboardingSnapshot {
    // All of it is here: there is nothing left to pause.
    if (this.stage2?.phase === "ready") return this.getSnapshot();
    this.startAfterRun = null;
    this.abortController?.abort();
    if (isFetching(this.stage1)) this.stage1 = { ...this.stage1, phase: "paused" };
    if (isFetching(this.stage2)) this.stage2 = { ...this.stage2, phase: "paused" };
    if (
      this.overallState === "stage1-downloading" ||
      this.overallState === "stage1-ready-stage2-downloading"
    ) {
      this.overallState = "paused";
    }
    this.emit();
    return this.getSnapshot();
  }

  cancel(): TwoStageOnboardingSnapshot {
    this.startAfterRun = null;
    this.abortController?.abort();
    this.pendingStage2Ready = null;
    if (this.stage1 && this.stage1.phase !== "ready") {
      this.stage1 = { ...this.stage1, phase: "cancelled" };
    }
    if (this.stage2 && this.stage2.phase !== "ready") {
      this.stage2 = { ...this.stage2, phase: "cancelled" };
    }
    if (this.overallState !== "idle" && this.overallState !== "complete") {
      this.overallState = "cancelled";
    }
    this.emit();
    return this.getSnapshot();
  }

  /** Stops it for a reason that is no pause of his: it says `why`, and can be taken up again. */
  fail(why: string): void {
    this.startAfterRun = null;
    this.abortController?.abort();
    if (isFetching(this.stage1)) this.stage1 = { ...this.stage1, phase: "error", error: why };
    if (isFetching(this.stage2)) this.stage2 = { ...this.stage2, phase: "error", error: why };
    this.lastError = why;
    this.overallState = "error";
    this.emit();
  }

  /** When nothing is being fetched any more, however it ended. */
  async whenEnded(): Promise<void> {
    while (this.runningPromise) await this.runningPromise;
  }

  /** Resumes a previously paused or interrupted two-stage warmup from `.part` via HTTP `Range`. */
  resume(): Promise<TwoStageOnboardingSnapshot> {
    return this.start(this.lastStartInput ?? {});
  }

  /**
   * Takes up a warmup that an earlier run of the app left unfinished: it is `paused` with what
   * is on disk, and only `resume()` fetches the rest. Reads two sizes, writes and fetches nothing.
   * `firstInUse`: she already thinks with the first of the two.
   */
  async restore(
    input: StartTwoStageWarmupInput,
    firstInUse: boolean,
  ): Promise<TwoStageOnboardingSnapshot> {
    const waiting = async (stage: StageDownloadState): Promise<StageDownloadState> => ({
      ...stage,
      phase: "paused",
      receivedBytes: await bytesHere(stage),
    });
    const [stage1, stage2] = this.stagesFor(input);
    const [first, second] = await Promise.all([stage1 && waiting(stage1), waiting(stage2)]);
    // Something else was started or bound while the disk was read.
    if (this.overallState !== "idle") return this.getSnapshot();
    this.lastStartInput = { ...input };
    this.stage1 = first;
    this.stage2 = second;
    if (first && firstInUse) {
      this.stage1 = { ...first, phase: "ready", receivedBytes: first.totalBytes };
      this.activeModel = {
        stage: 1,
        id: first.artifact.id,
        label: first.artifact.label,
        pathOrUrl: first.destPath,
        sha256: null,
        activatedAt: new Date(this.nowMs()).toISOString(),
      };
      this.hotSwapState = "stage1-active";
    }
    this.overallState = "paused";
    return this.getSnapshot();
  }

  /** The files `input` stands for, with nothing fetched yet. */
  private stagesFor(
    input: StartTwoStageWarmupInput,
  ): [StageDownloadState | null, StageDownloadState] {
    const untouched = (stage: 1 | 2, artifact: OnboardingModelArtifact): StageDownloadState => ({
      stage,
      artifact,
      destPath: resolveSafeArtifactPath(this.options.modelsDir, artifact.fileName),
      phase: "idle",
      receivedBytes: 0,
      totalBytes: artifact.sizeBytes,
      resumedFromBytes: 0,
      bytesPerSec: 0,
      etaSeconds: null,
      xetCas: null,
      verifiedSha256: null,
      error: null,
    });
    return [
      input.stage1Artifact === null
        ? null
        : untouched(1, input.stage1Artifact ?? getDefaultStage1Artifact()),
      untouched(
        2,
        input.stage2Artifact ??
          resolveStage2PrimaryArtifact(input.primaryTier ?? "auto", input.totalVramBytes ?? null),
      ),
    ];
  }

  /** Takes `input` for what is fetched next; what is here of the same files still counts. */
  private getReady(input: StartTwoStageWarmupInput): void {
    this.lastStartInput = { ...input };
    this.lastError = null;
    this.startedAtMs ??= this.nowMs();
    const [stage1, stage2] = this.stagesFor(input);
    // One that is over says nothing about the disk any more: a file may have been deleted.
    const done = this.overallState === "complete" || this.overallState === "cancelled";
    if (done) this.hotSwapState = "none";
    if (done || this.stage1?.artifact.fileName !== stage1?.artifact.fileName) this.stage1 = stage1;
    if (done || this.stage2?.artifact.fileName !== stage2.artifact.fileName) this.stage2 = stage2;
  }

  /** Whether `input` stands for the files that are being fetched now. */
  private isFetchingFor(input: StartTwoStageWarmupInput): boolean {
    const [stage1, stage2] = this.stagesFor(input);
    return (
      this.stage1?.artifact.fileName === stage1?.artifact.fileName &&
      this.stage2?.artifact.fileName === stage2.artifact.fileName
    );
  }

  /** Fetches the file of one stage, from what is here of it, and notes how that ended. */
  private async fetchStage(at: "stage1" | "stage2", signal: AbortSignal): Promise<string> {
    const stage = this[at];
    if (!stage) throw new Error("There is no such part of this download.");
    this[at] = { ...stage, phase: "downloading", error: null };
    this.emit();
    const receivedBytes = await bytesHere(stage);
    signal.throwIfAborted();
    this[at] = { ...stage, phase: "downloading", error: null, receivedBytes };
    const done = await (this.options.fetchFile ?? downloadPinnedFileWithRange)({
      artifact: stage.artifact,
      destPath: stage.destPath,
      fetchImpl: this.options.fetchImpl,
      allowedOrigins: this.options.allowedOrigins,
      enableXetCasHeaders: this.options.enableXetCasHeaders,
      signal,
      onProgress: this.noteProgress(at, signal),
    });
    signal.throwIfAborted();
    this[at] = {
      ...stage,
      phase: "ready",
      receivedBytes: done.sizeBytes,
      totalBytes: done.sizeBytes,
      resumedFromBytes: done.resumedFromBytes ?? 0,
      etaSeconds: 0,
      xetCas: done.xetCas ?? null,
      verifiedSha256: done.sha256,
      error: null,
    };
    return done.destPath;
  }

  /**
   * Starts (or resumes) the Two-Stage Instant-Warmup Pipeline:
   *   1. Downloads & SHA-256-verifies Stage 1 (`0.8B` instant warmup) and activates it immediately.
   *   2. Downloads & SHA-256-verifies Stage 2 (primary `4B/9B/27B/xl`) in the background with
   *      HTTP `Range` `.part` resumption, then hot-swaps cleanly at a turn boundary!
   */
  start(input: StartTwoStageWarmupInput = {}): Promise<TwoStageOnboardingSnapshot> {
    if (this.runningPromise) {
      if (this.abortController?.signal.aborted === false) {
        if (this.isFetchingFor(input)) return this.runningPromise;
        // One brain at a time: this one takes the place of the one that is being fetched.
        this.abortController.abort();
      }
      // A pause or a cancel takes a moment to end the run it stopped. What is asked for since
      // then begins after it, unless it was taken back by then; it is shown at once.
      const asked = { ...input };
      this.startAfterRun = asked;
      this.getReady(asked);
      const next = this.stage1 && this.stage1.phase !== "ready" ? "stage1" : "stage2";
      const stage = this[next];
      if (stage && stage.phase !== "ready") {
        this[next] = { ...stage, phase: "downloading", error: null };
        this.overallState =
          next === "stage1" ? "stage1-downloading" : "stage1-ready-stage2-downloading";
      }
      this.emit();
      return this.runningPromise.then(() =>
        this.startAfterRun === asked ? this.start(asked) : this.getSnapshot(),
      );
    }

    this.startAfterRun = null;
    this.getReady(input);

    const run = async (): Promise<TwoStageOnboardingSnapshot> => {
      this.abortController = new AbortController();
      const { signal } = this.abortController;

      try {
        // ── Stage 1: Instant Warmup (~500 MB 0.8B) ─────────────────────────
        if (this.stage1 && this.stage1.phase !== "ready") {
          this.overallState = "stage1-downloading";
          const destPath = await this.fetchStage("stage1", signal);
          this.stage1ReadyElapsedMs =
            this.startedAtMs !== null ? Math.max(0, this.nowMs() - this.startedAtMs) : 0;

          const active1: ActiveOnboardingModel = {
            stage: 1,
            id: this.stage1.artifact.id,
            label: this.stage1.artifact.label,
            pathOrUrl: destPath,
            sha256: this.stage1.verifiedSha256,
            activatedAt: new Date(this.nowMs()).toISOString(),
          };
          await this.options.onActivateModel?.(active1, {
            isHotSwap: false,
            waitedForTurnId: null,
          });
          this.activeModel = active1;
          this.hotSwapState = "stage1-active";
          this.emit();
        }

        // ── Stage 2: Background Primary Model Download + Turn-Boundary Hot-Swap ─
        // Stopped while the first one was put to use: the second one is not begun.
        signal.throwIfAborted();
        if (this.stage2 && this.stage2.phase !== "ready") {
          this.overallState = "stage1-ready-stage2-downloading";
          const destPath = await this.fetchStage("stage2", signal);
          this.stage2ReadyElapsedMs =
            this.startedAtMs !== null ? Math.max(0, this.nowMs() - this.startedAtMs) : 0;

          const readyPrimary: ActiveOnboardingModel = {
            stage: 2,
            id: this.stage2.artifact.id,
            label: this.stage2.artifact.label,
            pathOrUrl: destPath,
            sha256: this.stage2.verifiedSha256,
            activatedAt: new Date(this.nowMs()).toISOString(),
          };

          if (this.activeTurnId !== null) {
            // Queue cleanly for the next turn boundary — NEVER interrupt an in-flight turn!
            this.pendingStage2Ready = readyPrimary;
            this.hotSwapState = "queued-for-turn-boundary";
            this.overallState = "queued-hotswap";
            this.emit();
          } else {
            await this.performHotSwap(readyPrimary, null);
          }
        } else if (this.stage2?.phase === "ready" && this.hotSwapState === "stage1-active") {
          const readyPrimary: ActiveOnboardingModel = {
            stage: 2,
            id: this.stage2.artifact.id,
            label: this.stage2.artifact.label,
            pathOrUrl: this.stage2.destPath,
            sha256: this.stage2.verifiedSha256,
            activatedAt: new Date(this.nowMs()).toISOString(),
          };
          if (this.activeTurnId !== null) {
            this.pendingStage2Ready = readyPrimary;
            this.hotSwapState = "queued-for-turn-boundary";
            this.overallState = "queued-hotswap";
            this.emit();
          } else {
            await this.performHotSwap(readyPrimary, null);
          }
        }

        return this.getSnapshot();
      } catch (error) {
        // Whoever stopped it has said by now what holds instead, also when that is a new start.
        if (signal.aborted) return this.getSnapshot();
        const safeMsg = withoutSecrets(error instanceof Error ? error.message : String(error)).slice(
          0,
          400,
        );
        const failed = isFetching(this.stage1) ? "stage1" : "stage2";
        const stage = this[failed];
        // A file that did not match its pin is gone: what is left is on the disk, not in memory.
        const receivedBytes = stage ? await bytesHere(stage) : 0;
        if (signal.aborted) return this.getSnapshot();
        this.lastError = safeMsg;
        if (isFetching(stage)) {
          this[failed] = { ...stage, phase: "error", error: safeMsg, receivedBytes };
        }
        this.overallState = "error";
        this.emit();
        return this.getSnapshot();
      } finally {
        this.abortController = null;
        this.runningPromise = null;
      }
    };

    this.runningPromise = run();
    return this.runningPromise;
  }
}
