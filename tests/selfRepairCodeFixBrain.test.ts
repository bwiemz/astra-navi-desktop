import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { spawnSync, type spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GemmaChatWrapper, Llama3_1ChatWrapper, QwenChatWrapper } from "node-llama-cpp";
import {
  answerFirstWrapper,
  handleRequest,
  promptOptions,
  type ChildModel,
} from "../src/core/selfRepair/codeFix/brainChild.ts";
import {
  BRAIN_CHILD_ENTRY,
  managedServerBrain,
  startChildBrain,
} from "../src/core/selfRepair/codeFix/brainHost.ts";
import {
  CONTEXT_RESERVE_BYTES,
  listFixBrainCandidates,
  pickFixBrain,
  type FixBrainCandidate,
} from "../src/core/selfRepair/codeFix/brainPick.ts";
import { REPO_ROOT } from "./helpers/moduleGraph.ts";

const GIB = 1024 ** 3;
const cand = (label: string, gib: number): FixBrainCandidate => ({
  label,
  path: `/m/${label}.gguf`,
  sizeBytes: gib * GIB,
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("pickFixBrain", () => {
  it("takes the biggest that fits within free VRAM x 0.9 after overhead", () => {
    const picked = pickFixBrain(
      [cand("six", 6), cand("seventeen", 17), cand("twenty", 20)],
      24 * GIB,
    );
    expect(picked?.label).toBe("seventeen");
    // 17 GiB * 1.1 + 1.5 GiB reserve = 20.2 GiB <= 21.6 GiB; 20 GiB * 1.1 + 1.5 = 23.5 GiB is not.
    expect(CONTEXT_RESERVE_BYTES).toBe(1.5 * GIB);
  });

  it("gives ties to the first in the list", () => {
    expect(pickFixBrain([cand("a", 5), cand("b", 5)], 24 * GIB)?.label).toBe("a");
  });

  it("is null when nothing fits or VRAM is unknown", () => {
    expect(pickFixBrain([cand("big", 20)], 8 * GIB)).toBeNull();
    expect(pickFixBrain([cand("small", 1)], null)).toBeNull();
    expect(pickFixBrain([], 24 * GIB)).toBeNull();
  });
});

describe("listFixBrainCandidates", () => {
  it("lists downloaded catalog brains and on-disk custom brains, never mmproj files", () => {
    const dir = mkdtempSync(join(tmpdir(), "fixbrain-"));
    dirs.push(dir);
    // A sparse file: the right length for the catalog check, no real disk used.
    const sparse = join(dir, "Qwen3.5-4B-Q4_K_M.gguf");
    writeFileSync(sparse, "");
    truncateSync(sparse, 2_740_937_888);
    writeFileSync(join(dir, "Qwen3.5-9B-Q4_K_M.gguf"), "cut off download");
    const custom = {
      list: () => ({
        activeCustomBrainId: null,
        models: [
          {
            entry: {
              id: "mine",
              label: "Mine",
              kind: "local-gguf",
              localPath: "/c/mine.gguf",
              sizeBytes: 7 * GIB,
            },
            onDisk: true,
            missingShards: [],
          },
          {
            entry: {
              id: "gone",
              label: "Gone",
              kind: "local-gguf",
              localPath: "/c/gone.gguf",
              sizeBytes: 3 * GIB,
            },
            onDisk: false,
            missingShards: ["gone.gguf"],
          },
          {
            entry: {
              id: "proj",
              label: "Proj",
              kind: "local-gguf",
              localPath: "/c/x-mmproj-F16.gguf",
              sizeBytes: GIB,
            },
            onDisk: true,
            missingShards: [],
          },
          {
            entry: { id: "srv", label: "Srv", kind: "enterprise-openai", sizeBytes: 0 },
            onDisk: true,
            missingShards: [],
          },
        ],
      }),
    } as unknown as Parameters<typeof listFixBrainCandidates>[1];
    const found = listFixBrainCandidates(dir, custom);
    expect(found.map((c) => c.label)).toEqual(["Small (Qwen3.5 4B)", "Mine"]);
    expect(found[0]?.sizeBytes).toBe(2_740_937_888);
    expect(found[1]).toEqual({ label: "Mine", path: "/c/mine.gguf", sizeBytes: 7 * GIB });
  });
});

function fakeModel(impl?: ChildModel["complete"]): ChildModel {
  return { complete: impl ?? (async () => '{"ok":true}') };
}

describe("handleRequest", () => {
  it("answers with the fake model's JSON and reports errors per id", async () => {
    const seen: unknown[] = [];
    const model = fakeModel(async (req) => {
      seen.push(req);
      if (req.user === "boom") throw new Error("model fell over");
      return '{"edits":[]}';
    });
    const ok = JSON.parse(
      await handleRequest(
        model,
        JSON.stringify({
          id: "1",
          system: "s",
          user: "u",
          schema: { type: "object" },
          maxTokens: 50,
        }),
      ),
    ) as Record<string, unknown>;
    expect(ok).toEqual({ id: "1", text: '{"edits":[]}' });
    expect(seen[0]).toMatchObject({
      system: "s",
      user: "u",
      maxTokens: 50,
      schema: { type: "object" },
    });
    const bad = JSON.parse(
      await handleRequest(
        model,
        JSON.stringify({ id: "2", system: "s", user: "boom", schema: {}, maxTokens: 5 }),
      ),
    ) as Record<string, unknown>;
    expect(bad).toEqual({ id: "2", error: "model fell over" });
    const junk = JSON.parse(await handleRequest(model, "not json")) as Record<string, unknown>;
    expect(junk.error).toMatch(/bad request/);
  });

  it("passes a request's temperature to the model, 0 when it names none, and refuses a bad one", async () => {
    const seen: number[] = [];
    const model = fakeModel(async (req) => {
      seen.push(req.temperature);
      return "{}";
    });
    const line = (extra: Record<string, unknown>): string =>
      JSON.stringify({ id: "t", system: "s", user: "u", schema: {}, maxTokens: 5, ...extra });
    expect(await handleRequest(model, line({ temperature: 0.4 }))).toBe('{"id":"t","text":"{}"}');
    expect(await handleRequest(model, line({}))).toBe('{"id":"t","text":"{}"}');
    expect(seen).toEqual([0.4, 0]);
    for (const temperature of ["0.4", -0.1, 2.5, null]) {
      const reply = JSON.parse(await handleRequest(model, line({ temperature }))) as {
        error?: string;
      };
      expect(reply.error).toBe("bad request: wrong fields");
    }
    expect(seen).toHaveLength(2);
  });

  it("passes a request's seed to the model, none when it names none, and refuses a bad one (R61)", async () => {
    const seen: (number | undefined)[] = [];
    const model = fakeModel(async (req) => {
      seen.push(req.seed);
      return "{}";
    });
    const line = (extra: Record<string, unknown>): string =>
      JSON.stringify({ id: "t", system: "s", user: "u", schema: {}, maxTokens: 5, ...extra });
    expect(await handleRequest(model, line({ seed: 123_456 }))).toBe('{"id":"t","text":"{}"}');
    expect(await handleRequest(model, line({ seed: 0 }))).toBe('{"id":"t","text":"{}"}');
    expect(await handleRequest(model, line({ seed: 2 ** 32 - 1 }))).toBe('{"id":"t","text":"{}"}');
    expect(await handleRequest(model, line({}))).toBe('{"id":"t","text":"{}"}');
    expect(seen).toEqual([123_456, 0, 2 ** 32 - 1, undefined]);
    for (const seed of ["1", -1, 1.5, 2 ** 32, null]) {
      const reply = JSON.parse(await handleRequest(model, line({ seed }))) as { error?: string };
      expect(reply.error).toBe("bad request: wrong fields");
    }
    expect(seen).toHaveLength(4);
  });

  it("stops generating on cancel and answers nothing for that id", async () => {
    const controllers = new Map<string, AbortController>();
    let sawAbort = false;
    const model = fakeModel(
      (req) =>
        new Promise<string>((_resolve, reject) => {
          req.signal.addEventListener("abort", () => {
            sawAbort = true;
            reject(new Error("aborted"));
          });
        }),
    );
    const pending = handleRequest(
      model,
      JSON.stringify({ id: "7", system: "", user: "u", schema: {}, maxTokens: 5 }),
      controllers,
    );
    expect(await handleRequest(model, JSON.stringify({ id: "7", cancel: true }), controllers)).toBe(
      "",
    );
    expect(await pending).toBe("");
    expect(sawAbort).toBe(true);
    expect(controllers.size).toBe(0);
  });

  it("is safe to import, and runs as the program even through a symlinked path", () => {
    const dir = mkdtempSync(join(tmpdir(), "fixbrain-link-"));
    dirs.push(dir);
    const link = join(dir, "link");
    symlinkSync(join(REPO_ROOT, "src/core/selfRepair/codeFix"), link);
    // No model argument: the program prints usage and exits 2 before any model is loaded. A no-op
    // child (guard false) would exit 0 silently.
    const run = spawnSync(process.execPath, [join(link, "brainChild.ts")], { encoding: "utf8" });
    expect(run.stderr).toMatch(/usage: brainChild\.ts/);
    expect(run.status).toBe(2);
  });
});

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed: string[] = [];
  autoExit = true;
  kill(signal: string): boolean {
    this.killed.push(signal);
    if (this.autoExit || signal === "SIGKILL")
      queueMicrotask(() => this.emit("exit", null, signal));
    return true;
  }
}

function startWith(child: FakeChild) {
  const calls: unknown[][] = [];
  const spawnImpl = ((...args: unknown[]) => {
    calls.push(args);
    return child;
  }) as unknown as typeof spawn;
  const lines: Record<string, unknown>[] = [];
  let buf = "";
  child.stdin.on("data", (d: Buffer) => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buf.slice(0, i)) as Record<string, unknown>);
      buf = buf.slice(i + 1);
    }
  });
  const brain = startChildBrain({
    nodeBinary: "/usr/bin/node",
    checkoutRoot: "/repo",
    candidate: cand("m", 5),
    spawnImpl,
  });
  return { brain, calls, lines };
}
const tick = () => new Promise((r) => setTimeout(r, 5));
const req = (signal = new AbortController().signal) => ({
  system: "s",
  user: "u",
  schema: { type: "object" },
  maxTokens: 9,
  signal,
});

