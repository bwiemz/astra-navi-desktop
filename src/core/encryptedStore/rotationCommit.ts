import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  RECOVERY_ENVELOPE_FILE,
  setAsideNoteFor,
  setAsideWhy,
  type EncryptedEnvelope,
  type SetAsideSealedFile,
} from "../cryptoPrimitives.ts";
import { renameReplacing, syncFolder, tempPathBeside, writeFlushedFile } from "../durableFile.ts";
import type { Memory } from "../memory.ts";
import type {
  RotationDamagedFile,
  RotationMovedAside,
  RotationPendingFile,
  RotationStagedFile,
  StoreRotationSnapshot,
} from "./types.ts";

/** Stages every re-encrypted `.enc` file to a flushed sibling temp file prior to committing. */
export async function stageRotationFiles(
  pending: readonly RotationPendingFile[],
  ops: {
    assertNotSymlink(path: string): Promise<void>;
    seal(plaintext: Buffer | string, context?: string): EncryptedEnvelope;
    unseal(envelopeInput: string, expectedContext?: string): Buffer;
  },
  stagedFiles: RotationStagedFile[],
): Promise<void> {
  for (const item of pending) {
    await ops.assertNotSymlink(item.targetPath);
    const reWrapped = ops.seal(item.plaintext, item.name);
    const encoded = Buffer.from(JSON.stringify(reWrapped, null, 2), "utf8");
    if (!ops.unseal(encoded.toString("utf8"), item.name).equals(item.plaintext)) {
      throw new Error(`Key rotation verification failed for staged "${item.name}".`);
    }
    const tmpPath = tempPathBeside(item.targetPath);
    await writeFlushedFile(tmpPath, encoded);
    stagedFiles.push({ item, tmpPath });
  }
}

/**
 * Sets damaged self-checked files aside with a note, atomically replaces staged `.enc` files,
 * removes any stale recovery envelope, and flushes `dataDir`.
 */
export async function finalizeRotationFiles(params: {
  dataDir: string;
  damaged: readonly RotationDamagedFile[];
  stagedFiles: readonly RotationStagedFile[];
  origRecoveryEnvelope: Buffer | null;
  movedAside: RotationMovedAside[];
  committedRenames: RotationStagedFile[];
  setAside: SetAsideSealedFile[];
  onRecoveryEnvelopeRemoved: () => void;
  assertNotSymlink(path: string): Promise<void>;
  writeAtomicPrivate(targetPath: string, bytes: Buffer): Promise<void>;
  moveDamagedAside(srcPath: string, asidePath: string): Promise<void>;
}): Promise<void> {
  const {
    dataDir,
    damaged,
    stagedFiles,
    origRecoveryEnvelope,
    movedAside,
    committedRenames,
    setAside,
    onRecoveryEnvelopeRemoved,
    assertNotSymlink,
    writeAtomicPrivate,
    moveDamagedAside,
  } = params;
  for (const item of damaged) {
    // Named at random and with no time in the note: both are readable to anyone
    // holding the disk, and neither should say when her key was changed.
    const keptAs = `${item.name}.unopened-${randomBytes(8).toString("hex")}`;
    const asidePath = join(dataDir, keptAs);
    const note = setAsideNoteFor(item.name, keptAs);
    const why = setAsideWhy(item.name, keptAs);
    await assertNotSymlink(item.targetPath);
    await moveDamagedAside(item.targetPath, asidePath);
    movedAside.push({ item, asidePath });
    await writeAtomicPrivate(
      item.targetPath,
      Buffer.from(`${JSON.stringify(note, null, 2)}\n`, "utf8"),
    );
    setAside.push({ name: item.name, keptAs, why });
  }
  for (const staged of stagedFiles) {
    await assertNotSymlink(staged.item.targetPath);
    await renameReplacing(staged.tmpPath, staged.item.targetPath);
    committedRenames.push(staged);
  }
  if (origRecoveryEnvelope !== null) {
    const envelopePath = join(dataDir, RECOVERY_ENVELOPE_FILE);
    await assertNotSymlink(envelopePath);
    await rm(envelopePath, { force: true });
    onRecoveryEnvelopeRemoved();
  }
  // Every rename on the disk before the slots stop saying how to open the old seals.
  await syncFolder(dataDir);
}

