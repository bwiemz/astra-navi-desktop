import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  exportProfileBackup,
  importProfileBackup,
  inspectProfileBackup,
  PROFILE_BACKUP_ENC_MAGIC,
} from "../src/core/profileBackup.ts";

/**
 * A `.anprof` is AES-256-GCM over a manifest whose entries each carry a SHA-256 of their bytes
 * (CLM-07). Flipping ciphertext is caught by GCM before the manifest is read, so the per-entry
 * hash check is only reached by a backup that decrypts cleanly: here the manifest is decrypted,
 * one entry's bytes are changed (same length, hash left as exported), and it is encrypted again
 * with the same passphrase in the same format, independently of the module's own code.
 */

const SCRYPT = { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;
const PASSPHRASE = "entry-hash-profile-pass";

interface Envelope {
  magic: string;
  version: number;
  alg: string;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}
interface Manifest {
  files: { name: string; sha256: string; bytes: number; dataBase64: string }[];
}

function openArchive(raw: Buffer): Manifest {
  const env = JSON.parse(gunzipSync(raw).toString("utf8")) as Envelope;
  const key = scryptSync(PASSPHRASE, Buffer.from(env.salt, "base64"), 32, SCRYPT);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "base64"));
  decipher.setAAD(Buffer.from(PROFILE_BACKUP_ENC_MAGIC, "utf8"));
  decipher.setAuthTag(Buffer.from(env.tag, "base64"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(env.ciphertext, "base64")),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString("utf8")) as Manifest;
}

function sealArchive(manifest: Manifest): Buffer {
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = scryptSync(PASSPHRASE, salt, 32, SCRYPT);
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

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe(".anprof per-entry SHA-256 (CLM-07)", () => {
  it("refuses a correctly encrypted backup whose entry bytes no longer match their SHA-256, and leaves the target untouched", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-anprof-hash-"));
    dirs.push(root);
    const src = join(root, "src");
    const dst = join(root, "dst");
    await mkdir(src);
    await mkdir(dst);
    await writeFile(join(src, "config.json"), '{"brain":"standard"}\n');
    await writeFile(join(src, "memory.json"), '{"notes":["keep me"]}\n');
    await writeFile(join(dst, "config.json"), '{"brain":"small"}\n');

    const archive = join(root, "good.anprof");
    await exportProfileBackup(src, archive, { passphrase: PASSPHRASE });
    const manifest = openArchive(await readFile(archive));
    const entry = manifest.files.find((f) => f.name === "config.json");
    if (!entry) throw new Error("config.json missing from the backup");

    // Control: the same manifest, sealed again by this test, restores cleanly, so a refusal
    // below comes from the hash and not from the re-encryption.
    const resealed = join(root, "resealed.anprof");
    await writeFile(resealed, sealArchive(manifest));
    const inspected = await inspectProfileBackup(resealed, { passphrase: PASSPHRASE });
    expect(inspected.files.map((f) => f.name)).toEqual(["config.json", "memory.json"]);

    // Same length, different bytes, the exported hash and byte count kept.
    const original = Buffer.from(entry.dataBase64, "base64");
    const altered = Buffer.from(original.toString("utf8").replace("standard", "STANDARD"));
    expect(altered.length).toBe(original.length);
    expect(altered.equals(original)).toBe(false);
    const tampered = join(root, "tampered.anprof");
    await writeFile(
      tampered,
      sealArchive({
        ...manifest,
        files: manifest.files.map((f) =>
          f === entry ? { ...f, dataBase64: altered.toString("base64") } : f,
        ),
      }),
    );

    const refusal = /Integrity check failed for "config\.json" in profile archive/;
    await expect(inspectProfileBackup(tampered, { passphrase: PASSPHRASE })).rejects.toThrow(
      refusal,
    );
    await expect(importProfileBackup(tampered, dst, { passphrase: PASSPHRASE })).rejects.toThrow(
      refusal,
    );
    expect(await readFile(join(dst, "config.json"), "utf8")).toBe('{"brain":"small"}\n');
    expect(existsSync(join(dst, "memory.json"))).toBe(false);
    expect(existsSync(join(dst, "pre-restore-backups"))).toBe(false);

    // And the control restores.
    const restored = await importProfileBackup(resealed, dst, { passphrase: PASSPHRASE });
    expect(restored.restoredFiles).toEqual(["config.json", "memory.json"]);
    expect(await readFile(join(dst, "config.json"), "utf8")).toBe('{"brain":"standard"}\n');
  });
});
