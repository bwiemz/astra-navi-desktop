import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import type { TLSSocket } from "node:tls";
import type { HouseholdIsolationManager } from "../household.ts";
import { hearOutRequestBody } from "../listenerSecurity.ts";
import type { PinnedMissionView } from "../missionPlan.ts";
import { isPrivateIpv4 } from "../permissions.ts";
import {
  COMPANION_PROTOCOL_VERSION,
  MIN_COMPANION_PROTOCOL_VERSION,
} from "../stationVoiceStream.ts";
import { parseIpv6Groups } from "../workerMesh.ts";
import {
  HEAR_OUT_MAX_BYTES,
  HEAR_OUT_MAX_MS,
  MAX_BODY_BYTES,
  MAX_JSON_DEPTH,
  MAX_NAME_CHARS,
  type CompanionMeshStatus,
  type CompanionMeshTransport,
  type CompanionRequestContext,
  type PairedDevice,
  type StationEvent,
  type StoredDevice,
} from "./types.ts";

export function exceedsJsonDepth(value: unknown, limit = MAX_JSON_DEPTH, depth = 0): boolean {
  if (depth > limit) return true;
  if (Array.isArray(value)) {
    return value.some((item) => exceedsJsonDepth(item, limit, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    return Object.values(value as Record<string, unknown>).some((v) =>
      exceedsJsonDepth(v, limit, depth + 1),
    );
  }
  return false;
}

/** What would help, for the device to act on: a name and password on the PC, a sign-in, and so on. */
export type RefusalNeed =
  | "account"
  | "sign-in"
  | "password"
  | "fresh-biometric"
  /** Another code than the one that was typed. */
  | "code"
  /** The watch has to ask once more. */
  | "ask"
  /** The model that turns speech into words, which only the PC's owner lets her download. */
  | "speech-model";

/** A refusal with the status it is answered with. Its message is shown on the device. */
export class Refusal extends Error {
  readonly status: number;
  /**
   * What the device has to do first, for the page to show the right thing: set an
   * account at the PC, sign in, type the password, or complete fresh biometric step-up.
   */
  readonly need: RefusalNeed | null;
  readonly extra?: Record<string, unknown>;

  constructor(
    status: number,
    message: string,
    need: RefusalNeed | null = null,
    extra?: Record<string, unknown>,
  ) {
    super(message);
    this.status = status;
    this.need = need;
    this.extra = extra;
  }
}

/** Counts how often something happened lately, per key: the basis of every limit here. */
export class Tally {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly hits = new Map<string, number[]>();

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  private recent(key: string, now: number): number[] {
    const kept = (this.hits.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (kept.length > 0) this.hits.set(key, kept);
    else this.hits.delete(key);
    return kept;
  }

  /** True once the limit has been reached for this key. */
  over(key: string, now: number): boolean {
    return this.recent(key, now).length >= this.limit;
  }

  add(key: string, now: number): void {
    const kept = this.recent(key, now);
    kept.push(now);
    this.hits.set(key, kept);
    // Many different keys (addresses) must not make this grow without end.
    if (this.hits.size > 500) {
      for (const other of [...this.hits.keys()]) this.recent(other, now);
    }
  }
}

const MESSAGE_ID = /^[\w-]{8,64}$/;

/**
 * The last `limit` messages, by the id their sender gave them. A sender that did not hear the
 * answer sends its message again, maybe by another route or through another device: such a one is
 * not taken a second time, and is told what came of the first.
 */
export class Taken<T> {
  private readonly limit: number;
  private readonly byId = new Map<string, Promise<T>>();

  constructor(limit: number) {
    this.limit = limit;
  }

  /**
   * `take` ends when the message is taken, and throws when it is not: then it may come again. A
   * copy that comes meanwhile waits for that, and is taken itself when nothing came of the first.
   */
  async once(id: unknown, take: () => Promise<T>): Promise<T> {
    if (typeof id !== "string" || !MESSAGE_ID.test(id)) return take();
    for (let known = this.byId.get(id); known; known = this.byId.get(id)) {
      try {
        return await known;
      } catch {
        // Not taken, and no longer kept.
      }
    }
    const taking = take();
    this.byId.set(id, taking);
    taking.catch(() => {
      if (this.byId.get(id) === taking) this.byId.delete(id);
    });
    for (const oldest of this.byId.keys()) {
      if (this.byId.size <= this.limit) break;
      this.byId.delete(oldest);
    }
    return taking;
  }
}

/** The plain IPv4 address inside the form a connection reports ("::ffff:192.168.1.5"), or the address as it is. */
export function plainAddress(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return mapped?.[1] ?? address;
}

/**
 * True for a caller on this computer or on the local network: the only ones she answers.
 * Allows loopback (127.0.0.0/8, ::1), RFC 1918 private IPv4 (10/8, 172.16/12, 192.168/16),
 * RFC 6598 CGNAT / Tailscale IPv4 (100.64/10), and RFC 4193 ULA IPv6 (fc00::/7, including
 * Tailscale IPv6 fd7a:115c:a1e0::/48). Strictly rejects IPv4 link-local/metadata (169.254/16),
 * IPv6 link-local (fe80::/10), multicast (ff00::/8), and all public addresses.
 */
export function isAllowedClient(address: string | undefined): boolean {
  if (!address) return false;
  const trimmed = address.trim();
  if (!trimmed) return false;
  if (trimmed === "::1") return true;
  const plain = plainAddress(trimmed);
  const family = isIP(plain);
  if (family === 4) {
    if (!isPrivateIpv4(plain)) return false;
    const [a, b] = plain.split(".").map(Number);
    if (a === undefined || b === undefined) return false;
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) // private VPN meshes hand out these
    );
  }
  if (family === 6) {
    const groups = parseIpv6Groups(plain);
    if (!groups) return false;
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
    if (
      g0 === 0 &&
      g1 === 0 &&
      g2 === 0 &&
      g3 === 0 &&
      g4 === 0 &&
      g5 === 0 &&
      g6 === 0 &&
      g7 === 1
    ) {
      return true;
    }
    return (g0 & 0xfe00) === 0xfc00;
  }
  return false;
}

const TAILSCALE_MAGICDNS_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/i;
const WIREGUARD_IFACE_NAME_RE = /^(?:wg\d*|wireguard[\w-]*)$/i;

function isTailscaleCgnatIp(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const parts = ip.split(".").map(Number);
  const a = parts[0];
  const b = parts[1];
  return a === 100 && b !== undefined && b >= 64 && b <= 127;
}

function isTailscaleIpv6(ip: string): boolean {
  const clean = ip.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (isIP(clean) !== 6) return false;
  const groups = parseIpv6Groups(clean);
  return (
    groups !== null &&
    groups[0] === 0xfd7a &&
    groups[1] === 0x115c &&
    groups[2] === 0xa1e0
  );
}

function isTailscaleMeshIp(ip: string): boolean {
  return isTailscaleCgnatIp(ip) || isTailscaleIpv6(ip);
}

function isLoopbackIp(ip: string): boolean {
  if (ip === "::1") return true;
  const family = isIP(ip);
  if (family === 4) return ip.startsWith("127.");
  if (family === 6) {
    const groups = parseIpv6Groups(ip);
    return (
      groups !== null &&
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 1
    );
  }
  return false;
}

function isWireGuardLocalAddress(ip: string): boolean {
  if (!ip) return false;
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (!WIREGUARD_IFACE_NAME_RE.test(name)) continue;
    for (const entry of entries ?? []) {
      if (!entry.internal && plainAddress(entry.address) === ip) return true;
    }
  }
  return false;
}

