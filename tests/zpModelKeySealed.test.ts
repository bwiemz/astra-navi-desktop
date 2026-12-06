import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EncryptedStore,
  KeyUnavailableError,
  type KeyringSecretBackend,
} from "../src/core/encryptedStore.ts";
import { recoverEncryptedStoreAccess } from "../src/core/keyRecovery.ts";
import { openModelBundle, packModel } from "../src/core/modelBundle.ts";
import { modelKeyMaterial, sealedModelKeyMaterial } from "../src/core/modelKey.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { leftBehindFor } from "../src/core/sealedSince.ts";
import { expectModeSync } from "./helpers/posixModes.ts";

/**
 * "Nothing readable under the data folder", for the secret the imported character model is
 * locked with (`model.key` in older versions): it is kept as a sealed envelope beside her
 * other sealed files, an older version's readable file is sealed once and removed, the model
 * packed with it still opens afterwards and across a key rotation, a key recovery and a
 * profile restore, and nothing is written or read when her data cannot be unlocked.
 */

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
/** Not a model: only a file with a model's extension, to pack and open again. */
const FAKE_MODEL = "CanaryModelKeyFakePmxOtter";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function memoryKeyring(): KeyringSecretBackend & { map: Map<string, Buffer> } {
  const map = new Map<string, Buffer>();
  return {
    map,
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

interface Rig {
  root: string;
  dataDir: string;
  keyFile: string;
  bundleFile: string;
  modelFile: string;
  keyring: ReturnType<typeof memoryKeyring>;
}

async function makeRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-zp-modelkey-"));
  dirs.push(root);
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await mkdir(join(root, "source"));
  const modelFile = join(root, "source", "Chara.pmx");
  await writeFile(modelFile, FAKE_MODEL);
  return {
    root,
    dataDir,
    keyFile: join(dataDir, "model.key"),
    bundleFile: join(dataDir, "model.astranavi"),
    modelFile,
    keyring: memoryKeyring(),
  };
}

function storeOf(rig: Rig): EncryptedStore {
  return new EncryptedStore({ dataDir: rig.dataDir, keyring: rig.keyring, secretBackend: PROBE });
}

/** The 32 random bytes at the front of the key material: this install's secret. */
function secretOf(material: Buffer): Buffer {
  return material.subarray(0, 32);
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full));
    else out.push(full);
  }
  return out.sort();
}

/** Every file under the data folder that holds `secret` raw, as hex or as base64. */
function filesHolding(dataDir: string, secret: Buffer): string[] {
  const needles = [
    secret,
    Buffer.from(secret.toString("hex")),
    Buffer.from(secret.toString("base64")),
    Buffer.from(secret.toString("base64url")),
  ];
  return filesUnder(dataDir).filter((file) => {
    const bytes = readFileSync(file);
    return needles.some((needle) => bytes.includes(needle));
  });
}

/** Why `file` is not one of `EncryptedStore`'s sealed envelopes, or null when it is one. */
function notAnEnvelope(file: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return "not JSON";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return "not an object";
  const env = parsed as Record<string, unknown>;
  if (env["version"] !== 1) return "version is not 1";
  if (env["alg"] !== "aes-256-gcm") return "alg is not aes-256-gcm";
  if (env["kdf"] !== "hkdf" && env["kdf"] !== "scrypt") return "unknown kdf";
  const b64 = (name: string): Buffer | null =>
    typeof env[name] === "string" ? Buffer.from(env[name], "base64") : null;
  if (b64("salt")?.length !== 32) return "salt is not 32 bytes";
  if (b64("iv")?.length !== 12) return "iv is not 12 bytes";
  if (b64("tag")?.length !== 16) return "tag is not 16 bytes";
  if (typeof env["ciphertext"] !== "string") return "no ciphertext";
  const known = new Set(["version", "alg", "kdf", "salt", "iv", "tag", "ciphertext", "context"]);
  const extra = Object.keys(env).filter((key) => !known.has(key));
  return extra.length > 0 ? `unexpected fields: ${extra.join(", ")}` : null;
}

async function opensTheModel(rig: Rig, material: Buffer | null): Promise<boolean> {
  if (!material) return false;
  const bundle = await openModelBundle(rig.bundleFile, material);
  return bundle?.get("Chara.pmx")?.toString("utf8") === FAKE_MODEL;
}

/** An import: the key is made if there is none, and the model is packed with it. */
async function importModel(rig: Rig): Promise<Buffer> {
  const material = await sealedModelKeyMaterial(storeOf(rig), rig.keyFile, true);
  if (!material) throw new Error("No key was made for the model.");
  await packModel(rig.modelFile, rig.bundleFile, material);
  return material;
}

