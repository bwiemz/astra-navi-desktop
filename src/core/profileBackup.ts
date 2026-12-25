import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
  EncryptedStore,
  KEY_SLOTS_FILE,
  isSelfCheckedSealedFile,
  NON_ESSENTIAL_RECOVERABLE_SEALED_FILES,
  SELF_CHECKED_SEALED_FILES,
  selfCheckedFileNotice,
} from "./encryptedStore.ts";
import { FORGETS_LEFT_SEALED_FILE } from "./brain/forgetsLeft.ts";
import { HELD_FOR_LATER_FILE } from "./heldForLaterFiles.ts";
import {
  quarantineLockedDataDir,
  SET_ASIDE_WITH_THEIR_KEYS,
  type QuarantineLockedDataDirResult,
} from "./keyRecovery.ts";
import { CONFIG_SECRETS_FILE } from "./configSecrets.ts";
import { CLOUD_PROFILE_CARD_SEALED_FILE } from "./cloudProfileCard.ts";
import { COMMITMENTS_SEALED_FILE } from "./commitments.ts";
import { COMMUNITY_PUBLISHER_KEYS_FILE } from "./communityPublisherKeys.ts";
import { COMPANION_STATE_SEALED_FILE } from "./companionState.ts";
import { DAILY_RITUALS_SEALED_FILE } from "./dailyRituals.ts";
import { LESSONS_SEALED_FILE } from "./lessons.ts";
import { OPEN_LOOPS_SEALED_FILE } from "./openLoops.ts";
import { MISSION_LEASE_FILENAME } from "./missionLease.ts";
import { PROACTIVE_RULES_SEALED_FILE } from "./proactiveTuning.ts";
import { PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE } from "./projectKnowledgeGraph.ts";
import { PROJECT_WATCH_LEDGER_SEALED_FILE } from "./projectWatchLedger.ts";
import { CRASH_HEALTH_SEALED_FILE } from "./crashReport.ts";
import { ERASURE_RECEIPTS_SEALED_FILE } from "./erasureCascade.ts";
import { WHITEBOX_PROBES_SEALED_FILE } from "./whiteBoxProbes.ts";
import { WORKER_COPIES_SEALED_FILE } from "./worktreeNotes.ts";
import { INTERRUPTION_LOG_SEALED_FILE } from "./interruptionTelemetry.ts";
import { PORTAL_TOKENS_SEALED_FILE } from "./platform/xdgPortal.ts";
import { PROCEDURAL_SKILLS_DB_FILE } from "./proceduralSkillStore.ts";
import {
  VISUAL_EPISODIC_DB_FILE,
  VISUAL_EPISODIC_THUMBS_SEALED_FILE,
} from "./memoryConnectors/screenTimeline.ts";
import { MEMORY_OS_SEALED_FILE } from "./memoryOs.ts";
import {
  ANLIFE_EXTENSION,
  ANLIFE_SCHEMA_VERSION,
  exportAnlifeBundle,
  importAnlifeBundle,
  verifyAnlifeBundle,
  type AnlifeExportSummary,
  type AnlifeImportSummary,
  type AnlifeVerifyResult,
} from "./anlifeBundle.ts";
import {
  DREAMING3_ADAPTERS_DIR_NAME,
  DREAMING3_COMPARTMENTS_SEALED_FILE,
} from "./dreaming3Compartments.ts";
import {
  MATTER_FABRIC_KV_SEALED_FILE,
  MATTER_FABRIC_STATE_SEALED_FILE,
} from "./matter14Local.ts";
import { HOUSEHOLD_MEMBER_VAULTS_SEALED_FILE } from "./householdMemoryVault.ts";
import { HARDWARE_PRESENCE_AUTH_SEALED_FILE } from "./hardwarePresenceAuth.ts";
import { CONCIERGE_SDJWT_VAULT_SEALED_FILE } from "./sdJwtConcierge.ts";
import { SPATIAL_OBJECT_MEMORY_SEALED_FILE } from "./spatialObjectMemory.ts";
import { RWKV_STATE_SNAPSHOTS_SEALED_FILE } from "./rwkvRecurrentProfile.ts";
import { A2A_FLEET_SEALED_FILE } from "./a2aFleetOrchestrator.ts";
import { CLUSTER_FAILOVER_SEALED_FILE } from "./clusterFailover.ts";
import { DURABLE_HTN_SEALED_FILE } from "./durableHtnEngine.ts";
import { USAGE_HEALTH_PACING_SEALED_FILE } from "./flourishingGuard.ts";
import { VHARNESS_AUDIT_SEALED_FILE } from "./tapProofTickets.ts";
import {
  PROJECT_LORA_ADAPTERS_DIR_NAME,
  PROJECT_LORA_SEALED_FILE,
} from "./projectLoraAdapters.ts";
import { SKILL_DGM_ARCHIVE_SEALED_FILE } from "./skillOnlyDgm.ts";
import { CAUSAL_GROUND_SEALED_FILE } from "./sharedGroundLedger.ts";
import { SEL4_EDGE_SEALED_FILE } from "./sel4EdgeSupervisor.ts";
import { FAST_WEIGHT_SHADOW_SEALED_FILE } from "./fastWeightShadowState.ts";
import { ROOM_DIGITAL_TWIN_SEALED_FILE } from "./roomDigitalTwin.ts";
import { ROBOTICS_SAFETY_SEALED_FILE } from "./roboticsSafetyBridge.ts";
import { SDFT_ADAPTERS_DIR_NAME } from "./sdftEpochManager.ts";
import { UPDATE_FLOOR_SEALED_FILE } from "./signedRuntimeManifest.ts";
import { STORIES_SEALED_FILE } from "./storiesStore.ts";
import { UPDATER_STATE_SEALED_FILE } from "./signedUpdater.ts";
import { WASM_PLUGIN_KV_FILE_PATTERN } from "./wasmPluginKv.ts";
import {
  WASM_CAPABILITY_LOCKFILE_SEALED_FILE,
  WASM_REGISTRY_FLOOR_SEALED_FILE,
} from "./wasmRegistry.ts";
import { IMPORTED_SKILL_RECORD_FILE } from "./importedSkillRecord.ts";
import { isInside } from "./riskRules.ts";
import { CONFIG_SEALED_FILE } from "./sealedConfig.ts";
import { SEALED_MODEL_KEY_FILE } from "./modelKey.ts";
import { CONTENT_KEY_UPGRADE_FILE } from "./sealedColumns.ts";
import {
  folderWasSealed,
  plainFileIsHers,
  SEALED_SINCE_FILE,
  sealedSinceNoteWithRestored,
  vouchForStagedFiles,
} from "./sealedSince.ts";
import {
  localCopySealer,
  PRE_RESTORE_BACKUPS_DIR,
  PRE_RESTORE_DIR_RE,
  PRE_RESTORE_SEALED_SUFFIX,
  SNAPSHOT_KEY_FILE,
  SNAPSHOT_UPGRADE_FILE,
  SNAPSHOTS_DIR,
} from "./snapshotVault.ts";
import { parseAndVerifyArchiveImpl } from "./profileBackup/archiveParser.ts";
import {
  assertNotSymlinkIfExists,
  ATOMIC_WRITE_LEFTOVER_RE,
  encryptBackupJson,
  MAX_ARCHIVE_COMPRESSED_BYTES,
  MAX_ARCHIVE_ENVELOPE_JSON_BYTES,
  MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  MAX_SEALED_COPY_BYTES,
  MAX_SINGLE_FILE_BYTES,
  newPreRestoreDirName,
  opensAs,
  opensWith,
  PRE_RESTORE_PURPOSE,
  PRE_RESTORE_UNDER_DATA_KEY_SUFFIX,
  preRestoreContext,
  PROFILE_BACKUP_ENC_MAGIC,
  PROFILE_BACKUP_MAGIC,
  readArchiveBounded,
  readRegularFileBounded,
  requireNonEmptyPassphrase,
  RESEAL_SLACK_BYTES,
  RESTORE_JOURNAL_FILE,
  RestoreJournalSchema,
  sha256Hex,
  writeAtomicPrivate,
  writeSealedPreRestoreCopy,
} from "./profileBackup/cryptoAndFiles.ts";
import {
  assertKeptAsSealedImpl,
  clearMixedRestoreWarningImpl,
  isTransientRollbackError,
  persistMixedRestoreWarningFile,
  persistMixedWarningInFailedJournal,
  preflightRestoreTargetDirImpl,
  prepareLockedRecoveryImportImpl,
  readMixedRestoreWarningSyncImpl,
  recordMixedRestoreWarningImpl,
  selfCheckedRestoreNotesImpl,
  staleStateFilesImpl,
} from "./profileBackup/restoreHelpers.ts";
import {
  assertSqliteFilesSafe,
  keepImportedSkillRecord,
  makeStagedContentKey,
  readConsolidatedHerDb,
  refuseWhileHerRecordsAreOpen,
  resealBackupFiles,
  SQLITE_SIDECARS,
  writeImportedSkillRecordUnderLock,
} from "./profileBackup/sqliteAndStaging.ts";
import type {
  BackupFileEntry,
  DecodedBackupFile,
  ProfileBackupCryptoOptions,
  ProfileBackupSummary,
  ProfileRestoreMixedStateWarning,
  ProfileRestoreResult,
  RestoreJournal,
} from "./profileBackup/types.ts";

