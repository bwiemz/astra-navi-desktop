import {
  createCipheriv,
  createDecipheriv,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { sanitizeHandoff } from "./continuity.ts";
import { hidePrivateKeyBlocks } from "./secrets.ts";
import { isPrivateLanHost } from "./workerMesh.ts";

/**
 * Encrypted Peer-to-Peer LAN State Sync Engine (Tier 10 §5).
 *
 * Synchronizes sanitized session handoffs, user preferences, and pinned state records
 * across paired LAN/Tailscale Astra Navi nodes using:
 * - Deterministic Last-Write-Wins (LWW) CRDT merge (timestamp + originNodeId tiebreak)
 * - Encrypt-then-sign envelopes (AES-256-GCM confidentiality + Ed25519 authenticity)
 * - Strict loopback/RFC1918/CGNAT LAN host gating (`isPrivateLanHost`)
 * - Secret & raw-dump scrubbing (`sanitizeHandoff` + secret redaction)
 */

export interface SyncRecord {
  key: string;
  namespace: string;
  value: unknown;
  updatedAtMs: number;
  originNodeId: string;
  deleted: boolean;
}

export interface EncryptedSyncEnvelope {
  /** 1 = group key shared by every node; 2 = pairwise key addressed to one paired device. */
  version: 1 | 2;
  senderNodeId: string;
  /** Version 2 only: the one paired device whose pairwise key sealed this envelope. */
  recipientNodeId?: string;
  sentAtMs: number;
  ivB64: string;
  tagB64: string;
  ciphertextB64: string;
  sigB64: string;
}

export interface PeerNodeKeypair {
  nodeId: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

/** Keys pinned for one paired device: its Ed25519 signing key and the pairwise AES-256 key. */
export interface PairedPeerKeys {
  ed25519PublicKeyPem: string;
  sharedKey: Uint8Array;
}

export interface PeerSyncOptions {
  nodeId: string;
  /**
   * Group mode: one 256-bit key shared by every node (version-1 envelopes). Leave unset when
   * `pairedPeerKeys` is given.
   */
  sharedSecret?: Uint8Array;
  /**
   * Pairwise mode: returns the pinned Ed25519 key and the X25519-derived pairwise key for a
   * paired device, or null when that device is not paired. Envelopes are then addressed to
   * one recipient (version 2) and only that device can open them.
   */
  pairedPeerKeys?: (peerNodeId: string) => PairedPeerKeys | null;
  privateKeyPem: string;
  publicKeyPem: string;
  trustedPeers?: Record<string, string>;
  now?: () => number;
  maxClockSkewMs?: number;
}

const DEFAULT_MAX_SKEW_MS = 5 * 60_000;
const MAX_HTTP_BODY_BYTES = 512 * 1024;

/** Redacts common API tokens, bearer credentials, and private key markers before peer sync. */
export function scrubSecretsForSync(text: string): string {
  const scrubbed = text
    .replace(/\bsk-(?:live-|proj-)?[A-Za-z0-9_-]{12,}\b/g, "[redacted-secret]")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "[redacted-secret]")
    .replace(/\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{16,}\b/g, "[redacted-secret]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[redacted-aws-key]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi, "Bearer [redacted-token]")
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{12,}\b/gi, "Basic [redacted-token]")
    .replace(
      /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|password)\s*[:=]\s*["']?)[^\s"',}]{8,}(["']?)/gi,
      "$1[redacted-secret]$2",
    );
  // In one pass: a pattern that looks for an end line from every header grows with the square
  // of a text holding many headers with no end. A key cut off before its end goes too.
  return hidePrivateKeyBlocks(scrubbed, "[redacted-key]");
}

/** Generates an Ed25519 node signing identity for encrypted LAN P2P sync. */
export function generatePeerKeypair(nodeId: string): PeerNodeKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    nodeId,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function envelopeAad(
  envelope: Pick<
    EncryptedSyncEnvelope,
    "version" | "senderNodeId" | "recipientNodeId" | "sentAtMs"
  >,
): Buffer {
  if (envelope.version === 2) {
    return Buffer.from(
      `astranavi-sync:2:${envelope.senderNodeId}:${envelope.recipientNodeId ?? ""}:${envelope.sentAtMs}`,
      "utf8",
    );
  }
  return Buffer.from(`astranavi-sync:${envelope.version}:${envelope.senderNodeId}:${envelope.sentAtMs}`, "utf8");
}

