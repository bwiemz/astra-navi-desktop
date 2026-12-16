import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrainEvent } from "../src/shared/ipc.ts";
import type { ActionLog } from "../src/core/actionLog.ts";
import { Brain, type SendOptions } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { ToolHost } from "../src/core/agentTools.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { TurnTrace } from "../src/core/trace.ts";
import {
  BUDGET_DECLINE_RESULT,
  BUDGET_WRAP_UP_PROMPT,
  DEFAULT_TURN_BUDGETS,
  WRAP_UP_LINES,
  type TurnBudgetKind,
} from "../src/core/turnBudget.ts";

interface Prompted {
  text: string;
  functions: Record<string, { handler(input: unknown): Promise<string> }>;
  say(words: string): void;
  /** The signal the prompt was given: only the prompt's, never the turn's own. */
  signal: AbortSignal;
  /** Whether that signal was already aborted when the prompt began. */
  abortedAtStart: boolean;
}

/** What the fake session throws to unwind a script once the session has stopped the prompt. */
class PromptStopped extends Error {}

interface Audited {
  tool: string;
  outcome: string;
}

/** What each brain made in the running test emitted, and what its scripts threw. */
const watched: { events: BrainEvent[]; thrown: unknown[] }[] = [];
afterEach(() => {
  // A failed expect inside a script is caught by the turn it ran in, and only shows here.
  for (const { events, thrown } of watched.splice(0)) {
    expect(thrown).toEqual([]);
    expect(events.filter((event) => event.type === "error")).toEqual([]);
  }
});

