import { AttentionArbiter } from "../../core/attention.ts";
import type { MissionControl } from "../../core/missions.ts";
import type { Brain } from "../../core/brain.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { CausalDryRunner } from "../../core/dryRun.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { LocalEngine } from "../../core/engine.ts";
import type { ErasureReceiptStore } from "../../core/erasureCascade.ts";
import type { ExclusionPolicy } from "../../core/exclusionPolicy.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { ManagedLlamaServerBackend } from "../../core/llamaServerBackend.ts";
import {
  classifyTriggerCategory,
  type InterruptionTelemetryStore,
} from "../../core/interruptionTelemetry.ts";
import type { LessonsStore } from "../../core/lessons.ts";
import type { McpHub } from "../../core/mcpClient.ts";
import type { MemoryStore } from "../../core/memory.ts";
import type { ScreenTimelineConnector } from "../../core/memoryConnectors/screenTimeline.ts";
import type { MemoryDreamer } from "../../core/memoryDreamer.ts";
import type { MemoryOsStore } from "../../core/memoryOs.ts";
import type { DeltaVisionSidecarAdapter } from "../../core/deltaVisionEngine.ts";
import type { PlatformAdapter } from "../../core/platform/adapter.ts";
import type { Reach } from "../../core/reach.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import type { ToolSequenceGuard } from "../../core/riskRules.ts";
import type { CompiledSkillStore } from "../../core/skillCompiler.ts";
import type { HerStore } from "../../core/store.ts";
import type { StationContinuityHub } from "../../core/stationContinuityWs.ts";
import type {
  VisionCaptureProvider,
  VisionCaptureWindowContext,
} from "../../core/visionCaptureLoop.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";
import {
  createA2aFleetHandlers,
  type A2aFleetController,
} from "./a2aFleetHandlers.ts";
import {
  createDreaming3PccHandlers,
  type Dreaming3PccController,
} from "./dreaming3PccHandlers.ts";
import {
  createMemoryV7Handlers,
  type MemoryV7Controller,
} from "./memoryV7Handlers.ts";
import {
  createProactivityV7Handlers,
  type ProactivityV7Controller,
} from "./proactivityV7Handlers.ts";
import {
  createProjectGraphHandlers,
  type ProjectGraphController,
} from "./projectGraphHandlers.ts";
import {
  createReachyMiniHandlers,
  type ReachyMiniController,
} from "./reachyMiniHandlers.ts";
import {
  createRealtimeReflexHandlers,
  type RealtimeReflexController,
} from "./realtimeReflexHandlers.ts";
import {
  createRoomProtocolsHandlers,
  type RoomProtocolsController,
} from "./roomProtocolsHandlers.ts";
import {
  createSubWorkerCowHandlers,
  type SubWorkerCowController,
} from "./subWorkerCowHandlers.ts";
import {
  createHardwareAuthConciergeHandlers,
  type HardwareAuthConciergeController,
} from "./hardwareAuthConciergeHandlers.ts";
import {
  createExecutionEngineHandlers,
  type ExecutionEngineRpcController,
} from "./executionEngineHandlers.ts";
import {
  createSpatialMemoryHandlers,
  type SpatialMemoryController,
} from "./spatialMemoryHandlers.ts";
import { createHomeClusterHandlers, type HomeClusterController } from "./homeClusterHandlers.ts";
import { createDurableHtnHandlers, type DurableHtnController } from "./durableHtnHandlers.ts";
import { createFlourishingHandlers, type FlourishingController } from "./flourishingHandlers.ts";
import { createVHarnessHandlers, type VHarnessController } from "./vharnessHandlers.ts";
import {
  createProjectLoraDgmHandlers,
  type ProjectLoraDgmController,
} from "./projectLoraDgmHandlers.ts";
import {
  createCausalGroundHandlers,
  type CausalGroundController,
} from "./causalGroundHandlers.ts";
import { createSel4EdgeHandlers, type Sel4EdgeController } from "./sel4EdgeHandlers.ts";
import {
  createOmniShadowHandlers,
  type OmniShadowController,
} from "./omniShadowHandlers.ts";
import {
  createRoomTwinHandlers,
  type RoomTwinController,
} from "./roomTwinHandlers.ts";
import {
  createRoboticsSafetyHandlers,
  type RoboticsSafetyController,
} from "./roboticsSafetyHandlers.ts";
import {
  createVisionVpiHandlers,
  type VisionVpiController,
} from "./visionVpiHandlers.ts";
import {
  createWhiteBoxProbeHandlers,
  type WhiteBoxProbeController,
} from "./whiteBoxProbeHandlers.ts";
import {
  createWorldProactivityHandlers,
  type WorldProactivityController,
} from "./worldProactivityHandlers.ts";

