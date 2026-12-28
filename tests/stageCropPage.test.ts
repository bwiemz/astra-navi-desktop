import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window, type HTMLElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WINDOW_COMPACT,
  WINDOW_EXPANDED,
  WINDOW_LOG,
  type BrainEvent,
  type PermissionRequest,
  type WindowLayout,
} from "../src/shared/ipc.ts";
import {
  STAGE_BODY,
  STAGE_PAGE,
  type StageCropState,
  type StageDrawnSide,
} from "../src/shared/stageCrop.ts";
import type { StageWorkPresence, WorkPresencePhase } from "../src/shared/workPresence.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { standInStage } from "./helpers/stageStandIn.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

/**
 * Her page on Linux keeps one fixed size and her window shows a moving crop of it, so a resize
 * never shows a stale frame of her body. The page lays everything out in `#window-box`, the crop
 * main tells it about (`stage:crop`), with her body on the side the page itself draws it on.
 * happy-dom does no layout: her body's place on the page is worked out from the box's inline
 * style and `data-balloon-below`, as the stylesheet pins her stage to the box's right edge and to
 * its bottom, or its top while her balloon opens below her.
 */

const MODEL = { url: "astra-model://model/1/test-character.pmx", hash: "stagecrop1234567" };
const SIZES: Record<WindowLayout, { width: number; height: number }> = {
  compact: WINDOW_COMPACT,
  balloon: WINDOW_EXPANDED,
  log: WINDOW_LOG,
};
const BODY_PLACE = { x: STAGE_BODY.x, y: STAGE_BODY.y };
const BELOW = { targetId: "t-top", kind: "press" as const, balloonBelow: true };

let page: CompanionPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

async function open(stageCrop?: StageCropState, fixedSize = false): Promise<CompanionPage> {
  const companion = await openCompanionPage({
    model: MODEL,
    seed: async ({ config }) => {
      await config.update({ noticeShown: true });
    },
    fixedSize,
    ...(stageCrop !== undefined ? { stageCrop } : {}),
  });
  page = companion;
  // The page has started once it asks for its first size.
  await companion.until(() => companion.calls("window:layout").length > 0, "the page to start");
  return companion;
}

function crop(width: number, height: number, drawn: StageDrawnSide): StageCropState {
  return { mode: "crop", width, height, drawn };
}

/** In crop mode the page's viewport is the whole fixed page, whatever size her window is. */
async function viewport(
  companion: CompanionPage,
  size: { width: number; height: number },
): Promise<void> {
  const win = companion.window as unknown as {
    happyDOM: { setViewport(viewport: { width: number; height: number }): void };
  };
  win.happyDOM.setViewport(size);
  await companion.settle();
}

async function ack(companion: CompanionPage, state: StageCropState): Promise<void> {
  companion.pushStageCrop(state);
  await companion.settle();
}

function cue(phase: WorkPresencePhase, patch: Partial<StageWorkPresence> = {}): StageWorkPresence {
  return {
    phase,
    targetId: null,
    kind: null,
    side: "right",
    handTarget: null,
    modelShiftPx: 0,
    lookDir: null,
    ...patch,
  };
}

async function presence(companion: CompanionPage, msg: StageWorkPresence): Promise<void> {
  companion.push("stage:work-presence", msg);
  await companion.settle();
}

async function brain(companion: CompanionPage, event: BrainEvent): Promise<void> {
  companion.push("brain:event", event);
  await companion.settle();
}

const THINKING: BrainEvent = { type: "status", state: "thinking", spoken: false, initiated: false };
/** What opens her balloon: that she thinks is said by the plate at her feet. */
const STEP: BrainEvent = { type: "activity", label: "Opening the folder" };

function windowBox(companion: CompanionPage): HTMLElement {
  return companion.byId("window-box");
}

/** The box's rectangle on the page, from its inline style. */
function boxOf(companion: CompanionPage): { x: number; y: number; width: number; height: number } {
  const { style } = windowBox(companion);
  const px = (value: string): number => {
    if (!/^-?\d+(\.\d+)?px$/.test(value))
      throw new Error(`The box has no pixel value: "${value}".`);
    return Number.parseFloat(value);
  };
  return {
    x: px(style.left),
    y: px(style.top),
    width: px(style.width),
    height: px(style.height),
  };
}

