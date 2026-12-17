import { describe, expect, it } from "vitest";
import type { StoryDraft } from "../src/core/storiesStore.ts";
import { MAX_STORY_OFFERS, STORY_OFFER_TTL_MS, StoryOffers } from "../src/core/storyOffers.ts";

const T0 = Date.parse("2026-12-15T12:00:00.000Z");
const HOUR = 3_600_000;

function draft(goal = "the Orbit OrbitEditor build"): StoryDraft {
  return {
    goal,
    items: [{ code: "C2065", file: "Source/Orbit/Foo.cpp", line: 12, text: "'Bar': undeclared" }],
    redForMs: 20 * 60_000,
    failedRuns: 2,
    steps: [
      { at: "2026-12-15T11:40:00.000Z", outcome: "failed", branch: "main" },
      { at: "2026-12-15T12:00:00.000Z", outcome: "passed", branch: "main" },
    ],
    evidence: {
      project: "Orbit",
      target: "OrbitEditor",
      branch: "main",
      run: "a1b2c3d4e5f6",
      passedAt: "2026-12-15T12:00:00.000Z",
    },
    match: {
      root: "/w/Orbit",
      target: "OrbitEditor",
      signatures: ["C2065|foo.cpp|undeclared bar"],
    },
  };
}

describe("StoryOffers", () => {
  it("drafts expire after 24 hours", () => {
    expect(STORY_OFFER_TTL_MS).toBe(24 * HOUR);
    const clock = { now: T0 };
    const offers = new StoryOffers({ now: () => clock.now });
    const offerId = offers.create(draft());

    clock.now = T0 + 24 * HOUR - 1;
    expect(offers.get(offerId)).toStrictEqual(draft());

    clock.now = T0 + 24 * HOUR;
    expect(offers.get(offerId)).toBeNull();
    expect(offers.take(offerId)).toBeNull();

    // A shorter life when asked for one.
    const brief = new StoryOffers({ now: () => clock.now, ttlMs: 1_000 });
    const short = brief.create(draft());
    clock.now += 999;
    expect(brief.get(short)).not.toBeNull();
    clock.now += 1;
    expect(brief.take(short)).toBeNull();
  });

  it("keeps at most 20, oldest dropped", () => {
    expect(MAX_STORY_OFFERS).toBe(20);
    const clock = { now: T0 };
    const offers = new StoryOffers({ now: () => clock.now });
    const ids: string[] = [];
    for (let n = 0; n < 21; n += 1) {
      clock.now += 1_000;
      ids.push(offers.create(draft(`goal ${n}`)));
    }
    expect(new Set(ids).size).toBe(21);
    expect(offers.get(ids[0] ?? "")).toBeNull();
    for (let n = 1; n < 21; n += 1) expect(offers.get(ids[n] ?? "")?.goal).toBe(`goal ${n}`);

    // `max` sets the cap; the oldest goes first.
    const few = new StoryOffers({ now: () => clock.now, max: 2 });
    const [a, b, c] = [few.create(draft("a")), few.create(draft("b")), few.create(draft("c"))];
    expect([few.get(a), few.get(b)?.goal, few.get(c)?.goal]).toEqual([null, "b", "c"]);
  });

  it("take removes it", () => {
    const offers = new StoryOffers({ now: () => T0 });
    const kept = offers.create(draft("kept"));
    const taken = offers.create(draft("taken"));

    expect(offers.take(taken)).toStrictEqual(draft("taken"));
    expect(offers.take(taken)).toBeNull();
    expect(offers.get(taken)).toBeNull();
    expect(offers.get(kept)?.goal).toBe("kept");
    expect(offers.get("no-such-offer")).toBeNull();
    expect(offers.take("no-such-offer")).toBeNull();
  });

  it("holds its own copy: what it was given or gave out can't change it", () => {
    const offers = new StoryOffers({ now: () => T0 });
    const given = draft();
    const offerId = offers.create(given);
    given.goal = "changed after the offer";
    given.match.signatures.push("another");

    const out = offers.get(offerId);
    expect(out).toStrictEqual(draft());
    if (out) out.items.length = 0;
    expect(offers.take(offerId)).toStrictEqual(draft());
  });
});
