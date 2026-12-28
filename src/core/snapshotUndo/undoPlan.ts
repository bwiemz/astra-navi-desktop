import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  changedSince,
  type FileMarks,
  marksSetSince,
  onDisk,
  sameMarks,
  sha256File,
} from "./helpers.ts";
import {
  fileOf,
  inoOf,
  lookAt,
  msOf,
  printOnDisk,
  sameFile,
  settledAt,
  untouched,
  type Kind,
  type Look,
} from "./look.ts";
import { breather, inTurns, type Breathe } from "./turns.ts";
import type {
  FileOwner,
  InventoryDefaults,
  LeftAlone,
  LeftWhy,
  MarksAfter,
  SnapshotRecord,
  UndoOptions,
} from "./types.ts";
import {
  folderOf,
  foldersOf,
  nowId,
  undoTree,
  type After,
  type Before,
  type KeptCopy,
  type Place,
} from "./undoTree.ts";

/** Something that goes back to where it was. */
export interface PutBack {
  path: string;
  kind: "file" | "link" | "folder" | "move";
  was: Place;
  marks: FileMarks;
  copy?: KeptCopy;
  text?: string;
  /** Of a move: where the thing itself stands now. */
  from?: Place;
  /** The files and links that are as before by it. */
  files: string[];
  /** Those he gave it since, which it keeps. */
  rights?: { mode: number; owner: FileOwner };
}

export interface MarksBack {
  path: string;
  folder: boolean;
  marks: FileMarks;
}

export interface UndoPlan {
  platform: NodeJS.Platform;
  places: ReadonlyMap<string, Place>;
  puts: PutBack[];
  /** What is new and goes, unless it turns out to be the only one left of something. */
  goes: Place[];
  marks: MarksBack[];
  /** Files that were as before already when the plan was made. */
  stands: Set<Place>;
  /** What he had that no copy is kept of, and that is not where it was. */
  lost: Place[];
  left: LeftAlone[];
  conflicts: { path: string; reason: string }[];
  hisSince: string[];
  /** An older record, or one cut short: it does not say what became of everything. */
  untold: boolean;
  /** When the look at the disk began, in milliseconds. */
  at: number;
}

const AGAIN = "It was changed again after the action; left as it is.";

/**
 * What an undo of `record` has to do, from what stood before, what the change left and what
 * stands there now. Nothing is touched. The plan says what is hers and what is his; whether
 * something new may really go is decided when its turn comes (`undoRun`), once it is known what
 * came back.
 */
