import { describe, expect, it } from "vitest";
import { deadlineWords, parseWatchUntil } from "../src/core/watchDeadline.ts";

const at = (h: number, m = 0, day = 12): Date => new Date(2026, 11, day, h, m);

describe("parseWatchUntil", () => {
  it.each([
    ["18:00", at(15), at(18)],
    ["6", at(15), at(18)], // the next 6 o'clock on a 12-hour clock
    ["until 6", at(19), at(6, 0, 13)], // past 18:00, so 06:00 tomorrow
    ["6pm", at(9), at(18)],
    ["until 6:30 pm", at(9), at(18, 30)],
    ["before my 3 o'clock", at(9), at(15)],
    ["3 o'clock", at(16), at(3, 0, 13)],
    ["by noon", at(9), at(12)],
    ["for the next hour", at(9), at(10)],
    ["for an hour", at(9), at(10)],
    ["for 2 hours", at(9), at(11)],
    ["for 90 minutes", at(9), at(10, 30)],
    ["in 45 minutes", at(9), at(9, 45)],
    ["tomorrow at 9", at(20), at(9, 0, 13)],
    ["before my 3 o'clock meeting", at(9), at(15)],
    ["by midnight", at(20), at(0, 0, 13)],
    ["8:00", at(9), at(20)],
    ["07:30", at(9), at(19, 30)],
    // A day word before or after, with am/pm, a bare hour, noon or midnight.
    ["tomorrow at 9am", at(20), at(9, 0, 13)],
    ["9am tomorrow", at(20), at(9, 0, 13)],
    ["until 6 tomorrow", at(20), at(6, 0, 13)],
    ["noon tomorrow", at(20), at(12, 0, 13)],
    ["tomorrow noon", at(20), at(12, 0, 13)],
    ["midnight tomorrow", at(20), at(0, 0, 13)],
    ["6pm today", at(9), at(18)],
    ["tomorrow at 6", at(20), at(6, 0, 13)],
    // A trailing part of the day sets the half.
    ["9 in the morning", at(20), at(9, 0, 13)],
    ["until 6 tonight", at(3), at(18)],
    ["5 in the afternoon", at(9), at(17)],
    ["8 in the evening", at(9), at(20)],
    ["10 at night", at(9), at(22)],
    ["9 in the morning tomorrow", at(20), at(9, 0, 13)],
    // Tonight is today's coming night: it is never moved to another day.
    ["until 12 tonight", at(13), at(0, 0, 13)],
    ["until 12 tonight", at(21), at(0, 0, 13)],
    ["1 tonight", at(21), at(1, 0, 13)],
    ["2 at night", at(21), at(2, 0, 13)],
    ["6 tonight", at(15), at(18)],
    ["11 at night", at(20), at(23)],
    ["6 this evening", at(15), at(18)],
    // A bare hour with today is the 12-hour reading, limited to today.
    ["until 6 today", at(15), at(18)],
    ["until 6 today", at(3), at(6)],
    // Dotted am and pm, and o'clock.
    ["6 p.m.", at(9), at(18)],
    ["6:30 p.m.", at(9), at(18, 30)],
    ["6 p.m", at(9), at(18)],
    ["9 a.m.", at(20), at(9, 0, 13)],
    ["6 o'clock", at(15), at(18)],
    ["6 o clock", at(15), at(18)],
    // The en-GB "5.30" and "17.30".
    ["5.30", at(9), at(17, 30)],
    ["until 17.30", at(9), at(17, 30)],
    ["5.30pm", at(9), at(17, 30)],
    // Compound lengths sum.
    ["an hour and a half", at(9), at(10, 30)],
    ["for 2 hours and a half", at(9), at(11, 30)],
    ["half an hour", at(9), at(9, 30)],
    ["for half an hour", at(9), at(9, 30)],
    ["for 2 hours 15 minutes", at(9), at(11, 15)],
    ["in 1 hour and 20 minutes", at(9), at(10, 20)],
    // Words that carry no time still pass.
    ["until 6 for the release", at(9), at(18)],
    ["until 6pm for the release", at(9), at(18)],
    ["until 6.", at(9), at(18)],
  ])("reads %j said at %s", (input, now, due) => {
    expect(parseWatchUntil(input, now)).toEqual({ ok: true, at: due });
  });

  it("refuses a deadline under 2 minutes away", () => {
    expect(parseWatchUntil("18:00", at(17, 59))).toMatchObject({ ok: false, reason: "too_soon" });
  });

  it("refuses a deadline more than 24 hours away", () => {
    expect(parseWatchUntil("for 30 hours", at(9))).toMatchObject({ ok: false, reason: "too_far" });
    expect(parseWatchUntil("for 5000 hours", at(9))).toMatchObject({
      ok: false,
      reason: "too_far",
    });
  });

  it.each([
    ["6 tonight", at(21)],
    ["6 this evening", at(21)],
    ["12 this evening", at(15)],
    ["until 6 today", at(19)],
    ["today at 8", at(21)],
    ["6 tomorrow tonight", at(15)],
  ])("refuses %j said at %s as passed or unclear", (input, now) => {
    expect(parseWatchUntil(input, now)).toMatchObject({ ok: false, reason: "unclear" });
  });

  it("refuses tomorrow evening from the morning as too far, like any end over 24 hours", () => {
    expect(parseWatchUntil("until tomorrow at 6pm", at(8))).toMatchObject({
      ok: false,
      reason: "too_far",
    });
  });

  it.each([
    "whenever",
    "",
    "soonish",
    "25:00",
    "for 6",
    "6 or so",
    "6 at the latest",
    "6 please",
    "6 apples",
    "6 tomorrow tomorrow",
    "tomorrow at 6 tomorrow",
    "6am in the afternoon",
    "until 6 and then 7",
    "for an hour and 5 apples",
    "an hour and a quarter",
    "2 hours and a half and 5 minutes",
    "for 30 minutes and a half",
    "for 2 hours 30",
    "until 6 friday",
    "until 6 at noon",
  ])("refuses %j as unclear", (input) => {
    expect(parseWatchUntil(input, at(9))).toMatchObject({ ok: false, reason: "unclear" });
  });

  it("never words a refusal for set_reminder", () => {
    const r = parseWatchUntil("25:00", at(9));
    expect(r.ok === false && r.message).not.toMatch(/set_reminder/);
  });
});

describe("deadlineWords", () => {
  it("words the deadline with tomorrow when the date differs", () => {
    expect(deadlineWords(at(6, 0, 13), at(19))).toBe("until 06:00 tomorrow");
    expect(deadlineWords(at(18), at(9))).toBe("until 18:00");
  });
});
