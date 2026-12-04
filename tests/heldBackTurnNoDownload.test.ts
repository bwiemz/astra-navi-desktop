import { closeSync, ftruncateSync, mkdirSync, openSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DataRoutingPolicyViolationError } from "../src/core/dataRoutingPolicy.ts";
import {
  offMachineConsentKey,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
} from "../src/core/openaiBackend.ts";
import { downloadModelResumable } from "../src/core/modelBundle.ts";
import { resolveBrain, type BrainChoice } from "../src/core/models.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { startRecordingCloud, type RecordingCloud } from "./helpers/recordingCloud.ts";

/**
 * A turn bound to a cloud model that the router keeps on this machine (its text names a
 * private window) may only run on a local model that is already here. With none on disk it
 * is refused before any session is made: no download, and llama.cpp is never loaded.
 *
 * Loading llama.cpp and downloading are both replaced by recorders that refuse, so a test
 * that went wrong neither touches the graphics card nor fetches anything.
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

// The engine downloads through `downloadModelResumable` from modelBundle.ts (engine.ts imports
// it from there), so that is the module replaced: any download started is counted here.
vi.mock("../src/core/modelBundle.ts", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    downloadModelResumable: vi.fn(() => {
      hits.download += 1;
      return Promise.reject(new Error("test: a model download was started"));
    }),
  };
});

const PRIVATE_TURN = "Summarize My Bank - Incognito";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  hits.getLlama = 0;
  hits.download = 0;
});

interface EngineInternals {
  options: { modelsDir: string; choice: BrainChoice };
  nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
}

interface CloudBoundDaemon {
  daemon: AstraDaemon;
  cloud: RecordingCloud;
  modelsDir: string;
  engine: EngineInternals;
  rpc(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

async function startCloudBoundDaemon(): Promise<CloudBoundDaemon> {
  const cloud = await startRecordingCloud();
  cleanups.push(() => cloud.close());
  const dir = await mkdtemp(join(tmpdir(), "astra-held-back-"));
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
        apiKey: "sk-test-configured-for-api-openai-0123456789",
      },
    },
    routing: {
      ...store.value.routing,
      bindings: { default: { provider: "openai", modelId: "gpt-4.1" } },
    },
  });
  daemon.syncRoutingAndOfflineFromConfig();

  const engine = daemon.getEngine() as unknown as EngineInternals;
  const { modelsDir } = engine.options;
  // Never the real models folder: everything this test writes is under its own temp dir.
  expect(modelsDir.startsWith(dir)).toBe(true);

  const ctx: DaemonRpcContext = { emitEvent: () => undefined, principal: "test" };
  const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const handler = daemon.getRegisteredRpcHandler(method);
    if (!handler) throw new Error(`no RPC handler for ${method}`);
    return handler(params, ctx);
  };
  return { daemon, cloud, modelsDir, engine, rpc };
}

function blockedAttempts(daemon: AstraDaemon): string[] {
  const entries =
    daemon.getBrain()?.getSafetyServices().costAudit?.query({ kind: "model_call_blocked" }) ?? [];
  return entries.map((entry) => `${entry.provider}:${entry.modelId}`);
}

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

describe("a turn kept on this machine never downloads a model", () => {
  it("replaces the download function the engine calls with a recorder", () => {
    // The same module the engine imports: were this the real function, a download started
    // by a held-back turn would go unseen by the counts below.
    expect(vi.isMockFunction(downloadModelResumable)).toBe(true);
  });

  it("refuses a held-back chat turn quickly when no local model is on disk", async () => {
    const { daemon, cloud, rpc } = await startCloudBoundDaemon();

    const started = Date.now();
    await expect(
      rpc("chat.send", { taskId: "held-back", text: PRIVATE_TURN, cloudConsent: true }),
    ).rejects.toThrow(/Data routing policy blocked/i);
    expect(Date.now() - started).toBeLessThan(5_000);

    expect(hits.download).toBe(0);
    expect(hits.getLlama).toBe(0);
    expect(cloud.escapes()).toEqual([]);
    expect(cloud.modelRequests()).toEqual([]);
    expect(blockedAttempts(daemon)).toEqual(["openai:gpt-4.1"]);
  });

  it("refuses a held-back hybrid run the same way", async () => {
    const { daemon, cloud, rpc } = await startCloudBoundDaemon();
    const memory = daemon.getMemoryStore();
    const recall = daemon.getRecall();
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

    await expect(
      rpc("hybrid.run", {
        taskId: "default",
        query: "Where did my sister Mara move?",
        useRecall: true,
        // Consent for the bound model, so only the saved memory keeps the run here.
        cloudConsent: true,
        cloudConsentTarget: offMachineConsentKey({
          provider: "openai",
          scope: "remote-internet",
          host: "api.openai.com",
        }),
      }),
    ).rejects.toThrow(/not yet downloaded|unavailable/i);

    expect(hits.download).toBe(0);
    expect(hits.getLlama).toBe(0);
    expect(cloud.escapes()).toEqual([]);
    expect(cloud.modelRequests()).toEqual([]);
  });

  it("runs a held-back chat turn locally when the local model is on disk", async () => {
    const { daemon, cloud, modelsDir, engine, rpc } = await startCloudBoundDaemon();
    // A sparse file of the model's full size: "on disk" to every check, without the bytes.
    const model = resolveBrain(engine.options.choice, modelsDir, null);
    expect(model.path.startsWith(modelsDir)).toBe(true);
    mkdirSync(dirname(model.path), { recursive: true });
    const fd = openSync(model.path, "w");
    try {
      ftruncateSync(fd, model.download?.sizeBytes ?? 1);
    } finally {
      closeSync(fd);
    }
    // Loading the real model would use the graphics card; a recorder stands in for it.
    const localPrompts: string[] = [];
    engine.nativeLocalSession = (systemPrompt: string) =>
      Promise.resolve(new RecordingLocalSession(localPrompts, systemPrompt));

    const reply = (await rpc("chat.send", {
      taskId: "held-back",
      text: PRIVATE_TURN,
      cloudConsent: true,
    })) as { ok: boolean };

    expect(reply.ok).toBe(true);
    expect(localPrompts.some((prompt) => prompt.includes(PRIVATE_TURN))).toBe(true);
    expect(cloud.modelRequests()).toEqual([]);
    expect(hits.download).toBe(0);
    expect(blockedAttempts(daemon)).toEqual(["openai:gpt-4.1"]);
  });

  it("refuses work held back only by offline mode as a routing violation", async () => {
    const { daemon, cloud } = await startCloudBoundDaemon();
    const store = daemon.getConfigStore();
    await store.update({ offline: { ...store.value.offline, forced: true } });
    daemon.syncRoutingAndOfflineFromConfig();
    const router = daemon.getModelRouter();
    if (!router) throw new Error("no router");

    const sent = router.dispatch({
      taskId: "default",
      systemPrompt: "Plan.",
      messages: [{ role: "user", content: "Plan a picnic by the river." }],
      dataClassification: "workspace",
    });

    await expect(sent).rejects.toBeInstanceOf(DataRoutingPolicyViolationError);
    await expect(sent).rejects.toThrow(/Data routing policy blocked openai.*offline/i);
    expect(cloud.modelRequests()).toEqual([]);
    expect(hits.download).toBe(0);
    expect(hits.getLlama).toBe(0);
  });
});