export function classifyCompanionTransport(
  context?: CompanionRequestContext,
  wireguardIps?: ReadonlySet<string>,
): CompanionMeshTransport {
  const rawHost = context?.hostHeader?.trim() ?? "";
  const hostName = rawHost.startsWith("[")
    ? rawHost.slice(1, rawHost.indexOf("]") === -1 ? undefined : rawHost.indexOf("]")).toLowerCase()
    : rawHost.replace(/:\d{1,5}$/, "").replace(/\.$/, "").toLowerCase();
  const caller = context?.callerAddress ? plainAddress(context.callerAddress) : "";
  const local = context?.localAddress ? plainAddress(context.localAddress) : "";
  const isWg = (ip: string): boolean =>
    Boolean(ip) && (wireguardIps ? wireguardIps.has(ip) : isWireGuardLocalAddress(ip));

  if (isWg(local) || isWg(caller) || isWg(hostName)) {
    return "wireguard";
  }
  if (
    (hostName && (TAILSCALE_MAGICDNS_RE.test(hostName) || isTailscaleMeshIp(hostName))) ||
    (caller && isTailscaleMeshIp(caller)) ||
    (local && isTailscaleMeshIp(local))
  ) {
    return "tailscale";
  }
  if (!caller || isLoopbackIp(caller)) {
    if (
      hostName &&
      isIP(hostName) !== 0 &&
      !isLoopbackIp(hostName) &&
      isAllowedClient(hostName)
    ) {
      return "lan";
    }
    return "loopback";
  }
  return "lan";
}

