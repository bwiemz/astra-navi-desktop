import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type { CostAuditEntry, CostAuditKind } from "../src/core/costAudit.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import type { Notice, NoticeWatch } from "../src/core/notices.ts";
import { LOCAL_ONLY_RESULT_TOOLS, TOOLS } from "../src/core/permissions.ts";
import {
  offMachineConsentKey,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
} from "../src/core/openaiBackend.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { OpenAiAdapter } from "../src/core/providers/openai.ts";
import type { ProviderAdapter } from "../src/core/providers/types.ts";
import { AstraDaemon, type AstraDaemonOptions } from "../src/daemon/runtime.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import {
  jsonReply,
  openAiChatReply,
  startRecordingCloud,
  type CloudResponder,
  type RecordedCloudRequest,
  type RecordingCloud,
} from "./helpers/recordingCloud.ts";
import { consentGivenGate } from "./helpers/consentGate.ts";

/**
 * Each test here drives a real `AstraDaemon` whose cloud provider is configured with its
 * real address. The injected fetch delivers every request to a recording server on
 * 127.0.0.1 (see `helpers/recordingCloud.ts`), so the assertions are about what would
 * have left the machine. The local model is replaced by a recording stand-in, so no test
 * loads llama.cpp or touches a graphics card.
 */

const OPENAI_KEY = "sk-test-configured-for-api-openai-0123456789";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

class FakeLocalSession implements ChatSessionLike {
  private history: ChatHistoryItem[];
  private readonly prompts: string[];
  constructor(prompts: string[], systemPrompt: string) {
    this.prompts = prompts;
    this.history = [{ type: "system", text: systemPrompt }];
  }
  getChatHistory(): ChatHistoryItem[] {
    return [...this.history];
  }
  setChatHistory(items: ChatHistoryItem[]): void {
    this.history = [...items];
  }
  async prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    this.prompts.push(text);
    const reply = "[[neutral]] Local reply.";
    options?.onTextChunk?.(reply);
    this.history.push({ type: "user", text }, { type: "model", response: [reply] });
    return Promise.resolve(reply);
  }
  decide(): Promise<{ claimed: { value: number } }> {
    return Promise.resolve({ claimed: { value: 0 } });
  }
  dispose(): void {
    // nothing held
  }
}

interface CloudDaemon {
  daemon: AstraDaemon;
  cloud: RecordingCloud;
  dir: string;
  /** Prompts the local stand-in model was given. */
  localPrompts: string[];
  /** Untrusted-text summaries the local stand-in model was asked for. */
  localSideQuestions: string[];
  rpc(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

async function startCloudDaemon(
  options: {
    responder?: CloudResponder;
    bindDefaultToOpenAi?: boolean;
    openAiEnabled?: boolean;
    supportsPermissionPrompts?: boolean;
    brainOverrides?: AstraDaemonOptions["brainOverrides"];
    /** Starts on the data folder an earlier daemon in the test used, as the next launch. */
    dataDir?: string;
    /** Keeps the task bindings saved in that folder instead of binding to OpenAI. */
    keepSavedBindings?: boolean;
  } = {},
): Promise<CloudDaemon> {
  const cloud = await startRecordingCloud(options.responder);
  cleanups.push(() => cloud.close());
  const dir = options.dataDir ?? (await mkdtemp(join(tmpdir(), "astra-cloud-leaks-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    fetchImpl: cloud.fetchImpl,
    ...(options.supportsPermissionPrompts ? { uiBridge: { supportsPermissionPrompts: true } } : {}),
    ...(options.brainOverrides ? { brainOverrides: options.brainOverrides } : {}),
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());

  const store = daemon.getConfigStore();
  await store.update({
    providers: {
      ...store.value.providers,
      openai: {
        enabled: options.openAiEnabled !== false,
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
        apiKey: OPENAI_KEY,
      },
    },
    ...(options.keepSavedBindings
      ? {}
      : {
          routing: {
            ...store.value.routing,
            bindings:
              options.bindDefaultToOpenAi === false
                ? {}
                : { default: { provider: "openai" as const, modelId: "gpt-4.1" } },
          },
        }),
  });
  daemon.syncRoutingAndOfflineFromConfig();

  const localPrompts: string[] = [];
  const localSideQuestions: string[] = [];
  const engine = daemon.getEngine() as unknown as {
    nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
    sideQuestion: (instructions: string, text: string) => Promise<string | null>;
    isDownloaded: () => Promise<boolean>;
    hasLocalModelSync: () => boolean;
  };
  engine.nativeLocalSession = (systemPrompt: string) =>
    Promise.resolve(new FakeLocalSession(localPrompts, systemPrompt));
  engine.sideQuestion = (_instructions: string, text: string) => {
    localSideQuestions.push(text);
    return Promise.resolve(
      JSON.stringify({
        summary: "A local summary.",
        keyPoints: [],
        containsSuspiciousInstructions: false,
      }),
    );
  };
  // The stand-in is the local model, so it is "here": the router may keep a turn on it.
  engine.isDownloaded = () => Promise.resolve(true);
  engine.hasLocalModelSync = () => true;

  const ctx: DaemonRpcContext = { emitEvent: () => undefined, principal: "test" };
  const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const handler = daemon.getRegisteredRpcHandler(method);
    if (!handler) throw new Error(`no RPC handler for ${method}`);
    return handler(params, ctx);
  };
  return { daemon, cloud, dir, localPrompts, localSideQuestions, rpc };
}

function bodiesContaining(cloud: RecordingCloud, marker: string): string[] {
  return cloud
    .requests()
    .filter((r) => r.body.includes(marker))
    .map((r) => `${r.method} ${r.originalUrl}`);
}

describe("cloud routing leaks: notifications reach no off-machine model before consent", () => {
  it("summarises an announced notification locally and never sends its text to the bound cloud model", async () => {
    const { daemon, cloud, localSideQuestions, localPrompts } = await startCloudDaemon();
    const brain = daemon.getBrain();
    if (!brain) throw new Error("no brain");

    brain.announce(
      'A notification from Signal: Alice says "the door code is 4471, see you at 5".',
      { outsideText: true },
    );
    await brain.whenIdle();

    expect(cloud.escapes()).toEqual([]);
    expect(bodiesContaining(cloud, "4471")).toEqual([]);
    expect(cloud.modelRequests()).toHaveLength(0);
    expect(localSideQuestions.some((q) => q.includes("4471"))).toBe(true);
    // The announcement is then told by the local model, not refused for want of consent.
    expect(localPrompts.some((p) => p.includes("A local summary."))).toBe(true);
  });

  it("keeps the desktop-notifications summary local even when a caller marks it private", async () => {
    const { daemon, cloud, localSideQuestions } = await startCloudDaemon();
    const reader = daemon.getSafetyHandle()?.quarantinedReader;
    if (!reader) throw new Error("no quarantined reader");

    const result = await reader.summarizeUntrusted({
      source: "notice",
      sourceRef: "desktop_notifications",
      content: "Notifications, newest first:\n- Bank: your one-time code is 88213",
      classification: "private",
      taskId: "default",
    });

    expect(result.provenance.locality).toBe("local-gguf");
    expect(cloud.modelRequests()).toHaveLength(0);
    expect(bodiesContaining(cloud, "88213")).toEqual([]);
    expect(localSideQuestions.some((q) => q.includes("88213"))).toBe(true);
  });
});

/** Answers a chat turn by calling `tool` once, then with a plain reply once the result is in. */
function callsToolOnce(tool: string, args: Record<string, unknown>): CloudResponder {
  return (req) => {
    if (!/\/chat\/completions$/.test(req.path)) return null;
    const body = JSON.parse(req.body) as {
      stream?: boolean;
      messages?: { role?: string }[];
      tools?: { function?: { name?: string } }[];
    };
    if (body.stream !== true) return openAiChatReply('{"claimed":0.0}');
    const sawResult = (body.messages ?? []).some((m) => m.role === "tool");
    const offered = (body.tools ?? []).some((t) => t.function?.name === tool);
    if (!sawResult && offered) return openAiChatReply("", [{ name: tool, arguments: args }]);
    return openAiChatReply("[[neutral]] Here is what I found.");
  };
}

function toolResultsSent(cloud: RecordingCloud): string[] {
  return cloud
    .modelRequests()
    .flatMap(
      (r) =>
        (JSON.parse(r.body) as { messages?: { role: string; content: string }[] }).messages ?? [],
    )
    .filter((m) => m.role === "tool")
    .map((m) => m.content);
}

describe("cloud routing leaks: recall keeps saved memories on this computer", () => {
  it("does not hand saved memories to an off-machine model through the recall tool", async () => {
    const { daemon, cloud } = await startCloudDaemon({
      responder: callsToolOnce(TOOLS.recall, { query: "locker combination", where: "notes" }),
    });
    const memory = daemon.getMemoryStore();
    if (!memory) throw new Error("no memory store");
    await memory.save({
      kind: "fact",
      text: "The gym locker combination is 31-7-22.",
      source: "explicit",
      reason: "test",
    });

    await daemon.sendChat({
      taskId: "default",
      text: "What do you remember about my locker combination?",
      cloudConsent: true,
    });

    expect(cloud.modelRequests().some((r) => r.body.includes('"name":"recall"'))).toBe(true);
    expect(bodiesContaining(cloud, "31-7-22")).toEqual([]);
    const results = toolResultsSent(cloud);
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((content) => /stays on this computer/i.test(content))).toBe(true);
  });

  it("does not hand past conversations to an off-machine model either", async () => {
    const { daemon, cloud } = await startCloudDaemon({
      responder: callsToolOnce(TOOLS.recall, { query: "locker", where: "conversations" }),
    });
    await daemon.getConfigStore().update({ keepConversations: true });

    await daemon.sendChat({
      taskId: "default",
      text: "What did we say about my locker in past conversations?",
      cloudConsent: true,
    });

    const results = toolResultsSent(cloud);
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((content) => /stays on this computer/i.test(content))).toBe(true);
  });

  /** A router whose local turn already ran `calls` and replied `reply`, escalating to OpenAI. */
  const escalatingRouter = (
    cloud: RecordingCloud,
    calls: { name: string; result: string }[],
    reply: string,
  ): ModelRouter => {
    const localHistory: ChatHistoryItem[] = [
      { type: "system", text: "local" },
      { type: "user", text: "Look up my locker combination and then plan the gym trip." },
      {
        type: "model",
        response: [
          ...calls.map((call, index) => ({
            type: "functionCall" as const,
            name: call.name,
            params: { query: `q${index}` },
            result: call.result,
          })),
          reply,
        ],
      },
    ];
    const localAdapter: ProviderAdapter = {
      id: "local-llama",
      locality: "local-gguf",
      getModelSpec: (modelId) => ({
        provider: "local-llama",
        modelId,
        label: "local",
        locality: "local-gguf",
        supportsTools: true,
        supportsVision: false,
        supportsStructuredOutput: true,
        contextWindow: 8192,
      }),
      isAvailable: () => Promise.resolve({ ok: true }),
      complete: () => Promise.reject(new Error("not used")),
      createSession: () => {
        const session = new FakeLocalSession([], "local");
        session.setChatHistory(localHistory);
        session.prompt = () => Promise.resolve(reply);
        return session;
      },
    };
    return new ModelRouter({
      providers: [
        localAdapter,
        new OpenAiAdapter({
          baseUrl: "https://api.openai.com/v1",
          apiKey: OPENAI_KEY,
          fetchImpl: cloud.fetchImpl,
        }),
      ],
      cascadeConfig: {
        enabled: true,
        confidenceThreshold: 0.72,
        escalateOnMultiStep: true,
        escalateOnHighImpact: true,
        escalateOnClaimFlag: true,
      },
      escalationTarget: { provider: "openai", modelId: "gpt-4.1" },
      home: "/home/tester",
      // The user has agreed to the escalation; what is tested is what policy keeps here.
      modelCallGate: consentGivenGate(),
    });
  };

  it("escalates a multi-step local turn that read nothing local-only (control)", async () => {
    const cloud = await startRecordingCloud();
    cleanups.push(() => cloud.close());
    const router = escalatingRouter(
      cloud,
      [
        { name: TOOLS.calculate, result: "42" },
        { name: TOOLS.weather, result: "Sunny." },
      ],
      "It is 42 and sunny.",
    );
    const { session } = router.createSessionForTask({ taskId: "default", systemPrompt: "Hi." });

    await session.prompt("Work it out and check the weather.");

    expect(cloud.modelRequests()).toHaveLength(1);
  });

  it("keeps a turn that ran recall local even when the local reply repeats what it recalled", async () => {
    const cloud = await startRecordingCloud();
    cleanups.push(() => cloud.close());
    const reply = "Your gym locker combination is 31-7-22, and the gym opens at six.";
    const router = escalatingRouter(
      cloud,
      [
        { name: TOOLS.recall, result: "- fact: The gym locker combination is 31-7-22." },
        { name: TOOLS.recall, result: "- fact: Gym opens at six." },
      ],
      reply,
    );
    const { session } = router.createSessionForTask({ taskId: "default", systemPrompt: "Hi." });

    const answer = await session.prompt("Look up my locker combination and plan the gym trip.");

    expect(answer).toBe(reply);
    expect(cloud.modelRequests()).toEqual([]);
    expect(bodiesContaining(cloud, "31-7-22")).toEqual([]);
  });

  it.each([...LOCAL_ONLY_RESULT_TOOLS])(
    "does not escalate a local turn that ran %s to an off-machine model",
    async (tool) => {
      const cloud = await startRecordingCloud();
      cleanups.push(() => cloud.close());
      const router = escalatingRouter(
        cloud,
        [
          { name: tool, result: "Private line: 4417." },
          { name: TOOLS.calculate, result: "42" },
        ],
        "Private line: 4417. The sum is 42.",
      );
      const { session } = router.createSessionForTask({ taskId: "default", systemPrompt: "Hi." });

      await session.prompt("Look it up and add it up.");

      expect(cloud.modelRequests()).toEqual([]);
    },
  );
});

/** One turn of a scripted local model: the tools it calls, then its reply. */
interface ScriptedLocalTurn {
  calls?: { name: string; params: Record<string, unknown> }[];
  reply: (results: readonly string[]) => string;
}

/**
 * A local stand-in model that calls the brain's real tools (through the functions the turn
 * offers it) and keeps what they returned in its history, as the local model does.
 */
class ScriptedLocalSession implements ChatSessionLike {
  private history: ChatHistoryItem[];
  private readonly script: (text: string) => ScriptedLocalTurn;
  readonly toolResults: string[];
  constructor(
    systemPrompt: string,
    script: (text: string) => ScriptedLocalTurn,
    results: string[],
  ) {
    this.history = [{ type: "system", text: systemPrompt }];
    this.script = script;
    this.toolResults = results;
  }
  getChatHistory(): ChatHistoryItem[] {
    return [...this.history];
  }
  setChatHistory(items: ChatHistoryItem[]): void {
    this.history = [...items];
  }
  async prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    const turn = this.script(text);
    const results: string[] = [];
    const response: Extract<ChatHistoryItem, { type: "model" }>["response"] = [];
    for (const call of turn.calls ?? []) {
      const fn = options?.functions?.[call.name];
      const raw: unknown = fn ? await fn.handler(call.params as never) : `no tool ${call.name}`;
      const result = typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
      results.push(result);
      this.toolResults.push(result);
      response.push({ type: "functionCall", name: call.name, params: call.params, result });
    }
    const reply = turn.reply(results);
    options?.onTextChunk?.(reply);
    response.push(reply);
    this.history.push({ type: "user", text }, { type: "model", response });
    return reply;
  }
  decide(): Promise<{ claimed: { value: number } }> {
    return Promise.resolve({ claimed: { value: 0 } });
  }
  dispose(): void {
    // nothing held
  }
}

