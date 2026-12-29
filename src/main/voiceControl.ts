import { performance } from "node:perf_hooks";
import type { Config } from "../core/config.ts";
import {
  ControlSeparationController,
  type ControlDispatchReceipt,
} from "../core/controlSeparation.ts";
import {
  warmFastVoiceEarcons,
  type FastVoiceTimerManager,
} from "../core/fastVoiceCommands.ts";
import type { FastFollowUps } from "../core/fastFollowUps.ts";
import type { GameWatch } from "../core/gameWatch.ts";
import type { GuidedCoach } from "../core/guidedCoach.ts";
import {
  HelperModelNotDownloadedError,
  isHelperModelNotDownloaded,
  type HelperModelKey,
  type MayDownloadHelper,
} from "../core/helperModels.ts";
import { LANGUAGES } from "../core/languages.ts";
import type { MissionInboxStore } from "../core/missionInbox.ts";
import {
  ReceiptBoundUtteranceBus,
} from "../core/receiptUtteranceBus.ts";
import type { ResourceGovernor } from "../core/resourceGovernor.ts";
import {
  isPauseOnlySentinelAbortReason,
  isSpeechOnlySentinelAbortReason,
} from "../core/sentinelPlane.ts";
import {
  SpatialContextBinder,
  type SpatialContext,
} from "../core/spatialBinding.ts";
import {
  BargeInController,
  type BargeInEvent,
} from "../core/voice/aec.ts";
import type {
  Aec3EchoCanceller,
  PolyphaseFirDecimator,
} from "../core/voice/aec3.ts";
import type { ProsodyHints, VoiceBackend } from "../core/voice/backend.ts";
import type { CallHushingMonitor } from "../core/voice/callHushing.ts";
import type { UserVocalTone } from "../core/voice/expressiveAudio.ts";
import type {
  Listener,
  ListenerUtteranceAudioStats,
  MoonshineV2StreamingGate,
  SmartTurnV3EndpointDetector,
} from "../core/voice/listener.ts";
import { configuredVoice } from "../core/voice/daemonVoice.ts";
import { ExpressiveGpuTtsBackend } from "../core/voice/expressiveGpuTts.ts";
import { OnnxVoice } from "../core/voice/onnxVoice.ts";
import { ReadBackMemory } from "../core/voice/readBack.ts";
import { SelfEchoDetector } from "../core/voice/selfEcho.ts";
import { correctTranscript, type VocabularyEntry } from "../core/vocabulary.ts";
import { SelfEcho } from "../core/voice/selfEchoWords.ts";
import { SettledReply, settledText, type SettledStretch } from "../core/voice/settledReply.ts";
import type { Speaker, SpeakerAudioOnsetEvent } from "../core/voice/speaker.ts";
import { SentenceSplitter } from "../core/voice/speechText.ts";
import type {
  SpeculativePrefetchKind,
  SpeculativeReadOnlyPrefetcher,
  StreamingVoiceCascade,
  StreamingVoiceMicStepResult,
} from "../core/voice/streamingVoiceCascade.ts";
import type {
  BrainEvent,
  Mood,
  VoiceEvent,
  VoiceHoldRelease,
  VoicePlaybackAck,
} from "../shared/ipc.ts";
import type {
  CallHushingSignal,
  CallHushingState,
  SmartTurnConfigureRequest,
  SmartTurnStatusView,
} from "../shared/nativeVoiceIpc.ts";
import { speakingVoice, voiceLanguageNote } from "../shared/voiceNames.ts";
import { handleVoiceBrainEvent } from "./voice/brainEventSpeech.ts";
import { DesktopDuplexSpeechChannel } from "./voice/desktopDuplexBridge.ts";
import {
  buildCharacterVoicedFillerPhrases,
  computeProsodyModulation,
  FILLER_ABORT_CROSSFADE_MS,
  forwardedCuePlayer,
  isLateNightHour,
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
import {
  createUtterancePcmBuffer,
  feedAudioFrame,
  runStreamingMicFrame,
} from "./voiceControl/audioFeedAndCascade.ts";
import {
  releaseVoiceIdleMemory,
  resumeVoiceAfterGame,
  yieldVoiceForGame,
} from "./voiceControl/lifecycle.ts";
import {
  applySmartTurnPatch,
  createFillerAndWordPlayer,
  readSmartTurnStatus,
} from "./voiceControl/smartTurnAndFillers.ts";
import type {
  BargeInSnapshot,
  VoiceController,
  VoiceControllerDeps,
} from "./voiceControl/types.ts";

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
  type BargeInSnapshot,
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
  type VoiceController,
  type VoiceControllerDeps,
  type VoicedFillerKind,
};

