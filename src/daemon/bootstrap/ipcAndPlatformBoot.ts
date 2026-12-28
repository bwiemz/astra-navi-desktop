import {
  deriveAttentionState,
  signalsFromOsContext,
  type AttentionArbiter,
} from "../../core/attention.ts";
import type { CharacterStateMachine } from "../../core/characterState.ts";
import type { Config, ConfigStore } from "../../core/config.ts";
import type { DataRoutingPolicy } from "../../core/dataRoutingPolicy.ts";
import type { EncryptedStore, KeyUnavailableError } from "../../core/encryptedStore.ts";
import type { EnvironmentFacts } from "../../core/environment.ts";
import type { EpisodicGraph } from "../../core/episodic.ts";
import type { ExclusionPolicy } from "../../core/exclusionPolicy.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { HandoffContinuityManager } from "../../core/handoffContinuity.ts";
import { InterruptionTelemetryStore } from "../../core/interruptionTelemetry.ts";
import { createDaemonAuthUnlockController } from "../../core/keyRecovery.ts";
import type { ListenersRuntimeStatus } from "../../core/localApiServer.ts";
import type { MissionBoard } from "../../core/missionPlan.ts";
import type { ModelCallGate } from "../../core/modelCallGate.ts";
import { ModelRouter } from "../../core/modelRouter.ts";
import type { MoodStateChannel } from "../../core/moodStream.ts";
import type { OfflineCoordinator } from "../../core/offlineCoordinator.ts";
import { OsContextEventBus } from "../../core/osEventBus.ts";
import type { PlatformAdapter } from "../../core/platform/adapter.ts";
import { PactlAudioChanges } from "../../core/platform/audioChanges.ts";
import type { Reach } from "../../core/reach.ts";
import { createOutcomeHonestyHook, type TurnHookPipeline } from "../../core/turnHooks.ts";
import {
  CallHushingMonitor,
  createNativeSubstrateCallProbe,
  LinuxPactlCallProbe,
} from "../../core/voice/callHushing.ts";
import { NATIVE_VOICE_IPC_CHANNELS } from "../../shared/nativeVoiceIpc.ts";
import type { AmbientContinuityController } from "../handlers/ambientContinuityHandlers.ts";
import { createTelemetryAttentionArbiter } from "../handlers/v5RuntimeWiring.ts";
import { openHeldForLater, type HeldForLater } from "../heldForLaterWiring.ts";
import {
  DaemonIpcServer,
  resolveDaemonSocketPath,
  type DaemonRpcContext,
  type DaemonRpcHandler,
} from "../ipcServer.ts";
import type { AstraDaemonOptions, DaemonUiBridge } from "../runtimeTypes.ts";
import { START_GATE_EXEMPT_METHODS, type StartGate } from "../startGate.ts";

export function buildDefaultListenersStatus(config: Config): ListenersRuntimeStatus {
  const lc = config.listeners;
  return {
    localApi: {
      enabled: lc.localApi.enabled,
      running: false,
      host: lc.localApi.host,
      port: lc.localApi.port,
      baseUrl: null,
      error: null,
    },
    mcpServer: {
      enabled: lc.mcpServer.enabled,
      running: false,
      host: lc.mcpServer.host,
      port: lc.mcpServer.port,
      baseUrl: null,
      error: null,
    },
    a2a: {
      enabled: lc.a2a.enabled,
      running: false,
      host: lc.a2a.host,
      port: lc.a2a.port,
      baseUrl: null,
      lanOptIn: lc.a2a.lanOptIn,
      error: null,
    },
    wyoming: {
      enabled: lc.wyoming.enabled,
      running: false,
      host: lc.wyoming.host,
      port: lc.wyoming.port,
      baseUrl: null,
      lanOptIn: lc.wyoming.lanOptIn,
      error: null,
    },
    sync: {
      enabled: lc.sync.enabled,
      running: false,
      host: lc.sync.host,
      port: lc.sync.port,
      baseUrl: null,
      lanOptIn: lc.sync.lanOptIn,
      error: null,
    },
  };
}

export interface StartDaemonIpcServerContext {
  dataPath: string;
  options: AstraDaemonOptions;
  localPrincipal: string;
  startGate: StartGate;
  buildCoreRpcHandlers: () => Record<string, DaemonRpcHandler>;
  getRegisteredRpcHandler: (method: string) => DaemonRpcHandler | undefined;
  getEncryptedStore: () => EncryptedStore | null;
  getLockedError: () => KeyUnavailableError | null;
  onUnlocked: (unlockedStore: EncryptedStore) => Promise<void>;
}

/** A call held for her start is dropped if its caller disconnected while it waited. */
function refuseIfCallerLeft(method: string, ctx: DaemonRpcContext | undefined): void {
  if (ctx?.signal?.aborted) {
    throw new Error(
      `The caller of "${method}" left before her start finished, so it did not run.`,
    );
  }
}

