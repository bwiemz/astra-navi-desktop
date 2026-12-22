import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  constants as fsConstants,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import type { ProfileBackupSummary, ProfileRestoreResult } from "../shared/settings.ts";
import {
  detectExistingCiphertextSync,
  EncryptedStore,
  KEY_SLOTS_FILE,
  KeyUnavailableError,
  isSelfCheckedSealedFile,
  NON_ESSENTIAL_RECOVERABLE_SEALED_FILES,
  SELF_CHECKED_SEALED_FILES,
  selfCheckedFileNotice,
  withExclusiveLockFile,
  type KeyringSecretBackend,
} from "./encryptedStore.ts";
import { HELD_FOR_LATER_FILE } from "./heldForLaterFiles.ts";
import {
  isRecoveryEnvelopeTarget,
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
import { writeFileDurably } from "./durableFile.ts";
import {
  IMPORTED_SKILL_RECORD_FILE,
  IMPORTED_SKILL_RECORD_LOCK,
  restoredImportedSkillRecord,
} from "./importedSkillRecord.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { isInside } from "./riskRules.ts";
import { CONFIG_SEALED_FILE } from "./sealedConfig.ts";
import { resolveLocalSecretBackend, type LocalSecretBackendProbe } from "./secrets.ts";
import { SEALED_MODEL_KEY_FILE } from "./modelKey.ts";
import { CONTENT_KEY_FILE, CONTENT_KEY_UPGRADE_FILE, keyedDigest } from "./sealedColumns.ts";
import {
  folderWasSealed,
  sealedSinceNoteWithRestored,
  plainFileIsHers,
  SEALED_SINCE_FILE,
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

export type { ProfileBackupSummary, ProfileRestoreResult };
export {
  ANLIFE_EXTENSION,
  ANLIFE_SCHEMA_VERSION,
  exportAnlifeBundle,
  importAnlifeBundle,
  verifyAnlifeBundle,
  type AnlifeExportSummary,
  type AnlifeImportSummary,
  type AnlifeVerifyResult,
};

export const PROFILE_BACKUP_MAGIC = "ASTRANAVI_PROFILE_V1";
export const PROFILE_BACKUP_ENC_MAGIC = "ASTRANAVI_PROFILE_ENC_V1";
export const MAX_ARCHIVE_COMPRESSED_BYTES = 200 * 1024 * 1024;
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
export const MAX_ARCHIVE_ENVELOPE_JSON_BYTES = 256 * 1024 * 1024;
export const MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024;
const MAX_BASE64_LEN = Math.ceil((MAX_SINGLE_FILE_BYTES * 4) / 3) + 8;
const SCRYPT_PARAMS = { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;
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

export interface ProfileBackupCryptoOptions {
  passphrase?: string;
  allowUnencryptedLegacy?: boolean;
  encryptedStore?: EncryptedStore;
  targetEncryptedStore?: EncryptedStore;
  lockedRecoveryKeyring?: {
    keyring: KeyringSecretBackend;
    secretBackend?: LocalSecretBackendProbe;
  };
  /** Test seam invoked after each restored file is atomically written so crash recovery can be exercised. */
  onAfterWriteRestoredFileForTest?: (name: string) => void | Promise<void>;
}

export const RESTORE_JOURNAL_FILE = "restore-in-progress.json";

const RestoreJournalSchema = z.object({
  version: z.literal(1),
  snapshotDirName: z.string().regex(/^r-[0-9a-f]{32}$/),
  sealedCopies: z.boolean(),
  hadFiles: z.array(z.string()),
  staleSealedFiles: z.array(z.string()).default([]),
  staleUnopenedFiles: z.array(z.string()).default([]),
  restoreNames: z.array(z.string()),
  staleUnderDataKey: z.array(z.string()),
});
type RestoreJournal = z.infer<typeof RestoreJournalSchema>;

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

/** Room left for the few bytes a file's sealed envelope may grow by when it is re-sealed. */
const RESEAL_SLACK_BYTES = 4096;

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

const SQLITE_SIDECARS = ["her.db-wal", "her.db-shm"] as const;

/**
 * What is left of the profile that was here once the backup's files are in place: every
 * profile state file the backup does not hold, and every other sealed file in the folder
 * (her reply records, a mission's step output, a copy made before a migration, a list an
 * older version kept in plain text). Found by looking at the folder, so a sealed file added
 * later is covered without being named here. A restore takes them out, so that nothing of
 * the old profile is read as part of the restored one.
 *
 * A self-checked file (the MCP tool pins) is not among them: without it its owner would
 * start it over unasked, which is weaker than keeping the one that is here.
 */
async function staleStateFiles(
  realTargetDir: string,
  inBackup: ReadonlySet<string>,
): Promise<string[]> {
  const candidates = new Set<string>([...PROFILE_STATE_FILES, ...SQLITE_SIDECARS]);
  let entries: string[] = [];
  try {
    entries = await readdir(realTargetDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const name of entries) {
    if (name.endsWith(".enc")) candidates.add(name);
  }
  const stale: string[] = [];
  for (const name of [...candidates].sort()) {
    if (inBackup.has(name) || keptAcrossRestore(name)) continue;
    // The MCP pins stay (see above). Her other self-checked files (`isSelfCheckedSealedFile`:
    // the segments of her reply records) are the profile's, and go like the rest: one that
    // does not open is kept as it is among the copies, unopened (see the restore).
    if (KEPT_ON_RESTORE_SELF_CHECKED.has(name)) continue;
    const full = resolve(realTargetDir, name);
    if (!isInside(full, realTargetDir)) throw new Error(`Unsafe restore path "${name}".`);
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (st.isSymbolicLink()) throw new Error(`Refused symlink existing state file: "${name}".`);
    if (!st.isFile()) throw new Error(`Refused non-regular existing state file: "${name}".`);
    stale.push(name);
  }
  return stale;
}

/**
 * True when the backup's settings name no MCP server; false when they do or cannot be read.
 * The settings are sealed (`config.enc`, by now under this computer's key) or, from an older
 * version, a readable `config.json`.
 */
function backupNamesNoMcpServer(
  decodedFiles: readonly { name: string; bytes: Buffer }[],
  targetStore: EncryptedStore | undefined,
): boolean {
  let text: string | null = null;
  try {
    const sealed = decodedFiles.find((file) => file.name === CONFIG_SEALED_FILE);
    if (sealed && targetStore) {
      text = targetStore.unseal(sealed.bytes.toString("utf8"), CONFIG_SEALED_FILE).toString("utf8");
    } else if (!sealed) {
      text =
        decodedFiles.find((file) => file.name === "config.json")?.bytes.toString("utf8") ?? null;
    }
    if (text === null) return false;
    const parsed = JSON.parse(text) as { mcp?: { servers?: unknown } };
    return Array.isArray(parsed.mcp?.servers) && parsed.mcp.servers.length === 0;
  } catch {
    return false;
  }
}

/**
 * What to tell the user about each self-checked file the backup does not hold. One that is
 * already here is kept; with none here its owner starts over at its next use.
 */
async function selfCheckedRestoreNotes(
  realTargetDir: string,
  decodedFiles: readonly { name: string; bytes: Buffer }[],
  targetStore: EncryptedStore | undefined,
): Promise<string[]> {
  const notes: string[] = [];
  for (const name of KEPT_ON_RESTORE_SELF_CHECKED) {
    if (decodedFiles.some((file) => file.name === name)) continue;
    let kept: Buffer | null = null;
    try {
      kept = await readRegularFileBounded(
        resolve(realTargetDir, name),
        MAX_SINGLE_FILE_BYTES,
        "existing state file",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (name !== "mcp-tools.lock.enc") {
      if (kept) notes.push(`The backup does not hold "${name}"; the one already here was kept.`);
      continue;
    }
    if (kept && targetStore && !opensWith(targetStore, kept, name)) {
      notes.push(
        `This backup holds no MCP tool pins. ${selfCheckedFileNotice(name, "kept as they are")}`,
      );
    } else if (kept) {
      notes.push(
        "This backup holds no MCP tool pins, so the pins this computer already had were kept: " +
          "an MCP server whose tools differ from them is refused until you approve the change " +
          "(astra mcp pending).",
      );
    } else if (!backupNamesNoMcpServer(decodedFiles, targetStore)) {
      notes.push(
        "This backup holds no MCP tool pins: each MCP server's tools are pinned as they are " +
          "when it next connects.",
      );
    }
  }
  return notes;
}

const EncryptedProfileSchema = z.object({
  magic: z.literal(PROFILE_BACKUP_ENC_MAGIC),
  version: z.literal(1),
  alg: z.literal("aes-256-gcm"),
  salt: z.string().min(1),
  iv: z.string().min(1),
  tag: z.string().min(1),
  ciphertext: z.string().min(1),
});

const BackupFileSchema = z.object({
  name: z.string().min(1).max(255),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  bytes: z.number().int().min(0).max(MAX_SINGLE_FILE_BYTES),
  dataBase64: z.string().max(MAX_BASE64_LEN),
});

const ProfileBackupSchema = z.object({
  magic: z.literal(PROFILE_BACKUP_MAGIC),
  version: z.literal(1),
  exportedAt: z.string().min(1).max(64),
  storeKeyMode: z.enum(["raw", "backup-passphrase"]).optional(),
  // Every name must be one of the state files, and each only once: never more entries than that.
  files: z.array(BackupFileSchema).max(MAX_ARCHIVE_ENTRIES),
});

function requireNonEmptyPassphrase(passphrase: unknown, message: string): string {
  if (typeof passphrase !== "string" || passphrase.trim().length === 0) {
    throw new Error(message);
  }
  return passphrase;
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function digestMatches(expectedHex: string, actualBytes: Buffer): boolean {
  const clean = expectedHex.trim().toLowerCase();
  const actualHex = sha256Hex(actualBytes);
  const a = Buffer.from(clean, "hex");
  const b = Buffer.from(actualHex, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function assertNotSymlinkIfExists(path: string, label: string): Promise<void> {
  try {
    const st = await lstat(path);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink ${label}: "${basename(path)}".`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

async function readRegularFileBounded(
  filePath: string,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const st = await lstat(filePath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refused symlink ${label}: "${basename(filePath)}".`);
  }
  if (!st.isFile()) {
    throw new Error(`Refused non-regular ${label}: "${basename(filePath)}".`);
  }
  const nonBlock = fsConstants.O_NONBLOCK ?? 0;
  const handle = await openNoFollow(filePath, fsConstants.O_RDONLY | nonBlock);
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      throw new Error(`Refused non-regular ${label}: "${basename(filePath)}".`);
    }
    if (fdStat.size > maxBytes) {
      throw new Error(
        `${label} "${basename(filePath)}" (${fdStat.size} bytes) exceeds ${maxBytes} byte limit.`,
      );
    }
    const buf = await handle.readFile();
    if (buf.length > maxBytes) {
      throw new Error(
        `${label} "${basename(filePath)}" (${buf.length} bytes) exceeds ${maxBytes} byte limit.`,
      );
    }
    return buf;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readArchiveBounded(archivePath: string): Promise<Buffer> {
  return readRegularFileBounded(archivePath, MAX_ARCHIVE_COMPRESSED_BYTES, "profile archive");
}

/**
 * Writes `bytes` in place of `targetPath` (never through a link there), so that it lasts a
 * crash or a power cut as her key files do (`writeFileDurably`): a new file beside it, mode
 * 0600, flushed to the disk, renamed into place, and its folder flushed after.
 */
async function writeAtomicPrivate(targetPath: string, bytes: Buffer): Promise<void> {
  await assertNotSymlinkIfExists(targetPath, "restore target");
  await writeFileDurably(targetPath, bytes);
}

export { PRE_RESTORE_BACKUPS_DIR, PRE_RESTORE_SEALED_SUFFIX };
/**
 * A sealed file of the old profile too large to be re-sealed during the restore is moved
 * into the restore's folder as it is (still one of her store's envelopes, sealed with her data
 * key under its own name), with this added to its name; the next start makes it a copy like
 * the others (`sealPreRestoreBackups`), and `readPreRestoreBackupFile` opens it until then.
 */
export const PRE_RESTORE_UNDER_DATA_KEY_SUFFIX = ".under-data-key";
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
/** What `writeAtomicPrivate` leaves behind when it is cut short. */
const ATOMIC_WRITE_LEFTOVER_RE = /\.[0-9a-f]{16}\.tmp$/;
const PRE_RESTORE_PURPOSE = "pre-restore-backups";
/** A sealed copy is JSON with base64 in it: about a third larger than the file it holds. */
const MAX_SEALED_COPY_BYTES = MAX_SINGLE_FILE_BYTES * 2;

function newPreRestoreDirName(): string {
  return `r-${randomBytes(16).toString("hex")}`;
}

/** Ties a sealed copy to its folder and its name, so one cannot stand in for another. */
function preRestoreContext(dirName: string, name: string): string {
  return `pre-restore:${dirName}:${name}`;
}

/**
 * Writes `bytes` into the restore's folder `backupDir` as the sealed copy of `name`, and
 * reads it back: it may be the only copy left of what the restore replaces.
 */
async function writeSealedPreRestoreCopy(
  sealer: EncryptedStore,
  backupDir: string,
  name: string,
  bytes: Buffer,
): Promise<void> {
  const context = preRestoreContext(basename(backupDir), name);
  const target = join(backupDir, `${name}${PRE_RESTORE_SEALED_SUFFIX}`);
  await writeAtomicPrivate(
    target,
    Buffer.from(JSON.stringify(sealer.seal(bytes, context)), "utf8"),
  );
  const written = await readRegularFileBounded(target, MAX_SEALED_COPY_BYTES, "pre-restore copy");
  if (!sealer.unseal(written.toString("utf8"), context).equals(bytes)) {
    await rm(target, { force: true }).catch(() => undefined);
    throw new Error(`The sealed copy of "${name}" did not read back as it was written.`);
  }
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

function encryptBackupJson(plainJson: string, passphrase: string): string {
  const validPassphrase = requireNonEmptyPassphrase(
    passphrase,
    "Profile backup passphrase cannot be empty or whitespace-only.",
  );
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = scryptSync(validPassphrase, salt, 32, SCRYPT_PARAMS);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(PROFILE_BACKUP_ENC_MAGIC, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plainJson, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    magic: PROFILE_BACKUP_ENC_MAGIC,
    version: 1 as const,
    alg: "aes-256-gcm" as const,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  });
}

function decryptBackupJson(
  enc: z.infer<typeof EncryptedProfileSchema>,
  passphrase: string | undefined,
): unknown {
  const validPassphrase = requireNonEmptyPassphrase(
    passphrase,
    "Encrypted profile backup requires a non-empty passphrase.",
  );
  const salt = Buffer.from(enc.salt, "base64");
  const iv = Buffer.from(enc.iv, "base64");
  const tag = Buffer.from(enc.tag, "base64");
  const ciphertext = Buffer.from(enc.ciphertext, "base64");
  if (salt.length !== 32 || iv.length !== 12 || tag.length !== 16) {
    throw new Error("Invalid encrypted profile backup parameters.");
  }
  const key = scryptSync(validPassphrase, salt, 32, SCRYPT_PARAMS);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(PROFILE_BACKUP_ENC_MAGIC, "utf8"));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  return JSON.parse(plain);
}

async function assertSqliteFilesSafe(dataDir: string): Promise<void> {
  for (const [name, label] of [
    ["her.db", "SQLite database"],
    ["her.db-wal", "SQLite WAL file"],
    ["her.db-shm", "SQLite SHM file"],
  ] as const) {
    const candidate = join(dataDir, name);
    try {
      const st = await lstat(candidate);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlink ${label}: "${name}".`);
      }
      if (!st.isFile()) {
        throw new Error(`Refused non-regular ${label}: "${name}".`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

async function readConsolidatedHerDb(sourceDataDir: string): Promise<Buffer | null> {
  const dbPath = join(sourceDataDir, "her.db");
  let dbBytes: Buffer;
  try {
    dbBytes = await readRegularFileBounded(dbPath, MAX_SINGLE_FILE_BYTES, "state file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }

  const walPath = join(sourceDataDir, "her.db-wal");
  let walBytes: Buffer | null = null;
  try {
    const candidateWal = await readRegularFileBounded(
      walPath,
      MAX_SINGLE_FILE_BYTES,
      "SQLite WAL file",
    );
    if (candidateWal.length > 0) {
      walBytes = candidateWal;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (!walBytes) {
    return dbBytes;
  }

  const stageDir = await mkdtemp(join(tmpdir(), "astra-bkp-wal-"));
  let tmpDb: DatabaseSync | null = null;
  try {
    await chmod(stageDir, 0o700);
    const tmpDbPath = join(stageDir, "her.db");
    await writeAtomicPrivate(tmpDbPath, dbBytes);
    await writeAtomicPrivate(`${tmpDbPath}-wal`, walBytes);
    tmpDb = new DatabaseSync(tmpDbPath);
    tmpDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    tmpDb.close();
    tmpDb = null;
    return await readRegularFileBounded(tmpDbPath, MAX_SINGLE_FILE_BYTES, "consolidated SQLite DB");
  } finally {
    if (tmpDb) {
      try {
        tmpDb.close();
      } catch {
        // ignore close errors
      }
    }
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
  }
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

  const packed: z.infer<typeof BackupFileSchema>[] = [];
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

function opensWith(store: EncryptedStore, raw: Buffer, name: string): boolean {
  return opensAs(store, raw, name) !== null;
}

/** What `raw`, the sealed file `name`, holds opened with `store`; null when it does not open. */
function opensAs(store: EncryptedStore, raw: Buffer, name: string): Buffer | null {
  try {
    return store.unseal(raw.toString("utf8"), name);
  } catch {
    return null;
  }
}

function parseAndVerifyArchive(
  rawGzip: Buffer,
  options: ProfileBackupCryptoOptions = {},
): {
  summary: ProfileBackupSummary;
  decodedFiles: { name: string; bytes: Buffer }[];
  storeKeyMode: "raw" | "backup-passphrase";
} {
  if (rawGzip.byteLength > MAX_ARCHIVE_COMPRESSED_BYTES) {
    throw new Error(
      `Invalid profile archive: compressed size exceeds ${MAX_ARCHIVE_COMPRESSED_BYTES} bytes.`,
    );
  }
  let plain: Buffer;
  try {
    plain = gunzipSync(rawGzip, { maxOutputLength: MAX_ARCHIVE_ENVELOPE_JSON_BYTES });
  } catch (error) {
    throw new Error(
      `Invalid profile archive: could not decompress cleanly (${error instanceof Error ? error.message : String(error)}).`,
      { cause: error },
    );
  }
  if (
    plain.byteLength > 32 * 1024 * 1024 &&
    plain.byteLength / Math.max(1, rawGzip.byteLength) > 100
  ) {
    throw new Error(
      "Invalid profile archive: decompression ratio exceeded safety limit (possible decompression bomb).",
    );
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(plain.toString("utf8"));
  } catch {
    throw new Error("Invalid profile archive: corrupted JSON manifest.");
  }

  const encCheck = EncryptedProfileSchema.safeParse(rawJson);
  if (encCheck.success) {
    rawJson = decryptBackupJson(encCheck.data, options.passphrase);
  } else {
    const legacyCheck = ProfileBackupSchema.safeParse(rawJson);
    if (legacyCheck.success && options.allowUnencryptedLegacy !== true) {
      throw new Error(
        "Unencrypted profile backups (ASTRANAVI_PROFILE_V1) are rejected by default; pass allowUnencryptedLegacy: true only for legacy v1.0 migration.",
      );
    }
  }

  const parsed = ProfileBackupSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new Error(`Invalid profile archive schema: ${parsed.error.message}`);
  }

  const decodedFiles: { name: string; bytes: Buffer }[] = [];
  const summaryFiles: ProfileBackupSummary["files"] = [];
  const seenNames = new Set<string>();
  let totalBytes = 0;

  for (const entry of parsed.data.files) {
    if (
      basename(entry.name) !== entry.name ||
      entry.name.includes("..") ||
      entry.name.includes("/") ||
      entry.name.includes("\\") ||
      entry.name.includes(":") ||
      entry.name.includes("\0") ||
      !isAllowedStateFile(entry.name)
    ) {
      throw new Error(`Unsafe or unsupported profile entry: "${entry.name}".`);
    }
    if (seenNames.has(entry.name)) {
      throw new Error(`Duplicate entry "${entry.name}" in profile archive.`);
    }
    seenNames.add(entry.name);

    const bytes = Buffer.from(entry.dataBase64, "base64");
    if (
      bytes.length > MAX_SINGLE_FILE_BYTES ||
      bytes.length !== entry.bytes ||
      !digestMatches(entry.sha256, bytes)
    ) {
      throw new Error(`Integrity check failed for "${entry.name}" in profile archive.`);
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error(
        `Profile archive unpacked size exceeds ${MAX_ARCHIVE_UNCOMPRESSED_BYTES} byte safety cap.`,
      );
    }
    decodedFiles.push({ name: entry.name, bytes });
    summaryFiles.push({ name: entry.name, bytes: bytes.length, sha256: entry.sha256 });
  }

  const storeKeyMode = parsed.data.storeKeyMode ?? "raw";
  return {
    summary: {
      version: 1,
      exportedAt: parsed.data.exportedAt,
      storeKeyMode,
      files: summaryFiles,
      totalBytes,
    },
    decodedFiles,
    storeKeyMode,
  };
}

export async function inspectProfileBackup(
  archivePath: string,
  options: ProfileBackupCryptoOptions = {},
): Promise<ProfileBackupSummary> {
  const rawGzip = await readArchiveBounded(archivePath);
  return parseAndVerifyArchive(rawGzip, options).summary;
}

async function preflightRestoreTargetDir(
  targetDataDir: string,
  decodedFiles: readonly { name: string; bytes: Buffer }[],
  isLockedRecovery: boolean,
): Promise<void> {
  await assertNotSymlinkIfExists(targetDataDir, "target data directory");
  let dirStat: Awaited<ReturnType<typeof lstat>>;
  try {
    dirStat = await lstat(targetDataDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`Target data path is not a directory: "${basename(targetDataDir)}".`);
  }

  const realTargetDir = await realpath(targetDataDir);
  const backupsRoot = join(realTargetDir, PRE_RESTORE_BACKUPS_DIR);
  await assertNotSymlinkIfExists(backupsRoot, "pre-restore-backups directory");
  try {
    const bkpSt = await lstat(backupsRoot);
    if (!bkpSt.isDirectory()) {
      throw new Error('Refused unsafe "pre-restore-backups" directory.');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (isLockedRecovery) {
    const quarantineRoot = join(realTargetDir, "quarantined-locked");
    await assertNotSymlinkIfExists(quarantineRoot, "quarantined-locked directory");
    try {
      const qSt = await lstat(quarantineRoot);
      if (!qSt.isDirectory()) {
        throw new Error('Refused unsafe "quarantined-locked" directory.');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const entries = await readdir(realTargetDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!isRecoveryEnvelopeTarget(entry.name)) continue;
      const candidate = join(realTargetDir, entry.name);
      const st = await lstat(candidate);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlink target "${entry.name}".`);
      }
      if (!st.isFile()) {
        throw new Error(`Refused non-regular file "${entry.name}".`);
      }
    }
  }

  for (const name of [...PROFILE_STATE_FILES, "her.db-wal", "her.db-shm"]) {
    const existing = resolve(realTargetDir, name);
    await assertNotSymlinkIfExists(existing, "existing state file");
    if (!isInside(existing, realTargetDir)) {
      throw new Error(`Unsafe restore path "${name}".`);
    }
    if (isLockedRecovery && isRecoveryEnvelopeTarget(name)) {
      try {
        const st = await lstat(existing);
        if (!st.isFile()) {
          throw new Error(`Refused non-regular existing state file: "${name}".`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    } else {
      try {
        await readRegularFileBounded(existing, MAX_SINGLE_FILE_BYTES, "existing state file");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  for (const file of decodedFiles) {
    const dest = resolve(realTargetDir, file.name);
    if (!isInside(dest, realTargetDir)) {
      throw new Error(`Refused Zip-Slip restore outside target dir: "${file.name}".`);
    }
    await assertNotSymlinkIfExists(dest, "restore destination");
  }

  for (const sidecar of [
    "her.db-wal",
    "her.db-shm",
    "memory.json",
    LEGACY_EXCLUSIONS_FILE,
    SEALED_EXCLUSIONS_FILE,
  ]) {
    const sidecarPath = resolve(realTargetDir, sidecar);
    await assertNotSymlinkIfExists(sidecarPath, "stale restore sidecar");
  }
}

/**
 * The plain files of an older version's backup that the same backup also holds sealed: one
 * that lay beside the sealed file when the backup was made, which is not hers (see
 * `LEGACY_PLAIN_STATE_FILES`).
 */
function plainFilesBesideTheirSealedForm(
  decodedFiles: readonly { name: string; bytes: Buffer }[],
): { name: string; bytes: Buffer }[] {
  const names = new Set(decodedFiles.map((file) => file.name));
  return decodedFiles.filter((file) => {
    const sealedForm = LEGACY_PLAIN_STATE_FILES[file.name];
    return typeof sealedForm === "string" && names.has(sealedForm);
  });
}

/**
 * A stale file too large to be re-sealed as a copy is moved aside as it is, named
 * `<name>.under-data-key`: a name that says it is one of her envelopes, sealed with her data
 * key. Each such file is checked to be one before anything is replaced (it is opened, as the
 * next start will open it to make it a copy); a file that is not, or is too large even for
 * that, stops the restore, since it would be kept as a readable file under a sealed name.
 */
async function assertKeptAsSealed(
  realTargetDir: string,
  stale: readonly string[],
  sealWith: EncryptedStore,
): Promise<void> {
  const withCopies = new Set<string>([...PROFILE_STATE_FILES, ...SQLITE_SIDECARS]);
  for (const name of stale) {
    // A profile state file has been read whole by now and is kept as a sealed copy.
    if (withCopies.has(name)) continue;
    const full = resolve(realTargetDir, name);
    if ((await lstat(full)).size <= MAX_SINGLE_FILE_BYTES) continue;
    try {
      const raw = await readRegularFileBounded(full, MAX_SEALED_COPY_BYTES, "stale state file");
      sealWith.unseal(raw.toString("utf8"), name);
    } catch {
      throw new Error(
        `"${name}" in the data folder is too large to be kept as a sealed copy and does not open as one of her sealed files, so the restore cannot set it aside. Nothing was replaced. Move it out of the data folder, then restore again.`,
      );
    }
  }
}

/**
 * Re-sealing staged files opens the staged her.db, and one from before her.db's lookups were
 * keyed (staged without `content-key.enc`) has them keyed then, with a content key made in the
 * staging folder, and beside it the note that her.db's older chains are still to be keyed
 * (`CONTENT_KEY_UPGRADE_FILE`). Both are made here, before the re-seal, so that they are
 * re-sealed like every other staged file; the names returned are to be taken from the staging
 * folder with the rest, so that every lookup keyed there matches wherever the files go. Throws
 * when the key cannot be made.
 */
function makeStagedContentKey(stageEnc: EncryptedStore, staged: ReadonlySet<string>): string[] {
  if (!staged.has("her.db") || staged.has(CONTENT_KEY_FILE)) return [];
  // A keyed digest makes the content key (and its note) when there is none.
  keyedDigest(stageEnc, "backup-staging", "");
  // A note staged already (left without its key by a start cut short) is taken with the rest.
  return [CONTENT_KEY_FILE, CONTENT_KEY_UPGRADE_FILE].filter(
    (name) => !staged.has(name) && existsSync(join(stageEnc.dataDir, name)),
  );
}

/**
 * Re-seals the backup's sealed files from its passphrase to `target` (her key, or her
 * passphrase) in a staging folder that is removed afterwards; `decodedFiles` get the
 * re-sealed bytes, and a content key made there goes into place with them
 * (`makeStagedContentKey`). If anything cannot be done, this throws and nothing is replaced.
 */
async function resealBackupFiles(
  decodedFiles: { name: string; bytes: Buffer }[],
  backupPassphrase: string,
  target: string | Buffer,
): Promise<void> {
  const stageDir = await mkdtemp(join(tmpdir(), "astra-bkp-import-"));
  try {
    await chmod(stageDir, 0o700);
    for (const file of decodedFiles) {
      if (isPortableEncrypted(file.name)) {
        await writeAtomicPrivate(join(stageDir, file.name), file.bytes);
      }
    }
    const stageEnc = new EncryptedStore({ dataDir: stageDir, passphrase: backupPassphrase });
    stageEnc.verifyKeyAccess();
    // What the user chose to restore, from a backup sealed with its passphrase: a her.db in it
    // from before its rows were sealed is theirs, and is sealed with the rest.
    vouchForStagedFiles(stageEnc, [join(stageDir, "her.db")]);
    const madeHere = makeStagedContentKey(stageEnc, new Set(decodedFiles.map((file) => file.name)));
    await stageEnc.rotateKey(target);
    for (const file of decodedFiles) {
      if (isPortableEncrypted(file.name)) {
        file.bytes = await readRegularFileBounded(
          join(stageDir, file.name),
          MAX_SINGLE_FILE_BYTES,
          "re-sealed restore file",
        );
      }
    }
    for (const name of madeHere) {
      decodedFiles.push({
        name,
        bytes: await readRegularFileBounded(
          join(stageDir, name),
          MAX_SINGLE_FILE_BYTES,
          "re-sealed restore file",
        ),
      });
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Makes the backup's record of imported skills (`ImportedSkillRecord`) the one here and the
 * backup's together, sealed with `sealer`, the key the folder has afterwards (each is opened
 * with it too): a restore never leaves it holding less than either did, and a backup without
 * one (made before it existed) takes nothing away. When either is there but does not open, or
 * the one here is gone though this folder had kept one (its own settings say so; the restored
 * settings would not), the record written asks for every skill present at the next start to
 * be recorded as imported. Without a key to seal with (test rigs), the one here stays when the
 * backup has none, and a restore that would have to merge two is refused before anything is
 * replaced. True when the record is written though the backup held none: kept, not restored.
 */
async function keepImportedSkillRecord(
  targetDataDir: string,
  decodedFiles: { name: string; bytes: Buffer }[],
  sealer: EncryptedStore | null,
): Promise<boolean> {
  let here: Buffer | null = null;
  try {
    here = await readRegularFileBounded(
      join(resolve(targetDataDir), IMPORTED_SKILL_RECORD_FILE),
      MAX_SINGLE_FILE_BYTES,
      "existing state file",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const brought = decodedFiles.find((file) => file.name === IMPORTED_SKILL_RECORD_FILE);
  const lostHere = !here && sealer !== null && (await recordWasKeptHere(targetDataDir, sealer));
  if (!here && !brought && !lostHere) return false;
  let bytes: Buffer | null;
  if (sealer) {
    bytes = restoredImportedSkillRecord({
      current: here ? { sealed: here.toString("utf8"), opener: sealer } : null,
      restored: brought ? { sealed: brought.bytes.toString("utf8"), opener: sealer } : null,
      sealer,
      lostHere,
    });
  } else if (here && brought) {
    throw new Error(
      `The record of imported skills here and the backup's cannot be put together without her key, so nothing was restored.`,
    );
  } else {
    bytes = here;
  }
  if (!bytes) return false;
  if (brought) {
    brought.bytes = bytes;
    return false;
  }
  decodedFiles.push({ name: IMPORTED_SKILL_RECORD_FILE, bytes });
  return true;
}

/**
 * Writes the record of imported skills that `keepImportedSkillRecord` made for a restore
 * (`planned`), holding `IMPORTED_SKILL_RECORD_LOCK` as each of her programs does to add to it,
 * together with the record here as it is now: skills another of her programs recorded since
 * the restore read it (an `astra import --target`, a second app) are kept, and one that
 * records skills from now on waits, then adds them to what was restored. Without a key to
 * open the two with (test rigs), `planned` is written as it is.
 */
async function writeImportedSkillRecordUnderLock(
  targetDir: string,
  planned: Buffer,
  sealer: EncryptedStore | null,
): Promise<void> {
  const dest = join(targetDir, IMPORTED_SKILL_RECORD_FILE);
  await withExclusiveLockFile(
    join(targetDir, IMPORTED_SKILL_RECORD_LOCK),
    async () => {
      let bytes = planned;
      if (sealer) {
        let now: Buffer | null = null;
        try {
          now = await readRegularFileBounded(dest, MAX_SINGLE_FILE_BYTES, "existing state file");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (now) {
          bytes =
            restoredImportedSkillRecord({
              current: { sealed: now.toString("utf8"), opener: sealer },
              restored: { sealed: planned.toString("utf8"), opener: sealer },
              sealer,
            }) ?? planned;
        }
      }
      await writeAtomicPrivate(dest, bytes);
    },
    {
      heldTooLong: () =>
        new Error(
          `Another of her programs has been holding "${IMPORTED_SKILL_RECORD_LOCK}" for a long time, so nothing was restored. Try again once it has finished.`,
        ),
    },
  );
}

/**
 * Whether this folder had kept a record of imported skills, as its own sealed settings say
 * (`importedSkillRecordKept`, set once one was written). Settings that are there but cannot be
 * read or opened with `opener` count as having kept one: what they would say cannot be shown.
 */
async function recordWasKeptHere(targetDataDir: string, opener: EncryptedStore): Promise<boolean> {
  let sealed: Buffer;
  try {
    sealed = await readRegularFileBounded(
      join(resolve(targetDataDir), CONFIG_SEALED_FILE),
      MAX_SINGLE_FILE_BYTES,
      "existing state file",
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  try {
    const settings: unknown = JSON.parse(
      opener.unseal(sealed.toString("utf8"), CONFIG_SEALED_FILE).toString("utf8"),
    );
    return (
      typeof settings !== "object" ||
      settings === null ||
      (settings as Record<string, unknown>)["importedSkillRecordKept"] === true
    );
  } catch {
    return true;
  }
}

async function prepareLockedRecoveryImport(
  targetDataDir: string,
  decodedFiles: { name: string; bytes: Buffer }[],
  storeKeyMode: "raw" | "backup-passphrase",
  options: ProfileBackupCryptoOptions,
): Promise<Buffer | null> {
  const lr = options.lockedRecoveryKeyring;
  if (!lr) return null;

  const resolvedTargetDir = resolve(targetDataDir);
  const existingCiphertextFiles = detectExistingCiphertextSync(resolvedTargetDir);
  const backendRes = resolveLocalSecretBackend(
    lr.secretBackend ?? {
      platform: process.platform,
      safeStorageAvailable: Boolean(lr.keyring),
      hasSecretService: Boolean(lr.keyring),
    },
  );
  if (backendRes.backend !== "os-keyring") {
    throw new KeyUnavailableError({
      reason: "keyring_unavailable",
      dataDir: resolvedTargetDir,
      existingCiphertextFiles,
    });
  }

  const probeStore = new EncryptedStore({
    dataDir: resolvedTargetDir,
    keyring: lr.keyring,
    secretBackend: lr.secretBackend,
  });
  const targetKeyringId = probeStore.getKeyringId();

  let existingKey: Buffer | null;
  try {
    existingKey = lr.keyring.getSecret(targetKeyringId);
  } catch (error) {
    throw new KeyUnavailableError({
      reason: "keyring_locked",
      dataDir: resolvedTargetDir,
      existingCiphertextFiles,
      cause: error,
    });
  }
  if (existingKey !== null && existingKey.length !== 32) {
    existingKey = null;
  }

  const hasEncryptedPayload = decodedFiles.some((f) => isPortableEncrypted(f.name));

  if (storeKeyMode === "raw") {
    if (hasEncryptedPayload) {
      const stageDir = await mkdtemp(join(tmpdir(), "astra-bkp-raw-check-"));
      try {
        await chmod(stageDir, 0o700);
        for (const file of decodedFiles) {
          if (isPortableEncrypted(file.name)) {
            await writeAtomicPrivate(join(stageDir, file.name), file.bytes);
          }
        }
        const archiveCiphertext = detectExistingCiphertextSync(stageDir);
        if (archiveCiphertext.length > 0) {
          if (!existingKey) {
            throw new KeyUnavailableError({
              reason: "key_missing_for_existing_ciphertext",
              dataDir: resolvedTargetDir,
              existingCiphertextFiles: archiveCiphertext,
              message:
                "Cannot restore a raw encrypted backup while storage is locked unless the OS keyring already holds its master key. Export a portable passphrase-encrypted .anprof backup or recover your existing key first.",
            });
          }
          const stageVerifier = new EncryptedStore({ dataDir: stageDir, key: existingKey });
          stageVerifier.verifyKeyAccess();
        }
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    let rawModeKey = existingKey;
    if (!rawModeKey) {
      const freshKey = randomBytes(32);
      rawModeKey = freshKey;
      try {
        lr.keyring.setSecret(targetKeyringId, freshKey);
        const roundTrip = lr.keyring.getSecret(targetKeyringId);
        if (!roundTrip || roundTrip.length !== 32 || !timingSafeEqual(roundTrip, freshKey)) {
          throw new Error("OS keyring failed round-trip verification.");
        }
      } catch (error) {
        throw new KeyUnavailableError({
          reason: "keyring_locked",
          dataDir: resolvedTargetDir,
          existingCiphertextFiles,
          cause: error,
        });
      }
    }
    return Buffer.from(rawModeKey);
  }

  const backupPassphrase = requireNonEmptyPassphrase(
    options.passphrase,
    "Encrypted profile backup requires a non-empty passphrase.",
  );
  const targetKey = existingKey ? Buffer.from(existingKey) : randomBytes(32);

  if (hasEncryptedPayload) {
    await resealBackupFiles(decodedFiles, backupPassphrase, targetKey);
  }

  try {
    lr.keyring.setSecret(targetKeyringId, targetKey);
    const roundTrip = lr.keyring.getSecret(targetKeyringId);
    if (!roundTrip || roundTrip.length !== 32 || !timingSafeEqual(roundTrip, targetKey)) {
      throw new Error("OS keyring failed round-trip verification.");
    }
  } catch (error) {
    throw new KeyUnavailableError({
      reason: "keyring_locked",
      dataDir: resolvedTargetDir,
      existingCiphertextFiles,
      cause: error,
    });
  }
  return targetKey;
}

/** SQLite's "database is locked": another connection holds what this one asked for. */
const SQLITE_BUSY = 5;

/** Her database and the side files SQLite keeps beside it while it is open. */
const HER_DB_FILES = ["her.db", ...SQLITE_SIDECARS] as const;

/** The bytes of her database and its side files in `dir`; null for one that is not there. */
async function herDbFilesNow(dir: string): Promise<Map<string, Buffer | null>> {
  const files = new Map<string, Buffer | null>();
  for (const name of HER_DB_FILES) {
    try {
      files.set(
        name,
        await readRegularFileBounded(join(dir, name), MAX_SINGLE_FILE_BYTES, "existing state file"),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      files.set(name, null);
    }
  }
  return files;
}

/** Puts her database and its side files in `dir` back as `was` has them, where they differ. */
async function putHerDbFilesBack(
  dir: string,
  was: ReadonlyMap<string, Buffer | null>,
): Promise<void> {
  const now = await herDbFilesNow(dir);
  for (const [name, bytes] of was) {
    const current = now.get(name) ?? null;
    if (bytes === null) {
      if (current !== null) await rm(join(dir, name), { force: true });
    } else if (current === null || !current.equals(bytes)) {
      await writeAtomicPrivate(join(dir, name), bytes);
    }
  }
}

/**
 * Refuses a restore while her records (her.db in `targetDataDir`) are open in any program,
 * before anything is changed. The app stops its own daemon first, but her background service
 * or an `astra` command may still hold them. On Windows a database another program has open
 * cannot be replaced or removed, so the restore would fail partway through; elsewhere it would
 * be replaced under that program, which would go on reading and writing the profile that was
 * here.
 *
 * Her programs open her.db in WAL mode, and SQLite keeps its side files (`-wal`, `-shm`)
 * beside it for as long as any of them has it open: with neither there, nothing has it open
 * and it is not opened to look. Otherwise it is held without waiting (an exclusive hold, as
 * `herRecordsOpenElsewhere` asks for), which any other program's connection refuses at once,
 * changing nothing. When nothing else has it open (the side files were left by a stop that was
 * cut short), SQLite folds them into her.db as the look closes it: so the three are read while
 * it is held, when no program can change them, and put back exactly so once it is closed, for
 * the restore to keep copies of them as they were. Whatever else goes wrong in the look, the
 * three are put back as they were before it and the restore is refused. (Another program could
 * still open her.db after the look; on Windows the restore then fails at that file and puts
 * back what it had replaced.)
 */
async function refuseWhileHerRecordsAreOpen(targetDataDir: string): Promise<void> {
  const dir = resolve(targetDataDir);
  const sideFiles = await Promise.all(
    SQLITE_SIDECARS.map((name) => lstat(join(dir, name)).catch(() => null)),
  );
  if (sideFiles.every((info) => info === null)) return;
  const herDb = join(dir, "her.db");
  if (!(await lstat(herDb).catch(() => null))?.isFile()) return;
  const beforeTheLook = await herDbFilesNow(dir);
  let whileHeld: Map<string, Buffer | null> | null = null;
  let failure: unknown = null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(herDb, { timeout: 0 });
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    db.prepare("SELECT count(*) AS n FROM sqlite_master").get();
    whileHeld = await herDbFilesNow(dir);
  } catch (error) {
    failure = error;
  } finally {
    db?.close();
  }
  if (failure !== null) {
    const code = (failure as { errcode?: unknown }).errcode;
    if (typeof code === "number" && (code & 0xff) === SQLITE_BUSY) {
      throw new Error(
        "Her records (her.db) are open in another of her programs (her background service, or an astra command). Close it, then restore again. Nothing was changed.",
      );
    }
    await putHerDbFilesBack(dir, beforeTheLook);
    throw failure;
  }
  if (whileHeld) await putHerDbFilesBack(dir, whileHeld);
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
 *
 * With a store to seal with (`targetEncryptedStore`, or the key a locked recovery puts in the
 * keyring) every one of those copies is a sealed envelope, `her.db` and its side files
 * included, and the folder's name is random; `readPreRestoreBackupFile` opens one. Without
 * a store (test rigs) the copies are the files as they were.
 *
 * Afterwards the profile is the backup's: state of the profile that was here and that the
 * backup does not hold is kept in the same snapshot folder, as a copy sealed like the others
 * (see `staleStateFiles`, `PRE_RESTORE_UNDER_DATA_KEY_SUFFIX`).
 *
 * Refused, with nothing changed, while her.db is open in any program (her own daemon, which
 * the caller stops first, included): see `refuseWhileHerRecordsAreOpen`.
 */
export async function importProfileBackup(
  archivePath: string,
  targetDataDir: string,
  options: ProfileBackupCryptoOptions = {},
): Promise<ProfileRestoreResult> {
  const rawGzip = await readArchiveBounded(archivePath);
  const parsedArchive = parseAndVerifyArchive(rawGzip, options);
  const { summary, storeKeyMode } = parsedArchive;
  const notRestored = plainFilesBesideTheirSealedForm(parsedArchive.decodedFiles);
  const decodedFiles = parsedArchive.decodedFiles.filter((file) => !notRestored.includes(file));

  await recoverInterruptedProfileRestore(targetDataDir, {
    encryptedStore: options.targetEncryptedStore ?? null,
  });
  await preflightRestoreTargetDir(
    targetDataDir,
    decodedFiles,
    Boolean(options.lockedRecoveryKeyring),
  );
  await refuseWhileHerRecordsAreOpen(targetDataDir);

  let lockedRecoveryKey: Buffer | null = null;
  if (options.lockedRecoveryKeyring) {
    lockedRecoveryKey = await prepareLockedRecoveryImport(
      targetDataDir,
      decodedFiles,
      storeKeyMode,
      options,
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
    const stale = await staleStateFiles(
      realTargetDir,
      new Set(decodedFiles.map((file) => file.name)),
    );
    const notes = await selfCheckedRestoreNotes(
      realTargetDir,
      decodedFiles,
      options.targetEncryptedStore,
    );
    for (const file of notRestored) {
      notes.push(
        `The backup holds "${file.name}" beside the sealed "${LEGACY_PLAIN_STATE_FILES[file.name] ?? ""}"; only the sealed one was restored.`,
      );
    }
    if (sealWith) await assertKeptAsSealed(realTargetDir, stale, sealWith);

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

    // Commit point: delete the recovery journal; clean up an empty snapshot folder if nothing was saved.
    await rm(journalPath, { force: true });
    journalPath = null;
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
    // In a locked recovery, the key the copies made here are sealed with does not stay: it is
    // removed below, or the one set aside comes back over it. Once everything they are copies
    // of is back, they are no one's only copy and go with it (so the set-aside folder can come
    // back). Otherwise they stay with their key, and the old key stays set aside with the
    // copies it opens.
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
        // It stays set aside (and the error says where) when it goes with the key of copies
        // that are still needed, or when it is a folder or the model and something is in its
        // place now: nothing set aside is moved back over anything.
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
      // The key for the sealed copies was made for the new data key of a recovery that is now
      // undone: beside the old sealed files it would be one more file that does not open.
      await rm(join(realTargetDir, SNAPSHOT_KEY_FILE), { force: true }).catch(() => undefined);
    }
    if (realTargetDir && !olderSnapshotsNoteWasThere && !ownCopiesStay) {
      // So was the note made just before that key (`noteOlderSnapshots`), and for the same
      // reason. (One that was there came back from the set-aside folder over it.)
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
      throw new ProfileRestoreRollbackError(error, [...notPutBack].sort(), copiesIn);
    }
    throw error;
  }
}

const TRANSIENT_ROLLBACK_ERRNO_CODES = new Set([
  "EBUSY",
  "EAGAIN",
  "EACCES",
  "EPERM",
  "EMFILE",
  "ENFILE",
  "ETXTBSY",
]);

function isTransientRollbackError(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; depth < 4 && cur !== null && cur !== undefined; depth += 1) {
    if (typeof cur === "object") {
      const code = (cur as { code?: unknown }).code;
      if (typeof code === "string" && TRANSIENT_ROLLBACK_ERRNO_CODES.has(code)) return true;
      cur = (cur as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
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
      }

      for (const name of journal.hadFiles) {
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
      }

      for (const name of journal.restoreNames) {
        if (hadSet.has(name)) continue;
        const dest = resolve(realTargetDir, name);
        if (!isInside(dest, realTargetDir)) {
          throw new Error(`Unsafe restore rollback path "${name}".`);
        }
        await assertNotSymlinkIfExists(dest, "restore rollback removal");
        stagedRemovals.push({ name, dest });
      }

      // Phase 2: commit atomically only after every preflight check and read succeeded.
      phase2Started = true;
      for (const item of stagedWrites) {
        await writeAtomicPrivate(item.dest, item.bytes);
        restoredFiles.push(item.name);
      }

      for (const item of stagedRemovals) {
        const st = await lstat(item.dest).catch(() => null);
        if (st) {
          await rm(item.dest, { force: true });
          removedFiles.push(item.name);
        }
      }

      await rm(journalPath, { force: true });
      recoveredAny = true;
    }
  } catch (error) {
    // Retain the journal on transient I/O errors (or mid-commit failure while snapshot copies
    // remain intact) so the next startup retries cleanly. Only permanent Phase 1 defects move
    // the journal aside to avoid replay loops.
    if (!isTransientRollbackError(error) && !phase2Started) {
      await rename(journalPath, join(backupsRoot, `restore-failed-${Date.now()}.json`)).catch(
        () => undefined,
      );
    }
    throw error;
  }

  return { recovered: recoveredAny, restoredFiles, removedFiles };
}
