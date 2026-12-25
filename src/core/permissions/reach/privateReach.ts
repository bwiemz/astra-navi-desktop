import { basename, relative, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { ExclusionPolicy } from "../../exclusionPolicy.ts";
import type { FolderLook, PrivatePlace } from "../../exclusionPolicy/privateFolders.ts";
import { commandReach, type Lookup } from "./commandReach.ts";
import { ExclusionBlockedError } from "./exclusionBlocked.ts";
import { findKeptPrivate } from "./keptFiles.ts";
import { ANY, takesIn, type GitNames } from "./operands.ts";
import { takesAll, takesSome } from "./pathspecs.ts";

/** How long one command's folders are looked through before she asks instead. */
const PATIENCE_MS = 2_000;

/** Why a command that need not take in anything private has to be asked about. */
export interface PrivacyDoubt {
  /** What the user is told. */
  notice: string;
  /** True when a longer look might have settled it. */
  unfinished: boolean;
}

/** How long the checks of one command may go on without letting anything else run. */
const STRETCH_MS = 8;

/** What a run of checks calls between any two of them: it lets everything else have its turn. */
export function stretches(): () => Promise<void> {
  let began = performance.now();
  return async () => {
    if (performance.now() - began <= STRETCH_MS) return;
    await nextTurn();
    began = performance.now();
  };
}

/** From when on what is seen counts for a command, and how long it is waited for. */
type Wait = Required<Pick<FolderLook, "since" | "until">>;

/** What is known of one thing a command reads. */
type Finding =
  | { answer: "no" }
  /** It takes in a private place; `sure` when it cannot but do so. */
  | { answer: "private"; sure: boolean; place: string; pattern: string | null; folder: string }
  | { answer: "unknown"; folder: string };

/**
 * Refuses a command that reads a place the user's rules keep private without naming it (by going
 * through a folder it is in, say). Returns the doubt when it only may do so, or when not all of
 * what it reads could be looked at: then it is the user who decides.
 */
export async function checkCommandReach(
  policy: ExclusionPolicy,
  command: string,
  workspace: string,
  home: string,
  patienceMs = PATIENCE_MS,
): Promise<PrivacyDoubt | null> {
  if (!policy.hasCustomPathRules()) return null;
  const { reaches, complete } = commandReach(command, workspace, home);
  const since = performance.now();
  const wait: Wait = { since, until: since + patienceMs };
  const breathe = stretches();
  let doubt: Finding | null = null;
  for (const { choices } of reaches) {
    const found: Finding[] = [];
    for (const lookups of choices) {
      let worst: Finding = { answer: "no" };
      for (const lookup of lookups) {
        await breathe();
        worst = graver(worst, await findingFor(policy, lookup, wait));
        if (worst.answer === "private" && worst.sure) break;
      }
      // Where a pattern was left for git to settle, nothing else has told of its rules.
      const spelledOut = lookups.some((lookup) => lookup.settledBy !== undefined);
      // What git has kept can only add a doubt.
      for (const lookup of lookups) {
        if (worst.answer === "private") break;
        if (!lookup.kept) continue;
        worst = graver(worst, await askGit(policy, lookup, lookup.kept, wait, spelledOut));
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
    const notice = `This may include "${doubt.place}", which your ${rule} private.`;
    return { notice, unfinished: false };
  }
  if (!complete) {
    const notice =
      "Not all of this command could be checked against your privacy rules, so it may include something you keep private.";
    return { notice, unfinished: false };
  }
  if (doubt?.answer === "unknown") {
    const notice = `Not everything in "${doubt.folder}" could be checked against your privacy rules, so this may include something you keep private.`;
    return { notice, unfinished: true };
  }
  return null;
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

async function findingFor(policy: ExclusionPolicy, lookup: Lookup, wait: Wait): Promise<Finding> {
  const { path, rest, whole, maxDepth, repository, unsure } = lookup;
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

  const taken = takenBy(lookup, policy.ignoresCase);
  const deepest = maxDepth === undefined ? undefined : maxDepth + rest.length;
  const levels = guessed || whole ? deepest : rest.length;
  // The shell goes through links by itself on its way to what a wildcard names.
  const followsLinks = lookup.followsLinks ?? (rest.length > 0 && !whole && !guessed);
  const answers = new Map<PrivatePlace, "yes" | "maybe">();
  const { places, complete } = await policy.findCustomExcludedUnder(path, {
    ...wait,
    ...(levels === undefined ? {} : { maxDepth: levels }),
    ...(repository === undefined || lookup.ignored ? {} : { repository }),
    followsLinks,
    counts: (below, place) => {
      const answer = taken(below, place);
      if (answer !== "no") answers.set(place, answer);
      return answer !== "no";
    },
  });
  const isSure = (place: PrivatePlace): boolean =>
    answers.get(place) === "yes" && !place.inDependency && unsure !== true;
  const place = places.find(isSure) ?? places[0];
  if (place && !isSure(place) && lookup.settledBy) {
    // The folder may have nothing in it that fits the pattern: that is for git to say.
    const settled = await askGit(policy, lookup, lookup.settledBy, wait, true);
    if (settled.answer !== "unknown") return settled;
  }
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

/**
 * Asks git, which knows the files that need not be on disk, whether a private one is among those
 * a command shows; `spelledOut` for the rules without a wildcard as well.
 */
async function askGit(
  policy: ExclusionPolicy,
  lookup: Lookup,
  questions: readonly GitNames[],
  { until }: Wait,
  spelledOut: boolean,
): Promise<Finding> {
  const { path, lists } = lookup;
  const taken = takenBy(lookup, policy.ignoresCase);
  const { found, complete } = await findKeptPrivate(
    questions,
    (from) => policy.privateNamesBelow(from, spelledOut),
    // Git went by the paths it was given itself; of a folder it may only have listed the names.
    ({ place, below }) => !lists || taken(below.split("/"), place) !== "no",
    until,
  );
  const folder = basename(path) || path;
  if (found) {
    const { pattern } = found.place;
    return { answer: "private", sure: false, place: found.below, pattern, folder };
  }
  return complete ? { answer: "no" } : { answer: "unknown", folder };
}

type Taken = "yes" | "maybe" | "no";

/** Tells whether what is looked up takes in a place, by the names on the way to it. */
function takenBy(
  { path, rest, whole, lists, maxDepth, repository, only, without = [] }: Lookup,
  ignoresCase: boolean,
): (below: readonly string[], place: PrivatePlace) => Taken {
  /** The way from the top of the repository; null when it is outside of that. */
  const way = repository === undefined ? null : relative(repository, path).split(sep).join("/");
  const fromTop = way === null || /^\.\.(?:\/|$)/.test(way) ? null : way;
  return (below, place) => {
    // Of a folder at the last level only its name is shown, nothing of what is in it.
    if (
      maxDepth !== undefined &&
      below.length > 0 &&
      below.length - rest.length + (place.folder ? 1 : 0) > maxDepth
    ) {
      return "no";
    }
    let fits: Taken = "yes";
    if (fromTop !== null) {
      const names = below.length === 0 ? [] : place.written.split("/").slice(-below.length);
      const at = [fromTop, ...names].filter(Boolean).join("/");
      if (without.some((pattern) => takesAll(pattern, at, place.folder))) return "no";
      if (only) {
        fits = takesSome(only, at, place.folder);
        // One private file among the many a pattern stands for: the others may be what is meant.
        if (fits === "yes" && !place.folder) fits = "maybe";
      }
    } else if (only) fits = "maybe";
    if (below.length === 0 || fits === "no") return fits;
    const taken = takesIn(rest, below, place.folder, { whole, lists }, ignoresCase);
    return taken === "yes" ? fits : taken;
  };
}

/** A private place as it is said in the question: from the folder that is read. */
function shownPath(path: string, place: string): string {
  const slashed = path.replace(/\\/g, "/");
  const names = place.split("/");
  const at = slashed.split("/").length - (slashed.endsWith("/") ? 1 : 0);
  return place.toLowerCase().startsWith(slashed.toLowerCase())
    ? names.slice(at).join("/") || (names.at(-1) ?? place)
    : names.slice(-2).join("/");
}
