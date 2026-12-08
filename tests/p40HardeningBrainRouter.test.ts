import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem, ChatSessionModelFunctions } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBridgeOfficerTools,
  createTools,
  type ToolHost,
} from "../src/core/agentTools.ts";
import {
  AttentionArbiter,
  DEFAULT_MAX_INTERRUPTIONS_PER_HOUR,
} from "../src/core/attention.ts";
import { Brain } from "../src/core/brain.ts";
import { CloudProfileCardStore } from "../src/core/cloudProfileCard.ts";
import { CompanionStateStore } from "../src/core/companionState.ts";
import { ConfigStore } from "../src/core/config.ts";
import { SemanticContextPulse } from "../src/core/contextPulse.ts";
import { CostAuditLog } from "../src/core/costAudit.ts";
import { DataRoutingPolicy } from "../src/core/dataRoutingPolicy.ts";
import { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { HandoffContinuityManager } from "../src/core/handoffContinuity.ts";
import { Initiative } from "../src/core/initiative.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  OpenAiCompatibleSession,
  openAiSideQuestionOutcome,
  StreamingThinkStripper,
  type InferenceBackendConfig,
} from "../src/core/openaiBackend.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import { CORE_TOOLS, HINTS, ToolRouter } from "../src/core/toolRouter.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { consentGivenGate } from "./helpers/consentGate.ts";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

async function makeTempDir(prefix = "astra-p40-h5a-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function makeEnv(root: string): EnvironmentFacts {
  return {
    userName: "brandon",
    home: join(root, "home"),
    workspace: join(root, "workspace"),
    osName: "Arch Linux",
    desktop: "KDE (wayland)",
    commands: new Set(["pacman", "ssh"]),
  };
}

