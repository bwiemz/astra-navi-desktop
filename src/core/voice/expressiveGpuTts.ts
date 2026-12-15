import { existsSync, readdirSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import {
  DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG,
  type ExpressiveGpuTtsConfig,
  type ExpressiveGpuTtsFallbackReason,
  type ExpressiveGpuTtsStatus,
} from "../../shared/nativeVoiceIpc.ts";
import type { HelperModelKey } from "../helperModels.ts";
import { certDerSha256, fingerprintsEqual } from "../lanOffload.ts";
import { LANGUAGES, type LanguageCode } from "../languages.ts";
import { isStrictLoopbackHost } from "../listenerSecurity.ts";
import { GIB, type ResourceGovernor } from "../resourceGovernor.ts";
import { withoutSecrets } from "../secrets.ts";
import { isPrivateLanHost } from "../workerMesh.ts";
import type {
  ProsodyHints,
  SpokenAudio,
  SpokenAudioStreamChunk,
  VoiceBackend,
  VoiceBackendKind,
} from "./backend.ts";
import { extractExpressiveCues } from "./expressiveAudio.ts";

/**
 * `V-4b`: Unified Optional `>= 16 GB` Local & Pinned-LAN Expressive GPU TTS Backend.
 *
 * Security & resource invariants:
 * - Strictly default-OFF (`enabled: false`) and `R-2` consent-gated (`userConsented: false`):
 *   zero network requests on default boot, when disabled, or when offline.
 * - Local GPU mode (`"local-gpu"`): loopback-only (`isStrictLoopbackHost`), consults
 *   `ResourceGovernor.recommendProfile()` + free VRAM, requires `>= 16 GB` VRAM tier
 *   (unless user explicitly sets `allowBelow16GbOverride: true`), and falls back cleanly to
 *   zero-VRAM-cliff Kokoro-82M `OnnxVoice` on constrained VRAM, Game Mode, timeout, or error.
 * - LAN GPU mode (`"lan-pinned"`): HTTPS-only over private LAN (`isPrivateLanHost`), refuses
 *   public internet / cloud metadata SSRF / embedded credentials / cross-origin redirects,
 *   and enforces **pre-transmit DER SHA-256 TLS certificate pinning** (`certDerSha256` +
 *   `fingerprintsEqual` from `lanOffload.ts`) on `secureConnect` BEFORE writing any HTTP
 *   headers or speech text!
 * - All error & status strings are scrubbed via `withoutSecrets()` before exposure.
 * - Streams incremental PCM16LE or RIFF/WAV chunks with `extractExpressiveCues()` compatible
 *   with Phase 0's `AudioContext` streaming visemes.
 */

const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_CHARS_RE = /[\u0000-\u0020\u007f\\@]/;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const MAX_WAV_HEADER_SCAN_BYTES = 16 * 1024;

function validateRelativeEndpointPath(
  baseUrl: URL,
  rawPath: string | undefined,
): { ok: true; url?: URL } | { ok: false; error: string } {
  if (rawPath === undefined) return { ok: true };
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: true };
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || UNSAFE_PATH_CHARS_RE.test(trimmed)) {
    return {
      ok: false,
      error: "Expressive GPU TTS endpointPath must be a relative path starting with '/'.",
    };
  }
  let resolved: URL;
  try {
    resolved = new URL(trimmed, baseUrl);
  } catch {
    return {
      ok: false,
      error: "Expressive GPU TTS endpointPath is invalid.",
    };
  }
  if (resolved.origin !== baseUrl.origin || resolved.username || resolved.password) {
    return {
      ok: false,
      error: "Expressive GPU TTS endpointPath must not override endpoint origin.",
    };
  }
  return { ok: true, url: resolved };
}

function scrubExpressiveText(text: string, extraSecret?: string): string {
  const withoutExplicit =
    extraSecret && extraSecret.length > 0 ? text.split(extraSecret).join("[hidden]") : text;
  return withoutSecrets(withoutExplicit);
}

export class ExpressiveGpuTtsError extends Error {
  readonly reason: ExpressiveGpuTtsFallbackReason;

  constructor(reason: ExpressiveGpuTtsFallbackReason, message: string) {
    super(withoutSecrets(message));
    this.name = "ExpressiveGpuTtsError";
    this.reason = reason;
  }
}

export function normalizeSha256Pin(raw: string | undefined): string {
  return (raw ?? "").replace(/[^0-9a-fA-F]/g, "").toLowerCase();
}

export interface EndpointValidationResult {
  ok: boolean;
  url?: URL;
  host: string | null;
  scope: "none" | "loopback" | "private-lan" | "rejected";
  pinnedSha256: string;
  reason: ExpressiveGpuTtsFallbackReason;
  error?: string;
}

/**
 * Validates the expressive GPU TTS endpoint URL, locality policy, and mandatory LAN TLS pin.
 * Refuses embedded credentials, non-loopback hosts in `"local-gpu"` mode, plaintext HTTP or
 * public/metadata/link-local hosts in `"lan-pinned"` mode, and missing/malformed SHA-256 pins.
 */
export interface CachedLocalQwen3TtsDetection {
  found: boolean;
  modelDir: string | null;
  layout: "direct" | "hf-cache" | "none";
}

/**
 * Detects a cached local `Qwen3-TTS-12Hz-0.6B-Base` checkout under `modelsRoot` without
 * making any network call, checking both `<modelsRoot>/Qwen3-TTS-12Hz-0.6B-Base` and
 * `<modelsRoot>/voice-hf/hub/models--Qwen--Qwen3-TTS-12Hz-0.6B-Base/snapshots/*`.
 */
export function detectCachedLocalQwen3Tts(modelsRoot: string): CachedLocalQwen3TtsDetection {
  const trimmed = modelsRoot.trim();
  if (!trimmed || !existsSync(trimmed)) {
    return { found: false, modelDir: null, layout: "none" };
  }
  const directDir = join(trimmed, "Qwen3-TTS-12Hz-0.6B-Base");
  if (
    existsSync(directDir) &&
    (existsSync(join(directDir, "config.json")) || existsSync(join(directDir, "model.safetensors")))
  ) {
    return { found: true, modelDir: directDir, layout: "direct" };
  }
  const snapshotsDir = join(
    trimmed,
    "voice-hf",
    "hub",
    "models--Qwen--Qwen3-TTS-12Hz-0.6B-Base",
    "snapshots",
  );
  if (existsSync(snapshotsDir)) {
    try {
      const entries = readdirSync(snapshotsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const candidate = join(snapshotsDir, entry.name);
        if (
          existsSync(join(candidate, "config.json")) ||
          existsSync(join(candidate, "model.safetensors"))
        ) {
          return { found: true, modelDir: candidate, layout: "hf-cache" };
        }
      }
    } catch {
      // Ignore unreadable cache dirs and report none.
    }
  }
  return { found: false, modelDir: null, layout: "none" };
}

export function validateExpressiveGpuTtsEndpoint(
  config: Pick<ExpressiveGpuTtsConfig, "mode" | "endpointUrl" | "pinnedCertSha256"> & {
    engine?: ExpressiveGpuTtsConfig["engine"];
    endpointPath?: string;
    hasLocalGpuBackend?: boolean;
  },
): EndpointValidationResult {
  const rawUrl = config.endpointUrl.trim();
  const normalizedPin = normalizeSha256Pin(config.pinnedCertSha256);

  if (config.mode === "off") {
    return {
      ok: false,
      host: null,
      scope: "none",
      pinnedSha256: normalizedPin,
      reason: "disabled",
    };
  }
  if (
    config.mode === "local-gpu" &&
    config.hasLocalGpuBackend === true &&
    (config.engine === undefined || config.engine === "qwen3-tts") &&
    (rawUrl === "" || rawUrl === "local-cached")
  ) {
    return {
      ok: true,
      host: "local-cached",
      scope: "loopback",
      pinnedSha256: normalizedPin,
      reason: "none",
    };
  }
  if (!rawUrl) {
    return {
      ok: false,
      host: null,
      scope: "none",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: "Expressive GPU TTS endpoint URL is empty.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      host: null,
      scope: "rejected",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: "Expressive GPU TTS endpoint URL is invalid.",
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      host: parsed.hostname || null,
      scope: "rejected",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: "Expressive GPU TTS endpoint URL must not embed credentials.",
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      host: parsed.hostname || null,
      scope: "rejected",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: `Unsupported Expressive GPU TTS URL scheme "${parsed.protocol}".`,
    };
  }

  const host = parsed.hostname;
  const loopback = isStrictLoopbackHost(host);
  const privateLan = isPrivateLanHost(host);

  const pathCheck = validateRelativeEndpointPath(parsed, config.endpointPath);
  if (!pathCheck.ok) {
    return {
      ok: false,
      host,
      scope: "rejected",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: pathCheck.error,
    };
  }

  if (config.mode === "local-gpu") {
    if (!loopback) {
      return {
        ok: false,
        host,
        scope: "rejected",
        pinnedSha256: normalizedPin,
        reason: "host-rejected",
        error: `Local GPU TTS mode permits loopback hosts only; refused "${host}".`,
      };
    }
    if (parsed.protocol === "https:" && normalizedPin.length > 0 && normalizedPin.length !== 64) {
      return {
        ok: false,
        host,
        scope: "loopback",
        pinnedSha256: normalizedPin,
        reason: "pin-required",
        error: "Expressive GPU TTS SHA-256 certificate pin must be 64 hex characters.",
      };
    }
    return {
      ok: true,
      url: parsed,
      host,
      scope: "loopback",
      pinnedSha256: normalizedPin,
      reason: "none",
    };
  }

  // `mode === "lan-pinned"`
  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      host,
      scope: "rejected",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: "LAN Expressive GPU TTS requires HTTPS with a pinned SHA-256 certificate.",
    };
  }

  if (!privateLan) {
    return {
      ok: false,
      host,
      scope: "rejected",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: `Refused non-LAN Expressive GPU TTS host "${host}"; public internet and link-local/metadata hosts are blocked.`,
    };
  }

  if (normalizedPin.length !== 64) {
    return {
      ok: false,
      host,
      scope: loopback ? "loopback" : "private-lan",
      pinnedSha256: normalizedPin,
      reason: "pin-required",
      error:
        "LAN Expressive GPU TTS requires a 64-hex SHA-256 DER certificate pin (fail-closed before transmitting text).",
    };
  }

  return {
    ok: true,
    url: parsed,
    host,
    scope: loopback ? "loopback" : "private-lan",
    pinnedSha256: normalizedPin,
    reason: "none",
  };
}