export async function planUndo(
  record: SnapshotRecord,
  snapshotRootCanonical: string,
  defaults: InventoryDefaults,
  platform: NodeJS.Platform,
  options: UndoOptions = {},
): Promise<UndoPlan> {
  const at = Date.now();
  const breathe = breather();
  const tree = await undoTree(record, snapshotRootCanonical, defaults, breathe);
  const { places, closed, unknownIn } = tree;
  const { asBefore, asLeft } = await compared(record, places, options);
  /** An undo that was cut off had these in hand: what is missing of them is its own doing. */
  const begun = new Set([...(record.undoing?.puts ?? []), ...(record.undoing?.goes ?? [])]);
  const openedByHer = new Set((record.undoing?.opened ?? []).map(([path]) => path));
  /** Put back by an earlier try: whatever became of it since is his. */
  const putBack = new Set(record.putBack ?? []);

  const left = new Map<string, LeftAlone>();
  const conflicts = new Map<string, { path: string; reason: string }>();
  const puts = new Map<string, PutBack>();
  const marks: MarksBack[] = [];
  const lost: Place[] = [];
  const hisSince: string[] = [];
  /** Below these nothing can be put back, and why. */
  const blocked = new Map<string, LeftWhy>();

  const leave = (path: string, reason: string, why: LeftWhy): void => {
    if (!left.has(path)) left.set(path, { path, reason, why });
  };
  const conflict = (path: string, reason: string, why: LeftWhy = "changed"): void => {
    if (!conflicts.has(path)) conflicts.set(path, { path, reason });
    leave(path, reason, why);
  };
  for (const [path, reason] of closed) {
    blocked.set(path, "unsafe");
    leave(path, reason, "unsafe");
  }
  for (const [path, reason] of unknownIn) leave(path, reason, "noCopy");

  const ordered = [...places.values()].sort((a, b) => a.path.length - b.path.length);
  const wanted: Place[] = [];
  for (const place of ordered) {
    const { path, before, after, now } = place;
    if (!before || closed.has(path)) continue;
    await breathe();
    const sameText = after != null && isSame(before, after);
    if (now && now.look.kind === before.kind && (asBefore.has(place) || sameText)) {
      if (before.omitted) {
        if (await wasTouched(before)) {
          leave(path, "It may have been changed, and no copy of it was kept.", "noCopy");
        }
      } else if (!putBack.has(path) && (after !== null || begun.has(path))) {
        const to = marksToGive(place, before, now.look);
        if (openedByHer.has(path)) marks.push({ path, folder: true, marks: before.marks });
        else if (to === "his") {
          conflict(path, "Its mode or its owner was changed after the action; left as it is.");
        } else if (to && !asBefore.has(place)) conflict(path, AGAIN);
        else if (to) marks.push({ path, folder: before.kind === "folder", marks: to });
      }
      continue;
    }
    // Put back before, or she did nothing to it: what became of it since is his.
    if (putBack.has(path) || (sameText && (now || marksStay(before, after)))) continue;
    if (now === null) {
      if (!after || begun.has(path)) wanted.push(place);
      else conflict(path, "What the action left there was deleted afterwards; left as it is.");
    } else if (asLeft.has(place)) wanted.push(place);
    else if (after !== undefined || before.copy || before.kind !== "file") {
      const unread = after === undefined || (after?.kind === "file" && after.print === null);
      const why = unread ? "unsafe" : "changed";
      conflict(path, after === null ? "Something else was put there since." : AGAIN, why);
      blocked.set(path, why);
      if (before.kind === "file" && !before.copy) lost.push(place);
    }
  }

  const kids = await kidsOf(places, breathe);
  const moves = await movesBack(places, wanted, asBefore, asLeft, breathe);
  const wants = new Set(wanted);
  /** Whether all that was in the folder `was`, and nothing else, stands in `here`. */
  const wentWhole = async (was: Place, here: Place, files: string[]): Promise<boolean> => {
    const before = (kids.get(was.path) ?? []).filter((kid) => kid.before !== null);
    const now = (kids.get(here.path) ?? []).filter((kid) => kid.now);
    if (before.length !== now.length || unknownIn.has(was.path)) return false;
    const named = new Map(now.map((kid) => [nameIn(kid), kid]));
    for (const kid of before) {
      await breathe();
      const there = named.get(nameIn(kid));
      if (!there?.now || !kid.before || !wants.has(kid) || !asLeft.has(there)) return false;
      if (kid.before.kind !== "folder" && kid.before.kind !== "other") files.push(kid.path);
      if (kid.before.kind === "link") {
        if (there.now.text !== kid.before.text) return false;
        continue;
      }
      if (moves.get(kid) !== there) return false;
      if (kid.before.kind === "folder" && !(await wentWhole(kid, there, files))) return false;
    }
    return true;
  };

  /** What goes back itself: nothing of it is left where it was. */
  const emptied = new Set<Place>();
  const wentBack = new Set<string>();
  for (const was of wanted) {
    const { path, before, now } = was;
    await breathe();
    if (!before || anyOf(path, (folder) => wentBack.has(folder))) continue;
    const bar = barredBy(path, places, blocked, wants);
    if (bar) {
      if (!places.has(bar.at)) conflict(bar.at, "A file stands where a folder was.", bar.why);
      // The folder is named; what was in it is not back either.
      if (before.kind !== "folder") lost.push(was);
      continue;
    }
    const isFile = before.kind === "file" || before.kind === "link";
    const back = { path, was, marks: before.marks, files: isFile ? [path] : [] };
    const from = moves.get(was);
    if (from && before.kind !== "folder") {
      puts.set(path, { ...back, kind: "move", from });
      emptied.add(from);
      if (before.omitted && (await wasTouched(before, from.path))) {
        leave(path, "It may have been changed, and no copy of it was kept.", "noCopy");
      }
    } else if (before.kind === "folder") {
      const files: string[] = [];
      if (from && now === null && (await wentWhole(was, from, files))) {
        puts.set(path, { ...back, kind: "move", from, files });
        wentBack.add(path);
        for (const old of [was, ...within(was.path, kids)]) {
          await breathe();
          const here = places.get(from.path + old.path.slice(path.length));
          if (!here?.now || !old.before || old.before.marks.mode === null) continue;
          if (sameMarks(here.now.look, old.before.marks)) continue;
          const { mode, owner } = old.before.marks;
          const folder = old.before.kind === "folder";
          marks.push({ path: old.path, folder, marks: { mode, owner } });
        }
        for (const other of [from, ...within(from.path, kids)]) emptied.add(other);
      } else puts.set(path, { ...back, kind: "folder" });
    } else if (before.kind === "link") {
      puts.set(path, { ...back, kind: "link", text: before.text ?? "" });
    } else if (before.copy) {
      const rights = rightsSince(was, before);
      puts.set(path, {
        ...back,
        kind: "file",
        copy: before.copy,
        ...(rights ? { rights } : {}),
      });
    } else {
      lost.push(was);
      leave(path, before.omitted?.reason ?? before.noCopy ?? "There is no copy of it.", "noCopy");
    }
  }

  // What is new since. Of a unit all goes, or none of it: a project he works in is not taken
  // apart. What was moved into one is not hers, and goes back all the same.
  const opened = new Set(
    [...emptied].flatMap(({ unit }) => (unit && places.get(unit)?.before === null ? [unit] : [])),
  );
  const issues = new Map<string, LeftAlone[]>();
  const hers = new Set<Place>();
  for (const one of ordered) {
    const { path, before, after, now } = one;
    if (before !== null || emptied.has(one) || closed.has(path) || putBack.has(path)) continue;
    await breathe();
    const unit = one.unit !== undefined && !opened.has(one.unit) ? one.unit : undefined;
    const say = (reason: string, why: LeftWhy, at = path): void => {
      if (unit === undefined) conflict(path, reason, why);
      else {
        const some = issues.get(unit);
        if (some) some.push({ path: at, reason, why });
        else issues.set(unit, [{ path: at, reason, why }]);
      }
    };
    if (now === null) {
      // Of a new folder that is gone altogether nothing is left to undo.
      const unitStands = unit !== undefined && unit !== path && places.get(unit)?.now;
      if (unitStands && after && !begun.has(path)) {
        say("In the new folder, it was deleted after the action; preserved.", "changed", unit);
      }
    } else if (asLeft.has(one) && after?.kind !== "other") hers.add(one);
    else if (after === undefined) say("How the action left it was not recorded.", "unsafe");
    else if (after === null) {
      if (unit === undefined) hisSince.push(path);
      // In place of an old thing, it is what stands in the way of that; else the folder just stays.
      else if (places.get(unit)?.before)
        say("It was put there after the action; preserved.", "changed");
      else
        say("Something was put in the new folder after the action; preserved.", "holdsHis", unit);
    } else if (after.kind === "other") say("It was never looked into; preserved.", "unsafe");
    else if (after.print === null) say("What the action wrote could not be read.", "unsafe");
    else say(AGAIN, "changed");
  }
  for (const [unit, some] of issues) {
    const over = places.get(unit);
    for (const { path, reason, why } of some) {
      if (over?.before || unit === path) conflict(path, reason, why);
      else leave(path, reason, why ?? "unsafe");
    }
    if (over?.before && puts.delete(unit)) {
      conflict(unit, "The new folder in its place has something else in it now.");
      lost.push(over);
    }
  }
  for (const { path, was } of puts.values()) {
    const { before, now } = was;
    if (before?.inode === undefined || puts.get(path)?.kind !== "file") continue;
    if (now?.look.kind === "file" && now.look.nlink > 1 && isStillOne(before, now.look)) {
      // Written into where it stood, it has the new text under its other names too.
      leave(path, "The same file has another name, which keeps the new text.", "otherName");
    } else {
      leave(path, "It is back as a file of its own, no longer one with its other name.", "ownFile");
    }
  }
  for (const { path, rights } of puts.values()) {
    if (rights) leave(path, "It keeps the rights it was given after the action.", "rights");
  }

  const going = [...hers].filter(
    ({ unit }) => unit === undefined || opened.has(unit) || !issues.has(unit),
  );
  return {
    platform,
    places,
    puts: [...puts.values()],
    goes: await emptyFoldersOnly(places, going, emptied, left, leave, breathe),
    marks,
    stands: asBefore,
    lost,
    left: [...left.values()],
    conflicts: [...conflicts.values()],
    hisSince,
    untold: tree.untold || unknownIn.size > 0,
    at,
  };
}

