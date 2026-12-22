import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, posix, relative, resolve } from "node:path";
import type { ActionEntry, ActionLog } from "./actionLog.ts";
import { renameReplacing, writeFileDurably } from "./durableFile.ts";
import {
  KeyUnavailableError,
  processIsAlive,
  readFileNoFollow,
  withExclusiveLockFile,
  type EncryptedStore,
} from "./encryptedStore.ts";
import { copyFileNoFollow, openNoFollow } from "./noFollowOpen.ts";
import type { PolicyContext } from "./permissions.ts";
import {
  buildRefsCloneContract,
  buildVssShadowCreateContract,
  detectWindowsRefsVolume,
  extractWindowsDriveLetter,
} from "./platform/winSandbox.ts";
import {
  canonical,
  decodeFileUriInput,
  isBroadPath,
  isDarwinRootSystemSymlink,
  isInside,
  isPrivatePath,
  isSensitivePath,
  safePercentDecode,
} from "./riskRules.ts";
import {
  CAPTURE_OWNER_FILE,
  isOlderPlainSnapshotName,
  LEGACY_SEALING_LOCK_FILE,
  LEGACY_SEALING_WORK_DIR_RE,
  notedRecordOf,
  noteOlderSnapshots,
  readOlderSnapshotsNote,
  SEALED_SNAPSHOT_DIR_RE,
  SNAPSHOTS_DIR,
  SnapshotVault,
  writeOlderSnapshotsNote,
  type NotedRecord,
  type OlderSnapshotsNote,
  type SealedCopy,
} from "./snapshotVault.ts";
import type { LeftBehind } from "./transientDirs.ts";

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

/**
 * A snapshot manager made without a store (and not for a test rig) keeps no copy: copies of
 * the user's files are never written unsealed under her data folder.
 */
export class SnapshotSealingUnavailableError extends Error {
  readonly code = "ESNAPSHOTUNSEALED";
  constructor() {
    super(
      "No undo copy can be kept: the store that seals them is not available, and copies of your files are never kept unsealed.",
    );
    this.name = "SnapshotSealingUnavailableError";
  }
}

/**
 * An older version's plain snapshot that could not be sealed yet (its record could not be
 * read): kept as it is, and not reported as missing.
 */
export class SnapshotAwaitingSealError extends Error {
  readonly code = "ESNAPSHOTAWAITINGSEAL";
  constructor(snapshotId: string, cause: unknown) {
    // A code and never a message: a file system error's message holds the path.
    const why = sealingErrorCode(cause);
    super(
      `Snapshot "${snapshotId}" is from an older version and is waiting to be sealed (${why}). Its copy is kept as it was; the next start tries again.`,
    );
    this.name = "SnapshotAwaitingSealError";
  }
}

/** Why a path was refused as a snapshot's target: what undo tells a record's targets by. */
type TargetRefusal = "private" | "link" | "broad";

/** `assertSafeTarget`'s refusal. Its message is the one capture has always given. */
class SnapshotTargetRefusedError extends Error {
  readonly refusal: TargetRefusal;
  constructor(message: string, refusal: TargetRefusal) {
    super(message);
    this.name = "SnapshotTargetRefusedError";
    this.refusal = refusal;
  }
}

/**
 * What an undo refused before anything was written says of why: never the path, which may be
 * one someone put in a record to have it written over.
 */
const UNDO_REFUSAL_REASONS = {
  private:
    "a place it would change is private or sensitive, and this undo copy was not made with leave to change such places",
  broad: "a place it would change is a whole system or home folder",
  form: "a place it would change is not written as she records the places she copies",
  outside: "a file it would put back lies outside the folder it was copied from",
  unchecked: "a place it would change could not be checked",
} as const;

const SNAPSHOT_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;

/**
 * What a warning says of why an older snapshot was not sealed: an error code (EACCES, EIO,
 * ESNAPSHOTSEALINGBUSY...), never a message, which could name the user's file.
 */
function sealingErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9_]{1,40}$/.test(code) ? code : "ESNAPSHOTNOTSEALED";
}

function assertValidSnapshotId(snapshotId: unknown): asserts snapshotId is string {
  if (typeof snapshotId !== "string" || !SNAPSHOT_ID_RE.test(snapshotId)) {
    let label: string;
    try {
      label = String(snapshotId);
    } catch {
      label = typeof snapshotId;
    }
    throw new Error(`Invalid snapshotId "${label}".`);
  }
}
const DEFAULT_MAX_FILES = 500;
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_SNAPSHOT_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_SNAPSHOT_COUNT = 200;
const DEFAULT_MAX_TMUTIL_SNAPSHOTS = 3;
const DEFAULT_TMUTIL_COOLDOWN_MS = 10 * 60_000;
const MAX_INVENTORY_ENTRIES = 50_000;
const DEFAULT_IGNORE_DIRS = [".git", "node_modules"];
/**
 * A snapshot folder with no record is one being made, or one a capture cut short left. It is
 * taken for left once nothing in it changed for this long and the program it names as its
 * maker is gone (or it names none). Both are needed: a maker in another sandbox looks gone.
 */
const RECORDLESS_ABANDONED_MS = 60 * 60_000;
/** ...and whatever program it names, once nothing in it changed for this long (ids are reused). */
const RECORDLESS_FORGOTTEN_MS = 7 * 24 * 60 * 60_000;

function extractTmutilDate(nativeRef: string | undefined): string | null {
  if (!nativeRef) return null;
  const match = /\b(\d{4}-\d{2}-\d{2}(?:-\d{6})?)\b/.exec(nativeRef);
  return match?.[1] ?? null;
}

async function lstatSafe(targetPath: string): Promise<{ stat: Stats | null; error?: string }> {
  try {
    return { stat: await lstat(targetPath) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { stat: null };
    }
    return { stat: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The latest modification time of `dirPath` and of everything in it. */
async function newestChangeMs(dirPath: string): Promise<number> {
  let newest = 0;
  const queue: string[] = [dirPath];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) continue;
    const st = await lstat(cur).catch(() => null);
    if (!st || st.isSymbolicLink()) continue;
    newest = Math.max(newest, st.mtimeMs);
    if (st.isDirectory()) {
      for (const entry of await readdir(cur).catch(() => [] as string[])) {
        queue.push(join(cur, entry));
      }
    }
  }
  return newest;
}

/** The process a snapshot folder being made names as its maker, when that can be read. */
async function captureOwnerPid(dir: string): Promise<number | null> {
  try {
    const parsed: unknown = JSON.parse(
      (await readFileNoFollow(join(dir, CAPTURE_OWNER_FILE))).toString("utf8"),
    );
    const pid = (parsed as { pid?: unknown } | null)?.pid;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    // None, or being written right now: judged by how long nothing in it changed.
    return null;
  }
}

async function computeDirSizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  const queue: string[] = [dirPath];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) continue;
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        queue.push(full);
      } else if (entry.isFile()) {
        const st = await lstat(full).catch(() => null);
        if (st && !st.isSymbolicLink()) total += st.size;
      }
    }
  }
  return total;
}

function defaultExec(
  program: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<SnapshotExecResult> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      program,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 8000,
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ stdout, stderr });
          return;
        }
        reject(error);
      },
    );
  });
}

async function sha256File(filePath: string): Promise<string> {
  const data = await readFile(filePath);
  return createHash("sha256").update(data).digest("hex");
}

async function hasSymlinkComponent(baseDir: string, relPath: string): Promise<boolean> {
  const parts = relPath.split(/[/\\]/).filter(Boolean);
  let cur = baseDir;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part || part === ".") continue;
    cur = join(cur, part);
    const st = await lstat(cur).catch(() => null);
    if (st?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(cur))) return true;
  }
  return false;
}

async function hasAncestorSymlink(targetPath: string, workspace?: string): Promise<boolean> {
  const parentDir = dirname(resolve(targetPath));
  if (workspace) {
    const wsNorm = resolve(workspace);
    const rel = relative(wsNorm, parentDir);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      const wsStat = await lstat(wsNorm).catch(() => null);
      if (wsStat?.isSymbolicLink()) return true;
      if (rel && rel !== ".") {
        if (await hasSymlinkComponent(wsNorm, rel)) return true;
      }
      return false;
    }
  }
  const fsRoot = parse(parentDir).root;
  const relFromRoot = relative(fsRoot, parentDir);
  if (!relFromRoot || relFromRoot === ".") return false;
  return hasSymlinkComponent(fsRoot, relFromRoot);
}

