import { basename, dirname, join, relative, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { ExclusionPolicy } from "../../exclusionPolicy.ts";
import type { FolderLook, PrivatePlace } from "../../exclusionPolicy/privateFolders.ts";
import { withPathCheckMemo } from "../../pathCheckMemo.ts";
import { commandReach } from "./commandReach.ts";
import { ExclusionBlockedError } from "./exclusionBlocked.ts";
import { areCommitsHere, findKeptPrivate, isIgnoredBelow } from "./keptFiles.ts";
import type { Lookup } from "./lineWords.ts";
import { lookUp } from "./onDisk.ts";
import {
  ANY,
  MAX_PATH_LENGTH,
  takingOf,
  type GitLine,
  type GitNames,
  type GitShown,
} from "./operands.ts";

/** How long one command is looked into, git and the disk included, before she asks instead. */
export const PATIENCE_MS = 1_000;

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

/**
 * So many of the paths one command names are looked up on disk, at most. It bounds what checking
 * it costs where the disk is slow, too, as time spent there is no other command's.
 */
export const MOST_LOOKED_UP = 4_000;

/**
 * Calls `look` for one path after the other, as many in one go as there is time for: the folders
 * above them are mostly the same, and so asked about once. False when it is late before the end.
 */
export async function inBatches(
  paths: Iterable<string>,
  look: (path: string) => void,
  isLate: () => boolean,
  breathe: () => Promise<void>,
): Promise<boolean> {
  const left = paths[Symbol.iterator]();
  let next = left.next();
  while (next.done !== true) {
    await breathe();
    if (isLate()) return false;
    const end = performance.now() + STRETCH_MS;
    withPathCheckMemo(() => {
      for (; next.done !== true && performance.now() < end; next = left.next()) look(next.value);
    });
  }
  return true;
}

/** From when on what is seen counts for a command, and how long it is waited for. */
type Wait = Required<Pick<FolderLook, "since" | "until">>;

/** What is known of one thing a command reads. */
type Finding =
  | { answer: "no" }
  /** It takes in a private place; `sure` when it cannot but do so. */
  | {
      answer: "private";
      sure: boolean;
      place: string;
      pattern: string | null;
      folder: string;
      /** When git shows it: the command that leaves it out, if there is one. */
      git?: string | null;
    }
  | { answer: "unknown"; folder: string };

/**
 * Refuses a command that reads a place the user's rules keep private without naming it (by going
 * through a folder it is in, say). Returns the doubt when it only may do so, or when not all of
 * what it reads could be looked at by `until`: then it is the user who decides.
 */
export async function checkCommandReach(
  policy: ExclusionPolicy,
  command: string,
  workspace: string,
  home: string,
  until: number,
): Promise<PrivacyDoubt | null> {
  const breathe = stretches();
  const { reaches, unread } = commandReach(command, workspace, home);
  const wait: Wait = { since: performance.now(), until };
  let doubt: Finding = { answer: "no" };
  const isLate = (): boolean => performance.now() >= until;
  const paths = new Set(reaches.flatMap(({ choices }) => choices.flat().map(({ path }) => path)));
  const places = new Map<string, boolean>();
  const known = await inBatches(
    [...paths].filter((path) => path.length <= MAX_PATH_LENGTH).slice(0, MOST_LOOKED_UP),
    (path) => places.set(path, policy.isCustomExcludedPlace(path)),
    isLate,
    breathe,
  );
  let late = !known;
  for (const { choices } of reaches) {
    const found: Finding[] = [];
    for (const lookups of choices) {
      let worst: Finding = { answer: "no" };
      for (const lookup of lookups) {
        if (worst.answer === "private" && worst.sure) break;
        const isPrivate = places.get(lookup.path);
        if (isPrivate) {
          worst = graver(worst, itself(lookup));
          continue;
        }
        await breathe();
        late ||= isLate() || (isPrivate === undefined && lookup.path.length <= MAX_PATH_LENGTH);
        if (late) break;
        worst = graver(worst, await findingFor(policy, lookup, wait));
      }
      found.push(worst);
    }
    // It is really in one of the folders: refused only when it makes no difference in which.
    const sure = found.every((one) => one.answer === "private" && one.sure);
    const worst = found.reduce(graver, { answer: "no" });
    if (sure && worst.answer === "private") throw refusal(worst);
    doubt = graver(doubt, worst);
    if (late) break;
  }
  const rules = rulesOf(policy);
  if (doubt.answer === "private") {
    const rule =
      doubt.pattern === null ? "privacy rules keep" : `privacy rule "${doubt.pattern}" keeps`;
    const notice = `This may include "${doubt.place}", which your ${rule} private.`;
    return { notice, unfinished: false };
  }
  if (unread === "too much") return tooIntricate(policy);
  if (unread === "some") {
    const notice = `Not all of this command could be worked out beforehand, so it may include something your ${rules} private.`;
    return { notice, unfinished: false };
  }
  if (doubt.answer === "unknown") {
    const notice = `Not everything in "${doubt.folder}" could be checked, so this may include something your ${rules} private.`;
    return { notice, unfinished: true };
  }
  return late ? ranOutOfTime(policy) : null;
}

/** The doubt that is left when there was no time to compare everything a command names. */
export function ranOutOfTime(policy: ExclusionPolicy): PrivacyDoubt {
  const notice = `Not all that this command reads could be checked in time, so it may include something your ${rulesOf(policy)} private.`;
  return { notice, unfinished: true };
}

/** What is said of a command that is longer or more involved than can be worked out. */
export function tooIntricate(policy: ExclusionPolicy): PrivacyDoubt {
  const notice = `This command is too intricate to check for your private folders, so it may include something your ${rulesOf(policy)} private.`;
  return { notice, unfinished: false };
}

/** The user's rules by name, as many as there is room for in a question. */
function rulesOf(policy: ExclusionPolicy): string {
  const patterns = policy.customPathPatterns();
  const shown = patterns.slice(0, 3).map((pattern) => `"${pattern}"`);
  const more = patterns.length - shown.length;
  if (more > 0) shown.push(`${more} more`);
  const last = shown.pop() ?? "";
  return shown.length === 0
    ? `privacy rule ${last} keeps`
    : `privacy rules ${shown.join(", ")} and ${last} keep`;
}

function graver(a: Finding, b: Finding): Finding {
  const weight = (one: Finding): number =>
    one.answer === "private" ? (one.sure ? 3 : 2) : one.answer === "unknown" ? 1 : 0;
  return weight(b) > weight(a) ? b : a;
}

function refusal(found: Extract<Finding, { answer: "private" }>): ExclusionBlockedError {
  const { pattern, place, folder, git } = found;
  if (pattern === null) return new ExclusionBlockedError("path", place);
  if (git === undefined) {
    return new ExclusionBlockedError(
      "path",
      pattern,
      `Refused recursive access under "${folder}": includes excluded path "${pattern}" blocked by your privacy exclusion rules.`,
    );
  }
  const instead = git === null ? "" : ` This leaves it out: ${git}`;
  return new ExclusionBlockedError(
    "path",
    pattern,
    `Refused: what git shows here is from "${place}" too, and so includes excluded path "${pattern}" blocked by your privacy exclusion rules.${instead}`,
  );
}

/** What is in a private folder, or one itself: whatever is read there is private. */
function itself({ path, rest, unsure }: Lookup): Finding {
  const folder = basename(path) || path;
  const guessed = unsure === true || rest.some((name) => name.includes(ANY));
  return { answer: "private", sure: !guessed, place: folder, pattern: null, folder };
}

async function findingFor(policy: ExclusionPolicy, lookup: Lookup, wait: Wait): Promise<Finding> {
  const { path, shown } = lookup;
  if (path.length > MAX_PATH_LENGTH) return { answer: "no" };
  if (shown) return shownByGit(policy, lookup, shown, wait);
  return onDisk(policy, lookup, wait);
}

/** Of so many private places it is found out whether git is told to ignore them. */
const MOST_IGNORED = 8;

async function onDisk(policy: ExclusionPolicy, lookup: Lookup, wait: Wait): Promise<Finding> {
  const { path, rest } = lookup;
  // Where to start is known only without a wildcard, and that is gone through at any rate.
  const notIgnored = lookup.notIgnored && rest.length === 0;
  const ignored = new Set<string>();
  for (;;) {
    const { finding, at } = await placeOnDisk(policy, lookup, wait, ignored);
    if (at === null || !notIgnored || ignored.size === MOST_IGNORED) return finding;
    if (hasOtherRules(at) || !(await isIgnoredBelow(path, at, wait.until))) return finding;
    ignored.add(at);
  }
}

/** Whether a file that is not git's may say what is left out at a path, or that it is not. */
function hasOtherRules(path: string): boolean {
  const folder = dirname(path);
  if (folder === path) return false;
  const files = [".ignore", ".fdignore", ".rgignore"];
  return files.some((name) => lookUp(join(folder, name)) !== "nothing") || hasOtherRules(folder);
}

/** The first private place that is taken in, but for the `ignored` ones, and where it is. */
async function placeOnDisk(
  policy: ExclusionPolicy,
  lookup: Lookup,
  wait: Wait,
  ignored: ReadonlySet<string>,
): Promise<{ finding: Finding; at: string | null }> {
  const { path, rest, whole, maxDepth, repository, unsure, mayAppear } = lookup;
  const folder = basename(path) || path;
  const guessed = unsure === true || rest.some((name) => name.includes(ANY));
  if (maxDepth === 0 || (rest.length === 0 && !whole)) {
    return { finding: { answer: "no" }, at: null };
  }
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
    ...(mayAppear ? { mayAppear } : {}),
    counts: (below, place) => {
      const isOut = ignored.has(place.written) || (lookup.inModules && !isInModule(path, below));
      const answer = isOut ? "no" : taken(below, place);
      if (answer !== "no") answers.set(place, answer);
      return answer !== "no";
    },
  });
  const isSure = (place: PrivatePlace): boolean =>
    answers.get(place) === "yes" && !place.inDependency && !place.absent && unsure !== true;
  const place = places.find(isSure) ?? places[0];
  if (place) {
    const { pattern, written } = place;
    const named = shownPath(path, place.path);
    return {
      finding: { answer: "private", sure: isSure(place), place: named, pattern, folder },
      at: written,
    };
  }
  return { finding: complete ? { answer: "no" } : { answer: "unknown", folder }, at: null };
}

