/** The model in this process, loaded ahead of a message: only from the disk, and put away again. */
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalEngine } from "../src/core/engine.ts";
import type { CardMemory } from "../src/core/engine/modelLoader.ts";
import type { HardwareProfile } from "../src/core/hardwareTuner.ts";
import { BRAIN_MODELS, type BrainModel } from "../src/core/models.ts";
import { recordPinVerified } from "../src/core/pinnedDigest.ts";

const llm = vi.hoisted(() => {
  const state = {
    loads: 0,
    loaded: [] as string[],
    disposed: 0,
    gate: null as Promise<void> | null,
    card: null as { total: number; free: number } | null,
  };
  class FakeChatSession {
    readonly chatWrapper = null;
    readonly systemPrompt: string;
    constructor(options: { systemPrompt?: string }) {
      this.systemPrompt = options.systemPrompt ?? "";
    }
    getChatHistory(): unknown[] {
      return this.systemPrompt === "" ? [] : [{ type: "system", text: this.systemPrompt }];
    }
    setChatHistory(): void {}
    promptWithMeta(): Promise<never> {
      return Promise.reject(new Error("no turn runs in these tests"));
    }
    decide(): Promise<never> {
      return Promise.reject(new Error("no turn runs in these tests"));
    }
    dispose(): void {}
  }
  class QwenChatWrapper {
    readonly variation = "stand-in";
  }
  const llama = {
    get gpu(): "vulkan" | false {
      return state.card === null ? false : "vulkan";
    },
    getVramState: async () => state.card,
    async loadModel({ modelPath }: { modelPath: string }): Promise<unknown> {
      state.loads += 1;
      state.loaded.push(modelPath);
      if (state.gate) await state.gate;
      return {
        flashAttentionSupported: false,
        createContext: async () => ({ getSequence: () => ({}), dispose: async () => undefined }),
        dispose: async () => {
          state.disposed += 1;
        },
      };
    },
    dispose: async () => undefined,
  };
  return { state, FakeChatSession, QwenChatWrapper, llama };
});

vi.mock("node-llama-cpp", () => ({
  getLlama: async () => llm.llama,
  LlamaChatSession: llm.FakeChatSession,
  QwenChatWrapper: llm.QwenChatWrapper,
}));

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  Object.assign(llm.state, { loads: 0, loaded: [], disposed: 0, gate: null, card: null });
});

