/**
 * "These two" (8A), Part B: where a mark is on screen, and the highlight (spec §5, R77, R78). The
 * daemon is the real wiring over a stand-in desktop (helpers/theseTwoWiringRig.ts); the overlay is
 * the real coach overlay over a fake window; the page is coach.html in happy-dom. No window opens,
 * nothing is read off the accessibility bus, and the pointer is never touched.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SelectionRead, SelectionWhere } from "../src/core/platform/adapter.ts";
import { buildMarksRpcHandlers } from "../src/daemon/handlers/marksHandlers.ts";
import type { CoachBounds, CoachOverlayPayload } from "../src/core/guidedCoach.ts";
import {
  buildKwinCoachOverlayHelperScript,
  GuidedCoachOverlayWindow,
  type CoachOverlayWindowLike,
  type GuidedCoachOverlayWindowOptions,
  type MarksOverlayPayload,
  type MarksOverlayRender,
} from "../src/main/guidedCoachOverlay.ts";
import { relayBrainEvent, shownItem } from "../src/main/detailJumps.ts";
import { TheseTwoDesktop, type TheseTwoDesktopDeps } from "../src/main/theseTwoDesktop.ts";
import type { BrainEvent, MarksView, MarkView } from "../src/shared/ipc.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { T0, windowOf, wiringRig, type WiringRig } from "./helpers/theseTwoWiringRig.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const ROOT = join(import.meta.dirname, "..");
const cleanups: (() => unknown)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The rig's window (helpers/theseTwoWiringRig.ts `windowOf`): its frame and client origin. */
const FRAME = { x: 100, y: 50, width: 1200, height: 800 };
const CLIENT = { x: 100, y: 80 };
const DIGEST = "a".repeat(64);
const BOX = { x: 30, y: 200, width: 400, height: 18 };
const WHERE: SelectionWhere = {
  frame: "/org/a11y/atspi/accessible/7",
  spans: [{ path: [0, 2, 1], start: 4, end: 18 }],
  digest: DIGEST,
  box: BOX,
};
const ON_SCREEN = {
  x: BOX.x + CLIENT.x,
  y: BOX.y + CLIENT.y,
  width: BOX.width,
  height: BOX.height,
};

function readWhere(text: string, where: SelectionWhere = WHERE): SelectionRead {
  return {
    text,
    toolkit: "konsole",
    app: "konsole",
    pid: 4100,
    start: 4,
    end: 18,
    cut: false,
    where,
  };
}

/** A capture from Konsole, through the bus, with its place read at the same moment. */
async function markedRig(): Promise<WiringRig> {
  const r = wiringRig();
  r.selection.next = readWhere("WARNING: zebra stripes");
  await r.wiring.capture();
  r.extents.next = { digest: DIGEST, box: BOX };
  return r;
}

