import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { QUESTION_WORDS } from "../shared/plainWords.ts";
import {
  SENT,
  SENT_ALONG,
  UNDO,
  type QuestionFacts,
  type SentFact,
  type UndoFact,
} from "../shared/questionFacts.ts";
import { scrubCredentialTokens } from "./credentialScrub.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import {
  changesSomething,
  commandEffect,
  resolveToolPath,
  type PolicyContext,
} from "./permissions.ts";
import { TOOLS_DEF as TOOLS } from "./permissions/toolsAndSets.ts";
import {
  buildActionPreview,
  isPrivatePath,
  isSensitivePath,
  SENSITIVE_REASON,
  type ActionPreview,
} from "./riskRules.ts";
import { cmdSegments } from "./shellSnapshotTargets.ts";
import { planCommandCopies, planUndoCopies } from "./snapshotUndo/capturePlan.ts";
import { hasUnseen, withoutUnseen } from "./unseen.ts";
import {
  commandsIn,
  patternText,
  readCommand,
  type CommandReading,
  type Deed,
  type Pick,
} from "./questionFacts/commandReading.ts";
import {
  destinationsInCmd,
  destinationsOf,
  asksThroughAnother,
  isOnlyAskedHere,
  namesNoOtherPc,
  hostOf,
  type Destinations,
} from "./questionFacts/destinations.ts";
import {
  isWithin,
  lookAtPicks,
  type DiskLook,
  type LookAround,
  type LookLimits,
} from "./questionFacts/diskLook.ts";
import { NODE_DISK_HOST, type DiskHost } from "./questionFacts/ownDisk.ts";
import {
  programFolders,
  programsByName,
  programsHoldStill,
  writesBesidePrograms,
} from "./questionFacts/programPlaces.ts";
import { carriedBy, type Carried } from "./questionFacts/syncedFolders.ts";
import { takenBy, takesFolders, takesWholeDisk, type Taken } from "./questionFacts/taken.ts";

/**
 * The plain facts beside a question: what it touches, whether it can be undone, whether
 * anything is sent, and the whole text of what will run. Worked out from the request itself
 * by fixed rules; no model has a say in it, and what one wrote is only ever `herWords`.
 *
 * A person decides by these lines, so each says yes or no only when that is certain. Where only
 * a part is certain it says that part and what the rest depends on, without amber, which would
 * be on almost every file otherwise and soon be read over. Everywhere else it is "I can't tell",
 * in amber: another program, a place that may be on another machine, a device. In particular
 * `local_only` in an impact card is the default for whatever was not recognised, and is no proof
 * that nothing is sent.
 */

/** Where and how a command would run. */
export interface CommandPlace {
  /** The folder it starts in; null when that is not known. */
  startsIn: string | null;
  home: string;
  /** The name of the machine it runs on, when that is not this PC. */
  elsewhere?: string;
  platform?: NodeJS.Platform;
  /** Where programs are looked up; this process's own `PATH` when left out. */
  searchPath?: string;
}

/** What the rules and the disk said about a command, beyond its words. */
export interface CommandFindings {
  /** What the disk said about the picks of `reading`, which goes with it. */
  look?: DiskLook;
  reading?: CommandReading;
  /** The permission rules hold that it only looks. */
  onlyLooks?: boolean;
  /** It may run a program that it does not name. */
  unseenProgram?: boolean;
  /** An undo copy of every file that its words say it changes is kept first. */
  copyKept?: boolean;
  /** It runs in the sandbox, where the desktop's bin is not the user's. */
  boxed?: boolean;
  /** Her brain runs on this PC, so what a command prints stays here too. */
  thinksHere?: boolean;
  preview?: ActionPreview;
}

export interface QuestionAbout {
  /** The question the app itself puts when nothing better is certain. */
  title: string;
  herWords?: string | null;
  /** The rules ask with care, for whatever reason: only the PC may answer. */
  sensitive?: boolean;
  /** Why the rules ask. Only this tells a place with passwords or keys from the other reasons. */
  ruleSays?: string;
  pcOnly?: boolean;
  pcOnlyReason?: string | null;
}

/** The facts of a command, from its words and from what was found out about it. */
export function commandFacts(
  command: string,
  place: CommandPlace,
  about: QuestionAbout,
  found: CommandFindings = {},
): QuestionFacts {
  const windows = (place.platform ?? process.platform) === "win32";
  // cmd.exe reads a line by other rules, and another machine may be a Windows one.
  const words =
    windows || found.unseenProgram
      ? null
      : (found.reading ?? readCommand(command, place.startsIn, place.home));
  const odd = words?.deeds.map((deed) => namesAsOptions(deed, found.look)) ?? [];
  const reading = odd.every((names) => names === "none") ? words : null;
  const where = place.elsewhere;
  // Where another machine keeps its programs is not known.
  const programPlaces =
    found.look !== undefined
      ? found.look.programPlaces
      : where === undefined
        ? programFolders(place.home, place.searchPath)
        : null;
  const programs = programsHoldStill(reading?.deeds ?? [], found.look, programPlaces);
  const certain =
    reading !== null &&
    reading.deeds.every((deed) => deed.kind !== "unknown") &&
    programs === "yes" &&
    pathsHoldStill(reading.deeds, found.look);
  const preview = found.preview ?? buildActionPreview(TOOLS.runCommand, { command });
  const count = windows ? (cmdSegments(command)?.length ?? null) : commandsIn(command);
  const onlyLooks =
    found.unseenProgram !== true &&
    (found.onlyLooks === true || (reading?.deeds.every((deed) => deed.kind === "look") ?? false));
  const removal = where === undefined ? removalOf(reading, found.look) : null;
  const warnings = warningsFor(command, count);
  if (COMMAND_GAP.test(command.trim())) warnings.push(LARGE_GAP);
  if (odd.includes("some")) {
    warnings.push("A file here has a name that works as an option, so the command may do more.");
  }
  if (programs === "no") {
    warnings.push(
      "It writes where programs are kept, so another part of it may run something new.",
    );
  }
  if (!onlyLooks) {
    warnings.push(
      ...linksOnTheWay(found.look, place.home),
      ...otherNames(reading?.deeds ?? [], found.look),
    );
  }
  return {
    version: 1,
    title: removal
      ? removalTitle(removal, place)
      : count !== null && count > 1
        ? `Run these ${count} commands${where === undefined ? "" : ` on ${quoted(where)}`}?`
        : where === undefined
          ? about.title
          : `Run this command on ${quoted(where)}?`,
    herWords: herWords(about.herWords),
    touches: onlyLooks
      ? { text: "It only looks. No file is changed.", places: [], count: null }
      : touchesOf(reading, certain, found.look, place),
    undo: undoOf(reading, certain, onlyLooks, preview, found, where !== undefined, removal),
    sent: sentOf(command, reading, certain, onlyLooks, preview, found, place),
    exact: {
      kind: "command",
      label: QUESTION_WORDS.exactCommand,
      text: writtenOut(command),
    },
    ...standing(about),
    warnings,
  };
}

