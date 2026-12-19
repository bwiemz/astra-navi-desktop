import type { AudioTaintContext } from "../../core/omniAudioInput.ts";
import { workspaceDir } from "../../core/paths.ts";
import type {
  ReceiptBoundUtteranceBus,
  UtteranceBusTelemetrySnapshot,
} from "../../core/receiptUtteranceBus.ts";
import { GIB, type ResourceGovernor } from "../../core/resourceGovernor.ts";
import { withoutSecrets } from "../../core/secrets.ts";
import type { SpatialCoordinates } from "../../core/spatialBinding.ts";
import {
  createProductionTalkerReasonerExecutor,
  evaluateTalkerReasonerEligibility,
  TalkerReasonerOrchestrator,
  type DelegatedToolCallOutcome,
  type ProductionTalkerCustomHandler,
  type TalkerReasonerEligibility,
  type TalkerReasonerEligibilityOptions,
} from "../../core/talkerReasoner.ts";
import type { VoiceBackend } from "../../core/voice/backend.ts";
import { OsSpeechVoice } from "../../core/voice/osSpeechVoice.ts";
import type { TalkerPcmChunkEvent } from "../../core/voice/speechEndpointClient.ts";
import {
  evaluateExpressiveGpuEligibility,
  ExpressiveGpuTtsBackend,
  resolveStreamingTtsProfile,
  selectStreamingTtsTier,
  type StreamingTtsProfileId,
  type StreamingTtsTierSelectionOptions,
  type StreamingTtsTierSelectionResult,
} from "../../core/voice/expressiveGpuTts.ts";
import type { MoonshineStreamingEvent } from "../../core/voice/listener.ts";
import {
  inferSpeculativeReadOnlyKind,
  type SpeculativePrefetchKind,
  type SpeculativeReadOnlyPrefetcher,
} from "../../core/voice/streamingVoiceCascade.ts";
import { ThinkerTalkerDuplexCoordinator } from "../../core/voice/thinkerTalkerDuplex.ts";
import type {
  DuplexTaskResolveRequest,
  DuplexTaskResolveResult,
  DuplexVoiceConfigureRequest,
  DuplexVoiceProbeResult,
  DuplexVoiceStatusView,
  ExpressiveGpuTtsConfig,
  ExpressiveGpuTtsStatus,
} from "../../shared/nativeVoiceIpc.ts";
import type { VoiceControllerDeps } from "../voiceControl.ts";
import { inferModelParamsB, readVoiceRuntimeFlags, REF_SAMPLE_RATE } from "./microFillerCache.ts";

export interface StreamingVoiceRuntimeConfig {
  enabled: boolean;
  inputSampleRate?: number;
  softwareAec3?: boolean;
  speculativePrefetch?: boolean;
  moonshineStreaming?: boolean;
  requestedTtsProfile?: StreamingTtsProfileId;
}

export interface OmniAudioEarRuntimeConfig {
  enabled: boolean;
  modelId?: string;
  totalVramGb?: number;
  hostRamGb?: number;
  coLoadedBrainActive?: boolean;
  activeBrainParamsB?: number;
  nCpuMoe?: number;
  coLoadGpuTts?: boolean;
  gpuTtsModelId?: string;
  talkerAudioTokenMode?: boolean;
  endpointUrl?: string;
  pinnedCertSha256?: string;
  mtlsClientCertConfigured?: boolean;
  servedModelId?: string;
}

export interface TalkerReasonerRuntimeConfig {
  enabled: boolean;
  totalVramGb?: number;
  transport?: "local" | "byo-pinned-mtls-lan" | "cloud";
  pinnedMtlsVerified?: boolean;
  talkerModelId?: string;
  reasonerModelId?: string;
  requestTalkerAudioTokens?: boolean;
}

export interface OmniEarRoutingSnapshot {
  ok: boolean;
  code: string;
  modelId: string;
  reason: string;
  scrubbed: true;
  dispatchedToBrain: boolean;
  taint?: AudioTaintContext;
  atMs: number;
}