/**
 * Everything about speaking and listening in the main process: the voice backends,
 * wake-word windowing, interruption (barge-in), and audio frames from the renderer.
 */

const CONVERSATION_WINDOW_MS = 25_000;

/** How often it is looked at whether her next clause still comes, once playback ran empty. */
const GAP_LOOK_MS = 125;
/** A clause that takes longer than this to make is not waited for: she counts as silent. */
const LONGEST_GAP_MS = 20_000;
/** How long her voice is still in the room after the last sample played: wireless speakers are late. */
const ECHO_LINGERS_MS = 250;
/**
 * With her name required, how long a conversation may run on follow-ups alone. Without a
 * limit, a television talking after one exchange would keep being answered for ever.
 */
const NAMELESS_FOLLOW_UPS_MS = 90_000;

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
  /** Her audio was cut off by us, so the window's next "nothing left" is no natural end. */
  let silenced = false;
  let gapWatch: ReturnType<typeof setInterval> | null = null;
  let echoCover: ReturnType<typeof setTimeout> | null = null;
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
  let hasEmittedAudioForTurn = false;
  /** Whether this reply's long read has had its one soft earcon. */
  let waitingEarconPlayed = false;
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
  const pcmBuffer = createUtterancePcmBuffer();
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
  /** Decides what of a reply may be said, before anything is cut into sentences or cleaned. */
  const busReply = new SettledReply({ keepsOwnTags: true });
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

  const takeBusReplyText = (settled: readonly SettledStretch[]): void => {
    const written = settled.map((stretch) => stretch.raw).join("");
    if (!written) return;
    if (activeVoiceBusTurnId) {
      utteranceBus.recordTurnMilestone(activeVoiceBusTurnId, { firstLlmTokenAtMs: busNowMs() });
    }
    speaker?.noteReplyText(written);
    if (desktopDuplexChannel.hasActiveVerifiedIncrementalStream()) {
      // As written: its tool barrier has to see the tool calls that are not said.
      desktopDuplexChannel.pushVerifiedIncrementalDelta(written);
      return;
    }
    for (const sentence of busSentenceSplitter.push(settledText(settled))) {
      emitGatedReplySentence(sentence);
    }
  };

  const flushBusPendingReplyText = (): void => {
    takeBusReplyText(busReply.end());
    if (desktopDuplexChannel.hasActiveVerifiedIncrementalStream()) {
      void desktopDuplexChannel.flushVerifiedIncrementalStream();
    }
    for (const sentence of busSentenceSplitter.flush()) {
      emitGatedReplySentence(sentence);
    }
    busSentenceSplitter = createBusSentenceSplitter();
  };

  const resetBusTextBuffers = (): void => {
    busReply.reset();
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
    if (
      out.type === "addressed" ||
      (out.type === "state" && out.state === "hearing" && out.forHer === true)
    ) {
      deps.onSpeechForHer?.();
      if (deps.config.value.voice.speak !== "never") wakeVoice();
    }
    deps.sendToWindow("voice:event", out);
  }

  // Put away after a quiet while, the light voice takes about a second to come back, a designed one
  // about twenty. Of that it saves what passes until the first words are there: nothing for an
  // answer that comes at once, all of it for one that is thought about. In a game it waits until it
  // is needed.
  function wakeVoice(): void {
    const voice = voiceBackend;
    if (!voice?.supports(deps.config.value.language) || voiceMuted) return;
    if (gameModeActive || deps.isGameModeActive?.() === true) return;
    let woken: Promise<void> | undefined;
    if (voice instanceof ExpressiveGpuTtsBackend) woken = voice.wake();
    else if (voice instanceof OnnxVoice) woken = voice.warm({ primeInference: true });
    // One that does not load is told of by the sentence that needs it.
    void woken?.catch(() => undefined);
  }

  /** He is about to write to her. Only then is it known that she will speak the answer. */
  function messageComing(): void {
    const { voice, handsOff } = deps.config.value;
    if (voice.speak === "always" && handsOff !== true) wakeVoice();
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

  const fillerPlayer = createFillerAndWordPlayer({
    config: deps.config,
    fillerCache,
    selfEcho,
    selfEchoDetector,
    voicedGraceMs,
    nowMs,
    currentProsody,
    sendVoice,
    isVoiceMuted: () => voiceMuted,
    isSpeakThisReply: () => speakThisReply,
    isHasEmittedAudioForTurn: () => hasEmittedAudioForTurn,
    isSpeakerPlaying: () => speakerPlaying,
    isExplicitPushToTalk: () => explicitPushToTalk,
    getCallHushingSignalState: () => callHushingSignalState,
    getSpeaker: () => speaker,
    getVoiceBackend: () => voiceBackend,
  });
  const {
    cancelVoicedActivityFiller,
    playMicroFiller,
    playVoicedFiller,
    scheduleVoicedActivityFiller,
    fitFillersTo,
    isListenEcho,
    sayWord,
  } = fillerPlayer;

  /** Her audio stops now; what she had still to say is not touched (paused or not). */
  function silenceNow(): void {
    silenced = true;
    cancelVoicedActivityFiller();
    fillerPlayer.setActiveFillerEndMs(0);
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
      fillerPlayer.getActiveFillerEndMs() > nowMs() ||
      activeVoiceBusTurnId !== null ||
      activeTalkerTurnId !== null ||
      pendingAudioTurnIds.size > 0;
    holdState.cancelCalledTimer();
    resetBusTextBuffers();
    // Also for the rest of this reply: text still arriving after a stop must stay unspoken.
    speakThisReply = false;
    trackTts = false;
    forgetPlaybackTimers();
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
    pcmBuffer.clear();
  }

  function takeUtteranceTonePcm(): Float32Array {
    return pcmBuffer.take();
  }

  function setExplicitPushToTalk(active: boolean): void {
    explicitPushToTalk = active;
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
      fillerPlayer.getActiveFillerEndMs() > nowMs();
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
      (voiceBackend instanceof OnnxVoice || voiceBackend instanceof ExpressiveGpuTtsBackend) &&
        voiceBackend.modelsMissing().length === 0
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
        const { language } = deps.config.value;
        const textOnly = voiceLanguageNote(currentVoice(), {
          code: language,
          label: LANGUAGES[language].label,
        });
        if (!canSpeak && textOnly) {
          sendVoice({ type: "error", message: `She can hear you. ${textOnly}` });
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
      getActiveFillerEndMs: fillerPlayer.getActiveFillerEndMs,
      setActiveFillerEndMs: fillerPlayer.setActiveFillerEndMs,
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
      setPendingVadTrimmedAudio: pcmBuffer.setPendingVadTrimmedAudio,
      getPendingVadTrimmedAudio: pcmBuffer.getPendingVadTrimmedAudio,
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

  const currentVoice = (): string =>
    speakingVoice({
      voices: designedVoices,
      designedVoicesReady: fullVoiceReady,
      voiceEngine: deps.config.value.voice.engine === "full" ? "full" : "light",
      voiceDesign: deps.config.value.voice.design,
    });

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
    feedAudioFrame(
      {
        isListening: () => listening,
        isMicMuted: () => micMuted,
        isSpeakerPlaying: () => speakerPlaying || echoCover !== null,
        incrementAudioBlocks: () => {
          debugAudioBlocks += 1;
        },
        getActiveDecimator: () => activeDecimator,
        setActiveDecimator: (dec) => {
          activeDecimator = dec;
        },
        getActiveAec3: () => activeAec3,
        getActiveAec3RefRing: () => activeAec3RefRing,
        legacyAec,
        legacyRefRing,
        selfEchoDetector,
        utteranceBus,
        pcmBuffer,
        getListener: () => listener,
      },
      payload,
    );
  }

  async function processStreamingMicFrame(
    samples: Float32Array,
    options: {
      sampleRate?: number;
      vadProbability?: number;
      prefetchKindHint?: SpeculativePrefetchKind;
    } = {},
  ): Promise<StreamingVoiceMicStepResult | null> {
    return runStreamingMicFrame(
      {
        isListening: () => listening,
        isMicMuted: () => micMuted,
        isHandsOff: () => deps.config.value.handsOff === true,
        isScreenLocked: () => deps.isScreenLocked?.() === true,
        getStreamingCascade: () => activeStreamingCascade,
        pcmBuffer,
        handleUtterance,
      },
      samples,
      options,
    );
  }

  function forgetPlaybackTimers(): void {
    if (gapWatch !== null) clearInterval(gapWatch);
    if (echoCover !== null) clearTimeout(echoCover);
    gapWatch = null;
    echoCover = null;
  }

  /** What tells her own voice from his is put away: nothing of hers is in the room any more. */
  function endEchoCover(): void {
    listener?.setGuarded(false);
    selfEchoDetector.clearAudioRef();
    legacyAec?.reset();
    legacyRefRing?.clear();
    activeAec3?.reset();
    activeAec3RefRing?.clear();
  }

  /** The window says her audio began, or that it has nothing left to play. */
  function setSpeakerPlaying(speaking: boolean): void {
    forgetPlaybackTimers();
    if (speaking || !speakerPlaying || !speaker?.moreComing) {
      playbackChanged(speaking);
      return;
    }
    // Playback ran empty while her next clause is being made. She has not finished: for the
    // echo canceller, the guard and the turn she is still speaking, until nothing more comes.
    let looks = 0;
    let quietLooks = 0;
    gapWatch = setInterval(() => {
      looks += 1;
      // Two looks, because a clip handed to the window is no longer coming and not yet playing.
      quietLooks = speaker?.moreComing ? 0 : quietLooks + 1;
      if (quietLooks < 2 && looks * GAP_LOOK_MS < LONGEST_GAP_MS) return;
      forgetPlaybackTimers();
      playbackChanged(false);
    }, GAP_LOOK_MS);
    gapWatch.unref?.();
  }

  function playbackChanged(speaking: boolean): void {
    speakerPlaying = speaking;
    if (speaking) {
      silenced = false;
      listener?.setGuarded(true);
    } else if (silenced) {
      endEchoCover();
    } else {
      echoCover = setTimeout(() => {
        echoCover = null;
        endEchoCover();
      }, ECHO_LINGERS_MS);
      echoCover.unref?.();
    }
    selfEchoDetector.notePlaybackState(speaking, nowMs());
    if (speaking) {
      interruptedForCurrentSpeech = false;
    } else {
      interruptedForCurrentSpeech = false;
      speaker?.clearPlaybackState();
      // A drain, often the gap between two sentences: only what already played is closed.
      selfEcho.playbackIdle();
      bargeIn.endSpeaking();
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
        busReply,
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
        fitFillersTo,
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
        takeBusReplyText,
        wakeVoice,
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
    await releaseVoiceIdleMemory(speaker, voiceBackend);
  }

  async function yieldForGame(): Promise<void> {
    gameModeActive = true;
    stopSpeaking({ suppressBargeIn: true });
    await yieldVoiceForGame(voiceBackend);
  }

  async function resumeAfterGame(): Promise<void> {
    gameModeActive = false;
    resumeVoiceAfterGame(voiceBackend);
  }

  async function dispose(): Promise<void> {
    forgetPlaybackTimers();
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
    return readSmartTurnStatus({
      config: deps.config,
      activeStreamingCascade,
      activeEndpointDetector,
    });
  }

  function configureSmartTurn(patch: SmartTurnConfigureRequest): SmartTurnStatusView {
    return applySmartTurnPatch(patch, activeEndpointDetector, activeStreamingCascade, smartTurnStatus);
  }

  return {
    forgetReply: () => {
      readBack.forget();
      utteranceBus.forgetTurns();
    },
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
    speakingVoice: currentVoice,
    lastBargeIn: () => lastBargeInSnapshot,
    captureSpatialForTurn,
    beginShutdown,
    messageComing,
    releaseIdleMemory,
    yieldForGame,
    resumeAfterGame,
    dispose,
    repair: repairSurface.repair,
  };
}
