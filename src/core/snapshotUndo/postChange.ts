import { basename, join } from "node:path";
import { canonical } from "../riskRules.ts";
import {
  changedSince,
  collectDirectoryInventory,
  fingerprint,
  hasAncestorSymlink,
  linkTextAt,
  LOOKED_AT_ONCE,
  MAX_INVENTORY_ENTRIES,
  onDisk,
  sha256File,
} from "./helpers.ts";
import {
  fileOf,
  idOf,
  inoOf,
  looksAt,
  msOf,
  printOnDisk,
  settledAt,
  untouched,
  type Look,
} from "./look.ts";
import { breather, inTurns } from "./turns.ts";
import type {
  CopiedFrom,
  InventoryDefaults,
  LeftOut,
  MarksAfter,
  OmittedEntry,
  SnapshotRecord,
  SnapshotTargetEntry,
} from "./types.ts";

const marksAfter = (look: Look): MarksAfter => ({
  modeAfter: look.mode,
  ownerAfter: [look.uid, look.gid],
  mtimeMsAfter: msOf(look.mtimeNs),
  idAfter: idOf(look),
});

async function linkAfter(path: string): Promise<{ linkAfter?: string }> {
  const text = await linkTextAt(path);
  return text === null ? {} : { linkAfter: text };
}

/** Notes of what was left out of the copy whether the change may have done something to it. */
async function lookAgain(target: SnapshotTargetEntry): Promise<Partial<SnapshotTargetEntry>> {
  const { dirOmittedEntries, changedFrom } = target;
  if (!dirOmittedEntries || changedFrom === undefined) return {};
  const room = { left: LOOKED_AT_ONCE };
  const looked: OmittedEntry[] = [];
  for (const entry of dirOmittedEntries) {
    const touched = await changedSince(onDisk(entry), changedFrom, room);
    looked.push(touched === null ? entry : { ...entry, touched });
  }
  return { dirOmittedEntries: looked };
}

/** An id without which file it is of. */
const datesOf = (id: string): string => id.slice(id.indexOf(":") + 1);

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export interface RecordPostChangeDeps {
  snapshotRoot: string;
  inventoryDefaults: InventoryDefaults;
  now: () => Date;
  readRecord: () => Promise<SnapshotRecord | null>;
  writeRecord: (record: SnapshotRecord) => Promise<void>;
  platform: NodeJS.Platform;
}

/** Notes how a change left the places that were copied before it: what an undo goes by. */
export async function recordPostChangeImpl(
  deps: RecordPostChangeDeps,
): Promise<SnapshotRecord | null> {
  const record = await deps.readRecord();
  if (!record || record.undoneAt || record.putBack || record.undoing) return null;
  const lookedAt = Date.now();
  const after = new AfterLook(record, await canonical(deps.snapshotRoot), deps.inventoryDefaults);
  await after.readRecord(deps.platform);
  const targets: SnapshotTargetEntry[] = [];
  for (const target of record.targets) targets.push(await after.target(target));
  await after.readFiles();

  const newFolders: string[] = [];
  const newFolderMarks: MarksAfter[] = [];
  const folders = record.missingFolders ?? [];
  for (const [index, look] of (await looksAt(folders)).entries()) {
    if (!look || look instanceof Error || look.kind !== "folder") continue;
    newFolders.push(folders[index] ?? "");
    newFolderMarks.push(marksAfter(look));
  }
  const { leftOut: mayBeLeftOut, ...rest } = record;
  const leftOut: LeftOut[] = [];
  for (const left of mayBeLeftOut ?? []) {
    if (left.unlessPlain && (await standsPlainly(left.path, record.workspace))) continue;
    leftOut.push(left);
  }

  const updated: SnapshotRecord = {
    ...rest,
    ...(leftOut.length > 0 ? { leftOut } : {}),
    ...(newFolders.length > 0 ? { newFolders, newFolderMarks } : {}),
    postChangeRecordedAt: deps.now().toISOString(),
    lookedAt,
    ...(record.partial || after.partial ? { partial: true } : {}),
    targets,
  };
  await deps.writeRecord(updated);
  return updated;
}

