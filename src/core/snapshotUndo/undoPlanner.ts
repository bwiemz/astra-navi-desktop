import { dirname, isAbsolute, join, parse, posix, relative, resolve } from "node:path";
import { isDarwinRootSystemSymlink, isInside } from "../riskRules.ts";
import {
  collectDirectoryInventory,
  hasAncestorSymlink,
  hasAnySymlinkInDir,
  hasSymlinkComponent,
  lstatSafe,
  MAX_INVENTORY_ENTRIES,
  sha256File,
} from "./helpers.ts";
import type {
  InventoryDefaults,
  PlannedUndoOp,
  SnapshotRecord,
  UndoOptions,
} from "./types.ts";

export interface UndoPlanResult {
  finalPlannedOps: PlannedUndoOp[];
  effectivePreUndoPaths: string[];
  restoredPaths: string[];
  removedPaths: string[];
  skippedPaths: { path: string; reason: string }[];
  conflicts: { path: string; reason: string }[];
  hadLostOmittedEntries: boolean;
}

export async function planUndoOperations(
  record: SnapshotRecord,
  snapshotRootCanonical: string,
  inventoryDefaults: InventoryDefaults,
  options?: UndoOptions,
): Promise<UndoPlanResult> {
  const restoredPaths: string[] = [];
  const removedPaths: string[] = [];
  const skippedPaths: { path: string; reason: string }[] = [];
  const conflicts: { path: string; reason: string }[] = [];
  let hadLostOmittedEntries = false;




  const plannedOps: PlannedUndoOp[] = [];
  const preUndoPaths: string[] = [];
  const preUndoPathSet = new Set<string>();
  const blockedPaths = new Set<string>();
  const deferredMissingDirSkips: { path: string; reason: string }[] = [];
  const addPreUndoPath = (p: string): void => {
    if (!preUndoPathSet.has(p)) {
      preUndoPathSet.add(p);
      preUndoPaths.push(p);
    }
  };
  const addBlockedPath = (p: string): void => {
    blockedPaths.add(resolve(p));
  };
  const pushUniqueSkip = (path: string, reason: string): void => {
    const res = resolve(path);
    if (!skippedPaths.some((s) => resolve(s.path) === res && s.reason === reason)) {
      skippedPaths.push({ path, reason });
    }
  };
  const recordConflict = (path: string, reason: string): void => {
    const res = resolve(path);
    if (!conflicts.some((c) => resolve(c.path) === res && c.reason === reason)) {
      conflicts.push({ path, reason });
    }
    pushUniqueSkip(path, reason);
    blockedPaths.add(res);
  };

  // Planning & conflict-detection pass (no live disk mutations yet).
  for (const target of record.targets) {
    if (target.kind === "missing") {
      if (await hasAncestorSymlink(target.path, record.workspace)) {
        pushUniqueSkip(target.path, "Target path traverses a symbolic link; refused removal.");
        addBlockedPath(target.path);
        continue;
      }
      const { stat: cur, error: curErr } = await lstatSafe(target.path);
      if (curErr) {
        pushUniqueSkip(target.path, curErr);
        addBlockedPath(target.path);
        continue;
      }
      if (!cur) continue;
      if (cur.isSymbolicLink()) {
        pushUniqueSkip(target.path, "Target became a symlink; refused removal.");
        addBlockedPath(target.path);
        continue;
      }
      if (cur.isDirectory()) {
        deferredMissingDirSkips.push({
          path: target.path,
          reason: "Target became a directory; refused recursive removal.",
        });
        continue;
      }
      if (target.postRecorded) {
        if (target.kindAfter !== "file" || !target.sha256After) {
          recordConflict(
            target.path,
            "Target file was created after the action; refusing destructive removal.",
          );
          continue;
        }
        const liveHash = await sha256File(target.path).catch(() => null);
        if (liveHash !== target.sha256After) {
          recordConflict(
            target.path,
            "Target file was modified externally after the action; refusing destructive removal.",
          );
          continue;
        }
      } else if (options?.allowUnverifiedPostState !== true) {
        recordConflict(
          target.path,
          "Post-action state was not recorded; refusing destructive removal of existing file.",
        );
        continue;
      }
      addPreUndoPath(target.path);
      plannedOps.push({ kind: "remove-file", path: target.path });
      continue;
    }

    if (target.kind === "file") {
      if (!target.backupRelPath) {
        pushUniqueSkip(
          target.path,
          target.captureErrors?.[0]?.reason ?? "Missing backup path from partial capture.",
        );
        addBlockedPath(target.path);
        continue;
      }
      if (await hasAncestorSymlink(target.path, record.workspace)) {
        pushUniqueSkip(target.path, "Target path traverses a symbolic link; refused overwrite.");
        addBlockedPath(target.path);
        continue;
      }
      const { stat: cur, error: curErr } = await lstatSafe(target.path);
      if (curErr) {
        pushUniqueSkip(target.path, curErr);
        addBlockedPath(target.path);
        continue;
      }
      if (cur?.isSymbolicLink()) {
        pushUniqueSkip(target.path, "Target is a symbolic link; refused overwrite.");
        addBlockedPath(target.path);
        continue;
      }
      if (target.postRecorded) {
        if (target.kindAfter === "missing") {
          if (cur) {
            recordConflict(
              target.path,
              "Target file was created externally after being deleted by the action; refusing overwrite.",
            );
            continue;
          }
        } else if (target.kindAfter === "file") {
          if (!cur || !cur.isFile()) {
            recordConflict(
              target.path,
              "Target file changed type or was deleted externally after the action; refusing overwrite.",
            );
            continue;
          }
          const liveHash = await sha256File(target.path).catch(() => null);
          if (!target.sha256After || liveHash !== target.sha256After) {
            recordConflict(
              target.path,
              "Target file was modified externally after the action (hash mismatch); refusing overwrite.",
            );
            continue;
          }
        } else if (target.kindAfter === "directory") {
          if (!cur || !cur.isDirectory()) {
            recordConflict(
              target.path,
              "Target path changed externally after the action; refusing overwrite.",
            );
            continue;
          }
          if (
            target.dirInventoryTruncated ||
            !target.dirAfterHashes ||
            (target.captureErrors && target.captureErrors.length > 0)
          ) {
            recordConflict(
              target.path,
              "Post-action replacement directory state was incomplete; refusing destructive recursive removal.",
            );
            continue;
          }
          const curInv = await collectDirectoryInventory(
            target.path,
            snapshotRootCanonical,
            inventoryDefaults,
            { copyLimit: 0, byteLimit: 0, maxInventory: MAX_INVENTORY_ENTRIES },
          );
          if (
            curInv.inventoryTruncated ||
            curInv.captureErrors.length > 0 ||
            (await hasAnySymlinkInDir(target.path))
          ) {
            recordConflict(
              target.path,
              "Replacement directory contains unverified entries or symlinks; refusing destructive recursive removal.",
            );
            continue;
          }
          const curRelSet = new Set(curInv.allRelPaths);
          let dirConflict = false;
          const recordSubConflictIfNew = (absPath: string, reason: string): void => {
            const resAbs = resolve(absPath);
            if (!conflicts.some((c) => resolve(c.path) === resAbs)) {
              recordConflict(absPath, reason);
            }
          };
          for (const relPath of curInv.allRelPaths) {
            const absPath = join(target.path, relPath);
            const afterHash = Object.hasOwn(target.dirAfterHashes, relPath)
              ? target.dirAfterHashes[relPath]
              : undefined;
            if (afterHash === undefined) {
              recordSubConflictIfNew(
                absPath,
                "File was created inside replacement directory after the action; preserved without deletion.",
              );
              dirConflict = true;
              continue;
            }
            const liveHash = await sha256File(absPath).catch(() => null);
            if (liveHash !== afterHash) {
              recordSubConflictIfNew(
                absPath,
                "File inside replacement directory was modified externally after the action; preserved without deletion.",
              );
              dirConflict = true;
            }
          }
          for (const relPath of Object.keys(target.dirAfterHashes)) {
            if (!curRelSet.has(relPath)) {
              recordSubConflictIfNew(
                join(target.path, relPath),
                "File inside replacement directory was deleted externally after the action; refusing destructive recursive removal.",
              );
              dirConflict = true;
            }
          }
          if (target.dirAfterDirs) {
            const curDirSet = new Set(curInv.allDirRelPaths);
            const afterDirSet = new Set(target.dirAfterDirs);
            for (const relDir of curInv.allDirRelPaths) {
              if (!afterDirSet.has(relDir)) {
                recordSubConflictIfNew(
                  join(target.path, relDir),
                  "Subdirectory was created inside replacement directory after the action; preserved without deletion.",
                );
                dirConflict = true;
              }
            }
            for (const relDir of target.dirAfterDirs) {
              if (!curDirSet.has(relDir)) {
                recordSubConflictIfNew(
                  join(target.path, relDir),
                  "Subdirectory inside replacement directory was deleted externally after the action; refusing destructive recursive removal.",
                );
                dirConflict = true;
              }
            }
          }
          if (dirConflict) {
            addBlockedPath(target.path);
            continue;
          }
        } else {
          recordConflict(
            target.path,
            "Target post-action state could not be verified; refusing overwrite.",
          );
          continue;
        }
      } else if (options?.allowUnverifiedPostState !== true && cur) {
        if (!cur.isFile()) {
          recordConflict(
            target.path,
            "Post-action state was not recorded; refusing overwrite of replaced path.",
          );
          continue;
        }
        const liveHash = await sha256File(target.path).catch(() => null);
        if (!target.sha256Before || liveHash !== target.sha256Before) {
          recordConflict(
            target.path,
            "Post-action state was not recorded; refusing overwrite of modified file.",
          );
          continue;
        }
      }
      addPreUndoPath(target.path);
      plannedOps.push({ kind: "restore-file", target, curIsDir: Boolean(cur?.isDirectory()) });
      continue;
    }

    if (target.kind === "directory") {
      if (await hasAncestorSymlink(target.path, record.workspace)) {
        pushUniqueSkip(
          target.path,
          "Target directory path traverses a symbolic link; refused overwrite.",
        );
        addBlockedPath(target.path);
        continue;
      }
      const { stat: dirInfo, error: dirErr } = await lstatSafe(target.path);
      if (dirErr) {
        pushUniqueSkip(target.path, dirErr);
        addBlockedPath(target.path);
        continue;
      }
      if (dirInfo?.isSymbolicLink()) {
        pushUniqueSkip(
          target.path,
          "Target directory became a symbolic link; refused overwrite.",
        );
        addBlockedPath(target.path);
        continue;
      }
      if (target.postRecorded) {
        if (target.kindAfter === "missing" && dirInfo) {
          recordConflict(
            target.path,
            "Target directory was recreated externally after the action; refusing overwrite.",
          );
          continue;
        }
        if (target.kindAfter === "symlink") {
          recordConflict(
            target.path,
            "Target directory post-action state was a symlink; refusing overwrite.",
          );
          continue;
        }
        if (target.kindAfter === "file") {
          const liveHash = dirInfo?.isFile()
            ? await sha256File(target.path).catch(() => null)
            : null;
          if (!dirInfo?.isFile() || !target.sha256After || liveHash !== target.sha256After) {
            recordConflict(
              target.path,
              "Target path was modified externally after the action; refusing overwrite.",
            );
            continue;
          }
        }
      } else if (options?.allowUnverifiedPostState !== true && dirInfo && !dirInfo.isDirectory()) {
        recordConflict(
          target.path,
          "Post-action state was not recorded; refusing removal of non-directory replacement.",
        );
        continue;
      }

      const removeNonDir = Boolean(dirInfo && !dirInfo.isDirectory());
      const mkdirNeeded = !dirInfo || !dirInfo.isDirectory();
      if (removeNonDir) {
        addPreUndoPath(target.path);
      }
      if (removeNonDir || mkdirNeeded) {
        plannedOps.push({
          kind: "prepare-dir",
          path: target.path,
          removeNonDir,
          mkdirNeeded,
        });
      }

      // Report entries that were omitted from capture (symlinks, ignored dirs such as .git / node_modules)
      // ONLY when they are actually missing/lost on disk during undo.
      for (const omitted of target.dirOmittedEntries ?? []) {
        const { stat: curOmitted } = await lstatSafe(omitted.path);
        if (!curOmitted) {
          hadLostOmittedEntries = true;
          pushUniqueSkip(omitted.path, omitted.reason);
        }
      }

      const expectedByRel = new Map(
        (target.dirManifest ?? []).map((entry) => [entry.relPath, entry]),
      );

      // Evaluate files added inside the directory after the snapshot.
      if (
        target.dirInventoryTruncated ||
        (target.dirTruncated && !target.dirPreExistingPaths)
      ) {
        pushUniqueSkip(
          target.path,
          "Directory capture was truncated without full inventory; skipped deleting added files to protect pre-existing files.",
        );
      } else if (dirInfo?.isDirectory()) {
        const knownPreExisting = new Set<string>([
          ...expectedByRel.keys(),
          ...(target.dirPreExistingPaths ?? []),
        ]);
        const curInv = await collectDirectoryInventory(
          target.path,
          snapshotRootCanonical,
          inventoryDefaults,
          { copyLimit: 0, byteLimit: 0, maxInventory: MAX_INVENTORY_ENTRIES },
        );
        if (curInv.captureErrors.length > 0) {
          for (const err of curInv.captureErrors) {
            pushUniqueSkip(err.path, err.reason);
            addBlockedPath(err.path);
          }
        }
        for (const relPath of curInv.allRelPaths) {
          if (!knownPreExisting.has(relPath)) {
            const absPath = join(target.path, relPath);
            if (target.postRecorded) {
              const afterHash =
                target.dirAfterHashes && Object.hasOwn(target.dirAfterHashes, relPath)
                  ? target.dirAfterHashes[relPath]
                  : undefined;
              if (afterHash === undefined) {
                // File was created AFTER the action (e.g. new-chapter.md): NEVER delete.
                recordConflict(
                  absPath,
                  "File was created after the action; preserved without deletion.",
                );
                continue;
              }
              const liveHash = await sha256File(absPath).catch(() => null);
              if (liveHash !== afterHash) {
                recordConflict(
                  absPath,
                  "File created during action was modified externally afterward; preserved without deletion.",
                );
                continue;
              }
            } else if (options?.allowUnverifiedPostState !== true) {
              recordConflict(
                absPath,
                "Post-action state was not recorded; preserving added file without deletion.",
              );
              continue;
            }
            addPreUndoPath(absPath);
            plannedOps.push({ kind: "remove-file", path: absPath });
          }
        }
      }

      // Plan restoration for all files captured in dirManifest.
      for (const item of target.dirManifest ?? []) {
        const dstPath = join(target.path, item.relPath);
        if (await hasSymlinkComponent(target.path, item.relPath)) {
          pushUniqueSkip(
            dstPath,
            "Destination path traverses a symbolic link; refused overwrite.",
          );
          addBlockedPath(dstPath);
          continue;
        }
        const { stat: cur, error: curErr } = await lstatSafe(dstPath);
        if (curErr) {
          pushUniqueSkip(dstPath, curErr);
          addBlockedPath(dstPath);
          continue;
        }
        if (cur?.isSymbolicLink()) {
          pushUniqueSkip(dstPath, "Destination is a symbolic link; refused overwrite.");
          addBlockedPath(dstPath);
          continue;
        }
        if (cur?.isDirectory()) {
          const resDstPath = resolve(dstPath);
          const owningFileTarget = record.targets.find(
            (t) =>
              t.kind === "file" &&
              resolve(t.path) === resDstPath &&
              Boolean(t.backupRelPath) &&
              !(t.captureErrors && t.captureErrors.length > 0) &&
              (!t.postRecorded || t.kindAfter === "directory"),
          );
          if (owningFileTarget) {
            continue;
          }
        }
        if (target.postRecorded) {
          const afterHash =
            target.dirAfterHashes && Object.hasOwn(target.dirAfterHashes, item.relPath)
              ? target.dirAfterHashes[item.relPath]
              : undefined;
          if (afterHash === undefined) {
            if (cur) {
              if (!cur.isDirectory()) {
                recordConflict(
                  dstPath,
                  "File was recreated externally after the action; refusing overwrite.",
                );
                continue;
              }
              if (
                target.dirInventoryTruncated ||
                !target.dirAfterHashes ||
                (target.captureErrors && target.captureErrors.length > 0)
              ) {
                recordConflict(
                  dstPath,
                  "Post-action replacement directory state was incomplete; refusing destructive recursive removal.",
                );
                continue;
              }
              const prefix = `${item.relPath}/`;
              const hadPostActionSubdir = target.dirAfterDirs
                ? target.dirAfterDirs.includes(item.relPath)
                : Object.keys(target.dirAfterHashes).some((k) => k.startsWith(prefix));
              if (!hadPostActionSubdir) {
                recordConflict(
                  dstPath,
                  "Directory was created externally after the action; refusing overwrite.",
                );
                continue;
              }
              const curInv = await collectDirectoryInventory(
                dstPath,
                snapshotRootCanonical,
                inventoryDefaults,
                { copyLimit: 0, byteLimit: 0, maxInventory: MAX_INVENTORY_ENTRIES },
              );
              if (
                curInv.inventoryTruncated ||
                curInv.captureErrors.length > 0 ||
                (await hasAnySymlinkInDir(dstPath))
              ) {
                recordConflict(
                  dstPath,
                  "Replacement directory contains unverified entries or symlinks; refusing destructive recursive removal.",
                );
                continue;
              }
              const curRelSet = new Set(curInv.allRelPaths);
              let dirConflict = false;
              const recordSubConflictIfNew = (absPath: string, reason: string): void => {
                const resAbs = resolve(absPath);
                if (!conflicts.some((c) => resolve(c.path) === resAbs)) {
                  recordConflict(absPath, reason);
                }
              };
              for (const subRel of curInv.allRelPaths) {
                const parentRel = posix.join(item.relPath, subRel);
                const absPath = join(dstPath, subRel);
                const subAfterHash = Object.hasOwn(target.dirAfterHashes, parentRel)
                  ? target.dirAfterHashes[parentRel]
                  : undefined;
                if (subAfterHash === undefined) {
                  recordSubConflictIfNew(
                    absPath,
                    "File was created inside replacement directory after the action; preserved without deletion.",
                  );
                  dirConflict = true;
                  continue;
                }
                const liveHash = await sha256File(absPath).catch(() => null);
                if (liveHash !== subAfterHash) {
                  recordSubConflictIfNew(
                    absPath,
                    "File inside replacement directory was modified externally after the action; preserved without deletion.",
                  );
                  dirConflict = true;
                }
              }
              for (const parentRel of Object.keys(target.dirAfterHashes)) {
                if (!parentRel.startsWith(prefix)) continue;
                const subRel = parentRel.slice(prefix.length);
                if (!curRelSet.has(subRel)) {
                  recordSubConflictIfNew(
                    join(dstPath, subRel),
                    "File inside replacement directory was deleted externally after the action; refusing destructive recursive removal.",
                  );
                  dirConflict = true;
                }
              }
              if (target.dirAfterDirs) {
                const curDirSet = new Set(curInv.allDirRelPaths);
                const afterDirSet = new Set(target.dirAfterDirs);
                for (const subDirRel of curInv.allDirRelPaths) {
                  const parentDirRel = posix.join(item.relPath, subDirRel);
                  if (!afterDirSet.has(parentDirRel)) {
                    recordSubConflictIfNew(
                      join(dstPath, subDirRel),
                      "Subdirectory was created inside replacement directory after the action; preserved without deletion.",
                    );
                    dirConflict = true;
                  }
                }
                for (const parentDirRel of target.dirAfterDirs) {
                  if (!parentDirRel.startsWith(prefix)) continue;
                  const subDirRel = parentDirRel.slice(prefix.length);
                  if (!curDirSet.has(subDirRel)) {
                    recordSubConflictIfNew(
                      join(dstPath, subDirRel),
                      "Subdirectory inside replacement directory was deleted externally after the action; refusing destructive recursive removal.",
                    );
                    dirConflict = true;
                  }
                }
              }
              if (dirConflict) {
                addBlockedPath(dstPath);
                continue;
              }
            }
          } else {
            if (!cur || !cur.isFile()) {
              recordConflict(
                dstPath,
                "File changed type or was deleted externally after the action; refusing overwrite.",
              );
              continue;
            }
            const liveHash = await sha256File(dstPath).catch(() => null);
            if (liveHash !== afterHash) {
              recordConflict(
                dstPath,
                "File was modified externally after the action (hash mismatch); refusing overwrite.",
              );
              continue;
            }
          }
        } else if (options?.allowUnverifiedPostState !== true && cur) {
          if (!cur.isFile()) {
            recordConflict(
              dstPath,
              "Post-action state was not recorded; refusing overwrite of replaced path.",
            );
            continue;
          }
          const liveHash = await sha256File(dstPath).catch(() => null);
          if (liveHash !== item.sha256) {
            recordConflict(
              dstPath,
              "Post-action state was not recorded; refusing overwrite of modified file.",
            );
            continue;
          }
        }
        if (!removeNonDir) {
          addPreUndoPath(dstPath);
        }
        plannedOps.push({
          kind: "restore-dir-item",
          targetDir: target.path,
          item,
          dstPath,
          curIsDir: Boolean(cur?.isDirectory()),
        });
      }

      // Plan restoration of captured subdirectories (including empty folders) after
      // dirManifest so post-action file<->dir replacements are already resolved safely.
      for (const relSubdir of target.dirSubdirs ?? []) {
        if (
          !relSubdir ||
          relSubdir.includes("\0") ||
          isAbsolute(relSubdir) ||
          relSubdir.split(/[/\\]/).some((part) => part === "..")
        ) {
          continue;
        }
        const subAbs = join(target.path, relSubdir);
        if (!isInside(subAbs, target.path)) continue;
        const resSub = resolve(subAbs);
        if (
          plannedOps.some((op) => op.kind === "prepare-dir" && resolve(op.path) === resSub) ||
          conflicts.some((c) => resolve(c.path) === resSub) ||
          blockedPaths.has(resSub)
        ) {
          continue;
        }
        if (await hasSymlinkComponent(target.path, relSubdir)) {
          pushUniqueSkip(subAbs, "Subdirectory path traverses a symbolic link; refused creation.");
          addBlockedPath(subAbs);
          continue;
        }
        const { stat: subCur, error: subErr } = await lstatSafe(subAbs);
        if (subErr) {
          pushUniqueSkip(subAbs, subErr);
          addBlockedPath(subAbs);
          continue;
        }
        if (subCur?.isSymbolicLink()) {
          pushUniqueSkip(subAbs, "Subdirectory became a symbolic link; refused creation.");
          addBlockedPath(subAbs);
          continue;
        }
        if (subCur && !subCur.isDirectory()) {
          if (
            target.postRecorded &&
            target.dirAfterHashes &&
            Object.hasOwn(target.dirAfterHashes, relSubdir)
          ) {
            const liveHash = await sha256File(subAbs).catch(() => null);
            if (liveHash === target.dirAfterHashes[relSubdir]) {
              addPreUndoPath(subAbs);
              plannedOps.push({
                kind: "prepare-dir",
                path: subAbs,
                removeNonDir: true,
                mkdirNeeded: true,
              });
              continue;
            }
          }
          recordConflict(
            subAbs,
            "A file exists where a captured subdirectory belongs; refusing overwrite.",
          );
          continue;
        }
        if (!subCur) {
          plannedOps.push({
            kind: "prepare-dir",
            path: subAbs,
            removeNonDir: false,
            mkdirNeeded: true,
          });
        }
      }
    }
  }

  // Deduplicate overlapping operations before conflict-ancestor and intermediate-component filtering.
  const dedupedPrepareDirs = new Map<string, Extract<PlannedUndoOp, { kind: "prepare-dir" }>>();
  const dedupedDirItems = new Map<string, Extract<PlannedUndoOp, { kind: "restore-dir-item" }>>();
  const dedupedRestoreFiles = new Map<string, Extract<PlannedUndoOp, { kind: "restore-file" }>>();
  const dedupedRemoveFiles = new Map<string, Extract<PlannedUndoOp, { kind: "remove-file" }>>();

  for (const op of plannedOps) {
    if (op.kind === "prepare-dir") {
      const res = resolve(op.path);
      const existing = dedupedPrepareDirs.get(res);
      if (existing) {
        existing.removeNonDir = existing.removeNonDir || op.removeNonDir;
        existing.mkdirNeeded = existing.mkdirNeeded || op.mkdirNeeded;
      } else {
        dedupedPrepareDirs.set(res, { ...op });
      }
    } else if (op.kind === "restore-dir-item") {
      const resDst = resolve(op.dstPath);
      const existing = dedupedDirItems.get(resDst);
      if (!existing) {
        dedupedDirItems.set(resDst, op);
      } else {
        // Prefer deepest (most specific) targetDir deterministically across nested directory targets.
        const existingLen = resolve(existing.targetDir).length;
        const nextLen = resolve(op.targetDir).length;
        if (
          nextLen > existingLen ||
          (nextLen === existingLen && resolve(op.targetDir) < resolve(existing.targetDir))
        ) {
          dedupedDirItems.set(resDst, op);
        }
      }
    } else if (op.kind === "restore-file") {
      const res = resolve(op.target.path);
      if (!dedupedRestoreFiles.has(res)) {
        dedupedRestoreFiles.set(res, op);
      }
    } else if (op.kind === "remove-file") {
      const res = resolve(op.path);
      if (!dedupedRemoveFiles.has(res)) {
        dedupedRemoveFiles.set(res, op);
      }
    }
  }

  const dedupedPlannedOps: PlannedUndoOp[] = [
    ...dedupedPrepareDirs.values(),
    ...[...dedupedRemoveFiles.entries()]
      .filter(([res]) => !dedupedPrepareDirs.has(res))
      .map(([, op]) => op),
    ...[...dedupedRestoreFiles.entries()]
      .filter(([res]) => !dedupedDirItems.has(res))
      .map(([, op]) => op),
    ...dedupedDirItems.values(),
  ];

  const opPrimaryPath = (op: PlannedUndoOp): string => {
    switch (op.kind) {
      case "prepare-dir":
      case "remove-file":
        return op.path;
      case "restore-file":
        return op.target.path;
      case "restore-dir-item":
        return op.dstPath;
    }
  };

  const findBlockedAncestor = (resPath: string): string | undefined => {
    for (const anc of blockedPaths) {
      if (anc === resPath || isInside(resPath, anc)) {
        return anc;
      }
    }
    return undefined;
  };

  const blockedChildPaths = new Set<string>();
  const step1Ops: PlannedUndoOp[] = [];
  for (const op of dedupedPlannedOps) {
    const opPath = opPrimaryPath(op);
    const resOpPath = resolve(opPath);
    let blockedAnc = findBlockedAncestor(resOpPath);
    if (!blockedAnc && op.kind === "restore-dir-item") {
      blockedAnc = findBlockedAncestor(resolve(op.targetDir));
    }
    if (blockedAnc) {
      blockedChildPaths.add(resOpPath);
      if (blockedAnc !== resOpPath) {
        pushUniqueSkip(
          opPath,
          "Ancestor directory could not be restored; skipped child restoration.",
        );
      }
      continue;
    }
    step1Ops.push(op);
  }

  const scheduledRemovalSet = new Set<string>();
  for (const op of step1Ops) {
    if (op.kind === "remove-file") {
      scheduledRemovalSet.add(resolve(op.path));
    } else if (op.kind === "prepare-dir" && op.removeNonDir) {
      scheduledRemovalSet.add(resolve(op.path));
    }
  }

  const wsResolved = record.workspace ? resolve(record.workspace) : null;
  const checkIntermediateDirs = async (
    dirToCheck: string,
  ): Promise<
    | { ok: true }
    | { ok: false; kind: "conflict" | "symlink" | "error"; blockingPath: string; reason: string }
  > => {
    const resolvedDir = resolve(dirToCheck);
    const useWsBase =
      wsResolved !== null && (resolvedDir === wsResolved || isInside(resolvedDir, wsResolved));
    const base = useWsBase ? wsResolved : parse(resolvedDir).root;

    const checkOneComponent = async (
      cur: string,
    ): Promise<
      | "dir"
      | "missing"
      | { kind: "conflict" | "symlink" | "error"; blockingPath: string; reason: string }
    > => {
      const resCur = resolve(cur);
      if (blockedPaths.has(resCur)) {
        return {
          kind: "conflict",
          blockingPath: resCur,
          reason:
            "Intermediate directory path is blocked by an unresolved conflict; refusing overwrite.",
        };
      }
      const { stat: st, error: stErr } = await lstatSafe(resCur);
      if (stErr) {
        return { kind: "error", blockingPath: resCur, reason: stErr };
      }
      if (!st) {
        return "missing";
      }
      if (st.isDirectory()) {
        return "dir";
      }
      if (st.isSymbolicLink()) {
        if (await isDarwinRootSystemSymlink(resCur)) {
          return "dir";
        }
        return {
          kind: "symlink",
          blockingPath: resCur,
          reason: "Intermediate directory path traverses a symbolic link; refused overwrite.",
        };
      }
      if (scheduledRemovalSet.has(resCur)) {
        return "dir";
      }
      return {
        kind: "conflict",
        blockingPath: resCur,
        reason:
          "Intermediate directory path is an existing non-directory file not scheduled for removal; refusing overwrite.",
      };
    };

    if (useWsBase) {
      const baseCheck = await checkOneComponent(base);
      if (baseCheck === "missing") return { ok: true };
      if (baseCheck !== "dir") return { ok: false, ...baseCheck };
    }

    const rel = relative(base, resolvedDir);
    if (!rel || rel === ".") {
      return { ok: true };
    }
    let cur = base;
    for (const part of rel.split(/[/\\]/)) {
      if (!part || part === ".") continue;
      cur = join(cur, part);
      const res = await checkOneComponent(cur);
      if (res === "missing") {
        return { ok: true };
      }
      if (res !== "dir") {
        return { ok: false, ...res };
      }
    }
    return { ok: true };
  };

  const finalPlannedOps: PlannedUndoOp[] = [];
  for (const op of step1Ops) {
    if (op.kind === "prepare-dir" || op.kind === "restore-file" || op.kind === "restore-dir-item") {
      const opPath = opPrimaryPath(op);
      const resOpPath = resolve(opPath);
      const dirToCheck = dirname(resOpPath);
      const canSkipParentCheck =
        op.kind === "prepare-dir" &&
        (resOpPath === parse(resOpPath).root ||
          (wsResolved !== null && resOpPath === wsResolved));
      if (!canSkipParentCheck) {
        const check = await checkIntermediateDirs(dirToCheck);
        if (!check.ok) {
          blockedChildPaths.add(resOpPath);
          if (check.kind === "conflict") {
            if (!blockedPaths.has(check.blockingPath)) {
              recordConflict(check.blockingPath, check.reason);
            }
            pushUniqueSkip(
              opPath,
              "Intermediate directory path is blocked by an existing non-directory file; skipped restoration.",
            );
          } else {
            addBlockedPath(check.blockingPath);
            pushUniqueSkip(opPath, check.reason);
          }
          continue;
        }
      }
    }
    finalPlannedOps.push(op);
  }

  const opPhaseOrder = (op: PlannedUndoOp): number => {
    switch (op.kind) {
      case "remove-file":
        return 0;
      case "prepare-dir":
        return 1;
      case "restore-file":
        return 2;
      case "restore-dir-item":
        return 3;
    }
  };
  finalPlannedOps.sort((a, b) => {
    const pa = opPhaseOrder(a);
    const pb = opPhaseOrder(b);
    if (pa !== pb) return pa - pb;
    if (a.kind === "prepare-dir" && b.kind === "prepare-dir") {
      return resolve(a.path).length - resolve(b.path).length;
    }
    return 0;
  });

  const survivingDirToFileAncestors = finalPlannedOps
    .filter(
      (op): op is Extract<PlannedUndoOp, { kind: "restore-file" | "restore-dir-item" }> =>
        (op.kind === "restore-file" || op.kind === "restore-dir-item") && op.curIsDir,
    )
    .map((op) => resolve(op.kind === "restore-file" ? op.target.path : op.dstPath));
  for (const entry of deferredMissingDirSkips) {
    const resEntry = resolve(entry.path);
    const coveredByRestoreFile = survivingDirToFileAncestors.some(
      (anc) => anc === resEntry || isInside(resEntry, anc),
    );
    if (!coveredByRestoreFile) {
      pushUniqueSkip(entry.path, entry.reason);
    }
  }

  const replacedAncestors = finalPlannedOps
    .filter(
      (
        op,
      ): op is Extract<
        PlannedUndoOp,
        { kind: "restore-file" | "restore-dir-item" | "prepare-dir" | "remove-file" }
      > =>
        ((op.kind === "restore-file" || op.kind === "restore-dir-item") && op.curIsDir) ||
        (op.kind === "prepare-dir" && op.removeNonDir) ||
        op.kind === "remove-file",
    )
    .map((op) =>
      resolve(
        op.kind === "restore-file"
          ? op.target.path
          : op.kind === "restore-dir-item"
            ? op.dstPath
            : op.path,
      ),
    );
  const effectivePreUndoPaths = preUndoPaths.filter((p) => {
    const resP = resolve(p);
    if (blockedChildPaths.has(resP)) return false;
    if ([...blockedPaths].some((anc) => resP === anc || isInside(resP, anc))) {
      return false;
    }
    if (replacedAncestors.some((anc) => resP !== anc && isInside(resP, anc))) {
      return false;
    }
    return true;
  });

  return {
    finalPlannedOps,
    effectivePreUndoPaths,
    restoredPaths,
    removedPaths,
    skippedPaths,
    conflicts,
    hadLostOmittedEntries,
  };
}
