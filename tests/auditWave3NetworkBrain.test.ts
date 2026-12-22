import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { deflateRawSync, gzipSync } from "node:zlib";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installHeadlessDaemonProcessGuards } from "../src/cli/index.ts";
import { nextCronTime, parseCron } from "../src/core/cron.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { ManagedLlamaServerBackend } from "../src/core/llamaServerBackend.ts";
import { executeManagedLlamaChatStep } from "../src/core/llamaServerBackend/chatStep.ts";
import { historyToWireMessages as llamaHistoryToWireMessages } from "../src/core/llamaServerBackend/wireAndThinking.ts";
import { HttpMcpTransport, McpClient, StdioMcpTransport } from "../src/core/mcpClient.ts";
import { MlxBackend } from "../src/core/mlxEngine.ts";
import { MoodStream } from "../src/core/moodStream.ts";
import { OpenAiCompatibleSession } from "../src/core/openaiBackend.ts";
import { forbidden } from "../src/core/operateRules.ts";
import { SpeculativeAcceptanceTracker } from "../src/core/kvCompression.ts";
import { StreamDeadline } from "../src/core/llamaStreamDeadline.ts";
import { Slot0ThinkingFlushGuard } from "../src/core/ttcRouter.ts";
import { toolVerdict, type PolicyContext } from "../src/core/permissions.ts";
import { AnthropicAdapter } from "../src/core/providers/anthropic.ts";
import { GeminiAdapter } from "../src/core/providers/gemini.ts";
import { OpenAiAdapter } from "../src/core/providers/openai.ts";
import { ReminderStore } from "../src/core/reminders.ts";
import { ApprovalBudgetCircuitBreaker } from "../src/core/riskRules.ts";
import { ShadowIfcTracker } from "../src/core/shadowIfc.ts";
import { runSharedToolLoop } from "../src/core/sharedToolLoop.ts";
import { StationContinuityHub } from "../src/core/stationContinuityWs.ts";
import { fetchJson } from "../src/core/web.ts";
import { DaemonIpcClient, DaemonIpcServer } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];
const closeCallbacks: (() => Promise<void>)[] = [];

async function makeTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

class FakeLlamaChild extends EventEmitter {
  readonly stderr = new EventEmitter() as EventEmitter & { setEncoding(enc: string): void };
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killedSignals: string[] = [];

  constructor() {
    super();
    this.stderr.setEncoding = () => undefined;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killedSignals.push(signal);
    if (this.exitCode === null && this.signalCode === null) {
      this.signalCode = signal;
      this.emit("exit", null, signal);
      this.emit("close", null, signal);
    }
    return true;
  }
}

