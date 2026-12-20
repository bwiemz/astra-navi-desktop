import type {
  ClientNode as MatterClientNode,
  Environment as MatterEnvironment,
  NetworkInterface as MatterNetworkInterface,
  NetworkInterfaceDetails as MatterNetworkInterfaceDetails,
  ServerNode as MatterServerNode,
  UdpSocket as MatterUdpSocket,
  UdpSocketOptions as MatterUdpSocketOptions,
} from "@matter/main";
import { randomUUID } from "node:crypto";
import { createSocket as createDgramSocket, type Socket as DgramSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import type { EncryptedStore } from "./encryptedStore.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import { parseIpv6Groups } from "./workerMesh.ts";

/**
 * Phase v6.2 Real Pure-Node `@matter/main` + `@matter/nodejs` (`0.17.x`, Apache-2.0)
 * Smart-Home Controller (`src/core/matter14Local.ts`).
 *
 * Security & Scope Invariants (Strictly Fail-Closed):
 * 1. **Pure Node 24+, Zero C++ Matter SDK, Zero HTTP Stub:** Uses `@matter/main` + `@matter/nodejs`
 *    directly over real Matter PASE (SPAKE2+) / CASE (SIGMA1–3) cryptographic sessions and UDP/mDNS.
 * 2. **Lazy Zero-Cold-Boot Initialization (`CLM-60`):** `@matter/main` and `@matter/nodejs` are
 *    dynamically loaded ONLY on the first Matter protocol operation. Cold boot opens zero UDP
 *    sockets, zero mDNS listeners, and writes zero bytes to disk.
 * 3. **LAN-Only Transport Boundary:** Allows ONLY `10.0.0.0/8`, `172.16.0.0/12`,
 *    `192.168.0.0/16`, `127.0.0.0/8`, `::1`, `fe80::/10`, `fc00::/7`, and valid `*.local`
 *    mDNS hostnames (verifying every resolved IP before opening a session). Rejects ALL WAN /
 *    public IPs, cloud metadata (`169.254.0.0/16`), unspecified (`0.0.0.0`/`::`), multicast,
 *    CGNAT (`100.64.0.0/10`), IPv4-mapped/translated/6to4/NAT64 public/metadata bypasses,
 *    and non-canonical numeric/octal/hex IP encodings.
 * 4. **Matter 1.4 Scope (Lights, Plugs, Thermostats, Sensors, Energy):**
 *    - `OnOff` (`0x0006`) — read + Captain-gated write (`on`, `off`, `toggle`)
 *    - `LevelControl` (`0x0008`) — read + Captain-gated write (`moveToLevel`)
 *    - `ColorControl` (`0x0300`) — read + Captain-gated write (`moveToColorTemperature`, `moveToHueAndSaturation`)
 *    - `Thermostat` (`0x0201`) — read + Captain-gated write (`setpointRaiseLower`)
 *    - `TemperatureMeasurement` (`0x0402`) — read-only
 *    - `RelativeHumidityMeasurement` (`0x0405`) — read-only
 *    - `OccupancySensing` (`0x0406`) — read-only
 *    - `BooleanState` (`0x0045`) — read-only
 *    - `ElectricalPowerMeasurement` (`0x0090`) — read-only
 *    - `ElectricalEnergyMeasurement` (`0x0091`) — read-only
 * 5. **Experimental Matter 1.5.1 Camera WebRTC Signaling (`experimentalMatterCameras: false` by default):**
 *    OFF by default: every Matter 1.5 camera/WebRTC cluster (`0x0551`–`0x0556`) and camera device
 *    type fails closed with `MATTER_1_5_CAMERAS_DEFERRED`. When explicitly opted in, exposes
 *    RAM-only / zero-disk `@matter/main` `WebRtcTransportProvider` / `WebRtcTransportRequestor`
 *    signaling envelopes for the renderer `RTCPeerConnection` P2P leg.
 * 6. **Encrypted Persistence (`matter-fabric.enc`):** Commissioned device metadata, capability
 *    rules, and opt-in camera toggle are sealed via `EncryptedStore` (`SealedDocument`) with zero
 *    plaintext on disk and zero writes on cold boot.
 */

export const MATTER_SPEC_VERSION = "1.4" as const;
export const MATTER_EXPERIMENTAL_CAMERAS_DEFAULT = false as const;
export const MATTER_FABRIC_STATE_SEALED_FILE = "matter-fabric.enc" as const;
export const MATTER_FABRIC_KV_SEALED_FILE = "matter-fabric-kv.enc" as const;
const DEFAULT_PERSISTENT_CONTROLLER_ID = "astra-matter-ctrl" as const;

export const MATTER_1_4_CLUSTERS = {
  OnOff: 0x0006,
  LevelControl: 0x0008,
  ColorControl: 0x0300,
  Thermostat: 0x0201,
  BooleanState: 0x0045,
  TemperatureMeasurement: 0x0402,
  RelativeHumidityMeasurement: 0x0405,
  OccupancySensing: 0x0406,
  ElectricalPowerMeasurement: 0x0090,
  ElectricalEnergyMeasurement: 0x0091,
} as const;

export type Matter14ClusterName = keyof typeof MATTER_1_4_CLUSTERS;
export type Matter14ClusterId = (typeof MATTER_1_4_CLUSTERS)[Matter14ClusterName];

/** Matter 1.5 / 1.5.1 camera & WebRTC clusters (blocked by default behind `experimentalMatterCameras: false`). */
export const MATTER_1_5_DEFERRED_CAMERA_CLUSTERS = {
  CameraAvStreamManagement: 0x0551,
  CameraAvSettingsUserLevelManagement: 0x0552,
  WebRTCTransportProvider: 0x0553,
  WebRTCTransportRequestor: 0x0554,
  PushAvStreamTransport: 0x0555,
  CameraChimeExtension: 0x0556,
} as const;

export type Matter15CameraClusterName = keyof typeof MATTER_1_5_DEFERRED_CAMERA_CLUSTERS;
export type Matter15CameraClusterId =
  (typeof MATTER_1_5_DEFERRED_CAMERA_CLUSTERS)[Matter15CameraClusterName];

export const MATTER_1_5_CAMERA_CLUSTER_MIN = 0x0551;
export const MATTER_1_5_CAMERA_CLUSTER_MAX = 0x0556;

const DEFERRED_CAMERA_DEVICE_TYPES = new Set<number>([0x0142, 0x0143, 0x0144, 0x0145]);
const DEFERRED_CAMERA_NAME_RE =
  /(?:camera|webrtc|avstream|av_stream|pushav|video_doorbell|doorbell_camera|floodlight_camera|snapshot_camera)/i;

const READ_ONLY_CLUSTER_IDS = new Set<number>([
  MATTER_1_4_CLUSTERS.BooleanState,
  MATTER_1_4_CLUSTERS.TemperatureMeasurement,
  MATTER_1_4_CLUSTERS.RelativeHumidityMeasurement,
  MATTER_1_4_CLUSTERS.OccupancySensing,
  MATTER_1_4_CLUSTERS.ElectricalPowerMeasurement,
  MATTER_1_4_CLUSTERS.ElectricalEnergyMeasurement,
]);

const ACTUATOR_CLUSTER_IDS = new Set<number>([
  MATTER_1_4_CLUSTERS.OnOff,
  MATTER_1_4_CLUSTERS.LevelControl,
  MATTER_1_4_CLUSTERS.ColorControl,
  MATTER_1_4_CLUSTERS.Thermostat,
]);

const CLUSTER_ID_TO_NAME = new Map<number, Matter14ClusterName>(
  (Object.entries(MATTER_1_4_CLUSTERS) as [Matter14ClusterName, number][]).map(([name, id]) => [
    id,
    name,
  ]),
);

const CLUSTER_NAME_LOWER_TO_ID = new Map<string, Matter14ClusterId>(
  (Object.entries(MATTER_1_4_CLUSTERS) as [Matter14ClusterName, Matter14ClusterId][]).map(
    ([name, id]) => [name.toLowerCase(), id],
  ),
);

const CAMERA_CLUSTER_ID_TO_NAME = new Map<number, Matter15CameraClusterName>(
  (Object.entries(MATTER_1_5_DEFERRED_CAMERA_CLUSTERS) as [Matter15CameraClusterName, number][]).map(
    ([name, id]) => [id, name],
  ),
);

const CAMERA_CLUSTER_NAME_LOWER_TO_ID = new Map<string, Matter15CameraClusterId>(
  (
    Object.entries(MATTER_1_5_DEFERRED_CAMERA_CLUSTERS) as [
      Matter15CameraClusterName,
      Matter15CameraClusterId,
    ][]
  ).map(([name, id]) => [name.toLowerCase(), id]),
);

const DEFERRED_CAMERA_NAMES_LOWER = new Set<string>(
  Object.keys(MATTER_1_5_DEFERRED_CAMERA_CLUSTERS).map((k) => k.toLowerCase()),
);

export type MatterErrorCode =
  | "MATTER_1_5_CAMERAS_DEFERRED"
  | "MATTER_CLUSTER_UNSUPPORTED"
  | "MATTER_NON_LAN_HOST_BLOCKED"
  | "MATTER_HANDS_OFF_BLOCKED"
  | "MATTER_PERMISSION_DENIED"
  | "MATTER_READ_ONLY_CLUSTER"
  | "MATTER_INVALID_COMMAND"
  | "MATTER_INVALID_PAIRING_CODE"
  | "MATTER_CAPABILITY_DENIED"
  | "MATTER_UNKNOWN_DEVICE"
  | "MATTER_TRANSPORT_ERROR";

export class Matter14PolicyError extends Error {
  readonly code: MatterErrorCode;

  constructor(code: MatterErrorCode, message: string) {
    super(`[${code}] ${withoutSecrets(message)}`);
    this.name = "Matter14PolicyError";
    this.code = code;
  }
}

// ─── Strict Matter Local-LAN Address Validation ──────────────────────────────

const SAFE_MDNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SAFE_ZONE_ID_RE = /^[A-Za-z0-9._-]{1,32}$/;
const STRICT_IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function stripTrailingDotsLinear(host: string): string {
  let end = host.length;
  while (end > 0 && host.charCodeAt(end - 1) === 0x2e /* '.' */) {
    end -= 1;
  }
  return end === host.length ? host : host.slice(0, end);
}

function isStrictMatterLanIpv4(addr: string): boolean {
  const m = STRICT_IPV4_RE.exec(addr);
  if (!m) return false;
  const parts = [m[1] ?? "", m[2] ?? "", m[3] ?? "", m[4] ?? ""];
  if (parts.some((p) => p.length > 1 && p.startsWith("0"))) return false;
  const octets = parts.map((p) => Number.parseInt(p, 10));
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
  const [a = -1, b = -1] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 127) return true;
  return false;
}

function formatEmbeddedIpv4(hi: number, lo: number): string {
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

export type MatterLanHostValidation =
  | { ok: true; host: string; kind: "ipv4-lan" | "ipv6-lan" | "mdns-local" }
  | { ok: false; code: "MATTER_NON_LAN_HOST_BLOCKED"; reason: string };

/**
 * Strictly validates that a Matter target host is on the local LAN ONLY:
 * `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `127.0.0.0/8`, `::1`, `fe80::/10`,
 * `fc00::/7`, or a valid `*.local` mDNS hostname. Fails closed on ALL WAN/public IPs,
 * cloud metadata (`169.254.*`), IPv4-mapped IPv6 public addresses, and SSRF smuggling.
 */
export function validateMatterLanHost(rawHost: string): MatterLanHostValidation {
  if (typeof rawHost !== "string") {
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: "Matter host must be a string.",
    };
  }
  const trimmed = rawHost.trim();
  if (!trimmed || trimmed.length > 255) {
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: "Matter host is empty or too long.",
    };
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: "Matter host contains forbidden whitespace or control/non-ASCII characters.",
      };
    }
  }
  if (/[@/?#\\]/.test(trimmed)) {
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: "Matter host must not contain credentials, paths, queries, or slashes.",
    };
  }

  let unbracketed = trimmed;
  if (trimmed.startsWith("[")) {
    if (!trimmed.endsWith("]")) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: "Malformed IPv6 bracket notation.",
      };
    }
    unbracketed = trimmed.slice(1, -1);
  } else if (trimmed.includes("]")) {
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: "Malformed IPv6 bracket notation.",
    };
  }

  let addrPart = unbracketed;
  const pctIdx = unbracketed.indexOf("%");
  if (pctIdx !== -1) {
    const zone = unbracketed.slice(pctIdx + 1);
    if (!SAFE_ZONE_ID_RE.test(zone)) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: "Invalid IPv6 zone identifier.",
      };
    }
    addrPart = unbracketed.slice(0, pctIdx);
  }

  const clean = stripTrailingDotsLinear(addrPart).toLowerCase();
  if (!clean) {
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: "Empty Matter host after normalization.",
    };
  }

  if (STRICT_IPV4_RE.test(clean)) {
    if (!isStrictMatterLanIpv4(clean)) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: `Rejected non-LAN or metadata IPv4 address "${clean}" (allowed: 10/8, 172.16/12, 192.168/16, 127/8).`,
      };
    }
    return { ok: true, host: clean, kind: "ipv4-lan" };
  }

  if (clean.includes(":")) {
    const groups = parseIpv6Groups(clean);
    if (!groups) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: `Malformed IPv6 host "${clean}".`,
      };
    }
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
    const zero4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
    const zero5 = zero4 && g4 === 0;

    if (zero5 && g5 === 0 && g6 === 0 && g7 === 0) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: "Rejected unspecified IPv6 address ::.",
      };
    }
    if (zero5 && g5 === 0 && g6 === 0 && g7 === 1) {
      return { ok: true, host: "::1", kind: "ipv6-lan" };
    }
    if (zero5 && g5 === 0xffff) {
      const embedded = formatEmbeddedIpv4(g6, g7);
      if (isStrictMatterLanIpv4(embedded)) {
        return { ok: true, host: embedded, kind: "ipv4-lan" };
      }
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: `Rejected IPv4-mapped IPv6 non-LAN/metadata address "${clean}" (-> ${embedded}).`,
      };
    }
    if (
      (zero5 && g5 === 0) ||
      (zero4 && g4 === 0xffff && g5 === 0) ||
      g0 === 0x2002 ||
      (g0 === 0x0064 && g1 === 0xff9b)
    ) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: `Rejected IPv6 transition/embedded address "${clean}" (fail-closed SSRF defense).`,
      };
    }
    if ((g0 & 0xff00) === 0xff00) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: `Rejected IPv6 multicast address "${clean}".`,
      };
    }
    if ((g0 & 0xffc0) === 0xfe80) {
      return {
        ok: true,
        host: pctIdx !== -1 ? `${clean}%${unbracketed.slice(pctIdx + 1)}` : clean,
        kind: "ipv6-lan",
      };
    }
    if ((g0 & 0xfe00) === 0xfc00) {
      return { ok: true, host: clean, kind: "ipv6-lan" };
    }
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: `Rejected public/non-LAN IPv6 address "${clean}".`,
    };
  }

  if (/^(?:0x[0-9a-f]+|\d+(?:\.\d+){0,2})$/i.test(clean)) {
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: `Rejected non-canonical numeric IP literal "${clean}".`,
    };
  }

  if (pctIdx === -1 && clean.endsWith(".local")) {
    const labels = clean.split(".");
    if (
      labels.length >= 2 &&
      labels.length <= 6 &&
      labels.every((lbl) => SAFE_MDNS_LABEL_RE.test(lbl))
    ) {
      return { ok: true, host: clean, kind: "mdns-local" };
    }
  }

  return {
    ok: false,
    code: "MATTER_NON_LAN_HOST_BLOCKED",
    reason: `Rejected non-LAN Matter host "${clean}" (only private RFC1918/loopback, fe80::/10, fc00::/7, and *.local allowed).`,
  };
}

