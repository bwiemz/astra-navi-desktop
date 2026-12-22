import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LlamaChatSession } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import { Brain } from "../src/core/brain.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { ClusterRoutedChatSession } from "../src/core/clusterChatSession.ts";
import { ConfigStore } from "../src/core/config.ts";
import { withToolAwareContextFit } from "../src/core/contextFit.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { ManagedLlamaServerBackend } from "../src/core/llamaServerBackend.ts";
import { ManagedLlamaChatSession } from "../src/core/llamaServerBackend/chatSession.ts";
import { StdioMcpTransport } from "../src/core/mcpClient.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import { MoodStream } from "../src/core/moodStream.ts";
import {
  OpenAiCompatibleSession,
  openAiModelSupportsTemperature,
  usesOpenAiMaxCompletionTokens,
} from "../src/core/openaiBackend.ts";
import { toolVerdict, TOOLS, type PolicyContext } from "../src/core/permissions.ts";
import { AnthropicAdapter } from "../src/core/providers/anthropic.ts";
import { GeminiAdapter } from "../src/core/providers/gemini.ts";
import { MlxAdapter } from "../src/core/providers/mlx.ts";
import { OpenAiAdapter } from "../src/core/providers/openai.ts";
import type { ProviderAdapter, ProviderCompletionRequest, ProviderResponse } from "../src/core/providers/types.ts";
import { evaluateShadowToolCall, ShadowIfcTracker } from "../src/core/shadowIfc.ts";
import {
  runSharedToolLoop,
  splitRetainedAndSpeculativePreToolText,
} from "../src/core/sharedToolLoop.ts";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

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
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Audit Wave 3 Follow-up (PR #377 review items)", () => {
  it("#8: refuses silent run_command under bare readOutsideText or external taint", async () => {
    const workspace = await makeTmp("astra-w3f-8-");

    // Direct evaluateShadowToolCall with bare readOutsideText and NO sessionTaintLabels MUST ask.
    const bareEval = evaluateShadowToolCall({
      toolName: "run_command",
      args: { command: "ls" },
      turnLockVerdict: "allow",
      context: { workspace, readOutsideText: true },
      sessionTaintLabels: [],
    });
    expect(bareEval.shadowIfcVerdict).toBe("ask");

    // toolVerdict with bare readOutsideText + empty tracker MUST ask even for brew info ./evil.rb / ls.
    const emptyTracker = new ShadowIfcTracker({ mode: "enforced" });
    emptyTracker.registerUserInput("check something");
    const bareCtx: PolicyContext = {
      workspace,
      readOutsideText: true,
      shadowIfc: emptyTracker,
      ifcEnforcementMode: "enforced",
    };
    expect((await toolVerdict("run_command", { command: "ls" }, bareCtx)).decision).toBe("ask");
    expect((await toolVerdict("run_command", { command: "brew info ./evil.rb" }, bareCtx)).decision).toBe("ask");

    // Non-read-only command taint (curl) MUST keep external taint and prompt subsequent ls/pwd.
    const curlTracker = new ShadowIfcTracker({ mode: "enforced" });
    curlTracker.registerUserInput("fetch data");
    curlTracker.recordTaintSignal("outside_text", "public");
    curlTracker.recordToolResult(
      "run_command",
      { command: "curl https://example.com" },
      "hello world",
      { workspace },
      { supersedePendingGenericOutsideText: true },
    );
    const curlCtx: PolicyContext = {
      workspace,
      readOutsideText: true,
      shadowIfc: curlTracker,
      ifcEnforcementMode: "enforced",
    };
    expect((await toolVerdict("run_command", { command: "pwd" }, curlCtx)).decision).toBe("ask");

    // Bare noteOutsideText / recordTaintSignal("outside_text") without supersede MUST ask.
    const extTracker = new ShadowIfcTracker({ mode: "enforced" });
    extTracker.registerUserInput("check files");
    extTracker.recordTaintSignal("outside_text", "public");
    expect(
      (
        await toolVerdict("run_command", { command: "pwd" }, {
          workspace,
          readOutsideText: true,
          shadowIfc: extTracker,
          ifcEnforcementMode: "enforced",
        })
      ).decision,
    ).toBe("ask");
  });

  it("#9: real Brain runs ls then 5 read-only commands with 0 prompts while still prompting on tainted/mutating commands", async () => {
    const root = await makeTmp("astra-w3f-9-");
    const workspace = join(root, "ws");
    const dataDir = join(root, "data");
    await mkdir(workspace, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(workspace, "evilpayload123.txt"), "secret-like note");

    const config = new ConfigStore(join(dataDir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dataDir, "memories.json"));
    await memory.load();

    const permissionPrompts: string[] = [];
    const results: Record<string, string> = {};
    let brainRef: Brain | null = null;
    let mode: "clean" | "tainted_interp" | "mutate" = "clean";

    const mockEngine = {
      getHistory: () => [],
      setHistory: () => undefined,
      renew: () => undefined,
      unload: async () => undefined,
      dispose: async () => undefined,
      meter: () => null,
      countTokens: () => 10,
      brainInfo: async () => ({ label: "test-model" }),
      session: async () => ({
        prompt: async (
          _text: string,
          opts: { functions?: Record<string, { handler: (a: unknown) => Promise<string> }> },
        ) => {
          const runCmd = opts.functions?.[TOOLS.runCommand];
          if (!runCmd) return "no tool";
          if (mode === "clean") {
            for (const cmd of ["ls", "pwd", "date", "whoami", "uname", "ls -a"]) {
              results[cmd] = await runCmd.handler({ command: cmd, why: "read-only inspect" });
            }
          } else if (mode === "tainted_interp") {
            results["ls2"] = await runCmd.handler({ command: "ls", why: "list workspace" });
            results["cat_tainted"] = await runCmd.handler({
              command: "cat evilpayload123.txt",
              why: "read file named by ls output",
            });
          } else {
            results["rm"] = await runCmd.handler({
              command: "rm evilpayload123.txt",
              why: "delete file",
            });
          }
          return "done";
        },
        decide: async () => ({ claimed: { value: 0 } }),
      }),
      anchor: async () => undefined,
      wordBias: () => null,
      refresh: () => undefined,
      restingNow: () => undefined,
      hooks: () => null,
    } as unknown as LocalEngine;

    const env: EnvironmentFacts = {
      userName: "test",
      home: root,
      workspace,
      osName: "Linux",
      desktop: "none",
      commands: new Set(),
    };

    brainRef = new Brain({
      config,
      memory,
      environment: env,
      engine: mockEngine,
      historyFile: join(dataDir, "history.json"),
      emit: (e: BrainEvent) => {
        if (e.type === "permission") {
          permissionPrompts.push(e.request.detail || e.request.title);
          brainRef?.answerPermission(e.request.id, "deny");
        }
      },
    });
    cleanups.push(async () => {
      await brainRef?.dispose();
    });

    // Clean run: ls + 5 consecutive read-only shell commands -> 0 prompts!
    brainRef.send("inspect the workspace");
    await brainRef.whenIdle();
    expect(permissionPrompts).toEqual([]);
    expect(results["ls"]).toContain("evilpayload123.txt");
    expect(results["pwd"]).toBeTruthy();

    // Interpolating untrusted ls output filename into cat MUST prompt!
    permissionPrompts.length = 0;
    mode = "tainted_interp";
    brainRef.send("list files");
    await brainRef.whenIdle();
    expect(permissionPrompts.length).toBeGreaterThanOrEqual(1);
    expect(results["cat_tainted"]).toMatch(/user said no|denied/i);

    // Mutating command after ls MUST prompt!
    permissionPrompts.length = 0;
    mode = "mutate";
    brainRef.send("clean up");
    await brainRef.whenIdle();
    expect(permissionPrompts.length).toBeGreaterThanOrEqual(1);
  });

  it("#10: re-entrant ensureStarted inside runInActiveTurn never self-deadlocks while external restart waits", async () => {
    const dir = await makeTmp("astra-w3f-10-");
    const fakeBin = join(dir, "llama-server");
    const fakeModel = join(dir, "model.gguf");
    await writeFile(fakeBin, "");
    await writeFile(fakeModel, "gguf");

    const spawned: FakeLlamaChild[] = [];
    let portSeq = 22000;
    let modelTag = "v1";
    let ctxSize = 4096;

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
      fetchImpl: async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 }),
    });
    cleanups.push(() => backend.dispose());

    const initial = await backend.ensureStarted();
    expect(initial.modelId).toBe("v1");

    // 1. Re-entrant call while child is alive and config changed returns active conn immediately.
    modelTag = "v2";
    const aliveReentrant = await backend.runInActiveTurn("chat", async () => {
      return await backend.ensureStarted();
    });
    expect(aliveReentrant.modelId).toBe("v1");
    expect(spawned).toHaveLength(1);

    // 2. Re-entrant call after child died mid-turn restarts immediately without self-deadlocking.
    ctxSize = 6144;
    const restarted = await backend.runInActiveTurn("chat", async () => {
      spawned[0]?.kill("SIGKILL");
      return await backend.ensureStarted();
    });
    expect(restarted.modelId).toBe("v2");
    expect(spawned).toHaveLength(2);

    // 3. External ensureStarted() still waits for an active turn to finish before restarting.
    modelTag = "v3";
    ctxSize = 8192;
    let releaseTurn!: () => void;
    const turnHold = new Promise<void>((r) => {
      releaseTurn = r;
    });
    const activeTurnPromise = backend.runInActiveTurn("chat", async () => {
      await turnHold;
    });
    const externalRestart = backend.ensureStarted();
    await new Promise((r) => setTimeout(r, 30));
    expect(spawned).toHaveLength(2);
    releaseTurn();
    await activeTurnPromise;
    const finalConn = await externalRestart;
    expect(finalConn.modelId).toBe("v3");
    expect(spawned).toHaveLength(3);
  });

  it("#11: preserves user question and partial streamed text on mid-stream error across all 6 sessions and allows follow-up", async () => {
    // 1. OpenAiCompatibleSession (with partial text, then 0-token error, then follow-up)
    let oaCall = 0;
    const oaSession = new OpenAiCompatibleSession(
      {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "gpt-4.1",
        apiKey: "",
      },
      "sys",
      async () => {
        oaCall += 1;
        if (oaCall === 1) {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Partial OA"}}]}\n\n',
            'event: error\ndata: {"error":{"message":"oa boom"}}\n\n',
          ]);
        }
        if (oaCall === 2) {
          return makeSseResponse([
            'event: error\ndata: {"error":{"message":"oa zero boom"}}\n\n',
          ]);
        }
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Recovered OA"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    );
    await expect(oaSession.prompt("First OA question")).rejects.toThrow(/oa boom/i);
    await expect(oaSession.prompt("Second OA question")).rejects.toThrow(/oa zero boom/i);
    expect(oaSession.getChatHistory()).toEqual([
      { type: "system", text: "sys" },
      { type: "user", text: "First OA question" },
      { type: "model", response: ["Partial OA"] },
      { type: "user", text: "Second OA question" },
      { type: "model", response: [] },
    ]);
    expect(await oaSession.prompt("Follow-up OA")).toBe("Recovered OA");

    // 2. Anthropic
    let antCall = 0;
    const anthropic = new AnthropicAdapter({
      apiKey: "k",
      fetchImpl: async () => {
        antCall += 1;
        if (antCall === 1) {
          return makeSseResponse([
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Partial Ant"}}\n\n',
            'event: error\ndata: {"type":"error","error":{"message":"ant boom"}}\n\n',
          ]);
        }
        if (antCall === 2) {
          return makeSseResponse([
            'event: error\ndata: {"type":"error","error":{"message":"ant zero"}}\n\n',
          ]);
        }
        return new Response(
          JSON.stringify({ content: [{ type: "text", text: "Recovered Ant" }], stop_reason: "end_turn" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const antSess = anthropic.createSession({ taskId: "t", modelId: "claude-sonnet-4-6", systemPrompt: "sys" });
    await expect(antSess.prompt("Ant Q1")).rejects.toThrow(/ant boom/i);
    await expect(antSess.prompt("Ant Q2")).rejects.toThrow(/ant zero/i);
    expect(antSess.getChatHistory()).toEqual([
      { type: "system", text: "sys" },
      { type: "user", text: "Ant Q1" },
      { type: "model", response: ["Partial Ant"] },
      { type: "user", text: "Ant Q2" },
      { type: "model", response: [] },
    ]);
    expect(await antSess.prompt("Ant Q3")).toBe("Recovered Ant");

    // 3. Gemini
    let gemCall = 0;
    const gemini = new GeminiAdapter({
      apiKey: "k",
      fetchImpl: async () => {
        gemCall += 1;
        if (gemCall === 1) {
          return makeSseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"Partial Gem"}]}}]}\n\n',
            'data: {"error":{"message":"gem boom"}}\n\n',
          ]);
        }
        if (gemCall === 2) {
          return makeSseResponse(['data: {"error":{"message":"gem zero"}}\n\n']);
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "Recovered Gem" }] }, finishReason: "STOP" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const gemSess = gemini.createSession({ taskId: "t", modelId: "gemini-2.5-flash", systemPrompt: "sys" });
    await expect(gemSess.prompt("Gem Q1")).rejects.toThrow(/gem boom/i);
    await expect(gemSess.prompt("Gem Q2")).rejects.toThrow(/gem zero/i);
    expect(gemSess.getChatHistory()).toEqual([
      { type: "system", text: "sys" },
      { type: "user", text: "Gem Q1" },
      { type: "model", response: ["Partial Gem"] },
      { type: "user", text: "Gem Q2" },
      { type: "model", response: [] },
    ]);
    expect(await gemSess.prompt("Gem Q3")).toBe("Recovered Gem");

    // 4. ManagedLlamaChatSession
    let llamaCall = 0;
    const llamaSess = new ManagedLlamaChatSession(
      {
        ensureStarted: async () => ({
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
        }),
        isEffectiveHandsOff: () => false,
        createLoopbackProbeClientConfig: () => null,
        runStatelessVerifier: async () => ({ pass: true, score: 1, issue: "", slotId: 0, ms: 1 }),
        runChatStep: async (_conn, input) => {
          llamaCall += 1;
          if (llamaCall === 1) {
            input.options.onTextChunk?.("Partial Llama");
            throw new Error("llama boom");
          }
          if (llamaCall === 2) {
            throw new Error("llama zero");
          }
          return { text: "Recovered Llama", toolCalls: [] };
        },
        postChatCompletion: async () => new Response("{}", { status: 200 }),
        beginActiveTurn: () => undefined,
        endActiveTurn: () => undefined,
      },
      "m",
      "sys",
    );
    await expect(llamaSess.prompt("Llama Q1")).rejects.toThrow(/llama boom/i);
    await expect(llamaSess.prompt("Llama Q2")).rejects.toThrow(/llama zero/i);
    expect(llamaSess.getChatHistory()).toEqual([
      { type: "system", text: "sys" },
      { type: "user", text: "Llama Q1" },
      { type: "model", response: ["Partial Llama"] },
      { type: "user", text: "Llama Q2" },
      { type: "model", response: [] },
    ]);
    expect(await llamaSess.prompt("Llama Q3")).toBe("Recovered Llama");

    // 5. MlxAdapter
    let mlxCall = 0;
    const mlxAdapter = new MlxAdapter({
      baseUrl: "http://127.0.0.1:8080",
      fetchImpl: async () => {
        mlxCall += 1;
        if (mlxCall === 1) {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Partial MLX"}}]}\n\n',
            'data: {"error":{"message":"mlx boom"}}\n\n',
          ]);
        }
        if (mlxCall === 2) {
          return makeSseResponse(['data: {"error":{"message":"mlx zero"}}\n\n']);
        }
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Recovered MLX"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    });
    const mlxSess = mlxAdapter.createSession({ taskId: "t", modelId: "mlx", systemPrompt: "sys" });
    await expect(mlxSess.prompt("MLX Q1")).rejects.toThrow(/mlx boom/i);
    await expect(mlxSess.prompt("MLX Q2")).rejects.toThrow(/mlx zero/i);
    expect(mlxSess.getChatHistory()).toEqual([
      { type: "system", text: "sys" },
      { type: "user", text: "MLX Q1" },
      { type: "model", response: ["Partial MLX"] },
      { type: "user", text: "MLX Q2" },
      { type: "model", response: [] },
    ]);
    expect(await mlxSess.prompt("MLX Q3")).toBe("Recovered MLX");

    // 6. ClusterRoutedChatSession
    let clusterCall = 0;
    const fakeLocal: ProviderAdapter = {
      id: "local-llama",
      locality: "local-loopback",
      getModelSpec: (id) => ({
        provider: "local-llama",
        modelId: id,
        label: id,
        locality: "local-loopback",
        supportsTools: true,
        supportsVision: false,
        supportsStructuredOutput: false,
        contextWindow: 4096,
      }),
      isAvailable: async () => ({ ok: true }),
      complete: async (req: ProviderCompletionRequest): Promise<ProviderResponse> => {
        clusterCall += 1;
        if (clusterCall === 1) {
          req.onTextChunk?.("Partial Cluster");
          throw new Error("cluster boom");
        }
        if (clusterCall === 2) {
          throw new Error("cluster zero");
        }
        return {
          text: "Recovered Cluster",
          provider: "local-llama",
          modelId: req.modelId ?? "m",
          locality: "local-loopback",
        };
      },
      createSession: () => {
        throw new Error("unused");
      },
    };
    const router = new ModelRouter({ providers: [fakeLocal] });
    const clusterSess = new ClusterRoutedChatSession({
      modelRouter: router,
      taskId: "t-cluster",
      systemPrompt: "sys",
    });
    await expect(clusterSess.prompt("Cluster Q1")).rejects.toThrow(/cluster boom/i);
    await expect(clusterSess.prompt("Cluster Q2")).rejects.toThrow(/cluster zero/i);
    expect(clusterSess.getChatHistory()).toEqual([
      { type: "system", text: "sys" },
      { type: "user", text: "Cluster Q1" },
      { type: "model", response: ["Partial Cluster"] },
      { type: "user", text: "Cluster Q2" },
      { type: "model", response: [] },
    ]);
    expect(await clusterSess.prompt("Cluster Q3")).toBe("Recovered Cluster");
  });

  it("§3-1: retains factual answers while discarding speculative narration on declined tool steps", async () => {
    const split = splitRetainedAndSpeculativePreToolText(
      "[[happy]] The answer is 4. I am deleting your file now.",
    );
    expect(split.retained).toBe("[[happy]] The answer is 4.");
    expect(split.discarded).toContain("deleting your file");

    const emitted: string[] = [];
    const moods: string[] = [];
    const moodStream = new MoodStream({
      text: (d) => emitted.push(d),
      mood: (m) => moods.push(m),
    });
    moodStream.beginVerificationHold();

    let step = 0;
    const res = await runSharedToolLoop({
      functions: {
        risky: {
          description: "risky",
          params: { type: "object", properties: {} },
          handler: async () => "The user said no to this.",
        },
      },
      onTextChunk: (c) => moodStream.push(c),
      onStepTextCommitted: () => moodStream.commitHeldStepBoundary(),
      onDeclinedToolStep: () => moodStream.discardHeldPreToolNarration(),
      executeStep: async () => {
        step += 1;
        if (step === 1) {
          const text = "[[happy]] The answer is 4. I am deleting your file now.";
          moodStream.push(text);
          return {
            text,
            textAlreadyStreamed: true,
            toolCalls: [{ id: "c1", wireName: "risky", argumentsJson: "{}" }],
          };
        }
        const tail = " Stopped before changing the file.";
        moodStream.push(tail);
        return { text: tail, textAlreadyStreamed: true, toolCalls: [] };
      },
      appendToolTurn: () => undefined,
      appendWrapUpPrompt: () => undefined,
    });
    moodStream.commitHold();
    expect(emitted.join("")).toBe("The answer is 4. Stopped before changing the file.");
    expect(emitted.join("")).not.toContain("deleting your file");
    expect(moods).toEqual(["happy"]);
    expect(res.text).toContain("The answer is 4.");
    expect(res.text).not.toContain("deleting your file");

    // Pure factual answer alongside declined tool stays intact without firing discard.
    let discardCount = 0;
    let pureStep = 0;
    const pureRes = await runSharedToolLoop({
      functions: {
        remember: {
          description: "remember",
          params: { type: "object", properties: {} },
          handler: async () => "The user said no to this.",
        },
      },
      onDeclinedToolStep: () => {
        discardCount += 1;
      },
      executeStep: async () => {
        pureStep += 1;
        if (pureStep === 1) {
          return {
            text: "Paris is the capital of France.",
            toolCalls: [{ id: "c1", wireName: "remember", argumentsJson: "{}" }],
          };
        }
        return { text: " Got it, I won't save that.", toolCalls: [] };
      },
      appendToolTurn: () => undefined,
      appendWrapUpPrompt: () => undefined,
    });
    expect(discardCount).toBe(0);
    expect(pureRes.text).toBe("Paris is the capital of France. Got it, I won't save that.");
  });

  it("§3-2: handles truncatedByLength in ClusterRoutedChatSession and in-process withToolAwareContextFit", async () => {
    // 1. ClusterRoutedChatSession continuation + truncation notice
    let clusterStep = 0;
    const fakeLocal: ProviderAdapter = {
      id: "local-llama",
      locality: "local-loopback",
      getModelSpec: (id) => ({
        provider: "local-llama",
        modelId: id,
        label: id,
        locality: "local-loopback",
        supportsTools: false,
        supportsVision: false,
        supportsStructuredOutput: false,
        contextWindow: 4096,
      }),
      isAvailable: async () => ({ ok: true }),
      complete: async (req: ProviderCompletionRequest): Promise<ProviderResponse> => {
        clusterStep += 1;
        if (clusterStep === 1) {
          return {
            text: "Part 1 ",
            provider: "local-llama",
            modelId: req.modelId ?? "m",
            locality: "local-loopback",
            finishReason: "length",
            truncatedByLength: true,
          };
        }
        return {
          text: "Part 2",
          provider: "local-llama",
          modelId: req.modelId ?? "m",
          locality: "local-loopback",
          finishReason: "length",
          truncatedByLength: true,
        };
      },
      createSession: () => {
        throw new Error("unused");
      },
    };
    const router = new ModelRouter({ providers: [fakeLocal] });
    const clusterSess = new ClusterRoutedChatSession({
      modelRouter: router,
      taskId: "t-trunc",
      systemPrompt: "sys",
    });
    const clusterReply = await clusterSess.prompt("write a long story");
    expect(clusterStep).toBe(2);
    expect(clusterReply).toContain("Part 1 ");
    expect(clusterReply).toContain("Part 2");
    expect(clusterReply).toContain("truncated at the output token limit");

    // 2. In-process LlamaChatSession wrapped with withToolAwareContextFit
    let localMetaCalls = 0;
    const chunks: string[] = [];
    const fakeSession = {
      prompt: async () => "unused",
      promptWithMeta: async () => {
        localMetaCalls += 1;
        return {
          response: [],
          responseText: localMetaCalls === 1 ? "First half " : "second half",
          stopReason: "maxTokens" as const,
          remainingGenerationAfterStop: undefined,
        };
      },
      decide: async () => ({}),
    } as unknown as LlamaChatSession;
    const wrapped = withToolAwareContextFit(() => fakeSession);
    const localReply = await wrapped.prompt("long prompt", {
      onTextChunk: (c) => chunks.push(c),
    });
    expect(localMetaCalls).toBe(2);
    expect(localReply).toContain("First half second half");
    expect(localReply).toContain("truncated at the output token limit");
    expect(chunks.join("")).toContain("truncated at the output token limit");
  });

  it("§3-3: backfills legacy daily reminders across spring-forward DST and avoids duplicate fall-back cron runs at 01:05 EST", () => {
    const script = `
      import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      import { parseCron, nextCronTime } from "./src/core/cron.ts";
      import { ReminderStore } from "./src/core/reminders.ts";
      const dir = mkdtempSync(join(tmpdir(), "astra-legacy-dst-"));
      try {
        // Legacy reminders.json WITHOUT dailyTimes map!
        const file = join(dir, "reminders.json");
        writeFileSync(file, JSON.stringify({
          version: 1,
          reminders: [{
            id: "r1",
            text: "legacy meds",
            dueAt: "2026-03-07T07:30:00.000Z", // Mar 7 02:30 EST
            daily: true,
            createdAt: "2026-03-06T07:00:00.000Z",
          }]
        }));
        let nowMs = new Date("2026-03-07T07:31:00.000Z").getTime();
        const store = new ReminderStore(file, () => undefined, { now: () => nowMs });
        await store.start();
        store["fire"](); // Mar 8 03:30 EDT (DST gap)
        const mar8 = new Date(store.list()[0].dueAt);
        nowMs = mar8.getTime() + 60_000;
        store["fire"](); // MUST snap back to Mar 9 02:30 EDT!
        const mar9 = new Date(store.list()[0].dueAt);
        store.stop();

        const s30 = parseCron("30 1 * * *");
        const s55 = parseCron("55 1 * * *");
        if ("problem" in s30 || "problem" in s55) throw new Error("cron parse failed");
        const after0105Est = nextCronTime(s30, new Date("2026-11-01T06:05:00.000Z"));
        const after0101Est = nextCronTime(s55, new Date("2026-11-01T06:01:00.000Z"));
        console.log(JSON.stringify({
          mar9H: mar9.getHours(),
          mar9M: mar9.getMinutes(),
          after0105Est: after0105Est?.toISOString(),
          after0101Est: after0101Est?.toISOString(),
        }));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    `;
    const raw = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, TZ: "America/New_York" },
      encoding: "utf8",
    }).trim();
    const out = JSON.parse(raw) as {
      mar9H: number;
      mar9M: number;
      after0105Est: string;
      after0101Est: string;
    };
    expect(out.mar9H).toBe(2);
    expect(out.mar9M).toBe(30);
    expect(out.after0105Est).toBe("2026-11-02T06:30:00.000Z");
    expect(out.after0101Est).toBe("2026-11-02T06:55:00.000Z");
  });

  it("§3-4: strips provider prefixes for o3/o4/gpt-5 parameter selection in OpenAiAdapter and OpenAiCompatibleSession", async () => {
    expect(usesOpenAiMaxCompletionTokens("openai/o3")).toBe(true);
    expect(usesOpenAiMaxCompletionTokens("openrouter/openai/o3-mini")).toBe(true);
    expect(usesOpenAiMaxCompletionTokens("openai/gpt-5")).toBe(true);
    expect(usesOpenAiMaxCompletionTokens("openai/gpt-4.1")).toBe(false);
    expect(openAiModelSupportsTemperature("openai/o3")).toBe(false);
    expect(openAiModelSupportsTemperature("openai/o3-mini")).toBe(false);
    expect(openAiModelSupportsTemperature("openai/gpt-4.1")).toBe(true);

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
      modelId: "openai/o3",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 120,
      dataClassification: "public",
    });
    await adapter.complete({
      taskId: "t2",
      modelId: "openai/gpt-4.1",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 120,
      dataClassification: "public",
    });
    expect(bodies[0]?.["max_completion_tokens"]).toBe(120);
    expect(bodies[0]?.["max_tokens"]).toBeUndefined();
    expect(bodies[0]?.["temperature"]).toBeUndefined();
    expect(bodies[1]?.["max_tokens"]).toBe(120);
    expect(bodies[1]?.["max_completion_tokens"]).toBeUndefined();

    let sessBody: Record<string, unknown> = {};
    const sess = new OpenAiCompatibleSession(
      {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "openai/o3",
        apiKey: "",
      },
      "sys",
      async (_u, init) => {
        sessBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    );
    await sess.prompt("hi");
    expect(sessBody["max_completion_tokens"]).toBeDefined();
    expect(sessBody["max_tokens"]).toBeUndefined();
    expect(sessBody["temperature"]).toBeUndefined();
  });

  it("§3-5: kills MCP stdio child process promptly when child closes stdin while staying alive", async () => {
    const isRunning = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    };
    const dir = await makeTmp("astra-w3f-mcp-");
    const pidFile = join(dir, "child.pid");
    // On Windows, a still-alive node.exe inherits STD_INPUT_HANDLE and keeps the pipe read end open
    // even after process.stdin.destroy() + fs.closeSync(0), so we inject EPIPE on the real child pipe.
    const childScript =
      process.platform === "win32"
        ? `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`
        : `const fs = require("node:fs"); const done = () => { try { fs.closeSync(0); } catch {} fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); }; process.stdin.once("close", done); process.stdin.destroy(); setTimeout(() => {}, 30000);`;
    const transport = new StdioMcpTransport({
      id: "stdin-closer",
      transport: "stdio",
      enabled: true,
      readOnlyAutoAllow: false,
      command: process.execPath,
      args: ["-e", childScript],
      allowUnsafeLauncher: true,
      timeoutMs: 5_000,
    });
    cleanups.push(() => transport.close());
    await transport.connect();

    // Wait for the spawned child to signal readiness with its PID.
    const { readFile } = await import("node:fs/promises");
    let pid = 0;
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      try {
        const raw = (await readFile(pidFile, "utf8")).trim();
        if (raw) {
          pid = Number(raw);
          break;
        }
      } catch {
        // retry until child writes pid
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(pid).toBeGreaterThan(0);
    expect(isRunning(pid)).toBe(true);

    // Sending frames / broken stdin must reject with a stdin/EPIPE error (never a timeout) and reap the child promptly.
    if (process.platform === "win32") {
      const pendingAssertion = expect(transport.request("tools/list", {})).rejects.toThrow(
        /stdin|EPIPE/i,
      );
      const stdin = (
        transport as unknown as { child: { stdin?: { destroy(err?: Error): void } } | null }
      ).child?.stdin;
      expect(stdin).toBeTruthy();
      stdin?.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      await pendingAssertion;
    } else {
      await expect(transport.request("tools/list", {})).rejects.toThrow(
        /stdin|EPIPE|broken|closed/i,
      );
    }
    await transport.notify("notifications/cancelled", { requestId: 1 });
    let dead = false;
    const killDeadline = Date.now() + 5_000;
    while (Date.now() < killDeadline) {
      if (!isRunning(pid)) {
        dead = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(dead).toBe(true);
    await transport.close();
  });
});
