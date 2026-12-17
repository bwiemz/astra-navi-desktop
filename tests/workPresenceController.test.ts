import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WorkPresenceController,
  perchStatusEndsPresence,
  watchTurnEnd,
  type WorkPresenceDeps,
} from "../src/main/workPresence.ts";
import { WindowPerchController } from "../src/main/windowPerching.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import type {
  PerchDisplay,
  PerchPauseReason,
  PerchRect,
  PerchStatus,
} from "../src/shared/windowPerching.ts";
import type {
  PresenceRect,
  StageReachGeometry,
  StageUiOpenState,
  StageWorkPresence,
  WorkTarget,
  WorkTargetReply,
} from "../src/shared/workPresence.ts";
import { placeForTarget, type WorkPlacement } from "../src/shared/workPresenceGeometry.ts";

const STAGE = { width: 280, height: 430 };
const REACH: StageReachGeometry = {
  canvas: { width: 280, height: 430 },
  leftShoulder: { x: 100, y: 200 },
  rightShoulder: { x: 180, y: 200 },
  radiusPx: 120,
  shiftMaxPx: 30,
};
/** The same arm on a canvas twice the window size (HiDPI canvas). */
const REACH_2X: StageReachGeometry = {
  canvas: { width: 560, height: 860 },
  leftShoulder: { x: 200, y: 400 },
  rightShoulder: { x: 360, y: 400 },
  radiusPx: 240,
  shiftMaxPx: 60,
};
const MAIN: PerchDisplay = {
  id: "main",
  workArea: { x: 0, y: 0, width: 1600, height: 860 },
  bounds: { x: 0, y: 0, width: 1600, height: 900 },
  scaleFactor: 1,
  primary: true,
};
/** Her home corner, far from the calculator. */
const HOME: PresenceRect = { x: 1296, y: 422, width: 280, height: 430 };
const KCALC_WINDOW = { x: 500, y: 200, width: 400, height: 520 };
const SIX = { x: 696, y: 498, width: 99, height: 55 };

const PRESS: WorkTarget = {
  targetId: "t-press",
  kind: "press",
  windowRect: KCALC_WINDOW,
  elementRect: SIX,
};
const TYPE: WorkTarget = { targetId: "t-type", kind: "type", windowRect: KCALC_WINDOW };
const LOOK: WorkTarget = { targetId: "t-look", kind: "look", windowRect: KCALC_WINDOW };
const POINTER: WorkTarget = {
  targetId: "t-pointer",
  kind: "pointer",
  windowRect: KCALC_WINDOW,
  clickPoint: { x: 700, y: 400 },
};

/** RB45: her window with the balloon open. */
const GROWN = { width: 440, height: 820 };
/** A calculator at the top of the screen: the grown window cannot fit above her there. */
const TOP_WINDOW = { x: 500, y: 0, width: 400, height: 300 };
const TOP_PRESS: WorkTarget = {
  targetId: "t-top",
  kind: "press",
  windowRect: TOP_WINDOW,
  elementRect: { x: 696, y: 150, width: 99, height: 55 },
};

const PHASES = ["home", "travel", "arrive", "reach", "work", "look", "done", "return"];
const KINDS = ["press", "pointer", "type", "window", "look", "datapad"];
const MESSAGE_KEYS = [
  "handTarget",
  "kind",
  "lookDir",
  "modelShiftPx",
  "phase",
  "side",
  "targetId",
].sort();

interface FakePerch {
  visit: ReturnType<typeof vi.fn<(rect: PerchRect) => boolean>>;
  endVisit: ReturnType<typeof vi.fn<() => void>>;
  isVisiting: ReturnType<typeof vi.fn<() => boolean>>;
  canTravel: ReturnType<typeof vi.fn<() => boolean>>;
  onVisitSettled(listener: (rect: PerchRect) => void): () => void;
  onReturnSettled(listener: () => void): () => void;
  /** She reaches the visit target: listeners get `rect` (default: the rect asked for). */
  settle(rect?: PerchRect): void;
  /** She has landed after a visit ended (RB46). */
  landHome(): void;
  listenerCount(): number;
}

