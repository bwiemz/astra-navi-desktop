import {
  AmbientPresenceScheduler,
  createP6AmbientAndAncsSubsystems,
  type AmbientAttentionState,
  type AmbientEvaluationResult,
  type AmbientPhonePresence,
  type AmbientSignalInput,
  type BreakpointTapRouteDecision,
  type CrossDevicePresenceSnapshot,
  type P6AmbientAndAncsOptions,
  type P6AmbientAndAncsSubsystems,
  type PcPresenceSurfaceState,
  type WatchPresenceState,
} from "../../core/ambientPresence.ts";
import type { BluezAvailability } from "../../core/ancs.ts";
import type { AttentionState } from "../../core/attention.ts";
import type { CompanionSenses } from "../../core/companionSenses.ts";
import type { Config } from "../../core/config.ts";
import type { IdeBridgeServer } from "../../core/ideBridge.ts";
import type { MissionInboxStore } from "../../core/missionInbox.ts";
import type { Reach } from "../../core/reach.ts";
import type { SharedAttentionGazeSignal, SharedAttentionGazeTargetKind } from "../../shared/ipc.ts";
import type { SharedAttentionState } from "../../shared/sharedAttention.ts";
import {
  AsyncLongBuildTracker,
  type AsyncLongBuildTrackerOptions,
  type LongBuildCompanionUpdate,
} from "../../core/unrealBuildWatch.ts";

export interface AmbientContinuityControllerDeps {
  getConfig: () => Config;
  getCompanionSenses: () => CompanionSenses | null;
  getMissionInbox: () => MissionInboxStore | null;
  getReach: () => Reach | null;
  getIdeBridgeServer: () => IdeBridgeServer | null;
  isHandsOff: () => boolean;
  isLocked: () => boolean;
  /** Optional test / platform overrides for `createP6AmbientAndAncsSubsystems`. */
  p6Options?: Omit<P6AmbientAndAncsOptions, "senses" | "handsOff" | "locked">;
  /** Optional test overrides for `AsyncLongBuildTracker`. */
  longBuildOptions?: Omit<AsyncLongBuildTrackerOptions, "onCompanionProgress" | "ideBridge">;
  /** Optional observer invoked after a long-build companion update is dispatched. */
  onBuildCompanionUpdate?: (update: LongBuildCompanionUpdate) => void;
  /** Optional observer invoked whenever Game Mode starts or ends (e.g. `ProjectWatchLedger` quiet hold). */
  onGameTransitionHook?: (active: boolean) => Promise<unknown> | unknown;
}

export interface AmbientStartupResult {
  ancs: BluezAvailability | null;
  ancsStarted: boolean;
  schedulerRunning: boolean;
  ambientEnabled: boolean;
}

