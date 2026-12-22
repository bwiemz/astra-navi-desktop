import { isIP } from "node:net";
import {
  isAllowedHomeClusterAddress,
  sendPinnedMtlsClusterFrame,
  type HomeClusterMtlsCredentials,
} from "../homeClusterFabric.ts";
import { certDerSha256, fingerprintsEqual } from "../lanOffload.ts";
import { withoutSecrets } from "../secrets.ts";
import { isStrictTailscaleIp, normalizeCertFingerprintSha256 } from "../tailscaleMesh.ts";
import { REACHY_PROTOCOL_VERSION } from "./constants.ts";
import { clampFiniteInt, isValidFinitePose } from "./kinematics.ts";
import type {
  PinnedMtlsLanValidation,
  ReachyHeartbeatProbe,
  ReachyMiniAllowedLicense,
  ReachyMiniPose,
  ReachyMiniTransport,
  ReachyMotorFrame,
  ReachyPinnedMtlsLanConfig,
  ReachyTransportFrameAck,
  UsbSerialPathValidation,
} from "./types.ts";

const LINUX_USB_SERIAL_RE = /^\/dev\/tty(?:ACM|USB)(?:0|[1-9]\d{0,2})$/;
const MACOS_USB_SERIAL_RE = /^\/dev\/cu\.usb[A-Za-z0-9._-]{1,64}$/;
const WINDOWS_COM_RE = /^(?:\\\\\.\\)?COM([1-9]\d{0,2})$/i;

/**
 * Validates a local USB-C serial device path fail-closed.
 * Permits ONLY `/dev/ttyACM*`, `/dev/ttyUSB*`, `/dev/cu.usb*`, and `COM1`..`COM256`
 * (`\\.\COM1`..`\\.\COM256`), rejecting path traversal, arbitrary files, null bytes,
 * URLs, and shell metacharacters.
 */
