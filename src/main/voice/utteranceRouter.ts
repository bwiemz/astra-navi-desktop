import {
  classifyControlCommand,
  hasDisqualifyingControlModifier,
  type ControlDispatchReceipt,
  type ControlSeparationController,
} from "../../core/controlSeparation.ts";
import {
  actsOverReadOut,
  classifyVoiceCommandOwnership,
  parseFastVoiceCommand,
  tryHandleFastVoiceCommand,
  type FastVoiceTimerManager,
} from "../../core/fastVoiceCommands.ts";
import type { FastFollowUps } from "../../core/fastFollowUps.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import {
  dispatchVoiceCommand,
  type GuidedCoach,
  type VoiceCommandHandlers,
} from "../../core/guidedCoach.ts";
import type { LanguageCode } from "../../core/languages.ts";
import { createOmniAudioEnvelope, isOmniAudioCapableModel } from "../../core/llamaServerBackend.ts";
import type { MissionInboxStore } from "../../core/missionInbox.ts";
import {
  buildAudioTaintContext,
  scrubAudioBuffer,
  withLiveUtteranceOmniEar,
  type LiveUtteranceOmniEarOptions,
} from "../../core/omniAudioInput.ts";
import { TOOLS, toolVerdict } from "../../core/permissions.ts";
import {
  registerFastVoiceVerifiedReceipts,
  type ReceiptBoundUtteranceBus,
} from "../../core/receiptUtteranceBus.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import { withoutSecrets } from "../../core/secrets.ts";
import {
  isDeicticUtterance,
  type SpatialContext,
  type SpatialContextBinder,
} from "../../core/spatialBinding.ts";
import {
  detectDelegatableSpokenIntent,
  formatVerifiedDelegatedReply,
  type TalkerReasonerEligibility,
  type TalkerReasonerOrchestrator,
} from "../../core/talkerReasoner.ts";
import { evaluateWakeRoomGate } from "../../core/voice/aec.ts";
import type { ProsodyHints, VoiceBackend } from "../../core/voice/backend.ts";
import {
  classifyUserVocalTone,
  extractExpressiveCues,
  type UserVocalTone,
} from "../../core/voice/expressiveAudio.ts";
import type { ListenerUtteranceAudioStats } from "../../core/voice/listener.ts";
import { readBackAsk, type ReadBackMemory } from "../../core/voice/readBack.ts";
import type { SelfEchoDetector } from "../../core/voice/selfEcho.ts";
import { echoWords, type SelfEcho } from "../../core/voice/selfEchoWords.ts";
import type { Speaker } from "../../core/voice/speaker.ts";
import {
  inferSpeculativeReadOnlyKind,
  type SpeculativeReadOnlyPrefetcher,
} from "../../core/voice/streamingVoiceCascade.ts";
import { correctTranscript, type VocabularyEntry } from "../../core/vocabulary.ts";
import { afterWakeName } from "../../core/wakeName.ts";
import {
  herFullName,
  isNegatedCancelPhrase,
  isSpeechPhrase,
  isWorkPhrase,
  opensWithPhrase,
} from "../../shared/interruptionPhrases.ts";
import type { HoldListenerState, VoiceEvent, VoiceHoldRelease } from "../../shared/ipc.ts";
import type { CallHushingSignal } from "../../shared/nativeVoiceIpc.ts";
import type {
  BargeInSnapshot,
  OmniEarRoutingSnapshot,
  TalkerAutoDelegationSnapshot,
  TalkerBackchannelSnapshot,
  VoiceControllerDeps,
} from "../voiceControl.ts";
import {
  readVoiceRuntimeFlags,
  REF_SAMPLE_RATE,
  type MicroFillerKind,
  type VoicedFillerKind,
} from "./microFillerCache.ts";

export type UtteranceRoute =
  | "to-brain"
  | "answered-here"
  | "not-for-her"
  | "called"
  | "speech-phrase";

const CONVERSATION_WINDOW_MS = 25_000;
const SPATIAL_CAPTURE_FRESH_MS = 10_000;
const BARGE_IN_FRESH_MS = 60_000;

