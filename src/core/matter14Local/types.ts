import type { EncryptedStore } from "../encryptedStore.ts";

export type Matter14ClusterName =
  | "OnOff"
  | "LevelControl"
  | "ColorControl"
  | "Thermostat"
  | "BooleanState"
  | "TemperatureMeasurement"
  | "RelativeHumidityMeasurement"
  | "OccupancySensing"
  | "ElectricalPowerMeasurement"
  | "ElectricalEnergyMeasurement";

export type Matter14ClusterId =
  | 0x0006
  | 0x0008
  | 0x0300
  | 0x0201
  | 0x0045
  | 0x0402
  | 0x0405
  | 0x0406
  | 0x0090
  | 0x0091;

export type Matter15CameraClusterName =
  | "CameraAvStreamManagement"
  | "CameraAvSettingsUserLevelManagement"
  | "WebRTCTransportProvider"
  | "WebRTCTransportRequestor"
  | "PushAvStreamTransport"
  | "CameraChimeExtension";

export type Matter15CameraClusterId = 0x0551 | 0x0552 | 0x0553 | 0x0554 | 0x0555 | 0x0556;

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

export type MatterPolicyErrorCtor = new (
  code: MatterErrorCode,
  message: string,
) => Error & { readonly code: MatterErrorCode };

export type MatterLanHostValidation =
  | { ok: true; host: string; kind: "ipv4-lan" | "ipv6-lan" | "mdns-local" }
  | { ok: false; code: "MATTER_NON_LAN_HOST_BLOCKED"; reason: string };

export interface ResolvedMatter14Cluster {
  readonly id: Matter14ClusterId | Matter15CameraClusterId;
  readonly name: Matter14ClusterName | Matter15CameraClusterName;
  readonly readOnly: boolean;
  readonly experimentalCamera?: boolean;
}

export interface ParsedMatterPairingCode {
  readonly kind: "manual" | "qr";
  readonly raw: string;
  readonly passcode: number;
  readonly shortDiscriminator?: number;
  readonly discriminator?: number;
  readonly vendorId?: number;
  readonly productId?: number;
}

export type Matter14CommandName =
  | "on"
  | "off"
  | "toggle"
  | "moveToLevel"
  | "moveToColorTemperature"
  | "moveToHueAndSaturation"
  | "setpointRaiseLower";

export type MatterCapabilityScope = "read" | "actuate" | "camera_webrtc_ram_only";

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
  readonly clusterId: 0x0553;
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

export interface EncryptedMatterKvEnvelope {
  schemaVersion: 1;
  controllerId: string;
  kv: Record<string, Record<string, Record<string, string>>>;
  blobs: Record<string, Record<string, Record<string, string>>>;
}

export type Matter14ClusterMap = Readonly<Record<Matter14ClusterName, Matter14ClusterId>>;
