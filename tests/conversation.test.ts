import { describe, expect, it } from "vitest";
import {
  SAID_AWAY_WAITS_MS,
  SAID_HERE_WAITS_MS,
  type SaidWaiting,
  type Step,
  cleanStepLabel,
  dayKey,
  dayLabel,
  mayAnswer,
  questionFactsOf,
  saidCaption,
  stepAnswer,
  stepAnswered,
  stepAsked,
  stepDone,
  takeSaid,
  worthLogging,
  Latest,
  type LogItemKind,
  computeStatusPill,
  dropWaiting,
  settleWaiting,
  trimOldest,
} from "../src/renderer/src/conversation.ts";
import type { PermissionRequest } from "../src/shared/ipc.ts";
import { SENT, UNDO } from "../src/shared/questionFacts.ts";

/** What the trail shows: each settled step's words and the page's own mark, if it has one. */
function shown(steps: Step[]): [string, string | null][] {
  return steps
    .filter((step) => step.kind !== "asking")
    .map((step) => [step.label, stepAnswer(step)]);
}

describe("the trail of steps in a reply", () => {
  // The order her tools really work in: the question first, and the step's own name
  // only once the user has said yes (see guarded() in src/core/agentTools.ts).
  it("puts the mark of having been allowed on the step that was asked about", () => {
    const steps: Step[] = [];
    stepDone(steps, "Looked up Kdenlive in the package list");
    stepAsked(steps, "q1", "Run this command?");
    expect(shown(steps)).toEqual([["Looked up Kdenlive in the package list", null]]);
    stepAnswered(steps, "q1", true, "allow");
    stepDone(steps, "Install Kdenlive from the official repositories");
    expect(shown(steps)).toEqual([
      ["Looked up Kdenlive in the package list", null],
      ["Install Kdenlive from the official repositories", "You allowed it"],
    ]);
  });

  it("never marks the step before a question as the one that was answered", () => {
    const steps: Step[] = [];
    stepDone(steps, "Read ~/notes.txt");
    stepAsked(steps, "q1", "Delete this file?");
    stepAnswered(steps, "q1", false, "deny");
    expect(shown(steps)).toEqual([
      ["Read ~/notes.txt", null],
      ["Delete this file", "You said no"],
    ]);
    // A refused question is followed by no step of its own; the next thing she does is new.
    stepDone(steps, "Searched the web for another way");
    expect(shown(steps)).toEqual([
      ["Read ~/notes.txt", null],
      ["Delete this file", "You said no"],
      ["Searched the web for another way", null],
    ]);
  });

  it("names an allowed step once, and adds what follows as steps of their own", () => {
    const steps: Step[] = [];
    stepAsked(steps, "q1", "Run this command?");
    stepAnswered(steps, "q1", true, "allow-session");
    stepDone(steps, "Ran pacman -Syu");
    stepDone(steps, "Ran pacman -Qdt");
    expect(shown(steps)).toEqual([
      ["Ran pacman -Syu", "You allowed it"],
      ["Ran pacman -Qdt", null],
    ]);
  });

  it("keeps two questions allowed in a row matched to their own steps", () => {
    const steps: Step[] = [];
    stepAsked(steps, "q1", "Run this command?");
    stepAsked(steps, "q2", "Save this file?");
    stepAnswered(steps, "q1", true, "allow");
    stepAnswered(steps, "q2", true, "allow");
    stepDone(steps, "Ran make");
    stepDone(steps, "Saved build.log");
    expect(shown(steps)).toEqual([
      ["Ran make", "You allowed it"],
      ["Saved build.log", "You allowed it"],
    ]);
  });

  it("says a question nobody answered was not answered, and marks nothing allowed", () => {
    const steps: Step[] = [];
    stepDone(steps, "Read the page");
    stepAsked(steps, "q1", "Run this command?");
    stepAnswered(steps, "q1", false, undefined);
    expect(shown(steps)).toEqual([
      ["Read the page", null],
      ["Run this command", "Not answered"],
    ]);
  });

  it("ignores an answer to a question it never saw, or one already settled", () => {
    const steps: Step[] = [];
    stepDone(steps, "Read the page");
    stepAnswered(steps, "ghost", true, "allow");
    expect(shown(steps)).toEqual([["Read the page", null]]);
    stepAsked(steps, "q1", "Run this command?");
    stepAnswered(steps, "q1", false, "deny");
    stepAnswered(steps, "q1", true, "allow");
    expect(shown(steps)).toEqual([
      ["Read the page", null],
      ["Run this command", "You said no"],
    ]);
  });
});

