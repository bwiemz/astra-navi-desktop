import { describe, expect, it } from "vitest";
import {
  AttentionArbiter,
  deriveAttentionState,
  type AttentionItem,
  type AttentionSignals,
  type BuildLineage,
} from "../src/core/attention.ts";

describe("Cross-Device Attention & Interruption Arbiter (Tier 10 §6.2)", () => {
  it("derives all five attention states cleanly from system and presence signals", () => {
    expect(
      deriveAttentionState({
        gameActive: true,
        voiceActive: true,
        screenLocked: false,
        idleSeconds: 0,
        phoneOnLan: true,
      }),
    ).toBe("gaming");

    expect(
      deriveAttentionState({
        gameActive: false,
        voiceActive: false,
        screenLocked: true,
        idleSeconds: 10,
        phoneOnLan: true,
      }),
    ).toBe("away_from_desk");

    expect(
      deriveAttentionState({
        gameActive: false,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 300,
        phoneOnLan: false,
      }),
    ).toBe("away_from_desk");

    expect(
      deriveAttentionState({
        gameActive: false,
        voiceActive: true,
        screenLocked: false,
        idleSeconds: 0,
        phoneOnLan: false,
      }),
    ).toBe("conversational");

    expect(
      deriveAttentionState({
        gameActive: false,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 5,
        phoneOnLan: true,
        activeApp: "code",
      }),
    ).toBe("deep_focus");

    expect(
      deriveAttentionState({
        gameActive: false,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 5,
        phoneOnLan: true,
        activeApp: "firefox",
      }),
    ).toBe("idle_at_desk");
  });

  it("queues digestible/timely events during gaming/focus with zero GPU wake and flushes post-session digest", () => {
    const arbiter = new AttentionArbiter({ now: () => new Date("2026-11-22T20:00:00.000Z") });
    const gamingSignals = {
      gameActive: true,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 0,
      phoneOnLan: true,
    };

    const timely = arbiter.route(
      { id: "1", kind: "order", urgency: "timely", text: "Backup archive completed." },
      gamingSignals,
    );
    expect(timely.state).toBe("gaming");
    expect(timely.action).toBe("queue_digest");
    expect(timely.wakeGpu).toBe(false);
    expect(arbiter.queuedCount).toBe(1);

    const critical = arbiter.route(
      { id: "2", kind: "alert", urgency: "critical", text: "UPS switched to battery!" },
      gamingSignals,
    );
    expect(critical.action).toBe("overlay_non_intrusive");
    expect(critical.wakeGpu).toBe(false);
    expect(critical.notifyMobile).toBe(true);
    expect(arbiter.queuedCount).toBe(1);

    const flushed = arbiter.flushDigest("While you played:");
    expect(flushed.count).toBe(1);
    expect(flushed.summary).toContain("While you played:");
    expect(flushed.summary).toContain("Backup archive completed.");
    expect(arbiter.queuedCount).toBe(0);
  });

  it("routes critical/timely alerts to mobile when away_from_desk and wakes desktop when idle_at_desk", () => {
    const arbiter = new AttentionArbiter();
    const away = {
      gameActive: false,
      voiceActive: false,
      screenLocked: true,
      idleSeconds: 600,
      phoneOnLan: false,
    };
    const mobile = arbiter.route(
      { id: "m1", kind: "mission", urgency: "timely", text: "Deploy awaits approval." },
      away,
    );
    expect(mobile.action).toBe("route_mobile");
    expect(mobile.notifyMobile).toBe(true);
    expect(mobile.wakeGpu).toBe(false);

    const desk = arbiter.route(
      { id: "d1", kind: "reminder", urgency: "digestible", text: "Water plants." },
      { gameActive: false, voiceActive: false, screenLocked: false, idleSeconds: 10, phoneOnLan: true },
    );
    expect(desk.state).toBe("idle_at_desk");
    expect(desk.action).toBe("deliver_desktop");
    expect(desk.wakeGpu).toBe(true);
  });
});

