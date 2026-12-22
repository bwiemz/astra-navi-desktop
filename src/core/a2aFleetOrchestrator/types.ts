import type { ChildProcess } from "node:child_process";
import type {
  A2aFleetMissionView,
  A2aFleetSnapshot,
  FleetCardVerificationStatus,
  MissionDagAccessClass,
  MissionDagNodeInput,
  MissionDagNodeStatus,
  SignedAaifAgentCard,
} from "../../shared/v64A2aFleetIpc.ts";
import type { FourDeviceLeaseLedger } from "../continuity.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { StationContinuityHub } from "../stationContinuityWs.ts";

export type UnsignedAaifAgentCard = Omit<SignedAaifAgentCard, "signature">;

export interface SignedCardVerificationResult {
  readonly ok: boolean;
  readonly status: FleetCardVerificationStatus;
  readonly reason: string;
  readonly card?: SignedAaifAgentCard;
}

export interface FleetPayloadSanitizeResult {
  readonly ok: boolean;
  readonly sanitizedPayload?: Record<string, unknown>;
  readonly reason: string;
  readonly code?:
    | "TAINTED_PAYLOAD_BLOCKED"
    | "FORBIDDEN_KEY_BLOCKED"
    | "SECRET_CANARY_BLOCKED"
    | "PAYLOAD_TOO_LARGE";
}

export interface FleetExecutionEnvelope {
  readonly senderNodeId: string;
  readonly targetNodeId: string;
  readonly missionId: string;
  readonly stepId: string;
  readonly skill: string;
  readonly accessClass: MissionDagAccessClass;
  readonly issuedAtMs: number;
  readonly nonce: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly ownerApprovalDigest?: string;
  readonly approvalProofKind?: "desktop_owner" | "phone_token" | "watch_token";
  readonly signature: string;
}

export interface PinnedMtlsClientIdentity {
  readonly clientCertPem: string;
  readonly clientKeyPem: string;
}

export interface PinnedMtlsHttpResponse {
  readonly status: number;
  readonly peerCertSha256: string;
  readonly body: Record<string, unknown>;
  readonly applicationBytesWritten: number;
}

export interface FleetWorkerExecutionResult {
  readonly ok: boolean;
  readonly outputSummary: string;
  readonly vramUsedMb?: number;
  readonly costUsd?: number;
  readonly artifactName?: string;
  readonly artifactBase64?: string;
  readonly artifactSha256?: string;
  readonly error?: string;
}

export interface PinnedMtlsA2aWorkerServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly tlsKeyPem: string;
  readonly tlsCertPem: string;
  readonly getAgentCard: () => SignedAaifAgentCard;
  readonly allowedClientCertSha256: readonly string[];
  readonly trustedClientPublicKeys: Readonly<Record<string, string>>;
  readonly onExecute: (
    envelope: FleetExecutionEnvelope,
    signal: AbortSignal,
  ) => Promise<FleetWorkerExecutionResult>;
  readonly onMetrics?: (metrics: { executeRequests: number; executeBytes: number }) => void;
}

export interface PinnedMtlsA2aWorkerServerHandle {
  readonly url: string;
  readonly port: number;
  readonly certSha256: string;
  readonly stats: () => { executeRequests: number; executeBytes: number; cardRequests: number };
  close(): Promise<void>;
}

export interface LocalFleetIdentity {
  readonly nodeId: string;
  readonly displayName: string;
  readonly signingPublicKeyPem: string;
  readonly signingPrivateKeyPem: string;
  readonly tlsKeyPem: string;
  readonly tlsCertPem: string;
  readonly certSha256: string;
}

export interface PersistedA2aFleetState {
  readonly version: 1;
  readonly localIdentity: LocalFleetIdentity | null;
  readonly nodes: readonly InternalEnrolledNode[];
  readonly revokedCertPins: readonly string[];
  readonly revokedPublicKeys: readonly string[];
  readonly missions: readonly {
    readonly missionId: string;
    readonly title: string;
    readonly createdAtMs: number;
    readonly updatedAtMs: number;
    readonly status: A2aFleetMissionView["status"];
    readonly stepOrder: readonly string[];
    readonly steps: readonly InternalStepState[];
    readonly error?: string;
  }[];
}

export interface A2aFleetOrchestratorOptions {
  readonly localIdentity?: LocalFleetIdentity;
  readonly localDisplayName?: string;
  readonly dataDir?: string;
  readonly encryptedStore?: EncryptedStore | null;
  readonly getEncryptedStore?: () => EncryptedStore | null;
  readonly isHandsOff?: () => boolean;
  readonly isVaultLocked?: () => boolean;
  readonly getStationContinuityHub?: () => StationContinuityHub | null;
  readonly getLeaseLedger?: () => FourDeviceLeaseLedger | null;
  readonly approvalSecret?: string | Buffer;
  readonly getSecretCanaries?: () => readonly string[];
  readonly now?: () => number;
  readonly onSnapshotChanged?: (snapshot: A2aFleetSnapshot) => void;
}

export interface InternalEnrolledNode {
  card: SignedAaifAgentCard;
  cardStatus: FleetCardVerificationStatus;
  cardError?: string;
  enrolledAt: string;
  lastSeenAt?: string;
  revoked: boolean;
}

export interface InternalStepState {
  readonly input: MissionDagNodeInput;
  readonly dependsOn: readonly string[];
  readonly requiresOwnerApproval: boolean;
  status: MissionDagNodeStatus;
  approvalId?: string;
  approvalCommand?: string;
  approvalActionDigest?: string;
  approvedBy?: "desktop_owner" | "phone_token" | "watch_token";
  approvalTokenId?: string;
  approvalDigestForWire?: string;
  startedAtMs?: number;
  finishedAtMs?: number;
  durationMs?: number;
  vramUsedMb?: number;
  costUsd?: number;
  artifactSha256?: string;
  artifactBytes?: number;
  artifactName?: string;
  outputSummary?: string;
  error?: string;
}

export interface InternalMissionState {
  readonly missionId: string;
  readonly title: string;
  readonly createdAtMs: number;
  updatedAtMs: number;
  status: A2aFleetMissionView["status"];
  readonly steps: Map<string, InternalStepState>;
  readonly stepOrder: string[];
  readonly abortController: AbortController;
  readonly trackedSubprocesses: Set<ChildProcess>;
  readonly runningPromises: Set<Promise<void>>;
  error?: string;
}
