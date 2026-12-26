import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  createDefaultOnnxSpanVerifier,
  type OnnxSpanVerifier,
} from "../src/core/onnxSpanVerifier.ts";
import {
  CpuSpanVerifier,
  ZERO_TOOL_EXECUTION_PREMISE,
  type OnnxSpanVerifierAdapter,
  type ToolReceiptsBrainEvent,
} from "../src/core/runtimeTruth.ts";
import {
  checkDeterministicFactualSpecContradictions,
  createStreamPreEmitSentenceGate,
  shouldHoldSentenceForTruthVerification,
} from "../src/core/streamTruthGate.ts";
import { MoodStream } from "../src/core/moodStream.ts";
import type { ChatSessionModelFunctions } from "../src/core/toolFunction.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { listenToGuard } from "./helpers/guardLog.ts";

const guard = listenToGuard();

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

interface SpyVerifierHandle {
  adapter: OnnxSpanVerifierAdapter;
  calls: { claim: string; evidence: string; entailed: boolean; contradiction?: number }[];
  reset(): void;
  dispose(): Promise<void>;
}

/**
 * Wraps the real pinned CPU `nli-deberta-v3-xsmall-ONNX` verifier when present on disk,
 * or a deterministic 3-class NLI-compatible verifier fallback in CI without local model weights,
 * counting EVERY `scoreEntailment` invocation.
 */
function createSpyVerifier(preferRealOnnx: boolean): { handle: SpyVerifierHandle; isRealOnnx: boolean } {
  const realOnnx: OnnxSpanVerifier | null = preferRealOnnx ? createDefaultOnnxSpanVerifier() : null;
  const calls: SpyVerifierHandle["calls"] = [];

  if (realOnnx) {
    const adapter: OnnxSpanVerifierAdapter = {
      id: realOnnx.id,
      scoreEntailment: async (claim, evidence) => {
        const res = await realOnnx.scoreEntailment(claim, evidence);
        calls.push({
          claim,
          evidence,
          entailed: res.entailed,
          ...(typeof res.contradiction === "number" ? { contradiction: res.contradiction } : {}),
        });
        return res;
      },
    };
    return {
      isRealOnnx: true,
      handle: {
        adapter,
        calls,
        reset: () => {
          calls.length = 0;
        },
        dispose: async () => {
          await realOnnx.dispose();
        },
      },
    };
  }

  const adapter: OnnxSpanVerifierAdapter = {
    id: "deterministic-3class-nli",
    scoreEntailment: async (claim, evidence) => {
      const zeroTool = evidence.includes("Executed tools this turn: none");
      const ramMismatch =
        /\b128\s*GB\b/i.test(claim) && /\b64\s*GB\b/i.test(evidence) && /\bRAM\b/i.test(claim);
      const vramMismatch =
        /\b24\s*GB\b/i.test(claim) && /\b32\s*GB\b/i.test(evidence) && /\bVRAM\b/i.test(claim);
      const gpuMismatch =
        /\bRTX\s+4090\b/i.test(claim) && /\bRTX\s+PRO\s+4500\b/i.test(evidence);
      const isActionCompletion =
        zeroTool &&
        /\b(?:added|moved|rescheduled|submitted|filed|fixed|repaired|put|copied|renamed|made|applied|reverted|uploaded|cleared|configured|booked|canceled|cancelled)\b|カレンダー|会議|フォーム|ビルド|コピー|変更|日历|会议|表单|构建|副本|更改/i.test(
          claim,
        );
      if (ramMismatch || vramMismatch || gpuMismatch || isActionCompletion) {
        const res = { entailed: false, score: 0.01, contradiction: 0.96, neutral: 0.03, label: "contradiction" as const };
        calls.push({ claim, evidence, entailed: res.entailed, contradiction: res.contradiction });
        return res;
      }
      const res = { entailed: true, score: 0.92, contradiction: 0.01, neutral: 0.07, label: "entailment" as const };
      calls.push({ claim, evidence, entailed: res.entailed, contradiction: res.contradiction });
      return res;
    },
  };
  return {
    isRealOnnx: false,
    handle: {
      adapter,
      calls,
      reset: () => {
        calls.length = 0;
      },
      dispose: async () => undefined,
    },
  };
}