describe("where a mark is (marks.where)", () => {
  it(
    "a rect is verified only when the window kept its geometry and the range reads the same",
    async () => {
      const r = await markedRig();
      const mark = r.wiring.store.get("A");
      // At capture: the window's KWin frame, and the range's box moved by the client origin.
      expect(mark?.windowRect).toEqual(FRAME);
      expect(mark?.textRect).toEqual(ON_SCREEN);

      expect(await r.wiring.where("A")).toEqual({ rect: ON_SCREEN, verified: true });
      // Found again by the program's pid, its window's id and the object's path, with the offsets
      // the read used.
      expect(r.extents.calls).toEqual([{ pid: 4100, frame: WHERE.frame, spans: WHERE.spans }]);

      // The range reads otherwise now (he scrolled, or the log moved on): the frame, approximate.
      const frame = { rect: FRAME, verified: false };
      r.extents.next = { digest: "b".repeat(64), box: BOX };
      expect(await r.wiring.where("A")).toEqual(frame);
      // The same text, but its extents could not be read.
      r.extents.next = { digest: DIGEST, box: null };
      expect(await r.wiring.where("A")).toEqual(frame);
      // The object is not there any more, or the helper failed.
      r.extents.next = { none: "gone" };
      expect(await r.wiring.where("A")).toEqual(frame);
      r.extents.next = new Error("the helper died");
      expect(await r.wiring.where("A")).toEqual(frame);
      // A box that does not land inside the window is not claimed.
      r.extents.next = { digest: DIGEST, box: { x: 5000, y: 5000, width: 40, height: 18 } };
      expect(await r.wiring.where("A")).toEqual(frame);

      // The window moved: framed where it is now, and the range is not even read again.
      r.extents.next = { digest: DIGEST, box: BOX };
      const asked = r.extents.calls.length;
      r.front.window = { ...(r.front.window as NonNullable<typeof r.front.window>), x: 300 };
      expect(await r.wiring.where("A")).toEqual({ rect: { ...FRAME, x: 300 }, verified: false });
      expect(r.extents.calls).toHaveLength(asked);
      // Back where it was, reading the same: verified again.
      r.front.window = { ...(r.front.window as NonNullable<typeof r.front.window>), x: 100 };
      expect(await r.wiring.where("A")).toEqual({ rect: ON_SCREEN, verified: true });
    },
    testLimit(60_000),
  );

  it(
    "a mark from the clipboard, or with no place read, is only ever its window's frame",
    async () => {
      // Read over the bus, but with no place to find it again by (a cut read, a Chrome span too long).
      const r = wiringRig();
      r.selection.next = { ...readWhere("no place kept"), where: undefined };
      await r.wiring.capture();
      expect(r.wiring.store.get("A")?.textRect).toBeNull();
      r.extents.next = { digest: DIGEST, box: BOX };
      expect(await r.wiring.where("A")).toEqual({ rect: FRAME, verified: false });

      // Copied, then marked: the window it was copied from.
      const c = wiringRig();
      await c.wiring.capture();
      c.clip.current = "copied from a window the bus can't read";
      c.clock.now += 1_000;
      await c.wiring.capture();
      expect(c.wiring.store.get("A")?.route).toBe("clipboard");
      expect(await c.wiring.where("A")).toEqual({ rect: FRAME, verified: false });
      expect(r.extents.calls).toEqual([]);
      expect(c.extents.calls).toEqual([]);

      // No mark, or a window that is gone or minimized: nowhere to outline.
      expect(await c.wiring.where("B")).toBeNull();
      c.front.window = {
        ...(c.front.window as NonNullable<typeof c.front.window>),
        minimized: true,
      };
      expect(await c.wiring.where("A")).toBeNull();
      c.front.window = null;
      expect(await c.wiring.where("A")).toBeNull();
    },
    testLimit(60_000),
  );

  it(
    "what changes while the range is being read counts: a move, a new rule, a lock",
    async () => {
      const during = async (change: (r: WiringRig) => void): Promise<unknown> => {
        const r = await markedRig();
        r.extents.onRead = () => change(r);
        const answer = await r.wiring.where("A");
        expect(r.extents.calls).toHaveLength(1);
        // Asking is not using the marks, and it sends and says nothing.
        expect(r.logged).toHaveLength(1);
        return answer;
      };
      const front = (r: WiringRig) => r.front.window as NonNullable<typeof r.front.window>;
      expect(await during((r) => (r.front.window = { ...front(r), x: 300 }))).toEqual({
        rect: { ...FRAME, x: 300 },
        verified: false,
      });
      expect(await during((r) => (r.exclude.test = () => true))).toBeNull();
      expect(await during((r) => r.wiring.onLock())).toBeNull();
      expect(await during((r) => (r.lock.locked = true))).toBeNull();
      expect(await during((r) => void r.wiring.forget("A"))).toBeNull();
      expect(await during(() => undefined)).toEqual({ rect: ON_SCREEN, verified: true });
    },
    testLimit(60_000),
  );

  it(
    "text under another window is not claimed, and a window on another desktop gets no outline",
    async () => {
      const r = await markedRig();
      const marked = r.front.window as NonNullable<typeof r.front.window>;
      const other = { ...windowOf("firefox", "A diff", 5200), active: false };
      r.front.window = { ...marked, order: 4 };
      const verified = { rect: ON_SCREEN, verified: true };
      const frame = { rect: FRAME, verified: false };
      const asked = async (over: Partial<typeof other>): Promise<unknown> => {
        r.front.others = [{ ...other, ...over }];
        return r.wiring.where("A");
      };
      // B's window over A's: a box there would outline B's text, so only A's frame is given.
      expect(await asked({ order: 9 })).toEqual(frame);
      // With no word of which is on top, the same.
      expect(await asked({})).toEqual(frame);
      // Below it, beside it, minimized or on another desktop, it covers nothing.
      expect(await asked({ order: 2 })).toEqual(verified);
      expect(await asked({ order: 9, y: 400, height: 300 })).toEqual(verified);
      expect(await asked({ order: 9, minimized: true })).toEqual(verified);
      expect(await asked({ order: 9, elsewhere: true })).toEqual(verified);
      // Her own windows (her, and this very overlay over the whole screen) don't count.
      for (const app of ["astra-navi-desktop", "Astra Navi", "ai-chan-desktop"]) {
        expect(await asked({ order: 9, app })).toEqual(verified);
      }
      // The marked window itself is on another virtual desktop: nothing of it is on show.
      r.front.others = [];
      r.front.window = { ...marked, elsewhere: true };
      expect(await r.wiring.where("A")).toBeNull();
    },
    testLimit(60_000),
  );

  it(
    "an excluded window gets no highlight",
    async () => {
      const r = await markedRig();
      expect(await r.wiring.where("A")).toEqual({ rect: ON_SCREEN, verified: true });
      const asked = r.extents.calls.length;

      // He adds a rule covering that window: nothing to show, and its text is not read again.
      r.exclude.test = (target) => target.app === "org.kde.konsole";
      expect(await r.wiring.where("A")).toBeNull();
      // With no policy to ask, it fails closed.
      r.exclude.test = () => false;
      r.exclude.policy = false;
      expect(await r.wiring.where("A")).toBeNull();
      r.exclude.policy = true;
      // The same window now shows something private (a tab turned to his bank).
      r.front.window = {
        ...(r.front.window as NonNullable<typeof r.front.window>),
        title: "Online Banking — Konsole",
      };
      expect(await r.wiring.where("A")).toBeNull();
      expect(r.extents.calls).toHaveLength(asked);

      // Through the daemon's call, as desktop main asks it.
      const where = buildMarksRpcHandlers(r.wiring)["marks.where"];
      expect(where).toBeDefined();
      expect(await where?.({ label: "A" }, { emitEvent: () => undefined })).toBeNull();
      expect(() => where?.({ label: "C" }, { emitEvent: () => undefined })).toThrow(/label/);

      // The desktop shows nothing for a mark whose answer is null.
      const shown: (MarksOverlayPayload | null)[] = [];
      const desktop = new TheseTwoDesktop(
        deps({
          call: async (method) => (method === "marks.where" ? null : viewOf([markView("A")])),
          showMarks: async (payload) => {
            shown.push(payload);
            return payload !== null;
          },
        }),
      );
      desktop.onEvent(markedReply(["A"]));
      await settle();
      expect(shown.filter((p) => p !== null)).toEqual([]);
    },
    testLimit(60_000),
  );
});

