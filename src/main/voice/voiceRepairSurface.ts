import { isHelperModelNotDownloaded } from "../../core/helperModels.ts";
import { classifyError, isOfflineRefusal, type ErrorClass } from "../../core/selfRepair/signature.ts";
import {
  TEST_PHRASE,
  type HearingRepairApi,
  type VoiceRepairApi,
} from "../../core/selfRepair/targets/voiceAndHearing.ts";
import type { VoiceBackend } from "../../core/voice/backend.ts";
import { ExpressiveGpuTtsBackend } from "../../core/voice/expressiveGpuTts.ts";
import type { Listener } from "../../core/voice/listener.ts";
import type { Speaker } from "../../core/voice/speaker.ts";
import type { VoiceEvent } from "../../shared/ipc.ts";
import type { VoiceControllerDeps } from "../voiceControl.ts";

const NOT_BREAKAGE_CODES: ReadonlySet<string> = new Set([
  "unknown_voice",
  "unsupported_language",
  "empty_text",
  "text_too_long",
  "audio_too_long",
  "busy",
  "cancelled",
  "stopped",
  "voice_off",
  "model_not_downloaded",
]);

/** Why a voice repair stops when offline mode bars a file her voice wanted (item 7). */
const VOICE_OFFLINE_NOTE =
  "Her voice needs a file it may not fetch while offline, so nothing more was tried.";

/** The desktop voice and listener as her self-repair sees them (Task 8's API, plus `inUse`). */
export interface DesktopVoiceRepair {
  voice: VoiceRepairApi;
  hearing: HearingRepairApi;
  /**
   * True while a rebuild would cut something off: she is speaking (a sentence being made, queued
   * or played), his speech is being captured or turned into words, or a repair check runs.
   */
  inUse(): boolean;
  /**
   * True while her brain holds its work for his words (8B-1), or is being asked to: a listener
   * rebuilt now would lose them.
   */
  held(): boolean;
  /** True while her speech is paused for his barge-in (8B-1), to go on or be dropped. */
  speakerPaused(): boolean;
}

export interface VoiceRepairSurfaceContext {
  deps: VoiceControllerDeps;
  getVoiceBackend: () => VoiceBackend | null;
  getSpeaker: () => Speaker | null;
  getListener: () => Listener | null;
  getVoiceRebuild: () => Promise<void>;
  queueRebuild: (byRepair: boolean) => Promise<void>;
  applyListening: (on: boolean) => void;
  sendVoice: (event: VoiceEvent) => void;
  isListening: () => boolean;
  isResumeListening: () => boolean;
  setResumeListening: (on: boolean) => void;
  getListenChoices: () => number;
  isMicMuted: () => boolean;
  isVoiceMuted: () => boolean;
  isGameModeActive: () => boolean;
  isSpeakerPlaying: () => boolean;
  isReplyOpen: () => boolean;
  isSpeakThisReply: () => boolean;
  heldNow: () => boolean;
}

export interface VoiceRepairSurface {
  repair: DesktopVoiceRepair;
  isBenignFailure: (error: unknown) => boolean;
  noteRepairError: (kind: "voice-error" | "hearing-error", error: unknown) => void;
  noteVoiceOk: () => void;
  noteHearingOk: () => void;
}