/**
 * Best-effort rollback for a failed rotation: cleans up temp files, restores overwritten `.enc`
 * files and moved-aside files, restores in-memory keys/keyring/SQLite, and restores key slots
 * only when every rollback step succeeded.
 */
export async function rollbackRotationState(params: {
  dataDir: string;
  stagedFiles: readonly RotationStagedFile[];
  committedRenames: readonly RotationStagedFile[];
  movedAside: readonly RotationMovedAside[];
  recoveryEnvelopeRemoved: boolean;
  origRecoveryEnvelope: Buffer | null;
  mutatedStores: readonly StoreRotationSnapshot[];
  memoriesById: Map<string, Memory>;
  keyringUpdated: boolean;
  restoreKeyring: (() => void) | null;
  keySlotsReplaced: boolean;
  keySlotsPath: string;
  origKeySlotsBytes: Buffer | null;
  restoreInMemoryKeyState: () => void;
  reapplyStoreSnapshot: (snap: StoreRotationSnapshot, memoriesById: Map<string, Memory>) => void;
  writeAtomicPrivate: (targetPath: string, bytes: Buffer) => Promise<void>;
  restoreDamagedAside: (asidePath: string, targetPath: string) => Promise<void>;
  markKeySlotsUnresolved: () => void;
}): Promise<void> {
  const {
    dataDir,
    stagedFiles,
    committedRenames,
    movedAside,
    recoveryEnvelopeRemoved,
    origRecoveryEnvelope,
    mutatedStores,
    memoriesById,
    keyringUpdated,
    restoreKeyring,
    keySlotsReplaced,
    keySlotsPath,
    origKeySlotsBytes,
    restoreInMemoryKeyState,
    reapplyStoreSnapshot,
    writeAtomicPrivate,
    restoreDamagedAside,
    markKeySlotsUnresolved,
  } = params;
  // Whether every file is back under the previous key; until it is, key slots that open
  // both keys stay in place (`keyChange`, `resealPending`): the next start finishes it.
  let rolledBack = true;
  // Clean up any unrenamed staged temp files.
  for (const staged of stagedFiles) {
    await rm(staged.tmpPath, { force: true }).catch(() => undefined);
  }
  // Best-effort restore any `.enc` files that were already renamed.
  for (const committed of committedRenames) {
    await writeAtomicPrivate(committed.item.targetPath, committed.item.origBytes).catch(() => {
      rolledBack = false;
    });
  }
  // What was set aside goes back to its place, over the note left there.
  // (If it cannot be moved back it stays set aside, with its note: it opened with
  // neither key, so this leaves nothing half-rotated.)
  for (const moved of movedAside) {
    await restoreDamagedAside(moved.asidePath, moved.item.targetPath).catch(() => {
      console.warn(
        `[encrypted-store] ${basename(moved.item.targetPath)} stays set aside as ${basename(moved.asidePath)}: it could not be moved back.`,
      );
    });
  }
  if (recoveryEnvelopeRemoved && origRecoveryEnvelope !== null) {
    await writeAtomicPrivate(join(dataDir, RECOVERY_ENVELOPE_FILE), origRecoveryEnvelope).catch(
      () => undefined,
    );
  }
  // Restore in-memory key state back to the previous key.
  restoreInMemoryKeyState();
  // Best-effort restore keyring secret if it was mutated.
  if (keyringUpdated && restoreKeyring) {
    try {
      restoreKeyring();
    } catch {
      // Preserve original failure error. The keyring keeps the new key, which the
      // journal still opens the old one with.
      rolledBack = false;
    }
  }
  // Re-seal any mutated SQLite stores back to the previous key.
  for (const snap of mutatedStores) {
    try {
      reapplyStoreSnapshot(snap, memoriesById);
      if (!snap.store.vacuum({ strict: false })) {
        snap.store.settle();
      }
    } catch {
      rolledBack = false;
      // Preserve original failure error.
    }
  }
  if (keySlotsReplaced && rolledBack) {
    await (
      origKeySlotsBytes !== null
        ? writeAtomicPrivate(keySlotsPath, origKeySlotsBytes)
        : rm(keySlotsPath, { force: true })
    ).catch(() => undefined);
  } else if (keySlotsReplaced) {
    // Looked at again at the next use: the journal on the disk opens both keys.
    markKeySlotsUnresolved();
  }
}
