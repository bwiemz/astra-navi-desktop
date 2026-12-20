import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SettingsBridge, SettingsView, StoryView } from "../src/shared/settings.ts";

interface PanelHandle {
  syncView: (v: SettingsView) => void;
  refresh: () => Promise<void>;
  unmount: () => void;
}
type MountPanel = (
  rootEl: unknown,
  bridge: SettingsBridge,
  opts?: Record<string, unknown>,
) => PanelHandle;

// Loaded by path, as tests/p3ControlCenterUi.test.ts does: the panel needs the DOM types, which this project lacks.
async function loadMount(): Promise<MountPanel> {
  const mod = (await import(
    /* @vite-ignore */ join(
      import.meta.dirname,
      "../src/renderer/src/settings/scrapbookTimelinePanel.ts",
    )
  )) as { mountScrapbookTimelinePanel: MountPanel };
  return mod.mountScrapbookTimelinePanel;
}

interface El {
  textContent: string | null;
  disabled: boolean;
  checked: boolean;
  value: string;
  maxLength: number;
  dispatchEvent: (e: unknown) => boolean;
  closest: (selector: string) => El | null;
  querySelector: (selector: string) => El | null;
  querySelectorAll: (selector: string) => ArrayLike<El>;
}

/** The first of a list; a test fails here, not on an undefined, if there is none. */
function first<T>(items: readonly T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error("expected at least one element");
  return item;
}

type StoryRow = Extract<StoryView, { kind: "story" }>;

interface Sandbox {
  window: Window;
  cleanup: () => void;
}

let sandbox: Sandbox | null = null;

function openSandbox(): Sandbox {
  const win = new Window({ url: "http://127.0.0.1/settings.html" });
  const target = globalThis as Record<string, unknown>;
  const keys = ["window", "document", "Event"] as const;
  const saved = keys.map((key) => ({
    key,
    had: Object.prototype.hasOwnProperty.call(target, key),
    value: target[key],
  }));
  target["window"] = win;
  target["document"] = win.document;
  target["Event"] = win.Event;
  return {
    window: win,
    cleanup: () => {
      for (const entry of saved) {
        if (entry.had) target[entry.key] = entry.value;
        else Reflect.deleteProperty(target, entry.key);
      }
      void win.happyDOM.close();
    },
  };
}

afterEach(() => {
  sandbox?.cleanup();
  sandbox = null;
});

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function story(over: Partial<StoryRow> = {}): StoryRow {
  return {
    kind: "story",
    id: "s1",
    savedAt: "2026-12-10T12:00:00.000Z",
    goal: "Get the Windows build passing",
    hard: { items: [], redForMs: 600_000, failedRuns: 2 },
    fix: "Pinned the toolchain to 1.80",
    steps: [
      { at: "2026-12-10T10:00:00.000Z", outcome: "failed", branch: "feat/alpha" },
      { at: "2026-12-10T11:30:00.000Z", outcome: "passed", branch: "feat/beta" },
    ],
    evidence: {
      project: "Astra",
      target: "windows",
      branch: "feat/beta",
      run: "r1",
      passedAt: "2026-12-10T11:30:00.000Z",
    },
    callbacksOff: false,
    callbacks: [],
    provenance: {} as StoryRow["provenance"],
    when: "When the Astra windows build fails with one of these errors again. The branch and the toolchain don't matter.",
    line: "CARD-LINE-NOT-FOR-SETTINGS",
    ...over,
  };
}

async function mount(
  rows: () => { stories: StoryView[]; readable: boolean },
  over: Partial<SettingsBridge> = {},
) {
  const box = openSandbox();
  sandbox = box;
  const root = box.window.document.createElement("div");
  sandbox.window.document.body.append(root);
  const bridge = {
    listStories: vi.fn(async () => rows()),
    editStory: vi.fn(async () => ({ ok: true })),
    setStoryCallbacks: vi.fn(async () => ({ ok: true })),
    deleteStory: vi.fn(async () => ({ deleted: true })),
    ...over,
  } as unknown as SettingsBridge;
  const handle = (await loadMount())(root, bridge, {});
  const section = (): El => root.querySelector("[data-section='stories']") as unknown as El;
  const buttons = (label: string): El[] =>
    Array.from(root.querySelectorAll("button")).filter(
      (b) => b.textContent === label,
    ) as unknown as El[];
  const fire = (target: El, type: string): void => {
    target.dispatchEvent(new box.window.Event(type));
  };
  const click = (b: El): void => fire(b, "click");
  return {
    root,
    bridge: bridge as SettingsBridge & Record<string, ReturnType<typeof vi.fn>>,
    handle,
    section,
    buttons,
    click,
    fire,
    win: box.window,
  };
}

