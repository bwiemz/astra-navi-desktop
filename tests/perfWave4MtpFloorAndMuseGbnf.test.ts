import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { SpeculativeAcceptanceTracker } from "../src/core/kvCompression.ts";
import {
  createWordLogitBiasCarrier,
  FIRST_PERSON_WORDS,
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  type ManagedLlamaSessionPromptOptions,
} from "../src/core/llamaServerBackend.ts";
import { buildPrefixMoodGbnfGrammar } from "../src/core/moodGrammarFormatter.ts";
import {
  buildThinkingChatTemplateKwargs,
  isAlwaysThinkingTemplateModel,
} from "../src/core/thinkingTemplateControl.ts";
import { defineChatSessionFunction } from "../src/core/toolFunction.ts";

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
  "  --grammar GRAMMAR",
  "  -ctk, --cache-type-k TYPE",
  "  -ctv, --cache-type-v TYPE",
  "  -fa, --flash-attn",
].join("\n");

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function startMockLlamaHttpServer(): Promise<{
  port: number;
  setApiKey: (key: string) => void;
  chatBodies: Record<string, unknown>[];
  tokenizeCalls: string[];
}> {
  let expectedApiKey = "";
  const chatBodies: Record<string, unknown>[] = [];
  const tokenizeCalls: string[] = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${expectedApiKey}`) {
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
        const content = String(body["content"] ?? "");
        tokenizeCalls.push(content);
        const tokenId = content === "I" ? 353 : 1000 + tokenizeCalls.length;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ tokens: [tokenId] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        chatBodies.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "[[neutral]] Verified Wave 4 reply.",
                },
              },
            ],
            timings: { cache_n: 512, prompt_n: 24, prompt_ms: 8 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(() => {
    server.closeAllConnections?.();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return {
    port,
    setApiKey: (key: string) => {
      expectedApiKey = key;
    },
    chatBodies,
    tokenizeCalls,
  };
}

describe("Perf Wave 4 Hotfix: MTP 0.12 Break-Even Floor & Muse-Glimmer Always-Thinking Guard", () => {
  it("BUG #1: keeps draft-mtp active at 0.26 acceptance (floor 0.12) and still auto-disables below 0.12 after consecutive window", () => {
    const mtpTracker = new SpeculativeAcceptanceTracker({ specType: "draft-mtp" });
    expect(mtpTracker.getSnapshot().minBreakEvenRate).toBe(0.12);

    const chainedMtpTracker = new SpeculativeAcceptanceTracker({ specType: "draft-mtp,ngram-mod" });
    expect(chainedMtpTracker.getSnapshot().minBreakEvenRate).toBe(0.12);

    // Real Qwen4-35B short-reply dip (~26.47% acceptance, 129.8 tok/s > 114.1 baseline) must stay active
    for (let i = 0; i < 8; i += 1) {
      expect(mtpTracker.observe({ draftN: 100, draftNAccepted: 26, hasActiveTools: false })).toBe(
        false,
      );
    }
    expect(mtpTracker.isDisabled()).toBe(false);
    expect(mtpTracker.getSnapshot().autoDisabled).toBe(false);
    expect(mtpTracker.getSnapshot().rollingAcceptanceRate).toBeCloseTo(0.26, 4);

    // Genuinely broken MTP acceptance (< 0.12) stays active until minSampleSteps=3, then auto-disables
    const brokenMtpTracker = new SpeculativeAcceptanceTracker({ specType: "draft-mtp" });
    expect(brokenMtpTracker.observe({ draftN: 100, draftNAccepted: 11 })).toBe(false);
    expect(brokenMtpTracker.observe({ draftN: 100, draftNAccepted: 11 })).toBe(false);
    expect(brokenMtpTracker.isDisabled()).toBe(false);
    expect(brokenMtpTracker.observe({ draftN: 100, draftNAccepted: 11 })).toBe(true);
    expect(brokenMtpTracker.isDisabled()).toBe(true);
    expect(brokenMtpTracker.getSnapshot().disableReason).toContain("12%");

    // Non-MTP floors remain unchanged
    expect(
      new SpeculativeAcceptanceTracker({ specType: "draft-dflash2" }).getSnapshot().minBreakEvenRate,
    ).toBe(0.06);
    expect(
      new SpeculativeAcceptanceTracker({ specType: "draft-simple" }).getSnapshot().minBreakEvenRate,
    ).toBe(0.45);
    expect(
      new SpeculativeAcceptanceTracker({ specType: "ngram-mod" }).getSnapshot().minBreakEvenRate,
    ).toBe(0.35);
  });

  it("BUG #2: detects Muse-Glimmer always-thinking models accurately without affecting Qwen3.5 / Qwen3.6 / Qwen3.8 / Qwen4", () => {
    expect(isAlwaysThinkingTemplateModel("Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf")).toBe(true);
    expect(isAlwaysThinkingTemplateModel("muse-glimmer-1.5-30b")).toBe(true);
    expect(isAlwaysThinkingTemplateModel("/models/Muse_Glimmer_1.5.gguf")).toBe(true);

    expect(isAlwaysThinkingTemplateModel("Qwen3.5-4B-Q4_K_M.gguf")).toBe(false);
    expect(isAlwaysThinkingTemplateModel("Qwen3.5-9B-Q4_K_M.gguf")).toBe(false);
    expect(isAlwaysThinkingTemplateModel("Qwen3.6-35B-A3B-MTP.gguf")).toBe(false);
    expect(isAlwaysThinkingTemplateModel("Qwen3.8-27B-UD-Q4_K_M.gguf")).toBe(false);
    expect(isAlwaysThinkingTemplateModel("Qwen4-35B-A3B-IQ4_XS.gguf")).toBe(false);
    expect(isAlwaysThinkingTemplateModel("")).toBe(false);
    expect(isAlwaysThinkingTemplateModel(undefined)).toBe(false);
    expect(isAlwaysThinkingTemplateModel(null)).toBe(false);

    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
        enableThinking: false,
      }),
    ).toEqual({ reasoning_effort: "low" });
  });

  it("BUG #2: Muse-Glimmer-1.5 with tools=[] and enableThinking=false emits reasoning_effort='low', omits grammar and logit_bias (0 /tokenize calls), while Qwen3.5-4B & Qwen4-35B stay unchanged", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-wave4-muse-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const fakeBin = join(dir, "llama-server");
    const musePath = join(dir, "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf");
    const qwen4bPath = join(dir, "Qwen3.5-4B-Q4_K_M.gguf");
    const qwen4Path = join(dir, "Qwen4-35B-A3B-IQ4_XS.gguf");
    await writeFile(fakeBin, "#!/bin/sh\n", "utf8");
    await writeFile(musePath, Buffer.alloc(256));
    await writeFile(qwen4bPath, Buffer.alloc(256));
    await writeFile(qwen4Path, Buffer.alloc(256));

    const moodGrammar = buildPrefixMoodGbnfGrammar();
    const dummyTool = defineChatSessionFunction({
      description: "Read a diagnostic status value",
      params: { type: "object", properties: { key: { type: "string" } } },
      handler: async () => "ok",
    });

    // 1. Muse-Glimmer-1.5: tools=[] && enableThinking=false -> reasoning_effort: "low", NO grammar, NO logit_bias, 0 /tokenize calls
    const museSrv = await startMockLlamaHttpServer();
    const museBackend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: musePath,
        modelId: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL",
        supportsThinking: true,
        firstPersonBias: true,
      },
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(MODERN_HELP, bin, 1),
      allocatePort: async () => museSrv.port,
      spawnImpl: (_cmd, args) => {
        museSrv.setApiKey(args[args.indexOf("--api-key") + 1] ?? "");
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => museBackend.dispose());

    const museSession = museBackend.createSession({
      taskId: "wave4-muse",
      modelId: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL",
      systemPrompt: "You are Astra.",
    });

    await museSession.prompt("What is the capital of France?", {
      budgets: { thoughtTokens: 0 },
      grammar: moodGrammar,
      tokenBias: createWordLogitBiasCarrier(FIRST_PERSON_WORDS),
    });

    await museSession.prompt("Check status with tool offered", {
      budgets: { thoughtTokens: 0 },
      functions: { check_status: dummyTool },
      tokenBias: createWordLogitBiasCarrier(FIRST_PERSON_WORDS),
    });

    // Also verify direct postChatCompletion strips grammar & logit_bias fail-closed for Muse-Glimmer
    const museConn = await museBackend.ensureStarted();
    await museBackend.postChatCompletion(
      museConn,
      {
        model: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL",
        messages: [{ role: "user", content: "Direct check" }],
        grammar: moodGrammar,
        logit_bias: { "353": -4 },
      },
      undefined,
      "application/json",
      {
        enableThinking: false,
        logitBias: { "353": -4 },
      },
    );

    expect(museSrv.tokenizeCalls).toHaveLength(0);
    expect(museSrv.chatBodies).toHaveLength(3);
    for (const body of museSrv.chatBodies) {
      expect(body["chat_template_kwargs"]).toEqual({ reasoning_effort: "low" });
      expect(body["grammar"]).toBeUndefined();
      expect(body["logit_bias"]).toBeUndefined();
    }
    expect(museSrv.chatBodies[0]?.["tools"]).toBeUndefined();
    expect(Array.isArray(museSrv.chatBodies[1]?.["tools"])).toBe(true);
    await museBackend.dispose();

    // 2. Qwen3.5-4B: enableThinking=false with tools=[] STILL emits enable_thinking:false, grammar, and logit_bias
    const qwen4bSrv = await startMockLlamaHttpServer();
    const qwen4bBackend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: qwen4bPath,
        modelId: "qwen3.5-4b",
        supportsThinking: true,
        firstPersonBias: true,
      },
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(MODERN_HELP, bin, 1),
      allocatePort: async () => qwen4bSrv.port,
      spawnImpl: (_cmd, args) => {
        qwen4bSrv.setApiKey(args[args.indexOf("--api-key") + 1] ?? "");
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => qwen4bBackend.dispose());

    const qwen4bSession = qwen4bBackend.createSession({
      taskId: "wave4-qwen4b",
      modelId: "qwen3.5-4b",
      systemPrompt: "You are Astra.",
    });

    await qwen4bSession.prompt("Say hi", {
      budgets: { thoughtTokens: 0 },
      grammar: moodGrammar,
      tokenBias: createWordLogitBiasCarrier([{ text: "I", logit: -4 }]),
    });
    await qwen4bSession.prompt("Think carefully", {
      budgets: { thoughtTokens: 256 },
      grammar: moodGrammar,
      tokenBias: createWordLogitBiasCarrier([{ text: "I", logit: -4 }]),
    });

    expect(qwen4bSrv.chatBodies).toHaveLength(2);
    expect(qwen4bSrv.chatBodies[0]?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(qwen4bSrv.chatBodies[0]?.["grammar"]).toBe(moodGrammar);
    expect(qwen4bSrv.chatBodies[0]?.["logit_bias"]).toEqual({ "353": -4 });
    expect(qwen4bSrv.chatBodies[1]?.["chat_template_kwargs"]).toEqual({ enable_thinking: true });
    expect(qwen4bSrv.chatBodies[1]?.["grammar"]).toBeUndefined();
    expect(qwen4bSrv.chatBodies[1]?.["logit_bias"]).toBeUndefined();
    await qwen4bBackend.dispose();

    // 3. Qwen4-35B-A3B: enableThinking=false with tools=[] STILL emits enable_thinking:false, grammar, and logit_bias
    const qwen4Srv = await startMockLlamaHttpServer();
    const qwen4Backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: qwen4Path,
        modelId: "qwen4-35b-a3b-moe",
        supportsThinking: true,
        firstPersonBias: true,
      },
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(MODERN_HELP, bin, 1),
      allocatePort: async () => qwen4Srv.port,
      spawnImpl: (_cmd, args) => {
        qwen4Srv.setApiKey(args[args.indexOf("--api-key") + 1] ?? "");
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => qwen4Backend.dispose());

    const qwen4Session = qwen4Backend.createSession({
      taskId: "wave4-qwen4",
      modelId: "qwen4-35b-a3b-moe",
      systemPrompt: "You are Astra.",
    });

    await qwen4Session.prompt("Say hi", {
      budgets: { thoughtTokens: 0 },
      grammar: moodGrammar,
      tokenBias: createWordLogitBiasCarrier([{ text: "I", logit: -4 }]),
    });
    await qwen4Session.prompt("Quick single tool recall", {
      budgets: { thoughtTokens: 128 },
      ttcTier: "short_think",
      grammar: moodGrammar,
      tokenBias: createWordLogitBiasCarrier([{ text: "I", logit: -4 }]),
    } as ManagedLlamaSessionPromptOptions);
    await qwen4Session.prompt("Reason deeply", {
      budgets: { thoughtTokens: 256 },
      ttcTier: "short_think",
      grammar: moodGrammar,
      tokenBias: createWordLogitBiasCarrier([{ text: "I", logit: -4 }]),
    } as ManagedLlamaSessionPromptOptions);

    expect(qwen4Srv.chatBodies).toHaveLength(3);
    expect(qwen4Srv.chatBodies[0]?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(qwen4Srv.chatBodies[0]?.["grammar"]).toBe(moodGrammar);
    expect(qwen4Srv.chatBodies[0]?.["logit_bias"]).toEqual({ "353": -4 });
    expect(qwen4Srv.chatBodies[1]?.["chat_template_kwargs"]).toEqual({ reasoning_effort: "low" });
    expect(qwen4Srv.chatBodies[1]?.["grammar"]).toBeUndefined();
    expect(qwen4Srv.chatBodies[1]?.["logit_bias"]).toBeUndefined();
    expect(qwen4Srv.chatBodies[2]?.["chat_template_kwargs"]).toEqual({ reasoning_effort: "high" });
    expect(qwen4Srv.chatBodies[2]?.["grammar"]).toBeUndefined();
    expect(qwen4Srv.chatBodies[2]?.["logit_bias"]).toBeUndefined();
    await qwen4Backend.dispose();
  });
});
