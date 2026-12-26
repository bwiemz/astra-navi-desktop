import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { endLeftHelpers, endsWithTheApp } from "./helperLifeline.ts";
import { loadSharp } from "./lazySharp.ts";
import type { VisionSpawnArbitrationDecision } from "./resourceGovernor.ts";
import {
  allocateLoopbackPort,
  buildLlamaServerEnvImpl,
  buildLlamaVisionServerArgs,
  findLlamaServerBinaryImpl,
  parseLlamaBinaryBuildFromPathImpl,
} from "./visionSidecar/binaryDiscovery.ts";
import {
  MAX_VISION_RESPONSE_BYTES,
  NIGHTWATCH_DECISION_GBNF,
  REFLEX_ACTION_STATIC_SYSTEM_PROMPT,
  buildFrameWindowMessagesImpl,
  buildVisionMessages,
  extractAssistantMessageText,
  readBoundedResponseTextImpl,
  sanitizeVisionOutput,
} from "./visionSidecar/messages.ts";
import {
  DEFAULT_FAILURE_BACKOFF_BASE_MS,
  DEFAULT_FAILURE_BACKOFF_MAX_MS,
  DEFAULT_IDLE_UNLOAD_MS,
  DEFAULT_KILL_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  MAX_STDERR_TAIL_CHARS,
  SidecarDisposedError,
  chooseSidecarGpuLayers,
  downloadVisionWeights,
  ensureSidecarPinnedFiles,
  resolveVisionSidecarStatus,
  terminateSidecarChild,
  waitForSidecarHealth,
} from "./visionSidecar/sidecarLifecycle.ts";
import { TurnQueue } from "./visionSidecar/turnQueue.ts";
import type {
  FindLlamaServerBinaryOptions,
  LlamaVisionServerArgsInput,
  LlamaVisionSidecarOptions,
  NativeDpiCropRect,
  NightWatchDecision,
  NightWatchEvaluationResult,
  NightWatchRoiFrame,
  NightWatchTelemetrySnapshot,
  ReflexActionDslCommand,
  ReflexActionDslKind,
  ReflexActionSidecarOptions,
  ReflexActionTickResult,
  VisionDescribeOptions,
  VisionDescriber,
  VisionFrameWindowItem,
  VisionFrameWindowOptions,
  VisionFrameWindowResult,
  VisionSidecarStatus,
} from "./visionSidecar/types.ts";

/**
 * Local `llama-server` + `mmproj` Native Vision Sidecar.
 *
 * `node-llama-cpp` 3.22.3 has no image input, so `look_at_screen` can route screenshots
 * (and Set-of-Mark numbered overlays) through a strictly loopback-only `llama-server`
 * sidecar running the active brain's `mmproj` GGUF. Pixels never leave `127.0.0.1`,
 * the sidecar starts lazily on demand with a per-session random bearer token, and
 * unloads automatically after an idle window or when a fullscreen game needs the GPU.
 */

export const MAX_IMAGE_EDGE_PX = 1280;
export const EXPLICIT_INSPECT_EDGE_PX = MAX_IMAGE_EDGE_PX;
export const AMBIENT_KEYFRAME_EDGE_PX = 640;
export const MAX_FRAME_WINDOW_FRAMES = 4;
export const NATIVE_DPI_CROP_EDGE_PX = 512;
export const NATIVE_DPI_WIDE_CROP_EDGE_PX = 768;
export const REFLEX_ACTION_ROI_MAX_EDGE_PX = 384;
export const REFLEX_ACTION_MAX_TOKENS = 12;

export {
  MAX_VISION_RESPONSE_BYTES,
  NIGHTWATCH_DECISION_GBNF,
  REFLEX_ACTION_STATIC_SYSTEM_PROMPT,
  buildLlamaVisionServerArgs,
  buildVisionMessages,
  sanitizeVisionOutput,
};

export type {
  FindLlamaServerBinaryOptions,
  LlamaVisionServerArgsInput,
  LlamaVisionSidecarOptions,
  NativeDpiCropRect,
  NightWatchDecision,
  NightWatchEvaluationResult,
  NightWatchRoiFrame,
  NightWatchTelemetrySnapshot,
  ReflexActionDslCommand,
  ReflexActionDslKind,
  ReflexActionSidecarOptions,
  ReflexActionTickResult,
  VisionDescribeOptions,
  VisionDescriber,
  VisionFrameWindowItem,
  VisionFrameWindowOptions,
  VisionFrameWindowResult,
  VisionSidecarStatus,
};

/**
 * Phase v7.5 System-1 GBNF Grammar constraining Micro-VLM (`Qwen3.5-0.8B`) output to
 * strictly 1–4 tokens (`N | L | R | U | D | J | A | C x y | H k ms`) for sub-45ms decode.
 */
export const REFLEX_ACTION_DSL_GBNF = [
  'root ::= "N" | "L" | "R" | "U" | "D" | "J" | "A" | click | hold',
  'click ::= "C " coord " " coord',
  'hold ::= "H " key " " ms',
  'coord ::= [0-9] | [1-9][0-9] | [1-9][0-9][0-9] | [1-3][0-9][0-9][0-9]',
  'key ::= [a-z] | "up" | "dn" | "lt" | "rt" | "sp"',
  'ms ::= [1-9][0-9] | [1-4][0-9][0-9] | "500"',
].join("\n");

/** Parses and validates a 1–4 token System-1 Action DSL reply fail-closed (defaults to `N`). */
export function parseReflexActionDsl(raw: string): ReflexActionDslCommand {
  const cleaned = sanitizeVisionOutput(raw).trim();
  const singleMap: Readonly<Record<string, ReflexActionDslKind>> = {
    N: "noop",
    L: "left",
    R: "right",
    U: "up",
    D: "down",
    J: "jump",
    A: "act",
  };
  const direct = singleMap[cleaned];
  if (direct) {
    return { kind: direct, raw: cleaned, valid: true };
  }
  const clickMatch = /^C\s+(\d{1,4})\s+(\d{1,4})$/.exec(cleaned);
  if (clickMatch?.[1] && clickMatch[2]) {
    const x = Number.parseInt(clickMatch[1], 10);
    const y = Number.parseInt(clickMatch[2], 10);
    if (x >= 0 && x <= 3999 && y >= 0 && y <= 3999) {
      return { kind: "click", raw: `C ${x} ${y}`, x, y, valid: true };
    }
  }
  const holdMatch = /^H\s+([a-z]|up|dn|lt|rt|sp)\s+(\d{2,3})$/.exec(cleaned);
  if (holdMatch?.[1] && holdMatch[2]) {
    const holdMs = Number.parseInt(holdMatch[2], 10);
    if (holdMs >= 10 && holdMs <= 500) {
      return {
        kind: "hold",
        raw: `H ${holdMatch[1]} ${holdMs}`,
        key: holdMatch[1],
        holdMs,
        valid: true,
      };
    }
  }
  return { kind: "noop", raw: "N", valid: false };
}