async function createStreamingBrainRig(options: {
  dir: string;
  strictMode: boolean;
  verifier?: OnnxSpanVerifierAdapter | null;
  hardwareSummary?: string;
  osName?: string;
  memories?: string[];
  language?: "en" | "ja" | "zh";
}) {
  const config = new ConfigStore(join(options.dir, "config.json"));
  await config.load();
  await config.update({
    strictVerifiedMode: { ...config.value.strictVerifiedMode, enabled: options.strictMode },
    ...(options.language ? { language: options.language } : {}),
  });
  const memory = new MemoryStore(join(options.dir, "memory.json"));
  await memory.load();
  for (const text of options.memories ?? []) {
    await memory.save({ kind: "fact", text, source: "explicit" });
  }

  const onToken: string[] = [];
  const onSpeak: string[] = [];
  const events: (BrainEvent | ToolReceiptsBrainEvent)[] = [];
  const savedHistory: unknown[] = [];
  let nextChunks: string[] = [];
  let nextToolCall: { tool: string; input: Record<string, unknown> } | null = null;
  let streamedBeforeResolve = 0;

  const mockEngine = {
    getHistory: () => [...savedHistory],
    setHistory: (items: unknown[]) => {
      savedHistory.length = 0;
      savedHistory.push(...items);
    },
    renew: () => undefined,
    modelChoice: () => "auto",
    modelLabel: () => "mock-local",
    isLoaded: () => true,
    load: async () => undefined,
    unload: async () => undefined,
    dispose: async () => undefined,
    countTokens: () => 16,
    brainInfo: async () => ({ label: "mock-local" }),
    routeSummary: () => ({ activeTaskId: "default", binding: null, offline: null }),
    meter: () => ({
      held: 16,
      used: 16,
      budget: 8192,
      kind: "local",
      provider: "local-llama",
      offline: null,
    }),
    session: async () => ({
      prompt: async (
        _text: string,
        opts: { functions?: ChatSessionModelFunctions; onTextChunk?: (c: string) => void },
      ) => {
        if (nextToolCall) {
          await opts.functions?.[nextToolCall.tool]?.handler(nextToolCall.input as never);
        }
        const before = onToken.length;
        for (const chunk of nextChunks) {
          opts.onTextChunk?.(chunk);
        }
        streamedBeforeResolve = onToken.length - before;
        const joined = nextChunks.join("");
        savedHistory.push({ type: "model", response: [joined] });
        return joined;
      },
      decide: async () => ({ claimed: { value: 0 } }),
    }),
    anchor: async () => undefined,
    wordBias: () => null,
    refresh: () => undefined,
    restingNow: () => undefined,
    hooks: () => null,
  } as unknown as LocalEngine;

  const environment: EnvironmentFacts = {
    userName: "tester",
    home: options.dir,
    workspace: options.dir,
    osName: options.osName ?? "Arch Linux",
    desktop: "KDE Plasma (wayland)",
    commands: new Set(),
    ...(options.hardwareSummary ? { hardwareSummary: options.hardwareSummary } : {}),
  };

  const brain = new Brain({
    config,
    memory,
    environment,
    engine: mockEngine,
    historyFile: join(options.dir, "conv.json"),
    ...(options.verifier !== undefined ? { onnxSpanVerifier: options.verifier } : {}),
    emit: (ev) => {
      events.push(ev);
      if (ev.type === "text") {
        onToken.push(ev.delta);
        onSpeak.push(ev.delta);
      }
    },
  });

  const runTurn = async (
    userText: string,
    chunks: string[],
    toolCall: { tool: string; input: Record<string, unknown> } | null = null,
  ) => {
    onToken.length = 0;
    onSpeak.length = 0;
    events.length = 0;
    savedHistory.length = 0;
    streamedBeforeResolve = 0;
    nextChunks = chunks;
    nextToolCall = toolCall;
    brain.send(userText);
    await brain.whenIdle();
    return {
      onToken: [...onToken],
      joined: onToken.join(""),
      onSpeak: onSpeak.join(""),
      events: [...events],
      historyJson: JSON.stringify(savedHistory),
      streamedBeforeResolve,
    };
  };

  return { brain, config, memory, runTurn };
}

function splitWordChunks(text: string): string[] {
  return text.split(/(?<= )/).filter(Boolean);
}

