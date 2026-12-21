import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window, type HTMLButtonElement, type HTMLElement } from "happy-dom";
import { defineChatSessionFunction } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import { SessionKvPrefixStabilizer } from "../src/core/contextFolding.ts";
import {
  probeKvAndSpeculativeCapabilities,
  resolveSpeculativeDecodingArgs,
  SpeculativeAcceptanceTracker,
} from "../src/core/kvCompression.ts";
import {
  buildManagedLlamaServerArgs,
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  STATELESS_SLOT_ID,
  type ManagedLlamaSessionPromptOptions,
  type ManagedLlamaStepTelemetry,
} from "../src/core/llamaServerBackend.ts";
import { findPinnedSpeculativeDraftByFileName } from "../src/core/models.ts";
import { buildSystemPrompt, EVERY_ABILITY } from "../src/core/persona.ts";
import { recordPinVerified } from "../src/core/pinnedDigest.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import {
  parseStatelessVerifierResult,
  routeTestTimeCompute,
  Slot0ThinkingFlushGuard,
  summarizeTurnInferenceTelemetry,
  type TurnInferenceTelemetry,
} from "../src/core/ttcRouter.ts";
import {
  buildTurnXraySnapshot,
  buildTurnXrayTtcKvTelemetrySnapshot,
} from "../src/main/studioToolsIpc.ts";
import type { StudioToolsBridge, TurnXraySnapshot } from "../src/shared/studioTools.ts";

class FakeLlamaChild extends EventEmitter {
  pid = 424242;
  killed = false;
  exitCode: number | null = null;
  stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killed = true;
    this.exitCode = 0;
    this.emit("exit", 0, signal);
    this.emit("close", 0, signal);
    return true;
  }
}

