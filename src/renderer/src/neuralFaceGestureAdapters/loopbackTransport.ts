import type {
  Audio2Face3DFrame,
  Audio2Face3DInferenceProvider,
  Audio2FaceEmotionVector,
  CoSpeechGestureInferenceProvider,
  CoSpeechProsodyInput,
  EulerDeltaDeg,
  NeuralGestureEngineId,
  NeuralModelBackend,
  NeuralUpperBodyPoseDeltaFrame,
  UpperBodyGestureBone,
} from "./types.ts";

/** Validates an opt-in loopback-only HTTP/HTTPS inference endpoint (fail-closed on any remote host). */
export function validateLoopbackNeuralEndpointImpl(rawUrl: string | undefined): URL | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Reads a loopback JSON response with a strict hard byte cap (`<= maxBytes`) so a rogue or
 * misbehaving local sidecar can NEVER exhaust renderer RAM with a chunk-bomb payload.
 */
async function readBoundedJsonResponse<T>(response: Response, maxBytes: number): Promise<T> {
  const declaredLen = response.headers?.get?.("content-length");
  if (declaredLen !== null && declaredLen !== undefined) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      try {
        await response.body?.cancel?.();
      } catch {
        // best-effort cancel
      }
      throw new Error(`Loopback neural response exceeds ${maxBytes} byte cap.`);
    }
  }
  const body = response.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const decoder = new TextDecoder("utf-8");
    let totalBytes = 0;
    let text = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`Loopback neural response stream exceeded ${maxBytes} byte cap.`);
          }
          text += decoder.decode(value, { stream: true });
        }
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(text) as T;
  }
  if (typeof response.text === "function") {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error(`Loopback neural response text exceeded ${maxBytes} byte cap.`);
    }
    return JSON.parse(text) as T;
  }
  return (await response.json()) as T;
}

function parseNeuralWorkerMetadata(raw: unknown): {
  provider?: string;
  modelBackend?: NeuralModelBackend;
  paramCount?: number;
  tensorShape?: number[];
  inferenceMs?: number;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const payload = raw as Record<string, unknown>;
  const out: {
    provider?: string;
    modelBackend?: NeuralModelBackend;
    paramCount?: number;
    tensorShape?: number[];
    inferenceMs?: number;
  } = {};
  if (typeof payload["provider"] === "string" && payload["provider"].trim()) {
    out.provider = payload["provider"].trim().slice(0, 80);
  }
  if (typeof payload["modelBackend"] === "string" && payload["modelBackend"].trim()) {
    out.modelBackend = payload["modelBackend"].trim().slice(0, 48);
  }
  if (
    typeof payload["paramCount"] === "number" &&
    Number.isInteger(payload["paramCount"]) &&
    payload["paramCount"] >= 0
  ) {
    out.paramCount = payload["paramCount"];
  }
  if (
    Array.isArray(payload["tensorShape"]) &&
    payload["tensorShape"].length > 0 &&
    payload["tensorShape"].length <= 8 &&
    payload["tensorShape"].every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0)
  ) {
    out.tensorShape = [...(payload["tensorShape"] as number[])];
  }
  if (
    typeof payload["inferenceMs"] === "number" &&
    Number.isFinite(payload["inferenceMs"]) &&
    payload["inferenceMs"] >= 0
  ) {
    out.inferenceMs = payload["inferenceMs"];
  }
  return out;
}

/** Strictly sanitizes untrusted sidecar/caller upper-body pose deltas (prototype-pollution & NaN safe). */
export function sanitizeUpperBodyBonesImpl(
  raw: unknown,
  upperBodyGestureBones: readonly UpperBodyGestureBone[],
): Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>> {
  const clean: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean;
  const obj = raw as Record<string, unknown>;
  for (const bone of upperBodyGestureBones) {
    if (!Object.prototype.hasOwnProperty.call(obj, bone)) continue;
    const entry = obj[bone];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const pitchDeg =
      typeof rec["pitchDeg"] === "number" && Number.isFinite(rec["pitchDeg"]) ? rec["pitchDeg"] : 0;
    const yawDeg =
      typeof rec["yawDeg"] === "number" && Number.isFinite(rec["yawDeg"]) ? rec["yawDeg"] : 0;
    const rollDeg =
      typeof rec["rollDeg"] === "number" && Number.isFinite(rec["rollDeg"]) ? rec["rollDeg"] : 0;
    clean[bone] = { pitchDeg, yawDeg, rollDeg };
  }
  return clean;
}