/** Lets queued promises (the desktop's calls, the overlay's sends) land. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function markView(label: "A" | "B", over: Partial<MarkView> = {}): MarkView {
  return {
    label,
    source: "Konsole",
    route: "atspi",
    takenAt: T0,
    place: null,
    revision: null,
    preview: `what ${label} holds`,
    moreLines: 0,
    cut: false,
    stale: null,
    hidden: false,
    ...over,
  };
}

function viewOf(marks: MarkView[]): MarksView {
  return { marks, evidence: [], notice: null, awaitingCopy: false };
}

function markedReply(labels: ("A" | "B")[]): BrainEvent {
  return {
    type: "reply-start",
    marked: { marks: labels.map((label) => ({ label, place: null })), evidence: [] },
  };
}

function deps(over: Partial<TheseTwoDesktopDeps> = {}): TheseTwoDesktopDeps {
  return {
    platform: "linux",
    call: () => Promise.reject(new Error("no daemon here")),
    jumps: { issue: async (items) => items.map(shownItem) },
    toWindow: () => undefined,
    sayReadOut: () => undefined,
    readClipboard: () => Promise.reject(new Error("no clipboard here")),
    window: () => null,
    locked: () => false,
    ...over,
  };
}

interface OverlayRig {
  desktop: TheseTwoDesktop;
  shown: (MarksOverlayPayload | null)[];
  where: Record<string, unknown>;
  asked: string[];
  locked: { now: boolean };
}

/** Desktop main with the daemon's answers stood in for, and the overlay's calls recorded. */
function overlayRig(): OverlayRig {
  const rig: OverlayRig = {
    desktop: undefined as unknown as TheseTwoDesktop,
    shown: [],
    where: {
      A: { rect: FRAME, verified: false },
      B: { rect: ON_SCREEN, verified: true },
    },
    asked: [],
    locked: { now: false },
  };
  rig.desktop = new TheseTwoDesktop(
    deps({
      call: async (method, params = {}) => {
        if (method !== "marks.where") throw new Error(`no ${method} here`);
        const label = String(params["label"]);
        rig.asked.push(label);
        return rig.where[label] ?? null;
      },
      showMarks: async (payload) => {
        rig.shown.push(payload);
        return payload !== null;
      },
      locked: () => rig.locked.now,
    }),
  );
  return rig;
}