export interface V5RuntimeWiringDeps {
  readonly config: ConfigStore;
  readonly dataPath: string;
  readonly getBrain: () => Brain | null;
  readonly getDryRunner: () => CausalDryRunner | null;
  readonly getAttentionArbiter: () => AttentionArbiter | null;
  readonly getInterruptionTelemetry: () => InterruptionTelemetryStore | null;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly getResourceGovernor: () => ResourceGovernor | null;
  readonly getMcpHub: () => McpHub | null;
  readonly getSequenceGuard: () => ToolSequenceGuard;
  readonly getExclusionPolicy: () => ExclusionPolicy | undefined;
  readonly getGameWatch: () => GameWatch | null;
  readonly getEngine?: () => LocalEngine | null;
  readonly getManagedLlamaServer?: () => ManagedLlamaServerBackend | null;
  readonly getWorkspaceDir: () => string;
  readonly getMissions?: () => MissionControl | null;
  readonly isLocked: () => boolean;
  readonly getMemoryStore?: () => MemoryStore | null;
  readonly getMemoryDreamer?: () => MemoryDreamer | null;
  readonly getHerStore?: () => HerStore | null;
  readonly getMemoryOs?: () => MemoryOsStore | null;
  readonly getErasureReceiptStore?: () => ErasureReceiptStore | null;
  readonly getLessons?: () => LessonsStore | null;
  readonly getStationContinuityHub?: () => StationContinuityHub | null;
  readonly getCompiledSkills?: () => CompiledSkillStore | null;
  readonly getScreenTimeline?: () => ScreenTimelineConnector | null;
  readonly getVisionSidecar?: () => DeltaVisionSidecarAdapter | null;
  readonly getReach?: () => Reach | null;
  readonly getPlatformAdapter?: () => PlatformAdapter | null;
  readonly getScratchDir?: () => string | null;
  readonly activeWindowProbe?: () => Promise<VisionCaptureWindowContext | null>;
  readonly visionCaptureProvider?: VisionCaptureProvider;
  readonly visionCaptureIntervalMs?: number;
}