describe("the child's chat wrapper and prompt options (R57)", () => {
  it("a Qwen model gets a Qwen wrapper of its variation that discourages thinking", () => {
    for (const variation of ["3", "3.5"] as const) {
      const resolved = new QwenChatWrapper({ variation });
      const chosen = answerFirstWrapper<object>(resolved, QwenChatWrapper);
      expect(chosen).toBeInstanceOf(QwenChatWrapper);
      expect(chosen).not.toBe(resolved);
      expect(chosen).toMatchObject({ variation, thoughts: "discourage" });
    }
  });

  it("any other model keeps the wrapper it resolved to", () => {
    for (const resolved of [new Llama3_1ChatWrapper(), new GemmaChatWrapper()]) {
      expect(answerFirstWrapper<object>(resolved, QwenChatWrapper)).toBe(resolved);
    }
  });

  it("asks with no thought budget, at the request's temperature", () => {
    const signal = new AbortController().signal;
    const grammar = { g: 1 };
    expect(promptOptions({ maxTokens: 9, temperature: 0.4, signal }, grammar)).toEqual({
      grammar,
      maxTokens: 9,
      temperature: 0.4,
      signal,
      budgets: { thoughtTokens: 0 },
    });
    // A seed rides in session.prompt's own seed option (R61).
    expect(promptOptions({ maxTokens: 9, temperature: 0, seed: 77, signal }, grammar)).toEqual({
      grammar,
      maxTokens: 9,
      temperature: 0,
      seed: 77,
      signal,
      budgets: { thoughtTokens: 0 },
    });
  });
});