/**
 * Creates a strict loopback-only HTTP Audio2Face-3D inference provider (`127.0.0.1` / `localhost`).
 * Returns `null` fail-closed for any remote/non-loopback URL.
 * Enforces `redirect: "error"` and a bounded abort timeout to prevent loopback redirect bypasses
 * or renderer stalls.
 */
export function createLoopbackAudio2FaceProviderImpl(
  endpointUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxResponseBytes: number,
): Audio2Face3DInferenceProvider | null {
  const validated = validateLoopbackNeuralEndpointImpl(endpointUrl);
  if (!validated || typeof fetchImpl !== "function") return null;
  const targetUrl = validated.toString();
  const effectiveTimeoutMs = Math.max(50, Math.min(15_000, Math.trunc(timeoutMs)));
  return async (pcm16kChunk: Float32Array, emotionHint?: Audio2FaceEmotionVector) => {
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
    try {
      const response = await fetchImpl(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        signal: controller.signal,
        body: JSON.stringify({
          sampleRate: 16_000,
          samples: Array.from(pcm16kChunk.subarray(0, Math.min(pcm16kChunk.length, 1600))),
          emotionHint: emotionHint ?? {},
        }),
      });
      if (!response.ok) {
        throw new Error(`Audio2Face loopback bridge returned HTTP ${response.status}`);
      }
      const payload = await readBoundedJsonResponse<Partial<Audio2Face3DFrame>>(
        response,
        maxResponseBytes,
      );
      const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
      const meta = parseNeuralWorkerMetadata(payload);
      return {
        timestampMs: typeof payload.timestampMs === "number" ? payload.timestampMs : Date.now(),
        arkit52: payload.arkit52 && typeof payload.arkit52 === "object" ? payload.arkit52 : {},
        ...(payload.emotion ? { emotion: payload.emotion } : {}),
        ...(meta.provider ? { provider: meta.provider } : {}),
        ...(meta.modelBackend ? { modelBackend: meta.modelBackend } : {}),
        ...(meta.paramCount !== undefined ? { paramCount: meta.paramCount } : {}),
        ...(meta.tensorShape ? { tensorShape: meta.tensorShape } : {}),
        inferenceMs:
          meta.inferenceMs !== undefined
            ? meta.inferenceMs
            : Math.max(0.1, Number((t1 - t0).toFixed(3))),
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Creates a strict loopback-only HTTP DiffSHEG/GestureLSM inference provider (`127.0.0.1` / `localhost`).
 * Returns `null` fail-closed for any remote/non-loopback URL.
 * Enforces `redirect: "error"` and a bounded abort timeout to prevent loopback redirect bypasses
 * or renderer stalls.
 */
export function createLoopbackCoSpeechGestureProviderImpl(
  endpointUrl: string,
  engine: NeuralGestureEngineId,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxResponseBytes: number,
  upperBodyGestureBones: readonly UpperBodyGestureBone[],
): CoSpeechGestureInferenceProvider | null {
  const validated = validateLoopbackNeuralEndpointImpl(endpointUrl);
  if (!validated || typeof fetchImpl !== "function") return null;
  const targetUrl = validated.toString();
  const effectiveTimeoutMs = Math.max(50, Math.min(15_000, Math.trunc(timeoutMs)));
  return async (input: CoSpeechProsodyInput) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
    try {
      const response = await fetchImpl(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        signal: controller.signal,
        body: JSON.stringify({ engine, ...input }),
      });
      if (!response.ok) {
        throw new Error(`Co-speech gesture loopback bridge returned HTTP ${response.status}`);
      }
      const payload = await readBoundedJsonResponse<Partial<NeuralUpperBodyPoseDeltaFrame>>(
        response,
        maxResponseBytes,
      );
      const meta = parseNeuralWorkerMetadata(payload);
      return {
        timestampMs: typeof payload.timestampMs === "number" ? payload.timestampMs : Date.now(),
        engine:
          payload.engine === "diffsheg" || payload.engine === "gesturelsm"
            ? payload.engine
            : engine,
        bones: sanitizeUpperBodyBonesImpl(payload.bones, upperBodyGestureBones),
        ...(typeof payload.energy === "number" ? { energy: payload.energy } : {}),
        ...(meta.provider ? { provider: meta.provider } : {}),
        ...(meta.modelBackend ? { modelBackend: meta.modelBackend } : {}),
        ...(meta.paramCount !== undefined ? { paramCount: meta.paramCount } : {}),
        ...(meta.tensorShape ? { tensorShape: meta.tensorShape } : {}),
        ...(meta.inferenceMs !== undefined ? { inferenceMs: meta.inferenceMs } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  };
}
