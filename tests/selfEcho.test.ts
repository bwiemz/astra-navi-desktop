import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { parseFastVoiceCommand } from "../src/core/fastVoiceCommands.ts";
import type { LanguageCode } from "../src/core/languages.ts";
import { echoWords, SelfEcho } from "../src/core/voice/selfEchoWords.ts";
import { buildCharacterVoicedFillerPhrases } from "../src/main/voiceControl.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const OPTIONS =
  "3 timers are running: pasta with 5 minutes left, pasta with 10 minutes left and tea.";

function setup() {
  const clock = { t: 0 };
  const echo = new SelfEcho({ now: () => clock.t });
  const play = (text: string, startMs: number, durationMs: number, id: number): void => {
    echo.noteSent(id, text, durationMs);
    echo.ack({ chunkId: id, startedAtMs: startMs, durationMs });
  };
  return { clock, echo, play };
}

describe("SelfEcho acks", () => {
  const LINE = "Okay then here we go again my friend";

  it("a chunk scheduled 90 s ahead keeps its time and matches once it starts", () => {
    const { clock, echo } = setup();
    echo.noteSent(1, LINE, 3600);
    echo.ack({ chunkId: 1, startedAtMs: 90_000, durationMs: 3600, phase: "scheduled" });
    // Not stamped now(): nothing of it is audible before 90 s, so an early utterance is his.
    clock.t = 20_000;
    expect(echo.isEcho("okay then here", 20_000, 21_000)).toBe(false);
    clock.t = 89_000;
    expect(echo.isEcho("okay then here", 89_000, 89_900)).toBe(false);
    // It was not pruned while it waited, and an echo that starts inside it matches.
    clock.t = 91_100;
    expect(echo.isEcho("okay then here", 90_050, 91_100)).toBe(true);
  });

  it("a started ack re-times a scheduled segment; the echo matches at the new time", () => {
    const { clock, echo } = setup();
    echo.noteSent(1, LINE, 3600);
    echo.ack({ chunkId: 1, startedAtMs: 1000, durationMs: 3600, phase: "scheduled" });
    clock.t = 1200;
    echo.ack({ chunkId: 1, startedAtMs: 2000, durationMs: 3600, phase: "started" });
    clock.t = 3000;
    // At the old time the words would match (they start at 1000, 1500 and 2000)...
    expect(echo.isEcho("okay then here", 1100, 2000)).toBe(false);
    // ...at the re-timed start they begin at 2000.
    expect(echo.isEcho("okay then here", 2050, 3000)).toBe(true);
  });

  it("a started ack after cut() dropped the segment changes nothing", () => {
    const { clock, echo } = setup();
    echo.noteSent(1, LINE, 3600);
    echo.ack({ chunkId: 1, startedAtMs: 1000, durationMs: 3600, phase: "scheduled" });
    clock.t = 500;
    echo.cut();
    echo.ack({ chunkId: 1, startedAtMs: 1000, durationMs: 3600, phase: "started" });
    clock.t = 3000;
    expect(echo.isEcho("okay then here", 1050, 3000)).toBe(false);
  });

  it("a started ack on a clipped segment keeps its times", () => {
    const { clock, echo } = setup();
    echo.noteSent(1, LINE, 3600);
    echo.ack({ chunkId: 1, startedAtMs: 0, durationMs: 3600, phase: "scheduled" });
    clock.t = 1100;
    echo.playbackIdle();
    echo.ack({ chunkId: 1, startedAtMs: 1000, durationMs: 3600, phase: "started" });
    // Kept at its first start (0), clipped at 1100: its first three words still match.
    expect(echo.isEcho("okay then here", 50, 1100)).toBe(true);
  });

  it("a second ack for an acked chunk does not move another chunk with the same text", () => {
    const { clock, echo } = setup();
    echo.noteSent(1, "Okay then here we go.", 1600);
    echo.noteSent(2, "Okay then here we go.", 1600);
    echo.ack({ chunkId: 1, startedAtMs: 0, durationMs: 1600, phase: "scheduled" });
    clock.t = 4000;
    // A repeat for chunk 1 (it has its id, but is already a segment) must not claim chunk 2.
    echo.ack({ chunkId: 1, text: "Okay then here we go.", startedAtMs: 4000, durationMs: 1600 });
    expect(echo.isEcho("okay then here", 4050, 4900)).toBe(false);
  });
});