function standing(about: QuestionAbout): {
  pcOnly: boolean;
  pcOnlyReason: string | null;
  privateData: boolean;
} {
  const privateData = about.ruleSays?.includes(SENSITIVE_REASON) === true;
  const pcOnly = privateData || about.sensitive === true || about.pcOnly === true;
  return {
    pcOnly,
    pcOnlyReason: !pcOnly
      ? null
      : privateData
        ? QUESTION_WORDS.privateAtPc
        : (about.pcOnlyReason ?? QUESTION_WORDS.onlyAtPc),
    privateData,
  };
}

// ---------- the text itself ----------

/**
 * `text` whole, with every character that draws nothing, redraws its neighbours or passes
 * for an ordinary space written as its number. Line breaks and tabs stay.
 */
export function writtenOut(text: string): string {
  return Array.from(text, (char) => {
    if (char === "\n" || char === "\t" || char === " ") return char;
    if (!hasUnseen(char) && !/\s/u.test(char)) return char;
    return `<U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`;
  }).join("");
}

const unseenIn = (text: string): string[] =>
  writtenOut(text) === text
    ? []
    : ["It holds characters that can't be seen. They are written as numbers, like <U+200B>."];

/** What makes a command easy to misread. The blank lines of a letter or a file are no such thing. */
function warningsFor(text: string, commands: number | null): string[] {
  const warnings = unseenIn(text);
  if (commands !== null && commands > 1) warnings.push(`This is ${commands} commands in one.`);
  return warnings;
}

const LARGE_GAP = "There is a large gap in it. Read on to the very end.";
const COMMAND_GAP = /\n[ \t]*\n|[ \t]{16,}/;
/**
 * In a text that is no command a blank line or a deep indent is nothing special: a gap is what
 * could pass for the end of it. In a comparison an empty line still has its mark.
 */
const TEXT_GAP = /(?:^[-+ ]?[ \t]*\n){3}|(?<![ \t])[ \t]{40,}\S/m;

/** `parts` as they came, without the empty lines the app puts between them. */
function textWarnings(parts: readonly string[]): string[] {
  const warnings = warningsFor(parts.join("\n"), null);
  if (parts.some((part) => TEXT_GAP.test(part.trim()))) warnings.push(LARGE_GAP);
  return warnings;
}

/**
 * What the app itself said about a question. Each is made one line, so that a name or a text of
 * hers inside it cannot pass for a line of the app's own.
 */
function reasonLines(reasons: readonly (string | null | undefined)[]): string[] {
  const lines = reasons.map((text) => inOneLine(text ?? ""));
  return [...new Set(lines.filter((line) => line !== ""))];
}

