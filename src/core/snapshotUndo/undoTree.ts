import { join, sep } from "node:path";
import { isInside } from "../riskRules.ts";
import {
  collectDirectoryInventory,
  type FileMarks,
  hasAncestorSymlink,
  linkTextAt,
  MAX_INVENTORY_ENTRIES,
} from "./helpers.ts";
import { fileOf, idOf, lookAt, type Kind, type Look } from "./look.ts";
import { breather, type Breathe } from "./turns.ts";
import type {
  InventoryDefaults,
  MarksAfter,
  OmittedEntry,
  SnapshotRecord,
  SnapshotTargetEntry,
} from "./types.ts";

/** The copy of a file as it was, in the record. */
export interface KeptCopy {
  backupRelPath: string;
  backupPieces?: number;
  sha256: string;
}

/** What stood at a place before the change, as far as the record says. */
export interface Before {
  kind: Kind;
  marks: FileMarks;
  copy?: KeptCopy;
  /** Why there is none, of a file. */
  noCopy?: string;
  sizeBytes?: number;
  id?: string;
  /** Of a file with several names, in an older record without `id` too. */
  inode?: number;
  text?: string;
  omitted?: OmittedEntry;
  /** As `SnapshotTargetEntry.changedFrom`, of what was left out. */
  changedFrom?: number;
}

/** What the change left there. */
export interface After {
  kind: Kind;
  marks: MarksAfter;
  /** A file's `fingerprint`; null when it could not be read. */
  print?: string | null;
  text?: string;
}

/** What stands there now. */
export interface Now {
  look: Look;
  text?: string;
}

/** One place with all that is known of it: null is "nothing there", undefined "not known". */
export interface Place {
  path: string;
  before: Before | null | undefined;
  after: After | null | undefined;
  now: Now | null;
  /** What is in it now, once it was read. */
  sha256?: string;
  /** The new folder, or what stands in place of an old thing, that it goes with. */
  unit?: string;
  /** Set aside by an undo that was cut off, and from where. */
  asideOf?: string;
}

export interface UndoTree {
  places: Map<string, Place>;
  /** Places that can't be looked at or worked at, and why. */
  closed: Map<string, string>;
  /** Folders of which not everything that was in them before is known. */
  unknownIn: Map<string, string>;
  /** An older record: a file with no copy, of which it is not known whether it was changed. */
  untold: boolean;
}

const UNKNOWN_BEFORE =
  "Directory capture was truncated without full inventory; skipped deleting added files to protect pre-existing files.";

const isTarget = (target: SnapshotTargetEntry, kind: SnapshotTargetEntry["kindAfter"]): boolean =>
  target.postRecorded === true && target.kindAfter === kind;

/** Whether not all that was in the folder before is known. */
const isCutShort = (target: SnapshotTargetEntry): boolean =>
  target.kind === "directory" &&
  (target.dirInventoryTruncated === true ||
    (target.dirTruncated === true && !target.dirPreExistingPaths));

/**
 * Whether what the record does not name in this target was not there before. An older one does
 * not say which links and empty folders were.
 */
const tellsOfNew = (target: SnapshotTargetEntry, kind: Kind): boolean =>
  target.kind !== "directory" ||
  (!isCutShort(target) && (kind === "file" || target.dirLinks !== undefined));