const OPENAI_TARGET = offMachineConsentKey({
  provider: "openai",
  scope: "remote-internet",
  host: "api.openai.com",
});

const ANTHROPIC_TARGET = offMachineConsentKey({
  provider: "anthropic",
  scope: "remote-internet",
  host: "api.anthropic.com",
});

const anthropicRequests = (cloud: RecordingCloud): readonly unknown[] =>
  cloud.modelRequests().filter((r) => r.host === "api.anthropic.com");

describe("cloud routing leaks: a session that recalled saved memories is not escalated off this machine", () => {
  /**
   * A daemon on the local model whose turns escalate to OpenAI, consented for the session.
   * Its local model recalls (through the real recall tool) when asked to look something up.
   */
  async function escalatingDaemon(): Promise<{
    daemon: AstraDaemon;
    cloud: RecordingCloud;
    toolResults: string[];
  }> {
    const { daemon, cloud } = await startCloudDaemon({ bindDefaultToOpenAi: false });
    const memory = daemon.getMemoryStore();
    if (!memory) throw new Error("no memory store");
    await memory.save({
      kind: "fact",
      text: "The gym locker combination is 31-7-22.",
      source: "explicit",
      reason: "test",
    });
    const router = daemon.getModelRouter();
    if (!router) throw new Error("no model router");
    router.setCascadeConfig({ enabled: true }, { provider: "openai", modelId: "gpt-4.1" });
    daemon.grantOffMachineSessionConsent(OPENAI_TARGET);

    const toolResults: string[] = [];
    const script = (text: string): ScriptedLocalTurn =>
      /look up/i.test(text)
        ? {
            calls: [{ name: TOOLS.recall, params: { query: "gym locker combination" } }],
            reply: () => "[[neutral]] Your gym locker combination is 31-7-22.",
          }
        : {
            reply: () =>
              "[[neutral]] Your gym locker combination is 31-7-22, so pack first and then go.",
          };
    const engine = daemon.getEngine() as unknown as {
      nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
    };
    engine.nativeLocalSession = (systemPrompt: string) =>
      Promise.resolve(new ScriptedLocalSession(systemPrompt, script, toolResults));
    return { daemon, cloud, toolResults };
  }

  it("keeps a later turn local when its reply repeats what an earlier turn recalled", async () => {
    const { daemon, cloud, toolResults } = await escalatingDaemon();

    await daemon.sendChat({ taskId: "default", text: "Look up my gym locker combination." });
    expect(toolResults.some((result) => result.includes("31-7-22"))).toBe(true);
    expect(cloud.modelRequests()).toEqual([]);

    const second = await daemon.sendChat({
      taskId: "default",
      text: "Remind me of it and then plan the gym trip step by step.",
    });

    expect(bodiesContaining(cloud, "31-7-22")).toEqual([]);
    expect(cloud.modelRequests()).toEqual([]);
    expect(second.reply).toContain("pack first");
  });

  it("escalates the same later turn when no earlier turn recalled anything (control)", async () => {
    const { daemon, cloud } = await escalatingDaemon();

    await daemon.sendChat({ taskId: "default", text: "Hello there." });
    await daemon.sendChat({
      taskId: "default",
      text: "Plan the gym trip and then the shopping, step by step.",
    });

    expect(bodiesContaining(cloud, "Plan the gym trip").length).toBeGreaterThan(0);
  });
});

describe("cloud routing leaks: a session that read local-only data stays on this machine", () => {
  /**
   * A daemon on the local model whose stand-in looks the locker combination up through the
   * real recall tool when asked to, so the session has read a saved memory.
   */
  async function sessionThatRecalled(): Promise<CloudDaemon & { toolResults: string[] }> {
    const started = await startCloudDaemon({ bindDefaultToOpenAi: false });
    const memory = started.daemon.getMemoryStore();
    if (!memory) throw new Error("no memory store");
    await memory.save({
      kind: "fact",
      text: "The gym locker combination is 31-7-22.",
      source: "explicit",
      reason: "test",
    });
    const toolResults: string[] = [];
    const script = (text: string): ScriptedLocalTurn =>
      /look up/i.test(text)
        ? {
            calls: [{ name: TOOLS.recall, params: { query: "gym locker combination" } }],
            reply: () => "[[neutral]] Your gym locker combination is 31-7-22.",
          }
        : { reply: () => "[[neutral]] Answered here, on this computer." };
    const engine = started.daemon.getEngine() as unknown as {
      nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
    };
    engine.nativeLocalSession = (systemPrompt: string) =>
      Promise.resolve(new ScriptedLocalSession(systemPrompt, script, toolResults));
    await started.daemon.sendChat({
      taskId: "default",
      text: "Look up my gym locker combination.",
    });
    expect(toolResults.some((result) => result.includes("31-7-22"))).toBe(true);
    expect(started.cloud.modelRequests()).toEqual([]);
    return { ...started, toolResults };
  }

  it("keeps a turn local after the task is rebound to a cloud model and the turn has consent", async () => {
    const { daemon, cloud, rpc } = await sessionThatRecalled();

    await rpc("model.bindTask", { taskId: "default", provider: "openai", modelId: "gpt-4.1" });
    daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    const result = await daemon.sendChat({
      taskId: "default",
      text: "Now plan the gym trip for me.",
      cloudConsent: true,
    });

    expect(cloud.modelRequests()).toEqual([]);
    expect(bodiesContaining(cloud, "31-7-22")).toEqual([]);
    expect(result.reply).toContain("on this computer");
    expect(daemon.getEffectiveInferenceLocality("default").leavesMachine).toBe(false);
    const blocked = auditEntries(daemon, "model_call_blocked");
    expect(blocked.map((entry) => `${entry.provider}:${entry.modelId}`)).toEqual([
      "openai:gpt-4.1",
    ]);
    expect(blocked[0]?.disclosedDataKinds).toEqual([]);
  });

  it("keeps a one-turn --model override with consent local in that session", async () => {
    const { daemon, cloud } = await sessionThatRecalled();

    const result = await daemon.sendChat({
      taskId: "default",
      text: "Plan the gym trip on the cloud model.",
      modelOverride: "openai:gpt-4.1",
      cloudConsent: true,
    });

    expect(cloud.modelRequests()).toEqual([]);
    expect(result.reply).toContain("on this computer");
    expect(auditEntries(daemon, "model_call_blocked").map((entry) => entry.provider)).toEqual([
      "openai",
    ]);
  });

  it("lets a new conversation go to the rebound cloud model again (control)", async () => {
    const { daemon, cloud, rpc } = await sessionThatRecalled();

    await rpc("chat.new");
    await rpc("model.bindTask", { taskId: "default", provider: "openai", modelId: "gpt-4.1" });
    await daemon.sendChat({
      taskId: "default",
      text: "Plan the gym trip for me.",
      cloudConsent: true,
    });

    expect(bodiesContaining(cloud, "Plan the gym trip").length).toBeGreaterThan(0);
  });

  it("reports the rebound cloud model as where turns go once a new conversation starts", async () => {
    const { daemon, rpc } = await sessionThatRecalled();
    await rpc("model.bindTask", { taskId: "default", provider: "openai", modelId: "gpt-4.1" });
    expect(daemon.getEffectiveInferenceLocality("default").leavesMachine).toBe(false);

    await rpc("chat.new");

    // What the badge and the consent question go by: no longer the held-back local model.
    expect(daemon.getEffectiveInferenceLocality("default").leavesMachine).toBe(true);
    expect(daemon.getOffMachineConsentState("default").activeTarget.provider).toBe("openai");
  });
});

