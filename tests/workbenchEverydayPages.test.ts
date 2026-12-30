import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryInspectorItem } from "../src/shared/missionControl.ts";
import type {
  ActivityEntry,
  ActivityPage,
  EverydayResult,
  OrderList,
  ReminderList,
} from "../src/shared/everyday.ts";
import { activityWords } from "../src/shared/activityWords.ts";
import {
  buttonNamed,
  layOutRows,
  openTestPage,
  rendererModule,
  type HTMLElementLike,
  type TestPage,
} from "./helpers/workbenchDom.ts";

let page: TestPage;
beforeEach(() => {
  page = openTestPage();
});
afterEach(async () => {
  vi.useRealTimers();
  await page.close();
});

const active = (): HTMLElementLike | null => page.win.document.activeElement as unknown as HTMLElementLike | null;
const typed = (node: HTMLElementLike, value: string): void => {
  node.value = value;
  node.dispatchEvent(new page.win.Event("input", { bubbles: true }));
};
const appended = (node: HTMLElementLike): void => {
  (page.root as unknown as { appendChild(child: unknown): void }).appendChild(node);
};
const settled = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const note = (id: string, patch: Partial<MemoryInspectorItem> = {}): MemoryInspectorItem => ({
  id,
  kind: "fact",
  text: `Note ${id}`,
  points: [],
  tags: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  hits: 0,
  pinned: false,
  ...patch,
});

interface MemoryModule {
  FORGET_NOTE_WORDS: string;
  renderMemoryPanel(
    host: HTMLElementLike,
    memories: readonly MemoryInspectorItem[],
    episodes: readonly unknown[],
    thresholds: readonly unknown[],
    handlers: Record<string, (...args: never[]) => Promise<unknown>>,
  ): void;
}

