import type { CompletionClaimKind } from "./types.ts";

/**
 * The few things she can switch, set or cancel on the computer, and the words that say it was
 * done. Every check reads this one table, so that they cannot disagree about what is a claim.
 *
 * Two forms count as a claim that something was done:
 * - `did`: the verb with its object ("paused the music"), said of herself or opening a sentence.
 * - `was`: an event in the passive ("the music has been paused", "Wi-Fi is now turned off").
 *
 * A present state ("the volume is at 40%", "Dark mode is enabled by default in that app") says how
 * things are and not that she made them so. It is `state`, and counts only when a call that was
 * meant to bring it about has just failed.
 */
export interface DeviceActionWords {
  readonly kind: CompletionClaimKind;
  readonly label: string;
  /** Other kinds of call that bring the same thing about. */
  readonly backedBy?: readonly CompletionClaimKind[];
  readonly did: string;
  readonly was: string;
  readonly state: string;
}

const DETERMINER = String.raw`(?:(?:the|your|my|our|that|this)\s+)?`;
const SWITCHED = String.raw`(?:turned(?:-|\s+)(?:on|off)|enabled|disabled|toggled|switched(?:-|\s+)(?:on|off))`;
/**
 * The words before a verb in the passive that make it an event: "was", "has been", "is now". A bare
 * "is" ("is turned off during takeoff") only describes.
 */
export const PASSIVE_EVENT_AUX = String.raw`(?:(?:\s+(?:was|were|got|(?:has|have)\s+(?:(?:now|just|already|successfully)\s+)?been)|'s\s+(?:(?:now|just|already|successfully)\s+)?been)(?:\s+(?:now|just|already|successfully|completely|fully))?|(?:\s+(?:is|are)|'s)\s+now)\s+`;
const IS = String.raw`(?:\s+(?:is|are)|'s)\s+`;

/** "The music was paused by the host." */
const NOT_BY_OTHERS = String.raw`(?!\s+by\s+(?!me\b|astra\b))`;

/** `on` and `off` are a state as well as a result, so only "is now off" or "is off now" tells of a change. */
const NOW_ON_OR_OFF = String.raw`${IS}(?:now\s+(?:on|off)|(?:on|off)\s+now)\b`;

function switched(kind: CompletionClaimKind, label: string, object: string): DeviceActionWords {
  return {
    kind,
    label,
    did: String.raw`(?:${SWITCHED}\s+${DETERMINER}${object}|(?:turned|switched)\s+${DETERMINER}${object}\s+(?:back\s+)?(?:on|off))\b`,
    was: String.raw`\b${object}${PASSIVE_EVENT_AUX}${SWITCHED}\b${NOT_BY_OTHERS}`,
    state: String.raw`\b${object}(?:${IS}${SWITCHED}\b|${NOW_ON_OR_OFF})`,
  };
}

const MEDIA = String.raw`(?:music|song|track|playback|audio|media)`;
const MEDIA_VERB = String.raw`(?:paused|resumed|un-?paused|skipped|stopped|played)`;
const VOLUME = String.raw`(?:volume|audio(?:\s+volume)?|sound(?:\s+volume)?)`;
const VOLUME_VERB = String.raw`(?:set\s+to\s+\d+|adjusted|changed|raised|lowered|turned\s+(?:up|down|off)|muted|un-?muted)`;
const REMINDER = String.raw`(?:reminders?|alarms?|timers?)`;
const MOVED = String.raw`(?:moved|rescheduled|postponed|snoozed|pushed\s+back)`;
const CANCELLED = String.raw`(?:cancell?ed|deleted|removed|cleared|dismissed)`;

export const DEVICE_ACTION_WORDS: readonly DeviceActionWords[] = [
  switched(
    "dnd_toggle",
    "Do Not Disturb toggle",
    String.raw`(?:do\s+not\s+disturb|dnd|focus\s+mode|quiet\s+hours)`,
  ),
  switched(
    "system_setting",
    "system setting change",
    String.raw`(?:dark\s+mode|light\s+mode|bluetooth|wi-?fi|airplane\s+mode|night\s+light|brightness)`,
  ),
  {
    ...switched("system_setting", "notification setting change", "notifications?"),
    // Asking to be told when a build ends is "turning on notifications" for it.
    backedBy: ["dnd_toggle", "reminder_create"],
  },
  {
    kind: "media_control",
    label: "media playback control",
    did: String.raw`${MEDIA_VERB}\s+(?:to\s+)?${DETERMINER}(?:(?:next|previous|last|current)\s+)?${MEDIA}\b`,
    was: String.raw`\b(?:music|song|track|playback|media)${PASSIVE_EVENT_AUX}(?:paused|resumed|un-?paused|skipped|stopped)\b${NOT_BY_OTHERS}`,
    state: String.raw`\b(?:music|song|track|playback|media)${IS}(?:paused|un-?paused|skipped|stopped)\b`,
  },
  {
    kind: "audio_volume",
    label: "audio volume change",
    did: String.raw`(?:(?:set|adjusted|changed|raised|lowered|turned\s+(?:up|down|off)|muted|un-?muted)\s+${DETERMINER}${VOLUME}|turned\s+${DETERMINER}${VOLUME}\s+(?:back\s+)?(?:up|down|off))\b`,
    was: String.raw`\b(?:volume|audio|sound)${PASSIVE_EVENT_AUX}${VOLUME_VERB}\b${NOT_BY_OTHERS}`,
    state: String.raw`\b(?:volume|audio|sound)${IS}(?:${VOLUME_VERB}\b|now\s+at\s+\d+|at\s+\d+\s*(?:%|percent)?\s+now\b)`,
  },
  {
    kind: "reminder_cancel",
    label: "reminder cancel",
    did: String.raw`${CANCELLED}\s+${DETERMINER}(?:[\w-]+\s+)?${REMINDER}\b`,
    // A reminder is only ever cancelled by someone cancelling it, so here "is cancelled" is an event.
    was: String.raw`\b${REMINDER}(?:${PASSIVE_EVENT_AUX}|${IS}(?:already\s+)?)${CANCELLED}\b${NOT_BY_OTHERS}`,
    state: String.raw`\b${REMINDER}${IS}gone\b`,
  },
  {
    kind: "reminder_create",
    label: "reminder change",
    backedBy: ["calendar_write"],
    did: String.raw`${MOVED}\s+${DETERMINER}(?:[\w-]+\s+)?${REMINDER}\b`,
    was: String.raw`\b${REMINDER}(?:${PASSIVE_EVENT_AUX}|${IS}(?:already\s+)?)${MOVED}\b${NOT_BY_OTHERS}`,
    state: String.raw`\b${REMINDER}${IS}now\s+(?:set\s+)?(?:for|at)\b`,
  },
];

