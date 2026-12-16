/**
 * "These two" (8A, R64): his marks A and B never reach a model off this PC. A model call that
 * leaves it gets one line saying they stay here, in the block's place. Once a call on this PC
 * carried them, nothing else of that turn leaves it: a cascade's step (R67) or a call one of her
 * tools makes (R68).
 *
 * Each test drives a real `AstraDaemon` whose OpenAI provider has its real address. The injected
 * fetch hands every request to a recording server on 127.0.0.1 (`helpers/recordingCloud.ts`), so
 * what is asserted is what would have left the machine. The local model is a recording stand-in,
 * so no test loads llama.cpp or touches a graphics card, and the marks are handed to the brain
 * as the wiring would: nothing reads his screen.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import type { CostAuditEntry, CostAuditKind } from "../src/core/costAudit.ts";
import { LocalEngine } from "../src/core/engine.ts";
import {
  OffMachineRefusedError,
  adapterCallTarget,
  type ModelCallGate,
} from "../src/core/modelCallGate.ts";
import {
  offMachineConsentKey,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
} from "../src/core/openaiBackend.ts";
import {
  MARKS_KEPT_OFF,
  markedPairBlock,
  marksStub,
  type MarkedTurn,
} from "../src/core/theseTwo/markedPrompt.ts";
import type { Mark } from "../src/core/theseTwo/types.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { startRecordingCloud, type RecordingCloud } from "./helpers/recordingCloud.ts";

const OPENAI_KEY = "sk-test-configured-for-api-openai-0123456789";

const OPENAI_TARGET = offMachineConsentKey({
  provider: "openai",
  scope: "remote-internet",
  host: "api.openai.com",
});

/** Text only his marks hold. */
const CANARY = "CanaryAmmoPool7f3a";
/** Text only a page one of her tools read holds. */
const PAGE = "PageCanaryQuince42";

function mark(label: "A" | "B", text: string): Mark {
  return {
    label,
    route: "atspi",
    source: "Konsole",
    text,
    takenAt: Date.UTC(2026, 11, 15, 16, 4, 33),
    windowRect: null,
    textRect: null,
    anchor: null,
    stale: null,
  };
}

const HELD: MarkedTurn = {
  block: markedPairBlock(
    [
      mark("A", `if (Ammo == 0) { UE_LOG(LogShooter, Warning, TEXT(${CANARY})); }`),
      mark("B", `LogShooter: Warning: ${CANARY}`),
    ],
    [{ tag: "for", text: `A and B share ${CANARY}` }],
  ),
  stub: marksStub(["A", "B"]),
  evidence: [{ tag: "for", text: `A and B share ${CANARY}` }],
  shown: [
    { label: "A", place: null },
    { label: "B", place: null },
  ],
};

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

/** What the local stand-in says to its `n`th prompt (from 1), and how many tools it called. */
type StandInAnswer = (text: string, n: number) => { say: string; calls?: number };

const STARTS: StandInAnswer = () => ({ say: "[[neutral]] Here is a start, Captain." });

/**
 * The local model's stand-in: it keeps what it was given, lets her tools run (`during`), and
 * replies as `answer` says. A reply with calls has that many calculator calls before its words,
 * as the model's turn keeps them: two make the cascade read the segment as many steps.
 */
