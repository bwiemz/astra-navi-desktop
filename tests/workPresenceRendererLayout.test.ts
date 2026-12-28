import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrainEvent, PermissionRequest } from "../src/shared/ipc.ts";
import type {
  StageUiOpenState,
  StageWorkPresence,
  WorkPresencePhase,
} from "../src/shared/workPresence.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { standInStage } from "./helpers/stageStandIn.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

/**
 * Her window while she works away from home, on the real page (`index.html` and
 * `src/renderer/src/main.ts` through `tests/helpers/rendererHarness.ts`): it stays compact during
 * a visit, her reply balloon waits for `done`, an approval question is never held back (RB30),
 * work shown in place never makes her "away" (RB21), and every open or close of the ask box, the
 * log and the balloon is reported to the desktop app once (RB20).
 */

const MODEL = { url: "astra-model://model/1/test-character.pmx", hash: "presence12345678" };

let page: CompanionPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

async function open(): Promise<CompanionPage> {
  const companion = await openCompanionPage({
    model: MODEL,
    seed: async ({ config }) => {
      await config.update({ noticeShown: true });
    },
  });
  page = companion;
  // The page's own `app:ready` presence push is a macrotask: let it land first.
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  await companion.settle();
  return companion;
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

/** The size her window was last asked to be. */
function layout(companion: CompanionPage): unknown {
  return companion.calls("window:layout").at(-1)?.args[0];
}

/** The corner her window was last asked to keep as it resizes (RB45). */
function anchor(companion: CompanionPage): unknown {
  return companion.calls("window:layout").at(-1)?.args[1];
}

/** The side her body was drawn on when her window was last asked for a size: it sets the crop. */
function drawn(companion: CompanionPage): unknown {
  return companion.calls("window:layout").at(-1)?.args[2];
}

/** Her window as the app has sized it: the harness's window does not resize on its own. */
async function windowIs(
  companion: CompanionPage,
  size: { width: number; height: number },
): Promise<void> {
  const page = companion.window as unknown as {
    happyDOM: { setViewport(viewport: { width: number; height: number }): void };
  };
  page.happyDOM.setViewport(size);
  await companion.settle();
}

/** Her body is drawn at the top of her window: her balloon opens below her (RB45). */
function drawnAtTop(companion: CompanionPage): boolean {
  return companion.document.body.dataset["balloonBelow"] === "true";
}

const COMPACT = { width: 280, height: 430 };
const GROWN = { width: 440, height: 820 };

function reports(companion: CompanionPage): StageUiOpenState[] {
  return companion.calls("stage:ui-open-state").map((call) => call.args[0] as StageUiOpenState);
}

function balloonShown(companion: CompanionPage): boolean {
  return !companion.byId("balloon").hidden;
}

const QUESTION: PermissionRequest = {
  id: "perm-away-1",
  title: "Save the file?",
  detail: "notes.txt",
  note: null,
  sensitive: false,
  canRemember: false,
};

describe("her window while she works away from home", () => {
  it("stays compact on a visit, holds her reply, and opens it where she is at 'done'", async () => {
    const companion = await open();
    await brain(companion, { type: "status", state: "thinking", spoken: false, initiated: false });
    // That she thinks is on the plate at her feet; her first step opens the balloon.
    expect(balloonShown(companion)).toBe(false);
    expect(layout(companion)).not.toBe("balloon");
    await brain(companion, { type: "activity", label: "Opening the folder" });
    expect(balloonShown(companion)).toBe(true);
    expect(layout(companion)).toBe("balloon");

    await presence(companion, cue("travel", { targetId: "t-1", kind: "press" }));
    expect(balloonShown(companion)).toBe(false);
    expect(layout(companion)).toBe("compact");
    const whileAway = reports(companion).length;
    expect(reports(companion).at(-1)?.balloonOpen).toBe(false);

    await brain(companion, { type: "reply-start" });
    await brain(companion, { type: "text", delta: "I pressed Save for you." });
    for (const phase of ["arrive", "reach", "work"] as const) {
      await presence(companion, cue(phase, { targetId: "t-1", kind: "press" }));
    }
    await brain(companion, { type: "text", delta: " All done." });
    // Her words are kept, not shown, and her window has stayed small all along.
    expect(balloonShown(companion)).toBe(false);
    expect(layout(companion)).toBe("compact");
    expect(reports(companion).slice(whileAway)).toEqual([]);

    await brain(companion, { type: "reply-end" });
    const beforeDone = reports(companion).length;
    await presence(companion, cue("done"));
    expect(balloonShown(companion)).toBe(true);
    expect(layout(companion)).toBe("balloon");
    await companion.until(
      () => companion.text("reply").includes("I pressed Save for you. All done."),
      "the held reply drawn",
    );
    // RB20: the desktop app hears the balloon open after `done`, which keeps her there.
    const afterDone = reports(companion).slice(beforeDone);
    expect(afterDone.at(-1)).toEqual({ askOpen: false, logOpen: false, balloonOpen: true });

    await brain(companion, { type: "status", state: "idle" });
    expect(balloonShown(companion)).toBe(true);

    companion.click("balloon-close");
    await companion.settle();
    expect(reports(companion).at(-1)).toEqual({
      askOpen: false,
      logOpen: false,
      balloonOpen: false,
    });
    // Going home after he closed it shows nothing again.
    await presence(companion, cue("return"));
    expect(balloonShown(companion)).toBe(false);
    expect(layout(companion)).toBe("compact");
    expect(
      standInStage()
        .callsOf("setWorkPresence")
        .map(([msg]) => (msg as StageWorkPresence).phase),
    ).toEqual(["travel", "arrive", "reach", "work", "done", "return"]);
  }, testLimit(30_000));

  it("shows an approval question at once while she is away, and holds the reply again after", async () => {
    const companion = await open();
    await brain(companion, { type: "status", state: "thinking", spoken: false, initiated: false });
    await presence(companion, cue("travel", { targetId: "t-2", kind: "window" }));
    await presence(companion, cue("arrive", { targetId: "t-2", kind: "window" }));
    await brain(companion, { type: "text", delta: "Before I save it, may I?" });
    expect(balloonShown(companion)).toBe(false);
    expect(layout(companion)).toBe("compact");

    // RB30: she is waiting on his answer, so the question cannot wait for `done`.
    await brain(companion, { type: "permission", request: QUESTION });
    expect(balloonShown(companion)).toBe(true);
    expect(companion.isShown("permission")).toBe(true);
    expect(layout(companion)).toBe("balloon");

    await brain(companion, { type: "permission-resolved", id: QUESTION.id, allowed: true });
    // Answered: her reply is held again, and her window is small again while she works.
    expect(balloonShown(companion)).toBe(false);
    expect(layout(companion)).toBe("compact");

    await presence(companion, cue("done"));
    expect(balloonShown(companion)).toBe(true);
    expect(reports(companion).at(-1)?.balloonOpen).toBe(true);
  }, testLimit(30_000));

  it("keeps the ask box open and the window as it is for a datapad shown in place (RB21)", async () => {
    const companion = await open();
    companion.push("ui:focus-input");
    await companion.settle();
    expect(companion.isShown("ask")).toBe(true);
    expect(layout(companion)).toBe("balloon");
    expect(reports(companion).at(-1)).toEqual({
      askOpen: true,
      logOpen: false,
      balloonOpen: false,
    });

    // Work shown where she stands carries no targetId: she is not away.
    await presence(companion, cue("work", { kind: "datapad" }));
    await brain(companion, { type: "status", state: "thinking", spoken: false, initiated: false });
    await brain(companion, { type: "text", delta: "Reading that folder now." });
    expect(companion.isShown("ask")).toBe(true);
    expect(balloonShown(companion)).toBe(true);
    expect(layout(companion)).toBe("balloon");
    expect(standInStage().callsOf("setWorkPresence")).toHaveLength(1);
  }, testLimit(30_000));

  it("gives back a held reply when she comes home without a 'done', and reports each change once", async () => {
    const companion = await open();
    await presence(companion, cue("travel", { targetId: "t-3", kind: "type" }));
    await brain(companion, { type: "status", state: "thinking", spoken: false, initiated: false });
    await brain(companion, { type: "text", delta: "Typed it." });
    expect(balloonShown(companion)).toBe(false);
    // Presence paused (a game started): straight home, and nothing she said is lost.
    await presence(companion, cue("home"));
    expect(balloonShown(companion)).toBe(true);
    expect(layout(companion)).toBe("balloon");
    const states = reports(companion);
    for (let i = 1; i < states.length; i += 1) {
      expect(states[i]).not.toEqual(states[i - 1]);
    }
  }, testLimit(30_000));
});

describe("her balloon below her at a spot near the top (RB45, RB46)", () => {
  const BELOW = { targetId: "t-top", kind: "press" as const, balloonBelow: true };

  it("moves her body up only once her window is compact, and grows downward at 'done'", async () => {
    const companion = await open();
    await brain(companion, { type: "status", state: "thinking", spoken: false, initiated: false });
    await brain(companion, { type: "activity", label: "Opening the folder" });
    expect(layout(companion)).toBe("balloon");
    expect(drawn(companion)).toBe("bottom");
    await windowIs(companion, GROWN);

    await presence(companion, cue("travel", BELOW));
    // Her window shrinks about its bottom, where her body is still drawn.
    expect(layout(companion)).toBe("compact");
    expect(anchor(companion)).toBe("bottom");
    expect(drawn(companion)).toBe("bottom");
    expect(drawnAtTop(companion)).toBe(false);
    await windowIs(companion, COMPACT);
    expect(drawnAtTop(companion)).toBe(true);
    // The page's CSS draws her at the top and opens the balloon downward. (happy-dom leaves a
    // `var()` inside `calc()` unresolved, so the balloon's exact `top` is not read here.)
    const stageWrap = companion.window.getComputedStyle(companion.byId("stage-wrap"));
    expect(stageWrap.top).toBe("0px");
    expect(stageWrap.bottom).toBe("auto");
    const panel = companion.window.getComputedStyle(companion.byId("balloon"));
    expect(panel.bottom).toBe("auto");
    expect(panel.transformOrigin).toBe("66% 0%");

    await brain(companion, { type: "text", delta: "I pressed it." });
    for (const phase of ["arrive", "reach", "work"] as const) {
      await presence(companion, cue(phase, BELOW));
    }
    expect(layout(companion)).toBe("compact");
    await brain(companion, { type: "reply-end" });
    await presence(companion, cue("done"));
    expect(balloonShown(companion)).toBe(true);
    expect(layout(companion)).toBe("balloon");
    expect(anchor(companion)).toBe("top");
    expect(drawn(companion)).toBe("top");
    await windowIs(companion, GROWN);
    expect(drawnAtTop(companion)).toBe(true);
  }, testLimit(30_000));

  it("folds her balloon for the flight home, and opens it above her at 'home'", async () => {
    const companion = await open();
    await windowIs(companion, COMPACT);
    await presence(companion, cue("travel", BELOW));
    expect(drawnAtTop(companion)).toBe(true);
    await brain(companion, { type: "status", state: "thinking", spoken: false, initiated: false });
    await brain(companion, { type: "text", delta: "Done there." });
    await presence(companion, cue("done"));
    expect(anchor(companion)).toBe("top");
    expect(drawn(companion)).toBe("top");
    await windowIs(companion, GROWN);

    await presence(companion, cue("return"));
    // Held for the flight, and her window shrinks about its top, where her body is drawn.
    expect(balloonShown(companion)).toBe(false);
    expect(layout(companion)).toBe("compact");
    expect(anchor(companion)).toBe("top");
    expect(drawn(companion)).toBe("top");
    await windowIs(companion, COMPACT);
    expect(drawnAtTop(companion)).toBe(true);

    await presence(companion, cue("home"));
    expect(drawnAtTop(companion)).toBe(false);
    expect(balloonShown(companion)).toBe(true);
    expect(layout(companion)).toBe("balloon");
    expect(anchor(companion)).toBe("bottom");
    expect(drawn(companion)).toBe("bottom");
    await companion.until(() => companion.text("reply").includes("Done there."), "the reply");
  }, testLimit(30_000));

  it("a new visit during the fold calls it off and takes over", async () => {
    const companion = await open();
    await windowIs(companion, COMPACT);
    await presence(companion, cue("travel", BELOW));
    await brain(companion, { type: "status", state: "thinking", spoken: false, initiated: false });
    await brain(companion, { type: "activity", label: "Opening the folder" });
    await presence(companion, cue("done"));
    await presence(companion, cue("return"));
    expect(balloonShown(companion)).toBe(false);

    // An above visit: her window is compact, so her body goes back to the bottom at once.
    await presence(companion, cue("travel", { targetId: "t-low", kind: "type" }));
    expect(drawnAtTop(companion)).toBe(false);
    expect(balloonShown(companion)).toBe(false);
    await presence(companion, cue("done"));
    expect(balloonShown(companion)).toBe(true);
    expect(layout(companion)).toBe("balloon");
    expect(anchor(companion)).toBe("bottom");
    expect(drawn(companion)).toBe("bottom");
  }, testLimit(30_000));

  it("leaves a visit with her balloon above her as it was: it opens at 'done' and rides home", async () => {
    const companion = await open();
    await windowIs(companion, COMPACT);
    await presence(companion, cue("travel", { targetId: "t-low", kind: "type" }));
    expect(drawnAtTop(companion)).toBe(false);
    await brain(companion, { type: "status", state: "thinking", spoken: false, initiated: false });
    await brain(companion, { type: "activity", label: "Opening the folder" });
    await presence(companion, cue("done"));
    expect(anchor(companion)).toBe("bottom");
    const asked = companion.calls("window:layout").length;
    await presence(companion, cue("return"));
    expect(balloonShown(companion)).toBe(true);
    expect(companion.calls("window:layout")).toHaveLength(asked);
    for (const call of companion.calls("window:layout")) {
      expect(call.args[1]).toBe("bottom");
      expect(call.args[2]).toBe("bottom");
    }
  }, testLimit(30_000));
});

describe("she always lands at her real home, drawn at the bottom of her window (RB52)", () => {
  const BELOW = { targetId: "t-top", kind: "press" as const, balloonBelow: true };

  /** A visit with her balloon below her, then the flight home with it folded. */
  async function foldedOnTheWayHome(companion: CompanionPage): Promise<void> {
    await windowIs(companion, COMPACT);
    await presence(companion, cue("travel", BELOW));
    await brain(companion, { type: "status", state: "thinking", spoken: false, initiated: false });
    await brain(companion, { type: "text", delta: "Done there." });
    await presence(companion, cue("done"));
    await windowIs(companion, GROWN);
    await presence(companion, cue("return"));
    expect(layout(companion)).toBe("compact");
    expect(anchor(companion)).toBe("top");
    await windowIs(companion, COMPACT);
    expect(drawnAtTop(companion)).toBe(true);
    expect(balloonShown(companion)).toBe(false);
  }

  /** The window sizes asked for since `from`, with the corner each one keeps (the drawn side is pinned elsewhere). */
  function askedSince(companion: CompanionPage, from: number): unknown[][] {
    return companion
      .calls("window:layout")
      .slice(from)
      .map((call) => call.args.slice(0, 2));
  }

  /** The side her body was drawn on with each size asked for since `from`. */
  function drawnSince(companion: CompanionPage, from: number): unknown[] {
    return companion
      .calls("window:layout")
      .slice(from)
      .map((call) => call.args[2]);
  }

  it("ends the fold for an approval question while her window is compact, and grows it about its bottom", async () => {
    const companion = await open();
    await foldedOnTheWayHome(companion);

    await brain(companion, { type: "permission", request: QUESTION });
    // Her body went back to the bottom while her window was still compact.
    expect(drawnAtTop(companion)).toBe(false);
    expect(companion.isShown("permission")).toBe(true);
    expect(layout(companion)).toBe("balloon");
    expect(anchor(companion)).toBe("bottom");
    expect(drawn(companion)).toBe("bottom");
    await windowIs(companion, GROWN);
    expect(drawnAtTop(companion)).toBe(false);

    // She lands at home with the card above her: nothing changes side.
    await presence(companion, cue("home"));
    expect(drawnAtTop(companion)).toBe(false);
    expect(companion.isShown("permission")).toBe(true);
  }, testLimit(30_000));

  it("ends the fold for the ask box he opens on the way home, and grows about its bottom", async () => {
    const companion = await open();
    await foldedOnTheWayHome(companion);

    companion.push("ui:focus-input");
    await companion.settle();
    expect(companion.isShown("ask")).toBe(true);
    expect(drawnAtTop(companion)).toBe(false);
    expect(layout(companion)).toBe("balloon");
    expect(anchor(companion)).toBe("bottom");
    expect(drawn(companion)).toBe("bottom");
    // What was folded opens above her with it.
    expect(balloonShown(companion)).toBe(true);
    await companion.until(() => companion.text("reply").includes("Done there."), "the reply");
  }, testLimit(30_000));

  it("at 'home' with her body atop a grown window, folds her balloon so it shrinks about its bottom", async () => {
    const companion = await open();
    await windowIs(companion, COMPACT);
    await presence(companion, cue("travel", BELOW));
    await brain(companion, { type: "status", state: "thinking", spoken: false, initiated: false });
    await brain(companion, { type: "text", delta: "Pressed it." });
    await presence(companion, cue("done"));
    expect(anchor(companion)).toBe("top");
    await windowIs(companion, GROWN);
    expect(drawnAtTop(companion)).toBe(true);
    const asked = companion.calls("window:layout").length;

    // A pause sends her home at once: the app put her window's bottom-right at her home.
    await presence(companion, cue("home"));
    expect(balloonShown(companion)).toBe(false);
    expect(askedSince(companion, asked)).toEqual([["compact", "bottom"]]);
    // Her body changes side only once the window is compact.
    expect(drawnAtTop(companion)).toBe(true);
    // The window keeps its bottom corner while her body is still drawn at its top.
    expect(drawnSince(companion, asked)).toEqual(["top"]);

    await windowIs(companion, COMPACT);
    expect(drawnAtTop(companion)).toBe(false);
    expect(balloonShown(companion)).toBe(true);
    expect(askedSince(companion, asked)).toEqual([
      ["compact", "bottom"],
      ["balloon", "bottom"],
    ]);
    expect(drawnSince(companion, asked)).toEqual(["top", "bottom"]);
    await companion.until(() => companion.text("reply").includes("Pressed it."), "the reply");
  }, testLimit(30_000));

  it("at 'home' with a question open, waits for his answer, then shrinks about its bottom", async () => {
    const companion = await open();
    await windowIs(companion, COMPACT);
    await presence(companion, cue("travel", BELOW));
    await presence(companion, cue("arrive", BELOW));
    await brain(companion, { type: "permission", request: QUESTION });
    expect(layout(companion)).toBe("balloon");
    expect(anchor(companion)).toBe("top");
    await windowIs(companion, GROWN);
    const asked = companion.calls("window:layout").length;

    await presence(companion, cue("home"));
    // The question holds her window open: she stays drawn at the top until it is answered.
    expect(askedSince(companion, asked)).toEqual([]);
    expect(drawnAtTop(companion)).toBe(true);
    expect(companion.isShown("permission")).toBe(true);

    await brain(companion, { type: "permission-resolved", id: QUESTION.id, allowed: true });
    expect(askedSince(companion, asked)[0]).toEqual(["compact", "bottom"]);
    await windowIs(companion, COMPACT);
    expect(drawnAtTop(companion)).toBe(false);
  }, testLimit(30_000));

  it("I2: leaving a below spot with her balloon open for an above visit shrinks about the top", async () => {
    const companion = await open();
    await windowIs(companion, COMPACT);
    await presence(companion, cue("travel", BELOW));
    await brain(companion, { type: "status", state: "thinking", spoken: false, initiated: false });
    await brain(companion, { type: "text", delta: "Pressed it." });
    await presence(companion, cue("done"));
    expect(anchor(companion)).toBe("top");
    await windowIs(companion, GROWN);
    expect(drawnAtTop(companion)).toBe(true);
    const asked = companion.calls("window:layout").length;

    // The next tool within the reading cap: a visit low enough for her balloon to open above her.
    const LOW = { targetId: "t-low", kind: "type" as const };
    await presence(companion, cue("travel", LOW));
    expect(balloonShown(companion)).toBe(false);
    // She is not going home: the window keeps the corner her body is drawn at, so it stays put.
    expect(askedSince(companion, asked)).toEqual([["compact", "top"]]);
    expect(drawnAtTop(companion)).toBe(true);

    // Compact, her body goes back to the bottom, where the new visit wants it.
    await windowIs(companion, COMPACT);
    expect(drawnAtTop(companion)).toBe(false);
    expect(balloonShown(companion)).toBe(false);
    expect(askedSince(companion, asked)).toEqual([["compact", "top"]]);

    await presence(companion, cue("arrive", LOW));
    await presence(companion, cue("done"));
    expect(balloonShown(companion)).toBe(true);
    expect(askedSince(companion, asked)).toEqual([
      ["compact", "top"],
      ["balloon", "bottom"],
    ]);
    expect(drawnSince(companion, asked)).toEqual(["top", "bottom"]);
  }, testLimit(30_000));

  it("at 'home' with the ask box open since 'done', keeps the fold until it closes", async () => {
    const companion = await open();
    await windowIs(companion, COMPACT);
    await presence(companion, cue("travel", BELOW));
    await brain(companion, { type: "status", state: "thinking", spoken: false, initiated: false });
    await brain(companion, { type: "text", delta: "Done there." });
    await presence(companion, cue("done"));
    await windowIs(companion, GROWN);
    companion.push("ui:focus-input");
    await companion.settle();
    await presence(companion, cue("return"));
    // The ask box keeps her window grown; her reply is folded.
    expect(balloonShown(companion)).toBe(false);
    expect(layout(companion)).toBe("balloon");

    await presence(companion, cue("home"));
    expect(drawnAtTop(companion)).toBe(true);
    expect(balloonShown(companion)).toBe(false);
    await brain(companion, { type: "status", state: "idle" });
    const asked = companion.calls("window:layout").length;

    companion.press("ask-input", "Escape");
    await companion.settle();
    expect(askedSince(companion, asked)).toEqual([["compact", "bottom"]]);
    await windowIs(companion, COMPACT);
    expect(drawnAtTop(companion)).toBe(false);
    expect(balloonShown(companion)).toBe(true);
    expect(askedSince(companion, asked)).toEqual([
      ["compact", "bottom"],
      ["balloon", "bottom"],
    ]);
    expect(drawnSince(companion, asked)).toEqual(["top", "bottom"]);
  }, testLimit(30_000));
});
