import { spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalEngine } from "../src/core/engine.ts";
import {
  CHAT_SLOT_ID,
  clearLlamaServerCapabilityCache,
  createWordLogitBiasCarrier,
  FIRST_PERSON_WORDS,
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  STATELESS_SLOT_ID,
} from "../src/core/llamaServerBackend.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import { defineChatSessionFunction } from "../src/core/toolFunction.ts";
import { testLimit } from "./helpers/testLimit.ts";

const ROOT = resolve(import.meta.dirname, "..");

const FULL_MODERN_HELP = [
  "  -c, --ctx-size N",
  "  -np, --parallel N",
  "  -kvu, --kv-unified",
  "  --cache-idle-slots, --no-cache-idle-slots",
  "  -cram, --cache-ram N",
  "  --jinja, --no-jinja",
  "  --reasoning-budget N",
  "  --mmproj FILE",
].join("\n");

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  clearLlamaServerCapabilityCache();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

class FakeLlamaChild extends EventEmitter {
  readonly stderr = new EventEmitter() as EventEmitter & { setEncoding(enc: string): void };
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor() {
    super();
    this.stderr.setEncoding = () => undefined;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode === null && this.signalCode === null) {
      this.signalCode = signal;
      this.emit("exit", null, signal);
      this.emit("close", null, signal);
    }
    return true;
  }
}

