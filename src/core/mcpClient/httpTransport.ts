import { MCP_ELICITATION_METHOD } from "../mcpElicitation.ts";
import {
  DEFAULT_TIMEOUT_MS,
  MAX_HTTP_RESPONSE_BYTES,
  MCP_PROTOCOL_VERSION,
  mcpRequestCancelledError,
  SAFE_SESSION_ID_RE,
} from "./constants.ts";
import {
  extractBearerToken,
  hasStaticSessionIdHeader,
  isDeprecatedSamplingMethod,
  isRemoteHttpMcpUrl,
  validateMcpHttpUrl as validateMcpHttpUrlImpl,
  validateMcpOAuthMetadata,
} from "./launcherAndOAuth.ts";
import type { McpServerConfig } from "./schemasAndPolicy.ts";
import type {
  McpRequestOptions,
  McpServerNotification,
  McpServerRequest,
  McpTransport,
  RejectedServerRequest,
} from "./types.ts";

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const lenHeader = response.headers.get("content-length");
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`MCP HTTP response declared ${declared} bytes (exceeds ${maxBytes} byte limit).`);
    }
  }
  const reader = response.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder("utf-8");
    const chunks: string[] = [];
    let total = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        const val = next.value;
        if (val) {
          total += val.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`MCP HTTP response exceeded ${maxBytes} byte limit.`);
          }
          chunks.push(decoder.decode(val, { stream: true }));
        }
      }
      chunks.push(decoder.decode());
      return chunks.join("");
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    }
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`MCP HTTP response exceeded ${maxBytes} byte limit.`);
  }
  return text;
}

/** Streamable HTTP + SSE MCP transport (`application/json` and `text/event-stream`). */
export class HttpMcpTransportImpl implements McpTransport {
  private readonly cfg: McpServerConfig;
  private readonly endpointUrl: URL;
  private readonly fetchImpl: typeof fetch;
  /**
   * Opaque server-issued transport session routing token ONLY (`Mcp-Session-Id`).
   * Per MCP 2026-07-28 / OWASP MCP07, this value is NEVER treated as caller identity
   * or authorization material.
   */
  private transportSessionToken: string | null = null;
  private lastInitializeParams: Record<string, unknown> | null = null;
  private nextId = 1;
  private rejectedRequestListener: ((event: RejectedServerRequest) => void) | null = null;
  private notificationListener: ((notification: McpServerNotification) => void) | null = null;
  private serverRequestHandler: ((request: McpServerRequest) => Promise<unknown>) | null = null;

  constructor(cfg: McpServerConfig, fetchImpl: typeof fetch = fetch) {
    this.cfg = cfg;
    const validated = validateMcpHttpUrlImpl(cfg.url ?? "");
    if (!validated.ok) throw new Error(validated.reason);
    if (hasStaticSessionIdHeader(cfg.headers)) {
      throw new Error(
        'Refused static "Mcp-Session-Id" header: never use Mcp-Session-Id as caller identity (MCP 2026-07-28).',
      );
    }
    if (cfg.oauth) {
      const oauthCheck = validateMcpOAuthMetadata(cfg.url ?? "", cfg.oauth, {
        bearerToken: extractBearerToken(cfg.headers),
      });
      if (!oauthCheck.ok) {
        throw new Error(`Invalid MCP OAuth 2.1 metadata: ${oauthCheck.violations.join("; ")}`);
      }
    } else if (isRemoteHttpMcpUrl(cfg.url ?? "") && cfg.requireOAuth !== false) {
      throw new Error(
        "Remote HTTP MCP endpoints require OAuth 2.1 + PKCE + RFC 8707 resource metadata (MCP07).",
      );
    }
    this.endpointUrl = validated.url;
    this.fetchImpl = fetchImpl;
  }

  onRejectedServerRequest(listener: (event: RejectedServerRequest) => void): void {
    this.rejectedRequestListener = listener;
  }

  onNotification(listener: (notification: McpServerNotification) => void): void {
    this.notificationListener = listener;
  }

  onServerRequest(handler: ((request: McpServerRequest) => Promise<unknown>) | null): void {
    this.serverRequestHandler = handler;
  }

