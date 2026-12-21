import type {
  ConfiguredClusterPeerBackend,
  ConfiguredClusterPeerRole,
  NodeCircuitState,
} from "../core/clusterFailover.ts";

/**
 * Shared IPC contract for Workbench *Home Cluster Topology & Thermal* (`src/shared/v82HomeClusterIpc.ts`).
 *
 * Strictly real production LAN cluster peer configuration, real local GPU hardware telemetry,
 * pre-transmit DER SHA-256 pinned `X25519MLKEM768` TLS 1.3 probes, and `cluster-failover.enc`
 * circuit-breaker/checkpoint inspection — zero fake loopback rings or synthetic token demos.
 */

export const HOME_CLUSTER_LOCAL_ONLY_NOTICE =
  "Local-only mode — no remote LAN cluster peers configured." as const;

export const HOME_CLUSTER_IPC_CHANNELS = {
  snapshot: "home-cluster:snapshot",
  addPeer: "home-cluster:add-peer",
  removePeer: "home-cluster:remove-peer",
  probePeer: "home-cluster:probe-peer",
  probeLocalGpu: "home-cluster:probe-local-gpu",
  probeTb5Host: "home-cluster:probe-tb5-host",
  recordThermalEvent: "home-cluster:record-thermal-event",
  resetCircuit: "home-cluster:reset-circuit",
  registerByoEndpoint: "home-cluster:register-byo-endpoint",
  runSelfTest: "home-cluster:run-self-test",
} as const;

export interface HomeClusterLocalGpuView {
  readonly gpuName: string | null;
  readonly vramFreeMb: number;
  readonly vramTotalMb: number;
  readonly gpuTempC: number | null;
  readonly thermalState: "nominal" | "throttling" | "unknown";
  readonly source: "nvml" | "dxgi" | "sysfs" | "metal" | "unknown";
  readonly computeBackend: string;
  readonly probedAtMs: number | null;
}

export interface HomeClusterNodeView {
  readonly id: string;
  readonly label: string;
  readonly backend: ConfiguredClusterPeerBackend;
  readonly role: ConfiguredClusterPeerRole;
  readonly host: string;
  readonly port: number;
  readonly modelId: string | null;
  readonly pinned: boolean;
  readonly pinSha256Prefix: string | null;
  readonly negotiatedGroup: string | null;
  readonly tlsProtocol: string | null;
  readonly vramFreeMb: number | null;
  readonly vramTotalMb: number | null;
  readonly models: readonly string[];
  readonly healthy: boolean;
  readonly lastProbedAtMs: number | null;
  readonly lastLatencyMs: number | null;
  readonly lastFailureCode: string | null;
  readonly failoversLastHour: number;
  readonly thermalEventsLastHour: number;
  readonly circuitState: NodeCircuitState;
  readonly cooldownRemainingMs: number;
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

export interface HomeClusterTb5RdmaView {
  readonly hostStatus: "rdma_active" | "unavailable_on_host";
  readonly protocol: string;
  readonly zeroPythonEnforced: boolean;
  readonly platform: string;
  readonly arch: string;
  readonly hasAppleSilicon: boolean;
  readonly hasThunderbolt5: boolean;
  readonly hasRdmaVerbs: boolean;
  readonly hasNativeMlxCpp: boolean;
  readonly maxTheoreticalBandwidthGbps: number;
  readonly hostReason: string;
  readonly topology: "unconfigured" | "direct" | "ring";
  readonly collective: "none" | "direct_pinned_pqc_mtls" | "jaccl_ring_all_reduce";
  readonly worldSize: number;
  readonly configuredTb5Peers: number;
  readonly healthyTb5Peers: number;
  readonly tensorParallelDegree: number;
  readonly hasSamples: boolean;
  readonly lastAllReduceLatencyMs: number | null;
  readonly lastConnectLatencyMs: number | null;
  readonly lastNegotiatedGroup: string | null;
  readonly totalDispatches: number;
  readonly totalFailovers: number;
  readonly totalPinRefusals: number;
  readonly totalPqcDowngradeRefusals: number;
  readonly probedAtMs: number | null;
}

export interface HomeClusterSnapshotView {
  readonly vaultLocked: boolean;
  readonly handsOff: boolean;
  readonly mode: "local_only" | "cluster_configured";
  readonly modeNotice: string;
  readonly requiredGroup: "X25519MLKEM768";
  readonly runtimePqcSupported: boolean;
  readonly localGpu: HomeClusterLocalGpuView;
  readonly tb5Rdma: HomeClusterTb5RdmaView;
  readonly nodes: readonly HomeClusterNodeView[];
  readonly checkpoint: HomeClusterCheckpointView;
  readonly lastFailover: HomeClusterFailoverView | null;
  readonly lastUpdatedAtMs: number;
}

export interface HomeClusterActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly snapshot: HomeClusterSnapshotView;
}

export interface HomeClusterAddPeerRequest {
  readonly id?: string;
  readonly label?: string;
  readonly host?: string;
  readonly port?: number;
  readonly certPinSha256?: string;
  readonly backend?: string;
  readonly role?: string;
  readonly modelId?: string;
  /** Any bundle/spawn key is forwarded verbatim so the core validator refuses it fail-closed. */
  readonly [key: string]: unknown;
}

export interface HomeClusterByoEndpointRequest {
  readonly kind?: string;
  readonly id?: string;
  readonly endpoint?: string;
  readonly expectedServerCertSha256?: string;
  readonly label?: string;
  readonly modelId?: string;
  /** Any bundle/spawn key is forwarded verbatim so the core validator refuses it fail-closed. */
  readonly [key: string]: unknown;
}

export interface HomeClusterWorkbenchBridge {
  getSnapshot(): Promise<HomeClusterSnapshotView>;
  addPeer(request: HomeClusterAddPeerRequest): Promise<HomeClusterActionResult>;
  removePeer(peerId: string): Promise<HomeClusterActionResult>;
  probePeer(peerId: string): Promise<HomeClusterActionResult>;
  probeLocalGpu(): Promise<HomeClusterActionResult>;
  probeTb5Host(): Promise<HomeClusterActionResult>;
  recordThermalEvent(nodeId: string): Promise<HomeClusterActionResult>;
  resetCircuit(nodeId: string): Promise<HomeClusterActionResult>;
  registerByoEndpoint(request: HomeClusterByoEndpointRequest): Promise<HomeClusterActionResult>;
  runSelfTest(): Promise<HomeClusterActionResult>;
}