export interface ExpressiveGpuEligibility {
  eligible: boolean;
  reason: ExpressiveGpuTtsFallbackReason;
  detail: string;
  vramTier: string | null;
  endpoint: EndpointValidationResult;
}

/**
 * Pure policy evaluation for whether Expressive GPU TTS may run right now or should fall back
 * cleanly to zero-VRAM-cliff Kokoro-82M `OnnxVoice`.
 */
export function evaluateExpressiveGpuEligibility(params: {
  config: ExpressiveGpuTtsConfig;
  resourceGovernor?: ResourceGovernor;
  freeVramBytes?: number | null;
  gameModeActive?: boolean;
  offline?: boolean;
  handsOff?: boolean;
  coResidentBrainParamsB?: number;
  hasLocalGpuBackend?: boolean;
}): ExpressiveGpuEligibility {
  const { config, resourceGovernor } = params;
  const endpoint = validateExpressiveGpuTtsEndpoint({
    ...config,
    hasLocalGpuBackend: params.hasLocalGpuBackend,
  });
  const rec = resourceGovernor ? resourceGovernor.recommendProfile() : null;
  const vramTier = rec?.tier ?? null;

  if (!config.enabled || config.mode === "off") {
    return {
      eligible: false,
      reason: "disabled",
      detail: "Expressive GPU TTS is off (default); using local Kokoro-82M ONNX.",
      vramTier,
      endpoint,
    };
  }

  if (params.handsOff) {
    return {
      eligible: false,
      reason: "disabled",
      detail: "Hands-Off active: yielding expressive GPU TTS to local CPU Kokoro-82M ONNX.",
      vramTier,
      endpoint,
    };
  }

  if (!config.userConsented) {
    return {
      eligible: false,
      reason: "consent-required",
      detail: "Expressive GPU TTS requires explicit R-2 user consent before use.",
      vramTier,
      endpoint,
    };
  }

  const localCachedMode =
    config.mode === "local-gpu" &&
    params.hasLocalGpuBackend === true &&
    endpoint.ok &&
    endpoint.host === "local-cached";

  if (!endpoint.ok || (!endpoint.url && !localCachedMode)) {
    return {
      eligible: false,
      reason: endpoint.reason,
      detail: endpoint.error ?? "Expressive GPU TTS endpoint rejected.",
      vramTier,
      endpoint,
    };
  }

  if (params.gameModeActive) {
    return {
      eligible: false,
      reason: "game-mode",
      detail: "Game Mode active: yielding expressive GPU TTS to CPU Kokoro-82M ONNX.",
      vramTier,
      endpoint,
    };
  }

  if (config.mode === "lan-pinned" && params.offline) {
    return {
      eligible: false,
      reason: "offline-or-unreachable",
      detail: "Device is offline: skipping LAN expressive GPU TTS and falling back to local ONNX.",
      vramTier,
      endpoint,
    };
  }

  if (config.mode === "local-gpu") {
    const minVramGb = Math.max(8, config.minVramGb || 16);
    if (rec && !config.allowBelow16GbOverride) {
      if (!rec.allowGpuTts || rec.profile.nominalVramGb < minVramGb) {
        return {
          eligible: false,
          reason: "vram-tier-below-16gb",
          detail: `Detected VRAM tier "${rec.tier}" (${rec.profile.nominalVramGb} GB) is below the ${minVramGb} GB local GPU TTS threshold; using CPU Kokoro-82M ONNX.`,
          vramTier,
          endpoint,
        };
      }
    }

    const requestedProfile = resolveStreamingTtsProfile(String(config.engine), config.model);
    const minFreeGbRequired =
      requestedProfile === "chatterbox-turbo"
        ? Math.max(config.minFreeVramGb, STREAMING_TTS_PROFILES["chatterbox-turbo"].minFreeVramGb)
        : config.minFreeVramGb;
    const minFreeVramBytes = Math.max(0, minFreeGbRequired) * GIB;
    const liveFree =
      params.freeVramBytes !== undefined && params.freeVramBytes !== null
        ? params.freeVramBytes
        : rec && rec.freeVramBytes > 0
          ? rec.freeVramBytes
          : null;
    if (
      !config.allowBelow16GbOverride &&
      requestedProfile !== "kokoro-82m" &&
      rec
    ) {
      const tierCheck = selectStreamingTtsTier({
        requestedProfile,
        userOptIn: config.userConsented,
        totalVramGb: rec.profile.nominalVramGb,
        freeVramGb: liveFree !== null ? liveFree / GIB : null,
        coResidentBrainParamsB: params.coResidentBrainParamsB,
        transport: "local",
        gameModeActive: params.gameModeActive,
        handsOff: params.handsOff,
      });
      if (tierCheck.fellBackToCpu) {
        return {
          eligible: false,
          reason:
            tierCheck.fallbackReason === "insufficient-free-vram"
              ? "insufficient-free-vram"
              : "vram-tier-below-16gb",
          detail: tierCheck.reason,
          vramTier,
          endpoint,
        };
      }
    }
    if (
      !config.allowBelow16GbOverride &&
      minFreeVramBytes > 0 &&
      liveFree !== null &&
      liveFree < minFreeVramBytes
    ) {
      return {
        eligible: false,
        reason: "insufficient-free-vram",
        detail: `Free GPU VRAM (${(liveFree / GIB).toFixed(2)} GiB) is below required ${minFreeGbRequired.toFixed(1)} GiB headroom; using CPU Kokoro-82M ONNX.`,
        vramTier,
        endpoint,
      };
    }
  }

  return {
    eligible: true,
    reason: "none",
    detail:
      config.mode === "lan-pinned"
        ? `Pinned LAN HTTPS expressive GPU TTS ready (${endpoint.host}).`
        : `Local >= ${config.minVramGb} GB VRAM expressive GPU TTS ready.`,
    vramTier,
    endpoint,
  };
}

// --- Streaming PCM16LE & RIFF/WAVE Chunk Decoder -------------------------

interface DecodedPcmFrame {
  samples: Float32Array;
  sampleRate: number;
}

function decodePcm16InterleavedToMono(
  bytes: Uint8Array,
  channels: number,
): Float32Array {
  const safeChannels = Math.max(1, channels);
  const frameBytes = safeChannels * 2;
  const frameCount = Math.floor(bytes.byteLength / frameBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, frameCount * frameBytes);
  const out = new Float32Array(frameCount);
  if (safeChannels === 1) {
    for (let i = 0; i < frameCount; i += 1) {
      out[i] = view.getInt16(i * 2, true) / 32768;
    }
    return out;
  }
  for (let i = 0; i < frameCount; i += 1) {
    let sum = 0;
    const base = i * frameBytes;
    for (let ch = 0; ch < safeChannels; ch += 1) {
      sum += view.getInt16(base + ch * 2, true) / 32768;
    }
    out[i] = sum / safeChannels;
  }
  return out;
}

/**
 * Incremental decoder handling both raw `pcm_s16le` byte streams and streaming `RIFF/WAVE`
 * responses (including split headers and extra chunks before `"data"`).
 */
export class StreamingAudioChunkDecoder {
  private readonly defaultSampleRate: number;
  private mode: "detect" | "wav-header" | "pcm";
  private headerBuf: Buffer = Buffer.alloc(0);
  private carry: Buffer = Buffer.alloc(0);
  private sampleRate: number;
  private channels = 1;
  private remainingWavDataBytes: number | null = null;

  constructor(options: { defaultSampleRate: number; expectedFormat: "pcm_s16le" | "wav" }) {
    this.defaultSampleRate = Math.max(8_000, Math.round(options.defaultSampleRate));
    this.sampleRate = this.defaultSampleRate;
    this.mode = options.expectedFormat === "wav" ? "wav-header" : "detect";
  }

