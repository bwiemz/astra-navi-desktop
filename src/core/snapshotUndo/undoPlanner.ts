import type { Stats } from "node:fs";
import { dirname, isAbsolute, join, parse, posix, relative, resolve } from "node:path";
import { isDarwinRootSystemSymlink, isInside } from "../riskRules.ts";
import {
  changedSince,
  collectDirectoryInventory,
  type FileMarks,
  fingerprint,
  hasAncestorSymlink,
  hasAnySymlinkInDir,
  hasSymlinkComponent,
  linkTextAt,
  lstatSafe,
  marksSetSince,
  MAX_INVENTORY_ENTRIES,
  modeOf,
  onDisk,
  pathNames,
  sameMarks,
  sha256File,
} from "./helpers.ts";
import type {
  InventoryDefaults,
  FileOwner,
  LeftAlone,
  LeftWhy,
  MarksAfter,
  OmittedEntry,
  PlannedUndoOp,
  SnapshotRecord,
  SnapshotTargetEntry,
  UndoOptions,
} from "./types.ts";

export interface UndoPlanResult {
  finalPlannedOps: PlannedUndoOp[];
  effectivePreUndoPaths: string[];
  restoredPaths: string[];
  removedPaths: string[];
  skippedPaths: LeftAlone[];
  conflicts: { path: string; reason: string }[];
  hadLostOmittedEntries: boolean;
}

/** Whether the link at `path` still leads where `text` says, as it is written. */
async function stillLeadsTo(path: string, text: string | undefined): Promise<boolean> {
  return text !== undefined && (await linkTextAt(path)) === text;
}

/** How `relPath` in the folder was left by the action, as far as the record says. */
function marksAfterIn(target: SnapshotTargetEntry, relPath: string): MarksAfter {
  const after = target.dirAfterMarks ?? {};
  return (Object.hasOwn(after, relPath) ? after[relPath] : undefined) ?? {};
}

/**
 * Whether the file at `path` is still as she left it: its text, and who may open it. Rights he
 * gave it since are as much his as words he wrote into it.
 */
async function stillHers(path: string, hash: string, after: MarksAfter): Promise<boolean> {
  const { stat } = await lstatSafe(path);
  return (
    stat?.isFile() === true &&
    !marksSetSince(stat, after) &&
    (await fingerprint(path).catch(() => null)) === hash
  );
}

/** Whether a file holds just what the copy of it does. */
async function sameAsCopy(
  path: string,
  now: Stats,
  sha256: string | null,
  sizeBytes: number | null,
): Promise<boolean> {
  return (
    sha256 !== null &&
    (sizeBytes === null || now.size === sizeBytes) &&
    (await sha256File(path).catch(() => null)) === sha256
  );
}

/** False when a file with one name is now a second name of another file (`ln -f`). */
const isOwnFile = (now: Stats, inodeBefore: number | undefined): boolean =>
  now.nlink === 1 || inodeBefore === undefined || inodeBefore === now.ino;

/** The same path under another name still holds what was written into it: a file has no more. */
const OTHER_NAME = "The same file has another name elsewhere, which keeps the new text.";

