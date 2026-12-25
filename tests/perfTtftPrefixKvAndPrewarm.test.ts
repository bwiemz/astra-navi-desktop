import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Brain } from "../src/core/brain.ts";
import {
  buildBrainSlot0PrewarmSpecHelper,
  selectFittingToolsHelper,
  type FittingToolsState,
} from "../src/core/brain/brainPromptAssembly.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  SessionKvPrefixStabilizer,
  splitStaticSystemPrefix,
} from "../src/core/contextFolding.ts";
import { LocalEmbedder, type Extractor } from "../src/core/embedder.ts";
import {
  buildManagedLlamaServerArgs,
  CHAT_SLOT_ID,
  createWordLogitBiasCarrier,
  FIRST_PERSON_WORDS,
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  type ManagedLlamaSessionPromptOptions,
} from "../src/core/llamaServerBackend.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  OpenAiCompatibleSession,
  openAiSideQuestionOutcome,
  type OpenAiToolSpec,
} from "../src/core/openaiBackend.ts";
import { buildSystemPrompt } from "../src/core/persona.ts";
import {
  buildThinkingChatTemplateKwargs,
  detectThinkingTemplateFamily,
  doesThinkingStepShiftSystemPrefix,
  isEffortInSystemPrefixModel,
} from "../src/core/thinkingTemplateControl.ts";
import { defineChatSessionFunction } from "../src/core/toolFunction.ts";
import { CORE_TOOLS, orderToolsForKvPrefix } from "../src/core/toolRouter.ts";
import { routeTestTimeCompute, Slot0ThinkingFlushGuard } from "../src/core/ttcRouter.ts";

class FakeLlamaChild extends EventEmitter {
  readonly stderr = new Readable({ read() {} });
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill(sig: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false;
    this.signalCode = sig;
    this.exitCode = 0;
    this.emit("exit", 0, sig);
    this.emit("close", 0, sig);
    return true;
  }
}

const MODERN_HELP = [
  "llama-server options:",
  "  --jinja",
  "  --cache-ram N",
  "  -np, --parallel N",
  "  --kv-unified",
  "  --reasoning-budget N",
  "  --reasoning-budget-message STR",
  "  --ctx-checkpoints N",
  "  --mmproj FNAME",
  "  -ctk, --cache-type-k TYPE",
  "  -ctv, --cache-type-v TYPE",
  "  -fa, --flash-attn",
].join("\n");

const cleanups: (() => Promise<void> | void)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeDummyTool(name: string, description = `Tool ${name}`) {
  return defineChatSessionFunction({
    description,
    params: {
      type: "object",
      properties: {
        value: { type: "string", description: `Input for ${name}` },
      },
    },
    handler: async () => "ok",
  });
}

