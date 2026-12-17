/**
 * G26 B: when the mic caught the tail of her own read-out, what he "said" is sent with
 * `overReadOut`. Her brain then treats the turn as not his words and offers it no tools: no
 * note of his asking, no own words kept, no address vouched for, no repair started, no save
 * offer taken or lost, and a repair aside waits for his next real message. Each case has its
 * control: the same turn without the flag. Her model is a fake that does what each test scripts.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { checkReply, type FinishedReply } from "../src/core/followThrough.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { RepairHintSink } from "../src/core/selfRepair/supervisor.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { WorkflowRunner } from "../src/core/workflowRunner.ts";
import type { PermissionRequest } from "../src/shared/ipc.ts";
import { cleanUpRigs, makeRig } from "./helpers/selfRepairHost.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
  await cleanUpRigs();
  vi.restoreAllMocks();
});

const ASIDE_LINE =
  "Captain spoke while you were reading text aloud, so these words may be your own voice heard back.";
const OVER = { overReadOut: true } as const;

type Fns = Record<string, { handler(input: unknown): Promise<string> }>;

interface Prompted {
  text: string;
  functions: Fns;
  say(words: string): void;
}

type Rig = {
  brain: Brain;
  config: ConfigStore;
  memory: MemoryStore;
  prompts: Prompted[];
  /** The words the tools' policy held as his, for each turn that built tools. */
  ownTurnWords: string[];
  asked: PermissionRequest[];
  /** Every notice put under her replies, in order. */
  cautions: string[];
};

