import type { CrossDeviceApprovalToken } from "../core/missionApproval.ts";

/**
 * Shared IPC contracts & view models for Phase v6.4 Track 2:
 * Cross-Machine AAIF A2A + MCP Personal Fleet Orchestration & Live Workbench *Personal Fleet DAG* UI.
 */

export const A2A_FLEET_IPC_CHANNELS = {
  status: "a2a-fleet:status",
  enrollNode: "a2a-fleet:enroll-node",
  revokeNode: "a2a-fleet:revoke-node",
  dispatchMission: "a2a-fleet:dispatch-mission",
  approveStep: "a2a-fleet:approve-step",
  abortMission: "a2a-fleet:abort-mission",
} as const;

export type MissionDagAccessClass = "read_only" | "write_or_destructive";

export type MissionDagNodeStatus =
  | "pending"
  | "ready"
  | "awaiting_owner_approval"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "rejected";

export type MissionDagTaintLabel =
  | "task_scoped_clean"
  | "owner_vault"
  | "private_memory"
  | "untrusted_external";

export type FleetCardVerificationStatus =
  | "verified"
  | "expired"
  | "forged"
  | "pin_mismatch"
  | "revoked";

export interface AaifAgentSkillDescriptor {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly accessClass: MissionDagAccessClass;
  readonly mcpTool?: boolean;
}

export interface SignedAaifAgentCard {
  readonly protocolVersion: "1.0";
  readonly nodeId: string;
  readonly displayName: string;
  readonly endpoint: string;
  readonly pinnedCertSha256: string;
  readonly signingPublicKeyPem: string;
  readonly capabilities: readonly AaifAgentSkillDescriptor[];
  readonly mcpTools: readonly string[];
  readonly vramTotalMb: number;
  readonly vramFreeMb: number;
  readonly gpuModel?: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly signature: string;
}

export interface A2aFleetNodeView {
  readonly nodeId: string;
  readonly displayName: string;
  readonly endpoint: string;
  readonly pinnedCertSha256: string;
  readonly cardStatus: FleetCardVerificationStatus;
  readonly cardVerified: boolean;
  readonly cardError?: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly vramTotalMb: number;
  readonly vramFreeMb: number;
  readonly gpuModel?: string;
  readonly skills: readonly AaifAgentSkillDescriptor[];
  readonly mcpTools: readonly string[];
  readonly enrolledAt: string;
  readonly lastSeenAt?: string;
  readonly revoked: boolean;
}

export interface MissionDagNodeInput {
  readonly id: string;
  readonly title: string;
  readonly targetNodeId: string;
  readonly skill: string;
  readonly dependsOn?: readonly string[];
  readonly accessClass: MissionDagAccessClass;
  readonly touchesSecretsOrFs?: boolean;
  readonly taskScopedPayload?: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
  readonly taintLabel?: MissionDagTaintLabel;
}

export interface A2aFleetStepView {
  readonly id: string;
  readonly title: string;
  readonly targetNodeId: string;
  readonly skill: string;
  readonly dependsOn: readonly string[];
  readonly accessClass: MissionDagAccessClass;
  readonly status: MissionDagNodeStatus;
  readonly requiresOwnerApproval: boolean;
  readonly approvalId?: string;
  readonly approvedBy?: "desktop_owner" | "phone_token" | "watch_token";
  readonly approvalTokenId?: string;
  readonly startedAtMs?: number;
  readonly finishedAtMs?: number;
  readonly durationMs?: number;
  readonly vramUsedMb?: number;
  readonly costUsd?: number;
  readonly artifactSha256?: string;
  readonly artifactBytes?: number;
  readonly artifactName?: string;
  readonly outputSummary?: string;
  readonly error?: string;
}

export interface A2aFleetMissionView {
  readonly missionId: string;
  readonly title: string;
  readonly status:
    | "running"
    | "awaiting_owner_approval"
    | "completed"
    | "failed"
    | "cancelled";
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly completedSteps: number;
  readonly totalSteps: number;
  readonly totalVramPeakMb: number;
  readonly totalCostUsd: number;
  readonly activeSubprocessPids: number;
  readonly steps: readonly A2aFleetStepView[];
  readonly error?: string;
}

export interface A2aFleetSnapshot {
  readonly available?: boolean;
  readonly unavailableReason?: string;
  readonly localNodeId: string;
  readonly localDisplayName: string;
  readonly localCertSha256: string;
  readonly localEndpoint: string | null;
  readonly mtlsPinningRequired: true;
  readonly handsOff: boolean;
  readonly vaultLocked: boolean;
  readonly stationConnectedClients: number;
  readonly nodes: readonly A2aFleetNodeView[];
  readonly missions: readonly A2aFleetMissionView[];
  readonly lastUpdatedAtMs: number;
}

export interface A2aFleetEnrollRequest {
  readonly card: SignedAaifAgentCard;
  readonly expectedCertSha256?: string;
}

export interface A2aFleetDispatchRequest {
  readonly missionId?: string;
  readonly title: string;
  readonly nodes: readonly MissionDagNodeInput[];
}

export interface A2aFleetApproveStepRequest {
  readonly missionId: string;
  readonly stepId: string;
  readonly allow: boolean;
  readonly ownerConfirmed?: boolean;
  readonly approvalToken?: CrossDeviceApprovalToken;
  readonly deviceId?: string;
  readonly byEndpoint?: "desktop" | "phone" | "watch";
}

export interface A2aFleetActionResult {
  readonly ok: boolean;
  readonly message: string;
  readonly code?: string;
  readonly node?: A2aFleetNodeView;
  readonly mission?: A2aFleetMissionView;
  readonly reapedPids?: readonly number[];
}

export interface A2aFleetWorkbenchBridge {
  getStatus(): Promise<A2aFleetSnapshot>;
  enrollNode(request: A2aFleetEnrollRequest): Promise<A2aFleetActionResult>;
  revokeNode(nodeId: string): Promise<A2aFleetActionResult>;
  dispatchMission(request: A2aFleetDispatchRequest): Promise<A2aFleetActionResult>;
  approveStep(request: A2aFleetApproveStepRequest): Promise<A2aFleetActionResult>;
  abortMission(missionId: string, reason?: string): Promise<A2aFleetActionResult>;
}