/** A brain whose model says whatever the test scripts, and whose clock the test holds. */
async function rig(
  dir: string,
  budgets: boolean = true,
  extra: { maxToolSteps?: number } = {},
  /** The conversation her engine holds; without one it keeps none. */
  held?: { history: ChatHistoryItem[] },
): Promise<{
  brain: Brain;
  prompts: Prompted[];
  events: BrainEvent[];
  audited: Audited[];
  traces: TurnTrace[];
  hosts: ToolHost[];
  clock: { t: number };
  script: { reply(prompt: Prompted, turn: number): Promise<void> | void };
}> {
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  const prompts: Prompted[] = [];
  const events: BrainEvent[] = [];
  const audited: Audited[] = [];
  const traces: TurnTrace[] = [];
  const hosts: ToolHost[] = [];
  const clock = { t: 1_000 };
  const thrown: unknown[] = [];
  watched.push({ events, thrown });
  const script: { reply(prompt: Prompted, turn: number): Promise<void> | void } = {
    reply: () => undefined,
  };
  // As node-llama-cpp's LlamaChatSession (3.22.3) does when the signal is aborted inside a
  // function handler with stopOnAbortSignal: the call's result is dropped, the prompt
  // resolves with the partial text, and nothing throws (LlamaChatSession.js:206-259).
  // Without stopOnAbortSignal it throws instead, and so does this.
  const session = {
    prompt: async (
      text: string,
      options: {
        functions: Prompted["functions"];
        onTextChunk(chunk: string): void;
        signal: AbortSignal;
        stopOnAbortSignal?: boolean;
      },
    ): Promise<string> => {
      const functions: Prompted["functions"] = {};
      for (const [name, found] of Object.entries(options.functions)) {
        functions[name] = {
          handler: async (input) => {
            const result = await found.handler(input);
            if (options.signal.aborted) {
              if (options.stopOnAbortSignal !== true) throw new Error("The prompt was aborted.");
              throw new PromptStopped();
            }
            return result;
          },
        };
      }
      const prompt = {
        text,
        functions,
        say: options.onTextChunk,
        signal: options.signal,
        abortedAtStart: options.signal.aborted,
      };
      prompts.push(prompt);
      try {
        await script.reply(prompt, prompts.length);
      } catch (error) {
        if (!(error instanceof PromptStopped)) {
          thrown.push(error);
          throw error;
        }
      }
      return "";
    },
    decide: vi.fn(() => Promise.resolve({ claimed: { value: 0.09 } })),
  };
  const engine = new Proxy(
    {
      getHistory: () => held?.history ?? [],
      ...(held
        ? {
            setHistory: (history: ChatHistoryItem[]) => {
              held.history = history;
            },
          }
        : {}),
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
  const actions = {
    add: (entry: Audited) => audited.push({ tool: entry.tool, outcome: entry.outcome }),
  } as unknown as ActionLog;
  const brain = new Brain({
    config,
    memory: new MemoryStore(join(dir, "memory.json")),
    environment,
    engine: engine as unknown as LocalEngine,
    historyFile: join(dir, "conversation.json"),
    emit: (event) => events.push(event),
    actions,
    onTrace: (trace) => traces.push(trace),
    ...extra,
    lab: {
      tools: (functions, host) => {
        hosts.push(host);
        return functions;
      },
    },
    // The clock is given with or without budgets: a budget given by default would otherwise
    // run on the real clock, which the test's jumps never reach, and pass unseen.
    budgetClock: { now: () => clock.t, wallNow: () => clock.t },
    ...(budgets ? { turnBudgets: DEFAULT_TURN_BUDGETS } : {}),
  });
  return { brain, prompts, events, audited, traces, hosts, clock, script };
}

async function theQuestion(events: readonly BrainEvent[]): Promise<BrainEvent | undefined> {
  for (let waited = 0; waited < 400; waited += 1) {
    const question = events.find((event) => event.type === "permission");
    if (question) return question;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return undefined;
}

const SUM = { expression: "2 + 2" };

describe("a turn's time budget at the tool gate", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-budget-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function tool(prompt: Prompted, name: string): (input: unknown) => Promise<string> {
    const found = prompt.functions[name];
    if (!found) throw new Error(`no ${name} tool`);
    return (input) => found.handler(input);
  }

  it("gives no budget unless deps.turnBudgets is given", async () => {
    const { brain, script, clock } = await rig(dir, false);
    const results: string[] = [];
    script.reply = async (prompt) => {
      const sum = tool(prompt, TOOLS.calculate);
      results.push(await sum(SUM));
      clock.t += 1_000_000;
      results.push(await sum(SUM));
      prompt.say("Done, Captain.");
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(results).toHaveLength(2);
    expect(results).not.toContain(BUDGET_DECLINE_RESULT);
    await brain.dispose();
  });

  it("declines a spoken turn's call past its limit, with the failure text, and audits it", async () => {
    const { brain, script, clock, audited } = await rig(dir);
    const results: string[] = [];
    script.reply = async (prompt) => {
      const sum = tool(prompt, TOOLS.calculate);
      results.push(await sum(SUM));
      clock.t += DEFAULT_TURN_BUDGETS.spoken + 1;
      results.push(await sum(SUM));
      prompt.say("Only the first, Captain.");
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(results[0]).not.toBe(BUDGET_DECLINE_RESULT);
    expect(results[1]).toBe(BUDGET_DECLINE_RESULT);
    expect(audited.map((a) => a.outcome)).toContain("refused");
    expect(audited.filter((a) => a.outcome === "refused")).toHaveLength(1);
    await brain.dispose();
  });

  it("never declines remember, even after the stop", async () => {
    const { brain, script, clock } = await rig(dir);
    const results: string[] = [];
    script.reply = async (prompt) => {
      await tool(prompt, TOOLS.calculate)(SUM);
      clock.t += DEFAULT_TURN_BUDGETS.spoken + 1;
      results.push(await tool(prompt, TOOLS.calculate)(SUM));
      results.push(
        await tool(prompt, TOOLS.remember)({ kind: "profile", text: "Captain likes tea." }),
      );
      prompt.say("Noted, Captain.");
    };
    brain.send("Add it up and remember I like tea.", { spoken: true });
    await brain.whenIdle();
    expect(results[0]).toBe(BUDGET_DECLINE_RESULT);
    expect(results[1]).not.toBe(BUDGET_DECLINE_RESULT);
    await brain.dispose();
  });

  it("does not count the time spent waiting on his answer", async () => {
    const { brain, script, clock, events } = await rig(dir);
    const results: string[] = [];
    script.reply = async (prompt) => {
      await tool(prompt, TOOLS.calculate)(SUM);
      clock.t += 5_000;
      const asking = tool(
        prompt,
        TOOLS.runCommand,
      )({
        command: "touch /nonexistent-ai-chan-test/marker",
        why: "a trial",
      });
      const question = await theQuestion(events);
      clock.t += 60_000;
      if (question?.type === "permission") brain.answerPermission(question.request.id, "deny");
      await asking;
      results.push(await tool(prompt, TOOLS.calculate)(SUM));
      prompt.say("Back, Captain.");
    };
    brain.send("Add it up, then touch the marker.", { spoken: true });
    await brain.whenIdle();
    expect(results[0]).not.toBe(BUDGET_DECLINE_RESULT);
    await brain.dispose();
  });

  it("carries the budget into the retry of an empty reply instead of starting a fresh clock", async () => {
    const { brain, prompts, script, clock, hosts } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) {
        await tool(prompt, TOOLS.calculate)(SUM);
        clock.t += DEFAULT_TURN_BUDGETS.spoken + 1;
        // Declined, and then she says nothing: she is asked to answer from what she has.
        await tool(prompt, TOOLS.calculate)(SUM);
      } else {
        prompt.say("[[happy]] That is as far as I got, Captain.");
      }
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(hosts).toHaveLength(2);
    const first = hosts[0]?.turnBudget?.();
    expect(first?.isStopped()).toBe(true);
    expect(hosts[1]?.turnBudget?.()).toBe(first);
    await brain.dispose();
  });

  const turns: { name: string; kind: TurnBudgetKind; start(brain: Brain): void }[] = [
    { name: "typed", kind: "typed", start: (brain) => void brain.send("Add it up.") },
    {
      name: "away",
      kind: "away",
      start: (brain) => void brain.send("Add it up.", { away: true } satisfies SendOptions),
    },
    { name: "event", kind: "event", start: (brain) => brain.announce("A reminder came due.") },
  ];
  for (const { name, kind, start } of turns) {
    it(`gives the ${name} kind of turn its own limit`, async () => {
      const limit = DEFAULT_TURN_BUDGETS[kind];
      for (const [offset, declined] of [
        [-1, false],
        [1, true],
      ] as const) {
        const { brain, script, clock, hosts } = await rig(dir);
        let second = "";
        script.reply = async (prompt) => {
          // An announcement gets no tools of its own, so its budget is read from the host.
          const budget = hosts.at(-1)?.turnBudget?.();
          if (kind === "event") {
            expect(budget?.kind).toBe("event");
            budget?.noteCallStarting("probe");
            clock.t += limit + offset;
            second = budget?.noteCallStarting("probe") ?? "";
          } else {
            const sum = tool(prompt, TOOLS.calculate);
            await sum(SUM);
            clock.t += limit + offset;
            second = await sum(SUM);
          }
          prompt.say("Done, Captain.");
        };
        start(brain);
        await brain.whenIdle();
        expect(second === BUDGET_DECLINE_RESULT || second === "decline").toBe(declined);
        await brain.dispose();
      }
    });
  }
});

describe("a turn that ignores the decline", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-budget-stop-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function tool(prompt: Prompted, name: string): (input: unknown) => Promise<string> {
    const found = prompt.functions[name];
    if (!found) throw new Error(`no ${name} tool`);
    return (input) => found.handler(input);
  }

  /** One call that goes, time passes, a second that is declined, and a third that stops. */
  async function ignoreTheDecline(
    prompt: Prompted,
    clock: { t: number },
    limit: number,
    say?: () => void,
  ): Promise<void> {
    const sum = tool(prompt, TOOLS.calculate);
    await sum(SUM);
    clock.t += limit + 1;
    await sum(SUM);
    say?.();
    await sum(SUM);
  }

  it("a model that obeys the decline answers once: no wrap-up correction", async () => {
    const { brain, prompts, script, clock } = await rig(dir);
    script.reply = async (prompt) => {
      const sum = tool(prompt, TOOLS.calculate);
      await sum(SUM);
      clock.t += DEFAULT_TURN_BUDGETS.spoken + 1;
      expect(await sum(SUM)).toBe(BUDGET_DECLINE_RESULT);
      prompt.say("[[happy]] Four, Captain. That is all I got to.");
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.signal.aborted).toBe(false);
    await brain.dispose();
  });

  it("a model that ignores the decline ends within one extra generation", async () => {
    const { brain, prompts, script, clock } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) {
        await ignoreTheDecline(prompt, clock, DEFAULT_TURN_BUDGETS.spoken);
      } else {
        prompt.say("[[neutral]] I got the first sum, Captain, and no more.");
      }
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    // Only the prompt was stopped; the turn went on to its wrap-up, which has no tools.
    expect(prompts[0]?.signal.aborted).toBe(true);
    expect(prompts[1]?.abortedAtStart).toBe(false);
    expect(Object.keys(prompts[1]?.functions ?? { x: 1 })).toHaveLength(0);
    expect(prompts[1]?.text).toContain(BUDGET_WRAP_UP_PROMPT);
    await brain.dispose();
  });

  it("a stop from inside a handler returns without throwing", async () => {
    const { brain, prompts, script, clock, events, traces } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) await ignoreTheDecline(prompt, clock, DEFAULT_TURN_BUDGETS.spoken);
      else prompt.say("[[neutral]] That is all, Captain.");
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    expect(prompts).toHaveLength(2);
    const first = traces[0];
    expect(first?.calls.map((call) => call.outcome)).toEqual(["done", "refused", "refused"]);
    await brain.dispose();
  });

  it("no declined call reads as done", async () => {
    const { brain, prompts, script, clock, traces } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn !== 1) return;
      // The one call that ran failed; the lock was declined and she says it is done.
      await tool(prompt, TOOLS.calculate)({ expression: "((" });
      clock.t += DEFAULT_TURN_BUDGETS.spoken + 1;
      const lock = tool(prompt, TOOLS.runCommand);
      const lockIt = { command: "loginctl lock-session", why: "lock the screen" };
      await lock(lockIt);
      prompt.say("[[happy]] Done, Captain. Screen locked and safe.");
      await lock(lockIt);
    };
    brain.send("Lock the screen.", { spoken: true });
    await brain.whenIdle();
    const checks = traces[0]?.checks ?? [];
    expect(checks.map((check) => check.found)).toContain("claimed");
    expect(prompts).toHaveLength(2);
    await brain.dispose();
  });

  it("a budget stop replaces the empty-reply retry", async () => {
    const { brain, prompts, script, clock } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) await ignoreTheDecline(prompt, clock, DEFAULT_TURN_BUDGETS.spoken);
      else prompt.say("[[neutral]] That is all, Captain.");
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain(BUDGET_WRAP_UP_PROMPT);
    expect(prompts[1]?.text).not.toContain("came out empty");
    await brain.dispose();
  });

  it("a decline followed by silence gets the wrap-up, not the empty-reply retry", async () => {
    const { brain, prompts, script, clock } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) {
        const sum = tool(prompt, TOOLS.calculate);
        await sum(SUM);
        clock.t += DEFAULT_TURN_BUDGETS.spoken + 1;
        await sum(SUM);
      } else {
        prompt.say("[[neutral]] That is all, Captain.");
      }
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain(BUDGET_WRAP_UP_PROMPT);
    expect(prompts[1]?.text).not.toContain("came out empty");
    expect(prompts[0]?.signal.aborted).toBe(false);
    await brain.dispose();
  });

  it("an out-of-time reply that only echoes the context archive keeps his question for the wrap-up", async () => {
    const held: { history: ChatHistoryItem[] } = { history: [] };
    const { brain, prompts, script, clock } = await rig(dir, true, {}, held);
    const seen: ChatHistoryItem[][] = [];
    const echo = '<folded_branch id="fold-8" steps="2">read notes.txt</folded_branch>';
    script.reply = async (prompt, turn) => {
      seen.push(structuredClone(held.history));
      if (turn === 1) {
        const sum = tool(prompt, TOOLS.calculate);
        // A call that fails is no tool done, so nothing but his question is there to keep.
        await sum({ expression: "2 +" });
        clock.t += DEFAULT_TURN_BUDGETS.spoken + 1;
        expect(await sum(SUM)).toBe(BUDGET_DECLINE_RESULT);
        prompt.say(echo);
        held.history = [
          { type: "user", text: "Add it up." },
          { type: "model", response: [echo] },
        ];
      } else {
        prompt.say("[[neutral]] I ran out of time on that, Captain.");
      }
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain(BUDGET_WRAP_UP_PROMPT);
    expect(seen[1]).toEqual([{ type: "user", text: "Add it up." }]);
    await brain.dispose();
  });

  it("follow-through findings fold into the one wrap-up", async () => {
    const { brain, prompts, script, clock, traces } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn !== 1) return;
      await tool(prompt, TOOLS.calculate)({ expression: "((" });
      clock.t += DEFAULT_TURN_BUDGETS.spoken + 1;
      const lock = tool(prompt, TOOLS.runCommand);
      const lockIt = { command: "loginctl lock-session", why: "lock the screen" };
      await lock(lockIt);
      prompt.say("[[happy]] Done, Captain. Screen locked and safe.");
      await lock(lockIt);
    };
    brain.send("Lock the screen.", { spoken: true });
    await brain.whenIdle();
    // The reply, the correction folded with the wrap-up: no third prompt.
    expect(prompts).toHaveLength(2);
    const text = prompts[1]?.text ?? "";
    expect(text).toContain(BUDGET_WRAP_UP_PROMPT);
    // The tool-free line for the finding comes first, then the wrap-up, in the one message.
    const lineAt = text.indexOf(WRAP_UP_LINES["claimed"] ?? "missing");
    expect(lineAt).toBeGreaterThan(-1);
    expect(text.indexOf(BUDGET_WRAP_UP_PROMPT)).toBeGreaterThan(lineAt);
    expect(text).not.toContain("tools are allowed");
    expect(traces[0]?.checks).toContainEqual({ found: "claimed", did: "wrap-up" });
    expect(Object.keys(prompts[1]?.functions ?? { x: 1 })).toHaveLength(0);
    await brain.dispose();
  });

  it("an obeyed decline followed by a false claim gets one wrap-up, offered no tools", async () => {
    const { brain, prompts, script, clock } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn !== 1) return;
      await tool(prompt, TOOLS.calculate)({ expression: "((" });
      clock.t += DEFAULT_TURN_BUDGETS.spoken + 1;
      await tool(prompt, TOOLS.runCommand)({ command: "loginctl lock-session", why: "lock" });
      // She obeys the decline in that she makes no third call, but claims it is done.
      prompt.say("[[happy]] Done, Captain. Screen locked and safe.");
    };
    brain.send("Lock the screen.", { spoken: true });
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    const text = prompts[1]?.text ?? "";
    const lineAt = text.indexOf(WRAP_UP_LINES["claimed"] ?? "missing");
    expect(lineAt).toBeGreaterThan(-1);
    expect(text.indexOf(BUDGET_WRAP_UP_PROMPT)).toBeGreaterThan(lineAt);
    expect(Object.keys(prompts[1]?.functions ?? { x: 1 })).toHaveLength(0);
    await brain.dispose();
  });

  /** Time runs out on the turn, then she says `claim` with nothing done; the wrap-up says `again`. */
  function outOfTimeThen(claim: string, again: string, clock: { t: number }) {
    return async (prompt: Prompted, turn: number): Promise<void> => {
      if (turn === 1) {
        const sum = tool(prompt, TOOLS.calculate);
        await sum({ expression: "((" });
        clock.t += DEFAULT_TURN_BUDGETS.spoken + 1;
        await sum(SUM);
        prompt.say(claim);
      } else {
        prompt.say(again);
      }
    };
  }

  it("a wrap-up after a false word that something was kept still counts as about keeping", async () => {
    const { brain, prompts, script, clock, events, traces } = await rig(dir);
    script.reply = outOfTimeThen(
      "Saved to your notes, Captain.",
      "Got it, it's in your notes now, Captain.",
      clock,
    );
    brain.send("Remember that my sister is called Dana.", { spoken: true });
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain(WRAP_UP_LINES["claimed"] ?? "missing");
    expect(traces[0]?.checks).toContainEqual({ found: "claimed", did: "wrap-up" });
    // The wrap-up has no tools and asks nothing more: the same untrue word gets a notice.
    expect(events.filter((event) => event.type === "caution")).toHaveLength(1);
    expect(traces[1]?.checks.map((check) => check.found)).toContain("claimed");
    await brain.dispose();
  });

  it("a wrap-up after another false claim does not count as about keeping", async () => {
    const { brain, prompts, script, clock, events } = await rig(dir);
    script.reply = outOfTimeThen(
      "[[happy]] Done, Captain. Screen locked and safe.",
      "It's in your notes now, Captain.",
      clock,
    );
    brain.send("Lock the screen.", { spoken: true });
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.text).toContain(WRAP_UP_LINES["claimed"] ?? "missing");
    expect(events.filter((event) => event.type === "caution")).toEqual([]);
    await brain.dispose();
  });

  it("a budget-stopped turn never auto-continues", async () => {
    const { brain, prompts, script, clock } = await rig(dir, true, { maxToolSteps: 3 });
    script.reply = async (prompt) => {
      const sum = tool(prompt, TOOLS.calculate);
      await sum({ expression: "1 + 1" });
      await sum({ expression: "2 + 2" });
      await sum({ expression: "3 + 3" });
      clock.t += DEFAULT_TURN_BUDGETS.typed + 1;
      await sum({ expression: "4 + 4" });
      prompt.say("That is as far as I got, Captain.");
    };
    brain.send("Add it up, a lot.");
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    await brain.dispose();
  });

  it("an aborted turn after a stop queues no wrap-up", async () => {
    const { brain, prompts, script, clock } = await rig(dir);
    script.reply = async (prompt) => {
      const sum = tool(prompt, TOOLS.calculate);
      await sum(SUM);
      clock.t += DEFAULT_TURN_BUDGETS.spoken + 1;
      await sum(SUM);
      brain.interrupt();
      await sum(SUM);
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(prompts).toHaveLength(1);
    await brain.dispose();
  });

  it("a wrap-up turn that comes back empty queues nothing more", async () => {
    const { brain, prompts, script, clock } = await rig(dir);
    script.reply = async (prompt, turn) => {
      if (turn === 1) await ignoreTheDecline(prompt, clock, DEFAULT_TURN_BUDGETS.spoken);
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(prompts).toHaveLength(2);
    await brain.dispose();
  });
});

