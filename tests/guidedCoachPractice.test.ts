import { describe, expect, it } from "vitest";
import {
  GuidedCoach,
  GuidedCoachBlockedError,
  type CoachOverlayPayload,
  type CoachWindowTarget,
  type GuidedCoachChange,
  type GuidedCoachOptions,
  type GuidedCoachStepInput,
} from "../src/core/guidedCoachCore.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";

const WIN: CoachWindowTarget = {
  id: "w1",
  app: "blender",
  title: "Blender",
  pid: 42,
  x: 0,
  y: 0,
  width: 800,
  height: 600,
};
const RECT = { x: 100, y: 100, width: 80, height: 30 };

interface StubControl {
  name: string;
  kind: string;
  rect?: typeof RECT;
}

function makeRig(
  opts: {
    win?: CoachWindowTarget | null;
    controls?: StubControl[];
    extra?: GuidedCoachOptions;
  } = {},
) {
  const calls = { capture: 0, layout: 0, controls: 0, resolveWindow: 0 };
  const payloads: (CoachOverlayPayload | null)[] = [];
  const changes: GuidedCoachChange[] = [];
  const stubControls = opts.controls ?? [];
  // The stubs implement only the members the coach reads; the casts below say so.
  const spatialBinder = {
    capture: async () => {
      calls.capture += 1;
      return {
        window: { id: "own", app: "astra-navi", title: "Astra", bounds: WIN },
        excluded: false,
      };
    },
  } as unknown as SpatialContextBinder;
  const platformAdapter = {
    platform: "linux",
    windowManager: {
      layout: async () => {
        calls.layout += 1;
        return { windows: [] };
      },
    },
    accessibilityTree: {
      controls: async () => {
        calls.controls += 1;
        return {
          window: "w",
          more: 0,
          text: [],
          controls: stubControls.map((c, n) => ({ ...c, n, hidden: false })),
        };
      },
    },
  } as unknown as NonNullable<GuidedCoachOptions["platformAdapter"]>;
  const coach = new GuidedCoach({
    spatialBinder,
    platformAdapter,
    onHighlight: (p) => payloads.push(p),
    ...opts.extra,
  });
  coach.addSessionListener((_s, change) => changes.push(change));
  const resolveWindow = async (): Promise<CoachWindowTarget | null> => {
    calls.resolveWindow += 1;
    return opts.win === undefined ? WIN : opts.win;
  };
  return { coach, calls, payloads, changes, resolveWindow };
}

const PRACTICE = { lessonId: "l1", name: "Export" };
const step = (over: Partial<GuidedCoachStepInput> = {}): GuidedCoachStepInput => ({
  label: "Export it",
  instruction: "Use the export button.",
  control: "Export",
  ...over,
});

