import { posix } from "node:path";
import { patternText, type Deed, type Pick } from "./commandReading.ts";
import type { DiskLook } from "./diskLook.ts";

/** A folder that goes with everything in it. */
export interface WholeFolder {
  place: string;
  /** The files in it, at any depth; null when they were not counted. */
  files: number | null;
}

/** What the picks of some deeds come to on the disk, each file and folder once. */
export interface Taken {
  /** None of them lies in another. */
  folders: WholeFolder[];
  /** The files that lie in none of `folders`, by their place. */
  files: string[];
  /** All files that go or change; null when they were not counted. */
  count: number | null;
}

/** Null when any pick was not seen for certain, or is a folder that is not taken whole. */
export function takenBy(deeds: readonly Deed[], look: DiskLook | undefined): Taken | null {
  const files = new Map<string, string>();
  const folders = new Map<string, WholeFolder>();
  for (const deed of deeds) {
    for (const pick of deed.picks) {
      const seen = look?.picks.get(pick);
      if (!seen?.at) return null;
      const { real, place } = seen.at;
      if (seen.kind === "file") files.set(real, place);
      else if (seen.kind === "folder" && takesFolders(deed)) {
        folders.set(real, { place, files: seen.files });
      } else if (seen.kind === "names") {
        for (const name of seen.names) {
          const inside = seen.folders.get(name);
          const [at, shown] = [posix.join(real, name), posix.join(place, name)];
          if (inside === undefined) files.set(at, shown);
          else folders.set(at, { place: shown, files: inside });
        }
      } else if (seen.kind !== "missing") return null;
    }
  }
  const goesAnyway = (real: string): boolean => {
    for (let inner = real, up = posix.dirname(real); up !== inner; up = posix.dirname(up)) {
      if (folders.has(up)) return true;
      inner = up;
    }
    return false;
  };
  const whole = [...folders].filter(([real]) => !goesAnyway(real)).map(([, folder]) => folder);
  const loose = [...files].filter(([real]) => !goesAnyway(real)).map(([, place]) => place);
  const counted = whole.every((folder) => folder.files !== null);
  return {
    folders: whole,
    files: loose,
    count: counted ? whole.reduce((sum, folder) => sum + (folder.files ?? 0), loose.length) : null,
  };
}

/** Whether a folder it names goes away with everything in it. */
export const takesFolders = (deed: Deed): boolean =>
  deed.folders && (deed.kind === "bin" || deed.kind === "delete");

/** Whether it takes away the root of the disk, or all that `*` stands for there. */
export const takesWholeDisk = (deed: Deed, pick: Pick): boolean =>
  takesFolders(deed) &&
  pick.path === "/" &&
  (pick.pattern === null || patternText(pick.pattern) === "*");
