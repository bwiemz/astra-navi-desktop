import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import type { DesktopLayout, WindowDetail } from "../src/core/desktop.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { AntiCheatBoundaryGuard } from "../src/core/antiCheatGuard.ts";
import { readBrowserTab } from "../src/core/directHands.ts";
import { GuidedCoach } from "../src/core/guidedCoach.ts";
import { NoSuchControl, SeveralControls, type Hands } from "../src/core/hands.ts";
import { createHandsTools, type HandsServices } from "../src/core/handsTools.ts";
import { forgetListed } from "../src/core/operateRules.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import { SemanticResolver } from "../src/core/semanticBridge.ts";
import type { Sight } from "../src/core/sight.ts";
import { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { createDaemonGuiStateObserver, WorkflowRunner } from "../src/core/workflowRunner.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import { announceHostSkip, hostToolRequired } from "./helpers/hostTools.ts";
import { testLimit } from "./helpers/testLimit.ts";

// Every listing of a window renumbers the one numbered list the hands helper keeps (hands.py
// replaces it on each `controls()`), and the helper presses by its own last list. A number she
// was shown only still means what she was shown while no other listing has been made since.
// These tests make each listing she is not shown, and check that a number she holds from before
// is then refused with "list again" and nothing is pressed or filled.

// The window manager is stood in for; matching windows by name stays real.
const desk = vi.hoisted(() => ({
  desktopLayout: vi.fn(),
  windowAt: vi.fn(),
  actOnWindow: vi.fn(),
  readClipboard: vi.fn(),
  writeClipboard: vi.fn(),
  rehearsing: vi.fn(),
}));
vi.mock("../src/core/desktop.ts", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...desk,
}));

const SCRIPTS = "/tmp/astra-unshown-listings-scripts";
const OWN = ["ai-chan-desktop"];

const mail: WindowDetail = {
  id: "{mail}",
  app: "firefox",
  title: "Inbox — Mozilla Firefox",
  active: true,
  minimized: false,
  pid: 5151,
  fullScreen: false,
  dialog: false,
  order: 5,
  x: 100,
  y: 100,
  width: 800,
  height: 600,
};
const hers: WindowDetail = {
  ...mail,
  id: "{me}",
  app: "ai-chan-desktop",
  title: "AI-chan Desktop",
  active: false,
  pid: 7,
  order: 9,
  x: 1700,
  y: 550,
  width: 280,
  height: 430,
};
const LAYOUT: DesktopLayout = { windows: [mail, hers], width: 2000, height: 1000 };
/** Another window of the same browser: one program, so one list in the helper for both. */
const calendar: WindowDetail = {
  ...mail,
  id: "{calendar}",
  title: "Calendar — Mozilla Firefox",
  active: false,
  order: 4,
};

/** One control in the window, as the helper sees it: two of them share a name. */
interface Node {
  id: string;
  kind: string;
  name: string;
}
const reply: Node = { id: "reply", kind: "button", name: "Reply" };
const archiveTop: Node = { id: "archive-top", kind: "button", name: "Archive" };
const archiveRow: Node = { id: "archive-row", kind: "button", name: "Archive" };
const field: Node = { id: "search", kind: "entry", name: "Search mail" };

/**
 * The hands helper, numbering as hands.py does: each listing replaces its one list, and a number
 * stands for the node at that place in its last list, for the same program, when the name given
 * with it (if any) is that node's.
 */
