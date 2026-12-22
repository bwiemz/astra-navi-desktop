import { lookup } from "node:dns/promises";
import { realpath, stat } from "node:fs/promises";
import { request as httpRequest, type ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { parse, resolve } from "node:path";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import type { PolicyContext } from "../permissions.ts";
import {
  classifyPluginNetLocality,
  isDeclaredPluginDestination,
  judgeResolvedPluginDestination,
  normalizeNetHost,
  PLUGIN_NET_WEB_PORTS,
} from "../pluginNetBroker.ts";
import { isInside, isPrivatePath, isSensitivePath } from "../riskRules.ts";
import { withoutSecrets } from "../secrets.ts";
import { ASTRA_WASM_PROTOCOL_VERSION } from "../../shared/wasmPluginSandbox.ts";
import {
  ALLOWED_HTTP_METHODS,
  DEFAULT_HOST_HTTP_MAX_REQUEST_BODY_BYTES,
  DEFAULT_HOST_HTTP_MAX_REQUESTS,
  DEFAULT_HOST_HTTP_MAX_RESPONSE_BYTES,
  DEFAULT_HOST_HTTP_TIMEOUT_MS,
  HTTP_HEADER_TOKEN_RE,
  HTTP_HEADER_VALUE_FORBIDDEN_RE,
  isUncOrNetworkPath,
  WASM_EMBED_MAX_BATCH,
  WASM_EMBED_MAX_CALLS_PER_RUN,
  WASM_EMBED_MAX_DIMENSIONS,
  WASM_EMBED_MAX_TEXT_CHARS,
} from "./constants.ts";
import type {
  HostEmbedFrameRequest,
  HostEmbedFrameResponse,
  HostHttpFrameRequest,
  HostHttpFrameResponse,
  WasmHostEmbedPolicy,
  WasmHostHttpPolicy,
} from "./types.ts";

function isInsidePrivateDir(targetPath: string, context: PolicyContext): boolean {
  return (context.privateDirs ?? []).some(
    (dir) => typeof dir === "string" && dir.trim().length > 1 && isInside(targetPath, dir),
  );
}

function isFilesystemRoot(targetPath: string): boolean {
  const normalized = resolve(targetPath);
  const parsed = parse(normalized);
  return normalized === parsed.root;
}

function isExcludedOrPrivate(
  candidatePath: string,
  policyContext: PolicyContext,
  exclusionPolicy?: ExclusionPolicy,
): boolean {
  if (isUncOrNetworkPath(candidatePath)) return true;
  if (isPrivatePath(candidatePath, policyContext)) return true;
  if (isSensitivePath(candidatePath)) return true;
  if (isInsidePrivateDir(candidatePath, policyContext)) return true;
  if (exclusionPolicy && exclusionPolicy.isExcluded({ path: candidatePath })) return true;
  return false;
}

/**
 * Validates and canonicalizes a host root directory before preopening it into Wasmtime.
 * Refuses UNC/network paths, filesystem roots, `$HOME` itself, private/sensitive paths,
 * `dataDir` (`privateDirs`), `ExclusionPolicy` matches, and paths containing `::`.
 */

export async function validateWasmPreopenRootImpl(
  rawRoot: string,
  policyContext: PolicyContext,
  exclusionPolicy?: ExclusionPolicy,
): Promise<{ ok: true; realPath: string } | { ok: false; reason: string }> {
  const trimmed = rawRoot.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("::")) {
    return { ok: false, reason: `Refused unsafe plugin root path "${trimmed}".` };
  }
  if (isUncOrNetworkPath(trimmed)) {
    return { ok: false, reason: `Refused network/UNC plugin root path "${trimmed}".` };
  }
  const resolved = resolve(trimmed);
  if (isFilesystemRoot(resolved)) {
    return { ok: false, reason: `Refused mounting filesystem root "${resolved}" into WASM sandbox.` };
  }
  let real: string;
  try {
    real = await realpath(resolved);
  } catch {
    return { ok: false, reason: `Plugin root path "${trimmed}" does not exist.` };
  }
  if (real.includes("::") || isUncOrNetworkPath(real) || isFilesystemRoot(real)) {
    return { ok: false, reason: `Refused canonicalized plugin root "${real}".` };
  }
  const policyHome = policyContext.home;
  const home = policyHome ? await realpath(policyHome).catch(() => resolve(policyHome)) : null;
  if (home && (real === home || resolved === home)) {
    return { ok: false, reason: "Refused mounting user home directory directly into WASM sandbox." };
  }
  const info = await stat(real).catch(() => null);
  if (!info || !info.isDirectory()) {
    return { ok: false, reason: `Plugin root path "${trimmed}" is not a directory.` };
  }
  if (
    isExcludedOrPrivate(trimmed, policyContext, exclusionPolicy) ||
    isExcludedOrPrivate(resolved, policyContext, exclusionPolicy) ||
    isExcludedOrPrivate(real, policyContext, exclusionPolicy)
  ) {
    return { ok: false, reason: `Refused private or excluded plugin root "${trimmed}".` };
  }
  return { ok: true, realPath: real };
}

