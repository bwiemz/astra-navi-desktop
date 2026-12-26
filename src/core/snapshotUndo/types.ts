import type { ActionEntry, ActionLog } from "../actionLog.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { Look } from "./look.ts";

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
  /** In an older record: `id` says it to the last digit. */
  ino?: number;
  /** As in `SnapshotTargetEntry`. */
  id?: string;
}

/** The numbers of the user and the group a file belongs to. */
export type FileOwner = readonly [uid: number, gid: number];

export interface MarksAfter {
  modeAfter?: number;
  ownerAfter?: FileOwner;
  mtimeMsAfter?: number;
  /** As `id`, afterwards. */
  idAfter?: string;
  /** What this new or changed file is a copy of: it was read, and held the same. */
  from?: CopiedFrom;
}

/** A file that a change copied, and what the disk said of it then (`idOf`). */
export interface CopiedFrom {
  path: string;
  id: string;
}

/** A link inside a copied folder, and where it leads as it is written. */
export interface SnapshotDirLink {
  relPath: string;
  text: string;
}

/** What a copied folder holds that is not copied: `.git`, a pipe, a name that is not text. */
export interface OmittedEntry {
  /** As it is shown. */
  path: string;
  reason: string;
  /** In base64, the path by its bytes, where they are not text (`onDisk`). */
  bytes?: string;
  /** As `SnapshotTargetEntry.id`, of a folder that is not looked into. */
  id?: string;
  /** Whether the change may have done something to it; left out where that took too long to see. */
  touched?: boolean;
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
  /** In an older record: `id` says it to the last digit. */
  ino?: number;
  /** What tells the thing again when it was moved, or that nothing was done to it (`idOf`). */
  id?: string;
  dirManifest?: SnapshotDirFileEntry[];
  dirSubdirs?: string[];
  /** Of each of `dirSubdirs`, in the same order. */
  dirSubdirMarks?: ({ mode: number; owner: FileOwner; id?: string } | null)[];
  /** Of each file that was not copied, in the order of `dirPreExistingPaths`: "" for the others. */
  dirPreExistingIds?: string[];
  dirLinks?: SnapshotDirLink[];
  dirOmittedEntries?: OmittedEntry[];
  /** What the change did to `dirOmittedEntries` has this date (`diskTime`) at least. */
  changedFrom?: number;
  dirTruncated?: boolean;
  dirPreExistingPaths?: string[];
  dirInventoryTruncated?: boolean;
  postRecorded?: boolean;
  kindAfter?: "file" | "directory" | "missing" | "symlink";
  sha256After?: string | null;
  linkAfter?: string;
  modeAfter?: number;
  ownerAfter?: FileOwner;
  mtimeMsAfter?: number;
  idAfter?: string;
  from?: CopiedFrom;
  dirAfterHashes?: Record<string, string>;
  dirAfterDirs?: string[];
  dirAfterLinks?: SnapshotDirLink[];
  /** What the folder held afterwards that is never looked into (`.git`, a pipe). */
  dirAfterOmitted?: OmittedEntry[];
  /** Afterwards, of what there is a copy of and of what was new. */
  dirAfterMarks?: Record<string, MarksAfter>;
  captureErrors?: { path: string; reason: string }[];
  /** A file that the undo this copy was made for only moves: there is no copy of it. */
  onlyMoved?: true;
}

export interface SnapshotRecord {
  snapshotId: string;
  createdAt: string;
  /** When the look before the change began, in milliseconds (`settledAt`). */
  capturedAt?: number;
  tool: string;
  reason: string;
  backend: SnapshotBackend;
  nativeRef?: string;
  workspace?: string;
  actionSeq?: number;
  /** Nothing is left that an undo could still put back. */
  undoneAt?: string;
  /** What is not as before all the same. Left out where everything is. */
  undoneBut?: LeftAlone[];
  /** What an undo that did only a part has put back. That is his again: a later try leaves it. */
  putBack?: string[];
  /** Of those, what is not as before all the same, and will not be. */
  putBackBut?: LeftAlone[];
  postChangeRecordedAt?: string;
  /** When the look afterwards began, in milliseconds: what was changed just before it may have
   *  been changed again in the same tick of the disk's clock. */
  lookedAt?: number;
  /** As in `CapturePreChangeRequest`. */
  sources?: string[];
  /** An undo that began and has not come to its end: written before it touches anything. */
  undoing?: UndoUnderWay;
  partial?: boolean;
  preUndoSnapshotId?: string;
  allowPrivate?: boolean;
  leftOut?: LeftOut[];
  onlyFolder?: true;
  /** Folders on the way to the targets that were not there before. */
  missingFolders?: string[];
  /** Those of `missingFolders` that were there once the change was made. */
  newFolders?: string[];
  /** Of each of `newFolders`, in the same order. */
  newFolderMarks?: MarksAfter[];
  targets: SnapshotTargetEntry[];
}