describe("cloud routing leaks: consent covers the model it was given for, not an escalation", () => {
  /** Bound to OpenAI, with Anthropic enabled as the model a cascade escalates to. */
  async function escalatingToAnthropic(
    options: { supportsPermissionPrompts?: boolean } = {},
  ): Promise<CloudDaemon> {
    const started = await startCloudDaemon({
      ...options,
      responder: (req) =>
        /\/messages$/.test(req.path)
          ? jsonReply({
              content: [{ type: "text", text: "[[neutral]] Anthropic reply." }],
              usage: { input_tokens: 9, output_tokens: 3 },
            })
          : null,
    });
    const store = started.daemon.getConfigStore();
    await store.update({
      providers: {
        ...store.value.providers,
        anthropic: {
          enabled: true,
          baseUrl: "https://api.anthropic.com",
          model: "claude-sonnet-4-5",
          apiKey: "sk-ant-test-0123456789",
        },
      },
    });
    started.daemon.syncRoutingAndOfflineFromConfig();
    const router = started.daemon.getModelRouter();
    if (!router) throw new Error("no model router");
    router.setCascadeConfig(
      { enabled: true },
      { provider: "anthropic", modelId: "claude-sonnet-4-5" },
    );
    return started;
  }

  it("does not let consent for OpenAI carry the turn on to Anthropic", async () => {
    const { daemon, cloud } = await escalatingToAnthropic();

    const result = await daemon.sendChat({
      taskId: "default",
      text: "Plan the gym trip and then the shopping, step by step.",
      cloudConsent: true,
    });

    expect(bodiesContaining(cloud, "Plan the gym trip").length).toBeGreaterThan(0);
    expect(cloud.modelRequests().every((r) => r.host === "api.openai.com")).toBe(true);
    expect(anthropicRequests(cloud)).toEqual([]);
    // The turn keeps OpenAI's answer instead.
    expect(result.reply).toContain("Cloud reply");

    const blocked = auditEntries(daemon, "model_call_blocked");
    expect(blocked.map((entry) => entry.provider)).toEqual(["anthropic"]);
    expect(blocked[0]?.seenSummary).toMatch(/consent/i);
    const calls = auditEntries(daemon, "model_call");
    expect(calls.map((entry) => entry.provider)).toEqual(["openai"]);
    expect(calls[0]?.seenSummary).toContain(`consent ${OPENAI_TARGET} (this message)`);
  });

  it("escalates to Anthropic once the user allowed it for the session, and records that", async () => {
    const { daemon, cloud } = await escalatingToAnthropic();
    const anthropicTarget = offMachineConsentKey({
      provider: "anthropic",
      scope: "remote-internet",
      host: "api.anthropic.com",
    });
    daemon.grantOffMachineSessionConsent(anthropicTarget);

    await daemon.sendChat({
      taskId: "default",
      text: "Plan the gym trip and then the shopping, step by step.",
      cloudConsent: true,
    });

    expect(anthropicRequests(cloud)).toHaveLength(1);
    const calls = auditEntries(daemon, "model_call").sort((a, b) => a.seq - b.seq);
    expect(calls.map((entry) => entry.provider)).toEqual(["openai", "anthropic"]);
    expect(calls[1]?.seenSummary).toContain(`consent ${anthropicTarget} (this session)`);
  });

  it("keeps Allow for session to the model it was given for: another model is asked about", async () => {
    const { daemon, cloud, rpc } = await escalatingToAnthropic({ supportsPermissionPrompts: true });
    // The user answers the desktop's question: "Allow for session" for OpenAI, no to anything else.
    const asked: string[] = [];
    const answerQuestions = (event: string, params: unknown): void => {
      const ev = params as { type?: string; request?: { id: string; detail: string } };
      if (event !== "brain:event" || ev.type !== "permission" || !ev.request) return;
      const { id, detail } = ev.request;
      asked.push(detail);
      const decision = /openai/i.test(detail) ? "allow-session" : "deny";
      queueMicrotask(() => void rpc("permission.answer", { id, decision }));
    };
    const plan = "Plan the gym trip and then the shopping, step by step.";

    await daemon.sendChat({ taskId: "default", text: plan }, answerQuestions);
    // Asked about OpenAI, allowed for the session; the escalation to Anthropic asked again.
    expect(asked.map((detail) => /openai/i.test(detail))).toEqual([true, false]);
    expect(asked[1]).toMatch(/anthropic/i);
    expect(bodiesContaining(cloud, "Plan the gym trip").length).toBeGreaterThan(0);
    expect(anthropicRequests(cloud)).toEqual([]);

    // A later turn goes to OpenAI without asking; Anthropic is still asked about, and refused.
    await daemon.sendChat({ taskId: "default", text: `Again: ${plan}` }, answerQuestions);
    expect(asked.filter((detail) => /openai/i.test(detail))).toHaveLength(1);
    expect(bodiesContaining(cloud, "Again: Plan").length).toBeGreaterThan(0);
    expect(anthropicRequests(cloud)).toEqual([]);

    // Bound to Anthropic now: OpenAI's allowance does not carry the turn there.
    await rpc("model.bindTask", {
      taskId: "default",
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    });
    await expect(
      daemon.sendChat({ taskId: "default", text: "Hello, Anthropic." }, answerQuestions),
    ).rejects.toThrow(/denied for anthropic/i);
    expect(asked.at(-1)).toMatch(/anthropic/i);
    expect(anthropicRequests(cloud)).toEqual([]);
    expect(bodiesContaining(cloud, "Hello, Anthropic.")).toEqual([]);
  });
});

/** Bound to OpenAI, with Anthropic enabled too; OpenAI's streamed replies can be held. */
async function boundToOpenAiWithAnthropic(hold?: Promise<void>): Promise<CloudDaemon> {
  const started = await startCloudDaemon({
    responder: async (req) => {
      if (/\/messages$/.test(req.path)) {
        return jsonReply({
          content: [{ type: "text", text: "[[neutral]] Anthropic reply." }],
          usage: { input_tokens: 9, output_tokens: 3 },
        });
      }
      if (hold && /\/chat\/completions$/.test(req.path) && req.body.includes('"stream":true')) {
        await hold;
      }
      return null;
    },
  });
  const store = started.daemon.getConfigStore();
  await store.update({
    providers: {
      ...store.value.providers,
      anthropic: {
        enabled: true,
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet-4-5",
        apiKey: "sk-ant-test-0123456789",
      },
    },
  });
  started.daemon.syncRoutingAndOfflineFromConfig();
  return started;
}

describe("cloud routing leaks: consent goes with the model the user saw, not a model bound later", () => {
  it("refuses a chat.send whose consent names OpenAI once the task is bound to Anthropic", async () => {
    const { daemon, cloud, rpc } = await boundToOpenAiWithAnthropic();
    await rpc("model.bindTask", {
      taskId: "default",
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    });

    await expect(
      rpc("chat.send", {
        taskId: "default",
        text: "Plan the gym trip for me.",
        cloudConsent: true,
        cloudConsentTarget: OPENAI_TARGET,
      }),
    ).rejects.toThrow(/consent required/i);

    expect(anthropicRequests(cloud)).toEqual([]);
    expect(bodiesContaining(cloud, "Plan the gym trip")).toEqual([]);
    const blocked = auditEntries(daemon, "model_call_blocked");
    expect(blocked.map((entry) => entry.provider)).toEqual(["anthropic"]);
    expect(blocked[0]?.disclosedDataKinds).toEqual([]);
  });

  it("does not carry a queued message's consent on to a model the task was moved to meanwhile", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolveHeld) => {
      release = resolveHeld;
    });
    const { daemon, cloud, rpc } = await boundToOpenAiWithAnthropic(held);

    const first = rpc("chat.send", {
      taskId: "default",
      text: "First, while bound to OpenAI.",
      cloudConsent: true,
    });
    await waitFor(() => cloud.modelRequests().length > 0, "the first turn to reach OpenAI");
    // Sent while the first turn is still being answered: it waits in line, with consent
    // given while the task was bound to OpenAI.
    const second = rpc("chat.send", {
      taskId: "default",
      text: "Second, queued behind the first.",
      cloudConsent: true,
    });
    await rpc("model.bindTask", {
      taskId: "default",
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    });
    release();
    await first;
    await expect(second).rejects.toThrow(/consent required/i);

    expect(bodiesContaining(cloud, "First, while bound to OpenAI.").length).toBeGreaterThan(0);
    expect(anthropicRequests(cloud)).toEqual([]);
    expect(bodiesContaining(cloud, "queued behind the first")).toEqual([]);
    expect(auditEntries(daemon, "model_call_blocked").map((entry) => entry.provider)).toEqual([
      "anthropic",
    ]);
  });

  it("still sends a chat.send whose consent names the model it is bound to (control)", async () => {
    const { cloud, rpc } = await boundToOpenAiWithAnthropic();

    await rpc("chat.send", {
      taskId: "default",
      text: "Plan the gym trip for me.",
      cloudConsent: true,
      cloudConsentTarget: OPENAI_TARGET,
    });

    expect(bodiesContaining(cloud, "Plan the gym trip").length).toBeGreaterThan(0);
    expect(anthropicRequests(cloud)).toEqual([]);
  });
});