export type {
  ProfileBackupCryptoOptions,
  ProfileBackupSummary,
  ProfileRestoreMixedStateWarning,
  ProfileRestoreResult,
};

/**
 * Returns the latest persisted or live mixed-restore warning for `targetDataDir`, or `null`
 * when no interrupted/partial restore rollback defect is present. Performs zero writes.
 */
export function getLastMixedRestoreWarning(
  targetDataDir: string,
): ProfileRestoreMixedStateWarning | null {
  return readMixedRestoreWarningSyncImpl(targetDataDir);
}

/**
 * Dismisses the persisted and in-memory mixed-restore warning for `targetDataDir`, removing
 * acknowledged `restore-failed-*.json` journals while leaving pre-restore snapshot copies intact.
 */
export async function clearMixedRestoreWarning(targetDataDir: string): Promise<void> {
  await clearMixedRestoreWarningImpl(targetDataDir);
}
export {
  ANLIFE_EXTENSION,
  ANLIFE_SCHEMA_VERSION,
  exportAnlifeBundle,
  importAnlifeBundle,
  verifyAnlifeBundle,
  type AnlifeExportSummary,
  type AnlifeImportSummary,
  type AnlifeVerifyResult,
  MAX_ARCHIVE_COMPRESSED_BYTES,
  MAX_ARCHIVE_ENVELOPE_JSON_BYTES,
  MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  MAX_SINGLE_FILE_BYTES,
  PRE_RESTORE_BACKUPS_DIR,
  PRE_RESTORE_SEALED_SUFFIX,
  PRE_RESTORE_UNDER_DATA_KEY_SUFFIX,
  PROFILE_BACKUP_ENC_MAGIC,
  PROFILE_BACKUP_MAGIC,
  RESTORE_JOURNAL_FILE,
};

/**
 * Sealed listener and A2A state: the tokens an older version sealed apart from config.json
 * (config-secrets.enc), issued client tokens, and this node's A2A identity and enrolled
 * peers. Without them a restored profile has listeners that refuse to start, revoked
 * clients, and a new A2A identity no peer knows.
 */
const SEALED_LISTENER_FILES = [
  CONFIG_SECRETS_FILE,
  "listener-clients.enc",
  "a2a-identity.enc",
  "a2a-peers.enc",
] as const;
/**
 * Her lists kept sealed (`SealedDocument`) instead of as the plain .json files an older
 * version wrote: her agenda, reminders, missions and the habits she noticed.
 */
const SEALED_STATE_FILES = ["agenda.enc", "reminders.enc", "missions.enc", "routines.enc"] as const;
/**
 * The rest of her sealed state (`SealedDocument`): the conversation in progress, the journal
 * of exchanges not yet written up, the skills she compiled, what waits in the offline outbox,
 * the MCP tool pins (without them a changed server would be pinned afresh, not refused),
 * the record of which skills were imported (`ImportedSkillRecord`: without it an imported
 * skill whose note was lost would be taken for the user's own), and his practice lessons.
 */
const SEALED_SESSION_FILES = [
  "conversation.enc",
  "journal.enc",
  "compiled-skills.enc",
  "offline-outbox.enc",
  "mcp-tools.lock.enc",
  "skill-provenance.enc",
  COMPANION_STATE_SEALED_FILE,
  DAILY_RITUALS_SEALED_FILE,
  OPEN_LOOPS_SEALED_FILE,
  CLOUD_PROFILE_CARD_SEALED_FILE,
  COMMUNITY_PUBLISHER_KEYS_FILE,
  LESSONS_SEALED_FILE,
] as const;
/**
 * Her settings, sealed whole (`sealedConfig.ts`). An older version's backup has `config.json`
 * and `config-secrets.enc` in their place; those are still restored, and taken in at the
 * next start.
 */
const SEALED_SETTINGS_FILES = [CONFIG_SEALED_FILE] as const;
/**
 * The user's own exclusion rules (what she must never look at or remember), sealed. An older
 * version kept them readable as exclusions.json; a backup made then still carries that name.
 */
const SEALED_EXCLUSIONS_FILE = "exclusions.enc";
const LEGACY_EXCLUSIONS_FILE = "exclusions.json";
/**
 * Her sealed files named after what they hold, which a backup carries too: the record of each
 * reply (`traces.enc` and its closed segments), the examples set aside for training from them,
 * and what each mission step printed (`mission-artifact.<mission>.<file>.enc`). Without them a
 * restored profile would have lost its reply records, and its missions' outputs would not open.
 */
export const PROFILE_STATE_NAME_PATTERNS: readonly RegExp[] = [
  /^(?:traces|training-pairs|training-sft)(?:-\d{10})?\.enc$/,
  /^mission-artifact\.[A-Za-z0-9._-]{1,200}\.enc$/,
  WASM_PLUGIN_KV_FILE_PATTERN,
  new RegExp(`^${PROACTIVE_RULES_SEALED_FILE.replaceAll(".", "\\.")}$`),
  new RegExp(`^${PROJECT_WATCH_LEDGER_SEALED_FILE.replaceAll(".", "\\.")}$`),
  new RegExp(`^${UPDATE_FLOOR_SEALED_FILE.replaceAll(".", "\\.")}$`),
  new RegExp(`^${WASM_REGISTRY_FLOOR_SEALED_FILE.replaceAll(".", "\\.")}$`),
  new RegExp(`^${WASM_CAPABILITY_LOCKFILE_SEALED_FILE.replaceAll(".", "\\.")}$`),
  // The shared stories he saved (C1); by pattern, as the named list is held at 36 entries.
  new RegExp(`^${STORIES_SEALED_FILE.replaceAll(".", "\\.")}$`),
  new RegExp(`^${MEMORY_OS_SEALED_FILE.replaceAll(".", "\\.")}$`),
  new RegExp(`^${PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE.replaceAll(".", "\\.")}$`),
  new RegExp(`^${CONCIERGE_SDJWT_VAULT_SEALED_FILE.replaceAll(".", "\\.")}$`),
  new RegExp(`^${COMMITMENTS_SEALED_FILE.replaceAll(".", "\\.")}$`),
  // What is still to be forgotten: without it a restored conversation would keep that for good.
  new RegExp(`^${FORGETS_LEFT_SEALED_FILE.replaceAll(".", "\\.")}$`),
];
/** True for a name `PROFILE_STATE_NAME_PATTERNS` takes. */
export function isPatternStateFile(name: string): boolean {
  return PROFILE_STATE_NAME_PATTERNS.some((pattern) => pattern.test(name));
}
/**
 * The plain files an older version kept, which an older version's backup holds: never written
 * by an export of a folder whose data is sealed, and restored only from such a backup. Each with
 * the sealed file that holds the same now, when there is one: a backup holding both has the
 * plain one only because it lay beside the sealed one, and it is not restored.
 */
const LEGACY_PLAIN_STATE_FILES: Readonly<Record<string, string | null>> = {
  "config.json": "config.enc",
  "memory.json": "memory.enc",
  [LEGACY_EXCLUSIONS_FILE]: SEALED_EXCLUSIONS_FILE,
  "agenda.json": "agenda.enc",
  "reminders.json": "reminders.enc",
  "missions.json": "missions.enc",
  "routines.json": "routines.enc",
  // Brought into her.db, where a note says so.
  "standing-orders.json": null,
  "play-log.json": null,
};
const PORTABLE_ENCRYPTED_FILES = new Set<string>([
  "memory.enc",
  "conversations.enc",
  "her.db",
  "content-key.enc",
  CONTENT_KEY_UPGRADE_FILE,
  ...SEALED_SETTINGS_FILES,
  SEALED_EXCLUSIONS_FILE,
  ...SEALED_LISTENER_FILES,
  ...SEALED_STATE_FILES,
  ...SEALED_SESSION_FILES,
]);

