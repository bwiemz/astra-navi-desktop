import type { AgendaWatch } from "../../core/agendaWatch.ts";
import type { DailyRitualsManager } from "../../core/dailyRituals.ts";
import type { EpisodicGraph } from "../../core/episodic.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { Initiative } from "../../core/initiative.ts";
import type { LessonsStore } from "../../core/lessons.ts";
import type { McpHub, McpServerConfig } from "../../core/mcpClient.ts";
import type { MissionBoard } from "../../core/missionPlan.ts";
import type { OpenLoopTracker } from "../../core/openLoops.ts";
import type { OsContextEventBus } from "../../core/osEventBus.ts";
import type { PracticeRuns } from "../../core/practiceRun.ts";
import type { Reach } from "../../core/reach.ts";
import type { ReminderStore } from "../../core/reminders.ts";
import type { BootStartStatus, StartupGuard } from "../../core/safeMode.ts";
import type { StandingOrders } from "../../core/standingOrders.ts";
import { getTruthChecksReady } from "../../core/truthCheckWarmUp.ts";
import type { CallHushingMonitor } from "../../core/voice/callHushing.ts";
import type { AcousticClassifierStatusView } from "../../shared/phase3SettingsIpc.ts";
import type { AgencyMissionController } from "../handlers/agencyMissionHandlers.ts";
import type { BuildWatchHandlers } from "../handlers/buildWatchHandlers.ts";
import type { ChatHoldController } from "../handlers/chatHoldHandlers.ts";
import type { CloudCascadeController } from "../handlers/cloudCascadeHandlers.ts";
import type { CompanionController } from "../handlers/companionHandlers.ts";
import type { ConfigRecoveryController } from "../handlers/configRecoveryHandlers.ts";
import type { EvolutionSdftController } from "../handlers/evolutionSdftHandlers.ts";
import type { BrainWarmUp } from "../handlers/brainWarmUp.ts";
import { createLessonsHandlers } from "../handlers/lessonsHandlers.ts";
import { buildMarksRpcHandlers } from "../handlers/marksHandlers.ts";
import type { PluginLifecycleController } from "../handlers/pluginLifecycleHandlers.ts";
import type { SyncConnectorsController } from "../handlers/syncConnectorsHandlers.ts";
import type { V5RuntimeHandlers } from "../handlers/v5RuntimeWiring.ts";
import type { VoiceAudioController } from "../handlers/voiceAudioHandlers.ts";
import type { WatchSupervisorHandlers } from "../handlers/watchSupervisorHandlers.ts";
import type { DaemonIpcServer, DaemonRpcHandler } from "../ipcServer.ts";
import type { AstraDaemonOptions, DaemonUiBridge } from "../runtimeTypes.ts";
import type { TheseTwoWiring } from "../theseTwoWiring.ts";

export interface BackgroundSchedulerDeps {
  safeModeBoot: BootStartStatus;
  options: AstraDaemonOptions;
  uiBridge: DaemonUiBridge;
  timers: ReturnType<typeof setTimeout>[];
  isStarted: () => boolean;
  isStopping: () => boolean;
  getReach: () => Reach | null;
  getMcpHub: () => McpHub | null;
  activeMcpServers: () => McpServerConfig[];
  getStartupGuard: () => StartupGuard | null;
  getReminders: () => ReminderStore | null;
  getOrders: () => StandingOrders | null;
  getGameWatch: () => GameWatch | null;
  getAgendaWatch: () => AgendaWatch | null;
  getBoard: () => MissionBoard | null;
  getOsEventBus: () => OsContextEventBus | null;
  getCallHushingMonitor: () => CallHushingMonitor | null;
  getInitiative: () => Initiative | null;
  getDailyRituals: () => DailyRitualsManager | null;
  getOpenLoops: () => OpenLoopTracker | null;
  getEpisodicGraph: () => EpisodicGraph | null;
  morningBriefing: () => Promise<void>;
  syncDreamingTimer: () => void;
  syncOfflineTimer: () => void;
  setHealthyTimer: (timer: ReturnType<typeof setTimeout>) => void;
  setRitualsTimer: (timer: ReturnType<typeof setInterval>) => void;
}

