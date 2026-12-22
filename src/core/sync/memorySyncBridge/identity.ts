import {
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeFileDurablySync } from "../../durableFile.ts";
import { readFileNoFollowSync, type EncryptedStore } from "../../encryptedStore.ts";
import { generatePeerKeypair } from "../../peerSync.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "../../sealedSince.ts";
import type { PinnedSyncPeer, UserSyncIdentity } from "./types.ts";
import { IdentitySchema } from "./validation.ts";

export const SYNC_IDENTITY_ENC = "sync-identity.enc";
export const MAX_PAIRED_PEERS = 24;

/**
 * The sync node id of the device holding this Ed25519 signing key: `desktop-` plus 128 bits of
 * SHA-256 over the key's SPKI encoding. Because the id is a function of the key, a device can only
 * use the id of a key it can sign with, so it cannot claim (and take over) another device's id.
 */
export function syncNodeIdForKey(ed25519PublicKeyPem: string): string {
  const der = createPublicKey(ed25519PublicKeyPem).export({ type: "spki", format: "der" });
  return `desktop-${createHash("sha256").update(der).digest("hex").slice(0, 32)}`;
}

/** True when `nodeId` is the id derived from this Ed25519 key (false for unparsable keys). */
export function nodeIdMatchesKey(nodeId: string, ed25519PublicKeyPem: string): boolean {
  try {
    return syncNodeIdForKey(ed25519PublicKeyPem) === nodeId;
  } catch {
    return false;
  }
}