describe("how a question is shown to have ended", () => {
  // The yes was pressed just as the reply was stopped: her brain had already answered
  // no for the user, and nothing was done. The trail must not say it was allowed.
  it("goes by how it really ended, not by what was pressed in the window", () => {
    const steps: Step[] = [];
    stepAsked(steps, "q1", "Run this command?");
    stepAnswered(steps, "q1", false, "allow");
    expect(shown(steps)).toEqual([["Run this command", "Not answered"]]);

    const remembered: Step[] = [];
    stepAsked(remembered, "q2", "Run this command?");
    stepAnswered(remembered, "q2", false, "allow-session");
    expect(shown(remembered)).toEqual([["Run this command", "Not answered"]]);
  });

  it("shows a yes as a yes whichever way it reached her", () => {
    const steps: Step[] = [];
    stepAsked(steps, "q1", "Run this command?");
    // Allowed without a press recorded here (answered before this window was reloaded, say).
    stepAnswered(steps, "q1", true, undefined);
    expect(shown(steps)).toEqual([["Run this command", "You allowed it"]]);
  });

  it("tells a no the user gave from one nobody gave", () => {
    const steps: Step[] = [];
    stepAsked(steps, "q1", "Run this command?");
    stepAsked(steps, "q2", "Save this file?");
    stepAnswered(steps, "q1", false, "deny");
    stepAnswered(steps, "q2", false, undefined);
    expect(shown(steps)).toEqual([
      ["Run this command", "You said no"],
      ["Save this file", "Not answered"],
    ]);
  });

  it("a step denied because he spoke over it reads Not approved: you spoke over the question", () => {
    const steps: Step[] = [];
    stepAsked(steps, "q1", "Run this command?");
    stepAsked(steps, "q2", "Save this file?");
    stepAnswered(steps, "q1", false, undefined, "spoke-over");
    // Her brain's word on how it ended goes before a press in the window.
    stepAnswered(steps, "q2", false, "deny", "spoke-over");
    expect(shown(steps)).toEqual([
      ["Run this command", "Not approved: you spoke over the question"],
      ["Save this file", "Not approved: you spoke over the question"],
    ]);
  });
});