describe("Phase 6: --backend managed-llama Eval Wiring & ManagedLlamaChatSession Parity", () => {
  it("accepts --backend managed-llama, --url, and --managed-llama-url in scripts/eval.ts and rejects unknown backends", () => {
    const listOk = spawnSync(
      process.execPath,
      [
        "scripts/eval.ts",
        "--backend",
        "managed-llama",
        "--managed-llama-url",
        "http://127.0.0.1:18080",
        "--only",
        "mcp",
        "--list",
      ],
      { cwd: ROOT, encoding: "utf8" },
    );
    expect(listOk.status).toBe(0);
    expect(listOk.stdout).toContain("mcp: 9");
    expect(listOk.stdout).toContain("9 cases");

    const urlAliasOk = spawnSync(
      process.execPath,
      [
        "scripts/eval.ts",
        "--backend",
        "managed-llama",
        "--url",
        "http://127.0.0.1:18081",
        "--only",
        "vision",
        "--list",
      ],
      { cwd: ROOT, encoding: "utf8" },
    );
    expect(urlAliasOk.status).toBe(0);
    expect(urlAliasOk.stdout).toContain("vision: 8");

    const badBackend = spawnSync(
      process.execPath,
      ["scripts/eval.ts", "--backend", "bogus", "--list"],
      { cwd: ROOT, encoding: "utf8" },
    );
    expect(badBackend.status).not.toBe(0);
    expect(badBackend.stderr).toContain("managed-llama");
  }, testLimit(30_000));

  it("preserves intra-turn reasoning_content on assistant tool_calls messages, scrubs it in beforeModelStep, and recovers once from post-tool empty content", async () => {
    const dir = await makeTempDir("astra-p6-managed-parity-");
    const fakeBin = join(dir, "llama-server");
    const fakeModel = join(dir, "Qwen3.5-9B-Q4_K_M.gguf");
    await writeFile(fakeBin, "#!/bin/sh\n", "utf8");
    await writeFile(fakeModel, Buffer.alloc(1024));

    let spawnedApiKey = "";
    const seenBodies: Record<string, unknown>[] = [];
    let chatCallIndex = 0;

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
          const text = String(body["content"] ?? "");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ tokens: text === " I" ? [353] : [99, 100] }));
          return;
        }
        seenBodies.push(body);
        chatCallIndex += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (chatCallIndex === 1) {
          // Step 1: reasoning + tool call (includes a sentinel token for beforeModelStep scrub check)
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { reasoning_content: "Plan with SECRET_TOKEN: call read_file." } }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_read_1",
                        type: "function",
                        function: { name: "read_file", arguments: '{"path":"prices.txt"}' },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        if (chatCallIndex === 2) {
          // Step 2: post-tool thinking response emits zero content and zero tool calls (bug trigger!)
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { reasoning_content: "[[happy]] Trapped inside reasoning." } }],
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        // Step 3: bounded 1-shot recovery with enable_thinking: false emits clean visible text!
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "[[happy]] Astra found total 125." } }],
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));

    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        modelId: "Qwen3.5-9B-Q4_K_M",
        contextSize: 16_384,
      },
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(FULL_MODERN_HELP, bin, 1),
      allocatePort: async () => port,
      spawnImpl: (_cmd, args) => {
        spawnedApiKey = args[args.indexOf("--api-key") + 1] ?? "";
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    const session = backend.createSession({
      taskId: "parity-multistep",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt: "You are Astra Navi.",
    });

    const visibleChunks: string[] = [];
    const carrier = createWordLogitBiasCarrier([{ text: " I", logit: -4 }]);
    const reply = await session.prompt("Read prices.txt", {
      topK: 40,
      budgets: { thoughtTokens: 256 },
      tokenBias: () => carrier,
      onTextChunk: (c) => visibleChunks.push(c),
      beforeModelStep: () => ({
        scrubText: (s) => s.replaceAll("SECRET_TOKEN", "[REDACTED]"),
      }),
      functions: {
        read_file: defineChatSessionFunction({
          description: "Read a workspace file",
          params: { type: "object", properties: { path: { type: "string" } } },
          handler: async () => "Item A: 48\nItem B: 77\n",
        }),
      },
    });

    // Recovered cleanly in 3 total requests (step 1 tool call -> step 2 empty -> 1-shot no-think recovery)
    expect(reply).toBe("[[happy]] Astra found total 125.");
    expect(visibleChunks.join("")).toBe("[[happy]] Astra found total 125.");
    expect(seenBodies).toHaveLength(3);

    // Step 1: forwarded top_k, enable_thinking: true, omitted logit_bias
    expect(seenBodies[0]?.["top_k"]).toBe(40);
    expect(seenBodies[0]?.["chat_template_kwargs"]).toEqual({ enable_thinking: true });
    expect(seenBodies[0]?.["logit_bias"]).toBeUndefined();

    // Step 2: assistant tool-call message preserved reasoning_content AND beforeModelStep scrubbed SECRET_TOKEN
    const step2Msgs = seenBodies[1]?.["messages"] as Record<string, unknown>[];
    const assistantMsg = step2Msgs.find((m) => m["role"] === "assistant");
    expect(assistantMsg?.["reasoning_content"]).toBe("Plan with [REDACTED]: call read_file.");
    expect(seenBodies[1]?.["chat_template_kwargs"]).toEqual({ enable_thinking: true });

    // Step 3 (1-shot recovery): flipped enable_thinking: false and attached /tokenize logit_bias while keeping slot 0
    expect(seenBodies[2]?.["id_slot"]).toBe(CHAT_SLOT_ID);
    expect(seenBodies[2]?.["cache_prompt"]).toBe(true);
    expect(seenBodies[2]?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(seenBodies[2]?.["logit_bias"]).toEqual({ "353": -4 });
  });

  it("bounds empty-content recovery to 1 retry (never loops) and wires LocalEngine + ModelRouter -> ManagedLlamaChatSession", async () => {
    const dir = await makeTempDir("astra-p6-engine-router-");
    const fakeBin = join(dir, "llama-server");
    const fakeModel = join(dir, "Qwen3.5-9B-Q4_K_M.gguf");
    await writeFile(fakeBin, "#!/bin/sh\n", "utf8");
    await writeFile(fakeModel, Buffer.alloc(1024));

    let spawnedApiKey = "";
    const chatBodies: Record<string, unknown>[] = [];
    let mode: "always-empty" | "normal" = "always-empty";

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
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ tokens: [353] }));
          return;
        }
        chatBodies.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        if (mode === "always-empty") {
          res.end(
            JSON.stringify({
              choices: [{ message: { content: "", reasoning_content: "thinking forever" } }],
            }),
          );
          return;
        }
        const isDecide = JSON.stringify(body["messages"] ?? "").includes("binary verifier");
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: isDecide ? '{"claimed": 0.0}' : "[[neutral]] Astra is online.",
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));

    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        modelId: "Qwen3.5-9B-Q4_K_M",
      },
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(FULL_MODERN_HELP, bin, 1),
      allocatePort: async () => port,
      spawnImpl: (_cmd, args) => {
        spawnedApiKey = args[args.indexOf("--api-key") + 1] ?? "";
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    const router = new ModelRouter({ home: dir });
    router.registerProvider(backend);
    router.bindTask({ taskId: "default", provider: "local-llama", modelId: "Qwen3.5-9B-Q4_K_M" });

    const engine = new LocalEngine({
      modelsDir: dir,
      choice: "standard",
      contextSize: 16_384,
      idleUnloadMs: 0,
      modelRouter: router,
      onStatus: () => undefined,
    });
    cleanups.push(() => engine.dispose());

    const session = await engine.session("You are Astra Navi.");
    // LocalEngine.wordBias() detects ManagedLlamaChatSession.supportsWordLogitBias without loading node-llama-cpp!
    const bias = engine.wordBias(FIRST_PERSON_WORDS);
    expect(bias).not.toBeNull();
    if (!bias) throw new Error("Expected wordBias carrier for ManagedLlamaChatSession.");

    // Bounded 1-shot retry: even if both original + retry return empty content, stops after exactly 2 calls
    const emptyReply = await session.prompt("Test bounded retry", {
      budgets: { thoughtTokens: 256 },
    });
    expect(emptyReply).toBe("");
    expect(chatBodies).toHaveLength(2);
    expect(chatBodies[0]?.["chat_template_kwargs"]).toEqual({ enable_thinking: true });
    expect(chatBodies[1]?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });

    // Normal turn + stateless decide() slot-1 isolation through ModelRouter session
    mode = "normal";
    const okReply = await session.prompt("Status?", {
      budgets: { thoughtTokens: 0 },
      tokenBias: () => bias.on,
    });
    expect(okReply).toBe("[[neutral]] Astra is online.");
    expect(chatBodies[2]?.["id_slot"]).toBe(CHAT_SLOT_ID);
    expect(chatBodies[2]?.["cache_prompt"]).toBe(true);
    expect(chatBodies[2]?.["logit_bias"]).toBeDefined();

    const dec = await session.decide({
      claimed: {
        type: "noul",
        instruction: "Did she act?",
        criteria: { true: "Claimed an action.", false: "Only talked." },
      },
    });
    expect("value" in dec.claimed ? dec.claimed.value : -1).toBe(0);
    expect(chatBodies[3]?.["id_slot"]).toBe(STATELESS_SLOT_ID);
    expect(chatBodies[3]?.["cache_prompt"]).toBe(false);
  });
});
