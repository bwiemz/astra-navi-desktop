import type { HelperModelKey } from "../../core/helperModels.ts";
import {
  buildToolExecutionReceiptFromVerified,
  type ReceiptBoundUtteranceBus,
} from "../../core/receiptUtteranceBus.ts";
import type { TalkerReasonerOrchestrator } from "../../core/talkerReasoner.ts";
import type { VoiceBackend } from "../../core/voice/backend.ts";
import {
  ExpressiveGpuTtsBackend,
  type StreamingTtsTierSelectionResult,
} from "../../core/voice/expressiveGpuTts.ts";
import type { ReadBackMemory } from "../../core/voice/readBack.ts";
import type { Speaker, ThinkBlockStripper } from "../../core/voice/speaker.ts";
import { writtenOutLineFor, type SentenceSplitter } from "../../core/voice/speechText.ts";
import type { BrainEvent, HoldListenerState, Mood } from "../../shared/ipc.ts";
import type { CallHushingSignal } from "../../shared/nativeVoiceIpc.ts";
import type { VoiceControllerDeps } from "../voiceControl.ts";
import { sanitizeStreamingTtsDelta, type MicroFillerKind } from "./microFillerCache.ts";

const CONVERSATION_WINDOW_MS = 25_000;

export interface BrainEventSpeechContext {
  deps: VoiceControllerDeps;
  utteranceBus: ReceiptBoundUtteranceBus;
  readBack: ReadBackMemory;
  busThinkStripper: ThinkBlockStripper;
  busSentenceSplitter: SentenceSplitter;
  pendingPermissionIds: Set<string>;
  busNowMs: () => number;
  getSpeaker: () => Speaker | null;
  getVoiceBackend: () => VoiceBackend | null;
  getActiveTalkerReasoner: () => TalkerReasonerOrchestrator | null;
  getActiveTalkerTurnId: () => string | null;
  setActiveTalkerTurnId: (id: string | null) => void;
  getActiveVoiceBusTurnId: () => string | null;
  setActiveVoiceBusTurnId: (id: string | null) => void;
  nextVoiceBusTurnId: () => string;
  ensureActiveVoiceBusTurn: () => string;
  getLastSpeechInputEndedAtMs: () => number | null;
  setLastSpeechInputEndedAtMs: (ts: number | null) => void;
  setActiveTurnSpeechInputEndedAtMs: (ts: number | null) => void;
  getCallHushingSignalState: () => CallHushingSignal;
  isVoiceMuted: () => boolean;
  isListening: () => boolean;
  isSpeakerPlaying: () => boolean;
  getSpeakThisReply: () => boolean;
  setSpeakThisReply: (on: boolean) => void;
  setTrackTts: (on: boolean) => void;
  setInterruptedForCurrentSpeech: (on: boolean) => void;
  setNoWordResumes: (n: number) => void;
  setHasEmittedAudioForTurn: (on: boolean) => void;
  getWaitingEarconPlayed: () => boolean;
  setWaitingEarconPlayed: (on: boolean) => void;
  setReplyOpen: (on: boolean) => void;
  replaceActiveReplyAbort: (controller: AbortController | null) => void;
  stopSpeaking: (options?: {
    preserveActiveTurn?: boolean;
    suppressBargeIn?: boolean;
    bargeInReason?: string;
  }) => void;
  tellVoiceNeedsDownload: (keys: readonly HelperModelKey[]) => void;
  getReplyWasInitiated: () => boolean;
  setReplyWasInitiated: (on: boolean) => void;
  scheduleVoicedActivityFiller: () => void;
  cancelVoicedActivityFiller: () => void;
  flushBusPendingReplyText: () => void;
  resetBusTextBuffers: () => void;
  setConversationOpenUntil: (ts: number) => void;
  setCurrentMood: (mood: Mood) => void;
  currentStreamingTtsTier: () => StreamingTtsTierSelectionResult;
  emitGatedReplySentence: (sentence: string) => void;
  /** A reply is coming that she will speak: her voice may be loaded meanwhile. */
  wakeVoice?: () => void;
  beginDuplexSpeechTurn?: (turnId: string) => void;
  hasActiveVerifiedIncrementalSpeech?: () => boolean;
  pushVerifiedIncrementalSpeech?: (delta: string) => void;
  endDuplexSpeechTurn?: () => void;
  playMicroFiller: (kind: MicroFillerKind) => boolean;
  setToldListenerState: (state: HoldListenerState | null) => void;
  setBrainHeld: (held: boolean) => void;
  isHoldInFlight: () => boolean;
  setSettledWhileInFlight: (settled: boolean) => void;
}

