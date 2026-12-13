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
const HALF_AN_HOUR = /^half an hour\b/;
const AND_A_HALF = /^(?:and\s+)?a half\b/;
const AND_MINUTES = /^(?:and\s+)?(\d+)\s*(?:minutes?|mins?)\b/;
const DAY_LEAD = /^(today|tomorrow)\s+(?:at\s+)?/;
const CLOCK = /^(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?|o(?:'|\s)?clock)?(?!\w)/;
const DAY_TRAIL = /^(today|tomorrow)\b/;
const PART_TRAIL =
  /^(?:in the (morning)|in the (afternoon|evening)|(tonight|at night)|(this evening))\b/;
/** Words a lone hour may be followed by without changing what it means. */
const CONNECTOR = /^(?:for|to|so|because|while|when|as|then)\b/;
/** What is left after a time or a length must not carry a second time: it would be lost. */
const MEANING_LEFT =
  /[\d.:]|\b(?:and|half|today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning|afternoon|evening|night|noon|midnight)\b/;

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

type Part = "am" | "pm" | "night" | "evening";

/** A "today" or "tomorrow" and a part of the day after a time, each once, in either order. */
function readTrailing(text: string): { day?: string; part?: Part; rest: string } {
  let rest = text.trim();
  let day: string | undefined;
  let part: Part | undefined;
  for (let i = 0; i < 2; i++) {
    const dayMatch = day === undefined ? DAY_TRAIL.exec(rest) : null;
    if (dayMatch) {
      day = dayMatch[1];
      rest = rest.slice(dayMatch[0].length).trim();
      continue;
    }
    const found = part === undefined ? PART_TRAIL.exec(rest) : null;
    if (!found) break;
    part = found[1] ? "am" : found[2] ? "pm" : found[3] ? "night" : "evening";
    rest = rest.slice(found[0].length).trim();
  }
  return { ...(day === undefined ? {} : { day }), ...(part === undefined ? {} : { part }), rest };
}

/**
 * "Tonight" and "at night" are today's coming night: 5 to 11 is this evening, 12 is the
 * midnight that ends today, 1 to 4 is the small hours after it. "This evening" is today's pm.
 * One that has passed is refused, never moved to another day.
 */
function readNight(now: Date, hours: number, minutes: number, evening: boolean): Date | null {
  if (hours < 1 || hours > 12) return null;
  if (evening) {
    return hours === 12 ? null : ahead(atTime(now, 0, hours + 12, minutes), now);
  }
  if (hours >= 5 && hours <= 11) return ahead(atTime(now, 0, hours + 12, minutes), now);
  if (hours === 12) return ahead(atTime(now, 1, 0, minutes), now);
  if (hours <= 4) return ahead(atTime(now, 1, hours, minutes), now);
  return null;
}

/** The clock time in `text` as a local moment, or null when it is not, or not wholly, one. */
function readClock(text: string, now: Date, bare: boolean): Date | null {
  const lead = DAY_LEAD.exec(text);
  let day = lead?.[1];
  const afterLead = lead ? text.slice(lead[0].length) : text;
  const word = /^(noon|midnight)\b/.exec(afterLead);
  const match = word ? null : CLOCK.exec(afterLead);
  if (!word && !match) return null;
  const consumed = (word ?? match)?.[0].length ?? 0;
  const trailing = readTrailing(afterLead.slice(consumed));
  if (trailing.day !== undefined) {
    if (day !== undefined) return null;
    day = trailing.day;
  }
  if (MEANING_LEFT.test(trailing.rest)) return null;
  const offset = day === "tomorrow" ? 1 : 0;

  if (word) {
    const hours = word[1] === "noon" ? 12 : 0;
    if (day !== undefined) return ahead(atTime(now, offset, hours, 0), now);
    return nextAmong(now, [hours], 0);
  }
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2] ?? "0");
  const marker = match[3];
  const dotless = marker?.replace(/\./g, "");
  const suffix = dotless === "am" || dotless === "pm" ? dotless : undefined;
  const part = trailing.part;
  const half = part === "am" || part === "pm" ? part : undefined;
  const night = part === "night" || part === "evening";
  // A lone number after "for" or "in" is a length with the unit left out, not a time.
  const timeless = match[2] === undefined && marker === undefined && day === undefined;
  if (bare && timeless && part === undefined) return null;
  // "6 apples" is not a time; "6 for the release" is.
  const lone = timeless && part === undefined;
  if (lone && trailing.rest !== "" && !CONNECTOR.test(trailing.rest)) return null;
  if (hours > 23 || minutes > 59) return null;
  if (suffix !== undefined && half !== undefined && suffix !== half) return null;
  if (night) {
    if (day !== undefined && day !== "today") return null;
    if (marker !== undefined && suffix !== "pm") return null;
    if (suffix === "pm") return readNight(now, hours, minutes, true);
    return readNight(now, hours, minutes, part === "evening");
  }
  const meridiem = suffix ?? half;
  if (meridiem !== undefined) {
    if (hours < 1 || hours > 12) return null;
    const hour24 = (hours % 12) + (meridiem === "pm" ? 12 : 0);
    if (day !== undefined) return ahead(atTime(now, offset, hour24, minutes), now);
    return nextAmong(now, [hour24], minutes);
  }
  if (day === "today" && hours >= 1 && hours <= 12) {
    // The 12-hour reading of a bare hour, limited to today.
    const ahead12 = [hours % 12, (hours % 12) + 12]
      .map((h) => atTime(now, 0, h, minutes))
      .filter((d) => d.getTime() > now.getTime());
    return ahead12.length === 0 ? null : (ahead12[0] ?? null);
  }
  if (day !== undefined) return ahead(atTime(now, offset, hours, minutes), now);
  // "6" or "o'clock" on a 12-hour clock: the sooner of the morning and evening one.
  if (hours >= 1 && hours <= 12) return nextAmong(now, [hours % 12, (hours % 12) + 12], minutes);
  return nextAmong(now, [hours], minutes);
}

