import { describe, expect, it } from "vitest";
import { heardAfter } from "../src/shared/hearingTimeline.ts";
import { createHearingTimeline } from "../src/main/hearingTimeline.ts";

const make = (start = 0) => {
  let clock = start;
  const timeline = createHearingTimeline({ now: () => clock });
  return {
    timeline,
    set: (t: number) => {
      clock = t;
    },
  };
};

const iso = (ms: number) => new Date(ms).toISOString();

describe("the record of when he heard her", () => {
  it("marks are ms after the end of his speech, and the first value wins", () => {
    const { timeline, set } = make(1000);
    timeline.begin({ speechEndAt: 1000 });
    set(1400);
    timeline.mark("transcript", 1400);
    timeline.mark("transcript", 1500);
    const turn = timeline.latest();
    expect(turn?.marks.transcript).toBe(400);
    expect(turn?.base).toBe("speech-end");
    expect(timeline.transcriptAt()).toBe(1400);
  });

  it("without a speech-end stamp the base is the transcript", () => {
    const { timeline, set } = make(1900);
    timeline.begin({});
    set(2000);
    timeline.mark("transcript", 2000);
    const turn = timeline.latest();
    expect(turn?.base).toBe("transcript");
    expect(turn?.marks.transcript).toBe(0);
    expect(turn?.startedAt).toBe(2000);
  });

  it("a mark before the base or with no open turn is ignored", () => {
    const { timeline, set } = make(500);
    expect(() => timeline.mark("firstCue", 600)).not.toThrow();
    expect(timeline.recent(5)).toEqual([]);
    expect(timeline.transcriptAt()).toBeUndefined();
    set(1000);
    timeline.begin({ speechEndAt: 1000 });
    timeline.mark("firstCue", 900);
    expect(timeline.latest()?.marks.firstCue).toBeUndefined();
  });

  it("heard her after prefers answerStarted, then answerScheduled, then firstCue", () => {
    const { timeline } = make(0);
    timeline.begin({ speechEndAt: 0 });
    timeline.mark("firstCue", 100);
    timeline.mark("answerScheduled", 300);
    timeline.mark("answerStarted", 700);
    expect(timeline.latest()).toMatchObject({ heardAfterMs: 700, heardFrom: "answerStarted" });

    timeline.begin({ speechEndAt: 10 });
    timeline.mark("firstCue", 110);
    timeline.mark("answerScheduled", 310);
    expect(timeline.latest()).toMatchObject({ heardAfterMs: 300, heardFrom: "answerScheduled" });

    timeline.begin({ speechEndAt: 20 });
    timeline.mark("firstCue", 120);
    expect(timeline.latest()).toMatchObject({ heardAfterMs: 100, heardFrom: "firstCue" });

    expect(heardAfter({})).toBeUndefined();
  });

  it("close() stops marks on the open turn but a late silence still pairs and a trace still joins", () => {
    const { timeline, set } = make(1000);
    timeline.begin({ speechEndAt: 1000 });
    set(1200);
    timeline.mark("transcript", 1200);
    set(5000);
    timeline.interrupted(5000);
    timeline.close();
    timeline.mark("answerStarted", 5100);
    timeline.interrupted(5200);
    timeline.waited();
    timeline.setRoute("fast");
    expect(timeline.transcriptAt()).toBeUndefined();
    set(6000);
    timeline.silent(6000);
    timeline.attachTrace({
      at: iso(1000),
      spoken: true,
      calls: [{ outcome: "done", asked: false, endedAt: 3000 }],
    });
    const turn = timeline.latest();
    expect(turn?.marks.answerStarted).toBeUndefined();
    expect(turn?.route).toBe("voice");
    expect(turn?.waitedOnHim).toBeUndefined();
    expect(turn?.interruptions).toEqual([{ atMs: 4000, silentAfterMs: 1000 }]);
    expect(turn?.marks.firstResult).toBe(2000);
    timeline.begin({ speechEndAt: 7000 });
    timeline.mark("transcript", 7100);
    expect(timeline.latest()?.marks.transcript).toBe(100);
  });

  it("setRoute marks a fast-command turn", () => {
    const { timeline } = make(0);
    timeline.begin({ speechEndAt: 0 });
    expect(timeline.latest()?.route).toBe("voice");
    timeline.setRoute("fast");
    expect(timeline.latest()?.route).toBe("fast");
  });

  it("a late stopped ack pairs with the previous turn's interruption", () => {
    const { timeline, set } = make(1000);
    timeline.begin({ speechEndAt: 1000 });
    set(5000);
    timeline.interrupted(5000);
    set(6000);
    timeline.begin({ speechEndAt: 6000 });
    set(6200);
    timeline.silent(6200);
    const [first, second] = timeline.recent(2);
    expect(first?.interruptions).toEqual([{ atMs: 4000, silentAfterMs: 1200 }]);
    expect(second?.interruptions).toEqual([]);
  });

  it("silence more than 10 s after the interruption is ignored", () => {
    const { timeline, set } = make(1000);
    timeline.begin({ speechEndAt: 1000 });
    set(5000);
    timeline.interrupted(5000);
    set(15_001);
    timeline.silent(15_001);
    expect(timeline.latest()?.interruptions[0]?.silentAfterMs).toBeUndefined();
  });

  it("a turn stops taking marks 2 minutes after its last mark", () => {
    const { timeline, set } = make(1000);
    timeline.begin({ speechEndAt: 1000 });
    set(1100);
    timeline.mark("firstCue", 1100);
    set(1100 + 120_001);
    timeline.mark("answerStarted", 121_200);
    expect(timeline.latest()?.marks.answerStarted).toBeUndefined();
  });

  it("the ring keeps the last 50 turns", () => {
    const { timeline, set } = make(0);
    for (let i = 1; i <= 55; i += 1) {
      set(i * 1000);
      timeline.begin({ speechEndAt: i * 1000 });
    }
    const kept = timeline.recent(100);
    expect(kept.length).toBe(50);
    expect(kept[0]?.seq).toBe(6);
    expect(kept[49]?.seq).toBe(55);
  });

  it("attachTrace joins a trace by its start time and takes the first done call", () => {
    const { timeline, set } = make(1000);
    timeline.begin({ speechEndAt: 1000 });
    set(9000);
    timeline.begin({ speechEndAt: 9000 });
    timeline.attachTrace({
      at: iso(3000),
      spoken: true,
      calls: [
        { outcome: "failed", asked: false, endedAt: 3500 },
        { outcome: "done", asked: false, endedAt: 4200 },
        { outcome: "done", asked: false, endedAt: 4800 },
      ],
    });
    const [first, second] = timeline.recent(2);
    expect(first?.marks.firstResult).toBe(3200);
    expect(second?.marks.firstResult).toBeUndefined();
  });

  it("attachTrace sets waitedOnHim when a call up to the first result asked him", () => {
    const { timeline } = make(1000);
    timeline.begin({ speechEndAt: 1000 });
    timeline.attachTrace({
      at: iso(2000),
      spoken: true,
      calls: [
        { outcome: "asked", asked: true, endedAt: 2500 },
        { outcome: "done", asked: false, endedAt: 3000 },
      ],
    });
    expect(timeline.latest()?.waitedOnHim).toBe(true);

    timeline.begin({ speechEndAt: 5000 });
    timeline.attachTrace({
      at: iso(5500),
      spoken: true,
      calls: [
        { outcome: "done", asked: false, endedAt: 6000 },
        { outcome: "done", asked: true, endedAt: 6500 },
      ],
    });
    expect(timeline.latest()?.waitedOnHim).not.toBe(true);
  });

  it("waited() flags the open turn, and does nothing with no open turn", () => {
    const { timeline } = make(1000);
    expect(() => timeline.waited()).not.toThrow();
    timeline.begin({ speechEndAt: 1000 });
    timeline.waited();
    expect(timeline.latest()?.waitedOnHim).toBe(true);
  });

  it("a trace matching no turn is ignored", () => {
    const { timeline } = make(1000);
    timeline.begin({ speechEndAt: 1000 });
    timeline.attachTrace({
      at: iso(500),
      spoken: true,
      calls: [{ outcome: "done", asked: false, endedAt: 600 }],
    });
    expect(timeline.latest()?.marks.firstResult).toBeUndefined();
  });

  it("a typed or away trace is never joined", () => {
    const { timeline } = make(1000);
    timeline.begin({ speechEndAt: 1000 });
    const calls = [{ outcome: "done", asked: true, endedAt: 2000 }];
    timeline.attachTrace({ at: iso(1500), spoken: false, calls });
    timeline.attachTrace({ at: iso(1500), spoken: true, away: true, calls });
    expect(timeline.latest()?.marks.firstResult).toBeUndefined();
    expect(timeline.latest()?.waitedOnHim).toBeUndefined();
  });
});