function canonicalSignPayload(
  envelope: Omit<EncryptedSyncEnvelope, "sigB64">,
): Buffer {
  return Buffer.from(
    [
      String(envelope.version),
      envelope.senderNodeId,
      ...(envelope.version === 2 ? [envelope.recipientNodeId ?? ""] : []),
      String(envelope.sentAtMs),
      envelope.ivB64,
      envelope.tagB64,
      envelope.ciphertextB64,
    ].join("|"),
    "utf8",
  );
}

/**
 * Namespaces whose records belong to the device that wrote them. Their CRDT slot is keyed by
 * origin as well as key, so a peer's record can never take the slot of another device's record
 * (it can only ever replace its own).
 */
const OWNED_NAMESPACES: ReadonlySet<string> = new Set(["memory", "episode"]);

function recordStorageKey(namespace: string, key: string, originNodeId: string): string {
  return OWNED_NAMESPACES.has(namespace)
    ? `${namespace}\u0000${originNodeId}\u0000${key}`
    : `${namespace}\u0000${key}`;
}

function isValidSyncRecord(item: unknown): item is SyncRecord {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const r = item as Record<string, unknown>;
  return (
    typeof r["key"] === "string" &&
    r["key"].length > 0 &&
    r["key"].length <= 160 &&
    typeof r["namespace"] === "string" &&
    r["namespace"].length <= 80 &&
    typeof r["updatedAtMs"] === "number" &&
    Number.isFinite(r["updatedAtMs"]) &&
    typeof r["originNodeId"] === "string" &&
    r["originNodeId"].length > 0 &&
    typeof r["deleted"] === "boolean"
  );
}

export class PeerStateSyncEngine {
  readonly nodeId: string;
  readonly publicKeyPem: string;
  private readonly sharedKey: Buffer | null;
  private readonly pairedPeerKeys: ((peerNodeId: string) => PairedPeerKeys | null) | null;
  private readonly privateKeyPem: string;
  private readonly trustedPeers = new Map<string, string>();
  private readonly revokedPeers = new Set<string>();
  private readonly records = new Map<string, SyncRecord>();
  private readonly seenEnvelopeNonces = new Map<string, number>();
  private readonly now: () => number;
  private readonly maxClockSkewMs: number;
  private inFlightBeforeExport: Promise<void> | null = null;

  constructor(options: PeerSyncOptions) {
    if (options.pairedPeerKeys) {
      if (options.sharedSecret !== undefined) {
        throw new Error(
          "PeerStateSyncEngine takes either a sharedSecret or pairedPeerKeys, not both.",
        );
      }
      this.sharedKey = null;
      this.pairedPeerKeys = options.pairedPeerKeys;
    } else {
      if (options.sharedSecret?.length !== 32) {
        throw new Error("PeerStateSyncEngine requires a 32-byte (256-bit) sharedSecret.");
      }
      this.sharedKey = Buffer.from(options.sharedSecret);
      this.pairedPeerKeys = null;
    }
    this.nodeId = options.nodeId;
    this.privateKeyPem = options.privateKeyPem;
    this.publicKeyPem = options.publicKeyPem;
    this.now = options.now ?? (() => Date.now());
    this.maxClockSkewMs = options.maxClockSkewMs ?? DEFAULT_MAX_SKEW_MS;
    this.trustedPeers.set(this.nodeId, this.publicKeyPem);
    for (const [peerId, pem] of Object.entries(options.trustedPeers ?? {})) {
      this.trustedPeers.set(peerId, pem);
    }
  }

  trustPeer(peerNodeId: string, publicKeyPem: string): void {
    this.revokedPeers.delete(peerNodeId);
    this.trustedPeers.set(peerNodeId, publicKeyPem);
  }

