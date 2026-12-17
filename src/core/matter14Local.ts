import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isIP, type AddressInfo } from "node:net";
import { withoutSecrets } from "./secrets.ts";
import { parseIpv6Groups } from "./workerMesh.ts";

/**
 * Phase v5.2 Mature Matter 1.4 Local-LAN Controller (`src/core/matter14Local.ts`).
 *
 * Security & Scope Invariants (Strictly Fail-Closed):
 * 1. **LAN-Only Transport Boundary:** Allows ONLY `10.0.0.0/8`, `172.16.0.0/12`,
 *    `192.168.0.0/16`, `127.0.0.0/8`, `::1`, `fe80::/10`, `fc00::/7`, and valid `*.local`
 *    mDNS hostnames (verifying every resolved IP before opening a socket). Rejects ALL WAN /
 *    public IPs, cloud metadata (`169.254.0.0/16`), unspecified (`0.0.0.0`/`::`), multicast,
 *    CGNAT (`100.64.0.0/10`), IPv4-mapped/translated/6to4/NAT64 IPv6 public/metadata bypasses,
 *    and non-canonical numeric/octal/hex IP encodings.
 * 2. **Matter 1.4 Scope ONLY (Sensors, Lighting, Energy):**
 *    - `OnOff` (`0x0006`) — read + Captain-gated write (`on`, `off`, `toggle`)
 *    - `LevelControl` (`0x0008`) — read + Captain-gated write (`moveToLevel`)
 *    - `ColorControl` (`0x0300`) — read + Captain-gated write (`moveToColorTemperature`, `moveToHueAndSaturation`)
 *    - `TemperatureMeasurement` (`0x0402`) — read-only
 *    - `OccupancySensing` (`0x0406`) — read-only
 *    - `ElectricalPowerMeasurement` (`0x0090`) — read-only
 *    - `ElectricalEnergyMeasurement` (`0x0091`) — read-only
 * 3. **Matter 1.5 / 1.5.1 WebRTC Cameras EXPLICITLY DEFERRED & HARD-BLOCKED:**
 *    Any attempt to commission, read, subscribe, or invoke Matter 1.5 camera/WebRTC clusters
 *    (`0x0551`–`0x0556`: `CameraAvStreamManagement`, `CameraAvSettingsUserLevelManagement`,
 *    `WebRTCTransportProvider`, `WebRTCTransportRequestor`, `PushAvStreamTransport`, etc.)
 *    or camera device types fails closed with error code `MATTER_1_5_CAMERAS_DEFERRED`.
 * 4. **Zero Unapproved Physical Mutations:** Read-only sensor & attribute queries auto-read;
 *    all actuator writes strictly require Captain confirmation (blocked immediately when
 *    `handsOff: true` or when confirmation is absent/declined) and append to a zero-secret audit log.
 */

export const MATTER_SPEC_VERSION = "1.4" as const;

export const MATTER_1_4_CLUSTERS = {
  OnOff: 0x0006,
  LevelControl: 0x0008,
  ColorControl: 0x0300,
  TemperatureMeasurement: 0x0402,
  OccupancySensing: 0x0406,
  ElectricalPowerMeasurement: 0x0090,
  ElectricalEnergyMeasurement: 0x0091,
} as const;

export type Matter14ClusterName = keyof typeof MATTER_1_4_CLUSTERS;
export type Matter14ClusterId = (typeof MATTER_1_4_CLUSTERS)[Matter14ClusterName];

/** Matter 1.5 / 1.5.1 camera & WebRTC clusters explicitly deferred and hard-blocked. */
export const MATTER_1_5_DEFERRED_CAMERA_CLUSTERS = {
  CameraAvStreamManagement: 0x0551,
  CameraAvSettingsUserLevelManagement: 0x0552,
  WebRTCTransportProvider: 0x0553,
  WebRTCTransportRequestor: 0x0554,
  PushAvStreamTransport: 0x0555,
  CameraChimeExtension: 0x0556,
} as const;

export const MATTER_1_5_CAMERA_CLUSTER_MIN = 0x0551;
export const MATTER_1_5_CAMERA_CLUSTER_MAX = 0x0556;