/**
 * Sovereign recovery RPCs that MUST remain reachable while the encrypted vault is locked so a user
 * can inspect status, verify SLIP-0039 shards, and redeem shards to unlock the vault live.
 * Sensitive key-generation / export RPCs (`slip39Generate`, `anlifeExportHybrid`) stay strictly locked.
 */
const LOCKED_VAULT_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  "sovereignRecovery.status",
  "sovereignRecovery.slip39VerifyShare",
  "sovereignRecovery.slip39TestRestore",
  "sovereignRecovery.slip39RecoverVault",
]);

export async function startDaemonIpcServer(
  ctx: StartDaemonIpcServerContext,
): Promise<DaemonIpcServer> {
  const rawHandlers = ctx.buildCoreRpcHandlers();
  const handlers: Record<string, DaemonRpcHandler> = {};
  for (const [method, fn] of Object.entries(rawHandlers)) {
    handlers[method] = START_GATE_EXEMPT_METHODS.has(method)
      ? fn
      : async (params, rpcCtx) => {
          const lockedError = ctx.getLockedError();
          if (!ctx.getEncryptedStore() && lockedError) {
            if (LOCKED_VAULT_ALLOWED_METHODS.has(method)) {
              return await fn(params, rpcCtx);
            }
            throw new Error(
              `Astra Navi data is locked (${lockedError.reason}). Unlock via auth.unlockWithPassphrase before calling "${method}".`,
            );
          }
          await ctx.startGate.pass(method);
          refuseIfCallerLeft(method, rpcCtx);
          return await fn(params, rpcCtx);
        };
  }
  const server = new DaemonIpcServer({
    socketPath: ctx.options.socketPath ?? resolveDaemonSocketPath(ctx.dataPath),
    dataDir: ctx.dataPath,
    ...(ctx.options.tokenFile ? { tokenFile: ctx.options.tokenFile } : {}),
    principal: ctx.localPrincipal,
    handlers,
    fallbackHandler: (method) => {
      const lockedError = ctx.getLockedError();
      if (!ctx.getEncryptedStore() && lockedError) {
        return () => {
          throw new Error(
            `Astra Navi data is locked (${lockedError.reason ?? "locked"}). Unlock via auth.unlockWithPassphrase before calling "${method}".`,
          );
        };
      }
      const handler = ctx.getRegisteredRpcHandler(method);
      if (!handler) return handler;
      return async (params, rpcCtx) => {
        await ctx.startGate.pass(method);
        refuseIfCallerLeft(method, rpcCtx);
        return await handler(params, rpcCtx);
      };
    },
    enableBinaryAudioPlane: true,
    authUnlockController: createDaemonAuthUnlockController({
      dataDir: ctx.dataPath,
      isUnlocked: () => ctx.getEncryptedStore() !== null,
      getLockedError: ctx.getLockedError,
      secretBackend: ctx.options.secretBackend,
      onUnlocked: ctx.onUnlocked,
    }),
  });
  await server.start();
  return server;
}

export interface BootOsEventBusAndRouterContext {
  dataPath: string;
  options: AstraDaemonOptions;
  config: ConfigStore;
  uiBridge: DaemonUiBridge;
  environment: EnvironmentFacts;
  encryptedStore: EncryptedStore;
  exclusionPolicy: ExclusionPolicy;
  platformAdapter: PlatformAdapter | null;
  episodicGraph: EpisodicGraph;
  dataRoutingPolicy: DataRoutingPolicy;
  offlineCoordinator: OfflineCoordinator;
  modelCallGate: ModelCallGate;
  ambientContinuity: AmbientContinuityController;
  turnHooks: TurnHookPipeline;
  characterState: CharacterStateMachine;
  moodChannel: MoodStateChannel;
  getReach: () => Reach | null;
  getGameWatch: () => GameWatch | null;
  getIpcServer: () => DaemonIpcServer | null;
  getBoard: () => MissionBoard | null;
  getHandoffContinuity: () => HandoffContinuityManager | null;
  isLocked: () => boolean;
  setP6Locked: (locked: boolean) => void;
  clearOffMachineSessionConsent: () => void;
  getLastFocusCompanyActive: () => boolean;
  setLastFocusCompanyActive: (active: boolean) => void;
  disconnectPreviousCharacterState: () => void;
  onProactivityLiveReaction?: (reaction: "engaged" | "dismissed" | "silenced") => void;
}

export interface BootOsEventBusAndRouterResult {
  osEventBus: OsContextEventBus;
  callHushingMonitor: CallHushingMonitor;
  interruptionTelemetry: InterruptionTelemetryStore;
  attentionArbiter: AttentionArbiter;
  heldForLater: HeldForLater;
  osEventBusFocusUnsub: () => void;
  episodicOsBusUnsub: () => void;
  modelRouter: ModelRouter;
  disconnectCharacterState: () => void;
}

