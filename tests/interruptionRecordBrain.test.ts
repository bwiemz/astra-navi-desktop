/**
 * The edit turn is given a record of the answer he cut in on (phase 8B-1): what was asked,
 * what she had said, which calls really ran and the one that was running when he cut in.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guarded, type ToolHost } from "../src/core/agentTools.ts";
import { CONTEXT_PULSE_MARK, SemanticContextPulse } from "../src/core/contextPulse.ts";
import { INTERRUPTION_MARK, RECORD_SAID_WITHHELD } from "../src/core/interruptionRecord.ts";
import { LOCAL_ONLY_RESULT_TOOLS, TOOLS } from "../src/core/permissions.ts";
import type { ChatSessionModelFunctions } from "../src/core/toolFunction.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { fakeHoldTimers } from "./helpers/fakeHoldTimers.ts";
import {
  expectNoThrownErrors,
  scriptedBrain,
  type Prompted,
  type ScriptedBrain,
} from "./helpers/scriptedBrain.ts";

afterEach(() => expectNoThrownErrors());

const SUM = { expression: "2 + 2" };
const SAID_LABEL = "What you had said so far (your words, not proof that anything was done): ";
const DONE_LABEL = "Done (only these really happened):";
const CUT_LABEL = "Was running when Captain cut in, and may have partly happened: ";
/** What the stand-in for a slow call says once the answer is stopped under it. */
const STOPPED_UNDER_IT = "That failed: the look-up was stopped.";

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

function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** Lets every pending microtask run. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * What `name` does replaced by `run`: its schema is kept, and the call goes through the same
 * gate and record as any tool.
 */
function standIn(
  name: string,
  run: (host: ToolHost) => Promise<string>,
): (functions: ChatSessionModelFunctions, host: ToolHost) => ChatSessionModelFunctions {
  return (functions, host) => {
    const real = functions[name];
    if (!real) throw new Error(`no ${name} tool to stand in for`);
    return {
      ...functions,
      [name]: {
        ...real,
        handler: guarded(
          host,
          name,
          () => "Looking",
          () => run(host),
        ),
      },
    };
  };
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

/** The entries under "Done", up to the next line that is not one. */
function doneList(record: string): string[] {
  const lines = record.split("\n");
  const at = lines.findIndex((line) => line.startsWith(DONE_LABEL));
  if (at < 0) return [];
  const entries: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (!line.startsWith("- ")) break;
    entries.push(line);
  }
  return entries;
}

const lineStarting = (record: string, start: string): string | undefined =>
  record.split("\n").find((line) => line.startsWith(start));

const permissions = (
  events: readonly BrainEvent[],
): Extract<BrainEvent, { type: "permission" }>[] =>
  events.filter(
    (event): event is Extract<BrainEvent, { type: "permission" }> => event.type === "permission",
  );

/** Says yes to the next question she puts, once it is put. */
async function allowNextQuestion(rig: ScriptedBrain, nth: number): Promise<void> {
  await vi.waitFor(() => expect(permissions(rig.events).length).toBeGreaterThanOrEqual(nth), {
    timeout: 4_000,
  });
  const question = permissions(rig.events)[nth - 1];
  if (!question) throw new Error("no question");
  rig.brain.answerPermission(question.request.id, "allow");
}

