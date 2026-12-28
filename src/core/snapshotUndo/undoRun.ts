import { mkdir, readdir, rm, symlink } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { syncFolder } from "../durableFile.ts";
import { MADE_BESIDE_NAME } from "../noFollowOpen.ts";
import { type FileMarks, sameMarks, setMarks, sha256File } from "./helpers.ts";
import {
  ChangedMeanwhileError,
  errorCode,
  idOf,
  lookAt,
  looksAt,
  moveAsSeen,
  removeAsSeen,
  removeFolder,
  untouched,
  type Look,
  type Seen,
} from "./look.ts";
import type { Trace } from "./otherChanges.ts";
import { breather, inTurns } from "./turns.ts";
import type {
  CopiedFrom,
  KeptBecause,
  LeftAlone,
  LeftWhy,
  SnapshotRecord,
  UndoProgress,
  UndoUnderWay,
} from "./types.ts";
import type { PutBack, UndoPlan } from "./undoPlan.ts";
import { foldersOf, isBeneath, type KeptCopy, type Place } from "./undoTree.ts";

/**
 * Carries out an undo's plan. One rule holds for all of it: first everything that can comes
 * back, and is looked at; only then does what is new go, and only what nothing is lost with
 * (`mayGo`, asked for every single file that is taken away or replaced). Right before a file is
 * touched it is compared once more with what the plan saw of it (`moveAsSeen`, `removeAsSeen`).
 */
export interface UndoRunDeps {
  record: SnapshotRecord;
  platform: NodeJS.Platform;
  token: string;
  /** Writes the copy, checked, to a name of its own. */
  restoreCopy: (copy: KeptCopy, tmp: string) => Promise<void>;
  /** Gives what is written at `tmp` the tags of the file at `path`, where that is still the one. */
  keepAttributes: (path: string, tmp: string, id: string | undefined) => Promise<void>;
  removeFolder?: (path: string) => Promise<void>;
  /**
   * Of each place that the change may have changed without a copy (`SnapshotRecord.leftOut`), how
   * large the file there was; undefined where that is not known.
   */
  leftOut: readonly (number | undefined)[];
  /** What her other changes tell of the text `sha256` that was at `path`. */
  trace: (path: string, sha256: string) => Promise<Trace>;
  /** Where in his folder the very file with this id stands, whoever moved it there. */
  movedTo: (id: string) => Promise<readonly string[]>;
  /** Whether the program is about to end: the undo then stops between two steps. */
  stopping: () => boolean;
  onProgress?: ((progress: UndoProgress) => void) | undefined;
}

export interface UndoRunResult {
  restored: string[];
  removed: string[];
  /** Each place that came back or went. */
  done: Set<string>;
  left: LeftAlone[];
  progress: UndoProgress;
  cutOff: boolean;
}

/** The name an undo makes the thing for its `number`th place under, before it takes the place. */
export const undoTempPath = (path: string, token: string, number: number | string): string =>
  join(dirname(path), `.astra-undo-${token}-${number}.tmp`);

const OPEN = 0o700;
const NOTHING: Seen = { look: null, at: 0 };

class CutOffError extends Error {}

/**
 * The places an undo changes, to be copied before it does, so that it can be undone itself: each
 * with all that is in it. The folders on the way to new things are made again by those.
 */
export function placesToCopy(plan: UndoPlan, onTheWay: readonly string[]): string[] {
  const way = new Set(onTheWay);
  const going = new Set(plan.goes.map(({ path }) => path));
  // A new folder that goes as one is copied as one; one on the way is made again by the rest.
  const news = plan.goes.flatMap(({ path, unit }) => {
    if (unit !== undefined && going.has(unit)) return [unit];
    return way.has(path) ? [] : [path];
  });
  const backs = plan.puts.flatMap(({ path, from }) => (from ? [path, from.path] : [path]));
  const paths = [...new Set([...news, ...backs])].sort((a, b) => a.length - b.length);
  const kept = new Set<string>();
  for (const path of paths) {
    let covered = kept.has(path);
    for (const folder of covered ? [] : foldersOf(path)) covered ||= kept.has(folder);
    if (!covered) kept.add(path);
  }
  return [...kept];
}