// ─── Matter 1.4 Cluster Validation & Experimental 1.5.1 Camera Gate ──────────

export function isMatter15CameraCluster(cluster: number | string): boolean {
  if (typeof cluster === "number") {
    return (
      Number.isInteger(cluster) &&
      cluster >= MATTER_1_5_CAMERA_CLUSTER_MIN &&
      cluster <= MATTER_1_5_CAMERA_CLUSTER_MAX
    );
  }
  if (typeof cluster !== "string") return false;
  const clean = cluster.trim();
  if (/^0x[0-9a-f]+$/i.test(clean)) {
    const parsed = Number.parseInt(clean, 16);
    if (parsed >= MATTER_1_5_CAMERA_CLUSTER_MIN && parsed <= MATTER_1_5_CAMERA_CLUSTER_MAX) {
      return true;
    }
  }
  if (/^\d+$/.test(clean)) {
    const parsed = Number.parseInt(clean, 10);
    if (parsed >= MATTER_1_5_CAMERA_CLUSTER_MIN && parsed <= MATTER_1_5_CAMERA_CLUSTER_MAX) {
      return true;
    }
  }
  const lower = clean.toLowerCase();
  if (DEFERRED_CAMERA_NAMES_LOWER.has(lower)) return true;
  return DEFERRED_CAMERA_NAME_RE.test(lower);
}

export function isMatter15CameraDeviceType(deviceType: number | string | undefined): boolean {
  if (deviceType === undefined) return false;
  if (typeof deviceType === "number") {
    return DEFERRED_CAMERA_DEVICE_TYPES.has(deviceType);
  }
  if (typeof deviceType !== "string") return false;
  return DEFERRED_CAMERA_NAME_RE.test(deviceType.trim());
}

export interface ResolvedMatter14Cluster {
  readonly id: Matter14ClusterId | Matter15CameraClusterId;
  readonly name: Matter14ClusterName | Matter15CameraClusterName;
  readonly readOnly: boolean;
  readonly experimentalCamera?: boolean;
}

/**
 * Resolves and validates a Matter cluster identifier against the Matter 1.4 allowlist.
 * By default (`experimentalMatterCameras !== true`), throws `MATTER_1_5_CAMERAS_DEFERRED`
 * for ANY Matter 1.5/1.5.1 camera/WebRTC cluster (`0x0551`–`0x0556`).
 */
export function resolveMatter14Cluster(
  cluster: number | string,
  options: { experimentalMatterCameras?: boolean } = {},
): ResolvedMatter14Cluster {
  const allowCameras = options.experimentalMatterCameras === true;

  if (isMatter15CameraCluster(cluster)) {
    if (!allowCameras) {
      throw new Matter14PolicyError(
        "MATTER_1_5_CAMERAS_DEFERRED",
        `Matter 1.5/1.5.1 camera/WebRTC cluster "${String(cluster)}" is blocked by default (experimentalMatterCameras=false).`,
      );
    }
    let camId: number | undefined;
    if (typeof cluster === "number" && Number.isInteger(cluster)) {
      camId = cluster;
    } else if (typeof cluster === "string") {
      const clean = cluster.trim();
      if (/^0x[0-9a-f]+$/i.test(clean)) camId = Number.parseInt(clean, 16);
      else if (/^\d+$/.test(clean)) camId = Number.parseInt(clean, 10);
      else camId = CAMERA_CLUSTER_NAME_LOWER_TO_ID.get(clean.toLowerCase());
    }
    const camName = camId !== undefined ? CAMERA_CLUSTER_ID_TO_NAME.get(camId) : undefined;
    if (!camId || !camName) {
      throw new Matter14PolicyError(
        "MATTER_CLUSTER_UNSUPPORTED",
        `Unsupported Matter 1.5.1 camera cluster "${String(cluster)}".`,
      );
    }
    return {
      id: camId as Matter15CameraClusterId,
      name: camName,
      readOnly: camId === MATTER_1_5_DEFERRED_CAMERA_CLUSTERS.CameraAvStreamManagement,
      experimentalCamera: true,
    };
  }

  let id: number | undefined;
  if (typeof cluster === "number" && Number.isInteger(cluster)) {
    id = cluster;
  } else if (typeof cluster === "string") {
    const clean = cluster.trim();
    if (/^0x[0-9a-f]+$/i.test(clean)) {
      id = Number.parseInt(clean, 16);
    } else if (/^\d+$/.test(clean)) {
      id = Number.parseInt(clean, 10);
    } else {
      id = CLUSTER_NAME_LOWER_TO_ID.get(clean.toLowerCase());
    }
  }

  if (id === undefined) {
    throw new Matter14PolicyError(
      "MATTER_CLUSTER_UNSUPPORTED",
      `Unsupported Matter cluster "${String(cluster)}". Supported Matter 1.4 clusters: ${Object.keys(MATTER_1_4_CLUSTERS).join(", ")}.`,
    );
  }
  if (isMatter15CameraCluster(id)) {
    return resolveMatter14Cluster(id, options);
  }

  const name = CLUSTER_ID_TO_NAME.get(id);
  if (!name) {
    throw new Matter14PolicyError(
      "MATTER_CLUSTER_UNSUPPORTED",
      `Unsupported Matter cluster 0x${id.toString(16)}. Only Matter 1.4 sensors, lighting, thermostat, and energy clusters are enabled.`,
    );
  }

  return {
    id: id as Matter14ClusterId,
    name,
    readOnly: READ_ONLY_CLUSTER_IDS.has(id),
  };
}

// ─── Real Matter Manual & QR Pairing Code Parser (`@matter/main/types`) ──────

export interface ParsedMatterPairingCode {
  readonly kind: "manual" | "qr";
  readonly raw: string;
  readonly passcode: number;
  readonly shortDiscriminator?: number;
  readonly discriminator?: number;
  readonly vendorId?: number;
  readonly productId?: number;
}

/**
 * Decodes a real Matter 11-digit/21-digit manual setup code (e.g. `3497-011-2332`) or
 * `MT:...` QR payload using `@matter/main/types` codecs (pure Node, lazy-loaded).
 */