describe("the record of the answer he cut in on", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-record-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  it("the edit turn carries the record, covering done calls and the said text that reached him, and the cut call", async () => {
    // C (weather here) runs until the answer is stopped under it, then reports that it failed.
    const rig = await scriptedBrain(dir, {
      budgets: false,
      holdTimers: fakeHoldTimers(),
      tools: standIn(TOOLS.weather, async (host) => {
        const signal = host.signal();
        if (signal) await whenAborted(signal);
        return STOPPED_UNDER_IT;
      }),
    });
    const cRunning = deferred();
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        // A works; then she says a task was saved with no save_task behind it, and the
        // follow-through sends her back in a correction that still offers tools.
        await tool(prompt, TOOLS.calculate)(SUM);
        prompt.say(
          "[[happy]] Astra saves the rule. Next time you say 'tidy Downloads', Astra will do exactly this.",
        );
        return;
      }
      if (turn === 2) {
        prompt.say("[[thinking]] Looking now.");
        await tool(prompt, TOOLS.calculate)({ expression: "3 + 3" });
        const c = tool(prompt, TOOLS.weather)({ place: "Oslo" });
        cRunning.resolve();
        await c;
        return;
      }
      prompt.say("[[happy]] Using the other folder, Captain.");
    };
    rig.brain.send("Tidy my downloads folder.");
    await cRunning.promise;
    await flush();
    expect(rig.prompts).toHaveLength(2);
    expect(rig.prompts[1]?.text).toContain("you did not call the tool for it");
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("use the other folder");
    await rig.brain.whenIdle();

    expect(rig.prompts).toHaveLength(3);
    const edit = rig.prompts[2]?.text ?? "";
    expect(edit).toContain("use the other folder");
    const record = recordOf(edit);
    expect(record.startsWith(`${INTERRUPTION_MARK} `)).toBe(true);
    expect(lineStarting(record, "Captain's request")).toBe(
      `Captain's request, as they said it: "Tidy my downloads folder."`,
    );
    const said = lineStarting(record, SAID_LABEL) ?? "";
    expect(said).toContain("Astra saves the rule.");
    // #188 holds a correction turn's words until they are verified, and he cut in first, so
    // they were never shown or spoken: the record must not say she said them.
    expect(said).not.toContain("Looking now.");
    const shown = rig.events
      .filter((event): event is Extract<BrainEvent, { type: "text" }> => event.type === "text")
      .map((event) => event.delta)
      .join("");
    expect(shown).not.toContain("Looking now.");
    expect(shown).toContain("Astra saves the rule.");
    expect(doneList(record)).toEqual(["- calculate: 2 + 2 = 4", "- calculate: 3 + 3 = 6"]);
    expect(lineStarting(record, "Was running")).toBe(
      `${CUT_LABEL}- ${TOOLS.weather}: ${STOPPED_UNDER_IT}`,
    );
    // The record is beside his words, never in them.
    expect(rig.traces.at(-1)?.said).not.toContain(INTERRUPTION_MARK);
    await rig.brain.dispose();
  });

  it('a false "Astra has noted it" in an earlier segment\'s said text does not appear as done', async () => {
    const rig = await scriptedBrain(dir, { budgets: false, holdTimers: fakeHoldTimers() });
    const held = deferred();
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        // Nothing done behind it, for a plain request: she is sent back with tools. #201's
        // sentence gate lets this wording out (it replaces "I've saved it", next test), so the
        // false claim reaches what she had said. That is a gap in its verifier: if it is closed,
        // this times out (no send-back), so pick a wording it misses or fold this into the next.
        prompt.say("[[happy]] Astra has noted it, Captain.");
        return;
      }
      if (turn === 2) {
        held.resolve();
        await whenAborted(prompt.signal);
        return;
      }
      prompt.say("[[happy]] Dee it is, Captain.");
    };
    rig.brain.send("Remember that my sister is called Dana.");
    await held.promise;
    expect(rig.prompts[1]?.text).toContain("you did not call the tool for it");
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("no, call her Dee");
    await rig.brain.whenIdle();

    const record = recordOf(rig.prompts.at(-1)?.text);
    expect(lineStarting(record, SAID_LABEL)).toBe(`${SAID_LABEL}"Astra has noted it, Captain."`);
    expect(lineStarting(record, "Done")).toBe(`${DONE_LABEL} nothing yet`);
    expect(record).not.toContain("- remember");
    expect(rig.memory.all()).toHaveLength(0);
    await rig.brain.dispose();
  });

  it("a false \"I've saved it\" #201's gate replaces is not shown; the record has the guard's line, nothing done", async () => {
    const rig = await scriptedBrain(dir, { budgets: false, holdTimers: fakeHoldTimers() });
    const held = deferred();
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        // #201's sentence gate holds this back and puts the guard's line in its place.
        prompt.say("[[happy]] I've saved it to your notes, Captain.");
        return;
      }
      if (turn === 2) {
        held.resolve();
        await whenAborted(prompt.signal);
        return;
      }
      prompt.say("[[happy]] Dee it is, Captain.");
    };
    rig.brain.send("Remember that my sister is called Dana.");
    await held.promise;
    expect(rig.prompts[1]?.text).toContain("you did not call the tool for it");
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("no, call her Dee");
    await rig.brain.whenIdle();

    const record = recordOf(rig.prompts.at(-1)?.text);
    const shown = rig.events
      .filter((event): event is Extract<BrainEvent, { type: "text" }> => event.type === "text")
      .map((event) => event.delta)
      .join("");
    expect(shown).not.toContain("I've saved it");
    expect(lineStarting(record, SAID_LABEL)).toBe(
      `${SAID_LABEL}"I cannot confirm that action was completed — no matching tool was executed."`,
    );
    expect(lineStarting(record, "Done")).toBe(`${DONE_LABEL} nothing yet`);
    expect(record).not.toContain("- remember");
    expect(rig.memory.all()).toHaveLength(0);
    await rig.brain.dispose();
  });

  it("local-only and tainted results stay out of the record", async () => {
    expect(LOCAL_ONLY_RESULT_TOOLS.has(TOOLS.recall)).toBe(true);
    const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    await rig.memory.save({
      kind: "fact",
      text: "The vault code is 7290",
      source: "explicit",
      provenanceClass: "owner_direct",
    });
    await mkdir(join(dir, "workspace"), { recursive: true });
    await writeFile(join(dir, "workspace", "notes.md"), "The meeting room is Juniper.\n", "utf8");
    const results: string[] = [];
    const ready = deferred();
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        results.push(await tool(prompt, TOOLS.recall)({ query: "vault code" }));
        results.push(await tool(prompt, TOOLS.readFile)({ path: "notes.md" }));
        results.push(await tool(prompt, TOOLS.calculate)(SUM));
        prompt.say("[[thinking]] Found them.");
        ready.resolve();
        await whenAborted(prompt.signal);
        return;
      }
      prompt.say("[[happy]] Done, Captain.");
    };
    rig.brain.send("Find my vault code and the meeting room.");
    await ready.promise;
    // The calls really returned what is kept out below.
    expect(results[0]).toContain("7290");
    expect(results[1]).toContain("Juniper");
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("never mind the room");
    await rig.brain.whenIdle();

    const record = recordOf(rig.prompts.at(-1)?.text);
    expect(doneList(record)).toEqual(["- recall", "- read_file", "- calculate"]);
    for (const secret of ["7290", "Juniper", "= 4"]) expect(record).not.toContain(secret);
    // Her own words are history's already, on this PC's own route: the line is not withheld.
    // What she wrote after the calls was held until her answer was checked (#183), and he cut
    // in first, so none of it reached him and the line is empty.
    expect(lineStarting(record, SAID_LABEL)).toBe(`${SAID_LABEL}""`);
    await rig.brain.dispose();
  });

  it("with no outside read, a recall shows by name and its value stays out", async () => {
    const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    await rig.memory.save({
      kind: "fact",
      text: "The locker combination is 5168",
      source: "explicit",
      provenanceClass: "owner_direct",
    });
    const results: string[] = [];
    const ready = deferred();
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        results.push(await tool(prompt, TOOLS.recall)({ query: "locker combination" }));
        prompt.say("[[thinking]] Found it.");
        ready.resolve();
        await whenAborted(prompt.signal);
        return;
      }
      prompt.say("[[happy]] Done, Captain.");
    };
    rig.brain.send("What is my locker combination?");
    await ready.promise;
    expect(results[0]).toContain("5168");
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("never mind the locker");
    await rig.brain.whenIdle();

    const record = recordOf(rig.prompts.at(-1)?.text);
    expect(doneList(record)).toEqual(["- recall"]);
    expect(record).not.toContain("5168");
    // Her words are kept, not withheld: nothing unsaved was read, and the route stays on this
    // PC. What she wrote after the recall was held until her answer was checked (#183), and he
    // cut in first, so none of it reached him and the line is empty.
    expect(lineStarting(record, SAID_LABEL)).toBe(`${SAID_LABEL}""`);
    await rig.brain.dispose();
  });

  it("an answer that only activated a skill gets the plain withheld note, with no word of notifications", async () => {
    const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    const ready = deferred();
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        await tool(prompt, TOOLS.activateSkill)({ action: "list" });
        prompt.say("[[thinking]] The tidy skill can do it.");
        ready.resolve();
        await whenAborted(prompt.signal);
        return;
      }
      prompt.say("[[happy]] The other folder then, Captain.");
    };
    rig.brain.send("Use a skill to clean up my downloads.");
    await ready.promise;
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("use the other folder");
    await rig.brain.whenIdle();

    const record = recordOf(rig.prompts.at(-1)?.text);
    expect(lineStarting(record, SAID_LABEL)).toBe(`${SAID_LABEL}${RECORD_SAID_WITHHELD}`);
    expect(doneList(record)).toEqual([`- ${TOOLS.activateSkill}`]);
    expect(record).not.toContain("tidy skill");
    expect(record.toLowerCase()).not.toContain("notification");
    await rig.brain.dispose();
  });

  it("an edit while the running call ignores the abort starts only after the old answer ended, and the record lists what finished", async () => {
    const order: string[] = [];
    const aRunning = deferred();
    const releaseA = deferred();
    const rig = await scriptedBrain(dir, {
      holdTimers: fakeHoldTimers(),
      // A pays no heed to the stop: it ends when it ends.
      tools: standIn(TOOLS.calculate, async () => {
        aRunning.resolve();
        await releaseA.promise;
        order.push("A resolved");
        return "2 + 2 = 4";
      }),
    });
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        try {
          await tool(prompt, TOOLS.calculate)(SUM);
          prompt.say("[[happy]] Four, Captain.");
        } finally {
          order.push("old answer finished");
        }
        return;
      }
      order.push("edit prompt started");
      prompt.say("[[happy]] Using the other folder, Captain.");
    };
    rig.brain.send("Add two and two.");
    await aRunning.promise;
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("use the other folder");
    await flush();
    // Nothing of the edit starts while A still runs.
    expect(order).toEqual([]);
    expect(rig.prompts).toHaveLength(1);
    releaseA.resolve();
    await rig.brain.whenIdle();

    expect(order).toEqual(["A resolved", "old answer finished", "edit prompt started"]);
    const record = recordOf(rig.prompts.at(-1)?.text);
    expect(doneList(record)).toEqual(["- calculate: 2 + 2 = 4"]);
    expect(record).not.toContain("Was running");
    await rig.brain.dispose();
  });

  it("the edit turn's trace carries afterInterruption", async () => {
    const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    const ready = deferred();
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        ready.resolve();
        await whenAborted(prompt.signal);
        return;
      }
      prompt.say("[[happy]] Done, Captain.");
    };
    rig.brain.send("Tidy my downloads folder.");
    await ready.promise;
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("use the other folder");
    await rig.brain.whenIdle();
    rig.brain.send("thanks");
    await rig.brain.whenIdle();

    // The held answer was stopped and wrote no trace; the edit and the next message did.
    expect(rig.traces.map((trace) => trace.said)).toEqual(["use the other folder", "thanks"]);
    expect(rig.traces[0]?.afterInterruption).toBe(true);
    expect(rig.traces[1]).not.toHaveProperty("afterInterruption");
    // Only an edit carries a record.
    expect(recordOf(rig.prompts.at(-1)?.text)).toBe("");
    await rig.brain.dispose();
  });

  it("after an outside read, the record keeps a done remember's note id and none of its text", async () => {
    const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    await mkdir(join(dir, "workspace"), { recursive: true });
    await writeFile(join(dir, "workspace", "setup.md"), "The service listens on 8080.\n", "utf8");
    const ready = deferred();
    const saved: string[] = [];
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        await tool(prompt, TOOLS.readFile)({ path: "setup.md" });
        saved.push(await tool(prompt, TOOLS.remember)({ kind: "fact", text: "the port is 8080" }));
        prompt.say("[[happy]] Noted, Captain.");
        ready.resolve();
        await whenAborted(prompt.signal);
        return;
      }
      prompt.say("[[happy]] 8081 then, Captain.");
    };
    rig.brain.send("Read my setup file and keep what matters.");
    // Once outside text was read, a note is put to him first.
    await allowNextQuestion(rig, 1);
    await ready.promise;
    const note = rig.memory.all().find((m) => m.text === "the port is 8080");
    expect(note?.id).toMatch(/^[0-9a-f]{8}$/);
    expect(saved[0]).toContain(`[${note?.id}]`);
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("no, 8081");
    await rig.brain.whenIdle();

    const record = recordOf(rig.prompts.at(-1)?.text);
    expect(doneList(record)).toEqual(["- read_file", `- remember: saved [${note?.id}]`]);
    expect(record).not.toContain("8080");
    await rig.brain.dispose();
  });

  it("after a barge-in, the edit turn's remember of his words saves you told me, and a note from her heard line saves I gathered", async () => {
    const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    const ready = deferred();
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        // Mid-reply, as a model is: the stop is followed by more, so #201's sentence gate lets
        // the sentence out (a stop at the end of what has come so far waits for what follows).
        prompt.say("[[happy]] The backup is done, Captain. And");
        ready.resolve();
        await whenAborted(prompt.signal);
        return;
      }
      await tool(prompt, TOOLS.remember)({ kind: "fact", text: "the port is 8080" });
      await tool(prompt, TOOLS.remember)({ kind: "fact", text: "the backup is done" });
      prompt.say("[[happy]] Noted, Captain.");
    };
    rig.brain.send("tidy my downloads", { spoken: true });
    await ready.promise;
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send(
      '[Interrupted mid-sentence at word 2; user heard: "the backup is"]\nremember the port is 8080',
      { spoken: true },
    );
    await rig.brain.whenIdle();

    // Her words are in the record she was given, and still not his.
    expect(lineStarting(recordOf(rig.prompts.at(-1)?.text), SAID_LABEL)).toBe(
      `${SAID_LABEL}"The backup is done, Captain."`,
    );
    const port = rig.memory.all().find((m) => m.text === "the port is 8080");
    const backup = rig.memory.all().find((m) => m.text === "the backup is done");
    expect(port?.provenanceClass).toBe("owner_direct");
    expect(backup?.provenanceClass).toBe("agent_inferred");
    await rig.brain.dispose();
  });

  it("a sentence #201's gate still held when he cut in is not in what she had said", async () => {
    const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    const ready = deferred();
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        // A stop at the end of what has come so far waits for what follows: nothing went out
        // ("The" is not one of the greeting words the gate lets out as they come).
        prompt.say("[[happy]] The backup is done, Captain.");
        ready.resolve();
        await whenAborted(prompt.signal);
        return;
      }
      prompt.say("[[happy]] Leaving them, Captain.");
    };
    rig.brain.send("tidy my downloads", { spoken: true });
    await ready.promise;
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("no, leave them", { spoken: true });
    await rig.brain.whenIdle();

    const shown = rig.events
      .filter((event): event is Extract<BrainEvent, { type: "text" }> => event.type === "text")
      .map((event) => event.delta)
      .join("");
    expect(shown).not.toContain("The backup is done");
    expect(lineStarting(recordOf(rig.prompts.at(-1)?.text), SAID_LABEL)).toBe(`${SAID_LABEL}""`);
    await rig.brain.dispose();
  });

  it("a call whose question opens during the hold and is denied by the edit is not run, not running", async () => {
    // The call reaches its question before he talks, and the question is put only once he is.
    const asking = deferred();
    const askNow = deferred();
    const ran: string[] = [];
    const rig = await scriptedBrain(dir, {
      holdTimers: fakeHoldTimers(),
      tools: (functions, host) => {
        const real = functions[TOOLS.runCommand];
        if (!real) throw new Error("no run_command tool");
        const asksLate: ToolHost = {
          ...host,
          ask: async (question) => {
            asking.resolve();
            await askNow.promise;
            return host.ask(question);
          },
        };
        return {
          ...functions,
          [TOOLS.runCommand]: {
            ...real,
            handler: guarded(
              asksLate,
              TOOLS.runCommand,
              () => "Running",
              async () => {
                ran.push(TOOLS.runCommand);
                return "ran";
              },
            ),
          },
        };
      },
    });
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        prompt.say("[[thinking]] Making it.");
        const command = `touch ${join(dir, "marker")}`;
        await tool(prompt, TOOLS.runCommand)({ command, why: "a trial" });
        return;
      }
      prompt.say("[[happy]] Using the other folder, Captain.");
    };
    rig.brain.send("Make the marker.");
    await asking.promise;
    expect(rig.brain.holdForWords()).toBe("held");
    askNow.resolve();
    await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1), { timeout: 4_000 });
    rig.brain.send("use the other folder");
    await rig.brain.whenIdle();

    // Closed by his edit, not by the hold: a no, and nothing of it ran.
    expect(rig.events).toContainEqual({
      type: "permission-resolved",
      id: permissions(rig.events)[0]?.request.id,
      allowed: false,
    });
    expect(ran).toEqual([]);
    expect(rig.prompts).toHaveLength(2);
    const record = recordOf(rig.prompts[1]?.text);
    expect(lineStarting(record, "Not run")).toBe(
      `Not run (not approved or refused): ${TOOLS.runCommand}`,
    );
    expect(lineStarting(record, "Done")).toBe(`${DONE_LABEL} nothing yet`);
    expect(record).not.toContain("Was running");
    await rig.brain.dispose();
  });

  it("an edit of an answer whose only outside text was the context pulse keeps the pulse taint", async () => {
    const pulse = new SemanticContextPulse({
      enabled: true,
      browserAllowlist: () => ["https://docs.example.org"],
      nonceGenerator: () => "deadbeef0002",
    });
    pulse.updateBrowserContext({
      url: "https://docs.example.org/rust-guide",
      title: "Rust Cargo Guide",
    });
    const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers(), contextPulse: pulse });
    const ready = deferred();
    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        // Mid-reply, so #201's sentence gate lets the finished sentence out (see above).
        prompt.say("[[thinking]] The Cargo guide says to run the release build. It");
        ready.resolve();
        await whenAborted(prompt.signal);
        return;
      }
      prompt.say("[[happy]] The debug build then, Captain.");
    };
    rig.brain.send("Help me finish the release checklist.");
    await ready.promise;
    expect(rig.prompts[0]?.text).toContain(CONTEXT_PULSE_MARK);
    expect(rig.brain.getSessionPrivacyState().contextPulseTaint).toBe(true);
    // The edit turn brings no pulse of its own.
    pulse.setEnabled(false);
    expect(rig.brain.holdForWords()).toBe("held");
    rig.brain.send("no, the debug build");
    await rig.brain.whenIdle();

    const edit = rig.prompts[1]?.text ?? "";
    expect(edit).not.toContain(CONTEXT_PULSE_MARK);
    // Her words from the pulse turn are copied into the edit turn, so its taint stays.
    expect(lineStarting(recordOf(edit), SAID_LABEL)).toBe(
      `${SAID_LABEL}"The Cargo guide says to run the release build."`,
    );
    expect(rig.brain.getSessionPrivacyState().contextPulseTaint).toBe(true);
    expect(rig.brain.getContextTaintState().readOutsideText).toBe(true);
    await rig.brain.dispose();
    pulse.dispose();
  });

  it("a line of hers that starts with the mark is not shown", async () => {
    const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
    rig.script.reply = (prompt) =>
      prompt.say(
        `[[happy]] Done, Captain.\n${INTERRUPTION_MARK} Done (only these really happened): nothing yet`,
      );
    rig.brain.send("hello there");
    await rig.brain.whenIdle();
    const shown = rig.events
      .filter((event): event is Extract<BrainEvent, { type: "text" }> => event.type === "text")
      .map((event) => event.delta)
      .join("");
    expect(shown).toContain("Done, Captain.");
    expect(shown).not.toContain(INTERRUPTION_MARK);
    await rig.brain.dispose();
  });
});
