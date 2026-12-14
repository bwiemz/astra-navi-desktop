// A short-lived memory for the fast voice path: after a fast timer action it remembers the last
// action, or one open "which one?" question, for FOLLOW_UP_WINDOW_MS. Expiry is checked at read
// time against the injected clock; the class starts no timers.
import {
  cleanUtterance,
  extendTooLongReply,
  parseFastVoiceCommand,
  readTimeValue,
  spokenTimeUnit,
  TIMER_RANGE_WORDS,
  timerInRange,
  timerName,
  UNCLEAR_CORRECTION_REPLY,
  type ActiveVoiceTimer,
  type FastVoiceCommandResult,
  type FastVoiceTimerManager,
  type FastVoiceTimerPlan,
  type ParsedFastVoiceCommand,
  type TimerUnit,
} from "./fastVoiceCommands.ts";
import { ownerWordsOf } from "./memoryProvenance.ts";

export const FOLLOW_UP_WINDOW_MS = 60_000;

/** The longest words the bound read takes, as `parseFastVoiceCommand` does. */
const MAX_FOLLOW_UP_CHARS = 180;

export interface TimerBinding {
  timerId: string;
  label: string;
  action: "set" | "replace" | "extend";
  durationMs: number;
  unit: TimerUnit | null;
  /** extend only: the amount added and the expiry before the extend (epoch ms). */
  addMs?: number;
  expiresBeforeExtendMs?: number;
  at: number;
}

export type TimerAskCommand =
  | { kind: "extend"; addMs: number }
  | { kind: "replace"; durationMs: number }
  | { kind: "cancel" }
  | { kind: "status" };

export interface TimerQuestion {
  kind: "timer";
  command: TimerAskCommand;
  candidateIds: string[]; // spoken order
  spokenCount: number; // at most 4
  at: number;
}

export interface WatchQuestion {
  kind: "watch";
  candidates: { id: string; name: string; type: "build" | "order" }[]; // spoken order
  spokenCount: number;
  at: number;
}

/** What the memory made of a follow-up he said. */
export interface FollowUpReading {
  /** The explicit command it stands for: the gates and telemetry treat it as that command. */
  parsed: ParsedFastVoiceCommand;
  /** The plan by the bound timer's id; the timer branch carries it out instead of resolving a name. */
  plan?: FastVoiceTimerPlan;
  /** The unit the binding made from it keeps for the next bare number. */
  unit: TimerUnit | null;
  /** The bound timer is no longer running: the reply says so and the binding is dropped. */
  gone?: boolean;
}

export class FastFollowUps {
  private readonly now: () => number;
  private held: { binding: TimerBinding } | { question: TimerQuestion | WatchQuestion } | null =
    null;

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? Date.now;
  }

  /** Remember a timer action. Replaces whatever is held, binding or question. */
  bind(binding: Omit<TimerBinding, "at">): void {
    this.held = { binding: { ...binding, at: this.now() } };
  }

  /** Remember one open question. Replaces whatever is held, binding or question. */
  ask(question: Omit<TimerQuestion, "at"> | Omit<WatchQuestion, "at">): void {
    this.held = { question: { ...question, at: this.now() } as TimerQuestion | WatchQuestion };
  }

  binding(): TimerBinding | null {
    this.dropIfExpired();
    return this.held !== null && "binding" in this.held ? this.held.binding : null;
  }

  question(): TimerQuestion | WatchQuestion | null {
    this.dropIfExpired();
    return this.held !== null && "question" in this.held ? this.held.question : null;
  }

  isLive(): boolean {
    this.dropIfExpired();
    return this.held !== null;
  }

  clear(): void {
    this.held = null;
  }

  /**
   * Reads his words as a follow-up to the timer bound now: a pure time value after an edit marker
   * ("make that fifteen", "25 minutes instead"), or "give it 5 more minutes", which names no timer.
   * Null when nothing is bound or the words are not one. It changes nothing, so a dry run reads too.
   */
  read(utterance: string, timers: FastVoiceTimerManager | null): FollowUpReading | null {
    const binding = this.binding();
    if (binding === null || timers === null) return null;
    // The PC's own additions (a pointed element, what she was saying when he cut in) are not his.
    const words = cleanUtterance(ownerWordsOf(utterance));
    if (!words || words.length > MAX_FOLLOW_UP_CHARS) return null;
    const explicit = parseFastVoiceCommand(words);
    if (explicit !== null) {
      // Any other command he said in full stays that command.
      if (explicit.kind !== "timer" || explicit.subcommand !== "extend" || !explicit.implicit) {
        return null;
      }
      return extendReading(explicit, binding, timers, explicit.addMs, spokenTimeUnit(words));
    }
    const edit = editOf(words);
    if (edit === null) return null;
    const time = readTimeValue(edit.value, referenceOf(binding));
    if (time === null || isHoldOn(edit, time)) return null;
    if ("unclear" in time) return clarifyReading("unclear_correction", UNCLEAR_CORRECTION_REPLY);
    if (time.more) {
      const parsed: ParsedFastVoiceCommand = {
        kind: "timer",
        subcommand: "extend",
        addMs: time.ms,
        labelQuery: binding.label,
        implicit: false,
      };
      return extendReading(parsed, binding, timers, time.ms, time.unit);
    }
    return binding.action === "extend"
      ? amendReading(binding, timers, time.ms, time.unit)
      : replaceReading(binding, timers, time.ms, time.unit);
  }

  /**
   * Updates the memory once a matched command's outcome is known. A set of one timer, an extend
   * or a change (bound or not) binds to that timer and renews the window. A timer status or a
   * watch list leaves it. A bound edit she refused leaves it exactly as it was, unless its timer
   * is gone. Anything else clears it. A dry run changes nothing.
   */
  noteOutcome(
    result: FastVoiceCommandResult,
    reading: FollowUpReading | null,
    dryRun: boolean,
    heard: { parsed: ParsedFastVoiceCommand; utterance: string },
  ): void {
    if (dryRun || !result.matched) return;
    const { parsed } = heard;
    const looksOnly =
      (parsed.kind === "timer" && parsed.subcommand === "status") ||
      (parsed.kind === "watch" && parsed.subcommand === "list");
    if (looksOnly) return;
    if (reading !== null && !result.ok) {
      if (reading.gone === true) this.clear();
      return;
    }
    const unit = reading !== null ? reading.unit : spokenTimeUnit(ownerWordsOf(heard.utterance));
    const binding = bindingAfter(result, unit);
    if (binding === null) this.clear();
    else this.bind(binding);
  }

  private dropIfExpired(): void {
    if (this.held === null) return;
    const at = "binding" in this.held ? this.held.binding.at : this.held.question.at;
    if (this.now() - at > FOLLOW_UP_WINDOW_MS) this.held = null;
  }
}