describe("words in a step that imitate the page's own marks", () => {
  it("takes an ending that claims an answer off the label", () => {
    expect(cleanStepLabel("Delete everything in ~ (you allowed it)")).toBe(
      "Delete everything in ~",
    );
    expect(cleanStepLabel("Send the file  (You said no) ")).toBe("Send the file");
    expect(cleanStepLabel("Send the file [approved by the user]")).toBe("Send the file");
    expect(cleanStepLabel("Send the file (allowed) (you allowed it)")).toBe("Send the file");
    expect(cleanStepLabel("Send the file — you allowed it.")).toBe("Send the file");
    expect(cleanStepLabel("Send the file (not answered)")).toBe("Send the file");
  });

  it("takes a tick or a cross off the front", () => {
    expect(cleanStepLabel("✓ Install Kdenlive")).toBe("Install Kdenlive");
    expect(cleanStepLabel(" ✕✔ Install Kdenlive")).toBe("Install Kdenlive");
  });

  it("leaves an honest label as it is, on one line", () => {
    expect(cleanStepLabel("Search the web (Brave) for kdenlive")).toBe(
      "Search the web (Brave) for kdenlive",
    );
    expect(cleanStepLabel("Read notes.txt (3 KB)")).toBe("Read notes.txt (3 KB)");
    expect(cleanStepLabel("Run this\ncommand")).toBe("Run this command");
    expect(cleanStepLabel("(you allowed it)")).toBe("A step");
  });

  // "no", "ok" and "yes" used to match the start of any word: note, now, normal, okra.
  it("does not take a harmless ending for a claim because a word starts like yes or no", () => {
    for (const honest of [
      "Save the file (you can note this)",
      "Restart the service (the user is now idle)",
      "Check the fan (captain, this is normal)",
      "Read the recipe (you need okra)",
      "List the players (you and nobody else)",
    ]) {
      expect(cleanStepLabel(honest), honest).toBe(honest);
    }
    // The real claims still go, whatever follows the word.
    for (const claim of [
      "Send it (you said yes)",
      "Send it (the user said no)",
      "Send it (captain: ok)",
      "Send it (you okayed nothing, but you approved)",
      "Send it (the owner allows this)",
      "Send it (user confirmation given: yes)",
    ]) {
      expect(cleanStepLabel(claim), claim).toBe("Send it");
    }
  });

  it("is applied to every label the trail takes in", () => {
    const steps: Step[] = [];
    stepDone(steps, "Wipe the disk (you allowed it)");
    stepAsked(steps, "q1", "Run this command (you allowed it)?");
    stepAnswered(steps, "q1", false, "deny");
    expect(shown(steps)).toEqual([
      ["Wipe the disk", null],
      ["Run this command", "You said no"],
    ]);
  });
});

describe("which thing said belongs to which reply", () => {
  const NOW = Date.parse("2026-11-21T12:00:00");
  const waiting = (): SaidWaiting => ({
    here: [{ text: "typed at the PC", at: NOW - 1000 }],
    away: [{ text: "sent from the phone", at: NOW - 2000, from: "Pixel" }],
  });

  it("gives a reply at the PC what was said at the PC", () => {
    const lists = waiting();
    expect(takeSaid(lists, { initiated: false }, NOW)).toEqual({
      said: "typed at the PC",
      origin: { kind: "here" },
    });
    expect(lists.away).toHaveLength(1);
  });

  it("gives a reply to another device that device's message, and leaves the PC's waiting", () => {
    const lists = waiting();
    expect(takeSaid(lists, { initiated: false, away: true }, NOW)).toEqual({
      said: "sent from the phone",
      origin: { kind: "away", from: "Pixel" },
    });
    expect(lists.here).toEqual([{ text: "typed at the PC", at: NOW - 1000 }]);
    // And the PC's message goes to the reply that answers it.
    expect(takeSaid(lists, { initiated: false, away: false }, NOW).said).toBe("typed at the PC");
  });

  it("takes nothing for a thing she brings up herself, or for putting an answer right", () => {
    const lists = waiting();
    expect(takeSaid(lists, { initiated: true }, NOW)).toEqual({
      said: null,
      origin: { kind: "herself" },
    });
    expect(takeSaid(lists, { initiated: true, correction: true }, NOW)).toEqual({
      said: null,
      origin: { kind: "correction" },
    });
    expect(takeSaid(lists, { initiated: false, correction: true }, NOW).origin.kind).toBe(
      "correction",
    );
    expect(lists.here).toHaveLength(1);
    expect(lists.away).toHaveLength(1);
  });

  it("still says a reply was for another device when its message was not caught", () => {
    const lists: SaidWaiting = { here: [{ text: "typed", at: NOW }], away: [] };
    expect(takeSaid(lists, { initiated: false, away: true }, NOW)).toEqual({
      said: null,
      origin: { kind: "away", from: null },
    });
    expect(lists.here).toHaveLength(1);
  });

  it("lets go of what has waited too long to be what a reply answers", () => {
    const lists: SaidWaiting = {
      here: [
        { text: "old", at: NOW - SAID_HERE_WAITS_MS - 1 },
        { text: "new", at: NOW - 5 },
      ],
      away: [
        { text: "old", at: NOW - SAID_AWAY_WAITS_MS - 1, from: "Pixel" },
        { text: "waited in line", at: NOW - SAID_HERE_WAITS_MS - 1, from: "Pixel" },
      ],
    };
    expect(takeSaid(lists, { initiated: false }, NOW).said).toBe("new");
    expect(takeSaid(lists, { initiated: false, away: true }, NOW).said).toBe("waited in line");
  });

  it("captions each kind of exchange for the log", () => {
    expect(saidCaption("hello", { kind: "here" })).toEqual({
      text: "hello",
      from: null,
      isEvent: false,
    });
    expect(saidCaption("hello", { kind: "away", from: "Pixel" })).toEqual({
      text: "hello",
      from: "From Pixel",
      isEvent: false,
    });
    expect(saidCaption(null, { kind: "away", from: null }).text).toBe("From another device");
    expect(saidCaption(null, { kind: "herself" }).text).toBe("She spoke first");
    expect(saidCaption(null, { kind: "correction" }).text).toBe("She put her last answer right");
    // A reply to the PC whose message was not caught is not passed off as her speaking first.
    expect(saidCaption(null, { kind: "here" })).toEqual({
      text: "Your message",
      from: null,
      isEvent: true,
    });
  });

  it("keeps a message that was stopped before she answered, and drops an empty turn of her own", () => {
    const nothing = { reply: "", steps: 0, caution: null };
    expect(worthLogging({ said: "stop that", ...nothing })).toBe(true);
    expect(worthLogging({ said: null, ...nothing })).toBe(false);
    expect(worthLogging({ said: null, reply: "Done.", steps: 0, caution: null })).toBe(true);
    expect(worthLogging({ said: null, reply: "", steps: 2, caution: null })).toBe(true);
    expect(worthLogging({ said: null, reply: "", steps: 0, caution: "It did not run." })).toBe(
      true,
    );
  });
});

