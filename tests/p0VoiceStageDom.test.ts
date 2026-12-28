import { afterEach, describe, expect, it, vi } from "vitest";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { standInStage } from "./helpers/stageStandIn.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

const MODEL = { url: "astra-model://model/1/test-character.pmx", hash: "p0dom1234567890" };

let page: CompanionPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

describe("P0 Stage DOM: Tactile Touch, Controls Island Quiet 1h, Reply Overflow Menu, T-1 Pill & Day-1 Wake-Up", () => {
  it("routes head horizontal rub to head-pat, cheek double-tap to playful reaction, and torso click to chat", async () => {
    const companion = await openCompanionPage({ model: MODEL });
    page = companion;
    const stage = standInStage();
    const win = companion.window;
    const canvas = companion.byId("stage");

    const ptr = (
      type: string,
      x: number,
      y: number,
    ): InstanceType<typeof win.PointerEvent> =>
      new win.PointerEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true });

    // 1. Horizontal rub on head (y ~ 0.37 * 430 = 159px) -> triggers head-pat without panning or opening chat.
    const framedBefore = stage.getFraming();
    canvas.dispatchEvent(ptr("pointerdown", 110, 159));
    win.dispatchEvent(ptr("pointermove", 155, 159));
    win.dispatchEvent(ptr("pointermove", 118, 159));
    win.dispatchEvent(ptr("pointerup", 118, 159));
    canvas.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));

    expect(stage.callsOf("handlePointerMove").length).toBeGreaterThanOrEqual(2);
    expect(stage.getFraming()).toEqual(framedBefore);
    expect(companion.isShown("ask")).toBe(false);

    // 2. Cheek double-tap (y ~ 0.44 * 430 = 189px) -> triggers playful cheek reaction without opening chat.
    canvas.dispatchEvent(ptr("pointerdown", 140, 189));
    win.dispatchEvent(ptr("pointerup", 140, 189));
    canvas.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    canvas.dispatchEvent(ptr("pointerdown", 140, 189));
    win.dispatchEvent(ptr("pointerup", 140, 189));
    canvas.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));

    expect(stage.callsOf("triggerPlayfulCheekReaction")).toHaveLength(1);
    expect(companion.isShown("ask")).toBe(false);

    // 3. Torso single-click (y ~ 0.56 * 430 = 241px) -> opens chat cleanly!
    canvas.dispatchEvent(ptr("pointerdown", 140, 241));
    win.dispatchEvent(ptr("pointerup", 140, 241));
    canvas.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));

    expect(companion.isShown("ask")).toBe(true);
  }, testLimit(30_000));

  it("toggles Quiet 1h / Tuck, ⋯ overflow menu, T-1 screen-info pill, and Day-1 Wake-Up card on the live stage", async () => {
    const companion = await openCompanionPage({
      model: MODEL,
      seed: async ({ config }) => {
        await config.update({ noticeShown: true });
      },
    });
    page = companion;
    // Drain the macrotask `setTimeout(sendPresence, 0)` scheduled by `app:ready` so it
    // never fires mid-test under parallel Vitest load and clobbers `pushPresence(...)`.
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    await companion.settle();

    // 1. Controls Island 1-click "Quiet 1h / Tuck" updates status pill to warm copy & collapses chat.
    companion.click("tb-quiet-tuck");
    expect(companion.text("status-pill-label")).toBe("Quiet for 1 hour");
    expect(companion.byId("status-pill").dataset["kind"]).toBe("quiet");
    expect(companion.document.body.dataset["avatarOnly"]).toBe("true");

    // Clicking again wakes her right back up.
    companion.click("tb-quiet-tuck");
    expect(companion.text("status-pill-label")).toBe("Ready");
    expect(companion.document.body.dataset["avatarOnly"]).toBe("false");

    // 2. Warm sleep copy ("Resting while you play") replaces "VRAM Yielded".
    companion.pushPresence({ asleep: true, asleepFor: "Hollow Knight" });
    await companion.settle();
    expect(companion.text("status-pill-label")).toBe("Resting while you play");
    // The plate has no room for the game's name: it is there when he points at it.
    expect(companion.byId("status-pill").title).toBe("Resting while you play (Hollow Knight)");
    companion.pushPresence({ asleep: false });
    await companion.settle();

    // 3. Calm T-1 "Using screen info · Start fresh topic" pill appears when tainted & clears on click.
    expect(companion.isShown("taint-context-pill")).toBe(false);
    companion.pushPresence({ contextTainted: true });
    await companion.settle();
    expect(companion.isShown("taint-context-pill")).toBe(true);
    expect(companion.text("taint-context-pill")).toContain("Using screen info");
    companion.click("taint-start-fresh");
    expect(companion.isShown("taint-context-pill")).toBe(false);

    // 4. Subtle ⋯ overflow menu holds "Report this reply" and "Forget the last message", hidden until opened.
    expect(companion.byId("live-overflow-menu").hidden).toBe(true);
    companion.push("brain:event", { type: "text", delta: "Here it is." });
    companion.push("brain:event", { type: "reply-end" });
    await companion.settle();
    companion.click("live-overflow-toggle");
    expect(companion.byId("live-overflow-menu").hidden).toBe(false);
    expect(companion.byId("live-overflow-toggle").getAttribute("aria-expanded")).toBe("true");

    // 5. Day-1 Wake-Up greeting card renders live download progress while brain downloads & dismisses cleanly.
    expect(companion.isShown("wakeup-card")).toBe(false);
    companion.push("app:state", {
      modelUrl: MODEL.url,
      modelHash: MODEL.hash,
      modelFraming: null,
      modelCredit: null,
      notice: "",
      showNotice: false,
      autoListen: false,
      fixedSize: false,
      windowMode: "floating",
      lowPowerStage: false,
      clickThrough: false,
      brainDownloading: { label: "Qwen3 9B", progress: 0.42 },
    });
    await companion.settle();
    expect(companion.isShown("wakeup-card")).toBe(true);
    expect(companion.text("wakeup-status")).toContain("42%");
    companion.click("wakeup-dismiss");
    expect(companion.isShown("wakeup-card")).toBe(false);
  }, testLimit(30_000));
});
