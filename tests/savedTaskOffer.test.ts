/**
 * Offering to save: after a multi-step task that changed something, she ends her reply
 * once, in his language, with an offer to save it, and `save_task` is on offer for his
 * next message so his "yes" can be acted on.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Brain, TurnTicket } from "../src/core/brain.ts";
import type { Fleet, Machine } from "../src/core/fleet.ts";
import type { InterruptionHold } from "../src/core/interruptionHold.ts";
import {
  BUDGET_OFFER_LINE,
  CARRY_ON_CONFIRMATION,
  type CarryOnJob,
} from "../src/core/turnBudget.ts";
import type { BrainEvent, HoldForWordsResult } from "../src/shared/ipc.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TOOLS } from "../src/core/permissions.ts";
import {
  SavedTaskJournal,
  type LatchState,
  type TaintLatch,
} from "../src/core/savedTaskJournal.ts";
import { SAVE_OFFER_LINES, saveOfferLine, shouldOfferSave } from "../src/core/savedTasks.ts";
import { checkReply, type FinishedReply } from "../src/core/followThrough.ts";
import { claimsAnAction, claimsTaskSaved, saysItIsHappeningNow } from "../src/core/claims.ts";
import { looksLikeFailedResult } from "../src/core/agentTools.ts";
import { DAEMON_STEP_FAILED_RE } from "../src/core/workflowRunner.ts";
import type { CompiledSkill, CompiledSkillStore } from "../src/core/skillCompiler.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { WorkflowRunner } from "../src/core/workflowRunner.ts";

const off: LatchState = {
  outsideText: false,
  visual: false,
  audio: false,
  contextPulse: false,
  mcp: false,
};
const on = (l: TaintLatch): LatchState => ({ ...off, [l]: true });

function calls(commands: string[], tool = "run_command"): SavedTaskJournal {
  const j = new SavedTaskJournal();
  j.noteUserRequest();
  for (const c of commands) {
    const isTool = c.includes(":") || c === TOOLS.saveTask;
    j.record({
      tool: isTool ? c : tool,
      args: isTool ? {} : { command: c },
      ok: true,
      asked: false,
      before: off,
      after: off,
    });
  }
  return j;
}
function withWebRead(j: SavedTaskJournal): SavedTaskJournal {
  j.record({
    tool: "read_web_page",
    args: { url: "https://x" },
    ok: true,
    asked: false,
    before: off,
    after: on("outsideText"),
  });
  return j;
}

describe("shouldOfferSave", () => {
  it.each([
    ["two calls", calls(["rm -rf a", "ls"]), false],
    ["three reads", calls(["ls", "df -h", "du -sh x"]), false],
    ["three with one change", calls(["ls", "find /d -name '*.tmp' -delete", "df -h"]), true],
    ["a saved-task run", calls(["ls", "rm a", "workflow:clean"]), false],
    ["a skill run", calls(["ls", "rm a", "skill:tidy"]), false],
    ["foreign source", withWebRead(calls(["ls", "rm a", "df"])), false],
  ])("%s -> offer %s", (_n, j, want) => expect(shouldOfferSave(j)).toBe(want));

  it("offers once per request", () => {
    const j = calls(["ls", "rm a", "df"]);
    j.markOffered();
    expect(shouldOfferSave(j)).toBe(false);
  });

  it("does not count a failed call towards the three", () => {
    const j = calls(["ls", "rm a"]);
    j.record({
      tool: "run_command",
      args: { command: "df" },
      ok: false,
      asked: false,
      before: off,
      after: off,
    });
    expect(shouldOfferSave(j)).toBe(false);
  });

  it("does not offer when save_task itself was one of the calls", () => {
    expect(shouldOfferSave(calls(["ls", "rm a", "save_task:x"]))).toBe(true);
    expect(shouldOfferSave(calls(["ls", "rm a", TOOLS.saveTask]))).toBe(false);
  });
});

describe("the offer in her words", () => {
  it("offers in Japanese in a Japanese conversation", () => {
    expect(saveOfferLine("ja")).toBe(SAVE_OFFER_LINES.ja);
    expect(saveOfferLine("zh")).toBe(SAVE_OFFER_LINES.zh);
    expect(saveOfferLine("en")).toBe(SAVE_OFFER_LINES.en);
    expect(saveOfferLine("fr")).toBe(SAVE_OFFER_LINES.en);
  });
  it("uses the exact lines", () => {
    expect(SAVE_OFFER_LINES.en).toBe(
      "Did I get that right? If so, I can save it so next time it's one step.",
    );
    expect(SAVE_OFFER_LINES.ja).toBe(
      "これで合っていましたか？よければ保存して、次からはワンステップでできるようにします。",
    );
    expect(SAVE_OFFER_LINES.zh).toBe("我做得对吗？如果对，我可以把它保存下来，下次一步就能完成。");
  });
});

describe("a false 'saved' claim in the present tense (N4)", () => {
  it.each([
    "Astra saves the rule: delete .tmp files in Downloads. Next time you say 'tidy Downloads', Astra will do exactly this.",
    "Saved it as a task.",
    "I saved it as a task, so next time just say tidy Downloads.",
  ])("is caught: %s", (said) => {
    expect(claimsTaskSaved(said)).toBe(true);
  });

  it("counts the next-time promise only as the answer to her offer", () => {
    const said = "Done. Next time just say 'tidy Downloads'.";
    expect(claimsTaskSaved(said)).toBe(false);
    expect(claimsTaskSaved(said, { answeringOffer: true })).toBe(true);
  });

  it.each([
    'Done. Your task "Check then clean Downloads" is saved at Documents/tasks/check.md.',
    'Your task "Tidy Downloads" is saved.',
    "The task has been saved, so ask for it again any time.",
    "Your cleanup task was saved for next time.",
    "It got saved as a task.",
    "Done, saved it as a task.",
    'The task "Tidy Downloads" has been saved.',
  ])("is caught as a passive claim: %s", (said) => {
    expect(claimsTaskSaved(said)).toBe(true);
  });

  it.each([
    "Not to worry, I saved it as a task.",
    "No problem, the task is saved.",
    "No worries, I've saved it as a task.",
    "No worries I saved it as a task.",
    'Your task "Do not disturb" is saved.',
  ])("a false claim after an interjection or a quoted name is still caught: %s", (said) => {
    expect(claimsTaskSaved(said)).toBe(true);
  });

  it.each([
    "Okay, it wasn't saved as a task.",
    "I haven't saved it as a task.",
    "No task has been saved yet.",
    "Nothing was saved as a task, since you said no.",
  ])("an honest denial is not caught: %s", (said) => {
    expect(claimsTaskSaved(said)).toBe(false);
  });

  it.each([
    "Your file is saved.",
    "The notes are saved in notes.txt.",
    "The file has been saved.",
    "I saved it to notes.txt.",
  ])("a passive claim about a file is not caught: %s", (said) => {
    expect(claimsTaskSaved(said)).toBe(false);
  });

  it.each([
    SAVE_OFFER_LINES.en,
    SAVE_OFFER_LINES.ja,
    SAVE_OFFER_LINES.zh,
    "Tidied up, Captain. " + SAVE_OFFER_LINES.en,
    "I can save it as a task if you like.",
    "Want me to save that?",
    "Okay, I deleted the temp files.",
    "I've saved that.",
    "I saved it to notes.txt.",
    "Saved that.",
  ])("is not caught: %s", (said) => {
    expect(claimsTaskSaved(said)).toBe(false);
  });
});

describe("a promise to save, as the answer to her offer (K2a)", () => {
  const promises = [
    "Astra will save this cleanup as a task",
    "I'll save that as a task now.",
    "I'm saving it as a saved task.",
    // "going to" after Astra, as after "I" (F5).
    "Astra is going to save this as a task",
    "Astra's going to save that as a task",
  ];
  it.each(promises)("is caught when answering: %s", (said) => {
    expect(claimsTaskSaved(said, { answeringOffer: true })).toBe(true);
  });
  it.each(promises)("is not caught otherwise: %s", (said) => {
    expect(claimsTaskSaved(said)).toBe(false);
  });
  it.each(["Shall I save this as a task?", "I can save it as a task."])(
    "an offer or a question is no claim, even when answering: %s",
    (said) => {
      expect(claimsTaskSaved(said, { answeringOffer: true })).toBe(false);
    },
  );
});

describe("she says a saved task is running now (K2b)", () => {
  it.each([
    "Astra's running that saved cleanup job on Downloads…",
    "I'm running the saved task now.",
    // A guard word inside an earlier clause does not excuse the claim (G1).
    "I looked when you asked and I'm running the saved task now.",
    "Since you said yes when I asked, I'm running the saved cleanup.",
  ])("is caught: %s", (said) => {
    expect(saysItIsHappeningNow(said)).toBe(true);
  });
  it.each([
    "Want me to run the saved task?",
    "I'm running low on ideas.",
    "Next time I'm running the saved task, I'll show you first.",
    // A guard word that opens a clause before a comma (F6).
    "Next time, I'm running the saved task first.",
    "When you're ready, I'm starting the saved cleanup.",
  ])("is not caught: %s", (said) => {
    expect(saysItIsHappeningNow(said)).toBe(false);
  });
});

describe("follow-through on a saved-task claim (N4)", () => {
  const turn = (over: Partial<FinishedReply> = {}): FinishedReply => ({
    message: { text: "yes", spoken: false, event: false },
    reply: "Saved it as a task.",
    saidBeforeLastTool: 0,
    steps: 0,
    toolsDone: 0,
    actionsRun: 0,
    refused: false,
    hadNotes: false,
    onScreen: "",
    turnsSinceTool: 0,
    offeredFewer: false,
    has: () => true,
    offered: () => true,
    aborted: () => false,
    userWentOn: () => false,
    secondLook: async () => 0.05,
    ...over,
  });
  it("corrects a claim with no save_task call, even when the second look would let it pass", async () => {
    const out = await checkReply(turn());
    expect(out.falseClaim).toBe(true);
    expect(out.followUps.map((f) => f.did)).toEqual(["again"]);
  });
  it("corrects it even when another action tool worked in the reply", async () => {
    const out = await checkReply(turn({ actionsRun: 1, toolsDone: 1, steps: 1 }));
    expect(out.falseClaim).toBe(true);
  });
  const live =
    "Astra saves the rule: delete .tmp files. Next time you say 'tidy Downloads', Astra will do exactly this.";
  it("still catches the live sentence after his yes to the offer", async () => {
    const out = await checkReply(turn({ reply: live, answeredSaveOffer: true }));
    expect(out.falseClaim).toBe(true);
  });
  it("corrects a promise to save with no save_task call, after his yes to the offer (K2a)", async () => {
    const promise = "Astra will save this cleanup as a task.";
    const out = await checkReply(turn({ reply: promise, answeredSaveOffer: true }));
    expect(out.falseClaim).toBe(true);
    expect(out.followUps.map((f) => f.did)).toEqual(["again"]);
    // Not on a turn that answered no offer: there it is put to the second look.
    expect((await checkReply(turn({ reply: promise }))).falseClaim).toBe(false);
  });
  it("does not correct 'I've saved that' after a worked remember", async () => {
    const out = await checkReply(
      turn({ reply: "I've saved that.", actionsRun: 1, toolsDone: 1, steps: 1 }),
    );
    expect(out.followUps).toEqual([]);
  });
  it("does not correct 'I saved it to notes.txt' after a worked run_command", async () => {
    const out = await checkReply(
      turn({ reply: "I saved it to notes.txt.", actionsRun: 1, toolsDone: 1, steps: 1 }),
    );
    expect(out.followUps).toEqual([]);
  });
  it("does not correct 'Next time just say ...' after a real re-run", async () => {
    const out = await checkReply(
      turn({
        reply: "Done. Next time just say 'tidy Downloads'.",
        actionsRun: 1,
        toolsDone: 1,
        steps: 1,
      }),
    );
    expect(out.followUps).toEqual([]);
  });
  it("catches the passive live sentence after a write_file and no save_task (9j P7)", async () => {
    const out = await checkReply(
      turn({
        reply: 'Done. Your task "Tidy Downloads" is saved at Documents/tasks/tidy.md.',
        actionsRun: 1,
        toolsDone: 1,
        steps: 1,
      }),
    );
    expect(out.falseClaim).toBe(true);
  });
  it("does not correct 'Your file is saved.' after a write_file", async () => {
    const out = await checkReply(
      turn({ reply: "Your file is saved.", actionsRun: 1, toolsDone: 1, steps: 1 }),
    );
    expect(out.followUps).toEqual([]);
  });
  it("does not correct the passive sentence when save_task worked", async () => {
    const out = await checkReply(
      turn({
        reply: 'Your task "Tidy Downloads" is saved.',
        actionsRun: 1,
        toolsDone: 1,
        steps: 1,
        taskSaved: true,
      }),
    );
    expect(out.falseClaim).toBe(false);
    expect(out.followUps).toEqual([]);
  });
  it("leaves it alone when save_task worked in this reply", async () => {
    const out = await checkReply(turn({ actionsRun: 1, toolsDone: 1, steps: 1, taskSaved: true }));
    expect(out.falseClaim).toBe(false);
    expect(out.followUps).toEqual([]);
  });
  it("leaves the offer line alone", async () => {
    const out = await checkReply(turn({ reply: `Tidied up. ${SAVE_OFFER_LINES.en}` }));
    expect(out.followUps).toEqual([]);
  });
});

describe("the claims check still stands", () => {
  it("still catches 'Saved it!' with no save_task call", () => {
    expect(claimsAnAction("Saved it, Captain.")).toBe(true);
    expect(claimsAnAction("I saved it as a task.")).toBe(true);
  });
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

interface Harness {
  brain: Brain;
  events: BrainEvent[];
  offeredPerTurn: string[][];
  /** The description of every tool offered, per turn. */
  describedPerTurn: Record<string, string>[];
  /** The text handed to the model each turn. */
  promptsPerTurn: string[];
  historyAtPrompt: unknown[][];
  history: () => ChatHistoryItem[];
  text: () => string;
  config: ConfigStore;
  /** Each job "carry on" started, as the background queue was handed it (7b). */
  started: CarryOnJob[];
  /** The command of each step the runner really ran, listings and the task's own steps alike. */
  stepCommands: string[];
  recorder: WorkflowRecorder;
}

