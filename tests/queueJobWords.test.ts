/**
 * Which words in a queued background job are his (G13): only a job the daemon marked as typed
 * by its owner vouches for the addresses in it and makes a note "you told me". Any other queued
 * text vouches for nothing, whoever queued it, however it is worded.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.ts";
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
import { HER_COMMAND_ENV } from "../src/core/shell.ts";
import { HerStore } from "../src/core/store.ts";
import { registerWorkspaceWorkflowSubsystem } from "../src/core/workflowRunner.ts";
import type { DaemonIpcClient, DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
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

// ---- Through the daemon: who queued the job decides whether its words are his ----

const OWNER = "owner";
const asCaller = (principal?: string): DaemonRpcContext => ({
  emitEvent: () => undefined,
  ...(principal !== undefined ? { principal } : {}),
});
type Rpc = (params: Record<string, unknown>, ctx: DaemonRpcContext) => Promise<unknown>;
type Listed = { jobs: { id: string; state: string; output?: unknown; payload?: unknown }[] };

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

/** The text of the last user message in an OpenAI-style request body. */
function lastUserText(body: string): string {
  try {
    const parsed = JSON.parse(body) as { messages?: { role?: string; content?: unknown }[] };
    const users = (parsed.messages ?? []).filter((m) => m.role === "user");
    return JSON.stringify(users[users.length - 1]?.content ?? "");
  } catch {
    return "";
  }
}

function sse(text: string): Response {
  const chunk = JSON.stringify({ choices: [{ delta: { content: text } }] });
  return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/**
 * A daemon whose owner is `owner`, with a loopback model: "HOLD-TASK" waits until its turn is
 * stopped, "18 percent" claims a sum it never worked out (so the follow-through check sends it
 * back once), and anything else is answered at once. Each streamed request's user text is kept.
 */
async function startDaemon(dataDir: string): Promise<{
  daemon: AstraDaemon;
  rpc: (name: string) => Rpc;
  streamed: string[];
}> {
  const prev = process.env["ASTRA_NAVI_WORKSPACE"];
  process.env["ASTRA_NAVI_WORKSPACE"] = join(dataDir, "..", "workspace");
  cleanups.push(async () => {
    if (prev === undefined) Reflect.deleteProperty(process.env, "ASTRA_NAVI_WORKSPACE");
    else process.env["ASTRA_NAVI_WORKSPACE"] = prev;
  });
  const streamed: string[] = [];
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    principal: OWNER,
    startIpcServer: false,
    skipBackgroundTimers: true,
    fetchImpl: async (_input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (body.includes('"stream":false')) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const user = lastUserText(body);
      streamed.push(user);
      if (user.includes("HOLD-TASK")) {
        await new Promise<void>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("The turn was stopped.", "AbortError")),
            { once: true },
          );
        });
      }
      if (user.includes("called no tool")) {
        return sse("[[neutral]] CORRECTED: worked out properly this time.");
      }
      if (user.includes("18 percent")) {
        return sse("[[happy]] Let me calculate that for you. 18% of 240 is 44.");
      }
      return sse("[[neutral]] Task reply.");
    },
  });
  registerWorkspaceWorkflowSubsystem(daemon);
  cleanups.push(() => daemon.stop());
  await daemon.start();
  await daemon.getConfigStore().update({
    inference: {
      provider: "openai-compatible",
      preset: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "test-model",
      apiKey: "",
    },
  });
  await daemon.getEngine()?.setInferenceBackend(daemon.getConfigStore().value.inference);
  daemon.syncRoutingAndOfflineFromConfig();
  return {
    daemon,
    rpc: (name) => must(daemon.getRegisteredRpcHandler(name), name) as Rpc,
    streamed,
  };
}

async function freshDataDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "astra-job-words-daemon-"));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  return join(root, "data");
}

async function listed(rpc: (name: string) => Rpc, id: string): Promise<Listed["jobs"][number]> {
  const { jobs } = (await rpc("queue.list")({}, asCaller(OWNER))) as Listed;
  return must(
    jobs.find((j) => j.id === id),
    id,
  );
}

