import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalEngine, type EngineOptions, type EngineStatus } from "../src/core/engine.ts";
import type * as models from "../src/core/models.ts";
import { BRAIN_MODELS, resolveBrain, type ResolvedModel } from "../src/core/models.ts";
import { verifiedMarkerPath } from "../src/core/pinnedDigest.ts";
import { FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import type { JournalRecord } from "../src/core/selfRepair/journal.ts";
import type { ErrorClass } from "../src/core/selfRepair/signature.ts";
import {
  RepairSupervisor,
  type RepairJournalLike,
  type RepairTarget,
} from "../src/core/selfRepair/supervisor.ts";
import { brainTarget, type EngineLike } from "../src/core/selfRepair/targets/brain.ts";

/**
 * llama.cpp is replaced by stand-ins: a model that "loads" at once (or, while `vramBusy`, fails on
 * the graphics card the way node-llama-cpp does), and chat sessions that record what they were
 * given. No model file is ever read by llama.cpp here.
 */
const llm = vi.hoisted(() => {
  type Item = { type: string; text?: string };

  /** node-llama-cpp's own class sets no `name`; this one copies that. */
  class InsufficientMemoryError extends Error {}

  const state = {
    loads: [] as { modelPath: string; gpuLayers: unknown }[],
    modelsDisposed: 0,
    vramBusy: false,
    /** When set, `loadModel` waits on it, after resolving `loadStarted`. */
    gate: null as Promise<void> | null,
    loadStarted: null as (() => void) | null,
    /** What every side session answers. */
    answer: "OK",
    prompts: [] as { text: string; maxTokens: number | undefined }[],
  };

  class FakeChatSession {
    static made: FakeChatSession[] = [];
    readonly systemPrompt: string;
    readonly chatWrapper = null;
    history: Item[];
    disposed = false;
    constructor(opts: { systemPrompt?: string }) {
      this.systemPrompt = opts.systemPrompt ?? "";
      this.history = this.systemPrompt === "" ? [] : [{ type: "system", text: this.systemPrompt }];
      FakeChatSession.made.push(this);
    }
    getChatHistory(): Item[] {
      return [...this.history];
    }
    setChatHistory(items: Item[]): void {
      this.history = [...items];
    }
    dispose(): void {
      this.disposed = true;
    }
    promptWithMeta(): Promise<never> {
      return Promise.reject(new Error("no turn runs in these tests"));
    }
    decide(): Promise<never> {
      return Promise.reject(new Error("no turn runs in these tests"));
    }
    prompt(text: string, opts?: { maxTokens?: number }): Promise<string> {
      state.prompts.push({ text, maxTokens: opts?.maxTokens });
      return Promise.resolve(state.answer);
    }
  }

  class QwenChatWrapper {
    readonly variation = "stand-in";
  }

  function fakeModel(): unknown {
    return {
      flashAttentionSupported: false,
      createContext: () =>
        Promise.resolve({ getSequence: () => ({}), dispose: () => Promise.resolve() }),
      dispose: () => {
        state.modelsDisposed += 1;
        return Promise.resolve();
      },
    };
  }

  const fakeLlama = {
    gpu: false,
    async loadModel(opts: { modelPath: string; gpuLayers: unknown }): Promise<unknown> {
      state.loads.push({ modelPath: opts.modelPath, gpuLayers: opts.gpuLayers });
      state.loadStarted?.();
      if (state.gate) await state.gate;
      if (state.vramBusy && opts.gpuLayers !== 0) {
        throw new InsufficientMemoryError(
          "Not enough VRAM to fit the model with the specified settings",
        );
      }
      return fakeModel();
    },
    dispose: () => Promise.resolve(),
  };

  return { state, FakeChatSession, QwenChatWrapper, InsufficientMemoryError, fakeLlama };
});

vi.mock("node-llama-cpp", () => ({
  getLlama: () => Promise.resolve(llm.fakeLlama),
  LlamaChatSession: llm.FakeChatSession,
  QwenChatWrapper: llm.QwenChatWrapper,
}));

/** Which catalog files count as downloaded, by path, without writing gigabytes. */
const disk = vi.hoisted(() => ({ onDisk: new Set<string>() }));

vi.mock("../src/core/models.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof models>();
  return {
    ...actual,
    isDownloaded: async (model: ResolvedModel): Promise<boolean> =>
      disk.onDisk.has(model.path) || (await actual.isDownloaded(model)),
  };
});

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0)
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  llm.state.loads = [];
  llm.state.modelsDisposed = 0;
  llm.state.vramBusy = false;
  llm.state.gate = null;
  llm.state.loadStarted = null;
  llm.state.answer = "OK";
  llm.state.prompts = [];
  llm.FakeChatSession.made = [];
  disk.onDisk.clear();
  vi.restoreAllMocks();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "repair-brain-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

