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
}

export interface SnapshotTargetEntry {
  path: string;
  existedBefore: boolean;
  kind: "file" | "directory" | "missing";
  sha256Before: string | null;
  sizeBytes: number | null;
  mode: number | null;
  backupRelPath: string | null;
  /** Set when the copy is sealed: how many sealed pieces it is kept in. */
  backupPieces?: number;
  dirManifest?: SnapshotDirFileEntry[];
  dirSubdirs?: string[];
  dirOmittedEntries?: { path: string; reason: string }[];
  dirTruncated?: boolean;
  dirPreExistingPaths?: string[];
  dirInventoryTruncated?: boolean;
  postRecorded?: boolean;
  kindAfter?: "file" | "directory" | "missing" | "symlink";
  sha256After?: string | null;
  dirAfterHashes?: Record<string, string>;
  dirAfterDirs?: string[];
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
  targets: SnapshotTargetEntry[];
}

export interface CapturePreChangeRequest {
  tool: string;
  paths: readonly string[];
  reason: string;
  workspace?: string;
  allowPrivate?: boolean;
}

export interface UndoOptions {
  asked?: boolean;
  by?: ActionEntry["by"];
  /** Explicit override allowing undo even when post-action hashes were not recorded. */
  allowUnverifiedPostState?: boolean;
}

export interface UndoResult {
  ok: boolean;
  snapshotId: string;
  backend: SnapshotBackend;
  restoredPaths: string[];
  removedPaths: string[];
  skippedPaths: { path: string; reason: string }[];
  conflicts?: { path: string; reason: string }[];
  partial?: boolean;
  preUndoSnapshotId?: string;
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
  files: { relPath: string; absPath: string; sizeBytes: number; mode: number }[];
  allRelPaths: string[];
  allDirRelPaths: string[];
  truncated: boolean;
  inventoryTruncated: boolean;
  captureErrors: { path: string; reason: string }[];
  omittedEntries: { path: string; reason: string }[];
}

export type PlannedUndoOp =
  | { kind: "remove-file"; path: string }
  | { kind: "restore-file"; target: SnapshotTargetEntry; curIsDir: boolean }
  | { kind: "prepare-dir"; path: string; removeNonDir: boolean; mkdirNeeded: boolean }
  | {
      kind: "restore-dir-item";
      targetDir: string;
      item: SnapshotDirFileEntry;
      dstPath: string;
      curIsDir: boolean;
    };