export interface TalkerBackchannelSnapshot {
  turnId: string;
  text: string;
  eligibility: TalkerReasonerEligibility;
  verifiedAgainstLedger: boolean;
  atMs: number;
}

export interface TalkerAutoDelegationSnapshot {
  turnId: string;
  toolName: string;
  input: Record<string, unknown>;
  outcome: DelegatedToolCallOutcome;
  replyText: string;
  verifiedAgainstLedger: boolean;
  atMs: number;
}

export async function readElectronCursorPosition(): Promise<SpatialCoordinates | null> {
  try {
    const mod = (await import("electron")) as {
      screen?: { getCursorScreenPoint?: () => { x: number; y: number } };
    };
    if (typeof mod.screen?.getCursorScreenPoint === "function") {
      const pt = mod.screen.getCursorScreenPoint();
      if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        return { x: pt.x, y: pt.y };
      }
    }
  } catch {
    // Headless Vitest mocks or non-Electron hosts omit `screen`.
  }
  return null;
}

export interface VoiceTalkerAndStreamingContext {
  deps: VoiceControllerDeps;
  utteranceBus: ReceiptBoundUtteranceBus;
  nowMs: () => number;
  resolveResourceGovernor: () => ResourceGovernor | null;
  getVoiceBackend: () => VoiceBackend | null;
  onStopSpeaker?: (reason: string) => void;
  onDuplexPcmChunk?: (chunk: TalkerPcmChunkEvent) => void;
  getActivePrefetcher: () => SpeculativeReadOnlyPrefetcher | null;
  isGameModeActive: () => boolean;
}

export interface VoiceTalkerAndStreamingHelpers {
  resolveCoResidentBrainParamsB: () => number | undefined;
  resolveStreamingConfig: () => StreamingVoiceRuntimeConfig;
  resolveStreamingTtsTierOptions: () => StreamingTtsTierSelectionOptions;
  currentStreamingTtsTier: () => StreamingTtsTierSelectionResult;
  resolveTalkerEligibilityOptions: () => {
    optedIn: boolean;
    options: TalkerReasonerEligibilityOptions;
  };
  ensureTalkerReasoner: () => {
    orchestrator: TalkerReasonerOrchestrator | null;
    eligibility: TalkerReasonerEligibility;
    optedIn: boolean;
  };
  delegateTalkerReasonerTool: (params: {
    toolName: string;
    input?: unknown;
    turnId?: string;
    sessionId?: string;
    audioTaint?: AudioTaintContext | null;
    stepUpApproved?: boolean;
    isPrivileged?: boolean;
  }) => Promise<DelegatedToolCallOutcome>;
  handleStreamingPartial: (partialEvent: MoonshineStreamingEvent) => void;
  expressiveTtsStatus: () => ExpressiveGpuTtsStatus | null;
  talkerReasonerStatus: () => {
    optedIn: boolean;
    eligibility: TalkerReasonerEligibility;
    lastBackchannel: TalkerBackchannelSnapshot | null;
    lastDelegation: TalkerAutoDelegationSnapshot | null;
    utteranceBus: UtteranceBusTelemetrySnapshot;
  };
  getActiveTalkerReasoner: () => TalkerReasonerOrchestrator | null;
  getActiveTalkerTurnId: () => string | null;
  setActiveTalkerTurnId: (id: string | null) => void;
  nextTalkerTurnSeq: () => number;
  setLastTalkerBackchannel: (snap: TalkerBackchannelSnapshot | null) => void;
  getLastTalkerAutoDelegation: () => TalkerAutoDelegationSnapshot | null;
  setLastTalkerAutoDelegation: (snap: TalkerAutoDelegationSnapshot | null) => void;
  getLastOmniEarSnapshot: () => OmniEarRoutingSnapshot | null;
  setLastOmniEarSnapshot: (snap: OmniEarRoutingSnapshot | null) => void;
  getDuplexCoordinator: () => ThinkerTalkerDuplexCoordinator;
  setDuplexVoiceBackend: (backend: VoiceBackend | null) => void;
  duplexVoiceStatus: () => DuplexVoiceStatusView;
  configureDuplexVoice: (patch: DuplexVoiceConfigureRequest) => DuplexVoiceStatusView;
  probeDuplexSpeechEndpoint: (endpointUrl?: string) => Promise<DuplexVoiceProbeResult>;
  resolveDuplexTask: (req: DuplexTaskResolveRequest) => DuplexTaskResolveResult;
  disposeTalker: () => void;
}