describe("startChildBrain", () => {
  it("round-trips a request with a fake child process and kills it on stop", async () => {
    const child = new FakeChild();
    const { brain: p, calls, lines } = startWith(child);
    const brain = await p;
    expect(calls[0]?.[0]).toBe("/usr/bin/node");
    expect(calls[0]?.[1]).toEqual([BRAIN_CHILD_ENTRY, "/m/m.gguf"]);
    expect(calls[0]?.[2]).toMatchObject({ cwd: "/repo" });
    expect(brain.label).toBe("m");
    const answer = brain.ask(req());
    await tick();
    expect(lines[0]).toMatchObject({
      system: "s",
      user: "u",
      maxTokens: 9,
      schema: { type: "object" },
    });
    // No temperature asked, none sent: the child then uses 0.
    expect(lines[0]).not.toHaveProperty("temperature");
    child.stdout.write("garbage line\n");
    child.stdout.write(`${JSON.stringify({ id: "nope", text: "x" })}\n`);
    child.stdout.write(`${JSON.stringify({ id: lines[0]?.id, text: '{"a":1}' })}\n`);
    expect(await answer).toBe('{"a":1}');
    await brain.stop();
    expect(child.killed).toEqual(["SIGTERM"]);
    await expect(brain.ask(req())).rejects.toThrow(/stopped|exited/);
  });

  it("sends the asked temperature to the child", async () => {
    const child = new FakeChild();
    const { brain: p, lines } = startWith(child);
    const brain = await p;
    void brain.ask({ ...req(), temperature: 0.4 }).catch(() => undefined);
    await tick();
    expect(lines[0]).toMatchObject({ temperature: 0.4 });
    await brain.stop();
  });

  it("sends the asked seed to the child, and none when none is asked (R61)", async () => {
    const child = new FakeChild();
    const { brain: p, lines } = startWith(child);
    const brain = await p;
    void brain.ask({ ...req(), seed: 4_000_000_000 }).catch(() => undefined);
    void brain.ask(req()).catch(() => undefined);
    await tick();
    expect(lines[0]).toMatchObject({ seed: 4_000_000_000 });
    expect(lines[1]).not.toHaveProperty("seed");
    await brain.stop();
  });

  it("keeps a multibyte character split across two stdout chunks intact", async () => {
    const child = new FakeChild();
    const { brain: p, lines } = startWith(child);
    const brain = await p;
    const answer = brain.ask(req());
    await tick();
    const bytes = Buffer.from(
      `${JSON.stringify({ id: lines[0]?.id, text: "caf\u00e9 \u2603" })}\n`,
    );
    const cut = bytes.indexOf(0xe2) + 1; // inside the 3-byte snowman
    child.stdout.write(bytes.subarray(0, cut));
    await tick();
    child.stdout.write(bytes.subarray(cut));
    expect(await answer).toBe("caf\u00e9 \u2603");
    await brain.stop();
  });

  it("sends cancel on abort and rejects with an AbortError at once", async () => {
    const child = new FakeChild();
    const { brain: p, lines } = startWith(child);
    const brain = await p;
    const ac = new AbortController();
    const answer = brain.ask(req(ac.signal));
    await tick();
    ac.abort();
    await expect(answer).rejects.toMatchObject({ name: "AbortError" });
    await tick();
    expect(lines[1]).toEqual({ id: lines[0]?.id, cancel: true });
    await brain.stop();
  });

  it("rejects every pending and later request when the child dies, with its stderr tail", async () => {
    const child = new FakeChild();
    const { brain: p } = startWith(child);
    const brain = await p;
    const a = brain.ask(req());
    const b = brain.ask(req());
    child.stderr.write("CUDA out of memory\n");
    await tick();
    child.emit("exit", 1, null);
    await expect(a).rejects.toThrow(/CUDA out of memory/);
    await expect(b).rejects.toThrow(/exited/);
    await expect(brain.ask(req())).rejects.toThrow(/exited/);
  });

  it("rejects a request whose reply line is over the cap", async () => {
    const child = new FakeChild();
    const { brain: p } = startWith(child);
    const brain = await p;
    const a = brain.ask(req());
    child.stdout.write("x".repeat(1024 * 1024 + 10));
    await expect(a).rejects.toThrow(/too large/);
    await brain.stop();
  });

  it("kills with SIGKILL after 3 s when SIGTERM is ignored", async () => {
    vi.useFakeTimers();
    try {
      const child = new FakeChild();
      child.autoExit = false;
      const { brain: p } = startWith(child);
      const brain = await p;
      const stopped = brain.stop();
      await vi.advanceTimersByTimeAsync(2999);
      expect(child.killed).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(2);
      await stopped;
      expect(child.killed).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names a child entry that exists, and brainHost spawns that same constant", () => {
    expect(existsSync(join(REPO_ROOT, BRAIN_CHILD_ENTRY))).toBe(true);
    const host = readFileSync(join(REPO_ROOT, "src/core/selfRepair/codeFix/brainHost.ts"), "utf8");
    expect(host).toMatch(/\[BRAIN_CHILD_ENTRY,/);
  });
});

describe("managedServerBrain", () => {
  it("passes the schema as responseSchema", async () => {
    const seen: Record<string, unknown>[] = [];
    const brain = managedServerBrain(
      {
        complete: async (r) => {
          seen.push(r as unknown as Record<string, unknown>);
          return { text: '{"k":1}' };
        },
      },
      "managed",
    );
    const schema = { type: "object" };
    expect(await brain.ask({ ...req(), schema })).toBe('{"k":1}');
    expect(seen[0]).toMatchObject({ responseSchema: schema, maxTokens: 9, systemPrompt: "s" });
    expect(seen[0]?.temperature).toBe(0);
    expect(await brain.ask({ ...req(), temperature: 0.4 })).toBe('{"k":1}');
    expect(seen[1]?.temperature).toBe(0.4);
    // The try's seed goes in the request (R61); none asked, none sent.
    expect(seen[1]).not.toHaveProperty("seed");
    expect(await brain.ask({ ...req(), seed: 99 })).toBe('{"k":1}');
    expect(seen[2]?.seed).toBe(99);
    expect(brain.label).toBe("managed");
    await expect(brain.stop()).resolves.toBeUndefined();
  });

  it("rejects at once when the signal aborts", async () => {
    const brain = managedServerBrain({ complete: () => new Promise(() => undefined) }, "managed");
    const ac = new AbortController();
    const p = brain.ask(req(ac.signal));
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });
});
