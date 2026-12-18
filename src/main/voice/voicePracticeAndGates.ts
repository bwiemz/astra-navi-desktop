import { classifyControlCommand } from "../../core/controlSeparation.ts";
import { isTimerEditShape, type FastFollowUps } from "../../core/fastFollowUps.ts";
import {
  parseFastVoiceCommand,
  type FastVoiceTimerManager,
} from "../../core/fastVoiceCommands.ts";
import { dispatchVoiceCommand, type CoachPractice } from "../../core/guidedCoach.ts";
import { ANSWER_WINDOW_MS, type PracticeAction } from "../../core/practiceRun.ts";
import { readBackAsk } from "../../core/voice/readBack.ts";
import { afterWakeName } from "../../core/wakeName.ts";
import { herFullName, isSpeechPhrase } from "../../shared/interruptionPhrases.ts";
import type { VoiceControllerDeps } from "../voiceControl.ts";
import { parsePracticeWord } from "./microFillerCache.ts";

/** The longest pick her daemon takes (`lessons.command`): longer words are no part's name. */
export const PRACTICE_PICK_MAX = 200;

/** A practice running now, as his voice drives it: in her daemon in this process, or attached. */
export interface RunningPractice {
  /** The question on its card. */
  asking: "which-part" | "did-it-work" | null;
  /** While "Did it work?" is asked, when it was (epoch ms); null when not asked or not known. */
  askedAt: number | null;
  /**
   * Sends it a command, and resolves whether his words were taken: embedded at once, without
   * waiting for the command; attached once her daemon answers whether it acted and still runs.
   */
  command(action: PracticeAction, pick?: string): Promise<boolean>;
  /** Ends it as stopped, or closes its question unanswered, without waiting for it. */
  end(): void;
}

export interface VoicePracticeAndGatesContext {
  deps: VoiceControllerDeps;
  nowMs: () => number;
  resolveFastVoiceTimers: () => FastVoiceTimerManager | null;
  resolveFastFollowUps: () => FastFollowUps | null;
}

export interface VoicePracticeAndGatesHelpers {
  notePracticePayload: (practice: CoachPractice | null) => void;
  endPracticeAsStopped: (isAttached: boolean) => void;
  commandAsHeard: (text: string) => Promise<boolean>;
  practiceTakes: (
    said: string,
    fastAsHeard: boolean,
    isAttached: boolean,
    isDryRun: boolean,
  ) => Promise<boolean>;
}

/** Practice work failed where it runs: his words were answered already, so it is only logged. */
function warnPractice(error: unknown): void {
  console.warn("[voice] practice:", error instanceof Error ? error.message : String(error));
}

/**
 * Starts practice work without waiting for it: "done" runs the outcome check, which waits on
 * his folder for seconds, and no voice path waits on that. It neither throws nor rejects.
 */
function fireAndForget(work: () => unknown): void {
  try {
    void Promise.resolve(work()).catch(warnPractice);
  } catch (error) {
    warnPractice(error);
  }
}

