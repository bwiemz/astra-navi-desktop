import { spawn } from "node:child_process";
import type { ServerResponse } from "node:http";
import { probeTargetModule } from "./contractProbe.ts";
import { requestHttpJson } from "./httpClients.ts";
import type { E2eSandbox } from "./sandbox.ts";
import {
  createLocalTestHttpServer,
  type RecordedHttpRequest,
  type TestHttpServerHandle,
} from "./testHttpServer.ts";

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(`JSON-RPC error ${code}: ${message}`);
    this.name = "JsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export interface McpInitializeResult {
  readonly protocolVersion: string;
  readonly capabilities: Record<string, unknown>;
  readonly serverInfo?: { readonly name: string; readonly version?: string };
}

export interface McpToolDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly annotations?: Record<string, unknown>;
}

export interface McpToolCallResult {
  readonly content: readonly Record<string, unknown>[];
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

export interface McpResourceDescriptor {
  readonly uri: string;
  readonly name?: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpResourceReadResult {
  readonly contents: readonly {
    readonly uri: string;
    readonly mimeType?: string;
    readonly text?: string;
    readonly blob?: string;
  }[];
}

export interface McpClientHandle {
  initialize(clientInfo?: { name: string; version: string }): Promise<McpInitializeResult>;
  listTools(): Promise<McpToolDescriptor[]>;
  callTool(name: string, args?: Record<string, unknown>): Promise<McpToolCallResult>;
  listResources(): Promise<McpResourceDescriptor[]>;
  readResource(uri: string): Promise<McpResourceReadResult>;
  rawRequest<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

export interface McpHubLike {
  syncServers(
    configs: readonly Record<string, unknown>[],
  ): Promise<{ connected: string[]; errors: Record<string, string> }>;
  listPrefixedTools(): { fullName: string; serverId: string; tool: McpToolDescriptor }[];
  isReadOnlyTool(fullToolName: string): boolean;
  verdictForTool(
    fullToolName: string,
    context: Record<string, unknown>,
    args?: Record<string, unknown>,
  ): { decision: string; sensitive: boolean; rememberable?: boolean; reason: string };
  callPrefixedTool(
    fullToolName: string,
    args?: Record<string, unknown>,
    guard?: Record<string, unknown>,
  ): Promise<McpToolCallResult>;
  closeAll(): Promise<void>;
}

interface McpClientModuleLike extends Record<string, unknown> {
  McpHub: new (options?: Record<string, unknown>) => McpHubLike;
}

export async function createMcpStdioClient(
  sandbox: E2eSandbox,
  options: {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs?: number;
  },
): Promise<McpClientHandle> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const child = spawn(options.command, [...options.args], {
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    cwd: options.cwd ?? sandbox.workspaceDir,
    env: sandbox.env(options.env),
  });

  let closed = false;
  let nextId = 1;
  let stdoutBuffer = "";
  const stderrChunks: string[] = [];

  const pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const rejectAllPending = (reason: Error): void => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      pending.delete(id);
    }
  };