function makeSseResponse(chunks: readonly Record<string, unknown>[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("Phase 4.0 H-5a: Bridge-Officer & Plugin Tool Routing + Clipboard Quick Action", () => {
  const allBuiltinTools = Object.values(TOOLS);

  it("registers arrange_windows, batch_organize, and clipboard_quick_action in TOOLS + HINTS and never dumps them on casual turns", async () => {
    expect(TOOLS.arrangeWindows).toBe("arrange_windows");
    expect(TOOLS.batchOrganize).toBe("batch_organize");
    expect(TOOLS.clipboardQuickAction).toBe("clipboard_quick_action");
    expect(HINTS[TOOLS.arrangeWindows]).toBeDefined();
    expect(HINTS[TOOLS.batchOrganize]).toBeDefined();
    expect(HINTS[TOOLS.clipboardQuickAction]).toBeDefined();

    const router = new ToolRouter(null);
    const plugins = [
      "plugin:obs.switch_scene",
      "plugin:obs.get_status",
      "plugin:ha.call_service",
      "plugin:homelab.health_summary",
      "plugin:code.run_tests",
      "plugin:vault.search",
    ];
    const available = [...allBuiltinTools, ...plugins];

    // Casual turn: ZERO unhinted bridge-officer bloat & ZERO unconditional plugin dumps!
    const casual = await router.route("Tell me a quick joke about penguins.", { available });
    expect(casual.offered.sort()).toEqual([...CORE_TOOLS].sort());
    expect(casual.offered).not.toContain(TOOLS.arrangeWindows);
    expect(casual.offered).not.toContain(TOOLS.batchOrganize);
    expect(casual.offered).not.toContain(TOOLS.clipboardQuickAction);
    expect(casual.offered.filter((t) => t.startsWith("plugin:"))).toEqual([]);
    expect(Object.values(casual.why)).not.toContain("no hints");

    // Targeted bridge-officer turns trigger ONLY the intended tool
    const arrange = await router.route("Split Firefox left and VS Code right side by side.", {
      available,
    });
    expect(arrange.offered).toContain(TOOLS.arrangeWindows);
    expect(arrange.offered).not.toContain(TOOLS.batchOrganize);
    expect(arrange.offered).not.toContain(TOOLS.clipboardQuickAction);

    const organize = await router.route("Organize my Downloads folder by category.", { available });
    expect(organize.offered).toContain(TOOLS.batchOrganize);
    expect(organize.offered).not.toContain(TOOLS.arrangeWindows);
    expect(organize.offered).not.toContain(TOOLS.clipboardQuickAction);

    // Selective plugin routing: OBS query offers OBS plugins only; tests query offers code plugin only.
    const obsRoute = await router.route("Switch the OBS scene to Gameplay.", { available });
    expect(obsRoute.offered).toContain("plugin:obs.switch_scene");
    expect(obsRoute.offered).not.toContain("plugin:ha.call_service");
    expect(obsRoute.offered).not.toContain("plugin:vault.search");

    const codeRoute = await router.route("Run unit tests in my codebase.", { available });
    expect(codeRoute.offered).toContain("plugin:code.run_tests");
    expect(codeRoute.offered).not.toContain("plugin:obs.switch_scene");

    // Verify removing unhinted bridge-officer tools saves baseline prompt tokens on casual turns
    const dummyHost = { policy: () => ({ workspace: "/tmp" }) } as unknown as ToolHost;
    const bridgeTools = createBridgeOfficerTools(dummyHost);
    const coreToolDefs = createTools(dummyHost);
    const bridgeSchemaBytes = Buffer.byteLength(
      JSON.stringify(
        Object.fromEntries(
          Object.entries(bridgeTools).map(([k, v]) => [k, { description: v.description, params: v.params }]),
        ),
      ),
      "utf8",
    );
    expect(bridgeSchemaBytes).toBeGreaterThan(600);
    expect(Object.keys(coreToolDefs).length).toBeGreaterThan(0);
    expect(casual.offered.filter((t) => t in bridgeTools)).toEqual([]);
  });

  it("keeps clipboard_quick_action strictly scoped to transform verbs so normal clipboard read/write routes cleanly to clipboard", async () => {
    // Even with a mock embedder that scores clipboard text close to everything, clipboard_quick_action
    // stays strictly lexical and NEVER hijacks normal clipboard read/write.
    const clipboardBiasedEmbedder = {
      embed: async (texts: readonly string[]) =>
        texts.map((t) =>
          /clipboard|copy|paste/i.test(t) ? Float32Array.from([1, 0]) : Float32Array.from([0, 1]),
        ),
    };
    const router = new ToolRouter(clipboardBiasedEmbedder);

    for (const plainPrompt of [
      "Read what's on my clipboard and save it to a file called clip.txt.",
      "Copy this so I can paste it: ssh-keygen -t ed25519",
      "Save my clipboard to notes.txt",
      "What's on my clipboard?",
      "Copy the summary to my clipboard",
    ]) {
      const route = await router.route(plainPrompt, { available: allBuiltinTools });
      expect(route.offered, plainPrompt).toContain(TOOLS.clipboard);
      expect(route.offered, plainPrompt).not.toContain(TOOLS.clipboardQuickAction);
    }

    for (const transformPrompt of [
      "Summarize what's on my clipboard.",
      "Translate my clipboard to Japanese.",
      "Fix the grammar on my clipboard.",
      "Proofread what I just copied.",
    ]) {
      const route = await router.route(transformPrompt, { available: allBuiltinTools });
      expect(route.offered, transformPrompt).toContain(TOOLS.clipboardQuickAction);
      expect(route.why[TOOLS.clipboardQuickAction], transformPrompt).toBe("words");
    }
  });

  it("wires dispatchClipboardAction in Brain to execute translate/fix via side-question model and enforce DataRoutingPolicy off-machine", async () => {
    const dir = await makeTempDir("astra-p40-clip-");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();

    const sideQuestions: { instructions: string; text: string }[] = [];
    let toolResultCaptured = "";
    let leavesMachine = false;
    let clipboardText = "Hello team, meeting at 3pm.";
    let nextClipboardCall: { action: "translate" | "fix"; targetLanguage?: string } = {
      action: "translate",
      targetLanguage: "Japanese",
    };
    let history: ChatHistoryItem[] = [];

    const stubEngine = {
      getHistory: () => [...history],
      setHistory: (items: ChatHistoryItem[]) => {
        history = items.filter((item) => item.type !== "system");
      },
      refresh: () => undefined,
      renew: () => {
        history = [];
      },
      unload: async () => undefined,
      dispose: async () => undefined,
      meter: () => null,
      countTokens: (t: string) => Math.ceil(t.length / 4),
      sideQuestion: async (instructions: string, text: string) => {
        sideQuestions.push({ instructions, text });
        return nextClipboardCall.action === "fix"
          ? "<think>fixing typos</think>The meeting is at 3 PM."
          : "<think>translating internally</think>こんにちは、チーム。";
      },
      createLocalLlamaBridge: () => ({
        sideQuestion: async () => null,
      }),
      hooks: () => null,
      anchor: async () => undefined,
      wordBias: () => null,
      restingNow: () => undefined,
      markSessionLocalOnly: () => undefined,
      clearSessionLocalOnly: () => undefined,
      isSessionLocalOnly: () => false,
      isLanOwnerHandoffBlocked: () => false,
      inferenceLocality: () =>
        leavesMachine
          ? {
              provider: "openai" as const,
              scope: "remote-internet" as const,
              host: "api.openai.com",
              leavesMachine: true,
              label: "openai (gpt-4.1)",
            }
          : {
              provider: "local" as const,
              scope: "local-gguf" as const,
              host: null,
              leavesMachine: false,
              label: "Local GGUF (Qwen3.5-9B)",
            },
      brainInfo: async () => ({ label: "stub", fileName: null, onDisk: true, loaded: true }),
      session: async () => ({
        prompt: async (
          text: string,
          opts?: { functions?: ChatSessionModelFunctions; onTextChunk?: (d: string) => void },
        ) => {
          const fn = opts?.functions?.[TOOLS.clipboardQuickAction];
          if (fn) {
            const raw = await fn.handler(nextClipboardCall as never);
            toolResultCaptured = typeof raw === "string" ? raw : String(raw);
          }
          const reply = "[[happy]] Done.";
          opts?.onTextChunk?.(reply);
          history.push({ type: "user", text }, { type: "model", response: [reply] });
          return reply;
        },
        decide: async () => ({ claimed: { value: 0 } }),
      }),
    } as unknown as LocalEngine;

    const adapter = {
      clipboard: {
        read: async () => clipboardText,
        write: async () => undefined,
      },
      windowManager: {
        layout: async () => ({ width: 1920, height: 1080, windows: [] }),
        act: async () => true,
      },
      gameDetector: { activeFullscreenGame: async () => null },
      audioLoopback: { listStreams: async () => [] },
    } as unknown as PlatformAdapter;

    const errors: string[] = [];
    const brain = new Brain({
      engine: stubEngine,
      memory,
      config,
      environment: makeEnv(dir),
      historyFile: join(dir, "history.json"),
      dataRoutingPolicy: new DataRoutingPolicy({ home: join(dir, "home"), workspace: join(dir, "workspace") }),
      desktop: {
        sight: {
          isVisuallyTainted: () => false,
          resetVisualTaint: () => undefined,
        } as never,
        scriptDir: dir,
        ears: () => null,
        adapter,
      },
      emit: (ev) => {
        if (ev.type === "permission") {
          brain.answerPermission(ev.request.id, "allow");
        } else if (ev.type === "error") {
          errors.push(ev.message);
        }
      },
    });
    cleanups.push(() => brain.dispose());

    // 1. Local route: executes translate cleanly via sideQuestion, strips <think>, never returns raw nonce prompt!
    brain.send("Translate my clipboard to Japanese.");
    await brain.whenIdle();
    expect(errors).toEqual([]);
    expect(toolResultCaptured).toBe("こんにちは、チーム。");
    expect(sideQuestions).toHaveLength(1);
    expect(sideQuestions[0]?.instructions).toContain("Japanese");
    expect(toolResultCaptured).not.toContain("<CLIPBOARD_DATA_");
    expect(toolResultCaptured).not.toContain("<think>");
    expect(brain.hasReadOutsideText()).toBe(true);

    // 2. Local route: executes fix cleanly via sideQuestion too!
    nextClipboardCall = { action: "fix" };
    clipboardText = "teh meeting is at 3pm";
    brain.send("Fix the spelling on my clipboard.");
    await brain.whenIdle();
    expect(toolResultCaptured).toBe("The meeting is at 3 PM.");
    expect(sideQuestions).toHaveLength(2);
    expect(toolResultCaptured).not.toContain("<CLIPBOARD_DATA_");

    // 3. Off-machine route blocked by DataRoutingPolicy (local-only path ~/finance/budget.csv): NEVER sends clipboard off-machine!
    leavesMachine = true;
    nextClipboardCall = { action: "translate", targetLanguage: "Japanese" };
    clipboardText = "Review ~/finance/budget.csv before Friday.";
    sideQuestions.length = 0;
    toolResultCaptured = "";
    brain.send("Translate my clipboard to Japanese.", { cloudConsent: true });
    await brain.whenIdle();
    expect(sideQuestions).toHaveLength(0);
    expect(toolResultCaptured).toContain("That failed:");
    expect(toolResultCaptured).not.toContain("<CLIPBOARD_DATA_");
  });
});

describe("Phase 4.0 H-5a: openaiBackend Thinking-Mode Parity (Invariants §3)", () => {
  const baseCfg: InferenceBackendConfig = {
    provider: "openai-compatible",
    preset: "custom",
    baseUrl: "http://127.0.0.1:18080/v1",
    model: "qwen3.5:9b",
    apiKey: "k-test",
  };

  it("sends enable_thinking:false in streamOneStep(), strips chunk-split <think> blocks, and falls back on HTTP 400/422 rejection", async () => {
    const seenBodies: Record<string, unknown>[] = [];
    let rejectFirst = true;

    const mockFetch = (async (_u: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenBodies.push(body);
      if (rejectFirst && body["chat_template_kwargs"]) {
        rejectFirst = false;
        return new Response('{"error":"unknown field: chat_template_kwargs"}', { status: 400 });
      }
      return makeSseResponse([
        { choices: [{ delta: { content: "<th" } }] },
        { choices: [{ delta: { content: "ink>hidden chain of thought</th" } }] },
        { choices: [{ delta: { content: "ink>\n\n[[happy]] Final " } }] },
        { choices: [{ delta: { content: "answer." } }] },
      ]);
    }) as typeof fetch;

    const session = new OpenAiCompatibleSession(baseCfg, "You are Astra.", mockFetch);
    const streamed: string[] = [];
    const reply1 = await session.prompt("Hello", {
      onTextChunk: (delta) => streamed.push(delta),
    });

    expect(seenBodies).toHaveLength(2);
    expect(seenBodies[0]?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(seenBodies[1]?.["chat_template_kwargs"]).toBeUndefined();
    expect(reply1).toBe("[[happy]] Final answer.");
    expect(streamed.join("")).toBe("[[happy]] Final answer.");

    // Second prompt remembers HTTP 400 rejection -> 1 round trip without chat_template_kwargs
    const reply2 = await session.prompt("Follow up");
    expect(seenBodies).toHaveLength(3);
    expect(seenBodies[2]?.["chat_template_kwargs"]).toBeUndefined();
    expect(reply2).toBe("[[happy]] Final answer.");
  });

  it("performs safe 1-shot empty-content recovery when thinking server spends output in reasoning_content, and never loops infinitely", async () => {
    let calls = 0;
    const mockFetchRecover = (async (_u: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      if (calls === 1) {
        return makeSseResponse([
          { choices: [{ delta: { reasoning_content: "Thinking for 900 tokens..." } }] },
          { choices: [{ delta: { content: "" } }] },
        ]);
      }
      // Recovery prompt must carry `/no_think` nudge
      expect(body.messages?.[0]?.content).toContain("/no_think");
      return makeSseResponse([{ choices: [{ delta: { content: "Recovered concise reply." } }] }]);
    }) as typeof fetch;

    const session1 = new OpenAiCompatibleSession(baseCfg, "You are Astra.", mockFetchRecover);
    const recovered = await session1.prompt("Summarize status");
    expect(calls).toBe(2);
    expect(recovered).toBe("Recovered concise reply.");

    // If recovery ALSO spends everything in reasoning_content, stops cleanly after 1 retry (2 total calls)!
    let stuckCalls = 0;
    const mockFetchStuck = (async () => {
      stuckCalls += 1;
      return makeSseResponse([
        { choices: [{ delta: { reasoning_content: "Still reasoning..." } }] },
        { choices: [{ delta: { content: "" } }] },
      ]);
    }) as typeof fetch;

    const session2 = new OpenAiCompatibleSession(baseCfg, "You are Astra.", mockFetchStuck);
    const empty = await session2.prompt("Still stuck");
    expect(stuckCalls).toBe(2);
    expect(empty).toBe("");
  });

  it("applies enable_thinking:false, HTTP 422 fallback, <think> stripping, and 1-shot reasoning recovery to openAiSideQuestionOutcome()", async () => {
    const seenBodies: Record<string, unknown>[] = [];
    let attempt = 0;
    const mockFetch = (async (_u: string | URL | Request, init?: RequestInit) => {
      attempt += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenBodies.push(body);
      if (attempt === 1) {
        return new Response('{"error":"extra_forbidden: chat_template_kwargs"}', { status: 422 });
      }
      if (attempt === 2) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "",
                  reasoning_content: "Internal scratchpad consumed budget",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "<think>brief check</think>\nClean side answer." } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const res = await openAiSideQuestionOutcome(baseCfg, "Summarize.", "Notes", undefined, mockFetch);
    expect(res.failure).toBeNull();
    expect(res.text).toBe("Clean side answer.");
    expect(seenBodies).toHaveLength(3);
    expect(seenBodies[0]?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(seenBodies[1]?.["chat_template_kwargs"]).toBeUndefined();
    expect(seenBodies[2]?.["chat_template_kwargs"]).toBeUndefined();

    // Direct StreamingThinkStripper sanity check for partial tags & ordinary `<` comparisons
    const stripper = new StreamingThinkStripper();
    expect(stripper.push("1 < 2 and ") + stripper.push("<think>secret</think>done") + stripper.flush()).toBe(
      "1 < 2 and done",
    );
  });
});

describe("Phase 4.0 H-5a: Split cloudEgressBlocked vs lanOwnerHandoffBlocked (Panel UX Trap #1)", () => {
  it("allows clean CompanionState [rapport] & vocal [tone] LAN PC->Phone handoffs while blocking cloud egress, then blocks LAN handoff on taint/LOCAL_ONLY_RESULT_TOOLS/ExclusionPolicy", async () => {
    const dir = await makeTempDir("astra-p40-privacy-");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();
    const companionState = new CompanionStateStore(join(dir, "companion-state.json"));
    await companionState.load();
    await companionState.update({
      mood: "warm",
      energy: "bright",
      recentTopic: "planning the afternoon build",
      incrementCleanTurn: true,
      readOutsideText: false,
      turnOfferedMcp: false,
      visualTaint: false,
    });

    const engine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "standard",
      contextSize: 8192,
      idleUnloadMs: 0,
      onStatus: () => undefined,
    });
    cleanups.push(() => engine.dispose());

    let history: ChatHistoryItem[] = [];
    let toolToInvoke: { name: string; args: Record<string, unknown> } | null = null;
    const engineAny = engine as unknown as {
      getHistory: () => ChatHistoryItem[];
      setHistory: (items: ChatHistoryItem[]) => void;
      session: () => Promise<{
        prompt: (
          text: string,
          opts?: { functions?: ChatSessionModelFunctions; onTextChunk?: (d: string) => void },
        ) => Promise<string>;
        decide: () => Promise<{ claimed: { value: number } }>;
      }>;
      anchor: () => Promise<void>;
      unload: () => Promise<void>;
    };
    engineAny.getHistory = () => [...history];
    engineAny.setHistory = (items) => {
      history = items.filter((i) => i.type !== "system");
    };
    engineAny.anchor = async () => undefined;
    engineAny.unload = async () => undefined;
    engineAny.session = async () => ({
      prompt: async (text, opts) => {
        if (toolToInvoke && opts?.functions?.[toolToInvoke.name]) {
          await opts.functions[toolToInvoke.name]?.handler(toolToInvoke.args as never);
          toolToInvoke = null;
        }
        const reply = "[[calm]] Standing by.";
        opts?.onTextChunk?.(reply);
        history.push({ type: "user", text }, { type: "model", response: [reply] });
        return reply;
      },
      decide: async () => ({ claimed: { value: 0 } }),
    });

    const pulse = new SemanticContextPulse({
      enabled: false,
      browserAllowlist: () => ["https://docs.example.org"],
    });
    const exclusionPolicy = new ExclusionPolicy({ apps: ["KeePassXC"] });
    const brain = new Brain({
      engine,
      memory,
      config,
      environment: makeEnv(dir),
      historyFile: join(dir, "history.json"),
      companionState,
      contextPulse: pulse,
      exclusionPolicy,
      emit: (ev) => {
        if (ev.type === "permission") brain.answerPermission(ev.request.id, "allow");
      },
    });
    cleanups.push(() => brain.dispose());

    const handoff = new HandoffContinuityManager({
      getSessionPrivacy: () => {
        const privacy = brain.getSessionPrivacyState();
        return {
          cloudEgressBlocked: privacy.cloudEgressBlocked,
          lanOwnerHandoffBlocked: privacy.lanOwnerHandoffBlocked,
          sessionReadLocalOnly: privacy.lanOwnerHandoffBlocked,
          tainted: Boolean(
            privacy.readOutsideText ||
              privacy.visualTaint ||
              privacy.audioTaint ||
              privacy.contextPulseTaint ||
              privacy.exclusionPolicyHit,
          ),
          readOutsideText: privacy.readOutsideText,
          visualTaint: privacy.visualTaint,
          audioTaint: privacy.audioTaint,
          contextPulseTaint: privacy.contextPulseTaint,
          exclusionPolicyHit: privacy.exclusionPolicyHit,
        };
      },
    });

    // Turn 1: Clean local spoken turn injecting BOTH `[rapport]` and `[tone]`
    brain.send("Hey Astra, let's plan the afternoon.", {
      spoken: true,
      vocalTone: "upbeat",
      vocalToneConfidence: 0.9,
    });
    await brain.whenIdle();

    const cleanPrivacy = brain.getSessionPrivacyState();
    expect(cleanPrivacy.cloudEgressBlocked).toBe(true);
    expect(engine.isSessionLocalOnly()).toBe(true);
    expect(engine.isCloudEgressBlocked()).toBe(true);
    expect(engine.isLanOwnerHandoffBlocked()).toBe(false);
    expect(cleanPrivacy.lanOwnerHandoffBlocked).toBe(false);

    // CloudProfileCardStore MUST still be hard-blocked by cloudEgressBlocked (`sessionReadLocalOnly`)!
    const cardStore = new CloudProfileCardStore(join(dir, "cloud-card.json"));
    await cardStore.setCard(
      { enabled: true, displayName: "Captain" },
      { source: "manual_owner_input" },
    );
    const costAudit = new CostAuditLog({ file: join(dir, "audit.jsonl") });
    const cloudCard = cardStore.prepareForOffMachineTurn({
      locality: "remote-internet",
      provider: "openai",
      modelId: "gpt-4.1",
      sessionReadLocalOnly: engine.isSessionLocalOnly(),
      tainted: false,
      exclusionBlocked: false,
      costAudit,
      taskId: "default",
    });
    expect(cloudCard.included).toBe(false);
    expect(cloudCard.reason).toBe("session-read-local-only");

    // Owner-pinned LAN PC->Phone handoff & thread mirroring MUST SUCCEED on this clean CompanionState turn!
    expect(handoff.isSessionBlocked().blocked).toBe(false);
    const mirrored = handoff.recordThreadTurn({
      role: "assistant",
      source: "desktop",
      from: "Astra",
      text: "Standing by for the afternoon plan.",
    });
    expect(mirrored).not.toBeNull();
    const lockHandoff = handoff.onPcLocked({
      summary: "Continue planning the afternoon.",
    });
    expect(lockHandoff.ok).toBe(true);

    // Turn 2: Running a LOCAL_ONLY_RESULT_TOOL (`recall`) MUST immediately block LAN handoff fail-closed!
    toolToInvoke = { name: TOOLS.recall, args: { query: "afternoon" } };
    brain.send("What did I say earlier?");
    await brain.whenIdle();
    expect(brain.getSessionPrivacyState().lanOwnerHandoffBlocked).toBe(true);
    expect(engine.isLanOwnerHandoffBlocked()).toBe(true);
    expect(handoff.isSessionBlocked().blocked).toBe(true);
    const blockedAfterRecall = handoff.onPcLocked({ summary: "Should fail closed" });
    expect(blockedAfterRecall).toMatchObject({ ok: false, blocked: true });

    // New conversation clears BOTH latches cleanly, then ContextPulse taint blocks LAN handoff again!
    await brain.newConversation({ keepLoaded: true });
    expect(brain.getSessionPrivacyState().cloudEgressBlocked).toBe(false);
    expect(brain.getSessionPrivacyState().lanOwnerHandoffBlocked).toBe(false);
    expect(handoff.isSessionBlocked().blocked).toBe(false);

    pulse.setEnabled(true);
    expect(
      pulse.updateBrowserContext({
        url: "https://docs.example.org/guide",
        title: "API Guide",
      }),
    ).toBe(true);
    brain.send("Check this docs context.");
    await brain.whenIdle();
    expect(brain.getSessionPrivacyState().contextPulseTaint).toBe(true);
    expect(brain.getSessionPrivacyState().lanOwnerHandoffBlocked).toBe(true);
    expect(handoff.isSessionBlocked().blocked).toBe(true);

    // New conversation again, then ExclusionPolicy hit on active app/path MUST block LAN handoff!
    await brain.newConversation({ keepLoaded: true });
    pulse.setEnabled(false);
    expect(handoff.isSessionBlocked().blocked).toBe(false);
    brain.send("Check my KeePassXC vault entry.");
    await brain.whenIdle();
    expect(brain.getSessionPrivacyState().exclusionPolicyHit).toBe(true);
    expect(brain.getSessionPrivacyState().lanOwnerHandoffBlocked).toBe(true);
    expect(handoff.isSessionBlocked().blocked).toBe(true);
  });

  it("wires AstraDaemon HandoffContinuityManager getSessionPrivacy to allow cloud-only CompanionState locks while blocking LAN-blocked locks", async () => {
    const dir = await makeTempDir("astra-p40-daemon-handoff-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const engine = daemon.getEngine();
    const handoff = daemon.getHandoffContinuity();
    expect(engine).not.toBeNull();
    expect(handoff).not.toBeNull();
    if (!engine || !handoff) throw new Error("expected engine and handoffContinuity");

    // Simulate clean CompanionState `[rapport]` cloud-only lock on engine
    engine.markSessionLocalOnly({ cloudOnly: true });
    expect(engine.isSessionLocalOnly()).toBe(true);
    expect(engine.isCloudEgressBlocked()).toBe(true);
    expect(engine.isLanOwnerHandoffBlocked()).toBe(false);
    expect(handoff.isSessionBlocked().blocked).toBe(false);
    const cleanLock = handoff.onPcLocked({ summary: "Continue on phone cleanly." });
    expect(cleanLock.ok).toBe(true);

    // Simulate LOCAL_ONLY_RESULT_TOOLS / full local-only lock -> blocks LAN handoff immediately!
    engine.markSessionLocalOnly();
    expect(engine.isLanOwnerHandoffBlocked()).toBe(true);
    expect(handoff.isSessionBlocked().blocked).toBe(true);
    const blockedLock = handoff.onPcLocked({ summary: "Must fail closed." });
    expect(blockedLock).toMatchObject({ ok: false, blocked: true });
  });

  it("restores persisted lanOwnerHandoffBlocked=true across restart even when localOnly=false and readOutsideText=false", async () => {
    const dir = await makeTempDir("astra-p40-handoff-reload-");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();

    const historyFile = join(dir, "history.json");
    await writeFile(
      historyFile,
      JSON.stringify({
        version: 2,
        localOnly: false,
        lanOwnerHandoffBlocked: true,
        items: [
          { type: "user", text: "Check my KeePassXC entry." },
          { type: "model", response: ["[[calm]] Standing by."] },
        ],
        turnTaints: [{ outsideText: false, visualTaint: false }],
      }),
      "utf8",
    );

    const engine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "standard",
      contextSize: 8192,
      idleUnloadMs: 0,
      onStatus: () => undefined,
    });
    cleanups.push(() => engine.dispose());
    let history: ChatHistoryItem[] = [];
    const engineAny = engine as unknown as {
      getHistory: () => ChatHistoryItem[];
      setHistory: (items: ChatHistoryItem[]) => void;
      session: () => Promise<{
        prompt: (
          text: string,
          opts?: { functions?: ChatSessionModelFunctions; onTextChunk?: (d: string) => void },
        ) => Promise<string>;
        decide: () => Promise<{ claimed: { value: number } }>;
      }>;
      anchor: () => Promise<void>;
      unload: () => Promise<void>;
    };
    engineAny.getHistory = () => [...history];
    engineAny.setHistory = (items) => {
      history = items.filter((i) => i.type !== "system");
    };
    engineAny.anchor = async () => undefined;
    engineAny.unload = async () => undefined;
    engineAny.session = async () => ({
      prompt: async (text, opts) => {
        const reply = "[[calm]] Standing by.";
        opts?.onTextChunk?.(reply);
        history.push({ type: "user", text }, { type: "model", response: [reply] });
        return reply;
      },
      decide: async () => ({ claimed: { value: 0 } }),
    });

    const brain = new Brain({
      engine,
      memory,
      config,
      environment: makeEnv(dir),
      historyFile,
      emit: () => undefined,
    });
    cleanups.push(() => brain.dispose());

    const handoff = new HandoffContinuityManager({
      getSessionPrivacy: () => {
        const privacy = brain.getSessionPrivacyState();
        return {
          cloudEgressBlocked: privacy.cloudEgressBlocked,
          lanOwnerHandoffBlocked: privacy.lanOwnerHandoffBlocked,
          sessionReadLocalOnly: privacy.lanOwnerHandoffBlocked,
          tainted: Boolean(
            privacy.readOutsideText ||
              privacy.visualTaint ||
              privacy.audioTaint ||
              privacy.contextPulseTaint ||
              privacy.exclusionPolicyHit,
          ),
          readOutsideText: privacy.readOutsideText,
          visualTaint: privacy.visualTaint,
          audioTaint: privacy.audioTaint,
          contextPulseTaint: privacy.contextPulseTaint,
          exclusionPolicyHit: privacy.exclusionPolicyHit,
        };
      },
    });

    // Reload saved history on a benign post-restart turn
    brain.send("Hello after restart.");
    await brain.whenIdle();

    const reloadedPrivacy = brain.getSessionPrivacyState();
    expect(reloadedPrivacy.readOutsideText).toBe(false);
    expect(reloadedPrivacy.cloudEgressBlocked).toBe(false);
    expect(reloadedPrivacy.lanOwnerHandoffBlocked).toBe(true);
    expect(handoff.isSessionBlocked().blocked).toBe(true);
    expect(handoff.onPcLocked({ summary: "Must stay blocked after restart" })).toMatchObject({
      ok: false,
      blocked: true,
    });
  });
});

describe("Phase 4.0 H-5a: AttentionArbiter 3/hr Default & visualGrounder Unified Vision", () => {
  it("defaults AttentionArbiter to 3 unsolicited interruptions/hr while preserving overrides, critical alerts, and user-requested timers", async () => {
    expect(DEFAULT_MAX_INTERRUPTIONS_PER_HOUR).toBe(3);

    let nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
    const arbiter = new AttentionArbiter({ now: () => new Date(nowMs) });
    const idleSignals = {
      gameActive: false,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 5,
      phoneOnLan: false,
      activeApp: "firefox",
    };

    const actions: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      nowMs += 1_000;
      actions.push(
        arbiter.route(
          { id: `u-${i}`, kind: "alert", urgency: "timely", text: `Unsolicited ${i}` },
          idleSignals,
        ).action,
      );
    }
    expect(actions).toEqual([
      "deliver_desktop",
      "deliver_desktop",
      "deliver_desktop",
      "queue_digest",
      "queue_digest",
    ]);
    expect(arbiter.queuedCount).toBe(2);

    // Critical alerts stay unblocked even after budget exhaustion
    const crit = arbiter.route(
      { id: "crit", kind: "alert", urgency: "critical", text: "Battery critical" },
      idleSignals,
    );
    expect(crit.action).toBe("deliver_desktop");

    // Explicit override is preserved
    const custom = new AttentionArbiter({
      now: () => new Date(nowMs),
      maxInterruptionsPerHour: 5,
    });
    for (let i = 0; i < 5; i += 1) {
      expect(
        custom.route(
          { id: `c-${i}`, kind: "alert", urgency: "timely", text: `Custom ${i}` },
          idleSignals,
        ).action,
      ).toBe("deliver_desktop");
    }
    expect(
      custom.route(
        { id: "c-6", kind: "alert", urgency: "timely", text: "Custom 6" },
        idleSignals,
      ).action,
    ).toBe("queue_digest");

    // User-requested reminders/timers (`requested: true`) in Initiative stay exempt from unsolicited budget
    const delivered: string[] = [];
    const initiative = new Initiative({
      deliver: (text) => delivered.push(text),
      whenFree: async () => undefined,
      doNotDisturb: () => false,
      attentionArbiter: arbiter, // already exhausted (3/3 used!)
      attentionSignals: () => idleSignals,
    });
    expect(
      initiative.raise({
        kind: "reminder",
        text: "Your 10-minute pasta timer is up!",
        requested: true,
        key: "timer-pasta",
      }),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 25));
    expect(delivered).toContain("Your 10-minute pasta timer is up!");
  });

  it("routes AstraDaemon visualGrounder through unifiedVisionDescriber when ManagedLlamaServerBackend unified vision is active (zero duplicate sidecar)", async () => {
    const dir = await makeTempDir("astra-p40-grounder-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const grounder = daemon.getVisualGrounder();
    expect(grounder).not.toBeNull();
    if (!grounder) throw new Error("expected daemon visualGrounder");

    const daemonInternals = daemon as unknown as {
      visionSidecar: { describeImage: (...args: unknown[]) => Promise<string | null> };
      cloudCascade: { getManagedLlamaServer: () => unknown };
    };
    const sidecarSpy = vi
      .spyOn(daemonInternals.visionSidecar, "describeImage")
      .mockResolvedValue('{"x": 200, "y": 300, "confidence": 0.9}');

    const managedDescribe = vi
      .fn()
      .mockResolvedValue('{"x": 500, "y": 400, "confidence": 0.95}');
    let unifiedActive = true;
    vi.spyOn(daemonInternals.cloudCascade, "getManagedLlamaServer").mockReturnValue({
      status: () => ({
        unifiedVisionActive: unifiedActive,
        modelPath: "/models/qwen3.5-9b.gguf",
        mmprojPath: "/models/mmproj.gguf",
      }),
      describeImage: managedDescribe,
    });

    // 1. Unified vision active -> uses managedLlama.describeImage directly, ZERO sidecar spawn!
    const unifiedRes = await grounder.groundElement({
      imagePng: Buffer.from("fake-png"),
      imageSize: { width: 1000, height: 1000 },
      targetDescription: "Save button",
      accessibility: { hasMatchingLabeledElement: false, labeledInteractiveCount: 0, opaqueCanvasDetected: true },
    });
    expect(unifiedRes.grounded).toBe(true);
    expect(unifiedRes.coordinate?.x).toBe(500);
    expect(unifiedRes.coordinate?.y).toBe(400);
    expect(managedDescribe).toHaveBeenCalledTimes(1);
    expect(sidecarSpy).not.toHaveBeenCalled();

    // 2. Unified vision inactive -> falls back cleanly to visionSidecar!
    unifiedActive = false;
    const fallbackRes = await grounder.groundElement({
      imagePng: Buffer.from("fake-png"),
      imageSize: { width: 1000, height: 1000 },
      targetDescription: "Save button",
      accessibility: { hasMatchingLabeledElement: false, labeledInteractiveCount: 0, opaqueCanvasDetected: true },
    });
    expect(fallbackRes.grounded).toBe(true);
    expect(fallbackRes.coordinate?.x).toBe(200);
    expect(fallbackRes.coordinate?.y).toBe(300);
    expect(sidecarSpy).toHaveBeenCalledTimes(1);
  });
});