/** Whether a file with one name stands at `path` and no link is on the way to it. */
async function standsPlainly(path: string, workspace: string | undefined): Promise<boolean> {
  const [look] = await looksAt([path]);
  if (!look || look instanceof Error || look.kind !== "file" || look.nlink !== 1) return false;
  return !(await hasAncestorSymlink(path, workspace));
}

/** A file whose content is still to be read. */
interface Unread {
  path: string;
  look: Look;
  note: (print: string, from: CopiedFrom | null) => void;
  failed: (reason: string) => void;
}

/** So much of the files that may have been copied is read to be sure of it; then a name does. */
const READ_OF_SOURCES = 256 * 1024 * 1024;

class AfterLook {
  partial = false;
  private readonly unread: Unread[] = [];
  /** What was in each file that is copied, by what tells it again once it was moved. */
  private readonly known = new Map<string, string>();
  private readonly knownPrints = new Set<string>();
  private readonly uncopied = new Set<string>();
  /** Of the files that were there before, by place. */
  private readonly ids = new Map<string, string>();
  private leftToRead = READ_OF_SOURCES;
  private readonly breathe = breather();

  private readonly record: SnapshotRecord;
  private readonly snapshotRootCanonical: string;
  private readonly defaults: InventoryDefaults;

  constructor(
    record: SnapshotRecord,
    snapshotRootCanonical: string,
    defaults: InventoryDefaults,
  ) {
    this.record = record;
    this.snapshotRootCanonical = snapshotRootCanonical;
    this.defaults = defaults;
  }

  /** What stood there before, by place and by file. */
  async readRecord(platform: NodeJS.Platform): Promise<void> {
    const { capturedAt, targets } = this.record;
    const twins = platform === "win32" ? await this.withTheSameDates() : null;
    const noteFile = (path: string, id: string | undefined, sha256: string | null): void => {
      if (sha256) this.knownPrints.add(sha256);
      if (id === undefined || inoOf(id) === null || !settledAt(id, capturedAt)) return;
      if (twins?.has(datesOf(id))) return;
      this.ids.set(path, id);
      if (sha256) this.known.set(fileOf(id), sha256);
      else this.uncopied.add(fileOf(id));
    };
    for (const target of targets) {
      const { path, id: own, dirPreExistingIds: ids } = target;
      if (target.kind === "file") noteFile(path, own, target.sha256Before);
      for (const { relPath, id, sha256 } of target.dirManifest ?? []) {
        noteFile(join(path, relPath), id, sha256);
        await this.breathe();
      }
      for (const [index, rel] of (target.dirPreExistingPaths ?? []).entries()) {
        if (ids?.[index]) noteFile(join(path, rel), ids[index], null);
        await this.breathe();
      }
    }
  }

  /**
   * Sizes and dates that more than one file has, of those that were there and those that may have
   * been copied. Where a copy brings the dates of its source along, as on Windows, they do not tell
   * that one was copied over the other, and both are read.
   */
  private async withTheSameDates(): Promise<ReadonlySet<string>> {
    const files = new Map<string, string>();
    const twins = new Set<string>();
    const add = (path: string, id: string | undefined): void => {
      if (id === undefined) return;
      const other = files.get(datesOf(id));
      if (other === undefined) files.set(datesOf(id), path);
      else if (other !== path) twins.add(datesOf(id));
    };
    for (const { path, id, dirManifest, dirPreExistingPaths, dirPreExistingIds } of this.record.targets) {
      add(path, id);
      for (const file of dirManifest ?? []) add(join(path, file.relPath), file.id);
      for (const [index, rel] of (dirPreExistingPaths ?? []).entries()) add(join(path, rel), dirPreExistingIds?.[index]);
      await this.breathe();
    }
    const sources = this.record.sources ?? [];
    for (const [index, look] of (await looksAt(sources)).entries()) {
      if (look && !(look instanceof Error) && look.kind === "file") add(sources[index] ?? "", idOf(look));
    }
    return twins;
  }

