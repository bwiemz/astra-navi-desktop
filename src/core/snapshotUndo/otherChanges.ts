import { fileOf } from "./look.ts";
import type { CopiedFrom, SnapshotRecord } from "./types.ts";
import { notesOf, type After, type Before } from "./undoTree.ts";

/** What her other changes tell of a text that was at a place. */
export interface Trace {
  /** Where it came from: "hers" when she made it herself, null when no record tells. */
  from: CopiedFrom | "hers" | null;
  /** Where she moved or copied it from there. */
  to: string[];
}

interface Change {
  before: ReadonlyMap<string, Before | null>;
  after: ReadonlyMap<string, After | null>;
  /** The places that got what was at a place. */
  went: ReadonlyMap<string, string[]>;
  /** Whether all is known of what it did. */
  known: boolean;
}

/**
 * Her other changes, as an undo asks them about a file whose source is not where it was: she may
 * have moved that on since, or made it herself in the first place.
 */
export class OtherChanges {
  private changes: Promise<Change[]> | undefined;
  private readonly records: () => Promise<readonly SnapshotRecord[]>;

  constructor(records: () => Promise<readonly SnapshotRecord[]>) {
    this.records = records;
  }

  async trace(path: string, sha256: string): Promise<Trace> {
    this.changes ??= this.read();
    const changes = await this.changes;
    let from: Trace["from"] = null;
    for (const change of changes) from ??= cameFrom(change, path, sha256);
    const to = new Set<string>();
    const open = [path];
    for (let at = open.pop(); at !== undefined; at = open.pop()) {
      for (const { went } of changes) {
        for (const place of went.get(at) ?? []) {
          if (place === path || to.has(place)) continue;
          to.add(place);
          open.push(place);
        }
      }
    }
    return { from, to: [...to] };
  }

  private async read(): Promise<Change[]> {
    const changes: Change[] = [];
    for (const record of await this.records()) changes.push(await changeOf(record));
    return changes;
  }
}

/** How the text came to `path` in this change; null when it did not, or that is not known. */
function cameFrom(
  { before, after, known }: Change,
  path: string,
  sha256: string,
): CopiedFrom | "hers" | null {
  const made = after.get(path);
  // Where it had that text before, an earlier change tells where from.
  if (made?.print !== sha256 || before.get(path)?.copy?.sha256 === sha256) return null;
  if (made.marks.from) return made.marks.from;
  for (const [at, old] of before) {
    if (old?.copy?.sha256 === sha256) return { path: at, id: old.id ?? "" };
  }
  return known ? "hers" : null;
}

async function changeOf(record: SnapshotRecord): Promise<Change> {
  const { before, after } = await notesOf(record);
  const went = new Map<string, string[]>();
  const wentTo = (from: string, to: string): void => {
    if (from === to) return;
    const some = went.get(from);
    if (some) some.push(to);
    else went.set(from, [to]);
  };
  const byFile = new Map<string, string>();
  for (const [path, old] of before) {
    if (old?.kind === "file" && old.id !== undefined) byFile.set(fileOf(old.id), path);
  }
  for (const [path, made] of after) {
    if (made?.kind !== "file") continue;
    const { from, idAfter } = made.marks;
    const moved = idAfter !== undefined ? byFile.get(fileOf(idAfter)) : undefined;
    if (from) wentTo(from.path, path);
    if (moved !== undefined) wentTo(moved, path);
  }
  const known = !record.partial && !record.leftOut?.length && record.onlyFolder !== true;
  return { before, after, went, known };
}
