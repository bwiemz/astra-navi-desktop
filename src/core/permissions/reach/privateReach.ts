import { basename, relative, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { ExclusionPolicy } from "../../exclusionPolicy.ts";
import type { PrivatePlace } from "../../exclusionPolicy/privateFolders.ts";
import { commandReach, type Lookup } from "./commandReach.ts";
import { ExclusionBlockedError } from "./exclusionBlocked.ts";
import { ANY, leavesOut, takesIn, type Target } from "./operands.ts";

/** How long one command's folders are looked through before she asks instead. */
const PATIENCE_MS = 2_000;
/** How long the checks of one command may go on without letting anything else run. */
const STRETCH_MS = 8;

/** What is known of one thing a command reads. */
type Finding =
  | { answer: "no" }
  /** It takes in a private place; `sure` when it cannot but do so. */
  | { answer: "private"; sure: boolean; place: string; pattern: string | null; folder: string }
  | { answer: "unknown"; folder: string };

/**
 * Refuses a command that reads a place the user's rules keep private without naming it (by going
 * through a folder it is in, say). Returns what to say when it only may do so, or when not all
 * of what it reads could be looked at: then it is the user who decides.
 */
export async function checkCommandReach(
  policy: ExclusionPolicy,
  command: string,
  workspace: string,
  home: string,
): Promise<string | null> {
  if (!policy.hasCustomPathRules()) return null;
  const { reaches, complete } = commandReach(command, workspace, home);
  const until = performance.now() + PATIENCE_MS;
  let began = performance.now();
  let doubt: Finding | null = null;
  for (const { choices } of reaches) {
    if (performance.now() - began > STRETCH_MS) {
      await nextTurn();
      began = performance.now();
    }
    const found: Finding[] = [];
    for (const lookups of choices) {
      let worst: Finding = { answer: "no" };
      for (const lookup of lookups) {
        worst = graver(worst, await findingFor(policy, lookup, until));
        if (worst.answer === "private" && worst.sure) break;
      }
      found.push(worst);
    }
    // It is really in one of the folders: refused only when it makes no difference in which.
    const sure = found.every((one) => one.answer === "private" && one.sure);
    const worst = found.reduce(graver);
    if (sure && worst.answer === "private") throw refusal(worst);
    doubt = doubt === null ? worst : graver(doubt, worst);
  }
  if (doubt?.answer === "private") {
    const rule =
      doubt.pattern === null ? "privacy rules keep" : `privacy rule "${doubt.pattern}" keeps`;
    return `This may include "${doubt.place}", which your ${rule} private.`;
  }
  if (doubt?.answer === "unknown") {
    return `Not everything in "${doubt.folder}" could be checked against your privacy rules, so this may include something you keep private.`;
  }
  return complete
    ? null
    : "Not all of this command could be checked against your privacy rules, so it may include something you keep private.";
}

function graver(a: Finding, b: Finding): Finding {
  const weight = (one: Finding): number =>
    one.answer === "private" ? (one.sure ? 3 : 2) : one.answer === "unknown" ? 1 : 0;
  return weight(b) > weight(a) ? b : a;
}

function refusal(found: Extract<Finding, { answer: "private" }>): ExclusionBlockedError {
  if (found.pattern === null) return new ExclusionBlockedError("path", found.place);
  return new ExclusionBlockedError(
    "path",
    found.pattern,
    `Refused recursive access under "${found.folder}": includes excluded path "${found.pattern}" blocked by your privacy exclusion rules.`,
  );
}

async function findingFor(
  policy: ExclusionPolicy,
  lookup: Lookup,
  until: number,
): Promise<Finding> {
  const { path, rest, whole, lists, maxDepth, repository, unsure } = lookup;
  const folder = basename(path) || path;
  const guessed = unsure === true || rest.some((name) => name.includes(ANY));
  // In a private folder, or one itself: whatever is read there is private.
  if (
    policy.isCustomExcluded({ path }) ||
    policy.isCustomExcluded({ path: `${path}${sep}__astra_excl_probe__` })
  ) {
    return { answer: "private", sure: !guessed, place: folder, pattern: null, folder };
  }
  if (maxDepth === 0 || (rest.length === 0 && !whole)) return { answer: "no" };

  const { ignoresCase } = policy;
  const without = (lookup.without ?? []).flatMap((target) => namesFrom(path, target) ?? []);
  if (without.some((names) => names.length === 0)) return { answer: "no" };
  const taken = (below: readonly string[], place: PrivatePlace): "yes" | "maybe" | "no" => {
    if (below.length === 0) return "yes";
    // Of a folder at the last level only its name is shown, nothing of what is in it.
    if (maxDepth !== undefined && below.length - rest.length + (place.folder ? 1 : 0) > maxDepth) {
      return "no";
    }
    if (without.some((names) => leavesOut(names, below, ignoresCase))) return "no";
    return takesIn(rest, below, place.folder, { whole, lists }, ignoresCase);
  };
  const deepest = maxDepth === undefined ? undefined : maxDepth + rest.length;
  const levels = guessed || whole ? deepest : rest.length;
  const answers = new Map<PrivatePlace, "yes" | "maybe">();
  const { places, complete } = await policy.findCustomExcludedUnder(path, {
    until,
    ...(levels === undefined ? {} : { maxDepth: levels }),
    ...(repository === undefined ? {} : { repository }),
    counts: (below, place) => {
      const answer = taken(below, place);
      if (answer !== "no") answers.set(place, answer);
      return answer !== "no";
    },
  });
  const isSure = (place: PrivatePlace): boolean =>
    answers.get(place) === "yes" && !place.inDependency && unsure !== true;
  const place = places.find(isSure) ?? places[0];
  if (place) {
    return {
      answer: "private",
      sure: isSure(place),
      place: shownPath(path, place.path),
      pattern: place.pattern,
      folder,
    };
  }
  return complete ? { answer: "no" } : { answer: "unknown", folder };
}

/** The names from `path` down to what is left out; null when that is somewhere else. */
function namesFrom(path: string, target: Target): string[][] | null {
  const between = relative(path, target.path);
  if (between === "") return [[...target.rest]];
  const names = between.split(sep);
  if (names[0] !== "..") return [[...names, ...target.rest]];
  // The folder left out has this one in it.
  return target.rest.length === 0 && names.every((name) => name === "..") ? [[]] : null;
}

/** A private place as it is said in the question: from the folder that is read. */
function shownPath(path: string, place: string): string {
  const slashed = path.replace(/\\/g, "/");
  const names = place.split("/");
  const at = slashed.split("/").length - (slashed.endsWith("/") ? 1 : 0);
  return place.toLowerCase().startsWith(slashed.toLowerCase())
    ? names.slice(at).join("/") || (names.at(-1) ?? place)
    : (names.slice(-2).join("/") ?? place);
}
