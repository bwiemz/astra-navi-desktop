import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { standInStage } from "./helpers/stageStandIn.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

const ROOT = resolve(import.meta.dirname, "..");

interface DomSandbox {
  window: Window;
  cleanup: () => void;
}

function createHappyDomSandbox(): DomSandbox {
  const win = new Window({ url: "http://127.0.0.1/index.html" });
  const target = globalThis as Record<string, unknown>;
  const keys = ["window", "document", "Event", "KeyboardEvent"] as const;
  const saved = keys.map((key) => ({
    key,
    had: Object.prototype.hasOwnProperty.call(target, key),
    value: target[key],
  }));
  target["window"] = win;
  target["document"] = win.document;
  target["Event"] = win.Event;
  target["KeyboardEvent"] = win.KeyboardEvent;
  return {
    window: win,
    cleanup: () => {
      for (const entry of saved) {
        if (entry.had) target[entry.key] = entry.value;
        else Reflect.deleteProperty(target, entry.key);
      }
      void win.happyDOM.close();
    },
  };
}

let activeSandbox: DomSandbox | null = null;
let activeCompanionPage: CompanionPage | null = null;

afterEach(async () => {
  if (activeCompanionPage) {
    const closing = activeCompanionPage;
    activeCompanionPage = null;
    await closing.close();
  }
  if (activeSandbox) {
    activeSandbox.cleanup();
    activeSandbox = null;
  }
});