/** How the test answers a question put to him: yes, no, or not at all (it waits). */
type Answer = "allow" | "deny" | null;

async function harness(
  script: (
    turn: number,
    opts: {
      fns: Record<string, { handler: (a: unknown) => Promise<unknown> }>;
      say: (s: string) => void;
    },
  ) => Promise<void>,
  options: {
    latchAfterCalls?: (b: Brain) => void;
    stepOutput?: string;
    /** Tool routing; on by default here, off is the default config. */
    fitting?: boolean;
    /** A time budget on every turn, run by a clock the test holds (7b). */
    budget?: { clock: { t: number }; limitMs: number };
    /** How each question is answered; yes to all of them by default. */
    answer?: (request: { id: string; title: string }) => Answer;
    /** Which commands the runner's steps fail on; none by default. */
    stepFails?: (command: string) => boolean;
    /** Called as each step runs, with the brain: a test stops the turn from here. */
    onStep?: (command: string, brain: Brain) => void;
    /** Compiled skills she is offered as `skill:<slug>` tools. */
    skills?: CompiledSkill[];
    /** Other machines she can reach with `remote`; none by default. */
    fleet?: Fleet;
    /** Called with each event the brain emits, after it is recorded, with the brain. */
    onEvent?: (event: BrainEvent, brain: Brain) => void;
  } = {},
): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "aichan-offer-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const home = join(root, "home");
  const workspace = join(home, "workspace");
  await mkdir(dataDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const config = new ConfigStore(join(dataDir, "config.json"));
  await config.load();
  // With routing on, save_task is only offered when asked for or when the offer made it so.
  await config.update({ fittingTools: options.fitting ?? true });
  const memory = new MemoryStore(join(dataDir, "memories.json"));
  await memory.load();
  const started: CarryOnJob[] = [];
  const stepCommands: string[] = [];
  const recorder = new WorkflowRecorder({ dataDir });
  const runner = new WorkflowRunner({
    dataDir,
    workspaceDir: workspace,
    recorder,
    policyContext: () => ({
      workspace,
      home,
      privateDirs: [dataDir],
      handsOff: config.value.handsOff,
    }),
    stepExecutor: async ({ renderedArgs }) => {
      const command = String(renderedArgs["command"]);
      stepCommands.push(command);
      if (brainRef) options.onStep?.(command, brainRef);
      if (options.stepFails?.(command)) return { ok: false, error: "the disk was busy" };
      return { ok: true, output: options.stepOutput ?? "ok" };
    },
  });
  const events: BrainEvent[] = [];
  const offeredPerTurn: string[][] = [];
  const describedPerTurn: Record<string, string>[] = [];
  const promptsPerTurn: string[] = [];
  const historyAtPrompt: unknown[][] = [];
  let history: ChatHistoryItem[] = [];
  let turn = 0;
  const session = {
    prompt: async (
      promptText: string,
      opts: {
        functions: Record<
          string,
          { handler: (a: unknown) => Promise<unknown>; description?: string }
        >;
        onTextChunk?: (c: string) => void;
      },
    ) => {
      turn += 1;
      offeredPerTurn.push(Object.keys(opts.functions));
      promptsPerTurn.push(promptText);
      describedPerTurn.push(
        Object.fromEntries(
          Object.entries(opts.functions).map(([name, fn]) => [name, fn.description ?? ""]),
        ),
      );
      historyAtPrompt.push([...history]);
      let said = "";
      await script(turn, {
        fns: opts.functions,
        say: (s) => {
          said += s;
          opts.onTextChunk?.(s);
        },
      });
      history = [
        ...history,
        { type: "user", text: "his message" },
        { type: "model", response: said ? [said] : [] },
      ];
      return "";
    },
    decide: async () => ({ claimed: { value: 0 } }),
  };
  const engine = new Proxy(
    {
      getHistory: () => history,
      setHistory: (items: ChatHistoryItem[]) => {
        history = items;
      },
      session: () => Promise.resolve(session),
    } as Record<string, unknown>,
    {
      get: (target, key: string) =>
        key === "then" ? undefined : (target[key] ?? ((): undefined => undefined)),
    },
  );
  const environment: EnvironmentFacts = {
    userName: "tester",
    home,
    workspace,
    osName: "Linux",
    desktop: "none",
    commands: new Set(),
  };
  let brainRef: Brain | null = null;
  const brain = new Brain({
    config,
    memory,
    environment,
    engine: engine as unknown as LocalEngine,
    historyFile: join(dataDir, "history.json"),
    workflowRecorder: () => recorder,
    workflowRunner: () => runner,
    ...(options.skills
      ? {
          compiledSkills: {
            list: () => options.skills ?? [],
            // Found by name, as the real store's router descriptors are.
            toRouterDescriptors: () =>
              Promise.resolve(
                (options.skills ?? []).map((sk) => ({
                  toolName: `skill:${sk.slug}`,
                  name: sk.name,
                  description: sk.description,
                  sayings: [sk.name, sk.slug],
                })),
              ),
          } as unknown as CompiledSkillStore,
        }
      : {}),
    ...(options.fleet ? { fleet: options.fleet } : {}),
    ...(options.budget
      ? {
          turnBudgets: {
            spoken: options.budget.limitMs,
            typed: options.budget.limitMs,
            event: options.budget.limitMs,
            away: options.budget.limitMs,
          },
          budgetClock: {
            now: () => options.budget?.clock.t ?? 0,
            wallNow: () => options.budget?.clock.t ?? 0,
          },
          continueInBackground: {
            ready: () => true,
            start: (job: CarryOnJob) => {
              started.push(job);
              return Promise.resolve({ id: "job-1", title: "tidy" });
            },
          },
        }
      : {}),
    emit: (e) => {
      events.push(e);
      if (brainRef) options.onEvent?.(e, brainRef);
      if (e.type !== "permission") return;
      const answer = options.answer ? options.answer(e.request) : "allow";
      if (answer !== null) brainRef?.answerPermission(e.request.id, answer);
    },
  });
  brainRef = brain;
  cleanups.unshift(() => brain.dispose());
  return {
    brain,
    events,
    offeredPerTurn,
    describedPerTurn,
    promptsPerTurn,
    historyAtPrompt,
    history: () => history,
    config,
    started,
    stepCommands,
    recorder,
    text: () =>
      events
        .filter((e): e is Extract<BrainEvent, { type: "text" }> => e.type === "text")
        .map((e) => e.delta)
        .join(""),
  };
}

