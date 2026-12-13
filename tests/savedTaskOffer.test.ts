/**
 * Offering to save: after a multi-step task that changed something, she ends her reply
 * once, in his language, with an offer to save it, and `save_task` is on offer for his
 * next message so his "yes" can be acted on.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import { Brain } from "../src/core/brain.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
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
import { claimsAnAction } from "../src/core/claims.ts";
import { looksLikeFailedResult } from "../src/core/agentTools.ts";
import { DAEMON_STEP_FAILED_RE } from "../src/core/workflowRunner.ts";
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
  historyAtPrompt: unknown[][];
  history: () => ChatHistoryItem[];
  text: () => string;
  config: ConfigStore;
}

async function harness(
  script: (
    turn: number,
    opts: {
      fns: Record<string, { handler: (a: unknown) => Promise<unknown> }>;
      say: (s: string) => void;
    },
  ) => Promise<void>,
  options: { latchAfterCalls?: (b: Brain) => void; stepOutput?: string } = {},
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
  await config.update({ fittingTools: true });
  const memory = new MemoryStore(join(dataDir, "memories.json"));
  await memory.load();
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
    stepExecutor: async () => ({ ok: true, output: options.stepOutput ?? "ok" }),
  });
  const events: BrainEvent[] = [];
  const offeredPerTurn: string[][] = [];
  const historyAtPrompt: unknown[][] = [];
  let history: ChatHistoryItem[] = [];
  let turn = 0;
  const session = {
    prompt: async (
      _t: string,
      opts: {
        functions: Record<string, { handler: (a: unknown) => Promise<unknown> }>;
        onTextChunk?: (c: string) => void;
      },
    ) => {
      turn += 1;
      offeredPerTurn.push(Object.keys(opts.functions));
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
    emit: (e) => {
      events.push(e);
      if (e.type === "permission") brainRef?.answerPermission(e.request.id, "allow");
    },
  });
  brainRef = brain;
  cleanups.unshift(() => brain.dispose());
  return {
    brain,
    events,
    offeredPerTurn,
    historyAtPrompt,
    history: () => history,
    config,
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
    expect(h.offeredPerTurn[2]).not.toContain("save_task");
    // And exactly once: the later replies carry no offer.
    expect(h.text().match(/one step\./g)).toHaveLength(1);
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

  it("hands her a short text, never the workflow, even when a step says 'failed'", async () => {
    const { result } = await saveThenRerun("0 failed, 3 passed");
    expect(result).toBe(
      'Ran the saved task "Tidy tmp": 1 of 1 steps done.\n1. run_command: done — 0 failed, 3 passed',
    );
    expect(result).not.toContain("revisions");
    expect(looksLikeFailedResult(result)).toBe(false);
    expect(DAEMON_STEP_FAILED_RE.test(result)).toBe(false);
  });

  it("journals a refused workflow call as not worked", async () => {
    const { h, result } = await saveThenRerun("ok", async (fns) => {
      await fns["workflow:tidy-tmp"]?.handler({ folder: "/" });
    });
    expect(result).toContain("Ran the saved task");
    const journal = (h.brain as unknown as { savedTasks: SavedTaskJournal }).savedTasks;
    const reruns = journal.entries().filter((e) => e.tool === "workflow:tidy-tmp");
    expect(reruns.map((e) => e.ok)).toEqual([true, false]);
  });

  it("does not count a saved-task re-run as outside text, and still makes no offer in its request", async () => {
    const { h } = await saveThenRerun("ok", async (fns) => {
      await threeCalls(fns);
    });
    const journal = (h.brain as unknown as { savedTasks: SavedTaskJournal }).savedTasks;
    expect(journal.foreignTaintSources()).toEqual([]);
    // Only the offer after turn 1: the re-run guard alone stops a second one.
    expect(h.text().match(/one step\./g)?.length ?? 0).toBe(1);
  });

  it("lets a later request in the same conversation be saved after a re-run", async () => {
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
  });

  it("still records a workflow call that is not a saved task as foreign", () => {
    const j = new SavedTaskJournal();
    const call = { args: {}, ok: true, asked: false, before: off, after: off };
    j.record({ ...call, tool: "workflow:other" });
    expect(j.foreignTaintSources()).toEqual(["workflow:other"]);
    const k = new SavedTaskJournal();
    k.record({ ...call, tool: "workflow:tidy-tmp", ownMachine: true });
    expect(k.foreignTaintSources()).toEqual([]);
  });

  it("journals a successful workflow call as worked, and makes no offer after a re-run", async () => {
    const { h } = await saveThenRerun("ok", async (fns) => {
      await threeCalls(fns);
    });
    const journal = (h.brain as unknown as { savedTasks: SavedTaskJournal }).savedTasks;
    const rerun = journal.entries().find((e) => e.tool === "workflow:tidy-tmp");
    expect(rerun?.ok).toBe(true);
    // Three own-machine calls, one of them a change, after the re-run: still no offer.
    expect(h.text().match(/one step\./g)?.length ?? 0).toBe(1);
  });
});
