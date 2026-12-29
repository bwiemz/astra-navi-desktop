/**
 * A stand-in daemon for the self-repair host: a real sealed journal, real settings and a real
 * Initiative (with a real episode store), and her MCP hub, voice, Reach, game watch and the rest
 * as small fakes a test steers. Time is a `FakeRepairClock`: nothing here waits on the wall clock.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttentionArbiter, type AttentionSignals } from "../../src/core/attention.ts";
import { ConfigStore } from "../../src/core/config.ts";
import { EncryptedStore } from "../../src/core/encryptedStore.ts";
import { EpisodicGraph } from "../../src/core/episodic.ts";
import { Initiative, type ShipEvent } from "../../src/core/initiative.ts";
import {
  McpServerConfigSchema,
  type McpHub,
  type McpServerConfig,
  type McpServerRuntimeStatus,
  type McpToolDescriptor,
} from "../../src/core/mcpClient.ts";
import type { MissionSafetyState } from "../../src/core/missions.ts";
import { FakeRepairClock } from "../../src/core/selfRepair/clock.ts";
import type { ServerFingerprint } from "../../src/core/selfRepair/serverFingerprint.ts";
import type { ErrorClass } from "../../src/core/selfRepair/signature.ts";
import type { RepairHintSink } from "../../src/core/selfRepair/supervisor.ts";
import { HerStore } from "../../src/core/store.ts";
import type { DaemonRpcContext } from "../../src/daemon/ipcServer.ts";
import type { DaemonSubsystemContext, SubsystemLifecycleHooks } from "../../src/daemon/runtime.ts";
import type { CodeFixSeams } from "../../src/daemon/selfRepairCodeFix.ts";
import {
  registerSelfRepairSubsystem,
  type EngineForRepair,
  type ManagedServerForRepair,
  type SelfRepairDaemon,
  type SelfRepairHandle,
} from "../../src/daemon/selfRepairSubsystem.ts";
import type { RepairChangedEvent } from "../../src/shared/repairEvents.ts";

export const TOOL: McpToolDescriptor = { name: "read" };
export const START_MS = Date.UTC(2026, 11, 13, 9, 0, 0);

export type ConnectResult = Awaited<ReturnType<McpHub["connectServer"]>>;

/** Her MCP hub, as far as the repair target reads it. */
export class FakeHub {
  servers: McpServerConfig[] = [];
  readonly statuses = new Map<string, McpServerRuntimeStatus>();
  readonly connects: string[] = [];
  statusReads = 0;
  /** What a reconnect does; by default it comes back with one tool. */
  onConnect: (id: string) => Promise<ConnectResult> = (id) => {
    this.statuses.set(id, { id, connected: true, tools: [TOOL], error: null });
    return Promise.resolve({ ok: true, tools: [TOOL] });
  };

  listServers(): readonly McpServerConfig[] {
    return this.servers;
  }

  statusFor(id: string): McpServerRuntimeStatus {
    this.statusReads += 1;
    return this.statuses.get(id) ?? { id, connected: false, tools: [], error: null };
  }

  connectServer(id: string): Promise<ConnectResult> {
    this.connects.push(id);
    return this.onConnect(id);
  }

  /** A server the hub stopped trying to reconnect: broken at the first probe. */
  pause(id: string, error = "auto-reconnect paused after 5 failed attempts"): void {
    this.statuses.set(id, { id, connected: false, tools: [], error });
  }
}

/** The daemon's voice and ears, as the repair API shows them. */
export class FakeVoiceAudio {
  voiceState: "off" | "ok" | "broken" = "off";
  hearingState: "off" | "ok" | "broken" = "off";
  /** A rebuild brings a broken voice back. */
  rebuildHeals = true;
  readonly listeners = new Set<(kind: "voice-error" | "hearing-error") => void>();
  readonly rebuilds: string[] = [];

