import {
  createHash,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as cryptoSign,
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
import {
  generatePeerKeypair,
  scrubSecretsForSync,
  type PairedPeerKeys,
  type PeerStateSyncEngine,
  type SyncRecord,
} from "../peerSync.ts";
import { lookupKey, metaNumber, metaText, openMeta, sealMeta } from "../sealedColumns.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "../sealedSince.ts";
import { withoutSecrets } from "../secrets.ts";
import type { HerStore } from "../store.ts";
import { scrubCredentialTokens } from "../supportBundle.ts";

const PUSHED_MEMORY_IDS_META_KEY = "pushed_memory_ids";
const MAX_REPORTED_ISSUES = 50;
const SYNC_IDENTITY_ENC = "sync-identity.enc";
const MAX_PAIRED_PEERS = 24;
/** Peer records dated further ahead than this wait (unapplied) until the clock catches up. */
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
/** Largest instant a JS Date can hold; later "timestamps" cannot be real. */
const MAX_DATE_MS = 8.64e15;

/** Node ids travel in config (`wave2.lanPeers[].id`), so they follow the same shape. */
export const SYNC_NODE_ID_RE = /^[a-zA-Z0-9._-]{2,64}$/;

const PinnedPeerSchema = z.object({
  nodeId: z.string().regex(SYNC_NODE_ID_RE),
  label: z.string().min(1).max(80),
  ed25519PublicKeyPem: z.string().min(1).max(2048),
  x25519PublicKeyPem: z.string().min(1).max(2048),
  pairedAt: z.string().min(1),
});
/** A device paired through the one-time code flow, pinned inside the sealed sync identity. */
export type PinnedSyncPeer = z.infer<typeof PinnedPeerSchema>;

export interface UserSyncIdentity {
  nodeId: string;
  /**
   * Unused: sync keys are made per paired device (X25519 + HKDF), so there is no shared root
   * key to back up. Still generated and read so existing identity files keep loading.
   */
  rootKeyHex: string;
  ed25519PublicKeyPem: string;
  ed25519PrivateKeyPem: string;
  x25519PublicKeyPem: string;
  x25519PrivateKeyPem: string;
  createdAt: string;
  /** Devices paired with this one; their keys are pinned here, never taken from config. */
  pairedPeers: PinnedSyncPeer[];
  /** Former node ids (this device's and its peers') -> their key-bound ids. */
  nodeIdAliases?: Record<string, string>;
}

const IdentitySchema = z.object({
  nodeId: z.string().min(1),
  rootKeyHex: z.string().regex(/^[0-9a-f]{64}$/i),
  ed25519PublicKeyPem: z.string().min(1),
  ed25519PrivateKeyPem: z.string().min(1),
  x25519PublicKeyPem: z.string().min(1),
  x25519PrivateKeyPem: z.string().min(1),
  createdAt: z.string().min(1),
  pairedPeers: z.array(PinnedPeerSchema).max(24).default([]),
  nodeIdAliases: z.record(z.string().min(1).max(160), z.string().min(1).max(160)).default({}),
});

/** One record that sync left out, and why. */
export interface SyncRecordIssue {
  key: string;
  originNodeId: string;
  reason: string;
}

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
  /** Local memories that could not be prepared for sync; the rest were still pushed. */
  failures: SyncRecordIssue[];
}

export interface ApplyRemoteChangesResult {
  applied: number;
  rejected: number;
  /** Peer records that were refused or kept back (first 50), so nothing is dropped silently. */
  rejections: SyncRecordIssue[];
}

/** The last version of an own memory put into the CRDT. */
interface PushedVersion {
  ts: number;
  /** Digest of the pushed content (see `pushedDigest`); "" when unknown. */
  digest: string;
}

/**
 * Digest of a pushed memory body, leaving out the recall counter: a memory only counts as
 * changed (and gets a new, higher version) when what it says changes.
 */
function pushedDigest(value: unknown): string {
  const body = isRecord(value) ? { ...value, hits: undefined } : value;
  return createHash("sha256")
    .update(JSON.stringify(body) ?? "", "utf8")
    .digest("hex")
    .slice(0, 32);
}

/**
 * A peer record this device holds a copy of ("held"), or one whose copy the user forgot here
 * ("suppressed": no version applies again until its owner forgets it too, or the user takes it
 * back with `unforgetPeerRecord`).
 */
type PeerCopyState = "held" | "suppressed";