/** Everything the record names and everything that stands there now, each place once. */
export async function undoTree(
  record: SnapshotRecord,
  snapshotRootCanonical: string,
  defaults: InventoryDefaults,
  breathe: Breathe,
): Promise<UndoTree> {
  const places = new Map<string, Place>();
  const closed = new Map<string, string>();
  const unknownIn = new Map<string, string>();
  let untold = false;

  const at = (path: string): Place => {
    let place = places.get(path);
    if (!place)
      places.set(path, (place = { path, before: undefined, after: undefined, now: null }));
    return place;
  };
  // Named by several targets, a place keeps the first that knows of it, and any copy there is.
  const stood = (path: string, before: Before | null): void => {
    const place = at(path);
    if (place.before === undefined || (before?.copy && !place.before?.copy)) place.before = before;
  };
  const left = (path: string, after: After | null): void => {
    const place = at(path);
    if (place.after === undefined || (after?.print && !place.after?.print)) place.after = after;
  };

  for (const target of record.targets) await noteBefore(target, stood, breathe);
  for (const target of record.targets) {
    const note: Note<After> = (path, after) => {
      left(path, after);
      const place = at(path);
      if (after && place.before === undefined && tellsOfNew(target, after.kind))
        place.before = null;
    };
    const notTold = (rel: string): void => {
      if (at(join(target.path, rel)).before?.kind === "file") untold = true;
    };
    await noteAfter(target, note, notTold, breathe);
  }

  // The shortest first: what is in a folder that is looked through is not looked at again.
  const seen = new Set<string>();
  const targets = [...record.targets].sort((a, b) => a.path.length - b.path.length);
  for (const target of targets) {
    const place = at(target.path);
    if (seen.has(target.path)) continue;
    // Her own link in place of a folder: what is behind it is another folder's.
    if (await hasAncestorSymlink(target.path, record.workspace)) {
      if (!(await behindHerLink(target.path, places))) {
        closed.set(target.path, "Target path traverses a symbolic link; it was left as it is.");
      }
      continue;
    }
    try {
      place.now = await nowAt(target.path);
    } catch (error) {
      closed.set(target.path, error instanceof Error ? error.message : String(error));
      continue;
    }
    if (place.now?.look.kind !== "folder") continue;
    const inventory = await collectDirectoryInventory(
      target.path,
      snapshotRootCanonical,
      defaults,
      {
        copyLimit: 0,
        byteLimit: 0,
        maxInventory: MAX_INVENTORY_ENTRIES,
      },
    );
    for (const { path, reason } of inventory.captureErrors) closed.set(path, reason);
    const cutShort = isCutShort(target);
    if (cutShort) unknownIn.set(target.path, UNKNOWN_BEFORE);
    const afterKnown =
      isTarget(target, "missing") ||
      isTarget(target, "file") ||
      isTarget(target, "symlink") ||
      (isTarget(target, "directory") && target.dirInventoryTruncated !== true);
    const found = (relPath: string, kind: Kind, now: Now | null): void => {
      const child = at(join(target.path, relPath));
      seen.add(child.path);
      if (now) child.now = now;
      if (child.before === undefined && tellsOfNew(target, kind)) child.before = null;
      if (child.after === undefined && afterKnown) child.after = null;
    };
    for (const [index, rel] of inventory.allRelPaths.entries()) {
      const look = inventory.allLooks[index];
      found(rel, "file", look ? { look } : null);
      await breathe();
    }
    for (const [index, rel] of inventory.allDirRelPaths.entries()) {
      const look = inventory.allDirLooks[index];
      found(rel, "folder", look ? { look } : null);
      await breathe();
    }
    for (const { relPath, text } of inventory.links) {
      const look = lookAt(join(target.path, relPath));
      found(relPath, "link", look && { look, text });
    }
    const base = target.path.length + 1;
    for (const entry of inventory.omittedEntries) {
      const look = entry.bytes === undefined ? lookAt(entry.path) : null;
      found(entry.path.slice(base), "other", look && { look: { ...look, kind: "other" } });
      if (!cutShort) at(entry.path).before ??= null;
    }
  }
  await units(record, places, breathe);
  // The folders on the way that were made for the new things: each goes once it is empty.
  for (const [index, folder] of (record.newFolders ?? []).entries()) {
    if (await hasAncestorSymlink(folder, record.workspace)) continue;
    const place = at(folder);
    place.before ??= null;
    place.after ??= { kind: "folder", marks: record.newFolderMarks?.[index] ?? {} };
    place.now ??= await nowAt(folder).catch(() => null);
  }
  // What an undo that was cut off had set aside: it is found again, and goes on from there.
  const asides = record.undoing?.aside ?? [];
  const byFile = new Map<string, After>();
  for (const { after } of asides.length > 0 ? places.values() : []) {
    if (after?.marks.idAfter !== undefined) byFile.set(fileOf(after.marks.idAfter), after);
  }
  for (const { at: aside, path: asideOf } of asides) {
    const now = await nowAt(aside).catch(() => null);
    if (!now) continue;
    const id = idOf(now.look);
    const was = now.look.kind === "file" ? byFile.get(fileOf(id)) : undefined;
    const after: After = { kind: now.look.kind, ...was, marks: { ...was?.marks, idAfter: id } };
    if (now.text !== undefined) after.text = now.text;
    places.set(aside, { path: aside, before: null, after, now, asideOf });
  }
  return { places, closed, unknownIn, untold };
}

