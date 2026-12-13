/**
 * Which words in a queued background job are his (G13): only a job the daemon marked as typed
 * by its owner vouches for the addresses in it and makes a note "you told me". Any other queued
 * text vouches for nothing, whoever queued it, however it is worded.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Brain, type SendOptions } from "../src/core/brain.ts";
import type { ToolHost, WebAccess } from "../src/core/agentTools.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { LocalEngine } from "../src/core/engine.ts";
import { detectEnvironment } from "../src/core/environment.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { Recall } from "../src/core/recall.ts";
import { HerStore } from "../src/core/store.ts";
import type { PermissionRequest } from "../src/shared/ipc.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

const offlineEmbedder: Embedder = {
  async embed() {
    throw new Error("offline");
  },
};

type ToolFns = Record<string, { handler: (p: unknown) => Promise<string> }>;

const web: WebAccess = {
  search: async () => [],
  read: async (url) => ({ url, text: "A page.", shortened: false }),
};

const TYPED_URL = "https://typed.example/docs";
const READ_IT = `Summarise ${TYPED_URL} for me.`;
const SISTER_MIRA = "Captain's sister is named Mira";
const REMEMBER_IT = "Remember that my sister's name is Mira";

/**
 * A Brain on a real engine whose model is replaced by `script`; he says yes to every question
 * put to him, as in the app, and each question is kept.
 */
