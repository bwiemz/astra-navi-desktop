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
  TIMERS_NAMED_IN_QUESTION,
  timersNamed,
  UNCLEAR_CORRECTION_REPLY,
  whichTimerQuestion,
  type ActiveVoiceTimer,
  type FastVoiceCommandResult,
  type FastVoiceTimerManager,
  type FastVoiceTimerPlan,
  type ParsedFastVoiceCommand,
  type TimerUnit,
  type WatchAnswer,
  type WatchCandidate,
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

/**
 * The command her "which one?" waits to finish. `unit`: the unit its time was said in, which the
 * binding an answer leaves keeps for the next bare number.
 */
export type TimerAskCommand =
  | { kind: "extend"; addMs: number; unit: TimerUnit | null }
  | { kind: "replace"; durationMs: number; unit: TimerUnit | null }
  | { kind: "cancel" }
  | { kind: "status" };

export interface TimerQuestion {
  kind: "timer";
  command: TimerAskCommand;
  candidateIds: string[]; // spoken order
  /** `labels[i]` names `candidateIds[i]`, so a timer gone since she asked can still be named. */
  labels: string[];
  spokenCount: number; // at most 4
  at: number;
}

export interface WatchQuestion {
  kind: "watch";
  candidates: WatchCandidate[]; // spoken order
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
  /** An answer to her watch question: the watch to stop by its id, a narrower question, or none. */
  watchTarget?: WatchAnswer;
  /** It answers her open question, which it spends whatever comes of it, unless it asks again. */
  answer?: boolean;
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

  /** Drops an open question and leaves a binding as it is: what he said was no answer. */
  dropQuestion(): void {
    if (this.held !== null && "question" in this.held) this.held = null;
  }