class LocalStandIn implements ChatSessionLike {
  private history: ChatHistoryItem[];
  private readonly prompts: string[];
  private readonly during: () => Promise<void>;
  private readonly answer: StandInAnswer;
  constructor(
    prompts: string[],
    systemPrompt: string,
    during: () => Promise<void>,
    answer: StandInAnswer,
  ) {
    this.prompts = prompts;
    this.history = [{ type: "system", text: systemPrompt }];
    this.during = during;
    this.answer = answer;
  }
  getChatHistory(): ChatHistoryItem[] {
    return [...this.history];
  }
  setChatHistory(items: ChatHistoryItem[]): void {
    this.history = [...items];
  }
  async prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    this.prompts.push(text);
    await this.during();
    const { say: reply, calls = 0 } = this.answer(text, this.prompts.length);
    options?.onTextChunk?.(reply);
    const called = Array.from({ length: calls }, (_, i) => ({
      type: "functionCall" as const,
      name: "calculate",
      params: { expression: `${i + 1} + 1` },
      result: String(i + 2),
    }));
    this.history.push({ type: "user", text }, { type: "model", response: [...called, reply] });
    return reply;
  }
  decide(): Promise<{ claimed: { value: number } }> {
    return Promise.resolve({ claimed: { value: 0 } });
  }
  dispose(): void {
    // nothing held
  }
}

interface Rig {
  daemon: AstraDaemon;
  cloud: RecordingCloud;
  /** What the local stand-in was given. */
  localPrompts: string[];
  /** Whether his marks are held for the next turn. */
  held: { marks: boolean };
  /** What her tools do while the local model has the turn: nothing by default. */
  tools: { during: () => Promise<void> };
  /** What the local model answers: the same start each time by default. */
  model: { answer: StandInAnswer };
}

