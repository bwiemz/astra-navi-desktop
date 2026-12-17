/**
 * His words settle the hold (phase 8B-1): "keep working" lets her go on and is not run as a
 * message; anything else is an edit, which aborts her answer and runs his message next.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TurnTicket } from "../src/core/brain.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { TurnHookPipeline } from "../src/core/turnHooks.ts";
import { formatAttachedPrompt, type DroppedAttachment } from "../src/shared/dropPrompt.ts";
import type { BrainEvent, HoldEnd, HoldForWordsResult } from "../src/shared/ipc.ts";
import { fakeHoldTimers } from "./helpers/fakeHoldTimers.ts";
import { expectNoThrownErrors, scriptedBrain, type Prompted } from "./helpers/scriptedBrain.ts";

afterEach(() => expectNoThrownErrors());

const SUM = { expression: "2 + 2" };
const HELD: BrainEvent = { type: "hold", state: "held" };
const settled = (how: HoldEnd): BrainEvent => ({ type: "hold", state: "settled", how });
const holdEvents = (events: readonly BrainEvent[]): BrainEvent[] =>
  events.filter((event) => event.type === "hold");

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function tool(prompt: Prompted, name: string): (input: unknown) => Promise<string> {
  const found = prompt.functions[name];
  if (!found) throw new Error(`no ${name} tool`);
  return (input) => found.handler(input);
}

describe("his words settle the hold", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-settle-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  /** A rig whose first answer is held, then waits on `proceed` (or its own abort) before going on. */
  async function heldRig(): Promise<
    Awaited<ReturnType<typeof scriptedBrain>> & {
      ready: Promise<void>;
      proceed(): void;
      heldResult(): HoldForWordsResult | null;
      afterHold: string[];
    }
  > {
    const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    const ready = deferred();
    const go = deferred();
    const afterHold: string[] = [];
    let result: HoldForWordsResult | null = null;
    rig.script.reply = async (prompt, turn) => {
      if (turn !== 1) {
        prompt.say("[[happy]] Done, Captain.");
        return;
      }
      result = rig.brain.holdForWords();
      ready.resolve();
      await Promise.race([go.promise, whenAborted(prompt.signal)]);
      afterHold.push(await tool(prompt, TOOLS.calculate)(SUM));
      prompt.say("[[happy]] Four, Captain.");
    };
    return {
      ...rig,
      ready: ready.promise,
      proceed: go.resolve,
      heldResult: () => result,
      afterHold,
    };
  }

  it("a work phrase while held releases the hold and is not run", async () => {
    const rig = await heldRig();
    rig.brain.send("Add two and two.", { spoken: true });
    await rig.ready;
    expect(rig.heldResult()).toBe("held");
    const promptsBefore = rig.prompts.length;
    const keep = new TurnTicket();
    expect(rig.brain.send("keep working", { ticket: keep, spoken: true })).toBe(true);
    expect(holdEvents(rig.events)).toEqual([HELD, settled("words")]);
    await expect(keep.settled).resolves.toBe("finished");
    expect(rig.prompts).toHaveLength(promptsBefore);
    rig.proceed();
    await rig.brain.whenIdle();
    // The held answer's next call ran, and "keep working" was never a turn of its own.
    expect(rig.afterHold).toHaveLength(1);
    expect(rig.prompts).toHaveLength(1);
    await rig.brain.dispose();
  });

  it("a work phrase when not held is an ordinary message", async () => {
    const { brain, script, prompts } = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    script.reply = (prompt) => prompt.say("[[happy]] Okay, Captain.");
    expect(brain.send("carry on", { spoken: true })).toBe(true);
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.text).toContain("carry on");
    await brain.dispose();
  });

  it("the barge prefix and a pointed element do not decide the phrase", async () => {
    const rig = await heldRig();
    rig.brain.send("Add two and two.", { spoken: true });
    await rig.ready;
    rig.brain.send('[Interrupted mid-sentence at word 3; user heard: "so the"]\nkeep working', {
      spoken: true,
    });
    expect(holdEvents(rig.events)).toEqual([HELD, settled("words")]);
    rig.proceed();
    await rig.brain.whenIdle();
    expect(rig.prompts).toHaveLength(1);
    await rig.brain.dispose();
  });

  it('"keep working, and remember the port is 8080" runs as an edit', async () => {
    const rig = await heldRig();
    rig.brain.send("Add two and two.", { spoken: true });
    await rig.ready;
    expect(rig.brain.send("keep working, and remember the port is 8080", { spoken: true })).toBe(
      true,
    );
    expect(holdEvents(rig.events)).toEqual([HELD, settled("edit")]);
    expect(rig.prompts[0]?.signal.aborted).toBe(true);
    await rig.brain.whenIdle();
    // The held work stopped: its next call returned the not-started text, which the rig's
    // session drops on an aborted prompt, so what shows is that nothing ran and no result came back.
    expect(rig.afterHold).toEqual([]);
    expect(rig.traces.flatMap((trace) => trace.calls.map((call) => call.tool))).not.toContain(
      TOOLS.calculate,
    );
    expect(rig.prompts).toHaveLength(2);
    expect(rig.prompts[1]?.text).toContain("remember the port is 8080");
    const thinking = rig.events.filter(
      (event): event is Extract<BrainEvent, { type: "status"; state: "thinking" }> =>
        event.type === "status" && event.state === "thinking",
    );
    expect(thinking.at(-1)?.initiated).toBe(false);
    await rig.brain.dispose();
  });

  describe("what was queued behind the held answer", () => {
    async function queued(
      settle: (rig: Awaited<ReturnType<typeof heldRig>>) => void,
    ): Promise<{ rig: Awaited<ReturnType<typeof heldRig>>; logs: TurnTicket }> {
      const rig = await heldRig();
      rig.brain.send("Add two and two.", { spoken: true });
      // Queued behind the answer before he talks over it: a message sent during the hold is
      // itself his words.
      const logs = new TurnTicket();
      expect(rig.brain.send("and the logs too", { ticket: logs })).toBe(true);
      await rig.ready;
      settle(rig);
      return { rig, logs };
    }

    it("is kept on release and runs later", async () => {
      const { rig, logs } = await queued((r) => {
        r.brain.send("keep going", { spoken: true });
        r.proceed();
      });
      await rig.brain.whenIdle();
      await expect(logs.settled).resolves.toBe("finished");
      expect(rig.prompts.map((p) => p.text).join("\n")).toContain("and the logs too");
      await rig.brain.dispose();
    });

    it("is dropped on an edit", async () => {
      const { rig, logs } = await queued((r) => {
        r.brain.send("use the other folder", { spoken: true });
      });
      await expect(logs.settled).resolves.toBe("dropped");
      await rig.brain.whenIdle();
      expect(rig.prompts.map((p) => p.text).join("\n")).not.toContain("and the logs too");
      await rig.brain.dispose();
    });

    it("is dropped on interrupt()", async () => {
      const { rig, logs } = await queued((r) => r.brain.interrupt());
      await expect(logs.settled).resolves.toBe("dropped");
      await rig.brain.whenIdle();
      await rig.brain.dispose();
    });
  });

  it("an edit removes a queued correction segment, and the held answer's ticket finishes", async () => {
    const rig = await heldRig();
    const own = new TurnTicket();
    rig.brain.send("Add two and two.", { spoken: true, ticket: own });
    await rig.ready;
    // A correction can wait in the backlog while held, across the real awaits between its
    // unshift and the trace-write settle; this seed makes that deterministic. As in the real
    // thing it is an event, a continuation, and carries the held answer's own ticket.
    (
      rig.brain as unknown as { backlog: { text: string; [key: string]: unknown }[] }
    ).backlog.unshift({
      text: "You said it was under way without calling the tool: correct-this-segment",
      spoken: true,
      event: true,
      correction: true,
      continuation: true,
      ticket: own,
    });
    rig.brain.send("use the other folder", { spoken: true });
    await rig.brain.whenIdle();
    await expect(own.settled).resolves.toBe("finished");
    const texts = rig.prompts.map((p) => p.text).join("\n");
    expect(texts).not.toContain("correct-this-segment");
    expect(rig.prompts.at(-1)?.text).toContain("use the other folder");
    await rig.brain.dispose();
  });

  it("an edit while an after-plan hook is still deciding is not overtaken by that answer's correction", async () => {
    const reached = deferred();
    const gate = deferred();
    const hooks = new TurnHookPipeline();
    hooks.register({
      id: "slow-after-plan",
      afterPlan: async () => {
        reached.resolve();
        await gate.promise;
        return undefined;
      },
    });
    const { brain, script, prompts } = await scriptedBrain(dir, {
      budgets: false,
      holdTimers: fakeHoldTimers(),
      hooks,
    });
    script.reply = (prompt, turn) => {
      if (turn === 1) {
        brain.holdForWords();
        // She says it is under way without calling the tool: a correction follows this answer.
        prompt.say("[[happy]] Remembering that now, Captain!");
        return;
      }
      prompt.say("[[happy]] Your brother is Sam, noted, Captain.");
    };
    brain.send("Remember that my sister is called Dana.", { spoken: true });
    await reached.promise;

    brain.send("no, my brother, and he is called Sam", { spoken: true });
    gate.resolve();
    await brain.whenIdle();

    const texts = prompts.map((p) => p.text);
    expect(texts.some((text) => text.includes("you did not call the tool for it"))).toBe(false);
    expect(texts[1]).toContain("no, my brother, and he is called Sam");
    await brain.dispose();
  });

  it("an edit leaves a waiting queue: job alone, and it runs after the edit turn", async () => {
    // A job queued with no id of its own runs as a bare "queue".
    for (const taskId of ["queue:7", "queue"]) {
      const rig = await heldRig();
      rig.brain.send("Add two and two.", { spoken: true });
      const job = new TurnTicket();
      expect(rig.brain.send("tidy the logs", { taskId, ticket: job }), taskId).toBe(true);
      await rig.ready;
      rig.brain.send("use the other folder", { spoken: true });
      await rig.brain.whenIdle();
      await expect(job.settled, taskId).resolves.toBe("finished");
      const texts = rig.prompts.map((p) => p.text);
      const edit = texts.findIndex((t) => t.includes("use the other folder"));
      const ran = texts.findIndex((t) => t.includes("tidy the logs"));
      expect(edit, taskId).toBeGreaterThan(-1);
      expect(ran, taskId).toBeGreaterThan(edit);
      await rig.brain.dispose();
    }
  });

  it("a message that carries files is an edit even when its words are a work phrase", async () => {
    const rig = await heldRig();
    rig.brain.send("Add two and two.", { spoken: true });
    await rig.ready;
    const text = formatAttachedPrompt("keep going", [
      {
        kind: "document",
        path: "notes.txt",
        name: "notes.txt",
        inspectedText: "the port is 8080",
      } satisfies DroppedAttachment,
    ]);
    expect(rig.brain.holdSettleFor(text)).toBe("edit");
    rig.brain.send(text, { spoken: false });
    expect(holdEvents(rig.events)).toEqual([HELD, settled("edit")]);
    await rig.brain.whenIdle();
    expect(rig.prompts.at(-1)?.text).toContain("the port is 8080");
    await rig.brain.dispose();
  });

  it("a queue: message does not settle the hold", async () => {
    for (const taskId of ["queue:1", "queue"]) {
      const rig = await heldRig();
      rig.brain.send("Add two and two.", { spoken: true });
      await rig.ready;
      expect(rig.brain.holdSettleFor("x", { taskId }), taskId).toBeNull();
      rig.brain.send("x", { taskId });
      expect(rig.brain.isHeldForWords(), taskId).toBe(true);
      expect(rig.brain.releaseHold("no-words"), taskId).toBe(true);
      rig.proceed();
      await rig.brain.whenIdle();
      await rig.brain.dispose();
    }
  });

  it("a typed message while held settles the hold", async () => {
    const rig = await heldRig();
    rig.brain.send("Add two and two.", { spoken: true });
    await rig.ready;
    rig.brain.send("use the other folder", { spoken: false });
    expect(holdEvents(rig.events)).toEqual([HELD, settled("edit")]);
    await rig.brain.whenIdle();
    await rig.brain.dispose();

    const again = await heldRig();
    again.brain.send("Add two and two.", { spoken: true });
    await again.ready;
    again.brain.send("keep going", { spoken: false });
    expect(holdEvents(again.events)).toEqual([HELD, settled("words")]);
    again.proceed();
    await again.brain.whenIdle();
    await again.brain.dispose();
  });

  it("her name, whole or by its first word, as the voice side resolves it", async () => {
    const rig = await heldRig();
    rig.brain.send("Add two and two.", { spoken: true });
    await rig.ready;
    const named = async (character: { displayName: string; untrusted?: boolean }) => {
      await rig.config.update({
        character: { ...rig.config.value.character, untrusted: false, ...character },
      });
      return ["Kira, keep going", "Kira Moon, keep going", "Astra, keep going"].map((words) =>
        rig.brain.holdSettleFor(words),
      );
    };
    expect(await named({ displayName: "Kira Moon" })).toEqual(["released", "released", "edit"]);
    // An untrusted import's name is not hers: she answers to the default.
    expect(await named({ displayName: "Kira Moon", untrusted: true })).toEqual([
      "edit",
      "edit",
      "released",
    ]);
    expect(rig.brain.releaseHold("no-words")).toBe(true);
    rig.proceed();
    await rig.brain.whenIdle();
    await rig.config.whenSaved();
    await rig.brain.dispose();
  });

  it("the default character answers to Astra Navi whole, and to Astra", async () => {
    const rig = await heldRig();
    rig.brain.send("Add two and two.", { spoken: true });
    await rig.ready;
    const said = ["Astra Navi, keep going", "Astra, keep going", "carry on, Astra Navi"];
    // No name of her own: the default character, as a new install has it.
    expect(rig.config.value.character.displayName).toBe("");
    expect(said.map((words) => rig.brain.holdSettleFor(words))).toEqual([
      "released",
      "released",
      "released",
    ]);
    // Her default name set by hand is the same name.
    await rig.config.update({
      character: { ...rig.config.value.character, displayName: "Astra Navi" },
    });
    expect(said.map((words) => rig.brain.holdSettleFor(words))).toEqual([
      "released",
      "released",
      "released",
    ]);
    expect(rig.brain.holdSettleFor("Navi, keep going")).toBe("edit");
    expect(rig.brain.releaseHold("no-words")).toBe(true);
    rig.proceed();
    await rig.brain.whenIdle();
    await rig.config.whenSaved();
    await rig.brain.dispose();
  });

  it("holdSettleFor matches what send() does", async () => {
    const rig = await heldRig();
    rig.brain.send("Add two and two.", { spoken: true });
    await rig.ready;
    expect(rig.brain.holdSettleFor("keep going")).toBe("released");
    expect(rig.brain.holdSettleFor("use the other folder")).toBe("edit");
    expect(rig.brain.holdSettleFor("x", { taskId: "queue:1" })).toBeNull();
    // Asking changes nothing.
    expect(rig.brain.isHeldForWords()).toBe(true);
    expect(rig.brain.releaseHold("no-words")).toBe(true);
    rig.proceed();
    await rig.brain.whenIdle();
    expect(rig.brain.holdSettleFor("keep going")).toBeNull();
    await rig.brain.dispose();
  });

  it("negated-cancel phrases while held release the hold and let the original calculation finish uninterrupted", async () => {
    const resumePhrases = [
      "don't stop everything",
      "do not stop everything",
      "don't cancel",
      "wait, don't abort",
      "never mind, don't stop everything",
      "don't stop the calculation",
      "don't stop that",
      "no, don't stop",
      "never mind, keep going",
      '[Interrupted mid-sentence at word 2; user heard: "Let me"]\ndon\'t stop everything',
    ];
    for (const phrase of resumePhrases) {
      const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
      const ready = deferred();
      const go = deferred();
      const calcResults: string[] = [];
      rig.script.reply = async (prompt, turn) => {
        if (turn !== 1) {
          prompt.say("[[happy]] Unexpected second turn.");
          return;
        }
        expect(rig.brain.holdForWords()).toBe("held");
        ready.resolve();
        await Promise.race([go.promise, whenAborted(prompt.signal)]);
        const out = await tool(prompt, TOOLS.calculate)({ expression: "43 * 17" });
        calcResults.push(out);
        prompt.say(`[[happy]] 43 times 17 is 731 (${out}).`);
      };
      rig.brain.send("What is 43 times 17?", { spoken: true });
      await ready.promise;

      expect(rig.brain.holdSettleFor(phrase), phrase).toBe("released");
      expect(rig.brain.send(phrase, { spoken: true }), phrase).toBe(true);
      expect(holdEvents(rig.events), phrase).toEqual([HELD, settled("words")]);
      expect(rig.prompts[0]?.signal.aborted, phrase).toBe(false);

      go.resolve();
      await rig.brain.whenIdle();
      expect(calcResults, phrase).toEqual(["43 * 17 = 731"]);
      expect(rig.prompts, phrase).toHaveLength(1);
      await rig.brain.dispose();
    }
  });

  it("genuine edits/redirects during held work still settle as edit and replace the old calculation", async () => {
    for (const editPhrase of [
      "actually make it 50 times 17",
      "change that to port 8081",
      "stop and calculate 5 plus 5",
      "don't stop everything, make it 50 times 17",
    ]) {
      const rig = await heldRig();
      rig.brain.send("What is 43 times 17?", { spoken: true });
      await rig.ready;

      expect(rig.brain.holdSettleFor(editPhrase), editPhrase).toBe("edit");
      expect(rig.brain.send(editPhrase, { spoken: true }), editPhrase).toBe(true);
      expect(holdEvents(rig.events), editPhrase).toEqual([HELD, settled("edit")]);
      expect(rig.prompts[0]?.signal.aborted, editPhrase).toBe(true);
      await rig.brain.whenIdle();
      expect(rig.prompts, editPhrase).toHaveLength(2);
      expect(rig.prompts[1]?.text, editPhrase).toContain(editPhrase);
      await rig.brain.dispose();
    }
  });
});
