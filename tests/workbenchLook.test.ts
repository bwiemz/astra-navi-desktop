import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WORKBENCH_TABS } from "../src/shared/workbench.ts";

const ROOT = join(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const CSS = read("src/renderer/src/workbench/style.css");
const HTML = read("src/renderer/workbench.html");

/** Class names a piece of code puts on an element; what is computed inside them is left out. */
function classesIn(code: string): Set<string> {
  const found = new Set<string>();
  const add = (words: string): void => {
    for (const name of words.replace(/\$\{[^}]*\}/g, " ").split(/\s+/)) {
      if (/^[a-z][a-z0-9-]*[a-z0-9]$/.test(name)) found.add(name);
    }
  };
  for (const pattern of [
    /\bel\(\s*"[a-z0-9]+",\s*(?:"([^"]*)"|`([^`]*)`)/g,
    /\.className = (?:"([^"]*)"|`([^`]*)`)/g,
    /\bbutton\([^()]*?,\s*"(btn[^"]*)"/g,
    /\bfold\([^()]*?,\s*"([^"]*)"/g,
    /\bicon\([^()]*?,\s*"([^"]*)"/g,
    /\bclass="([^"]*)"/g,
  ]) {
    for (const match of code.matchAll(pattern)) add(match[1] ?? match[2] ?? "");
  }
  return found;
}

/** Hooks for a script or a test: they look like the element they are on, "btn" like any button. */
const NO_LOOK_OF_ITS_OWN = new Set(["paged", "goal-list", "btn"]);

describe("the look of the Workbench", () => {
  const ruled = new Set([...CSS.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((match) => match[1] as string));

  it("has a rule for every class its pages use", () => {
    const files = ["src/renderer/src/workbench", "src/renderer/src/mission-control"].flatMap((dir) =>
      readdirSync(join(ROOT, dir))
        .filter((name) => name.endsWith(".ts"))
        .map((name) => `${dir}/${name}`),
    );
    const without = [...files.map((file) => [file, read(file)] as const), ["workbench.html", HTML] as const]
      .flatMap(([file, code]) =>
        [...classesIn(code)]
          .filter((name) => !ruled.has(name) && !NO_LOOK_OF_ITS_OWN.has(name))
          .map((name) => `${file}: .${name}`),
      )
      .sort();
    expect(without).toEqual([]);
  });

  it("finds a class without a rule", () => {
    const code = 'el("div", "card nobody-drew-this"); node.className = `badge ${state} also-unknown`;';
    expect([...classesIn(code)].filter((name) => !ruled.has(name))).toEqual([
      "nobody-drew-this",
      "also-unknown",
    ]);
  });

  it("hides what is hidden, whatever display its class sets", () => {
    expect(CSS).toMatch(/\[hidden\]\s*\{\s*display:\s*none !important;/);
  });

  it("lets a long word break instead of pushing a card wider than its place", () => {
    const coach = read("src/renderer/src/coach.css");
    for (const [css, card] of [[CSS, ".detail"], [coach, ".coach-step-card"]] as const) {
      const rule = css.split(`\n${card} {`)[1]?.split("}")[0];
      expect(rule, card).toContain("grid-template-columns: minmax(0, 1fr);");
    }
    // Everything on a page has it from here, and a button's own words stay whole.
    expect(CSS).toMatch(/\nbody \{[^}]*overflow-wrap: anywhere/);
    expect(CSS).toMatch(/\nbutton \{[^}]*overflow-wrap: break-word/);
    // Only a <pre>: elsewhere the line breaks of the page's own source would show.
    expect(CSS).toMatch(/\}\npre \{\s*white-space: pre-wrap;\s*\}/);
  });

  it("sets no text under 13 pixels and keeps still when asked", () => {
    const sizes = [...CSS.matchAll(/font-size:\s*([\d.]+)(rem|px)/g)].map(
      (match) => Number(match[1]) * (match[2] === "rem" ? 16 : 1),
    );
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(13);
    expect(CSS).toContain("prefers-reduced-motion: reduce");
    expect(CSS).toContain("forced-colors: active");
  });
});

describe("the pages of the Workbench", () => {
  const buttons = [...HTML.matchAll(/<button\b[^>]*\bdata-tab="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g)].map(
    (match) => ({ id: match[1], body: match[2] ?? "" }),
  );
  const lab = HTML.slice(HTML.indexOf('id="wb-lab"'), HTML.indexOf("</details>"));

  it("reaches every page and tool, each with its panel", () => {
    expect(buttons.map((entry) => entry.id)).toEqual(WORKBENCH_TABS.map((tab) => tab.id));
    for (const { id } of WORKBENCH_TABS) {
      expect(HTML).toContain(`id="tab-${id}"`);
      expect(HTML).toContain(`id="panel-${id}"`);
    }
  });

  it("has four everyday pages, and the rest is in Lab, each with one plain sentence", () => {
    const everyday = WORKBENCH_TABS.filter((tab) => !tab.lab);
    expect(everyday.map((tab) => tab.name)).toEqual(["Tasks", "Memory", "Automations", "Activity"]);
    for (const tab of WORKBENCH_TABS) {
      expect(lab.includes(`data-tab="${tab.id}"`), tab.id).toBe(tab.lab === true);
      const button = buttons.find((entry) => entry.id === tab.id);
      expect(button?.body).toContain(`<span class="wb-nav-title">${tab.name}</span>`);
      expect(tab.about, tab.id).toMatch(/^[A-Z].*\.$/);
      expect(tab.about.length, tab.id).toBeLessThanOrEqual(140);
      expect(tab.about).not.toContain("!");
    }
  });
});