/** Whether a folder on the way to a place below `path` is a repository of its own. */
function isInModule(path: string, below: readonly string[]): boolean {
  return below.some((_, at) => lookUp(join(path, ...below.slice(0, at + 1), ".git")) !== "nothing");
}

/** Whether a private file is among those git shows, which git knows and the disk does not. */
async function shownByGit(
  policy: ExclusionPolicy,
  lookup: Lookup,
  shown: GitShown,
  wait: Wait,
): Promise<Finding> {
  const { path, limits, unsure } = lookup;
  const folder = basename(path) || path;
  const ask = async (questions: readonly GitNames[]): Promise<Finding | "no repository" | null> => {
    let from = "";
    const specs = policy.privatePathspecs(path);
    if (specs?.length === 0) return { answer: "no" };
    const { found, complete, repository } = await findKeptPrivate(
      questions,
      (start) => {
        const placeOf = policy.privateNamesBelow(start);
        from = relative(path, start).split(sep).join("/");
        return placeOf && { placeOf, specs };
      },
      (_, name) => limits?.takes([from, name].filter(Boolean).join("/"), false) ?? "yes",
      wait.until,
    );
    if (found) {
      const { below, place } = found.named;
      const sure = found.sure && shown.sure && !place.inDependency && unsure !== true;
      const git = shown.command && withoutPrivate(shown.command, specs);
      return { answer: "private", sure, place: below, pattern: place.pattern, folder, git };
    }
    if (!repository) return "no repository";
    return complete ? { answer: "no" } : null;
  };
  const { unlessCommits: objects } = shown;
  if (objects && (await areCommitsHere(objects, wait.until))) return { answer: "no" };
  let said = await ask(shown.now);
  if (said !== null && said !== "no repository") {
    if (said.answer === "private" || !shown.later) return said;
    said = await ask(shown.later);
    if (said !== null && said !== "no repository") {
      return said.answer === "private" ? { ...said, sure: false } : said;
    }
  }
  if (said === "no repository") {
    if (shown.elsewhere === "nothing") return { answer: "no" };
    const isKnown = shown.elsewhere === "files" && !unsure;
    return onDisk(policy, { ...lookup, ...(isKnown ? {} : { unsure: true }) }, wait);
  }
  // Git could not say. What is on disk may be all there is, or nothing git ever saw.
  const seen = await onDisk(policy, { ...lookup, unsure: true }, wait);
  return seen.answer === "private" ? seen : { answer: "unknown", folder };
}

