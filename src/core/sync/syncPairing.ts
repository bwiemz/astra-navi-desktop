import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  randomInt,
  scrypt,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import type { ConfigStore } from "../config.ts";
import type { PeerStateSyncEngine } from "../peerSync.ts";
import { isPrivateLanHost } from "../workerMesh.ts";
import { nodeIdMatchesKey, SYNC_NODE_ID_RE, type MemorySyncBridge } from "./memorySyncBridge.ts";

/**
 * One-time-code pairing for E2E memory sync.
 *
 * 1. Device A (with its default-off `/sync` listener turned on) calls `begin()` and shows a
 *    12-character code (60 bits) that is valid for 5 minutes, for one use, and 5 wrong tries.
 * 2. Device B calls `join()` with A's address and the code. Both derive `K = scrypt(code)` and
 *    exchange their Ed25519 (signing) and X25519 (key agreement) public keys over
 *    `POST /sync/pair`, each message carrying `HMAC-SHA256(K, transcript)`. A answers only when
 *    B's MAC checks out, and B pins A only when A's MAC (over both identities and B's nonce)
 *    checks out, so a device on the network without the code can neither pair nor substitute
 *    its own keys. The exchange is plain HTTP, so scrypt makes guessing the code from a captured
 *    MAC far too slow to finish within the code's lifetime.
 * 3. A device's node id is derived from its Ed25519 key (`syncNodeIdForKey`), and each side also
 *    signs the transcript with that key. Even someone holding the code therefore cannot pair
 *    under an id that is not theirs. An id that is already paired is never re-pinned with other
 *    keys: the old device must be unpaired first.
 * 4. Each side pins the other's keys inside its sealed `sync-identity.enc` and lists it in
 *    `wave2.lanPeers`. Sync then uses a pairwise AES-256 key from X25519 + HKDF
 *    (`MemorySyncBridge.derivePeerSyncSecret`); nothing secret crosses the network.
 */

const PAIRING_CONTEXT = "astranavi-sync-pair-v1";
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32
const CODE_LENGTH = 12;
const DEFAULT_TTL_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const MAX_BODY_BYTES = 16 * 1024;
const SCRYPT_OPTIONS = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;

const PemSchema = z.string().min(1).max(2048);
const SignatureSchema = z.string().regex(/^[A-Za-z0-9+/=]{16,128}$/);

const PairRequestSchema = z.object({
  v: z.literal(1),
  nodeId: z.string().regex(SYNC_NODE_ID_RE),
  label: z.string().trim().min(1).max(80),
  ed25519PublicKeyPem: PemSchema,
  x25519PublicKeyPem: PemSchema,
  endpoint: z.string().max(240),
  nonce: z.string().regex(/^[A-Za-z0-9+/=]{16,64}$/),
  mac: z.string().regex(/^[0-9a-f]{64}$/),
  sig: SignatureSchema,
});
/** The body device B posts to `/sync/pair`. */
export type PairRequest = z.infer<typeof PairRequestSchema>;

const PairResponseSchema = z.object({
  v: z.literal(1),
  nodeId: z.string().regex(SYNC_NODE_ID_RE),
  label: z.string().trim().min(1).max(80),
  ed25519PublicKeyPem: PemSchema,
  x25519PublicKeyPem: PemSchema,
  mac: z.string().regex(/^[0-9a-f]{64}$/),
  sig: SignatureSchema,
});

interface PairingSession {
  codeKey: Buffer;
  expiresAtMs: number;
  attemptsLeft: number;
}

export interface SyncPairingDeps {
  /** Brings up the sync engine and bridge on demand (sync stays off until pairing is asked for). */
  ensureSync: () => { engine: PeerStateSyncEngine; bridge: MemorySyncBridge };
  config: ConfigStore;
  /** Base URL of this device's running `/sync` listener, or null while it is off. */
  listenerUrl: () => string | null;
  now?: () => number;
  ttlMs?: number;
}

export interface PairingCodeInfo {
  code: string;
  endpoint: string;
  nodeId: string;
  fingerprint: string;
  expiresAt: string;
}

export interface PairedDeviceInfo {
  nodeId: string;
  label: string;
  endpoint: string;
  fingerprint: string;
}