  /**
   * Reads his words as a follow-up to the timer bound now: a pure time value after an edit marker
   * ("make that fifteen", "25 minutes instead"), or "give it 5 more minutes", which names no timer.
   * While her "which one?" is open, reads them as its answer instead: a name, an ordinal of the
   * list she said, "both" (for a cancel) or "neither" (see `answerReading`). Null when nothing is
   * held or the words are not one. It changes nothing, so a dry run reads too.
   */
  read(utterance: string, timers: FastVoiceTimerManager | null): FollowUpReading | null {
    const question = this.question();
    if (question !== null) {
      const reading = answerReading(question, utterance, timers);
      return reading === null ? null : { ...reading, answer: true };
    }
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
   * Updates the memory once a matched command's outcome is known. A "which one?" that names timers
   * or watches to choose from is held as the open question. A set of one timer, an extend or a
   * change (bound, answered or neither) binds to that timer and renews the window. A watch list
   * leaves it, and so does a timer status, except that a binding stays only when the status was
   * about the bound timer alone. A bound edit she refused leaves it exactly as it was, unless its
   * timer is gone. An answer spends the question whatever came of it. Anything else clears it.
   * A dry run changes nothing.
   */
  noteOutcome(
    result: FastVoiceCommandResult,
    reading: FollowUpReading | null,
    dryRun: boolean,
    heard: { parsed: ParsedFastVoiceCommand; utterance: string },
  ): void {
    if (dryRun || !result.matched) return;
    const { parsed } = heard;
    const unit = reading !== null ? reading.unit : spokenTimeUnit(ownerWordsOf(heard.utterance));
    const question = questionAfter(result, parsed, unit);
    if (question !== null) {
      this.ask(question);
      return;
    }
    if (reading?.answer !== true) {
      if (parsed.kind === "watch" && parsed.subcommand === "list") return;
      if (parsed.kind === "timer" && parsed.subcommand === "status") {
        // An open question stays: an answer is read only against her candidates. A binding stays
        // only if he asked about its timer, or a bare edit next would change one he did not mean.
        const binding = this.binding();
        if (binding !== null && !aboutBoundAlone(binding, parsed.labelQuery, result.activeTimers)) {
          this.clear();
        }
        return;
      }
      if (reading !== null && !result.ok) {
        if (reading.gone === true) this.clear();
        return;
      }
    }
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
/** A bare one, no unit said, or one more: "No one.", "Actually, one more" answer someone else. */
const BARE_ONE_RE = /^(?:one|1)(?: more)?$/;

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

/** A bare number is placed as against a ten-minute timer, so "no one" is a pause, as when bound. */
const SHAPE_REFERENCE = { ms: 10 * 60_000, unit: "m" } as const;

/**
 * Whether his words have the shape of a timer edit ("make that fifteen", "25 minutes instead")
 * with no timer bound: what `read` would take for one once a timer is. Used where no memory is
 * held (an attached desktop) or nothing is bound yet (a word he teaches). "Which one?" answers
 * are not shapes: they are only answers while her question is open.
 */
export function isTimerEditShape(utterance: string): boolean {
  const words = cleanUtterance(ownerWordsOf(utterance));
  if (!words || words.length > MAX_FOLLOW_UP_CHARS) return false;
  if (parseFastVoiceCommand(words) !== null) return false;
  const edit = editOf(words);
  if (edit === null) return false;
  const time = readTimeValue(edit.value, SHAPE_REFERENCE);
  return time !== null && !isHoldOn(edit, time);
}

/**
 * "Actually, one sec", "no, a minute": a pause, not a new length, so it never binds. A second is
 * never a sensible edit after any marker; a minute binds only behind a firm marker ("make that
 * one minute", "change it to a minute", "a minute instead"). So does a bare one or one more:
 * "No one." and "Actually, one more" behind only "no" or "actually" never bind.
 */
function isHoldOn(
  edit: { value: string; firm: boolean },
  time: NonNullable<ReturnType<typeof readTimeValue>>,
): boolean {
  if ("unclear" in time) return false;
  if (time.ms === 1_000) return true;
  return !edit.firm && (PAUSE_MINUTE_RE.test(edit.value) || BARE_ONE_RE.test(edit.value));
}

/**
 * Whether a timer status was about the bound timer alone: the name it gave fits that timer and no
 * other running one (the `timersNamed` rule the status itself uses), or it gave none while that
 * timer is the only one running.
 */
function aboutBoundAlone(
  binding: TimerBinding,
  labelQuery: string | null,
  active: readonly ActiveVoiceTimer[] = [],
): boolean {
  const covered = labelQuery?.trim() ? timersNamed(active, labelQuery) : active;
  const [only] = covered;
  return covered.length === 1 && only?.id === binding.timerId;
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

/** The timer meant fired or was cancelled: say so, and try no other timer. */
function goneReading(parsed: ParsedFastVoiceCommand, label: string): FollowUpReading {
  const name = timerName(label);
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
  if (!timer) return goneReading(parsed, binding.label);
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
  if (!timer) return goneReading(parsed, binding.label);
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
  if (!timer) return goneReading(parsed, binding.label);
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

// ---------- Answers to "which one?" ----------

/** A leading "the": "the pasta one". */
const ANSWER_LEAD_RE = /^the\s+/;
/** Trailing words that do not change a timer answer: "the pasta one", "the second timer please". */
const TIMER_ANSWER_TAIL_RE = /(?:\s+(?:one|timer|please))+$/;
/** The same for a watch, where "the Orbit build" names Orbit, as "stop watching" reads it. */
const WATCH_ANSWER_TAIL_RE = /(?:\s+(?:one|build|project|please))+$/;
/**
 * "Neither", "none of them", "leave them", "leave it": keep them all as they are. A leading "no"
 * or "nah" ("no, leave them") changes nothing either.
 */
const NEITHER_RE =
  /^(?:(?:no|nah) )?(?:(?:neither|none)(?: of them)?|leave (?:them|it)(?: alone| be)?)$/;
/** "Both", "all of them": every candidate, which only a cancel takes. */
const ALL_OF_THEM_RE = /^(?:both|all)(?: of them)?$/;
const ORDINALS: ReadonlyMap<string, number> = new Map([
  ["first", 1],
  ["1st", 1],
  ["second", 2],
  ["2nd", 2],
  ["third", 3],
  ["3rd", 3],
  ["fourth", 4],
  ["4th", 4],
]);

const LEFT_TIMERS_REPLY = "Okay, I left them as they are.";
const NONE_STILL_RUNNING_REPLY = "None of those timers is running any more.";

/**
 * His words as an answer: the whole utterance, lower case, without punctuation, the PC's
 * additions, opening fillers, a leading "the" or the trailing words `tail` takes. Null when they
 * are a command of their own, so that command runs as it always has.
 */
function answerWordsOf(utterance: string, tail: RegExp): string | null {
  const words = cleanUtterance(ownerWordsOf(utterance));
  if (!words || words.length > MAX_FOLLOW_UP_CHARS) return null;
  if (parseFastVoiceCommand(words) !== null) return null;
  const answer = words
    .toLowerCase()
    .replace(/[,;:.!?]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(LEAD_FILLERS_RE, "")
    .replace(ANSWER_LEAD_RE, "")
    .replace(tail, "")
    .trim();
  return answer === "" ? null : answer;
}

/**
 * The place (from 1) in the list she said that an ordinal names, or 0 when she named no such
 * place: "the third one" after two, or "the last one" after "N more", whose last named is not the
 * last. Null when the words are no ordinal.
 */
function spokenPlace(words: string, spokenCount: number, total: number): number | null {
  const place = words === "last" ? (total > spokenCount ? 0 : spokenCount) : ORDINALS.get(words);
  if (place === undefined) return null;
  return place <= spokenCount ? place : 0;
}

/**
 * Reads his words as the answer to her open question, matched against the whole utterance so her
 * own question echoed back is none. Null when they are no answer.
 */
function answerReading(
  question: TimerQuestion | WatchQuestion,
  utterance: string,
  timers: FastVoiceTimerManager | null,
): FollowUpReading | null {
  if (question.kind === "watch") {
    const words = answerWordsOf(utterance, WATCH_ANSWER_TAIL_RE);
    return words === null ? null : watchAnswerReading(question, words);
  }
  const words = answerWordsOf(utterance, TIMER_ANSWER_TAIL_RE);
  return words === null || timers === null ? null : timerAnswerReading(question, words, timers);
}

function timerAnswerReading(
  question: TimerQuestion,
  words: string,
  timers: FastVoiceTimerManager,
): FollowUpReading | null {
  const { command } = question;
  const candidates = question.candidateIds.map((id, i) => ({
    id,
    label: question.labels[i] ?? "timer",
  }));
  if (NEITHER_RE.test(words)) {
    return {
      parsed: askedParsed(command, null),
      plan: { action: "leave", reply: LEFT_TIMERS_REPLY },
      unit: null,
    };
  }
  if (ALL_OF_THEM_RE.test(words)) {
    return command.kind === "cancel" ? cancelEachReading(candidates, timers) : null;
  }
  const place = spokenPlace(words, question.spokenCount, candidates.length);
  if (place !== null) {
    const chosen = candidates[place - 1];
    return chosen ? finishReading(command, chosen, timers) : null;
  }
  // A name, by the whole-word rule of `timersNamed`, over her candidates only.
  const fits = timersNamed(candidates, words);
  const [only] = fits;
  if (!only) return null;
  if (fits.length === 1) return finishReading(command, only, timers);
  // Several fit (two pasta timers): ask again among those still running. When fewer than two
  // still run, one he may have meant is gone: say so and change nothing rather than guess. While
  // one of them runs, "the pasta timer isn't running" would be false, so the reply says "one of",
  // and names them by his words: they fit "pasta" whatever else their names say ("spicy pasta",
  // "pasta sauce"), and timers with no name fit "timer".
  const active = timers.listActive();
  const running = fits.flatMap((c) => active.filter((t) => t.id === c.id));
  if (running.length < 2) {
    const gone = fits.find((c) => !running.some((t) => t.id === c.id)) ?? only;
    const parsed = askedParsed(command, gone.label);
    if (running.length === 0) return goneReading(parsed, gone.label);
    const theyFit = words === "timer" ? "the timers" : `the ${words} timers`;
    const reply = `One of ${theyFit} isn't running any more, so I left them as they are.`;
    return { parsed, plan: { action: "decline", reply }, unit: null, gone: true };
  }
  return {
    parsed: askedParsed(command, words),
    plan: {
      action: "ask",
      reply: whichTimerQuestion(running, timers),
      candidateIds: running.map((t) => t.id),
    },
    unit: askedUnit(command),
  };
}

/** The asked command finished on one timer, by its id; a timer gone since she asked is said so. */
function finishReading(
  command: TimerAskCommand,
  candidate: { id: string; label: string },
  timers: FastVoiceTimerManager,
): FollowUpReading {
  const parsed = askedParsed(command, candidate.label);
  const timer = timers.listActive().find((t) => t.id === candidate.id);
  if (!timer) return goneReading(parsed, candidate.label);
  const { id: timerId, label } = timer;
  switch (command.kind) {
    case "extend": {
      const { addMs } = command;
      const remainingMs = timers.remainingMsOf(timer) + addMs;
      const plan: FastVoiceTimerPlan = timerInRange(remainingMs)
        ? { action: "extend", timerId, label, addMs, remainingMs }
        : { action: "decline", reply: extendTooLongReply(label) };
      return { parsed, plan, unit: command.unit };
    }
    case "replace":
      return {
        parsed,
        plan: { action: "replace", timerId, label, durationMs: command.durationMs },
        unit: command.unit,
      };
    case "cancel":
      return {
        parsed,
        plan: { action: "cancel", timerIds: [timerId], labels: [label], all: false },
        unit: null,
      };
    case "status":
      return { parsed, plan: { action: "status", labelQuery: label }, unit: null };
  }
}

/** "Both" after a cancel: every candidate still running, and only those. */
function cancelEachReading(
  candidates: readonly { id: string; label: string }[],
  timers: FastVoiceTimerManager,
): FollowUpReading {
  const parsed: ParsedFastVoiceCommand = {
    kind: "timer",
    subcommand: "cancel",
    labelQuery: null,
    all: false,
  };
  const active = timers.listActive();
  const running = candidates.flatMap((c) => active.filter((t) => t.id === c.id));
  if (running.length === 0) {
    return {
      parsed,
      plan: { action: "decline", reply: NONE_STILL_RUNNING_REPLY },
      unit: null,
      gone: true,
    };
  }
  return {
    parsed,
    plan: {
      action: "cancel",
      timerIds: running.map((t) => t.id),
      labels: running.map((t) => t.label),
      all: false,
    },
    unit: null,
  };
}

function watchAnswerReading(question: WatchQuestion, words: string): FollowUpReading | null {
  const cancel = (target: string | null): ParsedFastVoiceCommand => ({
    kind: "watch",
    subcommand: "cancel",
    target,
  });
  const stop = (candidate: WatchCandidate): FollowUpReading => ({
    parsed: cancel(candidate.name),
    unit: null,
    watchTarget: { action: "stop", candidate },
  });
  if (NEITHER_RE.test(words)) {
    return { parsed: cancel(null), unit: null, watchTarget: { action: "leave" } };
  }
  const { candidates } = question;
  const place = spokenPlace(words, question.spokenCount, candidates.length);
  if (place !== null) {
    const chosen = candidates[place - 1];
    return chosen ? stop(chosen) : null;
  }
  const fits = timersNamed(
    candidates.map((candidate) => ({ candidate, label: candidate.name })),
    words,
  ).map((fit) => fit.candidate);
  const [only] = fits;
  if (!only) return null;
  if (fits.length === 1) return stop(only);
  return { parsed: cancel(words), unit: null, watchTarget: { action: "ask", candidates: fits } };
}

/** The explicit command an answer stands for: the asked one, naming the timer chosen. */
function askedParsed(command: TimerAskCommand, labelQuery: string | null): ParsedFastVoiceCommand {
  switch (command.kind) {
    case "extend":
      return {
        kind: "timer",
        subcommand: "extend",
        addMs: command.addMs,
        labelQuery,
        implicit: false,
      };
    case "replace":
      return { kind: "timer", subcommand: "replace", durationMs: command.durationMs, labelQuery };
    case "cancel":
      return { kind: "timer", subcommand: "cancel", labelQuery, all: false };
    case "status":
      return { kind: "timer", subcommand: "status", labelQuery };
  }
}

function askedUnit(command: TimerAskCommand): TimerUnit | null {
  return command.kind === "extend" || command.kind === "replace" ? command.unit : null;
}

/** The command a timer "which one?" waits to finish, from the command that asked it. */
function askedCommand(
  parsed: ParsedFastVoiceCommand,
  unit: TimerUnit | null,
): TimerAskCommand | null {
  if (parsed.kind !== "timer") return null;
  switch (parsed.subcommand) {
    case "extend":
      return { kind: "extend", addMs: parsed.addMs, unit };
    case "replace":
      return { kind: "replace", durationMs: parsed.durationMs, unit };
    case "cancel":
      return { kind: "cancel" };
    case "status":
      return { kind: "status" };
    default:
      return null;
  }
}

/** The question her reply asked, when it named timers or watches to choose from; else null. */
function questionAfter(
  result: Extract<FastVoiceCommandResult, { matched: true }>,
  parsed: ParsedFastVoiceCommand,
  unit: TimerUnit | null,
): Omit<TimerQuestion, "at"> | Omit<WatchQuestion, "at"> | null {
  const { timerPlan: plan, watchCandidates } = result;
  if (plan?.action === "ask" && plan.candidateIds.length > 0) {
    const command = askedCommand(parsed, unit);
    if (command === null) return null;
    const labelOf = new Map((result.activeTimers ?? []).map((t) => [t.id, t.label]));
    return {
      kind: "timer",
      command,
      candidateIds: [...plan.candidateIds],
      labels: plan.candidateIds.map((id) => labelOf.get(id) ?? "timer"),
      spokenCount: Math.min(TIMERS_NAMED_IN_QUESTION, plan.candidateIds.length),
    };
  }
  if (watchCandidates !== undefined && watchCandidates.length > 0) {
    return {
      kind: "watch",
      candidates: [...watchCandidates],
      spokenCount: watchCandidates.length,
    };
  }
  return null;
}
