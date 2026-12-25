import type { Stats } from "node:fs";
import { readlink } from "node:fs/promises";
import { join } from "node:path";
import { canonical } from "../riskRules.ts";
import {
  collectDirectoryInventory,
  lstatSafe,
  MAX_INVENTORY_ENTRIES,
  modeOf,
  sha256File,
} from "./helpers.ts";
import type {
  InventoryDefaults,
  MarksAfter,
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
  dirAfterOmitted: string[];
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
  const dirAfterHashes: Record<string, string> = {};
  for (const relPath of inv.allRelPaths) {
    const absPath = join(dirPath, relPath);
    try {
      dirAfterHashes[relPath] = await sha256File(absPath);
    } catch (err) {
      nextErrors.push({
        path: absPath,
        reason: err instanceof Error ? err.message : String(err),
      });
      partial = true;
    }
  }
  const dirAfterMarks: Record<string, MarksAfter> = {};
  for (const relPath of [
    ...(before.dirManifest ?? []).map((entry) => entry.relPath),
    ...(before.dirSubdirs ?? []),
  ]) {
    const { stat } = await lstatSafe(join(dirPath, relPath));
    if (stat && !stat.isSymbolicLink()) dirAfterMarks[relPath] = marksAfter(stat);
  }
  return {
    dirAfterMarks,
    dirAfterHashes,
    dirAfterDirs: inv.allDirRelPaths,
    dirAfterLinks: inv.links,
    dirAfterOmitted: inv.omittedEntries.map((entry) => entry.path),
    dirInventoryTruncated,
    captureErrors: nextErrors,
    partial,
  };
}

const marksAfter = (stat: Stats): MarksAfter => ({
  modeAfter: modeOf(stat),
  mtimeMsAfter: stat.mtimeMs,
});

/** Where the link at `path` leads, as it is written; nothing when it can't be read. */
async function linkTextAt(path: string): Promise<{ linkAfter?: string }> {
  const text = await readlink(path).catch(() => null);
  return text === null ? {} : { linkAfter: text };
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
      if (record.undoneAt) return null;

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
              ...(await linkTextAt(target.path)),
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
              hash = await sha256File(target.path);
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
            ...(await linkTextAt(target.path)),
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
            hash = await sha256File(target.path);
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
      for (const folder of record.missingFolders ?? []) {
        if ((await lstatSafe(folder)).stat?.isDirectory()) newFolders.push(folder);
      }

      const updated: SnapshotRecord = {
        ...record,
        ...(newFolders.length > 0 ? { newFolders } : {}),
        postChangeRecordedAt: deps.now().toISOString(),
        ...(partial ? { partial: true } : {}),
        targets: updatedTargets,
      };
      await deps.writeRecord(updated);
    return updated;
  }