/** What a record says of each place, before its change and after it. */
export async function notesOf(record: SnapshotRecord): Promise<{
  before: Map<string, Before | null>;
  after: Map<string, After | null>;
}> {
  const breathe = breather();
  const before = new Map<string, Before | null>();
  const after = new Map<string, After | null>();
  for (const target of record.targets) {
    const stood: Note<Before> = (path, was) => {
      if (was?.copy || !before.has(path)) before.set(path, was);
    };
    await noteBefore(target, stood, breathe);
    const note: Note<After> = (path, now) => {
      if (now?.print || !after.has(path)) after.set(path, now);
    };
    await noteAfter(target, note, () => undefined, breathe);
  }
  return { before, after };
}

async function nowAt(path: string): Promise<Now | null> {
  const look = lookAt(path);
  if (look?.kind !== "link") return look && { look };
  const text = await linkTextAt(path);
  return { look, ...(text !== null ? { text } : {}) };
}

/** Whether the first link on the way to `path` is one she put in place of a folder. */
async function behindHerLink(path: string, places: ReadonlyMap<string, Place>): Promise<boolean> {
  for (const place of places.values()) {
    if (place.after?.kind !== "link" || place.before?.kind !== "folder") continue;
    if (!isInside(path, place.path) || path === place.path) continue;
    if ((await linkTextAt(place.path)) === place.after.text) return true;
  }
  return false;
}

/** By name alone: the folder a place is written in. */
export function folderOf(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), sep === "\\" ? path.lastIndexOf("\\") : -1);
  return cut <= 0 ? path.slice(0, 1) : path.slice(0, cut);
}

/** The folders on the way to `path`, by name, the nearest first. */
export function* foldersOf(path: string): Generator<string> {
  for (let at = folderOf(path), last = path; at !== last; last = at, at = folderOf(at)) yield at;
}

/** By name alone: whether `path` is written as a place in `folder`. */
export const isBeneath = (folder: string, path: string): boolean =>
  path.length > folder.length && path.startsWith(folder) && isParting(path, folder);

const isParting = (path: string, folder: string): boolean =>
  /[/\\]$/.test(folder) ||
  path[folder.length] === "/" ||
  (sep === "\\" && path[folder.length] === "\\");

/**
 * Marks what goes as one with the new thing it is in, all of it or none: a folder she made, or
 * one that stands in place of a file. In a folder that was there before, each thing is asked
 * about on its own.
 */
async function units(
  record: SnapshotRecord,
  places: ReadonlyMap<string, Place>,
  breathe: Breathe,
): Promise<void> {
  const roots = new Set<string>();
  for (const { path, before } of places.values()) {
    if (before && before.kind !== "folder") roots.add(path);
  }
  for (const { path } of record.targets) if (places.get(path)?.before === null) roots.add(path);
  for (const place of places.values()) {
    if (place.before !== null) continue;
    await breathe();
    if (roots.has(place.path)) place.unit = place.path;
    for (const folder of foldersOf(place.path)) if (roots.has(folder)) place.unit = folder;
  }
}

