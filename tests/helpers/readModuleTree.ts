import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";

/**
 * Companion split-module directories whose names do not match the facade stem verbatim.
 * Standard split facades (e.g. `src/core/brain.ts` -> `src/core/brain/`) are discovered
 * automatically from the facade's stem.
 */
const EXTRA_COMPANION_DIRS: Readonly<Record<string, readonly string[]>> = {
  "src/main/index.ts": ["src/main/bootstrap"],
  "src/main/settingsIpc.ts": ["src/main/settingsHandlers"],
};

function normalizeRel(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function walkTsFilesSync(root: string, dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFilesSync(root, abs, out);
    } else if (entry.isFile() && /\.[cm]?tsx?$/.test(entry.name)) {
      out.push(normalizeRel(relative(root, abs)));
    }
  }
}

/**
 * Lists a facade `.ts` file together with every TypeScript submodule under its split companion
 * directory (both stem-matched `<stem>/**` and any explicit companion directory such as
 * `src/main/bootstrap` for `src/main/index.ts` or `src/main/settingsHandlers` for
 * `src/main/settingsIpc.ts`).
 */
export function listModuleTreeFilesSync(root: string, relFacadePath: string): string[] {
  const normalized = normalizeRel(relFacadePath);
  const files: string[] = [];
  const seen = new Set<string>();
  const add = (rel: string): void => {
    const clean = normalizeRel(rel);
    if (!seen.has(clean)) {
      seen.add(clean);
      files.push(clean);
    }
  };

  const facadeAbs = join(root, normalized);
  if (existsSync(facadeAbs)) {
    add(normalized);
  }

  const companionDirs: string[] = [];
  if (/\.[cm]?tsx?$/.test(normalized)) {
    companionDirs.push(normalized.replace(/\.[cm]?tsx?$/, ""));
  }
  const extras = EXTRA_COMPANION_DIRS[normalized];
  if (extras) {
    companionDirs.push(...extras);
  }

  for (const dirRel of companionDirs) {
    const found: string[] = [];
    walkTsFilesSync(root, join(root, dirRel), found);
    for (const f of found) add(f);
  }

  return files;
}

/**
 * Synchronously reads a split facade and all of its extracted submodules concatenated together.
 * Use in static absence/presence guards so invariants keep covering code after a facade split.
 */
export function readModuleTreeSync(root: string, relFacadePath: string): string {
  const files = listModuleTreeFilesSync(root, relFacadePath);
  return files.map((rel) => readFileSync(join(root, rel), "utf8")).join("\n");
}

/**
 * Asynchronously reads a split facade and all of its extracted submodules concatenated together.
 */
export async function readModuleTree(root: string, relFacadePath: string): Promise<string> {
  const files = listModuleTreeFilesSync(root, relFacadePath);
  const parts = await Promise.all(files.map((rel) => readFile(join(root, rel), "utf8")));
  return parts.join("\n");
}