/** The files that only move: no copy of them is needed for the way back either. */
export function movedFiles(plan: UndoPlan): Set<string> {
  const moved = new Set<string>();
  for (const { from, path, files } of plan.puts) {
    if (!from) continue;
    moved.add(from.path);
    for (const file of files) moved.add(from.path + file.slice(path.length));
  }
  return moved;
}

/** What an undo sets out to do, to be written down before it touches anything. */
export function undoUnderWay(
  plan: UndoPlan,
  token: string,
  startedAt: string,
  before?: UndoUnderWay,
): UndoUnderWay {
  const aside: UndoUnderWay["aside"] = [];
  for (const [index, put] of plan.puts.entries()) {
    // What stands there and may have to make room first; and what goes back in two steps.
    if (put.was.now) aside.push({ path: put.path, at: undoTempPath(put.path, token, `a${index}`) });
    if (put.from) aside.push({ path: put.path, at: undoTempPath(put.path, token, `b${index}`) });
  }
  return {
    token,
    startedAt,
    puts: [
      ...new Set([
        ...(before?.puts ?? []),
        ...plan.puts.flatMap(({ path, files }) => [path, ...files]),
      ]),
    ],
    goes: [
      ...new Set([
        ...(before?.goes ?? []),
        ...plan.goes.map(({ path }) => path),
        ...plan.puts.flatMap(({ from }) => (from ? [from.path] : [])),
      ]),
    ],
    made: plan.puts.flatMap(({ path, kind }, index) =>
      kind === "file" || kind === "link" ? [undoTempPath(path, token, index)] : [],
    ),
    aside,
    opened: foldersToOpen(plan, before),
  };
}

/** How long an empty file beside a new one has to be there to be known as left over. */
const LEFT_OVER_MS = 500;

/**
 * Takes away what an undo that was cut off had made and not yet put in its place: the copies it was
 * writing, and beside them the empty file that a new one begins as on Windows (noFollowOpen.ts).
 */
export async function clearHalfMade({ made }: UndoUnderWay): Promise<void> {
  const empty: { path: string; look: Look }[] = [];
  for (const folder of new Set(made.map((path) => dirname(path)))) {
    for (const name of await readdir(folder).catch(() => [])) {
      const path = join(folder, name);
      const look = MADE_BESIDE_NAME.test(name) ? lookAt(path) : null;
      if (look?.kind === "file" && look.size === 0n) empty.push({ path, look });
    }
  }
  for (const half of made) await rm(half, { force: true }).catch(() => undefined);
  if (empty.length === 0) return;
  // One that is being made this moment is gone by then.
  await new Promise((resolve) => setTimeout(resolve, LEFT_OVER_MS));
  for (const { path, look } of empty) {
    const now = lookAt(path);
    if (now?.ino === look.ino && now.size === 0n) await rm(path, { force: true }).catch(() => undefined);
  }
}

/**
 * The folders it has to work in that are closed even to their owner (a copy of a disc is), and
 * their modes, the outermost first. One that was opened before by an undo that was cut off is
 * known by that.
 */
function foldersToOpen(plan: UndoPlan, before: UndoUnderWay | undefined): [string, number][] {
  // There no mode closes a folder to anyone.
  if (plan.platform === "win32") return [];
  const folders = new Map<string, number>(before?.opened);
  const add = (path: string): void => {
    const look = plan.places.get(path)?.now?.look;
    if (look?.kind !== "folder" || (look.mode & OPEN) === OPEN || folders.has(path)) return;
    folders.set(path, look.mode);
  };
  const around = (path: string): void => {
    add(path);
    for (const folder of foldersOf(path)) add(folder);
  };
  for (const { path } of plan.goes) around(path);
  for (const { path, from } of plan.puts) {
    around(path);
    if (from) around(from.path);
  }
  return [...folders].sort(([a], [b]) => a.length - b.length);
}

export async function runUndo(
  plan: UndoPlan,
  underWay: UndoUnderWay,
  deps: UndoRunDeps,
): Promise<UndoRunResult> {
  const run = new UndoRun(plan, underWay, deps);
  let cutOff = false;
  try {
    await run.all();
  } catch (error) {
    if (!(error instanceof CutOffError)) throw error;
    cutOff = true;
  }
  return { ...(await run.result()), cutOff };
}