type Note<T> = (path: string, what: T | null) => void;

async function noteBefore(
  target: SnapshotTargetEntry,
  stood: Note<Before>,
  breathe: Breathe,
): Promise<void> {
  const { path } = target;
  const marks: FileMarks = { mode: target.mode, owner: target.owner, mtimeMs: target.mtimeMs };
  const id = target.id === undefined ? {} : { id: target.id };
  switch (target.kind) {
    case "missing":
      stood(path, null);
      return;
    case "symlink":
      stood(path, { kind: "link", marks: { mode: null }, text: target.linkBefore ?? "" });
      return;
    case "file":
      stood(path, {
        kind: "file",
        marks,
        ...id,
        ...(target.sizeBytes !== null ? { sizeBytes: target.sizeBytes } : {}),
        ...(target.inode !== undefined ? { inode: target.inode } : {}),
        ...(target.backupRelPath && target.sha256Before
          ? {
              copy: {
                backupRelPath: target.backupRelPath,
                sha256: target.sha256Before,
                ...(target.backupPieces !== undefined ? { backupPieces: target.backupPieces } : {}),
              },
            }
          : { noCopy: target.captureErrors?.[0]?.reason ?? "There is no copy of it." }),
      });
      return;
    case "directory":
  }
  stood(path, { kind: "folder", marks, ...id });
  const in_ = (rel: string): string => join(path, rel);
  for (const item of target.dirManifest ?? []) {
    const { mode, owner, mtimeMs, sizeBytes, inode, backupRelPath, backupPieces, sha256 } = item;
    stood(in_(item.relPath), {
      kind: "file",
      marks: { mode, owner, mtimeMs },
      sizeBytes,
      ...(item.id !== undefined ? { id: item.id } : {}),
      ...(inode !== undefined ? { inode } : {}),
      copy: { backupRelPath, sha256, ...(backupPieces !== undefined ? { backupPieces } : {}) },
    });
    await breathe();
  }
  const copied = new Set((target.dirManifest ?? []).map(({ relPath }) => relPath));
  const failed = new Map((target.captureErrors ?? []).map((error) => [error.path, error.reason]));
  for (const [index, rel] of (target.dirPreExistingPaths ?? []).entries()) {
    if (copied.has(rel)) continue;
    const was = target.dirPreExistingIds?.[index] || undefined;
    stood(in_(rel), {
      kind: "file",
      marks: { mode: null },
      ...(was !== undefined ? { id: was, sizeBytes: Number(was.split(":")[1]) } : {}),
      noCopy: failed.get(in_(rel)) ?? "It was too much to copy with the rest of its folder.",
    });
    await breathe();
  }
  for (const [index, rel] of (target.dirSubdirs ?? []).entries()) {
    // A record is read as it was written: a name that leads out of the folder is not followed.
    if (!rel || rel.includes("\0") || rel.split(/[/\\]/).some((part) => part === "..")) continue;
    const was = target.dirSubdirMarks?.[index];
    stood(in_(rel), {
      kind: "folder",
      marks: { mode: was?.mode ?? null, owner: was?.owner },
      ...(was?.id !== undefined ? { id: was.id } : {}),
    });
    await breathe();
  }
  for (const { relPath, text } of target.dirLinks ?? []) {
    stood(in_(relPath), { kind: "link", marks: { mode: null }, text });
  }
  for (const omitted of target.dirOmittedEntries ?? []) {
    stood(omitted.path, {
      kind: "other",
      marks: { mode: null },
      omitted,
      ...(omitted.id !== undefined ? { id: omitted.id } : {}),
      ...(target.changedFrom !== undefined ? { changedFrom: target.changedFrom } : {}),
    });
  }
}