/** Short fingerprint of an Ed25519 public key, for showing on both screens. */
export function syncKeyFingerprint(pem: string): string {
  return createHash("sha256").update(pem.trim(), "utf8").digest("hex").slice(0, 16);
}

function normalizePairingCode(raw: string): string | null {
  const cleaned = raw.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (cleaned.length !== CODE_LENGTH) return null;
  for (const ch of cleaned) {
    if (!CODE_ALPHABET.includes(ch)) return null;
  }
  return cleaned;
}

function newPairingCode(): string {
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i += 1) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

function formatPairingCode(code: string): string {
  return code.match(/.{1,4}/g)?.join("-") ?? code;
}

function deriveCodeKey(code: string): Promise<Buffer> {
  return new Promise((resolveKey, rejectKey) => {
    scrypt(code, PAIRING_CONTEXT, 32, SCRYPT_OPTIONS, (err, key) => {
      if (err) rejectKey(err);
      else resolveKey(key);
    });
  });
}

function transcriptMac(key: Buffer, parts: readonly string[]): string {
  return createHmac("sha256", key)
    .update(JSON.stringify([PAIRING_CONTEXT, ...parts]), "utf8")
    .digest("hex");
}

function macMatches(expectedHex: string, givenHex: string): boolean {
  const a = Buffer.from(expectedHex, "hex");
  const b = Buffer.from(givenHex, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function isKeyOfType(pem: string, type: "ed25519" | "x25519"): boolean {
  try {
    return createPublicKey(pem).asymmetricKeyType === type;
  } catch {
    return false;
  }
}

/** What each side signs with its Ed25519 key: the same transcript its MAC covers. */
function signedTranscript(parts: readonly string[]): Buffer {
  return Buffer.from(JSON.stringify([PAIRING_CONTEXT, "signature", ...parts]), "utf8");
}

function signatureValid(
  ed25519PublicKeyPem: string,
  parts: readonly string[],
  sigB64: string,
): boolean {
  try {
    return cryptoVerify(
      null,
      signedTranscript(parts),
      createPublicKey(ed25519PublicKeyPem),
      Buffer.from(sigB64, "base64"),
    );
  } catch {
    return false;
  }
}

/**
 * Why a device's pairing identity cannot be accepted, or null when it can: its keys must be of
 * the right type, its id must be the one derived from its signing key, and its signature over
 * the transcript must prove it holds that key.
 */
function identityProblem(
  claimed: { nodeId: string; ed25519PublicKeyPem: string; x25519PublicKeyPem: string; sig: string },
  parts: readonly string[],
): string | null {
  if (
    !isKeyOfType(claimed.ed25519PublicKeyPem, "ed25519") ||
    !isKeyOfType(claimed.x25519PublicKeyPem, "x25519")
  ) {
    return "invalid public keys";
  }
  if (!nodeIdMatchesKey(claimed.nodeId, claimed.ed25519PublicKeyPem)) {
    return `device id "${claimed.nodeId}" is not derived from its signing key`;
  }
  if (!signatureValid(claimed.ed25519PublicKeyPem, parts, claimed.sig)) {
    return "the signature does not prove it holds that signing key";
  }
  return null;
}

/** `http(s)://host:port` for a private-LAN/loopback/Tailscale URL, else null. */
export function normalizeSyncEndpoint(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!isPrivateLanHost(host)) return null;
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `${url.protocol}//${url.hostname}:${port}`;
}

function requestParts(body: Omit<PairRequest, "mac" | "sig" | "v">): string[] {
  return [
    "request",
    body.nodeId,
    body.label,
    body.ed25519PublicKeyPem,
    body.x25519PublicKeyPem,
    body.endpoint,
    body.nonce,
  ];
}

function responseParts(
  responder: Omit<z.infer<typeof PairResponseSchema>, "mac" | "sig" | "v">,
  joiner: Pick<PairRequest, "nodeId" | "ed25519PublicKeyPem" | "x25519PublicKeyPem" | "nonce">,
): string[] {
  return [
    "response",
    responder.nodeId,
    responder.label,
    responder.ed25519PublicKeyPem,
    responder.x25519PublicKeyPem,
    joiner.nodeId,
    joiner.ed25519PublicKeyPem,
    joiner.x25519PublicKeyPem,
    joiner.nonce,
  ];
}

function postJson(
  endpoint: string,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<{ status: number; json: unknown }> {
  const url = new URL(path, endpoint);
  const payload = JSON.stringify(body);
  return new Promise((resolvePost, rejectPost) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_BODY_BYTES) {
            req.destroy(new Error("Pairing answer was too large."));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          let json: unknown = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            // Not JSON: leave json null so the caller reports the HTTP status instead.
          }
          resolvePost({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`Pairing request to ${url.host} timed out.`)));
    req.on("error", rejectPost);
    req.end(payload);
  });
}