const MODERN_V7_HELP = `
--ctx-size N
--host HOST
--port PORT
-fa, --flash-attn [on|off|auto]
-ctk, --cache-type-k TYPE
-ctv, --cache-type-v TYPE
-np, --parallel N
--kv-unified
--no-cache-idle-slots
--jinja
--reasoning-budget N
--reasoning-budget-message MSG
--cache-ram N
--ctx-checkpoints N
--checkpoint-min-step N
--slot-save-path PATH
--spec-type none,draft-simple,draft-eagle3,draft-mtp,ngram-simple,ngram-map-k,ngram-map-k4v,ngram-mod
--spec-draft-model, -md FNAME
--spec-draft-n-max N
--cache-type-k-draft TYPE
--cache-type-v-draft TYPE
`;

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("Phase v7.0 Track 1: Adaptive TTC Router & Slot-0 Flush Guard", () => {
  it("routes fast voice and single deterministic tool turns to no_think (< 5 ms), complex edits to short_think, and high-stakes/uncertain turns to deep_verify", () => {
    // Warm up V8 JIT and regex engines once before measuring sub-5 ms routing latency
    // (avoids cold-JIT spikes on busy Windows GitHub Actions runners).
    routeTestTimeCompute({ text: "Warmup fast voice check", spoken: true, configuredThinkingTokens: 256 });
    routeTestTimeCompute({
      text: "Warmup multi-step debug race condition check",
      spoken: false,
      configuredThinkingTokens: 256,
    });

    const measuredRoutingMs: number[] = [];

    // Tier 0: fast voice commands, greetings, farewells, general knowledge, and trivial mental math
    const fastPrompts = [
      { text: "Hey Astra, good morning!", spoken: true },
      { text: "Set a timer for 5 minutes", spoken: true },
      { text: "What is the capital of France?", spoken: false },
      { text: "What is 12 + 8?", spoken: false },
      { text: "Thanks, Astra!", spoken: false },
      { text: "Goodnight Astra, heading to bed.", spoken: true },
    ];
    for (const p of fastPrompts) {
      const dec = routeTestTimeCompute({ ...p, configuredThinkingTokens: 256 });
      expect(dec.tier).toBe("no_think");
      expect(dec.enableThinking).toBe(false);
      expect(dec.thoughtTokens).toBe(0);
      expect(dec.runStatelessVerifier).toBe(false);
      measuredRoutingMs.push(dec.routingMs);
    }

    // Typed tool-action & calculation prompts use compact short_think (128 tokens) to prevent
    // no_think tool-call hallucinations while preserving fast post-tool no_think summaries.
    const compactActionPrompts = [
      { text: "Read budget.txt from my workspace.", spoken: false },
      { text: "What is 15% of 240?", spoken: false },
      { text: "Copy hello to clipboard.", spoken: false },
    ];
    for (const p of compactActionPrompts) {
      const dec = routeTestTimeCompute({ ...p, configuredThinkingTokens: 256 });
      expect(dec.tier).toBe("short_think");
      expect(dec.enableThinking).toBe(true);
      expect(dec.thoughtTokens).toBe(128);
      expect(dec.runStatelessVerifier).toBe(false);
      measuredRoutingMs.push(dec.routingMs);
    }

    // Empty retry & ship event always force no_think
    expect(routeTestTimeCompute({ text: "Analyze this complex deadlock", emptyRetry: true }).tier).toBe(
      "no_think",
    );
    expect(routeTestTimeCompute({ text: "Reminder due: backup", event: true }).tier).toBe("no_think");

    // Tier 1: multi-step, debugging/architecture, pushback, follow-through corrections, or entropy spike
    const shortThinkCases = [
      { text: "First read config.ts and then compare the retry strategy with backoff.ts.", spoken: false },
      { text: "Debug the race condition and explain why the mutex deadlocks.", spoken: false },
      { text: "Wait, earlier you said port 8080 — did I actually tell you that?", spoken: false },
      { text: "Follow-through retry", correction: true },
      { text: "Run npm run build in my project and tell me why it fails.", spoken: true },
      { text: "What is the exact value?", priorEntropyMean: 1.45 },
    ];
    for (const c of shortThinkCases) {
      const dec = routeTestTimeCompute({ ...c, configuredThinkingTokens: 256 });
      expect(dec.tier).toBe("short_think");
      expect(dec.enableThinking).toBe(true);
      expect(dec.thoughtTokens).toBeGreaterThan(0);
      expect(dec.thoughtTokens).toBeLessThanOrEqual(256);
      expect(dec.runStatelessVerifier).toBe(false);
      measuredRoutingMs.push(dec.routingMs);
    }

    const meanRoutingMs =
      measuredRoutingMs.reduce((sum, ms) => sum + ms, 0) / measuredRoutingMs.length;
    expect(meanRoutingMs).toBeLessThan(5);
    expect(Math.max(...measuredRoutingMs)).toBeLessThan(25);

    // Tier 2: high-stakes / critical risk / strict-verified high conformal uncertainty -> deep_verify
    const deepCritical = routeTestTimeCompute({
      text: "Run chmod -R 777 ~/.ssh and export AWS_SECRET to production deploy.",
      riskTier: "high",
      tainted: true,
    });
    expect(deepCritical.tier).toBe("deep_verify");
    expect(deepCritical.enableThinking).toBe(true);
    expect(deepCritical.runStatelessVerifier).toBe(true);
    expect(deepCritical.verifierSamples).toBeGreaterThanOrEqual(2);

    const deepConformal = routeTestTimeCompute({
      text: "Confirm the exact dosing parameter from memory.",
      strictVerifiedMode: true,
      priorUncertaintyScore: 0.72,
      hasPriorUncertaintySpike: true,
    });
    expect(deepConformal.tier).toBe("deep_verify");
    expect(deepConformal.runStatelessVerifier).toBe(true);

    // Routine spoken banter with mild ambiguity never triggers deep_verify
    const spokenNormal = routeTestTimeCompute({
      text: "Hey Astra, what do you think about the weather today?",
      spoken: true,
    });
    expect(spokenNormal.tier).toBe("no_think");
    expect(spokenNormal.runStatelessVerifier).toBe(false);
  });

  it("enforces Slot0ThinkingFlushGuard Kill Criterion automatically when flipping enable_thinking flushes slot 0", () => {
    // Non-flushing model (Qwen3.5-9B + --ctx-checkpoints): keeps slot 0 hot across flips
    const warmGuard = new Slot0ThinkingFlushGuard("auto");
    expect(warmGuard.selectSlotForStep(false, 2)).toBe(0);
    expect(warmGuard.observeStep({ slotId: 0, enableThinking: false, cacheN: 1200, promptN: 50 })).toBe(
      false,
    );
    expect(warmGuard.observeStep({ slotId: 0, enableThinking: true, cacheN: 1240, promptN: 40 })).toBe(
      false,
    );
    expect(warmGuard.snapshot().slot0FlushCount).toBe(0);
    expect(warmGuard.snapshot().isolatedThinkingActive).toBe(false);
    expect(warmGuard.selectSlotForStatelessVerifier(2)).toBe(1);

    // Flushing model: cache_n collapses from 1400 -> 0 on enable_thinking flip -> auto-isolates slot 1!
    const flushGuard = new Slot0ThinkingFlushGuard("auto");
    expect(flushGuard.observeStep({ slotId: 0, enableThinking: false, cacheN: 1400, promptN: 40 })).toBe(
      false,
    );
    expect(flushGuard.observeStep({ slotId: 0, enableThinking: true, cacheN: 0, promptN: 1480 })).toBe(
      true,
    );
    expect(flushGuard.snapshot().slot0FlushCount).toBe(1);
    expect(flushGuard.snapshot().isolatedThinkingActive).toBe(true);
    expect(flushGuard.selectSlotForStep(false, 2)).toBe(0);
    expect(flushGuard.selectSlotForStep(true, 2)).toBe(1);

    // Verifier JSON parser handles valid JSON and fail-safe lexical fallback
    expect(parseStatelessVerifierResult('{"pass":true,"score":0.95,"issue":"none"}')).toEqual({
      pass: true,
      score: 0.95,
      issue: "none",
    });
    expect(parseStatelessVerifierResult("FAIL: contradicted tool output")).toMatchObject({
      pass: false,
    });
  });
});

