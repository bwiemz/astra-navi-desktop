import { performance } from "node:perf_hooks";
import type { BaseWindow } from "electron";
import type { DesktopApp } from "../core/apps.ts";
import type { Brain } from "../core/brain.ts";
import type { CompanionStateData } from "../core/companionState.ts";
import type { Config, ConfigStore } from "../core/config.ts";
import {
  ControlSeparationController,
  type ControlDispatchReceipt,
} from "../core/controlSeparation.ts";
import {
  warmFastVoiceEarcons,
  type FastVoiceAudioFrame,
  type FastVoiceCommandContext,
  type FastVoiceCommandResult,
  type FastVoiceLatencyTelemetry,
  type FastVoiceTimerManager,
} from "../core/fastVoiceCommands.ts";
import type { FastFollowUps } from "../core/fastFollowUps.ts";
import type { GameWatch } from "../core/gameWatch.ts";
import type {
  CoachPractice,
  GuidedCoach,
  VoiceCommandHandlers,
} from "../core/guidedCoach.ts";
import {
  HelperModelNotDownloadedError,
  isHelperModelNotDownloaded,
  type HelperModelKey,
  type MayDownloadHelper,
} from "../core/helperModels.ts";
import { LANGUAGES } from "../core/languages.ts";
import type { MissionInboxActionContext, MissionInboxStore } from "../core/missionInbox.ts";
import {
  scrubAudioBuffer,
  type AudioTaintContext,
  type OmniAudioInputPayload,
  type QuarantinedAudioTurn,
} from "../core/omniAudioInput.ts";
import type { MissionInboxActResult } from "../shared/missionInbox.ts";
import type { PracticeAction, PracticeRuns } from "../core/practiceRun.ts";
import {
  ReceiptBoundUtteranceBus,
  type UtteranceBusTelemetrySnapshot,
} from "../core/receiptUtteranceBus.ts";
import type { ResourceGovernor } from "../core/resourceGovernor.ts";
import {
  isPauseOnlySentinelAbortReason,
  isSpeechOnlySentinelAbortReason,
} from "../core/sentinelPlane.ts";
import {
  SpatialContextBinder,
  type SpatialContext,
  type SpatialCoordinates,
} from "../core/spatialBinding.ts";
import type {
  DelegatedToolCallOutcome,
  System2ToolExecutor,
  TalkerReasonerEligibility,
  TalkerReasonerOrchestrator,
} from "../core/talkerReasoner.ts";
import {
  BargeInController,
  type BargeInEvent,
  type NlmsEchoCanceller,
} from "../core/voice/aec.ts";
import {
  PolyphaseFirDecimator,
  type Aec3EchoCanceller,
  type Aec3EchoCancellerOptions,
} from "../core/voice/aec3.ts";
import type { ProsodyHints, VoiceBackend } from "../core/voice/backend.ts";
import type { CallHushingMonitor } from "../core/voice/callHushing.ts";
import { Qwen3StreamingTtsBackend } from "../core/voice/experimentalMultilingualVoice.ts";
import type { UserVocalTone } from "../core/voice/expressiveAudio.ts";
import {
  ExpressiveGpuTtsBackend,
  type StreamingTtsTierSelectionResult,
} from "../core/voice/expressiveGpuTts.ts";
import { FullVoice } from "../core/voice/fullVoice.ts";
import type {
  Listener,
  ListenerUtteranceAudioStats,
  MoonshineV2StreamingGate,
  SmartTurnV3EndpointDetector,
} from "../core/voice/listener.ts";
import { configuredVoice } from "../core/voice/daemonVoice.ts";
import { OnnxVoice } from "../core/voice/onnxVoice.ts";
import { floatToPcm16le, wavFromPcm16le } from "../core/voice/pcm16.ts";
import { ReadBackMemory } from "../core/voice/readBack.ts";
import { SelfEchoDetector } from "../core/voice/selfEcho.ts";
import { correctTranscript, type VocabularyEntry } from "../core/vocabulary.ts";
import { echoWords, SelfEcho, START_GRACE_MS } from "../core/voice/selfEchoWords.ts";
import {
  ThinkBlockStripper,
  type Speaker,
  type SpeakerAudioOnsetEvent,
} from "../core/voice/speaker.ts";
import { SentenceSplitter } from "../core/voice/speechText.ts";
import type {
  SpeculativePrefetchKind,
  SpeculativeReadOnlyExecutor,
  SpeculativeReadOnlyPrefetcher,
  StreamingVoiceCascade,
  StreamingVoiceMicStepResult,
} from "../core/voice/streamingVoiceCascade.ts";
import type { HearingTimeline } from "./hearingTimeline.ts";
import type {
  BrainEvent,
  HoldForWordsResult,
  HoldListenerState,
  Mood,
  VoiceEvent,
  VoiceHoldRelease,
  VoicePlaybackAck,
} from "../shared/ipc.ts";
import { join } from "node:path";
import { SMART_TURN_V3_PIN } from "../core/hubModelPins.ts";
import { modelsDir } from "../core/paths.ts";
import { resolveSmartTurnV3ModelPath } from "../core/voice/smartTurnOnnx.ts";
import type { ThinkerTalkerDuplexCoordinator } from "../core/voice/thinkerTalkerDuplex.ts";
import type {
  CallHushingSignal,
  CallHushingState,
  DuplexTaskResolveRequest,
  DuplexTaskResolveResult,
  DuplexVoiceConfigureRequest,
  DuplexVoiceProbeResult,
  DuplexVoiceStatusView,
  ExpressiveGpuTtsConfig,
  ExpressiveGpuTtsStatus,
  SmartTurnConfigureRequest,
  SmartTurnStatusView,
} from "../shared/nativeVoiceIpc.ts";
import { handleVoiceBrainEvent } from "./voice/brainEventSpeech.ts";
import { DesktopDuplexSpeechChannel } from "./voice/desktopDuplexBridge.ts";
import {
  buildCharacterVoicedFillerPhrases,
  computeProsodyModulation,
  extractAudioPayload,
  FILLER_ABORT_CROSSFADE_MS,
  forwardedCuePlayer,
  isLateNightHour,
  MAX_FILLER_CACHE_BYTES,
  parsePracticeWord,
  PlaybackReferenceRing,
  practiceLineSpeaker,
  REF_SAMPLE_RATE,
  toSamples,
  VOICED_FILLER_COOLDOWN_MS,
  VOICED_FILLER_GRACE_MS,
  VoiceMicroFillerCache,
  voiceSampleFor,
  wakeReplyFor,
  type ForwardedStreamEvent,
  type MicroFillerKind,
  type PracticeWord,
  type PreCachedMicroFiller,
  type VoicedFillerKind,
} from "./voice/microFillerCache.ts";
import { routeVoiceUtterance, type UtteranceRoute } from "./voice/utteranceRouter.ts";
import { buildDesktopVoiceStack } from "./voice/voiceBuilder.ts";
import { createVoiceHoldState } from "./voice/voiceHoldState.ts";
import { createVoicePracticeAndGates } from "./voice/voicePracticeAndGates.ts";
import {
  createVoiceRepairSurface,
  type DesktopVoiceRepair,
} from "./voice/voiceRepairSurface.ts";
import {
  createVoiceTalkerAndStreaming,
  readElectronCursorPosition,
  type OmniAudioEarRuntimeConfig,
  type OmniEarRoutingSnapshot,
  type StreamingVoiceRuntimeConfig,
  type TalkerAutoDelegationSnapshot,
  type TalkerBackchannelSnapshot,
  type TalkerReasonerRuntimeConfig,
} from "./voice/voiceTalkerAndStreaming.ts";

export {
  buildCharacterVoicedFillerPhrases,
  computeProsodyModulation,
  FILLER_ABORT_CROSSFADE_MS,
  forwardedCuePlayer,
  MAX_FILLER_CACHE_BYTES,
  parsePracticeWord,
  PlaybackReferenceRing,
  practiceLineSpeaker,
  toSamples,
  VOICED_FILLER_COOLDOWN_MS,
  VOICED_FILLER_GRACE_MS,
  VoiceMicroFillerCache,
  voiceSampleFor,
  wakeReplyFor,
  type DesktopVoiceRepair,
  type ForwardedStreamEvent,
  type MicroFillerKind,
  type OmniAudioEarRuntimeConfig,
  type OmniEarRoutingSnapshot,
  type PracticeWord,
  type PreCachedMicroFiller,
  type StreamingVoiceRuntimeConfig,
  type TalkerAutoDelegationSnapshot,
  type TalkerBackchannelSnapshot,
  type TalkerReasonerRuntimeConfig,
  type VoicedFillerKind,
};

/**
 * Everything about speaking and listening in the main process: the voice backends,
 * wake-word windowing, interruption (barge-in), and audio frames from the renderer.
 */

const CONVERSATION_WINDOW_MS = 25_000;
/**
 * With her name required, how long a conversation may run on follow-ups alone. Without a
 * limit, a television talking after one exchange would keep being answered for ever.
 */
const NAMELESS_FOLLOW_UPS_MS = 90_000;
const EARCON_COOLDOWN_MS = 1_600;

export interface BargeInSnapshot {
  fullText: string;
  heardText: string;
  spokenWordOffset: number;
  elapsedMs: number;
  atMs: number;
}

