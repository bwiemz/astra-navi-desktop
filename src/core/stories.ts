/**
 * C1 shared stories: the pure parts. The error signature that a later failure is matched by, and
 * the fixed text of the line she says when it matches. Nothing here reads a store, a brain or IPC.
 */
import { isPlaceholderBranch } from "../shared/branchPlaceholder.ts";
import type { DetailItem } from "../shared/ipc.ts";

const CODE_IN_TEXT = /\b[A-Z]{1,4}\d{3,5}\b/;
const QUOTED = /'([^']*)'|"([^"]*)"|`([^`]*)`/g;

function baseName(file: string): string {
  const parts = file.split(/[\\/]/);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

/**
 * Same error, same signature, wherever it was built: `code|file|stem`. The code is `item.code`, else
 * the first code-looking word in the text. The file is its base name. The stem is the message with
 * its quoted names pulled out and kept (so `'Foo'` and `'Bar'` differ), path-like tokens and digits
 * removed, and the names appended. Null when all three are empty.
 */
export function errorSignature(item: Pick<DetailItem, "code" | "file" | "text">): string | null {
  const code = item.code || (CODE_IN_TEXT.exec(item.text)?.[0] ?? "");
  const file = baseName(item.file ?? "");
  const identifiers: string[] = [];
  const unquoted = item.text.replace(QUOTED, (_all, a?: string, b?: string, c?: string) => {
    const quoted = (a ?? b ?? c ?? "").trim();
    // R5: a quoted path is kept as its base name, so the same header under another root matches.
    // R70b: trailing separators go first, so a folder ('src/', 'C:\…\Intermediate\') keeps its
    // last name and no absolute path is stored; a token of separators only ('/') stays as it is.
    const folder = quoted.replace(/(?<![\\/])[\\/]+$/, "");
    const path = /[\\/]/.test(quoted) ? (folder === "" ? quoted : baseName(folder)) : quoted;
    const name = path.toLowerCase();
    if (name !== "") identifiers.push(name);
    return " ";
  });
  const words = unquoted
    .split(/\s+/)
    .filter((token) => !/[\\/]/.test(token))
    .join(" ")
    .replace(/\d+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const stem = [words, ...identifiers].filter((part) => part !== "").join(" ");
  if (code === "" && file === "" && stem === "") return null;
  return `${code}|${file}|${stem}`;
}

/** Whole minutes under an hour, whole hours under a day, else whole days. */
export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "a minute";
  const plural = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return plural(hours, "hour");
  return plural(Math.round(hours / 24), "day");
}

export interface StoryLineInput {
  savedAt: string;
  fix: string | null;
  evidence: { branch: string };
  hard: { redForMs: number };
}

/**
 * What she says when a saved story matches. The date is the story's own `savedAt`; `now` is kept so
 * the signature stays stable if a relative date is ever wanted. With no fix words she says nothing
 * about how it was fixed and lists no steps. A branch the watch did not know ("-", "unknown") is
 * not named (R68).
 */
export function storyLine(story: StoryLineInput, now: Date): string {
  void now; // the date is the story's own (R4); the parameter is part of the contract
  const date = new Date(story.savedAt).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
  const { branch } = story.evidence;
  const head = isPlaceholderBranch(branch)
    ? `You've hit this before (${date})`
    : `You've hit this before (${date}, ${branch})`;
  if (story.fix !== null) {
    return `${head}. What got it passing, in your words: "${story.fix}"`;
  }
  return `${head}: it passed ${formatDuration(story.hard.redForMs)} later. What fixed it wasn't recorded.`;
}

/**
 * The project and its target as said in words (R75, R75b). A target that starts with the
 * project's name (case-insensitive) drops it only at a word boundary: `Orbit` + `Orbit` is "Orbit",
 * `OrbitEditor` is "Orbit Editor" and `Orbit2Server` "Orbit 2Server" (the rest starts with an
 * uppercase letter or a digit), and `Orbit-Server`, `Orbit_Server` or `Orbit Server` is "Orbit
 * Server" (one separator goes too). Any other target is kept whole: `Orbital`, `orbiteditor`.
 * Display only: the stored target and every match key keep the target as it is.
 */
export function buildName(project: string, target: string): string {
  const whole = `${project} ${target}`;
  const head = target.slice(0, project.length);
  if (project === "" || head.toLowerCase() !== project.toLowerCase()) return whole;
  const rest = target.slice(project.length);
  if (rest === "") return project;
  if (/^[\p{Lu}\p{Nd}]/u.test(rest)) return `${project} ${rest}`;
  const afterSeparator = rest.slice(1);
  if (/^[-_ ]/.test(rest) && afterSeparator !== "") return `${project} ${afterSeparator}`;
  return whole;
}

/** The words under a story that say when it applies. */
export function whenWords(project: string, target: string): string {
  return `When the ${buildName(project, target)} build fails with one of these errors again. The branch and the toolchain don't matter.`;
}
