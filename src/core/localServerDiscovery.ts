import { withoutSecrets } from "./secrets.ts";

/**
 * Strictly Loopback (`127.0.0.1`) Read-Only Local Inference Server Auto-Discovery (`Phase v6.1`).
 *
 * Security & Privacy Invariants (`CLM-60`):
 * 1. NEVER invoked automatically on headless cold boot — ONLY runs when explicitly triggered
 *    from Onboarding UI or IPC (`onboarding:discover-local-servers`).
 * 2. Strictly probes `127.0.0.1` ONLY (Ollama `11434`, LM Studio `1234`, `llama-server` `8080`).
 *    Any non-`127.0.0.1` host (`localhost`, LAN IPs, `0.0.0.0`, public domains) is rejected fail-closed.
 * 3. Strictly read-only `GET` probes with `redirect: "error"`, short timeout (`<= 1,200 ms`),
 *    and bounded response bodies (`<= 256 KiB`).
 * 4. NEVER auto-binds a discovered server — binding ALWAYS requires an explicit user click.
 */

export type LocalServerKind = "ollama" | "lm-studio" | "llama-server";

export const MAX_LOCAL_DISCOVERY_TIMEOUT_MS = 1_200 as const;
export const DEFAULT_LOCAL_DISCOVERY_TIMEOUT_MS = 1_000 as const;
const MIN_LOCAL_DISCOVERY_TIMEOUT_MS = 50;
const MAX_PROBE_RESPONSE_BYTES = 256 * 1024;
const MAX_DISCOVERED_MODELS = 64;

export interface LocalServerProbeTarget {
  readonly id: LocalServerKind;
  readonly label: string;
  readonly host: "127.0.0.1";
  readonly port: number;
  /** OpenAI-compatible base URL offered for explicit user binding (e.g. `http://127.0.0.1:11434/v1`). */
  readonly baseUrl: string;
  /** Read-only model-listing endpoint probed via GET. */
  readonly modelsPath: string;
  /** Optional secondary read-only health endpoint (used by `llama-server` `/health`). */
  readonly healthPath?: string;
}

export const DEFAULT_LOCAL_SERVER_TARGETS: readonly LocalServerProbeTarget[] = [
  {
    id: "ollama",
    label: "Ollama (local 127.0.0.1:11434)",
    host: "127.0.0.1",
    port: 11434,
    baseUrl: "http://127.0.0.1:11434/v1",
    modelsPath: "/api/tags",
  },
  {
    id: "lm-studio",
    label: "LM Studio (local 127.0.0.1:1234)",
    host: "127.0.0.1",
    port: 1234,
    baseUrl: "http://127.0.0.1:1234/v1",
    modelsPath: "/v1/models",
  },
  {
    id: "llama-server",
    label: "llama-server (local 127.0.0.1:8080)",
    host: "127.0.0.1",
    port: 8080,
    baseUrl: "http://127.0.0.1:8080/v1",
    modelsPath: "/v1/models",
    healthPath: "/health",
  },
] as const;

export interface DiscoveredLocalServer {
  readonly id: LocalServerKind;
  readonly label: string;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly baseUrl: string;
  readonly probeUrl: string;
  readonly reachable: boolean;
  readonly healthStatus: "ok" | "loading" | "unreachable";
  readonly latencyMs: number;
  readonly models: readonly string[];
  readonly recommendedModel: string | null;
  readonly requiresExplicitBind: true;
  readonly error?: string;
}

export interface LocalServerDiscoveryResult {
  readonly probedAt: string;
  readonly elapsedMs: number;
  readonly loopbackOnly: true;
  readonly autoBound: false;
  readonly timeoutMs: number;
  readonly servers: readonly DiscoveredLocalServer[];
  readonly reachableCount: number;
}

export interface DiscoverLocalServersOptions {
  readonly targets?: readonly LocalServerProbeTarget[];
  /** Per-probe timeout in ms (strictly clamped to `[50, 1_200]` ms). */
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
}

export interface ExplicitLocalServerBindPatch {
  readonly inference: {
    readonly provider: "openai-compatible";
    readonly preset: LocalServerKind;
    readonly baseUrl: string;
    readonly model: string;
  };
}

/**
 * Validates that a URL is strictly an HTTP loopback URL on literal `127.0.0.1` with an explicit
 * valid port (`1..65535`), zero embedded credentials, and zero path traversal.
 * Rejects `localhost`, `::1`, `0.0.0.0`, LAN IPs, and all external domains fail-closed.
 */