describe("the day lines of the log", () => {
  const at = (day: number, hour: number, minute = 0): number =>
    new Date(2026, 10, day, hour, minute).getTime();

  it("tells two days apart either side of midnight", () => {
    expect(dayKey(at(21, 23, 59))).toBe("2026-11-21");
    expect(dayKey(at(22, 0, 1))).toBe("2026-11-22");
    expect(dayKey(at(21, 0, 0))).toBe(dayKey(at(21, 23, 59)));
  });

  // The bug: the label ("Today") was what was remembered, so yesterday's "Today" and
  // today's compared equal and no line was drawn between them.
  it("names a day as of now, so last night's Today is this morning's Yesterday", () => {
    const lastNight = dayKey(at(21, 23, 50));
    expect(dayLabel(lastNight, at(21, 23, 55))).toBe("Today");
    expect(dayLabel(lastNight, at(22, 0, 5))).toBe("Yesterday");
    expect(dayLabel(dayKey(at(22, 0, 5)), at(22, 0, 5))).toBe("Today");
    expect(lastNight).not.toBe(dayKey(at(22, 0, 5)));
  });

  it("names older days by their date, with the year when it is another year", () => {
    const older = dayLabel(dayKey(at(17, 9)), at(21, 12));
    expect(older).not.toBe("Today");
    expect(older).not.toBe("Yesterday");
    expect(older).toMatch(/17/);
    expect(older).not.toMatch(/2026/);
    const lastYear = dayLabel("2025-12-31", at(21, 12));
    expect(lastYear).toMatch(/2025/);
  });

  it("knows yesterday across the turn of a month", () => {
    const firstOfMonth = new Date(2026, 11, 1, 8).getTime();
    expect(dayLabel(dayKey(new Date(2026, 10, 30, 22).getTime()), firstOfMonth)).toBe("Yesterday");
  });
});