afterEach(async () => {
  while (closeCallbacks.length > 0) {
    const fn = closeCallbacks.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Wave C1 Network & MCP fixes", () => {
  it("handles MCP stdio child closing stdin immediately without uncaught EPIPE", async () => {
    const transport = new StdioMcpTransport({
      id: "broken-pipe",
      transport: "stdio",
      enabled: true,
      readOnlyAutoAllow: false,
      command: process.execPath,
      args: ["-e", "process.stdin.destroy(); setTimeout(() => process.exit(0), 150);"],
      allowUnsafeLauncher: true,
      timeoutMs: 2_000,
    });
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown): void => {
      uncaught.push(err);
    };
    process.on("uncaughtException", onUncaught);
    try {
      await transport.connect();
      await expect(transport.request("tools/list", {})).rejects.toThrow();
      await transport.notify("notifications/cancelled", { requestId: 1 });
      await new Promise((r) => setTimeout(r, 40));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      await transport.close();
    }
  });

  it("round-trips 162+ KB Japanese UTF-8 across IPC chunks without replacement characters", async () => {
    const dir = await makeTmp("astra-ipc-utf8-");
    const socketPath = join(dir, "daemon.sock");
    const tokenFile = join(dir, "daemon.token");
    const japanese = "日本語のテスト文字列🚀".repeat(5_600); // > 180 KB UTF-8
    expect(Buffer.byteLength(japanese, "utf8")).toBeGreaterThan(162_000);

    const server = new DaemonIpcServer({
      socketPath,
      tokenFile,
      handlers: {
        echoText: async (params) => ({ text: params["text"] }),
      },
    });
    await server.start();
    closeCallbacks.push(() => server.stop());

    const client = new DaemonIpcClient({ socketPath, tokenFile });
    await client.connect();
    closeCallbacks.push(() => client.close());

    // Emit the serialized frame over a tiny-chunked stream path by also verifying live IPC
    // with a 180+ KB Japanese payload (TCP/UDS splits at 64 KiB kernel boundaries mid-character).
    const res = (await client.call("echoText", { text: japanese })) as { text: string };
    expect(res.text).toBe(japanese);
    expect(res.text).not.toContain("\uFFFD");
  });

  it("disables LAN sync even when another listener fails to bind", async () => {
    const dir = await makeTmp("astra-sync-disable-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    closeCallbacks.push(() => daemon.stop());

    // First enable sync on an ephemeral loopback port.
    await daemon.getConfigStore().update({
      listeners: {
        ...daemon.getConfigStore().value.listeners,
        sync: { enabled: true, lanOptIn: false, host: "127.0.0.1", port: 0 },
      },
    });
    await daemon.syncListenersFromConfig();
    expect(daemon.getListenersStatus().sync?.running).toBe(true);

    // Occupy a port so localApi fails to bind while sync is turned off in the same reconcile.
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
    closeCallbacks.push(() => new Promise<void>((r) => blocker.close(() => r())));
    const busyPort = (blocker.address() as AddressInfo).port;

    await daemon.getConfigStore().update({
      listeners: {
        ...daemon.getConfigStore().value.listeners,
        localApi: {
          enabled: true,
          host: "127.0.0.1",
          port: busyPort,
          bearerToken: generateListenerToken(),
          allowedNamespaces: [""],
          allowedVisibilities: ["public"],
        },
        sync: { enabled: false, lanOptIn: false, host: "127.0.0.1", port: 0 },
      },
    });
    await expect(daemon.syncListenersFromConfig()).rejects.toThrow(/EADDRINUSE/);
    const after = daemon.getListenersStatus();
    expect(after.localApi.running).toBe(false);
    expect(after.localApi.error).toBeTruthy();
    expect(after.sync?.running).toBe(false);
  });

  it("destroys unresponsive Station continuity WebSocket clients promptly on dropAll()", async () => {
    const hub = new StationContinuityHub({
      isSessionAlive: () => true,
      authenticateUpgrade: () => ({
        ok: true,
        endpoint: "phone",
        session: "sess-1",
        isOwner: true,
        device: {
          id: "dev-hang",
          name: "Pixel Hang",
          pairedAt: new Date().toISOString(),
          lastSeenAt: null,
        },
      }),
    });
    let destroyed = false;
    const fakeSocket = new Duplex({
      read() {
        // Never sends EOF or close frame.
      },
      write(_chunk, _enc, cb) {
        cb();
      },
      destroy(err, cb) {
        destroyed = true;
        cb(err);
      },
    });
    const wsKey = Buffer.from("0123456789abcdef").toString("base64");
    const fakeReq = {
      headers: {
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": wsKey,
      },
    } as IncomingMessage;
    hub.handleUpgrade(fakeReq, fakeSocket, Buffer.alloc(0));
    const t0 = Date.now();
    hub.dropAll("station-stopped");
    await new Promise<void>((resolve) => {
      if (destroyed) return resolve();
      fakeSocket.once("close", () => resolve());
      setTimeout(resolve, 400);
    });
    expect(destroyed).toBe(true);
    expect(Date.now() - t0).toBeLessThan(400);
    hub.dispose();
  });

  it("recovers HTTP MCP 404 lost sessions, answers SSE elicitation mid-stream, and paginates tools/list", async () => {
    // (a) 404 session loss recovery
    let sessionCount = 0;
    const calls: { method: string; sessionId: string | null }[] = [];
    const sessionFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
      };
      const headers = new Headers(init?.headers);
      const sid = headers.get("mcp-session-id");
      calls.push({ method: body.method, sessionId: sid });
      if (body.method === "initialize") {
        sessionCount += 1;
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2026-07-28", capabilities: {} } }),
          {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": `sess-${sessionCount}` },
          },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response("", { status: 202 });
      }
      if (body.method === "tools/list" && sid === "sess-1") {
        return new Response("Session expired", { status: 404 });
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "recovered" }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const transport404 = new HttpMcpTransport(
      {
        id: "http-404",
        transport: "http",
        enabled: true,
        readOnlyAutoAllow: false,
        url: "http://127.0.0.1:19999/mcp",
        requireOAuth: false,
      },
      sessionFetch,
    );
    await transport404.request("initialize", { protocolVersion: "2026-07-28" });
    const recovered = await transport404.request<{ tools: { name: string }[] }>("tools/list", {});
    expect(recovered.tools.map((t) => t.name)).toEqual(["recovered"]);
    expect(calls.some((c) => c.method === "initialize" && c.sessionId === null)).toBe(true);
    expect(calls.filter((c) => c.method === "initialize")).toHaveLength(2);

    // (b) Live SSE elicitation answered mid-stream before SSE finishes!
    let resolveElicitationReply!: (val: unknown) => void;
    const elicitationReplyReceived = new Promise<unknown>((r) => {
      resolveElicitationReply = r;
    });
    const encoder = new TextEncoder();
    const sseFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number | string;
        method?: string;
        result?: unknown;
      };
      if (body.result !== undefined) {
        resolveElicitationReply(body.result);
        return new Response("", { status: 202 });
      }
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ jsonrpc: "2.0", id: "el-1", method: "elicitation/create", params: { message: "need input" } })}\n\n`,
            ),
          );
          // Server blocks final SSE response until client POSTs the elicitation reply!
          const reply = await elicitationReplyReceived;
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { got: reply } })}\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const sseTransport = new HttpMcpTransport(
      {
        id: "http-sse",
        transport: "http",
        enabled: true,
        readOnlyAutoAllow: false,
        url: "http://127.0.0.1:19999/mcp",
        requireOAuth: false,
      },
      sseFetch,
    );
    sseTransport.onServerRequest(async () => ({ action: "accept", content: { ok: true } }));
    const sseRes = await sseTransport.request<{ got: { action: string } }>("tools/call", {
      name: "ask",
    });
    expect(sseRes.got.action).toBe("accept");

    // (c) Paginated tools/list across 3 pages + cycle guard
    let pageCalls = 0;
    const client = new McpClient(
      { id: "paginated", transport: "http", url: "http://127.0.0.1:19999/mcp", requireOAuth: false },
      {
        connect: async () => undefined,
        notify: async () => undefined,
        close: async () => undefined,
        request: async <T,>(_method: string, params?: Record<string, unknown>): Promise<T> => {
          pageCalls += 1;
          const cursor = params?.["cursor"];
          if (!cursor) {
            return { tools: [{ name: "tool_a" }], nextCursor: "p2" } as T;
          }
          if (cursor === "p2") {
            return { tools: [{ name: "tool_b" }], nextCursor: "p3" } as T;
          }
          // Intentional cycle back to "p2" must terminate!
          return { tools: [{ name: "tool_c" }], nextCursor: "p2" } as T;
        },
      },
    );
    const listed = await client.listTools();
    expect(listed.map((t) => t.name)).toEqual(["tool_a", "tool_b", "tool_c"]);
    expect(pageCalls).toBe(3);
  });

  it("aborts stalled gzip HTTP responses promptly instead of hanging forever", async () => {
    const partialGzip = gzipSync(Buffer.from('{"ok":true}')).subarray(0, 10);
    const sockets = new Set<Socket>();
    const srv = createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
      });
      res.write(partialGzip);
      // Intentionally leave response open forever.
    });
    srv.on("connection", (s) => {
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    closeCallbacks.push(async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => srv.close(() => r()));
    });
    const port = (srv.address() as AddressInfo).port;
    const t0 = Date.now();
    await expect(
      fetchJson(`http://127.0.0.1:${port}/stalled.json`, { allowLocal: true, timeoutMs: 250 }),
    ).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1_500);
    // Sanity check deflate helper imported cleanly
    expect(deflateRawSync(Buffer.from("ok")).length).toBeGreaterThan(0);
  });
});

