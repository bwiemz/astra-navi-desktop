/** Translates a fault's frames from the built bundle (`out/`) to her source (`src/`). */
import { readFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { RawFrame } from "../signature.ts";

/** `<root>/<folder>/<rest>` as `rest` (with `/` separators), or null when `path` is not under it. */
function under(root: string, folder: string, path: string): string | null {
  const rel = relative(resolve(root, folder), resolve(path));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

function loadMap(mapPath: string, cache: Map<string, SourceMap | null>): SourceMap | null {
  if (cache.has(mapPath)) return cache.get(mapPath) ?? null;
  let map: SourceMap | null;
  try {
    map = new SourceMap(
      JSON.parse(readFileSync(mapPath, "utf8")) as ConstructorParameters<typeof SourceMap>[0],
    );
  } catch {
    map = null;
  }
  cache.set(mapPath, map);
  return map;
}

/** `src/<path>:<line>` for a frame in her source or in the built bundle, else null. Never throws. */
export function translateFrame(
  frame: RawFrame,
  checkoutRoot: string,
  cache: Map<string, SourceMap | null> = new Map(),
): string | null {
  try {
    const direct = under(checkoutRoot, "src", frame.path);
    if (direct !== null) return `src/${direct}:${frame.line}`;
    if (under(checkoutRoot, "out", frame.path) === null) return null;
    const mapPath = `${frame.path}.map`;
    const map = loadMap(mapPath, cache);
    if (map === null) return null;
    const entry = map.findEntry(frame.line - 1, frame.column - 1);
    // An unmapped position comes back as an empty object.
    if (!("originalSource" in entry) || typeof entry.originalSource !== "string") return null;
    // A source may be a path or a file URL; both resolve against the map file's folder.
    const source = entry.originalSource.startsWith("file://")
      ? fileURLToPath(entry.originalSource)
      : resolve(dirname(mapPath), entry.originalSource);
    const original = under(checkoutRoot, "src", source);
    return original === null ? null : `src/${original}:${entry.originalLine + 1}`;
  } catch {
    return null;
  }
}

/** The top frame and callers as `src/…:line`; null when the top will not translate. */
export function translateFault(
  frames: { top: RawFrame; callers: RawFrame[] },
  checkoutRoot: string,
): { topFrame: string; callers: string[] } | null {
  const cache = new Map<string, SourceMap | null>();
  const topFrame = translateFrame(frames.top, checkoutRoot, cache);
  if (topFrame === null) return null;
  const callers: string[] = [];
  for (const caller of frames.callers) {
    const one = translateFrame(caller, checkoutRoot, cache);
    if (one !== null) callers.push(one);
  }
  return { topFrame, callers };
}