export interface AmbientContinuityController {
  /** Lazily initializes and returns the combined ANCS + Ambient HA subsystem (0 boot timers). */
  ensureP6Subsystems(): P6AmbientAndAncsSubsystems | null;
  /** Returns the combined ANCS + Ambient HA subsystem if initialized (or initializes when senses exist). */
  getP6Subsystems(): P6AmbientAndAncsSubsystems | null;
  /** Returns the unified PC/Phone/Watch `AmbientPresenceScheduler` (lazily created when senses exist). */
  getScheduler(): AmbientPresenceScheduler | null;
  /** Returns the bounded `AsyncLongBuildTracker` wired to `MissionInboxStore` & `Station`. */
  getLongBuildTracker(): AsyncLongBuildTracker;
  /** Waits for all queued `MissionInboxStore` build-progress writes to settle in order. */
  flushBuildInboxSync(): Promise<void>;
  /**
   * Reconciles persisted `build:*` tasks after daemon restart: settles orphaned `"running"`
   * builds cleanly to `"stopped"` without fake completions, and seeds already-completed IDs so
   * reconnects never emit duplicate verified completions. Performs zero disk writes when clean.
   */
  reconcilePersistedBuildTasks(): Promise<number>;
  /**
   * Daemon startup hook: starts `BluezAncsManager.start()` (with graceful non-Linux/no-BlueZ
   * fallback) and `AmbientPresenceScheduler` when opted in (`ambientPresence.enabled` or
   * explicit `startAncs`/`startScheduler`). Preserves zero-timer default-boot silence when off.
   */
  startStartupServices(options?: {
    startAncs?: boolean;
    startScheduler?: boolean;
  }): Promise<AmbientStartupResult>;
  /** Explicitly starts `BluezAncsManager.start()` cleanly (never throws on non-Linux/no-BlueZ). */
  startAncs(): Promise<BluezAvailability>;
  /** Stops `BluezAncsManager` and pauses the presence scheduler. */
  stopAncs(): Promise<void>;
  /** Updates PC / phone / watch presence on the unified scheduler and flushes eligible taps. */
  updateDevicePresence(
    patch: Partial<
      Pick<CrossDevicePresenceSnapshot, "pc" | "phone" | "phoneOnLan" | "ancsConnected" | "watch">
    >,
  ): Promise<{
    snapshot: CrossDevicePresenceSnapshot | null;
    macroResult: AmbientEvaluationResult | null;
    flushedTaps: BreakpointTapRouteDecision[];
  }>;
  /** Schedules a calm Level-2 breakpoint tap across PC / watch / phone. */
  scheduleBreakpointTap(input: {
    id?: string;
    category: string;
    summary: string;
    urgent?: boolean;
    ttlMs?: number;
  }): BreakpointTapRouteDecision | null;
  /** Returns combined ANCS, Ambient HA, and cross-device scheduler status. */
  status(): {
    ancs: ReturnType<P6AmbientAndAncsSubsystems["ancs"]["status"]> | null;
    ambient: ReturnType<P6AmbientAndAncsSubsystems["ambient"]["status"]> | null;
    scheduler: {
      running: boolean;
      pendingTaps: number;
      presence: CrossDevicePresenceSnapshot;
    } | null;
  };
  /** Synchronously propagates `handsOff` (<50ms) to ANCS, Ambient HA, scheduler, and active long builds. */
  setHandsOff(off: boolean): void;
  /** Synchronously propagates vault/screen lock (<50ms) to ANCS, Ambient HA, and scheduler. */
  setLocked(locked: boolean): void;
  /** Macro-only transition hook for `GameWatch` start/end (never mood turns). */
  onGameTransition(gameActive: boolean): Promise<AmbientEvaluationResult | null>;
  /** Macro-only transition hook for `AttentionArbiter` / OS context state (never mood turns). */
  onAttentionTransition(state: AttentionState): Promise<AmbientEvaluationResult | null>;
  /** Macro-only transition hook for phone / ANCS proximity presence (never mood turns). */
  onPhonePresenceTransition(
    presence: AmbientPhonePresence,
    ancsConnected?: boolean,
  ): Promise<AmbientEvaluationResult | null>;
  /** Evaluates an explicit signal through `AmbientPresenceEngine` (strictly rejects `mood_turn`). */
  forwardSignal(signal: AmbientSignalInput): Promise<AmbientEvaluationResult | null>;
  /** Registers a synchronous kill-switch observer fired immediately on `setHandsOff` / `setLocked`. */
  onKillSwitch(listener: (state: { handsOff: boolean; locked: boolean }) => void): () => void;
  /** Synchronizes live `ambientPresence` config changes into `AmbientPresenceEngine` (owner-only). */
  syncFromConfig(): { ok: boolean; reason?: string } | null;
  /** Cleanly stops ANCS, Ambient HA, and cancels tracked long builds. */
  stop(): Promise<void>;
}

function mapAttentionToAmbientState(state: AttentionState): AmbientAttentionState {
  if (state === "deep_focus") return "focus";
  if (state === "idle_at_desk" || state === "away_from_desk") return "idle";
  return "active";
}

/**
 * Phase 6 Stage 3 (`C-7` + `C-8`) lazy continuity controller for `AstraDaemon`.
 *
 * Architectural invariants:
 * - Zero boot timers and zero background BLE/D-Bus connections until explicitly opted in.
 * - Synchronous `< 50 ms` fail-closed `setHandsOff(true)` & `setLocked(true)` kill-switches
 *   before any async disk fsync.
 * - Feeds ONLY macro transitions (`welcome_home` | `focus` | `gaming` | `away`) from
 *   `GameWatch`, phone presence, and `AttentionArbiter` — NEVER per-turn conversational mood.
 * - Streams `AsyncLongBuildTracker` updates into `MissionInboxStore` and `Station` phone/watch
 *   snapshots, with synchronous `cancelAll("hands-off")` on Hands-Off.
 */