export interface UtteranceRouterContext {
  deps: VoiceControllerDeps;
  selfEcho: SelfEcho;
  selfEchoDetector: SelfEchoDetector;
  readBack: ReadBackMemory;
  utteranceBus: ReceiptBoundUtteranceBus;
  pendingPermissionIds: Set<string>;
  nowMs: () => number;
  busNowMs: () => number;
  incrementRoutingUtterances: () => void;
  cancelCalledTimer: () => void;
  reportListener: (state: HoldListenerState) => void;
  isListening: () => boolean;
  getCallHushingSignalState: () => CallHushingSignal;
  nameRequired: () => boolean;
  isExplicitPushToTalk: () => boolean;
  notForHer: () => UtteranceRoute;
  isListenEcho: (text: string, speechStartAt: number | undefined) => boolean;
  correctedEchoCopy: (text: string) => string | null;
  commandAsHeard: (text: string) => Promise<boolean>;
  conversationOpen: () => boolean;
  setLastNamedAt: (ts: number) => void;
  setConversationOpenUntil: (ts: number) => void;
  sendVoice: (event: VoiceEvent) => void;
  clearUtterancePcm: () => void;
  isVoiceMuted: () => boolean;
  playVoicedFiller: (kind: VoicedFillerKind) => boolean;
  playMicroFiller: (kind: MicroFillerKind) => boolean;
  isSpeakerPlaying: () => boolean;
  getSpeaker: () => Speaker | null;
  getVoiceBackend: () => VoiceBackend | null;
  stopSpeaking: (options?: {
    preserveActiveTurn?: boolean;
    suppressBargeIn?: boolean;
    bargeInReason?: string;
  }) => void;
  resumeSpeaking: () => void;
  heldNow: () => boolean;
  answeredWithoutBrain: (said: string, how: VoiceHoldRelease | null) => void;
  takeUtteranceTonePcm: () => Float32Array;
  setLastSpeechInputEndedAtMs: (ts: number) => void;
  resolveFastVoiceTimers: () => FastVoiceTimerManager | null;
  resolveFastFollowUps: () => FastFollowUps | null;
  practiceTakes: (
    said: string,
    isFast: boolean,
    isAttached: boolean,
    isDryRun: boolean,
  ) => Promise<boolean>;
  resolveGuidedCoach: () => GuidedCoach | null;
  setListening: (on: boolean) => void;
  endPracticeAsStopped: (isAttached: boolean) => void;
  resolveControlSeparation: () => ControlSeparationController;
  setLastControlReceiptState: (receipt: ControlDispatchReceipt) => void;
  resolveMissionInbox: () => MissionInboxStore | null;
  resolveGameWatch: () => Pick<GameWatch, "current"> | null;
  canEmitHereAudio: (isLocked: boolean) => boolean;
  canSpeakHere: (isLocked: boolean) => boolean;
  setMuted: (state: { mic?: boolean; voice?: boolean }) => void;
  currentProsody: () => ProsodyHints;
  nextVoiceBusTurnId: () => string;
  speakReadOut: (line: string) => void;
  getPendingSpatialPromise: () => Promise<SpatialContext | null> | null;
  setPendingSpatialPromise: (p: Promise<SpatialContext | null> | null) => void;
  getPendingSpatialContext: () => SpatialContext | null;
  setPendingSpatialContext: (ctx: SpatialContext | null) => void;
  incrementSpatialCaptureGen: () => void;
  takeLastBargeInSnapshot: () => BargeInSnapshot | null;
  vocabularyNow: () => readonly VocabularyEntry[];
  languageNow: () => LanguageCode;
  resolveSpatialBinder: () => SpatialContextBinder;
  ensureTalkerReasoner: () => {
    orchestrator: TalkerReasonerOrchestrator | null;
    eligibility: TalkerReasonerEligibility;
  };
  getActivePrefetcher: () => SpeculativeReadOnlyPrefetcher | null;
  setLastUserVocalTone: (tone: UserVocalTone) => void;
  getActiveTalkerTurnId: () => string | null;
  setActiveTalkerTurnId: (id: string | null) => void;
  nextTalkerTurnSeq: () => number;
  getActiveVoiceBusTurnId: () => string | null;
  setActiveVoiceBusTurnId: (id: string | null) => void;
  trackPendingAudioTurn: (turnId: string) => void;
  setActiveTurnSpeechInputEndedAtMs: (ts: number | null) => void;
  setLastTalkerBackchannel: (snap: TalkerBackchannelSnapshot) => void;
  setLastTalkerAutoDelegation: (snap: TalkerAutoDelegationSnapshot) => void;
  setSpeakThisReply: (on: boolean) => void;
  setTrackTts: (on: boolean) => void;
  resolveResourceGovernor: () => ResourceGovernor | null;
  resolveCoResidentBrainParamsB: () => number | undefined;
  setLastOmniEarSnapshot: (snap: OmniEarRoutingSnapshot) => void;
}