  /** Revokes a previously trusted peer device and invalidates its cached envelope nonces. */
  revokePeer(peerNodeId: string): boolean {
    const clean = peerNodeId.trim();
    if (!clean || clean === this.nodeId) return false;
    const existed = this.trustedPeers.delete(clean);
    this.revokedPeers.add(clean);
    for (const nonceKey of this.seenEnvelopeNonces.keys()) {
      if (nonceKey.startsWith(`${clean}:`)) {
        this.seenEnvelopeNonces.delete(nonceKey);
      }
    }
    return existed || this.revokedPeers.has(clean);
  }

  isPeerTrusted(peerNodeId: string): boolean {
    if (this.revokedPeers.has(peerNodeId)) return false;
    if (this.pairedPeerKeys) return this.pairedPeerKeys(peerNodeId) !== null;
    return this.trustedPeers.has(peerNodeId);
  }

  /** True when envelopes use per-device pairwise keys (version 2) instead of a group key. */
  get isPairwise(): boolean {
    return this.pairedPeerKeys !== null;
  }

  /** Resolves the signing key and AES key used with `peerNodeId`, or a refusal reason. */
  private keysFor(peerNodeId: string): { pub: string; key: Buffer } | { refused: string } {
    if (this.pairedPeerKeys) {
      const pinned = this.pairedPeerKeys(peerNodeId);
      if (!pinned) return { refused: `Sync peer "${peerNodeId}" is not paired with this device.` };
      if (pinned.sharedKey.length !== 32) {
        return { refused: `Pairwise key for "${peerNodeId}" is not 256 bits.` };
      }
      return { pub: pinned.ed25519PublicKeyPem, key: Buffer.from(pinned.sharedKey) };
    }
    const pub = this.trustedPeers.get(peerNodeId);
    if (!pub || !this.sharedKey) return { refused: `Untrusted sync sender "${peerNodeId}".` };
    return { pub, key: this.sharedKey };
  }

  put(key: string, namespace: string, value: unknown, updatedAtMs = this.now()): SyncRecord {
    const rec: SyncRecord = {
      key: key.slice(0, 160),
      namespace: namespace.slice(0, 80),
      value,
      updatedAtMs,
      originNodeId: this.nodeId,
      deleted: false,
    };
    this.mergeRecords([rec]);
    return rec;
  }

  delete(key: string, namespace: string, updatedAtMs = this.now()): SyncRecord {
    const rec: SyncRecord = {
      key: key.slice(0, 160),
      namespace: namespace.slice(0, 80),
      value: null,
      updatedAtMs,
      originNodeId: this.nodeId,
      deleted: true,
    };
    this.mergeRecords([rec]);
    return rec;
  }

  /** Reads one live record; in device-owned namespaces it reads `originNodeId`'s (default: this node's). */
  get(namespace: string, key: string, originNodeId: string = this.nodeId): SyncRecord | null {
    const rec = this.records.get(recordStorageKey(namespace, key, originNodeId));
    return rec && !rec.deleted ? rec : null;
  }

  allRecords(includeDeleted = true): SyncRecord[] {
    const out = [...this.records.values()];
    return includeDeleted ? out : out.filter((r) => !r.deleted);
  }

  /** Merges incoming LWW CRDT records deterministically. Returns count of newly accepted records. */
  mergeRecords(incoming: readonly SyncRecord[]): number {
    let applied = 0;
    for (const next of incoming) {
      if (!isValidSyncRecord(next)) continue;
      const sk = recordStorageKey(next.namespace, next.key, next.originNodeId);
      const current = this.records.get(sk);
      const shouldTake =
        !current ||
        next.updatedAtMs > current.updatedAtMs ||
        (next.updatedAtMs === current.updatedAtMs &&
          next.originNodeId.localeCompare(current.originNodeId) > 0);
      if (shouldTake) {
        this.records.set(sk, {
          key: next.key,
          namespace: next.namespace,
          value: next.deleted ? null : next.value,
          updatedAtMs: next.updatedAtMs,
          originNodeId: next.originNodeId,
          deleted: next.deleted,
        });
        applied += 1;
      }
    }
    return applied;
  }