export function scheduleDaemonBackgroundServices(deps: BackgroundSchedulerDeps): void {
  const reach = deps.getReach();
  if (!deps.safeModeBoot.safeMode && reach) {
    void reach.start().then(() => {
      deps.uiBridge.onPresenceChanged?.();
    });
    void reach.hands
      .abilities()
      .then((abilities) => deps.uiBridge.setHandsAbilities?.(abilities))
      .catch(() => undefined);

    const activeMcpServers = deps.activeMcpServers();
    const mcpHub = deps.getMcpHub();
    if (mcpHub && activeMcpServers.length > 0) {
      void mcpHub.syncServers(activeMcpServers).catch((error: unknown) => {
        deps.uiBridge.onError?.("mcp", error);
      });
    }
  }

  const healthyTimer = setTimeout(() => {
    void deps.getStartupGuard()?.markBootHealthy().catch(() => undefined);
  }, 15_000);
  healthyTimer.unref();
  deps.setHealthyTimer(healthyTimer);

  const addTimer = (fn: () => void, ms: number): void => {
    const t = setTimeout(fn, ms);
    t.unref();
    deps.timers.push(t);
  };

  addTimer(() => void deps.getReminders()?.start().catch(() => undefined), 5000);
  addTimer(() => void deps.getOrders()?.start().catch(() => undefined), 6000);
  addTimer(() => void deps.getGameWatch()?.start().catch(() => undefined), 7000);
  if (!deps.options.agendaConfig?.startManually) {
    deps.getAgendaWatch()?.startAfter(8000);
  }
  addTimer(() => void deps.morningBriefing().catch(() => undefined), 8000);
  addTimer(() => void deps.getBoard()?.load().catch(() => undefined), 5000);
  addTimer(() => void getTruthChecksReady(), 12_000);
  deps.getOsEventBus()?.start();
  deps.getCallHushingMonitor()?.start();
  const runRitualAndOpenLoopTick = (): void => {
    const initiative = deps.getInitiative();
    if (!deps.isStarted() || deps.isStopping() || !initiative) return;
    const osEventBus = deps.getOsEventBus();
    const snapshot = osEventBus?.current();
    const signals = osEventBus?.toAttentionSignals() ?? {
      gameActive: (deps.getGameWatch()?.current()?.game ?? null) !== null,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 0,
      phoneOnLan: (deps.getReach()?.station?.devices().length ?? 0) > 0,
    };
    const dailyRituals = deps.getDailyRituals();
    void dailyRituals?.maybeTriggerMorningHello(initiative, signals).catch(() => undefined);
    void dailyRituals?.maybeTriggerEodWrapUp(initiative, signals).catch(() => undefined);
    void dailyRituals?.maybeTriggerMilestoneCallback(initiative, signals).catch(() => undefined);
    if (snapshot) {
      dailyRituals?.maybeTriggerGameLullBanter(initiative, snapshot);
    }
    void deps.getOpenLoops()?.maybeRaiseProactiveCheckIn(initiative, signals).catch(() => undefined);
    deps.getEpisodicGraph()?.pruneRetention();
  };
  addTimer(runRitualAndOpenLoopTick, 30_000);
  const ritualsTimer = setInterval(runRitualAndOpenLoopTick, 5 * 60_000);
  ritualsTimer.unref();
  deps.setRitualsTimer(ritualsTimer);
  deps.syncDreamingTimer();
  deps.syncOfflineTimer();
}