/**
 * `NightWatch-0.8B` `10–15 Hz` proactive desktop ROI watcher (`Interrupt` / `Void` / `Wake`).
 * Runs deterministic sub-ms fast checks first and can optionally escalate ambiguous ROI frames
 * to a local loopback `NightWatch-0.8B` / `Qwen3.5-0.8B` GBNF endpoint.
 */
export class NightWatchWatcher {
  private readonly cadenceHz: number;
  private readonly modalInterruptThreshold: number;
  private readonly settleThresholdMs: number;
  private readonly settleDeltaCeiling: number;
  private readonly defaultSafetyMarginPx: number;
  private evaluations = 0;
  private interruptCount = 0;
  private voidCount = 0;
  private wakeCount = 0;
  private continueCount = 0;
  private savedWaitMs = 0;
  private lastDecision: NightWatchDecision = "Continue";
  private enabled = true;

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.lastDecision = "Continue";
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  constructor(
    options: {
      cadenceHz?: number;
      modalInterruptThreshold?: number;
      settleThresholdMs?: number;
      settleDeltaCeiling?: number;
      defaultSafetyMarginPx?: number;
    } = {},
  ) {
    this.cadenceHz = Math.max(10, Math.min(15, Math.round(options.cadenceHz ?? 12)));
    this.modalInterruptThreshold = options.modalInterruptThreshold ?? 0.65;
    this.settleThresholdMs = options.settleThresholdMs ?? 120;
    this.settleDeltaCeiling = options.settleDeltaCeiling ?? 0.015;
    this.defaultSafetyMarginPx = options.defaultSafetyMarginPx ?? 14;
  }

  evaluateFrame(frame: NightWatchRoiFrame): NightWatchEvaluationResult {
    const t0 = performance.now();
    if (!this.enabled) {
      this.lastDecision = "Continue";
      return {
        decision: "Continue",
        reason: "NightWatch watcher disabled in Settings.",
        frameSeq: frame.frameSeq,
        latencyMs: Math.max(0.01, performance.now() - t0),
        source: "deterministic-fast-path",
      };
    }
    this.evaluations += 1;

    // 1. `Void` — discard pending click right before HID if target drifted or ROI hash diverged.
    const margin = frame.safetyMarginPx ?? this.defaultSafetyMarginPx;
    if (frame.pendingHidAction) {
      const hashMismatch =
        typeof frame.expectedRoiHash === "string" &&
        frame.expectedRoiHash.length > 0 &&
        frame.roiHash !== frame.expectedRoiHash;
      if (hashMismatch || frame.targetMovedPx > margin || frame.modalAlertScore >= this.modalInterruptThreshold) {
        this.voidCount += 1;
        this.lastDecision = "Void";
        return {
          decision: "Void",
          reason: hashMismatch
            ? "Pre-commit ROI hash diverged before HID commit."
            : frame.modalAlertScore >= this.modalInterruptThreshold
              ? `Unexpected modal alert (${frame.modalAlertScore.toFixed(2)}) detected before HID commit.`
              : `Target moved ${frame.targetMovedPx.toFixed(1)}px (> ${margin}px safety margin).`,
          frameSeq: frame.frameSeq,
          latencyMs: Math.max(0.01, performance.now() - t0),
          source: "deterministic-fast-path",
        };
      }
    }

    // 2. `Interrupt` — abort stale System-2 reasoning mid-generation on alarm or major scene shift.
    if (
      frame.activeBrainReasoning &&
      (frame.modalAlertScore >= this.modalInterruptThreshold || frame.meanLumaDelta >= 0.32)
    ) {
      this.interruptCount += 1;
      this.lastDecision = "Interrupt";
      return {
        decision: "Interrupt",
        reason:
          frame.modalAlertScore >= this.modalInterruptThreshold
            ? `Urgent modal/alarm (${frame.modalAlertScore.toFixed(2)}) interrupted stale S2 reasoning.`
            : `Sharp scene transition (delta=${frame.meanLumaDelta.toFixed(2)}) invalidated S2 reasoning.`,
        frameSeq: frame.frameSeq,
        latencyMs: Math.max(0.01, performance.now() - t0),
        source: "deterministic-fast-path",
      };
    }

    // 3. `Wake` — end post-action wait immediately once UI settles cleanly.
    if (
      frame.waitingForUiSettle &&
      frame.uiSettledMs >= this.settleThresholdMs &&
      frame.meanLumaDelta <= this.settleDeltaCeiling &&
      frame.modalAlertScore < this.modalInterruptThreshold
    ) {
      this.wakeCount += 1;
      this.savedWaitMs += Math.max(0, 600 - frame.uiSettledMs);
      this.lastDecision = "Wake";
      return {
        decision: "Wake",
        reason: `UI settled in ${frame.uiSettledMs}ms (delta=${frame.meanLumaDelta.toFixed(4)}); waking S2 early.`,
        frameSeq: frame.frameSeq,
        latencyMs: Math.max(0.01, performance.now() - t0),
        source: "deterministic-fast-path",
      };
    }

    this.continueCount += 1;
    this.lastDecision = "Continue";
    return {
      decision: "Continue",
      reason: "ROI stream steady; continuing current phase.",
      frameSeq: frame.frameSeq,
      latencyMs: Math.max(0.01, performance.now() - t0),
      source: "deterministic-fast-path",
    };
  }

  snapshot(): NightWatchTelemetrySnapshot {
    return {
      cadenceHz: this.cadenceHz,
      evaluations: this.evaluations,
      interruptCount: this.interruptCount,
      voidCount: this.voidCount,
      wakeCount: this.wakeCount,
      continueCount: this.continueCount,
      savedWaitMs: this.savedWaitMs,
      lastDecision: this.lastDecision,
    };
  }