  push(chunk: Uint8Array): DecodedPcmFrame | null {
    if (chunk.byteLength === 0) return null;
    let incoming = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

    if (this.mode === "detect") {
      this.headerBuf = Buffer.concat([this.headerBuf, incoming]);
      const riffMagic = Buffer.from("RIFF", "ascii");
      const checkLen = Math.min(4, this.headerBuf.length);
      let couldBeRiff = true;
      for (let i = 0; i < checkLen; i += 1) {
        if (this.headerBuf[i] !== riffMagic[i]) {
          couldBeRiff = false;
          break;
        }
      }
      if (couldBeRiff && this.headerBuf.length < 4) return null;
      if (couldBeRiff && this.headerBuf.length >= 4) {
        this.mode = "wav-header";
        incoming = this.headerBuf;
        this.headerBuf = Buffer.alloc(0);
      } else {
        this.mode = "pcm";
        incoming = this.headerBuf;
        this.headerBuf = Buffer.alloc(0);
      }
    }

    if (this.mode === "wav-header") {
      this.headerBuf = Buffer.concat([this.headerBuf, incoming]);
      const parsed = this.tryParseWavHeader(this.headerBuf);
      if (!parsed) {
        if (this.headerBuf.length > MAX_WAV_HEADER_SCAN_BYTES) {
          throw new ExpressiveGpuTtsError("http-error", "Malformed or truncated WAV header from TTS server.");
        }
        return null;
      }
      this.sampleRate = parsed.sampleRate;
      this.channels = parsed.channels;
      this.remainingWavDataBytes = parsed.dataSize > 0 && parsed.dataSize < 0x7fffffff ? parsed.dataSize : null;
      this.mode = "pcm";
      incoming = this.headerBuf.subarray(parsed.dataOffset);
      this.headerBuf = Buffer.alloc(0);
      if (incoming.length === 0) return null;
    }

    if (this.remainingWavDataBytes !== null) {
      if (this.remainingWavDataBytes <= 0) return null;
      if (incoming.length > this.remainingWavDataBytes) {
        incoming = incoming.subarray(0, this.remainingWavDataBytes);
      }
      this.remainingWavDataBytes -= incoming.length;
    }

    const combined = this.carry.length > 0 ? Buffer.concat([this.carry, incoming]) : incoming;
    const frameBytes = this.channels * 2;
    const usable = combined.length - (combined.length % frameBytes);
    this.carry = combined.subarray(usable);
    if (usable === 0) return null;

    const samples = decodePcm16InterleavedToMono(combined.subarray(0, usable), this.channels);
    if (samples.length === 0) return null;
    return { samples, sampleRate: this.sampleRate };
  }

  private tryParseWavHeader(
    buf: Buffer,
  ): { sampleRate: number; channels: number; dataOffset: number; dataSize: number } | null {
    if (buf.length < 12) return null;
    if (buf.subarray(0, 4).toString("ascii") !== "RIFF" || buf.subarray(8, 12).toString("ascii") !== "WAVE") {
      throw new ExpressiveGpuTtsError("http-error", "Expected RIFF/WAVE header from expressive TTS endpoint.");
    }
    let offset = 12;
    let sampleRate = this.defaultSampleRate;
    let channels = 1;

    while (offset + 8 <= buf.length) {
      const chunkId = buf.subarray(offset, offset + 4).toString("ascii");
      const chunkSize = buf.readUInt32LE(offset + 4);
      const bodyStart = offset + 8;

      if (chunkId === "fmt ") {
        if (bodyStart + chunkSize > buf.length) return null;
        if (chunkSize >= 16) {
          const audioFormat = buf.readUInt16LE(bodyStart);
          channels = buf.readUInt16LE(bodyStart + 2);
          sampleRate = buf.readUInt32LE(bodyStart + 4);
          const bitsPerSample = buf.readUInt16LE(bodyStart + 14);
          if (audioFormat !== 1 || bitsPerSample !== 16) {
            throw new ExpressiveGpuTtsError(
              "http-error",
              `Unsupported WAV encoding (format=${audioFormat}, bits=${bitsPerSample}); expected 16-bit PCM.`,
            );
          }
        }
      } else if (chunkId === "data") {
        return {
          sampleRate: sampleRate > 0 ? sampleRate : this.defaultSampleRate,
          channels: Math.max(1, Math.min(8, channels)),
          dataOffset: bodyStart,
          dataSize: chunkSize,
        };
      }

      const padded = chunkSize + (chunkSize % 2);
      if (bodyStart + padded > buf.length) return null;
      offset = bodyStart + padded;
    }

    return null;
  }
}

// --- Pre-Transmit DER SHA-256 Pinned Streaming HTTP/HTTPS Transport ------

interface StreamingHttpResult {
  status: number;
  contentType: string;
  serverCertSha256: string | null;
  body: AsyncIterable<Buffer>;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function classifyNetworkError(err: unknown): ExpressiveGpuTtsError {
  if (err instanceof ExpressiveGpuTtsError) return err;
  const rawMessage = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "";
  if (code === "ETIMEDOUT" || /timed?\s*out|abort/i.test(rawMessage)) {
    return new ExpressiveGpuTtsError("timeout", rawMessage);
  }
  if (/pin|fingerprint|certificate/i.test(rawMessage)) {
    return new ExpressiveGpuTtsError("pin-mismatch", rawMessage);
  }
  return new ExpressiveGpuTtsError("offline-or-unreachable", rawMessage);
}

function readBoundedErrorBody(res: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    res.on("data", (chunk: Buffer) => {
      if (total >= MAX_ERROR_BODY_BYTES) return;
      const take = chunk.subarray(0, MAX_ERROR_BODY_BYTES - total);
      chunks.push(take);
      total += take.length;
    });
    res.on("end", () => resolve(withoutSecrets(Buffer.concat(chunks).toString("utf8").trim())));
    res.on("error", () => resolve(""));
  });
}

