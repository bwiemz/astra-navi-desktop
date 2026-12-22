import type { McpPinErrorCode } from "../../shared/mcpDirectoryIpc.ts";
import {
  EXACT_NPM_SEMVER_RE,
  EXACT_PYPI_VERSION_RE,
  MAX_REGISTRY_RESPONSE_BYTES,
  MAX_REGISTRY_TIMEOUT_MS,
} from "./constants.ts";
import type { ResolvePinnedMcpCommandOptions } from "./types.ts";

export function validateRegistryMetadataUrl(
  rawUrl: string,
  ecosystem: "npm" | "pypi",
): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Invalid registry metadata URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: `Registry metadata URL must use https:// (got "${parsed.protocol}").` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Registry metadata URL must not contain credentials." };
  }
  if (parsed.port !== "") {
    return { ok: false, reason: `Non-default port "${parsed.port}" is forbidden for registry lookups.` };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, reason: "Registry metadata URL must not include query strings or fragments." };
  }
  const expectedHost = ecosystem === "npm" ? "registry.npmjs.org" : "pypi.org";
  if (parsed.hostname.toLowerCase() !== expectedHost) {
    return {
      ok: false,
      reason: `Disallowed registry host "${parsed.hostname}" (strictly allowlisted: "${expectedHost}").`,
    };
  }
  if (parsed.pathname.includes("..") || parsed.pathname.includes("\\")) {
    return { ok: false, reason: "Registry metadata URL contains forbidden path traversal." };
  }
  if (ecosystem === "npm") {
    if (!/^\/(?:%40[a-z0-9][a-z0-9._-]*%2[fF])?[a-z0-9][a-z0-9._-]*\/latest$/.test(parsed.pathname)) {
      return { ok: false, reason: `Unexpected npm registry path "${parsed.pathname}".` };
    }
  } else {
    if (!/^\/pypi\/[A-Za-z0-9][A-Za-z0-9._-]*\/json$/.test(parsed.pathname)) {
      return { ok: false, reason: `Unexpected PyPI JSON path "${parsed.pathname}".` };
    }
  }
  return { ok: true, url: parsed };
}

async function readBoundedRegistryBody(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ ok: true; text: string } | { ok: false; code: McpPinErrorCode; reason: string }> {
  const lenHeader = response.headers.get("content-length");
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        code: "registry-response-too-large",
        reason: `Registry response declared ${declared} bytes (exceeds ${maxBytes} byte cap).`,
      };
    }
  }

  const reader = response.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder("utf-8");
    const chunks: string[] = [];
    let total = 0;
    const onAbort = (): void => {
      void reader.cancel().catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (true) {
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const next = await reader.read();
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        if (next.done) break;
        const val = next.value;
        if (val) {
          total += val.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return {
              ok: false,
              code: "registry-response-too-large",
              reason: `Registry response exceeded ${maxBytes} byte cap.`,
            };
          }
          chunks.push(decoder.decode(val, { stream: true }));
        }
      }
      chunks.push(decoder.decode());
      return { ok: true, text: chunks.join("") };
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, code: "registry-error", reason: `Failed reading registry response: ${message}` };
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  const text = await response.text();
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return {
      ok: false,
      code: "registry-response-too-large",
      reason: `Registry response exceeded ${maxBytes} byte cap.`,
    };
  }
  return { ok: true, text };
}

