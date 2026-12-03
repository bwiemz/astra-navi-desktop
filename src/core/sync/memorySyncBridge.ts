import {
  createCipheriv,
  createDecipheriv,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  scryptSync,
  createPrivateKey,
  createPublicKey,
} from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { EpisodeContext, EpisodicGraph } from "../episodic.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import {
  detectMemoryPoisoning,
  inferProvenanceClass,
  isUntrustedOrLocalOnlyMemory,
  MEMORY_KINDS,
  MemoryContractError,
  type Memory,
  type MemoryKind,
  type MemoryStore,
} from "../memory.ts";
import { generatePeerKeypair, scrubSecretsForSync, type PeerStateSyncEngine } from "../peerSync.ts";
import { withoutSecrets } from "../secrets.ts";
import type { HerStore } from "../store.ts";
import { scrubCredentialTokens } from "../supportBundle.ts";

const RECOVERY_MAGIC = "ASTRANAVI_SYNC_RECOVERY_V1";
const SCRYPT_PARAMS = { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;
const PUSHED_MEMORY_IDS_META_KEY = "pushed_memory_ids";

export interface UserSyncIdentity {
  nodeId: string;
  rootKeyHex: string;
  ed25519PublicKeyPem: string;
  ed25519PrivateKeyPem: string;
  x25519PublicKeyPem: string;
  x25519PrivateKeyPem: string;
  createdAt: string;
}

const IdentitySchema = z.object({
  nodeId: z.string().min(1),
  rootKeyHex: z.string().regex(/^[0-9a-f]{64}$/i),
  ed25519PublicKeyPem: z.string().min(1),
  ed25519PrivateKeyPem: z.string().min(1),
  x25519PublicKeyPem: z.string().min(1),
  x25519PrivateKeyPem: z.string().min(1),
  createdAt: z.string().min(1),
});

export interface MemorySyncBridgeOptions {
  dataDir?: string;
  store: HerStore;
  memoryStore: MemoryStore;
  episodicGraph?: EpisodicGraph;
  syncEngine: PeerStateSyncEngine;
  exclusionPolicy?: ExclusionPolicy;
  encryptedStore?: EncryptedStore;
}

export interface PushChangesResult {
  exported: number;
  skipped: number;
  tombstones: number;
}

export interface ApplyRemoteChangesResult {
  applied: number;
  rejected: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scrubField(raw: string): string {
  return scrubCredentialTokens(scrubSecretsForSync(withoutSecrets(raw)));
}

function scrubEpisodeContext(ctx: EpisodeContext): EpisodeContext {
  return {
    ...(ctx.windowTitle !== undefined ? { windowTitle: scrubField(ctx.windowTitle) } : {}),
    ...(ctx.fileUri !== undefined ? { fileUri: scrubField(ctx.fileUri) } : {}),
    ...(ctx.calendarEvent !== undefined ? { calendarEvent: scrubField(ctx.calendarEvent) } : {}),
    ...(ctx.participants !== undefined
      ? { participants: ctx.participants.map((p) => scrubField(p)) }
      : {}),
    ...(ctx.transcriptExcerpt !== undefined
      ? { transcriptExcerpt: scrubField(ctx.transcriptExcerpt) }
      : {}),
    ...(ctx.url !== undefined ? { url: scrubField(ctx.url) } : {}),
  };
}

function atomicWriteSync0600(targetPath: string, content: string): void {
  const tmp = `${targetPath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, targetPath);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function generateUserSyncIdentity(nodeId: string): UserSyncIdentity {
  const ed = generatePeerKeypair(nodeId);
  const x = generateKeyPairSync("x25519");
  return {
    nodeId,
    rootKeyHex: randomBytes(32).toString("hex"),
    ed25519PublicKeyPem: ed.publicKeyPem,
    ed25519PrivateKeyPem: ed.privateKeyPem,
    x25519PublicKeyPem: x.publicKey.export({ type: "spki", format: "pem" }).toString(),
    x25519PrivateKeyPem: x.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    createdAt: new Date().toISOString(),
  };
}

/** Generates or loads a persistent user-owned sync identity (root key + Ed25519 + X25519). */
export function loadOrCreateUserSyncIdentity(
  nodeId: string,
  dataDir?: string,
  encryptedStore?: EncryptedStore,
): UserSyncIdentity {
  if (encryptedStore) {
    const encName = "sync-identity.enc";
    try {
      const plaintext = encryptedStore.readEncryptedSync(encName).toString("utf8");
      const parsed = IdentitySchema.safeParse(JSON.parse(plaintext));
      if (!parsed.success) {
        throw new Error(`Corrupted encrypted sync identity "${encName}".`);
      }
      return parsed.data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw error;
      }
    }

    if (dataDir) {
      const legacyFile = join(resolve(dataDir), "sync-identity.json");
      if (existsSync(legacyFile)) {
        const st = lstatSync(legacyFile);
        if (st.isSymbolicLink()) {
          throw new Error(`Refused symlinked sync identity file "${legacyFile}".`);
        }
        const parsed = IdentitySchema.safeParse(JSON.parse(readFileSync(legacyFile, "utf8")));
        if (!parsed.success) {
          throw new Error(`Corrupted sync identity file "${legacyFile}".`);
        }
        encryptedStore.writeEncryptedSync(encName, JSON.stringify(parsed.data, null, 2));
        rmSync(legacyFile, { force: true });
        return parsed.data;
      }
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
      const parsed = IdentitySchema.safeParse(JSON.parse(readFileSync(idFile, "utf8")));
      if (!parsed.success) {
        throw new Error(`Corrupted sync identity file "${idFile}".`);
      }
      return parsed.data;
    }
    const identity = generateUserSyncIdentity(nodeId);
    mkdirSync(absDir, { recursive: true, mode: 0o700 });
    atomicWriteSync0600(idFile, JSON.stringify(identity, null, 2));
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

/** Exports a user-owned sync root key as a passphrase-encrypted (or raw) recovery bundle. */
export function exportSyncRecoveryKey(rootKey: Uint8Array, passphrase?: string): string {
  if (rootKey.length !== 32) {
    throw new Error("Sync root key must be 32 bytes.");
  }
  if (passphrase !== undefined) {
    if (passphrase.length === 0) throw new Error("Recovery passphrase cannot be empty.");
    const salt = randomBytes(32);
    const iv = randomBytes(12);
    const key = scryptSync(passphrase, salt, 32, SCRYPT_PARAMS);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(RECOVERY_MAGIC, "utf8"));
    const ct = Buffer.concat([cipher.update(Buffer.from(rootKey)), cipher.final()]);
    const tag = cipher.getAuthTag();
    return JSON.stringify({
      magic: RECOVERY_MAGIC,
      encrypted: true,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: ct.toString("base64"),
    });
  }
  return JSON.stringify({
    magic: RECOVERY_MAGIC,
    encrypted: false,
    rootKeyB64: Buffer.from(rootKey).toString("base64"),
  });
}

/** Imports and verifies a user-owned sync root key from an exported recovery bundle. */
export function importSyncRecoveryKey(recoveryBundle: string, passphrase?: string): Buffer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(recoveryBundle);
  } catch {
    throw new Error("Invalid recovery key bundle: malformed JSON.");
  }
  if (!isRecord(parsed) || parsed["magic"] !== RECOVERY_MAGIC) {
    throw new Error("Invalid recovery key bundle magic.");
  }
  if (parsed["encrypted"] === true) {
    if (!passphrase) throw new Error("Encrypted recovery key requires a passphrase.");
    const salt = Buffer.from(String(parsed["salt"] ?? ""), "base64");
    const iv = Buffer.from(String(parsed["iv"] ?? ""), "base64");
    const tag = Buffer.from(String(parsed["tag"] ?? ""), "base64");
    const ct = Buffer.from(String(parsed["ciphertext"] ?? ""), "base64");
    if (salt.length !== 32 || iv.length !== 12 || tag.length !== 16) {
      throw new Error("Invalid encrypted recovery key parameters.");
    }
    const key = scryptSync(passphrase, salt, 32, SCRYPT_PARAMS);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(RECOVERY_MAGIC, "utf8"));
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(ct), decipher.final()]);
    if (out.length !== 32) throw new Error("Recovered key length mismatch.");
    return out;
  }
  const raw = Buffer.from(String(parsed["rootKeyB64"] ?? ""), "base64");
  if (raw.length !== 32) throw new Error("Invalid unencrypted recovery key length.");
  return raw;
}

/**
 * Bridges `MemoryStore`, `HerStore`, and `EpisodicGraph` deltas and tombstones into
 * `PeerStateSyncEngine` under user-held keys, enforcing taint, quarantine, exclusion,
 * poison screening, and `owner_direct`/pinned immutability guards.
 */
export class MemorySyncBridge {
  readonly dataDir: string | null;
  private readonly store: HerStore;
  private readonly memoryStore: MemoryStore;
  private readonly episodicGraph?: EpisodicGraph;
  private readonly syncEngine: PeerStateSyncEngine;
  private readonly exclusionPolicy?: ExclusionPolicy;
  private readonly identity: UserSyncIdentity;
  private readonly pushedIds = new Set<string>();

  constructor(options: MemorySyncBridgeOptions) {
    this.dataDir = options.dataDir ? resolve(options.dataDir) : null;
    this.store = options.store;
    this.memoryStore = options.memoryStore;
    this.episodicGraph = options.episodicGraph;
    this.syncEngine = options.syncEngine;
    this.exclusionPolicy = options.exclusionPolicy ?? options.memoryStore.getExclusionPolicy() ?? undefined;
    const effectiveEncryptedStore =
      options.encryptedStore ??
      options.store.getEncryptedStore() ??
      options.memoryStore.getEncryptedStore() ??
      undefined;
    this.identity = loadOrCreateUserSyncIdentity(
      options.syncEngine.nodeId,
      this.dataDir ?? undefined,
      effectiveEncryptedStore,
    );
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      this.loadPersistedPushedIds();
    }
    this.seedPushedIdsFromEngine();
  }

  private loadPersistedPushedIds(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    const row = this.store.one<{ value: string }>(
      "SELECT value FROM sync_meta WHERE key = ?",
      PUSHED_MEMORY_IDS_META_KEY,
    );
    if (!row) return;
    try {
      const parsed = JSON.parse(row.value);
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          if (typeof id === "string" && id.trim()) this.pushedIds.add(id);
        }
      }
    } catch {
      // Ignore malformed persisted set and recover from syncEngine/current state.
    }
  }

  private seedPushedIdsFromEngine(): void {
    for (const rec of this.syncEngine.allRecords(false)) {
      if (rec.originNodeId === this.syncEngine.nodeId && rec.namespace === "memory") {
        this.pushedIds.add(rec.key);
      }
    }
  }

  private persistPushedIds(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    this.store.run(
      `INSERT OR REPLACE INTO sync_meta (key, value, updated_at) VALUES (?, ?, ?)`,
      PUSHED_MEMORY_IDS_META_KEY,
      JSON.stringify([...this.pushedIds]),
      new Date().toISOString(),
    );
  }

  getIdentity(): Omit<UserSyncIdentity, "ed25519PrivateKeyPem" | "x25519PrivateKeyPem" | "rootKeyHex"> {
    return {
      nodeId: this.identity.nodeId,
      ed25519PublicKeyPem: this.identity.ed25519PublicKeyPem,
      x25519PublicKeyPem: this.identity.x25519PublicKeyPem,
      createdAt: this.identity.createdAt,
    };
  }

  derivePeerSyncSecret(peerX25519PublicKeyPem: string): Buffer {
    return deriveSharedSecretFromX25519(this.identity.x25519PrivateKeyPem, peerX25519PublicKeyPem);
  }

  exportRecoveryKey(passphrase?: string): string {
    return exportSyncRecoveryKey(Buffer.from(this.identity.rootKeyHex, "hex"), passphrase);
  }

  revokeDevice(peerNodeId: string): boolean {
    const revoked = this.syncEngine.revokePeer(peerNodeId);
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      this.store.run(
        `INSERT OR REPLACE INTO sync_meta (key, value, updated_at) VALUES (?, ?, ?)`,
        `revoked:${peerNodeId}`,
        "true",
        new Date().toISOString(),
      );
    }
    return revoked;
  }

  /** Pushes eligible local memory deltas and deletion tombstones into `PeerStateSyncEngine`. */
  async pushLocalChanges(): Promise<PushChangesResult> {
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      this.loadPersistedPushedIds();
    }
    this.seedPushedIdsFromEngine();
    let exported = 0;
    let skipped = 0;
    let tombstones = 0;

    const currentIds = new Set<string>();
    const allMemories = this.memoryStore.allHistory();

    for (const memory of allMemories) {
      const prov = inferProvenanceClass(memory);
      if (prov === "peer_synced") {
        // Do not re-stamp peer-synced records with this node's originNodeId in the LWW CRDT.
        currentIds.add(memory.id);
        continue;
      }
      if (isUntrustedOrLocalOnlyMemory(memory)) {
        skipped += 1;
        continue;
      }
      if (this.exclusionPolicy?.isMemoryExcluded(memory)) {
        skipped += 1;
        continue;
      }

      currentIds.add(memory.id);
      const updatedMs = Date.parse(memory.updatedAt);
      const tsMs = Number.isFinite(updatedMs) ? updatedMs : Date.now();
      const payload = {
        id: memory.id,
        kind: memory.kind,
        text: scrubField(memory.text),
        points: memory.points.map((p) => scrubField(p)),
        tags: memory.tags.map((t) => scrubField(t)),
        ...(memory.pinned !== undefined ? { pinned: memory.pinned } : {}),
        ...(memory.source !== undefined ? { source: memory.source } : {}),
        provenanceClass: prov,
        ...(memory.reason ? { reason: scrubField(memory.reason) } : {}),
        ...(memory.sourceExcerpt ? { sourceExcerpt: scrubField(memory.sourceExcerpt) } : {}),
        ...(memory.namespace !== undefined ? { namespace: memory.namespace } : {}),
        ...(memory.subject !== undefined ? { subject: scrubField(memory.subject) } : {}),
        ...(memory.field !== undefined ? { field: scrubField(memory.field) } : {}),
        ...(memory.value !== undefined ? { value: scrubField(memory.value) } : {}),
        validFrom: memory.validFrom ?? memory.createdAt,
        validUntil: memory.validUntil ?? null,
        ingestedAt: memory.ingestedAt ?? memory.createdAt,
        invalidatedByEpisodeId: memory.invalidatedByEpisodeId ?? null,
        createdAt: memory.createdAt,
        updatedAt: memory.updatedAt,
        hits: memory.hits,
      };
      this.syncEngine.put(memory.id, "memory", payload, tsMs);
      this.pushedIds.add(memory.id);
      exported += 1;
    }

    // Emit CRDT tombstones for previously exported memories that were forgotten locally
    for (const prevId of [...this.pushedIds]) {
      if (currentIds.has(prevId)) continue;
      const nowIso = new Date().toISOString();
      this.syncEngine.delete(prevId, "memory", Date.now());
      this.pushedIds.delete(prevId);
      if (this.store.isOpen) {
        this.store.run(
          `INSERT OR REPLACE INTO sync_tombstones (id, namespace, deleted_at, origin_node_id)
           VALUES (?, 'memory', ?, ?)`,
          prevId,
          nowIso,
          this.syncEngine.nodeId,
        );
      }
      tombstones += 1;
    }

    this.persistPushedIds();

    if (this.episodicGraph) {
      for (const ep of this.episodicGraph.listActive(100)) {
        if (
          ep.provenanceClass === "outside_tainted" ||
          ep.activeApp === "screen_timeline" ||
          ep.contextBucket.startsWith("connector:")
        ) {
          skipped += 1;
          continue;
        }
        if (this.exclusionPolicy?.isEpisodeExcluded(ep)) {
          skipped += 1;
          continue;
        }
        const atMs = Date.parse(ep.at);
        this.syncEngine.put(
          `ep-${ep.id}`,
          "episode",
          {
            at: ep.at,
            kind: ep.kind,
            contextBucket: scrubField(ep.contextBucket),
            activeApp: scrubField(ep.activeApp),
            mode: ep.mode,
            summary: scrubField(ep.summary),
            ...(ep.context ? { context: scrubEpisodeContext(ep.context) } : {}),
          },
          Number.isFinite(atMs) ? atMs : Date.now(),
        );
      }
    }

    return { exported, skipped, tombstones };
  }

  /** Applies verified remote CRDT records into `MemoryStore` under poison, exclusion, and provenance guards. */
  async applyRemoteChanges(): Promise<ApplyRemoteChangesResult> {
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
    }
    let applied = 0;
    let rejected = 0;

    const all = this.syncEngine.allRecords(true);
    for (const rec of all) {
      if (rec.originNodeId === this.syncEngine.nodeId) continue;

      if (rec.namespace === "memory") {
        if (rec.deleted) {
          const existing = this.memoryStore.get(rec.key);
          if (existing) {
            const existingProv = inferProvenanceClass(existing);
            if (existingProv === "owner_direct" || existing.pinned === true) {
              throw new MemoryContractError(
                "PROVENANCE_VIOLATION",
                `Cannot delete protected (${existingProv}) memory "${rec.key}" via peer_synced tombstone.`,
              );
            }
            const forgotten = await this.memoryStore.forget(rec.key);
            if (forgotten) {
              if (this.store.isOpen) {
                this.store.run(
                  `INSERT OR REPLACE INTO sync_tombstones (id, namespace, deleted_at, origin_node_id)
                   VALUES (?, 'memory', ?, ?)`,
                  rec.key,
                  new Date().toISOString(),
                  rec.originNodeId,
                );
              }
              applied += 1;
            }
          }
          continue;
        }

        if (!isRecord(rec.value)) {
          rejected += 1;
          continue;
        }
        const val = rec.value;
        const text = typeof val["text"] === "string" ? val["text"].trim() : "";
        const kindRaw = typeof val["kind"] === "string" ? val["kind"] : "fact";
        const kind: MemoryKind = (MEMORY_KINDS as readonly string[]).includes(kindRaw)
          ? (kindRaw as MemoryKind)
          : "fact";
        if (!text) {
          rejected += 1;
          continue;
        }
        const points = Array.isArray(val["points"])
          ? val["points"].filter((p): p is string => typeof p === "string")
          : [];
        const tags = Array.isArray(val["tags"])
          ? val["tags"].filter((t): t is string => typeof t === "string")
          : [];

        if (
          val["tainted"] === true ||
          val["trust"] === "untrusted" ||
          val["classification"] === "local-only" ||
          val["connectorKind"] !== undefined ||
          val["provenanceClass"] === "outside_tainted" ||
          tags.includes("connector")
        ) {
          rejected += 1;
          continue;
        }

        const reason = typeof val["reason"] === "string" ? val["reason"] : undefined;
        const sourceExcerpt =
          typeof val["sourceExcerpt"] === "string" ? val["sourceExcerpt"] : undefined;
        const subject = typeof val["subject"] === "string" ? val["subject"] : undefined;
        const field = typeof val["field"] === "string" ? val["field"] : undefined;
        const valueField = typeof val["value"] === "string" ? val["value"] : undefined;

        const poison = detectMemoryPoisoning(text, [
          ...points,
          ...(reason ? [reason] : []),
          ...(sourceExcerpt ? [sourceExcerpt] : []),
          ...(subject ? [subject] : []),
          ...(field ? [field] : []),
          ...(valueField ? [valueField] : []),
        ]);
        if (poison.poisoned) {
          rejected += 1;
          continue;
        }

        if (
          this.exclusionPolicy?.isMemoryExcluded({
            sourceExcerpt,
            tags,
            text,
            points,
            reason,
            value: valueField,
            subject,
            field,
          })
        ) {
          rejected += 1;
          continue;
        }

        const nowIso = new Date(rec.updatedAtMs).toISOString();
        const incomingMemory: Memory = {
          id: typeof val["id"] === "string" && val["id"] ? val["id"] : rec.key,
          kind,
          text,
          points,
          tags,
          createdAt: typeof val["createdAt"] === "string" ? val["createdAt"] : nowIso,
          updatedAt: typeof val["updatedAt"] === "string" ? val["updatedAt"] : nowIso,
          hits: typeof val["hits"] === "number" && Number.isFinite(val["hits"]) ? val["hits"] : 0,
          ...(typeof val["pinned"] === "boolean" ? { pinned: val["pinned"] } : {}),
          source: "imported",
          provenanceClass: "peer_synced",
          ...(reason !== undefined ? { reason } : {}),
          ...(sourceExcerpt !== undefined ? { sourceExcerpt } : {}),
          ...(typeof val["namespace"] === "string" ? { namespace: val["namespace"] } : {}),
          ...(subject !== undefined ? { subject } : {}),
          ...(field !== undefined ? { field } : {}),
          ...(valueField !== undefined ? { value: valueField } : {}),
          validFrom: typeof val["validFrom"] === "string" ? val["validFrom"] : nowIso,
          validUntil: typeof val["validUntil"] === "string" ? val["validUntil"] : null,
          ingestedAt: typeof val["ingestedAt"] === "string" ? val["ingestedAt"] : nowIso,
          invalidatedByEpisodeId:
            typeof val["invalidatedByEpisodeId"] === "number"
              ? val["invalidatedByEpisodeId"]
              : null,
        };

        await this.memoryStore.applyExternalRecord(incomingMemory);
        applied += 1;
      }
    }

    return { applied, rejected };
  }
}