  child.stderr?.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk.toString("utf8"));
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString("utf8");
    let nlIdx = stdoutBuffer.indexOf("\n");
    while (nlIdx !== -1) {
      const line = stdoutBuffer.slice(0, nlIdx).replace(/\r$/, "").trim();
      stdoutBuffer = stdoutBuffer.slice(nlIdx + 1);
      nlIdx = stdoutBuffer.indexOf("\n");
      if (!line) continue;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const id = parsed["id"];
      if (typeof id !== "number") continue;
      const entry = pending.get(id);
      if (!entry) continue;
      pending.delete(id);
      clearTimeout(entry.timer);

      const errField = parsed["error"];
      if (typeof errField === "object" && errField !== null) {
        const errObj = errField as Record<string, unknown>;
        const code = typeof errObj["code"] === "number" ? errObj["code"] : -32000;
        const message =
          typeof errObj["message"] === "string" ? errObj["message"] : "JSON-RPC error";
        entry.reject(new JsonRpcError(code, message, errObj["data"]));
      } else {
        entry.resolve(parsed["result"]);
      }
    }
  });

  child.once("error", (err) => {
    rejectAllPending(err);
  });

  child.once("exit", (code, signal) => {
    if (!closed) {
      const stderrSummary = stderrChunks.join("").trim();
      rejectAllPending(
        new Error(
          `MCP stdio server exited unexpectedly (code=${String(code)}, signal=${String(signal)})${stderrSummary ? `: ${stderrSummary}` : ""}`,
        ),
      );
    }
  });

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    rejectAllPending(new Error("MCP stdio client closed."));
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolveClose) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
          resolveClose();
        }, 1_500);
        timer.unref();
        child.once("exit", () => {
          clearTimeout(timer);
          resolveClose();
        });
        child.stdin?.end();
        child.kill("SIGTERM");
      });
    }
  };

  sandbox.onDispose(close);

  const rawRequest = <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> => {
    if (closed) {
      return Promise.reject(new Error(`MCP stdio client is closed (method=${method}).`));
    }
    const id = nextId;
    nextId += 1;
    const line = `${JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    })}\n`;

    return new Promise<T>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectReq(new Error(`MCP stdio request "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      pending.set(id, {
        resolve: (val) => resolveReq(val as T),
        reject: rejectReq,
        timer,
      });

      child.stdin?.write(line, "utf8", (writeErr) => {
        if (writeErr) {
          const entry = pending.get(id);
          if (entry) {
            pending.delete(id);
            clearTimeout(entry.timer);
            entry.reject(writeErr);
          }
        }
      });
    });
  };

  const sendNotification = (method: string, params?: Record<string, unknown>): void => {
    if (closed) return;
    const line = `${JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    })}\n`;
    child.stdin?.write(line, "utf8");
  };

  return {
    async initialize(
      clientInfo = { name: "astra-e2e", version: "1.0.0" },
    ): Promise<McpInitializeResult> {
      const res = await rawRequest<McpInitializeResult>("initialize", {
        protocolVersion: "2026-07-28",
        capabilities: {},
        clientInfo,
      });
      sendNotification("notifications/initialized", {});
      return res;
    },
    async listTools(): Promise<McpToolDescriptor[]> {
      const res = await rawRequest<{ tools?: McpToolDescriptor[] }>("tools/list", {});
      return res.tools ?? [];
    },
    callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolCallResult> {
      return rawRequest<McpToolCallResult>("tools/call", { name, arguments: args });
    },
    async listResources(): Promise<McpResourceDescriptor[]> {
      const res = await rawRequest<{ resources?: McpResourceDescriptor[] }>("resources/list", {});
      return res.resources ?? [];
    },
    readResource(uri: string): Promise<McpResourceReadResult> {
      return rawRequest<McpResourceReadResult>("resources/read", { uri });
    },
    rawRequest,
    close,
  };
}

function parseJsonRpcFromSseText(
  sseText: string,
  expectedId: number,
): Record<string, unknown> | null {
  const normalized = sseText.replaceAll("\r\n", "\n");
  const blocks = normalized.split("\n\n");
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    try {
      const parsed = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
      if (parsed["id"] === expectedId || expectedId === -1) {
        return parsed;
      }
    } catch {
      // Ignore non-JSON keepalive comments/events
    }
  }
  return null;
}

export function createMcpHttpClient(
  sandbox: E2eSandbox,
  options: {
    readonly url: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly bearerToken?: string;
    readonly timeoutMs?: number;
  },
): McpClientHandle {
  let sessionId: string | undefined;
  let nextId = 1;
  let closed = false;
  const timeoutMs = options.timeoutMs ?? 10_000;

  const close = async (): Promise<void> => {
    closed = true;
  };
  sandbox.onDispose(close);

  const postJsonRpc = async <T = unknown>(
    payload: Record<string, unknown>,
    idForMatch: number,
  ): Promise<T> => {
    if (closed) {
      throw new Error("MCP HTTP client is closed.");
    }
    const headers: Record<string, string> = {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
      ...(sessionId !== undefined ? { "Mcp-Session-Id": sessionId } : {}),
    };

    const res = await requestHttpJson(options.url, {
      method: "POST",
      headers,
      bearerToken: options.bearerToken,
      body: payload,
      timeoutMs,
    });

    const newSession = res.headers["mcp-session-id"];
    if (typeof newSession === "string" && newSession.length > 0) {
      sessionId = newSession;
    }

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`MCP HTTP request failed with status ${res.status}: ${res.text}`);
    }

    if (idForMatch === -1) {
      return undefined as T;
    }

    const contentTypeHeader = res.headers["content-type"];
    const contentType = Array.isArray(contentTypeHeader)
      ? (contentTypeHeader[0] ?? "")
      : (contentTypeHeader ?? "");

    let parsed: Record<string, unknown>;
    if (contentType.toLowerCase().includes("text/event-stream")) {
      const matched = parseJsonRpcFromSseText(res.text, idForMatch);
      if (!matched) {
        throw new Error(`No matching JSON-RPC SSE response found for id=${idForMatch}.`);
      }
      parsed = matched;
    } else {
      parsed = res.json() as Record<string, unknown>;
    }

    const errField = parsed["error"];
    if (typeof errField === "object" && errField !== null) {
      const errObj = errField as Record<string, unknown>;
      const code = typeof errObj["code"] === "number" ? errObj["code"] : -32000;
      const message = typeof errObj["message"] === "string" ? errObj["message"] : "JSON-RPC error";
      throw new JsonRpcError(code, message, errObj["data"]);
    }
    return parsed["result"] as T;
  };

  const rawRequest = <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> => {
    const id = nextId;
    nextId += 1;
    return postJsonRpc<T>(
      {
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      },
      id,
    );
  };

  return {
    async initialize(
      clientInfo = { name: "astra-e2e", version: "1.0.0" },
    ): Promise<McpInitializeResult> {
      const res = await rawRequest<McpInitializeResult>("initialize", {
        protocolVersion: "2026-07-28",
        capabilities: {},
        clientInfo,
      });
      await postJsonRpc<undefined>(
        { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
        -1,
      );
      return res;
    },
    async listTools(): Promise<McpToolDescriptor[]> {
      const res = await rawRequest<{ tools?: McpToolDescriptor[] }>("tools/list", {});
      return res.tools ?? [];
    },
    callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolCallResult> {
      return rawRequest<McpToolCallResult>("tools/call", { name, arguments: args });
    },
    async listResources(): Promise<McpResourceDescriptor[]> {
      const res = await rawRequest<{ resources?: McpResourceDescriptor[] }>("resources/list", {});
      return res.resources ?? [];
    },
    readResource(uri: string): Promise<McpResourceReadResult> {
      return rawRequest<McpResourceReadResult>("resources/read", { uri });
    },
    rawRequest,
    close,
  };
}

export async function createTestMcpHub(
  sandbox: E2eSandbox,
  options: Record<string, unknown> = {},
): Promise<McpHubLike> {
  const mod = await probeTargetModule<McpClientModuleLike>("src/core/mcpClient.ts", "McpHub", [
    "McpHub",
  ]);
  const hub = new mod.McpHub({
    lockfileMode: "off",
    ...options,
  });
  sandbox.onDispose(() => hub.closeAll());
  return hub;
}

export async function createLoopbackHttpMcpServer(
  sandbox: E2eSandbox,
  handler: (
    rpc: {
      readonly id?: unknown;
      readonly method: string;
      readonly params?: Record<string, unknown>;
    },
    req: RecordedHttpRequest,
    res: ServerResponse,
  ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined,
): Promise<TestHttpServerHandle> {
  return createLocalTestHttpServer(sandbox, async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    const parsed = req.jsonBody() as Record<string, unknown>;
    const method = typeof parsed["method"] === "string" ? parsed["method"] : "";
    const params =
      typeof parsed["params"] === "object" && parsed["params"] !== null
        ? (parsed["params"] as Record<string, unknown>)
        : undefined;
    const id = parsed["id"];

    const result = await handler({ id, method, params }, req, res);
    if (res.headersSent || res.writableEnded) {
      return;
    }
    if (id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: result ?? {},
    });
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(body)),
    });
    res.end(body);
  });
}