describe("echoWords", () => {
  it("lower-cases, drops punctuation and reads number words as digits", () => {
    expect(echoWords("Timer set for TEN minutes.")).toEqual([
      "timer",
      "set",
      "for",
      "10",
      "minutes",
    ]);
    expect(echoWords("twenty five minutes, fifteen")).toEqual(["25", "minutes", "15"]);
    expect(echoWords("It's twenty")).toEqual(["its", "20"]);
  });
});

describe("SelfEcho", () => {
  it("her timer reply heard back is an echo", () => {
    const { echo, play } = setup();
    play("Timer set for 10 minutes.", 0, 1600, 1);
    expect(echo.isEcho("Timer set for 10 minutes", 900, 1700)).toBe(true);
    expect(echo.isEcho("timer set for ten minutes", 900, 1700)).toBe(true);
  });

  it("reads fifteen and 15 as the same word", () => {
    const { echo, play } = setup();
    play("Timer set for fifteen minutes.", 0, 1600, 1);
    expect(echo.isEcho("timer set for 15 minutes", 900, 1700)).toBe(true);
  });

  it("words that start after she stopped are his", () => {
    const { echo, play } = setup();
    // The words of her last 550 ms are the only ones a start at 1850 can still repeat.
    play("Timer set for 10 minutes right now ok", 0, 1600, 1);
    expect(echo.isEcho("right now ok", 1900, 2600)).toBe(false);
    expect(echo.isEcho("right now ok", 1850, 2600)).toBe(true);
  });

  it("the colliding-label question echoed is an echo", () => {
    const { echo, play } = setup();
    play(OPTIONS, 0, 4500, 1);
    expect(echo.isEcho("pasta with 10 minutes left and tea", 3000, 4400)).toBe(true);
  });

  it("same chunk: an earlier option repeated while she goes on is his", () => {
    const { echo, play } = setup();
    play(OPTIONS, 0, 4500, 1);
    expect(echo.isEcho("pasta with 5 minutes left", 4000, 4600)).toBe(false);
  });

  it("next sentence: his answer over her question is his", () => {
    const { echo, play } = setup();
    play(OPTIONS, 0, 4500, 1);
    play("Which one do you mean?", 4620, 1180, 2);
    expect(echo.isEcho("pasta with 10 minutes left", 5020, 5900)).toBe(false);
  });

  it("the window's edge", () => {
    const { echo, play } = setup();
    // Built from word start times: "the" starts at exactly 900 ms, her speech runs to 4000.
    const text = "aaaaaaaa the pasta timer is nearly done now";
    const idx = text.indexOf("the");
    const duration = 4000;
    const start = 900 - (idx / text.length) * duration;
    play(text, start, duration, 1);
    expect(echo.isEcho("the pasta timer", 1500, 2000)).toBe(true);
    expect(echo.isEcho("the pasta timer", 2200, 2700)).toBe(false);
  });

  it("two words are never an echo", () => {
    const { echo, play } = setup();
    play("Timer set for 10 minutes.", 0, 1600, 1);
    expect(echo.isEcho("ten minutes", 900, 1500)).toBe(false);
  });

  it("a cut clips the segment", () => {
    const { clock, echo, play } = setup();
    play("Timer set for 10 minutes and then something else entirely.", 0, 3000, 1);
    clock.t = 1000;
    echo.cut();
    expect(echo.isEcho("and then something else", 1300, 2000)).toBe(false);
    expect(echo.isEcho("and then something else", 1200, 2000)).toBe(false);
    expect(echo.isEcho("timer set for", 100, 600)).toBe(true);
  });

  it("a chunk cut before it started counts nothing", () => {
    const { clock, echo, play } = setup();
    play("Timer set for 10 minutes.", 3000, 1600, 1);
    clock.t = 1000;
    echo.cut();
    expect(echo.isEcho("Timer set for 10 minutes", 1100, 1700)).toBe(false);
    expect(echo.isEcho("Timer set for 10 minutes", 3200, 3800)).toBe(false);
  });

  it("a drain keeps chunks still to come", () => {
    const drain = setup();
    drain.play("First sentence is here.", 0, 1000, 1);
    drain.echo.noteSent(2, "Timer set for 10 minutes.", 1600);
    drain.clock.t = 1000;
    drain.echo.playbackIdle();
    drain.echo.ack({ chunkId: 2, startedAtMs: 1200, durationMs: 1600 });
    expect(drain.echo.isEcho("Timer set for 10 minutes", 1500, 2400)).toBe(true);

    const cut = setup();
    cut.play("First sentence is here.", 0, 1000, 1);
    cut.echo.noteSent(2, "Timer set for 10 minutes.", 1600);
    cut.clock.t = 1000;
    cut.echo.cut();
    cut.echo.ack({ chunkId: 2, startedAtMs: 1200, durationMs: 1600 });
    expect(cut.echo.isEcho("Timer set for 10 minutes", 1500, 2400)).toBe(false);
  });

  it("a drain keeps a scheduled segment that has not started", () => {
    const { clock, echo, play } = setup();
    play("Timer set for 10 minutes.", 3000, 1600, 1);
    clock.t = 1000;
    echo.playbackIdle();
    expect(echo.isEcho("Timer set for 10 minutes", 3200, 4000)).toBe(true);
  });

  it("pending chunks are gone 15 s after they were sent", () => {
    const { clock, echo } = setup();
    echo.noteSent(1, "Timer set for 10 minutes.", 1600);
    clock.t = 15_001;
    echo.ack({ chunkId: 1, startedAtMs: 15_001, durationMs: 1600 });
    expect(echo.isEcho("Timer set for 10 minutes", 15_300, 16_000)).toBe(false);
  });

  it("an unacked chunk finds no echo", () => {
    const { echo } = setup();
    echo.noteSent(1, "Timer set for 10 minutes.", 1600);
    expect(echo.isEcho("Timer set for 10 minutes", 900, 1700)).toBe(false);
  });

  it("an ack with no chunk id is matched by its text", () => {
    const { echo } = setup();
    echo.noteSent(1, "Timer set for 10 minutes.", 1600);
    echo.ack({ text: "Timer set for 10 minutes.", startedAtMs: 0, durationMs: 1600 });
    expect(echo.isEcho("Timer set for 10 minutes", 900, 1700)).toBe(true);
  });

  it("a scheduled ack in the future places the words there", () => {
    const { echo, play } = setup();
    play("Timer set for 10 minutes.", 3000, 1600, 1);
    expect(echo.isEcho("Timer set for 10 minutes", 3200, 4000)).toBe(true);
    expect(echo.isEcho("Timer set for 10 minutes", 200, 1000)).toBe(false);
  });

  it("a skewed ack time is replaced by now()", () => {
    const { clock, echo, play } = setup();
    clock.t = 10_000;
    play("Timer set for 10 minutes.", 10_000 + 3_600_000, 1600, 1);
    expect(echo.isEcho("Timer set for 10 minutes", 10_300, 11_000)).toBe(true);
    expect(echo.isEcho("Timer set for 10 minutes", 3_610_300, 3_611_000)).toBe(false);
  });

  it("segments are gone 15 s after they end", () => {
    const { clock, echo, play } = setup();
    play("Timer set for 10 minutes.", 0, 1600, 1);
    clock.t = 16_700;
    expect(echo.isEcho("Timer set for 10 minutes", 900, 1700)).toBe(false);
  });

  it("a voiced filler counts from now", () => {
    const { echo } = setup();
    echo.noteHeardNow("let me look that up", 900);
    expect(echo.isEcho("let me look that up", 300, 800)).toBe(true);
  });

  it("an utterance with no start time is never an echo", () => {
    const { echo, play } = setup();
    play("Timer set for 10 minutes.", 0, 1600, 1);
    expect(echo.isEcho("Timer set for 10 minutes", undefined, 1700)).toBe(false);
  });

  it("an open end means now()", () => {
    const { clock, echo, play } = setup();
    play("Timer set for 10 minutes.", 0, 1600, 1);
    clock.t = 1700;
    expect(echo.isEcho("Timer set for 10 minutes", 900, undefined)).toBe(true);
  });

  it("her short lines never parse", () => {
    const sourceFiles = {
      "src/core/fastVoiceCommands.ts": "I mean",
      "src/core/fastFollowUps.ts": "No one.",
    };
    const lines = new Set<string>();
    for (const [path, sentinel] of Object.entries(sourceFiles)) {
      const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
      const found = new Set<string>();
      for (const m of source.matchAll(
        /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g,
      )) {
        const literal = m[1] ?? m[2] ?? m[3] ?? "";
        if (literal.includes("${")) continue;
        if (!/^\p{Lu}/u.test(literal) || !/\p{L}/u.test(literal)) continue;
        found.add(literal);
      }
      // A scan that silently finds nothing in one file must fail here, not pass on the fillers.
      expect(found.size, path).toBeGreaterThanOrEqual(5);
      expect(found.has(sentinel), `${path} holds "${sentinel}"`).toBe(true);
      for (const literal of found) lines.add(literal);
    }
    const languages: LanguageCode[] = ["en", "ja", "zh"];
    for (const language of languages) {
      for (const userAddress of [undefined, "Captain"]) {
        const phrases = buildCharacterVoicedFillerPhrases({ language, userAddress });
        for (const list of Object.values(phrases)) for (const p of list) lines.add(p);
      }
    }
    expect(lines.size).toBeGreaterThan(20);
    const parsing: string[] = [];
    for (const line of lines) {
      const n = echoWords(line).length;
      if (n < 1 || n > 2) continue;
      if (parseFastVoiceCommand(line) !== null) parsing.push(line);
    }
    expect(parsing).toEqual([]);
  });
});