export interface VoiceControllerDeps {
  config: ConfigStore;
  /** What she said and when, to spot her own voice heard back; defaults to one on this clock. */
  selfEcho?: SelfEcho;
  mainWindow(): BaseWindow | null;
  brain(): Brain | null;
  /** Optional fallback when Electron is attached to a headless AstraDaemon over IPC. */
  onSpokenSend?(
    text: string,
    options: {
      spoken: true;
      dryRun?: boolean;
      sttMs?: number;
      vocalTone?: UserVocalTone;
      vocalToneConfidence?: number;
      /** His speech started while she read text aloud: the words may be that text heard back. */
      overReadOut?: true;
      /**
       * The message as it would read without the words he taught, when they changed it. Checks that
       * act without the model read this; she never does.
       */
      heardRaw?: string;
      /** Spoken at the PC, whose window draws the detail card (8B-3b). */
      showsCards?: true;
    },
  ): void;
  /** Explicit predicate indicating desktop is attached to an external AstraDaemon over IPC. */
  isAttachedToDaemon?: () => boolean;
  /** Optional preview / dry-run mode predicate resolved BEFORE any voice command acts. */
  isDryRunMode?: () => boolean;
  sendToWindow(channel: string, payload?: unknown): void;
  interruptBrain(): void;
  /**
   * He talked over her (8B-1): asks the brain to hold its work until his words are known, and
   * answers whether it did. Absent, a barge-in interrupts the brain (`interruptBrain`).
   */
  holdBrain?: () => Promise<HoldForWordsResult>;
  /** Ends the brain's hold the way his words came out. */
  releaseHold?: (how: VoiceHoldRelease) => void;
  /** What the listener is doing while the brain holds: it sets the hold's limits. */
  holdListenerState?: (state: HoldListenerState) => void;
  rebuildTrayMenu(): void;
  /** Records per-sentence TTS synthesis time for the active reply's turn trace. */
  onTtsMs?(ms: number): void;
  /** Optional point-and-talk spatial context binder (lazy Electron screen fallback when omitted). */
  spatialBinder?: SpatialContextBinder | (() => SpatialContextBinder | null);
  /** Optional cursor probe override for tests. */
  getCursorPosition?: () => Promise<SpatialCoordinates | null>;
  /** Optional guided coach for voice-controlled walkthrough commands. */
  guidedCoach?: GuidedCoach | (() => GuidedCoach | null);
  /**
   * The practice runs of her daemon in this process (phase 9 E1), read when he speaks: his practice
   * words drive them, and a safety stop ends one. Null while attached, where her daemon runs them.
   */
  practiceRuns?: () => Pick<PracticeRuns, "active" | "command" | "endAsStopped"> | null;
  /**
   * Attached: drives the practice her daemon runs (`lessons.command`), and answers whether it
   * acted and whether a practice still runs after it. Asked only while the last coach payload
   * (`notePracticePayload`) shows a practice.
   */
  commandAttachedPractice?: (
    action: PracticeAction,
    pick?: string,
  ) => Promise<{ acted: boolean; running: boolean }>;
  /** Optional custom voice command handlers merged into `dispatchVoiceCommand`. */
  voiceCommandHandlers?: Partial<VoiceCommandHandlers>;
  /** Optional durable timer manager for zero-LLM fast voice timer commands. */
  fastVoiceTimers?: FastVoiceTimerManager | (() => FastVoiceTimerManager | null);
  /**
   * The fast path's short memory of its last timer action, which reads "make that fifteen".
   * Embedded it is her daemon's own; attached it is null, and the daemon reads its own.
   */
  fastFollowUps?: FastFollowUps | (() => FastFollowUps | null);
  /**
   * Attached: a fast command was carried out here (a stop is this desktop's), so her daemon's
   * fast memory drops what it held, as it does for one carried out in her own process: "never
   * mind" ends her "which one?". Not called for a preview.
   */
  clearAttachedFollowUps?: () => void;
  /** Optional Mission Inbox store for zero-LLM fast voice status/stop/undo commands. */
  missionInbox?: MissionInboxStore | (() => MissionInboxStore | null);
  /**
   * Attached to her daemon, which keeps the Mission Inbox: asks it to stop its active task, as
   * "stop" does with `missionInbox` where she runs in this process. Its answer says what the
   * stop came to; a rejection means it is not known.
   */
  stopAttachedTask?: (actionCtx: MissionInboxActionContext) => Promise<MissionInboxActResult>;
  /** Optional GameWatch instance for fast-voice latency telemetry. */
  gameWatch?: Pick<GameWatch, "current"> | (() => Pick<GameWatch, "current"> | null);
  /** Optional build-watch supervisor for fast-voice "what are you watching?" / "stop watching". */
  buildWatch?: () => FastVoiceCommandContext["buildWatch"];
  /** Optional standing orders, which "stop watching" can also end. */
  standingOrders?: () => FastVoiceCommandContext["standingOrders"];
  /** His marks ("these two", 8A), for "mark this", "forget A" and "re-anchor A". */
  marks?: () => FastVoiceCommandContext["marks"];
  /** Optional lock-screen predicate preserving locked-screen security invariants on voice commands. */
  isScreenLocked?: () => boolean;
  /** Optional pending-approval predicate preserving approval invariants on voice commands. */
  hasPendingApproval?: () => boolean;
  /** Timing-only record of when he heard her; absent in tests and when not wired. */
  hearing?: HearingTimeline;
  /**
   * What "read me the exact …" reads: the latest reply's blocks, fed here from every reply,
   * spoken or typed. Absent, one of its own on `now`.
   */
  readBack?: ReadBackMemory;
  /** Optional overrides and observers for desktop `tryHandleFastVoiceCommand` wiring. */
  fastVoice?: {
    listApps?: () => Promise<DesktopApp[]>;
    openApp?: (id: string) => Promise<DesktopApp>;
    checkAppPermission?: FastVoiceCommandContext["checkAppPermission"];
    onAudioFrame?: (frame: FastVoiceAudioFrame) => void;
    onResult?: (result: FastVoiceCommandResult) => void;
    onTelemetry?: (telemetry: FastVoiceLatencyTelemetry) => void;
  };
  /** Optional legacy software NLMS AEC override for tests (unused on default WebRTC-APM hot path). */
  aec?: NlmsEchoCanceller;
  /** Optional BargeInController override for tests. */
  bargeInController?: BargeInController;
  /** Optional clock override for deterministic late-night prosody testing. */
  now?: () => Date;
  /** Optional minimum wake-room SNR dB override (default 6 dB). */
  minWakeSnrDb?: number;
  /** Optional voice backend factory override for deterministic unit testing. */
  createBackendOverride?: () => VoiceBackend;
  /** Optional `A-3b` OS-mic call-hushing monitor (auto-hushes proactive speech & wake interruptions). */
  callHushingMonitor?: CallHushingMonitor;
  /** Optional observer called whenever `CallHushingSignal` changes (ready for `OsContextEventBus`). */
  onCallHushingChange?: (signal: CallHushingSignal, state: CallHushingState | null) => void;
  /** Optional `V-4b` Expressive GPU TTS config getter (default-OFF, R-2 consent-gated). */
  expressiveGpuTtsConfig?: () => Partial<ExpressiveGpuTtsConfig> | undefined;
  /** Optional `ResourceGovernor` (or lazy getter) consulted for `>= 16 GB` GPU TTS & `onnxPool`. */
  resourceGovernor?: ResourceGovernor | (() => ResourceGovernor | null);
  /** Optional live free GPU VRAM probe (bytes) for local expressive GPU TTS. */
  getFreeVramBytes?: () => Promise<number | null> | number | null;
  /** Optional Game Mode predicate (forces clean fallback to CPU Kokoro-82M). */
  isGameModeActive?: () => boolean;
  /** Optional offline predicate (skips LAN expressive GPU TTS with zero network calls). */
  isOffline?: () => boolean;
  /** Optional explicit auth token for expressive GPU TTS (never surfaced in status/errors). */
  expressiveAuthToken?: string;
  /** Optional status observer for `V-4b` Expressive GPU TTS transitions. */
  onExpressiveTtsStatusChange?: (status: ExpressiveGpuTtsStatus) => void;
  /** Optional local `CompanionState` getter modulating `parseProsodyScript()` delivery. */
  companionState?: () => Pick<CompanionStateData, "mood" | "energy"> | null;
  /** Optional `SmartTurnV3EndpointDetector` override for semantic end-of-turn detection. */
  endpointDetector?: SmartTurnV3EndpointDetector;
  /** Optional `MoonshineV2StreamingGate` override for stateful sliding-window ASR. */
  streamingAsrGate?: MoonshineV2StreamingGate;
  /** Optional voiced activity/wait grace timer in ms (clamped `>= 650 ms` per Panel UX Rule). */
  voicedFillerGraceMs?: number;
  /** Optional `H1.4b` Streaming Voice Cascade runtime config override (defaults to `config.voice.streamingCascade`). */
  streamingCascadeConfig?: () => Partial<StreamingVoiceRuntimeConfig> | undefined;
  /** Optional AEC3 options applied when Streaming Voice Cascade / software AEC3 is enabled. */
  aec3Options?: Aec3EchoCancellerOptions;
  /** Optional Moonshine v2 incremental decode callback override (defaults to `listener.transcribeWindowIfLoaded`). */
  streamingDecodeWindow?: (audio16k: Float32Array) => Promise<string>;
  /** Strictly allowlisted read-only speculative prefetcher executors (`memory_recall`, `calendar_read`, etc.). */
  speculativePrefetchExecutors?: Partial<Record<SpeculativePrefetchKind, SpeculativeReadOnlyExecutor>>;
  /** Optional observer invoked whenever a live spatial context is captured on speech onset. */
  onSpatialCaptured?: (ctx: SpatialContext | null) => void;
  /** Optional active local brain parameter size in B (e.g. `4`, `9`, `27`) for VRAM co-residency checks. */
  getCoResidentBrainParamsB?: () => number | undefined;
  /** Optional active local brain model identifier (for Omni Ear / Chatterbox co-residency checks). */
  getActiveBrainModelId?: () => string | undefined;
  /** Optional `VO-8a`/`VO-8b` opt-in Omni Audio Ear runtime config override (defaults to `config.voice.omniAudioEar`). */
  omniAudioConfig?: () => Partial<OmniAudioEarRuntimeConfig> | undefined;
  /** Optional custom live Omni Audio Ear dispatch hook (defaults to `brain.send(..., { audioTaint: true, omniAudio })`). */
  onOmniAudioDispatch?: (ctx: {
    payload: OmniAudioInputPayload;
    quarantinedTurn: QuarantinedAudioTurn;
    promptText: string;
    sttMs?: number;
    vocalTone?: UserVocalTone;
    vocalToneConfidence?: number;
    /** His speech started while she read text aloud: the words may be that text heard back. */
    overReadOut?: true;
    /**
     * The message as it would read without the words he taught, when they changed it. Checks that
     * act without the model read this; she never does.
     */
    heardRaw?: string;
  }) => Promise<{ dispatchedToBrain: boolean; reason?: string }> | { dispatchedToBrain: boolean; reason?: string };
  /** Optional `H2.3a` opt-in Talker–Reasoner runtime config override (defaults to `config.voice.talkerReasoner`). */
  talkerReasonerConfig?: () => Partial<TalkerReasonerRuntimeConfig> | undefined;
  /** Optional live workspace root getter for System-2 Talker-Reasoner read-only tools. */
  getWorkspaceDir?: () => string;
  /** Optional System-2 delegated tool executor for `TalkerReasonerOrchestrator` (always gated by ToolSequenceGuard + OutcomeLedger). */
  talkerReasonerExecutor?: System2ToolExecutor;
  /** Optional observer invoked when opt-in System-1 Talker emits a ledger-verified backchannel. */
  onTalkerBackchannel?: (snapshot: TalkerBackchannelSnapshot) => void;
  /**
   * Tells her daemon his mouse and keyboard are his (true, "leave my mouse alone") or hers to use
   * again (false, "resume hands"); resolves true when her daemon now holds it so.
   */
  holdHands?: (held: boolean) => Promise<boolean> | boolean;
  /** Optional observer invoked when ordinary desktop voice automatically delegates through System-2. */
  onTalkerAutoDelegation?: (snapshot: TalkerAutoDelegationSnapshot) => void;
  /** Optional unified 3-way `ControlSeparationController` (`silence_voice` | `pointer_takeover` | `cancel_task`). */
  controlSeparation?: ControlSeparationController | (() => ControlSeparationController | null);
  /** Optional observer invoked whenever a spoken control command dispatches via `ControlSeparationController`. */
  onControlCommandReceipt?: (receipt: ControlDispatchReceipt) => void;
  /** Optional shared `ReceiptBoundUtteranceBus` gating every spoken output & barge-in (auto-created if omitted). */
  utteranceBus?: ReceiptBoundUtteranceBus;
  /**
   * A voice or listening error that may mean the part is broken: a hint for her self-repair. It
   * carries the kind only, never the error's words; an error that is not breakage sends none.
   */
  onRepairHint?(kind: "voice-error" | "hearing-error"): void;
}