const DEFERRED_CAMERA_DEVICE_TYPES = new Set<number>([0x0142, 0x0143, 0x0144, 0x0145]);
const DEFERRED_CAMERA_NAME_RE =
  /(?:camera|webrtc|avstream|av_stream|pushav|video_doorbell|doorbell_camera|floodlight_camera|snapshot_camera)/i;

const READ_ONLY_CLUSTER_IDS = new Set<number>([
  MATTER_1_4_CLUSTERS.TemperatureMeasurement,
  MATTER_1_4_CLUSTERS.OccupancySensing,
  MATTER_1_4_CLUSTERS.ElectricalPowerMeasurement,
  MATTER_1_4_CLUSTERS.ElectricalEnergyMeasurement,
]);

const ACTUATOR_CLUSTER_IDS = new Set<number>([
  MATTER_1_4_CLUSTERS.OnOff,
  MATTER_1_4_CLUSTERS.LevelControl,
  MATTER_1_4_CLUSTERS.ColorControl,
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
  // Reject leading-zero octal ambiguity (`010.0.0.1`).
  if (parts.some((p) => p.length > 1 && p.startsWith("0"))) return false;
  const octets = parts.map((p) => Number.parseInt(p, 10));
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
  const [a = -1, b = -1] = octets;
  // Strictly 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 127.0.0.0/8 ONLY!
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
    return { ok: false, code: "MATTER_NON_LAN_HOST_BLOCKED", reason: "Matter host must be a string." };
  }
  const trimmed = rawHost.trim();
  if (!trimmed || trimmed.length > 255) {
    return { ok: false, code: "MATTER_NON_LAN_HOST_BLOCKED", reason: "Matter host is empty or too long." };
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
      return { ok: false, code: "MATTER_NON_LAN_HOST_BLOCKED", reason: "Malformed IPv6 bracket notation." };
    }
    unbracketed = trimmed.slice(1, -1);
  } else if (trimmed.includes("]")) {
    return { ok: false, code: "MATTER_NON_LAN_HOST_BLOCKED", reason: "Malformed IPv6 bracket notation." };
  }

  let addrPart = unbracketed;
  const pctIdx = unbracketed.indexOf("%");
  if (pctIdx !== -1) {
    const zone = unbracketed.slice(pctIdx + 1);
    if (!SAFE_ZONE_ID_RE.test(zone)) {
      return { ok: false, code: "MATTER_NON_LAN_HOST_BLOCKED", reason: "Invalid IPv6 zone identifier." };
    }
    addrPart = unbracketed.slice(0, pctIdx);
  }

  const clean = stripTrailingDotsLinear(addrPart).toLowerCase();
  if (!clean) {
    return { ok: false, code: "MATTER_NON_LAN_HOST_BLOCKED", reason: "Empty Matter host after normalization." };
  }

  // 1. Strict dotted-quad IPv4 check (rejects numeric integer/hex/octal IP tricks).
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

  // 2. IPv6 check (handles ::1, fe80::/10, fc00::/7, and rejects IPv4-mapped/6to4/NAT64 public IPs).
  if (clean.includes(":")) {
    const groups = parseIpv6Groups(clean);
    if (!groups) {
      return { ok: false, code: "MATTER_NON_LAN_HOST_BLOCKED", reason: `Malformed IPv6 host "${clean}".` };
    }
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
    const zero4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
    const zero5 = zero4 && g4 === 0;

    // Unspecified `::` -> reject!
    if (zero5 && g5 === 0 && g6 === 0 && g7 === 0) {
      return { ok: false, code: "MATTER_NON_LAN_HOST_BLOCKED", reason: "Rejected unspecified IPv6 address ::." };
    }
    // Loopback `::1` -> allow!
    if (zero5 && g5 === 0 && g6 === 0 && g7 === 1) {
      return { ok: true, host: "::1", kind: "ipv6-lan" };
    }
    // IPv4-mapped (`::ffff:a.b.c.d`) -> canonicalize and enforce strict LAN IPv4!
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
    // IPv4-compatible (`::a.b.c.d`), SIIT (`::ffff:0:a.b.c.d`), 6to4 (`2002::/16`), NAT64 (`64:ff9b::/96`) -> ALWAYS reject!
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
    // Multicast (`ff00::/8`) -> reject!
    if ((g0 & 0xff00) === 0xff00) {
      return { ok: false, code: "MATTER_NON_LAN_HOST_BLOCKED", reason: `Rejected IPv6 multicast address "${clean}".` };
    }
    // Link-local (`fe80::/10`) -> allow (native Matter/Thread LAN)!
    if ((g0 & 0xffc0) === 0xfe80) {
      return {
        ok: true,
        host: pctIdx !== -1 ? `${clean}%${unbracketed.slice(pctIdx + 1)}` : clean,
        kind: "ipv6-lan",
      };
    }
    // Unique Local Address (`fc00::/7`) -> allow (native Matter/Thread ULA)!
    if ((g0 & 0xfe00) === 0xfc00) {
      return { ok: true, host: clean, kind: "ipv6-lan" };
    }
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: `Rejected public/non-LAN IPv6 address "${clean}".`,
    };
  }

  // 3. Reject integer/hex/octal IPv4 obfuscations (`2130706433`, `0x7f000001`, `127.1`, `192.168.1`).
  if (/^(?:0x[0-9a-f]+|\d+(?:\.\d+){0,2})$/i.test(clean)) {
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: `Rejected non-canonical numeric IP literal "${clean}".`,
    };
  }

  // 4. Strictly allow valid `*.local` mDNS hostnames (no zone IDs allowed on hostnames).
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