describe("settings page: Stories", () => {
  it('stories show goal, fix or "What fixed it wasn\'t recorded", steps, date, branch and when-words', async () => {
    const t = await mount(() => ({
      stories: [story(), story({ id: "s2", fix: null, goal: "Second goal" })],
      readable: true,
    }));
    await t.handle.refresh();
    const text = t.section().textContent ?? "";
    expect(t.section().querySelector("h4")?.textContent).toBe("Stories");
    expect(text).toContain("Get the Windows build passing");
    expect(text).toContain("Pinned the toolchain to 1.80");
    expect(text).toContain("What fixed it wasn't recorded");
    expect(text).toContain("failed");
    expect(text).toContain("passed");
    expect(text).toContain("feat/alpha");
    expect(text).toContain("feat/beta");
    expect(text).toContain("When the Astra windows build fails with one of these errors again.");
    expect(text).not.toContain("CARD-LINE-NOT-FOR-SETTINGS");
    expect(t.section().querySelectorAll("li.story-row").length).toBe(2);
  });

  it("Edit saves goal and fix; clearing fix shows it wasn't recorded", async () => {
    let current = story();
    const t = await mount(() => ({ stories: [current], readable: true }), {
      editStory: vi.fn(async (_id: string, his: { goal?: string; fix?: string }) => {
        current = story({ goal: his.goal ?? "", fix: his.fix ? his.fix : null });
        return { ok: true };
      }),
    } as Partial<SettingsBridge>);
    await t.handle.refresh();
    t.click(first(t.buttons("Edit")));
    const inputs = t.section().querySelectorAll("input[type='text']");
    expect(inputs.length).toBe(2);
    const [goal, fix] = Array.from(inputs);
    if (!goal || !fix) throw new Error("expected goal and fix inputs");
    expect(goal.value).toBe("Get the Windows build passing");
    expect(fix.value).toBe("Pinned the toolchain to 1.80");
    expect(goal.maxLength).toBe(200);
    expect(fix.maxLength).toBe(200);
    goal.value = "New goal";
    fix.value = "";
    vi.mocked(t.bridge.listStories).mockClear();
    t.click(first(t.buttons("Save")));
    await flush();
    expect(t.bridge.editStory).toHaveBeenCalledWith("s1", { goal: "New goal", fix: "" });
    expect(t.bridge.listStories).toHaveBeenCalledTimes(1);
    expect(t.section().textContent).toContain("New goal");
    expect(t.section().textContent).toContain("What fixed it wasn't recorded");
    expect(t.section().textContent).toContain("Saved the story.");
    // Cancel restores the row without calling the bridge.
    t.click(first(t.buttons("Edit")));
    t.click(first(t.buttons("Cancel")));
    expect(t.section().querySelectorAll("input[type='text']").length).toBe(0);
    expect(t.bridge.editStory).toHaveBeenCalledTimes(1);
  });

  it("the callbacks switch turns a story's line off and on", async () => {
    let off = false;
    const t = await mount(() => ({ stories: [story({ callbacksOff: off })], readable: true }), {
      setStoryCallbacks: vi.fn(async (_id: string, on: boolean) => {
        off = !on;
        return { ok: true };
      }),
    } as Partial<SettingsBridge>);
    await t.handle.refresh();
    const checkbox = (): El => t.section().querySelector("input[type='checkbox']") as unknown as El;
    expect(t.section().textContent).toContain("Bring this up when it happens again");
    expect(checkbox().checked).toBe(true);
    checkbox().checked = false;
    t.fire(checkbox(), "change");
    await flush();
    expect(t.bridge.setStoryCallbacks).toHaveBeenLastCalledWith("s1", false);
    expect(checkbox().checked).toBe(false);
    checkbox().checked = true;
    t.fire(checkbox(), "change");
    await flush();
    expect(t.bridge.setStoryCallbacks).toHaveBeenLastCalledWith("s1", true);
    expect(checkbox().checked).toBe(true);
  });

  it("Delete removes the row", async () => {
    let rows = [story(), story({ id: "s2", goal: "Second goal" })];
    const t = await mount(() => ({ stories: rows, readable: true }), {
      deleteStory: vi.fn(async (id: string) => {
        rows = rows.filter((r) => r.id !== id);
        return { deleted: true };
      }),
    } as Partial<SettingsBridge>);
    await t.handle.refresh();
    t.click(first(t.buttons("Delete").filter((b) => b.closest("li.story-row"))));
    await flush();
    expect(t.bridge.deleteStory).toHaveBeenCalledWith("s1");
    expect(t.section().querySelectorAll("li.story-row").length).toBe(1);
    expect(t.section().textContent).not.toContain("Get the Windows build passing");
    expect(t.section().textContent).toContain("Deleted story.");
  });

  it("a locked store disables every button, as the scrapbook does", async () => {
    const t = await mount(() => ({
      stories: [story(), { kind: "unreadable", id: "u1", line: "x" }],
      readable: true,
    }));
    await t.handle.refresh();
    t.handle.syncView({ encryption: { locked: true } } as unknown as SettingsView);
    const controls = Array.from(t.section().querySelectorAll("button, input")) as unknown as El[];
    expect(controls.length).toBe(4);
    for (const c of controls) expect(c.disabled).toBe(true);
    t.click(first(t.buttons("Delete")));
    await flush();
    expect(t.bridge.deleteStory).not.toHaveBeenCalled();
  });

  it('an unreadable story shows "This story couldn\'t be read."', async () => {
    const t = await mount(() => ({
      stories: [{ kind: "unreadable", id: "u1", line: "SECRET-LINE" }],
      readable: true,
    }));
    await t.handle.refresh();
    expect(t.section().textContent).toContain("This story couldn't be read.");
    expect(t.section().textContent).not.toContain("SECRET-LINE");
    expect(t.buttons("Edit").length).toBe(0);
    t.click(first(t.buttons("Delete").filter((b) => b.closest("li.story-row"))));
    await flush();
    expect(t.bridge.deleteStory).toHaveBeenCalledWith("u1");
  });

  it("says so when there are no stories and when they could not be opened", async () => {
    let state = { stories: [] as StoryView[], readable: true };
    const t = await mount(() => state);
    await t.handle.refresh();
    expect(t.section().textContent).toContain("No stories yet.");
    state = { stories: [story()], readable: false };
    await t.handle.refresh();
    expect(t.section().textContent).toContain("Your stories couldn't be opened.");
    expect(t.section().querySelectorAll("li.story-row").length).toBe(0);
  });
});