export function sameKey(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

/** Without `nodeId` the identity gets the id derived from its new signing key (see above). */
export function generateUserSyncIdentity(nodeId?: string): UserSyncIdentity {
  const ed = generatePeerKeypair(nodeId ?? "sync");
  const x = generateKeyPairSync("x25519");
  return {
    nodeId: nodeId ?? syncNodeIdForKey(ed.publicKeyPem),
    rootKeyHex: randomBytes(32).toString("hex"),
    ed25519PublicKeyPem: ed.publicKeyPem,
    ed25519PrivateKeyPem: ed.privateKeyPem,
    x25519PublicKeyPem: x.publicKey.export({ type: "spki", format: "pem" }).toString(),
    x25519PrivateKeyPem: x.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    createdAt: new Date().toISOString(),
    pairedPeers: [],
  };
}

/**
 * Writes the sync identity (keys and pinned peers) back to disk: sealed in `sync-identity.enc`
 * when an EncryptedStore is given, else the legacy 0600 `sync-identity.json`.
 */
export function saveUserSyncIdentity(
  identity: UserSyncIdentity,
  dataDir?: string,
  encryptedStore?: EncryptedStore,
): void {
  const body = JSON.stringify(IdentitySchema.parse(identity), null, 2);
  if (encryptedStore) {
    encryptedStore.writeEncryptedSync(SYNC_IDENTITY_ENC, body);
    return;
  }
  if (dataDir) {
    const absDir = resolve(dataDir);
    mkdirSync(absDir, { recursive: true, mode: 0o700 });
    writeFileDurablySync(join(absDir, "sync-identity.json"), body);
  }
}

/**
 * Moves an identity onto the node id derived from its signing key. Older identities carry
 * `desktop-<sha1(workspace path)>`, identical on two machines with the same user name and path
 * (so each would take the other's records for its own), and nothing tied that id to the key.
 * Pins move to their peer's key-bound id too (the peer migrates the same way); a pin whose key
 * cannot be read is dropped. Every old -> new id is kept in `nodeIdAliases` so the bridge can
 * carry stored forgets, applied versions, and peer copies over (`MemorySyncBridge`).
 */
export function ensureKeyBoundSyncNodeId(
  identity: UserSyncIdentity,
  dataDir?: string,
  encryptedStore?: EncryptedStore,
): UserSyncIdentity {
  const nodeId = syncNodeIdForKey(identity.ed25519PublicKeyPem);
  const aliases: Record<string, string> = { ...identity.nodeIdAliases };
  let changed = false;
  if (identity.nodeId !== nodeId) {
    aliases[identity.nodeId] = nodeId;
    changed = true;
  }
  const pairedPeers: PinnedSyncPeer[] = [];
  for (const pin of identity.pairedPeers) {
    let derived: string;
    try {
      derived = syncNodeIdForKey(pin.ed25519PublicKeyPem);
    } catch {
      changed = true;
      continue;
    }
    if (derived !== pin.nodeId) {
      aliases[pin.nodeId] = derived;
      changed = true;
    }
    if (derived === nodeId || pairedPeers.some((p) => p.nodeId === derived)) {
      changed = true;
      continue;
    }
    pairedPeers.push(derived === pin.nodeId ? pin : { ...pin, nodeId: derived });
  }
  if (!changed) return identity;
  const next: UserSyncIdentity = { ...identity, nodeId, pairedPeers, nodeIdAliases: aliases };
  saveUserSyncIdentity(next, dataDir, encryptedStore);
  return next;
}

/**
 * Generates or loads a persistent user-owned sync identity (root key + Ed25519 + X25519). A new
 * identity takes `nodeId` when given, else the id derived from its signing key.
 */
export function loadOrCreateUserSyncIdentity(
  nodeId: string | undefined,
  dataDir?: string,
  encryptedStore?: EncryptedStore,
): UserSyncIdentity {
  if (encryptedStore) {
    const encName = "sync-identity.enc";
    // An older version's readable identity: brought in only when it is hers (left there when
    // her data was first sealed, as it was then: `plainCopyIsHers`). Any other is never read
    // as hers, and is left where it is, named; one of hers beside the sealed copy goes.
    const legacyFile = dataDir ? join(resolve(dataDir), "sync-identity.json") : null;
    let legacy: Buffer | null = null;
    if (legacyFile && existsSync(legacyFile)) {
      const st = lstatSync(legacyFile);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlinked sync identity file "${legacyFile}".`);
      }
      legacy = readFileNoFollowSync(legacyFile);
    }
    const legacyIsHers =
      legacy !== null && legacyFile !== null && plainCopyIsHers(encryptedStore, legacyFile, legacy);
    if (legacy !== null && legacyFile !== null && !legacyIsHers) {
      notePlainCopyLeft(encryptedStore, legacyFile);
    }
    try {
      const plaintext = encryptedStore.readEncryptedSync(encName).toString("utf8");
      const parsed = IdentitySchema.safeParse(JSON.parse(plaintext));
      if (!parsed.success) {
        throw new Error(`Corrupted encrypted sync identity "${encName}".`);
      }
      if (legacyIsHers && legacyFile !== null) {
        noteBroughtIn(encryptedStore, legacyFile);
        rmSync(legacyFile, { force: true });
      }
      return parsed.data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw error;
      }
    }

    if (legacy !== null && legacyFile !== null && legacyIsHers) {
      const parsed = IdentitySchema.safeParse(JSON.parse(legacy.toString("utf8")));
      if (!parsed.success) {
        throw new Error(`Corrupted sync identity file "${legacyFile}".`);
      }
      encryptedStore.writeEncryptedSync(encName, JSON.stringify(parsed.data, null, 2));
      noteBroughtIn(encryptedStore, legacyFile);
      rmSync(legacyFile, { force: true });
      return parsed.data;
    }

    const identity = generateUserSyncIdentity(nodeId);
    encryptedStore.writeEncryptedSync(encName, JSON.stringify(identity, null, 2));
    return identity;
  }

  if (dataDir) {
    const absDir = resolve(dataDir);
    const idFile = join(absDir, "sync-identity.json");
    if (existsSync(idFile)) {
      const st = lstatSync(idFile);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlinked sync identity file "${idFile}".`);
      }
      const parsed = IdentitySchema.safeParse(
        JSON.parse(readFileNoFollowSync(idFile).toString("utf8")),
      );
      if (!parsed.success) {
        throw new Error(`Corrupted sync identity file "${idFile}".`);
      }
      return parsed.data;
    }
    const identity = generateUserSyncIdentity(nodeId);
    mkdirSync(absDir, { recursive: true, mode: 0o700 });
    writeFileDurablySync(idFile, JSON.stringify(identity, null, 2));
    return identity;
  }

  return generateUserSyncIdentity(nodeId);
}

/** Derives a 256-bit shared sync secret via X25519 ECDH + HKDF-SHA256. */
export function deriveSharedSecretFromX25519(
  localPrivateKeyPem: string,
  peerPublicKeyPem: string,
  salt = "astranavi-x25519-sync-salt",
): Buffer {
  const priv = createPrivateKey(localPrivateKeyPem);
  const pub = createPublicKey(peerPublicKeyPem);
  const dh = diffieHellman({ privateKey: priv, publicKey: pub });
  return Buffer.from(hkdfSync("sha256", dh, Buffer.from(salt, "utf8"), "astranavi-sync-v1", 32));
}
