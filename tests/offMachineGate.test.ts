import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import type { WebAccess } from "../src/core/agentTools.ts";
import { ConfigStore } from "../src/core/config.ts";
import { CostAuditLog, type CostAuditEntry, type CostAuditKind } from "../src/core/costAudit.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { HerStore } from "../src/core/store.ts";
import { OffMachineRefusedError } from "../src/core/modelCallGate.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import {
  offMachineConsentKey,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
} from "../src/core/openaiBackend.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { AnthropicAdapter, OpenAiAdapter } from "../src/core/providers/index.ts";
import { QuarantinedReader } from "../src/core/quarantinedReader.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import type { PermissionDecision } from "../src/shared/ipc.ts";
import {
  openAiChatReply,
  startRecordingCloud,
  type CloudResponder,
  type RecordingCloud,
} from "./helpers/recordingCloud.ts";
import { consentGivenGate } from "./helpers/consentGate.ts";
import { useScriptedLocalModel, type ScriptedCall } from "./helpers/scriptedLocalModel.ts";

/**
 * One gate for every call that can carry her data to a model off this computer: chat turns,
 * the quarantined reader's summaries (files, web pages, web searches), research workers and
 * side questions. Each test drives a real `AstraDaemon` whose cloud provider is configured
 * with its real address (api.openai.com, an inference server on the internet); the injected
 * fetch delivers every request to a recorder on 127.0.0.1 (`helpers/recordingCloud.ts`), so
 * what the recorder holds is what would have left the machine. The local model is a scripted
 * stand-in that calls her real tools.
 */

