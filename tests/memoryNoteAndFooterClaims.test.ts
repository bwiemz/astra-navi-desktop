import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatSessionLike, ChatSessionPromptOptions } from "../src/core/openaiBackend.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { parseHtml } from "./helpers/fakeSettingsDom.ts";
import { startRecordingCloud, type RecordingCloud } from "./helpers/recordingCloud.ts";

/**
 * CLM-46: what the Settings page says about her memory and where inference runs, and that
 * the memory part is true of the running app. The page text is read from the real
 * `settings.html` element tree. The behaviour is shown on a real `AstraDaemon` whose OpenAI
 * provider has its real address; requests are delivered to a recording server on 127.0.0.1
 * (`helpers/recordingCloud.ts`), and the local model is a recording stand-in.
 */

const ROOT = join(import.meta.dirname, "..");
const OPENAI_KEY = "sk-test-configured-for-api-openai-0123456789";
const NOTE = "The captain's bike lock code is 4417-9902.";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

class RecordingLocalSession implements ChatSessionLike {
  private history: ChatHistoryItem[];
  constructor(systemPrompt: string) {
    this.history = [{ type: "system", text: systemPrompt }];
  }
  getChatHistory(): ChatHistoryItem[] {
    return [...this.history];
  }
  setChatHistory(items: ChatHistoryItem[]): void {
    this.history = [...items];
  }
  prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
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

interface NoteDaemon {
  daemon: AstraDaemon;
  cloud: RecordingCloud;
  dir: string;
  /** System prompts the local stand-in model was started with. */
  localSystemPrompts: string[];
}

/** A daemon with OpenAI enabled and bound to the default task, and one saved note. */
async function startDaemonWithNote(): Promise<NoteDaemon> {
  const cloud = await startRecordingCloud();
  cleanups.push(() => cloud.close());
  const dir = await mkdtemp(join(tmpdir(), "astra-clm46-"));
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
      bindings: { default: { provider: "openai", modelId: "gpt-4.1" } },
    },
  });
  daemon.syncRoutingAndOfflineFromConfig();

  const localSystemPrompts: string[] = [];
  const engine = daemon.getEngine() as unknown as {
    nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
    isDownloaded: () => Promise<boolean>;
    hasLocalModelSync: () => boolean;
  };
  engine.nativeLocalSession = (systemPrompt: string) => {
    localSystemPrompts.push(systemPrompt);
    return Promise.resolve(new RecordingLocalSession(systemPrompt));
  };
  engine.isDownloaded = () => Promise.resolve(true);
  engine.hasLocalModelSync = () => true;

  const memory = daemon.getMemoryStore();
  if (!memory) throw new Error("no memory store");
  await memory.save({ kind: "fact", text: NOTE, source: "explicit", reason: "test" });
  return { daemon, cloud, dir, localSystemPrompts };
}

function cloudSystemMessages(cloud: RecordingCloud): string[] {
  return cloud
    .modelRequests()
    .flatMap(
      (r) =>
        (JSON.parse(r.body) as { messages?: { role: string; content: unknown }[] }).messages ?? [],
    )
    .filter((m) => m.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
}

describe("CLM-46: the Settings memory note and footer", () => {
  const page = parseHtml(readFileSync(join(ROOT, "src/renderer/settings.html"), "utf8"));

  it("tells the user her notes are stored on this computer and withheld from cloud prompts by default", () => {
    const memorySection = page.querySelector("#sec-memory");
    expect(memorySection?.querySelector("h2")?.shownText).toBe("Her memory (local & editable)");
    expect(memorySection?.querySelector("p.note")?.shownText).toBe(
      "You own every note she remembers — stored locally on this computer and withheld from cloud prompts by default. Pin key facts to keep them at the top of her prompt, correct any mistake inline, forget anything, or click Why? to see where a memory came from.",
    );
  });

  it("says in the footer that inference stays on the computer unless a LAN or cloud provider is opted into", () => {
    // The page footer (the setup wizard has a footer of its own, for its buttons).
    const footers = page.querySelectorAll("body > footer");
    expect(footers).toHaveLength(1);
    expect(footers[0]?.shownText).toBe(
      "Astra Navi Desktop — Open-source, local-first AI companion. Inference stays on your computer unless you opt into a LAN or cloud provider.",
    );
  });

  it("keeps a saved note in the local model's prompt and out of a consented cloud model's prompt", async () => {
    const { daemon, cloud, dir, localSystemPrompts } = await startDaemonWithNote();

    expect(
      daemon
        .getMemoryStore()
        ?.all()
        .some((m) => m.text === NOTE),
    ).toBe(true);

    // A consented turn to the bound cloud model: her instructions go, the note does not.
    await daemon.sendChat({
      taskId: "default",
      text: "Give me three ideas for a weekend project.",
      cloudConsent: true,
    });
    expect(cloud.modelRequests().length).toBeGreaterThan(0);
    expect(cloud.requests().filter((r) => r.body.includes("4417-9902"))).toEqual([]);
    const systems = cloudSystemMessages(cloud);
    expect(systems.length).toBeGreaterThan(0);
    for (const system of systems) {
      expect(system).toContain("<memories>\n(excluded — off-machine model)\n</memories>");
    }

    // Control: with the binding removed the same daemon answers locally, and the local
    // model's instructions carry the note, so it was in her prompt to withhold.
    const store = daemon.getConfigStore();
    await store.update({ routing: { ...store.value.routing, bindings: {} } });
    daemon.syncRoutingAndOfflineFromConfig();
    const before = cloud.modelRequests().length;
    await daemon.sendChat({ taskId: "default", text: "And one more idea, please." });
    expect(cloud.modelRequests().length).toBe(before);
    expect(localSystemPrompts.some((prompt) => prompt.includes(NOTE))).toBe(true);

    // Stored on this computer: a daemon started again on the same data directory, with no
    // provider able to answer, still has the note.
    await daemon.stop();
    const again = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      fetchImpl: cloud.fetchImpl,
    });
    await again.start();
    cleanups.push(() => again.stop());
    expect(
      again
        .getMemoryStore()
        ?.all()
        .some((m) => m.text === NOTE),
    ).toBe(true);
    expect(cloud.requests().filter((r) => r.body.includes("4417-9902"))).toEqual([]);
  });
});