export function validateReachyUsbSerialPathImpl(rawPath: unknown): UsbSerialPathValidation {
  if (typeof rawPath !== "string") {
    return {
      ok: false,
      code: "REACHY_INVALID_USB_PATH",
      reason: "USB serial device path must be a non-empty string.",
    };
  }
  if (
    rawPath.length === 0 ||
    rawPath.length > 128 ||
    rawPath.includes("\0") ||
    /[\r\n\t\s]/.test(rawPath) ||
    rawPath.includes("..") ||
    /[;&|`$<>'"!?*[\]{}]/.test(rawPath)
  ) {
    return {
      ok: false,
      code: "REACHY_INVALID_USB_PATH",
      reason: `Rejected unsafe USB serial path "${withoutSecrets(rawPath).slice(0, 64)}".`,
    };
  }
  if (LINUX_USB_SERIAL_RE.test(rawPath)) {
    return { ok: true, normalizedPath: rawPath, reason: "Validated Linux USB serial device path." };
  }
  if (MACOS_USB_SERIAL_RE.test(rawPath)) {
    return { ok: true, normalizedPath: rawPath, reason: "Validated macOS USB serial device path." };
  }
  const winMatch = WINDOWS_COM_RE.exec(rawPath);
  if (winMatch) {
    const portNum = Number(winMatch[1]);
    if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 256) {
      const prefix = rawPath.startsWith("\\\\.\\") ? "\\\\.\\" : "";
      return {
        ok: true,
        normalizedPath: `${prefix}COM${portNum}`,
        reason: "Validated Windows COM serial device path.",
      };
    }
  }
  return {
    ok: false,
    code: "REACHY_INVALID_USB_PATH",
    reason: `Refused non-serial or disallowed path "${withoutSecrets(rawPath).slice(0, 64)}": only /dev/ttyACM*, /dev/ttyUSB*, /dev/cu.usb*, or COM1..COM256 allowed.`,
  };
}

/**
 * Returns true ONLY for strict local-LAN private RFC 1918, IPv6 ULA (`fc00::/7`), or canonical
 * loopback (`127.0.0.1` / `::1`) IP literals.
 * Strictly blocks WAN/public IPs, DNS hostnames, cloud metadata (`169.254.169.254`),
 * wildcards (`0.0.0.0`, `::`), Tailscale WAN overlay (`100.64.0.0/10`), and zone IDs.
 */
export function isAllowedReachyLanHostImpl(host: unknown): boolean {
  if (typeof host !== "string") return false;
  const trimmed = host.trim();
  if (!trimmed || trimmed.includes("%") || /\s/.test(trimmed)) return false;
  const clean = trimmed.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (isIP(clean) === 0) return false;
  if (isStrictTailscaleIp(clean)) return false;
  return isAllowedHomeClusterAddress(clean, "prima_cpp_lan");
}

/** Validates Reachy Mini `pinned_mtls_lan` transport config fail-closed. */
export function validateReachyPinnedMtlsConfigImpl(
  cfg: Pick<ReachyPinnedMtlsLanConfig, "host" | "port" | "expectedServerCertSha256" | "credentials">,
): PinnedMtlsLanValidation {
  if (!cfg || typeof cfg !== "object") {
    return {
      ok: false,
      code: "REACHY_INVALID_TRANSPORT",
      reason: "Pinned-mTLS LAN configuration is required.",
    };
  }
  const cleanHost = typeof cfg.host === "string"
    ? cfg.host.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase()
    : "";
  if (!isAllowedReachyLanHostImpl(cleanHost)) {
    return {
      ok: false,
      code: "REACHY_DISALLOWED_LAN_HOST",
      reason: `Refused non-local Reachy Mini LAN host "${withoutSecrets(String(cfg.host ?? "")).slice(0, 64)}": must be a local RFC 1918 / ULA / loopback IP literal.`,
    };
  }
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    return {
      ok: false,
      code: "REACHY_INVALID_TRANSPORT",
      reason: `Refused invalid Reachy Mini LAN port "${String(cfg.port)}": must be 1..65535.`,
    };
  }
  const pin = normalizeCertFingerprintSha256(cfg.expectedServerCertSha256 ?? "");
  if (!pin) {
    return {
      ok: false,
      code: "REACHY_UNPINNED_LAN_HOST",
      reason:
        "Refused unpinned Reachy Mini LAN host: requires an explicit 64-hex DER SHA-256 server certificate pin.",
    };
  }
  const creds = cfg.credentials;
  if (
    !creds ||
    typeof creds.clientCertPem !== "string" ||
    !creds.clientCertPem.includes("BEGIN CERTIFICATE") ||
    typeof creds.clientKeyPem !== "string" ||
    !creds.clientKeyPem.includes("PRIVATE KEY")
  ) {
    return {
      ok: false,
      code: "REACHY_MISSING_MTLS_CREDENTIALS",
      reason: "Reachy Mini pinned_mtls_lan requires valid mTLS clientCertPem and clientKeyPem.",
    };
  }
  return {
    ok: true,
    normalizedHost: cleanHost,
    normalizedPinSha256: pin.toLowerCase(),
    port: cfg.port,
    reason: `Validated Reachy Mini pinned-mTLS LAN transport (${cleanHost}:${cfg.port}).`,
  };
}

/** Verifies a DER certificate buffer against an expected 64-hex SHA-256 pin in constant time. */
export function verifyReachyPeerCertPin(rawDer: Buffer, expectedPinSha256: string): {
  readonly matched: boolean;
  readonly actualSha256: string;
} {
  const actualSha256 = certDerSha256(rawDer);
  return {
    matched: fingerprintsEqual(actualSha256, expectedPinSha256),
    actualSha256,
  };
}

/**
 * Built-in `pinned_mtls_lan` transport delegating to `sendPinnedMtlsClusterFrame()`
 * (`homeClusterFabric.ts` + `lanOffload.ts`) for pre-transmit DER SHA-256 TLS pinning
 * (`0` application bytes written on rogue/mismatched server certificates).
 */
export class ReachyPinnedMtlsLanTransportImpl implements ReachyMiniTransport {
  readonly kind = "pinned_mtls_lan" as const;
  readonly license: ReachyMiniAllowedLicense;
  readonly endpoint: string;
  private readonly host: string;
  private readonly port: number;
  private readonly expectedServerCertSha256: string;
  private readonly credentials: HomeClusterMtlsCredentials;
  private readonly timeoutMs: number;
  private disposed = false;

  constructor(config: ReachyPinnedMtlsLanConfig) {
    const check = validateReachyPinnedMtlsConfigImpl(config);
    if (!check.ok || !check.normalizedHost || !check.normalizedPinSha256 || !check.port) {
      throw new Error(`${check.code ?? "REACHY_INVALID_TRANSPORT"}: ${check.reason}`);
    }
    this.license = config.license ?? "Apache-2.0";
    this.host = check.normalizedHost;
    this.port = check.port;
    this.expectedServerCertSha256 = check.normalizedPinSha256;
    this.credentials = config.credentials;
    this.timeoutMs = clampFiniteInt(config.timeoutMs, 4_000, 250, 60_000);
    this.endpoint = `mtls://${this.host}:${this.port}`;
  }

  private async rpc(payload: Record<string, unknown>): Promise<{
    response: Record<string, unknown>;
    serverCertSha256: string;
    applicationBytesWritten: number;
  }> {
    if (this.disposed) {
      throw new Error("REACHY_TRANSPORT_ERROR: Reachy Mini mTLS transport is disposed.");
    }
    const res = await sendPinnedMtlsClusterFrame({
      host: this.host,
      port: this.port,
      profile: "prima_cpp_lan",
      expectedServerCertSha256: this.expectedServerCertSha256,
      credentials: this.credentials,
      payload: { protocol: REACHY_PROTOCOL_VERSION, ...payload },
      timeoutMs: this.timeoutMs,
      peerId: "reachy-mini",
      isAborted: () => this.disposed,
    });
    return {
      response: res.response,
      serverCertSha256: res.serverCertSha256,
      applicationBytesWritten: res.applicationBytesWritten,
    };
  }

  async sendMotorFrame(frame: ReachyMotorFrame): Promise<ReachyTransportFrameAck> {
    const { response, serverCertSha256, applicationBytesWritten } = await this.rpc({
      op: "motor_frame",
      frame,
    });
    const applied = isValidFinitePose(response["appliedPose"])
      ? (response["appliedPose"] as ReachyMiniPose)
      : frame.pose;
    return {
      accepted: response["accepted"] === true,
      appliedPose: applied,
      ...(typeof response["outOfEnvelope"] === "boolean"
        ? { outOfEnvelope: response["outOfEnvelope"] }
        : {}),
      ...(typeof response["estopPinAsserted"] === "boolean"
        ? { estopPinAsserted: response["estopPinAsserted"] }
        : {}),
      serverCertSha256,
      applicationBytesWritten,
      ...(typeof response["reason"] === "string" ? { reason: response["reason"] } : {}),
    };
  }

  async sendHalt(reason: string): Promise<void> {
    await this.rpc({ op: "halt", reason: withoutSecrets(reason).slice(0, 120) }).catch(
      () => undefined,
    );
  }

  async pingHeartbeat(): Promise<ReachyHeartbeatProbe> {
    const { response } = await this.rpc({ op: "heartbeat" });
    return {
      ok: response["ok"] === true,
      estopPinAsserted: response["estopPinAsserted"] === true,
      timestampMs:
        typeof response["timestampMs"] === "number" && Number.isFinite(response["timestampMs"])
          ? response["timestampMs"]
          : Date.now(),
    };
  }

  async captureCameraFrame(width: number, height: number): Promise<Uint8Array> {
    const { response } = await this.rpc({ op: "camera_frame", width, height });
    const b64 = typeof response["frameBase64"] === "string" ? response["frameBase64"] : "";
    if (!b64) {
      throw new Error("REACHY_CAMERA_DISABLED: Remote peer returned empty camera frame.");
    }
    const buf = Buffer.from(b64, "base64");
    const out = new Uint8Array(buf.byteLength);
    out.set(buf);
    buf.fill(0);
    return out;
  }

  dispose(): void {
    this.disposed = true;
  }
}

/**
 * Lightweight local USB-C serial framed transport stub (`usb_serial`).
 * Never opens a device node on construction; frames are dispatched strictly over an injected
 * local serial line/packet writer (keeping cold boot zero-probe and CI deterministic).
 */
export class ReachyUsbSerialFrameTransportImpl implements ReachyMiniTransport {
  readonly kind = "usb_serial" as const;
  readonly license: ReachyMiniAllowedLicense;
  readonly endpoint: string;
  private readonly writeLine: (line: string) => Promise<ReachyTransportFrameAck> | ReachyTransportFrameAck;
  private readonly haltHandler?: (reason: string) => Promise<void> | void;
  private readonly heartbeatHandler?: () => Promise<ReachyHeartbeatProbe> | ReachyHeartbeatProbe;

  constructor(options: {
    readonly devicePath: string;
    readonly license?: ReachyMiniAllowedLicense;
    readonly writeLine: (line: string) => Promise<ReachyTransportFrameAck> | ReachyTransportFrameAck;
    readonly onHalt?: (reason: string) => Promise<void> | void;
    readonly onHeartbeat?: () => Promise<ReachyHeartbeatProbe> | ReachyHeartbeatProbe;
  }) {
    const check = validateReachyUsbSerialPathImpl(options.devicePath);
    if (!check.ok || !check.normalizedPath) {
      throw new Error(`${check.code ?? "REACHY_INVALID_USB_PATH"}: ${check.reason}`);
    }
    this.endpoint = check.normalizedPath;
    this.license = options.license ?? "Apache-2.0";
    this.writeLine = options.writeLine;
    this.haltHandler = options.onHalt;
    this.heartbeatHandler = options.onHeartbeat;
  }

  async sendMotorFrame(frame: ReachyMotorFrame): Promise<ReachyTransportFrameAck> {
    const packet = JSON.stringify({ protocol: REACHY_PROTOCOL_VERSION, op: "motor_frame", frame });
    return await this.writeLine(`${packet}\n`);
  }

  async sendHalt(reason: string): Promise<void> {
    await this.haltHandler?.(reason);
  }

  async pingHeartbeat(): Promise<ReachyHeartbeatProbe> {
    if (this.heartbeatHandler) return await this.heartbeatHandler();
    return { ok: true, estopPinAsserted: false, timestampMs: Date.now() };
  }
}