function commonPrefixRatio(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length);
  let i = 0;
  while (i < minLen && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i / Math.max(1, Math.max(a.length, b.length));
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("Track 1: TTFT Acceleration — Canonical KV Prefix, Zero-Waste Pre-LLM, Tokenize Cache, Slot-0 Prewarm & Template-Aware Thinking", () => {
  it("(a) preserves byte-identical static prefix and canonical core-first tool order (>= 95% shared prefix ratio) across multi-turn volatile context shifts", async () => {
    const baseSystem = buildSystemPrompt(
      {
        osName: "Linux",
        desktop: "KDE",
        userName: "owner",
        home: "/workspace/home",
        workspace: "/workspace/project",
        commands: new Set(),
      },
      "",
      "en",
      42,
    );

    const allBuiltInAndDynamic = {
      // Deliberately scrambled registration order (mirroring agentTools.ts interleaving)
      read_file: makeDummyTool("read_file"),
      search_connectors: makeDummyTool("search_connectors"),
      remember: makeDummyTool("remember"),
      forget: makeDummyTool("forget"),
      recall: makeDummyTool("recall"),
      open_app: makeDummyTool("open_app"),
      find_files: makeDummyTool("find_files"),
      write_file: makeDummyTool("write_file"),
      ship_status: makeDummyTool("ship_status"),
      edit_file: makeDummyTool("edit_file"),
      web_search: makeDummyTool("web_search"),
      read_web_page: makeDummyTool("read_web_page"),
      run_command: makeDummyTool("run_command"),
      calculate: makeDummyTool("calculate"),
      set_reminder: makeDummyTool("set_reminder"),
      "mcp:calendar.list_events": makeDummyTool("mcp:calendar.list_events", "List calendar events"),
      "plugin:weather.forecast": makeDummyTool("plugin:weather.forecast", "Forecast weather"),
      "workflow:cleanup_downloads": makeDummyTool("workflow:cleanup_downloads", "Clean downloads"),
    };

    const canonicalAll = orderToolsForKvPrefix(Object.keys(allBuiltInAndDynamic));
    // All 8 CORE_TOOLS occupy exact indices 0..7, followed by non-core built-ins, then dynamic tail
    expect(canonicalAll.slice(0, CORE_TOOLS.length)).toEqual([...CORE_TOOLS]);
    const dynamicTail = canonicalAll.slice(canonicalAll.indexOf("plugin:weather.forecast"));
    expect(dynamicTail).toEqual([
      "plugin:weather.forecast",
      "workflow:cleanup_downloads",
      "mcp:calendar.list_events",
    ]);

    // Verify selectFittingToolsHelper keeps CORE_TOOLS at 0..7 across turns with new built-ins & dynamic tools
    const dir = await makeTempDir("astra-t1-fitting-");
    const config = new ConfigStore(join(dir, "config.json"));
    const memory = new MemoryStore(join(dir, "memory.json"));
    const pinnedSet = new Set<string>();
    const pinnedOrder: string[] = [];
    const state: FittingToolsState = {
      offeredFewer: false,
      pickedOut: [],
      pickedFor: null,
      savedTaskPicks: [],
      router: null,
    };

    const turnPrompts = [
      "What is 17 * 23?",
      "Find files named report in workspace",
      "Check ship status and open_app Firefox",
      "Check calendar events on mcp:calendar.list_events",
    ];
    const offeredPerTurn: string[][] = [];
    for (const text of turnPrompts) {
      const selected = await selectFittingToolsHelper({
        deps: {
          config,
          memory,
          environment: {
            osName: "Linux",
            desktop: "KDE",
            userName: "owner",
            home: dir,
            workspace: dir,
            commands: new Set(),
          },
          historyFile: join(dir, "history.json"),
          engine: {} as never,
          emit: () => undefined,
        },
        all: allBuiltInAndDynamic,
        message: { text, spoken: false, event: false },
        pinnedBuiltinSet: pinnedSet,
        pinnedBuiltinOrder: pinnedOrder,
        toolsOfLate: [],
        usedMcpOfLate: [],
        pickedMcpLastTurn: [],
        saidBefore: undefined,
        resolveWorkflowRecorder: () => undefined,
        state,
      });
      offeredPerTurn.push(Object.keys(selected));
    }

    for (const offered of offeredPerTurn) {
      expect(offered.slice(0, CORE_TOOLS.length)).toEqual([...CORE_TOOLS]);
      // Dynamic tools NEVER precede built-ins
      const firstDynamicIdx = offered.findIndex(
        (n) => n.startsWith("plugin:") || n.startsWith("skill:") || n.startsWith("workflow:") || n.startsWith("mcp:"),
      );
      if (firstDynamicIdx !== -1) {
        const laterBuiltin = offered
          .slice(firstDynamicIdx)
          .some(
            (n) =>
              !n.startsWith("plugin:") &&
              !n.startsWith("skill:") &&
              !n.startsWith("workflow:") &&
              !n.startsWith("mcp:"),
          );
        expect(laterBuiltin).toBe(false);
      }
    }

    // Verify SessionKvPrefixStabilizer achieves 100% static prefix identity & >= 95% shared prefix
    // across 5 turns with changing wall-clock timestamps, active window titles, shared ground,
    // reminders, turn budgets, and mid-session <memories> updates!
    const stabilizer = new SessionKvPrefixStabilizer<OpenAiToolSpec>();
    const coreSpecs: OpenAiToolSpec[] = CORE_TOOLS.map((name) => ({
      type: "function",
      function: {
        name,
        description: `Core tool ${name}`,
        parameters: { type: "object", properties: { q: { type: "string" } } },
      },
    }));

    const history: { role: "system" | "user" | "assistant"; content: string }[] = [];
    const serializedPrefixes: string[] = [];
    const stabilizedSystems: string[] = [];

    for (let turn = 0; turn < 5; turn += 1) {
      const turnBaseSystem =
        turn >= 2
          ? buildSystemPrompt(
              {
                osName: "Linux",
                desktop: "KDE",
                userName: "owner",
                home: "/workspace/home",
                workspace: "/workspace/project",
                commands: new Set(),
              },
              `- User prefers dark theme (turn ${turn})`,
              "en",
              42,
            )
          : baseSystem;
      const volatileSystem = [
        turnBaseSystem,
        `Current time: 2026-12-21 09:0${turn}:1${turn} UTC`,
        `[ship's clock] 09:0${turn} AM`,
        `[on screen] VS Code — file_${turn}.ts`,
        `[shared ground] delta_${turn}`,
        `[rapport] warm_${turn}`,
        `[turn budget] ${12 - turn} steps remaining`,
        `Active reminders: standup in ${15 - turn}m`,
      ].join("\n");

      const turnMessages = [
        { role: "system" as const, content: volatileSystem },
        ...history,
        { role: "user" as const, content: `Turn ${turn}: quick check ${turn}` },
      ];
      // Deliberately reverse input tool order on odd turns to prove stabilizer enforces canonical core-first order
      const inputTools = turn % 2 === 1 ? [...coreSpecs].reverse() : coreSpecs;
      const out = stabilizer.stabilize({
        messages: turnMessages,
        tools: inputTools,
        allowTools: true,
      });

      expect(out.tools.map((t) => t.function.name)).toEqual([...CORE_TOOLS]);
      const sysContent = String(out.messages[0]?.content ?? "");
      stabilizedSystems.push(sysContent);
      // Volatile per-turn fields must be stripped from messages[0] and relocated onto the user turn
      // (while static persona instructions mentioning `[on screen]` stay 100% intact).
      expect(sysContent).not.toContain(`09:0${turn}:1${turn}`);
      expect(sysContent).not.toContain(`VS Code — file_${turn}.ts`);
      expect(sysContent).not.toContain(`delta_${turn}`);
      expect(sysContent).not.toContain(`warm_${turn}`);
      expect(sysContent).not.toContain(`${12 - turn} steps remaining`);
      expect(sysContent).not.toContain(`Active reminders:`);

      const prefixStr = `${JSON.stringify(out.tools)}\0${sysContent}`;
      serializedPrefixes.push(prefixStr);

      if (turn > 0) {
        expect(out.staticPrefixHit).toBe(true);
        const firstPrefix = serializedPrefixes[0] ?? "";
        expect(commonPrefixRatio(firstPrefix, prefixStr)).toBe(1);
        expect(out.stepReuseRatio).toBeGreaterThanOrEqual(0.95);
      }

      history.push(
        { role: "user", content: `Turn ${turn}: quick check ${turn}` },
        { role: "assistant", content: `[[neutral]] Confirmed turn ${turn}.` },
      );
    }

    // All 5 turns share 100% byte-identical messages[0]
    expect(new Set(stabilizedSystems).size).toBe(1);
    const metrics = stabilizer.getMetrics();
    expect(metrics.staticPrefixHitRate).toBe(1);
    expect(metrics.estimatedKvReuseRatio).toBeGreaterThanOrEqual(0.95);
    expect(metrics.dynamicLinesRelocated).toBeGreaterThanOrEqual(25);
  });

  it("(b) calls POST /tokenize at most once per unique word per loaded model instance (parallel + concurrent dedup + 0 redundant per-turn calls)", async () => {
    const dir = await makeTempDir("astra-t1-tokenize-");
    const fakeBin = join(dir, "llama-server");
    const fakeModel = join(dir, "Qwen3.5-9B-Q4_K_M.gguf");
    await writeFile(fakeBin, "#!/bin/sh\n", "utf8");
    await writeFile(fakeModel, Buffer.alloc(1024));

    let spawnedApiKey = "";
    const tokenizeCalls: string[] = [];
    let maxConcurrentTokenize = 0;
    let activeTokenize = 0;
    const tokenIds: Record<string, number[]> = {
      " I": [358],
      I: [40],
      " My": [3092],
      My: [5159],
      " my": [856],
      " myself": [7182],
      " me": [757],
    };

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${spawnedApiKey}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        if (req.url === "/tokenize") {
          activeTokenize += 1;
          maxConcurrentTokenize = Math.max(maxConcurrentTokenize, activeTokenize);
          const content = String(body["content"] ?? "");
          tokenizeCalls.push(content);
          setTimeout(() => {
            activeTokenize -= 1;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ tokens: tokenIds[content] ?? [10, 20] }));
          }, 15);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "[[neutral]] Astra acknowledges." } }],
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(() => {
      server.closeAllConnections?.();
      return new Promise<void>((r) => server.close(() => r()));
    });

    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        modelId: "Qwen3.5-9B-Q4_K_M",
        firstPersonBias: true,
      },
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(MODERN_HELP, bin, 1),
      allocatePort: async () => port,
      spawnImpl: (_cmd, args) => {
        spawnedApiKey = args[args.indexOf("--api-key") + 1] ?? "";
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    const conn = await backend.ensureStarted();

    // Concurrent calls for FIRST_PERSON_WORDS deduplicate into ONE parallel batch (no serial loop, no duplicates)
    const [biasA, biasB, biasReordered] = await Promise.all([
      backend.resolveWordLogitBias(conn, FIRST_PERSON_WORDS),
      backend.resolveWordLogitBias(conn, FIRST_PERSON_WORDS),
      backend.resolveWordLogitBias(conn, [...FIRST_PERSON_WORDS].reverse()),
    ]);

    expect(tokenizeCalls).toHaveLength(FIRST_PERSON_WORDS.length);
    expect(maxConcurrentTokenize).toBeGreaterThan(1);
    expect(biasA).toEqual(biasB);
    expect(biasA).toEqual(biasReordered);
    expect(biasA).toEqual({
      "358": -4,
      "40": -4,
      "3092": -3,
      "5159": -3,
      "856": -2.5,
      "7182": -3,
      "757": -1.5,
    });

    // Multi-turn chat steps + subset bias carrier must cause 0 additional /tokenize round trips!
    const session = backend.createSession({
      taskId: "tok-cache-test",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt: "You are Astra Navi.",
    });
    const carrier = createWordLogitBiasCarrier(FIRST_PERSON_WORDS.slice(0, 3));
    await session.prompt("First turn", { budgets: { thoughtTokens: 0 }, tokenBias: () => carrier });
    await session.prompt("Second turn", { budgets: { thoughtTokens: 0 } });
    await session.prompt("Third turn", { budgets: { thoughtTokens: 0 } });
    expect(tokenizeCalls).toHaveLength(FIRST_PERSON_WORDS.length);

    // Stopping and restarting the server loads a fresh model instance and cleanly re-tokenizes once
    await backend.stop();
    const conn2 = await backend.ensureStarted();
    await backend.resolveWordLogitBias(conn2, FIRST_PERSON_WORDS);
    expect(tokenizeCalls).toHaveLength(FIRST_PERSON_WORDS.length * 2);
  });

  it("(c) fires abort-safe slot-0 KV prewarm cleanly without blocking boot, writing disk files, or leaking plaintext, and aborts on active user turn", async () => {
    const dir = await makeTempDir("astra-t1-prewarm-");
    const dataDir = join(dir, "sealed-data");
    const fakeBin = join(dir, "llama-server");
    const fakeModel = join(dir, "Qwen3.5-9B-Q4_K_M.gguf");
    await writeFile(fakeBin, "#!/bin/sh\n", "utf8");
    await writeFile(fakeModel, Buffer.alloc(1024));

    let spawnedApiKey = "";
    const seenCompletions: Record<string, unknown>[] = [];
    const seenTokenize: string[] = [];
    let holdPrewarmRequest = false;
    let prewarmAbortedOnServer = false;
    let releasePrewarmCheck: (() => void) | null = null;
    const prewarmRequestArrived = new Promise<void>((resolve) => {
      releasePrewarmCheck = resolve;
    });

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${spawnedApiKey}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        if (req.url === "/tokenize") {
          seenTokenize.push(String(body["content"] ?? ""));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ tokens: [42] }));
          return;
        }
        seenCompletions.push(body);
        if (holdPrewarmRequest && body["max_tokens"] === 1) {
          releasePrewarmCheck?.();
          req.on("close", () => {
            if (!res.writableEnded) prewarmAbortedOnServer = true;
          });
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "." } }],
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(() => {
      server.closeAllConnections?.();
      return new Promise<void>((r) => server.close(() => r()));
    });

    let handsOffFlag = false;
    const prewarmSpec = buildBrainSlot0PrewarmSpecHelper({
      handsOff: false,
      leavesMachine: false,
      instructions: "You are Astra Navi.\nCurrent time: 12:34:56\nStay concise.",
      tools: {
        find_files: makeDummyTool("find_files"),
        read_file: makeDummyTool("read_file"),
        remember: makeDummyTool("remember"),
        calculate: makeDummyTool("calculate"),
      },
    });
    expect(prewarmSpec).not.toBeNull();
    expect(prewarmSpec?.systemPrompt).not.toContain("Current time: 12:34:56");
    expect(
      (prewarmSpec?.tools as OpenAiToolSpec[] | undefined)?.map((t) => t.function.name),
    ).toEqual(["remember", "calculate", "read_file", "find_files"]);

    // Hands-Off returns null immediately
    expect(
      buildBrainSlot0PrewarmSpecHelper({
        handsOff: true,
        leavesMachine: false,
        instructions: "You are Astra Navi.",
        tools: {},
      }),
    ).toBeNull();

    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        modelId: "Qwen3.5-9B-Q4_K_M",
        dataDir,
      },
      isHandsOff: () => handsOffFlag,
      slot0PrewarmProvider: () => prewarmSpec,
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(MODERN_HELP, bin, 1),
      allocatePort: async () => port,
      spawnImpl: (_cmd, args) => {
        spawnedApiKey = args[args.indexOf("--api-key") + 1] ?? "";
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    // Boot triggers non-blocking slot-0 prewarm + /tokenize warmup automatically
    await backend.ensureStarted();
    await vi.waitFor(() => {
      expect(seenCompletions.length).toBe(1);
      expect(seenTokenize).toHaveLength(FIRST_PERSON_WORDS.length);
      expect(backend.getLastPrewarmedPrefixFingerprint()).toMatch(/^[0-9a-f]{16}$/);
    });

    expect(seenCompletions[0]?.["id_slot"]).toBe(CHAT_SLOT_ID);
    expect(seenCompletions[0]?.["cache_prompt"]).toBe(true);
    expect(seenCompletions[0]?.["max_tokens"]).toBe(1);
    expect(seenCompletions[0]?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });

    // Repeat prewarm with identical prefix is deduplicated (`already-warm`, 0 extra HTTP requests)
    const second = await backend.prewarmSlot0Prefix(prewarmSpec);
    expect(second.warmed).toBe(true);
    expect(second.skippedReason).toBe("already-warm");
    expect(seenCompletions.length).toBe(1);

    // Hands-Off strictly blocks prewarm
    handsOffFlag = true;
    const blocked = await backend.prewarmSlot0Prefix(prewarmSpec, { force: true });
    expect(blocked.warmed).toBe(false);
    expect(blocked.skippedReason).toBe("hands-off");
    handsOffFlag = false;

    // Zero disk writes in sealed dataDir (100% RAM-only prewarm)
    const dirFiles = await readdir(dir);
    expect(dirFiles.sort()).toEqual(["Qwen3.5-9B-Q4_K_M.gguf", "llama-server"]);

    // Active real chat turn immediately aborts an in-flight prewarm without hanging
    holdPrewarmRequest = true;
    const pendingPrewarm = backend.prewarmSlot0Prefix(
      { systemPrompt: "You are Astra Navi updated.", tools: prewarmSpec?.tools },
      { force: true, warmTokenize: false },
    );
    await prewarmRequestArrived;
    backend.beginActiveTurn("chat");
    const abortedResult = await pendingPrewarm;
    backend.endActiveTurn("chat");
    expect(abortedResult.warmed).toBe(false);
    expect(abortedResult.skippedReason).toBe("aborted");
    await vi.waitFor(() => {
      expect(prewarmAbortedOnServer).toBe(true);
    });

    // Also verify Brain.buildPrewarmPrefixSpec() wires cleanly with canonical core tools & 0 disk writes
    const brainDir = await makeTempDir("astra-t1-brain-prewarm-");
    const brainConfig = new ConfigStore(join(brainDir, "config.json"));
    const brainMemory = new MemoryStore(join(brainDir, "memory.json"));
    const brain = new Brain({
      config: brainConfig,
      memory: brainMemory,
      environment: {
        osName: "Linux",
        desktop: "KDE",
        userName: "owner",
        home: brainDir,
        workspace: join(brainDir, "ws"),
        commands: new Set(),
      },
      historyFile: join(brainDir, "history.json"),
      engine: {
        effectiveLocality: () => ({
          provider: "local-llama",
          scope: "local-loopback",
          host: "127.0.0.1:8080",
          leavesMachine: false,
          label: "Local",
        }),
        getHistory: () => [],
        setHistory: () => undefined,
      } as never,
      emit: () => undefined,
    });
    const brainSpec = await brain.buildPrewarmPrefixSpec();
    expect(brainSpec).not.toBeNull();
    const brainToolNames = (brainSpec?.tools as OpenAiToolSpec[] | undefined)?.map(
      (t) => t.function.name,
    );
    expect(brainToolNames?.slice(0, 6)).toEqual(CORE_TOOLS.slice(0, 6));
    expect(await readdir(brainDir)).toEqual([]);
  });

  it("(d) sends template-aware thinking/reasoning_effort kwargs (Muse-Glimmer-1.5 low + 400/422 fallback, Qwen3.8 medium, Qwen4 slot-1 pre-arm, Qwen3.5 enable_thinking)", async () => {
    // 1. Pure template family detection & kwargs matrix
    expect(detectThinkingTemplateFamily("Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf")).toBe(
      "muse_glimmer_reasoning_effort",
    );
    expect(detectThinkingTemplateFamily("Qwen4-35B-A3B-IQ4_XS.gguf")).toBe(
      "qwen4_reasoning_effort",
    );
    expect(detectThinkingTemplateFamily("Qwen3.8-27B-UD-Q4_K_M.gguf")).toBe(
      "qwen38_reasoning_effort",
    );
    expect(detectThinkingTemplateFamily("Qwen3.5-9B-Q4_K_M.gguf")).toBe("enable_thinking");

    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
        enableThinking: false,
      }),
    ).toEqual({ reasoning_effort: "low" });
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
        enableThinking: true,
        ttcTier: "short_think",
        thoughtTokens: 128,
      }),
    ).toEqual({ reasoning_effort: "medium" });
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
        enableThinking: true,
        ttcTier: "short_think",
        thoughtTokens: 256,
      }),
    ).toEqual({ reasoning_effort: "medium" });
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
        enableThinking: true,
        ttcTier: "deep_verify",
        thoughtTokens: 512,
      }),
    ).toEqual({ reasoning_effort: "medium" });

    // Qwen3.8: short_think uses "medium" -> 0 prefix shift with enable_thinking: false!
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Qwen3.8-27B-UD-Q4_K_M.gguf",
        enableThinking: false,
      }),
    ).toEqual({ enable_thinking: false });
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Qwen3.8-27B-UD-Q4_K_M.gguf",
        enableThinking: true,
        ttcTier: "short_think",
      }),
    ).toEqual({ enable_thinking: true, reasoning_effort: "medium" });
    expect(
      doesThinkingStepShiftSystemPrefix({
        modelHint: "Qwen3.8-27B-UD-Q4_K_M.gguf",
        enableThinking: true,
        ttcTier: "short_think",
      }),
    ).toBe(false);
    expect(
      doesThinkingStepShiftSystemPrefix({
        modelHint: "Qwen3.8-27B-UD-Q4_K_M.gguf",
        enableThinking: true,
        ttcTier: "deep_verify",
      }),
    ).toBe(true);

    // Qwen4: effort is at token #4 -> pre-arm isolation from Turn 1
    expect(isEffortInSystemPrefixModel("Qwen4-35B-A3B-IQ4_XS.gguf")).toBe(true);
    expect(isEffortInSystemPrefixModel("Qwen3.5-9B-Q4_K_M.gguf")).toBe(false);
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Qwen4-35B-A3B-IQ4_XS.gguf",
        enableThinking: false,
      }),
    ).toEqual({ enable_thinking: false });
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Qwen4-35B-A3B-IQ4_XS.gguf",
        enableThinking: true,
        ttcTier: "short_think",
      }),
    ).toEqual({ reasoning_effort: "low" });
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Qwen4-35B-A3B-IQ4_XS.gguf",
        enableThinking: true,
        ttcTier: "deep_verify",
      }),
    ).toEqual({ reasoning_effort: "high" });

    // Trivial greetings and trivial small addition stay no_think even when noisy embedding matches occur,
    // while non-trivial calculation & debugging escalate to short_think so `calculate` is invoked reliably.
    expect(
      routeTestTimeCompute({
        text: "hi there",
        spoken: false,
        matchedToolCount: 2,
        offeredToolNames: ["operate", "listen_to_pc", "notifications"],
      }).tier,
    ).toBe("no_think");
    expect(
      routeTestTimeCompute({
        text: "What is 12 + 8?",
        spoken: false,
        matchedToolCount: 3,
        offeredToolNames: ["operate", "calculate", "search_connectors", "ship_status"],
      }).tier,
    ).toBe("no_think");
    expect(
      routeTestTimeCompute({
        text: "What is 1499 times 0.85?",
        spoken: false,
      }).tier,
    ).toBe("short_think");
    expect(
      routeTestTimeCompute({
        text: "Debug why this async mutex deadlocks on shutdown.",
        spoken: false,
      }).tier,
    ).toBe("short_think");

    // 3-slot stateless isolation preserves slot 1 for isolated thinking
    const guard3 = new Slot0ThinkingFlushGuard("auto");
    expect(guard3.selectSlotForStatelessVerifier(3)).toBe(2);
    expect(guard3.selectSlotForStatelessVerifier(2)).toBe(1);
    expect(guard3.selectSlotForStatelessVerifier(1)).toBe(0);

    // 2. Live ManagedLlamaServerBackend mock for Muse-Glimmer-1.5: sends reasoning_effort: "low"
    //    on no_think + "medium" on short_think + clean HTTP 422 fallback when template rejects kwargs!
    const dir = await makeTempDir("astra-t1-muse-");
    const fakeBin = join(dir, "llama-server");
    const museModel = join(dir, "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf");
    const qwen4Model = join(dir, "Qwen4-35B-A3B-IQ4_XS.gguf");
    await writeFile(fakeBin, "#!/bin/sh\n", "utf8");
    await writeFile(museModel, Buffer.alloc(1024));
    await writeFile(qwen4Model, Buffer.alloc(1024));

    let spawnedApiKey = "";
    const museBodies: Record<string, unknown>[] = [];
    let rejectReasoningEffortOnce = false;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${spawnedApiKey}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        museBodies.push(body);
        if (rejectReasoningEffortOnce && body["chat_template_kwargs"]) {
          rejectReasoningEffortOnce = false;
          res.writeHead(422, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Unsupported reasoning_effort in chat_template_kwargs" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "[[neutral]] Fast Muse reply." } }],
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(() => {
      server.closeAllConnections?.();
      return new Promise<void>((r) => server.close(() => r()));
    });

    const museBackend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: museModel,
        modelId: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL",
        supportsThinking: true,
      },
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(MODERN_HELP, bin, 1),
      allocatePort: async () => port,
      spawnImpl: (_cmd, args) => {
        spawnedApiKey = args[args.indexOf("--api-key") + 1] ?? "";
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => museBackend.dispose());

    const museSession = museBackend.createSession({
      taskId: "muse-test",
      modelId: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL",
      systemPrompt: "You are Astra.",
    });

    await museSession.prompt("Quick hello", { budgets: { thoughtTokens: 0 } });
    expect(museBodies[0]?.["chat_template_kwargs"]).toEqual({ reasoning_effort: "low" });

    await museSession.prompt("Plan refactor", {
      budgets: { thoughtTokens: 256 },
      ttcTier: "short_think",
    } as ManagedLlamaSessionPromptOptions);
    expect(museBodies[1]?.["chat_template_kwargs"]).toEqual({ reasoning_effort: "medium" });

    await museSession.prompt("Verify production migration carefully", {
      budgets: { thoughtTokens: 512 },
      ttcTier: "deep_verify",
    } as ManagedLlamaSessionPromptOptions);
    expect(museBodies[2]?.["chat_template_kwargs"]).toEqual({ reasoning_effort: "medium" });

    // HTTP 422 rejecting reasoning_effort triggers clean retry without chat_template_kwargs
    rejectReasoningEffortOnce = true;
    const recovered = await museSession.prompt("Retry fallback", { budgets: { thoughtTokens: 0 } });
    expect(recovered).toBe("[[neutral]] Fast Muse reply.");
    expect(museBodies[3]?.["chat_template_kwargs"]).toEqual({ reasoning_effort: "low" });
    expect(museBodies[4]?.["chat_template_kwargs"]).toBeUndefined();

    await museBackend.dispose();

    // 3. Qwen4 live slot isolation pre-armed from Turn 1 (0 slot-0 flushes!)
    const qwen4Bodies: Record<string, unknown>[] = [];
    const qwen4Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${spawnedApiKey}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        qwen4Bodies.push(body);
        const isDecide = JSON.stringify(body["messages"] ?? "").includes("binary verifier");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: isDecide ? '{"claimed": 0.0}' : "[[neutral]] Qwen4 reply.",
                },
              },
            ],
            timings: { cache_n: 3800, prompt_n: 40, prompt_ms: 12 },
          }),
        );
      });
    });
    await new Promise<void>((r) => qwen4Server.listen(0, "127.0.0.1", r));
    const qwen4Port = (qwen4Server.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => qwen4Server.close(() => r())));

    const qwen4Backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: qwen4Model,
        modelId: "Qwen4-35B-A3B-IQ4_XS",
        parallelSlots: 3,
        supportsThinking: true,
        thinkingSlotPolicy: "auto",
      },
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(MODERN_HELP, bin, 1),
      allocatePort: async () => qwen4Port,
      spawnImpl: (_cmd, args) => {
        spawnedApiKey = args[args.indexOf("--api-key") + 1] ?? "";
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => qwen4Backend.dispose());

    const qwen4Session = qwen4Backend.createSession({
      taskId: "qwen4-test",
      modelId: "Qwen4-35B-A3B-IQ4_XS",
      systemPrompt: "You are Astra.",
    });

    await qwen4Session.prompt("Fast turn", { budgets: { thoughtTokens: 0 }, preferredSlotId: 0 } as ManagedLlamaSessionPromptOptions);
    await qwen4Session.prompt("Compact thinking turn", { budgets: { thoughtTokens: 128 }, ttcTier: "short_think", preferredSlotId: 0 } as ManagedLlamaSessionPromptOptions);
    await qwen4Session.prompt("Thinking turn", { budgets: { thoughtTokens: 256 }, ttcTier: "short_think", preferredSlotId: 0 } as ManagedLlamaSessionPromptOptions);
    await qwen4Session.decide({ claimed: { instruction: "Acted?" } });

    expect(qwen4Bodies[0]?.["id_slot"]).toBe(0);
    expect(qwen4Bodies[0]?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(qwen4Bodies[1]?.["id_slot"]).toBe(1);
    expect(qwen4Bodies[1]?.["chat_template_kwargs"]).toEqual({
      reasoning_effort: "low",
    });
    expect(qwen4Bodies[2]?.["id_slot"]).toBe(1);
    expect(qwen4Bodies[2]?.["chat_template_kwargs"]).toEqual({
      reasoning_effort: "high",
    });
    // On 3-slot Qwen4 server, stateless decide() uses slot 2 (keeping slot 0 AND slot 1 warm!)
    expect(qwen4Bodies[3]?.["id_slot"]).toBe(2);
    expect(qwen4Bodies[3]?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(qwen4Backend.getSlot0FlushGuardSnapshot().slot0FlushCount).toBe(0);

    // 4. OpenAiCompatibleSession & openAiSideQuestionOutcome also send reasoning_effort: "low" for Muse-Glimmer-1.5
    const oaiBodies: Record<string, unknown>[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      oaiBodies.push(parsed);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"claimed": 0.0}' } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const oaiSession = new OpenAiCompatibleSession(
      {
        provider: "openai-compatible",
        preset: "llama-server",
        baseUrl: "http://127.0.0.1:18080/v1",
        model: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL",
        apiKey: "",
      },
      "You are Astra.",
      mockFetch,
      16_384,
    );
    await oaiSession.prompt("hi");
    await oaiSession.decide({ claimed: { instruction: "Acted?" } });
    await openAiSideQuestionOutcome(
      {
        provider: "openai-compatible",
        preset: "llama-server",
        baseUrl: "http://127.0.0.1:18080/v1",
        model: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL",
        apiKey: "",
      },
      "Summarize briefly.",
      "Hello",
      undefined,
      mockFetch,
    );

    expect(oaiBodies).toHaveLength(3);
    for (const body of oaiBodies) {
      expect(body["chat_template_kwargs"]).toEqual({ reasoning_effort: "low" });
    }

    // Confirm buildManagedLlamaServerArgs untouched & still valid
    const built = buildManagedLlamaServerArgs({
      config: { enabled: true, modelPath: qwen4Model, modelId: "Qwen4-35B-A3B-IQ4_XS" },
      port: 18099,
      apiKey: "test-key",
      capabilities: parseLlamaServerHelpOutput(MODERN_HELP, fakeBin, 1),
    });
    expect(built.args).toContain("--jinja");
  });

  it("(e) deduplicates concurrent single-query ONNX embedder calls across ToolRouter + Recall and clears cache on dispose", async () => {
    const dir = await makeTempDir("astra-t1-embedder-");
    let extractCalls = 0;
    const embedder = new LocalEmbedder(dir, {
      idleEvictMs: 0,
      loader: async () => {
        const fn: Extractor = async (texts: string[]) => {
          extractCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          const data = new Float32Array(texts.length * 4);
          for (let i = 0; i < texts.length; i += 1) {
            data[i * 4] = 0.6;
            data[i * 4 + 1] = 0.8;
          }
          return { dims: [texts.length, 4], data };
        };
        return fn;
      },
    });

    // Two concurrent callers (e.g., ToolRouter.route + Recall.relevant) share ONE ONNX call!
    const [r1, r2] = await Promise.all([
      embedder.embed(["check my downloads folder"], "query"),
      embedder.embed(["check my downloads folder"], "query"),
    ]);
    expect(extractCalls).toBe(1);
    expect(r1[0]).toEqual(r2[0]);
    // Defensive copy: mutating caller result must not corrupt cache
    if (r1[0]) r1[0][0] = 999;

    const [r3] = await embedder.embed(["check my downloads folder"], "query");
    expect(extractCalls).toBe(1);
    expect(r3?.[0]).toBeCloseTo(0.6, 5);

    // Dispose clears query cache and reloads cleanly on next embed
    await embedder.dispose();
    await embedder.embed(["check my downloads folder"], "query");
    expect(extractCalls).toBe(2);
    expect(splitStaticSystemPrefix("Base\n[turn budget] 5 steps").staticPrefix).toBe("Base");
  });
});