/**
 * True when the request names this station by a bare address ("192.168.1.5:47821"),
 * localhost, or a valid Tailscale MagicDNS hostname (`*.ts.net`, already gated by
 * `isAllowedClient` private/CGNAT socket check). A page elsewhere that has pointed its
 * own name at this computer is turned away.
 */
export function namesAnAddress(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.startsWith("[")
    ? host.slice(1, host.indexOf("]") === -1 ? undefined : host.indexOf("]"))
    : host.replace(/:\d{1,5}$/, "");
  return name === "localhost" || isIP(name) !== 0 || TAILSCALE_MAGICDNS_RE.test(name);
}

/** A device's name as it will be shown: one short line with nothing invisible in it. */
export function tidyDeviceName(raw: unknown): string {
  const name = (typeof raw === "string" ? raw : "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME_CHARS)
    .trim();
  return name || "A device";
}

export function hashOf(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

/** This machine's addresses on the local network. */
export function privateAddresses(): string[] {
  const found: string[] = [];
  for (const group of Object.values(networkInterfaces())) {
    for (const entry of group ?? []) {
      if (entry.family === "IPv4" && !entry.internal && isAllowedClient(entry.address)) {
        found.push(entry.address);
      }
    }
  }
  return found;
}

export function isStoredDevice(value: unknown): value is StoredDevice {
  if (typeof value !== "object" || value === null) return false;
  const device = value as Record<string, unknown>;
  const roleOk =
    device["role"] === undefined || device["role"] === "owner" || device["role"] === "member";
  const certOk =
    device["certSha256"] === undefined ||
    (typeof device["certSha256"] === "string" && /^[0-9a-f]{64}$/i.test(device["certSha256"]));
  const userOk = device["userId"] === undefined || typeof device["userId"] === "string";
  return (
    typeof device["id"] === "string" &&
    typeof device["name"] === "string" &&
    typeof device["pairedAt"] === "string" &&
    (device["lastSeenAt"] === null || typeof device["lastSeenAt"] === "string") &&
    typeof device["tokenHash"] === "string" &&
    /^[0-9a-f]{64}$/.test(device["tokenHash"]) &&
    roleOk &&
    certOk &&
    userOk
  );
}

export function publicView(device: StoredDevice): PairedDevice {
  return {
    id: device.id,
    name: device.name,
    pairedAt: device.pairedAt,
    lastSeenAt: device.lastSeenAt,
    ...(device.certSha256 !== undefined ? { certSha256: device.certSha256 } : {}),
    ...(device.role !== undefined ? { role: device.role } : {}),
    ...(device.userId !== undefined ? { userId: device.userId } : {}),
  };
}

/** The session a request names, in a header of its own beside the device's token. */
export function sessionIn(request: IncomingMessage): string | undefined {
  const given = request.headers["x-session"];
  return typeof given === "string" && /^[A-Za-z0-9_-]{40,50}$/.test(given) ? given : undefined;
}

export const PLAIN_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
} as const;

export function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  close = false,
): void {
  if (response.headersSent) return;
  response.writeHead(status, {
    ...PLAIN_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    ...(close ? { Connection: "close" } : {}),
  });
  response.end(JSON.stringify(body));
}

