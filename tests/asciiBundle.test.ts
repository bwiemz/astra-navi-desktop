import { describe, expect, it } from "vitest";
import { asciiBundle, escapeRawTemplates } from "../scripts/ascii-bundle.ts";

/** What the module's `x` is, run as it is written. */
async function valueOf(code: string): Promise<unknown> {
  const url = `data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`;
  return ((await import(/* @vite-ignore */ url)) as { x: unknown }).x;
}

function checkBundle(code: string): void {
  const { generateBundle } = asciiBundle();
  if (typeof generateBundle !== "function") throw new Error("the check is gone");
  const context = {
    error(message: string): never {
      throw new Error(message);
    },
  };
  Reflect.apply(generateBundle, context, [{}, { "chunks/a.js": { type: "chunk", code } }]);
}

describe("escapeRawTemplates", () => {
  it.each([
    ["dashes and arrows", "const n = 7; export const x = String.raw`a \u2014 ${n} \u2192\\n\u2026`;"],
    ["other scripts and pairs", "export const x = String.raw`[\u899a\u3048\u7684]+ \u{1f600}`;"],
    ["a backslash before one", "export const x = String.raw`\\\u2014 \\\\\u2014 $\u2014 \\u2026`;"],
    ["several lines", "export const x = String.raw`one \u2014\n  two \u00b7\n`;"],
    ["one inside another", "export const x = String.raw`\u2014${String.raw`\u2026`}\u2014`;"],
  ])("keeps the text of a String.raw template with %s", async (_what, code) => {
    const escaped = escapeRawTemplates(code);
    expect(escaped).toMatch(/^[\t\n\r -~]*$/);
    expect(await valueOf(escaped)).toBe(await valueOf(code));
    expect(escaped.split("\n").length).toBe(code.split("\n").length);
  });

  it("leaves alone what the bundler escapes by itself, and other tags", () => {
    for (const code of [
      'export const x = "\u2014" + `\u2026`; const raw = String.raw`plain`;',
      "const tag = (s) => s.raw[0]; export const x = tag`\u2014`; // String.raw",
    ]) {
      expect(escapeRawTemplates(code)).toBe(code);
    }
  });
});

describe("the check on the built files", () => {
  it("fails the build for a character outside ASCII and names the file", () => {
    expect(() => checkBundle('const a = "\u2014";')).toThrow(/chunks\/a\.js.*const a = /);
    expect(() => checkBundle("tag`caf\u00e9`")).toThrow(/chunks\/a\.js/);
  });

  it("lets plain ASCII through", () => {
    expect(() => checkBundle('const a = "\\u2014";\n')).not.toThrow();
  });
});