describe("GuidedCoach under a practice", () => {
  it("never probes the pointer and shows no ring when its own resolver finds no window", async () => {
    const rig = makeRig({ win: null });
    const s = await rig.coach.start("Export", {
      steps: [step(), step({ label: "Second" })],
      practice: PRACTICE,
      resolveWindow: rig.resolveWindow,
    });
    expect(rig.calls.capture).toBe(0);
    expect(rig.calls.layout).toBe(0);
    expect(rig.calls.controls).toBe(0);
    for (const st of s.steps) {
      expect(st.targetRect).toBeNull();
      expect(st.highlight).toBeNull();
      expect(st.status).toBe("active");
    }
    const next = await rig.coach.nextStep(s.sessionId);
    expect(next?.reanchorRequired).toBe(false);
    expect(next?.highlight).toBeNull();
  });

  it("does not fall back to the coach-wide resolveWindow", async () => {
    const rig = makeRig({ extra: { resolveWindow: async () => WIN } });
    const s = await rig.coach.start("Export", { steps: [step()], practice: PRACTICE });
    expect(s.currentStep?.windowTitle).toBeNull();
    expect(s.currentStep?.highlight).toBeNull();
  });

  it("rings only a control whose name matches", async () => {
    const unrelated = makeRig({ controls: [{ name: "Unrelated", kind: "button", rect: RECT }] });
    const a = await unrelated.coach.start("Export", {
      steps: [step()],
      practice: PRACTICE,
      resolveWindow: unrelated.resolveWindow,
    });
    expect(unrelated.calls.controls).toBeGreaterThan(0);
    expect(a.currentStep?.highlight).toBeNull();
    expect(a.currentStep?.targetRect).toBeNull();

    const match = makeRig({ controls: [{ name: "Export FBX", kind: "button", rect: RECT }] });
    const b = await match.coach.start("Export", {
      steps: [step()],
      practice: PRACTICE,
      resolveWindow: match.resolveWindow,
    });
    expect(b.currentStep?.groundingSource).toBe("accessibility");
    expect(b.currentStep?.targetRect).toEqual(RECT);
    expect(b.currentStep?.highlight?.selector).toBe("button:0");
    expect(match.calls.capture).toBe(0);
  });

  it("does not ring a control that matches only by role or the window-region fallback", async () => {
    // Role "export" matches the title token, the name does not; no control is named on the step.
    const rig = makeRig({ controls: [{ name: "Thing", kind: "export", rect: RECT }] });
    const s = await rig.coach.start("Export", {
      steps: [{ label: "Export", instruction: "Do it." }],
      practice: PRACTICE,
      resolveWindow: rig.resolveWindow,
    });
    expect(s.currentStep?.highlight).toBeNull();
    expect(s.currentStep?.groundingSource).toBe("none");
  });

  it("matches the step title tokens against names when the step names no control", async () => {
    const rig = makeRig({ controls: [{ name: "Export FBX", kind: "button", rect: RECT }] });
    const s = await rig.coach.start("Export", {
      steps: [{ label: "Export", instruction: "Do it." }],
      practice: PRACTICE,
      resolveWindow: rig.resolveWindow,
    });
    expect(s.currentStep?.highlight?.selector).toBe("button:0");
  });

  it("highlight false calls no window lookup, layout or controls and has no rect", async () => {
    const rig = makeRig({ controls: [{ name: "Export FBX", kind: "button", rect: RECT }] });
    const s = await rig.coach.start("Export", {
      steps: [step({ highlight: false })],
      practice: PRACTICE,
      resolveWindow: rig.resolveWindow,
    });
    // No step can highlight, so not even the practice's own resolver is asked at start.
    expect(rig.calls).toEqual({ capture: 0, layout: 0, controls: 0, resolveWindow: 0 });
    expect(s.currentStep?.targetRect).toBeNull();
    expect(s.currentStep?.highlight).toBeNull();
    expect(s.currentStep?.label).toBe("Export it");
    expect(rig.payloads.at(-1)?.label).toBe("Export it");
  });

  it("still refuses a private window its own resolver returns", async () => {
    const rig = makeRig({ win: { ...WIN, app: "1Password", title: "Vault" } });
    await expect(
      rig.coach.start("Export", {
        steps: [step()],
        practice: PRACTICE,
        resolveWindow: rig.resolveWindow,
      }),
    ).rejects.toBeInstanceOf(GuidedCoachBlockedError);
    expect(rig.coach.isPracticeActive()).toBe(false);
  });

  it("blocks over a password field named by the step's control", async () => {
    const rig = makeRig({
      controls: [{ name: "Export password", kind: "password text", rect: RECT }],
    });
    await expect(
      rig.coach.start("Export", {
        steps: [step()],
        practice: PRACTICE,
        resolveWindow: rig.resolveWindow,
      }),
    ).rejects.toMatchObject({ reason: "password-field" });
  });

  it("carries the practice on the session and the payload, and setPracticeNote emits it", async () => {
    const rig = makeRig();
    const s = await rig.coach.start("Export", {
      steps: [step()],
      practice: PRACTICE,
      resolveWindow: rig.resolveWindow,
    });
    expect(rig.coach.isPracticeActive()).toBe(true);
    expect(s.practice).toEqual(PRACTICE);
    expect(rig.payloads.at(-1)?.practice).toEqual(PRACTICE);

    const before = rig.payloads.length;
    rig.coach.setPracticeNote(s.sessionId, { say: "Look here", asking: "which-part" });
    expect(rig.payloads.length).toBe(before + 1);
    expect(rig.payloads.at(-1)?.practice).toEqual({
      ...PRACTICE,
      say: "Look here",
      asking: "which-part",
    });
    rig.coach.setPracticeNote(s.sessionId, { say: "Again" });
    expect(rig.payloads.at(-1)?.practice).toEqual({
      ...PRACTICE,
      say: "Again",
      asking: "which-part",
    });
    rig.coach.setPracticeNote(s.sessionId, null);
    expect(rig.payloads.at(-1)?.practice).toEqual(PRACTICE);
  });

  it("setPracticeNote is a no-op for a non-practice or stopped session", async () => {
    const rig = makeRig();
    const plain = await rig.coach.start("Export", {
      steps: [step()],
      resolveWindow: rig.resolveWindow,
    });
    const n = rig.payloads.length;
    rig.coach.setPracticeNote(plain.sessionId, { say: "x" });
    expect(rig.payloads.length).toBe(n);
    expect(rig.payloads.at(-1)).not.toHaveProperty("practice");
    expect(rig.coach.isPracticeActive()).toBe(false);

    const p = await rig.coach.start("Export", {
      steps: [step()],
      practice: PRACTICE,
      resolveWindow: rig.resolveWindow,
    });
    await rig.coach.stop(p.sessionId);
    const m = rig.payloads.length;
    rig.coach.setPracticeNote(p.sessionId, { say: "x" });
    expect(rig.payloads.length).toBe(m);
    expect(rig.coach.isPracticeActive()).toBe(false);
  });

  it("replaceStep on the current step re-emits once, keeps the session active and says replace", async () => {
    const rig = makeRig();
    const s = await rig.coach.start("Export", {
      steps: [step(), step({ label: "Second" })],
      practice: PRACTICE,
      resolveWindow: rig.resolveWindow,
    });
    const emitted = rig.payloads.length;
    const replaced = await rig.coach.replaceStep(
      s.sessionId,
      0,
      step({ label: "Hint: look left" }),
    );
    expect(replaced?.label).toBe("Hint: look left");
    expect(rig.payloads.length).toBe(emitted + 1);
    expect(rig.payloads.at(-1)?.label).toBe("Hint: look left");
    expect(rig.coach.getSession(s.sessionId)?.active).toBe(true);
    expect(rig.changes).toEqual(["start", "replace"]);
  });

  it("replaceStep on another index only stores it; bad index or session returns null", async () => {
    const rig = makeRig();
    const s = await rig.coach.start("Export", {
      steps: [step(), step({ label: "Second" })],
      practice: PRACTICE,
      resolveWindow: rig.resolveWindow,
    });
    const emitted = rig.payloads.length;
    expect(await rig.coach.replaceStep(s.sessionId, 1, step({ label: "Swapped" }))).toBeNull();
    expect(rig.payloads.length).toBe(emitted);
    expect(rig.changes).toEqual(["start"]);
    expect((await rig.coach.nextStep(s.sessionId))?.label).toBe("Swapped");
    expect(await rig.coach.replaceStep(s.sessionId, 5, step())).toBeNull();
    expect(await rig.coach.replaceStep(s.sessionId, -1, step())).toBeNull();
    expect(await rig.coach.replaceStep("nope", 0, step())).toBeNull();
    await rig.coach.stop(s.sessionId);
    expect(await rig.coach.replaceStep(s.sessionId, 0, step())).toBeNull();
  });

  it("sanitizes the control on start and replaceStep", async () => {
    const rig = makeRig({ controls: [{ name: "Export FBX", kind: "button", rect: RECT }] });
    const s = await rig.coach.start("Export", {
      steps: [step({ control: "<b>Nothing</b>" })],
      practice: PRACTICE,
      resolveWindow: rig.resolveWindow,
    });
    expect(s.currentStep?.highlight).toBeNull();
    const replaced = await rig.coach.replaceStep(
      s.sessionId,
      0,
      step({ control: "<i>Export</i>" }),
    );
    expect(replaced?.highlight?.selector).toBe("button:0");
  });
});