const OPENAI_KEY = "sk-test-configured-for-api-openai-0123456789";
const REMOTE_SERVER = "https://llm.example.net/v1";
const OPENAI_TARGET = offMachineConsentKey({
  provider: "openai",
  scope: "remote-internet",
  host: "api.openai.com",
});
const SERVER_TARGET = offMachineConsentKey({
  provider: "openai-compatible",
  scope: "remote-internet",
  host: "llm.example.net",
});
const FILE_CANARY = "NotesCanary-5521-plum";
const QUERY_CANARY = "QueryCanary-8830-quince";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function waitFor(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

interface Rig {
  daemon: AstraDaemon;
  cloud: RecordingCloud;
  workspace: string;
  notesPath: string;
  /** What each tool the scripted local model called returned, in order. */
  toolResults: string[];
  /** Texts the local model was asked to summarise (the reader's local calls). */
  localSummaries: string[];
  /** The details of every consent question put to the user. */
  asked: string[];
  rpc(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

interface RigOptions {
  responder?: CloudResponder;
  /** Binds "default" to OpenAI (the default) or leaves it unbound. */
  bindDefaultToOpenAi?: boolean;
  /** A desktop UI that can put questions to the user, who answers with `answer`. */
  answer?: (detail: string) => PermissionDecision;
  script?: (text: string) => ScriptedCall[];
}

async function startRig(options: RigOptions = {}): Promise<Rig> {
  const cloud = await startRecordingCloud(options.responder);
  cleanups.push(() => cloud.close());
  const dir = await mkdtemp(join(tmpdir(), "astra-gate-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  const notesPath = join(workspace, "notes.md");
  await writeFile(notesPath, `Shopping list and the door code: ${FILE_CANARY}.\n`);

  const asked: string[] = [];
  let daemonRef: AstraDaemon | null = null;
  const { answer } = options;
  const daemon = new AstraDaemon({
    dataDirOverride: join(dir, "data"),
    workspaceDirOverride: workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    fetchImpl: cloud.fetchImpl,
    ...(answer
      ? {
          uiBridge: {
            supportsPermissionPrompts: true,
            onBrainEvent: (ev) => {
              if (ev.type !== "permission") return;
              asked.push(ev.request.detail);
              const decision = answer(ev.request.detail);
              queueMicrotask(() =>
                daemonRef?.getBrain()?.answerPermission(ev.request.id, decision),
              );
            },
          },
        }
      : {}),
  });
  daemonRef = daemon;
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
      bindings:
        options.bindDefaultToOpenAi === false
          ? {}
          : { default: { provider: "openai" as const, modelId: "gpt-4.1" } },
    },
  });
  daemon.syncRoutingAndOfflineFromConfig();

  const brain = daemon.getBrain();
  if (!brain) throw new Error("no brain");
  // Her web access, answered here instead of by the internet.
  const web: WebAccess = {
    search: (query) =>
      Promise.resolve([
        { title: `About ${query}`, url: "https://example.org/a", snippet: `Results for ${query}` },
      ]),
    read: (url) => Promise.resolve({ url, text: "A page.", shortened: false }),
  };
  (brain as unknown as { deps: { web: WebAccess } }).deps.web = web;

  const { toolResults, engine } = useScriptedLocalModel(daemon, options.script ?? (() => []));
  const localSummaries: string[] = [];
  const summarise = engine.sideQuestion;
  engine.sideQuestion = (instructions, text) => {
    localSummaries.push(text);
    return summarise(instructions, text);
  };

  const ctx: DaemonRpcContext = { emitEvent: () => undefined, principal: "test" };
  const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const handler = daemon.getRegisteredRpcHandler(method);
    if (!handler) throw new Error(`no RPC handler for ${method}`);
    return handler(params, ctx);
  };
  return { daemon, cloud, workspace, notesPath, toolResults, localSummaries, asked, rpc };
}

function bodiesContaining(cloud: RecordingCloud, marker: string): string[] {
  return cloud
    .requests()
    .filter((r) => r.body.includes(marker))
    .map((r) => `${r.method} ${r.originalUrl}`);
}

function audit(daemon: AstraDaemon, kind: string): CostAuditEntry[] {
  return (
    daemon
      .getBrain()
      ?.getSafetyServices()
      .costAudit?.query({ kind: kind as CostAuditKind })
      .sort((a, b) => a.seq - b.seq) ?? []
  );
}

/** The quarantined reader the daemon's safety subsystem handed to her tools. */
function readerOf(daemon: AstraDaemon): QuarantinedReader {
  const reader = (daemon.getBrain() as unknown as { quarantinedReader: QuarantinedReader | null })
    .quarantinedReader;
  if (!reader) throw new Error("no quarantined reader");
  return reader;
}

const readNotes = (rig: { notesPath: string }) => (text: string) =>
  text.includes("notes") ? [{ name: TOOLS.readFile, params: { path: rig.notesPath } }] : [];

describe("off-machine gate: the quarantined reader's summaries", () => {
  it("keeps a file read in a turn held on this computer off the bound cloud model", async () => {
    const box: { notesPath: string } = { notesPath: "" };
    const rig = await startRig({ script: (text) => readNotes(box)(text) });
    box.notesPath = rig.notesPath;

    // Held here by what the message names; the user had agreed to OpenAI for this message.
    await rig.daemon.sendChat({
      taskId: "default",
      text: "Read my notes and compare them with $HOME/.ssh/id_rsa for me.",
      cloudConsent: true,
    });

    expect(audit(rig.daemon, "model_call_blocked").map((e) => e.provider)).toEqual(["openai"]);
    expect(bodiesContaining(rig.cloud, FILE_CANARY)).toEqual([]);
    expect(rig.cloud.modelRequests()).toEqual([]);
    // It was summarised here instead, and she got the summary.
    expect(rig.localSummaries.some((text) => text.includes(FILE_CANARY))).toBe(true);
    expect(rig.toolResults[0]).toContain("[QUARANTINED_DATA source=file");
  });

  it("keeps a file read after the session was locked to this computer off the bound cloud model", async () => {
    const box: { notesPath: string } = { notesPath: "" };
    const rig = await startRig({ script: (text) => readNotes(box)(text) });
    box.notesPath = rig.notesPath;
    rig.daemon.getEngine()?.markSessionLocalOnly();

    await rig.daemon.sendChat({
      taskId: "default",
      text: "Read my notes for me.",
      cloudConsent: true,
    });

    expect(bodiesContaining(rig.cloud, FILE_CANARY)).toEqual([]);
    expect(rig.cloud.modelRequests()).toEqual([]);
    expect(rig.localSummaries.some((text) => text.includes(FILE_CANARY))).toBe(true);
  });

  it("keeps a web search's query off the bound cloud model while the session is locked here", async () => {
    const rig = await startRig({
      script: (text) =>
        text.includes("look up")
          ? [{ name: TOOLS.webSearch, params: { query: QUERY_CANARY } }]
          : [],
    });
    rig.daemon.getEngine()?.markSessionLocalOnly();

    await rig.daemon.sendChat({
      taskId: "default",
      text: "Please look up the opening hours.",
      cloudConsent: true,
    });

    expect(bodiesContaining(rig.cloud, QUERY_CANARY)).toEqual([]);
    expect(rig.cloud.modelRequests()).toEqual([]);
    expect(rig.toolResults[0]).toContain("[QUARANTINED_DATA source=web");
  });

  it("refuses a summary made outside any turn without consent, sends nothing, and records it", async () => {
    const rig = await startRig();

    const result = await readerOf(rig.daemon).summarizeUntrusted({
      source: "file",
      sourceRef: rig.notesPath,
      content: `Shopping list: ${FILE_CANARY}`,
      taskId: "default",
    });

    expect(result.ok).toBe(false);
    expect(result.provenance.error).toMatch(/consent/i);
    expect(rig.cloud.requests()).toEqual([]);
    const blocked = audit(rig.daemon, "model_call_blocked");
    expect(blocked.map((e) => `${e.provider}:${e.modelId}`)).toEqual(["openai:gpt-4.1"]);
    expect(blocked[0]?.disclosedTargets).toEqual([]);
  });

  it("sends a summary made outside any turn once the model is allowed for the session, logged before and after (control)", async () => {
    const attemptsAtArrival: number[] = [];
    const box: { daemon: AstraDaemon | null } = { daemon: null };
    const rig = await startRig({
      responder: () => {
        if (box.daemon) attemptsAtArrival.push(audit(box.daemon, "model_call_attempt").length);
        return null;
      },
    });
    box.daemon = rig.daemon;
    rig.daemon.grantOffMachineSessionConsent(OPENAI_TARGET);

    const result = await readerOf(rig.daemon).summarizeUntrusted({
      source: "file",
      sourceRef: rig.notesPath,
      content: `Shopping list: ${FILE_CANARY}`,
      taskId: "default",
    });

    expect(result.ok).toBe(true);
    expect(bodiesContaining(rig.cloud, FILE_CANARY)).toHaveLength(1);
    // The attempt was in the log when the request arrived.
    expect(attemptsAtArrival).toEqual([1]);
    const attempt = audit(rig.daemon, "model_call_attempt")[0];
    expect(attempt?.provider).toBe("openai");
    expect(attempt?.seenSummary).toContain("api.openai.com");
    expect(attempt?.seenSummary).toContain(`consent ${OPENAI_TARGET} (this session)`);
    expect(attempt?.disclosedDataKinds).toContain("files");
    const done = audit(rig.daemon, "model_call");
    expect(done.map((e) => `${e.provider}:${e.modelId}`)).toEqual(["openai:gpt-4.1"]);
    expect(done[0]?.seenSummary).toContain(`attempt #${attempt?.seq}`);
  });

  it("lets a summary inside a turn sent to the consented model go there too, logged before and after (control)", async () => {
    const box: { notesPath: string } = { notesPath: "" };
    const rig = await startRig({
      responder: (req) => {
        if (!/\/chat\/completions$/.test(req.path)) return null;
        if (req.body.includes('"response_format"') || !req.body.includes('"stream":true')) {
          return null;
        }
        // The cloud model reads the notes once, then answers.
        return req.body.includes('"role":"tool"')
          ? openAiChatReply("[[neutral]] Done reading.")
          : openAiChatReply("", [{ name: TOOLS.readFile, arguments: { path: box.notesPath } }]);
      },
    });
    box.notesPath = rig.notesPath;

    await rig.daemon.sendChat({ taskId: "default", text: "Read my notes.", cloudConsent: true });

    // The reader's call went to the model the user consented to for this message.
    const summaries = rig.cloud.modelRequests().filter((r) => r.body.includes('"response_format"'));
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.host).toBe("api.openai.com");
    const attempts = audit(rig.daemon, "model_call_attempt");
    expect(
      attempts.some((e) => e.seenSummary?.includes(`consent ${OPENAI_TARGET} (this message)`)),
    ).toBe(true);
  });

  it("leaves the attempt and an HTTP 500 outcome in the cost log when a summary call fails", async () => {
    const rig = await startRig({
      responder: (req) =>
        req.body.includes('"response_format"')
          ? { status: 500, contentType: "application/json", body: '{"error":"boom"}' }
          : null,
    });
    rig.daemon.grantOffMachineSessionConsent(OPENAI_TARGET);

    const result = await readerOf(rig.daemon).summarizeUntrusted({
      source: "web",
      sourceRef: "https://example.org/page",
      content: `Page text ${FILE_CANARY}`,
      taskId: "default",
    });

    expect(result.ok).toBe(false);
    expect(bodiesContaining(rig.cloud, FILE_CANARY)).toHaveLength(1);
    const attempt = audit(rig.daemon, "model_call_attempt");
    expect(attempt).toHaveLength(1);
    const aborted = audit(rig.daemon, "model_call_aborted");
    expect(aborted).toHaveLength(1);
    expect(aborted[0]?.seenSummary).toContain("HTTP 500");
    expect(aborted[0]?.seenSummary).toContain(`attempt #${attempt[0]?.seq}`);
    expect(aborted[0]?.disclosedTargets).toEqual(["openai:gpt-4.1"]);
  });
});

