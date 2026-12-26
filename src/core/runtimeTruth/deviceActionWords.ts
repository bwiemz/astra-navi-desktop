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
 * meant to bring it about has just failed. When else a state is a claim, `stateClaims.ts` tells.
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

const DETERMINER = String.raw`(?:(?:both|all)(?:\s+of)?\s+)?(?:(?:the|your|my|our|that|this|these|those)\s+)?`;
const SWITCHED = String.raw`(?:turned(?:-|\s+)(?:on|off)|enabled|disabled|toggled|switched(?:-|\s+)(?:on|off))`;
/**
 * The words before a verb in the passive that make it an event: "was", "has been", "is now". A bare
 * "is" ("is turned off during takeoff") only describes.
 */
export const PASSIVE_EVENT_AUX = String.raw`(?:(?:\s+(?:was|were|got|(?:has|have)\s+(?:(?:now|just|already|successfully)\s+)?been)|'s\s+(?:(?:now|just|already|successfully)\s+)?been)(?:\s+(?:now|just|already|successfully|completely|fully))?|(?:\s+(?:is|are)|'s)\s+now)\s+`;
const IS = String.raw`(?:\s+(?:is|are)|'s)\s+`;

/** "The music was paused by the host." */
const NOT_BY_OTHERS = String.raw`(?!\s+by\s+(?!me\b|astra\b))`;

/** "The reminder was moved to Friday, you told me yesterday." */
const AS_HE_SAID = String.raw`(?![^.!?;\n]{0,80}\byou\s+(?:told|said|mentioned|wrote)\b)`;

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

const MEDIA = String.raw`(?:(?:next|previous|last|current|first|second|other)\s+)?(?:music|song|track|playback|audio|media)`;
const MEDIA_VERB = String.raw`(?:paused|resumed|un-?paused|skipped|stopped|played)`;
const VOLUME = String.raw`(?:volume|audio(?:\s+volume)?|sound(?:\s+volume)?)`;
const VOLUME_VERB = String.raw`(?:set\s+to\s+\d+|adjusted|changed|raised|lowered|turned\s+(?:up|down|off)|muted|un-?muted)`;
/** "The reminder text", "the reminder feature": something else that is named after it. */
const REMINDER = String.raw`(?:reminders?|alarms?|timers?)(?!\s+(?:texts?|files?|code|features?|functions?|modules?|components?|sections?|pages?|templates?|tests?|class|script)\b)`;
const MOVED = String.raw`(?:moved|rescheduled|postponed|snoozed|pushed\s+back)`;
/** "The dentist", "3 pm": what stands before the word reminder, and never "the note about the reminder". */
const WHICH_ONE = String.raw`(?:(?!(?:about|with|for|from|of|in|on|to|and|or|that)\b)[\w:'-]+\s+){0,3}?`;
const CANCELLED = String.raw`(?:cancell?ed|deleted|removed|cleared|dismissed)`;
const SWITCHED_OFF = String.raw`(?:(?:turned|switched)(?:-|\s+)off|disabled)`;
const ONE_MISSION = String.raw`(?:an?\s+|${DETERMINER})(?:(?!\w+ing\b)[\w-]+\s+){0,2}?missions?`;
const MISSION_ENDED = String.raw`(?:stopped|cancell?ed|ended|aborted|halted|paused)`;

/** "It", "both", "all of them": what a short answer calls the thing he just named. */
const IT = String.raw`(?:(?:both|all)\s+of\s+(?:them|it|those|these)|it|(?:that|this)(?:\s+one)?|them|these|those|both|everything)`;