async function brainWithScript(script: (tools: ToolFns) => Promise<void>): Promise<{
  brain: Brain;
  memory: MemoryStore;
  asked: PermissionRequest[];
  hosts: ToolHost[];
}> {
  const root = await mkdtemp(join(tmpdir(), "astra-job-words-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  const config = new ConfigStore(join(dataDir, "config.json"));
  await config.load();
  const store = new HerStore(join(dataDir, "her.db"));
  const memory = new MemoryStore(join(dataDir, "memory.json"), store);
  await memory.load();
  const policy = new ExclusionPolicy({ home: dataDir, dataDir });
  const engine = new LocalEngine({
    modelsDir: join(dataDir, "models"),
    choice: "small",
    contextSize: 8192,
    idleUnloadMs: 0,
    exclusionPolicy: policy,
    providerConfigs: () => config.value.providers,
    onStatus: () => undefined,
  });
  let history: unknown[] = [];
  const session = {
    getChatHistory: () => history as never,
    setChatHistory: (items: unknown[]) => {
      history = [...items];
    },
    prompt: async (
      _text: string,
      opts: { functions?: ToolFns; onTextChunk?: (c: string) => void },
    ) => {
      await script(opts.functions ?? {});
      const reply = "Done.";
      opts.onTextChunk?.(reply);
      return reply;
    },
    decide: async () => ({ claimed: { value: 0 } }),
    dispose: () => undefined,
  };
  engine.session = async () => session as never;
  engine.getHistory = () => history as never;
  engine.setHistory = (items) => {
    history = [...items];
  };

  const asked: PermissionRequest[] = [];
  const hosts: ToolHost[] = [];
  const brain: Brain = new Brain({
    config,
    memory,
    recall: new Recall(memory, offlineEmbedder, store, {}),
    web,
    environment: await detectEnvironment(dataDir),
    engine,
    historyFile: join(dataDir, "history.json"),
    exclusionPolicy: policy,
    canPromptOffMachineConsent: false,
    lab: {
      tools: (functions, host) => {
        hosts.push(host);
        return functions;
      },
    },
    emit: (event) => {
      if (event.type !== "permission") return;
      asked.push(event.request);
      brain.answerPermission(event.request.id, "allow");
    },
  });
  cleanups.push(async () => {
    await brain.dispose();
    store.close();
  });
  return { brain, memory, asked, hosts };
}

/** A Brain whose model reads the typed address with read_web_page. */
function reader(): ReturnType<typeof brainWithScript> {
  return brainWithScript(async (tools) => {
    await tools[TOOLS.readWebPage]?.handler({ url: TYPED_URL });
  });
}

/** The questions about reading the typed address, among those put to him. */
function aboutTheAddress(asked: readonly PermissionRequest[]): PermissionRequest[] {
  return asked.filter((request) => `${request.title}\n${request.detail}`.includes(TYPED_URL));
}

async function sendAndSettle(brain: Brain, text: string, options: SendOptions): Promise<void> {
  expect(brain.send(text, options)).toBe(true);
  await brain.whenIdle();
}

describe("a queued job's words count as his only when he typed them", () => {
  it("a job he typed reads the address in it without asking", async () => {
    const { brain, asked } = await reader();
    brain.noteJobWords("job-1", READ_IT);
    await sendAndSettle(brain, READ_IT, { taskId: "queue:job-1" });
    expect(aboutTheAddress(asked)).toEqual([]);
  });

  it("the same text in a job whose words were not noted asks first", async () => {
    const { brain, asked } = await reader();
    await sendAndSettle(brain, READ_IT, { taskId: "queue:job-1" });
    expect(aboutTheAddress(asked)).toHaveLength(1);
  });

  it("another job's words vouch for nothing in this one", async () => {
    const { brain, asked } = await reader();
    brain.noteJobWords("job-other", READ_IT);
    await sendAndSettle(brain, READ_IT, { taskId: "queue:job-1" });
    expect(aboutTheAddress(asked)).toHaveLength(1);
  });

  it("a queued turn with no job id vouches for nothing", async () => {
    const { brain, asked } = await reader();
    await sendAndSettle(brain, READ_IT, { taskId: "queue" });
    expect(aboutTheAddress(asked)).toHaveLength(1);
  });

  it("once a job has ended its words vouch for nothing", async () => {
    const { brain, asked } = await reader();
    brain.noteJobWords("job-1", READ_IT);
    brain.forgetJobWords("job-1");
    await sendAndSettle(brain, READ_IT, { taskId: "queue:job-1" });
    expect(aboutTheAddress(asked)).toHaveLength(1);
  });

  it("chat options cannot make a job's words his", async () => {
    const { brain, asked } = await reader();
    const smuggled = { taskId: "queue:job-1", jobWords: READ_IT, ownerWords: READ_IT };
    await sendAndSettle(brain, READ_IT, smuggled as SendOptions);
    expect(aboutTheAddress(asked)).toHaveLength(1);
    const typed: SendOptions = {
      taskId: "queue:job-1",
      // @ts-expect-error -- his words are never a send option: only the daemon notes a job's.
      ownerWords: READ_IT,
    };
    expect(typed.taskId).toBe("queue:job-1");
  });

  it("a note a job he typed asked for is saved as you told me", async () => {
    const { brain, memory, hosts } = await brainWithScript(async (tools) => {
      await tools[TOOLS.remember]?.handler({ kind: "profile", text: SISTER_MIRA });
    });
    brain.noteJobWords("job-1", REMEMBER_IT);
    await sendAndSettle(brain, REMEMBER_IT, { taskId: "queue:job-1" });
    expect(hosts.at(-1)?.ownerWords?.()).toEqual([REMEMBER_IT]);
    const saved = memory.all().find((m) => m.text === SISTER_MIRA);
    expect(saved?.provenanceClass).toBe("owner_direct");
  });

  it("a note a job asked for, whose words were not noted, is her reading", async () => {
    const { brain, memory, hosts } = await brainWithScript(async (tools) => {
      await tools[TOOLS.remember]?.handler({ kind: "profile", text: SISTER_MIRA });
    });
    await sendAndSettle(brain, REMEMBER_IT, { taskId: "queue:job-1" });
    expect(hosts.at(-1)?.ownerWords?.()).toEqual([]);
    const saved = memory.all().find((m) => m.text === SISTER_MIRA);
    expect(saved?.provenanceClass).toBe("agent_inferred");
  });

  it("dispose forgets every job's words", async () => {
    const { brain } = await reader();
    brain.noteJobWords("job-1", READ_IT);
    brain.noteJobWords("job-2", REMEMBER_IT);
    await brain.dispose();
    const kept = (brain as unknown as { jobWords: Map<string, string> }).jobWords;
    expect(kept.size).toBe(0);
  });
});