describe("cloud routing leaks: a provider key only goes to the address it was configured for", () => {
  it("sends the configured OpenAI key to api.openai.com and not to a binding's other base URL", async () => {
    const { daemon, cloud, rpc } = await startCloudDaemon();

    // Positive control: the configured address gets the configured key.
    await daemon.sendChat({ taskId: "default", text: "Hello there.", cloudConsent: true });
    const toOpenAi = cloud.modelRequests().filter((r) => r.host === "api.openai.com");
    expect(toOpenAi.length).toBeGreaterThan(0);
    expect(toOpenAi.every((r) => r.headers.authorization === `Bearer ${OPENAI_KEY}`)).toBe(true);

    await rpc("model.bindTask", {
      taskId: "default",
      provider: "openai",
      modelId: "other-model",
      baseUrl: "https://llm.elsewhere.example/v1",
    });
    await daemon.sendChat({ taskId: "default", text: "Hello again.", cloudConsent: true });

    const toElsewhere = cloud.modelRequests().filter((r) => r.host === "llm.elsewhere.example");
    expect(toElsewhere.length).toBeGreaterThan(0);
    expect(toElsewhere.map((r) => r.headers.authorization ?? null)).toEqual(
      toElsewhere.map(() => null),
    );
    expect(
      cloud
        .requests()
        .filter((r) => JSON.stringify(r.headers).includes(OPENAI_KEY))
        .every((r) => r.host === "api.openai.com"),
    ).toBe(true);
  });

  it("sends each provider's own key to its own address only, and nothing from inference.*", async () => {
    const keys = {
      openai: "sk-own-openai-block-0123456789",
      anthropic: "sk-ant-own-anthropic-block-0123456789",
      gemini: "gm-own-gemini-block-0123456789",
      inference: "sk-inference-block-only-0123456789",
    };
    const hosts = {
      openai: "openai.isolation.example",
      anthropic: "anthropic.isolation.example",
      gemini: "gemini.isolation.example",
      inference: "inference.isolation.example",
    };
    const { daemon, cloud, rpc } = await startCloudDaemon({
      bindDefaultToOpenAi: false,
      responder: (req) => {
        if (/\/messages$/.test(req.path)) {
          return jsonReply({
            content: [{ type: "text", text: "[[neutral]] Anthropic reply." }],
            usage: { input_tokens: 9, output_tokens: 3 },
          });
        }
        if (/:(?:generateContent|streamGenerateContent)$/.test(req.path)) {
          return jsonReply({
            candidates: [{ content: { parts: [{ text: "[[neutral]] Gemini reply." }] } }],
            usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3 },
          });
        }
        return null;
      },
    });
    const store = daemon.getConfigStore();
    await store.update({
      // A remote OpenAI-compatible server set in Settings -> Mind: its key and address must
      // not be what any provider falls back to.
      inference: {
        ...store.value.inference,
        provider: "openai-compatible",
        baseUrl: `https://${hosts.inference}/v1`,
        model: "inference-model",
        apiKey: keys.inference,
      },
      providers: {
        ...store.value.providers,
        openai: {
          enabled: true,
          baseUrl: `https://${hosts.openai}/v1`,
          model: "gpt-4.1",
          apiKey: keys.openai,
        },
        anthropic: {
          enabled: true,
          baseUrl: `https://${hosts.anthropic}`,
          model: "claude-sonnet-4-5",
          apiKey: keys.anthropic,
        },
        gemini: {
          enabled: true,
          baseUrl: `https://${hosts.gemini}`,
          model: "gemini-2.5-pro",
          apiKey: keys.gemini,
        },
      },
    });
    daemon.syncRoutingAndOfflineFromConfig();
    const bound = [
      ["openai", "gpt-4.1"],
      ["anthropic", "claude-sonnet-4-5"],
      ["gemini", "gemini-2.5-pro"],
    ] as const;
    for (const [provider, modelId] of bound) {
      await rpc("model.bindTask", { taskId: `on-${provider}`, provider, modelId });
      await daemon.sendChat({
        taskId: `on-${provider}`,
        text: `A turn for ${provider}.`,
        cloudConsent: true,
      });
    }

    const sent = cloud.modelRequests();
    for (const [provider] of bound) {
      const own = sent.filter((r) => r.body.includes(`A turn for ${provider}.`));
      expect(own.length, provider).toBeGreaterThan(0);
      expect(
        own.every((r) => r.host === hosts[provider]),
        provider,
      ).toBe(true);
    }
    expect(sent.find((r) => r.host === hosts.openai)?.headers.authorization).toBe(
      `Bearer ${keys.openai}`,
    );
    expect(sent.find((r) => r.host === hosts.anthropic)?.headers["x-api-key"]).toBe(keys.anthropic);
    expect(sent.find((r) => r.host === hosts.gemini)?.headers["x-goog-api-key"]).toBe(keys.gemini);
    expect(sent.find((r) => r.host === hosts.openai)?.body).toContain('"model":"gpt-4.1"');
    expect(sent.find((r) => r.host === hosts.gemini)?.path).toContain("gemini-2.5-pro");
    // Every key goes to its own provider's address and nowhere else; the inference.* key
    // and address are used by none of them.
    const everything = (r: RecordedCloudRequest): string =>
      `${r.originalUrl} ${JSON.stringify(r.headers)} ${r.body}`;
    for (const provider of ["openai", "anthropic", "gemini"] as const) {
      const carrying = cloud.requests().filter((r) => everything(r).includes(keys[provider]));
      expect(carrying.length, provider).toBeGreaterThan(0);
      expect(
        carrying.every((r) => r.host === hosts[provider]),
        provider,
      ).toBe(true);
    }
    expect(cloud.requests().filter((r) => everything(r).includes(keys.inference))).toEqual([]);
    expect(cloud.requests().filter((r) => r.host === hosts.inference)).toEqual([]);
  });

  it("does not attach the key when the router dispatches to a redirected base URL", async () => {
    const cloud = await startRecordingCloud();
    cleanups.push(() => cloud.close());
    const router = new ModelRouter({
      providers: [
        new OpenAiAdapter({
          baseUrl: "https://api.openai.com/v1",
          apiKey: OPENAI_KEY,
          fetchImpl: cloud.fetchImpl,
        }),
      ],
      home: "/home/tester",
      // The user has agreed to the call; without a consent gate nothing leaves at all.
      modelCallGate: consentGivenGate(),
    });
    router.bindTask({
      taskId: "summaries",
      provider: "openai",
      modelId: "other-model",
      baseUrl: "https://llm.elsewhere.example/v1",
    });

    await router.dispatch({
      taskId: "summaries",
      messages: [{ role: "user", content: "Summarise the weather." }],
      dataClassification: "public",
    });

    const sent = cloud.modelRequests();
    expect(sent.map((r) => r.host)).toEqual(["llm.elsewhere.example"]);
    expect(sent[0]?.headers.authorization).toBeUndefined();
  });
});

describe("cloud routing leaks: the host shown for consent is the host the request goes to", () => {
  const PROXY = "https://model-proxy.example.net";
  const models = { anthropic: "claude-sonnet-4-5", gemini: "gemini-2.5-pro" } as const;
  /**
   * Where each provider's key was configured: not its usual address, so an address that is
   * right only by default cannot pass.
   */
  const GATEWAYS = {
    anthropic: "anthropic.gateway.example",
    gemini: "gemini.gateway.example",
  } as const;
  /** Providers that always send to the address their key was configured for. */
  const OWN_ADDRESS_PROVIDERS = ["anthropic", "gemini"] as const;
  /** Providers a binding cannot give an address of their own, with a model to bind. */
  const NO_BINDING_ADDRESS = [
    ["anthropic", models.anthropic],
    ["gemini", models.gemini],
    ["local-llama", "auto"],
  ] as const;

  const anthropicAndGeminiReplies: CloudResponder = (req) => {
    if (/\/messages$/.test(req.path)) {
      return jsonReply({
        content: [{ type: "text", text: "[[neutral]] Anthropic reply." }],
        usage: { input_tokens: 9, output_tokens: 3 },
      });
    }
    if (/:(?:generateContent|streamGenerateContent)$/.test(req.path)) {
      return jsonReply({
        candidates: [{ content: { parts: [{ text: "[[neutral]] Gemini reply." }] } }],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3 },
      });
    }
    return null;
  };

  /** A data folder whose saved settings enable Anthropic and Gemini at `GATEWAYS`. */
  async function savedSettings(
    bindings: ConfigStore["value"]["routing"]["bindings"],
  ): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "astra-cloud-leaks-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = new ConfigStore(join(dir, "config.json"));
    await store.load();
    await store.update({
      providers: {
        ...store.value.providers,
        anthropic: {
          enabled: true,
          baseUrl: `https://${GATEWAYS.anthropic}`,
          model: models.anthropic,
          apiKey: "sk-ant-test-0123456789",
        },
        gemini: {
          enabled: true,
          baseUrl: `https://${GATEWAYS.gemini}`,
          model: models.gemini,
          apiKey: "gm-test-0123456789",
        },
      },
      routing: { ...store.value.routing, bindings },
    });
    return dir;
  }

  /** Bound to OpenAI, with Anthropic and Gemini enabled at `GATEWAYS`. */
  async function withAnthropicAndGemini(): Promise<CloudDaemon> {
    const dir = await savedSettings({});
    return startCloudDaemon({ dataDir: dir, responder: anthropicAndGeminiReplies });
  }

  interface ShownTarget {
    provider: string;
    scope: string;
    host: string | null;
  }

  async function shownTarget(rpc: CloudDaemon["rpc"], taskId: string): Promise<ShownTarget> {
    const state = (await rpc("routing.getSessionConsent", { taskId })) as {
      activeTarget: ShownTarget;
    };
    return state.activeTarget;
  }

  it.each(OWN_ADDRESS_PROVIDERS)(
    "sends %s turns to the host their consent named, though a saved binding names another",
    async (provider) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      cleanups.push(() => {
        warn.mockRestore();
        return Promise.resolve();
      });
      // Saved before such bindings were refused: an address the provider does not send to.
      const dir = await savedSettings({
        default: { provider, modelId: models[provider], baseUrl: PROXY },
      });
      const { daemon, cloud, rpc } = await startCloudDaemon({
        dataDir: dir,
        responder: anthropicAndGeminiReplies,
        keepSavedBindings: true,
      });
      daemon.syncRoutingAndOfflineFromConfig();

      const shown = await shownTarget(rpc, "default");
      expect(shown).toMatchObject({ provider, host: GATEWAYS[provider] });
      expect(daemon.getEffectiveInferenceLocality().host).toBe(GATEWAYS[provider]);
      await rpc("chat.send", {
        taskId: "default",
        text: "Plan the gym trip for me.",
        cloudConsent: true,
        cloudConsentTarget: offMachineConsentKey(shown),
      });
      const hybrid = (await rpc("hybrid.run", {
        taskId: "default",
        query: "Compare two public sorting algorithms.",
        cloudConsent: true,
        cloudConsentTarget: offMachineConsentKey(shown),
      })) as { usedCloud: boolean };

      expect(hybrid.usedCloud).toBe(true);
      for (const marker of ["Plan the gym trip", "Compare two public sorting"]) {
        const sent = cloud.modelRequests().filter((r) => r.body.includes(marker));
        expect(sent.length, marker).toBeGreaterThan(0);
        expect(new Set(sent.map((r) => r.host)), marker).toEqual(new Set([shown.host]));
      }
      expect(cloud.requests().filter((r) => r.host === "model-proxy.example.net")).toEqual([]);
      // The saved address is set aside out loud, once, not silently and not at every sync.
      const warnings = warn.mock.calls.filter((call) =>
        String(call[0]).includes("model-proxy.example.net"),
      );
      expect(warnings).toHaveLength(1);
    },
  );

  it.each(NO_BINDING_ADDRESS)(
    "refuses a model.bindTask baseUrl for %s, which would not send there",
    async (provider, modelId) => {
      const { daemon, cloud, rpc } = await withAnthropicAndGemini();
      const before = await shownTarget(rpc, "default");

      await expect(
        rpc("model.bindTask", { taskId: "default", provider, modelId, baseUrl: PROXY }),
      ).rejects.toThrow(/baseUrl/);

      expect(daemon.getConfigStore().value.routing.bindings["default"]).toEqual({
        provider: "openai",
        modelId: "gpt-4.1",
      });
      expect(daemon.getModelRouter()?.getBinding("default")).toMatchObject({
        provider: "openai",
        modelId: "gpt-4.1",
      });
      expect(await shownTarget(rpc, "default")).toEqual(before);
      expect(cloud.requests()).toEqual([]);
    },
  );

  it("still binds OpenAI to its own address, shown and sent there without the key (control)", async () => {
    const { cloud, rpc } = await withAnthropicAndGemini();
    await rpc("model.bindTask", {
      taskId: "default",
      provider: "openai",
      modelId: "other-model",
      baseUrl: "https://llm.elsewhere.example/v1",
    });

    const shown = await shownTarget(rpc, "default");
    await rpc("chat.send", {
      taskId: "default",
      text: "Plan the gym trip for me.",
      cloudConsent: true,
      cloudConsentTarget: offMachineConsentKey(shown),
    });

    expect(shown).toMatchObject({ provider: "openai", host: "llm.elsewhere.example" });
    const sent = cloud.modelRequests().filter((r) => r.body.includes("Plan the gym trip"));
    expect(sent.length).toBeGreaterThan(0);
    expect(new Set(sent.map((r) => r.host))).toEqual(new Set(["llm.elsewhere.example"]));
    expect(sent.map((r) => r.headers.authorization ?? null)).toEqual(sent.map(() => null));
  });
});

