import { randomBytes, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  statfs,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import type { ActionLog } from "./actionLog.ts";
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
  isBelow,
  linkTextAt,
  marksIn,
  missingFoldersTo,
  recordlessAbandoned,
  sealingErrorCode,
  sha256File,
  SNAPSHOT_ID_RE,
  SnapshotAwaitingSealError,
  SnapshotSealingUnavailableError,
  standsAt,
  undoRefusal,
  writeJsonAtomic,
} from "./snapshotUndo/helpers.ts";
import {
  fileOf,
  idOf,
  inoOf,
  lookAt,
  looksAt,
  removeFolder,
  type Kind,
} from "./snapshotUndo/look.ts";
import { tryNativeDirectorySnapshot } from "./snapshotUndo/nativeSnapshots.ts";
import { OtherChanges } from "./snapshotUndo/otherChanges.ts";
import { recordPostChangeImpl } from "./snapshotUndo/postChange.ts";
import { inTurns } from "./snapshotUndo/turns.ts";
import type {
  CapturePreChangeRequest,
  InventoryDefaults,
  LeftAlone,
  LeftOut,
  LeftWhy,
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
  UndoProgress,
  UndoResult,
  UndoUnderWay,
} from "./snapshotUndo/types.ts";
import { planUndo, type UndoPlan } from "./snapshotUndo/undoPlan.ts";
import {
  movedFiles,
  placesToCopy,
  runUndo,
  undoUnderWay,
  type UndoRunResult,
} from "./snapshotUndo/undoRun.ts";
import type { KeptCopy } from "./snapshotUndo/undoTree.ts";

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

const CLOSING = "The app is closing: nothing was undone.";
const NO_NEW_COPY = "No copy of how it is now could be kept first; it was left as it is.";

