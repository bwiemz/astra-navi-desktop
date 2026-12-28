import { constants as fsConstants, type Stats } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { PRIVATE_PLACE } from "../../shared/undoWords.ts";
import { isNetworkPath, networkPathDoNotLook } from "../pathIdentity.ts";
import type { PolicyContext } from "../permissions.ts";
import { canonical, isPrivatePath, isSensitivePath } from "../riskRules.ts";
import { analyzeCommandSnapshotTargets, type SnapshotTarget } from "../shellSnapshotTargets.ts";
import {
  assertSafeTarget,
  collectDirectoryInventory,
  DEFAULT_IGNORE_DIRS,
  DEFAULT_MAX_FILES,
  isBelow,
  SnapshotTargetRefusedError,
  standsAt,
} from "./helpers.ts";
import type { LeftOut, TargetRefusal } from "./types.ts";

/**
 * Which places an undo copy is made of before a change, and whether an undo by those copies
 * certainly puts back all of it. What a question promises and what is then really copied both
 * come from here: neither ever reads the command or the places in a way of its own.
 */
export interface CopyPlan {
  /** What is copied: absolute, letter for letter as the names are on the disk. */
  paths: string[];
  /** What the change touches besides. An undo says that it is not put back. */
  leftOut: LeftOut[];
  /** What it may copy from (`CapturePreChangeRequest.sources`). */
  sources: string[];
  /** So many bytes the copies take, before the change and before its undo. */
  bytes: number;
  /** Only then may a question promise an undo. */
  whole: boolean;
}

/**
 * What a question promises stays well inside what copies hold and a disk has room for: the bytes
 * that are copied before the change, and those it makes, which an undo copies before it takes
 * them away.
 */
const WHOLE_FITS = { places: 100, copied: 32 * 1024 * 1024, made: 256 * 1024 * 1024 };

const NO_COPY = {
  link: "It is a link, or lies behind one that is not followed; no copy was kept.",
  special: "It is neither a file nor a folder; no copy was kept.",
  unclear: "Where it is could not be made out; no copy was kept.",
  ledElsewhere: "The command may have put a link there first and written through it.",
  movedHere: "It was moved here from a place no copy was kept of, and may be the only one left.",
  private: "It is private, and private places are never copied.",
  broad: "It is a whole system or home folder; no copy was kept.",
} as const;

const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null)?.code;

/**
 * Where the system finds the folder a name is written in, behind every link, as `/` parts it;
 * null when that can't be said. Off Windows a `\` is a sign like any other in a name.
 */
async function realFolder(folder: string): Promise<string | null> {
  const asItIs = (path: string): Promise<string | null> => realpath(path).catch(() => null);
  if (sep === "/" && folder.includes("\\")) return asItIs(folder);
  // A folder that is made on the way is named by its steps, and `..` leads out of it again.
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(folder)) return asItIs(folder);
  return canonical(folder);
}

/** `text` in full, as it is named from `workspace`. */
function wholeName(text: string, workspace: string, home: string): string {
  const written = /^~(?:[\\/]|$)/.test(text)
    ? home + text.slice(1)
    : isAbsolute(text)
      ? text
      : sep === "/"
        ? `${workspace}/${text}`
        : resolve(workspace, text);
  return written.replace(sep === "/" ? /(?<=[^/])\/+$/ : /(?<=[^\\/:])[\\/]+$/, "");
}

/** The place `trimmed` names: the name itself, not what a link there leads to. */
async function placeOf(trimmed: string): Promise<string | null> {
  const name = basename(trimmed);
  if (name === "" || name === "." || name === "..") return realFolder(trimmed);
  const folder = await realFolder(dirname(trimmed));
  return folder === null ? null : join(folder, name);
}

/** Whether a file made anew can be given the owner that `info` has. */
function canGiveBack(info: Stats): boolean {
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) return true;
  return (
    info.uid === uid &&
    (info.gid === process.getgid?.() || process.getgroups?.().includes(info.gid) === true)
  );
}

const mayRead = (path: string): Promise<boolean> =>
  access(path, fsConstants.R_OK).then(
    () => true,
    () => false,
  );

/** Whether names can be put into and taken out of the folder of `path`, or the next one above. */
async function folderOpen(path: string): Promise<boolean> {
  for (let at = dirname(path); ; at = dirname(at)) {
    try {
      await access(at, fsConstants.W_OK | fsConstants.X_OK);
      return true;
    } catch (error) {
      if (errorCode(error) !== "ENOENT" || dirname(at) === at) return false;
    }
  }
}

/**
 * How large the file at a place is, or the one a link there leads to: 0 where there is none, and
 * undefined where that can't be said. Nothing is read of it.
 */
async function bytesAt(path: string): Promise<number | undefined> {
  if (isNetworkPath(path)) return undefined;
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : undefined;
  } catch (error) {
    return errorCode(error) === "ENOENT" ? 0 : undefined;
  }
}