  readonly repair = {
    voice: {
      rebuild: (): Promise<void> => {
        this.rebuilds.push("voice");
        if (this.rebuildHeals) this.voiceState = "ok";
        return Promise.resolve();
      },
      // A working voice makes a second of sound; a broken one, silence.
      synthTest: (): Promise<{ samples: Float32Array; sampleRate: number }> =>
        Promise.resolve({
          samples: new Float32Array(24_000).fill(this.voiceState === "ok" ? 0.5 : 0),
          sampleRate: 24_000,
        }),
      state: (): "off" | "ok" | "broken" => this.voiceState,
      lastErrorClass: (): ErrorClass | null => null,
    },
    hearing: {
      rebuild: (): Promise<void> => {
        this.rebuilds.push("hearing");
        return Promise.resolve();
      },
      transcribe: (): Promise<string> => Promise.resolve(""),
      state: (): "off" | "ok" | "broken" => this.hearingState,
      lastErrorClass: (): ErrorClass | null => null,
    },
    onError: (listener: (kind: "voice-error" | "hearing-error") => void): (() => void) => {
      this.listeners.add(listener);
      return () => {
        this.listeners.delete(listener);
      };
    },
  };

  emit(kind: "voice-error" | "hearing-error"): void {
    for (const listener of [...this.listeners]) listener(kind);
  }
}

export type PhoneAlert = { title: string; body: string; kind?: "order" };
export type Delivery = { text: string; plain: string; targets?: readonly string[] };