type Verdict = "go" | "wait" | { because: KeptBecause };

const CHANGED_AGAIN = "It was changed again right after it was put back.";

const KEPT: Record<KeptBecause, string> = {
  taken: "Something else stands at its old place now, so it stays: it may be the only one left.",
  changed: "What it was before was changed since, so it stays: it may be the only one left.",
  source: "The file it was copied from is gone or was changed, so it stays.",
  noCopy: "Something is gone that there is no copy of, and this may be what is left of it.",
  elsewhere: "It is older than the action and came from a place that is not known, so it stays.",
};

class UndoRun {
  private readonly restored = new Set<string>();
  private readonly removed: string[] = [];
  private readonly done = new Set<string>();
  private readonly left: LeftAlone[] = [];
  private readonly leftAt = new Set<string>();
  /** How each file stands that is as before: seen so by the plan, or put back since. */
  private readonly standing = new Map<Place, Look>();
  /** Written and checked under a name of its own, and about to take its place. */
  private readonly ready = new Map<Place, string>();
  private readonly pending: Map<string, PutBack>;
  private readonly numbers: Map<PutBack, number>;
  /** What was moved since the plan was made: where it stands now, or null once it is back. */
  private readonly moved = new Map<Place, { at: string; look: Look } | null>();
  /** What stays although something goes back in its place, and why. */
  private readonly doubted = new Map<Place, KeptBecause>();
  /** Folders of hers that something goes back in the place of. */
  private readonly replaced: Set<string>;
  private readonly going: Set<string>;
  private readonly lostSizes: Set<number | undefined>;
  private readonly bySha = new Map<string, Place[]>();
  private readonly bySize = new Map<string, Place[]>();
  private readonly breathe = breather();
  private readonly total: number;
  private count = 0;
  private toldAt = 0;

  private readonly plan: UndoPlan;
  private readonly underWay: UndoUnderWay;
  private readonly deps: UndoRunDeps;

  constructor(plan: UndoPlan, underWay: UndoUnderWay, deps: UndoRunDeps) {
    this.plan = plan;
    this.underWay = underWay;
    this.deps = deps;
    this.numbers = new Map(plan.puts.map((put, index) => [put, index]));
    this.pending = new Map(
      [...plan.puts].sort((a, b) => a.path.length - b.path.length).map((put) => [put.path, put]),
    );
    this.replaced = new Set(
      plan.puts.flatMap(({ path, kind, was }) =>
        kind !== "folder" && was.now?.look.kind === "folder" ? [path] : [],
      ),
    );
    this.going = new Set(plan.goes.map(({ path }) => path));
    this.lostSizes = new Set(deps.leftOut);
    for (const { before } of plan.lost) {
      if (before?.kind === "file" && !before.copy) this.lostSizes.add(before.sizeBytes);
    }
    this.lostSizes.delete(0);
    this.total =
      plan.puts.reduce((sum, put) => sum + Math.max(1, put.files.length), 0) + plan.goes.length;
    for (const place of plan.places.values()) {
      const { before, now } = place;
      if (before?.kind !== "file") continue;
      if (plan.stands.has(place) && now) this.standing.set(place, now.look);
      const [map, key] = before.copy
        ? [this.bySha, before.copy.sha256]
        : [this.bySize, String(before.sizeBytes ?? "")];
      const some = map.get(key);
      if (some) some.push(place);
      else map.set(key, [place]);
    }
  }

  async all(): Promise<void> {
    for (const [folder, mode] of this.underWay.opened) {
      await this.marks(folder, { mode: mode | OPEN });
    }
    await this.putBackAll();
    await this.settle();
    await this.takeAway();
    await this.placeLate();
    await this.rescue();
    await this.giveMarks();
  }

  /** Once everything is done: what he wrote into something after it was back is his. */
  async result(): Promise<Omit<UndoRunResult, "cutOff">> {
    const back = [...this.standing].filter(([place]) => this.restored.has(place.path));
    const looks = await looksAt(back.map(([place]) => place.path));
    for (const [index, [{ path }, look]] of back.entries()) {
      const now = looks[index];
      if (now && !(now instanceof Error) && sameText(now, look)) continue;
      this.restored.delete(path);
      this.leave(path, CHANGED_AGAIN, "changed");
    }
    return {
      restored: [...this.restored],
      removed: this.removed,
      done: this.done,
      left: this.left,
      progress: { done: Math.min(this.count, this.total), total: this.total },
    };
  }

