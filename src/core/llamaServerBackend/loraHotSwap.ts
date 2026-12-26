import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { basename, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { sameOriginRedirectsOnly } from "../sameOriginFetch.ts";
import { baseModelFileIdentity, tryComputeVerifiedBaseModelSha256 } from "../sdftEpochManager.ts";
import { verifyManagedLoraFile } from "./capabilitiesAndArgs.ts";
import type { ManagedLlamaServerBackendOptions } from "./types.ts";

/**
 * Live Loopback `llama-server` LoRA Hot-Swap & Unload Client (`src/core/llamaServerBackend/loraHotSwap.ts`).
 *
 * Implements Roadmap v9 Phase `v9.1` Track 1 `< 200 ms` per-project `.lora` hot-swapping over
 * `llama-server`'s `/lora-adapters` REST endpoint (`GET /lora-adapters`, `POST /lora-adapters`)
 * with strict fail-closed invariants:
 * - Loopback-only URL validation (`127.0.0.1` via `isIP(host) === 4`, `localhost`, or `[::1]`)
 * - Base-model SHA-256 compatibility check enforced BEFORE load/swap (constant-time `timingSafeEqual`)
 * - Adapter file existence, non-symlink, and SHA-256 integrity check via `verifyManagedLoraFile`
 * - Per-launch bearer token authentication (`Authorization: Bearer <token>`)
 * - Exact wall-clock hot-swap latency measurement (`< 200 ms` target)
 */

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
export const PROJECT_LORA_HOTSWAP_TARGET_MS = 200 as const;

/**
 * What a start of the server needs to know of the base model: which file it is, and, only when an
 * adapter is active that is bound to one, its content's SHA-256. Hashing reads the whole file on
 * the app's main thread, seconds for a large model, so it is left out when nothing asks for it.
 */
export async function baseModelForLora(
  config: { readonly modelPath: string; readonly loraPath?: string | null },
  options: Pick<ManagedLlamaServerBackendOptions, "resolveActiveLora" | "hasActiveLora">,
): Promise<{
  modelFile: string | null;
  activeBaseModelSha256: string | null;
  resolveActiveLora: ManagedLlamaServerBackendOptions["resolveActiveLora"];
}> {
  const modelPath = config.modelPath.trim();
  const resolveActiveLora =
    (await options.hasActiveLora?.()) === false ? undefined : options.resolveActiveLora;
  const file = await baseModelFileIdentity(modelPath).catch(() => null);
  return {
    modelFile: file?.key ?? null,
    activeBaseModelSha256:
      resolveActiveLora || config.loraPath?.trim()
        ? await tryComputeVerifiedBaseModelSha256(modelPath)
        : null,
    resolveActiveLora,
  };
}

export interface LlamaServerLoraAdapterEntry {
  readonly id: number;
  readonly path: string;
  readonly scale: number;
}

export interface LoraHotSwapRequest {
  readonly baseUrl: string;
  readonly apiKey?: string | null;
  readonly adapterPath: string;
  readonly adapterSha256: string;
  readonly expectedBaseModelSha256: string;
  readonly activeModelPath?: string | null;
  readonly activeBaseModelSha256?: string | null;
  readonly projectScopeId: string;
  readonly scale?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface LoraHotSwapResult {
  readonly ok: boolean;
  readonly code:
    | "HOT_SWAPPED"
    | "INVALID_LOOPBACK_URL"
    | "BASE_MODEL_SHA_MISSING"
    | "BASE_MODEL_SHA_MISMATCH"
    | "ADAPTER_INTEGRITY_FAILED"
    | "SERVER_HTTP_ERROR"
    | "ADAPTER_NOT_LOADED_ON_SERVER"
    | "TIMEOUT_OR_NETWORK_ERROR";
  readonly projectScopeId: string;
  readonly adapterPath: string | null;
  readonly adapterIdOnServer: number | null;
  readonly scale: number;
  readonly latencyMs: number;
  readonly withinTarget200Ms: boolean;
  readonly message: string;
}

export interface LoraHotUnloadRequest {
  readonly baseUrl: string;
  readonly apiKey?: string | null;
  readonly targetAdapterPath?: string | null;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface LoraHotUnloadResult {
  readonly ok: boolean;
  readonly code: "UNLOADED" | "INVALID_LOOPBACK_URL" | "SERVER_HTTP_ERROR" | "TIMEOUT_OR_NETWORK_ERROR";
  readonly unloadedCount: number;
  readonly latencyMs: number;
  readonly message: string;
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const ca = a.trim().toLowerCase();
  const cb = b.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(ca) || !SHA256_HEX_RE.test(cb)) return false;
  return timingSafeEqual(Buffer.from(ca, "hex"), Buffer.from(cb, "hex"));
}

/**
 * Validates that `baseUrl` is strictly a loopback HTTP origin (rejects `127.0.0.1.evil.com` SSRF
 * by verifying `isIP(host) === 4` for IPv4 loopback addresses).
 */
export function parseStrictLoopbackLoraServerUrl(baseUrl: string): string | null {
  const trimmed = baseUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return null;
    const rawHost = parsed.hostname.toLowerCase();
    const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    const isIpv4Loopback = isIP(host) === 4 && host.startsWith("127.");
    const isIpv6Loopback = host === "::1";
    const isLocalhost = host === "localhost";
    if (!isIpv4Loopback && !isIpv6Loopback && !isLocalhost) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function buildAuthHeaders(apiKey: string | null | undefined, hasBody: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (hasBody) {
    headers["Content-Type"] = "application/json";
  }
  const cleanKey = apiKey?.trim();
  if (cleanKey) {
    headers["Authorization"] = `Bearer ${cleanKey}`;
  }
  return headers;
}

function parseServerLoraList(payload: unknown): LlamaServerLoraAdapterEntry[] {
  if (!Array.isArray(payload)) return [];
  const entries: LlamaServerLoraAdapterEntry[] = [];
  for (const item of payload) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec["id"] === "number" && Number.isInteger(rec["id"]) && rec["id"] >= 0 ? rec["id"] : null;
    const path = typeof rec["path"] === "string" ? rec["path"].trim() : "";
    const scale = typeof rec["scale"] === "number" && Number.isFinite(rec["scale"]) ? rec["scale"] : 0;
    if (id !== null && path.length > 0) {
      entries.push({ id, path, scale });
    }
  }
  return entries;
}

function adapterPathsMatch(serverPath: string, targetResolvedPath: string): boolean {
  const sNorm = serverPath.trim().replaceAll("\\", "/");
  const tNorm = targetResolvedPath.trim().replaceAll("\\", "/");
  if (sNorm === tNorm) return true;
  if (resolve(serverPath) === resolve(targetResolvedPath)) return true;
  return basename(sNorm) === basename(tNorm);
}

/**
 * Executes a fail-closed `< 200 ms` per-project LoRA hot-swap against a live loopback `llama-server`
 * `/lora-adapters` endpoint after verifying both frozen base-model SHA-256 and `.lora` file SHA-256.
 */
export async function hotSwapLlamaServerLoraAdapter(
  req: LoraHotSwapRequest,
): Promise<LoraHotSwapResult> {
  const startedAt = performance.now();
  const safeScale =
    typeof req.scale === "number" && Number.isFinite(req.scale) && req.scale > 0 && req.scale <= 2.0
      ? req.scale
      : 1.0;

  const origin = parseStrictLoopbackLoraServerUrl(req.baseUrl);
  if (!origin) {
    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    return {
      ok: false,
      code: "INVALID_LOOPBACK_URL",
      projectScopeId: req.projectScopeId,
      adapterPath: null,
      adapterIdOnServer: null,
      scale: 0,
      latencyMs,
      withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
      message: "Refused LoRA hot-swap: llama-server endpoint must be a strict loopback HTTP URL.",
    };
  }

  // 1. Base-model SHA-256 compatibility check enforced BEFORE load/swap.
  const expectedBaseSha = req.expectedBaseModelSha256.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(expectedBaseSha)) {
    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    return {
      ok: false,
      code: "BASE_MODEL_SHA_MISSING",
      projectScopeId: req.projectScopeId,
      adapterPath: null,
      adapterIdOnServer: null,
      scale: 0,
      latencyMs,
      withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
      message: "Refused LoRA hot-swap: adapter manifest is missing a valid 64-hex baseModelSha256.",
    };
  }

  let activeBaseSha = req.activeBaseModelSha256?.trim().toLowerCase() || null;
  if (!activeBaseSha && req.activeModelPath?.trim()) {
    activeBaseSha = await tryComputeVerifiedBaseModelSha256(req.activeModelPath.trim());
  }
  if (!activeBaseSha || !SHA256_HEX_RE.test(activeBaseSha)) {
    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    return {
      ok: false,
      code: "BASE_MODEL_SHA_MISSING",
      projectScopeId: req.projectScopeId,
      adapterPath: null,
      adapterIdOnServer: null,
      scale: 0,
      latencyMs,
      withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
      message: "Refused LoRA hot-swap: active frozen base model SHA-256 could not be verified.",
    };
  }
  if (!constantTimeHexEqual(expectedBaseSha, activeBaseSha)) {
    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    return {
      ok: false,
      code: "BASE_MODEL_SHA_MISMATCH",
      projectScopeId: req.projectScopeId,
      adapterPath: null,
      adapterIdOnServer: null,
      scale: 0,
      latencyMs,
      withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
      message: `Refused LoRA hot-swap: base model SHA-256 mismatch (adapter bound to ${expectedBaseSha.slice(0, 12)}, active base is ${activeBaseSha.slice(0, 12)}).`,
    };
  }

  // 2. Adapter file integrity & non-symlink verification.
  const fileCheck = await verifyManagedLoraFile(req.adapterPath, req.adapterSha256);
  if (!fileCheck.ok) {
    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    return {
      ok: false,
      code: "ADAPTER_INTEGRITY_FAILED",
      projectScopeId: req.projectScopeId,
      adapterPath: null,
      adapterIdOnServer: null,
      scale: 0,
      latencyMs,
      withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
      message: fileCheck.reason,
    };
  }

  // 3. Call loopback llama-server `/lora-adapters` endpoint (measure hot-swap RTT).
  const safeFetch = sameOriginRedirectsOnly(req.fetchImpl ?? fetch);
  const timeoutMs = Math.max(250, Math.min(10_000, Math.trunc(req.timeoutMs ?? 2_000)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const endpoint = `${origin}/lora-adapters`;
    const listRes = await safeFetch(endpoint, {
      method: "GET",
      headers: buildAuthHeaders(req.apiKey, false),
      signal: controller.signal,
    });
    if (!listRes.ok) {
      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      return {
        ok: false,
        code: "SERVER_HTTP_ERROR",
        projectScopeId: req.projectScopeId,
        adapterPath: null,
        adapterIdOnServer: null,
        scale: 0,
        latencyMs,
        withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
        message: `llama-server GET /lora-adapters returned HTTP ${listRes.status}.`,
      };
    }

    const listed = parseServerLoraList(await listRes.json());
    const matched = listed.find((entry) => adapterPathsMatch(entry.path, fileCheck.resolvedPath));

    let postPayload: unknown;
    let selectedId: number | null = null;
    if (matched) {
      selectedId = matched.id;
      // Activate ONLY the target project adapter; zero out all other loaded adapters for strict isolation.
      postPayload = listed.map((entry) => ({
        id: entry.id,
        scale: entry.id === matched.id ? safeScale : 0.0,
      }));
    } else {
      // Dynamic path activation payload for patched/extended llama-server endpoints.
      postPayload = [
        ...listed.map((entry) => ({ id: entry.id, scale: 0.0 })),
        {
          path: fileCheck.resolvedPath,
          scale: safeScale,
          sha256: fileCheck.actualSha256,
          base_model_sha256: activeBaseSha,
        },
      ];
    }

    const swapRes = await safeFetch(endpoint, {
      method: "POST",
      headers: buildAuthHeaders(req.apiKey, true),
      body: JSON.stringify(postPayload),
      signal: controller.signal,
    });
    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    if (!swapRes.ok) {
      return {
        ok: false,
        code: matched ? "SERVER_HTTP_ERROR" : "ADAPTER_NOT_LOADED_ON_SERVER",
        projectScopeId: req.projectScopeId,
        adapterPath: null,
        adapterIdOnServer: selectedId,
        scale: 0,
        latencyMs,
        withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
        message: matched
          ? `llama-server POST /lora-adapters returned HTTP ${swapRes.status}.`
          : `Adapter "${basename(fileCheck.resolvedPath)}" is not registered in llama-server (HTTP ${swapRes.status}).`,
      };
    }

    // Parse optional updated adapter id returned by server
    try {
      const text = await swapRes.text();
      if (text.trim().startsWith("[") || text.trim().startsWith("{")) {
        const parsed = JSON.parse(text) as unknown;
        if (Array.isArray(parsed)) {
          const updated = parseServerLoraList(parsed).find((e) =>
            adapterPathsMatch(e.path, fileCheck.resolvedPath),
          );
          if (updated) selectedId = updated.id;
        } else if (
          parsed &&
          typeof parsed === "object" &&
          typeof (parsed as Record<string, unknown>)["id"] === "number"
        ) {
          selectedId = (parsed as Record<string, unknown>)["id"] as number;
        }
      }
    } catch {
      // Non-JSON 200 OK body from llama-server is valid.
    }

    return {
      ok: true,
      code: "HOT_SWAPPED",
      projectScopeId: req.projectScopeId,
      adapterPath: fileCheck.resolvedPath,
      adapterIdOnServer: selectedId,
      scale: safeScale,
      latencyMs,
      withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
      message: `Hot-swapped project .lora adapter "${basename(fileCheck.resolvedPath)}" (scale=${safeScale}) in ${latencyMs} ms.`,
    };
  } catch (err) {
    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    return {
      ok: false,
      code: "TIMEOUT_OR_NETWORK_ERROR",
      projectScopeId: req.projectScopeId,
      adapterPath: null,
      adapterIdOnServer: null,
      scale: 0,
      latencyMs,
      withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
      message: `llama-server LoRA hot-swap failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Hot-unloads active LoRA adapter(s) from a running loopback `llama-server` by setting `scale: 0.0`
 * on `/lora-adapters` (returning inference immediately to the frozen Tier-0 base model).
 */
export async function hotUnloadLlamaServerLoraAdapters(
  req: LoraHotUnloadRequest,
): Promise<LoraHotUnloadResult> {
  const startedAt = performance.now();
  const origin = parseStrictLoopbackLoraServerUrl(req.baseUrl);
  if (!origin) {
    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    return {
      ok: false,
      code: "INVALID_LOOPBACK_URL",
      unloadedCount: 0,
      latencyMs,
      message: "Refused LoRA unload: llama-server endpoint must be a strict loopback HTTP URL.",
    };
  }

  const safeFetch = sameOriginRedirectsOnly(req.fetchImpl ?? fetch);
  const timeoutMs = Math.max(250, Math.min(10_000, Math.trunc(req.timeoutMs ?? 2_000)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const endpoint = `${origin}/lora-adapters`;
    const listRes = await safeFetch(endpoint, {
      method: "GET",
      headers: buildAuthHeaders(req.apiKey, false),
      signal: controller.signal,
    });
    if (!listRes.ok) {
      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      return {
        ok: false,
        code: "SERVER_HTTP_ERROR",
        unloadedCount: 0,
        latencyMs,
        message: `llama-server GET /lora-adapters returned HTTP ${listRes.status}.`,
      };
    }

    const listed = parseServerLoraList(await listRes.json());
    if (listed.length === 0) {
      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      return {
        ok: true,
        code: "UNLOADED",
        unloadedCount: 0,
        latencyMs,
        message: "No LoRA adapters currently loaded on llama-server.",
      };
    }

    const targetPath = req.targetAdapterPath?.trim() || null;
    let unloadedCount = 0;
    const payload = listed.map((entry) => {
      const shouldZero = !targetPath || adapterPathsMatch(entry.path, targetPath);
      if (shouldZero && entry.scale !== 0) unloadedCount += 1;
      return {
        id: entry.id,
        scale: shouldZero ? 0.0 : entry.scale,
      };
    });

    const postRes = await safeFetch(endpoint, {
      method: "POST",
      headers: buildAuthHeaders(req.apiKey, true),
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    if (!postRes.ok) {
      return {
        ok: false,
        code: "SERVER_HTTP_ERROR",
        unloadedCount: 0,
        latencyMs,
        message: `llama-server POST /lora-adapters unload returned HTTP ${postRes.status}.`,
      };
    }

    return {
      ok: true,
      code: "UNLOADED",
      unloadedCount,
      latencyMs,
      message: `Unloaded ${unloadedCount} LoRA adapter(s) on llama-server in ${latencyMs} ms (frozen base restored).`,
    };
  } catch (err) {
    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    return {
      ok: false,
      code: "TIMEOUT_OR_NETWORK_ERROR",
      unloadedCount: 0,
      latencyMs,
      message: `llama-server LoRA unload failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
