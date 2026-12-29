import type { BaseWindow } from "electron";
import type { DesktopApp } from "../../core/apps.ts";
import type { Brain } from "../../core/brain.ts";
import type { CompanionStateData } from "../../core/companionState.ts";
import type { ConfigStore } from "../../core/config.ts";
import type {
  ControlDispatchReceipt,
  ControlSeparationController,
} from "../../core/controlSeparation.ts";
import type { FastFollowUps } from "../../core/fastFollowUps.ts";
import type {
  FastVoiceAudioFrame,
  FastVoiceCommandContext,
  FastVoiceCommandResult,
  FastVoiceLatencyTelemetry,
  FastVoiceTimerManager,
} from "../../core/fastVoiceCommands.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type {
  CoachPractice,
  GuidedCoach,
  VoiceCommandHandlers,
} from "../../core/guidedCoach.ts";
import type { MissionInboxActionContext, MissionInboxStore } from "../../core/missionInbox.ts";
import type {
  AudioTaintContext,
  OmniAudioInputPayload,
  QuarantinedAudioTurn,
} from "../../core/omniAudioInput.ts";
import type { PracticeAction, PracticeRuns } from "../../core/practiceRun.ts";
import type {
  ReceiptBoundUtteranceBus,
  UtteranceBusTelemetrySnapshot,
} from "../../core/receiptUtteranceBus.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import type {
  SpatialContext,
  SpatialContextBinder,
  SpatialCoordinates,
} from "../../core/spatialBinding.ts";
import type {
  DelegatedToolCallOutcome,
  System2ToolExecutor,
  TalkerReasonerEligibility,
  TalkerReasonerOrchestrator,
} from "../../core/talkerReasoner.ts";
import type { BargeInController, NlmsEchoCanceller } from "../../core/voice/aec.ts";
import type { Aec3EchoCanceller, Aec3EchoCancellerOptions } from "../../core/voice/aec3.ts";
import type { VoiceBackend } from "../../core/voice/backend.ts";
import type { CallHushingMonitor } from "../../core/voice/callHushing.ts";
import type { UserVocalTone } from "../../core/voice/expressiveAudio.ts";
import type { StreamingTtsTierSelectionResult } from "../../core/voice/expressiveGpuTts.ts";
import type {
  Listener,
  MoonshineV2StreamingGate,
  SmartTurnV3EndpointDetector,
} from "../../core/voice/listener.ts";
import type { ReadBackMemory } from "../../core/voice/readBack.ts";
import type { SelfEchoDetector } from "../../core/voice/selfEcho.ts";
import type { SelfEcho } from "../../core/voice/selfEchoWords.ts";
import type { Speaker } from "../../core/voice/speaker.ts";
import type {
  SpeculativePrefetchKind,
  SpeculativeReadOnlyExecutor,
  SpeculativeReadOnlyPrefetcher,
  StreamingVoiceCascade,
  StreamingVoiceMicStepResult,
} from "../../core/voice/streamingVoiceCascade.ts";
import type { ThinkerTalkerDuplexCoordinator } from "../../core/voice/thinkerTalkerDuplex.ts";
import type {
  BrainEvent,
  HoldForWordsResult,
  HoldListenerState,
  VoiceEvent,
  VoiceHoldRelease,
  VoicePlaybackAck,
} from "../../shared/ipc.ts";
import type { MissionInboxActResult } from "../../shared/missionInbox.ts";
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
} from "../../shared/nativeVoiceIpc.ts";
import type { HearingTimeline } from "../hearingTimeline.ts";
import type { DesktopDuplexSpeechChannel } from "../voice/desktopDuplexBridge.ts";
import type {
  MicroFillerKind,
  VoiceMicroFillerCache,
  VoicedFillerKind,
} from "../voice/microFillerCache.ts";
import type { DesktopVoiceRepair } from "../voice/voiceRepairSurface.ts";
import type {
  OmniAudioEarRuntimeConfig,
  OmniEarRoutingSnapshot,
  StreamingVoiceRuntimeConfig,
  TalkerAutoDelegationSnapshot,
  TalkerBackchannelSnapshot,
  TalkerReasonerRuntimeConfig,
} from "../voice/voiceTalkerAndStreaming.ts";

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
  /** Words for her are being said now, before they are made out: her brain may be got ready. */
  onSpeechForHer?(): void;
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
  /** Her last reply was forgotten or erased: she can't be asked to read it out again. */
  forgetReply(): void;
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
  /** The voice he hears, as `voiceNames.ts` knows it. */
  speakingVoice(): string;
  lastBargeIn(): BargeInSnapshot | null;
  captureSpatialForTurn(): Promise<SpatialContext | null>;
  beginShutdown(): void;
  /** He is about to write to her: gets her voice ready if she will speak the answer. */
  messageComing(): void;
  releaseIdleMemory(): Promise<void>;
  yieldForGame(game: string): Promise<void>;
  resumeAfterGame(): Promise<void>;
  dispose(): Promise<void>;
  /** What her self-repair uses to look at, test and rebuild this voice and listener. */
  readonly repair: DesktopVoiceRepair;
}