type ApplyOutcome =
  { kind: "applied" } | { kind: "noop" } | { kind: "rejected"; reason: string; final: boolean };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pushIssue(list: SyncRecordIssue[], issue: SyncRecordIssue): void {
  if (list.length < MAX_REPORTED_ISSUES) list.push(issue);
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

function sameKey(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

/** Without `nodeId` the identity gets the id derived from its new signing key (see above). */
function generateUserSyncIdentity(nodeId?: string): UserSyncIdentity {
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
    atomicWriteSync0600(join(absDir, "sync-identity.json"), body);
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
      legacy = readFileSync(legacyFile);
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

/**
 * Bridges `MemoryStore`, `HerStore`, and `EpisodicGraph` deltas and tombstones into
 * `PeerStateSyncEngine` under user-held keys, enforcing taint, quarantine, exclusion,
 * poison screening, and `owner_direct`/pinned immutability guards.
 *
 * Ownership: a memory record belongs to the device that wrote it. A peer's record lands under
 * its CRDT key as a `peer_synced` copy stamped with the peer's node id, and only that peer can
 * later update or delete the copy. A record aimed at any other local memory, or whose body
 * names a different id than its signed key, is refused and reported, never applied.
 */
export class MemorySyncBridge {
  readonly dataDir: string | null;
  private readonly store: HerStore;
  private readonly memoryStore: MemoryStore;
  private readonly episodicGraph?: EpisodicGraph;
  private readonly syncEngine: PeerStateSyncEngine;
  private readonly exclusionPolicy?: ExclusionPolicy;
  private readonly encryptedStore?: EncryptedStore;
  private identity: UserSyncIdentity;
  /** Own memories put into the CRDT: id -> the last version pushed (persisted in sync_meta). */
  private readonly pushedIds = new Map<string, PushedVersion>();
  private readonly pairwiseKeyCache = new Map<string, Buffer>();
  /** Fallback for `sync_peer_copies` when the HerStore is closed. */
  private readonly peerCopiesInMemory = new Map<string, PeerCopyState>();
  /** Fallback for `sync_applied` when the HerStore is closed. */
  private readonly appliedVersionsInMemory = new Map<string, number>();
  /** Latest refused peer records (newest last), for status views; RAM only. */
  private readonly recentRejectionsLog: SyncRecordIssue[] = [];
  /** Tail of the running `applyRemoteChanges` calls, which run one at a time. */
  private applyQueue: Promise<void> = Promise.resolve();
  private aliasedCopiesCarried: Promise<void> | null = null;

  constructor(options: MemorySyncBridgeOptions) {
    this.dataDir = options.dataDir ? resolve(options.dataDir) : null;
    this.store = options.store;
    this.memoryStore = options.memoryStore;
    this.episodicGraph = options.episodicGraph;
    this.syncEngine = options.syncEngine;
    this.exclusionPolicy = options.exclusionPolicy ?? options.memoryStore.getExclusionPolicy() ?? undefined;
    this.encryptedStore =
      options.encryptedStore ??
      options.store.getEncryptedStore() ??
      options.memoryStore.getEncryptedStore() ??
      undefined;
    this.identity = loadOrCreateUserSyncIdentity(
      options.syncEngine.nodeId,
      this.dataDir ?? undefined,
      this.encryptedStore,
    );
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      this.carryOverAliasedRows();
      this.loadPersistedPushedIds();
    }
    this.seedPushedIdsFromEngine();
  }

  /**
   * After a node id migration (`ensureKeyBoundSyncNodeId`), moves stored forgets, applied
   * versions, and copy states from former ids to the key-bound ones. Idempotent.
   */
  private carryOverAliasedRows(): void {
    for (const [from, to] of Object.entries(this.identity.nodeIdAliases ?? {})) {
      if (from === to) continue;
      const enc = this.rowEnc();
      const fromKey = this.nodeKey(from);
      const toKey = this.nodeKey(to);
      this.store.together(() => {
        // Tombstones are keyed by (id, namespace), so moving their owner cannot collide.
        for (const row of this.store.all<{ id: string; namespace: string; meta: string }>(
          "SELECT id, namespace, meta FROM sync_tombstones WHERE origin_node_id = ?",
          fromKey,
        )) {
          const keys = [row.id, row.namespace];
          this.store.run(
            "UPDATE sync_tombstones SET origin_node_id = ?, meta = ? WHERE id = ? AND namespace = ?",
            toKey,
            sealMeta(enc, "sync_tombstones", keys, {
              ...openMeta(enc, "sync_tombstones", keys, row.meta),
              originNodeId: to,
            }),
            row.id,
            row.namespace,
          );
        }
        // Should rows exist under both ids, they are merged, never replaced: the newer applied
        // version wins, and a suppressed copy stays suppressed.
        for (const row of this.store.all<{ namespace: string; record_key: string; meta: string }>(
          "SELECT namespace, record_key, meta FROM sync_applied WHERE origin_node_id = ?",
          fromKey,
        )) {
          const meta = openMeta(
            enc,
            "sync_applied",
            [row.namespace, fromKey, row.record_key],
            row.meta,
          );
          this.writeAppliedVersion(
            row.namespace,
            to,
            row.record_key,
            metaText(meta, "recordKey") ?? "",
            metaNumber(meta, "updatedAtMs") ?? 0,
          );
        }
        this.store.run("DELETE FROM sync_applied WHERE origin_node_id = ?", fromKey);
        for (const row of this.store.all<{ record_key: string; meta: string }>(
          "SELECT record_key, meta FROM sync_peer_copies WHERE origin_node_id = ?",
          fromKey,
        )) {
          const meta = openMeta(enc, "sync_peer_copies", [fromKey, row.record_key], row.meta);
          const moved = metaText(meta, "state");
          const there = this.readPeerCopyState(toKey, row.record_key);
          const state = there === "suppressed" || moved === "suppressed" ? "suppressed" : moved;
          if (state !== "held" && state !== "suppressed") continue;
          this.store.run(
            "INSERT OR REPLACE INTO sync_peer_copies (origin_node_id, record_key, meta) VALUES (?, ?, ?)",
            toKey,
            row.record_key,
            sealMeta(enc, "sync_peer_copies", [toKey, row.record_key], {
              originNodeId: to,
              recordKey: metaText(meta, "recordKey") ?? "",
              state,
            }),
          );
        }
        this.store.run("DELETE FROM sync_peer_copies WHERE origin_node_id = ?", fromKey);
      });
    }
  }

  /** The key the rows of the sync tables are sealed with, when there is one. */
  private rowEnc(): EncryptedStore | null {
    return this.encryptedStore ?? null;
  }

  /** What the sync tables hold in place of a device id: its keyed digest (see `LOOKUP_COLUMNS`). */
  private nodeKey(nodeId: string): string {
    return lookupKey(this.rowEnc(), "sync-node", nodeId);
  }

  /** What the sync tables hold in place of a record's key: its keyed digest. */
  private recordKeyOf(key: string): string {
    return lookupKey(this.rowEnc(), "sync-key", key);
  }

  /** One of this bridge's own settings, kept sealed under the keyed digest of its name. */
  private readSyncMeta(name: string): string | null {
    const key = lookupKey(this.rowEnc(), "sync-meta", name);
    const row = this.store.one<{ meta: string }>("SELECT meta FROM sync_meta WHERE key = ?", key);
    return row ? metaText(openMeta(this.rowEnc(), "sync_meta", [key], row.meta), "value") : null;
  }

  private writeSyncMeta(name: string, value: string): void {
    const key = lookupKey(this.rowEnc(), "sync-meta", name);
    this.store.run(
      "INSERT OR REPLACE INTO sync_meta (key, meta) VALUES (?, ?)",
      key,
      sealMeta(this.rowEnc(), "sync_meta", [key], {
        key: name,
        value,
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  /** A record forgotten on `originNodeId`, kept so the forget outlasts a restart. */
  private writeTombstone(key: string, deletedAt: string, originNodeId: string): void {
    const id = this.recordKeyOf(key);
    this.store.run(
      "INSERT OR REPLACE INTO sync_tombstones (id, namespace, origin_node_id, meta) VALUES (?, 'memory', ?, ?)",
      id,
      this.nodeKey(originNodeId),
      sealMeta(this.rowEnc(), "sync_tombstones", [id, "memory"], {
        id: key,
        deletedAt,
        originNodeId,
      }),
    );
  }

  private readAppliedVersion(namespace: string, nodeKey: string, recordKey: string): number | null {
    const row = this.store.one<{ meta: string }>(
      "SELECT meta FROM sync_applied WHERE namespace = ? AND origin_node_id = ? AND record_key = ?",
      namespace,
      nodeKey,
      recordKey,
    );
    if (!row) return null;
    return (
      metaNumber(
        openMeta(this.rowEnc(), "sync_applied", [namespace, nodeKey, recordKey], row.meta),
        "updatedAtMs",
      ) ?? 0
    );
  }

  /** Records a version as handled; the stored version only ever moves forward. */
  private writeAppliedVersion(
    namespace: string,
    originNodeId: string,
    recordKey: string,
    plainKey: string,
    updatedAtMs: number,
  ): void {
    const nodeKey = this.nodeKey(originNodeId);
    this.store.together(() => {
      const prev = this.readAppliedVersion(namespace, nodeKey, recordKey);
      if (prev !== null && prev >= updatedAtMs) return;
      this.store.run(
        "INSERT OR REPLACE INTO sync_applied (namespace, origin_node_id, record_key, meta) VALUES (?, ?, ?, ?)",
        namespace,
        nodeKey,
        recordKey,
        sealMeta(this.rowEnc(), "sync_applied", [namespace, nodeKey, recordKey], {
          originNodeId,
          recordKey: plainKey,
          updatedAtMs,
        }),
      );
    });
  }

  private readPeerCopyState(nodeKey: string, recordKey: string): PeerCopyState | null {
    const row = this.store.one<{ meta: string }>(
      "SELECT meta FROM sync_peer_copies WHERE origin_node_id = ? AND record_key = ?",
      nodeKey,
      recordKey,
    );
    if (!row) return null;
    const state = metaText(
      openMeta(this.rowEnc(), "sync_peer_copies", [nodeKey, recordKey], row.meta),
      "state",
    );
    return state === "held" || state === "suppressed" ? state : null;
  }

  /**
   * Re-owns peer copies still stamped with a former node id. Done once per run when it works; a
   * copy that could not be moved is reported in `recentRejections` and tried again next round.
   */
  private carryOverAliasedCopies(): Promise<void> {
    this.aliasedCopiesCarried ??= (async () => {
      const aliases = this.identity.nodeIdAliases ?? {};
      if (Object.keys(aliases).length === 0) return;
      let failed = false;
      for (const memory of [...this.memoryStore.allHistory()]) {
        const to = memory.syncOriginNodeId ? aliases[memory.syncOriginNodeId] : undefined;
        if (!to) continue;
        try {
          // The same memory with only its owner's id moved to that owner's new id, so a pinned
          // copy may be rewritten: nothing else about it changes, and it stays pinned.
          await this.memoryStore.applyExternalRecord(
            { ...memory, syncOriginNodeId: to },
            { allowOverwriteProtected: true },
          );
        } catch (error) {
          failed = true;
          this.logRejection({
            key: memory.id,
            originNodeId: to,
            reason: `Could not move this copy to its owner's new device id, so its owner's changes are refused: ${errorMessage(error)}`,
          });
        }
      }
      if (failed) this.aliasedCopiesCarried = null;
    })();
    return this.aliasedCopiesCarried;
  }

  private loadPersistedPushedIds(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    try {
      const stored = this.readSyncMeta(PUSHED_MEMORY_IDS_META_KEY);
      if (stored === null) return;
      const parsed: unknown = JSON.parse(stored);
      // Older builds stored a plain id list; newer ones map id -> [version time, content digest].
      const entries: [unknown, unknown][] = Array.isArray(parsed)
        ? parsed.map((id) => [id, null])
        : isRecord(parsed)
          ? Object.entries(parsed)
          : [];
      for (const [id, version] of entries) {
        if (typeof id !== "string" || !id.trim()) continue;
        const [ts, digest] = Array.isArray(version) ? version : [];
        this.notePushed(id, {
          ts: typeof ts === "number" && Number.isFinite(ts) ? ts : 0,
          digest: typeof digest === "string" ? digest : "",
        });
      }
    } catch {
      // Ignore malformed persisted set and recover from syncEngine/current state.
    }
  }

  private notePushed(id: string, version: PushedVersion): void {
    const prev = this.pushedIds.get(id);
    if (!prev || version.ts >= prev.ts) this.pushedIds.set(id, version);
  }

  private seedPushedIdsFromEngine(): void {
    for (const rec of this.syncEngine.allRecords(false)) {
      if (rec.originNodeId === this.syncEngine.nodeId && rec.namespace === "memory") {
        this.notePushed(rec.key, { ts: rec.updatedAtMs, digest: pushedDigest(rec.value) });
      }
    }
  }

  private persistPushedIds(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    this.writeSyncMeta(
      PUSHED_MEMORY_IDS_META_KEY,
      JSON.stringify(
        Object.fromEntries([...this.pushedIds].map(([id, v]) => [id, [v.ts, v.digest]])),
      ),
    );
  }

  /** Public half of this device's sync identity; `nodeId` is the id used on the wire. */
  getIdentity(): Pick<
    UserSyncIdentity,
    "nodeId" | "ed25519PublicKeyPem" | "x25519PublicKeyPem" | "createdAt"
  > {
    return {
      nodeId: this.syncEngine.nodeId,
      ed25519PublicKeyPem: this.identity.ed25519PublicKeyPem,
      x25519PublicKeyPem: this.identity.x25519PublicKeyPem,
      createdAt: this.identity.createdAt,
    };
  }

  /**
   * X25519 + HKDF-SHA256 secret shared with one peer. With `peerNodeId` the HKDF salt also binds
   * both node ids, which is how pairwise sync keys are made.
   */
  derivePeerSyncSecret(peerX25519PublicKeyPem: string, peerNodeId?: string): Buffer {
    if (!peerNodeId) {
      return deriveSharedSecretFromX25519(
        this.identity.x25519PrivateKeyPem,
        peerX25519PublicKeyPem,
      );
    }
    const pair = [this.syncEngine.nodeId, peerNodeId].sort().join("|");
    return deriveSharedSecretFromX25519(
      this.identity.x25519PrivateKeyPem,
      peerX25519PublicKeyPem,
      `astranavi-sync-pairwise-v1|${pair}`,
    );
  }

  /** Devices pinned by the pairing flow. */
  listPinnedPeers(): readonly PinnedSyncPeer[] {
    return this.identity.pairedPeers.map((p) => ({ ...p }));
  }

  /** Ed25519 signature (base64) by this device's sync key, proving the pairing peer holds it. */
  signAsThisDevice(payload: Buffer): string {
    return cryptoSign(null, payload, createPrivateKey(this.identity.ed25519PrivateKeyPem)).toString(
      "base64",
    );
  }

  /**
   * Pins a paired device's keys inside the sealed identity. Refuses without an EncryptedStore so
   * pairing state never lands in a plaintext file, refuses an id not derived from the device's
   * own signing key, and never replaces a pin: a device already pinned under this id with other
   * keys must be unpaired first (`astra sync unpair <nodeId>`). Re-pinning identical keys only
   * refreshes the label. Returns true when the pin is new.
   */
  pinPeer(peer: PinnedSyncPeer): boolean {
    if (!this.encryptedStore) {
      throw new Error(
        "Pairing needs the encrypted store: pinned devices live in sync-identity.enc.",
      );
    }
    const clean = PinnedPeerSchema.parse(peer);
    if (clean.nodeId === this.syncEngine.nodeId) {
      throw new Error("A device cannot pair with itself (same sync node id).");
    }
    if (!nodeIdMatchesKey(clean.nodeId, clean.ed25519PublicKeyPem)) {
      throw new Error(`Device id "${clean.nodeId}" is not derived from its signing key.`);
    }
    const existing = this.identity.pairedPeers.find((p) => p.nodeId === clean.nodeId);
    if (
      existing &&
      !(
        sameKey(existing.ed25519PublicKeyPem, clean.ed25519PublicKeyPem) &&
        sameKey(existing.x25519PublicKeyPem, clean.x25519PublicKeyPem)
      )
    ) {
      throw new Error(
        `Device "${clean.nodeId}" is already paired with different keys; unpair it first.`,
      );
    }
    const others = this.identity.pairedPeers.filter((p) => p.nodeId !== clean.nodeId);
    if (others.length >= MAX_PAIRED_PEERS) {
      throw new Error(`Maximum of ${MAX_PAIRED_PEERS} paired devices reached.`);
    }
    const pin = existing ? { ...existing, label: clean.label } : clean;
    const next: UserSyncIdentity = { ...this.identity, pairedPeers: [...others, pin] };
    saveUserSyncIdentity(next, this.dataDir ?? undefined, this.encryptedStore);
    this.identity = next;
    this.pairwiseKeyCache.delete(clean.nodeId);
    return !existing;
  }

  /** Removes a pinned device. Returns true when one was pinned. */
  unpinPeer(peerNodeId: string): boolean {
    const others = this.identity.pairedPeers.filter((p) => p.nodeId !== peerNodeId);
    this.pairwiseKeyCache.delete(peerNodeId);
    if (others.length === this.identity.pairedPeers.length) return false;
    const next: UserSyncIdentity = { ...this.identity, pairedPeers: others };
    saveUserSyncIdentity(next, this.dataDir ?? undefined, this.encryptedStore);
    this.identity = next;
    return true;
  }

  /** Pinned Ed25519 key and pairwise AES key for a paired device, or null when not paired. */
  pairedPeerKeys(peerNodeId: string): PairedPeerKeys | null {
    const pin = this.identity.pairedPeers.find((p) => p.nodeId === peerNodeId);
    // Every envelope is checked against this key, so a sender id is honoured only for the key
    // it was derived from.
    if (!pin || !nodeIdMatchesKey(peerNodeId, pin.ed25519PublicKeyPem)) return null;
    let key = this.pairwiseKeyCache.get(peerNodeId);
    if (!key) {
      key = this.derivePeerSyncSecret(pin.x25519PublicKeyPem, peerNodeId);
      this.pairwiseKeyCache.set(peerNodeId, key);
    }
    return { ed25519PublicKeyPem: pin.ed25519PublicKeyPem, sharedKey: key };
  }

  revokeDevice(peerNodeId: string): boolean {
    const revoked = this.syncEngine.revokePeer(peerNodeId);
    this.unpinPeer(peerNodeId);
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      this.writeSyncMeta(`revoked:${peerNodeId}`, "true");
    }
    return revoked;
  }

  /** Pushes eligible local memory deltas and deletion tombstones into `PeerStateSyncEngine`. */
  async pushLocalChanges(): Promise<PushChangesResult> {
    await this.carryOverAliasedCopies();
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      this.loadPersistedPushedIds();
    }
    this.seedPushedIdsFromEngine();
    let exported = 0;
    let skipped = 0;
    let tombstones = 0;
    const failures: SyncRecordIssue[] = [];
    const ownTombstones = this.readOwnTombstones();

    const currentIds = new Set<string>();
    const allMemories = this.memoryStore.allHistory();

    for (const memory of allMemories) {
      try {
        const outcome = this.pushOneMemory(memory, currentIds, ownTombstones);
        if (outcome === "exported") exported += 1;
        else if (outcome === "withheld") skipped += 1;
      } catch (error) {
        // One memory that cannot be prepared must not stop the rest (and must not be tombstoned).
        currentIds.add(memory.id);
        skipped += 1;
        pushIssue(failures, {
          key: memory.id,
          originNodeId: this.syncEngine.nodeId,
          reason: errorMessage(error),
        });
      }
    }

    // Emit CRDT tombstones for previously exported memories that were forgotten locally
    for (const [prevId, lastPushed] of [...this.pushedIds]) {
      if (currentIds.has(prevId)) continue;
      // A forget must outrank the last version sent, even one stamped by a clock that ran ahead.
      const nowMs = Math.max(
        Date.now(),
        lastPushed.ts + 1,
        (this.syncEngine.get("memory", prevId)?.updatedAtMs ?? 0) + 1,
      );
      try {
        // Durable first: if this write fails, the id stays in pushedIds and is retried next push.
        if (this.store.isOpen) {
          this.writeTombstone(prevId, new Date(nowMs).toISOString(), this.syncEngine.nodeId);
        }
        this.syncEngine.delete(prevId, "memory", nowMs);
        this.pushedIds.delete(prevId);
        ownTombstones.set(prevId, nowMs);
        tombstones += 1;
      } catch (error) {
        pushIssue(failures, {
          key: prevId,
          originNodeId: this.syncEngine.nodeId,
          reason: `Forget not sent yet: ${errorMessage(error)}`,
        });
      }
    }

    // The CRDT lives in RAM, so re-announce every durable tombstone this device wrote: a forget
    // must still reach a peer that syncs after a restart, and must beat older copies of the record.
    for (const [id, deletedAtMs] of ownTombstones) {
      this.syncEngine.delete(id, "memory", deletedAtMs);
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
        try {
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
        } catch (error) {
          skipped += 1;
          pushIssue(failures, {
            key: `ep-${ep.id}`,
            originNodeId: this.syncEngine.nodeId,
            reason: errorMessage(error),
          });
        }
      }
    }

    return { exported, skipped, tombstones, failures };
  }

  /** Durable tombstones this device wrote for its own memories: id -> deleted-at (ms). */
  private readOwnTombstones(): Map<string, number> {
    const out = new Map<string, number>();
    if (!this.store.isOpen || !this.store.hasTable("sync_tombstones")) return out;
    const rows = this.store.all<{ id: string; meta: string }>(
      "SELECT id, meta FROM sync_tombstones WHERE namespace = 'memory' AND origin_node_id = ?",
      this.nodeKey(this.syncEngine.nodeId),
    );
    for (const row of rows) {
      const meta = openMeta(this.rowEnc(), "sync_tombstones", [row.id, "memory"], row.meta);
      const id = metaText(meta, "id");
      const ms = Date.parse(metaText(meta, "deletedAt") ?? "");
      if (id !== null && Number.isFinite(ms)) out.set(id, ms);
    }
    return out;
  }

  /**
   * Puts one local memory into the CRDT when it may leave this device: "withheld" when it is
   * untrusted, local-only, or excluded; "peer_copy" for another device's record (never re-sent).
   */
  private pushOneMemory(
    memory: Memory,
    currentIds: Set<string>,
    ownTombstones: Map<string, number>,
  ): "exported" | "withheld" | "peer_copy" {
    const prov = inferProvenanceClass(memory);
    if (prov === "peer_synced") {
      // Another device owns this record; never re-stamp it with this node's origin.
      currentIds.add(memory.id);
      return "peer_copy";
    }
    if (isUntrustedOrLocalOnlyMemory(memory)) return "withheld";
    if (this.exclusionPolicy?.isMemoryExcluded(memory)) return "withheld";

    currentIds.add(memory.id);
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
    const digest = pushedDigest(payload);
    const prev = this.pushedIds.get(memory.id);
    let tsMs: number;
    if (prev && prev.digest === digest) {
      // Unchanged since the last push: the same version, never re-stamped.
      tsMs = prev.ts;
    } else {
      // A new version is never dated ahead of now (it would outrank every later edit and
      // forget) and always outranks the version already sent, whatever the clocks said then.
      const nowMs = Date.now();
      const updatedMs = Date.parse(memory.updatedAt);
      tsMs = Math.max(
        Number.isFinite(updatedMs) ? Math.min(updatedMs, nowMs) : nowMs,
        (prev?.ts ?? -1) + 1,
        (this.syncEngine.get("memory", memory.id)?.updatedAtMs ?? -1) + 1,
      );
    }
    const tombstonedAt = ownTombstones.get(memory.id);
    if (tombstonedAt !== undefined) {
      // Withheld earlier (e.g. excluded, then the rule was lifted): the live record must outrank
      // its own tombstone or it would never reach peers again.
      tsMs = Math.max(tsMs, tombstonedAt + 1);
      ownTombstones.delete(memory.id);
      if (this.store.isOpen) {
        this.store.run(
          "DELETE FROM sync_tombstones WHERE id = ? AND namespace = 'memory' AND origin_node_id = ?",
          this.recordKeyOf(memory.id),
          this.nodeKey(this.syncEngine.nodeId),
        );
      }
    }
    this.syncEngine.put(memory.id, "memory", payload, tsMs);
    this.notePushed(memory.id, { ts: tsMs, digest });
    return "exported";
  }

  /**
   * Applies verified remote CRDT records into `MemoryStore` under ownership, poison, exclusion,
   * and provenance guards. Every record is judged on its own: one that is refused is skipped and
   * reported in `rejections`, and the records after it still apply.
   */
  async applyRemoteChanges(): Promise<ApplyRemoteChangesResult> {
    // The listener, the sync loop, and `sync.pull` can all call this; one run at a time keeps an
    // older run from finishing after a newer one and undoing what it applied.
    const run = this.applyQueue.then(() => this.applyRemoteChangesNow());
    this.applyQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async applyRemoteChangesNow(): Promise<ApplyRemoteChangesResult> {
    await this.carryOverAliasedCopies();
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
    }
    let applied = 0;
    let rejected = 0;
    const rejections: SyncRecordIssue[] = [];

    for (const rec of this.syncEngine.allRecords(true)) {
      if (rec.originNodeId === this.syncEngine.nodeId || rec.namespace !== "memory") continue;
      let outcome: ApplyOutcome;
      try {
        // Each version of a peer record is handled once. A copy this device forgot therefore
        // stays forgotten, and a tombstone keeps beating older copies after a restart.
        const lastSeen = this.lastAppliedVersion(rec.originNodeId, rec.key);
        if (lastSeen !== null && rec.updatedAtMs <= lastSeen) continue;
        outcome = this.checkRecordTime(rec) ?? (await this.applyOneRemoteMemory(rec));
        if (outcome.kind !== "rejected" || outcome.final) {
          this.markAppliedVersion(rec.originNodeId, rec.key, rec.updatedAtMs);
        }
      } catch (error) {
        // Contract refusals are final for this version; anything else (say a locked store) is
        // reported now and retried on the next round.
        outcome = {
          kind: "rejected",
          reason: errorMessage(error),
          final: error instanceof MemoryContractError,
        };
      }
      if (outcome.kind === "rejected") {
        rejected += 1;
        const issue = { key: rec.key, originNodeId: rec.originNodeId, reason: outcome.reason };
        pushIssue(rejections, issue);
        this.logRejection(issue);
      } else if (outcome.kind === "applied") {
        applied += 1;
      }
    }

    return { applied, rejected, rejections };
  }

  /**
   * A record whose time is no real date is refused for good. One dated more than five minutes
   * ahead waits, unapplied: recording its version would freeze every later version of it.
   */
  private checkRecordTime(rec: SyncRecord): ApplyOutcome | null {
    if (!Number.isFinite(rec.updatedAtMs) || Math.abs(rec.updatedAtMs) > MAX_DATE_MS) {
      return { kind: "rejected", reason: "Record time is not a valid date.", final: true };
    }
    if (rec.updatedAtMs > Date.now() + MAX_FUTURE_SKEW_MS) {
      return {
        kind: "rejected",
        reason: `Record is dated ${new Date(rec.updatedAtMs).toISOString()}, more than five minutes ahead; check that device's clock.`,
        final: false,
      };
    }
    return null;
  }

  /**
   * Takes back a forget of another device's record on this device, so its owner's latest version
   * applies again on the next sync. Returns false when that record was not forgotten here.
   */
  unforgetPeerRecord(originNodeId: string, key: string): boolean {
    const state = this.peerCopyState(originNodeId, key);
    // A copy forgotten since its owner last sent a version is still "held"; only the next
    // version would mark it suppressed.
    const forgotten =
      state === "suppressed" || (state === "held" && this.memoryStore.get(key) === undefined);
    if (!forgotten) return false;
    this.setPeerCopyState(originNodeId, key, null);
    if (this.store.isOpen && this.store.hasTable("sync_applied")) {
      this.store.run(
        "DELETE FROM sync_applied WHERE namespace = 'memory' AND origin_node_id = ? AND record_key = ?",
        this.nodeKey(originNodeId),
        this.recordKeyOf(key),
      );
    } else {
      this.appliedVersionsInMemory.delete(`${originNodeId}\u0000${key}`);
    }
    return true;
  }

  private peerCopyState(originNodeId: string, key: string): PeerCopyState | null {
    if (this.store.isOpen && this.store.hasTable("sync_peer_copies")) {
      return this.readPeerCopyState(this.nodeKey(originNodeId), this.recordKeyOf(key));
    }
    return this.peerCopiesInMemory.get(`${originNodeId}\u0000${key}`) ?? null;
  }

  private setPeerCopyState(originNodeId: string, key: string, state: PeerCopyState | null): void {
    if (this.store.isOpen && this.store.hasTable("sync_peer_copies")) {
      const nodeKey = this.nodeKey(originNodeId);
      const recordKey = this.recordKeyOf(key);
      if (state === null) {
        this.store.run(
          "DELETE FROM sync_peer_copies WHERE origin_node_id = ? AND record_key = ?",
          nodeKey,
          recordKey,
        );
      } else {
        this.store.run(
          "INSERT OR REPLACE INTO sync_peer_copies (origin_node_id, record_key, meta) VALUES (?, ?, ?)",
          nodeKey,
          recordKey,
          sealMeta(this.rowEnc(), "sync_peer_copies", [nodeKey, recordKey], {
            originNodeId,
            recordKey: key,
            state,
          }),
        );
      }
      return;
    }
    const mapKey = `${originNodeId}\u0000${key}`;
    if (state === null) this.peerCopiesInMemory.delete(mapKey);
    else this.peerCopiesInMemory.set(mapKey, state);
  }

  /** Adds to `recentRejections`; a record refused again (say each round) keeps one entry. */
  private logRejection(issue: SyncRecordIssue): void {
    const seen = this.recentRejectionsLog.findIndex(
      (r) => r.key === issue.key && r.originNodeId === issue.originNodeId,
    );
    if (seen >= 0) this.recentRejectionsLog.splice(seen, 1);
    this.recentRejectionsLog.push(issue);
    if (this.recentRejectionsLog.length > MAX_REPORTED_ISSUES) this.recentRejectionsLog.shift();
  }

  /** Peer records refused in recent rounds (up to 50), including ones applied by the listener. */
  recentRejections(): readonly SyncRecordIssue[] {
    return this.recentRejectionsLog.map((r) => ({ ...r }));
  }

  private lastAppliedVersion(originNodeId: string, key: string): number | null {
    if (this.store.isOpen && this.store.hasTable("sync_applied")) {
      return this.readAppliedVersion("memory", this.nodeKey(originNodeId), this.recordKeyOf(key));
    }
    return this.appliedVersionsInMemory.get(`${originNodeId}\u0000${key}`) ?? null;
  }

  /** Records the version as handled; the stored version only ever moves forward. */
  private markAppliedVersion(originNodeId: string, key: string, updatedAtMs: number): void {
    if (this.store.isOpen && this.store.hasTable("sync_applied")) {
      this.writeAppliedVersion("memory", originNodeId, this.recordKeyOf(key), key, updatedAtMs);
      return;
    }
    const mapKey = `${originNodeId}\u0000${key}`;
    const prev = this.appliedVersionsInMemory.get(mapKey);
    this.appliedVersionsInMemory.set(
      mapKey,
      prev === undefined ? updatedAtMs : Math.max(prev, updatedAtMs),
    );
  }

  /** Decides and applies one peer memory record (an upsert or a tombstone). */
  private async applyOneRemoteMemory(rec: SyncRecord): Promise<ApplyOutcome> {
    const reject = (reason: string): ApplyOutcome => ({ kind: "rejected", reason, final: true });
    const existing = this.memoryStore.get(rec.key);
    if (
      existing &&
      !(
        existing.provenanceClass === "peer_synced" && existing.syncOriginNodeId === rec.originNodeId
      )
    ) {
      return reject(
        `Peer "${rec.originNodeId}" does not own local memory "${rec.key}"; it can only change records it wrote.`,
      );
    }

    if (rec.deleted) {
      if (existing?.pinned === true) {
        return reject(`Kept "${rec.key}": it is pinned on this device.`);
      }
      // The owner forgot it too, so a forget made here no longer needs holding.
      this.setPeerCopyState(rec.originNodeId, rec.key, null);
      if (!existing) return { kind: "noop" };
      const forgotten = await this.memoryStore.forget(rec.key);
      if (!forgotten) return { kind: "noop" };
      if (this.store.isOpen) {
        this.writeTombstone(rec.key, new Date(rec.updatedAtMs).toISOString(), rec.originNodeId);
      }
      return { kind: "applied" };
    }

    // The user forgot this device's copy: no later version from its owner brings it back.
    const copyState = this.peerCopyState(rec.originNodeId, rec.key);
    if (copyState === "suppressed") return { kind: "noop" };
    if (copyState === "held" && !existing) {
      this.setPeerCopyState(rec.originNodeId, rec.key, "suppressed");
      return { kind: "noop" };
    }

    if (!isRecord(rec.value)) return reject("Record body is not an object.");
    const val = rec.value;
    if (val["id"] !== undefined && val["id"] !== rec.key) {
      return reject(
        `Record id mismatch: body names "${String(val["id"])}" but the signed key is "${rec.key}".`,
      );
    }
    const text = typeof val["text"] === "string" ? val["text"].trim() : "";
    const kindRaw = typeof val["kind"] === "string" ? val["kind"] : "fact";
    const kind: MemoryKind = (MEMORY_KINDS as readonly string[]).includes(kindRaw)
      ? (kindRaw as MemoryKind)
      : "fact";
    if (!text) return reject("Record has no text.");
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
      return reject("Record is marked untrusted, tainted, local-only, or connector-sourced.");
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
      return reject(`Suspected memory poisoning (${poison.category}).`);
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
      return reject("Record matches this device's exclusion rules.");
    }

    const nowIso = new Date(rec.updatedAtMs).toISOString();
    // Trust markers in the body (provenanceClass, pinned, source) are the sender's claims and are
    // ignored: an imported copy is always `peer_synced` / `imported`, owned by its sender, unpinned.
    const incomingMemory: Memory = {
      id: rec.key,
      kind,
      text,
      points,
      tags,
      createdAt: typeof val["createdAt"] === "string" ? val["createdAt"] : nowIso,
      updatedAt: typeof val["updatedAt"] === "string" ? val["updatedAt"] : nowIso,
      hits: typeof val["hits"] === "number" && Number.isFinite(val["hits"]) ? val["hits"] : 0,
      source: "imported",
      provenanceClass: "peer_synced",
      syncOriginNodeId: rec.originNodeId,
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
        typeof val["invalidatedByEpisodeId"] === "number" ? val["invalidatedByEpisodeId"] : null,
    };

    await this.memoryStore.applyExternalRecord(incomingMemory);
    this.setPeerCopyState(rec.originNodeId, rec.key, "held");
    return { kind: "applied" };
  }
}