  async connect(): Promise<void> {
    // Streamable HTTP is stateless until `initialize` negotiates an optional opaque `Mcp-Session-Id`.
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    for (const [key, value] of Object.entries(this.cfg.headers ?? {})) {
      // Never allow static config headers to spoof `Mcp-Session-Id` as caller identity.
      if (key.toLowerCase() === "mcp-session-id") continue;
      headers[key] = value;
    }
    if (this.transportSessionToken) headers["mcp-session-id"] = this.transportSessionToken;
    return headers;
  }

  private recordTransportSessionHeader(rawHeader: string | null): void {
    if (!rawHeader) return;
    const trimmed = rawHeader.trim();
    if (!SAFE_SESSION_ID_RE.test(trimmed)) return;
    this.transportSessionToken = trimmed;
  }

  private async dispatchSseEventBlock(
    block: string,
    expectedId?: number,
  ): Promise<{ matched: boolean; value?: unknown }> {
    const dataLines = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    if (dataLines.length === 0) return { matched: false };
    const raw = dataLines.join("\n");
    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(raw) as unknown;
      if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return { matched: false };
      parsed = obj as Record<string, unknown>;
    } catch {
      return { matched: false };
    }
    if (typeof parsed["method"] === "string" && isDeprecatedSamplingMethod(parsed["method"])) {
      const reason = `Rejected deprecated MCP Sampling request "${parsed["method"]}" over SSE (MCP 2026-07-28).`;
      const rawId = parsed["id"];
      this.rejectedRequestListener?.({
        method: parsed["method"],
        id: typeof rawId === "number" || typeof rawId === "string" ? rawId : "sse",
        reason,
      });
      throw new Error(reason);
    }
    if (
      typeof parsed["method"] === "string" &&
      parsed["method"] === MCP_ELICITATION_METHOD &&
      (typeof parsed["id"] === "number" || typeof parsed["id"] === "string")
    ) {
      const reqId = parsed["id"];
      if (!this.serverRequestHandler) {
        const reason = `Rejected server-initiated "${MCP_ELICITATION_METHOD}" over SSE: no elicitation handler configured.`;
        this.rejectedRequestListener?.({ method: MCP_ELICITATION_METHOD, id: reqId, reason });
        throw new Error(reason);
      }
      const rawParams = parsed["params"];
      const params =
        typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams)
          ? (rawParams as Record<string, unknown>)
          : undefined;
      const reply = await this.serverRequestHandler({
        id: reqId,
        method: MCP_ELICITATION_METHOD,
        ...(params ? { params } : {}),
      });
      await this.fetchImpl(this.endpointUrl.toString(), {
        method: "POST",
        redirect: "error",
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id: reqId, result: reply }),
      }).catch(() => undefined);
      return { matched: false };
    }
    if (
      typeof parsed["method"] === "string" &&
      (typeof parsed["id"] === "number" || typeof parsed["id"] === "string")
    ) {
      const reqId = parsed["id"];
      if (this.serverRequestHandler) {
        const rawParams = parsed["params"];
        const params =
          typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams)
            ? (rawParams as Record<string, unknown>)
            : undefined;
        try {
          const reply = await this.serverRequestHandler({
            id: reqId,
            method: parsed["method"],
            ...(params ? { params } : {}),
          });
          await this.fetchImpl(this.endpointUrl.toString(), {
            method: "POST",
            redirect: "error",
            headers: this.buildHeaders(),
            body: JSON.stringify({ jsonrpc: "2.0", id: reqId, result: reply }),
          }).catch(() => undefined);
          return { matched: false };
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          this.rejectedRequestListener?.({ method: parsed["method"], id: reqId, reason });
          await this.fetchImpl(this.endpointUrl.toString(), {
            method: "POST",
            redirect: "error",
            headers: this.buildHeaders(),
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: reqId,
              error: { code: -32601, message: reason },
            }),
          }).catch(() => undefined);
          return { matched: false };
        }
      }
      const reason = `Unsupported server-initiated MCP request "${parsed["method"]}" rejected by client security policy.`;
      this.rejectedRequestListener?.({ method: parsed["method"], id: reqId, reason });
      await this.fetchImpl(this.endpointUrl.toString(), {
        method: "POST",
        redirect: "error",
        headers: this.buildHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: reqId,
          error: { code: -32601, message: reason },
        }),
      }).catch(() => undefined);
      return { matched: false };
    }
    if (typeof parsed["method"] === "string" && parsed["id"] === undefined) {
      const rawParams = parsed["params"];
      this.notificationListener?.({
        method: parsed["method"],
        ...(typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams)
          ? { params: rawParams as Record<string, unknown> }
          : {}),
      });
      return { matched: false };
    }
    if (expectedId !== undefined && parsed["id"] !== expectedId) return { matched: false };
    if (parsed["error"] && typeof parsed["error"] === "object") {
      throw new Error(String((parsed["error"] as Record<string, unknown>)["message"] ?? "MCP SSE error"));
    }
    return { matched: true, value: parsed["result"] };
  }

  private async readStreamingSse(
    response: Response,
    expectedId?: number,
  ): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader) {
      const text = await readBoundedResponseText(response, MAX_HTTP_RESPONSE_BYTES);
      return this.parseSseOrJson("text/event-stream", text, expectedId);
    }
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let totalBytes = 0;
    let lastResult: unknown = undefined;
    let sawMatch = false;
    const findSeparator = (text: string): { idx: number; len: number } | null => {
      const lf = text.indexOf("\n\n");
      const crlf = text.indexOf("\r\n\r\n");
      if (lf < 0 && crlf < 0) return null;
      if (lf >= 0 && (crlf < 0 || lf < crlf)) return { idx: lf, len: 2 };
      return { idx: crlf, len: 4 };
    };
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        const val = next.value;
        if (!val) continue;
        totalBytes += val.byteLength;
        if (totalBytes > MAX_HTTP_RESPONSE_BYTES) {
          throw new Error(`MCP HTTP response exceeded ${MAX_HTTP_RESPONSE_BYTES} byte limit.`);
        }
        buffer += decoder.decode(val, { stream: true });
        let sep = findSeparator(buffer);
        while (sep) {
          const block = buffer.slice(0, sep.idx);
          buffer = buffer.slice(sep.idx + sep.len);
          const handled = await this.dispatchSseEventBlock(block, expectedId);
          if (handled.matched) {
            sawMatch = true;
            lastResult = handled.value;
            if (expectedId !== undefined) return lastResult;
          }
          sep = findSeparator(buffer);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const handled = await this.dispatchSseEventBlock(buffer, expectedId);
        if (handled.matched) {
          sawMatch = true;
          lastResult = handled.value;
        }
      }
      if (sawMatch) return lastResult;
      throw new Error("MCP SSE stream ended without a matching JSON-RPC result.");
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  private async reinitializeSession(parentSignal: AbortSignal): Promise<void> {
    const initId = this.nextId;
    this.nextId += 1;
    const initParams = this.lastInitializeParams ?? {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        roots: { listChanged: false },
        ...(this.serverRequestHandler ? { elicitation: { form: {}, url: {} } } : {}),
      },
      clientInfo: { name: "astra-navi-desktop", version: "1.0.0" },
    };
    const response = await this.fetchImpl(this.endpointUrl.toString(), {
      method: "POST",
      redirect: "error",
      headers: this.buildHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        method: "initialize",
        params: initParams,
      }),
      signal: parentSignal,
    });
    this.recordTransportSessionHeader(response.headers.get("mcp-session-id"));
    if (!response.ok) {
      throw new Error(`MCP session re-initialize failed with HTTP ${response.status} from ${this.endpointUrl.origin}`);
    }
    const ctype = (response.headers.get("content-type") ?? "application/json").toLowerCase();
    if (ctype.includes("text/event-stream")) {
      await this.readStreamingSse(response, initId);
    } else {
      const text = await readBoundedResponseText(response, MAX_HTTP_RESPONSE_BYTES);
      await this.parseSseOrJson(ctype, text, initId);
    }
    await this.notify("notifications/initialized", {});
  }

  private async parseSseOrJson(
    contentType: string,
    bodyText: string,
    expectedId?: number,
  ): Promise<unknown> {
    if (contentType.includes("text/event-stream")) {
      const events = bodyText.split(/\r?\n\r?\n/);
      let lastResult: unknown = undefined;
      let sawMatch = false;
      for (const block of events) {
        const handled = await this.dispatchSseEventBlock(block, expectedId);
        if (handled.matched) {
          sawMatch = true;
          lastResult = handled.value;
          if (expectedId !== undefined) return lastResult;
        }
      }
      if (sawMatch) return lastResult;
      throw new Error("MCP SSE stream ended without a matching JSON-RPC result.");
    }

    const rawParsed = JSON.parse(bodyText) as unknown;
    if (typeof rawParsed !== "object" || rawParsed === null || Array.isArray(rawParsed)) {
      throw new Error("MCP HTTP payload must be a JSON object.");
    }
    const parsed = rawParsed as Record<string, unknown>;
    if (typeof parsed["method"] === "string" && isDeprecatedSamplingMethod(parsed["method"])) {
      const reason = `Rejected deprecated MCP Sampling request "${parsed["method"]}" over HTTP (MCP 2026-07-28).`;
      const rawId = parsed["id"];
      this.rejectedRequestListener?.({
        method: parsed["method"],
        id: typeof rawId === "number" || typeof rawId === "string" ? rawId : "http",
        reason,
      });
      throw new Error(reason);
    }
    if (expectedId !== undefined && parsed["id"] !== expectedId) {
      throw new Error(`MCP JSON-RPC id mismatch: expected ${expectedId}, got ${String(parsed["id"])}.`);
    }
    if (parsed["error"] && typeof parsed["error"] === "object") {
      throw new Error(String((parsed["error"] as Record<string, unknown>)["message"] ?? "MCP HTTP error"));
    }
    return parsed["result"];
  }

  async request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options: McpRequestOptions = {},
  ): Promise<T> {
    if (isDeprecatedSamplingMethod(method)) {
      throw new Error(`Deprecated MCP Sampling method "${method}" is disabled (MCP 2026-07-28).`);
    }
    const { signal } = options;
    if (signal?.aborted) throw mcpRequestCancelledError(method, signal);
    if (method === "initialize" && params) {
      this.lastInitializeParams = { ...params };
    }
    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs = this.cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // Given up by the caller: the HTTP request is aborted, and the server told it need not finish.
    const onAbort = (): void => {
      controller.abort();
      const raw: unknown = signal?.reason;
      void this.notify("notifications/cancelled", {
        requestId: id,
        reason: raw instanceof Error ? raw.message : "The caller stopped.",
      }).catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const sendOnce = (): Promise<Response> =>
        this.fetchImpl(this.endpointUrl.toString(), {
          method: "POST",
          redirect: "error",
          headers: this.buildHeaders(),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          }),
          signal: controller.signal,
        });
      const hadSession = Boolean(this.transportSessionToken);
      let response = await sendOnce();
      if (response.status === 404 && hadSession && method !== "initialize") {
        await response.body?.cancel().catch(() => undefined);
        this.transportSessionToken = null;
        await this.reinitializeSession(controller.signal);
        response = await sendOnce();
      }
      this.recordTransportSessionHeader(response.headers.get("mcp-session-id"));
      if (!response.ok) {
        throw new Error(`MCP HTTP ${response.status} from ${this.endpointUrl.origin}`);
      }
      const ctype = (response.headers.get("content-type") ?? "application/json").toLowerCase();
      if (ctype.includes("text/event-stream")) {
        return (await this.readStreamingSse(response, id)) as T;
      }
      const text = await readBoundedResponseText(response, MAX_HTTP_RESPONSE_BYTES);
      return (await this.parseSseOrJson(ctype, text, id)) as T;
    } catch (error) {
      if (signal?.aborted) throw mcpRequestCancelledError(method, signal);
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      await this.fetchImpl(this.endpointUrl.toString(), {
        method: "POST",
        redirect: "error",
        headers: this.buildHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    this.transportSessionToken = null;
  }
}