export function assertStrictLoopback127Url(rawUrl: string): URL {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error("Local discovery URL is empty.");
  }
  const trimmed = rawUrl.trim();
  if (/[\r\n\0]/.test(trimmed) || trimmed.includes("\\")) {
    throw new Error("Local discovery URL contains forbidden characters.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid local discovery URL: ${withoutSecrets(trimmed)}`);
  }
  if (parsed.protocol !== "http:") {
    throw new Error(
      `Refused non-http local discovery URL scheme "${parsed.protocol}" (only http://127.0.0.1:<port> is permitted).`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("Refused local discovery URL containing embedded credentials.");
  }
  if (parsed.hostname !== "127.0.0.1") {
    throw new Error(
      `Refused non-127.0.0.1 discovery host "${withoutSecrets(parsed.hostname)}": local auto-discovery is strictly limited to 127.0.0.1.`,
    );
  }
  const portNum = Number(parsed.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error("Refused local discovery URL without an explicit valid TCP port (1..65535).");
  }
  return parsed;
}

function clampTimeoutMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_LOCAL_DISCOVERY_TIMEOUT_MS;
  }
  return Math.min(
    MAX_LOCAL_DISCOVERY_TIMEOUT_MS,
    Math.max(MIN_LOCAL_DISCOVERY_TIMEOUT_MS, Math.trunc(raw)),
  );
}