export const PROFILE_STATE_FILES = [
  "config.json",
  "memory.json",
  "memory.enc",
  "conversations.enc",
  LEGACY_EXCLUSIONS_FILE,
  SEALED_EXCLUSIONS_FILE,
  "standing-orders.json",
  "agenda.json",
  "reminders.json",
  "missions.json",
  "routines.json",
  "play-log.json",
  "her.db",
  "key-slots.json",
  // The key her.db's keyed digests are made with (sealedColumns.ts); without it they mean nothing.
  "content-key.enc",
  // The note that her.db's older plain chains are still to be keyed (sealedColumns.ts): it goes
  // with that her.db, or its chains would read as put there by someone.
  CONTENT_KEY_UPGRADE_FILE,
  ...SEALED_SETTINGS_FILES,
  // An older version's sealed tokens (config-secrets.enc), issued client tokens, and the A2A
  // identity and peers.
  ...SEALED_LISTENER_FILES,
  ...SEALED_STATE_FILES,
  ...SEALED_SESSION_FILES,
] as const;

const ALLOWED_FILENAMES = new Set<string>(PROFILE_STATE_FILES);

/** True for a name an archive may hold: a state file, or one of her files named per thing. */
function isAllowedStateFile(name: string): boolean {
  return ALLOWED_FILENAMES.has(name) || isPatternStateFile(name);
}

/**
 * The most entries an archive may hold: each state file once, and her files named per thing
 * (reply record segments, step outputs), which the archive's size limit bounds anyway.
 */
const MAX_ARCHIVE_ENTRIES = ALLOWED_FILENAMES.size + 10_000;

/**
 * Files a restore leaves where they are though the backup does not hold them: they belong
 * to this computer, not to the profile, and no backup carries them. The key slots open this
 * computer's key; the sync identity is this device's own keys and the devices paired with
 * it; the Station files are its certificate, the phones paired with it and its sign-in; the
 * A2A nonces are what this node has already been sent (dropping them would let an old
 * message be replayed); the search count is this month's use of the search key. The
 * snapshot key opens the undo copies and the copies restores keep, and the model key opens
 * the imported character model: all of those stay on this computer, so without their key a
 * restore would leave them here unable to be opened. The note of which plain undo copies an
 * older version left in this computer's snapshot folder stays with that folder.
 */
const KEPT_ACROSS_RESTORE: ReadonlySet<string> = new Set([
  KEY_SLOTS_FILE,
  SNAPSHOT_KEY_FILE,
  SNAPSHOT_UPGRADE_FILE,
  SEALED_MODEL_KEY_FILE,
  "sync-identity.enc",
  "station-tls.enc",
  "station-devices.enc",
  "station-account.enc",
  "workflows-signing-key.enc",
  // Machine-local durable job queue & workflow checkpoints (in-flight external action fences and
  // receipts): kept on this computer so restoring a profile never replays local external effects.
  "durable-execution.enc",
  // What this computer's copies of projects for workers were started from.
  WORKER_COPIES_SEALED_FILE,
  // Which plain files in this folder are hers (`sealedSince.ts`): this folder's, not the
  // profile's. A restore notes there the plain files an older version's backup brings.
  SEALED_SINCE_FILE,
  "a2a-nonces.enc",
  "search-count.enc",
  "mission-inbox.enc",
  MISSION_LEASE_FILENAME,
  "voice-timers.enc",
  "sdft-epochs.enc",
  "sdft-signing-key.enc",
  SDFT_ADAPTERS_DIR_NAME,
  DREAMING3_COMPARTMENTS_SEALED_FILE,
  DREAMING3_ADAPTERS_DIR_NAME,
  MATTER_FABRIC_STATE_SEALED_FILE,
  MATTER_FABRIC_KV_SEALED_FILE,
  HOUSEHOLD_MEMBER_VAULTS_SEALED_FILE,
  HARDWARE_PRESENCE_AUTH_SEALED_FILE,
  "skill-evolution-ledger.enc",
  "skill-evolution-signing-key.enc",
  UPDATER_STATE_SEALED_FILE,
  CRASH_HEALTH_SEALED_FILE,
  INTERRUPTION_LOG_SEALED_FILE,
  ERASURE_RECEIPTS_SEALED_FILE,
  PORTAL_TOKENS_SEALED_FILE,
  VISUAL_EPISODIC_THUMBS_SEALED_FILE,
  VISUAL_EPISODIC_DB_FILE,
  `${VISUAL_EPISODIC_DB_FILE}-wal`,
  `${VISUAL_EPISODIC_DB_FILE}-shm`,
  PROCEDURAL_SKILLS_DB_FILE,
  `${PROCEDURAL_SKILLS_DB_FILE}-wal`,
  `${PROCEDURAL_SKILLS_DB_FILE}-shm`,
  SPATIAL_OBJECT_MEMORY_SEALED_FILE,
  // Model-specific RWKV-7 recurrent state (v8.2): kept on this computer, never restored onto another.
  RWKV_STATE_SNAPSHOTS_SEALED_FILE,
  CLUSTER_FAILOVER_SEALED_FILE,
  A2A_FLEET_SEALED_FILE,
  DURABLE_HTN_SEALED_FILE,
  USAGE_HEALTH_PACING_SEALED_FILE,
  WHITEBOX_PROBES_SEALED_FILE,
  VHARNESS_AUDIT_SEALED_FILE,
  PROJECT_LORA_SEALED_FILE,
  PROJECT_LORA_ADAPTERS_DIR_NAME,
  SKILL_DGM_ARCHIVE_SEALED_FILE,
  CAUSAL_GROUND_SEALED_FILE,
  SEL4_EDGE_SEALED_FILE,
  FAST_WEIGHT_SHADOW_SEALED_FILE,
  ROOM_DIGITAL_TWIN_SEALED_FILE,
  ROBOTICS_SAFETY_SEALED_FILE,
]);
/**
 * The same, for files named after what they hold: each recorded workflow
 * (`workflow-<random>.enc`), and her SSH key for each fleet machine with that machine's
 * confirmed identity (`fleet-<id>.enc`), and the record of repairs she tried on this computer.
 */
const KEPT_ACROSS_RESTORE_PATTERNS: readonly RegExp[] = [
  /^workflow-[^/\\]+\.enc$/,
  /^fleet-[0-9a-f]{8,40}\.enc$/,
  // The record of each repair she tried (`selfRepair/journal.ts`): what crashed on this computer.
  /^repairs(?:-\d{10})?\.enc$/,
];

/** True for a sealed file a re-sealed backup carries under its passphrase. */
function isPortableEncrypted(name: string): boolean {
  return PORTABLE_ENCRYPTED_FILES.has(name) || isPatternStateFile(name);
}

/** True for a file that is this computer's own, which a restore leaves where it is. */
export function keptAcrossRestore(name: string): boolean {
  return (
    KEPT_ACROSS_RESTORE.has(name) || KEPT_ACROSS_RESTORE_PATTERNS.some((kept) => kept.test(name))
  );
}

/**
 * The self-checked files a restore leaves where they are. What she holds for later is the
 * profile's, not this computer's: it goes with the old profile like her conversations. So do
 * his practice lessons, which are his own writing: a backup without them takes the ones here
 * with the old profile (kept whole among the copies, as every state file is, so no note names
 * the file), and one with them restores them.
 */
const KEPT_ON_RESTORE_SELF_CHECKED: ReadonlySet<string> = new Set(
  [...SELF_CHECKED_SEALED_FILES].filter(
    (name) => name !== HELD_FOR_LATER_FILE && name !== LESSONS_SEALED_FILE,
  ),
);

/**
 * The key of the local copies and the folders of copies it opens, with the note of what an
 * older version left in one of them: they go together.
 */
const COPIES_AND_THEIR_KEY: ReadonlySet<string> = new Set([
  SNAPSHOT_KEY_FILE,
  SNAPSHOT_UPGRADE_FILE,
  SNAPSHOTS_DIR,
  PRE_RESTORE_BACKUPS_DIR,
]);