function drawnAtTop(companion: CompanionPage): boolean {
  return companion.document.body.dataset["balloonBelow"] === "true";
}

/** Her body's top-left on the page: her stage at the box's right edge, at its bottom or top. */
function bodyAt(companion: CompanionPage): { x: number; y: number } {
  const box = boxOf(companion);
  return {
    x: box.x + box.width - STAGE_BODY.width,
    y: drawnAtTop(companion) ? box.y : box.y + box.height - STAGE_BODY.height,
  };
}

function lastAsked(companion: CompanionPage): unknown[] | undefined {
  return companion.calls("window:layout").at(-1)?.args;
}

/**
 * Main's side of each size request: the window takes the size, the view shows the crop for it
 * with her body on the side the page named, and the page is told (`stage:crop`). A request that
 * changes neither the size nor the side shows nothing new. Her body's place is checked after
 * every answer.
 */
function stageWindow(companion: CompanionPage, start: StageCropState): { answer(): Promise<void> } {
  let answered = companion.calls("window:layout").length;
  let shown = start;
  return {
    async answer(): Promise<void> {
      for (;;) {
        const calls = companion.calls("window:layout");
        const next = calls[answered];
        if (next === undefined) return;
        answered += 1;
        const [layout, , drawn] = next.args as [WindowLayout, unknown, StageDrawnSide];
        const size = SIZES[layout];
        if (size.width === shown.width && size.height === shown.height && drawn === shown.drawn) {
          continue;
        }
        shown = crop(size.width, size.height, drawn);
        await ack(companion, shown);
        expect(bodyAt(companion), `after showing ${layout} drawn at the ${drawn}`).toEqual(
          BODY_PLACE,
        );
      }
    },
  };
}

