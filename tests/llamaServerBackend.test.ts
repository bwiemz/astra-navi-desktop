import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildManagedLlamaServerArgs,
  DEFAULT_LLAMA_REPEAT_LAST_N,
  DEFAULT_LLAMA_REPEAT_PENALTY,
  DEFAULT_MANAGED_LLAMA_SERVER_CONFIG,
  DEFAULT_REASONING_BUDGET_MESSAGE,
  ESTIMATED_UNIFIED_CUDA_SAVED_MB,
  LOOPBACK_LLAMA_HOST,
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  StreamingThinkStripper,
  stripThinkingBlocks,
} from "../src/core/llamaServerBackend.ts";
import { GIB, ResourceGovernor } from "../src/core/resourceGovernor.ts";

const cleanups: (() => Promise<void>)[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-llama-server-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

class FakeChildProcess extends EventEmitter {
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
});

describe("ManagedLlamaServerBackend (R-7 Unified Loopback llama-server)", () => {
  it("stays strictly default-OFF and builds loopback-only args supporting 35B-A3B MoE, MTP, and unified mmproj", () => {
    expect(DEFAULT_MANAGED_LLAMA_SERVER_CONFIG.enabled).toBe(false);

    const built = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-35B-A3B-Q4_K_M.gguf",
        modelId: "qwen3.5-35b-a3b-moe",
        mmprojPath: "/models/Qwen3.5-35B-A3B-mmproj-F16.gguf",
        contextSize: 32_768,
        gpuLayers: "99",
        flashAttention: true,
        kvCachePrecision: "q8_0",
        enableMtp: true,
        mtpDraftTokens: 3,
        cpuMoeLayers: 12,
      },
      port: 18081,
      apiKey: "secret-bearer-token-123",
    });

    // Strict loopback binding + random bearer auth
    expect(built.args).toContain("--host");
    expect(built.args[built.args.indexOf("--host") + 1]).toBe(LOOPBACK_LLAMA_HOST);
    expect(built.args).not.toContain("0.0.0.0");
    expect(built.args[built.args.indexOf("--port") + 1]).toBe("18081");
    expect(built.args[built.args.indexOf("--api-key") + 1]).toBe("secret-bearer-token-123");

    // 35B-A3B MoE + MTP + unified mmproj flags
    expect(built.mtpEnabled).toBe(true);
    expect(built.cpuMoeLayers).toBe(12);
    expect(built.unifiedVision).toBe(true);
    expect(built.args).toContain("--spec-type");
    expect(built.args).toContain("draft-mtp");
    expect(built.args).toContain("--n-cpu-moe");
    expect(built.args[built.args.indexOf("--n-cpu-moe") + 1]).toBe("12");
    expect(built.args).toContain("--mmproj");
    expect(built.args[built.args.indexOf("--mmproj") + 1]).toBe(
      "/models/Qwen3.5-35B-A3B-mmproj-F16.gguf",
    );
    expect(built.args).not.toContain("--no-mmproj-offload");

    // Vulkan-safe FA=off guard forces V-cache to f16; gpuBusy forces -ngl 0 + --no-mmproj-offload.
    const cpuBuilt = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-35B-A3B-Q4_K_M.gguf",
        mmprojPath: "/models/Qwen3.5-35B-A3B-mmproj-F16.gguf",
        flashAttention: false,
        kvCachePrecision: "q8_0",
        cpuMoeLayers: 16,
      },
      port: 18082,
      apiKey: "tok",
      gpuBusy: true,
    });
    expect(cpuBuilt.gpuLayers).toBe("0");
    expect(cpuBuilt.cpuMoeLayers).toBeNull();
    expect(cpuBuilt.args).toContain("--no-mmproj-offload");
    expect(cpuBuilt.args[cpuBuilt.args.indexOf("-ctv") + 1]).toBe("f16");
  });

  it("strips closed and unclosed <think> blocks including split SSE chunks", () => {
    expect(stripThinkingBlocks("<think>internal plan</think>\nFinal answer.")).toBe(
      "Final answer.",
    );
    expect(stripThinkingBlocks("Hello <think>never closed reasoning")).toBe("Hello ");

    const stripper = new StreamingThinkStripper();
    const pieces = ["<thi", "nk>secret ", "thought</th", "ink>Visible ", "reply!"];
    let out = "";
    for (const p of pieces) out += stripper.push(p);
    out += stripper.flush();
    expect(out).toBe("Visible reply!");
  });

  it("unifies LLM chat + multimodal vision on ONE loopback process with random bearer auth, enable_thinking 400 retry, and <think> stripping", async () => {
    const dir = await makeTempDir();
    const fakeBin = join(dir, "llama-server");
    const fakeModel = join(dir, "Qwen3.5-35B-A3B-Q4_K_M.gguf");
    const fakeMmproj = join(dir, "Qwen3.5-35B-A3B-mmproj-F16.gguf");
    await writeFile(fakeBin, "#!/bin/sh\n", "utf8");
    await writeFile(fakeModel, Buffer.alloc(1024));
    await writeFile(fakeMmproj, Buffer.alloc(512));

    let spawnedApiKey = "";
    let spawnCount = 0;
    let chatCallCount = 0;
    const seenPayloads: Record<string, unknown>[] = [];
    const seenAuthHeaders: string[] = [];

    // Spin up a real local loopback HTTP server pretending to be the spawned llama-server.
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const auth = String(req.headers.authorization ?? "");
      seenAuthHeaders.push(auth);
      if (!spawnedApiKey || auth !== `Bearer ${spawnedApiKey}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        seenPayloads.push(body);
        chatCallCount += 1;

        // First call rejects `chat_template_kwargs` with HTTP 400 to verify §3 retry fallback!
        if (chatCallCount === 1 && body["chat_template_kwargs"]) {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("Unrecognized field: chat_template_kwargs");
          return;
        }

        // Streaming SSE test with split <think> tag across chunks.
        if (body["stream"] === true) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const frames = [
            { choices: [{ delta: { content: "<thi" } }] },
            { choices: [{ delta: { content: "nk>hidden reasoning</think>" } }] },
            { choices: [{ delta: { content: "Streamed answer!" } }] },
          ];
          for (const frame of frames) {
            res.write(`data: ${JSON.stringify(frame)}\n\n`);
          }
          res.end("data: [DONE]\n\n");
          return;
        }

        // Vision multimodal check
        const messages = Array.isArray(body["messages"]) ? body["messages"] : [];
        const hasImage = JSON.stringify(messages).includes("image_url");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: hasImage
                    ? "<think>inspecting pixels</think>Terminal window showing green tests."
                    : "<think>scratchpad</think>Unified completion ok.",
                },
              },
            ],
            usage: { prompt_tokens: 15, completion_tokens: 6 },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );

    const governor = new ResourceGovernor({
      hardwareProfile: {
        cpuThreads: 16,
        systemRamBytes: 64 * GIB,
        gpuName: "RTX 5090",
        gpuVendor: "nvidia",
        totalVramBytes: 32 * GIB,
        freeVramBytes: 30 * GIB,
        unifiedMemory: false,
        activeGameOrRender: false,
      },
    });

    const spawnedChildren: FakeChildProcess[] = [];
    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        modelId: "qwen3.5-35b-a3b-moe",
        mmprojPath: fakeMmproj,
        contextSize: 32_768,
        enableMtp: true,
        cpuMoeLayers: 8,
      },
      resourceGovernor: governor,
      allocatePort: async () => port,
      spawnImpl: (_cmd, args) => {
        spawnCount += 1;
        const keyIdx = args.indexOf("--api-key");
        spawnedApiKey = keyIdx >= 0 ? (args[keyIdx + 1] ?? "") : "";
        expect(spawnedApiKey).toMatch(/^[0-9a-f]{64}$/);
        expect(args[args.indexOf("--host") + 1]).toBe("127.0.0.1");
        const child = new FakeChildProcess();
        spawnedChildren.push(child);
        return child as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    // 1. Completion hits 400 on chat_template_kwargs -> retries without -> strips <think>
    const comp = await backend.complete({
      taskId: "t1",
      messages: [{ role: "user", content: "Hello" }],
      dataClassification: "local-only",
    });
    expect(comp.text).toBe("Unified completion ok.");
    expect(comp.locality).toBe("local-loopback");
    expect(seenPayloads[0]?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(seenPayloads[1]?.["chat_template_kwargs"]).toBeUndefined();

    // 2. Vision runs on the EXACT SAME running llama-server process (no second CUDA context!).
    const visionText = await backend.describeImage(Buffer.from("fake-png-bytes"), {
      mode: "screen",
      windowTitle: "Konsole",
    });
    expect(visionText).toBe("Terminal window showing green tests.");

    // 3. Streaming chat session strips split <think> tags cleanly and remembers kwargs fallback.
    const session = backend.createSession({
      taskId: "t1",
      modelId: "qwen3.5-35b-a3b-moe",
      systemPrompt: "You are Astra.",
    });
    const streamedChunks: string[] = [];
    const reply = await session.prompt("Status?", {
      onTextChunk: (c) => streamedChunks.push(c),
    });
    expect(reply).toBe("Streamed answer!");
    expect(streamedChunks.join("")).not.toContain("<think>");
    expect(streamedChunks.join("")).not.toContain("hidden reasoning");
    // Chat step forwards node-llama-cpp repeat_penalty / repeat_last_n parity to llama-server
    const chatPayload = seenPayloads.find((p) => p["stream"] === true);
    expect(chatPayload?.["repeat_penalty"]).toBe(DEFAULT_LLAMA_REPEAT_PENALTY);
    expect(chatPayload?.["repeat_last_n"]).toBe(DEFAULT_LLAMA_REPEAT_LAST_N);

    // Only ONE process spawned across LLM + Vision + Session, bearer never exposed in status!
    expect(spawnCount).toBe(1);
    const st = backend.status();
    expect(st.running).toBe(true);
    expect(st.unifiedVisionActive).toBe(true);
    expect(st.estimatedCudaContextSavedMb).toBe(ESTIMATED_UNIFIED_CUDA_SAVED_MB);
    expect(JSON.stringify(st)).not.toContain(spawnedApiKey);
    expect(seenAuthHeaders.every((h) => h === `Bearer ${spawnedApiKey}`)).toBe(true);

    // 4. yieldGpu terminates child cleanly and releases governor slot.
    await backend.yieldGpu();
    expect(spawnedChildren[0]?.killedSignals).toContain("SIGTERM");
    expect(backend.status().running).toBe(false);
    expect(governor.getSnapshot().slots.some((s) => s.id === "llm")).toBe(false);
  });

  it("refuses starting when disabled (default-OFF)", async () => {
    let spawned = false;
    const backend = new ManagedLlamaServerBackend({
      config: { ...DEFAULT_MANAGED_LLAMA_SERVER_CONFIG, enabled: false },
      spawnImpl: () => {
        spawned = true;
        return new FakeChildProcess() as unknown as ChildProcess;
      },
    });
    await expect(backend.ensureStarted()).rejects.toThrow(/disabled/i);
    expect(spawned).toBe(false);
  });

  it("emits --reasoning-budget-message when probed supported and reasoningBudget > 0 to prevent mid-sentence CoT spill", () => {
    const capsWithMsg = parseLlamaServerHelpOutput(
      [
        "  --jinja",
        "  --reasoning-budget N",
        "  --reasoning-budget-message MESSAGE",
        "  -np, --parallel N",
      ].join("\n"),
      "/usr/local/lib/ollama/llama-server",
      1,
    );
    expect(capsWithMsg.supportsReasoningBudget).toBe(true);
    expect(capsWithMsg.supportsReasoningBudgetMessage).toBe(true);

    const builtOn = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-9B-Q4_K_M.gguf",
        modelId: "qwen3.5-9b",
        reasoningBudget: 256,
      },
      port: 18090,
      apiKey: "tok",
      capabilities: capsWithMsg,
    });
    expect(builtOn.args).toContain("--reasoning-budget");
    expect(builtOn.args[builtOn.args.indexOf("--reasoning-budget") + 1]).toBe("256");
    expect(builtOn.args).toContain("--reasoning-budget-message");
    expect(builtOn.args[builtOn.args.indexOf("--reasoning-budget-message") + 1]).toBe(
      DEFAULT_REASONING_BUDGET_MESSAGE,
    );

    // Omitted when reasoningBudget === 0 (disabled) or explicit null override
    const builtZero = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-9B-Q4_K_M.gguf",
        modelId: "qwen3.5-9b",
        reasoningBudget: 0,
      },
      port: 18091,
      apiKey: "tok",
      capabilities: capsWithMsg,
    });
    expect(builtZero.args).toContain("--reasoning-budget");
    expect(builtZero.args).not.toContain("--reasoning-budget-message");

    const builtLegacy = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-9B-Q4_K_M.gguf",
        modelId: "qwen3.5-9b",
        reasoningBudget: 256,
      },
      port: 18092,
      apiKey: "tok",
      capabilities: parseLlamaServerHelpOutput("  --jinja\n  --reasoning-budget N\n", "llama-server", 1),
    });
    expect(builtLegacy.args).toContain("--reasoning-budget");
    expect(builtLegacy.args).not.toContain("--reasoning-budget-message");
  });
});