async function noteAfter(
  target: SnapshotTargetEntry,
  left: Note<After>,
  notTold: (rel: string) => void,
  breathe: Breathe,
): Promise<void> {
  if (target.postRecorded !== true) return;
  const { path, kindAfter } = target;
  const known = [
    ...(target.dirManifest ?? []).map((item) => item.relPath),
    ...(target.dirPreExistingPaths ?? []),
    ...(target.dirSubdirs ?? []),
    ...(target.dirLinks ?? []).map((link) => link.relPath),
  ];
  const marks: MarksAfter = {
    ...(target.modeAfter !== undefined ? { modeAfter: target.modeAfter } : {}),
    ...(target.ownerAfter !== undefined ? { ownerAfter: target.ownerAfter } : {}),
    ...(target.mtimeMsAfter !== undefined ? { mtimeMsAfter: target.mtimeMsAfter } : {}),
    ...(target.idAfter !== undefined ? { idAfter: target.idAfter } : {}),
    ...(target.from !== undefined ? { from: target.from } : {}),
  };
  const noneInside = async (): Promise<void> => {
    for (const rel of known) {
      left(join(path, rel), null);
      await breathe();
    }
    for (const omitted of target.dirOmittedEntries ?? []) left(omitted.path, null);
  };
  switch (kindAfter) {
    case undefined:
      left(path, { kind: "other", marks });
      return;
    case "missing":
      left(path, null);
      await noneInside();
      return;
    case "file":
      left(path, { kind: "file", marks, print: target.sha256After ?? null });
      await noneInside();
      return;
    case "symlink":
      left(path, {
        kind: "link",
        marks,
        ...(target.linkAfter !== undefined ? { text: target.linkAfter } : {}),
      });
      await noneInside();
      return;
    case "directory":
  }
  left(path, { kind: "folder", marks });
  const marksIn = (rel: string): MarksAfter => {
    const all = target.dirAfterMarks ?? {};
    return (Object.hasOwn(all, rel) ? all[rel] : undefined) ?? {};
  };
  const stands = new Set<string>();
  for (const [rel, print] of Object.entries(target.dirAfterHashes ?? {})) {
    stands.add(rel);
    left(join(path, rel), { kind: "file", marks: marksIn(rel), print });
    await breathe();
  }
  for (const rel of target.dirAfterDirs ?? []) {
    stands.add(rel);
    left(join(path, rel), { kind: "folder", marks: marksIn(rel) });
    await breathe();
  }
  for (const { relPath, text } of target.dirAfterLinks ?? []) {
    stands.add(relPath);
    left(join(path, relPath), { kind: "link", marks: {}, text });
  }
  for (const omitted of target.dirAfterOmitted ?? []) {
    left(omitted.path, {
      kind: "other",
      marks: omitted.id !== undefined ? { idAfter: omitted.id } : {},
    });
  }
  if (target.dirAfterOmitted !== undefined) {
    for (const omitted of target.dirOmittedEntries ?? []) left(omitted.path, null);
  }
  // What is not listed was not there, when all of it is listed.
  if (target.dirInventoryTruncated === true) return;
  const failed = new Set((target.captureErrors ?? []).map((error) => error.path));
  const uncopied = new Set(target.dirPreExistingPaths ?? []);
  for (const item of target.dirManifest ?? []) uncopied.delete(item.relPath);
  for (const rel of known) {
    if (stands.has(rel)) continue;
    await breathe();
    const place = join(path, rel);
    const after = marksIn(rel);
    if (uncopied.has(rel) && target.dirPreExistingIds === undefined) notTold(rel);
    else if (uncopied.has(rel) && after.idAfter !== undefined) {
      left(place, { kind: "file", marks: after });
    } else if (failed.has(place)) left(place, { kind: "file", marks: after, print: null });
    else if (target.dirAfterHashes !== undefined) left(place, null);
  }
}

export const nowId = (place: Place): string | undefined =>
  place.now === null ? undefined : idOf(place.now.look);
