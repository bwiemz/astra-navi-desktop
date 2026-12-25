import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The words of the Settings panels are set as text (`domBuilder.ts`), never read as HTML, so
 * an entity such as "&rsquo;" would be shown letter by letter.
 */

const PANELS = resolve(import.meta.dirname, "..", "src/renderer/src/settingsPanels");
type Node = string | readonly [string, (Readonly<Record<string, string>> | null)?, (readonly Node[])?];

function* words(node: Node): Generator<string> {
  if (typeof node === "string") {
    yield node;
    return;
  }
  yield* Object.values(node[1] ?? {});
  for (const child of node[2] ?? []) yield* words(child);
}

describe("the words of the Settings panels", () => {
  it("hold no HTML entity: they are set as text", async () => {
    const { readdirSync } = await import("node:fs");
    const files = readdirSync(PANELS).filter((name) => name.endsWith("Panel.ts") || name.endsWith("Panels.ts"));
    expect(files.length).toBeGreaterThan(20);
    const found: string[] = [];
    let texts = 0;
    for (const file of files) {
      const module = (await import(pathToFileURL(join(PANELS, file)).href)) as Record<string, unknown>;
      for (const nodes of Object.values(module)) {
        if (!Array.isArray(nodes)) continue;
        for (const text of (nodes as Node[]).flatMap((node) => [...words(node)])) {
          texts += 1;
          if (/&(?:#\d+|#x[\da-f]+|[a-z]+\d*);/i.test(text)) found.push(`${file}: ${text}`);
        }
      }
    }
    expect(texts).toBeGreaterThan(1000);
    expect(found).toEqual([]);
  });
});