export interface VoiceController {
  setListening(on: boolean): void;
  setMuted(state: { mic?: boolean; voice?: boolean }): void;
  muteState(): { mic: boolean; voice: boolean };
  /** Applies an OS-mic `CallHushingSignal` (e.g. from `NativeSubstrateSupervisor` or `CallHushingMonitor`). */
  setCallHushing(signal: CallHushingSignal): void;
  /** Attaches (or detaches) a live `CallHushingMonitor` once `AstraDaemon` has started. */
  attachCallHushingMonitor(monitor: CallHushingMonitor | null): void;
  /** True while another OS app holds an active mic capture stream (Discord, Zoom, Meet, Teams, etc.). */
  isCallHushed(): boolean;
  /** Latest `CallHushingSignal` snapshot. */
  callHushingSignal(): CallHushingSignal;
  /** Latest full `CallHushingState` when backed by a `CallHushingMonitor`, else `null`. */
  callHushingState(): CallHushingState | null;
  /** Explicitly marks user push-to-talk / click-to-talk active so manual speech still works during calls. */
  setExplicitPushToTalk(active: boolean): void;
  /** Live `V-4b` Expressive GPU TTS status when `ExpressiveGpuTtsBackend` is active, else `null`. */
  expressiveTtsStatus(): ExpressiveGpuTtsStatus | null;
  stopSpeaking(options?: {
    preserveActiveTurn?: boolean;
    bargeInReason?: string;
    suppressBargeIn?: boolean;
  }): void;
  /** Shared `ReceiptBoundUtteranceBus` gating all spoken output and reflexive barge-in. */
  getUtteranceBus(): ReceiptBoundUtteranceBus;
  /** Alias for `getUtteranceBus()`. */
  utteranceBus(): ReceiptBoundUtteranceBus;
  /** Live `ReceiptBoundUtteranceBus` telemetry (`submissions`, `emissions`, `blockedUnreceipted`, `bargeIns`, `latencyMs`). */
  getUtteranceBusTelemetry(): UtteranceBusTelemetrySnapshot;
  /**
   * Speaks a practice's fixed line, made by code, never the brain. A line naming a file found in
   * his folder (`outsideText`) is marked as outside text; muted, locked, or set never to speak,
   * she says nothing.
   */
  sayPracticeLine(text: string, outsideText?: boolean): void;
  /**
   * Attached: the practice in the latest coach payload from her daemon, or null when none runs. It
   * tells the voice whether his practice words go to her daemon, and which question is asked.
   */
  notePracticePayload(practice: CoachPractice | null): void;
  /** Active unified `ControlSeparationController` routing `silence_voice` / `pointer_takeover` / `cancel_task`. */
  controlSeparation(): ControlSeparationController | null;
  /** Most recent control-separation dispatch receipt emitted from spoken routing, if any. */
  lastControlReceipt(): ControlDispatchReceipt | null;
  sendVoice(event: VoiceEvent): void;
  createVoice(): Promise<void>;
  chooseVoice(engine: "full" | "light", design: string): void;
  feedAudio(payload: unknown): void;
  setSpeakerPlaying(speaking: boolean): void;
  /** Locks `BargeInController` and `Speaker` playback timelines to renderer `source.start()` ACKs. */
  ackPlaybackStart(ack: VoicePlaybackAck): void;
  /** Her audio went silent at `at` (epoch ms); pairs with a barge-in in the hearing record. */
  playbackStopped(at: number): void;
  /** Says her line about his marks ("these two", 8A) as a read-out (G26): heard over, it is not his. */
  sayReadOut(line: string): void;
  /** Plays a pre-cached `<50ms` soft harmonic earcon from RAM (`V-4a`). */
  playMicroFiller(kind: MicroFillerKind): boolean;
  /** Plays a character-matched voiced micro-filler variant subject to `>= 15 s` cooldown (`VO-2`). */
  playVoicedFiller(kind: VoicedFillerKind): boolean;
  onBrainEvent(event: BrainEvent): void;
  nameRequired(): boolean;
  listening(): boolean;
  audioBlocks(): number;
  speaker(): Speaker | null;
  listener(): Listener | null;
  voiceBackend(): VoiceBackend | null;
  endpointDetector(): SmartTurnV3EndpointDetector | null;
  /** Live Phase v7.0 Smart Turn v3 ONNX endpointing status and latency telemetry. */
  smartTurnStatus(): SmartTurnStatusView;
  /** Applies Smart Turn v3 threshold / hesitation-nod settings live to active detectors. */
  configureSmartTurn(patch: SmartTurnConfigureRequest): SmartTurnStatusView;
  /** Live Phase v8.1 Policy-Split Thinker-Talker Full-Duplex coordinator & controls. */
  duplexVoiceCoordinator(): ThinkerTalkerDuplexCoordinator;
  duplexVoiceStatus(): DuplexVoiceStatusView;
  desktopDuplexChannel(): DesktopDuplexSpeechChannel;
  configureDuplexVoice(patch: DuplexVoiceConfigureRequest): DuplexVoiceStatusView;
  probeDuplexSpeechEndpoint(endpointUrl?: string): Promise<DuplexVoiceProbeResult>;
  resolveDuplexTask(req: DuplexTaskResolveRequest): DuplexTaskResolveResult;
  streamingAsrGate(): MoonshineV2StreamingGate | null;
  /** Active `Aec3EchoCanceller` when Streaming Voice Cascade / software AEC3 is enabled, else `null`. */
  aec3(): Aec3EchoCanceller | null;
  /** Active `SpeculativeReadOnlyPrefetcher` when Streaming Voice Cascade is enabled, else `null`. */
  speculativePrefetcher(): SpeculativeReadOnlyPrefetcher | null;
  /** Active `StreamingVoiceCascade` instance when Streaming Voice Cascade is enabled, else `null`. */
  streamingCascade(): StreamingVoiceCascade | null;
  /** Evaluates the active streaming TTS tier (`kokoro-82m` CPU default, `qwen3-tts-0.6b`, or opt-in `chatterbox-turbo`). */
  streamingTtsTier(): StreamingTtsTierSelectionResult;
  /** Active opt-in `TalkerReasonerOrchestrator` (null when not opted in or ineligible). */
  talkerReasoner(): TalkerReasonerOrchestrator | null;
  /** Acoustic & lexical self-echo detector guarding barge-in against Astra's own TTS playback. */
  selfEchoDetector(): SelfEchoDetector;
  /**
   * Makes a clip of her saying `voiceText` for Settings to play ("Listen"), as a WAV data address,
   * and notes `shown` and `voiceText` as her own line for the clip's length. Null when no voice
   * is loaded or it cannot speak her language. While the clip plays (and the echo tail after it),
   * an utterance that is wholly `shown`, `voiceText` or one of `heardAs` is her echo, at any length.
   */
  sayWord(shown: string, voiceText: string, heardAs?: readonly string[]): Promise<string | null>;
  /**
   * AbortSignal for the currently active spoken reply turn: aborted on a barge-in the brain can't
   * hold, or when a held pause becomes a real stop.
   */
  activeReplySignal(): AbortSignal | null;
  /** Executes a delegated System-2 tool call through the active desktop Talker-Reasoner orchestrator. */
  delegateTalkerReasonerTool(params: {
    toolName: string;
    input?: unknown;
    turnId?: string;
    sessionId?: string;
    audioTaint?: AudioTaintContext | null;
    stepUpApproved?: boolean;
    isPrivileged?: boolean;
  }): Promise<DelegatedToolCallOutcome>;
  /** Latest automatic desktop Talker–Reasoner delegation outcome & verified reply, if any. */
  lastTalkerDelegation(): TalkerAutoDelegationSnapshot | null;
  /** Latest opt-in Talker–Reasoner eligibility & status snapshot. */
  talkerReasonerStatus(): {
    optedIn: boolean;
    eligibility: TalkerReasonerEligibility;
    lastBackchannel: TalkerBackchannelSnapshot | null;
    lastDelegation: TalkerAutoDelegationSnapshot | null;
    utteranceBus: UtteranceBusTelemetrySnapshot;
  };
  /** Latest opt-in Omni Audio Ear live routing snapshot (secret-scrubbed, zero raw PCM). */
  lastOmniEarStatus(): OmniEarRoutingSnapshot | null;
  /**
   * Processes one live streaming microphone frame directly through the integrated
   * `StreamingVoiceCascade` (`PolyphaseFirDecimator` -> `Aec3EchoCanceller` ->
   * `MoonshineV2StreamingGate` -> `SmartTurnV3EndpointDetector` -> `SpeculativeReadOnlyPrefetcher`),
   * forwarding any committed utterance through `handleUtterance` (including Omni Ear & Talker–Reasoner).
   */
  processStreamingMicFrame(
    samples: Float32Array,
    options?: {
      sampleRate?: number;
      vadProbability?: number;
      prefetchKindHint?: SpeculativePrefetchKind;
    },
  ): Promise<StreamingVoiceMicStepResult | null>;
  fillerCache(): VoiceMicroFillerCache;
  designedVoices(): string[];
  fullVoiceReady(): boolean;
  lastBargeIn(): BargeInSnapshot | null;
  captureSpatialForTurn(): Promise<SpatialContext | null>;
  beginShutdown(): void;
  releaseIdleMemory(): Promise<void>;
  yieldForGame(game: string): Promise<void>;
  resumeAfterGame(): Promise<void>;
  dispose(): Promise<void>;
  /** What her self-repair uses to look at, test and rebuild this voice and listener. */
  readonly repair: DesktopVoiceRepair;
}

/**
 * The voice her built-in (Kokoro) engine speaks in. `voice.design` names a reference clip of
 * the designed voice ("perky" by default), which the built-in engine does not have: handed
 * that name it refuses every sentence. So the design counts only when it is also one of the
 * built-in voices ("bright" is); otherwise `voice.name`, and failing that the default voice.
 */
export function builtInVoiceFor(voice: Config["voice"]): string {
  return configuredVoice(voice) ?? "af_heart";
}