async function hasAnySymlinkInDir(dirPath: string): Promise<boolean> {
  const queue: string[] = [dirPath];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) continue;
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => null);
    if (!entries) return true;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return true;
      if (entry.isDirectory()) {
        queue.push(join(cur, entry.name));
      }
    }
  }
  return false;
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  // Owner-only, flushed, at a temporary name never written through a link, and put in place by
  // a rename tried again while Windows refuses it for a moment.
  await writeFileDurably(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Gives a copy an undo restored at `tmp` the mode its file had (none recorded: left as it is)
 * and flushes it to the disk, through a handle opened without following a link at its name:
 * a mode set by name would follow one.
 */
async function settleRestoredCopy(tmp: string, mode: number | null): Promise<void> {
  const handle = await openNoFollow(tmp, fsConstants.O_WRONLY);
  try {
    if (mode !== null) await handle.chmod(mode).catch(() => undefined);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

interface SnapshotLocation {
  dir: string;
  /** The folder's name under the snapshot root: what a sealed copy is bound to. */
  dirName: string;
}

/**
 * Captures pre-mutation filesystem snapshots (native Btrfs/snapper/APFS/VSS/ReFS
 * when available plus an atomic CoW `COPYFILE_FICLONE` backup journal) and supports
 * SHA-256-verified one-click `undo(snapshotId)` restoration (F6.3).
 */
export class SnapshotUndoManager {
  private readonly snapshotRoot: string;
  private actionLog: ActionLog | undefined;
  private readonly home: string;
  private readonly privateDirs: readonly string[];
  private readonly enableNativeSnapshots: boolean;
  private readonly enableVss: boolean;
  private readonly maxFilesPerDir: number;
  private readonly maxTotalBytesPerDir: number;
  private readonly maxTotalSnapshotBytes: number;
  private readonly maxSnapshotCount: number;
  private readonly maxTmutilSnapshots: number;
  private readonly tmutilCooldownMs: number;
  private readonly ignoreDirNames: ReadonlySet<string>;
  private readonly platform: NodeJS.Platform;
  private readonly exec: SnapshotExecFn;
  private readonly now: () => Date;
  private readonly env: NodeJS.ProcessEnv;
  private readonly undoLocks = new Map<string, Promise<unknown>>();
  private readonly encryptedStore: EncryptedStore | null;
  private vault: SnapshotVault | null = null;
  private legacySealed: Promise<void> | null = null;
  /** No store, and not a test rig: no copy is kept and nothing under the root is touched. */
  private readonly refusesCopies: boolean;
  private warnedUnopened = false;
  private readonly legacySealingNow = new Map<string, Promise<void>>();
  /** What the last `ready()` left where it was under the snapshot folder (`leftBehind`). */
  private leftBehindNow: LeftBehind[] = [];

  constructor(options: SnapshotUndoManagerOptions) {
    this.snapshotRoot = resolve(options.snapshotRoot);
    this.encryptedStore = options.encryptedStore ?? null;
    this.refusesCopies = !this.encryptedStore && options.unsealedForTestsOnly !== true;
    this.actionLog = options.actionLog;
    this.home = options.home ?? homedir();
    this.privateDirs = options.privateDirs ?? [];
    this.enableNativeSnapshots = options.enableNativeSnapshots ?? true;
    this.enableVss = options.enableVss ?? false;
    this.maxFilesPerDir = options.maxFilesPerDir ?? DEFAULT_MAX_FILES;
    this.maxTotalBytesPerDir = options.maxTotalBytesPerDir ?? DEFAULT_MAX_TOTAL_BYTES;
    this.maxTotalSnapshotBytes =
      options.maxTotalSnapshotBytes ?? DEFAULT_MAX_TOTAL_SNAPSHOT_BYTES;
    this.maxSnapshotCount = options.maxSnapshotCount ?? DEFAULT_MAX_SNAPSHOT_COUNT;
    this.maxTmutilSnapshots = options.maxTmutilSnapshots ?? DEFAULT_MAX_TMUTIL_SNAPSHOTS;
    this.tmutilCooldownMs = options.tmutilCooldownMs ?? DEFAULT_TMUTIL_COOLDOWN_MS;
    this.ignoreDirNames = new Set(options.ignoreDirNames ?? DEFAULT_IGNORE_DIRS);
    this.platform = options.platform ?? process.platform;
    this.exec = options.exec ?? defaultExec;
    this.now = options.now ?? (() => new Date());
    this.env = options.env ?? process.env;
  }

  attachActionLog(actionLog: ActionLog): void {
    this.actionLog = actionLog;
  }

  private assertMayKeepCopies(): void {
    if (this.refusesCopies) throw new SnapshotSealingUnavailableError();
  }

  /**
   * The vault that seals what is kept here, or null without an `EncryptedStore`. Throws when
   * the store cannot unlock: nothing is then read or written in plain instead.
   */
  private sealingVault(): SnapshotVault | null {
    if (!this.encryptedStore) return null;
    this.vault ??= new SnapshotVault(this.encryptedStore, this.snapshotRoot);
    return this.vault;
  }

  /** Where a snapshot is kept. Sealed, its folder is named by a keyed digest of its id. */
  private locate(snapshotId: string): SnapshotLocation {
    const vault = this.sealingVault();
    const dirName = vault ? vault.dirName(snapshotId) : snapshotId;
    return { dir: join(this.snapshotRoot, dirName), dirName };
  }

  /** A snapshot's record, or null when there is none. Throws when it is there and does not open. */
  private async readRecordAt(loc: SnapshotLocation): Promise<SnapshotRecord | null> {
    const vault = this.sealingVault();
    const raw = vault
      ? await vault.readManifest(loc.dir, loc.dirName)
      : await readFile(join(loc.dir, "manifest.json"), "utf8").catch(() => null);
    if (!raw) return null;
    return JSON.parse(raw) as SnapshotRecord;
  }

  private async writeRecordAt(loc: SnapshotLocation, record: SnapshotRecord): Promise<void> {
    const vault = this.sealingVault();
    if (vault) await vault.writeManifest(loc.dir, loc.dirName, record);
    else await writeJsonAtomic(join(loc.dir, "manifest.json"), record);
  }

  /** Keeps a copy of `src` in the snapshot at `loc`: sealed with a store, a plain copy without. */
  private async storeCopy(
    src: string,
    loc: SnapshotLocation,
    backupRelPath: string,
  ): Promise<{ sha256: string; pieces?: number; usedReflink: boolean; usedApfsClone: boolean }> {
    const vault = this.sealingVault();
    if (vault) {
      const sealed = await vault.sealFile(src, loc.dir, loc.dirName, backupRelPath);
      return {
        sha256: sealed.sha256,
        pieces: sealed.pieces,
        usedReflink: false,
        usedApfsClone: false,
      };
    }
    const backupAbs = join(loc.dir, backupRelPath);
    const cloneInfo = await this.copyWithCow(src, backupAbs);
    return { sha256: await sha256File(backupAbs), ...cloneInfo };
  }

  /** SHA-256 of a kept copy's bytes, or null when it is missing or (sealed) does not open. */
  private async hashCopy(
    loc: SnapshotLocation,
    backupRelPath: string,
    pieces: number | undefined,
  ): Promise<string | null> {
    const vault = this.sealingVault();
    if (vault) return vault.hashCopy(loc.dir, loc.dirName, backupRelPath, pieces ?? 1);
    return sha256File(join(loc.dir, backupRelPath)).catch(() => null);
  }

  /** Writes a kept copy's bytes to the new file `dst`. */
  private async restoreCopy(
    loc: SnapshotLocation,
    backupRelPath: string,
    pieces: number | undefined,
    expectedSha256: string | null,
    dst: string,
  ): Promise<void> {
    const vault = this.sealingVault();
    if (!vault) {
      // Made new and owner-only, never through a link at its name (as a sealed copy's is).
      await copyFileNoFollow(join(loc.dir, backupRelPath), dst);
      return;
    }
    if (!expectedSha256) {
      throw new Error("Snapshot backup has no recorded digest; refused to restore it.");
    }
    await vault.openCopyTo(loc.dir, loc.dirName, backupRelPath, pieces ?? 1, dst, expectedSha256);
  }

  /**
   * Every snapshot folder there is, with its record (null when it has none or it does not
   * open). `unopened`: it has a record, and that record does not open here (damaged, sealed
   * under a key that is not this one, unreadable now) or answers to another folder's name.
   */
  private async snapshotFolders(): Promise<
    { loc: SnapshotLocation; record: SnapshotRecord | null; unopened: boolean }[]
  > {
    const dirs = await readdir(this.snapshotRoot, { withFileTypes: true }).catch(() => []);
    const pattern = this.encryptedStore ? SEALED_SNAPSHOT_DIR_RE : SNAPSHOT_ID_RE;
    const found: { loc: SnapshotLocation; record: SnapshotRecord | null; unopened: boolean }[] = [];
    for (const d of dirs) {
      if (!d.isDirectory() || !pattern.test(d.name)) continue;
      const loc: SnapshotLocation = { dir: join(this.snapshotRoot, d.name), dirName: d.name };
      let unopened = false;
      let record = await this.readRecordAt(loc).catch(() => {
        unopened = true;
        return null;
      });
      // A sealed folder answers only to the id its name was made from.
      if (record && this.locate(record.snapshotId).dirName !== d.name) {
        record = null;
        unopened = true;
      }
      found.push({ loc, record, unopened });
    }
    return found;
  }

  /**
   * With a store, when `snapshotId` has no sealed record: an older version's plain folder of
   * that id is still there when sealing it at start failed. It is tried again now, if the note
   * of what an older version left names it (`SNAPSHOT_UPGRADE_FILE`) and its record still
   * holds what it held then; a plain folder it does not name, or one whose record changed, is
   * left as it is, and the snapshot is not found. When the sealing fails again,
   * `SnapshotAwaitingSealError` says so (it is not "not found"), and the folder is kept.
   */
  private async sealLegacyNow(snapshotId: string): Promise<void> {
    const vault = this.sealingVault();
    const enc = this.encryptedStore;
    if (
      !vault ||
      !enc ||
      !SNAPSHOT_ID_RE.test(snapshotId) ||
      SEALED_SNAPSHOT_DIR_RE.test(snapshotId)
    ) {
      return;
    }
    // One attempt at a time for an id: two at once would remove each other's sealed copies.
    const running = this.legacySealingNow.get(snapshotId);
    if (running) return running;
    const attempt = (async () => {
      const legacyDir = join(this.snapshotRoot, snapshotId);
      if (!(await lstat(legacyDir).catch(() => null))?.isDirectory()) return;
      try {
        await this.underLegacySealingLock(async () => {
          // Another program may have sealed it while this one waited for the lock.
          if (!(await lstat(legacyDir).catch(() => null))?.isDirectory()) return;
          // Read under the lock, where alone it is changed.
          const note = await readOlderSnapshotsNote(enc);
          if (note.found !== "copies") return;
          const noted = note.copies.get(snapshotId);
          if (noted === undefined) return;
          const outcome = await this.sealLegacySnapshot(snapshotId, vault, noted);
          const owed = new Map(note.copies);
          owed.delete(snapshotId);
          await this.keepOlderSnapshotsNote(enc, owed);
          if (outcome === "changed") this.nameChangedSinceNoted([snapshotId]);
        });
      } catch (error) {
        if (error instanceof KeyUnavailableError) throw error;
        throw new SnapshotAwaitingSealError(snapshotId, error);
      }
    })().finally(() => this.legacySealingNow.delete(snapshotId));
    this.legacySealingNow.set(snapshotId, attempt);
    return attempt;
  }

  /**
   * With a store: notes, at the first start that looks, which plain snapshots an older version
   * left under the snapshot folder (`noteOlderSnapshots`); then seals those it names, removes
   * their plain copies, and leaves every other plain folder where it is, named in `leftBehind`.
   * Every public method waits for it; her daemon also calls it at start, so they do not sit
   * there until the next snapshot. Rejects (and writes nothing) when the store cannot unlock.
   */
  ready(): Promise<void> {
    if (!this.encryptedStore) return Promise.resolve();
    this.legacySealed ??= this.sealLegacySnapshots().catch((error: unknown) => {
      this.legacySealed = null;
      throw error;
    });
    return this.legacySealed;
  }

  /**
   * The plain folders under the snapshot folder that `ready()` left where they are, never
   * sealed and never offered for undo, as paths relative to her data folder: none of them is
   * one the note of what an older version left names (`SNAPSHOT_UPGRADE_FILE`).
   */
  leftBehind(): readonly LeftBehind[] {
    return this.leftBehindNow;
  }

  /**
   * The plain snapshot folders under the snapshot folder, by name (an older version's ids).
   * None when it is not there; when it cannot be read, none either, or with `strict` the error.
   */
  private async legacySnapshotNames(strict = false): Promise<string[]> {
    const dirs = await readdir(this.snapshotRoot, { withFileTypes: true }).catch(
      (error: unknown) => {
        if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return [];
      },
    );
    return dirs
      .filter((d) => d.isDirectory() && isOlderPlainSnapshotName(d.name))
      .map((d) => d.name);
  }

  /** A plain folder of this id is there that no sealing will take: it is left where it is. */
  private async plainFolderLeftBehind(snapshotId: string): Promise<boolean> {
    if (!this.encryptedStore || !isOlderPlainSnapshotName(snapshotId)) return false;
    return (
      (await lstat(join(this.snapshotRoot, snapshotId)).catch(() => null))?.isDirectory() === true
    );
  }

  /**
   * Writes the note of what an older version left with only `owed` in it, when that is less
   * than it holds. Only run holding the sealing lock. A failure is said, not thrown: the ids it
   * still names have no plain folder, a sealed one, or one that is not what was noted (which
   * is never sealed), and the next start drops them.
   */
  private async keepOlderSnapshotsNote(
    enc: EncryptedStore,
    owed: ReadonlyMap<string, NotedRecord>,
  ): Promise<void> {
    try {
      await writeOlderSnapshotsNote(enc, owed);
    } catch (error) {
      if (error instanceof KeyUnavailableError) throw error;
      console.warn(
        `[snapshots] the note of the undo copies an older version left could not be brought up to date (${sealingErrorCode(error)}); the next start tries again.`,
      );
    }
  }

  /** Names, in `leftBehind` and in her log, the plain folders this start left where they are. */
  private nameLeftBehind(names: readonly string[], note: OlderSnapshotsNote): void {
    if (names.length === 0) return;
    for (const name of names) {
      this.leftBehindNow.push({ path: posix.join(SNAPSHOTS_DIR, name), why: "not-recognised" });
    }
    const why =
      note.found === "none"
        ? "there is no note of what an older version left there"
        : note.found === "unopened"
          ? `the note of what an older version left there does not open (${note.code})`
          : "the note of what an older version left there does not name them";
    console.warn(
      `[snapshots] ${names.length} plain folder(s) in the snapshot folder were left where they are, never sealed or offered for undo (${why}): ${names
        .map((name) => posix.join(SNAPSHOTS_DIR, name))
        .join(", ")}.`,
    );
  }

  /**
   * Names the plain folders the note named whose record is not what it held when noted: they
   * are not what an older version left, so they are left where they are, as any other is.
   */
  private nameChangedSinceNoted(names: readonly string[]): void {
    if (names.length === 0) return;
    for (const name of names) {
      this.leftBehindNow.push({ path: posix.join(SNAPSHOTS_DIR, name), why: "not-recognised" });
    }
    console.warn(
      `[snapshots] ${names.length} plain folder(s) in the snapshot folder were left where they are, never sealed or offered for undo (their record is not what it was when an older version's copies were noted): ${names
        .map((name) => posix.join(SNAPSHOTS_DIR, name))
        .join(", ")}.`,
    );
  }

  /**
   * Runs `fn` as the one program of hers sealing an older version's snapshots: the app, the
   * background service and the `astra` command may each start at once on the first start
   * after an update, and two sealings of one snapshot would each remove what the other made.
   * A program that finds the lock held waits for it, then finds nothing left to seal.
   */
  private underLegacySealingLock<T>(fn: () => Promise<T>): Promise<T> {
    return withExclusiveLockFile(join(this.snapshotRoot, LEGACY_SEALING_LOCK_FILE), fn, {
      heldTooLong: (pid) =>
        Object.assign(
          new Error(
            `Another of her programs${pid !== null ? ` (${pid})` : ""} has been sealing the undo copies an older version left for a long time; they are left as they are until it is done.`,
          ),
          { code: "ESNAPSHOTSEALINGBUSY" },
        ),
    });
  }

  private async sealLegacySnapshots(): Promise<void> {
    const enc = this.encryptedStore;
    if (!enc) return;
    this.leftBehindNow = [];
    // First, at the first start that looks: which plain folders an older version left here.
    // Throws, writing nothing, when the store cannot unlock.
    noteOlderSnapshots(enc, this.snapshotRoot);
    const names = await readdir(this.snapshotRoot).catch(() => [] as string[]);
    const plain = await this.legacySnapshotNames();
    const unfinished =
      names.includes(LEGACY_SEALING_LOCK_FILE) ||
      names.some((name) => LEGACY_SEALING_WORK_DIR_RE.test(name));
    const note = await readOlderSnapshotsNote(enc);
    if (!unfinished && !(note.found === "copies" && note.copies.size > 0)) {
      // Nothing is owed: what plain folders there are stay where they are, untouched.
      this.nameLeftBehind(plain, note);
      return;
    }
    // Throws when the store cannot unlock, before anything is written here.
    const vault = this.sealingVault();
    if (!vault) return;
    await this.underLegacySealingLock(async () => {
      // Holding the lock, nobody else is sealing: a working folder here is what a sealing that
      // was cut short (a crash, a power cut) left. Its plain snapshot is still beside it, so
      // one that cannot be taken away now is only said, and sealing goes on under new names.
      const notCleared: string[] = [];
      for (const name of await readdir(this.snapshotRoot).catch(() => [] as string[])) {
        if (LEGACY_SEALING_WORK_DIR_RE.test(name)) {
          await rm(join(this.snapshotRoot, name), { recursive: true, force: true }).catch(
            (error: unknown) => {
              notCleared.push(sealingErrorCode(error));
            },
          );
        }
      }
      if (notCleared.length > 0) {
        console.warn(
          `[snapshots] ${notCleared.length} folder(s) an earlier sealing left unfinished could not be removed (${[...new Set(notCleared)].join(", ")}); the next start tries again.`,
        );
      }
      // Looked at again under the lock: another program may have sealed them while this waited.
      // Only what the note names is sealed; the note itself is only ever changed here.
      const noteNow = await readOlderSnapshotsNote(enc);
      const owed = new Map(noteNow.found === "copies" ? noteNow.copies : []);
      const before = owed.size;
      const failed: string[] = [];
      const left: string[] = [];
      const changed: string[] = [];
      for (const name of await this.legacySnapshotNames()) {
        const noted = owed.get(name);
        if (noted === undefined) {
          left.push(name);
          continue;
        }
        try {
          if ((await this.sealLegacySnapshot(name, vault, noted)) === "changed") changed.push(name);
          owed.delete(name);
        } catch (error) {
          if (error instanceof KeyUnavailableError) throw error;
          failed.push(sealingErrorCode(error));
        }
      }
      // An id whose plain folder is gone (sealed by another program, or removed) is done with;
      // not one of them is dropped when the folder cannot be read now.
      const stillPlain = await this.legacySnapshotNames(true).catch(() => null);
      if (stillPlain) {
        for (const id of [...owed.keys()]) if (!stillPlain.includes(id)) owed.delete(id);
      }
      if (noteNow.found === "copies" && owed.size < before) {
        await this.keepOlderSnapshotsNote(enc, owed);
      }
      if (failed.length > 0) {
        console.warn(
          `[snapshots] ${failed.length} snapshot(s) from an older version could not be sealed (${[...new Set(failed)].join(", ")}) and were left as they are; the next start tries again.`,
        );
      }
      this.nameLeftBehind(left, noteNow);
      this.nameChangedSinceNoted(changed);
    });
  }

  /**
   * One older snapshot: sealed under the id it always had, checked, and its plain folder
   * removed. The folder is removed unsealed only when there is plainly nothing an undo could
   * go by: no record at all, or one that is not JSON. A record that cannot be read now (no
   * permission, a disk error, too many open files) or is not one this version knows throws,
   * and the folder is kept as it is: it may be the only copy of the user's file.
   *
   * Only ever run holding the sealing lock (`underLegacySealingLock`). It is sealed into a
   * working folder of its own, its record written last and read back, and only then put in
   * place under its sealed name, so a sealed folder never shows without its record; the plain
   * folder is removed once the record opens there.
   *
   * `noted` is what its record held when the note of what an older version left was made
   * (`noteOlderSnapshots`). A record that holds something else now was not left by an older
   * version: nothing is sealed or removed, and it answers `changed`.
   */
  private async sealLegacySnapshot(
    snapshotId: string,
    vault: SnapshotVault,
    noted: NotedRecord,
  ): Promise<"done" | "changed"> {
    const legacyDir = join(this.snapshotRoot, snapshotId);
    let raw: Buffer;
    try {
      raw = await readFileNoFollow(join(legacyDir, "manifest.json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.removeLegacySnapshotDir(legacyDir);
      return "done";
    }
    // Noted as it was then; one that could not be read then is taken as it is now.
    if (noted !== "unread" && notedRecordOf(raw) !== noted) return "changed";
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      await this.removeLegacySnapshotDir(legacyDir);
      return "done";
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !Array.isArray((parsed as { targets?: unknown }).targets)
    ) {
      throw new Error("its record is not one this version can read");
    }
    const record = parsed as SnapshotRecord;

    const loc = this.locate(snapshotId);
    if ((await lstat(loc.dir).catch(() => null)) !== null) {
      // An earlier start got this far: finished if its sealed record opens.
      if (await this.readRecordAt(loc).catch(() => null)) {
        await this.removeLegacySnapshotDir(legacyDir);
        return "done";
      }
      // A sealed folder without a record that opens, which an older version of this sealing
      // left when it was cut short. It is made again: this program holds the lock, so nobody
      // else is making it, and the plain folder it was made from (whose record was just read)
      // is still here, so nothing is lost with it.
      await rm(loc.dir, { recursive: true, force: true });
    }

    const work = join(this.snapshotRoot, `.seal-${randomBytes(16).toString("hex")}`);
    await mkdir(work, { mode: 0o700 });
    try {
      await this.sealLegacyInto(work, legacyDir, snapshotId, record, loc, vault);
      await rename(work, loc.dir);
    } catch (error) {
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    if (!(await this.readRecordAt(loc))) {
      throw new Error("Could not verify the sealed record of an older snapshot.");
    }
    await this.removeLegacySnapshotDir(legacyDir);
    return "done";
  }

  /**
   * Seals the plain snapshot in `legacyDir` into the working folder `work`, bound to the
   * sealed name it is going to have (`loc`), and reads its record back from there.
   */
  private async sealLegacyInto(
    work: string,
    legacyDir: string,
    snapshotId: string,
    record: SnapshotRecord,
    loc: SnapshotLocation,
    vault: SnapshotVault,
  ): Promise<void> {
    const sealCopy = async (oldRel: string, newRel: string): Promise<number | undefined> => {
      const src = resolve(legacyDir, oldRel);
      if (!isInside(src, legacyDir) || (await hasSymlinkComponent(legacyDir, oldRel))) {
        return undefined;
      }
      let sealed: SealedCopy;
      try {
        sealed = await vault.sealFile(src, work, loc.dirName, newRel);
      } catch (error) {
        // A copy that was already gone stays gone: undo reports it, as it did before. Anything
        // else missing (the working folder itself) stops this sealing, and the plain one stays.
        if (
          (error as NodeJS.ErrnoException).code === "ENOENT" &&
          (await lstat(src).catch(() => null)) === null
        ) {
          return undefined;
        }
        throw error;
      }
      if ((await vault.hashCopy(work, loc.dirName, newRel, sealed.pieces)) !== sealed.sha256) {
        throw new Error("Could not verify the sealed copy of an older snapshot.");
      }
      return sealed.pieces;
    };

    const targets: SnapshotTargetEntry[] = [];
    for (let idx = 0; idx < record.targets.length; idx += 1) {
      const target = record.targets[idx];
      if (!target) continue;
      const next: SnapshotTargetEntry = { ...target };
      delete next.backupPieces;
      if (target.backupRelPath) {
        const newRel = `files/t${idx}`;
        const pieces = await sealCopy(target.backupRelPath, newRel);
        next.backupRelPath = newRel;
        if (pieces !== undefined) next.backupPieces = pieces;
      }
      if (target.dirManifest) {
        const items: SnapshotDirFileEntry[] = [];
        for (let fIdx = 0; fIdx < target.dirManifest.length; fIdx += 1) {
          const item = target.dirManifest[fIdx];
          if (!item) continue;
          const newRel = `files/d${idx}/f${fIdx}`;
          const pieces = await sealCopy(item.backupRelPath, newRel);
          items.push({
            relPath: item.relPath,
            sha256: item.sha256,
            sizeBytes: item.sizeBytes,
            mode: item.mode,
            backupRelPath: newRel,
            ...(pieces !== undefined ? { backupPieces: pieces } : {}),
          });
        }
        next.dirManifest = items;
      }
      targets.push(next);
    }

    const sealedRecord: SnapshotRecord = { ...record, snapshotId, targets };
    // A plain record's leave to change private places is only as good as the plain file that
    // claims it: anyone who could write there could have put it in. So none is carried over,
    // and undo checks its places as a capture's (`undoRefusal`). An older version gave it only
    // to the copy an undo made first; undoing that copy now changes no private place back.
    delete sealedRecord.allowPrivate;
    if (sealedRecord.backend === "btrfs-subvolume" || sealedRecord.backend === "refs-clone") {
      // That copy of the whole folder sat inside the snapshot folder in plain; it goes with it.
      sealedRecord.backend = "cow-journal";
      delete sealedRecord.nativeRef;
    }
    // Written last: a working folder with a record that opens has every copy in it.
    await vault.writeManifest(work, loc.dirName, sealedRecord);
    if (!(await vault.readManifest(work, loc.dirName))) {
      throw new Error("Could not verify the sealed record of an older snapshot.");
    }
  }

  private async removeLegacySnapshotDir(legacyDir: string): Promise<void> {
    const subvolume = join(legacyDir, "native-subvol");
    if ((await lstat(subvolume).catch(() => null))?.isDirectory()) {
      // A read-only Btrfs snapshot cannot be emptied file by file.
      await this.exec("btrfs", ["subvolume", "delete", subvolume], { timeoutMs: 8000 }).catch(
        () => undefined,
      );
    }
    await rm(legacyDir, { recursive: true, force: true });
    if ((await lstat(legacyDir).catch(() => null)) !== null) {
      throw new Error("An older plain snapshot could not be removed.");
    }
  }

  private policyContext(workspace?: string): PolicyContext {
    return {
      workspace: workspace ?? this.snapshotRoot,
      home: this.home,
      privateDirs: this.privateDirs,
    };
  }

  private async assertSafeTarget(rawPath: string, workspace?: string, allowPrivate = false): Promise<string> {
    const trimmed = rawPath.trim();
    const uriDecoded = decodeFileUriInput(trimmed);
    const pctDecoded = safePercentDecode(uriDecoded !== trimmed ? uriDecoded : trimmed);
    const reDecoded = decodeFileUriInput(pctDecoded);
    let slashNorm = reDecoded
      .replace(/\\/g, "/")
      .replace(/^\/([a-zA-Z]:\/)/, "$1")
      .replace(/^\/+(?=~(?:\/|$))/, "");
    if (this.platform !== "win32") {
      slashNorm = slashNorm.replace(/^[a-zA-Z]:(?=~(?:\/|$))/, "");
    }
    const expanded =
      slashNorm === "~"
        ? this.home
        : slashNorm.startsWith("~/")
          ? join(this.home, slashNorm.slice(2))
          : reDecoded;
    const ctx = this.policyContext(workspace);
    if (
      !allowPrivate &&
      (isSensitivePath(trimmed) ||
        isPrivatePath(trimmed, ctx) ||
        isSensitivePath(reDecoded) ||
        isPrivatePath(reDecoded, ctx))
    ) {
      throw new SnapshotTargetRefusedError(
        `Snapshot refused: "${rawPath}" is a private or sensitive path.`,
        "private",
      );
    }
    const wsRaw = resolve(workspace ?? process.cwd());
    const wsCanon = await canonical(wsRaw);
    let candidatePath: string;
    if (isAbsolute(expanded)) {
      candidatePath = expanded;
    } else {
      const base = wsCanon === "/" ? "" : wsCanon.replace(/(?<![/\\])[/\\]+$/, "");
      candidatePath = `${base}/${expanded}`;
    }
    const absRaw = resolve(candidatePath);
    const rawLstat = await lstat(absRaw).catch(() => null);
    if (rawLstat?.isSymbolicLink()) {
      throw new SnapshotTargetRefusedError(
        `Snapshot refused: target "${absRaw}" is a symbolic link.`,
        "link",
      );
    }

    if (!isAbsolute(expanded)) {
      let cur = wsCanon;
      for (const part of expanded.split(/[/\\]+/).filter(Boolean)) {
        if (part === ".") continue;
        if (part === "..") {
          cur = dirname(cur);
          continue;
        }
        cur = join(cur, part);
        const st = await lstat(cur).catch(() => null);
        if (st?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(cur))) {
          throw new SnapshotTargetRefusedError(
            `Snapshot refused: target "${absRaw}" traverses a symbolic link.`,
            "link",
          );
        }
      }
    }

    // Reject any symlink component from workspace (resolved once) down to absRaw, or from
    // filesystem root down to absRaw if target lies outside workspace.
    const relFromWsRaw = relative(wsRaw, absRaw);
    const relFromWsCanon = relative(wsCanon, absRaw);
    const insideWsRaw =
      relFromWsRaw === "" || (!relFromWsRaw.startsWith("..") && !isAbsolute(relFromWsRaw));
    const insideWsCanon =
      relFromWsCanon === "" || (!relFromWsCanon.startsWith("..") && !isAbsolute(relFromWsCanon));
    if (insideWsRaw && relFromWsRaw !== "") {
      if (await hasSymlinkComponent(wsCanon, relFromWsRaw)) {
        throw new SnapshotTargetRefusedError(
          `Snapshot refused: target "${absRaw}" traverses a symbolic link.`,
          "link",
        );
      }
    } else if (insideWsCanon && relFromWsCanon !== "") {
      if (await hasSymlinkComponent(wsCanon, relFromWsCanon)) {
        throw new SnapshotTargetRefusedError(
          `Snapshot refused: target "${absRaw}" traverses a symbolic link.`,
          "link",
        );
      }
    } else if (!insideWsRaw && !insideWsCanon) {
      const fsRoot = parse(absRaw).root;
      const relFromRoot = relative(fsRoot, absRaw);
      if (relFromRoot && relFromRoot !== "." && (await hasSymlinkComponent(fsRoot, relFromRoot))) {
        throw new SnapshotTargetRefusedError(
          `Snapshot refused: target "${absRaw}" traverses a symbolic link.`,
          "link",
        );
      }
    }

    const resolved = await canonical(candidatePath);
    if (isBroadPath(absRaw, this.home) || isBroadPath(resolved, this.home)) {
      throw new SnapshotTargetRefusedError(
        `Snapshot refused: "${resolved}" is a broad system or home directory.`,
        "broad",
      );
    }
    if (
      !allowPrivate &&
      (isSensitivePath(absRaw) ||
        isSensitivePath(resolved) ||
        isPrivatePath(absRaw, ctx) ||
        isPrivatePath(resolved, ctx))
    ) {
      throw new SnapshotTargetRefusedError(
        `Snapshot refused: "${resolved}" is a private or sensitive path.`,
        "private",
      );
    }
    if (isAbsolute(expanded)) return absRaw;
    const wsRoot = parse(wsRaw).root;
    const wsRelFromRoot = relative(wsRoot, wsRaw);
    const wsHasUserSymlink =
      Boolean(wsRelFromRoot) &&
      wsRelFromRoot !== "." &&
      (await hasSymlinkComponent(wsRoot, wsRelFromRoot));
    return wsHasUserSymlink ? resolved : resolve(wsRaw, expanded);
  }

  /**
   * Why an undo of `record` must not run at all, or null. Each place it names is checked as a
   * capture checks a place (`assertSafeTarget`), under the record's own leave to change private
   * places: a record without it was not made with it. No capture, of this version or an older
   * one, ever asked for that leave; only the copy an undo makes of what it is about to change
   * has it (see the pre-undo snapshot below), and its places lie inside the ones it was made
   * for; one sealed from an older version's plain record never has it (`sealLegacyInto`). A
   * place must be written as a capture records it (absolute, already resolved), and each
   * file of a copied folder must lie inside that folder. A link found on the way now is not a
   * refusal here: the plan below skips that one place, and says so.
   */
  private async undoRefusal(record: SnapshotRecord): Promise<string | null> {
    const allowPrivate = record.allowPrivate === true;
    const workspace = typeof record.workspace === "string" ? record.workspace : undefined;
    const targets: unknown = record.targets;
    if (!Array.isArray(targets)) return UNDO_REFUSAL_REASONS.form;
    for (const target of targets as SnapshotTargetEntry[]) {
      const path: unknown = target?.path;
      if (
        typeof path !== "string" ||
        !isAbsolute(path) ||
        resolve(path) !== path ||
        !["file", "directory", "missing"].includes(target.kind)
      ) {
        return UNDO_REFUSAL_REASONS.form;
      }
      try {
        if ((await this.assertSafeTarget(path, workspace, allowPrivate)) !== path) {
          return UNDO_REFUSAL_REASONS.form;
        }
      } catch (error) {
        if (!(error instanceof SnapshotTargetRefusedError)) return UNDO_REFUSAL_REASONS.unchecked;
        if (error.refusal !== "link") return UNDO_REFUSAL_REASONS[error.refusal];
      }
      const items: unknown = target.dirManifest ?? [];
      if (!Array.isArray(items)) return UNDO_REFUSAL_REASONS.form;
      for (const item of items as SnapshotDirFileEntry[]) {
        const rel: unknown = item?.relPath;
        if (
          typeof rel !== "string" ||
          rel === "" ||
          rel.includes("\0") ||
          isAbsolute(rel) ||
          rel.split(/[/\\]/).some((part) => part === "..")
        ) {
          return UNDO_REFUSAL_REASONS.outside;
        }
        // By name only: a link met inside the folder now is the plan's to skip, as above.
        const back = relative(path, resolve(path, rel));
        if (back === "" || back.startsWith("..") || isAbsolute(back)) {
          return UNDO_REFUSAL_REASONS.outside;
        }
      }
    }
    return null;
  }

  private async copyWithCow(src: string, dst: string): Promise<{ usedReflink: boolean; usedApfsClone: boolean }> {
    await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
    if (this.platform === "darwin") {
      try {
        await this.exec("cp", ["-c", src, dst], { timeoutMs: 5000 });
        return { usedReflink: false, usedApfsClone: true };
      } catch {
        // Fallback to standard copyFile below.
      }
    }
    if (this.platform === "linux") {
      try {
        await copyFile(src, dst, fsConstants.COPYFILE_FICLONE_FORCE);
        return { usedReflink: true, usedApfsClone: false };
      } catch {
        // Not on Btrfs/XFS or cross-filesystem; fall back cleanly.
      }
    }
    await copyFile(src, dst);
    return { usedReflink: false, usedApfsClone: false };
  }

  private async tryNativeDirectorySnapshot(
    targetDir: string,
    snapshotDir: string,
    snapshotId: string,
  ): Promise<{ backend: SnapshotBackend; nativeRef: string } | null> {
    if (!this.enableNativeSnapshots) return null;

    // A Btrfs subvolume snapshot or a ReFS clone would be a readable copy of the whole folder
    // inside the snapshot folder; with a store, only sealed copies are kept there.
    const mayKeepPlainCopies = this.encryptedStore === null;

    if (this.platform === "linux") {
      // 1. Btrfs subvolume snapshot (only succeeds if targetDir is an actual Btrfs subvolume and permitted).
      if (mayKeepPlainCopies) {
        try {
          await this.exec("btrfs", ["subvolume", "show", targetDir], { timeoutMs: 3000 });
          const snapSubvol = join(snapshotDir, "native-subvol");
          await this.exec("btrfs", ["subvolume", "snapshot", "-r", targetDir, snapSubvol], {
            timeoutMs: 8000,
          });
          return { backend: "btrfs-subvolume", nativeRef: snapSubvol };
        } catch {
          // Not a subvolume or unprivileged; try snapper next.
        }
      }

      // 2. Snapper CLI if a matching non-root config exists and succeeds unprivileged.
      try {
        const list = await this.exec("snapper", ["--no-dbus", "list-configs"], { timeoutMs: 3000 });
        const lines = list.stdout.split(/\r?\n/).slice(2);
        for (const line of lines) {
          const parts = line.split("|").map((s) => s.trim());
          const cfgName = parts[0];
          const subvol = parts[1];
          if (!cfgName || !subvol || subvol === "/") continue;
          if (isInside(targetDir, subvol)) {
            const created = await this.exec(
              "snapper",
              ["--no-dbus", "-c", cfgName, "create", "--print-number", "--description", snapshotId],
              { timeoutMs: 5000 },
            );
            const snapNum = created.stdout.trim();
            if (/^\d+$/.test(snapNum)) {
              return { backend: "snapper", nativeRef: `${cfgName}:${snapNum}` };
            }
          }
        }
      } catch {
        // Snapper unavailable or unprivileged.
      }
      return null;
    }

    if (this.platform === "darwin") {
      if (this.maxTmutilSnapshots <= 0) return null;
      const existingTmutil = (await this.listSnapshots(Math.max(this.maxSnapshotCount, 200)))
        .filter((rec) => rec.backend === "apfs-tmutil");
      if (existingTmutil.length > 0) {
        const latestMs = Date.parse(existingTmutil[0]?.createdAt ?? "");
        if (
          Number.isFinite(latestMs) &&
          this.tmutilCooldownMs > 0 &&
          this.now().getTime() - latestMs < this.tmutilCooldownMs
        ) {
          return null;
        }
      }
      if (existingTmutil.length >= this.maxTmutilSnapshots) {
        const oldestFirst = [...existingTmutil].sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt),
        );
        while (oldestFirst.length >= this.maxTmutilSnapshots) {
          const oldest = oldestFirst.shift();
          if (!oldest) break;
          const dateToken = extractTmutilDate(oldest.nativeRef);
          if (dateToken) {
            await this.exec("tmutil", ["deletelocalsnapshots", dateToken], {
              timeoutMs: 8000,
            }).catch(() => undefined);
          }
          const updatedOld: SnapshotRecord = { ...oldest, backend: "cow-journal" };
          delete updatedOld.nativeRef;
          await this.writeRecordAt(this.locate(oldest.snapshotId), updatedOld).catch(
            () => undefined,
          );
        }
      }
      try {
        const out = await this.exec("tmutil", ["localsnapshot"], { timeoutMs: 8000 });
        const ref = out.stdout.trim() || `tmutil:${snapshotId}`;
        return { backend: "apfs-tmutil", nativeRef: ref };
      } catch {
        return null;
      }
    }

    if (this.platform === "win32") {
      const vol = await detectWindowsRefsVolume(targetDir, this.exec, "win32", this.env);
      const srcDrive = extractWindowsDriveLetter(targetDir);
      const dstDrive = extractWindowsDriveLetter(snapshotDir);
      if (
        mayKeepPlainCopies &&
        vol?.isReFS &&
        vol.supportsBlockCloning &&
        srcDrive &&
        dstDrive &&
        srcDrive === dstDrive
      ) {
        try {
          const refsBackupDir = join(snapshotDir, "native-refs");
          const contract = buildRefsCloneContract(targetDir, refsBackupDir, vol, this.env);
          await this.exec(contract.program, contract.args, { timeoutMs: 15_000 });
          return { backend: "refs-clone", nativeRef: refsBackupDir };
        } catch {
          // Fall through to VSS or CoW journal.
        }
      }
      if (this.enableVss) {
        try {
          const vss = buildVssShadowCreateContract(targetDir, this.env);
          const out = await this.exec(vss.program, vss.args, { timeoutMs: 15_000 });
          const shadowId = out.stdout.trim() || `vss:${snapshotId}`;
          return { backend: "vss", nativeRef: shadowId };
        } catch {
          // Fall back to CoW journal.
        }
      }
    }

    return null;
  }

  private async collectDirectoryInventory(
    dirPath: string,
    snapshotRootCanonical: string,
    options: { copyLimit?: number; byteLimit?: number; maxInventory?: number } = {},
  ): Promise<{
    files: { relPath: string; absPath: string; sizeBytes: number; mode: number }[];
    allRelPaths: string[];
    allDirRelPaths: string[];
    truncated: boolean;
    inventoryTruncated: boolean;
    captureErrors: { path: string; reason: string }[];
    omittedEntries: { path: string; reason: string }[];
  }> {
    const copyLimit = options.copyLimit ?? this.maxFilesPerDir;
    const byteLimit = options.byteLimit ?? this.maxTotalBytesPerDir;
    const maxInventory = options.maxInventory ?? MAX_INVENTORY_ENTRIES;
    const rootCanon = await canonical(dirPath);
    const files: { relPath: string; absPath: string; sizeBytes: number; mode: number }[] = [];
    const allRelPaths: string[] = [];
    const allDirRelPaths: string[] = [];
    const captureErrors: { path: string; reason: string }[] = [];
    const omittedEntries: { path: string; reason: string }[] = [];
    const queue: string[] = [""];
    let totalBytes = 0;
    let truncated = false;
    let inventoryTruncated = false;

    while (queue.length > 0) {
      const relDir = queue.shift();
      if (relDir === undefined) break;
      const absDir = relDir === "" ? rootCanon : join(rootCanon, relDir);
      let entries;
      try {
        entries = await readdir(absDir, { withFileTypes: true });
      } catch (err) {
        captureErrors.push({
          path: absDir,
          reason: err instanceof Error ? err.message : String(err),
        });
        truncated = true;
        inventoryTruncated = true;
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const abs = join(absDir, entry.name);
        if (entry.isSymbolicLink()) {
          omittedEntries.push({
            path: abs,
            reason: "Symbolic link was omitted from directory snapshot.",
          });
          continue;
        }
        if (!isInside(abs, rootCanon)) continue;
        if (isInside(abs, snapshotRootCanonical)) continue;
        const rel = relDir === "" ? entry.name : posix.join(relDir, entry.name);
        if (entry.isDirectory()) {
          if (this.ignoreDirNames.has(entry.name)) {
            omittedEntries.push({
              path: abs,
              reason: `Ignored directory "${entry.name}" was omitted from directory snapshot.`,
            });
            continue;
          }
          if (allDirRelPaths.length >= maxInventory) {
            inventoryTruncated = true;
            truncated = true;
            break;
          }
          allDirRelPaths.push(rel);
          queue.push(rel);
        } else if (entry.isFile()) {
          if (allRelPaths.length >= maxInventory) {
            inventoryTruncated = true;
            truncated = true;
            break;
          }
          allRelPaths.push(rel);
          if (copyLimit <= 0) continue;
          if (files.length >= copyLimit) {
            truncated = true;
            continue;
          }
          const { stat: st, error: stErr } = await lstatSafe(abs);
          if (stErr) {
            captureErrors.push({ path: abs, reason: stErr });
            truncated = true;
            continue;
          }
          if (!st || st.isSymbolicLink() || !st.isFile()) continue;
          if (totalBytes + st.size > byteLimit) {
            truncated = true;
            continue;
          }
          totalBytes += st.size;
          files.push({
            relPath: rel,
            absPath: abs,
            sizeBytes: st.size,
            mode: st.mode & 0o777,
          });
        }
      }
      if (inventoryTruncated) break;
    }
    return {
      files,
      allRelPaths,
      allDirRelPaths,
      truncated,
      inventoryTruncated,
      captureErrors,
      omittedEntries,
    };
  }

  private async pruneSnapshots(preserveIds: ReadonlySet<string> = new Set()): Promise<void> {
    const entries: {
      snapshotId: string;
      dir: string;
      bytes: number;
      sortKey: string;
      record: SnapshotRecord | null;
      unopened: boolean;
      beingMade: boolean;
    }[] = [];

    for (const { loc, record, unopened } of await this.snapshotFolders()) {
      const snapDir = loc.dir;
      // No record: a snapshot being made now (by this program or another of hers), or one a
      // capture cut short left. Left, nothing can ever be undone to it and it goes now; while
      // it may be being made, it is never let go.
      const beingMade = record === null && !unopened;
      if (beingMade && (await this.recordlessAbandoned(snapDir))) {
        await rm(snapDir, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      const st = await lstat(snapDir).catch(() => null);
      const bytes = await computeDirSizeBytes(snapDir);
      const sortKey = record?.createdAt ?? (st ? new Date(st.mtimeMs).toISOString() : "");
      entries.push({
        // Without a store the folder is named by the id; sealed, the id is in the record.
        snapshotId: this.encryptedStore ? (record?.snapshotId ?? loc.dirName) : loc.dirName,
        dir: snapDir,
        bytes,
        sortKey,
        record,
        unopened,
        beingMade,
      });
    }
    // A snapshot whose record does not open here is not known to be old: it may be the only
    // copy of a file, sealed under a key that is not this one. It is never pruned.
    const unopenedCount = entries.filter((e) => e.unopened).length;
    if (unopenedCount > 0 && !this.warnedUnopened) {
      this.warnedUnopened = true;
      console.warn(
        `[snapshots] ${unopenedCount} undo cop${unopenedCount === 1 ? "y does" : "ies do"} not open with the key here; kept as they are, never pruned.`,
      );
    }

    const protectedIds = new Set<string>(preserveIds);
    for (const entry of entries) {
      if (protectedIds.has(entry.snapshotId) && entry.record?.preUndoSnapshotId) {
        protectedIds.add(entry.record.preUndoSnapshotId);
      }
    }

    entries.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
    let totalBytes = entries.reduce((sum, e) => sum + e.bytes, 0);

    while (totalBytes > this.maxTotalSnapshotBytes || entries.length > this.maxSnapshotCount) {
      const idx = entries.findIndex(
        (e) => !e.unopened && !e.beingMade && !protectedIds.has(e.snapshotId),
      );
      if (idx === -1) break;
      const [victim] = entries.splice(idx, 1);
      if (!victim) break;
      if (victim.record?.backend === "apfs-tmutil") {
        const dateToken = extractTmutilDate(victim.record.nativeRef);
        if (dateToken) {
          await this.exec("tmutil", ["deletelocalsnapshots", dateToken], {
            timeoutMs: 8000,
          }).catch(() => undefined);
        }
      } else if (victim.record?.backend === "btrfs-subvolume" && victim.record.nativeRef) {
        await this.exec("btrfs", ["subvolume", "delete", victim.record.nativeRef], {
          timeoutMs: 8000,
        }).catch(() => undefined);
      }
      await rm(victim.dir, { recursive: true, force: true }).catch(() => undefined);
      totalBytes -= victim.bytes;
    }
  }

  /**
   * Whether a snapshot folder with no record was left by a capture that will never finish:
   * nothing in it changed for an hour and the program it names is gone, or nothing in it
   * changed for a week. Otherwise it may be one being made now and is kept: keeping one too
   * long costs room, taking one away loses the only copy of a file as it was.
   */
  private async recordlessAbandoned(dir: string): Promise<boolean> {
    const idleMs = Date.now() - (await newestChangeMs(dir));
    if (idleMs > RECORDLESS_FORGOTTEN_MS) return true;
    if (idleMs <= RECORDLESS_ABANDONED_MS) return false;
    const owner = await captureOwnerPid(dir);
    return owner === null || !processIsAlive(owner);
  }

  /**
   * Throws the reason no undo copy can be kept at all: no store to seal copies with
   * (`SnapshotSealingUnavailableError`), or copies sealed here already whose key is gone
   * (`SnapshotKeyMissingError`). A change whose files cannot be named ahead of time is
   * refused in that state too. Resolves when copies can be kept.
   */
  async assertCanKeepCopies(): Promise<void> {
    this.assertMayKeepCopies();
    await this.ready();
    this.sealingVault();
  }

  async capturePreChange(req: CapturePreChangeRequest): Promise<SnapshotRecord> {
    this.assertMayKeepCopies();
    await this.ready();
    return this.capturePreChangeInternal(req, {});
  }

  private async capturePreChangeInternal(
    req: CapturePreChangeRequest,
    options: { skipNativeSnapshots?: boolean; preserveSnapshotIds?: ReadonlySet<string> },
  ): Promise<SnapshotRecord> {
    // Sealed, an id is random: it names a folder's digest and goes into her action log, and
    // neither should say when she changed something. (Throws here, before anything is
    // written, when the store cannot unlock.)
    const sealing = this.sealingVault() !== null;
    const snapshotId = sealing
      ? `snap-${randomBytes(12).toString("hex")}`
      : `snap-${this.now().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const loc = this.locate(snapshotId);
    await mkdir(join(loc.dir, "files"), { recursive: true, mode: 0o700 });
    // Says whose it is until its record is in, so that no other program of hers takes it for
    // one a crash left while it is being made (see `recordlessAbandoned`).
    const owner = join(loc.dir, CAPTURE_OWNER_FILE);
    await writeFile(owner, JSON.stringify({ pid: process.pid }), { mode: 0o600, flag: "wx" });
    let record: SnapshotRecord;
    try {
      record = await this.fillSnapshot(req, options, snapshotId, loc, sealing);
    } finally {
      await rm(owner, { force: true }).catch(() => undefined);
    }
    const preserve = new Set<string>(options.preserveSnapshotIds ?? []);
    preserve.add(snapshotId);
    await this.pruneSnapshots(preserve);
    return record;
  }

  /** Keeps a copy of what each of `req.paths` holds in the new snapshot at `loc`, then its record. */
  private async fillSnapshot(
    req: CapturePreChangeRequest,
    options: { skipNativeSnapshots?: boolean },
    snapshotId: string,
    loc: SnapshotLocation,
    sealing: boolean,
  ): Promise<SnapshotRecord> {
    const snapshotDir = loc.dir;
    const snapshotRootCanonical = await canonical(this.snapshotRoot);

    const uniqueRawPaths = [...new Set(req.paths.map((p) => p.trim()).filter(Boolean))];
    if (uniqueRawPaths.length === 0) {
      throw new Error("Snapshot capture requires at least one target path.");
    }

    let backend: SnapshotBackend = "cow-journal";
    let nativeRef: string | undefined;
    let sawReflink = false;
    let sawApfsClone = false;
    let partial = false;
    const targets: SnapshotTargetEntry[] = [];

    for (let idx = 0; idx < uniqueRawPaths.length; idx += 1) {
      const raw = uniqueRawPaths[idx];
      if (!raw) continue;
      const resolved = await this.assertSafeTarget(raw, req.workspace, req.allowPrivate === true);
      const { stat: lInfo, error: lErr } = await lstatSafe(resolved);

      if (lErr) {
        partial = true;
        targets.push({
          path: resolved,
          existedBefore: true,
          kind: "file",
          sha256Before: null,
          sizeBytes: null,
          mode: null,
          backupRelPath: null,
          captureErrors: [{ path: resolved, reason: lErr }],
        });
        continue;
      }

      if (!lInfo) {
        targets.push({
          path: resolved,
          existedBefore: false,
          kind: "missing",
          sha256Before: null,
          sizeBytes: null,
          mode: null,
          backupRelPath: null,
        });
        continue;
      }

      if (lInfo.isSymbolicLink()) {
        throw new Error(`Snapshot refused: target "${resolved}" is a symbolic link.`);
      }

      if (lInfo.isFile()) {
        const backupRelPath = `files/t${idx}`;
        try {
          const copy = await this.storeCopy(resolved, loc, backupRelPath);
          if (copy.usedReflink) sawReflink = true;
          if (copy.usedApfsClone) sawApfsClone = true;
          targets.push({
            path: resolved,
            existedBefore: true,
            kind: "file",
            sha256Before: copy.sha256,
            sizeBytes: lInfo.size,
            mode: lInfo.mode & 0o777,
            backupRelPath,
            ...(copy.pieces !== undefined ? { backupPieces: copy.pieces } : {}),
          });
        } catch (err) {
          partial = true;
          targets.push({
            path: resolved,
            existedBefore: true,
            kind: "file",
            sha256Before: null,
            sizeBytes: lInfo.size,
            mode: lInfo.mode & 0o777,
            backupRelPath: null,
            captureErrors: [
              {
                path: resolved,
                reason: err instanceof Error ? err.message : String(err),
              },
            ],
          });
        }
        continue;
      }

      if (lInfo.isDirectory()) {
        if (!nativeRef && !options.skipNativeSnapshots) {
          const native = await this.tryNativeDirectorySnapshot(resolved, snapshotDir, snapshotId);
          if (native) {
            backend = native.backend;
            nativeRef = native.nativeRef;
          }
        }
        const inv = await this.collectDirectoryInventory(resolved, snapshotRootCanonical);
        const dirManifest: SnapshotDirFileEntry[] = [];
        const captureErrors = [...inv.captureErrors];
        for (let fIdx = 0; fIdx < inv.files.length; fIdx += 1) {
          const item = inv.files[fIdx];
          if (!item) continue;
          // Sealed, a copy is named by its number: the file's own name stays in the record.
          const backupRelPath = sealing
            ? `files/d${idx}/f${fIdx}`
            : `files/d${idx}/${item.relPath}`;
          try {
            const copy = await this.storeCopy(item.absPath, loc, backupRelPath);
            if (copy.usedReflink) sawReflink = true;
            if (copy.usedApfsClone) sawApfsClone = true;
            dirManifest.push({
              relPath: item.relPath,
              sha256: copy.sha256,
              sizeBytes: item.sizeBytes,
              mode: item.mode,
              backupRelPath,
              ...(copy.pieces !== undefined ? { backupPieces: copy.pieces } : {}),
            });
          } catch (err) {
            captureErrors.push({
              path: item.absPath,
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        }
        const dirTruncated = inv.truncated || captureErrors.length > 0;
        if (dirTruncated || inv.inventoryTruncated || captureErrors.length > 0) {
          partial = true;
        }
        targets.push({
          path: resolved,
          existedBefore: true,
          kind: "directory",
          sha256Before: null,
          sizeBytes: null,
          mode: lInfo.mode & 0o777,
          backupRelPath: null,
          dirManifest,
          ...(inv.allDirRelPaths.length > 0 ? { dirSubdirs: inv.allDirRelPaths } : {}),
          ...(inv.omittedEntries.length > 0 ? { dirOmittedEntries: inv.omittedEntries } : {}),
          ...(dirTruncated ? { dirTruncated: true } : {}),
          ...(dirTruncated && !inv.inventoryTruncated
            ? { dirPreExistingPaths: inv.allRelPaths }
            : {}),
          ...(inv.inventoryTruncated ? { dirInventoryTruncated: true } : {}),
          ...(captureErrors.length > 0 ? { captureErrors } : {}),
        });
      }
    }

    if (backend === "cow-journal") {
      if (sawReflink) backend = "btrfs-reflink";
      else if (sawApfsClone) backend = "apfs-clone";
    }

    const record: SnapshotRecord = {
      snapshotId,
      createdAt: this.now().toISOString(),
      tool: req.tool,
      reason: req.reason,
      backend,
      ...(nativeRef ? { nativeRef } : {}),
      ...(req.workspace ? { workspace: await canonical(req.workspace) } : {}),
      ...(req.allowPrivate === true ? { allowPrivate: true } : {}),
      ...(partial ? { partial: true } : {}),
      targets,
    };

    await this.writeRecordAt(loc, record);
    return record;
  }

  private withSnapshotLock<T>(snapshotId: string, fn: () => Promise<T>): Promise<T> {
    assertValidSnapshotId(snapshotId);
    const prev = this.undoLocks.get(snapshotId) ?? Promise.resolve();
    const current = prev.catch(() => undefined).then(fn);
    const lockTail = current.catch(() => undefined);
    this.undoLocks.set(snapshotId, lockTail);
    return current.finally(() => {
      if (this.undoLocks.get(snapshotId) === lockTail) {
        this.undoLocks.delete(snapshotId);
      }
    });
  }

  private async captureDirAfterState(
    dirPath: string,
    snapshotRootCanonical: string,
    existingErrors: readonly { path: string; reason: string }[],
    existingInventoryTruncated: boolean,
  ): Promise<{
    dirAfterHashes: Record<string, string>;
    dirAfterDirs: string[];
    dirInventoryTruncated: boolean;
    captureErrors: { path: string; reason: string }[];
    partial: boolean;
  }> {
    const nextErrors = [...existingErrors];
    let partial = false;
    const inv = await this.collectDirectoryInventory(dirPath, snapshotRootCanonical, {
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

  async recordPostChange(snapshotId: string): Promise<SnapshotRecord | null> {
    this.assertMayKeepCopies();
    return this.withSnapshotLock(snapshotId, async () => {
      await this.ready();
      const loc = this.locate(snapshotId);
      const record = await this.readRecordAt(loc);
      if (!record) return null;
      if (record.undoneAt) return null;

      const snapshotRootCanonical = await canonical(this.snapshotRoot);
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
            const dirAfter = await this.captureDirAfterState(
              target.path,
              snapshotRootCanonical,
              nextErrors,
              Boolean(target.dirInventoryTruncated),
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

        const dirAfter = await this.captureDirAfterState(
          target.path,
          snapshotRootCanonical,
          nextErrors,
          Boolean(target.dirInventoryTruncated),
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
        postChangeRecordedAt: this.now().toISOString(),
        ...(partial ? { partial: true } : {}),
        targets: updatedTargets,
      };
      await this.writeRecordAt(loc, updated);
      return updated;
    });
  }

  async getSnapshot(snapshotId: string): Promise<SnapshotRecord | null> {
    assertValidSnapshotId(snapshotId);
    this.assertMayKeepCopies();
    await this.ready();
    const loc = this.locate(snapshotId);
    const record = await this.readRecordAt(loc);
    if (record) return record;
    await this.sealLegacyNow(snapshotId);
    return this.readRecordAt(loc);
  }

  async listSnapshots(limit = 50): Promise<SnapshotRecord[]> {
    this.assertMayKeepCopies();
    await this.ready();
    const records: SnapshotRecord[] = [];
    for (const { record } of await this.snapshotFolders()) {
      if (record) records.push(record);
    }
    records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return records.slice(0, Math.max(0, limit));
  }

  async undo(snapshotId: string, options?: UndoOptions): Promise<UndoResult> {
    if (this.refusesCopies) {
      return {
        ok: false,
        snapshotId,
        backend: "cow-journal",
        restoredPaths: [],
        removedPaths: [],
        skippedPaths: [],
        error: new SnapshotSealingUnavailableError().message,
      };
    }
    return this.withSnapshotLock(snapshotId, async () => {
      await this.ready();
      return this.executeUndo(snapshotId, options);
    });
  }

  private async executeUndo(snapshotId: string, options?: UndoOptions): Promise<UndoResult> {
    const loc = this.locate(snapshotId);
    let record: SnapshotRecord | null;
    try {
      record = await this.readRecordAt(loc);
      if (!record) {
        // An older version's plain copy that could not be sealed at start: tried again now.
        await this.sealLegacyNow(snapshotId);
        record = await this.readRecordAt(loc);
      }
    } catch (err) {
      if (err instanceof SnapshotAwaitingSealError) {
        return {
          ok: false,
          snapshotId,
          backend: "cow-journal",
          restoredPaths: [],
          removedPaths: [],
          skippedPaths: [],
          error: err.message,
        };
      }
      return {
        ok: false,
        snapshotId,
        backend: "cow-journal",
        restoredPaths: [],
        removedPaths: [],
        skippedPaths: [],
        error: `Snapshot "${snapshotId}" could not be opened (${err instanceof Error ? err.message : String(err)}).`,
      };
    }
    if (!record) {
      // A plain folder of that id that the note of what an older version left does not name:
      // not one of her undo copies, so not found, and said to be left where it is.
      const left = await this.plainFolderLeftBehind(snapshotId);
      return {
        ok: false,
        snapshotId,
        backend: "cow-journal",
        restoredPaths: [],
        removedPaths: [],
        skippedPaths: [],
        error: left
          ? `Snapshot "${snapshotId}" not found. A plain folder of that name in her snapshot folder is not an undo copy an older version left when this data folder was brought forward: it is left where it is, and nothing is undone from it.`
          : `Snapshot "${snapshotId}" not found.`,
      };
    }

    if (record.undoneAt) {
      return {
        ok: false,
        snapshotId,
        backend: record.backend,
        restoredPaths: [],
        removedPaths: [],
        skippedPaths: [],
        error: `Snapshot "${snapshotId}" was already undone at ${record.undoneAt}.`,
      };
    }

    // Phase 0: every place the record names is checked as a capture checks it, before anything
    // is read, copied or written. A record is hers (sealed), but one sealed from an older
    // version's plain manifest is only as good as that manifest was.
    const refusal = await this.undoRefusal(record);
    if (refusal) {
      return {
        ok: false,
        snapshotId,
        backend: record.backend,
        restoredPaths: [],
        removedPaths: [],
        skippedPaths: [],
        error: `Undo of snapshot "${snapshotId}" was refused, and nothing was changed: ${refusal}.`,
      };
    }

    // Phase 1: Verify SHA-256 integrity of EVERY captured backup artifact before touching disk.
    for (const target of record.targets) {
      if (target.kind === "file") {
        if (!target.backupRelPath || !target.sha256Before) {
          if (target.captureErrors && target.captureErrors.length > 0) {
            continue;
          }
          return {
            ok: false,
            snapshotId,
            backend: record.backend,
            restoredPaths: [],
            removedPaths: [],
            skippedPaths: [],
            error: `Snapshot "${snapshotId}" is missing backup metadata for "${target.path}".`,
          };
        }
        const actualHash = await this.hashCopy(loc, target.backupRelPath, target.backupPieces);
        if (actualHash !== target.sha256Before) {
          return {
            ok: false,
            snapshotId,
            backend: record.backend,
            restoredPaths: [],
            removedPaths: [],
            skippedPaths: [],
            error: `Snapshot backup integrity check failed for "${target.path}" (expected ${target.sha256Before}, got ${actualHash ?? "missing"}).`,
          };
        }
      } else if (target.kind === "directory") {
        for (const item of target.dirManifest ?? []) {
          const actualHash = await this.hashCopy(loc, item.backupRelPath, item.backupPieces);
          if (actualHash !== item.sha256) {
            return {
              ok: false,
              snapshotId,
              backend: record.backend,
              restoredPaths: [],
              removedPaths: [],
              skippedPaths: [],
              error: `Snapshot directory backup integrity check failed for "${item.relPath}" (expected ${item.sha256}, got ${actualHash ?? "missing"}).`,
            };
          }
        }
      }
    }

    const restoredPaths: string[] = [];
    const removedPaths: string[] = [];
    const skippedPaths: { path: string; reason: string }[] = [];
    const conflicts: { path: string; reason: string }[] = [];
    let hadLostOmittedEntries = false;
    const snapshotRootCanonical = await canonical(this.snapshotRoot);

    type PlannedOp =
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

    const plannedOps: PlannedOp[] = [];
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
            const curInv = await this.collectDirectoryInventory(
              target.path,
              snapshotRootCanonical,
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
          const curInv = await this.collectDirectoryInventory(
            target.path,
            snapshotRootCanonical,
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
                const curInv = await this.collectDirectoryInventory(
                  dstPath,
                  snapshotRootCanonical,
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
    const dedupedPrepareDirs = new Map<string, Extract<PlannedOp, { kind: "prepare-dir" }>>();
    const dedupedDirItems = new Map<string, Extract<PlannedOp, { kind: "restore-dir-item" }>>();
    const dedupedRestoreFiles = new Map<string, Extract<PlannedOp, { kind: "restore-file" }>>();
    const dedupedRemoveFiles = new Map<string, Extract<PlannedOp, { kind: "remove-file" }>>();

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

    const dedupedPlannedOps: PlannedOp[] = [
      ...dedupedPrepareDirs.values(),
      ...[...dedupedRemoveFiles.entries()]
        .filter(([res]) => !dedupedPrepareDirs.has(res))
        .map(([, op]) => op),
      ...[...dedupedRestoreFiles.entries()]
        .filter(([res]) => !dedupedDirItems.has(res))
        .map(([, op]) => op),
      ...dedupedDirItems.values(),
    ];

    const opPrimaryPath = (op: PlannedOp): string => {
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
    const step1Ops: PlannedOp[] = [];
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

    const finalPlannedOps: PlannedOp[] = [];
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

    const opPhaseOrder = (op: PlannedOp): number => {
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
        (op): op is Extract<PlannedOp, { kind: "restore-file" | "restore-dir-item" }> =>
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
          PlannedOp,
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

    // Capture a pre-undo snapshot of all safe mutable targets before touching live disk.
    let preUndoSnapshotId: string | undefined;
    if (effectivePreUndoPaths.length > 0) {
      try {
        const preUndoRec = await this.capturePreChangeInternal(
          {
            tool: "snapshot_undo",
            paths: effectivePreUndoPaths,
            reason: `pre-undo:${snapshotId}`,
            workspace: record.workspace,
            // Its places are the record's own, checked above under the record's own leave
            // (`undoRefusal`), and the files inside its copied folders, which may well have
            // names a capture refuses on their own (a project's `.env`): copied all the same,
            // so that this undo can itself be undone.
            allowPrivate: true,
          },
          {
            skipNativeSnapshots: true,
            preserveSnapshotIds: new Set([snapshotId]),
          },
        );
        if (preUndoRec.partial) {
          return {
            ok: false,
            snapshotId,
            backend: record.backend,
            restoredPaths: [],
            removedPaths: [],
            skippedPaths,
            ...(conflicts.length > 0 ? { conflicts } : {}),
            partial: true,
            error: `Pre-undo snapshot for "${snapshotId}" was partial; aborted undo without modifying live files.`,
          };
        }
        preUndoSnapshotId = preUndoRec.snapshotId;
      } catch (err) {
        return {
          ok: false,
          snapshotId,
          backend: record.backend,
          restoredPaths: [],
          removedPaths: [],
          skippedPaths,
          ...(conflicts.length > 0 ? { conflicts } : {}),
          error: `Pre-undo snapshot failed (${err instanceof Error ? err.message : String(err)}); aborted undo without modifying live files.`,
        };
      }
    }

    // Phase 2: Perform atomic restoration & cleanup.
    for (const op of finalPlannedOps) {
      if (op.kind === "remove-file") {
        if (
          finalPlannedOps.some((other) => {
            if (
              !(
                (other.kind === "restore-file" || other.kind === "restore-dir-item") &&
                other.curIsDir
              )
            ) {
              return false;
            }
            const ancPath = other.kind === "restore-file" ? other.target.path : other.dstPath;
            return resolve(op.path) !== resolve(ancPath) && isInside(op.path, ancPath);
          })
        ) {
          continue;
        }
        await rm(op.path, { force: true });
        removedPaths.push(op.path);
        continue;
      }
      if (op.kind === "prepare-dir") {
        if (op.removeNonDir) {
          await rm(op.path, { force: true });
        }
        if (op.mkdirNeeded) {
          await mkdir(op.path, { recursive: true });
        }
        continue;
      }
      if (op.kind === "restore-file") {
        const target = op.target;
        if (!target.backupRelPath) continue;
        if (op.curIsDir) {
          await rm(target.path, { recursive: true, force: true });
        }
        await mkdir(dirname(target.path), { recursive: true });
        const tmpDst = `${target.path}.astra-undo-${process.pid}.${randomUUID()}.tmp`;
        try {
          await this.restoreCopy(
            loc,
            target.backupRelPath,
            target.backupPieces,
            target.sha256Before,
            tmpDst,
          );
          // Its own mode, set on the open copy, which is flushed; then put in place by a rename
          // tried again while Windows refuses it because something has the file open.
          await settleRestoredCopy(tmpDst, target.mode);
          await renameReplacing(tmpDst, target.path);
        } catch (err) {
          await rm(tmpDst, { force: true }).catch(() => undefined);
          throw err;
        }
        restoredPaths.push(target.path);
        continue;
      }
      if (op.kind === "restore-dir-item") {
        if (op.curIsDir) {
          await rm(op.dstPath, { recursive: true, force: true });
        }
        await mkdir(dirname(op.dstPath), { recursive: true });
        const tmpDst = `${op.dstPath}.astra-undo-${process.pid}.${randomUUID()}.tmp`;
        try {
          await this.restoreCopy(
            loc,
            op.item.backupRelPath,
            op.item.backupPieces,
            op.item.sha256,
            tmpDst,
          );
          await settleRestoredCopy(tmpDst, op.item.mode);
          await renameReplacing(tmpDst, op.dstPath);
        } catch (err) {
          await rm(tmpDst, { force: true }).catch(() => undefined);
          throw err;
        }
        restoredPaths.push(op.dstPath);
      }
    }

    if (preUndoSnapshotId) {
      await this.recordPostChange(preUndoSnapshotId);
    }

    const hasPartialCapture =
      record.partial === true ||
      hadLostOmittedEntries ||
      record.targets.some((t) =>
        Boolean(
          t.dirTruncated ||
            t.dirInventoryTruncated ||
            (t.captureErrors && t.captureErrors.length > 0),
        ),
      );
    const hasFailure = skippedPaths.length > 0 || conflicts.length > 0 || hasPartialCapture;
    const ok = !hasFailure;

    const undoneAt = this.now().toISOString();
    const shouldMarkUndone = restoredPaths.length > 0 || removedPaths.length > 0 || ok;
    if (shouldMarkUndone || preUndoSnapshotId) {
      const updated: SnapshotRecord = {
        ...record,
        ...(preUndoSnapshotId ? { preUndoSnapshotId } : {}),
        ...(shouldMarkUndone ? { undoneAt } : {}),
      };
      await this.writeRecordAt(loc, updated);
    }

    const failureParts: string[] = [];
    if (conflicts.length > 0) {
      failureParts.push(
        `${conflicts.length} conflict(s): ${conflicts.map((c) => `${c.path} (${c.reason})`).join("; ")}`,
      );
    }
    if (skippedPaths.length > conflicts.length) {
      const nonConflictSkipped = skippedPaths.filter(
        (s) => !conflicts.some((c) => c.path === s.path && c.reason === s.reason),
      );
      if (nonConflictSkipped.length > 0) {
        failureParts.push(
          `${nonConflictSkipped.length} skipped path(s): ${nonConflictSkipped.map((s) => `${s.path} (${s.reason})`).join("; ")}`,
        );
      }
    }
    if (hasPartialCapture) {
      failureParts.push("snapshot capture was partial or truncated");
    }
    const error = failureParts.length > 0 ? `Undo incomplete/failed: ${failureParts.join("; ")}` : undefined;

    this.actionLog?.add({
      at: undoneAt,
      tool: "snapshot_undo",
      detail: `Undid ${snapshotId} (restored ${restoredPaths.length}, removed ${removedPaths.length}${conflicts.length > 0 ? `, conflicts ${conflicts.length}` : ""}${skippedPaths.length > 0 ? `, skipped ${skippedPaths.length}` : ""})`,
      outcome: ok ? "done" : "failed",
      asked: options?.asked ?? false,
      by: options?.by ?? "system",
      snapshotId,
    });

    return {
      ok,
      snapshotId,
      backend: record.backend,
      restoredPaths,
      removedPaths,
      skippedPaths,
      ...(conflicts.length > 0 ? { conflicts } : {}),
      ...(hasPartialCapture ? { partial: true } : {}),
      ...(preUndoSnapshotId ? { preUndoSnapshotId } : {}),
      ...(error ? { error } : {}),
    };
  }
}
