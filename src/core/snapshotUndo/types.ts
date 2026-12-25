import type { ActionEntry, ActionLog } from "../actionLog.ts";
import type { EncryptedStore } from "../encryptedStore.ts";

export type SnapshotBackend =
  | "btrfs-subvolume"
  | "btrfs-reflink"
  | "snapper"
  | "apfs-clone"
  | "apfs-tmutil"
  | "refs-clone"
  | "vss"
  | "cow-journal";

export interface SnapshotDirFileEntry {
  relPath: string;
  sha256: string;
  sizeBytes: number;
  mode: number;
  backupRelPath: string;
  /** Set when the copy is sealed: how many sealed pieces it is kept in. */
  backupPieces?: number;
  owner?: FileOwner;
  mtimeMs?: number;
  inode?: number;
}

/** The numbers of the user and the group a file belongs to. */
export type FileOwner = readonly [uid: number, gid: number];

export interface MarksAfter {
  modeAfter?: number;
  mtimeMsAfter?: number;
}

/** A link inside a copied folder, and where it leads as it is written. */
export interface SnapshotDirLink {
  relPath: string;
  text: string;
}

export interface SnapshotTargetEntry {
  path: string;
  existedBefore: boolean;
  /** `symlink` only in the copy an undo makes first: a capture refuses links. */
  kind: "file" | "directory" | "missing" | "symlink";
  sha256Before: string | null;
  sizeBytes: number | null;
  mode: number | null;
  backupRelPath: string | null;
  /** Set when the copy is sealed: how many sealed pieces it is kept in. */
  backupPieces?: number;
  /** Where the link led, as it is written (`kind` "symlink"). */
  linkBefore?: string;
  owner?: FileOwner;
  mtimeMs?: number;
  /** Set when the same file stands under another name too: what tells the two are still one. */
  inode?: number;
  dirManifest?: SnapshotDirFileEntry[];
  dirSubdirs?: string[];
  /** The mode of each of `dirSubdirs`, in the same order. */
  dirSubdirModes?: number[];
  dirLinks?: SnapshotDirLink[];
  dirOmittedEntries?: { path: string; reason: string }[];
  dirTruncated?: boolean;
  dirPreExistingPaths?: string[];
  dirInventoryTruncated?: boolean;
  postRecorded?: boolean;
  kindAfter?: "file" | "directory" | "missing" | "symlink";
  sha256After?: string | null;
  linkAfter?: string;
  modeAfter?: number;
  mtimeMsAfter?: number;
  dirAfterHashes?: Record<string, string>;
  dirAfterDirs?: string[];
  dirAfterLinks?: SnapshotDirLink[];
  /** What the folder held afterwards that is never looked into (`.git`, a pipe). */
  dirAfterOmitted?: string[];
  /** The mode and the date afterwards of what was in the folder before as well. */
  dirAfterMarks?: Record<string, MarksAfter>;
  captureErrors?: { path: string; reason: string }[];
}

export interface SnapshotRecord {
  snapshotId: string;
  createdAt: string;
  tool: string;
  reason: string;
  backend: SnapshotBackend;
  nativeRef?: string;
  workspace?: string;
  actionSeq?: number;
  undoneAt?: string;
  postChangeRecordedAt?: string;
  partial?: boolean;
  preUndoSnapshotId?: string;
  allowPrivate?: boolean;
  leftOut?: LeftOut[];
  onlyFolder?: true;
  /** Folders on the way to the targets that were not there before. */
  missingFolders?: string[];
  /** Those of `missingFolders` that were there once the change was made. */
  newFolders?: string[];
  targets: SnapshotTargetEntry[];
}

/** A place that is changed without a copy of it: an undo says that it is not put back. */
export interface LeftOut {
  /** Without a name for a private place. */
  path: string;
  reason: string;
}

export interface CapturePreChangeRequest {
  tool: string;
  /** Taken letter for letter when absolute: a `%20` or a space at the end is part of the name. */
  paths: readonly string[];
  reason: string;
  workspace?: string;
  allowPrivate?: boolean;
  /** What else the change touches (`planUndoCopies`). */
  leftOut?: readonly LeftOut[];
  /** What it changes is not known: `paths` is only the folder it starts in. */
  onlyFolder?: true;
}

/**
 * Why a place is not as before after an undo: it was changed since, there was no copy of it,
 * the same file has another name that keeps the new text, it belongs to someone else now, or
 * it can't be put back safely.
 */
export type LeftWhy = "changed" | "noCopy" | "otherName" | "owner" | "unsafe";

export interface LeftAlone {
  path: string;
  reason: string;
  why?: LeftWhy;
}