/** Which places are as they were before, and which are as she left them. */
async function compared(
  record: SnapshotRecord,
  places: ReadonlyMap<string, Place>,
  options: UndoOptions,
): Promise<{ asBefore: Set<Place>; asLeft: Set<Place> }> {
  const asBefore = new Set<Place>();
  const asLeft = new Set<Place>();
  const openedByHer = new Set((record.undoing?.opened ?? []).map(([path]) => path));
  await inTurns([...places.values()], async (place) => {
    const { before, after, now, path } = place;
    if (!now) return;
    const id = nowId(place);
    const datesTell = !isAlikeByDates(before, after);
    let hash: Promise<string | null> | undefined;
    const sha = (): Promise<string | null> =>
      (hash ??= sha256File(path).then(
        (found) => (place.sha256 = found),
        () => null,
      ));
    if (before && (await stands(before))) asBefore.add(place);
    if (after === undefined) {
      if (options.allowUnverifiedPostState === true) asLeft.add(place);
    } else if (after && after.kind === now.look.kind && (await isLeft(after))) asLeft.add(place);

    async function stands(was: Before): Promise<boolean> {
      if (!now || was.kind !== now.look.kind) return false;
      switch (was.kind) {
        case "folder":
          return true;
        case "link":
          return now.text !== undefined && now.text === was.text;
        case "other":
          return was.id === undefined || inoOf(was.id) === inoOf(id);
        case "file":
      }
      if (datesTell && untouched(was.id, id) && (!was.copy || settledAt(id, record.capturedAt))) return true;
      // One name of a file of its own must not have become a second name of another.
      if (now.look.nlink > 1 && !isStillOne(was, now.look)) return false;
      if (!was.copy) return sameFile(was.id, id);
      if (was.sizeBytes !== undefined && Number(now.look.size) !== was.sizeBytes) return false;
      return (await sha()) === was.copy.sha256;
    }

    async function isLeft(left: After): Promise<boolean> {
      if (!now) return false;
      // Of what goes back only its text counts: it keeps the rights he gave it (`rightsSince`).
      const his = !place.before && !openedByHer.has(path);
      if (his && marksSetSince(now.look, left.marks)) return false;
      const { idAfter } = left.marks;
      switch (left.kind) {
        case "folder":
          return true;
        case "link":
          return left.text !== undefined && left.text === now.text;
        case "other":
          return inoOf(id) !== null && inoOf(id) === inoOf(idAfter);
        case "file":
      }
      if (left.print === null) return false;
      if (datesTell && untouched(id, idAfter) && settledAt(id, record.lookedAt)) return true;
      if (left.print === undefined) return sameFile(id, idAfter);
      if (left.print.startsWith("disk ")) return printOnDisk(now.look) === left.print;
      return (await sha()) === left.print;
    }
  });
  return { asBefore, asLeft };
}