/** What another try can do nothing about. */
const STAYS: ReadonlySet<LeftWhy | undefined> = new Set<LeftWhy>([
  "noCopy",
  "otherName",
  "ownFile",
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
  /** Files that it only moves: they are noted, and need no copy (absolute). */
  moved?: ReadonlySet<string>;
}

/** What a manifest needs, a sealed copy takes a third more than the file, and some room stays. */
const SHARE_OF_FREE_ROOM = 0.7;
/** Of the room for copies, so much is not counted on when an undo is promised. */
const ROOM_TO_SPARE = 16 * 1024 * 1024;

/** Whether nothing more will be put back from it: its undo is done, or an undo made it. */
const isSpent = (record: SnapshotRecord | null): boolean =>
  record?.undoneAt !== undefined || record?.tool === "snapshot_undo";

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
  private readonly asPlatform: NodeJS.Platform | undefined;
  private readonly exec: SnapshotExecFn;
  private readonly now: () => Date;
  private readonly env: NodeJS.ProcessEnv;
  private readonly undoLocks = new Map<string, Promise<unknown>>();
  /** How far each undo that is at work is. */
  private readonly atWork = new Map<string, UndoProgress>();
  /** The program is about to end (`stopUndoing`). */
  private stopping = false;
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
    this.asPlatform = options.platform;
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

  private get platform(): NodeJS.Platform {
    return this.asPlatform ?? process.platform;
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
   * refused in that state too. With `bytes`, throws too when so much of copies might not fit on
   * the disk any more by the time they are made. Resolves when copies can be kept.
   */
  async assertCanKeepCopies(bytes?: number): Promise<void> {
    this.assertMayKeepCopies();
    await this.ready();
    this.sealingVault();
    // Twice, for what is written on the way; and the disk may be filling up.
    if (bytes !== undefined && (await this.roomForCopies()) < 2 * bytes + ROOM_TO_SPARE) {
      throw new Error("There may not be enough room for undo copies.");
    }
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
    // Before the first copy the folder for them is not there yet.
    let at = this.snapshotRoot;
    while (lookAt(at) === null && dirname(at) !== at) at = dirname(at);
    const disk = await statfs(at).catch(() => null);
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
    const capturedAt = Date.now();

    // In the order of the paths; the copies are made a few at a time, once all places are known.
    const copies: (() => Promise<void>)[] = [];
    const finish: (() => void)[] = [];
    const copyOf = async (path: string, backupRelPath: string): Promise<KeptCopy> => {
      const copy = await this.storeCopy(path, loc, backupRelPath);
      if (copy.usedReflink) sawReflink = true;
      if (copy.usedApfsClone) sawApfsClone = true;
      return {
        backupRelPath,
        sha256: copy.sha256,
        ...(copy.pieces !== undefined ? { backupPieces: copy.pieces } : {}),
      };
    };
    const reasonOf = (error: unknown): string =>
      error instanceof Error ? error.message : String(error);
    const noCopy = {
      sha256Before: null,
      sizeBytes: null,
      mode: null,
      backupRelPath: null,
    } as const;

    for (let idx = 0; idx < uniqueRawPaths.length; idx += 1) {
      const raw = uniqueRawPaths[idx];
      if (!raw) continue;
      const noted = forUndo ? await linkTextAt(raw) : null;
      if (noted !== null) {
        targets.push({ path: raw, existedBefore: true, kind: "symlink", ...noCopy, linkBefore: noted });
        continue;
      }
      const resolved = await assertSafeTarget(
        raw,
        this.targetPolicyDeps(),
        req.workspace,
        req.allowPrivate === true,
      );
      const [look] = await looksAt([resolved]);

      if (look instanceof Error) {
        partial = true;
        const captureErrors = [{ path: resolved, reason: look.message }];
        targets.push({ path: resolved, existedBefore: true, kind: "file", ...noCopy, captureErrors });
        continue;
      }
      if (!look) {
        targets.push({ path: resolved, existedBefore: false, kind: "missing", ...noCopy });
        for (const folder of await missingFoldersTo(resolved)) missingFolders.add(folder);
        continue;
      }
      if (look.kind === "link") {
        throw new Error(`Snapshot refused: target "${resolved}" is a symbolic link.`);
      }
      if (look.kind === "other") {
        leftOut.push({
          path: resolved,
          reason: "It is neither a file nor a folder; no copy was kept.",
        });
        continue;
      }

      if (look.kind === "file") {
        const sizeBytes = Number(look.size);
        const target: SnapshotTargetEntry = {
          path: resolved,
          existedBefore: true,
          kind: "file",
          ...noCopy,
          sizeBytes,
          ...marksIn(look),
        };
        targets.push(target);
        if (options.moved?.has(resolved)) {
          target.onlyMoved = true;
          continue;
        }
        const failed = (error: unknown): void => {
          partial = true;
          target.captureErrors = [{ path: resolved, reason: reasonOf(error) }];
        };
        if (sizeBytes > room) {
          failed(new Error("There is not enough room for a copy of it."));
          continue;
        }
        room -= sizeBytes;
        copies.push(async () => {
          try {
            const { sha256, ...copy } = await copyOf(resolved, `files/t${idx}`);
            Object.assign(target, copy, { sha256Before: sha256 });
          } catch (error) {
            failed(error);
          }
        });
        continue;
      }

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
        options.moved ? { without: options.moved } : {},
      );
      // An undo takes a folder away whole or not at all: a part of it is of no use to it.
      const files = forUndo && inv.truncated ? [] : inv.files;
      const entries = new Array<SnapshotDirFileEntry | null>(files.length).fill(null);
      const captureErrors = [...inv.captureErrors];
      for (const [fIdx, { absPath, ...file }] of files.entries()) {
        room -= file.sizeBytes;
        copies.push(async () => {
          // Sealed, a copy is named by its number: the file's own name stays in the record.
          const name = sealing ? `files/d${idx}/f${fIdx}` : `files/d${idx}/${file.relPath}`;
          try {
            entries[fIdx] = { ...file, ...(await copyOf(absPath, name)) };
          } catch (error) {
            captureErrors.push({ path: absPath, reason: reasonOf(error) });
          }
        });
      }
      const { mode, owner, id } = marksIn(look);
      const target: SnapshotTargetEntry = {
        path: resolved,
        existedBefore: true,
        kind: "directory",
        ...noCopy,
        mode,
        owner,
        id,
        dirSubdirs: inv.allDirRelPaths,
        dirSubdirMarks: inv.allDirLooks.map((at) =>
          at ? { mode: at.mode, owner: [at.uid, at.gid], id: idOf(at) } : null,
        ),
        dirLinks: inv.links,
        // Taken last: what is changed from now on has this date at least.
        ...(inv.omittedEntries.length > 0
          ? { dirOmittedEntries: inv.omittedEntries, changedFrom: await diskTime(snapshotDir) }
          : {}),
        ...(inv.inventoryTruncated ? { dirInventoryTruncated: true } : {}),
      };
      targets.push(target);
      finish.push(() => {
        const dirManifest = entries.filter((entry) => entry !== null);
        const dirTruncated = inv.truncated || captureErrors.length > 0;
        if (dirTruncated) partial = true;
        const copied = new Set(dirManifest.map(({ relPath }) => relPath));
        const onlyMoved = options.moved !== undefined && copied.size < inv.allRelPaths.length;
        Object.assign(target, {
          dirManifest,
          ...(dirTruncated ? { dirTruncated: true } : {}),
          ...((dirTruncated || onlyMoved) && !inv.inventoryTruncated
            ? {
                dirPreExistingPaths: inv.allRelPaths,
                dirPreExistingIds: inv.allRelPaths.map((rel, index) => {
                  const at = inv.allLooks[index];
                  return copied.has(rel) || !at ? "" : idOf(at);
                }),
              }
            : {}),
          ...(captureErrors.length > 0 ? { captureErrors } : {}),
        });
      });
    }
    await inTurns(copies, (copy) => copy());
    for (const end of finish) end();

    if (backend === "cow-journal") {
      if (sawReflink) backend = "btrfs-reflink";
      else if (sawApfsClone) backend = "apfs-clone";
    }

    const record: SnapshotRecord = {
      snapshotId,
      createdAt: this.now().toISOString(),
      capturedAt,
      tool: req.tool,
      reason: req.reason,
      backend,
      ...(nativeRef ? { nativeRef } : {}),
      ...(req.workspace ? { workspace: await canonical(req.workspace) } : {}),
      ...(req.allowPrivate === true ? { allowPrivate: true } : {}),
      ...(partial ? { partial: true } : {}),
      ...(leftOut.length > 0 ? { leftOut } : {}),
      ...(req.sources?.length ? { sources: [...new Set(req.sources)] } : {}),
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
    const refused = (error: string): UndoResult => ({
      ok: false,
      snapshotId,
      backend: "cow-journal",
      restoredPaths: [],
      removedPaths: [],
      skippedPaths: [],
      error,
    });
    if (this.refusesCopies) return refused(new SnapshotSealingUnavailableError().message);
    return this.withSnapshotLock(snapshotId, async () => {
      if (this.stopping) return refused(CLOSING);
      this.atWork.set(snapshotId, { done: 0, total: 0 });
      try {
        await this.ready();
        return await this.executeUndo(snapshotId, options);
      } finally {
        this.atWork.delete(snapshotId);
      }
    });
  }

  /** How far the undo of this snapshot is, or null while none is at work. */
  undoing(snapshotId: string): UndoProgress | null {
    return this.atWork.get(snapshotId) ?? null;
  }

  private async executeUndo(snapshotId: string, options?: UndoOptions): Promise<UndoResult> {
    const loc = this.locate(snapshotId);
    const nothing = (more: Partial<UndoResult>): UndoResult => ({
      ok: false,
      snapshotId,
      backend: "cow-journal",
      restoredPaths: [],
      removedPaths: [],
      skippedPaths: [],
      ...more,
    });
    let record: SnapshotRecord | null;
    try {
      record = await this.readRecordAt(loc);
      if (!record) {
        // An older version's plain copy that could not be sealed at start: tried again now.
        await this.sealLegacyNow(snapshotId);
        record = await this.readRecordAt(loc);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return nothing({
        error:
          err instanceof SnapshotAwaitingSealError
            ? message
            : `Snapshot "${snapshotId}" could not be opened (${message}).`,
      });
    }
    if (!record) {
      // A plain folder of that id that the note of what an older version left does not name:
      // not one of her undo copies, so not found, and said to be left where it is.
      const left = await this.plainFolderLeftBehind(snapshotId);
      return nothing({
        error: left
          ? `Snapshot "${snapshotId}" not found. A plain folder of that name in her snapshot folder is not an undo copy an older version left when this data folder was brought forward: it is left where it is, and nothing is undone from it.`
          : `Snapshot "${snapshotId}" not found.`,
      });
    }
    const { backend } = record;
    if (record.undoneAt) {
      return nothing({
        backend,
        skippedPaths: [...(record.undoneBut ?? [])],
        stopped: "already",
        error: `Snapshot "${snapshotId}" was already undone at ${record.undoneAt}.`,
      });
    }
    // Every place the record names is checked as a capture checks it, before anything is read,
    // copied or written. A record is hers (sealed), but one sealed from an older version's plain
    // manifest is only as good as that manifest was.
    const refusal = await undoRefusal(record, this.targetPolicyDeps());
    if (refusal) {
      const error = `Undo of snapshot "${snapshotId}" was refused, and nothing was changed: ${refusal}.`;
      return nothing({ backend, error });
    }
    const spoiled = await this.spoiledCopy(loc, record);
    if (spoiled) return nothing({ backend, error: spoiled });

    const before = record.undoing;
    for (const half of before?.made ?? []) await rm(half, { force: true }).catch(() => undefined);
    const plan = await planUndo(
      record,
      await canonical(this.snapshotRoot),
      this.inventoryDefaults(),
      this.platform,
      options,
    );
    const { conflicts, left } = plan;

    // A copy of how each place is now comes first. One of which there can be none stays as it is.
    let preUndoSnapshotId = before?.preUndoSnapshotId;
    let uncopied: string[] = [];
    const places = placesToCopy(plan, record.newFolders ?? []);
    if (places.length > 0 && !(await this.stillKept(preUndoSnapshotId))) {
      try {
        ({ id: preUndoSnapshotId, uncopied } = await this.copyBeforeUndo(record, plan, places));
      } catch (err) {
        return nothing({
          backend,
          skippedPaths: left,
          ...(conflicts.length > 0 ? { conflicts } : {}),
          stopped: "noNewCopy",
          error: `Pre-undo snapshot failed (${err instanceof Error ? err.message : String(err)}); aborted undo without modifying live files.`,
        });
      }
    }
    const stays = (path: string): boolean =>
      uncopied.some((place) => place === path || isBelow(place, path));
    const doable: UndoPlan = {
      ...plan,
      puts: plan.puts.filter((put) => !stays(put.path) && !(put.from && stays(put.from.path))),
      goes: plan.goes.filter(({ path }) => !stays(path)),
    };

    if (this.stopping) return nothing({ backend, error: CLOSING });
    let run: UndoRunResult = {
      restored: [],
      removed: [],
      done: new Set(),
      left: [],
      progress: { done: 0, total: 0 },
      cutOff: false,
    };
    if (doable.puts.length + doable.goes.length + doable.marks.length > 0) {
      const token = randomUUID();
      const underWay: UndoUnderWay = {
        ...undoUnderWay(doable, token, this.now().toISOString(), before),
        ...(preUndoSnapshotId ? { preUndoSnapshotId } : {}),
      };
      // Written down first: however it is cut off, the next try knows what was in hand.
      record = {
        ...record,
        undoing: underWay,
        ...(preUndoSnapshotId ? { preUndoSnapshotId } : {}),
      };
      await this.writeRecordAt(loc, record);
      let stood: Promise<ReadonlyMap<string, string[]>> | undefined;
      const others = new OtherChanges(async () =>
        (await this.listSnapshots(this.maxSnapshotCount)).filter(
          (one) => one.snapshotId !== snapshotId && one.tool !== "snapshot_undo",
        ),
      );
      run = await runUndo(doable, underWay, {
        record,
        platform: this.platform,
        token,
        restoreCopy: (copy, tmp) =>
          this.restoreCopy(loc, copy.backupRelPath, copy.backupPieces, copy.sha256, tmp),
        keepAttributes: (path, tmp, id) => this.keepAttributes(path, tmp, id),
        removeFolder: (path) => this.removeEmptyFolder(path),
        leftOut: (await this.stillOut(record.leftOut ?? [])).map(({ bytes }) => bytes),
        trace: (path, sha256) => others.trace(path, sha256),
        movedTo: async (id) => {
          stood ??= this.filesIn(record?.workspace);
          return (await stood).get(fileOf(id)) ?? [];
        },
        stopping: () => this.stopping,
        onProgress: (progress) => {
          this.atWork.set(snapshotId, progress);
          options?.onProgress?.(progress);
        },
      });
    }
    return this.concludeUndo(loc, record, { ...doable, left }, run, {
      options,
      before,
      preUndoSnapshotId,
      uncopied,
    });
  }

  /** What is said of an undo, and what its record keeps of it. */
  private async concludeUndo(
    loc: SnapshotLocation,
    record: SnapshotRecord,
    plan: UndoPlan,
    run: UndoRunResult,
    about: {
      options: UndoOptions | undefined;
      before: UndoUnderWay | undefined;
      preUndoSnapshotId: string | undefined;
      uncopied: readonly string[];
    },
  ): Promise<UndoResult> {
    const { snapshotId } = record;
    const { options, before, preUndoSnapshotId, uncopied } = about;
    const { conflicts, hisSince } = plan;
    const skipped = new Map<string, LeftAlone>();
    for (const one of [
      ...plan.left,
      ...uncopied.map((path) => ({ path, reason: NO_NEW_COPY, why: "noNewCopy" as const })),
      ...run.left,
    ]) {
      if (!skipped.has(one.path)) skipped.set(one.path, one);
    }
    // What the part before did counts as well, where it stands.
    const restored = new Set(run.restored);
    const removed = new Set(run.removed);
    for (const path of before?.puts ?? []) {
      const place = plan.places.get(path);
      if (place?.before?.kind !== "folder" && place && plan.stands.has(place)) restored.add(path);
    }
    for (const path of before?.goes ?? []) if (lookAt(path) === null) removed.add(path);
    if (run.cutOff) {
      return {
        ok: false,
        snapshotId,
        backend: record.backend,
        restoredPaths: [...restored],
        removedPaths: [...removed],
        skippedPaths: [],
        stopped: "cutOff",
        progress: run.progress,
        ...(preUndoSnapshotId ? { preUndoSnapshotId } : {}),
        error: `The undo was cut off after ${run.progress.done} of ${run.progress.total}; the next try goes on from there.`,
      };
    }

    const putBack = new Set([...(record.putBack ?? []), ...run.done]);
    // Put back, and still not as before: a later try, which leaves the place alone, says so too.
    const putBackBut = [
      ...(record.putBackBut ?? []),
      ...[...skipped.values()].filter(({ path }) => putBack.has(path)),
    ];
    const out = await this.stillOut(record.leftOut ?? []);
    for (const one of [
      ...(record.putBackBut ?? []),
      ...out.map(({ path, reason }) => ({ path, reason, why: "noCopy" as const })),
    ]) {
      if (!skipped.has(one.path)) skipped.set(one.path, one);
    }
    const skippedPaths = [...skipped.values()];
    if (preUndoSnapshotId) await this.recordPostChange(preUndoSnapshotId);

    // A copy cut short is no harm where everything it does not hold stands as it did.
    const uncopiedKind = (kind: Kind | undefined): boolean => kind === "file" || kind === "other";
    const partial =
      plan.untold ||
      plan.lost.some(({ before }) => uncopiedKind(before?.kind) && before?.copy === undefined);
    const hasFailure = skippedPaths.length > 0 || conflicts.length > 0 || partial;
    const changedSomething = restored.size > 0 || removed.size > 0;
    const ok = changedSomething && !hasFailure;
    const unchanged = !changedSomething && !hasFailure;

    const undoneAt = this.now().toISOString();
    // While another try may still put something back, it can be tried again: it then takes up
    // what is still as she left it.
    const rest = conflicts.length === 0 && skippedPaths.every(({ why }) => STAYS.has(why));
    const finished = rest && (changedSomething || putBack.size > 0 || skippedPaths.length > 0);
    if (finished || record.undoing || preUndoSnapshotId) {
      const kept: SnapshotRecord = { ...record };
      delete kept.undoing;
      await this.writeRecordAt(loc, {
        ...kept,
        ...(preUndoSnapshotId ? { preUndoSnapshotId } : {}),
        ...(putBack.size > 0 ? { putBack: [...putBack] } : {}),
        ...(putBackBut.length > 0 ? { putBackBut } : {}),
        ...(finished ? { undoneAt } : {}),
        ...(finished && hasFailure ? { undoneBut: skippedPaths } : {}),
      });
    }

    const told = (list: readonly { path: string; reason: string }[]): string =>
      list.map(({ path, reason }) => `${path} (${reason})`).join("; ");
    const failures: string[] = [];
    if (conflicts.length > 0) failures.push(`${conflicts.length} conflict(s): ${told(conflicts)}`);
    const others = skippedPaths.filter(({ path }) => !conflicts.some((one) => one.path === path));
    if (others.length > 0) failures.push(`${others.length} skipped path(s): ${told(others)}`);
    if (partial) failures.push("snapshot capture was partial or truncated");
    const error = unchanged
      ? "Nothing had to be put back: every place there is a copy of is as it was."
      : failures.length > 0
        ? `Undo incomplete/failed: ${failures.join("; ")}`
        : undefined;

    this.actionLog?.add({
      at: undoneAt,
      tool: "snapshot_undo",
      detail: `Undid ${snapshotId} (restored ${restored.size}, removed ${removed.size}${conflicts.length > 0 ? `, conflicts ${conflicts.length}` : ""}${skippedPaths.length > 0 ? `, skipped ${skippedPaths.length}` : ""})`,
      outcome: ok || unchanged ? "done" : "failed",
      asked: options?.asked ?? false,
      by: options?.by ?? "system",
      snapshotId,
    });
    return {
      ok,
      snapshotId,
      backend: record.backend,
      restoredPaths: [...restored],
      removedPaths: [...removed],
      skippedPaths,
      ...(conflicts.length > 0 ? { conflicts } : {}),
      ...(hisSince.length > 0 ? { hisSince } : {}),
      ...(partial ? { partial: true } : {}),
      ...(unchanged ? { unchanged: true } : {}),
      ...(finished ? { finished: true } : {}),
      ...(uncopied.length > 0 && !changedSomething ? { stopped: "noNewCopy" as const } : {}),
      ...(record.onlyFolder === true ? { onlyFolder: true } : {}),
      folders: [...(record.workspace !== undefined ? [record.workspace] : []), this.home],
      ...(preUndoSnapshotId ? { preUndoSnapshotId } : {}),
      ...(error ? { error } : {}),
    };
  }

  /** Why the copies of `record` can't be used, or null: every one is read before a place is touched. */
  private async spoiledCopy(loc: SnapshotLocation, record: SnapshotRecord): Promise<string | null> {
    const copies: { rel: string; pieces: number | undefined; sha256: string; name: string }[] = [];
    for (const target of record.targets) {
      if (target.kind === "file") {
        if (target.backupRelPath && target.sha256Before) {
          copies.push({
            rel: target.backupRelPath,
            pieces: target.backupPieces,
            sha256: target.sha256Before,
            name: target.path,
          });
        } else if (!target.captureErrors?.length && target.onlyMoved !== true) {
          return `Snapshot "${record.snapshotId}" is missing backup metadata for "${target.path}".`;
        }
      }
      for (const item of target.dirManifest ?? []) {
        const { backupRelPath: rel, backupPieces: pieces, sha256, relPath: name } = item;
        copies.push({ rel, pieces, sha256, name });
      }
    }
    let spoiled: string | null = null;
    await inTurns(copies, async ({ rel, pieces, sha256, name }) => {
      if (spoiled !== null) return;
      const found = await this.hashCopy(loc, rel, pieces);
      if (found === sha256) return;
      spoiled = `Snapshot backup integrity check failed for "${name}" (expected ${sha256}, got ${found ?? "missing"}).`;
    });
    return spoiled;
  }

  private async stillKept(snapshotId: string | undefined): Promise<boolean> {
    if (snapshotId === undefined) return false;
    return (await this.readRecordAt(this.locate(snapshotId)).catch(() => null)) !== null;
  }

  /**
   * Copies what an undo is about to change. Its places are the record's own, checked under the
   * record's own leave (`undoRefusal`), and the files inside its copied folders, which may well
   * have names a capture refuses on their own (a project's `.env`): copied all the same, so that
   * the undo can itself be undone.
   */
  private async copyBeforeUndo(
    record: SnapshotRecord,
    plan: UndoPlan,
    paths: string[],
  ): Promise<{ id: string | undefined; uncopied: string[] }> {
    const { snapshotId, workspace } = record;
    const made = await this.capturePreChangeInternal(
      {
        tool: "snapshot_undo",
        paths,
        reason: `pre-undo:${snapshotId}`,
        ...(workspace !== undefined ? { workspace } : {}),
        allowPrivate: true,
      },
      { undoOf: snapshotId, moved: movedFiles(plan) },
    );
    const copied: SnapshotTargetEntry[] = [];
    const uncopied: string[] = [];
    for (const target of made.targets) {
      if (!target.dirTruncated && !target.captureErrors?.length) copied.push(target);
      else uncopied.push(target.path);
    }
    if (uncopied.length > 0) {
      const at = this.locate(made.snapshotId);
      const held: SnapshotRecord = { ...made, targets: copied };
      delete held.partial;
      if (copied.length > 0) await this.writeRecordAt(at, held);
      else await rm(at.dir, { recursive: true, force: true });
    }
    return { id: copied.length > 0 ? made.snapshotId : undefined, uncopied };
  }

  /** The files in his folder, by what tells one again wherever it is moved to. */
  private async filesIn(folder: string | undefined): Promise<ReadonlyMap<string, string[]>> {
    const files = new Map<string, string[]>();
    if (folder === undefined || lookAt(folder)?.kind !== "folder") return files;
    const { allRelPaths, allLooks } = await collectDirectoryInventory(
      folder,
      await canonical(this.snapshotRoot),
      this.inventoryDefaults(),
      { copyLimit: 0, byteLimit: 0 },
    );
    allRelPaths.forEach((rel, index) => {
      const look = allLooks[index];
      const id = look ? idOf(look) : undefined;
      if (id === undefined || inoOf(id) === null) return;
      files.set(fileOf(id), [...(files.get(fileOf(id)) ?? []), join(folder, rel)]);
    });
    return files;
  }

  /** What was changed without a copy, but for what stands again as it did. */
  private async stillOut(leftOut: readonly LeftOut[]): Promise<LeftOut[]> {
    const out: LeftOut[] = [];
    for (const one of leftOut) {
      if (one.was === undefined || (await standsAt(one.path)) !== one.was) out.push(one);
    }
    return out;
  }

  /**
   * Gives the copy at `tmp` the extended attributes (tags) of the file at `path`, when that is
   * still the one the copy was made of: they are no part of a copy, and stay with a file that is
   * written into.
   */
  private async keepAttributes(path: string, tmp: string, id: string | undefined): Promise<void> {
    if (this.platform !== "linux" || inoOf(id) === null) return;
    const now = lookAt(path);
    if (now?.kind !== "file" || String(now.ino) !== inoOf(id)) return;
    const args = ["--attributes-only", "--preserve=xattr", "-P", "-T", "--", path, tmp];
    await this.exec("cp", args, { timeoutMs: 5000 }).catch(() => undefined);
  }

  private removeEmptyFolder(path: string): Promise<void> {
    return removeFolder(path, this.platform);
  }

  /**
   * For the end of the program: no undo begins any more, and one that runs stops between two
   * steps. Resolves once none is at work; what it did not come to is done by the next try.
   */
  async stopUndoing(): Promise<void> {
    this.stopping = true;
    await Promise.all(this.undoLocks.values());
  }
}
