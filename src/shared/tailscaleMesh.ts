import type { QrMatrix } from "../core/qrCode.ts";

export type PrivateMeshKind = "tailscale" | "wireguard";

export const TAILSCALE_MESH_WIZARD_ROOT_ID = "tailscale-mesh-wizard-root";

export const TAILSCALE_MESH_IPC = {
  discover: "tailscale-mesh:discover",
  validate: "tailscale-mesh:validate",
  createPairing: "tailscale-mesh:create-pairing",
} as const;

export interface PrivateMeshInterface {
  name: string;
  mesh: PrivateMeshKind;
  address: string;
  family: "IPv4" | "IPv6";
  cidr?: string;
}

export interface PrivateMeshRecommendedEndpoint {
  mesh: PrivateMeshKind;
  label: string;
  addr: string;
  host: string;
  port: number;
  isMagicDns: boolean;
}

export interface PrivateMeshDiscoveryResult {
  detected: boolean;
  tailscaleInstalled: boolean;
  tailscaleRunning: boolean;
  tailscaleBackendState: string | null;
  magicDnsHost: string | null;
  stationRunning: boolean;
  stationPort: number | null;
  certFingerprintSha256: string | null;
  interfaces: PrivateMeshInterface[];
  recommendedEndpoints: PrivateMeshRecommendedEndpoint[];
  guidanceSteps: string[];
}

export interface PrivateMeshEndpointInput {
  addr: string;
  certFingerprintSha256?: string | null;
  mesh?: PrivateMeshKind;
  /** When true and `certFingerprintSha256` is omitted/empty, resolve local Station's fingerprint. */
  useStationFingerprint?: boolean;
}

export type PrivateMeshValidationCode =
  | "invalid-url"
  | "insecure-scheme"
  | "forbidden-url-parts"
  | "invalid-port"
  | "disallowed-host"
  | "missing-cert-fingerprint"
  | "invalid-cert-fingerprint"
  | "invalid-mesh-kind"
  | "invalid-token";

export type PrivateMeshValidationResult =
  | {
      ok: true;
      normalizedAddr: string;
      host: string;
      port: number;
      mesh: PrivateMeshKind;
      certFingerprintSha256: string;
      isMagicDns: boolean;
    }
  | {
      ok: false;
      code: PrivateMeshValidationCode;
      reason: string;
    };

export interface PrivateMeshPairingCreateRequest {
  addr: string;
  mesh: PrivateMeshKind;
}

export type PrivateMeshPairingCreateResult =
  | {
      ok: true;
      deepLink: string;
      qrMatrix: QrMatrix;
      normalizedAddr: string;
      certFingerprintSha256: string;
      mesh: PrivateMeshKind;
      code: string;
      expiresAt: number;
    }
  | {
      ok: false;
      code: PrivateMeshValidationCode | "station-offline";
      reason: string;
    };

export interface PrivateMeshRevokeEverywhereResult {
  readonly ok: boolean;
  readonly deviceId: string;
  readonly existed?: boolean;
  readonly droppedSseStreams?: number;
  readonly droppedVoiceStreams?: number;
  readonly elapsedMs?: number;
  readonly gossipQueued?: boolean;
  readonly reason?: string;
  readonly error?: string;
}

/** Renderer-side API passed into `mountTailscaleMeshWizard(container, api)`. */
export interface TailscaleMeshWizardApi {
  discover(): Promise<PrivateMeshDiscoveryResult>;
  validate(input: PrivateMeshEndpointInput): Promise<PrivateMeshValidationResult>;
  createPairing(input: PrivateMeshPairingCreateRequest): Promise<PrivateMeshPairingCreateResult>;
  revokeEverywhere?:
    | ((
        deviceId: string,
        opts?: { reason?: string },
      ) => Promise<PrivateMeshRevokeEverywhereResult | undefined> | PrivateMeshRevokeEverywhereResult | undefined)
    | ((deviceId: string, opts?: { reason?: string }) => Promise<void> | void);
}
