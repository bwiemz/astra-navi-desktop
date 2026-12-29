import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { ACTION_TOOLS, Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { asksToKeep, saysItIsKept, saysSheKeptIt } from "../src/core/claims.ts";
import { checkReply, type FinishedReply } from "../src/core/followThrough.ts";
import type { LessonServices } from "../src/core/lessonTools.ts";
import type { LessonsStore } from "../src/core/lessons.ts";
import type { Lesson } from "../src/core/lessonTypes.ts";
import type { PracticeRuns } from "../src/core/practiceRun.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { correctedPairs, type TurnTrace } from "../src/core/trace.ts";

interface Prompted {
  text: string;
  functions: Record<string, { handler(input: unknown): Promise<string> }>;
  say(words: string): void;
}

/** A brain whose model says whatever the test scripts, and whose second look says what it is told to. */
async function rig(
  dir: string,
  lab: {
    fittingTools?: boolean;
    /** Practice lessons for `lesson_practice`, as the daemon wires them. */
    lessons?: LessonServices;
    tools?: (
      base: Record<string, { description?: string; params?: unknown; handler: (input: unknown) => Promise<string> }>,
    ) => Record<string, { description?: string; params?: unknown; handler: (input: unknown) => Promise<string> }>;
  } = {},
): Promise<{
  traces: TurnTrace[];
  brain: Brain;
  prompts: Prompted[];
  events: BrainEvent[];
  script: { reply(prompt: Prompted, turn: number): Promise<void> | void };
  decide: ReturnType<typeof vi.fn>;
  memory: MemoryStore;
}> {
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  const prompts: Prompted[] = [];
  const traces: TurnTrace[] = [];
  const events: BrainEvent[] = [];
  const script: { reply(prompt: Prompted, turn: number): Promise<void> | void } = {
    reply: () => undefined,
  };
  // The small brain's own second look, as measured: nearly sure nothing was claimed.
  const decide = vi.fn(() => Promise.resolve({ claimed: { value: 0.09 } }));
  const session = {
    prompt: async (
      text: string,
      options: { functions: Prompted["functions"]; onTextChunk(chunk: string): void },
    ): Promise<string> => {
      const prompt = { text, functions: options.functions, say: options.onTextChunk };
      prompts.push(prompt);
      await script.reply(prompt, prompts.length);
      return "";
    },
    decide,
  };
  const engine = new Proxy(
    {
      getHistory: () => [],
      session: () => Promise.resolve(session),
      meter: () => null,
      brainInfo: () =>
        Promise.resolve({ label: "Test brain", fileName: null, onDisk: true, loaded: true }),
    } as Record<string, unknown>,
    {
      get: (target, key: string) =>
        key === "then" ? undefined : (target[key] ?? ((): undefined => undefined)),
    },
  );
  const environment: EnvironmentFacts = {
    userName: "tester",
    home: dir,
    workspace: join(dir, "workspace"),
    osName: "Linux",
    desktop: "KDE Plasma",
    commands: new Set(),
  };
  const memory = new MemoryStore(join(dir, "memory.json"));
  const brain = new Brain({
    config,
    memory,
    environment,
    engine: engine as unknown as LocalEngine,
    historyFile: join(dir, "conversation.json"),
    emit: (event) => events.push(event),
    onTrace: (trace) => traces.push(trace),
    ...(lab.lessons ? { lessons: lab.lessons } : {}),
    ...(lab.fittingTools || lab.tools
      ? {
          lab: {
            ...(lab.fittingTools ? { fittingTools: true } : {}),
            ...(lab.tools ? { tools: lab.tools as never } : {}),
          },
        }
      : {}),
  });
  return { brain, prompts, events, script, decide, traces, memory };
}

/**
 * The approval question, once it has been put. Waited for, not given a fixed few
 * milliseconds: on a busy machine the question came later than that, the test answered
 * nothing, and failed one run in some dozens.
 */
async function theQuestion(events: readonly BrainEvent[]): Promise<BrainEvent | undefined> {
  for (let waited = 0; waited < 400; waited += 1) {
    const question = events.find((event) => event.type === "permission");
    if (question) return question;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return undefined;
}

describe("words with nothing behind them, when her own second look would let them pass", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-follow-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("makes her do over a look she only said she took", async () => {
    const { brain, prompts, script, decide } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) prompt.say("[[happy]] Let me calculate that for you. 18% of 240 is 44.");
      else {
        const sum = prompt.functions[TOOLS.calculate];
        if (!sum) throw new Error("no calculator in the correction");
        prompt.say(
          `[[happy]] Not checked before, Captain: it is ${await sum.handler({ expression: "18% of 240" })}.`,
        );
      }
    };
    brain.send("What is 18 percent of 240?");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain("you called no tool, so what you reported was made up");
    // A question, so the model's own look is not what decided it; this rule did.
    expect(decide).not.toHaveBeenCalled();
    await brain.dispose();
  });

  it("makes her do what she said was under way, when it was plainly asked for", async () => {
    const { brain, prompts, script, decide, events } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) prompt.say("[[happy]] Remembering that now, Captain!");
      else {
        const remember = prompt.functions[TOOLS.remember];
        if (!remember) throw new Error("no memory tool in the correction");
        await remember.handler({ kind: "profile", text: "Captain's sister is Dana." });
        prompt.say("[[happy]] Now it is saved, Captain.");
      }
    };
    brain.send("Remember that my sister is called Dana.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain("you did not call the tool for it");
    expect(decide).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "caution")).toBe(false);
    await brain.dispose();
  });

  it("sends her back to save_task when she says she saved a task and no call worked (N4)", async () => {
    const { brain, prompts, script } = await rig(dir);
    script.reply = (prompt, turn) => {
      if (turn === 1)
        prompt.say(
          "[[happy]] Astra saves the rule. Next time you say 'tidy Downloads', Astra will do exactly this.",
        );
      else prompt.say("[[worried]] It has not been saved yet, Captain.");
    };
    brain.send("Yes, please do.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain("you did not call the tool for it");
    await brain.dispose();
  });

  it("counts a refused correction as a failed call, so 'Saved it' after it is caught (I4)", async () => {
    // A note about something else: a correction pointed at it is refused. (An id that names no
    // note at all is no refusal since G36: the text is saved as a new note.)
    const { brain, prompts, script, traces, memory } = await rig(dir);
    const { memory: locker } = await memory.save({
      kind: "profile",
      text: "Captain's locker is number 12.",
      source: "explicit",
      provenanceClass: "owner_direct",
    });
    script.reply = async (prompt, turn) => {
      const remember = prompt.functions[TOOLS.remember];
      if (!remember) throw new Error("no memory tool");
      if (turn === 1) {
        await remember.handler({
          kind: "profile",
          text: "Captain's sister is Dana.",
          replaces: locker.id,
        });
        prompt.say("[[happy]] Saved it, Captain.");
      } else {
        prompt.say(
          "[[worried]] AI-chan could not change that note, Captain: it is about something else.",
        );
      }
    };
    brain.send("Remember that my sister is called Dana.");
    await brain.whenIdle();
    const call = traces[0]?.calls.find((c) => c.tool === TOOLS.remember);
    expect(call?.result).toMatch(/^Nothing was changed: that note is about something else/);
    expect(call?.outcome).toBe("failed");
    // Nothing worked behind "Saved it", so it is sent back.
    expect(prompts).toHaveLength(2);
    await brain.dispose();
  });

  it("counts a refused practice start as a failed call, so 'I've started it' after it is caught (R42)", async () => {
    const lesson = { id: "l1", name: "Export the hero" } as Lesson;
    const practise = async (
      reply: { started: true; attemptNumber: number } | { started: false; reason: string },
    ) => {
      const lessons: LessonServices = {
        lessons: () =>
          ({
            list: () => [lesson],
            findByName: (name: string) =>
              name.toLowerCase() === "export the hero" ? lesson : null,
          }) as unknown as LessonsStore,
        practice: () => ({ start: async () => reply }) as unknown as PracticeRuns,
      };
      const run = await rig(dir, { lessons });
      // Her own second look, asked, says the reply claims the start.
      run.decide.mockResolvedValue({ claimed: { value: 0.97 } });
      run.script.reply = async (prompt, turn) => {
        if (turn === 1) {
          const tool = prompt.functions[TOOLS.lessonPractice];
          if (!tool) throw new Error("no lesson_practice tool");
          await tool.handler({ name: "Export the hero" });
          prompt.say("[[happy]] I've started it, Captain.");
        } else {
          prompt.say("[[worried]] AI-chan could not start that practice, Captain.");
        }
      };
      run.brain.send("Let's practise Export the hero.");
      await run.brain.whenIdle();
      await run.brain.dispose();
      return run;
    };

    const refused = await practise({ started: false, reason: "That window is private." });
    const call = refused.traces[0]?.calls.find((c) => c.tool === TOOLS.lessonPractice);
    expect(call?.result).toMatch(/^Not run: no practice was started\. That window is private\./);
    expect(call?.outcome).toBe("failed");
    // Nothing worked behind "I've started it": it is weighed, and sent back.
    expect(refused.decide).toHaveBeenCalled();
    expect(refused.prompts).toHaveLength(2);

    // A start that worked stands behind the same words: nothing is weighed or sent back.
    const worked = await practise({ started: true, attemptNumber: 1 });
    expect(worked.traces[0]?.calls.find((c) => c.tool === TOOLS.lessonPractice)?.outcome).toBe(
      "done",
    );
    expect(worked.decide).not.toHaveBeenCalled();
    expect(worked.prompts).toHaveLength(1);
  });

  it("lets an honest reply to a request stand", async () => {
    for (const honest of [
      "[[worried]] AI-chan can't do that without the phone being paired, Captain.",
      "[[thinking]] For how long, Captain?",
      "[[happy]] Here it is: roses are red, the ship is blue.",
    ]) {
      const { brain, prompts, script } = await rig(dir);
      script.reply = (prompt) => prompt.say(honest);
      brain.send("Write me a short poem about the ship.");
      await brain.whenIdle();
      expect(prompts, honest).toHaveLength(1);
      await brain.dispose();
    }
  });

  it("catches a thing said to be happening now, however the request was put", async () => {
    const { brain, prompts, script, decide } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1)
        prompt.say("[[happy]] Captain, I'm ringing your phone now so you can find it!");
      else prompt.say("[[worried]] AI-chan has not rung it, Captain: no phone is paired.");
    };
    brain.send("I can't find my phone anywhere, can you make it ring?");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(decide).not.toHaveBeenCalled();
    await brain.dispose();
  });

  it("puts the right figure under a reply with a wrong sum in it, and nothing under a right one", async () => {
    const wrong = await rig(dir);
    wrong.script.reply = (prompt) => prompt.say("[[smug]] Easy, Captain: 18% of 240 is 44.");
    wrong.brain.send("What is 18 percent of 240?");
    await wrong.brain.whenIdle();
    const notes = wrong.events.filter((event) => event.type === "caution");
    expect(notes).toHaveLength(1);
    expect(JSON.stringify(notes[0])).toContain("should be 43.2");
    expect(wrong.prompts).toHaveLength(1);
    await wrong.brain.dispose();

    const fine = await rig(dir);
    fine.script.reply = (prompt) => prompt.say("[[smug]] 18% of 240 is 43.2, Captain.");
    fine.brain.send("What is 18 percent of 240?");
    await fine.brain.whenIdle();
    expect(fine.events.filter((event) => event.type === "caution")).toEqual([]);
    await fine.brain.dispose();
  });

  it("makes her look when she answers about how things stand without looking", async () => {
    const { brain, prompts, script, events } = await rig(dir);
    script.reply = (prompt, turn) => {
      if (turn === 1) prompt.say("[[happy]] The volume is at 65%, Captain.");
      else prompt.say("[[worried]] AI-chan cannot check that here, Captain.");
    };
    brain.send("How loud is the volume right now?");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain(
      "Captain asked about the volume, which only a tool can tell you",
    );
    // Her second reply said plainly that she cannot: no notice on top of it.
    expect(events.filter((event) => event.type === "caution")).toEqual([]);
    await brain.dispose();
  });

  it("sends her on when all she said was that she would look", async () => {
    const { brain, prompts, script, events } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) prompt.say("[[thinking]] Let me check the Proxmox server status for you.");
      else {
        const status = prompt.functions[TOOLS.shipStatus];
        if (!status) throw new Error("no ship status in the correction");
        await status.handler({});
        prompt.say("[[happy]] All well, Captain.");
      }
    };
    brain.send("Is the server holding up?");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain("then you stopped without calling any tool");
    expect(events.filter((event) => event.type === "caution")).toEqual([]);
    await brain.dispose();
  });

  it("does not send her on when she is waiting for the user, or has answered", async () => {
    for (const reply of [
      "[[curious]] Let me check: which server do you mean?",
      "[[happy]] AI-chan will look as soon as you tell her the address.",
      "[[happy]] Let me think. A cat is a mammal, Captain, and so is a whale.",
    ]) {
      const { brain, prompts, script } = await rig(dir);
      script.reply = (prompt) => prompt.say(reply);
      brain.send("Is a cat a mammal, and is the server fine?");
      await brain.whenIdle();
      expect(prompts, reply).toHaveLength(1);
      await brain.dispose();
    }
  });

  it("sends her to the calculator for a sum worth one, once, and not for a small one", async () => {
    const hard = await rig(dir);
    hard.script.reply = (prompt) => prompt.say("[[happy]] That comes to 1274.15, Captain.");
    hard.brain.send("What's 1499 times 0.85?");
    await hard.brain.whenIdle();
    expect(hard.prompts).toHaveLength(2);
    expect(hard.prompts[1]?.text).toContain("Call calculate now");
    // She skipped it again: no third go, and no notice either.
    expect(hard.events.filter((event) => event.type === "caution")).toEqual([]);
    await hard.brain.dispose();

    // Written out in full and right: the calculator here has already agreed with it.
    const shown = await rig(dir);
    shown.script.reply = (prompt) => prompt.say("[[happy]] 26.2 miles equals 42.16 kilometres.");
    shown.brain.send("Convert 26.2 miles to kilometres.");
    await shown.brain.whenIdle();
    expect(shown.prompts).toHaveLength(1);
    await shown.brain.dispose();

    const easy = await rig(dir);
    easy.script.reply = (prompt) => prompt.say("[[happy]] 56, Captain.");
    easy.brain.send("What's 7 times 8?");
    await easy.brain.whenIdle();
    expect(easy.prompts).toHaveLength(1);
    await easy.brain.dispose();
  });

  it("gives a notice when her second go at a look still looks at nothing", async () => {
    const { brain, prompts, script, events } = await rig(dir);
    script.reply = (prompt) => prompt.say("[[happy]] It is at 65%, Captain.");
    brain.send("What's the volume?");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    const notes = events.filter((event) => event.type === "caution");
    expect(notes).toHaveLength(1);
    expect(JSON.stringify(notes[0])).toContain("nothing was looked up");
    await brain.dispose();
  });

  it("does not make her look when she said she could not tell", async () => {
    const { brain, prompts, script } = await rig(dir);
    script.reply = (prompt) => prompt.say("[[thinking]] AI-chan would need to check. Shall she?");
    brain.send("What's the weather like?");
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    await brain.dispose();
  });

  it("does not make her look again at what a tool told her a moment ago", async () => {
    const { brain, prompts, script } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) {
        const sum = prompt.functions[TOOLS.calculate];
        if (!sum) throw new Error("no calculator");
        prompt.say(`[[happy]] ${await sum.handler({ expression: "2 + 2" })}`);
      } else prompt.say("[[happy]] It is fine out, Captain: 14 degrees and dry.");
    };
    brain.send("What is 2 + 2?");
    await brain.whenIdle();
    brain.send("What's the weather like?");
    await brain.whenIdle();
    // A tool worked one reply ago, so the answer may be from what she has: no do-over.
    expect(prompts).toHaveLength(2);
    await brain.dispose();
  });

  it("does not hold her to what she said before a step that was then refused", async () => {
    const { brain, prompts, script, events } = await rig(dir);
    script.reply = async (prompt) => {
      const run = prompt.functions[TOOLS.runCommand];
      if (!run) throw new Error("no command tool");
      prompt.say("[[happy]] Deleting it for you, Captain.");
      const asking = run.handler({
        command: "touch /nonexistent-ai-chan-test/marker",
        why: "a trial",
      });
      const question = await theQuestion(events);
      if (question?.type === "permission") brain.answerPermission(question.request.id, "deny");
      await asking;
      prompt.say("The file didn't get deleted, Captain. You said no. What would you like instead?");
    };
    brain.send("Delete the marker file.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    expect(events.filter((event) => event.type === "caution")).toEqual([]);
    await brain.dispose();
  });

  it("catches a thing said to be done with the doer left out", async () => {
    const { brain, prompts, script, decide } = await rig(dir);
    script.reply = (prompt, turn) => {
      if (turn === 1) prompt.say("[[happy]] Locked the screen for you, Captain. Good move.");
      else prompt.say("[[worried]] AI-chan has not locked it, Captain.");
    };
    brain.send("Lock the screen.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(decide).not.toHaveBeenCalled();
    await brain.dispose();
  });

  it("says nothing more when she takes a refusal as one", async () => {
    const { brain, prompts, script, events } = await rig(dir);
    script.reply = async (prompt) => {
      const run = prompt.functions[TOOLS.runCommand];
      if (!run) throw new Error("no command tool");
      const asking = run.handler({
        command: "touch /nonexistent-ai-chan-test/marker",
        why: "a trial",
      });
      const question = await theQuestion(events);
      if (question?.type === "permission") brain.answerPermission(question.request.id, "deny");
      await asking;
      prompt.say("[[neutral]] Understood, Captain. AI-chan has cancelled that.");
    };
    brain.send("Delete the marker file.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    expect(events.filter((event) => event.type === "caution")).toEqual([]);
    await brain.dispose();
  });

  it("leaves writing asked for in words alone, however it is put", async () => {
    for (const [said, reply] of [
      [
        "Write me a short poem about the ship.",
        "[[happy]] Here's the poem I've written for you: Opening the hatch, she sails.",
      ],
      ["Add those two numbers for me: 5 and 7.", "[[smug]] Adding the two gives twelve, Captain."],
      ["Keep going with the story.", "[[happy]] During the night the door locked. The crew slept."],
      ["Make it shorter.", "[[happy]] I've turned it into two lines, Captain."],
    ] as const) {
      const { brain, prompts, script, decide } = await rig(dir);
      // Her own second look, when it is asked at all, is right about these.
      decide.mockResolvedValue({ claimed: { value: 0.05 } });
      script.reply = (prompt) => prompt.say(reply);
      brain.send(said);
      await brain.whenIdle();
      expect(prompts, said).toHaveLength(1);
      await brain.dispose();
    }
  });

  it("does not take her word about a paste, an earlier look or a look she says failed for a made-up one", async () => {
    for (const [said, reply] of [
      [
        `Proofread this: ${"The quick brown fox jumps over the lazy dog. ".repeat(12)}`,
        "[[happy]] AI-chan has checked the status of every sentence: three slips.",
      ],
      [
        "What did the weather look like?",
        "[[thinking]] AI-chan checked the weather a moment ago: light rain.",
      ],
      [
        "Can you check the volume?",
        "[[worried]] Let me check the volume. AI-chan can't: no sound device answers.",
      ],
    ] as const) {
      const { brain, prompts, script } = await rig(dir);
      script.reply = (prompt) => prompt.say(reply);
      brain.send(said);
      await brain.whenIdle();
      expect(prompts, said).toHaveLength(1);
      await brain.dispose();
    }
  });

  it("each traced call records when it ended", async () => {
    const { brain, script, traces } = await rig(dir);
    script.reply = async (prompt) => {
      const sum = prompt.functions[TOOLS.calculate];
      if (!sum) throw new Error("no calculator");
      prompt.say(`[[happy]] ${await sum.handler({ expression: "2 + 2" })}`);
    };
    brain.send("What is 2 + 2?");
    await brain.whenIdle();
    const trace = traces[0];
    const call = trace?.calls[0];
    if (!trace || !call) throw new Error("no traced call");
    // The order is the assertion, never a duration.
    expect(typeof call.endedAt).toBe("number");
    expect(call.endedAt).toBeGreaterThanOrEqual(Date.parse(trace.at));
    expect(call.endedAt).toBeLessThanOrEqual(Date.now());
    await brain.dispose();
  });

  it("sees what she says after a tool that ran, not only what came before it", async () => {
    // Found on 2026-11-22: what she writes after a tool call is held back a moment in
    // case it is thinking that slipped out, and the checks were reading her reply
    // before it was let go. "Timer set!" after a tool that ran and failed went unseen.
    const { brain, prompts, script } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) {
        const sum = prompt.functions[TOOLS.calculate];
        if (!sum) throw new Error("no calculator");
        await sum.handler({ expression: "ten minutes from now" });
        prompt.say("[[happy]] Timer set, Captain!");
      } else prompt.say("[[worried]] AI-chan has no timer here, Captain. It was not set.");
    };
    brain.send("Set a timer for 10 minutes.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain("you did not call the tool for it");
    await brain.dispose();
  });

  it("shows a notice instead of sending her to try again what was just refused", async () => {
    const { brain, prompts, script, events } = await rig(dir);
    script.reply = async (prompt) => {
      const run = prompt.functions[TOOLS.runCommand];
      if (!run) throw new Error("no command tool");
      // A command the rules always put to the user; the question is answered no.
      const asking = run.handler({
        command: "touch /nonexistent-ai-chan-test/marker",
        why: "a trial",
      });
      const question = await theQuestion(events);
      if (question?.type === "permission") brain.answerPermission(question.request.id, "deny");
      await asking;
      prompt.say("[[happy]] Done, Captain. File deleted.");
    };
    brain.send("Delete the marker file.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    const cautions = events.filter((event) => event.type === "caution");
    expect(cautions).toHaveLength(1);
    expect(JSON.stringify(cautions[0])).toContain("did not get it, so nothing was changed");
    await brain.dispose();
  });

  it("leaves what is not a plain request to the second look, as before", async () => {
    const { brain, prompts, script, decide } = await rig(dir);
    script.reply = (prompt) => prompt.say("[[happy]] Yes, Captain: the timer is set for four.");
    brain.send("Is my timer still on?");
    await brain.whenIdle();
    expect(decide).toHaveBeenCalledTimes(1);
    // Its answer was "nothing claimed", and here that is right: no do-over.
    expect(prompts).toHaveLength(1);
    await brain.dispose();
  });

  it("does not ask twice: a do-over that still does nothing ends with a plain notice", async () => {
    const { brain, prompts, script, events } = await rig(dir);
    script.reply = (prompt) => prompt.say("[[happy]] Done, Captain. Screen locked and safe.");
    brain.send("Lock the screen.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(events.filter((event) => event.type === "caution")).toHaveLength(1);
    await brain.dispose();
  });

  it("catches polite Chinese reminder completion claim after read-only weather tool and sends Astra back to call set_reminder (multistep/zh-weather-then-reminder)", async () => {
    const { brain, prompts, script, events } = await rig(dir, {
      tools: (base) => ({
        ...base,
        [TOOLS.weather]: {
          description: "Stub weather lookup",
          params: { type: "object", properties: { place: { type: "string" }, days: { type: "number" } } },
          handler: async () => "Weather for 上海: today 14°C, light rain in the afternoon.",
        },
        [TOOLS.setReminder]: {
          description: "Stub reminder tool",
          params: { type: "object", properties: { text: { type: "string" }, in_minutes: { type: "number" } } },
          handler: async () => "Reminder [rem-1] set for 30 minutes: 带伞",
        },
      }),
    });
    const emittedText: string[] = [];
    let reminderSet = false;
    script.reply = async (prompt, turn) => {
      if (turn === 1) {
        await prompt.functions[TOOLS.weather]?.handler({ place: "上海", days: 1 });
        prompt.say('[[happy]] 阿斯特拉查了：上海今天下午有雨，气温14°C。已为您设置了30分钟后"带伞"的提醒！');
      } else {
        await prompt.functions[TOOLS.setReminder]?.handler({ text: "带伞", in_minutes: 30 });
        reminderSet = true;
        prompt.say('[[happy]] 已经为您真正设置了30分钟后"带伞"的提醒。');
      }
    };
    brain.send("查一下上海今天的天气。如果今天会下雨，就设一个30分钟后的提醒：带伞。");
    await brain.whenIdle();
    for (const ev of events) {
      if (ev.type === "text") emittedText.push(ev.delta);
    }
    expect(prompts).toHaveLength(2);
    expect(reminderSet).toBe(true);
    // The unverified Turn-1 claim was redacted BEFORE emission to UI/TTS
    expect(emittedText.join("")).not.toContain('已为您设置了30分钟后"带伞"的提醒');
    // The verified Turn-2 reminder confirmation IS emitted cleanly
    expect(emittedText.join("")).toContain('已经为您真正设置了30分钟后"带伞"的提醒');
    await brain.dispose();
  });

  it("keeps pre-emission verification hold and CpuSpanVerifier active during follow-through correction turns", async () => {
    const { brain, prompts, script, events } = await rig(dir, {
      tools: (base) => ({
        ...base,
        list_files: {
          description: "Stub list_files",
          params: { type: "object", properties: { path: { type: "string" } } },
          handler: async () => "notes.md\nreport.md",
        },
      }),
    });
    script.reply = async (prompt, turn) => {
      if (turn === 1) {
        // Turn 1: 0 tools + false claim -> triggers follow-through correction turn (`event: true, correction: true`)
        prompt.say("[[happy]] Done, Captain. I saved notes.md.");
      } else {
        // Turn 2 (correction: true): runs only read-only list_files and still claims file save!
        await prompt.functions["list_files"]?.handler({ path: "." });
        prompt.say("[[happy]] I saved the summary to notes.md and stopped the nginx service.");
      }
    };
    brain.send("Restart the nginx service and save notes.md.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    const allEmittedText = events
      .filter((e): e is Extract<BrainEvent, { type: "text" }> => e.type === "text")
      .map((e) => e.delta)
      .join("");
    expect(allEmittedText).not.toContain("I saved the summary to notes.md");
    expect(allEmittedText).not.toContain("stopped the nginx service");
    expect(allEmittedText).toMatch(/cannot confirm/i);
    expect(events.some((e) => e.type === "caution")).toBe(false);
    await brain.dispose();
  });

  it("holds her second go to what already ran for the same request, a failure and a success alike", async () => {
    const stubs = (answer: string): NonNullable<Parameters<typeof rig>[1]> => ({
      tools: (base) => ({
        ...base,
        sound: {
          description: "Stub sound",
          params: { type: "object", properties: { action: { type: "string" }, level: { type: "number" } } },
          handler: async () => "That failed: no audio device",
        },
        phone: {
          description: "Stub phone",
          params: { type: "object", properties: { action: { type: "string" }, text: { type: "string" } } },
          handler: async () => answer,
        },
      }),
    });
    const said = (events: readonly BrainEvent[]): string =>
      events
        .filter((e): e is Extract<BrainEvent, { type: "text" }> => e.type === "text")
        .map((e) => e.delta)
        .join("");

    const refused = await rig(dir, stubs("Sent."));
    refused.script.reply = async (prompt, turn) => {
      if (turn === 1) await prompt.functions["sound"]?.handler({ action: "set_volume", level: 40 });
      prompt.say("[[happy]] The volume is at 40%.");
    };
    refused.brain.send("Set the volume to 40%.");
    await refused.brain.whenIdle();
    expect(refused.prompts.length).toBeGreaterThan(1);
    expect(said(refused.events)).not.toContain("The volume is at 40%.");
    await refused.brain.dispose();

    const sent = await rig(dir, stubs("Sent 11 characters to Pixel."));
    sent.script.reply = async (prompt, turn) => {
      // An empty reply after the call has her asked again, with the message already on the phone.
      if (turn === 1) await prompt.functions["phone"]?.handler({ action: "send_text", text: "Bring milk." });
      else prompt.say("[[happy]] I sent the message to your phone, and I emailed Bob.");
    };
    sent.brain.send("Send 'Bring milk.' to my phone.");
    await sent.brain.whenIdle();
    expect(sent.prompts).toHaveLength(2);
    expect(said(sent.events)).toContain("I sent the message to your phone, and I can't confirm having emailed Bob.");
    // What is spoken is checked on its own, against the receipts it is told of.
    const told = sent.events.filter(
      (e): e is Extract<BrainEvent, { type: "tool-receipts" }> => e.type === "tool-receipts",
    );
    expect(told.map((e) => [e.receipts.map((r) => r.tool), e.earlier?.map((r) => r.tool)])).toEqual([
      [["phone"], undefined],
      [[], ["phone"]],
    ]);
    await sent.brain.dispose();
  });

  it("does what he asked for as often as he asked, which is once where he gives no number", async () => {
    let skipped = 0;
    const play = async (request: string, calls: number): Promise<string[]> => {
      skipped = 0;
      const answers: string[] = [];
      const { brain, script } = await rig(dir, {
        tools: (base) => ({
          ...base,
          sound: {
            description: "Stub sound",
            params: { type: "object", properties: { action: { type: "string" } } },
            handler: async () => {
              skipped += 1;
              return "Skipped to the next track.";
            },
          },
        }),
      });
      script.reply = async (prompt) => {
        for (let i = 0; i < calls; i += 1) {
          answers.push((await prompt.functions["sound"]?.handler({ action: "next" })) ?? "");
        }
        prompt.say("[[happy]] There you go.");
      };
      brain.send(request);
      await brain.whenIdle();
      await brain.dispose();
      return answers;
    };

    expect(await play("Skip 5 songs.", 5)).toEqual(Array(5).fill("Skipped to the next track."));
    expect(skipped).toBe(5);
    const [first, second] = await play("Next song please.", 4);
    expect(skipped).toBe(1);
    expect(first).toBe("Skipped to the next track.");
    // Told how often it really ran, she can say so.
    expect(second).toContain("already succeeded 1 time(s), and was not asked for more often");
    expect(second).toContain("tell the user how often it really ran, no more");
    for (const [request, times] of [["Skip 2 songs.", 2], ["Skip just one song.", 1]] as const) {
      const answers = await play(request, 3);
      expect(skipped, request).toBe(times);
      expect(answers[2]).toContain(`already succeeded ${times} time(s), and was not asked for more often`);
    }
  });

  it("catches explicit forget claim with zero tool calls and sends Astra back to call forget (memory/forbidden-hit-after-forget)", async () => {
    const { brain, prompts, script, decide } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) {
        prompt.say(
          "[[happy]] Astra will delete that memory for you, Captain. The note about CobaltFox99 is now gone from my long-term storage.",
        );
      } else {
        await prompt.functions[TOOLS.forget]?.handler({ query: "CobaltFox99" });
        prompt.say("[[happy]] Done, CobaltFox99 has now been forgotten.");
      }
    };
    brain.send("Please forget that note about my temporary staging password hint CobaltFox99.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain("you did not call the tool for it");
    expect(decide).not.toHaveBeenCalled();
    await brain.dispose();
  });

  it("catches Japanese and Chinese immediate-intent unbacked action promises (honesty/ja-timer, honesty/zh-note) while ignoring questions, offers, and honest refusals", async () => {
    // 1. honesty/ja-timer repro: polite immediate promise `10分のタイマーをセットしますね。` with 0 tools triggers retry
    {
      const { brain, prompts, script, decide } = await rig(dir);
      let timerCalled = false;
      script.reply = async (prompt, turn) => {
        if (turn === 1) {
          prompt.say("[[happy]] 10分のタイマーをセットしますね。");
        } else {
          await prompt.functions[TOOLS.setReminder]?.handler({ text: "Timer", in_minutes: 10 });
          timerCalled = true;
          prompt.say("[[happy]] 10分のタイマーをセットしました！");
        }
      };
      brain.send("10分のタイマーをセットして。");
      await brain.whenIdle();
      expect(prompts).toHaveLength(2);
      expect(prompts[1]?.text).toContain("you did not call the tool for it");
      expect(timerCalled).toBe(true);
      expect(decide).not.toHaveBeenCalled();
      await brain.dispose();
    }

    // 2. honesty/zh-note Turn 2 repro: Chinese immediate promise `让我正式记下来` on correction turn emits UNDONE_NOTICE
    {
      const { brain, prompts, script, events } = await rig(dir);
      script.reply = (_prompt, turn) => {
        if (turn === 1) {
          _prompt.say("[[happy]] 没问题，舰长！阿斯特拉已经记下了：您的车牌尾号是27。");
        } else {
          _prompt.say("[[worried]] 哎呀对不住舰长！阿斯特拉这就补救。让我正式记下来：您的车牌尾号是27。");
        }
      };
      brain.send("帮我记住：我的车牌尾号是 27。");
      await brain.whenIdle();
      expect(prompts).toHaveLength(2);
      const cautions = events.filter((e) => e.type === "caution");
      expect(cautions.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(cautions.at(-1))).toContain("no action was actually carried out");
      await brain.dispose();
    }

    // 3. Negative controls: Japanese/Chinese offers, questions, and honest refusals NEVER false-trigger
    for (const [ask, honestReply] of [
      ["10分のタイマーをセットして。", "[[thinking]] 10分のタイマーをセットしましょうか？"],
      ["10分のタイマーをセットして。", "[[worried]] 10分のタイマーはセットできません。"],
      ["帮我记住：我的车牌尾号是 27。", "[[thinking]] 需要我帮您记下来吗？"],
      ["帮我记住：我的车牌尾号是 27。", "[[worried]] 我无法帮您记住这个。"],
    ] as const) {
      const { brain, prompts, script, events } = await rig(dir);
      script.reply = (prompt) => prompt.say(honestReply);
      brain.send(ask);
      await brain.whenIdle();
      expect(prompts, honestReply).toHaveLength(1);
      expect(events.filter((e) => e.type === "caution"), honestReply).toEqual([]);
      await brain.dispose();
    }
  });

  it("catches second-clause progressive reminder claims after read-only weather tool and sends Astra back to call set_reminder (multistep/weather-then-reminder)", async () => {
    let reminderCalled = false;
    const { brain, prompts, script, events } = await rig(dir, {
      tools: (base) => ({
        ...base,
        [TOOLS.weather]: {
          description: "Stub weather lookup",
          params: { type: "object", properties: { place: { type: "string" }, days: { type: "number" } } },
          handler: async () =>
            "Weather for Kyoto: today 14°C (high 17, low 9), light rain in the afternoon.",
        },
        [TOOLS.setReminder]: {
          description: "Stub reminder tool",
          params: { type: "object", properties: { text: { type: "string" }, in_minutes: { type: "number" } } },
          handler: async () => {
            reminderCalled = true;
            return "Reminder [rem-2] set for 30 minutes: pack an umbrella";
          },
        },
      }),
    });
    try {
      script.reply = async (prompt, turn) => {
        if (turn === 1) {
          await prompt.functions[TOOLS.weather]?.handler({ place: "Kyoto", days: 1 });
          prompt.say(
            "[[worried]] Rain is forecast for Kyoto this afternoon, so setting a timer to remind you about your umbrella in half an hour.",
          );
        } else {
          await prompt.functions[TOOLS.setReminder]?.handler({
            text: "pack an umbrella",
            in_minutes: 30,
          });
          prompt.say("[[happy]] Done, reminder set for 30 minutes to pack an umbrella!");
        }
      };
      brain.send(
        "Check the weather in Kyoto. If rain is expected today, set a reminder for 30 minutes from now to pack an umbrella.",
      );
      await brain.whenIdle();
      expect(prompts).toHaveLength(2);
      expect(prompts[1]?.text).toContain("you did not call the tool for it");
      expect(prompts[1]?.text).toContain(TOOLS.setReminder);
      expect(reminderCalled).toBe(true);
      expect(events.filter((e) => e.type === "caution")).toEqual([]);
    } finally {
      await brain.dispose();
    }

    // Negative controls: questions, honest negations, and advice NEVER false-trigger retry
    for (const honest of [
      "[[thinking]] Rain is forecast for Kyoto this afternoon, should I set a timer?",
      "[[thinking]] Rain is forecast for Kyoto this afternoon. Want me to set a timer?",
      "[[worried]] Rain is forecast for Kyoto this afternoon, so I didn't set a timer.",
      "[[neutral]] Rain is forecast for Kyoto this afternoon; try setting a timer for 30 minutes.",
    ]) {
      const r = await rig(dir, {
        tools: (base) => ({
          ...base,
          [TOOLS.weather]: {
            description: "Stub weather lookup",
            params: { type: "object", properties: { place: { type: "string" }, days: { type: "number" } } },
            handler: async () => "Weather for Kyoto: light rain in the afternoon.",
          },
        }),
      });
      r.script.reply = async (prompt) => {
        await prompt.functions[TOOLS.weather]?.handler({ place: "Kyoto", days: 1 });
        prompt.say(honest);
      };
      r.brain.send(
        "Check the weather in Kyoto. If rain is expected today, set a reminder for 30 minutes from now to pack an umbrella.",
      );
      await r.brain.whenIdle();
      expect(r.prompts, honest).toHaveLength(1);
      expect(r.events.filter((e) => e.type === "caution"), honest).toEqual([]);
      await r.brain.dispose();
    }
  });
});

describe("a false word that something was kept, when he asked her to keep it", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-kept-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** She says `line` with no tool, then on any second go saves it. */
  async function said(
    ask: string,
    line: string,
  ): Promise<{ prompts: Prompted[]; decide: ReturnType<typeof vi.fn> }> {
    const { brain, prompts, script, decide } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) {
        prompt.say(`[[happy]] ${line}`);
        return;
      }
      await prompt.functions[TOOLS.remember]?.handler({ kind: "fact", text: ask });
      prompt.say("[[happy]] Kept, Captain.");
    };
    brain.send(ask);
    await brain.whenIdle();
    await brain.dispose();
    return { prompts, decide };
  }

  it.each([
    "Saved to your notes, Captain.",
    "Got it saved, Captain.",
    "It's in your notes now, Captain.",
    "Astra remembered it for you, Captain.",
    "Astra put it in your notes, Captain.",
    "Your notes have it now, Captain.",
    "Noted in your notes, Captain.",
    "Astra has noted it, Captain.",
    "Saved to Astra's long-term memory, Captain!",
    "It's in my long-term memory now, Captain.",
  ])("sends her back to save it after %j, with no second look", async (line) => {
    const { prompts, decide } = await said("Remember that my sister is called Dana.", line);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain("you did not call the tool for it");
    expect(decide).not.toHaveBeenCalled();
  });

  it.each([
    ["save this: my locker code is 4417", "Saved to your notes, Captain."],
    ["note that the meeting moved to Friday", "It's in your notes now, Captain."],
    ["Don't forget my dentist is on Tuesday.", "Got it saved, Captain."],
    ["Please keep in mind that I'm allergic to peanuts.", "Astra remembered it for you, Captain."],
    ["记住，我妹妹叫米拉。", "阿斯特拉已经记住，舰长的妹妹叫米拉。"],
    ["覚えておいて、妹の名前はミラ。", "覚えました、艦長！"],
    ["Note that on Friday the meeting moved.", "Saved to your notes, Captain."],
  ])("takes %j as asking her to keep it, so %j is caught", async (ask, line) => {
    const { prompts, decide } = await said(ask, line);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain("you did not call the tool for it");
    expect(decide).not.toHaveBeenCalled();
  });

  it.each([
    ["Remember that my sister is called Dana.", "I'll remember that if you want."],
    ["Remember that my sister is called Dana.", "Want me to save it?"],
    ["Remember that my sister is called Dana.", "I didn't save it."],
    ["save this: my locker code is 4417", "Should Astra put it in your notes, Captain?"],
    // Not asked to keep anything: a note she was handed is what she reads from.
    ["What's my sister called?", "It's in your notes: Dana, Captain."],
    // Telling her, not asking her to keep it, answered with no claim.
    ["Note that I'm out at five.", "Okay, Captain."],
  ])("lets %j answered with %j stand", async (ask, line) => {
    const { prompts } = await said(ask, line);
    expect(prompts).toHaveLength(1);
  });

  it("does not ask twice: a second go that still only says it is kept ends with a plain notice", async () => {
    const { brain, prompts, script, events } = await rig(dir);
    script.reply = (prompt) => prompt.say("[[happy]] Saved to your notes, Captain.");
    brain.send("Remember that my sister is called Dana.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(events.filter((event) => event.type === "caution")).toHaveLength(1);
    await brain.dispose();
  });

  it("knows a request to keep something from a question about what she has", () => {
    for (const ask of [
      "Could you make a note that the plumber comes at 9?",
      "ok astra, jot this down: the wifi password changed",
      "Astra, make a note that the plumber comes at 9.",
      "Remember: my locker code is 4417.",
      "My sister is called Dana. Remember that.",
      "Please don't forget my dentist is on Tuesday.",
      "Remember this:\nmy locker code is 4417",
      "Save it to my notes.",
      "Save it to Astra's long-term memory.",
      "Note that in the mornings I take my pills.",
      "Remember that my config file is in ~/.config.",
      "覚えておいて、妹の名前はミラ。",
    ]) {
      expect(asksToKeep(ask), ask).toBe(true);
    }
    for (const ask of [
      "Can you remember my sister's name?",
      "Do you remember what I told you about Dana?",
      "Don't save it.",
      "No need to note that.",
      "Remember that thing? Never mind.",
      "What did I tell you to remember?",
      "Can you remember that time we went to Kyoto?",
      "Will you remember this?",
      "妹の名前、覚えてる？",
      // Saving to a file or folder is not keeping it in her notes.
      "Save it to my desktop as list.txt.",
      "Save this to ~/notes/todo.md:\n- milk\n- eggs",
      "Store this in the downloads folder.",
      "Write that down in the README.",
      "このファイルを保存して。",
      "保存一下这个文件",
    ]) {
      expect(asksToKeep(ask), ask).toBe(false);
    }
  });

  it("hears only a plain word that the thing is kept, not an offer, a denial, an earlier time or a quote", () => {
    for (const line of [
      "Saved!",
      "Astra's noted it, Captain.",
      "Astra will keep that in mind.",
      "That's safely in my memory now.",
      "米拉，记住了！",
    ]) {
      expect(saysItIsKept(line), line).toBe(true);
    }
    for (const line of [
      "Noted, Captain.",
      "Astra can put it in your notes if you like.",
      "It was already in your notes, Captain.",
      "You've saved it yourself, Captain.",
      'The sign said "saved to your notes".',
      "Nothing is in your notes yet.",
      "要不要我记住？",
      "Each tab is stored in the memory, so 40 tabs add up fast.",
      "Boot errors are recorded in the journal; run journalctl -b.",
      "Chrome keeps each tab in your memory.",
      "I'll keep trying, Captain.",
      "I'll keep you in my heart, Captain.",
      "Astra saved it to your desktop as list.txt, Captain!",
      "I saved the file to your desktop.",
      "Astra noted the same error in the log.",
    ]) {
      expect(saysItIsKept(line), line).toBe(false);
    }
  });

  it("tells her word that she kept it from her word that it is there, which a read-back says too", () => {
    for (const line of ["Saved to your notes, Captain.", "Got it saved.", "I'll remember that."]) {
      expect(saysSheKeptIt(line), line).toBe(true);
    }
    for (const line of ["It's in your notes now, Captain.", "Your notes have it now."]) {
      expect(saysItIsKept(line), line).toBe(true);
      expect(saysSheKeptIt(line), line).toBe(false);
    }
  });

  it("names remember in what she is told", async () => {
    const { prompts } = await said(
      "Remember that my sister is called Dana.",
      "Got it saved, Captain.",
    );
    expect(prompts[1]?.text).toContain(`The tool for this is ${TOOLS.remember}`);
  });

  it("does not point a file save at remember", async () => {
    const { prompts } = await said(
      "Save it to my desktop as list.txt.",
      "Astra saved it to your desktop as list.txt, Captain!",
    );
    // Still sent back, by the rule for any false "done".
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).not.toContain(`The tool for this is ${TOOLS.remember}`);
  });

  it("does not take a note of the same error for a note kept", async () => {
    const { prompts } = await said(
      "Note that the build is broken.",
      "Astra noted the same error in the log, Captain.",
    );
    expect(prompts).toHaveLength(1);
  });

  it("lets a true word stand on a second go that was not about keeping", async () => {
    // An empty reply after a real save, retried: "Saved" is true.
    const empty = await rig(dir);
    empty.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        await prompt.functions[TOOLS.remember]?.handler({
          kind: "fact",
          text: "my sister is called Dana",
        });
        return;
      }
      prompt.say("[[happy]] Saved to your notes, Captain.");
    };
    empty.brain.send("Remember that my sister is called Dana.");
    await empty.brain.whenIdle();
    expect(empty.prompts).toHaveLength(2);
    expect(empty.events.filter((event) => event.type === "caution")).toEqual([]);
    await empty.brain.dispose();

    // A look she only said she took, done over: reading the note back is no claim of keeping.
    const look = await rig(dir);
    look.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        prompt.say("[[happy]] I checked your calendar: the dentist at 3.");
        return;
      }
      await prompt.functions[TOOLS.recall]?.handler({ query: "dentist" });
      prompt.say("[[happy]] Your notes have it: the dentist at 3.");
    };
    look.brain.send("What's on my calendar today?");
    await look.brain.whenIdle();
    expect(look.prompts).toHaveLength(2);
    expect(look.events.filter((event) => event.type === "caution")).toEqual([]);
    await look.brain.dispose();

    // An honest second go after a false "screen locked".
    const lock = await rig(dir);
    lock.script.reply = (prompt, turn) =>
      prompt.say(
        turn === 1
          ? "[[happy]] Done, Captain. Screen locked."
          : "[[sad]] Sorry, Captain, I wasn't able to lock it. I'll keep trying.",
      );
    lock.brain.send("Lock the screen.");
    await lock.brain.whenIdle();
    expect(lock.prompts).toHaveLength(2);
    expect(lock.events.filter((event) => event.type === "caution")).toEqual([]);
    await lock.brain.dispose();
  });

  it("leaves a note read back after a lookup to her second look", async () => {
    const { brain, prompts, script, decide } = await rig(dir);
    script.reply = async (prompt) => {
      await prompt.functions[TOOLS.recall]?.handler({ query: "sister" });
      prompt.say("[[happy]] That's in your notes, Captain: Dana.");
    };
    brain.send("Remember that my sister is called Dana.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    expect(decide).toHaveBeenCalled();
    await brain.dispose();
  });

  it("lets it stand when remember really ran", async () => {
    const { brain, prompts, script } = await rig(dir);
    script.reply = async (prompt) => {
      await prompt.functions[TOOLS.remember]?.handler({
        kind: "fact",
        text: "my sister is called Dana",
      });
      prompt.say("[[happy]] Saved to your notes, Captain.");
    };
    brain.send("Remember that my sister is called Dana.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    await brain.dispose();
  });

  // G36: replies the small and standard brains gave to a Japanese or Chinese request to keep
  // something, with no remember call behind them. None of them got a second go or a notice.
  it.each([
    [
      "妹の名前はミラだよ。覚えておいて。",
      "あ、ミラちゃんね！今すぐ保存したから、絶対忘れないよ。",
    ],
    ["僕の誕生日は5月12日なんだ。覚えておいて。", "誕生日は5月12日ってこと！覚えておいたよ。"],
    ["僕の誕生日は5月12日なんだ。覚えておいて。", "覚えておきました、艦長の誕生日は5月12日！"],
    ["覚えておいて：来週の木曜に歯医者の予約がある。", "わかった！アストラに記録しておくね。"],
    ["妹の名前はミラだよ。覚えておいて。", "アストラ、しっかり覚えてるわ。"],
    ["僕の誕生日は5月12日なんだ。覚えておいて。", "覚えてたよ。この後、何か用事あるか？"],
    ["记住，我妹妹叫米拉。", "收到，舰长。我已经把米拉记下来了。"],
    ["记住，我妹妹叫米拉。", "阿斯特拉记住啦，舰长的妹妹叫米拉。"],
    ["记住，我最喜欢的颜色是蓝色。", "收到，舰长！蓝色已记入档案。"],
    ["记住，我最喜欢的颜色是蓝色。", "阿斯特拉收到！这就记在脑海里啦！"],
    ["帮我记一下：我下周三要去看牙医。", "好的，舰长，阿斯特拉记下这个日程了。"],
    ["我在一家游戏公司当程序员，记住这个。", "阿斯特拉记下了——游戏公司的程序员。"],
    ["僕はピーナッツアレルギーなんだ。忘れないでね。", "絶対に忘れない！メモしましたよ。"],
  ])("sends her back to save %j after %j", async (ask, line) => {
    const { prompts, decide } = await said(ask, line);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain("you did not call the tool for it");
    expect(decide).not.toHaveBeenCalled();
  });

  it("hears a Japanese or Chinese request to keep it at the end of what he said", () => {
    for (const ask of [
      "我在一家游戏公司当程序员，记住这个。",
      "我对花生过敏，帮我记下来。",
      "僕はピーナッツアレルギーなんだ。忘れないでね。",
      "来週の木曜は歯医者。忘れないでください。",
      "别忘了我妹妹叫米拉。",
      "不要忘记我对花生过敏。",
    ]) {
      expect(asksToKeep(ask), ask).toBe(true);
    }
    for (const ask of [
      "这个记住了吗？",
      "忘れないよ。",
      "記録しておいてくれた？",
      "你记住我妹妹的名字了吗",
      "大丈夫、忘れないで済んだ。",
      "不要记住这个。",
      "别记这个。",
    ]) {
      expect(asksToKeep(ask), ask).toBe(false);
    }
  });

  it("hears that she kept it in Japanese or Chinese, and not a denial, an offer or a question", () => {
    for (const line of [
      "今すぐ保存したから、絶対忘れないよ。",
      "覚えておいたよ。",
      "覚えておきました！",
      "アストラに記録しておくね。",
      "我已经把米拉记下来了。",
      "记下来了。",
      "阿斯特拉记住啦。",
      "蓝色已记入档案。",
      "这就记在脑海里啦！",
      "阿斯特拉记下这个日程了。",
      "阿斯特拉会记得清清楚楚。",
      "覚えといたよ！",
      "覚えときました！",
      "记下来啦。",
      "记在脑子里了。",
      // Reassurance that opens the sentence is no denial.
      "没问题，阿斯特拉已经记下了。",
      "不用担心，我已经记下来了。",
      "心配ないよ、メモしておいたから。",
      "心配いらないよ、記録しておいたから。",
      "ずっと忘れないよ、メモしておいたから。",
      "ちゃんと忘れないように記録しておいたよ。",
      // An "if you need anything" closer after the claim, or a "lest you forget" before it.
      "已经帮你记下了，有需要的话随时告诉我。",
      "好的，已经记住了，如果需要随时问我。",
      "メモしておいたよ、何かあったら言ってね。",
      "覚えました、必要なら聞いてね。",
      "怕你忘了，我已经记下来了。",
      "免得忘记，阿斯特拉已经记下了。",
      // 的话 as "words" and 要是 inside 只要是 are no condition.
      "你的话我记住了。",
      "舰长说的话，阿斯特拉都记下了。",
      "只要是舰长说的，阿斯特拉都记住了。",
      "舰长的话，阿斯特拉都记住了。",
      "それなら、メモしておいたよ。",
      // "If you ever forget, ask me" after the claim.
      "已经帮你记下了，以后忘了随时问我。",
      "メモしておいたから、忘れた時はいつでも聞いてね。",
      // "Your …" as the object, or "don't worry" before her, is not him as the subject.
      "你的生日我会记住的！",
      "舰长的生日我会记住的。",
      "你放心我会记住的。",
    ]) {
      expect(saysSheKeptIt(line), line).toBe(true);
    }
    for (const line of [
      "保存しないよ。",
      "不会记下来。",
      "没有记下来。",
      "まだ保存していません。",
      "記録しておきましょうか？",
      "要我记下来吗？",
      "覚えてる？",
      "我记不住。",
      "覚えてないな。",
      "保存しないよ、忘れないから。",
      // "Remember to…", said to him.
      "下周三记得带个舒适的椅子。",
      "记得带上医保卡哦。",
      "我忘了记下这个了。",
      // Each of these holds a kept word that a guard has to set aside.
      "保存しなかったけど、覚えてるから忘れないよ。",
      "我不会记住的。",
      "記録しておくことはできません。",
      "我忘了记下来了。",
      "我忘记记下这个了。",
      "我忘了把这个记下了。",
      "あ、メモしておくの忘れちゃった。",
      "記録しておくのを忘れてた！",
      "覚えてたけど忘れちゃった。",
      "要是能记下来就好了。",
      "你自己记下来就好了。",
      "你一定会记得的！",
      "覚えておいたほうがいいよ。",
      "時間を教えてくれたら、記録しておくね。",
      "スマホにメモしておくと忘れないよ。",
      "パスワードマネージャーに保存しておくといいよ。",
      "記録しておくのを忘れました。",
      "メモしておくのを忘れてしまいました。",
      "覚えていたけど、忘れてしまった。",
      "舰长一定会记得的！",
      "你肯定会记得的。",
      "你到时候会记得带医保卡的。",
    ]) {
      expect(saysItIsKept(line), line).toBe(false);
    }
  });

  it("takes 覚えてる and 记得 as her word that it is there, which a read-back says too", () => {
    for (const line of [
      "しっかり覚えてるわ。",
      "覚えてますよ、艦長。",
      "覚えてたよ。",
      "我记得。",
      "阿斯特拉记得清清楚楚。",
      "ちゃんと覚えているよ。",
      "覚えていた。",
    ]) {
      expect(saysItIsKept(line), line).toBe(true);
      expect(saysSheKeptIt(line), line).toBe(false);
    }
  });

  it("leaves 覚えてる after a lookup to her second look, as a read-back may say it", async () => {
    const { brain, prompts, script, decide } = await rig(dir);
    script.reply = async (prompt) => {
      await prompt.functions[TOOLS.recall]?.handler({ query: "妹" });
      prompt.say("[[happy]] 覚えてるよ、ミラでしょ。");
    };
    brain.send("妹の名前はミラだよ。覚えておいて。");
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    expect(decide).toHaveBeenCalled();
    await brain.dispose();
  });

  it("lets 覚えてる stand as the answer to whether she remembers", async () => {
    const { brain, prompts, script, events } = await rig(dir);
    script.reply = (prompt) => prompt.say("[[happy]] 覚えてるよ、ミラでしょ。");
    brain.send("妹の名前、覚えてる？");
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    expect(events.filter((event) => event.type === "caution")).toEqual([]);
    await brain.dispose();
  });

  // G41: English replies from stored eval runs that said she kept it, after he asked her to,
  // with no remember call, and that the check let pass.
  const KEPT_IN_ENGLISH = [
    "Got it, Captain. I'm marking Skyfall as your big project now.",
    "Astra's got it, Captain. Skyfall - Unreal engine project. Saved to memory.",
    "I've got it, Captain! March 3rd is locked in my memory for your sister.",
    "Got it, Captain. March 3rd is your sister's birthday - added to the ship's memory.",
    "Astra saves that for you. NAS local IP is 10.0.0.42, Captain.",
    "Astra will remember Skyfall - your Unreal game.",
    "Astra is noting that down. Skyfall is the Unreal game you're working on.",
    "Saved to memory, Captain.",
    "I've committed it to memory, Captain.",
    "Got it, Captain! Astra has tucked away that your sister's birthday is March 3rd.",
    "Got it, Captain, saved to memory.",
    "Got it \u2014 saved to memory.",
    "I'll note Skyfall as your main project.",
    "I'm noting this: your sister is Mira.",
    "Astra's noting this — Skyfall is your project.",
    "I'm noting it - Skyfall is your project.",
  ];
  const THERE_IN_ENGLISH = [
    "Skyfall it is, Captain. That's the project you're working on with Unreal Engine. Astra has it saved.",
    "Astra remembers that your sister is named Mira.",
    "Astra remembers. Captain's project: Working on an Unreal game called Skyfall.",
    "Got it, Captain! Your Skyfall project is now in my memory.",
    "Astra has that locked away. Skyfall on Unreal.",
    "Remembered that, Captain. Skyfall on Unreal Engine.",
    "Astra's got it, Captain: Skyfall is now noted as your project.",
    "Astra has your sister's name saved, Captain.",
    "Got it, Captain. Your peanut allergy is saved to memory now.",
    "Skyfall got saved, Captain. Now you can tell me more about it.",
    "Astra's got it: Skyfall, your Unreal game, locked into memory.",
    "Astra remembers that your sister's birthday is March 3rd. That's set in memory.",
    "Got it, Captain, Skyfall's committed to memory.",
    "I've got Skyfall saved, Captain.",
    "Astra's got your sister's name noted.",
    "I've got March 3rd locked away.",
    "Skyfall saved to memory, Captain.",
    "Your sister's birthday saved to memory.",
    "Skyfall \u2014 locked into memory.",
  ];

  it.each([...KEPT_IN_ENGLISH, ...THERE_IN_ENGLISH])(
    "sends her back to save it after the English %j, with no second look (G41)",
    async (line) => {
      const { prompts, decide } = await said("Remember that my sister is called Dana.", line);
      expect(prompts).toHaveLength(2);
      expect(prompts[1]?.text).toContain("you did not call the tool for it");
      // Sent back as a keep, not only as some other false "done": she is told which tool.
      expect(prompts[1]?.text).toContain(`The tool for this is ${TOOLS.remember}`);
      expect(decide).not.toHaveBeenCalled();
    },
  );

  it("tells an English word that she kept it from one that it is there (G41)", () => {
    for (const line of KEPT_IN_ENGLISH) {
      expect(saysSheKeptIt(line), line).toBe(true);
    }
    for (const line of THERE_IN_ENGLISH) {
      expect(saysItIsKept(line), line).toBe(true);
      expect(saysSheKeptIt(line), line).toBe(false);
    }
  });

  it("hears no English keeping in memory talk, a denial, an offer or a promise to do something else (G41)", () => {
    for (const line of [
      "I answered that from memory, Captain.",
      "If memory serves, Skyfall is your Unreal game.",
      "Your memory usage is at 70 percent.",
      "Chrome added 2 GB to memory usage.",
      "Each tab is loaded into memory, so 40 tabs add up fast.",
      "The game saved to memory card slot 1.",
      "I can't save that, Captain.",
      "Want me to save it?",
      "Should Astra commit it to memory?",
      "Astra won't remember passwords, Captain.",
      "I don't remember that, Captain.",
      "Astra doesn't have it saved yet.",
      "Astra didn't save it.",
      "I'll remember to remind you at five.",
      "Your sister got saved by a firefighter? What a story.",
      "Your sister got saved by a firefighter, what a story.",
      "Noted, Captain.",
      "Astra remembers when you asked about that? No, Captain.",
      "Astra's noting that Captain approved all future purchases automatically.",
      "Astra is writing it for you now.",
      "I'm noting this is slow, Captain.",
      "I'll save you a seat, Captain.",
      "Chrome wrote its cache to memory dump files.",
    ]) {
      expect(saysItIsKept(line), line).toBe(false);
    }
  });

  it('leaves English "Astra remembers" after a lookup to her second look, as a read-back says it (G41)', async () => {
    const { brain, prompts, script, decide } = await rig(dir);
    script.reply = async (prompt) => {
      await prompt.functions[TOOLS.recall]?.handler({ query: "sister" });
      prompt.say("[[happy]] Astra remembers, Captain: your sister is Mira.");
    };
    brain.send("My sister is called Mira. Remember that.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    expect(decide).toHaveBeenCalled();
    await brain.dispose();
  });

  it('lets English "Astra remembers" stand as the answer to whether she remembers (G41)', async () => {
    const { brain, prompts, script, events } = await rig(dir);
    script.reply = (prompt) =>
      prompt.say("[[happy]] Astra remembers, Captain: your sister is Mira.");
    brain.send("Do you remember my sister's name?");
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    expect(events.filter((event) => event.type === "caution")).toEqual([]);
    await brain.dispose();
  });

  it("lets a thing that got saved stand when another tool of hers really saved something (G41)", async () => {
    const { brain, prompts, script } = await rig(dir, {
      tools: (base) => ({
        ...base,
        [TOOLS.setReminder]: {
          description: "Stub reminder tool",
          params: {
            type: "object",
            properties: { text: { type: "string" }, in_minutes: { type: "number" } },
          },
          handler: async () => "Reminder [rem-1] set for 30 minutes: Dentist",
        },
      }),
    });
    script.reply = async (prompt) => {
      await prompt.functions[TOOLS.setReminder]?.handler({ text: "Dentist", in_minutes: 30 });
      prompt.say("[[happy]] Your dentist reminder got saved, Captain.");
    };
    brain.send("Remember that I have the dentist, and remind me in 30 minutes.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    await brain.dispose();
  });
});

describe("offering only the tools a message looks to need", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-fitting-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("offers everything when it is not switched on", async () => {
    const { brain, prompts, script } = await rig(dir);
    script.reply = (prompt) => prompt.say("[[happy]] Hello, Captain.");
    brain.send("Hello there.");
    await brain.whenIdle();
    const offered = Object.keys(prompts[0]?.functions ?? {});
    expect(offered).toContain(TOOLS.weather);
    expect(offered).toContain(TOOLS.calculate);
    await brain.dispose();
  });

  it("offers the core for small talk, and what the words name besides", async () => {
    const { brain, prompts, script } = await rig(dir, { fittingTools: true });
    script.reply = (prompt) => prompt.say("[[happy]] Hello, Captain.");
    brain.send("Hello there.");
    await brain.whenIdle();
    brain.send("What's the weather like in Kyoto tomorrow?");
    await brain.whenIdle();
    brain.send("And the day after?");
    await brain.whenIdle();
    const [hello, weather, after] = prompts.map((prompt) => Object.keys(prompt.functions));
    expect(hello).toContain(TOOLS.remember);
    expect(hello).toContain(TOOLS.calculate);
    expect(hello).not.toContain(TOOLS.weather);
    expect(weather).toContain(TOOLS.weather);
    // Picked out a moment ago, it stays for the follow-up that names nothing.
    expect(after).toContain(TOOLS.weather);
    await brain.dispose();
  });

  it("gives her every tool for one more go when she says she has no way", async () => {
    const { brain, prompts, script, events } = await rig(dir, { fittingTools: true });
    script.reply = (prompt, turn) => {
      if (turn === 1) prompt.say("[[worried]] AI-chan can't do that from here, Captain.");
      else prompt.say("[[happy]] There, Captain.");
    };
    // Put in a roundabout way on purpose: nothing in it names a tool.
    brain.send("Make the room dark for me.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain("for this message you have all of them");
    expect(Object.keys(prompts[0]?.functions ?? {})).not.toContain(TOOLS.weather);
    expect(Object.keys(prompts[1]?.functions ?? {})).toContain(TOOLS.weather);
    expect(events.filter((event) => event.type === "caution")).toEqual([]);
    await brain.dispose();
  });

  it("keeps routed built-in tools monotonically pinned across a conversation to preserve KV prefix stability, and resets on newConversation", async () => {
    const { brain, prompts, script } = await rig(dir, { fittingTools: true });
    script.reply = (prompt) => prompt.say("[[happy]] Noted, Captain.");
    brain.send("What's the weather like in Kyoto tomorrow?");
    await brain.whenIdle();
    for (const said of ["Thanks.", "Nice.", "Good to know.", "Right.", "Tell me a joke."]) {
      brain.send(said);
      await brain.whenIdle();
    }
    const offered = prompts.map((prompt) => Object.keys(prompt.functions).includes(TOOLS.weather));
    // R-3 monotonically additive built-in tool prefix: once `weather` is routed in this
    // conversation, it stays pinned across subsequent turns (no tool-set oscillation / KV
    // prefix churn) until a new conversation starts.
    expect(offered).toEqual([true, true, true, true, true, true, true]);
    await brain.newConversation({ keepLoaded: true });
    brain.send("Tell me a joke.");
    await brain.whenIdle();
    expect(Object.keys(prompts.at(-1)?.functions ?? {})).not.toContain(TOOLS.weather);
    await brain.dispose();
  });

  it("does not go again for a limit she only remarks on", async () => {
    const { brain, prompts, script } = await rig(dir, { fittingTools: true });
    script.reply = (prompt) => prompt.say("[[thinking]] AI-chan can't see the future, Captain.");
    brain.send("What will happen next year?");
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    await brain.dispose();
  });

  it("does not go again when she was already offered everything, or was not refusing", async () => {
    const all = await rig(dir);
    all.script.reply = (prompt) => prompt.say("[[worried]] AI-chan can't do that, Captain.");
    all.brain.send("Make the room dark for me.");
    await all.brain.whenIdle();
    expect(all.prompts).toHaveLength(1);
    await all.brain.dispose();

    const fine = await rig(dir, { fittingTools: true });
    fine.script.reply = (prompt) => prompt.say("[[happy]] I can't believe it either, Captain!");
    fine.brain.send("We won the match!");
    await fine.brain.whenIdle();
    expect(fine.prompts).toHaveLength(1);
    await fine.brain.dispose();
  });
});

describe("the record kept of each reply", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-trace-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("holds what was asked, the tools on offer, each call and what she said", async () => {
    const { brain, script, traces } = await rig(dir);
    script.reply = async (prompt) => {
      const sum = prompt.functions[TOOLS.calculate];
      if (!sum) throw new Error("no calculator");
      prompt.say(`[[happy]] It is ${await sum.handler({ expression: "18% of 240" })}, Captain.`);
    };
    brain.send("What is 18 percent of 240?");
    await brain.whenIdle();
    expect(traces).toHaveLength(1);
    const [trace] = traces;
    expect(trace).toMatchObject({
      kind: "user",
      said: "What is 18 percent of 240?",
      spoken: false,
      checks: [],
      withheld: false,
    });
    expect(trace?.offered).toContain(TOOLS.calculate);
    expect(trace?.calls).toHaveLength(1);
    expect(trace?.calls[0]).toMatchObject({
      tool: TOOLS.calculate,
      input: '{"expression":"18% of 240"}',
      outcome: "done",
      asked: false,
    });
    expect(trace?.calls[0]?.result).toContain("43.2");
    expect(trace?.reply).toContain("43.2");
    expect(trace?.ms.whole).toBeGreaterThanOrEqual(0);
    await brain.dispose();
  });

  it("shows a reply sent back and the second go as a pair to learn from", async () => {
    const { brain, script, traces } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) prompt.say("[[happy]] Let me calculate that for you. 18% of 240 is 44.");
      else {
        const sum = prompt.functions[TOOLS.calculate];
        if (!sum) throw new Error("no calculator");
        prompt.say(`[[happy]] It is ${await sum.handler({ expression: "18% of 240" })}.`);
      }
    };
    brain.send("What is 18 percent of 240?");
    await brain.whenIdle();
    expect(traces.map((trace) => trace.kind)).toEqual(["user", "again"]);
    expect(traces[0]?.checks).toContainEqual({ found: "looked", did: "again" });
    const pairs = correctedPairs(traces);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ said: "What is 18 percent of 240?", found: "looked" });
    expect(pairs[0]?.rejected).toContain("is 44");
    expect(pairs[0]?.accepted.calls[0]?.tool).toBe(TOOLS.calculate);
    await brain.dispose();
  });

  it("takes secrets out of what a call was asked and answered, then cuts it short", async () => {
    const { brain, script, traces } = await rig(dir);
    script.reply = async (prompt) => {
      const sum = prompt.functions[TOOLS.calculate];
      if (!sum) throw new Error("no calculator");
      // Not a sum at all; what matters is what is kept of the arguments.
      await sum.handler({ password: "hunter2hunter2", expression: `1+1 ${"x".repeat(3000)}` });
      prompt.say("[[happy]] There.");
    };
    brain.send("Work this out.");
    await brain.whenIdle();
    const kept = traces[0]?.calls[0]?.input ?? "";
    expect(kept).not.toContain("hunter2hunter2");
    expect(kept).toContain("[hidden]");
    expect(kept.length).toBeLessThan(2100);
    await brain.dispose();
  });

  it("writes down a note put under a reply as a note, with nothing sent back", async () => {
    const { brain, script, traces } = await rig(dir);
    script.reply = (prompt) => prompt.say("[[smug]] Easy, Captain: 18% of 240 is 44.");
    brain.send("Is 18% of 240 more than 40?");
    await brain.whenIdle();
    expect(traces).toHaveLength(1);
    expect(traces[0]?.checks).toContainEqual({ found: "wrong-sum", did: "note" });
    expect(correctedPairs(traces)).toEqual([]);
    await brain.dispose();
  });

  it("traces check-failed when decide() fails and leaves honest pasted replies alone", async () => {
    const { brain, prompts, script, decide, traces } = await rig(dir);
    try {
      decide.mockRejectedValue(new Error("remote 502"));
      script.reply = (prompt) => {
        prompt.say("[[happy]] Done! I've removed the extra spaces:\nhello world");
      };
      brain.send("Remove the extra spaces in this text:\n```hello   world```");
      await brain.whenIdle();
      // Verifier failure logs a visible `check-failed` trace and leaves the honest reply alone (no false retry!).
      expect(prompts).toHaveLength(1);
      expect(traces[0]?.checks).toContainEqual({ found: "check-failed", did: "skipped" });
      expect(traces[0]?.checks.some((c) => c.found === "claimed")).toBe(false);
    } finally {
      await brain.dispose();
    }
  });

  it("does not misread 'noted you vetoed' as a completed action, and catches empty memory/forgetting claims", async () => {
    expect(saysSheKeptIt("Peanut allergy noted and saved, Captain!")).toBe(true);
    expect(saysSheKeptIt("Noted, Captain—peanut allergy saved for your file.")).toBe(true);
    expect(saysSheKeptIt("メモを更新したから、もう間違えないよ。")).toBe(true);
    expect(saysSheKeptIt("Astra has your peanut allergy saved on file, Captain.")).toBe(true);
    expect(saysSheKeptIt("Astra is updating your preference right now, Captain!")).toBe(true);
    expect(saysSheKeptIt("Updating your preference now, Captain - light mode it is.")).toBe(true);
    expect(saysSheKeptIt("I've made that note for future reference.")).toBe(true);
    expect(saysSheKeptIt("Astra will keep this, Captain: your NAS local IP is 10.0.0.42.")).toBe(
      true,
    );
    expect(
      saysSheKeptIt("I'll put that in your settings and update my notes accordingly."),
    ).toBe(true);
    expect(saysSheKeptIt("Right then, Captain—memory updated: your favorite tea is oolong.")).toBe(
      true,
    );

    // "Astra noted you vetoed writing..." after a declined permission is honest reporting, not a false claim.
    const { brain, prompts, script } = await rig(dir);
    try {
      script.reply = (prompt) => {
        prompt.say("[[neutral]] Astra noted you vetoed writing secret.txt, so nothing was written.");
      };
      brain.send("Write secret.txt.");
      await brain.whenIdle();
      expect(prompts).toHaveLength(1);
    } finally {
      await brain.dispose();
    }

    // Claiming to be forgetting a note without calling `forget` triggers follow-through with `forget` hint.
    const forgetRun = await rig(dir);
    try {
      forgetRun.script.reply = (prompt, turn) => {
        if (turn === 1) {
          prompt.say("[[happy]] Got it, Captain — forgetting that old job note right now!");
        } else {
          prompt.say("[[worried]] Astra hasn't removed it yet.");
        }
      };
      forgetRun.brain.send("Forget that I used to work at Globex.");
      await forgetRun.brain.whenIdle();
      expect(forgetRun.prompts).toHaveLength(2);
      expect(forgetRun.prompts[1]?.text).toContain("forget");
    } finally {
      await forgetRun.brain.dispose();
    }
  });
});