// ─── Matter 1.4 Cluster Validation & Matter 1.5 Camera Hard-Block ────────────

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
  readonly id: Matter14ClusterId;
  readonly name: Matter14ClusterName;
  readonly readOnly: boolean;
}

/**
 * Resolves and validates a Matter cluster identifier against the strict Matter 1.4 allowlist.
 * Throws `Matter14PolicyError("MATTER_1_5_CAMERAS_DEFERRED")` for ANY Matter 1.5 camera/WebRTC
 * cluster (`0x0551`–`0x0556` or camera/WebRTC names), and `"MATTER_CLUSTER_UNSUPPORTED"` for
 * any other unsupported cluster.
 */
export function resolveMatter14Cluster(cluster: number | string): ResolvedMatter14Cluster {
  if (isMatter15CameraCluster(cluster)) {
    throw new Matter14PolicyError(
      "MATTER_1_5_CAMERAS_DEFERRED",
      `Matter 1.5/1.5.1 camera/WebRTC cluster "${String(cluster)}" is explicitly deferred and hard-blocked in Phase v5.2.`,
    );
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
    throw new Matter14PolicyError(
      "MATTER_1_5_CAMERAS_DEFERRED",
      `Matter 1.5/1.5.1 camera/WebRTC cluster 0x${id.toString(16)} is explicitly deferred and hard-blocked in Phase v5.2.`,
    );
  }

  const name = CLUSTER_ID_TO_NAME.get(id);
  if (!name) {
    throw new Matter14PolicyError(
      "MATTER_CLUSTER_UNSUPPORTED",
      `Unsupported Matter cluster 0x${id.toString(16)}. Only Matter 1.4 sensors, lighting, and energy clusters are enabled.`,
    );
  }

  return {
    id: id as Matter14ClusterId,
    name,
    readOnly: READ_ONLY_CLUSTER_IDS.has(id),
  };
}

// ─── Matter 1.4 Device Model, Transport & Controller ─────────────────────────

export type Matter14CommandName =
  | "on"
  | "off"
  | "toggle"
  | "moveToLevel"
  | "moveToColorTemperature"
  | "moveToHueAndSaturation";

