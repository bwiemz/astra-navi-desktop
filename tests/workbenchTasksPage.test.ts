import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MissionDagView } from "../src/shared/missionControl.ts";
import type { MissionInboxSnapshot } from "../src/shared/missionInbox.ts";
import { SENT, UNDO, type QuestionFacts } from "../src/shared/questionFacts.ts";
import type { RepairLogView } from "../src/shared/repairEvents.ts";
import {
  buttonNamed,
  layOutRows,
  noteScrolls,
  openTestPage,
  rendererModule,
  watchTheScreen,
  type HTMLElementLike,
  type TestPage,
} from "./helpers/workbenchDom.ts";

let page: TestPage;
beforeEach(() => {
  page = openTestPage();
});
afterEach(() => page.close());

const facts = (patch: Partial<QuestionFacts> = {}): QuestionFacts => ({
  version: 1,
  title: "Delete 37 files in Pictures",
  herWords: null,
  touches: { text: "37 files in Pictures", places: ["Pictures"], count: 37 },
  undo: { ...UNDO.gone, detail: null },
  sent: { ...SENT.nothing, hosts: [] },
  exact: {
    kind: "command",
    label: "Exactly what will run",
    text: "rm -rf --exclude=keep ~/Pictures/doubles",
  },
  pcOnly: false,
  pcOnlyReason: null,
  privateData: false,
  warnings: [],
  ...patch,
});

type StepState = MissionDagView["nodes"][number]["state"];
function task(id: string, patch: Partial<MissionDagView> = {}, states: StepState[] = ["done", "waiting"]): MissionDagView {
  return {
    id,
    title: `Task ${id}`,
    goal: `Goal of ${id}`,
    state: "running",
    createdAt: "2026-12-01T10:00:00.000Z",
    finishedAt: null,
    note: null,
    yieldToGames: true,
    pinnedToDevices: false,
    wakeDescription: null,
    nodes: states.map((state, index) => ({
      index,
      title: `Step ${index + 1}`,
      where: "here",
      whereName: "this PC",
      command: `echo ${index}`,
      state,
      output: "",
      dependsOn: [],
      tried: 0,
      retries: 0,
      finishedAt: null,
      artifacts: [],
    })) as unknown as MissionDagView["nodes"],
    edges: [],
    thread: [],
    pendingApprovalId: null,
    pendingApprovalFacts: null,
    pendingApprovalStep: null,
    pendingApprovalSensitive: false,
    stop: null,
    canApprove: false,
    canPauseOrCancel: true,
    canResume: false,
    canRollback: false,
    ...patch,
  };
}
const asking = (id: string): MissionDagView =>
  task(
    id,
    {
      state: "awaiting_approval",
      pendingApprovalId: `ask-${id}`,
      pendingApprovalFacts: facts(),
      pendingApprovalStep: 2,
      canApprove: true,
    },
    ["done", "asking", "waiting"],
  );

interface Entry {
  group: string;
  title: string;
  sub: string;
  progress?: { done: number; total: number };
}
interface ListModule {
  taskEntry(view: MissionDagView, now?: Date): Entry;
  countQuestions(
    tasks: readonly MissionDagView[],
    goals: unknown,
    inbox: unknown,
    repairs?: RepairLogView,
  ): number;
  repairEntry(repairs: RepairLogView): Entry;
  openDecision(inbox: unknown, tasks: readonly MissionDagView[]): { id: string } | null;
}
interface PageModule {
  showOpenQuestion(host: HTMLElementLike): void;
  openNewTask(host: HTMLElementLike): void;
  renderMissionsPanel(
    host: HTMLElementLike,
    tasks: readonly MissionDagView[],
    onAction: (id: string, action: string) => Promise<void>,
    extra?: Record<string, unknown>,
  ): void;
}
interface CardModule {
  ANSWER_GUARD_MS: number;
  createQuestionCard(
    question: { facts: QuestionFacts; sensitive: boolean; alsoExact?: QuestionFacts["exact"] },
    answer: (allowed: boolean) => Promise<{ ok: boolean; message: string }>,
    now?: () => number,
  ): HTMLElementLike;
}

