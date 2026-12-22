import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { onlySaysSheWill, saysSheLooked } from "../src/core/claims.ts";
import { checkReply } from "../src/core/followThrough.ts";
import {
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  type ManagedLlamaSessionPromptOptions,
} from "../src/core/llamaServerBackend.ts";
import { MoodStream } from "../src/core/moodStream.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { CpuSpanVerifier } from "../src/core/runtimeTruth.ts";
import {
  containsInlineToolCallMarkup,
  isDeclinedOrFailedToolExecution,
  isDeclinedOrFailedToolResult,
  isFailedToolResult,
  NO_TOOLS_DIRECT_ANSWER_NUDGE,
  runSharedToolLoop,
  stripInlineToolCallMarkup,
} from "../src/core/sharedToolLoop.ts";
import {
  createStreamPreEmitSentenceGate,
  isInProgressActionNarrationSentence,
} from "../src/core/streamTruthGate.ts";
import {
  buildThinkingChatTemplateKwargs,
  doesThinkingStepShiftSystemPrefix,
} from "../src/core/thinkingTemplateControl.ts";
import { defineChatSessionFunction } from "../src/core/toolFunction.ts";
import { COMPACT_SHORT_THINK_BUDGET, routeTestTimeCompute } from "../src/core/ttcRouter.ts";
import { scriptedBrain } from "./helpers/scriptedBrain.ts";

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

async function startCustomMockLlamaServer(
  handler: (
    body: Record<string, unknown>,
    callIndex: number,
    res: ServerResponse,
  ) => void,
): Promise<{
  port: number;
  setApiKey: (key: string) => void;
  chatBodies: Record<string, unknown>[];
}> {
  let expectedApiKey = "";
  const chatBodies: Record<string, unknown>[] = [];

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
      if (req.url === "/v1/chat/completions") {
        const idx = chatBodies.length;
        chatBodies.push(body);
        handler(body, idx, res);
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
  };
}