function fakePerch(canTravel = true): FakePerch {
  const listeners = new Set<(rect: PerchRect) => void>();
  const returnListeners = new Set<() => void>();
  let visiting: PerchRect | null = null;
  const perch: FakePerch = {
    visit: vi.fn((rect: PerchRect) => {
      if (!canTravel) return false;
      visiting = { ...rect };
      return true;
    }),
    endVisit: vi.fn(() => {
      visiting = null;
    }),
    isVisiting: vi.fn(() => visiting !== null),
    canTravel: vi.fn(() => canTravel),
    onVisitSettled(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onReturnSettled(listener) {
      returnListeners.add(listener);
      return () => {
        returnListeners.delete(listener);
      };
    },
    settle(rect) {
      const at = rect ?? visiting;
      if (at === null) throw new Error("not visiting");
      for (const listener of [...listeners]) listener({ ...at });
    },
    landHome() {
      for (const listener of [...returnListeners]) listener();
    },
    listenerCount: () => listeners.size + returnListeners.size,
  };
  return perch;
}

interface Harness {
  controller: WorkPresenceController;
  perch: FakePerch;
  sent: StageWorkPresence[];
  phases(): string[];
  last(): StageWorkPresence | undefined;
  setHere(rect: PresenceRect | null): void;
  setUi(state: Partial<StageUiOpenState>): void;
}

function harness(
  over: Partial<Omit<WorkPresenceDeps, "perch">> & { canTravel?: boolean } = {},
): Harness {
  const { canTravel, ...depsOver } = over;
  const perch = fakePerch(canTravel ?? true);
  const sent: StageWorkPresence[] = [];
  let here: PresenceRect | null = { ...HOME };
  let ui: StageUiOpenState = { askOpen: false, logOpen: false, balloonOpen: false };
  const controller = new WorkPresenceController({
    enabled: () => true,
    perch,
    pauseReason: () => null,
    displays: () => [MAIN],
    toLogical: (rect) => rect,
    stageSize: () => STAGE,
    // A window that does not grow: her balloon opens above her everywhere.
    grownSize: () => STAGE,
    currentStageRect: () => here,
    reach: () => REACH,
    uiOpen: () => ui,
    sendToStage: (msg) => sent.push(msg),
    now: () => Date.now(),
    setTimeout,
    clearTimeout,
    ...depsOver,
  });
  return {
    controller,
    perch,
    sent,
    phases: () => sent.map((m) => m.phase),
    last: () => sent.at(-1),
    setHere: (rect) => {
      here = rect;
    },
    setUi: (state) => {
      ui = { ...ui, ...state };
    },
  };
}

/** Records a reply as soon as it settles, so a test can tell "not yet" from "ready". */
function track(reply: Promise<WorkTargetReply>): { value: WorkTargetReply | null } {
  const box: { value: WorkTargetReply | null } = { value: null };
  void reply.then((value) => {
    box.value = value;
  });
  return box;
}

function placementFor(target: WorkTarget, reach = REACH): WorkPlacement {
  const placed = placeForTarget({ target, stageSize: STAGE, reach, displays: [MAIN] });
  if (placed === null) throw new Error("expected a placement");
  return placed;
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("WorkPresenceController: a trip", () => {
  it("press: travel, then arrive and reach in order; ready once the stage says the hand is there", async () => {
    const h = harness();
    const reply = track(h.controller.handle(PRESS));
    const placed = placementFor(PRESS);
    expect(h.perch.visit).toHaveBeenCalledTimes(1);
    expect(h.perch.visit).toHaveBeenCalledWith(placed.stageRect);
    expect(h.phases()).toEqual(["travel"]);
    expect(h.last()).toMatchObject({ targetId: "t-press", kind: "press", side: placed.side });

    h.perch.settle();
    expect(h.phases()).toEqual(["travel", "arrive", "reach"]);
    const reach = h.last();
    expect(reach?.handTarget).toEqual(placed.handTarget);
    expect(reach?.modelShiftPx).toBe(placed.modelShiftPx);
    await flush();
    expect(reply.value).toBeNull();

    h.controller.onStageReady("t-press");
    await flush();
    expect(reply.value).toEqual({ outcome: "ready" });
  });

  it("answers ready at 1,200 ms when the stage never reports, for a flight to a new window", async () => {
    const h = harness();
    const reply = track(h.controller.handle(PRESS));
    h.perch.settle();
    await vi.advanceTimersByTimeAsync(1199);
    expect(reply.value).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(reply.value).toEqual({ outcome: "ready" });
  });

  it("answers ready by 400 ms for a reach in the window she is already at", async () => {
    const h = harness();
    h.setHere(placementFor(PRESS).stageRect);
    const reply = track(h.controller.handle(PRESS));
    await vi.advanceTimersByTimeAsync(399);
    expect(reply.value).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(reply.value).toEqual({ outcome: "ready" });
  });

  it("ignores a ready report for another target", async () => {
    const h = harness();
    const reply = track(h.controller.handle(PRESS));
    h.perch.settle();
    h.controller.onStageReady("someone-else");
    await flush();
    expect(reply.value).toBeNull();
  });

  it("type: arrive, then work, and ready as soon as her window has settled", async () => {
    const h = harness();
    const reply = track(h.controller.handle(TYPE));
    await flush();
    expect(reply.value).toBeNull();
    h.perch.settle();
    expect(h.phases()).toEqual(["travel", "arrive", "work"]);
    expect(h.last()?.handTarget).toBeNull();
    await flush();
    expect(reply.value).toEqual({ outcome: "ready" });
  });

  it("look: arrive, then look toward the window, and ready once settled", async () => {
    const h = harness();
    const reply = track(h.controller.handle(LOOK));
    h.perch.settle();
    expect(h.phases()).toEqual(["travel", "arrive", "look"]);
    expect(h.last()?.lookDir).not.toBeNull();
    await flush();
    expect(reply.value).toEqual({ outcome: "ready" });
  });

  it("pointer: reaches toward the click with the placement's model shift", () => {
    const h = harness();
    void h.controller.handle(POINTER);
    const placed = placementFor(POINTER);
    h.perch.settle();
    expect(h.phases()).toEqual(["travel", "arrive", "reach"]);
    expect(h.last()?.handTarget).toEqual(placed.handTarget);
    expect(h.last()?.modelShiftPx).toBe(placed.modelShiftPx);
  });
});

describe("WorkPresenceController: no wait", () => {
  function expectNoPerchCalls(perch: FakePerch): void {
    expect(perch.visit).not.toHaveBeenCalled();
    expect(perch.endVisit).not.toHaveBeenCalled();
    expect(perch.canTravel).not.toHaveBeenCalled();
    expect(perch.isVisiting).not.toHaveBeenCalled();
  }

  const gatedCases: [string, Partial<Omit<WorkPresenceDeps, "perch">>][] = [
    ["the setting is off", { enabled: () => false }],
    ["presence is paused", { pauseReason: (): PerchPauseReason => "game-mode" }],
    [
      "the message box is open",
      { uiOpen: () => ({ askOpen: true, logOpen: false, balloonOpen: false }) },
    ],
    ["the log is open", { uiOpen: () => ({ askOpen: false, logOpen: true, balloonOpen: false }) }],
  ];

  for (const [why, over] of gatedCases) {
    it(`is gated at once with zero perch calls when ${why}, and shows the datapad in place`, async () => {
      const h = harness(over);
      const reply = track(h.controller.handle(PRESS));
      await flush();
      expect(reply.value).toEqual({ outcome: "gated" });
      expectNoPerchCalls(h.perch);
      expect(h.sent).toHaveLength(1);
      expect(h.last()).toMatchObject({
        phase: "work",
        kind: "datapad",
        targetId: null,
        handTarget: null,
      });
    });
  }

  it("RB19(a): a fullscreen target (covers its display's full bounds) is gated", async () => {
    const h = harness();
    const fullscreen: WorkTarget = {
      ...TYPE,
      windowRect: { x: 0, y: 0, width: 1600, height: 900 },
    };
    const reply = track(h.controller.handle(fullscreen));
    await flush();
    expect(reply.value).toEqual({ outcome: "gated" });
    expectNoPerchCalls(h.perch);
    expect(h.last()).toMatchObject({ phase: "work", kind: "datapad", targetId: null });
  });

  it("RB19(a): within 1 px of the bounds still counts as fullscreen", async () => {
    const h = harness();
    const nearly: WorkTarget = {
      ...TYPE,
      windowRect: { x: 0.5, y: 1, width: 1599, height: 898.5 },
    };
    const reply = track(h.controller.handle(nearly));
    await flush();
    expect(reply.value).toEqual({ outcome: "gated" });
  });

  it("RB19(a): a maximized window (covers only the work area) is not fullscreen", () => {
    const h = harness();
    const maximized: WorkTarget = { ...TYPE, windowRect: { ...MAIN.workArea } };
    void h.controller.handle(maximized);
    expect(h.perch.visit).toHaveBeenCalledTimes(1);
    expect(h.phases()).toEqual(["travel"]);
  });

  it("RB19(a): with display bounds unknown there is no fullscreen check", () => {
    const noBounds: PerchDisplay = {
      id: "main",
      workArea: { ...MAIN.workArea },
      scaleFactor: 1,
      primary: true,
    };
    const h = harness({ displays: () => [noBounds] });
    const covering: WorkTarget = { ...TYPE, windowRect: { x: 0, y: 0, width: 1600, height: 900 } };
    void h.controller.handle(covering);
    expect(h.perch.visit).toHaveBeenCalledTimes(1);
  });

  it("portal-only (cannot travel): cannot-move at once and she looks toward the target", async () => {
    const h = harness({ canTravel: false });
    const reply = track(h.controller.handle(PRESS));
    await flush();
    expect(reply.value).toEqual({ outcome: "cannot-move" });
    expect(h.perch.visit).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(1);
    const look = h.last();
    expect(look?.phase).toBe("look");
    expect(look?.targetId).toBeNull();
    expect(look?.lookDir).not.toBeNull();
    const { dx, dy } = look?.lookDir ?? { dx: 0, dy: 0 };
    expect(Math.hypot(dx, dy)).toBeCloseTo(1, 6);
    // The calculator is up and to the left of her home corner.
    expect(dx).toBeLessThan(0);
    expect(dy).toBeLessThan(0);
    expect(look?.side).toBe("left");
  });

  it("cannot-move when no placement fits (no shoulder can reach)", async () => {
    const h = harness({ reach: () => ({ ...REACH, radiusPx: 0 }) });
    const reply = track(h.controller.handle(PRESS));
    await flush();
    expect(reply.value).toEqual({ outcome: "cannot-move" });
    expect(h.perch.visit).not.toHaveBeenCalled();
    expect(h.last()?.phase).toBe("look");
  });

  it("before the renderer reports her arm: a press cannot be placed, a window-side kind can", async () => {
    const h = harness({ reach: () => null });
    const press = track(h.controller.handle(PRESS));
    await flush();
    expect(press.value).toEqual({ outcome: "cannot-move" });
    void h.controller.handle(TYPE);
    expect(h.perch.visit).toHaveBeenCalledTimes(1);
    expect(h.perch.visit).toHaveBeenCalledWith(placementFor(TYPE).stageRect);
  });
});

describe("WorkPresenceController: one continuous visit", () => {
  it("a second target 50 ms later answers the first ready at once and retargets without going home", async () => {
    const h = harness();
    const first = track(h.controller.handle(PRESS));
    await vi.advanceTimersByTimeAsync(50);
    expect(first.value).toBeNull();
    const second = track(h.controller.handle(POINTER));
    await flush();
    expect(first.value).toEqual({ outcome: "ready" });
    expect(second.value).toBeNull();
    expect(h.perch.visit).toHaveBeenCalledTimes(2);
    expect(h.perch.endVisit).not.toHaveBeenCalled();
    expect(h.phases()).not.toContain("return");
    expect(h.phases()).not.toContain("home");

    h.perch.settle();
    expect(h.last()).toMatchObject({ phase: "reach", targetId: "t-pointer" });
    h.controller.onStageReady("t-press");
    await flush();
    expect(second.value).toBeNull();
    h.controller.onStageReady("t-pointer");
    await flush();
    expect(second.value).toEqual({ outcome: "ready" });
  });

  it("a target held in place mid-flight: the earlier visit's arrival sends no stale cues", async () => {
    const h = harness();
    void h.controller.handle(PRESS);
    h.setUi({ askOpen: true });
    const held = track(h.controller.handle(TYPE));
    await flush();
    expect(held.value).toEqual({ outcome: "gated" });
    h.perch.settle();
    expect(h.phases()).toEqual(["travel", "work"]);
    expect(h.last()).toMatchObject({ kind: "datapad", targetId: null });
  });

  it("ten presses in a second: every earlier wait is answered at once", async () => {
    const h = harness();
    const replies = [];
    for (let i = 0; i < 10; i += 1) {
      replies.push(track(h.controller.handle({ ...PRESS, targetId: `p${i}` })));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(replies.slice(0, 9).map((r) => r.value)).toEqual(
      Array.from({ length: 9 }, () => ({ outcome: "ready" })),
    );
    expect(h.perch.endVisit).not.toHaveBeenCalled();
  });
});

describe("WorkPresenceController: in the way of a click or look she cannot move for (I4)", () => {
  /** She stands at the calculator for a typing trip; returns where she stands. */
  function atWork(h: Harness): PresenceRect {
    const at = placementFor(TYPE).stageRect;
    void h.controller.handle(TYPE);
    h.perch.settle();
    h.setHere(at);
    return at;
  }

  function pointerAt(x: number, y: number): WorkTarget {
    return { targetId: "t-click", kind: "pointer", windowRect: KCALC_WINDOW, clickPoint: { x, y } };
  }

  it("a pointer held in place with the click within 8 px of her window: she goes home first", async () => {
    const h = harness();
    const at = atWork(h);
    h.setUi({ askOpen: true });
    // 6 px left of her window: inside the 8 px clearance.
    const reply = track(h.controller.handle(pointerAt(at.x - 6, at.y + 40)));
    await flush();
    expect(reply.value).toEqual({ outcome: "gated" });
    expect(h.perch.endVisit).toHaveBeenCalledTimes(1);
    expect(h.phases()).toEqual(["travel", "arrive", "work", "return", "work"]);
    expect(h.last()).toMatchObject({ kind: "datapad", targetId: null });
    // Home and showing the datapad in place: the turn end sends her nowhere else.
    h.controller.onTurnEnded(false);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(h.last()?.phase).toBe("home");
    expect(h.perch.endVisit).toHaveBeenCalledTimes(1);
  });

  it("a pointer held in place with the click clear of her window: she stays", async () => {
    const h = harness();
    const at = atWork(h);
    h.setUi({ askOpen: true });
    void h.controller.handle(pointerAt(at.x - 9, at.y + 40));
    expect(h.perch.endVisit).not.toHaveBeenCalled();
    expect(h.phases()).toEqual(["travel", "arrive", "work", "work"]);
  });

  it("a look she cannot go to (no travel now), over the window she stands by: she goes home", async () => {
    const h = harness();
    const at = atWork(h);
    h.perch.canTravel.mockReturnValue(false);
    const overlapping: WorkTarget = {
      targetId: "t-look2",
      kind: "look",
      windowRect: { x: at.x + at.width - 20, y: at.y, width: 300, height: 300 },
    };
    const reply = track(h.controller.handle(overlapping));
    await flush();
    expect(reply.value).toEqual({ outcome: "cannot-move" });
    expect(h.perch.endVisit).toHaveBeenCalledTimes(1);
    expect(h.phases().slice(-2)).toEqual(["return", "look"]);
  });

  it("a look she cannot go to, at a window clear of her (by more than 8 px): she stays", () => {
    const h = harness();
    const at = atWork(h);
    h.perch.canTravel.mockReturnValue(false);
    const clear: WorkTarget = {
      targetId: "t-look3",
      kind: "look",
      windowRect: { x: at.x + at.width + 9, y: at.y, width: 300, height: 300 },
    };
    void h.controller.handle(clear);
    expect(h.perch.endVisit).not.toHaveBeenCalled();
    expect(h.last()?.phase).toBe("look");
  });

  it("a press or typing held in place never sends her home, even over her", () => {
    const h = harness();
    const at = atWork(h);
    h.setUi({ askOpen: true });
    void h.controller.handle({ ...TYPE, targetId: "t-type2", windowRect: { ...at } });
    void h.controller.handle({ ...PRESS, targetId: "t-press2", elementRect: { ...at } });
    expect(h.perch.endVisit).not.toHaveBeenCalled();
  });

  it("with no trip the check reads nothing from the perch or her window", () => {
    const currentStageRect = vi.fn(() => HOME);
    const h = harness({ currentStageRect });
    h.setUi({ askOpen: true });
    void h.controller.handle(pointerAt(HOME.x + 10, HOME.y + 10));
    expect(currentStageRect).not.toHaveBeenCalled();
    expect(h.perch.endVisit).not.toHaveBeenCalled();
  });
});

describe("WorkPresenceController: pause", () => {
  it("a pause mid-flight answers the pending wait gated, ends the visit and sends her home", async () => {
    const h = harness();
    const reply = track(h.controller.handle(PRESS));
    await vi.advanceTimersByTimeAsync(200);
    h.controller.onPause();
    await flush();
    expect(reply.value).toEqual({ outcome: "gated" });
    expect(h.perch.endVisit).toHaveBeenCalledTimes(1);
    expect(h.last()?.phase).toBe("home");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a pause while she works at the window ends the visit too", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    await flush();
    h.controller.onPause();
    expect(h.perch.endVisit).toHaveBeenCalledTimes(1);
    expect(h.last()?.phase).toBe("home");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a pause with nothing shown does nothing", () => {
    const h = harness();
    h.controller.onPause();
    expect(h.sent).toEqual([]);
    expect(h.perch.endVisit).not.toHaveBeenCalled();
    expect(h.perch.isVisiting).not.toHaveBeenCalled();
  });
});

describe("WorkPresenceController: the perch drops her visit (I1)", () => {
  it("the visit ending under a waiting trip: home at the cap, the wait answered gated", async () => {
    const h = harness();
    const reply = track(h.controller.handle(PRESS));
    // The perch dropped the visit on its own (its bridge failed, the setting went off).
    h.perch.endVisit();
    h.perch.endVisit.mockClear();
    await vi.advanceTimersByTimeAsync(1_199);
    expect(reply.value).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(reply.value).toEqual({ outcome: "gated" });
    expect(h.phases()).toEqual(["travel", "home"]);
    expect(h.last()).toMatchObject({ targetId: null });
    expect(h.perch.endVisit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    // The trip is over: a turn end afterwards has nothing to finish.
    h.controller.onTurnEnded(true);
    expect(h.phases()).toEqual(["travel", "home"]);
  });

  it("a visit still under way at the cap answers ready, as before", async () => {
    const h = harness();
    const reply = track(h.controller.handle(PRESS));
    await vi.advanceTimersByTimeAsync(1_200);
    expect(reply.value).toEqual({ outcome: "ready" });
    expect(h.phases()).toEqual(["travel"]);
  });

  it("perch statuses that end presence: paused and unsupported", () => {
    const states: PerchStatus["state"][] = [
      "off",
      "idle",
      "perched",
      "dodging",
      "paused",
      "unsupported",
    ];
    expect(states.filter((state) => perchStatusEndsPresence({ state }))).toEqual([
      "paused",
      "unsupported",
    ]);
  });

  it("the bridge failing to start on her first trip: home, and the wait answered gated", async () => {
    let presence: WorkPresenceController | null = null;
    const perch = new WindowPerchController({
      backend: "kwin-wayland",
      platform: "linux",
      getLayout: async () => null,
      getDisplays: () => [MAIN],
      getCursorPoint: () => null,
      getStageBounds: () => ({ ...HOME }),
      setStageBounds: () => undefined,
      now: () => Date.now(),
      kwin: {
        appId: "astra-navi-desktop",
        title: "Astra Navi",
        scriptDir: "/nonexistent",
        createBridge: () => ({
          running: false,
          start: async () => false,
          sendMove: () => undefined,
          sendRestore: () => undefined,
          stop: async () => undefined,
        }),
      },
      // As src/main/index.ts wires it.
      onStatusChange: (status) => {
        if (perchStatusEndsPresence(status)) presence?.onPause();
      },
    });
    perch.syncGate({
      enabled: false,
      travel: true,
      windowVisible: true,
      windowMode: "floating",
      handsOff: false,
      gameActive: false,
      screenLocked: false,
    });
    expect(perch.canTravel()).toBe(true);
    const sent: StageWorkPresence[] = [];
    presence = new WorkPresenceController({
      enabled: () => true,
      perch,
      pauseReason: () => null,
      displays: () => [MAIN],
      toLogical: (rect) => rect,
      stageSize: () => STAGE,
      grownSize: () => GROWN,
      currentStageRect: () => perch.getLiveStageBounds(),
      reach: () => REACH,
      uiOpen: () => ({ askOpen: false, logOpen: false, balloonOpen: false }),
      sendToStage: (msg) => sent.push(msg),
      now: () => Date.now(),
      setTimeout,
      clearTimeout,
    });
    try {
      const reply = track(presence.handle(TYPE));
      await flush();
      expect(reply.value).toEqual({ outcome: "gated" });
      expect(sent.map((m) => m.phase)).toEqual(["travel", "home"]);
      expect(perch.isVisiting()).toBe(false);
      expect(perch.canTravel()).toBe(false);
    } finally {
      presence.dispose();
      await perch.dispose();
    }
  });
});

describe("WorkPresenceController: done, linger and home", () => {
  const OPEN = { askOpen: false, logOpen: false, balloonOpen: true };
  const CLOSED = { askOpen: false, logOpen: false, balloonOpen: false };

  it("RB34: with the balloon still open she returns 8 s after it was first reported open, balloon and all", async () => {
    const h = harness();
    void h.controller.handle(PRESS);
    h.perch.settle();
    h.controller.onStageReady("t-press");
    await vi.advanceTimersByTimeAsync(3_000);
    h.controller.onTurnEnded(true);
    expect(h.last()?.phase).toBe("done");
    await vi.advanceTimersByTimeAsync(100);
    h.controller.onUiOpenState(OPEN);
    const afterDone = h.sent.length;
    await vi.advanceTimersByTimeAsync(7_999);
    expect(h.phases()).not.toContain("return");
    expect(h.perch.endVisit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // Only `return`: main never asks the renderer to hide the reply; it rides home with her.
    expect(h.phases().slice(afterDone)).toEqual(["return"]);
    expect(h.last()).toMatchObject({ phase: "return", targetId: null, kind: null });
    expect(h.perch.endVisit).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    // The balloon closing later, at home, changes nothing.
    h.controller.onUiOpenState(CLOSED);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.phases().slice(afterDone)).toEqual(["return"]);
  });

  it("RB34: the balloon closed 3 s after it opened: return 2,500 ms later, at 5.5 s", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    h.controller.onTurnEnded(true);
    h.controller.onUiOpenState(OPEN);
    await vi.advanceTimersByTimeAsync(3_000);
    h.controller.onUiOpenState(CLOSED);
    await vi.advanceTimersByTimeAsync(2_499);
    expect(h.phases()).not.toContain("return");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.last()?.phase).toBe("return");
    expect(h.perch.endVisit).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("RB34: the balloon closed at 7 s: the reading cap at 8 s comes first", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    h.controller.onTurnEnded(true);
    h.controller.onUiOpenState(OPEN);
    await vi.advanceTimersByTimeAsync(7_000);
    h.controller.onUiOpenState(CLOSED);
    await vi.advanceTimersByTimeAsync(999);
    expect(h.phases()).not.toContain("return");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.last()?.phase).toBe("return");
  });

  it("RB34: a new target 6 s into the reading cancels the pending return", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    h.controller.onTurnEnded(true);
    h.controller.onUiOpenState(OPEN);
    await vi.advanceTimersByTimeAsync(6_000);
    void h.controller.handle(POINTER);
    expect(h.last()).toMatchObject({ phase: "travel", targetId: "t-pointer" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.phases()).not.toContain("return");
    expect(h.perch.endVisit).not.toHaveBeenCalled();
    expect(h.perch.visit).toHaveBeenCalledTimes(2);
  });

  it("RB20: with reply text and no balloon report at all, she returns 20 s after the turn end", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    await vi.advanceTimersByTimeAsync(5_000);
    h.controller.onTurnEnded(true);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(h.phases()).not.toContain("return");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.last()?.phase).toBe("return");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("RB20: a balloon close reported before it was ever open starts no linger", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    h.controller.onTurnEnded(true);
    h.controller.onUiOpenState({ askOpen: false, logOpen: false, balloonOpen: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.phases()).not.toContain("return");
  });

  it("the balloon opening again during the linger holds her until the reading cap from its first opening", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    h.controller.onTurnEnded(true);
    h.controller.onUiOpenState(OPEN);
    h.controller.onUiOpenState(CLOSED);
    await vi.advanceTimersByTimeAsync(2_000);
    h.controller.onUiOpenState(OPEN);
    // Past the linger from the close: the open balloon keeps her.
    await vi.advanceTimersByTimeAsync(5_999);
    expect(h.phases()).not.toContain("return");
    // 8 s after the balloon was first seen open, not after it opened again.
    await vi.advanceTimersByTimeAsync(1);
    expect(h.last()?.phase).toBe("return");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("without reply text: return 2,500 ms after the turn ends", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    h.controller.onTurnEnded(false);
    expect(h.last()?.phase).toBe("done");
    await vi.advanceTimersByTimeAsync(2_499);
    expect(h.phases()).not.toContain("return");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.last()?.phase).toBe("return");
    expect(h.perch.endVisit).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a target during the linger cancels the return", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    h.controller.onTurnEnded(false);
    await vi.advanceTimersByTimeAsync(2_000);
    void h.controller.handle(PRESS);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.phases()).not.toContain("return");
    expect(h.perch.endVisit).not.toHaveBeenCalled();
    expect(h.perch.visit).toHaveBeenCalledTimes(2);
  });

  it("a second turn end in the same turn changes nothing", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    h.controller.onTurnEnded(false);
    await vi.advanceTimersByTimeAsync(2_000);
    h.controller.onTurnEnded(false);
    expect(h.phases().filter((p) => p === "done")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.last()?.phase).toBe("return");
  });

  it("a turn end with nothing shown does nothing and starts no timer", () => {
    const h = harness();
    h.controller.onTurnEnded(true);
    h.controller.onUiOpenState({ askOpen: false, logOpen: false, balloonOpen: false });
    expect(h.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("no turn end at all: home 20 s after the last target", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    await vi.advanceTimersByTimeAsync(5_000);
    void h.controller.handle(PRESS);
    h.perch.settle();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(h.phases()).not.toContain("return");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.last()?.phase).toBe("return");
    expect(h.perch.endVisit).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("RB36: turn activity restarts the stale-home measure while the turn runs", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    await vi.advanceTimersByTimeAsync(15_000);
    // A slow model: her words or a tool's status arrive long after the last target.
    h.controller.onTurnActivity();
    await vi.advanceTimersByTimeAsync(10_000);
    h.controller.onTurnActivity();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(h.phases()).not.toContain("return");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.last()?.phase).toBe("return");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("RB36: with no activity the stale-home still fires 20 s after the target", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(h.phases()).not.toContain("return");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.last()?.phase).toBe("return");
  });

  it("RB36: activity at rest or after the turn end changes nothing and starts no timer", async () => {
    const h = harness();
    h.controller.onTurnActivity();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.sent).toEqual([]);
    void h.controller.handle(TYPE);
    h.perch.settle();
    h.controller.onTurnEnded(false);
    await vi.advanceTimersByTimeAsync(2_000);
    h.controller.onTurnActivity();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.last()?.phase).toBe("return");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("in place (datapad, or a look from home): done at the turn end, then home with no visit to end", async () => {
    const h = harness({ canTravel: false });
    void h.controller.handle(PRESS);
    h.controller.onTurnEnded(false);
    expect(h.last()?.phase).toBe("done");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(h.last()?.phase).toBe("home");
    expect(h.perch.endVisit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a visit the perch ended on its own (a drag) ends at home, not with a return", async () => {
    const h = harness();
    void h.controller.handle(TYPE);
    h.perch.settle();
    h.perch.endVisit();
    h.perch.endVisit.mockClear();
    h.controller.onTurnEnded(false);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(h.last()?.phase).toBe("home");
    expect(h.perch.endVisit).not.toHaveBeenCalled();
  });
});

describe("WorkPresenceController: her balloon below her at a spot near the top (RB45, RB46)", () => {
  /** Sends her on a trip to `target`, and through her turn to `return`. */
  async function tripAndReturn(h: Harness, target: WorkTarget): Promise<void> {
    void h.controller.handle(target);
    h.perch.settle();
    h.controller.onStageReady(target.targetId);
    h.controller.onTurnEnded(false);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(h.phases().slice(-2)).toEqual(["done", "return"]);
  }

  function homes(h: Harness): number {
    return h.phases().filter((phase) => phase === "home").length;
  }

  it("a below placement says so on every visit cue; done, return and an above placement do not", async () => {
    const press = harness({ grownSize: () => GROWN });
    void press.controller.handle(TOP_PRESS);
    press.perch.settle();
    expect(press.phases()).toEqual(["travel", "arrive", "reach"]);
    for (const msg of press.sent) expect(msg.balloonBelow).toBe(true);

    for (const target of [
      { ...TYPE, windowRect: TOP_WINDOW },
      { ...LOOK, windowRect: TOP_WINDOW },
    ]) {
      const h = harness({ grownSize: () => GROWN });
      void h.controller.handle(target);
      h.perch.settle();
      expect(h.phases()).toEqual(["travel", "arrive", target.kind === "look" ? "look" : "work"]);
      for (const msg of h.sent) expect(msg.balloonBelow).toBe(true);
    }

    press.controller.onTurnEnded(false);
    await vi.advanceTimersByTimeAsync(2_500);
    for (const msg of press.sent.slice(3)) expect(Object.keys(msg)).not.toContain("balloonBelow");

    // The KCalc Six button is low enough for the grown window to fit above her.
    const above = harness({ grownSize: () => GROWN });
    void above.controller.handle(PRESS);
    above.perch.settle();
    expect(above.phases()).toEqual(["travel", "arrive", "reach"]);
    for (const msg of above.sent) expect(Object.keys(msg).sort()).toEqual(MESSAGE_KEYS);
  });

  it("after a below trip: return, then home once she has landed", async () => {
    const h = harness({ grownSize: () => GROWN });
    void h.controller.handle(TOP_PRESS);
    h.perch.settle();
    // A landing told while she is still out is not hers to answer.
    h.perch.landHome();
    expect(homes(h)).toBe(0);
    h.controller.onStageReady("t-top");
    h.controller.onTurnEnded(false);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(h.phases().slice(-2)).toEqual(["done", "return"]);
    expect(homes(h)).toBe(0);

    h.perch.landHome();
    expect(h.phases().slice(-1)).toEqual(["home"]);
    expect(h.last()).toEqual({
      phase: "home",
      targetId: null,
      kind: null,
      side: h.last()?.side,
      handTarget: null,
      modelShiftPx: 0,
      lookDir: null,
    });
    expect(vi.getTimerCount()).toBe(0);
    h.perch.landHome();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(homes(h)).toBe(1);
  });

  it("home comes at the 3,000 ms cap when the perch never tells of her landing", async () => {
    const h = harness({ grownSize: () => GROWN });
    await tripAndReturn(h, TOP_PRESS);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(homes(h)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.phases().slice(-1)).toEqual(["home"]);
    expect(vi.getTimerCount()).toBe(0);
    h.perch.landHome();
    expect(homes(h)).toBe(1);
  });

  it("no home when a new trip starts first", async () => {
    const h = harness({ grownSize: () => GROWN });
    await tripAndReturn(h, TOP_PRESS);
    const mark = h.sent.length;
    void h.controller.handle(TYPE);
    expect(h.phases().slice(mark)).toEqual(["travel"]);
    h.perch.landHome();
    await vi.advanceTimersByTimeAsync(3_500);
    expect(h.phases().slice(mark)).toEqual(["travel"]);
  });

  it("a pause while she flies home sends home itself, once; dispose leaves nothing waiting", async () => {
    const paused = harness({ grownSize: () => GROWN });
    await tripAndReturn(paused, TOP_PRESS);
    paused.controller.onPause();
    expect(paused.phases().slice(-1)).toEqual(["home"]);
    paused.perch.landHome();
    await vi.advanceTimersByTimeAsync(3_500);
    expect(homes(paused)).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    const disposed = harness({ grownSize: () => GROWN });
    await tripAndReturn(disposed, TOP_PRESS);
    disposed.controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(homes(disposed)).toBe(0);
  });

  it("RB55: work shown in place before she lands calls off the late home", async () => {
    const datapad = harness({ grownSize: () => GROWN });
    await tripAndReturn(datapad, TOP_PRESS);
    // He opened the ask box: the next target is shown where she is, as a datapad.
    datapad.setUi({ askOpen: true });
    const mark = datapad.sent.length;
    void datapad.controller.handle(PRESS);
    expect(datapad.phases().slice(mark)).toEqual(["work"]);
    expect(datapad.last()).toMatchObject({ kind: "datapad", targetId: null });
    datapad.perch.landHome();
    await vi.advanceTimersByTimeAsync(3_500);
    expect(datapad.phases().slice(mark)).toEqual(["work"]);

    // The same for a look from where she is, when she cannot travel.
    const look = harness({ grownSize: () => GROWN });
    await tripAndReturn(look, TOP_PRESS);
    look.perch.canTravel.mockReturnValue(false);
    const from = look.sent.length;
    void look.controller.handle(LOOK);
    expect(look.phases().slice(from)).toEqual(["look"]);
    look.perch.landHome();
    await vi.advanceTimersByTimeAsync(3_500);
    expect(look.phases().slice(from)).toEqual(["look"]);
  });

  it("an above trip sends no home after its return (RB34 unchanged)", async () => {
    const h = harness({ grownSize: () => GROWN });
    await tripAndReturn(h, PRESS);
    expect(vi.getTimerCount()).toBe(0);
    h.perch.landHome();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(homes(h)).toBe(0);
  });
});

describe("WorkPresenceController: geometry", () => {
  it("Windows mixed-DPI: toLogical converts windowRect, elementRect and clickPoint before placement", () => {
    const scale = 1.5;
    const toLogical = vi.fn((r: PresenceRect): PresenceRect => ({
      x: r.x / scale,
      y: r.y / scale,
      width: r.width / scale,
      height: r.height / scale,
    }));
    const h = harness({ toLogical });
    const physical: WorkTarget = {
      targetId: "t-dpi",
      kind: "press",
      windowRect: { x: 750, y: 300, width: 600, height: 780 },
      elementRect: { x: 1044, y: 747, width: 148.5, height: 82.5 },
      clickPoint: { x: 1118, y: 788 },
    };
    void h.controller.handle(physical);
    expect(toLogical).toHaveBeenCalledWith(physical.windowRect);
    expect(toLogical).toHaveBeenCalledWith(physical.elementRect);
    expect(toLogical).toHaveBeenCalledWith({ x: 1118, y: 788, width: 1, height: 1 });
    // At 150% the physical rects are the calculator and its Six button in DIP.
    const logical: WorkTarget = {
      targetId: "t-dpi",
      kind: "press",
      windowRect: KCALC_WINDOW,
      elementRect: SIX,
      clickPoint: { x: 1118 / scale, y: 788 / scale },
    };
    expect(h.perch.visit).toHaveBeenCalledWith(placementFor(logical).stageRect);
  });

  it("RB19(d): the hand target follows the rect she actually settled at (canvas == stage)", () => {
    const h = harness();
    void h.controller.handle(PRESS);
    const placed = placementFor(PRESS);
    const asked = placed.stageRect;
    h.perch.settle({ ...asked, x: asked.x + 30, y: asked.y - 20 });
    const hand = placed.handTarget ?? { x: Number.NaN, y: Number.NaN };
    expect(h.last()?.phase).toBe("reach");
    expect(h.last()?.handTarget?.x).toBeCloseTo(hand.x - 30, 9);
    expect(h.last()?.handTarget?.y).toBeCloseTo(hand.y + 20, 9);
  });

  it("RB19(d): with a canvas twice the window size the offset is scaled into canvas px", () => {
    const h = harness({ reach: () => REACH_2X });
    void h.controller.handle(PRESS);
    const placed = placementFor(PRESS, REACH_2X);
    const asked = placed.stageRect;
    h.perch.settle({ ...asked, x: asked.x + 30, y: asked.y - 20 });
    const hand = placed.handTarget ?? { x: Number.NaN, y: Number.NaN };
    expect(h.last()?.handTarget?.x).toBeCloseTo(hand.x - 60, 9);
    expect(h.last()?.handTarget?.y).toBeCloseTo(hand.y + 40, 9);
  });
});

describe("WorkPresenceController: what reaches the stage", () => {
  it("every payload has only the StageWorkPresence keys, and no strings beyond enums and the id", async () => {
    const h = harness();
    void h.controller.handle(PRESS);
    h.perch.settle();
    void h.controller.handle(POINTER);
    h.perch.settle({ x: 10, y: 20, width: 280, height: 430 });
    void h.controller.handle(TYPE);
    h.perch.settle();
    void h.controller.handle(LOOK);
    h.perch.settle();
    h.controller.onTurnEnded(true);
    h.controller.onUiOpenState({ askOpen: false, logOpen: false, balloonOpen: true });
    h.controller.onUiOpenState({ askOpen: false, logOpen: false, balloonOpen: false });
    await vi.advanceTimersByTimeAsync(2_500);
    h.setUi({ askOpen: true });
    void h.controller.handle(PRESS);
    const datapadHere = h.last();
    h.controller.onPause();
    const portal = harness({ canTravel: false });
    void portal.controller.handle(PRESS);
    const lookFromHere = portal.last();

    // RB21: cues shown where she stands carry no id, so the renderer never takes them for a trip.
    expect(datapadHere).toMatchObject({ phase: "work", kind: "datapad", targetId: null });
    expect(lookFromHere).toMatchObject({ phase: "look", targetId: null });
    const all = [...h.sent, ...portal.sent];
    expect(new Set(all.map((m) => m.phase))).toEqual(new Set(PHASES));
    const ids = new Set(["t-press", "t-pointer", "t-type", "t-look"]);
    const visitPhases = ["travel", "arrive", "reach", "work", "look"];
    for (const msg of all) {
      expect(Object.keys(msg).sort()).toEqual(MESSAGE_KEYS);
      expect(PHASES).toContain(msg.phase);
      expect(["left", "right"]).toContain(msg.side);
      if (msg.kind !== null) expect(KINDS).toContain(msg.kind);
      if (msg.targetId !== null) {
        expect(ids.has(msg.targetId)).toBe(true);
        expect(visitPhases).toContain(msg.phase);
      }
      expect(Number.isFinite(msg.modelShiftPx)).toBe(true);
      for (const [point, keys] of [
        [msg.handTarget, ["x", "y"]],
        [msg.lookDir, ["dx", "dy"]],
      ] as const) {
        if (point === null) continue;
        expect(Object.keys(point).sort()).toEqual([...keys]);
        for (const value of Object.values(point)) expect(Number.isFinite(value)).toBe(true);
      }
    }
  });
});

describe("WorkPresenceController: timers and teardown", () => {
  it("starts no timers at rest, and none are left once she is home", async () => {
    const h = harness();
    expect(vi.getTimerCount()).toBe(0);
    void h.controller.handle(TYPE);
    h.perch.settle();
    h.controller.onTurnEnded(false);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(h.last()?.phase).toBe("return");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("dispose answers a pending wait gated, clears every timer and stops listening", async () => {
    const h = harness();
    const reply = track(h.controller.handle(PRESS));
    // One listener for her arrivals, one for her landings (RB46).
    expect(h.perch.listenerCount()).toBe(2);
    h.controller.dispose();
    await flush();
    expect(reply.value).toEqual({ outcome: "gated" });
    expect(vi.getTimerCount()).toBe(0);
    expect(h.perch.listenerCount()).toBe(0);
    const after = track(h.controller.handle(PRESS));
    await flush();
    expect(after.value).toEqual({ outcome: "gated" });
    expect(h.perch.visit).toHaveBeenCalledTimes(1);
  });
});

describe("src/main/index.ts wiring", () => {
  /** A top-level function's body in src/main/index.ts, as written. */
  function body(source: string, name: string): string {
    const start = source.indexOf(`\nfunction ${name}(`);
    expect(start, name).toBeGreaterThan(-1);
    const end = source.indexOf("\n}\n", start);
    return source.slice(start, end);
  }

  it("RB22: the KDE setSize path and notifyStageSize follow the perch moving her, not the setting", () => {
    const source = readFileSync(join(import.meta.dirname, "../src/main/index.ts"), "utf8");
    const gate = body(source, "perchMayMoveStage");
    expect(gate).toContain("isMovingStage()");
    expect(gate).not.toContain("perchTravelOn");
    expect(gate).not.toContain("goWhereSheWorks");
    const resize = body(source, "resizeWindow");
    expect(resize).toContain("linuxDesktopEnv?.isKdeWayland && perchMayMoveStage()");
    expect(resize).toContain("if (perchMayMoveStage()) windowPerchController?.notifyStageSize");
  });

  it("RB67: on the KDE setSize path the perch is told her corner before Electron resizes her", () => {
    const source = readFileSync(join(import.meta.dirname, "../src/main/index.ts"), "utf8");
    const resize = body(source, "resizeWindow");
    const branch = resize.indexOf("linuxDesktopEnv?.isKdeWayland && perchMayMoveStage()");
    const call = "windowPerchController?.beforeStageResize(anchor);";
    const anchor = resize.indexOf(call);
    const setSize = resize.indexOf("mainWindow.setSize(size.width, size.height);");
    expect(branch).toBeGreaterThan(-1);
    expect(anchor).toBeGreaterThan(branch);
    expect(setSize).toBeGreaterThan(anchor);
    // Only there: the setBounds branches place her window themselves.
    expect(anchor).toBeLessThan(resize.indexOf('} else if (anchor === "top") {'));
    expect(resize.indexOf("beforeStageResize", anchor + call.length)).toBe(-1);
  });

  it("I1: a paused or unsupported perch, or the setting off mid-visit, sends her home", () => {
    const source = readFileSync(join(import.meta.dirname, "../src/main/index.ts"), "utf8");
    const sync = body(source, "syncWindowPerching");
    expect(sync).toContain("if (perchStatusEndsPresence(status)) workPresence?.onPause();");
    expect(sync).not.toContain('status.state === "paused") workPresence');
    const wasVisiting = sync.indexOf("const wasVisiting = windowPerchController.isVisiting();");
    const gate = sync.indexOf("windowPerchController.syncGate({ enabled, travel");
    const home = sync.indexOf("if (!travel && wasVisiting) workPresence?.onPause();");
    expect(wasVisiting).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(wasVisiting);
    expect(home).toBeGreaterThan(gate);
  });
});

describe("watchTurnEnd", () => {
  function run(events: BrainEvent[]): boolean[] {
    const told: boolean[] = [];
    const watch = watchTurnEnd((hasReplyText) => told.push(hasReplyText));
    for (const event of events) watch(event);
    return told;
  }

  /** Which events were told as turn activity (RB36), by type. */
  function activity(events: BrainEvent[]): string[] {
    const seen: string[] = [];
    let current = "";
    const watch = watchTurnEnd(
      () => undefined,
      () => seen.push(current),
    );
    for (const event of events) {
      current = event.type === "status" ? `status:${event.state}` : event.type;
      watch(event);
    }
    return seen;
  }

  const thinking: BrainEvent = {
    type: "status",
    state: "thinking",
    spoken: false,
    initiated: false,
  };
  const idle: BrainEvent = { type: "status", state: "idle" };

  it("tells once per turn, at reply-end, whether the reply had words", () => {
    expect(
      run([
        thinking,
        { type: "reply-start" },
        { type: "text", delta: "Done." },
        { type: "reply-end" },
        idle,
      ]),
    ).toEqual([true]);
  });

  it("a turn with no words ends at status idle with no text", () => {
    expect(run([thinking, idle])).toEqual([false]);
  });

  it("an error ends the turn", () => {
    expect(run([thinking, { type: "error", message: "x" }, idle])).toEqual([false]);
  });

  it("RB36: tells each event of a running turn as activity, and nothing at or after its end", () => {
    expect(
      activity([
        thinking,
        { type: "activity", label: "Reading a file" },
        { type: "reply-start" },
        { type: "text", delta: "Done." },
        { type: "reply-end" },
        idle,
        { type: "mood", mood: "happy" },
        thinking,
        { type: "text", delta: "" },
        { type: "error", message: "x" },
      ]),
    ).toEqual(["status:thinking", "activity", "reply-start", "text", "status:thinking", "text"]);
  });

  it("each turn is told on its own", () => {
    expect(
      run([
        thinking,
        { type: "text", delta: "One." },
        { type: "reply-end" },
        thinking,
        { type: "reply-end" },
        idle,
      ]),
    ).toEqual([true, false]);
  });
});