export async function bootOsEventBusAndRouter(
  ctx: BootOsEventBusAndRouterContext,
): Promise<BootOsEventBusAndRouterResult> {
  const {
    dataPath,
    options,
    config,
    uiBridge,
    environment,
    encryptedStore,
    exclusionPolicy,
    platformAdapter,
    episodicGraph,
    dataRoutingPolicy,
    offlineCoordinator,
    modelCallGate,
    ambientContinuity,
    turnHooks,
    characterState,
    moodChannel,
  } = ctx;

  const callProbe = platformAdapter?.nativeSubstrate
    ? createNativeSubstrateCallProbe(platformAdapter.nativeSubstrate)
    : process.platform === "linux"
      ? new LinuxPactlCallProbe()
      : undefined;
  const audioChanges =
    callProbe instanceof LinuxPactlCallProbe ? new PactlAudioChanges() : undefined;
  const osEventBus = new OsContextEventBus({
    adapter: platformAdapter ?? undefined,
    exclusionPolicy,
    isPhoneOnLan: () => (ctx.getReach()?.station?.devices().length ?? 0) > 0,
    inGame: () => ctx.getGameWatch()?.current()?.game ?? null,
    inGameKnown: () => ctx.getGameWatch()?.answered() ?? false,
    callHushingSignal: () => callHushingMonitor.getSignal(),
    ...(audioChanges ? { audioChanges } : {}),
    ...(options.skipBackgroundTimers
      ? { desktopIdleFn: () => Promise.resolve({ idleMs: 0, signal: "none" as const }) }
      : {}),
  });

  const callHushingMonitor = new CallHushingMonitor({
    ...(callProbe ? { probe: callProbe } : {}),
    ...(audioChanges ? { audioChanges } : {}),
    onSignal: (signal) => {
      osEventBus.updateCallHushing(signal);
      ctx.getIpcServer()?.broadcastEvent(NATIVE_VOICE_IPC_CHANNELS.callHushingSignal, signal);
    },
  });

  const interruptionTelemetry = new InterruptionTelemetryStore({ encryptedStore });
  const attentionArbiter = createTelemetryAttentionArbiter(
    () => interruptionTelemetry,
    ctx.onProactivityLiveReaction,
  );
  const heldForLater = await openHeldForLater({
    dataPath,
    encryptedStore,
    arbiter: attentionArbiter,
    config,
  });
  attentionArbiter.attachOsEventBus(osEventBus);

  ctx.setLastFocusCompanyActive(false);
  const osEventBusFocusUnsub = osEventBus.subscribe((change) => {
    const state = deriveAttentionState(
      osEventBus.toAttentionSignals() ?? signalsFromOsContext(change.snapshot),
    );
    const deepFocus = state === "deep_focus";
    if (deepFocus !== ctx.getLastFocusCompanyActive()) {
      ctx.setLastFocusCompanyActive(deepFocus);
      uiBridge.onFocusCompanyMode?.(deepFocus);
      ctx.getIpcServer()?.broadcastEvent("stage:focus-company", { active: deepFocus });
    }
    if (change.snapshot.screenLocked !== change.previous?.screenLocked) {
      ctx.setP6Locked(change.snapshot.screenLocked || ctx.isLocked());
    }
    void ambientContinuity.onAttentionTransition(state).catch(() => undefined);
    const handoff = ctx.getHandoffContinuity();
    if (change.snapshot.screenLocked && !change.previous?.screenLocked && handoff) {
      const pinned = ctx.getBoard()?.pinnedView() ?? null;
      handoff.onPcLocked({
        title: pinned ? `Continue: ${pinned.title}` : "Continue with Astra",
        summary: pinned ? `Pinned mission: ${pinned.title}` : "Desktop session locked.",
        pinnedMission: pinned,
        allowMinimalPinnedMissionOnly: pinned !== null,
      });
    }
  });
  const episodicOsBusUnsub = episodicGraph.attachOsEventBus(osEventBus, {
    enabled: () => config.value.passiveEpisodes === true,
    exclusionPolicy,
  });

  const modelRouter = new ModelRouter({
    dataRoutingPolicy,
    exclusionPolicy,
    offlineCoordinator,
    cascadeConfig: {
      enabled: config.value.routing.cascadeEnabled || config.value.tier10.modelCascade,
      confidenceThreshold: 0.72,
      escalateOnMultiStep: true,
      escalateOnHighImpact: true,
      escalateOnClaimFlag: true,
    },
    userAddress: () => config.value.character.userAddress,
    home: environment.home,
    userName: environment.userName,
    fetchImpl: options.fetchImpl,
    modelCallGate,
  });
  // A task bound away from a model, and back, is asked about again: consent is for the
  // route the user saw when giving it.
  modelRouter.onBindingsChanged(ctx.clearOffMachineSessionConsent);

  turnHooks.register(
    createOutcomeHonestyHook({
      characterStateMachine: characterState,
      moodChannel,
    }),
  );
  ctx.disconnectPreviousCharacterState();
  const disconnectCharacterState = moodChannel.connectCharacterStateMachine(characterState);

  return {
    osEventBus,
    callHushingMonitor,
    interruptionTelemetry,
    attentionArbiter,
    heldForLater,
    osEventBusFocusUnsub,
    episodicOsBusUnsub,
    modelRouter,
    disconnectCharacterState,
  };
}