function normalizePath(path: string): string {
  const clean = path.trim();
  if (!clean.startsWith("/") || clean.includes("..")) {
    throw new Error(`Invalid loopback probe path "${clean}".`);
  }
  return clean;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLen = response.headers.get("content-length");
  if (contentLen !== null) {
    const n = Number(contentLen);
    if (Number.isFinite(n) && n > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Response exceeded ${maxBytes} byte cap.`);
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const txt = await response.text();
    if (Buffer.byteLength(txt, "utf8") > maxBytes) {
      throw new Error(`Response exceeded ${maxBytes} byte cap.`);
    }
    return txt;
  }
  const decoder = new TextDecoder("utf-8");
  const parts: string[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value) {
        total += next.value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`Response exceeded ${maxBytes} byte cap.`);
        }
        parts.push(decoder.decode(next.value, { stream: true }));
      }
    }
    parts.push(decoder.decode());
    return parts.join("");
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
}

function extractModelsFromPayload(kind: LocalServerKind, payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const names: string[] = [];
  const pushClean = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const clean = raw.trim();
    if (clean.length > 0 && clean.length <= 200 && !names.includes(clean)) {
      names.push(clean);
    }
  };

  if (kind === "ollama" && Array.isArray(obj["models"])) {
    for (const item of obj["models"]) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        pushClean(rec["name"] ?? rec["model"]);
      }
      if (names.length >= MAX_DISCOVERED_MODELS) break;
    }
  }

  if (Array.isArray(obj["data"])) {
    for (const item of obj["data"]) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        pushClean(rec["id"] ?? rec["name"]);
      }
      if (names.length >= MAX_DISCOVERED_MODELS) break;
    }
  }

  return names;
}

function pickRecommendedLocalModel(models: readonly string[]): string | null {
  if (models.length === 0) return null;
  const preferred = models.find((m) => /qwen3(?:\.[568])?|gemma[-_.\s]?4|llama-?3/i.test(m));
  return preferred ?? models[0] ?? null;
}

async function fetchLoopbackJson(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; status: number; json: unknown; error?: string }> {
  assertStrictLoopback127Url(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    const text = await readBoundedText(res, MAX_PROBE_RESPONSE_BYTES);
    let json: unknown = null;
    if (text.trim().length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { ok: res.ok, status: res.status, json };
  } catch (error) {
    const msg =
      error instanceof Error
        ? error.name === "AbortError"
          ? `Timed out after ${timeoutMs}ms`
          : error.message
        : String(error);
    return { ok: false, status: 0, json: null, error: withoutSecrets(msg).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

async function probeSingleLocalServer(
  target: LocalServerProbeTarget,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  nowMs: () => number,
): Promise<DiscoveredLocalServer> {
  if (target.host !== "127.0.0.1") {
    throw new Error(
      `Refused non-127.0.0.1 discovery target "${withoutSecrets(String(target.host))}".`,
    );
  }
  assertStrictLoopback127Url(target.baseUrl);
  const modelsPath = normalizePath(target.modelsPath);
  const probeUrl = `http://127.0.0.1:${target.port}${modelsPath}`;
  assertStrictLoopback127Url(probeUrl);

  const startedAt = nowMs();
  const modelsProbe = await fetchLoopbackJson(probeUrl, timeoutMs, fetchImpl);

  let healthStatus: DiscoveredLocalServer["healthStatus"] = modelsProbe.ok ? "ok" : "unreachable";
  if (target.healthPath) {
    const healthPath = normalizePath(target.healthPath);
    const healthUrl = `http://127.0.0.1:${target.port}${healthPath}`;
    const healthProbe = await fetchLoopbackJson(healthUrl, timeoutMs, fetchImpl);
    if (healthProbe.ok) {
      const statusText =
        healthProbe.json && typeof healthProbe.json === "object"
          ? String((healthProbe.json as Record<string, unknown>)["status"] ?? "").toLowerCase()
          : "";
      healthStatus = statusText.includes("loading") ? "loading" : "ok";
    } else if (healthProbe.status === 503) {
      healthStatus = "loading";
    }
  }

  const models = modelsProbe.ok ? extractModelsFromPayload(target.id, modelsProbe.json) : [];
  const reachable = modelsProbe.ok || healthStatus === "ok" || healthStatus === "loading";
  const latencyMs = Math.max(0, Math.round(nowMs() - startedAt));

  return {
    id: target.id,
    label: target.label,
    host: "127.0.0.1",
    port: target.port,
    baseUrl: target.baseUrl,
    probeUrl,
    reachable,
    healthStatus: reachable ? healthStatus : "unreachable",
    latencyMs,
    models,
    recommendedModel: pickRecommendedLocalModel(models),
    requiresExplicitBind: true,
    ...(!reachable && modelsProbe.error ? { error: modelsProbe.error } : {}),
  };
}

/**
 * Probes ONLY loopback `127.0.0.1` ports (`11434` Ollama, `1234` LM Studio, `8080` `llama-server`)
 * concurrently with strict `<= 1,200 ms` read-only GET timeouts. Never auto-binds any server.
 */
export async function discoverLocalInferenceServers(
  options: DiscoverLocalServersOptions = {},
): Promise<LocalServerDiscoveryResult> {
  const targets = options.targets ?? DEFAULT_LOCAL_SERVER_TARGETS;
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.nowMs ?? Date.now;

  // Validate every target BEFORE issuing any network request so a non-loopback target fails closed immediately.
  for (const target of targets) {
    if (target.host !== "127.0.0.1") {
      throw new Error(
        `Refused non-127.0.0.1 discovery target "${withoutSecrets(String(target.host))}".`,
      );
    }
    assertStrictLoopback127Url(target.baseUrl);
    normalizePath(target.modelsPath);
    if (target.healthPath) normalizePath(target.healthPath);
  }

  const startedAt = nowMs();
  const servers = await Promise.all(
    targets.map((target) => probeSingleLocalServer(target, timeoutMs, fetchImpl, nowMs)),
  );
  const elapsedMs = Math.max(0, Math.round(nowMs() - startedAt));

  return {
    probedAt: new Date(nowMs()).toISOString(),
    elapsedMs,
    loopbackOnly: true,
    autoBound: false,
    timeoutMs,
    servers,
    reachableCount: servers.filter((s) => s.reachable).length,
  };
}

/**
 * Constructs a validated Settings inference patch for binding a discovered local server.
 * Refuses binding unless `explicitUserClick === true` and `baseUrl` is strictly on `127.0.0.1`.
 */
export function buildExplicitLocalServerBindPatch(input: {
  readonly serverKind: LocalServerKind;
  readonly baseUrl: string;
  readonly model: string;
  readonly explicitUserClick: boolean;
}): ExplicitLocalServerBindPatch {
  if (input.explicitUserClick !== true) {
    throw new Error(
      "Refused binding discovered local server without explicit user click confirmation.",
    );
  }
  const parsed = assertStrictLoopback127Url(input.baseUrl);
  const model = input.model.trim();
  if (!model || model.length > 200) {
    throw new Error("Please select or enter a valid model name from the local server.");
  }
  return {
    inference: {
      provider: "openai-compatible",
      preset: input.serverKind,
      baseUrl: parsed.toString().replace(/(?<!\/)\/+$/, ""),
      model,
    },
  };
}
