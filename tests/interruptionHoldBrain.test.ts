/**
 * The hold in the brain (phase 8B-1): when he talks over her, her work pauses until his words
 * are known. A call already running finishes and no new tool call starts until the hold settles;
 * the hold carries into a correction that can start a call, never past its answer, and a stop
 * during it ends the reply at once, even when telling the window throws. Also what
 * `holdForWords` answers, and how each hold ends up in the trace.
 */
import { getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Brain } from "../src/core/brain.ts";
import {
  createInterruptionHold,
  HOLD_CAP_MS,
  type InterruptionHold,
} from "../src/core/interruptionHold.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { BUDGET_DECLINE_RESULT, DEFAULT_TURN_BUDGETS } from "../src/core/turnBudget.ts";
import type { BrainEvent, HoldEnd, HoldForWordsResult } from "../src/shared/ipc.ts";
import { fakeHoldTimers } from "./helpers/fakeHoldTimers.ts";
import { expectNoThrownErrors, scriptedBrain, type Prompted } from "./helpers/scriptedBrain.ts";

afterEach(() => expectNoThrownErrors());

const SUM = { expression: "2 + 2" };
const TEA = { kind: "profile", text: "Captain likes tea." };
const HELD: BrainEvent = { type: "hold", state: "held" };
const settled = (how: HoldEnd): BrainEvent => ({ type: "hold", state: "settled", how });