const inbox = (nextDecision: Record<string, unknown> | null): MissionInboxSnapshot =>
  ({
    activeMissionId: null,
    objective: null,
    verifiedOutcomes: [],
    nextDecision,
  }) as unknown as MissionInboxSnapshot;

describe("a task in the list", () => {
  it("says in plain words where it stands", async () => {
    const { taskEntry } = await rendererModule<ListModule>("mission-control/taskList.ts");
    const now = new Date("2026-12-02T10:00:00.000Z");
    expect(taskEntry(asking("a"), now)).toMatchObject({
      group: "waiting",
      sub: "Needs your answer. Step 2 of 3",
    });
    expect(taskEntry(task("b"), now)).toMatchObject({
      group: "running",
      sub: "Working. Step 2 of 2: Step 2",
      progress: { done: 1, total: 2 },
    });
    expect(
      taskEntry(
        task("c", {
          state: "blocked",
          stop: {
            kind: "trouble",
            name: "Did not work",
            sentence: "The disk is full.",
            suggestion: "Make some room, then press Try again.",
            button: "Try again",
          },
        }),
        now,
      ),
    ).toMatchObject({ group: "stopped", sub: "Did not work. The disk is full." });
    expect(
      taskEntry(task("d", { state: "completed", finishedAt: "2026-12-02T08:00:00.000Z" }), now),
    ).toMatchObject({ group: "finished", sub: "Done, today" });
  });

  it("brings her repair log up while it needs him or something runs, and leaves it below otherwise", async () => {
    const { repairEntry, countQuestions } = await rendererModule<ListModule>(
      "mission-control/taskList.ts",
    );
    const log = (patch: Partial<RepairLogView> = {}): RepairLogView => ({
      enabled: true,
      safeMode: false,
      jobs: [],
      older: 0,
      ...patch,
    });
    const fix = (state: string, off?: string): RepairLogView =>
      log({
        codeFixes: { canRestart: true, jobs: [{ state }], ...(off ? { off } : {}) },
      } as unknown as RepairLogView);
    expect(repairEntry(log()).group).toBe("more");
    expect(repairEntry(fix("applied")).group).toBe("more");
    expect(repairEntry(fix("working")).group).toBe("running");
    expect(repairEntry(log({ jobs: [{ outcome: "running" }] } as unknown as RepairLogView)).group).toBe(
      "running",
    );
    expect(repairEntry(log({ engineHold: { line: "Her brain's server did not start." } }))).toMatchObject({
      group: "stopped",
      sub: "Her brain's server did not start. Her built-in one stands in.",
    });
    expect(repairEntry(fix("ready"))).toMatchObject({
      group: "waiting",
      sub: "Needs your answer: a fix for her own code",
    });
    expect(countQuestions([], null, undefined, fix("ready"))).toBe(1);
    // Where her code fixes do not run, the card has no button to answer one with.
    expect(repairEntry(fix("ready", "Not on this PC.")).group).toBe("more");
    expect(countQuestions([], null, undefined, fix("ready", "Not on this PC."))).toBe(0);
  });

  it("counts a question once, though the inbox and the task both carry it", async () => {
    const { countQuestions, openDecision } = await rendererModule<ListModule>("mission-control/taskList.ts");
    const same = inbox({ id: "d-1", approvalId: "ask-a", prompt: "Allow?", options: [] });
    const other = inbox({ id: "d-2", prompt: "Which folder?", options: [] });
    const answered = inbox({ id: "d-3", prompt: "Which folder?", options: [], resolvedAt: "2026-12-01" });
    expect(openDecision(same, [asking("a")])).toBeNull();
    expect(countQuestions([asking("a")], null, same)).toBe(1);
    expect(openDecision(other, [asking("a")])?.id).toBe("d-2");
    expect(countQuestions([asking("a")], null, other)).toBe(2);
    expect(countQuestions([task("b")], null, answered)).toBe(0);
  });
});