function fakeHelper(nodesNow: (title?: string) => readonly Node[]) {
  let listed = new Map<number, Node>();
  let listedPid = -1;
  const pressed: string[] = [];
  const filled: string[] = [];
  const pick = (
    where: { pid: number },
    control: { name?: string; which?: number },
    fields: boolean,
  ): Node => {
    if (control.which !== undefined) {
      const node = listedPid === where.pid ? listed.get(control.which) : undefined;
      const sameName =
        node !== undefined && node.name.toLowerCase() === (control.name ?? "").toLowerCase();
      if (node && (!control.name || sameName)) return node;
      if (!control.name) throw new NoSuchControl("NOMATCH");
    }
    const exact = nodesNow().filter(
      (node) =>
        node.name.toLowerCase() === (control.name ?? "").toLowerCase() &&
        (node.kind === "entry") === fields,
    );
    if (exact.length === 1 && exact[0]) return exact[0];
    if (exact.length === 0) throw new NoSuchControl("NOMATCH");
    listed = new Map(exact.map((node, index) => [index + 1, node]));
    listedPid = where.pid;
    throw new SeveralControls(
      exact.map((node, index) => ({ n: index + 1, kind: node.kind, name: node.name })),
      true,
    );
  };
  return {
    pressed,
    filled,
    controls: vi.fn((where: { pid: number; title: string }, words = "") => {
      const wanted = words.trim().toLowerCase();
      const nodes = nodesNow(where.title).filter(
        (node) => !wanted || node.name.toLowerCase().includes(wanted),
      );
      listed = new Map(nodes.map((node, index) => [index + 1, node]));
      listedPid = where.pid;
      return Promise.resolve({
        window: where.title,
        controls: nodes.map((node, index) => ({ n: index + 1, kind: node.kind, name: node.name })),
        more: 0,
        text: [],
      });
    }),
    press: vi.fn((where: { pid: number }, control: { name?: string; which?: number }) => {
      const node = pick(where, control, false);
      pressed.push(node.id);
      return Promise.resolve({ kind: node.kind, name: node.name });
    }),
    fill: vi.fn(
      (where: { pid: number }, control: { name?: string; which?: number }, text: string) => {
        const node = pick(where, control, true);
        filled.push(`${node.id}=${text}`);
        return Promise.resolve({ field: node.name, now: text });
      },
    ),
    pointer: vi.fn(() => Promise.resolve()),
    scroll: vi.fn(() => Promise.resolve()),
    keys: vi.fn(() => Promise.resolve()),
    type: vi.fn(() => Promise.resolve()),
  };
}
type Helper = ReturnType<typeof fakeHelper>;

function hostFor(): ToolHost {
  return {
    policy: () => ({
      workspace: SCRIPTS,
      home: SCRIPTS,
      readOutsideText: false,
      windows: async () => ((await desk.desktopLayout(SCRIPTS)) as DesktopLayout).windows,
      ownApps: OWN,
    }),
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    audit: () => undefined,
    ask: () => Promise.resolve(true),
    step: () => 0,
  };
}

/** A platform adapter whose accessibility tree is the helper, as the daemon's is. */
function adapterOver(helper: Helper): PlatformAdapter {
  return {
    windowManager: {
      layout: () => Promise.resolve(LAYOUT),
      windowAt: () => Promise.resolve({ id: mail.id, app: mail.app, title: mail.title }),
      act: () => Promise.resolve(true),
    },
    accessibilityTree: { controls: helper.controls, press: helper.press, fill: helper.fill },
    inputInjector: {
      pointer: helper.pointer,
      scroll: helper.scroll,
      keys: helper.keys,
      type: helper.type,
    },
  } as unknown as PlatformAdapter;
}

/** Her operate tool, driven along on a stepped clock (it waits real moments for windows). */
function operateWith(services: Omit<Partial<HandsServices>, "hands"> & { hands: Helper }) {
  const tools = createHandsTools(hostFor(), {
    scriptDir: SCRIPTS,
    ownApps: OWN,
    ...services,
    hands: services.hands as unknown as Hands,
  });
  const handler = tools[TOOLS.operate]?.handler as (
    input: Record<string, unknown>,
  ) => Promise<string>;
  return async (input: Record<string, unknown>): Promise<string> => {
    vi.useFakeTimers();
    try {
      let result: string | undefined;
      let failure: unknown;
      let done = false;
      handler(input).then(
        (value) => {
          result = value;
          done = true;
        },
        (error: unknown) => {
          failure = error;
          done = true;
        },
      );
      for (let turn = 0; turn < 200 && !done; turn++) await vi.advanceTimersByTimeAsync(100);
      if (failure !== undefined) throw failure instanceof Error ? failure : new Error("rejected");
      if (result === undefined) throw new Error("the tool never answered");
      return result;
    } finally {
      vi.useRealTimers();
    }
  };
}

