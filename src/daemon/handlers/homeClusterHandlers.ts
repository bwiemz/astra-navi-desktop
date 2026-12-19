import { X509Certificate } from "node:crypto";
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";
import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  ClusterFailoverController,
  ClusterFailoverError,
  type FailoverTurnResult,
  type LocalResumeContext,
  type NodeCircuitHealth,
} from "../../core/clusterFailover.ts";
import {
  connectPinnedPqcMtlsSocket,
  HomeClusterFabricError,
  HomeClusterFabricManager,
  startPrimaCppRingNodeServer,
  type PrimaRingNodeServerHandle,
} from "../../core/homeClusterFabric.ts";
import { certDerSha256, encodePairMdnsAnnouncement } from "../../core/lanOffload.ts";
import { LlamaRpcTunnelManager } from "../../core/llamaRpcTunnel.ts";
import { buildPqcTlsServerOptions, getPqcTlsRuntimeCapabilities, PQC_TLS_HYBRID_GROUP } from "../../core/pqcTls.ts";
import {
  planHaldaLayerAssignment,
  PrimaPrpClusterAdapter,
  probeGgmlRpcViaLoopbackTunnel,
  startGgmlRpcPinnedNodeServer,
  validateClusterBackendConfig,
  validateHaldaLayerPlan,
  type ClusterBackendKind,
  type GgmlRpcNodeServerHandle,
  type HaldaLayerPlan,
  type ValidatedClusterBackend,
} from "../../core/primaClusterAdapter.ts";
import { generateSelfSignedCertPem } from "../../core/selfSignedCert.ts";
import type {
  HomeClusterActionResult,
  HomeClusterByoEndpointRequest,
  HomeClusterFailoverView,
  HomeClusterNodeView,
  HomeClusterRingView,
  HomeClusterSnapshotView,
} from "../../shared/v82HomeClusterIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Roadmap v8 Phase `v8.2` Track 2 Daemon RPC Controller (`src/daemon/handlers/homeClusterHandlers.ts`).
 *
 * Strictly zero `"electron"` imports. Hosts the zero-Python home-cluster fabric (`prima.cpp` PRP ring
 * + `llama.cpp` `rpc-server` tunnel, both TLS 1.3 `X25519MLKEM768` DER-pinned mTLS), external BYO
 * `mlx.distributed` / `exo` endpoint registry (never bundled or spawned), and the
 * `ClusterFailoverController` (`cluster-failover.enc`).
 *
 * The Workbench "Start loopback ring" action runs THREE real `127.0.0.1` pinned-PQC-mTLS ring nodes
 * plus one `rpc-server`-framing node in-process with simulated VRAM / thermal telemetry, because
 * physical multi-host hardware and compiled `prima.cpp` / `rpc-server` binaries are not assumed.
 *
 * Cold boot (`CLM-60`): zero sockets, zero timers, zero disk writes until an explicit RPC.
 * Screen/vault lock (`isLocked()`): snapshot redacted, every mutating/probe RPC refused
 * `VAULT_LOCKED`, and `releaseLockedCaches()` tears down every socket and the in-memory DB.
 */

export interface HomeClusterHandlerDeps {
  readonly config: ConfigStore;
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly now?: () => number;
  readonly cooldownMs?: number;
  /** Optional real local 9B/27B continuation; defaults to the deterministic local executor. */
  readonly localGenerate?: (ctx: LocalResumeContext) => Promise<string> | string;
}