export async function routeVoiceUtterance(
  ctx: UtteranceRouterContext,
  text: string,
  sttMs?: number,
  audioStats?: ListenerUtteranceAudioStats,
  speechEndAt?: number,
  speechStartAt?: number,
): Promise<UtteranceRoute> {
  const { deps, selfEcho, selfEchoDetector, readBack, utteranceBus, pendingPermissionIds } = ctx;
  // Lowered where `onUtterance` hears the route (or the failure).
  ctx.incrementRoutingUtterances();
  ctx.cancelCalledTimer();
  ctx.reportListener("busy");
  if (!ctx.isListening()) return "not-for-her";
  const callHushingSignalState = ctx.getCallHushingSignalState();
  const explicitPushToTalk = ctx.isExplicitPushToTalk();
  // A-3b: During an active OS call (Discord, Zoom, Meet, Teams, etc.), automatically hush
  // always-listening / wake-word interruptions while still allowing explicit push-to-talk / click.
  if (callHushingSignalState.active && ctx.nameRequired() && !explicitPushToTalk) {
    return ctx.notForHer();
  }
  // Her own voice heard back through the mic is not his: dropped before anything routes it.
  const droppedAsWordEcho = (): UtteranceRoute => {
    console.log(`[voice] self-echo: dropped ${echoWords(text).length} words`);
    if (process.env["AI_CHAN_DEBUG"]) console.log(`[debug] self-echo: ${JSON.stringify(text)}`);
    return ctx.notForHer();
  };
  if (ctx.isListenEcho(text, speechStartAt) || selfEcho.isEcho(text, speechStartAt, speechEndAt)) {
    return droppedAsWordEcho();
  }
  if (
    !explicitPushToTalk &&
    selfEchoDetector.isSpokenEchoTranscript(text, ctx.nowMs(), speechStartAt).isSelfEcho
  ) {
    return ctx.notForHer();
  }
  const echoCopy = ctx.correctedEchoCopy(text);
  if (echoCopy !== null) {
    const copyWordEcho = selfEcho.isEcho(echoCopy, speechStartAt, speechEndAt);
    const copyEcho =
      copyWordEcho ||
      (!explicitPushToTalk &&
        selfEchoDetector.isSpokenEchoTranscript(echoCopy, ctx.nowMs(), speechStartAt).isSelfEcho);
    if (copyEcho && !(await ctx.commandAsHeard(text))) {
      return copyWordEcho ? droppedAsWordEcho() : ctx.notForHer();
    }
  }
  const overReadOut = selfEcho.startsInOutsideText(speechStartAt);
  if (process.env["AI_CHAN_DEBUG"]) console.log(`[debug] heard: ${JSON.stringify(text)}`);
  let said = text;
  if (ctx.nameRequired()) {
    let rest: string | null;
    if (audioStats && !ctx.conversationOpen()) {
      const gate = evaluateWakeRoomGate({
        text,
        otherNames: deps.config.value.voice.otherNames,
        characterName: deps.config.value.character.displayName,
        signalRms: audioStats.signalRms,
        noiseFloorRms: audioStats.noiseFloorRms,
        ...(audioStats.speakerCosine !== undefined
          ? { speakerCosine: audioStats.speakerCosine }
          : {}),
        ...(deps.minWakeSnrDb !== undefined ? { minSnrDb: deps.minWakeSnrDb } : {}),
      });
      if (!gate.accepted) return ctx.notForHer();
      rest = gate.remainder;
    } else {
      rest = afterWakeName(
        text,
        deps.config.value.voice.otherNames,
        deps.config.value.character.displayName,
      );
    }
    if (rest === null && !ctx.conversationOpen()) return ctx.notForHer();
    if (rest !== null) {
      const window = deps.mainWindow();
      if (window && !window.isVisible()) window.showInactive();
      ctx.setLastNamedAt(Date.now());
      ctx.setConversationOpenUntil(Date.now() + CONVERSATION_WINDOW_MS);
      ctx.sendVoice({ type: "addressed" });
      if (rest.length === 0) {
        ctx.clearUtterancePcm();
        ctx.sendVoice({ type: "heard", text, noReply: true });
        if (!ctx.isVoiceMuted() && deps.config.value.voice.speak !== "never") {
          const voicedPlayed = ctx.playVoicedFiller("wake-voiced");
          if (!voicedPlayed) {
            ctx.playMicroFiller("wake");
          }
        }
        return "called";
      }
      ctx.playMicroFiller("wake");
      said = rest;
    }
  }
  ctx.setConversationOpenUntil(Date.now() + CONVERSATION_WINDOW_MS);

  const herName = herFullName(deps.config.value.character);
  const speaker = ctx.getSpeaker();
  if ((ctx.isSpeakerPlaying() || speaker?.paused) && isSpeechPhrase(said, herName)) {
    ctx.clearUtterancePcm();
    ctx.stopSpeaking({ preserveActiveTurn: true, bargeInReason: "silence_voice" });
    ctx.answeredWithoutBrain(said, "words");
    return "speech-phrase";
  }
  if (
    !overReadOut &&
    ((ctx.heldNow() && isWorkPhrase(said, herName)) ||
      (speaker?.paused === true && isNegatedCancelPhrase(said, herName)))
  ) {
    ctx.clearUtterancePcm();
    if (speaker?.paused) ctx.resumeSpeaking();
    ctx.answeredWithoutBrain(said, "words");
    return "answered-here";
  }
  const voiceWasOut = ctx.isSpeakerPlaying() || speaker?.paused === true;
  const disqualifyingControlUtterance = hasDisqualifyingControlModifier(text);
  const controlWakeNames = [
    deps.config.value.character.displayName,
    ...deps.config.value.voice.otherNames,
  ].filter((name) => name.trim().length > 0);
  const preClassifiedSilence =
    !disqualifyingControlUtterance && !/\b(?:mute|unmute)\b/i.test(said)
      ? classifyControlCommand(said, { wakeNames: controlWakeNames })
      : null;
  const isActiveSilenceCommand =
    preClassifiedSilence?.kind === "silence_voice" &&
    (voiceWasOut || ctx.heldNow()) &&
    opensWithPhrase(
      afterWakeName(said, deps.config.value.voice.otherNames, herName) ?? said,
      preClassifiedSilence.matchedPhrase,
      herName,
    );
  if (speaker?.paused) {
    ctx.stopSpeaking(
      isActiveSilenceCommand
        ? { preserveActiveTurn: true, suppressBargeIn: true }
        : { suppressBargeIn: true },
    );
  }

  deps.hearing?.begin(speechEndAt !== undefined ? { speechEndAt } : {});
  deps.hearing?.mark("transcript", Date.now());
  const capturedPcm = ctx.takeUtteranceTonePcm();
  const utteranceEndedAtMs = ctx.busNowMs();
  ctx.setLastSpeechInputEndedAtMs(utteranceEndedAtMs);

  const isLocked = deps.isScreenLocked?.() === true;
  const isHandsOff = deps.config.value.handsOff === true;
  const isDryRun = deps.isDryRunMode?.() === true || deps.brain()?.isDryRunMode?.() === true;
  const isAttached =
    deps.isAttachedToDaemon?.() === true ||
    (deps.brain() === null && typeof deps.onSpokenSend === "function");
  const pendingApproval = pendingPermissionIds.size > 0 || deps.hasPendingApproval?.() === true;
  const timers = ctx.resolveFastVoiceTimers();
  const followUps = ctx.resolveFastFollowUps();
  const rawParsedFast =
    parseFastVoiceCommand(said) ?? (overReadOut ? null : followUps?.read(said, timers)?.parsed) ?? null;
  const parsedFast =
    rawParsedFast?.kind === "stop" && disqualifyingControlUtterance ? null : rawParsedFast;
  const fastOwnership = parsedFast ? classifyVoiceCommandOwnership(parsedFast) : null;
  const stopWord = parsedFast?.kind === "stop";
  const hereRelease: VoiceHoldRelease | null = stopWord ? null : "answered-here";

  if (parsedFast && fastOwnership && isLocked && !fastOwnership.allowedWhenScreenLocked) {
    deps.hearing?.setRoute("fast");
    ctx.answeredWithoutBrain(said, hereRelease);
    return "answered-here";
  }

  const actingFast =
    parsedFast !== null && overReadOut && !actsOverReadOut(parsedFast) ? null : parsedFast;

  const routeFastToAttachedDaemon =
    actingFast !== null &&
    fastOwnership !== null &&
    isAttached &&
    fastOwnership.owner === "daemon_service" &&
    (!fastOwnership.requiresDesktopLocalHook ||
      (actingFast.kind === "hands_off" && !deps.voiceCommandHandlers?.setHandsOff));

  if (!overReadOut && (await ctx.practiceTakes(said, rawParsedFast !== null, isAttached, isDryRun))) {
    deps.hearing?.setRoute("fast");
    ctx.answeredWithoutBrain(said, "answered-here");
    return "answered-here";
  }

  const activeCoach = ctx.resolveGuidedCoach();
  const coachActive = activeCoach?.getSession()?.active === true;
  const skipDispatchForFast = routeFastToAttachedDaemon || (isDryRun && parsedFast !== null);
  if (!skipDispatchForFast) {
    const handlersHere: VoiceCommandHandlers = {
      ...(activeCoach && coachActive
        ? {
            coachNext: () => activeCoach.nextStep(),
            coachPrev: () => activeCoach.prevStep(),
            coachRepeat: () => activeCoach.repeatStep(),
            coachStop: () => activeCoach.stop(),
          }
        : {}),
      ...(parsedFast?.kind === "mute" ? {} : { stopListening: () => ctx.setListening(false) }),
      setHandsOff: (enabled) => {
        if (isLocked && !enabled) return;
        return deps.config.update({ handsOff: enabled });
      },
      ...deps.voiceCommandHandlers,
    };
    const setHandsOffHere = handlersHere.setHandsOff;
    const commandHandlers: VoiceCommandHandlers = setHandsOffHere
      ? {
          ...handlersHere,
          setHandsOff: (enabled) => {
            if (enabled) ctx.endPracticeAsStopped(isAttached);
            return setHandsOffHere(enabled);
          },
        }
      : handlersHere;
    const overReadOutMatch = overReadOut
      ? await dispatchVoiceCommand(said, commandHandlers, { dryRun: true })
      : null;
    const mayDispatch =
      overReadOutMatch === null ||
      !overReadOutMatch.matched ||
      (overReadOutMatch.command !== undefined && actsOverReadOut(overReadOutMatch.command));
    const cmdResult = mayDispatch
      ? await dispatchVoiceCommand(said, commandHandlers, { dryRun: isDryRun })
      : null;
    if (cmdResult?.handled) {
      deps.hearing?.setRoute("fast");
      ctx.answeredWithoutBrain(said, hereRelease);
      return "answered-here";
    }
  }

  if (isDryRun && stopWord && ctx.heldNow()) {
    deps.interruptBrain();
    ctx.stopSpeaking();
    deps.hearing?.setRoute("fast");
    ctx.answeredWithoutBrain(said, null);
    return "answered-here";
  }

  const isExplicitMuteToggle = parsedFast?.kind === "mute" && /\b(?:mute|unmute)\b/i.test(said);
  const classified =
    isExplicitMuteToggle || disqualifyingControlUtterance
      ? null
      : classifyControlCommand(said, { wakeNames: controlWakeNames });
  const controlCmd =
    classified?.kind === "silence_voice" &&
    !(
      (voiceWasOut || ctx.heldNow()) &&
      opensWithPhrase(
        afterWakeName(said, deps.config.value.voice.otherNames, herName) ?? said,
        classified.matchedPhrase,
        herName,
      )
    )
      ? null
      : classified;
  if (controlCmd && (!overReadOut || controlCmd.kind === "silence_voice")) {
    const sep = ctx.resolveControlSeparation();
    if (controlCmd.kind === "silence_voice") {
      const receipt = await sep.silenceVoice(controlCmd.matchedPhrase);
      ctx.stopSpeaking({ preserveActiveTurn: true, bargeInReason: "silence_voice" });
      ctx.setLastControlReceiptState(receipt);
      deps.onControlCommandReceipt?.(receipt);
      deps.hearing?.setRoute("fast");
      ctx.answeredWithoutBrain(said, "answered-here");
      return "answered-here";
    }
    if (controlCmd.kind === "pointer_takeover") {
      const endHeldWork = ctx.heldNow();
      if (endHeldWork) {
        deps.interruptBrain();
        ctx.stopSpeaking();
      }
      if (!isDryRun) {
        ctx.endPracticeAsStopped(isAttached);
        const receipt = await sep.pointerTakeover("voice_command", {
          reason: controlCmd.matchedPhrase,
          alsoSilenceVoice: controlCmd.alsoSilenceVoice,
          stopHands: async () => (await deps.holdHands?.(true)) === true,
        });
        if (controlCmd.alsoSilenceVoice) {
          ctx.stopSpeaking({ preserveActiveTurn: true, bargeInReason: "pointer_takeover_silence" });
        }
        ctx.setLastControlReceiptState(receipt);
        deps.onControlCommandReceipt?.(receipt);
        if (deps.holdHands && !receipt.handsStopped) {
          ctx.sendVoice({
            type: "error",
            message:
              'She could not hold her hands back, so she may still use your mouse and keyboard. To stop her, say "hands off" or switch on "Hands off the controls" in the tray menu.',
          });
        }
      }
      deps.hearing?.setRoute("fast");
      ctx.answeredWithoutBrain(said, endHeldWork ? null : "answered-here");
      return "answered-here";
    }
    if (controlCmd.kind === "cancel_task") {
      let cancelled = false;
      if (!isDryRun) {
        ctx.endPracticeAsStopped(isAttached);
        if (pendingApproval || isLocked) {
          ctx.stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
        } else {
          const receipt = await sep.cancelTask(controlCmd.matchedPhrase);
          deps.interruptBrain();
          ctx.stopSpeaking({ bargeInReason: "cancel_task" });
          const inbox = ctx.resolveMissionInbox();
          if (inbox) {
            await inbox.act({ action: "stop" }, { source: "voice" }).catch(() => undefined);
          } else if (isAttached && deps.stopAttachedTask) {
            await deps.stopAttachedTask({ source: "voice" }).catch(() => undefined);
          }
          ctx.setLastControlReceiptState(receipt);
          deps.onControlCommandReceipt?.(receipt);
          cancelled = true;
        }
      }
      deps.hearing?.setRoute("fast");
      ctx.answeredWithoutBrain(said, cancelled ? null : "answered-here");
      return "answered-here";
    }
  }

  if (
    routeFastToAttachedDaemon &&
    actingFast?.kind === "hands_off" &&
    actingFast.enabled &&
    !isDryRun
  ) {
    ctx.endPracticeAsStopped(isAttached);
  }

  if (actingFast && !routeFastToAttachedDaemon) {
    const blockedMutation =
      !isDryRun &&
      ((actingFast.kind === "undo" && (isHandsOff || pendingApproval)) ||
        (actingFast.kind === "timer" && fastOwnership?.mutating === true && pendingApproval));
    if (blockedMutation) {
      deps.hearing?.setRoute("fast");
      ctx.answeredWithoutBrain(said, hereRelease);
      return "answered-here";
    }

    const inboxWithheld = isLocked || (pendingApproval && actingFast.kind !== "task_status");
    const missionInbox = inboxWithheld ? null : ctx.resolveMissionInbox();
    const stopTaskElsewhere =
      !inboxWithheld && missionInbox === null && isAttached ? deps.stopAttachedTask : undefined;
    const gameWatch = ctx.resolveGameWatch();
    const buildWatch = deps.buildWatch?.() ?? null;
    const standingOrders = deps.standingOrders?.() ?? null;
    const canEmitFastAudio = ctx.canEmitHereAudio(isLocked);
    const canSpeakFastReply = ctx.canSpeakHere(isLocked);
    if (actingFast.kind === "stop" && !isDryRun) ctx.endPracticeAsStopped(isAttached);

    deps.hearing?.arm();
    const fastResult = await tryHandleFastVoiceCommand(said, {
      source: "voice",
      dryRun: isDryRun,
      ...(overReadOut ? { overReadOut: true } : {}),
      nowMs: Date.now,
      ...(speechEndAt !== undefined ? { eosAtMs: speechEndAt } : {}),
      isScreenLocked: () => isLocked,
      setHandsOff: (enabled) => {
        if (isLocked && !enabled) return;
        if (enabled) ctx.endPracticeAsStopped(isAttached);
        if (deps.voiceCommandHandlers?.setHandsOff) {
          return deps.voiceCommandHandlers.setHandsOff(enabled);
        }
        return deps.config.update({ handsOff: enabled });
      },
      timers,
      followUps,
      missionInbox,
      ...(stopTaskElsewhere ? { stopTaskElsewhere } : {}),
      gameWatch,
      buildWatch,
      standingOrders,
      marks: deps.marks?.() ?? null,
      setMuted: (muted, target) => {
        ctx.setMuted({
          ...(target === "mic" || target === "all" ? { mic: muted } : {}),
          ...(target === "voice" || target === "all" ? { voice: muted } : {}),
        });
        deps.rebuildTrayMenu();
      },
      stopSpeaking: () => {
        if (!ctx.heldNow() && (pendingApproval || isLocked)) {
          ctx.stopSpeaking({ preserveActiveTurn: true, bargeInReason: "silence_voice" });
        } else {
          ctx.stopSpeaking({ bargeInReason: "voice_stop" });
        }
      },
      interruptTurn: () => {
        if (ctx.heldNow() || (!pendingApproval && !isLocked)) {
          deps.interruptBrain();
        }
      },
      policyContext: () =>
        deps.brain()?.standingPolicy?.() ?? {
          workspace: process.cwd(),
          handsOff: isHandsOff,
        },
      checkAppPermission: async (targetApp) => {
        if (isLocked) {
          return { decision: "refuse", reason: "The screen is locked." };
        }
        if (isHandsOff) {
          return { decision: "refuse", reason: "Hands-off mode is enabled." };
        }
        if (pendingApproval) {
          return {
            decision: "ask",
            reason: "An approval request is already waiting for your decision.",
          };
        }
        if (deps.fastVoice?.checkAppPermission) {
          return deps.fastVoice.checkAppPermission(targetApp);
        }
        const policy = deps.brain()?.standingPolicy?.() ?? {
          workspace: process.cwd(),
          handsOff: isHandsOff,
        };
        const verdict = await toolVerdict(TOOLS.openApp, { id: targetApp.id }, policy);
        return verdict.decision === "allow"
          ? { decision: "allow" }
          : { decision: "ask", reason: verdict.reason };
      },
      ...(deps.fastVoice?.listApps ? { listApps: deps.fastVoice.listApps } : {}),
      ...(deps.fastVoice?.openApp ? { openApp: deps.fastVoice.openApp } : {}),
      onAudioFrame: (frame) => {
        deps.fastVoice?.onAudioFrame?.(frame);
        if (!canEmitFastAudio) return;
        deps.hearing?.mark("firstCue", Date.now());
        ctx.sendVoice({
          type: "audio",
          samples: frame.samples,
          sampleRate: frame.sampleRate,
          cues: extractExpressiveCues(frame.samples, frame.sampleRate),
          gainScale: ctx.currentProsody().gainScale,
          isFiller: true,
        });
      },
      speakShortPhrase: (reply) => {
        const activeSpeaker = ctx.getSpeaker();
        if (!canSpeakFastReply || ctx.isVoiceMuted() || !activeSpeaker) return;
        const fastTurnId = ctx.nextVoiceBusTurnId();
        utteranceBus.beginTurn(fastTurnId);
        const verifiedOutcomes =
          actingFast.kind === "task_status"
            ? ctx.resolveMissionInbox()?.whereWereWe().verified
            : undefined;
        registerFastVoiceVerifiedReceipts(utteranceBus, {
          turnId: fastTurnId,
          sessionId: "desktop-voice-fast",
          commandKind: actingFast.kind,
          utterance: said,
          ok: true,
          dryRun: isDryRun,
          reply,
          verifiedOutcomes,
        });
        const decision = utteranceBus.emitChunk({
          turnId: fastTurnId,
          text: reply,
          speechInputEndedAtMs: utteranceEndedAtMs,
          textDispatchedAtMs: ctx.busNowMs(),
        });
        if (decision.emitted && decision.text) {
          ctx.trackPendingAudioTurn(fastTurnId);
          activeSpeaker.say(decision.text, { turnId: fastTurnId });
        }
        utteranceBus.finalizeTurn(fastTurnId);
      },
      ...(deps.fastVoice?.onTelemetry ? { onTelemetry: deps.fastVoice.onTelemetry } : {}),
    });

    if (!fastResult.matched) {
      deps.hearing?.disarm();
    } else {
      deps.hearing?.setRoute("fast");
      deps.fastVoice?.onResult?.(fastResult);
      if (isAttached && !isDryRun && !overReadOut) deps.clearAttachedFollowUps?.();
      ctx.answeredWithoutBrain(said, hereRelease);
      return "answered-here";
    }
  }

  const readBackWant = parsedFast === null ? readBackAsk(said) : null;
  if (readBackWant !== null && isLocked) {
    deps.hearing?.setRoute("fast");
    ctx.answeredWithoutBrain(said, "answered-here");
    return "answered-here";
  }
  const readOut =
    readBackWant === null ? null : readBack.lineFor(readBackWant, deps.config.value.language);
  if (readOut !== null) {
    ctx.stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
    if (ctx.canSpeakHere(isLocked)) {
      deps.hearing?.arm();
      ctx.speakReadOut(readOut);
    }
    deps.hearing?.setRoute("fast");
    ctx.answeredWithoutBrain(said, "answered-here");
    return "answered-here";
  }

  const deictic = !routeFastToAttachedDaemon && isDeicticUtterance(said);
  let spatial: SpatialContext | null = null;
  if (deictic) {
    const pendingSpatialPromise = ctx.getPendingSpatialPromise();
    if (pendingSpatialPromise) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const raced = await Promise.race([
          pendingSpatialPromise,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), 800);
          }),
        ]);
        if (raced) ctx.setPendingSpatialContext(raced);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
      ctx.setPendingSpatialPromise(null);
    }
    spatial = ctx.getPendingSpatialContext();
    ctx.setPendingSpatialContext(null);
    ctx.incrementSpatialCaptureGen();
  } else {
    ctx.incrementSpatialCaptureGen();
    ctx.setPendingSpatialPromise(null);
    ctx.setPendingSpatialContext(null);
  }

  const now = Date.now();
  const barge = ctx.takeLastBargeInSnapshot();

  const fixed =
    overReadOut || routeFastToAttachedDaemon
      ? null
      : correctTranscript(said, ctx.vocabularyNow(), ctx.languageNow());
  const heardFixed = fixed?.changed === true ? fixed : null;
  const pointerContext =
    deictic && spatial && !spatial.stale && now - spatial.capturedAtMs <= SPATIAL_CAPTURE_FRESH_MS
      ? ctx.resolveSpatialBinder().formatForPrompt(spatial)
      : "";
  const messageFor = (words: string): string => {
    let message = words;
    if (!routeFastToAttachedDaemon && barge && now - barge.atMs <= BARGE_IN_FRESH_MS) {
      const heard = barge.heardText.replace(/\s+/g, " ");
      message = `[Interrupted mid-sentence at word ${barge.spokenWordOffset}; user heard: "${heard}"]\n${message}`;
    }
    return pointerContext ? `${message}\n${pointerContext}` : message;
  };
  const promptText = messageFor(heardFixed?.text ?? said);
  const heardRawMessage = heardFixed === null ? null : messageFor(said);

  const talkerAtStart = ctx.ensureTalkerReasoner();
  const autoIntent =
    talkerAtStart.orchestrator &&
    talkerAtStart.eligibility.allowed &&
    !isDryRun &&
    !isHandsOff &&
    !isLocked &&
    !pendingApproval &&
    !overReadOut
      ? detectDelegatableSpokenIntent(said)
      : null;
  const heardLine = (): VoiceEvent =>
    heardFixed === null
      ? { type: "heard", text: said }
      : { type: "heard", text: heardFixed.text, raw: said };
  if (!autoIntent) ctx.sendVoice(heardLine());
  const activePrefetcher = ctx.getActivePrefetcher();
  if (activePrefetcher && !isHandsOff && !isLocked) {
    const preferredKind = inferSpeculativeReadOnlyKind(said) ?? undefined;
    await activePrefetcher.consumeForUtterance(said, preferredKind).catch(() => undefined);
  }

  const toneRes =
    capturedPcm.length >= 4_000 ? classifyUserVocalTone(capturedPcm, REF_SAMPLE_RATE) : null;
  ctx.setLastUserVocalTone(
    toneRes && toneRes.tone !== "neutral" && toneRes.confidence > 0 ? toneRes.tone : "neutral",
  );
  const localBrain = deps.brain();
  const spokenOpts = {
    spoken: true as const,
    ...(isDryRun ? { dryRun: true } : {}),
    ...(sttMs === undefined ? {} : { sttMs }),
    ...(toneRes && toneRes.tone !== "neutral" && toneRes.confidence > 0
      ? { vocalTone: toneRes.tone, vocalToneConfidence: toneRes.confidence }
      : {}),
    ...(overReadOut ? { overReadOut: true as const } : {}),
    ...(heardRawMessage === null ? {} : { heardRaw: heardRawMessage }),
    showsCards: true as const,
  };
  if (localBrain && !isDryRun && !overReadOut) followUps?.clear();

  const talkerState = ctx.ensureTalkerReasoner();
  if (talkerState.orchestrator && talkerState.eligibility.allowed) {
    const prevTalkerTurnId = ctx.getActiveTalkerTurnId();
    if (prevTalkerTurnId) {
      talkerState.orchestrator.completeTurn(prevTalkerTurnId);
      ctx.setActiveTalkerTurnId(null);
    }
    const turnId = `voice-turn-${ctx.nextTalkerTurnSeq()}`;
    ctx.setActiveTalkerTurnId(turnId);
    ctx.setActiveVoiceBusTurnId(turnId);
    ctx.setActiveTurnSpeechInputEndedAtMs(utteranceEndedAtMs);
    const started = talkerState.orchestrator.beginTurn({
      turnId,
      ...(autoIntent ? { backchannelText: autoIntent.backchannelText } : {}),
    });
    if (started.backchannel && started.backchannel.text) {
      const verified = talkerState.orchestrator.verifySpokenReply(turnId, started.backchannel.text);
      const snap: TalkerBackchannelSnapshot = {
        turnId,
        text: verified.replyText,
        eligibility: started.eligibility,
        verifiedAgainstLedger: !verified.guarded,
        atMs: ctx.nowMs(),
      };
      ctx.setLastTalkerBackchannel(snap);
      deps.onTalkerBackchannel?.(snap);
    }

    if (autoIntent) {
      const audioTaint = buildAudioTaintContext("voice-transcription");
      const token = talkerState.orchestrator.issueDelegationToken({
        turnId,
        sessionId: "desktop-voice",
        toolName: autoIntent.toolName,
        input: autoIntent.input,
        audioTaint,
      });
      const outcome = await talkerState.orchestrator.executeDelegatedTool({
        turnId,
        sessionId: "desktop-voice",
        token,
        toolName: autoIntent.toolName,
        input: autoIntent.input,
        audioTaint,
      });
      if (outcome.blockedBy === "hands-off" || outcome.blockedBy === "aborted") {
        if (ctx.getActiveTalkerTurnId() === turnId) {
          talkerState.orchestrator.completeTurn(turnId);
          ctx.setActiveTalkerTurnId(null);
        }
        if (ctx.getActiveVoiceBusTurnId() === turnId) ctx.setActiveVoiceBusTurnId(null);
        ctx.setActiveTurnSpeechInputEndedAtMs(null);
        scrubAudioBuffer(capturedPcm);
        deps.hearing?.setRoute("fast");
        ctx.answeredWithoutBrain(said, hereRelease);
        return "answered-here";
      }
      const formattedReply = formatVerifiedDelegatedReply(autoIntent, outcome);
      if (formattedReply && outcome.executed && outcome.outcome === "ok") {
        const verifiedReply = talkerState.orchestrator.verifySpokenReply(turnId, formattedReply);
        const claimedReceiptIds = outcome.outcomeRecord?.receipt
          ? [outcome.outcomeRecord.receipt]
          : undefined;
        const busDecision = talkerState.orchestrator.emitSpokenChunk({
          turnId,
          text: verifiedReply.replyText,
          ...(claimedReceiptIds ? { claimedReceiptIds } : {}),
          speechInputEndedAtMs: utteranceEndedAtMs,
          textDispatchedAtMs: ctx.busNowMs(),
        });
        const replyText = busDecision.emitted ? busDecision.text : "";
        const delSnap: TalkerAutoDelegationSnapshot = {
          turnId,
          toolName: autoIntent.toolName,
          input: { ...autoIntent.input },
          outcome,
          replyText,
          verifiedAgainstLedger:
            !verifiedReply.guarded && !busDecision.guarded && busDecision.emitted,
          atMs: ctx.nowMs(),
        };
        ctx.setLastTalkerAutoDelegation(delSnap);
        deps.onTalkerAutoDelegation?.(delSnap);

        const policy = deps.config.value.voice.speak;
        const canSpeakDelegated =
          !ctx.isVoiceMuted() &&
          policy !== "never" &&
          !(callHushingSignalState.active && !explicitPushToTalk) &&
          (ctx.getVoiceBackend()?.modelsMissing?.().length ?? 0) === 0;
        const curSpeaker = ctx.getSpeaker();
        if (canSpeakDelegated && curSpeaker && busDecision.emitted && replyText) {
          ctx.setSpeakThisReply(true);
          ctx.setTrackTts(true);
          deps.hearing?.arm();
          ctx.trackPendingAudioTurn(turnId);
          curSpeaker.say(replyText, { turnId });
        } else if (!canSpeakDelegated) {
          utteranceBus.markTurnMuted(turnId);
        }
        if (ctx.getActiveTalkerTurnId() === turnId) {
          talkerState.orchestrator.completeTurn(turnId);
          ctx.setActiveTalkerTurnId(null);
        }
        if (ctx.getActiveVoiceBusTurnId() === turnId) ctx.setActiveVoiceBusTurnId(null);
        ctx.setActiveTurnSpeechInputEndedAtMs(null);
        scrubAudioBuffer(capturedPcm);
        deps.hearing?.setRoute("fast");
        ctx.answeredWithoutBrain(said, hereRelease);
        return "answered-here";
      }
    }
  }
  if (autoIntent) ctx.sendVoice(heardLine());

  const omniOverride = deps.omniAudioConfig?.();
  const omniOptIn =
    omniOverride?.enabled ?? readVoiceRuntimeFlags(deps.config.value.voice).omniAudioEar;
  let dispatchedViaOmni = false;
  try {
    if (omniOptIn && capturedPcm.length > 0) {
      const gov = ctx.resolveResourceGovernor();
      const rec = gov ? gov.recommendProfile() : null;
      const modelId =
        omniOverride?.modelId ?? deps.getActiveBrainModelId?.() ?? deps.config.value.brain ?? "";
      const totalVramGb =
        typeof omniOverride?.totalVramGb === "number" && Number.isFinite(omniOverride.totalVramGb)
          ? omniOverride.totalVramGb
          : rec
            ? rec.profile.nominalVramGb
            : 0;
      const coResidentB = ctx.resolveCoResidentBrainParamsB();
      const omniOpts: LiveUtteranceOmniEarOptions = {
        modelId,
        totalVramGb,
        userOptIn: true,
        handsOff: isHandsOff || isLocked,
        ...(omniOverride?.hostRamGb !== undefined ? { hostRamGb: omniOverride.hostRamGb } : {}),
        ...(omniOverride?.coLoadedBrainActive !== undefined
          ? { coLoadedBrainActive: omniOverride.coLoadedBrainActive }
          : {}),
        ...(omniOverride?.activeBrainParamsB !== undefined
          ? { activeBrainParamsB: omniOverride.activeBrainParamsB }
          : coResidentB !== undefined
            ? { activeBrainParamsB: coResidentB }
            : {}),
        ...(omniOverride?.nCpuMoe !== undefined ? { nCpuMoe: omniOverride.nCpuMoe } : {}),
        ...(omniOverride?.coLoadGpuTts !== undefined
          ? { coLoadGpuTts: omniOverride.coLoadGpuTts }
          : {}),
        ...(omniOverride?.gpuTtsModelId ? { gpuTtsModelId: omniOverride.gpuTtsModelId } : {}),
        ...(omniOverride?.talkerAudioTokenMode === true ? { talkerAudioTokenMode: true } : {}),
        ...(omniOverride?.endpointUrl ? { endpointUrl: omniOverride.endpointUrl } : {}),
        ...(omniOverride?.pinnedCertSha256
          ? { pinnedCertSha256: omniOverride.pinnedCertSha256 }
          : {}),
        ...(omniOverride?.mtlsClientCertConfigured === true
          ? { mtlsClientCertConfigured: true }
          : {}),
        ...(omniOverride?.servedModelId ? { servedModelId: omniOverride.servedModelId } : {}),
        ...(rec ? { vramTier: rec.tier } : {}),
        samples: capturedPcm,
        sampleRate: REF_SAMPLE_RATE,
        transcript: promptText,
        language: deps.config.value.language,
        source: "voice-transcription",
        scrubInputOnFinish: true,
      };
      const omniResult = await withLiveUtteranceOmniEar(
        omniOpts,
        async ({ payload, quarantinedTurn, evaluation }) => {
          if (deps.onOmniAudioDispatch) {
            return await deps.onOmniAudioDispatch({
              payload,
              quarantinedTurn,
              promptText,
              sttMs,
              vocalTone: spokenOpts.vocalTone,
              vocalToneConfidence: spokenOpts.vocalToneConfidence,
              ...(overReadOut ? { overReadOut: true as const } : {}),
              ...(heardRawMessage === null ? {} : { heardRaw: heardRawMessage }),
            });
          }
          if (!localBrain) {
            return {
              dispatchedToBrain: false,
              reason: "No local Brain attached for direct Omni Audio envelope dispatch.",
            };
          }
          const envelope =
            payload.format === "wav" &&
            isOmniAudioCapableModel(null, evaluation.profile?.id ?? modelId)
              ? createOmniAudioEnvelope(payload.data, { source: "mic-ptt" })
              : null;
          const sentResult = localBrain.send(quarantinedTurn.content, {
            ...spokenOpts,
            ...(envelope ? { omniAudio: envelope } : {}),
            audioTaint: true,
          });
          const accepted = sentResult !== false;
          if (!accepted && envelope) {
            envelope.payload?.scrub();
            envelope.pcm16kWavBase64 = "";
          }
          return {
            dispatchedToBrain: accepted,
            reason: accepted
              ? "Dispatched quarantined taint-guarded Omni Audio utterance to Brain."
              : "Brain did not accept Omni Audio utterance.",
          };
        },
      );
      if (omniResult.ok) {
        dispatchedViaOmni = omniResult.result.dispatchedToBrain;
        ctx.setLastOmniEarSnapshot({
          ok: true,
          code: omniResult.evaluation.code,
          modelId: omniResult.evaluation.profile?.id ?? modelId,
          reason: withoutSecrets(omniResult.result.reason ?? omniResult.evaluation.reason),
          scrubbed: true,
          dispatchedToBrain: dispatchedViaOmni,
          taint: omniResult.taint,
          atMs: ctx.nowMs(),
        });
      } else {
        ctx.setLastOmniEarSnapshot({
          ok: false,
          code: omniResult.code,
          modelId,
          reason: withoutSecrets(omniResult.reason),
          scrubbed: true,
          dispatchedToBrain: false,
          atMs: ctx.nowMs(),
        });
      }
    }
  } finally {
    scrubAudioBuffer(capturedPcm);
  }

  if (!dispatchedViaOmni) {
    if (localBrain) {
      localBrain.send(promptText, spokenOpts);
    } else {
      deps.onSpokenSend?.(promptText, spokenOpts);
    }
  }
  return "to-brain";
}