/** Whether a file with several names is still that very file; true where that is not known. */
function isStillOne(was: Before, now: Look): boolean {
  if (was.id !== undefined) return inoOf(was.id) === String(now.ino);
  return was.inode === undefined || was.inode === Number(now.ino);
}

/** Whether the change left at a place just what was there, but for its marks. */
function isSame(before: Before, after: After): boolean {
  if (before.kind !== after.kind) return false;
  const { idAfter } = after.marks;
  switch (before.kind) {
    case "folder":
      return true;
    case "link":
      return before.text === after.text;
    case "other":
      return (
        before.id === undefined || idAfter === undefined || inoOf(before.id) === inoOf(idAfter)
      );
    case "file":
  }
  // What was read says more than the dates: a copy may bring those of its source along.
  if (before.copy && isRead(after.print)) return before.copy.sha256 === after.print;
  if (untouched(before.id, idAfter)) return true;
  return before.copy && after.print ? false : sameFile(before.id, idAfter);
}

const isRead = (print: string | null | undefined): boolean =>
  typeof print === "string" && !print.startsWith("disk ");

/** Whether a file has another text since the change and the dates of before all the same. */
const isAlikeByDates = (before: Before | null | undefined, after: After | null | undefined): boolean =>
  before?.kind === "file" &&
  after?.kind === "file" &&
  untouched(before.id, after.marks.idAfter) &&
  !isSame(before, after);