/** Reads a small JSON body up to `maxBytes`. Anything larger than the cap, or not JSON, is refused. */
export function readJsonWithLimit(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const kind = (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (kind !== "application/json") {
    return Promise.reject(new Refusal(415, "Send this as JSON."));
  }
  if (Number(request.headers["content-length"] ?? 0) > maxBytes) {
    return Promise.reject(new Refusal(413, "That is too long."));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (refusal: Refusal): void => {
      if (settled) return;
      settled = true;
      reject(refusal);
    };
    request.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        request.pause();
        fail(new Refusal(413, "That is too long."));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
      } catch {
        reject(new Refusal(400, "That was not readable."));
      }
    });
    request.on("error", () => fail(new Refusal(400, "The message did not arrive whole.")));
    request.on("close", () => fail(new Refusal(400, "The message did not arrive whole.")));
  });
}

export function readJson(request: IncomingMessage): Promise<unknown> {
  return readJsonWithLimit(request, MAX_BODY_BYTES);
}

/**
 * Answers a request that was refused or failed. The rest of its body is heard out first
 * (see `hearOutRequestBody`); when it could not all be, the answer says the connection
 * closes, and it is closed once the answer is out.
 */
export async function answerFailure(
  request: IncomingMessage,
  response: ServerResponse,
  error: unknown,
): Promise<void> {
  const refusal = error instanceof Refusal ? error : null;
  if (!refusal) console.warn("[station] a request failed:", error);
  const whole = await hearOutRequestBody(request, HEAR_OUT_MAX_BYTES, HEAR_OUT_MAX_MS);
  const status = refusal?.status ?? 500;
  sendJson(
    response,
    status,
    refusal
      ? {
          ...(refusal.extra ?? {}),
          error: refusal.message,
          ...(refusal.need ? { need: refusal.need } : {}),
        }
      : { error: "Something went wrong on the PC." },
    // A body that was too long is not taken on this connection again either way.
    !whole || status === 413,
  );
  if (!whole) response.on("finish", () => request.socket.destroy());
}

/** Reads a raw binary upload up to `maxBytes`. Refuses larger payloads with 413. */
export function readBinary(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  if (Number(request.headers["content-length"] ?? 0) > maxBytes) {
    return Promise.reject(new Refusal(413, "That voice clip is too long."));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (refusal: Refusal): void => {
      if (settled) return;
      settled = true;
      reject(refusal);
    };
    request.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        request.pause();
        fail(new Refusal(413, "That voice clip is too long."));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    request.on("error", () => fail(new Refusal(400, "The voice note did not arrive whole.")));
    request.on("close", () => fail(new Refusal(400, "The voice note did not arrive whole.")));
  });
}

export function field(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null
    ? (body as Record<string, unknown>)[key]
    : undefined;
}

export function enforceMinCompanionProtocolVersion(request: IncomingMessage): void {
  const raw = request.headers["x-companion-protocol-version"];
  if (raw === undefined) return;
  const text = Array.isArray(raw) ? (raw[0] ?? "") : raw;
  const trimmed = text.trim();
  if (!trimmed) return;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < MIN_COMPANION_PROTOCOL_VERSION) {
    throw new Refusal(426, "Companion protocol version below minimum supported.", null, {
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      minCompanionProtocolVersion: MIN_COMPANION_PROTOCOL_VERSION,
    });
  }
}

export function verifyDeviceClientCert(
  socket: unknown,
  device: StoredDevice,
  address: string,
  now: number,
  failedAuth: Tally,
): void {
  if (!device.certSha256) return;
  const maybeTls = socket as Partial<TLSSocket>;
  const peerCert =
    typeof maybeTls.getPeerCertificate === "function"
      ? maybeTls.getPeerCertificate(false)
      : undefined;
  const rawCert =
    peerCert && Buffer.isBuffer(peerCert.raw) && peerCert.raw.byteLength > 0
      ? peerCert.raw
      : null;
  const expectedBuf = /^[0-9a-f]{64}$/i.test(device.certSha256)
    ? Buffer.from(device.certSha256, "hex")
    : Buffer.alloc(0);
  const actualBuf = rawCert ? createHash("sha256").update(rawCert).digest() : Buffer.alloc(0);
  if (
    expectedBuf.length !== 32 ||
    actualBuf.length !== expectedBuf.length ||
    !timingSafeEqual(actualBuf, expectedBuf)
  ) {
    failedAuth.add(address, now);
    throw new Refusal(401, "Device certificate pin mismatch.");
  }
}

