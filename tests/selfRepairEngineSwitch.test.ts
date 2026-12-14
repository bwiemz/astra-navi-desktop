/**
 * G23: the daemon's side of the engine hold. `setBuiltInEngineHold` moves her replies from the
 * managed server to her built-in engine and back, and `managedServerBinary` names the binary the
 * server would run, for the hold's fingerprint. Run on the real cascade controller and model
 * router with a stand-in engine: no server is ever started, and no model is loaded.
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatHistoryItem } from "node-llama-cpp";
import { ConfigSchema, ConfigStore, type Config } from "../src/core/config.ts";
import { LocalEngine } from "../src/core/engine.ts";
import { ManagedLlamaServerBackend } from "../src/core/llamaServerBackend.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import type { ChatSessionLike } from "../src/core/openaiBackend.ts";
import type { ModelSpec, ProviderAdapter } from "../src/core/providers/types.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { BUILT_IN_UNLOAD_WAIT_MS } from "../src/daemon/handlers/builtInEngineHold.ts";
import {
  createCloudCascadeHandlers,
  type CloudCascadeController,
} from "../src/daemon/handlers/cloudCascadeHandlers.ts";
import { consentGivenGate } from "./helpers/consentGate.ts";

type HandlerDeps = Parameters<typeof createCloudCascadeHandlers>[0];

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** Her engine as the switch reads it: what it was asked to do, and whether a model is loaded. */
class StandInEngine {
  readonly calls: string[] = [];
  loaded = false;
  /** A load under way: not loaded yet, but on its way to the card. */
  loading = false;
  /** Holds each unload until the test lets it end; unset, an unload ends at once. */
  unloadGate: Promise<void> | null = null;
  createLocalLlamaBridge(): unknown {
    return { isLoaded: () => this.loaded, prompt: async () => "", getModelLabel: () => "Small" };
  }
  routeMoved(): void {
    this.calls.push("routeMoved");
  }
  refresh(): void {
    // Disposes the session a running reply is using: the switch must never call it.
    this.calls.push("refresh");
  }
  async unload(): Promise<void> {
    this.calls.push("unload");
    await this.unloadGate;
    this.loaded = false;
    this.loading = false;
    this.calls.push("unloaded");
  }
  isLocalModelLoaded(): boolean {
    return this.loaded;
  }
  isLocalModelLoadingOrLoaded(): boolean {
    return this.loaded || this.loading;
  }
}

interface Switch {
  cascade: CloudCascadeController;
  router: ModelRouter;
  engine: StandInEngine;
  config: ConfigStore;
  binary: string;
  turn: { active: boolean };
}

/** Settings with the managed server on, pointing at a binary that exists (it is never run). */
async function managedSettings(dir: string, binary: string): Promise<Config["inference"]> {
  return ConfigSchema.parse({
    inference: {
      managedLlamaServer: { enabled: true, modelPath: join(dir, "brain.gguf"), binaryPath: binary },
    },
  }).inference;
}

