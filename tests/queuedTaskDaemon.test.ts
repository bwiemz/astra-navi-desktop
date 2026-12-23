/**
 * Queued task jobs through the real daemon path (`queue.enqueue` -> `runQueuedTask` ->
 * `sendChat` -> `Brain`), with the model answered by a fake loopback endpoint (no network):
 * a task's reply is its own turn's words only, and a stopped task gives its slot back at
 * once even while the user's own turn is still going.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { registerWorkspaceWorkflowSubsystem } from "../src/core/workflowRunner.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const RPC_CTX: DaemonRpcContext = { emitEvent: () => undefined, principal: "owner" };
type Rpc = (params: Record<string, unknown>, ctx: DaemonRpcContext) => Promise<unknown>;
type Listed = { jobs: { id: string; state: string; output?: unknown; error?: string }[] };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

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
 * A daemon whose model answers a task at once, and holds the user's turn ("USER-HOLD") until
 * `releaseUser()` is called (then says "USER-WORDS ...") or the turn is stopped.
 */
async function startDaemon(): Promise<{
  daemon: AstraDaemon;
  rpc: (name: string) => Rpc;
  releaseUser: () => void;
  /** Every streamed model request: where it went, which model, and the last user text. */
  streamed: { url: string; model: string; user: string }[];
}> {
  const root = await mkdtemp(join(tmpdir(), "astra-queued-task-"));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const workspace = join(root, "workspace");
  const prev = process.env["ASTRA_NAVI_WORKSPACE"];
  process.env["ASTRA_NAVI_WORKSPACE"] = workspace;
  cleanups.push(async () => {
    if (prev === undefined) Reflect.deleteProperty(process.env, "ASTRA_NAVI_WORKSPACE");
    else process.env["ASTRA_NAVI_WORKSPACE"] = prev;
  });
  const streamed: { url: string; model: string; user: string }[] = [];
  let release: () => void = () => undefined;
  const userReleased = new Promise<void>((resolve) => {
    release = resolve;
  });
  const daemon = new AstraDaemon({
    dataDirOverride: join(root, "data"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    fetchImpl: async (input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (!body.includes('"stream":false')) {
        let model: string;
        try {
          model = String((JSON.parse(body) as { model?: unknown }).model ?? "");
        } catch {
          model = "";
        }
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        streamed.push({ url, model, user: lastUserText(body) });
      }
      if (body.includes('"stream":false')) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (lastUserText(body).includes("USER-HOLD")) {
        await new Promise<void>((resolve, reject) => {
          void userReleased.then(resolve);
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("The turn was stopped.", "AbortError")),
            { once: true },
          );
        });
        return sse("[[neutral]] USER-WORDS for the user only.");
      }
      // A task whose first answer claims a sum it never worked out, then works it out
      // when the follow-through check sends it back.
      if (lastUserText(body).includes("called no tool")) {
        return sse("[[neutral]] CORRECTED: worked out properly this time.");
      }
      if (lastUserText(body).includes("18 percent")) {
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
  // Ends a user turn still held when the test finishes.
  cleanups.push(async () => daemon.getBrain()?.interrupt());
  return {
    daemon,
    rpc: (name) => must(daemon.getRegisteredRpcHandler(name), name) as Rpc,
    releaseUser: release,
    streamed,
  };
}

describe("queued task jobs through the daemon", () => {
  it("reply with their own turn's words only, never the user's", async () => {
    const { daemon, rpc, releaseUser } = await startDaemon();
    const brain = must(daemon.getBrain(), "brain");
    brain.send("USER-HOLD what is on today?", { taskId: "default" });

    await rpc("queue.enqueue")({ id: "job-a", title: "a", task: "Summarise the notes" }, RPC_CTX);
    await new Promise((r) => setTimeout(r, 100));
    releaseUser();

    const list = rpc("queue.list");
    await vi.waitFor(
      async () => {
        const job = ((await list({}, RPC_CTX)) as Listed).jobs.find((j) => j.id === "job-a");
        expect(job?.state).toBe("done");
      },
      { timeout: 4_000 },
    );
    const job = ((await list({}, RPC_CTX)) as Listed).jobs.find((j) => j.id === "job-a");
    expect(String(job?.output)).toContain("Task reply.");
    expect(String(job?.output)).not.toContain("USER-WORDS");
  });

  it("give their slots back at once when stopped behind a user turn that is still going", async () => {
    const { daemon, rpc } = await startDaemon();
    const brain = must(daemon.getBrain(), "brain");
    const queue = must(daemon.getAgentQueue(), "agentQueue");
    brain.send("USER-HOLD and keep thinking", { taskId: "default" });

    const held = Array.from({ length: queue.maxConcurrency }, (_, i) => `job-held-${i}`);
    for (const id of held) {
      await rpc("queue.enqueue")({ id, title: id, task: `Task number ${id}` }, RPC_CTX);
    }
    await vi.waitFor(
      async () => {
        expect((await queue.list()).filter((j) => j.state === "running")).toHaveLength(held.length);
      },
      { timeout: 5_000 },
    );
    await rpc("queue.cancel")({ id: must(held[0], "id") }, RPC_CTX);
    await rpc("queue.pause")({ id: must(held[1], "id") }, RPC_CTX);
    for (const id of held.slice(2)) await rpc("queue.cancel")({ id }, RPC_CTX);

    await queue.enqueue({ id: "job-after", title: "after", run: async () => "ran" });
    await vi.waitFor(
      async () =>
        expect((await queue.list()).find((j) => j.id === "job-after")?.state).toBe("done"),
      { timeout: 5_000 },
    );
  });

  it("ask before running a task again once it was stopped partway", async () => {
    const { daemon, rpc, releaseUser } = await startDaemon();
    const brain = must(daemon.getBrain(), "brain");
    brain.send("USER-HOLD one moment", { taskId: "default" });
    await rpc("queue.enqueue")({ id: "job-t", title: "t", task: "Email the notes" }, RPC_CTX);
    await new Promise((r) => setTimeout(r, 50));
    await rpc("queue.pause")({ id: "job-t" }, RPC_CTX);

    const asked = (await rpc("queue.resume")({ id: "job-t" }, RPC_CTX)) as {
      state: string;
      note?: string;
    };
    expect(asked.state).toBe("waiting_approval");
    expect(asked.note).toMatch(/may repeat that work/);

    releaseUser();
    await rpc("queue.resume")({ id: "job-t" }, RPC_CTX);
    const list = rpc("queue.list");
    await vi.waitFor(
      async () => {
        const job = ((await list({}, RPC_CTX)) as Listed).jobs.find((j) => j.id === "job-t");
        expect(job?.state).toBe("done");
      },
      { timeout: 4_000 },
    );
  });

  it("wait for the turn that corrects a false claim, and report what it says", async () => {
    const { rpc } = await startDaemon();
    await rpc("queue.enqueue")(
      { id: "job-sum", title: "sum", task: "What is 18 percent of 240?" },
      RPC_CTX,
    );
    const list = rpc("queue.list");
    await vi.waitFor(
      async () => {
        const job = ((await list({}, RPC_CTX)) as Listed).jobs.find((j) => j.id === "job-sum");
        expect(job?.state).toBe("done");
      },
      { timeout: 4_000 },
    );
    const job = ((await list({}, RPC_CTX)) as Listed).jobs.find((j) => j.id === "job-sum");
    expect(String(job?.output)).toContain("CORRECTED");
  });

  it("send the correction of a one-off --model turn to that same model, not the task's", async () => {
    const { daemon, streamed } = await startDaemon();
    await daemon.getConfigStore().update({
      providers: {
        ...daemon.getConfigStore().value.providers,
        openai: {
          enabled: true,
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4.1",
          apiKey: "sk-queued-task-test-1234567890",
        },
      },
    });
    daemon.syncRoutingAndOfflineFromConfig();

    const res = await daemon.sendChat({
      text: "What is 18 percent of 240?",
      modelOverride: "openai:gpt-4.1",
      cloudConsent: true,
    });

    expect(res.reply).toContain("CORRECTED");
    const correction = streamed.filter((r) => r.user.includes("called no tool"));
    expect(correction.length).toBeGreaterThan(0);
    for (const request of correction) {
      expect(request.url.startsWith("https://api.openai.com/")).toBe(true);
      expect(request.model).toBe("gpt-4.1");
    }
    // Nothing of this message went to the task's own (local) model.
    expect(streamed.filter((r) => r.url.includes("127.0.0.1:11434"))).toEqual([]);
  });
});
