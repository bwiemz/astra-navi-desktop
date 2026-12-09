import {
  createP6AmbientAndAncsSubsystems,
  type AmbientAttentionState,
  type AmbientEvaluationResult,
  type AmbientPhonePresence,
  type AmbientSignalInput,
  type P6AmbientAndAncsOptions,
  type P6AmbientAndAncsSubsystems,
} from "../../core/ambientPresence.ts";
import type { AttentionState } from "../../core/attention.ts";
import type { CompanionSenses } from "../../core/companionSenses.ts";
import type { Config } from "../../core/config.ts";
import type { IdeBridgeServer } from "../../core/ideBridge.ts";
import type { MissionInboxStore } from "../../core/missionInbox.ts";
import type { Reach } from "../../core/reach.ts";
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
}

export interface AmbientContinuityController {
  /** Lazily initializes and returns the combined ANCS + Ambient HA subsystem (0 boot timers). */
  ensureP6Subsystems(): P6AmbientAndAncsSubsystems | null;
  /** Returns the combined ANCS + Ambient HA subsystem if initialized (or initializes when senses exist). */
  getP6Subsystems(): P6AmbientAndAncsSubsystems | null;
  /** Returns the bounded `AsyncLongBuildTracker` wired to `MissionInboxStore` & `Station`. */
  getLongBuildTracker(): AsyncLongBuildTracker;
  /** Synchronously propagates `handsOff` (<50ms) to ANCS, Ambient HA, and active long builds. */
  setHandsOff(off: boolean): void;
  /** Synchronously propagates vault/screen lock (<50ms) to ANCS and Ambient HA. */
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
  let handsOff = deps.isHandsOff();
  let locked = deps.isLocked();

  let gameActive = false;
  let attentionState: AmbientAttentionState = "active";
  let phonePresence: AmbientPhonePresence = "home";
  let phonePresenceExplicit = false;
  let ancsConnected: boolean | undefined = undefined;
  let lastDispatchedKey = "";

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
      if (inbox) {
        void inbox
          .upsertTask({
            taskId: update.inboxTask.taskId,
            title: update.inboxTask.title,
            summary: update.inboxTask.summary,
            status: update.inboxTask.status,
            progress: update.inboxTask.progress,
            source: "mission",
          })
          .then(() => {
            deps.getReach()?.updateMissionInbox(inbox.snapshot());
          })
          .catch(() => undefined);
      }
    },
  });

  const ensureP6Subsystems = (): P6AmbientAndAncsSubsystems | null => {
    if (p6Subsystems) return p6Subsystems;
    const senses = deps.getCompanionSenses();
    if (!senses) return null;
    const cfg = deps.getConfig().ambientPresence;
    p6Subsystems = createP6AmbientAndAncsSubsystems({
      senses,
      handsOff: handsOff || deps.isHandsOff(),
      locked: locked || deps.isLocked(),
      ancs: deps.p6Options?.ancs,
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
    return p6Subsystems;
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
    getLongBuildTracker: () => longBuildTracker,

    setHandsOff(off: boolean): void {
      handsOff = Boolean(off);
      p6Subsystems?.setHandsOff(handsOff);
      if (handsOff) {
        longBuildTracker.cancelAll("hands-off");
      }
    },

    setLocked(nextLocked: boolean): void {
      locked = Boolean(nextLocked);
      p6Subsystems?.setLocked(locked);
    },

    async onGameTransition(active: boolean): Promise<AmbientEvaluationResult | null> {
      gameActive = Boolean(active);
      return await dispatchMacroSnapshot();
    },

    async onAttentionTransition(state: AttentionState): Promise<AmbientEvaluationResult | null> {
      attentionState = mapAttentionToAmbientState(state);
      if (!phonePresenceExplicit) {
        phonePresence = state === "away_from_desk" ? "away" : "home";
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
      return res.ok ? { ok: true } : { ok: false, reason: res.reason };
    },

    async stop(): Promise<void> {
      longBuildTracker.cancelAll("daemon-stop");
      if (p6Subsystems) {
        const current = p6Subsystems;
        p6Subsystems = null;
        await current.stop();
      }
      lastDispatchedKey = "";
    },
  };
}