describe("cloud routing leaks: router.dispatch scrubs tool calls in the history it sends", () => {
  async function dispatchingRouter(): Promise<{ router: ModelRouter; cloud: RecordingCloud }> {
    const cloud = await startRecordingCloud();
    cleanups.push(() => cloud.close());
    const router = new ModelRouter({
      providers: [
        new OpenAiAdapter({
          baseUrl: "https://api.openai.com/v1",
          apiKey: OPENAI_KEY,
          fetchImpl: cloud.fetchImpl,
        }),
      ],
      home: "/home/tester",
      userName: "tester",
      // The user has agreed to the call; without a consent gate nothing leaves at all.
      modelCallGate: consentGivenGate(),
    });
    router.bindTask({ taskId: "summaries", provider: "openai", modelId: "gpt-4.1" });
    return { router, cloud };
  }

  const historyWithCall = (name: string, params: unknown, result: unknown): ChatHistoryItem[] => [
    { type: "user", text: "Check the order for me." },
    {
      type: "model",
      response: [{ type: "functionCall", name, params, result }, "Done."],
    },
    { type: "user", text: "Summarise that." },
  ];

  it("takes card numbers and passwords out of a tool call's arguments and result", async () => {
    const { router, cloud } = await dispatchingRouter();

    await router.dispatch({
      taskId: "summaries",
      messages: historyWithCall(
        TOOLS.webSearch,
        { query: "refund to card 4111 1111 1111 1111" },
        { note: "my password is hunter2-Blue", path: "/home/tester/notes/order.txt" },
      ),
      dataClassification: "public",
    });

    const bodies = cloud.modelRequests().map((r) => r.body);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain("4111 1111 1111 1111");
    expect(bodies[0]).not.toContain("hunter2-Blue");
    expect(bodies[0]).not.toContain("/home/tester");
  });

  it.each([...LOCAL_ONLY_RESULT_TOOLS])(
    "refuses to send a history holding what %s returned",
    async (tool) => {
      const { router, cloud } = await dispatchingRouter();

      await expect(
        router.dispatch({
          taskId: "summaries",
          messages: historyWithCall(tool, { query: "locker" }, "Private line: 4417."),
          dataClassification: "public",
        }),
      ).rejects.toThrow(/stays on this computer/i);

      expect(cloud.modelRequests()).toEqual([]);
    },
  );
});

async function waitFor(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

describe("cloud routing leaks: a one-off --model applies to exactly one turn", () => {
  it("sends only the override turn to the cloud, not a message queued behind it", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolveHeld) => {
      release = resolveHeld;
    });
    const { daemon, cloud, localPrompts } = await startCloudDaemon({
      bindDefaultToOpenAi: false,
      responder: async (req) => {
        if (/\/chat\/completions$/.test(req.path) && req.body.includes('"stream":true')) {
          await held;
        }
        return null;
      },
    });
    const brain = daemon.getBrain();
    if (!brain) throw new Error("no brain");
    expect(daemon.getEffectiveInferenceLocality().leavesMachine).toBe(false);

    const overrideTurn = daemon.sendChat({
      taskId: "default",
      text: "First, via the one-off cloud model.",
      modelOverride: "openai:gpt-4.1",
      cloudConsent: true,
    });
    await waitFor(() => cloud.modelRequests().length > 0, "the override turn to reach the cloud");
    // Typed in the window while the override turn is still being answered.
    brain.send("Second, typed meanwhile: my bank PIN is 9921.");
    release();
    await overrideTurn;
    await brain.whenIdle();

    expect(bodiesContaining(cloud, "First, via the one-off cloud model.").length).toBeGreaterThan(
      0,
    );
    expect(bodiesContaining(cloud, "typed meanwhile")).toEqual([]);
    expect(localPrompts.some((p) => p.includes("typed meanwhile"))).toBe(true);
    expect(daemon.getEngine()?.getModelRouter()?.getDirectBinding("default")).toBeUndefined();
  });

  it("does not turn a one-off consent into consent for the rest of the session", async () => {
    const { daemon, cloud } = await startCloudDaemon({ bindDefaultToOpenAi: false });

    await daemon.sendChat({
      taskId: "default",
      text: "Once, with consent.",
      modelOverride: "openai:gpt-4.1",
      cloudConsent: true,
    });
    const afterFirst = cloud.modelRequests().length;
    expect(afterFirst).toBeGreaterThan(0);
    expect(daemon.getOffMachineConsentState("default", "openai:gpt-4.1").consented).toBe(false);

    await expect(
      daemon.sendChat({
        taskId: "default",
        text: "Again, without consent.",
        modelOverride: "openai:gpt-4.1",
      }),
    ).rejects.toThrow(/consent required/i);
    expect(cloud.modelRequests()).toHaveLength(afterFirst);
    expect(bodiesContaining(cloud, "without consent")).toEqual([]);
  });
});

describe("cloud routing leaks: the default task can be unbound", () => {
  it("sends nothing more to the cloud once the default binding is removed over RPC", async () => {
    const { daemon, cloud, localPrompts, rpc } = await startCloudDaemon();
    // Control: while bound, the default task does go to the cloud.
    await daemon.sendChat({ taskId: "default", text: "Before unbinding.", cloudConsent: true });
    const whileBound = cloud.modelRequests().length;
    expect(whileBound).toBeGreaterThan(0);

    expect(await rpc("model.unbindTask", { taskId: "default" })).toEqual({ removed: true });
    // A client that remembered consent for the old target still sends cloudConsent.
    await daemon.sendChat({
      taskId: "default",
      text: "After unbinding: my PIN is 5512.",
      cloudConsent: true,
    });

    expect(cloud.modelRequests()).toHaveLength(whileBound);
    expect(bodiesContaining(cloud, "5512")).toEqual([]);
    expect(localPrompts.some((prompt) => prompt.includes("After unbinding"))).toBe(true);
    expect(daemon.getModelRouter()?.getDirectBinding("default")).toBeUndefined();
    expect(daemon.getConfigStore().value.routing.bindings["default"]).toBeUndefined();
  });

  it("drops a binding taken out of the config when the config is synced", async () => {
    const { daemon, cloud, localPrompts } = await startCloudDaemon();
    const store = daemon.getConfigStore();
    await store.update({ routing: { ...store.value.routing, bindings: {} } });
    daemon.syncRoutingAndOfflineFromConfig();

    await daemon.sendChat({
      taskId: "default",
      text: "Settings say local now: my PIN is 5512.",
      cloudConsent: true,
    });

    expect(cloud.modelRequests()).toEqual([]);
    expect(localPrompts.some((prompt) => prompt.includes("Settings say local now"))).toBe(true);
    expect(daemon.getEffectiveInferenceLocality("default").leavesMachine).toBe(false);
  });
});

describe("cloud routing leaks: private paths, apps and banking titles keep a turn local", () => {
  it.each([
    ["a $HOME path", "Please summarise $HOME/.ssh/id_rsa for me."],
    ["a ${HOME} path", 'Please summarise "${HOME}/.gnupg/secring.gpg" for me.'],
    ["a glob over ~/.ssh", "Please summarise everything in ~/.ss?/id_* for me."],
    ["a glob over credentials", "Please tar up ~/.*/credentials for me."],
    ["Keychain Access", "Open Keychain Access and tell me my wifi password."],
    ["Apple Passwords", "What is com.apple.Passwords showing right now?"],
    ["Keeper", "Read what Keeper Password Manager has for my bank."],
    [
      "a banking window title",
      "[screen] Chase Online Banking - Mozilla Firefox: what is my balance?",
    ],
    ["another banking title", "Summarise the window 'Wells Fargo Online Banking – Accounts'."],
  ])("answers a prompt naming %s on the local model only", async (_what, text) => {
    const { daemon, cloud, localPrompts } = await startCloudDaemon();

    await daemon.sendChat({ taskId: "default", text, cloudConsent: true });

    expect(cloud.modelRequests()).toEqual([]);
    expect(localPrompts.some((prompt) => prompt.includes(text.slice(0, 20)))).toBe(true);
  });

  it("still sends an ordinary prompt to the bound cloud model (control)", async () => {
    const { daemon, cloud } = await startCloudDaemon();

    await daemon.sendChat({
      taskId: "default",
      text: "Plan a picnic by the river bank for the zookeeper team.",
      cloudConsent: true,
    });

    expect(cloud.modelRequests().length).toBeGreaterThan(0);
  });
});