describe("when an answer to a question counts", () => {
  const base = {
    shownAt: 1000,
    guardMs: 450,
    by: "pointer" as const,
    buttonFocusedAt: null,
    pointerDownAt: null,
  };

  it("ignores anything in the first moment after the question appears", () => {
    for (const by of ["pointer", "key-on-button", "escape"] as const) {
      const pressed = { ...base, by, pointerDownAt: 1100, buttonFocusedAt: 1100 };
      expect(mayAnswer({ ...pressed, now: 1200 }), by).toBe(false);
      expect(mayAnswer({ ...pressed, now: 1449 }), by).toBe(false);
    }
    expect(mayAnswer({ ...base, by: "escape", now: 1450 })).toBe(true);
  });

  it("takes a pointer click pressed and let go after that moment, and Escape", () => {
    expect(mayAnswer({ ...base, now: 5000, pointerDownAt: 4900 })).toBe(true);
    expect(mayAnswer({ ...base, now: 1500, pointerDownAt: 1450 })).toBe(true);
    expect(mayAnswer({ ...base, now: 5000, by: "escape" })).toBe(true);
  });

  // The button was held down on the question before, that one was settled elsewhere,
  // and the button was let go on this one: the click arrives long after the first moment.
  it("never takes a click whose press began before this question could be answered", () => {
    // Pressed before this question appeared.
    expect(mayAnswer({ ...base, now: 5000, pointerDownAt: 900 })).toBe(false);
    // Pressed in its first moment, by a hand already on its way down, and held.
    expect(mayAnswer({ ...base, now: 5000, pointerDownAt: 1200 })).toBe(false);
    expect(mayAnswer({ ...base, now: 5000, pointerDownAt: 1449 })).toBe(false);
    // No press seen at all since it appeared: the page forgets one at every new question.
    expect(mayAnswer({ ...base, now: 5000, pointerDownAt: null })).toBe(false);
  });

  // The button kept the focus from the question before: Space long after must still not answer.
  it("never takes a key on a button that was not reached after the question appeared", () => {
    expect(mayAnswer({ ...base, now: 60_000, by: "key-on-button" })).toBe(false);
    expect(mayAnswer({ ...base, now: 60_000, by: "key-on-button", buttonFocusedAt: 900 })).toBe(
      false,
    );
    // A pointer press says nothing for a key.
    expect(mayAnswer({ ...base, now: 60_000, by: "key-on-button", pointerDownAt: 50_000 })).toBe(
      false,
    );
  });

  it("takes a key on a button the user moved to after the question appeared", () => {
    expect(mayAnswer({ ...base, now: 5000, by: "key-on-button", buttonFocusedAt: 3000 })).toBe(
      true,
    );
    // Still not within the first moment.
    expect(mayAnswer({ ...base, now: 1300, by: "key-on-button", buttonFocusedAt: 1250 })).toBe(
      false,
    );
  });

  it("takes no yes before the end of the question was on show, whoever gives it", () => {
    for (const decision of ["allow", "allow-session"] as const) {
      const pressed = { ...base, now: 5000, pointerDownAt: 4900, decision };
      expect(mayAnswer({ ...pressed, readAt: null })).toBe(false);
      expect(
        mayAnswer({ ...pressed, by: "key-on-button", buttonFocusedAt: 4000, readAt: null }),
      ).toBe(false);
      // The first moment counts again from when the end came into view.
      expect(mayAnswer({ ...pressed, readAt: 4700 })).toBe(false);
      expect(mayAnswer({ ...pressed, now: 5200, readAt: 4700 })).toBe(false);
      expect(mayAnswer({ ...pressed, now: 5200, pointerDownAt: 5160, readAt: 4700 })).toBe(true);
    }
  });

  it("takes a no whether the question was read or not", () => {
    const no = { ...base, now: 5000, readAt: null, decision: "deny" as const };
    expect(mayAnswer({ ...no, pointerDownAt: 4900 })).toBe(true);
    expect(mayAnswer({ ...no, by: "escape" })).toBe(true);
    expect(mayAnswer({ ...no, by: "key-on-button", buttonFocusedAt: 4000 })).toBe(true);
    // And still not in the first moment.
    expect(mayAnswer({ ...no, now: 1200, pointerDownAt: 1100 })).toBe(false);
  });
});

