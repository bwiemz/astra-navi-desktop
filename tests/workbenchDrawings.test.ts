import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const FOLDER = "src/renderer/src/mission-control";
const drawingPath = "../src/renderer/src/mission-control/drawing.ts";
const replayPath = "../src/renderer/src/mission-control/policyReplay.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function page(): Window {
  const window = new Window();
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  return window;
}

describe("drawings in the workbench", () => {
  it("measures a drawing in the page's text size, with everything in it", async () => {
    page();
    const { drawingOf } = (await import(drawingPath)) as {
      drawingOf: (
        width: number,
        height: number,
        label: string,
      ) => { getAttribute(name: string): string | null };
    };
    const svg = drawingOf(680, 120, "A plan");
    expect(svg.getAttribute("width")).toBe("42.5rem");
    expect(svg.getAttribute("height")).toBe("7.5rem");
    expect(svg.getAttribute("viewBox")).toBe("0 0 680 120");
    expect(svg.getAttribute("aria-label")).toBe("A plan");
  });

  it("puts the names of a graph in such a drawing", async () => {
    const window = page();
    const { renderPolicyReplayPanel } = (await import(replayPath)) as {
      renderPolicyReplayPanel: (...given: unknown[]) => void;
    };
    const root = window.document.createElement("div");
    const nodes = [{ id: "n", kind: "config", label: "Ask before deleting", severity: "info" }];
    const graph = {
      ok: true,
      counts: { critical: 0, warning: 0, info: 0 },
      nodes,
      edges: [],
      findings: [],
    };
    renderPolicyReplayPanel(root, graph, [], [], [], {});
    const text = root.querySelector("svg text");
    expect(text?.textContent).toBe("Ask before deleting");
    expect(text?.closest("svg")?.getAttribute("width")).toMatch(/^[\d.]+rem$/);
  });

  // Text in a drawing has a size in the drawing's own units, so a drawing in pixels would
  // stay small whatever the setting says.
  it("starts every drawing there from the one that grows", () => {
    for (const name of readdirSync(FOLDER)) {
      if (name === "drawing.ts") continue;
      const source = readFileSync(join(FOLDER, name), "utf8");
      expect(source, name).not.toMatch(/createElementNS\([^)]*["']svg["']/);
    }
  });
});