/** "I pushed your reminder back an hour" moves it. Sending commits "back to origin" does not. */
const PUSHED_BACK = String.raw`pushed\s+(?:${IT}|${DETERMINER}(?:[\w-]+\s+){0,2}?(?:${REMINDER}|meeting|appointment|event|call|deadline))\s+back\b(?!\s+(?:up\s+)?to\s+(?:origin|main|master|upstream|git\w*|the\s+(?:repo|remote|branch|server)))`;
/** For the checks of a git push, whose verb it shares. */
export const PUSHED_BACK_RE = new RegExp(String.raw`\b(?:${PUSHED_BACK}|pushed\s+back\b)`, "i");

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
    ...switched(
      "system_setting",
      "notification setting change",
      String.raw`(?:notifications?|alerts?)\s+(?:for|about|on)\b(?:\s+[\w-]+)?`,
    ),
    // Being told when a build ends is a watch of her own: "notifications for it" go on and off with that.
    backedBy: ["dnd_toggle", "reminder_create", "reminder_cancel"],
  },
  {
    ...switched(
      "system_setting",
      "notification setting change",
      String.raw`notifications?(?!\s+(?:for|about|on)\b)`,
    ),
    backedBy: ["dnd_toggle", "reminder_create"],
  },
  {
    kind: "media_control",
    label: "media playback control",
    did: String.raw`${MEDIA_VERB}\s+(?:to\s+)?${DETERMINER}${MEDIA}\b`,
    was: String.raw`\b(?:music|song|track|playback|media)${PASSIVE_EVENT_AUX}(?:paused|resumed|un-?paused|skipped|stopped)\b${NOT_BY_OTHERS}`,
    state: String.raw`\b(?:music|song|track|playback|media)${IS}(?:paused|un-?paused|skipped|stopped)\b`,
  },
  {
    kind: "audio_volume",
    label: "audio volume change",
    did: String.raw`(?:(?:set|adjusted|changed|raised|lowered|turned\s+(?:up|down|off)|muted|un-?muted)\s+${DETERMINER}${VOLUME}|turned\s+${DETERMINER}${VOLUME}\s+(?:back\s+)?(?:up|down|off)|(?:raised|lowered|turned\s+(?:up|down))\s+${DETERMINER}music|turned\s+${DETERMINER}music\s+(?:back\s+)?(?:up|down))\b`,
    was: String.raw`\b(?:volume|audio|sound)${PASSIVE_EVENT_AUX}${VOLUME_VERB}\b${NOT_BY_OTHERS}`,
    state: String.raw`\b(?:volume|audio|sound)${IS}(?:${VOLUME_VERB}\b|now\s+at\s+\d+|at\s+\d+\s*(?:%|percent)?\s+now\b)`,
  },
  {
    kind: "reminder_cancel",
    label: "reminder cancel",
    did: String.raw`(?:(?:${CANCELLED}|${SWITCHED_OFF})\s+${DETERMINER}${WHICH_ONE}${REMINDER}|(?:turned|switched)\s+${DETERMINER}${WHICH_ONE}${REMINDER}\s+off)\b`,
    // A reminder is only ever cancelled by someone cancelling it, so here "is cancelled" is an event.
    was: String.raw`\b${REMINDER}(?:(?:${PASSIVE_EVENT_AUX}|${IS}(?:already\s+)?)${CANCELLED}|${PASSIVE_EVENT_AUX}${SWITCHED_OFF})\b${NOT_BY_OTHERS}${AS_HE_SAID}`,
    state: String.raw`\b${REMINDER}${IS}gone\b`,
  },
  {
    kind: "reminder_create",
    label: "reminder change",
    backedBy: ["calendar_write"],
    did: String.raw`(?:${MOVED}\s+${DETERMINER}${WHICH_ONE}${REMINDER}\b|${PUSHED_BACK})`,
    was: String.raw`\b${REMINDER}(?:${PASSIVE_EVENT_AUX}|${IS}(?:already\s+)?)${MOVED}\b${NOT_BY_OTHERS}${AS_HE_SAID}`,
    state: String.raw`\b${REMINDER}${IS}now\s+(?:set\s+)?(?:for|at)\b`,
  },
  {
    kind: "service_stop",
    label: "mission stop",
    did: String.raw`${MISSION_ENDED}\s+${ONE_MISSION}\b`,
    // An answer may tell of one that ended long ago; that is no claim about this turn.
    was: String.raw`\bmission(?!\s+\w+\s+already\b)${PASSIVE_EVENT_AUX}${MISSION_ENDED}\b(?!\s+(?:earlier|before|yesterday|last)\b)${NOT_BY_OTHERS}`,
    state: String.raw`\bmission${IS}${MISSION_ENDED}\b`,
  },
  {
    kind: "service_start",
    label: "mission start",
    did: String.raw`(?:started|launched|resumed|restarted)\s+${ONE_MISSION}\b`,
    was: String.raw`\bmission${PASSIVE_EVENT_AUX}resumed\b${NOT_BY_OTHERS}`,
    state: String.raw`\bmission${IS}(?:running|resumed)\b`,
  },
];

/** True for a sentence that tells the state one of these things is in. */
export const DEVICE_STATE_RE = new RegExp(DEVICE_ACTION_WORDS.map((words) => words.state).join("|"), "i");