/** The folder that is new after the action, or why it can't go: one entry for each such place. */
async function newFolderNow(
  target: SnapshotTargetEntry,
  snapshotRootCanonical: string,
  inventoryDefaults: InventoryDefaults,
): Promise<Extract<PlannedUndoOp, { kind: "remove-dir" }> | LeftAlone[]> {
  const { path, dirAfterHashes: files, dirAfterDirs: dirs, dirAfterLinks: links } = target;
  const unsure = [{ path, reason: "Target became a directory; refused recursive removal." }];
  if (
    !target.postRecorded ||
    target.kindAfter !== "directory" ||
    !files ||
    !dirs ||
    !links ||
    target.dirAfterOmitted?.length !== 0 ||
    target.dirInventoryTruncated ||
    (target.captureErrors && target.captureErrors.length > 0)
  ) {
    return unsure;
  }
  const now = await collectDirectoryInventory(path, snapshotRootCanonical, inventoryDefaults, {
    copyLimit: 0,
    byteLimit: 0,
    maxInventory: MAX_INVENTORY_ENTRIES,
  });
  if (now.inventoryTruncated || now.captureErrors.length > 0) return unsure;
  const since: LeftAlone[] = now.omittedEntries.map((entry) => ({
    path: entry.path,
    reason: "It was put into the new folder after the action; preserved without deletion.",
    why: "changed",
  }));
  const changed = (relPath: string, how: string): void => {
    since.push({
      path: join(path, relPath),
      reason: `In the new folder, it was ${how} after the action; preserved without deletion.`,
      why: "changed",
    });
  };
  const linkTexts = new Map(links.map((link) => [link.relPath, link.text]));
  for (const relPath of now.allRelPaths) {
    const after = Object.hasOwn(files, relPath) ? files[relPath] : undefined;
    if (after === undefined) changed(relPath, "created");
    else if (!(await stillHers(join(path, relPath), after, marksAfterIn(target, relPath)))) {
      changed(relPath, "modified");
    }
  }
  const foldersAfter = new Set(dirs);
  for (const relPath of now.allDirRelPaths) {
    if (!foldersAfter.has(relPath)) changed(relPath, "created");
  }
  for (const relPath of ["", ...dirs]) {
    const { stat } = await lstatSafe(join(path, relPath));
    const after = relPath === "" ? target : marksAfterIn(target, relPath);
    if (stat?.isDirectory() && marksSetSince(stat, after)) {
      changed(relPath, "closed or opened to others");
    }
  }
  for (const { relPath, text } of now.links) {
    if (linkTexts.get(relPath) !== text) changed(relPath, "created");
  }
  const names = [...now.allRelPaths, ...now.links.map((link) => link.relPath)];
  const there = new Set([...names, ...now.allDirRelPaths]);
  for (const relPath of [...Object.keys(files), ...linkTexts.keys(), ...dirs]) {
    if (!there.has(relPath)) changed(relPath, "deleted");
  }
  if (since.length > 0) return since;
  return { kind: "remove-dir", path, names, dirs: now.allDirRelPaths };
}