type Built = {
  engine: LocalEngine;
  options: EngineOptions;
  statuses: EngineStatus[];
  dir: string;
};

async function makeEngine(over: Partial<EngineOptions> = {}): Promise<Built> {
  const dir = await tempDir();
  const statuses: EngineStatus[] = [];
  const options: EngineOptions = {
    modelsDir: join(dir, "models"),
    choice: "standard",
    contextSize: 4096,
    idleUnloadMs: 0,
    onStatus: (s) => statuses.push(s),
    ...over,
  };
  const engine = new LocalEngine(options);
  cleanups.push(() => engine.dispose());
  return { engine, options, statuses, dir };
}

/** An engine whose setting names a GGUF file by path (no pinned digest), with the file present. */
async function engineOnFile(): Promise<Built & { chosenPath: string; smallerPath: string }> {
  const dir = await tempDir();
  const chosenPath = join(dir, "chosen-brain.gguf");
  const smallerPath = join(dir, "smaller-brain.gguf");
  await writeFile(chosenPath, "chosen brain bytes");
  await writeFile(smallerPath, "smaller brain bytes");
  const built = await makeEngine({ choice: chosenPath });
  return { ...built, chosenPath, smallerPath };
}

type FakeLoadedOptions = {
  path: string;
  download?: ResolvedModel["download"];
  createContext?: () => Promise<unknown>;
};

/** Puts a stand-in loaded model into the engine, as other engine tests do. */
function setLoaded(engine: LocalEngine, opts: FakeLoadedOptions): { session: unknown } {
  const session = new llm.FakeChatSession({ systemPrompt: "Her instructions" });
  (engine as unknown as { loaded: Record<string, unknown> }).loaded = {
    llamaMod: { LlamaChatSession: llm.FakeChatSession, QwenChatWrapper: llm.QwenChatWrapper },
    path: opts.path,
    download: opts.download ?? null,
    model: {
      flashAttentionSupported: false,
      createContext:
        opts.createContext ??
        (() => Promise.resolve({ getSequence: () => ({}), dispose: () => Promise.resolve() })),
      dispose: () => Promise.resolve(),
    },
    context: { dispose: () => Promise.resolve() },
    sequence: {},
    session,
    label: "Stand-in brain",
    adapter: null,
    stale: false,
    anchor: null,
    instructionsMark: null,
  };
  return { session };
}

function loadedOf(engine: LocalEngine): { stale: boolean; path: string } | null {
  return (engine as unknown as { loaded: { stale: boolean; path: string } | null }).loaded;
}

const HISTORY: ChatHistoryItem[] = [
  { type: "user", text: "What did I ask you yesterday?" },
  { type: "model", response: ["You asked about the build."] },
];

