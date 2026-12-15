import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalEngine, type EngineOptions, type EngineStatus } from "../src/core/engine.ts";
import type * as modelBundle from "../src/core/modelBundle.ts";
import type * as models from "../src/core/models.ts";
import { BRAIN_MODELS, resolveBrain, type ResolvedModel } from "../src/core/models.ts";
import type * as pinnedDigest from "../src/core/pinnedDigest.ts";
import { verifiedMarkerPath, type PinnedDigest } from "../src/core/pinnedDigest.ts";
import { FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import type { JournalRecord } from "../src/core/selfRepair/journal.ts";
import type { ErrorClass } from "../src/core/selfRepair/signature.ts";
import {
  IN_USE_NOTE,
  IN_USE_WAIT_CAP_MS,
  RepairSupervisor,
  TOO_SLOW_NOTE,
  WORKS_NOW_NOTE,
  type RepairJournalLike,
  type RepairTarget,
} from "../src/core/selfRepair/supervisor.ts";
import {
  brainTarget,
  type EngineHoldLike,
  type EngineLike,
} from "../src/core/selfRepair/targets/brain.ts";
import { cleanUpRigs, makeRig, nextEvent } from "./helpers/selfRepairHost.ts";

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
    /** When set, `loadModel` refuses with it (a refusal PR #97 makes before a load begins). */
    loadError: null as Error | null,
    /** The `loadSignal` each load was given. */
    loadSignals: [] as (AbortSignal | undefined)[],
    /** When set, a load told to stop waits on it before it stops, as a real load winds down. */
    abortDelay: null as Promise<void> | null,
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

  /** Rejects once `signal` aborts (after `abortDelay`), as node-llama-cpp's `loadSignal` does. */
  function whenStopped(signal: AbortSignal | undefined): Promise<never> {
    return new Promise((_resolve, reject) => {
      if (signal === undefined) return;
      const stop = (): void => {
        void (async () => {
          if (state.abortDelay) await state.abortDelay;
          reject(new Error("The model load was aborted."));
        })();
      };
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
  }

  const fakeLlama = {
    gpu: false,
    async loadModel(opts: {
      modelPath: string;
      gpuLayers: unknown;
      loadSignal?: AbortSignal;
    }): Promise<unknown> {
      state.loads.push({ modelPath: opts.modelPath, gpuLayers: opts.gpuLayers });
      state.loadSignals.push(opts.loadSignal);
      state.loadStarted?.();
      if (state.gate) await Promise.race([state.gate, whenStopped(opts.loadSignal)]);
      if (state.loadError) throw state.loadError;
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
const disk = vi.hoisted(() => ({
  onDisk: new Set<string>(),
  /** When set, the check waits on it, after calling `checking`: a load held before its download. */
  gate: null as Promise<void> | null,
  checking: null as (() => void) | null,
}));

vi.mock("../src/core/models.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof models>();
  return {
    ...actual,
    isDownloaded: async (model: ResolvedModel): Promise<boolean> => {
      disk.checking?.();
      if (disk.gate) await disk.gate;
      return disk.onDisk.has(model.path) || (await actual.isDownloaded(model));
    },
  };
});

/** Lets a test hold the brain file's hash open, to start a reply while it runs. */
const hashing = vi.hoisted(() => ({
  gate: null as Promise<void> | null,
  started: null as (() => void) | null,
}));

vi.mock("../src/core/pinnedDigest.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof pinnedDigest>();
  return {
    ...actual,
    fileMatchesPin: async (path: string, digest: PinnedDigest) => {
      hashing.started?.();
      if (hashing.gate) await hashing.gate;
      return actual.fileMatchesPin(path, digest);
    },
  };
});

/** Holds a brain download open until it is told to stop, to stop it under a repair's load. */
const dl = vi.hoisted(() => ({
  hold: false,
  started: null as (() => void) | null,
  signals: [] as AbortSignal[],
}));

vi.mock("../src/core/modelBundle.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof modelBundle>();
  return {
    ...actual,
    downloadModelResumable: (
      opts: Parameters<typeof actual.downloadModelResumable>[0],
    ): ReturnType<typeof actual.downloadModelResumable> => {
      if (!dl.hold || opts.signal === undefined) return actual.downloadModelResumable(opts);
      const { signal } = opts;
      dl.signals.push(signal);
      dl.started?.();
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("The download was aborted.", "AbortError")),
          { once: true },
        );
      });
    },
  };
});

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await cleanUpRigs();
  while (cleanups.length > 0)
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  llm.state.loads = [];
  llm.state.modelsDisposed = 0;
  llm.state.vramBusy = false;
  llm.state.gate = null;
  llm.state.loadStarted = null;
  llm.state.loadError = null;
  llm.state.loadSignals = [];
  llm.state.abortDelay = null;
  dl.hold = false;
  dl.started = null;
  dl.signals = [];
  llm.state.answer = "OK";
  llm.state.prompts = [];
  llm.FakeChatSession.made = [];
  disk.onDisk.clear();
  disk.gate = null;
  disk.checking = null;
  hashing.gate = null;
  hashing.started = null;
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
  /** Called when the engine lets the stand-in model go. */
  onModelDispose?: () => void;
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
      dispose: () => {
        opts.onModelDispose?.();
        return Promise.resolve();
      },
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

  const noReply = (): boolean => false;

  it("is no-pin for a brain without a pinned digest, and leaves the file", async () => {
    const { engine, dir } = await makeEngine();
    const path = join(dir, "own.gguf");
    await writeFile(path, "his own file");
    setLoaded(engine, { path, download: null });
    expect(await engine.rehashBrainFile(noReply)).toBe("no-pin");
    expect(existsSync(path)).toBe(true);
  });

  it("is no-pin, never a removal, for a malformed pin", async () => {
    const { engine, dir } = await makeEngine();
    const path = join(dir, "m.gguf");
    await writeFile(path, "bytes");
    setLoaded(engine, { path, download: pinned("not-a-digest") });
    expect(await engine.rehashBrainFile(noReply)).toBe("no-pin");
    expect(existsSync(path)).toBe(true);
  });

  it("is match when the file hashes to its pin, and keeps the model loaded", async () => {
    const { engine, dir } = await makeEngine();
    const path = join(dir, "m.gguf");
    await writeFile(path, "the pinned bytes");
    let disposed = false;
    setLoaded(engine, {
      path,
      download: pinned(sha256("the pinned bytes")),
      onModelDispose: () => {
        disposed = true;
      },
    });
    expect(await engine.rehashBrainFile(noReply)).toBe("match");
    expect(existsSync(path)).toBe(true);
    expect(disposed).toBe(false);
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
    expect(await engine.rehashBrainFile(noReply)).toBe("mismatch-removed");
  });

  it("on a mismatch lets the loaded model go first, then removes the file and its marker", async () => {
    const { engine, dir } = await makeEngine();
    const path = join(dir, "m.gguf");
    await writeFile(path, "not the pinned bytes");
    await writeFile(verifiedMarkerPath(path), "{}\n");
    const order: string[] = [];
    setLoaded(engine, {
      path,
      download: pinned(sha256("the pinned bytes")),
      onModelDispose: () => {
        order.push(existsSync(path) ? "let go (file still there)" : "let go (file already gone)");
      },
    });
    expect(await engine.rehashBrainFile(noReply)).toBe("mismatch-removed");
    expect(order).toEqual(["let go (file still there)"]);
    expect(loadedOf(engine)).toBeNull();
    expect(existsSync(path)).toBe(false);
    expect(existsSync(verifiedMarkerPath(path))).toBe(false);
  });

  it("with nothing loaded checks the brain load would choose, and lets nothing go", async () => {
    const { engine, dir } = await makeEngine();
    const path = join(dir, "next.gguf");
    await writeFile(path, "not the pinned bytes");
    await writeFile(verifiedMarkerPath(path), "{}\n");
    engine.setRepairOverride({
      label: "Next brain",
      path,
      download: pinned(sha256("the pinned bytes")),
    });
    expect(await engine.rehashBrainFile(noReply)).toBe("mismatch-removed");
    expect(llm.state.modelsDisposed).toBe(0);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(verifiedMarkerPath(path))).toBe(false);
  });

  it("refuses, removing and unloading nothing, when a reply began during the hash", async () => {
    const { engine, dir } = await makeEngine();
    const path = join(dir, "m.gguf");
    await writeFile(path, "not the pinned bytes");
    await writeFile(verifiedMarkerPath(path), "{}\n");
    let disposed = false;
    setLoaded(engine, {
      path,
      download: pinned(sha256("the pinned bytes")),
      onModelDispose: () => {
        disposed = true;
      },
    });
    let release: () => void = () => undefined;
    hashing.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      hashing.started = resolve;
    });
    let replying = false;
    const rehash = engine.rehashBrainFile(() => replying);
    await started;
    replying = true;
    release();
    await expect(rehash).rejects.toThrow("A reply is running; the brain file was left alone.");
    expect(disposed).toBe(false);
    expect(loadedOf(engine)).not.toBeNull();
    expect(existsSync(path)).toBe(true);
    expect(existsSync(verifiedMarkerPath(path))).toBe(true);
  });

  it("a message that arrives while the file goes waits, then never loads the old file", async () => {
    const { engine, dir } = await makeEngine();
    const path = join(dir, "m.gguf");
    await writeFile(path, "not the pinned bytes");
    // His setting names the same file, so a load would take it if it were still there.
    await engine.setChoice(path);
    let turn: Promise<unknown> | null = null;
    setLoaded(engine, {
      path,
      download: pinned(sha256("the pinned bytes")),
      onModelDispose: () => {
        turn ??= engine.session("Her instructions");
      },
    });
    expect(await engine.rehashBrainFile(noReply)).toBe("mismatch-removed");
    expect(turn).not.toBeNull();
    await expect(turn).rejects.toThrow("does not exist");
    expect(llm.state.loads).toEqual([]);
  });

  it("after a work-around is called off, checks his chosen brain, not the smaller one loaded", async () => {
    const { engine, options, dir } = await makeEngine({ choice: "standard" });
    await mkdir(options.modelsDir, { recursive: true });
    const chosen = resolveBrain("standard", options.modelsDir, null);
    await writeFile(chosen.path, "not the standard brain's pinned bytes");
    const smallerPath = join(dir, "smaller.gguf");
    await writeFile(smallerPath, "smaller brain bytes");
    engine.setRepairOverride({ label: "Smaller brain", path: smallerPath, download: null });
    await engine.repairReload();
    expect(loadedOf(engine)?.path).toBe(smallerPath);
    engine.setRepairOverride(null);
    expect(await engine.rehashBrainFile(noReply)).toBe("mismatch-removed");
    expect(existsSync(chosen.path)).toBe(false);
    expect(existsSync(smallerPath)).toBe(true);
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

  it("a brain he picks in Settings ends the work-around", async () => {
    const { engine, dir, smallerPath } = await engineOnFile();
    const pickedPath = join(dir, "picked-brain.gguf");
    await writeFile(pickedPath, "picked brain bytes");
    engine.setRepairOverride({ label: "Smaller brain", path: smallerPath, download: null });
    await engine.repairReload();
    expect(llm.state.loads.at(-1)?.modelPath).toBe(smallerPath);
    await engine.setChoice(pickedPath);
    await engine.session("Her instructions");
    expect(llm.state.loads.at(-1)?.modelPath).toBe(pickedPath);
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

/** A held load: `started` resolves once it begins, and `release` lets it finish. */
function holdLoads(): { started: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  llm.state.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    llm.state.loadStarted = resolve;
  });
  return { started, release };
}

describe("LocalEngine.repairReload when its time runs out", () => {
  it("stops a load no reply is waiting on, leaves nothing loaded, and the next reply loads afresh", async () => {
    const { engine } = await engineOnFile();
    const { started } = holdLoads();
    const limit = new AbortController();
    const reload = engine.repairReload(limit.signal);
    await started;
    limit.abort();
    await expect(reload).rejects.toThrow(/time for it ran out/);
    expect(llm.state.loadSignals[0]?.aborted).toBe(true);
    expect(loadedOf(engine)).toBeNull();

    llm.state.gate = null;
    const session = (await engine.session("Her instructions")) as unknown as InstanceType<
      typeof llm.FakeChatSession
    >;
    expect(session.systemPrompt).toBe("Her instructions");
    expect(llm.state.loads).toHaveLength(2);
    expect(llm.state.loadSignals[1]?.aborted).toBe(false);
  });

  it("leaves a load a reply is waiting on to finish for it, and only stops waiting", async () => {
    const { engine } = await engineOnFile();
    const { started, release } = holdLoads();
    const limit = new AbortController();
    const reload = engine.repairReload(limit.signal);
    await started;
    const turn = engine.session("Her real instructions");
    limit.abort();
    await expect(reload).rejects.toThrow(/time for it ran out/);
    expect(llm.state.loadSignals[0]?.aborted).toBe(false);
    release();
    const session = (await turn) as unknown as InstanceType<typeof llm.FakeChatSession>;
    expect(session.systemPrompt).toBe("Her real instructions");
    expect(llm.state.loads).toHaveLength(1);
    expect(loadedOf(engine)?.stale).toBe(false);
  });

  it("asked to stop before it begins, puts nothing away and loads nothing", async () => {
    const { engine } = await engineOnFile();
    await engine.session("Her instructions");
    const limit = new AbortController();
    limit.abort();
    await expect(engine.repairReload(limit.signal)).rejects.toThrow(/time for it ran out/);
    expect(llm.state.modelsDisposed).toBe(0);
    expect(llm.state.loads).toHaveLength(1);
    expect(loadedOf(engine)).not.toBeNull();
  });

  it("a reply that comes while a stopped load winds down waits, then loads afresh", async () => {
    const { engine } = await engineOnFile();
    const { started } = holdLoads();
    let windDown: () => void = () => undefined;
    llm.state.abortDelay = new Promise<void>((resolve) => {
      windDown = resolve;
    });
    const limit = new AbortController();
    const reload = engine.repairReload(limit.signal);
    await started;
    limit.abort();
    // The load has been told to stop but has not stopped yet.
    const turn = engine.session("Her instructions");
    llm.state.gate = null;
    windDown();
    await expect(reload).rejects.toThrow(/time for it ran out/);
    const session = (await turn) as unknown as InstanceType<typeof llm.FakeChatSession>;
    expect(session.systemPrompt).toBe("Her instructions");
    expect(llm.state.loads).toHaveLength(2);
    expect(loadedOf(engine)).not.toBeNull();
  });

  it("stops a download the reload began, and never takes that stop for his pause", async () => {
    const { engine } = await makeEngine({ choice: "standard" });
    dl.hold = true;
    const downloading = new Promise<void>((resolve) => {
      dl.started = resolve;
    });
    const limit = new AbortController();
    const reload = engine.repairReload(limit.signal);
    await downloading;
    limit.abort();
    await expect(reload).rejects.toThrow(/time for it ran out/);
    expect(dl.signals[0]?.aborted).toBe(true);
    expect(engine.downloadPaused).toBe(false);
    const state = engine.downloadState();
    expect(state.state).toBe("error");
    expect(state.error).toMatch(/picks up where it left off/);
    expect(llm.state.loads).toHaveLength(0);
  });

  it("told to stop before its download begins, never starts the download", async () => {
    const { engine } = await makeEngine({ choice: "standard" });
    dl.hold = true;
    let release: () => void = () => undefined;
    disk.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const checking = new Promise<void>((resolve) => {
      disk.checking = resolve;
    });
    const limit = new AbortController();
    const reload = engine.repairReload(limit.signal);
    await checking;
    limit.abort();
    release();
    await expect(reload).rejects.toThrow(/time for it ran out/);
    expect(dl.signals).toHaveLength(0);
    expect(engine.downloadPaused).toBe(false);
    expect(llm.state.loads).toHaveLength(0);
  });
});

describe("LocalEngine.endRepairOverride", () => {
  it("clears the override and puts away a work-around, so the next turn loads his chosen brain", async () => {
    const { engine, chosenPath, smallerPath } = await engineOnFile();
    engine.setRepairOverride({ label: "Smaller brain", path: smallerPath, download: null });
    await engine.repairReload();
    expect(loadedOf(engine)?.path).toBe(smallerPath);
    await engine.endRepairOverride();
    expect(loadedOf(engine)).toBeNull();
    expect(llm.state.modelsDisposed).toBe(1);
    await engine.session("Her instructions");
    expect(llm.state.loads.at(-1)?.modelPath).toBe(chosenPath);
  });

  it("leaves his own brain loaded", async () => {
    const { engine, chosenPath } = await engineOnFile();
    await engine.repairReload();
    await engine.endRepairOverride();
    expect(loadedOf(engine)?.path).toBe(chosenPath);
    expect(llm.state.modelsDisposed).toBe(0);
  });

  it("waits for a work-around that is still loading, then puts it away", async () => {
    const { engine, smallerPath } = await engineOnFile();
    let release: () => void = () => undefined;
    llm.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      llm.state.loadStarted = resolve;
    });
    engine.setRepairOverride({ label: "Smaller brain", path: smallerPath, download: null });
    const reload = engine.repairReload();
    await started;
    const ending = engine.endRepairOverride();
    release();
    await reload;
    await ending;
    expect(llm.state.loads.map((l) => l.modelPath)).toEqual([smallerPath]);
    expect(loadedOf(engine)).toBeNull();
  });
});