/** True for a sentence that tells the state one of these things is in. */
export const DEVICE_STATE_RE = new RegExp(DEVICE_ACTION_WORDS.map((words) => words.state).join("|"), "i");

/** "I", "we", "Astra" and "AI-chan" with the words that may stand before the verb. */
export const SHE_DID_LEAD = String.raw`\b(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?|astra(?:\s+navi)?(?:'s|\s+has)?|ai-?chan(?:'s|\s+has)?)\s+(?:(?:just|already|now|also|successfully|officially|gone\s+ahead\s+and)\s+)*`;

/**
 * A sentence that opens with the verb ("Done, paused the music."). "Set the volume to 40%" alone
 * reads the same as advice, so `set` counts only after "Done".
 */
const SENTENCE_LEAD = String.raw`(?:^|[.!?;\n]\s*)(?:(?:done|okay|ok|sure|all\s+set|all\s+done|finished|completed)\s*[-—–:,.!]\s*|(?!set\b))(?:(?:just|already|now|successfully)\s+)*`;

/** "Deleted reminders cannot be restored": there the verb describes the thing and claims nothing. */
const NOT_A_DESCRIPTION = String.raw`(?!\s+(?:is|are|was|were|can|can't|cannot|could|will|won't|would|do|does|don't|doesn't|stay|stays|remain|remains)\b)`;

const DID_ANY = DEVICE_ACTION_WORDS.map((words) => words.did).join("|");
const WAS_ANY = DEVICE_ACTION_WORDS.map((words) => words.was).join("|");

/** False for most sentences, which then need not be held against each row of the table. */
export const DEVICE_WORDS_RE = new RegExp(`${DID_ANY}|${WAS_ANY}`, "i");

/**
 * Wider than the table, for a sentence she says of herself: she has no lamp, no subscription and
 * no meeting of her own, so switching or cancelling a named thing is a claim about a tool.
 */
const SHE_DID_OTHER = String.raw`(?:${SWITCHED}\s+(?:the|your|my|our|that|this|all)\s+\w+|(?:turned|switched)\s+(?:the|your|my|our|that|this)\s+[\w-]+(?:\s+[\w-]+)?\s+(?:back\s+)?(?:on|off)\b|cancell?ed\s+(?:the|your|our)\s+\w+|un-?muted\s+(?:the|your)\s+\w+|muted\s+(?:the|your)\s+\w+|switched(?:\s+(?:over|back))?\s+to\s+(?:the\s+)?(?:dark|light)\s+mode\b|(?:switched(?:\s+(?:over|back))?\s+to|checked(?:-|\s+)out)\s+(?:(?:the|your|my)\s+)?(?:[a-z0-9._/-]+\s+branch|(?:main|master|dev|develop|staging|prod|production|trunk|release)\b)|(?:paused|resumed)\s+(?:the|your)\s+(?:mission|download|video|podcast|movie|timer|recording|player)\b|(?:raised|lowered|adjusted|set)\s+(?:(?:the|your)\s+)?(?:screen\s+)?brightness\b|(?:moved|rescheduled|postponed)\s+(?:the|your)\s+(?:[\w-]+\s+)?(?:meeting|appointment|event|call)\b)`;

/** One word as the whole sentence ("Muted."), the shortest way to say that a control was used. */
const ONE_WORD = String.raw`(?:^|[.!?\n]\s*)(?:done\s*[-—–:,.!]\s*)?(?:paused|resumed|un-?paused|skipped|muted|un-?muted)\s*[.!]`;

/** True for a sentence saying that something on the computer was switched, set or cancelled. */
export const DEVICE_ACTION_CLAIM_RE = new RegExp(
  String.raw`${SHE_DID_LEAD}(?:${DID_ANY}|${SHE_DID_OTHER})|${SENTENCE_LEAD}(?:${DID_ANY})${NOT_A_DESCRIPTION}|${ONE_WORD}|${WAS_ANY}`,
  "i",
);