describe("GuidedCoach session listeners", () => {
  it("reports start, next, prev, repeat, reanchor, completed and stop", async () => {
    const rig = makeRig();
    const s = await rig.coach.start("Export", {
      steps: [step(), step({ label: "Two" })],
      practice: PRACTICE,
      resolveWindow: rig.resolveWindow,
    });
    await rig.coach.nextStep(s.sessionId);
    await rig.coach.prevStep(s.sessionId);
    await rig.coach.repeatStep(s.sessionId);
    await rig.coach.reanchor(s.sessionId);
    await rig.coach.nextStep(s.sessionId);
    await rig.coach.nextStep(s.sessionId);
    expect(rig.changes).toEqual(["start", "next", "prev", "repeat", "repeat", "next", "completed"]);
    await rig.coach.stop(s.sessionId);
    await rig.coach.stop(s.sessionId);
    expect(rig.changes.at(-1)).toBe("stop");
    expect(rig.changes.filter((c) => c === "stop")).toHaveLength(1);
  });

  it("a stop forced by hands-off goes through the listeners as stop", async () => {
    let handsOff = false;
    const rig = makeRig({ extra: { isHandsOff: () => handsOff } });
    const s = await rig.coach.start("Export", {
      steps: [step(), step()],
      practice: PRACTICE,
      resolveWindow: rig.resolveWindow,
    });
    handsOff = true;
    expect(await rig.coach.nextStep(s.sessionId)).toBeNull();
    expect(rig.changes).toEqual(["start", "stop"]);
  });

  it("survives a throwing listener and can be unsubscribed", async () => {
    const rig = makeRig();
    const seen: GuidedCoachChange[] = [];
    rig.coach.addSessionListener(() => {
      throw new Error("boom");
    });
    const off = rig.coach.addSessionListener((_s, c) => seen.push(c));
    const s = await rig.coach.start("Export", {
      steps: [step(), step()],
      resolveWindow: rig.resolveWindow,
    });
    off();
    await rig.coach.nextStep(s.sessionId);
    expect(seen).toEqual(["start"]);
    expect(rig.changes).toEqual(["start", "next"]);
  });

  it("a new session replaces an active one: old stop first, then new start, no extra highlight", async () => {
    const rig = makeRig();
    const first = await rig.coach.start("One", {
      steps: [step()],
      resolveWindow: rig.resolveWindow,
    });
    const order: string[] = [];
    rig.coach.addSessionListener((s, c) =>
      order.push(`${s.sessionId === first.sessionId ? "old" : "new"}:${c}`),
    );
    const emitted = rig.payloads.length;
    const second = await rig.coach.start("Two", {
      steps: [step()],
      resolveWindow: rig.resolveWindow,
    });
    expect(order).toEqual(["old:stop", "new:start"]);
    expect(rig.coach.getSession(first.sessionId)?.active).toBe(false);
    expect(rig.coach.getSession(second.sessionId)?.active).toBe(true);
    expect(rig.payloads.length).toBe(emitted + 1);
  });

  it("leaves the old session alone when the new start is refused", async () => {
    const rig = makeRig({ win: { ...WIN, app: "1Password", title: "Vault" } });
    const first = await rig.coach.start("One", { steps: [step()] });
    const order: string[] = [];
    rig.coach.addSessionListener((_s, c) => order.push(c));
    await expect(
      rig.coach.start("Two", { steps: [step()], resolveWindow: rig.resolveWindow }),
    ).rejects.toBeInstanceOf(GuidedCoachBlockedError);
    expect(order).toEqual([]);
    expect(rig.coach.getSession(first.sessionId)?.active).toBe(true);
  });

  it("leaves non-practice payloads without a practice key", async () => {
    const rig = makeRig();
    const s = await rig.coach.start("Export", {
      steps: [step()],
      resolveWindow: rig.resolveWindow,
    });
    expect(s).not.toHaveProperty("practice");
    expect(rig.payloads.at(-1)).not.toHaveProperty("practice");
  });
});