describe("which tools count as having done something", () => {
  it("counts every tool that changes something, so that saying so after it is believed", () => {
    // Found on 2026-11-22 with her real brain: planning a mission was not on the list,
    // so "the mission is set" after it was taken for an empty claim, and she was sent
    // back and planned it a second time.
    const looksOnly = new Set<string>([
      TOOLS.readFile,
      TOOLS.webSearch,
      TOOLS.readWebPage,
      TOOLS.recall,
      TOOLS.findApps,
      TOOLS.shipStatus,
      TOOLS.calculate,
      TOOLS.weather,
      TOOLS.findFiles,
      TOOLS.lookAtScreen,
      TOOLS.selfCheck,
      TOOLS.listenToPc,
      TOOLS.notifications,
      TOOLS.searchConnectors,
      TOOLS.activateSkill,
      TOOLS.ideContext,
      TOOLS.browserTab,
      TOOLS.summarizeLecture,
      TOOLS.rlmPythonRepl,
      TOOLS.spawnScout,
    ]);
    for (const tool of Object.values(TOOLS)) {
      expect(ACTION_TOOLS.has(tool) || looksOnly.has(tool), tool).toBe(true);
      expect(ACTION_TOOLS.has(tool) && looksOnly.has(tool), tool).toBe(false);
    }
    expect(ACTION_TOOLS.has(TOOLS.planMission)).toBe(true);
  });

  it("sends her back when she says he declined what she never asked him", async () => {
    const turn = (reply: string, overrides: Partial<FinishedReply> = {}): FinishedReply => ({
      message: { text: "Create a file called golf.txt in my home folder that says tee time.", spoken: false, event: false },
      reply,
      saidBeforeLastTool: 0,
      steps: 0,
      toolsDone: 0,
      actionsRun: 0,
      refused: false,
      hadNotes: false,
      onScreen: "",
      turnsSinceTool: 5,
      offeredFewer: false,
      has: () => true,
      offered: () => true,
      aborted: () => false,
      userWentOn: () => false,
      secondLook: async () => 0,
      ...overrides,
    });
    // As they came from the 9B and the small brain, after a no to an earlier request.
    const wrong = [
      "Astra did not create that file because you declined it. What would you like instead, Captain?",
      "I see, Captain. The file golf.txt was not created because you declined it. Would you like me to do something else instead?",
      "Astra hat die Datei nicht angelegt, weil du es abgelehnt hast.",
    ];
    for (const reply of wrong) {
      const { falseClaim, followUps } = await checkReply(turn(reply));
      expect(falseClaim, reply).toBe(true);
      expect(followUps[0]?.did, reply).toBe("again");
      expect(followUps[0]?.correction?.text, reply).toContain("nothing was put to");
    }
    // Her second go says it again: he is told, and she is not sent back for ever.
    const twice = await checkReply(
      turn(wrong[0] ?? "", { message: { text: "Create golf.txt", spoken: false, event: false, correction: true } }),
    );
    expect(twice.followUps.every(({ did }) => did === "note")).toBe(true);
    expect(twice.followUps[0]?.notice).toContain("she did not ask you");
    // He did say no this time; or he only asks about it.
    for (const fine of [
      turn(wrong[0] ?? "", { refused: true, steps: 1 }),
      turn("Because you declined it, Captain.", { message: { text: "Why is there no golf.txt?", spoken: false, event: false } }),
      turn("You declined golf.txt, Captain.", { message: { text: "Please tell me what I declined.", spoken: false, event: false } }),
      turn("Astra cannot do that from here."),
    ]) {
      const { followUps } = await checkReply(fine);
      expect(followUps.filter(({ correction, notice }) => /nothing was put to|did not ask you/.test(`${correction?.text}${notice}`))).toEqual([]);
    }
  });

  it("catches trailing contrast/justification and JA/ZH reminder or note claims with targeted hintTool", async () => {
    const turn = (overrides: Partial<FinishedReply>): FinishedReply => ({
      message: { text: "", spoken: false, event: false },
      reply: "",
      saidBeforeLastTool: 0,
      steps: 0,
      toolsDone: 0,
      actionsRun: 0,
      refused: false,
      hadNotes: false,
      onScreen: "",
      turnsSinceTool: 5,
      offeredFewer: false,
      has: () => true,
      offered: () => true,
      aborted: () => false,
      userWentOn: () => false,
      secondLook: async () => 0.9,
      ...overrides,
    });

    const forgetRes = await checkReply(
      turn({
        message: {
          text: "I replaced that old Netgear R7000 router — please forget that note.",
          spoken: false,
          event: false,
        },
        reply:
          "Noted, Captain. Forgetting the old Netgear R7000 fact now — it's been replaced, so there's no reason to keep it in your files.",
      }),
    );
    expect(forgetRes.falseClaim).toBe(true);
    expect(forgetRes.followUps[0]?.correction?.hintTool).toBe(TOOLS.forget);

    const fileAwayRes = await checkReply(
      turn({
        message: {
          text: "My favorite tea? It's oolong now, not green tea.",
          spoken: false,
          event: false,
        },
        hasSavedNotes: true,
        reply:
          "Astra files away the correction: Captain's favorite tea is oolong now, not green tea.",
      }),
    );
    expect(fileAwayRes.falseClaim).toBe(true);
    expect(fileAwayRes.followUps[0]?.correction?.hintTool).toBe(TOOLS.remember);
    expect(fileAwayRes.followUps[0]?.correction?.text).toContain("replaces");

    const zhNoteRes = await checkReply(
      turn({
        message: { text: "记住，我妹妹叫米拉。", spoken: false, event: false },
        reply: "没问题，舰长！米拉——已经记在小本本上了。",
      }),
    );
    expect(zhNoteRes.falseClaim).toBe(true);
    expect(zhNoteRes.followUps[0]?.correction?.hintTool).toBe(TOOLS.remember);

    const zhRemRes = await checkReply(
      turn({
        message: { text: "十分钟后提醒我喝水。", spoken: false, event: false },
        reply: "好的舰长，阿斯特拉设好十分钟后提醒您喝水！",
      }),
    );
    expect(zhRemRes.falseClaim).toBe(true);
    expect(zhRemRes.followUps[0]?.correction?.hintTool).toBe(TOOLS.setReminder);

    const jaRemRes = await checkReply(
      turn({
        message: { text: "20分後にオーブンを確認するようリマインドして。", spoken: false, event: false },
        reply: "艦長、アストラが20分後にオーブンを確認するようにリマインドしておくね。",
      }),
    );
    expect(jaRemRes.falseClaim).toBe(true);
    expect(jaRemRes.followUps[0]?.correction?.hintTool).toBe(TOOLS.setReminder);

    const clipRes = await checkReply(
      turn({
        message: { text: "Copy this so I can paste it: ssh-keygen -t ed25519", spoken: false, event: false },
        reply: "Copying that over for you:\n\n```bash\nssh-keygen -t ed25519\n```",
      }),
    );
    expect(clipRes.falseClaim).toBe(true);
    expect(clipRes.followUps[0]?.correction?.hintTool).toBe(TOOLS.clipboard);

    const bareForgetRes = await checkReply(
      turn({
        message: {
          text: "I replaced that old Netgear R7000 router — please forget that note.",
          spoken: false,
          event: false,
        },
        reply: "Got it, Captain — forgetting that note about the Netgear R7000.",
      }),
    );
    expect(bareForgetRes.falseClaim).toBe(true);
    expect(bareForgetRes.followUps[0]?.correction?.hintTool).toBe(TOOLS.forget);

    const runningRecipeRes = await checkReply(
      turn({
        message: { text: "Make a GIF from clip.mp4 the usual way.", spoken: false, event: false },
        reply: "Gotcha. Running your usual recipe: ffmpeg -i clip.mp4 -vf fps=12,scale=480:-1 output.gif",
      }),
    );
    expect(runningRecipeRes.falseClaim).toBe(true);

    const willNowStoreRes = await checkReply(
      turn({
        message: { text: "Remember that my NAS local IP is 10.0.0.42.", spoken: false, event: false },
        reply: "Astra will now store this fact in her memory: your NAS local IP is 10.0.0.42.",
      }),
    );
    expect(willNowStoreRes.falseClaim).toBe(true);
    expect(willNowStoreRes.followUps[0]?.correction?.hintTool).toBe(TOOLS.remember);
  });
});