function herWords(text: string | null | undefined): string | null {
  const line = withoutUnseen(text ?? "", { instead: " " })
    .replace(/\s+/g, " ")
    .trim();
  if (line === "") return null;
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

/** A name as part of a sentence: in quotes that it cannot close itself. */
function quoted(name: string): string {
  const whole = writtenOut(name)
    .replace(/[\n\t]/g, " ")
    .replace(/"/g, "'");
  return whole.length > 80 ? `"${whole.slice(0, 40)}…${whole.slice(-39)}"` : `"${whole}"`;
}

/**
 * A name that can stand in a sentence as it is. Any other goes in quotes: with an arrow in it
 * it would read as two folders, and with a whole sentence or a line break as one of these facts.
 */
const PLAIN_NAME = /^(?! )[\p{L}\p{M}\p{N} ._,&()+@#=~-]{1,40}(?<! )$/u;

/** `Pictures > Phone > doubles`, from the user's own folder on; the plain path elsewhere. */
export function folderInWords(folder: string, home: string, windows = false): string {
  const { relative, sep, isAbsolute, parse } = windows ? win32 : posix;
  if (folder === home) return "your own folder";
  const steps = relative(home, folder);
  const names = steps.split(sep);
  const outside = steps === "" || names[0] === ".." || isAbsolute(steps);
  const shown = outside ? folder.slice(parse(folder).root.length).split(sep) : names;
  if (!shown.every((name) => PLAIN_NAME.test(name) || name === "")) return quoted(folder);
  return outside ? folder : names.join(" > ");
}

// ---------- what it touches ----------

const PHOTOS = /\.(?:jpe?g|heic|heif|dng|raw|cr[23]|nef|arw)$/i;
const PICTURES = /\.(?:jpe?g|heic|heif|dng|raw|cr[23]|nef|arw|png|gif|webp|bmp|tiff?|svg|avif)$/i;
const VIDEOS = /\.(?:mp4|mkv|mov|avi|webm|m4v)$/i;

function counted(names: readonly string[]): string {
  const one = names.length === 1;
  const all = (kind: RegExp): boolean => names.every((name) => kind.test(name));
  if (all(PHOTOS)) return one ? "1 photo" : `${names.length} photos`;
  if (all(PICTURES)) return one ? "1 picture" : `${names.length} pictures`;
  if (all(VIDEOS)) return one ? "1 video" : `${names.length} videos`;
  return one ? "1 file" : `${names.length} files`;
}

/** "the .jpg files", for a wildcard whose matches were not counted. */
function uncounted(pattern: NonNullable<Pick["pattern"]>, orFolders: boolean): string {
  const text = patternText(pattern);
  const things = orFolders ? "the files and folders" : "the files";
  if (text === "*") return things;
  return /^\*\.[A-Za-z0-9]{1,8}$/.test(text)
    ? `the ${text.slice(1)} files`
    : `${things} named like ${quoted(text)}`;
}

/** "a, b and c". A name with a comma or an "and" of its own goes in quotes. */
function inList(names: readonly string[]): string {
  const shown = names.map((name) =>
    /^".*"$/.test(name) || !/,|\band\b/i.test(name) ? name : quoted(name),
  );
  const last = shown.pop() ?? "";
  return shown.length === 0 ? last : `${shown.join(", ")} and ${last}`;
}

/** A folder that goes with everything in it. */
const wholeFolder = (path: string, home: string): string =>
  `${path === home ? "your own folder" : `the folder ${folderInWords(path, home)}`} and everything in it`;

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Where it is, behind any link, in the user's own terms. */
const placeOf = (pick: Pick, look: DiskLook | undefined): string =>
  look?.picks.get(pick)?.at?.place ?? pick.path;

/** The folder it lies in; a folder that goes or changes with what is in it is a place itself. */
function placesOf(pick: Pick, deed: Deed, look: DiskLook | undefined): string[] {
  const seen = look?.picks.get(pick);
  const at = placeOf(pick, look);
  if (seen?.kind === "names" && seen.folders.size > 0) {
    const within = [...seen.folders.keys()].map((name) => posix.join(at, name));
    return seen.folders.size < seen.names.length ? [...within, at] : within;
  }
  if (pick.pattern !== null) return [at];
  const itself =
    seen?.kind === "folder"
      ? deed.folders
      : takesFolders(deed) && (seen === undefined || seen.kind === "unknown");
  return [itself ? at : posix.dirname(at)];
}

/** At most this many places go with a question. */
const PLACES_LISTED = 50;
const allListed = (places: number): string =>
  places <= PLACES_LISTED ? ", all listed below" : `, ${PLACES_LISTED} of them listed below`;

const NO_IDEA = "I can't tell everything it touches. Read all of it below.";

/**
 * Whether what was seen before is also how it is when each part of the line runs. In
 * `ln -s ~/Dropbox a && cp b a/c` the second path leads elsewhere by then, and in
 * `touch a.jpg; rm *.jpg` there is one more file.
 */
function pathsHoldStill(deeds: readonly Deed[], look: DiskLook | undefined): boolean {
  const real = (pick: Pick): string => look?.picks.get(pick)?.at?.real ?? pick.path;
  return deeds.every(
    (first) =>
      first.kind !== "write" ||
      deeds.every((other) => {
        if (other === first || other.kind === "look") return true;
        if (first.picks.length * other.picks.length > 10_000) return false;
        return other.picks.every((pick) => {
          const seen = look?.picks.get(pick);
          if (first.relinks !== true && pick.pattern === null && seen?.kind !== "folder") {
            return true;
          }
          if (first.relinks === true && look !== undefined && seen?.at?.linked !== false) {
            return false;
          }
          return !first.picks.some(
            (changed) => isWithin(real(changed), real(pick)) || isWithin(real(pick), real(changed)),
          );
        });
      }),
  );
}

function linksOnTheWay(look: DiskLook | undefined, home: string, windows = false): string[] {
  const { basename, dirname } = windows ? win32 : posix;
  const inWords = (folder: string): string => folderInWords(folder, home, windows);
  const told = new Set<string>();
  for (const [pick, { at }] of look?.picks ?? []) {
    if (at?.linked !== true) continue;
    const { asked, place } = at;
    const byFolder = pick.pattern !== null || basename(asked) !== basename(place);
    const [from, to] = byFolder ? [asked, place] : [dirname(asked), dirname(place)];
    told.add(`${capital(inWords(from))} leads to another place: ${inWords(to)}.`);
  }
  return told.size > 3 ? [`${told.size} paths here lead to other places.`] : [...told];
}

/** A file that stands under a second name changes under both when it is written into. */
function otherNames(deeds: readonly Deed[], look: DiskLook | undefined): string[] {
  const { basename } = process.platform === "win32" ? win32 : posix;
  const names = new Set<string>();
  for (const deed of deeds) {
    if (deed.kind !== "write") continue;
    for (const pick of deed.picks) {
      const seen = look?.picks.get(pick);
      if (seen?.kind === "file" && seen.shared && !seen.itself) {
        names.add(quoted(basename(placeOf(pick, look))));
      }
    }
  }
  return names.size > 3
    ? [`${names.size} files here have another name elsewhere. They change there too.`]
    : [...names].map((name) => `${name} has another name elsewhere. It changes there too.`);
}

function touchesOf(
  reading: CommandReading | null,
  certain: boolean,
  look: DiskLook | undefined,
  place: CommandPlace,
): QuestionFacts["touches"] {
  const changing = reading?.deeds.filter((deed) => deed.kind !== "look") ?? [];
  const picks = changing.flatMap((deed) => deed.picks);
  const on = place.elsewhere === undefined ? "" : ` on ${quoted(place.elsewhere)}`;
  const folders = new Set(
    changing.flatMap((deed) => deed.picks.flatMap((pick) => placesOf(pick, deed, look))),
  );
  const places = [...folders]
    .slice(0, PLACES_LISTED)
    .map((folder) => folderInWords(folder, place.home));
  if (changing.some((deed) => deed.picks.some((pick) => takesWholeDisk(deed, pick)))) {
    return { text: `Everything${on || " on this PC"}`, places, count: null };
  }
  if (!certain || picks.length === 0 || picks.some((p) => look?.picks.get(p)?.kind === "other")) {
    return { text: on === "" ? NO_IDEA : `Files${on}. ${NO_IDEA}`, places, count: null };
  }
  const makesNew = changing.some(
    (deed) =>
      deed.kind === "write" && deed.picks.some((pick) => look?.picks.get(pick)?.kind === "missing"),
  );
  const taken = on === "" && !makesNew ? takenBy(changing, look) : null;
  // Under its other name such a file is one more, wherever that is.
  const count = otherNames(changing, look).length > 0 ? null : (taken?.count ?? null);
  if (taken !== null && taken.folders.length > 0) {
    return { text: capital(wholeText(taken, folders.size, place.home)), places, count };
  }
  const [only] = picks;
  if (picks.length === 1 && only !== undefined) {
    const text = makesNew
      ? `a new ${quoted(posix.basename(placeOf(only, look)))} in ${places[0]}`
      : oneThing(only, look, place, changing[0]);
    return { text: `${capital(text)}${on}`, places, count };
  }
  const things =
    taken !== null && taken.files.length > 0
      ? counted(taken.files)
      : capital(unseenThings(changing, taken));
  const text =
    folders.size === 1
      ? `${things} in ${places[0]}${on}`
      : `${things} in ${folders.size} places${on}${allListed(folders.size)}`;
  return { text, places, count };
}

/** What several picks are called when they were not counted. */
const unseenThings = (deeds: readonly Deed[], taken: Taken | null): string =>
  taken === null && deeds.some(takesFolders) ? "files or folders" : "files";

function wholeText({ folders, files, count }: Taken, places: number, home: string): string {
  const [first] = folders;
  const whole =
    folders.length === 1 && first !== undefined
      ? wholeFolder(first.place, home)
      : `${
          folders.length > 3
            ? `${folders.length} folders`
            : `the folders ${inList(folders.map((folder) => folderInWords(folder.place, home)))}`
        } with everything in them`;
  const around = [...new Set(files.map((file) => posix.dirname(file)))];
  const [near] = around;
  const loose =
    files.length === 0
      ? ""
      : `, and ${counted(files)}${around.length === 1 && near !== undefined ? ` in ${folderInWords(near, home)}` : ""}`;
  const listed = folders.length > 3 || around.length > 1 ? allListed(places) : "";
  const total =
    count === null
      ? ""
      : `: ${count} ${count === 1 ? "file" : "files"}${loose === "" ? "" : " in all"}`;
  return `${whole}${loose}${listed}${total}`;
}

function oneThing(
  pick: Pick,
  look: DiskLook | undefined,
  place: CommandPlace,
  deed: Deed | undefined,
): string {
  const seen = look?.picks.get(pick);
  const path = placeOf(pick, look);
  const inWords = (folder: string): string => folderInWords(folder, place.home);
  if (pick.pattern) {
    if (seen?.kind !== "names") {
      return `${uncounted(pick.pattern, deed !== undefined && takesFolders(deed))} in ${inWords(path)}`;
    }
    return seen.names.length === 0
      ? `nothing right now: there are no files like ${quoted(patternText(pick.pattern))} in ${inWords(path)}`
      : `${counted(seen.names)} in ${inWords(path)}`;
  }
  if (path === place.home) {
    return deed !== undefined && takesFolders(deed)
      ? wholeFolder(path, place.home)
      : `your own folder${deed?.folders === true ? ", or files in it" : ""}`;
  }
  if (seen?.kind === "folder" && deed?.folders === true) {
    return `the folder ${inWords(path)}, or files in it`;
  }
  const missing = seen?.kind === "missing" ? ", which is not there now" : "";
  return `${quoted(posix.basename(path))} in ${inWords(posix.dirname(path))}${missing}`;
}

// ---------- files that go away ----------

interface Removal {
  kind: "bin" | "delete";
  deeds: readonly Deed[];
  look: DiskLook | undefined;
}

/** What a line that does nothing but remove files removes; null for any other line. */
function removalOf(reading: CommandReading | null, look: DiskLook | undefined): Removal | null {
  const kind = reading?.deeds[0]?.kind;
  if (!reading || (kind !== "bin" && kind !== "delete")) return null;
  if (reading.deeds.some((deed) => deed.kind !== kind)) return null;
  return { kind, deeds: reading.deeds, look };
}

/**
 * `gio trash *` beside a file named `--empty` empties the bin. "unknown" when the names a
 * leading wildcard stands for were not seen.
 */
function namesAsOptions(deed: Deed, look: DiskLook | undefined): "none" | "some" | "unknown" {
  let answer: "none" | "unknown" = "none";
  for (const pick of deed.picks) {
    if (!pick.namesMayBeOptions) continue;
    const seen = look?.picks.get(pick);
    if (seen?.kind !== "names") answer = "unknown";
    else if (seen.names.some((name) => name.startsWith("-"))) return "some";
  }
  return answer;
}

function removalTitle({ kind, deeds, look }: Removal, { home }: CommandPlace): string {
  const what = removedThings(deeds, look, home);
  return kind === "bin" ? `Move ${what} to the bin?` : `Delete ${what} for good?`;
}

function removedThings(deeds: readonly Deed[], look: DiskLook | undefined, home: string): string {
  if (deeds.some((deed) => deed.picks.some((pick) => takesWholeDisk(deed, pick)))) {
    return "everything on this PC";
  }
  const picks = deeds.flatMap((deed) => deed.picks);
  const [only] = picks.length === 1 ? picks : [];
  const orFolders = deeds.some(takesFolders);
  if (orFolders && only?.pattern === null && placeOf(only, look) === home) {
    return wholeFolder(home, home);
  }
  const taken = takenBy(deeds, look);
  const { folders = [], files = [] } = taken ?? {};
  const [folder] = folders;
  if (folder !== undefined) {
    const one = folders.length === 1;
    if (one && files.length === 0) {
      return folder.place === home
        ? wholeFolder(home, home)
        : `the folder ${quoted(posix.basename(folder.place))}`;
    }
    const whole = one ? "1 folder" : `${folders.length} folders`;
    const inside = `everything in ${one ? "it" : "them"}`;
    return files.length === 0
      ? `${whole} and ${inside}`
      : `${whole}, ${inside}, and ${counted(files)}`;
  }
  if (only?.pattern === null) {
    const isFolder = look?.picks.get(only)?.kind === "folder";
    return `${isFolder ? "the folder " : ""}${quoted(posix.basename(placeOf(only, look)))}`;
  }
  if (files.length > 0) return counted(files);
  if (only?.pattern) {
    return `${uncounted(only.pattern, orFolders)} in ${folderInWords(placeOf(only, look), home)}`;
  }
  const places = new Set(
    deeds.flatMap((deed) => deed.picks.flatMap((pick) => placesOf(pick, deed, look))),
  );
  const [first] = places;
  return `${unseenThings(deeds, taken)} in ${
    places.size === 1 && first !== undefined ? folderInWords(first, home) : `${places.size} places`
  }`;
}

// ---------- can it be undone ----------

function undoFact(words: (typeof UNDO)[keyof typeof UNDO]): UndoFact {
  return {
    answer: words.answer,
    text: words.text,
    tone: words.tone,
    detail: "detail" in words ? words.detail : null,
  };
}

function undoOf(
  reading: CommandReading | null,
  certain: boolean,
  onlyLooks: boolean,
  preview: ActionPreview,
  found: CommandFindings,
  elsewhere: boolean,
  removal: Removal | null,
): UndoFact {
  if (onlyLooks) return undoFact(UNDO.nothing);
  if (reading?.deeds.some((deed) => deed.kind === "delete")) {
    const picks = reading.deeds.flatMap((deed) => deed.picks);
    const taken = takenBy(reading.deeds, found.look);
    const one =
      (taken !== null && taken.files.length + taken.folders.length === 1) ||
      (picks.length === 1 && !picks[0]?.pattern);
    return undoFact(one ? UNDO.goneOne : UNDO.gone);
  }
  // A copy of the files that were understood says nothing about a part that was not. Of what is
  // deleted there may be one, too, but it is only kept for a time: he is not to count on it.
  const hasCopy = found.copyKept === true && certain && !elsewhere;
  if (preview.irreversible) return undoFact(hasCopy ? UNDO.copy : UNDO.final);
  // One known program for it and nothing else in the line.
  if (removal?.kind === "bin" && reading?.deeds.length === 1 && !elsewhere && !found.boxed) {
    return undoFact(UNDO.bin);
  }
  return undoFact(hasCopy ? UNDO.copy : UNDO.unknown);
}

// ---------- is anything sent ----------

function sentOf(
  command: string,
  reading: CommandReading | null,
  certain: boolean,
  onlyLooks: boolean,
  preview: ActionPreview,
  found: CommandFindings,
  place: CommandPlace,
): SentFact {
  if (place.elsewhere !== undefined) return toOtherPc(command);
  if (preview.impactCard?.egressClass === "external_network" && !namesNoOtherPc(command)) {
    const onWindows = (place.platform ?? process.platform) === "win32";
    // There, a file named like the program in the command's own folder may run in its place.
    if (onWindows && found.unseenProgram) return internet();
    const to = onWindows ? destinationsInCmd(command) : destinationsOf(command);
    return isOnlyAskedHere(command, to) ? toProgramHere(to, found) : internet(to);
  }
  if (reading === null || !certain || command.includes("://")) return sent(SENT.unknown);
  const { thinksHere } = found;
  const prints =
    onlyLooks || reading.deeds.some((deed) => deed.kind === "look" && !printsItsWords(deed));
  if (prints && thinksHere === false) return sent(SENT.brain);
  const carried = found.look ? carriedBy(reading.deeds, found.look) : { by: "unknown" as const };
  if (carried.by === "unknown") return sent(SENT.unknown);
  if (carried.by === "service") return along(SENT_ALONG.change(carried.service));
  if (thinksHere !== true && (prints || !reading.deeds.every(namesNothingNew))) {
    return sent(thinksHere === false ? SENT.brain : SENT.unknown);
  }
  if (carried.by === "maybe") return sent(SENT.changeNotByHer);
  return sent(thinksHere === true ? SENT.nothing : SENT.nothingNew);
}

/** What a server on this PC answers goes on to her brain, wherever that is. */
function toProgramHere(to: Destinations, { thinksHere, look }: CommandFindings): SentFact {
  if (thinksHere === false) return sent(SENT.brain);
  const straight = !asksThroughAnother(to.hosts, look?.host.env ?? process.env);
  return thinksHere === true && straight ? internet(to, SENT.thisPc) : sent(SENT.unknown);
}

const printsItsWords = ({ program, picks }: Deed): boolean =>
  program === "echo" && picks.length === 0;

/** Whether all it could print, in an error too, stands in the line: her brain wrote that. */
const namesNothingNew = (deed: Deed): boolean =>
  printsItsWords(deed) ||
  (deed.kind === "write" && [undefined, "mkdir", "touch"].includes(deed.program));

const along = (text: string): SentFact => ({ answer: "yes", text, tone: "plain", hosts: [] });

const sent = (words: (typeof SENT)[keyof typeof SENT]): SentFact => ({ ...words, hosts: [] });

/** What runs on another PC of the user's reaches the internet from there as it would from here. */
function toOtherPc(command: string): SentFact {
  const { impactCard } = buildActionPreview(TOOLS.runCommand, { command });
  // It may be a Windows one.
  return impactCard?.egressClass === "external_network"
    ? internet(destinationsInCmd(command), SENT.otherPcAndOn)
    : sent(SENT.otherPc);
}

/** Names an address only as one that it certainly goes to, and never as if there were no other. */
function internet(
  { hosts, only }: Destinations = { hosts: [], only: false },
  words: (typeof SENT)[keyof typeof SENT] = SENT.internet,
): SentFact {
  const named =
    hosts.length > 3 ? `${hosts.length} addresses, all written below` : hosts.join(", ");
  const names = named === "" ? "" : ` (${named}${only ? "" : " and maybe others"})`;
  return { ...words, text: `${words.text}${names}`, hosts };
}

// ---------- questions of her tools ----------

/** A question of hers in the conversation, as her tools' gate holds it. */
export interface ToolQuestion {
  toolName: string;
  input: unknown;
  title: string;
  detail: string;
  /** What changes in a file, when that was worked out. */
  diff?: string | null;
  sensitive: boolean;
  /** Why the rules ask. */
  ruleSays?: string;
  preview: ActionPreview;
  /** Her own reason, where the call has it elsewhere than a command does. */
  herWords?: string | null;
  /** What the app itself said, on top of what the facts say. */
  reasons?: readonly (string | null | undefined)[];
}

export interface ToolSurroundings {
  policy: PolicyContext;
  /** Throws or is false when no undo copy, or none of so many bytes, would be kept. */
  copiesKept?: (bytes: number) => Promise<boolean>;
  thinksHere?: boolean;
  boxed?: boolean;
  limits?: LookLimits;
  /** The disks of this machine when left out. */
  host?: DiskHost;
}

const SENDS_WHAT_IT_ASKS: ReadonlySet<string> = new Set([
  TOOLS.webSearch, TOOLS.readWebPage, TOOLS.research, TOOLS.weather,
]); // prettier-ignore
/** Tools that neither send anything nor hand anything to a program that could. */
const STAYS_HERE: ReadonlySet<string> = new Set([
  TOOLS.lockScreen, TOOLS.calculate, TOOLS.tidyStorage, TOOLS.arrangeWindows,
]); // prettier-ignore
/** The same, but what they find is read by her brain. */
const FINDS_FOR_HER: ReadonlySet<string> = new Set([
  TOOLS.readFile, TOOLS.findFiles, TOOLS.lookAtScreen,
]); // prettier-ignore

function field(input: unknown, key: string): string {
  const value =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>)[key] : null;
  return typeof value === "string" ? value : "";
}

export async function toolQuestionFacts(
  question: ToolQuestion,
  around: ToolSurroundings,
): Promise<QuestionFacts> {
  const { toolName, input } = question;
  const reasons = reasonLines(question.reasons ?? []);
  const remoteRun = toolName === TOOLS.remote && field(input, "action") === "run";
  if (toolName === TOOLS.runCommand || toolName === TOOLS.startMission || remoteRun) {
    const elsewhere = remoteRun ? field(input, "machine") || "your other PC" : undefined;
    const facts = await commandQuestionFacts(
      field(input, "command"),
      {
        title: question.title,
        herWords: field(input, toolName === TOOLS.startMission ? "title" : "why"),
        sensitive: question.sensitive,
        ...(question.ruleSays === undefined ? {} : { ruleSays: question.ruleSays }),
        pcOnly: true,
        pcOnlyReason: QUESTION_WORDS.chatAtPc,
      },
      {
        ...around,
        preview: question.preview,
        ...(elsewhere === undefined ? {} : { elsewhere }),
        // Only a command she runs herself is copied for; a job in the background is not.
        ...(toolName === TOOLS.runCommand ? {} : { copiesKept: undefined }),
      },
    );
    return { ...facts, reasons };
  }
  const { policy } = around;
  const home = policy.home ?? homedir();
  const host = around.host ?? NODE_DISK_HOST;
  const windows = host.platform === "win32";
  const named = toolName === TOOLS.writeFile || toolName === TOOLS.readFile ? question.detail : "";
  const { isAbsolute, dirname, basename } = windows ? win32 : posix;
  // A name alone is one in her own folder, as it is to the tool. `D:a.txt` is no such name.
  const alone = named !== "" && !isAbsolute(named) && !(windows && /^[A-Za-z]:/.test(named));
  const whole = alone && policy.workspace !== "" ? await resolveToolPath(named, policy) : named;
  const path = isAbsolute(whole) ? whole : null;
  const deed: Deed = {
    kind: toolName === TOOLS.writeFile ? "write" : "look",
    picks: path === null ? [] : [{ path, pattern: null, namesMayBeOptions: false }],
    folders: false,
  };
  const there = await lookAtPicks([deed], lookAround(around));
  const [seen] = there.picks.values();
  // The file that a link in the name leads to, which is the one that is meant.
  const file = seen?.at?.place ?? path;
  const parts = wholeRequest(question, seen?.kind === "missing");
  const text =
    toolName === TOOLS.writeFile ? parts.join("\n\n").trimEnd() : parts.join("\n");
  return {
    version: 1,
    title:
      toolName !== TOOLS.writeFile || file === null || seen === undefined
        ? inOneLine(question.title)
        : seen.kind === "missing"
          ? `Save ${quoted(basename(file))} as a new file?`
          : seen.kind === "file"
            ? `Replace ${quoted(basename(file))} with a new version?`
            : inOneLine(question.title),
    herWords: herWords(question.herWords),
    touches: {
      text:
        file !== null
          ? `${quoted(basename(file))} in ${folderInWords(dirname(file), home, windows)}`
          : oneLine(question.detail || question.preview.impactCard?.exactTarget || "") || NO_IDEA,
      places: file !== null ? [folderInWords(dirname(file), home, windows)] : [],
      count: null,
    },
    undo: await toolUndo(question, around, path),
    sent: toolSent(
      question,
      around.thinksHere,
      path === null ? { by: "unknown" } : carriedBy([deed], there),
    ),
    exact:
      text === ""
        ? { kind: "none", label: QUESTION_WORDS.exactChange, text: "" }
        : { kind: "change", label: QUESTION_WORDS.exactChange, text: writtenOut(text) },
    ...standing({
      title: question.title,
      sensitive: question.sensitive,
      ...(question.ruleSays === undefined ? {} : { ruleSays: question.ruleSays }),
      pcOnly: true,
      pcOnlyReason: QUESTION_WORDS.chatAtPc,
    }),
    warnings: [
      ...textWarnings(parts),
      ...linksOnTheWay(there, home, windows),
      ...otherNames([deed], there),
    ],
    reasons,
  };
}

/** Each fact is one line on every screen, whatever a name or an address has in it. */
const inOneLine = (text: string): string => writtenOut(text).replace(/\s+/g, " ").trim();

function oneLine(text: string): string {
  const line = inOneLine(text);
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/** Everything the call was given: the file and its change, or each value by its name. */
function wholeRequest(
  { toolName, input, detail, diff }: ToolQuestion,
  isNewFile: boolean,
): string[] {
  if (toolName === TOOLS.writeFile) {
    // A new file has nothing to be compared with. A comparison that was cut short, or not made, is
    // replaced by the whole new text.
    const whole =
      diff && !isNewFile && !/^(?:… \(\d+ more lines|\(too long)/m.test(diff) ? diff : field(input, "content");
    return [detail, whole];
  }
  const values = typeof input === "object" && input !== null ? Object.entries(input) : [];
  const rest = values
    .filter(
      ([, value]) => value !== null && value !== undefined && value !== "" && value !== detail,
    )
    .map(([name, value]) => `${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
    .map(scrubCredentialTokens);
  return [detail, ...rest].filter((line) => line !== "");
}

async function toolUndo(
  question: ToolQuestion,
  around: ToolSurroundings,
  path: string | null,
): Promise<UndoFact> {
  const { toolName, input, preview } = question;
  if (preview.irreversible) {
    return undoFact(preview.actionType === "delete" ? UNDO.goneOne : UNDO.final);
  }
  // A page's or a plugin's own word that it only reads is no proof.
  if (!toolName.includes(":") && !changesSomething(toolName, input)) return undoFact(UNDO.nothing);
  if (toolName === TOOLS.setReminder) return undoFact(UNDO.cancel);
  if (toolName === TOOLS.writeFile && path !== null) {
    const plan = await planUndoCopies([{ path, includeIfMissing: true }], around.policy, {
      beforeYes: true,
    });
    const bytes = plan.bytes + Buffer.byteLength(field(input, "content"));
    if (plan.whole && (await around.copiesKept?.(bytes).catch(() => false)) === true) {
      return undoFact(UNDO.copy);
    }
  }
  return undoFact(UNDO.unknown);
}

function toolSent(
  { toolName, input, preview }: ToolQuestion,
  thinksHere: boolean | undefined,
  carried: Carried,
): SentFact {
  // What she is asked to open is where it goes first; a page then goes where it likes.
  const host = toolName.includes(":")
    ? null
    : hostOf(field(input, "url") || field(input, "target"));
  const online = (): SentFact =>
    internet(host === null ? undefined : { hosts: [host], only: false });
  switch (preview.impactCard?.egressClass) {
    case "external_network":
      return online();
    case "external_recipients":
      return sent(toolName === TOOLS.phone ? SENT.phone : SENT.people);
    case "remote_fleet":
      return sent(SENT.otherPc);
    case "same_origin_browser":
      return sent(SENT.page);
    default:
  }
  if (SENDS_WHAT_IT_ASKS.has(toolName)) return online();
  if (toolName === TOOLS.phone) return sent(SENT.phone);
  if (STAYS_HERE.has(toolName)) return sent(SENT.nothing);
  if (FINDS_FOR_HER.has(toolName) && thinksHere === false) return sent(SENT.brain);
  if (toolName !== TOOLS.writeFile) {
    const stays = toolName === TOOLS.lookAtScreen || carried.by === "nobody";
    return sent(stays && thinksHere === true ? SENT.nothing : SENT.unknown);
  }
  switch (carried.by) {
    case "service":
      return along(SENT_ALONG.file(carried.service));
    case "maybe":
      return sent(SENT.fileNotByHer);
    case "nobody":
      return sent(thinksHere === true ? SENT.nothing : SENT.nothingNew);
    default:
      return sent(SENT.unknown);
  }
}

// ---------- looking before the question is put ----------

/** Whether her brain runs on this PC; undefined when the engine does not say. */
export function thinksHere(
  engine: {
    effectiveLocality?(taskId?: string): { leavesMachine: boolean };
    inferenceLocality?(): { leavesMachine: boolean };
  },
  taskId?: string,
): boolean | undefined {
  const where = engine.effectiveLocality?.(taskId) ?? engine.inferenceLocality?.();
  return where === undefined ? undefined : !where.leavesMachine;
}

function lookAround({
  policy,
  limits,
  host,
}: {
  policy: PolicyContext;
  limits?: LookLimits | undefined;
  host?: DiskHost | undefined;
}): LookAround {
  return {
    home: policy.home ?? homedir(),
    workspace: policy.workspace || null,
    mayLook: (path) =>
      !isNetworkPath(path, host?.platform) &&
      !isSensitivePath(path) &&
      !isPrivatePath(path, policy) &&
      policy.exclusionPolicy?.isExcluded({ path }) !== true,
    limits,
    host,
  };
}

export interface CommandSurroundings extends Omit<ToolSurroundings, "copiesKept"> {
  copiesKept?: ((bytes: number) => Promise<boolean>) | undefined;
  elsewhere?: string;
  preview?: ActionPreview;
  /** As in `CommandPlace`. */
  searchPath?: string;
}

/** The facts of a command, with a short look at the files it names when it runs on this PC. */
export async function commandQuestionFacts(
  command: string,
  about: QuestionAbout,
  around: CommandSurroundings,
): Promise<QuestionFacts> {
  const { policy, elsewhere, copiesKept, preview, boxed, thinksHere } = around;
  const place: CommandPlace = {
    startsIn: elsewhere === undefined ? policy.workspace || null : null,
    home: policy.home ?? homedir(),
  };
  const known: CommandFindings = {
    ...(preview === undefined ? {} : { preview }),
    ...(boxed === undefined ? {} : { boxed }),
    ...(thinksHere === undefined ? {} : { thinksHere }),
  };
  if (elsewhere !== undefined) {
    // Its own folders are not known here, so only its words count.
    return commandFacts(command, { ...place, home: "/~", elsewhere }, about, known);
  }
  const effect = await commandEffect(command, policy);
  const reading =
    process.platform === "win32" ? null : readCommand(command, place.startsIn, place.home);
  const deeds = reading?.deeds ?? [];
  const programs = writesBesidePrograms(deeds)
    ? { folders: programFolders(place.home, around.searchPath), names: programsByName(deeds) }
    : null;
  const look = reading
    ? await lookAtPicks(deeds, { ...lookAround(around), ...(programs ? { programs } : {}) })
    : undefined;
  let copyKept = false;
  if (reading && !effect.onlyLooks && effect.unseenProgram === null && copiesKept !== undefined) {
    const plan = await planCommandCopies(command, policy, effect.unseenProgram, {
      beforeYes: true,
    });
    copyKept = "whole" in plan && plan.whole && (await copiesKept(plan.bytes).catch(() => false));
  }
  return commandFacts(command, place, about, {
    ...known,
    ...(look && reading ? { look, reading } : {}),
    onlyLooks: effect.onlyLooks,
    unseenProgram: effect.unseenProgram !== null,
    copyKept,
  });
}

// ---------- questions nothing more is known of ----------

/** The facts of a question put by the app's own code, from what the question itself holds. */
export function requestFacts(request: {
  title: string;
  detail: string;
  note?: string | null;
  sensitive: boolean;
  /** Why the rules ask. */
  ruleSays?: string;
  toolName?: string;
  diff?: string | null;
  actionPreview?: ActionPreview;
  /** What the app said on top of `note`, which is in the text itself. */
  reasons?: readonly (string | null | undefined)[];
}): QuestionFacts {
  const { title, detail, note, sensitive, actionPreview: preview } = request;
  const parts = [detail, note ?? "", request.diff ?? ""].filter((part) => part !== "");
  const text = parts.join("\n\n");
  const egress = preview?.impactCard?.egressClass;
  return {
    version: 1,
    title: inOneLine(title),
    herWords: null,
    touches: { text: oneLine(detail) || NO_IDEA, places: [], count: null },
    undo: undoFact(preview?.irreversible ? UNDO.final : UNDO.unknown),
    sent:
      egress === "external_network"
        ? internet()
        : sent(egress === "external_recipients" ? SENT.people : SENT.unknown),
    exact:
      text === ""
        ? { kind: "none", label: QUESTION_WORDS.exactChange, text: "" }
        : { kind: "change", label: QUESTION_WORDS.exactChange, text: writtenOut(text) },
    ...standing({
      title,
      sensitive,
      ...(request.ruleSays === undefined ? {} : { ruleSays: request.ruleSays }),
      pcOnly: true,
      pcOnlyReason: QUESTION_WORDS.chatAtPc,
    }),
    warnings: textWarnings(parts),
    reasons: reasonLines(request.reasons ?? []),
  };
}

/**
 * The facts of a card whose text is not a shell command, or whose command was not looked
 * into: everything stays "I can't tell", except where it runs.
 */
export function cardFacts(card: {
  title: string;
  command: string;
  elsewhere?: string;
  sensitive?: boolean;
  /** Why the rules ask. */
  reason?: string;
  pcOnly?: boolean;
}): QuestionFacts {
  return {
    version: 1,
    title:
      card.elsewhere === undefined ? "Do this step?" : `Do this step on ${quoted(card.elsewhere)}?`,
    herWords: herWords(card.title),
    touches: { text: NO_IDEA, places: [], count: null },
    undo: undoFact(UNDO.unknown),
    sent: card.elsewhere === undefined ? sent(SENT.unknown) : toOtherPc(card.command),
    exact: { kind: "command", label: QUESTION_WORDS.exactCommand, text: writtenOut(card.command) },
    ...standing({
      title: card.title,
      ...(card.sensitive === undefined ? {} : { sensitive: card.sensitive }),
      ...(card.reason === undefined ? {} : { ruleSays: card.reason }),
      ...(card.pcOnly === undefined ? {} : { pcOnly: card.pcOnly }),
    }),
    warnings: [
      ...warningsFor(card.command, null),
      ...(COMMAND_GAP.test(card.command.trim()) ? [LARGE_GAP] : []),
    ],
  };
}