export function createVoiceRepairSurface(ctx: VoiceRepairSurfaceContext): VoiceRepairSurface {
  const { deps } = ctx;
  // Her self-repair's view: whether each part last failed, and how (a fixed class, never words).
  let voiceBroken = false;
  let voiceErrorClass: ErrorClass | null = null;
  /** Her voice last failed because offline mode barred a file it wanted: off, not broken. */
  let voiceOffline = false;
  let hearingBroken = false;
  let hearingErrorClass: ErrorClass | null = null;
  /** Repair checks (the test phrase made or heard) running now: a rebuild would cut them off. */
  let repairChecks = 0;

  /**
   * Not breakage: a model he never allowed to be fetched, work that was stopped, or an error that
   * says the request was wrong or the voice busy (the daemon's list, Task 8).
   */
  function isBenignFailure(error: unknown): boolean {
    if (isHelperModelNotDownloaded(error)) return true;
    const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
    return name === "AbortError" || (typeof code === "string" && NOT_BREAKAGE_CODES.has(code));
  }

  function markBroken(kind: "voice-error" | "hearing-error", error: unknown): void {
    if (kind === "voice-error") {
      // The last failure decides: a voice that now fails some other way is broken again.
      voiceOffline = false;
      voiceBroken = true;
      voiceErrorClass = classifyError(error);
    } else {
      hearingBroken = true;
      hearingErrorClass = classifyError(error);
    }
  }

  /**
   * Her voice refused because offline mode bars a file it wanted (item 7): nothing a rebuild or a
   * reload can change here, so it reads as off until it next speaks, and no repair starts.
   */
  function noteOffline(kind: "voice-error" | "hearing-error", error: unknown): boolean {
    if (kind !== "voice-error" || !isOfflineRefusal(error)) return false;
    voiceOffline = true;
    return true;
  }

  /** Marks the part broken and hints her self-repair, with the kind only. */
  function noteRepairError(kind: "voice-error" | "hearing-error", error: unknown): void {
    if (noteOffline(kind, error) || isBenignFailure(error)) return;
    markBroken(kind, error);
    try {
      deps.onRepairHint?.(kind);
    } catch {
      // A hint must never break speaking or listening.
    }
  }

  function noteVoiceOk(): void {
    voiceBroken = false;
    voiceOffline = false;
    voiceErrorClass = null;
  }

  function noteHearingOk(): void {
    hearingBroken = false;
    hearingErrorClass = null;
  }

  /** True while her speech runs on the expressive GPU voice; false while that is yielded. */
  function expressiveGpuActive(): boolean {
    const voiceBackend = ctx.getVoiceBackend();
    if (!(voiceBackend instanceof ExpressiveGpuTtsBackend)) return false;
    const status = voiceBackend.status();
    return status.enabled && status.activeBackend === "expressive-gpu" && !status.gameModeYielded;
  }

  /**
   * The cpu-voice work-around: the expressive voice's own game yield, in memory only. No setting
   * changes; it lasts until the next rebuild of the voice, or until a real game ends.
   */
  async function dropGpuVoice(): Promise<void> {
    const backend = ctx.getVoiceBackend();
    if (!(backend instanceof ExpressiveGpuTtsBackend)) {
      throw new Error("Her voice is not on the graphics card.");
    }
    await backend.yieldForGame();
  }

  /** Waits out a rebuild in flight, so a check never reaches a voice or listener being let go. */
  async function repairCheck<T>(work: () => Promise<T>): Promise<T> {
    repairChecks += 1;
    try {
      await ctx.getVoiceRebuild().catch(() => undefined);
      return await work();
    } finally {
      repairChecks -= 1;
    }
  }

  /** One `createVoice` rebuilds the voice and the listener together, so both repairs use it. */
  async function repairRebuild(): Promise<void> {
    const wanted = ctx.isListening() || ctx.isResumeListening();
    const choices = ctx.getListenChoices();
    try {
      await ctx.queueRebuild(true);
      // Listening stopped only because it broke: back on. A choice of his since cleared this.
      if (ctx.isResumeListening() && !ctx.isMicMuted()) {
        ctx.setResumeListening(false);
        ctx.applyListening(true);
      }
    } catch (error) {
      // A rebuild that failed midway left listening off: still wanted, unless he chose since.
      if (wanted && choices === ctx.getListenChoices() && !ctx.isListening() && !ctx.isMicMuted()) {
        ctx.setResumeListening(true);
      }
      throw error;
    } finally {
      // Her gaze follows the state events: after a rebuild, done or cut short, a fresh one lets
      // it go, through `sendVoice` (3cfb4f). Listening back on has sent its own ("starting",
      // then "listening" or "off"), so this never says "listening" before the models are warm.
      if (!ctx.isListening()) ctx.sendVoice({ type: "state", state: "off" });
    }
  }

  const repair: DesktopVoiceRepair = {
    voice: {
      rebuild: repairRebuild,
      synthTest: () =>
        repairCheck(async () => {
          const backend = ctx.getVoiceBackend();
          if (backend === null) throw new Error("Her voice is not built.");
          try {
            // Straight on the engine, never through the Speaker: never played, never sent.
            const { samples, sampleRate } = await backend.synthesize(TEST_PHRASE, "en");
            noteVoiceOk();
            return { samples, sampleRate };
          } catch (error) {
            if (!noteOffline("voice-error", error) && !isBenignFailure(error)) {
              markBroken("voice-error", error);
            }
            throw error;
          }
        }),
      state: () => {
        // Off: he turned her voice off or muted it, it rests for a game, or its model is not
        // here and may not be fetched (or offline mode barred a file it wanted).
        if (deps.config.value.voice.speak === "never" || ctx.isVoiceMuted() || ctx.isGameModeActive()) {
          return "off";
        }
        if ((ctx.getVoiceBackend()?.modelsMissing?.().length ?? 0) > 0 || voiceOffline) return "off";
        return voiceBroken ? "broken" : "ok";
      },
      lastErrorClass: () => voiceErrorClass,
      cantFixHere: () => (voiceOffline ? VOICE_OFFLINE_NOTE : null),
      usesGpu: expressiveGpuActive,
      // Offered only while the expressive GPU voice is in use: that is what it drops.
      get cpuFallback(): (() => Promise<void>) | undefined {
        return expressiveGpuActive() ? dropGpuVoice : undefined;
      },
    },
    hearing: {
      rebuild: repairRebuild,
      transcribe: (samples16k) =>
        repairCheck(async () => {
          const current = ctx.getListener();
          if (current === null) throw new Error("Her hearing is not built.");
          try {
            const text = await current.transcribeQueued(samples16k);
            noteHearingOk();
            return text;
          } catch (error) {
            if (!isBenignFailure(error)) markBroken("hearing-error", error);
            throw error;
          }
        }),
      state: () => {
        // Off: the mic is muted, he has not asked her to listen, or the models are not here and
        // may not be fetched. Listening that broke is still wanted.
        const listener = ctx.getListener();
        if (ctx.isMicMuted() || (!ctx.isListening() && !ctx.isResumeListening()) || listener === null) {
          return "off";
        }
        if (listener.modelsMissing().length > 0) return "off";
        return hearingBroken ? "broken" : "ok";
      },
      lastErrorClass: () => hearingErrorClass,
    },
    inUse: () =>
      repairChecks > 0 ||
      ctx.isSpeakerPlaying() ||
      ctx.getSpeaker()?.quiet === false ||
      // A spoken reply still being written: a rebuild in a gap would leave the rest unspoken.
      (ctx.isReplyOpen() && ctx.isSpeakThisReply()) ||
      ctx.getListener()?.busy() === true,
    held: ctx.heldNow,
    speakerPaused: () => ctx.getSpeaker()?.paused === true,
  };

  return {
    repair,
    isBenignFailure,
    noteRepairError,
    noteVoiceOk,
    noteHearingOk,
  };
}
