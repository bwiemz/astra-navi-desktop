import { join } from "node:path";
import { canonical } from "../riskRules.ts";
import {
  collectDirectoryInventory,
  lstatSafe,
  MAX_INVENTORY_ENTRIES,
  sha256File,
} from "./helpers.ts";
import type { InventoryDefaults, SnapshotRecord, SnapshotTargetEntry } from "./types.ts";

export async function captureDirAfterState(
  dirPath: string,
  snapshotRootCanonical: string,
  existingErrors: readonly { path: string; reason: string }[],
  existingInventoryTruncated: boolean,
  defaults: InventoryDefaults,
): Promise<{
  dirAfterHashes: Record<string, string>;
  dirAfterDirs: string[];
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
  return {
    dirAfterHashes,
    dirAfterDirs: inv.allDirRelPaths,
    dirInventoryTruncated,
    captureErrors: nextErrors,
    partial,
  };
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
        if (target.kind === "file" || target.kind === "missing") {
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
            });
          } else if (st.isDirectory()) {
            const dirAfter = await captureDirAfterState(
              target.path,
              snapshotRootCanonical,
              nextErrors,
              Boolean(target.dirInventoryTruncated),
              deps.inventoryDefaults,
            );
            if (dirAfter.partial) partial = true;
            updatedTargets.push({
              ...target,
              postRecorded: true,
              kindAfter: "directory",
              sha256After: null,
              dirAfterHashes: dirAfter.dirAfterHashes,
              dirAfterDirs: dirAfter.dirAfterDirs,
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
              ...(nextErrors.length > 0 ? { captureErrors: nextErrors } : {}),
            });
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
          });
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
        );
        if (dirAfter.partial) partial = true;
        updatedTargets.push({
          ...target,
          postRecorded: true,
          kindAfter: "directory",
          dirAfterHashes: dirAfter.dirAfterHashes,
          dirAfterDirs: dirAfter.dirAfterDirs,
          ...(dirAfter.dirInventoryTruncated ? { dirInventoryTruncated: true } : {}),
          ...(dirAfter.captureErrors.length > 0 ? { captureErrors: dirAfter.captureErrors } : {}),
        });
      }

      const updated: SnapshotRecord = {
        ...record,
        postChangeRecordedAt: deps.now().toISOString(),
        ...(partial ? { partial: true } : {}),
        targets: updatedTargets,
      };
      await deps.writeRecord(updated);
    return updated;
  }