export interface UndoOptions {
  asked?: boolean;
  by?: ActionEntry["by"];
  /** Explicit override allowing undo even when post-action hashes were not recorded. */
  allowUnverifiedPostState?: boolean;
}

export interface UndoResult {
  /** Something was put back, and nothing is known to be left as the change made it. */
  ok: boolean;
  snapshotId: string;
  backend: SnapshotBackend;
  restoredPaths: string[];
  removedPaths: string[];
  skippedPaths: LeftAlone[];
  conflicts?: { path: string; reason: string }[];
  partial?: boolean;
  /** Everything there is a copy of is already as it was: nothing had to be put back. */
  unchanged?: true;
  /** As in `CapturePreChangeRequest`. */
  onlyFolder?: true;
  /** Nothing was touched: it had been undone before, or no copy of the present could be kept. */
  stopped?: "already" | "noNewCopy";
  preUndoSnapshotId?: string;
  /** The exact reason, for the log; what a person is told is `undoWords`. */
  error?: string;
}

export interface SnapshotExecResult {
  stdout: string;
  stderr: string;
}

export type SnapshotExecFn = (
  program: string,
  args: readonly string[],
  options?: { cwd?: string; timeoutMs?: number },
) => Promise<SnapshotExecResult>;

export interface SnapshotUndoManagerOptions {
  snapshotRoot: string;
  /**
   * With a store, every copy and every record under `snapshotRoot` is sealed (see
   * `SnapshotVault`), and what an older version left there in plain is brought in once.
   * Without one, no copy is kept at all: every snapshot and every undo is refused with
   * `SnapshotSealingUnavailableError`, unless `unsealedForTestsOnly` is set.
   */
  encryptedStore?: EncryptedStore | null;
  /**
   * Only for test rigs: without a store, keeps the copies and records as plain files. Named so
   * that no product code can come to it by leaving the store out.
   */
  unsealedForTestsOnly?: true;
  actionLog?: ActionLog;
  home?: string;
  privateDirs?: readonly string[];
  enableNativeSnapshots?: boolean;
  enableVss?: boolean;
  maxFilesPerDir?: number;
  maxTotalBytesPerDir?: number;
  maxTotalSnapshotBytes?: number;
  maxSnapshotCount?: number;
  maxTmutilSnapshots?: number;
  tmutilCooldownMs?: number;
  ignoreDirNames?: readonly string[];
  platform?: NodeJS.Platform;
  exec?: SnapshotExecFn;
  now?: () => Date;
  /** Where `SystemRoot` is read from on Windows (for its own fsutil and PowerShell). */
  env?: NodeJS.ProcessEnv;
}

/** Why a path was refused as a snapshot's target: what undo tells a record's targets by. */
export type TargetRefusal = "private" | "link" | "broad";

export interface SnapshotLocation {
  dir: string;
  /** The folder's name under the snapshot root: what a sealed copy is bound to. */
  dirName: string;
}

export interface TargetPolicyDeps {
  snapshotRoot: string;
  home: string;
  privateDirs: readonly string[];
  platform: NodeJS.Platform;
}

export interface InventoryDefaults {
  maxFilesPerDir: number;
  maxTotalBytesPerDir: number;
  ignoreDirNames: ReadonlySet<string>;
}

export interface DirectoryInventory {
  files: {
    relPath: string;
    absPath: string;
    sizeBytes: number;
    mode: number;
    owner: FileOwner;
    mtimeMs: number;
    inode?: number;
  }[];
  allRelPaths: string[];
  allDirRelPaths: string[];
  /** The mode of each of `allDirRelPaths`, in the same order; -1 when it could not be read. */
  allDirModes: number[];
  links: SnapshotDirLink[];
  truncated: boolean;
  inventoryTruncated: boolean;
  captureErrors: { path: string; reason: string }[];
  omittedEntries: { path: string; reason: string }[];
}

export type PlannedUndoOp =
  /** A file or a link: the name goes, whatever it leads to. */
  | { kind: "remove-file"; path: string }
  /** A folder she made: these names in it, then the folders themselves once they are empty. */
  | { kind: "remove-dir"; path: string; names: readonly string[]; dirs: readonly string[] }
  | { kind: "restore-link"; path: string; text: string }
  /** What is in it is as before: only its mode, its owner or its date is not. */
  | {
      kind: "restore-marks";
      path: string;
      folder: boolean;
      mode: number | null;
      owner?: FileOwner;
      mtimeMs?: number;
    }
  | { kind: "restore-file"; target: SnapshotTargetEntry; curIsDir: boolean }
  | { kind: "prepare-dir"; path: string; removeNonDir: boolean; mkdirNeeded: boolean }
  | {
      kind: "restore-dir-item";
      targetDir: string;
      item: SnapshotDirFileEntry;
      dstPath: string;
      curIsDir: boolean;
    };
