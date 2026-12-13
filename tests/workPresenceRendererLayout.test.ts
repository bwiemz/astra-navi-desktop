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
    // "Thinking" is up in her balloon before she sets off.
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