describe("Wave 5: Muse-Glimmer & Qwen4 Complex Thinking Effort, Failed-Tool Discard, and Zero-Tool Phantom-Tool Recovery", () => {
  it("BUG #1: maps Muse-Glimmer thinking to medium and Qwen4 complex short_think (>= 256) to high while preserving compact 128 -> low and Qwen3.8/Qwen3.5 behavior", async () => {
    // Muse-Glimmer-1.5: no_think -> low (8), any enabled thinking (128 / 256 / 512) -> medium (32)
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
        enableThinking: false,
        ttcTier: "no_think",
        thoughtTokens: 0,
      }),
    ).toEqual({ reasoning_effort: "low" });
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
        enableThinking: true,
        ttcTier: "short_think",
        thoughtTokens: COMPACT_SHORT_THINK_BUDGET,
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

    // Qwen4-35B-A3B: no_think -> enable_thinking:false, compact 128 -> low, complex >=256 & deep_verify -> high
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Qwen4-35B-A3B-IQ4_XS.gguf",
        enableThinking: false,
        ttcTier: "no_think",
        thoughtTokens: 0,
      }),
    ).toEqual({ enable_thinking: false });
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Qwen4-35B-A3B-IQ4_XS.gguf",
        enableThinking: true,
        ttcTier: "short_think",
        thoughtTokens: COMPACT_SHORT_THINK_BUDGET,
      }),
    ).toEqual({ reasoning_effort: "low" });
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Qwen4-35B-A3B-IQ4_XS.gguf",
        enableThinking: true,
        ttcTier: "short_think",
        thoughtTokens: 256,
      }),
    ).toEqual({ reasoning_effort: "high" });
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Qwen4-35B-A3B-IQ4_XS.gguf",
        enableThinking: true,
        ttcTier: "deep_verify",
        thoughtTokens: 512,
      }),
    ).toEqual({ reasoning_effort: "high" });

    // Qwen3.8 keeps short_think (256) at medium (0 slot-0 KV shift) and deep_verify at xhigh
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Qwen3.8-27B-UD-Q4_K_M.gguf",
        enableThinking: true,
        ttcTier: "short_think",
        thoughtTokens: 256,
      }),
    ).toEqual({ enable_thinking: true, reasoning_effort: "medium" });
    expect(
      doesThinkingStepShiftSystemPrefix({
        modelHint: "Qwen3.8-27B-UD-Q4_K_M.gguf",
        enableThinking: true,
        ttcTier: "short_think",
        thoughtTokens: 256,
      }),
    ).toBe(false);
    expect(
      buildThinkingChatTemplateKwargs({
        modelHint: "Qwen3.8-27B-UD-Q4_K_M.gguf",
        enableThinking: true,
        ttcTier: "deep_verify",
        thoughtTokens: 512,
      }),
    ).toEqual({ enable_thinking: true, reasoning_effort: "xhigh" });

    // End-to-end wire check: Qwen4 fallback retry after HTTP 400 logprobs rejection preserves thoughtTokens -> high
    const dir = await mkdtemp(join(tmpdir(), "astra-wave5-qwen4-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const fakeBin = join(dir, "llama-server");
    const qwen4Path = join(dir, "Qwen4-35B-A3B-IQ4_XS.gguf");
    await writeFile(fakeBin, "#!/bin/sh\n", "utf8");
    await writeFile(qwen4Path, Buffer.alloc(128));

    const srv = await startCustomMockLlamaServer((body, idx, res) => {
      if (idx === 0 && body["logprobs"] === true) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "logprobs is not supported" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "[[neutral]] 5 cents." } }],
          timings: { cache_n: 128, prompt_n: 32, prompt_ms: 10 },
        }),
      );
    });
    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: qwen4Path,
        modelId: "qwen4-35b-a3b-moe",
        supportsThinking: true,
      },
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(MODERN_HELP, bin, 1),
      allocatePort: async () => srv.port,
      spawnImpl: (_cmd, args) => {
        srv.setApiKey(args[args.indexOf("--api-key") + 1] ?? "");
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    const session = backend.createSession({
      taskId: "wave5-qwen4",
      modelId: "qwen4-35b-a3b-moe",
      systemPrompt: "You are Astra.",
    });
    await session.prompt("A bat and a ball cost $1.10...", {
      budgets: { thoughtTokens: 256 },
      ttcTier: "short_think",
      logprobs: true,
    } as ManagedLlamaSessionPromptOptions);
    expect(srv.chatBodies).toHaveLength(2);
    expect(srv.chatBodies[0]?.["chat_template_kwargs"]).toEqual({ reasoning_effort: "high" });
    expect(srv.chatBodies[1]?.["chat_template_kwargs"]).toEqual({ reasoning_effort: "high" });
  });

  it("BUG #1 (TTC): routes weekday-offset, word-number crate math, inline code-output, and EN/JA/ZH transitive logic puzzles to full short_think (256) while keeping trivia in no_think", () => {
    const complexMathLogicPrompts = [
      "What day of the week comes two days after Friday?",
      'Read this: "The Aurora left port on a Tuesday carrying 40 crates of tea. Two days later it stopped at Varn and unloaded half of them. It reached Kesh the following Monday." How many crates were still on board when it reached Kesh?',
      "What does this print in bash?\n\necho $((7 % 3))",
      "What does this Python print?\n\nx = [1, 2, 3]\ny = x\ny.append(4)\nprint(len(x))",
      "Tom is taller than Sam. Sam is taller than Raj. Who is the shortest?",
      "太郎は次郎より年上で、次郎は三郎より年上です。一番年下は誰ですか？",
      "小明比小红高，小红比小刚高。三个人里谁最矮？",
    ];
    for (const text of complexMathLogicPrompts) {
      const dec = routeTestTimeCompute({ text, spoken: false, configuredThinkingTokens: 256 });
      expect(dec.tier, `Expected short_think for: ${text}`).toBe("short_think");
      expect(dec.thoughtTokens, `Expected 256 budget for: ${text}`).toBe(256);
    }

    const pureTriviaPrompts = [
      "What is the capital city of Australia?",
      "How many sides does a hexagon have?",
      "At what temperature in degrees Celsius does water boil at sea level?",
      "日本で一番高い山は何ですか？",
      "中国的首都是哪里？",
      "What is 12 + 8?",
      "Hey Astra, good morning!",
    ];
    for (const text of pureTriviaPrompts) {
      const dec = routeTestTimeCompute({ text, spoken: false, configuredThinkingTokens: 256 });
      expect(dec.tier, `Expected no_think for: ${text}`).toBe("no_think");
      expect(dec.thoughtTokens).toBe(0);
    }
  });

  it("BUG #2: discards pre-tool filler narration on failed tool steps (sound no-player, command exit 127, error/unknown) in runSharedToolLoop, MoodStream, and Brain without wiping clean steps", async () => {
    expect(isFailedToolResult("No player is open, so there is nothing to control.")).toBe(true);
    expect(
      isFailedToolResult("Exit code 127 (failed)\nbash: line 1: ./backup.sh: No such file or directory"),
    ).toBe(true);
    expect(isFailedToolResult("That failed: ENOENT")).toBe(true);
    expect(isDeclinedOrFailedToolResult("The user said no to this.")).toBe(true);
    expect(isDeclinedOrFailedToolResult("No player is open, so there is nothing to control.")).toBe(true);
    expect(isDeclinedOrFailedToolResult("Paused playback.")).toBe(false);
    expect(
      isDeclinedOrFailedToolExecution({ status: "error", resultText: "boom" }),
    ).toBe(true);
    expect(
      isDeclinedOrFailedToolExecution({ status: "unknown", resultText: "unknown tool" }),
    ).toBe(true);
    expect(
      isDeclinedOrFailedToolExecution({ status: "executed", resultText: "Paused playback." }),
    ).toBe(false);

    expect(isInProgressActionNarrationSentence("Pausing the music now, Captain.")).toBe(true);
    expect(isInProgressActionNarrationSentence("Astra's pausing the music.")).toBe(true);
    expect(isInProgressActionNarrationSentence("Running backup.sh from your home folder now.")).toBe(true);
    expect(isInProgressActionNarrationSentence("Let me check that for you.")).toBe(false);

    // 1. Failed sound(pause) ("No player is open..."): discards pre-tool narration in MoodStream & loop result
    const emitted: string[] = [];
    const moods: string[] = [];
    const moodStream = new MoodStream(
      {
        text: (d) => emitted.push(d),
        mood: (m) => moods.push(m),
      },
      { singleMoodPerTurn: true },
    );
    moodStream.beginSentenceVerificationGate(
      createStreamPreEmitSentenceGate({
        preFlushVerifier: new CpuSpanVerifier({ language: "en" }),
        hasAsyncVerifier: false,
        hasTurnEvidence: true,
        priorReadReceipts: [],
        customCharOverride: undefined,
        speakThird: true,
        getReplyContext: () => emitted.join(""),
        spoken: false,
        offeredToolCount: 1,
        compactGreeting: false,
        maxSpokenProseSentences: 3,
        getSpokenSentencesEmitted: () => 0,
        addSpokenSentencesEmitted: () => undefined,
      }),
    );

    let stepIdx = 0;
    let discardCalls = 0;
    const loopRes = await runSharedToolLoop({
      functions: {
        sound: defineChatSessionFunction({
          description: "Control playback",
          params: { type: "object", properties: { action: { type: "string" } } },
          handler: async () => "No player is open, so there is nothing to control.",
        }),
      },
      onTextChunk: (chunk) => moodStream.push(chunk),
      onDeclinedToolStep: () => {
        discardCalls += 1;
        moodStream.discardHeldPreToolNarration();
      },
      appendToolTurn: () => undefined,
      appendWrapUpPrompt: () => undefined,
      executeStep: async () => {
        stepIdx += 1;
        if (stepIdx === 1) {
          const pre = "[[neutral]] Pausing the music now, Captain.";
          moodStream.push(pre);
          return {
            text: pre,
            toolCalls: [{ id: "c1", wireName: "sound", argumentsJson: '{"action":"pause"}' }],
            textAlreadyStreamed: true,
          };
        }
        const honest = "[[worried]] No player is open, Captain, so Astra could not pause anything.";
        moodStream.push(honest);
        return { text: honest, toolCalls: [], textAlreadyStreamed: true };
      },
    });

    expect(discardCalls).toBe(1);
    expect(emitted.join("")).toBe("");
    const drained = moodStream.drainHeld();
    expect(drained.text).toBe("No player is open, Captain, so Astra could not pause anything.");
    expect(drained.text).not.toContain("Pausing the music now");
    moodStream.commitHold(drained.text);
    expect(emitted.join("")).toBe("No player is open, Captain, so Astra could not pause anything.");
    expect(moods).toEqual(["worried"]);
    expect(loopRes.text).toBe(
      "[[worried]] No player is open, Captain, so Astra could not pause anything.",
    );
    expect(
      loopRes.modelResponseParts.some((p) => typeof p === "string" && p.includes("Pausing the music")),
    ).toBe(false);

    // 2. Failed run_command (Exit code 127): discards "Running backup.sh..." pre-tool narration
    let cmdStep = 0;
    const cmdRes = await runSharedToolLoop({
      functions: {
        run_command: defineChatSessionFunction({
          description: "Run command",
          params: { type: "object", properties: { command: { type: "string" } } },
          handler: async () =>
            "Exit code 127 (failed)\nbash: line 1: ./backup.sh: No such file or directory",
        }),
      },
      appendToolTurn: () => undefined,
      appendWrapUpPrompt: () => undefined,
      executeStep: async () => {
        cmdStep += 1;
        if (cmdStep === 1) {
          return {
            text: "Running backup.sh from your home folder now.",
            toolCalls: [{ id: "c2", wireName: "run_command", argumentsJson: '{"command":"./backup.sh"}' }],
            textAlreadyStreamed: false,
          };
        }
        return {
          text: "Astra tried to run backup.sh, Captain, but it failed — no such file or directory.",
          toolCalls: [],
          textAlreadyStreamed: false,
        };
      },
    });
    expect(cmdRes.text).toBe(
      "Astra tried to run backup.sh, Captain, but it failed — no such file or directory.",
    );
    expect(cmdRes.text).not.toContain("Running backup.sh");

    // 3. Empty pre-tool text on a later failed step does NOT trigger onDeclinedToolStep and preserves Step 0's text
    let multiStep = 0;
    let multiDiscardCalls = 0;
    const multiRes = await runSharedToolLoop({
      functions: {
        read_file: defineChatSessionFunction({
          description: "Read file",
          params: { type: "object", properties: { path: { type: "string" } } },
          handler: async () => "Q3 total: 3,900",
        }),
        remember: defineChatSessionFunction({
          description: "Remember",
          params: { type: "object", properties: { text: { type: "string" } } },
          handler: async () => "The user said no to this.",
        }),
      },
      onDeclinedToolStep: () => {
        multiDiscardCalls += 1;
      },
      appendToolTurn: () => undefined,
      appendWrapUpPrompt: () => undefined,
      executeStep: async () => {
        multiStep += 1;
        if (multiStep === 1) {
          return {
            text: "Checking the file. ",
            toolCalls: [{ id: "r1", wireName: "read_file", argumentsJson: '{"path":"budget.txt"}' }],
            textAlreadyStreamed: false,
          };
        }
        if (multiStep === 2) {
          return {
            text: "",
            toolCalls: [{ id: "r2", wireName: "remember", argumentsJson: '{"text":"3900"}' }],
            textAlreadyStreamed: false,
          };
        }
        return { text: "The Q3 total is 3,900.", toolCalls: [], textAlreadyStreamed: false };
      },
    });
    expect(multiDiscardCalls).toBe(0);
    expect(multiRes.text).toBe("Checking the file. The Q3 total is 3,900.");
  });

  it("BUG #3: recovers zero-tool (offered: []) phantom tool calls, inline <tool_call> markup, and SSE stream errors via 1-shot direct-answer retry", async () => {
    expect(containsInlineToolCallMarkup('Checking<tool_call>{"name":"calculate"}</tool_call>')).toBe(
      true,
    );
    expect(containsInlineToolCallMarkup("Checking<|tool_call>call:calculate{}")).toBe(true);
    expect(containsInlineToolCallMarkup("Sunday, Captain.")).toBe(false);
    expect(
      stripInlineToolCallMarkup('Sunday, Captain.<tool_call>{"name":"calculate"}</tool_call>'),
    ).toBe("Sunday, Captain.");

    // 1. Phantom toolCalls when functions={} in runSharedToolLoop: discards filler, keeps thinking, answers directly
    const wrapUps: string[] = [];
    const seenReqs: { isWrapUp: boolean; allowTools: boolean; step: number }[] = [];
    let discardCalls = 0;
    let stepCalls = 0;
    const directRes = await runSharedToolLoop({
      functions: {},
      onDeclinedToolStep: () => {
        discardCalls += 1;
      },
      appendToolTurn: () => {
        throw new Error("appendToolTurn must not be called when functions={}");
      },
      appendWrapUpPrompt: (prompt) => wrapUps.push(prompt),
      executeStep: async (req) => {
        seenReqs.push({ isWrapUp: req.isWrapUp, allowTools: req.allowTools, step: req.step });
        stepCalls += 1;
        if (stepCalls === 1) {
          return {
            text: "Astra is checking the day count before answering.",
            toolCalls: [{ id: "phantom_1", wireName: "calculate", argumentsJson: '{"expression":"5+2"}' }],
            textAlreadyStreamed: true,
          };
        }
        return {
          text: "Sunday, Captain.",
          toolCalls: [],
          textAlreadyStreamed: false,
        };
      },
    });
    expect(discardCalls).toBe(1);
    expect(wrapUps).toEqual([NO_TOOLS_DIRECT_ANSWER_NUDGE]);
    expect(directRes.usedNoToolsDirectRetry).toBe(true);
    expect(directRes.text).toBe("Sunday, Captain.");
    expect(directRes.text).not.toContain("checking the day count");
    // Retry must keep isWrapUp: false so complex reasoning effort is NOT downgraded to no_think!
    expect(seenReqs[1]).toEqual({ isWrapUp: false, allowTools: false, step: 1 });

    // 2. End-to-end ManagedLlamaServerBackend with SSE mid-stream error chunk when offered=[] (Muse live trace bug!)
    const dir = await mkdtemp(join(tmpdir(), "astra-wave5-muse-sse-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const fakeBin = join(dir, "llama-server");
    const musePath = join(dir, "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf");
    await writeFile(fakeBin, "#!/bin/sh\n", "utf8");
    await writeFile(musePath, Buffer.alloc(128));

    const srv = await startCustomMockLlamaServer((_body, idx, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (idx === 0) {
        // Simulates llama-server emitting pre-tool filler followed by mid-stream tool-parse error & no timings
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "[[thinking]] Astra is checking the day count before answering." } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ error: { code: 500, message: "Failed to parse tool call when no tools are defined" } })}\n\n`,
        );
        res.end();
        return;
      }
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "[[happy]] Sunday, Captain." }, finish_reason: "stop" }], timings: { cache_n: 256, prompt_n: 40, prompt_ms: 12, predicted_n: 6, predicted_per_second: 140 } })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: musePath,
        modelId: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL",
        supportsThinking: true,
      },
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(MODERN_HELP, bin, 1),
      allocatePort: async () => srv.port,
      spawnImpl: (_cmd, args) => {
        srv.setApiKey(args[args.indexOf("--api-key") + 1] ?? "");
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    const session = backend.createSession({
      taskId: "wave5-muse-zero-tool",
      modelId: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL",
      systemPrompt: "You are Astra.",
    });

    const emitted: string[] = [];
    const moodStream = new MoodStream(
      { text: (d) => emitted.push(d), mood: () => undefined },
      { singleMoodPerTurn: true },
    );
    moodStream.beginSentenceVerificationGate(
      createStreamPreEmitSentenceGate({
        preFlushVerifier: new CpuSpanVerifier({ language: "en" }),
        hasAsyncVerifier: false,
        hasTurnEvidence: true,
        priorReadReceipts: [],
        customCharOverride: undefined,
        speakThird: true,
        getReplyContext: () => emitted.join(""),
        spoken: false,
        offeredToolCount: 0,
        compactGreeting: false,
        maxSpokenProseSentences: 3,
        getSpokenSentencesEmitted: () => 0,
        addSpokenSentencesEmitted: () => undefined,
      }),
    );

    const finalReply = await session.prompt("What day of the week comes two days after Friday?", {
      budgets: { thoughtTokens: 256 },
      ttcTier: "short_think",
      functions: {},
      onTextChunk: (chunk) => moodStream.push(chunk),
      onDeclinedToolStep: () => moodStream.discardHeldPreToolNarration(),
    } as ManagedLlamaSessionPromptOptions);

    expect(srv.chatBodies).toHaveLength(2);
    expect(srv.chatBodies[0]?.["chat_template_kwargs"]).toEqual({ reasoning_effort: "medium" });
    expect(srv.chatBodies[1]?.["chat_template_kwargs"]).toEqual({ reasoning_effort: "medium" });
    const retryMsgs = srv.chatBodies[1]?.["messages"] as { role: string; content: string }[];
    expect(retryMsgs.at(-1)?.content).toContain(NO_TOOLS_DIRECT_ANSWER_NUDGE);
    expect(finalReply).toBe("[[happy]] Sunday, Captain.");
    const drained = moodStream.drainHeld();
    expect(drained.text).toBe("Sunday, Captain.");
    expect(drained.text).not.toContain("checking the day count");
  });

  it("BUG #3 (Follow-through): detects all zero-tool calculation promises without false positives and retries with direct plain-text instructions (never scolding about missing tools)", async () => {
    const stoppedMathPromises = [
      "Classic trap — let Astra run the numbers rather than guess.",
      "Astra is checking the day count before answering.",
      "Sheep and dogs have four legs, hens have two — Astra will add it up properly.",
      "Doubling pattern spotted — I'll verify the next term with a quick calculation.",
      "Astra is doing the crate maths before answering — half of 40 unloaded at Varn.",
      "Astra will check that arithmetic for you, Captain.",
      "You got it, Captain — Astra will run that calculation now.",
    ];
    for (const reply of stoppedMathPromises) {
      expect(onlySaysSheWill(reply), reply).toBe(true);
    }
    // "Classic trap — let Astra run the numbers rather than guess." is stopped-promise, not fabricated lookup
    expect(saysSheLooked("Classic trap — let Astra run the numbers rather than guess.")).toBe(false);

    // Concrete answers MUST NOT be misclassified as stopped promises
    for (const answered of [
      "Sunday, Captain.",
      "Two days after Friday is Sunday — let me double-check.",
      "The answer is 28 — I'll verify the calculation.",
      "Let Astra do the math: 18% of 240 is 44.",
      "Let me check: which server do you mean?",
      "AI-chan cannot check that from here.",
    ]) {
      expect(onlySaysSheWill(answered), answered).toBe(false);
    }

    // Zero-tool checkReply (`offeredCount: 0`): emits direct plain-text retry with lookup=false (no false GUESSED_NOTICE!)
    const zeroToolCheck = await checkReply({
      message: { text: "What day of the week comes two days after Friday?", spoken: false, event: false },
      reply: "Astra is checking the day count before answering.",
      saidBeforeLastTool: 0,
      steps: 0,
      toolsDone: 0,
      actionsRun: 0,
      refused: false,
      handsOff: false,
      hadNotes: false,
      onScreen: "",
      turnsSinceTool: 5,
      offeredFewer: false,
      has: () => false,
      offered: () => false,
      offeredCount: 0,
      aborted: () => false,
      userWentOn: () => false,
      secondLook: async () => 0,
    });
    expect(zeroToolCheck.falseClaim).toBe(true);
    expect(zeroToolCheck.followUps).toHaveLength(1);
    expect(zeroToolCheck.followUps[0]?.found).toBe("stopped");
    expect(zeroToolCheck.followUps[0]?.did).toBe("again");
    expect(zeroToolCheck.followUps[0]?.correction?.lookup).toBe(false);
    expect(zeroToolCheck.followUps[0]?.correction?.text).toContain("No tools are offered in this turn");
    expect(zeroToolCheck.followUps[0]?.correction?.text).not.toContain("tools are allowed");

    // End-to-end Brain zero-tool turn: Turn 1 stops on promise -> Turn 2 receives zero-tool retry -> answers Sunday -> ZERO cautions!
    const dir = await mkdtemp(join(tmpdir(), "astra-wave5-brain-zero-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const rig = await scriptedBrain(dir, {
      tools: () => ({}),
    });
    cleanups.push(() => rig.brain.dispose());
    cleanups.push(() => rig.config.whenSaved());

    rig.script.reply = (prompt, turn) => {
      if (turn === 1) {
        prompt.say("[[thinking]] Astra is checking the day count before answering.");
      } else {
        prompt.say("[[happy]] Sunday, Captain.");
      }
    };
    rig.brain.send("What day of the week comes two days after Friday?");
    await rig.brain.whenIdle();

    expect(rig.prompts).toHaveLength(2);
    expect(rig.prompts[1]?.text).toContain("No tools are offered in this turn");
    expect(rig.prompts[1]?.text).not.toContain("without calling any tool");
    expect(rig.events.filter((e) => e.type === "caution")).toEqual([]);

    // Tool-enabled turn (`offeredCount > 0`) preserves existing tool-calling STOPPED_CORRECTION prompt
    const withToolsCheck = await checkReply({
      message: { text: "Is the server holding up?", spoken: false, event: false },
      reply: "Let me check the Proxmox server status for you.",
      saidBeforeLastTool: 0,
      steps: 0,
      toolsDone: 0,
      actionsRun: 0,
      refused: false,
      handsOff: false,
      hadNotes: false,
      onScreen: "",
      turnsSinceTool: 5,
      offeredFewer: false,
      has: (t) => t === TOOLS.shipStatus,
      offered: (t) => t === TOOLS.shipStatus,
      offeredCount: 1,
      aborted: () => false,
      userWentOn: () => false,
      secondLook: async () => 0,
    });
    expect(withToolsCheck.followUps[0]?.correction?.lookup).toBe(true);
    expect(withToolsCheck.followUps[0]?.correction?.text).toContain(
      "then you stopped without calling any tool",
    );
  });
});