export async function executeMediatedWasmEmbed(
  req: HostEmbedFrameRequest,
  policy: WasmHostEmbedPolicy,
  state: { count: number },
): Promise<HostEmbedFrameResponse> {
  const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "embed";
  const fail = (error: string, blocked = false): HostEmbedFrameResponse => ({
    protocol: ASTRA_WASM_PROTOCOL_VERSION,
    kind: "host_embed_result",
    id,
    ok: false,
    ...(blocked ? { blocked: true } : {}),
    error: withoutSecrets(error),
  });

  if (!policy.allowEmbed) {
    return fail(
      'Plugin embed access denied: this plugin did not declare the "embed" permission.',
      true,
    );
  }

  const maxCalls = policy.maxCalls ?? WASM_EMBED_MAX_CALLS_PER_RUN;
  if (state.count >= maxCalls) {
    return fail(`Plugin embed call limit reached (${maxCalls} calls per run).`, true);
  }
  state.count += 1;

  const embedder = policy.embedder ?? null;
  if (!embedder) {
    return fail("Local embedder is unavailable on this host.", false);
  }

  // Strictly local-only: never trigger a network model download from a WASM plugin call.
  const status = typeof embedder.status === "function" ? embedder.status() : undefined;
  if (status === "not-downloaded" || status === "downloading") {
    return fail(
      "Local embedder model is not downloaded on disk; WASM plugins cannot trigger model downloads.",
      true,
    );
  }
  const embedderLoaded = typeof embedder.isLoaded === "function" ? embedder.isLoaded() : false;
  if (typeof embedder.isOnDisk === "function" && !embedderLoaded && !embedder.isOnDisk()) {
    return fail(
      "Local embedder model is not downloaded on disk; WASM plugins cannot trigger model downloads.",
      true,
    );
  }

  if (!Array.isArray(req.texts) || req.texts.length === 0) {
    return fail("Plugin embed request requires a non-empty `texts` array.", true);
  }
  const maxBatch = policy.maxBatch ?? WASM_EMBED_MAX_BATCH;
  if (req.texts.length > maxBatch) {
    return fail(
      `Plugin embed batch size (${req.texts.length}) exceeds maximum (${maxBatch}).`,
      true,
    );
  }

  const maxChars = policy.maxTextChars ?? WASM_EMBED_MAX_TEXT_CHARS;
  const cleanTexts: string[] = [];
  for (let i = 0; i < req.texts.length; i += 1) {
    const item = req.texts[i];
    if (typeof item !== "string") {
      return fail(`Plugin embed input at index ${i} must be a string.`, true);
    }
    if (item.trim().length === 0) {
      return fail(`Plugin embed input at index ${i} cannot be empty.`, true);
    }
    if (item.length > maxChars) {
      return fail(
        `Plugin embed input at index ${i} exceeds maximum length (${maxChars} characters).`,
        true,
      );
    }
    cleanTexts.push(item);
  }

  const embedKind = req.embedKind ?? "passage";
  if (embedKind !== "query" && embedKind !== "passage") {
    return fail(`Invalid embed kind "${String(embedKind)}" (expected "query" or "passage").`, true);
  }

  let rawVecs: Float32Array[];
  try {
    rawVecs = await embedder.embed(cleanTexts, embedKind);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err), false);
  }

  if (!Array.isArray(rawVecs) || rawVecs.length !== cleanTexts.length) {
    return fail("Local embedder returned an unexpected number of vectors.", false);
  }

  const vectors: number[][] = [];
  let expectedDim: number | null = null;
  for (const vec of rawVecs) {
    if (!vec || typeof vec.length !== "number" || vec.length === 0) {
      return fail("Local embedder returned an empty vector.", false);
    }
    if (vec.length > WASM_EMBED_MAX_DIMENSIONS) {
      return fail(
        `Local embedder vector dimension (${vec.length}) exceeds host limit (${WASM_EMBED_MAX_DIMENSIONS}).`,
        false,
      );
    }
    if (expectedDim === null) expectedDim = vec.length;
    else if (vec.length !== expectedDim) {
      return fail("Local embedder returned inconsistent vector dimensions.", false);
    }
    const nums = new Array<number>(vec.length);
    for (let j = 0; j < vec.length; j += 1) {
      const v = vec[j];
      if (typeof v !== "number" || !Number.isFinite(v)) {
        return fail("Local embedder produced a non-finite float value.", false);
      }
      nums[j] = v;
    }
    vectors.push(nums);
  }

  return {
    protocol: ASTRA_WASM_PROTOCOL_VERSION,
    kind: "host_embed_result",
    id,
    ok: true,
    dimensions: expectedDim ?? 0,
    vectors,
  };
}