/**
 * Builds the request device B posts to A's `/sync/pair`: its identity, a fresh nonce, the MAC
 * keyed by the code, and its signature. `sign` signs with the Ed25519 key the identity names.
 */
export async function buildPairRequest(input: {
  code: string;
  nodeId: string;
  label: string;
  ed25519PublicKeyPem: string;
  x25519PublicKeyPem: string;
  endpoint: string;
  sign: (payload: Buffer) => string;
}): Promise<{ request: PairRequest; codeKey: Buffer }> {
  const code = normalizePairingCode(input.code);
  if (!code) {
    throw new Error(`A pairing code is ${CODE_LENGTH} letters and digits (dashes optional).`);
  }
  const codeKey = await deriveCodeKey(code);
  const body = {
    nodeId: input.nodeId,
    label: input.label,
    ed25519PublicKeyPem: input.ed25519PublicKeyPem,
    x25519PublicKeyPem: input.x25519PublicKeyPem,
    endpoint: input.endpoint,
    nonce: randomBytes(24).toString("base64"),
  };
  const parts = requestParts(body);
  return {
    codeKey,
    request: {
      v: 1,
      ...body,
      mac: transcriptMac(codeKey, parts),
      sig: input.sign(signedTranscript(parts)),
    },
  };
}

function sameKey(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

/** Pairs this device with another for E2E memory sync using a short one-time code. */
export class SyncPairing {
  private session: PairingSession | null = null;
  private readonly deps: SyncPairingDeps;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(deps: SyncPairingDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
  }

  /** Device A: opens a pairing window and returns the code to show the user. */
  async begin(): Promise<PairingCodeInfo> {
    const endpoint = this.deps.listenerUrl();
    if (!endpoint) {
      throw new Error(
        "Turn on this device's /sync listener before pairing; the other device connects to it.",
      );
    }
    const { bridge } = this.deps.ensureSync();
    const me = this.ownIdentity(bridge);
    const code = newPairingCode();
    const codeKey = await deriveCodeKey(code);
    const expiresAtMs = this.now() + this.ttlMs;
    this.session = { codeKey, expiresAtMs, attemptsLeft: MAX_ATTEMPTS };
    return {
      code: formatPairingCode(code),
      endpoint,
      nodeId: me.nodeId,
      fingerprint: syncKeyFingerprint(me.ed25519PublicKeyPem),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  /** Closes an open pairing window. Returns true when one was open. */
  cancel(): boolean {
    const had = this.session !== null;
    this.session = null;
    return had;
  }

  /** True while a pairing code is waiting to be used. */
  isOpen(): boolean {
    if (this.session && this.now() > this.session.expiresAtMs) this.session = null;
    return this.session !== null;
  }

  /** Device A: serves `POST /sync/pair` on the `/sync` listener. */
  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sendJson = (status: number, body: unknown): void => {
      const payload = JSON.stringify(body);
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(payload);
    };
    if (req.method !== "POST") {
      sendJson(405, { ok: false, reason: "Use POST." });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        sendJson(413, { ok: false, reason: "Pairing request too large." });
        return;
      }
      chunks.push(buf);
    }
    if (!this.isOpen() || !this.session) {
      sendJson(404, { ok: false, reason: "No pairing is in progress on this device." });
      return;
    }
    const session = this.session;

    // Junk and malformed requests do not cost the user one of the code's tries; only a
    // well-formed request with a wrong code does.
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      sendJson(400, { ok: false, reason: "Invalid JSON body." });
      return;
    }
    const parsed = PairRequestSchema.safeParse(raw);
    if (!parsed.success) {
      sendJson(400, { ok: false, reason: "Malformed pairing request." });
      return;
    }
    const joiner = parsed.data;
    const parts = requestParts(joiner);
    if (!macMatches(transcriptMac(session.codeKey, parts), joiner.mac)) {
      session.attemptsLeft -= 1;
      if (session.attemptsLeft <= 0 && this.session === session) this.session = null;
      sendJson(403, { ok: false, reason: "Pairing code did not match." });
      return;
    }
    // The code is single-use from here on, whatever happens next.
    if (this.session === session) this.session = null;

    const { engine, bridge } = this.deps.ensureSync();
    const problem = identityProblem(joiner, parts);
    if (problem) {
      sendJson(400, { ok: false, reason: `Pairing refused: ${problem}; nothing was paired.` });
      return;
    }
    if (joiner.nodeId === engine.nodeId) {
      sendJson(409, { ok: false, reason: "That is this device's own sync identity." });
      return;
    }
    const conflict = this.conflictWithPaired(bridge, joiner);
    if (conflict) {
      sendJson(409, { ok: false, reason: conflict });
      return;
    }
    const pairedAt = new Date(this.now()).toISOString();
    let newPin = false;
    try {
      newPin = bridge.pinPeer({
        nodeId: joiner.nodeId,
        label: joiner.label,
        ed25519PublicKeyPem: joiner.ed25519PublicKeyPem,
        x25519PublicKeyPem: joiner.x25519PublicKeyPem,
        pairedAt,
      });
      await this.listPeer({
        id: joiner.nodeId,
        label: joiner.label,
        endpoint: joiner.endpoint ? (normalizeSyncEndpoint(joiner.endpoint) ?? "") : "",
        publicKeyPem: joiner.ed25519PublicKeyPem,
        pairedAt,
      });
      engine.trustPeer(joiner.nodeId, joiner.ed25519PublicKeyPem);
    } catch (error) {
      // Undo only what this attempt added; an identical earlier pin stays.
      if (newPin) bridge.unpinPeer(joiner.nodeId);
      sendJson(500, { ok: false, reason: error instanceof Error ? error.message : String(error) });
      return;
    }

    const me = bridge.getIdentity();
    const responder = {
      nodeId: me.nodeId,
      label: me.nodeId,
      ed25519PublicKeyPem: me.ed25519PublicKeyPem,
      x25519PublicKeyPem: me.x25519PublicKeyPem,
    };
    const answerParts = responseParts(responder, joiner);
    sendJson(200, {
      v: 1,
      ...responder,
      mac: transcriptMac(session.codeKey, answerParts),
      sig: bridge.signAsThisDevice(signedTranscript(answerParts)),
    });
  }

  /** Device B: sends this device's identity to A with the code and pins A once A proves the code. */
  async join(input: {
    endpoint: string;
    code: string;
    label?: string;
    timeoutMs?: number;
  }): Promise<PairedDeviceInfo> {
    const endpoint = normalizeSyncEndpoint(input.endpoint);
    if (!endpoint) {
      throw new Error(
        "Pairing address must be an http(s) URL on loopback, a private LAN, or Tailscale.",
      );
    }
    if (!normalizePairingCode(input.code)) {
      throw new Error(`A pairing code is ${CODE_LENGTH} letters and digits (dashes optional).`);
    }
    const { engine, bridge } = this.deps.ensureSync();
    const me = this.ownIdentity(bridge);
    const ownListener = this.deps.listenerUrl();
    const { request: body, codeKey } = await buildPairRequest({
      code: input.code,
      nodeId: me.nodeId,
      label: (input.label?.trim() || me.nodeId).slice(0, 80),
      ed25519PublicKeyPem: me.ed25519PublicKeyPem,
      x25519PublicKeyPem: me.x25519PublicKeyPem,
      endpoint: ownListener ? (normalizeSyncEndpoint(ownListener) ?? "") : "",
      sign: (payload) => bridge.signAsThisDevice(payload),
    });
    const answer = await postJson(endpoint, "/sync/pair", body, input.timeoutMs ?? 10_000);
    if (answer.status !== 200) {
      const reason =
        typeof answer.json === "object" &&
        answer.json !== null &&
        typeof (answer.json as { reason?: unknown }).reason === "string"
          ? (answer.json as { reason: string }).reason
          : `HTTP ${answer.status}`;
      throw new Error(`Pairing refused: ${reason}`);
    }
    const parsed = PairResponseSchema.safeParse(answer.json);
    if (!parsed.success) {
      throw new Error("Pairing answer was malformed; nothing was paired.");
    }
    const responder = parsed.data;
    const answerParts = responseParts(responder, body);
    if (!macMatches(transcriptMac(codeKey, answerParts), responder.mac)) {
      throw new Error("The other device did not prove it knows the code; nothing was paired.");
    }
    const problem = identityProblem(responder, answerParts);
    if (problem) {
      throw new Error(`Pairing refused: the other device's ${problem}; nothing was paired.`);
    }
    if (responder.nodeId === engine.nodeId) {
      throw new Error("That is this device's own sync identity; nothing was paired.");
    }
    const conflict = this.conflictWithPaired(bridge, responder);
    if (conflict) throw new Error(conflict);
    const pairedAt = new Date(this.now()).toISOString();
    const newPin = bridge.pinPeer({
      nodeId: responder.nodeId,
      label: responder.label,
      ed25519PublicKeyPem: responder.ed25519PublicKeyPem,
      x25519PublicKeyPem: responder.x25519PublicKeyPem,
      pairedAt,
    });
    try {
      await this.listPeer({
        id: responder.nodeId,
        label: responder.label,
        endpoint,
        publicKeyPem: responder.ed25519PublicKeyPem,
        pairedAt,
      });
    } catch (error) {
      if (newPin) bridge.unpinPeer(responder.nodeId);
      throw error;
    }
    engine.trustPeer(responder.nodeId, responder.ed25519PublicKeyPem);
    return {
      nodeId: responder.nodeId,
      label: responder.label,
      endpoint,
      fingerprint: syncKeyFingerprint(responder.ed25519PublicKeyPem),
    };
  }

  /** This device's public identity, refusing one whose id is not bound to its signing key. */
  private ownIdentity(bridge: MemorySyncBridge): ReturnType<MemorySyncBridge["getIdentity"]> {
    const me = bridge.getIdentity();
    if (!nodeIdMatchesKey(me.nodeId, me.ed25519PublicKeyPem)) {
      throw new Error(
        "This device's sync id is not derived from its signing key, so peers would refuse it.",
      );
    }
    return me;
  }

  /**
   * Refuses to re-pair an id that is already pinned or listed with other keys: replacing it would
   * hand that device's records, forgets, and ownership to whoever paired last.
   */
  private conflictWithPaired(
    bridge: MemorySyncBridge,
    peer: { nodeId: string; ed25519PublicKeyPem: string; x25519PublicKeyPem: string },
  ): string | null {
    const pinned = bridge.listPinnedPeers().find((p) => p.nodeId === peer.nodeId);
    const listed = this.deps.config.value.wave2.lanPeers.find((p) => p.id === peer.nodeId);
    const pinDiffers =
      pinned !== undefined &&
      !(
        sameKey(pinned.ed25519PublicKeyPem, peer.ed25519PublicKeyPem) &&
        sameKey(pinned.x25519PublicKeyPem, peer.x25519PublicKeyPem)
      );
    const listingDiffers =
      listed !== undefined && !sameKey(listed.publicKeyPem, peer.ed25519PublicKeyPem);
    if (!pinDiffers && !listingDiffers) return null;
    return `Device "${peer.nodeId}" is already paired with different keys; unpair it first (astra sync unpair ${peer.nodeId}).`;
  }

  /**
   * Adds the device's entry to `wave2.lanPeers` (what Settings and status list), or refreshes an
   * entry for the same key. Never swaps the key of an existing entry.
   */
  private async listPeer(entry: {
    id: string;
    label: string;
    endpoint: string;
    publicKeyPem: string;
    pairedAt: string;
  }): Promise<void> {
    const wave2 = this.deps.config.value.wave2;
    const existing = wave2.lanPeers.find((p) => p.id === entry.id);
    if (existing && !sameKey(existing.publicKeyPem, entry.publicKeyPem)) {
      throw new Error(
        `Device "${entry.id}" is already listed with a different key; unpair it first.`,
      );
    }
    const others = wave2.lanPeers.filter((p) => p.id !== entry.id);
    if (others.length >= 24) {
      throw new Error("Maximum of 24 paired devices reached.");
    }
    await this.deps.config.update({ wave2: { ...wave2, lanPeers: [...others, entry] } });
  }
}