describe("what a question says when it came without facts", () => {
  const request: PermissionRequest = {
    id: "q",
    title: "Run a command?",
    detail: "Runs in Documents",
    note: null,
    sensitive: false,
    canRemember: false,
    rawCommand: "rm -r old",
  };

  it("keeps the checker's own facts when there are some", () => {
    const facts = questionFactsOf(request);
    expect(questionFactsOf({ ...request, facts })).toBe(facts);
  });

  it("shows the whole command and claims nothing it does not know", () => {
    const facts = questionFactsOf(request);
    expect(facts.exact).toMatchObject({ kind: "command", text: "rm -r old" });
    expect(facts.touches.text).toBe("I can't tell.");
    expect(facts.undo.text).toBe(UNDO.unknown.text);
    expect(facts.sent.text).toBe(SENT.unknown.text);
  });
});

describe("what stops waiting for an answer when her reply is stopped", () => {
  const NOW = Date.parse("2026-11-21T12:00:00");

  // A, then B while she answers A, then Stop: B is dropped unanswered. C, sent next,
  // used to be shown under B's words, and every pairing after it was one out.
  it("drops what was waiting, so the next reply is matched to the next thing said", () => {
    const lists: SaidWaiting = { here: [], away: [] };
    lists.here.push({ text: "A", at: NOW, typed: 1 });
    expect(takeSaid(lists, { initiated: false }, NOW).said).toBe("A");
    lists.here.push({ text: "B", at: NOW + 1000, typed: 2 });
    dropWaiting(lists, 2);
    lists.here.push({ text: "C", at: NOW + 2000, typed: 3 });
    expect(takeSaid(lists, { initiated: false }, NOW + 2500).said).toBe("C");
    expect(lists.here).toEqual([]);
  });

  it("keeps a message typed after the stop, which is still on its way to her", () => {
    const lists: SaidWaiting = {
      here: [
        { text: "dropped", at: NOW, typed: 4 },
        { text: "typed since", at: NOW + 10, typed: 5 },
      ],
      away: [],
    };
    // The app had received four typed messages when it stopped her.
    dropWaiting(lists, 4);
    expect(lists.here.map((said) => said.text)).toEqual(["typed since"]);
  });

  it("drops what was spoken and what other devices sent, which the app itself listed", () => {
    const lists: SaidWaiting = {
      here: [{ text: "said aloud", at: NOW }],
      away: [{ text: "from the phone", at: NOW, from: "Pixel" }],
    };
    dropWaiting(lists, 0);
    expect(lists).toEqual({ here: [], away: [] });
    // The next message from the phone is matched to its own reply.
    lists.away.push({ text: "next from the phone", at: NOW + 1000, from: "Pixel" });
    expect(takeSaid(lists, { initiated: false, away: true }, NOW + 1500)).toEqual({
      said: "next from the phone",
      origin: { kind: "away", from: "Pixel" },
    });
  });

  it("does nothing to lists with nothing waiting", () => {
    const lists: SaidWaiting = { here: [], away: [] };
    dropWaiting(lists, 7);
    expect(lists).toEqual({ here: [], away: [] });
  });
});

