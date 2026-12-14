/**
 * What an answer he stopped or edited leaves behind (8B-1 follow-ups): a call it started that
 * only comes back once his edit's turn is under way belongs to no turn, and a correction the
 * app queued for it does not run once he has pressed stop.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guarded, type ToolHost } from "../src/core/agentTools.ts";
import { TurnTicket, type Brain } from "../src/core/brain.ts";
import { INTERRUPTION_MARK } from "../src/core/interruptionRecord.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { ChatSessionModelFunctions } from "../src/core/toolFunction.ts";
import { TurnHookPipeline } from "../src/core/turnHooks.ts";
import { fakeHoldTimers } from "./helpers/fakeHoldTimers.ts";
import { expectNoThrownErrors, scriptedBrain, type Prompted } from "./helpers/scriptedBrain.ts";

afterEach(() => expectNoThrownErrors());

const SUM = { expression: "2 + 2" };
/** A skill that ran: it writes no trace record of its own, and is kept as an untraced run. */
const SKILL = "skill:tidy";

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

/** Lets every pending microtask run. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/**
 * The calculator, made to wait for `release` whatever stops it, as a real call that ignores the
 * stop does; and a skill that does the same. Both go through the same gate and record as any
 * tool.
 */
function slowTools(release: Promise<void>, began: () => void) {
  return (functions: ChatSessionModelFunctions, host: ToolHost): ChatSessionModelFunctions => {
    const sum = functions[TOOLS.calculate];
    if (!sum) throw new Error("no calculator to stand in for");
    return {
      ...functions,
      [TOOLS.calculate]: {
        ...sum,
        handler: guarded(
          host,
          TOOLS.calculate,
          () => "Adding",
          async () => {
            began();
            await release;
            return "2 + 2 = 4";
          },
        ),
      },
      [SKILL]: {
        description: "Tidies the downloads folder.",
        params: { type: "object", properties: {} },
        handler: async () => {
          began();
          await release;
          return "Tidied 3 files.";
        },
      },
    } as ChatSessionModelFunctions;
  };
}

/**
 * The router offers a `skill:` tool only when her compiled skills name it, so the brain is given
 * a store that names `skill:tidy` (by its slug, which "tidy" in his words matches) and holds no
 * compiled skill of its own: the tool itself is the stand-in `slowTools` adds.
 */
function offerTheSkill(brain: Brain): void {
  const skills = {
    list: () => [],
    toRouterDescriptors: () =>
      Promise.resolve([
        {
          toolName: SKILL,
          skillId: "tidy",
          name: "Tidy",
          description: "Tidies a folder.",
          sayings: [],
        },
      ]),
  };
  (brain as unknown as { deps: { compiledSkills?: unknown } }).deps.compiledSkills = skills;
}

/** The record block in a prompt: from its mark to the next blank line. */
function recordOf(prompt: string | undefined): string {
  const text = prompt ?? "";
  const at = text.indexOf(`\n\n${INTERRUPTION_MARK} `);
  if (at < 0) return "";
  const rest = text.slice(at + 2);
  const end = rest.indexOf("\n\n");
  return end < 0 ? rest : rest.slice(0, end);
}