  private leave(
    path: string,
    reason: string,
    why: LeftWhy,
    because?: KeptBecause,
    wasAt?: string,
  ): void {
    if (this.leftAt.has(path)) return;
    this.leftAt.add(path);
    this.left.push({
      path,
      reason,
      why,
      ...(because ? { because } : {}),
      ...(wasAt !== undefined ? { wasAt } : {}),
    });
  }

  private failed(path: string, error: unknown): void {
    if (error instanceof CutOffError) throw error;
    if (error instanceof ChangedMeanwhileError) this.leave(path, error.message, "changed");
    else {
      const what = error instanceof Error ? error.message : String(error);
      this.leave(path, `It could not be put back (${what}).`, "unsafe");
    }
  }

  private async step(count = 1): Promise<void> {
    if (this.deps.stopping()) throw new CutOffError();
    this.count += count;
    const now = performance.now();
    if (now - this.toldAt > 200) {
      this.toldAt = now;
      this.deps.onProgress?.({ done: Math.min(this.count, this.total), total: this.total });
    }
    await this.breathe();
  }

  /** What stands there, or null once it was moved away. */
  private at(place: Place): Look | null {
    return this.moved.has(place) ? null : (place.now?.look ?? null);
  }

  private seen(place: Place): Seen {
    const look = this.moved.get(place)?.look ?? place.now?.look ?? null;
    const sha256 = place.sha256 ?? shaLeft(place);
    return { look, at: this.plan.at, ...(sha256 ? { sha256 } : {}) };
  }

  /** What may be written over: nothing, once what stood there was moved away. */
  private seenOver(place: Place): Seen {
    return this.at(place) === null ? NOTHING : this.seen(place);
  }

  /** Out of the way for a moment, under a name of its own. */
  private async setAside(place: Place, aside: string): Promise<void> {
    const at = this.moved.get(place)?.at ?? place.path;
    if (at === aside) return;
    await moveAsSeen(at, aside, this.seen(place), NOTHING, this.deps.platform);
    const look = lookAt(aside);
    if (look) this.moved.set(place, { at: aside, look });
  }

  private marks(path: string, marks: FileMarks): Promise<boolean> {
    return setMarks(path, marks, false, this.deps.platform).catch(() => false);
  }

  // ---- what comes back ----

  private async putBackAll(): Promise<void> {
    while (this.pending.size > 0) {
      const now: PutBack[] = [];
      const sources = new Set([...this.pending.values()].map(({ from }) => from));
      let waiting: PutBack | undefined;
      for (const put of this.pending.values()) {
        await this.breathe();
        if (this.awaitsFolder(put)) continue;
        const over = this.at(put.was)?.kind;
        // A folder in the way goes later, and what stands where one was is set aside for it.
        const replaces = (over === "file" || over === "link") && put.kind !== "folder";
        // Another thing's way back may begin there, and comes first.
        const verdict = !replaces
          ? "go"
          : sources.has(put.was)
            ? "wait"
            : await this.mayGo(put.was);
        if (verdict === "wait") {
          waiting ??= put;
          continue;
        }
        if (verdict !== "go") this.doubted.set(put.was, verdict.because);
        now.push(put);
      }
      if (now.length === 0 && waiting) {
        // They wait for one another: what stands in the way of one makes room, and stays for now.
        try {
          await this.makeRoom(waiting);
        } catch (error) {
          this.failed(waiting.path, error);
          this.pending.delete(waiting.path);
        }
        continue;
      }
      if (now.length === 0) break;
      const folders = now.filter(({ kind }) => kind === "folder");
      for (const put of folders) await this.tryPut(put);
      await inTurns(
        now.filter(({ kind }) => kind !== "folder"),
        (put) => this.tryPut(put),
      );
    }
  }

  private awaitsFolder(put: PutBack): boolean {
    for (const folder of foldersOf(put.path)) if (this.pending.has(folder)) return true;
    return false;
  }