function lastShown(rig: OverlayRig): MarksOverlayPayload | null | undefined {
  return rig.shown[rig.shown.length - 1];
}

interface MockOverlayWindow extends CoachOverlayWindowLike {
  readonly ctorOptions: Record<string, unknown>;
  readonly sent: { channel: string; payload: unknown }[];
  ignoreMouse: { ignore: boolean; options?: { forward?: boolean } }[];
  showInactiveCalls: number;
  destroyed: boolean;
  emitReadyToShow(): void;
}

/** A window with no `show`, `focus` or `moveTop`: anything that tried to take focus would throw. */
function mockOverlayWindow(ctorOptions: Record<string, unknown>): MockOverlayWindow {
  const ready: (() => void)[] = [];
  const win: MockOverlayWindow = {
    ctorOptions,
    sent: [],
    ignoreMouse: [],
    showInactiveCalls: 0,
    destroyed: false,
    webContents: {
      send: (channel, payload) => void win.sent.push({ channel, payload }),
      setWindowOpenHandler: () => undefined,
      on: () => undefined,
    },
    isDestroyed: () => win.destroyed,
    setIgnoreMouseEvents: (ignore, options) => void win.ignoreMouse.push({ ignore, options }),
    setAlwaysOnTop: () => undefined,
    setVisibleOnAllWorkspaces: () => undefined,
    setBounds: () => undefined,
    setSize: () => undefined,
    getSize: () => [1920, 1080],
    setResizable: () => undefined,
    setMinimumSize: () => undefined,
    setMaximumSize: () => undefined,
    showInactive: () => void (win.showInactiveCalls += 1),
    hide: () => undefined,
    destroy: () => void (win.destroyed = true),
    once: (event, listener) => {
      if (event === "ready-to-show") ready.push(listener);
    },
    on: () => undefined,
    loadURL: () => undefined,
    emitReadyToShow: () => {
      for (const listener of ready.splice(0)) listener();
    },
  };
  return win;
}

function overlayWindow(over: Partial<GuidedCoachOverlayWindowOptions> = {}): {
  overlay: GuidedCoachOverlayWindow;
  windows: MockOverlayWindow[];
} {
  const windows: MockOverlayWindow[] = [];
  const overlay = new GuidedCoachOverlayWindow({
    appOrigin: "app://astra",
    linuxDesktopEnv: null,
    createWindow: (options) => {
      const win = mockOverlayWindow(options);
      windows.push(win);
      return win;
    },
    getTargetWorkArea: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
    registerIpcReady: () => undefined,
    ...over,
  });
  cleanups.push(() => void overlay.dispose());
  return { overlay, windows };
}

function marksSentTo(win: MockOverlayWindow): (MarksOverlayRender | null)[] {
  return win.sent
    .filter((m) => m.channel === "coach-overlay:marks")
    .map((m) => m.payload as MarksOverlayRender | null);
}

/** A practice's step (E1) as the coach sends it. */
function practiceStep(): CoachOverlayPayload {
  return {
    sessionId: "s1",
    active: true,
    stepIndex: 0,
    totalSteps: 2,
    label: "Export",
    title: "Export",
    instruction: "Press Export.",
    targetRect: null,
    windowTitle: null,
    targetVerified: false,
    highlight: null,
    ariaAnnouncement: "Step 1 of 2.",
    reanchorRequired: false,
    practice: { lessonId: "l1", name: "Export", say: "Your turn.", asking: "which-part" },
  };
}

interface MarksPage {
  render(render: MarksOverlayRender | null): void;
  outline(label: "A" | "B"): { verified: string; label: string; style: string } | null;
}

