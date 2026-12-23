/**
 * Pure type definitions for encrypted profile backup and restore.
 * Zero runtime imports or exports.
 */
import type { ProfileBackupSummary, ProfileRestoreResult } from "../../shared/settings.ts";
import type { EncryptedStore, KeyringSecretBackend } from "../encryptedStore.ts";
import type { LocalSecretBackendProbe } from "../secrets.ts";

export type { ProfileBackupSummary, ProfileRestoreResult };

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

export interface RestoreJournal {
  version: 1;
  startedAt?: string;
  snapshotDirName: string;
  sealedCopies: boolean;
  hadFiles: string[];
  staleSealedFiles: string[];
  staleUnopenedFiles: string[];
  restoreNames: string[];
  staleUnderDataKey: string[];
}

export interface ProfileRestoreMixedStateWarning {
  readonly detectedAt: string;
  readonly reason: string;
  readonly failedFiles: string[];
  readonly journalFile: string | null;
  readonly recoveryCopiesDir: string | null;
}

export interface BackupFileEntry {
  name: string;
  sha256: string;
  bytes: number;
  dataBase64: string;
}

export interface DecodedBackupFile {
  name: string;
  bytes: Buffer;
}

export interface EncryptedProfilePayload {
  magic: "ASTRANAVI_PROFILE_ENC_V1";
  version: 1;
  alg: "aes-256-gcm";
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface ParsedProfileArchive {
  summary: ProfileBackupSummary;
  decodedFiles: DecodedBackupFile[];
  storeKeyMode: "raw" | "backup-passphrase";
}