  private async tryPut(put: PutBack): Promise<void> {
    await this.step(Math.max(1, put.files.length));
    try {
      await this.put(put);
    } catch (error) {
      this.failed(put.path, error);
    }
    this.pending.delete(put.path);
  }

  /** What stands in its place goes aside; whether it stays is asked once all is back (`takeAway`). */
  private makeRoom(put: PutBack): Promise<void> {
    const aside = undoTempPath(put.path, this.deps.token, `a${this.numbers.get(put) ?? 0}`);
    return this.setAside(put.was, aside);
  }

  /** Writes the copy beside its place, checked and flushed, with the marks it had. */
  private async prepare(put: PutBack): Promise<string> {
    const made = this.ready.get(put.was);
    if (made !== undefined) return made;
    const { path, copy, marks, rights, was } = put;
    if (!copy) throw new Error("There is no copy of it.");
    const tmp = undoTempPath(path, this.deps.token, this.numbers.get(put) ?? 0);
    await mkdir(dirname(path), { recursive: true });
    try {
      await this.deps.restoreCopy(copy, tmp);
      await this.deps.keepAttributes(path, tmp, was.before?.id);
      const { mode, owner } = rights ?? marks;
      const given = await setMarks(
        tmp,
        { mode, owner, mtimeMs: marks.mtimeMs },
        true,
        this.deps.platform,
      );
      if (!given)
        this.leave(path, "It could not be given back to the one it belonged to.", "owner");
    } catch (error) {
      // Where the name was taken nothing was made here, and what stands there is not hers.
      if (errorCode(error) !== "EEXIST") await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
    this.ready.set(was, tmp);
    return tmp;
  }

  private async put(put: PutBack): Promise<void> {
    const { path, was, from } = put;
    const { platform, token } = this.deps;
    const number = this.numbers.get(put) ?? 0;
    const over = this.at(was)?.kind;
    const late = over === "folder" && put.kind !== "folder";
    if (put.kind === "folder") {
      // One that he made again since is his, and what was in it goes back into it.
      if (over !== undefined && over !== "folder") await this.makeRoom(put);
      await mkdir(path, { recursive: true });
      this.done.add(path);
      return;
    }
    if (this.doubted.has(was)) await this.makeRoom(put);
    if (from) {
      await mkdir(dirname(path), { recursive: true });
      if (late) {
        const aside = undoTempPath(path, token, `b${number}`);
        await this.setAside(from, aside);
        this.ready.set(was, aside);
        return;
      }
      const at = this.moved.get(from)?.at ?? from.path;
      await moveAsSeen(at, path, this.seen(from), this.seenOver(was), platform);
      this.moved.set(from, null);
      await this.isBack(put);
      return;
    }
    if (put.kind === "link") {
      const tmp = undoTempPath(path, token, number);
      await mkdir(dirname(path), { recursive: true });
      await symlink(put.text ?? "", tmp);
      this.ready.set(was, tmp);
    } else await this.prepare(put);
    if (!late) await this.place(put, this.seenOver(was));
  }

  /** What was made ready takes its place. */
  private async place(put: PutBack, over: Seen): Promise<void> {
    const tmp = this.ready.get(put.was) ?? "";
    const seen: Seen = { look: lookAt(tmp), at: Infinity };
    try {
      await moveAsSeen(tmp, put.path, seen, over, this.deps.platform);
      if (put.from) this.moved.set(put.from, null);
    } catch (error) {
      if (put.kind !== "move") await rm(tmp, { force: true }).catch(() => undefined);
      this.ready.delete(put.was);
      throw error;
    }
    this.ready.delete(put.was);
    await this.isBack(put, seen.look);
  }

  /** Looks at what came back: `made` is how its file was before it took its place. */
  private async isBack(put: PutBack, made: Look | null = null): Promise<void> {
    const { path, files, was, from, marks } = put;
    if (from && was.before?.kind === "file" && from.now && !sameMarks(from.now.look, marks)) {
      await this.marks(path, { mode: marks.mode, owner: marks.owner });
    }
    const looks = await looksAt(files);
    for (const [index, file] of files.entries()) {
      await this.breathe();
      const look = looks[index];
      const place = this.plan.places.get(file);
      if (!look || look instanceof Error || !place) {
        this.leave(file, "It is not there after it was put back.", "unsafe");
        continue;
      }
      this.done.add(file);
      const moved = from && this.plan.places.get(from.path + file.slice(path.length))?.now?.look;
      const came = moved ?? made;
      if (came && !sameText(look, came)) {
        this.leave(file, CHANGED_AGAIN, "changed");
        continue;
      }
      if (look.kind === "file") this.standing.set(place, look);
      this.restored.add(file);
    }
    this.done.add(path);
    if (from) this.done.add(from.path);
  }

  // ---- what goes ----

  /**
   * The one rule for everything that is taken away or replaced: nothing is lost with it. What is
   * in it stands, byte for byte, where it was before, put back and looked at just now, or where
   * it was copied from; or it is hers alone, and nobody had it before. Where that can't be said,
   * it stays.
   */
  private async mayGo(place: Place): Promise<Verdict> {
    const look = place.now?.look;
    if (!look) return "go";
    if (look.kind === "link") return this.mayLinkGo(place);
    if (look.kind !== "file" || look.size === 0n) return "go";
    const sha256 = place.sha256 ?? shaLeft(place);
    let waits = false;
    let because: KeptBecause | undefined;
    for (const old of sha256 ? (this.bySha.get(sha256) ?? []) : []) {
      if (old === place) continue;
      if (this.standsApart(old, look) || this.ready.has(old)) return "go";
      if (this.pending.has(old.path)) waits = true;
      else because ??= whyNotBack(old);
    }
    const origin = await this.originStands(place, look, sha256);
    if (origin === true) return "go";
    if (origin === "wait") waits = true;
    else if (origin === false) because ??= "source";
    // Of one that was never copied only its size is known: it may be what is left of that.
    for (const old of this.bySize.get(String(look.size)) ?? []) {
      if (old === place || this.standsApart(old, look)) continue;
      if (this.pending.has(old.path)) waits = true;
      else because ??= whyNotBack(old);
    }
    if (waits) return "wait";
    if (because) return { because };
    const older = olderThan(look, this.deps.record.createdAt);
    // What is new may have been made from something that is gone, and be all that is left of it.
    for (const size of this.lostSizes) {
      const maybe =
        size === undefined ? older : place.before === null || size === Number(look.size);
      if (maybe) return { because: "noCopy" };
    }
    if (this.deps.record.onlyFolder === true && older) return { because: "elsewhere" };
    return "go";
  }

  /**
   * Whether the file that this one was copied from stands with the same text, where it was or
   * where she moved it since: true, or false, or "wait" while it is still to come back; null when
   * it was copied from none, and is hers alone. One that was a copy itself, and has gone since, is
   * followed to where it came from.
   */
  private async originStands(
    place: Place,
    going: Look,
    sha256: string | undefined,
  ): Promise<boolean | "wait" | null> {
    let from: CopiedFrom | undefined = place.after?.marks.from;
    if (!from) return null;
    const standsAt = async (path: string, id?: string): Promise<boolean> => {
      const now = lookAt(path);
      if (now?.kind !== "file" || sameEntryAs(now, going)) return false;
      if (untouched(id, idOf(now))) return true;
      if (sha256 === undefined || now.size !== going.size) return false;
      return (await sha256File(path).catch(() => null)) === sha256;
    };
    for (const seen = new Set<string>(); from && !seen.has(from.path);) {
      const path: string = from.path;
      seen.add(path);
      if (this.pending.has(path)) return "wait";
      if (await standsAt(path, from.id)) return true;
      const told = sha256 ? await this.deps.trace(path, sha256) : null;
      for (const to of [...(told?.to ?? []), ...(await this.deps.movedTo(from.id))]) {
        if (!this.going.has(to) && (await standsAt(to))) return true;
      }
      if (!told?.from) return false;
      from = told.from === "hers" ? undefined : told.from;
    }
    // It was made by her, and nobody had it before.
    return from === undefined;
  }

  private mayLinkGo(place: Place): Verdict {
    const text = place.now?.text;
    let because: KeptBecause | undefined;
    for (const old of this.plan.lost) {
      if (old.before?.kind === "link" && old.before.text === text) because ??= whyNotBack(old);
    }
    if (because) return { because };
    for (const put of this.pending.values()) {
      if (put.kind === "link" && put.text === text && put.was !== place) return "wait";
    }
    return "go";
  }

  /** Whether `old` stands as it was before, and is not the very file that is to go. */
  private standsApart(old: Place, going: Look): boolean {
    const stood = this.standing.get(old);
    if (!stood) return false;
    const now = lookAt(old.path);
    return (
      now !== null &&
      now.ino === stood.ino &&
      now.size === stood.size &&
      now.mtimeNs === stood.mtimeNs &&
      !sameEntryAs(now, going)
    );
  }

  /** What came back reaches the disk before anything that may be the only other one goes. */
  private async settle(): Promise<void> {
    const folders = new Set([...this.done].map((path) => dirname(path)));
    await inTurns([...folders], (folder) =>
      syncFolder(folder, this.deps.platform).catch(() => undefined),
    );
  }

  private async takeAway(): Promise<void> {
    const folders: string[] = [];
    for (const place of this.plan.goes) {
      if (place.now?.look.kind === "folder") folders.push(place.path);
      else await this.takeOne(place, place.path);
    }
    // What made room, now that all is back that can be.
    for (const [place, moved] of this.moved) if (moved) await this.takeOne(place, moved.at);
    for (const path of folders.sort((a, b) => b.length - a.length)) {
      await this.step();
      await this.folderGoes(path);
    }
  }

  private async takeOne(place: Place, path: string): Promise<void> {
    await this.step();
    try {
      const verdict = await this.mayGo(place);
      if (typeof verdict === "string") {
        await removeAsSeen(path, this.seen(place), this.deps.platform);
        if (path === place.path) this.isGone(path);
        else this.moved.set(place, null);
        this.done.add(place.path);
      } else if (path !== place.path) this.doubted.set(place, verdict.because);
      else if (place.asideOf !== undefined && place.now) {
        this.doubted.set(place, verdict.because);
        this.moved.set(place, { at: path, look: place.now.look });
      } else this.leave(path, KEPT[verdict.because], "kept", verdict.because);
    } catch (error) {
      this.failed(place.path, error);
    }
  }

  /** What was set aside and could go no further goes back, or gets a name he can see. */
  private async rescue(): Promise<void> {
    for (const [place, moved] of this.moved) {
      if (!moved) continue;
      const old = place.asideOf ?? place.path;
      const free = lookAt(old) === null && lookAt(dirname(old)) !== null;
      const to = free ? old : nameBeside(old);
      const because = this.doubted.get(place) ?? "taken";
      try {
        await moveAsSeen(moved.at, to, this.seen(place), NOTHING, this.deps.platform);
        this.moved.set(place, null);
        this.leave(to, KEPT[because], "kept", because, free ? undefined : old);
      } catch (error) {
        this.failed(moved.at, error);
      }
    }
  }

  /** What was in a folder that something goes back in the place of went with it. */
  private isGone(path: string): void {
    if (this.replaced.has(path)) return;
    if (this.replaced.size > 0) {
      for (const folder of foldersOf(path)) if (this.replaced.has(folder)) return;
    }
    this.removed.push(path);
  }

  private async folderGoes(path: string): Promise<boolean> {
    try {
      const remove = this.deps.removeFolder ?? ((at) => removeFolder(at, this.deps.platform));
      await remove(path);
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT") {
        const said = [...this.left, ...this.plan.left].some(
          (one) => one.path === path || [...foldersOf(one.path)].includes(path),
        );
        if (said) return false;
        if (code === "ENOTEMPTY" || code === "EEXIST") {
          this.leave(path, "The new folder has something else in it now; preserved.", "holdsHis");
        } else {
          const what = error instanceof Error ? error.message : String(error);
          this.leave(path, `The new folder could not be removed (${what}).`, "unsafe");
        }
        return false;
      }
    }
    this.isGone(path);
    this.done.add(path);
    return true;
  }

