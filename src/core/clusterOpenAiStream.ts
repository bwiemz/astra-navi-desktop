import { randomUUID } from "node:crypto";
import { isContextOverflowText } from "./contextFit.ts";
import {
  connectPinnedPqcMtlsSocket,
  HomeClusterFabricError,
  type HomeClusterMtlsCredentials,
} from "./homeClusterFabric.ts";
import { StreamingThinkStripper } from "./openaiBackend.ts";
import {
  ClusterAdapterError,
  type ClusterAdapterRejectionCode,
  type ClusterStreamHooks,
  type ClusterStreamResult,
} from "./primaClusterAdapter.ts";

/**
 * Real OpenAI-Compatible `/v1/chat/completions` & `/v1/models` Client over
 * Pre-Transmit DER SHA-256 Pinned TLS 1.3 `X25519MLKEM768` (`src/core/clusterOpenAiStream.ts`).
 *
 * Streams real SSE `data: {...}` `choices[0].delta.content` tokens and complete validated
 * `tool_calls` directly from a configured LAN cluster peer (`llama-server`, `mlx-distributed-byo`,
 * or `exo-external-byo`). Partial frames and incomplete tool-call fragments are NEVER emitted
 * on mid-stream TCP `RST` / close, guaranteeing `0` corrupted tool calls across failover.
 */

const TOOL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,127}$/;

export const DEFAULT_CLUSTER_IDLE_TIMEOUT_MS = 15_000;
export const DEFAULT_CLUSTER_FIRST_TOKEN_TIMEOUT_MS = 90_000;

export interface OpenAiPinnedPqcPeerTarget {
  readonly id: string;
  readonly host: string;
  readonly port: number;
  readonly certPinSha256: string;
  readonly apiKey?: string;
  readonly credentials?: HomeClusterMtlsCredentials;
  readonly pathPrefix?: string;
}

export interface OpenAiPinnedPqcChatMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string | null;
  readonly tool_call_id?: string;
}

export interface OpenAiPinnedPqcChatRequest {
  readonly model: string;
  readonly messages: readonly OpenAiPinnedPqcChatMessage[];
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly tools?: readonly Record<string, unknown>[];
  /** Sends `chat_template_kwargs: { enable_thinking: false }` with 400/422 retry fallback. */
  readonly disableThinking?: boolean;
}

export interface OpenAiPinnedPqcProbeResult {
  readonly ok: boolean;
  readonly statusLine: string;
  readonly models: readonly string[];
  readonly negotiatedGroup: string | null;
  readonly tlsProtocol: string | null;
  readonly latencyMs: number;
  readonly reason: string;
}

function stripTrailingSlashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;
  return raw.slice(0, end);
}

function toStreamError(err: unknown, fallback: ClusterAdapterRejectionCode): ClusterAdapterError {
  if (err instanceof ClusterAdapterError) return err;
  if (err instanceof HomeClusterFabricError) {
    return new ClusterAdapterError(err.code, err.message, err.applicationBytesWritten);
  }
  return new ClusterAdapterError(fallback, err instanceof Error ? err.message : String(err));
}

function decodeHttpChunkedStream(): { push(chunk: Buffer): { data: Buffer; done: boolean } } {
  let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let done = false;
  return {
    push(chunk: Buffer): { data: Buffer; done: boolean } {
      if (done) return { data: Buffer.alloc(0), done: true };
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      const out: Buffer[] = [];
      for (;;) {
        const crlf = buf.indexOf("\r\n");
        if (crlf === -1) break;
        const sizeHex = buf.subarray(0, crlf).toString("latin1").split(";")[0]?.trim() ?? "";
        const size = Number.parseInt(sizeHex, 16);
        if (!Number.isFinite(size) || size < 0) {
          throw new ClusterAdapterError("PEER_PROTOCOL_ERROR", "Malformed chunked HTTP stream from cluster peer.");
        }
        if (size === 0) {
          done = true;
          break;
        }
        if (buf.length < crlf + 2 + size + 2) break;
        out.push(buf.subarray(crlf + 2, crlf + 2 + size));
        buf = buf.subarray(crlf + 2 + size + 2);
      }
      return { data: out.length === 1 ? (out[0] as Buffer) : Buffer.concat(out), done };
    },
  };
}

/**
 * Probes an OpenAI-compatible LAN cluster peer (`GET /v1/models`) strictly over
 * pre-transmit DER SHA-256 pinned TLS 1.3 `X25519MLKEM768` (`0` HTTP bytes on pin/PQC mismatch).
 */