describe("cloud routing leaks: personal numbers and secrets are scrubbed before the cloud", () => {
  const secrets = {
    card: "4111 1111 1111 1111",
    cardDashed: "5500-0000-0000-0004",
    ssn: "123-45-6789",
    ssnLabelled: "078051120",
    iban: "GB82 WEST 1234 5698 7654 32",
    ibanCompact: "DE89370400440532013000",
    jwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    password: "hunter2-Blue",
    passphrase: "correct horse battery staple",
    pin: "4821",
  };

  it("keeps card numbers, SSNs, IBANs, JWTs, passwords and PINs out of the prompt", async () => {
    const { daemon, cloud } = await startCloudDaemon();
    const text = [
      `Help me fill this form. Card ${secrets.card}, backup card ${secrets.cardDashed}.`,
      `SSN ${secrets.ssn}; my social security number is ${secrets.ssnLabelled}.`,
      `IBAN ${secrets.iban} and ${secrets.ibanCompact}.`,
      `Session token ${secrets.jwt}.`,
      `My password is ${secrets.password}. The vault passphrase is "${secrets.passphrase}".`,
      `And my pin is ${secrets.pin}.`,
    ].join(" ");

    await daemon.sendChat({ taskId: "default", text, cloudConsent: true });

    const sent = cloud.modelRequests();
    expect(sent.length).toBeGreaterThan(0);
    // Control: the prompt itself did go.
    expect(bodiesContaining(cloud, "Help me fill this form")).not.toEqual([]);
    for (const [kind, value] of Object.entries(secrets)) {
      expect(bodiesContaining(cloud, value), kind).toEqual([]);
    }
  });

  it("leaves numbers alone that are not cards, SSNs or IBANs", async () => {
    const { daemon, cloud } = await startCloudDaemon();
    const text =
      "Order 1234567812345678 shipped; call 555-12-3456 ext 9; ref GB00 WEST 1234 5698 7654 32; pin the tab.";

    await daemon.sendChat({ taskId: "default", text, cloudConsent: true });

    expect(bodiesContaining(cloud, "1234567812345678")).not.toEqual([]);
    expect(bodiesContaining(cloud, "GB00 WEST 1234 5698 7654 32")).not.toEqual([]);
    expect(bodiesContaining(cloud, "pin the tab")).not.toEqual([]);
  });
});

function auditEntries(daemon: AstraDaemon, kind: CostAuditKind): CostAuditEntry[] {
  return daemon.getBrain()?.getSafetyServices().costAudit?.query({ kind }) ?? [];
}

describe("cloud routing leaks: hybrid.run follows the task's binding, consent, badge and audit", () => {
  it("stays local for a task bound to the local model, though a cloud provider is enabled", async () => {
    const { cloud, rpc } = await startCloudDaemon({ bindDefaultToOpenAi: false });

    await rpc("hybrid.run", { taskId: "default", query: "Plan my week from my notes." });

    expect(cloud.modelRequests()).toEqual([]);
  });

  it("asks for consent before a bound cloud model, and records the blocked attempt", async () => {
    const { daemon, cloud, rpc } = await startCloudDaemon();

    await expect(
      rpc("hybrid.run", { taskId: "default", query: "Plan my week from my notes." }),
    ).rejects.toThrow(/consent required/i);

    expect(cloud.modelRequests()).toEqual([]);
    const blocked = auditEntries(daemon, "model_call_blocked");
    expect(blocked.map((entry) => `${entry.provider}:${entry.modelId}`)).toEqual([
      "openai:gpt-4.1",
    ]);
    expect(blocked[0]?.disclosedDataKinds).toEqual([]);
    // A call not made is counted as blocked, not as a call to the provider.
    const summary = daemon.getBrain()?.getSafetyServices().costAudit?.summarize();
    expect(summary?.blockedCount).toBe(1);
    expect(summary?.byProvider["openai"]).toBeUndefined();
  });

  it("shows the off-machine badge while the call is out and records it in the audit", async () => {
    const seenDuringCall: boolean[] = [];
    let daemonRef: AstraDaemon | null = null;
    const { daemon, cloud, rpc } = await startCloudDaemon({
      bindDefaultToOpenAi: false,
      responder: (req) => {
        if (/\/chat\/completions$/.test(req.path) && daemonRef) {
          seenDuringCall.push(daemonRef.getEffectiveInferenceLocality().leavesMachine);
        }
        return null;
      },
    });
    daemonRef = daemon;
    await rpc("model.bindTask", { taskId: "research", provider: "openai", modelId: "gpt-4.1" });
    expect(daemon.getEffectiveInferenceLocality().leavesMachine).toBe(false);

    const result = (await rpc("hybrid.run", {
      taskId: "research",
      query: "Compare two public sorting algorithms.",
      cloudConsent: true,
      cloudConsentTarget: OPENAI_TARGET,
    })) as { usedCloud: boolean };

    expect(result.usedCloud).toBe(true);
    expect(cloud.modelRequests().length).toBeGreaterThan(0);
    expect(seenDuringCall).toEqual([true]);
    expect(daemon.getEffectiveInferenceLocality().leavesMachine).toBe(false);
    const calls = auditEntries(daemon, "model_call").filter((entry) => entry.provider === "openai");
    expect(calls.map((entry) => entry.taskId)).toEqual(["research"]);
  });

  it("records a hybrid run that policy kept local as a blocked attempt", async () => {
    const { daemon, cloud, rpc } = await startCloudDaemon();

    const result = (await rpc("hybrid.run", {
      taskId: "default",
      query: "Summarise $HOME/.ssh/id_rsa",
      cloudConsent: true,
      cloudConsentTarget: OPENAI_TARGET,
    })) as { usedCloud: boolean };

    expect(result.usedCloud).toBe(false);
    expect(cloud.modelRequests()).toEqual([]);
    expect(auditEntries(daemon, "model_call_blocked").map((entry) => entry.provider)).toEqual([
      "openai",
    ]);
  });

  it("refuses a hybrid.run whose consent names OpenAI once the task is bound to Anthropic", async () => {
    const { daemon, cloud, rpc } = await boundToOpenAiWithAnthropic();
    await rpc("model.bindTask", {
      taskId: "default",
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    });

    await expect(
      rpc("hybrid.run", {
        taskId: "default",
        query: "Plan the gym trip for me.",
        cloudConsent: true,
        cloudConsentTarget: OPENAI_TARGET,
      }),
    ).rejects.toThrow(/consent required/i);

    expect(cloud.modelRequests()).toEqual([]);
    expect(bodiesContaining(cloud, "Plan the gym trip")).toEqual([]);
    const blocked = auditEntries(daemon, "model_call_blocked");
    expect(blocked.map((entry) => `${entry.provider}:${entry.modelId}`)).toEqual([
      "anthropic:claude-sonnet-4-5",
    ]);
    expect(blocked[0]?.disclosedDataKinds).toEqual([]);
  });

  it("refuses a hybrid.run rebound while it ran, though its consent names the new model", async () => {
    const { daemon, cloud, rpc } = await boundToOpenAiWithAnthropic();
    // The run is aimed at OpenAI when it starts; the task is moved to Anthropic while the
    // local model is still screening the request, before anything is sent.
    const policy = daemon.getDataRoutingPolicy();
    if (!policy) throw new Error("no data routing policy");
    const evaluate = policy.evaluateAsync.bind(policy);
    let rebound = false;
    policy.evaluateAsync = async (input) => {
      if (!rebound) {
        rebound = true;
        await rpc("model.bindTask", {
          taskId: "default",
          provider: "anthropic",
          modelId: "claude-sonnet-4-5",
        });
      }
      return evaluate(input);
    };

    await expect(
      rpc("hybrid.run", {
        taskId: "default",
        query: "Plan the gym trip for me.",
        cloudConsent: true,
        cloudConsentTarget: ANTHROPIC_TARGET,
      }),
    ).rejects.toThrow(/consent required/i);

    expect(rebound).toBe(true);
    expect(cloud.modelRequests()).toEqual([]);
    expect(auditEntries(daemon, "model_call_blocked").map((entry) => entry.provider)).toEqual([
      "openai",
    ]);
  });

  it("refuses a hybrid.run whose consent names no model, and records the attempt", async () => {
    const { daemon, cloud, rpc } = await startCloudDaemon();

    await expect(
      rpc("hybrid.run", {
        taskId: "default",
        query: "Plan my week from my notes.",
        cloudConsent: true,
      }),
    ).rejects.toThrow(/names no model/);

    expect(cloud.modelRequests()).toEqual([]);
    expect(auditEntries(daemon, "model_call_blocked").map((entry) => entry.provider)).toEqual([
      "openai",
    ]);
  });

  it("still sends a hybrid.run whose consent names the model it is bound to (control)", async () => {
    const { daemon, cloud, rpc } = await boundToOpenAiWithAnthropic();

    const result = (await rpc("hybrid.run", {
      taskId: "default",
      query: "Plan the gym trip for me.",
      cloudConsent: true,
      cloudConsentTarget: OPENAI_TARGET,
    })) as { usedCloud: boolean };

    expect(result.usedCloud).toBe(true);
    expect(bodiesContaining(cloud, "Plan the gym trip").length).toBeGreaterThan(0);
    expect(anthropicRequests(cloud)).toEqual([]);
    expect(auditEntries(daemon, "model_call_blocked")).toEqual([]);
  });

  it("sends a hybrid.run rebound to Anthropic once its consent names Anthropic (control)", async () => {
    const { cloud, rpc } = await boundToOpenAiWithAnthropic();
    await rpc("model.bindTask", {
      taskId: "default",
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    });
    // The target the desktop and the CLI show for the task, as the daemon reports it.
    const shown = (await rpc("routing.getSessionConsent", { taskId: "default" })) as {
      activeTarget: { provider: string; scope: string; host: string | null };
    };
    expect(offMachineConsentKey(shown.activeTarget)).toBe(ANTHROPIC_TARGET);

    const result = (await rpc("hybrid.run", {
      taskId: "default",
      query: "Plan the gym trip for me.",
      cloudConsent: true,
      cloudConsentTarget: ANTHROPIC_TARGET,
    })) as { usedCloud: boolean; provider: string };

    expect(result).toMatchObject({ usedCloud: true, provider: "anthropic" });
    expect(anthropicRequests(cloud).length).toBeGreaterThan(0);
    expect(bodiesContaining(cloud, "Plan the gym trip").length).toBeGreaterThan(0);
  });

  it("lets Allow for session for the bound model cover a hybrid.run (control)", async () => {
    const { daemon, cloud, rpc } = await startCloudDaemon();
    daemon.grantOffMachineSessionConsent(OPENAI_TARGET);

    const result = (await rpc("hybrid.run", {
      taskId: "default",
      query: "Plan my week from my notes.",
    })) as { usedCloud: boolean };

    expect(result.usedCloud).toBe(true);
    expect(bodiesContaining(cloud, "Plan my week").length).toBeGreaterThan(0);
  });

  it("keeps Allow for session for OpenAI off a hybrid.run bound to Anthropic", async () => {
    const { daemon, cloud, rpc } = await boundToOpenAiWithAnthropic();
    await rpc("model.bindTask", {
      taskId: "research",
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    });
    daemon.grantOffMachineSessionConsent(OPENAI_TARGET);

    await expect(
      rpc("hybrid.run", { taskId: "research", query: "Plan the gym trip for me." }),
    ).rejects.toThrow(/consent required/i);

    expect(cloud.modelRequests()).toEqual([]);
    expect(auditEntries(daemon, "model_call_blocked").map((entry) => entry.provider)).toEqual([
      "anthropic",
    ]);
    // Still allowed for OpenAI: the run was refused for Anthropic, not for a lost consent.
    expect(daemon.getOffMachineConsentState().consentedTargets).toEqual([OPENAI_TARGET]);
  });
});