export async function planUndoOperations(
  record: SnapshotRecord,
  snapshotRootCanonical: string,
  inventoryDefaults: InventoryDefaults,
  options?: UndoOptions,
): Promise<UndoPlanResult> {
  const restoredPaths: string[] = [];
  const removedPaths: string[] = [];
  const skippedPaths: LeftAlone[] = [];
  const conflicts: { path: string; reason: string }[] = [];
  let hadLostOmittedEntries = false;
  /** A copy that does not hold everything: what she made may then be the only one left of it. */
  const incomplete = record.targets.some(
    (target) =>
      target.dirTruncated ||
      target.dirInventoryTruncated ||
      (target.captureErrors && target.captureErrors.length > 0),
  );

  const plannedOps: PlannedUndoOp[] = [];
  const preUndoPaths: string[] = [];
  const preUndoPathSet = new Set<string>();
  const blockedPaths = new Set<string>();
  const deferredMissingDirSkips: { target: string; left: LeftAlone[] }[] = [];
  /** Put back by an earlier try: whatever became of it since is his. */
  const putBack = new Set(record.putBack ?? []);
  const addPreUndoPath = (p: string): void => {
    if (!preUndoPathSet.has(p)) {
      preUndoPathSet.add(p);
      preUndoPaths.push(p);
    }
  };
  const addBlockedPath = (p: string): void => {
    blockedPaths.add(resolve(p));
  };
  const pushUniqueSkip = (path: string, reason: string, why: LeftWhy = "unsafe"): void => {
    const res = resolve(path);
    if (!skippedPaths.some((s) => resolve(s.path) === res && s.reason === reason)) {
      skippedPaths.push({ path, reason, why });
    }
  };
  const noteConflict = (path: string, reason: string, why: LeftWhy = "changed"): void => {
    const res = resolve(path);
    if (!conflicts.some((c) => resolve(c.path) === res && c.reason === reason)) {
      conflicts.push({ path, reason });
    }
    pushUniqueSkip(path, reason, why);
  };
  const recordConflict = (path: string, reason: string, why?: LeftWhy): void => {
    noteConflict(path, reason, why);
    blockedPaths.add(resolve(path));
  };
  /**
   * For what is still there with its contents as before: puts its mode, its owner and, for a
   * file, its date back if need be. What he set since stays.
   */
  const planMarks = (path: string, was: FileMarks, now: Stats, after: MarksAfter = {}): void => {
    if (putBack.has(path)) return;
    const same = sameMarks(now, was);
    if (!same && marksSetSince(now, after)) {
      noteConflict(path, "Its mode or its owner was changed after the action; left as it is.");
      return;
    }
    const dated =
      was.mtimeMs !== undefined &&
      now.mtimeMs !== was.mtimeMs &&
      now.mtimeMs === after.mtimeMsAfter;
    if (same && !dated) return;
    plannedOps.push({
      kind: "restore-marks",
      path,
      folder: now.isDirectory(),
      mode: was.mode,
      ...(was.owner ? { owner: was.owner } : {}),
      ...(dated ? { mtimeMs: was.mtimeMs } : {}),
    });
  };
  /** For a folder that is made again. */
  const planFolderMarks = (path: string, { mode, owner }: FileMarks): void => {
    if (mode === null) return;
    plannedOps.push({
      kind: "restore-marks",
      path,
      folder: true,
      mode,
      ...(owner ? { owner } : {}),
    });
  };
  /** Written into where it stood, a file has the new text under its other names too. */
  const noteOtherName = (path: string, inode: number | undefined, now: Stats | null): void => {
    if (inode !== undefined && now?.isFile() && now.nlink > 1 && now.ino === inode) {
      pushUniqueSkip(path, OTHER_NAME, "otherName");
    }
  };

  /** The rights he gave a file since, which it keeps when its text is put back; told of too. */
  const rightsSince = (
    path: string,
    was: FileMarks,
    now: Stats | null,
    after: MarksAfter,
  ): { mode: number; owner: FileOwner } | undefined => {
    if (!now?.isFile() || sameMarks(now, was) || !marksSetSince(now, after)) return undefined;
    pushUniqueSkip(path, "It keeps the rights it was given after the action.", "rights");
    return { mode: modeOf(now), owner: [now.uid, now.gid] };
  };

  // Planning & conflict-detection pass (no live disk mutations yet).
  for (const target of record.targets) {
    // Of a folder, each thing in it is asked about on its own.
    if (target.kind !== "directory" && putBack.has(target.path)) continue;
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
        if (target.kindAfter === "symlink" && (await stillLeadsTo(target.path, target.linkAfter))) {
          addPreUndoPath(target.path);
          plannedOps.push({ kind: "remove-file", path: target.path });
          continue;
        }
        pushUniqueSkip(
          target.path,
          "Target became a symlink; refused removal.",
          target.linkAfter === undefined && target.kindAfter === "symlink" ? "unsafe" : "changed",
        );
        addBlockedPath(target.path);
        continue;
      }
      if (cur.isDirectory()) {
        const folder = incomplete
          ? [
              {
                path: target.path,
                reason:
                  "The copy from before does not hold everything; the new folder was not removed.",
              },
            ]
          : await newFolderNow(target, snapshotRootCanonical, inventoryDefaults);
        if (Array.isArray(folder)) {
          deferredMissingDirSkips.push({ target: target.path, left: folder });
          continue;
        }
        addPreUndoPath(target.path);
        plannedOps.push(folder);
        continue;
      }
      if (target.postRecorded) {
        if (target.kindAfter !== "file" || !cur.isFile()) {
          recordConflict(
            target.path,
            "Target file was created after the action; refusing destructive removal.",
          );
          continue;
        }
        if (!target.sha256After) {
          // Closed to her by the action itself (`install -m 000`).
          recordConflict(
            target.path,
            "What the action put into it could not be read; refusing destructive removal.",
            "unsafe",
          );
          continue;
        }
        if (!(await stillHers(target.path, target.sha256After, target))) {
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
          "unsafe",
        );
        continue;
      }
      addPreUndoPath(target.path);
      plannedOps.push({ kind: "remove-file", path: target.path });
      continue;
    }

    if (target.kind === "symlink") {
      const { stat: cur, error: curErr } = await lstatSafe(target.path);
      const text = target.linkBefore ?? "";
      if (await stillLeadsTo(target.path, text)) continue;
      const asSheLeftIt =
        target.kindAfter === "missing"
          ? cur === null
          : target.kindAfter === "file" &&
            cur?.isFile() === true &&
            (await fingerprint(target.path).catch(() => null)) === target.sha256After;
      if (curErr || !asSheLeftIt) {
        recordConflict(target.path, curErr ?? "What stands where the link was is not known.");
        continue;
      }
      if (await hasAncestorSymlink(target.path, record.workspace)) {
        pushUniqueSkip(target.path, "Target path traverses a symbolic link; refused overwrite.");
        addBlockedPath(target.path);
        continue;
      }
      if (cur) addPreUndoPath(target.path);
      plannedOps.push({ kind: "restore-link", path: target.path, text });
      continue;
    }

    if (target.kind === "file") {
      if (!target.backupRelPath) {
        pushUniqueSkip(
          target.path,
          target.captureErrors?.[0]?.reason ?? "Missing backup path from partial capture.",
          "noCopy",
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
        if (target.kindAfter === "symlink" && (await stillLeadsTo(target.path, target.linkAfter))) {
          // The copy takes the link's place by a rename, which writes through no link.
          addPreUndoPath(target.path);
          plannedOps.push({ kind: "restore-file", target, curIsDir: false });
          continue;
        }
        pushUniqueSkip(target.path, "Target is a symbolic link; refused overwrite.");
        addBlockedPath(target.path);
        continue;
      }
      if (
        cur?.isFile() &&
        isOwnFile(cur, target.inode) &&
        (await sameAsCopy(target.path, cur, target.sha256Before, target.sizeBytes))
      ) {
        planMarks(target.path, target, cur, target);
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
          const liveHash = await fingerprint(target.path).catch(() => null);
          if (!target.sha256After || liveHash !== target.sha256After) {
            recordConflict(
              target.path,
              "Target file was modified externally after the action (hash mismatch); refusing overwrite.",
              // Closed to her by the action itself (`chmod 000`), it says nothing of a change.
              target.sha256After && liveHash !== null ? "changed" : "unsafe",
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
              "unsafe",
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
            curInv.omittedEntries.length > 0 ||
            (await hasAnySymlinkInDir(target.path))
          ) {
            recordConflict(
              target.path,
              "Replacement directory contains unverified entries or symlinks; refusing destructive recursive removal.",
              "unsafe",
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
            if (!(await stillHers(absPath, afterHash, marksAfterIn(target, relPath)))) {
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
            "unsafe",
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
        if (!(await sameAsCopy(target.path, cur, target.sha256Before, target.sizeBytes))) {
          recordConflict(
            target.path,
            "Post-action state was not recorded; refusing overwrite of modified file.",
          );
          continue;
        }
      }
      noteOtherName(target.path, target.inode, cur);
      const rights = rightsSince(target.path, target, cur, target);
      addPreUndoPath(target.path);
      plannedOps.push({
        kind: "restore-file",
        target,
        curIsDir: Boolean(cur?.isDirectory()),
        ...(rights ? { rights } : {}),
      });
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
      const herLink =
        dirInfo?.isSymbolicLink() === true &&
        target.kindAfter === "symlink" &&
        (await stillLeadsTo(target.path, target.linkAfter));
      if (dirInfo?.isSymbolicLink() && !herLink) {
        pushUniqueSkip(
          target.path,
          "Target directory became a symbolic link; refused overwrite.",
        );
        addBlockedPath(target.path);
        continue;
      }
      const back = putBack.has(target.path);
      if (back) {
        if (dirInfo && !dirInfo.isDirectory()) {
          recordConflict(target.path, "The folder that was put back is something else now.");
          continue;
        }
      } else if (target.postRecorded) {
        if (target.kindAfter === "missing" && dirInfo) {
          recordConflict(
            target.path,
            "Target directory was recreated externally after the action; refusing overwrite.",
          );
          continue;
        }
        if (target.kindAfter === "symlink" && !herLink && dirInfo) {
          recordConflict(
            target.path,
            "Target directory post-action state was a symlink; refusing overwrite.",
          );
          continue;
        }
        if (target.kindAfter === "file") {
          if (!target.sha256After || !(await stillHers(target.path, target.sha256After, target))) {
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
          "unsafe",
        );
        continue;
      }

      const removeNonDir = Boolean(dirInfo && !dirInfo.isDirectory());
      const mkdirNeeded = !back && !dirInfo?.isDirectory();
      if (dirInfo && !mkdirNeeded) planMarks(target.path, target, dirInfo, target);
      else if (!back) planFolderMarks(target.path, target);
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

      // What was left out of the copy (`.git`, `node_modules`, a pipe) is told of when it is gone
      // now, or when the action changed it. An older record only says that it was there.
      for (const omitted of target.dirOmittedEntries ?? []) {
        const there = !removeNonDir && (await lstatSafe(onDisk(omitted))).stat !== null;
        const touched =
          there &&
          target.changedFrom !== undefined &&
          (omitted.touched ??
            (await changedSince(onDisk(omitted), target.changedFrom, { left: Infinity })));
        if (there && !touched) continue;
        hadLostOmittedEntries = true;
        pushUniqueSkip(
          omitted.path,
          there ? "It may have been changed, and no copy of it was kept." : omitted.reason,
          "noCopy",
        );
      }
      const place = (entry: OmittedEntry): string => entry.bytes ?? entry.path;
      const omittedBefore = new Set((target.dirOmittedEntries ?? []).map(place));
      for (const entry of target.dirAfterOmitted ?? []) {
        if (removeNonDir || omittedBefore.has(place(entry))) continue;
        if ((await lstatSafe(onDisk(entry))).stat) {
          pushUniqueSkip(entry.path, "It is new since the action, and never looked into.");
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
          "noCopy",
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
            if (putBack.has(absPath)) continue;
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
              if (!(await stillHers(absPath, afterHash, marksAfterIn(target, relPath)))) {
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
                "unsafe",
              );
              continue;
            }
            addPreUndoPath(absPath);
            plannedOps.push({ kind: "remove-file", path: absPath });
          }
        }
        const linksBefore = new Set((target.dirLinks ?? []).map((link) => link.relPath));
        const linksAfter = new Map(
          (target.dirAfterLinks ?? []).map((link) => [link.relPath, link.text]),
        );
        for (const { relPath, text } of curInv.links) {
          // An older record does not say which links were there before.
          if (!target.dirLinks || linksBefore.has(relPath) || knownPreExisting.has(relPath)) {
            continue;
          }
          const absPath = join(target.path, relPath);
          if (putBack.has(absPath)) continue;
          if (linksAfter.get(relPath) !== text) {
            recordConflict(
              absPath,
              "Link was created after the action; preserved without deletion.",
              target.postRecorded ? "changed" : "unsafe",
            );
            continue;
          }
          addPreUndoPath(absPath);
          plannedOps.push({ kind: "remove-file", path: absPath });
        }
        const foldersBefore = new Set(target.dirSubdirs ?? []);
        const foldersAfter = new Set(target.dirAfterDirs ?? []);
        // An older record does not tell a folder that was empty from one that was not there.
        for (const relPath of target.dirLinks ? curInv.allDirRelPaths : []) {
          if (foldersBefore.has(relPath) || knownPreExisting.has(relPath)) continue;
          const absPath = join(target.path, relPath);
          if (putBack.has(absPath)) continue;
          const { stat: folder } = await lstatSafe(absPath);
          if (linksBefore.has(relPath) || !foldersAfter.has(relPath)) {
            noteConflict(
              absPath,
              "Folder was created after the action; preserved without deletion.",
              target.postRecorded ? "changed" : "unsafe",
            );
          } else if (folder && marksSetSince(folder, marksAfterIn(target, relPath))) {
            noteConflict(absPath, "Folder was changed after the action; preserved.");
          } else {
            // Only once it is empty: what he put into it since is never taken away with it.
            const holds = [...curInv.allRelPaths, ...curInv.links.map((link) => link.relPath)];
            if (!holds.some((name) => name.startsWith(`${relPath}/`))) addPreUndoPath(absPath);
            plannedOps.push({ kind: "remove-dir", path: absPath, names: [], dirs: [] });
          }
        }
      }

      // Put back the links that are gone, or that a file she made stands in place of.
      for (const { relPath, text } of target.dirLinks ?? []) {
        const absPath = join(target.path, relPath);
        if (putBack.has(absPath)) continue;
        // In place of the folder stands something else: nothing of it is there, and nothing is
        // looked up through a link that is there instead.
        const { stat: cur, error: curErr }: { stat: Stats | null; error?: string } = removeNonDir
          ? { stat: null }
          : await lstatSafe(absPath);
        if (cur?.isSymbolicLink() && (await stillLeadsTo(absPath, text))) continue;
        const after = target.dirAfterLinks?.find((link) => link.relPath === relPath)?.text;
        const goneByHer = after === undefined && target.postRecorded === true;
        const asSheLeftIt = cur?.isSymbolicLink()
          ? await stillLeadsTo(absPath, after)
          : cur
            ? plannedOps.some((op) => op.kind === "remove-file" && op.path === absPath)
            : goneByHer;
        if (
          curErr ||
          !asSheLeftIt ||
          (!removeNonDir && (await hasSymlinkComponent(target.path, posix.dirname(relPath))))
        ) {
          recordConflict(absPath, curErr ?? "A link that stood here is not as she left it.");
          continue;
        }
        if (cur) addPreUndoPath(absPath);
        plannedOps.push({ kind: "restore-link", path: absPath, text });
      }

      // Plan restoration for all files captured in dirManifest.
      for (const item of target.dirManifest ?? []) {
        const dstPath = join(target.path, item.relPath);
        if (putBack.has(dstPath)) continue;
        if (!removeNonDir && (await hasSymlinkComponent(target.path, item.relPath))) {
          pushUniqueSkip(
            dstPath,
            "Destination path traverses a symbolic link; refused overwrite.",
          );
          addBlockedPath(dstPath);
          continue;
        }
        const { stat: cur, error: curErr }: { stat: Stats | null; error?: string } = removeNonDir
          ? { stat: null }
          : await lstatSafe(dstPath);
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
        if (
          cur?.isFile() &&
          isOwnFile(cur, item.inode) &&
          (await sameAsCopy(dstPath, cur, item.sha256, item.sizeBytes))
        ) {
          planMarks(dstPath, item, cur, marksAfterIn(target, item.relPath));
          continue;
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
                  "unsafe",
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
                curInv.omittedEntries.length > 0 ||
                (await hasAnySymlinkInDir(dstPath))
              ) {
                recordConflict(
                  dstPath,
                  "Replacement directory contains unverified entries or symlinks; refusing destructive recursive removal.",
                  "unsafe",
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
                if (!(await stillHers(absPath, subAfterHash, marksAfterIn(target, parentRel)))) {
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
            const liveHash = await fingerprint(dstPath).catch(() => null);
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
          if (!(await sameAsCopy(dstPath, cur, item.sha256, item.sizeBytes))) {
            recordConflict(
              dstPath,
              "Post-action state was not recorded; refusing overwrite of modified file.",
            );
            continue;
          }
        }
        noteOtherName(dstPath, item.inode, cur);
        const rights = rightsSince(dstPath, item, cur, marksAfterIn(target, item.relPath));
        if (!removeNonDir) {
          addPreUndoPath(dstPath);
        }
        plannedOps.push({
          kind: "restore-dir-item",
          targetDir: target.path,
          item,
          dstPath,
          curIsDir: Boolean(cur?.isDirectory()),
          ...(rights ? { rights } : {}),
        });
      }

      // Plan restoration of captured subdirectories (including empty folders) after
      // dirManifest so post-action file<->dir replacements are already resolved safely.
      for (const [index, relSubdir] of (target.dirSubdirs ?? []).entries()) {
        const was: FileMarks = target.dirSubdirMarks?.[index] ?? { mode: null };
        if (
          !relSubdir ||
          relSubdir.includes("\0") ||
          isAbsolute(relSubdir) ||
          relSubdir.split(/[/\\]/).some((part) => part === "..")
        ) {
          continue;
        }
        const subAbs = join(target.path, relSubdir);
        if (putBack.has(subAbs)) continue;
        if (!isInside(subAbs, target.path)) continue;
        const resSub = resolve(subAbs);
        if (
          plannedOps.some((op) => op.kind === "prepare-dir" && resolve(op.path) === resSub) ||
          conflicts.some((c) => resolve(c.path) === resSub) ||
          blockedPaths.has(resSub)
        ) {
          continue;
        }
        if (!removeNonDir && (await hasSymlinkComponent(target.path, relSubdir))) {
          pushUniqueSkip(subAbs, "Subdirectory path traverses a symbolic link; refused creation.");
          addBlockedPath(subAbs);
          continue;
        }
        const { stat: subCur, error: subErr }: { stat: Stats | null; error?: string } = removeNonDir
          ? { stat: null }
          : await lstatSafe(subAbs);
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
            const liveHash = await fingerprint(subAbs).catch(() => null);
            if (liveHash === target.dirAfterHashes[relSubdir]) {
              addPreUndoPath(subAbs);
              plannedOps.push({
                kind: "prepare-dir",
                path: subAbs,
                removeNonDir: true,
                mkdirNeeded: true,
              });
              planFolderMarks(subAbs, was);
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
          planFolderMarks(subAbs, was);
        } else {
          planMarks(subAbs, was, subCur, marksAfterIn(target, relSubdir));
        }
      }
    }
  }

  // Deduplicate overlapping operations before conflict-ancestor and intermediate-component filtering.
  const dedupedPrepareDirs = new Map<string, Extract<PlannedUndoOp, { kind: "prepare-dir" }>>();
  const dedupedDirItems = new Map<string, Extract<PlannedUndoOp, { kind: "restore-dir-item" }>>();
  const dedupedRestoreFiles = new Map<string, Extract<PlannedUndoOp, { kind: "restore-file" }>>();
  const dedupedRemoveFiles = new Map<string, Extract<PlannedUndoOp, { kind: "remove-file" }>>();
  const dedupedOthers = new Map<string, PlannedUndoOp>();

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
    } else {
      const key = `${op.kind}\0${resolve(op.path)}`;
      const existing = dedupedOthers.get(key);
      // A new folder named on its own as well: the entry that knows what is in it.
      if (!existing || (op.kind === "remove-dir" && op.names.length > 0)) {
        dedupedOthers.set(key, op);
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
    ...dedupedOthers.values(),
  ];

  const opPrimaryPath = (op: PlannedUndoOp): string => {
    switch (op.kind) {
      case "prepare-dir":
      case "remove-file":
      case "remove-dir":
      case "restore-link":
      case "restore-marks":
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
  const restored = new Set(
    dedupedPlannedOps.flatMap((op) =>
      op.kind === "restore-file" || op.kind === "restore-dir-item" ? [resolve(opPrimaryPath(op))] : [],
    ),
  );
  for (const op of dedupedPlannedOps) {
    const opPath = opPrimaryPath(op);
    const resOpPath = resolve(opPath);
    // The copy put back there gets its marks itself.
    if (op.kind === "restore-marks" && restored.has(resOpPath)) continue;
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
      // Hers, and gone before anything is put there: also a link that stands for a folder.
      if (scheduledRemovalSet.has(resCur)) {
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
    for (const part of pathNames(rel)) {
      if (!part || part === ".") continue;
      cur = join(cur, part);
      const res = await checkOneComponent(cur);
      if (res === "missing" || scheduledRemovalSet.has(resolve(cur))) {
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
    if (
      op.kind === "prepare-dir" ||
      op.kind === "restore-file" ||
      op.kind === "restore-dir-item" ||
      op.kind === "restore-link"
    ) {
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
      case "remove-dir":
        return 1;
      case "prepare-dir":
        return 2;
      case "restore-file":
        return 3;
      case "restore-dir-item":
        return 4;
      case "restore-link":
        return 5;
      // A folder that is closed to her again comes after everything in it.
      case "restore-marks":
        return op.folder ? 7 : 6;
    }
  };
  finalPlannedOps.sort((a, b) => {
    const pa = opPhaseOrder(a);
    const pb = opPhaseOrder(b);
    if (pa !== pb) return pa - pb;
    if (a.kind === "prepare-dir" && b.kind === "prepare-dir") {
      return resolve(a.path).length - resolve(b.path).length;
    }
    if (pa === 1 || pa === 7) return opPrimaryPath(b).length - opPrimaryPath(a).length;
    return 0;
  });

  const survivingDirToFileAncestors = finalPlannedOps
    .filter(
      (op): op is Extract<PlannedUndoOp, { kind: "restore-file" | "restore-dir-item" }> =>
        (op.kind === "restore-file" || op.kind === "restore-dir-item") && op.curIsDir,
    )
    .map((op) => resolve(op.kind === "restore-file" ? op.target.path : op.dstPath));
  for (const entry of deferredMissingDirSkips) {
    const resEntry = resolve(entry.target);
    const coveredByRestoreFile = survivingDirToFileAncestors.some(
      (anc) => anc === resEntry || isInside(resEntry, anc),
    );
    if (!coveredByRestoreFile) {
      for (const { path, reason, why } of entry.left) pushUniqueSkip(path, reason, why);
    }
  }

  const replacedAncestors = finalPlannedOps
    .filter(
      (
        op,
      ): op is Extract<
        PlannedUndoOp,
        { kind: "restore-file" | "restore-dir-item" | "prepare-dir" | "remove-file" | "remove-dir" }
      > =>
        ((op.kind === "restore-file" || op.kind === "restore-dir-item") && op.curIsDir) ||
        (op.kind === "prepare-dir" && op.removeNonDir) ||
        // One with names in it is copied whole.
        (op.kind === "remove-dir" && op.names.length + op.dirs.length > 0) ||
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