export function isOwnerDeviceForHousehold(
  device: StoredDevice,
  household?: HouseholdIsolationManager,
): boolean {
  if (!household?.enabled) {
    return device.role !== "member";
  }
  const profile =
    household.resolveDeviceUser(device.id) ??
    (device.role
      ? {
          userId: device.userId ?? device.id,
          displayName: device.name,
          role: device.role,
          deviceIds: [device.id],
          memoryNamespace: device.userId ?? device.id,
          calendarIds: [],
        }
      : null);
  const decision = household.authorizeAction(profile, { tool: "start_mission" });
  return decision.allowed && profile?.role === "owner";
}

export function requireOwnerRoleForHousehold(
  device: StoredDevice,
  household?: HouseholdIsolationManager,
): void {
  if (!household?.enabled) {
    if (device.role === "member") {
      throw new Refusal(403, "Only the machine owner may perform this action.");
    }
    return;
  }
  const profile =
    household.resolveDeviceUser(device.id) ??
    (device.role
      ? {
          userId: device.userId ?? device.id,
          displayName: device.name,
          role: device.role,
          deviceIds: [device.id],
          memoryNamespace: device.userId ?? device.id,
          calendarIds: [],
        }
      : null);
  const decision = household.authorizeAction(profile, { tool: "start_mission" });
  if (!decision.allowed || profile?.role !== "owner") {
    throw new Refusal(403, decision.reason ?? "Only the machine owner may perform this action.");
  }
}

export function isMoodStreamEvent(event: StationEvent): boolean {
  return (
    event.type === "mood" ||
    event.type === "status" ||
    event.type === "dnd" ||
    event.type === "presence" ||
    event.type === "phone-notification" ||
    event.type === "welcome-back" ||
    event.type === "approval" ||
    event.type === "approval-gone" ||
    event.type === "notification-dismissed" ||
    event.type === "pinned-mission" ||
    event.type === "mission-inbox" ||
    event.type === "handoff-ready" ||
    event.type === "thread-mirror"
  );
}

export function redactPinnedMissionForRole(
  mission: PinnedMissionView | null,
  isOwner: boolean,
): PinnedMissionView | null {
  if (!mission || isOwner) return mission;
  return {
    ...mission,
    steps: mission.steps.map((step) => {
      if (!("pendingRecovery" in step) || step.pendingRecovery === undefined) return step;
      const safeStep = { ...step };
      delete safeStep.pendingRecovery;
      return safeStep;
    }),
  };
}

export function buildMeshStatusHelper(
  fingerprint: string | null,
  running: boolean,
  context?: CompanionRequestContext,
): CompanionMeshStatus {
  const transport = classifyCompanionTransport(context);
  const fp64 = fingerprint ? fingerprint.replaceAll(":", "").trim().toUpperCase() : "";
  const validFp64 = /^[0-9A-F]{64}$/.test(fp64) ? fp64 : null;
  const pinnedFingerprintDisplay = validFp64
    ? `${validFp64.slice(0, 12)}…${validFp64.slice(-12)}`
    : null;
  const tlsEncrypted = context?.tlsEncrypted ?? running;
  const transportLabel =
    transport === "tailscale"
      ? "Pinned Tailscale Mesh"
      : transport === "wireguard"
        ? "Pinned WireGuard Tunnel"
        : transport === "lan"
          ? "Pinned Local LAN"
          : "Local Loopback (TLS)";
  return {
    transport,
    transportLabel,
    pinnedFingerprintDisplay,
    fingerprintLength: validFp64 ? 64 : 0,
    tlsPinVerified: Boolean(validFp64 && tlsEncrypted),
    deviceCertPinned: Boolean(context?.clientCertPinned),
    privateMeshActive: transport === "tailscale" || transport === "wireguard",
    zeroRawSubnetTrust: true,
  };
}