export function createAmbientContinuityController(
  deps: AmbientContinuityControllerDeps,
): AmbientContinuityController {
  let p6Subsystems: P6AmbientAndAncsSubsystems | null = null;
  let scheduler: AmbientPresenceScheduler | null = null;
  let handsOff = deps.isHandsOff();
  let locked = deps.isLocked();
  const killSwitchListeners = new Set<(state: { handsOff: boolean; locked: boolean }) => void>();

  const notifyKillSwitchListeners = (): void => {
    const state = { handsOff, locked };
    for (const listener of killSwitchListeners) {
      try {
        listener(state);
      } catch {
        // Isolate listener failures so kill-switch propagation never stalls.
      }
    }
  };

  let gameActive = false;
  let attentionState: AmbientAttentionState = "active";
  let phonePresence: AmbientPhonePresence = "home";
  let phonePresenceExplicit = false;
  let ancsConnected: boolean | undefined = undefined;
  let lastDispatchedKey = "";

  let inboxSyncChain: Promise<void> = Promise.resolve();
  const verifiedCompletedBuildIds = new Set<string>();
  const recordVerifiedBuildId = (buildId: string): void => {
    verifiedCompletedBuildIds.add(buildId);
    if (verifiedCompletedBuildIds.size > 256) {
      const oldest = verifiedCompletedBuildIds.values().next().value;
      if (oldest) verifiedCompletedBuildIds.delete(oldest);
    }
  };

  const enqueueInboxSync = (fn: () => Promise<void>): void => {
    inboxSyncChain = inboxSyncChain
      .catch(() => undefined)
      .then(fn)
      .catch(() => undefined);
  };

  const longBuildTracker = new AsyncLongBuildTracker({
    ...deps.longBuildOptions,
    ideBridge: {
      openLocation: async (params) => {
        const bridge = deps.getIdeBridgeServer();
        if (!bridge) {
          return { ok: false, source: "none", error: "IDE bridge is not running." };
        }
        return await bridge.openLocation(params);
      },
    },
    onCompanionProgress: (update) => {
      deps.onBuildCompanionUpdate?.(update);
      const inbox = deps.getMissionInbox();
      if (!inbox) return;
      enqueueInboxSync(async () => {
        // Deduplicate: MissionInboxStore.emit() already notifies subscribed Station SSE clients
        // directly; do NOT call reach.updateMissionInbox() redundantly (would double-broadcast!).
        const isNewVerifiedCompletion =
          update.status === "succeeded" &&
          update.allClearSuppressed !== true &&
          !verifiedCompletedBuildIds.has(update.buildId);
        if (update.status === "succeeded" && update.allClearSuppressed !== true) {
          recordVerifiedBuildId(update.buildId);
        }
        if (isNewVerifiedCompletion) {
          await inbox.recordVerifiedOutcome({
            id: `build-verified:${update.buildId}`,
            taskId: update.inboxTask.taskId,
            label: update.cardTitle,
            detail: update.cardSummary,
          });
        }
        await inbox.upsertTask({
          taskId: update.inboxTask.taskId,
          title: update.inboxTask.title,
          summary: update.inboxTask.summary,
          status: update.inboxTask.status,
          progress: update.inboxTask.progress,
          source: "mission",
        });
      });
    },
  });

  const flushBuildInboxSync = async (): Promise<void> => {
    await inboxSyncChain.catch(() => undefined);
  };

  const reconcilePersistedBuildTasks = async (): Promise<number> => {
    const inbox = deps.getMissionInbox();
    if (!inbox) return 0;
    const snap = inbox.snapshot();
    let settledCount = 0;
    for (const item of snap.items) {
      if (!item.taskId.startsWith("build:")) continue;
      const buildId = item.taskId.slice("build:".length);
      if (item.status === "completed") {
        recordVerifiedBuildId(buildId);
        continue;
      }
      if (item.status === "running" && !longBuildTracker.getBuild(buildId)) {
        await inbox.upsertTask({
          taskId: item.taskId,
          title: item.title,
          summary: `${item.summary || item.title} (interrupted by daemon restart; no live build process attached).`,
          status: "stopped",
          progress: "Interrupted by daemon restart",
          source: "mission",
          makeActionable: false,
        });
        settledCount += 1;
      }
    }
    return settledCount;
  };

  const ensureP6Subsystems = (): P6AmbientAndAncsSubsystems | null => {
    if (p6Subsystems) return p6Subsystems;
    const senses = deps.getCompanionSenses();
    if (!senses) return null;
    const cfg = deps.getConfig().ambientPresence;
    p6Subsystems = createP6AmbientAndAncsSubsystems({
      senses,
      handsOff: handsOff || deps.isHandsOff(),
      locked: locked || deps.isLocked(),
      ancs: {
        ...deps.p6Options?.ancs,
        onDeviceAttached: (device) => {
          deps.p6Options?.ancs?.onDeviceAttached?.(device);
          ancsConnected = true;
          phonePresence = "home";
          phonePresenceExplicit = true;
          void scheduler
            ?.updateDevicePresence({ phone: "home", ancsConnected: true })
            .catch(() => undefined);
        },
        onDeviceDetached: (devicePath) => {
          deps.p6Options?.ancs?.onDeviceDetached?.(devicePath);
          ancsConnected = false;
          void scheduler?.updateDevicePresence({ ancsConnected: false }).catch(() => undefined);
        },
      },
      ambient: {
        enabled: cfg?.enabled === true,
        homeAssistantUrl: cfg?.homeAssistantUrl ?? "",
        certSha256: cfg?.certSha256?.trim() || null,
        scenes: cfg?.scenes ?? {},
        debounceMs: cfg?.debounceMs,
        hysteresisMs: cfg?.hysteresisMs,
        getToken: async () => {
          const token = deps.getConfig().ambientPresence?.homeAssistantToken?.trim() ?? "";
          return token.length > 0 ? token : null;
        },
        ...deps.p6Options?.ambient,
      },
    });
    scheduler = new AmbientPresenceScheduler({
      engine: p6Subsystems.ambient,
      onDeliverTap: (surface, tap) => {
        if (surface === "watch" || surface === "phone") {
          deps.getReach()?.recordAlert({
            title: surface === "watch" ? `[Watch] ${tap.category}` : tap.category,
            body: tap.summary,
          });
        }
      },
    });
    return p6Subsystems;
  };

  const mapPcSurface = (): PcPresenceSurfaceState => {
    if (locked) return "locked";
    if (gameActive) return "gaming";
    if (attentionState === "focus") return "focus";
    if (attentionState === "idle") return "idle";
    return "active";
  };

  const startAncs = async (): Promise<BluezAvailability> => {
    const sub = ensureP6Subsystems();
    if (!sub) {
      return {
        available: false,
        adapterPath: null,
        adapterPresentInSysfs: false,
        dbusReachable: false,
        reason: "CompanionSenses is not initialized yet.",
      };
    }
    if (handsOff || locked || deps.isHandsOff() || deps.isLocked()) {
      return {
        available: false,
        adapterPath: null,
        adapterPresentInSysfs: false,
        dbusReachable: false,
        reason: handsOff || deps.isHandsOff() ? "ANCS paused (hands-off)." : "ANCS paused (locked).",
      };
    }
    try {
      return await sub.ancs.start();
    } catch (error) {
      return {
        available: false,
        adapterPath: null,
        adapterPresentInSysfs: false,
        dbusReachable: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const stopAncs = async (): Promise<void> => {
    scheduler?.stop();
    if (p6Subsystems) {
      await p6Subsystems.ancs.stop().catch(() => undefined);
    }
  };

  const startStartupServices = async (
    options: { startAncs?: boolean; startScheduler?: boolean } = {},
  ): Promise<AmbientStartupResult> => {
    const cfg = deps.getConfig().ambientPresence;
    const optedIn = cfg?.enabled === true;
    const shouldStartAncs = options.startAncs === true || optedIn;
    const shouldStartScheduler = options.startScheduler === true || optedIn;
    if (!shouldStartAncs && !shouldStartScheduler) {
      return {
        ancs: null,
        ancsStarted: false,
        schedulerRunning: false,
        ambientEnabled: false,
      };
    }
    if (handsOff || locked || deps.isHandsOff() || deps.isLocked()) {
      return {
        ancs: null,
        ancsStarted: false,
        schedulerRunning: false,
        ambientEnabled: optedIn,
      };
    }
    const sub = ensureP6Subsystems();
    if (!sub) {
      return {
        ancs: null,
        ancsStarted: false,
        schedulerRunning: false,
        ambientEnabled: optedIn,
      };
    }
    let ancsAvail: BluezAvailability | null = null;
    if (shouldStartAncs) {
      ancsAvail = await startAncs();
    }
    if (shouldStartScheduler && scheduler) {
      scheduler.start();
    }
    return {
      ancs: ancsAvail,
      ancsStarted: Boolean(ancsAvail?.available),
      schedulerRunning: scheduler?.isRunning === true,
      ambientEnabled: sub.ambient.isEnabled,
    };
  };

  const dispatchMacroSnapshot = async (force = false): Promise<AmbientEvaluationResult | null> => {
    const sub = ensureP6Subsystems();
    if (!sub) return null;
    const key = `${phonePresence}|${gameActive ? "1" : "0"}|${attentionState}|${ancsConnected === undefined ? "-" : ancsConnected ? "1" : "0"}`;
    if (!force && key === lastDispatchedKey) {
      return null;
    }
    lastDispatchedKey = key;
    return await sub.ambient.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence,
      gameActive,
      attentionState,
      ...(ancsConnected !== undefined ? { ancsConnected } : {}),
    });
  };

  return {
    ensureP6Subsystems,
    getP6Subsystems: () => p6Subsystems ?? ensureP6Subsystems(),
    getScheduler: () => {
      if (!scheduler) ensureP6Subsystems();
      return scheduler;
    },
    getLongBuildTracker: () => longBuildTracker,
    flushBuildInboxSync,
    reconcilePersistedBuildTasks,
    startStartupServices,
    startAncs,
    stopAncs,

    async updateDevicePresence(patch) {
      ensureP6Subsystems();
      if (!scheduler) {
        return { snapshot: null, macroResult: null, flushedTaps: [] };
      }
      if (patch.phone !== undefined) {
        phonePresence = patch.phone;
        phonePresenceExplicit = true;
      }
      if (patch.ancsConnected !== undefined) {
        ancsConnected = patch.ancsConnected;
      }
      if (patch.pc === "gaming") {
        gameActive = true;
        await Promise.resolve(deps.onGameTransitionHook?.(true)).catch(() => undefined);
      } else if (patch.pc !== undefined && gameActive) {
        gameActive = false;
        await Promise.resolve(deps.onGameTransitionHook?.(false)).catch(() => undefined);
      }
      return await scheduler.updateDevicePresence(patch);
    },

    scheduleBreakpointTap(input) {
      ensureP6Subsystems();
      return scheduler ? scheduler.scheduleBreakpointTap(input) : null;
    },

    status() {
      const sub = p6Subsystems;
      return {
        ancs: sub ? sub.ancs.status() : null,
        ambient: sub ? sub.ambient.status() : null,
        scheduler: scheduler
          ? {
              running: scheduler.isRunning,
              pendingTaps: scheduler.pendingTapCount(),
              presence: scheduler.snapshot(),
            }
          : null,
      };
    },

    onKillSwitch(listener: (state: { handsOff: boolean; locked: boolean }) => void): () => void {
      killSwitchListeners.add(listener);
      return () => {
        killSwitchListeners.delete(listener);
      };
    },

    setHandsOff(off: boolean): void {
      handsOff = Boolean(off);
      p6Subsystems?.setHandsOff(handsOff);
      scheduler?.setHandsOff(handsOff);
      if (handsOff) {
        longBuildTracker.cancelAll("hands-off");
      }
      notifyKillSwitchListeners();
    },

    setLocked(nextLocked: boolean): void {
      locked = Boolean(nextLocked);
      p6Subsystems?.setLocked(locked);
      scheduler?.setLocked(locked);
      notifyKillSwitchListeners();
    },

    async onGameTransition(active: boolean): Promise<AmbientEvaluationResult | null> {
      gameActive = Boolean(active);
      await Promise.resolve(deps.onGameTransitionHook?.(gameActive)).catch(() => undefined);
      if (scheduler) {
        await scheduler.updateDevicePresence({ pc: mapPcSurface() }).catch(() => undefined);
      }
      return await dispatchMacroSnapshot();
    },

    async onAttentionTransition(state: AttentionState): Promise<AmbientEvaluationResult | null> {
      attentionState = mapAttentionToAmbientState(state);
      if (!phonePresenceExplicit) {
        phonePresence = state === "away_from_desk" ? "away" : "home";
      }
      if (scheduler) {
        await scheduler
          .updateDevicePresence({
            pc: mapPcSurface(),
            phone: phonePresence,
            phoneOnLan: (deps.getReach()?.station?.devices().length ?? 0) > 0,
          })
          .catch(() => undefined);
      }
      return await dispatchMacroSnapshot();
    },

    async onPhonePresenceTransition(
      presence: AmbientPhonePresence,
      connected?: boolean,
    ): Promise<AmbientEvaluationResult | null> {
      phonePresence = presence;
      phonePresenceExplicit = true;
      if (connected !== undefined) {
        ancsConnected = connected;
      }
      if (scheduler) {
        await scheduler
          .updateDevicePresence({
            phone: phonePresence,
            phoneOnLan: presence === "home",
            ...(connected !== undefined ? { ancsConnected: connected } : {}),
          })
          .catch(() => undefined);
      }
      return await dispatchMacroSnapshot();
    },

    async forwardSignal(signal: AmbientSignalInput): Promise<AmbientEvaluationResult | null> {
      const sub = ensureP6Subsystems();
      if (!sub) return null;
      return await sub.ambient.evaluateSignal(signal);
    },

    syncFromConfig(): { ok: boolean; reason?: string } | null {
      const cfg = deps.getConfig().ambientPresence;
      if (!cfg) return null;
      if (!p6Subsystems && cfg.enabled !== true) return null;
      const sub = ensureP6Subsystems();
      if (!sub) return null;
      const res = sub.ambient.configure(
        {
          enabled: cfg.enabled === true,
          homeAssistantUrl: cfg.homeAssistantUrl ?? "",
          certSha256: cfg.certSha256?.trim() || null,
          scenes: cfg.scenes ?? {},
          debounceMs: cfg.debounceMs,
          hysteresisMs: cfg.hysteresisMs,
        },
        "owner",
      );
      if (res.ok) {
        if (cfg.enabled === true && !handsOff && !locked) {
          void startStartupServices({ startAncs: true, startScheduler: true }).catch(() => undefined);
        } else if (cfg.enabled !== true) {
          void stopAncs().catch(() => undefined);
        }
      }
      return res.ok ? { ok: true } : { ok: false, reason: res.reason };
    },

    async stop(): Promise<void> {
      longBuildTracker.cancelAll("daemon-stop");
      await flushBuildInboxSync();
      scheduler?.stop();
      scheduler = null;
      if (p6Subsystems) {
        const current = p6Subsystems;
        p6Subsystems = null;
        await current.stop();
      }
      lastDispatchedKey = "";
    },
  };
}

export type { WatchPresenceState };

/**
 * Pure geometry-and-enum-only projection from `SharedAttentionState` to a
 * `SharedAttentionGazeSignal` (`H1.4c`). Strips all window titles, URLs, file paths,
 * and app names so the 60 FPS stage oculesics controller receives strictly safe geometry.
 */
export function deriveSharedAttentionGazeSignal(
  state: SharedAttentionState | null | undefined,
  options: {
    handsOff?: boolean;
    locked?: boolean;
    direction?: { dx: number; dy: number } | null;
  } = {},
): SharedAttentionGazeSignal {
  if (options.handsOff === true || options.locked === true || !state?.current) {
    return { targetKind: "none", dx: 0, dy: 0, confidence: 0 };
  }
  const current = state.current;
  let targetKind: SharedAttentionGazeTargetKind = "active_window";
  if (current.kind === "ide_selection" || current.kind === "ide_file") {
    targetKind = "text_caret";
  }
  const clamp = (n: number): number =>
    Number.isFinite(n) ? Math.max(-1, Math.min(1, n)) : 0;
  const dx = options.direction ? clamp(options.direction.dx) : -0.35;
  const dy = options.direction ? clamp(options.direction.dy) : 0.08;
  return {
    targetKind,
    dx,
    dy,
    confidence: current.pinned ? 0.95 : 0.78,
    holdSec: current.pinned ? 1.8 : 1.2,
  };
}