describe("off-machine gate: chat turns", () => {
  it("records a cloud turn's attempt before its request leaves, and an HTTP 500 as its outcome", async () => {
    const attemptsAtArrival: number[] = [];
    const box: { daemon: AstraDaemon | null } = { daemon: null };
    const rig = await startRig({
      responder: (req) => {
        if (!req.body.includes('"stream":true')) return null;
        if (box.daemon) attemptsAtArrival.push(audit(box.daemon, "model_call_attempt").length);
        return { status: 500, contentType: "application/json", body: '{"error":"down"}' };
      },
    });
    box.daemon = rig.daemon;

    await expect(
      rig.daemon.sendChat({ taskId: "default", text: "Hello there.", cloudConsent: true }),
    ).rejects.toThrow(/500/);

    expect(attemptsAtArrival.length).toBeGreaterThan(0);
    expect(attemptsAtArrival[0]).toBe(1);
    const aborted = audit(rig.daemon, "model_call_aborted");
    expect(aborted.map((e) => e.provider)).toEqual(["openai"]);
    expect(aborted[0]?.seenSummary).toContain("HTTP 500");
  });

  // A dry run only pretends to use her tools: its prompt still goes to the model it is bound to.
  it("does not send a dry run's prompt to the bound cloud model without consent", async () => {
    const rig = await startRig();

    await expect(
      rig.daemon.sendChat({ taskId: "default", text: "Dry run: plan my week.", dryRun: true }),
    ).rejects.toThrow(/consent required/i);

    expect(rig.cloud.requests()).toEqual([]);
  });

  it("records a dry run's prompt sent with consent before it leaves (control)", async () => {
    const rig = await startRig();

    await rig.daemon.sendChat({
      taskId: "default",
      text: "Dry run: plan my week.",
      dryRun: true,
      cloudConsent: true,
    });

    expect(bodiesContaining(rig.cloud, "plan my week").length).toBeGreaterThan(0);
    const attempts = audit(rig.daemon, "model_call_attempt");
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.seenSummary).toContain(`consent ${OPENAI_TARGET} (this message)`);
  });
});