describe("Phase 3 Controls Island & Stage Living Companion Polish", () => {
  it("forbids unsafe HTML sinks across controlsIsland.ts, stageLighting.ts, and stage.ts", () => {
    const forbidden = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
    for (const rel of [
      "src/renderer/src/controlsIsland.ts",
      "src/renderer/src/stageLighting.ts",
      "src/renderer/src/stage.ts",
    ]) {
      const source = readFileSync(join(ROOT, rel), "utf8");
      expect(forbidden.test(source), `Forbidden HTML sink in ${rel}`).toBe(false);
    }
  });

  it("provides pure lighting mood presets for Studio, Warm, Hologram, and Focus", async () => {
    const mod = (await import(
      /* @vite-ignore */ join(ROOT, "src/renderer/src/stageLighting.ts")
    )) as {
      STAGE_LIGHTING_MOODS: readonly string[];
      getStageLightingMoodState: (mood: string) => {
        skyColor: number[];
        sunColor: number[];
        ambientColor: number[];
        skyIntensity: number;
        sunIntensity: number;
        period: string;
      };
    };

    expect(mod.STAGE_LIGHTING_MOODS).toEqual(["studio", "warm", "hologram", "focus"]);
    for (const mood of mod.STAGE_LIGHTING_MOODS) {
      const state = mod.getStageLightingMoodState(mood);
      expect(state.skyColor).toHaveLength(3);
      expect(state.sunColor).toHaveLength(3);
      expect(state.ambientColor).toHaveLength(3);
      expect(state.skyIntensity).toBeGreaterThan(0);
      expect(state.sunIntensity).toBeGreaterThan(0);
    }
    // Mutating returned preset must not corrupt internal table
    const first = mod.getStageLightingMoodState("hologram");
    first.skyColor[0] = 999;
    expect(mod.getStageLightingMoodState("hologram").skyColor[0]).toBeLessThan(1);
  });

  it("toggles Hologram Shader, cycles Stage Lighting Moods (click + keyboard), and toggles Live Subtitles via textContent only", async () => {
    activeSandbox = createHappyDomSandbox();
    const island = activeSandbox.window.document.createElement("div");
    island.id = "controls-island";
    activeSandbox.window.document.body.append(island);

    const mod = (await import(
      /* @vite-ignore */ join(ROOT, "src/renderer/src/controlsIsland.ts")
    )) as {
      mountControlsIslandQuickPills: (
        container: unknown,
        opts?: Record<string, unknown>,
      ) => {
        getState: () => Record<string, unknown>;
        syncState: (patch: Record<string, unknown>) => Record<string, unknown>;
        toggleHologramShader: () => boolean;
        cycleLightingMood: (step?: 1 | -1) => string;
        toggleLiveSubtitles: () => boolean;
        unmount: () => void;
      };
    };

    const onHolo = vi.fn();
    const onMood = vi.fn();
    const onSubs = vi.fn();

    const ctrl = mod.mountControlsIslandQuickPills(island, {
      onToggleHologramShader: onHolo,
      onChangeLightingMood: onMood,
      onToggleLiveSubtitles: onSubs,
    });

    const holoBtn = island.querySelector("#ci-pill-hologram");
    const moodBtn = island.querySelector("#ci-pill-lighting");
    const subsBtn = island.querySelector("#ci-pill-subtitles");
    expect(holoBtn).not.toBeNull();
    expect(moodBtn).not.toBeNull();
    expect(subsBtn).not.toBeNull();

    expect(holoBtn?.textContent).toBe("Hologram");
    expect(moodBtn?.textContent).toBe("Light: Studio");
    expect(subsBtn?.textContent).toBe("Subtitles");

    // Toggle Cortana Hologram Shader (A-5)
    holoBtn?.dispatchEvent(new activeSandbox.window.Event("click"));
    expect(holoBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(holoBtn?.textContent).toBe("Hologram: On");
    expect(onHolo).toHaveBeenCalledWith(true, expect.objectContaining({ hologramShader: true }));

    // Cycle Stage Lighting Mood: Studio -> Warm -> Hologram -> Focus -> Studio
    moodBtn?.dispatchEvent(new activeSandbox.window.Event("click"));
    expect(moodBtn?.textContent).toBe("Light: Warm");
    expect(moodBtn?.getAttribute("data-lighting-mood")).toBe("warm");

    moodBtn?.dispatchEvent(new activeSandbox.window.Event("click"));
    expect(moodBtn?.textContent).toBe("Light: Hologram");

    moodBtn?.dispatchEvent(new activeSandbox.window.Event("click"));
    expect(moodBtn?.textContent).toBe("Light: Focus");

    moodBtn?.dispatchEvent(new activeSandbox.window.KeyboardEvent("keydown", { key: "ArrowLeft" }));
    expect(moodBtn?.textContent).toBe("Light: Hologram");

    moodBtn?.dispatchEvent(new activeSandbox.window.KeyboardEvent("keydown", { key: "ArrowRight" }));
    expect(moodBtn?.textContent).toBe("Light: Focus");

    moodBtn?.dispatchEvent(new activeSandbox.window.Event("click"));
    expect(moodBtn?.textContent).toBe("Light: Studio");
    expect(onMood).toHaveBeenCalledTimes(6);

    // Toggle Live Subtitles (V-6b)
    subsBtn?.dispatchEvent(new activeSandbox.window.Event("click"));
    expect(subsBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(subsBtn?.textContent).toBe("Subtitles: On");
    expect(onSubs).toHaveBeenCalledWith(true, expect.objectContaining({ liveSubtitles: true }));

    ctrl.unmount();
    expect(island.querySelector("#controls-island-quick-pills")).toBeNull();
  });

  it("enforces Click-Through Lock, Anti-Cheat, Hands-Off, and 0-FPS yield invariants", async () => {
    activeSandbox = createHappyDomSandbox();
    const island = activeSandbox.window.document.createElement("div");
    island.id = "controls-island";
    activeSandbox.window.document.body.append(island);

    const mod = (await import(
      /* @vite-ignore */ join(ROOT, "src/renderer/src/controlsIsland.ts")
    )) as {
      mountControlsIslandQuickPills: (
        container: unknown,
        opts?: Record<string, unknown>,
      ) => {
        getState: () => Record<string, unknown>;
        syncState: (patch: Record<string, unknown>) => Record<string, unknown>;
        toggleHologramShader: () => boolean;
        cycleLightingMood: (step?: 1 | -1) => string;
        toggleLiveSubtitles: () => boolean;
        unmount: () => void;
      };
    };

    const onHolo = vi.fn();
    const onMood = vi.fn();
    const onSubs = vi.fn();
    const ctrl = mod.mountControlsIslandQuickPills(island, {
      onToggleHologramShader: onHolo,
      onChangeLightingMood: onMood,
      onToggleLiveSubtitles: onSubs,
    });

    const row = island.querySelector("#controls-island-quick-pills");
    expect(row).not.toBeNull();
    const holoBtn = island.querySelector("#ci-pill-hologram") as unknown as {
      disabled: boolean;
      title: string;
    };
    const subsBtn = island.querySelector("#ci-pill-subtitles") as unknown as {
      disabled: boolean;
      getAttribute: (name: string) => string | null;
    };

    // 1. Click-Through Lock blocks all quick-toggle pills completely
    ctrl.syncState({ clickThrough: true });
    expect(row?.getAttribute("data-click-through")).toBe("true");
    expect(holoBtn.disabled).toBe(true);
    expect(subsBtn.disabled).toBe(true);
    expect(ctrl.toggleHologramShader()).toBe(false);
    expect(ctrl.cycleLightingMood()).toBe("studio");
    expect(ctrl.toggleLiveSubtitles()).toBe(false);
    expect(onHolo).not.toHaveBeenCalled();
    expect(onMood).not.toHaveBeenCalled();
    expect(onSubs).not.toHaveBeenCalled();

    // 2. Anti-Cheat & Hands-Off refuse turning Live Subtitles ON (fail-closed)
    ctrl.syncState({ clickThrough: false, antiCheatActive: true, liveSubtitles: false });
    expect(row?.getAttribute("data-anti-cheat")).toBe("true");
    expect(subsBtn.getAttribute("data-blocked")).toBe("true");
    expect(ctrl.toggleLiveSubtitles()).toBe(false);
    expect(onSubs).not.toHaveBeenCalled();

    // Turning already-active Live Subtitles OFF during Anti-Cheat/Hands-Off IS permitted
    ctrl.syncState({ liveSubtitles: true, handsOff: true, antiCheatActive: false });
    expect(ctrl.toggleLiveSubtitles()).toBe(false);
    expect(onSubs).toHaveBeenCalledWith(false, expect.objectContaining({ liveSubtitles: false }));
    // Re-enabling while Hands-Off is active is refused
    onSubs.mockClear();
    expect(ctrl.toggleLiveSubtitles()).toBe(false);
    expect(onSubs).not.toHaveBeenCalled();

    // 3. 0-FPS yield / suspension preserves yielded state cleanly without un-suspending
    ctrl.syncState({ handsOff: false, yieldedTo2D: true, suspended: true });
    expect(row?.getAttribute("data-yielded")).toBe("true");
    ctrl.toggleHologramShader();
    ctrl.cycleLightingMood();
    expect(ctrl.getState()["yieldedTo2D"]).toBe(true);
    expect(ctrl.getState()["suspended"]).toBe(true);
    expect(holoBtn.title).toContain("You will see it when she moves again");

    // Verify stage.ts itself guards stir() against waking suspended or 2D-yielded WebGL
    const stageSrc = readFileSync(join(ROOT, "src/renderer/src/stage.ts"), "utf8");
    expect(stageSrc).toContain("setLightingMood(mood: StageLightingMood)");
    expect(stageSrc).toContain("if (!this.suspended && !this.gpuYieldedTo2D)");

    ctrl.unmount();
  });

  it("mounts quick-toggle pills inside the real companion page #controls-island and wires stage lighting & hologram shader", async () => {
    activeCompanionPage = await openCompanionPage();
    const stage = standInStage();

    expect(activeCompanionPage.byId("controls-island-quick-pills")).not.toBeNull();
    expect(activeCompanionPage.byId("ci-pill-hologram").textContent).toBe("Hologram");
    expect(activeCompanionPage.byId("ci-pill-lighting").textContent).toBe("Light: Studio");
    expect(activeCompanionPage.byId("ci-pill-subtitles").textContent).toBe("Subtitles");

    // They are seldom needed: one step behind "More".
    expect(activeCompanionPage.isShown("controls-island-quick-pills")).toBe(false);
    activeCompanionPage.click("tb-more");
    activeCompanionPage.click("ci-pill-hologram");
    expect(stage.callsOf("setHologramShader")).toContainEqual([true]);

    activeCompanionPage.click("ci-pill-lighting");
    expect(stage.callsOf("setLightingMood")).toContainEqual(["warm"]);
    expect(stage.getLightingMood()).toBe("warm");
    expect(activeCompanionPage.document.body.getAttribute("data-lighting-mood")).toBe("warm");

    expect(activeCompanionPage.strayErrors).toEqual([]);
  }, testLimit(20_000));
});