describe("LocalEngine.repairVerify", () => {
  it("is false with nothing loaded", async () => {
    const { engine } = await makeEngine();
    expect(await engine.repairVerify(new AbortController().signal)).toBe(false);
  });

  it("is true when the loaded model answers a short prompt on a throwaway context", async () => {
    const { engine, dir } = await makeEngine();
    let contexts = 0;
    let disposed = 0;
    setLoaded(engine, {
      path: join(dir, "m.gguf"),
      createContext: () => {
        contexts += 1;
        return Promise.resolve({
          getSequence: () => ({}),
          dispose: () => {
            disposed += 1;
            return Promise.resolve();
          },
        });
      },
    });
    expect(await engine.repairVerify(new AbortController().signal)).toBe(true);
    expect(llm.state.prompts).toHaveLength(1);
    expect(llm.state.prompts[0]?.maxTokens).toBeLessThanOrEqual(8);
    expect(contexts).toBe(1);
    expect(disposed).toBe(1);
    // The conversation's own session was left exactly as it was.
    expect(engine.getHistory()).toEqual([]);
  });

  it("is false when the answer is only whitespace", async () => {
    const { engine, dir } = await makeEngine();
    setLoaded(engine, { path: join(dir, "m.gguf") });
    llm.state.answer = "  \n ";
    expect(await engine.repairVerify(new AbortController().signal)).toBe(false);
  });

  it("is false, and does not throw, when the model fails", async () => {
    const { engine, dir } = await makeEngine();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setLoaded(engine, {
      path: join(dir, "m.gguf"),
      createContext: () => Promise.reject(new Error("llama_decode failed")),
    });
    await expect(engine.repairVerify(new AbortController().signal)).resolves.toBe(false);
    expect(warn).toHaveBeenCalled();
  });
});

describe("LocalEngine.rehashBrainFile", () => {
  const pinned = (sha: string): ResolvedModel["download"] => ({
    ...BRAIN_MODELS.small,
    sha256: sha,
  });

  it("is no-pin for a brain without a pinned digest, and leaves the file", async () => {
    const { engine, dir } = await makeEngine();
    const path = join(dir, "own.gguf");
    await writeFile(path, "his own file");
    setLoaded(engine, { path, download: null });
    expect(await engine.rehashBrainFile()).toBe("no-pin");
    expect(existsSync(path)).toBe(true);
  });

  it("is no-pin, never a removal, for a malformed pin", async () => {
    const { engine, dir } = await makeEngine();
    const path = join(dir, "m.gguf");
    await writeFile(path, "bytes");
    setLoaded(engine, { path, download: pinned("not-a-digest") });
    expect(await engine.rehashBrainFile()).toBe("no-pin");
    expect(existsSync(path)).toBe(true);
  });

  it("is match when the file hashes to its pin, and keeps the model loaded", async () => {
    const { engine, dir } = await makeEngine();
    const path = join(dir, "m.gguf");
    await writeFile(path, "the pinned bytes");
    setLoaded(engine, { path, download: pinned(sha256("the pinned bytes")) });
    const unload = vi.spyOn(engine, "unload");
    expect(await engine.rehashBrainFile()).toBe("match");
    expect(existsSync(path)).toBe(true);
    expect(unload).not.toHaveBeenCalled();
    expect(loadedOf(engine)).not.toBeNull();
  });

  it("hashes even when the .verified marker says the file was checked", async () => {
    const { engine, dir } = await makeEngine();
    const path = join(dir, "m.gguf");
    await writeFile(path, "bit-rotted bytes");
    const pin = sha256("the pinned bytes");
    // A marker that would satisfy ensureFileMatchesPin's shortcut.
    const info = await stat(path);
    await writeFile(
      verifiedMarkerPath(path),
      `${JSON.stringify({ digest: pin, size: info.size, mtimeMs: info.mtimeMs })}\n`,
    );
    setLoaded(engine, { path, download: pinned(pin) });
    expect(await engine.rehashBrainFile()).toBe("mismatch-removed");
  });

  it("on a mismatch lets the loaded model go first, then removes the file and its marker", async () => {
    const { engine, dir } = await makeEngine();
    const path = join(dir, "m.gguf");
    await writeFile(path, "not the pinned bytes");
    await writeFile(verifiedMarkerPath(path), "{}\n");
    setLoaded(engine, { path, download: pinned(sha256("the pinned bytes")) });
    const order: string[] = [];
    const realUnload = engine.unload.bind(engine);
    vi.spyOn(engine, "unload").mockImplementation(async (forGame?: string) => {
      order.push(existsSync(path) ? "unload (file still there)" : "unload (file already gone)");
      await realUnload(forGame);
    });
    expect(await engine.rehashBrainFile()).toBe("mismatch-removed");
    expect(order).toEqual(["unload (file still there)"]);
    expect(loadedOf(engine)).toBeNull();
    expect(existsSync(path)).toBe(false);
    expect(existsSync(verifiedMarkerPath(path))).toBe(false);
  });

  it("with nothing loaded checks the brain load would choose, and unloads nothing", async () => {
    const { engine, dir } = await makeEngine();
    const path = join(dir, "next.gguf");
    await writeFile(path, "not the pinned bytes");
    await writeFile(verifiedMarkerPath(path), "{}\n");
    engine.setRepairOverride({
      label: "Next brain",
      path,
      download: pinned(sha256("the pinned bytes")),
    });
    const unload = vi.spyOn(engine, "unload");
    expect(await engine.rehashBrainFile()).toBe("mismatch-removed");
    expect(unload).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(false);
    expect(existsSync(verifiedMarkerPath(path))).toBe(false);
  });
});