describe("the Tasks page", () => {
  const draw = async (
    tasks: readonly MissionDagView[],
    extra: Record<string, unknown> = {},
    onAction: (id: string, action: string) => Promise<void> = async () => undefined,
  ): Promise<void> => {
    const { renderMissionsPanel } = await rendererModule<PageModule>("mission-control/missions.ts");
    renderMissionsPanel(page.root, tasks, onAction, extra);
  };
  const shownTitle = (): string | null | undefined =>
    page.root.querySelector(".task-pane .detail:not([hidden]) h2")?.textContent;

  it("opens on the task that waits for him, and says what to do first when there is none", async () => {
    await draw([task("running"), asking("waits")]);
    expect(shownTitle()).toBe("Task waits");
    expect([...page.root.querySelectorAll(".task-list h2")].map((node) => node.textContent)).toEqual([
      "Waiting for you",
      "Running",
    ]);

    await draw([]);
    const empty = page.root.querySelector(".task-pane .detail:not([hidden])");
    expect(empty?.textContent).toContain("No tasks yet");
    expect(empty?.textContent).toContain("Tell her in the chat");
    // One block with its words, so that it stands centred under them.
    expect(empty?.querySelector(".empty > button")?.textContent).toBe("New task");

    // Work that comes later is shown by itself: he chose nothing yet.
    await draw([task("later")]);
    expect(shownTitle()).toBe("Task later");
  });

  it("brings the form for a new task into sight with its button, and what he chose below a long list", async () => {
    const { openNewTask } = await rendererModule<PageModule>("mission-control/missions.ts");
    const storage = { sealedFile: "", persisted: true, sealedBytes: 0, missionCount: 0, totalSideEffectsLogged: 0, totalIdempotencyKeys: 0 };
    const lookaheadCalibration = { rollingBrierScore: null, sampleCount: 0, windowSize: 20, threshold: 0.25, pruningAutoDisabled: false, disableReason: null, calibrationConfidence: 1 };
    const onNewTask = vi.fn();
    await draw([task("one"), task("two")], {
      durableHtn: { vaultLocked: false, handsOff: false, storage, missions: [], lookaheadCalibration, lastLookaheadPreview: null, lastSelfTestSummary: null, lastUpdatedAtMs: 0 },
      durableHtnActions: { createMission: vi.fn() },
      onNewTask,
    });
    const scrolls = noteScrolls(page);
    openNewTask(page.root);
    // The field comes last: where not both fit, that is what he sees.
    expect(scrolls).toEqual(["task-pane", "btn btn-main", "input"]);
    expect(page.win.document.activeElement?.tagName).toBe("TEXTAREA");
    expect(onNewTask).toHaveBeenCalledTimes(1);

    scrolls.length = 0;
    page.root.querySelectorAll(".task")[1]?.click();
    expect(scrolls).toEqual(["task-pane"]);
    expect(onNewTask).toHaveBeenCalledTimes(1);
  });

  it("keeps what he reads, his place and the same elements while updates arrive", async () => {
    const screen = watchTheScreen();
    await draw([task("one"), asking("two")]);
    const lines = (): HTMLElementLike[] => [...page.root.querySelectorAll(".task")];
    lines()[1]?.click();
    lines()[1]?.focus();
    expect(shownTitle()).toBe("Task one");
    const [first, second] = lines();
    const detail = page.root.querySelector(".task-pane .detail:not([hidden])");
    const body = detail?.querySelector(".detail-body");
    if (!body) throw new Error("no body");
    body.scrollTop = 40;

    await draw([task("one", {}, ["done", "done"]), asking("two"), asking("three")]);
    expect(shownTitle(), "a new question does not take the page over").toBe("Task one");
    expect(lines()).toHaveLength(3);
    expect(lines()[0]).toBe(first);
    expect(lines()[2]).toBe(second);
    expect(page.win.document.activeElement).toBe(second);
    expect(page.root.querySelector(".task-pane .detail:not([hidden])")).toBe(detail);
    expect(body.scrollTop).toBe(40);

    // The question he is reading is the same card after an update that does not touch it.
    first?.click();
    const card = page.root.querySelector(".ask");
    screen.show();
    await draw([task("one", {}, ["done", "failed"]), asking("two"), asking("three")]);
    expect(page.root.querySelector(".ask")).toBe(card);
    expect(card?.dataset["read"]).toBe("yes");
  });

  it("leaves what he reads in the technical details while another step goes on", async () => {
    type Node = MissionDagView["nodes"][number];
    const told = (at: number): MissionDagView["thread"][number] =>
      ({ at: `2026-12-01T10:0${at}:00.000Z`, kind: "note", text: `Note ${at}` }) as never;
    const reading = (patch: (nodes: Node[]) => void, thread = [told(1), told(1), told(2)]): MissionDagView => {
      const view = task("one", { thread }, ["done", "running", "waiting"]);
      const nodes = view.nodes.map((node, at) => ({
        ...node,
        outputPreview: `What step ${at + 1} printed`,
        diffPreview: at === 0 ? "+ one album" : null,
      }));
      patch(nodes);
      return { ...view, nodes };
    };
    await draw([reading(() => undefined)]);
    const tech = page.root.querySelector(".tech-body");
    if (!tech) throw new Error("no technical details");
    const [first, second, third] = [...tech.querySelectorAll(".tech-step")];
    const output = first?.querySelectorAll("pre")[1];
    const inner = first?.querySelector("details") as unknown as { open: boolean } | null;
    if (!output || !inner || !second) throw new Error("not drawn");
    output.scrollTop = 250;
    inner.open = true;
    const words = (output as unknown as { firstChild: unknown }).firstChild;
    const picture = tech.querySelector("svg");
    const story = [...tech.querySelectorAll(".tech-story li")];
    expect(story).toHaveLength(3);
    expect(third?.querySelector("details")?.hidden, "no change to show there").toBe(true);

    await draw([
      reading(
        (nodes) => {
          Object.assign(nodes[1] ?? {}, { title: "Copy the albums, 40 of 200", outputPreview: "album 40" });
        },
        [told(1), told(2), told(3)],
      ),
    ]);
    expect(second.textContent).toContain("Copy the albums, 40 of 200");
    expect(second.textContent).toContain("album 40");
    expect([...tech.querySelectorAll(".tech-step")][0]).toBe(first);
    expect(output.isConnected).toBe(true);
    expect(output.scrollTop).toBe(250);
    expect(inner.open).toBe(true);
    // Text that was not set again keeps what he selected in it.
    expect((output as unknown as { firstChild: unknown }).firstChild).toBe(words);
    expect(tech.querySelector("svg"), "a step has another name in the picture").not.toBe(picture);
    const later = [...tech.querySelectorAll(".tech-story li")];
    expect(later.map((node) => node.textContent?.split(": ")[1])).toEqual(["Note 1", "Note 2", "Note 3"]);
    expect(later[0]).toBe(story[0]);
    expect(later[1]).toBe(story[2]);

    // Fewer steps, and nothing left to tell.
    await draw([{ ...reading((nodes) => nodes.splice(1)), thread: [], note: "Going well" }]);
    expect([...tech.querySelectorAll(".tech-step")]).toEqual([first]);
    expect(tech.querySelector(".tech-story")).toBeNull();
    expect(tech.textContent).toContain("Note: Going well");
  });

  it("goes to her question when a task is opened, and never while he reads", async () => {
    const seen = noteScrolls(page);
    await draw([task("one"), asking("two")]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.split(" ")).toContain("ask");

    await draw([task("one", {}, ["done", "done"]), asking("two")]);
    expect(seen, "an update moves nothing").toHaveLength(1);

    page.root.querySelectorAll(".task")[1]?.click();
    expect(seen.splice(1), "what he chose").toEqual(["task-pane"]);
    await draw([asking("one"), asking("two")]);
    expect(shownTitle()).toBe("Task one");
    expect(seen, "nor does a question that comes while he reads").toHaveLength(1);

    // Coming back to the page from another one shows it to him.
    const { showOpenQuestion } = await rendererModule<PageModule>("mission-control/missions.ts");
    showOpenQuestion(page.root);
    expect(seen).toHaveLength(2);
    page.root.querySelectorAll(".task")[1]?.click();
    expect(seen.slice(2).map((name) => name.split(" ")[0]), "the question after the page").toEqual(["task-pane", "question"]);
  });

  it("offers to go back wherever that does something, and says what it does", async () => {
    const labels = (): (string | null)[] =>
      [...page.root.querySelectorAll(".task-pane .detail:not([hidden]) .detail-foot button")].map(
        (node) => node.textContent,
      );
    const both = { canResume: true, canRollback: true, canPauseOrCancel: true, state: "blocked" } as const;
    const back = "Back to the start of this step";
    await draw([task("stopped", both, ["done", "failed", "waiting"])]);
    expect(labels()).toEqual(["Go on", back, "Stop task"]);
    const title = buttonNamed(page.root, back).getAttribute("title");
    expect(title).toContain("nothing runs until you press Go on");
    expect(title).toContain("stays as it is");

    // Paused before the step began, she is at its start already.
    await draw([task("paused", both, ["done", "waiting"])]);
    expect(labels()).toEqual(["Go on", "Stop task"]);

    await draw([task("over", both, ["done", "done"])]);
    expect(labels()).toEqual(["Go on", "Go back one step", "Stop task"]);

    await draw([task("busy", { canRollback: true }, ["done", "running"])]);
    expect(labels()).toEqual(["Pause", back, "Stop task"]);

    // What he stopped for good is not taken up again from here.
    await draw([
      task("gone", { state: "cancelled", canRollback: true, canPauseOrCancel: false }, ["done", "interrupted"]),
    ]);
    expect(labels()).toEqual([]);
  });

  it("keeps his question about stopping a task while the task moves on, and drops it when it is over", async () => {
    const acted: string[] = [];
    const act = async (_id: string, action: string): Promise<void> => void acted.push(action);
    const foot = (): HTMLElementLike | null =>
      page.root.querySelector(".task-pane .detail:not([hidden]) .detail-foot");
    await draw([task("one", {}, ["running", "waiting"])], {}, act);
    buttonNamed(page.root, "Stop task").click();
    const asked = foot()?.querySelector(".confirm");
    expect(page.win.document.activeElement?.textContent).toBe("Keep going");
    await draw([task("one", { canResume: true, state: "blocked" }, ["done", "failed"])], {}, act);
    expect(foot()?.querySelector(".confirm")).toBe(asked);
    expect(page.win.document.activeElement?.textContent).toBe("Keep going");
    (page.win.document.activeElement as unknown as HTMLElementLike).click();
    expect(foot()?.querySelector(".confirm")).toBeNull();
    expect(buttonNamed(page.root, "Go on"), "what changed meanwhile").toBeTruthy();
    expect(acted).toEqual([]);

    buttonNamed(page.root, "Stop task").click();
    await draw([task("one", { state: "completed", canPauseOrCancel: false }, ["done", "done"])], {}, act);
    expect(foot()?.querySelector(".confirm")).toBeNull();
    expect(foot()?.hidden).toBe(true);
    expect(page.win.document.activeElement, "the keyboard is not lost").not.toBe(page.win.document.body);
  });

  it("gives him the same buttons while a task moves on, so that a press is not lost", async () => {
    await draw([task("one", {}, ["running", "waiting", "waiting"])]);
    const stop = buttonNamed(page.root, "Stop task");
    stop.focus();
    await draw([task("one", { canRollback: true }, ["done", "running", "waiting"])]);
    expect(buttonNamed(page.root, "Stop task")).toBe(stop);
    expect(page.win.document.activeElement).toBe(stop);
  });

  it("keeps the line under his pointer where it is when a question comes in above it", async () => {
    const many = Array.from({ length: 30 }, (_, at) => task(`t${at}`));
    page.root.className = "wb-main";
    await draw(many);
    const list = page.root.querySelector(".task-list");
    const line = [...page.root.querySelectorAll(".task")][12];
    if (!list || !line) throw new Error("no list");
    const rows = layOutRows(page, list, ".task");
    list.scrollTop = 400;
    rows.pointAt(line);
    await draw([asking("new"), ...many]);
    expect([...page.root.querySelectorAll(".task")][13]).toBe(line);
    expect(rows.top(line)).toBe(200);
  });

  it("keeps the words of a new background job while her jobs move on, and when it was not taken", async () => {
    const job = (state: string) => ({
      id: "j1", title: "Index the photos", task: "x", priority: 1, state, status: state,
      createdAt: "2026-12-01T10:00:00.000Z", startedAt: null, finishedAt: null,
    });
    let ok = false;
    const act = async (): Promise<boolean> => ok;
    await draw([], { agentQueue: [job("queued")] }, act as never);
    [...page.root.querySelectorAll(".task")].find((node) => node.textContent?.includes("Background jobs"))?.click();
    const field = page.root.querySelector("input[aria-label='New background job title']");
    if (!field) throw new Error("no field");
    field.value = "Sort the invoices";
    page.root.querySelector(".task")?.focus();
    await draw([], { agentQueue: [job("running")] }, act as never);
    expect(page.root.querySelector("[data-pane='jobs']")?.textContent).toContain("1 working");
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe("Sort the invoices");
    buttonNamed(page.root, "Add job").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(field.value).toBe("Sort the invoices");
    ok = true;
    buttonNamed(page.root, "Add job").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(field.value).toBe("");
  });

  it("goes to the next thing when the task he looked at is gone", async () => {
    await draw([asking("two"), task("one")]);
    await draw([task("one")]);
    expect(shownTitle()).toBe("Task one");
  });

  it("answers the question he was shown, by its own id", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const answers: [string, boolean][] = [];
      await draw([asking("two")], {
        onAnswer: async (id: string, allowed: boolean) => {
          answers.push([id, allowed]);
          return { ok: true, message: "Done." };
        },
      });
      vi.advanceTimersByTime(1_000);
      buttonNamed(page.root, "Don't allow").click();
      expect(answers).toEqual([["ask-two", false]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the keyboard at the task once its question is answered", async () => {
    await draw([asking("a")]);
    const no = buttonNamed(page.root, "Don't allow");
    no.focus();
    await draw([task("a")]);
    const active = page.win.document.activeElement;
    expect(active?.className).toBe("detail-body");
    expect(active?.closest(".detail:not([hidden])")?.textContent).toContain("Task a");
  });

  it("draws 2,000 tasks as a short list and leaves unchanged lines alone", async () => {
    const many = Array.from({ length: 2_000 }, (_, at) =>
      task(`t${at}`, { state: "completed", finishedAt: "2026-12-01T10:00:00.000Z" }, ["done"]),
    );
    await draw(many);
    const lines = (): HTMLElementLike[] => [...page.root.querySelectorAll(".task")];
    expect(lines()).toHaveLength(40);
    const more = page.root.querySelector(".task-more");
    expect(more?.textContent).toBe("Show more (1960 left)");
    const before = lines();
    more?.click();
    expect(lines()).toHaveLength(80);
    expect(lines().slice(0, 40)).toEqual(before);
    await draw(many);
    expect(lines(), "how far he opened it stays").toHaveLength(80);
  });
});

describe("the question card", () => {
  const card = async (
    patch: Partial<QuestionFacts> = {},
    options: { sensitive?: boolean; alsoExact?: QuestionFacts["exact"]; ok?: boolean } = {},
  ) => {
    const { createQuestionCard, ANSWER_GUARD_MS } =
      await rendererModule<CardModule>("workbench/questionCard.ts");
    let clock = 0;
    const answers: boolean[] = [];
    const root = createQuestionCard(
      {
        facts: facts(patch),
        sensitive: options.sensitive ?? false,
        ...(options.alsoExact ? { alsoExact: options.alsoExact } : {}),
      },
      async (allowed) => {
        answers.push(allowed);
        return options.ok === false ? { ok: false, message: "Try again." } : { ok: true, message: "Done." };
      },
      () => clock,
    );
    (page.root as unknown as { appendChild(node: unknown): void }).appendChild(root);
    const press = (name: string, detail = 1): void => {
      buttonNamed(root, name).dispatchEvent(
        new page.win.MouseEvent("click", { bubbles: true, detail } as never),
      );
    };
    return { root, answers, press, guard: ANSWER_GUARD_MS, wait: (ms: number) => (clock += ms) };
  };

  it("puts Don't allow left, shows the whole command and says what cannot be undone", async () => {
    const { root } = await card();
    expect([...root.querySelectorAll(".actions button")].map((node) => node.textContent)).toEqual([
      "Don't allow",
      "Allow once",
    ]);
    expect(root.querySelector("pre")?.textContent).toBe(facts().exact.text);
    expect([...root.querySelectorAll("pre .word")].map((node) => node.textContent)).toContain(
      "--exclude=keep",
    );
    const undo = root.querySelector(".facts .is-final");
    expect(undo?.textContent).toContain(UNDO.gone.text);
    expect(buttonNamed(root, "Allow once").className, "never the inviting button").not.toContain("btn-main");
  });

  it("allows only after the end was on the screen, and not by a tap already under way", async () => {
    const screen = watchTheScreen();
    const { root, answers, press, guard, wait } = await card();
    wait(10_000);
    press("Allow once");
    expect(answers).toEqual([]);
    expect(root.textContent).toContain("Read to the end first");
    expect(root.dataset["read"]).toBe("no");

    screen.show();
    expect(root.dataset["read"]).toBe("yes");
    wait(guard - 1);
    press("Allow once");
    expect(answers).toEqual([]);
    wait(1);
    press("Allow once");
    press("Allow once");
    expect(answers, "one press, one answer").toEqual([true]);
  });

  it("does not take the end as seen while the side of it is cut off", async () => {
    const screen = watchTheScreen();
    const { root, answers, press, wait } = await card();
    for (const width of [1, 200, 398]) {
      screen.show(width);
      expect(root.dataset["read"], `${width} of 400 pixels`).toBe("no");
    }
    wait(10_000);
    press("Allow once");
    expect(answers).toEqual([]);
    screen.show(400);
    expect(root.dataset["read"]).toBe("yes");
  });

  it("takes a no at once, though the command was not read", async () => {
    watchTheScreen();
    const { answers, press, guard, wait } = await card();
    press("Don't allow");
    expect(answers, "not in the first moment").toEqual([]);
    wait(guard);
    press("Don't allow");
    expect(answers).toEqual([false]);
  });

  it("does not take a yes by key for what is high-impact, and takes it for the rest", async () => {
    const high = await card({}, { sensitive: true });
    high.wait(1_000);
    high.press("Allow once", 0);
    expect(high.answers).toEqual([]);
    expect(high.root.textContent).toContain("needs the mouse");
    high.press("Allow once", 1);
    expect(high.answers).toEqual([true]);

    const plain = await card();
    plain.wait(1_000);
    plain.press("Allow once", 0);
    expect(plain.answers).toEqual([true]);
  });

  it("can be answered again when the answer did not get through", async () => {
    const { root, answers, press, wait } = await card({}, { ok: false });
    wait(1_000);
    press("Allow once");
    await vi.waitFor(() => expect(root.textContent).toContain("Try again."));
    press("Don't allow");
    expect(answers).toEqual([true, false]);
  });

  it("says why he is asked, one line each, apart from what she wrote", async () => {
    const { root } = await card({ herWords: "To make room", reasons: ["It runs git hooks.", "It ran before."] });
    const reasons = [...root.querySelectorAll(".ask-reason")].map((node) => node.textContent);
    expect(reasons).toEqual(["It runs git hooks.", "It ran before."]);
  });

  it("shows a command and a change whole, each in its own box", async () => {
    const change = "--- a/config.ts\n+++ b/config.ts\n@@ -1 +1 @@\n-timeout=10\n+timeout=30";
    const { root } = await card(
      {},
      { alsoExact: { kind: "change", label: "Exactly what will change", text: change } },
    );
    expect(root.querySelectorAll("pre")).toHaveLength(2);
    expect([...root.querySelectorAll(".diff-line")].map((node) => node.textContent).join("\n")).toBe(change);
    expect(root.querySelector(".diff-add")?.textContent).toBe("+timeout=30");
    expect(root.querySelector(".diff-del")?.textContent).toBe("-timeout=10");
  });
});