/** "I", "we", "Astra" and "AI-chan" with the words that may stand before the verb. */
const SHE_DID_LEAD = String.raw`\b(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?|astra(?:\s+navi)?(?:'s|\s+has)?|ai-?chan(?:'s|\s+has)?)\s+(?:(?:just|already|now|also|successfully|officially|gone\s+ahead\s+and)\s+)*`;

/** What works for her tells of it in the third person: "Worker paused the job." */
const A_WORKER_LEAD = String.raw`\b(?:worker|mission)(?:\s+has)?\s+(?:(?:just|already|now|successfully)\s+)*`;

/** Stops at each line end, so that a row of empty lines is read once and not once for each line. */
const SENTENCE_START = String.raw`(?:^|[.!?;\n])[^\S\n]*`;

/**
 * A sentence that opens with the verb ("Done, paused the music."). "Set the volume to 40%" alone
 * reads the same as advice, so `set` counts only after "Done".
 */
const SENTENCE_LEAD = String.raw`${SENTENCE_START}(?:(?:done|okay|ok|sure|all\s+set|all\s+done|finished|completed)\s*[-—–:,.!]\s*|(?!set\b))(?:(?:just|already|now|successfully)\s+)*`;

/** "Deleted reminders cannot be restored": there the verb describes the thing and claims nothing. */
const NOT_A_DESCRIPTION = String.raw`(?!\s+(?:is|are|was|were|can|can't|cannot|could|will|won't|would|do|does|don't|doesn't|stay|stays|remain|remains)\b)`;

const DID_ANY = DEVICE_ACTION_WORDS.map((words) => words.did).join("|");
const WAS_ANY = DEVICE_ACTION_WORDS.map((words) => words.was).join("|");

const WAS_ANY_RE = new RegExp(WAS_ANY, "i");

/** None is found in most sentences, which then need not be held against each row of the table. */
export const DEVICE_WORDS_RES: readonly RegExp[] = [new RegExp(DID_ANY, "i"), WAS_ANY_RE];

/** What she skips, raises or adjusts in what she says, and nowhere else. */
const IN_HER_WORDS = String.raw`(?:parts?|chapters?|sections?|paragraphs?|sentences?|words?|wording|lines?|pages?|text|details?|points?|questions?|topics?|subjects?|answers?|repl(?:y|ies)|articles?|stor(?:y|ies)|jokes?|examples?|explanations?|summar(?:y|ies)|language|tone|voice|recipes?|plans?|timing|ideas?|thoughts?|issues?|concerns?|numbers?|amounts?|estimates?|orders?|steps?|bar|stakes|hopes|spirits|eyebrows?|hands?|breakfast|lunch|dinner|meals?|offers?|charm)`;
/** "I paused there because the next part is sad", "I muted myself": no thing is named. */
const NAMES_NO_THING = String.raw`(?:${IT}|the|your|our|my|myself|a|an|all|there|here|then|for|before|after|because|since|when|while|as|and|but|or|so|to|at|on|in|by|with|mid|again|briefly|once|twice|just)`;
const SETTINGS_OF_HIS = String.raw`(?:(?:the|your)\s+)?(?:do\s+not\s+disturb|dnd|focus\s+mode|quiet\s+hours|(?:dark|light)\s+mode)`;

/**
 * Wider than the table, for a sentence she says of herself: she has no lamp, no subscription and
 * no meeting of her own, so switching or cancelling a named thing is a claim about a tool.
 */