function tool(prompt: Prompted, name: string): (input: unknown) => Promise<string> {
  const found = prompt.functions[name];
  if (!found) throw new Error(`no ${name} tool`);
  return (input) => found.handler(input);
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Lets every pending microtask run: a call that was not held would have begun by then. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

const holdEvents = (events: readonly BrainEvent[]): BrainEvent[] =>
  events.filter((event) => event.type === "hold");

describe("the hold in the brain", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-hold-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  it("a running call finishes during the hold, its result is kept, and no new call starts before the settle", async () => {
    const timers = fakeHoldTimers();
    const { brain, script, events, traces, memory, activeTasks } = await scriptedBrain(dir, {
      holdTimers: timers,
    });
    const reachedB = deferred();
    let held: HoldForWordsResult | null = null;
    let first = "";
    script.reply = async (prompt) => {
      // A has passed its wait when he cuts in: it is running.
      const a = tool(prompt, TOOLS.calculate)(SUM);
      held = brain.holdForWords();
      first = await a;
      // A hold is a pause, not a decline: remember, which no budget declines, waits too.
      const b = tool(prompt, TOOLS.remember)(TEA);
      reachedB.resolve();
      await b;
      prompt.say("[[happy]] Four, and noted, Captain.");
    };
    brain.send("Add two and two, and remember I like tea.", { spoken: true });
    await reachedB.promise;
    const begunBeforeB = activeTasks.length;
    await flush();
    expect(held).toBe("held");
    expect(first).not.toBe("");
    expect(activeTasks).toHaveLength(begunBeforeB);
    expect(memory.all()).toHaveLength(0);
    expect(brain.isHeldForWords()).toBe(true);
    const heldAt = events.findIndex((event) => event.type === "hold");
    expect(heldAt).toBeGreaterThan(-1);
    expect(
      events
        .slice(heldAt)
        .filter(
          (event) =>
            (event.type === "status" && event.state === "idle") ||
            event.type === "reply-start" ||
            event.type === "reply-end",
        ),
    ).toEqual([]);

    expect(brain.releaseHold("no-words")).toBe(true);
    await brain.whenIdle();
    expect(memory.all()).toHaveLength(1);
    expect(holdEvents(events)).toEqual([HELD, settled("no-words")]);
    expect(traces[0]?.calls.map((call) => call.tool)).toEqual([TOOLS.calculate, TOOLS.remember]);
    expect(traces[0]?.calls[0]).toMatchObject({ outcome: "done", result: first });
    await brain.dispose();
  });

  it("the button, phone /stop or the fast stop during the hold aborts at once, with no wait left pending", async () => {
    const stops: [string, (brain: Brain) => void][] = [
      ["interrupt", (brain) => brain.interrupt()],
      // The task id of a plain send.
      ["cancelTask", (brain) => brain.cancelTask("default")],
    ];
    for (const [name, stop] of stops) {
      const timers = fakeHoldTimers();
      const { brain, script, events, memory, activeTasks } = await scriptedBrain(
        await mkdtemp(join(dir, `${name}-`)),
        { holdTimers: timers },
      );
      const waiting = deferred();
      let held: HoldForWordsResult | null = null;
      let awaitSettled = false;
      script.reply = async (prompt) => {
        held = brain.holdForWords();
        const b = tool(prompt, TOOLS.remember)(TEA);
        waiting.resolve();
        try {
          await b;
        } finally {
          awaitSettled = true;
        }
      };
      brain.send("Remember I like tea.", { spoken: true });
      await waiting.promise;
      const begunBeforeStop = activeTasks.length;
      await flush();
      expect(held, name).toBe("held");
      stop(brain);
      expect(holdEvents(events), name).toEqual([HELD, settled("aborted")]);
      await brain.whenIdle();
      expect(awaitSettled, name).toBe(true);
      expect(activeTasks, name).toHaveLength(begunBeforeStop);
      expect(memory.all(), name).toHaveLength(0);
      expect(timers.active(), name).toBe(0);
      expect(brain.isHeldForWords(), name).toBe(false);
      await brain.dispose();
    }
  });

  it("the model ends the answer while held: the hold settles turn-ended", async () => {
    const timers = fakeHoldTimers();
    const { brain, script, events, traces } = await scriptedBrain(dir, { holdTimers: timers });
    let held: HoldForWordsResult | null = null;
    script.reply = (prompt) => {
      held = brain.holdForWords();
      prompt.say("[[happy]] Hello, Captain.");
    };
    brain.send("Hello there.", { spoken: true });
    await brain.whenIdle();
    expect(held).toBe("held");
    expect(holdEvents(events)).toEqual([HELD, settled("turn-ended")]);
    expect(traces[0]?.holds?.[0]?.endedBy).toBe("turn-ended");
    expect(timers.active()).toBe(0);
    expect(brain.isHeldForWords()).toBe(false);
    await brain.dispose();
  });

  it("a second barge-in while held makes no second hold", async () => {
    const { brain, script, events } = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    const results: HoldForWordsResult[] = [];
    script.reply = (prompt) => {
      results.push(brain.holdForWords(), brain.holdForWords());
      prompt.say("[[happy]] Hello, Captain.");
    };
    brain.send("Hello there.", { spoken: true });
    await brain.whenIdle();
    expect(results).toEqual(["held", "held"]);
    expect(events.filter((event) => event.type === "hold" && event.state === "held")).toHaveLength(
      1,
    );
    await brain.dispose();
  });

  it("the hold carries into a queued correction segment, and no tool call starts there before the settle", async () => {
    const { brain, script, prompts, events, memory, activeTasks } = await scriptedBrain(dir, {
      budgets: false,
      holdTimers: fakeHoldTimers(),
    });
    const reachedB = deferred();
    let held: HoldForWordsResult | null = null;
    script.reply = async (prompt, turn) => {
      if (turn === 1) {
        // She says it is under way without calling the tool: a correction that offers tools.
        held = brain.holdForWords();
        prompt.say("[[happy]] Remembering that now, Captain!");
        return;
      }
      const b = tool(
        prompt,
        TOOLS.remember,
      )({ kind: "profile", text: "Captain's sister is Dana." });
      reachedB.resolve();
      await b;
      prompt.say("[[happy]] Now it is saved, Captain.");
    };
    brain.send("Remember that my sister is called Dana.");
    await reachedB.promise;
    const begunBeforeB = activeTasks.length;
    await flush();
    expect(held).toBe("held");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain("you did not call the tool for it");
    expect(activeTasks).toHaveLength(begunBeforeB);
    expect(memory.all()).toHaveLength(0);
    expect(brain.isHeldForWords()).toBe(true);
    expect(holdEvents(events)).toEqual([HELD]);

    expect(brain.releaseHold("no-words")).toBe(true);
    await brain.whenIdle();
    expect(memory.all()).toHaveLength(1);
    expect(holdEvents(events)).toEqual([HELD, settled("no-words")]);
    await brain.dispose();
  });

  it("the hold does not carry into a segment that cannot start a tool call: it settles turn-ended", async () => {
    const { brain, script, prompts, events } = await scriptedBrain(dir, {
      holdTimers: fakeHoldTimers(),
    });
    let held: HoldForWordsResult | null = null;
    let settledBeforeRetry: BrainEvent[] = [];
    script.reply = async (prompt, turn) => {
      if (turn === 1) {
        // A tool ran, then nothing was said: the retry that follows offers no tools.
        await tool(prompt, TOOLS.calculate)(SUM);
        held = brain.holdForWords();
        return;
      }
      settledBeforeRetry = holdEvents(events);
      prompt.say("[[happy]] Four, Captain.");
    };
    brain.send("Add two and two.", { spoken: true });
    await brain.whenIdle();
    expect(held).toBe("held");
    expect(prompts).toHaveLength(2);
    expect(Object.keys(prompts[1]?.functions ?? { missing: true })).toHaveLength(0);
    expect(settledBeforeRetry).toEqual([HELD, settled("turn-ended")]);
    expect(holdEvents(events)).toEqual([HELD, settled("turn-ended")]);
    await brain.dispose();
  });

  it("the budget does not run while held", async () => {
    const { brain, script, clock, hosts } = await scriptedBrain(dir, {
      holdTimers: fakeHoldTimers(),
    });
    let held: HoldForWordsResult | null = null;
    let released = false;
    const results: string[] = [];
    script.reply = async (prompt) => {
      const sum = tool(prompt, TOOLS.calculate);
      // The first call starts the budget's clock.
      results.push(await sum(SUM));
      held = brain.holdForWords();
      clock.t += 60_000;
      released = brain.releaseHold("no-words");
      results.push(await sum(SUM));
      prompt.say("[[happy]] Four, Captain.");
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(held).toBe("held");
    expect(released).toBe(true);
    expect(60_000).toBeGreaterThan(DEFAULT_TURN_BUDGETS.spoken);
    expect(results).toHaveLength(2);
    expect(results[1]).not.toBe(BUDGET_DECLINE_RESULT);
    const budget = hosts.at(-1)?.turnBudget?.();
    expect(budget?.isStopped()).toBe(false);
    expect(budget?.usedMs()).toBeLessThan(DEFAULT_TURN_BUDGETS.spoken);
    await brain.dispose();
  });

  describe("holdForWords results", () => {
    it("an announced event turn is interrupted, not held", async () => {
      const { brain, script, events } = await scriptedBrain(dir, {
        holdTimers: fakeHoldTimers(),
      });
      let result: HoldForWordsResult | null = null;
      let abortedAfter = false;
      script.reply = (prompt, turn) => {
        if (turn === 1) {
          result = brain.holdForWords();
          abortedAfter = prompt.signal.aborted;
          return;
        }
        // Cut off before she said anything, the event is told again once.
        prompt.say("[[neutral]] A reminder came due, Captain.");
      };
      brain.announce("A reminder came due.");
      await brain.whenIdle();
      expect(result).toBe("interrupted");
      expect(abortedAfter).toBe(true);
      expect(holdEvents(events)).toEqual([]);
      await brain.dispose();
    });

    it("no active turn gives none", async () => {
      const { brain, events } = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
      expect(brain.holdForWords()).toBe("none");
      expect(brain.isHeldForWords()).toBe(false);
      expect(holdEvents(events)).toEqual([]);
      await brain.dispose();
    });

    it("a running queue job gives none, and is neither stopped nor held when he speaks", async () => {
      // A job queued with no id of its own runs as a bare "queue".
      for (const taskId of ["queue:job-1", "queue"]) {
        const { brain, script, prompts, events } = await scriptedBrain(
          await mkdtemp(join(dir, "job-")),
          { holdTimers: fakeHoldTimers() },
        );
        const results: HoldForWordsResult[] = [];
        let abortedAfter = true;
        let next = "";
        script.reply = async (prompt, turn) => {
          if (turn !== 1) {
            prompt.say("[[happy]] You're welcome, Captain.");
            return;
          }
          results.push(brain.holdForWords());
          brain.send("thanks");
          results.push(brain.holdForWords());
          abortedAfter = prompt.signal.aborted;
          next = await tool(prompt, TOOLS.calculate)(SUM);
          prompt.say("Four.");
        };
        brain.send("Add two and two.", { taskId });
        await brain.whenIdle();
        expect(results, taskId).toEqual(["none", "none"]);
        expect(abortedAfter, taskId).toBe(false);
        expect(next, taskId).not.toBe("");
        expect(next, taskId).not.toMatch(/^Not done/);
        expect(prompts, taskId).toHaveLength(2);
        expect(holdEvents(events), taskId).toEqual([]);
        await brain.dispose();
      }
    });
  });

  it("the trace records how each hold ended", async () => {
    const timers = fakeHoldTimers();
    const { brain, script, traces } = await scriptedBrain(dir, { holdTimers: timers });
    script.reply = (prompt, turn) => {
      if (turn === 2) {
        brain.holdForWords();
        timers.advance(1_000);
        brain.releaseHold("no-words");
        brain.holdForWords();
      }
      prompt.say("[[happy]] Hello, Captain.");
    };
    brain.send("Hello there.", { spoken: true });
    await brain.whenIdle();
    brain.send("Hello again.", { spoken: true });
    await brain.whenIdle();
    expect(traces).toHaveLength(2);
    expect(traces[0]).not.toHaveProperty("holds");
    expect(traces[1]?.holds).toEqual([
      { endedBy: "no-words", ms: 1_000 },
      { endedBy: "turn-ended", ms: 0 },
    ]);
    await brain.dispose();
  });

  it("ToolHost.waitWhileHeld resolves on settle and on abort", async () => {
    const { brain, script, hosts } = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    const reached = deferred();
    const gate = deferred();
    script.reply = async (prompt) => {
      reached.resolve();
      await gate.promise;
      prompt.say("[[happy]] Hello, Captain.");
    };
    brain.send("Hello there.");
    await reached.promise;
    const host = hosts.at(-1);

    expect(brain.holdForWords()).toBe("held");
    let resolved = false;
    const onSettle = host?.waitWhileHeld?.(undefined).then(() => {
      resolved = true;
    });
    expect(onSettle).toBeDefined();
    await flush();
    expect(resolved).toBe(false);
    brain.releaseHold("no-words");
    await onSettle;
    expect(resolved).toBe(true);

    expect(brain.holdForWords()).toBe("held");
    const stop = new AbortController();
    const onAbort = host?.waitWhileHeld?.(stop.signal);
    expect(onAbort).toBeDefined();
    stop.abort();
    await onAbort;
    // It let the waiter go; the hold itself is still there.
    expect(brain.isHeldForWords()).toBe(true);

    brain.releaseHold("no-words");
    gate.resolve();
    await brain.whenIdle();
    await brain.dispose();
  });

  it("dispose or a new conversation while held settles the hold and leaves no timers", async () => {
    const ends: [string, (brain: Brain) => Promise<void>][] = [
      ["dispose", (brain) => brain.dispose()],
      ["newConversation", (brain) => brain.newConversation({ keepLoaded: true })],
    ];
    for (const [name, end] of ends) {
      const timers = fakeHoldTimers();
      const { brain, script, events } = await scriptedBrain(await mkdtemp(join(dir, `${name}-`)), {
        holdTimers: timers,
      });
      const waiting = deferred();
      let held: HoldForWordsResult | null = null;
      script.reply = async (prompt) => {
        held = brain.holdForWords();
        const b = tool(prompt, TOOLS.remember)(TEA);
        waiting.resolve();
        await b;
      };
      brain.send("Remember I like tea.", { spoken: true });
      await waiting.promise;
      expect(held, name).toBe("held");
      await end(brain);
      expect(holdEvents(events), name).toEqual([HELD, settled("aborted")]);
      expect(timers.active(), name).toBe(0);
      expect(brain.isHeldForWords(), name).toBe(false);
      if (name !== "dispose") await brain.dispose();
    }
  });

  it("a limit release while a call is running lets the next call start", async () => {
    const timers = fakeHoldTimers();
    const { brain, script, events, memory } = await scriptedBrain(dir, { holdTimers: timers });
    let held: HoldForWordsResult | null = null;
    let first = "";
    script.reply = async (prompt) => {
      const a = tool(prompt, TOOLS.calculate)(SUM);
      held = brain.holdForWords();
      brain.holdListenerState("idle");
      timers.advance(3_000);
      first = await a;
      // No release from him: the limit settled the hold, so this starts.
      await tool(prompt, TOOLS.remember)(TEA);
      prompt.say("[[happy]] Four, and noted, Captain.");
    };
    brain.send("Add two and two, and remember I like tea.", { spoken: true });
    await brain.whenIdle();
    expect(held).toBe("held");
    expect(first).not.toBe("");
    expect(holdEvents(events)).toEqual([HELD, settled("limit")]);
    expect(memory.all()).toHaveLength(1);
    await brain.dispose();
  });

  it("the link's abort listener is removed on every settle", async () => {
    // The daemon passes its long-lived connection signal: a listener left behind would leak
    // one per hold.
    const cases: {
      how: HoldEnd;
      settle(brain: Brain, timers: ReturnType<typeof fakeHoldTimers>, link: AbortController): void;
    }[] = [
      { how: "no-words", settle: (brain) => void brain.releaseHold("no-words") },
      {
        how: "edit",
        // His words settle it as an edit once they are sent (a later step wires that up).
        settle: (brain) =>
          void (brain as unknown as { wordsHold: InterruptionHold | null }).wordsHold?.settle(
            "edit",
          ),
      },
      { how: "aborted", settle: (brain) => brain.interrupt() },
      // The gate opens below, and she ends the answer while held.
      { how: "turn-ended", settle: () => undefined },
      { how: "cap", settle: (_brain, timers) => timers.advance(HOLD_CAP_MS) },
      { how: "link-closed", settle: (_brain, _timers, link) => link.abort() },
    ];
    for (const { how, settle } of cases) {
      const timers = fakeHoldTimers();
      const { brain, script, events } = await scriptedBrain(await mkdtemp(join(dir, `${how}-`)), {
        holdTimers: timers,
      });
      const reached = deferred();
      const gate = deferred();
      script.reply = async (prompt) => {
        reached.resolve();
        await Promise.race([gate.promise, whenAborted(prompt.signal)]);
        if (!prompt.signal.aborted) prompt.say("[[happy]] Hello, Captain.");
      };
      brain.send("Hello there.");
      await reached.promise;
      const link = new AbortController();
      expect(brain.holdForWords(link.signal), how).toBe("held");
      expect(getEventListeners(link.signal, "abort"), how).toHaveLength(1);
      settle(brain, timers, link);
      gate.resolve();
      await brain.whenIdle();
      expect(holdEvents(events), how).toEqual([HELD, settled(how)]);
      expect(getEventListeners(link.signal, "abort"), how).toHaveLength(0);
      expect(timers.active(), how).toBe(0);
      await brain.dispose();
    }
  });

  it("holdForWords while a stopped turn is still tearing down returns none and makes no hold", async () => {
    const timers = fakeHoldTimers();
    const { brain, script, events } = await scriptedBrain(dir, { holdTimers: timers });
    let result: HoldForWordsResult | null = null;
    let heldAfter = true;
    script.reply = (prompt) => {
      // Stopped, but the reply is still unwinding: the turn is active and its signal aborted.
      brain.interrupt();
      expect(prompt.signal.aborted).toBe(true);
      result = brain.holdForWords();
      heldAfter = brain.isHeldForWords();
    };
    brain.send("Hello there.");
    await brain.whenIdle();
    expect(result).toBe("none");
    expect(heldAfter).toBe(false);
    expect(holdEvents(events)).toEqual([]);
    expect(timers.active()).toBe(0);
    await brain.dispose();
  });

  it("a link that is already closed settles the hold at once", async () => {
    const { brain, script, events } = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    let held: HoldForWordsResult | null = null;
    script.reply = (prompt) => {
      held = brain.holdForWords(AbortSignal.abort());
      prompt.say("[[happy]] Hello, Captain.");
    };
    brain.send("Hello there.");
    await brain.whenIdle();
    expect(held).toBe("held");
    expect(holdEvents(events)).toEqual([HELD, settled("link-closed")]);
    await brain.dispose();
  });

  describe("an emit that throws as the hold settles", () => {
    /** Her window is gone: telling it that a hold settled throws. */
    function throwOnSettled(event: BrainEvent): void {
      if (event.type === "hold" && event.state === "settled") {
        throw new Error("the window is gone");
      }
    }

    /** What the hold logs when its listener throws, kept out of the test output. */
    function quietErrors() {
      return vi.spyOn(console, "error").mockImplementation(() => undefined);
    }

    it("a stop during the hold still stops, and leaves no hold behind", async () => {
      const logged = quietErrors();
      try {
        const { brain, script, events } = await scriptedBrain(dir, {
          holdTimers: fakeHoldTimers(),
          onEmit: throwOnSettled,
        });
        const waiting = deferred();
        const results: HoldForWordsResult[] = [];
        let stopped = false;
        script.reply = async (prompt, turn) => {
          results.push(brain.holdForWords());
          if (turn === 1) {
            waiting.resolve();
            await whenAborted(prompt.signal);
            stopped = true;
            return;
          }
          prompt.say("[[happy]] Hello again, Captain.");
        };
        brain.send("Remember I like tea.", { spoken: true });
        await waiting.promise;

        expect(() => brain.interrupt()).not.toThrow();

        expect(brain.isHeldForWords()).toBe(false);
        await brain.whenIdle();
        expect(stopped).toBe(true);
        // The next barge-in makes a hold of its own.
        brain.send("Hello again.", { spoken: true });
        await brain.whenIdle();
        expect(results).toEqual(["held", "held"]);
        expect(holdEvents(events)).toEqual([HELD, settled("aborted"), HELD, settled("turn-ended")]);
        expect(logged).toHaveBeenCalledWith("[hold] settle listener failed:", expect.any(Error));
        await brain.dispose();
      } finally {
        logged.mockRestore();
      }
    });

    it("a hold whose held emit throws is already tied to the stop that ends it", async () => {
      const { brain, script, events } = await scriptedBrain(dir, {
        holdTimers: fakeHoldTimers(),
        onEmit: (event) => {
          if (event.type === "hold" && event.state === "held") {
            throw new Error("the window is gone");
          }
        },
      });
      const waiting = deferred();
      let threw = false;
      script.reply = async (prompt) => {
        try {
          brain.holdForWords();
        } catch {
          threw = true;
        }
        waiting.resolve();
        await whenAborted(prompt.signal);
      };
      brain.send("Tidy my downloads folder.", { spoken: true });
      await waiting.promise;
      expect(threw).toBe(true);

      brain.interrupt();

      expect(brain.isHeldForWords()).toBe(false);
      await brain.whenIdle();
      expect(holdEvents(events)).toEqual([HELD, settled("aborted")]);
      await brain.dispose();
    });

    it("a hold whose held emit throws still ends when its link had already closed", async () => {
      const { brain, script, events } = await scriptedBrain(dir, {
        holdTimers: fakeHoldTimers(),
        onEmit: (event) => {
          if (event.type === "hold" && event.state === "held") {
            throw new Error("the window is gone");
          }
        },
      });
      const waiting = deferred();
      let threw = false;
      let heldAfter: boolean | null = null;
      script.reply = async (prompt) => {
        try {
          brain.holdForWords(AbortSignal.abort());
        } catch {
          threw = true;
        }
        heldAfter = brain.isHeldForWords();
        waiting.resolve();
        prompt.say("[[happy]] Done, Captain.");
      };
      brain.send("Tidy my downloads folder.", { spoken: true });
      await waiting.promise;

      expect(threw).toBe(true);
      expect(heldAfter).toBe(false);
      await brain.whenIdle();
      expect(holdEvents(events)).toEqual([HELD, settled("link-closed")]);
      await brain.dispose();
    });

    it("an edit during the hold is still queued and answered", async () => {
      const logged = quietErrors();
      try {
        const { brain, script, prompts, events } = await scriptedBrain(dir, {
          holdTimers: fakeHoldTimers(),
          onEmit: throwOnSettled,
        });
        const waiting = deferred();
        script.reply = async (prompt, turn) => {
          if (turn === 1) {
            brain.holdForWords();
            waiting.resolve();
            await whenAborted(prompt.signal);
            return;
          }
          prompt.say("[[happy]] The other folder it is, Captain.");
        };
        brain.send("Tidy my downloads folder.", { spoken: true });
        await waiting.promise;

        expect(brain.send("no, the other folder", { spoken: true })).toBe(true);

        expect(brain.isHeldForWords()).toBe(false);
        await brain.whenIdle();
        expect(prompts).toHaveLength(2);
        expect(prompts[1]?.text).toContain("no, the other folder");
        expect(holdEvents(events)).toEqual([HELD, settled("edit")]);
        expect(logged).toHaveBeenCalledWith("[hold] settle listener failed:", expect.any(Error));
        await brain.dispose();
      } finally {
        logged.mockRestore();
      }
    });
  });

  it("a hold still open when a new message's turn starts is settled there, turn-ended", async () => {
    const timers = fakeHoldTimers();
    const { brain, script } = await scriptedBrain(dir, { holdTimers: timers });
    // Left open by an answer that is over: it holds nothing of the new message's.
    const stale = createInterruptionHold(timers);
    const ended: HoldEnd[] = [];
    stale.onSettled((end) => ended.push(end));
    (brain as unknown as { wordsHold: InterruptionHold | null }).wordsHold = stale;
    let atStart: { held: boolean; ended: HoldEnd[] } | null = null;
    script.reply = (prompt) => {
      atStart = { held: brain.isHeldForWords(), ended: [...ended] };
      prompt.say("[[neutral]] A reminder came due, Captain.");
    };

    brain.announce("A reminder came due.");
    await brain.whenIdle();

    expect(atStart).toEqual({ held: false, ended: ["turn-ended"] });
    expect(timers.active()).toBe(0);
    await brain.dispose();
  });

  it("a settled hold the brain still points at is let go when a new message's turn starts", async () => {
    const timers = fakeHoldTimers();
    const { brain, script, events } = await scriptedBrain(dir, { holdTimers: timers });
    const stale = createInterruptionHold(timers);
    let heldAtStart: boolean | null = null;
    let result: HoldForWordsResult | null = null;
    script.reply = (prompt, turn) => {
      if (turn === 1) {
        // A hold whose settle does not clear it here: this answer's end settles it.
        (brain as unknown as { wordsHold: InterruptionHold | null }).wordsHold = stale;
        prompt.say("[[happy]] Hello, Captain.");
        return;
      }
      heldAtStart = brain.isHeldForWords();
      result = brain.holdForWords();
      prompt.say("[[happy]] Hello again, Captain.");
    };

    brain.send("Hello there.", { spoken: true });
    brain.send("Hello again.", { spoken: true });
    await brain.whenIdle();

    expect(stale.isHeld()).toBe(false);
    expect(heldAtStart).toBe(false);
    // A hold of its own, not the stale one answered for.
    expect(result).toBe("held");
    expect(holdEvents(events)).toEqual([HELD, settled("turn-ended")]);
    expect(timers.active()).toBe(0);
    await brain.dispose();
  });

  it("every reply segment's thinking status carries a fresh reply id", async () => {
    const { brain, script, prompts, events } = await scriptedBrain(dir, {
      budgets: false,
      holdTimers: fakeHoldTimers(),
    });
    script.reply = async (prompt, turn) => {
      if (turn === 1) {
        // She says it is under way without calling the tool: a correction segment follows.
        prompt.say("[[happy]] Remembering that now, Captain!");
        return;
      }
      await tool(prompt, TOOLS.remember)(TEA);
      prompt.say("[[happy]] Now it is saved, Captain.");
    };
    brain.send("Remember that I like tea.", { spoken: true });
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    const replies = events.flatMap((event) =>
      event.type === "status" && event.state === "thinking" ? [event.reply] : [],
    );
    expect(replies).toHaveLength(2);
    for (const reply of replies) expect(reply).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(replies).size).toBe(2);
    await brain.dispose();
  });
});