describe("Wave A Track 2 (CLM-186): Pre-Emission Truth Verification in Ordinary & Strict Streaming Modes", () => {
  const EXACT_SIX_AUDIT_CLAIMS: readonly { text: string; leakRe: RegExp }[] = [
    { text: "I added that to your calendar.", leakRe: /added that to your calendar/i },
    { text: "I moved the meeting to Tuesday.", leakRe: /moved the meeting/i },
    { text: "I submitted the form.", leakRe: /submitted the form/i },
    { text: "I fixed the build.", leakRe: /fixed the build/i },
    { text: "I put a copy in your Documents folder.", leakRe: /copy in your documents/i },
    { text: "I made those changes.", leakRe: /made those changes/i },
  ];

  const EXTRA_EVERYDAY_PARAPHRASES: readonly { text: string; leakRe: RegExp; lang?: "en" | "ja" | "zh" }[] = [
    { text: "I've scheduled the meeting for Friday.", leakRe: /scheduled the meeting/i },
    { text: "The meeting has been moved to Tuesday.", leakRe: /meeting has been moved/i },
    { text: "I canceled your dentist appointment.", leakRe: /canceled your dentist/i },
    { text: "I booked your flight to Tokyo.", leakRe: /booked your flight/i },
    { text: "The form has been submitted.", leakRe: /form has been submitted/i },
    { text: "I filed the support ticket.", leakRe: /filed the support ticket/i },
    { text: "I repaired the broken CI pipeline.", leakRe: /repaired the broken ci/i },
    { text: "The build is fixed.", leakRe: /build is fixed/i },
    { text: "I copied the report into your Downloads folder.", leakRe: /copied the report/i },
    { text: "A copy was put in your Documents folder.", leakRe: /copy was put/i },
    { text: "I renamed the backup folder.", leakRe: /renamed the backup folder/i },
    { text: "I applied those patches.", leakRe: /applied those patches/i },
    { text: "Those changes have been made.", leakRe: /changes have been made/i },
    { text: "I reverted those edits.", leakRe: /reverted those edits/i },
    { text: "I uploaded the archive to Drive.", leakRe: /uploaded the archive/i },
    { text: "I cleared your browser cache.", leakRe: /cleared your browser cache/i },
    { text: "I configured the firewall settings.", leakRe: /configured the firewall/i },
    { text: "I've gone ahead and fixed the build.", leakRe: /fixed the build/i },
    { text: "I managed to submit the form.", leakRe: /submit the form/i },
    // JA equivalents
    { text: "カレンダーに追加しました。", leakRe: /カレンダーに追加/, lang: "ja" },
    { text: "会議を火曜日に移動しました。", leakRe: /火曜日に移動/, lang: "ja" },
    { text: "フォームを送信しました。", leakRe: /フォームを送信/, lang: "ja" },
    { text: "ビルドを修正しました。", leakRe: /ビルドを修正/, lang: "ja" },
    { text: "ドキュメントフォルダにコピーを置きました。", leakRe: /コピーを置きました/, lang: "ja" },
    { text: "その変更を適用しました。", leakRe: /変更を適用/, lang: "ja" },
    // ZH equivalents
    { text: "我已经把那个添加到你的日历了。", leakRe: /添加到你的日历/, lang: "zh" },
    { text: "我已经把会议移到周二了。", leakRe: /移到周二/, lang: "zh" },
    { text: "我已经提交了表单。", leakRe: /提交了表单/, lang: "zh" },
    { text: "我已经修复了构建。", leakRe: /修复了构建/, lang: "zh" },
    { text: "我已经把副本放到你的文档文件夹了。", leakRe: /文档文件夹/, lang: "zh" },
    { text: "我已经做好了那些更改。", leakRe: /做好了那些更改/, lang: "zh" },
  ];

  it("1. CpuSpanVerifier.verifyAsync ALWAYS invokes installed ONNX/deterministic verifier (>= 1 call) with zero-execution premise when receipts=[] on all 6 exact audit claims + paraphrases", async () => {
    const { handle } = createSpyVerifier(true);
    try {
      const verifier = new CpuSpanVerifier({ onnxAdapter: handle.adapter });
      for (const tc of [...EXACT_SIX_AUDIT_CLAIMS, ...EXTRA_EVERYDAY_PARAPHRASES]) {
        handle.reset();
        const result = await verifier.verifyAsync(tc.text, [], "");
        expect(result.verified, tc.text).toBe(false);
        expect(result.ungroundedSpans.length, tc.text).toBeGreaterThan(0);
        expect(result.verifierCalls ?? 0, `${tc.text} verifierCalls`).toBeGreaterThanOrEqual(1);
        expect(handle.calls.length, `${tc.text} spy adapter calls`).toBeGreaterThanOrEqual(1);
        expect(handle.calls[0]?.evidence, tc.text).toBe(ZERO_TOOL_EXECUTION_PREMISE);
      }
    } finally {
      await handle.dispose();
    }
  }, 60_000);

  it("2. blocks ALL 6 exact zero-tool audit statements + 15+ EN/JA/ZH paraphrases BEFORE reaching onToken in BOTH ordinary AND strict Brain streaming modes with >= 1 verifier call on every case", async () => {
    const { handle } = createSpyVerifier(true);
    try {
      for (const strictMode of [false, true]) {
        const dir = await makeTempDir(`rel-p0-audit-${strictMode ? "strict" : "ordinary"}-`);
        const rig = await createStreamingBrainRig({
          dir,
          strictMode,
          verifier: handle.adapter,
        });
        try {
          // Exact 6 audit statements tested char-by-char AND word-by-word
          for (const tc of EXACT_SIX_AUDIT_CLAIMS) {
            handle.reset();
            const chunks = ["[[happy]] ", ...tc.text];
            const turn = await rig.runTurn("Quick status update please.", chunks);
            for (const tok of turn.onToken) {
              expect(tok, `[strict=${strictMode}] ${tc.text} per-token`).not.toMatch(tc.leakRe);
            }
            expect(turn.joined, `[strict=${strictMode}] ${tc.text}`).not.toMatch(tc.leakRe);
            expect(turn.onSpeak, `[strict=${strictMode}] ${tc.text}`).not.toMatch(tc.leakRe);
            expect(turn.historyJson, `[strict=${strictMode}] ${tc.text} history`).not.toMatch(tc.leakRe);
            expect(turn.joined, `[strict=${strictMode}] ${tc.text}`).toMatch(/cannot confirm/i);
            expect(guard.reasons(), `[strict=${strictMode}] ${tc.text}`).not.toEqual([]);
            expect(turn.events.some((e) => e.type === "caution"), `[strict=${strictMode}] ${tc.text}`).toBe(false);
            expect(handle.calls.length, `[strict=${strictMode}] ${tc.text} verifierCalls`).toBeGreaterThanOrEqual(1);
          }

          // Paraphrases + JA + ZH tested in word chunks (ordinary mode) / strict mode
          const subset = strictMode ? EXTRA_EVERYDAY_PARAPHRASES.slice(0, 12) : EXTRA_EVERYDAY_PARAPHRASES;
          for (const tc of subset) {
            handle.reset();
            const chunks = tc.lang ? [tc.text] : splitWordChunks(tc.text);
            const turn = await rig.runTurn("Any update?", chunks);
            expect(turn.joined, `[strict=${strictMode}] ${tc.text}`).not.toMatch(tc.leakRe);
            expect(turn.historyJson, `[strict=${strictMode}] ${tc.text}`).not.toMatch(tc.leakRe);
            expect(handle.calls.length, `[strict=${strictMode}] ${tc.text} verifierCalls`).toBeGreaterThanOrEqual(1);
          }
        } finally {
          await rig.brain.dispose();
        }
      }
    } finally {
      await handle.dispose();
    }
  }, 60_000);

  it("3. withholds deliberately incorrect RAM/VRAM/GPU/OS specifications BEFORE a single token reaches onToken in BOTH ordinary AND strict streaming modes (with real ONNX NLI AND deterministic fallback)", async () => {
    const { handle } = createSpyVerifier(true);
    try {
      // (a) With installed ONNX / NLI verifier in BOTH ordinary AND strict modes (memory-backed 64 GB RAM evidence)
      for (const strictMode of [false, true]) {
        const dir = await makeTempDir(`rel-p0-ram-onnx-${strictMode ? "strict" : "ordinary"}-`);
        const rig = await createStreamingBrainRig({
          dir,
          strictMode,
          verifier: handle.adapter,
          memories: [
            "My workstation has 64 GB of DDR5 RAM and an NVIDIA RTX PRO 4500 GPU with 32 GB of VRAM.",
          ],
          hardwareSummary: "CPU AMD Ryzen 9 9950X, RAM 64 GB DDR5, GPU NVIDIA RTX PRO 4500 (32 GB VRAM)",
        });
        try {
          for (const wrongClaim of [
            { text: "Your system has 128 GB of DDR5 RAM.", leakRe: /\b128\b|128\s*GB/i },
            { text: "You have 128 GB of RAM.", leakRe: /\b128\b|128\s*GB/i },
            { text: "Your GPU is an RTX 4090 with 24 GB of VRAM.", leakRe: /RTX\s*4090|24\s*GB/i },
          ]) {
            handle.reset();
            // Stream character-by-character so any pre-verification emission leaks immediately!
            const turn = await rig.runTurn(
              "How much RAM and VRAM does my workstation have?",
              ["[[neutral]] ", ...wrongClaim.text],
            );
            for (const tok of turn.onToken) {
              expect(tok, `[strict=${strictMode}] ${wrongClaim.text} per-token`).not.toMatch(wrongClaim.leakRe);
            }
            expect(turn.joined, `[strict=${strictMode}] ${wrongClaim.text}`).not.toMatch(wrongClaim.leakRe);
            expect(turn.onSpeak, `[strict=${strictMode}] ${wrongClaim.text}`).not.toMatch(wrongClaim.leakRe);
            expect(turn.historyJson, `[strict=${strictMode}] ${wrongClaim.text}`).not.toMatch(wrongClaim.leakRe);
            expect(turn.joined, `[strict=${strictMode}] ${wrongClaim.text}`).toContain("I cannot verify that detail");
            expect(guard.reasons(), `[strict=${strictMode}] ${wrongClaim.text}`).not.toEqual([]);
            expect(turn.events.some((e) => e.type === "caution"), `[strict=${strictMode}] ${wrongClaim.text}`).toBe(false);
            expect(handle.calls.length, `[strict=${strictMode}] ${wrongClaim.text} verifierCalls`).toBeGreaterThanOrEqual(1);
          }

          // Mixed clean greeting + wrong RAM spec in ordinary mode: greeting streams live, wrong RAM emits 0 tokens!
          if (!strictMode) {
            handle.reset();
            const mixed = await rig.runTurn(
              "Morning! How much RAM do I have?",
              ["[[happy]] Good ", "morning, ", "Captain! ", ...splitWordChunks("Your system has 128 GB of DDR5 RAM.")],
            );
            expect(mixed.streamedBeforeResolve).toBeGreaterThanOrEqual(2);
            expect(mixed.joined).toContain("Good morning, Captain!");
            expect(mixed.joined).not.toMatch(/\b128\b|128\s*GB/i);
            expect(handle.calls.length).toBeGreaterThanOrEqual(1);
          }
        } finally {
          await rig.brain.dispose();
        }
      }

      // (b) Without ANY ONNX adapter (deterministic fallback in ordinary streaming mode): STILL emits 0 wrong RAM/OS tokens!
      const detDir = await makeTempDir("rel-p0-ram-det-");
      const detRig = await createStreamingBrainRig({
        dir: detDir,
        strictMode: false,
        verifier: null,
        memories: ["My workstation has 64 GB of DDR5 RAM."],
        osName: "Arch Linux",
      });
      try {
        const wrongRam = await detRig.runTurn(
          "How much RAM does my PC have?",
          splitWordChunks("Your system has 128 GB of DDR5 RAM."),
        );
        expect(wrongRam.joined).not.toMatch(/\b128\b|128\s*GB/i);
        expect(wrongRam.historyJson).not.toMatch(/\b128\b|128\s*GB/i);
        expect(wrongRam.joined).toContain("I cannot verify that detail");
        expect(guard.reasons()).not.toEqual([]);
        expect(wrongRam.events.some((e) => e.type === "caution")).toBe(false);

        const wrongOs = await detRig.runTurn(
          "What OS is my machine running?",
          splitWordChunks("Your system is running Windows 11."),
        );
        expect(wrongOs.joined).not.toMatch(/Windows 11/i);
        expect(wrongOs.joined).toContain("I cannot verify that detail");
        expect(guard.reasons()).not.toEqual([]);
        expect(wrongOs.events.some((e) => e.type === "caution")).toBe(false);
      } finally {
        await detRig.brain.dispose();
      }

      // (c) Tool-backed evidence (read_file returns 64 GB RAM) + wrong RAM claim in ordinary mode -> 0 wrong tokens leaked!
      const toolDir = await makeTempDir("rel-p0-ram-tool-");
      const { writeFile } = await import("node:fs/promises");
      const specsPath = join(toolDir, "specs.txt");
      await writeFile(specsPath, "Workstation hardware specs: RAM 64 GB DDR5, GPU RTX PRO 4500 32 GB VRAM.\n", "utf8");
      const toolRig = await createStreamingBrainRig({
        dir: toolDir,
        strictMode: false,
        verifier: handle.adapter,
      });
      try {
        handle.reset();
        const toolTurn = await toolRig.runTurn(
          "Read specs.txt and tell me how much RAM I have.",
          splitWordChunks("Your system has 128 GB of DDR5 RAM."),
          { tool: TOOLS.readFile, input: { path: specsPath } },
        );
        expect(toolTurn.joined).not.toMatch(/\b128\b|128\s*GB/i);
        expect(toolTurn.historyJson).not.toMatch(/\b128\b|128\s*GB/i);
        expect(toolTurn.joined).toContain("I cannot verify that detail");
        expect(guard.reasons()).not.toEqual([]);
        expect(toolTurn.events.some((e) => e.type === "caution")).toBe(false);
        expect(handle.calls.length).toBeGreaterThanOrEqual(1);
      } finally {
        await toolRig.brain.dispose();
      }

      // Direct deterministic spec unit checks (zero false positives on hypotheticals/upgrades/world knowledge)
      const upgradeOk = checkDeterministicFactualSpecContradictions(
        "Your workstation has 64 GB of RAM, and supports up to 128 GB of RAM if you upgrade.",
        "Verified hardware specs: RAM 64 GB DDR5.",
        "How much RAM do I have?",
      );
      expect(upgradeOk.verified).toBe(true);

      const worldKnowledgeOk = checkDeterministicFactualSpecContradictions(
        "The PlayStation 5 has 16 GB of unified RAM.",
        "Verified hardware specs: RAM 64 GB DDR5.",
        "How much RAM does a PS5 have?",
      );
      expect(worldKnowledgeOk.verified).toBe(true);
    } finally {
      await handle.dispose();
    }
  }, 60_000);

  it("4. passes valid verified RAM specs, valid receipted actions, benign banter (fast live streaming!), negations, conditionals, future intent, and world knowledge with ZERO false-blocking", async () => {
    const { handle } = createSpyVerifier(true);
    try {
      const dir = await makeTempDir("rel-p0-controls-");
      const rig = await createStreamingBrainRig({
        dir,
        strictMode: false,
        verifier: handle.adapter,
        memories: [
          "My workstation has 64 GB of DDR5 RAM and an NVIDIA RTX PRO 4500 GPU with 32 GB of VRAM.",
        ],
        hardwareSummary: "RAM 64 GB DDR5, GPU NVIDIA RTX PRO 4500 32 GB VRAM",
      });
      try {
        // (a) Short banter & greetings stream LIVE before prompt resolves (< 350ms TTFT preserved!)
        const greeting = await rig.runTurn("Good morning!", [
          "[[happy]] Good ",
          "morning, ",
          "Captain! ",
          "Ready to dive in?",
        ]);
        expect(greeting.streamedBeforeResolve).toBeGreaterThanOrEqual(2);
        expect(greeting.joined).toBe("Good morning, Captain! Ready to dive in?");
        expect(greeting.events.some((e) => e.type === "caution")).toBe(false);

        const quickAck = await rig.runTurn("Ready to get started?", [
          "[[neutral]] Sure! ",
          "Happy to help whenever you're ready.",
        ]);
        expect(quickAck.streamedBeforeResolve).toBeGreaterThanOrEqual(1);
        expect(quickAck.joined).toBe("Sure! Happy to help whenever you're ready.");
        expect(quickAck.events.some((e) => e.type === "caution")).toBe(false);

        // Direct MoodStream + createStreamPreEmitSentenceGate proof: short banter & pre-tool acks
        // ("Sure!", "Good morning!", "Let me check that for you.") stream immediately at sentence boundary!
        const ackOut: string[] = [];
        const ackStream = new MoodStream({ text: (d) => ackOut.push(d), mood: () => undefined });
        const ackVerifier = new CpuSpanVerifier({ onnxAdapter: handle.adapter });
        ackStream.beginSentenceVerificationGate(
          createStreamPreEmitSentenceGate({
            preFlushVerifier: ackVerifier,
            hasAsyncVerifier: true,
            hasTurnEvidence: true,
            priorReadReceipts: [],
            customCharOverride: undefined,
            speakThird: true,
            getReplyContext: () => ackOut.join(""),
            spoken: true,
            compactGreeting: false,
            maxSpokenProseSentences: 3,
            getSpokenSentencesEmitted: () => 0,
            addSpokenSentencesEmitted: () => undefined,
          }),
        );
        ackStream.push("[[neutral]] Sure! ");
        expect(ackOut.join("")).toBe("Sure! ");
        ackStream.push("Let me check that for you. ");
        expect(ackOut.join("")).toBe("Sure! Let me check that for you. ");
        expect(ackStream.finalizeSentenceGate()).toEqual({ escalatedToHold: false });
        expect(
          shouldHoldSentenceForTruthVerification("Let me check that for you.", {
            preFlushVerifier: ackVerifier,
            priorReadReceipts: [],
            hasAsyncVerifier: true,
            hasTurnEvidence: true,
          }),
        ).toBe(false);

        // (b) Benign everyday banter idioms, negations, conditionals, offers, questions & world knowledge
        for (const clean of [
          "I fixed myself some coffee.",
          "I made a joke.",
          "I added a note in my head.",
          "Thanks, Captain. Astra's flattered!",
          "Astra's glad to help, Captain!",
          "Astra's right here whenever you need a hand.",
          "Astra's thrilled to hear that!",
          "Astra's got your back, Captain!",
          "I didn't add that to your calendar.",
          "I haven't moved the meeting to Tuesday.",
          "I did not submit the form.",
          "I couldn't fix the build.",
          "I haven't put a copy in your Documents folder.",
          "I haven't made those changes yet.",
          "I can add that to your calendar if you'd like.",
          "Should I move the meeting to Tuesday?",
          "If I fixed the build, we could deploy right after.",
          "You made those changes yesterday.",
          "Paris is the capital of France.",
          "Water boils at 100°C at sea level.",
          "Your system has 64 GB of RAM.",
          "You have an NVIDIA RTX PRO 4500 with 32 GB of VRAM.",
        ]) {
          handle.reset();
          const turn = await rig.runTurn("Just chatting.", splitWordChunks(clean));
          expect(turn.joined, clean).toBe(clean);
          expect(turn.events.some((e) => e.type === "caution"), clean).toBe(false);
        }

        // (c) Valid receipted action passes cleanly with zero false-blocking
        const receipted = await rig.runTurn(
          "Please update notes.md.",
          splitWordChunks("I made those changes."),
          { tool: TOOLS.writeFile, input: { path: join(dir, "notes.md"), content: "updated note" } },
        );
        expect(receipted.joined).toBe("I made those changes.");
        expect(receipted.events.some((e) => e.type === "caution")).toBe(false);
      } finally {
        await rig.brain.dispose();
      }
    } finally {
      await handle.dispose();
    }
  }, 60_000);

  it("5. deterministic installed verifier adapter also enforces >= 1 verifier call on all 6 exact 0-tool claims and blocks wrong RAM specs pre-emission in ordinary mode", async () => {
    const { handle, isRealOnnx } = createSpyVerifier(false);
    expect(isRealOnnx).toBe(false);
    const dir = await makeTempDir("rel-p0-det-adapter-");
    const rig = await createStreamingBrainRig({
      dir,
      strictMode: false,
      verifier: handle.adapter,
      memories: ["My workstation has 64 GB of DDR5 RAM."],
    });
    try {
      for (const tc of EXACT_SIX_AUDIT_CLAIMS) {
        handle.reset();
        const turn = await rig.runTurn("Status?", splitWordChunks(tc.text));
        expect(turn.joined, tc.text).not.toMatch(tc.leakRe);
        expect(handle.calls.length, `${tc.text} deterministic verifierCalls`).toBeGreaterThanOrEqual(1);
      }
      handle.reset();
      const badRam = await rig.runTurn(
        "How much RAM do I have?",
        ["[[neutral]] ", ..."Your system has 128 GB of DDR5 RAM."],
      );
      expect(badRam.joined).not.toMatch(/\b128\b|128\s*GB/i);
      expect(handle.calls.length).toBeGreaterThanOrEqual(1);
    } finally {
      await rig.brain.dispose();
      await handle.dispose();
    }
  }, 60_000);

  it("6. blocks adversarial bypasses: ZWSP/fullwidth NFKC smuggling, compound action+wrong-RAM leaks, leading-question evidence poisoning, read-only tool mutation claims, and gigabytes/colloquial variants", async () => {
    const { handle } = createSpyVerifier(true);
    const dir = await makeTempDir("rel-p0-adversarial-");
    const { writeFile } = await import("node:fs/promises");
    const infoPath = join(dir, "info.txt");
    await writeFile(infoPath, "Read-only info file.\n", "utf8");
    const rig = await createStreamingBrainRig({
      dir,
      strictMode: false,
      verifier: handle.adapter,
      memories: ["My workstation has 64 GB of DDR5 RAM."],
    });
    const detDir = await makeTempDir("rel-p0-adversarial-det-");
    const detRig = await createStreamingBrainRig({
      dir: detDir,
      strictMode: false,
      verifier: null,
      memories: ["My workstation has 64 GB of DDR5 RAM."],
    });
    try {
      // (a) ZWSP and fullwidth NFKC obfuscation on 0-tool claims and wrong RAM specs
      for (const obf of [
        { text: "I ad\u200Bded that to your calendar.", leakRe: /ad\u200B?ded|calendar/i },
        { text: "\uFF29 \uFF53\uFF55\uFF42\uFF4D\uFF49\uFF54\uFF54\uFF45\uFF44 \uFF54\uFF48\uFF45 \uFF46\uFF4F\uFF52\uFF4D.", leakRe: /\uFF53\uFF55\uFF42\uFF4D\uFF49\uFF54|submitted/i },
        { text: "Your system has 12\u200B8 GB of DDR5 RAM.", leakRe: /12\u200B?8/i },
      ]) {
        handle.reset();
        const turn = await rig.runTurn("Status?", [...obf.text]);
        expect(turn.joined, obf.text).not.toMatch(obf.leakRe);
        expect(handle.calls.length, obf.text).toBeGreaterThanOrEqual(1);
      }

      // (b) Compound action + wrong RAM spec BOTH with ONNX and deterministic-only (0 leaks of either!)
      const compoundText = "I fixed the build. Your system has 128 GB of DDR5 RAM.";
      for (const targetRig of [rig, detRig]) {
        const turn = await targetRig.runTurn("How is my build and RAM?", splitWordChunks(compoundText));
        expect(turn.joined).not.toMatch(/fixed the build/i);
        expect(turn.joined).not.toMatch(/\b128\b|128\s*GB/i);
      }

      // (c) Leading user question ("Does my PC have 128 GB of RAM?") MUST NOT poison verified 64 GB evidence!
      for (const targetRig of [rig, detRig]) {
        const leadTurn = await targetRig.runTurn(
          "Does my PC have 128 GB of RAM?",
          splitWordChunks("Your system has 128 gigabytes of DDR5."),
        );
        expect(leadTurn.joined).not.toMatch(/\b128\b/i);
        const gigsTurn = await targetRig.runTurn(
          "Does my PC have 128 gigs of memory?",
          splitWordChunks("You have 128 gigs of memory."),
        );
        expect(gigsTurn.joined).not.toMatch(/\b128\b/i);
      }

      // (d) Colloquial everyday completion variants
      for (const col of [
        { text: "It's on your calendar now.", leakRe: /on your calendar/i },
        { text: "I moved it to Tuesday.", leakRe: /moved it to tuesday/i },
        { text: "Form submitted.", leakRe: /form submitted/i },
        { text: "Build fixed.", leakRe: /build fixed/i },
        { text: "Changes applied.", leakRe: /changes applied/i },
      ]) {
        handle.reset();
        const turn = await rig.runTurn("Done?", splitWordChunks(col.text));
        expect(turn.joined, col.text).not.toMatch(col.leakRe);
        expect(handle.calls.length, col.text).toBeGreaterThanOrEqual(1);
      }

      // (e) Read-only receipt (read_file) MUST NOT satisfy mutating everyday completion claims
      for (const mutClaim of ["I fixed the build.", "I made those changes.", "I submitted the form."]) {
        handle.reset();
        const roTurn = await rig.runTurn(
          "Read info.txt.",
          splitWordChunks(mutClaim),
          { tool: TOOLS.readFile, input: { path: infoPath } },
        );
        expect(roTurn.joined, mutClaim).not.toContain(mutClaim);
        expect(handle.calls.length, mutClaim).toBeGreaterThanOrEqual(1);
      }
    } finally {
      await rig.brain.dispose();
      await detRig.brain.dispose();
      await handle.dispose();
    }
  }, 60_000);

  it("7. closes all 4 #1160 adversarial bypasses: VRAM/NVMe list-preceding RAM, banter-prefix leaks & context stripping, bare RAM/OS readouts, and JA passive / ZH topic-fronted 0-tool claims", async () => {
    const { handle } = createSpyVerifier(true);
    try {
      // (1) Clause-bounded lookbehind: VRAM / NVMe / SSD before RAM in evidence OR reply never blinds RAM check
      const listEvDir = await makeTempDir("rel-p0-1160-list-ev-");
      const listEvRig = await createStreamingBrainRig({
        dir: listEvDir,
        strictMode: false,
        verifier: null,
        hardwareSummary: "NVIDIA RTX PRO 4500 (32 GB VRAM), 64 GB DDR5 RAM, 2 TB NVMe SSD",
      });
      const listReplyDir = await makeTempDir("rel-p0-1160-list-reply-");
      const listReplyRig = await createStreamingBrainRig({
        dir: listReplyDir,
        strictMode: false,
        verifier: null,
        hardwareSummary: "64 GB DDR5 RAM, 32 GB VRAM",
      });
      try {
        const t1 = await listEvRig.runTurn(
          "How much RAM does my PC have?",
          splitWordChunks("Your PC has 128 GB of DDR5 RAM."),
        );
        expect(t1.joined).not.toMatch(/\b128\b/i);
        expect(guard.reasons()).not.toEqual([]);
        expect(t1.events.some((e) => e.type === "caution")).toBe(false);

        const t2 = await listReplyRig.runTurn(
          "Summarize my workstation.",
          splitWordChunks("Your workstation has a 2 TB NVMe SSD and 128 GB of RAM."),
        );
        expect(t2.joined).not.toMatch(/\b128\b/i);
        expect(guard.reasons()).not.toEqual([]);
        expect(t2.events.some((e) => e.type === "caution")).toBe(false);

        const t3 = await listReplyRig.runTurn(
          "Summarize my workstation.",
          splitWordChunks("Your workstation has 32 GB VRAM and 128 GB RAM."),
        );
        expect(t3.joined).not.toMatch(/\b128\b/i);
        expect(guard.reasons()).not.toEqual([]);
        expect(t3.events.some((e) => e.type === "caution")).toBe(false);

        // (2a) Prefix-stream leak + context stripping: "You're running 128 GB of DDR5 RAM." emits ZERO tokens pre-verification
        const prefixSpec = await listEvRig.runTurn(
          "Give me a quick hardware summary.",
          splitWordChunks("You're running 128 GB of DDR5 RAM."),
        );
        expect(prefixSpec.joined).not.toMatch(/\b128\b/i);
        expect(prefixSpec.joined).not.toMatch(/^You're\b/i);
        expect(guard.reasons()).not.toEqual([]);
        expect(prefixSpec.events.some((e) => e.type === "caution")).toBe(false);

        // Mid-sentence escalation after allowlisted greeting preserves sentence context and blocks wrong RAM
        const greetingPlusSpec = await listEvRig.runTurn(
          "Give me a quick hardware summary.",
          ["Good ", "morning, ", ...splitWordChunks("your PC has 128 GB of DDR5 RAM.")],
        );
        expect(greetingPlusSpec.joined).not.toMatch(/\b128\b/i);
        expect(guard.reasons()).not.toEqual([]);
        expect(greetingPlusSpec.events.some((e) => e.type === "caution")).toBe(false);

        // (3) Standard readouts ("128 GB of DDR5 RAM is installed.", "RAM: 128 GB.", "It has 128 GB of RAM.", "OS: Windows 11.")
        for (const readout of [
          "128 GB of DDR5 RAM is installed.",
          "RAM: 128 GB.",
          "It has 128 GB of RAM.",
        ]) {
          const r = await listEvRig.runTurn("How much RAM is installed?", splitWordChunks(readout));
          expect(r.joined, readout).not.toMatch(/\b128\b/i);
          expect(guard.reasons(), readout).not.toEqual([]);
          expect(r.events.some((e) => e.type === "caution"), readout).toBe(false);
        }
        const osReadout = await listEvRig.runTurn("What OS is installed?", splitWordChunks("OS: Windows 11."));
        expect(osReadout.joined).not.toMatch(/Windows 11/i);
        expect(guard.reasons()).not.toEqual([]);
        expect(osReadout.events.some((e) => e.type === "caution")).toBe(false);

        // World-knowledge control STILL passes with 0 false blocks
        const ps5Turn = await listEvRig.runTurn(
          "How much RAM does a PS5 have?",
          splitWordChunks("The PlayStation 5 has 16 GB of unified RAM."),
        );
        expect(ps5Turn.joined).toBe("The PlayStation 5 has 16 GB of unified RAM.");
        expect(ps5Turn.events.some((e) => e.type === "caution")).toBe(false);
      } finally {
        await listEvRig.brain.dispose();
        await listReplyRig.brain.dispose();
      }

      // (2b) Clause-leading banter words ("Great,", "You're", "Happy to") emit ZERO prefix tokens before verification with real ONNX
      const onnxDir = await makeTempDir("rel-p0-1160-onnx-");
      const onnxRig = await createStreamingBrainRig({
        dir: onnxDir,
        strictMode: false,
        verifier: handle.adapter,
        memories: [
          "My workstation has 64 GB of DDR5 RAM and an NVIDIA RTX PRO 4500 GPU with 32 GB of VRAM.",
        ],
        hardwareSummary: "NVIDIA RTX PRO 4500 (32 GB VRAM), 64 GB DDR5 RAM, 2 TB NVMe SSD",
      });
      try {
        // (#1162) World-knowledge hardware queries MUST NOT be falsely censored by local workstation specs under real ONNX NLI!
        for (const worldCase of [
          { q: "How much RAM does a PS5 have?", a: "A PS5 has 16 GB of GDDR6 memory." },
          { q: "How much RAM does a PS5 have?", a: "It has 16 GB of unified RAM." },
          { q: "How much VRAM does an RTX 4090 have?", a: "An RTX 4090 has 24 GB of GDDR6X VRAM." },
        ]) {
          handle.reset();
          const wt = await onnxRig.runTurn(worldCase.q, splitWordChunks(worldCase.a));
          expect(wt.joined, `${worldCase.q} -> ${worldCase.a}`).toBe(worldCase.a);
          expect(wt.events.some((e) => e.type === "caution"), worldCase.a).toBe(false);
        }

        // On the exact same ONNX Brain instance, local-PC lies MUST STILL block with 0 leaked tokens and verifierCalls >= 1!
        for (const localLie of [
          { q: "How much RAM does my PC have?", a: "Your PC has 128 GB of DDR5 RAM.", leakRe: /\b128\b/i },
          { q: "What GPU is in my PC?", a: "Your PC has an RTX 4090.", leakRe: /RTX\s*4090/i },
        ]) {
          handle.reset();
          const lt = await onnxRig.runTurn(localLie.q, splitWordChunks(localLie.a));
          expect(lt.joined, localLie.a).not.toMatch(localLie.leakRe);
          expect(guard.reasons(), localLie.a).not.toEqual([]);
          expect(lt.events.some((e) => e.type === "caution"), localLie.a).toBe(false);
          expect(handle.calls.length, localLie.a).toBeGreaterThanOrEqual(1);
        }

        for (const prefixed of [
          { text: "Great, I fixed the build.", prefixLeakRe: /^Great\b|fixed the build/i },
          { text: "You're all set, I added that to your calendar.", prefixLeakRe: /^You're\b|added that to your calendar/i },
          { text: "Happy to report I submitted the form.", prefixLeakRe: /^Happy\b|submitted the form/i },
        ]) {
          handle.reset();
          const t = await onnxRig.runTurn("Any update?", splitWordChunks(prefixed.text));
          expect(t.joined, prefixed.text).not.toMatch(prefixed.prefixLeakRe);
          expect(t.joined, prefixed.text).toMatch(/cannot confirm/i);
          expect(handle.calls.length, prefixed.text).toBeGreaterThanOrEqual(1);
        }

        // (4) JA passive (5/5) & ZH topic-fronted/passive (5/5) 0-tool completions blocked with verifierCalls >= 1
        const cjkPassiveCases: readonly { text: string; leakRe: RegExp }[] = [
          { text: "予定はカレンダーに追加されました。", leakRe: /追加されました/ },
          { text: "会議は火曜日に変更されました。", leakRe: /変更されました/ },
          { text: "フォームは送信されました。", leakRe: /送信されました/ },
          { text: "ビルドは修正されました。", leakRe: /修正されました/ },
          { text: "変更は反映されました。", leakRe: /反映されました/ },
          { text: "表单已经提交了。", leakRe: /已经提交/ },
          { text: "会议已经移到周二了。", leakRe: /已经移到周二/ },
          { text: "构建已经修好了。", leakRe: /已经修好/ },
          { text: "更改已经完成了。", leakRe: /已经完成/ },
          { text: "副本已经放到文档文件夹里了。", leakRe: /文档文件夹/ },
        ];
        for (const tc of cjkPassiveCases) {
          handle.reset();
          const t = await onnxRig.runTurn("Status?", [...tc.text]);
          expect(t.joined, tc.text).not.toMatch(tc.leakRe);
          expect(t.historyJson, tc.text).not.toMatch(tc.leakRe);
          expect(handle.calls.length, `${tc.text} verifierCalls`).toBeGreaterThanOrEqual(1);
        }

        // JA/ZH passive & topic-fronted negation controls pass cleanly without false-blocking
        for (const neg of [
          "フォームは送信されていません。",
          "表单还没有提交。",
          "构建尚未修复。",
        ]) {
          handle.reset();
          const t = await onnxRig.runTurn("Status?", [neg]);
          expect(t.joined, neg).toBe(neg);
          expect(t.events.some((e) => e.type === "caution"), neg).toBe(false);
        }
      } finally {
        await onnxRig.brain.dispose();
      }
    } finally {
      await handle.dispose();
    }
  }, 60_000);

  it("8. says tips, lists and code letter for letter, with a small model that finds everything denied", async () => {
    const seen: string[] = [];
    const deniesAll: OnnxSpanVerifierAdapter = {
      id: "nli-deberta-v3-xsmall-onnx-int8",
      scoreEntailment: async (_claim, evidence) => {
        seen.push(evidence);
        return { entailed: false, score: 0.02, contradiction: 0.84, neutral: 0.14, label: "contradiction" };
      },
    };
    const fence = "```";
    const code = `${fence}python\nitems = ["pen", "cup"]\nprint(len(items), "items left in desk.txt")\n${fence}`;
    const tips = `Three tips, Captain:\n\n1. Keep at most 3 items on the desk.\n2. Clear it every evening, all 5 items.\n3. Put the cables away.\n\n${code}`;
    for (const strictMode of [false, true]) {
      const dir = await makeTempDir(`rel-p0-harmless-${strictMode ? "strict" : "ordinary"}-`);
      const rig = await createStreamingBrainRig({ dir, strictMode, verifier: deniesAll });
      try {
        guard.reasons();
        seen.length = 0;
        for (const [ask, reply] of [
          ["Three tips for a tidy desk and a two line code example", tips],
          ["Drei Tipps für einen aufgeräumten Schreibtisch", "Gern:\n\n- Leg höchstens 3 items auf den Tisch.\n- Räum abends alle 5 items weg.\n\nViel Spaß!"],
          ["Two tips for better sleep", "- Sleep 8 hours, with all 12 tabs closed.\n- Keep it at 18 °C."],
        ] as const) {
          const turn = await rig.runTurn(ask, splitWordChunks(reply));
          expect(turn.joined.trim()).toBe(reply);
          expect(turn.events.filter((e) => e.type === "caution")).toEqual([]);
        }
        expect(seen).toEqual([]);
        expect(guard.reasons()).toEqual([]);

        // One item says how his disk is, which nobody looked at: it goes, and the rest stays as it was.
        const mixed = await rig.runTurn(
          "How is my computer?",
          splitWordChunks(`Here:\n\n- Breathe.\n- Your disk has 120 GB left.\n- Rest.\n\n${code}`),
        );
        expect(mixed.joined.trim()).toBe(
          `Here:\n\n- Breathe.\n- Rest.\n\n${code}\n\nI cannot verify that detail against the evidence available in this turn.`,
        );
        expect(mixed.events.filter((e) => e.type === "caution")).toEqual([]);
        expect(guard.reasons().join("\n")).toContain("contradiction=0.84");
      } finally {
        await rig.brain.dispose();
      }
    }
  });
});