describe("off-machine gate: consent once cleared is asked for again", () => {
  const allowSession = (): PermissionDecision => "allow-session";

  it("asks again after consent was cleared, and sends nothing when the answer is no", async () => {
    let decision: PermissionDecision = "allow-session";
    const rig = await startRig({ answer: () => decision });

    await rig.daemon.sendChat({ taskId: "default", text: "First message." });
    expect(rig.asked).toHaveLength(1);
    expect(bodiesContaining(rig.cloud, "First message.").length).toBeGreaterThan(0);

    rig.daemon.clearOffMachineSessionConsent();
    decision = "deny";
    await rig.daemon
      .sendChat({ taskId: "default", text: "Second message." })
      .catch(() => undefined);

    expect(rig.asked).toHaveLength(2);
    expect(bodiesContaining(rig.cloud, "Second message.")).toEqual([]);
  });

  it("asks again after the task is bound away from the model and back", async () => {
    const rig = await startRig({ answer: allowSession });

    await rig.daemon.sendChat({ taskId: "default", text: "First message." });
    expect(rig.asked).toHaveLength(1);

    await rig.rpc("model.bindTask", { taskId: "default", provider: "local-llama" });
    await rig.rpc("model.bindTask", { taskId: "default", provider: "openai", modelId: "gpt-4.1" });
    await rig.daemon.sendChat({ taskId: "default", text: "Second message." });

    expect(rig.asked).toHaveLength(2);
  });
});