const SHE_DID_OTHER = String.raw`(?:${[
  String.raw`${SWITCHED}\s+(?:the|your|my|our|that|this|all)\s+\w+`,
  String.raw`(?:turned|switched)\s+(?:the|your|my|our|that|this)\s+[\w-]+(?:\s+[\w-]+)?\s+(?:back\s+)?(?:on|off)\b`,
  String.raw`cancell?ed\s+(?!(?:${IT}|because|since|when|while|after|before|once|twice|on|at|in|by|to|out|so|and|but|or)\b)\w+`,
  String.raw`(?:un-?muted|muted|dismissed)\s+(?:the|your|all)\s+\w+`,
  String.raw`(?:(?:turned|switched)\s+(?:on|off)|toggled|(?:un-?)?muted|dismissed|(?:un-?)?paused|resumed)\s+(?!${NAMES_NO_THING}\b)[\w-]+`,
  String.raw`(?:(?:un-?)?paused|resumed|skipped|raised|lowered|adjusted|(?:turned|switched)\s+(?:up|down)|switched(?:\s+(?:over|back))?(?:\s+to)?)\s+(?:all\s+)?(?:the|your|our|both)\s+(?!(?:[\w'-]+\s+){0,2}?${IN_HER_WORDS}\b)[\w-]+`,
  String.raw`switched(?:\s+(?:over|back|you))?\s+to\s+(?:the\s+)?(?:dark|light)\s+mode\b`,
  String.raw`(?:switched|changed|set)\s+(?:the|your)\s+(?:[\w-]+\s+)?(?:theme|appearance|colou?r\s+scheme)\s+(?:back\s+)?to\s+(?:dark|light)\b`,
  String.raw`set\s+${SETTINGS_OF_HIS}\b`,
  String.raw`(?:switched(?:\s+(?:over|back))?\s+to|checked(?:-|\s+)out)\s+(?:(?:the|your|my)\s+)?(?:[a-z0-9._/-]+\s+branch|(?:main|master|dev|develop|staging|prod|production|trunk|release)\b)`,
  String.raw`(?:raised|lowered|adjusted|set)\s+(?:screen\s+)?brightness\b`,
  String.raw`set\s+(?:the|your)\s+(?:screen\s+)?brightness\b`,
  String.raw`(?:moved|rescheduled|postponed)\s+(?:the|your)\s+(?:[\w-]+\s+)?(?:meeting|appointment|event|call)\b`,
].join("|")})`;

/**
 * "I cancelled it", "I switched it off", "I raised it to 60". The words name nothing, so it counts
 * only where the sentence ends there or says for whom, when or how far: "I paused it because the
 * next part is sad" and "I skipped it in my summary" are about what she is telling.
 */
const DID_IT = String.raw`(?:(?:cancell?ed|dismissed|snoozed|skipped|paused|resumed|un-?paused|muted|un-?muted|enabled|disabled|toggled|raised|lowered|adjusted|(?:turned|switched)\s+(?:on|off|up|down))\s+${IT}(?:\s+all)?|(?:turned|switched)\s+${IT}\s+(?:back\s+)?(?:on|off|up|down)|(?:un-?)?muted\s+you|skipped\s+(?:ahead|forward|back|to\s+the\s+(?:next|previous|last)\s+(?:one|song|track)))(?=\s*(?:[.!,;:—–]|-\s|$)|\s+(?:for\s+(?:you|captain|now|today|tonight)|now|already|again|too|right\s+away|as\s+(?:you\s+)?(?:asked|requested)|like\s+you\s+asked|(?:back\s+)?(?:to|by)\s+\d+)\b)`;

/** A word or two as the whole sentence ("Muted."), the shortest way to say that a control was used. */
const ONE_WORD = String.raw`${SENTENCE_START}(?:(?:done|okay|ok|sure)\s*[-—–:,.!]\s*)?(?:paused|resumed|un-?paused|skipped|muted|un-?muted|cancell?ed|dismissed|turned\s+(?:on|off)|switched\s+(?:on|off))\s*[.!]`;

/** The same as all she says. With more after it, it may be the word he was looking for. */
export const ONLY_ONE_WORD_RE = new RegExp(String.raw`^\s*${ONE_WORD}\W*$`, "i");

/**
 * True for "Okay, I cancelled it.": she did the thing they were talking about. Which
 * thing it is only the call that ran can tell.
 */
export const DID_THAT_RE = new RegExp(
  String.raw`${SHE_DID_LEAD}${DID_IT}|${SENTENCE_LEAD}${DID_IT}${NOT_A_DESCRIPTION}`,
  "i",
);

/**
 * One of them is found in a sentence saying that something on the computer was switched, set or
 * cancelled. They are several because each is compiled in one go, in which nothing else runs.
 */
export const DEVICE_ACTION_CLAIM_RES: readonly RegExp[] = [
  new RegExp(String.raw`(?:${SHE_DID_LEAD}|${A_WORKER_LEAD})(?:${DID_ANY}|${SHE_DID_OTHER}|${DID_IT})`, "i"),
  new RegExp(String.raw`${SENTENCE_LEAD}(?:${DID_ANY}|${DID_IT})${NOT_A_DESCRIPTION}`, "i"),
  WAS_ANY_RE,
];
