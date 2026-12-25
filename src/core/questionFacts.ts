import { lstat, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { QUESTION_WORDS } from "../shared/plainWords.ts";
import {
  SENT,
  UNDO,
  type QuestionFacts,
  type SentFact,
  type UndoFact,
} from "../shared/questionFacts.ts";
import { scrubCredentialTokens } from "./credentialScrub.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import { changesSomething, commandEffect, type PolicyContext } from "./permissions.ts";
import { TOOLS_DEF as TOOLS } from "./permissions/toolsAndSets.ts";
import {
  buildActionPreview,
  canonical,
  isBroadPath,
  isPrivatePath,
  isSensitivePath,
  SENSITIVE_REASON,
  type ActionPreview,
} from "./riskRules.ts";
import { analyzeCommandSnapshotTargets } from "./shellSnapshotTargets.ts";
import { hasUnseen, withoutUnseen } from "./unseen.ts";
import {
  commandsIn,
  patternText,
  readCommand,
  type CommandReading,
  type Deed,
  type Pick,
} from "./questionFacts/commandReading.ts";
import { lookAtPicks, type DiskLook, type LookLimits } from "./questionFacts/diskLook.ts";

/**
 * The plain facts beside a question: what it touches, whether it can be undone, whether
 * anything is sent, and the whole text of what will run. Worked out from the request itself
 * by fixed rules; no model has a say in it, and what one wrote is only ever `herWords`.
 *
 * A person decides by these lines, so each says yes or no only when that is certain, and
 * "I can't tell" everywhere else. In particular `local_only` in an impact card is the default
 * for whatever was not recognised, and is no proof that nothing is sent.
 */

/** Where and how a command would run. */
export interface CommandPlace {
  /** The folder it starts in; null when that is not known. */
  startsIn: string | null;
  home: string;
  /** The name of the machine it runs on, when that is not this PC. */
  elsewhere?: string;
  platform?: NodeJS.Platform;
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
  /** An undo copy of everything it changes is kept first. */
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
  const preview = found.preview ?? buildActionPreview(TOOLS.runCommand, { command });
  const count = windows ? null : commandsIn(command);
  const onlyLooks =
    found.unseenProgram !== true &&
    (found.onlyLooks === true || (reading?.deeds.every((deed) => deed.kind === "look") ?? false));
  const where = place.elsewhere;
  const removal = where === undefined ? removalOf(reading, found.look) : null;
  const warnings = warningsFor(command, count);
  if (COMMAND_GAP.test(command.trim())) warnings.push(LARGE_GAP);
  if (odd.includes("some")) {
    warnings.push("A file here has a name that works as an option, so the command may do more.");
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
      : touchesOf(reading, found.look, place),
    undo: undoOf(reading, onlyLooks, preview, found, where !== undefined, removal),
    sent: sentOf(command, reading, onlyLooks, preview, found, where !== undefined, place),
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

function warningsFor(text: string, commands: number | null): string[] {
  const warnings: string[] = [];
  if (writtenOut(text) !== text) {
    warnings.push(
      "It holds characters that can't be seen. They are written as numbers, like <U+200B>.",
    );
  }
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
  const lines = reasons.map((text) =>
    writtenOut(text ?? "")
      .replace(/\s+/g, " ")
      .trim(),
  );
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

/** `Pictures > Phone > doubles`, from the user's own folder on; the plain path elsewhere. */
export function folderInWords(folder: string, home: string, windows = false): string {
  const { relative, sep, isAbsolute } = windows ? win32 : posix;
  if (folder === home) return "your own folder";
  const steps = relative(home, folder);
  const names = steps.split(sep);
  if (steps === "" || names[0] === ".." || isAbsolute(steps)) return writtenOut(folder);
  // A name with the arrow in it would read as two folders.
  if (
    names.some((name) => name.includes(">") || writtenOut(name) !== name || name.trim() !== name)
  ) {
    return quoted(folder);
  }
  return names.join(" > ");
}

// ---------- what it touches ----------

const PHOTOS = /\.(?:jpe?g|heic|heif|dng|raw|cr[23]|nef|arw)$/i;
const PICTURES = /\.(?:jpe?g|heic|heif|dng|raw|cr[23]|nef|arw|png|gif|webp|bmp|tiff?|svg|avif)$/i;
const VIDEOS = /\.(?:mp4|mkv|mov|avi|webm|m4v)$/i;

function counted(names: readonly string[], anyFolder: boolean): string {
  const one = names.length === 1;
  const all = (kind: RegExp): boolean => names.every((name) => kind.test(name));
  if (anyFolder) return one ? "1 folder" : `${names.length} files and folders`;
  if (all(PHOTOS)) return one ? "1 photo" : `${names.length} photos`;
  if (all(PICTURES)) return one ? "1 picture" : `${names.length} pictures`;
  if (all(VIDEOS)) return one ? "1 video" : `${names.length} videos`;
  return one ? "1 file" : `${names.length} files`;
}

/** "the .jpg files", for a wildcard whose matches were not counted. */
function uncounted(pattern: NonNullable<Pick["pattern"]>): string {
  const text = patternText(pattern);
  if (text === "*") return "the files";
  return /^\*\.[A-Za-z0-9]{1,8}$/.test(text)
    ? `the ${text.slice(1)} files`
    : `the files named like ${quoted(text)}`;
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const folderOf = (pick: Pick): string => (pick.pattern ? pick.path : posix.dirname(pick.path));

/** Every file by its full name, once; null when any place was not counted for certain. */
function allFiles(picks: readonly Pick[], look: DiskLook | undefined): Set<string> | null {
  const files = new Set<string>();
  for (const pick of picks) {
    const seen = look?.picks.get(pick);
    if (seen?.kind === "file") files.add(pick.path);
    else if (seen?.kind === "names") {
      for (const name of seen.names) files.add(posix.join(pick.path, name));
    } else if (seen?.kind !== "missing") return null;
  }
  return files;
}

const NO_IDEA = "I can't tell everything it touches. Read all of it below.";

function touchesOf(
  reading: CommandReading | null,
  look: DiskLook | undefined,
  place: CommandPlace,
): QuestionFacts["touches"] {
  const changing = reading?.deeds.filter((deed) => deed.kind !== "look") ?? [];
  const picks = changing.flatMap((deed) => deed.picks);
  const elsewhere = place.elsewhere === undefined ? "" : ` on ${quoted(place.elsewhere)}`;
  const inWords = (folder: string): string => folderInWords(folder, place.home);
  const places = [...new Set(picks.map(folderOf))].map(inWords).slice(0, 50);
  if (changing.length === 0 || changing.some((deed) => deed.kind === "unknown")) {
    return {
      text: elsewhere === "" ? NO_IDEA : `Files${elsewhere}. ${NO_IDEA}`,
      places,
      count: null,
    };
  }
  const makesNew = changing.some(
    (deed) =>
      deed.kind === "write" && deed.picks.some((pick) => look?.picks.get(pick)?.kind === "missing"),
  );
  const files = elsewhere === "" && !makesNew ? allFiles(picks, look) : null;
  const [only] = picks;
  if (picks.length === 1 && only !== undefined) {
    const text = makesNew
      ? `a new ${quoted(posix.basename(only.path))} in ${places[0]}`
      : oneThing(only, look, place, changing[0]?.folders === true);
    const seen = look?.picks.get(only);
    const inside = seen?.kind === "folder" ? seen.files : null;
    return { text: `${capital(text)}${elsewhere}`, places, count: files?.size ?? inside };
  }
  const total =
    files !== null && files.size > 0 ? counted([...files], anyFolderIn(picks, look)) : null;
  const text =
    places.length === 1
      ? `${total ?? "Files"} in ${places[0]}`
      : `${total ?? "Files"} in ${new Set(picks.map(folderOf)).size} places, all listed below`;
  return { text: `${text}${elsewhere}`, places, count: files?.size ?? null };
}

function anyFolderIn(picks: readonly Pick[], look: DiskLook | undefined): boolean {
  return picks.some((pick) => {
    const seen = look?.picks.get(pick);
    return seen?.kind === "names" && seen.anyFolder;
  });
}

function oneThing(
  pick: Pick,
  look: DiskLook | undefined,
  place: CommandPlace,
  withFolders: boolean,
): string {
  const seen = look?.picks.get(pick);
  const folder = folderInWords(folderOf(pick), place.home);
  if (pick.pattern) {
    if (seen?.kind !== "names") {
      return `${uncounted(pick.pattern)} in ${folder}`;
    }
    return seen.names.length === 0
      ? `nothing right now: there are no files like ${quoted(patternText(pick.pattern))} in ${folder}`
      : `${counted(seen.names, seen.anyFolder)} in ${folder}`;
  }
  if (seen?.kind === "folder" && withFolders) {
    const files =
      seen.files === null ? "" : `: ${seen.files} ${seen.files === 1 ? "file" : "files"}`;
    return `the folder ${folderInWords(pick.path, place.home)} and everything in it${files}`;
  }
  const missing = seen?.kind === "missing" ? ", which is not there now" : "";
  return `${quoted(posix.basename(pick.path))} in ${folder}${missing}`;
}

// ---------- files that go away ----------

interface Removal {
  kind: "bin" | "delete";
  picks: Pick[];
  look: DiskLook | undefined;
}

/** What a line that does nothing but remove files removes; null for any other line. */
function removalOf(reading: CommandReading | null, look: DiskLook | undefined): Removal | null {
  const kind = reading?.deeds[0]?.kind;
  if (!reading || (kind !== "bin" && kind !== "delete")) return null;
  if (reading.deeds.some((deed) => deed.kind !== kind)) return null;
  return { kind, picks: reading.deeds.flatMap((deed) => deed.picks), look };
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

function removalTitle(removal: Removal, place: CommandPlace): string {
  const { picks, look, kind } = removal;
  const files = allFiles(picks, look);
  const [only] = picks;
  let what: string;
  if (picks.length === 1 && only !== undefined && only.pattern === null) {
    const isFolder = look?.picks.get(only)?.kind === "folder";
    what = `${isFolder ? "the folder " : ""}${quoted(posix.basename(only.path))}`;
  } else if (files !== null && files.size > 0) {
    what = counted([...files], anyFolderIn(picks, look));
  } else if (picks.length === 1 && only?.pattern) {
    what = `${uncounted(only.pattern)} in ${folderInWords(only.path, place.home)}`;
  } else {
    const folders = new Set(picks.map(folderOf));
    const [first] = folders;
    what = `files in ${folders.size === 1 && first !== undefined ? folderInWords(first, place.home) : `${folders.size} places`}`;
  }
  return kind === "bin" ? `Move ${what} to the bin?` : `Delete ${what} for good?`;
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
  onlyLooks: boolean,
  preview: ActionPreview,
  found: CommandFindings,
  elsewhere: boolean,
  removal: Removal | null,
): UndoFact {
  if (onlyLooks) return undoFact(UNDO.nothing);
  if (reading?.deeds.some((deed) => deed.kind === "delete")) {
    const picks = reading.deeds.flatMap((deed) => deed.picks);
    const one =
      allFiles(picks, found.look)?.size === 1 || (picks.length === 1 && !picks[0]?.pattern);
    return undoFact(one ? UNDO.goneOne : UNDO.gone);
  }
  if (preview.irreversible) return undoFact(UNDO.final);
  // One known program for it and nothing else in the line.
  if (removal?.kind === "bin" && reading?.deeds.length === 1 && !elsewhere && !found.boxed) {
    return undoFact(UNDO.bin);
  }
  return undoFact(found.copyKept === true && !elsewhere ? UNDO.copy : UNDO.unknown);
}

// ---------- is anything sent ----------

const SYNCED_FOLDER =
  /(?:^|\/)(?:(?:dropbox|onedrive|google ?drive|gdrive|nextcloud|owncloud|icloud|pcloud|proton ?drive|syncthing)[^/]*|my drive|cloudstorage|mobile documents|mega(?:sync)?|sync|box(?: sync)?)(?:\/|$)/i;

/** True when nothing else on this PC is known to carry the place away. */
function notSynced(path: string): boolean {
  return !SYNCED_FOLDER.test(path.replace(/\\/g, "/"));
}

function sentOf(
  command: string,
  reading: CommandReading | null,
  onlyLooks: boolean,
  preview: ActionPreview,
  found: CommandFindings,
  elsewhere: boolean,
  place: CommandPlace,
): SentFact {
  const hosts = hostsIn(command);
  if (elsewhere) return { ...SENT.otherPc, hosts };
  if (preview.impactCard?.egressClass === "external_network") return internet(hosts);
  if (
    reading === null ||
    reading.deeds.some((deed) => deed.kind === "unknown") ||
    hosts.length > 0
  ) {
    return { ...SENT.unknown, hosts };
  }
  const prints = onlyLooks || reading.deeds.some((deed) => deed.kind === "look");
  if (prints && found.thinksHere === false) return { ...SENT.brain, hosts };
  const staysHere =
    found.look?.onOwnDisks === true &&
    found.thinksHere === true &&
    [place.home, ...reading.deeds.flatMap((deed) => deed.picks.map((pick) => pick.path))].every(
      notSynced,
    );
  return { ...(staysHere ? SENT.nothing : SENT.unknown), hosts };
}

function internet(hosts: string[]): SentFact {
  const [first, ...more] = hosts;
  const names =
    first === undefined ? "" : more.length === 0 ? ` (${first})` : ` (${hosts.join(", ")})`;
  return { ...SENT.internet, text: `${SENT.internet.text}${names}`, hosts };
}

/** The web addresses written out in a text, as far as a browser and `curl` read them alike. */
function hostsIn(text: string): string[] {
  const hosts = new Set<string>();
  for (const [, host = "", next = ""] of text.matchAll(
    /\bhttps?:\/\/([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)([^A-Za-z0-9.-]|$)/g,
  )) {
    if (next === "" || /[\s/?#:"');&|]/.test(next)) hosts.add(host.toLowerCase());
  }
  // `https://name:word@elsewhere/` goes elsewhere.
  if (/https?:\/\/[^\s/?#]*@/i.test(text)) return [];
  return [...hosts].slice(0, 5);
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
  /** Throws or is false when no undo copy would be kept. */
  copiesKept?: () => Promise<boolean>;
  thinksHere?: boolean;
  boxed?: boolean;
  limits?: LookLimits;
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
  const windows = process.platform === "win32";
  const named = toolName === TOOLS.writeFile || toolName === TOOLS.readFile ? question.detail : "";
  const { isAbsolute, dirname, basename } = windows ? win32 : posix;
  const path = isAbsolute(named) ? named : null;
  const there =
    path !== null && mayLookAt(policy)(path)
      ? await lookAtPicks(
          [
            {
              kind: "write",
              picks: [{ path, pattern: null, namesMayBeOptions: false }],
              folders: false,
            },
          ],
          () => true,
          around.limits,
        )
      : null;
  const [seen] = there?.picks.values() ?? [];
  const parts = wholeRequest(question);
  const text =
    toolName === TOOLS.writeFile
      ? writtenOut(parts.join("\n\n")).trimEnd()
      : writtenOut(parts.join("\n"));
  return {
    version: 1,
    title:
      toolName !== TOOLS.writeFile || path === null || seen === undefined
        ? question.title
        : seen.kind === "missing"
          ? `Save ${quoted(basename(path))} as a new file?`
          : seen.kind === "file"
            ? `Replace ${quoted(basename(path))} with a new version?`
            : question.title,
    herWords: herWords(question.herWords),
    touches: {
      text:
        path !== null
          ? `${quoted(basename(path))} in ${folderInWords(dirname(path), home, windows)}`
          : oneLine(question.detail || question.preview.impactCard?.exactTarget || "") || NO_IDEA,
      places: path !== null ? [folderInWords(dirname(path), home, windows)] : [],
      count: null,
    },
    undo: await toolUndo(question, around, path),
    sent: toolSent(question, around, path, there),
    exact:
      text === ""
        ? { kind: "none", label: QUESTION_WORDS.exactChange, text: "" }
        : { kind: "change", label: QUESTION_WORDS.exactChange, text },
    ...standing({
      title: question.title,
      sensitive: question.sensitive,
      ...(question.ruleSays === undefined ? {} : { ruleSays: question.ruleSays }),
      pcOnly: true,
      pcOnlyReason: QUESTION_WORDS.chatAtPc,
    }),
    warnings: textWarnings(parts),
    reasons,
  };
}

function oneLine(text: string): string {
  const line = writtenOut(text).replace(/\s+/g, " ").trim();
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/** Everything the call was given: the file and its change, or each value by its name. */
function wholeRequest({ toolName, input, detail, diff }: ToolQuestion): string[] {
  if (toolName === TOOLS.writeFile) {
    // A comparison that was cut short, or not made, is replaced by the whole new text.
    const whole =
      diff && !/^(?:… \(\d+ more lines|\(too long)/m.test(diff) ? diff : field(input, "content");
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
    if (await everyCopyKept([path], around)) return undoFact(UNDO.copy);
  }
  return undoFact(UNDO.unknown);
}

function toolSent(
  { toolName, input, preview }: ToolQuestion,
  { thinksHere, policy }: ToolSurroundings,
  path: string | null,
  there: DiskLook | null,
): SentFact {
  const hosts = hostsIn(JSON.stringify(input ?? ""));
  switch (preview.impactCard?.egressClass) {
    case "external_network":
      return internet(hosts);
    case "external_recipients":
      return { ...(toolName === TOOLS.phone ? SENT.phone : SENT.people), hosts };
    case "remote_fleet":
      return { ...SENT.otherPc, hosts };
    case "same_origin_browser":
      return { ...SENT.page, hosts };
    default:
  }
  if (SENDS_WHAT_IT_ASKS.has(toolName)) return internet(hosts);
  if (toolName === TOOLS.phone) return { ...SENT.phone, hosts };
  if (STAYS_HERE.has(toolName)) return { ...SENT.nothing, hosts: [] };
  if (FINDS_FOR_HER.has(toolName) && thinksHere === false) return { ...SENT.brain, hosts };
  const home = policy.home ?? homedir();
  const ownPlace =
    toolName === TOOLS.lookAtScreen ||
    (path !== null && there?.onOwnDisks === true && notSynced(path) && notSynced(home));
  const known = FINDS_FOR_HER.has(toolName) || toolName === TOOLS.writeFile;
  return { ...(known && ownPlace && thinksHere === true ? SENT.nothing : SENT.unknown), hosts };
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

function mayLookAt(policy: PolicyContext): (path: string) => boolean {
  return (path) =>
    !isNetworkPath(path) &&
    !isSensitivePath(path) &&
    !isPrivatePath(path, policy) &&
    policy.exclusionPolicy?.isExcluded({ path }) !== true;
}

export interface CommandSurroundings extends Omit<ToolSurroundings, "copiesKept"> {
  copiesKept?: (() => Promise<boolean>) | undefined;
  elsewhere?: string;
  preview?: ActionPreview;
}

/** The facts of a command, with a short look at the files it names when it runs on this PC. */
export async function commandQuestionFacts(
  command: string,
  about: QuestionAbout,
  around: CommandSurroundings,
): Promise<QuestionFacts> {
  const { policy, elsewhere, limits, copiesKept, preview, boxed, thinksHere } = around;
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
  const look = reading ? await lookAtPicks(reading.deeds, mayLookAt(policy), limits) : undefined;
  let copyKept = false;
  if (!effect.onlyLooks && effect.unseenProgram === null && copiesKept !== undefined) {
    const plan = analyzeCommandSnapshotTargets(command);
    const { isAbsolute, join, resolve } = process.platform === "win32" ? win32 : posix;
    const paths = plan.candidates.map(({ path }) =>
      /^~(?:[\\/]|$)/.test(path)
        ? join(place.home, path.slice(1))
        : isAbsolute(path)
          ? path
          : resolve(policy.workspace, path),
    );
    copyKept = plan.determinable && (await everyCopyKept(paths, { ...around, copiesKept }));
  }
  return commandFacts(command, place, about, {
    ...known,
    ...(look && reading ? { look, reading } : {}),
    onlyLooks: effect.onlyLooks,
    unseenProgram: effect.unseenProgram !== null,
    copyKept,
  });
}

/** A single copy holds at most this much (`snapshotUndo`); below it nothing is left out. */
const COPY_FITS_BYTES = 32 * 1024 * 1024;

/**
 * Whether an undo copy will hold all of `paths`: by the same rules that pick what is copied,
 * and then well inside its limits. A folder is not counted out here, so it is not certain.
 */
async function everyCopyKept(paths: readonly string[], around: ToolSurroundings): Promise<boolean> {
  const { policy, copiesKept } = around;
  if (copiesKept === undefined || paths.length === 0 || paths.length > 100) return false;
  const home = policy.home ?? homedir();
  let bytes = 0;
  for (const path of paths) {
    const link = await lstat(path).catch(() => null);
    if (link?.isSymbolicLink()) return false;
    const real = await canonical(path);
    if (isBroadPath(real, home) || isSensitivePath(real) || isPrivatePath(real, policy))
      return false;
    const info = link ? await stat(real).catch(() => null) : null;
    if (link && !info?.isFile()) return false;
    bytes += info?.size ?? 0;
  }
  return bytes <= COPY_FITS_BYTES && (await copiesKept().catch(() => false));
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
  const text = writtenOut(parts.join("\n\n"));
  const egress = preview?.impactCard?.egressClass;
  const hosts = hostsIn(text);
  return {
    version: 1,
    title,
    herWords: null,
    touches: { text: oneLine(detail) || NO_IDEA, places: [], count: null },
    undo: undoFact(preview?.irreversible ? UNDO.final : UNDO.unknown),
    sent:
      egress === "external_network"
        ? internet(hosts)
        : egress === "external_recipients"
          ? { ...SENT.people, hosts }
          : { ...SENT.unknown, hosts },
    exact:
      text === ""
        ? { kind: "none", label: QUESTION_WORDS.exactChange, text: "" }
        : { kind: "change", label: QUESTION_WORDS.exactChange, text },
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
  const hosts = hostsIn(card.command);
  return {
    version: 1,
    title:
      card.elsewhere === undefined ? "Do this step?" : `Do this step on ${quoted(card.elsewhere)}?`,
    herWords: herWords(card.title),
    touches: { text: NO_IDEA, places: [], count: null },
    undo: undoFact(UNDO.unknown),
    sent: card.elsewhere === undefined ? { ...SENT.unknown, hosts } : { ...SENT.otherPc, hosts },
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