function openStreamingRequest(options: {
  url: URL;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  pinnedCertSha256?: string;
  caCertPem?: string;
  requirePrivateLanRemote?: boolean;
}): Promise<StreamingHttpResult> {
  const { url, method, headers, body, timeoutMs } = options;
  const isHttps = url.protocol === "https:";
  const expectedPin = normalizeSha256Pin(options.pinnedCertSha256);

  if (isHttps && options.pinnedCertSha256 !== undefined && expectedPin.length > 0 && expectedPin.length !== 64) {
    return Promise.reject(
      new ExpressiveGpuTtsError(
        "pin-required",
        "Expressive GPU TTS HTTPS pin must be a valid 64-hex SHA-256 digest.",
      ),
    );
  }

  return new Promise<StreamingHttpResult>((resolve, reject) => {
    let settled = false;
    let requestSent = false;
    let verifiedCertSha: string | null = null;

    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      reject(classifyNetworkError(err));
    };

    const reqHeaders: Record<string, string> = {
      ...headers,
      ...(body ? { "Content-Length": String(body.byteLength) } : {}),
    };

    const onResponse = (res: IncomingMessage): void => {
      // Defense-in-depth re-verification of peer certificate after handshake.
      if (isHttps && expectedPin.length === 64) {
        const tlsSocket = res.socket as TLSSocket;
        const peerCert = tlsSocket.getPeerCertificate(true);
        if (!peerCert.raw || peerCert.raw.length === 0) {
          req.destroy();
          fail(
            new ExpressiveGpuTtsError(
              "pin-mismatch",
              "Expressive TTS server certificate missing after TLS handshake.",
            ),
          );
          return;
        }
        const actualSha = certDerSha256(peerCert.raw);
        if (!fingerprintsEqual(actualSha, expectedPin)) {
          req.destroy();
          fail(
            new ExpressiveGpuTtsError(
              "pin-mismatch",
              `Expressive TTS TLS certificate SHA-256 pin mismatch (expected ${expectedPin.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…).`,
            ),
          );
          return;
        }
        verifiedCertSha = actualSha;
      }

      const status = res.statusCode ?? 0;
      if (isRedirectStatus(status)) {
        const location = typeof res.headers.location === "string" ? res.headers.location : "";
        res.destroy();
        if (location) {
          try {
            const next = new URL(location, url);
            if (next.origin !== url.origin) {
              fail(
                new ExpressiveGpuTtsError(
                  "host-rejected",
                  `Refused cross-origin redirect from ${url.origin} to ${next.origin}; no audio text was forwarded.`,
                ),
              );
              return;
            }
          } catch {
            // Invalid Location header -> fail closed.
          }
        }
        fail(
          new ExpressiveGpuTtsError(
            "host-rejected",
            `Refused HTTP ${status} redirect from expressive TTS endpoint ${url.origin}.`,
          ),
        );
        return;
      }

      if (status < 200 || status >= 300) {
        void readBoundedErrorBody(res).then((detail) => {
          fail(
            new ExpressiveGpuTtsError(
              "http-error",
              `Expressive GPU TTS endpoint returned HTTP ${status}${detail ? `: ${detail.slice(0, 200)}` : ""}.`,
            ),
          );
        });
        return;
      }

      if (settled) {
        res.destroy();
        return;
      }
      settled = true;

      // Wrap Node IncomingMessage in an AsyncIterable<Buffer> with clean error propagation.
      const iterable: AsyncIterable<Buffer> = {
        async *[Symbol.asyncIterator]() {
          for await (const raw of res) {
            yield Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
          }
        },
      };

      resolve({
        status,
        contentType: String(res.headers["content-type"] ?? ""),
        serverCertSha256: verifiedCertSha,
        body: iterable,
      });
    };

    const req = isHttps
      ? httpsRequest(
          {
            hostname: url.hostname,
            port: url.port ? Number(url.port) : 443,
            path: `${url.pathname}${url.search}`,
            method,
            headers: reqHeaders,
            ...(options.caCertPem ? { ca: options.caCertPem } : {}),
            // When pinned without a custom CA (self-signed LAN GPU host), pin verification is
            // strictly enforced on `secureConnect` BEFORE writing any HTTP headers/body bytes.
            rejectUnauthorized: expectedPin.length === 64 ? Boolean(options.caCertPem) : true,
            ...(expectedPin.length === 64
              ? {
                  checkServerIdentity: (_hostname, cert) => {
                    if (!cert.raw || cert.raw.length === 0) {
                      return new ExpressiveGpuTtsError(
                        "pin-mismatch",
                        "Expressive TTS server did not present a TLS certificate.",
                      );
                    }
                    const actualSha = certDerSha256(cert.raw);
                    if (!fingerprintsEqual(actualSha, expectedPin)) {
                      return new ExpressiveGpuTtsError(
                        "pin-mismatch",
                        `Expressive TTS TLS certificate SHA-256 pin mismatch (expected ${expectedPin.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…).`,
                      );
                    }
                    verifiedCertSha = actualSha;
                    return undefined;
                  },
                }
              : {}),
            agent: false,
            timeout: timeoutMs,
          },
          onResponse,
        )
      : httpRequest(
          {
            hostname: url.hostname,
            port: url.port ? Number(url.port) : 80,
            path: `${url.pathname}${url.search}`,
            method,
            headers: reqHeaders,
            agent: false,
            timeout: timeoutMs,
          },
          onResponse,
        );

    const transmitPayload = (): void => {
      if (settled || requestSent) return;
      requestSent = true;
      if (body && body.byteLength > 0) req.write(body);
      req.end();
    };

    if (isHttps && expectedPin.length === 64) {
      const verifyAndSend = (tlsSocket: TLSSocket): void => {
        if (settled || requestSent) return;
        const remoteAddr = tlsSocket.remoteAddress;
        if (options.requirePrivateLanRemote && remoteAddr && !isPrivateLanHost(remoteAddr)) {
          const err = new ExpressiveGpuTtsError(
            "host-rejected",
            `Refused non-LAN resolved peer address "${remoteAddr}" before transmitting audio text.`,
          );
          tlsSocket.destroy(err);
          fail(err);
          return;
        }
        const peerCert = tlsSocket.getPeerCertificate(true);
        if (!peerCert.raw || peerCert.raw.length === 0) {
          const err = new ExpressiveGpuTtsError(
            "pin-mismatch",
            "Expressive TTS server did not present a TLS certificate.",
          );
          tlsSocket.destroy(err);
          fail(err);
          return;
        }
        const actualSha = certDerSha256(peerCert.raw);
        if (!fingerprintsEqual(actualSha, expectedPin)) {
          const err = new ExpressiveGpuTtsError(
            "pin-mismatch",
            `Expressive TTS TLS certificate SHA-256 pin mismatch (expected ${expectedPin.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…).`,
          );
          // Destroy TLS socket BEFORE writing any HTTP headers or speech text!
          tlsSocket.destroy(err);
          fail(err);
          return;
        }
        verifiedCertSha = actualSha;
        transmitPayload();
      };

      req.on("socket", (rawSocket) => {
        const tlsSocket = rawSocket as TLSSocket;
        if (tlsSocket.encrypted && tlsSocket.getPeerCertificate(true).raw?.length) {
          verifyAndSend(tlsSocket);
        } else {
          tlsSocket.once("secureConnect", () => verifyAndSend(tlsSocket));
        }
      });
    } else {
      transmitPayload();
    }

    req.on("timeout", () => {
      const err = new ExpressiveGpuTtsError(
        "timeout",
        `Expressive GPU TTS request timed out after ${timeoutMs} ms.`,
      );
      req.destroy(err);
      fail(err);
    });
    req.on("error", (err) => fail(err));
  });
}

// --- ExpressiveGpuTtsBackend ---------------------------------------------

export interface ExpressiveGpuTtsBackendOptions {
  /** Initial config (or live config getter). Defaults to strictly OFF (`enabled: false`). */
  config?: Partial<ExpressiveGpuTtsConfig> | (() => Partial<ExpressiveGpuTtsConfig> | undefined);
  /** Zero-VRAM-cliff CPU fallback backend (typically `OnnxVoice` Kokoro-82M). */
  fallbackBackend: VoiceBackend;
  /**
   * Optional cached local GPU backend (e.g., `FullVoice` backed by cached
   * `Qwen3-TTS-12Hz-0.6B-Base` weights) used when `mode === "local-gpu"` without an external
   * HTTP endpoint URL. Automatically yields GPU VRAM back to `fallbackBackend` on Game Mode.
   */
  localGpuBackend?: VoiceBackend | null;
  /** Optional `ResourceGovernor` (or lazy getter) consulted for `>= 16 GB` VRAM tiering and free VRAM headroom. */
  resourceGovernor?: ResourceGovernor | (() => ResourceGovernor | null);
  /** Optional live free VRAM probe in bytes (overrides `recommendProfile().freeVramBytes`). */
  getFreeVramBytes?: () => Promise<number | null> | number | null;
  /** Optional Game Mode active predicate (when true, immediately yields to CPU `OnnxVoice`). */
  isGameModeActive?: () => boolean;
  /** Optional offline predicate (when true, LAN expressive TTS makes zero network calls). */
  isOffline?: () => boolean;
  /** Optional Hands-Off predicate (when true, immediately yields to local CPU Kokoro-82M). */
  isHandsOff?: () => boolean;
  /** Optional active co-resident local brain parameter count (in B, e.g. 4, 9, 27) for VRAM co-residency guard. */
  getCoResidentBrainParamsB?: () => number | undefined;
  /** Optional explicit auth token (never surfaced in status/errors; falls back to `process.env[authTokenEnv]`). */
  authToken?: string;
  /** Optional clock override for deterministic status timestamps. */
  now?: () => number;
  /** Optional status transition observer for Settings UI (`R-4b`) or telemetry. */
  onStatusChange?: (status: ExpressiveGpuTtsStatus) => void;
}

function mergeExpressiveConfig(raw?: Partial<ExpressiveGpuTtsConfig>): ExpressiveGpuTtsConfig {
  return {
    ...DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG,
    ...raw,
    endpointUrl: (raw?.endpointUrl ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.endpointUrl).trim(),
    model: (raw?.model ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.model).trim() || "qwen3-tts-0.6b",
    voice: (raw?.voice ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.voice).trim() || "astra",
    pinnedCertSha256: normalizeSha256Pin(raw?.pinnedCertSha256),
    sampleRate: Math.max(
      8_000,
      Math.min(48_000, Math.round(raw?.sampleRate ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.sampleRate)),
    ),
    timeoutMs: Math.max(
      500,
      Math.min(60_000, Math.round(raw?.timeoutMs ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.timeoutMs)),
    ),
    minVramGb: Math.max(
      8,
      Math.round(raw?.minVramGb ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.minVramGb),
    ),
    minFreeVramGb: Math.max(
      0,
      raw?.minFreeVramGb ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.minFreeVramGb,
    ),
  };
}

function defaultSynthesisPath(engine: ExpressiveGpuTtsConfig["engine"]): string {
  return engine === "openai-audio-wav" ? "/v1/audio/speech" : "/v1/tts/stream";
}

function buildSynthesisPayload(
  config: ExpressiveGpuTtsConfig,
  sentence: string,
  language: LanguageCode,
  prosody?: ProsodyHints,
): Record<string, unknown> {
  const activeProfile = resolveStreamingTtsProfile(String(config.engine), config.model);
  const safeSentence = stripUnsupportedParalinguisticTags(sentence, activeProfile) || sentence.trim();
  const speed =
    prosody?.speedScale !== undefined && Number.isFinite(prosody.speedScale)
      ? Number(Math.max(0.7, Math.min(1.4, prosody.speedScale)).toFixed(3))
      : 1.0;
  if (config.engine === "openai-audio-wav") {
    return {
      model: config.model,
      input: safeSentence,
      voice: config.voice,
      response_format: config.responseFormat === "wav" ? "wav" : "pcm",
      speed,
      language,
      ...(prosody?.styleInstruction ? { instructions: prosody.styleInstruction } : {}),
    };
  }
  return {
    model: config.model,
    engine: config.engine,
    text: safeSentence,
    language,
    speaker: config.voice,
    voice: config.voice,
    sample_rate: config.sampleRate,
    format: config.responseFormat,
    speed,
    ...(activeProfile === "chatterbox-turbo" ? { paralinguistic_tags: true } : {}),
    ...(prosody?.mood ? { mood: prosody.mood } : {}),
    ...(prosody?.styleInstruction ? { style_instruction: prosody.styleInstruction } : {}),
  };
}