export function createVoiceController(deps: VoiceControllerDeps): VoiceController {
  let speaker: Speaker | null = null;
  let listener: Listener | null = null;
  let voiceBackend: VoiceBackend | null = null;
  let activeEndpointDetector: SmartTurnV3EndpointDetector | null = null;
  let activeStreamingAsrGate: MoonshineV2StreamingGate | null = null;
  let activeDecimator: PolyphaseFirDecimator | null = null;
  let activeAec3: Aec3EchoCanceller | null = null;
  let activeAec3RefRing: PlaybackReferenceRing | null = null;
  let activePrefetcher: SpeculativeReadOnlyPrefetcher | null = null;
  let activeStreamingCascade: StreamingVoiceCascade | null = null;
  let fallbackControlSeparation: ControlSeparationController | null = null;
  let lastControlReceiptState: ControlDispatchReceipt | null = null;
  const selfEchoDetector = new SelfEchoDetector({ nowMs: () => deps.now?.().getTime() ?? Date.now() });
  let activeReplyAbort: AbortController | null = null;
  let designedVoices: string[] = [];
  let fullVoiceReady = false;
  let rebuildingVoice = false;
  let listening = false;
  let micMuted = false;
  let voiceMuted = false;
  let listeningBeforeMicMute = false;
  let speakThisReply = false;
  let trackTts = false;
  let speakerPlaying = false;
  let conversationOpenUntil = 0;
  let lastNamedAt = 0;
  let replyWasInitiated = false;
  let debugAudioBlocks = 0;
  let lastBargeInSnapshot: BargeInSnapshot | null = null;
  let interruptedForCurrentSpeech = false;
  /** How often this reply's paused speech picked up again after a sound with no words. */
  let noWordResumes = 0;
  /** His words being routed: they settle the hold themselves, so no sound without words does. */
  let routingUtterances = 0;
  let pendingSpatialContext: SpatialContext | null = null;
  let pendingSpatialPromise: Promise<SpatialContext | null> | null = null;
  let spatialCaptureGen = 0;
  let currentMood: Mood = "neutral";
  let lastUserVocalTone: UserVocalTone = "neutral";
  let lastEarconAtMs = 0;
  let lastVoicedFillerAtMs = Number.NEGATIVE_INFINITY;
  let activeFillerEndMs = 0;
  let hasEmittedAudioForTurn = false;
  /** Whether this reply's long read has had its one soft earcon. */
  let waitingEarconPlayed = false;
  let voicedFillerTimer: ReturnType<typeof setTimeout> | null = null;
  let explicitPushToTalk = false;
  let gameModeActive = false;
  /** Listening stopped because it broke, not because he turned it off: a repair turns it back on. */
  let resumeListening = false;
  /** Bumped by each listening or mic choice of his, so a repair can tell one came. */
  let listenChoices = 0;
  /** Listening paused while the voice is rebuilt, to come back after: still his listening. */
  let pausedForRebuild = false;
  let voiceChangeGen = 0;
  let rebuildGen = 0;
  let pendingListenAfterRebuild = false;
  /** A reply is being written (from "thinking" to the next status): gaps in it are not silence. */
  let replyOpen = false;
  const voicedGraceMs = Math.max(
    VOICED_FILLER_GRACE_MS,
    Math.round(deps.voicedFillerGraceMs ?? VOICED_FILLER_GRACE_MS),
  );
  const pendingPermissionIds = new Set<string>();
  const MAX_TONE_PCM_SAMPLES = 16_000 * 5;
  let utterancePcmChunks: Float32Array[] = [];
  let utterancePcmSamples = 0;
  let pendingVadTrimmedAudio: Float32Array | null = null;
  let activeCallHushingMonitor: CallHushingMonitor | null = deps.callHushingMonitor ?? null;
  let callHushingSignalState: CallHushingSignal = activeCallHushingMonitor
    ? activeCallHushingMonitor.getSignal()
    : { active: false, source: "none", streamCount: 0, detectedAtMs: Date.now() };
  // Default hot path uses clock-locked single-AudioContext WebRTC APM (zero JS NLMS overhead).
  // Legacy software NLMS + PlaybackReferenceRing activate ONLY when explicitly injected via `deps.aec`.
  const legacyAec = deps.aec;
  const legacyRefRing = legacyAec ? new PlaybackReferenceRing() : null;
  const bargeIn = deps.bargeInController ?? new BargeInController();
  const fillerCache = new VoiceMicroFillerCache({
    language: deps.config.value.language,
    userAddress: deps.config.value.character?.userAddress,
    displayName: deps.config.value.character?.displayName,
  });
  warmFastVoiceEarcons();
  const nowDate = deps.now ?? (() => new Date());
  const nowMs = (): number => nowDate().getTime();
  const busNowMs = (): number => (deps.now ? deps.now().getTime() : performance.now());
  const readBack = deps.readBack ?? new ReadBackMemory({ now: nowMs });
  const selfEcho = deps.selfEcho ?? new SelfEcho({ now: nowMs });
  // Read at each utterance, so a word he just taught applies to the next one.
  const vocabularyNow = (): readonly VocabularyEntry[] => deps.config.value.voice.vocabulary;
  const languageNow = (): string => deps.config.value.language;
  /** His words as the words he taught would write them, when that differs: for echo checks only. */
  const correctedEchoCopy = (text: string): string | null => {
    const fixed = correctTranscript(text, vocabularyNow(), languageNow());
    return fixed.changed ? fixed.text : null;
  };
  const resolveResourceGovernor = (): ResourceGovernor | null =>
    (typeof deps.resourceGovernor === "function"
      ? deps.resourceGovernor()
      : deps.resourceGovernor) ?? null;
  const ownsUtteranceBus = !deps.utteranceBus;
  const utteranceBus =
    deps.utteranceBus ??
    new ReceiptBoundUtteranceBus({
      sentinelPlane: resolveResourceGovernor()?.tier1Sentinel,
      unreceiptedPolicy: "block",
      nowMs: busNowMs,
    });
  const createBusSentenceSplitter = (): SentenceSplitter =>
    new SentenceSplitter({ firstClauseFlush: false, preserveProsodyTags: true });
  const busThinkStripper = new ThinkBlockStripper();
  let busSentenceSplitter = createBusSentenceSplitter();
  let activeVoiceBusTurnId: string | null = null;
  let inBusBargeIn = false;
  let voiceBusTurnSeq = 0;
  let lastSpeechInputEndedAtMs: number | null = null;
  let activeTurnSpeechInputEndedAtMs: number | null = null;
  /** Turns whose verified text was handed to TTS and are awaiting first audible PCM playback onset. */
  const pendingAudioTurnIds = new Set<string>();

  const trackPendingAudioTurn = (turnId: string): void => {
    pendingAudioTurnIds.add(turnId);
    while (pendingAudioTurnIds.size > 32) {
      const oldest = pendingAudioTurnIds.values().next().value;
      if (!oldest) break;
      pendingAudioTurnIds.delete(oldest);
    }
  };

  const latestPendingAudioTurnId = (): string | null => {
    let latest: string | null = null;
    for (const id of pendingAudioTurnIds) latest = id;
    return latest;
  };

  const recordSpeakerAudioOnset = (event: SpeakerAudioOnsetEvent): void => {
    if (voiceMuted || !event.turnId) return;
    pendingAudioTurnIds.delete(event.turnId);
    utteranceBus.recordFirstAudioOut(event.turnId, event.audioOutAtMs, {
      chunkId: event.chunkId,
      sampleRate: event.sampleRate,
      sampleCount: event.sampleCount,
      leadingSilenceMs: event.leadingSilenceMs,
      hasAudibleAudio: true,
      source: event.source,
    });
  };

  const nextVoiceBusTurnId = (): string => `voice-bus-turn-${++voiceBusTurnSeq}`;

  const ensureActiveVoiceBusTurn = (): string => {
    if (activeVoiceBusTurnId) return activeVoiceBusTurnId;
    const talkerTurnId = talkerStreaming.getActiveTalkerTurnId();
    if (talkerTurnId) {
      activeVoiceBusTurnId = talkerTurnId;
      return activeVoiceBusTurnId;
    }
    const turnId = nextVoiceBusTurnId();
    activeVoiceBusTurnId = turnId;
    utteranceBus.beginTurn(turnId);
    return turnId;
  };

  let duplexExplicitlyConfigured = deps.config.value.voice.duplexVoice?.enabled !== false;
  let inDuplexStop = false;

  const emitGatedReplySentence = (sentence: string): void => {
    const clean = sentence.trim();
    if (!clean || !speakThisReply || !speaker || voiceMuted) return;
    const turnId = ensureActiveVoiceBusTurn();
    const speechEndedAt = activeTurnSpeechInputEndedAtMs ?? busNowMs();
    const decision = utteranceBus.emitChunk({
      turnId,
      text: clean,
      speechInputEndedAtMs: speechEndedAt,
      textDispatchedAtMs: busNowMs(),
    });
    if (decision.emitted && decision.text) {
      trackPendingAudioTurn(turnId);
      speaker.setActiveTurnId(turnId);
      speaker.push(`${decision.text}\n`, { turnId });
    }
  };

  const flushBusPendingReplyText = (): void => {
    const tail = busThinkStripper.flush();
    if (tail) {
      speaker?.noteReplyText(tail);
      if (desktopDuplexChannel.hasActiveVerifiedIncrementalStream()) {
        desktopDuplexChannel.pushVerifiedIncrementalDelta(tail);
      } else {
        for (const sentence of busSentenceSplitter.push(tail)) {
          emitGatedReplySentence(sentence);
        }
      }
    }
    if (desktopDuplexChannel.hasActiveVerifiedIncrementalStream()) {
      void desktopDuplexChannel.flushVerifiedIncrementalStream();
    }
    for (const sentence of busSentenceSplitter.flush()) {
      emitGatedReplySentence(sentence);
    }
    busSentenceSplitter = createBusSentenceSplitter();
  };

  const resetBusTextBuffers = (): void => {
    busThinkStripper.reset();
    busSentenceSplitter = createBusSentenceSplitter();
    void desktopDuplexChannel.endLiveTokenStream();
  };
  const talkerStreaming = createVoiceTalkerAndStreaming({
    deps,
    utteranceBus,
    nowMs,
    resolveResourceGovernor,
    getVoiceBackend: () => voiceBackend,
    onStopSpeaker: (reason) => {
      if (inDuplexStop || reason === "dispose") return;
      inDuplexStop = true;
      try {
        stopSpeaking({ preserveActiveTurn: false, bargeInReason: reason });
      } finally {
        inDuplexStop = false;
      }
    },
    onDuplexPcmChunk: (chunk) => {
      if (voiceMuted) return;
      repairSurface.noteVoiceOk();
      cancelVoicedActivityFiller();
      hasEmittedAudioForTurn = true;
      selfEchoDetector.pushPlaybackReference(chunk.samples, chunk.sampleRate);
      legacyRefRing?.push(chunk.samples, chunk.sampleRate);
      activeAec3RefRing?.push(chunk.samples, chunk.sampleRate);
      activeStreamingCascade?.pushPlaybackReference(chunk.samples, chunk.sampleRate, {
        skipSelfEcho: true,
      });
      if (chunk.firstAudibleInChunk) {
        recordSpeakerAudioOnset({
          turnId:
            desktopDuplexChannel.activeTurnId() ??
            latestPendingAudioTurnId() ??
            activeVoiceBusTurnId ??
            chunk.turnId,
          replyId: null,
          chunkId: chunk.chunkIndex,
          audioOutAtMs: busNowMs(),
          sampleRate: chunk.sampleRate,
          sampleCount: chunk.samples.length,
          firstAudibleSampleIndex: chunk.audibleSampleIndex,
          leadingSilenceMs:
            chunk.audibleSampleIndex > 0 && chunk.sampleRate > 0
              ? Number(((chunk.audibleSampleIndex / chunk.sampleRate) * 1000).toFixed(2))
              : 0,
          text: "",
          source: "first_audio_frame",
        });
      }
      sendVoice({
        type: "audio",
        samples: chunk.samples,
        sampleRate: chunk.sampleRate,
        streaming: true,
      });
    },
    getActivePrefetcher: () => activePrefetcher,
    isGameModeActive: () => gameModeActive,
  });
  const desktopDuplexChannel = new DesktopDuplexSpeechChannel({
    getCoordinator: talkerStreaming.getDuplexCoordinator,
    isDuplexEnabled: () =>
      duplexExplicitlyConfigured || deps.config.value.voice.duplexVoice?.enabled !== false,
    getActiveTurnId: () => activeVoiceBusTurnId ?? latestPendingAudioTurnId(),
    isSpeakerQuiet: () => !speaker || speaker.quiet,
  });
  const currentProsody = (): ProsodyHints => ({
    ...computeProsodyModulation(currentMood, { lateNight: isLateNightHour(nowDate()) }),
    mood: currentMood,
    ...(lastUserVocalTone !== "neutral" ? { userVocalTone: lastUserVocalTone } : {}),
  });
  const fallbackSpatialBinder = new SpatialContextBinder({
    getCursorPosition: deps.getCursorPosition ?? readElectronCursorPosition,
  });
  const resolveSpatialBinder = (): SpatialContextBinder =>
    (typeof deps.spatialBinder === "function" ? deps.spatialBinder() : deps.spatialBinder) ??
    fallbackSpatialBinder;
  const resolveGuidedCoach = (): GuidedCoach | undefined =>
    (typeof deps.guidedCoach === "function" ? deps.guidedCoach() : deps.guidedCoach) ?? undefined;
  const resolveFastVoiceTimers = (): FastVoiceTimerManager | null =>
    (typeof deps.fastVoiceTimers === "function"
      ? deps.fastVoiceTimers()
      : deps.fastVoiceTimers) ?? null;
  const resolveFastFollowUps = (): FastFollowUps | null =>
    (typeof deps.fastFollowUps === "function" ? deps.fastFollowUps() : deps.fastFollowUps) ?? null;
  const resolveMissionInbox = (): MissionInboxStore | null =>
    (typeof deps.missionInbox === "function" ? deps.missionInbox() : deps.missionInbox) ?? null;
  const resolveGameWatch = (): Pick<GameWatch, "current"> | null =>
    (typeof deps.gameWatch === "function" ? deps.gameWatch() : deps.gameWatch) ?? null;
  const practiceGates = createVoicePracticeAndGates({
    deps,
    nowMs,
    resolveFastVoiceTimers,
    resolveFastFollowUps,
  });
  const holdState = createVoiceHoldState({
    deps,
    getSpeaker: () => speaker,
    getRoutingUtterances: () => routingUtterances,
    stopSpeaking,
  });
  const resolveControlSeparation = (): ControlSeparationController => {
    const provided =
      typeof deps.controlSeparation === "function"
        ? deps.controlSeparation()
        : deps.controlSeparation;
    if (provided) return provided;
    fallbackControlSeparation ??= new ControlSeparationController({
      stopTtsAudio: () => {
        stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
      },
      isHandsOff: () => deps.config.value.handsOff === true,
      isProtectedGameActive: () => gameModeActive || deps.isGameModeActive?.() === true,
    });
    return fallbackControlSeparation;
  };
  /** Rebuilds of the voice wait their turn here, so two never overlap and leave a server behind. */
  let voiceRebuild: Promise<void> = Promise.resolve();

  function sendVoice(event: VoiceEvent): void {
    // Every state says whether speech heard now is for her, so she looks at him only then.
    const out: VoiceEvent =
      event.type === "state" ? { ...event, forHer: !nameRequired() || conversationOpen() } : event;
    if (process.env["AI_CHAN_DEBUG"] && out.type !== "audio") {
      console.log("[voice]", JSON.stringify(out));
    }
    deps.sendToWindow("voice:event", out);
  }

  /**
   * Whether a speech or voice model may be fetched from Hugging Face: the user's own yes for
   * that one (Settings, the setup wizard or the CLI). Switching listening or her voice on is
   * not that yes; a model already on disk is used without asking.
   */
  const mayDownloadHelper: MayDownloadHelper = (key) =>
    deps.config.value.helperModels?.[key] === true;
  /** The voice models she has already said she is missing, so each reply does not say it again. */
  let toldVoiceModelsMissing = "";

  /** Says once (until the voice or the answer changes) that her voice needs a download. */
  function tellVoiceNeedsDownload(keys: readonly HelperModelKey[]): void {
    const which = [...keys].sort().join(" ");
    if (which === toldVoiceModelsMissing) return;
    toldVoiceModelsMissing = which;
    sendVoice({
      type: "error",
      message: `Her replies are text only for now. ${new HelperModelNotDownloadedError("Speaking aloud", keys).message}`,
    });
  }

  /** Whether speech has to start with her name to count as meant for her. */
  function nameRequired(): boolean {
    return deps.config.value.voice.needsName || deps.config.value.voice.alwaysListening;
  }

  /** True while speech that does not start with her name still counts as said to her. */
  function conversationOpen(): boolean {
    const now = Date.now();
    if (now > conversationOpenUntil) return false;
    return !nameRequired() || now - lastNamedAt < NAMELESS_FOLLOW_UPS_MS;
  }

  function cancelVoicedActivityFiller(): void {
    if (voicedFillerTimer !== null) {
      clearTimeout(voicedFillerTimer);
      voicedFillerTimer = null;
    }
  }

  function scheduleVoicedActivityFiller(): void {
    if (voicedFillerTimer !== null) return;
    if (!speakThisReply || voiceMuted || hasEmittedAudioForTurn) return;
    if (deps.config.value.voice.speak === "never" || deps.config.value.doNotDisturb) return;
    if (callHushingSignalState.active && !explicitPushToTalk) return;
    voicedFillerTimer = setTimeout(() => {
      voicedFillerTimer = null;
      if (!speakThisReply || voiceMuted || hasEmittedAudioForTurn) return;
      if (speakerPlaying || (speaker && !speaker.quiet)) return;
      playVoicedFiller("activity-voiced");
    }, voicedGraceMs);
    if (typeof voicedFillerTimer === "object" && "unref" in voicedFillerTimer) {
      voicedFillerTimer.unref();
    }
  }

  /** Her audio stops now; what she had still to say is not touched (paused or not). */
  function silenceNow(): void {
    cancelVoicedActivityFiller();
    activeFillerEndMs = 0;
    bargeIn.endSpeaking();
    selfEchoDetector.clearAudioRef();
    // What the window had still to play is not heard: a lexical echo can only start before this.
    selfEchoDetector.notePlaybackStopped(nowMs());
    legacyAec?.reset();
    legacyRefRing?.clear();
    activeAec3?.reset();
    activeAec3RefRing?.clear();
    // A real stop: what had not played yet never will.
    selfEcho.cut();
    sendVoice({ type: "stop" });
  }

  function stopSpeaking(options: {
    preserveActiveTurn?: boolean;
    bargeInReason?: string;
    suppressBargeIn?: boolean;
  } = {}): void {
    if (inBusBargeIn) {
      return;
    }
    const activeSentinelAbortReason = utteranceBus.sentinel.getActiveAbortReason();
    const isSpeechOnlySentinelAbort =
      activeSentinelAbortReason !== null &&
      (isSpeechOnlySentinelAbortReason(activeSentinelAbortReason) ||
        isPauseOnlySentinelAbortReason(activeSentinelAbortReason));
    const preserveActiveTurn = options.preserveActiveTurn === true || isSpeechOnlySentinelAbort;
    const suppressBargeIn = options.suppressBargeIn === true || activeSentinelAbortReason !== null;
    const activeTalkerTurnId = talkerStreaming.getActiveTalkerTurnId();
    const activeTalkerReasoner = talkerStreaming.getActiveTalkerReasoner();
    const wasSpeakingOrActiveTurn =
      speakerPlaying ||
      bargeIn.speaking ||
      (speakThisReply && speaker !== null && !speaker.quiet) ||
      activeFillerEndMs > nowMs() ||
      activeVoiceBusTurnId !== null ||
      activeTalkerTurnId !== null ||
      pendingAudioTurnIds.size > 0;
    holdState.cancelCalledTimer();
    resetBusTextBuffers();
    // Also for the rest of this reply: text still arriving after a stop must stay unspoken.
    speakThisReply = false;
    trackTts = false;
    speakerPlaying = false;
    listener?.setGuarded(false);
    // Paused speech goes too; a reply left with words unsaid is reported as not read aloud.
    speaker?.discardRest();
    if (!inDuplexStop) {
      inDuplexStop = true;
      try {
        desktopDuplexChannel.interrupt(
          options.bargeInReason ?? "stop_speaking",
          preserveActiveTurn ? "keep_reflex" : "cancel",
          { skipTaskResolve: suppressBargeIn },
        );
      } finally {
        inDuplexStop = false;
      }
    }
    let busBargedIn = false;
    if (!preserveActiveTurn) {
      if (activeReplyAbort && !activeReplyAbort.signal.aborted) {
        activeReplyAbort.abort();
      }
      activeReplyAbort = null;
      activePrefetcher?.abortAll();
      activeStreamingCascade?.cancelActiveReply();
      if (activeTalkerTurnId && activeTalkerReasoner) {
        const talkerTurnId = activeTalkerTurnId;
        const talkerReasoner = activeTalkerReasoner;
        if (activeVoiceBusTurnId === talkerTurnId) {
          activeVoiceBusTurnId = null;
          activeTurnSpeechInputEndedAtMs = null;
        }
        talkerStreaming.setActiveTalkerTurnId(null);
        if (!suppressBargeIn) {
          inBusBargeIn = true;
          try {
            talkerReasoner.bargeIn(
              talkerTurnId,
              options.bargeInReason ?? "user_barge_in",
            );
            busBargedIn = true;
          } finally {
            inBusBargeIn = false;
          }
        } else {
          talkerReasoner.completeTurn(talkerTurnId);
        }
      }
    }
    if (
      !busBargedIn &&
      !suppressBargeIn &&
      (options.bargeInReason !== undefined || (!preserveActiveTurn && wasSpeakingOrActiveTurn))
    ) {
      const targetTurnId =
        activeVoiceBusTurnId ??
        talkerStreaming.getActiveTalkerTurnId() ??
        latestPendingAudioTurnId() ??
        undefined;
      if (!preserveActiveTurn) {
        activeVoiceBusTurnId = null;
        activeTurnSpeechInputEndedAtMs = null;
        pendingAudioTurnIds.clear();
      }
      inBusBargeIn = true;
      try {
        utteranceBus.triggerBargeIn(targetTurnId, options.bargeInReason ?? "user_barge_in");
      } finally {
        inBusBargeIn = false;
      }
    } else if (!preserveActiveTurn && activeVoiceBusTurnId) {
      const turnToFinalize = activeVoiceBusTurnId;
      activeVoiceBusTurnId = null;
      activeTurnSpeechInputEndedAtMs = null;
      pendingAudioTurnIds.delete(turnToFinalize);
      utteranceBus.finalizeTurn(turnToFinalize);
    } else if (!preserveActiveTurn) {
      pendingAudioTurnIds.clear();
    }
    silenceNow();
  }

  /** Paused speech picks up again from the sentence after the one he cut into. */
  function resumeSpeaking(): void {
    holdState.cancelCalledTimer();
    if (!speaker?.paused) return;
    // Talking over her again interrupts her again.
    interruptedForCurrentSpeech = false;
    speaker.resume();
  }

  /** Words that were not for her: paused speech picks up again, and what he heard is spent. */
  function notForHer(): UtteranceRoute {
    clearUtterancePcm();
    holdState.release("not-for-her");
    if (speaker?.paused) {
      lastBargeInSnapshot = null;
      resumeSpeaking();
    }
    return "not-for-her";
  }

  function applyCallHushing(signal: CallHushingSignal, state: CallHushingState | null): void {
    const wasActive = callHushingSignalState.active;
    callHushingSignalState = { ...signal };
    if (signal.active && !wasActive) {
      // Immediately hush ongoing proactive or wake-triggered speech when an external call starts.
      if (replyWasInitiated || (nameRequired() && !explicitPushToTalk && speakerPlaying)) {
        stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
      }
    }
    deps.onCallHushingChange?.({ ...signal }, state);
  }

  let unsubscribeCallHushing: (() => void) | null = activeCallHushingMonitor
    ? activeCallHushingMonitor.onSignal((signal, state) => applyCallHushing(signal, state))
    : null;

  function attachCallHushingMonitor(monitor: CallHushingMonitor | null): void {
    unsubscribeCallHushing?.();
    unsubscribeCallHushing = null;
    activeCallHushingMonitor = monitor;
    if (monitor) {
      applyCallHushing(monitor.getSignal(), monitor.getState());
      unsubscribeCallHushing = monitor.onSignal((signal, state) => applyCallHushing(signal, state));
    }
  }

  function setCallHushing(signal: CallHushingSignal): void {
    applyCallHushing(signal, activeCallHushingMonitor?.getState() ?? null);
  }

  function clearUtterancePcm(): void {
    for (const chunk of utterancePcmChunks) scrubAudioBuffer(chunk);
    utterancePcmChunks = [];
    utterancePcmSamples = 0;
    if (pendingVadTrimmedAudio) {
      scrubAudioBuffer(pendingVadTrimmedAudio);
      pendingVadTrimmedAudio = null;
    }
  }

  function takeUtteranceTonePcm(): Float32Array {
    // Prefer `Listener`'s VAD-trimmed utterance PCM so pre-speech room noise cannot skew vocal
    // tone classification; fall back to the bounded raw PCM ring only when VAD audio is absent.
    const vadAudio =
      pendingVadTrimmedAudio && pendingVadTrimmedAudio.length > 0
        ? pendingVadTrimmedAudio.slice()
        : null;
    if (vadAudio) {
      clearUtterancePcm();
      return vadAudio;
    }
    if (utterancePcmSamples === 0 || utterancePcmChunks.length === 0) {
      clearUtterancePcm();
      return new Float32Array(0);
    }
    const merged = new Float32Array(utterancePcmSamples);
    let offset = 0;
    for (const chunk of utterancePcmChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    clearUtterancePcm();
    return merged;
  }

  function setExplicitPushToTalk(active: boolean): void {
    explicitPushToTalk = active;
  }

  function playMicroFiller(kind: MicroFillerKind): boolean {
    if (voiceMuted) return false;
    if (
      callHushingSignalState.active &&
      !explicitPushToTalk &&
      (kind === "wake" || kind === "activity" || kind === "wakeup")
    ) {
      return false;
    }
    if (deps.config.value.voice.speak === "never") return false;
    if (deps.config.value.doNotDisturb && kind === "activity") return false;
    if (speakerPlaying && kind !== "wake") return false;
    const currentTime = nowMs();
    if (kind !== "wakeup" && currentTime - lastEarconAtMs < EARCON_COOLDOWN_MS) return false;
    const clip = fillerCache.get(kind);
    if (!clip) return false;
    lastEarconAtMs = currentTime;
    const { gainScale } = currentProsody();
    sendVoice({
      type: "audio",
      samples: clip.samples,
      sampleRate: clip.sampleRate,
      cues: clip.cues,
      gainScale,
      isFiller: true,
      voiced: false,
    });
    return true;
  }

  function playVoicedFiller(kind: VoicedFillerKind): boolean {
    if (voiceMuted) return false;
    if (callHushingSignalState.active && !explicitPushToTalk) return false;
    if (deps.config.value.voice.speak === "never") return false;
    if (deps.config.value.doNotDisturb && kind === "activity-voiced") return false;
    if (speakerPlaying && kind !== "wake-voiced") return false;
    const currentTime = nowMs();
    if (currentTime - lastVoicedFillerAtMs < VOICED_FILLER_COOLDOWN_MS) return false;
    const clip = fillerCache.nextVoiced(kind);
    if (!clip) return false;
    lastVoicedFillerAtMs = currentTime;
    const durationMs = (clip.samples.length / Math.max(1, clip.sampleRate)) * 1000;
    activeFillerEndMs = currentTime + durationMs;
    if (clip.text) selfEcho.noteHeardNow(clip.text, durationMs);
    const { gainScale } = currentProsody();
    sendVoice({
      type: "audio",
      samples: clip.samples,
      sampleRate: clip.sampleRate,
      cues: clip.cues,
      ...(clip.text ? { text: clip.text } : {}),
      gainScale,
      isFiller: true,
      voiced: true,
      ...(clip.variantId ? { fillerVariantId: clip.variantId } : {}),
    });
    return true;
  }

  /** Chunk ids for Listen clips count down from -1: her Speaker only numbers chunks 1, 2, 3, ... */
  let listenChunkId = 0;

  /** The newest Listen clip's window and the forms of its word, as echo words. One at a time. */
  let listenWindow: { from: number; to: number; forms: Set<string> } | null = null;

  /** True when his whole utterance is a form of the word she is saying, inside its window. */
  function isListenEcho(text: string, speechStartAt: number | undefined): boolean {
    const window = listenWindow;
    if (window === null || speechStartAt === undefined) return false;
    if (speechStartAt < window.from || speechStartAt > window.to) return false;
    return window.forms.has(echoWords(text).join(" "));
  }

  async function sayWord(
    shown: string,
    voiceText: string,
    heardAs: readonly string[] = [],
  ): Promise<string | null> {
    const backend = voiceBackend;
    const { language } = deps.config.value;
    if (backend === null || !backend.supports(language)) return null;
    const { samples, sampleRate } = await backend.synthesize(voiceText, language);
    if (samples.length === 0 || sampleRate <= 0) return null;
    // The page plays this through the speakers the mic hears: note it as her own line, under an id
    // her Speaker never uses, so no other line of hers is re-timed.
    listenChunkId -= 1;
    const chunkId = listenChunkId;
    const durationMs = (samples.length / sampleRate) * 1000;
    const startedAtMs = nowMs();
    selfEchoDetector.recordSpokenText(shown, startedAtMs, chunkId, voiceText);
    selfEchoDetector.notePlaybackStarted({ chunkId, startedAtMs, durationMs });
    selfEcho.noteSent(chunkId, shown, durationMs, { alsoSaid: voiceText });
    selfEcho.ack({ chunkId, startedAtMs, durationMs, phase: "started" });
    // The same echo tail her lines get (both echo checks use 250 ms).
    listenWindow = {
      from: startedAtMs,
      to: startedAtMs + durationMs + START_GRACE_MS,
      forms: new Set(
        [shown, voiceText, ...heardAs].map((form) => echoWords(form).join(" ")).filter(Boolean),
      ),
    };
    return `data:audio/wav;base64,${wavFromPcm16le(floatToPcm16le(samples), sampleRate).toString("base64")}`;
  }

  function ackPlaybackStart(ack: VoicePlaybackAck): void {
    selfEcho.ack(ack);
    if (ack.chunkId !== undefined) {
      speaker?.ackChunkPlaybackStart(ack.chunkId, ack.startedAtMs, ack.durationMs, {
        monotonicAtMs: busNowMs(),
        ...(ack.phase ? { phase: ack.phase } : {}),
      });
    }
    const turnStart = deps.hearing?.transcriptAt();
    if (ack.chunkId !== undefined && turnStart !== undefined && ack.startedAtMs >= turnStart) {
      deps.hearing?.mark(
        ack.phase === "started" ? "answerStarted" : "answerScheduled",
        ack.startedAtMs,
      );
    }
    bargeIn.ackPlaybackStart(ack);
    selfEchoDetector.notePlaybackStarted(ack);
  }

  function captureSpatialForTurn(): Promise<SpatialContext | null> {
    const gen = ++spatialCaptureGen;
    const captureTask = resolveSpatialBinder()
      .capture()
      .then((ctx) => {
        if (gen === spatialCaptureGen) {
          pendingSpatialContext = ctx;
        }
        deps.onSpatialCaptured?.(ctx);
        return ctx;
      })
      .catch(() => null);
    pendingSpatialPromise = captureTask;
    return captureTask;
  }

  function triggerSpeechInterruption(bargeEvent?: BargeInEvent): void {
    if (interruptedForCurrentSpeech) return;
    const activelySpeaking =
      speakerPlaying ||
      bargeIn.speaking ||
      desktopDuplexChannel.isActive() ||
      (speakThisReply && speaker !== null && !speaker.quiet && !speaker.paused) ||
      activeFillerEndMs > nowMs();
    if (!activelySpeaking) return;
    if (desktopDuplexChannel.isActive() && !inDuplexStop) {
      inDuplexStop = true;
      try {
        desktopDuplexChannel.interrupt(
          deps.holdBrain ? "desktop_user_barge_in_hold" : "desktop_user_barge_in",
          deps.holdBrain ? "keep_reflex" : "supersede",
        );
      } finally {
        inDuplexStop = false;
      }
    }
    // Permit interrupting active replies (both proactive/initiated AND long replies answering
    // the user whose follow-up window expired while she was still speaking!).
    const answeringUserRightNow = !replyWasInitiated && (speakerPlaying || bargeIn.speaking || speakThisReply);
    if (nameRequired() && !conversationOpen() && !replyWasInitiated && !answeringUserRightNow) {
      return;
    }
    interruptedForCurrentSpeech = true;
    // A pause of its own: a wait after her name alone, from before this speech, is over.
    holdState.cancelCalledTimer();
    deps.hearing?.interrupted(Date.now());
    // Paused, not dropped: his words, once known, pick her speech up again or discard it.
    const report = speaker?.pauseForBargeIn();
    const chosen = report ?? bargeEvent;
    if (chosen) {
      lastBargeInSnapshot = {
        fullText: chosen.fullText,
        heardText: chosen.heardText,
        spokenWordOffset: chosen.spokenWordOffset,
        elapsedMs: chosen.elapsedMs,
        atMs: Date.now(),
      };
    }
    // Keep the follow-up window open for the user's interrupting utterance so it isn't dropped
    // by the wake-word gate after a long reply to him. Not after a line she started: that opens
    // no conversation (8B), so a nameless talk-over may be meant for someone else (#184 on main
    // opens it for both; on next, his call of 2026-12-15).
    if (!replyWasInitiated) {
      const interruptedAt = Date.now();
      conversationOpenUntil = interruptedAt + CONVERSATION_WINDOW_MS;
      lastNamedAt = interruptedAt;
    }
    // Her work waits for his words too, where the brain can hold it. A held reply may resume, so
    // its signal is aborted only here, where nothing holds it, or when stopSpeaking() ends it.
    if (deps.holdBrain) holdState.askHold(deps.holdBrain);
    else {
      if (activeReplyAbort && !activeReplyAbort.signal.aborted) {
        activeReplyAbort.abort();
      }
      deps.interruptBrain();
    }
    const pausedForWords = speaker?.paused === true;
    const activeTalkerTurnId = talkerStreaming.getActiveTalkerTurnId();
    const activeTalkerReasoner = talkerStreaming.getActiveTalkerReasoner();
    if (!deps.holdBrain && activeTalkerTurnId && activeTalkerReasoner) {
      const talkerTurnId = activeTalkerTurnId;
      const talkerReasoner = activeTalkerReasoner;
      if (activeVoiceBusTurnId === talkerTurnId) {
        activeVoiceBusTurnId = null;
        activeTurnSpeechInputEndedAtMs = null;
      }
      talkerStreaming.setActiveTalkerTurnId(null);
      inBusBargeIn = true;
      try {
        talkerReasoner.bargeIn(talkerTurnId, "user_barge_in");
      } finally {
        inBusBargeIn = false;
      }
    } else {
      const targetTurnId =
        activeVoiceBusTurnId ?? activeTalkerTurnId ?? latestPendingAudioTurnId() ?? undefined;
      if (!pausedForWords) {
        activeVoiceBusTurnId = null;
        activeTurnSpeechInputEndedAtMs = null;
        pendingAudioTurnIds.clear();
      }
      inBusBargeIn = true;
      try {
        utteranceBus.triggerBargeIn(
          targetTurnId,
          deps.holdBrain ? "user_barge_in_pause" : "user_barge_in",
          pausedForWords ? { preserveTurnForPause: true } : undefined,
        );
      } finally {
        inBusBargeIn = false;
      }
    }
    silenceNow();
  }

  /** Whether an answer given here, without the brain, may make a sound (an earcon) now. */
  function canEmitHereAudio(isLocked: boolean): boolean {
    return (
      !voiceMuted &&
      !isLocked &&
      deps.config.value.voice.speak !== "never" &&
      !(callHushingSignalState.active && !explicitPushToTalk)
    );
  }

  /** Whether an answer given here, without the brain, may be spoken now. */
  function canSpeakHere(isLocked: boolean): boolean {
    return (
      canEmitHereAudio(isLocked) &&
      speaker?.canSpeak === true &&
      (voiceBackend?.modelsMissing?.().length ?? 0) === 0
    );
  }

  /**
   * Reads out the exact text "read me the exact …" asked for: the reader's only way to speak. The
   * text may be anyone's (a tool's own words), so its audio is marked as outside text.
   */
  function speakReadOut(line: string): void {
    speaker?.say(line, { outsideText: true });
  }

  /**
   * Speaks a practice's fixed line (phase 9 E1), only where an answer given here may be (not
   * muted, not locked, not set never to speak). A line naming a file found in his folder
   * (`outsideText`) is marked as outside text, as a read-out is; every other line is hers.
   */
  function sayPracticeLine(text: string, outsideText = false): void {
    if (text.trim().length === 0 || !canSpeakHere(deps.isScreenLocked?.() === true)) return;
    speaker?.say(text, { outsideText });
  }

  /**
   * His words were answered here, without the brain: a fast or voice command, or one refused
   * here. What she was saying when they cut her off is spent with them. Kept, it would go with
   * his next sentence as though that one had interrupted her. `how` releases a hold on her work;
   * null for a stop, which ends the work instead.
   */
  function answeredWithoutBrain(said: string, how: VoiceHoldRelease | null): void {
    if (how !== null) holdState.release(how);
    spatialCaptureGen += 1;
    pendingSpatialPromise = null;
    pendingSpatialContext = null;
    lastBargeInSnapshot = null;
    sendVoice({ type: "heard", text: said, noReply: true });
  }

  async function handleUtterance(
    text: string,
    sttMs?: number,
    audioStats?: ListenerUtteranceAudioStats,
    speechEndAt?: number,
    speechStartAt?: number,
  ): Promise<UtteranceRoute> {
    const route = await routeVoiceUtterance(
      {
        deps,
        selfEcho,
        selfEchoDetector,
        readBack,
        utteranceBus,
        pendingPermissionIds,
        nowMs,
        busNowMs,
        incrementRoutingUtterances: () => {
          routingUtterances += 1;
        },
        cancelCalledTimer: holdState.cancelCalledTimer,
        reportListener: holdState.reportListener,
        isListening: () => listening,
        getCallHushingSignalState: () => callHushingSignalState,
        nameRequired,
        isExplicitPushToTalk: () => explicitPushToTalk,
        notForHer,
        isListenEcho,
        correctedEchoCopy,
        commandAsHeard: practiceGates.commandAsHeard,
        conversationOpen,
        setLastNamedAt: (ts) => {
          lastNamedAt = ts;
        },
        setConversationOpenUntil: (ts) => {
          conversationOpenUntil = ts;
        },
        sendVoice,
        clearUtterancePcm,
        isVoiceMuted: () => voiceMuted,
        playVoicedFiller,
        playMicroFiller,
        isSpeakerPlaying: () => speakerPlaying,
        getSpeaker: () => speaker,
        getVoiceBackend: () => voiceBackend,
        stopSpeaking,
        resumeSpeaking,
        heldNow: holdState.heldNow,
        answeredWithoutBrain,
        takeUtteranceTonePcm,
        setLastSpeechInputEndedAtMs: (ts) => {
          lastSpeechInputEndedAtMs = ts;
        },
        resolveFastVoiceTimers,
        resolveFastFollowUps,
        practiceTakes: practiceGates.practiceTakes,
        resolveGuidedCoach: () => resolveGuidedCoach() ?? null,
        setListening,
        endPracticeAsStopped: practiceGates.endPracticeAsStopped,
        resolveControlSeparation,
        setLastControlReceiptState: (receipt) => {
          lastControlReceiptState = receipt;
        },
        resolveMissionInbox,
        resolveGameWatch,
        canEmitHereAudio,
        canSpeakHere,
        setMuted,
        currentProsody,
        nextVoiceBusTurnId,
        speakReadOut,
        getPendingSpatialPromise: () => pendingSpatialPromise,
        setPendingSpatialPromise: (p) => {
          pendingSpatialPromise = p;
        },
        getPendingSpatialContext: () => pendingSpatialContext,
        setPendingSpatialContext: (c) => {
          pendingSpatialContext = c;
        },
        incrementSpatialCaptureGen: () => {
          spatialCaptureGen += 1;
        },
        takeLastBargeInSnapshot: () => {
          const snap = lastBargeInSnapshot;
          lastBargeInSnapshot = null;
          return snap;
        },
        vocabularyNow,
        languageNow: () => deps.config.value.language,
        resolveSpatialBinder,
        ensureTalkerReasoner: talkerStreaming.ensureTalkerReasoner,
        getActivePrefetcher: () => activePrefetcher,
        setLastUserVocalTone: (tone) => {
          lastUserVocalTone = tone;
        },
        getActiveTalkerTurnId: talkerStreaming.getActiveTalkerTurnId,
        setActiveTalkerTurnId: talkerStreaming.setActiveTalkerTurnId,
        nextTalkerTurnSeq: talkerStreaming.nextTalkerTurnSeq,
        getActiveVoiceBusTurnId: () => activeVoiceBusTurnId,
        setActiveVoiceBusTurnId: (id) => {
          activeVoiceBusTurnId = id;
        },
        trackPendingAudioTurn,
        setActiveTurnSpeechInputEndedAtMs: (ts) => {
          activeTurnSpeechInputEndedAtMs = ts;
        },
        setLastTalkerBackchannel: talkerStreaming.setLastTalkerBackchannel,
        setLastTalkerAutoDelegation: talkerStreaming.setLastTalkerAutoDelegation,
        setSpeakThisReply: (on) => {
          speakThisReply = on;
        },
        setTrackTts: (on) => {
          trackTts = on;
        },
        resolveResourceGovernor,
        resolveCoResidentBrainParamsB: talkerStreaming.resolveCoResidentBrainParamsB,
        setLastOmniEarSnapshot: talkerStreaming.setLastOmniEarSnapshot,
      },
      text,
      sttMs,
      audioStats,
      speechEndAt,
      speechStartAt,
    );
    if (route === "to-brain" || route === "answered-here") {
      desktopDuplexChannel.recordDesktopUserTranscript(text, activeVoiceBusTurnId ?? undefined);
    }
    return route;
  }

  /** His choice: listening on or off. A repair never undoes it. */
  function setListening(on: boolean): void {
    listenChoices += 1;
    resumeListening = false;
    pausedForRebuild = false;
    applyListening(on);
  }

  function applyListening(on: boolean): void {
    if (on && micMuted) {
      micMuted = false;
      listeningBeforeMicMute = false;
    }
    if (!on) pendingListenAfterRebuild = false;
    if (!listener || !speaker || on === listening) return;
    if (rebuildingVoice && on) {
      // Asked for while the voice is being swapped: do it once the swap is done,
      // unless the user muted or stopped listening meanwhile.
      const requestedChoices = listenChoices;
      const pendingRebuild = voiceRebuild;
      pendingListenAfterRebuild = true;
      void pendingRebuild.then(() => {
        if (pendingRebuild !== voiceRebuild) return;
        pendingListenAfterRebuild = false;
        if (micMuted || requestedChoices !== listenChoices || rebuildingVoice) {
          if (micMuted) {
            listening = false;
            listener?.reset();
            clearUtterancePcm();
            sendVoice({ type: "state", state: "off" });
          }
          return;
        }
        applyListening(true);
      });
      return;
    }
    listening = on;
    if (!on) {
      listener.reset();
      clearUtterancePcm();
      stopSpeaking({ suppressBargeIn: true });
      holdState.noWordsComing();
      sendVoice({ type: "state", state: "off" });
      if (deps.config.value.voice.speak === "never") {
        void OnnxVoice.disposeSharedEngines().catch(() => undefined);
      }
      return;
    }
    sendVoice({ type: "state", state: "starting" });
    // The speech models load in a second or two; one not here yet is downloaded first, when
    // the user has allowed that one.
    const canSpeak = speaker.canSpeak;
    // Without her voice model she can still listen and answer in text: said, not a failure.
    // Eagerly warm & prime Kokoro-82M CPU ONNX inference once listening turns on so the first
    // spoken clause avoids cold ONNX Runtime JIT graph compile latency (zero boot-time cost!).
    const warmVoice = (
      voiceBackend instanceof OnnxVoice && voiceBackend.modelsMissing().length === 0
        ? voiceBackend.warm({ primeInference: true })
        : speaker.warm()
    ).catch((error: unknown) => {
      if (!isHelperModelNotDownloaded(error)) throw error;
      tellVoiceNeedsDownload(error.keys);
    });
    const ears = listener;
    const choices = listenChoices;
    let earsFailed = false;
    const warmEars = listener.warm().catch((error: unknown) => {
      earsFailed = true;
      throw error;
    });
    Promise.all([warmEars, warmVoice])
      .then(() => {
        if (listener === ears) repairSurface.noteHearingOk();
        if (!listening || micMuted || choices !== listenChoices || listener !== ears) {
          if (micMuted && listening) {
            listening = false;
            ears.reset();
            clearUtterancePcm();
            sendVoice({ type: "state", state: "off" });
          }
          return;
        }
        sendVoice({ type: "state", state: "listening" });
        if (!canSpeak) {
          sendVoice({
            type: "error",
            message: `She can hear you, but the light voice only speaks English, so her ${LANGUAGES[deps.config.value.language].label} replies will be text only. The designed voices speak every language: run "npm run setup-voice" once, then pick one under "Her voice" in the tray menu.`,
          });
        }
      })
      .catch((error: unknown) => {
        // Still wanted only if he has not chosen since this start (off, or the mic muted).
        const stillWanted = listening && !micMuted && choices === listenChoices;
        listening = false;
        sendVoice({ type: "state", state: "off" });
        sendVoice({
          type: "error",
          message: `Voice could not start: ${error instanceof Error ? error.message : String(error)}`,
        });
        // Not one being swapped out: listening stopped because a part broke, not because he chose.
        if (listener === ears && !rebuildingVoice && !repairSurface.isBenignFailure(error)) {
          if (stillWanted) resumeListening = true;
          repairSurface.noteRepairError(earsFailed ? "hearing-error" : "voice-error", error);
        }
      });
  }

  async function buildVoice(): Promise<void> {
    const built = await buildDesktopVoiceStack({
      deps,
      mayDownloadHelper,
      fillerCache,
      selfEcho,
      selfEchoDetector,
      bargeIn,
      legacyAec: legacyAec ?? null,
      legacyRefRing,
      nowMs,
      busNowMs,
      isVoiceMuted: () => voiceMuted,
      onSpeakerAudioOnset: recordSpeakerAudioOnset,
      builtInVoiceFor,
      resolveResourceGovernor,
      isGameModeActive: () => gameModeActive,
      resolveCoResidentBrainParamsB: talkerStreaming.resolveCoResidentBrainParamsB,
      currentProsody,
      getLastUserVocalTone: () => lastUserVocalTone,
      noteVoiceOk: repairSurface.noteVoiceOk,
      noteHearingOk: repairSurface.noteHearingOk,
      cancelVoicedActivityFiller,
      setHasEmittedAudioForTurn: (on) => {
        hasEmittedAudioForTurn = on;
      },
      getActiveFillerEndMs: () => activeFillerEndMs,
      setActiveFillerEndMs: (ms) => {
        activeFillerEndMs = ms;
      },
      sendVoice,
      setLastBargeInSnapshot: (snap) => {
        lastBargeInSnapshot = snap;
      },
      isTrackTts: () => trackTts,
      tellVoiceNeedsDownload,
      noteRepairError: repairSurface.noteRepairError,
      resolveStreamingConfig: talkerStreaming.resolveStreamingConfig,
      handleStreamingPartial: talkerStreaming.handleStreamingPartial,
      resolveStreamingTtsTierOptions: talkerStreaming.resolveStreamingTtsTierOptions,
      triggerSpeechInterruption,
      isListening: () => listening,
      captureSpatialForTurn,
      clearCalledTimer: holdState.clearCalledTimer,
      reportListener: holdState.reportListener,
      setPendingVadTrimmedAudio: (audio) => {
        pendingVadTrimmedAudio = audio;
      },
      getPendingVadTrimmedAudio: () => pendingVadTrimmedAudio,
      handleUtterance,
      decrementRoutingUtterances: () => {
        routingUtterances = Math.max(0, routingUtterances - 1);
      },
      getRoutingUtterances: () => routingUtterances,
      afterRouting: holdState.afterRouting,
      isCalledWait: holdState.isCalledWait,
      heldNow: holdState.heldNow,
      startCalledTimer: holdState.startCalledTimer,
      release: holdState.release,
      incrementNoWordResumes: () => {
        noWordResumes += 1;
        return noWordResumes;
      },
      stopSpeaking,
      resumeSpeaking,
      getListener: () => listener,
      isRebuildingVoice: () => rebuildingVoice,
      getPreviousStreamingCascade: () => activeStreamingCascade,
      getPreviousPrefetcher: () => activePrefetcher,
      getPreviousAec3: () => activeAec3,
      getPreviousAec3RefRing: () => activeAec3RefRing,
      getPreviousDecimator: () => activeDecimator,
      wrapVoiceBackend: (backend) => desktopDuplexChannel.wrapBackend(backend),
    });
    designedVoices = built.designedVoices;
    fullVoiceReady = built.fullVoiceReady;
    voiceBackend = built.voiceBackend;
    talkerStreaming.setDuplexVoiceBackend(voiceBackend);
    speaker = built.speaker;
    listener = built.listener;
    activeEndpointDetector = built.endpointDetector;
    activeStreamingCascade = built.streamingCascade;
    activePrefetcher = built.prefetcher;
    activeAec3 = built.aec3;
    activeAec3RefRing = built.aec3RefRing;
    activeDecimator = built.decimator;
    activeStreamingAsrGate = built.streamingAsrGate;
  }

  /** `byRepair`: whether her self-repair asked for it. User mic/listening choices made meanwhile always stand. */
  async function rebuildVoice(byRepair: boolean): Promise<void> {
    void byRepair;
    const myRebuild = ++rebuildGen;
    const wasListening = listening || pendingListenAfterRebuild;
    const choices = listenChoices;
    const prevWasOnnx = voiceBackend instanceof OnnxVoice;
    if (listening) {
      applyListening(false);
      pausedForRebuild = true;
    } else if (pendingListenAfterRebuild) {
      pausedForRebuild = true;
    }
    stopSpeaking({ suppressBargeIn: true });
    rebuildingVoice = true;
    try {
      await listener?.dispose();
      await voiceBackend?.dispose();
      await buildVoice();
      if ((prevWasOnnx && !(voiceBackend instanceof OnnxVoice)) || deps.config.value.voice.speak === "never") {
        await OnnxVoice.disposeSharedEngines();
      }
    } finally {
      if (myRebuild === rebuildGen) {
        rebuildingVoice = false;
        pausedForRebuild = false;
        if (micMuted) {
          pendingListenAfterRebuild = false;
          listening = false;
          listener?.reset();
          clearUtterancePcm();
          sendVoice({ type: "state", state: "off" });
        }
      }
    }
    // Never undo a mic mute or "stop listening" choice made while the rebuild ran.
    if (wasListening && !micMuted && myRebuild === rebuildGen && choices === listenChoices) {
      pendingListenAfterRebuild = false;
      applyListening(true);
    }
  }

  /** Builds the voice and the listener for the current settings, replacing any earlier ones. */
  function createVoice(): Promise<void> {
    return queueRebuild(false);
  }

  function queueRebuild(byRepair: boolean): Promise<void> {
    voiceRebuild = voiceRebuild.catch(() => undefined).then(() => rebuildVoice(byRepair));
    return voiceRebuild;
  }

  function chooseVoice(engine: "full" | "light", design: string): void {
    const choiceGen = ++voiceChangeGen;
    void (async () => {
      await deps.config.update({ voice: { ...deps.config.value.voice, engine, design } });
      if (choiceGen !== voiceChangeGen) return;
      await createVoice();
      if (choiceGen !== voiceChangeGen) return;
      deps.rebuildTrayMenu();
      // Let the new voice introduce itself, so it can be judged by ear straight away.
      if (speaker?.canSpeak && !voiceMuted && choiceGen === voiceChangeGen) {
        const sampleTurnId = nextVoiceBusTurnId();
        const t0 = busNowMs();
        utteranceBus.beginTurn(sampleTurnId, { speechInputEndedAtMs: t0 });
        const sampleText = voiceSampleFor(
          deps.config.value.language,
          deps.config.value.character.userAddress,
          deps.config.value.character.displayName,
        );
        const decision = utteranceBus.emitChunk({
          turnId: sampleTurnId,
          text: sampleText,
          speechInputEndedAtMs: t0,
          textDispatchedAtMs: busNowMs(),
        });
        if (decision.emitted && decision.text) {
          trackPendingAudioTurn(sampleTurnId);
          speaker.say(decision.text, { turnId: sampleTurnId });
        }
        utteranceBus.finalizeTurn(sampleTurnId);
      }
    })().catch((error: unknown) => console.error(error));
  }

  function setMuted(state: { mic?: boolean; voice?: boolean }): void {
    if (typeof state.voice === "boolean") {
      voiceMuted = state.voice;
      if (voiceMuted) {
        if (activeVoiceBusTurnId) {
          utteranceBus.markTurnMuted(activeVoiceBusTurnId);
        }
        for (const pendingId of pendingAudioTurnIds) {
          utteranceBus.markTurnMuted(pendingId);
        }
        pendingAudioTurnIds.clear();
        stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
      }
    }
    if (typeof state.mic === "boolean") {
      if (state.mic !== micMuted) {
        // His mic choice: a repair must not undo it, nor bring back listening that broke before.
        listenChoices += 1;
        resumeListening = false;
      }
      if (state.mic && !micMuted) {
        micMuted = true;
        // No words will come to end a pause, or a hold.
        if (speaker?.paused) stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
        holdState.noWordsComing();
        // Listening paused for a rebuild is still his listening: unmuting brings it back.
        listeningBeforeMicMute = listening || pausedForRebuild || pendingListenAfterRebuild;
        pendingListenAfterRebuild = false;
        listening = false;
        listener?.reset();
        clearUtterancePcm();
        // Always emit "off" so any in-flight renderer startMic()/rebuild transition closes immediately.
        sendVoice({ type: "state", state: "off" });
      } else if (!state.mic && micMuted) {
        micMuted = false;
        if (listeningBeforeMicMute) {
          listeningBeforeMicMute = false;
          setListening(true);
        }
      }
    }
  }

  function feedAudio(payload: unknown): void {
    const extracted = extractAudioPayload(payload);
    // A second of audio at most per message; anything larger is not from our capture code.
    if (!listening || micMuted || !extracted || extracted.samples.length > extracted.sampleRate) {
      return;
    }
    debugAudioBlocks += 1;
    let mic16k = extracted.samples;
    if (
      extracted.sampleRate > REF_SAMPLE_RATE &&
      extracted.sampleRate % REF_SAMPLE_RATE === 0
    ) {
      if (!activeDecimator || activeDecimator.inputSampleRate !== extracted.sampleRate) {
        activeDecimator = new PolyphaseFirDecimator({
          inputSampleRate: extracted.sampleRate,
          outputSampleRate: REF_SAMPLE_RATE,
        });
      }
      mic16k = activeDecimator.process(extracted.samples);
    }
    if (speakerPlaying) {
      const refForAec3 =
        activeAec3 && activeAec3RefRing && !legacyAec
          ? activeAec3RefRing.pull(mic16k.length)
          : null;
      const refForSelfEcho = selfEchoDetector.consumePlaybackReference(mic16k.length);
      const activeRef =
        refForSelfEcho && refForSelfEcho.length > 0
          ? refForSelfEcho
          : refForAec3 && refForAec3.length > 0
            ? refForAec3
            : null;
      const echoEval = activeRef ? selfEchoDetector.evaluateAcousticEcho(mic16k, activeRef) : null;
      if (refForSelfEcho) scrubAudioBuffer(refForSelfEcho);
      if (echoEval?.isSelfEcho) {
        if (activeAec3 && refForAec3 && refForAec3.length > 0) {
          const suppressedOut = activeAec3.process(mic16k, refForAec3);
          scrubAudioBuffer(suppressedOut);
        }
        if (refForAec3) scrubAudioBuffer(refForAec3);
        if (legacyAec && legacyRefRing) {
          const legacyRef = legacyRefRing.pull(mic16k.length);
          if (legacyRef) scrubAudioBuffer(legacyRef);
        }
        return;
      }
      if (activeAec3 && refForAec3 && refForAec3.length > 0) {
        mic16k = activeAec3.process(mic16k, refForAec3);
      }
      if (refForAec3) scrubAudioBuffer(refForAec3);
    }
    const copy = mic16k.slice();
    utteranceBus.sentinel.ingestAudioFrame(copy);
    utterancePcmChunks.push(copy);
    utterancePcmSamples += copy.length;
    while (utterancePcmSamples > MAX_TONE_PCM_SAMPLES && utterancePcmChunks.length > 1) {
      const dropped = utterancePcmChunks.shift();
      if (dropped) {
        utterancePcmSamples -= dropped.length;
        scrubAudioBuffer(dropped);
      }
    }
    listener?.feed(mic16k);
  }

  async function processStreamingMicFrame(
    samples: Float32Array,
    options: {
      sampleRate?: number;
      vadProbability?: number;
      prefetchKindHint?: SpeculativePrefetchKind;
    } = {},
  ): Promise<StreamingVoiceMicStepResult | null> {
    if (!listening || micMuted) return null;
    if (!activeStreamingCascade) return null;
    activeStreamingCascade.setHandsOff(deps.config.value.handsOff === true);
    activeStreamingCascade.setLocked(deps.isScreenLocked?.() === true);
    const step = await activeStreamingCascade.processMicFrame(samples, {
      ...(options.vadProbability !== undefined ? { vadProbability: options.vadProbability } : {}),
      ...(options.prefetchKindHint ? { prefetchKindHint: options.prefetchKindHint } : {}),
    });
    if (step.cleaned16k.length > 0) {
      const copy = step.cleaned16k.slice();
      utterancePcmChunks.push(copy);
      utterancePcmSamples += copy.length;
      while (utterancePcmSamples > MAX_TONE_PCM_SAMPLES && utterancePcmChunks.length > 1) {
        const dropped = utterancePcmChunks.shift();
        if (dropped) {
          utterancePcmSamples -= dropped.length;
          scrubAudioBuffer(dropped);
        }
      }
    }
    if (step.finalEvent?.text) {
      await handleUtterance(step.finalEvent.text, Math.round(step.aecMs));
    }
    return step;
  }

  function setSpeakerPlaying(speaking: boolean): void {
    speakerPlaying = speaking;
    listener?.setGuarded(speaking);
    selfEchoDetector.notePlaybackState(speaking, nowMs());
    if (speaking) {
      interruptedForCurrentSpeech = false;
    } else {
      interruptedForCurrentSpeech = false;
      speaker?.clearPlaybackState();
      // A drain, often the gap between two sentences: only what already played is closed.
      selfEcho.playbackIdle();
      bargeIn.endSpeaking();
      selfEchoDetector.clearAudioRef();
      legacyAec?.reset();
      legacyRefRing?.clear();
      activeAec3?.reset();
      activeAec3RefRing?.clear();
    }
    // The follow-up window starts when she stops talking, not when she started.
    if (!speaking && !replyWasInitiated) {
      conversationOpenUntil = Date.now() + CONVERSATION_WINDOW_MS;
    }
  }

  function onBrainEvent(event: BrainEvent): void {
    handleVoiceBrainEvent(
      {
        deps,
        utteranceBus,
        readBack,
        busThinkStripper,
        busSentenceSplitter,
        pendingPermissionIds,
        busNowMs,
        getSpeaker: () => speaker,
        getVoiceBackend: () => voiceBackend,
        getActiveTalkerReasoner: talkerStreaming.getActiveTalkerReasoner,
        getActiveTalkerTurnId: talkerStreaming.getActiveTalkerTurnId,
        setActiveTalkerTurnId: talkerStreaming.setActiveTalkerTurnId,
        getActiveVoiceBusTurnId: () => activeVoiceBusTurnId,
        setActiveVoiceBusTurnId: (id) => {
          activeVoiceBusTurnId = id;
        },
        nextVoiceBusTurnId,
        ensureActiveVoiceBusTurn,
        getLastSpeechInputEndedAtMs: () => lastSpeechInputEndedAtMs,
        setLastSpeechInputEndedAtMs: (ts) => {
          lastSpeechInputEndedAtMs = ts;
        },
        setActiveTurnSpeechInputEndedAtMs: (ts) => {
          activeTurnSpeechInputEndedAtMs = ts;
        },
        getCallHushingSignalState: () => callHushingSignalState,
        isVoiceMuted: () => voiceMuted,
        isListening: () => listening,
        isSpeakerPlaying: () => speakerPlaying,
        getSpeakThisReply: () => speakThisReply,
        setSpeakThisReply: (on) => {
          speakThisReply = on;
        },
        setTrackTts: (on) => {
          trackTts = on;
        },
        setInterruptedForCurrentSpeech: (on) => {
          interruptedForCurrentSpeech = on;
        },
        setNoWordResumes: (n) => {
          noWordResumes = n;
        },
        setHasEmittedAudioForTurn: (on) => {
          hasEmittedAudioForTurn = on;
        },
        getWaitingEarconPlayed: () => waitingEarconPlayed,
        setWaitingEarconPlayed: (on) => {
          waitingEarconPlayed = on;
        },
        setReplyOpen: (on) => {
          replyOpen = on;
        },
        replaceActiveReplyAbort: (controller) => {
          activeReplyAbort?.abort();
          activeReplyAbort = controller;
        },
        stopSpeaking,
        tellVoiceNeedsDownload,
        getReplyWasInitiated: () => replyWasInitiated,
        setReplyWasInitiated: (on) => {
          replyWasInitiated = on;
        },
        scheduleVoicedActivityFiller,
        cancelVoicedActivityFiller,
        flushBusPendingReplyText,
        resetBusTextBuffers,
        setConversationOpenUntil: (ts) => {
          conversationOpenUntil = ts;
        },
        setCurrentMood: (mood) => {
          currentMood = mood;
        },
        currentStreamingTtsTier: talkerStreaming.currentStreamingTtsTier,
        emitGatedReplySentence,
        beginDuplexSpeechTurn: (turnId) => {
          desktopDuplexChannel.beginReplyTurn(turnId);
          // Connect live verified incremental speech queue through `ReceiptBoundUtteranceBus`
          // and `Speaker` (preserving pause/resume hold, `sayAsFor` vocabulary, and code-block tracking
          // while streaming verified sub-sentence clauses through `ThinkerTalkerDuplexCoordinator`).
          if (!voiceMuted && speaker) {
            desktopDuplexChannel.beginVerifiedIncrementalStream({
              turnId,
              language: deps.config.value.language,
              verifyClause: (clause) => {
                const speechEndedAt = activeTurnSpeechInputEndedAtMs ?? busNowMs();
                const decision = utteranceBus.emitChunk({
                  turnId,
                  text: clause,
                  speechInputEndedAtMs: speechEndedAt,
                  textDispatchedAtMs: busNowMs(),
                });
                return {
                  emitted: decision.emitted,
                  ...(decision.text ? { text: decision.text } : {}),
                  ...(decision.reason ? { blockedReason: decision.reason } : {}),
                };
              },
              deliverVerifiedClause: (verifiedText, verifiedTurnId) => {
                if (!speakThisReply || !speaker || voiceMuted) return;
                trackPendingAudioTurn(verifiedTurnId);
                speaker.setActiveTurnId(verifiedTurnId);
                speaker.push(`${verifiedText}\n`, { turnId: verifiedTurnId });
              },
            });
          }
        },
        hasActiveVerifiedIncrementalSpeech: () =>
          desktopDuplexChannel.hasActiveVerifiedIncrementalStream(),
        pushVerifiedIncrementalSpeech: (delta) => {
          desktopDuplexChannel.pushVerifiedIncrementalDelta(delta);
        },
        endDuplexSpeechTurn: () => {
          void desktopDuplexChannel.flushVerifiedIncrementalStream();
        },
        playMicroFiller,
        setToldListenerState: holdState.setToldListenerState,
        setBrainHeld: holdState.setBrainHeld,
        isHoldInFlight: holdState.isHoldInFlight,
        setSettledWhileInFlight: holdState.setSettledWhileInFlight,
      },
      event,
    );
  }

  function beginShutdown(): void {
    stopSpeaking({ suppressBargeIn: true });
    listening = false;
  }

  async function releaseIdleMemory(): Promise<void> {
    if (speaker && !speaker.quiet) return;
    await speaker?.restIfQuiet().catch(() => undefined);
    if (voiceBackend instanceof OnnxVoice || voiceBackend instanceof ExpressiveGpuTtsBackend) {
      await OnnxVoice.disposeSharedEngines();
    } else if (voiceBackend instanceof Qwen3StreamingTtsBackend) {
      await voiceBackend.yieldGpu();
    }
  }

  async function yieldForGame(): Promise<void> {
    gameModeActive = true;
    stopSpeaking({ suppressBargeIn: true });
    if (voiceBackend instanceof Qwen3StreamingTtsBackend) {
      await voiceBackend.yieldGpu();
    } else if (typeof voiceBackend?.yieldForGame === "function") {
      await voiceBackend.yieldForGame().catch(() => undefined);
    } else if (voiceBackend instanceof FullVoice) {
      await voiceBackend.rest().catch(() => undefined);
    }
  }

  async function resumeAfterGame(): Promise<void> {
    gameModeActive = false;
    if (voiceBackend instanceof Qwen3StreamingTtsBackend) {
      voiceBackend.resumeGpu();
    } else if (typeof voiceBackend?.resumeAfterGame === "function") {
      voiceBackend.resumeAfterGame();
    }
  }

  async function dispose(): Promise<void> {
    cancelVoicedActivityFiller();
    holdState.cancelCalledTimer();
    unsubscribeCallHushing?.();
    clearUtterancePcm();
    activePrefetcher?.dispose();
    activePrefetcher = null;
    await activeStreamingCascade?.dispose().catch(() => undefined);
    activeStreamingCascade = null;
    desktopDuplexChannel.dispose();
    talkerStreaming.disposeTalker();
    activeVoiceBusTurnId = null;
    activeTurnSpeechInputEndedAtMs = null;
    if (ownsUtteranceBus) {
      utteranceBus.dispose();
    }
    activeReplyAbort?.abort();
    activeReplyAbort = null;
    selfEchoDetector.reset();
    activeDecimator?.reset();
    activeDecimator = null;
    activeAec3?.reset();
    activeAec3 = null;
    activeAec3RefRing?.clear();
    activeAec3RefRing = null;
    await voiceRebuild.catch(() => undefined);
    await listener?.dispose();
    await voiceBackend?.dispose();
    await OnnxVoice.disposeSharedEngines();
  }

  const repairSurface = createVoiceRepairSurface({
    deps,
    getVoiceBackend: () => voiceBackend,
    getSpeaker: () => speaker,
    getListener: () => listener,
    getVoiceRebuild: () => voiceRebuild,
    queueRebuild,
    applyListening,
    sendVoice,
    isListening: () => listening,
    isResumeListening: () => resumeListening,
    setResumeListening: (on) => {
      resumeListening = on;
    },
    getListenChoices: () => listenChoices,
    isMicMuted: () => micMuted,
    isVoiceMuted: () => voiceMuted,
    isGameModeActive: () => gameModeActive,
    isSpeakerPlaying: () => speakerPlaying,
    isReplyOpen: () => replyOpen,
    isSpeakThisReply: () => speakThisReply,
    heldNow: holdState.heldNow,
  });

  function smartTurnStatus(): SmartTurnStatusView {
    const speechCacheDir = join(modelsDir(), "speech");
    const onnxOnDisk = resolveSmartTurnV3ModelPath({ cacheDir: speechCacheDir }) !== null;
    const cascadeTel = activeStreamingCascade?.getSmartTurnTelemetry();
    const detectorTel = activeEndpointDetector?.getTelemetry();
    const primary =
      cascadeTel && (cascadeTel.onnxSessionLoaded || cascadeTel.inferenceCount > (detectorTel?.inferenceCount ?? 0))
        ? cascadeTel
        : detectorTel;
    if (primary) {
      return {
        modelId: primary.modelId,
        revision: primary.revision,
        spdxLicense: primary.spdxLicense,
        onnxOnDisk,
        onnxSessionLoaded: primary.onnxSessionLoaded,
        activeSource: primary.activeSource,
        p50CpuMs: primary.p50CpuMs,
        p95CpuMs: primary.p95CpuMs,
        lastInferenceMs: primary.lastInferenceMs,
        inferenceCount: primary.inferenceCount,
        completeThreshold: primary.completeThreshold,
        hesitationThreshold: primary.hesitationThreshold,
        holdNodEnabled: primary.holdNodEnabled,
        holdNodTriggerMs: primary.holdNodTriggerMs,
        holdEventsCount: primary.holdEventsCount,
        commitCount: primary.commitCount,
        lastDecision: primary.lastDecision,
        lastProbability: primary.lastProbability,
      };
    }
    return {
      modelId: SMART_TURN_V3_PIN.hfRepo,
      revision: SMART_TURN_V3_PIN.hfRevision,
      spdxLicense: SMART_TURN_V3_PIN.spdxLicense,
      onnxOnDisk,
      onnxSessionLoaded: false,
      activeSource: "prosody-lexical-fallback",
      p50CpuMs: null,
      p95CpuMs: null,
      lastInferenceMs: null,
      inferenceCount: 0,
      completeThreshold: deps.config.value.voice.smartTurnThreshold ?? 0.65,
      hesitationThreshold: 0.4,
      holdNodEnabled: deps.config.value.voice.smartTurnHoldNod !== false,
      holdNodTriggerMs: 600,
      holdEventsCount: 0,
      commitCount: 0,
      lastDecision: null,
      lastProbability: null,
    };
  }

  function configureSmartTurn(patch: SmartTurnConfigureRequest): SmartTurnStatusView {
    if (typeof patch.completeThreshold === "number" && Number.isFinite(patch.completeThreshold)) {
      activeEndpointDetector?.setCompleteThreshold(patch.completeThreshold);
      activeStreamingCascade?.setSmartTurnThreshold(patch.completeThreshold);
    }
    if (typeof patch.holdNodEnabled === "boolean") {
      activeEndpointDetector?.setHoldNodEnabled(patch.holdNodEnabled);
      activeStreamingCascade?.setHoldNodEnabled(patch.holdNodEnabled);
    }
    return smartTurnStatus();
  }

  return {
    setListening,
    setMuted,
    muteState: () => ({ mic: micMuted, voice: voiceMuted }),
    setCallHushing,
    attachCallHushingMonitor,
    isCallHushed: () => callHushingSignalState.active,
    callHushingSignal: () => ({ ...callHushingSignalState }),
    callHushingState: () => activeCallHushingMonitor?.getState() ?? null,
    setExplicitPushToTalk,
    expressiveTtsStatus: talkerStreaming.expressiveTtsStatus,
    stopSpeaking,
    sayPracticeLine,
    notePracticePayload: practiceGates.notePracticePayload,
    getUtteranceBus: () => utteranceBus,
    utteranceBus: () => utteranceBus,
    getUtteranceBusTelemetry: () => utteranceBus.getTelemetry(),
    controlSeparation: () => resolveControlSeparation(),
    lastControlReceipt: () => lastControlReceiptState,
    sendVoice,
    createVoice,
    chooseVoice,
    feedAudio,
    setSpeakerPlaying,
    ackPlaybackStart,
    playbackStopped: (at: number) => deps.hearing?.silent(at),
    // It names his files and what he selected. Not said while she may not speak here.
    sayReadOut: (line: string) => {
      if (line.trim() === "" || !canSpeakHere(deps.isScreenLocked?.() === true)) return;
      speakReadOut(line);
    },
    playMicroFiller,
    playVoicedFiller,
    onBrainEvent,
    nameRequired,
    listening: () => listening,
    audioBlocks: () => debugAudioBlocks,
    speaker: () => speaker,
    listener: () => listener,
    voiceBackend: () => voiceBackend,
    endpointDetector: () => activeEndpointDetector,
    smartTurnStatus,
    configureSmartTurn,
    duplexVoiceCoordinator: talkerStreaming.getDuplexCoordinator,
    duplexVoiceStatus: talkerStreaming.duplexVoiceStatus,
    desktopDuplexChannel: () => desktopDuplexChannel,
    configureDuplexVoice: (patch) => {
      if (typeof patch.enabled === "boolean") {
        duplexExplicitlyConfigured = patch.enabled;
      }
      return talkerStreaming.configureDuplexVoice(patch);
    },
    probeDuplexSpeechEndpoint: talkerStreaming.probeDuplexSpeechEndpoint,
    resolveDuplexTask: talkerStreaming.resolveDuplexTask,
    streamingAsrGate: () => activeStreamingAsrGate,
    aec3: () => activeAec3,
    speculativePrefetcher: () => activePrefetcher,
    streamingCascade: () => activeStreamingCascade,
    streamingTtsTier: talkerStreaming.currentStreamingTtsTier,
    talkerReasoner: talkerStreaming.getActiveTalkerReasoner,
    selfEchoDetector: () => selfEchoDetector,
    sayWord,
    activeReplySignal: () => activeReplyAbort?.signal ?? null,
    delegateTalkerReasonerTool: talkerStreaming.delegateTalkerReasonerTool,
    lastTalkerDelegation: talkerStreaming.getLastTalkerAutoDelegation,
    talkerReasonerStatus: talkerStreaming.talkerReasonerStatus,
    lastOmniEarStatus: talkerStreaming.getLastOmniEarSnapshot,
    processStreamingMicFrame,
    fillerCache: () => fillerCache,
    designedVoices: () => designedVoices,
    fullVoiceReady: () => fullVoiceReady,
    lastBargeIn: () => lastBargeInSnapshot,
    captureSpatialForTurn,
    beginShutdown,
    releaseIdleMemory,
    yieldForGame,
    resumeAfterGame,
    dispose,
    repair: repairSurface.repair,
  };
}