const CLUSTER_ALLOWED_COMMANDS: Readonly<Record<number, ReadonlySet<Matter14CommandName>>> = {
  [MATTER_1_4_CLUSTERS.OnOff]: new Set<Matter14CommandName>(["on", "off", "toggle"]),
  [MATTER_1_4_CLUSTERS.LevelControl]: new Set<Matter14CommandName>(["moveToLevel"]),
  [MATTER_1_4_CLUSTERS.ColorControl]: new Set<Matter14CommandName>([
    "moveToColorTemperature",
    "moveToHueAndSaturation",
  ]),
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
  readonly matterVersion: "1.4";
  readonly commissionedAtMs: number;
}

export interface Matter14ReadResult {
  readonly ok: true;
  readonly nodeId: string;
  readonly clusterId: Matter14ClusterId;
  readonly clusterName: Matter14ClusterName;
  readonly endpointId: number;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly readAtMs: number;
}

export interface Matter14InvokeResult {
  readonly ok: true;
  readonly nodeId: string;
  readonly clusterId: Matter14ClusterId;
  readonly clusterName: Matter14ClusterName;
  readonly command: Matter14CommandName;
  readonly endpointId: number;
  readonly state: Readonly<Record<string, unknown>>;
  readonly auditedId: string;
  readonly invokedAtMs: number;
}

export interface Matter14AuditEntry {
  readonly auditId: string;
  readonly timestampMs: number;
  readonly operation: "commission" | "read" | "invoke";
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
  readonly clusterId: Matter14ClusterId;
  readonly clusterName: Matter14ClusterName;
  readonly command: Matter14CommandName;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface Matter14LocalTransport {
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
}

export interface Matter14ControllerOptions {
  readonly transport?: Matter14LocalTransport;
  readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
  readonly isHandsOff?: () => boolean;
  readonly confirmMutation?: (req: Matter14ConfirmRequest) => Promise<boolean> | boolean;
  readonly nowMs?: () => number;
  readonly maxAuditEntries?: number;
  readonly requestTimeoutMs?: number;
}

const SAFE_NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const DEFAULT_MATTER_PORT = 5540;
const MAX_RESPONSE_BYTES = 256 * 1024;

function validateCommandArgs(
  clusterId: Matter14ClusterId,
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
  throw new Matter14PolicyError(
    "MATTER_INVALID_COMMAND",
    `Unsupported Matter 1.4 command "${command}" for cluster 0x${clusterId.toString(16)}.`,
  );
}

/**
 * Default local-LAN HTTP JSON transport connecting ONLY to validated local IP literals
 * (pre-resolved when `.local`, zero redirects, strict timeout and response byte cap).
 */
export function createMatter14LanHttpTransport(options: {
  timeoutMs?: number;
  resolveHost?: (hostname: string) => Promise<readonly string[]>;
} = {}): Matter14LocalTransport {
  const rawTimeout = options.timeoutMs;
  const timeoutMs =
    typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
      ? Math.max(250, Math.trunc(rawTimeout))
      : 5_000;
  const resolveHost =
    options.resolveHost ??
    (async (hostname: string) => {
      const records = await lookup(hostname, { all: true, verbatim: true });
      return records.map((r) => r.address);
    });

  const sendLanJson = async (
    device: CommissionedMatter14Device,
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const hostCheck = validateMatterLanHost(device.host);
    if (!hostCheck.ok) {
      throw new Matter14PolicyError(hostCheck.code, hostCheck.reason);
    }

    let connectHost = hostCheck.host;
    if (hostCheck.kind === "mdns-local") {
      const addrs = await resolveHost(hostCheck.host);
      if (addrs.length === 0) {
        throw new Matter14PolicyError(
          "MATTER_NON_LAN_HOST_BLOCKED",
          `mDNS host "${hostCheck.host}" did not resolve to any LAN IP.`,
        );
      }
      let canonicalFirstIp = "";
      for (const ip of addrs) {
        const ipCheck = validateMatterLanHost(ip);
        if (!ipCheck.ok || ipCheck.kind === "mdns-local") {
          throw new Matter14PolicyError(
            "MATTER_NON_LAN_HOST_BLOCKED",
            `DNS rebinding blocked: "${hostCheck.host}" resolved to non-LAN IP "${ip}".`,
          );
        }
        if (!canonicalFirstIp) canonicalFirstIp = ipCheck.host;
      }
      connectHost = canonicalFirstIp;
    }

    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const hostHeader = isIP(connectHost) === 6 ? `[${connectHost}]:${device.port}` : `${connectHost}:${device.port}`;

    return new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
      const req = httpRequest(
        {
          host: connectHost,
          port: device.port,
          method,
          path,
          timeout: timeoutMs,
          headers: {
            host: hostHeader,
            accept: "application/json",
            ...(payload
              ? {
                  "content-type": "application/json",
                  "content-length": String(payload.length),
                }
              : {}),
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.resume();
            rejectPromise(
              new Matter14PolicyError(
                "MATTER_NON_LAN_HOST_BLOCKED",
                "Refused HTTP redirect on Matter LAN transport.",
              ),
            );
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > MAX_RESPONSE_BYTES) {
              req.destroy(
                new Matter14PolicyError(
                  "MATTER_TRANSPORT_ERROR",
                  "Matter LAN response exceeded maximum allowed bytes.",
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            if (status < 200 || status >= 300) {
              rejectPromise(
                new Matter14PolicyError(
                  "MATTER_TRANSPORT_ERROR",
                  `Matter LAN node returned HTTP ${status}.`,
                ),
              );
              return;
            }
            try {
              const parsed = JSON.parse(raw) as unknown;
              if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                throw new Error("Expected JSON object");
              }
              resolvePromise(parsed as Record<string, unknown>);
            } catch {
              rejectPromise(
                new Matter14PolicyError(
                  "MATTER_TRANSPORT_ERROR",
                  "Malformed JSON response from Matter LAN node.",
                ),
              );
            }
          });
        },
      );
      req.on("timeout", () => {
        req.destroy(
          new Matter14PolicyError("MATTER_TRANSPORT_ERROR", "Matter LAN request timed out."),
        );
      });
      req.on("error", (err) => {
        rejectPromise(
          err instanceof Matter14PolicyError
            ? err
            : new Matter14PolicyError("MATTER_TRANSPORT_ERROR", err.message),
        );
      });
      if (payload) req.write(payload);
      req.end();
    });
  };

  return {
    readCluster: (device, cluster) =>
      sendLanJson(
        device,
        "GET",
        `/matter/1.4/nodes/${encodeURIComponent(device.nodeId)}/endpoints/${device.endpointId}/clusters/0x${cluster.id.toString(16)}`,
      ),
    invokeCommand: (device, cluster, command, args) =>
      sendLanJson(
        device,
        "POST",
        `/matter/1.4/nodes/${encodeURIComponent(device.nodeId)}/endpoints/${device.endpointId}/clusters/0x${cluster.id.toString(16)}/commands/${encodeURIComponent(command)}`,
        args as Record<string, unknown>,
      ),
  };
}

