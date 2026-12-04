import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for every cloud provider, for tests of what leaves the machine.
 *
 * Product code is configured with real provider addresses (api.openai.com and so on), so
 * it classifies them as off-machine and applies every consent, routing and scrubbing rule
 * it would apply for real. The `fetchImpl` handed to it delivers each request to an HTTP
 * server on 127.0.0.1 instead, which records what arrived: the address it was meant for,
 * its headers (so a leaked key shows up) and its body. While the stand-in is running,
 * the global `fetch` refuses anything that is not loopback, so a path that forgot the
 * injected `fetchImpl` fails loudly instead of reaching a real provider.
 */

export interface RecordedCloudRequest {
  method: string;
  /** The address the product code asked for, before it was redirected here. */
  originalUrl: string;
  host: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface CloudReply {
  status?: number;
  contentType?: string;
  body: string;
}

export type CloudResponder = (
  req: RecordedCloudRequest,
) => CloudReply | null | undefined | Promise<CloudReply | null | undefined>;

export interface RecordingCloud {
  readonly baseUrl: string;
  /** Pass as `fetchImpl`: every request is delivered to the 127.0.0.1 server. */
  readonly fetchImpl: typeof fetch;
  requests(): readonly RecordedCloudRequest[];
  /** Chat/completion requests only (what a model would have read). */
  modelRequests(): readonly RecordedCloudRequest[];
  /** Requests made through the global `fetch` to a non-loopback address; refused. */
  escapes(): readonly string[];
  setResponder(responder: CloudResponder | undefined): void;
  close(): Promise<void>;
}

const ORIGINAL_URL_HEADER = "x-astra-test-original-url";

function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.replace(/^\[|\]$/g, "");
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

function requestUrlOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

export function jsonReply(payload: unknown, status = 200): CloudReply {
  return { status, contentType: "application/json", body: JSON.stringify(payload) };
}

/** An OpenAI-style chat completion answer (also accepted by the streaming client). */
export function openAiChatReply(
  content: string,
  toolCalls?: readonly { id?: string; name: string; arguments: Record<string, unknown> }[],
): CloudReply {
  return jsonReply({
    id: "chatcmpl-test",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: toolCalls && toolCalls.length > 0 ? "tool_calls" : "stop",
        message: {
          role: "assistant",
          content,
          ...(toolCalls && toolCalls.length > 0
            ? {
                tool_calls: toolCalls.map((call, idx) => ({
                  id: call.id ?? `call_${idx}`,
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                })),
              }
            : {}),
        },
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 4 },
  });
}

/** Default answers: a short reply to a chat turn, a valid summary to a structured request. */
export function defaultCloudReply(req: RecordedCloudRequest): CloudReply {
  if (req.method === "HEAD" || req.method === "GET") return jsonReply({ ok: true });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(req.body) as Record<string, unknown>;
  } catch {
    // not JSON: answered as a chat reply below
  }
  if (parsed["response_format"] !== undefined) {
    return openAiChatReply(
      JSON.stringify({
        summary: "A summary.",
        keyPoints: [],
        containsSuspiciousInstructions: false,
      }),
    );
  }
  if (parsed["stream"] === false) {
    return openAiChatReply('{"claimed":0.0}');
  }
  return openAiChatReply("[[neutral]] Cloud reply.");
}

export async function startRecordingCloud(responder?: CloudResponder): Promise<RecordingCloud> {
  const recorded: RecordedCloudRequest[] = [];
  const escaped: string[] = [];
  let current: CloudResponder | undefined = responder;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        const headerUrl = req.headers[ORIGINAL_URL_HEADER];
        const originalUrl =
          typeof headerUrl === "string" ? headerUrl : `http://127.0.0.1${req.url ?? "/"}`;
        const parsedUrl = new URL(originalUrl);
        const headers: IncomingHttpHeaders = Object.fromEntries(
          Object.entries(req.headers).filter(([name]) => name !== ORIGINAL_URL_HEADER),
        );
        const entry: RecordedCloudRequest = {
          method: req.method ?? "GET",
          originalUrl,
          host: parsedUrl.host,
          path: parsedUrl.pathname,
          headers,
          body: Buffer.concat(chunks).toString("utf8"),
        };
        recorded.push(entry);
        const reply = (await current?.(entry)) ?? defaultCloudReply(entry);
        res.writeHead(reply.status ?? 200, {
          "content-type": reply.contentType ?? "application/json",
        });
        res.end(entry.method === "HEAD" ? undefined : reply.body);
      })().catch((error: unknown) => {
        if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
        res.end(error instanceof Error ? error.message : String(error));
      });
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const realFetch = globalThis.fetch;
  const guard: typeof fetch = (input, init) => {
    const url = requestUrlOf(input);
    if (isLoopbackUrl(url)) return realFetch(input, init);
    escaped.push(url);
    return Promise.reject(new Error(`test network guard: refused non-loopback fetch to ${url}`));
  };
  globalThis.fetch = guard;

  const fetchImpl: typeof fetch = async (input, init) => {
    const original = requestUrlOf(input);
    const target = new URL(original);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    headers.set(ORIGINAL_URL_HEADER, original);
    return realFetch(`${baseUrl}${target.pathname}${target.search}`, {
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      headers,
      ...(init?.body !== undefined && init.body !== null ? { body: init.body } : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
    });
  };

  let closed = false;
  return {
    baseUrl,
    fetchImpl,
    requests: () => [...recorded],
    modelRequests: () =>
      recorded.filter(
        (r) =>
          r.method === "POST" &&
          (/\/chat\/completions$/.test(r.path) ||
            /\/messages$/.test(r.path) ||
            /:(?:generateContent|streamGenerateContent)$/.test(r.path)),
      ),
    escapes: () => [...escaped],
    setResponder: (next) => {
      current = next;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      if (globalThis.fetch === guard) globalThis.fetch = realFetch;
      await new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      });
    },
  };
}