export interface HomeClusterController {
  getFailoverController(): ClusterFailoverController;
  getSnapshot(): Promise<HomeClusterSnapshotView>;
  startLoopbackRing(): Promise<HomeClusterActionResult>;
  runRingInference(prompt?: string): Promise<HomeClusterActionResult>;
  simulateDropFailover(nodeId?: string): Promise<HomeClusterActionResult>;
  recordThermalEvent(nodeId: string): Promise<HomeClusterActionResult>;
  resetCircuit(nodeId: string): Promise<HomeClusterActionResult>;
  registerByoEndpoint(request: HomeClusterByoEndpointRequest): Promise<HomeClusterActionResult>;
  runSelfTest(): Promise<HomeClusterActionResult>;
  teardownRing(): Promise<HomeClusterActionResult>;
  releaseLockedCaches(): void;
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

interface LoopbackNode {
  readonly id: string;
  readonly backend: ClusterBackendKind;
  readonly handle: PrimaRingNodeServerHandle | GgmlRpcNodeServerHandle;
  readonly vramTotalMb: number;
  vramFreeMb: number;
  computeTflops: number;
  gpuTempC: number;
  throttling: boolean;
  negotiatedGroup: string | null;
  tlsProtocol: string | null;
}

interface LoopbackRing {
  readonly fabric: HomeClusterFabricManager;
  readonly adapter: PrimaPrpClusterAdapter;
  readonly tunnels: LlamaRpcTunnelManager;
  readonly nodes: Map<string, LoopbackNode>;
  plan: HaldaLayerPlan;
}

const DEMO_MODEL = { modelId: "llama-3.3-70b-q4_k_m (simulated layers)", totalLayers: 80, layerSizeMb: 240, kvPerLayerMb: 16 };
const PRIMA_NODES = [
  { id: "prima-node-1", vramTotalMb: 24_576, vramFreeMb: 22_000, computeTflops: 1.6, gpuTempC: 61 },
  { id: "prima-node-2", vramTotalMb: 16_384, vramFreeMb: 14_500, computeTflops: 1.0, gpuTempC: 58 },
  { id: "prima-node-3", vramTotalMb: 12_288, vramFreeMb: 10_800, computeTflops: 0.7, gpuTempC: 55 },
] as const;
const RPC_NODE = { id: "rpc-node-1", vramTotalMb: 16_384, vramFreeMb: 12_288 } as const;

function makeCert(cn: string): { certPem: string; keyPem: string; sha256: string } {
  const { certPem, keyPem } = generateSelfSignedCertPem({ commonName: cn, ipAddresses: ["127.0.0.1"], days: 2 });
  return { certPem, keyPem, sha256: certDerSha256(new X509Certificate(certPem).raw) };
}

function defaultLocalGenerate(ctx: LocalResumeContext): string {
  return ` [local ${ctx.modelTier.toUpperCase()} executor resumed turn ${ctx.turnId} after ${ctx.tokensEmitted} cluster tokens; ${ctx.completedToolCalls.length} verified tool result(s) carried, ${ctx.interruptedToolCalls.length} interrupted call(s) held for re-approval]`;
}

export function createHomeClusterHandlers(deps: HomeClusterHandlerDeps): HomeClusterController {
  const now = deps.now ?? Date.now;
  let failover: ClusterFailoverController | null = null;
  let ring: LoopbackRing | null = null;
  const byo = new Map<string, { backend: ValidatedClusterBackend; probe: string }>();
  let lastRing: HomeClusterRingView | null = null;
  let lastFailover: HomeClusterFailoverView | null = null;

  const getFailoverController = (): ClusterFailoverController => {
    if (!failover) {
      failover = new ClusterFailoverController({
        dataDir: deps.dataPath,
        encryptedStore: deps.getEncryptedStore(),
        now,
        ...(deps.cooldownMs !== undefined ? { cooldownMs: deps.cooldownMs } : {}),
      });
    }
    failover.setEncryptedStore(deps.getEncryptedStore());
    return failover;
  };

  const handsOff = (): boolean => deps.config.value.handsOff === true;

  const closeRing = async (r: LoopbackRing): Promise<void> => {
    await r.fabric.killAll("home-cluster-teardown").catch(() => undefined);
    await r.tunnels.onPrivacyBoundary("screen-lock").catch(() => undefined);
    await Promise.all([...r.nodes.values()].map((n) => n.handle.close().catch(() => undefined)));
  };

  const healthMap = async (): Promise<Map<string, NodeCircuitHealth>> => {
    const map = new Map<string, NodeCircuitHealth>();
    if (!deps.getEncryptedStore()) return map;
    try {
      for (const h of await getFailoverController().listNodeHealth()) map.set(h.nodeId, h);
    } catch {
      // tampered / unreadable sealed file: surface empty health (routing stays fail-closed)
    }
    return map;
  };

  const getSnapshot = async (): Promise<HomeClusterSnapshotView> => {
    const locked = deps.isLocked();
    const base = {
      handsOff: handsOff(),
      requiredGroup: PQC_TLS_HYBRID_GROUP,
      runtimePqcSupported: getPqcTlsRuntimeCapabilities().tlsHybridGroupSupported,
      lastUpdatedAtMs: now(),
    } as const;
    const ctrl = failover;
    const status = ctrl && !locked ? await ctrl.getStatus() : null;
    const checkpoint = {
      sealedFile: "cluster-failover.enc",
      persisted: status?.persisted ?? false,
      sealedBytes: status?.sealedBytes ?? 0,
      turnCount: status?.turnCount ?? 0,
      lastTurnId: status?.lastTurnId ?? null,
      lastCheckpointAtMs: status?.lastCheckpointAtMs ?? null,
      lastRecoveredTurnId: status?.lastRecoveredTurnId ?? null,
      lastFailoverMs: status?.lastFailoverMs ?? null,
    };
    if (locked) {
      return { ...base, vaultLocked: true, ringActive: false, nodes: [], halda: null, checkpoint, lastFailover: null, lastRing: null };
    }
    const health = await healthMap();
    const nodes: HomeClusterNodeView[] = [];
    if (ring) {
      const peers = new Map(ring.fabric.listPeers().map((p) => [p.id, p]));
      for (const n of ring.nodes.values()) {
        const peer = peers.get(n.id);
        const h = health.get(n.id);
        const pin = n.handle.serverCertSha256;
        nodes.push({
          id: n.id,
          label: n.backend === "prima_cpp_prp" ? `prima.cpp PRP ${n.id}` : `llama.cpp rpc-server ${n.id}`,
          backend: n.backend,
          address: n.handle.host,
          port: n.handle.port,
          pinned: true,
          pinSha256Prefix: pin.slice(0, 16),
          negotiatedGroup: n.negotiatedGroup,
          tlsProtocol: n.tlsProtocol,
          layerRange: peer?.layerRange ? [peer.layerRange[0], peer.layerRange[1]] : null,
          vramFreeMb: n.vramFreeMb,
          vramTotalMb: n.vramTotalMb,
          gpuTempC: n.gpuTempC,
          thermalState: n.throttling ? "throttling" : "nominal",
          healthy: peer ? peer.healthy : true,
          lastFailureCode: peer?.lastFailureCode ?? null,
          failoversLastHour: h?.failoversLastHour ?? 0,
          thermalEventsLastHour: h?.thermalEventsLastHour ?? 0,
          circuitState: h?.state ?? "closed",
          cooldownRemainingMs: h?.cooldownRemainingMs ?? 0,
          simulatedLoopback: true,
        });
      }
    }
    for (const { backend } of byo.values()) {
      const h = health.get(backend.id);
      nodes.push({
        id: backend.id,
        label: `${backend.kind === "exo_byo" ? "exo" : "mlx.distributed + JACCL"} (external BYO) ${backend.label}`,
        backend: backend.kind,
        address: backend.address,
        port: backend.port,
        pinned: true,
        pinSha256Prefix: backend.expectedServerCertSha256.slice(0, 16),
        negotiatedGroup: null,
        tlsProtocol: null,
        layerRange: null,
        vramFreeMb: 0,
        vramTotalMb: 0,
        gpuTempC: null,
        thermalState: "unknown",
        healthy: false,
        lastFailureCode: null,
        failoversLastHour: h?.failoversLastHour ?? 0,
        thermalEventsLastHour: h?.thermalEventsLastHour ?? 0,
        circuitState: h?.state ?? "closed",
        cooldownRemainingMs: h?.cooldownRemainingMs ?? 0,
        simulatedLoopback: false,
      });
    }
    return {
      ...base,
      vaultLocked: false,
      ringActive: ring !== null,
      nodes,
      halda: ring
        ? {
            modelId: ring.plan.modelId,
            totalLayers: ring.plan.totalLayers,
            ok: validateHaldaLayerPlan(ring.plan).ok,
            reason: ring.plan.reason,
            windows: ring.plan.windows.map((w) => ({
              nodeId: w.nodeId,
              layerStart: w.layerStart,
              layerEnd: w.layerEnd,
              layerCount: w.layerCount,
            })),
          }
        : null,
      checkpoint,
      lastFailover,
      lastRing,
    };
  };

  const result = async (ok: boolean, code: string, message: string): Promise<HomeClusterActionResult> => ({
    ok,
    code,
    message,
    snapshot: await getSnapshot(),
  });

  const guard = async (label: string): Promise<HomeClusterActionResult | null> => {
    if (deps.isLocked()) return result(false, "VAULT_LOCKED", `Refused ${label}: screen or vault is locked.`);
    if (!deps.getEncryptedStore()) return result(false, "VAULT_LOCKED", `Refused ${label}: encrypted store unavailable.`);
    if (handsOff()) return result(false, "HANDS_OFF", `Refused ${label}: Hands-Off is active (no cluster traffic).`);
    return null;
  };

  const replan = (r: LoopbackRing, health: Map<string, NodeCircuitHealth>): void => {
    r.plan = planHaldaLayerAssignment(
      [...r.nodes.values()]
        .filter((n) => n.backend === "prima_cpp_prp")
        .map((n) => ({
          id: n.id,
          vramFreeMb: n.vramFreeMb,
          computeTflops: n.computeTflops,
          thermalThrottling: n.throttling,
          quarantined: health.get(n.id)?.state === "quarantined_circuit_open",
        })),
      DEMO_MODEL,
    );
  };

  const startLoopbackRing = async (): Promise<HomeClusterActionResult> => {
    const refused = await guard("starting the loopback home-cluster ring");
    if (refused) return refused;
    if (ring) {
      await closeRing(ring);
      ring = null;
    }
    const ctrl = getFailoverController();
    await ctrl.load();
    const client = makeCert("astra-home-cluster-client");
    const fabric = new HomeClusterFabricManager({
      profile: "prima_cpp_lan",
      credentials: { clientCertPem: client.certPem, clientKeyPem: client.keyPem },
      isHandsOff: handsOff,
      now,
    });
    const nodes = new Map<string, LoopbackNode>();
    const tunnels = new LlamaRpcTunnelManager({ now });
    const partial: LoopbackRing = {
      fabric,
      adapter: new PrimaPrpClusterAdapter({ fabric, isNodeRoutable: (id) => ctrl.isNodeRoutable(id) }),
      tunnels,
      nodes,
      plan: planHaldaLayerAssignment([], DEMO_MODEL),
    };
    try {
      for (const spec of PRIMA_NODES) {
        const cert = makeCert(spec.id);
        const state: { node?: LoopbackNode } = {};
        const handle = await startPrimaCppRingNodeServer({
          nodeId: spec.id,
          host: "127.0.0.1",
          layerRange: [0, 0],
          vramFreeMb: spec.vramFreeMb,
          serverCertPem: cert.certPem,
          serverKeyPem: cert.keyPem,
          allowedClientCertSha256: [client.sha256],
          streamTokenIntervalMs: 12,
          thermalTelemetry: () => ({ gpuTempC: state.node?.gpuTempC ?? spec.gpuTempC, throttling: state.node?.throttling ?? false }),
        });
        state.node = {
          id: spec.id,
          backend: "prima_cpp_prp",
          handle,
          vramTotalMb: spec.vramTotalMb,
          vramFreeMb: spec.vramFreeMb,
          computeTflops: spec.computeTflops,
          gpuTempC: spec.gpuTempC,
          throttling: false,
          negotiatedGroup: null,
          tlsProtocol: null,
        };
        nodes.set(spec.id, state.node);
      }
      replan(partial, await healthMap());
      for (const n of nodes.values()) {
        const w = partial.plan.windows.find((x) => x.nodeId === n.id);
        fabric.registerPinnedPeer({
          id: n.id,
          address: "127.0.0.1",
          port: n.handle.port,
          expectedServerCertSha256: n.handle.serverCertSha256,
          fullMirrorTrusted: true,
          ...(w ? { layerRange: [w.layerStart, w.layerEnd] as const } : {}),
          vramFreeMb: n.vramFreeMb,
          vramTotalMb: n.vramTotalMb,
        });
      }
      // llama.cpp rpc-server framing node, reached only via the PQC pinned-mTLS loopback tunnel.
      const rpcCert = makeCert(RPC_NODE.id);
      const rpcHandle = await startGgmlRpcPinnedNodeServer({
        nodeId: RPC_NODE.id,
        serverCertPem: rpcCert.certPem,
        serverKeyPem: rpcCert.keyPem,
        allowedClientCertSha256: [client.sha256],
        freeMemBytes: RPC_NODE.vramFreeMb * 1024 * 1024,
        totalMemBytes: RPC_NODE.vramTotalMb * 1024 * 1024,
      });
      const rpcNode: LoopbackNode = {
        id: RPC_NODE.id,
        backend: "llama_cpp_rpc",
        handle: rpcHandle,
        vramTotalMb: RPC_NODE.vramTotalMb,
        vramFreeMb: RPC_NODE.vramFreeMb,
        computeTflops: 1,
        gpuTempC: 57,
        throttling: false,
        negotiatedGroup: null,
        tlsProtocol: null,
      };
      nodes.set(RPC_NODE.id, rpcNode);
      const tunnel = await tunnels.openMtlsTunnel({
        id: `tunnel-${RPC_NODE.id}`,
        mode: "mtls",
        fullMirrorTrusted: true,
        remoteHost: "127.0.0.1",
        remotePort: rpcHandle.port,
        expectedServerCertSha256: rpcHandle.serverCertSha256,
        clientCertPem: client.certPem,
        clientKeyPem: client.keyPem,
      });
      const probe = await probeGgmlRpcViaLoopbackTunnel({ host: tunnel.host, port: tunnel.port });
      const stats = tunnels.getTunnelStats(tunnel.id);
      rpcNode.negotiatedGroup = stats?.lastNegotiatedGroup ?? null;
      rpcNode.tlsProtocol = stats?.lastNegotiatedProtocol ?? null;
      if (probe.freeMemBytes !== null) rpcNode.vramFreeMb = Math.round(probe.freeMemBytes / (1024 * 1024));
      ring = partial;
      return result(
        partial.plan.ok,
        partial.plan.ok ? "LOOPBACK_RING_STARTED" : "HALDA_PLAN_INVALID",
        `Started 3 loopback prima.cpp PRP ring nodes + 1 rpc-server node (${probe.ok ? `rpc proto ${probe.protoVersion}` : probe.reason}) over pinned ${PQC_TLS_HYBRID_GROUP} mTLS; Halda: ${partial.plan.reason}`,
      );
    } catch (err) {
      await closeRing(partial);
      return result(false, "RING_START_FAILED", err instanceof Error ? err.message : String(err));
    }
  };

  const runRingInference = async (prompt?: string): Promise<HomeClusterActionResult> => {
    const refused = await guard("running ring inference");
    if (refused) return refused;
    if (!ring) return result(false, "RING_NOT_STARTED", "Start the loopback ring first.");
    await getFailoverController().load();
    replan(ring, await healthMap());
    const res = await ring.adapter.runPinnedRing(
      { modelId: ring.plan.modelId, prompt: (prompt ?? "Summarize my home-lab cluster status.").slice(0, 2_000) },
      ring.plan,
    );
    for (const s of res.stages) {
      const n = ring.nodes.get(s.peerId);
      if (n) {
        n.negotiatedGroup = s.negotiatedGroup;
        n.tlsProtocol = s.tlsProtocol;
      }
    }
    lastRing = {
      ok: res.ok,
      stages: res.stages.length,
      allPqc: res.stages.length > 0 && res.stages.every((s) => s.negotiatedGroup === PQC_TLS_HYBRID_GROUP && s.tlsProtocol === "TLSv1.3"),
      allPinned: res.stages.every((s) => s.serverCertSha256 === ring?.nodes.get(s.peerId)?.handle.serverCertSha256),
      totalLatencyMs: res.totalLatencyMs,
      failureCode: res.failureCode ?? null,
    };
    return result(
      res.ok,
      res.ok ? "RING_INFERENCE_OK" : (res.failureCode ?? "RING_FAILED"),
      res.ok
        ? `Pipelined ring completed ${res.stages.length} stage(s) over TLS 1.3 ${PQC_TLS_HYBRID_GROUP} DER-pinned mTLS in ${res.totalLatencyMs} ms.`
        : `Ring failed at ${res.failedPeerId ?? "?"}: ${res.failureReason ?? "unknown"}`,
    );
  };

  const simulateDropFailover = async (nodeId?: string): Promise<HomeClusterActionResult> => {
    const refused = await guard("running the cable-pull failover drill");
    if (refused) return refused;
    if (!ring) return result(false, "RING_NOT_STARTED", "Start the loopback ring first.");
    const r = ring;
    const target = nodeId && r.nodes.get(nodeId)?.backend === "prima_cpp_prp" ? nodeId : "prima-node-2";
    const node = r.nodes.get(target);
    if (!node) return result(false, "UNKNOWN_NODE", `Unknown ring node "${target}".`);
    const ctrl = getFailoverController();
    let streamed = 0;
    const res: FailoverTurnResult = await ctrl.runTurnWithFailover({
      conversationId: "workbench-home-cluster-drill",
      nodeId: target,
      modelId: r.plan.modelId,
      prompt: "Draft my weekly home-lab maintenance plan and read notes/todo.md.",
      localModelTier: "27b",
      clusterStream: (cb) =>
        r.adapter.streamGeneration(
          target,
          {
            modelId: r.plan.modelId,
            prompt: "Draft my weekly home-lab maintenance plan and read notes/todo.md.",
            maxTokens: 400,
            toolPlan: [{ afterToken: 4, callId: "drill-tool-1", toolName: "mcp:fs.read_file", args: { path: "notes/todo.md" } }],
          },
          {
            signal: cb.signal,
            onToolCall: (c) => cb.onToolCall(c),
            onTelemetry: (t) => cb.onTelemetry(t),
            onToken: (text) => {
              cb.onToken(text);
              streamed += 1;
              if (streamed === 16) setImmediate(() => (node.handle as PrimaRingNodeServerHandle).dropActiveConnections("reset"));
            },
          },
        ),
      localGenerate: deps.localGenerate ?? defaultLocalGenerate,
      // Drill host gate: read-only `mcp:fs.read_file` carries a policy verdict + explicit approval.
      toolGate: (c) => ({ approved: c.toolName === "mcp:fs.read_file", policyContextPresent: true }),
      executeTool: (c) => ({ drillReceipt: true, toolName: c.toolName }),
      classifyError: (err) =>
        err instanceof HomeClusterFabricError || (err && typeof err === "object" && "code" in err)
          ? String((err as { code: unknown }).code)
          : "PEER_SOCKET_DROPPED",
    });
    if (res.failoverTriggered && res.failureCode) r.fabric.markPeerFailure(target, "PEER_SOCKET_DROPPED", res.failureCode);
    lastFailover = {
      turnId: res.turnId,
      nodeId: target,
      executedOn: res.executedOn,
      failureCode: res.failureCode,
      failoverMs: res.failoverMs,
      withinTarget: res.withinTarget,
      recoveredTokens: res.recoveredTokens,
      recoveredToolCalls: res.recoveredToolCalls,
      corruptedToolCalls: res.corruptedToolCalls,
      mcp10Violations: res.mcp10Violations,
      interruptedToolCallsRequiringReapproval: res.interruptedToolCallsRequiringReapproval,
      circuitState: res.circuit.state,
    };
    const msg = res.routedLocalReason
      ? `Routing to ${target} refused (quarantined_circuit_open); turn ran locally.`
      : `Mid-generation drop on ${target} (${res.failureCode ?? "none"}): recovered ${res.recoveredTokens} tokens + ${res.recoveredToolCalls} tool call(s) from cluster-failover.enc and completed on local 27B in ${res.failoverMs ?? 0} ms (${res.corruptedToolCalls} corrupted, ${res.mcp10Violations} MCP10 violations; circuit ${res.circuit.state}).`;
    return result(res.withinTarget, res.routedLocalReason ?? (res.failoverTriggered ? "FAILOVER_OK" : "CLUSTER_COMPLETED"), msg);
  };

  const recordThermalEvent = async (nodeId: string): Promise<HomeClusterActionResult> => {
    const refused = await guard("recording a thermal throttle event");
    if (refused) return refused;
    const id = String(nodeId ?? "").slice(0, 64);
    const node = ring?.nodes.get(id);
    if (!node && !byo.has(id)) return result(false, "UNKNOWN_NODE", `Unknown cluster node "${id}".`);
    if (node) {
      node.throttling = true;
      node.gpuTempC = Math.max(node.gpuTempC, 91);
    }
    const health = await getFailoverController().recordNodeEvent(id, "thermal_throttle", "THERMAL_THROTTLE");
    return result(true, health.state === "quarantined_circuit_open" ? "CIRCUIT_OPENED" : "THERMAL_EVENT_RECORDED",
      `Thermal throttle recorded on ${id}: ${health.eventsLastHour} event(s) in the last hour; circuit ${health.state}.`);
  };

  const resetCircuit = async (nodeId: string): Promise<HomeClusterActionResult> => {
    const refused = await guard("resetting a node circuit breaker");
    if (refused) return refused;
    const id = String(nodeId ?? "").slice(0, 64);
    try {
      const health = await getFailoverController().resetNodeCircuit(id, { userConfirmed: true });
      const node = ring?.nodes.get(id);
      if (node) {
        node.throttling = false;
        node.gpuTempC = Math.min(node.gpuTempC, 62);
        ring?.fabric.markPeerHealthy(id);
      }
      return result(true, "CIRCUIT_RESET", `Circuit for ${id} reset by explicit user action (state ${health.state}).`);
    } catch (err) {
      const code = err instanceof ClusterFailoverError ? err.code : "CIRCUIT_RESET_FAILED";
      return result(false, code, err instanceof Error ? err.message : String(err));
    }
  };

  const registerByoEndpoint = async (request: HomeClusterByoEndpointRequest): Promise<HomeClusterActionResult> => {
    const refused = await guard("registering an external BYO cluster endpoint");
    if (refused) return refused;
    const check = validateClusterBackendConfig(request);
    if (!check.ok) return result(false, check.code, check.reason);
    if (!check.backend.external) {
      return result(false, "INVALID_BACKEND", "Only external mlx.distributed / exo endpoints register here.");
    }
    const adapter = ring?.adapter ?? new PrimaPrpClusterAdapter({ fabric: new HomeClusterFabricManager() });
    const probe = await adapter.probeByoEndpoint(check.backend, 1_500);
    byo.set(check.backend.id, { backend: check.backend, probe: probe.reason });
    return result(true, "BYO_ENDPOINT_REGISTERED", `${check.reason} Probe: ${probe.ok ? probe.statusLine : probe.reason}`);
  };

  const runSelfTest = async (): Promise<HomeClusterActionResult> => {
    const refused = await guard("running the home-cluster security self-test");
    if (refused) return refused;
    const checks: string[] = [];
    let passed = true;
    const legit = makeCert("selftest-legit");
    const rogue = makeCert("selftest-rogue");
    const client = makeCert("selftest-client");
    let rogueBytes = 0;
    const rogueServer: TlsServer = createTlsServer(
      { cert: rogue.certPem, key: rogue.keyPem, requestCert: true, rejectUnauthorized: false, ...buildPqcTlsServerOptions() },
      (s) => {
        s.on("data", (c: Buffer) => {
          rogueBytes += c.length;
        });
        s.on("error", () => undefined);
      },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        rogueServer.once("error", reject);
        rogueServer.listen(0, "127.0.0.1", () => resolve());
      });
      const port = (rogueServer.address() as { port: number }).port;
      const mitm = await connectPinnedPqcMtlsSocket({
        host: "127.0.0.1",
        port,
        profile: "prima_cpp_lan",
        expectedServerCertSha256: legit.sha256,
        credentials: { clientCertPem: client.certPem, clientKeyPem: client.keyPem },
        timeoutMs: 2_000,
      }).then(
        (h) => {
          h.socket.destroy();
          return "connected";
        },
        (e: unknown) => (e instanceof HomeClusterFabricError ? e.code : "error"),
      );
      await new Promise((r) => setTimeout(r, 50));
      const mitmOk = mitm === "MITM_CERT_PIN_MISMATCH" && rogueBytes === 0;
      checks.push(`MITM pin mismatch -> ${mitm}, rogue received ${rogueBytes} B`);
      passed &&= mitmOk;
    } finally {
      await new Promise<void>((resolve) => rogueServer.close(() => resolve()));
    }
    const fabric = new HomeClusterFabricManager({
      credentials: { clientCertPem: client.certPem, clientKeyPem: client.keyPem },
    });
    const mdnsPeer = fabric.ingestMdnsDiscoveryPacket(
      encodePairMdnsAnnouncement({
        instanceName: "Selftest mDNS Box",
        hostName: "selftest.local",
        port: 54_443,
        addresses: ["192.168.50.77"],
        models: ["selftest"],
        vramFreeMb: 8_000,
        fingerprintTail: legit.sha256,
      }),
    );
    let mdnsCode = "accepted";
    try {
      if (mdnsPeer) fabric.resolvePinnedPeerForDispatch(mdnsPeer.id);
    } catch (e) {
      mdnsCode = e instanceof HomeClusterFabricError ? e.code : "error";
    }
    checks.push(`mDNS fp= hint -> ${mdnsCode}`);
    passed &&= mdnsCode === "UNPINNED_MDNS_PEER";
    const ssrf = ["127.0.0.1.evil.com", "169.254.169.254", "8.8.8.8"].map((host) =>
      validateClusterBackendConfig({ kind: "exo_byo", id: "ssrf", endpoint: `https://${host}:8443`, expectedServerCertSha256: legit.sha256 }),
    );
    checks.push(`SSRF endpoints refused ${ssrf.filter((s) => !s.ok).length}/3`);
    passed &&= ssrf.every((s) => !s.ok);
    const exo = validateClusterBackendConfig({ kind: "exo_byo", id: "exo", bundled: true, command: "python3 -m exo", expectedServerCertSha256: legit.sha256 });
    checks.push(`exo bundle/spawn -> ${exo.ok ? "accepted" : exo.code}`);
    passed &&= !exo.ok && exo.code === "EXO_BUNDLE_REFUSED";
    const plan = planHaldaLayerAssignment(
      PRIMA_NODES.map((n) => ({ id: n.id, vramFreeMb: n.vramFreeMb, computeTflops: n.computeTflops })),
      DEMO_MODEL,
    );
    checks.push(`Halda plan ${plan.ok ? "valid" : "invalid"} (${plan.windows.map((w) => w.layerCount).join("/")})`);
    passed &&= plan.ok && validateHaldaLayerPlan(plan).ok;
    return result(passed, passed ? "SELF_TEST_PASSED" : "SELF_TEST_FAILED", `${passed ? "PASS" : "FAIL"}: ${checks.join("; ")}`);
  };

  const teardownRing = async (): Promise<HomeClusterActionResult> => {
    if (ring) {
      await closeRing(ring);
      ring = null;
    }
    return result(true, "RING_TORN_DOWN", "Loopback ring closed: all pinned sockets, tunnels, and listeners destroyed.");
  };

  const releaseLockedCaches = (): void => {
    if (ring) {
      const r = ring;
      ring = null;
      void closeRing(r);
    }
    byo.clear();
    lastRing = null;
    lastFailover = null;
    failover?.releaseLockedCaches();
  };

  const dispose = async (): Promise<void> => {
    if (ring) {
      await closeRing(ring);
      ring = null;
    }
    failover?.releaseLockedCaches();
  };

  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "homeCluster.snapshot": async () => getSnapshot(),
    "homeCluster.startLoopbackRing": async () => startLoopbackRing(),
    "homeCluster.runRingInference": async (p) => runRingInference(str(p["prompt"]) || undefined),
    "homeCluster.simulateDropFailover": async (p) => simulateDropFailover(str(p["nodeId"]) || undefined),
    "homeCluster.recordThermalEvent": async (p) => recordThermalEvent(str(p["nodeId"])),
    "homeCluster.resetCircuit": async (p) => resetCircuit(str(p["nodeId"])),
    "homeCluster.registerByoEndpoint": async (p) => registerByoEndpoint(p as HomeClusterByoEndpointRequest),
    "homeCluster.runSelfTest": async () => runSelfTest(),
    "homeCluster.teardownRing": async () => teardownRing(),
  });

  return {
    getFailoverController,
    getSnapshot,
    startLoopbackRing,
    runRingInference,
    simulateDropFailover,
    recordThermalEvent,
    resetCircuit,
    registerByoEndpoint,
    runSelfTest,
    teardownRing,
    releaseLockedCaches,
    dispose,
    buildRpcHandlers,
  };
}
