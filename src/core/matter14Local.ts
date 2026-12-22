import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { EncryptedStore } from "./encryptedStore.ts";
import { startLocalMatter14DeviceServerImpl } from "./matter14Local/deviceServer.ts";
import { validateMatterLanHostImpl } from "./matter14Local/lanHost.ts";
import { createMatterJsProtocolTransportImpl } from "./matter14Local/protocolTransport.ts";
import type {
  CommissionedMatter14Device,
  LocalMatter14DeviceServer,
  LocalMatter14NodeState,
  Matter14AuditEntry,
  Matter14ClusterId,
  Matter14ClusterName,
  Matter14CommandName,
  Matter14CommissionTransportResult,
  Matter14ConfirmRequest,
  Matter14ControllerOptions,
  Matter14DeviceSpec,
  Matter14InvokeResult,
  Matter14LocalTransport,
  Matter14ReadResult,
  Matter15CameraClusterId,
  Matter15CameraClusterName,
  Matter15WebRtcSignalEnvelope,
  Matter15WebRtcSignalRequest,
  MatterCapabilityScope,
  MatterControllerStatusSnapshot,
  MatterErrorCode,
  MatterLanHostValidation,
  ParsedMatterPairingCode,
  ResolvedMatter14Cluster,
} from "./matter14Local/types.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";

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

/** Matter 1.5 / 1.5.1 camera & WebRTC clusters (blocked by default behind `experimentalMatterCameras: false`). */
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

export type {
  CommissionedMatter14Device,
  LocalMatter14DeviceServer,
  LocalMatter14NodeState,
  Matter14AuditEntry,
  Matter14ClusterId,
  Matter14ClusterName,
  Matter14CommandName,
  Matter14CommissionTransportResult,
  Matter14ConfirmRequest,
  Matter14ControllerOptions,
  Matter14DeviceSpec,
  Matter14InvokeResult,
  Matter14LocalTransport,
  Matter14ReadResult,
  Matter15CameraClusterId,
  Matter15CameraClusterName,
  Matter15WebRtcSignalEnvelope,
  Matter15WebRtcSignalRequest,
  MatterCapabilityScope,
  MatterControllerStatusSnapshot,
  MatterErrorCode,
  MatterLanHostValidation,
  ParsedMatterPairingCode,
  ResolvedMatter14Cluster,
};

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

export class Matter14PolicyError extends Error {
  readonly code: MatterErrorCode;

  constructor(code: MatterErrorCode, message: string) {
    super(`[${code}] ${withoutSecrets(message)}`);
    this.name = "Matter14PolicyError";
    this.code = code;
  }
}

/**
 * Strictly validates that a Matter target host is on the local LAN ONLY:
 * `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `127.0.0.0/8`, `::1`, `fe80::/10`,
 * `fc00::/7`, or a valid `*.local` mDNS hostname. Fails closed on ALL WAN/public IPs,
 * cloud metadata (`169.254.*`), IPv4-mapped IPv6 public addresses, and SSRF smuggling.
 */
export function validateMatterLanHost(rawHost: string): MatterLanHostValidation {
  return validateMatterLanHostImpl(rawHost);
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

const CLUSTER_ALLOWED_COMMANDS: Readonly<Record<number, ReadonlySet<Matter14CommandName>>> = {
  [MATTER_1_4_CLUSTERS.OnOff]: new Set<Matter14CommandName>(["on", "off", "toggle"]),
  [MATTER_1_4_CLUSTERS.LevelControl]: new Set<Matter14CommandName>(["moveToLevel"]),
  [MATTER_1_4_CLUSTERS.ColorControl]: new Set<Matter14CommandName>([
    "moveToColorTemperature",
    "moveToHueAndSaturation",
  ]),
  [MATTER_1_4_CLUSTERS.Thermostat]: new Set<Matter14CommandName>(["setpointRaiseLower"]),
};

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
  return createMatterJsProtocolTransportImpl(options, {
    clusters: MATTER_1_4_CLUSTERS,
    kvSealedFile: MATTER_FABRIC_KV_SEALED_FILE,
    defaultControllerId: DEFAULT_PERSISTENT_CONTROLLER_ID,
    PolicyError: Matter14PolicyError,
  });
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
  return startLocalMatter14DeviceServerImpl(initialNodes, options, {
    defaultPasscode: DEFAULT_LOOPBACK_TEST_PASSCODE,
    defaultDiscriminator: DEFAULT_LOOPBACK_TEST_DISCRIMINATOR,
    PolicyError: Matter14PolicyError,
  });
}
