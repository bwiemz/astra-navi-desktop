/**
 * An approval question he talks over (phase 8B-1): it closes without being read as a "no".
 * The model is told he spoke over it, and the same call may be asked again once his words
 * are known.
 */
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Brain } from "../src/core/brain.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { TurnTrace } from "../src/core/trace.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { fakeHoldTimers } from "./helpers/fakeHoldTimers.ts";
import { expectNoThrownErrors, scriptedBrain, type Prompted } from "./helpers/scriptedBrain.ts";

afterEach(() => expectNoThrownErrors());

const SPOKE_OVER_TEXT =
  "Not done, and not approved: Captain spoke over this question, so it was closed unanswered. No one refused it and nothing failed. If it is still wanted after you hear what they say, you may ask again.";

function tool(prompt: Prompted, name: string): (input: unknown) => Promise<string> {
  const found = prompt.functions[name];
  if (!found) throw new Error(`no ${name} tool`);
  return (input) => found.handler(input);
}

type Permission = Extract<BrainEvent, { type: "permission" }>;
type Resolved = Extract<BrainEvent, { type: "permission-resolved" }>;

const questions = (events: readonly BrainEvent[]): Permission[] =>
  events.filter((event): event is Permission => event.type === "permission");
const resolved = (events: readonly BrainEvent[]): Resolved[] =>
  events.filter((event): event is Resolved => event.type === "permission-resolved");

/** Waits until the nth question (1-based) has been put, and returns its id. */
async function questionId(events: readonly BrainEvent[], nth: number): Promise<string> {
  await vi.waitFor(() => expect(questions(events).length).toBeGreaterThanOrEqual(nth), {
    timeout: 4_000,
  });
  const found = questions(events)[nth - 1];
  if (!found) throw new Error("no question");
  return found.request.id;
}

