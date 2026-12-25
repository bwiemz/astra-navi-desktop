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
  openTestPage,
  rendererModule,
  type HTMLElementLike,
  type TestPage,
} from "./helpers/workbenchDom.ts";

let page: TestPage;
beforeEach(() => {
  page = openTestPage();
});
afterEach(() => page.close());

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
    handlers: Record<string, (...args: never[]) => Promise<void>>,
  ): void;
}

describe("the Memory page", () => {
  const open = async (first: readonly MemoryInspectorItem[]) => {
    const { renderMemoryPanel, FORGET_NOTE_WORDS } =
      await rendererModule<MemoryModule>("mission-control/memory.ts");
    const calls: unknown[][] = [];
    const record =
      (name: string) =>
      async (...args: unknown[]): Promise<void> => {
        calls.push([name, ...args]);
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

  it("corrects a note in place, and a live update does not take his words", async () => {
    const { calls, draw } = await open([note("a"), note("b")]);
    const [first] = rows();
    if (!first) throw new Error("no row");
    buttonNamed(first, "Correct").click();
    const field = first.querySelector("textarea");
    if (!field) throw new Error("no field");
    expect(active()).toBe(field);
    typed(field, "Better words");
    draw([note("a"), note("b"), note("c")]);
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe("Better words");
    buttonNamed(first, "Save").click();
    await settled();
    expect(calls).toEqual([["upsert", { id: "a", kind: "fact", text: "Better words" }]]);

    // Once he has left the field, the page catches up.
    vi.useFakeTimers();
    try {
      field.blur();
      vi.advanceTimersByTime(400);
      expect(rows()).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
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
    expect(row("r2").textContent).toContain("Every day at");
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
  ): { expert: HTMLElementLike; reload(): Promise<void> };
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