describe("the key of the imported character model is sealed under the data folder", () => {
  it("has nothing to offer, and writes nothing, before a model was ever imported", async () => {
    const rig = await makeRig();
    expect(await sealedModelKeyMaterial(storeOf(rig), rig.keyFile, false)).toBeNull();
    expect(existsSync(join(rig.dataDir, "model-key.enc"))).toBe(false);
    expect(existsSync(rig.keyFile)).toBe(false);
  });

  it("keeps the key as a sealed envelope and never as a readable file", async () => {
    const rig = await makeRig();
    const material = await importModel(rig);

    expect(existsSync(rig.keyFile)).toBe(false);
    expect(notAnEnvelope(join(rig.dataDir, "model-key.enc"))).toBeNull();
    expectModeSync(join(rig.dataDir, "model-key.enc"), 0o600);
    expect(filesHolding(rig.dataDir, secretOf(material))).toEqual([]);
    // The packed model holds none of the raw file either, and opens with the sealed key.
    expect(readFileSync(rig.bundleFile).includes(Buffer.from(FAKE_MODEL))).toBe(false);
    const again = await sealedModelKeyMaterial(storeOf(rig), rig.keyFile, false);
    expect(again?.equals(material)).toBe(true);
    expect(await opensTheModel(rig, again)).toBe(true);
    // Her store checks the sealed key like every other sealed file when it unlocks.
    expect(() => storeOf(rig).verifyKeyAccess()).not.toThrow();
  });

  it("seals an older version's readable key once, and the model it packed still opens", async () => {
    const rig = await makeRig();
    // What an older version left: the secret as a readable file, and a model packed with it.
    const old = await modelKeyMaterial(rig.keyFile, true);
    if (!old) throw new Error("The older version made no key.");
    await packModel(rig.modelFile, rig.bundleFile, old);
    expect(filesHolding(rig.dataDir, secretOf(old))).toEqual([rig.keyFile]);

    const material = await sealedModelKeyMaterial(storeOf(rig), rig.keyFile, false);
    expect(material?.equals(old)).toBe(true);
    expect(existsSync(rig.keyFile)).toBe(false);
    expect(notAnEnvelope(join(rig.dataDir, "model-key.enc"))).toBeNull();
    expect(filesHolding(rig.dataDir, secretOf(old))).toEqual([]);
    expect(await opensTheModel(rig, material)).toBe(true);

    // The next start has nothing left to move: the sealed file is not written again.
    const sealed = await readFile(join(rig.dataDir, "model-key.enc"), "utf8");
    const next = await sealedModelKeyMaterial(storeOf(rig), rig.keyFile, false);
    expect(next?.equals(old)).toBe(true);
    expect(await readFile(join(rig.dataDir, "model-key.enc"), "utf8")).toBe(sealed);
  });

  it("does not take a readable key over the sealed one: it is left where it is, unused, and named", async () => {
    const rig = await makeRig();
    const material = await importModel(rig);
    const planted = randomBytes(32);
    await writeFile(rig.keyFile, planted, { mode: 0o600 });

    const store = storeOf(rig);
    const again = await sealedModelKeyMaterial(store, rig.keyFile, false);
    expect(again?.equals(material)).toBe(true);
    expect((await readFile(rig.keyFile)).equals(planted)).toBe(true);
    expect(leftBehindFor(store)).toContainEqual({ path: "model.key", why: "not-recognised" });
    expect(await opensTheModel(rig, again)).toBe(true);
  });

  it("never takes a readable key put there once her data is sealed, with the sealed key gone", async () => {
    const rig = await makeRig();
    await importModel(rig);
    // The rest of her data is sealed beside it (her settings, here).
    await storeOf(rig).writeEncrypted("config.enc", "{}");
    // The sealed key taken away, and a readable one put in its place.
    await rm(join(rig.dataDir, "model-key.enc"));
    const planted = randomBytes(32);
    await writeFile(rig.keyFile, planted, { mode: 0o600 });

    const store = storeOf(rig);
    // Nothing of hers to open the model with: it is not opened with the planted key either.
    expect(await sealedModelKeyMaterial(store, rig.keyFile, false)).toBeNull();
    expect(leftBehindFor(store)).toContainEqual({ path: "model.key", why: "not-recognised" });
    // An import makes a key of its own; the planted file stays as it was, and is not sealed.
    const made = await sealedModelKeyMaterial(storeOf(rig), rig.keyFile, true);
    expect(made && secretOf(made).equals(planted)).toBe(false);
    expect((await readFile(rig.keyFile)).equals(planted)).toBe(true);
    expect(filesHolding(rig.dataDir, planted)).toEqual([rig.keyFile]);
  });

  it("refuses a damaged readable key, seals nothing and leaves it where it is", async () => {
    const rig = await makeRig();
    await writeFile(rig.keyFile, "short");
    await expect(sealedModelKeyMaterial(storeOf(rig), rig.keyFile, true)).rejects.toThrow(
      /damaged/,
    );
    expect(await readFile(rig.keyFile, "utf8")).toBe("short");
    expect(existsSync(join(rig.dataDir, "model-key.enc"))).toBe(false);
  });

  it("still opens the model after the key of her data is changed", async () => {
    const rig = await makeRig();
    const material = await importModel(rig);
    const before = [...rig.keyring.map.values()].map((key) => Buffer.from(key));
    const sealedBefore = await readFile(join(rig.dataDir, "model-key.enc"), "utf8");

    const rotated = await storeOf(rig).rotateKey(randomBytes(32));
    expect(rotated.rotatedFiles).toBeGreaterThan(0);
    expect(await readFile(join(rig.dataDir, "model-key.enc"), "utf8")).not.toBe(sealedBefore);
    for (const old of before) {
      const stale = new EncryptedStore({ dataDir: rig.dataDir, key: old });
      await expect(sealedModelKeyMaterial(stale, rig.keyFile, false)).rejects.toThrow();
    }

    const again = await sealedModelKeyMaterial(storeOf(rig), rig.keyFile, false);
    expect(again?.equals(material)).toBe(true);
    expect(await opensTheModel(rig, again)).toBe(true);
    expect(filesHolding(rig.dataDir, secretOf(material))).toEqual([]);
  });

  it("still opens the model after her data is recovered with the recovery key", async () => {
    const rig = await makeRig();
    const first = storeOf(rig);
    const material = await sealedModelKeyMaterial(first, rig.keyFile, true);
    if (!material) throw new Error("No key was made for the model.");
    await packModel(rig.modelFile, rig.bundleFile, material);
    const recoveryKey = first.takePendingRecoveryKey();
    if (!recoveryKey) throw new Error("The first use made no recovery key.");

    // The keyring is lost (a new login keyring, a reinstalled system).
    rig.keyring.map.clear();
    await expect(sealedModelKeyMaterial(storeOf(rig), rig.keyFile, false)).rejects.toBeInstanceOf(
      KeyUnavailableError,
    );
    await recoverEncryptedStoreAccess({
      dataDir: rig.dataDir,
      recoveryKey,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });

    const again = await sealedModelKeyMaterial(storeOf(rig), rig.keyFile, false);
    expect(again?.equals(material)).toBe(true);
    expect(await opensTheModel(rig, again)).toBe(true);
  });

  it("stays on this computer: a profile backup carries neither the key nor the model", async () => {
    const rig = await makeRig();
    const material = await importModel(rig);
    await writeFile(join(rig.dataDir, "config.json"), "{}\n", { mode: 0o600 });

    const archive = join(rig.root, "profile.anprof");
    const summary = await exportProfileBackup(rig.dataDir, archive, {
      passphrase: "zp-model-key-backup-pass",
      encryptedStore: storeOf(rig),
    });
    expect(summary.files.map((f) => f.name).filter((name) => /model/i.test(name))).toEqual([]);

    // Restored over the same folder, the model still opens with the key that stayed here.
    await importProfileBackup(archive, rig.dataDir, {
      passphrase: "zp-model-key-backup-pass",
      targetEncryptedStore: storeOf(rig),
    });
    const again = await sealedModelKeyMaterial(storeOf(rig), rig.keyFile, false);
    expect(again?.equals(material)).toBe(true);
    expect(await opensTheModel(rig, again)).toBe(true);
    expect(filesHolding(rig.dataDir, secretOf(material))).toEqual([]);
  });

  it("writes nothing and reads no readable key when her data cannot be unlocked", async () => {
    const rig = await makeRig();
    // Sealed data from before, and an older version's readable key beside it.
    await storeOf(rig).writeEncrypted("memory.enc", "{}");
    const planted = randomBytes(32);
    await writeFile(rig.keyFile, planted, { mode: 0o600 });
    rig.keyring.map.clear();
    const before = filesUnder(rig.dataDir).map((file) => [file, readFileSync(file, "hex")]);

    for (const create of [false, true]) {
      await expect(
        sealedModelKeyMaterial(storeOf(rig), rig.keyFile, create),
      ).rejects.toBeInstanceOf(KeyUnavailableError);
    }
    expect(filesUnder(rig.dataDir).map((file) => [file, readFileSync(file, "hex")])).toEqual(
      before,
    );
  });
});