describe("GuidedCoach stale resolutions", () => {
  it("a closed session's late emit does not hide the live card", async () => {
    let hold: Promise<void> | null = null;
    let release: () => void = () => {};
    const payloads: (CoachOverlayPayload | null)[] = [];
    const coach = new GuidedCoach({ onHighlight: (p) => payloads.push(p) });
    const resolveWindow = async (): Promise<CoachWindowTarget | null> => {
      if (hold) {
        const wait = hold;
        hold = null;
        await wait;
      }
      return WIN;
    };
    const first = await coach.start("Export", {
      steps: [step({ label: "First card" })],
      practice: PRACTICE,
      resolveWindow,
    });
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stale = coach.replaceStep(first.sessionId, 0, step({ label: "First, replaced" }));
    const live = await coach.start("Rename", {
      steps: [step({ label: "Second card" })],
      practice: { lessonId: "l2", name: "Rename" },
    });
    expect(payloads.at(-1)?.label).toBe("Second card");
    release();
    await stale;
    expect(coach.getSession(first.sessionId)?.active).toBe(false);
    expect(coach.getSession(live.sessionId)?.active).toBe(true);
    expect(payloads.at(-1)?.label).toBe("Second card");
    expect(payloads.at(-1)?.sessionId).toBe(live.sessionId);
  });

  it("a stopped session with no other live one still hides the card", async () => {
    const payloads: (CoachOverlayPayload | null)[] = [];
    const coach = new GuidedCoach({ onHighlight: (p) => payloads.push(p) });
    await coach.start("Export", { steps: [step()], practice: PRACTICE });
    await coach.stop();
    expect(payloads.at(-1)).toBeNull();
  });

  it("a held repeatStep finishing after replaceStep does not bring back the old card", async () => {
    let hold: Promise<void> | null = null;
    let release: () => void = () => {};
    const payloads: (CoachOverlayPayload | null)[] = [];
    const coach = new GuidedCoach({ onHighlight: (p) => payloads.push(p) });
    const resolveWindow = async (): Promise<CoachWindowTarget | null> => {
      if (hold) {
        const wait = hold;
        hold = null;
        await wait;
      }
      return WIN;
    };
    const s = await coach.start("Export", {
      steps: [step({ label: "Old card" })],
      practice: PRACTICE,
      resolveWindow,
    });
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stale = coach.repeatStep(s.sessionId);
    const replaced = await coach.replaceStep(s.sessionId, 0, step({ label: "New card" }));
    expect(replaced?.label).toBe("New card");
    release();
    const late = await stale;
    expect(late?.label).toBe("New card");
    expect(coach.getSession(s.sessionId)?.currentStep?.label).toBe("New card");
    expect(payloads.at(-1)?.label).toBe("New card");
  });
});