  async target(target: SnapshotTargetEntry): Promise<SnapshotTargetEntry> {
    const errors = [...(target.captureErrors ?? [])];
    const noted = (more: Partial<SnapshotTargetEntry>): SnapshotTargetEntry => ({
      ...target,
      postRecorded: true,
      sha256After: null,
      ...(errors.length > 0 ? { captureErrors: errors } : {}),
      ...more,
    });
    const [look] = await looksAt([target.path]);
    if (look instanceof Error) {
      this.partial = true;
      errors.push({ path: target.path, reason: look.message });
      return noted({ captureErrors: errors });
    }
    if (!look) return noted({ kindAfter: "missing" });
    switch (look.kind) {
      case "other":
        // A pipe or a device: reading it could wait for ever.
        return noted({});
      case "link":
        return noted({ kindAfter: "symlink", ...(await linkAfter(target.path)) });
      case "folder":
        return noted({
          kindAfter: "directory",
          ...marksAfter(look),
          ...(await lookAgain(target)),
          ...(await this.folder(target, errors)),
        });
      case "file":
    }
    const entry = noted({ kindAfter: "file", ...marksAfter(look) });
    this.unread.push({
      path: target.path,
      look,
      note: (print, from) => {
        entry.sha256After = print;
        if (from) entry.from = from;
      },
      failed: (reason) => {
        entry.captureErrors = [...errors, { path: target.path, reason }];
      },
    });
    return entry;
  }

  private async folder(
    before: SnapshotTargetEntry,
    errors: { path: string; reason: string }[],
  ): Promise<Partial<SnapshotTargetEntry>> {
    const { path: dirPath } = before;
    const inventory = await collectDirectoryInventory(
      dirPath,
      this.snapshotRootCanonical,
      this.defaults,
      { copyLimit: 0, byteLimit: 0, maxInventory: MAX_INVENTORY_ENTRIES },
    );
    errors.push(...inventory.captureErrors);
    const cutShort = before.dirInventoryTruncated === true || inventory.inventoryTruncated;
    if (inventory.captureErrors.length > 0 || inventory.inventoryTruncated) this.partial = true;
    const copied = new Set((before.dirManifest ?? []).map(({ relPath }) => relPath));
    const uncopied = new Set(before.dirPreExistingPaths ?? []);
    const dirAfterHashes: Record<string, string> = {};
    const dirAfterMarks: Record<string, MarksAfter> = {};
    for (const [index, rel] of inventory.allRelPaths.entries()) {
      await this.breathe();
      const look = inventory.allLooks[index];
      if (!look || look.kind !== "file") continue;
      const marks = marksAfter(look);
      dirAfterMarks[rel] = marks;
      // What stood there before and was not copied is known by its marks alone.
      if (!copied.has(rel) && (uncopied.has(rel) || before.dirInventoryTruncated === true)) continue;
      const path = join(dirPath, rel);
      this.unread.push({
        path,
        look,
        note: (print, from) => {
          dirAfterHashes[rel] = print;
          if (from) marks.from = from;
        },
        failed: (reason) => errors.push({ path, reason }),
      });
    }
    inventory.allDirRelPaths.forEach((rel, index) => {
      const look = inventory.allDirLooks[index];
      if (look) dirAfterMarks[rel] = marksAfter(look);
    });
    return {
      dirAfterHashes,
      dirAfterDirs: inventory.allDirRelPaths,
      dirAfterLinks: inventory.links,
      dirAfterOmitted: inventory.omittedEntries,
      dirAfterMarks,
      ...(cutShort ? { dirInventoryTruncated: true } : {}),
      captureErrors: errors,
    };
  }

