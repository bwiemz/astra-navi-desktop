/**
 * D1: his words as he taught them reach her prompt, and the message as it would read without
 * them (`heardRaw`) stays beside it in the record. Every check that acts on his words without
 * the model reads the raw form: the hold's settle, her "carry on" offer, and the daemon's fast
 * commands. Each case has a control that carries no `heardRaw`.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { forShow, type TurnTrace } from "../src/core/trace.ts";
import { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";
import type { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { fakeHoldTimers } from "./helpers/fakeHoldTimers.ts";
import { expectNoThrownErrors, scriptedBrain } from "./helpers/scriptedBrain.ts";
import { testLimit } from "./helpers/testLimit.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  expectNoThrownErrors();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  return dir;
}

const settledHow = (events: BrainEvent[]): string[] =>
  events.flatMap((event) =>
    event.type === "hold" && event.state === "settled" ? [event.how] : [],
  );

describe("the record and her prompt", () => {
  it("keeps the corrected words in her prompt and both forms in the record", async () => {
    const s = await scriptedBrain(await tempDir("astra-vocab-brain-"), { budgets: false });
    s.script.reply = (prompt) => prompt.say("[[neutral]] Two.");
    s.brain.send("what's open on NSL", { spoken: true, heardRaw: "what's open on en es el" });
    await s.brain.whenIdle();
    expect(s.prompts[0]?.text).toContain("NSL");
    expect(s.prompts[0]?.text).not.toContain("en es el");
    expect(s.traces[0]?.said).toBe("what's open on NSL");
    expect(s.traces[0]?.heardRaw).toBe("what's open on en es el");
    await s.brain.dispose();
  });

  it("control: no heardRaw, no key in the record", async () => {
    const s = await scriptedBrain(await tempDir("astra-vocab-brain-"), { budgets: false });
    s.script.reply = (prompt) => prompt.say("[[neutral]] Two.");
    s.brain.send("what's open on NSL", { spoken: true });
    await s.brain.whenIdle();
    expect(s.traces[0]).not.toHaveProperty("heardRaw");
    await s.brain.dispose();
  });

  it("the page's records hold no heardRaw key and none of the raw text", () => {
    const record: TurnTrace = {
      at: "2026-12-15T01:00:00.000Z",
      kind: "user",
      said: "open NSL",
      heardRaw: "open en es el",
      spoken: true,
      brain: "Small",
      offered: [],
      calls: [],
      reply: "Done.",
      checks: [],
      withheld: false,
      ms: { whole: 10, firstWord: 5 },
      tokens: { read: 1, written: 1, held: 1 },
    };
    const shown = forShow([record]);
    expect(shown[0]).not.toHaveProperty("heardRaw");
    expect(JSON.stringify(shown)).not.toContain("en es el");
  });
});

describe("the hold's settle reads his raw words", () => {
  async function heldWork(): Promise<Awaited<ReturnType<typeof scriptedBrain>>> {
    const s = await scriptedBrain(await tempDir("astra-vocab-hold-"), {
      budgets: false,
      holdTimers: fakeHoldTimers(),
    });
    s.script.reply = async (prompt, n) => {
      if (n === 1) {
        await new Promise<void>((resolve) => {
          if (prompt.signal.aborted) resolve();
          else prompt.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return;
      }
      prompt.say("[[neutral]] Which one?");
    };
    s.brain.send("Tidy my downloads folder.", { spoken: true });
    await vi.waitFor(() => expect(s.prompts).toHaveLength(1));
    expect(s.brain.holdForWords()).toBe("held");
    return s;
  }

  it("'keep going' taught from 'keep goin' is an edit, not a release", async () => {
    const s = await heldWork();
    const options = { heardRaw: "keep goin" };
    expect(s.brain.holdSettleFor("keep going", options)).toBe("edit");
    s.brain.send("keep going", { spoken: true, ...options });
    await s.brain.whenIdle();
    expect(settledHow(s.events)).toEqual(["edit"]);
    await s.brain.dispose();
  });

  it("control: the same words with no heardRaw release it", async () => {
    const s = await heldWork();
    expect(s.brain.holdSettleFor("keep going")).toBe("released");
    s.brain.send("keep going", { spoken: true });
    expect(settledHow(s.events)).toEqual(["words"]);
    s.brain.interrupt();
    await s.brain.whenIdle();
    await s.brain.dispose();
  });

  it("on an audio-tainted turn it reads the message text, not heardRaw (R6)", async () => {
    const s = await heldWork();
    const wrapped = "[heard audio, not his typed words] something indistinct";
    expect(s.brain.holdSettleFor(wrapped, { audioTaint: true, heardRaw: "keep going" })).toBe(
      "edit",
    );
    // Control: without the taint the same heardRaw is read, and it releases.
    expect(s.brain.holdSettleFor(wrapped, { heardRaw: "keep going" })).toBe("released");
    s.brain.interrupt();
    await s.brain.whenIdle();
    await s.brain.dispose();
  });
});

describe("her offer to carry on reads his raw words", () => {
  async function afterOffer(first: { heardRaw?: string }): Promise<{
    startedByFirst: string[];
    started: string[];
  }> {
    const dir = await tempDir("astra-vocab-offer-");
    await mkdir(join(dir, "workspace"), { recursive: true });
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();
    const started: string[] = [];
    const session = {
      prompt: (_text: string, opts: { onTextChunk?: (chunk: string) => void }): Promise<string> => {
        opts.onTextChunk?.("[[neutral]] Okay.");
        return Promise.resolve("");
      },
      decide: () => Promise.resolve({ claimed: { value: 0 } }),
    };
    const engine = new Proxy(
      {
        getHistory: () => [],
        session: () => Promise.resolve(session),
        meter: () => null,
      } as Record<string, unknown>,
      {
        get: (target, key: string) =>
          key === "then" ? undefined : (target[key] ?? ((): undefined => undefined)),
      },
    );
    const environment: EnvironmentFacts = {
      userName: "tester",
      home: dir,
      workspace: join(dir, "workspace"),
      osName: "Linux",
      desktop: "KDE Plasma",
      commands: new Set(),
    };
    const brain = new Brain({
      config,
      memory,
      environment,
      engine: engine as unknown as LocalEngine,
      historyFile: join(dir, "conversation.json"),
      continueInBackground: {
        ready: () => true,
        start: (job: { words: string }) => {
          started.push(job.words);
          return Promise.resolve({ id: "job-1", title: "Carry on" });
        },
      },
      emit: () => undefined,
    });
    cleanups.push(() => brain.dispose());
    Reflect.set(brain, "pendingOffer", {
      words: "tidy the downloads",
      done: "",
      endedAt: Date.now(),
      taint: (Reflect.get(brain, "taintSnapshot") as () => unknown).call(brain),
      after: 0,
    });
    brain.send("carry on", first);
    await brain.whenIdle();
    return { startedByFirst: [...started], started };
  }

  it("'carry on' taught from 'carry ion' starts no job", async () => {
    const result = await afterOffer({ heardRaw: "carry ion" });
    expect(result.startedByFirst).toEqual([]);
  });

  it("control: the same words with no heardRaw start it", async () => {
    const result = await afterOffer({});
    expect(result.startedByFirst).toEqual(["tidy the downloads"]);
  });
});

describe("the attached client's chat.send payload", () => {
  function clientWithCalls(): { client: AttachedDaemonClient; calls: Record<string, unknown>[] } {
    const calls: Record<string, unknown>[] = [];
    const ipc = {
      call: vi.fn((method: string, params: Record<string, unknown>) => {
        if (method === "chat.send") calls.push(params);
        return Promise.resolve({ ok: true, taskId: "default", reply: "" });
      }),
    } as unknown as DaemonIpcClient;
    return { client: new AttachedDaemonClient({ createClient: () => ipc }), calls };
  }

  it("carries heardRaw when it is given, and no key otherwise", async () => {
    const { client, calls } = clientWithCalls();
    await client.sendChat({ text: "open on NSL", spoken: true, heardRaw: "open on en es el" });
    await client.sendChat({ text: "open on NSL", spoken: true });
    expect(calls).toEqual([
      { text: "open on NSL", spoken: true, heardRaw: "open on en es el" },
      { text: "open on NSL", spoken: true },
    ]);
  });
});

describe("her queued path (sendChat) and his raw words", () => {
  let root: string;
  let prevKeyring: string | undefined;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "astra-vocab-daemon-"));
    prevKeyring = process.env["ASTRA_NAVI_NO_OS_KEYRING"];
    process.env["ASTRA_NAVI_NO_OS_KEYRING"] = "1";
    cleanups.push(() => {
      if (prevKeyring === undefined)
        Reflect.deleteProperty(process.env, "ASTRA_NAVI_NO_OS_KEYRING");
      else process.env["ASTRA_NAVI_NO_OS_KEYRING"] = prevKeyring;
      return rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    });
  });

  async function startDaemon(): Promise<AstraDaemon> {
    const sse = JSON.stringify({ choices: [{ delta: { content: "[[neutral]] Heard." } }] });
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: join(root, "workspace"),
      cacheDirOverride: join(root, "cache"),
      socketPath: join(root, "daemon.sock"),
      tokenFile: join(root, "daemon.token"),
      principal: "test",
      skipBackgroundTimers: true,
      encryptionPassphrase: "vocabulary-brain-test-passphrase",
      fetchImpl: async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (body.includes('"stream":false')) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(`data: ${sse}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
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
    return daemon;
  }

  it(
    "'undo that' taught from 'undo dat' runs no fast command and reaches the brain",
    async () => {
      const daemon = await startDaemon();
      const brain = daemon.getBrain();
      if (!brain) throw new Error("no brain");
      const send = vi.spyOn(brain, "send");
      await daemon.sendChat({ text: "undo that", spoken: true, heardRaw: "undo dat" });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[0]).toBe("undo that");
      expect(send.mock.calls[0]?.[1]).toMatchObject({ heardRaw: "undo dat" });
    },
    testLimit(30_000),
  );

  it(
    "control: the same words with no heardRaw are the fast command and never reach the brain",
    async () => {
      const daemon = await startDaemon();
      const brain = daemon.getBrain();
      if (!brain) throw new Error("no brain");
      const send = vi.spyOn(brain, "send");
      await daemon.sendChat({ text: "undo that", spoken: true });
      expect(send).not.toHaveBeenCalled();
    },
    testLimit(30_000),
  );

  it(
    "the pointer text goes on heardRaw as it goes on the text",
    async () => {
      const daemon = await startDaemon();
      const brain = daemon.getBrain();
      if (!brain) throw new Error("no brain");
      const send = vi.spyOn(brain, "send");
      const pointerContext = "Pointing at: the Invoices folder";
      await daemon.sendChat({
        text: "tell me about NSL",
        spoken: true,
        heardRaw: "tell me about en es el",
        pointerContext,
      });
      const sentText = send.mock.calls[0]?.[0] ?? "";
      const options = send.mock.calls[0]?.[1];
      expect(sentText).toMatch(/^tell me about NSL\n.+/s);
      const appended = sentText.slice("tell me about NSL".length);
      expect(options?.heardRaw).toBe(`tell me about en es el${appended}`);
    },
    testLimit(30_000),
  );

  it(
    "a turn with no heardRaw has no key in its brain options",
    async () => {
      const daemon = await startDaemon();
      const brain = daemon.getBrain();
      if (!brain) throw new Error("no brain");
      const send = vi.spyOn(brain, "send");
      await daemon.sendChat({ text: "tell me a story", spoken: true });
      expect(send.mock.calls[0]?.[1]).not.toHaveProperty("heardRaw");
    },
    testLimit(30_000),
  );
});