describe("settings page: Stories, fix round 1", () => {
  const editInputs = (t: { section: () => El }): [El, El] => {
    const [goal, fix] = Array.from(t.section().querySelectorAll("input[type='text']"));
    if (!goal || !fix) throw new Error("expected goal and fix inputs");
    return [goal, fix];
  };
  const type = (t: { fire: (e: El, n: string) => void }, input: El, text: string): void => {
    input.value = text;
    t.fire(input, "input");
  };
  const unlockedView = {
    daysTogether: 1,
    encryption: { locked: false },
  } as unknown as SettingsView;

  it("a refused edit says it could not save, keeps the editor open and his words", async () => {
    const t = await mount(() => ({ stories: [story()], readable: true }), {
      editStory: vi.fn(async () => ({ ok: false })),
    } as Partial<SettingsBridge>);
    await t.handle.refresh();
    t.click(first(t.buttons("Edit")));
    const [goal, fix] = editInputs(t);
    type(t, goal, "My new goal");
    type(t, fix, "My new fix");
    t.click(first(t.buttons("Save")));
    await flush();
    expect(t.section().textContent).toContain("Could not save the story.");
    expect(t.section().textContent).not.toContain("Saved the story.");
    expect(t.section().querySelector(".p3-status-error")?.textContent).toBe(
      "Could not save the story.",
    );
    const [goal2, fix2] = editInputs(t);
    expect(goal2.value).toBe("My new goal");
    expect(fix2.value).toBe("My new fix");
  });

  it("a refused callbacks switch says it could not change that story", async () => {
    const t = await mount(() => ({ stories: [story()], readable: true }), {
      setStoryCallbacks: vi.fn(async () => ({ ok: false })),
    } as Partial<SettingsBridge>);
    await t.handle.refresh();
    const box = t.section().querySelector("input[type='checkbox']") as unknown as El;
    box.checked = false;
    t.fire(box, "change");
    await flush();
    expect(t.section().querySelector(".p3-status-error")?.textContent).toBe(
      "Could not change that story.",
    );
    const after = t.section().querySelector("input[type='checkbox']") as unknown as El;
    expect(after.checked).toBe(true);
  });

  it("a redraw like a window focus keeps what he typed and the focused input", async () => {
    const t = await mount(() => ({ stories: [story()], readable: true }));
    await t.handle.refresh();
    t.click(first(t.buttons("Edit")));
    const [goal, fix] = editInputs(t);
    type(t, goal, "Typed goal");
    type(t, fix, "Typed fix");
    (fix as unknown as { focus: () => void }).focus();
    t.handle.syncView(unlockedView);
    const [goal2, fix2] = editInputs(t);
    expect(goal2.value).toBe("Typed goal");
    expect(fix2.value).toBe("Typed fix");
    expect(t.win.document.activeElement).toBe(fix2);
  });

  it("another row's switch does not end the edit of this row", async () => {
    const t = await mount(() => ({
      stories: [story(), story({ id: "s2", goal: "Second goal" })],
      readable: true,
    }));
    await t.handle.refresh();
    t.click(first(t.buttons("Edit")));
    const [goal] = editInputs(t);
    type(t, goal, "Half typed");
    const boxes = Array.from(t.section().querySelectorAll("input[type='checkbox']"));
    const other = first(boxes);
    other.checked = false;
    t.fire(other, "change");
    await flush();
    expect(vi.mocked(t.bridge.setStoryCallbacks)).toHaveBeenCalledWith("s2", false);
    expect(editInputs(t)[0].value).toBe("Half typed");
  });

  it("Cancel, then Edit again, shows the stored values and not the old draft", async () => {
    const t = await mount(() => ({ stories: [story()], readable: true }));
    await t.handle.refresh();
    t.click(first(t.buttons("Edit")));
    type(t, editInputs(t)[0], "Abandoned words");
    t.click(first(t.buttons("Cancel")));
    t.click(first(t.buttons("Edit")));
    expect(editInputs(t)[0].value).toBe("Get the Windows build passing");
  });
});