  /** Reads what is new or was changed, and looks for the file each was copied from. */
  async readFiles(): Promise<void> {
    const found: { file: Unread; print: string }[] = [];
    await inTurns(this.unread, async (file) => {
      await this.breathe();
      const id = idOf(file.look);
      const stood = this.ids.get(file.path);
      // At its own place it may have been written into and given its old date again.
      if (stood === undefined || fileOf(stood) !== fileOf(id) || untouched(stood, id)) {
        const known = this.known.get(fileOf(id));
        if (known !== undefined) return file.note(known, null);
        // One that was only moved is told by the disk: it may be very large, and has no copy.
        if (this.uncopied.has(fileOf(id))) return file.note(printOnDisk(file.look), null);
      }
      try {
        found.push({ file, print: await fingerprint(file.path) });
      } catch (error) {
        this.partial = true;
        file.failed(messageOf(error));
      }
    });
    // What the change wrote itself is no source: it is hers, or was copied from one as well.
    const sources = await this.sources(new Set(found.map(({ file }) => file.path)));
    await inTurns(found, async ({ file, print }) => {
      const from = this.knownPrints.has(print) ? null : await this.copiedFrom(file, print, sources);
      file.note(print, from);
    });
  }

  /** The files the change may have copied, as they stand now, by size and by size and name. */
  private async sources(written: ReadonlySet<string>): Promise<Map<string, Alike>> {
    const found = new Map<string, Alike>();
    if (written.size === 0) return found;
    const paths = this.record.sources ?? [];
    const add = (path: string, look: Look | null | undefined): void => {
      if (look?.kind !== "file" || look.size === 0n || written.has(path)) return;
      const source = { path, id: idOf(look), size: Number(look.size) };
      for (const key of [String(look.size), `${look.size} ${basename(path)}`]) {
        const some = found.get(key);
        if (some) some.all.push(source);
        else found.set(key, { all: [source] });
      }
    };
    for (const [index, look] of (await looksAt(paths)).entries()) {
      const path = paths[index] ?? "";
      if (look instanceof Error) continue;
      add(path, look);
      if (look?.kind !== "folder") continue;
      const inside = await collectDirectoryInventory(
        path,
        this.snapshotRootCanonical,
        this.defaults,
        { copyLimit: 0, byteLimit: 0, maxInventory: MAX_INVENTORY_ENTRIES },
      );
      inside.allRelPaths.forEach((rel, at) => add(join(path, rel), inside.allLooks[at]));
    }
    return found;
  }

  private async copiedFrom(
    { path, look }: Unread,
    print: string,
    sources: ReadonlyMap<string, Alike>,
  ): Promise<CopiedFrom | null> {
    const named = sources.get(`${look.size} ${basename(path)}`);
    const any = sources.get(String(look.size));
    const read = !print.startsWith("disk ");
    const prints = named && read ? await this.printsOf(named) : null;
    // Of one that is too large to be read, its size and its name say it.
    const source =
      (read ? (prints?.get(print) ?? prints?.get(null)) : named?.all[0]) ??
      (any && read ? (await this.printsOf(any)).get(print) : undefined);
    return source ? { path: source.path, id: source.id } : null;
  }

  /** The files by their content, each read once; one that is not read any more is under null. */
  private printsOf(alike: Alike): Promise<ReadonlyMap<string | null, Source>> {
    return (alike.prints ??= (async () => {
      const prints = new Map<string | null, Source>();
      await inTurns(alike.all, async (source) => {
        if (source.sha256 === undefined && source.size <= this.leftToRead) {
          this.leftToRead -= source.size;
          source.sha256 = sha256File(source.path).catch(() => undefined);
        }
        const print = source.sha256 === undefined ? null : await source.sha256;
        if (print !== undefined && !prints.has(print)) prints.set(print, source);
      });
      return prints;
    })());
  }
}

/** Files that one may have been copied from. */
interface Alike {
  all: Source[];
  prints?: Promise<ReadonlyMap<string | null, Source>>;
}

interface Source {
  path: string;
  id: string;
  size: number;
  /** Undefined where it could not be read. */
  sha256?: Promise<string | undefined>;
}