  reset(): void {
    this.evaluations = 0;
    this.interruptCount = 0;
    this.voidCount = 0;
    this.wakeCount = 0;
    this.continueCount = 0;
    this.savedWaitMs = 0;
    this.lastDecision = "Continue";
  }
}

/** Validates that a vision sidecar endpoint is strictly loopback (`127.0.0.1` / `localhost` / `::1`). */
export function validateLoopbackVisionUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: "Vision endpoint URL is empty." };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Invalid vision endpoint URL." };
  }
  if (url.protocol !== "http:") {
    return {
      ok: false,
      reason: `Local vision sidecar must use http:// on loopback (got ${url.protocol}).`,
    };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "Vision endpoint URL must not embed credentials." };
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    return {
      ok: false,
      reason: `Refused non-loopback vision host "${host}"; screen pixels must stay on this computer.`,
    };
  }
  return { ok: true, url };
}

/** Extracts an upstream `llama.cpp` build number (e.g. `13559` from `.../b13559/llama-b13559/llama-server`). */
export function parseLlamaBinaryBuildFromPath(candidatePath: string): number {
  return parseLlamaBinaryBuildFromPathImpl(candidatePath);
}

/**
 * Finds an installed `llama-server` binary from explicit path, `ASTRA_NAVI_LLAMA_SERVER`,
 * non-Ollama `extraDirs`, modern Astra managed/benchmark caches (e.g. `~/.cache/astra-llama-bench/b<N>`
 * or `<userCacheDir>/llama-runtime`, preferring highest build number `b<N>` with strict symlink
 * containment), `PATH`, and finally legacy Ollama directories (`/usr/local/lib/ollama`,
 * `/usr/lib/ollama`) so stale `0.4.1-dev` installs never shadow modern `llama.cpp` releases.
 */
export function findLlamaServerBinary(
  explicitPath?: string,
  extraDirs: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
  envPath: string = process.env["PATH"] ?? "",
  options?: FindLlamaServerBinaryOptions,
): string | null {
  return findLlamaServerBinaryImpl(explicitPath, extraDirs, platform, envPath, options);
}

/**
 * Builds spawn environment for `llama-server`, automatically discovering sibling GGML GPU
 * backend directories (`cuda_v13`, `cuda_v12`, `vulkan`) when `llama-server` is bundled
 * alongside split backend plugins (such as Ollama's `/usr/local/lib/ollama/llama-server`),
 * as well as upstream `llama.cpp` tarball layouts where `libggml-cuda.so` lives directly
 * beside `llama-server` with optional sibling `cudart-*` runtime libraries.
 */
export function buildLlamaServerEnv(
  binaryPath: string,
  gpuLayers: "0" | "99" | number,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return buildLlamaServerEnvImpl(binaryPath, gpuLayers, baseEnv);
}

/**
 * Builds `llama-server` `libmtmd` multi-image interleaved chat messages for continuous
 * delta-vision (`describeFrameWindow()`), incorporating a bounded StreamingVLM-inspired
 * rolling text summary ring buffer and dual-slot VPI-safe output instructions.
 */
export function buildFrameWindowMessages(
  encodedFrames: readonly {
    readonly imageBase64: string;
    readonly timestampMs: number;
    readonly label?: string;
    readonly windowTitle?: string;
    readonly appName?: string;
  }[],
  options: VisionFrameWindowOptions,
): { role: "system" | "user"; content: string | { type: string; text?: string; image_url?: { url: string } }[] }[] {
  return buildFrameWindowMessagesImpl(encodedFrames, options);
}

/** Reads an HTTP response body with a strict byte ceiling so a misbehaving sidecar cannot OOM the host. */
export async function readBoundedResponseText(
  res: Response,
  maxBytes: number = MAX_VISION_RESPONSE_BYTES,
): Promise<string> {
  return readBoundedResponseTextImpl(res, maxBytes);
}

/**
 * Extracts a 1:1 native-DPI crop directly from an unscaled high-resolution PNG buffer
 * (Phase v7.2 Pass-2 fine grounding), avoiding any downscaling blur on small 4K icons.
 */
export async function extractNativeDpiCrop(
  imagePng: Buffer,
  crop: NativeDpiCropRect,
): Promise<{
  png: Buffer;
  crop: NativeDpiCropRect;
  sourceSize: { width: number; height: number };
}> {
  const sharp = await loadSharp();
  const img = sharp(imagePng);
  const meta = await img.metadata();
  const srcW = Math.max(1, meta.width ?? crop.width);
  const srcH = Math.max(1, meta.height ?? crop.height);
  const width = Math.max(1, Math.min(srcW, Math.round(crop.width)));
  const height = Math.max(1, Math.min(srcH, Math.round(crop.height)));
  const left = Math.max(0, Math.min(srcW - width, Math.round(crop.left)));
  const top = Math.max(0, Math.min(srcH - height, Math.round(crop.top)));
  const png = await sharp(imagePng)
    .extract({ left, top, width, height })
    .png({ compressionLevel: 6 })
    .toBuffer();
  return {
    png,
    crop: { left, top, width, height },
    sourceSize: { width: srcW, height: srcH },
  };
}

/**
 * Prepares an image PNG for vision inference: downscales coarse full-screen frames to
 * `maxEdgePx` (`<= 1280px`) while preserving exact 1:1 native DPI when `preserveNativeDpi` is set.
 */
export async function normalizeImageForVision(
  imagePng: Buffer,
  options?: Pick<VisionDescribeOptions, "preserveNativeDpi" | "maxEdgePx">,
): Promise<Buffer> {
  try {
    const sharp = await loadSharp();
    const img = sharp(imagePng);
    const meta = await img.metadata();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    if (options?.preserveNativeDpi === true) {
      // Preserve crisp 1:1 native monitor pixels (only guard against absurd >4096 buffers).
      if (w <= 4096 && h <= 4096) {
        return imagePng;
      }
    }
    const maxEdge = Math.max(
      128,
      Math.min(4096, Math.round(options?.maxEdgePx ?? MAX_IMAGE_EDGE_PX)),
    );
    if (w > maxEdge || h > maxEdge) {
      return await img
        .resize({ width: maxEdge, height: maxEdge, fit: "inside" })
        .png({ compressionLevel: 6 })
        .toBuffer();
    }
    return imagePng;
  } catch {
    return imagePng;
  }
}

