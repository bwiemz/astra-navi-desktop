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