describe("the Memory page", () => {
  const open = async (first: readonly MemoryInspectorItem[], ok = true) => {
    const { renderMemoryPanel, FORGET_NOTE_WORDS } =
      await rendererModule<MemoryModule>("mission-control/memory.ts");
    const calls: unknown[][] = [];
    const record =
      (name: string) =>
      async (...args: unknown[]): Promise<boolean> => {
        calls.push([name, ...args]);
        return ok;
      };
    const handlers = {
      onUpsertMemory: record("upsert"),
      onPinMemory: record("pin"),
      onDeleteMemory: record("forget"),
      onDeleteEpisode: record("forget-event"),
    };
    const draw = (memories: readonly MemoryInspectorItem[]): void =>
      renderMemoryPanel(page.root, memories, [], [], handlers);
    draw(first);
    return { calls, draw, forgetWords: FORGET_NOTE_WORDS };
  };
  const rows = (): HTMLElementLike[] => [...page.root.querySelectorAll(".note")];

  it("says what to do first while there is nothing", async () => {
    await open([]);
    expect(page.root.textContent).toContain("She has no notes yet");
    expect(page.root.textContent).toContain("Remember that I take my coffee without sugar");
  });

  it("asks before she forgets, says what is gone and what stays, and Escape keeps it", async () => {
    const { calls, forgetWords } = await open([note("a"), note("b")]);
    const [first] = rows();
    if (!first) throw new Error("no row");
    const forget = buttonNamed(first, "Forget");
    forget.click();
    expect(calls).toEqual([]);
    expect(first.textContent).toContain(forgetWords);
    expect(forgetWords).toMatch(/can't be brought back/);
    expect(forgetWords, "what forgetting does not reach").toMatch(/backup file you saved/);
    expect(forgetWords).toMatch(/also in the copies she keeps from before you restored a backup\./);
    expect(active()?.textContent, "the harmless answer has the keyboard").toBe("Keep it");
    active()?.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(first.querySelector(".confirm")).toBeNull();
    expect(active()).toBe(forget);

    forget.click();
    buttonNamed(first, "Forget it").click();
    await settled();
    expect(calls).toEqual([["forget", first.dataset["id"]]]);
  });

  it("goes on at the next note once one is gone", async () => {
    const { draw } = await open([note("a", { updatedAt: "2026-12-03" }), note("b"), note("c")]);
    const [first] = rows();
    if (!first) throw new Error("no row");
    buttonNamed(first, "Forget").focus();
    draw([note("b"), note("c")]);
    expect(active()?.textContent).toBe("Forget");
    expect(active()?.closest("[data-id]")?.dataset["id"]).toBe("b");
  });

  it("keeps a correction until he saves or cancels it, whatever changes meanwhile", async () => {
    const { calls, draw } = await open([note("a"), note("b")]);
    const [first] = rows();
    if (!first) throw new Error("no row");
    buttonNamed(first, "Correct").click();
    const field = first.querySelector("textarea");
    if (!field) throw new Error("no field");
    expect(active()).toBe(field);
    typed(field, "Better words");

    // He looks something up elsewhere on the page, and she learns something meanwhile.
    page.root.querySelector("input")?.focus();
    draw([note("c", { updatedAt: "2026-12-05" }), note("a", { hits: 4 }), note("b")]);
    expect(rows().map((row) => row.dataset["id"])).toEqual(["c", "a", "b"]);
    expect(rows()[1]).toBe(first);
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe("Better words");
    // Not even a search that does not find it, or the note being gone, takes his words.
    const search = page.root.querySelector("input");
    if (!search) throw new Error("no search");
    typed(search, "nothing like this");
    expect(field.isConnected).toBe(true);
    typed(search, "");
    draw([note("b")]);
    expect(field.isConnected).toBe(true);
    draw([note("a"), note("b")]);

    buttonNamed(first, "Save").click();
    await settled();
    expect(calls).toEqual([["upsert", { id: "a", kind: "fact", text: "Better words" }]]);
    draw([note("a", { text: "Better words" }), note("b")]);
    expect(rows()[0]?.textContent).toContain("Better words");
    expect(page.root.querySelector("textarea[aria-label='Correct this note']")).toBeNull();
    expect(active()?.textContent, "the keyboard is back where he was").toBe("Correct");
  });

  it("leaves his words in the field when they could not be saved", async () => {
    await open([note("a")], false);
    const [first] = rows();
    if (!first) throw new Error("no row");
    buttonNamed(first, "Correct").click();
    const field = first.querySelector("textarea");
    if (!field) throw new Error("no field");
    typed(field, "Better words");
    buttonNamed(first, "Save").click();
    await settled();
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe("Better words");

    buttonNamed(page.root, "Add a note").click();
    const added = page.root.querySelector(".add-note textarea");
    if (!added) throw new Error("no field for a new one");
    typed(added, "I like tea");
    buttonNamed(page.root, "Remember this").click();
    await settled();
    expect(added.value).toBe("I like tea");
  });

  it("does not take the question away under his hand, and draws what came once he answered", async () => {
    const { calls, draw } = await open([note("a"), note("b")]);
    const [first] = rows();
    if (!first) throw new Error("no row");
    buttonNamed(first, "Forget").click();
    draw([note("c", { updatedAt: "2026-12-05" }), note("a", { hits: 9 }), note("b")]);
    expect(first.isConnected).toBe(true);
    expect(active()?.textContent, "the harmless answer still has the keyboard").toBe("Keep it");
    buttonNamed(first, "Forget it").click();
    await settled();
    expect(calls).toEqual([["forget", "a"]]);
    draw([note("c", { updatedAt: "2026-12-05" }), note("b")]);
    expect(rows().map((row) => row.dataset["id"])).toEqual(["c", "b"]);
  });

  it("keeps the note under his pointer where it is when a newer one comes in above", async () => {
    const all = Array.from({ length: 30 }, (_, at) =>
      note(`n${String(at).padStart(2, "0")}`, { updatedAt: `2026-11-${30 - at}` }),
    );
    page.root.className = "wb-main";
    const { draw } = await open(all);
    const rowsOnScreen = layOutRows(page, page.root, ".note");
    page.root.scrollTop = 500;
    const pointed = rows()[12];
    if (!pointed) throw new Error("no row");
    rowsOnScreen.pointAt(pointed);
    expect(rowsOnScreen.top(pointed)).toBe(100);
    draw([note("new", { updatedAt: "2026-12-09" }), ...all]);
    expect(rows()[13], "the same element, moved nowhere").toBe(pointed);
    expect(rowsOnScreen.top(pointed)).toBe(100);
    expect(page.root.scrollTop).toBe(550);

    // The note itself went up: the page stays with its neighbour and does not run after it.
    draw([note("n12", { updatedAt: "2026-12-10" }), note("new", { updatedAt: "2026-12-09" }), ...all.filter(({ id }) => id !== "n12")]);
    expect(page.root.scrollTop).toBe(600);

    // Pointing at nothing, he keeps the place that the browser keeps for him.
    rowsOnScreen.pointAt(null);
    active()?.blur();
    draw(all);
    expect(page.root.scrollTop).toBe(600);
  });

  it("refuses an empty correction in words and sends nothing", async () => {
    const { calls } = await open([note("a")]);
    const [first] = rows();
    if (!first) throw new Error("no row");
    buttonNamed(first, "Correct").click();
    const field = first.querySelector("textarea");
    if (!field) throw new Error("no field");
    typed(field, "   ");
    buttonNamed(first, "Save").click();
    await settled();
    expect(calls).toEqual([]);
    expect((field as unknown as { validationMessage: string }).validationMessage).toContain("Write what");
  });

  it("draws 60 of 2,000 notes, finds one by a word, and shows more on request", async () => {
    await open(
      Array.from({ length: 2_000 }, (_, at) =>
        note(`n${at}`, at === 1_900 ? { text: "The router stands in the hall." } : {}),
      ),
    );
    expect(rows()).toHaveLength(60);
    expect(page.root.textContent).toContain("2000 notes");
    page.root.querySelector(".more-rows")?.click();
    expect(rows()).toHaveLength(120);
    const search = page.root.querySelector("input");
    if (!search) throw new Error("no search");
    typed(search, "router");
    expect(rows().map((row) => row.dataset["id"])).toEqual(["n1900"]);
    expect(page.root.textContent).toContain("1 of 2000 notes");
    typed(search, "nothing like this");
    expect(page.root.textContent).toContain("Nothing found");
  });
});

interface AutomationsModule {
  createAutomationLists(handlers: Record<string, unknown>): {
    root: HTMLElementLike;
    update(reminders: ReminderList | null, orders: OrderList | null): void;
  };
}

describe("the Automations page", () => {
  const reminders: ReminderList = {
    ok: true,
    reminders: [
      { id: "r1", text: "Call the fitter", dueAt: "2126-12-01T09:00:00.000Z", daily: false },
      { id: "r2", text: "Water the plants", dueAt: "2126-12-01T18:00:00.000Z", daily: true },
    ],
  };
  const orders: OrderList = {
    ok: true,
    orders: [
      {
        id: "o1",
        title: "The disk is nearly full",
        sentence: "Every 30 minutes she runs df -h and tells you when it contains 95%.",
        endsAt: "2126-12-05T09:00:00.000Z",
        lastCheckedAt: null,
        paused: false,
      },
      {
        id: "o2",
        title: "The page changed",
        sentence: "Every hour she reads a page and tells you when it changes.",
        endsAt: "2126-12-05T09:00:00.000Z",
        lastCheckedAt: null,
        paused: true,
      },
    ],
  };
  const open = async (answer: () => Promise<EverydayResult> = async () => ({ ok: true, message: "Done." })) => {
    const { createAutomationLists } = await rendererModule<AutomationsModule>("workbench/reminders.ts");
    const calls: unknown[][] = [];
    const said: string[] = [];
    let reloads = 0;
    const record =
      (name: string) =>
      (...args: unknown[]) => {
        calls.push([name, ...args]);
        return answer();
      };
    const lists = createAutomationLists({
      everyday: {
        snoozeReminder: record("snooze"),
        deleteReminder: record("delete"),
        setOrderPaused: record("pause"),
        deleteOrder: record("delete-order"),
      },
      setStatus: (message: string) => said.push(message),
      reload: async () => {
        reloads += 1;
      },
    });
    appended(lists.root);
    return { lists, calls, said, reloads: () => reloads };
  };
  const row = (id: string): HTMLElementLike => {
    const found = page.root.querySelector(`[data-id="${id}"]`);
    if (!found) throw new Error(`no row ${id}`);
    return found;
  };

  it("snoozes and deletes a reminder, asking first only for what is gone", async () => {
    const { lists, calls, said, reloads } = await open();
    lists.update(reminders, orders);
    expect(row("r2").textContent).toContain("Every day, next");
    buttonNamed(row("r1"), "1 hour later").click();
    await settled();
    expect(calls).toEqual([["snooze", "r1", "1h"]]);
    expect(said).toEqual(["Done."]);
    expect(reloads()).toBe(1);

    buttonNamed(row("r2"), "Delete").click();
    expect(calls).toHaveLength(1);
    expect(row("r2").querySelector(".confirm")?.textContent).toContain("not say it on any day");
    const [, yes] = row("r2").querySelector(".confirm")?.querySelectorAll("button") ?? [];
    yes?.click();
    await settled();
    expect(calls[1]).toEqual(["delete", "r2"]);
  });

  it("says at what time a daily one comes, also while it is put off once", async () => {
    const { lists } = await open();
    const daily = (dueAt: string): ReminderList => ({
      ok: true,
      reminders: [{ id: "r2", text: "Water the plants", dueAt, daily: true, usualTime: "18:00" }],
    });
    const at = (hour: number, minute: number): string =>
      new Date(2126, 11, 1, hour, minute).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    lists.update(daily(new Date(2126, 11, 1, 18, 0).toISOString()), orders);
    expect(row("r2").textContent).toContain(`Every day at ${at(18, 0)}, next`);
    lists.update(daily(new Date(2126, 11, 1, 18, 10).toISOString()), orders);
    expect(row("r2").textContent).toContain(`Every day at ${at(18, 0)}, next`);
    expect(row("r2").textContent).toContain(at(18, 10));
  });

  it("calls tomorrow today once it is, though nothing about the reminder or the watch changed", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2126, 10, 30, 22, 0) });
    const { lists } = await open();
    const tomorrow = new Date(2126, 11, 1, 9, 0).toISOString();
    const one: ReminderList = {
      ok: true,
      reminders: [{ id: "r1", text: "Call the fitter", dueAt: tomorrow, daily: false }],
    };
    const [watch] = orders.orders;
    if (!watch) throw new Error("no watch");
    const ends: OrderList = { ok: true, orders: [{ ...watch, endsAt: tomorrow }] };
    lists.update(one, ends);
    const before = row("r1");
    expect(before.textContent).toContain("Tomorrow, ");
    expect(row("o1").textContent).toContain("Ends tomorrow, ");
    lists.update(one, ends);
    expect(row("r1"), "the same words, the same row").toBe(before);
    vi.setSystemTime(new Date(2126, 11, 1, 7, 0));
    lists.update(one, ends);
    expect(row("r1").textContent).toContain("Today, ");
    expect(row("o1").textContent).toContain("Ends today, ");
  });

  it("works out times only for rows it draws, also with 2,000 reminders", async () => {
    const { lists } = await open();
    const many = Array.from({ length: 2_000 }, (_, at) => ({
      id: `m${at}`,
      text: `Water plant ${at}`,
      dueAt: new Date(Date.now() + 3_600_000 + at * 60_000).toISOString(),
      daily: false,
    }));
    const clock = vi.spyOn(Date.prototype, "toLocaleTimeString");
    try {
      lists.update({ ok: true, reminders: many }, { ok: true, orders: [] });
      expect(page.root.querySelectorAll(".row")).toHaveLength(60);
      expect(clock.mock.calls.length).toBe(60);
      clock.mockClear();
      lists.update({ ok: true, reminders: many.slice(1) }, { ok: true, orders: [] });
      expect(clock.mock.calls.length, "one was said, and one more comes into view").toBe(1);
      lists.update({ ok: true, reminders: many.slice(1) }, { ok: true, orders: [] });
      expect(clock.mock.calls.length, "nothing changed").toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps the question about a reminder while the list changes around it", async () => {
    const { lists, calls } = await open();
    lists.update(reminders, orders);
    const asked = row("r1");
    buttonNamed(asked, "Delete").click();
    lists.update({ ok: true, reminders: [...reminders.reminders].reverse() }, orders);
    expect(row("r1")).toBe(asked);
    expect(asked.querySelector(".confirm")).not.toBeNull();
    expect(active()?.textContent).toBe("Keep it");
    active()?.click();
    expect(asked.querySelector(".confirm")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("reads each watch as a sentence, pauses it and lets it go on", async () => {
    const { lists, calls } = await open();
    lists.update(reminders, orders);
    expect(row("o1").textContent).toContain("Every 30 minutes she runs df -h");
    buttonNamed(row("o1"), "Pause").click();
    await settled();
    expect(row("o2").textContent).toContain("Paused.");
    buttonNamed(row("o2"), "Go on").click();
    await settled();
    expect(calls).toEqual([
      ["pause", "o1", true],
      ["pause", "o2", false],
    ]);
  });

  it("tells loading, nothing there and not readable apart", async () => {
    const { lists } = await open();
    lists.update(null, null);
    expect(page.root.querySelectorAll(".is-loading")).toHaveLength(2);
    lists.update({ ok: true, reminders: [] }, { ok: false, orders: [] });
    expect(page.root.textContent).toContain("Remind me at six to call my mother");
    expect(page.root.textContent).toContain("can't be read right now");
    expect(page.root.textContent).not.toContain("She watches nothing");
    // Neither of them happens while her background service is away: nothing is promised.
    lists.update({ ok: false, reminders: [] }, { ok: false, orders: [] });
    expect(page.root.textContent).toContain("she may not say them until this works again");
    expect(page.root.textContent).toContain("she may not look until this works again");
  });

  it("says so when a press did not get through", async () => {
    const { lists, said } = await open(async () => Promise.reject(new Error("gone")));
    lists.update(reminders, orders);
    buttonNamed(row("r1"), "10 minutes later").click();
    await settled();
    expect(said).toEqual(["That did not get through. Try again."]);
  });
});

interface ActivityModule {
  createActivityView(
    host: HTMLElementLike,
    handlers: Record<string, unknown>,
  ): { expert: HTMLElementLike; reload(): Promise<void>; renew(): Promise<void> };
}

describe("the Activity page", () => {
  const entry = (key: string, patch: Partial<ActivityEntry> = {}): ActivityEntry => ({
    key,
    at: new Date().toISOString(),
    tool: "write_file",
    detail: `/home/me/${key}.txt`,
    outcome: "done",
    asked: false,
    by: "her",
    ...patch,
  });
  const open = async (read: (limit: number) => ActivityPage) => {
    const { createActivityView } = await rendererModule<ActivityModule>("workbench/activity.ts");
    const undone: string[] = [];
    const said: string[] = [];
    const view = createActivityView(page.root, {
      everyday: {
        listActivity: async (limit: number) => read(limit),
        undoActivity: async (id: string) => {
          undone.push(id);
          return { ok: true, message: "Put back." };
        },
        undoingActivity: async () => ({ ok: false, message: "" }),
      },
      setStatus: (message: string) => said.push(message),
    });
    await view.reload();
    return { view, undone, said };
  };
  const rows = (): HTMLElementLike[] => [...page.root.querySelectorAll(".activity")];

  it("reads as sentences by day, and undoes only after asking", async () => {
    let entries = [
      entry("a", { undo: { id: "snap-a", state: "possible" } }),
      entry("b", { tool: "run_command", detail: "npm test", outcome: "failed" }),
      entry("c", { at: "2020-05-04T10:00:00.000Z", outcome: "declined", asked: true }),
    ];
    const { undone, said } = await open(() => ({ ok: true, entries, more: false }));
    expect([...page.root.querySelectorAll("h2")][0]?.textContent).toBe("Today");
    expect(page.root.querySelectorAll(".day")).toHaveLength(2);
    expect(rows()[0]?.textContent).toContain("Changed a file");
    expect(rows()[1]?.textContent).toContain("Tried to run a command");
    expect(rows()[1]?.textContent).toContain("It did not work");
    expect(rows()[2]?.textContent).toContain("You said no");

    const [first] = rows();
    if (!first) throw new Error("no row");
    buttonNamed(first, "Undo").click();
    expect(undone).toEqual([]);
    entries = [entry("a", { undo: { id: "snap-a", state: "undone" } }), ...entries.slice(1)];
    buttonNamed(first, "Undo it").click();
    await settled();
    expect(undone).toEqual(["snap-a"]);
    expect(said).toEqual(["Put back."]);
    expect(rows()[0]?.textContent).toContain("Taken back");
    expect(rows()[0]?.querySelector("button")).toBeNull();
  });

  it("still offers the rest of what was taken back only in part", async () => {
    const undo = { id: "snap-a", state: "partly" as const };
    const { undone } = await open(() => ({ ok: true, entries: [entry("a", { undo })], more: false }));
    const [row] = rows();
    if (!row) throw new Error("no row");
    expect(row.textContent).toContain("Taken back in part");
    buttonNamed(row, "Undo").click();
    buttonNamed(row, "Undo it").click();
    await settled();
    expect(undone).toEqual(["snap-a"]);
  });

  it("offers to finish an undo that was cut off, and nothing while one is at work", async () => {
    const entries = [
      entry("a", { undo: { id: "snap-a", state: "cutOff" } }),
      entry("b", { undo: { id: "snap-b", state: "underWay" } }),
    ];
    const { undone } = await open(() => ({ ok: true, entries, more: false }));
    const [cut, busy] = rows();
    if (!cut || !busy) throw new Error("no row");
    expect(cut.textContent).toContain("The undo was cut off. Press Undo again to finish it.");
    expect(busy.textContent).toContain("Being taken back right now");
    expect(busy.querySelector("button")).toBeNull();
    buttonNamed(cut, "Undo").click();
    buttonNamed(cut, "Undo it").click();
    await settled();
    expect(undone).toEqual(["snap-a"]);
  });

  it("says how far a long undo is while he waits for it, and then only how it ended", async () => {
    const { createActivityView } = await rendererModule<ActivityModule>("workbench/activity.ts");
    const said: string[] = [];
    let finish = (): void => undefined;
    const asked: string[] = [];
    const view = createActivityView(page.root, {
      everyday: {
        listActivity: async () => ({
          ok: true,
          entries: [entry("a", { undo: { id: "snap-a", state: "possible" } })],
          more: false,
        }),
        undoActivity: () =>
          new Promise((done) => {
            finish = () => done({ ok: true, message: "Put back." });
          }),
        undoingActivity: async (id: string) => {
          asked.push(id);
          return { ok: true, message: "Putting back 1,200 of 50,000" };
        },
      },
      setStatus: (message: string) => said.push(message),
    });
    await view.reload();
    const [row] = rows();
    if (!row) throw new Error("no row");
    buttonNamed(row, "Undo").click();
    buttonNamed(row, "Undo it").click();
    await vi.waitFor(() => expect(said).toEqual(["Putting back 1,200 of 50,000"]), 5_000);
    finish();
    await vi.waitFor(() => expect(said.at(-1)).toBe("Put back."));
    const times = asked.length;
    await new Promise((over) => setTimeout(over, 1_200));
    expect(asked).toEqual(Array.from({ length: times }, () => "snap-a"));
    expect(said.at(-1)).toBe("Put back.");
  });

  it("offers nothing more where the rest can never be put back", async () => {
    const entries = [
      entry("a", { undo: { id: "snap-a", state: "undoneInPart" } }),
      entry("b", { undo: { id: "snap-b", state: "possible" } }),
    ];
    await open(() => ({ ok: true, entries, more: false }));
    expect(rows()[0]?.textContent).toContain("Taken back in part");
    expect(rows()[0]?.querySelector("button")).toBeNull();
    const choose = page.root.querySelector("select");
    if (!choose) throw new Error("no choice");
    choose.value = "undo";
    choose.dispatchEvent(new page.win.Event("change", { bubbles: true }));
    await settled();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.querySelector("button")).not.toBeNull();
  });

  it("keeps the rows that did not change while new ones arrive", async () => {
    let entries = [entry("b")];
    const { view } = await open(() => ({ ok: true, entries, more: false }));
    const [before] = rows();
    entries = [entry("c"), ...entries];
    await view.reload();
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toBe(before);
  });

  it("says plainly that the record is empty or cannot be read, and tries again", async () => {
    let answer: ActivityPage = { ok: false, entries: [], more: false };
    await open(() => answer);
    expect(page.root.textContent).toContain("Her record can't be read right now");
    answer = { ok: true, entries: [], more: false };
    buttonNamed(page.root, "Try again").click();
    await settled();
    expect(page.root.textContent).toContain("Nothing yet");
  });

  it("asks for 2,000 entries in parts", async () => {
    const all = Array.from({ length: 2_000 }, (_, at) => entry(`e${at}`));
    const asked: number[] = [];
    await open((limit) => {
      asked.push(limit);
      return { ok: true, entries: all.slice(0, limit), more: limit < all.length };
    });
    expect(rows()).toHaveLength(100);
    buttonNamed(page.root, "Show earlier").click();
    await settled();
    expect(asked).toEqual([100, 200]);
    expect(rows()).toHaveLength(200);
  });
});

describe("a list that is drawn again", () => {
  interface DomModule {
    setChildren(parent: HTMLElementLike, next: readonly HTMLElementLike[]): void;
  }
  it("moves only what is out of place, so that nothing open or focused in the rest is disturbed", async () => {
    const { setChildren } = await rendererModule<DomModule>("workbench/dom.ts");
    const make = (name: string): HTMLElementLike => {
      const node = page.win.document.createElement("button");
      node.textContent = name;
      return node as unknown as HTMLElementLike;
    };
    const [a, b, c, d, fresh] = ["a", "b", "c", "d", "new"].map(make) as [
      HTMLElementLike, HTMLElementLike, HTMLElementLike, HTMLElementLike, HTMLElementLike,
    ];
    const put: string[] = [];
    const parent = page.root as unknown as { insertBefore(node: HTMLElementLike, at: unknown): unknown };
    const insertBefore = parent.insertBefore.bind(parent);
    parent.insertBefore = (node, at) => {
      put.push(node.textContent ?? "");
      return insertBefore(node, at);
    };
    const now = (): string => [...page.root.querySelectorAll("button")].map((node) => node.textContent).join("");
    setChildren(page.root, [a, b, c, d]);
    expect(now()).toBe("abcd");
    put.length = 0;
    c.focus();

    setChildren(page.root, [a, b, c, d]);
    setChildren(page.root, [fresh, a, b, c, d]);
    expect(put, "one came in on top").toEqual(["new"]);
    setChildren(page.root, [fresh, b, c, d]);
    expect(put, "one is gone").toEqual(["new"]);
    setChildren(page.root, [b, c, d, fresh]);
    expect(put, "one went down").toEqual(["new", "new"]);
    expect(now()).toBe("bcdnew");
    expect(active()).toBe(c);
    setChildren(page.root, [d, c, b]);
    expect(now()).toBe("dcb");
    expect(active(), "also when it had to move itself").toBe(c);
  });
});

describe("searching her record", () => {
  const all = Array.from({ length: 2_000 }, (_, at): ActivityEntry => ({
    key: String(2_000 - at),
    at: new Date(Date.UTC(2026, 11, 1) - at * 60_000).toISOString(),
    tool: "run_command",
    detail: at === 1_500 ? "tar -xf holiday.tar" : `ls folder-${at}`,
    outcome: at === 1_700 ? "failed" : "done",
    asked: false,
    by: "her",
  }));
  const open = async () => {
    const { createActivityView } = await rendererModule<ActivityModule>("workbench/activity.ts");
    const state = { all, asked: [] as number[], away: false, answers: [] as (() => void)[], slow: false };
    const view = createActivityView(page.root, {
      everyday: {
        listActivity: async (limit: number) => {
          state.asked.push(limit);
          if (state.slow) await new Promise<void>((answer) => state.answers.push(answer));
          if (state.away) throw new Error("gone");
          return { ok: true, entries: state.all.slice(0, limit), more: state.all.length > limit };
        },
        undoActivity: async () => ({ ok: true, message: "Put back." }),
      },
      setStatus: () => undefined,
    });
    await view.reload();
    const search = page.root.querySelector("input");
    if (!search) throw new Error("no search");
    return { view, state, search };
  };
  const rows = (): HTMLElementLike[] => [...page.root.querySelectorAll(".activity")];

  it("goes through all of it, and says that it is looking until it did", async () => {
    const { state, search } = await open();
    state.slow = true;
    typed(search, "holiday");
    expect(page.root.textContent).toContain("Looking through everything she did");
    expect(page.root.textContent).not.toContain("Nothing found");
    state.answers.shift()?.();
    await settled();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain("holiday.tar");
    typed(search, "no such thing");
    expect(page.root.textContent).toContain("Nothing found");
    expect(state.asked, "read once, however much he types").toEqual([100, 3_000]);

    typed(search, "");
    expect(rows(), "not two thousand rows at once").toHaveLength(100);
    buttonNamed(page.root, "Show earlier").click();
    expect(rows()).toHaveLength(200);
  });

  it("filters all of it too", async () => {
    await open();
    const choose = page.root.querySelector("select");
    if (!choose) throw new Error("no filter");
    choose.value = "problem";
    choose.dispatchEvent(new page.win.Event("change", { bubbles: true }));
    await settled();
    expect(rows()).toHaveLength(1);
  });

  it("does not call nothing found what it could not read", async () => {
    const { state, search } = await open();
    state.away = true;
    typed(search, "holiday");
    await settled();
    expect(page.root.textContent).toContain("Not found among the newest");
    expect(page.root.textContent).not.toContain("Nothing found");
    state.away = false;
    buttonNamed(page.root, "Try again").click();
    await settled();
    expect(rows()).toHaveLength(1);
  });

  it("reads only the newest after something new, and shows it with the rest", async () => {
    const { view, state, search } = await open();
    typed(search, "folder-1");
    await settled();
    const [first] = rows();
    state.all = [{ ...all[0], key: "2001", at: new Date(Date.UTC(2026, 11, 2)).toISOString(), detail: "ls folder-1-new" } as ActivityEntry, ...all];
    await view.renew();
    expect(state.asked).toEqual([100, 3_000, 100]);
    expect(rows()[0]?.textContent).toContain("folder-1-new");
    expect(rows()[1]).toBe(first);
    // Her service is away for a moment: what he found stays.
    state.away = true;
    await view.renew();
    await view.reload();
    expect(rows()[1]).toBe(first);
  });
});

describe("the words for what she did", () => {
  const words = (patch: Partial<ActivityEntry>) =>
    activityWords({ tool: "run_command", outcome: "done", asked: false, by: "her", ...patch });

  it("tells what was done from what was only wanted", () => {
    expect(words({}).title).toBe("Ran a command");
    expect(words({ outcome: "failed" })).toMatchObject({ title: "Tried to run a command", tone: "problem" });
    expect(words({ outcome: "declined", asked: true })).toEqual({
      title: "Wanted to run a command",
      result: "You said no",
      tone: "calm",
    });
    expect(words({ asked: true }).result).toBe("You allowed it");
    expect(words({ by: "user" }).title).toBe("You: run a command");
    expect(words({ dryRun: true }).result).toContain("nothing was changed");
  });

  it("names a tool it does not know instead of hiding it", () => {
    expect(words({ tool: "make_tea" }).title).toBe("Used make tea");
  });
});