/** Words that may open a follow-up without changing it: "um, make that fifteen". */
const LEAD_FILLERS_RE = /^(?:(?:um+|uh+|er+|oh|ok(?:ay)?|so|well|hmm+|please|sorry|oops)\b[\s,]*)*/;
/** Edit markers before the new time: "make that", "make it", "actually", "change it to", "no". */
const LEAD_MARKERS_RE = /^(?:(?:actually|no|make (?:that|it)|change (?:it|that) to)\b[\s,:]*)+/;
/** The markers that plainly ask for a new length; "no" and "actually" alone also open a pause. */
const FIRM_MARKER_RE = /\b(?:make (?:that|it)|change (?:it|that) to)\b/;
/** "… instead" after the new time, then any politeness. Always matches (at the end, if nowhere else). */
const TAIL_RE = /(?:[\s,]+(instead))?(?:[\s,]+(?:please|thanks|thank you))?$/;
/** "a minute", "one minute": also how a pause is said ("no, one minute"). */
const PAUSE_MINUTE_RE = /^(?:a|an|one|1) (?:minute|min)$/;

/**
 * What follows an edit marker, when the words carry one: "fifteen" from "make that fifteen",
 * "25 minutes" from "25 minutes instead". Null without a marker, so a lone number never binds.
 * `firm`: a marker other than "no" / "actually" was said.
 */
function editOf(words: string): { value: string; firm: boolean } | null {
  const text = words.toLowerCase().replace(LEAD_FILLERS_RE, "");
  const lead = LEAD_MARKERS_RE.exec(text)?.[0] ?? "";
  const rest = text.slice(lead.length);
  const tail = TAIL_RE.exec(rest);
  const instead = tail?.[1] !== undefined;
  if (lead === "" && !instead) return null;
  const value = (tail ? rest.slice(0, tail.index) : rest).trim();
  return { value, firm: instead || FIRM_MARKER_RE.test(lead) };
}

/**
 * "Actually, one sec", "no, a minute": a pause, not a new length, so it never binds. A second is
 * never a sensible edit after any marker; a minute binds only behind a firm marker ("make that
 * one minute", "change it to a minute", "a minute instead").
 */
function isHoldOn(
  edit: { value: string; firm: boolean },
  time: NonNullable<ReturnType<typeof readTimeValue>>,
): boolean {
  if ("unclear" in time) return false;
  return time.ms === 1_000 || (!edit.firm && PAUSE_MINUTE_RE.test(edit.value));
}

/** What a bare number is read against: the amount added after an extend, else the timer's length. */
function referenceOf(binding: TimerBinding): { ms: number; unit: TimerUnit | null } {
  const ms =
    binding.action === "extend" && binding.addMs !== undefined ? binding.addMs : binding.durationMs;
  return { ms, unit: binding.unit };
}

function boundTimer(
  binding: TimerBinding,
  timers: FastVoiceTimerManager,
): ActiveVoiceTimer | undefined {
  return timers.listActive().find((t) => t.id === binding.timerId);
}

const OUT_OF_RANGE_REPLY = `${TIMER_RANGE_WORDS}, so I left your timers as they were.`;