export async function fetchExactPackageVersion(
  ecosystem: "npm" | "pypi",
  packageName: string,
  opts: ResolvePinnedMcpCommandOptions,
): Promise<{ ok: true; version: string; source: "npm-registry" | "pypi-json" } | { ok: false; code: McpPinErrorCode; reason: string }> {
  const origin =
    ecosystem === "npm"
      ? (opts.npmRegistryOrigin ?? "https://registry.npmjs.org").replace(/(?<!\/)\/+$/, "")
      : (opts.pypiRegistryOrigin ?? "https://pypi.org").replace(/(?<!\/)\/+$/, "");

  const encodedPkg = encodeURIComponent(packageName);
  const rawUrl =
    ecosystem === "npm"
      ? `${origin}/${encodedPkg}/latest`
      : `${origin}/pypi/${encodedPkg}/json`;

  const urlCheck = validateRegistryMetadataUrl(rawUrl, ecosystem);
  if (!urlCheck.ok) {
    return { ok: false, code: "registry-disallowed-host", reason: urlCheck.reason };
  }

  const timeoutMs = Math.min(MAX_REGISTRY_TIMEOUT_MS, Math.max(25, opts.timeoutMs ?? MAX_REGISTRY_TIMEOUT_MS));
  const maxBytes = Math.min(
    MAX_REGISTRY_RESPONSE_BYTES,
    Math.max(1024, opts.maxResponseBytes ?? MAX_REGISTRY_RESPONSE_BYTES),
  );
  const fetchFn = opts.fetchImpl ?? fetch;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onParentAbort = (): void => controller.abort();
  opts.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const response = await fetchFn(urlCheck.url.toString(), {
      method: "GET",
      redirect: "error",
      headers: {
        accept: "application/json",
        "user-agent": "astra-navi-mcp-pinner/1.0",
      },
      signal: controller.signal,
    });

    if (
      response.redirected ||
      (response.status >= 300 && response.status < 400) ||
      response.headers.get("location")
    ) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        code: "registry-redirect-blocked",
        reason: `Blocked HTTP redirect (${response.status}) during ${ecosystem} registry metadata lookup.`,
      };
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        code: "registry-error",
        reason: `Registry lookup for "${packageName}" returned HTTP ${response.status}.`,
      };
    }

    const body = await readBoundedRegistryBody(response, maxBytes, controller.signal);
    if (!body.ok) return body;

    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text) as unknown;
    } catch {
      return {
        ok: false,
        code: "registry-error",
        reason: `Registry response for "${packageName}" was not valid JSON.`,
      };
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {
        ok: false,
        code: "registry-error",
        reason: `Unexpected JSON payload from ${ecosystem} registry for "${packageName}".`,
      };
    }

    const record = parsed as Record<string, unknown>;
    if (ecosystem === "npm") {
      const version = typeof record["version"] === "string" ? record["version"].trim() : "";
      if (!EXACT_NPM_SEMVER_RE.test(version)) {
        return {
          ok: false,
          code: "registry-error",
          reason: `npm registry returned non-exact version "${version || "(missing)"}" for "${packageName}".`,
        };
      }
      return { ok: true, version, source: "npm-registry" };
    }

    const info = record["info"];
    const version =
      typeof info === "object" &&
      info !== null &&
      !Array.isArray(info) &&
      typeof (info as Record<string, unknown>)["version"] === "string"
        ? ((info as Record<string, unknown>)["version"] as string).trim()
        : "";
    if (!EXACT_PYPI_VERSION_RE.test(version)) {
      return {
        ok: false,
        code: "registry-error",
        reason: `PyPI returned non-exact version "${version || "(missing)"}" for "${packageName}".`,
      };
    }
    return { ok: true, version, source: "pypi-json" };
  } catch (error) {
    if (timedOut) {
      return {
        ok: false,
        code: "registry-timeout",
        reason: `Registry metadata lookup for "${packageName}" timed out after ${timeoutMs}ms.`,
      };
    }
    const msg = error instanceof Error ? error.message : String(error);
    const cause = error instanceof Error ? error.cause : undefined;
    const causeMsg = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
    if (/redirect/i.test(msg) || /redirect/i.test(causeMsg)) {
      return {
        ok: false,
        code: "registry-redirect-blocked",
        reason: `Blocked redirect during ${ecosystem} registry lookup: ${causeMsg || msg}`,
      };
    }
    return {
      ok: false,
      code: "registry-error",
      reason: `Registry metadata lookup failed for "${packageName}": ${msg}`,
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onParentAbort);
  }
}