const LIST_AGAIN =
  /^No control matches: there is no number 3 in the last list for that window\. List its controls again\.$/;

/** Shows her the window's numbered list: 1 Reply, 2 Archive (top), 3 Archive (row). */
async function showList(
  operate: (input: Record<string, unknown>) => Promise<string>,
): Promise<void> {
  const shown = await operate({ action: "controls", window: "firefox" });
  expect(shown).toContain('3. button "Archive"');
}

/** After a listing she was not shown, number 3 from her list is refused and nothing is pressed. */
async function expectListAgain(
  operate: (input: Record<string, unknown>) => Promise<string>,
  helper: Helper,
): Promise<void> {
  expect(await operate({ action: "press", window: "firefox", which: 3 })).toMatch(LIST_AGAIN);
  // With the name too, the number is refused just the same: the helper would press its own #3.
  expect(await operate({ action: "press", window: "firefox", name: "Archive", which: 3 })).toMatch(
    LIST_AGAIN,
  );
  expect(helper.press).not.toHaveBeenCalled();
  expect(helper.pressed).toEqual([]);
}

let tempDirs: string[] = [];

beforeEach(() => {
  // What she was shown is kept for the whole process: each test starts with nothing shown.
  forgetListed();
  for (const stub of Object.values(desk)) stub.mockReset();
  desk.desktopLayout.mockResolvedValue(LAYOUT);
  desk.actOnWindow.mockResolvedValue(true);
  desk.windowAt.mockResolvedValue({ id: mail.id, app: mail.app, title: mail.title });
  desk.rehearsing.mockReturnValue(false);
});
afterEach(async () => {
  vi.useRealTimers();
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("a listing she is not shown forgets the numbers she was shown", () => {
  it("look_at_screen's Set-of-Mark listing", async () => {
    const helper = fakeHelper(() => [reply, archiveTop, archiveRow]);
    const operate = operateWith({ hands: helper });
    await showList(operate);

    const look = createDesktopTools(hostFor(), {
      sight: {
        lookAtWindowWithSom: vi.fn(() =>
          Promise.resolve({ description: "A mail inbox.", text: "", marks: [] }),
        ),
        lookAtScreen: vi.fn(),
      } as unknown as Sight,
      hands: helper as unknown as Hands,
      ownApps: OWN,
      scriptDir: SCRIPTS,
    })[TOOLS.lookAtScreen] as unknown as { handler(input: { window?: string }): Promise<string> };
    expect(await look.handler({ window: "firefox" })).toContain("A mail inbox.");
    expect(helper.controls).toHaveBeenCalledTimes(2);

    await expectListAgain(operate, helper);
  });

  it("look_at_screen's accessibility reading when it finds nothing to show", async () => {
    let nodes: readonly Node[] = [reply, archiveTop, archiveRow];
    const helper = fakeHelper(() => nodes);
    const operate = operateWith({ hands: helper });
    await showList(operate);

    // The page went blank to the accessibility tree: the listing is empty, and she is shown a picture.
    nodes = [];
    const look = createDesktopTools(hostFor(), {
      sight: {
        lookAtScreen: vi.fn(() => Promise.resolve({ description: "A blank page.", text: "" })),
      } as unknown as Sight,
      hands: helper as unknown as Hands,
      semanticResolver: new SemanticResolver(),
      ownApps: OWN,
      scriptDir: SCRIPTS,
    })[TOOLS.lookAtScreen] as unknown as { handler(input: { window?: string }): Promise<string> };
    expect(await look.handler({ window: "firefox" })).toContain("A blank page.");
    expect(helper.controls).toHaveBeenCalledTimes(2);

    nodes = [reply, archiveTop, archiveRow];
    await expectListAgain(operate, helper);
  });

  it("the browser-tab read", async () => {
    const helper = fakeHelper(() => [reply, archiveTop, archiveRow]);
    const operate = operateWith({ hands: helper });
    await showList(operate);

    const tab = await readBrowserTab({}, { scriptDir: SCRIPTS, hands: helper, ownApps: OWN });
    expect(tab.source).toBe("accessibility");
    expect(helper.controls).toHaveBeenCalledTimes(2);

    await expectListAgain(operate, helper);
  });

  it("the pointer's element lookup", async () => {
    const helper = fakeHelper(() => [reply, archiveTop, archiveRow]);
    const operate = operateWith({ hands: helper });
    await showList(operate);

    const binder = new SpatialContextBinder({
      platform: "linux",
      // The AT-SPI point script is not there, so the binder lists the window's controls instead.
      runner: () => Promise.reject(new Error("python3 is not here")),
      adapter: adapterOver(helper),
      getWindowAt: () =>
        Promise.resolve({ id: mail.id, app: mail.app, title: mail.title, pid: mail.pid }),
    });
    await binder.bindAt(300, 300);
    expect(helper.controls).toHaveBeenCalledTimes(2);

    await expectListAgain(operate, helper);
  });

  it("a saved task's pre-check", async () => {
    const helper = fakeHelper(() => [reply, archiveTop, archiveRow]);
    const operate = operateWith({ hands: helper });
    await showList(operate);

    const dataDir = await mkdtemp(join(tmpdir(), "astra-unshown-precheck-"));
    tempDirs.push(dataDir);
    const recorder = new WorkflowRecorder({ dataDir });
    await recorder.startRecording({
      name: "Archive the top mail",
      requiredCapabilities: ["ui.click"],
    });
    await recorder.recordStep({
      id: "press-archive",
      tier: "accessibility",
      tool: TOOLS.operate,
      action: "press",
      selector: { window: "Inbox", role: "button", name: "Reply" },
      preCheck: {
        kind: "selector_present",
        tier: "accessibility",
        selector: { window: "Inbox", role: "button", name: "Reply" },
      },
      capability: "ui.click",
    });
    const spec = await recorder.stopRecording();
    await recorder.save(spec);
    const runner = new WorkflowRunner({
      dataDir,
      recorder,
      getWindows: () =>
        Promise.resolve([
          { id: mail.id, app: mail.app, title: mail.title, pid: mail.pid, active: true },
        ]),
      accessibilityControls: (target, words) =>
        helper.controls({ pid: target.pid ?? 0, title: target.title ?? "" }, words),
      stepExecutor: () => Promise.resolve({ ok: true, output: "done" }),
      approveStep: () => true,
    });
    expect((await runner.execute(spec.id, {})).ok).toBe(true);
    expect(helper.controls).toHaveBeenCalledTimes(2);

    await expectListAgain(operate, helper);
  });

  it("the watch over a saved task's step (Vigil)", async () => {
    const helper = fakeHelper(() => [reply, archiveTop, archiveRow]);
    const operate = operateWith({ hands: helper });
    await showList(operate);

    const daemon = {
      getConfigStore: () => ({ value: { handsOff: false } }),
      isLocked: () => false,
      getPlatformAdapter: () => adapterOver(helper),
      getMemoryStore: () => null,
    } as unknown as AstraDaemon;
    const step = {
      id: "press-archive",
      tier: "accessibility" as const,
      capability: "ui_click" as const,
      action: "press",
      selector: { role: "button", name: "Reply" },
    };
    const seen = await createDaemonGuiStateObserver(daemon)({
      workflow: { id: "wf", slug: "wf", name: "WF", version: 1, steps: [step] } as never,
      step: step as never,
      stepIndex: 0,
    });
    expect(seen?.availableElements?.length).toBe(3);
    expect(helper.controls).toHaveBeenCalledTimes(2);

    await expectListAgain(operate, helper);
  });

  it("the visual grounder's listing when she clicks on words not on screen", async () => {
    const helper = fakeHelper(() => [reply, archiveTop, archiveRow]);
    const groundTargetInWindow = vi.fn(() => Promise.resolve({ grounded: false }));
    const operate = operateWith({
      hands: helper,
      sight: {
        findOnScreen: vi.fn(() => Promise.resolve([])),
        hasVisualGrounder: () => true,
        groundTargetInWindow,
      } as unknown as Sight,
    });
    await showList(operate);

    await operate({ action: "click", window: "firefox", name: "Snooze" });
    expect(groundTargetInWindow).toHaveBeenCalledTimes(1);
    expect(helper.controls).toHaveBeenCalledTimes(2);

    await expectListAgain(operate, helper);
  });

  it("a click's accessibility reading", async () => {
    const helper = fakeHelper(() => [reply, archiveTop, archiveRow]);
    const operate = operateWith({
      hands: helper,
      semanticResolver: new SemanticResolver(),
      sight: { findOnScreen: vi.fn(() => Promise.resolve([])) } as unknown as Sight,
    });
    await showList(operate);

    await operate({ action: "click", window: "firefox", name: "Snooze" });
    expect(helper.controls).toHaveBeenCalledTimes(2);

    await expectListAgain(operate, helper);
  });

  it("the listing a press by name makes first", async () => {
    const helper = fakeHelper(() => [reply, archiveTop, archiveRow]);
    const operate = operateWith({ hands: helper, adapter: adapterOver(helper) });
    await showList(operate);

    expect(await operate({ action: "press", window: "firefox", name: "Reply" })).toContain(
      'Pressed the button "Reply"',
    );
    expect(helper.pressed).toEqual(["reply"]);
    helper.press.mockClear();
    helper.pressed.length = 0;

    await expectListAgain(operate, helper);
  });

  it("the guided coach's lookup", async () => {
    const helper = fakeHelper(() => [reply, archiveTop, archiveRow]);
    const operate = operateWith({ hands: helper });
    await showList(operate);

    const coach = new GuidedCoach({
      antiCheatGuard: new AntiCheatBoundaryGuard(),
      semanticResolver: new SemanticResolver(),
      isHandsOff: () => false,
      platformAdapter: {
        platform: "linux",
        windowManager: { layout: () => Promise.resolve(LAYOUT) },
        accessibilityTree: { controls: helper.controls },
      } as unknown as PlatformAdapter,
    });
    try {
      await coach.start("Archive the top mail in Firefox");
    } finally {
      coach.dispose();
    }
    // The coach looks a step's target up in the window, once or more.
    expect(helper.controls.mock.calls.length).toBeGreaterThan(1);

    await expectListAgain(operate, helper);
  });
});

describe("a number goes by the list she was shown", () => {
  it("presses the control she was shown even after its namesake moved to that number", async () => {
    let nodes: readonly Node[] = [reply, archiveTop, archiveRow];
    const helper = fakeHelper(() => nodes);
    const operate = operateWith({ hands: helper, adapter: adapterOver(helper) });
    await showList(operate);

    // The mail list changed: the row's Archive now comes first and the top one is third.
    nodes = [archiveRow, reply, archiveTop];
    expect(await operate({ action: "press", window: "firefox", which: 3 })).toContain(
      'Pressed the button "Archive"',
    );
    // Number 3 was the row's Archive in the list she was shown. Nothing listed the window
    // again before the press, so the helper read the number against that list.
    expect(helper.pressed).toEqual(["archive-row"]);
    expect(helper.controls).toHaveBeenCalledTimes(1);
  });

  it("refuses a number given with a name it did not stand for", async () => {
    const helper = fakeHelper(() => [reply, archiveTop, archiveRow]);
    const operate = operateWith({ hands: helper });
    await showList(operate);

    expect(await operate({ action: "press", window: "firefox", name: "Reply", which: 3 })).toBe(
      'No control matches: number 3 in the last list for that window is not "Reply". List its controls again.',
    );
    expect(helper.press).not.toHaveBeenCalled();
  });

  it("fills nothing by a number when she was shown no list for that window", async () => {
    const helper = fakeHelper(() => [reply, field]);
    const operate = operateWith({ hands: helper });

    expect(await operate({ action: "fill", window: "firefox", which: 2, text: "invoices" })).toBe(
      "Nothing was filled in: there is no number 2 in the last list for that window. List its controls again.",
    );
    expect(helper.fill).not.toHaveBeenCalled();
  });

  it("fills the field she was shown by its number, giving the helper its name too", async () => {
    const helper = fakeHelper(() => [reply, field]);
    const operate = operateWith({ hands: helper });
    expect(await operate({ action: "controls", window: "firefox" })).toContain(
      '2. entry "Search mail"',
    );

    expect(
      await operate({ action: "fill", window: "firefox", which: 2, text: "invoices" }),
    ).toContain('Filled in the field "Search mail"');
    expect(helper.fill).toHaveBeenCalledWith(
      { pid: mail.pid, title: mail.title },
      { name: "Search mail", which: 2 },
      "invoices",
    );
    expect(helper.filled).toEqual(["search=invoices"]);
  });

  it("fills nothing by a number after a listing she was not shown", async () => {
    const helper = fakeHelper(() => [reply, field]);
    const operate = operateWith({ hands: helper });
    expect(await operate({ action: "controls", window: "firefox" })).toContain(
      '2. entry "Search mail"',
    );

    await readBrowserTab({}, { scriptDir: SCRIPTS, hands: helper, ownApps: OWN });
    expect(await operate({ action: "fill", window: "firefox", which: 2, text: "invoices" })).toBe(
      "Nothing was filled in: there is no number 2 in the last list for that window. List its controls again.",
    );
    expect(helper.fill).not.toHaveBeenCalled();
  });

  it("drops a window's list once she is shown another window's of the same program", async () => {
    desk.desktopLayout.mockResolvedValue({ ...LAYOUT, windows: [mail, calendar, hers] });
    const cal: readonly Node[] = [
      { id: "new-event", kind: "button", name: "New event" },
      { id: "today", kind: "button", name: "Today" },
      { id: "archive-calendar", kind: "button", name: "Archive" },
    ];
    const helper = fakeHelper((title) =>
      title === calendar.title ? cal : [reply, archiveTop, archiveRow],
    );
    const operate = operateWith({ hands: helper });
    await showList(operate);
    expect(await operate({ action: "controls", window: "calendar" })).toContain(
      '3. button "Archive"',
    );

    // The helper's one list is now the calendar's: its number 3 is the calendar's Archive.
    await expectListAgain(operate, helper);
  });
});

// hands.py is the Linux helper (it needs fcntl), so its own reading of a number is checked there.
const HANDS_PY = resolve(import.meta.dirname, "..", "hands", "hands.py");
const PYTHON_MISSING =
  process.platform === "linux" && spawnSync("python3", ["--version"]).status !== 0;
if (PYTHON_MISSING && !hostToolRequired()) {
  announceHostSkip("unshownListings", "python3 (to load hands.py) is not installed");
}

describe.skipIf(process.platform !== "linux" || (PYTHON_MISSING && !hostToolRequired()))(
  "hands.py reads a number against the name it showed",
  () => {
    it(
      "takes the number for a control whose long name the list cut short",
      () => {
        const script = [
          "import importlib.util, sys",
          'spec = importlib.util.spec_from_file_location("hands_under_test", sys.argv[1])',
          "hands = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(hands)",
          "class Node:",
          "    def __init__(self, name): self.name = name",
          "    def get_name(self): return self.name",
          "    def get_process_id(self): return 42",
          "class Walked(Exception): pass",
          "def walk(pid, title): raise Walked()",
          'long = "Re: " + "the quarterly numbers, once more " * 6',
          "row = Node(long)",
          "controls = hands.Controls()",
          "controls.listed = {7: row}",
          "controls.listed_pid = 42",
          "controls._open_window = walk",
          // The name sent back is the one the list showed: cut at 120 characters.
          'print("by number:", controls._find(42, "Inbox", long[:120], 7, False) is row)',
          "try:",
          '    controls._find(42, "Inbox", "Delete", 7, False)',
          '    print("another name: by number")',
          "except Walked:",
          '    print("another name: looked up by name")',
        ].join("\n");
        const ran = spawnSync("python3", ["-I", "-c", script, HANDS_PY], {
          encoding: "utf8",
          timeout: 20_000,
        });
        expect(ran.stdout.trim().split("\n"), ran.stderr).toEqual([
          "by number: True",
          "another name: looked up by name",
        ]);
        expect(ran.status).toBe(0);
      },
      // Starts python3, which loads PyGObject's AT-SPI bindings where they are installed.
      testLimit(20_000),
    );
  },
);
