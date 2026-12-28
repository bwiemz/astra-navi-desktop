import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type HTMLElement, Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface LogController {
  logToEnd(): void;
  appendEntry(entry: Record<string, unknown>): void;
}

/** The page's own module. It is typed for a browser, which the tests are not checked with. */
const { createLogController } = (await import(
  fileURLToPath(new URL("../src/renderer/src/main/logController.ts", import.meta.url))
)) as { createLogController(deps: Record<string, unknown>): LogController };

/** The list's own numbers, which the stand-in page does not work out. */
const list = { height: 0, seen: 300, top: 0 };
let view: Window;
let logList: HTMLElement;
let log: LogController;
let frames: (() => void)[] = [];

beforeEach(() => {
  view = new Window();
  vi.stubGlobal("window", view);
  vi.stubGlobal("document", view.document);
  vi.stubGlobal("HTMLElement", view.HTMLElement);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
    },
  );
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames[id - 1] = () => undefined;
  });
  Object.assign(list, { height: 1000, seen: 300, top: 0 });
  logList = view.document.createElement("ol");
  Object.defineProperties(logList, {
    scrollHeight: { get: () => list.height },
    clientHeight: { get: () => list.seen },
    scrollTop: {
      get: () => list.top,
      set: (to: number) => {
        list.top = Math.max(0, Math.min(to, list.height - list.seen));
      },
    },
  });
  const other = (): HTMLElement => view.document.createElement("div");
  log = createLogController({
    bridge: {},
    logList,
    reply: other(),
    caution: other(),
    heardAsNote: other,
    stepElement: other,
    getEntryInProgress: () => null,
    setEntryInProgress: () => undefined,
    getLiveReplyId: () => null,
    getReplyText: () => "",
    getSteps: () => [],
    setLiveIsLogged: () => undefined,
    showBalloon: () => undefined,
    onForgetLastTurn: () => Promise.resolve(),
  });
});

afterEach(() => vi.unstubAllGlobals());

function nextFrame(): void {
  const now = frames;
  frames = [];
  for (const run of now) run();
}

function scrolledTo(top: number): void {
  list.top = top;
  logList.dispatchEvent(new view.Event("scroll"));
}

function press(key: string, at: HTMLElement): void {
  at.dispatchEvent(new view.KeyboardEvent("keydown", { key, bubbles: true }));
}

const entry = (reply: string): Record<string, unknown> => ({
  at: Date.now(),
  said: "Hi",
  origin: { kind: "here" },
  reply,
  steps: [],
  caution: null,
  isError: false,
});

describe("the conversation list", () => {
  it("stays at its end while rows coming into view take their own height", () => {
    log.logToEnd();
    expect(list.top).toBe(700);
    // Two rows were lower than estimated and one is higher.
    list.height = 640;
    scrolledTo(340);
    nextFrame();
    list.height = 900;
    scrolledTo(330);
    nextFrame();
    expect(list.top).toBe(600);
    for (let more = 0; more < 5; more += 1) nextFrame();
    expect(frames).toEqual([]);
    expect(list.top).toBe(600);
  });

  it("lets him turn the list up while its end is still being looked for", () => {
    log.logToEnd();
    scrolledTo(700);
    list.height = 1200;
    log.appendEntry(entry("One"));
    expect(list.top).toBe(900);
    logList.dispatchEvent(new view.WheelEvent("wheel", { deltaY: -240 }));
    nextFrame();
    scrolledTo(660);
    nextFrame();
    expect(list.top).toBe(660);
    // It is his until he comes back to the end.
    list.height = 1400;
    log.appendEntry(entry("Two"));
    expect(list.top).toBe(660);
    // Turning it down does not end the search.
    log.logToEnd();
    logList.dispatchEvent(new view.WheelEvent("wheel", { deltaY: 240 }));
    list.height = 1500;
    nextFrame();
    expect(list.top).toBe(1200);
    // The same with the keys, whether the focus is in the list or he only clicked in it.
    press("PageUp", view.document.body);
    list.height = 1600;
    nextFrame();
    expect(list.top).toBe(1200);
  });

  it("reaches the end with the End key, though the end moves on the way", () => {
    log.logToEnd();
    scrolledTo(700);
    for (let more = 0; more < 5; more += 1) nextFrame();
    scrolledTo(0);
    press("End", view.document.body);
    // The page goes to where the end was, and the rows that came into view are higher than thought.
    list.height = 1900;
    scrolledTo(700);
    logList.dispatchEvent(new view.Event("scrollend"));
    expect(list.top).toBe(1600);
    // End in his message is not for the list, and neither is one pressed long ago.
    scrolledTo(0);
    const message = view.document.createElement("textarea");
    view.document.body.append(message);
    press("End", message);
    scrolledTo(200);
    logList.dispatchEvent(new view.Event("scrollend"));
    expect(list.top).toBe(200);
    press("End", view.document.body);
    logList.dispatchEvent(new view.WheelEvent("wheel", { deltaY: 100 }));
    scrolledTo(300);
    logList.dispatchEvent(new view.Event("scrollend"));
    expect(list.top).toBe(300);
  });

  it("stays where he scrolled to when a new exchange is added, and follows at the end", () => {
    log.logToEnd();
    scrolledTo(700);
    for (let more = 0; more < 5; more += 1) nextFrame();
    scrolledTo(200);
    list.height = 1200;
    log.appendEntry(entry("One"));
    nextFrame();
    expect(list.top).toBe(200);
    scrolledTo(900);
    list.height = 1400;
    log.appendEntry(entry("Two"));
    expect(list.top).toBe(1100);
  });

  it("lays out only the rows in view, which keep their height, and never the one with the menu", () => {
    const css = readFileSync(new URL("../src/renderer/src/style.css", import.meta.url), "utf8");
    // Without this a row out of view shrinks to nothing, and the list jumps as he scrolls back.
    expect(css).toMatch(/\.log-list > li \{\s+flex-shrink: 0;\s+contain-intrinsic-size: auto /);
    expect(css).toMatch(
      /\.log-list > li:not\(:has\(> \.log-turn-actions\)\) \{\s+content-visibility: auto;/,
    );
  });

  it("asks for no frames while the panel is closed", () => {
    list.seen = 0;
    log.appendEntry(entry("One"));
    expect(frames).toEqual([]);
  });
});