describe("Attention digest tells what remains true, not every event", () => {
  const GAMING: AttentionSignals = {
    gameActive: true,
    voiceActive: false,
    screenLocked: false,
    idleSeconds: 0,
    phoneOnLan: false,
  };
  const IDLE: AttentionSignals = {
    gameActive: false,
    voiceActive: false,
    screenLocked: false,
    idleSeconds: 0,
    phoneOnLan: false,
  };
  const WORKSPACE = "/tmp/astra-digest-test/orbit";
  const FAILED_PLAIN = "Orbit (npm) failed: app.ts:3 broken import";
  const PASSED_PLAIN = "Orbit (npm) succeeded.";

  function buildItem(
    id: string,
    outcome: BuildLineage["outcome"],
    sequence: number,
    lineage: Partial<BuildLineage> = {},
  ): AttentionItem {
    return {
      id,
      kind: "mission",
      category: "build_result",
      urgency: "timely",
      text: `Watched build ${outcome}.`,
      plain: outcome === "failed" ? FAILED_PLAIN : PASSED_PLAIN,
      buildLineage: {
        workspace: WORKSPACE,
        branch: "experimental",
        target: "orbit:test",
        run: "run-41",
        outcome,
        sequence,
        label: "Orbit",
        ...lineage,
      },
    };
  }

  function summaryLines(summary: string): string[] {
    return summary.split("\n").filter((line) => line.startsWith("- "));
  }

  it("folds the reviewer's four events (two IDs, each sent twice) into one final-state line", () => {
    for (const order of [
      ["f1", "f1", "s1", "s1"],
      ["f1", "s1", "f1", "s1"],
    ]) {
      const arbiter = new AttentionArbiter();
      for (const id of order) {
        const decision = arbiter.route(
          id === "f1" ? buildItem("f1", "failed", 1) : buildItem("s1", "passed", 2),
          GAMING,
        );
        expect(decision.action).toBe("queue_digest");
      }
      expect(arbiter.queuedCount).toBe(2);
      const flushed = arbiter.flushDigest("While you played:");
      expect(flushed.summary).toBe(
        "While you played: 1 queued update:\n- Orbit on experimental passed after a retry.",
      );
      // The history keeps each distinct event once, in the order it came.
      expect(flushed.count).toBe(2);
      expect(flushed.items.map((item) => item.id)).toEqual(["f1", "s1"]);
      expect(flushed.items.map((item) => item.buildLineage?.outcome)).toEqual(["failed", "passed"]);
    }
  });

  it("does not queue a second copy of an event ID, and keeps the first copy", () => {
    const arbiter = new AttentionArbiter();
    arbiter.route({ id: "n1", kind: "order", urgency: "timely", text: "Backup finished." }, GAMING);
    const repeat = arbiter.route(
      { id: "n1", kind: "order", urgency: "timely", text: "Backup finished (resent)." },
      GAMING,
    );
    expect(repeat.action).toBe("queue_digest");
    expect(repeat.queuedDigestSize).toBe(1);
    expect(arbiter.queuedCount).toBe(1);
    const flushed = arbiter.flushDigest();
    expect(flushed.count).toBe(1);
    expect(flushed.summary).toBe("1 queued update:\n- Backup finished.");
  });

  it("a late copy of the earlier failure does not reopen a build its retry fixed", () => {
    const arbiter = new AttentionArbiter();
    arbiter.route(buildItem("f1", "failed", 1), GAMING);
    arbiter.route(buildItem("s1", "passed", 2), GAMING);
    // Redelivered late under a new ID, but it is still the old result.
    arbiter.route(buildItem("f1-late", "failed", 1), GAMING);
    const flushed = arbiter.flushDigest();
    expect(summaryLines(flushed.summary)).toEqual([
      "- Orbit on experimental passed after a retry.",
    ]);
    expect(flushed.items.map((item) => item.id)).toEqual(["f1", "s1", "f1-late"]);
    expect(flushed.items.map((item) => item.stale === true)).toEqual([false, false, true]);
  });

  it("remembers the newest result across flushes, so a late failure after the digest is not news", () => {
    const arbiter = new AttentionArbiter();
    arbiter.route(buildItem("f1", "failed", 1), GAMING);
    arbiter.route(buildItem("s1", "passed", 2), GAMING);
    expect(summaryLines(arbiter.flushDigest().summary)).toEqual([
      "- Orbit on experimental passed after a retry.",
    ]);

    // The same failure again, and a different copy of it: both older than the pass.
    arbiter.route(buildItem("f1", "failed", 1), GAMING);
    arbiter.route(buildItem("f1-copy", "failed", 1), GAMING);
    const later = arbiter.flushDigest("While you played:");
    expect(later.summary).toBe("");
    expect(later.count).toBe(2);
    expect(later.items.every((item) => item.stale === true)).toBe(true);
  });

  it("a genuinely newer failure after a pass reopens the build", () => {
    const arbiter = new AttentionArbiter();
    arbiter.route(buildItem("s1", "passed", 1), GAMING);
    arbiter.route(buildItem("f2", "failed", 2), GAMING);
    expect(summaryLines(arbiter.flushDigest().summary)).toEqual([
      `- Orbit on experimental failed after passing. Latest: ${FAILED_PLAIN}`,
    ]);

    // And across a flush: the newer failure is told on its own, not dropped as stale.
    const across = new AttentionArbiter();
    across.route(buildItem("s1", "passed", 1), GAMING);
    across.flushDigest();
    across.route(buildItem("f2", "failed", 2), GAMING);
    const flushed = across.flushDigest();
    expect(summaryLines(flushed.summary)).toEqual([`- ${FAILED_PLAIN}`]);
    expect(flushed.items[0]?.stale).toBeUndefined();
  });

  it("counts repeated failures and retries in the final-state line", () => {
    const failing = new AttentionArbiter();
    failing.route(buildItem("f1", "failed", 1), GAMING);
    failing.route(buildItem("f2", "failed", 2), GAMING);
    expect(summaryLines(failing.flushDigest().summary)).toEqual([
      `- Orbit on experimental failed 2 times. Latest: ${FAILED_PLAIN}`,
    ]);

    const fixed = new AttentionArbiter();
    fixed.route(buildItem("f1", "failed", 1), GAMING);
    fixed.route(buildItem("f2", "failed", 2), GAMING);
    fixed.route(buildItem("s3", "passed", 3), GAMING);
    expect(summaryLines(fixed.flushDigest().summary)).toEqual([
      "- Orbit on experimental passed after 2 retries.",
    ]);
  });

  it("an equal sequence with another outcome is not stale: the later arrival is the current state", () => {
    const arbiter = new AttentionArbiter();
    arbiter.route(buildItem("f1", "failed", 5), GAMING);
    arbiter.route(buildItem("s1", "passed", 5), GAMING);
    const flushed = arbiter.flushDigest();
    expect(summaryLines(flushed.summary)).toEqual([
      "- Orbit on experimental passed after a retry.",
    ]);
    expect(flushed.items.some((item) => item.stale === true)).toBe(false);
  });

  it("the same result resent under new IDs (as Initiative numbers them) is told once", () => {
    const arbiter = new AttentionArbiter();
    arbiter.route(buildItem("k-1", "failed", 1), GAMING);
    arbiter.route(buildItem("k-2", "failed", 1), GAMING);
    arbiter.route(buildItem("k-3", "passed", 2), GAMING);
    arbiter.route(buildItem("k-4", "passed", 2), GAMING);
    const flushed = arbiter.flushDigest();
    expect(summaryLines(flushed.summary)).toEqual([
      "- Orbit on experimental passed after a retry.",
    ]);
    expect(flushed.items.map((item) => item.stale === true)).toEqual([false, true, false, true]);
  });

  it("never tells a stale result directly, even when she is free to speak", () => {
    const arbiter = new AttentionArbiter();
    expect(arbiter.route(buildItem("s5", "passed", 5), IDLE).action).toBe("deliver_desktop");
    const late = arbiter.route(buildItem("f3", "failed", 3), IDLE);
    expect(late).toMatchObject({
      action: "queue_digest",
      wakeGpu: false,
      notifyMobile: false,
      suppressedReason: "stale_result",
    });
    // Not as an overlay or on the phone either.
    const lateCritical = arbiter.route(
      { ...buildItem("f4", "failed", 4), urgency: "critical" },
      { ...GAMING, phoneOnLan: true },
    );
    expect(lateCritical.action).toBe("queue_digest");
    expect(lateCritical.notifyMobile).toBe(false);
    const away = arbiter.route(buildItem("f2", "failed", 2), {
      ...IDLE,
      screenLocked: true,
      phoneOnLan: true,
    });
    expect(away.action).toBe("queue_digest");
    const flushed = arbiter.flushDigest();
    expect(flushed.summary).toBe("");
    expect(flushed.items.map((item) => item.id)).toEqual(["f3", "f4", "f2"]);
    expect(flushed.items.every((item) => item.stale === true)).toBe(true);
  });

  it("keeps a failure on one branch apart from a pass on another", () => {
    const arbiter = new AttentionArbiter();
    arbiter.route(buildItem("f1", "failed", 1, { branch: "main" }), GAMING);
    arbiter.route(buildItem("s1", "passed", 2, { branch: "experimental" }), GAMING);
    expect(summaryLines(arbiter.flushDigest().summary)).toEqual([
      `- ${FAILED_PLAIN}`,
      `- ${PASSED_PLAIN}`,
    ]);
  });

  it("keeps the same project name in two workspaces apart, and says which is which", () => {
    const arbiter = new AttentionArbiter();
    const a = { workspace: "/tmp/astra-digest-test/a/orbit" };
    const b = { workspace: "/tmp/astra-digest-test/b/orbit" };
    arbiter.route(buildItem("a-f1", "failed", 1, a), GAMING);
    arbiter.route(buildItem("b-f1", "failed", 1, b), GAMING);
    arbiter.route(buildItem("a-s1", "passed", 2, a), GAMING);
    arbiter.route(buildItem("b-f2", "failed", 2, b), GAMING);
    expect(summaryLines(arbiter.flushDigest().summary)).toEqual([
      "- Orbit (/tmp/astra-digest-test/a/orbit) on experimental passed after a retry.",
      `- Orbit (/tmp/astra-digest-test/b/orbit) on experimental failed 2 times. Latest: ${FAILED_PLAIN}`,
    ]);
  });

  it("keeps different runs and different targets apart", () => {
    const arbiter = new AttentionArbiter();
    arbiter.route(buildItem("f1", "failed", 1, { run: "run-41" }), GAMING);
    arbiter.route(buildItem("s1", "passed", 2, { run: "run-42" }), GAMING);
    arbiter.route(buildItem("f3", "failed", 3, { target: "orbit:lint" }), GAMING);
    expect(summaryLines(arbiter.flushDigest().summary)).toEqual([
      `- ${FAILED_PLAIN}`,
      `- ${PASSED_PLAIN}`,
      `- ${FAILED_PLAIN}`,
    ]);
  });

  it("never merges events without a complete lineage, even with the same project name", () => {
    const arbiter = new AttentionArbiter();
    const noLineage = (id: string, plain: string): AttentionItem => ({
      id,
      kind: "mission",
      category: "build_result",
      urgency: "timely",
      text: plain,
      plain,
    });
    arbiter.route(noLineage("f1", FAILED_PLAIN), GAMING);
    arbiter.route(noLineage("s1", PASSED_PLAIN), GAMING);
    // A lineage with a field left empty, or an unusable sequence, is no lineage at all.
    arbiter.route(buildItem("f2", "failed", 1, { branch: "  " }), GAMING);
    arbiter.route(buildItem("s2", "passed", 2, { branch: "  " }), GAMING);
    arbiter.route(buildItem("f3", "failed", Number.NaN, { run: "run-50" }), GAMING);
    arbiter.route(buildItem("s3", "passed", Number.NaN, { run: "run-50" }), GAMING);
    const flushed = arbiter.flushDigest();
    expect(summaryLines(flushed.summary)).toEqual([
      `- ${FAILED_PLAIN}`,
      `- ${PASSED_PLAIN}`,
      `- ${FAILED_PLAIN}`,
      `- ${PASSED_PLAIN}`,
      `- ${FAILED_PLAIN}`,
      `- ${PASSED_PLAIN}`,
    ]);
    expect(flushed.count).toBe(6);
  });

  it("leaves out a queued result that a newer one, already told directly, has overtaken", () => {
    const arbiter = new AttentionArbiter();
    arbiter.route(buildItem("f1", "failed", 1), GAMING);
    // Out of the game: the pass is told at once, not queued.
    const told = arbiter.route(buildItem("s1", "passed", 2), IDLE);
    expect(told.action).toBe("deliver_desktop");
    const flushed = arbiter.flushDigest();
    expect(flushed.summary).toBe("");
    expect(flushed.items.map((item) => item.id)).toEqual(["f1"]);
  });

  it("leaves other digest items exactly as before, in order, beside a reconciled build", () => {
    const arbiter = new AttentionArbiter();
    arbiter.route({ id: "o1", kind: "order", urgency: "timely", text: "Backup finished." }, GAMING);
    arbiter.route(buildItem("f1", "failed", 1), GAMING);
    arbiter.route(
      {
        id: "o2",
        kind: "briefing",
        urgency: "digestible",
        text: "Calendar text for her.",
        plain: "Standup moved to 10:30.",
      },
      GAMING,
    );
    arbiter.route(buildItem("s1", "passed", 2), GAMING);
    arbiter.route({ id: "o3", kind: "order", urgency: "timely", text: "Backup finished." }, GAMING);
    const flushed = arbiter.flushDigest("While you played:");
    expect(flushed.summary).toBe(
      [
        "While you played: 4 queued updates:",
        "- Backup finished.",
        "- Orbit on experimental passed after a retry.",
        "- Standup moved to 10:30.",
        "- Backup finished.",
      ].join("\n"),
    );
    expect(flushed.count).toBe(5);
    expect(flushed.items.map((item) => item.id)).toEqual(["o1", "f1", "o2", "s1", "o3"]);
    expect(flushed.items[0]).toEqual({
      id: "o1",
      kind: "order",
      urgency: "timely",
      text: "Backup finished.",
      plain: "Backup finished.",
      queuedAt: flushed.items[0]?.queuedAt,
    });
  });
});