  /** Exports sanitized session handoff data stripped of forbidden desktop dumps and secrets. */
  exportSanitizedHandoff(rawHandoff: Record<string, unknown>, handoffId = "latest"): SyncRecord {
    const cleaned = sanitizeHandoff(rawHandoff);
    const scrubbed = scrubSecretsForSync(cleaned.summary);
    return this.put(
      `handoff:${handoffId}`,
      "handoff",
      {
        summary: scrubbed,
        ...(cleaned.missionId ? { missionId: cleaned.missionId } : {}),
      },
      this.now(),
    );
  }

  /**
   * Encrypts (AES-256-GCM) and signs (Ed25519) records into an authenticated LAN envelope.
   * Without `subset` it carries only records this node originated: a receiver accepts a record
   * only from the device that wrote it, so relaying another device's records would be refused.
   * In pairwise mode `recipientNodeId` is required and only that paired device can open it.
   */
  exportEncryptedEnvelope(
    subset?: readonly SyncRecord[],
    options: { recipientNodeId?: string } = {},
  ): EncryptedSyncEnvelope {
    const payloadRecords = subset
      ? [...subset]
      : this.allRecords(true).filter((r) => r.originNodeId === this.nodeId);
    let key: Buffer;
    let recipientNodeId: string | undefined;
    if (this.pairedPeerKeys) {
      recipientNodeId = options.recipientNodeId?.trim();
      if (!recipientNodeId) {
        throw new Error("Pairwise sync envelopes must name the paired recipient device.");
      }
      if (this.revokedPeers.has(recipientNodeId)) {
        throw new Error(`Sync peer "${recipientNodeId}" has been revoked.`);
      }
      const keys = this.keysFor(recipientNodeId);
      if ("refused" in keys) throw new Error(keys.refused);
      key = keys.key;
    } else if (this.sharedKey) {
      key = this.sharedKey;
    } else {
      throw new Error("PeerStateSyncEngine has no sync key.");
    }
    const sentAtMs = this.now();
    const iv = randomBytes(12);
    const unsignedMeta: Pick<
      EncryptedSyncEnvelope,
      "version" | "senderNodeId" | "recipientNodeId" | "sentAtMs"
    > = recipientNodeId
      ? { version: 2, senderNodeId: this.nodeId, recipientNodeId, sentAtMs }
      : { version: 1, senderNodeId: this.nodeId, sentAtMs };
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(envelopeAad(unsignedMeta));
    const plaintext = Buffer.from(JSON.stringify(payloadRecords), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    const bodyForSig: Omit<EncryptedSyncEnvelope, "sigB64"> = {
      ...unsignedMeta,
      ivB64: iv.toString("base64"),
      tagB64: tag.toString("base64"),
      ciphertextB64: ciphertext.toString("base64"),
    };
    const signature = sign(null, canonicalSignPayload(bodyForSig), this.privateKeyPem);
    return {
      ...bodyForSig,
      sigB64: signature.toString("base64"),
    };
  }

  /**
   * Verifies Ed25519 signature, clock window, and AES-GCM tag, then merges LWW records.
   * Records claiming an origin other than the authenticated sender are dropped and counted in
   * `rejectedRecords`: a device can only deliver records it wrote itself.
   */
  importEncryptedEnvelope(envelope: EncryptedSyncEnvelope): {
    ok: boolean;
    applied: number;
    records: SyncRecord[];
    rejectedRecords: number;
    reason?: string;
  } {
    const refuse = (
      reason: string,
    ): { ok: false; applied: 0; records: SyncRecord[]; rejectedRecords: 0; reason: string } => ({
      ok: false,
      applied: 0,
      records: [],
      rejectedRecords: 0,
      reason,
    });
    const expectedVersion = this.pairedPeerKeys ? 2 : 1;
    if (envelope.version !== expectedVersion) {
      return refuse(
        this.pairedPeerKeys
          ? "This device only accepts pairwise (version 2) sync envelopes from paired devices."
          : "Unsupported sync envelope version.",
      );
    }
    if (envelope.version === 2 && envelope.recipientNodeId !== this.nodeId) {
      return refuse("Sync envelope is addressed to a different device.");
    }
    if (this.revokedPeers.has(envelope.senderNodeId)) {
      return refuse(`Sync peer "${envelope.senderNodeId}" has been revoked.`);
    }
    const keys = this.keysFor(envelope.senderNodeId);
    if ("refused" in keys) {
      return refuse(keys.refused);
    }
    const skew = Math.abs(this.now() - envelope.sentAtMs);
    if (!Number.isFinite(skew) || skew > this.maxClockSkewMs) {
      return refuse(`Envelope timestamp outside allowed skew window (${skew}ms).`);
    }

    let sigOk: boolean;
    try {
      const unsigned: Omit<EncryptedSyncEnvelope, "sigB64"> = {
        version: envelope.version,
        senderNodeId: envelope.senderNodeId,
        ...(envelope.version === 2 ? { recipientNodeId: envelope.recipientNodeId } : {}),
        sentAtMs: envelope.sentAtMs,
        ivB64: envelope.ivB64,
        tagB64: envelope.tagB64,
        ciphertextB64: envelope.ciphertextB64,
      };
      sigOk = verify(
        null,
        canonicalSignPayload(unsigned),
        keys.pub,
        Buffer.from(envelope.sigB64, "base64"),
      );
    } catch {
      sigOk = false;
    }
    if (!sigOk) {
      return refuse("Invalid Ed25519 envelope signature.");
    }

    const cutoffMs = this.now() - this.maxClockSkewMs;
    for (const [k, seenAtMs] of this.seenEnvelopeNonces.entries()) {
      if (seenAtMs < cutoffMs) this.seenEnvelopeNonces.delete(k);
    }
    const nonceKey = `${envelope.senderNodeId}:${envelope.ivB64}:${envelope.tagB64}`;
    if (this.seenEnvelopeNonces.has(nonceKey)) {
      return refuse("Replayed sync envelope rejected.");
    }

    try {
      const iv = Buffer.from(envelope.ivB64, "base64");
      const tag = Buffer.from(envelope.tagB64, "base64");
      if (iv.length !== 12 || tag.length !== 16) {
        return refuse("Invalid AES-GCM IV or tag length.");
      }
      const ciphertext = Buffer.from(envelope.ciphertextB64, "base64");
      const decipher = createDecipheriv("aes-256-gcm", keys.key, iv);
      decipher.setAAD(envelopeAad(envelope));
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
        "utf8",
      );
      const parsed: unknown = JSON.parse(decrypted);
      if (!Array.isArray(parsed)) {
        return refuse("Decrypted sync payload is not an array.");
      }
      this.seenEnvelopeNonces.set(nonceKey, envelope.sentAtMs);
      while (this.seenEnvelopeNonces.size > 4096) {
        const oldest = this.seenEnvelopeNonces.keys().next().value;
        if (oldest !== undefined) this.seenEnvelopeNonces.delete(oldest);
        else break;
      }
      const valid = parsed.filter(
        (item): item is SyncRecord =>
          isValidSyncRecord(item) && item.originNodeId === envelope.senderNodeId,
      );
      const applied = this.mergeRecords(valid);
      return { ok: true, applied, records: valid, rejectedRecords: parsed.length - valid.length };
    } catch {
      return refuse("AES-256-GCM authentication or decryption failed.");
    }
  }

