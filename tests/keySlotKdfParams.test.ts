import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EncryptedStore,
  getScryptInvocationCount,
  KEY_SLOTS_FILE,
  RECOVERY_ENVELOPE_FILE,
} from "../src/core/encryptedStore.ts";
import { recoverEncryptedStoreAccess } from "../src/core/keyRecovery.ts";
import { memoryKeyring, PROBE } from "./helpers/zpDataDir.ts";

/**
 * The scrypt settings a passphrase is stretched with are written down beside each key they
 * wrap (the passphrase slot, the recovery passphrase envelope) and read back to unwrap it, so
 * they can be raised for new keys without locking out the old ones. A slot written before they
 * were recorded is read with the settings it was made with. Settings no version would write
 * (memory or time past bounds) are refused before scrypt runs.
 */

const PASSPHRASE = "kdf-params-passphrase";
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-kdf-params-"));
  dirs.push(dir);
  return dir;
}

type Json = Record<string, unknown>;

async function readSlots(dataDir: string): Promise<Json> {
  return JSON.parse(await readFile(join(dataDir, KEY_SLOTS_FILE), "utf8")) as Json;
}

/** A passphrase data folder with something sealed in it; its data key. */
async function passphraseFolder(): Promise<{ dataDir: string; dataKey: Buffer }> {
  const dataDir = await tempDir();
  const store = new EncryptedStore({ dataDir, passphrase: PASSPHRASE });
  store.verifyKeyAccess();
  await store.writeEncrypted("notes.enc", "sealed under the data key");
  const material = store.getStagingKeyMaterial();
  if (material.mode !== "raw-key") throw new Error("expected a data key");
  return { dataDir, dataKey: material.key };
}