describe("a budget-stopped turn in the trace", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-budget-trace-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function sum(prompt: Prompted): Promise<string> {
    const found = prompt.functions[TOOLS.calculate];
    if (!found) throw new Error("no calculate tool");
    return found.handler(SUM);
  }

  it("a budget-stopped turn's trace says so", async () => {
    const { brain, script, clock, traces } = await rig(dir);
    clock.t = 5_000;
    script.reply = async (prompt) => {
      await sum(prompt);
      clock.t += DEFAULT_TURN_BUDGETS.spoken + 1;
      await sum(prompt);
      prompt.say("Only the first, Captain.");
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    const budget = traces[0]?.budget;
    expect(budget?.kind).toBe("spoken");
    expect(budget?.limitMs).toBe(DEFAULT_TURN_BUDGETS.spoken);
    expect(budget?.usedMs).toBeGreaterThanOrEqual(DEFAULT_TURN_BUDGETS.spoken);
    expect(budget?.stoppedAt).toBe(clock.t);
    expect(budget?.notStarted).toEqual([TOOLS.calculate]);
    await brain.dispose();
  });

  it("an unbudgeted turn's trace has no budget key", async () => {
    const { brain, script, clock, traces } = await rig(dir, false);
    script.reply = async (prompt) => {
      await sum(prompt);
      clock.t += 1_000_000;
      await sum(prompt);
      prompt.say("Done, Captain.");
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(traces).toHaveLength(1);
    expect(traces[0]).not.toHaveProperty("budget");
    await brain.dispose();
  });

  it("a budgeted turn that stayed in time has no budget key", async () => {
    const { brain, script, traces } = await rig(dir);
    script.reply = async (prompt) => {
      await sum(prompt);
      prompt.say("Four, Captain.");
    };
    brain.send("Add it up.", { spoken: true });
    await brain.whenIdle();
    expect(traces).toHaveLength(1);
    expect(traces[0]).not.toHaveProperty("budget");
    await brain.dispose();
  });
});