/**
 * The plain files of an older version's backup that the same backup also holds sealed: one
 * that lay beside the sealed file when the backup was made, which is not hers (see
 * `LEGACY_PLAIN_STATE_FILES`).
 */
function plainFilesBesideTheirSealedForm(
  decodedFiles: readonly DecodedBackupFile[],
): DecodedBackupFile[] {
  const names = new Set(decodedFiles.map((file) => file.name));
  return decodedFiles.filter((file) => {
    const sealedForm = LEGACY_PLAIN_STATE_FILES[file.name];
    return typeof sealedForm === "string" && names.has(sealedForm);
  });
}

/**
 * The bytes of `name` as they were before the restore that made `backupDir` (the
 * `backupSnapshotDir` a restore returns). Throws when the copy is missing, was changed, or
 * `encryptedStore` cannot open it.
 */
export async function readPreRestoreBackupFile(
  encryptedStore: EncryptedStore,
  backupDir: string,
  name: string,
): Promise<Buffer> {
  let raw: Buffer;
  try {
    raw = await readRegularFileBounded(
      join(backupDir, `${name}${PRE_RESTORE_SEALED_SUFFIX}`),
      MAX_SEALED_COPY_BYTES,
      "pre-restore copy",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Kept as it was by the restore, sealed with her data key, until the next start.
    const kept = await readRegularFileBounded(
      join(backupDir, `${name}${PRE_RESTORE_UNDER_DATA_KEY_SUFFIX}`),
      MAX_SEALED_COPY_BYTES,
      "pre-restore copy",
    );
    return encryptedStore.unseal(kept.toString("utf8"), name);
  }
  const sealer = localCopySealer(encryptedStore, PRE_RESTORE_PURPOSE, dirname(backupDir), false);
  return sealer.unseal(raw.toString("utf8"), preRestoreContext(basename(backupDir), name));
}

/**
 * Seals what an older version left readable under `pre-restore-backups/`: each restore's
 * folder gets a name that no longer says when the restore was, every file in it that is not a
 * sealed copy yet becomes one (written, read back, and only then is the readable file
 * removed), and half-written leftovers are removed. A file a restore kept as it was, sealed
 * with her data key (`PRE_RESTORE_UNDER_DATA_KEY_SUFFIX`), is opened with that key and made a
 * copy the same way. Safe to run again after being cut short. Throws `KeyUnavailableError`,
 * having changed nothing, when `encryptedStore` cannot unlock; any other failure is counted
 * and that file is left for the next run.
 */
export async function sealPreRestoreBackups(
  dataDir: string,
  encryptedStore: EncryptedStore,
): Promise<{ sealed: number; failed: number }> {
  const root = join(dataDir, PRE_RESTORE_BACKUPS_DIR);
  const result = { sealed: 0, failed: 0 };
  let folders: string[];
  try {
    if (!(await lstat(root)).isDirectory()) return result;
    folders = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
    throw error;
  }

  const readable = async (dir: string): Promise<string[]> =>
    (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && !entry.name.endsWith(PRE_RESTORE_SEALED_SUFFIX))
      .map((entry) => entry.name);
  const underDataKey = (name: string): string | null =>
    name.endsWith(PRE_RESTORE_UNDER_DATA_KEY_SUFFIX)
      ? name.slice(0, -PRE_RESTORE_UNDER_DATA_KEY_SUFFIX.length)
      : null;

  // Nothing is renamed, written or removed before it is known that the key is there.
  let anythingToDo = false;
  for (const folder of folders) {
    if (!PRE_RESTORE_DIR_RE.test(folder) || (await readable(join(root, folder))).length > 0) {
      anythingToDo = true;
      break;
    }
  }
  if (!anythingToDo) return result;
  const sealer = localCopySealer(encryptedStore, PRE_RESTORE_PURPOSE, root);

  for (const folder of folders) {
    try {
      let dir = join(root, folder);
      if (!PRE_RESTORE_DIR_RE.test(folder)) {
        // Renamed first: a sealed copy is tied to the name of the folder it is in.
        const renamed = join(root, newPreRestoreDirName());
        await rename(dir, renamed);
        dir = renamed;
      }
      for (const name of await readable(dir)) {
        const path = join(dir, name);
        const original = underDataKey(name);
        if (original !== null) {
          try {
            const raw = await readRegularFileBounded(
              path,
              MAX_SEALED_COPY_BYTES,
              "pre-restore copy",
            );
            const bytes = encryptedStore.unseal(raw.toString("utf8"), original);
            await writeSealedPreRestoreCopy(sealer, dir, original, bytes);
            await rm(path, { force: true });
            result.sealed += 1;
          } catch {
            // Kept as it is: it still opens with her data key until that is changed.
            result.failed += 1;
          }
          continue;
        }
        try {
          if (!ATOMIC_WRITE_LEFTOVER_RE.test(name)) {
            const bytes = await readRegularFileBounded(
              path,
              MAX_SINGLE_FILE_BYTES,
              "pre-restore copy",
            );
            await writeSealedPreRestoreCopy(sealer, dir, name, bytes);
            result.sealed += 1;
          }
          await rm(path, { force: true });
        } catch {
          result.failed += 1;
        }
      }
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

/**
 * Bundles user companion state (config, memory, standing orders, agenda, reminders,
 * missions, routines, play log, and SQLite DB) into one mandatory passphrase-encrypted,
 * gzipped, SHA-256 verified archive.
 */
export async function exportProfileBackup(
  sourceDataDir: string,
  archivePath: string,
  options: ProfileBackupCryptoOptions = {},
): Promise<ProfileBackupSummary> {
  const passphrase = requireNonEmptyPassphrase(
    options.passphrase,
    "Profile backup passphrase is required and cannot be empty or whitespace-only.",
  );
  await assertNotSymlinkIfExists(sourceDataDir, "source data directory");
  await assertSqliteFilesSafe(sourceDataDir);

  if (options.encryptedStore) {
    options.encryptedStore.verifyKeyAccess();
  }

  const packed: BackupFileEntry[] = [];
  const skipped: { name: string; why: string }[] = [];
  let totalBytes = 0;

  // Only the names she writes today: in a folder whose data is sealed, the plain names an
  // older version used are never hers, so nothing found under them goes into a backup.
  const sealedFolder = Boolean(options.encryptedStore) || folderWasSealed(sourceDataDir);
  const patterned = (await readdir(sourceDataDir).catch(() => [] as string[]))
    .filter((name) => isPatternStateFile(name))
    .sort();
  const names = [
    ...PROFILE_STATE_FILES.filter((name) => !(sealedFolder && name in LEGACY_PLAIN_STATE_FILES)),
    ...patterned,
  ];
  for (const name of names) {
    // Re-sealed backups are self-contained; the key slots only open the files as stored here.
    if (name === KEY_SLOTS_FILE && options.encryptedStore) continue;
    const full = join(sourceDataDir, name);
    let raw: Buffer;
    if (name === "her.db") {
      const consolidated = await readConsolidatedHerDb(sourceDataDir);
      if (consolidated === null) continue;
      raw = consolidated;
    } else {
      try {
        raw = await readRegularFileBounded(full, MAX_SINGLE_FILE_BYTES, "state file");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
    }
    // Her daemon starts with a damaged one of these and only refuses its feature until it is
    // reset; re-sealing it for the backup would fail the whole export, so it is left out.
    if (
      options.encryptedStore &&
      (isSelfCheckedSealedFile(name) || NON_ESSENTIAL_RECOVERABLE_SEALED_FILES.has(name)) &&
      !opensWith(options.encryptedStore, raw, name)
    ) {
      skipped.push({
        name,
        why: isSelfCheckedSealedFile(name)
          ? selfCheckedFileNotice(name, "left out")
          : `"${name}" was damaged and could not be opened, so it was left out of this backup.`,
      });
      continue;
    }
    // Reply records and step outputs go in while there is room; past the archive's limit the
    // rest are left out and named, rather than the whole backup failing.
    if (
      isPatternStateFile(name) &&
      totalBytes + raw.length + RESEAL_SLACK_BYTES * (packed.length + 1) >
        MAX_ARCHIVE_UNCOMPRESSED_BYTES
    ) {
      skipped.push({
        name,
        why: `"${name}" was left out: the backup would have grown past its size limit.`,
      });
      continue;
    }
    totalBytes += raw.length;
    if (totalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error("Total exported profile size exceeds safe archive limit.");
    }
    packed.push({
      name,
      sha256: sha256Hex(raw),
      bytes: raw.length,
      dataBase64: raw.toString("base64"),
    });
  }

  if (options.encryptedStore) {
    const packedNames = new Set(packed.map((entry) => entry.name));
    const skippedNames = new Set(skipped.map((entry) => entry.name));
    for (const damagedName of options.encryptedStore.getDamagedNonEssentialFiles()) {
      if (packedNames.has(damagedName) || skippedNames.has(damagedName)) continue;
      skipped.push({
        name: damagedName,
        why: `"${damagedName}" was damaged and set aside, so it was left out of this backup.`,
      });
      skippedNames.add(damagedName);
    }
  }

  if (options.encryptedStore) {
    const resealTargets = packed.filter((entry) => isPortableEncrypted(entry.name));
    if (resealTargets.length > 0) {
      const stageDir = await mkdtemp(join(tmpdir(), "astra-bkp-export-"));
      try {
        await chmod(stageDir, 0o700);
        for (const entry of resealTargets) {
          await writeAtomicPrivate(
            join(stageDir, entry.name),
            Buffer.from(entry.dataBase64, "base64"),
          );
        }
        const stageEnc = options.encryptedStore.cloneForStaging(stageDir);
        // A her.db whose rows are not sealed yet goes in only when it is hers (the one an
        // older version left when her data was first sealed); any other is refused there.
        if (plainFileIsHers(options.encryptedStore, join(sourceDataDir, "her.db"))) {
          vouchForStagedFiles(stageEnc, [join(stageDir, "her.db")]);
        }
        // A her.db from before its lookups were keyed has them keyed by this re-seal: the key
        // they are keyed with is packed with it (filled in below, like the re-sealed files).
        const madeHere = makeStagedContentKey(
          stageEnc,
          new Set(resealTargets.map((entry) => entry.name)),
        );
        await stageEnc.rotateKey(passphrase);
        for (const name of madeHere) {
          packed.push({ name, sha256: "", bytes: 0, dataBase64: "" });
        }

        totalBytes = 0;
        for (const entry of packed) {
          if (isPortableEncrypted(entry.name)) {
            const resealed = await readRegularFileBounded(
              join(stageDir, entry.name),
              MAX_SINGLE_FILE_BYTES,
              "staged encrypted file",
            );
            entry.bytes = resealed.length;
            entry.sha256 = sha256Hex(resealed);
            entry.dataBase64 = resealed.toString("base64");
          }
          totalBytes += entry.bytes;
          if (totalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
            throw new Error("Total exported profile size exceeds safe archive limit.");
          }
        }
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  const storeKeyMode: "raw" | "backup-passphrase" = options.encryptedStore
    ? "backup-passphrase"
    : "raw";
  const exportedAt = new Date().toISOString();
  const payload = {
    magic: PROFILE_BACKUP_MAGIC,
    version: 1 as const,
    exportedAt,
    storeKeyMode,
    files: packed,
  };
  const jsonText = encryptBackupJson(JSON.stringify(payload), passphrase);
  if (Buffer.byteLength(jsonText, "utf8") > MAX_ARCHIVE_ENVELOPE_JSON_BYTES) {
    throw new Error(
      `Exported profile envelope exceeds ${MAX_ARCHIVE_ENVELOPE_JSON_BYTES} byte safety limit.`,
    );
  }
  const compressed = gzipSync(Buffer.from(jsonText, "utf8"), { level: 6 });
  if (compressed.byteLength > MAX_ARCHIVE_COMPRESSED_BYTES) {
    throw new Error(
      `Exported compressed profile archive exceeds ${MAX_ARCHIVE_COMPRESSED_BYTES} byte safety limit.`,
    );
  }

  await mkdir(dirname(archivePath), { recursive: true, mode: 0o700 });
  await writeAtomicPrivate(archivePath, compressed);
  try {
    await inspectProfileBackup(archivePath, { passphrase });
  } catch (error) {
    await rm(archivePath, { force: true }).catch(() => undefined);
    throw new Error(
      `Exported profile archive failed round-trip integrity check and was removed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  return {
    version: 1,
    exportedAt,
    storeKeyMode,
    files: packed.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })),
    totalBytes,
    ...(skipped.length > 0 ? { skipped } : {}),
  };
}

export async function inspectProfileBackup(
  archivePath: string,
  options: ProfileBackupCryptoOptions = {},
): Promise<ProfileBackupSummary> {
  const rawGzip = await readArchiveBounded(archivePath);
  return parseAndVerifyArchiveImpl(rawGzip, options, {
    isAllowedStateFile,
    maxArchiveEntries: MAX_ARCHIVE_ENTRIES,
  }).summary;
}

/**
 * A restore failed, and putting the profile back as it was failed too for some files: the
 * folder is then neither the old profile nor the backup. `copiesIn` names the folders that
 * still hold those files as they were before the restore.
 */
export class ProfileRestoreRollbackError extends Error {
  readonly notPutBack: string[];
  readonly copiesIn: string[];

  constructor(cause: unknown, notPutBack: string[], copiesIn: string[]) {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(
      `${why} Putting the profile back as it was then failed for: ${notPutBack.join(", ")}.${
        copiesIn.length > 0 ? ` They are kept, as they were, in ${copiesIn.join(" and ")}.` : ""
      }`,
      { cause },
    );
    this.name = "ProfileRestoreRollbackError";
    this.notPutBack = notPutBack;
    this.copiesIn = copiesIn;
  }
}

/**
 * Validates archive magic, bounded gzip output, schema, filenames, duplicates, and per-file
 * SHA-256 BEFORE modifying any state, guards against symlinks/traversal, snapshots existing
 * files into a new folder under `pre-restore-backups/`, and atomically restores with rollback
 * on failure.
 */
export async function importProfileBackup(
  archivePath: string,
  targetDataDir: string,
  options: ProfileBackupCryptoOptions = {},
): Promise<ProfileRestoreResult> {
  const rawGzip = await readArchiveBounded(archivePath);
  const parsedArchive = parseAndVerifyArchiveImpl(rawGzip, options, {
    isAllowedStateFile,
    maxArchiveEntries: MAX_ARCHIVE_ENTRIES,
  });
  const { summary, storeKeyMode } = parsedArchive;
  const notRestored = plainFilesBesideTheirSealedForm(parsedArchive.decodedFiles);
  const decodedFiles = parsedArchive.decodedFiles.filter((file) => !notRestored.includes(file));

  await recoverInterruptedProfileRestore(targetDataDir, {
    encryptedStore: options.targetEncryptedStore ?? null,
  });
  await preflightRestoreTargetDirImpl(
    targetDataDir,
    decodedFiles,
    Boolean(options.lockedRecoveryKeyring),
    {
      profileStateFiles: PROFILE_STATE_FILES,
      legacyExclusionsFile: LEGACY_EXCLUSIONS_FILE,
      sealedExclusionsFile: SEALED_EXCLUSIONS_FILE,
    },
  );
  await refuseWhileHerRecordsAreOpen(targetDataDir);

  let lockedRecoveryKey: Buffer | null = null;
  if (options.lockedRecoveryKeyring) {
    lockedRecoveryKey = await prepareLockedRecoveryImportImpl(
      targetDataDir,
      decodedFiles,
      storeKeyMode,
      options,
      isPortableEncrypted,
    );
  } else if (options.targetEncryptedStore) {
    options.targetEncryptedStore.verifyKeyAccess();
    const targetMaterial = options.targetEncryptedStore.getStagingKeyMaterial();
    if (
      storeKeyMode === "backup-passphrase" &&
      decodedFiles.some((f) => isPortableEncrypted(f.name))
    ) {
      const backupPassphrase = requireNonEmptyPassphrase(
        options.passphrase,
        "Encrypted profile backup requires a non-empty passphrase.",
      );
      await resealBackupFiles(
        decodedFiles,
        backupPassphrase,
        targetMaterial.mode === "passphrase" ? targetMaterial.passphrase : targetMaterial.key,
        isPortableEncrypted,
      );
    }
  }

  // The record of which skills were imported is never left holding less than it did: what is
  // restored is the record here and the backup's together (read before anything is set aside,
  // and read again when it is written, under its lock).
  const recordSealer =
    options.targetEncryptedStore ??
    (lockedRecoveryKey
      ? new EncryptedStore({ dataDir: resolve(targetDataDir), key: lockedRecoveryKey })
      : null);
  const recordKeptOnly = await keepImportedSkillRecord(targetDataDir, decodedFiles, recordSealer);

  let quarantineRes: QuarantineLockedDataDirResult | null = null;
  let localCopyKeyWasThere = true;
  let olderSnapshotsNoteWasThere = true;
  if (options.lockedRecoveryKeyring) {
    localCopyKeyWasThere = await lstat(join(resolve(targetDataDir), SNAPSHOT_KEY_FILE)).then(
      () => true,
      () => false,
    );
    olderSnapshotsNoteWasThere = await lstat(
      join(resolve(targetDataDir), SNAPSHOT_UPGRADE_FILE),
    ).then(
      () => true,
      () => false,
    );
    quarantineRes = await quarantineLockedDataDir(targetDataDir, { confirmQuarantine: true });
  }

  let realTargetDir: string | null = null;
  const originals = new Map<string, Buffer>();
  const committedNames: string[] = [];
  /** Stale files taken out: those with a copy in `originals`, and those moved to the snapshot. */
  const removedNames: string[] = [];
  const movedToSnapshot: { name: string; from: string; to: string }[] = [];
  /** The snapshot folder, once it holds a copy of anything. */
  let copiesKeptIn: string | null = null;
  let journalPath: string | null = null;
  let journalDir: string | null = null;
  let hadSavedCopies = false;

  try {
    await assertNotSymlinkIfExists(targetDataDir, "target data directory");
    await mkdir(targetDataDir, { recursive: true, mode: 0o700 });
    realTargetDir = await realpath(targetDataDir);

    const backupsRoot = join(realTargetDir, PRE_RESTORE_BACKUPS_DIR);
    await assertNotSymlinkIfExists(backupsRoot, "pre-restore-backups directory");

    const snapshotDir = join(backupsRoot, newPreRestoreDirName());
    let snapshotCreated = false;
    // What seals the copies: her store, or (in a locked recovery) the key that was just put
    // in the keyring. Taken as a bare key there: opening a keyring store on this folder now
    // would rewrite key-slots.json before its copy is made.
    const sealWith =
      options.targetEncryptedStore ??
      (lockedRecoveryKey
        ? new EncryptedStore({ dataDir: realTargetDir, key: lockedRecoveryKey })
        : null);
    let copySealer: EncryptedStore | null = null;

    // Looked for, and checked, before anything is changed.
    const stale = await staleStateFilesImpl(
      realTargetDir,
      new Set(decodedFiles.map((file) => file.name)),
      {
        profileStateFiles: PROFILE_STATE_FILES,
        keptAcrossRestore,
        keptOnRestoreSelfChecked: KEPT_ON_RESTORE_SELF_CHECKED,
      },
    );
    const notes = await selfCheckedRestoreNotesImpl(
      realTargetDir,
      decodedFiles,
      options.targetEncryptedStore,
      KEPT_ON_RESTORE_SELF_CHECKED,
      "mcp-tools.lock.enc",
    );
    for (const file of notRestored) {
      notes.push(
        `The backup holds "${file.name}" beside the sealed "${LEGACY_PLAIN_STATE_FILES[file.name] ?? ""}"; only the sealed one was restored.`,
      );
    }
    if (sealWith) await assertKeptAsSealedImpl(realTargetDir, stale, sealWith, PROFILE_STATE_FILES);

    // Every file the restore writes over (her files named after what they hold included) is
    // kept as it was before any is written: a restore that fails puts each back.
    const overwritten = new Set<string>([
      ...PROFILE_STATE_FILES,
      ...SQLITE_SIDECARS,
      ...decodedFiles.map((file) => file.name),
    ]);
    for (const name of overwritten) {
      const existing = resolve(realTargetDir, name);
      await assertNotSymlinkIfExists(existing, "existing state file");
      if (!isInside(existing, realTargetDir)) {
        throw new Error(`Unsafe restore path "${name}".`);
      }
      try {
        const bytes = await readRegularFileBounded(
          existing,
          MAX_SINGLE_FILE_BYTES,
          "existing state file",
        );
        if (!snapshotCreated) {
          await mkdir(snapshotDir, { recursive: true, mode: 0o700 });
          snapshotCreated = true;
          copiesKeptIn = snapshotDir;
        }
        if (sealWith) {
          copySealer ??= localCopySealer(sealWith, PRE_RESTORE_PURPOSE, backupsRoot);
          await writeSealedPreRestoreCopy(copySealer, snapshotDir, name, bytes);
        } else {
          await writeAtomicPrivate(join(snapshotDir, name), bytes);
        }
        originals.set(name, bytes);
        hadSavedCopies = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }

    // Snapshot stale files BEFORE writing any restored file so a crash mid-restore can roll back
    // every overwritten AND stale file cleanly using the recovery journal.
    const staleSealedFiles: string[] = [];
    const staleUnopenedFiles: string[] = [];
    const staleUnderDataKey: string[] = [];
    const staleToRemoveAfterWrite: string[] = [];
    const staleToMoveAfterWrite: { name: string; from: string; to: string }[] = [];
    for (const name of stale) {
      const from = resolve(realTargetDir, name);
      await assertNotSymlinkIfExists(from, "stale state file");
      if (originals.has(name)) {
        staleToRemoveAfterWrite.push(name);
        continue;
      }
      if (sealWith && (await lstat(from)).size <= MAX_SINGLE_FILE_BYTES) {
        if (!snapshotCreated) {
          await mkdir(snapshotDir, { recursive: true, mode: 0o700 });
          snapshotCreated = true;
          copiesKeptIn = snapshotDir;
        }
        const sealedBytes = await readRegularFileBounded(
          from,
          MAX_SINGLE_FILE_BYTES,
          "stale state file",
        );
        copySealer ??= localCopySealer(sealWith, PRE_RESTORE_PURPOSE, backupsRoot);
        const opened = opensAs(sealWith, sealedBytes, name);
        if (
          opened === null &&
          (isSelfCheckedSealedFile(name) || NON_ESSENTIAL_RECOVERABLE_SEALED_FILES.has(name))
        ) {
          await writeSealedPreRestoreCopy(copySealer, snapshotDir, `${name}.unopened`, sealedBytes);
          staleUnopenedFiles.push(name);
          notes.push(
            `"${name}" did not open with your key (damaged, or set aside by a key change); it was kept as it was among the copies the restore made.`,
          );
        } else {
          const bytes = opened ?? sealWith.unseal(sealedBytes.toString("utf8"), name);
          await writeSealedPreRestoreCopy(copySealer, snapshotDir, name, bytes);
          staleSealedFiles.push(name);
        }
        originals.set(name, sealedBytes);
        hadSavedCopies = true;
        staleToRemoveAfterWrite.push(name);
        continue;
      }
      const to = join(snapshotDir, sealWith ? `${name}${PRE_RESTORE_UNDER_DATA_KEY_SUFFIX}` : name);
      staleUnderDataKey.push(name);
      staleToMoveAfterWrite.push({ name, from, to });
    }

    // Validate all destination paths and symlink safety before writing any target file.
    for (const file of decodedFiles) {
      const dest = resolve(realTargetDir, file.name);
      if (!isInside(dest, realTargetDir)) {
        throw new Error(`Refused Zip-Slip restore outside target dir: "${file.name}".`);
      }
      await assertNotSymlinkIfExists(dest, "restore destination");
    }

    // Write the durable recovery journal before mutating any file in targetDataDir.
    const restoreNames = [
      ...new Set([
        ...decodedFiles.map((file) => file.name),
        ...(recordSealer ? [SEALED_SINCE_FILE] : []),
      ]),
    ];
    if (!snapshotCreated) {
      await mkdir(snapshotDir, { recursive: true, mode: 0o700 });
      snapshotCreated = true;
    }
    journalDir = backupsRoot;
    journalPath = join(backupsRoot, RESTORE_JOURNAL_FILE);
    const journal: RestoreJournal = {
      version: 1,
      snapshotDirName: basename(snapshotDir),
      sealedCopies: Boolean(sealWith),
      hadFiles: [...originals.keys()],
      staleSealedFiles,
      staleUnopenedFiles,
      restoreNames,
      staleUnderDataKey,
    };
    await writeAtomicPrivate(journalPath, Buffer.from(JSON.stringify(journal, null, 2), "utf8"));

    const restoredFiles: string[] = [];
    for (const file of decodedFiles) {
      const dest = resolve(realTargetDir, file.name);
      if (file.name === IMPORTED_SKILL_RECORD_FILE) {
        await writeImportedSkillRecordUnderLock(realTargetDir, file.bytes, recordSealer);
      } else {
        await writeAtomicPrivate(dest, file.bytes);
      }
      committedNames.push(file.name);
      await options.onAfterWriteRestoredFileForTest?.(file.name);
      // The record of imported skills, when the backup held none, was kept rather than restored.
      if (!(recordKeptOnly && file.name === IMPORTED_SKILL_RECORD_FILE)) {
        restoredFiles.push(file.name);
      }
    }

    // A backup that holds both forms of her notes: the sealed one is the one that counts.
    const restoredSet = new Set(restoredFiles);
    if (restoredSet.has("memory.enc") && restoredSet.has("memory.json")) {
      const legacyMemoryPath = resolve(realTargetDir, "memory.json");
      await assertNotSymlinkIfExists(legacyMemoryPath, "stale legacy memory file");
      await rm(legacyMemoryPath, { force: true });
    }

    // Remove/move stale files now that every restored file is in place.
    for (const name of staleToRemoveAfterWrite) {
      const from = resolve(realTargetDir, name);
      await assertNotSymlinkIfExists(from, "stale state file");
      removedNames.push(name);
      await rm(from, { force: true });
    }
    for (const move of staleToMoveAfterWrite) {
      await assertNotSymlinkIfExists(move.from, "stale state file");
      await rename(move.from, move.to);
      movedToSnapshot.push(move);
      copiesKeptIn = snapshotDir;
      hadSavedCopies = true;
    }

    // An older version's backup holds plain files: note them as hers once restored.
    if (recordSealer) {
      const note = sealedSinceNoteWithRestored(
        recordSealer,
        decodedFiles.filter(
          (file) => file.name in LEGACY_PLAIN_STATE_FILES || file.name === "her.db",
        ),
      );
      if (note !== null) await writeAtomicPrivate(join(realTargetDir, SEALED_SINCE_FILE), note);
    }

    // Commit point: delete the recovery journal and clear any stale mixed-restore warnings.
    await rm(journalPath, { force: true });
    journalPath = null;
    await clearMixedRestoreWarningImpl(targetDataDir);
    if (!hadSavedCopies) {
      await rmdir(snapshotDir).catch(() => undefined);
      await rmdir(backupsRoot).catch(() => undefined);
      snapshotCreated = false;
    }

    return {
      restoredFiles,
      backupSnapshotDir: snapshotCreated && hadSavedCopies ? snapshotDir : null,
      exportedAt: summary.exportedAt,
      removedFiles: [...removedNames, ...movedToSnapshot.map((moved) => moved.name)]
        .filter((name) => !SQLITE_SIDECARS.some((sidecar) => sidecar === name))
        .sort(),
      notes,
    };
  } catch (error) {
    // Everything is put back as it was. What cannot be is named in the error thrown, with
    // where its copy is: the caller must not be told the profile is as it was before.
    const notPutBack = new Set<string>();
    const copiesIn: string[] = copiesKeptIn ? [copiesKeptIn] : [];
    const putBack = async (name: string, work: () => Promise<unknown>): Promise<void> => {
      try {
        await work();
      } catch {
        notPutBack.add(name);
      }
    };
    if (realTargetDir) {
      const targetDir = realTargetDir;
      for (const moved of movedToSnapshot) {
        await putBack(moved.name, () => rename(moved.to, moved.from));
      }
      for (const name of removedNames) {
        const prev = originals.get(name);
        if (prev) {
          await putBack(name, () => writeAtomicPrivate(resolve(targetDir, name), prev));
        }
      }
      for (const name of committedNames) {
        const dest = resolve(targetDir, name);
        const prev = originals.get(name);
        await putBack(name, () =>
          prev ? writeAtomicPrivate(dest, prev) : rm(dest, { force: true }),
        );
      }
    }
    let ownCopiesStay = false;
    if (realTargetDir && options.lockedRecoveryKeyring && copiesKeptIn) {
      const own = copiesKeptIn;
      if (notPutBack.size === 0) {
        try {
          await rm(own, { recursive: true, force: true });
          copiesIn.splice(copiesIn.indexOf(own), 1);
          await rmdir(dirname(own)).catch(() => undefined);
        } catch {
          ownCopiesStay = true;
        }
      } else {
        ownCopiesStay = true;
      }
    }
    if (quarantineRes?.quarantineDir && quarantineRes.movedFiles.length > 0) {
      const quarantineDir = quarantineRes.quarantineDir;
      const restoreRoot =
        realTargetDir ?? (await realpath(targetDataDir).catch(() => resolve(targetDataDir)));
      let allBack = true;
      for (const name of quarantineRes.movedFiles) {
        const staysAside =
          (ownCopiesStay && COPIES_AND_THEIR_KEY.has(name)) ||
          (SET_ASIDE_WITH_THEIR_KEYS.includes(name) &&
            (await lstat(join(restoreRoot, name)).then(
              () => true,
              () => false,
            )));
        try {
          if (!staysAside) {
            await rename(join(quarantineDir, name), join(restoreRoot, name));
            continue;
          }
        } catch {
          // Counted below as not put back.
        }
        allBack = false;
        notPutBack.add(name);
      }
      if (allBack) {
        await rm(quarantineDir, { recursive: true, force: true }).catch(() => undefined);
        const qParent = dirname(quarantineDir);
        const remaining = await readdir(qParent).catch(() => null);
        if (remaining && remaining.length === 0) {
          await rm(qParent, { recursive: true, force: true }).catch(() => undefined);
        }
      } else {
        // The only copy of a file that could not be moved back is in there: it stays.
        copiesIn.push(quarantineDir);
      }
    }
    if (realTargetDir && !localCopyKeyWasThere && !ownCopiesStay) {
      await rm(join(realTargetDir, SNAPSHOT_KEY_FILE), { force: true }).catch(() => undefined);
    }
    if (realTargetDir && !olderSnapshotsNoteWasThere && !ownCopiesStay) {
      await rm(join(realTargetDir, SNAPSHOT_UPGRADE_FILE), { force: true }).catch(() => undefined);
    }
    if (notPutBack.size === 0 && journalPath) {
      await rm(journalPath, { force: true }).catch(() => undefined);
      if (!hadSavedCopies && journalDir) {
        await rmdir(journalDir).catch(() => undefined);
        await rmdir(dirname(journalDir)).catch(() => undefined);
      }
    }
    if (notPutBack.size > 0) {
      const sortedNotPutBack = [...notPutBack].sort();
      const detectedAt = new Date().toISOString();
      // Keep restore-in-progress.json intact so the next startup retries and completes
      // rollback for every remaining file from pre-restore-backups. Only update
      // staleUnderDataKey if a moved file was already renamed back out of the snapshot dir.
      if (
        journalPath &&
        movedToSnapshot.length > 0 &&
        movedToSnapshot.some((m) => !notPutBack.has(m.name))
      ) {
        const rawJournalBuf = await readFile(journalPath).catch(() => null);
        if (rawJournalBuf) {
          try {
            const parsed = JSON.parse(rawJournalBuf.toString("utf8")) as Record<string, unknown>;
            const prevUnderDataKey = Array.isArray(parsed["staleUnderDataKey"])
              ? parsed["staleUnderDataKey"].filter((n): n is string => typeof n === "string")
              : [];
            const movedBackNames = new Set(
              movedToSnapshot.filter((m) => !notPutBack.has(m.name)).map((m) => m.name),
            );
            const updatedJournal = {
              ...parsed,
              staleUnderDataKey: prevUnderDataKey.filter((n) => !movedBackNames.has(n)),
            };
            await writeAtomicPrivate(
              journalPath,
              Buffer.from(JSON.stringify(updatedJournal, null, 2), "utf8"),
            ).catch(() => undefined);
          } catch {
            // Keep existing journal intact on parse error.
          }
        }
      }
      const persistedJournalName: string | null = journalPath ? basename(journalPath) : null;
      const warning: ProfileRestoreMixedStateWarning = {
        detectedAt,
        reason:
          "Profile restore failed and some files could not be rolled back cleanly. Your profile may contain a mix of old and new files.",
        failedFiles: sortedNotPutBack,
        journalFile: persistedJournalName,
        recoveryCopiesDir: copiesIn[0] ? basename(copiesIn[0]) : null,
      };
      if (journalDir) {
        await persistMixedRestoreWarningFile(journalDir, warning);
      }
      recordMixedRestoreWarningImpl(targetDataDir, warning);
      throw new ProfileRestoreRollbackError(error, sortedNotPutBack, copiesIn);
    }
    throw error;
  }
}

/**
 * Rolls back any profile restore interrupted mid-flight (leaving `restore-in-progress.json`
 * inside `pre-restore-backups/`). Validates and pre-stages every rollback copy before modifying
 * `targetDataDir` so a bad copy never leaves a mixed old/new state, and retains the journal on
 * transient I/O errors so the next startup retries cleanly.
 */
export async function recoverInterruptedProfileRestore(
  targetDataDir: string,
  options: { encryptedStore?: EncryptedStore | null } = {},
): Promise<{ recovered: boolean; restoredFiles: string[]; removedFiles: string[] }> {
  const backupsRoot = join(resolve(targetDataDir), PRE_RESTORE_BACKUPS_DIR);
  const journalPath = join(backupsRoot, RESTORE_JOURNAL_FILE);
  let rawJournal: Buffer;
  try {
    const rootStat = await lstat(backupsRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return { recovered: false, restoredFiles: [], removedFiles: [] };
    }
    rawJournal = await readRegularFileBounded(journalPath, MAX_SINGLE_FILE_BYTES, "restore journal");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { recovered: false, restoredFiles: [], removedFiles: [] };
    }
    throw error;
  }

  let realTargetDir: string;
  const restoredFiles: string[] = [];
  const removedFiles: string[] = [];
  const failedFiles: string[] = [];
  let activeSnapshotDirName: string | null = null;
  let recoveredAny = false;
  let phase2Started = false;

  try {
    realTargetDir = await realpath(targetDataDir);
    const parsedTop = RestoreJournalSchema.safeParse(JSON.parse(rawJournal.toString("utf8")));
    if (!parsedTop.success) {
      throw new Error("Refused malformed restore recovery journal.");
    }
    const entries = [parsedTop.data.snapshotDirName];

    for (const dirName of entries) {
      if (!/^r-[0-9a-f]{32}$/.test(dirName)) continue;
      activeSnapshotDirName = dirName;
      const snapshotDir = join(backupsRoot, dirName);
      const dirStat = await lstat(snapshotDir).catch(() => null);
      if (!dirStat?.isDirectory() || dirStat.isSymbolicLink()) {
        throw new Error(`Invalid restore snapshot directory for journal: "${dirName}".`);
      }
      const parsed = parsedTop;
      if (!parsed.success || parsed.data.snapshotDirName !== dirName) {
        throw new Error(`Refused malformed restore recovery journal in "${dirName}".`);
      }
      const journal = parsed.data;
      if (journal.sealedCopies && !options.encryptedStore) {
        // Wait until the vault unlocks before rolling back sealed pre-restore copies.
        return { recovered: false, restoredFiles, removedFiles };
      }
      const enc = options.encryptedStore ?? null;
      const staleSealedSet = new Set(journal.staleSealedFiles);
      const staleUnopenedSet = new Set(journal.staleUnopenedFiles);
      const hadSet = new Set(journal.hadFiles);

      // Phase 1: validate and read EVERY rollback copy before modifying a single target file.
      const stagedWrites: Array<{ name: string; dest: string; bytes: Buffer }> = [];
      const stagedRemovals: Array<{ name: string; dest: string }> = [];

      for (const name of journal.staleUnderDataKey) {
        try {
          const dest = resolve(realTargetDir, name);
          if (!isInside(dest, realTargetDir)) {
            throw new Error(`Unsafe restore rollback path "${name}".`);
          }
          const from = join(
            snapshotDir,
            journal.sealedCopies ? `${name}${PRE_RESTORE_UNDER_DATA_KEY_SUFFIX}` : name,
          );
          const fromStat = await lstat(from).catch(() => null);
          if (!fromStat?.isFile() || fromStat.isSymbolicLink()) {
            throw new Error(`Missing or invalid restore rollback copy for "${name}".`);
          }
          await assertNotSymlinkIfExists(dest, "restore rollback destination");
          const bytes = await readRegularFileBounded(
            from,
            MAX_SINGLE_FILE_BYTES,
            "restore rollback copy",
          );
          stagedWrites.push({ name, dest, bytes });
        } catch (fileErr) {
          failedFiles.push(name);
          throw fileErr;
        }
      }

      for (const name of journal.hadFiles) {
        try {
          const dest = resolve(realTargetDir, name);
          if (!isInside(dest, realTargetDir)) {
            throw new Error(`Unsafe restore rollback path "${name}".`);
          }
          await assertNotSymlinkIfExists(dest, "restore rollback destination");
          let bytes: Buffer;
          if (journal.sealedCopies && enc) {
            const copyName = staleUnopenedSet.has(name) ? `${name}.unopened` : name;
            const opened = await readPreRestoreBackupFile(enc, snapshotDir, copyName);
            bytes = staleSealedSet.has(name)
              ? Buffer.from(JSON.stringify(enc.seal(opened, name)), "utf8")
              : opened;
          } else {
            bytes = await readRegularFileBounded(
              join(snapshotDir, name),
              MAX_SINGLE_FILE_BYTES,
              "restore rollback copy",
            );
          }
          stagedWrites.push({ name, dest, bytes });
        } catch (fileErr) {
          failedFiles.push(name);
          throw fileErr;
        }
      }

      for (const name of journal.restoreNames) {
        if (hadSet.has(name)) continue;
        try {
          const dest = resolve(realTargetDir, name);
          if (!isInside(dest, realTargetDir)) {
            throw new Error(`Unsafe restore rollback path "${name}".`);
          }
          await assertNotSymlinkIfExists(dest, "restore rollback removal");
          stagedRemovals.push({ name, dest });
        } catch (fileErr) {
          failedFiles.push(name);
          throw fileErr;
        }
      }

      // Phase 2: commit atomically only after every preflight check and read succeeded.
      phase2Started = true;
      for (const item of stagedWrites) {
        try {
          await writeAtomicPrivate(item.dest, item.bytes);
          restoredFiles.push(item.name);
        } catch (fileErr) {
          failedFiles.push(item.name);
          throw fileErr;
        }
      }

      for (const item of stagedRemovals) {
        try {
          const st = await lstat(item.dest).catch(() => null);
          if (st) {
            await rm(item.dest, { force: true });
            removedFiles.push(item.name);
          }
        } catch (fileErr) {
          failedFiles.push(item.name);
          throw fileErr;
        }
      }

      await rm(journalPath, { force: true });
      await clearMixedRestoreWarningImpl(targetDataDir);
      recoveredAny = true;
    }
  } catch (error) {
    // Retain the journal on transient I/O errors (or mid-commit failure while snapshot copies
    // remain intact) so the next startup retries cleanly. Only permanent Phase 1 defects move
    // the journal aside to avoid replay loops.
    const errText = error instanceof Error ? error.message : String(error);
    let journalFileName: string | null = RESTORE_JOURNAL_FILE;
    let failedJournalPath: string | null = null;
    if (!isTransientRollbackError(error) && !phase2Started) {
      journalFileName = `restore-failed-${Date.now()}.json`;
      failedJournalPath = join(backupsRoot, journalFileName);
      await rename(journalPath, failedJournalPath).catch(() => undefined);
    }
    const warning = recordMixedRestoreWarningImpl(targetDataDir, {
      detectedAt: new Date().toISOString(),
      reason: `Interrupted profile restore could not finish rolling back (${errText}). Your profile may contain a mix of old and new files.`,
      failedFiles,
      journalFile: journalFileName,
      recoveryCopiesDir: activeSnapshotDirName,
    });
    if (failedJournalPath) {
      await persistMixedWarningInFailedJournal(failedJournalPath, rawJournal, warning);
    } else {
      await persistMixedRestoreWarningFile(backupsRoot, warning);
    }
    throw error;
  }

  return { recovered: recoveredAny, restoredFiles, removedFiles };
}