/** The data key wrapped by `passphrase` with scrypt `params`, as a passphrase slot. */
function passphraseSlotWith(
  dataKey: Buffer,
  storeId: string,
  passphrase: string,
  params: { N: number; r: number; p: number },
): Json {
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const wrapping = scryptSync(passphrase, salt, 32, { ...params, maxmem: 512 * 1024 * 1024 });
  const cipher = createCipheriv("aes-256-gcm", wrapping, iv);
  cipher.setAAD(Buffer.from(`astranavi-key-slot:v1:passphrase:${storeId}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(dataKey), cipher.final()]);
  return {
    kdf: "scrypt",
    kdfParams: { ...params, keyLength: 32 },
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    createdAt: "-",
  };
}

describe("KDF settings travel with each wrapped key", () => {
  it("new slots and recovery envelopes record their settings", async () => {
    const { dataDir } = await passphraseFolder();
    const slots = await readSlots(dataDir);
    expect((slots["passphrase"] as Json)["kdfParams"]).toEqual({
      N: 65536,
      r: 8,
      p: 1,
      keyLength: 32,
    });
    expect((slots["recovery"] as Json)["kdfParams"]).toEqual({ hash: "sha256", keyLength: 32 });

    const keyringDir = await tempDir();
    const keyring = memoryKeyring();
    const store = new EncryptedStore({ dataDir: keyringDir, keyring, secretBackend: PROBE });
    store.verifyKeyAccess();
    await store.createRecoveryEnvelope("kdf-params-recovery-passphrase");
    const envelope = JSON.parse(
      await readFile(join(keyringDir, RECOVERY_ENVELOPE_FILE), "utf8"),
    ) as Json;
    expect(envelope["kdfParams"]).toEqual({ N: 65536, r: 8, p: 1, keyLength: 32 });
  });

  it("a slot made with other settings opens with the settings written beside it", async () => {
    const { dataDir, dataKey } = await passphraseFolder();
    const slots = await readSlots(dataDir);
    const params = { N: 2 ** 15, r: 8, p: 2 };
    slots["passphrase"] = passphraseSlotWith(
      dataKey,
      slots["storeId"] as string,
      PASSPHRASE,
      params,
    );
    await writeFile(join(dataDir, KEY_SLOTS_FILE), JSON.stringify(slots, null, 2), {
      mode: 0o600,
    });

    const reopened = new EncryptedStore({ dataDir, passphrase: PASSPHRASE });
    reopened.verifyKeyAccess();
    expect((await reopened.readEncrypted("notes.enc")).toString("utf8")).toBe(
      "sealed under the data key",
    );
    // A rewrite of the slots (here: a new recovery key) keeps the settings the slot was made with.
    reopened.createNewRecoveryKey();
    expect(((await readSlots(dataDir))["passphrase"] as Json)["kdfParams"]).toEqual({
      ...params,
      keyLength: 32,
    });
  });

  it("a slot from before the settings were recorded opens as it always did", async () => {
    const { dataDir } = await passphraseFolder();
    const slots = await readSlots(dataDir);
    delete (slots["passphrase"] as Json)["kdfParams"];
    delete (slots["recovery"] as Json)["kdfParams"];
    await writeFile(join(dataDir, KEY_SLOTS_FILE), JSON.stringify(slots, null, 2), {
      mode: 0o600,
    });
    const reopened = new EncryptedStore({ dataDir, passphrase: PASSPHRASE });
    reopened.verifyKeyAccess();
    expect((await reopened.readEncrypted("notes.enc")).toString("utf8")).toBe(
      "sealed under the data key",
    );
  });

  it("settings past the bounds are refused before scrypt runs, and nothing is changed", async () => {
    const { dataDir } = await passphraseFolder();
    for (const hostile of [
      { N: 2 ** 30, r: 8, p: 1, keyLength: 32 },
      { N: 3000, r: 8, p: 1, keyLength: 32 },
      { N: 2 ** 16, r: 8, p: 1, keyLength: 16 },
      { N: 2 ** 16, r: 1000, p: 1, keyLength: 32 },
    ]) {
      const slots = await readSlots(dataDir);
      (slots["passphrase"] as Json)["kdfParams"] = hostile;
      const text = JSON.stringify(slots, null, 2);
      await writeFile(join(dataDir, KEY_SLOTS_FILE), text, { mode: 0o600 });
      const before = getScryptInvocationCount();
      expect(() =>
        new EncryptedStore({ dataDir, passphrase: PASSPHRASE }).verifyKeyAccess(),
      ).toThrow(/scrypt settings this version does not run/);
      expect(getScryptInvocationCount()).toBe(before);
      expect(await readFile(join(dataDir, KEY_SLOTS_FILE), "utf8")).toBe(text);
    }
  });

  it("a recovery envelope made with other settings opens with them", async () => {
    const dataDir = await tempDir();
    const keyring = memoryKeyring();
    const store = new EncryptedStore({ dataDir, keyring, secretBackend: PROBE });
    store.verifyKeyAccess();
    await store.writeEncrypted("notes.enc", "kept in the keyring");
    await store.createRecoveryEnvelope("kdf-params-recovery-passphrase");
    const material = store.getStagingKeyMaterial();
    if (material.mode !== "raw-key") throw new Error("expected a data key");

    // The envelope as a later version, with stronger settings, would write it.
    const params = { N: 2 ** 17, r: 8, p: 1 };
    const salt = randomBytes(32);
    const iv = randomBytes(12);
    const wrapping = scryptSync("kdf-params-recovery-passphrase", salt, 32, {
      ...params,
      maxmem: 512 * 1024 * 1024,
    });
    const cipher = createCipheriv("aes-256-gcm", wrapping, iv);
    cipher.setAAD(Buffer.from("astranavi-recovery-envelope:v1", "utf8"));
    const ciphertext = Buffer.concat([cipher.update(material.key), cipher.final()]);
    await writeFile(
      join(dataDir, RECOVERY_ENVELOPE_FILE),
      JSON.stringify({
        magic: "ASTRANAVI_RECOVERY_ENVELOPE_V1",
        version: 1,
        alg: "aes-256-gcm",
        kdf: "scrypt",
        kdfParams: { ...params, keyLength: 32 },
        salt: salt.toString("base64"),
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        ciphertext: ciphertext.toString("base64"),
      }),
      { mode: 0o600 },
    );

    // On another machine: the keyring there has never seen this key.
    const recovered = await recoverEncryptedStoreAccess({
      dataDir,
      recoveryPassphrase: "kdf-params-recovery-passphrase",
      keyring: memoryKeyring(),
      secretBackend: PROBE,
    });
    expect(recovered.method).toBe("recovery-envelope");
    expect((await recovered.store.readEncrypted("notes.enc")).toString("utf8")).toBe(
      "kept in the keyring",
    );
    // A wrong passphrase still does not open it.
    await expect(
      recoverEncryptedStoreAccess({
        dataDir,
        recoveryPassphrase: "not-the-recovery-passphrase",
        keyring: memoryKeyring(),
        secretBackend: PROBE,
      }),
    ).rejects.toThrow(/unable to authenticate/i);
  });
});