/** What an undo set out to do. Whatever cut it off, the next one goes on from what it finds. */
export interface UndoUnderWay {
  /** In the names of what it makes on the way. */
  token: string;
  startedAt: string;
  /** What it puts back, and what it takes away. */
  puts: string[];
  goes: string[];
  /** Under these names it writes copies before they take their place: nothing but copies. */
  made: string[];
  /** What it sets aside for a moment to make room, and where: it may be the only one left. */
  aside: { path: string; at: string }[];
  /** Folders it opened to work in them, and their modes. */
  opened: [path: string, mode: number][];
  preUndoSnapshotId?: string;
}

/** A place that is changed without a copy of it: an undo says that it is not put back. */
export interface LeftOut {
  /** Without a name for a private place. */
  path: string;
  reason: string;
  /** How large the file there was, 0 where there was none; missing where that is not known. */
  bytes?: number;
  /** What stood there before, as one line (`standsAt`): where that stands again nothing is said. */
  was?: string;
  /**
   * Left out only in case it was written through a link. It was not where, once the change is
   * made, a file with one name stands there and no link is on the way to it.
   */
  unlessPlain?: true;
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
  /** What the change may copy: files and folders it only reads, absolute. */
  sources?: readonly string[];
  /** What it changes is not known: `paths` is only the folder it starts in. */
  onlyFolder?: true;
}

/**
 * Why a place is not as before after an undo: it was changed since, there was no copy of it,
 * no copy could be kept of how it is now, the same file has another name that keeps the new
 * text, it was one file with another name and is a file of its own now, what she put in its
 * place may be the only copy left of something (`because`), it belongs to someone else now, it is
 * back but keeps the rights it was given since, it is new and stays because it
 * may be the only one left of something (`because`), it is a new folder with something of his in
 * it, or it can't be put back safely.
 */
export type LeftWhy =
  | "changed"
  | "noCopy"
  | "noNewCopy"
  | "otherName"
  | "ownFile"
  | "owner"
  | "rights"
  | "kept"
  | "holdsHis"
  | "unsafe";

/**
 * Why something of hers stays (`LeftWhy` "kept"): what it was before can't go back to its old place,
 * where something else stands now, or was changed since; the file it was copied from is gone or
 * was changed; something is gone that there was no copy of, and this may be what is left of it;
 * or it is older than the change, and was brought here from a place that is not known.
 */
export type KeptBecause = "taken" | "changed" | "source" | "noCopy" | "elsewhere";

export interface LeftAlone {
  path: string;
  reason: string;
  why?: LeftWhy;
  because?: KeptBecause;
  /** Where it was, when it stays under this name because something went back in its place. */
  wasAt?: string;
}

export interface UndoOptions {
  asked?: boolean;
  by?: ActionEntry["by"];
  /** Explicit override allowing undo even when post-action hashes were not recorded. */
  allowUnverifiedPostState?: boolean;
  onProgress?: (progress: UndoProgress) => void;
}

/** How far an undo is, told now and then while it runs. */
export interface UndoProgress {
  done: number;
  total: number;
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
  /** Nothing is left that another try could still put back. */
  finished?: true;
  /** As in `CapturePreChangeRequest`. */
  onlyFolder?: true;
  /**
   * Nothing was touched: it had been undone before, or no copy of the present could be kept. Or
   * it was cut off half way (`cutOff`), and the next try goes on.
   */
  stopped?: "already" | "noNewCopy" | "cutOff";
  /** How far one that was cut off came. */
  progress?: UndoProgress;
  /** The folder the change was made in and his home: a place in one is named from there. */
  folders?: string[];
  /** What he made since in a folder that was there before: it is his, and stands as it did. */
  hisSince?: string[];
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
    id: string;
    inode?: number;
  }[];
  allRelPaths: string[];
  /** Of each of `allRelPaths`, in the same order; null when it could not be looked at. */
  allLooks: (Look | null)[];
  allDirRelPaths: string[];
  /** Of each of `allDirRelPaths`, as `allLooks`. */
  allDirLooks: (Look | null)[];
  links: SnapshotDirLink[];
  truncated: boolean;
  inventoryTruncated: boolean;
  captureErrors: { path: string; reason: string }[];
  omittedEntries: OmittedEntry[];
}
