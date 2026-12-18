import { HOLD_CALLED_LIMIT_MS } from "../../core/talkOverHold.ts";
import type { Speaker } from "../../core/voice/speaker.ts";
import type {
  HoldForWordsResult,
  HoldListenerState,
  VoiceHoldRelease,
} from "../../shared/ipc.ts";
import type { VoiceControllerDeps } from "../voiceControl.ts";
import type { UtteranceRoute } from "./utteranceRouter.ts";

export interface VoiceHoldStateContext {
  deps: VoiceControllerDeps;
  getSpeaker: () => Speaker | null;
  getRoutingUtterances: () => number;
  stopSpeaking: (options?: {
    preserveActiveTurn?: boolean;
    bargeInReason?: string;
    suppressBargeIn?: boolean;
  }) => void;
}

export interface VoiceHoldState {
  heldNow: () => boolean;
  release: (how: VoiceHoldRelease) => void;
  reportListener: (state: HoldListenerState) => void;
  askHold: (holdBrain: () => Promise<HoldForWordsResult>) => void;
  noWordsComing: () => void;
  cancelCalledTimer: () => void;
  clearCalledTimer: () => void;
  startCalledTimer: () => void;
  timeCalledPause: () => void;
  afterRouting: (route: UtteranceRoute) => void;
  isCalledWait: () => boolean;
  setToldListenerState: (state: HoldListenerState | null) => void;
  setBrainHeld: (held: boolean) => void;
  isHoldInFlight: () => boolean;
  setSettledWhileInFlight: (settled: boolean) => void;
}

export function createVoiceHoldState(ctx: VoiceHoldStateContext): VoiceHoldState {
  const { deps } = ctx;
  /** The brain holds its work for his words (8B-1), as its answer and its `hold` events say. */
  let brainHeld = false;
  /** A hold asked of the brain and not answered yet: it may be holding. */
  let holdInFlight = false;
  /** The hold settled before the brain's answer came: an answer of "held" is out of date. */
  let settledWhileInFlight = false;
  /** Counts hold asks, so the answer to an earlier one changes nothing. */
  let holdAsks = 0;
  /** The listener state last told to the hold, so a repeat is not told again. */
  let toldListenerState: HoldListenerState | null = null;
  /** Ends a pause kept for her name alone when nothing holds, as a hold's called limit would. */
  let calledTimer: ReturnType<typeof setTimeout> | null = null;
  /** Her name alone was the last thing routed, and nothing has ended the wait for his words. */
  let calledWait = false;

  /** Whether the brain's work waits for his words, or may: a hold still being asked counts. */
  function heldNow(): boolean {
    return brainHeld || holdInFlight;
  }

  /** Tells the brain how his words came out, while it holds (or may hold) its work. */
  function release(how: VoiceHoldRelease): void {
    if (heldNow()) deps.releaseHold?.(how);
  }

  /** Tells the hold what the listener is doing, while there is one, once per change. */
  function reportListener(state: HoldListenerState): void {
    if (!heldNow() || state === toldListenerState) return;
    toldListenerState = state;
    deps.holdListenerState?.(state);
  }

  /** He may be starting to speak: the wait after her name alone goes on, untimed for now. */
  function clearCalledTimer(): void {
    if (calledTimer !== null) {
      clearTimeout(calledTimer);
      calledTimer = null;
    }
  }

  /** The wait after her name alone is over: it is no longer timed. */
  function cancelCalledTimer(): void {
    calledWait = false;
    clearCalledTimer();
  }

  /** Her name alone, with nothing held to time out: the pause ends after the called limit. */
  function startCalledTimer(): void {
    if (calledTimer !== null) clearTimeout(calledTimer);
    calledTimer = setTimeout(() => {
      calledTimer = null;
      if (ctx.getSpeaker()?.paused) ctx.stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
    }, HOLD_CALLED_LIMIT_MS);
    if (typeof calledTimer === "object" && "unref" in calledTimer) {
      calledTimer.unref();
    }
  }

  /**
   * Her name alone was routed while the hold was still being asked, and the answer holds
   * nothing: no hold's called limit will end the pause, so this one does.
   */
  function timeCalledPause(): void {
    if (calledWait && ctx.getSpeaker()?.paused && calledTimer === null && !heldNow()) {
      startCalledTimer();
    }
  }

  /** Asks the brain to hold its work until his words are known. */
  function askHold(holdBrain: () => Promise<HoldForWordsResult>): void {
    // A new barge-in: what was said about an earlier ask is not about this one.
    const ask = ++holdAsks;
    holdInFlight = true;
    settledWhileInFlight = false;
    toldListenerState = null;
    let answer: Promise<HoldForWordsResult>;
    try {
      answer = holdBrain();
    } catch (error) {
      answer = Promise.reject(error);
    }
    void answer.then(
      (result) => {
        if (ask !== holdAsks) return;
        holdInFlight = false;
        brainHeld = result === "held" && !settledWhileInFlight;
        timeCalledPause();
      },
      (error: unknown) => {
        console.error("[voice] hold failed:", error);
        // Not known to hold anything: nothing is waited on.
        if (ask !== holdAsks) return;
        holdInFlight = false;
        brainHeld = false;
        timeCalledPause();
      },
    );
  }

  /** His words can no longer come: held work goes on, unless words already said are routed. */
  function noWordsComing(): void {
    if (ctx.getRoutingUtterances() > 0) return;
    release("no-words");
    reportListener("idle");
  }

  /** Once his words are routed, the hold hears what the listener is doing now. */
  function afterRouting(route: UtteranceRoute): void {
    if (route !== "called") {
      reportListener("idle");
      return;
    }
    reportListener("called");
    calledWait = true;
    if (!heldNow()) startCalledTimer();
  }

  return {
    heldNow,
    release,
    reportListener,
    askHold,
    noWordsComing,
    cancelCalledTimer,
    clearCalledTimer,
    startCalledTimer,
    timeCalledPause,
    afterRouting,
    isCalledWait: () => calledWait,
    setToldListenerState: (state) => {
      toldListenerState = state;
    },
    setBrainHeld: (held) => {
      brainHeld = held;
    },
    isHoldInFlight: () => holdInFlight,
    setSettledWhileInFlight: (settled) => {
      settledWhileInFlight = settled;
    },
  };
}