async function ended(rpc: (name: string) => Rpc, id: string): Promise<Listed["jobs"][number]> {
  await vi.waitFor(
    async () => expect(["done", "failed", "cancelled"]).toContain((await listed(rpc, id)).state),
    { timeout: 4_000 },
  );
  return listed(rpc, id);
}

describe("a queued job is his only when the daemon's owner queued it", () => {
  it("the owner's task is his: noted for its turn, and marked on the job", async () => {
    const { daemon, rpc } = await startDaemon(await freshDataDir());
    const brain = must(daemon.getBrain(), "brain");
    const noted = vi.spyOn(brain, "noteJobWords");
    await rpc("queue.enqueue")({ id: "job-mine", title: "mine", task: READ_IT }, asCaller(OWNER));
    expect((await ended(rpc, "job-mine")).state).toBe("done");
    expect(noted.mock.calls).toEqual([["job-mine", READ_IT]]);
    expect((await listed(rpc, "job-mine")).payload).toMatchObject({ taskBy: "owner" });
  });

  it("a caller's params cannot mark a job his, nor can a caller who is not the owner (C3)", async () => {
    const { daemon, rpc } = await startDaemon(await freshDataDir());
    const noted = vi.spyOn(must(daemon.getBrain(), "brain"), "noteJobWords");
    const smuggled = { title: "smuggled", task: READ_IT, taskBy: "owner" };
    await rpc("queue.enqueue")({ ...smuggled, id: "job-client" }, asCaller("client:abc"));
    await rpc("queue.enqueue")({ ...smuggled, id: "job-nobody" }, asCaller());
    for (const id of ["job-client", "job-nobody"]) {
      expect((await ended(rpc, id)).state).toBe("done");
      expect((await listed(rpc, id)).payload).not.toHaveProperty("taskBy");
    }
    expect(noted).not.toHaveBeenCalled();
  });

  it("notHis lowers even the owner's job (C4)", async () => {
    const { daemon, rpc } = await startDaemon(await freshDataDir());
    const noted = vi.spyOn(must(daemon.getBrain(), "brain"), "noteJobWords");
    await rpc("queue.enqueue")(
      { id: "job-hers", title: "hers", task: READ_IT, notHis: true },
      asCaller(OWNER),
    );
    expect((await ended(rpc, "job-hers")).state).toBe("done");
    expect((await listed(rpc, "job-hers")).payload).not.toHaveProperty("taskBy");
    expect(noted).not.toHaveBeenCalled();
  });

  it("a restart keeps the mark: his job resumes as his, an unmarked one vouches nothing (Q2)", async () => {
    const dataDir = await freshDataDir();
    const first = await startDaemon(dataDir);
    const waiting = { title: "later", task: READ_IT, requiresApproval: true };
    await first.rpc("queue.enqueue")({ ...waiting, id: "job-mine" }, asCaller(OWNER));
    await first.rpc("queue.enqueue")({ ...waiting, id: "job-theirs" }, asCaller("client:abc"));
    expect((await listed(first.rpc, "job-mine")).state).toBe("waiting_approval");
    await first.daemon.stop();

    const second = await startDaemon(dataDir);
    const reran = vi.spyOn(second.daemon, "runQueuedTask").mockResolvedValue("ran again");
    const queue = must(second.daemon.getAgentQueue(), "agentQueue");
    await queue.resume("job-mine");
    await queue.resume("job-theirs");
    expect((await ended(second.rpc, "job-mine")).state).toBe("done");
    expect((await ended(second.rpc, "job-theirs")).state).toBe("done");
    const wordsOf = (id: string): unknown => reran.mock.calls.find((c) => c[2] === id)?.[4];
    expect(wordsOf("job-mine")).toBe("his");
    expect(wordsOf("job-theirs")).toBe("not-his");
  });

  it("his words last through the correction of a queued reply, and are forgotten after (C1)", async () => {
    const { daemon, rpc, streamed } = await startDaemon(await freshDataDir());
    const brain = must(daemon.getBrain(), "brain");
    const streamedWhenForgotten: number[] = [];
    const forget = brain.forgetJobWords.bind(brain);
    const forgot = vi.spyOn(brain, "forgetJobWords").mockImplementation((jobId) => {
      streamedWhenForgotten.push(streamed.length);
      forget(jobId);
    });
    const task = "What is 18 percent of 240?";
    await rpc("queue.enqueue")({ id: "job-sum", title: "sum", task }, asCaller(OWNER));
    const job = await ended(rpc, "job-sum");
    expect(String(job.output)).toContain("CORRECTED");
    expect(forgot.mock.calls).toEqual([["job-sum"]]);
    const correction = streamed.findIndex((user) => user.includes("called no tool"));
    expect(correction).toBeGreaterThan(0);
    expect(streamedWhenForgotten[0]).toBeGreaterThan(correction);
  });

  it("his words are forgotten when the job is stopped, or runs out of time (C2)", async () => {
    const { daemon, rpc, streamed } = await startDaemon(await freshDataDir());
    const brain = must(daemon.getBrain(), "brain");
    const forgot = vi.spyOn(brain, "forgetJobWords");
    await rpc("queue.enqueue")(
      { id: "job-stop", title: "stop", task: `HOLD-TASK ${READ_IT}` },
      asCaller(OWNER),
    );
    await vi.waitFor(() => expect(streamed.some((u) => u.includes("HOLD-TASK"))).toBe(true), {
      timeout: 4_000,
    });
    await rpc("queue.cancel")({ id: "job-stop" }, asCaller(OWNER));
    expect((await ended(rpc, "job-stop")).state).toBe("cancelled");
    await vi.waitFor(() => expect(forgot).toHaveBeenCalledWith("job-stop"), { timeout: 4_000 });

    await rpc("queue.enqueue")(
      { id: "job-late", title: "late", task: `HOLD-TASK ${READ_IT}`, timeoutMs: 300 },
      asCaller(OWNER),
    );
    expect((await ended(rpc, "job-late")).state).toBe("failed");
    await vi.waitFor(() => expect(forgot).toHaveBeenCalledWith("job-late"), { timeout: 4_000 });
  });

  it("a job refused before its turn begins notes nothing (C2)", async () => {
    const { daemon, rpc } = await startDaemon(await freshDataDir());
    const brain = must(daemon.getBrain(), "brain");
    const noted = vi.spyOn(brain, "noteJobWords");
    await daemon.getConfigStore().update({ handsOff: true });
    await rpc("queue.enqueue")({ id: "job-off", title: "off", task: READ_IT }, asCaller(OWNER));
    expect((await ended(rpc, "job-off")).state).toBe("failed");
    expect(noted).not.toHaveBeenCalled();
  });
});

