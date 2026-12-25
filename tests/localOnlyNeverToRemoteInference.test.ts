import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type { ChatSessionLike, ChatSessionPromptOptions } from "../src/core/openaiBackend.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { startRecordingCloud, type RecordingCloud } from "./helpers/recordingCloud.ts";

/**
 * With `inference.provider = "openai-compatible"` pointed at a server off this machine, the
 * "local" helpers (the local-llama adapter the router falls back to, hybrid.run's local
 * answer, a notice's untrusted-text summary) must not hand local-only work to that server.
 * The configured address is real (an internet host); the injected fetch delivers whatever is
 * sent to a recorder on 127.0.0.1, so the assertions are about what would have left.
 * Loading llama.cpp and downloading a model are replaced by recorders that refuse.
 */

const hits = vi.hoisted(() => ({ getLlama: 0, download: 0 }));

vi.mock("node-llama-cpp", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getLlama: () => {
      hits.getLlama += 1;
      return Promise.reject(new Error("test: llama.cpp was loaded"));
    },
  };
});

vi.mock("../src/core/models.ts", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    downloadModelResumable: () => {
      hits.download += 1;
      return Promise.reject(new Error("test: a model download was started"));
    },
  };
});

const REMOTE_BASE = "https://llm.example.net/v1";
const MARKER = "LOCALONLY-7Q2XK";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  hits.getLlama = 0;
  hits.download = 0;
});

