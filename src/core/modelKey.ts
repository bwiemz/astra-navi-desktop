import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { dirname } from "node:path";
import type { EncryptedStore } from "./encryptedStore.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "./sealedSince.ts";

/**
 * Builds the secret the model bundle's key is derived from. Three things go into it:
 *
 * 1. A random secret created on this computer the first time a model is imported and
 *    kept in a file only this user can read. It is never part of the app or the repo.
 * 2. This computer's identity (its machine id).
 * 3. This user account's name.
 *
 * So the bundle opens only for this user on this computer. Copying the bundle, or even
 * the bundle together with the secret file, to another machine gives nothing usable.
 *
 * The app keeps the random secret sealed with the rest of her data (`sealedModelKeyMaterial`,
 * in `model-key.enc`), so no readable file under the data folder holds it. The readable
 * `model.key` of `modelKeyMaterial` is what older versions wrote, and what is left for a
 * caller that has no store.
 */

const SECRET_LENGTH = 32;
/** The sealed secret, beside her other sealed files: her store checks and re-seals it with them. */
export const SEALED_MODEL_KEY_FILE = "model-key.enc";

/**
 * An imported model is there, and the key it was packed with is not (`model-key.enc` was
 * removed, or set aside with her locked data). It cannot be opened; importing it again
 * makes a new key.
 */
export class ModelKeyMissingError extends Error {
  readonly code = "EMODELKEYMISSING";
  constructor() {
    super("The imported model's key is missing, so the model cannot be opened. Import it again.");
    this.name = "ModelKeyMissingError";
  }
}

async function machineIdentity(): Promise<string> {
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const id = (await readFile(file, "utf8")).trim();
      if (id) return id;
    } catch {
      // try the next place
    }
  }
  // Systems without a machine id still get a binding, just a weaker one.
  return `host:${hostname()}`;
}

async function installSecret(file: string, create: boolean): Promise<Buffer | null> {
  try {
    const existing = await readFile(file);
    if (existing.length === SECRET_LENGTH) return existing;
    throw new Error(`The key file ${file} is damaged. Delete it and import the model again.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!create) return null;
  const secret = randomBytes(SECRET_LENGTH);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, secret, { mode: 0o600, flag: "wx" });
  await chmod(file, 0o600);
  return secret;
}

async function boundToThisComputer(secret: Buffer): Promise<Buffer> {
  return Buffer.concat([
    secret,
    Buffer.from(
      `\u0000machine:${await machineIdentity()}\u0000user:${userInfo().username}\u0000`,
      "utf8",
    ),
  ]);
}

/**
 * @param secretFile Where this install's random secret lives.
 * @param create Make the secret if there is none yet (when importing). When false and no
 *   secret exists, returns null: nothing was ever imported here.
 */
export async function modelKeyMaterial(
  secretFile: string,
  create: boolean,
): Promise<Buffer | null> {
  const secret = await installSecret(secretFile, create);
  if (!secret) return null;
  return boundToThisComputer(secret);
}

async function readSealedSecret(encryptedStore: EncryptedStore): Promise<Buffer | null> {
  let secret: Buffer;
  try {
    secret = await encryptedStore.readEncrypted(SEALED_MODEL_KEY_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (secret.length !== SECRET_LENGTH) {
    throw new Error(
      `The sealed model key "${SEALED_MODEL_KEY_FILE}" is damaged. Delete it and import the model again.`,
    );
  }
  return secret;
}

async function sealedInstallSecret(
  encryptedStore: EncryptedStore,
  legacySecretFile: string,
  create: boolean,
): Promise<Buffer | null> {
  const sealed = await readSealedSecret(encryptedStore);
  let legacy: Buffer | null = null;
  try {
    legacy = await readFile(legacySecretFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // An older version's readable key is hers only when it was there when her data was first
  // sealed, as it was then (`plainCopyIsHers`). Any other (anything that can write here could
  // have put it there) is never taken, nor deleted: it is left where it is, and named.
  let refused = false;
  if (legacy && !plainCopyIsHers(encryptedStore, legacySecretFile, legacy)) {
    if (!sealed?.equals(legacy)) {
      notePlainCopyLeft(encryptedStore, legacySecretFile);
      legacy = null;
      refused = true;
    }
  }
  if (sealed) {
    // A readable key of hers beside the sealed one is never taken in its place, and it is not
    // left lying readable either.
    if (legacy) {
      noteBroughtIn(encryptedStore, legacySecretFile);
      await rm(legacySecretFile, { force: true });
    }
    return sealed;
  }

  // An older version's readable key: sealed once, read back, and only then removed.
  if (legacy && legacy.length !== SECRET_LENGTH) {
    throw new Error(
      `The key file ${legacySecretFile} is damaged. Delete it and import the model again.`,
    );
  }
  const secret = legacy ?? (create ? randomBytes(SECRET_LENGTH) : null);
  if (!secret) return null;
  // Placed only if there is none yet: when two of her programs make it at the same moment
  // (the app and the CLI), both use the one placed first, so a model packed by either opens.
  const made = encryptedStore.createEncryptedSync(SEALED_MODEL_KEY_FILE, secret);
  const written = await readSealedSecret(encryptedStore);
  if (!written || (made && !written.equals(secret))) {
    throw new Error(`The sealed model key did not read back as it was written.`);
  }
  // The readable key goes only once the sealed one is the same secret; one not hers stays.
  if (legacy && written.equals(legacy)) {
    noteBroughtIn(encryptedStore, legacySecretFile);
    await rm(legacySecretFile, { force: true });
  } else if (!legacy && !refused) {
    await rm(legacySecretFile, { force: true });
  }
  return written;
}

/**
 * The same key material as `modelKeyMaterial`, with this install's random secret kept sealed
 * by `encryptedStore` in `model-key.enc` and never as a readable file.
 *
 * Throws `KeyUnavailableError`, having read and written nothing else, when the store cannot
 * unlock: the model then stays closed until her data is open again.
 *
 * @param legacySecretFile Where an older version kept the secret readable (`model.key`). One
 *   of hers is sealed once and removed; found beside a sealed key, it is removed unused. One
 *   that is not hers is never used and stays where it is, named (`sealedSince.ts`).
 * @param create Make the secret if there is none yet (when importing). When false and no
 *   secret exists, returns null: nothing was ever imported here.
 */
export async function sealedModelKeyMaterial(
  encryptedStore: EncryptedStore,
  legacySecretFile: string,
  create: boolean,
): Promise<Buffer | null> {
  // Asked first, so a store that cannot unlock stops this before any file is looked at.
  // Sealing nothing asks for the key without reading all of her data again, which
  // verifyKeyAccess() would do on every start, import and removal.
  encryptedStore.seal("", SEALED_MODEL_KEY_FILE);
  const secret = await sealedInstallSecret(encryptedStore, legacySecretFile, create);
  if (!secret) return null;
  return boundToThisComputer(secret);
}