function ahead(due: Date, now: Date): Date | null {
  return due.getTime() > now.getTime() ? due : null;
}

/** The length in `text` in minutes, null when it is not one, or "unclear" when it is not wholly one. */
function readLength(text: string): number | "unclear" | null {
  const half = HALF_AN_HOUR.exec(text);
  if (half) return MEANING_LEFT.test(text.slice(half[0].length)) ? "unclear" : 30;
  const duration = DURATION.exec(text);
  if (!duration) return null;
  const quantity = duration[1];
  const count = quantity === undefined || quantity.startsWith("a") ? 1 : Number(quantity);
  const inHours = duration[2]?.startsWith("h") === true;
  let minutes = inHours ? count * 60 : count;
  let rest = text.slice(duration[0].length).trim();
  if (inHours) {
    const more = AND_A_HALF.exec(rest);
    const plus = more ? null : AND_MINUTES.exec(rest);
    if (more) {
      minutes += 30;
      rest = rest.slice(more[0].length).trim();
    } else if (plus) {
      minutes += Number(plus[1]);
      rest = rest.slice(plus[0].length).trim();
    }
  }
  if (MEANING_LEFT.test(rest)) return "unclear";
  return minutes;
}

/**
 * Reads when a watch should end: a clock time ("until 6", "by noon", "tomorrow at 9") or
 * a length ("for the next hour", "in 45 minutes"). A bare hour from 1 to 12 means the
 * sooner of that hour in the morning and in the evening. The whole text must be the time or
 * the length: leftover words that carry a second time make it unclear, never an earlier end.
 */
export function parseWatchUntil(until: string, now: Date): WatchDeadline {
  const lowered = until
    .toLowerCase()
    .trim()
    .replace(/(?<![.!])[.!]+$/, "");
  const leading = LEADING.exec(lowered);
  const text = leading ? lowered.slice(leading[0].length) : lowered;
  const lengthWord = leading?.[1]?.startsWith("for") || leading?.[1] === "in";

  const length = readLength(text);
  if (length === "unclear") return UNCLEAR;
  if (length !== null) {
    if (!Number.isFinite(length) || length <= 0) return UNCLEAR;
    if (length * 60_000 > MAX_WATCH_DEADLINE_MS) return TOO_FAR;
    return settled(settleWhen({ in_minutes: length }, now), now);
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