  private async runBeforeExport(hook?: () => Promise<void> | void): Promise<void> {
    if (!hook) return;
    if (!this.inFlightBeforeExport) {
      const pending = Promise.resolve()
        .then(() => hook())
        .finally(() => {
          if (this.inFlightBeforeExport === pending) {
            this.inFlightBeforeExport = null;
          }
        });
      this.inFlightBeforeExport = pending;
    }
    await this.inFlightBeforeExport;
  }

  /** Handles HTTP LAN peer sync endpoints (`/sync/state`, `/sync/merge`). */
  async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    hooks?: {
      beforeExport?: () => Promise<void> | void;
      onMerged?: (applied: number, senderNodeId: string) => Promise<void> | void;
    },
  ): Promise<void> {
    const sendJson = (status: number, body: unknown): void => {
      const payload = JSON.stringify(body);
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(payload);
    };

    if (req.method === "GET" && req.url === "/sync/state") {
      if (this.pairedPeerKeys) {
        // Pairwise envelopes are addressed to an authenticated sender; there is no anonymous export.
        sendJson(404, { ok: false, reason: "Not found." });
        return;
      }
      await this.runBeforeExport(hooks?.beforeExport);
      sendJson(200, { ok: true, nodeId: this.nodeId, envelope: this.exportEncryptedEnvelope() });
      return;
    }

    if (req.method === "POST" && req.url === "/sync/merge") {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_HTTP_BODY_BYTES) {
          sendJson(413, { ok: false, reason: "Sync payload exceeded 512 KiB limit." });
          return;
        }
        chunks.push(buf);
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          envelope?: EncryptedSyncEnvelope;
        };
        if (!parsed.envelope) {
          sendJson(400, { ok: false, reason: "Missing `envelope` object." });
          return;
        }
        const imported = this.importEncryptedEnvelope(parsed.envelope);
        if (!imported.ok) {
          sendJson(403, { ok: false, reason: imported.reason ?? "Rejected sync envelope." });
          return;
        }
        await hooks?.beforeExport?.();
        await hooks?.onMerged?.(imported.applied, parsed.envelope.senderNodeId);
        sendJson(200, {
          ok: true,
          nodeId: this.nodeId,
          applied: imported.applied,
          count: this.records.size,
          responseEnvelope: this.exportEncryptedEnvelope(undefined, {
            recipientNodeId: parsed.envelope.senderNodeId,
          }),
        });
      } catch {
        sendJson(400, { ok: false, reason: "Invalid JSON body." });
      }
      return;
    }

    sendJson(404, { ok: false, reason: "Not found." });
  }
}