describe("LocalEngine.repairReload and the repair override", () => {
  it("reloads with downloads allowed, starts no turn, and keeps the conversation", async () => {
    const { engine, chosenPath } = await engineOnFile();
    engine.setHistory(HISTORY);
    await engine.repairReload();
    expect(llm.state.loads.map((l) => l.modelPath)).toEqual([chosenPath]);
    expect(llm.state.prompts).toEqual([]);
    expect(engine.getHistory()).toEqual(HISTORY);
    // Loaded without instructions of its own: the next turn gives them, without loading again.
    expect(loadedOf(engine)?.stale).toBe(true);
    const session = (await engine.session("Her real instructions")) as unknown as InstanceType<
      typeof llm.FakeChatSession
    >;
    expect(session.systemPrompt).toBe("Her real instructions");
    expect(session.disposed).toBe(false);
    expect(session.getChatHistory()).toEqual([
      { type: "system", text: "Her real instructions" },
      ...HISTORY,
    ]);
    expect(llm.state.loads).toHaveLength(1);
  });

  it("puts a loaded model away before loading it again", async () => {
    const { engine } = await engineOnFile();
    await engine.session("Her instructions");
    expect(llm.state.loads).toHaveLength(1);
    await engine.repairReload();
    expect(llm.state.modelsDisposed).toBe(1);
    expect(llm.state.loads).toHaveLength(2);
    expect(loadedOf(engine)).not.toBeNull();
  });

  it("gives a turn that arrives during the repair's load its own instructions", async () => {
    const { engine } = await engineOnFile();
    engine.setHistory(HISTORY);
    let release: () => void = () => undefined;
    llm.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      llm.state.loadStarted = resolve;
    });
    const reload = engine.repairReload();
    await started;
    const turn = engine.session("Her real instructions");
    release();
    await reload;
    const session = (await turn) as unknown as InstanceType<typeof llm.FakeChatSession>;
    expect(llm.state.loads).toHaveLength(1);
    expect(session.disposed).toBe(false);
    expect(session.systemPrompt).toBe("Her real instructions");
    expect(session.getChatHistory().slice(1)).toEqual(HISTORY);
    expect(loadedOf(engine)?.stale).toBe(false);
  });

  it("loads the override in place of the chosen brain; clearing it restores the choice", async () => {
    const { engine, options, chosenPath, smallerPath } = await engineOnFile();
    const before = { ...options };
    const optionsBefore = {
      ...(engine as unknown as { options: EngineOptions }).options,
    };
    engine.setRepairOverride({ label: "Smaller brain", path: smallerPath, download: null });
    await engine.repairReload();
    expect(llm.state.loads.at(-1)?.modelPath).toBe(smallerPath);
    engine.setRepairOverride(null);
    await engine.repairReload();
    expect(llm.state.loads.at(-1)?.modelPath).toBe(chosenPath);
    // No setting changed, in the engine or in what it was given.
    expect((engine as unknown as { options: EngineOptions }).options).toEqual(optionsBefore);
    expect(options).toEqual(before);
  });

  it("under auto, the override is not replaced by the tier chosen for the card", async () => {
    const dir = await tempDir();
    const smallerPath = join(dir, "smaller-brain.gguf");
    await writeFile(smallerPath, "smaller brain bytes");
    const { engine } = await makeEngine({
      choice: "auto",
      hardwareProfile: () =>
        Promise.resolve({
          gpuName: "Test card",
          totalVramBytes: 16 * 1024 ** 3,
          freeVramBytes: 14 * 1024 ** 3,
          systemRamBytes: 32 * 1024 ** 3,
          cpuThreads: 8,
          activeGameOrRender: false,
        }),
    });
    engine.setRepairOverride({ label: "Smaller brain", path: smallerPath, download: null });
    await engine.repairReload();
    expect(llm.state.loads.map((l) => l.modelPath)).toEqual([smallerPath]);
  });

  it("an out-of-memory on the card falls back to the CPU for that load only (R3)", async () => {
    const { engine, options, statuses } = await engineOnFile();
    const optionsBefore = { ...(engine as unknown as { options: EngineOptions }).options };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    llm.state.vramBusy = true;
    await engine.repairReload();
    expect(llm.state.loads.map((l) => l.gpuLayers === 0)).toEqual([false, false, true]);
    const ready = statuses.filter((s) => s.stage === "ready").at(-1);
    expect(ready?.label).toContain("CPU offload (VRAM busy)");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("fell back to CPU offload"));

    llm.state.vramBusy = false;
    llm.state.loads = [];
    await engine.repairReload();
    // The next load tries the card first again.
    expect(llm.state.loads).toHaveLength(1);
    expect(llm.state.loads[0]?.gpuLayers).not.toBe(0);
    expect(statuses.filter((s) => s.stage === "ready").at(-1)?.label).not.toContain("CPU");
    expect((engine as unknown as { options: EngineOptions }).options).toEqual(optionsBefore);
    expect(options.choice).toBe(optionsBefore.choice);
  });
});

