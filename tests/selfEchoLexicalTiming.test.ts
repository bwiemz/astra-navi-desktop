import { describe, expect, it } from "vitest";
import { SelfEchoDetector } from "../src/core/voice/selfEcho.ts";

// #184's lexical self-echo check counts a transcript as her own voice only when his speech began
// while her audio of a matching sentence could be heard, or within 250 ms after it ended. Her
// audio is timed by the window's playback reports, not by when the sentence was synthesised.
// Times are plain epoch-style milliseconds; nothing here reads a real clock.

const QUESTION = "Should I delete the build folder?";
const YES = "yes delete the build folder";
const WATCH_LINE =
  "I'm watching the Orbit build on main until 18:00. I'm also keeping watch on: disk space.";
const STOP_WATCHING = "stop watching the orbit build";

/** Her question, synthesised at 900, played by the window from 1000 to 3000. */
function questionPlayed(): SelfEchoDetector {
  const detector = new SelfEchoDetector();
  detector.recordSpokenText(QUESTION, 900, 1);
  detector.notePlaybackState(true, 1000);
  detector.notePlaybackStarted({ chunkId: 1, startedAtMs: 1000, durationMs: 2000 });
  detector.notePlaybackState(false, 3000);
  return detector;
}

describe("a lexical echo counts only when his speech began while her matching audio was heard", () => {
  it("keeps words he starts a second after her question finished playing", () => {
    const result = questionPlayed().isSpokenEchoTranscript(YES, 4600, 4000);

    expect(result.isSelfEcho).toBe(false);
    expect(result.reason).toBe("outside-playback");
  });

  it("drops the same words when they start while her question plays", () => {
    const result = questionPlayed().isSpokenEchoTranscript(YES, 3600, 2000);

    expect(result).toMatchObject({
      isSelfEcho: true,
      reason: "spoken-echo-match",
      overlapRatio: 0.8,
    });
  });

  it("takes a start up to 250 ms after her audio ended as echo, and not one later", () => {
    expect(questionPlayed().isSpokenEchoTranscript(YES, 3900, 3250).isSelfEcho).toBe(true);
    expect(questionPlayed().isSpokenEchoTranscript(YES, 3900, 3251).isSelfEcho).toBe(false);
  });

  it("counts a sentence sent to the window but never started as neither playing nor heard", () => {
    // Nothing has played at all: the synthesised question alone is not audio in the room.
    const unplayed = new SelfEchoDetector();
    unplayed.recordSpokenText(QUESTION, 1000, 1);
    expect(unplayed.isSpokenEchoTranscript(YES, 2000, 1500)).toMatchObject({
      isSelfEcho: false,
      reason: "outside-playback",
    });

    // One sentence played; the question queued behind it was cut before it started.
    const cut = new SelfEchoDetector();
    cut.recordSpokenText("Here is the summary of the nightly run.", 900, 1);
    cut.notePlaybackState(true, 1000);
    cut.notePlaybackStarted({ chunkId: 1, startedAtMs: 1000, durationMs: 1500 });
    cut.recordSpokenText(QUESTION, 1100, 2);
    cut.notePlaybackState(false, 2000);
    const overSummary = cut.isSpokenEchoTranscript(YES, 2600, 1800);
    expect(overSummary.isSelfEcho).toBe(false);
    expect(overSummary.reason).toBe("distinct-user-speech");
  });

  it('keeps "stop watching the orbit build" after her build-watch line finished, and drops it over the line', () => {
    const watched = (): SelfEchoDetector => {
      const detector = new SelfEchoDetector();
      detector.recordSpokenText(WATCH_LINE, 9_900, 7);
      detector.notePlaybackState(true, 10_000);
      detector.notePlaybackStarted({ chunkId: 7, startedAtMs: 10_000, durationMs: 4_000 });
      detector.notePlaybackState(false, 14_000);
      return detector;
    };

    expect(watched().isSpokenEchoTranscript(STOP_WATCHING, 16_000, 15_500)).toMatchObject({
      isSelfEcho: false,
      reason: "outside-playback",
    });
    // The words alone would match (4 of 5): the timing is what keeps them.
    expect(watched().isSpokenEchoTranscript(STOP_WATCHING, 14_500, 12_000)).toMatchObject({
      isSelfEcho: true,
      overlapRatio: 0.8,
    });
  });

  it("counts audio cut short only up to the cut, not to the end the window had scheduled", () => {
    const detector = new SelfEchoDetector();
    detector.recordSpokenText(QUESTION, 900, 1);
    detector.notePlaybackState(true, 1000);
    detector.notePlaybackStarted({ chunkId: 1, startedAtMs: 1000, durationMs: 5000 });
    detector.notePlaybackStopped(2000);

    expect(detector.isSpokenEchoTranscript(YES, 3000, 2500).isSelfEcho).toBe(false);
    expect(detector.isSpokenEchoTranscript(YES, 3000, 1500).isSelfEcho).toBe(true);
  });

  it("does not shorten a reported sentence on the window's 'not playing', which a drain sends too", () => {
    // A drain report handled just after the next sentence was queued: that sentence still plays.
    const detector = new SelfEchoDetector();
    detector.recordSpokenText(QUESTION, 900, 1);
    detector.notePlaybackState(true, 1000);
    detector.notePlaybackStarted({ chunkId: 1, startedAtMs: 1000, durationMs: 3000 });
    detector.notePlaybackState(false, 1500);

    expect(detector.isSpokenEchoTranscript(YES, 3500, 2500).isSelfEcho).toBe(true);
  });

  it("before any playback report, takes her as heard while the window says she is playing", () => {
    const detector = new SelfEchoDetector();
    detector.recordSpokenText(QUESTION, 900, 1);
    detector.notePlaybackState(true, 1000);
    expect(detector.isSpokenEchoTranscript(YES, 1600, 1500).isSelfEcho).toBe(true);

    detector.notePlaybackState(false, 3000);
    expect(detector.isSpokenEchoTranscript(YES, 3500, 3400).isSelfEcho).toBe(false);
  });

  it("before any playback report, a sentence a stop dropped before it played is never taken as heard", () => {
    const detector = new SelfEchoDetector();
    detector.recordSpokenText(QUESTION, 900, 1);
    // Stopped before the window ever played it: that audio is gone.
    detector.notePlaybackState(false, 950);
    detector.recordSpokenText("Here is the summary of the nightly run.", 1000, 2);
    detector.notePlaybackState(true, 1100);

    expect(detector.isSpokenEchoTranscript(YES, 1700, 1500)).toMatchObject({
      isSelfEcho: false,
      reason: "distinct-user-speech",
    });
  });

  it("judges a transcript with no known start at the time it arrives", () => {
    const detector = new SelfEchoDetector();
    detector.recordSpokenText(QUESTION, 900, 1);
    detector.notePlaybackState(true, 1000);

    expect(detector.isSpokenEchoTranscript(YES, 1500).isSelfEcho).toBe(true);
    detector.notePlaybackState(false, 2000);
    expect(detector.isSpokenEchoTranscript(YES, 2500).isSelfEcho).toBe(false);
  });

  it("still never drops a stop imperative said over her", () => {
    expect(questionPlayed().isSpokenEchoTranscript("stop talking", 2100, 2000)).toMatchObject({
      isSelfEcho: false,
      reason: "barge-in-imperative",
    });
  });
});

describe("a respelled line is recorded under both forms and both are timed by the playback report", () => {
  it("drops her voice text heard back while it plays, and keeps it after it ended", () => {
    const detector = new SelfEchoDetector();
    detector.recordSpokenText("NSL is green and the build is done", 900, 1);
    detector.recordSpokenText("N S L is green and the build is done", 900, 1);
    detector.notePlaybackState(true, 1000);
    detector.notePlaybackStarted({ chunkId: 1, startedAtMs: 1000, durationMs: 2000 });
    detector.notePlaybackState(false, 3000);
    const heard = "N S L is green and the build is done";

    expect(detector.isSpokenEchoTranscript(heard, 3600, 2000).isSelfEcho).toBe(true);
    expect(detector.isSpokenEchoTranscript(heard, 4600, 4000).isSelfEcho).toBe(false);
  });
});