/** Whether the change left a thing its marks as well. */
const marksStay = (before: Before, { marks: { modeAfter, ownerAfter } }: After): boolean => {
  const { mode, owner } = before.marks;
  const [uid, gid] = ownerAfter ?? owner ?? [0, 0];
  return (
    mode === null ||
    modeAfter === undefined ||
    sameMarks({ mode: modeAfter, uid, gid }, { mode, owner })
  );
};

/** The marks a thing that stands as before still has to get back; "his" where he set them since. */
function marksToGive(place: Place, was: Before, now: Look): FileMarks | "his" | null {
  const after: MarksAfter = place.after?.marks ?? {};
  const same = sameMarks(now, was.marks);
  if (!same && marksSetSince(now, after)) {
    const [uid, gid] = after.ownerAfter ?? [now.uid, now.gid];
    // What he did to one whose marks she left alone is not asked about.
    return sameMarks({ mode: after.modeAfter ?? now.mode, uid, gid }, was.marks) ? null : "his";
  }
  const { mode, owner, mtimeMs } = was.marks;
  const date = msOf(now.mtimeNs);
  const dated = mtimeMs !== undefined && date !== mtimeMs && date === after.mtimeMsAfter;
  return same && !dated ? null : { mode, owner, ...(dated ? { mtimeMs } : {}) };
}

/** The rights he gave a file since, which it keeps when its text is put back. */
function rightsSince(place: Place, was: Before): PutBack["rights"] {
  const now = place.now?.look;
  if (now?.kind !== "file" || sameMarks(now, was.marks)) return undefined;
  if (!marksSetSince(now, place.after?.marks ?? {})) return undefined;
  return { mode: now.mode, owner: [now.uid, now.gid] };
}

/** Whether something of what is left out of a copy was changed by the action. */
async function wasTouched(was: Before, movedTo?: string): Promise<boolean> {
  const { omitted, changedFrom } = was;
  if (!omitted || changedFrom === undefined) return false;
  if (movedTo === undefined) {
    return (
      omitted.touched ??
      (await changedSince(onDisk(omitted), changedFrom, { left: Infinity })) === true
    );
  }
  // Its own date says only that it was moved.
  for (const name of await readdir(movedTo).catch(() => [])) {
    if (await changedSince(join(movedTo, name), changedFrom, { left: Infinity })) return true;
  }
  return false;
}

const nameIn = ({ path }: Place): string => path.slice(folderOf(path).length);

function anyOf(path: string, is: (folder: string) => boolean): boolean {
  for (const folder of foldersOf(path)) if (is(folder)) return true;
  return false;
}

async function kidsOf(
  places: ReadonlyMap<string, Place>,
  breathe: Breathe,
): Promise<Map<string, Place[]>> {
  const kids = new Map<string, Place[]>();
  for (const place of places.values()) {
    await breathe();
    const folder = folderOf(place.path);
    const some = kids.get(folder);
    if (some) some.push(place);
    else kids.set(folder, [place]);
  }
  return kids;
}