/**
 * Unified optional Expressive GPU TTS `VoiceBackend`:
 * - Default-OFF and `R-2` consent-gated.
 * - Local `>= 16 GB` VRAM loopback server OR pre-transmit DER SHA-256 TLS-pinned private-LAN HTTPS server.
 * - Automatically falls back cleanly to zero-VRAM-cliff Kokoro-82M `OnnxVoice` whenever disabled,
 *   unconsented, `< 16 GB` VRAM, low free VRAM, Game Mode active, offline, pin mismatch, or endpoint error.
 */
export class ExpressiveGpuTtsBackend implements VoiceBackend {
  readonly isGpuBacked = true;
  private configSource: Partial<ExpressiveGpuTtsConfig> | (() => Partial<ExpressiveGpuTtsConfig> | undefined);
  private readonly fallbackBackend: VoiceBackend;
  private readonly localGpuBackend: VoiceBackend | null;
  private readonly resourceGovernorSource?: ResourceGovernor | (() => ResourceGovernor | null);
  private readonly getFreeVramBytes?: ExpressiveGpuTtsBackendOptions["getFreeVramBytes"];
  private readonly isGameModeActive?: () => boolean;
  private readonly isOffline?: () => boolean;
  private readonly isHandsOff?: () => boolean;
  private readonly getCoResidentBrainParamsB?: () => number | undefined;
  private readonly explicitAuthToken?: string;
  private readonly now: () => number;
  private readonly onStatusChange?: (status: ExpressiveGpuTtsStatus) => void;

  private gameModeYielded = false;
  private runtimeFallback: {
    reason: ExpressiveGpuTtsFallbackReason;
    error: string | null;
  } | null = null;
  private lastStatus: ExpressiveGpuTtsStatus;

  constructor(options: ExpressiveGpuTtsBackendOptions) {
    this.configSource = options.config ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG;
    this.fallbackBackend = options.fallbackBackend;
    this.localGpuBackend = options.localGpuBackend ?? null;
    this.resourceGovernorSource = options.resourceGovernor;
    this.getFreeVramBytes = options.getFreeVramBytes;
    this.isGameModeActive = options.isGameModeActive;
    this.isOffline = options.isOffline;
    this.isHandsOff = options.isHandsOff;
    this.getCoResidentBrainParamsB = options.getCoResidentBrainParamsB;
    this.explicitAuthToken = options.authToken;
    this.now = options.now ?? (() => Date.now());
    this.onStatusChange = options.onStatusChange;

    this.lastStatus = this.buildStatus({
      activeBackend: "onnx-fallback",
      fallbackReason: "disabled",
      lastError: null,
      lastLatencyMs: null,
    });
  }

  private currentConfig(): ExpressiveGpuTtsConfig {
    const raw = typeof this.configSource === "function" ? this.configSource() : this.configSource;
    return mergeExpressiveConfig(raw);
  }

  get kind(): VoiceBackendKind {
    const cfg = this.currentConfig();
    if (!cfg.enabled || !cfg.userConsented || cfg.mode === "off") return "onnx-cpu";
    return cfg.mode === "lan-pinned" ? "expressive-gpu-lan" : "expressive-gpu-local";
  }

  get label(): string {
    const cfg = this.currentConfig();
    if (!cfg.enabled || !cfg.userConsented || cfg.mode === "off") {
      return `expressive GPU TTS (off → ${this.fallbackBackend.label})`;
    }
    return cfg.mode === "lan-pinned"
      ? `expressive GPU TTS (LAN pinned ${cfg.engine})`
      : `expressive GPU TTS (local >=${cfg.minVramGb}GB ${cfg.engine})`;
  }

  updateConfig(next: Partial<ExpressiveGpuTtsConfig>): ExpressiveGpuTtsStatus {
    this.configSource = { ...this.currentConfig(), ...next };
    this.runtimeFallback = null;
    return this.status();
  }

  /** Evaluates live eligibility synchronously (using governor recommendation, zero network calls). */
  status(): ExpressiveGpuTtsStatus {
    const eligibility = this.evaluateSync();
    if (!eligibility.eligible) {
      return this.recordStatus({
        activeBackend: "onnx-fallback",
        fallbackReason: eligibility.reason,
        lastError: eligibility.endpoint.error
          ? scrubExpressiveText(eligibility.endpoint.error, this.resolveAuthToken(this.currentConfig()))
          : this.runtimeFallback?.error ?? this.lastStatus.lastError,
        lastLatencyMs: this.lastStatus.lastLatencyMs,
        eligibility,
      });
    }
    if (this.runtimeFallback) {
      return this.recordStatus({
        activeBackend: "onnx-fallback",
        fallbackReason: this.runtimeFallback.reason,
        lastError: this.runtimeFallback.error,
        lastLatencyMs: this.lastStatus.lastLatencyMs,
        eligibility,
      });
    }
    return this.recordStatus({
      activeBackend: "expressive-gpu",
      fallbackReason: "none",
      lastError: null,
      lastLatencyMs: this.lastStatus.lastLatencyMs,
      eligibility,
    });
  }

  /** Returns the currently active streaming TTS profile (`kokoro-82m` when fallen back to CPU). */
  activeStreamingProfile(): StreamingTtsProfileId {
    const eligibility = this.evaluateSync();
    if (!eligibility.eligible || this.runtimeFallback) return "kokoro-82m";
    const cfg = this.currentConfig();
    const resolved = resolveStreamingTtsProfile(String(cfg.engine), cfg.model);
    return resolved === "kokoro-82m" ? "qwen3-tts-0.6b" : resolved;
  }

  supports(language: LanguageCode): boolean {
    const eligibility = this.evaluateSync();
    if (eligibility.eligible) {
      return language in LANGUAGES;
    }
    return this.fallbackBackend.supports(language);
  }

  modelsMissing(): readonly HelperModelKey[] {
    const eligibility = this.evaluateSync();
    if (eligibility.eligible) return [];
    return this.fallbackBackend.modelsMissing?.() ?? [];
  }

  async yieldForGame(): Promise<void> {
    this.gameModeYielded = true;
    if (this.localGpuBackend) {
      if (typeof this.localGpuBackend.yieldForGame === "function") {
        await this.localGpuBackend.yieldForGame().catch(() => undefined);
      } else {
        await this.localGpuBackend.rest().catch(() => undefined);
      }
    }
    this.recordStatus({
      activeBackend: "onnx-fallback",
      fallbackReason: "game-mode",
      lastError: null,
      lastLatencyMs: this.lastStatus.lastLatencyMs,
    });
  }

  resumeAfterGame(): void {
    this.gameModeYielded = false;
    this.runtimeFallback = null;
    this.localGpuBackend?.resumeAfterGame?.();
    this.status();
  }

  async warm(): Promise<void> {
    const eligibility = await this.evaluateAsync();
    const useLocalCached =
      eligibility.eligible &&
      !eligibility.endpoint.url &&
      eligibility.endpoint.host === "local-cached" &&
      this.localGpuBackend !== null;
    if (useLocalCached && this.localGpuBackend) {
      const started = this.now();
      try {
        await this.localGpuBackend.warm();
        this.runtimeFallback = null;
        this.recordStatus({
          activeBackend: "expressive-gpu",
          fallbackReason: "none",
          lastError: null,
          lastLatencyMs: Math.max(0, this.now() - started),
          eligibility,
        });
        return;
      } catch (error) {
        const message = withoutSecrets(error instanceof Error ? error.message : String(error));
        this.runtimeFallback = { reason: "offline-or-unreachable", error: message };
        this.recordStatus({
          activeBackend: "onnx-fallback",
          fallbackReason: "offline-or-unreachable",
          lastError: message,
          lastLatencyMs: null,
          eligibility,
        });
        await this.fallbackBackend.warm();
        return;
      }
    }
    if (!eligibility.eligible || !eligibility.endpoint.url) {
      this.recordStatus({
        activeBackend: "onnx-fallback",
        fallbackReason: eligibility.reason,
        lastError: eligibility.endpoint.error ? withoutSecrets(eligibility.endpoint.error) : null,
        lastLatencyMs: this.lastStatus.lastLatencyMs,
        eligibility,
      });
      await this.fallbackBackend.warm();
      return;
    }

    const cfg = this.currentConfig();
    const healthUrl = new URL("/health", eligibility.endpoint.url);
    const started = this.now();
    try {
      const res = await openStreamingRequest({
        url: healthUrl,
        method: "GET",
        headers: this.buildAuthHeaders(cfg),
        timeoutMs: Math.min(cfg.timeoutMs, 4_000),
        pinnedCertSha256:
          healthUrl.protocol === "https:" ? eligibility.endpoint.pinnedSha256 : undefined,
        caCertPem: cfg.caCertPem,
        requirePrivateLanRemote: cfg.mode === "lan-pinned",
      });
      // Drain health body quickly.
      for await (const _chunk of res.body) {
        void _chunk;
      }
      this.runtimeFallback = null;
      this.recordStatus({
        activeBackend: "expressive-gpu",
        fallbackReason: "none",
        lastError: null,
        lastLatencyMs: Math.max(0, this.now() - started),
        eligibility,
      });
    } catch (error) {
      const classified = classifyNetworkError(error);
      const token = this.resolveAuthToken(cfg);
      const scrubbed = scrubExpressiveText(classified.message, token);
      this.runtimeFallback = { reason: classified.reason, error: scrubbed };
      this.recordStatus({
        activeBackend: "onnx-fallback",
        fallbackReason: classified.reason,
        lastError: scrubbed,
        lastLatencyMs: null,
        eligibility,
      });
      await this.fallbackBackend.warm();
    }
  }