describe("startsInOutsideText", () => {
  const LINE = "Line 142. Expected 3 got 4. Yes.";
  const T0 = 10_000;

  it("is true from the start of tagged audio to its end plus the grace, and no further", () => {
    const { clock, echo } = setup();
    clock.t = T0;
    echo.noteSent(1, LINE, 2000, { outsideText: true });
    echo.ack({ chunkId: 1, startedAtMs: T0, durationMs: 2000 });
    expect(echo.startsInOutsideText(T0)).toBe(true);
    expect(echo.startsInOutsideText(T0 + 1000)).toBe(true);
    expect(echo.startsInOutsideText(T0 + 2000 + 250)).toBe(true);
    expect(echo.startsInOutsideText(T0 + 2000 + 251)).toBe(false);
    expect(echo.startsInOutsideText(T0 - 1)).toBe(false);
  });

  it("is false for the same line sent without the option, and isEcho is the same either way", () => {
    const tagged = setup();
    tagged.clock.t = T0;
    tagged.echo.noteSent(1, LINE, 2000, { outsideText: true });
    tagged.echo.ack({ chunkId: 1, startedAtMs: T0, durationMs: 2000 });
    const plain = setup();
    plain.clock.t = T0;
    plain.echo.noteSent(1, LINE, 2000);
    plain.echo.ack({ chunkId: 1, startedAtMs: T0, durationMs: 2000 });
    expect(plain.echo.startsInOutsideText(T0 + 1000)).toBe(false);
    tagged.clock.t = T0 + 2000;
    plain.clock.t = T0 + 2000;
    const heard = "expected 3 got 4 yes";
    expect(tagged.echo.isEcho(heard, T0 + 500, T0 + 2000)).toBe(
      plain.echo.isEcho(heard, T0 + 500, T0 + 2000),
    );
    expect(plain.echo.isEcho(heard, T0 + 500, T0 + 2000)).toBe(true);
    expect(tagged.echo.isEcho("nothing like it at all", T0 + 500, T0 + 2000)).toBe(
      plain.echo.isEcho("nothing like it at all", T0 + 500, T0 + 2000),
    );
  });

  it("stays true when the ack names the chunk by text only", () => {
    const { clock, echo } = setup();
    clock.t = T0;
    echo.noteSent(1, LINE, 2000, { outsideText: true });
    echo.ack({ text: LINE, startedAtMs: T0, durationMs: 2000 });
    expect(echo.startsInOutsideText(T0 + 1000)).toBe(true);
  });

  it("follows a cut(): true to the cut plus the grace, then false", () => {
    const { clock, echo } = setup();
    clock.t = T0;
    echo.noteSent(1, LINE, 2000, { outsideText: true });
    echo.ack({ chunkId: 1, startedAtMs: T0, durationMs: 2000 });
    clock.t = T0 + 500;
    echo.cut();
    expect(echo.startsInOutsideText(T0 + 500 + 250)).toBe(true);
    expect(echo.startsInOutsideText(T0 + 500 + 251)).toBe(false);
  });

  it("is false when the speech start is unknown", () => {
    const { clock, echo } = setup();
    clock.t = T0;
    echo.noteSent(1, LINE, 2000, { outsideText: true });
    echo.ack({ chunkId: 1, startedAtMs: T0, durationMs: 2000 });
    expect(echo.startsInOutsideText(undefined)).toBe(false);
  });

  it("with a tagged and an untagged segment back to back, is true only inside the tagged span", () => {
    const { clock, echo } = setup();
    clock.t = T0;
    echo.noteSent(1, LINE, 2000, { outsideText: true });
    echo.ack({ chunkId: 1, startedAtMs: T0, durationMs: 2000 });
    echo.noteSent(2, "Okay then here we go again", 2000);
    echo.ack({ chunkId: 2, startedAtMs: T0 + 2000, durationMs: 2000 });
    expect(echo.startsInOutsideText(T0 + 1000)).toBe(true);
    expect(echo.startsInOutsideText(T0 + 2000 + 250)).toBe(true);
    expect(echo.startsInOutsideText(T0 + 2000 + 251)).toBe(false);
    expect(echo.startsInOutsideText(T0 + 3000)).toBe(false);
  });
});

