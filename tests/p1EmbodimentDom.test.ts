import { afterEach, describe, expect, it, vi } from "vitest";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { standInStage } from "./helpers/stageStandIn.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

const MODEL = { url: "astranavi://model/1/astra.vrm", hash: "p1embodimentdom" };

let page: CompanionPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

describe("Phase 1 Embodiment DOM Wiring: #stage-2d, Semantic Tool/Speech Choreography, Occlusion & Cursor Gaze", () => {
  it("mounts dedicated #stage-2d, wires BrainEvent tool/speech choreography, pointer cursor gaze, and visibilitychange occlusion", async () => {
    const companion = await openCompanionPage({ model: MODEL });
    page = companion;
    const stage = standInStage();
    const win = companion.window;
    const doc = companion.document;

    // 1. Dedicated #stage-2d exists alongside #stage and starts hidden in 3D mode.
    const stage2d = companion.byId("stage-2d");
    expect(stage2d.hidden).toBe(true);

    // 2. Semantic zero-LLM tool choreography + outcome + streaming speech punctuation beats.
    const sendBrain = (ev: unknown): void => {
      companion.electron.windows[0]?.webContents.send("brain:event", ev);
    };
    sendBrain({ type: "status", state: "thinking" });
    sendBrain({ type: "activity", label: "Reading src/renderer/src/stage.ts" });
    sendBrain({ type: "reply-start" });
    sendBrain({ type: "text", delta: "Found it! Ready to continue?" });
    sendBrain({ type: "reply-end" });
    sendBrain({ type: "status", state: "idle" });
    await companion.settle();

    expect(stage.callsOf("applyToolActivityChoreography")).toEqual([
      ["Reading src/renderer/src/stage.ts"],
    ]);
    expect(stage.callsOf("applyToolOutcomeChoreography")).toEqual([["success"]]);
    expect(stage.callsOf("processSpeechTextDelta")).toEqual([
      ["Found it! Ready to continue?"],
    ]);

    // Error event triggers worried shrug outcome choreography.
    sendBrain({ type: "error", message: "Backend timed out" });
    await companion.settle();
    expect(stage.callsOf("applyToolOutcomeChoreography").at(-1)).toEqual(["error"]);

    // 3. Pointer move feeds geometry-only cursor direction into stage.
    win.dispatchEvent(new win.PointerEvent("pointermove", { clientX: 210, clientY: 120, bubbles: true }));
    expect(stage.callsOf("setDesktopCursorDirection").length).toBeGreaterThanOrEqual(1);

    // 4. Document visibilitychange drives stage.setOccluded(true/false).
    Object.defineProperty(doc, "visibilityState", { configurable: true, value: "hidden" });
    doc.dispatchEvent(new win.Event("visibilitychange"));
    Object.defineProperty(doc, "visibilityState", { configurable: true, value: "visible" });
    doc.dispatchEvent(new win.Event("visibilitychange"));
    expect(stage.callsOf("setOccluded")).toEqual([[true], [false]]);

    // 5. Clicking #stage-2d when visible opens chat just like #stage.
    stage2d.hidden = false;
    stage2d.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    expect(companion.isShown("ask")).toBe(true);
  }, testLimit(30_000));
});
