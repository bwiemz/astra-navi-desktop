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

  it.each(["whenever", "", "soonish", "25:00", "for 6", "today at 8"])(
    "refuses %j as unclear",
    (input) => {
      expect(parseWatchUntil(input, at(9))).toMatchObject({ ok: false, reason: "unclear" });
    },
  );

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
