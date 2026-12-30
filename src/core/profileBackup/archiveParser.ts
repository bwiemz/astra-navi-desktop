import { basename } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { z } from "zod";
import {
  BackupFileSchema,
  decryptBackupJson,
  digestMatches,
  EncryptedProfileSchema,
  MAX_ARCHIVE_COMPRESSED_BYTES,
  MAX_ARCHIVE_ENVELOPE_JSON_BYTES,
  MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  MAX_SINGLE_FILE_BYTES,
  PROFILE_BACKUP_MAGIC,
  readEnvelope,
} from "./cryptoAndFiles.ts";
import type {
  DecodedBackupFile,
  ParsedProfileArchive,
  ProfileBackupCryptoOptions,
  ProfileBackupSummary,
} from "./types.ts";

export async function parseAndVerifyArchiveImpl(
  rawGzip: Buffer,
  options: ProfileBackupCryptoOptions,
  policy: {
    isAllowedStateFile: (name: string) => boolean;
    maxArchiveEntries: number;
  },
): Promise<ParsedProfileArchive> {
  if (rawGzip.byteLength > MAX_ARCHIVE_COMPRESSED_BYTES) {
    throw new Error(
      `Invalid profile archive: compressed size exceeds ${MAX_ARCHIVE_COMPRESSED_BYTES} bytes.`,
    );
  }
  let plain: Buffer;
  try {
    plain = await promisify(gunzip)(rawGzip, { maxOutputLength: MAX_ARCHIVE_ENVELOPE_JSON_BYTES });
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
  let sealed: Buffer | null;
  try {
    ({ json: rawJson, sealed } = readEnvelope(plain));
  } catch {
    throw new Error("Invalid profile archive: corrupted JSON manifest.");
  }

  const ProfileBackupSchema = z.object({
    magic: z.literal(PROFILE_BACKUP_MAGIC),
    version: z.literal(1),
    exportedAt: z.string().min(1).max(64),
    storeKeyMode: z.enum(["raw", "backup-passphrase"]).optional(),
    // Every name must be one of the state files, and each only once: never more entries than that.
    files: z.array(BackupFileSchema).max(policy.maxArchiveEntries),
  });

  const encCheck = EncryptedProfileSchema.safeParse(rawJson);
  if (encCheck.success) {
    rawJson = decryptBackupJson(encCheck.data, options.passphrase, sealed);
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

  const decodedFiles: DecodedBackupFile[] = [];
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
      !policy.isAllowedStateFile(entry.name)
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
