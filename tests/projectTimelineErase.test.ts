import { Window, type HTMLElement } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The page's own files need a browser's types, so they are loaded by address and not checked here.
type Draw = (here: unknown, snapshot: object, state: object, ops: object) => void;
const { renderWorkbenchProjectTimelineGraphPanel: drawPanel } = (await import(
  new URL("../src/renderer/src/workbench/projectTimelineGraph.ts", import.meta.url).href
)) as { renderWorkbenchProjectTimelineGraphPanel: Draw };

let window: Window;
beforeEach(() => {
  window = new Window();
  vi.stubGlobal("document", window.document);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await window.happyDOM.close();
});

function page(): {
  draw: () => void;
  press: (id: string) => Promise<void>;
  asks: () => string | null;
  erased: string[];
  counts: { memoryFacts: number; memoryOsNodes: number };
} {
  const erased: string[] = [];
  const counts = { memoryFacts: 3, memoryOsNodes: 1 };
  const projectGraph = {
    previewEraseProject: () =>
      Promise.resolve({ ok: true, preview: { counts } }),
    eraseProject: ({ projectId }: { projectId: string }) => {
      erased.push(projectId);
      return Promise.resolve({ ok: false, error: "not in this test" });
    },
  };
  const nothing: never[] = [];
  const snapshot = {
    locked: false,
    handsOff: false,
    workspaceDir: "",
    partition: "owner_projects",
    projects: [{ projectId: "aetherfall" }],
    activeFacts: nothing,
    supersededFacts: nothing,
    resolutionEpisodes: nothing,
    astSummaries: nothing,
    masteryRecords: nothing,
    mcpTools: nothing,
  };
  const state = {
    selectedProjectId: "",
    showSuperseded: true,
    lastSymbolQueryOutput: null,
    lastEraseReceipt: null,
    eraseQuestion: null,
  };
  const { document } = window;
  const part = (id: string): HTMLElement | null =>
    document.getElementById(id) as HTMLElement | null;
  document.body.innerHTML = `<div id="here"></div>`;
  const draw = (): void =>
    drawPanel(document.getElementById("here"), snapshot, state, {
      projectGraph,
      setStatus: () => undefined,
      refresh: () => Promise.resolve(draw()),
    });
  draw();
  return {
    draw,
    press: async (id) => {
      part(id)?.click();
      await new Promise((done) => setTimeout(done, 5));
    },
    asks: () => {
      const box = part("pg-erase-confirm-box");
      return box?.hidden === false ? box.textContent : null;
    },
    erased,
    counts,
  };
}

describe("erasing a project in the Workbench", () => {
  it("asks first, and the question stands when the page is drawn anew", async () => {
    const her = page();
    expect(her.asks()).toBeNull();
    await her.press("pg-erase-project-btn");
    expect(her.asks()).toContain("aetherfall");
    // She learned something, a task ended, the window came back: all of these draw the page.
    her.draw();
    expect(her.asks()).toMatch(/aetherfall.*3 project-scoped memory note/);
    expect(her.erased).toEqual([]);
    await her.press("pg-erase-confirm-btn");
    expect(her.erased).toEqual(["aetherfall"]);
    expect(her.asks()).toBeNull();
  });

  it("asks on the page he sees when it is drawn anew while the numbers are counted", async () => {
    const her = page();
    const pressed = her.press("pg-erase-project-btn");
    her.draw();
    await pressed;
    expect(her.asks()).toContain("aetherfall");
    await her.press("pg-erase-confirm-btn");
    expect(her.erased).toEqual(["aetherfall"]);
    expect(her.asks()).toBeNull();
  });

  it("asks again when more would go by now than the question says", async () => {
    const her = page();
    await her.press("pg-erase-project-btn");
    her.counts.memoryFacts = 9;
    await her.press("pg-erase-confirm-btn");
    expect(her.erased).toEqual([]);
    expect(her.asks()).toContain("9 project-scoped memory note");
    await her.press("pg-erase-confirm-btn");
    expect(her.erased).toEqual(["aetherfall"]);
  });

  it("is over with Cancel, also after the page is drawn anew", async () => {
    const her = page();
    await her.press("pg-erase-project-btn");
    her.draw();
    await her.press("pg-erase-cancel-btn");
    her.draw();
    expect(her.asks()).toBeNull();
    await her.press("pg-erase-confirm-btn");
    expect(her.erased).toEqual([]);
  });
});