/**
 * Mature Matter 1.4 Local-LAN Controller.
 * Read-only sensors auto-read; actuator mutations strictly require Captain confirmation;
 * all WAN/SSRF addresses and all Matter 1.5 camera/WebRTC clusters fail closed.
 */
export class Matter14LocalController {
  private readonly devices = new Map<string, CommissionedMatter14Device>();
  private readonly auditLog: Matter14AuditEntry[] = [];
  private readonly transport: Matter14LocalTransport;
  private readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
  private readonly isHandsOff: () => boolean;
  private readonly confirmMutation?: (req: Matter14ConfirmRequest) => Promise<boolean> | boolean;
  private readonly nowMs: () => number;
  private readonly maxAuditEntries: number;

  constructor(options: Matter14ControllerOptions = {}) {
    this.resolveHost = options.resolveHost;
    this.transport =
      options.transport ??
      createMatter14LanHttpTransport({
        ...(options.requestTimeoutMs ? { timeoutMs: options.requestTimeoutMs } : {}),
        ...(options.resolveHost ? { resolveHost: options.resolveHost } : {}),
      });
    this.isHandsOff = options.isHandsOff ?? (() => false);
    this.confirmMutation = options.confirmMutation;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.maxAuditEntries =
      typeof options.maxAuditEntries === "number" && Number.isFinite(options.maxAuditEntries)
        ? Math.max(16, Math.trunc(options.maxAuditEntries))
        : 500;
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
   * Commissions a local-LAN Matter 1.4 device.
   * Fails closed on non-LAN/WAN/SSRF hosts, Matter 1.5 camera device types or clusters
   * (`MATTER_1_5_CAMERAS_DEFERRED`), or unsupported clusters.
   */
  async commissionDevice(spec: Matter14DeviceSpec): Promise<CommissionedMatter14Device> {
    const nodeId = typeof spec?.nodeId === "string" ? spec.nodeId.trim() : "";
    if (!SAFE_NODE_ID_RE.test(nodeId)) {
      throw new Matter14PolicyError("MATTER_INVALID_COMMAND", `Invalid Matter nodeId "${nodeId}".`);
    }

    const hostCheck = validateMatterLanHost(spec.host);
    if (!hostCheck.ok) {
      this.recordAudit({
        operation: "commission",
        nodeId,
        host: spec.host,
        allowed: false,
        code: hostCheck.code,
        reason: hostCheck.reason,
      });
      throw new Matter14PolicyError(hostCheck.code, hostCheck.reason);
    }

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
      }
    }