describe("SelfEcho with a respelled line (D1 say-as)", () => {
  const SHOWN = "NSL is green and the build is done";
  const SAID = "N S L is green and the build is done";

  it("counts her voice text as an echo as well as her display text", () => {
    const { clock, echo } = setup();
    echo.noteSent(1, SHOWN, 3600, { alsoSaid: SAID });
    echo.ack({ chunkId: 1, startedAtMs: 0, durationMs: 3600 });
    clock.t = 3700;
    expect(echo.isEcho(SAID, 500, 3600)).toBe(true);
    expect(echo.isEcho(SHOWN, 500, 3600)).toBe(true);
  });

  it("does not take the voice text as an echo when no alsoSaid was given (control)", () => {
    const { clock, echo } = setup();
    echo.noteSent(1, SHOWN, 3600);
    echo.ack({ chunkId: 1, startedAtMs: 0, durationMs: 3600 });
    clock.t = 3700;
    expect(echo.isEcho(SAID, 500, 3600)).toBe(false);
  });

  it("matches an ack that names only text against either text", () => {
    const { clock, echo } = setup();
    echo.noteSent(1, SHOWN, 3600, { alsoSaid: SAID });
    echo.ack({ startedAtMs: 0, durationMs: 3600, text: SAID });
    clock.t = 3700;
    expect(echo.isEcho(SAID, 500, 3600)).toBe(true);
  });
});
