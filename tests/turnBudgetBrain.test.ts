import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import {
  BUDGET_DECLINE_RESULT,
  DEFAULT_TURN_BUDGETS,
  type TurnBudgetKind,
} from "../src/core/turnBudget.ts";

interface Prompted {
  text: string;
  functions: Record<string, { handler(input: unknown): Promise<string> }>;
  say(words: string): void;
}

interface Audited {
  tool: string;
  outcome: string;
}

/** A brain whose model says whatever the test scripts, and whose clock the test holds. */
async function rig(
  dir: string,
  budgets: boolean = true,
): Promise<{
  brain: Brain;
  prompts: Prompted[];
  events: BrainEvent[];
  audited: Audited[];
  hosts: ToolHost[];
  clock: { t: number };
  script: { reply(prompt: Prompted, turn: number): Promise<void> | void };
}> {
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  const prompts: Prompted[] = [];
  const events: BrainEvent[] = [];
  const audited: Audited[] = [];
  const hosts: ToolHost[] = [];
  const clock = { t: 1_000 };
  const script: { reply(prompt: Prompted, turn: number): Promise<void> | void } = {
    reply: () => undefined,
  };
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
    decide: vi.fn(() => Promise.resolve({ claimed: { value: 0.09 } })),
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
    lab: {
      tools: (functions, host) => {
        hosts.push(host);
        return functions;
      },
    },
    ...(budgets
      ? {
          turnBudgets: DEFAULT_TURN_BUDGETS,
          budgetClock: { now: () => clock.t, wallNow: () => clock.t },
        }
      : {}),
  });
  return { brain, prompts, events, audited, hosts, clock, script };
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