  async synthesize(sentence: string, language: LanguageCode): Promise<SpokenAudio> {
    const chunks: SpokenAudio[] = [];
    for await (const chunk of this.synthesizeStream(sentence, language)) {
      chunks.push(chunk);
    }
    if (chunks.length === 0) {
      return { samples: new Float32Array(0), sampleRate: this.currentConfig().sampleRate };
    }
    const first = chunks[0];
    if (chunks.length === 1 && first) {
      return { samples: first.samples, sampleRate: first.sampleRate };
    }
    const sampleRate = first?.sampleRate ?? this.currentConfig().sampleRate;
    const total = chunks.reduce((sum, c) => sum + c.samples.length, 0);
    const merged = new Float32Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c.samples, offset);
      offset += c.samples.length;
    }
    return { samples: merged, sampleRate };
  }

  async *synthesizeStream(
    sentence: string,
    language: LanguageCode,
    prosody?: ProsodyHints,
  ): AsyncGenerator<SpokenAudioStreamChunk> {
    const clean = sentence.trim();
    if (!clean) return;

    const eligibility = await this.evaluateAsync();
    const useLocalCached =
      eligibility.eligible &&
      !eligibility.endpoint.url &&
      eligibility.endpoint.host === "local-cached" &&
      this.localGpuBackend !== null;
    if (useLocalCached && this.localGpuBackend) {
      const started = this.now();
      let yieldedLocal = 0;
      try {
        const cleanLocal = stripUnsupportedParalinguisticTags(clean, "qwen3-tts-0.6b") || clean;
        if (typeof this.localGpuBackend.synthesizeStream === "function") {
          for await (const chunk of this.localGpuBackend.synthesizeStream(cleanLocal, language, prosody)) {
            if (yieldedLocal === 0) {
              this.runtimeFallback = null;
              this.recordStatus({
                activeBackend: "expressive-gpu",
                fallbackReason: "none",
                lastError: null,
                lastLatencyMs: Math.max(0, this.now() - started),
                eligibility,
              });
            }
            yield {
              chunkIndex: chunk.chunkIndex ?? yieldedLocal,
              text: chunk.text ?? cleanLocal,
              partialPcm: chunk.partialPcm,
              samples: chunk.samples,
              sampleRate: chunk.sampleRate,
              cues: chunk.cues ?? extractExpressiveCues(chunk.samples, chunk.sampleRate),
            };
            yieldedLocal += 1;
          }
        } else {
          const spoken = await this.localGpuBackend.synthesize(cleanLocal, language);
          this.runtimeFallback = null;
          this.recordStatus({
            activeBackend: "expressive-gpu",
            fallbackReason: "none",
            lastError: null,
            lastLatencyMs: Math.max(0, this.now() - started),
            eligibility,
          });
          yield {
            chunkIndex: 0,
            text: cleanLocal,
            samples: spoken.samples,
            sampleRate: spoken.sampleRate,
            cues: extractExpressiveCues(spoken.samples, spoken.sampleRate),
          };
          yieldedLocal = 1;
        }
        if (yieldedLocal > 0) return;
        throw new Error("Local cached Qwen3-TTS GPU backend returned empty audio.");
      } catch (error) {
        const message = withoutSecrets(error instanceof Error ? error.message : String(error));
        this.runtimeFallback = { reason: "offline-or-unreachable", error: message };
        this.recordStatus({
          activeBackend: "onnx-fallback",
          fallbackReason: "offline-or-unreachable",
          lastError: message,
          lastLatencyMs: null,
          eligibility,
        });
        if (yieldedLocal === 0 && this.fallbackBackend.supports(language)) {
          yield* this.streamFromFallback(clean, language, prosody);
          return;
        }
        throw new ExpressiveGpuTtsError("offline-or-unreachable", message);
      }
    }
    if (!eligibility.eligible || !eligibility.endpoint.url) {
      this.recordStatus({
        activeBackend: "onnx-fallback",
        fallbackReason: eligibility.reason,
        lastError: eligibility.endpoint.error ? withoutSecrets(eligibility.endpoint.error) : null,
        lastLatencyMs: this.lastStatus.lastLatencyMs,
        eligibility,
      });
      yield* this.streamFromFallback(clean, language, prosody);
      return;
    }

    const cfg = this.currentConfig();
    const synthPath = cfg.endpointPath?.trim() || defaultSynthesisPath(cfg.engine);
    const pathCheck = validateRelativeEndpointPath(eligibility.endpoint.url, synthPath);
    if (!pathCheck.ok || !pathCheck.url) {
      const errMsg = pathCheck.ok ? "Invalid expressive TTS endpointPath." : pathCheck.error;
      this.runtimeFallback = { reason: "host-rejected", error: errMsg };
      this.recordStatus({
        activeBackend: "onnx-fallback",
        fallbackReason: "host-rejected",
        lastError: errMsg,
        lastLatencyMs: null,
        eligibility,
      });
      yield* this.streamFromFallback(clean, language, prosody);
      return;
    }
    const synthUrl = pathCheck.url;
    const payloadBuf = Buffer.from(
      JSON.stringify(buildSynthesisPayload(cfg, clean, language, prosody)),
      "utf8",
    );

    const started = this.now();
    let yieldedChunks = 0;

    try {
      const res = await openStreamingRequest({
        url: synthUrl,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: cfg.responseFormat === "wav" ? "audio/wav, application/octet-stream" : "audio/pcm, application/octet-stream, audio/wav",
          ...this.buildAuthHeaders(cfg),
        },
        body: payloadBuf,
        timeoutMs: cfg.timeoutMs,
        pinnedCertSha256:
          synthUrl.protocol === "https:" ? eligibility.endpoint.pinnedSha256 : undefined,
        caCertPem: cfg.caCertPem,
        requirePrivateLanRemote: cfg.mode === "lan-pinned",
      });

      const expectedFormat =
        cfg.responseFormat === "wav" || /audio\/(?:wav|x-wav|wave)/i.test(res.contentType)
          ? "wav"
          : "pcm_s16le";
      const decoder = new StreamingAudioChunkDecoder({
        defaultSampleRate: cfg.sampleRate,
        expectedFormat,
      });

      for await (const rawChunk of res.body) {
        const decoded = decoder.push(rawChunk);
        if (!decoded || decoded.samples.length === 0) continue;
        if (yieldedChunks === 0) {
          this.runtimeFallback = null;
          this.recordStatus({
            activeBackend: "expressive-gpu",
            fallbackReason: "none",
            lastError: null,
            lastLatencyMs: Math.max(0, this.now() - started),
            eligibility,
          });
        }
        yield {
          chunkIndex: yieldedChunks,
          text: clean,
          partialPcm: yieldedChunks > 0,
          samples: decoded.samples,
          sampleRate: decoded.sampleRate,
          cues: extractExpressiveCues(decoded.samples, decoded.sampleRate),
        };
        yieldedChunks += 1;
      }

      if (yieldedChunks === 0) {
        throw new ExpressiveGpuTtsError(
          "http-error",
          "Expressive GPU TTS endpoint returned an empty audio stream.",
        );
      }
      return;
    } catch (error) {
      const classified = classifyNetworkError(error);
      const token = this.resolveAuthToken(cfg);
      const scrubbedMessage = scrubExpressiveText(classified.message, token);
      this.runtimeFallback = { reason: classified.reason, error: scrubbedMessage };
      this.recordStatus({
        activeBackend: "onnx-fallback",
        fallbackReason: classified.reason,
        lastError: scrubbedMessage,
        lastLatencyMs: null,
        eligibility,
      });

      // If no expressive audio has started playing yet, seamlessly fall back to local Kokoro-82M!
      if (yieldedChunks === 0 && this.fallbackBackend.supports(language)) {
        yield* this.streamFromFallback(clean, language, prosody);
        return;
      }
      throw new ExpressiveGpuTtsError(classified.reason, scrubbedMessage);
    }
  }

  async rest(): Promise<void> {
    await this.localGpuBackend?.rest().catch(() => undefined);
    await this.fallbackBackend.rest();
  }

  async restIfIdle(): Promise<void> {
    await this.localGpuBackend?.restIfIdle?.().catch(() => undefined);
    await this.fallbackBackend.restIfIdle?.();
  }

  async dispose(): Promise<void> {
    await this.localGpuBackend?.dispose().catch(() => undefined);
    await this.fallbackBackend.dispose();
  }

  private async *streamFromFallback(
    sentence: string,
    language: LanguageCode,
    prosody?: ProsodyHints,
  ): AsyncGenerator<SpokenAudioStreamChunk> {
    const fallbackText = stripUnsupportedParalinguisticTags(sentence, "kokoro-82m");
    if (!fallbackText) return;
    if (!this.fallbackBackend.supports(language)) {
      throw new ExpressiveGpuTtsError(
        "unsupported-language",
        `Fallback voice "${this.fallbackBackend.label}" does not support language "${language}".`,
      );
    }
    if (typeof this.fallbackBackend.synthesizeStream === "function") {
      let idx = 0;
      for await (const chunk of this.fallbackBackend.synthesizeStream(fallbackText, language, prosody)) {
        yield {
          chunkIndex: chunk.chunkIndex ?? idx,
          text: chunk.text ?? fallbackText,
          partialPcm: chunk.partialPcm,
          samples: chunk.samples,
          sampleRate: chunk.sampleRate,
          cues: chunk.cues ?? extractExpressiveCues(chunk.samples, chunk.sampleRate),
        };
        idx += 1;
      }
      return;
    }
    const spoken = await this.fallbackBackend.synthesize(fallbackText, language);
    yield {
      chunkIndex: 0,
      text: fallbackText,
      samples: spoken.samples,
      sampleRate: spoken.sampleRate,
      cues: extractExpressiveCues(spoken.samples, spoken.sampleRate),
    };
  }

  private resolveAuthToken(config: ExpressiveGpuTtsConfig): string | undefined {
    if (this.explicitAuthToken?.trim()) return this.explicitAuthToken.trim();
    if (config.authToken?.trim()) return config.authToken.trim();
    const envName = config.authTokenEnv?.trim();
    if (envName && SAFE_ENV_NAME_RE.test(envName)) {
      const fromEnv = process.env[envName]?.trim();
      if (fromEnv) return fromEnv;
    }
    return undefined;
  }

  private buildAuthHeaders(config: ExpressiveGpuTtsConfig): Record<string, string> {
    const token = this.resolveAuthToken(config);
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  private resolveResourceGovernor(): ResourceGovernor | undefined {
    const src = this.resourceGovernorSource;
    return (typeof src === "function" ? src() : src) ?? undefined;
  }

  private evaluateSync(freeVramBytes?: number | null): ExpressiveGpuEligibility {
    return evaluateExpressiveGpuEligibility({
      config: this.currentConfig(),
      resourceGovernor: this.resolveResourceGovernor(),
      freeVramBytes,
      gameModeActive: this.gameModeYielded || this.isGameModeActive?.() === true,
      offline: this.isOffline?.() === true,
      handsOff: this.isHandsOff?.() === true,
      coResidentBrainParamsB: this.getCoResidentBrainParamsB?.(),
      hasLocalGpuBackend: this.localGpuBackend !== null,
    });
  }

  private async evaluateAsync(): Promise<ExpressiveGpuEligibility> {
    let freeVram: number | null | undefined;
    if (this.getFreeVramBytes) {
      try {
        freeVram = await this.getFreeVramBytes();
      } catch {
        freeVram = null;
      }
    }
    return this.evaluateSync(freeVram);
  }

  private buildStatus(params: {
    activeBackend: "expressive-gpu" | "onnx-fallback";
    fallbackReason: ExpressiveGpuTtsFallbackReason;
    lastError: string | null;
    lastLatencyMs: number | null;
    eligibility?: ExpressiveGpuEligibility;
  }): ExpressiveGpuTtsStatus {
    const cfg = this.currentConfig();
    const elig = params.eligibility ?? this.evaluateSync();
    return {
      enabled: cfg.enabled,
      userConsented: cfg.userConsented,
      mode: cfg.mode,
      engine: cfg.engine,
      activeBackend: params.activeBackend,
      endpointHost: elig.endpoint.host,
      endpointScope: elig.endpoint.scope,
      tlsPinned: elig.endpoint.pinnedSha256.length === 64,
      pinPrefix:
        elig.endpoint.pinnedSha256.length === 64 ? elig.endpoint.pinnedSha256.slice(0, 12) : null,
      vramTier: elig.vramTier,
      gpuEligible: elig.eligible,
      gameModeYielded: this.gameModeYielded || this.isGameModeActive?.() === true,
      lastFallbackReason: params.fallbackReason,
      lastError: params.lastError
        ? scrubExpressiveText(params.lastError, this.resolveAuthToken(cfg))
        : null,
      lastLatencyMs: params.lastLatencyMs,
      updatedAtMs: this.now(),
    };
  }

  private recordStatus(params: {
    activeBackend: "expressive-gpu" | "onnx-fallback";
    fallbackReason: ExpressiveGpuTtsFallbackReason;
    lastError: string | null;
    lastLatencyMs: number | null;
    eligibility?: ExpressiveGpuEligibility;
  }): ExpressiveGpuTtsStatus {
    const prev = this.lastStatus;
    const next = this.buildStatus(params);
    this.lastStatus = next;
    if (
      prev.activeBackend !== next.activeBackend ||
      prev.lastFallbackReason !== next.lastFallbackReason ||
      prev.lastError !== next.lastError ||
      prev.gameModeYielded !== next.gameModeYielded
    ) {
      this.onStatusChange?.({ ...next });
    }
    return { ...next };
  }
}

