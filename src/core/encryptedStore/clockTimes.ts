import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  encodeKeySlots,
  isRecord,
  isSetAsideNoteText,
  KEY_SLOTS_FILE,
  parseKeySlotsFile,
  readFileNoFollow,
  readSetAsideNote,
  RECOVERY_ENVELOPE_FILE,
  setAsideNoteFor,
  setAsideNoteHasMore,
  SLOTS_WITH_CLOCK_TIME,
  writeAtomicPrivateFileSync,
} from "../cryptoPrimitives.ts";
import type { ClockTimeBackupStore } from "./types.ts";

/** An older version's stamp: `2026-11-02T10-11-12-123Z`, then a few random hex digits. */
const TIMED_STAMP = String.raw`\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{6,8}`;
export const TIMED_BACKUP_RE = new RegExp(
  String.raw`^pre-migration\.([^/\\]+)\.${TIMED_STAMP}\.enc$`,
);
export const TIMED_QUARANTINE_RE = new RegExp(`^${TIMED_STAMP}$`);
export const TIMED_UNOPENED_RE = /^(.+\.unopened-)\d{13}$/;
/** Larger than any set-aside note: a file this size is sealed data, never read as a note. */
export const SET_ASIDE_NOTE_MAX_BYTES = 4096;
/** What a development build called a file it moved there: by the clock time. */
export const TIMED_UNOPENED_SETTINGS_RE = /^(.+\.enc\.)\d{13}$/;

/**
 * Writes a recovery envelope again without the time an older version recorded in it. The
 * time was never part of what is sealed, so the envelope opens as before. True when it did.
 */
export async function dropRecoveryEnvelopeTime(folder: string): Promise<boolean> {
  const file = join(folder, RECOVERY_ENVELOPE_FILE);
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readFileNoFollow(file)).toString("utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!isRecord(parsed) || !("createdAt" in parsed)) return false;
  const kept = Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== "createdAt"));
  writeAtomicPrivateFileSync(folder, file, Buffer.from(JSON.stringify(kept, null, 2), "utf8"));
  return true;
}

/** The same for the copy of the key slots "Start fresh" keeps beside what it set aside. */
export async function dropKeySlotsCopyTime(folder: string): Promise<boolean> {
  const file = join(folder, KEY_SLOTS_FILE);
  let raw: string;
  try {
    raw = (await readFileNoFollow(file)).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const slots = parseKeySlotsFile(raw);
  if (!SLOTS_WITH_CLOCK_TIME.has(slots)) return false;
  writeAtomicPrivateFileSync(folder, file, encodeKeySlots(slots));
  return true;
}

/** Updates a set-aside note before renaming its timed `.unopened-<ms>` target file. */
export async function rewriteSetAsideNoteBeforeRename(
  dataDir: string,
  owner: string,
  keptAs: string,
): Promise<void> {
  const notePath = join(dataDir, owner);
  const raw = await readFileNoFollow(notePath).catch(() => null);
  if (raw !== null && isSetAsideNoteText(raw.toString("utf8"))) {
    const note = setAsideNoteFor(owner, keptAs);
    writeAtomicPrivateFileSync(
      dataDir,
      notePath,
      Buffer.from(`${JSON.stringify(note, null, 2)}\n`, "utf8"),
    );
  }
}

/** Re-seals an older timed pre-migration backup under a random name and verifies readback. */
export async function reencryptTimedBackup(
  enc: ClockTimeBackupStore,
  dataDir: string,
  entryName: string,
  backupLabel: string,
  untimed: () => string,
): Promise<boolean> {
  const bytes = await enc.readEncrypted(entryName);
  const name = `pre-migration.${backupLabel}.${untimed()}.enc`;
  await enc.writeEncrypted(name, bytes);
  if (!(await enc.readEncrypted(name)).equals(bytes)) {
    await rm(join(dataDir, name), { force: true });
    throw new Error("it did not read back the same under its new name");
  }
  await rm(join(dataDir, entryName), { force: true });
  return true;
}

/** Rewrites an aged set-aside note containing extra text/timestamp fields to names only. */
export async function tryRewriteAgedSetAsideNote(
  dataDir: string,
  entryName: string,
  attempt: (what: string, fn: () => Promise<boolean>) => Promise<void>,
): Promise<void> {
  const path = join(dataDir, entryName);
  const size = (await lstat(path).catch(() => null))?.size ?? Infinity;
  if (size > SET_ASIDE_NOTE_MAX_BYTES) return;
  const raw = await readFileNoFollow(path).catch(() => null);
  if (raw === null) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return;
  }
  const note = readSetAsideNote(parsed);
  if (!note || !setAsideNoteHasMore(parsed)) return;
  await attempt(entryName, () => {
    writeAtomicPrivateFileSync(
      dataDir,
      path,
      Buffer.from(`${JSON.stringify(setAsideNoteFor(note.name, note.keptAs), null, 2)}\n`, "utf8"),
    );
    return Promise.resolve(true);
  });
}