async function makeSwitch(options: { withEngine?: boolean } = {}): Promise<Switch> {
  const dir = await mkdtemp(join(tmpdir(), "astra-g23-switch-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, "bin", "llama-server");
  await mkdir(join(dir, "bin"));
  await writeFile(binary, "");
  const config = new ConfigStore(join(dir, "config.json"));
  await config.update({ inference: await managedSettings(dir, binary) });
  const router = new ModelRouter({ userAddress: () => "Commander", home: dir, userName: "test" });
  const engine = new StandInEngine();
  const turn = { active: false };
  const cascade = createCloudCascadeHandlers({
    config,
    dataPath: dir,
    getModelRouter: () => router,
    getEngine: () =>
      (options.withEngine === false ? null : engine) as unknown as ReturnType<
        HandlerDeps["getEngine"]
      >,
    getBrain: () =>
      ({ isTurnActive: () => turn.active }) as unknown as ReturnType<HandlerDeps["getBrain"]>,
    getRecall: () => null,
    getResourceGovernor: () => null,
    getGameWatch: () => null,
    getCustomBrainManager: () => null,
    getCloudProfileCard: () => null,
    getOfflineCoordinator: () => null,
    getMcpHub: () => null,
    getDataRoutingPolicy: () => null,
    getCostAudit: () => null,
    getIpcServer: () => null,
    getHybridPipeline: () => null,
    activeMcpServers: () => [],
    syncWithPairedPeers: async () => ({ syncedPeers: 0 }),
    syncVaultRagFromConfig: () => undefined,
    syncDreamingTimer: () => undefined,
    syncOfflineTimer: () => undefined,
    showNotice: () => undefined,
    offMachineConsentedTargets: new Set<string>(),
  } as HandlerDeps);
  cleanups.push(() => cascade.disposeManagedLlamaServer());
  cascade.registerProvidersFromConfig(config.value);
  return { cascade, router, engine, config, binary, turn };
}

const answering = (s: Switch): string | undefined => s.router.getProvider("local-llama")?.locality;

describe("G23: the daemon moves her replies between her server and her built-in engine", () => {
  it("starts on the managed server her settings choose", async () => {
    const s = await makeSwitch();
    expect(s.cascade.getManagedLlamaServer()).not.toBeNull();
    expect(answering(s)).toBe("local-loopback");
    expect(s.cascade.isBuiltInEngineHeld()).toBe(false);
  });

  it("a hold stops the server and sends her replies to the built-in engine, on a fresh session", async () => {
    const s = await makeSwitch();
    await s.cascade.setBuiltInEngineHold(true);
    expect(s.cascade.getManagedLlamaServer()).toBeNull();
    expect(answering(s)).toBe("local-gguf");
    expect(s.cascade.isBuiltInEngineHeld()).toBe(true);
    // A session kept from the server is never reused for a held turn.
    expect(s.engine.calls).toEqual(["routeMoved"]);
  });

  it("a hold waits until the server has let go, so one model is on the graphics card", async () => {
    let letGo!: () => void;
    const stopping = vi
      .spyOn(ManagedLlamaServerBackend.prototype, "dispose")
      .mockImplementation(() => new Promise<void>((resolve) => (letGo = resolve)));
    const s = await makeSwitch();
    let held = false;
    const holding = s.cascade.setBuiltInEngineHold(true).then(() => (held = true));
    await vi.waitFor(() => expect(stopping).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(held).toBe(false);
    letGo();
    await holding;
    expect(held).toBe(true);
  });

  it("a change of his settings while held keeps the server away", async () => {
    const s = await makeSwitch();
    await s.cascade.setBuiltInEngineHold(true);
    s.cascade.registerProvidersFromConfig(s.config.value);
    expect(s.cascade.getManagedLlamaServer()).toBeNull();
    expect(answering(s)).toBe("local-gguf");
  });

  it("letting go puts the server back and unloads her built-in model at once when no reply runs", async () => {
    const s = await makeSwitch();
    await s.cascade.setBuiltInEngineHold(true);
    s.engine.loaded = true;
    await s.cascade.setBuiltInEngineHold(false);
    expect(s.cascade.getManagedLlamaServer()).not.toBeNull();
    expect(answering(s)).toBe("local-loopback");
    expect(s.cascade.isBuiltInEngineHeld()).toBe(false);
    await vi.waitFor(() =>
      expect(s.engine.calls).toEqual(["routeMoved", "routeMoved", "unload", "unloaded"]),
    );
  });

  it("letting go during a reply unloads her model only once the reply ends, never under it", async () => {
    vi.useFakeTimers();
    const s = await makeSwitch();
    await s.cascade.setBuiltInEngineHold(true);
    s.engine.loaded = true;
    s.turn.active = true;
    await s.cascade.setBuiltInEngineHold(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.engine.calls).not.toContain("unload");
    s.turn.active = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.engine.calls).toContain("unload");
  });

  it("a hold that starts again before the reply ends keeps her model loaded", async () => {
    vi.useFakeTimers();
    const s = await makeSwitch();
    await s.cascade.setBuiltInEngineHold(true);
    s.engine.loaded = true;
    s.turn.active = true;
    await s.cascade.setBuiltInEngineHold(false);
    await s.cascade.setBuiltInEngineHold(true);
    s.turn.active = false;
    await vi.advanceTimersByTimeAsync(BUILT_IN_UNLOAD_WAIT_MS);
    expect(s.engine.calls).not.toContain("unload");
  });

  it("gives up waiting on a reply that never ends, leaving her model as it is", async () => {
    vi.useFakeTimers();
    const s = await makeSwitch();
    await s.cascade.setBuiltInEngineHold(true);
    s.engine.loaded = true;
    s.turn.active = true;
    await s.cascade.setBuiltInEngineHold(false);
    await vi.advanceTimersByTimeAsync(BUILT_IN_UNLOAD_WAIT_MS + 5_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(s.engine.calls).not.toContain("unload");
  });

  it("asking for the state it is already in changes nothing", async () => {
    const s = await makeSwitch();
    await s.cascade.setBuiltInEngineHold(false);
    expect(s.engine.calls).toEqual([]);
    await s.cascade.setBuiltInEngineHold(true);
    await s.cascade.setBuiltInEngineHold(true);
    expect(s.engine.calls).toEqual(["routeMoved"]);
  });

  it("letting go waits until her built-in model is off the card, so the server never shares it", async () => {
    const s = await makeSwitch();
    await s.cascade.setBuiltInEngineHold(true);
    s.engine.loaded = true;
    let unloaded!: () => void;
    s.engine.unloadGate = new Promise<void>((resolve) => (unloaded = resolve));
    let back = false;
    const letGo = s.cascade.setBuiltInEngineHold(false).then(() => (back = true));
    await vi.waitFor(() => expect(s.engine.calls).toContain("unload"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(back).toBe(false);
    unloaded();
    await letGo;
    expect(s.engine.calls.at(-1)).toBe("unloaded");
  });

  it("letting go while her built-in model is still loading unloads it once loaded", async () => {
    const s = await makeSwitch();
    await s.cascade.setBuiltInEngineHold(true);
    s.engine.loading = true;
    await s.cascade.setBuiltInEngineHold(false);
    expect(s.engine.calls).toContain("unloaded");
  });

  it("letting go to his own choice of the built-in engine keeps the model he is about to use", async () => {
    const s = await makeSwitch();
    await s.cascade.setBuiltInEngineHold(true);
    s.engine.loaded = true;
    await s.config.update({
      inference: ConfigSchema.parse({ inference: { localEngine: "node-llama-cpp" } }).inference,
    });
    await s.cascade.setBuiltInEngineHold(false);
    expect(s.cascade.getManagedLlamaServer()).toBeNull();
    expect(s.engine.calls).not.toContain("unload");
  });

  it("never disposes the session a reply is using: the route is marked moved, nothing more", async () => {
    const s = await makeSwitch();
    s.turn.active = true;
    await s.cascade.setBuiltInEngineHold(true);
    s.engine.loaded = true;
    await s.cascade.setBuiltInEngineHold(false);
    expect(s.engine.calls).toEqual(["routeMoved", "routeMoved"]);
  });

  it("refuses with no engine running, and changes nothing", async () => {
    const s = await makeSwitch({ withEngine: false });
    await expect(s.cascade.setBuiltInEngineHold(true)).rejects.toThrow(/engine is not running/);
    expect(s.cascade.isBuiltInEngineHeld()).toBe(false);
  });

  it("a move whose registration fails is undone, so the next call makes it again", async () => {
    const s = await makeSwitch();
    const register = s.router.registerProvider.bind(s.router);
    const failing = vi.spyOn(s.router, "registerProvider").mockImplementationOnce(() => {
      throw new Error("router busy");
    });
    await expect(s.cascade.setBuiltInEngineHold(true)).rejects.toThrow("router busy");
    expect(s.cascade.isBuiltInEngineHeld()).toBe(false);
    failing.mockImplementation(register);
    await s.cascade.setBuiltInEngineHold(true);
    expect(s.cascade.isBuiltInEngineHeld()).toBe(true);
    expect(answering(s)).toBe("local-gguf");
  });

  it("names the binary the server would run, held or not, and none when no server is chosen", async () => {
    const s = await makeSwitch();
    expect(s.cascade.managedServerBinary()).toBe(s.binary);
    await s.cascade.setBuiltInEngineHold(true);
    expect(s.cascade.managedServerBinary()).toBe(s.binary);
    const pinned = ConfigSchema.parse({
      inference: { localEngine: "node-llama-cpp" },
    }).inference;
    await s.config.update({ inference: pinned });
    expect(s.cascade.managedServerBinary()).toBeNull();
  });
});

describe("G23 on her daemon", () => {
  it("status names the engine answering, and the hold's switch shows in it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-g23-daemon-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    // No brain file in a fresh folder: no server is chosen, so her built-in engine answers.
    expect(daemon.managedServerBinary()).toBeNull();
    expect((await daemon.status()).localEngine).toEqual({
      answering: "built-in",
      standingIn: false,
    });
    await daemon.setBuiltInEngineHold(true);
    expect((await daemon.status()).localEngine).toEqual({
      answering: "built-in",
      standingIn: true,
    });
    await daemon.setBuiltInEngineHold(false);
    expect((await daemon.status()).localEngine?.standingIn).toBe(false);
  });
});

/** A session on a loopback server: it keeps its own conversation, as the managed server's does. */
class ServerSession implements ChatSessionLike {
  private items: ChatHistoryItem[] = [];
  /** When set, a prompt waits here before it answers: a reply still running. */
  gate: Promise<void> | null = null;
  disposed = false;
  getChatHistory(): ChatHistoryItem[] {
    return [...this.items];
  }
  setChatHistory(items: ChatHistoryItem[]): void {
    this.items = [...items];
  }
  async prompt(text: string): Promise<string> {
    this.items.push({ type: "user", text });
    await this.gate;
    const reply = `heard: ${text}`;
    this.items.push({ type: "model", response: [reply] });
    return reply;
  }
  decide(): Promise<{ claimed: { value: number } }> {
    return Promise.resolve({ claimed: { value: 0 } });
  }
  dispose(): void {
    this.disposed = true;
  }
}

/** Her brain's server on loopback, as the router sees it; each session it opens is kept. */
class LoopbackServer implements ProviderAdapter {
  readonly id = "local-llama" as const;
  readonly locality = "local-loopback" as const;
  readonly sessions: ServerSession[] = [];
  getModelSpec(modelId: string): ModelSpec {
    return {
      provider: "local-llama",
      modelId,
      label: "Small",
      locality: "local-loopback",
      supportsTools: true,
      supportsVision: false,
      supportsStructuredOutput: true,
      contextWindow: 8192,
    };
  }
  isAvailable(): Promise<{ ok: boolean }> {
    return Promise.resolve({ ok: true });
  }
  readyWithoutDownload(): boolean {
    return true;
  }
  complete(): Promise<never> {
    return Promise.reject(new Error("not used here"));
  }
  createSession(): ChatSessionLike {
    const session = new ServerSession();
    this.sessions.push(session);
    return session;
  }
}

describe("G23 on her real engine: a move keeps the conversation", () => {
  async function engineOnServer(): Promise<{ engine: LocalEngine; server: LoopbackServer }> {
    const dir = await mkdtemp(join(tmpdir(), "astra-g23-engine-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const server = new LoopbackServer();
    const router = new ModelRouter({ modelCallGate: consentGivenGate(), home: dir });
    router.registerProvider(server);
    router.bindTask({ taskId: "default", provider: "local-llama", modelId: "auto" });
    const engine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 8192,
      idleUnloadMs: 0,
      modelRouter: router,
      onStatus: () => undefined,
    });
    cleanups.push(() => engine.dispose());
    return { engine, server };
  }

  const userTurns = (items: readonly ChatHistoryItem[]): string[] =>
    items.flatMap((item) => (item.type === "user" ? [item.text] : []));

  it("the turns on the old engine's session carry over to the new one", async () => {
    const { engine, server } = await engineOnServer();
    const before = await engine.session("You are Astra Navi.");
    await before.prompt("one");
    await before.prompt("two");
    engine.routeMoved();
    // Read before the new session is open, too: her history still holds those turns.
    expect(userTurns(engine.getHistory())).toEqual(["one", "two"]);
    const after = await engine.session("You are Astra Navi.");
    expect(after).not.toBe(before);
    expect(server.sessions[0]?.disposed).toBe(true);
    expect(userTurns(after.getChatHistory())).toEqual(["one", "two"]);
  });

  it("a reply running at the move ends on its session, and is kept", async () => {
    const { engine, server } = await engineOnServer();
    const before = await engine.session("You are Astra Navi.");
    await before.prompt("one");
    let answer: () => void = () => undefined;
    const running = server.sessions[0];
    if (running === undefined) throw new Error("no session");
    running.gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const reply = before.prompt("two");
    engine.routeMoved();
    expect(running.disposed).toBe(false);
    answer();
    expect(await reply).toBe("heard: two");
    const after = await engine.session("You are Astra Navi.");
    expect(userTurns(after.getChatHistory())).toEqual(["one", "two"]);
    expect(after.getChatHistory().at(-1)).toEqual({ type: "model", response: ["heard: two"] });
  });
});