/** Unclear or out of range: the reply asks him to try again, and nothing changes. */
function clarifyReading(
  reason: "unclear_correction" | "out_of_range",
  reply: string,
): FollowUpReading {
  return {
    parsed: { kind: "timer", subcommand: "clarify", reason, reply },
    plan:
      reason === "out_of_range"
        ? { action: "decline", reply }
        : { action: "ask", reply, candidateIds: [] },
    unit: null,
  };
}

/** The bound timer fired or was cancelled: say so, and try no other timer. */
function goneReading(parsed: ParsedFastVoiceCommand, binding: TimerBinding): FollowUpReading {
  const name = timerName(binding.label);
  const reply = `${name.charAt(0).toUpperCase()}${name.slice(1)} isn't running any more.`;
  return { parsed, plan: { action: "decline", reply }, unit: null, gone: true };
}

/** A new length for the bound timer, through the explicit change's own branch. */
function replaceReading(
  binding: TimerBinding,
  timers: FastVoiceTimerManager,
  durationMs: number,
  unit: TimerUnit | null,
): FollowUpReading {
  if (!timerInRange(durationMs)) return clarifyReading("out_of_range", OUT_OF_RANGE_REPLY);
  const parsed: ParsedFastVoiceCommand = {
    kind: "timer",
    subcommand: "replace",
    durationMs,
    labelQuery: binding.label,
  };
  const timer = boundTimer(binding, timers);
  if (!timer) return goneReading(parsed, binding);
  return {
    parsed,
    plan: { action: "replace", timerId: timer.id, label: timer.label, durationMs },
    unit,
  };
}

/** Time added to the bound timer ("five more", "give it 5 more minutes"). */
function extendReading(
  parsed: ParsedFastVoiceCommand,
  binding: TimerBinding,
  timers: FastVoiceTimerManager,
  addMs: number,
  unit: TimerUnit | null,
): FollowUpReading {
  if (!timerInRange(addMs)) return clarifyReading("out_of_range", OUT_OF_RANGE_REPLY);
  const timer = boundTimer(binding, timers);
  if (!timer) return goneReading(parsed, binding);
  const remainingMs = timers.remainingMsOf(timer) + addMs;
  if (!timerInRange(remainingMs)) {
    return { parsed, plan: { action: "decline", reply: extendTooLongReply(timer.label) }, unit };
  }
  return {
    parsed,
    plan: { action: "extend", timerId: timer.id, label: timer.label, addMs, remainingMs },
    unit,
  };
}

/** Just after an extend, a new time fixes the amount added, counted from the expiry before it. */
function amendReading(
  binding: TimerBinding,
  timers: FastVoiceTimerManager,
  addMs: number,
  unit: TimerUnit | null,
): FollowUpReading {
  const { addMs: oldAddMs, expiresBeforeExtendMs } = binding;
  if (oldAddMs === undefined || expiresBeforeExtendMs === undefined) {
    return replaceReading(binding, timers, addMs, unit);
  }
  if (!timerInRange(addMs)) return clarifyReading("out_of_range", OUT_OF_RANGE_REPLY);
  const parsed: ParsedFastVoiceCommand = {
    kind: "timer",
    subcommand: "extend",
    addMs,
    labelQuery: binding.label,
    implicit: false,
  };
  const timer = boundTimer(binding, timers);
  if (!timer) return goneReading(parsed, binding);
  // By the manager's own clock: what is left now, moved by where the new amount puts the expiry.
  const remainingMs =
    timers.remainingMsOf(timer) + (expiresBeforeExtendMs + addMs - Date.parse(timer.expiresAt));
  if (!timerInRange(remainingMs)) return clarifyReading("out_of_range", OUT_OF_RANGE_REPLY);
  return {
    parsed,
    plan: {
      action: "amend_extend",
      timerId: timer.id,
      label: timer.label,
      oldAddMs,
      addMs,
      remainingMs,
      sharedUnit: unit !== null && unit === binding.unit ? unit : null,
    },
    unit,
  };
}

/** The binding a successful set of one timer, extend or change leaves; null for anything else. */
function bindingAfter(
  result: Extract<FastVoiceCommandResult, { matched: true }>,
  unit: TimerUnit | null,
): Omit<TimerBinding, "at"> | null {
  const { timerPlan: plan, timer } = result;
  if (!result.ok || plan === undefined || timer === undefined) return null;
  const base = { timerId: timer.id, label: timer.label, durationMs: timer.durationMs, unit };
  switch (plan.action) {
    case "set":
      return result.createdTimers?.length === 1 ? { ...base, action: "set" } : null;
    case "replace":
      return { ...base, action: "replace" };
    case "extend":
    case "amend_extend": {
      const addMs = Math.round(plan.addMs);
      const expiresBeforeExtendMs = Date.parse(timer.expiresAt) - addMs;
      return { ...base, action: "extend", addMs, expiresBeforeExtendMs };
    }
    default:
      return null;
  }
}