export interface V5RuntimeHandlers {
  readonly roomProtocols: RoomProtocolsController;
  readonly worldProactivity: WorldProactivityController;
  readonly dreaming3Pcc: Dreaming3PccController;
  readonly reachyMini: ReachyMiniController;
  readonly projectGraph: ProjectGraphController;
  readonly a2aFleet: A2aFleetController;
  readonly memoryV7: MemoryV7Controller;
  readonly proactivityV7: ProactivityV7Controller;
  readonly subWorkerCow: SubWorkerCowController;
  readonly visionVpi: VisionVpiController;
  readonly realtimeReflex: RealtimeReflexController;
  readonly hardwareAuthConcierge: HardwareAuthConciergeController;
  readonly spatialMemory: SpatialMemoryController;
  readonly executionEngine: ExecutionEngineRpcController;
  readonly homeCluster: HomeClusterController;
  readonly durableHtn: DurableHtnController;
  readonly flourishing: FlourishingController;
  readonly whiteBoxProbes: WhiteBoxProbeController;
  readonly vharness: VHarnessController;
  readonly projectLoraDgm: ProjectLoraDgmController;
  readonly causalGround: CausalGroundController;
  readonly sel4Edge: Sel4EdgeController;
  readonly omniShadow: OmniShadowController;
  readonly roomTwin: RoomTwinController;
  readonly roboticsSafety: RoboticsSafetyController;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

/**
 * Cohesive Roadmap v5 (`v5.2`–`v5.4`) daemon handler wiring extracted from `runtime.ts`
 * so `AstraDaemon` stays well below its LOC ceiling with zero circular imports.
 */
export function createV5RuntimeHandlers(deps: V5RuntimeWiringDeps): V5RuntimeHandlers {
  const roomProtocols = createRoomProtocolsHandlers({
    config: deps.config,
    getBrain: deps.getBrain,
    getDataDir: () => deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
    getResourceGovernor: deps.getResourceGovernor,
    getMcpHub: deps.getMcpHub,
    getSequenceGuard: deps.getSequenceGuard,
    getExclusionPolicy: deps.getExclusionPolicy,
  });
  const worldProactivity = createWorldProactivityHandlers({
    config: deps.config,
    getBrain: deps.getBrain,
    getDryRunner: deps.getDryRunner,
    getAttentionArbiter: deps.getAttentionArbiter,
    getInterruptionTelemetry: deps.getInterruptionTelemetry,
    getWorkspaceDir: deps.getWorkspaceDir,
    isLocked: deps.isLocked,
  });
  const dreaming3Pcc = createDreaming3PccHandlers({
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
    ...(deps.getMemoryStore ? { getMemoryStore: deps.getMemoryStore } : {}),
    ...(deps.getMemoryOs ? { getMemoryOs: deps.getMemoryOs } : {}),
    ...(deps.getErasureReceiptStore ? { getErasureReceiptStore: deps.getErasureReceiptStore } : {}),
  });
  const reachyMini = createReachyMiniHandlers({
    config: deps.config,
    getBrain: deps.getBrain,
    getResourceGovernor: deps.getResourceGovernor,
    getGameWatch: deps.getGameWatch,
    getWyomingRouter: () => roomProtocols.getWyomingRouter(),
    isScreenLocked: deps.isLocked,
  });
  const projectLoraDgm = createProjectLoraDgmHandlers({
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
    ...(deps.getManagedLlamaServer ? { getManagedLlamaServer: deps.getManagedLlamaServer } : {}),
    ...(deps.getMemoryStore ? { getMemoryStore: deps.getMemoryStore } : {}),
    ...(deps.getHerStore ? { getHerStore: deps.getHerStore } : {}),
    ...(deps.getMemoryOs ? { getMemoryOs: deps.getMemoryOs } : {}),
    ...(deps.getErasureReceiptStore ? { getErasureReceiptStore: deps.getErasureReceiptStore } : {}),
  });
  const projectGraph = createProjectGraphHandlers({
    config: deps.config,
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    getWorkspaceDir: deps.getWorkspaceDir,
    isLocked: deps.isLocked,
    ...(deps.getMemoryStore ? { getMemoryStore: deps.getMemoryStore } : {}),
    ...(deps.getHerStore ? { getHerStore: deps.getHerStore } : {}),
    ...(deps.getMemoryOs ? { getMemoryOs: deps.getMemoryOs } : {}),
    ...(deps.getErasureReceiptStore ? { getErasureReceiptStore: deps.getErasureReceiptStore } : {}),
    ...(deps.getLessons ? { getLessons: deps.getLessons } : {}),
    getProjectLoraAdapters: () => projectLoraDgm.getAdapterManager(),
  });
  const a2aFleet = createA2aFleetHandlers({
    config: deps.config,
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
    getStationContinuityHub: deps.getStationContinuityHub,
    getLeaseLedger: () => deps.getAttentionArbiter()?.getLeaseLedger() ?? null,
  });
  const memoryV7 = createMemoryV7Handlers({
    config: deps.config,
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
    getCompiledSkills: deps.getCompiledSkills ?? (() => null),
    getScreenTimeline: deps.getScreenTimeline ?? (() => null),
    ...(deps.getMemoryOs ? { getMemoryOs: deps.getMemoryOs } : {}),
    ...(deps.getMemoryStore ? { getMemoryStore: deps.getMemoryStore } : {}),
    ...(deps.getMemoryDreamer ? { getMemoryDreamer: deps.getMemoryDreamer } : {}),
    ...(deps.getHerStore ? { getHerStore: deps.getHerStore } : {}),
    ...(deps.getErasureReceiptStore ? { getErasureReceiptStore: deps.getErasureReceiptStore } : {}),
  });
  const subWorkerCow = createSubWorkerCowHandlers({
    config: deps.config,
    isLocked: deps.isLocked,
    getWorkspaceDir: deps.getWorkspaceDir,
    ...(deps.getMissions ? { getMissions: deps.getMissions } : {}),
    getResourceGovernor: deps.getResourceGovernor,
    getExclusionPolicy: deps.getExclusionPolicy,
  });
  const visionVpi = createVisionVpiHandlers({
    config: deps.config,
    isLocked: deps.isLocked,
    getBrain: deps.getBrain,
    getGameWatch: deps.getGameWatch,
    getExclusionPolicy: deps.getExclusionPolicy,
    ...(deps.getVisionSidecar ? { getVisionSidecar: deps.getVisionSidecar } : {}),
    ...(deps.getReach ? { getReach: deps.getReach } : {}),
    ...(deps.getPlatformAdapter ? { getPlatformAdapter: deps.getPlatformAdapter } : {}),
    ...(deps.getScratchDir ? { getScratchDir: deps.getScratchDir } : {}),
    ...(deps.activeWindowProbe ? { activeWindowProbe: deps.activeWindowProbe } : {}),
    ...(deps.visionCaptureProvider ? { visionCaptureProvider: deps.visionCaptureProvider } : {}),
    ...(deps.visionCaptureIntervalMs !== undefined
      ? { visionCaptureIntervalMs: deps.visionCaptureIntervalMs }
      : {}),
  });
  const proactivityV7 = createProactivityV7Handlers({
    isLocked: deps.isLocked,
    getInterruptionController: () => worldProactivity.getInterruptionController(),
    getInterruptionTelemetry: deps.getInterruptionTelemetry,
    getAttentionArbiter: deps.getAttentionArbiter,
  });
  const realtimeReflex = createRealtimeReflexHandlers({
    config: deps.config,
    isLocked: deps.isLocked,
    getResourceGovernor: deps.getResourceGovernor,
    getGameWatch: deps.getGameWatch,
  });
  const hardwareAuthConcierge = createHardwareAuthConciergeHandlers({
    config: deps.config,
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
  });
  const spatialMemory = createSpatialMemoryHandlers({
    config: deps.config,
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
    getGameWatch: deps.getGameWatch,
    ...(deps.getStationContinuityHub ? { getStationContinuityHub: deps.getStationContinuityHub } : {}),
    ...(deps.getMemoryStore ? { getMemoryStore: deps.getMemoryStore } : {}),
    ...(deps.getMemoryOs ? { getMemoryOs: deps.getMemoryOs } : {}),
    ...(deps.getErasureReceiptStore ? { getErasureReceiptStore: deps.getErasureReceiptStore } : {}),
  });
  const executionEngine = createExecutionEngineHandlers({
    config: deps.config,
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
    getGameWatch: deps.getGameWatch,
    ...(deps.getEngine ? { getEngine: deps.getEngine } : {}),
    ...(deps.getManagedLlamaServer ? { getManagedLlamaServer: deps.getManagedLlamaServer } : {}),
  });
  const homeCluster = createHomeClusterHandlers({
    config: deps.config,
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
  });
  const sel4Edge = createSel4EdgeHandlers({
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
  });
  const vharness = createVHarnessHandlers({
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
    getSel4EdgeGate: () => sel4Edge.getPolicyGate(),
  });
  const causalGround = createCausalGroundHandlers({
    config: deps.config,
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
  });
  const omniShadow = createOmniShadowHandlers({
    config: deps.config,
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
    getExecutionEngine: () => executionEngine.getController(),
    getVHarnessTapGate: () => vharness.getTapGate(),
    getShadowIfcTracker: () => deps.getBrain()?.getShadowIfcTracker() ?? null,
  });
  const roomTwin = createRoomTwinHandlers({
    config: deps.config,
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
    getResourceGovernor: deps.getResourceGovernor,
    getGameWatch: deps.getGameWatch,
    getSpatialObjectMemory: () => spatialMemory.getStoreIfUnlocked(),
    ...(deps.getMemoryStore ? { getMemoryStore: deps.getMemoryStore } : {}),
    ...(deps.getMemoryOs ? { getMemoryOs: deps.getMemoryOs } : {}),
    ...(deps.getErasureReceiptStore ? { getErasureReceiptStore: deps.getErasureReceiptStore } : {}),
  });
  const roboticsSafety = createRoboticsSafetyHandlers({
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
    getVHarnessSupervisor: () => vharness.getSupervisor(),
    getSel4EdgeGate: () => sel4Edge.getPolicyGate(),
  });
  const durableHtn = createDurableHtnHandlers({
    config: deps.config,
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    getWorkspaceDir: deps.getWorkspaceDir,
    getGameWatch: deps.getGameWatch,
    getExclusionPolicy: deps.getExclusionPolicy,
    getSubWorkerPool: () => subWorkerCow.getPool(),
    getCodeActRunner: () => subWorkerCow.getCodeActRunner(),
    getVHarnessTapGate: () => vharness.getTapGate(),
    getCausalGround: () => causalGround.getLedger(),
    isLocked: deps.isLocked,
  });
  const flourishing = createFlourishingHandlers({
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isScreenLocked: deps.isLocked,
  });
  const whiteBoxProbes = createWhiteBoxProbeHandlers({
    config: deps.config,
    dataPath: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
  });
  return {
    roomProtocols,
    worldProactivity,
    dreaming3Pcc,
    reachyMini,
    projectGraph,
    a2aFleet,
    memoryV7,
    proactivityV7,
    subWorkerCow,
    visionVpi,
    realtimeReflex,
    hardwareAuthConcierge,
    spatialMemory,
    executionEngine,
    homeCluster,
    durableHtn,
    flourishing,
    whiteBoxProbes,
    vharness,
    projectLoraDgm,
    causalGround,
    sel4Edge,
    omniShadow,
    roomTwin,
    roboticsSafety,
    buildRpcHandlers: () => ({
      ...roomProtocols.buildRpcHandlers(),
      ...worldProactivity.buildRpcHandlers(),
      ...dreaming3Pcc.buildRpcHandlers(),
      ...reachyMini.buildRpcHandlers(),
      ...projectGraph.buildRpcHandlers(),
      ...a2aFleet.buildRpcHandlers(),
      ...memoryV7.buildRpcHandlers(),
      ...proactivityV7.buildRpcHandlers(),
      ...subWorkerCow.buildRpcHandlers(),
      ...visionVpi.buildRpcHandlers(),
      ...realtimeReflex.buildRpcHandlers(),
      ...hardwareAuthConcierge.buildRpcHandlers(),
      ...spatialMemory.buildRpcHandlers(),
      ...executionEngine.buildRpcHandlers(),
      ...homeCluster.buildRpcHandlers(),
      ...durableHtn.buildRpcHandlers(),
      ...flourishing.buildRpcHandlers(),
      ...whiteBoxProbes.buildRpcHandlers(),
      ...vharness.buildRpcHandlers(),
      ...projectLoraDgm.buildRpcHandlers(),
      ...causalGround.buildRpcHandlers(),
      ...sel4Edge.buildRpcHandlers(),
      ...omniShadow.buildRpcHandlers(),
      ...roomTwin.buildRpcHandlers(),
      ...roboticsSafety.buildRpcHandlers(),
    }),
  };
}

/** Creates the daemon `AttentionArbiter` wired to encrypted Zero-PII Schema v2 interruption telemetry. */
export function createTelemetryAttentionArbiter(
  getTelemetry: () => InterruptionTelemetryStore | null,
  onLiveReaction?: (reaction: "engaged" | "dismissed" | "silenced") => void,
): AttentionArbiter {
  return new AttentionArbiter({
    onInterruptionRouted: (decision, signals) => {
      const telemetry = getTelemetry();
      if (!telemetry) return;
      const loggedDecision =
        decision.suppressedReason === "efe_deferred" ? "efe_deferred" : decision.action;
      void telemetry
        .recordInterruption({
          triggerKind: decision.item.category ?? decision.item.kind,
          foregroundApp: signals.activeApp ?? null,
          gameModeActive: signals.gameActive,
          sleepBoundaryActive:
            signals.sleepBoundaryActive === true || decision.hardBoundKind === "sleep_boundary",
          postFarewellActive:
            signals.postFarewellActive === true || decision.hardBoundKind === "post_farewell",
          attentionState: decision.state,
          decision: loggedDecision,
          ...(decision.actionPropensity !== undefined
            ? { actionPropensity: decision.actionPropensity }
            : {}),
          ...(decision.explorationDecision !== undefined
            ? { explorationDecision: decision.explorationDecision }
            : {}),
          ...(decision.channelOptionsMask
            ? { channelOptionsMask: decision.channelOptionsMask }
            : {}),
          ...(decision.suppressedReason ? { suppressedReason: decision.suppressedReason } : {}),
          ...(decision.epistemicDecision ? { epistemicDecision: decision.epistemicDecision } : {}),
          ...(typeof decision.item.epistemicValue === "number" &&
          Number.isFinite(decision.item.epistemicValue)
            ? { urgencyScore: decision.item.epistemicValue }
            : {}),
        })
        .catch(() => undefined);
    },
    onCategoryReaction: (category, reaction) => {
      try {
        onLiveReaction?.(reaction);
      } catch {
        // Isolate live reaction observer failures from routing.
      }
      const telemetry = getTelemetry();
      if (!telemetry) return;
      void telemetry
        .recordReaction({
          triggerCategory: classifyTriggerCategory(category),
          reaction,
        })
        .catch(() => undefined);
    },
  });
}