export async function probeOpenAiPinnedPqcPeer(
  peer: OpenAiPinnedPqcPeerTarget,
  timeoutMs = 3_000,
): Promise<OpenAiPinnedPqcProbeResult> {
  const startedAt = performance.now();
  try {
    const handle = await connectPinnedPqcMtlsSocket({
      host: peer.host,
      port: peer.port,
      profile: "prima_cpp_lan",
      expectedServerCertSha256: peer.certPinSha256,
      ...(peer.credentials ? { credentials: peer.credentials } : { allowWithoutClientCert: true }),
      timeoutMs,
      peerId: peer.id,
    });
    const hostHeader = peer.host.includes(":") ? `[${peer.host}]:${peer.port}` : `${peer.host}:${peer.port}`;
    const prefix = stripTrailingSlashes(peer.pathPrefix ?? "/v1");
    const authHeader = peer.apiKey ? `Authorization: Bearer ${peer.apiKey}\r\n` : "";
    const raw = await new Promise<Buffer>((resolve) => {
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        handle.socket.destroy();
        resolve(Buffer.concat(chunks));
      }, timeoutMs);
      timer.unref?.();
      handle.socket.on("data", (c: Buffer) => chunks.push(c));
      handle.socket.on("close", () => {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks));
      });
      handle.socket.on("error", () => {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks));
      });
      handle.socket.write(
        `GET ${prefix}/models HTTP/1.1\r\nHost: ${hostHeader}\r\n${authHeader}Accept: application/json\r\nConnection: close\r\n\r\n`,
      );
    });
    const sep = raw.indexOf("\r\n\r\n");
    const head = (sep >= 0 ? raw.subarray(0, sep) : raw).toString("latin1");
    const statusLine = head.split("\r\n")[0] ?? "";
    const ok = /^HTTP\/1\.[01] 2\d\d/.test(statusLine);
    const models: string[] = [];
    if (ok && sep >= 0) {
      let bodyBuf = raw.subarray(sep + 4);
      if (/transfer-encoding:\s*chunked/i.test(head)) {
        try {
          bodyBuf = decodeHttpChunkedStream().push(bodyBuf).data;
        } catch {
          // best-effort parse
        }
      }
      try {
        const parsed = JSON.parse(bodyBuf.toString("utf8")) as { data?: { id?: string }[] };
        if (Array.isArray(parsed.data)) {
          for (const item of parsed.data) {
            if (typeof item?.id === "string" && item.id.trim()) models.push(item.id.trim());
          }
        }
      } catch {
        // non-JSON 200 OK still counts as reachable
      }
    }
    return {
      ok,
      statusLine,
      models,
      negotiatedGroup: handle.handshake.groupName,
      tlsProtocol: handle.handshake.protocol,
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
      reason: ok ? `Healthy (${statusLine})` : `Peer returned "${statusLine || "empty response"}"`,
    };
  } catch (err) {
    const e = toStreamError(err, "PEER_SOCKET_DROPPED");
    return {
      ok: false,
      statusLine: "",
      models: [],
      negotiatedGroup: null,
      tlsProtocol: null,
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
      reason: `${e.code}: ${e.message}`,
    };
  }
}

/**
 * Streams real OpenAI-compatible `POST /v1/chat/completions` SSE tokens and tool calls over
 * pre-transmit DER SHA-256 pinned TLS 1.3 `X25519MLKEM768`.
 */