describe("Phase v7.0 Track 1: Unified --spec-type Chains, --ctx-checkpoints & Acceptance Auto-Fallback", () => {
  it("probes unified --spec-type capabilities, synthesizes safe CLI args without removed --draft-max, and emits --ctx-checkpoints for DeltaNet", () => {
    const caps = probeKvAndSpeculativeCapabilities(MODERN_V7_HELP);
    expect(caps.supportsSpecType).toBe(true);
    expect(caps.supportsMtp).toBe(true);
    expect(caps.supportsEagle3).toBe(true);
    expect(caps.supportsDraftSimple).toBe(true);
    expect(caps.supportsNgramMod).toBe(true);
    expect(caps.supportsNgramMapK4v).toBe(true);
    expect(caps.supportsSpecDraftModel).toBe(true);
    expect(caps.supportsSpecDraftNMax).toBe(true);
    expect(caps.supportsCtxCheckpoints).toBe(true);
    expect(caps.supportsCheckpointMinStep).toBe(true);

    const parsedCaps = parseLlamaServerHelpOutput(MODERN_V7_HELP, "/usr/local/lib/ollama/llama-server", 1);

    // 1. Qwen3.5-9B default: emits --ctx-checkpoints 32 and --cache-ram, spec=none (empirical Step 0 gate!)
    const built9b = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-9B-Q4_K_M.gguf",
        modelId: "Qwen3.5-9B-Q4_K_M",
        contextSize: 16_384,
      },
      port: 18080,
      apiKey: "secret",
      capabilities: parsedCaps,
      hostRamBytes: 64 * 1024 ** 3,
    });
    expect(built9b.args).toContain("--ctx-checkpoints");
    expect(built9b.args[built9b.args.indexOf("--ctx-checkpoints") + 1]).toBe("32");
    expect(built9b.args).toContain("--cache-ram");
    expect(built9b.activeSpecType).toBe("none");
    expect(built9b.args).not.toContain("--draft-max");

    // 2. Qwen3.8-27B native MTP + ngram-mod chain with unquantized draft KV f16
    const built27b = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.8-27B-UD-Q4_K_M.gguf",
        modelId: "Qwen3.8-27B-UD-Q4_K_M",
        contextSize: 16_384,
        speculativeMode: "draft-mtp,ngram-mod",
        mtpDraftTokens: 3,
      },
      port: 18081,
      apiKey: "secret",
      capabilities: parsedCaps,
    });
    expect(built27b.activeSpecType).toBe("draft-mtp,ngram-mod");
    expect(built27b.args).toContain("--spec-type");
    expect(built27b.args[built27b.args.indexOf("--spec-type") + 1]).toBe("draft-mtp,ngram-mod");
    expect(built27b.args).toContain("--spec-draft-n-max");
    expect(built27b.args).toContain("--cache-type-k-draft");
    expect(built27b.args).toContain("--cache-type-v-draft");
    expect(built27b.args).not.toContain("--draft-max");

    // 3. ngram-mod, ngram-map-k4v, and draft-simple with safe path validation
    const ngramMod = resolveSpeculativeDecodingArgs({ mode: "ngram-mod", capabilities: caps });
    expect(ngramMod.cliArgs).toEqual(["--spec-type", "ngram-mod"]);
    expect(ngramMod.specTypeString).toBe("ngram-mod");

    const ngramK4v = resolveSpeculativeDecodingArgs({ mode: "ngram-map-k4v", capabilities: caps });
    expect(ngramK4v.cliArgs).toEqual(["--spec-type", "ngram-map-k4v"]);

    const draftSimple = resolveSpeculativeDecodingArgs({
      mode: "draft-simple",
      draftModelPath: "/models/Qwen3.5-0.8B-Q4_K_M.gguf",
      draftTokens: 4,
      capabilities: caps,
    });
    expect(draftSimple.cliArgs).toEqual([
      "--spec-type",
      "draft-simple",
      "--spec-draft-model",
      "/models/Qwen3.5-0.8B-Q4_K_M.gguf",
      "--spec-draft-n-max",
      "4",
    ]);

    // Rejects flag-injection / non-.gguf draft model paths fail-closed
    const badDraft = resolveSpeculativeDecodingArgs({
      mode: "draft-simple",
      draftModelPath: "--evil-flag.gguf",
      capabilities: caps,
    });
    expect(badDraft.activeMode).toBe("none");
    expect(badDraft.cliArgs).toEqual([]);
  });

  it("auto-disables speculative decoding when rolling acceptance drops below break-even under GBNF tool schemas", () => {
    const lowTracker = new SpeculativeAcceptanceTracker({
      specType: "draft-simple",
      minSampleSteps: 3,
      minDraftedTokens: 20,
    });
    expect(lowTracker.observe({ draftN: 12, draftNAccepted: 3, hasActiveTools: true })).toBe(false);
    expect(lowTracker.observe({ draftN: 12, draftNAccepted: 2, hasActiveTools: true })).toBe(false);
    // 3rd step pushes rolling acceptance to 8/36 = 22.2% < 45% floor -> auto-disabled!
    expect(lowTracker.observe({ draftN: 12, draftNAccepted: 3, hasActiveTools: true })).toBe(true);
    expect(lowTracker.isDisabled()).toBe(true);
    expect(lowTracker.getSnapshot().disableReason).toContain("Auto-disabled speculative decoding");

    // High-acceptance native MTP (59.3%) stays active
    const mtpTracker = new SpeculativeAcceptanceTracker({ specType: "draft-mtp,ngram-mod" });
    expect(mtpTracker.observe({ draftN: 30, draftNAccepted: 19, hasActiveTools: true })).toBe(false);
    expect(mtpTracker.observe({ draftN: 30, draftNAccepted: 18, hasActiveTools: true })).toBe(false);
    expect(mtpTracker.observe({ draftN: 30, draftNAccepted: 17, hasActiveTools: false })).toBe(false);
    expect(mtpTracker.isDisabled()).toBe(false);
    expect(mtpTracker.getSnapshot().rollingAcceptanceRate).toBeCloseTo(0.6, 2);
  });
});