describe("what a stopped or edited answer leaves behind", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-leftovers-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  it("a call cut off by his edit that comes back during the edit's turn is not in that turn's trace", async () => {
    const release = deferred();
    const began = deferred();
    let late: Promise<unknown> | null = null;
    const rig = await scriptedBrain(dir, {
      holdTimers: fakeHoldTimers(),
      tools: slowTools(release.promise, () => began.resolve()),
    });
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        // Already running when he cuts in, so it outlives its answer: the stopped answer ends
        // at once, without waiting for it.
        late = tool(prompt, TOOLS.calculate)(SUM).catch(() => undefined);
        await whenAborted(prompt.signal);
        return;
      }
      // His edit's own turn: only now does the cut call come back.
      release.resolve();
      await late;
      prompt.say("[[happy]] Using the other numbers, Captain.");
    };
    rig.brain.send("Add two and two.");
    await began.promise;
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("no, use the other numbers");
    await rig.brain.whenIdle();

    // The edit's turn was told the call was still running when he cut in...
    expect(recordOf(rig.prompts[1]?.text)).toContain(`${TOOLS.calculate}`);
    // ...and its own trace holds no call: it made none.
    expect(rig.traces.map((trace) => trace.said)).toEqual(["no, use the other numbers"]);
    expect(rig.traces[0]?.calls).toEqual([]);
    await rig.brain.dispose();
  });

  it("calls cut off by his edit that come back during it are not in the record of a second edit", async () => {
    const release = deferred();
    const began = deferred();
    const editRunning = deferred();
    const late: Promise<unknown>[] = [];
    const rig = await scriptedBrain(dir, {
      holdTimers: fakeHoldTimers(),
      tools: slowTools(release.promise, () => began.resolve()),
    });
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        late.push(tool(prompt, TOOLS.calculate)(SUM).catch(() => undefined));
        await whenAborted(prompt.signal);
        return;
      }
      if (turn === 2) {
        // The first edit's turn: the cut call comes back now, and the edit is edited in turn.
        release.resolve();
        await Promise.all(late);
        prompt.say("[[happy]] On it, Captain.");
        editRunning.resolve();
        await whenAborted(prompt.signal);
        return;
      }
      prompt.say("[[happy]] Done that way, Captain.");
    };
    rig.brain.send("Add two and two.");
    await began.promise;
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("no, use the other numbers");
    await editRunning.promise;
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("actually, leave it");
    await rig.brain.whenIdle();

    // The second edit is told what the first edit's answer did: nothing, as it ran no call.
    const record = recordOf(rig.prompts[2]?.text);
    expect(record).not.toBe("");
    expect(record).not.toContain("2 + 2 = 4");
    await rig.brain.dispose();
  });

  it("a skill cut off by his edit that comes back during it is not in the record of a second edit", async () => {
    const release = deferred();
    const began = deferred();
    const editRunning = deferred();
    let late: Promise<unknown> | null = null;
    const rig = await scriptedBrain(dir, {
      holdTimers: fakeHoldTimers(),
      tools: slowTools(release.promise, () => began.resolve()),
    });
    offerTheSkill(rig.brain);
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        late = tool(prompt, SKILL)({}).catch(() => undefined);
        await whenAborted(prompt.signal);
        return;
      }
      if (turn === 2) {
        release.resolve();
        await late;
        prompt.say("[[happy]] On it, Captain.");
        editRunning.resolve();
        await whenAborted(prompt.signal);
        return;
      }
      prompt.say("[[happy]] Left as it was, Captain.");
    };
    rig.brain.send("Tidy my downloads folder.");
    await began.promise;
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("no, the desktop folder");
    await editRunning.promise;
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("actually, leave it");
    await rig.brain.whenIdle();

    const record = recordOf(rig.prompts[2]?.text);
    expect(record).not.toBe("");
    expect(record).not.toContain("Tidied 3 files.");
    await rig.brain.dispose();
  });

  it("a correction queued for an answer he then stops does not run after his stop", async () => {
    const reached = deferred();
    const gate = deferred();
    let held = false;
    const hooks = new TurnHookPipeline();
    hooks.register({
      id: "slow-before-commit",
      // After follow-through has queued its correction, before the answer ends.
      beforeCommit: async () => {
        if (held) return;
        held = true;
        reached.resolve();
        await gate.promise;
      },
    });
    const rig = await scriptedBrain(dir, { budgets: false, hooks });
    rig.script.reply = (prompt) => {
      // She says she worked it out without the calculator: follow-through sends her back.
      prompt.say("[[happy]] Let me calculate that for you. 18% of 240 is 44.");
    };
    const ticket = new TurnTicket();
    rig.brain.send("What is 18 percent of 240?", { ticket });
    await reached.promise;
    rig.brain.interrupt();
    // Its ticket settles as the stopped answer ends, not at the stop: it is still writing.
    await expect(Promise.race([ticket.settled, flush().then(() => "pending")])).resolves.toBe(
      "pending",
    );
    gate.resolve();
    await rig.brain.whenIdle();

    // No second go after his stop, and the answer he stopped had its turn.
    expect(rig.prompts).toHaveLength(1);
    await expect(ticket.settled).resolves.toBe("finished");
    await rig.brain.dispose();
  });

  it("a stop with no answer being written drops a correction left waiting, and its ticket finishes", async () => {
    const rig = await scriptedBrain(dir, { budgets: false });
    const ticket = new TurnTicket();
    // As a correction waits when nothing takes it up (her brain held for a profile restore):
    // it carries the ended answer's own ticket, which is not settled until it has run.
    (rig.brain as unknown as { backlog: Record<string, unknown>[] }).backlog.unshift({
      text: "You said you had looked without looking: left-waiting",
      spoken: false,
      event: true,
      correction: true,
      ticket,
    });
    rig.brain.interrupt();
    await expect(ticket.settled).resolves.toBe("finished");
    rig.brain.send("thanks");
    await rig.brain.whenIdle();
    expect(rig.prompts.map((prompt) => prompt.text).join("\n")).not.toContain("left-waiting");
    await rig.brain.dispose();
  });

  it("without the stop, that answer's correction runs as before", async () => {
    const reached = deferred();
    const gate = deferred();
    let held = false;
    const hooks = new TurnHookPipeline();
    hooks.register({
      id: "slow-before-commit",
      beforeCommit: async () => {
        if (held) return;
        held = true;
        reached.resolve();
        await gate.promise;
      },
    });
    const rig = await scriptedBrain(dir, { budgets: false, hooks });
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        prompt.say("[[happy]] Let me calculate that for you. 18% of 240 is 44.");
        return;
      }
      prompt.say(
        `[[happy]] It is ${await tool(prompt, TOOLS.calculate)({ expression: "18% of 240" })}.`,
      );
    };
    rig.brain.send("What is 18 percent of 240?");
    await reached.promise;
    gate.resolve();
    await rig.brain.whenIdle();

    expect(rig.prompts).toHaveLength(2);
    expect(rig.traces.map((trace) => trace.kind)).toEqual(["user", "again"]);
    expect(rig.traces[0]?.checks).toContainEqual({ found: "looked", did: "again" });
    await rig.brain.dispose();
  });
});