export type Rig = {
  dir: string;
  clock: FakeRepairClock;
  config: ConfigStore;
  enc: EncryptedStore;
  hub: FakeHub;
  voiceAudio: FakeVoiceAudio;
  initiative: Initiative;
  /** With `attention`: the real arbiter on her Initiative, as continuity-ux attaches it. */
  attention: AttentionArbiter | null;
  /** With `attention`: the arbiter sees the signals now (`state.away` reads as a locked screen). */
  observeAttention(): void;
  episodic: EpisodicGraph;
  /** What Initiative handed on to be told, with its options. */
  delivered: Delivery[];
  /** Resolves at Initiative's next delivery (after it has recorded the episode). */
  nextDelivery(): Promise<Delivery>;
  /** Desktop notifications (`notify`): a finished job's report. */
  notices: string[];
  /** Cautions in chat (`caution`): only on a turn her broken brain failed. */
  cautions: string[];
  /** What the hosting app's `onChanged` heard. */
  changes: RepairChangedEvent[];
  broadcasts: { event: string; params: unknown }[];
  phone: PhoneAlert[];
  /** Raise calls made on the Initiative. */
  raised: ShipEvent[];
  /** The same calls, each with whether Initiative took it (false: quieted, or a repeat). */
  raises: { event: ShipEvent; accepted: boolean }[];
  /** What the host handed her brain, in order: the sink at start, null at stop. */
  brainSinks: (RepairHintSink | null)[];
  state: {
    game: string | null;
    /** Her data is locked: the daemon has no store to hand over. */
    locked: boolean;
    dnd: boolean;
    safeMode: boolean;
    away: boolean;
    stationRunning: boolean;
    pairedDevices: number;
    turnActive: boolean;
    /** 8B-1: her brain holds its work for his words. */
    heldForWords: boolean;
    engine: EngineForRepair | null;
    managed: ManagedServerForRepair | null;
    /** A desktop app is attached to this daemon over IPC. */
    desktopAttached: boolean;
    /** G23, with `engineHold` given: each `setBuiltInEngineHold` call, in order. */
    holdCalls: boolean[];
    /** The server binary auto would pick now, and what it reads as (null: unreadable). */
    serverBinary: string | null;
    serverPrint: ServerFingerprint | null;
    /** When set and true for a call, that `setBuiltInEngineHold` is noted, then throws. */
    holdFails: ((held: boolean) => boolean) | null;
    /** When set, reads the server in place of `serverPrint` (to hold it, or to throw). */
    readServerPrint: (() => Promise<ServerFingerprint | null>) | null;
    /**
     * When set, a `setBuiltInEngineHold` waits here once it has moved her replies, as the daemon's
     * own waits for her built-in model to unload (which waits for a load under way to end).
     */
    switchWait: ((held: boolean) => Promise<void>) | null;
    /** With `codeFix`: what her missions read as the PC's safety (null: no missions). */
    safety: MissionSafetyState | null;
    /** With `codeFix`: memory dreaming, as the daemon reports it. */
    dreaming: { enabled: boolean; running: boolean; lastCheckedAt: string | null };
  };
  hooks: SubsystemLifecycleHooks;
  handle: SelfRepairHandle;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Calls an RPC as a local client would, or as `ctx` says (a phone's principal, say). */
  rpc(
    method: string,
    params?: Record<string, unknown>,
    ctx?: Partial<DaemonRpcContext>,
  ): Promise<unknown>;
  events(): RepairChangedEvent[];
};

export type RigOptions = {
  /**
   * Who hosts the daemon: the app (its notifications are `notices`, the default) or the CLI (no
   * notifications; with no desktop attached, reports go to the phone).
   */
  host?: "app" | "cli";
  engine?: EngineForRepair | null;
  managed?: ManagedServerForRepair | null;
  /** MCP servers in his settings (and so in the hub), with the names he gave them. */
  servers?: { id: string; name?: string }[];
  /**
   * G23: the daemon can hold her replies to the built-in engine. Holding takes the managed server
   * away (`state.managed` reads null), as the daemon's own does; letting go brings it back.
   */
  engineHold?: boolean;
  /** A rig stopped before: this one starts on its data (its folder and key), as a restart does. */
  restartOf?: Rig;
  /**
   * The alerts he was told before this start (`alertsRaised`), as the daemon hands Initiative
   * (`raisedBefore`). Left out, a restart keeps the stopped rig's, and a new rig has none.
   */
  alertsRaised?: Record<string, number>;
  /**
   * Part 3: the daemon has her scratch folder (under `dir`), her missions' safety state and
   * dreaming's status, as AstraDaemon does, so her code fixes may be built, with these seams.
   */
  codeFix?: CodeFixSeams;
  /**
   * A real `AttentionArbiter` on her Initiative, as the daemon's continuity-ux attaches one: with
   * `state.away`, a digestible alert waits in its digest until `observeAttention` sees him back.
   */
  attention?: boolean;
};

const cleanups: (() => Promise<void>)[] = [];

/** Undoes every rig made since the last call; call it from `afterEach`. */
export async function cleanUpRigs(): Promise<void> {
  while (cleanups.length > 0) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
}

export async function makeRig(options: RigOptions = {}): Promise<Rig> {
  const dir = options.restartOf?.dir ?? (await mkdtemp(join(tmpdir(), "astra-self-repair-host-")));
  const clock = new FakeRepairClock(START_MS);
  const config = new ConfigStore(join(dir, "config.json"));
  // Her settings are saved before her folder goes, in one step so the order cannot drift: a
  // save still in flight would rename into a folder already removed. A restart shares the
  // folder, so it waits for its own saves; they run before the first rig's step (last in, first
  // out).
  cleanups.push(
    options.restartOf === undefined
      ? async () => {
          await config.whenSaved();
          await rm(dir, { recursive: true, force: true });
        }
      : () => config.whenSaved(),
  );
  const servers = (options.servers ?? []).map((s) =>
    McpServerConfigSchema.parse({ ...s, transport: "stdio", command: "node" }),
  );
  if (servers.length > 0) await config.update({ mcp: { ...config.value.mcp, servers } });
  const enc = options.restartOf?.enc ?? new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
  const hub = new FakeHub();
  hub.servers = servers;
  const voiceAudio = new FakeVoiceAudio();
  const store = new HerStore(":memory:");
  cleanups.push(async () => store.close());
  const episodic = new EpisodicGraph(store);
  const delivered: Delivery[] = [];
  const deliveryWaiters: ((d: Delivery) => void)[] = [];
  const notices: string[] = [];
  const cautions: string[] = [];
  const changes: RepairChangedEvent[] = [];
  const broadcasts: Rig["broadcasts"] = [];
  const phone: PhoneAlert[] = [];
  const raised: ShipEvent[] = [];
  const raises: Rig["raises"] = [];
  const brainSinks: (RepairHintSink | null)[] = [];
  const state: Rig["state"] = {
    game: null,
    locked: false,
    dnd: false,
    safeMode: false,
    away: false,
    stationRunning: false,
    pairedDevices: 0,
    turnActive: false,
    heldForWords: false,
    engine: options.engine ?? null,
    managed: options.managed ?? null,
    desktopAttached: false,
    holdCalls: [],
    serverBinary: "/opt/llama/llama-server",
    serverPrint: { version: "version: 1", files: [] },
    holdFails: null,
    readServerPrint: null,
    switchWait: null,
    safety: null,
    dreaming: { enabled: false, running: false, lastCheckedAt: null },
  };
  const codeFixSupport: Pick<
    SelfRepairDaemon,
    "getScratchDir" | "getMissions" | "getDreamingStatus"
  > =
    options.codeFix === undefined
      ? {}
      : {
          getScratchDir: () => join(dir, "scratch"),
          getMissions: () => {
            const { safety } = state;
            return safety === null ? null : { getEffectiveSafetyState: () => ({ ...safety }) };
          },
          getDreamingStatus: () => ({ ...state.dreaming }),
        };
  let managedWhileHeld: ManagedServerForRepair | null = null;
  const holdSupport: Pick<SelfRepairDaemon, "setBuiltInEngineHold" | "managedServerBinary"> =
    options.engineHold === true
      ? {
          // A method that reads `this`, as AstraDaemon's does: called unbound, it throws there and
          // here alike (the G23 review's finding 1).
          setBuiltInEngineHold(this: Pick<SelfRepairDaemon, "managedServerBinary">, held) {
            if (typeof this?.managedServerBinary !== "function") {
              return Promise.reject(new TypeError("setBuiltInEngineHold was called unbound"));
            }
            state.holdCalls.push(held);
            if (state.holdFails?.(held) === true) {
              return Promise.reject(
                new Error(`the switch to ${held ? "built-in" : "server"} failed`),
              );
            }
            if (held && state.managed !== null) {
              managedWhileHeld = state.managed;
              state.managed = null;
            } else if (!held && managedWhileHeld !== null) {
              state.managed = managedWhileHeld;
              managedWhileHeld = null;
            }
            return state.switchWait?.(held) ?? Promise.resolve();
          },
          managedServerBinary: () => state.serverBinary,
        }
      : {};
  const attention =
    options.attention === true ? new AttentionArbiter({ focusFlushDelayMs: 0 }) : null;
  const signals = (): AttentionSignals => ({
    gameActive: state.game !== null,
    voiceActive: false,
    screenLocked: state.away,
    idleSeconds: 0,
    phoneOnLan: false,
  });
  const alertsRaised = options.alertsRaised ?? options.restartOf?.config.value.alertsRaised;
  if (alertsRaised !== undefined) await config.update({ alertsRaised });
  const initiative = new Initiative({
    deliver: (text, opts) => {
      const delivery: Delivery = {
        text,
        plain: opts.plain,
        ...(opts.targets ? { targets: opts.targets } : {}),
      };
      delivered.push(delivery);
      // After this returns, Initiative records the episode; the waiter runs after that.
      for (const resolve of deliveryWaiters.splice(0)) queueMicrotask(() => resolve(delivery));
    },
    whenFree: () => Promise.resolve(),
    doNotDisturb: () => state.dnd,
    inGame: () => state.game,
    episodic,
    ...(attention === null ? {} : { attentionArbiter: attention, attentionSignals: signals }),
    // As the daemon does: what he was told before, and each alert written down once told.
    raisedBefore: config.value.alertsRaised,
    onRaised: (key, at) => {
      void config
        .update({ alertsRaised: { ...config.value.alertsRaised, [key]: at } })
        .catch(() => undefined);
    },
  });
  const realRaise = initiative.raise.bind(initiative);
  initiative.raise = (event: ShipEvent): boolean => {
    raised.push(event);
    const accepted = realRaise(event);
    raises.push({ event, accepted });
    return accepted;
  };
  const station = {
    get running(): boolean {
      return state.stationRunning;
    },
    devices: (): unknown[] => Array.from({ length: state.pairedDevices }, (_, i) => ({ id: i })),
  };
  let hooks: SubsystemLifecycleHooks | null = null;
  const daemon: SelfRepairDaemon = {
    registerSubsystem: (name, given) => {
      if (name !== "self-repair") throw new Error(`unexpected subsystem ${name}`);
      hooks = given;
    },
    getDataDir: () => dir,
    getConfigStore: () => config,
    getEncryptedStore: () => (state.locked ? null : enc),
    getMcpHub: () => hub,
    getEngine: () => state.engine,
    getManagedLlamaServer: () => state.managed,
    ...holdSupport,
    ...codeFixSupport,
    getBrain: () => ({
      isTurnActive: () => state.turnActive,
      isHeldForWords: () => state.heldForWords,
      setRepairHints: (sink) => {
        brainSinks.push(sink);
      },
    }),
    getGameWatch: () => ({
      current: () => (state.game === null ? null : { game: state.game }),
    }),
    getSafeModeStatus: () => ({ safeMode: state.safeMode }),
    getInitiative: () => initiative,
    getReach: () => ({
      station,
      recordAlert: (alert: PhoneAlert) => {
        phone.push(alert);
        return alert;
      },
    }),
    getAttentionArbiter: () => ({
      currentState: () => (state.away ? "away_from_desk" : "idle_at_desk"),
    }),
    getIpcServer: () => ({
      broadcastEvent: (event: string, params: unknown) => {
        broadcasts.push({ event, params });
      },
      hasReverseRpcClient: () => state.desktopAttached,
    }),
  };
  const handle = registerSelfRepairSubsystem(daemon, {
    voiceAudio,
    ...(options.host === "cli"
      ? { phoneWhenNoDesktop: true }
      : { notify: (text: string) => notices.push(text) }),
    caution: (text) => cautions.push(text),
    onChanged: (event) => changes.push(event),
    clock,
    readServerFingerprint: () => state.readServerPrint?.() ?? Promise.resolve(state.serverPrint),
    ...(options.codeFix === undefined ? {} : { codeFix: options.codeFix }),
  });
  if (hooks === null) throw new Error("the self-repair subsystem did not register");
  const registered: SubsystemLifecycleHooks = hooks;
  // The host reads nothing from the context: it is built from the daemon's getters.
  const ctx = {} as DaemonSubsystemContext;
  let started = false;
  const rig: Rig = {
    dir,
    clock,
    config,
    enc,
    hub,
    voiceAudio,
    initiative,
    attention,
    observeAttention: () => {
      attention?.observeSignals(signals());
    },
    episodic,
    delivered,
    nextDelivery: () =>
      new Promise<Delivery>((resolve) => {
        deliveryWaiters.push(resolve);
      }),
    notices,
    cautions,
    changes,
    broadcasts,
    phone,
    raised,
    raises,
    brainSinks,
    state,
    hooks: registered,
    handle,
    async start() {
      await registered.start?.(ctx);
      started = true;
    },
    async stop() {
      if (!started) return;
      started = false;
      await registered.stop?.(ctx);
    },
    async rpc(method, params = {}, ctx = {}) {
      const fn = registered.rpcHandlers?.[method];
      if (fn === undefined) throw new Error(`no RPC ${method}`);
      return fn(params, ctx as Parameters<typeof fn>[1]);
    },
    events: () =>
      broadcasts
        .filter((b) => b.event === "repair:changed")
        .map((b) => b.params as RepairChangedEvent),
  };
  cleanups.push(() => rig.stop());
  return rig;
}

/** Whether a real file is being read or written: a kept engine hold, a plan's history. */
const isAtTheDisk = (): boolean =>
  process.getActiveResourcesInfo().some((kind) => kind.startsWith("FSReq"));

/**
 * Steps the fake clock until `done` settles. No simulated time passes while a real file is read or
 * written: a fix step's limit is 120 steps, and a slow disk took longer than those, so a repair
 * that went well was cut off. Bounded: it throws rather than spin for ever.
 */
export async function driveUntil<T>(rig: Rig, done: Promise<T>, stepMs = 5_000): Promise<T> {
  let settled = false;
  const watched = done.then(
    (value) => {
      settled = true;
      return value;
    },
    (error: unknown) => {
      settled = true;
      throw error;
    },
  );
  for (let i = 0; i < 2_000 && !settled; i += 1) {
    await rig.handle.journal.whenSaved();
    // A zero-delay timer lets the work go on between steps. Nothing waits on the wall clock for
    // time to pass: that is the fake clock's job.
    do await new Promise<void>((resolve) => setTimeout(resolve, 0));
    while (isAtTheDisk());
    await rig.clock.advance(stepMs);
  }
  if (!settled) throw new Error("did not settle");
  return watched;
}

/** Resolves with the first `repair:changed` event the supervisor sends that `match` accepts. */
export function nextEvent(
  rig: Rig,
  match: (event: RepairChangedEvent) => boolean,
): Promise<RepairChangedEvent> {
  return new Promise((resolve) => {
    const off = rig.handle.supervisor.on((event) => {
      if (!match(event)) return;
      off();
      resolve(event);
    });
  });
}

/** Drives the clock until `done` settles, then waits for every report the host has to make. */
export async function settle<T>(rig: Rig, done: Promise<T>): Promise<T> {
  const value = await driveUntil(rig, done);
  await rig.handle.whenReported();
  return value;
}