/** A local stand-in whose first answer waits until the test lets it go. */
class HeldLocalSession implements ChatSessionLike {
  private history: ChatHistoryItem[];
  private readonly prompts: string[];
  private readonly held: Promise<void>;
  private readonly started: () => void;
  constructor(systemPrompt: string, prompts: string[], held: Promise<void>, started: () => void) {
    this.history = [{ type: "system", text: systemPrompt }];
    this.prompts = prompts;
    this.held = held;
    this.started = started;
  }
  getChatHistory(): ChatHistoryItem[] {
    return [...this.history];
  }
  setChatHistory(items: ChatHistoryItem[]): void {
    this.history = [...items];
  }
  async prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    this.prompts.push(text);
    this.started();
    await this.held;
    const reply = "[[neutral]] Local reply.";
    options?.onTextChunk?.(reply);
    this.history.push({ type: "user", text }, { type: "model", response: [reply] });
    return reply;
  }
  decide(): Promise<{ claimed: { value: number } }> {
    return Promise.resolve({ claimed: { value: 0 } });
  }
  dispose(): void {
    // nothing held
  }
}

describe("off-machine gate: a one-off model routes one turn and changes no binding", () => {
  it("leaves the shared router as the config has it when the binding changes during a one-off local turn", async () => {
    const rig = await startRig();
    rig.daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolveHeld) => {
      release = resolveHeld;
    });
    let started = false;
    const localPrompts: string[] = [];
    const engine = rig.daemon.getEngine() as unknown as {
      nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
    };
    engine.nativeLocalSession = (systemPrompt) =>
      Promise.resolve(
        new HeldLocalSession(systemPrompt, localPrompts, held, () => {
          started = true;
        }),
      );
    const router = rig.daemon.getModelRouter();
    if (!router) throw new Error("no router");

    const turn = rig.daemon.sendChat({
      taskId: "default",
      text: "Just this once, locally.",
      modelOverride: "local-llama:auto",
    });
    await waitFor(() => started, "the one-off turn to start");
    // During the turn the shared binding is the one the user set.
    expect(router.getDirectBinding("default")?.provider).toBe("openai");
    // The user binds the task to the local model while the turn is being answered.
    await rig.rpc("model.bindTask", { taskId: "default", provider: "local-llama" });
    release();
    await turn;

    expect(rig.daemon.getConfigStore().value.routing.bindings["default"]?.provider).toBe(
      "local-llama",
    );
    expect(router.getBinding("default").provider).toBe("local-llama");
    const before = rig.cloud.modelRequests().length;
    await rig.daemon.sendChat({ taskId: "default", text: "Next message, private." });
    expect(rig.cloud.modelRequests()).toHaveLength(before);
    expect(bodiesContaining(rig.cloud, "Next message, private.")).toEqual([]);
    expect(localPrompts.some((p) => p.includes("Next message, private."))).toBe(true);
  });
});

