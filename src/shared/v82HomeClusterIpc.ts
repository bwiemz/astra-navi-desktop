import type { NodeCircuitState } from "../core/clusterFailover.ts";
import type { ClusterBackendKind } from "../core/primaClusterAdapter.ts";

/**
 * Shared IPC contract for Roadmap v8 Phase `v8.2` Track 2 Workbench
 * *Home Cluster Topology & Thermal* (`prima.cpp` PRP / `llama.cpp` `rpc-server` inside
 * `X25519MLKEM768` pinned mTLS + `cluster-failover.enc` circuit-breaker failover).
 */

export const HOME_CLUSTER_IPC_CHANNELS = {
  snapshot: "home-cluster:snapshot",
  startLoopbackRing: "home-cluster:start-loopback-ring",
  runRingInference: "home-cluster:run-ring-inference",
  simulateDropFailover: "home-cluster:simulate-drop-failover",
  recordThermalEvent: "home-cluster:record-thermal-event",
  resetCircuit: "home-cluster:reset-circuit",
  registerByoEndpoint: "home-cluster:register-byo-endpoint",
  runSelfTest: "home-cluster:run-self-test",
  teardownRing: "home-cluster:teardown-ring",
} as const;

export interface HomeClusterNodeView {
  readonly id: string;
  readonly label: string;
  readonly backend: ClusterBackendKind;
  readonly address: string;
  readonly port: number;
  readonly pinned: boolean;
  readonly pinSha256Prefix: string | null;
  readonly negotiatedGroup: string | null;
  readonly tlsProtocol: string | null;
  readonly layerRange: readonly [number, number] | null;
  readonly vramFreeMb: number;
  readonly vramTotalMb: number;
  readonly gpuTempC: number | null;
  readonly thermalState: "nominal" | "throttling" | "unknown";
  readonly healthy: boolean;
  readonly lastFailureCode: string | null;
  readonly failoversLastHour: number;
  readonly thermalEventsLastHour: number;
  readonly circuitState: NodeCircuitState;
  readonly cooldownRemainingMs: number;
  readonly simulatedLoopback: boolean;
}

export interface HomeClusterHaldaView {
  readonly modelId: string;
  readonly totalLayers: number;
  readonly ok: boolean;
  readonly reason: string;
  readonly windows: readonly { nodeId: string; layerStart: number; layerEnd: number; layerCount: number }[];
}

export interface HomeClusterCheckpointView {
  readonly sealedFile: string;
  readonly persisted: boolean;
  readonly sealedBytes: number;
  readonly turnCount: number;
  readonly lastTurnId: string | null;
  readonly lastCheckpointAtMs: number | null;
  readonly lastRecoveredTurnId: string | null;
  readonly lastFailoverMs: number | null;
}

export interface HomeClusterFailoverView {
  readonly turnId: string;
  readonly nodeId: string;
  readonly executedOn: "cluster" | "local_fallback";
  readonly failureCode: string | null;
  readonly failoverMs: number | null;
  readonly withinTarget: boolean;
  readonly recoveredTokens: number;
  readonly recoveredToolCalls: number;
  readonly corruptedToolCalls: number;
  readonly mcp10Violations: number;
  readonly interruptedToolCallsRequiringReapproval: number;
  readonly circuitState: NodeCircuitState;
}

export interface HomeClusterRingView {
  readonly ok: boolean;
  readonly stages: number;
  readonly allPqc: boolean;
  readonly allPinned: boolean;
  readonly totalLatencyMs: number;
  readonly failureCode: string | null;
}

export interface HomeClusterSnapshotView {
  readonly vaultLocked: boolean;
  readonly handsOff: boolean;
  readonly ringActive: boolean;
  readonly requiredGroup: "X25519MLKEM768";
  readonly runtimePqcSupported: boolean;
  readonly nodes: readonly HomeClusterNodeView[];
  readonly halda: HomeClusterHaldaView | null;
  readonly checkpoint: HomeClusterCheckpointView;
  readonly lastFailover: HomeClusterFailoverView | null;
  readonly lastRing: HomeClusterRingView | null;
  readonly lastUpdatedAtMs: number;
}

export interface HomeClusterActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly snapshot: HomeClusterSnapshotView;
}

export interface HomeClusterByoEndpointRequest {
  readonly kind?: string;
  readonly id?: string;
  readonly endpoint?: string;
  readonly expectedServerCertSha256?: string;
  readonly label?: string;
  /** Any bundle/spawn key is forwarded verbatim so the core validator can refuse it fail-closed. */
  readonly [key: string]: unknown;
}

export interface HomeClusterWorkbenchBridge {
  getSnapshot(): Promise<HomeClusterSnapshotView>;
  startLoopbackRing(): Promise<HomeClusterActionResult>;
  runRingInference(prompt?: string): Promise<HomeClusterActionResult>;
  simulateDropFailover(nodeId?: string): Promise<HomeClusterActionResult>;
  recordThermalEvent(nodeId: string): Promise<HomeClusterActionResult>;
  resetCircuit(nodeId: string): Promise<HomeClusterActionResult>;
  registerByoEndpoint(request: HomeClusterByoEndpointRequest): Promise<HomeClusterActionResult>;
  runSelfTest(): Promise<HomeClusterActionResult>;
  teardownRing(): Promise<HomeClusterActionResult>;
}