  /** What goes back to a place where a folder of hers stood, now that nothing is in it. */
  private async placeLate(): Promise<void> {
    for (const put of this.plan.puts) {
      const made = this.ready.get(put.was);
      if (made === undefined || put.was.now?.look.kind !== "folder") continue;
      try {
        await removeFolder(put.path, this.deps.platform);
        await this.place(put, NOTHING);
      } catch (error) {
        if (!put.from) await rm(made, { force: true }).catch(() => undefined);
        if (errorCode(error) === "ENOTEMPTY" || errorCode(error) === "EEXIST") {
          this.leave(put.path, "The new folder in its place has something else in it.", "changed");
        } else this.failed(put.path, error);
      }
    }
  }

  private async giveMarks(): Promise<void> {
    // Where one that was closed stays, it is as closed as it was: also where it was moved back.
    for (const [path, mode] of [...this.underWay.opened].reverse()) {
      const at = this.whereNow(path);
      if (lookAt(at)?.kind === "folder") await this.marks(at, { mode });
    }
    await inTurns(
      this.plan.marks.filter(({ folder }) => !folder),
      async ({ path, marks }) => {
        await this.step(0);
        await this.giveMark(path, marks, true);
      },
    );
    const filled = new Set<string>();
    for (const path of this.restored) {
      await this.breathe();
      for (const folder of foldersOf(path)) filled.add(folder);
    }
    const folders = [
      ...this.plan.puts
        .filter(({ path, kind }) => kind === "folder" && this.done.has(path))
        .map(({ path, marks: { mode, owner } }) => ({ path, marks: { mode, owner } })),
      ...this.plan.marks.filter(({ folder }) => folder).map(({ path, marks }) => ({ path, marks })),
    ];
    for (const { path, marks } of folders.sort((a, b) => b.path.length - a.path.length)) {
      const counts = !filled.has(path);
      await this.giveMark(path, marks, counts);
      if (counts) for (const folder of foldersOf(path)) filled.add(folder);
    }
  }