async function engineWith(options: { here: boolean; idleUnloadMs?: number }): Promise<LocalEngine> {
  const dir = await mkdtemp(join(tmpdir(), "astra-engine-warm-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "brain.gguf");
  if (options.here) await writeFile(file, "weights");
  const engine = new LocalEngine({
    modelsDir: join(dir, "models"),
    choice: file,
    contextSize: 4096,
    idleUnloadMs: options.idleUnloadMs ?? 0,
    onStatus: () => undefined,
  });
  cleanups.push(() => engine.dispose());
  return engine;
}

const GIB = 1024 ** 3;

/** Brain "auto" on a PC with this card, and these of the app's brains on the disk. */
async function autoEngine(
  card: CardMemory,
  here: readonly BrainModel["id"][],
  gameOnCard?: () => Promise<string | null>,
): Promise<{ engine: LocalEngine; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "astra-engine-auto-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  for (const tier of here) {
    const { fileName, sizeBytes, sha256 } = BRAIN_MODELS[tier];
    // The right size, and no room taken on the disk.
    const file = await open(join(dir, fileName), "w");
    await file.truncate(sizeBytes);
    await file.close();
    await recordPinVerified(join(dir, fileName), { sha256 });
  }
  const profile: HardwareProfile = {
    gpuName: "Test card",
    totalVramBytes: card.total,
    freeVramBytes: card.free,
    systemRamBytes: 64 * GIB,
    cpuThreads: 16,
    activeGameOrRender: false,
  };
  const engine = new LocalEngine({
    modelsDir: dir,
    choice: "auto",
    contextSize: 4096,
    idleUnloadMs: 0,
    hardwareProfile: async () => profile,
    ...(gameOnCard ? { gameOnCard } : {}),
    onStatus: () => undefined,
  });
  cleanups.push(() => engine.dispose());
  return { engine, dir };
}

describe("warming the model in this process", () => {
  it("loads it once, and the first message finds it there with its own instructions", async () => {
    const engine = await engineWith({ here: true });
    expect(await engine.localModelFile(null)).toMatch(/brain\.gguf$/);
    expect(await engine.warm()).toBe(true);
    expect(engine.isLocalModelLoaded()).toBe(true);
    expect(await engine.warm()).toBe(false);
    const session = (await engine.session("Be kind.")) as unknown as { systemPrompt: string };
    expect(session.systemPrompt).toContain("Be kind.");
    expect(llm.state.loads).toBe(1);
  });

  it("puts it away after the usual idle time when no message comes", async () => {
    const engine = await engineWith({ here: true, idleUnloadMs: 30 });
    await engine.warm();
    await vi.waitFor(() => expect(engine.isLocalModelLoaded()).toBe(false));
    expect(llm.state.disposed).toBe(1);
  });

  it("begins the idle time anew at every sign of a message", async () => {
    const minutes = (count: number): number => count * 60_000;
    const engine = await engineWith({ here: true, idleUnloadMs: minutes(10) });
    await engine.warm();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanups.push(async () => void vi.useRealTimers());
    expect(await engine.warm()).toBe(false);
    await vi.advanceTimersByTimeAsync(minutes(9));
    await engine.warm();
    await vi.advanceTimersByTimeAsync(minutes(9));
    expect(engine.isLocalModelLoaded()).toBe(true);
    await vi.advanceTimersByTimeAsync(minutes(2));
    expect(engine.isLocalModelLoaded()).toBe(false);
  });

  it("leaves the countdown to a message that came while it loaded", async () => {
    let open: () => void = () => undefined;
    llm.state.gate = new Promise((resolve) => {
      open = resolve;
    });
    const engine = await engineWith({ here: true, idleUnloadMs: 30 });
    const warming = engine.warm();
    const session = engine.session("Be kind.");
    open();
    await Promise.all([warming, session]);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(engine.isLocalModelLoaded()).toBe(true);
    engine.restingNow();
    await vi.waitFor(() => expect(engine.isLocalModelLoaded()).toBe(false));
    expect(llm.state.loads).toBe(1);
  });

  it("never fetches one that is not here", async () => {
    const engine = await engineWith({ here: false });
    expect(await engine.localModelFile(null)).toBeNull();
    expect(await engine.warm()).toBe(false);
    expect(llm.state.loads).toBe(0);
  });

  it.each<[string, number, readonly BrainModel["id"][], BrainModel["id"]]>([
    ["the largest of two that fits a big card", 32, ["standard", "large"], "large"],
    ["the smaller of two where the card is no bigger", 16, ["standard", "large"], "standard"],
    ["what is here in place of the one the card is for", 32, ["small", "standard"], "standard"],
  ])("weighs the file it will load, under auto: %s", async (_what, cardGb, here, expected) => {
    const card: CardMemory = { total: cardGb * GIB, free: cardGb * GIB };
    const { engine, dir } = await autoEngine(card, here);
    const weighed = await engine.localModelFile(card);
    expect(weighed).toBe(join(dir, BRAIN_MODELS[expected].fileName));
    // Not known to the engine before it asks the card, so the profile of this PC decides too.
    expect(await engine.localModelFile(null)).toBe(weighed);
    llm.state.card = card;
    await engine.warm();
    expect(llm.state.loaded).toEqual([weighed]);
  });

  it("weighs the small brain when a game has the card and there is no room beside it", async () => {
    const card: CardMemory = { total: 16 * GIB, free: 2 * GIB };
    const { engine, dir } = await autoEngine(card, ["small", "standard"], async () => "a game");
    const weighed = await engine.localModelFile(card);
    expect(weighed).toBe(join(dir, BRAIN_MODELS.small.fileName));
    llm.state.card = card;
    await engine.warm();
    expect(llm.state.loaded).toEqual([weighed]);
  });
});