describe("her page in a window that shows a crop of it", () => {
  it(
    "never moves her body on the page as her window grows, shrinks and changes side",
    async () => {
      const home = crop(280, 430, "bottom");
      const companion = await open(home);
      await viewport(companion, STAGE_PAGE);
      const main = stageWindow(companion, home);
      await main.answer();
      expect(bodyAt(companion)).toEqual(BODY_PLACE);

      // Her balloon grows her window at home; then it closes and her window shrinks again.
      await brain(companion, THINKING);
      await brain(companion, STEP);
      expect(lastAsked(companion)).toEqual(["balloon", "bottom", "bottom"]);
      expect(bodyAt(companion)).toEqual(BODY_PLACE);
      await main.answer();
      expect(boxOf(companion)).toEqual({ x: 320, y: 0, width: 440, height: 820 });
      companion.click("balloon-close");
      await companion.settle();
      expect(lastAsked(companion)?.[0]).toBe("compact");
      expect(bodyAt(companion)).toEqual(BODY_PLACE);
      await main.answer();
      expect(boxOf(companion)).toEqual({ x: 480, y: 390, width: 280, height: 430 });

      // A visit near the top of the screen: her body is drawn at the top of her compact window.
      await presence(companion, cue("travel", BELOW));
      expect(drawnAtTop(companion)).toBe(true);
      expect(bodyAt(companion)).toEqual(BODY_PLACE);
      await main.answer();
      await brain(companion, THINKING);
      await brain(companion, { type: "text", delta: "Done there." });
      await presence(companion, cue("done"));
      expect(lastAsked(companion)).toEqual(["balloon", "top", "top"]);
      expect(bodyAt(companion)).toEqual(BODY_PLACE);
      await main.answer();
      expect(boxOf(companion)).toEqual({ x: 320, y: 390, width: 440, height: 820 });

      // He opens the ask box; she goes home with it open, her body still drawn at the top (RB52).
      companion.push("ui:focus-input");
      await companion.settle();
      expect(companion.isShown("ask")).toBe(true);
      await main.answer();
      await presence(companion, cue("return"));
      await main.answer();
      await presence(companion, cue("home"));
      await main.answer();
      expect(drawnAtTop(companion)).toBe(true);
      expect(bodyAt(companion)).toEqual(BODY_PLACE);

      // The log: her window keeps its bottom corner, and her body is still drawn at the top.
      companion.click("log-toggle");
      await companion.settle();
      expect(lastAsked(companion)).toEqual(["log", "bottom", "top"]);
      expect(bodyAt(companion)).toEqual(BODY_PLACE);
      await main.answer();
      expect(boxOf(companion)).toEqual({ x: 0, y: 390, width: 760, height: 820 });

      // He closes the log, and the ask box with it: her window shrinks about its bottom corner
      // while her body is still drawn at its top (RB52); once compact, her body changes side.
      companion.click("log-close");
      await companion.settle();
      expect(companion.isShown("ask")).toBe(false);
      expect(lastAsked(companion)).toEqual(["compact", "bottom", "top"]);
      expect(bodyAt(companion)).toEqual(BODY_PLACE);
      await main.answer();
      expect(drawnAtTop(companion)).toBe(false);
      // The reply folded for the way home opens above her; he closes it.
      expect(companion.isShown("balloon")).toBe(true);
      expect(lastAsked(companion)).toEqual(["balloon", "bottom", "bottom"]);
      expect(boxOf(companion)).toEqual({ x: 320, y: 0, width: 440, height: 820 });
      companion.click("balloon-close");
      await companion.settle();
      expect(lastAsked(companion)).toEqual(["compact", "bottom", "bottom"]);
      expect(bodyAt(companion)).toEqual(BODY_PLACE);
      await main.answer();
      expect(boxOf(companion)).toEqual({ x: 480, y: 390, width: 280, height: 430 });
      expect(bodyAt(companion)).toEqual(BODY_PLACE);
    },
    testLimit(30_000),
  );

  it(
    "names the side her body is drawn on with each size it asks for",
    async () => {
      const home = crop(280, 430, "bottom");
      const companion = await open(home);
      await viewport(companion, STAGE_PAGE);
      const main = stageWindow(companion, home);

      await brain(companion, THINKING);
      await brain(companion, STEP);
      expect(lastAsked(companion)).toEqual(["balloon", "bottom", "bottom"]);
      await main.answer();
      companion.click("balloon-close");
      await companion.settle();
      expect(lastAsked(companion)).toEqual(["compact", "bottom", "bottom"]);
      await main.answer();

      await presence(companion, cue("travel", BELOW));
      await brain(companion, THINKING);
      await brain(companion, STEP);
      await presence(companion, cue("done"));
      // Grown with her body drawn at the top of her window.
      expect(lastAsked(companion)).toEqual(["balloon", "top", "top"]);
    },
    testLimit(30_000),
  );

  it(
    "lays the page out in a fitted window's crop",
    async () => {
      const companion = await open(crop(280, 430, "bottom"));
      await viewport(companion, STAGE_PAGE);
      await ack(companion, crop(440, 800, "bottom"));
      expect(boxOf(companion)).toEqual({ x: 320, y: 20, width: 440, height: 800 });
      expect(windowBox(companion).style.getPropertyValue("--window-width")).toBe("440px");
      expect(windowBox(companion).style.getPropertyValue("--window-height")).toBe("800px");
      expect(bodyAt(companion)).toEqual(BODY_PLACE);
    },
    testLimit(30_000),
  );

  it(
    "starts in the crop its first app state names, before any crop is pushed",
    async () => {
      const companion = await open(crop(280, 430, "bottom"));
      expect(boxOf(companion)).toEqual({ x: 480, y: 390, width: 280, height: 430 });
      expect(windowBox(companion).style.getPropertyValue("--window-height")).toBe("430px");
      // The fixed page's viewport says nothing about her window.
      await viewport(companion, STAGE_PAGE);
      expect(boxOf(companion)).toEqual({ x: 480, y: 390, width: 280, height: 430 });
    },
    testLimit(30_000),
  );

  it(
    "moves her body up for a visit only once main says her window is compact (RB45)",
    async () => {
      const companion = await open(crop(280, 430, "bottom"));
      await viewport(companion, STAGE_PAGE);
      await brain(companion, THINKING);
      await ack(companion, crop(440, 820, "bottom"));

      await presence(companion, cue("travel", BELOW));
      expect(lastAsked(companion)).toEqual(["compact", "bottom", "bottom"]);
      expect(drawnAtTop(companion)).toBe(false);
      // The viewport changing size is not her window changing size.
      await viewport(companion, WINDOW_COMPACT);
      expect(drawnAtTop(companion)).toBe(false);
      await viewport(companion, STAGE_PAGE);

      await ack(companion, crop(280, 430, "bottom"));
      expect(drawnAtTop(companion)).toBe(true);
      expect(boxOf(companion)).toEqual({ x: 480, y: 390, width: 280, height: 430 });
      expect(bodyAt(companion)).toEqual(BODY_PLACE);
    },
    testLimit(30_000),
  );

  it(
    "ends a fold kept for the shrink home when main says her window is compact (RB52)",
    async () => {
      const companion = await open(crop(280, 430, "bottom"));
      await viewport(companion, STAGE_PAGE);
      await presence(companion, cue("travel", BELOW));
      expect(drawnAtTop(companion)).toBe(true);
      await brain(companion, THINKING);
      await brain(companion, { type: "text", delta: "Pressed it." });
      await presence(companion, cue("done"));
      expect(lastAsked(companion)).toEqual(["balloon", "top", "top"]);
      await ack(companion, crop(440, 820, "top"));

      await presence(companion, cue("home"));
      // Her window shrinks about its bottom corner while her body is still drawn at its top.
      expect(lastAsked(companion)).toEqual(["compact", "bottom", "top"]);
      expect(companion.isShown("balloon")).toBe(false);
      expect(drawnAtTop(companion)).toBe(true);

      await ack(companion, crop(280, 430, "top"));
      expect(drawnAtTop(companion)).toBe(false);
      expect(companion.isShown("balloon")).toBe(true);
      expect(lastAsked(companion)).toEqual(["balloon", "bottom", "bottom"]);
      expect(bodyAt(companion)).toEqual(BODY_PLACE);
    },
    testLimit(30_000),
  );

  it(
    "measures pointer gaze against the window's box, not the page",
    async () => {
      const companion = await open(crop(280, 430, "bottom"));
      await viewport(companion, STAGE_PAGE);
      await ack(companion, crop(440, 820, "bottom"));
      const before = standInStage().callsOf("lookAt").length;

      const win = companion.window;
      win.dispatchEvent(new win.PointerEvent("pointermove", { clientX: 540, clientY: 410 }));
      await companion.settle();
      const gazes = standInStage().callsOf("lookAt").slice(before);
      expect(gazes).toHaveLength(1);
      const [gx, gy] = gazes[0] as [number, number];
      expect(gx).toBeCloseTo(0, 2);
      expect(gy).toBeCloseTo(0, 2);
    },
    testLimit(30_000),
  );
});