    // Explicitly block Matter 1.5 / 1.5.1 camera device types and clusters BEFORE commissioning!
    if (isMatter15CameraDeviceType(spec.deviceType)) {
      const reason = `Matter 1.5/1.5.1 camera device type "${String(spec.deviceType)}" is deferred and blocked.`;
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
        "Matter 1.4 device must declare at least one supported Matter 1.4 cluster.",
      );
    }

    const resolvedClusters: ResolvedMatter14Cluster[] = [];
    const seen = new Set<number>();
    for (const rawCluster of spec.clusters) {
      try {
        const resolved = resolveMatter14Cluster(rawCluster);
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
      throw new Matter14PolicyError("MATTER_INVALID_COMMAND", `Invalid Matter port ${String(spec.port)}.`);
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

    const device: CommissionedMatter14Device = {
      nodeId,
      name: (typeof spec.name === "string" ? spec.name.trim().slice(0, 80) : "") || nodeId,
      roomId: typeof spec.roomId === "string" ? spec.roomId.trim().slice(0, 64) || null : null,
      host: hostCheck.host,
      hostKind: hostCheck.kind,
      port,
      endpointId,
      clusters: resolvedClusters,
      matterVersion: MATTER_SPEC_VERSION,
      commissionedAtMs: this.nowMs(),
    };
    this.devices.set(nodeId, device);
    this.recordAudit({
      operation: "commission",
      nodeId: device.nodeId,
      host: device.host,
      cluster: resolvedClusters.map((c) => c.name).join(","),
      allowed: true,
      reason: `Commissioned local-LAN Matter 1.4 node "${device.name}".`,
    });
    return device;
  }

  listDevices(): CommissionedMatter14Device[] {
    return [...this.devices.values()];
  }

  getDevice(nodeId: string): CommissionedMatter14Device | null {
    return this.devices.get(nodeId) ?? null;
  }

  removeDevice(nodeId: string): boolean {
    return this.devices.delete(nodeId);
  }

  /**
   * Auto-readable attribute query for Matter 1.4 sensors, lighting, and energy clusters.
   * Rejects Matter 1.5 cameras (`MATTER_1_5_CAMERAS_DEFERRED`) and non-LAN hosts fail-closed.
   */
  async readCluster(nodeId: string, cluster: number | string): Promise<Matter14ReadResult> {
    let resolved: ResolvedMatter14Cluster;
    try {
      resolved = resolveMatter14Cluster(cluster);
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
      throw new Matter14PolicyError("MATTER_UNKNOWN_DEVICE", `Unknown Matter 1.4 node "${nodeId}".`);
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
      reason: "Auto-allowed read-only Matter 1.4 cluster attribute query.",
    });
    return {
      ok: true,
      nodeId: device.nodeId,
      clusterId: resolved.id,
      clusterName: resolved.name,
      endpointId: device.endpointId,
      attributes,
      readAtMs: this.nowMs(),
    };
  }

  /**
   * Captain-permission-gated actuator command invocation for Matter 1.4 lighting/power switches.
   * Rejects read-only sensor clusters, Matter 1.5 cameras, hands-off mode, and unconfirmed calls!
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
    let resolved: ResolvedMatter14Cluster;
    try {
      resolved = resolveMatter14Cluster(cluster);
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
      throw new Matter14PolicyError("MATTER_UNKNOWN_DEVICE", `Unknown Matter 1.4 node "${nodeId}".`);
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
      reason: `Captain-approved Matter 1.4 actuator mutation ${resolved.name}.${command} executed.`,
    });

    return {
      ok: true,
      nodeId: device.nodeId,
      clusterId: resolved.id,
      clusterName: resolved.name,
      command,
      endpointId: device.endpointId,
      state,
      auditedId: audit.auditId,
      invokedAtMs: this.nowMs(),
    };
  }

  getAuditLog(): readonly Matter14AuditEntry[] {
    return [...this.auditLog];
  }
}

// ─── Local Loopback Matter 1.4 HIL Device Server ─────────────────────────────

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
}

export interface LocalMatter14DeviceServer {
  readonly host: string;
  readonly port: number;
  getNodeState(nodeId: string): LocalMatter14NodeState | null;
  stop(): Promise<void>;
}

/**
 * Starts a real local-loopback (`127.0.0.1`) HTTP Matter 1.4 device endpoint for live LAN HIL
 * verification of lighting, sensors, and energy clusters without touching public networks.
 */
