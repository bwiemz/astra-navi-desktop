import type { Stats } from "node:fs";
import { join } from "node:path";
import { canonical } from "../riskRules.ts";
import {
  changedSince,
  collectDirectoryInventory,
  fingerprint,
  hasAncestorSymlink,
  linkTextAt,
  LOOKED_AT_ONCE,
  lstatSafe,
  MAX_INVENTORY_ENTRIES,
  modeOf,
  onDisk,
} from "./helpers.ts";
import type {
  InventoryDefaults,
  LeftOut,
  MarksAfter,
  OmittedEntry,
  SnapshotDirLink,
  SnapshotRecord,
  SnapshotTargetEntry,
} from "./types.ts";

export async function captureDirAfterState(
  dirPath: string,
  snapshotRootCanonical: string,
  existingErrors: readonly { path: string; reason: string }[],
  existingInventoryTruncated: boolean,
  defaults: InventoryDefaults,
  before: SnapshotTargetEntry,
): Promise<{
  dirAfterHashes: Record<string, string>;
  dirAfterDirs: string[];
  dirAfterLinks: SnapshotDirLink[];
  dirAfterOmitted: OmittedEntry[];
  dirAfterMarks: Record<string, MarksAfter>;
  dirInventoryTruncated: boolean;
  captureErrors: { path: string; reason: string }[];
  partial: boolean;
}> {
  const nextErrors = [...existingErrors];
  let partial = false;
  const inv = await collectDirectoryInventory(dirPath, snapshotRootCanonical, defaults, {
    copyLimit: 0,
    byteLimit: 0,
    maxInventory: MAX_INVENTORY_ENTRIES,
  });
  if (inv.captureErrors.length > 0) {
    nextErrors.push(...inv.captureErrors);
    partial = true;
  }
  let dirInventoryTruncated = existingInventoryTruncated;
  if (inv.inventoryTruncated) {
    dirInventoryTruncated = true;
    partial = true;
  }
  const copied = (before.dirManifest ?? []).map((entry) => entry.relPath);
  const filesBefore = new Set([...copied, ...(before.dirPreExistingPaths ?? [])]);
  const mayPutBack = new Set(copied);
  const dirAfterHashes: Record<string, string> = {};
  for (const relPath of inv.allRelPaths) {
    // What stood there before and was not copied is left as it is, whatever is in it now.
    const known = filesBefore.has(relPath) || before.dirInventoryTruncated === true;
    if (known && !mayPutBack.has(relPath)) continue;
    const absPath = join(dirPath, relPath);
    try {
      dirAfterHashes[relPath] = await fingerprint(absPath);
    } catch (err) {
      nextErrors.push({
        path: absPath,
        reason: err instanceof Error ? err.message : String(err),
      });
      partial = true;
    }
  }
  const foldersBefore = new Set(before.dirSubdirs ?? []);
  const dirAfterMarks: Record<string, MarksAfter> = {};
  for (const relPath of [
    ...copied,
    ...foldersBefore,
    ...inv.allRelPaths.filter((path) => !filesBefore.has(path)),
    ...inv.allDirRelPaths.filter((path) => !foldersBefore.has(path)),
  ]) {
    const { stat } = await lstatSafe(join(dirPath, relPath));
    if (stat && !stat.isSymbolicLink()) dirAfterMarks[relPath] = marksAfter(stat);
  }
  return {
    dirAfterMarks,
    dirAfterHashes,
    dirAfterDirs: inv.allDirRelPaths,
    dirAfterLinks: inv.links,
    dirAfterOmitted: inv.omittedEntries,
    dirInventoryTruncated,
    captureErrors: nextErrors,
    partial,
  };
}

