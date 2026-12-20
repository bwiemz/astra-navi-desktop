/** Which top-level tests touch the files a patch changed; plain text matching, no parser. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const SPECIFIER_PATTERNS: readonly RegExp[] = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']/g,
  /\bvi\.(?:mock|doMock)\s*\(\s*["']([^"']+)["']/g,
  /\bimport\s*["']([^"']+)["']/g,
];

function stripTs(p: string): string {
  return p.endsWith(".ts") ? p.slice(0, -3) : p;
}

/** The `tests/*.test.ts` files (not nested ones) whose imports or `vi.mock` calls reach a changed file. */
export function findImportingTests(worktree: string, changed: readonly string[]): string[] {
  const wanted = new Set(changed.map((c) => stripTs(path.posix.normalize(c))));
  let names: string[];
  try {
    names = readdirSync(path.join(worktree, "tests"), { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".test.ts"))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const name of names) {
    let text: string;
    try {
      text = readFileSync(path.join(worktree, "tests", name), "utf8");
    } catch {
      continue;
    }
    const hit = SPECIFIER_PATTERNS.some((re) =>
      [...text.matchAll(re)].some((m) => {
        const spec = m[1];
        if (spec === undefined || !spec.startsWith(".")) return false;
        return wanted.has(stripTs(path.posix.join("tests", spec)));
      }),
    );
    if (hit) found.push(`tests/${name}`);
  }
  return found;
}