describe("approvals he spoke over", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-spoke-over-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  const touch = (name: string): { command: string; why: string } => ({
    command: `touch ${join(dir, name)}`,
    why: "a trial",
  });

  async function setup(): Promise<{
    brain: Brain;
    events: BrainEvent[];
    audited: { tool: string; outcome: string }[];
    traces: TurnTrace[];
    run(script: (prompt: Prompted, brain: Brain) => Promise<void>): Promise<void>;
  }> {
    const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    return {
      brain: rig.brain,
      events: rig.events,
      audited: rig.audited,
      traces: rig.traces,
      run: async (script) => {
        rig.script.reply = (prompt) => script(prompt, rig.brain);
        rig.brain.send("Make the marker.");
        await rig.brain.whenIdle();
      },
    };
  }

  it("a pending approval, a barge-in, then yes: the old id is denied as spoke-over, and only a new question can be approved", async () => {
    const { brain, events, run } = await setup();
    const results: string[] = [];
    await run(async (prompt, b) => {
      const first = tool(prompt, TOOLS.runCommand)(touch("one"));
      const oldId = await questionId(events, 1);
      expect(b.holdForWords()).toBe("held");
      expect(resolved(events)).toEqual([
        { type: "permission-resolved", id: oldId, allowed: false, reason: "spoke-over" },
      ]);
      // Answering the closed question changes nothing.
      b.answerPermission(oldId, "allow");
      results.push(await first);
      expect(resolved(events)).toHaveLength(1);
      await expect(access(join(dir, "one"))).rejects.toThrow();
      expect(b.releaseHold("words")).toBe(true);
      const again = tool(prompt, TOOLS.runCommand)(touch("one"));
      const newId = await questionId(events, 2);
      expect(newId).not.toBe(oldId);
      b.answerPermission(newId, "allow");
      results.push(await again);
      prompt.say("[[happy]] Done, Captain.");
    });
    expect(results[0]).toBe(SPOKE_OVER_TEXT);
    expect(results[1]).not.toBe(SPOKE_OVER_TEXT);
    expect(resolved(events).at(-1)).toMatchObject({ allowed: true });
    await expect(access(join(dir, "one"))).resolves.toBeUndefined();
    await brain.dispose();
  });

  it("the model's text does not say he said no", async () => {
    const { brain, events, audited, traces, run } = await setup();
    let result = "";
    await run(async (prompt, b) => {
      const call = tool(prompt, TOOLS.runCommand)(touch("two"));
      await questionId(events, 1);
      b.holdForWords();
      result = await call;
      b.releaseHold("words");
      prompt.say("[[neutral]] Waiting, Captain.");
    });
    expect(result).toBe(SPOKE_OVER_TEXT);
    expect(result).not.toContain("said no");
    expect(result).not.toContain("The user said no");
    expect(audited).toContainEqual(
      expect.objectContaining({ tool: TOOLS.runCommand, outcome: "declined" }),
    );
    // The turn's trace carries the gate and why: he spoke over it, no one refused it.
    expect(traces.flatMap((trace) => trace.calls)).toContainEqual(
      expect.objectContaining({
        tool: TOOLS.runCommand,
        gate: "ask-declined",
        gateReason: "he spoke over the question",
      }),
    );
    await brain.dispose();
  });

  it("a spoken-over question does not count as declined for the same way", async () => {
    const { brain, events, run } = await setup();
    const results: string[] = [];
    await run(async (prompt, b) => {
      const first = tool(prompt, TOOLS.runCommand)(touch("three"));
      await questionId(events, 1);
      b.holdForWords();
      results.push(await first);
      b.releaseHold("no-words");
      // The same call: asked again, not refused as already declined or as another way.
      const again = tool(prompt, TOOLS.runCommand)(touch("three"));
      const id = await questionId(events, 2);
      b.answerPermission(id, "deny");
      results.push(await again);
      prompt.say("[[neutral]] Noted, Captain.");
    });
    expect(results[0]).toBe(SPOKE_OVER_TEXT);
    // A real no is still a no.
    expect(results[1]).toContain("said no");
    expect(results[1]).not.toContain("already");
    await brain.dispose();
  });

  it("a plain deny still reads as he said no", async () => {
    const { brain, events, run } = await setup();
    let result = "";
    await run(async (prompt, b) => {
      const call = tool(prompt, TOOLS.runCommand)(touch("four"));
      const id = await questionId(events, 1);
      b.answerPermission(id, "deny");
      result = await call;
      prompt.say("[[neutral]] Noted, Captain.");
    });
    expect(result).toContain("The user said no to this.");
    expect(result).not.toContain("spoke over");
    // His own no is marked as his since #220 ("You said no" wherever he gave it); never spoke-over.
    expect(resolved(events)).toEqual([
      { type: "permission-resolved", id: expect.any(String), allowed: false, reason: "said-no" },
    ]);
    expect(resolved(events)[0]).not.toMatchObject({ reason: "spoke-over" });
    await brain.dispose();
  });

  it("a question opened during the hold is denied when his words become an edit turn", async () => {
    const { brain, events, run } = await setup();
    let turns = 0;
    const said: string[] = [];
    let heldResult = "";
    await run(async (prompt, b) => {
      turns += 1;
      if (turns > 1) {
        said.push(prompt.text);
        prompt.say("[[neutral]] Using the other folder, Captain.");
        return;
      }
      b.holdForWords();
      // Asked while held: it waits for his words, and his words are an edit of this answer.
      const call = tool(prompt, TOOLS.runCommand)(touch("five"));
      b.send("use the other folder");
      heldResult = await call.then(
        () => "ran",
        () => "stopped",
      );
    });
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("use the other folder");
    expect(questions(events)).toEqual([]);
    expect(resolved(events)).toEqual([]);
    // The rig's session drops the not-started text of a call on an aborted prompt: it ends stopped.
    expect(heldResult).toBe("stopped");
    await expect(access(join(dir, "five"))).rejects.toThrow();
    await brain.dispose();
  });
});
