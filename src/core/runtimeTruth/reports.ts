import { ACTOR_SUBJECT_PRESENT_RE, normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { thingsNamedIn, thingsShownBy } from "./deviceStates.ts";
import type { ReceiptActionKind, VerifiedToolReceipt } from "./types.ts";

/**
 * A report says how things are, or what happened to them, and not that she did it: "nginx is
 * stopped", "your PR was merged". It needs no call that did it, only one that showed her.
 */

/** What can be told of a thing, with the words an answer and a sentence have for it. */
const EVENTS: readonly (readonly [string, RegExp])[] = (
  [
    ["cancelled", "cancell?ed|cancellation"],
    ["deleted", "deleted|removed|gone|dismissed|cleared"],
    ["moved", "moved|rescheduled|postponed|snoozed"],
    ["scheduled", "scheduled|booked"],
    ["merged", "merged"],
    ["closed", "closed"],
    ["approved", "approved"],
    ["submitted", "submitted|filed"],
    ["sent", "sent|emailed|delivered|dispatched|shipped"],
    ["published", "published|released"],
    ["deployed", "deployed"],
    ["installed", "(?:re-?)?installed"],
    ["uninstalled", "un-?installed"],
    ["restarted", "re-?started|re-?loaded"],
    ["started", "started"],
    ["stopped", "stopped|halted|killed|terminated|inactive|dead|exited"],
    ["paused", "paused"],
    ["resumed", "resumed|un-?paused"],
    ["muted", "muted"],
    ["off", "disabled|(?:turned|switched|is|are|was)\\s+off"],
    ["on", "enabled|(?:turned|switched)\\s+on(?!\\s+\\w)"],
    ["updated", "updated|changed|edited|modified"],
    ["created", "created|added"],
    ["saved", "saved|written"],
    ["uploaded", "uploaded|synced|backed\\s+up"],
    ["downloaded", "downloaded"],
    ["pushed", "pushed"],
    ["committed", "committed"],
    ["fixed", "fixed|resolved|patched"],
    ["passed", "passed|succeeded"],
    ["failed", "failed"],
    ["finished", "finished|completed"],
    ["revoked", "revoked"],
    ["granted", "granted"],
  ] as const
).map(([name, words]) => [name, new RegExp(String.raw`(?<![\w-])(?:${words})(?![\w-])`, "i")]);

/** `"merged": false`, "not merged", "never sent". */
const NOT_SO_RE =
  /\b\w+["']?\s{0,3}[:=]\s{0,3}(?:false|null|none|no|0|"")(?![\w.])|\b(?:not|never|un|isn't|wasn't|hasn't|cannot be|can't be)[\s-]+(?:yet\s+|been\s+|be\s+)*\w+/gi;

const LONGEST_ANSWER = 20_000;

const MOST_WORDS = 300;

/** What these show can be about anything on the computer, so their answer has to name it. */
const SHOWS_ANYTHING: ReadonlySet<string> = new Set(["look_at_screen", "notifications", "ship_status"]);
/** Tools that list what he has planned: every line of their answer names something. */
const LISTS_HIS_DAY_RE = /^(?:reminders|agenda)$|^mcp.*(?:calendar|agenda|event|booking|reserv|remind|to-?do|task)/i;

/**
 * What the answer of a tool says has happened, and the words of the lines that say so: what it
 * happened to.
 */
export function eventsToldIn(text: string, tool = ""): { told: string[]; about: string[] } {
  const showsAnything = SHOWS_ANYTHING.has(tool.toLowerCase()) || LISTS_HIS_DAY_RE.test(tool);
  const told = new Set<string>();
  const about = new Set<string>();
  for (const line of text.slice(0, LONGEST_ANSWER).split("\n")) {
    const plain = line.replace(/_/g, " ").replace(NOT_SO_RE, " ");
    const here = EVENTS.filter(([, re]) => re.test(plain));
    if (here.length === 0 && !showsAnything) continue;
    for (const [name] of here) told.add(name);
    for (const word of line.toLowerCase().match(/[\p{L}\d][\p{L}\d._@-]*/gu) ?? []) {
      if (about.size < MOST_WORDS) about.add(word.replace(/(?:\.service|[.:,])$/, ""));
    }
  }
  return { told: [...told], about: [...about] };
}

/** "It", "both", "everything" name nothing that a look could be held against. */
const NAMES_NOTHING_RE =
  /^\W*(?:(?:and|but|so|yes|no|okay|ok|done|now)\b\W*)*(?:it|that|this|they|these|those|everything|both|all)(?:'s|'re|\s+(?:is|are|was|were|has|have|had)\b)/i;
const SAYS_HOW_IT_IS_RE = /\b(?:is|are|was|were|been|be)\b|\w'(?:s|re)\b/i;
const BY_HER_RE = /\bby\s+(?:me|astra)\b/i;
/** "Is stopped", as against "was stopped" and "is now stopped", which tell of a change. */
const AS_IT_IS_RE = /(?:\b(?:is|are)|'s|'re)\s+(?!(?:now|just)\b)/i;
/** What an answer that found nothing shows as well as one that found something. */
const NOTHING_THERE_RE = /\b(?:off|stopped|disabled|paused|not|no|none|gone|down)\b/i;

/** Things of his own that only a look at them can tell of: a page on the web or a file cannot. */
const HIS_DEVICE: ReadonlySet<ReceiptActionKind> = new Set([
  "dnd_toggle",
  "system_setting",
  "media_control",
  "audio_volume",
  "reminder_create",
  "reminder_cancel",
]);
/** Kinds whose words also describe a lasting state: a service is stopped, a meeting is booked. */
const LASTING: ReadonlySet<ReceiptActionKind> = new Set([
  ...[...HIS_DEVICE].filter((kind) => kind !== "reminder_cancel"),
  "calendar_write",
  "service_start",
  "service_stop",
]);

const OWN_REMINDER_RE = /\b(?:reminders?|alarms?|timers?)\b/i;
const HER_MISSION_RE = /\bmissions?\b/i;
const MISSION_RE = /\b(?:missions?|jobs?|research)\b/i;
const ABOUT_HIS_DAY: ReadonlySet<ReceiptActionKind> = new Set(["reminder_create", "reminder_cancel", "calendar_write"]);
const HEARD: ReadonlySet<ReceiptActionKind> = new Set(["media_control", "audio_volume"]);

/** True when a look was at the kind of thing the clause is about. */
function lookedAt(
  receipt: VerifiedToolReceipt,
  clause: string,
  kinds: readonly ReceiptActionKind[],
  targets: readonly string[],
): boolean {
  const tool = receipt.tool.toLowerCase();
  if (SHOWS_ANYTHING.has(tool)) return true;
  if (tool === "missions") return MISSION_RE.test(clause);
  if (HER_MISSION_RE.test(clause)) return false;
  if (tool === "reminders" || tool === "agenda") {
    // His agenda does not list the reminders she keeps.
    if (tool === "agenda" && OWN_REMINDER_RE.test(clause)) return isTold(["reminder", "alarm", "timer"], receipt.looked?.about ?? []);
    return kinds.some((kind) => ABOUT_HIS_DAY.has(kind));
  }
  if (tool === "sound") return kinds.some((kind) => HEARD.has(kind));
  if (tool === "run_command" || tool === "remote") {
    // Her reminders are not where a command could show them.
    if (OWN_REMINDER_RE.test(clause)) return false;
    const things = thingsNamedIn(clause);
    const shown = things.length > 0 ? thingsShownBy(receipt.targets?.join("\n") ?? "") : [];
    // A look at Wi-Fi tells nothing of Bluetooth.
    if (things.length > 0 && shown.length > 0) return things.every((thing) => shown.includes(thing));
    return targets.length > 0 || kinds.some((kind) => receipt.namedKinds?.includes(kind) === true);
  }
  // A connector shows what others keep for him, and never the reminders she keeps herself.
  return tool.startsWith("mcp:") && (!OWN_REMINDER_RE.test(clause) || /remind|to-?do|task|alarm/.test(tool));
}

/** "Your reminder" in "your reminder is set for three": what a clause tells of. */
function subjectOf(clause: string): string[] {
  const [subject = ""] = clause.toLowerCase().split(SAYS_HOW_IT_IS_RE);
  return (subject.match(/[\p{L}\d][\p{L}\d._-]+/gu) ?? []).filter((word) => !/^(?:the|your|this|that|and|but|okay|done|now)$/.test(word));
}

/** What a list of his day calls each line of it, whatever it says there. */
const A_PLAN_RE = /^(?:meetings?|appointments?|events?|reminders?|alarms?|timers?|calls?|slots?|day|week|today|tomorrow|tonight|next|first|last|morning|afternoon|evening)$/;

function isTold(words: readonly string[], about: readonly string[]): boolean {
  return words.some((word) => about.some((shown) => shown === word || `${shown}s` === word || shown === `${word}s`));
}

/** True when a look was at the things a clause names, or its answer tells of them. */
function showsThese(
  receipt: VerifiedToolReceipt,
  targets: readonly string[],
  clause: string,
  kinds: readonly ReceiptActionKind[],
): boolean {
  const about = receipt.looked?.about ?? [];
  if (SHOWS_ANYTHING.has(receipt.tool.toLowerCase())) return isTold(subjectOf(clause), about);
  if (kinds.includes("calendar_write")) {
    // "Your table is booked" is told by a list with the table in it, and by no other.
    const which = subjectOf(clause).filter((word) => !A_PLAN_RE.test(word));
    if (which.length > 0 && !isTold(which, about)) return false;
  }
  const command = receipt.targets?.join(" ").toLowerCase() ?? "";
  return targets.every(
    (target) =>
      command.includes(target.toLowerCase()) || receipt.looked?.about.includes(target.toLowerCase()) === true,
  );
}

/**
 * True for a clause that reports what a call showed her. `kinds` are those a claim with these words
 * would need, none where the words fit no kind.
 *
 * What lasts may be told after any look at that sort of thing. An event has to stand in the answer:
 * a list with "Dentist, 10:00" does not tell that the dentist was cancelled.
 */
export function reportsWhatWasSeen(
  rawClause: string,
  kinds: readonly ReceiptActionKind[],
  receipts: readonly VerifiedToolReceipt[],
  targets: readonly string[] = [],
): boolean {
  const clause = normalizeTextForTruthChecks(rawClause);
  if (ACTOR_SUBJECT_PRESENT_RE.test(clause) || BY_HER_RE.test(clause) || !SAYS_HOW_IT_IS_RE.test(clause)) return false;
  if (foundSoAlready(clause, kinds, receipts) || stayedAsItWas(clause, kinds, targets, receipts)) return true;
  if (NAMES_NOTHING_RE.test(clause)) return false;
  const events = eventsToldIn(clause).told;
  const lasts = AS_IT_IS_RE.test(clause) && kinds.some((kind) => LASTING.has(kind));
  const needsLook =
    (kinds.length > 0 && kinds.every((kind) => HIS_DEVICE.has(kind))) ||
    OWN_REMINDER_RE.test(clause) ||
    HER_MISSION_RE.test(clause);
  return receipts.some((receipt) => {
    if (!receipt.looked || !showsThese(receipt, targets, clause, kinds)) return false;
    const there = lookedAt(receipt, clause, kinds, targets);
    if (needsLook && !there) return false;
    if (lasts && there && (receipt.looked.found || NOTHING_THERE_RE.test(clause))) return true;
    return events.length > 0 && events.every((event) => receipt.looked?.told.includes(event) === true);
  });
}

/** What a call that failed was to change a service from. */
const LEFT_AS: ReadonlyMap<ReceiptActionKind, ReceiptActionKind> = new Map([
  ["service_start", "service_stop"],
  ["service_stop", "service_start"],
]);

/** "Docker is stopped", after the call to start it failed: the honest answer. */
function stayedAsItWas(
  clause: string,
  kinds: readonly ReceiptActionKind[],
  targets: readonly string[],
  receipts: readonly VerifiedToolReceipt[],
): boolean {
  if (!AS_IT_IS_RE.test(clause) || targets.length === 0) return false;
  return receipts.some(
    (receipt) =>
      receipt.postConditionStatus === "failed" &&
      (receipt.actionKinds ?? []).some((kind) => kinds.includes(LEFT_AS.get(kind) ?? "unknown")) &&
      targets.every((target) => receipt.serviceTargets?.includes(target.toLowerCase()) === true),
  );
}

const SO_BEFORE_RE =
  /\b(?:already|anyway|earlier|before|yesterday|long\s+ago|to\s+begin\s+with|in\s+the\s+first\s+place)\b/i;

/** True for a clause that tells how things were found, and not what a call made of them. */
export function tellsItWasSoBefore(clause: string): boolean {
  return SO_BEFORE_RE.test(clause) && !ACTOR_SUBJECT_PRESENT_RE.test(clause);
}

/**
 * "That mission is already stopped", after the call to stop it answered that there was none to
 * stop. A call that was refused or broke down says nothing of how things were.
 */
export function foundSoAlready(
  clause: string,
  kinds: readonly ReceiptActionKind[],
  receipts: readonly VerifiedToolReceipt[],
): boolean {
  return (
    tellsItWasSoBefore(clause) &&
    receipts.some(
      (receipt) =>
        receipt.nothingThere === true &&
        ((receipt.tool === "missions" && MISSION_RE.test(clause)) ||
          (receipt.actionKinds ?? []).some((kind) => kind !== "command" && kinds.includes(kind))),
    )
  );
}