const MOST_LEFT_OUT = 12;

/** The same command with the private places left out, as it can be given in a shell. */
function withoutPrivate(
  { folder, words }: GitLine,
  specs: readonly string[] | null,
): string | null {
  if (specs === null || specs.length > MOST_LEFT_OUT || specs.includes(":(top)")) return null;
  const quote = process.platform === "win32" ? '"' : "'";
  const line = [...(folder === "" ? [] : ["cd", folder, "&&"]), ...words].map((word) =>
    /^(?:[\w@%+=:,./-]+|&&)$/.test(word)
      ? word
      : `${quote}${quote === "'" ? word.replaceAll("'", `'\\''`) : word}${quote}`,
  );
  const without = specs.map((spec) => `${quote}${spec.replace(":(top", ":(top,exclude")}${quote}`);
  return [...line, ...without].join(" ");
}

type Taken = "yes" | "maybe" | "no";

/** Tells whether what is looked up takes in a place, by the names on the way to it. */
function takenBy(
  { path, rest, whole, lists, maxDepth, repository, limits, skips, skipsNamed }: Lookup,
  ignoresCase: boolean,
): (below: readonly string[], place: PrivatePlace) => Taken {
  /** The way from the top of the repository; null when it is outside of that. */
  const way = repository === undefined ? null : relative(repository, path).split(sep).join("/");
  const fromTop = way === null || /^\.\.(?:\/|$)/.test(way) ? null : way;
  const taking = takingOf(rest, { whole, lists }, ignoresCase);
  return (below, place) => {
    // Of a folder at the last level only its name is shown, nothing of what is in it.
    if (
      maxDepth !== undefined &&
      below.length > 0 &&
      below.length - rest.length + (place.folder ? 1 : 0) > maxDepth
    ) {
      return "no";
    }
    const written = place.written.split("/").slice(-below.length);
    // What the line names itself is not left out, and by its name only a folder is.
    const from = Math.max(0, rest.length - (skipsNamed ? 1 : 0));
    const passed = below.length === 0 ? [] : written.slice(from, place.folder ? undefined : -1);
    if (skips && passed.some((name) => skips.includes(name))) return "no";
    let fits: Taken = "yes";
    if (limits && fromTop !== null) {
      const names = below.length === 0 ? [] : written;
      fits = limits.takes([fromTop, ...names].filter(Boolean).join("/"), place.folder);
    } else if (limits) fits = "maybe";
    if (below.length === 0 || fits === "no") return fits;
    const taken = taking(below, place.folder);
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