describe("cloud routing leaks: hybrid.run scrubs secrets from the query it sends", () => {
  it("sends the hybrid task with its password, card number and API key hidden", async () => {
    const { cloud, rpc } = await startCloudDaemon();
    const secrets = {
      password: "hunter2-Blue",
      card: "4111 1111 1111 1111",
      apiKey: "sk-live-0123456789abcdefABCDEF",
    };
    const query = [
      "Draft a checklist for renewing my streaming plan.",
      `My password is ${secrets.password}, my card is ${secrets.card}`,
      `and the billing API key is ${secrets.apiKey}.`,
    ].join(" ");

    const result = (await rpc("hybrid.run", {
      taskId: "default",
      query,
      cloudConsent: true,
      cloudConsentTarget: OPENAI_TARGET,
    })) as { usedCloud: boolean };

    // Control: the run did go to the cloud model, carrying the task itself.
    expect(result.usedCloud).toBe(true);
    const sent = cloud.modelRequests().map((r) => r.body);
    expect(sent.some((body) => body.includes("renewing my streaming plan"))).toBe(true);
    expect(sent.some((body) => body.includes("[card-number]"))).toBe(true);
    expect(sent.some((body) => body.includes("[hidden]"))).toBe(true);
    for (const [kind, value] of Object.entries(secrets)) {
      expect(bodiesContaining(cloud, value), kind).toEqual([]);
    }
  });
});

describe("cloud routing leaks: what notifications said is never uploaded later", () => {
  const DOOR_CODE = "4471";

  /** Desktop notifications as she would read them, with one message from Alice. */
  function oneNotification(): NoticeWatch {
    const notice: Notice = {
      app: "Signal",
      summary: "Alice",
      body: `the door code is ${DOOR_CODE}, see you at 5`,
      at: new Date().toISOString(),
      notRead: false,
      replaces: 0,
    };
    const watch: Pick<NoticeWatch, "running" | "listeningSince" | "trouble" | "recent"> = {
      running: true,
      listeningSince: new Date(),
      trouble: null,
      recent: () => [notice],
    };
    return watch as NoticeWatch;
  }

  /** A daemon on the local model whose stand-in reads the notifications through the real tool. */
  async function sessionThatReadNotifications(): Promise<CloudDaemon & { toolResults: string[] }> {
    const watch = oneNotification();
    const started = await startCloudDaemon({
      bindDefaultToOpenAi: false,
      brainOverrides: { notices: () => watch },
    });
    const store = started.daemon.getConfigStore();
    await store.update({ notices: { ...store.value.notices, read: true } });
    const toolResults: string[] = [];
    const script = (text: string): ScriptedLocalTurn =>
      /who messaged/i.test(text)
        ? {
            calls: [{ name: TOOLS.notifications, params: { app: "", count: 0 } }],
            reply: () => `[[neutral]] Alice says the door code is ${DOOR_CODE}.`,
          }
        : { reply: () => "[[neutral]] Answered here, on this computer." };
    const engine = started.daemon.getEngine() as unknown as {
      nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
      getHistory: () => ChatHistoryItem[];
      setHistory: (items: ChatHistoryItem[]) => void;
    };
    // One stand-in plays the loaded local model, and the engine reads the conversation back
    // from it and writes it to it, as it does with llama.cpp's session.
    const local = new ScriptedLocalSession("", script, toolResults);
    const setHistory = engine.setHistory.bind(engine);
    engine.nativeLocalSession = () => Promise.resolve(local);
    engine.getHistory = () => local.getChatHistory().filter((item) => item.type !== "system");
    engine.setHistory = (items) => {
      local.setChatHistory(items.filter((item) => item.type !== "system"));
      setHistory(items);
    };
    await started.daemon.sendChat({ taskId: "default", text: "Who messaged me?" });
    // Control: the notification really was read, through the real tool (its text summarised
    // on this machine first), and her reply repeated the code.
    expect(toolResults.some((result) => result.includes("source=notice"))).toBe(true);
    expect(started.localSideQuestions.some((text) => text.includes(DOOR_CODE))).toBe(true);
    expect(started.cloud.modelRequests()).toEqual([]);
    // What she holds of that turn no longer has the code in it.
    expect(JSON.stringify(engine.getHistory())).not.toContain(DOOR_CODE);
    return { ...started, toolResults };
  }

  /**
   * Stops a daemon once its conversation is on disk, for a test that reads its folder next: a
   * restart on it, a backup of it, a restore over it. `stop()` waits at most 5 s for her to close
   * and then returns, and each reply queues a save of the conversation: on a loaded runner those
   * saves can still be landing then, and the folder holds an older conversation. `hold()` waits
   * for them, as a profile restore does before it stops her.
   */
  async function stopOnceSaved(daemon: AstraDaemon): Promise<void> {
    await daemon.getBrain()?.hold();
    await daemon.stop();
  }

  it("leaves what notifications said out of a hybrid run sent to a cloud model", async () => {
    const { cloud, rpc } = await sessionThatReadNotifications();
    await rpc("model.bindTask", { taskId: "research", provider: "openai", modelId: "gpt-4.1" });

    const result = (await rpc("hybrid.run", {
      taskId: "research",
      query: "Compare two public sorting algorithms.",
      cloudConsent: true,
      cloudConsentTarget: OPENAI_TARGET,
    })) as { usedCloud: boolean };

    expect(result.usedCloud).toBe(true);
    expect(bodiesContaining(cloud, "public sorting algorithms")).not.toEqual([]);
    expect(bodiesContaining(cloud, DOOR_CODE)).toEqual([]);
  });

  it("keeps what notifications said out of a later chat turn bound to a cloud model, history allowed", async () => {
    const { daemon, cloud, rpc } = await sessionThatReadNotifications();
    await rpc("model.bindTask", { taskId: "default", provider: "openai", modelId: "gpt-4.1" });
    daemon.grantOffMachineSessionConsent(OPENAI_TARGET);

    const reply = (await rpc("chat.send", {
      taskId: "default",
      text: "What should I answer her?",
      cloudConsent: true,
      allowHistoryTransfer: true,
    })) as { ok: boolean };

    expect(reply.ok).toBe(true);
    expect(cloud.modelRequests()).toEqual([]);
    expect(bodiesContaining(cloud, DOOR_CODE)).toEqual([]);
    expect(auditEntries(daemon, "model_call_blocked").map((entry) => entry.provider)).toEqual([
      "openai",
    ]);
  });

  it("keeps that conversation on this machine after a restart, until a new one starts", async () => {
    const first = await sessionThatReadNotifications();
    await stopOnceSaved(first.daemon);

    // The next launch picks the same conversation up, its task now bound to a cloud model.
    const { daemon, cloud, rpc } = await startCloudDaemon({ dataDir: first.dir });
    daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    const reply = (await rpc("chat.send", {
      taskId: "default",
      text: "What should I answer her?",
      cloudConsent: true,
    })) as { ok: boolean };

    expect(reply.ok).toBe(true);
    expect(cloud.modelRequests()).toEqual([]);
    expect(auditEntries(daemon, "model_call_blocked").map((entry) => entry.provider)).toEqual([
      "openai",
    ]);

    // Control: a new conversation goes to the bound cloud model again.
    await rpc("chat.new", {});
    await rpc("chat.send", { taskId: "default", text: "Plan a picnic.", cloudConsent: true });
    expect(bodiesContaining(cloud, "Plan a picnic.")).not.toEqual([]);
  });

  it("does not bring the old conversation back for a message sent while a new one is starting", async () => {
    const first = await sessionThatReadNotifications();
    await stopOnceSaved(first.daemon);

    const { daemon, cloud, rpc } = await startCloudDaemon({ dataDir: first.dir });
    daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    // Hold the new conversation while it lets go of the model, before it saves itself empty.
    const engine = daemon.getEngine() as unknown as { unload: () => Promise<void> };
    const unload = engine.unload.bind(engine);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    engine.unload = async () => {
      await held;
      await unload();
    };
    const starting = daemon.getBrain()?.newConversation();
    try {
      const reply = (await rpc("chat.send", {
        taskId: "default",
        text: "Plan a picnic.",
        cloudConsent: true,
      })) as { ok: boolean };
      expect(reply.ok).toBe(true);
    } finally {
      release();
      await starting;
    }

    // The message belongs to the new conversation: the old one, which read the notifications,
    // is not read back in, so neither its text nor its lock comes with it.
    expect(bodiesContaining(cloud, "Plan a picnic.")).not.toEqual([]);
    expect(bodiesContaining(cloud, "Who messaged me?")).toEqual([]);
    expect(JSON.stringify(daemon.getEngine()?.getHistory())).not.toContain("Who messaged me?");
  });

  it("drops a take-back's read of the old conversation when a new one starts meanwhile", async () => {
    const first = await sessionThatReadNotifications();
    await stopOnceSaved(first.daemon);

    const { daemon, cloud, rpc } = await startCloudDaemon({ dataDir: first.dir });
    daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    const brain = daemon.getBrain() as unknown as {
      loadHistory: () => Promise<unknown>;
      forgetLastTurn: () => Promise<{ removed: boolean }>;
      newConversation: () => Promise<void>;
    };
    // "Take back" right after the launch reads the saved conversation; hold that read until a
    // new conversation has started.
    const read = brain.loadHistory.bind(brain);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reading!: () => void;
    const begun = new Promise<void>((resolve) => {
      reading = resolve;
    });
    brain.loadHistory = async () => {
      const items = await read();
      reading();
      await held;
      return items;
    };
    const takingBack = brain.forgetLastTurn();
    await begun;
    await brain.newConversation();
    release();

    expect((await takingBack).removed).toBe(false);
    expect(daemon.getEngine()?.getHistory()).toEqual([]);
    await rpc("chat.send", { taskId: "default", text: "Plan a picnic.", cloudConsent: true });
    expect(bodiesContaining(cloud, "Plan a picnic.")).not.toEqual([]);
  });

  it("keeps it on this machine after a restart when the exchange that read it is no longer in the saved conversation", async () => {
    const first = await sessionThatReadNotifications();
    // Later talk pushes the exchange that read notifications out of what is saved for the next
    // launch (its latest 60 items), as folding old exchanges into a summary also does.
    for (let i = 0; i < 35; i += 1) {
      await first.daemon.sendChat({ taskId: "default", text: `Small talk number ${i}.` });
    }
    expect(JSON.stringify(first.daemon.getEngine()?.getHistory())).toContain(
      "Small talk number 34",
    );
    await stopOnceSaved(first.daemon);

    const { daemon, cloud, rpc } = await startCloudDaemon({ dataDir: first.dir });
    daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    const reply = (await rpc("chat.send", {
      taskId: "default",
      text: "What should I answer her?",
      cloudConsent: true,
    })) as { ok: boolean };

    expect(reply.ok).toBe(true);
    expect(cloud.modelRequests()).toEqual([]);
    expect(auditEntries(daemon, "model_call_blocked").map((entry) => entry.provider)).toEqual([
      "openai",
    ]);

    // A new conversation lifts it, and the next launch does not bring it back.
    await rpc("chat.new");
    await stopOnceSaved(daemon);
    const after = await startCloudDaemon({ dataDir: first.dir });
    after.daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    await after.rpc("chat.send", { taskId: "default", text: "Hello again.", cloudConsent: true });
    expect(after.cloud.modelRequests()).not.toEqual([]);
  }, 60_000);

  it("keeps it on this machine after a restart when its only exchange is taken back", async () => {
    const first = await sessionThatReadNotifications();
    await stopOnceSaved(first.daemon);

    const { daemon, cloud, rpc } = await startCloudDaemon({ dataDir: first.dir });
    daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    // "Take back" removes the one exchange there was, leaving the conversation empty. That
    // is not a new conversation: only starting one lifts the lock.
    const undone = await daemon.getBrain()?.forgetLastTurn();
    expect(undone?.removed).toBe(true);
    expect(daemon.getEngine()?.getHistory()).toEqual([]);

    const reply = (await rpc("chat.send", {
      taskId: "default",
      text: "What should I answer her?",
      cloudConsent: true,
    })) as { ok: boolean };

    expect(reply.ok).toBe(true);
    expect(cloud.modelRequests()).toEqual([]);
    expect(auditEntries(daemon, "model_call_blocked").map((entry) => entry.provider)).toEqual([
      "openai",
    ]);
  });

  it("keeps it on this machine when that conversation comes back in a restored backup, from the first message after the restore", async () => {
    const first = await sessionThatReadNotifications();
    // As above: the exchange that read the notifications is no longer in what is saved, so
    // only the mark saved with the conversation says it must stay here.
    for (let i = 0; i < 35; i += 1) {
      await first.daemon.sendChat({ taskId: "default", text: `Small talk number ${i}.` });
    }
    const backupDir = await mkdtemp(join(tmpdir(), "astra-cloud-leaks-backup-"));
    cleanups.push(() => rm(backupDir, { recursive: true, force: true }));
    const archive = join(backupDir, "profile.anprof");
    const backupPassphrase = "a made-up passphrase for this test backup";
    const sourceStore = first.daemon.getEncryptedStore();
    if (!sourceStore) throw new Error("The first daemon has no encrypted store.");
    // Stopped first, once every save its replies queued has landed, so the backup holds the
    // conversation as it ended.
    await stopOnceSaved(first.daemon);
    await exportProfileBackup(first.dir, archive, {
      passphrase: backupPassphrase,
      encryptedStore: sourceStore,
    });

    // Another profile, whose own conversation was free to go to the bound cloud model.
    const other = await startCloudDaemon();
    other.daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    await other.rpc("chat.send", { taskId: "default", text: "Plan a picnic.", cloudConsent: true });
    expect(bodiesContaining(other.cloud, "Plan a picnic.")).not.toEqual([]);
    const targetStore = other.daemon.getEncryptedStore();
    if (!targetStore) throw new Error("The second daemon has no encrypted store.");
    await stopOnceSaved(other.daemon);

    // The backup is restored over it, and the app starts again on the restored profile.
    await importProfileBackup(archive, other.dir, {
      passphrase: backupPassphrase,
      targetEncryptedStore: targetStore,
    });
    const { daemon, cloud, rpc } = await startCloudDaemon({ dataDir: other.dir });
    daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    const reply = (await rpc("chat.send", {
      taskId: "default",
      text: "What should I answer her?",
      cloudConsent: true,
    })) as { ok: boolean };

    expect(reply.ok).toBe(true);
    // Control: it is the restored conversation she answered in.
    expect(JSON.stringify(daemon.getEngine()?.getHistory())).toContain("Small talk number 34");
    expect(cloud.modelRequests()).toEqual([]);
    expect(auditEntries(daemon, "model_call_blocked").map((entry) => entry.provider)).toEqual([
      "openai",
    ]);

    // Control: a new conversation goes to the bound cloud model again.
    await rpc("chat.new", {});
    await rpc("chat.send", { taskId: "default", text: "Plan a hike.", cloudConsent: true });
    expect(bodiesContaining(cloud, "Plan a hike.")).not.toEqual([]);
  }, 60_000);
});

