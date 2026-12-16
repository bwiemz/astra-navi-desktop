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

function openSandcheckbox(): Sandbox {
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
  const box = openSandcheckbox();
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
