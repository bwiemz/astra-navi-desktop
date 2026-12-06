/**
 * Taking a run of one character off the end of a text (a host's dots, a path's slashes) costs
 * time that grows with the text, not with its square. `replace(/\.+$/, "")` is tried from each
 * dot of a run that does not reach the end: a host of 40,000 dots followed by a letter took half
 * a second, and ten times that would take fifty. Every such expression in src/ is written
 * `/(?<!\.)\.+$/`, which is tried only where a run starts and gives the same result.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { validateA2aPeerUrl } from "../src/core/a2aTransport.ts";
import { isOwnNetworkHost } from "../src/core/agenda.ts";
import { normalizeHostLiteral } from "../src/core/listenerSecurity.ts";
import { isRemoteHttpMcpUrl } from "../src/core/mcpClient.ts";
import { measureGrowth, superLinear } from "./helpers/growth.ts";

const SRC = join(import.meta.dirname, "..", "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:ts|tsx|mts)$/.test(entry.name) ? [path] : [];
  });
}

/** A regular expression literal that is one character, or one class, repeated to the end. */
const TRAILING_RUN = /\/((?:\\.|\[(?:\\.|[^\]\\])+\]|[^/\\[\]()*+?{}|^$.]))\+\$\/[a-z]*/g;

/** A host whose run of dots stops one letter short of its end. */
const dotsThenLetter = (n: number): string => `a${".".repeat(n)}b`;

describe("taking a run of one character off the end", () => {
  it("is never tried from every character of the run, anywhere in src/", () => {
    const unanchored: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, "utf8");
      // The anchored form, `/(?<!X)X+$/`, never matches: its `X+$/` follows `)`, not `/`.
      for (const match of text.matchAll(TRAILING_RUN)) {
        // Only an expression literal: what comes before its `/` is where an expression starts.
        if (!"(,=: [!&|?".includes(text[match.index - 1] ?? "")) continue;
        const line = text.slice(0, match.index).split("\n").length;
        unanchored.push(`${relative(SRC, file)}:${line} ${match[0]}`);
      }
    }
    expect(unanchored).toEqual([]);
  });

  it("takes off what the plain expression took off, and nothing else", () => {
    const classes = ["\\.", "\\/", "[\\\\/]", "[.,;:!?]", "\\0"];
    const alphabet = ["a", ".", "/", "\\", ",", "!", "\0", " "];
    let seed = 7;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed;
    };
    for (const x of classes) {
      const plain = new RegExp(`${x}+$`);
      const anchored = new RegExp(`(?<!${x})${x}+$`);
      for (let i = 0; i < 2_000; i += 1) {
        const text = Array.from(
          { length: next() % 12 },
          () => alphabet[next() % alphabet.length],
        ).join("");
        expect(text.replace(anchored, ""), JSON.stringify([x, text])).toBe(text.replace(plain, ""));
      }
    }
  });

  it("costs time that grows with a host from outside, in every check that reads one", () => {
    const sizes = { small: 2_000, large: 8_000 };
    const growths = [
      measureGrowth("listener host", dotsThenLetter, (h) => normalizeHostLiteral(h), sizes),
      measureGrowth("agenda link host", dotsThenLetter, (h) => isOwnNetworkHost(h), sizes),
      measureGrowth(
        "A2A peer URL",
        (n) => `https://${dotsThenLetter(n)}/`,
        (u) => validateA2aPeerUrl(u),
        sizes,
      ),
      measureGrowth(
        "MCP server URL",
        (n) => `https://${dotsThenLetter(n)}/`,
        (u) => isRemoteHttpMcpUrl(u),
        sizes,
      ),
    ];
    expect(superLinear(growths)).toEqual([]);
  });

  it("still takes a host's trailing dots off", () => {
    expect(normalizeHostLiteral(" [::1]. ")).toBe(normalizeHostLiteral("[::1]"));
    expect(isOwnNetworkHost("printer.local.")).toBe(true);
    expect(isRemoteHttpMcpUrl("https://127.0.0.1./mcp")).toBe(false);
  });
});