/** `links`: a folder with links in it. */
type Stands = "file" | "folder" | "links" | "link" | "unsure";

/**
 * The plan for a command she runs in `policy.workspace`, or why there can be none.
 * `unseenProgram`: a program it may run that it does not name (`commandEffect`).
 */
export async function planCommandCopies(
  command: string,
  policy: PolicyContext,
  unseenProgram: string | null,
  when: { beforeYes?: boolean } = {},
): Promise<CopyPlan | { unknown: string }> {
  if (unseenProgram !== null) {
    return { unknown: `it may run ${unseenProgram}, which can change any file` };
  }
  const { determinable, candidates, reason, ...more } = analyzeCommandSnapshotTargets(command);
  return determinable
    ? planUndoCopies(candidates, policy, { ...more, ...when })
    : { unknown: reason ?? "unknown targets" };
}

/**
 * `atOnce`: parts of the change run at the same time, so the order of `targets` is not certain.
 * `reads`: the files it may read, which tell how much it writes, about.
 * `beforeYes`: for a question; nothing on another machine is looked at (`networkPathDoNotLook`).
 */
export async function planUndoCopies(
  targets: readonly SnapshotTarget[],
  policy: PolicyContext,
  {
    atOnce = false,
    reads = [],
    beforeYes = false,
  }: { atOnce?: boolean; reads?: readonly string[]; beforeYes?: boolean } = {},
): Promise<CopyPlan> {
  const home = policy.home ?? homedir();
  const { workspace } = policy;
  const paths = new Set<string>();
  const leftOut = new Map<string, LeftOut>();
  let whole = targets.length > 0;
  let copied = 0;
  let made = 0;

  const mayNotLook = (text: string): boolean =>
    beforeYes && networkPathDoNotLook(wholeName(text, workspace, home));
  const leaveOut = async (path: string, reason: keyof typeof NO_COPY): Promise<void> => {
    const name = reason === "private" ? PRIVATE_PLACE : path;
    // Written through a link, some other place was changed: this one says nothing of it.
    const looks = isAbsolute(path) && !mayNotLook(path);
    const tells = looks && reason !== "private" && reason !== "ledElsewhere";
    const was = tells ? await standsAt(path) : undefined;
    const size = looks ? await bytesAt(path) : undefined;
    // Where the link is only made by the command, it is not known yet where it leads.
    const bytes = size === 0 && reason === "ledElsewhere" ? undefined : size;
    leftOut.set(name, {
      path: name,
      reason: NO_COPY[reason],
      ...(was ? { was } : {}),
      ...(bytes !== undefined ? { bytes } : {}),
    });
  };
  const find = async (text: string): Promise<string | null> =>
    mayNotLook(text) ? null : placeOf(wholeName(text, workspace, home));
  const sizeRead = async (text: string): Promise<number> => {
    if (isNetworkPath(text) || mayNotLook(text)) return Infinity;
    const at = (await find(text)) ?? "";
    if (at !== "") mayCopy.add(at);
    const info = await stat(at).catch(() => null);
    if (info === null || info.isDirectory() || at === "/dev/null") return 0;
    return info.isFile() ? info.size : Infinity;
  };
  /** What an earlier part left at a place, and at or in which places a link may stand by then. */
  const nowAt = new Map<string, Stands>();
  const mayLead = new Set<string>();
  const uncopied = new Set<string>();
  const mayCopy = new Set<string>();
  /** Where something may have gone through a link, and whether the line changes the place again. */
  const wentThrough = new Map<string, boolean>();

  /** Whether a folder stood there before that no earlier part did anything to, nor to one above. */
  const isFolderStill = async (at: string, linkIsNoFolder = false): Promise<boolean> => {
    if (nowAt.has(at) || mayLead.has(at)) return false;
    for (const changed of nowAt.keys()) if (isBelow(changed, at)) return false;
    const look = linkIsNoFolder ? lstat : stat;
    return (await look(at).catch(() => null))?.isDirectory() === true;
  };

  /** What is copied or moved when its turn comes, `through` a link; a folder is looked through. */
  const sourceAt = async (text: string, at: string | null, through: boolean): Promise<Stands> => {
    if (at === null) return "unsure";
    const left = nowAt.get(at);
    if (left !== undefined) return left === "folder" ? "unsure" : left;
    for (const changed of nowAt.keys()) {
      if (isBelow(changed, at) || isBelow(at, changed)) return "unsure";
    }
    if (isSensitivePath(at) || isPrivatePath(at, policy)) return "unsure";
    const info = await lstat(at).catch(() => null);
    if (info === null) return "unsure";
    if (info.isSymbolicLink()) {
      if (!through && !/[\\/]$/.test(text)) return "link";
      return (await stat(at).catch(() => null))?.isFile() ? "file" : "unsure";
    }
    if (info.isFile()) return "file";
    if (!info.isDirectory()) return "unsure";
    const inside = await collectDirectoryInventory(at, join(at, "\0"), FOLDER_LIMITS, {
      maxInventory: DEFAULT_MAX_FILES,
    });
    if (inside.truncated || inside.captureErrors.length > 0 || inside.omittedEntries.length > 0) {
      return "unsure";
    }
    made += inside.files.reduce((sum, file) => sum + file.sizeBytes, 0);
    return inside.links.length > 0 ? "links" : "folder";
  };

  for (const target of atOnce ? [...targets, ...targets] : targets) {
    const { path: text, way, from = [] } = target;
    if (target.reads) continue;
    let at = await find(text);
    if (target.inFolder !== undefined && at !== null && (await isFolderStill(at, target.linkIsNoFolder))) {
      at = await find(target.inFolder);
    }
    if (at === null) {
      await leaveOut(text, "unclear");
      continue;
    }
    for (const place of wentThrough.keys()) {
      if (place === at || isBelow(at, place)) wentThrough.set(place, true);
    }
    // What is put at a link may go through it: into the folder it leads to, or over the file.
    const goesThrough = way !== "itself" || from.length > 0;
    if ([...mayLead].some((link) => (link === at ? goesThrough : isBelow(link, at)))) {
      await leaveOut(at, "ledElsewhere");
      if (!wentThrough.has(at)) wentThrough.set(at, atOnce);
    }
    let puts: Stands = "file";
    let movedUncopied = false;
    for (const source of from) {
      const place = await find(source);
      if (place !== null) mayCopy.add(place);
      const stands = await sourceAt(source, place, way === undefined);
      if (stands !== "file") puts = stands;
      movedUncopied ||= way === "move" && (place === null || uncopied.has(place));
    }
    if (way === "link" || (way !== undefined && puts !== "file" && puts !== "folder")) {
      mayLead.add(at);
    }
    let info: Stats | null = null;
    try {
      info = await lstat(at);
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        uncopied.add(at);
        await leaveOut(at, "unclear");
        continue;
      }
    }
    if (info === null ? !target.includeIfMissing : target.onlyNew === true) continue;
    const stood = info?.isFile() ? "file" : nowAt.get(at);
    nowAt.set(
      at,
      (nowAt.get(at) ?? "file") !== "file" || way === "link"
        ? "unsure"
        : target.onlyNew
          ? "folder"
          : puts,
    );
    const left: keyof typeof NO_COPY | null = movedUncopied
      ? "movedHere"
      : info?.isSymbolicLink()
        ? "link"
        : info !== null && !info.isFile() && !info.isDirectory()
          ? "special"
          : null;
    if (left !== null) {
      uncopied.add(at);
      await leaveOut(at, left);
      continue;
    }
    try {
      // The very check the capture makes, so that it never refuses what is planned here.
      await assertSafeTarget(
        at,
        {
          snapshotRoot: workspace,
          home,
          privateDirs: policy.privateDirs ?? [],
          platform: process.platform,
        },
        workspace,
      );
    } catch (error) {
      const refusal: TargetRefusal | "unclear" =
        error instanceof SnapshotTargetRefusedError ? error.refusal : "unclear";
      uncopied.add(at);
      await leaveOut(at, refusal);
      continue;
    }
    if (!paths.has(at)) copied += info?.isFile() ? info.size : 0;
    paths.add(at);
    whole &&=
      (target.locks === undefined || (target.locks === "folder" && stood === "file")) &&
      puts !== "unsure" &&
      // A copy of a folder has limits, and one name of a file says nothing of its others.
      (info === null ||
        (info.isFile() && info.nlink === 1 && canGiveBack(info) && (await mayRead(at)))) &&
      (await folderOpen(at));
  }
  for (const [place, changedAgain] of wentThrough) {
    const left = leftOut.get(place);
    if (left?.reason === NO_COPY.ledElsewhere && !changedAgain) left.unlessPlain = true;
  }
  whole &&=
    leftOut.size === 0 &&
    paths.size > 0 &&
    paths.size <= WHOLE_FITS.places &&
    copied <= WHOLE_FITS.copied;
  for (const text of reads) made += await sizeRead(text);
  // Of a link it is the file it leads to that is copied.
  for (const at of [...mayCopy]) {
    if (!isNetworkPath(at)) mayCopy.add(await realpath(at).catch(() => at));
  }
  return {
    paths: [...paths],
    leftOut: [...leftOut.values()],
    // What is private is not read, not even to know a copy of it again.
    sources: [...mayCopy].filter(
      (at) => !isNetworkPath(at) && !isSensitivePath(at) && !isPrivatePath(at, policy),
    ),
    bytes: copied + made,
    whole: whole && made <= WHOLE_FITS.made,
  };
}

const FOLDER_LIMITS = {
  maxFilesPerDir: DEFAULT_MAX_FILES,
  maxTotalBytesPerDir: WHOLE_FITS.made,
  ignoreDirNames: new Set(DEFAULT_IGNORE_DIRS),
};