// --- H1.4b Streaming Sentence-Incremental TTS Tier Selector ---------------

export const CHATTERBOX_PARALINGUISTIC_TAGS = [
  "[laughs]",
  "[chuckle]",
  "[sigh]",
  "[gasp]",
  "[cough]",
] as const;

export type ChatterboxParalinguisticTag = (typeof CHATTERBOX_PARALINGUISTIC_TAGS)[number];

export type StreamingTtsProfileId = "kokoro-82m" | "qwen3-tts-0.6b" | "chatterbox-turbo";

export interface StreamingTtsProfile {
  readonly id: StreamingTtsProfileId;
  readonly name: string;
  readonly license: "Apache-2.0" | "MIT";
  readonly device: "cpu" | "gpu";
  readonly defaultTier: boolean;
  readonly optInOnly: boolean;
  readonly streamingSentenceIncremental: true;
  readonly minVramGb: number;
  readonly estimatedVramGb: number;
  readonly minFreeVramGb: number;
  readonly firstAudioTargetMs: number;
  readonly supportsParalinguisticTags: boolean;
  readonly paralinguisticTags: readonly ChatterboxParalinguisticTag[];
  readonly notes: string;
}

/**
 * Commercial-clean streaming sentence-incremental TTS tier catalog (`H1.4b` / `H2.3a`):
 * - `kokoro-82m`: Apache-2.0 CPU 0-VRAM default (`~92 MB` RAM, zero VRAM pressure).
 * - `qwen3-tts-0.6b`: Apache-2.0 `>= 16 GB` GPU / pinned-LAN expressive streaming TTS.
 * - `chatterbox-turbo`: Opt-in MIT `0.35B–0.5B` expressive GPU TTS (`~2.5–3.5 GB` VRAM) with
 *   paralinguistic tags (`[laughs]`, `[chuckle]`, `[sigh]`, `[gasp]`, `[cough]`), auto-yielding
 *   to CPU `Kokoro-82M` on Game Mode, low headroom, or `16 GB` co-residency with the `9B` brain.
 */
export const STREAMING_TTS_PROFILES: Readonly<Record<StreamingTtsProfileId, StreamingTtsProfile>> =
  Object.freeze({
    "kokoro-82m": Object.freeze({
      id: "kokoro-82m",
      name: "Kokoro-82M ONNX (CPU 0-VRAM Default)",
      license: "Apache-2.0",
      device: "cpu",
      defaultTier: true,
      optInOnly: false,
      streamingSentenceIncremental: true,
      minVramGb: 0,
      estimatedVramGb: 0,
      minFreeVramGb: 0,
      firstAudioTargetMs: 120,
      supportsParalinguisticTags: false,
      paralinguisticTags: [] as const,
      notes: "Zero-VRAM CPU default; guaranteed zero VRAM cliff during gaming or 9B/27B inference.",
    }),
    "qwen3-tts-0.6b": Object.freeze({
      id: "qwen3-tts-0.6b",
      name: "Qwen3-TTS-12Hz-0.6B (Apache-2.0 Expressive GPU)",
      license: "Apache-2.0",
      device: "gpu",
      defaultTier: false,
      optInOnly: true,
      streamingSentenceIncremental: true,
      minVramGb: 16,
      estimatedVramGb: 1.5,
      minFreeVramGb: 2.0,
      firstAudioTargetMs: 180,
      supportsParalinguisticTags: false,
      paralinguisticTags: [] as const,
      notes: "Opt-in Apache-2.0 streaming GPU TTS for >= 16 GB local GPUs or pinned-mTLS LAN.",
    }),
    "chatterbox-turbo": Object.freeze({
      id: "chatterbox-turbo",
      name: "Chatterbox Turbo (MIT Opt-In Expressive GPU)",
      license: "MIT",
      device: "gpu",
      defaultTier: false,
      optInOnly: true,
      streamingSentenceIncremental: true,
      minVramGb: 16,
      estimatedVramGb: 3.0,
      minFreeVramGb: 4.0,
      firstAudioTargetMs: 190,
      supportsParalinguisticTags: true,
      paralinguisticTags: CHATTERBOX_PARALINGUISTIC_TAGS,
      notes:
        "Opt-in MIT expressive GPU TTS with paralinguistic tags ([laughs], [chuckle], [sigh], [gasp], [cough]). Auto-yields to CPU Kokoro-82M when co-resident with 9B on <= 16 GB VRAM or under Game Mode.",
    }),
  });