const threeCalls = async (
  fns: Record<string, { handler: (a: unknown) => Promise<unknown> }>,
): Promise<void> => {
  const run = fns[TOOLS.runCommand];
  await run?.handler({ command: "ls", why: "look" });
  await run?.handler({ command: "mkdir tidy", why: "make a folder" });
  await run?.handler({ command: "ls tidy", why: "check" });
};

describe("Brain ends the reply with the offer", () => {
  it("ends her reply with the offer, and offers save_task on his next turn only", async () => {
    const h = await harness(async (turn, { fns, say }) => {
      if (turn === 1) {
        await threeCalls(fns);
        say("Tidied up, Captain.");
      } else say("Okay.");
    });
    h.brain.send("tidy the workspace");
    await h.brain.whenIdle();
    expect(h.text()).toMatch(/so next time it's one step\.$/);
    expect(h.text()).toContain("Tidied up, Captain.");
    h.brain.send("thanks");
    await h.brain.whenIdle();
    h.brain.send("and again");
    await h.brain.whenIdle();
    expect(h.offeredPerTurn[1]).toContain("save_task");
    // From the third turn on it is offered because the conversation holds worked calls on his
    // machine (N11), no longer because of the one-turn flag.
    expect(h.offeredPerTurn[2]).toContain("save_task");
    // And exactly once: the later replies carry no offer.
    expect(h.text().match(/one step\./g)).toHaveLength(1);
  });

  describe("with a time budget (7b)", () => {
    const limitMs = 20_000;
    // Three worked calls that change something, then time runs out and the fourth is declined.
    const stoppedTurn =
      (clock: { t: number }) =>
      async (
        turn: number,
        {
          fns,
          say,
        }: {
          fns: Record<string, { handler: (a: unknown) => Promise<unknown> }>;
          say: (s: string) => void;
        },
      ): Promise<void> => {
        if (turn !== 1) return say("Okay.");
        await threeCalls(fns);
        clock.t += limitMs + 1;
        await fns[TOOLS.runCommand]?.handler({ command: "ls", why: "once more" });
        say("Tidied what I got to, Captain.");
      };

    it("a turn stopped by its time budget gets the carry-on offer and no save offer", async () => {
      const clock = { t: 1_000 };
      const h = await harness(stoppedTurn(clock), { budget: { clock, limitMs } });
      h.brain.send("tidy the workspace");
      await h.brain.whenIdle();
      expect(h.text()).toContain("Tidied what I got to, Captain.");
      expect(h.text()).toContain(BUDGET_OFFER_LINE);
      expect(h.text()).not.toContain(SAVE_OFFER_LINES.en);
    });

    it("control: the same turn inside its budget still gets the save offer", async () => {
      const clock = { t: 1_000 };
      const h = await harness(
        async (turn, { fns, say }) => {
          if (turn !== 1) return say("Okay.");
          await threeCalls(fns);
          say("Tidied up, Captain.");
        },
        { budget: { clock, limitMs } },
      );
      h.brain.send("tidy the workspace");
      await h.brain.whenIdle();
      expect(h.text()).toContain(SAVE_OFFER_LINES.en);
      expect(h.text()).not.toContain(BUDGET_OFFER_LINE);
    });
  });

  it("puts the offer into the history the model holds, so his yes has something to answer", async () => {
    const h = await harness(async (turn, { fns, say }) => {
      if (turn === 1) {
        await threeCalls(fns);
        say("Tidied up, Captain.");
      } else say("Saving.");
    });
    h.brain.send("tidy the workspace");
    await h.brain.whenIdle();
    const last = h.history().at(-1);
    expect(last?.type).toBe("model");
    const said =
      last?.type === "model" ? last.response.filter((p) => typeof p === "string").join("") : "";
    expect(said).toBe(`Tidied up, Captain.\n\n${SAVE_OFFER_LINES.en}`);
    h.brain.send("yes, save it");
    await h.brain.whenIdle();
    expect(JSON.stringify(h.historyAtPrompt[1])).toContain("so next time it's one step.");
  });

  it("offers in Japanese in a Japanese conversation", async () => {
    const h = await harness(async (turn, { fns, say }) => {
      if (turn === 1) {
        await threeCalls(fns);
        say("できました。");
      }
    });
    await h.config.update({ language: "ja" });
    h.brain.send("片付けて");
    await h.brain.whenIdle();
    expect(h.text().endsWith(SAVE_OFFER_LINES.ja)).toBe(true);
  });

  it("makes no offer on a dry-run turn", async () => {
    const h = await harness(async (turn, { fns, say }) => {
      if (turn === 1) {
        await threeCalls(fns);
        say("Pretended.");
      }
    });
    h.brain.send("tidy the workspace", { dryRun: true });
    await h.brain.whenIdle();
    expect(h.text()).not.toContain("one step");
  });

  it("makes no offer when a latch turned on after the last call", async () => {
    let brainRef: Brain | null = null;
    const h = await harness(async (turn, { fns, say }) => {
      if (turn === 1) {
        await threeCalls(fns);
        (brainRef as unknown as { audioTaint: boolean }).audioTaint = true;
        say("Done.");
      }
    });
    brainRef = h.brain;
    h.brain.send("tidy the workspace");
    await h.brain.whenIdle();
    expect(h.text()).not.toContain("one step");
  });

  it("makes no offer after only two calls", async () => {
    const h = await harness(async (turn, { fns, say }) => {
      if (turn === 1) {
        const run = fns[TOOLS.runCommand];
        await run?.handler({ command: "mkdir tidy", why: "x" });
        await run?.handler({ command: "ls", why: "y" });
        say("Done.");
      }
    });
    h.brain.send("tidy the workspace");
    await h.brain.whenIdle();
    expect(h.text()).not.toContain("one step");
  });

  it("makes no offer on a queued background job's turn (Q)", async () => {
    const h = await harness(async (turn, { fns, say }) => {
      if (turn === 1) {
        await threeCalls(fns);
        say("Tidied up.");
      }
    });
    h.brain.send("tidy the workspace", { taskId: "queue:job-1" });
    await h.brain.whenIdle();
    expect(h.text()).toBe("Tidied up.");
  });

  it("leaves no offer for his next message to answer after a queued job's turn (Q)", async () => {
    const h = await harness(async (turn, { fns, say }) => {
      if (turn === 1) {
        await threeCalls(fns);
        say("Tidied up.");
      } else say("Done. Next time just say 'tidy the workspace'.");
    });
    h.brain.send("tidy the workspace", { taskId: "queue:job-1" });
    await h.brain.whenIdle();
    expect((h.brain as unknown as { saveOfferPending: boolean }).saveOfferPending).toBe(false);
    // Read as the answer to an offer, this reply would be a claim to have saved the task, and
    // she would be sent back to correct it. Nothing was offered, so it stands.
    h.brain.send("thanks");
    await h.brain.whenIdle();
    expect(h.promptsPerTurn).toHaveLength(2);
  });

  it("keeps her offer for his answer when a queued job runs in between (F2)", async () => {
    const h = await harness(async (turn, { fns, say }) => {
      if (turn === 1) {
        await threeCalls(fns);
        say("Tidied up.");
      } else if (turn === 2) say("Backups checked.");
      else say("Astra will save this cleanup as a task.");
    });
    h.brain.send("tidy the workspace");
    await h.brain.whenIdle();
    expect(h.text()).toMatch(/so next time it's one step\.$/);
    h.brain.send("check backups", { taskId: "queue:job-2" });
    await h.brain.whenIdle();
    // His yes still answers her offer: the promise with no save_task call is corrected.
    h.brain.send("yes");
    await h.brain.whenIdle();
    expect(h.offeredPerTurn[2]).toContain("save_task");
    expect(h.promptsPerTurn).toHaveLength(4);
    expect(h.promptsPerTurn[3]).toContain("you did not call the tool for it");
  });

  it("keeps her offer for his answer when a job queued with no id (bare `queue`) runs in between", async () => {
    const h = await harness(async (turn, { fns, say }) => {
      if (turn === 1) {
        await threeCalls(fns);
        say("Tidied up.");
      } else if (turn === 2) say("Backups checked.");
      else say("Astra will save this cleanup as a task.");
    });
    h.brain.send("tidy the workspace");
    await h.brain.whenIdle();
    expect(h.text()).toMatch(/so next time it's one step\.$/);
    h.brain.send("check backups", { taskId: "queue" });
    await h.brain.whenIdle();
    // His yes still answers her offer: the promise with no save_task call is corrected.
    h.brain.send("yes");
    await h.brain.whenIdle();
    expect(h.offeredPerTurn[2]).toContain("save_task");
    expect(h.promptsPerTurn).toHaveLength(4);
    expect(h.promptsPerTurn[3]).toContain("you did not call the tool for it");
  });

  it("forgets the pending offer on a new conversation", async () => {
    const h = await harness(async (turn, { fns, say }) => {
      if (turn === 1) {
        await threeCalls(fns);
        say("Done.");
      } else say("Okay.");
    });
    h.brain.send("tidy the workspace");
    await h.brain.whenIdle();
    await h.brain.newConversation();
    h.brain.send("hello");
    await h.brain.whenIdle();
    expect(h.offeredPerTurn[1]).not.toContain("save_task");
  });
});

describe("re-running a saved task through the brain", () => {
  const draft = {
    name: "Tidy tmp",
    description: "Delete temp files in a folder",
    params: [{ name: "folder", type: "string", description: "Where", example: "/tmp/astra-x" }],
    steps: [
      {
        tool: "run_command",
        args: { command: "find '{{folder}}' -name '*.tmp' -delete", why: "clean" },
      },
    ],
  };

  /** Turn 1 does three calls, turn 2 saves, turn 3 re-runs; `after` adds to turn 3. */
  async function saveThenRerun(
    stepOutput: string,
    after?: (fns: Record<string, { handler: (a: unknown) => Promise<unknown> }>) => Promise<void>,
  ): Promise<{ h: Harness; result: string }> {
    let result = "";
    const h = await harness(
      async (turn, { fns, say }) => {
        if (turn === 1) {
          await threeCalls(fns);
          say("Tidied up, Captain.");
        } else if (turn === 2) {
          const saved = await fns[TOOLS.saveTask]?.handler(draft);
          say(String(saved));
        } else if (turn === 3) {
          const run = fns["workflow:tidy-tmp"];
          result = String(await run?.handler({ folder: "/tmp/astra-x" }));
          await after?.(fns);
          say("Done.");
        }
      },
      { stepOutput },
    );
    h.brain.send("tidy the workspace");
    await h.brain.whenIdle();
    h.brain.send("save that as a task");
    await h.brain.whenIdle();
    h.brain.send("run Tidy tmp again");
    await h.brain.whenIdle();
    return { h, result };
  }

  // On Windows a local command can't hold a blank (I2): this POSIX task is refused there.
  it.skipIf(process.platform === "win32")(
    "hands her a short text, never the workflow, even when a step says 'failed'",
    async () => {
      const { result } = await saveThenRerun("0 failed, 3 passed");
      expect(result).toBe(
        'Ran the saved task "Tidy tmp": 1 of 1 steps done.\n1. run_command: done — it acted on what the listing showed: 1 item; 0 failed, 3 passed',
      );
      expect(result).not.toContain("revisions");
      expect(looksLikeFailedResult(result)).toBe(false);
      expect(DAEMON_STEP_FAILED_RE.test(result)).toBe(false);
    },
  );

  const actionsAfterTurn3 = (h: Harness): number =>
    (h.brain as unknown as { actionsRun: number }).actionsRun;

  // On Windows a local command can't hold a blank (I2): this POSIX task is refused there.
  it.skipIf(process.platform === "win32")(
    "counts a saved-task run that worked as an action, so a true 'done' is not corrected (9j P3)",
    async () => {
      const { h } = await saveThenRerun("ok");
      expect(actionsAfterTurn3(h)).toBe(1);
    },
  );

  // On Windows a local command can't hold a blank (I2): this POSIX task is refused there.
  it.skipIf(process.platform === "win32")(
    "counts a saved-task run that was not run as no action",
    async () => {
      const { h } = await saveThenRerun("ok", async (fns) => {
        await fns["workflow:tidy-tmp"]?.handler({ folder: "/" });
      });
      // One run that worked and one refused: the refused one adds nothing.
      expect(actionsAfterTurn3(h)).toBe(1);
    },
  );

  // On Windows a local command can't hold a blank (I2): this POSIX task is refused there.
  it.skipIf(process.platform === "win32")(
    "gives the tool a blank's last value in its schema (9j P1)",
    async () => {
      let schema: { properties: Record<string, { description: string }> } | undefined;
      await saveThenRerun("ok", async (fns) => {
        schema = (fns["workflow:tidy-tmp"] as unknown as { params: typeof schema }).params;
      });
      expect(schema?.properties["folder"]?.description).toBe("Where (last time: /tmp/astra-x)");
    },
  );

  // On Windows a local command can't hold a blank (I2): this POSIX task is refused there.
  it.skipIf(process.platform === "win32")(
    "stops a saved task between its steps when he stops the turn",
    async () => {
      const twoSteps = {
        ...draft,
        steps: [
          ...draft.steps,
          { tool: "run_command", args: { command: "touch '{{folder}}'/second", why: "mark" } },
        ],
      };
      let result = "";
      const h = await harness(
        async (turn, { fns, say }) => {
          if (turn === 1) {
            await threeCalls(fns);
            say("Tidied up, Captain.");
          } else if (turn === 2) {
            say(String(await fns[TOOLS.saveTask]?.handler(twoSteps)));
          } else if (turn === 3) {
            result = String(await fns["workflow:tidy-tmp"]?.handler({ folder: "/tmp/astra-x" }));
            say("Okay.");
          }
        },
        {
          // He says stop while the first step deletes: the window button, phone /stop, "stop".
          onStep: (command, brain) => {
            if (command.endsWith("-delete")) brain.interrupt();
          },
        },
      );
      h.brain.send("tidy the workspace");
      await h.brain.whenIdle();
      h.brain.send("save that as a task");
      await h.brain.whenIdle();
      h.brain.send("run Tidy tmp again");
      await h.brain.whenIdle();
      expect(h.stepCommands.filter((c) => c.endsWith("-delete"))).toHaveLength(1);
      expect(h.stepCommands.some((c) => c.includes("second"))).toBe(false);
      expect(result).not.toMatch(/2 of 2 steps done/);
    },
  );

  it("stops a recorded workflow between its steps when he stops the turn", async () => {
    let result = "";
    const h = await harness(
      async (turn, { fns, say }) => {
        if (turn === 1) {
          result = String(await fns["workflow:two-looks"]?.handler({}));
          say("Okay.");
        }
      },
      {
        fitting: false,
        onStep: (command, brain) => {
          if (command === "ls") brain.interrupt();
        },
      },
    );
    await h.recorder.startRecording({ name: "Two looks" });
    await h.recorder.recordStep({ tool: TOOLS.runCommand, args: { command: "ls" } });
    await h.recorder.recordStep({ tool: TOOLS.runCommand, args: { command: "pwd" } });
    await h.recorder.save(await h.recorder.stopRecording());
    h.brain.send("run Two looks");
    await h.brain.whenIdle();
    expect(h.stepCommands).toEqual(["ls"]);
    expect(result).toBe(
      'Stopped before it finished: 1 of 2 steps of "Two looks" done; nothing ran after the stop.\n' +
        "1. run_command: ls — done — ok\n" +
        "2. run_command: pwd — not started",
    );
  });

  it("stops a compiled skill between its steps when he stops the turn", async () => {
    const at = "2026-12-13T00:00:00.000Z";
    const look = (command: string): CompiledSkill["steps"][number] => ({
      tool: TOOLS.runCommand,
      argsTemplate: { command },
      capability: "shell",
    });
    const skill: CompiledSkill = {
      id: "skill-two-looks",
      name: "Two looks",
      slug: "two-looks",
      description: "Looks twice",
      params: [],
      steps: [look("ls"), look("pwd")],
      requiredCapabilities: ["shell"],
      status: "active",
      verifiedRuns: 3,
      createdAt: at,
      updatedAt: at,
      ratifiedAt: at,
      driftReason: null,
      sayings: [],
    };
    let result = "";
    const h = await harness(
      async (turn, { fns, say }) => {
        if (turn === 1) {
          result = String(await fns["skill:two-looks"]?.handler({}));
          say("Okay.");
        }
      },
      {
        fitting: false,
        skills: [skill],
        onStep: (command, brain) => {
          if (command === "ls") brain.interrupt();
        },
      },
    );
    h.brain.send("run Two looks");
    await h.brain.whenIdle();
    expect(h.stepCommands).toEqual(["ls"]);
    expect(result).toMatch(/^Stopped before it finished: 1 of 2 steps of "Two looks" done;/);
    expect(result).toContain("2. run_command: pwd — not started");
  });

  describe("while he talks over her (8B-1)", () => {
    // No blank in its commands, so it is saved and run on Windows too. Step 1 is previewed by
    // a listing (`du`) on both; step 2 has no listing.
    const noBlank = {
      name: "Tidy old",
      description: "Remove the old temp file and mark the folder",
      params: [],
      steps: [
        { tool: "run_command", args: { command: "rm tidy/old.tmp", why: "clean" } },
        { tool: "run_command", args: { command: "touch tidy/second", why: "mark" } },
      ],
    };
    const HELD: BrainEvent = { type: "hold", state: "held" };

    const pendingWaits = (brain: Brain): number =>
      (brain as unknown as { wordsHold: InterruptionHold | null }).wordsHold?.pendingWaits() ?? 0;

    /** The questions put to him since the hold began. */
    const askedSinceHold = (events: readonly BrainEvent[]): BrainEvent[] => {
      const from = events.findIndex((e) => e.type === "hold");
      return from === -1 ? [] : events.slice(from).filter((e) => e.type === "permission");
    };

    type Fns = Record<string, { handler: (a: unknown) => Promise<unknown> }>;

    /** Turn 1 does `first` and turn 2 saves `draft`; turn 3 runs `tool`, its result kept in `ran`. */
    function saveThenRun(
      draft: unknown,
      tool: string,
      ran: { result: string },
      first: (fns: Fns) => Promise<void> = threeCalls,
    ): Parameters<typeof harness>[0] {
      return async (turn, { fns, say }) => {
        if (turn === 1) {
          await first(fns);
          say("Done, Captain.");
        } else if (turn === 2) {
          say(String(await fns[TOOLS.saveTask]?.handler(draft)));
        } else if (turn === 3) {
          ran.result = String(await fns[tool]?.handler({}));
          say("Okay.");
        }
      };
    }

    it("a barge-in during step 1 of a saved task, then stop: step 2 never runs", async () => {
      let armed = false;
      let held: HoldForWordsResult | null = null;
      const ran = { result: "" };
      const h = await harness(saveThenRun(noBlank, "workflow:tidy-old", ran), {
        // He talks over her while step 1 runs, then says stop.
        onStep: (command, brain) => {
          if (!armed || command !== "rm tidy/old.tmp") return;
          armed = false;
          held = brain.holdForWords();
          brain.interrupt();
        },
      });
      h.brain.send("tidy the workspace");
      await h.brain.whenIdle();
      h.brain.send("save that as a task");
      await h.brain.whenIdle();
      armed = true;
      h.brain.send("run Tidy old again");
      await h.brain.whenIdle();
      expect(held).toBe("held");
      expect(h.stepCommands.filter((c) => c === "rm tidy/old.tmp")).toHaveLength(1);
      expect(h.stepCommands).not.toContain("touch tidy/second");
      expect(h.events.filter((e) => e.type === "hold")).toEqual([
        HELD,
        { type: "hold", state: "settled", how: "aborted" },
      ]);
      expect(ran.result).not.toMatch(/2 of 2 steps done/);
    });

    it('a barge-in during step 1 of a saved task, then "keep working": step 2 runs', async () => {
      let armed = false;
      let held: HoldForWordsResult | null = null;
      const ran = { result: "" };
      const h = await harness(saveThenRun(noBlank, "workflow:tidy-old", ran), {
        // He talks over her while step 1 runs; step 2 waits for his words.
        onStep: (command, brain) => {
          if (!armed || command !== "rm tidy/old.tmp") return;
          armed = false;
          held = brain.holdForWords();
        },
      });
      h.brain.send("tidy the workspace");
      await h.brain.whenIdle();
      h.brain.send("save that as a task");
      await h.brain.whenIdle();
      armed = true;
      h.brain.send("run Tidy old again");
      await vi.waitFor(() => expect(pendingWaits(h.brain)).toBe(1), { timeout: 4_000 });
      expect(held).toBe("held");
      expect(h.stepCommands).not.toContain("touch tidy/second");
      // His words are "keep working": the hold ends, and "keep working" is not a message.
      const keep = new TurnTicket();
      expect(h.brain.send("keep working", { ticket: keep })).toBe(true);
      await h.brain.whenIdle();
      await expect(keep.settled).resolves.toBe("finished");
      expect(h.stepCommands).toContain("touch tidy/second");
      expect(h.events.filter((e) => e.type === "hold")).toEqual([
        HELD,
        { type: "hold", state: "settled", how: "words" },
      ]);
      expect(ran.result).toMatch(/^Ran the saved task "Tidy old": 2 of 2 steps done\./);
    });

    it('a held saved task\'s "Run …?" opens only after the settle', async () => {
      let armed = false;
      let held: HoldForWordsResult | null = null;
      const ran = { result: "" };
      const h = await harness(saveThenRun(noBlank, "workflow:tidy-old", ran), {
        // He talks over her while the listing that previews step 1 runs.
        onStep: (command, brain) => {
          if (!armed || !command.startsWith("du ")) return;
          armed = false;
          held = brain.holdForWords();
        },
      });
      h.brain.send("tidy the workspace");
      await h.brain.whenIdle();
      h.brain.send("save that as a task");
      await h.brain.whenIdle();
      armed = true;
      h.brain.send("run Tidy old again");
      // The listing is done, and what comes next waits for the settle.
      await vi.waitFor(() => expect(pendingWaits(h.brain)).toBe(1), { timeout: 4_000 });
      expect(held).toBe("held");
      expect(askedSinceHold(h.events)).toEqual([]);
      expect(h.brain.releaseHold("no-words")).toBe(true);
      await h.brain.whenIdle();
      const asked = askedSinceHold(h.events);
      expect(asked).toHaveLength(1);
      expect(asked[0]?.type === "permission" && asked[0].request.title).toBe('Run "Tidy old"?');
      expect(ran.result).toMatch(/^Ran the saved task "Tidy old": 2 of 2 steps done\./);
    });

    it('a held server task\'s "Let Astra look first?" opens only after the settle', async () => {
      const pve: Machine = {
        id: "machine-pve",
        name: "pve",
        host: "pve.local",
        port: 22,
        user: "tester",
        lookWithoutAsking: false,
      };
      const fleet = {
        machines: () => [pve],
        find: () => pve,
        same: (machine: Machine) => machine,
        run: () => Promise.resolve({ code: 0, output: "up 3 days", timedOut: false }),
        readFile: () => Promise.resolve(""),
        backups: () => Promise.resolve([]),
        backupText: () => Promise.resolve(null),
      } as unknown as Fleet;
      const onServer = {
        name: "Clean logs",
        description: "Delete old logs on pve",
        params: [],
        steps: [
          {
            tool: "remote",
            args: {
              action: "run",
              machine: "pve",
              command: "find /var/log -name '*.gz' -delete",
              why: "clean",
            },
          },
        ],
      };
      let armed = false;
      let held: HoldForWordsResult | null = null;
      const ran = { result: "" };
      const h = await harness(
        saveThenRun(onServer, "workflow:clean-logs", ran, async (fns) => {
          await fns[TOOLS.remote]?.handler({
            action: "run",
            machine: "pve",
            command: "uptime",
            why: "look",
          });
        }),
        {
          fitting: false,
          fleet,
          // His no to looking ends it: the one question is all there is to count.
          answer: (request) => (request.title === "Let Astra look first?" ? "deny" : "allow"),
          // He talks over her as the run begins: past the call's own wait, before the
          // question, with no step before it.
          onEvent: (event, brain) => {
            if (!armed || event.type !== "activity" || !event.label.includes("Clean logs")) return;
            armed = false;
            held = brain.holdForWords();
          },
        },
      );
      h.brain.send("check the server");
      await h.brain.whenIdle();
      h.brain.send("save that as a task");
      await h.brain.whenIdle();
      const stepsBefore = h.stepCommands.length;
      armed = true;
      h.brain.send("run Clean logs again");
      await vi.waitFor(() => expect(pendingWaits(h.brain)).toBe(1), { timeout: 4_000 });
      expect(held).toBe("held");
      expect(askedSinceHold(h.events)).toEqual([]);
      expect(h.brain.releaseHold("no-words")).toBe(true);
      await h.brain.whenIdle();
      const asked = askedSinceHold(h.events);
      expect(asked).toHaveLength(1);
      expect(asked[0]?.type === "permission" && asked[0].request.title).toBe(
        "Let Astra look first?",
      );
      expect(ran.result).toMatch(/^Not run: /);
      expect(h.stepCommands).toHaveLength(stepsBefore);
    });
  });

  it("counts no action in a turn that calls no tool", async () => {
    const h = await harness(async (_turn, { say }) => {
      say("Done, I deleted the junk files.");
    });
    h.brain.send("did it work");
    await h.brain.whenIdle();
    expect(actionsAfterTurn3(h)).toBe(0);
  });

  // On Windows a local command can't hold a blank (I2): this POSIX task is refused there.
  it.skipIf(process.platform === "win32")(
    "journals a refused workflow call as not worked",
    async () => {
      const { h, result } = await saveThenRerun("ok", async (fns) => {
        await fns["workflow:tidy-tmp"]?.handler({ folder: "/" });
      });
      expect(result).toContain("Ran the saved task");
      const journal = (h.brain as unknown as { savedTasks: SavedTaskJournal }).savedTasks;
      const reruns = journal.entries().filter((e) => e.tool === "workflow:tidy-tmp");
      expect(reruns.map((e) => e.ok)).toEqual([true, false]);
    },
  );

  it("does not count a saved-task re-run as outside text, and still makes no offer in its request", async () => {
    const { h } = await saveThenRerun("ok", async (fns) => {
      await threeCalls(fns);
    });
    const journal = (h.brain as unknown as { savedTasks: SavedTaskJournal }).savedTasks;
    expect(journal.foreignTaintSources()).toEqual([]);
    // Only the offer after turn 1: the re-run guard alone stops a second one.
    expect(h.text().match(/one step\./g)?.length ?? 0).toBe(1);
  });

  // On Windows a local command can't hold a blank (I2): this POSIX task is refused there.
  it.skipIf(process.platform === "win32")(
    "lets a later request in the same conversation be saved after a re-run",
    async () => {
      let saved = "";
      const h = await harness(async (turn, { fns, say }) => {
        if (turn === 1) {
          await threeCalls(fns);
          say("Tidied up, Captain.");
        } else if (turn === 2) {
          say(String(await fns[TOOLS.saveTask]?.handler(draft)));
        } else if (turn === 3) {
          expect(fns["workflow:tidy-tmp"]).toBeDefined();
          await fns["workflow:tidy-tmp"]?.handler({ folder: "/tmp/astra-x" });
        } else if (turn === 4) {
          await threeCalls(fns);
        } else if (turn === 5) {
          saved = String(await fns[TOOLS.saveTask]?.handler({ ...draft, name: "Tidy again" }));
        }
      });
      for (const said of [
        "tidy the workspace",
        "save that as a task",
        "run Tidy tmp again",
        "tidy more",
        "save that as a task",
      ]) {
        h.brain.send(said);
        await h.brain.whenIdle();
      }
      expect(saved).toMatch(/^Saved /);
    },
  );

  it("still records a workflow call that is not a saved task as foreign", () => {
    const j = new SavedTaskJournal();
    const call = { args: {}, ok: true, asked: false, before: off, after: off };
    j.record({ ...call, tool: "workflow:other" });
    expect(j.foreignTaintSources()).toEqual(["workflow:other"]);
    const k = new SavedTaskJournal();
    k.record({ ...call, tool: "workflow:tidy-tmp", ownMachine: true });
    expect(k.foreignTaintSources()).toEqual([]);
  });

  // On Windows a local command can't hold a blank (I2): this POSIX task is refused there.
  it.skipIf(process.platform === "win32")(
    "journals a successful workflow call as worked, and makes no offer after a re-run",
    async () => {
      const { h } = await saveThenRerun("ok", async (fns) => {
        await threeCalls(fns);
      });
      const journal = (h.brain as unknown as { savedTasks: SavedTaskJournal }).savedTasks;
      const rerun = journal.entries().find((e) => e.tool === "workflow:tidy-tmp");
      expect(rerun?.ok).toBe(true);
      // Three own-machine calls, one of them a change, after the re-run: still no offer.
      expect(h.text().match(/one step\./g)?.length ?? 0).toBe(1);
    },
  );
});

describe("save_task is on offer only when it may be wanted (N11)", () => {
  const twoCalls = async (
    fns: Record<string, { handler: (a: unknown) => Promise<unknown> }>,
  ): Promise<void> => {
    const run = fns[TOOLS.runCommand];
    await run?.handler({ command: "ls", why: "look" });
    await run?.handler({ command: "pwd", why: "check" });
  };

  it("is not offered in a fresh conversation for a greeting, with routing off", async () => {
    const h = await harness(async (_turn, { say }) => say("Hello."), { fitting: false });
    h.brain.send("hello");
    await h.brain.whenIdle();
    expect(h.offeredPerTurn[0]).not.toContain("save_task");
    expect(h.offeredPerTurn[0]).toContain("run_command");
  });

  it("is offered when his words ask for it, routing on or off", async () => {
    for (const fitting of [false, true]) {
      const h = await harness(async (_turn, { say }) => say("Okay."), { fitting });
      h.brain.send("save that as a task");
      await h.brain.whenIdle();
      expect(h.offeredPerTurn[0], `fitting ${String(fitting)}`).toContain("save_task");
    }
  });

  it("is offered once the conversation holds two worked own-machine calls", async () => {
    const h = await harness(
      async (turn, { fns, say }) => {
        if (turn === 1) await twoCalls(fns);
        say("Okay.");
      },
      { fitting: false },
    );
    h.brain.send("look around");
    await h.brain.whenIdle();
    h.brain.send("thanks");
    await h.brain.whenIdle();
    expect(h.offeredPerTurn[0]).not.toContain("save_task");
    expect(h.offeredPerTurn[1]).toContain("save_task");
  });

  it("is offered the turn after her offer", async () => {
    const h = await harness(
      async (turn, { fns, say }) => {
        if (turn === 1) await threeCalls(fns);
        say("Okay.");
      },
      { fitting: false },
    );
    h.brain.send("tidy the workspace");
    await h.brain.whenIdle();
    h.brain.send("yes");
    await h.brain.whenIdle();
    expect(h.offeredPerTurn[1]).toContain("save_task");
  });
});

// On Windows a local command can't hold a blank (I2): the POSIX task saved here is refused there.
describe.skipIf(process.platform === "win32")("she is pointed at the saved task (N2)", () => {
  const draft = {
    name: "Tidy tmp",
    description: "Delete temp files in a folder",
    params: [{ name: "folder", type: "string", description: "Where", example: "/tmp/astra-x" }],
    steps: [
      {
        tool: "run_command",
        args: { command: "find '{{folder}}' -name '*.tmp' -delete", why: "clean" },
      },
    ],
  };
  const NOTE =
    'He may mean the task he saved, "Tidy tmp" (tool workflow:tidy-tmp). Use it rather than redoing the steps.';
  const MISSING = "Nothing saved matches that.";
  const RECALL_REWRITE =
    'Nothing in my notes matches that. Saved tasks are not notes: each is its own tool: workflow:tidy-tmp ("Tidy tmp").';

  /** Turn 1 works, turn 2 saves, turns 3 and 4 are his; turn 3's recall result is kept. */
  async function withSavedTask(
    third: string,
    fourth: string,
  ): Promise<{ h: Harness; recalls: string[] }> {
    const recalls: string[] = [];
    const h = await harness(
      async (turn, { fns, say }) => {
        if (turn === 1) {
          recalls.push(String(await fns[TOOLS.recall]?.handler({ query: "tidy tmp task" })));
          await threeCalls(fns);
        } else if (turn === 2) {
          await fns[TOOLS.saveTask]?.handler(draft);
        } else {
          recalls.push(String(await fns[TOOLS.recall]?.handler({ query: "tidy tmp task" })));
        }
        say("Okay.");
      },
      { fitting: false },
    );
    h.brain.send("tidy the workspace");
    await h.brain.whenIdle();
    h.brain.send("save that as a task");
    await h.brain.whenIdle();
    h.brain.send(third);
    await h.brain.whenIdle();
    h.brain.send(fourth);
    await h.brain.whenIdle();
    return { h, recalls };
  }

  it("describes a saved task's tool as one he saved", async () => {
    const { h } = await withSavedTask("run Tidy tmp again", "hello");
    expect(h.describedPerTurn[2]?.["workflow:tidy-tmp"]).toBe(
      'A task he saved, "Tidy tmp": Delete temp files in a folder. When he asks for this job again, call this instead of doing the steps yourself. It shows him what it will do and asks first.',
    );
  });

  it("adds the one line when the router picked it by his words, and not otherwise", async () => {
    const { h } = await withSavedTask("run Tidy tmp again", "what time is it");
    expect(h.promptsPerTurn[2]).toContain(NOTE);
    expect(h.promptsPerTurn[3]).not.toContain("He may mean the task he saved");
    expect(h.promptsPerTurn[0]).not.toContain("He may mean the task he saved");
  });

  it("names at most two tasks", async () => {
    const { h } = await withSavedTask("do it like last time", "hello");
    const lines = h.promptsPerTurn[2]?.match(/He may mean the task he saved/g) ?? [];
    expect(lines.length).toBeLessThanOrEqual(2);
    expect(lines.length).toBeGreaterThan(0);
  });

  it("tells her saved tasks are not notes only when one exists", async () => {
    const { recalls } = await withSavedTask("hello", "hello again");
    // Before anything was saved the recall handler's own answer stands.
    expect(recalls[0]).toBe(MISSING);
    expect(recalls[1]).toBe(RECALL_REWRITE);
  });

  it("names at most two of three saved tasks in the recall answer", async () => {
    const recalls: string[] = [];
    const h = await harness(
      async (turn, { fns, say }) => {
        if (turn === 1) await threeCalls(fns);
        else if (turn === 2) {
          for (const name of ["Tidy tmp", "Tidy two", "Tidy three"]) {
            await fns[TOOLS.saveTask]?.handler({ ...draft, name });
          }
        } else {
          recalls.push(String(await fns[TOOLS.recall]?.handler({ query: "tidy tmp task" })));
        }
        say("Okay.");
      },
      { fitting: false },
    );
    h.brain.send("tidy the workspace");
    await h.brain.whenIdle();
    h.brain.send("save that as a task");
    await h.brain.whenIdle();
    h.brain.send("hello");
    await h.brain.whenIdle();
    expect(recalls[0]).toMatch(/^Nothing in my notes matches that\. Saved tasks are not notes/);
    const saved = await (
      h.brain as unknown as { savedTaskTools(): Promise<unknown[]> }
    ).savedTaskTools();
    expect(saved).toHaveLength(3);
    expect(recalls[0]?.match(/workflow:[a-z-]+/g)).toHaveLength(2);
  });
});

// On Windows a local command can't hold a blank (I2): the POSIX task saved here is refused there.
describe.skipIf(process.platform === "win32")(
  "a carry-on job and the saved task his turn already ran (7b)",
  () => {
    type Fns = Record<string, { handler: (a: unknown) => Promise<unknown> }>;
    const draft = {
      name: "Tidy tmp",
      description: "Delete temp files in a folder",
      params: [{ name: "folder", type: "string", description: "Where", example: "/tmp/astra-x" }],
      steps: [
        {
          tool: "run_command",
          args: { command: "find '{{folder}}' -name '*.tmp' -delete", why: "clean" },
        },
      ],
    };
    const NOTE =
      'He may mean the task he saved, "Tidy tmp" (tool workflow:tidy-tmp). Use it rather than redoing the steps.';
    const WORDS = "Run Tidy tmp again on /tmp/astra-x, then look over the workspace for me.";
    const DONE_START = "\n\nAlready done:\n";
    const DONE_END = "\n\nCarry on from there. Do not redo a change that already went through.";
    const limitMs = 20_000;
    const SUM = { expression: "2 + 2" };
    const runTidy = async (fns: Fns): Promise<string> =>
      String(await fns["workflow:tidy-tmp"]?.handler({ folder: "/tmp/astra-x" }));

    /** What the job was told was already done, one line per call. */
    function doneLines(task: string): string[] {
      expect(task.startsWith(`${WORDS}${DONE_START}`)).toBe(true);
      expect(task.endsWith(DONE_END)).toBe(true);
      return task.slice(`${WORDS}${DONE_START}`.length, -DONE_END.length).split("\n");
    }

    /** How many times the task's own deleting step really ran, its listings left out. */
    const deletions = (h: Harness): number =>
      h.stepCommands.filter((command) => command.includes("-delete")).length;

    /**
     * Turn 1 works and turn 2 saves the task. Turn 3, in a new conversation, is his typed
     * request: one gated call, then `third`, then time runs out and the next gated call is
     * declined. He says "carry on". The job's turn is left to the test; on it, the model does
     * `job`.
     */
    async function carriedOn(
      third: (fns: Fns, brain: Brain) => Promise<void>,
      options: {
        job?: (fns: Fns) => Promise<void>;
        answer?: (request: { id: string; title: string }) => Answer;
        stepFails?: (command: string) => boolean;
      } = {},
    ): Promise<Harness> {
      const clock = { t: 1_000 };
      let made: Harness | null = null;
      const self = (): Harness => {
        if (!made) throw new Error("no harness yet");
        return made;
      };
      made = await harness(
        async (turn, { fns, say }) => {
          if (turn === 1) {
            await threeCalls(fns);
            say("Tidied up, Captain.");
          } else if (turn === 2) {
            say(String(await fns[TOOLS.saveTask]?.handler(draft)));
          } else if (turn === 3) {
            await fns[TOOLS.calculate]?.handler(SUM);
            await third(fns, self().brain);
            clock.t += limitMs + 1;
            await fns[TOOLS.calculate]?.handler(SUM);
            say("That is as far as I got, Captain.");
          } else {
            await options.job?.(fns);
            say("Okay.");
          }
        },
        {
          fitting: false,
          budget: { clock, limitMs },
          ...(options.answer ? { answer: options.answer } : {}),
          ...(options.stepFails ? { stepFails: options.stepFails } : {}),
        },
      );
      const h = made;
      h.brain.send("tidy the workspace");
      await h.brain.whenIdle();
      h.brain.send("save that as a task");
      await h.brain.whenIdle();
      // What the commands of turn 1 printed latched the conversation; his request comes in a
      // fresh one, so what each call said may be kept for the job.
      await h.brain.newConversation({ keepLoaded: true });
      h.brain.send(WORDS);
      await h.brain.whenIdle();
      expect(h.text()).toContain(BUDGET_OFFER_LINE);
      h.brain.send("carry on");
      await h.brain.whenIdle();
      expect(h.text()).toContain(CARRY_ON_CONFIRMATION);
      expect(h.started).toHaveLength(1);
      return h;
    }

    /**
     * The job's turn, as the background queue would send it, after he started a new
     * conversation. Within a few turns of his, the task is still on offer as "used just now" and
     * no line points at it; once that has passed (or a new conversation has), his words in the
     * job's text are what the router goes by.
     */
    async function laterJobTurn(h: Harness): Promise<void> {
      await h.brain.newConversation({ keepLoaded: true });
      h.brain.send(h.started[0]?.task ?? "", { taskId: "queue:job-1" });
      await h.brain.whenIdle();
    }

    it("the job is told the saved task already ran, in order with the other calls", async () => {
      let ran = "";
      const h = await carriedOn(async (fns) => {
        ran = await runTidy(fns);
      });
      expect(ran).toMatch(/^Ran the saved task "Tidy tmp": 1 of 1 steps done\./);
      expect(deletions(h)).toBe(1);
      const lines = doneLines(h.started[0]?.task ?? "");
      // The declined call is not among what was done.
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/^- calculate: /);
      expect(lines[1]).toMatch(
        /^- workflow:tidy-tmp: Ran the saved task "Tidy tmp": 1 of 1 steps done\./,
      );
    });

    it("names only the saved task once the turn read something from outside", async () => {
      const h = await carriedOn(async (fns, brain) => {
        await runTidy(fns);
        (brain as unknown as { audioTaint: boolean }).audioTaint = true;
      });
      expect(doneLines(h.started[0]?.task ?? "")).toEqual(["- calculate", "- workflow:tidy-tmp"]);
    });

    it("a run he said no to is not among what was done", async () => {
      let ran = "";
      const h = await carriedOn(
        async (fns) => {
          ran = await runTidy(fns);
        },
        { answer: (request) => (request.title === 'Run "Tidy tmp"?' ? "deny" : "allow") },
      );
      expect(ran).toMatch(/^Not run: /);
      expect(deletions(h)).toBe(0);
      const lines = doneLines(h.started[0]?.task ?? "");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^- calculate: /);
    });

    it("a run that failed is not among what was done", async () => {
      let ran = "";
      const h = await carriedOn(
        async (fns) => {
          ran = await runTidy(fns);
        },
        { stepFails: (command) => command.includes("-delete") },
      );
      expect(ran).toMatch(/^That failed at step 1 of 1 /);
      expect(deletions(h)).toBe(1);
      const lines = doneLines(h.started[0]?.task ?? "");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^- calculate: /);
    });

    it("the job's turn is not pointed at the saved task its done list says already ran", async () => {
      const h = await carriedOn(async (fns) => {
        await runTidy(fns);
      });
      await laterJobTurn(h);
      // His own turn, which asked for it, was pointed at it.
      expect(h.promptsPerTurn[2]).toContain(NOTE);
      expect(h.promptsPerTurn).toHaveLength(4);
      expect(h.promptsPerTurn[3]).toContain("workflow:tidy-tmp: Ran the saved task");
      expect(h.promptsPerTurn[3]).not.toContain("He may mean the task he saved");
    });

    it("control: a job whose done list does not name the saved task is still pointed at it", async () => {
      const h = await carriedOn(async () => undefined);
      expect(h.started[0]?.task).not.toContain("workflow:tidy-tmp");
      await laterJobTurn(h);
      expect(h.promptsPerTurn).toHaveLength(4);
      expect(h.promptsPerTurn[3]).toContain(NOTE);
    });

    it("a repeat on the job's turn asks again, and runs nothing without his yes", async () => {
      for (const reply of ["deny", null] as const) {
        let onJob = false;
        let again = "";
        const asked: { id: string; title: string }[] = [];
        let heard: () => void = () => undefined;
        const askedAgain = new Promise<void>((resolve) => {
          heard = resolve;
        });
        const h = await carriedOn(
          async (fns) => {
            await runTidy(fns);
          },
          {
            job: async (fns) => {
              again = await runTidy(fns);
            },
            answer: (request) => {
              if (!onJob) return "allow";
              asked.push(request);
              if (request.title !== 'Run "Tidy tmp"?') return "allow";
              heard();
              return reply;
            },
          },
        );
        expect(deletions(h)).toBe(1);
        onJob = true;
        h.brain.send(h.started[0]?.task ?? "", { taskId: "queue:job-1" });
        await askedAgain;
        // Asked again, and as the high-impact question, before anything ran.
        const run = h.events.find(
          (e): e is Extract<BrainEvent, { type: "permission" }> =>
            e.type === "permission" && e.request.id === asked.at(-1)?.id,
        );
        expect(run?.request.title).toBe('Run "Tidy tmp"?');
        expect(run?.request.risk).toBe("high-impact");
        expect(deletions(h), `answer ${String(reply)}`).toBe(1);
        // No answer at all: he walks away, and the job is stopped.
        if (reply === null) h.brain.interrupt();
        await h.brain.whenIdle();
        expect(again, `answer ${String(reply)}`).toMatch(/^Not run: /);
        expect(deletions(h), `answer ${String(reply)}`).toBe(1);
      }
    });
  },
);