describe("Attention arbiter learns of results told directly and announces observations", () => {
  const IDLE: AttentionSignals = {
    gameActive: false,
    voiceActive: false,
    screenLocked: false,
    idleSeconds: 0,
    phoneOnLan: false,
  };
  const lineage = (outcome: BuildLineage["outcome"], sequence: number): BuildLineage => ({
    workspace: "/tmp/astra-digest-test/orbit",
    branch: "main",
    target: "orbit:build",
    run: "run-1",
    outcome,
    sequence,
    label: "Orbit",
  });
  const queued = (id: string, text: string, buildLineage: BuildLineage): AttentionItem => ({
    id,
    kind: "mission",
    urgency: "timely",
    text,
    plain: text,
    buildLineage,
  });

  it("a result told directly makes an older queued one no longer news", () => {
    const arbiter = new AttentionArbiter();
    arbiter.holdInDigest(queued("a", "Orbit: broken import.", lineage("failed", 1)));
    arbiter.noteBuildResult(lineage("passed", 2), "b");
    expect(arbiter.flushDigest().summary).not.toContain("broken import");
  });

  it("a queued line about the newest result stays news", () => {
    const arbiter = new AttentionArbiter();
    arbiter.noteBuildResult(lineage("failed", 1), "a");
    arbiter.holdInDigest(queued("a", "Orbit: fixed by a later run.", lineage("failed", 1)));
    expect(arbiter.flushDigest().summary).toContain("fixed by a later run");
  });

  it("tells observers each observed state", () => {
    const arbiter = new AttentionArbiter();
    const told: string[] = [];
    const gone: string[] = [];
    arbiter.onObserved((state) => told.push(state));
    arbiter.onObserved((state) => gone.push(state))();
    arbiter.observeSignals(IDLE);
    arbiter.observeSignals({ ...IDLE, gameActive: true });
    expect(told).toEqual(["idle_at_desk", "gaming"]);
    expect(gone).toEqual([]);
  });

  it("a throwing observer doesn't stop the others", () => {
    const arbiter = new AttentionArbiter();
    const told: string[] = [];
    arbiter.onObserved(() => {
      throw new Error("boom");
    });
    arbiter.onObserved((state) => told.push(state));
    expect(() => arbiter.observeSignals(IDLE)).not.toThrow();
    expect(told).toEqual(["idle_at_desk"]);
  });
});