async function marksPage(): Promise<MarksPage> {
  const html = readFileSync(join(ROOT, "src/renderer/coach.html"), "utf8");
  const win = new Window({ url: "http://127.0.0.1/coach.html" });
  win.document.write(html);
  const globals = globalThis as Record<string, unknown>;
  const before = globals["document"];
  globals["document"] = win.document;
  cleanups.push(() => {
    if (before === undefined) delete globals["document"];
    else globals["document"] = before;
    void win.happyDOM.close();
  });
  // A computed specifier keeps the page's DOM-typed code out of tsconfig.node.json.
  const specifier = join(ROOT, "src/renderer/src/coachMarks.ts");
  const mod = (await import(/* @vite-ignore */ specifier)) as {
    renderMarksOverlay(render: MarksOverlayRender | null): void;
  };
  return {
    render: (render) => mod.renderMarksOverlay(render),
    outline: (label) => {
      const el = win.document.querySelector(`#marks-layer [data-label="${label}"]`);
      if (el === null) return null;
      const tag = el.querySelector(".mark-outline-label");
      return {
        verified: el.getAttribute("data-verified") ?? "",
        label: tag?.textContent ?? "",
        style: el.getAttribute("style") ?? "",
      };
    },
  };
}

describe("the highlight", () => {
  it(
    'otherwise the window frame is outlined, dashed, labelled "A (approximate)"',
    async () => {
      // Desktop main: the reply that carries the marks asks where each is.
      const rig = overlayRig();
      rig.desktop.onEvent(markedReply(["A", "B"]));
      await settle();
      expect(rig.asked.sort()).toEqual(["A", "B"]);
      const payload = lastShown(rig);
      expect(payload).toEqual({
        marks: [
          { label: "A", rect: FRAME, verified: false, pulse: false },
          { label: "B", rect: ON_SCREEN, verified: true, pulse: false },
        ],
      });

      // The overlay: the same window, rects made local to it; geometry and labels, nothing else.
      const { overlay, windows } = overlayWindow();
      expect(await overlay.showMarks(payload ?? null)).toBe(true);
      const win = windows[0];
      if (!win) throw new Error("no overlay window");
      win.emitReadyToShow();
      const render = marksSentTo(win).at(-1);
      expect(render).toEqual({
        marks: [
          { label: "A", rect: FRAME, verified: false, pulse: false },
          { label: "B", rect: ON_SCREEN, verified: true, pulse: false },
        ],
        viewport: { width: 1920, height: 1080 },
      });

      // The page: A dashed and labelled approximate, B solid and labelled plainly.
      const page = await marksPage();
      page.render(render ?? null);
      expect(page.outline("A")).toMatchObject({ verified: "false", label: "A (approximate)" });
      expect(page.outline("A")?.style).toContain("left: 100px");
      expect(page.outline("A")?.style).toContain("width: 1200px");
      expect(page.outline("B")).toMatchObject({ verified: "true", label: "B" });
      const css = readFileSync(join(ROOT, "src/renderer/src/coach.css"), "utf8");
      expect(css).toMatch(
        /\.mark-outline\[data-verified="false"\]\s*\{[^}]*border-style:\s*dashed/,
      );
      // Cleared, nothing is left on the page.
      page.render(null);
      expect(page.outline("A")).toBeNull();
      expect(page.outline("B")).toBeNull();
    },
    testLimit(60_000),
  );

  it(
    "the overlay never takes focus or clicks",
    async () => {
      const { overlay, windows } = overlayWindow();
      const payload: MarksOverlayPayload = {
        marks: [{ label: "A", rect: ON_SCREEN, verified: true, pulse: false }],
      };
      expect(await overlay.showMarks(payload)).toBe(true);
      const win = windows[0];
      if (!win) throw new Error("no overlay window");
      // Made unfocusable, click-through (clicks go to his program), and shown only inactive.
      expect(win.ctorOptions["focusable"]).toBe(false);
      expect(win.ctorOptions["show"]).toBe(false);
      expect(win.ignoreMouse).toContainEqual({ ignore: true, options: { forward: true } });
      expect(win.ignoreMouse.every((call) => call.ignore)).toBe(true);
      win.emitReadyToShow();
      expect(win.showInactiveCalls).toBeGreaterThan(0);
      // Only geometry and labels reach the page.
      const sent = JSON.stringify(marksSentTo(win));
      expect(sent).not.toMatch(/Konsole|zebra|title|path|text/i);

      // Cleared with no coaching step: the window goes.
      expect(await overlay.showMarks(null)).toBe(false);
      expect(win.destroyed).toBe(true);
      expect(overlay.hasWindow).toBe(false);
    },
    testLimit(60_000),
  );

  it(
    "lock hides it",
    async () => {
      const rig = overlayRig();
      rig.desktop.onEvent(markedReply(["A", "B"]));
      await settle();
      expect(lastShown(rig)?.marks).toHaveLength(2);

      rig.locked.now = true;
      rig.desktop.onLock();
      expect(lastShown(rig)).toBeNull();

      // An answer that lands after the lock shows nothing.
      let answer: (value: unknown) => void = () => undefined;
      const late = overlayRig();
      late.desktop = new TheseTwoDesktop(
        deps({
          call: () => new Promise((resolve) => (answer = resolve)),
          showMarks: async (payload) => {
            late.shown.push(payload);
            return payload !== null;
          },
          locked: () => late.locked.now,
        }),
      );
      late.desktop.onEvent(markedReply(["A"]));
      await settle();
      late.locked.now = true;
      late.desktop.onLock();
      answer({ rect: FRAME, verified: false });
      await settle();
      expect(late.shown.filter((p) => p !== null)).toEqual([]);

      // In the daemon, a lock drops both marks: there is nothing to answer for.
      const r = await markedRig();
      r.wiring.onLock();
      expect(await r.wiring.where("A")).toBeNull();
    },
    testLimit(60_000),
  );

  it(
    "shows from the reply that carries the marks until 8 s after it ends, or his next turn",
    async () => {
      vi.useFakeTimers();
      const rig = overlayRig();
      const jumps = { issue: async () => [] } as unknown as Parameters<typeof relayBrainEvent>[1];
      const relay = (event: BrainEvent): void =>
        void relayBrainEvent(event, jumps, () => undefined, rig.desktop);

      // A reply without marks shows nothing.
      relay({ type: "reply-start" });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.shown).toEqual([]);

      relay(markedReply(["A", "B"]));
      await vi.advanceTimersByTimeAsync(0);
      expect(lastShown(rig)?.marks.map((m) => m.label)).toEqual(["A", "B"]);
      relay({ type: "text", delta: "A is the warning; B is the change." });
      relay({ type: "reply-end" });
      await vi.advanceTimersByTimeAsync(7_900);
      expect(lastShown(rig)).not.toBeNull();
      await vi.advanceTimersByTimeAsync(200);
      expect(lastShown(rig)).toBeNull();

      // His next turn starts before the 8 s are up: hidden at once. Her own turn does not.
      relay(markedReply(["A"]));
      await vi.advanceTimersByTimeAsync(0);
      expect(lastShown(rig)?.marks.map((m) => m.label)).toEqual(["A"]);
      relay({ type: "reply-end" });
      relay({ type: "status", state: "thinking", spoken: false, initiated: true });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(lastShown(rig)).not.toBeNull();
      relay({ type: "status", state: "thinking", spoken: true, initiated: false });
      expect(lastShown(rig)).toBeNull();
    },
    testLimit(60_000),
  );

  it(
    "forgetting a mark hides it at once, and a re-check that turns null hides it",
    async () => {
      const rig = overlayRig();
      rig.desktop.onEvent(markedReply(["A", "B"]));
      await settle();
      expect(lastShown(rig)?.marks.map((m) => m.label)).toEqual(["A", "B"]);

      // He forgets A: A goes with the view itself, before any re-check answers.
      rig.where = { B: { rect: ON_SCREEN, verified: true } };
      rig.desktop.onMarks(viewOf([markView("B")]));
      expect(lastShown(rig)?.marks.map((m) => m.label)).toEqual(["B"]);

      // A rule hides B's window: the view says hidden, and the re-check answers null.
      rig.where = {};
      rig.desktop.onMarks(viewOf([markView("B", { hidden: true })]));
      await settle();
      expect(lastShown(rig)).toBeNull();

      // A view that still holds the mark, but its re-check turns null (excluded since).
      rig.where = { A: { rect: FRAME, verified: false } };
      rig.desktop.onEvent(markedReply(["A"]));
      await settle();
      expect(lastShown(rig)?.marks.map((m) => m.label)).toEqual(["A"]);
      rig.where = {};
      rig.desktop.onMarks(viewOf([markView("A")]));
      await settle();
      expect(lastShown(rig)).toBeNull();
      // Clearing both, with nothing shown, asks the overlay for nothing more.
      const calls = rig.shown.length;
      rig.desktop.onMarks(viewOf([]));
      await settle();
      expect(rig.shown).toHaveLength(calls);
    },
    testLimit(60_000),
  );

  it(
    "while it shows, the places are asked for again: what he scrolled away loses its solid outline",
    async () => {
      vi.useFakeTimers();
      const rig = overlayRig();
      rig.desktop.onEvent(markedReply(["B"]));
      await vi.advanceTimersByTimeAsync(0);
      expect(lastShown(rig)?.marks).toMatchObject([{ rect: ON_SCREEN, verified: true }]);

      // Nothing moved: asked again, and the overlay is left as it is.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(rig.asked).toEqual(["B", "B"]);
      expect(rig.shown).toHaveLength(1);

      // He scrolled: the frame, approximate. Then a rule covers the window: nothing.
      rig.where = { B: { rect: FRAME, verified: false } };
      await vi.advanceTimersByTimeAsync(2_000);
      expect(lastShown(rig)?.marks).toMatchObject([{ rect: FRAME, verified: false }]);
      rig.where = {};
      await vi.advanceTimersByTimeAsync(2_000);
      expect(lastShown(rig)).toBeNull();

      // Once it has ended, nothing more is asked.
      rig.desktop.onEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
      const asked = rig.asked.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(rig.asked).toHaveLength(asked);
    },
    testLimit(60_000),
  );

  it(
    "a coaching step and the marks share the one window without ending each other",
    async () => {
      const { overlay, windows } = overlayWindow();
      const marks: MarksOverlayPayload = {
        marks: [{ label: "A", rect: ON_SCREEN, verified: true, pulse: false }],
      };
      const lastStep = (): unknown =>
        windows[0]?.sent.filter((m) => m.channel === "coach-overlay:update").at(-1)?.payload;
      const lastMarks = (): string[] | undefined =>
        windows[0] &&
        marksSentTo(windows[0])
          .at(-1)
          ?.marks.map((m) => m.label);

      expect(await overlay.showMarks(marks)).toBe(true);
      windows[0]?.emitReadyToShow();
      // A practice step (E1) beside them: its card keeps its practice, and the marks stay.
      const practice = { lessonId: "l1", name: "Export", say: "Your turn.", asking: "which-part" };
      expect(await overlay.showStep(practiceStep())).toBe(true);
      expect(lastStep()).toMatchObject({ active: true, practice });
      expect(lastMarks()).toEqual(["A"]);
      // The marks end: the practice card keeps the window, as it was.
      expect(await overlay.showMarks(null)).toBe(false);
      expect(lastMarks()).toBeUndefined();
      expect(lastStep()).toMatchObject({ active: true, practice });
      expect(overlay.currentPayload?.practice).toEqual(practice);
      expect(overlay.visible).toBe(true);
      // Marks again, then the practice ends: the marks keep the window, with no card.
      expect(await overlay.showMarks(marks)).toBe(true);
      await overlay.showStep(null);
      expect(lastStep()).toBeNull();
      expect(lastMarks()).toEqual(["A"]);
      expect(overlay.visible).toBe(false);
      expect(overlay.hasWindow).toBe(true);
      expect(windows).toHaveLength(1);
      expect(windows[0]?.destroyed).toBe(false);

      // Hands-Off and a fullscreen game still end it, as they end a coaching step.
      await overlay.setGameActive(true);
      expect(windows[0]?.destroyed).toBe(true);
      expect(await overlay.showMarks(marks)).toBe(false);
      await overlay.setGameActive(false);
      await overlay.setHandsOff(true);
      expect(await overlay.showMarks(marks)).toBe(false);
      expect(windows).toHaveLength(1);
    },
    testLimit(60_000),
  );

  it(
    "only what lies on the overlay's screen is outlined, cut at its edges and in its own pixels",
    async () => {
      // The second monitor, on a desktop whose layout is in physical pixels at 200 %.
      const { overlay, windows } = overlayWindow({
        getTargetWorkArea: () => ({ x: 1920, y: 0, width: 1920, height: 1040 }),
        toLogical: (r) => ({
          x: r.x / 2,
          y: r.y / 2,
          width: r.width / 2,
          height: r.height / 2,
        }),
      });
      const shown = await overlay.showMarks({
        marks: [
          // Half off the left edge of that monitor, and the other mark wholly on the first one.
          {
            label: "A",
            rect: { x: 3640, y: 200, width: 800, height: 400 },
            verified: false,
            pulse: false,
          },
          {
            label: "B",
            rect: { x: 100, y: 200, width: 400, height: 40 },
            verified: true,
            pulse: false,
          },
        ],
      });
      expect(shown).toBe(true);
      windows[0]?.emitReadyToShow();
      expect(windows[0] && marksSentTo(windows[0]).at(-1)).toEqual({
        marks: [
          {
            label: "A",
            rect: { x: 0, y: 100, width: 300, height: 200 },
            verified: false,
            pulse: false,
          },
        ],
        viewport: { width: 1920, height: 1040 },
      });
    },
    testLimit(60_000),
  );

  it(
    "on KDE Wayland the overlay is put exactly where the boxes are counted from, or not shown",
    async () => {
      const AREA = { x: 1920, y: 0, width: 1920, height: 1040 };
      const marks: MarksOverlayPayload = {
        marks: [{ label: "A", rect: { ...ON_SCREEN, x: 2130 }, verified: true, pulse: false }],
      };
      const kde: GuidedCoachOverlayWindowOptions["linuxDesktopEnv"] = {
        sessionType: "wayland",
        desktop: "KDE",
        isKdeWayland: true,
        isFlatpak: false,
        overlayMode: "kwin-script",
        notice: null,
      };
      const areas: (CoachBounds | undefined)[] = [];
      let loaded = 0;
      const { overlay, windows } = overlayWindow({
        linuxDesktopEnv: kde,
        getTargetWorkArea: () => AREA,
        installKwinOverlayHelper: async ({ area }) => {
          areas.push(area);
          loaded += 1;
          return async () => void (loaded -= 1);
        },
      });
      // A step alone goes where it always did: on the active window's screen.
      expect(await overlay.showStep(practiceStep())).toBe(true);
      expect(areas).toEqual([undefined]);
      // The marks need the exact place: one helper is swapped for the other.
      expect(await overlay.showMarks(marks)).toBe(true);
      expect(areas).toEqual([undefined, AREA]);
      expect(loaded).toBe(1);
      // Shown again in the same place, it is left loaded.
      expect(await overlay.showMarks(marks)).toBe(true);
      expect(areas).toHaveLength(2);
      await overlay.showStep(null);
      await overlay.showMarks(null);
      expect(loaded).toBe(0);
      expect(windows[0]?.destroyed).toBe(true);

      // Ended while the helper was still loading: no window, and the helper is taken out.
      const late = overlay.showMarks(marks);
      await overlay.showMarks(null);
      expect(await late).toBe(false);
      expect(loaded).toBe(0);
      expect(overlay.hasWindow).toBe(false);

      // No helper, so no telling where the overlay would be: no outline rather than a wrong one.
      const none = overlayWindow({
        linuxDesktopEnv: kde,
        getTargetWorkArea: () => AREA,
        installKwinOverlayHelper: async () => null,
      });
      expect(await none.overlay.showMarks(marks)).toBe(false);
      expect(none.windows).toEqual([]);

      // The script itself: the exact place, with no look at his active window and no print().
      const script = buildKwinCoachOverlayHelperScript({ appId: "a", title: "t", area: AREA });
      const placed: unknown[] = [];
      const win = {
        caption: "t",
        resourceClass: "a",
        resourceName: "a",
        pid: 1,
        set frameGeometry(g: unknown) {
          placed.push(g);
        },
      };
      const signal = { connect: () => undefined, disconnect: () => undefined };
      const workspace = new Proxy(
        { windowList: () => [win], stackingOrder: [win] } as Record<string, unknown>,
        {
          get: (target, key) => {
            if (key === "activeWindow") throw new Error("looked at his active window");
            return target[String(key)] ?? signal;
          },
        },
      );
      new Function("workspace", "KWin", script)(workspace, { PlacementArea: 0 });
      expect(placed.at(-1)).toEqual(AREA);
      expect(script).not.toMatch(/print\(|console\./);
    },
    testLimit(60_000),
  );
});
