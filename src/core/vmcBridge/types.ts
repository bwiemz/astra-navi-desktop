import type { VmcBridgeConfigPatch, VmcQuaternion } from "../../shared/vmcBridgeIpc.ts";

export type OscArg =
  | { type: "s"; value: string }
  | { type: "f"; value: number }
  | { type: "i"; value: number }
  | { type: "b"; value: Uint8Array };

export interface OscMessage {
  kind: "message";
  address: string;
  args: OscArg[];
}

export interface OscBundle {
  kind: "bundle";
  timetag: bigint;
  elements: OscPacket[];
}

export type OscPacket = OscMessage | OscBundle;

export interface DecodeOscOptions {
  /** Maximum packet size cap in bytes (default `4096`). */
  maxPacketBytes?: number;
  /** Maximum OSC `#bundle` nesting depth (default `2`). */
  maxBundleDepth?: number;
  /** Maximum total items/messages across packet/bundle tree (default `64`). */
  maxItems?: number;
  /** When `true`, strictly enforces `/VMC/Ext/*` allowlist + exact argument schema. */
  allowlistVmcOnly?: boolean;
}

export type SafeVmcOscDecodeResult =
  | { ok: true; packet: OscPacket; messages: OscMessage[] }
  | {
      ok: false;
      code:
        | "PACKET_TOO_LARGE"
        | "MALFORMED_LENGTH"
        | "MALFORMED_PADDING"
        | "BUNDLE_DEPTH_EXCEEDED"
        | "BUNDLE_ITEMS_EXCEEDED"
        | "NON_FINITE_FLOAT"
        | "OVERSIZED_STRING"
        | "DISALLOWED_ADDRESS"
        | "INVALID_VMC_SCHEMA"
        | "PARSE_ERROR";
      reason: string;
    };

export interface VtsParameterValue {
  id: string;
  value: number;
}

export interface VtsLoopbackClientOptions {
  url: string;
  pluginName: string;
  pluginDeveloper: string;
  authToken?: string;
  connectTimeoutMs?: number;
  rpcTimeoutMs?: number;
}

export interface VmcInboundBonePose {
  pos: { x: number; y: number; z: number };
  rot: VmcQuaternion;
}

export interface VmcInboundPoseSnapshot {
  bones: Record<string, VmcInboundBonePose>;
  rootPos: VmcInboundBonePose | null;
  blendshapes: Record<string, number>;
  lastTimestampSec: number | null;
  updatedAtMs: number | null;
}

export interface VmcInboundStats {
  listening: boolean;
  bindHost: "127.0.0.1";
  port: number | null;
  packetsAccepted: number;
  packetsDroppedOversize: number;
  packetsDroppedRateLimit: number;
  packetsDroppedMalformed: number;
  packetsDroppedNonLoopback: number;
  lastTeardownMs: number | null;
}

export interface VmcInboundReceiverOptions {
  /** Strictly `"127.0.0.1"` ONLY — wildcard `0.0.0.0` and non-loopback binds are rejected fail-closed. */
  bindHost?: string;
  /** Port to bind on `127.0.0.1` (`0` picks an ephemeral port, or `1..65535`). */
  port?: number;
  /** Maximum inbound packet rate in Hz (default & hard ceiling `120`). */
  maxRateHz?: number;
  /** Optional clock for deterministic rate-limit testing. */
  now?: () => number;
  /** Listener invoked on every accepted `/VMC/Ext/*` pose update. */
  onPoseUpdate?: (snapshot: VmcInboundPoseSnapshot) => void;
}

export interface VmcBridgeOptions {
  initialConfig?: VmcBridgeConfigPatch;
  handsOff?: boolean;
  vaultLocked?: boolean;
  vtsConnectTimeoutMs?: number;
  vtsRpcTimeoutMs?: number;
  now?: () => number;
}