/** A daemon with OpenAI set up, bound to it or not, holding his two marks (or none). */
async function holdingMarks(options: { bindToOpenAi: boolean; marks?: boolean }): Promise<Rig> {
  const cloud = await startRecordingCloud();
  cleanups.push(() => cloud.close());
  const dir = await mkdtemp(join(tmpdir(), "astra-these-two-off-pc-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    fetchImpl: cloud.fetchImpl,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());

  const store = daemon.getConfigStore();
  await store.update({
    providers: {
      ...store.value.providers,
      openai: {
        enabled: true,
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
        apiKey: OPENAI_KEY,
      },
    },
    routing: {
      ...store.value.routing,
      bindings: options.bindToOpenAi
        ? { default: { provider: "openai" as const, modelId: "gpt-4.1" } }
        : {},
    },
  });
  daemon.syncRoutingAndOfflineFromConfig();

  const localPrompts: string[] = [];
  const tools = { during: (): Promise<void> => Promise.resolve() };
  const model = { answer: STARTS };
  const engine = daemon.getEngine() as unknown as {
    nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
    isDownloaded: () => Promise<boolean>;
    hasLocalModelSync: () => boolean;
  };
  engine.nativeLocalSession = (systemPrompt: string) =>
    Promise.resolve(
      new LocalStandIn(
        localPrompts,
        systemPrompt,
        () => tools.during(),
        (text, n) => model.answer(text, n),
      ),
    );
  // The stand-in is the local model, so it is "here": the router may keep a turn on it.
  engine.isDownloaded = () => Promise.resolve(true);
  engine.hasLocalModelSync = () => true;

  // His two marks, as the wiring hands them to his turn.
  const held = { marks: options.marks !== false };
  const wiring = daemon as unknown as {
    theseTwo: { marksForTurn: () => Promise<MarkedTurn | null> };
  };
  wiring.theseTwo.marksForTurn = () => Promise.resolve(held.marks ? HELD : null);
  return { daemon, cloud, localPrompts, held, tools, model };
}

/** The conversation as the engine keeps it after the turn. */
function keptOf(daemon: AstraDaemon): string {
  return JSON.stringify(daemon.getEngine()?.getHistory() ?? []);
}

/** The cost log's entries of one kind, in order. */
function audit(daemon: AstraDaemon, kind: CostAuditKind): CostAuditEntry[] {
  return (
    daemon
      .getBrain()
      ?.getSafetyServices()
      .costAudit?.query({ kind })
      .sort((a, b) => a.seq - b.seq) ?? []
  );
}

/** Each request to the cloud whose body holds `part`. */
function bodiesWith(cloud: RecordingCloud, part: string): string[] {
  return cloud
    .modelRequests()
    .filter((r) => r.body.includes(part))
    .map((r) => `${r.method} ${r.originalUrl}`);
}

describe("his marks never reach a model off this PC", () => {
  it("a turn bound to a cloud model sends it no marks, only the line that they stay here", async () => {
    const { daemon, cloud, localPrompts } = await holdingMarks({ bindToOpenAi: true });

    await daemon.sendChat({ taskId: "default", text: "Are these two linked?", cloudConsent: true });

    expect(cloud.escapes()).toEqual([]);
    expect(cloud.modelRequests().length).toBeGreaterThan(0);
    expect(bodiesWith(cloud, "marked_pair")).toEqual([]);
    expect(bodiesWith(cloud, CANARY)).toEqual([]);
    expect(bodiesWith(cloud, MARKS_KEPT_OFF).length).toBeGreaterThan(0);
    expect(localPrompts).toEqual([]);
    expect(keptOf(daemon)).toContain(HELD.stub);
    expect(keptOf(daemon)).not.toContain(MARKS_KEPT_OFF);
  });

  /** The same daemon on the model on this PC, whose turns escalate to OpenAI, consented. */
  async function escalating(marks: boolean): Promise<Rig> {
    const rig = await holdingMarks({ bindToOpenAi: false, marks });
    const router = rig.daemon.getModelRouter();
    if (!router) throw new Error("no model router");
    router.setCascadeConfig({ enabled: true }, { provider: "openai", modelId: "gpt-4.1" });
    rig.daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    return rig;
  }

  const PLAN = "Plan the fix for these two and then the test, step by step.";

  it("a cascade off this PC after the call here carried the marks is refused, and her answer stands", async () => {
    const { daemon, cloud, localPrompts } = await escalating(true);

    const answer = await daemon.sendChat({ taskId: "default", text: PLAN });

    // The model on this PC had them; nothing at all went to the cloud.
    expect(localPrompts[0]).toContain(HELD.block);
    expect(cloud.escapes()).toEqual([]);
    expect(cloud.requests()).toEqual([]);
    expect(answer.reply).toContain("Here is a start, Captain.");
    expect(keptOf(daemon)).not.toContain(CANARY);
  });

  it("the same cascade with no marks held still goes to the cloud (control)", async () => {
    const { daemon, cloud, localPrompts } = await escalating(false);

    await daemon.sendChat({ taskId: "default", text: PLAN });

    expect(localPrompts[0]).not.toContain("marked_pair");
    expect(bodiesWith(cloud, "Plan the fix").length).toBeGreaterThan(0);
  });

  /**
   * A call one of her tools makes to OpenAI while the model on this PC has the turn, built as
   * the quarantined reader's call through an adapter is: the daemon's one gate, asked with her
   * tool host's stop, then the adapter. Records whether it went.
   */
  function toolAsksTheCloud(rig: Rig, outcomes: string[]): void {
    rig.tools.during = async () => {
      const { daemon } = rig;
      const stop = (daemon.getBrain() as unknown as { abort: AbortController | null }).abort
        ?.signal;
      const adapter = daemon.getModelRouter()?.getProvider("openai");
      if (!adapter || !stop) throw new Error("no OpenAI adapter or no turn");
      const gate = (daemon as unknown as { modelCallGate: ModelCallGate }).modelCallGate;
      try {
        const permit = await gate.open({
          taskId: "default",
          purpose: "summary",
          target: adapterCallTarget(adapter, "gpt-4.1"),
          dataKinds: ["web"],
          signal: stop,
        });
        await adapter.complete({
          taskId: "default",
          modelId: "gpt-4.1",
          systemPrompt: "Summarise the page.",
          messages: [{ role: "user", content: `A page she read: ${PAGE}` }],
          dataClassification: "public",
        });
        permit.settle({ ok: true });
        outcomes.push("sent");
      } catch (error) {
        outcomes.push(error instanceof OffMachineRefusedError ? "refused" : String(error));
      }
    };
  }

  /** The daemon on the model on this PC, OpenAI allowed for the session, with marks or none. */
  async function toolsReachOut(marks: boolean): Promise<Rig & { outcomes: string[] }> {
    const rig = await holdingMarks({ bindToOpenAi: false, marks });
    rig.daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    const outcomes: string[] = [];
    toolAsksTheCloud(rig, outcomes);
    return { ...rig, outcomes };
  }

  it("a call her tools make to the cloud after the call here carried the marks is refused, and nothing is sent", async () => {
    const { daemon, cloud, localPrompts, outcomes } = await toolsReachOut(true);

    const answer = await daemon.sendChat({ taskId: "default", text: "Are these two linked?" });

    expect(localPrompts[0]).toContain(HELD.block);
    expect(outcomes).toEqual(["refused"]);
    expect(cloud.escapes()).toEqual([]);
    expect(cloud.requests()).toEqual([]);
    // Kept in the cost log as held back, as a refused consent is; nothing of the marks in it.
    expect(audit(daemon, "model_call_attempt")).toEqual([]);
    const blocked = audit(daemon, "model_call_blocked");
    expect(blocked.map((e) => `${e.provider}:${e.modelId}`)).toEqual(["openai:gpt-4.1"]);
    expect(blocked[0]?.seenSummary).toContain("summary: blocked, nothing sent");
    expect(blocked[0]?.seenSummary).toContain("this turn read his marks on this PC");
    expect(JSON.stringify(audit(daemon, "model_call_blocked"))).not.toContain(CANARY);
    expect(answer.reply).toContain("Here is a start, Captain.");
  });

  it("the same call from her tools on a turn without marks goes to the cloud (control)", async () => {
    const { daemon, cloud, outcomes } = await toolsReachOut(false);

    await daemon.sendChat({ taskId: "default", text: "Are these two linked?" });

    expect(outcomes).toEqual(["sent"]);
    expect(bodiesWith(cloud, PAGE)).toHaveLength(1);
    expect(audit(daemon, "model_call_blocked")).toEqual([]);
  });

  it("the next turn, without marks, lets her tools' call to the cloud go", async () => {
    const { daemon, cloud, held, outcomes } = await toolsReachOut(true);

    await daemon.sendChat({ taskId: "default", text: "Are these two linked?" });
    held.marks = false;
    await daemon.sendChat({ taskId: "default", text: "And what about now?" });

    expect(outcomes).toEqual(["refused", "sent"]);
    expect(bodiesWith(cloud, PAGE)).toHaveLength(1);
    expect(bodiesWith(cloud, CANARY)).toEqual([]);
  });

  /**
   * A follow-up of his message, and how her first segment brings it on: her later segments each
   * call two tools, so the cascade escalates them to the cloud.
   */
  const FOLLOW_UPS: [string, { text: string; first: string; asks: string }][] = [
    [
      "a correction",
      {
        text: "Remember that my sister is called Dana.",
        // She says it is saved and calls nothing: she is sent back in a correction.
        first: "[[happy]] Remembering that now, Captain!",
        asks: "you did not call the tool for it",
      },
    ],
    [
      "an empty-reply retry",
      {
        text: "Are these two linked?",
        // Only her mood, no words: she is asked again.
        first: "[[neutral]]",
        asks: "came out empty",
      },
    ],
  ];

  /** The cascading daemon whose local model answers his message's segments as `kind` says. */
  async function following(kind: { text: string; first: string }, marks: boolean): Promise<Rig> {
    const rig = await escalating(marks);
    rig.model.answer = (text, n) =>
      n === 1 ? { say: kind.first } : { say: "[[neutral]] Here it is, Captain.", calls: 2 };
    return rig;
  }

  it.each(FOLLOW_UPS)(
    "%s of a message whose call here carried the marks does not escalate to the cloud",
    async (_kind, kind) => {
      const { daemon, cloud, localPrompts, held } = await following(kind, true);

      await daemon.sendChat({ taskId: "default", text: kind.text });

      expect(localPrompts[0]).toContain(HELD.block);
      expect(localPrompts[1]).toContain(kind.asks);
      expect(localPrompts[1]).not.toContain("marked_pair");
      expect(cloud.escapes()).toEqual([]);
      expect(cloud.requests()).toEqual([]);
      expect(audit(daemon, "model_call_attempt")).toEqual([]);
      expect(audit(daemon, "model_call_blocked").length).toBeGreaterThan(0);
      expect(keptOf(daemon)).not.toContain(CANARY);

      // The next message, without marks, escalates again.
      held.marks = false;
      await daemon.sendChat({ taskId: "default", text: "And what about now?" });
      expect(bodiesWith(cloud, "And what about now?").length).toBeGreaterThan(0);
      expect(bodiesWith(cloud, CANARY)).toEqual([]);
    },
  );

  it.each(FOLLOW_UPS)(
    "%s of a message without marks still escalates to the cloud (control)",
    async (_kind, kind) => {
      const { daemon, cloud, localPrompts } = await following(kind, false);

      await daemon.sendChat({ taskId: "default", text: kind.text });

      expect(localPrompts[1]).toContain(kind.asks);
      expect(bodiesWith(cloud, kind.asks).length).toBeGreaterThan(0);
    },
  );
});

describe("a side question that carries his marks stays on this PC (R76)", () => {
  const SERVER = (baseUrl: string) => ({
    provider: "openai-compatible" as const,
    preset: "custom" as const,
    baseUrl,
    model: "server-model",
    apiKey: "",
  });

  /** An engine with no model loaded, whose inference server (if any) answers on `fetched`. */
  async function engineWith(baseUrl: string | null): Promise<{
    engine: LocalEngine;
    fetched: string[];
  }> {
    const dir = await mkdtemp(join(tmpdir(), "astra-side-question-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const fetched: string[] = [];
    const engine = new LocalEngine({
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 8192,
      idleUnloadMs: 0,
      onStatus: () => undefined,
      ...(baseUrl === null ? {} : { inference: SERVER(baseUrl) }),
      fetchImpl: async (input, init) => {
        fetched.push(`${String(input)} ${typeof init?.body === "string" ? init.body : ""}`);
        return new Response(JSON.stringify({ choices: [{ message: { content: "An answer." } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    cleanups.push(() => engine.dispose());
    return { engine, fetched };
  }

  it("is not sent to a server off this PC, with or without consent, and nothing leaves", async () => {
    for (const url of ["https://llm.example.net/v1", "http://192.168.1.20:8080/v1"]) {
      const { engine, fetched } = await engineWith(url);
      expect(engine.sideQuestionRoute()?.leavesMachine).toBe(true);
      const answer = await engine.sideQuestion("Check.", `Asked with ${CANARY}`, undefined, {
        onThisPcOnly: true,
      });
      expect(answer).toBeNull();
      expect(fetched).toEqual([]);
    }
  });

  it("goes to a server on this computer, and says where a side question goes", async () => {
    const { engine, fetched } = await engineWith("http://127.0.0.1:11434/v1");
    expect(engine.sideQuestionRoute()).toEqual({ scope: "local-loopback", leavesMachine: false });
    const answer = await engine.sideQuestion("Check.", `Asked with ${CANARY}`, undefined, {
      onThisPcOnly: true,
    });
    expect(answer).toBe("An answer.");
    expect(fetched).toHaveLength(1);
    expect(fetched[0]).toContain(CANARY);

    const own = await engineWith(null);
    expect(own.engine.sideQuestionRoute()).toEqual({ scope: "local-gguf", leavesMachine: false });
    expect((await engineWith("https://llm.example.net/v1")).engine.sideQuestionRoute()).toEqual({
      scope: "remote-internet",
      leavesMachine: true,
    });
  });
});