describe("her page in a window that is the page (fill mode)", () => {
  it(
    "leaves the box as the viewport, with no geometry of its own",
    async () => {
      const companion = await open();
      const { style } = windowBox(companion);
      for (const name of ["left", "top", "width", "height", "--window-width", "--window-height"]) {
        expect(style.getPropertyValue(name), name).toBe("");
      }
      const win = companion.window;
      const before = standInStage().callsOf("lookAt").length;
      win.dispatchEvent(
        new win.PointerEvent("pointermove", {
          clientX: win.innerWidth / 2,
          clientY: win.innerHeight / 2,
        }),
      );
      await companion.settle();
      const [gx, gy] = standInStage().callsOf("lookAt")[before] as [number, number];
      expect(gx).toBeCloseTo(0, 2);
      expect(gy).toBeCloseTo(0, 2);
    },
    testLimit(30_000),
  );

  it(
    "treats a fill crop as fill, clearing a crop it had",
    async () => {
      const companion = await open(crop(440, 820, "bottom"));
      expect(boxOf(companion)).toEqual({ x: 320, y: 0, width: 440, height: 820 });
      await ack(companion, { mode: "fill", width: 760, height: 800, drawn: "bottom" });
      const { style } = windowBox(companion);
      for (const name of ["left", "top", "width", "height", "--window-width", "--window-height"]) {
        expect(style.getPropertyValue(name), name).toBe("");
      }
    },
    testLimit(30_000),
  );
});