const PARALINGUISTIC_TAG_STRIP_RE = /\[(?:laughs|chuckle|sigh|gasp|cough)\]/gi;

/**
 * Strips paralinguistic stage tags (`[laughs]`, `[chuckle]`, `[sigh]`, `[gasp]`, `[cough]`)
 * when synthesizing on a tier that does not interpret them natively, preventing literal readout.
 */
export function stripUnsupportedParalinguisticTags(
  text: string,
  profileId: StreamingTtsProfileId,
): string {
  const profile = STREAMING_TTS_PROFILES[profileId];
  if (profile.supportsParalinguisticTags) return text;
  return text
    .replace(PARALINGUISTIC_TAG_STRIP_RE, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;!?])/g, "$1")
    .trim();
}

export interface StreamingTtsTierSelectionOptions {
  /** Requested streaming TTS tier (defaults to `"kokoro-82m"`). */
  requestedProfile?: StreamingTtsProfileId;
  /** Explicit user opt-in required for GPU TTS tiers (`qwen3-tts-0.6b` / `chatterbox-turbo`). */
  userOptIn?: boolean;
  /** Total local GPU VRAM in GiB (e.g. `8`, `12`, `16`, `24`, `32`). */
  totalVramGb?: number;
  /** Live free local GPU VRAM in GiB when available. */
  freeVramGb?: number | null;
  /** Parameter count (in B) of the active co-resident local LLM brain (e.g. `4`, `9`, `27`, `30`). */
  coResidentBrainParamsB?: number;
  /** Transport mode (`"local"` default; `"lan-pinned"` bypasses local VRAM pressure when verified). */
  transport?: "local" | "lan-pinned";
  /** True when pinned-mTLS LAN TTS endpoint has passed `validateExpressiveGpuTtsEndpoint`. */
  lanPinnedVerified?: boolean;
  /** True when fullscreen Game Mode is active (forces 0-VRAM CPU fallback). */
  gameModeActive?: boolean;
  /** True when Hands-Off / privacy lock is active (forces 0-VRAM local fallback). */
  handsOff?: boolean;
  /** True when device is offline (disables LAN GPU TTS). */
  offline?: boolean;
}

export interface StreamingTtsTierSelectionResult {
  selected: StreamingTtsProfile;
  requested: StreamingTtsProfileId;
  fellBackToCpu: boolean;
  fallbackReason:
    | "default-cpu"
    | "opt-in-required"
    | "game-mode"
    | "hands-off"
    | "offline-lan"
    | "lan-pin-unverified"
    | "insufficient-vram"
    | "insufficient-free-vram"
    | "vram-coresidency-kill-criterion"
    | "none";
  reason: string;
}

/**
 * Deterministic streaming sentence-incremental TTS tier selector (`H1.4b` / `H2.3a`):
 * - Always defaults to 0-VRAM CPU `Kokoro-82M`.
 * - Enforces explicit opt-in, Game Mode yield, Hands-Off local-only lock, LAN pin checks,
 *   and the H1.4 VRAM co-residency kill-criterion (never lets `Chatterbox Turbo` blow out
 *   `16 GB` VRAM beside a co-resident `9B` brain, nor co-loads GPU TTS beside `30B` Thinker on `24 GB`).
 */
/**
 * Resolves a config engine or model identifier into its canonical `StreamingTtsProfileId`
 * (`kokoro-82m` CPU default, `qwen3-tts-0.6b`, or opt-in MIT `chatterbox-turbo`).
 */
export function resolveStreamingTtsProfile(
  engine?: string,
  model?: string,
): StreamingTtsProfileId {
  const combined = `${engine ?? ""} ${model ?? ""}`.toLowerCase();
  if (/\bchatterbox\b/.test(combined)) return "chatterbox-turbo";
  if (/\bqwen3[-_\s]*tts\b/.test(combined)) return "qwen3-tts-0.6b";
  return "kokoro-82m";
}

export function selectStreamingTtsTier(
  options: StreamingTtsTierSelectionOptions = {},
): StreamingTtsTierSelectionResult {
  const requested: StreamingTtsProfileId =
    options.requestedProfile && Object.hasOwn(STREAMING_TTS_PROFILES, options.requestedProfile)
      ? options.requestedProfile
      : "kokoro-82m";
  const kokoro = STREAMING_TTS_PROFILES["kokoro-82m"];

  if (requested === "kokoro-82m") {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: false,
      fallbackReason: "default-cpu",
      reason: "Using default 0-VRAM CPU Kokoro-82M streaming TTS.",
    };
  }

  const target = STREAMING_TTS_PROFILES[requested];
  if (options.userOptIn !== true) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "opt-in-required",
      reason: `${target.name} is strictly opt-in; using 0-VRAM CPU Kokoro-82M.`,
    };
  }

  if (options.handsOff === true) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "hands-off",
      reason: "Hands-Off active; yielding expressive GPU TTS to local CPU Kokoro-82M.",
    };
  }

  if (options.gameModeActive === true) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "game-mode",
      reason: "Game Mode active; yielding GPU VRAM to game and using CPU Kokoro-82M.",
    };
  }

  const transport = options.transport ?? "local";
  if (transport === "lan-pinned") {
    if (options.offline === true) {
      return {
        selected: kokoro,
        requested,
        fellBackToCpu: true,
        fallbackReason: "offline-lan",
        reason: "Device is offline; skipping pinned-LAN GPU TTS and using CPU Kokoro-82M.",
      };
    }
    if (options.lanPinnedVerified !== true) {
      return {
        selected: kokoro,
        requested,
        fellBackToCpu: true,
        fallbackReason: "lan-pin-unverified",
        reason: "LAN GPU TTS requires a verified HTTPS DER SHA-256 certificate pin; using CPU Kokoro-82M.",
      };
    }
    return {
      selected: target,
      requested,
      fellBackToCpu: false,
      fallbackReason: "none",
      reason: `Approved pinned-LAN ${target.name} (${target.license}).`,
    };
  }

  // Local GPU tier checks
  const totalVramGb =
    typeof options.totalVramGb === "number" && Number.isFinite(options.totalVramGb)
      ? options.totalVramGb
      : 0;
  if (totalVramGb < target.minVramGb) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "insufficient-vram",
      reason: `${target.name} requires >= ${target.minVramGb} GB VRAM (detected ${totalVramGb.toFixed(1)} GB); using CPU Kokoro-82M.`,
    };
  }

  const brainB =
    typeof options.coResidentBrainParamsB === "number" &&
    Number.isFinite(options.coResidentBrainParamsB)
      ? options.coResidentBrainParamsB
      : 0;

  // H1.4 kill-criterion: Chatterbox Turbo (~2.5-3.5 GB) co-resident with >= 9B brain on <= 16 GB VRAM
  // risks OOM / paging; yield cleanly to 0-VRAM CPU Kokoro-82M.
  if (requested === "chatterbox-turbo" && totalVramGb < 20 && brainB >= 9) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "vram-coresidency-kill-criterion",
      reason: `Chatterbox Turbo (~${target.estimatedVramGb.toFixed(1)} GB VRAM) co-resident with ${brainB}B brain on ${totalVramGb.toFixed(1)} GB GPU violates VRAM safety budget; falling back to CPU Kokoro-82M.`,
    };
  }

  // VO-8b / 24 GB kill-criterion: never co-load GPU TTS beside >= 27B / 30B Thinker on < 30 GB VRAM.
  if (totalVramGb < 30 && brainB >= 27) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "vram-coresidency-kill-criterion",
      reason: `Refused co-loading ${target.name} beside ${brainB}B brain on ${totalVramGb.toFixed(1)} GB GPU; falling back to 0-VRAM CPU Kokoro-82M.`,
    };
  }

  if (
    typeof options.freeVramGb === "number" &&
    Number.isFinite(options.freeVramGb) &&
    options.freeVramGb < target.minFreeVramGb
  ) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "insufficient-free-vram",
      reason: `Free VRAM (${options.freeVramGb.toFixed(2)} GB) is below ${target.minFreeVramGb.toFixed(1)} GB required by ${target.name}; using CPU Kokoro-82M.`,
    };
  }

  return {
    selected: target,
    requested,
    fellBackToCpu: false,
    fallbackReason: "none",
    reason: `Approved local ${target.name} (${target.license}, ${totalVramGb.toFixed(1)} GB VRAM).`,
  };
}
