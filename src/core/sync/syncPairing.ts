import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  randomInt,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import type { ConfigStore } from "../config.ts";
import type { PeerStateSyncEngine } from "../peerSync.ts";
import { isPrivateLanHost } from "../workerMesh.ts";
import { SYNC_NODE_ID_RE, type MemorySyncBridge } from "./memorySyncBridge.ts";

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
 * 3. Each side pins the other's keys inside its sealed `sync-identity.enc` and lists it in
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

const PairRequestSchema = z.object({
  v: z.literal(1),
  nodeId: z.string().regex(SYNC_NODE_ID_RE),
  label: z.string().trim().min(1).max(80),
  ed25519PublicKeyPem: PemSchema,
  x25519PublicKeyPem: PemSchema,
  endpoint: z.string().max(240),
  nonce: z.string().regex(/^[A-Za-z0-9+/=]{16,64}$/),
  mac: z.string().regex(/^[0-9a-f]{64}$/),
});

const PairResponseSchema = z.object({
  v: z.literal(1),
  nodeId: z.string().regex(SYNC_NODE_ID_RE),
  label: z.string().trim().min(1).max(80),
  ed25519PublicKeyPem: PemSchema,
  x25519PublicKeyPem: PemSchema,
  mac: z.string().regex(/^[0-9a-f]{64}$/),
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

function requestParts(body: Omit<z.infer<typeof PairRequestSchema>, "mac" | "v">): string[] {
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
  responder: Omit<z.infer<typeof PairResponseSchema>, "mac" | "v">,
  joiner: Pick<
    z.infer<typeof PairRequestSchema>,
    "nodeId" | "ed25519PublicKeyPem" | "x25519PublicKeyPem" | "nonce"
  >,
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
    const code = newPairingCode();
    const codeKey = await deriveCodeKey(code);
    const expiresAtMs = this.now() + this.ttlMs;
    this.session = { codeKey, expiresAtMs, attemptsLeft: MAX_ATTEMPTS };
    const me = bridge.getIdentity();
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
    const failAttempt = (status: number, reason: string): void => {
      session.attemptsLeft -= 1;
      if (session.attemptsLeft <= 0 && this.session === session) this.session = null;
      sendJson(status, { ok: false, reason });
    };

    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      failAttempt(400, "Invalid JSON body.");
      return;
    }
    const parsed = PairRequestSchema.safeParse(raw);
    if (!parsed.success) {
      failAttempt(400, "Malformed pairing request.");
      return;
    }
    const joiner = parsed.data;
    if (!macMatches(transcriptMac(session.codeKey, requestParts(joiner)), joiner.mac)) {
      failAttempt(403, "Pairing code did not match.");
      return;
    }
    if (
      !isKeyOfType(joiner.ed25519PublicKeyPem, "ed25519") ||
      !isKeyOfType(joiner.x25519PublicKeyPem, "x25519")
    ) {
      failAttempt(400, "Pairing request carried invalid public keys.");
      return;
    }

    const { engine, bridge } = this.deps.ensureSync();
    if (joiner.nodeId === engine.nodeId) {
      failAttempt(409, "Both devices use the same sync node id; they cannot be told apart.");
      return;
    }
    // The code is single-use from here on, whatever happens next.
    this.session = null;
    const pairedAt = new Date(this.now()).toISOString();
    try {
      bridge.pinPeer({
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
      bridge.unpinPeer(joiner.nodeId);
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
    sendJson(200, {
      v: 1,
      ...responder,
      mac: transcriptMac(session.codeKey, responseParts(responder, joiner)),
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
    const code = normalizePairingCode(input.code);
    if (!code) {
      throw new Error(`A pairing code is ${CODE_LENGTH} letters and digits (dashes optional).`);
    }
    const { engine, bridge } = this.deps.ensureSync();
    const codeKey = await deriveCodeKey(code);
    const me = bridge.getIdentity();
    const ownListener = this.deps.listenerUrl();
    const body = {
      nodeId: me.nodeId,
      label: (input.label?.trim() || me.nodeId).slice(0, 80),
      ed25519PublicKeyPem: me.ed25519PublicKeyPem,
      x25519PublicKeyPem: me.x25519PublicKeyPem,
      endpoint: ownListener ? (normalizeSyncEndpoint(ownListener) ?? "") : "",
      nonce: randomBytes(24).toString("base64"),
    };
    const answer = await postJson(
      endpoint,
      "/sync/pair",
      { v: 1, ...body, mac: transcriptMac(codeKey, requestParts(body)) },
      input.timeoutMs ?? 10_000,
    );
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
    if (!macMatches(transcriptMac(codeKey, responseParts(responder, body)), responder.mac)) {
      throw new Error("The other device did not prove it knows the code; nothing was paired.");
    }
    if (
      !isKeyOfType(responder.ed25519PublicKeyPem, "ed25519") ||
      !isKeyOfType(responder.x25519PublicKeyPem, "x25519")
    ) {
      throw new Error("The other device sent invalid public keys; nothing was paired.");
    }
    if (responder.nodeId === engine.nodeId) {
      throw new Error("Both devices use the same sync node id; they cannot be told apart.");
    }
    const pairedAt = new Date(this.now()).toISOString();
    bridge.pinPeer({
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
      bridge.unpinPeer(responder.nodeId);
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

  /** Adds or replaces the device's entry in `wave2.lanPeers` (what Settings and status list). */
  private async listPeer(entry: {
    id: string;
    label: string;
    endpoint: string;
    publicKeyPem: string;
    pairedAt: string;
  }): Promise<void> {
    const wave2 = this.deps.config.value.wave2;
    const others = wave2.lanPeers.filter((p) => p.id !== entry.id);
    if (others.length >= 24) {
      throw new Error("Maximum of 24 paired devices reached.");
    }
    await this.deps.config.update({ wave2: { ...wave2, lanPeers: [...others, entry] } });
  }
}