describe("LocalEngine.smallerOnDisk", () => {
  it("finds a downloaded brain smaller than the chosen one, never a bigger one", async () => {
    const { engine, options } = await makeEngine({ choice: "standard" });
    const small = resolveBrain("small", options.modelsDir, null);
    const large = resolveBrain("large", options.modelsDir, null);
    disk.onDisk.add(small.path);
    disk.onDisk.add(large.path);
    expect((await engine.smallerOnDisk())?.path).toBe(small.path);
  });

  it("is null when only bigger brains are downloaded", async () => {
    const { engine, options } = await makeEngine({ choice: "standard" });
    disk.onDisk.add(resolveBrain("large", options.modelsDir, null).path);
    expect(await engine.smallerOnDisk()).toBeNull();
  });

  it("compares against the loaded brain", async () => {
    const { engine, options } = await makeEngine({ choice: "standard" });
    const small = resolveBrain("small", options.modelsDir, null);
    disk.onDisk.add(small.path);
    setLoaded(engine, { path: small.path, download: small.download });
    expect(await engine.smallerOnDisk()).toBeNull();
  });
});

describe("LocalEngine.restingForGame", () => {
  it("is true only after the model was put away for a game, until it loads again", async () => {
    const { engine } = await engineOnFile();
    expect(engine.restingForGame).toBe(false);
    await engine.session("Her instructions");
    await engine.unload("Elden Ring");
    expect(engine.restingForGame).toBe(true);
    await engine.session("Her instructions");
    expect(engine.restingForGame).toBe(false);
    await engine.unload();
    expect(engine.restingForGame).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// The brain's repair target, over a stand-in engine.

const SMALLER: ResolvedModel = { label: "Small", path: "/models/small.gguf", download: null };

class FakeEngine implements EngineLike {
  calls: string[] = [];
  restingForGame = false;
  verifyOk = true;
  smaller: ResolvedModel | null = SMALLER;
  override: ResolvedModel | null = null;
  repairReload(): Promise<void> {
    this.calls.push(this.override === null ? "reload" : `reload:${this.override.label}`);
    return Promise.resolve();
  }
  repairVerify(): Promise<boolean> {
    this.calls.push("verify");
    return Promise.resolve(this.verifyOk && this.override !== null);
  }
  rehashBrainFile(): Promise<"match" | "mismatch-removed" | "no-pin"> {
    this.calls.push("rehash");
    return Promise.resolve("mismatch-removed");
  }
  setRepairOverride(model: ResolvedModel | null): void {
    this.calls.push(`override:${model?.label ?? "none"}`);
    this.override = model;
  }
  smallerOnDisk(): Promise<ResolvedModel | null> {
    this.calls.push("smaller");
    return Promise.resolve(this.smaller);
  }
}

type ServerCalls = { calls: string[]; stop(): Promise<void>; ensureStarted(): Promise<unknown> };

function fakeServer(): ServerCalls {
  const calls: string[] = [];
  return {
    calls,
    stop: () => {
      calls.push("stop");
      return Promise.resolve();
    },
    ensureStarted: () => {
      calls.push("start");
      return Promise.resolve({ ok: true });
    },
  };
}

function target(
  engine: FakeEngine,
  over: {
    lastTurnError?: ErrorClass | null;
    turnInFlight?: boolean;
    managedServer?: ServerCalls | null;
  } = {},
): RepairTarget {
  return brainTarget(engine, {
    lastTurnError: () => over.lastTurnError ?? null,
    turnInFlight: () => over.turnInFlight ?? false,
    ...(over.managedServer === undefined ? {} : { managedServer: over.managedServer }),
  });
}

function fixById(t: RepairTarget, id: string) {
  const f = t.fixes().find((x) => x.id === id);
  if (f === undefined) throw new Error(`no fix ${id}`);
  return f;
}

const signal = (): AbortSignal => new AbortController().signal;

describe("brainTarget", () => {
  it("is the brain, with a GPU verify of 60 s", () => {
    const t = target(new FakeEngine());
    expect(t.id).toEqual({ kind: "brain" });
    expect(t.verifyUsesGpu).toBe(true);
    expect(t.verifyTimeoutMs).toBe(60_000);
  });

  describe("probe", () => {
    it("is ok with no turn error", async () => {
      expect(await target(new FakeEngine()).probe()).toEqual({ state: "ok" });
    });

    it("is off while she rests for a game, whatever the last turn error", async () => {
      const engine = new FakeEngine();
      engine.restingForGame = true;
      expect(await target(engine, { lastTurnError: "load" }).probe()).toEqual({ state: "off" });
      expect(await target(engine).probe()).toEqual({ state: "off" });
    });

    it("is busy, not broken, after an out-of-memory", async () => {
      expect(await target(new FakeEngine(), { lastTurnError: "oom" }).probe()).toEqual({
        state: "busy",
      });
    });

    it("is broken after a load error or a digest error", async () => {
      expect(await target(new FakeEngine(), { lastTurnError: "load" }).probe()).toEqual({
        state: "broken",
        errorClass: "load",
      });
      expect(await target(new FakeEngine(), { lastTurnError: "digest" }).probe()).toEqual({
        state: "broken",
        errorClass: "digest",
      });
    });
  });

  it("offers reload, rehash and smaller-brain without the managed server", () => {
    for (const managedServer of [undefined, null]) {
      const t = target(new FakeEngine(), managedServer === null ? { managedServer } : {});
      expect(t.fixes().map((f) => [f.id, f.gpu, f.restartType, f.workaround === true])).toEqual([
        ["reload", true, true, false],
        ["rehash", true, false, false],
        ["smaller-brain", true, false, true],
      ]);
    }
  });

  it("offers restart-llama-server second when the managed server is on", () => {
    const t = target(new FakeEngine(), { managedServer: fakeServer() });
    expect(t.fixes().map((f) => [f.id, f.gpu, f.restartType])).toEqual([
      ["reload", true, true],
      ["restart-llama-server", true, true],
      ["rehash", true, false],
      ["smaller-brain", true, false],
    ]);
  });

  it("reload reloads the engine", async () => {
    const engine = new FakeEngine();
    await fixById(target(engine), "reload").run(signal());
    expect(engine.calls).toEqual(["reload"]);
  });

  it("restart-llama-server stops the server, then starts it", async () => {
    const server = fakeServer();
    const engine = new FakeEngine();
    await fixById(target(engine, { managedServer: server }), "restart-llama-server").run(signal());
    expect(server.calls).toEqual(["stop", "start"]);
    expect(engine.calls).toEqual([]);
  });

  it("rehash checks the file, then reloads so the attempt can verify", async () => {
    const engine = new FakeEngine();
    await fixById(target(engine), "rehash").run(signal());
    expect(engine.calls).toEqual(["rehash", "reload"]);
  });

  it("smaller-brain sets the override to a smaller brain on disk, then reloads", async () => {
    const engine = new FakeEngine();
    await fixById(target(engine), "smaller-brain").run(signal());
    expect(engine.calls).toEqual(["smaller", "override:Small", "reload:Small"]);
  });

  it("smaller-brain fails, changing nothing, when no smaller brain is downloaded", async () => {
    const engine = new FakeEngine();
    engine.smaller = null;
    await expect(fixById(target(engine), "smaller-brain").run(signal())).rejects.toThrow(
      "No smaller brain is downloaded.",
    );
    expect(engine.calls).toEqual(["smaller"]);
    expect(engine.override).toBeNull();
  });

  it("verify passes through the engine's short prompt", async () => {
    const engine = new FakeEngine();
    engine.override = SMALLER;
    expect(await target(engine).verify(signal())).toEqual({
      ok: true,
      what: "it loaded and answered a short prompt",
    });
    engine.verifyOk = false;
    expect(await target(engine).verify(signal())).toEqual({
      ok: false,
      what: "it loaded and answered a short prompt",
    });
  });

  it("is in use while a turn is in flight", () => {
    let inFlight = false;
    const t = brainTarget(new FakeEngine(), {
      lastTurnError: () => null,
      turnInFlight: () => inFlight,
    });
    expect(t.inUse?.()).toBe(false);
    inFlight = true;
    expect(t.inUse?.()).toBe(true);
  });
});

class FakeJournal implements RepairJournalLike {
  records: JournalRecord[] = [];
  append(r: JournalRecord): Promise<void> {
    this.records.push(r);
    return Promise.resolve();
  }
  whenSaved(): Promise<void> {
    return Promise.resolve();
  }
  fixStats(): ReturnType<RepairJournalLike["fixStats"]> {
    return Promise.resolve(new Map());
  }
  barred(): ReturnType<RepairJournalLike["barred"]> {
    return Promise.resolve(new Set());
  }
}

/** Bounded: advances the fake clock until the promise settles. */
async function settle<T>(clock: FakeRepairClock, p: Promise<T>, steps = 400): Promise<T> {
  let done = false;
  let value: T | undefined;
  let failure: unknown;
  let failed = false;
  p.then(
    (v) => {
      done = true;
      value = v;
    },
    (e: unknown) => {
      done = true;
      failed = true;
      failure = e;
    },
  );
  for (let i = 0; i < steps && !done; i++) await clock.advance(30_000);
  if (!done) throw new Error("did not settle");
  if (failed) throw failure;
  return value as T;
}

describe("the brain target under a supervisor", () => {
  it("a smaller brain that verifies is reported as a work-around", async () => {
    const clock = new FakeRepairClock();
    const journal = new FakeJournal();
    const sup = new RepairSupervisor({
      host: "daemon",
      journal,
      clock,
      maxAttempts: () => 10,
      gpuFree: () => true,
    });
    const engine = new FakeEngine();
    sup.addTarget(target(engine, { lastTurnError: "load" }));
    const outcome = await settle(
      clock,
      sup.runJob("brain", { target: "brain", errorClass: "load" }, "turn-error"),
    );
    expect(outcome).toBe("worked_around");
    const [job] = sup.state().jobs;
    expect(job?.fixThatWorked).toBe("smaller-brain");
    expect(job?.attempts.map((a) => a.fix)).toEqual(["reload", "rehash", "smaller-brain"]);
    expect(engine.override).toBe(SMALLER);
  });
});