// ---- Her own `astra queue enqueue` (run through her shell) never queues words as his ----

/** What `astra queue enqueue` sends the daemon, with `ASTRA_NAVI_HER_COMMAND` set or not. */
async function enqueueSent(herCommand: boolean): Promise<Record<string, unknown>> {
  const prev = process.env[HER_COMMAND_ENV];
  if (herCommand) process.env[HER_COMMAND_ENV] = "1";
  else Reflect.deleteProperty(process.env, HER_COMMAND_ENV);
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const client = {
    connect: async () => undefined,
    close: async () => undefined,
    call: async (method: string, params: Record<string, unknown> = {}) => {
      sent.push({ method, params });
      return { id: "job-cli", title: "T", state: "queued" };
    },
  };
  try {
    const code = await runCli(["queue", "enqueue", "T", "--task", READ_IT, "--json"], {
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
      createClient: () => client as unknown as DaemonIpcClient,
    });
    expect(code).toBe(0);
  } finally {
    if (prev === undefined) Reflect.deleteProperty(process.env, HER_COMMAND_ENV);
    else process.env[HER_COMMAND_ENV] = prev;
  }
  return must(
    sent.find((s) => s.method === "queue.enqueue"),
    "queue.enqueue call",
  ).params;
}

describe("astra queue enqueue", () => {
  it("run in a command she started, says the words are not his (C4)", async () => {
    expect(await enqueueSent(true)).toMatchObject({ task: READ_IT, notHis: true });
  });

  it("typed by him, adds nothing: the daemon decides from who is asking", async () => {
    const params = await enqueueSent(false);
    expect(params).toMatchObject({ task: READ_IT });
    expect(params).not.toHaveProperty("notHis");
  });
});