describe("Wave C1 Brain, Streaming & Scheduler fixes", () => {
  it("throws on mid-stream SSE errors across OpenAI, Anthropic, Gemini, llama-server, and MLX", async () => {
    // OpenAI
    const openAiSession = new OpenAiCompatibleSession(
      {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "gpt-4.1",
        apiKey: "",
      },
      "sys",
      async () =>
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
          'event: error\ndata: {"error":{"message":"backend exploded"}}\n\n',
        ]),
    );
    await expect(openAiSession.prompt("hello")).rejects.toThrow(/backend exploded/i);

    // Anthropic
    const anthropic = new AnthropicAdapter({
      apiKey: "test-key",
      fetchImpl: async () =>
        makeSseResponse([
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n',
          'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"overloaded"}}\n\n',
        ]),
    });
    await expect(
      anthropic.sendMessagesRequest({
        modelId: "claude-sonnet-4-5",
        system: "sys",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        dataClassification: "public",
        maxTokens: 100,
        temperature: 0.2,
      }),
    ).rejects.toThrow(/overloaded/i);

    // Gemini (also checks API key redaction!)
    const secretKey = "AIzaSecretKey12345";
    const gemini = new GeminiAdapter({
      apiKey: secretKey,
      fetchImpl: async () =>
        makeSseResponse([
          `data: {"error":{"message":"boom ${secretKey}"}}\n\n`,
        ]),
    });
    await expect(
      gemini.sendGenerateRequest({
        modelId: "gemini-2.5-flash",
        system: "sys",
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        tools: [],
        dataClassification: "public",
        maxTokens: 100,
        temperature: 0.2,
      }),
    ).rejects.toThrow(/\[hidden\]/);

    // llama-server
    await expect(
      executeManagedLlamaChatStep(
        {
          fetchImpl: async () => new Response("{}", { status: 200 }),
          slot0FlushGuard: new Slot0ThinkingFlushGuard("auto"),
          specAcceptanceTracker: new SpeculativeAcceptanceTracker({ specType: "none" }),
          getRunningBaseKey: () => null,
          setSpecAutoDisabledBaseKey: () => undefined,
          setSupportsChatTemplateKwargs: () => undefined,
          getActiveTurns: () => 1,
          scheduleIdleUnload: () => undefined,
          currentConfig: () => ({
            enabled: true,
            modelPath: "",
            modelId: "m",
            mmprojPath: "",
            contextSize: 4096,
            gpuLayers: "99",
            flashAttention: true,
            kvCachePrecision: "q8_0",
            enableMtp: false,
            mtpDraftTokens: 0,
            cpuMoeLayers: null,
            parallelSlots: 1,
            kvUnified: false,
            speculativeMode: "none",
            firstPersonBias: false,
          }),
          getSupportsChatTemplateKwargs: () => true,
          now: () => Date.now(),
          newStreamDeadline: () => new StreamDeadline(),
          resolveWordLogitBias: async () => ({}),
          postChatCompletion: async () =>
            makeSseResponse(['data: {"error":{"message":"slot OOM"}}\n\n']),
        },
        {
          baseUrl: "http://127.0.0.1:9",
          port: 9,
          apiKey: "tok",
          modelPath: "",
          modelId: "m",
          contextSize: 4096,
          unifiedVision: false,
          supportsAudioInput: false,
          parallelSlots: 1,
          kvUnified: false,
          jinjaEnabled: true,
          reasoningBudget: null,
          modelSupportsThinking: false,
          supportsReasoningBudget: false,
          supportsSlotSavePath: false,
          supportsCtxCheckpoints: false,
          ctxCheckpoints: null,
          activeSpecType: "none",
          activeDraftModelPath: null,
          batchSize: null,
          ubatchSize: null,
          cacheReuseTokens: null,
          staticBasePrefixCacheActive: false,
          staticBasePrefixFileName: null,
          staticSlotCacheDir: null,
          executionEngineFallbackOccurred: false,
          executionEngineFallbackCode: null,
          executionEngineFallbackReason: null,
          executionEngineLaunchArgOverrides: [],
          aotWarmupExecuted: false,
          aotWarmupMs: null,
          aotWarmupError: null,
        },
        {
          model: "m",
          messages: [{ role: "user", content: "hi" }],
          tools: [{ type: "function", function: { name: "t", description: "", parameters: { type: "object" } } }],
          nameMap: { realToWire: new Map(), wireToReal: new Map() },
          options: {},
        },
      ),
    ).rejects.toThrow(/slot OOM/i);

    // MLX
    const mlx = new MlxBackend({
      baseUrl: "http://127.0.0.1:8080",
      fetchImpl: async () =>
        makeSseResponse(['data: {"error":{"message":"mlx crash"}}\n\n']),
    });
    await expect(mlx.chatStream({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(
      /mlx crash/i,
    );
  });

  it("preserves prior committed step answers in MoodStream when a later tool step is declined", async () => {
    const emitted: string[] = [];
    const moodStream = new MoodStream({
      text: (d) => emitted.push(d),
      mood: () => undefined,
    });
    moodStream.beginVerificationHold();

    let stepIdx = 0;
    const result = await runSharedToolLoop({
      functions: {
        read_ok: {
          description: "ok",
          params: { type: "object", properties: {} },
          handler: async () => "42",
        },
        risky_write: {
          description: "risky",
          params: { type: "object", properties: {} },
          handler: async () => "The user said no.",
        },
      },
      onTextChunk: (c) => moodStream.push(c),
      onStepTextCommitted: () => moodStream.commitHeldStepBoundary(),
      onDeclinedToolStep: () => moodStream.discardHeldPreToolNarration(),
      executeStep: async () => {
        stepIdx += 1;
        if (stepIdx === 1) {
          const text = "First answer: 42. ";
          moodStream.push(text);
          return {
            text,
            textAlreadyStreamed: true,
            toolCalls: [{ id: "c1", wireName: "read_ok", argumentsJson: "{}" }],
          };
        }
        if (stepIdx === 2) {
          const text = "I am deleting your file now.";
          moodStream.push(text);
          return {
            text,
            textAlreadyStreamed: true,
            toolCalls: [{ id: "c2", wireName: "risky_write", argumentsJson: "{}" }],
          };
        }
        const text = "Understood, I stopped.";
        moodStream.push(text);
        return { text, textAlreadyStreamed: true, toolCalls: [] };
      },
      appendToolTurn: () => undefined,
      appendWrapUpPrompt: () => undefined,
    });
    moodStream.commitHold();
    expect(emitted.join("")).toBe("First answer: 42. Understood, I stopped.");
    expect(emitted.join("")).not.toContain("deleting your file");
    expect(result.text).toBe("First answer: 42. Understood, I stopped.");
  });

  it("does not execute truncated or malformed tool calls and flags truncated text replies", async () => {
    const executed = vi.fn(async () => "RAN");
    let step = 0;
    const toolRes = await runSharedToolLoop({
      functions: {
        write_file: {
          description: "write",
          params: { type: "object", properties: { path: { type: "string" } } },
          handler: executed,
        },
      },
      executeStep: async () => {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [{ id: "c1", wireName: "write_file", argumentsJson: '{"path":"a.txt"' }],
            finishReason: "length",
            truncatedByLength: true,
          };
        }
        return { text: "Please let me split that write.", toolCalls: [] };
      },
      appendToolTurn: () => undefined,
      appendWrapUpPrompt: () => undefined,
    });
    expect(executed).not.toHaveBeenCalled();
    expect(toolRes.text).toContain("split that write");

    // Truncated text reply with no continuation hook appends clear truncation notice
    const textRes = await runSharedToolLoop({
      executeStep: async () => ({
        text: "Partial answer",
        toolCalls: [],
        finishReason: "length",
        truncatedByLength: true,
      }),
      appendToolTurn: () => undefined,
      appendWrapUpPrompt: () => undefined,
    });
    expect(textRes.truncatedByLength).toBe(true);
    expect(textRes.text).toContain("truncated at the output token limit");
  });

  it("defers game-start yieldGpu when active turn exceeds drain timeout, waits before restart, and isolates caller abort", async () => {
    const dir = await makeTmp("astra-llama-wave3-");
    const fakeBin = join(dir, "llama-server");
    const fakeModel = join(dir, "model.gguf");
    await writeFile(fakeBin, "");
    await writeFile(fakeModel, "gguf");

    const spawned: FakeLlamaChild[] = [];
    let portSeq = 21000;
    let modelTag = "v1";
    let ctxSize = 4096;
    let releaseHealth!: () => void;
    let healthCount = 0;
    const healthGate = new Promise<void>((r) => {
      releaseHealth = r;
    });

    const backend = new ManagedLlamaServerBackend({
      config: () => ({
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        modelId: modelTag,
        mmprojPath: "",
        contextSize: ctxSize,
        gpuLayers: "99",
        flashAttention: false,
        kvCachePrecision: "q8_0",
        enableMtp: false,
        mtpDraftTokens: 0,
        cpuMoeLayers: null,
        parallelSlots: 1,
        kvUnified: false,
        speculativeMode: "none",
      }),
      spawnImpl: () => {
        const child = new FakeLlamaChild();
        spawned.push(child);
        return child as unknown as ChildProcess;
      },
      allocatePort: async () => ++portSeq,
      probeCapabilities: async (binaryPath: string) => ({
        probed: true,
        binaryPath,
        mtimeMs: 0,
        supportsCacheRam: false,
        moeCacheSizeFlag: null,
        supportsMoeCacheCpuShare: false,
        supportsNCpuMoe: false,
        supportsCpuMoe: false,
        supportsSpecType: false,
        supportsMmproj: false,
        supportsNoMmprojOffload: false,
        supportsKvUnified: false,
        supportsNoCacheIdleSlots: false,
        supportsJinja: true,
        supportsReasoningBudget: false,
        supportsSlotSavePath: false,
        supportsCtxCheckpoints: false,
        supportsParallelSlots: false,
        supportsAudioInput: false,
        supportsMtp: false,
      }),
      fetchImpl: async (url) => {
        if (String(url).endsWith("/health")) {
          healthCount += 1;
          if (healthCount === 1) await healthGate;
          return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      },
    });
    closeCallbacks.push(() => backend.dispose());

    // 1. Concurrent start: caller 1 aborts, caller 2 still succeeds!
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = backend.ensureStarted(ac1.signal);
    const p2 = backend.ensureStarted(ac2.signal);
    ac1.abort();
    await expect(p1).rejects.toThrow(/cancelled/i);
    releaseHealth();
    const conn1 = await p2;
    expect(conn1.modelId).toBe("v1");
    expect(spawned).toHaveLength(1);

    // 2. Game-start yieldGpu with active turn > drainTimeoutMs defers instead of killing!
    backend.beginActiveTurn("chat");
    const yieldRes = await backend.yieldGpu({
      reason: "game-watch",
      drainTimeoutMs: 40,
      graceMs: 0,
      cooldownMs: 0,
    });
    expect(yieldRes.yielded).toBe(false);
    expect(yieldRes.deferred).toBe(true);
    expect(yieldRes.reason).toBe("active-turn-in-progress");
    expect(spawned[0]?.killedSignals).toEqual([]);

    // 3. Config-change ensureStarted waits for active turn to end before restarting child!
    modelTag = "v2";
    ctxSize = 8192;
    const restartPromise = backend.ensureStarted();
    await new Promise((r) => setTimeout(r, 30));
    expect(spawned[0]?.killedSignals).toEqual([]);
    backend.endActiveTurn("chat");
    const conn2 = await restartPromise;
    expect(conn2.modelId).toBe("v2");
    expect(conn2.contextSize).toBe(8192);
    expect(spawned[0]?.killedSignals).toContain("SIGTERM");
    expect(spawned).toHaveLength(2);
  });

  it("preserves post-tool answer ordering after tool results across all 4 history converters", async () => {
    const history: ChatHistoryItem[] = [
      { type: "user", text: "Check weather" },
      {
        type: "model",
        response: [
          "Checking now.",
          { type: "functionCall", name: "weather", params: { place: "Paris" }, result: "Sunny 22C" },
          "It is sunny and 22C in Paris.",
        ],
      },
    ];

    // 1. llamaServerBackend wireAndThinking
    const llamaWire = llamaHistoryToWireMessages("sys", history);
    expect(llamaWire.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant"]);
    expect(llamaWire[4]?.content).toBe("It is sunny and 22C in Paris.");

    // 2. OpenAiCompatibleSession
    let openAiMessages: { role: string; content?: string | null }[] = [];
    const oaSession = new OpenAiCompatibleSession(
      {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "gpt-4.1",
        apiKey: "",
      },
      "sys",
      async (_u, init) => {
        openAiMessages = (JSON.parse(String(init?.body)) as { messages: typeof openAiMessages }).messages;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );
    oaSession.setChatHistory(history);
    await oaSession.prompt("thanks");
    expect(openAiMessages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
    ]);
    expect(openAiMessages[4]?.content).toBe("It is sunny and 22C in Paris.");

    // 3. Anthropic
    let anthropicMessages: { role: string; content: unknown }[] = [];
    const ant = new AnthropicAdapter({
      apiKey: "k",
      fetchImpl: async (_u, init) => {
        anthropicMessages = (JSON.parse(String(init?.body)) as { messages: typeof anthropicMessages }).messages;
        return new Response(
          JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const antSession = ant.createSession({ taskId: "t", modelId: "claude-sonnet-4-5", systemPrompt: "sys" });
    antSession.setChatHistory(history);
    await antSession.prompt("thanks");
    expect(anthropicMessages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(anthropicMessages[3]?.content).toEqual([{ type: "text", text: "It is sunny and 22C in Paris." }]);

    // 4. Gemini
    let geminiContents: { role: string; parts: unknown[] }[] = [];
    const gem = new GeminiAdapter({
      apiKey: "k",
      fetchImpl: async (_u, init) => {
        geminiContents = (JSON.parse(String(init?.body)) as { contents: typeof geminiContents }).contents;
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const gemSession = gem.createSession({ taskId: "t", modelId: "gemini-2.5-flash", systemPrompt: "sys" });
    gemSession.setChatHistory(history);
    await gemSession.prompt("thanks");
    expect(geminiContents.map((c) => c.role)).toEqual(["user", "model", "user", "model", "user"]);
    expect(geminiContents[3]?.parts).toEqual([{ text: "It is sunny and 22C in Paris." }]);
  });

  it("sends max_completion_tokens without temperature for o3/o4-mini while preserving max_tokens for gpt-4.1", async () => {
    const bodies: Record<string, unknown>[] = [];
    const adapter = new OpenAiAdapter({
      apiKey: "test",
      fetchImpl: async (_u, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await adapter.complete({
      taskId: "t1",
      modelId: "o3-mini",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 200,
      dataClassification: "public",
    });
    await adapter.complete({
      taskId: "t2",
      modelId: "o4-mini",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 300,
      dataClassification: "public",
    });
    await adapter.complete({
      taskId: "t3",
      modelId: "gpt-4.1",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 400,
      dataClassification: "public",
    });
    expect(bodies[0]?.["max_completion_tokens"]).toBe(200);
    expect(bodies[0]?.["max_tokens"]).toBeUndefined();
    expect(bodies[0]?.["temperature"]).toBeUndefined();
    expect(bodies[1]?.["max_completion_tokens"]).toBe(300);
    expect(bodies[1]?.["temperature"]).toBeUndefined();
    expect(bodies[2]?.["max_tokens"]).toBe(400);
    expect(bodies[2]?.["max_completion_tokens"]).toBeUndefined();
  });

  it("handles DST fall-back and spring-forward transitions in cron and reminders", () => {
    const script = `
      import { parseCron, nextCronTime } from "./src/core/cron.ts";
      import { resolveWhen } from "./src/core/reminders.ts";
      const s = parseCron("30 1 * * *");
      if ("problem" in s) throw new Error(s.problem);
      // Before 01:30 EDT on Nov 1 2026 (05:15Z), matches the first occurrence 01:30 EDT (05:30Z).
      const beforeEdt = nextCronTime(s, new Date("2026-11-01T05:15:00.000Z"));
      // After 01:30 EDT on Nov 1 2026 (05:30Z), must NOT double-fire at 01:30 EST (06:30Z).
      const afterEdt = nextCronTime(s, new Date("2026-11-01T05:30:00.000Z"));
      // After 01:15 EST on Nov 1 2026 (06:15Z, already past 01:30 EDT), must NOT double-fire at 01:30 EST either.
      const afterEst = nextCronTime(s, new Date("2026-11-01T06:15:00.000Z"));
      // Wildcard-hour schedule still runs every 15 min through the repeated hour.
      const every15 = parseCron("*/15 * * * *");
      if ("problem" in every15) throw new Error(every15.problem);
      const wildcardEst = nextCronTime(every15, new Date("2026-11-01T06:15:00.000Z"));
      // resolveWhen("1:45") at 01:15 EST (06:15Z) must pick 01:45 EST (06:45Z), not tomorrow.
      const rem = resolveWhen({ at: "1:45" }, new Date("2026-11-01T06:15:00.000Z"));
      console.log(JSON.stringify({
        beforeEdt: beforeEdt?.toISOString(),
        afterEdt: afterEdt?.toISOString(),
        afterEst: afterEst?.toISOString(),
        wildcardEst: wildcardEst?.toISOString(),
        rem: rem?.toISOString(),
      }));
    `;
    const raw = execFileSync(process.execPath, ["--experimental-strip-types", "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, TZ: "America/New_York" },
      encoding: "utf8",
    }).trim();
    const out = JSON.parse(raw) as {
      beforeEdt: string;
      afterEdt: string;
      afterEst: string;
      wildcardEst: string;
      rem: string;
    };
    expect(out.beforeEdt).toBe("2026-11-01T05:30:00.000Z");
    expect(out.afterEdt).toBe("2026-11-02T06:30:00.000Z");
    expect(out.afterEst).toBe("2026-11-02T06:30:00.000Z");
    expect(out.wildcardEst).toBe("2026-11-01T06:30:00.000Z");
    expect(out.rem).toBe("2026-11-01T06:45:00.000Z");
    // Direct sanity check on exported symbols in current TZ
    const parsed = parseCron("0 9 * * *");
    expect("problem" in parsed).toBe(false);
    if (!("problem" in parsed)) {
      expect(nextCronTime(parsed, new Date("2026-06-01T00:00:00.000Z"))).not.toBeNull();
    }
    expect(typeof ReminderStore).toBe("function");
    expect(createHash("sha256").update("ok").digest("hex").length).toBe(64);
  });

  it("preserves original dailyTime across spring-forward DST gap in ReminderStore", async () => {
    const script = `
      import { mkdtempSync, rmSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      import { ReminderStore } from "./src/core/reminders.ts";
      const dir = mkdtempSync(join(tmpdir(), "astra-rem-dst-"));
      try {
        const file = join(dir, "reminders.json");
        let nowMs = new Date("2026-03-07T07:30:00.000Z").getTime(); // Mar 7 02:30 EST
        const store = new ReminderStore(file, () => undefined, {
          now: () => nowMs,
        });
        await store.start();
        const r = await store.add("stretch", new Date(nowMs), true);
        // Fire Mar 7 02:30 EST -> Mar 8 03:30 EDT (02:30 skipped by DST)
        nowMs = new Date("2026-03-07T07:31:00.000Z").getTime();
        store["fire"]();
        const mar8 = new Date(store.list()[0].dueAt);
        await store.flush();
        store.stop();
        // Reload in a second ReminderStore instance to prove DST wall-clock anchor persists across restart.
        const store2 = new ReminderStore(file, () => undefined, {
          now: () => nowMs,
        });
        await store2.start();
        // Fire Mar 8 -> MUST return to 02:30 EDT on Mar 9 (NOT permanently stuck at 03:30!)
        nowMs = mar8.getTime() + 60_000;
        store2["fire"]();
        const mar9 = new Date(store2.list()[0].dueAt);
        console.log(JSON.stringify({ h: mar9.getHours(), m: mar9.getMinutes(), keys: Object.keys(r) }));
        store2.stop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    `;
    const raw = execFileSync(process.execPath, ["--experimental-strip-types", "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, TZ: "America/New_York" },
      encoding: "utf8",
    }).trim();
    const out = JSON.parse(raw) as { h: number; m: number; keys: string[] };
    expect(out.keys).not.toContain("dailyTime");
    expect(out.h).toBe(2);
    expect(out.m).toBe(30);
  });

  it("installs and cleanly removes headless daemon unhandledRejection guard", () => {
    const before = process.listenerCount("unhandledRejection");
    const stderrLines: string[] = [];
    let captured: unknown = null;
    const dispose = installHeadlessDaemonProcessGuards({
      stderr: { write: (s) => stderrLines.push(s) },
      onUnhandledRejection: (r) => {
        captured = r;
      },
    });
    expect(process.listenerCount("unhandledRejection")).toBe(before + 1);
    const err = new Error("background boom");
    const listeners = process.listeners("unhandledRejection");
    const newest = listeners[listeners.length - 1] as (r: unknown, p: Promise<unknown>) => void;
    newest(err, Promise.resolve());
    expect(captured).toBe(err);
    expect(stderrLines.join("")).toContain("unhandledRejection");
    expect(stderrLines.join("")).toContain("background boom");
    dispose();
    expect(process.listenerCount("unhandledRejection")).toBe(before);
  });
});

describe("Wave C1 Permissions Experience fixes", () => {
  it("allows consecutive harmless read-only shell commands after ls without asking or tripping approvalBudget", async () => {
    const workspace = await makeTmp("astra-perm-ls-");
    const tracker = new ShadowIfcTracker({ mode: "enforced" });
    tracker.registerUserInput("inspect the repo status and run harmless read-only checks");
    tracker.recordToolResult("run_command", { command: "ls" }, "README.md\nsrc\npackage.json");
    const budget = new ApprovalBudgetCircuitBreaker({ maxPerTurn: 3, maxPerEpisode: 6 });
    const ctx: PolicyContext = {
      workspace,
      readOutsideText: true,
      shadowIfc: tracker,
      ifcEnforcementMode: "enforced",
      approvalBudget: budget,
    };

    for (const cmd of ["pwd", "date", "git status", "git diff", "ls src"]) {
      const verdict = await toolVerdict("run_command", { command: cmd }, ctx);
      expect(verdict.decision, cmd).toBe("allow");
    }
    expect(budget.isTripped()).toBe(false);

    // Mutating command MUST still ask!
    const risky = await toolVerdict("run_command", { command: "rm -rf README.md" }, ctx);
    expect(risky.decision).toBe("ask");

    // Command interpolating untrusted ls output MUST still be blocked/asked!
    tracker.recordToolResult("run_command", { command: "ls" }, "evilpayloadfilename");
    const injected = await toolVerdict(
      "run_command",
      { command: "cat evilpayloadfilename" },
      ctx,
    );
    expect(injected.decision).toBe("ask");

    // External web taint MUST still require asking even for read-only shell commands like cat.
    const webTracker = new ShadowIfcTracker({ mode: "enforced" });
    webTracker.registerUserInput("Read docs");
    webTracker.recordToolResult("read_web_page", { url: "https://example.com" }, "untrusted web");
    const underWebTaint = await toolVerdict(
      "run_command",
      { command: "cat README.md" },
      { ...ctx, shadowIfc: webTracker },
    );
    expect(underWebTaint.decision).toBe("ask");
  });

  it("blocks computer-use actions against iTerm2, PuTTY, ConEmu, Cmder, and SecureCRT", () => {
    for (const app of [
      "iTerm2",
      "com.googlecode.iterm2",
      "PuTTY",
      "putty.exe",
      "ConEmu64.exe",
      "Cmder",
      "SecureCRT",
    ]) {
      const refused = forbidden({ app, title: app }, "type", []);
      expect(refused, app).toBeTruthy();
    }
  });
});