interface VisionConnection {
  readonly baseUrl: string;
  readonly apiKey: string | null;
  /** The server takes one request at a time; further ones wait here, not in its queue. */
  readonly oneSlot: boolean;
}

export class LlamaVisionSidecar implements VisionDescriber {
  private readonly opts: LlamaVisionSidecarOptions;
  private readonly fetchImpl: typeof fetch;
  private child: ChildProcess | null = null;
  private runningBaseUrl: string | null = null;
  private runningApiKey: string | null = null;
  private runningKey: string | null = null;
  private runningOneSlot = false;
  private starting: Promise<VisionConnection | null> | null = null;
  private readonly turns = new TurnQueue();
  private bootAbort: AbortController | null = null;
  private inFlightRequests = 0;
  private inFlightWaiters: (() => void)[] = [];
  private disposeGeneration = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private consecutiveFailures = 0;
  private backoffUntilMs = 0;
  private lastError: string | null = null;
  private lastArbitration: VisionSpawnArbitrationDecision | null = null;
  private readonly recordedErrors = new WeakSet<object>();

  constructor(options: LlamaVisionSidecarOptions) {
    this.opts = options;
    const rawFetch = options.fetchImpl ?? fetch;
    // Enforce strict `redirect: "error"` on every loopback sidecar HTTP request so pixels/tokens
    // can never be redirected off-origin or chained across endpoints.
    this.fetchImpl = (async (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ): Promise<Response> => {
      const res = await rawFetch(input, { ...init, redirect: "error" });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`Refused local vision sidecar HTTP redirect (${res.status}).`);
      }
      return res;
    }) as typeof fetch;
  }

  /** True while a managed `llama-server` vision sidecar child process is currently alive. */
  isRunning(): boolean {
    return this.child !== null && this.runningBaseUrl !== null;
  }

  /** Returns the active managed `llama-server` PID when running, or `null` when unloaded (`0 MiB` VRAM). */
  childPid(): number | null {
    return this.child?.pid ?? null;
  }

  /**
   * Immediately unloads the ambient VLM sidecar when Game Mode engages so VLM VRAM drops
   * cleanly to `0 MiB` without tripping failure backoff.
   */
  async unloadForGameMode(): Promise<void> {
    if (!this.child && !this.starting) return;
    await this.dispose();
  }

  /** Returns the most recent `ResourceGovernor` vision spawn arbitration decision, if any. */
  lastArbitrationDecision(): VisionSpawnArbitrationDecision | null {
    return this.lastArbitration;
  }

  /** Clears failure backoff (e.g. after downloading weights or updating Settings). */
  resetBackoff(): void {
    this.consecutiveFailures = 0;
    this.backoffUntilMs = 0;
    this.lastError = null;
  }

  private recordFailure(err: unknown): void {
    // Deduplicate when concurrent callers share the same failed startup promise.
    if (typeof err === "object" && err !== null) {
      if (this.recordedErrors.has(err)) return;
      this.recordedErrors.add(err);
    }
    this.consecutiveFailures += 1;
    const baseMs = Math.max(50, this.opts.failureBackoffBaseMs ?? DEFAULT_FAILURE_BACKOFF_BASE_MS);
    const maxMs = Math.max(baseMs, this.opts.failureBackoffMaxMs ?? DEFAULT_FAILURE_BACKOFF_MAX_MS);
    const delayMs = Math.min(maxMs, baseMs * 2 ** (this.consecutiveFailures - 1));
    this.backoffUntilMs = Date.now() + delayMs;
    this.lastError = err instanceof Error ? err.message : String(err);
  }

  private inBackoff(): boolean {
    return Date.now() < this.backoffUntilMs;
  }

  /** Counts a look that failed, unless it was called off or the reader was put away meanwhile. */
  private noteFailure(err: unknown, genAtStart: number, signal: AbortSignal | undefined): void {
    if (this.disposeGeneration !== genAtStart || err instanceof SidecarDisposedError) return;
    if (!signal?.aborted) this.recordFailure(err);
  }

  /** Reports whether native vision is ready, needs small vision weights, or needs `llama-server`. */
  status(): VisionSidecarStatus {
    return resolveVisionSidecarStatus({
      opts: this.opts,
      backoffUntilMs: this.backoffUntilMs,
      lastError: this.lastError,
      runningBaseUrl: this.runningBaseUrl,
      hasChild: this.child !== null,
      validateLoopbackUrl: validateLoopbackVisionUrl,
      findBinary: findLlamaServerBinary,
    });
  }

  /** Downloads the lightweight dedicated vision model + `mmproj` (or migrates from a legacy brain projector). */
  async ensureMmprojDownloaded(
    onProgress?: (progress: { received: number; total: number }) => void,
    signal?: AbortSignal,
  ): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
    const result = await downloadVisionWeights(this.opts, onProgress, signal);
    if (!result.ok) return result;
    if (result.disposeBeforeReset) {
      await this.dispose();
    }
    if (result.resetBackoff) {
      this.resetBackoff();
    }
    return { ok: true, path: result.path };
  }

  private async ensurePinnedFiles(modelPath: string, mmprojPath: string): Promise<void> {
    await ensureSidecarPinnedFiles(this.opts, modelPath, mmprojPath);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleUnload(): void {
    this.clearIdleTimer();
    const delay = this.opts.idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS;
    const targetChild = this.child;
    if (delay <= 0 || !targetChild) return;
    this.idleTimer = setTimeout(() => {
      // Only dispose if this exact child is still the active process — a crashed child's
      // stale timer must NEVER abort a newer boot or a replacement child!
      if (this.child === targetChild) {
        void this.dispose();
      }
    }, delay);
    this.idleTimer.unref();
  }

  private async chooseGpuLayers(
    modelPath: string,
    mmprojPath: string,
    source: "dedicated" | "brain",
  ): Promise<"0" | "99"> {
    const result = await chooseSidecarGpuLayers(this.opts, modelPath, mmprojPath, source);
    if (result.arbitration !== undefined) {
      this.lastArbitration = result.arbitration;
    }
    return result.gpuLayers;
  }

  private async waitForHealth(
    baseUrl: string,
    apiKey: string | null,
    getSpawnError: () => Error | null,
    getStderrTail: () => string,
    isActiveChild: () => boolean,
    isDisposed: () => boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    await waitForSidecarHealth(
      this.fetchImpl,
      this.opts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      baseUrl,
      apiKey,
      getSpawnError,
      getStderrTail,
      isActiveChild,
      isDisposed,
      signal,
    );
  }

  private terminateChild(child: ChildProcess): Promise<void> {
    return terminateSidecarChild(child, this.opts.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS);
  }

  private waitForInFlight(timeoutMs = 2_000): Promise<void> {
    if (this.inFlightRequests <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        const idx = this.inFlightWaiters.indexOf(done);
        if (idx >= 0) this.inFlightWaiters.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      this.inFlightWaiters.push(done);
    });
  }

  /** Stops the current child process during an internal restart WITHOUT bumping `disposeGeneration`. */
  private async stopCurrentChild(): Promise<void> {
    // Yield one microtask so any caller whose `ensureReady()` just resolved can claim its
    // in-flight lease before we check `inFlightRequests`, then drain all active requests
    // (including image normalization and response JSON parsing) before terminating the old child.
    await Promise.resolve();
    const drainMs =
      this.opts.drainTimeoutMs ??
      Math.min(this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, 15_000);
    await this.waitForInFlight(drainMs);
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.runningBaseUrl = null;
    this.runningApiKey = null;
    this.runningKey = null;
    if (child) {
      await this.terminateChild(child);
    }
    await this.opts.resourceGovernor?.releaseSlot("vision");
  }

  private async ensureReady(
    signal?: AbortSignal,
  ): Promise<VisionConnection | null> {
    const enabled = this.opts.enabled ? this.opts.enabled() : true;
    if (!enabled) return null;

    const rawEndpoint = (this.opts.endpoint?.() ?? "").trim();
    if (rawEndpoint) {
      const checked = validateLoopbackVisionUrl(rawEndpoint);
      if (!checked.ok) return null;
      return { baseUrl: checked.url.origin, apiKey: null, oneSlot: false };
    }

    const st = this.status();
    if (!st.available || !st.binaryPath || !st.mmprojPath) return null;
    const binaryPath = st.binaryPath;
    const mmprojPath = st.mmprojPath;

    const enableMtp = this.opts.enableMtp?.() === true;
    const rawCpuMoe = this.opts.cpuMoeLayers?.() ?? null;
    const normalizedCpuMoe =
      typeof rawCpuMoe === "number" && Number.isFinite(rawCpuMoe) && rawCpuMoe >= 1
        ? Math.min(256, Math.floor(rawCpuMoe))
        : 0;
    const flagSuffix = `\0mtp=${enableMtp ? "1" : "0"}\0moe=${normalizedCpuMoe}`;
    const initialKeyPrefix = `${binaryPath}\0${st.modelPath}\0${mmprojPath}\0`;
    if (
      this.child &&
      this.runningBaseUrl &&
      this.runningKey?.startsWith(initialKeyPrefix) &&
      this.runningKey.endsWith(flagSuffix) &&
      (!this.opts.gpuBusy?.() || this.runningKey.includes(`${initialKeyPrefix}0\0`))
    ) {
      this.scheduleIdleUnload();
      return {
        baseUrl: this.runningBaseUrl,
        apiKey: this.runningApiKey,
        oneSlot: this.runningOneSlot,
      };
    }

    if (this.starting) return this.starting;

    const boot = (async (): Promise<VisionConnection | null> => {
      // Capture disposeGeneration BEFORE stopping the previous child so an external dispose()
      // arriving during restart teardown is never lost, and an internal restart never looks like
      // a deliberate shutdown to `describeImage()`.
      const gen = this.disposeGeneration;
      const bootAbort = new AbortController();
      this.bootAbort = bootAbort;
      const isDisposed = (): boolean => this.disposeGeneration !== gen || bootAbort.signal.aborted;
      const effectiveSignal = signal
        ? AbortSignal.any([signal, bootAbort.signal])
        : bootAbort.signal;

      try {
        if (this.child) await this.stopCurrentChild();
        if (isDisposed() || signal?.aborted) return null;

        await this.ensurePinnedFiles(st.modelPath, mmprojPath);
        if (isDisposed() || signal?.aborted) return null;

        await endLeftHelpers();
        await this.opts.beforeSpawn?.().catch(() => undefined);
        if (isDisposed() || signal?.aborted) return null;

        const gpuLayers = await this.chooseGpuLayers(st.modelPath, mmprojPath, st.modelSource);
        if (isDisposed() || signal?.aborted) return null;

        const serverFlags =
          (await this.opts.probeServerFlags?.(binaryPath).catch(() => null)) ?? null;
        if (isDisposed() || signal?.aborted) return null;
        const oneSlot = serverFlags?.parallel === true;

        const key = `${binaryPath}\0${st.modelPath}\0${mmprojPath}\0${gpuLayers}${flagSuffix}`;
        const port = await allocateLoopbackPort();
        if (isDisposed() || signal?.aborted) return null;

        const apiKey = randomBytes(24).toString("hex");
        const baseUrl = `http://127.0.0.1:${port}`;
        const args = buildLlamaVisionServerArgs({
          modelPath: st.modelPath,
          mmprojPath,
          port,
          apiKey,
          gpuLayers,
          ctxSize: 4096,
          enableMtp,
          cpuMoeLayers: normalizedCpuMoe > 0 ? normalizedCpuMoe : null,
          serverFlags,
        });
        // Per-spawn local stderr tail so concurrent/restarted processes never clobber each other's diagnostics.
        let stderrTail = "";
        let spawnError: Error | null = null;
        const child = endsWithTheApp(
          spawn(binaryPath, args, {
            stdio: ["ignore", "ignore", "pipe"],
            shell: false,
            windowsHide: true,
            env: buildLlamaServerEnv(binaryPath, gpuLayers),
          }),
        );
        if (isDisposed() || signal?.aborted) {
          await this.terminateChild(child);
          return null;
        }
        this.child = child;
        this.runningBaseUrl = baseUrl;
        this.runningApiKey = apiKey;
        this.runningKey = key;
        this.runningOneSlot = oneSlot;
        // Continuously drain stderr into a bounded per-process tail buffer so llama-server never stalls on a full OS pipe.
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
          stderrTail = (stderrTail + chunk).slice(-MAX_STDERR_TAIL_CHARS);
        });
        // Always catch spawn errors (e.g. ENOENT / EACCES) so a bad binary path never crashes Electron.
        child.on("error", (err: Error) => {
          spawnError = err;
          if (this.child === child) {
            this.clearIdleTimer();
            this.child = null;
            this.runningBaseUrl = null;
            this.runningApiKey = null;
            this.runningKey = null;
            void this.opts.resourceGovernor?.releaseSlot("vision");
          }
        });
        child.once("exit", () => {
          if (this.child === child) {
            this.clearIdleTimer();
            this.child = null;
            this.runningBaseUrl = null;
            this.runningApiKey = null;
            this.runningKey = null;
            void this.opts.resourceGovernor?.releaseSlot("vision");
          }
        });
        try {
          await this.waitForHealth(
            baseUrl,
            apiKey,
            () => spawnError,
            () => stderrTail,
            () => this.child === child,
            isDisposed,
            effectiveSignal,
          );
          if (isDisposed()) {
            if (this.child === child) {
              this.child = null;
              this.runningBaseUrl = null;
              this.runningApiKey = null;
              this.runningKey = null;
            }
            await this.terminateChild(child);
            await this.opts.resourceGovernor?.releaseSlot("vision");
            return null;
          }
          this.scheduleIdleUnload();
          return { baseUrl, apiKey, oneSlot };
        } catch (err) {
          if (this.child === child) {
            this.child = null;
            this.runningBaseUrl = null;
            this.runningApiKey = null;
            this.runningKey = null;
          }
          await this.terminateChild(child);
          await this.opts.resourceGovernor?.releaseSlot("vision");
          if (err instanceof SidecarDisposedError || isDisposed()) {
            return null;
          }
          throw err;
        }
      } finally {
        if (this.bootAbort === bootAbort) this.bootAbort = null;
      }
    })();

    this.starting = boot;
    try {
      return await boot;
    } finally {
      if (this.starting === boot) this.starting = null;
    }
  }

  /**
   * Asks the server one thing and returns what the model answered, or null when it is no longer
   * wanted. On a server with one slot it waits for its turn first; the request's own timeout
   * starts only once it is sent.
   */
  private async askServer(
    conn: VisionConnection,
    request: {
      /** Makes the request's body, pictures and all, once it is this request's turn. */
      readonly payload: () => Promise<Record<string, unknown>>;
      readonly signal: AbortSignal | undefined;
      readonly urgent?: boolean;
      /** Never sent while a game holds the card, also when the game began during the wait. */
      readonly ambient?: boolean;
    },
  ): Promise<{ readonly content: unknown; readonly baseUrl: string } | null> {
    const { payload, signal } = request;
    const gen = this.disposeGeneration;
    if (!conn.oneSlot) return this.sendToServer(conn, payload, signal);
    const failuresBefore = this.consecutiveFailures;
    const endTurn = await this.turns.take(signal, request.urgent);
    if (!endTurn) return null;
    try {
      // One look that failed during the wait says little about the server: this one tries it. After
      // two in a row those still waiting are let go, or each would run into its own timeout.
      const failuresMeanwhile = this.consecutiveFailures - failuresBefore;
      if (this.disposeGeneration !== gen || (this.inBackoff() && failuresMeanwhile > 1)) return null;
      if (request.ambient === true && this.opts.gpuBusy?.() === true) {
        await this.unloadForGameMode();
        return null;
      }
      // The server may have been put away or started anew during the wait.
      const current = await this.ensureReady(signal);
      return current ? await this.sendToServer(current, payload, signal) : null;
    } catch (err) {
      // Before the turn ends: the next in line goes by it.
      this.noteFailure(err, gen, signal);
      throw err;
    } finally {
      endTurn();
    }
  }

  private async sendToServer(
    conn: VisionConnection,
    makePayload: () => Promise<Record<string, unknown>>,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly content: unknown; readonly baseUrl: string } | null> {
    // Hold the in-flight lease across image normalization, the HTTP fetch AND the body reading so
    // a concurrent internal restart drains this request instead of killing the old child mid-flight.
    this.inFlightRequests += 1;
    try {
      const payload = await makePayload();
      if (signal?.aborted) return null;
      const timeoutSignal = AbortSignal.timeout(
        this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      );
      const post = (body: Record<string, unknown>): Promise<Response> =>
        this.fetchImpl(`${conn.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}),
          },
          redirect: "error",
          body: JSON.stringify(body),
          signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
        });
      let res = await post({ ...payload, chat_template_kwargs: { enable_thinking: false } });
      if (res.status === 400 || res.status === 422) {
        await res.body?.cancel().catch(() => undefined);
        res = await post(payload);
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`Local vision sidecar HTTP ${res.status}`);
      }
      const bodyText = await readBoundedResponseText(res, MAX_VISION_RESPONSE_BYTES);
      const data = JSON.parse(bodyText) as {
        choices?: { message?: { content?: unknown } }[];
      };
      this.resetBackoff();
      return { content: data?.choices?.[0]?.message?.content, baseUrl: conn.baseUrl };
    } finally {
      this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
      if (this.inFlightRequests === 0) {
        for (const waiter of this.inFlightWaiters.splice(0)) waiter();
      }
    }
  }

  /** Describes a PNG screenshot (or Set-of-Mark annotated PNG) using the local vision sidecar. */
  async describeImage(imagePng: Buffer, options: VisionDescribeOptions): Promise<string | null> {
    if (this.inBackoff()) return null;

    const genAtStart = this.disposeGeneration;
    try {
      const conn = await this.ensureReady(options.signal);
      if (!conn) return null;

      const isReflexMode = options.mode === "reflex-action";
      const answer = await this.askServer(conn, {
        payload: async () => {
          const cropped =
            isReflexMode && options.dirtyRect
              ? (await extractNativeDpiCrop(imagePng, options.dirtyRect)).png
              : imagePng;
          const normalized = await normalizeImageForVision(cropped, {
            preserveNativeDpi: isReflexMode ? false : options.preserveNativeDpi,
            maxEdgePx: isReflexMode
              ? Math.min(
                  options.maxEdgePx ?? REFLEX_ACTION_ROI_MAX_EDGE_PX,
                  REFLEX_ACTION_ROI_MAX_EDGE_PX,
                )
              : options.maxEdgePx,
          });
          const messages = buildVisionMessages(normalized.toString("base64"), options);
          return isReflexMode
            ? {
                messages,
                max_tokens: REFLEX_ACTION_MAX_TOKENS,
                temperature: 0,
                stream: false,
                cache_prompt: true,
                grammar: REFLEX_ACTION_DSL_GBNF,
              }
            : {
                messages,
                max_tokens: 512,
                temperature: 0.2,
                stream: false,
              };
        },
        signal: options.signal,
        urgent: isReflexMode,
      });
      if (!answer) return null;
      const text = extractAssistantMessageText(answer.content);
      this.scheduleIdleUnload();
      const cleaned = sanitizeVisionOutput(text);
      return cleaned.length > 0 ? cleaned : null;
    } catch (err) {
      // Deliberate shutdown (`dispose()`) or caller-initiated abort must NEVER count as a backoff failure.
      if (this.disposeGeneration !== genAtStart || err instanceof SidecarDisposedError) {
        return null;
      }
      this.noteFailure(err, genAtStart, options.signal);
      throw err;
    }
  }

  /**
   * Phase v7.3 Multi-Frame `libmtmd` Interleaved Inspector (`describeFrameWindow()`).
   *
   * - Adaptive edge budget: `640px` for ambient continuous keyframes (`mode: "ambient"`),
   *   `1280px` for explicit owner-triggered inspection (`mode: "explicit"`).
   * - Hard Game-Mode invariant: if `mode === "ambient"` while `gpuBusy()` is true, actively
   *   unloads the sidecar (`0 MiB` VRAM, `0` GPU frames/s) and returns `null`.
   * - Always enforces `redirect: "error"` and `<= 256 KiB` bounded HTTP response reads.
   */
  async describeFrameWindow(
    frames: readonly VisionFrameWindowItem[],
    options: VisionFrameWindowOptions,
  ): Promise<VisionFrameWindowResult | null> {
    if (frames.length === 0) return null;
    if (options.mode === "ambient" && this.opts.gpuBusy?.() === true) {
      await this.unloadForGameMode();
      return null;
    }
    if (this.inBackoff()) return null;

    const startedMs = performance.now();
    const genAtStart = this.disposeGeneration;
    const boundedFrames = frames.slice(-MAX_FRAME_WINDOW_FRAMES);
    const defaultEdge =
      options.mode === "ambient" ? AMBIENT_KEYFRAME_EDGE_PX : EXPLICIT_INSPECT_EDGE_PX;
    const maxEdgePx = Math.max(
      128,
      Math.min(
        options.mode === "ambient" ? AMBIENT_KEYFRAME_EDGE_PX : EXPLICIT_INSPECT_EDGE_PX,
        Math.round(options.maxEdgePx ?? defaultEdge),
      ),
    );

    try {
      const conn = await this.ensureReady(options.signal);
      if (!conn) return null;
      if (options.mode === "ambient" && this.opts.gpuBusy?.() === true) {
        await this.unloadForGameMode();
        return null;
      }

      const st = this.status();
      const answer = await this.askServer(conn, {
        payload: async () => {
          const encodedFrames = await Promise.all(
            boundedFrames.map(async (frame) => {
              const normalized = await normalizeImageForVision(frame.imagePng, { maxEdgePx });
              return {
                imageBase64: normalized.toString("base64"),
                timestampMs: frame.timestampMs,
                ...(frame.label ? { label: frame.label } : {}),
                ...(frame.windowTitle ? { windowTitle: frame.windowTitle } : {}),
                ...(frame.appName ? { appName: frame.appName } : {}),
              };
            }),
          );
          return {
            messages: buildFrameWindowMessages(encodedFrames, options),
            max_tokens: Math.max(128, Math.min(1024, Math.round(options.maxTokens ?? 512))),
            temperature: 0.1,
            stream: false,
          };
        },
        signal: options.signal,
        ambient: options.mode === "ambient",
      });
      if (!answer) return null;

      const text = extractAssistantMessageText(answer.content);
      this.scheduleIdleUnload();
      const cleaned = sanitizeVisionOutput(text);
      if (!cleaned) return null;
      return {
        text: cleaned,
        frameCount: boundedFrames.length,
        edgePx: maxEdgePx,
        latencyMs: Math.max(1, Math.round(performance.now() - startedMs)),
        modelLabel: st.modelLabel,
        endpoint: answer.baseUrl,
      };
    } catch (err) {
      if (this.disposeGeneration !== genAtStart || err instanceof SidecarDisposedError) {
        return null;
      }
      this.noteFailure(err, genAtStart, options.signal);
      throw err;
    }
  }

  async dispose(): Promise<void> {
    this.disposeGeneration += 1;
    this.clearIdleTimer();
    this.starting = null;
    this.bootAbort?.abort();
    const child = this.child;
    this.child = null;
    this.runningBaseUrl = null;
    this.runningApiKey = null;
    this.runningKey = null;
    if (child) {
      await this.terminateChild(child);
    }
    await this.opts.resourceGovernor?.releaseSlot("vision");
  }
}

/**
 * Dedicated ultra-low-latency System-1 `Qwen3.5-0.8B` (`Apache-2.0`) GBNF 1–4 Token Action DSL
 * loopback sidecar (`ctx = 512`, `enable_thinking: false`, pinned static KV prefix,
 * `cache_prompt: true`, strictly `127.0.0.1` + random bearer token, instant `0 MiB` anti-cheat eviction).
 */
export class ReflexActionSidecar {
  private readonly opts: ReflexActionSidecarOptions;
  private readonly fetchImpl: typeof fetch;
  private child: ChildProcess | null = null;
  private baseUrl: string | null = null;
  private apiKey: string | null = null;
  private antiCheatLocked = false;

  constructor(options: ReflexActionSidecarOptions) {
    this.opts = options;
    const rawFetch = options.fetchImpl ?? fetch;
    this.fetchImpl = (async (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ): Promise<Response> => {
      const res = await rawFetch(input, { ...init, redirect: "error" });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`Refused reflex sidecar HTTP redirect (${res.status}).`);
      }
      return res;
    }) as typeof fetch;
  }

  isRunning(): boolean {
    return this.child !== null && this.baseUrl !== null;
  }

  childPid(): number | null {
    return this.child?.pid ?? null;
  }

  /** Immediately evicts the sidecar on `ANTICHEAT_HID_LOCKED` (`0 MiB` VRAM). */
  async evictForAntiCheat(): Promise<void> {
    this.antiCheatLocked = true;
    await this.dispose();
  }

  clearAntiCheatLock(): void {
    this.antiCheatLocked = false;
  }

  async ensureStarted(signal?: AbortSignal): Promise<{ baseUrl: string; apiKey: string } | null> {
    if (this.antiCheatLocked) return null;
    if (this.child && this.baseUrl && this.apiKey) {
      return { baseUrl: this.baseUrl, apiKey: this.apiKey };
    }
    const bin = findLlamaServerBinary(this.opts.binaryPath, this.opts.extraBinDirs);
    if (!bin || !existsSync(this.opts.modelPath)) return null;

    let gpuLayers: "0" | "99" = this.opts.gpuLayers ?? "99";
    if (this.opts.resourceGovernor) {
      const decision = await this.opts.resourceGovernor.arbitrateReflexSlot({
        id: "reflex:s1-action-dsl",
        label: "System-1 Qwen3.5-0.8B Action DSL",
        requestedVramBytes: gpuLayers === "99" ? Math.round(1.1 * 1024 ** 3) : 0,
        estimatedRamBytes: Math.round(0.9 * 1024 ** 3),
        activeBurst: true,
        onEvict: async () => {
          await this.dispose();
        },
      });
      if (!decision.granted) return null;
      if (decision.device === "cpu") gpuLayers = "0";
    }

    const port = await allocateLoopbackPort();
    const apiKey = randomBytes(24).toString("hex");
    const baseUrl = `http://127.0.0.1:${port}`;
    const ctxSize = Math.max(256, Math.min(2048, Math.round(this.opts.ctxSize ?? 512)));
    const args: string[] = [
      "--model",
      this.opts.modelPath,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--api-key",
      apiKey,
      "--ctx-size",
      String(ctxSize),
      "-ngl",
      gpuLayers,
      "--parallel",
      "1",
      "--cache-prompt",
    ];
    // One short prefix, always the same: old prompts are never worth keeping in RAM for it.
    const serverFlags = (await this.opts.probeServerFlags?.(bin).catch(() => null)) ?? null;
    if (signal?.aborted || this.antiCheatLocked) return null;
    if (serverFlags?.cacheRam === true) args.push("--cache-ram", "0");
    if (this.opts.mmprojPath && existsSync(this.opts.mmprojPath)) {
      args.push("--mmproj", this.opts.mmprojPath);
      if (gpuLayers === "0") args.push("--no-mmproj-offload");
    }

    const child = endsWithTheApp(
      spawn(bin, args, {
        stdio: ["ignore", "ignore", "pipe"],
        shell: false,
        windowsHide: true,
        env: buildLlamaServerEnv(bin, gpuLayers),
      }),
    );
    let stderrTail = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2048);
    });
    this.child = child;
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;

    const deadline = Date.now() + (this.opts.startupTimeoutMs ?? 30_000);
    while (Date.now() < deadline) {
      if (signal?.aborted || this.antiCheatLocked) {
        await this.dispose();
        return null;
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        await this.dispose();
        throw new Error(`Reflex llama-server exited early (${sanitizeVisionOutput(stderrTail).slice(-200)})`);
      }
      try {
        const res = await this.fetchImpl(`${baseUrl}/health`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          redirect: "error",
          signal: AbortSignal.timeout(1000),
        });
        await res.body?.cancel().catch(() => undefined);
        if (res.ok) return { baseUrl, apiKey };
      } catch {
        // Still warming weights
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    await this.dispose();
    throw new Error("Timed out starting System-1 reflex llama-server.");
  }

  /**
   * Executes one GBNF-constrained 1–4 token Action DSL tick against the pinned KV prefix.
   * Uses `/completion` with `cache_prompt: true` + `n_keep: -1` + `grammar` for minimal TTFT.
   */
  async tickAction(
    roiStateCompact: string,
    options: { signal?: AbortSignal; maxTokens?: number } = {},
  ): Promise<ReflexActionTickResult | null> {
    if (this.antiCheatLocked) return null;
    const conn = await this.ensureStarted(options.signal);
    if (!conn) return null;

    const t0 = performance.now();
    const safeState = sanitizeVisionOutput(roiStateCompact).slice(0, 240);
    const prompt =
      `<|im_start|>system\n${REFLEX_ACTION_STATIC_SYSTEM_PROMPT}<|im_end|>\n` +
      `<|im_start|>user\n${safeState}<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n`;
    const timeoutSignal = AbortSignal.timeout(this.opts.requestTimeoutMs ?? 5_000);
    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    const res = await this.fetchImpl(`${conn.baseUrl}/completion`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${conn.apiKey}`,
      },
      redirect: "error",
      body: JSON.stringify({
        prompt,
        // GBNF stops immediately at 1–2 tokens for single-key actions (N|L|R|U|D|J|A) while
        // allowing digit-tokenized coordinates (C 420 280 / H d 120) to complete without truncation.
        n_predict: Math.max(1, Math.min(16, options.maxTokens ?? 12)),
        temperature: 0,
        top_k: 1,
        cache_prompt: true,
        n_keep: 48,
        grammar: REFLEX_ACTION_DSL_GBNF,
        stop: ["<|im_end|>", "\n"],
      }),
      signal: combinedSignal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`Reflex sidecar HTTP ${res.status}`);
    }
    const rawBody = await readBoundedResponseText(res, 64 * 1024);
    const parsed = JSON.parse(rawBody) as {
      content?: string;
      tokens_evaluated?: number;
      tokens_predicted?: number;
      tokens_cached?: number;
    };
    const latencyMs = Math.max(0.05, performance.now() - t0);
    const command = parseReflexActionDsl(typeof parsed.content === "string" ? parsed.content : "N");
    return {
      command,
      latencyMs,
      promptTokens: typeof parsed.tokens_evaluated === "number" ? parsed.tokens_evaluated : null,
      predictedTokens: typeof parsed.tokens_predicted === "number" ? parsed.tokens_predicted : null,
      cacheHitTokens: typeof parsed.tokens_cached === "number" ? parsed.tokens_cached : null,
    };
  }

  async dispose(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.baseUrl = null;
    this.apiKey = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 1500);
        timer.unref?.();
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    await this.opts.resourceGovernor?.releaseSlot("reflex:s1-action-dsl");
  }
}
