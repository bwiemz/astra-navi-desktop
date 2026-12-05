import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { PROFILE_BACKUP_ENC_MAGIC } from "../../src/core/profileBackup.ts";

/**
 * Opens a passphrase `.anprof`, lets a test change the files in it, and seals it again in the
 * same format, independently of the module's own code: for backups an older version made (one
 * without a file this version always writes, or with a file in an older form).
 */

const SCRYPT = { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;

interface Envelope {
  magic: string;
  version: number;
  alg: string;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface ArchiveEntry {
  name: string;
  sha256: string;
  bytes: number;
  dataBase64: string;
}

export interface ArchiveManifest {
  files: ArchiveEntry[];
  [key: string]: unknown;
}

function openArchive(raw: Buffer, passphrase: string): ArchiveManifest {
  const env = JSON.parse(gunzipSync(raw).toString("utf8")) as Envelope;
  const key = scryptSync(passphrase, Buffer.from(env.salt, "base64"), 32, SCRYPT);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "base64"));
  decipher.setAAD(Buffer.from(PROFILE_BACKUP_ENC_MAGIC, "utf8"));
  decipher.setAuthTag(Buffer.from(env.tag, "base64"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(env.ciphertext, "base64")),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString("utf8")) as ArchiveManifest;
}

function sealArchive(manifest: ArchiveManifest, passphrase: string): Buffer {
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, SCRYPT);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(PROFILE_BACKUP_ENC_MAGIC, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(manifest), "utf8"),
    cipher.final(),
  ]);
  const env: Envelope = {
    magic: PROFILE_BACKUP_ENC_MAGIC,
    version: 1,
    alg: "aes-256-gcm",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
  return gzipSync(Buffer.from(JSON.stringify(env), "utf8"));
}

/** An entry holding `bytes`, with its size and digest as an export writes them. */
export function archiveEntry(name: string, bytes: Buffer): ArchiveEntry {
  return {
    name,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    dataBase64: bytes.toString("base64"),
  };
}

/**
 * Rewrites the archive at `path`: `edit` gets its files (name to bytes) and returns them as
 * they are to be; a name left out is left out of the archive.
 */
export async function rewriteArchive(
  path: string,
  passphrase: string,
  edit: (files: Map<string, Buffer>) => Map<string, Buffer> | Promise<Map<string, Buffer>>,
): Promise<void> {
  const manifest = openArchive(await readFile(path), passphrase);
  const files = new Map(
    manifest.files.map((entry) => [entry.name, Buffer.from(entry.dataBase64, "base64")]),
  );
  const edited = await edit(files);
  manifest.files = [...edited].map(([name, bytes]) => archiveEntry(name, bytes));
  await writeFile(path, sealArchive(manifest, passphrase));
}