export async function startLocalMatter14DeviceServer(
  initialNodes: Readonly<Record<string, LocalMatter14NodeState>>,
  options: { host?: string; port?: number } = {},
): Promise<LocalMatter14DeviceServer> {
  const host = options.host ?? "127.0.0.1";
  const hostCheck = validateMatterLanHost(host);
  if (!hostCheck.ok || hostCheck.kind === "mdns-local") {
    throw new Matter14PolicyError(
      "MATTER_NON_LAN_HOST_BLOCKED",
      `Local Matter 1.4 server refused non-LAN bind host "${host}".`,
    );
  }
  const nodes = new Map<string, LocalMatter14NodeState>();
  for (const [id, st] of Object.entries(initialNodes)) {
    nodes.set(id, { ...st });
  }

  const readJsonBody = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolveBody, rejectBody) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > 64 * 1024) {
          rejectBody(new Error("Body too large"));
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        if (!text) {
          resolveBody({});
          return;
        }
        try {
          const parsed = JSON.parse(text) as unknown;
          resolveBody(
            typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : {},
          );
        } catch {
          rejectBody(new Error("Invalid JSON"));
        }
      });
      req.on("error", rejectBody);
    });

  const sendJson = (res: ServerResponse, status: number, body: Record<string, unknown>): void => {
    const encoded = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": String(encoded.length),
    });
    res.end(encoded);
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = req.url ?? "";
      const readMatch =
        /^\/matter\/1\.4\/nodes\/([^/]+)\/endpoints\/(\d+)\/clusters\/(0x[0-9a-f]+)$/i.exec(url);
      const cmdMatch =
        /^\/matter\/1\.4\/nodes\/([^/]+)\/endpoints\/(\d+)\/clusters\/(0x[0-9a-f]+)\/commands\/([^/]+)$/i.exec(
          url,
        );

      if (req.method === "GET" && readMatch) {
        const nodeId = decodeURIComponent(readMatch[1] ?? "");
        const clusterId = Number.parseInt(readMatch[3] ?? "0", 16);
        const state = nodes.get(nodeId);
        if (!state) {
          sendJson(res, 404, { error: "unknown_node" });
          return;
        }
        if (isMatter15CameraCluster(clusterId)) {
          sendJson(res, 403, { error: "MATTER_1_5_CAMERAS_DEFERRED" });
          return;
        }
        switch (clusterId) {
          case MATTER_1_4_CLUSTERS.OnOff:
            sendJson(res, 200, { onOff: Boolean(state.onOff) });
            return;
          case MATTER_1_4_CLUSTERS.LevelControl:
            sendJson(res, 200, { currentLevel: state.currentLevel ?? 0 });
            return;
          case MATTER_1_4_CLUSTERS.ColorControl:
            sendJson(res, 200, {
              colorTemperatureMireds: state.colorTemperatureMireds ?? 370,
              currentHue: state.currentHue ?? 0,
              currentSaturation: state.currentSaturation ?? 0,
            });
            return;
          case MATTER_1_4_CLUSTERS.TemperatureMeasurement:
            sendJson(res, 200, {
              measuredValue: state.measuredValue ?? 2150,
              celsius: Number(((state.measuredValue ?? 2150) / 100).toFixed(2)),
            });
            return;
          case MATTER_1_4_CLUSTERS.OccupancySensing:
            sendJson(res, 200, { occupancy: Boolean(state.occupancy) });
            return;
          case MATTER_1_4_CLUSTERS.ElectricalPowerMeasurement:
            sendJson(res, 200, {
              activePowerMw: state.activePowerMw ?? 0,
              voltageMv: state.voltageMv ?? 120_000,
              activeCurrentMa: state.activeCurrentMa ?? 0,
            });
            return;
          case MATTER_1_4_CLUSTERS.ElectricalEnergyMeasurement:
            sendJson(res, 200, {
              cumulativeEnergyImportedWh: state.cumulativeEnergyImportedWh ?? 0,
              cumulativeEnergyExportedWh: state.cumulativeEnergyExportedWh ?? 0,
            });
            return;
          default:
            sendJson(res, 400, { error: "MATTER_CLUSTER_UNSUPPORTED" });
            return;
        }
      }

      if (req.method === "POST" && cmdMatch) {
        const nodeId = decodeURIComponent(cmdMatch[1] ?? "");
        const clusterId = Number.parseInt(cmdMatch[3] ?? "0", 16);
        const command = decodeURIComponent(cmdMatch[4] ?? "");
        const state = nodes.get(nodeId);
        if (!state) {
          sendJson(res, 404, { error: "unknown_node" });
          return;
        }
        if (isMatter15CameraCluster(clusterId)) {
          sendJson(res, 403, { error: "MATTER_1_5_CAMERAS_DEFERRED" });
          return;
        }
        const args = await readJsonBody(req);
        if (clusterId === MATTER_1_4_CLUSTERS.OnOff) {
          if (command === "on") state.onOff = true;
          else if (command === "off") state.onOff = false;
          else if (command === "toggle") state.onOff = !state.onOff;
          else {
            sendJson(res, 400, { error: "invalid_command" });
            return;
          }
          sendJson(res, 200, { onOff: state.onOff });
          return;
        }
        if (clusterId === MATTER_1_4_CLUSTERS.LevelControl && command === "moveToLevel") {
          state.currentLevel = Number(args["level"] ?? 0);
          sendJson(res, 200, { currentLevel: state.currentLevel });
          return;
        }
        if (clusterId === MATTER_1_4_CLUSTERS.ColorControl) {
          if (command === "moveToColorTemperature") {
            state.colorTemperatureMireds = Number(args["colorTemperatureMireds"] ?? 370);
            sendJson(res, 200, { colorTemperatureMireds: state.colorTemperatureMireds });
            return;
          }
          if (command === "moveToHueAndSaturation") {
            state.currentHue = Number(args["hue"] ?? 0);
            state.currentSaturation = Number(args["saturation"] ?? 0);
            sendJson(res, 200, {
              currentHue: state.currentHue,
              currentSaturation: state.currentSaturation,
            });
            return;
          }
        }
        sendJson(res, 400, { error: "unsupported_command" });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    })().catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.port ?? 0, hostCheck.host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    host: hostCheck.host,
    port: addr.port,
    getNodeState: (nodeId: string) => {
      const st = nodes.get(nodeId);
      return st ? { ...st } : null;
    },
    stop: () =>
      new Promise<void>((resolveStop) => {
        server.closeAllConnections();
        server.close(() => resolveStop());
      }),
  };
}
