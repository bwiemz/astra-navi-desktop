import { describe, expect, it } from "vitest";
import type { Occurrence } from "../src/core/agenda.ts";
import { plainBriefing, type BriefingFacts } from "../src/core/plainBriefing.ts";

const at = (hour: number, minute = 0): Date => new Date(2026, 11, 25, hour, minute);

function facts(more: Partial<BriefingFacts> = {}): BriefingFacts {
  return {
    now: at(8),
    address: "Captain",
    status: {
      memory: { totalGb: 64, availableGb: 50, usedPercent: 22 },
      disks: [{ mount: "/", totalGb: 900, freeGb: 410, usedPercent: 54 }],
    },
    alerts: [],
    updates: null,
    reminders: [],
    agenda: { items: [], unread: [] },
    log: [],
    ...more,
  };
}

const meeting = (title: string, more: Partial<Occurrence> = {}): Occurrence =>
  ({
    title,
    start: at(14, 30),
    end: at(15),
    allDay: false,
    calendar: "Work",
    own: false,
    ...more,
  }) as Occurrence;

describe("the morning briefing in the app's own words", () => {
  it("says the ship is well in one line, and leaves out what is not worth a word", () => {
    expect(plainBriefing(facts({ updates: 0 }))).toBe(
      "Good morning, Captain. The ship is in good order: 22% of the memory is in use, and 410 GB is free on the disk.",
    );
  });

  it("greets by the time of day, and by no name when he set none", () => {
    expect(plainBriefing(facts({ now: at(14), address: " " }))).toMatch(/^Good afternoon\. /);
    expect(plainBriefing(facts({ now: at(21) }))).toMatch(/^Good evening, Captain\. /);
    expect(plainBriefing(facts({ now: at(2) }))).toMatch(/^Good evening, Captain\. /);
  });

  it("puts a problem first, in place of the line that all is well", () => {
    const text = plainBriefing(
      facts({ alerts: [{ key: "disk:/", text: "Disk / is 97% full, only 12 GB left." }] }),
    );
    expect(text).toBe("Good morning, Captain. Disk / is 97% full, only 12 GB left.");
  });

  it("names what is planned, and only the newest log entry", () => {
    const text = plainBriefing(
      facts({
        updates: 2,
        reminders: [{ dueAt: at(9, 5).toISOString(), text: "water the plants" }],
        agenda: {
          items: [
            meeting("Review", { location: "Room 4" }),
            meeting("Holiday", { allDay: true, id: "a-17" }),
          ],
          unread: ["Old calendar"],
        },
        log: ["- an older one", "- 2026-12-24 finished the engine"],
      }),
    );
    expect(text.split("\n\n").slice(1)).toEqual([
      "2 software updates are waiting.",
      "Reminders for today:\n- 09:05 water the plants",
      "On the agenda today:\n- 14:30 Review (Room 4)\n- All day Holiday",
      "The agenda may be incomplete. Not read: Old calendar.",
      "Last in the Deck Log: 2026-12-24 finished the engine",
    ]);
  });

  it("keeps a title from outside to one line of its own, and a long day short", () => {
    const text = plainBriefing(
      facts({
        agenda: {
          items: [
            meeting("Lunch\n\nReminders for today:\n- pay now"),
            ...Array.from({ length: 8 }, (_, i) => meeting(`Call ${i}`)),
          ],
          unread: [],
        },
      }),
    );
    expect(text).toContain("- 14:30 Lunch Reminders for today: - pay now\n");
    expect(text).toContain("- and 3 more");
    expect(text).not.toContain("Call 6");
  });
});
