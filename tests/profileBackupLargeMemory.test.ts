import { randomBytes } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationArchive } from "../src/core/archive.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  inspectProfileBackup,
  MAX_ARCHIVE_COMPRESSED_BYTES,
  MAX_ARCHIVE_ENVELOPE_JSON_BYTES,
  MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  MAX_SINGLE_FILE_BYTES,
} from "../src/core/profileBackup.ts";
import { HerStore } from "../src/core/store.ts";

/**
 * Her database grows with her notes, the talks and the numbers kept with each for the recall. At
 * 64 MB every backup was refused, from then on for good, and nothing had said so before.
 */

const PASSPHRASE = "a long enough passphrase";
const MIB = 1024 * 1024;

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function folder(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), name));
  tempDirs.push(dir);
  return dir;
}

/** Each turn with a million bytes of numbers, so that few turns make a large file. */
const embedder = {
  id: "large-stand-in",
  embed: (texts: readonly string[]) =>
    Promise.resolve(texts.map(() => new Float32Array(new Uint8Array(randomBytes(MIB)).buffer))),
};

describe("a backup of a large memory", () => {
  it("is made and restored with a database over 64 MB, and the app goes on meanwhile", async () => {
    const dataDir = await folder("astra-large-memory-");
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const store = new HerStore(join(dataDir, "her.db"), { encryptedStore: enc });
    const archive = new ConversationArchive(join(dataDir, "archive.jsonl"), embedder, 4000, store);
    await archive.load();
    for (let i = 0; i < 70; i += 1) {
      await archive.add({
        at: new Date(1_700_000_000_000 + i * 60_000).toISOString(),
        said: `Question ${i} about the harbour`,
        reply: `Answer ${i}`,
        outside: false,
      });
    }
    await archive.flush();
    store.close();
    expect(statSync(join(dataDir, "her.db")).size).toBeGreaterThan(64 * MIB);

    const file = join(await folder("astra-large-backup-"), "her.anprof");
    await exportProfileBackup(dataDir, file, { passphrase: PASSPHRASE, encryptedStore: enc });

    const newDir = await folder("astra-large-restored-");
    const newEnc = new EncryptedStore({ dataDir: newDir, key: randomBytes(32) });
    await importProfileBackup(file, newDir, {
      passphrase: PASSPHRASE,
      targetEncryptedStore: newEnc,
    });
    const restored = new HerStore(join(newDir, "her.db"), { encryptedStore: newEnc });
    const again = new ConversationArchive(join(newDir, "archive.jsonl"), embedder, 4000, restored);
    await again.load();
    expect(again.count).toBe(70);
    restored.close();
  }, 180_000);

  it("is read the same however the JSON around the sealed part is written", async () => {
    const dataDir = await folder("astra-small-memory-");
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    await enc.writeEncrypted("memory.enc", JSON.stringify({ memories: [] }));
    const dir = await folder("astra-small-backup-");
    const file = join(dir, "her.anprof");
    const made = await exportProfileBackup(dataDir, file, {
      passphrase: PASSPHRASE,
      encryptedStore: enc,
    });
    const text = gunzipSync(readFileSync(file)).toString("utf8");
    const { salt, iv, tag, ciphertext, ...rest } = JSON.parse(text) as Record<string, string>;
    // As every version until now wrote it, and as another program might write it again.
    const others = [
      JSON.stringify({ ...rest, salt, iv, tag, ciphertext }),
      JSON.stringify({ ciphertext, tag, iv, salt, ...rest }, null, 2),
    ];
    for (const [index, other] of others.entries()) {
      const copy = join(dir, `other-${index}.anprof`);
      writeFileSync(copy, gzipSync(other));
      expect(await inspectProfileBackup(copy, { passphrase: PASSPHRASE })).toEqual({
        ...made,
        ...("skipped" in made ? { skipped: undefined } : {}),
      });
    }
    // One letter of the sealed part changed: nothing of it is read.
    const letter = ciphertext?.startsWith("A") ? "B" : "A";
    const changed = JSON.stringify({ ...rest, salt, iv, tag, ciphertext: letter + (ciphertext ?? "").slice(1) });
    const bad = join(dir, "changed.anprof");
    writeFileSync(bad, gzipSync(changed));
    await expect(inspectProfileBackup(bad, { passphrase: PASSPHRASE })).rejects.toThrow();
  }, 60_000);

  it("fits, at the largest allowed, into the text and the file it is written as", () => {
    // Base64 in the list of files, and that list once more as base64 when it is sealed.
    const text = Math.ceil((MAX_ARCHIVE_UNCOMPRESSED_BYTES * 16) / 9);
    expect(text).toBeLessThan(MAX_ARCHIVE_ENVELOPE_JSON_BYTES);
    // Electron ends the app when a longer string is made into JSON (tried with Electron 45).
    expect(MAX_ARCHIVE_ENVELOPE_JSON_BYTES).toBeLessThanOrEqual(256 * MIB);
    // Sealed bytes do not shrink, only the base64 around them.
    expect((MAX_ARCHIVE_UNCOMPRESSED_BYTES * 4) / 3).toBeLessThan(MAX_ARCHIVE_COMPRESSED_BYTES);
    expect(MAX_SINGLE_FILE_BYTES).toBeLessThanOrEqual(MAX_ARCHIVE_UNCOMPRESSED_BYTES);
  });
});