export async function streamOpenAiChatViaPinnedPqcTls(
  peer: OpenAiPinnedPqcPeerTarget,
  request: OpenAiPinnedPqcChatRequest,
  hooks: ClusterStreamHooks,
  options?: { readonly connectTimeoutMs?: number },
): Promise<ClusterStreamResult> {
  const attempt = async (includeDisableThinking: boolean): Promise<ClusterStreamResult> => {
    const handle = await connectPinnedPqcMtlsSocket({
      host: peer.host,
      port: peer.port,
      profile: "prima_cpp_lan",
      expectedServerCertSha256: peer.certPinSha256,
      ...(peer.credentials ? { credentials: peer.credentials } : { allowWithoutClientCert: true }),
      timeoutMs: options?.connectTimeoutMs ?? 4_000,
      peerId: peer.id,
      isAborted: () => hooks.signal?.aborted === true,
    });
    const sock = handle.socket;
    const idleMs = Math.max(250, Math.trunc(hooks.idleTimeoutMs ?? DEFAULT_CLUSTER_IDLE_TIMEOUT_MS));
    const firstTokenMs =
      hooks.firstTokenTimeoutMs !== undefined
        ? Math.max(250, Math.trunc(hooks.firstTokenTimeoutMs))
        : hooks.idleTimeoutMs !== undefined
          ? Math.max(idleMs, Math.min(DEFAULT_CLUSTER_FIRST_TOKEN_TIMEOUT_MS, idleMs * 6))
          : DEFAULT_CLUSTER_FIRST_TOKEN_TIMEOUT_MS;
    const prefix = stripTrailingSlashes(peer.pathPrefix ?? "/v1");
    const payloadObj: Record<string, unknown> = {
      model: request.model,
      messages: request.messages,
      stream: true,
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.tools && request.tools.length > 0 ? { tools: request.tools } : {}),
      ...(includeDisableThinking ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    };
    const bodyBuf = Buffer.from(JSON.stringify(payloadObj), "utf8");
    const hostHeader = peer.host.includes(":") ? `[${peer.host}]:${peer.port}` : `${peer.host}:${peer.port}`;
    const authHeader = peer.apiKey ? `Authorization: Bearer ${peer.apiKey}\r\n` : "";
    const reqHead =
      `POST ${prefix}/chat/completions HTTP/1.1\r\n` +
      `Host: ${hostHeader}\r\n` +
      `${authHeader}` +
      `Content-Type: application/json\r\n` +
      `Accept: text/event-stream, application/json\r\n` +
      `Content-Length: ${bodyBuf.length}\r\n` +
      `Connection: close\r\n\r\n`;

    return new Promise<ClusterStreamResult>((resolve, reject) => {
      let settled = false;
      let tokens = 0;
      let headersParsed = false;
      let httpStatus = 0;
      let isChunked = false;
      let isSse = false;
      let sawDone = false;
      let lastFinishReason: string | null = null;
      let headBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let sseLineBuf = "";
      let jsonBodyBuf = "";
      let receivedFirstToken = false;
      let idle: NodeJS.Timeout | undefined;
      const chunkDecoder = decodeHttpChunkedStream();
      const thinkStripper = new StreamingThinkStripper();
      const toolAccum = new Map<number, { id: string; name: string; argsRaw: string }>();

      const flushCompleteTools = (): void => {
        for (const [, entry] of [...toolAccum.entries()].sort((a, b) => a[0] - b[0])) {
          if (!TOOL_NAME_RE.test(entry.name)) continue;
          let parsedArgs: unknown;
          try {
            parsedArgs = entry.argsRaw.trim() ? JSON.parse(entry.argsRaw) : {};
          } catch {
            continue;
          }
          if (!parsedArgs || typeof parsedArgs !== "object" || Array.isArray(parsedArgs)) continue;
          hooks.onToolCall?.({
            callId: entry.id || randomUUID(),
            toolName: entry.name,
            args: parsedArgs as Record<string, unknown>,
          });
        }
        toolAccum.clear();
      };

      const finish = (err: Error | null): void => {
        if (settled) return;
        settled = true;
        if (idle) clearTimeout(idle);
        hooks.signal?.removeEventListener("abort", onAbort);
        if (err) {
          sock.destroy();
          reject(err);
        } else {
          const tail = thinkStripper.flush();
          if (tail) {
            hooks.onToken(tail, tokens);
            tokens += 1;
          }
          sock.end();
          resolve({
            tokens,
            serverCertSha256: handle.serverCertSha256,
            negotiatedGroup: handle.handshake.groupName,
            ...(lastFinishReason ? { finishReason: lastFinishReason } : {}),
          });
        }
      };

      const armTimer = (): void => {
        if (idle) clearTimeout(idle);
        const timeoutMs = receivedFirstToken ? idleMs : firstTokenMs;
        idle = setTimeout(
          () =>
            finish(
              new ClusterAdapterError(
                "PEER_TIMEOUT",
                receivedFirstToken
                  ? `Cluster peer "${peer.id}" stalled > ${idleMs} ms.`
                  : `Cluster peer "${peer.id}" did not emit a first token within ${firstTokenMs} ms.`,
              ),
            ),
          timeoutMs,
        );
        idle.unref?.();
      };

      const markFirstToken = (): void => {
        if (!receivedFirstToken) {
          receivedFirstToken = true;
        }
        armTimer();
      };

      const onAbort = (): void =>
        finish(new ClusterAdapterError("FABRIC_LOCKED", "Cluster SSE stream aborted by controller."));
      hooks.signal?.addEventListener("abort", onAbort, { once: true });

      const handleSsePayload = (dataStr: string): void => {
        const trimmed = dataStr.trim();
        if (!trimmed) return;
        if (trimmed === "[DONE]") {
          flushCompleteTools();
          sawDone = true;
          finish(null);
          return;
        }
        let chunkObj: Record<string, unknown>;
        try {
          chunkObj = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        const choices = Array.isArray(chunkObj["choices"]) ? (chunkObj["choices"] as Record<string, unknown>[]) : [];
        const first = choices[0];
        if (!first) return;
        const delta =
          first["delta"] && typeof first["delta"] === "object"
            ? (first["delta"] as Record<string, unknown>)
            : null;
        if (delta && typeof delta["content"] === "string" && delta["content"].length > 0) {
          sawDone = false;
          markFirstToken();
          const visible = thinkStripper.push(delta["content"]);
          if (visible.length > 0) {
            hooks.onToken(visible, tokens);
            tokens += 1;
          }
        }
        if (delta && typeof delta["reasoning_content"] === "string" && delta["reasoning_content"].length > 0) {
          markFirstToken();
        }
        if (delta && Array.isArray(delta["tool_calls"])) {
          sawDone = false;
          markFirstToken();
          for (const rawTc of delta["tool_calls"] as Record<string, unknown>[]) {
            const idx = typeof rawTc["index"] === "number" ? rawTc["index"] : 0;
            const prev = toolAccum.get(idx) ?? { id: "", name: "", argsRaw: "" };
            if (typeof rawTc["id"] === "string" && rawTc["id"]) prev.id = rawTc["id"];
            const fn =
              rawTc["function"] && typeof rawTc["function"] === "object"
                ? (rawTc["function"] as Record<string, unknown>)
                : null;
            if (fn && typeof fn["name"] === "string" && fn["name"]) prev.name += fn["name"];
            if (fn && typeof fn["arguments"] === "string") prev.argsRaw += fn["arguments"];
            toolAccum.set(idx, prev);
          }
        }
        const finishReason = first["finish_reason"];
        if (typeof finishReason === "string" && finishReason.length > 0) {
          lastFinishReason = finishReason;
        }
        if (finishReason === "tool_calls") {
          flushCompleteTools();
        }
        if (finishReason === "stop" || finishReason === "length" || finishReason === "content_filter") {
          sawDone = toolAccum.size === 0;
        }
      };

      const consumeBody = (bodyChunk: Buffer): void => {
        if (bodyChunk.length === 0) return;
        if (httpStatus < 200 || httpStatus >= 300 || !isSse) {
          jsonBodyBuf += bodyChunk.toString("utf8");
          return;
        }
        sseLineBuf += bodyChunk.toString("utf8");
        for (;;) {
          const nl = sseLineBuf.indexOf("\n");
          if (nl === -1) break;
          const line = sseLineBuf.slice(0, nl).replace(/\r$/, "");
          sseLineBuf = sseLineBuf.slice(nl + 1);
          if (line.startsWith("data:")) {
            handleSsePayload(line.slice(5));
            if (settled) return;
          }
        }
      };

      sock.on("data", (chunk: Buffer) => {
        if (settled) return;
        try {
          if (receivedFirstToken) armTimer();
          let bodyData: Buffer | null;
          if (!headersParsed) {
            headBuf = headBuf.length === 0 ? chunk : Buffer.concat([headBuf, chunk]);
            const sep = headBuf.indexOf("\r\n\r\n");
            if (sep === -1) {
              if (headBuf.length > 32 * 1024) {
                finish(new ClusterAdapterError("PEER_PROTOCOL_ERROR", "Cluster peer HTTP headers exceeded 32 KiB."));
              }
              return;
            }
            headersParsed = true;
            const headerText = headBuf.subarray(0, sep).toString("latin1");
            const statusLine = headerText.split("\r\n")[0] ?? "";
            const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(statusLine);
            httpStatus = m ? Number.parseInt(m[1] ?? "0", 10) : 0;
            isChunked = /transfer-encoding:\s*chunked/i.test(headerText);
            isSse = /content-type:\s*text\/event-stream/i.test(headerText);
            bodyData = headBuf.subarray(sep + 4);
            headBuf = Buffer.alloc(0);
          } else {
            bodyData = chunk;
          }
          if (bodyData && bodyData.length > 0) {
            if (!isSse && httpStatus >= 200 && httpStatus < 300) {
              markFirstToken();
            }
            if (isChunked) {
              const dec = chunkDecoder.push(bodyData);
              consumeBody(dec.data);
              if (!settled && dec.done && (sawDone || !isSse)) {
                if (!isSse && httpStatus >= 200 && httpStatus < 300) {
                  try {
                    const parsed = JSON.parse(jsonBodyBuf) as {
                      choices?: { finish_reason?: string | null; message?: { content?: string } }[];
                    };
                    const content = parsed.choices?.[0]?.message?.content;
                    if (typeof parsed.choices?.[0]?.finish_reason === "string") {
                      lastFinishReason = parsed.choices[0].finish_reason;
                    }
                    if (typeof content === "string" && content) {
                      const clean = thinkStripper.push(content);
                      if (clean) {
                        hooks.onToken(clean, tokens);
                        tokens += 1;
                      }
                    }
                    sawDone = true;
                  } catch {
                    // fall through to error
                  }
                }
                if (sawDone) finish(null);
              }
            } else {
              consumeBody(bodyData);
            }
          }
        } catch (err) {
          finish(toStreamError(err, "PEER_PROTOCOL_ERROR"));
        }
      });

      sock.on("end", () => {
        if (settled) return;
        try {
          if (!headersParsed) {
            finish(new ClusterAdapterError("PEER_SOCKET_DROPPED", `Cluster peer "${peer.id}" closed before HTTP headers.`));
            return;
          }
          if (httpStatus < 200 || httpStatus >= 300) {
            const responseBody = jsonBodyBuf.slice(0, 600);
            const contextLengthExceeded =
              (httpStatus === 400 || httpStatus === 413 || httpStatus === 422) &&
              isContextOverflowText(responseBody);
            const err = Object.assign(
              new ClusterAdapterError(
                "PEER_PROTOCOL_ERROR",
                `Cluster peer "${peer.id}" returned HTTP ${httpStatus}: ${jsonBodyBuf.slice(0, 240)}`,
              ),
              { httpStatus, responseBody, contextLengthExceeded },
            );
            finish(err);
            return;
          }
          if (!isSse && jsonBodyBuf.trim()) {
            try {
              const parsed = JSON.parse(jsonBodyBuf) as {
                choices?: { finish_reason?: string | null; message?: { content?: string } }[];
              };
              const content = parsed.choices?.[0]?.message?.content;
              if (typeof parsed.choices?.[0]?.finish_reason === "string") {
                lastFinishReason = parsed.choices[0].finish_reason;
              }
              if (typeof content === "string" && content) {
                const clean = thinkStripper.push(content);
                if (clean) {
                  hooks.onToken(clean, tokens);
                  tokens += 1;
                }
              }
              finish(null);
              return;
            } catch {
              finish(new ClusterAdapterError("PEER_PROTOCOL_ERROR", `Malformed JSON from cluster peer "${peer.id}".`));
              return;
            }
          }
          if (sawDone) {
            flushCompleteTools();
            finish(null);
          } else {
            finish(
              new ClusterAdapterError(
                "PEER_SOCKET_DROPPED",
                `Cluster peer "${peer.id}" closed SSE stream mid-generation before [DONE].`,
              ),
            );
          }
        } catch (err) {
          finish(toStreamError(err, "PEER_PROTOCOL_ERROR"));
        }
      });

      sock.on("error", (err) =>
        finish(new ClusterAdapterError("PEER_SOCKET_DROPPED", `Cluster peer "${peer.id}" socket error: ${err.message}`)),
      );
      sock.on("close", () => {
        if (!settled) {
          finish(
            new ClusterAdapterError(
              "PEER_SOCKET_DROPPED",
              `Cluster peer "${peer.id}" dropped mid-generation (TCP close/RST).`,
            ),
          );
        }
      });

      armTimer();
      sock.write(Buffer.concat([Buffer.from(reqHead, "latin1"), bodyBuf]));
    });
  };

  const wantDisableThinking = request.disableThinking !== false;
  try {
    return await attempt(wantDisableThinking);
  } catch (err) {
    const status = (err as { httpStatus?: number }).httpStatus;
    const body = String((err as { responseBody?: string }).responseBody ?? "");
    if (
      wantDisableThinking &&
      (status === 400 || status === 422) &&
      /chat_template_kwargs|enable_thinking|unknown|unrecognized|extra/i.test(body)
    ) {
      return await attempt(false);
    }
    throw err;
  }
}