export function handleVoiceBrainEvent(ctx: BrainEventSpeechContext, event: BrainEvent): void {
  const { deps, utteranceBus, readBack, busThinkStripper, busSentenceSplitter, pendingPermissionIds } =
    ctx;
  const speaker = ctx.getSpeaker();
  const voiceBackend = ctx.getVoiceBackend();

  switch (event.type) {
    case "status":
      if (event.state === "thinking") {
        const answersSpokenTurn =
          event.spoken && event.away !== true && (!event.initiated || event.correction === true);
        if (answersSpokenTurn) {
          deps.hearing?.arm();
        } else {
          deps.hearing?.disarm();
          if (!event.spoken && !event.initiated && event.away !== true) {
            deps.hearing?.noteTyped(Date.now());
          }
        }
        ctx.setInterruptedForCurrentSpeech(false);
        ctx.setNoWordResumes(0);
        ctx.setHasEmittedAudioForTurn(false);
        ctx.setWaitingEarconPlayed(false);
        ctx.setReplyOpen(true);
        ctx.replaceActiveReplyAbort(new AbortController());
        ctx.stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
        const activeTalkerTurnId = ctx.getActiveTalkerTurnId();
        if (activeTalkerTurnId) {
          ctx.setActiveVoiceBusTurnId(activeTalkerTurnId);
        } else {
          const prevBusTurnId = ctx.getActiveVoiceBusTurnId();
          if (prevBusTurnId) {
            utteranceBus.finalizeTurn(prevBusTurnId);
          }
          const nextId = ctx.nextVoiceBusTurnId();
          ctx.setActiveVoiceBusTurnId(nextId);
          utteranceBus.beginTurn(nextId);
        }
        const tNow = ctx.busNowMs();
        const lastSpeechEnd = ctx.getLastSpeechInputEndedAtMs();
        const speechEndedAt =
          lastSpeechEnd !== null && tNow - lastSpeechEnd <= 15_000 ? lastSpeechEnd : tNow;
        ctx.setActiveTurnSpeechInputEndedAtMs(speechEndedAt);
        ctx.setLastSpeechInputEndedAtMs(null);
        const activeTurnIdForMilestones = ctx.getActiveVoiceBusTurnId();
        if (activeTurnIdForMilestones) {
          utteranceBus.recordTurnMilestone(activeTurnIdForMilestones, {
            speechInputEndedAtMs: speechEndedAt,
            turnCommittedAtMs: tNow,
          });
        }
        const policy = deps.config.value.voice.speak;
        const hushedProactive = ctx.getCallHushingSignalState().active && event.initiated;
        let speakThisReply =
          !ctx.isVoiceMuted() &&
          !hushedProactive &&
          (policy === "always" ||
            (policy === "when-spoken-to" &&
              (event.spoken || (event.initiated && ctx.isListening()))));
        const missing = speakThisReply ? (voiceBackend?.modelsMissing?.() ?? []) : [];
        if (missing.length > 0) {
          speakThisReply = false;
          ctx.tellVoiceNeedsDownload(missing);
        }
        if (!speakThisReply && activeTurnIdForMilestones) {
          utteranceBus.markTurnMuted(activeTurnIdForMilestones);
        }
        ctx.setSpeakThisReply(speakThisReply);
        ctx.setTrackTts(speakThisReply);
        if (speakThisReply) ctx.wakeVoice?.();
        if (speakThisReply && activeTurnIdForMilestones) {
          ctx.beginDuplexSpeechTurn?.(activeTurnIdForMilestones);
        }
        speaker?.beginReply(speakThisReply ? (event.reply ?? null) : null, {
          turnId: speakThisReply ? activeTurnIdForMilestones : null,
        });
        readBack.beginReply(event.reply ?? null);
        const window = deps.mainWindow();
        if (event.initiated && !hushedProactive && window && !window.isVisible()) {
          window.showInactive();
        }
        ctx.setReplyWasInitiated(event.initiated);
        if (speakThisReply && !event.initiated) {
          ctx.scheduleVoicedActivityFiller();
        }
      } else {
        ctx.setReplyOpen(false);
        ctx.cancelVoicedActivityFiller();
        pendingPermissionIds.clear();
        ctx.replaceActiveReplyAbort(null);
        if (ctx.getSpeakThisReply()) {
          ctx.flushBusPendingReplyText();
          speaker?.end();
        } else {
          ctx.resetBusTextBuffers();
        }
        ctx.setSpeakThisReply(false);
        const activeTalkerTurnId = ctx.getActiveTalkerTurnId();
        if (activeTalkerTurnId) {
          ctx.getActiveTalkerReasoner()?.completeTurn(activeTalkerTurnId);
          if (ctx.getActiveVoiceBusTurnId() === activeTalkerTurnId) {
            ctx.setActiveVoiceBusTurnId(null);
          }
          ctx.setActiveTalkerTurnId(null);
        }
        speaker?.endReply();
        const busTurnId = ctx.getActiveVoiceBusTurnId();
        if (busTurnId) {
          utteranceBus.finalizeTurn(busTurnId);
          ctx.setActiveVoiceBusTurnId(null);
        }
        ctx.setActiveTurnSpeechInputEndedAtMs(null);
        if (!ctx.getReplyWasInitiated()) {
          ctx.setConversationOpenUntil(Date.now() + CONVERSATION_WINDOW_MS);
        }
      }
      break;
    case "tool-receipts": {
      const turnId = ctx.ensureActiveVoiceBusTurn();
      for (const verified of [...(event.earlier ?? []), ...event.receipts]) {
        utteranceBus.registerReceipt(
          buildToolExecutionReceiptFromVerified({
            turnId,
            sessionId: "desktop-voice",
            verified,
            recordedAtMs: ctx.busNowMs(),
          }),
        );
      }
      break;
    }
    case "permission":
      deps.hearing?.waited();
      pendingPermissionIds.add(event.request.id);
      break;
    case "permission-resolved":
      pendingPermissionIds.delete(event.id);
      break;
    case "mood":
      ctx.setCurrentMood(event.mood);
      break;
    case "text":
      if (ctx.getSpeakThisReply()) {
        const activeTier =
          voiceBackend instanceof ExpressiveGpuTtsBackend
            ? voiceBackend.activeStreamingProfile()
            : ctx.currentStreamingTtsTier().selected.id;
        const safeDelta = sanitizeStreamingTtsDelta(event.delta, activeTier);
        if (safeDelta) {
          const visible = busThinkStripper.push(safeDelta);
          if (visible) {
            const activeTurnId = ctx.getActiveVoiceBusTurnId();
            if (activeTurnId) {
              utteranceBus.recordTurnMilestone(activeTurnId, {
                firstLlmTokenAtMs: ctx.busNowMs(),
              });
            }
            speaker?.noteReplyText(visible);
            if (ctx.hasActiveVerifiedIncrementalSpeech?.()) {
              ctx.pushVerifiedIncrementalSpeech?.(visible);
            } else {
              for (const sentence of busSentenceSplitter.push(visible)) {
                ctx.emitGatedReplySentence(sentence);
              }
            }
          }
        }
      }
      readBack.noteText(event.delta);
      break;
    case "reply-end":
      if (ctx.getSpeakThisReply()) {
        ctx.flushBusPendingReplyText();
        ctx.endDuplexSpeechTurn?.();
        if (speaker?.writtenLineDue()) {
          speaker.pushWrittenOutLine(
            writtenOutLineFor(
              deps.config.value.language,
              deps.config.value.character.displayName,
              deps.config.value.character.speakInThirdPerson,
            ),
          );
        }
        speaker?.end();
      } else {
        ctx.resetBusTextBuffers();
        ctx.endDuplexSpeechTurn?.();
      }
      speaker?.endReply();
      readBack.endReply();
      break;
    case "detail":
      readBack.noteDetail(event.reply, event.items, event.more);
      speaker?.noteCard(event.reply);
      break;
    case "waiting":
      if (
        ctx.getSpeakThisReply() &&
        event.label !== null &&
        !ctx.getWaitingEarconPlayed() &&
        !ctx.isSpeakerPlaying()
      ) {
        ctx.setWaitingEarconPlayed(ctx.playMicroFiller("activity"));
      }
      break;
    case "activity":
      if (ctx.getSpeakThisReply()) {
        ctx.flushBusPendingReplyText();
        speaker?.end();
        if (!ctx.isSpeakerPlaying() && speaker?.quiet) {
          ctx.scheduleVoicedActivityFiller();
        }
      }
      break;
    case "hold":
      ctx.setToldListenerState(null);
      if (event.state === "held") {
        ctx.setBrainHeld(true);
        ctx.setSettledWhileInFlight(false);
      } else {
        ctx.setBrainHeld(false);
        if (ctx.isHoldInFlight()) ctx.setSettledWhileInFlight(true);
        if (event.how === "limit" || event.how === "cap" || event.how === "link-closed") {
          ctx.stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
        }
      }
      break;
    default:
      break;
  }
}