/** Every place in the folder at `path`, all the way down. */
function* within(path: string, kids: ReadonlyMap<string, readonly Place[]>): Generator<Place> {
  for (const kid of kids.get(path) ?? []) {
    yield kid;
    yield* within(kid.path, kids);
  }
}

/**
 * What was only moved, by where it has to go: the thing itself goes back then, whatever its
 * size, and no copy of it is needed. Only what is as she left it.
 */
async function movesBack(
  places: ReadonlyMap<string, Place>,
  wanted: readonly Place[],
  asBefore: ReadonlySet<Place>,
  asLeft: ReadonlySet<Place>,
  breathe: Breathe,
): Promise<Map<Place, Place>> {
  const keyOf = (kind: Kind, id: string | undefined): string | null =>
    id === undefined || inoOf(id) === null || kind === "link"
      ? null
      : `${kind} ${kind === "file" ? fileOf(id) : inoOf(id)}`;
  const replaced = new Set(wanted);
  const offers = new Map<string, Place[]>();
  for (const place of places.values()) {
    if (!place.now || !asLeft.has(place) || asBefore.has(place)) continue;
    await breathe();
    if (place.before !== null && !replaced.has(place)) continue;
    const key = keyOf(place.now.look.kind, nowId(place));
    if (key !== null) offers.set(key, [...(offers.get(key) ?? []), place]);
  }
  const moves = new Map<Place, Place>();
  for (const place of wanted) {
    await breathe();
    const { before } = place;
    const key = before ? keyOf(before.kind, before.id) : null;
    const some = key === null ? undefined : offers.get(key);
    const from = some?.find((one) => one !== place);
    if (!some || !from) continue;
    const print = from.after?.print;
    const readable = print !== undefined && print !== null && !print.startsWith("disk ");
    if (before?.copy && readable && print !== before.copy.sha256) continue;
    some.splice(some.indexOf(from), 1);
    moves.set(place, from);
  }
  return moves;
}

/** What stands in the way of `path`: a place that could not be put back, or a file of his. */
function barredBy(
  path: string,
  places: ReadonlyMap<string, Place>,
  blocked: Map<string, LeftWhy>,
  wanted: ReadonlySet<Place>,
): { at: string; why: LeftWhy } | null {
  for (const folder of foldersOf(path)) {
    const why = blocked.get(folder);
    if (why !== undefined) return { at: folder, why };
  }
  for (const folder of foldersOf(path)) {
    const place = places.get(folder);
    if (place && wanted.has(place)) return null;
    const seen = place?.now?.look;
    const look = seen && seen.kind !== "other" ? seen : lookAt(folder);
    if (look === null) continue;
    if (look.kind === "folder" || look.kind === "link") return null;
    blocked.set(folder, "changed");
    return { at: folder, why: "changed" };
  }
  return null;
}

/** What goes: of her folders those that nothing else is in, and the outermost other one is told of. */
async function emptyFoldersOnly(
  places: ReadonlyMap<string, Place>,
  going: readonly Place[],
  emptied: ReadonlySet<Place>,
  left: ReadonlyMap<string, LeftAlone>,
  leave: (path: string, reason: string, why: LeftWhy) => void,
  breathe: Breathe,
): Promise<Place[]> {
  const goes = new Set(going);
  const filled = new Set<string>();
  for (const one of places.values()) {
    await breathe();
    if (one.now && !goes.has(one) && !emptied.has(one)) {
      for (const folder of foldersOf(one.path)) filled.add(folder);
    }
  }
  const told = new Set<string>();
  for (const path of left.keys()) for (const folder of foldersOf(path)) told.add(folder);
  return going.filter(({ path, now }) => {
    if (now?.look.kind !== "folder" || !filled.has(path)) return true;
    const outer = anyOf(path, (folder) => {
      const place = places.get(folder);
      return place !== undefined && goes.has(place);
    });
    if (!outer && !told.has(path)) {
      leave(path, "The new folder has something else in it now; preserved.", "holdsHis");
    }
    return false;
  });
}