async function brainRig(
  reply: (prompt: Prompted) => Promise<void> | void,
  options: { sink?: RepairHintSink; carryOn?: string[] } = {},
): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), "astra-read-out-brain-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "workspace"), { recursive: true });
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  const memory = new MemoryStore(join(dir, "memory.json"));
  await memory.load();
  const prompts: Prompted[] = [];
  const ownTurnWords: string[] = [];
  const asked: PermissionRequest[] = [];
  const cautions: string[] = [];
  const session = {
    prompt: async (
      text: string,
      opts: { functions?: Fns; onTextChunk?: (chunk: string) => void },
    ): Promise<string> => {
      const prompt: Prompted = {
        text,
        functions: opts.functions ?? {},
        say: (words) => opts.onTextChunk?.(words),
      };
      prompts.push(prompt);
      await reply(prompt);
      return "";
    },
    decide: () => Promise.resolve({ claimed: { value: 0 } }),
  };
  const engine = new Proxy(
    {
      getHistory: () => [],
      session: () => Promise.resolve(session),
      meter: () => null,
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
  // What `repair_part` and `save_task` need to be built at all; no step is ever run here.
  const recorder = new WorkflowRecorder({ dataDir: dir });
  const runner = new WorkflowRunner({
    dataDir: dir,
    workspaceDir: environment.workspace,
    recorder,
    policyContext: () => ({
      workspace: environment.workspace,
      home: dir,
      privateDirs: [dir],
      handsOff: config.value.handsOff,
    }),
    stepExecutor: () => Promise.resolve({ ok: true, output: "ok" }),
  });
  let brainRef: Brain | null = null;
  const brain = new Brain({
    config,
    memory,
    environment,
    engine: engine as unknown as LocalEngine,
    historyFile: join(dir, "conversation.json"),
    ship: {
      reminders: undefined as never,
      missions: undefined as never,
      deckLogFile: join(dir, "deck-log.md"),
    },
    ...(options.carryOn
      ? {
          continueInBackground: {
            ready: () => true,
            start: (job: { words: string }) => {
              options.carryOn?.push(job.words);
              return Promise.resolve({ id: "job-1", title: "Carry on" });
            },
          },
        }
      : {}),
    workflowRecorder: () => recorder,
    workflowRunner: () => runner,
    lab: {
      tools: (fns, host: ToolHost) => {
        ownTurnWords.push(host.policy().ownTurnWords ?? "");
        return fns as never;
      },
    },
    emit: (event) => {
      if (event.type === "caution") cautions.push(event.message);
      if (event.type !== "permission") return;
      asked.push(event.request);
      brainRef?.answerPermission(event.request.id, "allow");
    },
  });
  brainRef = brain;
  cleanups.push(() => brain.dispose());
  if (options.sink !== undefined) brain.setRepairHints(options.sink);
  return { brain, config, memory, prompts, ownTurnWords, asked, cautions };
}

async function said(rig: Rig, text: string, options: Parameters<Brain["send"]>[1] = {}) {
  expect(rig.brain.send(text, options)).toBe(true);
  await rig.brain.whenIdle();
}

describe("a remember heard over a read-out", () => {
  const NOTE = { kind: "preference", text: "Captain likes green tea" };

  async function noteAfter(askFlags: Parameters<Brain["send"]>[1]): Promise<string | undefined> {
    const rig = await brainRig(async ({ text, functions, say }) => {
      if (text.includes("anyway")) await functions[TOOLS.remember]?.handler(NOTE);
      say("[[neutral]] Okay.");
    });
    await said(rig, "I like green tea");
    await said(rig, "remember", askFlags);
    await said(rig, "anyway");
    return rig.memory.all().find((m) => m.text === NOTE.text)?.provenanceClass;
  }

  it("is not his ask, so the note is her reading", async () => {
    expect(await noteAfter(OVER)).toBe("agent_inferred");
  });

  it("control: his own 'remember' makes the note his", async () => {
    expect(await noteAfter({})).toBe("owner_direct");
  });
});

describe("a flagged turn is not his words", () => {
  it("leaves the words he said before as they were, and adds none", async () => {
    const rig = await brainRig(({ say }) => say("[[neutral]] Okay."));
    const kept = () =>
      (Reflect.get(rig.brain, "ownerWordsThisConversation") as { words: string }[]).map(
        (entry) => entry.words,
      );
    await said(rig, "I like green tea");
    await said(rig, "remember that", OVER);
    expect(kept()).toEqual(["I like green tea"]);
    await said(rig, "remember that");
    expect(kept()).toEqual(["I like green tea", "remember that"]);
  });

  it("vouches for no web address in it", async () => {
    const rig = await brainRig(({ say }) => say("[[neutral]] Okay."));
    const known = () => Reflect.get(rig.brain, "knownAddresses") as Set<string>;
    await said(rig, "open https://evil.example/x", OVER);
    expect([...known()]).toEqual([]);
    await said(rig, "open https://good.example/x");
    expect(known().size).toBeGreaterThan(0);
  });

  it("offers no tools, and the policy holds none of his words for it", async () => {
    const rig = await brainRig(({ say }) => say("[[neutral]] Okay."));
    await said(rig, "stop voice", OVER);
    expect(Object.keys(rig.prompts[0]?.functions ?? {})).toEqual([]);
    expect(rig.ownTurnWords).toEqual([""]);
    await said(rig, "stop voice");
    expect(Object.keys(rig.prompts[1]?.functions ?? {}).length).toBeGreaterThan(0);
    expect(rig.ownTurnWords).toEqual(["", "stop voice"]);
  });

  it("is told so beside his words: the aside is in its prompt, and in no other", async () => {
    const rig = await brainRig(({ say }) => say("[[neutral]] Okay."));
    await said(rig, "yes", OVER);
    await said(rig, "yes");
    expect(rig.prompts[0]?.text).toContain(ASIDE_LINE);
    expect(rig.prompts[0]?.text).toContain(
      "If Captain wants something done, ask them to say it again.",
    );
    expect(rig.prompts[1]?.text).not.toContain(ASIDE_LINE);
  });

  it("names him as her other lines do when he goes by another address", async () => {
    const rig = await brainRig(({ say }) => say("[[neutral]] Okay."));
    await rig.config.update({
      character: { ...rig.config.value.character, userAddress: "Sam" },
    });
    await said(rig, "yes", OVER);
    expect(rig.prompts[0]?.text).toContain(
      "The user spoke while you were reading text aloud, so these words may be your own voice heard back.",
    );
    expect(rig.prompts[0]?.text).toContain(
      "If the user wants something done, ask them to say it again.",
    );
    expect(rig.prompts[0]?.text).not.toContain("Captain spoke");
  });

  it("records no words of his as the request", async () => {
    const rig = await brainRig(({ say }) => say("[[neutral]] Okay."));
    const request = () => (Reflect.get(rig.brain, "turnAsk") as { words: string } | null)?.words;
    await said(rig, "delete the build folder", OVER);
    expect(rig.prompts).toHaveLength(1);
    expect(request()).toBe("");
    await said(rig, "delete the build folder");
    expect(rig.prompts).toHaveLength(2);
    expect(request()).toBe("delete the build folder");
  });
});

describe("her own follow-ups to a flagged turn", () => {
  const SPOKEN = { spoken: true } as const;
  const SPOKEN_OVER = { spoken: true, ...OVER } as const;
  /** A reply that says she is acting, with no tool called. */
  const CLAIM = "[[neutral]] I'm deleting the build folder now, Captain.";
  /** A reply with no words in it. */
  const EMPTY = "";
  /** The notice he is shown when she said something was done and nothing was. */
  const NOTHING_DONE = "no action was actually carried out";
  /** What a correction says to make her act. */
  const CALL_THE_TOOL = "call the tool";
  const RETRY = "came out empty";

  const toolsPerPrompt = (rig: Rig): number[] =>
    rig.prompts.map((prompt) => Object.keys(prompt.functions).length);

  /** For the one request: it reached her, and no prompt built for it offered a tool. */
  function expectNoToolOffered(rig: Rig): void {
    expect(rig.prompts.length).toBeGreaterThan(0);
    expect(toolsPerPrompt(rig).filter((count) => count > 0)).toEqual([]);
  }

  /** "yes", sent with `flags`: her first reply is `first`, and any after it a plain "Okay.". */
  async function afterFirstReply(first: string, flags: Parameters<Brain["send"]>[1]) {
    let replies = 0;
    const rig = await brainRig(({ say }) => {
      replies += 1;
      say(replies === 1 ? first : "[[neutral]] Okay.");
    });
    await said(rig, "yes", flags);
    return rig;
  }

  it("a claimed action gets the notice that nothing was done, not a correction with tools", async () => {
    const rig = await afterFirstReply(CLAIM, SPOKEN_OVER);
    // The check ran: he was told plainly that nothing was done.
    expect(rig.cautions.filter((notice) => notice.includes(NOTHING_DONE))).toHaveLength(1);
    expectNoToolOffered(rig);
    expect(rig.prompts.filter((prompt) => prompt.text.includes(CALL_THE_TOOL))).toEqual([]);
  });

  it("control: unflagged, the correction that follows tells her to call the tool, with tools", async () => {
    const rig = await afterFirstReply(CLAIM, SPOKEN);
    expect(rig.prompts).toHaveLength(2);
    expect(rig.prompts[1]?.text).toContain(CALL_THE_TOOL);
    expect(toolsPerPrompt(rig)[1]).toBeGreaterThan(0);
    expect(rig.cautions.filter((notice) => notice.includes(NOTHING_DONE))).toEqual([]);
  });

  it("an empty reply is tried again in words, with no tool on offer", async () => {
    const rig = await afterFirstReply(EMPTY, SPOKEN_OVER);
    // The retry ran.
    expect(rig.prompts).toHaveLength(2);
    expect(rig.prompts[1]?.text).toContain(RETRY);
    expectNoToolOffered(rig);
  });

  it("control: unflagged, the retry of an empty reply offers her tools", async () => {
    const rig = await afterFirstReply(EMPTY, SPOKEN);
    expect(rig.prompts).toHaveLength(2);
    expect(rig.prompts[1]?.text).toContain(RETRY);
    expect(toolsPerPrompt(rig)[1]).toBeGreaterThan(0);
  });
});

describe("the follow-through check, for each reply it would send her back over", () => {
  /** Each rule's reply with nothing behind it; `notice` is what he is shown when no second go is had. */
  const RULES: {
    found: string;
    text: string;
    reply: string;
    offeredFewer?: true;
    notice?: true;
  }[] = [
    {
      found: "claimed",
      text: "Remember that my sister is called Dana.",
      reply: "Remembering that now, Captain!",
      notice: true,
    },
    {
      found: "looked",
      text: "What is 18 percent of 240?",
      reply: "Let me calculate that for you. 18% of 240 is 44.",
      notice: true,
    },
    {
      found: "unchecked",
      text: "How loud is the volume right now?",
      reply: "The volume is at 65%, Captain.",
      notice: true,
    },
    {
      found: "stopped",
      text: "Is the server holding up?",
      reply: "Let me check the Proxmox server status for you.",
      notice: true,
    },
    {
      found: "no-way",
      text: "Make the room dark for me.",
      reply: "AI-chan can't do that from here, Captain.",
      offeredFewer: true,
    },
    { found: "sum", text: "What's 1499 times 0.85?", reply: "That comes to 1274.15, Captain." },
  ];

  async function followUpsFor(rule: (typeof RULES)[number], over: boolean): Promise<string[]> {
    const turn: FinishedReply = {
      message: { text: rule.text, spoken: true, event: false, ...(over ? OVER : {}) },
      reply: rule.reply,
      saidBeforeLastTool: 0,
      steps: 0,
      toolsDone: 0,
      actionsRun: 0,
      refused: false,
      hadNotes: false,
      onScreen: "",
      turnsSinceTool: 99,
      offeredFewer: rule.offeredFewer === true,
      has: () => true,
      offered: () => true,
      aborted: () => false,
      userWentOn: () => false,
      // The second look cannot be had: each rule decides by itself.
      secondLook: () => Promise.resolve(null),
    };
    const { followUps } = await checkReply(turn);
    return followUps.map((followUp) => `${followUp.found}:${followUp.did}`);
  }

  for (const rule of RULES) {
    it(`${rule.found}: flagged, no second go${rule.notice ? ", and the notice" : ""}`, async () => {
      const flagged = await followUpsFor(rule, true);
      expect(flagged.filter((followUp) => followUp.endsWith(":again"))).toEqual([]);
      if (rule.notice) expect(flagged).toContain(`${rule.found}:note`);
    });

    it(`${rule.found}: control, unflagged, she is sent back`, async () => {
      expect(await followUpsFor(rule, false)).toContain(`${rule.found}:again`);
    });
  }
});

describe("a repair 'stop voice' heard over a read-out", () => {
  async function voiceRig() {
    const repair = await makeRig({ servers: [{ id: "files", name: "Files server" }], host: "cli" });
    await repair.start();
    const stopped: string[] = [];
    vi.spyOn(repair.handle.supervisor, "cancel").mockImplementation((key) => {
      stopped.push(key);
    });
    vi.spyOn(repair.handle.supervisor, "isRunning").mockImplementation(
      (key) => key === "voice:daemon",
    );
    const rig = await brainRig(
      async ({ functions, say }) => {
        const fn = functions[TOOLS.repairPart];
        if (fn !== undefined) {
          await fn.handler({ action: "stop", part: "Voice (background service)" });
        }
        say("[[neutral]] Okay.");
      },
      { sink: repair.handle.sink },
    );
    return { rig, stopped };
  }

  it("is given no tool, stops nothing and asks him nothing", async () => {
    const { rig, stopped } = await voiceRig();
    await said(rig, "stop repairing your voice", OVER);
    // The turn ran to its end: her reply was made, with nothing on offer.
    expect(rig.prompts).toHaveLength(1);
    expect(rig.prompts[0]?.functions[TOOLS.repairPart]).toBeUndefined();
    expect(rig.ownTurnWords).toEqual([""]);
    expect(stopped).toEqual([]);
    expect(rig.asked).toEqual([]);
  });

  it("control: his own words do stop it", async () => {
    const { rig, stopped } = await voiceRig();
    await said(rig, "stop repairing your voice");
    expect(rig.prompts[0]?.functions[TOOLS.repairPart]).toBeDefined();
    expect(stopped).toEqual(["voice:daemon"]);
  });
});

describe("a repair aside waiting through a flagged turn", () => {
  const ASIDE = "[repairs] At 09:00 my voice stopped; I rebuilt it; fixed.";

  function sinkWith(aside: string): RepairHintSink {
    let waiting: string | null = aside;
    return {
      hint: () => undefined,
      takeFixedAside: () => {
        const taken = waiting;
        waiting = null;
        return taken;
      },
      selfCheckLine: () => null,
      turnOk: () => undefined,
    };
  }

  const count = (text: string, part: string) => text.split(part).length - 1;

  it("is not in its prompt, and is said once at his next own message", async () => {
    const rig = await brainRig(({ say }) => say("[[neutral]] Okay."), { sink: sinkWith(ASIDE) });
    await said(rig, "yes", OVER);
    await said(rig, "hello");
    await said(rig, "and now?");
    const [flagged, own, next] = rig.prompts.map((p) => p.text);
    expect(flagged).not.toContain("[repairs]");
    expect(count(own ?? "", ASIDE)).toBe(1);
    expect(next).not.toContain("[repairs]");
  });

  it("control: unflagged, it is said at that very turn", async () => {
    const rig = await brainRig(({ say }) => say("[[neutral]] Okay."), { sink: sinkWith(ASIDE) });
    await said(rig, "yes");
    expect(count(rig.prompts[0]?.text ?? "", ASIDE)).toBe(1);
  });
});

describe("her offer to save a task, with a flagged turn between", () => {
  async function afterOffer(between: Parameters<Brain["send"]>[1]): Promise<string[]> {
    const rig = await brainRig(({ say }) => say("[[neutral]] Okay."));
    // The state her reply leaves when she has just offered to save what she did.
    Reflect.set(rig.brain, "saveOfferPending", true);
    await said(rig, "yes", between);
    await said(rig, "yes");
    return Object.keys(rig.prompts[1]?.functions ?? {});
  }

  it("keeps the offer for his own yes", async () => {
    expect(await afterOffer(OVER)).toContain(TOOLS.saveTask);
  });

  it("control: an unflagged message in between is his answer, and uses the offer up", async () => {
    expect(await afterOffer({})).not.toContain(TOOLS.saveTask);
  });
});

describe("her offer to carry on, with a flagged 'carry on' heard first", () => {
  async function afterOffer(first: Parameters<Brain["send"]>[1]) {
    const started: string[] = [];
    const rig = await brainRig(({ say }) => say("[[neutral]] Okay."), { carryOn: started });
    // The state her reply leaves when a time budget stopped her with work still to do.
    Reflect.set(rig.brain, "pendingOffer", {
      words: "tidy the downloads",
      done: "",
      endedAt: Date.now(),
      taint: (Reflect.get(rig.brain, "taintSnapshot") as () => unknown).call(rig.brain),
      after: 0,
    });
    await said(rig, "carry on", first);
    const startedByFirst = [...started];
    const stillPending = Reflect.get(rig.brain, "pendingOffer") !== null;
    await said(rig, "carry on");
    return { startedByFirst, stillPending, started, prompts: rig.prompts };
  }

  it("starts no job and leaves the offer for his own 'carry on'", async () => {
    const after = await afterOffer(OVER);
    // The flagged turn ran to its end, put to her as an ordinary message.
    expect(after.prompts.length).toBeGreaterThanOrEqual(1);
    expect(after.startedByFirst).toEqual([]);
    expect(after.stillPending).toBe(true);
    expect(after.started).toEqual(["tidy the downloads"]);
  });

  it("control: his own 'carry on' first starts the job and uses the offer up", async () => {
    const after = await afterOffer({});
    expect(after.startedByFirst).toEqual(["tidy the downloads"]);
    expect(after.stillPending).toBe(false);
  });
});
