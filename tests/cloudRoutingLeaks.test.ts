import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatSessionLike, ChatSessionPromptOptions } from "../src/core/openaiBackend.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import {
  startRecordingCloud,
  type CloudResponder,
  type RecordingCloud,
} from "./helpers/recordingCloud.ts";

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
  } = {},
): Promise<CloudDaemon> {
  const cloud = await startRecordingCloud(options.responder);
  cleanups.push(() => cloud.close());
  const dir = await mkdtemp(join(tmpdir(), "astra-cloud-leaks-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    fetchImpl: cloud.fetchImpl,
    ...(options.supportsPermissionPrompts ? { uiBridge: { supportsPermissionPrompts: true } } : {}),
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
    routing: {
      ...store.value.routing,
      bindings:
        options.bindDefaultToOpenAi === false
          ? {}
          : { default: { provider: "openai", modelId: "gpt-4.1" } },
    },
  });
  daemon.syncRoutingAndOfflineFromConfig();

  const localPrompts: string[] = [];
  const localSideQuestions: string[] = [];
  const engine = daemon.getEngine() as unknown as {
    nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
    sideQuestion: (instructions: string, text: string) => Promise<string | null>;
    isDownloaded: () => Promise<boolean>;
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
  engine.isDownloaded = () => Promise.resolve(true);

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