export interface CoreRpcHandlerDeps {
  uiBridge: DaemonUiBridge;
  isStarted: () => boolean;
  isStopping: () => boolean;
  getStartedAtMs: () => number | null;
  isLocked: () => boolean;
  health: () => Promise<Record<string, unknown>>;
  status: () => Promise<unknown>;
  setHandsOff: (off: boolean) => Promise<void>;
  setPointerTakeover: (active: boolean) => { ok: boolean; takenOver: boolean };
  getOsEventBus: () => OsContextEventBus | null;
  setP6Locked: (locked: boolean) => void;
  setAcousticScreenLocked: (locked: boolean) => void;
  getAcousticClassifierStatus: () => AcousticClassifierStatusView;
  setAcousticClassifierEnabled: (enabled: boolean) => Promise<AcousticClassifierStatusView>;
  stop: () => Promise<void>;
  extraHandlers?: Record<string, DaemonRpcHandler>;
  getIpcServer: () => DaemonIpcServer | null;
  getLessons: () => LessonsStore | null;
  getPracticeRuns: () => PracticeRuns | null;
  companion: CompanionController;
  chatHold: ChatHoldController;
  brainWarmUp: BrainWarmUp;
  watchSupervisor: WatchSupervisorHandlers;
  cloudCascade: CloudCascadeController;
  agencyMission: AgencyMissionController;
  pluginLifecycle: PluginLifecycleController;
  voiceAudio: VoiceAudioController;
  v5Handlers: V5RuntimeHandlers;
  syncConnectors: SyncConnectorsController;
  configRecovery: ConfigRecoveryController;
  evolutionSdft: EvolutionSdftController;
  buildWatch: BuildWatchHandlers;
  theseTwo: TheseTwoWiring;
}

export function buildDaemonCoreRpcHandlers(
  deps: CoreRpcHandlerDeps,
): Record<string, DaemonRpcHandler> {
  return {
    ping: () => {
      const startedAtMs = deps.getStartedAtMs();
      return {
        ok: deps.isStarted() && !deps.isStopping(),
        pid: process.pid,
        uptimeMs: startedAtMs ? Date.now() - startedAtMs : 0,
      };
    },
    health: async () => ({ ...(await deps.health()), locked: deps.isLocked() }),
    status: () => deps.status(),
    "handsOff.set": async (params) => {
      const off = params["off"] === true;
      await deps.setHandsOff(off);
      const ipcServer = deps.getIpcServer();
      ipcServer?.broadcastEvent("config:changed", { path: "handsOff" });
      ipcServer?.broadcastEvent("presence:changed", {});
      deps.uiBridge.onPresenceChanged?.();
      return { ok: true, handsOff: off };
    },
    // "Leave my mouse alone" (true) and "resume hands" (false), said to the desktop app.
    "pointerTakeover.set": (params) => deps.setPointerTakeover(params["active"] === true),
    "screenLock.set": (params) => {
      const locked = params["locked"] === true;
      // What the bus holds, not the desktop's word alone: on Linux the bus reads the lock
      // screen itself, and a desktop's "unlocked" on waking does not end a lock still up.
      const held = deps.getOsEventBus()?.setScreenLocked(locked).screenLocked ?? locked;
      // As the bus's own transitions do: her locked data keeps the lock on too.
      deps.setP6Locked(held || deps.isLocked());
      deps.setAcousticScreenLocked(held);
      if (locked) {
        void deps.cloudCascade
          .getManagedLlamaServer()
          ?.onPrivacyBoundary("screen-lock")
          .catch(() => undefined);
      }
      return { ok: true, locked: held };
    },
    "acoustic.status": () => deps.getAcousticClassifierStatus(),
    "acoustic.setEnabled": async (params) => {
      const enabled = params["enabled"] === true;
      return deps.setAcousticClassifierEnabled(enabled);
    },
    shutdown: () => {
      setTimeout(() => {
        void deps.stop();
      }, 10);
      return { ok: true };
    },
    ...(deps.extraHandlers ?? {}),
    ...deps.companion.buildRpcHandlers(),
    ...deps.chatHold.buildRpcHandlers(),
    ...deps.brainWarmUp.buildRpcHandlers(),
    ...deps.watchSupervisor.buildRpcHandlers(),
    ...deps.cloudCascade.buildRpcHandlers(),
    ...deps.agencyMission.buildRpcHandlers(),
    ...deps.pluginLifecycle.buildRpcHandlers(),
    ...deps.voiceAudio.buildRpcHandlers(),
    ...deps.v5Handlers.buildRpcHandlers(),
    ...deps.syncConnectors.buildRpcHandlers(),
    ...deps.configRecovery.buildRpcHandlers(),
    ...deps.evolutionSdft.buildRpcHandlers(),
    ...deps.buildWatch.buildRpcHandlers(),
    ...createLessonsHandlers({
      lessons: () => deps.getLessons(),
      practice: () => deps.getPracticeRuns(),
      isDataLocked: () => deps.isLocked(),
    }),
    ...buildMarksRpcHandlers(deps.theseTwo),
  };
}