export async function parseMatterPairingCode(rawCode: string): Promise<ParsedMatterPairingCode> {
  if (typeof rawCode !== "string" || !rawCode.trim()) {
    throw new Matter14PolicyError(
      "MATTER_INVALID_PAIRING_CODE",
      "Matter pairing code must be a non-empty manual code or MT: QR payload.",
    );
  }
  const trimmed = rawCode.trim();
  const { ManualPairingCodeCodec, QrPairingCodeCodec } = await import("@matter/main/types");

  if (trimmed.toUpperCase().startsWith("MT:")) {
    try {
      const decodedList = QrPairingCodeCodec.decode(trimmed);
      const first = decodedList[0];
      if (!first || typeof first.passcode !== "number") {
        throw new Error("Empty QR payload");
      }
      return {
        kind: "qr",
        raw: trimmed,
        passcode: first.passcode,
        discriminator: first.discriminator,
        vendorId: first.vendorId,
        productId: first.productId,
      };
    } catch (err) {
      throw new Matter14PolicyError(
        "MATTER_INVALID_PAIRING_CODE",
        `Invalid Matter QR pairing code: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const digitsOnly = trimmed.replace(/[\s-]+/g, "");
  if (!/^\d{11}$|^\d{21}$/.test(digitsOnly)) {
    throw new Matter14PolicyError(
      "MATTER_INVALID_PAIRING_CODE",
      "Matter manual pairing code must be 11 or 21 digits (or an MT:... QR code).",
    );
  }
  try {
    const decoded = ManualPairingCodeCodec.decode(digitsOnly);
    return {
      kind: "manual",
      raw: digitsOnly,
      passcode: decoded.passcode,
      shortDiscriminator: decoded.shortDiscriminator,
      ...(decoded.vendorId !== undefined ? { vendorId: decoded.vendorId } : {}),
      ...(decoded.productId !== undefined ? { productId: decoded.productId } : {}),
    };
  } catch (err) {
    throw new Matter14PolicyError(
      "MATTER_INVALID_PAIRING_CODE",
      `Invalid Matter manual pairing code checksum: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ─── Matter 1.4 Device Model, Capability Rules & WebRTC Signaling ────────────

export type Matter14CommandName =
  | "on"
  | "off"
  | "toggle"
  | "moveToLevel"
  | "moveToColorTemperature"
  | "moveToHueAndSaturation"
  | "setpointRaiseLower";

export type MatterCapabilityScope = "read" | "actuate" | "camera_webrtc_ram_only";

const CLUSTER_ALLOWED_COMMANDS: Readonly<Record<number, ReadonlySet<Matter14CommandName>>> = {
  [MATTER_1_4_CLUSTERS.OnOff]: new Set<Matter14CommandName>(["on", "off", "toggle"]),
  [MATTER_1_4_CLUSTERS.LevelControl]: new Set<Matter14CommandName>(["moveToLevel"]),
  [MATTER_1_4_CLUSTERS.ColorControl]: new Set<Matter14CommandName>([
    "moveToColorTemperature",
    "moveToHueAndSaturation",
  ]),
  [MATTER_1_4_CLUSTERS.Thermostat]: new Set<Matter14CommandName>(["setpointRaiseLower"]),
};

export interface Matter14DeviceSpec {
  readonly nodeId: string;
  readonly name: string;
  readonly roomId?: string;
  readonly host: string;
  readonly port?: number;
  readonly endpointId?: number;
  readonly deviceType?: number | string;
  readonly clusters: readonly (number | string)[];
  readonly matterVersion?: string;
  /** Real Matter manual (11/21-digit) or `MT:...` QR pairing code for PASE/CASE commissioning. */
  readonly pairingCode?: string;
  /** Optional explicit PASE setup passcode (1..99999998) for direct loopback/LAN commissioning. */
  readonly passcode?: number;
  /** Optional explicit 12-bit discriminator (0..4095). */
  readonly discriminator?: number;
  /** Optional capability scopes allowed for agent tools (defaults to `["read", "actuate"]`). */
  readonly capabilityScopes?: readonly MatterCapabilityScope[];
}

export interface CommissionedMatter14Device {
  readonly nodeId: string;
  readonly name: string;
  readonly roomId: string | null;
  readonly host: string;
  readonly hostKind: "ipv4-lan" | "ipv6-lan" | "mdns-local";
  readonly port: number;
  readonly endpointId: number;
  readonly clusters: readonly ResolvedMatter14Cluster[];
  readonly matterVersion: "1.4" | "1.5.1-experimental-camera";
  readonly transportKind: "matter-js-pase-case" | "custom-transport";
  readonly matterPeerId: string | null;
  readonly fabricCommissioned: boolean;
  readonly capabilityScopes: readonly MatterCapabilityScope[];
  readonly commissionedAtMs: number;
}

export interface Matter14ReadResult {
  readonly ok: true;
  readonly nodeId: string;
  readonly clusterId: Matter14ClusterId | Matter15CameraClusterId;
  readonly clusterName: Matter14ClusterName | Matter15CameraClusterName;
  readonly endpointId: number;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly transportKind: "matter-js-pase-case" | "custom-transport";
  readonly readAtMs: number;
}

export interface Matter14InvokeResult {
  readonly ok: true;
  readonly nodeId: string;
  readonly clusterId: Matter14ClusterId | Matter15CameraClusterId;
  readonly clusterName: Matter14ClusterName | Matter15CameraClusterName;
  readonly command: Matter14CommandName;
  readonly endpointId: number;
  readonly state: Readonly<Record<string, unknown>>;
  readonly transportKind: "matter-js-pase-case" | "custom-transport";
  readonly auditedId: string;
  readonly invokedAtMs: number;
}

export interface Matter14AuditEntry {
  readonly auditId: string;
  readonly timestampMs: number;
  readonly operation: "commission" | "read" | "invoke" | "remove" | "webrtc_signal";
  readonly nodeId: string;
  readonly host: string;
  readonly cluster?: string;
  readonly command?: string;
  readonly allowed: boolean;
  readonly code?: MatterErrorCode;
  readonly reason: string;
}

export interface Matter14ConfirmRequest {
  readonly nodeId: string;
  readonly deviceName: string;
  readonly host: string;
  readonly clusterId: Matter14ClusterId | Matter15CameraClusterId;
  readonly clusterName: Matter14ClusterName | Matter15CameraClusterName;
  readonly command: Matter14CommandName;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface Matter15WebRtcSignalRequest {
  readonly nodeId: string;
  readonly action: "solicitOffer" | "provideOffer" | "provideAnswer" | "provideIceCandidates" | "endSession";
  readonly streamUsage?: "liveView" | "analysis";
  readonly sdpOffer?: string;
  readonly sdpAnswer?: string;
  readonly iceCandidates?: readonly string[];
  readonly webRtcSessionId?: number;
}

export interface Matter15WebRtcSignalEnvelope {
  readonly ok: true;
  readonly experimental: true;
  readonly ramOnlyZeroDisk: true;
  readonly nodeId: string;
  readonly clusterId: typeof MATTER_1_5_DEFERRED_CAMERA_CLUSTERS.WebRTCTransportProvider;
  readonly clusterName: "WebRTCTransportProvider";
  readonly matterClusterRevision: number;
  readonly webRtcSessionId: number;
  readonly action: Matter15WebRtcSignalRequest["action"];
  readonly p2pLeg: "renderer-RTCPeerConnection";
  readonly streamUsage: "liveView" | "analysis";
  readonly peerHost: string;
  readonly peerPort: number;
  readonly auditedId: string;
  readonly signaledAtMs: number;
}

export interface Matter14CommissionTransportResult {
  readonly matterPeerId: string | null;
  readonly resolvedEndpointId: number;
  readonly fabricCommissioned: boolean;
  readonly transportKind: "matter-js-pase-case" | "custom-transport";
  readonly resolvedHost?: string;
  readonly resolvedPort?: number;
}

export interface Matter14LocalTransport {
  readonly transportKind?: "matter-js-pase-case" | "custom-transport";
  commissionPeer?(input: {
    readonly device: CommissionedMatter14Device;
    readonly connectHost: string;
    readonly passcode: number;
    readonly discriminator?: number;
    readonly shortDiscriminator?: number;
    readonly pairingCode?: string;
  }): Promise<Matter14CommissionTransportResult>;
  readCluster(
    device: CommissionedMatter14Device,
    cluster: ResolvedMatter14Cluster,
  ): Promise<Record<string, unknown>>;
  invokeCommand(
    device: CommissionedMatter14Device,
    cluster: ResolvedMatter14Cluster,
    command: Matter14CommandName,
    args: Readonly<Record<string, unknown>>,
  ): Promise<Record<string, unknown>>;
  close?(): Promise<void>;
}

export interface Matter14ControllerOptions {
  readonly transport?: Matter14LocalTransport;
  readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
  readonly isHandsOff?: () => boolean;
  readonly confirmMutation?: (req: Matter14ConfirmRequest) => Promise<boolean> | boolean;
  readonly nowMs?: () => number;
  readonly maxAuditEntries?: number;
  readonly requestTimeoutMs?: number;
  /** Strictly OFF by default (`false`). Must be explicitly opted in for Matter 1.5.1 camera WebRTC signaling. */
  readonly experimentalMatterCameras?: boolean;
  /** Optional encrypted store (`dataDir/matter-fabric.enc`) for sealed persistence (zero cold-boot writes). */
  readonly encryptedStore?: EncryptedStore | null;
}

export interface MatterControllerStatusSnapshot {
  readonly matterSpecVersion: "1.4";
  readonly runtimeLibrary: "@matter/main@0.17.9";
  readonly runtimeInitialized: boolean;
  readonly experimentalMatterCameras: boolean;
  readonly experimentalMatterCamerasDefault: false;
  readonly pairedDeviceCount: number;
  readonly devices: readonly CommissionedMatter14Device[];
  readonly auditCount: number;
  readonly activeWebRtcSessions: number;
}

const SAFE_NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const DEFAULT_MATTER_PORT = 5540;
const DEFAULT_LOOPBACK_TEST_PASSCODE = 20202021;
const DEFAULT_LOOPBACK_TEST_DISCRIMINATOR = 3840;

function validateCommandArgs(
  clusterId: number,
  command: Matter14CommandName,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (clusterId === MATTER_1_4_CLUSTERS.OnOff) {
    return {};
  }
  if (clusterId === MATTER_1_4_CLUSTERS.LevelControl && command === "moveToLevel") {
    const level = args["level"];
    if (typeof level !== "number" || !Number.isFinite(level) || level < 0 || level > 254) {
      throw new Matter14PolicyError(
        "MATTER_INVALID_COMMAND",
        "LevelControl.moveToLevel requires numeric level in 0..254.",
      );
    }
    let transitionTimeDs = 0;
    if (args["transitionTimeDs"] !== undefined) {
      const rawT = args["transitionTimeDs"];
      if (typeof rawT !== "number" || !Number.isFinite(rawT) || rawT < 0 || rawT > 65535) {
        throw new Matter14PolicyError(
          "MATTER_INVALID_COMMAND",
          "LevelControl.moveToLevel transitionTimeDs must be a finite number in 0..65535.",
        );
      }
      transitionTimeDs = Math.trunc(rawT);
    }
    return { level: Math.round(level), transitionTimeDs };
  }
  if (clusterId === MATTER_1_4_CLUSTERS.ColorControl && command === "moveToColorTemperature") {
    const mireds = args["colorTemperatureMireds"];
    if (typeof mireds !== "number" || !Number.isFinite(mireds) || mireds < 100 || mireds > 1000) {
      throw new Matter14PolicyError(
        "MATTER_INVALID_COMMAND",
        "ColorControl.moveToColorTemperature requires colorTemperatureMireds in 100..1000.",
      );
    }
    return { colorTemperatureMireds: Math.round(mireds) };
  }
  if (clusterId === MATTER_1_4_CLUSTERS.ColorControl && command === "moveToHueAndSaturation") {
    const hue = args["hue"];
    const saturation = args["saturation"];
    if (
      typeof hue !== "number" ||
      !Number.isFinite(hue) ||
      hue < 0 ||
      hue > 254 ||
      typeof saturation !== "number" ||
      !Number.isFinite(saturation) ||
      saturation < 0 ||
      saturation > 254
    ) {
      throw new Matter14PolicyError(
        "MATTER_INVALID_COMMAND",
        "ColorControl.moveToHueAndSaturation requires numeric hue and saturation in 0..254.",
      );
    }
    return { hue: Math.round(hue), saturation: Math.round(saturation) };
  }
  if (clusterId === MATTER_1_4_CLUSTERS.Thermostat && command === "setpointRaiseLower") {
    const mode = args["mode"] ?? 0;
    const amount = args["amount"];
    if (
      typeof mode !== "number" ||
      !Number.isInteger(mode) ||
      mode < 0 ||
      mode > 2 ||
      typeof amount !== "number" ||
      !Number.isFinite(amount) ||
      amount < -100 ||
      amount > 100
    ) {
      throw new Matter14PolicyError(
        "MATTER_INVALID_COMMAND",
        "Thermostat.setpointRaiseLower requires mode in 0..2 (Heat/Cool/Both) and amount in -100..100 (0.1 deg C steps).",
      );
    }
    return { mode, amount: Math.round(amount) };
  }
  throw new Matter14PolicyError(
    "MATTER_INVALID_COMMAND",
    `Unsupported Matter 1.4 command "${command}" for cluster 0x${clusterId.toString(16)}.`,
  );
}

// ─── Real Pure-Node `@matter/main` + `@matter/nodejs` PASE/CASE Transport ────

function behaviorKeyForCluster(clusterId: number): string | null {
  switch (clusterId) {
    case MATTER_1_4_CLUSTERS.OnOff:
      return "onOff";
    case MATTER_1_4_CLUSTERS.LevelControl:
      return "levelControl";
    case MATTER_1_4_CLUSTERS.ColorControl:
      return "colorControl";
    case MATTER_1_4_CLUSTERS.Thermostat:
      return "thermostat";
    case MATTER_1_4_CLUSTERS.BooleanState:
      return "booleanState";
    case MATTER_1_4_CLUSTERS.TemperatureMeasurement:
      return "temperatureMeasurement";
    case MATTER_1_4_CLUSTERS.RelativeHumidityMeasurement:
      return "relativeHumidityMeasurement";
    case MATTER_1_4_CLUSTERS.OccupancySensing:
      return "occupancySensing";
    case MATTER_1_4_CLUSTERS.ElectricalPowerMeasurement:
      return "electricalPowerMeasurement";
    case MATTER_1_4_CLUSTERS.ElectricalEnergyMeasurement:
      return "electricalEnergyMeasurement";
    default:
      return null;
  }
}

interface LoopbackMdnsSocketEntry {
  readonly port: number;
  readonly type: "udp" | "udp4" | "udp6";
  readonly listeners: Set<
    (netInterface: string | undefined, peerAddress: string, peerPort: number, data: Uint8Array) => void
  >;
}

const loopbackMdnsSockets = new Set<LoopbackMdnsSocketEntry>();

function isMulticastOrMdnsOptions(options: {
  listeningPort?: number;
  listeningAddress?: string;
}): boolean {
  if (options.listeningPort === 5353) return true;
  const addr = (options.listeningAddress ?? "").toLowerCase();
  return addr === "224.0.0.251" || addr === "ff02::fb";
}

function resolveLoopbackMdnsRelayPort(): number | null {
  const raw = process.env["ASTRA_MATTER_LOOPBACK_MDNS_PORT"]?.trim();
  if (!raw || !/^\d{1,5}$/.test(raw)) return null;
  const port = Number.parseInt(raw, 10);
  return port >= 1 && port <= 65535 ? port : null;
}

function createLoopbackMdnsSocket(options: {
  type: "udp" | "udp4" | "udp6";
  listeningPort?: number;
}): {
  maxPayloadSize: number;
  addMembership(_address: string): void;
  dropMembership(_address: string): void;
  onData(
    listener: (
      netInterface: string | undefined,
      peerAddress: string,
      peerPort: number,
      data: Uint8Array,
    ) => void,
  ): { close(): Promise<void> };
  send(host: string, port: number, data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  readonly port: number;
  supports(_type: unknown, _address?: string): boolean;
} {
  const entry: LoopbackMdnsSocketEntry = {
    port: options.listeningPort ?? 5353,
    type: options.type,
    listeners: new Set(),
  };
  loopbackMdnsSockets.add(entry);
  const peerIp = options.type === "udp6" ? "::1" : "127.0.0.1";

  // Optional strictly-loopback 127.0.0.1 UDP mDNS relay for cross-process local E2E
  // (never transmits off-machine or to multicast 224.0.0.251).
  const relayPort = options.type !== "udp6" ? resolveLoopbackMdnsRelayPort() : null;
  let relaySock: DgramSocket | null = null;
  if (relayPort !== null) {
    const sock = createDgramSocket("udp4");
    sock.on("message", (msg) => {
      const copy = new Uint8Array(msg);
      for (const cb of entry.listeners) {
        try {
          cb("lo", "127.0.0.1", entry.port, copy);
        } catch {
          // Isolate peer callback errors.
        }
      }
    });
    sock.on("error", () => undefined);
    sock.bind(0, "127.0.0.1", () => {
      sock.unref();
      // Register this loopback mDNS endpoint with the local relay.
      sock.send(Buffer.from("ASTRA_MDNS_REG"), relayPort, "127.0.0.1");
    });
    relaySock = sock;
  }

  return {
    maxPayloadSize: 1280,
    addMembership: () => undefined,
    dropMembership: () => undefined,
    onData: (listener) => {
      entry.listeners.add(listener);
      return {
        close: async () => {
          entry.listeners.delete(listener);
        },
      };
    },
    send: async (_host, port, data) => {
      const copy = new Uint8Array(data);
      if (relaySock && relayPort !== null) {
        relaySock.send(Buffer.from(copy), relayPort, "127.0.0.1");
      }
      queueMicrotask(() => {
        for (const target of loopbackMdnsSockets) {
          if (target === entry) continue;
          if (target.port !== port) continue;
          if (target.type !== entry.type && target.type !== "udp" && entry.type !== "udp") continue;
          for (const cb of target.listeners) {
            try {
              cb("lo", peerIp, entry.port, copy);
            } catch {
              // Isolate peer callback errors.
            }
          }
        }
      });
    },
    close: async () => {
      entry.listeners.clear();
      loopbackMdnsSockets.delete(entry);
      if (relaySock) {
        const s = relaySock;
        relaySock = null;
        await new Promise<void>((done) => {
          try {
            s.close(() => done());
          } catch {
            done();
          }
        });
      }
    },
    get port() {
      return entry.port;
    },
    supports: () => true,
  };
}

interface EncryptedMatterKvEnvelope {
  schemaVersion: 1;
  controllerId: string;
  kv: Record<string, Record<string, Record<string, string>>>;
  blobs: Record<string, Record<string, Record<string, string>>>;
}

/**
 * Real encrypted persistence backend for `@matter/main` `StorageDriver` & `BlobStorageDriver`,
 * sealed atomically into `matter-fabric-kv.enc` via `EncryptedStore` (`0` plaintext bytes on disk,
 * `0` disk writes on cold boot).
 */
class EncryptedMatterStorageBackend {
  controllerId: string;
  private readonly enc: EncryptedStore;
  private readonly sealedDoc: SealedDocument;
  private readonly kvByNamespace = new Map<string, Record<string, Record<string, unknown>>>();
  private readonly blobsByNamespace = new Map<string, Map<string, Map<string, Uint8Array>>>();
  private loaded = false;
  private dirty = false;
  private flushQueue: Promise<void> = Promise.resolve();
  private matterSerializer: {
    toJson: (val: unknown) => string;
    fromJson: (json: string) => unknown;
  } | null = null;

  constructor(enc: EncryptedStore, controllerId: string = DEFAULT_PERSISTENT_CONTROLLER_ID) {
    this.enc = enc;
    this.controllerId = controllerId;
    this.sealedDoc = new SealedDocument(
      join(enc.dataDir, "matter-fabric-kv.json"),
      enc,
      MATTER_FABRIC_KV_SEALED_FILE,
    );
  }

  async load(matterMod: {
    toJson: (val: unknown) => string;
    fromJson: (json: string) => unknown;
  }): Promise<void> {
    this.matterSerializer = matterMod;
    if (this.loaded) return;
    try {
      const raw = await this.enc.readEncrypted(MATTER_FABRIC_KV_SEALED_FILE);
      const parsed = JSON.parse(raw.toString("utf8")) as Partial<EncryptedMatterKvEnvelope>;
      if (parsed && parsed.schemaVersion === 1) {
        if (typeof parsed.controllerId === "string" && parsed.controllerId.trim().length > 0) {
          this.controllerId = parsed.controllerId.trim();
        }
        if (parsed.kv && typeof parsed.kv === "object") {
          for (const [ns, contexts] of Object.entries(parsed.kv)) {
            const nsStore: Record<string, Record<string, unknown>> = {};
            for (const [ctxKey, entries] of Object.entries(contexts ?? {})) {
              const ctxObj: Record<string, unknown> = {};
              for (const [k, encoded] of Object.entries(entries ?? {})) {
                if (typeof encoded === "string") {
                  ctxObj[k] = matterMod.fromJson(encoded);
                }
              }
              nsStore[ctxKey] = ctxObj;
            }
            this.kvByNamespace.set(ns, nsStore);
          }
        }
        if (parsed.blobs && typeof parsed.blobs === "object") {
          for (const [ns, contexts] of Object.entries(parsed.blobs)) {
            const nsMap = new Map<string, Map<string, Uint8Array>>();
            for (const [ctxKey, entries] of Object.entries(contexts ?? {})) {
              const ctxMap = new Map<string, Uint8Array>();
              for (const [k, b64] of Object.entries(entries ?? {})) {
                if (typeof b64 === "string") {
                  ctxMap.set(k, new Uint8Array(Buffer.from(b64, "base64")));
                }
              }
              nsMap.set(ctxKey, ctxMap);
            }
            this.blobsByNamespace.set(ns, nsMap);
          }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(
          `Failed to unseal ${MATTER_FABRIC_KV_SEALED_FILE} (fail-closed): ${withoutSecrets(
            err instanceof Error ? err.message : String(err),
          )}`,
          { cause: err },
        );
      }
    }
    this.loaded = true;
  }

  getNamespaceKv(namespace: string): Record<string, Record<string, unknown>> {
    let store = this.kvByNamespace.get(namespace);
    if (!store) {
      store = {};
      this.kvByNamespace.set(namespace, store);
    }
    return store;
  }

  getNamespaceBlobs(namespace: string): Map<string, Map<string, Uint8Array>> {
    let store = this.blobsByNamespace.get(namespace);
    if (!store) {
      store = new Map();
      this.blobsByNamespace.set(namespace, store);
    }
    return store;
  }

  markDirty(): void {
    this.dirty = true;
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    this.flushQueue = this.flushQueue
      .then(() => this.flushNow())
      .catch(() => {
        // Re-try on next explicit flush
      });
  }

  private async flushNow(): Promise<void> {
    if (!this.dirty || !this.matterSerializer) return;
    this.dirty = false;
    const toJson = this.matterSerializer.toJson;
    const kvOut: Record<string, Record<string, Record<string, string>>> = {};
    for (const [ns, contexts] of this.kvByNamespace.entries()) {
      const ctxOut: Record<string, Record<string, string>> = {};
      for (const [ctxKey, entries] of Object.entries(contexts)) {
        const entryOut: Record<string, string> = {};
        for (const [k, v] of Object.entries(entries)) {
          if (v !== undefined) {
            entryOut[k] = toJson(v);
          }
        }
        if (Object.keys(entryOut).length > 0) {
          ctxOut[ctxKey] = entryOut;
        }
      }
      kvOut[ns] = ctxOut;
    }
    const blobsOut: Record<string, Record<string, Record<string, string>>> = {};
    for (const [ns, contexts] of this.blobsByNamespace.entries()) {
      const ctxOut: Record<string, Record<string, string>> = {};
      for (const [ctxKey, entries] of contexts.entries()) {
        const entryOut: Record<string, string> = {};
        for (const [k, bytes] of entries.entries()) {
          entryOut[k] = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
        }
        if (Object.keys(entryOut).length > 0) {
          ctxOut[ctxKey] = entryOut;
        }
      }
      if (Object.keys(ctxOut).length > 0) {
        blobsOut[ns] = ctxOut;
      }
    }
    const envelope: EncryptedMatterKvEnvelope = {
      schemaVersion: 1,
      controllerId: this.controllerId,
      kv: kvOut,
      blobs: blobsOut,
    };
    await this.sealedDoc.write(`${JSON.stringify(envelope)}\n`);
  }

  async flush(): Promise<void> {
    if (this.dirty) {
      this.scheduleFlush();
    }
    await this.flushQueue;
    if (this.dirty) {
      await this.flushNow();
    }
  }
}

async function createIsolatedMatterEnvironment(
  envId: string,
  options: { loopbackOnly: boolean; encryptedBackend?: EncryptedMatterStorageBackend | null },
): Promise<MatterEnvironment> {
  const matter = await import("@matter/main");
  const nodejs = await import("@matter/nodejs");
  matter.Logger.level = matter.LogLevel.ERROR;

  const env = new matter.Environment(envId);
  // Use WebCrypto + RFC 3610 AES-128-CCM (`StandardCrypto`) so commissioning works identically
  // under both OpenSSL (Node 24) and BoringSSL (Electron 45, which omits `aes-128-ccm`).
  const crypto = new matter.StandardCrypto();
  env.set(matter.Crypto, crypto);
  env.set(matter.Entropy, crypto);

  const storage = new matter.StorageService(env);
  const backend = options.encryptedBackend ?? null;
  if (backend) {
    const activeBackend = backend;
    await activeBackend.load({
      toJson: (v) => matter.toJson(v as never),
      fromJson: matter.fromJson,
    });

    class EncryptedMatterStorageDriver extends matter.MemoryStorageDriver {
      static override id = "astra-encrypted-kv";

      static override create(namespace: { namespace: string }): EncryptedMatterStorageDriver {
        const nsStore = activeBackend.getNamespaceKv(namespace.namespace);
        const driver = new EncryptedMatterStorageDriver(nsStore as never);
        driver.initialize();
        return driver;
      }

      override set(
        contexts: string[],
        keyOrValues: string | Record<string, unknown>,
        value?: unknown,
      ): void {
        super.set(contexts, keyOrValues as never, value as never);
        activeBackend.markDirty();
      }

      override delete(contexts: string[], key: string): void {
        super.delete(contexts, key);
        activeBackend.markDirty();
      }

      override clearAll(contexts: string[]): void {
        super.clearAll(contexts);
        activeBackend.markDirty();
      }

      override async close(): Promise<void> {
        await activeBackend.flush();
        await super.close();
      }
    }

    class EncryptedMatterBlobStorageDriver extends matter.BlobStorageDriver {
      static id = "astra-encrypted-blob";
      private readonly nsBlobs: Map<string, Map<string, Uint8Array>>;

      constructor(nsBlobs: Map<string, Map<string, Uint8Array>>) {
        super();
        this.nsBlobs = nsBlobs;
      }

      static create(namespace: { namespace: string }): EncryptedMatterBlobStorageDriver {
        return new EncryptedMatterBlobStorageDriver(
          activeBackend.getNamespaceBlobs(namespace.namespace),
        );
      }

      override get initialized(): boolean {
        return true;
      }

      override initialize(): void {
        // Ready immediately from hydrated encrypted backend.
      }

      override async close(): Promise<void> {
        await activeBackend.flush();
      }

      private createContextKey(contexts: string[]): string {
        for (const ctx of contexts) {
          if (!ctx.length || ctx.includes(".")) {
            throw new matter.StorageError(
              "Context must not contain empty segments or leading or trailing dots.",
            );
          }
        }
        return contexts.join(".");
      }

      private ensureContextMap(contexts: string[]): Map<string, Uint8Array> {
        const key = this.createContextKey(contexts);
        let map = this.nsBlobs.get(key);
        if (!map) {
          map = new Map<string, Uint8Array>();
          this.nsBlobs.set(key, map);
        }
        return map;
      }

      override openBlob(contexts: string[], key: string): Blob {
        const value = this.nsBlobs.get(this.createContextKey(contexts))?.get(key);
        if (!value) return new Blob([]);
        return new Blob([Uint8Array.from(value)]);
      }

      override async writeBlobFromStream(
        contexts: string[],
        key: string,
        stream: ReadableStream<Uint8Array>,
      ): Promise<void> {
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        this.ensureContextMap(contexts).set(key, bytes);
        activeBackend.markDirty();
      }

      setBytes(contexts: string[], key: string, data: Uint8Array): void {
        this.ensureContextMap(contexts).set(key, Uint8Array.from(data));
        activeBackend.markDirty();
      }

      getBytes(contexts: string[], key: string): Uint8Array | undefined {
        return this.nsBlobs.get(this.createContextKey(contexts))?.get(key);
      }

      override delete(contexts: string[], key: string): void {
        this.nsBlobs.get(this.createContextKey(contexts))?.delete(key);
        activeBackend.markDirty();
      }

      override has(contexts: string[], key: string): boolean {
        return this.nsBlobs.get(this.createContextKey(contexts))?.has(key) ?? false;
      }

      override keys(contexts: string[]): string[] {
        const map = this.nsBlobs.get(this.createContextKey(contexts));
        return map ? [...map.keys()] : [];
      }

      override contexts(contexts: string[]): string[] {
        const contextKey = contexts.length ? this.createContextKey(contexts) : "";
        const startContextKey = contextKey.length ? `${contextKey}.` : "";
        const found: string[] = [];
        for (const key of this.nsBlobs.keys()) {
          if (key.startsWith(startContextKey)) {
            const sub = key.substring(startContextKey.length).split(".")[0];
            if (sub && !found.includes(sub)) found.push(sub);
          }
        }
        return found;
      }

      override clearAll(contexts: string[]): void {
        const contextKey = this.createContextKey(contexts);
        this.nsBlobs.delete(contextKey);
        const startContextKey = contextKey.length ? `${contextKey}.` : "";
        for (const key of [...this.nsBlobs.keys()]) {
          if (key.startsWith(startContextKey)) {
            this.nsBlobs.delete(key);
          }
        }
        activeBackend.markDirty();
      }
    }

    storage.registerDriver(
      EncryptedMatterStorageDriver as unknown as Parameters<typeof storage.registerDriver>[0],
    );
    storage.registerBlobDriver(
      EncryptedMatterBlobStorageDriver as unknown as Parameters<
        typeof storage.registerBlobDriver
      >[0],
    );
    storage.defaultDriver = EncryptedMatterStorageDriver.id;
    storage.defaultBlobDriver = EncryptedMatterBlobStorageDriver.id;
  } else {
    storage.registerDriver(matter.MemoryStorageDriver);
    storage.registerBlobDriver(
      matter.MemoryBlobStorageDriver as unknown as Parameters<typeof storage.registerBlobDriver>[0],
    );
    storage.defaultDriver = matter.MemoryStorageDriver.id;
    storage.defaultBlobDriver = matter.MemoryBlobStorageDriver.id;
  }
  env.set(matter.StorageService, storage);

  if (options.loopbackOnly) {
    class LoopbackOnlyMatterNetwork extends nodejs.NodeJsNetwork {
      override getNetInterfaces(): MatterNetworkInterface[] {
        return [{ name: "lo", type: matter.InterfaceType.Ethernet }];
      }
      override getIpMac(
        netInterface: string,
      ): MatterNetworkInterfaceDetails | undefined {
        if (netInterface !== "lo") return undefined;
        return {
          mac: "02:00:00:00:00:01",
          ipV4: ["127.0.0.1"],
          ipV6: ["::1"],
        };
      }
      override createUdpSocket(
        opts: MatterUdpSocketOptions,
      ): Promise<MatterUdpSocket> {
        if (isMulticastOrMdnsOptions(opts)) {
          return Promise.resolve(
            createLoopbackMdnsSocket({
              type: opts.type,
              ...(opts.listeningPort !== undefined ? { listeningPort: opts.listeningPort } : {}),
            }) as unknown as MatterUdpSocket,
          );
        }
        return super.createUdpSocket({
          ...opts,
          listeningAddress: opts.type === "udp6" ? "::1" : "127.0.0.1",
        });
      }
    }
    env.set(matter.Network, new LoopbackOnlyMatterNetwork());
  } else {
    env.set(matter.Network, new nodejs.NodeJsNetwork());
  }

  return env;
}

interface MatterJsRuntimeState {
  controller: Awaited<ReturnType<typeof MatterServerNode["create"]>>;
  loopbackOnly: boolean;
  peersByAddress: Map<string, MatterClientNode>;
  peersById: Map<string, MatterClientNode>;
  encryptedBackend: EncryptedMatterStorageBackend | null;
}

/**
 * Creates a real pure-Node `@matter/main` + `@matter/nodejs` (`0.17.9`) Matter 1.4 protocol
 * transport performing genuine PASE (SPAKE2+) and CASE (SIGMA1–3) encrypted UDP/mDNS exchanges.
 *
 * When `encryptedStore` is supplied, persists all `@matter/main` fabric/CASE credentials and
 * commissioned peer descriptors into encrypted `matter-fabric-kv.enc` (`0` plaintext bytes on disk)
 * so paired devices remain commissioned and actuatable across restarts without re-pairing.
 *
 * Lazily initializes the underlying `ServerNode` controller on first protocol call so cold boot
 * has ZERO network sockets, ZERO timers, and ZERO disk writes (`CLM-60`).
 */
export function createMatterJsProtocolTransport(options: {
  resolveHost?: (hostname: string) => Promise<readonly string[]>;
  controllerId?: string;
  loopbackOnly?: boolean;
  encryptedStore?: EncryptedStore | null;
} = {}): Matter14LocalTransport & { isInitialized(): boolean; close(): Promise<void> } {
  const resolveHost =
    options.resolveHost ??
    (async (hostname: string) => {
      const records = await lookup(hostname, { all: true, verbatim: true });
      return records.map((r) => r.address);
    });

  let runtime: MatterJsRuntimeState | null = null;
  let initPromise: Promise<MatterJsRuntimeState> | null = null;

  const hydratePersistedPeers = (rt: MatterJsRuntimeState): void => {
    for (const peer of rt.controller.peers) {
      rt.peersById.set(peer.id, peer);
    }
  };

  const ensureRuntime = async (preferLoopbackOnly = false): Promise<MatterJsRuntimeState> => {
    if (runtime) return runtime;
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const matter = await import("@matter/main");
      const loopbackOnly = options.loopbackOnly ?? preferLoopbackOnly;
      const encryptedBackend = options.encryptedStore
        ? new EncryptedMatterStorageBackend(
            options.encryptedStore,
            options.controllerId ?? DEFAULT_PERSISTENT_CONTROLLER_ID,
          )
        : null;
      if (encryptedBackend) {
        await encryptedBackend.load({
          toJson: (v) => matter.toJson(v as never),
          fromJson: matter.fromJson,
        });
      }
      const instanceId =
        options.controllerId ??
        (encryptedBackend ? encryptedBackend.controllerId : `astra-ctrl-${randomUUID().slice(0, 8)}`);
      const env = await createIsolatedMatterEnvironment(instanceId, {
        loopbackOnly,
        encryptedBackend,
      });

      const controller = await matter.ServerNode.create(
        matter.ServerNode.RootEndpoint.with(matter.ControllerBehavior),
        {
          id: instanceId,
          environment: env,
          network: { port: 0 },
          controller: { ble: false, ip: true },
        },
      );
      await controller.start();

      runtime = {
        controller,
        loopbackOnly,
        peersByAddress: new Map(),
        peersById: new Map(),
        encryptedBackend,
      };
      hydratePersistedPeers(runtime);
      return runtime;
    })().catch((err: unknown) => {
      initPromise = null;
      throw err;
    });
    return initPromise;
  };

  const resolveLanConnectIp = async (rawHost: string): Promise<string> => {
    const check = validateMatterLanHost(rawHost);
    if (!check.ok) {
      throw new Matter14PolicyError(check.code, check.reason);
    }
    if (check.kind !== "mdns-local") {
      return check.host;
    }
    const addrs = await resolveHost(check.host);
    if (addrs.length === 0) {
      throw new Matter14PolicyError(
        "MATTER_NON_LAN_HOST_BLOCKED",
        `mDNS host "${check.host}" did not resolve to any LAN IP.`,
      );
    }
    let firstIp = "";
    for (const ip of addrs) {
      const ipCheck = validateMatterLanHost(ip);
      if (!ipCheck.ok || ipCheck.kind === "mdns-local") {
        throw new Matter14PolicyError(
          "MATTER_NON_LAN_HOST_BLOCKED",
          `DNS rebinding blocked: "${check.host}" resolved to non-LAN IP "${ip}".`,
        );
      }
      if (!firstIp) firstIp = ipCheck.host;
    }
    return firstIp;
  };

  const findEndpointForClusters = (
    peer: MatterClientNode,
    clusters: readonly ResolvedMatter14Cluster[],
    preferredEndpointId: number,
  ): number => {
    const requiredKeys = clusters
      .map((c) => behaviorKeyForCluster(c.id))
      .filter((k): k is string => k !== null);

    const endpoints = [...peer.endpoints].filter((ep) => ep.number > 0);
    // Exact full-match endpoint first (prefer tightest cluster-set match on multi-endpoint bridges)
    const fullMatches = endpoints.filter((ep) => {
      const supported = ep.behaviors.supported as Record<string, unknown>;
      return requiredKeys.length > 0 && requiredKeys.every((k) => k in supported);
    });
    if (fullMatches.length > 0) {
      fullMatches.sort(
        (a, b) =>
          Object.keys(a.behaviors.supported as Record<string, unknown>).length -
          Object.keys(b.behaviors.supported as Record<string, unknown>).length,
      );
      const best = fullMatches[0];
      if (best) return best.number;
    }
    // Preferred endpoint if it supports at least one requested cluster
    const pref = endpoints.find((ep) => ep.number === preferredEndpointId);
    if (pref) {
      const supported = pref.behaviors.supported as Record<string, unknown>;
      if (requiredKeys.some((k) => k in supported)) {
        return pref.number;
      }
    }
    // Any endpoint supporting the first requested cluster
    const firstKey = requiredKeys[0];
    if (firstKey) {
      const fallback = endpoints.find(
        (ep) => firstKey in (ep.behaviors.supported as Record<string, unknown>),
      );
      if (fallback) return fallback.number;
    }
    return preferredEndpointId;
  };

  const getCommissionedPeer = async (
    device: CommissionedMatter14Device,
  ): Promise<MatterClientNode> => {
    const connectIp = await resolveLanConnectIp(device.host);
    const isLoopbackIp = connectIp === "127.0.0.1" || connectIp === "::1";
    const rt = await ensureRuntime(isLoopbackIp);
    hydratePersistedPeers(rt);
    const addrKey = `${connectIp}:${device.port}`;
    if (device.matterPeerId) {
      const existing = rt.peersById.get(device.matterPeerId);
      if (existing) {
        rt.peersByAddress.set(addrKey, existing);
        return existing;
      }
    }
    const byAddr = rt.peersByAddress.get(addrKey);
    if (byAddr) return byAddr;
    // If exactly one hydrated peer exists in persisted fabric storage and this device was
    // commissioned prior to restart, bind it directly without requiring re-pairing.
    if (device.fabricCommissioned && rt.peersById.size === 1) {
      const sole = [...rt.peersById.values()][0];
      if (sole) {
        rt.peersByAddress.set(addrKey, sole);
        return sole;
      }
    }
    throw new Matter14PolicyError(
      "MATTER_TRANSPORT_ERROR",
      `Matter peer for "${device.nodeId}" (${addrKey}) is not currently commissioned in this session.`,
    );
  };

  const refreshClusterStateOverCase = async (
    peer: MatterClientNode,
    endpointId: number,
    clusterId: number,
  ): Promise<void> => {
    const { Read } = await import("@matter/main/protocol");
    const req = Read({
      attributes: [
        {
          endpointId: endpointId as never,
          clusterId: clusterId as never,
        },
      ],
    });
    for await (const _chunk of peer.interaction.read(req)) {
      // Consumes the live CASE ReadResponse so ClientStructure state reflects live remote values.
      void _chunk;
    }
  };

  const extractClusterAttributes = async (
    peer: MatterClientNode,
    endpointId: number,
    cluster: ResolvedMatter14Cluster,
  ): Promise<Record<string, unknown>> => {
    const behaviors = await import("@matter/main/behaviors");
    const ep = peer.endpoints.for(endpointId);

    switch (cluster.id) {
      case MATTER_1_4_CLUSTERS.OnOff: {
        const st = ep.stateOf(behaviors.OnOffClient);
        return { onOff: Boolean(st.onOff) };
      }
      case MATTER_1_4_CLUSTERS.LevelControl: {
        const st = ep.stateOf(behaviors.LevelControlClient);
        return { currentLevel: Number(st.currentLevel ?? 0) };
      }
      case MATTER_1_4_CLUSTERS.ColorControl: {
        const st = ep.stateOf(behaviors.ColorControlClient) as Record<string, unknown>;
        return {
          colorTemperatureMireds: Number(st["colorTemperatureMireds"] ?? 370),
          currentHue: Number(st["currentHue"] ?? 0),
          currentSaturation: Number(st["currentSaturation"] ?? 0),
        };
      }
      case MATTER_1_4_CLUSTERS.Thermostat: {
        const st = ep.stateOf(behaviors.ThermostatClient) as Record<string, unknown>;
        const localTemp = typeof st["localTemperature"] === "number" ? st["localTemperature"] : null;
        return {
          localTemperature: localTemp,
          localTemperatureCelsius:
            localTemp !== null ? Number((localTemp / 100).toFixed(2)) : null,
          occupiedHeatingSetpoint:
            typeof st["occupiedHeatingSetpoint"] === "number"
              ? st["occupiedHeatingSetpoint"]
              : null,
          occupiedCoolingSetpoint:
            typeof st["occupiedCoolingSetpoint"] === "number"
              ? st["occupiedCoolingSetpoint"]
              : null,
          systemMode: st["systemMode"] ?? null,
        };
      }
      case MATTER_1_4_CLUSTERS.TemperatureMeasurement: {
        const st = ep.stateOf(behaviors.TemperatureMeasurementClient);
        const mv = typeof st.measuredValue === "number" ? st.measuredValue : 0;
        return {
          measuredValue: mv,
          celsius: Number((mv / 100).toFixed(2)),
        };
      }
      case MATTER_1_4_CLUSTERS.RelativeHumidityMeasurement: {
        const st = ep.stateOf(behaviors.RelativeHumidityMeasurementClient);
        const mv = typeof st.measuredValue === "number" ? st.measuredValue : 0;
        return {
          measuredValue: mv,
          relativeHumidityPct: Number((mv / 100).toFixed(2)),
        };
      }
      case MATTER_1_4_CLUSTERS.OccupancySensing: {
        const st = ep.stateOf(behaviors.OccupancySensingClient);
        return { occupancy: Boolean(st.occupancy?.occupied) };
      }
      case MATTER_1_4_CLUSTERS.BooleanState: {
        const st = ep.stateOf(behaviors.BooleanStateClient);
        return { stateValue: Boolean(st.stateValue) };
      }
      case MATTER_1_4_CLUSTERS.ElectricalPowerMeasurement: {
        const st = ep.stateOf(behaviors.ElectricalPowerMeasurementClient) as Record<string, unknown>;
        return {
          activePowerMw: Number(st["activePower"] ?? 0),
          voltageMv: Number(st["voltage"] ?? 0),
          activeCurrentMa: Number(st["activeCurrent"] ?? 0),
        };
      }
      case MATTER_1_4_CLUSTERS.ElectricalEnergyMeasurement: {
        const st = ep.stateOf(behaviors.ElectricalEnergyMeasurementClient) as Record<
          string,
          unknown
        >;
        const imp = st["cumulativeEnergyImported"] as { energy?: number | bigint } | undefined;
        const exp = st["cumulativeEnergyExported"] as { energy?: number | bigint } | undefined;
        // Matter ElectricalEnergyMeasurement energy is in mWh; expose Wh + mWh cleanly.
        const impMwh = Number(imp?.energy ?? 0);
        const expMwh = Number(exp?.energy ?? 0);
        return {
          cumulativeEnergyImportedMwh: impMwh,
          cumulativeEnergyExportedMwh: expMwh,
          cumulativeEnergyImportedWh: Math.round(impMwh / 1000),
          cumulativeEnergyExportedWh: Math.round(expMwh / 1000),
        };
      }
      default:
        throw new Matter14PolicyError(
          "MATTER_CLUSTER_UNSUPPORTED",
          `Cluster ${cluster.name} (0x${cluster.id.toString(16)}) has no CASE reader.`,
        );
    }
  };

  return {
    transportKind: "matter-js-pase-case",
    isInitialized: () => runtime !== null,

    async commissionPeer(input): Promise<Matter14CommissionTransportResult> {
      const connectIp = await resolveLanConnectIp(input.connectHost);
      const isLoopbackIp = connectIp === "127.0.0.1" || connectIp === "::1";
      const rt = await ensureRuntime(isLoopbackIp);
      const addrKey = `${connectIp}:${input.device.port}`;

      let peer = rt.peersByAddress.get(addrKey);
      if (!peer) {
        try {
          const descriptor: {
            addresses: Array<{ type: "udp"; ip: string; port: number }>;
            discriminator?: number;
          } = {
            addresses: [{ type: "udp", ip: connectIp, port: input.device.port }],
            ...(input.discriminator !== undefined ? { discriminator: input.discriminator } : {}),
          };
          peer = await rt.controller.peers.forDescriptor(descriptor);
          await peer.commission({
            passcode: input.passcode,
            ...(input.discriminator !== undefined ? { discriminator: input.discriminator } : {}),
            autoSubscribe: false,
          });
          rt.peersByAddress.set(addrKey, peer);
          rt.peersById.set(peer.id, peer);
          await rt.encryptedBackend?.flush();
        } catch (err) {
          throw new Matter14PolicyError(
            "MATTER_TRANSPORT_ERROR",
            `Matter PASE/CASE commissioning failed for ${addrKey}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      const resolvedEndpointId = findEndpointForClusters(
        peer,
        input.device.clusters,
        input.device.endpointId,
      );
      return {
        matterPeerId: peer.id,
        resolvedEndpointId,
        fabricCommissioned: true,
        transportKind: "matter-js-pase-case",
        resolvedHost: connectIp,
        resolvedPort: input.device.port,
      };
    },

    async readCluster(device, cluster): Promise<Record<string, unknown>> {
      const peer = await getCommissionedPeer(device);
      try {
        await refreshClusterStateOverCase(peer, device.endpointId, cluster.id);
        return await extractClusterAttributes(peer, device.endpointId, cluster);
      } catch (err) {
        if (err instanceof Matter14PolicyError) throw err;
        throw new Matter14PolicyError(
          "MATTER_TRANSPORT_ERROR",
          `Matter CASE read failed on ${device.nodeId}/${cluster.name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },

    async invokeCommand(device, cluster, command, args): Promise<Record<string, unknown>> {
      const peer = await getCommissionedPeer(device);
      const behaviors = await import("@matter/main/behaviors");
      const ep = peer.endpoints.for(device.endpointId);

      try {
        if (cluster.id === MATTER_1_4_CLUSTERS.OnOff) {
          const cmds = ep.commandsOf(behaviors.OnOffClient);
          if (command === "on") await cmds.on();
          else if (command === "off") await cmds.off();
          else if (command === "toggle") await cmds.toggle();
        } else if (cluster.id === MATTER_1_4_CLUSTERS.LevelControl && command === "moveToLevel") {
          const cmds = ep.commandsOf(behaviors.LevelControlClient);
          await cmds.moveToLevel({
            level: Number(args["level"] ?? 0),
            transitionTime: Number(args["transitionTimeDs"] ?? 0),
            optionsMask: {},
            optionsOverride: {},
          });
        } else if (cluster.id === MATTER_1_4_CLUSTERS.ColorControl) {
          const cmds = ep.commandsOf(behaviors.ColorControlClient) as unknown as {
            moveToColorTemperature(req: Record<string, unknown>): Promise<void>;
            moveToHueAndSaturation(req: Record<string, unknown>): Promise<void>;
          };
          if (command === "moveToColorTemperature") {
            await cmds.moveToColorTemperature({
              colorTemperatureMireds: Number(args["colorTemperatureMireds"] ?? 370),
              transitionTime: 0,
              optionsMask: {},
              optionsOverride: {},
            });
          } else if (command === "moveToHueAndSaturation") {
            await cmds.moveToHueAndSaturation({
              hue: Number(args["hue"] ?? 0),
              saturation: Number(args["saturation"] ?? 0),
              transitionTime: 0,
              optionsMask: {},
              optionsOverride: {},
            });
          }
        } else if (cluster.id === MATTER_1_4_CLUSTERS.Thermostat && command === "setpointRaiseLower") {
          const cmds = ep.commandsOf(behaviors.ThermostatClient) as unknown as {
            setpointRaiseLower(req: { mode: number; amount: number }): Promise<void>;
          };
          await cmds.setpointRaiseLower({
            mode: Number(args["mode"] ?? 0),
            amount: Number(args["amount"] ?? 0),
          });
        } else {
          throw new Matter14PolicyError(
            "MATTER_INVALID_COMMAND",
            `Unsupported Matter CASE command ${cluster.name}.${command}.`,
          );
        }

        await refreshClusterStateOverCase(peer, device.endpointId, cluster.id);
        return await extractClusterAttributes(peer, device.endpointId, cluster);
      } catch (err) {
        if (err instanceof Matter14PolicyError) throw err;
        throw new Matter14PolicyError(
          "MATTER_TRANSPORT_ERROR",
          `Matter CASE invoke failed on ${device.nodeId}/${cluster.name}.${command}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },

    async close(): Promise<void> {
      const current = runtime;
      runtime = null;
      initPromise = null;
      if (current) {
        current.peersByAddress.clear();
        current.peersById.clear();
        await current.encryptedBackend?.flush();
        await current.controller.close();
        await current.encryptedBackend?.flush();
      }
    },
  };
}

// ─── Sealed Persistence Schema (`matter-fabric.enc`) ─────────────────────────

const PersistedMatterDeviceSchema = z.object({
  nodeId: z.string().min(1).max(64),
  name: z.string().min(1).max(80),
  roomId: z.string().max(64).nullable(),
  host: z.string().min(1).max(255),
  hostKind: z.enum(["ipv4-lan", "ipv6-lan", "mdns-local"]),
  port: z.number().int().min(1).max(65535),
  endpointId: z.number().int().min(1).max(65534),
  clusterIds: z.array(z.number().int()).min(1).max(32),
  matterVersion: z.enum(["1.4", "1.5.1-experimental-camera"]),
  capabilityScopes: z.array(z.enum(["read", "actuate", "camera_webrtc_ram_only"])).min(1).max(4),
  commissionedAtMs: z.number().int().min(0),
  matterPeerId: z.string().max(128).nullable().optional(),
  fabricCommissioned: z.boolean().optional(),
});

const PersistedMatterFabricSchema = z.object({
  schemaVersion: z.literal(1),
  experimentalMatterCameras: z.boolean(),
  devices: z.array(PersistedMatterDeviceSchema).max(256),
  updatedAt: z.string().min(1).max(64),
});

// ─── Main Real Matter 1.4 (+ Experimental 1.5.1 Camera) Local Controller ────

export class Matter14LocalController {
  private readonly devices = new Map<string, CommissionedMatter14Device>();
  private readonly auditLog: Matter14AuditEntry[] = [];
  private readonly activeWebRtcSessions = new Map<
    number,
    { nodeId: string; peerHost: string; peerPort: number; createdAtMs: number }
  >();
  private readonly transport: Matter14LocalTransport;
  private readonly defaultTransportHandle:
    | (Matter14LocalTransport & { isInitialized(): boolean; close(): Promise<void> })
    | null;
  private readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
  private readonly isHandsOff: () => boolean;
  private readonly confirmMutation?: (req: Matter14ConfirmRequest) => Promise<boolean> | boolean;
  private readonly nowMs: () => number;
  private readonly maxAuditEntries: number;
  private readonly enc: EncryptedStore | null;
  private readonly sealedDoc: SealedDocument | null;
  private experimentalMatterCameras: boolean;
  private nextWebRtcSessionId = 1;
  private loaded = false;

  constructor(options: Matter14ControllerOptions = {}) {
    this.resolveHost = options.resolveHost;
    this.enc = options.encryptedStore ?? null;
    if (options.transport) {
      this.transport = options.transport;
      this.defaultTransportHandle = null;
    } else {
      const realTransport = createMatterJsProtocolTransport({
        ...(options.resolveHost ? { resolveHost: options.resolveHost } : {}),
        ...(this.enc ? { encryptedStore: this.enc } : {}),
      });
      this.transport = realTransport;
      this.defaultTransportHandle = realTransport;
    }
    this.isHandsOff = options.isHandsOff ?? (() => false);
    this.confirmMutation = options.confirmMutation;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.maxAuditEntries =
      typeof options.maxAuditEntries === "number" && Number.isFinite(options.maxAuditEntries)
        ? Math.max(16, Math.trunc(options.maxAuditEntries))
        : 500;
    this.experimentalMatterCameras =
      options.experimentalMatterCameras === true ? true : MATTER_EXPERIMENTAL_CAMERAS_DEFAULT;
    this.sealedDoc = this.enc
      ? new SealedDocument(
          join(this.enc.dataDir, "matter-fabric.json"),
          this.enc,
          MATTER_FABRIC_STATE_SEALED_FILE,
        )
      : null;
  }

  /** Lazily loads sealed Matter fabric metadata from `matter-fabric.enc` (zero writes on boot). */
  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.enc) {
      try {
        const raw = await this.enc.readEncrypted(MATTER_FABRIC_STATE_SEALED_FILE);
        const parsed = PersistedMatterFabricSchema.safeParse(JSON.parse(raw.toString("utf8")));
        if (parsed.success) {
          this.experimentalMatterCameras = parsed.data.experimentalMatterCameras;
          for (const d of parsed.data.devices) {
            const clusters: ResolvedMatter14Cluster[] = [];
            for (const cid of d.clusterIds) {
              try {
                clusters.push(
                  resolveMatter14Cluster(cid, {
                    experimentalMatterCameras: this.experimentalMatterCameras,
                  }),
                );
              } catch {
                // Skip clusters no longer permitted by active policy.
              }
            }
            if (clusters.length > 0 && !this.devices.has(d.nodeId)) {
              this.devices.set(d.nodeId, {
                nodeId: d.nodeId,
                name: d.name,
                roomId: d.roomId,
                host: d.host,
                hostKind: d.hostKind,
                port: d.port,
                endpointId: d.endpointId,
                clusters,
                matterVersion: d.matterVersion,
                transportKind: this.transport.transportKind ?? "custom-transport",
                matterPeerId: d.matterPeerId ?? null,
                fabricCommissioned: d.fabricCommissioned === true,
                capabilityScopes: d.capabilityScopes,
                commissionedAtMs: d.commissionedAtMs,
              });
            }
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new Error(
            `Failed to unseal ${MATTER_FABRIC_STATE_SEALED_FILE} (fail-closed): ${withoutSecrets(
              err instanceof Error ? err.message : String(err),
            )}`,
            { cause: err },
          );
        }
      }
    }
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    if (!this.sealedDoc) return;
    const payload = {
      schemaVersion: 1 as const,
      experimentalMatterCameras: this.experimentalMatterCameras,
      devices: [...this.devices.values()].map((d) => ({
        nodeId: d.nodeId,
        name: d.name,
        roomId: d.roomId,
        host: d.host,
        hostKind: d.hostKind,
        port: d.port,
        endpointId: d.endpointId,
        clusterIds: d.clusters.map((c) => c.id),
        matterVersion: d.matterVersion,
        capabilityScopes: [...d.capabilityScopes],
        commissionedAtMs: d.commissionedAtMs,
        matterPeerId: d.matterPeerId,
        fabricCommissioned: d.fabricCommissioned,
      })),
      updatedAt: new Date(this.nowMs()).toISOString(),
    };
    await this.sealedDoc.write(`${JSON.stringify(payload, null, 2)}\n`);
  }

  getExperimentalMatterCameras(): boolean {
    return this.experimentalMatterCameras;
  }

  async setExperimentalMatterCameras(
    enabled: boolean,
    options: { captainOptIn?: boolean } = {},
  ): Promise<boolean> {
    await this.load();
    if (enabled && options.captainOptIn !== true) {
      throw new Matter14PolicyError(
        "MATTER_1_5_CAMERAS_DEFERRED",
        "Experimental Matter 1.5.1 WebRTC cameras require explicit { captainOptIn: true }.",
      );
    }
    this.experimentalMatterCameras = enabled === true;
    if (!this.experimentalMatterCameras) {
      this.activeWebRtcSessions.clear();
    }
    await this.persist();
    return this.experimentalMatterCameras;
  }

  private recordAudit(entry: Omit<Matter14AuditEntry, "auditId" | "timestampMs">): Matter14AuditEntry {
    const full: Matter14AuditEntry = {
      auditId: `mat-${randomUUID().slice(0, 12)}`,
      timestampMs: this.nowMs(),
      ...entry,
      reason: withoutSecrets(entry.reason).slice(0, 260),
    };
    this.auditLog.push(full);
    if (this.auditLog.length > this.maxAuditEntries) {
      this.auditLog.shift();
    }
    return full;
  }

  /**
   * Commissions a local-LAN Matter 1.4 device (or experimental 1.5.1 camera when explicitly
   * opted in) over real `@matter/main` PASE + CASE cryptographic commissioning.
   */
  async commissionDevice(spec: Matter14DeviceSpec): Promise<CommissionedMatter14Device> {
    await this.load();
    const nodeId = typeof spec?.nodeId === "string" ? spec.nodeId.trim() : "";
    if (!SAFE_NODE_ID_RE.test(nodeId)) {
      throw new Matter14PolicyError("MATTER_INVALID_COMMAND", `Invalid Matter nodeId "${nodeId}".`);
    }

    const hostCheck = validateMatterLanHost(spec.host);
    if (!hostCheck.ok) {
      this.recordAudit({
        operation: "commission",
        nodeId,
        host: String(spec.host ?? ""),
        allowed: false,
        code: hostCheck.code,
        reason: hostCheck.reason,
      });
      throw new Matter14PolicyError(hostCheck.code, hostCheck.reason);
    }

    let connectHost = hostCheck.host;
    if (hostCheck.kind === "mdns-local" && this.resolveHost) {
      const resolved = await this.resolveHost(hostCheck.host);
      if (resolved.length === 0) {
        const reason = `mDNS host "${hostCheck.host}" resolved to no LAN IP addresses.`;
        this.recordAudit({
          operation: "commission",
          nodeId,
          host: hostCheck.host,
          allowed: false,
          code: "MATTER_NON_LAN_HOST_BLOCKED",
          reason,
        });
        throw new Matter14PolicyError("MATTER_NON_LAN_HOST_BLOCKED", reason);
      }
      let firstIp = "";
      for (const ip of resolved) {
        const ipCheck = validateMatterLanHost(ip);
        if (!ipCheck.ok || ipCheck.kind === "mdns-local") {
          const reason = `DNS rebinding rejected: "${hostCheck.host}" resolved to non-LAN IP "${ip}".`;
          this.recordAudit({
            operation: "commission",
            nodeId,
            host: hostCheck.host,
            allowed: false,
            code: "MATTER_NON_LAN_HOST_BLOCKED",
            reason,
          });
          throw new Matter14PolicyError("MATTER_NON_LAN_HOST_BLOCKED", reason);
        }
        if (!firstIp) firstIp = ipCheck.host;
      }
      connectHost = firstIp;
    }

    const isCamDevice = isMatter15CameraDeviceType(spec.deviceType);
    if (isCamDevice && !this.experimentalMatterCameras) {
      const reason = `Matter 1.5/1.5.1 camera device type "${String(spec.deviceType)}" is blocked while experimentalMatterCameras=false.`;
      this.recordAudit({
        operation: "commission",
        nodeId,
        host: hostCheck.host,
        allowed: false,
        code: "MATTER_1_5_CAMERAS_DEFERRED",
        reason,
      });
      throw new Matter14PolicyError("MATTER_1_5_CAMERAS_DEFERRED", reason);
    }

    if (!Array.isArray(spec.clusters) || spec.clusters.length === 0) {
      throw new Matter14PolicyError(
        "MATTER_CLUSTER_UNSUPPORTED",
        "Matter device must declare at least one supported Matter cluster.",
      );
    }

    const resolvedClusters: ResolvedMatter14Cluster[] = [];
    const seen = new Set<number>();
    for (const rawCluster of spec.clusters) {
      try {
        const resolved = resolveMatter14Cluster(rawCluster, {
          experimentalMatterCameras: this.experimentalMatterCameras,
        });
        if (!seen.has(resolved.id)) {
          seen.add(resolved.id);
          resolvedClusters.push(resolved);
        }
      } catch (err) {
        const policyErr =
          err instanceof Matter14PolicyError
            ? err
            : new Matter14PolicyError("MATTER_CLUSTER_UNSUPPORTED", String(err));
        this.recordAudit({
          operation: "commission",
          nodeId,
          host: hostCheck.host,
          cluster: String(rawCluster),
          allowed: false,
          code: policyErr.code,
          reason: policyErr.message,
        });
        throw policyErr;
      }
    }

    const port = spec.port === undefined ? DEFAULT_MATTER_PORT : spec.port;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Matter14PolicyError(
        "MATTER_INVALID_COMMAND",
        `Invalid Matter port ${String(spec.port)}.`,
      );
    }
    const endpointId = spec.endpointId === undefined ? 1 : spec.endpointId;
    if (
      typeof endpointId !== "number" ||
      !Number.isInteger(endpointId) ||
      endpointId < 1 ||
      endpointId > 65534
    ) {
      throw new Matter14PolicyError(
        "MATTER_INVALID_COMMAND",
        `Invalid Matter endpointId ${String(spec.endpointId)}.`,
      );
    }

    let passcode = spec.passcode;
    let discriminator = spec.discriminator;
    let shortDiscriminator: number | undefined;
    if (typeof spec.pairingCode === "string" && spec.pairingCode.trim()) {
      const parsedCode = await parseMatterPairingCode(spec.pairingCode);
      passcode = parsedCode.passcode;
      discriminator = parsedCode.discriminator ?? discriminator;
      shortDiscriminator = parsedCode.shortDiscriminator;
    }

    const hasCameraClusters = resolvedClusters.some((c) => c.experimentalCamera === true);
    const defaultScopes: MatterCapabilityScope[] = hasCameraClusters
      ? ["read", "camera_webrtc_ram_only"]
      : ["read", "actuate"];
    const capabilityScopes: readonly MatterCapabilityScope[] =
      Array.isArray(spec.capabilityScopes) && spec.capabilityScopes.length > 0
        ? [...new Set(spec.capabilityScopes)]
        : defaultScopes;

    let device: CommissionedMatter14Device = {
      nodeId,
      name: (typeof spec.name === "string" ? spec.name.trim().slice(0, 80) : "") || nodeId,
      roomId: typeof spec.roomId === "string" ? spec.roomId.trim().slice(0, 64) || null : null,
      host: hostCheck.host,
      hostKind: hostCheck.kind,
      port,
      endpointId,
      clusters: resolvedClusters,
      matterVersion: hasCameraClusters ? "1.5.1-experimental-camera" : MATTER_SPEC_VERSION,
      transportKind: this.transport.transportKind ?? "custom-transport",
      matterPeerId: null,
      fabricCommissioned: false,
      capabilityScopes,
      commissionedAtMs: this.nowMs(),
    };

    // Perform REAL @matter/main PASE + CASE commissioning over UDP when transport supports it
    const isLoopback = connectHost === "127.0.0.1" || connectHost === "::1";
    const effectivePasscode =
      typeof passcode === "number" && Number.isInteger(passcode) && passcode > 0
        ? passcode
        : isLoopback
          ? DEFAULT_LOOPBACK_TEST_PASSCODE
          : undefined;

    if (this.transport.commissionPeer && effectivePasscode !== undefined) {
      const commissioned = await this.transport.commissionPeer({
        device,
        connectHost,
        passcode: effectivePasscode,
        ...(discriminator !== undefined
          ? { discriminator }
          : isLoopback
            ? { discriminator: DEFAULT_LOOPBACK_TEST_DISCRIMINATOR }
            : {}),
        ...(shortDiscriminator !== undefined ? { shortDiscriminator } : {}),
        ...(spec.pairingCode ? { pairingCode: spec.pairingCode } : {}),
      });
      device = {
        ...device,
        endpointId: commissioned.resolvedEndpointId,
        matterPeerId: commissioned.matterPeerId,
        fabricCommissioned: commissioned.fabricCommissioned,
        transportKind: commissioned.transportKind,
      };
    }

    this.devices.set(nodeId, device);
    await this.persist();
    this.recordAudit({
      operation: "commission",
      nodeId: device.nodeId,
      host: device.host,
      cluster: resolvedClusters.map((c) => c.name).join(","),
      allowed: true,
      reason: device.fabricCommissioned
        ? `Commissioned local-LAN Matter ${device.matterVersion} node "${device.name}" over PASE/CASE (peer=${device.matterPeerId ?? "direct"}).`
        : `Registered local-LAN Matter ${device.matterVersion} node "${device.name}" (pairing code pending live handshake).`,
    });
    return device;
  }

  /**
   * Commissions a Matter 1.4 device using a real Matter 11/21-digit manual code or `MT:...` QR code.
   */
  async commissionWithPairingCode(input: {
    readonly pairingCode: string;
    readonly nodeId?: string;
    readonly name: string;
    readonly host: string;
    readonly port?: number;
    readonly roomId?: string;
    readonly clusters?: readonly (number | string)[];
    readonly capabilityScopes?: readonly MatterCapabilityScope[];
  }): Promise<CommissionedMatter14Device> {
    const parsed = await parseMatterPairingCode(input.pairingCode);
    const nodeId =
      input.nodeId?.trim() ||
      `matter-${input.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32) || "node"}-${randomUUID().slice(0, 6)}`;
    return this.commissionDevice({
      nodeId,
      name: input.name,
      ...(input.roomId ? { roomId: input.roomId } : {}),
      host: input.host,
      ...(input.port !== undefined ? { port: input.port } : {}),
      clusters: input.clusters && input.clusters.length > 0 ? input.clusters : [MATTER_1_4_CLUSTERS.OnOff],
      pairingCode: parsed.raw,
      passcode: parsed.passcode,
      ...(parsed.discriminator !== undefined ? { discriminator: parsed.discriminator } : {}),
      ...(input.capabilityScopes ? { capabilityScopes: input.capabilityScopes } : {}),
    });
  }

  listDevices(): CommissionedMatter14Device[] {
    return [...this.devices.values()];
  }

  getDevice(nodeId: string): CommissionedMatter14Device | null {
    return this.devices.get(nodeId) ?? null;
  }

  async removeDevice(nodeId: string): Promise<boolean> {
    await this.load();
    const existing = this.devices.get(nodeId);
    const deleted = this.devices.delete(nodeId);
    if (deleted && existing) {
      await this.persist();
      this.recordAudit({
        operation: "remove",
        nodeId: existing.nodeId,
        host: existing.host,
        allowed: true,
        reason: `Removed Matter device "${existing.name}" from Astra fabric registry.`,
      });
    }
    return deleted;
  }

  /**
   * Auto-readable attribute query for Matter 1.4 sensors, lighting, thermostat, and energy clusters.
   */
  async readCluster(nodeId: string, cluster: number | string): Promise<Matter14ReadResult> {
    await this.load();
    let resolved: ResolvedMatter14Cluster;
    try {
      resolved = resolveMatter14Cluster(cluster, {
        experimentalMatterCameras: this.experimentalMatterCameras,
      });
    } catch (err) {
      const policyErr =
        err instanceof Matter14PolicyError
          ? err
          : new Matter14PolicyError("MATTER_CLUSTER_UNSUPPORTED", String(err));
      this.recordAudit({
        operation: "read",
        nodeId,
        host: this.devices.get(nodeId)?.host ?? "unknown",
        cluster: String(cluster),
        allowed: false,
        code: policyErr.code,
        reason: policyErr.message,
      });
      throw policyErr;
    }

    const device = this.devices.get(nodeId);
    if (!device) {
      throw new Matter14PolicyError("MATTER_UNKNOWN_DEVICE", `Unknown Matter node "${nodeId}".`);
    }
    if (!device.capabilityScopes.includes("read")) {
      throw new Matter14PolicyError(
        "MATTER_CAPABILITY_DENIED",
        `Device "${nodeId}" does not grant the "read" capability scope.`,
      );
    }
    if (!device.clusters.some((c) => c.id === resolved.id)) {
      throw new Matter14PolicyError(
        "MATTER_CLUSTER_UNSUPPORTED",
        `Node "${nodeId}" does not expose cluster ${resolved.name} (0x${resolved.id.toString(16)}).`,
      );
    }

    const attributes = await this.transport.readCluster(device, resolved);
    this.recordAudit({
      operation: "read",
      nodeId: device.nodeId,
      host: device.host,
      cluster: `${resolved.name}(0x${resolved.id.toString(16)})`,
      allowed: true,
      reason: "Auto-allowed read-only Matter 1.4 CASE cluster attribute query.",
    });
    return {
      ok: true,
      nodeId: device.nodeId,
      clusterId: resolved.id,
      clusterName: resolved.name,
      endpointId: device.endpointId,
      attributes,
      transportKind: device.transportKind,
      readAtMs: this.nowMs(),
    };
  }

  /**
   * Captain-permission-gated actuator command invocation for Matter 1.4 lighting, plug, and
   * thermostat clusters. Rejects read-only sensor clusters, hands-off mode, missing capability
   * scope, and unconfirmed calls fail-closed.
   */
  async invokeCommand(
    nodeId: string,
    cluster: number | string,
    command: Matter14CommandName,
    args: Record<string, unknown> = {},
    options: {
      confirm?: (req: Matter14ConfirmRequest) => Promise<boolean> | boolean;
      handsOff?: boolean;
    } = {},
  ): Promise<Matter14InvokeResult> {
    await this.load();
    let resolved: ResolvedMatter14Cluster;
    try {
      resolved = resolveMatter14Cluster(cluster, {
        experimentalMatterCameras: this.experimentalMatterCameras,
      });
    } catch (err) {
      const policyErr =
        err instanceof Matter14PolicyError
          ? err
          : new Matter14PolicyError("MATTER_CLUSTER_UNSUPPORTED", String(err));
      this.recordAudit({
        operation: "invoke",
        nodeId,
        host: this.devices.get(nodeId)?.host ?? "unknown",
        cluster: String(cluster),
        command,
        allowed: false,
        code: policyErr.code,
        reason: policyErr.message,
      });
      throw policyErr;
    }

    const device = this.devices.get(nodeId);
    if (!device) {
      throw new Matter14PolicyError("MATTER_UNKNOWN_DEVICE", `Unknown Matter node "${nodeId}".`);
    }
    if (!device.capabilityScopes.includes("actuate")) {
      const reason = `Capability rule denied actuation on "${device.name}" (missing "actuate" scope).`;
      this.recordAudit({
        operation: "invoke",
        nodeId: device.nodeId,
        host: device.host,
        cluster: resolved.name,
        command,
        allowed: false,
        code: "MATTER_CAPABILITY_DENIED",
        reason,
      });
      throw new Matter14PolicyError("MATTER_CAPABILITY_DENIED", reason);
    }
    if (resolved.readOnly || !ACTUATOR_CLUSTER_IDS.has(resolved.id)) {
      const reason = `Cluster ${resolved.name} (0x${resolved.id.toString(16)}) is strictly read-only.`;
      this.recordAudit({
        operation: "invoke",
        nodeId: device.nodeId,
        host: device.host,
        cluster: resolved.name,
        command,
        allowed: false,
        code: "MATTER_READ_ONLY_CLUSTER",
        reason,
      });
      throw new Matter14PolicyError("MATTER_READ_ONLY_CLUSTER", reason);
    }
    if (!device.clusters.some((c) => c.id === resolved.id)) {
      throw new Matter14PolicyError(
        "MATTER_CLUSTER_UNSUPPORTED",
        `Node "${nodeId}" does not expose actuator cluster ${resolved.name}.`,
      );
    }

    const allowedCommands = CLUSTER_ALLOWED_COMMANDS[resolved.id];
    if (!allowedCommands?.has(command)) {
      throw new Matter14PolicyError(
        "MATTER_INVALID_COMMAND",
        `Command "${command}" is not supported on Matter 1.4 cluster ${resolved.name}.`,
      );
    }
    const cleanArgs = validateCommandArgs(resolved.id, command, args);

    if (options.handsOff === true || this.isHandsOff()) {
      const reason = `Hands-off mode blocked Matter 1.4 mutation ${resolved.name}.${command} on "${device.name}".`;
      this.recordAudit({
        operation: "invoke",
        nodeId: device.nodeId,
        host: device.host,
        cluster: resolved.name,
        command,
        allowed: false,
        code: "MATTER_HANDS_OFF_BLOCKED",
        reason,
      });
      throw new Matter14PolicyError("MATTER_HANDS_OFF_BLOCKED", reason);
    }

    const confirmFn = options.confirm ?? this.confirmMutation;
    if (!confirmFn) {
      const reason = `Refused unapproved Matter 1.4 mutation ${resolved.name}.${command}: explicit Captain confirmation gate is required.`;
      this.recordAudit({
        operation: "invoke",
        nodeId: device.nodeId,
        host: device.host,
        cluster: resolved.name,
        command,
        allowed: false,
        code: "MATTER_PERMISSION_DENIED",
        reason,
      });
      throw new Matter14PolicyError("MATTER_PERMISSION_DENIED", reason);
    }

    const approved = await Promise.resolve(
      confirmFn({
        nodeId: device.nodeId,
        deviceName: device.name,
        host: device.host,
        clusterId: resolved.id,
        clusterName: resolved.name,
        command,
        args: cleanArgs,
      }),
    );
    if (approved !== true) {
      const reason = `Captain declined Matter 1.4 mutation ${resolved.name}.${command} on "${device.name}".`;
      this.recordAudit({
        operation: "invoke",
        nodeId: device.nodeId,
        host: device.host,
        cluster: resolved.name,
        command,
        allowed: false,
        code: "MATTER_PERMISSION_DENIED",
        reason,
      });
      throw new Matter14PolicyError("MATTER_PERMISSION_DENIED", reason);
    }

    const state = await this.transport.invokeCommand(device, resolved, command, cleanArgs);
    const audit = this.recordAudit({
      operation: "invoke",
      nodeId: device.nodeId,
      host: device.host,
      cluster: `${resolved.name}(0x${resolved.id.toString(16)})`,
      command,
      allowed: true,
      reason: `Captain-approved Matter 1.4 CASE mutation ${resolved.name}.${command} executed.`,
    });

    return {
      ok: true,
      nodeId: device.nodeId,
      clusterId: resolved.id,
      clusterName: resolved.name,
      command,
      endpointId: device.endpointId,
      state,
      transportKind: device.transportKind,
      auditedId: audit.auditId,
      invokedAtMs: this.nowMs(),
    };
  }

  /**
   * Experimental Matter 1.5.1 Camera WebRTC signaling bridge (`WebRtcTransportProvider` cluster
   * `0x0553` -> renderer `RTCPeerConnection` P2P leg).
   *
   * Strictly gated behind `experimentalMatterCameras === true`, LAN-only host check, hands-off
   * check, Captain confirmation, and RAM-only / zero-disk privacy (never persists SDP/frames).
   */
  async signalExperimentalCameraWebRtc(
    req: Matter15WebRtcSignalRequest,
    options: { confirm?: () => Promise<boolean> | boolean; handsOff?: boolean } = {},
  ): Promise<Matter15WebRtcSignalEnvelope> {
    await this.load();
    if (!this.experimentalMatterCameras) {
      const reason =
        "Matter 1.5.1 camera WebRTC signaling is disabled by default (experimentalMatterCameras=false).";
      this.recordAudit({
        operation: "webrtc_signal",
        nodeId: req.nodeId,
        host: this.devices.get(req.nodeId)?.host ?? "unknown",
        cluster: "WebRTCTransportProvider",
        command: req.action,
        allowed: false,
        code: "MATTER_1_5_CAMERAS_DEFERRED",
        reason,
      });
      throw new Matter14PolicyError("MATTER_1_5_CAMERAS_DEFERRED", reason);
    }

    const device = this.devices.get(req.nodeId);
    if (!device) {
      throw new Matter14PolicyError(
        "MATTER_UNKNOWN_DEVICE",
        `Unknown Matter camera node "${req.nodeId}".`,
      );
    }
    if (!device.capabilityScopes.includes("camera_webrtc_ram_only")) {
      throw new Matter14PolicyError(
        "MATTER_CAPABILITY_DENIED",
        `Node "${req.nodeId}" does not grant "camera_webrtc_ram_only" scope.`,
      );
    }
    if (options.handsOff === true || this.isHandsOff()) {
      throw new Matter14PolicyError(
        "MATTER_HANDS_OFF_BLOCKED",
        `Hands-off mode blocked Matter 1.5.1 camera WebRTC signaling on "${device.name}".`,
      );
    }
    const approved = options.confirm ? await Promise.resolve(options.confirm()) : false;
    if (approved !== true) {
      throw new Matter14PolicyError(
        "MATTER_PERMISSION_DENIED",
        "Explicit Captain confirmation is required for experimental Matter 1.5.1 camera WebRTC sessions.",
      );
    }

    const hostCheck = validateMatterLanHost(device.host);
    if (!hostCheck.ok) {
      throw new Matter14PolicyError(hostCheck.code, hostCheck.reason);
    }

    const { WebRtcTransportProvider } = await import("@matter/main/clusters");
    const sessionId =
      req.action === "endSession"
        ? (req.webRtcSessionId ?? 0)
        : (req.webRtcSessionId ?? this.nextWebRtcSessionId++);

    if (req.action === "endSession") {
      this.activeWebRtcSessions.delete(sessionId);
    } else {
      this.activeWebRtcSessions.set(sessionId, {
        nodeId: device.nodeId,
        peerHost: hostCheck.host,
        peerPort: device.port,
        createdAtMs: this.nowMs(),
      });
    }

    const audit = this.recordAudit({
      operation: "webrtc_signal",
      nodeId: device.nodeId,
      host: hostCheck.host,
      cluster: `WebRTCTransportProvider(0x${MATTER_1_5_DEFERRED_CAMERA_CLUSTERS.WebRTCTransportProvider.toString(16)})`,
      command: req.action,
      allowed: true,
      reason: `Experimental Matter 1.5.1 RAM-only WebRTC signaling (${req.action}, session=${sessionId}, zero disk writes).`,
    });

    return {
      ok: true,
      experimental: true,
      ramOnlyZeroDisk: true,
      nodeId: device.nodeId,
      clusterId: MATTER_1_5_DEFERRED_CAMERA_CLUSTERS.WebRTCTransportProvider,
      clusterName: "WebRTCTransportProvider",
      matterClusterRevision: Number(WebRtcTransportProvider.Cluster.revision ?? 1),
      webRtcSessionId: sessionId,
      action: req.action,
      p2pLeg: "renderer-RTCPeerConnection",
      streamUsage: req.streamUsage ?? "liveView",
      peerHost: hostCheck.host,
      peerPort: device.port,
      auditedId: audit.auditId,
      signaledAtMs: this.nowMs(),
    };
  }

  getAuditLog(): readonly Matter14AuditEntry[] {
    return [...this.auditLog];
  }

  status(): MatterControllerStatusSnapshot {
    return {
      matterSpecVersion: MATTER_SPEC_VERSION,
      runtimeLibrary: "@matter/main@0.17.9",
      runtimeInitialized: this.defaultTransportHandle?.isInitialized() ?? false,
      experimentalMatterCameras: this.experimentalMatterCameras,
      experimentalMatterCamerasDefault: MATTER_EXPERIMENTAL_CAMERAS_DEFAULT,
      pairedDeviceCount: this.devices.size,
      devices: this.listDevices(),
      auditCount: this.auditLog.length,
      activeWebRtcSessions: this.activeWebRtcSessions.size,
    };
  }

  async close(): Promise<void> {
    this.activeWebRtcSessions.clear();
    await this.transport.close?.();
  }
}

// ─── Real Virtual Matter 1.4 Device Node (`@matter/main` `ServerNode`) ──────

export interface LocalMatter14NodeState {
  onOff?: boolean;
  currentLevel?: number;
  colorTemperatureMireds?: number;
  currentHue?: number;
  currentSaturation?: number;
  measuredValue?: number; // 0.01 deg C
  occupancy?: boolean;
  activePowerMw?: number;
  voltageMv?: number;
  activeCurrentMa?: number;
  cumulativeEnergyImportedWh?: number;
  cumulativeEnergyExportedWh?: number;
  localTemperature?: number;
  occupiedHeatingSetpoint?: number;
  occupiedCoolingSetpoint?: number;
}

export interface LocalMatter14DeviceServer {
  readonly host: string;
  readonly port: number;
  readonly passcode: number;
  readonly discriminator: number;
  readonly manualPairingCode: string;
  readonly qrPairingCode: string;
  getNodeState(nodeId: string): LocalMatter14NodeState | null;
  stop(): Promise<void>;
}

/**
 * Starts a REAL in-process `@matter/main` `ServerNode` Matter 1.4 device over loopback UDP
 * (real PASE/CASE cryptographic commissioning, real Matter Interaction Model clusters:
 * `OnOff`, `LevelControl`, `ColorControl`, `Thermostat`, `TemperatureMeasurement`,
 * `OccupancySensing`, `ElectricalPowerMeasurement`, `ElectricalEnergyMeasurement`).
 *
 * Uses `MemoryStorageDriver` so zero plaintext files are created on disk.
 */
export async function startLocalMatter14DeviceServer(
  initialNodes: Readonly<Record<string, LocalMatter14NodeState>>,
  options: { host?: string; port?: number; passcode?: number; discriminator?: number } = {},
): Promise<LocalMatter14DeviceServer> {
  const host = options.host ?? "127.0.0.1";
  const hostCheck = validateMatterLanHost(host);
  if (!hostCheck.ok || hostCheck.kind === "mdns-local" || isIP(hostCheck.host) === 0) {
    throw new Matter14PolicyError(
      "MATTER_NON_LAN_HOST_BLOCKED",
      `Local Matter 1.4 server refused non-LAN bind host "${host}".`,
    );
  }

  const passcode = options.passcode ?? DEFAULT_LOOPBACK_TEST_PASSCODE;
  const discriminator = options.discriminator ?? DEFAULT_LOOPBACK_TEST_DISCRIMINATOR;

  const matter = await import("@matter/main");
  const devicesMod = await import("@matter/main/devices");
  const behaviorsMod = await import("@matter/main/behaviors");
  const clustersMod = await import("@matter/main/clusters");
  const typesMod = await import("@matter/main/types");

  const envId = `astra-vdev-${randomUUID().slice(0, 8)}`;
  const loopbackOnly = hostCheck.host === "127.0.0.1" || hostCheck.host === "::1";
  const env = await createIsolatedMatterEnvironment(envId, { loopbackOnly });

  const serverNode = await matter.ServerNode.create({
    id: envId,
    environment: env,
    network: { port: options.port ?? 0 },
    commissioning: { passcode, discriminator },
  });

  const endpointByNodeId = new Map<
    string,
    { endpoint: unknown; kind: "light" | "env_sensor" | "power_plug" | "meter" | "thermo" }
  >();

  for (const [nodeId, st] of Object.entries(initialNodes)) {
    const safeEpId = nodeId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48) || "ep";
    const hasLightFields =
      st.onOff !== undefined ||
      st.currentLevel !== undefined ||
      st.colorTemperatureMireds !== undefined ||
      st.currentHue !== undefined ||
      st.currentSaturation !== undefined;
    const hasEnvFields = st.measuredValue !== undefined || st.occupancy !== undefined;
    const hasPowerFields =
      st.activePowerMw !== undefined ||
      st.voltageMv !== undefined ||
      st.activeCurrentMa !== undefined ||
      st.cumulativeEnergyImportedWh !== undefined ||
      st.cumulativeEnergyExportedWh !== undefined;
    const hasThermoFields =
      st.localTemperature !== undefined ||
      st.occupiedHeatingSetpoint !== undefined ||
      st.occupiedCoolingSetpoint !== undefined;

    if (hasThermoFields && !hasLightFields && !hasEnvFields && !hasPowerFields) {
      const FullThermo = devicesMod.ThermostatDevice.with(
        behaviorsMod.ThermostatServer.with(
          clustersMod.Thermostat.Feature.Heating,
          clustersMod.Thermostat.Feature.Cooling,
        ),
      );
      const ep = await serverNode.add(FullThermo, {
        id: safeEpId,
        thermostat: {
          localTemperature: st.localTemperature ?? 2150,
          occupiedHeatingSetpoint: st.occupiedHeatingSetpoint ?? 2000,
          occupiedCoolingSetpoint: st.occupiedCoolingSetpoint ?? 2500,
          minHeatSetpointLimit: 700,
          maxHeatSetpointLimit: 3000,
          absMinHeatSetpointLimit: 700,
          absMaxHeatSetpointLimit: 3000,
          minCoolSetpointLimit: 1600,
          maxCoolSetpointLimit: 3200,
          absMinCoolSetpointLimit: 1600,
          absMaxCoolSetpointLimit: 3200,
          systemMode: clustersMod.Thermostat.SystemMode.Heat,
          controlSequenceOfOperation:
            clustersMod.Thermostat.ControlSequenceOfOperation.CoolingAndHeating,
        },
      });
      endpointByNodeId.set(nodeId, { endpoint: ep, kind: "thermo" });
    } else if (hasEnvFields && !hasLightFields && !hasPowerFields) {
      const EnvEp = devicesMod.TemperatureSensorDevice.with(
        behaviorsMod.OccupancySensingServer.with(clustersMod.OccupancySensing.Feature.PassiveInfrared),
      );
      const ep = await serverNode.add(EnvEp, {
        id: safeEpId,
        temperatureMeasurement: {
          measuredValue: st.measuredValue ?? 2150,
          minMeasuredValue: -4000,
          maxMeasuredValue: 12000,
        },
        occupancySensing: {
          occupancy: { occupied: Boolean(st.occupancy) },
        },
      });
      endpointByNodeId.set(nodeId, { endpoint: ep, kind: "env_sensor" });
    } else if (hasPowerFields && !hasLightFields && !hasEnvFields) {
      const PowerPlugEp = devicesMod.OnOffPlugInUnitDevice.with(
        behaviorsMod.ElectricalPowerMeasurementServer.with(
          clustersMod.ElectricalPowerMeasurement.Feature.AlternatingCurrent,
        ),
        behaviorsMod.ElectricalEnergyMeasurementServer.with(
          clustersMod.ElectricalEnergyMeasurement.Feature.ImportedEnergy,
          clustersMod.ElectricalEnergyMeasurement.Feature.ExportedEnergy,
          clustersMod.ElectricalEnergyMeasurement.Feature.CumulativeEnergy,
        ),
      );
      const ep = await serverNode.add(PowerPlugEp, {
        id: safeEpId,
        onOff: { onOff: true },
        electricalPowerMeasurement: {
          powerMode: clustersMod.ElectricalPowerMeasurement.PowerMode.Ac,
          numberOfMeasurementTypes: 1,
          accuracy: [
            {
              measurementType: clustersMod.ElectricalPowerMeasurement.MeasurementType.ActivePower,
              measured: true,
              minMeasuredValue: -100_000_000,
              maxMeasuredValue: 100_000_000,
              accuracyRanges: [{ rangeMin: -100_000_000, rangeMax: 100_000_000, fixedMax: 1 }],
            },
          ],
          activePower: st.activePowerMw ?? 0,
          voltage: st.voltageMv ?? 120_000,
          activeCurrent: st.activeCurrentMa ?? 0,
        },
        electricalEnergyMeasurement: {
          accuracy: {
            measurementType: clustersMod.ElectricalPowerMeasurement.MeasurementType.ActivePower,
            measured: true,
            minMeasuredValue: 0,
            maxMeasuredValue: 1_000_000_000,
            accuracyRanges: [{ rangeMin: 0, rangeMax: 1_000_000_000, fixedMax: 1 }],
          },
          cumulativeEnergyImported: {
            energy: (st.cumulativeEnergyImportedWh ?? 0) * 1000,
          },
          cumulativeEnergyExported: {
            energy: (st.cumulativeEnergyExportedWh ?? 0) * 1000,
          },
        },
      });
      endpointByNodeId.set(nodeId, { endpoint: ep, kind: "power_plug" });
    } else if (hasEnvFields && hasPowerFields && !hasLightFields) {
      const MeterEp = devicesMod.TemperatureSensorDevice.with(
        behaviorsMod.OccupancySensingServer.with(clustersMod.OccupancySensing.Feature.PassiveInfrared),
        behaviorsMod.ElectricalPowerMeasurementServer.with(
          clustersMod.ElectricalPowerMeasurement.Feature.AlternatingCurrent,
        ),
        behaviorsMod.ElectricalEnergyMeasurementServer.with(
          clustersMod.ElectricalEnergyMeasurement.Feature.ImportedEnergy,
          clustersMod.ElectricalEnergyMeasurement.Feature.ExportedEnergy,
          clustersMod.ElectricalEnergyMeasurement.Feature.CumulativeEnergy,
        ),
      );
      const ep = await serverNode.add(MeterEp, {
        id: safeEpId,
        temperatureMeasurement: {
          measuredValue: st.measuredValue ?? 2150,
          minMeasuredValue: -4000,
          maxMeasuredValue: 12000,
        },
        occupancySensing: {
          occupancy: { occupied: Boolean(st.occupancy) },
        },
        electricalPowerMeasurement: {
          powerMode: clustersMod.ElectricalPowerMeasurement.PowerMode.Ac,
          numberOfMeasurementTypes: 1,
          accuracy: [
            {
              measurementType: clustersMod.ElectricalPowerMeasurement.MeasurementType.ActivePower,
              measured: true,
              minMeasuredValue: -100_000_000,
              maxMeasuredValue: 100_000_000,
              accuracyRanges: [{ rangeMin: -100_000_000, rangeMax: 100_000_000, fixedMax: 1 }],
            },
          ],
          activePower: st.activePowerMw ?? 0,
          voltage: st.voltageMv ?? 120_000,
          activeCurrent: st.activeCurrentMa ?? 0,
        },
        electricalEnergyMeasurement: {
          accuracy: {
            measurementType: clustersMod.ElectricalPowerMeasurement.MeasurementType.ActivePower,
            measured: true,
            minMeasuredValue: 0,
            maxMeasuredValue: 1_000_000_000,
            accuracyRanges: [{ rangeMin: 0, rangeMax: 1_000_000_000, fixedMax: 1 }],
          },
          cumulativeEnergyImported: {
            energy: (st.cumulativeEnergyImportedWh ?? 0) * 1000,
          },
          cumulativeEnergyExported: {
            energy: (st.cumulativeEnergyExportedWh ?? 0) * 1000,
          },
        },
      });
      endpointByNodeId.set(nodeId, { endpoint: ep, kind: "meter" });
    } else {
      const FullLight = devicesMod.ExtendedColorLightDevice.with(
        behaviorsMod.ColorControlServer.with(
          clustersMod.ColorControl.Feature.HueSaturation,
          clustersMod.ColorControl.Feature.ColorTemperature,
          clustersMod.ColorControl.Feature.Xy,
        ),
      );
      const ep = await serverNode.add(FullLight, {
        id: safeEpId,
        onOff: { onOff: Boolean(st.onOff) },
        levelControl: { currentLevel: st.currentLevel ?? 20 },
        colorControl: {
          colorMode: clustersMod.ColorControl.ColorMode.ColorTemperatureMireds,
          enhancedColorMode: clustersMod.ColorControl.EnhancedColorMode.ColorTemperatureMireds,
          colorTempPhysicalMinMireds: 100,
          colorTempPhysicalMaxMireds: 1000,
          coupleColorTempToLevelMinMireds: 100,
          colorTemperatureMireds: st.colorTemperatureMireds ?? 370,
          currentHue: st.currentHue ?? 0,
          currentSaturation: st.currentSaturation ?? 0,
        },
      });
      endpointByNodeId.set(nodeId, { endpoint: ep, kind: "light" });
    }
  }

  await serverNode.start();
  const operationalPort = serverNode.state.network.operationalPort;
  const manualPairingCode = typesMod.ManualPairingCodeCodec.encode({ discriminator, passcode });
  const qrPairingCode = typesMod.QrPairingCodeCodec.encode([
    {
      version: 0,
      vendorId: 0xfff1,
      productId: 0x8000,
      flowType: 0,
      discoveryCapabilities: 4,
      discriminator,
      passcode,
    },
  ]);

  return {
    host: hostCheck.host,
    port: operationalPort,
    passcode,
    discriminator,
    manualPairingCode,
    qrPairingCode,
    getNodeState: (nodeId: string): LocalMatter14NodeState | null => {
      const entry = endpointByNodeId.get(nodeId);
      if (!entry) return null;
      const ep = entry.endpoint as { state: Record<string, Record<string, unknown>> };
      if (entry.kind === "light") {
        return {
          onOff: Boolean(ep.state["onOff"]?.["onOff"]),
          currentLevel: Number(ep.state["levelControl"]?.["currentLevel"] ?? 0),
          colorTemperatureMireds: Number(
            ep.state["colorControl"]?.["colorTemperatureMireds"] ?? 370,
          ),
          currentHue: Number(ep.state["colorControl"]?.["currentHue"] ?? 0),
          currentSaturation: Number(ep.state["colorControl"]?.["currentSaturation"] ?? 0),
        };
      }
      if (entry.kind === "thermo") {
        return {
          localTemperature: Number(ep.state["thermostat"]?.["localTemperature"] ?? 2150),
          occupiedHeatingSetpoint: Number(
            ep.state["thermostat"]?.["occupiedHeatingSetpoint"] ?? 2000,
          ),
          occupiedCoolingSetpoint: Number(
            ep.state["thermostat"]?.["occupiedCoolingSetpoint"] ?? 2500,
          ),
        };
      }
      if (entry.kind === "env_sensor") {
        const occState = ep.state["occupancySensing"]?.["occupancy"] as
          | { occupied?: boolean }
          | undefined;
        return {
          measuredValue: Number(ep.state["temperatureMeasurement"]?.["measuredValue"] ?? 2150),
          occupancy: Boolean(occState?.occupied),
        };
      }
      if (entry.kind === "power_plug") {
        const impState = ep.state["electricalEnergyMeasurement"]?.["cumulativeEnergyImported"] as
          | { energy?: number }
          | undefined;
        const expState = ep.state["electricalEnergyMeasurement"]?.["cumulativeEnergyExported"] as
          | { energy?: number }
          | undefined;
        return {
          onOff: Boolean(ep.state["onOff"]?.["onOff"]),
          activePowerMw: Number(ep.state["electricalPowerMeasurement"]?.["activePower"] ?? 0),
          voltageMv: Number(ep.state["electricalPowerMeasurement"]?.["voltage"] ?? 120_000),
          activeCurrentMa: Number(ep.state["electricalPowerMeasurement"]?.["activeCurrent"] ?? 0),
          cumulativeEnergyImportedWh: Math.round(Number(impState?.energy ?? 0) / 1000),
          cumulativeEnergyExportedWh: Math.round(Number(expState?.energy ?? 0) / 1000),
        };
      }
      const occState = ep.state["occupancySensing"]?.["occupancy"] as
        | { occupied?: boolean }
        | undefined;
      const impState = ep.state["electricalEnergyMeasurement"]?.["cumulativeEnergyImported"] as
        | { energy?: number }
        | undefined;
      const expState = ep.state["electricalEnergyMeasurement"]?.["cumulativeEnergyExported"] as
        | { energy?: number }
        | undefined;
      return {
        measuredValue: Number(ep.state["temperatureMeasurement"]?.["measuredValue"] ?? 2150),
        occupancy: Boolean(occState?.occupied),
        activePowerMw: Number(ep.state["electricalPowerMeasurement"]?.["activePower"] ?? 0),
        voltageMv: Number(ep.state["electricalPowerMeasurement"]?.["voltage"] ?? 120_000),
        activeCurrentMa: Number(ep.state["electricalPowerMeasurement"]?.["activeCurrent"] ?? 0),
        cumulativeEnergyImportedWh: Math.round(Number(impState?.energy ?? 0) / 1000),
        cumulativeEnergyExportedWh: Math.round(Number(expState?.energy ?? 0) / 1000),
      };
    },
    stop: async () => {
      await serverNode.close();
    },
  };
}
