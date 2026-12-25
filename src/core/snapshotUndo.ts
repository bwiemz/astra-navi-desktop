import { randomBytes, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  statfs,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import type { ActionLog } from "./actionLog.ts";
import { renameReplacing } from "./durableFile.ts";
import {
  KeyUnavailableError,
  readFileNoFollow,
  withExclusiveLockFile,
  type EncryptedStore,
} from "./encryptedStore.ts";
import { copyFileNoFollow } from "./noFollowOpen.ts";
import { canonical, isInside } from "./riskRules.ts";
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
import {
  assertSafeTarget,
  assertValidSnapshotId,
  collectDirectoryInventory,
  computeDirSizeBytes,
  copyWithCow,
  DEFAULT_IGNORE_DIRS,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_SNAPSHOT_COUNT,
  DEFAULT_MAX_TMUTIL_SNAPSHOTS,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_MAX_TOTAL_SNAPSHOT_BYTES,
  DEFAULT_TMUTIL_COOLDOWN_MS,
  defaultExec,
  diskTime,
  extractTmutilDate,
  hasSymlinkComponent,
  hasAncestorSymlink,
  isBelow,
  linkTextAt,
  lstatSafe,
  marksOf,
  marksSetSince,
  missingFoldersTo,
  modeOf,
  recordlessAbandoned,
  sealingErrorCode,
  setMarks,
  sha256File,
  SNAPSHOT_ID_RE,
  SnapshotAwaitingSealError,
  SnapshotSealingUnavailableError,
  undoRefusal,
  undoTempPath,
  writeJsonAtomic,
} from "./snapshotUndo/helpers.ts";
import { tryNativeDirectorySnapshot } from "./snapshotUndo/nativeSnapshots.ts";
import { recordPostChangeImpl } from "./snapshotUndo/postChange.ts";
import { planUndoOperations } from "./snapshotUndo/undoPlanner.ts";
import type {
  CapturePreChangeRequest,
  InventoryDefaults,
  LeftAlone,
  LeftOut,
  LeftWhy,
  PlannedUndoOp,
  SnapshotBackend,
  SnapshotDirFileEntry,
  SnapshotExecFn,
  SnapshotExecResult,
  SnapshotLocation,
  SnapshotRecord,
  SnapshotTargetEntry,
  SnapshotUndoManagerOptions,
  TargetPolicyDeps,
  UndoOptions,
  UndoResult,
} from "./snapshotUndo/types.ts";

export { SnapshotAwaitingSealError, SnapshotSealingUnavailableError };
export type {
  CapturePreChangeRequest,
  LeftOut,
  SnapshotBackend,
  SnapshotDirFileEntry,
  SnapshotExecFn,
  SnapshotExecResult,
  SnapshotRecord,
  SnapshotTargetEntry,
  SnapshotUndoManagerOptions,
  UndoOptions,
  UndoResult,
};

const OTHER_OWNER = "It could not be given back to the one it belonged to.";
const NO_NEW_COPY = "No copy of how it is now could be kept first; it was left as it is.";

/** Whether its owner may see, add and remove what is in a folder of this mode. */
const opensFolder = (mode: number | null): boolean => ((mode ?? 0) & 0o700) === 0o700;

/** What another try can do nothing about. */
const STAYS: ReadonlySet<LeftWhy | undefined> = new Set<LeftWhy>([
  "noCopy",
  "otherName",
  "owner",
  "rights",
]);

interface CaptureOptions {
  /**
   * The snapshot that is being undone: this is the copy made first of what that changes. In it a
   * link is noted by where it leads, which any other capture refuses, a folder is copied whole or
   * not at all, and no copy that something can still be undone by makes room for it.
   */
  undoOf?: string;
}

/** What a manifest needs, a sealed copy takes a third more than the file, and some room stays. */
const SHARE_OF_FREE_ROOM = 0.7;

/** Whether nothing more will be put back from it: its undo is done, or an undo made it. */
const isSpent = (record: SnapshotRecord | null): boolean =>
  record?.undoneAt !== undefined || record?.tool === "snapshot_undo";

/** The place that a step of an undo changes. */
const placeOfOp = (op: PlannedUndoOp): string =>
  op.kind === "restore-file"
    ? op.target.path
    : op.kind === "restore-dir-item"
      ? op.dstPath
      : op.path;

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
    const cloneInfo = await copyWithCow(src, backupAbs, this.platform, this.exec);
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
      // An older version never wrote down a link, so none is put anywhere on its word.
      delete next.dirLinks;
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
    delete sealedRecord.newFolders;
    delete sealedRecord.newFolderMarks;
    // Nor is it believed that a place was put back already, which an undo would then leave out.
    delete sealedRecord.putBack;
    delete sealedRecord.putBackBut;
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


  private targetPolicyDeps(): TargetPolicyDeps {
    return {
      snapshotRoot: this.snapshotRoot,
      home: this.home,
      privateDirs: this.privateDirs,
      platform: this.platform,
    };
  }

  private inventoryDefaults(): InventoryDefaults {
    return {
      maxFilesPerDir: this.maxFilesPerDir,
      maxTotalBytesPerDir: this.maxTotalBytesPerDir,
      ignoreDirNames: this.ignoreDirNames,
    };
  }

  /**
   * Lets older copies go until the others have room; the ones named in `preserveIds` are kept.
   * An undo (`onlySpent`) never takes from another change the copy it can be undone by.
   */
  private async pruneSnapshots(
    preserveIds: ReadonlySet<string>,
    onlySpent: boolean,
  ): Promise<void> {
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
      if (beingMade && (await recordlessAbandoned(snapDir))) {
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

    const mayGo = entries
      .filter(
        (e) =>
          !e.unopened &&
          !e.beingMade &&
          !protectedIds.has(e.snapshotId) &&
          (!onlySpent || isSpent(e.record)),
      )
      // The most worth keeping first: what can still be undone, then the newest.
      .sort(
        (a, b) =>
          Number(isSpent(a.record)) - Number(isSpent(b.record)) ||
          b.sortKey.localeCompare(a.sortKey),
      );
    let count = entries.length - mayGo.length;
    const sizeOf = (list: typeof entries): number => list.reduce((sum, e) => sum + e.bytes, 0);
    const limit = this.maxTotalSnapshotBytes;
    // One very large copy leaves half of the room to those that something can be undone by.
    let room = Math.max(limit - sizeOf(entries) + sizeOf(mayGo), onlySpent ? 0 : limit / 2);

    for (const victim of mayGo) {
      if (count < this.maxSnapshotCount && victim.bytes <= room) {
        count += 1;
        room -= victim.bytes;
        continue;
      }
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
    }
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
    options: CaptureOptions,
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
    const { undoOf } = options;
    await this.pruneSnapshots(
      new Set(undoOf === undefined ? [snapshotId] : [snapshotId, undoOf]),
      undoOf !== undefined,
    );
    return record;
  }

  /** How many bytes can be copied without filling the disk that the copies are kept on. */
  private async roomForCopies(): Promise<number> {
    const disk = await statfs(this.snapshotRoot).catch(() => null);
    // Some file systems know nothing of their size.
    if (!disk || disk.blocks === 0) return Infinity;
    return disk.bavail * disk.bsize * SHARE_OF_FREE_ROOM;
  }

  /** Keeps a copy of what each of `req.paths` holds in the new snapshot at `loc`, then its record. */
  private async fillSnapshot(
    req: CapturePreChangeRequest,
    options: CaptureOptions,
    snapshotId: string,
    loc: SnapshotLocation,
    sealing: boolean,
  ): Promise<SnapshotRecord> {
    const snapshotDir = loc.dir;
    const snapshotRootCanonical = await canonical(this.snapshotRoot);

    // Letter for letter: a name may well start or end with a space.
    const uniqueRawPaths = [...new Set(req.paths.filter((p) => p.trim() !== ""))];
    if (uniqueRawPaths.length === 0) {
      throw new Error("Snapshot capture requires at least one target path.");
    }

    let backend: SnapshotBackend = "cow-journal";
    let nativeRef: string | undefined;
    let sawReflink = false;
    let sawApfsClone = false;
    let partial = false;
    const targets: SnapshotTargetEntry[] = [];
    const missingFolders = new Set<string>();
    const leftOut: LeftOut[] = [...(req.leftOut ?? [])];
    const forUndo = options.undoOf !== undefined;
    let room = await this.roomForCopies();

    for (let idx = 0; idx < uniqueRawPaths.length; idx += 1) {
      const raw = uniqueRawPaths[idx];
      if (!raw) continue;
      const noted = forUndo ? await linkTextAt(raw) : null;
      if (noted !== null) {
        targets.push({
          path: raw,
          existedBefore: true,
          kind: "symlink",
          sha256Before: null,
          sizeBytes: null,
          mode: null,
          backupRelPath: null,
          linkBefore: noted,
        });
        continue;
      }
      const resolved = await assertSafeTarget(raw, this.targetPolicyDeps(), req.workspace, req.allowPrivate === true);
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
        for (const folder of await missingFoldersTo(resolved)) missingFolders.add(folder);
        continue;
      }

      if (lInfo.isSymbolicLink()) {
        throw new Error(`Snapshot refused: target "${resolved}" is a symbolic link.`);
      }

      if (lInfo.isFile()) {
        const backupRelPath = `files/t${idx}`;
        try {
          if (lInfo.size > room) throw new Error("There is not enough room for a copy of it.");
          room -= lInfo.size;
          const copy = await this.storeCopy(resolved, loc, backupRelPath);
          if (copy.usedReflink) sawReflink = true;
          if (copy.usedApfsClone) sawApfsClone = true;
          targets.push({
            path: resolved,
            existedBefore: true,
            kind: "file",
            sha256Before: copy.sha256,
            sizeBytes: lInfo.size,
            ...marksOf(lInfo),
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
            ...marksOf(lInfo),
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

      if (!lInfo.isDirectory()) {
        leftOut.push({
          path: resolved,
          reason: "It is neither a file nor a folder; no copy was kept.",
        });
      } else {
        if (!nativeRef && !forUndo) {
          const native = await tryNativeDirectorySnapshot(resolved, snapshotDir, snapshotId, {
            enableNativeSnapshots: this.enableNativeSnapshots,
            enableVss: this.enableVss,
            mayKeepPlainCopies: this.encryptedStore === null,
            platform: this.platform,
            exec: this.exec,
            env: this.env,
            now: this.now,
            maxTmutilSnapshots: this.maxTmutilSnapshots,
            maxSnapshotCount: this.maxSnapshotCount,
            tmutilCooldownMs: this.tmutilCooldownMs,
            listSnapshots: (limit) => this.listSnapshots(limit),
            updateRecord: (rec) => this.writeRecordAt(this.locate(rec.snapshotId), rec),
          });
          if (native) {
            backend = native.backend;
            nativeRef = native.nativeRef;
          }
        }
        const limits = this.inventoryDefaults();
        const inv = await collectDirectoryInventory(
          resolved,
          snapshotRootCanonical,
          forUndo
            ? { ...limits, maxFilesPerDir: Infinity, maxTotalBytesPerDir: room }
            : { ...limits, maxTotalBytesPerDir: Math.min(limits.maxTotalBytesPerDir, room) },
        );
        const dirManifest: SnapshotDirFileEntry[] = [];
        const captureErrors = [...inv.captureErrors];
        // An undo takes a folder away whole or not at all: a part of it is of no use to it.
        const files = forUndo && inv.truncated ? [] : inv.files;
        for (let fIdx = 0; fIdx < files.length; fIdx += 1) {
          const item = files[fIdx];
          if (!item) continue;
          // Sealed, a copy is named by its number: the file's own name stays in the record.
          const backupRelPath = sealing
            ? `files/d${idx}/f${fIdx}`
            : `files/d${idx}/${item.relPath}`;
          room -= item.sizeBytes;
          try {
            const copy = await this.storeCopy(item.absPath, loc, backupRelPath);
            if (copy.usedReflink) sawReflink = true;
            if (copy.usedApfsClone) sawApfsClone = true;
            dirManifest.push({
              relPath: item.relPath,
              sha256: copy.sha256,
              sizeBytes: item.sizeBytes,
              mode: item.mode,
              owner: item.owner,
              mtimeMs: item.mtimeMs,
              ...(item.inode !== undefined ? { inode: item.inode } : {}),
              ...(item.ino !== undefined ? { ino: item.ino } : {}),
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
        const { mode, owner } = marksOf(lInfo);
        targets.push({
          path: resolved,
          existedBefore: true,
          kind: "directory",
          sha256Before: null,
          sizeBytes: null,
          mode,
          owner,
          backupRelPath: null,
          dirManifest,
          dirSubdirs: inv.allDirRelPaths,
          dirSubdirMarks: inv.allDirMarks,
          dirLinks: inv.links,
          // Taken last: what is changed from now on has this date at least.
          ...(inv.omittedEntries.length > 0
            ? { dirOmittedEntries: inv.omittedEntries, changedFrom: await diskTime(snapshotDir) }
            : {}),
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
      ...(leftOut.length > 0 ? { leftOut } : {}),
      ...(req.onlyFolder === true ? { onlyFolder: true } : {}),
      ...(missingFolders.size > 0 ? { missingFolders: [...missingFolders] } : {}),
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


  async recordPostChange(snapshotId: string): Promise<SnapshotRecord | null> {
    this.assertMayKeepCopies();
    return this.withSnapshotLock(snapshotId, async () => {
      await this.ready();
      const loc = this.locate(snapshotId);
      return recordPostChangeImpl({
        snapshotRoot: this.snapshotRoot,
        inventoryDefaults: this.inventoryDefaults(),
        now: this.now,
        readRecord: () => this.readRecordAt(loc),
        writeRecord: (updated) => this.writeRecordAt(loc, updated),
      });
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
        skippedPaths: [...(record.undoneBut ?? [])],
        stopped: "already",
        error: `Snapshot "${snapshotId}" was already undone at ${record.undoneAt}.`,
      };
    }

    // Phase 0: every place the record names is checked as a capture checks it, before anything
    // is read, copied or written. A record is hers (sealed), but one sealed from an older
    // version's plain manifest is only as good as that manifest was.
    const refusal = await undoRefusal(record, this.targetPolicyDeps());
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


    const snapshotRootCanonical = await canonical(this.snapshotRoot);
    const {
      finalPlannedOps: planned,
      effectivePreUndoPaths,
      restoredPaths,
      removedPaths,
      skippedPaths,
      conflicts,
      hadLostOmittedEntries,
    } = await planUndoOperations(record, snapshotRootCanonical, this.inventoryDefaults(), options);

    // Capture a pre-undo snapshot of all safe mutable targets before touching live disk. A place
    // of which it holds no copy is left as it is.
    let preUndoSnapshotId: string | undefined;
    let uncopied: string[] = [];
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
          { undoOf: snapshotId },
        );
        const copied: SnapshotTargetEntry[] = [];
        for (const target of preUndoRec.targets) {
          const whole = !target.dirTruncated && !target.captureErrors?.length;
          if (whole) copied.push(target);
          else uncopied.push(target.path);
        }
        if (copied.length > 0) preUndoSnapshotId = preUndoRec.snapshotId;
        if (uncopied.length > 0) {
          const at = this.locate(preUndoRec.snapshotId);
          const held: SnapshotRecord = { ...preUndoRec, targets: copied };
          delete held.partial;
          if (copied.length > 0) await this.writeRecordAt(at, held);
          else await rm(at.dir, { recursive: true, force: true });
        }
      } catch (err) {
        return {
          ok: false,
          snapshotId,
          backend: record.backend,
          restoredPaths: [],
          removedPaths: [],
          skippedPaths,
          ...(conflicts.length > 0 ? { conflicts } : {}),
          stopped: "noNewCopy",
          error: `Pre-undo snapshot failed (${err instanceof Error ? err.message : String(err)}); aborted undo without modifying live files.`,
        };
      }
    }

    uncopied = uncopied.filter((path) => !uncopied.some((place) => isBelow(place, path)));
    for (const path of uncopied) {
      skippedPaths.push({ path, reason: NO_NEW_COPY, why: "noNewCopy" });
    }
    const finalPlannedOps = planned.filter((op) => {
      const path = placeOfOp(op);
      return !uncopied.some((place) => place === path || isBelow(place, path));
    });

    // Phase 2: Perform atomic restoration & cleanup. A place where it fails is left as it is
    // and told of; the others are put back all the same.
    const putBack = new Set(record.putBack ?? []);
    const closed = await this.openHerFolders(finalPlannedOps);
    const replacedFolders = finalPlannedOps.flatMap((op) =>
      (op.kind === "restore-file" || op.kind === "restore-dir-item") && op.curIsDir
        ? [placeOfOp(op)]
        : [],
    );
    for (const op of finalPlannedOps) {
      const path = placeOfOp(op);
      if (
        (op.kind === "remove-file" || op.kind === "remove-dir") &&
        replacedFolders.some((folder) => isBelow(folder, path))
      ) {
        continue;
      }
      try {
        switch (op.kind) {
          case "remove-file":
            await rm(path, { force: true });
            removedPaths.push(path);
            break;
          case "remove-dir": {
            // Never by a recursive removal: what is not in the plan keeps its folder standing.
            for (const name of op.names) await rm(join(path, name), { force: true });
            const inner = op.dirs.map((dir) => join(path, dir));
            let gone = true;
            for (const dir of [...inner.sort((x, y) => y.length - x.length), path]) {
              gone = (await this.removeEmptyFolder(dir, skippedPaths)) && gone;
            }
            if (!gone) continue;
            removedPaths.push(path);
            break;
          }
          case "prepare-dir":
            if (op.removeNonDir) await rm(path, { force: true });
            if (op.mkdirNeeded) await mkdir(path, { recursive: true });
            break;
          case "restore-file":
          case "restore-dir-item": {
            const copy =
              op.kind === "restore-file"
                ? { ...op.target, sha256: op.target.sha256Before }
                : op.item;
            if (!copy.backupRelPath) continue;
            await mkdir(dirname(path), { recursive: true });
            await this.putInPlace(path, op.curIsDir, async (tmp) => {
              await this.restoreCopy(
                loc,
                copy.backupRelPath as string,
                copy.backupPieces,
                copy.sha256,
                tmp,
              );
              await this.keepAttributes(path, tmp, copy.ino);
              // Its own marks, set on the open copy, which is flushed; then put in place by a
              // rename tried again while Windows refuses it because something has the file open.
              const { mode, owner } = op.rights ?? copy;
              if (!(await setMarks(tmp, { mode, owner, mtimeMs: copy.mtimeMs }, true, this.platform))) {
                skippedPaths.push({ path, reason: OTHER_OWNER, why: "owner" });
              }
            });
            restoredPaths.push(path);
            break;
          }
          case "restore-link":
            await mkdir(dirname(path), { recursive: true });
            await this.putInPlace(path, false, (tmp) => symlink(op.text, tmp));
            restoredPaths.push(path);
            break;
          case "restore-marks":
            if (!(await setMarks(path, op, false, this.platform))) {
              skippedPaths.push({ path, reason: OTHER_OWNER, why: "owner" });
            } else if (!op.folder || !restoredPaths.some((other) => isBelow(path, other))) {
              restoredPaths.push(path);
            }
            break;
        }
        putBack.add(path);
      } catch (err) {
        skippedPaths.push({
          path,
          reason: `It could not be put back (${err instanceof Error ? err.message : String(err)}).`,
          why: "unsafe",
        });
      }
    }
    // Where one of them stays, it is as closed as it was.
    for (const [folder, mode] of closed) {
      await setMarks(folder, { mode }, false, this.platform).catch(() => false);
    }
    // The folders that were made on the way to what she made new, once nothing is in them.
    const newFolders = (record.newFolders ?? []).map((folder, index) => ({
      folder,
      after: record.newFolderMarks?.[index] ?? {},
    }));
    for (const { folder, after } of newFolders.sort((x, y) => y.folder.length - x.folder.length)) {
      if (putBack.has(folder) || (await hasAncestorSymlink(folder, record.workspace))) continue;
      const { stat } = await lstatSafe(folder);
      if (!stat?.isDirectory()) continue;
      if (marksSetSince(stat, after)) {
        const reason = "The new folder was closed or opened to others after the action; preserved.";
        skippedPaths.push({ path: folder, reason, why: "changed" });
        continue;
      }
      if (!(await this.removeEmptyFolder(folder, skippedPaths))) continue;
      removedPaths.push(folder);
      putBack.add(folder);
    }

    // Put back, and still not as before: a later try, which leaves the place alone, says so too.
    const putBackBut = [
      ...(record.putBackBut ?? []),
      ...skippedPaths.filter(({ path }) => putBack.has(path)),
    ];
    skippedPaths.push(...(record.putBackBut ?? []));
    for (const { path, reason } of record.leftOut ?? []) {
      skippedPaths.push({ path, reason, why: "noCopy" });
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
    const changedSomething = restoredPaths.length > 0 || removedPaths.length > 0;
    const ok = changedSomething && !hasFailure;
    const unchanged = !changedSomething && !hasFailure;

    const undoneAt = this.now().toISOString();
    // While another try may still put something back, it can be tried again: it then takes up
    // what is still as she left it.
    const rest = conflicts.length === 0 && skippedPaths.every(({ why }) => STAYS.has(why));
    const finished = rest && (changedSomething || putBack.size > 0 || skippedPaths.length > 0);
    if (finished || preUndoSnapshotId || putBack.size > (record.putBack?.length ?? 0)) {
      const updated: SnapshotRecord = {
        ...record,
        ...(preUndoSnapshotId ? { preUndoSnapshotId } : {}),
        ...(putBack.size > 0 ? { putBack: [...putBack] } : {}),
        ...(putBackBut.length > 0 ? { putBackBut } : {}),
        ...(finished ? { undoneAt } : {}),
        ...(finished && hasFailure ? { undoneBut: skippedPaths } : {}),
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
    const error = unchanged
      ? "Nothing had to be put back: every place there is a copy of is as it was."
      : failureParts.length > 0
        ? `Undo incomplete/failed: ${failureParts.join("; ")}`
        : undefined;

    this.actionLog?.add({
      at: undoneAt,
      tool: "snapshot_undo",
      detail: `Undid ${snapshotId} (restored ${restoredPaths.length}, removed ${removedPaths.length}${conflicts.length > 0 ? `, conflicts ${conflicts.length}` : ""}${skippedPaths.length > 0 ? `, skipped ${skippedPaths.length}` : ""})`,
      outcome: ok || unchanged ? "done" : "failed",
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
      ...(unchanged ? { unchanged: true } : {}),
      ...(finished ? { finished: true } : {}),
      ...(uncopied.length > 0 && !changedSomething ? { stopped: "noNewCopy" as const } : {}),
      ...(record.onlyFolder === true ? { onlyFolder: true } : {}),
      ...(preUndoSnapshotId ? { preUndoSnapshotId } : {}),
      ...(error ? { error } : {}),
    };
  }

  /** Makes something at a name beside `path` and puts it in its place, never through a link. */
  private async putInPlace(
    path: string,
    overFolder: boolean,
    make: (tmp: string) => Promise<void>,
  ): Promise<void> {
    const tmp = undoTempPath(path);
    try {
      await make(tmp);
      if (overFolder) await rm(path, { recursive: true, force: true });
      await renameReplacing(tmp, path);
    } catch (err) {
      // Where the name was taken nothing was made here, and what stands there is not hers.
      if ((err as NodeJS.ErrnoException | null)?.code !== "EEXIST") {
        await rm(tmp, { force: true }).catch(() => undefined);
      }
      throw err;
    }
  }

  /**
   * Gives the copy at `tmp` the extended attributes (tags) of the file at `path`, when that is
   * still the one the copy was made of: they are no part of a copy, and stay with a file that is
   * written into.
   */
  private async keepAttributes(path: string, tmp: string, ino: number | undefined): Promise<void> {
    if (this.platform !== "linux" || ino === undefined) return;
    const { stat } = await lstatSafe(path);
    if (!stat?.isFile() || stat.ino !== ino) return;
    const args = ["--attributes-only", "--preserve=xattr", "-P", "-T", "--", path, tmp];
    await this.exec("cp", args, { timeoutMs: 5000 }).catch(() => undefined);
  }

  /**
   * Opens the folders to her that an undo has to work in and that are closed even to their owner
   * (a copy of a disc is): the new ones it takes away, and those that are to be open again.
   * Returns the new ones with the mode they had, the innermost first.
   */
  private async openHerFolders(ops: readonly PlannedUndoOp[]): Promise<[string, number][]> {
    // There no mode closes a folder to anyone.
    if (this.platform === "win32") return [];
    const isNew = new Map<string, boolean>();
    for (const op of ops) {
      if (op.kind === "remove-dir") {
        for (const folder of [op.path, ...op.dirs.map((dir) => join(op.path, dir))]) {
          isNew.set(folder, true);
        }
      } else if (op.kind === "restore-marks" && op.folder && opensFolder(op.mode)) {
        isNew.set(op.path, false);
      }
    }
    const closed: [string, number][] = [];
    for (const folder of [...isNew.keys()].sort((x, y) => x.length - y.length)) {
      const { stat } = await lstatSafe(folder);
      if (!stat?.isDirectory() || opensFolder(stat.mode)) continue;
      const mode = modeOf(stat);
      // Where it can't be, what is then done in it says why it failed.
      const marks = { mode: mode | 0o700 };
      const open = await setMarks(folder, marks, false, this.platform).catch(() => false);
      if (open && isNew.get(folder) === true) closed.unshift([folder, mode]);
    }
    return closed;
  }

  /**
   * True when the folder is gone. With something in it, it stays, and is told of unless what
   * is in it has been told of already.
   */
  private async removeEmptyFolder(folder: string, skipped: LeftAlone[]): Promise<boolean> {
    try {
      await rmdir(folder);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") return true;
      if (skipped.some(({ path }) => path === folder || isBelow(folder, path))) return false;
      const filled = code === "ENOTEMPTY" || code === "EEXIST";
      skipped.push({
        path: folder,
        reason: filled
          ? "The new folder has something else in it now; preserved without deletion."
          : `The new folder could not be removed (${err instanceof Error ? err.message : String(err)}).`,
        why: filled ? "changed" : "unsafe",
      });
      return false;
    }
  }
}