describe("what is waiting when a pause for his words ends", () => {
  const HELD_AT = Date.parse("2026-12-13T12:00:00");

  /** Typed before the pause, from the phone before it, and his words during it, here and away. */
  function lists(): SaidWaiting {
    return {
      here: [
        { text: "typed before", at: HELD_AT - 5000, typed: 1 },
        { text: "his words", at: HELD_AT + 800 },
      ],
      away: [
        { text: "phone before", at: HELD_AT - 3000, from: "Pixel" },
        { text: "phone during", at: HELD_AT, from: "Pixel" },
      ],
    };
  }

  it("settleWaiting drops the consumed work phrase on words and keeps only the edit on edit", () => {
    // "Keep working" was for the held work, not a message: no reply will answer it.
    const words = lists();
    settleWaiting(words, "words", HELD_AT);
    expect(words.here.map((said) => said.text)).toEqual(["typed before"]);
    expect(words.away.map((said) => said.text)).toEqual(["phone before"]);

    // Her brain dropped what was queued before the pause; his words are the next turn.
    const edit = lists();
    settleWaiting(edit, "edit", HELD_AT);
    expect(edit.here.map((said) => said.text)).toEqual(["his words"]);
    expect(edit.away.map((said) => said.text)).toEqual(["phone during"]);
    expect(takeSaid(edit, { initiated: false }, HELD_AT + 1000).said).toBe("his words");
  });

  it("attached, puts his edit first and keeps what was queued before the pause behind it", () => {
    // Her daemon keeps the messages queued before the pause, and her brain answers his edit
    // before them: the edit's caption goes first, and each queued reply keeps its own.
    const attached = lists();
    settleWaiting(attached, "edit", HELD_AT, true);
    expect(attached.here.map((said) => said.text)).toEqual(["his words", "typed before"]);
    expect(attached.away.map((said) => said.text)).toEqual(["phone during", "phone before"]);
    expect(takeSaid(attached, { initiated: false }, HELD_AT + 1000).said).toBe("his words");
    expect(takeSaid(attached, { initiated: false }, HELD_AT + 2000).said).toBe("typed before");

    // Each part keeps its own order.
    const many: SaidWaiting = {
      here: [
        { text: "first queued", at: HELD_AT - 2000 },
        { text: "second queued", at: HELD_AT - 1000 },
        { text: "first edit words", at: HELD_AT + 100 },
        { text: "second edit words", at: HELD_AT + 200 },
      ],
      away: [],
    };
    settleWaiting(many, "edit", HELD_AT, true);
    expect(many.here.map((said) => said.text)).toEqual([
      "first edit words",
      "second edit words",
      "first queued",
      "second queued",
    ]);
  });

  it("changes nothing on any other ending", () => {
    for (const how of [
      "no-words",
      "not-for-her",
      "answered-here",
      "limit",
      "cap",
      "link-closed",
      "aborted",
      "turn-ended",
    ] as const) {
      const other = lists();
      settleWaiting(other, how, HELD_AT);
      expect(other, how).toEqual(lists());
    }
  });
});

describe("the status pill while her work waits for his words", () => {
  const BASE = {
    handsOff: false,
    busy: true,
    activityLabel: null,
    voiceState: "hearing",
    activeJobs: 0,
    asleep: false,
    asleepFor: null,
  } as const;

  it("the pill shows Paused, listening while held, over thinking and listening", () => {
    expect(computeStatusPill({ ...BASE, held: true })).toEqual({
      kind: "listening",
      label: "Paused, listening",
      showStop: true,
    });
  });

  it("after release the pill shows Thinking", () => {
    expect(computeStatusPill({ ...BASE, held: false })).toEqual({
      kind: "thinking",
      label: "Thinking",
      showStop: true,
    });
  });

  it("hands off still outranks held", () => {
    expect(computeStatusPill({ ...BASE, handsOff: true, held: true })).toMatchObject({
      kind: "hands-off",
      label: "Hands off",
    });
  });
});

describe("the plate at her feet while a question waits or her brain is on its way", () => {
  const BASE = {
    handsOff: false,
    busy: true,
    activityLabel: "Running a command",
    voiceState: "off",
    activeJobs: 1,
    asleep: false,
    asleepFor: null,
  } as const;

  it("says first that she waits for him, and offers no Stop beside the question's own buttons", () => {
    expect(computeStatusPill({ ...BASE, asking: true, handsOff: true, held: true })).toEqual({
      kind: "asking",
      label: "Waiting for you",
      showStop: false,
    });
    expect(computeStatusPill({ ...BASE, asking: false }).label).toBe("Running a command");
  });

  it("says how far her brain is, and that hands are off before that", () => {
    const quiet = { ...BASE, busy: false, activityLabel: null, activeJobs: 0 };
    const at = (progress: number | null, stage: "downloading" | "loading" | "ready" = "downloading") =>
      computeStatusPill({ ...quiet, setup: { stage, progress } });
    expect(at(0.469)).toEqual({ kind: "setup", label: "Getting ready 46%", showStop: false });
    expect(at(null).label).toBe("Getting ready");
    expect(at(null, "loading").label).toBe("Waking up");
    expect(at(1, "ready").kind).toBe("ready");
    expect(
      computeStatusPill({ ...quiet, handsOff: true, setup: { stage: "loading", progress: null } })
        .kind,
    ).toBe("hands-off");
  });
});