/** A time as the panel shows it: his local time. */
function localTime(at: string): string {
  return new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Each `.p3-item-meta` line of the row for story `id`, in order. */
function metaLines(section: El, id: string): string[] {
  const row = Array.from(section.querySelectorAll("li.story-row")).find((li) =>
    (li.textContent ?? "").includes(`goal of ${id}`),
  );
  if (!row) throw new Error(`no row for ${id}`);
  return Array.from(row.querySelectorAll(".p3-item-meta")).map((meta) => meta.textContent ?? "");
}

describe("settings page: Stories, final fix wave", () => {
  // R68, pins storyRow in scrapbookTimelinePanel.ts: a branch the watch didn't know is no name.
  it('a placeholder branch is not shown in the steps or after "Saved"; a real one is', async () => {
    const FAILED_AT = "2026-12-10T10:00:00.000Z";
    const PASSED_AT = "2026-12-10T11:30:00.000Z";
    const SAVED_AT = "2026-12-10T12:00:00.000Z";
    const withBranch = (id: string, branch: string): StoryRow =>
      story({
        id,
        goal: `goal of ${id}`,
        savedAt: SAVED_AT,
        steps: [
          { at: FAILED_AT, outcome: "failed", branch },
          { at: PASSED_AT, outcome: "passed", branch },
        ],
        evidence: { ...story().evidence, branch },
      });
    const placeholders = ["-", "unknown", "historical_mismatch"];
    const t = await mount(() => ({
      stories: [
        ...placeholders.map((branch, n) => withBranch(`p${n}`, branch)),
        withBranch("real", "feat/beta"),
      ],
      readable: true,
    }));
    await t.handle.refresh();

    for (const n of placeholders.keys()) {
      expect(metaLines(t.section(), `p${n}`).slice(0, 3)).toEqual([
        `${localTime(FAILED_AT)} failed`,
        `${localTime(PASSED_AT)} passed`,
        `Saved ${localTime(SAVED_AT)}`,
      ]);
    }
    expect(metaLines(t.section(), "real").slice(0, 3)).toEqual([
      `${localTime(FAILED_AT)} failed feat/beta`,
      `${localTime(PASSED_AT)} passed feat/beta`,
      `Saved ${localTime(SAVED_AT)} · feat/beta`,
    ]);
  });

  // R69, pins storyRow's list of `row.hard.items` in scrapbookTimelinePanel.ts, drawn with
  // storyCard.ts's `itemWords` and `placeOf`.
  it("a row lists its errors under the goal, code first, then the place", async () => {
    const items = [
      {
        code: "C2065",
        file: "Source/Inv.cpp",
        line: 142,
        column: 7,
        text: "'FInventorySlot': undeclared identifier",
      },
      { file: "Source/Bag.cpp", line: 9, text: "'Count': is not a member of 'FBag'" },
      { file: "Build.cs", text: "<b>no line</b> here" },
      { text: "Expected 3 slots, got 2" },
    ];
    const t = await mount(() => ({
      stories: [
        story({ id: "a", goal: "Same goal", fix: null, hard: { ...story().hard, items } }),
        story({
          id: "b",
          goal: "Same goal",
          fix: null,
          hard: { ...story().hard, items: [{ code: "LNK2019", text: "unresolved external" }] },
        }),
        { kind: "unreadable", id: "u1", line: "x" },
      ],
      readable: true,
    }));
    await t.handle.refresh();
    const rows = Array.from(t.section().querySelectorAll("li.story-row"));
    const listed = (row: El | undefined): string[][] =>
      Array.from(row?.querySelectorAll(".story-items > li") ?? []).map((li) => [
        li.querySelector(".story-item-text")?.textContent ?? "",
        li.querySelector(".story-item-location")?.textContent ?? "",
      ]);

    expect(listed(rows[0])).toEqual([
      ["C2065 'FInventorySlot': undeclared identifier", "Source/Inv.cpp:142:7"],
      ["'Count': is not a member of 'FBag'", "Source/Bag.cpp:9"],
      ["<b>no line</b> here", "Build.cs"],
      ["Expected 3 slots, got 2", ""],
    ]);
    expect(listed(rows[1])).toEqual([["LNK2019 unresolved external", ""]]);
    // Under the goal, and set as text.
    const list = rows[0]?.querySelector(".story-items") as unknown as {
      previousElementSibling: { textContent: string | null } | null;
    } | null;
    expect(list?.previousElementSibling?.textContent).toBe("Same goal");
    expect(t.section().querySelector("b")).toBeNull();
    // Two stories with one goal and no fix are told apart by their errors.
    expect(rows[0]?.textContent).not.toBe(rows[1]?.textContent);
    // An unreadable row is as it was.
    expect(rows[2]?.querySelector(".story-items")).toBeNull();
    expect(rows[2]?.textContent).toBe("This story couldn't be read.Delete");
  });

  // R72, pins the removal of loadStories' `typeof bridge.listStories` guard: the bridge's type
  // makes it required, and loadStories' own catch is what answers when it can't be called.
  it("a bridge whose list can't be called says the stories couldn't be opened", async () => {
    const t = await mount(() => ({ stories: [story()], readable: true }), {
      listStories: undefined,
    } as unknown as Partial<SettingsBridge>);
    await flush();
    expect(t.section().textContent).toContain("Your stories couldn't be opened.");
    expect(t.section().textContent).not.toContain("No stories yet.");
  });

  // R76, pins syncView's re-list in scrapbookTimelinePanel.ts: Clear Scrapbook (another panel)
  // and "Don't bring this up again" (her window) change the list behind this section.
  it("syncView lists the stories again, keeping his edit and its focus", async () => {
    let rows = [story(), story({ id: "s2", goal: "Second goal" })];
    const t = await mount(() => ({ stories: rows, readable: true }));
    await t.handle.refresh();
    expect(t.section().querySelectorAll("li.story-row").length).toBe(2);

    t.click(first(t.buttons("Edit")));
    const [goal, fix] = Array.from(t.section().querySelectorAll("input[type='text']"));
    if (!goal || !fix) throw new Error("expected goal and fix inputs");
    goal.value = "Typed goal";
    t.fire(goal, "input");
    (fix as unknown as { focus: () => void }).focus();

    rows = [story()];
    vi.mocked(t.bridge.listStories).mockClear();
    t.handle.syncView({
      daysTogether: 1,
      encryption: { locked: false },
    } as unknown as SettingsView);
    await flush();
    expect(t.bridge.listStories).toHaveBeenCalledTimes(1);
    expect(t.section().querySelectorAll("li.story-row").length).toBe(1);
    expect(t.section().textContent).not.toContain("Second goal");
    const [goal2, fix2] = Array.from(t.section().querySelectorAll("input[type='text']"));
    expect(goal2?.value).toBe("Typed goal");
    expect(t.win.document.activeElement).toBe(fix2);
  });
});