/**
 * A call his edit cut off that comes back during the edit's turn did nothing for that turn.
 * Follow-through decides a plain "done" by itself only when nothing worked in the reply, so
 * a late call counted there would let the edit's false "done" pass unchecked.
 */
describe("a call his edit cut off does not count for the edit's turn", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-cut-counts-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  /** His request, cut off by his edit while `tool` runs; it comes back in the edit's turn. */
  async function cutByEdit(
    rig: Awaited<ReturnType<typeof scriptedBrain>>,
    release: { resolve(): void },
    began: Promise<void>,
    asked: { first: string; tool: string; input: unknown; edit: string; editReply: string },
  ): Promise<void> {
    let late: Promise<unknown> | null = null;
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        late = tool(prompt, asked.tool)(asked.input).catch(() => undefined);
        await whenAborted(prompt.signal);
        return;
      }
      if (turn === 2) {
        release.resolve();
        await late;
        prompt.say(asked.editReply);
        return;
      }
      prompt.say("[[neutral]] That has not been done, Captain.");
    };
    rig.brain.send(asked.first);
    await began;
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send(asked.edit);
    await rig.brain.whenIdle();
  }

  it("a skill that comes back late is no action of the edit's turn: its false done is put right", async () => {
    const release = deferred();
    const began = deferred();
    const rig = await scriptedBrain(dir, {
      holdTimers: fakeHoldTimers(),
      tools: slowTools(release.promise, () => began.resolve()),
    });
    offerTheSkill(rig.brain);
    await cutByEdit(rig, release, began.promise, {
      first: "Tidy my downloads folder.",
      tool: SKILL,
      input: {},
      edit: "lock the screen instead",
      editReply: "[[happy]] Done, Captain. Screen locked and safe.",
    });

    // The edit's turn made no call, so its "done" is untrue and is sent back to her.
    expect(rig.prompts).toHaveLength(3);
    expect(rig.prompts[2]?.text).toContain("you did not call the tool for it");
    await rig.brain.dispose();
  });

  it("a traced call that comes back late is not a tool that worked in the edit's turn", async () => {
    const release = deferred();
    const began = deferred();
    const rig = await scriptedBrain(dir, {
      holdTimers: fakeHoldTimers(),
      tools: slowTools(release.promise, () => began.resolve()),
    });
    await cutByEdit(rig, release, began.promise, {
      first: "Add two and two.",
      tool: TOOLS.calculate,
      input: SUM,
      edit: "lock the screen instead",
      editReply: "[[happy]] Done, Captain. Screen locked and safe.",
    });

    // Had the calculator counted as worked, the claim would go to the second look (which
    // answers "no claim" here) and pass.
    expect(rig.prompts).toHaveLength(3);
    expect(rig.prompts[2]?.text).toContain("you did not call the tool for it");
    await rig.brain.dispose();
  });

  it("a traced call that comes back late is not in what the learner hears the edit did", async () => {
    const release = deferred();
    const began = deferred();
    const record = vi.fn();
    const rig = await scriptedBrain(dir, {
      holdTimers: fakeHoldTimers(),
      tools: slowTools(release.promise, () => began.resolve()),
    });
    (rig.brain as unknown as { deps: { learner?: unknown } }).deps.learner = {
      busy: () => undefined,
      rest: () => undefined,
      dispose: () => Promise.resolve(),
      record,
    };
    await cutByEdit(rig, release, began.promise, {
      first: "Add two and two.",
      tool: TOOLS.calculate,
      input: SUM,
      edit: "no, use the other numbers",
      editReply: "[[happy]] Using the other numbers, Captain.",
    });

    const said = record.mock.calls.map(([turn]) => (turn as { said: string }).said);
    expect(said).toContain("no, use the other numbers");
    const edit = record.mock.calls
      .map(([turn]) => turn as { said: string; did: { tool: string }[] })
      .find((turn) => turn.said === "no, use the other numbers");
    expect(edit?.did).toEqual([]);
    await rig.brain.dispose();
  });

  it("a traced call that comes back late is filed under no request of hers, but its outside text is kept", async () => {
    const release = deferred();
    const began = deferred();
    // The slow calculator, made to bring in outside text as it comes back.
    const tools = (functions: ChatSessionModelFunctions, host: ToolHost) => {
      const slow = slowTools(release.promise, () => began.resolve())(functions, host);
      const sum = slow[TOOLS.calculate];
      if (!sum) throw new Error("no calculator");
      return {
        ...slow,
        [TOOLS.calculate]: {
          ...sum,
          handler: async (input: unknown) => {
            const result = await sum.handler(input as never);
            host.noteOutsideText();
            return result;
          },
        },
      } as ChatSessionModelFunctions;
    };
    const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers(), tools });
    await cutByEdit(rig, release, began.promise, {
      first: "Add two and two.",
      tool: TOOLS.calculate,
      input: SUM,
      edit: "no, use the other numbers",
      editReply: "[[happy]] Using the other numbers, Captain.",
    });

    const journal = (
      rig.brain as unknown as {
        savedTasks: {
          entries(): readonly { tool: string }[];
          foreignTaintSources(): string[];
        };
      }
    ).savedTasks;
    // Not one of the edit's calls: no job she offers to save is built from it...
    expect(journal.entries().map((entry) => entry.tool)).not.toContain(TOOLS.calculate);
    // ...and the outside text it brought in is still known to have come in.
    expect(journal.foreignTaintSources()).toContain("unattributed:outsideText");
    await rig.brain.dispose();
  });
});