const marksAfter = (stat: Stats): MarksAfter => ({
  modeAfter: modeOf(stat),
  ownerAfter: [stat.uid, stat.gid],
  mtimeMsAfter: stat.mtimeMs,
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

/** Whether a file with one name stands at `path` and no link is on the way to it. */
async function standsPlainly(path: string, workspace: string | undefined): Promise<boolean> {
  const { stat } = await lstatSafe(path);
  return stat?.isFile() === true && stat.nlink === 1 && !(await hasAncestorSymlink(path, workspace));
}

export interface RecordPostChangeDeps {
  snapshotRoot: string;
  inventoryDefaults: InventoryDefaults;
  now: () => Date;
  readRecord: () => Promise<SnapshotRecord | null>;
  writeRecord: (record: SnapshotRecord) => Promise<void>;
}

export async function recordPostChangeImpl(
  deps: RecordPostChangeDeps,
): Promise<SnapshotRecord | null> {
    const record = await deps.readRecord();
      if (!record) return null;
      if (record.undoneAt || record.putBack) return null;

      const snapshotRootCanonical = await canonical(deps.snapshotRoot);
      let partial = Boolean(record.partial);
      const updatedTargets: SnapshotTargetEntry[] = [];

      for (const target of record.targets) {
        const nextErrors = [...(target.captureErrors ?? [])];
        if (target.kind !== "directory") {
          const { stat: st, error: stErr } = await lstatSafe(target.path);
          if (stErr) {
            nextErrors.push({ path: target.path, reason: stErr });
            partial = true;
            updatedTargets.push({
              ...target,
              postRecorded: true,
              sha256After: null,
              captureErrors: nextErrors,
            });
            continue;
          }
          if (!st) {
            updatedTargets.push({
              ...target,
              postRecorded: true,
              kindAfter: "missing",
              sha256After: null,
            });
          } else if (st.isSymbolicLink()) {
            updatedTargets.push({
              ...target,
              postRecorded: true,
              kindAfter: "symlink",
              sha256After: null,
              ...(await linkAfter(target.path)),
            });
          } else if (st.isDirectory()) {
            const dirAfter = await captureDirAfterState(
              target.path,
              snapshotRootCanonical,
              nextErrors,
              Boolean(target.dirInventoryTruncated),
              deps.inventoryDefaults,
              target,
            );
            if (dirAfter.partial) partial = true;
            updatedTargets.push({
              ...target,
              postRecorded: true,
              kindAfter: "directory",
              sha256After: null,
              ...marksAfter(st),
              dirAfterHashes: dirAfter.dirAfterHashes,
              dirAfterDirs: dirAfter.dirAfterDirs,
              dirAfterLinks: dirAfter.dirAfterLinks,
              dirAfterOmitted: dirAfter.dirAfterOmitted,
              dirAfterMarks: dirAfter.dirAfterMarks,
              ...(dirAfter.dirInventoryTruncated ? { dirInventoryTruncated: true } : {}),
              ...(dirAfter.captureErrors.length > 0 ? { captureErrors: dirAfter.captureErrors } : {}),
            });
          } else if (st.isFile()) {
            let hash: string | null = null;
            try {
              hash = await fingerprint(target.path);
            } catch (err) {
              nextErrors.push({
                path: target.path,
                reason: err instanceof Error ? err.message : String(err),
              });
              partial = true;
            }
            updatedTargets.push({
              ...target,
              postRecorded: true,
              kindAfter: "file",
              sha256After: hash,
              ...marksAfter(st),
              ...(nextErrors.length > 0 ? { captureErrors: nextErrors } : {}),
            });
          } else {
            // A pipe or a device: reading it could wait for ever.
            updatedTargets.push({ ...target, postRecorded: true, sha256After: null });
          }
          continue;
        }

        // target.kind === "directory"
        const { stat: dirSt, error: dirErr } = await lstatSafe(target.path);
        if (dirErr) {
          nextErrors.push({ path: target.path, reason: dirErr });
          partial = true;
          updatedTargets.push({
            ...target,
            postRecorded: true,
            sha256After: null,
            captureErrors: nextErrors,
          });
          continue;
        }
        if (!dirSt) {
          updatedTargets.push({
            ...target,
            postRecorded: true,
            kindAfter: "missing",
            sha256After: null,
          });
          continue;
        }
        if (dirSt.isSymbolicLink()) {
          updatedTargets.push({
            ...target,
            postRecorded: true,
            kindAfter: "symlink",
            sha256After: null,
            ...(await linkAfter(target.path)),
          });
          continue;
        }
        if (!dirSt.isDirectory() && !dirSt.isFile()) {
          updatedTargets.push({ ...target, postRecorded: true, sha256After: null });
          continue;
        }
        if (!dirSt.isDirectory()) {
          let hash: string | null = null;
          try {
            hash = await fingerprint(target.path);
          } catch (err) {
            nextErrors.push({
              path: target.path,
              reason: err instanceof Error ? err.message : String(err),
            });
            partial = true;
          }
          updatedTargets.push({
            ...target,
            postRecorded: true,
            kindAfter: "file",
            sha256After: hash,
            ...marksAfter(dirSt),
            ...(nextErrors.length > 0 ? { captureErrors: nextErrors } : {}),
          });
          continue;
        }

        const dirAfter = await captureDirAfterState(
          target.path,
          snapshotRootCanonical,
          nextErrors,
          Boolean(target.dirInventoryTruncated),
          deps.inventoryDefaults,
          target,
        );
        if (dirAfter.partial) partial = true;
        updatedTargets.push({
          ...target,
          postRecorded: true,
          kindAfter: "directory",
          ...marksAfter(dirSt),
          ...(await lookAgain(target)),
          dirAfterHashes: dirAfter.dirAfterHashes,
          dirAfterDirs: dirAfter.dirAfterDirs,
          dirAfterLinks: dirAfter.dirAfterLinks,
          dirAfterOmitted: dirAfter.dirAfterOmitted,
          dirAfterMarks: dirAfter.dirAfterMarks,
          ...(dirAfter.dirInventoryTruncated ? { dirInventoryTruncated: true } : {}),
          ...(dirAfter.captureErrors.length > 0 ? { captureErrors: dirAfter.captureErrors } : {}),
        });
      }

      const newFolders: string[] = [];
      const newFolderMarks: MarksAfter[] = [];
      for (const folder of record.missingFolders ?? []) {
        const { stat } = await lstatSafe(folder);
        if (!stat?.isDirectory()) continue;
        newFolders.push(folder);
        newFolderMarks.push(marksAfter(stat));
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
        ...(partial ? { partial: true } : {}),
        targets: updatedTargets,
      };
      await deps.writeRecord(updated);
    return updated;
  }