export function createVoiceTalkerAndStreaming(
  ctx: VoiceTalkerAndStreamingContext,
): VoiceTalkerAndStreamingHelpers {
  const { deps, utteranceBus, nowMs, resolveResourceGovernor } = ctx;
  let activeTalkerReasoner: TalkerReasonerOrchestrator | null = null;
  let activeTalkerTurnId: string | null = null;
  let talkerTurnSeq = 0;
  let lastTalkerBackchannel: TalkerBackchannelSnapshot | null = null;
  let lastTalkerAutoDelegation: TalkerAutoDelegationSnapshot | null = null;
  let lastOmniEarSnapshot: OmniEarRoutingSnapshot | null = null;
  const initialDuplexCfg = deps.config.value.voice.duplexVoice;
  let cachedOsVoice: OsSpeechVoice | null | undefined;
  const resolveDuplexVoiceBackend = (): VoiceBackend | null => {
    const primary = ctx.getVoiceBackend();
    if (primary && (primary.modelsMissing?.().length ?? 0) === 0) {
      return primary;
    }
    if (cachedOsVoice === undefined) {
      cachedOsVoice = OsSpeechVoice.detect();
    }
    return cachedOsVoice;
  };
  const duplexCoordinator = new ThinkerTalkerDuplexCoordinator({
    enabled: initialDuplexCfg?.enabled ?? true,
    bargeIn: initialDuplexCfg?.bargeIn !== false,
    speechEndpointUrl: initialDuplexCfg?.speechEndpointUrl ?? "",
    hibikiMimiByoOptIn: initialDuplexCfg?.hibikiMimiByoOptIn === true,
    noisyRoomAutoFallback: initialDuplexCfg?.noisyRoomAutoFallback !== false,
    preferredTalkerMode: initialDuplexCfg?.preferredTalkerMode ?? "auto",
    getVoiceBackend: resolveDuplexVoiceBackend,
    onStopSpeaker: ctx.onStopSpeaker,
    onPcmPlayback: ctx.onDuplexPcmChunk,
  });

  const resolveCoResidentBrainParamsB = (): number | undefined => {
    const explicit = deps.getCoResidentBrainParamsB?.();
    if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) return explicit;
    const activeModel = deps.getActiveBrainModelId?.() ?? deps.config.value.brain;
    return inferModelParamsB(activeModel);
  };

  const resolveStreamingConfig = (): StreamingVoiceRuntimeConfig => {
    const flags = readVoiceRuntimeFlags(deps.config.value.voice);
    const override = deps.streamingCascadeConfig?.();
    const enabled =
      override?.enabled ??
      (flags.streamingCascade ||
        Boolean(deps.streamingAsrGate) ||
        Boolean(deps.aec3Options));
    return {
      enabled,
      inputSampleRate: override?.inputSampleRate ?? REF_SAMPLE_RATE,
      softwareAec3: override?.softwareAec3 ?? enabled,
      speculativePrefetch: override?.speculativePrefetch ?? enabled,
      moonshineStreaming: override?.moonshineStreaming ?? enabled,
      ...(override?.requestedTtsProfile ? { requestedTtsProfile: override.requestedTtsProfile } : {}),
    };
  };

  const resolveStreamingTtsTierOptions = (): StreamingTtsTierSelectionOptions => {
    const rawExpressive = deps.expressiveGpuTtsConfig?.() ?? deps.config.value.voice.expressiveGpuTts;
    const streamCfg = resolveStreamingConfig();
    const requestedProfile =
      streamCfg.requestedTtsProfile ??
      (rawExpressive?.enabled
        ? resolveStreamingTtsProfile(String(rawExpressive.engine), rawExpressive.model)
        : "kokoro-82m");
    const gov = resolveResourceGovernor();
    const rec = gov ? gov.recommendProfile() : null;
    return {
      requestedProfile,
      userOptIn: rawExpressive?.enabled === true && rawExpressive.userConsented === true,
      totalVramGb: rec ? rec.profile.nominalVramGb : 0,
      freeVramGb: rec && rec.freeVramBytes > 0 ? rec.freeVramBytes / GIB : null,
      coResidentBrainParamsB: resolveCoResidentBrainParamsB(),
      transport: rawExpressive?.mode === "lan-pinned" ? "lan-pinned" : "local",
      lanPinnedVerified:
        rawExpressive?.mode === "lan-pinned" &&
        (rawExpressive.pinnedCertSha256 ?? "").replace(/[^0-9a-fA-F]/g, "").length === 64,
      gameModeActive: ctx.isGameModeActive() || deps.isGameModeActive?.() === true,
      handsOff: deps.config.value.handsOff === true || deps.isScreenLocked?.() === true,
      offline: deps.isOffline?.() === true,
    };
  };

  const currentStreamingTtsTier = (): StreamingTtsTierSelectionResult =>
    selectStreamingTtsTier(resolveStreamingTtsTierOptions());

  const resolveTalkerEligibilityOptions = (): {
    optedIn: boolean;
    options: TalkerReasonerEligibilityOptions;
  } => {
    const flags = readVoiceRuntimeFlags(deps.config.value.voice);
    const override = deps.talkerReasonerConfig?.();
    const optedIn = override?.enabled ?? flags.talkerReasoner;
    const gov = resolveResourceGovernor();
    const rec = gov ? gov.recommendProfile() : null;
    const totalVramGb =
      typeof override?.totalVramGb === "number" && Number.isFinite(override.totalVramGb)
        ? override.totalVramGb
        : rec
          ? rec.profile.nominalVramGb
          : 0;
    return {
      optedIn,
      options: {
        userOptIn: optedIn,
        totalVramGb,
        ...(rec ? { vramTier: rec.tier } : {}),
        transport: override?.transport ?? "local",
        pinnedMtlsVerified: override?.pinnedMtlsVerified === true,
        talkerModelId: override?.talkerModelId,
        reasonerModelId:
          override?.reasonerModelId ?? deps.getActiveBrainModelId?.() ?? deps.config.value.brain,
        requestTalkerAudioTokens: override?.requestTalkerAudioTokens === true,
        handsOff: deps.config.value.handsOff === true || deps.isScreenLocked?.() === true,
      },
    };
  };

  const ensureTalkerReasoner = (): {
    orchestrator: TalkerReasonerOrchestrator | null;
    eligibility: TalkerReasonerEligibility;
    optedIn: boolean;
  } => {
    const { optedIn, options } = resolveTalkerEligibilityOptions();
    const eligibility = evaluateTalkerReasonerEligibility(options);
    if (!optedIn || !eligibility.allowed) {
      if (activeTalkerReasoner) {
        activeTalkerReasoner.setHandsOff(true);
      }
      return { orchestrator: null, eligibility, optedIn };
    }
    if (!activeTalkerReasoner) {
      const prefetchHandlers: Partial<Record<string, ProductionTalkerCustomHandler>> = {};
      if (deps.speculativePrefetchExecutors) {
        for (const [kind, fn] of Object.entries(deps.speculativePrefetchExecutors)) {
          if (typeof fn !== "function") continue;
          prefetchHandlers[kind] = async (inputRec, handlerCtx) => {
            const query =
              typeof inputRec["query"] === "string"
                ? inputRec["query"]
                : typeof inputRec["path"] === "string"
                  ? inputRec["path"]
                  : "";
            const out = await fn({
              kind: kind as SpeculativePrefetchKind,
              query,
              signal: handlerCtx.signal,
            });
            if (typeof out === "number" || typeof out === "string") return out;
            if (out && typeof out === "object" && !Array.isArray(out)) {
              return out as Record<string, unknown>;
            }
            return { items: out };
          };
        }
      }
      activeTalkerReasoner = new TalkerReasonerOrchestrator({
        eligibility: options,
        sentinelPlane: resolveResourceGovernor()?.tier1Sentinel,
        utteranceBus,
        executor:
          deps.talkerReasonerExecutor ??
          createProductionTalkerReasonerExecutor({
            getWorkspaceDir: () => deps.getWorkspaceDir?.() ?? workspaceDir(),
            now: deps.now,
            handlers: prefetchHandlers,
          }),
      });
    } else {
      activeTalkerReasoner.updateEligibility(options);
      activeTalkerReasoner.setHandsOff(options.handsOff === true);
    }
    activeTalkerReasoner.setLocked(deps.isScreenLocked?.() === true);
    return { orchestrator: activeTalkerReasoner, eligibility, optedIn };
  };

  const delegateTalkerReasonerTool = async (params: {
    toolName: string;
    input?: unknown;
    turnId?: string;
    sessionId?: string;
    audioTaint?: AudioTaintContext | null;
    stepUpApproved?: boolean;
    isPrivileged?: boolean;
  }): Promise<DelegatedToolCallOutcome> => {
    const { orchestrator, eligibility } = ensureTalkerReasoner();
    if (!orchestrator || !eligibility.allowed) {
      return {
        executed: false,
        outcome: "blocked",
        blockedBy:
          deps.config.value.handsOff === true || deps.isScreenLocked?.() === true
            ? "hands-off"
            : "ineligible",
        reason: withoutSecrets(eligibility.reason),
      };
    }
    const turnId = params.turnId?.trim() || activeTalkerTurnId || `desktop-turn-${Date.now()}`;
    const sessionId = params.sessionId?.trim() || "desktop-voice";
    const toolInput = params.input ?? {};
    if (!orchestrator.getLedger(turnId)) {
      orchestrator.beginTurn({ turnId });
    }
    const token = orchestrator.issueDelegationToken({
      turnId,
      sessionId,
      toolName: params.toolName,
      input: toolInput,
      audioTaint: params.audioTaint ?? null,
    });
    return orchestrator.executeDelegatedTool({
      turnId,
      sessionId,
      token,
      toolName: params.toolName,
      input: toolInput,
      audioTaint: params.audioTaint ?? null,
      stepUpApproved: params.stepUpApproved === true,
      isPrivileged: params.isPrivileged === true,
    });
  };

  const handleStreamingPartial = (partialEvent: MoonshineStreamingEvent): void => {
    const prefetcher = ctx.getActivePrefetcher();
    if (!prefetcher) return;
    const isBlocked = deps.config.value.handsOff === true || deps.isScreenLocked?.() === true;
    prefetcher.setHandsOff(isBlocked);
    if (isBlocked || partialEvent.isFinal) return;
    const prefix = partialEvent.stablePrefix.trim();
    if (!prefix) return;
    const kind = inferSpeculativeReadOnlyKind(prefix);
    if (!kind) return;
    prefetcher.trigger({
      kind,
      query: prefix,
      audioTaint: true,
    });
  };

  const expressiveTtsStatus = (): ExpressiveGpuTtsStatus | null => {
    const voiceBackend = ctx.getVoiceBackend();
    if (voiceBackend instanceof ExpressiveGpuTtsBackend) {
      return voiceBackend.status();
    }
    const rawCfg = deps.expressiveGpuTtsConfig?.() ?? deps.config.value.voice.expressiveGpuTts;
    if (!rawCfg) return null;
    const merged: ExpressiveGpuTtsConfig = {
      enabled: false,
      userConsented: false,
      mode: "off",
      engine: "qwen3-tts",
      endpointUrl: "",
      model: "qwen3-tts-0.6b",
      voice: "astra",
      sampleRate: 24_000,
      responseFormat: "pcm_s16le",
      pinnedCertSha256: "",
      timeoutMs: 12_000,
      minVramGb: 16,
      minFreeVramGb: 2.0,
      allowBelow16GbOverride: false,
      ...rawCfg,
    };
    const elig = evaluateExpressiveGpuEligibility({
      config: merged,
      resourceGovernor: resolveResourceGovernor() ?? undefined,
      gameModeActive: ctx.isGameModeActive() || deps.isGameModeActive?.() === true,
      offline: deps.isOffline?.() === true,
    });
    return {
      enabled: merged.enabled,
      userConsented: merged.userConsented,
      mode: merged.mode,
      engine: merged.engine,
      activeBackend: "onnx-fallback",
      endpointHost: elig.endpoint.host,
      endpointScope: elig.endpoint.scope,
      tlsPinned: elig.endpoint.pinnedSha256.length === 64,
      pinPrefix:
        elig.endpoint.pinnedSha256.length === 64 ? elig.endpoint.pinnedSha256.slice(0, 12) : null,
      vramTier: elig.vramTier,
      gpuEligible: elig.eligible,
      gameModeYielded: ctx.isGameModeActive() || deps.isGameModeActive?.() === true,
      lastFallbackReason: elig.reason,
      lastError: null,
      lastLatencyMs: null,
      updatedAtMs: nowMs(),
    };
  };

  const talkerReasonerStatus = () => {
    const { optedIn, options } = resolveTalkerEligibilityOptions();
    return {
      optedIn,
      eligibility: evaluateTalkerReasonerEligibility(options),
      lastBackchannel: lastTalkerBackchannel ? { ...lastTalkerBackchannel } : null,
      lastDelegation: lastTalkerAutoDelegation ? { ...lastTalkerAutoDelegation } : null,
      utteranceBus: utteranceBus.getTelemetry(),
    };
  };

  const disposeTalker = (): void => {
    duplexCoordinator.dispose();
    activeTalkerReasoner?.dispose();
    activeTalkerReasoner = null;
    activeTalkerTurnId = null;
  };

  return {
    resolveCoResidentBrainParamsB,
    resolveStreamingConfig,
    resolveStreamingTtsTierOptions,
    currentStreamingTtsTier,
    resolveTalkerEligibilityOptions,
    ensureTalkerReasoner,
    delegateTalkerReasonerTool,
    handleStreamingPartial,
    expressiveTtsStatus,
    talkerReasonerStatus,
    getActiveTalkerReasoner: () => activeTalkerReasoner,
    getActiveTalkerTurnId: () => activeTalkerTurnId,
    setActiveTalkerTurnId: (id) => {
      activeTalkerTurnId = id;
    },
    nextTalkerTurnSeq: () => {
      talkerTurnSeq += 1;
      return talkerTurnSeq;
    },
    setLastTalkerBackchannel: (snap) => {
      lastTalkerBackchannel = snap;
    },
    getLastTalkerAutoDelegation: () =>
      lastTalkerAutoDelegation ? { ...lastTalkerAutoDelegation } : null,
    setLastTalkerAutoDelegation: (snap) => {
      lastTalkerAutoDelegation = snap;
    },
    getLastOmniEarSnapshot: () => (lastOmniEarSnapshot ? { ...lastOmniEarSnapshot } : null),
    setLastOmniEarSnapshot: (snap) => {
      lastOmniEarSnapshot = snap;
    },
    getDuplexCoordinator: () => duplexCoordinator,
    setDuplexVoiceBackend: (backend) => {
      const ready = backend && (backend.modelsMissing?.().length ?? 0) === 0 ? backend : null;
      duplexCoordinator.setVoiceBackend(ready);
    },
    duplexVoiceStatus: () => duplexCoordinator.getStatus(),
    configureDuplexVoice: (patch) => duplexCoordinator.configure(patch),
    probeDuplexSpeechEndpoint: (endpointUrl) => duplexCoordinator.probeSpeechEndpoint(endpointUrl),
    resolveDuplexTask: (req) => duplexCoordinator.resolveTask(req),
    disposeTalker,
  };
}