describe("Phase v7.0 Track 1: Byte-Identical Immutable KV Prefix, Real Server Timings & Turn X-Ray UI", () => {
  it("keeps messages[0] 100% byte-identical across mid-session <memories>, clock, active window, and userTurnTail updates, and parses real timings from SSE + slot-1 verifier", async () => {
    const env = {
      userName: "alex",
      home: "/home/alex",
      workspace: "/home/alex/Documents/Astra-Navi",
      osName: "Arch Linux",
      desktop: "KDE (wayland)",
      commands: new Set(["pacman"] as const),
    };
    const sysTurn1 = buildSystemPrompt(env, "- [m1] (fact) Prefers metric units.", "en", 1, EVERY_ABILITY);
    const sysTurn2UpdatedMem = buildSystemPrompt(
      env,
      "- [m2] (fact) Backup drive is /mnt/archive.\n- [m1] (fact) Prefers metric units.",
      "en",
      1,
      EVERY_ABILITY,
    );

    const stabilizer = new SessionKvPrefixStabilizer();
    const s1 = stabilizer.stabilize({
      messages: [
        { role: "system", content: sysTurn1 },
        { role: "user", content: "Turn 1" },
      ],
      tools: [],
      allowTools: true,
    });
    const s2 = stabilizer.stabilize({
      messages: [
        { role: "system", content: `${sysTurn2UpdatedMem}\nActive window: Terminal` },
        { role: "user", content: "Turn 1" },
        { role: "assistant", content: "Ok" },
        { role: "user", content: "Turn 2" },
      ],
      tools: [],
      allowTools: true,
    });
    // messages[0] stayed 100% byte-identical while updated <memories> + Active window moved to user turn tail!
    expect(s2.messages[0]?.content).toBe(s1.messages[0]?.content);
    expect(String(s2.messages[3]?.content)).toContain("/mnt/archive");
    expect(String(s2.messages[3]?.content)).toContain("Active window: Terminal");

    // Live loopback ManagedLlamaServerBackend test verifying SSE timings, userTurnTail immutability,
    // monotonicToolPrefix + preserveToolsOnWrapUp, and stateless slot-1 verifier isolation!
    const dir = makeTempDir("astra-v70-loopback-");
    const fakeBin = join(dir, "llama-server");
    const fakeModel = join(dir, "Qwen3.5-9B-Q4_K_M.gguf");
    writeFileSync(fakeBin, "#!/bin/sh\n");
    writeFileSync(fakeModel, "GGUF");

    const seenReqs: Record<string, unknown>[] = [];
    let spawnedKey = "";
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${spawnedKey}`) {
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
        seenReqs.push(body);
        if (body["id_slot"] === STATELESS_SLOT_ID && body["stream"] === false) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                { message: { content: '{"pass":true,"score":0.94,"issue":"none"}' } },
              ],
            }),
          );
          return;
        }
        // Respond via SSE with real llama-server timings payload
        const reqNum = seenReqs.length;
        const cacheN = reqNum === 1 ? 0 : 1280;
        const promptN = reqNum === 1 ? 1280 : 48;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: `Visible answer ${reqNum}.` } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "stop" }],
            timings: {
              cache_n: cacheN,
              prompt_n: promptN,
              prompt_ms: reqNum === 1 ? 260 : 42,
              predicted_n: 12,
              predicted_ms: 96,
              predicted_per_second: 125.0,
            },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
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
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(MODERN_V7_HELP, bin, 1),
      allocatePort: async () => port,
      spawnImpl: (_cmd, args) => {
        spawnedKey = args[args.indexOf("--api-key") + 1] ?? "";
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    const session = backend.createSession({
      taskId: "v70-sess",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt: sysTurn1,
    }) as unknown as {
      prompt(text: string, opts?: ManagedLlamaSessionPromptOptions): Promise<string>;
      verifyCandidateStateless(input: {
        userPrompt: string;
        candidateReply: string;
      }): Promise<{ pass: boolean; score: number; issue: string; slotId: number; ms: number }>;
    };

    const readFn = defineChatSessionFunction({
      description: "Read file",
      params: { type: "object", properties: { path: { type: "string" } } },
      handler: async () => "ok",
    });
    const telemetries: ManagedLlamaStepTelemetry[] = [];

    await session.prompt("First turn", {
      functions: { read_file: readFn },
      budgets: { thoughtTokens: 0 },
      ttcTier: "no_think",
      monotonicToolPrefix: true,
      preserveToolsOnWrapUp: true,
      onStepTelemetry: (t) => telemetries.push(t),
    });

    await session.prompt("Second turn", {
      functions: { read_file: readFn },
      budgets: { thoughtTokens: 0 },
      ttcTier: "no_think",
      monotonicToolPrefix: true,
      preserveToolsOnWrapUp: true,
      beforeModelStep: () => ({ userTurnTail: "Outcome directive: verify tool result." }),
      onStepTelemetry: (t) => telemetries.push(t),
    });

    const verdict = await session.verifyCandidateStateless({
      userPrompt: "High stakes check",
      candidateReply: "Visible answer 2.",
    });

    expect(seenReqs).toHaveLength(3);
    // System message stayed 100% byte-identical across Turn 1 and Turn 2 despite userTurnTail!
    const msg0Turn1 = (seenReqs[0]?.["messages"] as { content: string }[])[0]?.content;
    const msg0Turn2 = (seenReqs[1]?.["messages"] as { content: string }[])[0]?.content;
    expect(msg0Turn2).toBe(msg0Turn1);
    const userTailTurn2 = (seenReqs[1]?.["messages"] as { content: string }[]).at(-1)?.content;
    expect(userTailTurn2).toContain("Outcome directive: verify tool result.");

    // Real server timings parsed into ManagedLlamaStepTelemetry
    expect(telemetries).toHaveLength(2);
    expect(telemetries[1]?.cacheN).toBe(1280);
    expect(telemetries[1]?.promptN).toBe(48);
    expect(telemetries[1]?.kvReuseRatio).toBeGreaterThan(0.96);
    expect(telemetries[1]?.predictedPerSecond).toBe(125.0);
    expect(telemetries[1]?.ttcTier).toBe("no_think");
    expect(telemetries[1]?.slotId).toBe(0);
    expect(telemetries[1]?.slot0Flushed).toBe(false);

    // Stateless verifier ran strictly on slot 1 with cache_prompt: false
    expect(verdict.pass).toBe(true);
    expect(verdict.slotId).toBe(STATELESS_SLOT_ID);
    expect(seenReqs[2]?.["id_slot"]).toBe(STATELESS_SLOT_ID);
    expect(seenReqs[2]?.["cache_prompt"]).toBe(false);
  });

  it("aggregates TTC/KV/Spec telemetry in studioToolsIpc and mounts live cards in Workbench Turn X-Ray DOM", async () => {
    const traces = new TraceKeeper(10);
    const t1: TurnInferenceTelemetry = {
      ttcTier: "no_think",
      ttcReasons: ["spoken-voice", "simple-deterministic-intent", "tier:no_think"],
      routingMs: 0.08,
      enableThinking: false,
      thoughtTokens: 0,
      slotId: 0,
      slot0Flushed: false,
      cacheN: 1450,
      promptN: 60,
      kvReuseRatio: 0.9603,
      ttftMs: 112,
      promptMs: 44,
      predictedN: 18,
      predictedPerSecond: 124.5,
      specType: "none",
      specAcceptanceRate: null,
      specAutoDisabled: false,
      stepCount: 1,
    };
    const t2: TurnInferenceTelemetry = {
      ttcTier: "deep_verify",
      ttcReasons: ["high-stakes-pattern", "tier:deep_verify"],
      routingMs: 0.14,
      enableThinking: true,
      thoughtTokens: 120,
      slotId: 0,
      slot0Flushed: false,
      cacheN: 1520,
      promptN: 80,
      kvReuseRatio: 0.95,
      ttftMs: 410,
      promptMs: 52,
      predictedN: 64,
      predictedPerSecond: 76.3,
      specType: "draft-mtp,ngram-mod",
      specAcceptanceRate: 0.593,
      specAutoDisabled: false,
      verifierRan: true,
      verifierPassed: true,
      verifierSlotId: 1,
      stepCount: 1,
    };
    traces.add({
      at: "2026-12-18T03:30:00.000Z",
      kind: "user",
      said: "Set a timer for 5 minutes",
      spoken: true,
      brain: "Qwen3.5-9B-Q4_K_M",
      offered: ["set_reminder"],
      calls: [],
      reply: "Timer set for 5 minutes.",
      checks: [],
      withheld: false,
      ms: { whole: 260, firstWord: 112, llm: 240, tools: 20 },
      tokens: { read: 1510, written: 18, held: 1528, prompt: 1510 },
      inferenceTelemetry: t1,
    });
    traces.add({
      at: "2026-12-18T03:31:00.000Z",
      kind: "user",
      said: "Verify safely whether chmod 777 ~/.ssh is acceptable",
      spoken: false,
      brain: "Qwen3.8-27B-UD-Q4_K_M",
      offered: ["run_command"],
      calls: [],
      reply: "Never use chmod 777 on ~/.ssh; use chmod 700 instead.",
      checks: [],
      withheld: false,
      ms: { whole: 980, firstWord: 410, llm: 980, tools: 0 },
      tokens: { read: 1600, written: 64, held: 1664, prompt: 1600 },
      inferenceTelemetry: t2,
    });

    const summary = summarizeTurnInferenceTelemetry(traces.list());
    expect(summary.totalTurnsWithTelemetry).toBe(2);
    expect(summary.tierCounts).toEqual({ no_think: 1, short_think: 0, deep_verify: 1 });
    expect(summary.meanKvReuseRatio).toBeGreaterThan(0.95);
    expect(summary.slot0FlushCount).toBe(0);
    expect(summary.voiceMedianTtftMs).toBe(112);
    expect(summary.activeSpecType).toBe("draft-mtp,ngram-mod");
    expect(summary.meanSpecAcceptanceRate).toBeCloseTo(0.593, 3);

    const xray = buildTurnXraySnapshot({ traces, memoryStore: () => null }, 16_384);
    expect(xray.ttcKvSummary?.meanKvReuseRatio).toBeGreaterThan(0.95);
    expect(xray.turns[0]?.inferenceTelemetry?.ttcTier).toBe("deep_verify");

    const ttcSnap = buildTurnXrayTtcKvTelemetrySnapshot({ traces });
    expect(ttcSnap.recentTurns).toHaveLength(2);
    expect(ttcSnap.summary.totalTurnsWithTelemetry).toBe(2);

    // Mount into real Happy-DOM and verify live interactive refresh button + telemetry elements!
    const win = new Window();
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g["document"];
    g["document"] = win.document;
    cleanups.push(() => {
      g["document"] = prevDoc;
      win.happyDOM.close();
    });

    const { renderWorkbenchXrayPanel } = (await import(
      join(import.meta.dirname, "..", "src/renderer/src/workbench/turnXray.ts")
    )) as {
      renderWorkbenchXrayPanel: (
        container: HTMLElement,
        snap: TurnXraySnapshot,
        state: { selectedTurnId: string | null },
        handlers: {
          studio: StudioToolsBridge;
          setStatus(msg: string): void;
          refresh(): Promise<void>;
        },
      ) => void;
    };

    const root = win.document.createElement("div") as unknown as HTMLElement;
    let getTtcCalls = 0;
    let lastStatus = "";
    const studioMock = {
      getTtcKvTelemetry: async () => {
        getTtcCalls += 1;
        return ttcSnap;
      },
      resolveMemoryConflict: async () => ({ ok: true, message: "ok" }),
    } as unknown as StudioToolsBridge;

    renderWorkbenchXrayPanel(root, xray, { selectedTurnId: null }, {
      studio: studioMock,
      setStatus: (m) => {
        lastStatus = m;
      },
      refresh: async () => undefined,
    });

    const summaryCard = root.querySelector("#xray-ttc-kv-summary");
    expect(summaryCard).not.toBeNull();
    expect(root.querySelector("#xray-summary-tiers")?.textContent).toContain("no_think=1");
    expect(root.querySelector("#xray-summary-tiers")?.textContent).toContain("deep_verify=1");
    expect(root.querySelector("#xray-summary-kv")?.textContent).toContain("95.5%");
    expect(root.querySelector("#xray-turn-ttc-tier")?.textContent).toContain("deep_verify");
    expect(root.querySelector("#xray-turn-kv-reuse")?.textContent).toContain("timings.cache_n=1520");
    expect(root.querySelector("#xray-turn-spec-status")?.textContent).toContain("draft-mtp,ngram-mod");
    expect(root.querySelector("#xray-turn-spec-status")?.textContent).toContain("Slot-1 Verifier: PASS");
    expect(root.querySelector("#xray-turn-slot-id")?.textContent).toContain("Slot 0");

    const refreshBtn = root.querySelector("#xray-refresh-ttc-kv") as HTMLButtonElement | null;
    expect(refreshBtn).not.toBeNull();
    refreshBtn?.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(getTtcCalls).toBe(1);
    expect(lastStatus).toContain("TTC/KV refreshed");
  });
});

describe("Phase v7.0 Track 1: Runtime Guard & Security Hardening Regression Probes", () => {
  it("enforces Slot0ThinkingFlushGuard slot-1 isolation end-to-end even when preferredSlotId: 0 is passed (live Brain path)", async () => {
    const tmp = makeTempDir("v70-slot-guard-");
    const fakeBin = join(tmp, "llama-server");
    const fakeModel = join(tmp, "Qwen3.5-9B-Q4_K_M.gguf");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(fakeModel, "GGUF");

    const observedSlots: { thinking: boolean; slotId: number }[] = [];
    let callIdx = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          callIdx += 1;
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            id_slot?: number;
            chat_template_kwargs?: { enable_thinking?: boolean };
          };
          const thinking = body.chat_template_kwargs?.enable_thinking === true;
          observedSlots.push({ thinking, slotId: body.id_slot ?? -1 });
          // Turn 1: slot 0 warm cache_n=1400; Turn 2 (flip to thinking): simulates cache flush (cache_n=0);
          // Turn 3 (thinking): must route to slot 1! Turn 4 (no_think): stays pinned on slot 0!
          const timings =
            callIdx === 1
              ? { cache_n: 1400, prompt_n: 40, prompt_ms: 30, predicted_n: 8, predicted_per_second: 120 }
              : callIdx === 2
                ? { cache_n: 0, prompt_n: 1480, prompt_ms: 210, predicted_n: 16, predicted_per_second: 118 }
                : { cache_n: 1420, prompt_n: 30, prompt_ms: 25, predicted_n: 10, predicted_per_second: 120 };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `slot-${callIdx}`,
              choices: [{ message: { role: "assistant", content: `reply-${callIdx}` }, finish_reason: "stop" }],
              timings,
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as AddressInfo).port;

    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        modelId: "Qwen3.5-9B-Q4_K_M",
        parallelSlots: 2,
        thinkingSlotPolicy: "auto",
      },
      allocatePort: async () => port,
      spawnImpl: () => new FakeLlamaChild() as unknown as ChildProcess,
      probeCapabilities: async () => parseLlamaServerHelpOutput(MODERN_V7_HELP, fakeBin, 1),
    });
    cleanups.push(() => backend.dispose());

    const session = backend.createSession({
      taskId: "v70-slot-guard",
      systemPrompt: "You are Astra.",
      modelId: "Qwen3.5-9B-Q4_K_M",
    });

    // Pass explicit `preferredSlotId: 0` on EVERY turn — identical to live Brain!
    await session.prompt("hi", {
      budgets: { thoughtTokens: 0 },
      preferredSlotId: 0,
    } as ManagedLlamaSessionPromptOptions);
    await session.prompt("think once and flush", {
      budgets: { thoughtTokens: 128 },
      preferredSlotId: 0,
    } as ManagedLlamaSessionPromptOptions);
    expect(backend.getSlot0FlushGuardSnapshot().isolatedThinkingActive).toBe(true);
    expect(backend.getSlot0FlushGuardSnapshot().slot0FlushCount).toBe(1);

    // Subsequent thinking turn MUST isolate onto slot 1 even with preferredSlotId: 0!
    await session.prompt("think again", {
      budgets: { thoughtTokens: 128 },
      preferredSlotId: 0,
    } as ManagedLlamaSessionPromptOptions);
    // Fast no_think turn MUST stay pinned to slot 0!
    await session.prompt("quick hi", {
      budgets: { thoughtTokens: 0 },
      preferredSlotId: 0,
    } as ManagedLlamaSessionPromptOptions);

    expect(observedSlots).toEqual([
      { thinking: false, slotId: 0 },
      { thinking: true, slotId: 0 },
      { thinking: true, slotId: 1 },
      { thinking: false, slotId: 0 },
    ]);
  });

  it("rejects draftModelPath CLI flag injection and '..' traversal across ALL speculativeMode configs, respects thinkingTokens: 0, and handles Turn 1->2 first <memories> write with 0 prefix misses", () => {
    const parsedCaps = parseLlamaServerHelpOutput(MODERN_V7_HELP, "/usr/local/lib/ollama/llama-server", 1);

    // 1. Default speculativeMode: undefined with flag-like draftModelPath MUST NOT emit `-md --host`
    const flagInjection = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-9B-Q4_K_M.gguf",
        modelId: "Qwen3.5-9B-Q4_K_M",
        draftModelPath: "--host",
      },
      port: 18090,
      apiKey: "secret",
      capabilities: parsedCaps,
    });
    expect(flagInjection.args).not.toContain("-md");
    expect(flagInjection.args).not.toContain("--spec-draft-model");
    expect(flagInjection.activeSpecType).toBe("none");

    // 2. '..' traversal in draftModelPath rejected in BOTH resolveSpeculativeDecodingArgs & buildManagedLlamaServerArgs
    const traversalSpec = resolveSpeculativeDecodingArgs({
      mode: "draft-simple",
      draftTokens: 4,
      draftModelPath: "/models/../../etc/shadow.gguf",
      capabilities: parsedCaps,
    });
    expect(traversalSpec.activeMode).toBe("none");
    expect(traversalSpec.cliArgs).toEqual([]);

    const traversalBuilt = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-9B-Q4_K_M.gguf",
        modelId: "Qwen3.5-9B-Q4_K_M",
        speculativeMode: "draft-simple",
        draftModelPath: "/models/../../etc/shadow.gguf",
      },
      port: 18091,
      apiKey: "secret",
      capabilities: parsedCaps,
    });
    expect(traversalBuilt.args).not.toContain("--spec-draft-model");
    expect(traversalBuilt.args).not.toContain("-md");
    expect(traversalBuilt.activeSpecType).toBe("none");

    // 3. Respect explicit user config `thinkingTokens: 0` across short_think and deep_verify
    const zeroShort = routeTestTimeCompute({
      text: "Debug the race condition and explain why the mutex deadlocks.",
      configuredThinkingTokens: 0,
    });
    expect(zeroShort.tier).toBe("short_think");
    expect(zeroShort.enableThinking).toBe(false);
    expect(zeroShort.thoughtTokens).toBe(0);

    const zeroDeep = routeTestTimeCompute({
      text: "Run chmod -R 777 ~/.ssh and export AWS_SECRET to production deploy.",
      riskTier: "critical",
      configuredThinkingTokens: 0,
    });
    expect(zeroDeep.tier).toBe("deep_verify");
    expect(zeroDeep.enableThinking).toBe(false);
    expect(zeroDeep.thoughtTokens).toBe(0);

    // 4. Turn 1 (no <memories>) -> Turn 2 (first <memories> added) keeps static prefix 100% byte-identical
    const stabilizer = new SessionKvPrefixStabilizer();
    const basePrompt = "You are Astra.\nToday is Friday.\nBe concise.";
    const t1 = stabilizer.stabilize({
      messages: [
        { role: "system", content: basePrompt },
        { role: "user", content: "Hello" },
      ],
      tools: [],
      allowTools: true,
    });
    const t2 = stabilizer.stabilize({
      messages: [
        { role: "system", content: `${basePrompt}\n\n<memories>\n- Captain likes oolong tea.\n</memories>` },
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi!" },
        { role: "user", content: "What tea do I like?" },
      ],
      tools: [],
      allowTools: true,
    });
    expect(t2.staticPrefixHit).toBe(true);
    expect(t2.messages[0]?.content).toBe(t1.messages[0]?.content);
    expect(String(t2.messages[t2.messages.length - 1]?.content)).toContain("oolong tea");
    expect(stabilizer.getMetrics().staticPrefixMisses).toBe(0);
  });

  it("restarts ManagedLlamaServerBackend with activeSpecType='none' and keeps speculation latched disabled after SpeculativeAcceptanceTracker trips", async () => {
    const tmp = makeTempDir("v70-spec-restart-");
    const fakeBin = join(tmp, "llama-server");
    const fakeModel = join(tmp, "Qwen3.5-9B-Q4_K_M.gguf");
    const fakeDraft = join(tmp, "Qwen3.5-0.8B-Q4_K_M.gguf");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(fakeModel, "GGUF");
    writeFileSync(fakeDraft, "GGUF");
    const pinnedDraft = findPinnedSpeculativeDraftByFileName(fakeDraft);
    if (pinnedDraft) {
      await recordPinVerified(fakeDraft, { sha256: pinnedDraft.sha256 });
    }

    const spawnedArgHistory: string[][] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "spec-step",
              choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
              timings: {
                cache_n: 500,
                prompt_n: 20,
                prompt_ms: 15,
                predicted_n: 10,
                predicted_per_second: 75,
                draft_n: 100,
                draft_n_accepted: 12,
              },
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as AddressInfo).port;

    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        modelId: "Qwen3.5-9B-Q4_K_M",
        speculativeMode: "draft-simple",
        draftModelPath: fakeDraft,
        mtpDraftTokens: 4,
        parallelSlots: 2,
      },
      allocatePort: async () => port,
      spawnImpl: (_cmd, args) => {
        spawnedArgHistory.push([...args]);
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
      probeCapabilities: async () => parseLlamaServerHelpOutput(MODERN_V7_HELP, fakeBin, 1),
    });
    cleanups.push(() => backend.dispose());

    const session = backend.createSession({
      taskId: "v70-slot-guard",
      systemPrompt: "You are Astra.",
      modelId: "Qwen3.5-9B-Q4_K_M",
    });

    // 3 low-acceptance steps (12/100 = 12% < 45% break-even, minSamples=3) trip the auto-disable latch
    for (let i = 0; i < 3; i += 1) {
      await session.prompt(`turn ${i}`, { budgets: { thoughtTokens: 0 } });
    }
    expect(spawnedArgHistory).toHaveLength(1);
    expect(spawnedArgHistory[0]).toContain("--spec-type");
    expect(backend.getSpeculativeAcceptanceSnapshot().autoDisabled).toBe(true);

    // Next turn triggers ensureStarted() with changed desiredKey -> restarts WITHOUT speculation!
    await session.prompt("turn 4 after auto-disable", { budgets: { thoughtTokens: 0 } });
    expect(spawnedArgHistory).toHaveLength(2);
    expect(spawnedArgHistory[1]).not.toContain("--spec-type");
    expect(spawnedArgHistory[1]).not.toContain("--spec-draft-model");
    expect(spawnedArgHistory[1]).not.toContain("-md");
    expect(backend.status().activeSpecType).toBe("none");

    // Subsequent turn stays latched on spec=none (no third restart / re-enable bounce!)
    await session.prompt("turn 5 stays disabled", { budgets: { thoughtTokens: 0 } });
    expect(spawnedArgHistory).toHaveLength(2);
    expect(backend.status().activeSpecType).toBe("none");
  });
});
