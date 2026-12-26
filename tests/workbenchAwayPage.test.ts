import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalCard } from "../src/core/missionApproval.ts";
import type { DurableMission } from "../src/core/missionPlan/types.ts";
import { openWorkbenchPage, type WorkbenchPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/** The Workbench of an app that is attached to her background service, while that comes and goes. */

const asking = (id: string): DurableMission => ({
  id,
  title: `Copy the music ${id}`,
  goal: "All albums",
  createdAt: "2026-12-01T10:00:00.000Z",
  state: "awaiting_approval",
  notBefore: null,
  yieldToGames: true,
  note: null,
  finishedAt: null,
  thread: [],
  steps: [
    {
      title: "Look what is new",
      where: "here",
      whereName: "this PC",
      command: "ls",
      state: "asking",
      retries: 1,
      tried: 0,
      output: "",
      approved: null,
      finishedAt: null,
      artifacts: [],
    },
  ],
});

const card = (mission: DurableMission): ApprovalCard => ({
  id: `question-${mission.id}`,
  mission: mission.title,
  missionId: mission.id,
  step: 1,
  steps: 1,
  title: "Look what is new",
  where: "this PC",
  command: "ls",
  reason: "",
  askedAt: "2026-12-01T10:00:00.000Z",
});

let page: WorkbenchPage | null = null;
afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

async function open(
  tab: "missions" | "memory" | "policy" | "xray" | "extensions",
  startsAway = false,
) {
  const service = { away: startsAway, tasks: [asking("t1")] };
  const answer = <T>(value: () => T): Promise<T> =>
    service.away ? Promise.reject(new Error("connect ENOENT her.sock")) : Promise.resolve(value());
  const opened = await openWorkbenchPage({
    tab,
    deps: async ({ daemon }) => {
      await daemon.getMemoryStore()?.save({ kind: "fact", text: "The spare key is with Mia." });
      await daemon.getReminders()?.add("Take the pills", new Date(Date.now() + 3_600_000));
      return {
        board: () => null,
        memoryStore: () => null,
        attachedClient: () =>
          ({
            listMissions: () => 
              answer(() => ({ missions: service.tasks, pendingApprovals: service.tasks.map(card) })),
            getMissionInbox: () => answer(() => ({ inbox: null })),
          }) as never,
        everydayCall: (method, params) =>
          service.away
            ? Promise.reject(new Error("connect ENOENT her.sock"))
            : daemon.invokeRpc(method, params),
      };
    },
  });
  page = opened;
  await opened.settle();
  const changed = async (): Promise<void> => {
    const before = opened.calls("mc:snapshot").length;
    opened.push("workbench:work-changed");
    await opened.until(() => opened.calls("mc:snapshot").length > before, "the page to read again");
    await opened.settle();
  };
  return { opened, service, changed };
}

describe("the Workbench while her background service comes and goes", () => {
  it("keeps her tasks and the count as they were, and says so until she answers again", async () => {
    const { opened, service, changed } = await open("missions");
    expect(opened.text("panel-missions")).toContain("Copy the music");
    expect(opened.byId("wb-questions").textContent).toBe("1");
    expect(opened.isShown("wb-away")).toBe(false);

    service.away = true;
    await changed();
    expect(opened.text("panel-missions")).toContain("Copy the music");
    expect(opened.byId("wb-questions").textContent).toBe("1");
    expect(opened.isShown("wb-away")).toBe(true);
    expect(opened.text("wb-away")).toContain("does not answer right now");

    service.away = false;
    service.tasks = [];
    opened.click("wb-away-again");
    await opened.settle();
    expect(opened.isShown("wb-away")).toBe(false);
    expect(opened.text("panel-missions"), "none is an answer").not.toContain("Copy the music");
    expect(opened.isShown("wb-questions")).toBe(false);
  });

  it("keeps her notes too, and never says that she has none when it does not know", async () => {
    const { opened, service, changed } = await open("memory", true);
    expect(opened.text("panel-memory")).toContain("This page can't be shown right now");
    expect(opened.text("panel-memory")).not.toContain("She has no notes yet");
    service.away = false;
    await changed();
    expect(opened.text("panel-memory")).toContain("The spare key is with Mia.");
    service.away = true;
    await changed();
    expect(opened.text("panel-memory")).toContain("The spare key is with Mia.");
    expect(opened.isShown("wb-away")).toBe(true);
  });

  it("keeps his reminders and says that they may not be said, until she answers again", async () => {
    const { opened, service, changed } = await open("policy");
    const rows = (): number => opened.queryAll("#panel-policy .automation-lists .row").length;
    expect(opened.text("panel-policy")).toContain("Take the pills");
    expect(rows()).toBe(1);

    // He presses something while she is away: the press fails, and the list stays.
    service.away = true;
    opened.click(opened.button("10 minutes later"));
    await opened.settle();
    expect(rows()).toBe(1);
    expect(opened.text("wb-status")).toContain("did not answer");
    expect(opened.isShown("wb-away")).toBe(true);
    expect(opened.text("wb-away")).toContain("she may not say your reminders until it is back");

    // It is said on the other pages too, until his lists were read again.
    opened.click("tab-xray");
    await opened.settle();
    expect(opened.isShown("wb-away")).toBe(true);
    service.away = false;
    await changed();
    expect(opened.isShown("wb-away")).toBe(false);
    opened.click("tab-policy");
    await opened.settle();
    expect(rows()).toBe(1);
  });

  it("promises nothing while it can't read his reminders, and shows them by itself afterwards", async () => {
    const { opened, service, changed } = await open("policy", true);
    const words = opened.text("panel-policy");
    expect(words).toContain("Your reminders can't be read right now");
    expect(words).toContain("she may not say them until this works again");
    expect(words).not.toMatch(/on time|still says/);
    expect(opened.isShown("wb-away")).toBe(true);
    service.away = false;
    await changed();
    expect(opened.text("panel-policy")).toContain("Take the pills");
    expect(opened.text("panel-policy")).not.toContain("can't be read right now");
    expect(opened.isShown("wb-away")).toBe(false);
  });

  it("shows by itself what was set, said or paused meanwhile, and leaves the rest of the page alone", async () => {
    const { opened } = await open("policy");
    const { daemon } = opened;
    const [reminders, orders] = [daemon.getReminders(), daemon.getStandingOrders()];
    if (!reminders || !orders) throw new Error("no lists");
    // As the app does it: her daemon says that something changed, and the page hears it.
    daemon.getUiBridge().onWorkChanged = () => opened.push("workbench:work-changed");
    const says = (words: string): boolean => opened.text("panel-policy").includes(words);
    const expert = opened.query("#panel-policy .fold-card:last-of-type .card");

    await reminders.start();
    await reminders.add("Call the fitter", new Date(Date.now() + 1_500));
    await opened.until(() => says("Call the fitter"), "the new reminder");
    await opened.until(() => !says("Call the fitter"), "the reminder to be said and to go");
    expect(reminders.list().map((item) => item.text)).toEqual(["Take the pills"]);
    expect(says("Take the pills")).toBe(true);

    const { makeOrder } = await import("../src/core/standingOrders.ts");
    const made = makeOrder({ title: "Disk", command: "df -h /", tellWhen: "above", value: "999" }, [], new Date());
    if ("problem" in made) throw new Error(made.problem);
    await orders.add(made.order);
    await opened.until(() => says("Last looked today"), "the new watch");
    await orders.setPaused(made.order.id, true);
    await opened.until(() => says("Paused."), "the pause");
    expect(expert.isConnected).toBe(true);
  });

  it("shows what she did when only an expert part of the page can't be read", async () => {
    const { opened } = await open("missions");
    opened.failNext("studio:xray-snapshot", "gone");
    opened.click("tab-xray");
    await opened.settle();
    expect(opened.text("panel-xray")).toContain("Nothing yet");
    expect(opened.text("panel-xray")).not.toContain("This page can't be shown right now");
  });

  it("reads the count again when he comes back to the window, on every page", async () => {
    const { opened, service } = await open("extensions");
    expect(opened.byId("wb-questions").textContent).toBe("1");
    service.tasks = [asking("t1"), asking("t2")];
    opened.document.dispatchEvent(new opened.window.Event("visibilitychange"));
    await opened.settle();
    expect(opened.byId("wb-questions").textContent).toBe("2");
  });
});