  private whereNow(path: string): string {
    for (const { path: to, from } of this.plan.puts) {
      if (from && this.done.has(to) && (path === from.path || isBeneath(from.path, path))) {
        return to + path.slice(from.path.length);
      }
    }
    return path;
  }

  private async giveMark(path: string, marks: FileMarks, counts: boolean): Promise<void> {
    const place = this.plan.places.get(path);
    const seen = place && (this.standing.get(place) ?? place.now?.look);
    const found = lookAt(path);
    // An old date on what he just wrote into it would hide that from him and his backups.
    if (seen?.kind === "file" && found?.kind === "file" && !sameText(found, seen)) {
      return this.leave(path, "It was changed again while the undo was at work.", "changed");
    }
    try {
      const known = marks.mode !== null || marks.mtimeMs !== undefined;
      if (known && !(await setMarks(path, marks, false, this.deps.platform))) {
        this.leave(path, "It could not be given back to the one it belonged to.", "owner");
      } else if (counts) this.restored.add(path);
      this.done.add(path);
      const look = place && this.standing.has(place) ? lookAt(path) : null;
      if (place && look) this.standing.set(place, look);
    } catch (error) {
      this.failed(path, error);
    }
  }
}

/** What she left in a file, where a record says it by its content. */
function shaLeft({ after }: Place): string | undefined {
  const print = after?.print;
  return typeof print === "string" && !print.startsWith("disk ") ? print : undefined;
}

/** As far as size and date tell: a move from one name to another keeps both. */
const sameText = (a: Look, b: Look): boolean => a.size === b.size && a.mtimeNs === b.mtimeNs;

/** One file with one name, seen twice: on some disks `A` and `a` are the same entry. */
const sameEntryAs = (a: Look, b: Look): boolean =>
  a.ino === b.ino && a.dev === b.dev && a.nlink === 1;

function whyNotBack({ before, after, now }: Place): KeptBecause {
  if (after && before?.copy && after.print === before.copy.sha256) return "source";
  if (now && !after) return "taken";
  return "changed";
}

/** A second or two are the disk's own. */
const olderThan = ({ birthtimeNs, mtimeNs }: Look, createdAt: string): boolean => {
  const born = birthtimeNs > 0n && birthtimeNs < mtimeNs ? birthtimeNs : mtimeNs;
  return Number(born / 1_000_000n) < Date.parse(createdAt) - 2_000;
};

/** A free name beside `path` that shows what it is. */
function nameBeside(path: string): string {
  const end = extname(path);
  const name = basename(path, end);
  for (let count = 2; ; count += 1) {
    const at = join(dirname(path), `${name} (${count})${end}`);
    if (lookAt(at) === null) return at;
  }
}