describe("cloud routing leaks: hybrid.run keeps saved memories off a cloud model", () => {
  /** A daemon whose recall can find a saved note without the meaning model (not in tests). */
  async function daemonWithNote(): Promise<CloudDaemon> {
    const started = await startCloudDaemon();
    const memory = started.daemon.getMemoryStore();
    const recall = started.daemon.getRecall();
    if (!memory || !recall) throw new Error("no memory store or recall");
    await memory.save({
      kind: "fact",
      text: "Captain's sister Mara moved to Lisbon in March.",
      source: "explicit",
      reason: "test",
    });
    const relevant = recall.relevant.bind(recall);
    recall.relevant = (query, options) =>
      relevant(query, { ...options, allowLexicalFallback: true });
    return started;
  }

  it("answers from saved memories locally and sends nothing to the bound cloud model", async () => {
    const { daemon, cloud, rpc, localSideQuestions } = await daemonWithNote();

    const result = (await rpc("hybrid.run", {
      taskId: "default",
      query: "Where did my sister Mara move?",
      useRecall: true,
      cloudConsent: true,
      cloudConsentTarget: OPENAI_TARGET,
    })) as { usedCloud: boolean };

    expect(bodiesContaining(cloud, "Lisbon")).toEqual([]);
    expect(cloud.modelRequests()).toEqual([]);
    expect(result.usedCloud).toBe(false);
    // The note was still used: the local model was given it.
    expect(localSideQuestions.some((text) => text.includes("Lisbon"))).toBe(true);
    const blocked = auditEntries(daemon, "model_call_blocked");
    expect(blocked.map((entry) => entry.provider)).toEqual(["openai"]);
    expect(blocked[0]?.seenSummary).toMatch(/saved memories/i);
  });

  it("still sends a run that recalled nothing to the bound cloud model (control)", async () => {
    const { cloud, rpc } = await daemonWithNote();

    const result = (await rpc("hybrid.run", {
      taskId: "default",
      query: "Compare quicksort and mergesort.",
      useRecall: true,
      cloudConsent: true,
      cloudConsentTarget: OPENAI_TARGET,
    })) as { usedCloud: boolean };

    expect(result.usedCloud).toBe(true);
    expect(bodiesContaining(cloud, "Lisbon")).toEqual([]);
  });
});

describe("cloud routing leaks: the cost audit records off-machine attempts that did not finish", () => {
  it("records a chat turn that policy kept off the bound cloud model", async () => {
    const { daemon, cloud } = await startCloudDaemon();

    await daemon.sendChat({
      taskId: "default",
      text: "Please summarise $HOME/.ssh/id_rsa for me.",
      cloudConsent: true,
    });

    expect(cloud.modelRequests()).toEqual([]);
    const blocked = auditEntries(daemon, "model_call_blocked");
    expect(blocked.map((entry) => `${entry.provider}:${entry.modelId}`)).toEqual([
      "openai:gpt-4.1",
    ]);
    expect(blocked[0]?.disclosedDataKinds).toEqual([]);
    expect(blocked[0]?.seenSummary).toMatch(/blocked/i);
  });

  it("records a chat turn stopped while its prompt was out at the cloud model", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolveHeld) => {
      release = resolveHeld;
    });
    const { daemon, cloud } = await startCloudDaemon({
      responder: async (req) => {
        if (/\/chat\/completions$/.test(req.path) && req.body.includes('"stream":true')) {
          await held;
        }
        return null;
      },
    });
    const brain = daemon.getBrain();
    if (!brain) throw new Error("no brain");

    const turn = daemon.sendChat({
      taskId: "default",
      text: "Write me a long story.",
      cloudConsent: true,
    });
    await waitFor(() => cloud.modelRequests().length > 0, "the turn to reach the cloud");
    brain.interrupt();
    release();
    await turn.catch(() => undefined);
    await brain.whenIdle();

    expect(auditEntries(daemon, "model_call")).toEqual([]);
    const aborted = auditEntries(daemon, "model_call_aborted");
    expect(aborted.map((entry) => `${entry.provider}:${entry.modelId}`)).toEqual([
      "openai:gpt-4.1",
    ]);
    expect(aborted[0]?.disclosedDataKinds).toContain("prompt");
    expect(daemon.getBrain()?.getSafetyServices().costAudit?.summarize().abortedCount).toBe(1);
  });
});

describe("cloud routing leaks: a follow-through correction keeps the message's consent", () => {
  const FALSE_CLAIM = "[[happy]] Let me calculate that for you. 18% of 240 is 44.";
  const CORRECTION_MARK = "you called no tool";
  const QUESTION = "What is 18 percent of 240?";

  /** OpenAI answers the question with a sum it did not work out, then answers the correction. */
  function falseClaimThenFixed(onFirstReply?: () => void): CloudResponder {
    let answered = false;
    return (req) => {
      if (/\/messages$/.test(req.path)) {
        return jsonReply({
          content: [{ type: "text", text: "[[neutral]] Anthropic reply." }],
          usage: { input_tokens: 9, output_tokens: 3 },
        });
      }
      if (!/\/chat\/completions$/.test(req.path) || req.body.includes('"stream":false')) {
        return null;
      }
      if (req.body.includes(CORRECTION_MARK)) return openAiChatReply("[[neutral]] It is 43.2.");
      if (!answered) {
        answered = true;
        onFirstReply?.();
      }
      return openAiChatReply(FALSE_CLAIM);
    };
  }

  const correctionsTo = (cloud: RecordingCloud, host: string): readonly unknown[] =>
    cloud.modelRequests().filter((r) => r.host === host && r.body.includes(CORRECTION_MARK));

  it("sends the correction to the consented model without asking again", async () => {
    const { daemon, cloud } = await startCloudDaemon({ responder: falseClaimThenFixed() });

    await daemon.sendChat({ taskId: "default", text: QUESTION, cloudConsent: true });

    expect(correctionsTo(cloud, "api.openai.com")).toHaveLength(1);
    const calls = auditEntries(daemon, "model_call").sort((a, b) => a.seq - b.seq);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const call of calls) {
      expect(call.provider).toBe("openai");
      expect(call.seenSummary).toContain(`consent ${OPENAI_TARGET} (this message)`);
    }
    expect(auditEntries(daemon, "model_call_blocked")).toEqual([]);
  });

  it("does not let the message's consent cover a model the task was moved to meanwhile", async () => {
    let daemonRef: AstraDaemon | null = null;
    const { daemon, cloud } = await startCloudDaemon({
      responder: falseClaimThenFixed(() => {
        // While the reply is being written, the task is bound to Anthropic instead.
        daemonRef?.getModelRouter()?.bindTask({
          taskId: "default",
          provider: "anthropic",
          modelId: "claude-sonnet-4-5",
        });
      }),
    });
    daemonRef = daemon;
    const store = daemon.getConfigStore();
    await store.update({
      providers: {
        ...store.value.providers,
        anthropic: {
          enabled: true,
          baseUrl: "https://api.anthropic.com",
          model: "claude-sonnet-4-5",
          apiKey: "sk-ant-test-0123456789",
        },
      },
    });
    daemon.syncRoutingAndOfflineFromConfig();

    await expect(
      daemon.sendChat({ taskId: "default", text: QUESTION, cloudConsent: true }),
    ).rejects.toThrow(/consent required/i);

    expect(cloud.modelRequests().filter((r) => r.host === "api.anthropic.com")).toEqual([]);
    expect(correctionsTo(cloud, "api.openai.com")).toEqual([]);
    const blocked = auditEntries(daemon, "model_call_blocked");
    expect(blocked.map((entry) => entry.provider)).toEqual(["anthropic"]);
  });
});