describe("a short window, and the log's message box that steps aside for a question", () => {
  const QUESTION: PermissionRequest = {
    id: "perm-short-1",
    title: "Delete the build folder?",
    detail: "rm -r build",
    note: null,
    sensitive: false,
    canRemember: false,
  };

  function short(companion: CompanionPage): boolean {
    return companion.document.body.dataset["windowShort"] === "true";
  }

  it(
    "goes by the window main says it shows, not the fixed page's viewport",
    async () => {
      const companion = await open(crop(280, 430, "bottom"), true);
      await viewport(companion, STAGE_PAGE);
      expect(companion.document.body.dataset["fixed"]).toBe("true");
      // Compact is short too, as today: there is no log to make way in.
      expect(short(companion)).toBe(true);

      await ack(companion, crop(760, 700, "bottom"));
      expect(short(companion)).toBe(true);
      companion.click("log-toggle");
      await companion.settle();
      await brain(companion, { type: "permission", request: QUESTION });
      expect(companion.isShown("permission")).toBe(true);
      expect(companion.isShown("log-ask")).toBe(false);

      await ack(companion, crop(760, 820, "bottom"));
      expect(short(companion)).toBe(false);
      // Above her head the command needs that room in a tall window too, until he has answered.
      expect(companion.isShown("log-ask")).toBe(false);
      await brain(companion, { type: "permission-resolved", id: QUESTION.id, allowed: false });
      expect(companion.isShown("log-ask")).toBe(true);
    },
    testLimit(30_000),
  );

  it(
    "goes by the viewport in fill mode, as the media query did",
    async () => {
      const companion = await open(undefined, true);
      await viewport(companion, { width: 760, height: 700 });
      expect(short(companion)).toBe(true);
      companion.click("log-toggle");
      await companion.settle();
      await brain(companion, { type: "permission", request: QUESTION });
      expect(companion.isShown("permission")).toBe(true);
      expect(companion.isShown("log-ask")).toBe(false);

      await viewport(companion, { width: 760, height: 820 });
      expect(short(companion)).toBe(false);
      // Above her head the command needs that room in a tall window too, until he has answered.
      expect(companion.isShown("log-ask")).toBe(false);
      await brain(companion, { type: "permission-resolved", id: QUESTION.id, allowed: false });
      expect(companion.isShown("log-ask")).toBe(true);
      await viewport(companion, { width: 760, height: 760 });
      expect(short(companion)).toBe(true);
    },
    testLimit(30_000),
  );
});

describe("what her page places against the window", () => {
  const css = readFileSync(join(import.meta.dirname, "../src/renderer/src/style.css"), "utf8");
  const html = readFileSync(join(import.meta.dirname, "../src/renderer/index.html"), "utf8");

  it("measures heights and widths by the window box, never the viewport", () => {
    const viewportUnits = css.match(/[\d.]+(?:vh|vw|vmin|vmax|dvh|svh|lvh)\b/g) ?? [];
    expect(viewportUnits.length).toBeGreaterThan(0);
    const boxed = css.match(/var\(--window-(?:height, 100vh|width, 100vw)\)/g) ?? [];
    expect(boxed).toHaveLength(viewportUnits.length);
  });

  it("asks no media query about the viewport's size, which is not her window's", () => {
    const queries = css.match(/@media[^{]*/g) ?? [];
    expect(queries.some((query) => query.includes("prefers-reduced-motion"))).toBe(true);
    const sized = queries.filter((query) =>
      /\b(?:(?:min|max)-)?(?:device-)?(?:height|width|aspect-ratio)\b/.test(query),
    );
    expect(sized).toEqual([]);
  });

  it("holds everything shown inside the window box, and only scripts outside it", async () => {
    const win = new Window({
      url: "http://127.0.0.1/index.html",
      settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true },
    });
    try {
      win.document.write(html);
      const doc = win.document;
      const outside = [...doc.body.children].filter((child) => child.id !== "window-box");
      expect(outside.map((child) => child.tagName)).toEqual(["SCRIPT"]);
      expect(doc.getElementById("window-box")?.classList.contains("window-box")).toBe(true);
    } finally {
      await win.happyDOM.close();
    }
  });
});
