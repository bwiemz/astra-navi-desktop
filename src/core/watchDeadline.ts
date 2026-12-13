import { settleWhen } from "./reminders.ts";

/** A watch ends at a time the user names: at least this far away... */
export const MIN_WATCH_DEADLINE_MS = 2 * 60_000;
/** ...and at most this far. */
export const MAX_WATCH_DEADLINE_MS = 24 * 3_600_000;

export type WatchDeadline =
  | { ok: true; at: Date }
  | { ok: false; reason: "unclear" | "too_soon" | "too_far"; message: string };

const UNCLEAR: WatchDeadline = {
  ok: false,
  reason: "unclear",
  message: `I didn't understand when to stop. Say a time like 18:00, or a length like "for an hour".`,
};
const TOO_SOON: WatchDeadline = {
  ok: false,
  reason: "too_soon",
  message: "That's too soon for a watch.",
};
const TOO_FAR: WatchDeadline = {
  ok: false,
  reason: "too_far",
  message: "I can watch for up to 24 hours.",
};

const LEADING = /^(until|till|by|before(?: my)?|for(?: the next)?|in)\s+/;
const DURATION =
  /^(?:(?:the\s+)?next\s+)?(?:(an?|\d+(?:\.\d+)?)\s*)?(hours?|hrs?|minutes?|mins?)\b/;
const CLOCK = /^(?:(today|tomorrow)\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|o'?clock)?(?!\w)/;

function two(value: number): string {
  return String(value).padStart(2, "0");
}

/** The local "YYYY-MM-DD HH:MM" form that `settleWhen` reads. */
function localStamp(date: Date): string {
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

function atTime(now: Date, dayOffset: number, hours: number, minutes: number): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, hours, minutes);
}

/** The sooner of today and tomorrow at each candidate hour that is still ahead. */
function nextAmong(now: Date, hourChoices: number[], minutes: number): Date {
  const options = [0, 1].flatMap((day) => hourChoices.map((h) => atTime(now, day, h, minutes)));
  const ahead = options.filter((d) => d.getTime() > now.getTime());
  return ahead.reduce((a, b) => (a.getTime() <= b.getTime() ? a : b));
}

/** The clock time in `text` as a local moment, or null when it is not a clock time. */
function readClock(text: string, now: Date, bare: boolean): Date | null {
  if (text === "noon" || text.startsWith("noon ")) return nextAmong(now, [12], 0);
  if (text === "midnight" || text.startsWith("midnight ")) return nextAmong(now, [0], 0);
  const match = CLOCK.exec(text);
  if (!match) return null;
  const day = match[1];
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? "0");
  const suffix = match[4];
  // A lone number after "for" or "in" is a length with the unit left out, not a time.
  if (bare && match[3] === undefined && suffix === undefined && day === undefined) return null;
  if (hours > 23 || minutes > 59) return null;
  if (suffix === "am" || suffix === "pm") {
    if (hours < 1 || hours > 12) return null;
    return nextAmong(now, [(hours % 12) + (suffix === "pm" ? 12 : 0)], minutes);
  }
  if (day !== undefined) {
    const due = atTime(now, day === "tomorrow" ? 1 : 0, hours, minutes);
    return due.getTime() > now.getTime() ? due : null;
  }
  // "6" or "o'clock" on a 12-hour clock: the sooner of the morning and evening one.
  if (hours >= 1 && hours <= 12) return nextAmong(now, [hours % 12, (hours % 12) + 12], minutes);
  return nextAmong(now, [hours], minutes);
}

/**
 * Reads when a watch should end: a clock time ("until 6", "by noon", "tomorrow at 9") or
 * a length ("for the next hour", "in 45 minutes"). A bare hour from 1 to 12 means the
 * sooner of that hour in the morning and in the evening.
 */
export function parseWatchUntil(until: string, now: Date): WatchDeadline {
  const lowered = until.toLowerCase().trim();
  const leading = LEADING.exec(lowered);
  const text = leading ? lowered.slice(leading[0].length) : lowered;
  const lengthWord = leading?.[1]?.startsWith("for") || leading?.[1] === "in";

  const duration = DURATION.exec(text);
  if (duration) {
    const quantity = duration[1];
    const count = quantity === undefined || quantity.startsWith("a") ? 1 : Number(quantity);
    const minutes = duration[2]?.startsWith("h") ? count * 60 : count;
    if (!Number.isFinite(minutes) || minutes <= 0) return UNCLEAR;
    if (minutes * 60_000 > MAX_WATCH_DEADLINE_MS) return TOO_FAR;
    return settled(settleWhen({ in_minutes: minutes }, now), now);
  }

  const due = readClock(text, now, lengthWord === true);
  if (!due) return UNCLEAR;
  return settled(settleWhen({ at: localStamp(due) }, now), now);
}

function settled(result: ReturnType<typeof settleWhen>, now: Date): WatchDeadline {
  // The reminder wording of a problem would point her at set_reminder; use our own.
  if ("problem" in result) return UNCLEAR;
  const ahead = result.due.getTime() - now.getTime();
  if (ahead < MIN_WATCH_DEADLINE_MS) return TOO_SOON;
  if (ahead > MAX_WATCH_DEADLINE_MS) return TOO_FAR;
  return { ok: true, at: result.due };
}

/** "until 18:00", or "until 06:00 tomorrow" when the end is not on today's date. */
export function deadlineWords(at: Date, now: Date): string {
  const clock = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const sameDay = at.toDateString() === now.toDateString();
  return `until ${clock}${sameDay ? "" : " tomorrow"}`;
}
