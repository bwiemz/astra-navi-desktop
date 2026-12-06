import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  X509Certificate,
} from "node:crypto";
import { existsSync, lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import type { A2aDisclosureMode, A2aTrustTier } from "./a2aPolicyEngine.ts";
import { validateA2aPeerUrl } from "./a2aTransport.ts";
import { readFileNoFollowSync, type EncryptedStore } from "./encryptedStore.ts";
import { certDerSha256 } from "./lanOffload.ts";
import { generateListenerToken } from "./listenerSecurity.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "./sealedSince.ts";
import { generateSelfSignedCertPem } from "./selfSignedCert.ts";

/** The one thing another person's agent may ask for: when this person is free or busy. */
export const A2A_FREE_BUSY_SKILL = "calendar.free_busy";
export const SUPPORTED_A2A_SKILLS: readonly string[] = [A2A_FREE_BUSY_SKILL];

/** Sealed with the daemon's EncryptedStore; top-level so key rotation re-seals them. */
export const A2A_IDENTITY_FILE = "a2a-identity.enc";
export const A2A_PEERS_FILE = "a2a-peers.enc";
/** Where earlier versions kept the TLS key in plain text. Migrated, then removed. */
const LEGACY_TLS_DIR = "a2a";

const MAX_PEERS = 32;
const NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENROLLABLE_TIERS: readonly A2aTrustTier[] = ["trusted", "household", "colleague", "limited"];
const ENROLLABLE_DISCLOSURE: readonly A2aDisclosureMode[] = ["free_busy_only", "full_calendar"];

export interface A2aLocalIdentity {
  nodeId: string;
  signingPublicKeyPem: string;
  signingPrivateKeyPem: string;
  tlsKeyPem: string;
  tlsCertPem: string;
  createdAt: string;
}

/** What one node hands another to be enrolled: public material only. */
export interface A2aPeerCard {
  nodeId: string;
  signingPublicKeyPem: string;
  tlsCertPem: string;
  url: string | null;
}

export interface A2aEnrolledPeer {
  peerId: string;
  label: string;
  url: string | null;
  signingPublicKeyPem: string;
  tlsCertPem: string;
  certSha256: string;
  /** Issued by this node to the peer; the peer presents it to this node's listener. */
  inboundToken: string;
  /** Issued by the peer to this node; sent only to that peer. */
  outboundToken: string | null;
  trustTier: A2aTrustTier;
  allowedSkills: string[];
  disclosureMode: A2aDisclosureMode;
  enrolledAt: string;
}

export interface A2aPeerSummary {
  peerId: string;
  label: string;
  url: string | null;
  certSha256: string;
  trustTier: A2aTrustTier;
  allowedSkills: string[];
  disclosureMode: A2aDisclosureMode;
  hasOutboundToken: boolean;
  enrolledAt: string;
}

export interface A2aEnrollRequest {
  card: unknown;
  label?: unknown;
  trustTier?: unknown;
  allowedSkills?: unknown;
  disclosureMode?: unknown;
  outboundToken?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function certSha256OfPem(certPem: string): string {
  return certDerSha256(new X509Certificate(certPem).raw);
}

function validateOutboundToken(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || raw.trim().length < 16 || raw.trim().length > 512) {
    throw new Error("outboundToken must be the 16-512 character token the peer issued to you.");
  }
  return raw.trim();
}

/** Reads a legacy plain-text file only when it is a regular file, never through a link. */
function readLegacyRegularFile(path: string): Buffer | null {
  if (!existsSync(path)) return null;
  const st = lstatSync(path);
  if (!st.isFile()) return null;
  // Opened without following a link, so one swapped in after the look is refused too.
  return readFileNoFollowSync(path);
}

/**
 * The A2A trust store: this node's identity (Ed25519 signing key and TLS key/certificate)
 * and the peers the user has enrolled (their pinned key and certificate, the token issued
 * to them, the token they issued back, and what they may ask). Everything is sealed with
 * the daemon's EncryptedStore; nothing secret is written in plain text.
 */
export class A2aTrustStore {
  private readonly encryptedStore: EncryptedStore;
  private readonly dataDir: string;
  private readonly now: () => Date;
  private identity: A2aLocalIdentity | null = null;
  private peers: Map<string, A2aEnrolledPeer> | null = null;

  constructor(options: { encryptedStore: EncryptedStore; dataDir: string; now?: () => Date }) {
    this.encryptedStore = options.encryptedStore;
    this.dataDir = options.dataDir;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Loads the sealed identity. On first use it adopts a TLS key left in plain text by an
   * earlier version when it is hers (and deletes that file), or creates a new identity.
   */
  loadIdentity(hosts: readonly string[] = []): A2aLocalIdentity {
    if (this.identity) return this.identity;
    if (existsSync(join(this.dataDir, A2A_IDENTITY_FILE))) {
      const parsed = JSON.parse(
        this.encryptedStore.readEncryptedSync(A2A_IDENTITY_FILE).toString("utf8"),
      ) as A2aLocalIdentity;
      this.identity = parsed;
      this.removeLegacyPlaintextTls(parsed);
      return parsed;
    }
    const signing = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const nodeId = `astra-${randomBytes(6).toString("hex")}`;
    const legacy = this.readLegacyPlaintextTls();
    const tls =
      legacy ??
      generateSelfSignedCertPem({
        commonName: nodeId,
        ipAddresses: [
          ...new Set(["127.0.0.1", ...hosts.filter((h) => isIP(h.replace(/^\[|\]$/g, "")))]),
        ],
        dnsNames: ["localhost"],
        days: 3650,
      });
    const identity: A2aLocalIdentity = {
      nodeId,
      signingPublicKeyPem: signing.publicKey,
      signingPrivateKeyPem: signing.privateKey,
      tlsKeyPem: tls.keyPem,
      tlsCertPem: tls.certPem,
      createdAt: this.now().toISOString(),
    };
    this.saveIdentity(identity);
    this.removeLegacyPlaintextTls(identity);
    return identity;
  }

  /** Replaces the identity's TLS key and certificate (for example ones the user supplied). */
  adoptTls(keyPem: string, certPem: string): void {
    const cert = new X509Certificate(certPem);
    if (!cert.checkPrivateKey(createPrivateKey(keyPem))) {
      throw new Error("The A2A TLS key does not match its certificate.");
    }
    const identity = this.loadIdentity();
    this.saveIdentity({ ...identity, tlsKeyPem: keyPem, tlsCertPem: certPem });
  }

  card(url: string | null): A2aPeerCard {
    const identity = this.loadIdentity();
    return {
      nodeId: identity.nodeId,
      signingPublicKeyPem: identity.signingPublicKeyPem,
      tlsCertPem: identity.tlsCertPem,
      url,
    };
  }

  certSha256(): string {
    return certSha256OfPem(this.loadIdentity().tlsCertPem);
  }

  listPeers(): A2aEnrolledPeer[] {
    return [...this.loadPeers().values()].map((p) => ({
      ...p,
      allowedSkills: [...p.allowedSkills],
    }));
  }

  getPeer(peerId: string): A2aEnrolledPeer | null {
    const peer = this.loadPeers().get(peerId);
    return peer ? { ...peer, allowedSkills: [...peer.allowedSkills] } : null;
  }

  summaries(): A2aPeerSummary[] {
    return this.listPeers().map((p) => ({
      peerId: p.peerId,
      label: p.label,
      url: p.url,
      certSha256: p.certSha256,
      trustTier: p.trustTier,
      allowedSkills: [...p.allowedSkills],
      disclosureMode: p.disclosureMode,
      hasOutboundToken: p.outboundToken !== null,
      enrolledAt: p.enrolledAt,
    }));
  }

  /**
   * Enrolls (or re-enrolls) a peer from its card. Returns the peer and the inbound token
   * issued to it, which is shown once so the user can hand it to the peer.
   */
  enroll(request: A2aEnrollRequest): { peer: A2aEnrolledPeer; inboundToken: string } {
    const card = asRecord(request.card);
    if (!card) throw new Error("Enrollment needs the peer's card.");
    const nodeId = typeof card["nodeId"] === "string" ? card["nodeId"].trim() : "";
    if (!NODE_ID_RE.test(nodeId)) throw new Error("The peer card has no valid nodeId.");
    if (nodeId === this.loadIdentity().nodeId) throw new Error("A node cannot enroll itself.");

    const signingPublicKeyPem =
      typeof card["signingPublicKeyPem"] === "string" ? card["signingPublicKeyPem"].trim() : "";
    let keyType: string | undefined;
    try {
      keyType = createPublicKey(signingPublicKeyPem).asymmetricKeyType;
    } catch {
      keyType = undefined;
    }
    if (keyType !== "ed25519") throw new Error("The peer card's signing key is not Ed25519.");

    const tlsCertPem = typeof card["tlsCertPem"] === "string" ? card["tlsCertPem"].trim() : "";
    let certSha256: string;
    try {
      certSha256 = certSha256OfPem(tlsCertPem);
    } catch {
      throw new Error("The peer card's TLS certificate cannot be read.");
    }

    const rawUrl = typeof card["url"] === "string" ? card["url"].trim() : "";
    let url: string | null = null;
    if (rawUrl) {
      const check = validateA2aPeerUrl(rawUrl);
      if (!check.ok) throw new Error(check.reason);
      url = check.url.toString().replace(/\/$/, "");
    }

    const trustTier = request.trustTier ?? "colleague";
    if (!ENROLLABLE_TIERS.includes(trustTier as A2aTrustTier)) {
      throw new Error(`trustTier must be one of ${ENROLLABLE_TIERS.join(", ")}.`);
    }
    const disclosureMode = request.disclosureMode ?? "free_busy_only";
    if (!ENROLLABLE_DISCLOSURE.includes(disclosureMode as A2aDisclosureMode)) {
      throw new Error(`disclosureMode must be one of ${ENROLLABLE_DISCLOSURE.join(", ")}.`);
    }
    const allowedSkills =
      request.allowedSkills === undefined ? [...SUPPORTED_A2A_SKILLS] : request.allowedSkills;
    if (
      !Array.isArray(allowedSkills) ||
      allowedSkills.length === 0 ||
      !allowedSkills.every((s) => typeof s === "string" && SUPPORTED_A2A_SKILLS.includes(s))
    ) {
      throw new Error(`allowedSkills may only list ${SUPPORTED_A2A_SKILLS.join(", ")}.`);
    }
    const label =
      typeof request.label === "string" && request.label.trim()
        ? request.label.trim().slice(0, 64)
        : nodeId;

    // Changed on a copy, so a failed sealed write leaves memory as it was on disk.
    const peers = new Map(this.loadPeers());
    const previous = peers.get(nodeId);
    if (!previous && peers.size >= MAX_PEERS) {
      throw new Error(`At most ${MAX_PEERS} A2A peers can be enrolled.`);
    }
    const inboundToken = generateListenerToken();
    const peer: A2aEnrolledPeer = {
      peerId: nodeId,
      label,
      url,
      signingPublicKeyPem,
      tlsCertPem,
      certSha256,
      inboundToken,
      // Re-enrolling without a token keeps the one the peer issued before.
      outboundToken:
        request.outboundToken === undefined && previous
          ? previous.outboundToken
          : validateOutboundToken(request.outboundToken),
      trustTier: trustTier as A2aTrustTier,
      allowedSkills: [...new Set(allowedSkills as string[])],
      disclosureMode: disclosureMode as A2aDisclosureMode,
      enrolledAt: this.now().toISOString(),
    };
    peers.set(nodeId, peer);
    this.savePeers(peers);
    return { peer: { ...peer }, inboundToken };
  }

  setOutboundToken(peerId: string, token: unknown): A2aEnrolledPeer {
    const peers = new Map(this.loadPeers());
    const peer = peers.get(peerId);
    if (!peer) throw new Error(`No enrolled A2A peer "${peerId}".`);
    const next = { ...peer, outboundToken: validateOutboundToken(token) };
    peers.set(peerId, next);
    this.savePeers(peers);
    return { ...next };
  }

  remove(peerId: string): boolean {
    const peers = new Map(this.loadPeers());
    const removed = peers.delete(peerId);
    if (removed) this.savePeers(peers);
    return removed;
  }

  private loadPeers(): Map<string, A2aEnrolledPeer> {
    if (this.peers) return this.peers;
    const peers = new Map<string, A2aEnrolledPeer>();
    if (existsSync(join(this.dataDir, A2A_PEERS_FILE))) {
      const parsed = JSON.parse(
        this.encryptedStore.readEncryptedSync(A2A_PEERS_FILE).toString("utf8"),
      ) as { peers?: A2aEnrolledPeer[] };
      for (const peer of parsed.peers ?? []) peers.set(peer.peerId, peer);
    }
    this.peers = peers;
    return peers;
  }

  private savePeers(peers: Map<string, A2aEnrolledPeer>): void {
    this.encryptedStore.writeEncryptedSync(
      A2A_PEERS_FILE,
      JSON.stringify({ version: 1, peers: [...peers.values()] }),
    );
    this.peers = peers;
  }

  private saveIdentity(identity: A2aLocalIdentity): void {
    this.encryptedStore.writeEncryptedSync(A2A_IDENTITY_FILE, JSON.stringify(identity));
    this.identity = identity;
  }

  /**
   * The TLS key and certificate an earlier version left in plain text, when both are hers
   * (`plainCopyIsHers`: left there when her data was first sealed, as they were then) and
   * match. When either is not hers, neither is taken: each that is not is left where it is,
   * unread, and named.
   */
  private readLegacyPlaintextTls(): { keyPem: string; certPem: string } | null {
    const dir = join(this.dataDir, LEGACY_TLS_DIR);
    const files = [join(dir, "key.pem"), join(dir, "cert.pem")];
    const found = files.map((file) => readLegacyRegularFile(file));
    let hers = true;
    files.forEach((file, i) => {
      const bytes = found[i] ?? null;
      if (bytes !== null && !plainCopyIsHers(this.encryptedStore, file, bytes)) {
        notePlainCopyLeft(this.encryptedStore, file);
        hers = false;
      }
    });
    const [key, cert] = found;
    if (!hers || !key || !cert) return null;
    const keyPem = key.toString("utf8");
    const certPem = cert.toString("utf8");
    try {
      if (!new X509Certificate(certPem).checkPrivateKey(createPrivateKey(keyPem))) return null;
    } catch {
      return null;
    }
    return { keyPem, certPem };
  }

  /**
   * Deletes the plain-text TLS key and certificate an earlier version left behind, when each
   * is hers or holds what the sealed identity holds; any other is left where it is, named.
   */
  private removeLegacyPlaintextTls(identity: A2aLocalIdentity): void {
    const dir = join(this.dataDir, LEGACY_TLS_DIR);
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return;
    for (const [name, same] of [
      ["key.pem", identity.tlsKeyPem],
      ["cert.pem", identity.tlsCertPem],
    ] as const) {
      const path = join(dir, name);
      const bytes = readLegacyRegularFile(path);
      if (bytes === null) continue;
      if (plainCopyIsHers(this.encryptedStore, path, bytes) || bytes.equals(Buffer.from(same))) {
        noteBroughtIn(this.encryptedStore, path);
        rmSync(path, { force: true });
      } else {
        notePlainCopyLeft(this.encryptedStore, path);
      }
    }
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  }
}
