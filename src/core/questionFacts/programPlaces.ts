import { posix } from "node:path";
import type { Deed } from "./commandReading.ts";
import { isWithin, type DiskLook } from "./diskLook.ts";

/** Where the system keeps its programs, what they load as they start, and what they go by. */
const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt"];

/**
 * The folders whose files decide what a program called by its name does; null when one of them
 * is whatever folder the command runs in (an empty or a relative part of the search path).
 */
export function programFolders(
  home: string,
  searchPath: string = process.env["PATH"] ?? "",
): string[] | null {
  const searched = searchPath.split(":");
  if (!searched.every((folder) => folder.startsWith("/"))) return null;
  // Python programs, such as `trash-put`, load what they find in the user's own `lib` as well.
  const own = ["bin", "lib"].map((name) => posix.join(home, ".local", name));
  return [...new Set([...SYSTEM, ...own, ...searched.map((folder) => posix.join(folder))])];
}

/** Whether a part of the line writes something while another one runs a program. */
export const writesBesidePrograms = (deeds: readonly Deed[]): boolean =>
  deeds.filter((deed) => deed.program !== undefined).length > 1 &&
  deeds.some((deed) => deed.kind === "write");

/**
 * Whether every part of the line runs the programs that are there now. In
 * `cp a ~/.local/bin/cat && cat b` the second part runs the file that was just put there, and
 * what that does nobody has read. "unknown" when something is written and it is not known
 * where programs are found. The order does not count: parts of a pipe run side by side.
 */
export function programsHoldStill(
  deeds: readonly Deed[],
  look: DiskLook | undefined,
  places: readonly string[] | null,
): "yes" | "no" | "unknown" {
  if (!writesBesidePrograms(deeds)) return "yes";
  if (places === null) return "unknown";
  const written = deeds.filter((deed) => deed.kind === "write").flatMap((deed) => deed.picks);
  const leads = (path: string): boolean =>
    places.some((place) => isWithin(place, path) || isWithin(path, place));
  return written.some((pick) => {
    const at = look?.picks.get(pick)?.at;
    return at ? leads(at.asked) || leads(at.real) : leads(pick.path);
  })
    ? "no"
    : "yes";
}

/** The programs of the line that are looked up on the search path, once each. */
export const programsByName = (deeds: readonly Deed[]): string[] => [
  ...new Set(deeds.flatMap(({ program }) => (program && !program.includes("/") ? [program] : []))),
];
