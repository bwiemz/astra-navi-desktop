import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  androidColoursXml,
  appleColoursSwift,
  desktopTokensFile,
  parseTokenColour,
  wearColoursXml,
  type Rgba,
} from "../scripts/design-tokens.ts";
import { STATION_STYLE } from "../src/core/stationPageStyle.ts";
import {
  designTokensCss,
  TEXT_SIZES,
  THEMED_TOKENS,
  type Theme,
  type ThemedTokenName,
} from "../src/shared/designTokens.ts";

const ROOT = join(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

function over(above: Rgba, under: Rgba): Rgba {
  return {
    r: above.r * above.a + under.r * (1 - above.a),
    g: above.g * above.a + under.g * (1 - above.a),
    b: above.b * above.a + under.b * (1 - above.a),
    a: 1,
  };
}

/** Lays colours over each other, the first on top, down to an opaque ground. */
function layered(names: readonly ThemedTokenName[], theme: Theme): Rgba {
  const [top, ...below] = names.map((name) => parseTokenColour(THEMED_TOKENS[name][theme]));
  if (!top) throw new Error("no colour given");
  const ground = below.length === 0 ? top : over(top, layered(names.slice(1), theme));
  if (ground.a !== 1) throw new Error(`${names.join(" over ")} is see-through`);
  return ground;
}

function luminance({ r, g, b }: Rgba): number {
  const linear = (value: number): number =>
    value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4;
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** WCAG contrast of a colour on a ground of one or more layers. */
function contrast(
  front: ThemedTokenName,
  ground: readonly ThemedTokenName[],
  theme: Theme,
): number {
  return ratio(layered([front, ...ground], theme), layered(ground, theme));
}

function ratio(one: Rgba, other: Rgba): number {
  const [low, high] = [one, other].map(luminance).sort((a, b) => a - b);
  return ((high ?? 0) + 0.05) / ((low ?? 0) + 0.05);
}

type Pair = readonly [front: ThemedTokenName, ...ground: ThemedTokenName[]];

/** Words: 4.5 to 1 or more, on every ground they are used on. */
const WORDS: readonly Pair[] = [
  ["text", "bg"],
  ["text", "surface"],
  ["text", "field"],
  ["text", "mine"],
  ["text", "glass", "bg"],
  ["text-2", "bg"],
  ["text-2", "surface"],
  ["text-2", "field"],
  ["text-2", "side"],
  ["text-2", "quiet", "side"],
  ["text-3", "bg"],
  ["text-3", "surface"],
  ["text-3", "field"],
  ["text-3", "side"],
  ["text-3", "bg-hi"],
  ["accent", "bg"],
  ["accent", "surface"],
  ["accent", "accent-soft", "bg"],
  ["accent", "glass", "bg"],
  ["accent-ink", "accent-fill"],
  ["accent-ink", "accent-fill-hi"],
  ["hers", "bg"],
  ["hers", "hers-soft", "bg"],
  ["hers-ink", "hers-fill"],
  ["text", "quiet", "bg"],
  ["text", "quiet", "surface"],
  ["text", "quiet-hi", "surface"],
  ["text", "hers-soft", "bg"],
  ["text", "accent-soft", "surface"],
  ["text-2", "accent-soft", "surface"],
  ["text-2", "quiet", "surface"],
  ["text-2", "hers-soft", "bg"],
  ["ok", "bg"],
  ["ok", "surface"],
  ["ok", "ok-soft", "surface"],
  ["ok", "ok-soft", "accent-soft", "surface"],
  ["warn", "bg"],
  ["warn", "surface"],
  ["warn", "warn-soft", "surface"],
  ["warn", "warn-soft", "quiet", "side"],
  ["danger", "bg"],
  ["danger", "surface"],
  ["danger", "danger-soft", "surface"],
];

/** Edges, icons and marks: 3 to 1 or more. */
const MARKS: readonly Pair[] = [
  ["field-line", "bg"],
  ["field-line", "surface"],
  ["field-line", "field"],
  ["field-line", "side"],
  ["field-line", "glass", "bg"],
  ["accent", "surface"],
  ["accent", "field"],
  ["accent", "surface-2"],
  ["hers-fill", "hers-soft", "bg"],
  ["accent-fill", "bg"],
  ["accent-fill", "surface"],
  ["ok-dot", "glass", "bg"],
  ["warn-dot", "glass", "bg"],
  ["text-3", "field"],
];

const THEMES: readonly Theme[] = ["dark", "light"];

/** The custom properties of the first rule with exactly this selector. */
function properties(css: string, selector: string): Map<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`no rule for ${selector}`);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  return new Map(
    [...body.matchAll(/(--[a-z0-9-]+): ([^;]+);/g)].map((m) => [m[1] ?? "", m[2] ?? ""] as const),
  );
}