/** Exchanging encrypted CRDT state strictly with a private-LAN / loopback / Tailscale peer. */
export async function syncWithLanPeer(options: {
  engine: PeerStateSyncEngine;
  host: string;
  port: number;
  /** The paired device expected at host:port. Required when the engine is in pairwise mode. */
  peerNodeId?: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; appliedFromPeer: number; totalLocal: number; statusCode?: number; reason?: string }> {
  const host = options.host.trim();
  if (!isPrivateLanHost(host)) {
    throw new Error(`Refused sync target "${host}": only private LAN / loopback / Tailscale hosts are permitted.`);
  }
  const envelope = options.engine.exportEncryptedEnvelope(
    undefined,
    options.peerNodeId ? { recipientNodeId: options.peerNodeId } : {},
  );
  const body = JSON.stringify({ envelope });
  const timeoutMs = options.timeoutMs ?? 6_000;

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: host,
        port: options.port,
        path: "/sync/merge",
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            const data = JSON.parse(raw) as {
              ok?: boolean;
              reason?: string;
              responseEnvelope?: EncryptedSyncEnvelope;
            };
            if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300 || !data.ok) {
              resolve({
                ok: false,
                appliedFromPeer: 0,
                totalLocal: options.engine.allRecords(true).length,
                ...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
                reason: data.reason ?? `HTTP ${res.statusCode ?? 0}`,
              });
              return;
            }
            let appliedFromPeer = 0;
            if (data.responseEnvelope) {
              if (options.peerNodeId && data.responseEnvelope.senderNodeId !== options.peerNodeId) {
                resolve({
                  ok: false,
                  appliedFromPeer: 0,
                  totalLocal: options.engine.allRecords(true).length,
                  statusCode: res.statusCode,
                  reason: `Answer came from "${data.responseEnvelope.senderNodeId}", not the paired device "${options.peerNodeId}".`,
                });
                return;
              }
              const resImport = options.engine.importEncryptedEnvelope(data.responseEnvelope);
              if (!resImport.ok) {
                resolve({
                  ok: false,
                  appliedFromPeer: 0,
                  totalLocal: options.engine.allRecords(true).length,
                  statusCode: res.statusCode,
                  reason: resImport.reason ?? "Invalid response envelope.",
                });
                return;
              }
              appliedFromPeer = resImport.applied;
            }
            resolve({
              ok: true,
              appliedFromPeer,
              totalLocal: options.engine.allRecords(true).length,
              statusCode: res.statusCode,
            });
          } catch {
            resolve({
              ok: false,
              appliedFromPeer: 0,
              totalLocal: options.engine.allRecords(true).length,
              ...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
              reason: "Malformed JSON response from peer.",
            });
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Sync request to ${host}:${options.port} timed out.`));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}