describe("LocalEngine.endRepairOverride while his own brain loads", () => {
  it("does not wait for it (a download, say), and leaves it loading", async () => {
    const { engine, chosenPath } = await engineOnFile();
    let release: () => void = () => undefined;
    llm.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      llm.state.loadStarted = resolve;
    });
    const reload = engine.repairReload();
    await started;
    let ended = false;
    const ending = engine.endRepairOverride().then(() => {
      ended = true;
    });
    // Its load is still held at the gate: the call returns all the same.
    await ending;
    expect(ended).toBe(true);
    expect(loadedOf(engine)).toBeNull();
    release();
    await reload;
    expect(loadedOf(engine)?.path).toBe(chosenPath);
    expect(llm.state.modelsDisposed).toBe(0);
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

/** PR #97's refusal before a load that would crash the app, by name and reason, as it throws it. */
function needsCard(reason: "no-gpu" | "gpu-busy"): Error {
  const message =
    reason === "no-gpu"
      ? "Her brain can't run on the processor in this app: it would need one block of memory larger than the app can hand out (1 GB), so it was not started. It needs a graphics card."
      : "There isn't enough free graphics memory for her brain right now, and in this app it can't move to the processor instead.";
  return Object.assign(new Error(message), { name: "BrainNeedsGraphicsCardError", reason });
}

describe("LocalEngine.needsGraphicsCard", () => {
  it("is set by a load refused for want of any usable card, and the brain then reads off, not broken", async () => {
    const { engine } = await engineOnFile();
    expect(engine.needsGraphicsCard).toBe(false);
    llm.state.loadError = needsCard("no-gpu");
    await expect(engine.session("Her instructions")).rejects.toMatchObject({ reason: "no-gpu" });
    expect(engine.needsGraphicsCard).toBe(true);
    const t = brainTarget(engine, { lastTurnError: () => "load", turnInFlight: () => false });
    expect(await t.probe()).toEqual({ state: "off" });
    expect(t.standDown?.()).toMatch(/needs a graphics card/);
    // A repair's reload hits the same refusal.
    await expect(engine.repairReload()).rejects.toMatchObject({ reason: "no-gpu" });
    expect(engine.needsGraphicsCard).toBe(true);
  });

  it("clears once a load works, or when he picks another brain", async () => {
    const { engine, smallerPath } = await engineOnFile();
    llm.state.loadError = needsCard("no-gpu");
    await expect(engine.session("Her instructions")).rejects.toThrow();
    llm.state.loadError = null;
    await engine.session("Her instructions");
    expect(engine.needsGraphicsCard).toBe(false);

    await engine.unload();
    llm.state.loadError = needsCard("no-gpu");
    await expect(engine.session("Her instructions")).rejects.toThrow();
    expect(engine.needsGraphicsCard).toBe(true);
    await engine.setChoice(smallerPath);
    expect(engine.needsGraphicsCard).toBe(false);
  });

  it("a card busy just now is not marked: that is out of memory, busy and not broken", async () => {
    const { engine } = await engineOnFile();
    llm.state.loadError = needsCard("gpu-busy");
    await expect(engine.session("Her instructions")).rejects.toThrow();
    expect(engine.needsGraphicsCard).toBe(false);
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
  downloadPaused = false;
  needsGraphicsCard = false;
  /**
   * Decides each verify from the override its reload was given. All pass unless a test says
   * otherwise.
   */
  verifies: (loadedWith: ResolvedModel | null) => boolean = () => true;
  reloadFails = false;
  /** The override each reload was given: null means his chosen brain. */
  reloadsWith: (ResolvedModel | null)[] = [];
  /** When set, the hash waits on it, after resolving `hashStarted`. */
  hashGate: Promise<void> | null = null;
  hashStarted: (() => void) | null = null;
  smaller: ResolvedModel | null = SMALLER;
  override: ResolvedModel | null = null;
  /** The time-limit signal each reload was given. */
  reloadSignals: (AbortSignal | undefined)[] = [];
  repairReload(signal?: AbortSignal): Promise<void> {
    this.reloadSignals.push(signal);
    this.calls.push(this.override === null ? "reload" : `reload:${this.override.label}`);
    this.reloadsWith.push(this.override);
    if (this.reloadFails) return Promise.reject(new Error("the load failed"));
    return Promise.resolve();
  }
  repairVerify(): Promise<boolean> {
    this.calls.push("verify");
    return Promise.resolve(this.verifies(this.reloadsWith.at(-1) ?? null));
  }
  async rehashBrainFile(): Promise<"match" | "mismatch-removed" | "no-pin"> {
    this.calls.push("rehash");
    this.hashStarted?.();
    if (this.hashGate) await this.hashGate;
    return "match";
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
  it("hands every reload its step's own time limit, so a reload stops when its step's time is up", async () => {
    const engine = new FakeEngine();
    const t = target(engine);
    const fixes = t.fixes();
    const signals: AbortSignal[] = [];
    for (const id of ["reload", "rehash", "smaller-brain"]) {
      const fix = fixes.find((f) => f.id === id);
      expect(fix, id).toBeDefined();
      const limit = new AbortController();
      signals.push(limit.signal);
      await fix?.run(limit.signal);
    }
    expect(engine.reloadSignals).toEqual(signals);
  });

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

    it("is off while he has paused the brain's download, whatever the last turn error", async () => {
      const engine = new FakeEngine();
      engine.downloadPaused = true;
      expect(await target(engine, { lastTurnError: "load" }).probe()).toEqual({ state: "off" });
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

  describe("a brain too slow on this processor (G25)", () => {
    it("reads broken, so its job is recorded, and stands down before any fix", async () => {
      const t = target(new FakeEngine(), { lastTurnError: "too-slow" });
      expect(await t.probe()).toEqual({ state: "broken", errorClass: "too-slow" });
      expect(t.standDown?.()).toBe(TOO_SLOW_NOTE);
    });

    it("does not stand down for any other turn error", () => {
      for (const lastTurnError of ["load", "timeout", "digest", null] as const) {
        expect(
          target(new FakeEngine(), { lastTurnError }).standDown?.(),
          String(lastTurnError),
        ).toBeNull();
      }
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

  it("reload calls off any work-around, then reloads his chosen brain", async () => {
    const engine = new FakeEngine();
    engine.override = SMALLER;
    await fixById(target(engine), "reload").run(signal());
    expect(engine.calls).toEqual(["override:none", "reload"]);
    expect(engine.reloadsWith).toEqual([null]);
  });

  it("restart-llama-server calls off any work-around, stops the server, then starts it", async () => {
    const server = fakeServer();
    const engine = new FakeEngine();
    engine.override = SMALLER;
    await fixById(target(engine, { managedServer: server }), "restart-llama-server").run(signal());
    expect(server.calls).toEqual(["stop", "start"]);
    // Its check must prove his chosen brain, never a smaller one a failed work-around left set.
    expect(engine.calls).toEqual(["override:none"]);
    expect(engine.override).toBeNull();
  });

  describe("when the managed server writes her replies (inProcess: false)", () => {
    function serverThatAnswers(answer: boolean): ServerCalls & { answers: () => Promise<boolean> } {
      const server = fakeServer();
      return {
        ...server,
        answers: () => {
          server.calls.push("answers");
          return Promise.resolve(answer);
        },
      };
    }

    it("offers only restart-llama-server: nothing reloads or replaces the in-process brain", () => {
      const t = brainTarget(new FakeEngine(), {
        lastTurnError: () => "load",
        turnInFlight: () => false,
        managedServer: serverThatAnswers(true),
        inProcess: false,
      });
      expect(t.fixes().map((f) => [f.id, f.gpu, f.restartType, f.workaround === true])).toEqual([
        ["restart-llama-server", true, true, false],
      ]);
    });

    it("checks that the server answers a short prompt, never the in-process model", async () => {
      for (const answer of [true, false]) {
        const engine = new FakeEngine();
        const server = serverThatAnswers(answer);
        const t = brainTarget(engine, {
          lastTurnError: () => "load",
          turnInFlight: () => false,
          managedServer: server,
          inProcess: false,
        });
        expect(await t.verify(signal())).toEqual({
          ok: answer,
          what: "it loaded and answered a short prompt",
        });
        expect(server.calls).toEqual(["answers"]);
        expect(engine.calls).toEqual([]);
      }
    });

    it("with no server to restart, offers nothing and its check fails", async () => {
      const engine = new FakeEngine();
      const t = brainTarget(engine, {
        lastTurnError: () => "load",
        turnInFlight: () => false,
        inProcess: false,
      });
      expect(t.fixes()).toEqual([]);
      expect((await t.verify(signal())).ok).toBe(false);
      expect(engine.calls).toEqual([]);
    });

    /** A hold that notes what it did in the engine's own call list, so the order shows. */
    function holdFor(engine: FakeEngine, on = false): EngineHoldLike & { on: boolean } {
      const hold = {
        on,
        hold: () => {
          engine.calls.push("hold");
          hold.on = true;
          return Promise.resolve();
        },
        release: () => {
          engine.calls.push("release");
          hold.on = false;
          return Promise.resolve();
        },
        held: () => hold.on,
      };
      return hold;
    }

    function managedTarget(
      engine: FakeEngine,
      server: ServerCalls,
      engineHold?: EngineHoldLike,
    ): RepairTarget {
      return brainTarget(engine, {
        lastTurnError: () => "load",
        turnInFlight: () => false,
        managedServer: server,
        inProcess: false,
        ...(engineHold ? { engineHold } : {}),
      });
    }

    it("with the built-in engine to stand in, offers use-built-in-engine last, as a GPU workaround (G23)", () => {
      const engine = new FakeEngine();
      const t = managedTarget(engine, serverThatAnswers(true), holdFor(engine));
      expect(t.fixes().map((f) => [f.id, f.gpu, f.restartType, f.workaround === true])).toEqual([
        ["restart-llama-server", true, true, false],
        ["use-built-in-engine", true, false, true],
      ]);
    });

    it("use-built-in-engine holds to the built-in engine, loads it, and checks it answers", async () => {
      const engine = new FakeEngine();
      engine.override = SMALLER;
      const hold = holdFor(engine);
      await fixById(managedTarget(engine, fakeServer(), hold), "use-built-in-engine").run(signal());
      expect(engine.calls).toEqual(["override:none", "hold", "reload", "verify"]);
      expect(engine.reloadsWith).toEqual([null]);
      expect(hold.on).toBe(true);
    });

    it("a built-in engine that won't load or answer lets the hold go, so the server is tried again", async () => {
      const fails = new FakeEngine();
      fails.reloadFails = true;
      const failsHold = holdFor(fails);
      await expect(
        fixById(managedTarget(fails, fakeServer(), failsHold), "use-built-in-engine").run(signal()),
      ).rejects.toThrow("the load failed");
      expect(fails.calls).toEqual(["override:none", "hold", "reload", "release"]);
      expect(failsHold.on).toBe(false);

      const silent = new FakeEngine();
      silent.verifies = () => false;
      const silentHold = holdFor(silent);
      await expect(
        fixById(managedTarget(silent, fakeServer(), silentHold), "use-built-in-engine").run(
          signal(),
        ),
      ).rejects.toThrow(/built-in engine didn't answer/);
      expect(silent.calls).toEqual(["override:none", "hold", "reload", "verify", "release"]);
      expect(silentHold.on).toBe(false);
    });

    it("a hold his settings let go during the switch is no workaround", async () => {
      const engine = new FakeEngine();
      const hold = holdFor(engine);
      engine.verifies = () => {
        hold.on = false;
        return true;
      };
      await expect(
        fixById(managedTarget(engine, fakeServer(), hold), "use-built-in-engine").run(signal()),
      ).rejects.toThrow(/let go during the switch/);
      expect(engine.calls).toEqual(["override:none", "hold", "reload", "verify", "release"]);
    });

    it("a hold let go while it was made loads nothing for it (review finding 2)", async () => {
      const engine = new FakeEngine();
      const hold = holdFor(engine);
      hold.hold = () => {
        engine.calls.push("hold");
        // His settings changed during the switch: the hold is already gone when it returns.
        hold.on = false;
        return Promise.resolve();
      };
      await expect(
        fixById(managedTarget(engine, fakeServer(), hold), "use-built-in-engine").run(signal()),
      ).rejects.toThrow(/let go during the switch/);
      expect(engine.calls).toEqual(["override:none", "hold", "release"]);
    });

    it("a hold let go during the built-in load is not checked or worked around, and the load had the job's signal", async () => {
      const engine = new FakeEngine();
      const hold = holdFor(engine);
      const real = engine.repairReload.bind(engine);
      engine.repairReload = (given?: AbortSignal) => {
        // His Retry, pressed while her model loads.
        hold.on = false;
        return real(given);
      };
      const step = signal();
      await expect(
        fixById(managedTarget(engine, fakeServer(), hold), "use-built-in-engine").run(step),
      ).rejects.toThrow(/let go during the switch/);
      expect(engine.calls).toEqual(["override:none", "hold", "reload", "release"]);
      expect(engine.reloadSignals).toEqual([step]);
    });

    it("while held, the check asks the built-in engine, never the server", async () => {
      const engine = new FakeEngine();
      const server = serverThatAnswers(false);
      const t = managedTarget(engine, server, holdFor(engine, true));
      expect((await t.verify(signal())).ok).toBe(true);
      expect(engine.calls).toEqual(["verify"]);
      expect(server.calls).toEqual([]);
    });

    it("restart-llama-server lets a hold go first: it proves the server, not the stand-in", async () => {
      const engine = new FakeEngine();
      const server = fakeServer();
      const hold = holdFor(engine, true);
      await fixById(managedTarget(engine, server, hold), "restart-llama-server").run(signal());
      expect(engine.calls).toEqual(["override:none", "release"]);
      expect(server.calls).toEqual(["stop", "start"]);
      expect(hold.on).toBe(false);

      // With no hold on, it still asks: a release with nothing held does nothing.
      const quiet = new FakeEngine();
      const off = holdFor(quiet);
      await fixById(managedTarget(quiet, fakeServer(), off), "restart-llama-server").run(signal());
      expect(quiet.calls).toEqual(["override:none", "release"]);
      expect(off.on).toBe(false);
    });

    it("restart-llama-server waits for a release under way, so the server never shares the card", async () => {
      const engine = new FakeEngine();
      const server = fakeServer();
      let released: () => void = () => undefined;
      // His settings let the hold go a moment ago: it reads let go, but her model is still leaving.
      const leaving: EngineHoldLike = {
        hold: () => Promise.resolve(),
        held: () => false,
        release: () =>
          new Promise<void>((resolve) => {
            released = resolve;
          }),
      };
      const run = fixById(managedTarget(engine, server, leaving), "restart-llama-server").run(
        signal(),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(server.calls).toEqual([]);
      released();
      await run;
      expect(server.calls).toEqual(["stop", "start"]);
    });

    it("under a supervisor, a server that never comes back ends worked around on the built-in engine, tried once", async () => {
      const { clock, sup } = supervisor();
      const engine = new FakeEngine();
      const hold = holdFor(engine);
      sup.addTarget(managedTarget(engine, serverThatAnswers(false), hold));
      const outcome = await settle(
        clock,
        sup.runJob("brain", { target: "brain", errorClass: "load" }, "turn-error"),
      );
      expect(outcome).toBe("worked_around");
      const [job] = sup.state().jobs;
      expect(job?.fixThatWorked).toBe("use-built-in-engine");
      expect(job?.attempts.map((a) => a.fix)).toEqual([
        "restart-llama-server",
        "use-built-in-engine",
      ]);
      expect(hold.on).toBe(true);
    });

    it("under a supervisor, only restarts the server, and never loads in-process", async () => {
      const { clock, sup } = supervisor();
      const engine = new FakeEngine();
      const server = serverThatAnswers(false);
      sup.addTarget(
        brainTarget(engine, {
          lastTurnError: () => "load",
          turnInFlight: () => false,
          managedServer: server,
          inProcess: false,
        }),
      );
      const outcome = await settle(
        clock,
        sup.runJob("brain", { target: "brain", errorClass: "load" }, "turn-error"),
      );
      expect(outcome).toBe("gave_up");
      const [job] = sup.state().jobs;
      expect(new Set(job?.attempts.map((a) => a.fix))).toEqual(new Set(["restart-llama-server"]));
      expect(engine.calls.filter((c) => c.startsWith("reload") || c === "verify")).toEqual([]);
    });
  });

  it("rehash calls off any work-around, checks the file, then reloads so the attempt can verify", async () => {
    const engine = new FakeEngine();
    engine.override = SMALLER;
    await fixById(target(engine), "rehash").run(signal());
    expect(engine.calls).toEqual(["override:none", "rehash", "reload"]);
    expect(engine.reloadsWith).toEqual([null]);
  });

  it("rehash fails, and reloads nothing, when a reply began during the hash", async () => {
    const engine = new FakeEngine();
    let replying = false;
    let release: () => void = () => undefined;
    engine.hashGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      engine.hashStarted = resolve;
    });
    const t = brainTarget(engine, { lastTurnError: () => "load", turnInFlight: () => replying });
    const run = fixById(t, "rehash").run(signal());
    await started;
    replying = true;
    release();
    await expect(run).rejects.toThrow("A reply began during the check; the brain was left loaded.");
    expect(engine.calls).toEqual(["override:none", "rehash"]);
  });

  it("smaller-brain sets the override to a smaller brain on disk, then reloads", async () => {
    const engine = new FakeEngine();
    await fixById(target(engine), "smaller-brain").run(signal());
    expect(engine.calls).toEqual(["smaller", "override:Small", "reload:Small"]);
  });

  it("a smaller-brain fix whose load fails leaves no override behind", async () => {
    const engine = new FakeEngine();
    engine.reloadFails = true;
    await expect(fixById(target(engine), "smaller-brain").run(signal())).rejects.toThrow(
      "the load failed",
    );
    expect(engine.calls).toEqual(["smaller", "override:Small", "reload:Small", "override:none"]);
    expect(engine.override).toBeNull();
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
    expect(await target(engine).verify(signal())).toEqual({
      ok: true,
      what: "it loaded and answered a short prompt",
    });
    engine.verifies = () => false;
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

function supervisor(): { clock: FakeRepairClock; sup: RepairSupervisor } {
  const clock = new FakeRepairClock();
  const sup = new RepairSupervisor({
    host: "daemon",
    journal: new FakeJournal(),
    clock,
    maxAttempts: () => 10,
    gpuFree: () => true,
  });
  return { clock, sup };
}

describe("the brain target under a supervisor", () => {
  it("a smaller brain that verifies is reported as a work-around", async () => {
    const { clock, sup } = supervisor();
    const engine = new FakeEngine();
    // His chosen brain stays broken; only the smaller one answers.
    engine.verifies = (loadedWith) => loadedWith !== null;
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

  it("after a smaller brain fails its check, a repeated reload that verifies proves his chosen brain", async () => {
    const { clock, sup } = supervisor();
    const engine = new FakeEngine();
    // Three checks fail (reload, rehash, smaller-brain), then the brain comes back.
    const results = [false, false, false];
    engine.verifies = () => results.shift() ?? true;
    sup.addTarget(target(engine, { lastTurnError: "load" }));
    const outcome = await settle(
      clock,
      sup.runJob("brain", { target: "brain", errorClass: "load" }, "turn-error"),
    );
    expect(outcome).toBe("fixed");
    const [job] = sup.state().jobs;
    expect(job?.fixThatWorked).toBe("reload");
    expect(job?.attempts.map((a) => a.fix)).toEqual([
      "reload",
      "rehash",
      "smaller-brain",
      "reload",
    ]);
    // The reload that verified loaded his chosen brain, not the smaller one.
    expect(engine.reloadsWith).toEqual([null, null, SMALLER, null]);
    expect(engine.override).toBeNull();
  });

  it("a reload refused for want of any usable card stops the job: no rehash, no smaller brain, no report", async () => {
    const { clock, sup } = supervisor();
    const engine = new FakeEngine();
    // The real engine marks itself on that refusal; this stand-in copies it.
    engine.repairReload = () => {
      engine.calls.push("reload");
      engine.needsGraphicsCard = true;
      return Promise.reject(needsCard("no-gpu"));
    };
    sup.addTarget(target(engine, { lastTurnError: "load" }));
    const outcome = await settle(
      clock,
      sup.runJob("brain", { target: "brain", errorClass: "load" }, "turn-error"),
    );
    expect(outcome).toBe("cancelled");
    const [job] = sup.state().jobs;
    expect(job?.attempts.map((a) => a.fix)).toEqual(["reload"]);
    expect(job?.detail).toMatch(/needs a graphics card/);
    expect(engine.calls).toEqual(["override:none", "reload"]);
    expect(sup.state().givenUp).toEqual([]);
  });

  it("a turn too slow on this processor ends its job untried: no reload, no server restart, nothing 'fixed' (G25)", async () => {
    const { clock, sup } = supervisor();
    const engine = new FakeEngine();
    const server = fakeServer();
    sup.addTarget(target(engine, { lastTurnError: "too-slow", managedServer: server }));
    const outcome = await settle(
      clock,
      sup.runJob("brain", { target: "brain", errorClass: "too-slow" }, "turn-error"),
    );
    expect(outcome).toBe("cancelled");
    const [job] = sup.state().jobs;
    expect(job?.attempts).toEqual([]);
    expect(job?.fixThatWorked).toBeNull();
    expect(job?.detail).toBe(TOO_SLOW_NOTE);
    expect(engine.calls).toEqual([]);
    expect(server.calls).toEqual([]);
    expect(sup.state().givenUp).toEqual([]);
  });

  it("a good turn during a try ends the job before its next fix: no rehash, no smaller brain, no latch", async () => {
    const { clock, sup } = supervisor();
    const engine = new FakeEngine();
    engine.verifies = () => false;
    let lastTurnError: ErrorClass | null = "load";
    let okAt: number | null = null;
    let letGo: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const reload = engine.repairReload.bind(engine);
    engine.repairReload = async () => {
      await held;
      return reload();
    };
    sup.addTarget(
      brainTarget(engine, {
        lastTurnError: () => lastTurnError,
        lastTurnOkAt: () => okAt,
        turnInFlight: () => false,
      }),
    );
    const job = sup.runJob("brain", { target: "brain", errorClass: "load" }, "turn-error");
    await clock.advance(1_000);
    // While the reload runs, a turn of hers goes well (never seen as a use: it fell between reads).
    lastTurnError = null;
    okAt = clock.now();
    letGo();
    expect(await settle(clock, job)).toBe("cancelled");
    const [ended] = sup.state().jobs;
    expect(ended?.detail).toBe(WORKS_NOW_NOTE);
    expect(ended?.attempts.map((a) => a.fix)).toEqual(["reload"]);
    expect(engine.calls).toEqual(["override:none", "reload", "verify"]);
    expect(sup.state().givenUp).toEqual([]);
  });

  it("a good turn followed by a failed one does not end the job: its next fix runs", async () => {
    const { clock, sup } = supervisor();
    const engine = new FakeEngine();
    engine.verifies = () => false;
    let lastTurnError: ErrorClass | null = "load";
    let okAt: number | null = null;
    let letGo: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const reload = engine.repairReload.bind(engine);
    engine.repairReload = async () => {
      await held;
      return reload();
    };
    sup.addTarget(
      brainTarget(engine, {
        lastTurnError: () => lastTurnError,
        lastTurnOkAt: () => okAt,
        turnInFlight: () => false,
      }),
    );
    const job = sup.runJob("brain", { target: "brain", errorClass: "load" }, "turn-error");
    await clock.advance(1_000);
    okAt = clock.now();
    // The next turn fails again: the brain is still broken.
    lastTurnError = "load";
    letGo();
    await settle(clock, job);
    expect(engine.calls).toContain("rehash");
  });

  it("a good turn from before the job began does not end it", async () => {
    const { clock, sup } = supervisor();
    const engine = new FakeEngine();
    engine.verifies = () => false;
    await clock.advance(1_000);
    const okAt = clock.now() - 500;
    sup.addTarget(
      brainTarget(engine, {
        lastTurnError: () => null,
        lastTurnOkAt: () => okAt,
        turnInFlight: () => false,
      }),
    );
    await settle(clock, sup.runJob("brain", { target: "brain", errorClass: "load" }, "turn-error"));
    expect(engine.calls).toContain("rehash");
  });

  it("a job waiting behind a turn longer than 5 min ends with no give-up when the turn succeeds (NB3)", async () => {
    const { clock, sup } = supervisor();
    const engine = new FakeEngine();
    let lastTurnError: ErrorClass | null = "load";
    let turnInFlight = true;
    sup.addTarget(
      brainTarget(engine, {
        lastTurnError: () => lastTurnError,
        turnInFlight: () => turnInFlight,
      }),
    );
    const job = sup.runJob("brain", { target: "brain", errorClass: "load" }, "turn-error");
    // His next turn runs a long tool loop, well past the five minutes a stuck flag gets.
    await clock.advance(IN_USE_WAIT_CAP_MS + 2 * 60_000);
    expect(sup.state().jobs[0]?.outcome).toBeNull();
    // Her brain answers: the good turn clears the kept error, then the turn ends.
    lastTurnError = null;
    turnInFlight = false;
    expect(await settle(clock, job)).toBe("cancelled");
    const [ended] = sup.state().jobs;
    expect(ended?.detail).toBe(WORKS_NOW_NOTE);
    expect(ended?.attempts).toEqual([]);
    // Nothing reloaded a brain that works, and nothing latched against a later repair.
    expect(engine.calls).toEqual([]);
    expect(sup.state().givenUp).toEqual([]);
  });

  it("a job waiting behind a turn that left her brain needing a card ends with that note, not 'no longer broken'", async () => {
    const { clock, sup } = supervisor();
    const engine = new FakeEngine();
    let turnInFlight = true;
    sup.addTarget(
      brainTarget(engine, { lastTurnError: () => "load", turnInFlight: () => turnInFlight }),
    );
    const job = sup.runJob("brain", { target: "brain", errorClass: "load" }, "turn-error");
    await clock.advance(60_000);
    // That turn's load was refused for want of a usable card.
    engine.needsGraphicsCard = true;
    turnInFlight = false;
    expect(await settle(clock, job)).toBe("cancelled");
    expect(sup.state().jobs[0]?.detail).toMatch(/needs a graphics card/);
    expect(engine.calls).toEqual([]);
  });

  it("a turn that never ends still gives up once the turn's cap passes, if the brain still reads broken", async () => {
    const { clock, sup } = supervisor();
    const engine = new FakeEngine();
    sup.addTarget(target(engine, { lastTurnError: "load", turnInFlight: true }));
    const start = clock.now();
    const job = sup.runJob("brain", { target: "brain", errorClass: "load" }, "turn-error");
    await clock.advance(60 * 60_000 - 30_000);
    expect(sup.state().jobs[0]?.outcome).toBeNull();
    expect(await settle(clock, job)).toBe("gave_up");
    const [ended] = sup.state().jobs;
    expect(ended?.detail).toBe(IN_USE_NOTE);
    expect((ended?.endedAt ?? 0) - start).toBeGreaterThanOrEqual(60 * 60_000);
    expect(engine.calls).toEqual([]);
  });
});

describe("a download he paused (I1)", () => {
  it("a job whose download he pauses ends stopped, untried and unreported, with no reload", async () => {
    const { clock, sup } = supervisor();
    const engine = new FakeEngine();
    // The first reload fails as the paused download makes it fail; he paused it meanwhile.
    engine.repairReload = () => {
      engine.calls.push("reload");
      engine.downloadPaused = true;
      return Promise.reject(new Error("This operation was aborted"));
    };
    sup.addTarget(target(engine, { lastTurnError: "load" }));
    const outcome = await settle(
      clock,
      sup.runJob("brain", { target: "brain", errorClass: "load" }, "turn-error"),
    );
    expect(outcome).toBe("cancelled");
    const [job] = sup.state().jobs;
    expect(job?.attempts.map((a) => a.fix)).toEqual(["reload"]);
    expect(job?.detail).toMatch(/download was paused/);
    expect(engine.calls.filter((c) => c === "reload")).toHaveLength(1);
  });

  it("pausing a download a turn started leaves it paused: no repair reload resumes it", async () => {
    const { engine } = await makeEngine({ choice: "standard" });
    let fetches = 0;
    let fetched: () => void = () => undefined;
    const downloading = new Promise<void>((resolve) => {
      fetched = resolve;
    });
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      fetches += 1;
      fetched();
      const signal = init?.signal ?? undefined;
      // A download that sends nothing until it is stopped.
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener("abort", () =>
            controller.error(new DOMException("This operation was aborted", "AbortError")),
          );
        },
      });
      return Promise.resolve(
        new Response(body, { status: 200, headers: { "content-length": "1000" } }),
      );
    });
    const turn = engine.session("Her instructions");
    turn.catch(() => undefined);
    await downloading;
    expect(engine.downloadState().state).toBe("downloading");
    engine.pauseDownload();
    const error: unknown = await turn.then(
      () => null,
      (e: unknown) => e,
    );
    expect((error as Error).name).toBe("AbortError");
    expect(engine.downloadPaused).toBe(true);

    const t = brainTarget(engine, { lastTurnError: () => "load", turnInFlight: () => false });
    expect(await t.probe()).toEqual({ state: "off" });
    expect(t.standDown?.()).toMatch(/download was paused/);
    await expect(engine.repairReload()).rejects.toThrow(/paused/);
    // Still his pause, and no new download began.
    expect(engine.downloadPaused).toBe(true);
    expect(fetches).toBe(1);
  });

  it("a download paused for one brain leaves another brain he switches to repairable (NB2)", async () => {
    const { engine, dir } = await makeEngine({ choice: "standard" });
    let fetched: () => void = () => undefined;
    const downloading = new Promise<void>((resolve) => {
      fetched = resolve;
    });
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      fetched();
      const signal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener("abort", () =>
            controller.error(new DOMException("This operation was aborted", "AbortError")),
          );
        },
      });
      return Promise.resolve(
        new Response(body, { status: 200, headers: { "content-length": "1000" } }),
      );
    });
    // He starts her brain's download from Settings, then pauses it.
    await engine.startBackgroundDownload();
    await downloading;
    engine.pauseDownload();
    // The download lets go, as it does long before he could pick another brain.
    await (engine as unknown as { bgDownloadPromise: Promise<unknown> }).bgDownloadPromise;
    expect(engine.downloadPaused).toBe(true);

    // He switches to a brain already on disk: its repair has nothing to do with the paused one.
    const onDisk = join(dir, "on-disk-brain.gguf");
    await writeFile(onDisk, "on-disk brain bytes");
    await engine.setChoice(onDisk);
    expect(engine.downloadState()).toMatchObject({ state: "paused", tier: "standard" });
    expect(engine.downloadPaused).toBe(false);
    const t = brainTarget(engine, { lastTurnError: () => "load", turnInFlight: () => false });
    expect(await t.probe()).toEqual({ state: "broken", errorClass: "load" });
    expect(t.standDown?.()).toBeNull();

    // Back on the brain whose download he paused, the pause still counts.
    await engine.setChoice("standard");
    expect(engine.downloadPaused).toBe(true);
    expect(await t.probe()).toEqual({ state: "off" });
  });
});

describe("the daemon's host over a real engine", () => {
  it("a brain job that gives up right after a failed smaller brain leaves no work-around behind", async () => {
    const { engine, chosenPath, smallerPath } = await engineOnFile();
    const smaller: ResolvedModel = { label: "Smaller brain", path: smallerPath, download: null };
    vi.spyOn(engine, "smallerOnDisk").mockResolvedValue(smaller);
    // Every check fails: his brain and the smaller one load, and neither answers.
    llm.state.answer = "  ";
    const rig = await makeRig({ engine });
    await rig.config.update({ selfRepair: { enabled: true, maxAttempts: 3 } });
    await rig.start();
    const ended = nextEvent(rig, (e) => e.phase === "gave_up");
    rig.handle.hint({ kind: "turn-error", errorClass: "load" });
    // No time needs to pass: the first three fixes run back to back, and the engine's own work
    // is real. The clock is left alone so a slow check never reads as a timed-out one.
    await ended;
    await rig.handle.whenReported();

    const [job] = await rig.handle.journal.jobs();
    expect(job?.attempts.map((a) => a.fix)).toEqual(["reload", "rehash", "smaller-brain"]);
    expect(llm.state.loads.map((l) => l.modelPath)).toEqual([chosenPath, chosenPath, smallerPath]);
    // The smaller brain is put away and the override is gone.
    expect(loadedOf(engine)).toBeNull();
    expect((engine as unknown as { repairOverride: unknown }).repairOverride).toBeNull();
    // Her next turn loads his chosen brain.
    await engine.session("Her instructions");
    expect(llm.state.loads.at(-1)?.modelPath).toBe(chosenPath);
  });

  /** A brain job whose first fix (a reload of his own brain) is held at llama's load for good. */
  async function jobStuckInReload(): Promise<{
    rig: Awaited<ReturnType<typeof makeRig>>;
    release: () => void;
  }> {
    const { engine } = await engineOnFile();
    let release: () => void = () => undefined;
    llm.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      llm.state.loadStarted = resolve;
    });
    const rig = await makeRig({ engine });
    await rig.start();
    rig.handle.hint({ kind: "turn-error", errorClass: "load" });
    await started;
    return { rig, release };
  }

  it("a brain job stopped during his own brain's reload holds up no later report", async () => {
    const { rig, release } = await jobStuckInReload();
    try {
      const cancelled = nextEvent(rig, (e) => e.kind === "brain" && e.phase === "cancelled");
      await rig.rpc("repair.stop", { target: "brain" });
      await cancelled;
      const found = nextEvent(rig, (e) => e.phase === "needs_code_fix");
      rig.handle.hint({
        kind: "own-code",
        tool: "web_search",
        codeSuspect: { errorClass: "programming", topFrame: "src/core/web.ts:3" },
      });
      await found;
      // The load is still held: the reports queued behind the cancelled job are made anyway.
      await rig.handle.whenReported();
      expect(rig.notices).toHaveLength(1);
      expect(llm.state.loads).toHaveLength(1);
      await rig.stop();
    } finally {
      release();
    }
  });

  it("stop() during his own brain's reload finishes without waiting for the load", async () => {
    const { rig, release } = await jobStuckInReload();
    try {
      const cancelled = nextEvent(rig, (e) => e.kind === "brain" && e.phase === "cancelled");
      await rig.stop();
      await cancelled;
      expect(llm.state.loads).toHaveLength(1);
      const records = (await rig.handle.journal.jobs()).map((j) => j.outcome);
      expect(records).toEqual(["cancelled"]);
    } finally {
      release();
    }
  });
});