async function defaultResolveHost(host: string): Promise<string[]> {
  if (isIP(host) !== 0) return [host];
  const entries = await lookup(host, { all: true, verbatim: true });
  return entries.map((e) => e.address);
}

/**
 * Evaluates and executes one host-mediated HTTP request for a WASM plugin.
 * Mirrors `PluginNetBroker` exactly: zero raw WASI sockets, strict allowlist,
 * SSRF/private-IP/link-local/metadata blocking, reserved Astra port blocking,
 * offline hold, DNS-pinned sockets, no unvalidated redirects, and byte caps.
 */

export async function executeMediatedWasmHttpImpl(
  req: HostHttpFrameRequest,
  policy: WasmHostHttpPolicy,
  state: { count: number },
  signal?: AbortSignal,
): Promise<HostHttpFrameResponse> {
  const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "req";
  const fail = (error: string, blocked = false): HostHttpFrameResponse => ({
    protocol: ASTRA_WASM_PROTOCOL_VERSION,
    kind: "host_http_result",
    id,
    ok: false,
    ...(blocked ? { blocked: true } : {}),
    error: withoutSecrets(error),
  });

  if (!policy.declaresNetwork) {
    policy.events.push({
      host: "denied",
      port: 0,
      allowed: false,
      reason: "Plugin did not declare network access.",
    });
    return fail("Plugin network access denied: this plugin did not declare network access.", true);
  }

  const maxRequests = policy.maxRequests ?? DEFAULT_HOST_HTTP_MAX_REQUESTS;
  if (state.count >= maxRequests) {
    return fail(`Plugin HTTP request limit reached (${maxRequests} requests per run).`, true);
  }
  state.count += 1;

  const method = String(req.method ?? "GET").trim().toUpperCase();
  if (!ALLOWED_HTTP_METHODS.has(method)) {
    return fail(`Unsupported HTTP method "${method}".`, true);
  }

  if (typeof req.url !== "string" || /[\r\n\0]/.test(req.url)) {
    return fail("HTTP URL contains illegal CR/LF/NUL control characters.", true);
  }

  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return fail("Invalid HTTP URL.", true);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return fail(`Unsupported URL scheme "${url.protocol}".`, true);
  }
  if (url.username || url.password) {
    return fail("Embedded URL credentials are not allowed.", true);
  }

  const host = normalizeNetHost(url.hostname);
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return fail("Invalid destination host or port.", true);
  }

  const matchedDeclared = policy.destinations.find(
    (d) =>
      d.port === port &&
      (d.host === host ||
        (d.host === "localhost" && host === "127.0.0.1") ||
        (d.host === "127.0.0.1" && host === "localhost")),
  );
  const allowViaWeb = !matchedDeclared && policy.allowPublicWeb && PLUGIN_NET_WEB_PORTS.includes(port);

  if (!matchedDeclared && !allowViaWeb) {
    const held = policy.holdRemote;
    if (
      held &&
      (isDeclaredPluginDestination(held.destinations, host, port) ||
        (held.publicWeb && PLUGIN_NET_WEB_PORTS.includes(port)))
    ) {
      policy.events.push({ host, port, allowed: false, reason: held.reason });
      return fail(`Plugin network access denied: ${host}:${port} waits. ${held.reason}`, true);
    }
    const reason = `${host}:${port} is not a destination this plugin declared.`;
    policy.events.push({ host, port, allowed: false, reason });
    return fail(`Plugin network access denied: ${reason}`, true);
  }

  const resolver = policy.resolveHost ?? defaultResolveHost;
  let addresses: string[];
  try {
    addresses = await resolver(host);
  } catch {
    const reason = `Could not resolve ${host}.`;
    policy.events.push({ host, port, allowed: false, reason });
    return fail(reason, true);
  }

  const decision = judgeResolvedPluginDestination({
    host,
    port,
    addresses,
    origin: matchedDeclared?.origin ?? "plugin",
    web: allowViaWeb,
    locality: matchedDeclared?.locality ?? classifyPluginNetLocality(host),
    reservedLoopbackPorts: policy.reservedLoopbackPorts,
  });

  if (!decision.ok) {
    policy.events.push({ host, port, allowed: false, reason: decision.reason });
    return fail(`Plugin network access denied: ${decision.reason}`, true);
  }

  policy.events.push({ host, port, allowed: true });

  const bodyBuf = typeof req.body === "string" ? Buffer.from(req.body, "utf8") : null;
  if (bodyBuf && bodyBuf.byteLength > DEFAULT_HOST_HTTP_MAX_REQUEST_BODY_BYTES) {
    return fail("Plugin HTTP request body exceeds 1 MiB limit.", true);
  }

  const safeHeaders: Record<string, string> = {};
  if (req.headers && typeof req.headers === "object") {
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v !== "string") {
        return fail(`Invalid HTTP header value for "${withoutSecrets(k.slice(0, 64))}".`, true);
      }
      if (!HTTP_HEADER_TOKEN_RE.test(k) || HTTP_HEADER_VALUE_FORBIDDEN_RE.test(v)) {
        return fail("Refused unsafe HTTP header name or CRLF/control characters in header.", true);
      }
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "connection" || lower === "transfer-encoding") continue;
      safeHeaders[k] = v;
    }
  }
  if (bodyBuf && !Object.keys(safeHeaders).some((k) => k.toLowerCase() === "content-length")) {
    safeHeaders["content-length"] = String(bodyBuf.byteLength);
  }

  const maxRespBytes = policy.maxResponseBytes ?? DEFAULT_HOST_HTTP_MAX_RESPONSE_BYTES;
  const reqTimeoutMs = Math.max(
    250,
    Math.min(DEFAULT_HOST_HTTP_TIMEOUT_MS, Math.trunc(req.timeoutMs ?? DEFAULT_HOST_HTTP_TIMEOUT_MS)),
  );
  const pinnedIp = decision.address;
  const pinnedFamily = isIP(pinnedIp) === 6 ? 6 : 4;
  const reqFn = url.protocol === "https:" ? httpsRequest : httpRequest;

  return new Promise<HostHttpFrameResponse>((resolveHttp) => {
    let settled = false;
    const done = (res: HostHttpFrameResponse): void => {
      if (settled) return;
      settled = true;
      resolveHttp(res);
    };

    let clientReq: ClientRequest;
    try {
      clientReq = reqFn(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port,
          path: `${url.pathname}${url.search}`,
          method,
          headers: safeHeaders,
          timeout: reqTimeoutMs,
          // Pin DNS resolution to the exact validated IP (eliminates DNS rebinding).
          lookup: ((_h: string, opts: unknown, cb?: unknown) => {
            const callback = (typeof opts === "function" ? opts : cb) as (
              err: NodeJS.ErrnoException | null,
              address: string | Array<{ address: string; family: number }>,
              family?: number,
            ) => void;
            const allRequested =
              typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all === true;
            if (allRequested) {
              callback(null, [{ address: pinnedIp, family: pinnedFamily }]);
            } else {
              callback(null, pinnedIp, pinnedFamily);
            }
          }) as never,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            total += chunk.byteLength;
            if (total > maxRespBytes) {
              res.destroy();
              done(fail(`Plugin HTTP response exceeded ${maxRespBytes} byte limit.`, true));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            const respHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === "string") respHeaders[k] = withoutSecrets(v);
              else if (Array.isArray(v)) respHeaders[k] = withoutSecrets(v.join(", "));
            }
            done({
              protocol: ASTRA_WASM_PROTOCOL_VERSION,
              kind: "host_http_result",
              id,
              ok: true,
              status: res.statusCode ?? 0,
              headers: respHeaders,
              body: withoutSecrets(Buffer.concat(chunks).toString("utf8")),
            });
          });
          res.on("error", (err) => done(fail(err.message)));
        },
      );
    } catch (err) {
      done(fail(err instanceof Error ? err.message : String(err), true));
      return;
    }

    const onAbort = (): void => {
      clientReq.destroy(new Error("aborted"));
      done(fail("HTTP request cancelled."));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      clientReq.once("close", () => signal.removeEventListener("abort", onAbort));
    }
    clientReq.on("timeout", () => {
      clientReq.destroy(new Error("timeout"));
      done(fail(`HTTP request timed out after ${reqTimeoutMs}ms.`));
    });
    clientReq.on("error", (err) => done(fail(err.message)));
    if (bodyBuf) clientReq.write(bodyBuf);
    clientReq.end();
  });
}