describe("design tokens: one source for every surface", () => {
  it("has the desktop's stylesheet written from the source, and theme.css bring it in", () => {
    expect(read("src/renderer/src/tokens.css")).toBe(desktopTokensFile());
    expect(read("src/renderer/src/theme.css")).toContain('@import "./tokens.css";');
  });

  it("gives the phone page the same colours as the desktop, in both themes", () => {
    const desktop = designTokensCss("desktop");
    expect(STATION_STYLE.startsWith(designTokensCss("phone"))).toBe(true);
    for (const [theme, selector] of [
      ["dark", ":root"],
      ["light", ':root[data-theme="light"]'],
      ["light", ':root:not([data-theme="dark"])'],
    ] as const) {
      const onPhone = properties(STATION_STYLE, selector);
      const onDesktop = properties(desktop, selector);
      for (const [name, token] of Object.entries(THEMED_TOKENS)) {
        expect(onPhone.get(`--${name}`), `${selector} --${name}`).toBe(token[theme]);
        expect(onDesktop.get(`--${name}`), `${selector} --${name}`).toBe(token[theme]);
      }
    }
  });

  it("declares every custom property the pages use, once, and never in terms of itself", () => {
    const desktop = designTokensCss("desktop");
    const names = properties(desktop, ":root");
    for (const [name] of names) {
      const seen = new Set<string>();
      let left = [name];
      while (left.length > 0) {
        const next = left.pop() ?? "";
        expect(seen.has(next) && next === name, `${name} is made from itself`).toBe(false);
        if (seen.has(next)) continue;
        seen.add(next);
        const used = [...(names.get(next) ?? "").matchAll(/var\((--[a-z0-9-]+)/g)];
        left = left.concat(used.map((m) => m[1] ?? ""));
      }
    }
    const sheets = [
      "style.css",
      "settings.css",
      "coach.css",
      "subtitles.css",
      "workbench/style.css",
      "settings/mcpDirectoryPanel.css",
      "settings/phase3Panels.css",
    ].map((file) => ({ file, css: read(`src/renderer/src/${file}`) }));
    for (const { file, css } of [
      ...sheets,
      { file: "stationPageStyle", css: STATION_STYLE.slice(designTokensCss("phone").length) },
    ]) {
      const own = new Set([...css.matchAll(/(--[a-z0-9-]+):/g)].map((m) => m[1] ?? ""));
      const shared =
        file === "stationPageStyle" ? properties(designTokensCss("phone"), ":root") : names;
      for (const name of own) expect(shared.has(name), `${file} redefines ${name}`).toBe(false);
      for (const [, name = "", fallback = ""] of css.matchAll(/var\((--[a-z0-9-]+)(,)?/g)) {
        expect(own.has(name) || shared.has(name) || fallback !== "", `${file} uses ${name}`).toBe(
          true,
        );
      }
    }
  });

  it("keeps the smallest text at 13 px and follows the text size of the setting", () => {
    for (const platform of ["phone", "desktop"] as const) {
      const sizes = [...properties(designTokensCss(platform), ":root")].filter(([name]) =>
        name.startsWith("--t-"),
      );
      expect(sizes).toHaveLength(5);
      for (const [name, value] of sizes) {
        expect(value, name).toMatch(/^[\d.]+rem$/);
        expect(Number.parseFloat(value) * 16, name).toBeGreaterThanOrEqual(13);
      }
    }
    const css = designTokensCss("desktop");
    for (const size of TEXT_SIZES.filter((each) => each !== 100)) {
      expect(css).toContain(`:root[data-text="${size}"] {\n  font-size: ${size}%;\n}`);
    }
  });

  it("sizes every text of the desktop windows in rem or em, so that the setting reaches it", () => {
    for (const file of [
      "style.css",
      "settings.css",
      "coach.css",
      "subtitles.css",
      "workbench/style.css",
      "settings/mcpDirectoryPanel.css",
      "settings/phase3Panels.css",
    ]) {
      expect(read(`src/renderer/src/${file}`), file).not.toMatch(/font-size:\s*[\d.]+px/);
      expect(read(`src/renderer/src/${file}`), file).not.toMatch(/:root\s*\{[^}]*font-size/);
      // A size on html, however written, makes a rem something else in that window.
      expect(read(`src/renderer/src/${file}`), file).not.toMatch(
        /\bhtml\s*(?:,[^{}]*)?\{[^}]*font-size/,
      );
    }
  });
});

describe("Settings: what can be pressed", () => {
  const css = read("src/renderer/src/settings.css");
  const rule = (selector: string): string =>
    css.split(`\n${selector} {\n`)[1]?.split("}")[0] ?? "";

  it("is at least 28 px high where the browser would draw it smaller", () => {
    for (const selector of ['input[type="range"]', "details > summary"]) {
      const height = /min-height: (\d+)px/.exec(rule(selector))?.[1];
      expect(Number(height), selector).toBeGreaterThanOrEqual(28);
    }
    // No rule further down makes one of them small again.
    for (const [, selector = "", body = ""] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/summary\s*(,|$)|type="range"/.test(selector)) continue;
      const height = /min-height: (\d+)px/.exec(body)?.[1];
      if (height) expect(Number(height), selector.trim()).toBeGreaterThanOrEqual(28);
    }
  });

  it("ends at the same line in a notice as in the rows under it", () => {
    expect(rule(".strip")).toContain("padding: 6px 16px;");
    expect(css).toMatch(/> :not\(\.cc-panel-slot\) \{\n {2}position: relative;\n {2}padding: 10px 16px;/);
  });
});

describe("design tokens: contrast", () => {
  it.each(THEMES)("keeps words at 4.5 to 1 or more (%s)", (theme) => {
    for (const [front, ...ground] of WORDS) {
      expect(
        contrast(front, ground, theme),
        `${front} on ${ground.join(" over ")}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(THEMES)("keeps edges, icons and marks at 3 to 1 or more (%s)", (theme) => {
    for (const [front, ...ground] of MARKS) {
      expect(
        contrast(front, ground, theme),
        `${front} on ${ground.join(" over ")}`,
      ).toBeGreaterThanOrEqual(3);
    }
  });

  // Her window is see-through: his desktop picture is the ground under the glass.
  it.each(THEMES)("keeps her words readable on glass over a black and a white picture (%s)", (theme) => {
    const glass = parseTokenColour(THEMED_TOKENS.glass[theme]);
    for (const value of [0, 255]) {
      const ground = over(glass, { r: value, g: value, b: value, a: 1 });
      for (const name of ["text", "text-2", "text-3", "accent", "ok", "warn", "danger"] as const) {
        const front = over(parseTokenColour(THEMED_TOKENS[name][theme]), ground);
        expect(ratio(front, ground), `${name} over ${value}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const name of ["field-line", "ok-dot", "warn-dot", "accent-fill"] as const) {
        const front = over(parseTokenColour(THEMED_TOKENS[name][theme]), ground);
        expect(ratio(front, ground), `${name} over ${value}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("measures as the design did", () => {
    const measured = (front: ThemedTokenName, ground: readonly ThemedTokenName[]): string[] =>
      THEMES.map((theme) => contrast(front, ground, theme).toFixed(2));
    expect(measured("text", ["bg"])).toEqual(["16.78", "14.54"]);
    expect(measured("accent", ["accent-soft", "bg"])).toEqual(["9.21", "4.58"]);
    expect(measured("warn", ["warn-soft", "quiet", "side"])).toEqual(["6.15", "5.12"]);
    expect(measured("field-line", ["bg"])).toEqual(["4.17", "3.18"]);
    expect(measured("ok-dot", ["glass", "bg"])).toEqual(["13.45", "3.50"]);
  });
});

describe("design tokens: the numbers the phone and watch apps copy", () => {
  it("writes Android colours, light and dark, with the alpha byte first", () => {
    expect(androidColoursXml("light")).toContain('<color name="page">#EAF1F9</color>');
    expect(androidColoursXml("dark")).toContain('<color name="page">#081427</color>');
    expect(androidColoursXml("light")).toContain('<color name="quiet_button">#1C1E5AA0</color>');
    expect(androidColoursXml("dark")).toContain('<color name="quiet_button">#2B76ACFF</color>');
    const names = (xml: string): string[] =>
      [...xml.matchAll(/name="([a-z_]+)"/g)].map((m) => m[1] ?? "");
    expect(names(androidColoursXml("light"))).toEqual(names(androidColoursXml("dark")));
  });

  it("writes the watch's colours, dark on black, and Swift with both schemes", () => {
    expect(wearColoursXml()).toContain('<color name="watch_bg">#000000</color>');
    expect(wearColoursXml()).toContain('<color name="watch_sun">#FFC873</color>');
    expect(appleColoursSwift()).toMatch(/astraPage\s+= astra\(0xEAF1F9, 0x081427\)/);
    expect(appleColoursSwift()).toMatch(/astraOK\s+= astra\(0x0A6E4C, 0x6CF5C2\)/);
  });

  it("refuses a value that is not one of the two ways a colour is written", () => {
    expect(() => parseTokenColour("red")).toThrow("Not a colour");
    expect(() => parseTokenColour("98 227 255")).toThrow("Not a colour");
  });
});