class RecordingLocalSession implements ChatSessionLike {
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
  prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    this.prompts.push(text);
    const reply = "Local answer.";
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

interface RemoteInferenceDaemon {
  daemon: AstraDaemon;
  cloud: RecordingCloud;
  localPrompts: string[];
  rpc(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

async function startRemoteInferenceDaemon(
  options: { localModelHere?: boolean; baseUrl?: (cloud: RecordingCloud) => string } = {},
): Promise<RemoteInferenceDaemon> {
  const cloud = await startRecordingCloud();
  const baseUrl = options.baseUrl ? options.baseUrl(cloud) : REMOTE_BASE;
  cleanups.push(() => cloud.close());
  const dir = await mkdtemp(join(tmpdir(), "astra-remote-inference-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  // Set before boot, as the app reads it at start.
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  await config.update({
    inference: {
      ...config.value.inference,
      provider: "openai-compatible",
      preset: "custom",
      baseUrl,
      model: "remote-model",
      apiKey: "sk-remote-inference-test-0123456789",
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
  expect(daemon.getConfigStore().value.inference.baseUrl).toBe(baseUrl);

  // The local model, when "here", is a recorder: loading the real one would use the card.
  // When not here, the engine's own code runs, with llama.cpp and downloads refused.
  const localPrompts: string[] = [];
  const engine = daemon.getEngine() as unknown as {
    inMemory: () => Promise<unknown>;
    nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
    apartLocalSession: (instructions: string) => Promise<ChatSessionLike>;
    hasLocalModelSync: () => boolean;
  };
  if (options.localModelHere === true) {
    const recorder = (systemPrompt: string): Promise<ChatSessionLike> =>
      Promise.resolve(new RecordingLocalSession(localPrompts, systemPrompt));
    engine.inMemory = () => Promise.resolve({});
    engine.nativeLocalSession = recorder;
    engine.apartLocalSession = recorder;
  }
  engine.hasLocalModelSync = () => options.localModelHere === true;

  const ctx: DaemonRpcContext = { emitEvent: () => undefined, principal: "test" };
  const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const handler = daemon.getRegisteredRpcHandler(method);
    if (!handler) throw new Error(`no RPC handler for ${method}`);
    return handler(params, ctx);
  };
  return { daemon, cloud, localPrompts, rpc };
}

function sentToRemote(cloud: RecordingCloud, marker: string): string[] {
  return cloud
    .requests()
    .filter((r) => r.body.includes(marker))
    .map((r) => `${r.method} ${r.originalUrl}`);
}

describe("local-only work never goes to an off-machine openai-compatible server", () => {
  it.each([true, false])(
    "router.dispatch of local-only work (local model here: %s)",
    async (localModelHere) => {
      const { daemon, cloud, localPrompts } = await startRemoteInferenceDaemon({ localModelHere });
      const router = daemon.getModelRouter();
      if (!router) throw new Error("no router");

      const sent = router.dispatch({
        taskId: "default",
        systemPrompt: "Summarise.",
        messages: [{ role: "user", content: `Mum texted: ${MARKER} dinner at 7.` }],
        dataClassification: "local-only",
      });
      if (localModelHere) {
        await sent;
        expect(localPrompts.some((p) => p.includes(MARKER))).toBe(true);
      } else {
        await expect(sent).rejects.toThrow();
      }

      expect(sentToRemote(cloud, MARKER)).toEqual([]);
      expect(cloud.escapes()).toEqual([]);
      expect(hits.download).toBe(0);
      expect(hits.getLlama).toBe(0);
    },
  );

  it.each([true, false])(
    "hybrid.run answering from saved memories (local model here: %s)",
    async (localModelHere) => {
      const { daemon, cloud, localPrompts, rpc } = await startRemoteInferenceDaemon({
        localModelHere,
      });
      const memory = daemon.getMemoryStore();
      const recall = daemon.getRecall();
      if (!memory || !recall) throw new Error("no memory store or recall");
      await memory.save({
        kind: "fact",
        text: `Captain's sister Mara moved to ${MARKER} in March.`,
        source: "explicit",
        reason: "test",
      });
      const relevant = recall.relevant.bind(recall);
      recall.relevant = (query, opts) => relevant(query, { ...opts, allowLexicalFallback: true });

      const run = rpc("hybrid.run", {
        taskId: "default",
        query: "Where did my sister Mara move?",
        useRecall: true,
        cloudConsent: true,
      });
      if (localModelHere) {
        await run;
        expect(localPrompts.some((p) => p.includes(MARKER))).toBe(true);
      } else {
        await expect(run).rejects.toThrow();
      }

      expect(sentToRemote(cloud, MARKER)).toEqual([]);
      expect(cloud.escapes()).toEqual([]);
      expect(hits.download).toBe(0);
      expect(hits.getLlama).toBe(0);
    },
  );

  it("announces a notice without sending its text to the server", async () => {
    const { daemon, cloud } = await startRemoteInferenceDaemon({ localModelHere: true });
    const brain = daemon.getBrain();
    if (!brain) throw new Error("no brain");
    const reader = (
      brain as unknown as {
        quarantinedReader?: {
          summarizeUntrusted: (req: Record<string, unknown>) => Promise<unknown>;
        };
      }
    ).quarantinedReader;
    if (!reader) throw new Error("no quarantined reader");

    await reader.summarizeUntrusted({
      source: "notice",
      sourceRef: "test",
      content: `Bank alert: ${MARKER} card ending 4242 was used.`,
      classification: "local-only",
      taskId: "default",
    });

    expect(sentToRemote(cloud, MARKER)).toEqual([]);
    expect(cloud.escapes()).toEqual([]);
  });

  it("uses an inference server on this computer for local-only work (control)", async () => {
    const { daemon, cloud } = await startRemoteInferenceDaemon({
      localModelHere: false,
      baseUrl: (c) => `${c.baseUrl}/v1`,
    });
    const router = daemon.getModelRouter();
    if (!router) throw new Error("no router");

    await router.dispatch({
      taskId: "default",
      systemPrompt: "Summarise.",
      messages: [{ role: "user", content: `Mum texted: ${MARKER} dinner at 7.` }],
      dataClassification: "local-only",
    });

    const sent = sentToRemote(cloud, MARKER);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^POST http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/);
    expect(hits.download).toBe(0);
    expect(hits.getLlama).toBe(0);
  });

  /**
   * Making room in a long conversation and the after-conversation notes both ask
   * `engine.sideQuestion`. For a task bound to her own model by name, that is her model's
   * work: the server chosen for other conversations is not asked.
   */
  it("keeps the side question of a task bound to the local model off the server", async () => {
    const { daemon, cloud, rpc } = await startRemoteInferenceDaemon({ localModelHere: false });
    await rpc("model.bindTask", { taskId: "private-notes", provider: "local-llama" });
    const engine = daemon.getEngine();
    if (!engine) throw new Error("no engine");
    engine.setActiveTask("private-notes");
    expect(daemon.getEffectiveInferenceLocality().leavesMachine).toBe(false);

    const answer = await engine.sideQuestion("Summarise.", `Conversation so far: ${MARKER}.`);

    expect(answer).toBeNull();
    expect(sentToRemote(cloud, MARKER)).toEqual([]);
    expect(cloud.escapes()).toEqual([]);
  });

  it("asks the chosen server for a task that runs on it, once it is allowed for the session (control)", async () => {
    const { daemon, cloud } = await startRemoteInferenceDaemon({ localModelHere: false });
    const engine = daemon.getEngine();
    if (!engine) throw new Error("no engine");
    // A side question runs on its own, with nobody to ask: the server must be allowed first.
    daemon.grantOffMachineSessionConsent("openai-compatible:remote-internet:llm.example.net");

    await engine.sideQuestion("Summarise.", `Conversation so far: ${MARKER}.`);

    expect(sentToRemote(cloud, MARKER)).toEqual([`POST ${REMOTE_BASE}/chat/completions`]);
  });
});