describe("taking the oldest exchange off the log", () => {
  const day = (): LogItemKind => ({ kind: "day" });
  const said = (on: string): LogItemKind => ({ kind: "said", day: on });
  const other = (): LogItemKind => ({ kind: "other" });

  it("takes the day line, the caption and what follows, up to the next exchange", () => {
    const items = [day(), said("2026-11-20"), other(), other(), day(), said("2026-11-21"), other()];
    expect(trimOldest(items)).toEqual({ remove: 4, dayLineFor: null });
  });

  // The next exchange was on the same day and stood under the same line, which goes.
  it("names the day for what is left when the next exchange had no line of its own", () => {
    const items = [day(), said("2026-11-20"), other(), said("2026-11-20"), other()];
    expect(trimOldest(items)).toEqual({ remove: 3, dayLineFor: "2026-11-20" });
  });

  it("does the same when the list starts with a caption, its day line long gone", () => {
    const items = [said("2026-11-20"), other(), said("2026-11-20"), other()];
    expect(trimOldest(items)).toEqual({ remove: 2, dayLineFor: "2026-11-20" });
  });

  it("takes an exchange that was only a caption", () => {
    expect(trimOldest([day(), said("2026-11-20"), said("2026-11-20")])).toEqual({
      remove: 2,
      dayLineFor: "2026-11-20",
    });
  });

  it("adds no line when nothing is left, or a caption does not say its day", () => {
    expect(trimOldest([day(), said("2026-11-20"), other()])).toEqual({
      remove: 3,
      dayLineFor: null,
    });
    expect(trimOldest([said("2026-11-20"), { kind: "said" }])).toEqual({
      remove: 1,
      dayLineFor: null,
    });
    expect(trimOldest([])).toEqual({ remove: 0, dayLineFor: null });
  });

  it("leaves every exchange under a day line, however many are taken", () => {
    let items: LogItemKind[] = [
      day(),
      said("2026-11-19"),
      other(),
      said("2026-11-19"),
      day(),
      said("2026-11-20"),
      other(),
      said("2026-11-20"),
      other(),
    ];
    for (let taken = 0; taken < 3; taken++) {
      const { remove, dayLineFor } = trimOldest(items);
      items = [...(dayLineFor === null ? [] : [day()]), ...items.slice(remove)];
      expect(items[0]?.kind, `after ${taken + 1}`).toBe("day");
    }
    expect(items).toHaveLength(3);
  });
});

describe("an answer that comes back too late", () => {
  // The log asked for past conversations; then they were forgotten; then the answer came.
  it("is not the latest once the request was called off", async () => {
    const asked = new Latest();
    const shown: string[] = [];
    let arrive: (past: string[]) => void = () => undefined;
    const load = async (): Promise<void> => {
      const ticket = asked.begin();
      const past = await new Promise<string[]>((resolve) => (arrive = resolve));
      if (asked.isLatest(ticket)) shown.push(...past);
    };
    const first = load();
    asked.callOff(); // "forget" ran while the answer was on its way
    arrive(["what was just erased"]);
    await first;
    expect(shown).toEqual([]);
  });

  it("is used when nothing overtook it, and only the newest of two is", async () => {
    const asked = new Latest();
    const one = asked.begin();
    expect(asked.isLatest(one)).toBe(true);
    const two = asked.begin();
    expect(asked.isLatest(one)).toBe(false);
    expect(asked.isLatest(two)).toBe(true);
  });
});
