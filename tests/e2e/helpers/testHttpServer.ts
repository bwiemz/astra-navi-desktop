import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { E2eSandbox } from "./sandbox.ts";

export interface RecordedHttpRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly bodyText: string;
  readonly receivedAtMs: number;
  jsonBody(): unknown;
}

export interface TestHttpServerHandle {
  readonly baseUrl: string;
  readonly port: number;
  requests(): readonly RecordedHttpRequest[];
  clearRequests(): void;
  close(): Promise<void>;
}

export type LocalHttpRequestHandler = (
  req: RecordedHttpRequest,
  res: ServerResponse,
) => Promise<void> | void;

async function readIncomingBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function createLocalTestHttpServer(
  sandbox: E2eSandbox,
  handler?: LocalHttpRequestHandler,
): Promise<TestHttpServerHandle> {
  const recorded: RecordedHttpRequest[] = [];
  let closed = false;

  const server = createServer((req, res) => {
    void (async () => {
      const bodyText = await readIncomingBody(req);
      const entry: RecordedHttpRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        bodyText,
        receivedAtMs: Date.now(),
        jsonBody(): unknown {
          return JSON.parse(bodyText) as unknown;
        },
      };
      recorded.push(entry);

      if (handler) {
        await handler(entry, res);
        if (!res.writableEnded) {
          res.end();
        }
        return;
      }

      const payload = JSON.stringify({ ok: true, method: entry.method, url: entry.url });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(payload)),
      });
      res.end(payload);
    })().catch((error: unknown) => {
      if (!res.headersSent) {
        const msg = JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        });
        res.writeHead(500, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": String(Buffer.byteLength(msg)),
        });
        res.end(msg);
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolveClose) => {
      server.closeAllConnections();
      server.close(() => resolveClose());
    });
  };

  sandbox.onDispose(close);

  return {
    baseUrl,
    port,
    requests(): readonly RecordedHttpRequest[] {
      return [...recorded];
    },
    clearRequests(): void {
      recorded.length = 0;
    },
    close,
  };
}

export async function createLoopbackOpenAiServer(
  sandbox: E2eSandbox,
  responder: (body: Record<string, unknown>, req: RecordedHttpRequest) => Promise<string> | string,
): Promise<TestHttpServerHandle> {
  return createLocalTestHttpServer(sandbox, async (req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    if (req.method === "GET" && pathname === "/v1/models") {
      const payload = JSON.stringify({
        object: "list",
        data: [{ id: "e2e-loopback-model", object: "model", owned_by: "astra-e2e" }],
      });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(payload)),
      });
      res.end(payload);
      return;
    }

    if (req.method === "POST" && pathname === "/v1/chat/completions") {
      const parsed = req.jsonBody() as Record<string, unknown>;
      const content = await responder(parsed, req);
      const model =
        typeof parsed["model"] === "string" && parsed["model"].length > 0
          ? parsed["model"]
          : "e2e-loopback-model";
      const payload = JSON.stringify({
        id: "chatcmpl-e2e-1",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 8,
          completion_tokens: 4,
          total_tokens: 12,
        },
      });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(payload)),
      });
      res.end(payload);
      return;
    }

    const notFound = JSON.stringify({
      error: { message: `Unhandled route ${req.method} ${pathname}` },
    });
    res.writeHead(404, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(notFound)),
    });
    res.end(notFound);
  });
}