export function createVoicePracticeAndGates(
  ctx: VoicePracticeAndGatesContext,
): VoicePracticeAndGatesHelpers {
  const { deps, nowMs, resolveFastVoiceTimers, resolveFastFollowUps } = ctx;
  /** Attached: the practice her daemon's last coach payload showed, or null (`notePracticePayload`). */
  let attachedPractice: CoachPractice | null = null;
  /**
   * Attached: when a payload first showed "Did it work?" with this line, by this clock. The
   * question's window runs from then; the same question sent again keeps it.
   */
  let attachedAsk: { key: string; at: number } | null = null;

  /**
   * The practice running now: embedded, her daemon's own (`active()`); attached, the one in the
   * last coach payload, reached through `commandAttachedPractice`. Null when none runs.
   */
  function runningPractice(isAttached: boolean): RunningPractice | null {
    const runs = deps.practiceRuns?.() ?? null;
    if (runs) {
      const active = runs.active();
      if (!active) return null;
      return {
        asking: active.asking,
        askedAt: active.askedAt ?? null,
        command: (action, pick) => {
          fireAndForget(() => runs.command(action, pick));
          return Promise.resolve(true);
        },
        end: () => fireAndForget(() => runs.endAsStopped()),
      };
    }
    const shown = isAttached ? attachedPractice : null;
    const remote = deps.commandAttachedPractice;
    if (!shown || !remote) return null;
    // A card showing its end line, with no question on it, is over, as embedded, where `active()`
    // is null then.
    if (shown.asking === undefined && typeof shown.say === "string" && shown.say.length > 0) {
      return null;
    }
    return {
      asking: shown.asking ?? null,
      askedAt: shown.asking === "did-it-work" ? (attachedAsk?.at ?? null) : null,
      command: async (action, pick) => {
        try {
          const { acted, running } = await remote(action, pick);
          // A practice still running took his words even when they did nothing (a second "done"
          // during the check, a hint already shown): answered here, as embedded.
          if (acted || running) return true;
        } catch (error) {
          // Her daemon did not answer: what the card showed is forgotten, and his words are taken
          // here all the same. Her brain runs in that daemon, so words sent on would reach
          // nothing, and a "done" sent on while its check may still run there could be praised.
          warnPractice(error);
          if (attachedPractice === shown) attachedPractice = null;
          return true;
        }
        // No practice runs there now (it ended, or its question closed): what the card showed is
        // stale, so it is forgotten, and his words go on.
        if (attachedPractice === shown) attachedPractice = null;
        return false;
      },
      end: () => fireAndForget(() => remote("stop")),
    };
  }

  /** Attached: notes the practice in her daemon's latest coach payload (see `VoiceController`). */
  function notePracticePayload(practice: CoachPractice | null): void {
    attachedPractice = practice;
    if (practice?.asking !== "did-it-work") {
      attachedAsk = null;
      return;
    }
    const key = JSON.stringify([practice.lessonId, practice.say ?? ""]);
    if (attachedAsk?.key !== key) attachedAsk = { key, at: nowMs() };
  }

  /**
   * A safety stop also ends a practice he runs, as stopped (D-15): a plain "stop", a cancel, his
   * takeover and hands-off, never "stop talking". Embedded, her daemon's runs end whatever they
   * hold, a card left up after its line included; attached, her daemon is asked while the last
   * payload shows a practice. Nothing here waits or throws: the stop goes on as before.
   */
  function endPracticeAsStopped(isAttached: boolean): void {
    fireAndForget(() => {
      const runs = deps.practiceRuns?.() ?? null;
      if (runs) return runs.endAsStopped();
      const remote = deps.commandAttachedPractice;
      return isAttached && attachedPractice && remote ? remote("stop") : undefined;
    });
  }

  /**
   * A timer follow-up as the gate that acts on it would read it. In-process, her fast memory reads
   * it against the bound timer; attached, the desktop holds no memory (her daemon reads his raw
   * words), so the shape alone counts.
   */
  function followUpAsHeard(text: string): boolean {
    const followUps = resolveFastFollowUps();
    if (followUps === null) return isTimerEditShape(text);
    return followUps.read(text, resolveFastVoiceTimers())?.parsed !== undefined;
  }

  /**
   * True when his words, as heard, are something a gate in `handleUtterance` acts on without the
   * model: her name, "stop reading", a fast command or a follow-up to one, a voice command, a
   * stop, silence, takeover or cancel, or a read-back. Each is asked with that gate's own helper
   * and arguments. Words opening with her name count at once; any others reach the gates whole,
   * as `said`. No word he taught may make such words her echo (anti-goal 1): for them only the
   * raw echo checks run, as before D1.
   */
  async function commandAsHeard(text: string): Promise<boolean> {
    const { character, voice } = deps.config.value;
    if (afterWakeName(text, voice.otherNames, character.displayName) !== null) return true;
    const wakeNames = [character.displayName, ...voice.otherNames].filter(
      (name) => name.trim().length > 0,
    );
    return (
      isSpeechPhrase(text, herFullName(character)) ||
      parseFastVoiceCommand(text) !== null ||
      followUpAsHeard(text) ||
      classifyControlCommand(text, { wakeNames }) !== null ||
      readBackAsk(text) !== null ||
      // Nothing is run: no handlers, and a dry run.
      (await dispatchVoiceCommand(text, {}, { dryRun: true })).matched
    );
  }

  /**
   * Whether a practice he runs (phase 9 E1) takes his words here, before the brain. It takes a
   * practice word, under "Which part?" too; while "Which part?" is asked, any other words as his
   * pick; while "Did it work?" is asked, his yes or no within the answer window. Any other words
   * while "Did it work?" is asked close it unanswered (stored as none) and go on. Words a safety
   * gate acts on (a stop, cancel, quiet, takeover, hands-off, a fast command or a follow-up to
   * one) are never taken; her name before his words is read past. The caller never asks about
   * words over a read-out, which may be hers. In preview nothing is sent. Attached, words her
   * daemon did not act on go on as well. It never throws: whatever fails here, his words still
   * reach every gate after it.
   */
  async function practiceTakes(
    said: string,
    fastAsHeard: boolean,
    isAttached: boolean,
    isDryRun: boolean,
  ): Promise<boolean> {
    try {
      const practice = runningPractice(isAttached);
      if (practice === null) return false;
      const { character, voice } = deps.config.value;
      const wakeNames = [character.displayName, ...voice.otherNames].filter(
        (name) => name.trim().length > 0,
      );
      // "Astra, yes" means the same with her name required or not; her name alone is no words.
      const heard = afterWakeName(said, voice.otherNames, character.displayName) ?? said;
      if (heard.trim().length === 0) return false;
      const safety =
        fastAsHeard ||
        classifyControlCommand(said, { wakeNames }) !== null ||
        (heard !== said &&
          (parseFastVoiceCommand(heard) !== null ||
            followUpAsHeard(heard) ||
            classifyControlCommand(heard, { wakeNames }) !== null));
      const word = safety ? null : parsePracticeWord(heard);
      const send = async (action: PracticeAction, pick?: string): Promise<boolean> =>
        isDryRun || (await practice.command(action, pick));
      if (practice.asking === "did-it-work") {
        // Only his next words answer it, and only within the window, as the run counts it: a
        // yes said later is unrelated words.
        const inTime = practice.askedAt !== null && nowMs() - practice.askedAt <= ANSWER_WINDOW_MS;
        if ((word === "yes" || word === "no") && inTime) return await send(word);
        // Any other words close it unanswered, then go on as they would.
        if (!isDryRun) practice.end();
        return false;
      }
      if (safety) return false;
      if (word !== null && word !== "yes" && word !== "no") return await send(word);
      if (practice.asking !== "which-part") return false;
      // Any other words are his pick (a number, or a step's title words), unless another gate
      // answers them without the brain ("stop coaching", "read me the exact command"), or they
      // are longer than any part's name.
      if (heard.length > PRACTICE_PICK_MAX) return false;
      const otherGate =
        readBackAsk(heard) !== null ||
        isSpeechPhrase(heard, herFullName(character)) ||
        (await dispatchVoiceCommand(heard, {}, { dryRun: true })).matched;
      if (otherGate) return false;
      return await send("pick", heard);
    } catch (error) {
      warnPractice(error);
      return false;
    }
  }

  return {
    notePracticePayload,
    endPracticeAsStopped,
    commandAsHeard,
    practiceTakes,
  };
}