interface ServerRig {
  daemon: AstraDaemon;
  cloud: RecordingCloud;
  rpc(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

/** Her conversations go to an OpenAI-compatible inference server at `baseUrl`. */
async function startServerRig(
  baseUrl: string | ((cloud: RecordingCloud) => string),
): Promise<ServerRig> {
  const cloud = await startRecordingCloud();
  cleanups.push(() => cloud.close());
  const dir = await mkdtemp(join(tmpdir(), "astra-gate-server-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  await config.update({
    inference: {
      ...config.value.inference,
      provider: "openai-compatible",
      preset: "custom",
      baseUrl: typeof baseUrl === "string" ? baseUrl : baseUrl(cloud),
      model: "server-model",
      apiKey: "sk-server-test-0123456789",
    },
  });
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    fetchImpl: cloud.fetchImpl,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  // Her own model is not here: nothing may load or fetch it.
  const engine = daemon.getEngine() as unknown as { hasLocalModelSync: () => boolean };
  engine.hasLocalModelSync = () => false;
  const ctx: DaemonRpcContext = { emitEvent: () => undefined, principal: "test" };
  const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const handler = daemon.getRegisteredRpcHandler(method);
    if (!handler) throw new Error(`no RPC handler for ${method}`);
    return handler(params, ctx);
  };
  return { daemon, cloud, rpc };
}

async function researchOnce(
  daemon: AstraDaemon,
  question: string,
): Promise<{ state: string; summary: string }> {
  const research = daemon.getResearch();
  if (!research) throw new Error("no research desk");
  const job = research.start(question);
  await waitFor(() => job.state !== "working", "the research job to end");
  return { state: job.state, summary: job.summary };
}

describe("off-machine gate: research workers", () => {
  it("does not use the inference server when the default task is bound to the local model", async () => {
    const rig = await startServerRig(REMOTE_SERVER);
    await rig.rpc("model.bindTask", { taskId: "default", provider: "local-llama" });

    const job = await researchOnce(rig.daemon, `Find out about ${QUERY_CANARY} please.`);

    expect(job.state).toBe("failed");
    expect(bodiesContaining(rig.cloud, QUERY_CANARY)).toEqual([]);
    expect(rig.cloud.requests()).toEqual([]);
  });

  it("does not send a worker's prompts to a server off this machine without consent, and records it", async () => {
    const rig = await startServerRig(REMOTE_SERVER);

    const job = await researchOnce(rig.daemon, `Find out about ${QUERY_CANARY} please.`);

    expect(job.state).toBe("failed");
    expect(job.summary).toMatch(/consent/i);
    expect(rig.cloud.requests()).toEqual([]);
    // (The turn that then tells the user the job failed has entries of its own.)
    const blocked = audit(rig.daemon, "model_call_blocked").filter((e) => e.taskId === "research");
    expect(blocked.map((e) => `${e.provider}:${e.modelId}`)).toEqual(["openai:server-model"]);
    expect(blocked[0]?.seenSummary).toMatch(/^worker: blocked, nothing sent/);
  });

  it("sends a worker's prompts once the server is allowed for the session, each logged before and after (control)", async () => {
    const rig = await startServerRig(REMOTE_SERVER);
    rig.daemon.grantOffMachineSessionConsent(SERVER_TARGET);

    await researchOnce(rig.daemon, `Find out about ${QUERY_CANARY} please.`);

    // The draft and its self-check: one request each (the stand-in answers without tools).
    const sent = bodiesContaining(rig.cloud, QUERY_CANARY);
    expect(sent).toHaveLength(2);
    // (The turn that then tells the user how the job went has entries of its own.)
    const ofResearch = (kind: string): CostAuditEntry[] =>
      audit(rig.daemon, kind).filter((e) => e.taskId === "research");
    const attempts = ofResearch("model_call_attempt");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.seenSummary).toContain("llm.example.net");
    expect(attempts[0]?.seenSummary).toContain(`consent ${SERVER_TARGET} (this session)`);
    const done = [...ofResearch("model_call"), ...ofResearch("model_call_aborted")];
    expect(done.map((e) => `${e.provider}:${e.modelId}`)).toEqual([
      "openai:server-model",
      "openai:server-model",
    ]);
    expect(done.map((e) => e.seenSummary?.match(/attempt #(\d+)/)?.[1]).sort()).toEqual(
      attempts.map((e) => String(e.seq)).sort(),
    );
  });
});

describe("off-machine gate: side questions to an inference server", () => {
  it("does not send a side question to a server off this machine without consent", async () => {
    const rig = await startServerRig(REMOTE_SERVER);
    const engine = rig.daemon.getEngine();
    if (!engine) throw new Error("no engine");

    await expect(
      engine.sideQuestion("Summarise.", `Chat so far: ${QUERY_CANARY}.`),
    ).rejects.toThrow(/consent/i);

    expect(rig.cloud.requests()).toEqual([]);
    expect(audit(rig.daemon, "model_call_blocked")).toHaveLength(1);
  });

  it("logs a side question to a server on this computer like a chat turn", async () => {
    const rig = await startServerRig((cloud) => `${cloud.baseUrl}/v1`);
    const engine = rig.daemon.getEngine();
    if (!engine) throw new Error("no engine");

    await engine.sideQuestion("Summarise.", `Chat so far: ${QUERY_CANARY}.`);

    expect(bodiesContaining(rig.cloud, QUERY_CANARY)).toHaveLength(1);
    const calls = audit(rig.daemon, "model_call");
    expect(calls.map((e) => `${e.provider}:${e.modelId}:${e.locality}`)).toEqual([
      "openai:server-model:local-loopback",
    ]);
    // Nothing left the machine, so there was no attempt to record before it.
    expect(audit(rig.daemon, "model_call_attempt")).toEqual([]);
  });
});

describe("off-machine gate: a router or reader without a gate sends nothing off this machine", () => {
  async function cloudRouter(options: { gated: boolean }): Promise<{
    router: ModelRouter;
    cloud: RecordingCloud;
  }> {
    const cloud = await startRecordingCloud();
    cleanups.push(() => cloud.close());
    const router = new ModelRouter({
      providers: [
        new OpenAiAdapter({
          baseUrl: "https://api.openai.com/v1",
          apiKey: OPENAI_KEY,
          fetchImpl: cloud.fetchImpl,
        }),
        new AnthropicAdapter({ apiKey: "sk-ant-test-0123456789", fetchImpl: cloud.fetchImpl }),
      ],
      home: "/home/tester",
      ...(options.gated ? { modelCallGate: consentGivenGate() } : {}),
    });
    router.bindTask({ taskId: "default", provider: "openai", modelId: "gpt-4.1" });
    return { router, cloud };
  }

  it("refuses router.dispatch and an off-machine session it hands out", async () => {
    const { router, cloud } = await cloudRouter({ gated: false });

    await expect(
      router.dispatch({
        taskId: "default",
        messages: [{ role: "user", content: `Summarise ${FILE_CANARY}.` }],
        dataClassification: "public",
      }),
    ).rejects.toBeInstanceOf(OffMachineRefusedError);
    const { session } = router.createSessionForTask({ taskId: "default", systemPrompt: "Hi." });
    await expect(session.prompt(`Tell me about ${FILE_CANARY}.`)).rejects.toBeInstanceOf(
      OffMachineRefusedError,
    );

    expect(cloud.requests()).toEqual([]);
  });

  it("refuses a provider override that names a model the task is not bound to", async () => {
    const { router, cloud } = await cloudRouter({ gated: true });

    await expect(
      router.dispatch({
        taskId: "default",
        providerOverride: "anthropic",
        messages: [{ role: "user", content: `Summarise ${FILE_CANARY}.` }],
        dataClassification: "public",
      }),
    ).rejects.toThrow(/bound to openai/);

    expect(cloud.requests()).toEqual([]);
  });

  it("sends to the bound model once a gate lets it (control)", async () => {
    const { router, cloud } = await cloudRouter({ gated: true });

    await router.dispatch({
      taskId: "default",
      messages: [{ role: "user", content: `Summarise ${FILE_CANARY}.` }],
      dataClassification: "public",
    });

    expect(bodiesContaining(cloud, FILE_CANARY)).toEqual([
      "POST https://api.openai.com/v1/chat/completions",
    ]);
  });

  it("does not hand a quarantined summary to an adapter off this machine without a gate", async () => {
    const cloud = await startRecordingCloud();
    cleanups.push(() => cloud.close());
    const reader = new QuarantinedReader({
      client: new OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        apiKey: OPENAI_KEY,
        fetchImpl: cloud.fetchImpl,
      }),
    });

    const result = await reader.summarizeUntrusted({
      source: "web",
      content: `A page about ${FILE_CANARY}.`,
    });

    expect(result.ok).toBe(false);
    expect(result.provenance.error).toMatch(/no consent gate/);
    expect(cloud.requests()).toEqual([]);
  });
});

describe("off-machine gate: an attempt the cost log cannot keep", () => {
  it("leaves the log's chain whole when an entry could not be written (its call is then not made)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-gate-chain-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const store = new HerStore(join(dir, "her.db"), { encryptedStore: enc });
    cleanups.push(() => {
      if (store.isOpen) store.close();
      return Promise.resolve();
    });
    const log = new CostAuditLog({ store, encryptedStore: enc });
    const writable = log as unknown as { insertRow: (...args: unknown[]) => void };
    const insertRow = writable.insertRow.bind(log);

    log.record({ taskId: "chain", kind: "model_call", inputTokens: 1 });
    writable.insertRow = () => {
      throw new Error("disk full");
    };
    expect(() => log.record({ taskId: "chain", kind: "model_call_attempt" })).toThrow(/disk full/);
    writable.insertRow = insertRow;
    log.record({ taskId: "chain", kind: "model_call", inputTokens: 2 });

    expect(log.verifyChain().ok).toBe(true);
    expect(log.query({ taskId: "chain" }).map((e) => e.seq)).toEqual([2, 1]);
  });
});
