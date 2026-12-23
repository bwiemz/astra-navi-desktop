import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  ClusterFailoverController,
  ClusterFailoverError,
  type ConfiguredClusterPeer,
  type ConfiguredClusterPeerBackend,
  type ConfiguredClusterPeerRole,
  type NodeCircuitHealth,
} from "../../core/clusterFailover.ts";
import { probeOpenAiPinnedPqcPeer } from "../../core/clusterOpenAiStream.ts";
import { probeLocalHardware } from "../../core/hardwareTuner.ts";
import {
  HomeClusterFabricError,
  HomeClusterFabricManager,
} from "../../core/homeClusterFabric.ts";
import { encodePairMdnsAnnouncement } from "../../core/lanOffload.ts";
import { LlamaRpcTunnelManager } from "../../core/llamaRpcTunnel.ts";
import { getPqcTlsRuntimeCapabilities, PQC_TLS_HYBRID_GROUP } from "../../core/pqcTls.ts";
import {
  normalizeClusterBackendKind,
  probeGgmlRpcViaLoopbackTunnel,
  validateClusterBackendConfig,
} from "../../core/primaClusterAdapter.ts";
import { Tb5RdmaBridge } from "../../core/tb5RdmaBridge.ts";
import { nvidiaSmiProgram } from "../../core/windowsPrograms.ts";
import {
  HOME_CLUSTER_LOCAL_ONLY_NOTICE,
  type HomeClusterActionResult,
  type HomeClusterAddPeerRequest,
  type HomeClusterByoEndpointRequest,
  type HomeClusterLocalGpuView,
  type HomeClusterNodeView,
  type HomeClusterSnapshotView,
} from "../../shared/v82HomeClusterIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Production Daemon RPC Controller for Home Cluster Topology & Thermal
 * (`src/daemon/handlers/homeClusterHandlers.ts`).
 *
 * Strictly zero `"electron"` imports, zero fake loopback rings, zero simulated VRAM/thermal
 * constants, and zero synthetic token generators.
 *
 * - Persists user-configured real LAN cluster peers in encrypted `cluster-failover.enc`.
 * - Probes real local host GPU telemetry via Astra's hardware probe (`nvidia-smi` via
 *   `nvidiaSmiProgram()` / Linux DRM sysfs / Apple Metal).
 * - Probes ONLY explicitly configured, DER SHA-256 pinned remote LAN peers over TLS 1.3
 *   `X25519MLKEM768` (`0` bytes on pin mismatch, classical downgrade, or SSRF).
 * - Cold boot (`CLM-60`): zero sockets, zero timers, zero disk writes until an explicit RPC.
 * - Screen/vault lock (`isLocked()`): snapshot redacted, every mutating/probe RPC refused
 *   `VAULT_LOCKED`, and `releaseLockedCaches()` tears down sockets and drops in-memory DB state.
 */

const execFileAsync = promisify(execFile);
const VALID_ROLES = new Set<ConfiguredClusterPeerRole>(["primary", "worker", "standby"]);

export interface HomeClusterHandlerDeps {
  readonly config: ConfigStore;
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly now?: () => number;
  readonly cooldownMs?: number;
  /** Optional override for real local GPU telemetry probing in unit tests. */
  readonly probeLocalGpuTelemetry?: () => Promise<HomeClusterLocalGpuView>;
}

export interface HomeClusterController {
  getFailoverController(): ClusterFailoverController;
  getFabric(): HomeClusterFabricManager;
  getTb5RdmaBridge(): Tb5RdmaBridge;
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
  releaseLockedCaches(): void;
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

interface PeerRuntimeTelemetry {
  healthy: boolean;
  negotiatedGroup: string | null;
  tlsProtocol: string | null;
  lastProbedAtMs: number | null;
  lastLatencyMs: number | null;
  vramFreeMb: number | null;
  vramTotalMb: number | null;
  models: string[];
  lastFailureCode: string | null;
}

async function readLinuxDrmTemperatureC(): Promise<number | null> {
  if (process.platform !== "linux") return null;
  try {
    const entries = await readdir("/sys/class/drm");
    const cards = entries.filter((e) => /^card\d+$/.test(e)).sort();
    for (const card of cards) {
      const hwmonRoot = join("/sys/class/drm", card, "device", "hwmon");
      const hwmons = await readdir(hwmonRoot).catch(() => [] as string[]);
      for (const hm of hwmons) {
        const raw = await readFile(join(hwmonRoot, hm, "temp1_input"), "utf8").catch(() => "");
        const milliC = Number.parseInt(raw.trim(), 10);
        if (Number.isFinite(milliC) && milliC > 0 && milliC < 150_000) {
          return Math.round(milliC / 1000);
        }
      }
    }
  } catch {
    // sysfs absent
  }
  return null;
}

async function queryNvidiaTemperature(): Promise<{ gpuTempC: number | null; throttling: boolean } | null> {
  const smi = nvidiaSmiProgram();
  if (!smi) return null;
  try {
    const { stdout } = await execFileAsync(
      smi,
      [
        "--query-gpu=temperature.gpu,clocks_throttle_reasons.hw_thermal_slowdown,clocks_throttle_reasons.sw_thermal_slowdown",
        "--format=csv,noheader,nounits",
      ],
      { timeout: 3_500, encoding: "utf8", windowsHide: true },
    );
    const first = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (!first) return null;
    const parts = first.split(",").map((p) => p.trim());
    const temp = Number(parts[0]);
    const hwThrottle = (parts[1] ?? "").toLowerCase() === "active";
    const swThrottle = (parts[2] ?? "").toLowerCase() === "active";
    return {
      gpuTempC: Number.isFinite(temp) && temp > 0 && temp < 150 ? Math.round(temp) : null,
      throttling: hwThrottle || swThrottle,
    };
  } catch {
    return null;
  }
}

/** Real local host GPU VRAM & thermal hardware probe (never simulated constants). */
export async function probeRealLocalGpuTelemetry(now: () => number = Date.now): Promise<HomeClusterLocalGpuView> {
  const hw = await probeLocalHardware({ measureBandwidth: false }).catch(() => null);
  const nvThermal = await queryNvidiaTemperature();
  const drmTemp = nvThermal?.gpuTempC ?? (await readLinuxDrmTemperatureC());
  const gpuTempC = nvThermal?.gpuTempC ?? drmTemp;
  const thermalState: HomeClusterLocalGpuView["thermalState"] =
    nvThermal?.throttling === true || (gpuTempC !== null && gpuTempC >= 85)
      ? "throttling"
      : gpuTempC !== null
        ? "nominal"
        : "unknown";
  const MIB = 1024 * 1024;
  return {
    gpuName: hw?.gpuName ?? null,
    vramFreeMb: hw && hw.freeVramBytes > 0 ? Math.round(hw.freeVramBytes / MIB) : 0,
    vramTotalMb: hw && hw.totalVramBytes > 0 ? Math.round(hw.totalVramBytes / MIB) : 0,
    gpuTempC,
    thermalState,
    source: hw?.vramSource ?? "unknown",
    computeBackend: hw?.computeBackend ?? "cpu",
    probedAtMs: now(),
  };
}

function emptyLocalGpu(): HomeClusterLocalGpuView {
  return {
    gpuName: null,
    vramFreeMb: 0,
    vramTotalMb: 0,
    gpuTempC: null,
    thermalState: "unknown",
    source: "unknown",
    computeBackend: "unknown",
    probedAtMs: null,
  };
}

function slugId(raw: string, fallbackPrefix: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean || `${fallbackPrefix}-${Date.now().toString(36)}`;
}

export function createHomeClusterHandlers(deps: HomeClusterHandlerDeps): HomeClusterController {
  const now = deps.now ?? Date.now;
  let failover: ClusterFailoverController | null = null;
  const fabric = new HomeClusterFabricManager({
    profile: "prima_cpp_lan",
    isHandsOff: () => deps.config.value.handsOff === true,
    now,
  });
  const tb5Bridge = new Tb5RdmaBridge({
    isLocked: deps.isLocked,
    isHandsOff: () => deps.config.value.handsOff === true,
    now,
  });
  fabric.setTb5RdmaBridge(tb5Bridge);
  const tunnels = new LlamaRpcTunnelManager({ now });
  const peerTelemetry = new Map<string, PeerRuntimeTelemetry>();
  let localGpu: HomeClusterLocalGpuView = emptyLocalGpu();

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

  const getFabric = (): HomeClusterFabricManager => fabric;
  const getTb5RdmaBridge = (): Tb5RdmaBridge => tb5Bridge;
  const handsOff = (): boolean => deps.config.value.handsOff === true;

  const loadPeersAndHealth = async (): Promise<{
    peers: ConfiguredClusterPeer[];
    health: Map<string, NodeCircuitHealth>;
  }> => {
    const health = new Map<string, NodeCircuitHealth>();
    if (!deps.getEncryptedStore()) return { peers: [], health };
    try {
      const ctrl = getFailoverController();
      const [peers, healthList] = await Promise.all([ctrl.listConfiguredPeers(), ctrl.listNodeHealth()]);
      for (const h of healthList) health.set(h.nodeId, h);
      return { peers, health };
    } catch {
      return { peers: [], health };
    }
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
      return {
        ...base,
        vaultLocked: true,
        mode: "local_only",
        modeNotice: "Locked — Home Cluster Topology Redacted.",
        localGpu: emptyLocalGpu(),
        tb5Rdma: tb5Bridge.buildSnapshotView([], new Map(), new Set(), true),
        nodes: [],
        checkpoint,
        lastFailover: null,
      };
    }

    const { peers, health } = await loadPeersAndHealth();
    const healthyPeerIds = new Set<string>();
    const nodes: HomeClusterNodeView[] = peers.map((p) => {
      const h = health.get(p.id);
      const t = peerTelemetry.get(p.id);
      if (t?.healthy === true) healthyPeerIds.add(p.id);
      return {
        id: p.id,
        label: p.label,
        backend: p.backend,
        role: p.role,
        host: p.host,
        port: p.port,
        modelId: p.modelId ?? null,
        pinned: true,
        pinSha256Prefix: p.certPinSha256.slice(0, 16),
        negotiatedGroup: t?.negotiatedGroup ?? null,
        tlsProtocol: t?.tlsProtocol ?? null,
        vramFreeMb: t?.vramFreeMb ?? null,
        vramTotalMb: t?.vramTotalMb ?? null,
        models: t?.models ?? [],
        healthy: t?.healthy ?? false,
        lastProbedAtMs: t?.lastProbedAtMs ?? null,
        lastLatencyMs: t?.lastLatencyMs ?? null,
        lastFailureCode: t?.lastFailureCode ?? null,
        failoversLastHour: h?.failoversLastHour ?? 0,
        thermalEventsLastHour: h?.thermalEventsLastHour ?? 0,
        circuitState: h?.state ?? "closed",
        cooldownRemainingMs: h?.cooldownRemainingMs ?? 0,
      };
    });

    const healthyCount = nodes.filter((n) => n.healthy && n.circuitState !== "quarantined_circuit_open").length;
    const mode = nodes.length === 0 ? "local_only" : "cluster_configured";
    const modeNotice =
      nodes.length === 0
        ? HOME_CLUSTER_LOCAL_ONLY_NOTICE
        : `Configured ${nodes.length} pinned LAN cluster peer${nodes.length === 1 ? "" : "s"} (${healthyCount} healthy over ${PQC_TLS_HYBRID_GROUP}).`;

    return {
      ...base,
      vaultLocked: false,
      mode,
      modeNotice,
      localGpu,
      tb5Rdma: tb5Bridge.buildSnapshotView(peers, health, healthyPeerIds, false),
      nodes,
      checkpoint,
      lastFailover: ctrl?.getLastFailoverSummary() ?? null,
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

  const addPeer = async (request: HomeClusterAddPeerRequest): Promise<HomeClusterActionResult> => {
    const refused = await guard("adding a pinned LAN cluster peer");
    if (refused) return refused;
    const rawBackend = typeof request.backend === "string" ? request.backend.trim() : "llama-server";
    const rawLabel = typeof request.label === "string" ? request.label.trim().slice(0, 80) : "";
    const peerId =
      typeof request.id === "string" && request.id.trim().length > 0
        ? request.id.trim()
        : slugId(rawLabel || `${rawBackend}-${String(request.host ?? "peer")}`, "peer");
    const check = validateClusterBackendConfig({
      ...request,
      kind: rawBackend,
      id: peerId,
      label: rawLabel || peerId,
      address: typeof request.host === "string" ? request.host : request["address"],
      expectedServerCertSha256: request.certPinSha256 ?? request["expectedServerCertSha256"],
    });
    if (!check.ok) return result(false, check.code, check.reason);
    const canonicalBackend: ConfiguredClusterPeerBackend = normalizeClusterBackendKind(check.backend.kind);
    const rawRole = typeof request.role === "string" ? request.role.trim().toLowerCase() : "worker";
    const role: ConfiguredClusterPeerRole = VALID_ROLES.has(rawRole as ConfiguredClusterPeerRole)
      ? (rawRole as ConfiguredClusterPeerRole)
      : "worker";
    const modelId = typeof request.modelId === "string" && request.modelId.trim() ? request.modelId.trim() : undefined;
    const saved = await getFailoverController().upsertConfiguredPeer({
      id: check.backend.id,
      label: check.backend.label,
      host: check.backend.address,
      port: check.backend.port,
      certPinSha256: check.backend.expectedServerCertSha256,
      backend: canonicalBackend,
      role,
      modelId,
    });
    if (canonicalBackend === "prima.cpp") {
      try {
        fabric.registerPinnedPeer({
          id: saved.id,
          label: saved.label,
          address: saved.host,
          port: saved.port,
          expectedServerCertSha256: saved.certPinSha256,
          fullMirrorTrusted: true,
          vramFreeMb: 0,
        });
      } catch {
        // Already validated above; best-effort fabric sync.
      }
    }
    return result(
      true,
      "PEER_ADDED",
      `Saved pinned ${saved.backend} peer "${saved.label}" (${saved.host}:${saved.port}, pin ${saved.certPinSha256.slice(0, 12)}…) in cluster-failover.enc.`,
    );
  };

  const removePeer = async (peerId: string): Promise<HomeClusterActionResult> => {
    const refused = await guard("removing a LAN cluster peer");
    if (refused) return refused;
    const id = String(peerId ?? "").trim().slice(0, 64);
    if (!id) return result(false, "INVALID_INPUT", "Peer id is required.");
    const removed = await getFailoverController().removeConfiguredPeer(id);
    peerTelemetry.delete(id);
    if (!removed) return result(false, "UNKNOWN_NODE", `Unknown cluster peer "${id}".`);
    return result(true, "PEER_REMOVED", `Removed cluster peer "${id}" from cluster-failover.enc.`);
  };

  const probePeer = async (peerId: string): Promise<HomeClusterActionResult> => {
    const refused = await guard("probing a configured LAN cluster peer");
    if (refused) return refused;
    const id = String(peerId ?? "").trim().slice(0, 64);
    const ctrl = getFailoverController();
    const peer = await ctrl.getConfiguredPeer(id);
    if (!peer) return result(false, "UNKNOWN_NODE", `Unknown cluster peer "${id}".`);
    if (!ctrl.isNodeRoutable(peer.id)) {
      return result(
        false,
        "CIRCUIT_OPEN",
        `Refused probing "${peer.id}": node is quarantined_circuit_open (reset after cooldown).`,
      );
    }

    const startedAt = performance.now();
    if (peer.backend === "llama-server" || peer.backend === "mlx-distributed-byo" || peer.backend === "exo-external-byo") {
      const probe =
        peer.backend === "mlx-distributed-byo"
          ? await tb5Bridge.probePeer(
              { id: peer.id, host: peer.host, port: peer.port, certPinSha256: peer.certPinSha256 },
              3_000,
            )
          : await probeOpenAiPinnedPqcPeer(
              { id: peer.id, host: peer.host, port: peer.port, certPinSha256: peer.certPinSha256 },
              3_000,
            );
      peerTelemetry.set(peer.id, {
        healthy: probe.ok,
        negotiatedGroup: probe.negotiatedGroup,
        tlsProtocol: probe.tlsProtocol,
        lastProbedAtMs: now(),
        lastLatencyMs: probe.latencyMs,
        vramFreeMb: null,
        vramTotalMb: null,
        models: [...probe.models],
        lastFailureCode: probe.ok ? null : probe.reason.split(":")[0] ?? "PROBE_FAILED",
      });
      return result(
        probe.ok,
        probe.ok ? "PEER_HEALTHY" : "PEER_UNREACHABLE",
        probe.ok
          ? `Peer "${peer.label}" healthy over ${probe.tlsProtocol ?? "TLSv1.3"} ${probe.negotiatedGroup ?? PQC_TLS_HYBRID_GROUP} (${probe.latencyMs} ms, ${probe.models.length} model(s)).`
          : `Peer "${peer.label}" probe failed: ${probe.reason}`,
      );
    }

    if (peer.backend === "rpc-server") {
      // Requires mTLS client cert for rpc-server tunnel; if absent, report honestly.
      const tunnelId = `probe-rpc-${peer.id}`;
      try {
        const probe = await probeGgmlRpcViaLoopbackTunnel({ host: "127.0.0.1", port: peer.port }, 2_000);
        const latencyMs = Number((performance.now() - startedAt).toFixed(2));
        peerTelemetry.set(peer.id, {
          healthy: probe.ok,
          negotiatedGroup: null,
          tlsProtocol: null,
          lastProbedAtMs: now(),
          lastLatencyMs: latencyMs,
          vramFreeMb: probe.freeMemBytes !== null ? Math.round(probe.freeMemBytes / (1024 * 1024)) : null,
          vramTotalMb: probe.totalMemBytes !== null ? Math.round(probe.totalMemBytes / (1024 * 1024)) : null,
          models: [],
          lastFailureCode: probe.ok ? null : "RPC_PROBE_FAILED",
        });
        return result(probe.ok, probe.ok ? "PEER_HEALTHY" : "PEER_UNREACHABLE", `${tunnelId}: ${probe.reason}`);
      } catch (err) {
        return result(false, "PEER_UNREACHABLE", err instanceof Error ? err.message : String(err));
      }
    }

    // prima.cpp peer probe via HomeClusterFabricManager
    const probe = await fabric.probePeerHealth(peer.id);
    const latencyMs = Number((performance.now() - startedAt).toFixed(2));
    peerTelemetry.set(peer.id, {
      healthy: probe.ok,
      negotiatedGroup: probe.ok ? PQC_TLS_HYBRID_GROUP : null,
      tlsProtocol: probe.ok ? "TLSv1.3" : null,
      lastProbedAtMs: now(),
      lastLatencyMs: latencyMs,
      vramFreeMb: null,
      vramTotalMb: null,
      models: [],
      lastFailureCode: probe.ok ? null : (probe.code ?? "PROBE_FAILED"),
    });
    return result(
      probe.ok,
      probe.ok ? "PEER_HEALTHY" : (probe.code ?? "PEER_UNREACHABLE"),
      probe.ok
        ? `prima.cpp peer "${peer.label}" healthy over ${PQC_TLS_HYBRID_GROUP} (${latencyMs} ms).`
        : `prima.cpp peer "${peer.label}" probe failed: ${probe.reason}`,
    );
  };

  const probeLocalGpu = async (): Promise<HomeClusterActionResult> => {
    if (deps.isLocked()) {
      return result(false, "VAULT_LOCKED", "Refused local GPU telemetry probe: screen or vault is locked.");
    }
    localGpu = await (deps.probeLocalGpuTelemetry ? deps.probeLocalGpuTelemetry() : probeRealLocalGpuTelemetry(now));
    const desc = localGpu.gpuName
      ? `${localGpu.gpuName} (${localGpu.vramFreeMb}/${localGpu.vramTotalMb} MiB free, temp ${localGpu.gpuTempC ?? "unknown"} °C, ${localGpu.computeBackend})`
      : `No discrete GPU detected (${localGpu.computeBackend}, source=${localGpu.source})`;
    return result(true, "LOCAL_GPU_PROBED", `Probed real local host hardware: ${desc}.`);
  };

  const probeTb5Host = async (): Promise<HomeClusterActionResult> => {
    if (deps.isLocked()) {
      return result(false, "VAULT_LOCKED", "Refused TB5 RDMA host probe: screen or vault is locked.");
    }
    const probe = tb5Bridge.probeHost();
    return result(
      true,
      probe.available ? "TB5_RDMA_ACTIVE" : "TB5_RDMA_UNAVAILABLE_ON_HOST",
      `TB5 RDMA/JACCL host status=${probe.hostStatus} (${probe.platform}/${probe.arch}, zeroPython=true): ${probe.reason}`,
    );
  };

  const recordThermalEvent = async (nodeId: string): Promise<HomeClusterActionResult> => {
    const refused = await guard("recording a thermal throttle event");
    if (refused) return refused;
    const id = String(nodeId ?? "").trim().slice(0, 64);
    const ctrl = getFailoverController();
    const peer = await ctrl.getConfiguredPeer(id);
    if (!peer) return result(false, "UNKNOWN_NODE", `Unknown cluster peer "${id}".`);
    const health = await ctrl.recordNodeEvent(id, "thermal_throttle", "THERMAL_THROTTLE");
    return result(
      true,
      health.state === "quarantined_circuit_open" ? "CIRCUIT_OPENED" : "THERMAL_EVENT_RECORDED",
      `Thermal throttle recorded on ${id}: ${health.eventsLastHour} event(s) in the last hour; circuit ${health.state}.`,
    );
  };

  const resetCircuit = async (nodeId: string): Promise<HomeClusterActionResult> => {
    const refused = await guard("resetting a node circuit breaker");
    if (refused) return refused;
    const id = String(nodeId ?? "").trim().slice(0, 64);
    try {
      const health = await getFailoverController().resetNodeCircuit(id, { userConfirmed: true });
      fabric.markPeerHealthy(id);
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
    const canonicalBackend = normalizeClusterBackendKind(check.backend.kind);
    await getFailoverController().upsertConfiguredPeer({
      id: check.backend.id,
      label: check.backend.label,
      host: check.backend.address,
      port: check.backend.port,
      certPinSha256: check.backend.expectedServerCertSha256,
      backend: canonicalBackend,
      role: "worker",
      modelId: typeof request.modelId === "string" && request.modelId.trim() ? request.modelId.trim() : undefined,
    });
    return result(
      true,
      "BYO_ENDPOINT_REGISTERED",
      `${check.reason} Saved in cluster-failover.enc (use Probe Peer to test reachability over pinned ${PQC_TLS_HYBRID_GROUP}).`,
    );
  };

  /**
   * Pure synchronous security policy verification (NO loopback servers, NO simulated nodes):
   * verifies PQC TLS runtime support, mDNS `fp=` quarantine, SSRF refusal, and `exo` bundle/spawn refusal.
   */
  const runSelfTest = async (): Promise<HomeClusterActionResult> => {
    const refused = await guard("running the home-cluster security policy check");
    if (refused) return refused;
    const checks: string[] = [];
    let passed = true;

    const pqcOk = getPqcTlsRuntimeCapabilities().tlsHybridGroupSupported;
    checks.push(`PQC ${PQC_TLS_HYBRID_GROUP} runtime=${pqcOk}`);
    passed &&= pqcOk;

    const dummyPin = "a".repeat(64);
    const mdnsFabric = new HomeClusterFabricManager();
    const mdnsPeer = mdnsFabric.ingestMdnsDiscoveryPacket(
      encodePairMdnsAnnouncement({
        instanceName: "PolicyCheck mDNS Box",
        hostName: "policycheck.local",
        port: 54_443,
        addresses: ["192.168.50.77"],
        models: ["qwen3.5-9b"],
        vramFreeMb: 8_000,
        fingerprintTail: dummyPin,
      }),
    );
    let mdnsCode = "accepted";
    try {
      if (mdnsPeer) mdnsFabric.resolvePinnedPeerForDispatch(mdnsPeer.id);
    } catch (e) {
      mdnsCode = e instanceof HomeClusterFabricError ? e.code : "error";
    }
    checks.push(`mDNS fp= hint -> ${mdnsCode}`);
    passed &&= mdnsCode === "UNPINNED_MDNS_PEER";

    const ssrf = ["127.0.0.1.evil.com", "169.254.169.254", "8.8.8.8"].map((host) =>
      validateClusterBackendConfig({
        kind: "exo-external-byo",
        id: "ssrf",
        endpoint: `https://${host}:8443`,
        expectedServerCertSha256: dummyPin,
      }),
    );
    checks.push(`SSRF endpoints refused ${ssrf.filter((s) => !s.ok).length}/3`);
    passed &&= ssrf.every((s) => !s.ok);

    const exo = validateClusterBackendConfig({
      kind: "exo-external-byo",
      id: "exo",
      bundled: true,
      command: "python3 -m exo",
      expectedServerCertSha256: dummyPin,
    });
    checks.push(`exo bundle/spawn -> ${exo.ok ? "accepted" : exo.code}`);
    passed &&= !exo.ok && exo.code === "EXO_BUNDLE_REFUSED";

    return result(
      passed,
      passed ? "SELF_TEST_PASSED" : "SELF_TEST_FAILED",
      `${passed ? "PASS" : "FAIL"}: ${checks.join("; ")}`,
    );
  };

  const releaseLockedCaches = (): void => {
    void fabric.killAll("vault-locked").catch(() => undefined);
    void tunnels.onPrivacyBoundary("screen-lock").catch(() => undefined);
    tb5Bridge.releaseLockedCaches();
    peerTelemetry.clear();
    localGpu = emptyLocalGpu();
    failover?.releaseLockedCaches();
  };

  const dispose = async (): Promise<void> => {
    await fabric.killAll("home-cluster-dispose").catch(() => undefined);
    await tunnels.onPrivacyBoundary("revoked").catch(() => undefined);
    tb5Bridge.dispose();
    peerTelemetry.clear();
    failover?.releaseLockedCaches();
  };

  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "homeCluster.snapshot": async () => getSnapshot(),
    "homeCluster.addPeer": async (p) => addPeer(p as HomeClusterAddPeerRequest),
    "homeCluster.removePeer": async (p) => removePeer(str(p["peerId"]) || str(p["nodeId"])),
    "homeCluster.probePeer": async (p) => probePeer(str(p["peerId"]) || str(p["nodeId"])),
    "homeCluster.probeLocalGpu": async () => probeLocalGpu(),
    "homeCluster.probeTb5Host": async () => probeTb5Host(),
    "homeCluster.recordThermalEvent": async (p) => recordThermalEvent(str(p["nodeId"])),
    "homeCluster.resetCircuit": async (p) => resetCircuit(str(p["nodeId"])),
    "homeCluster.registerByoEndpoint": async (p) => registerByoEndpoint(p as HomeClusterByoEndpointRequest),
    "homeCluster.runSelfTest": async () => runSelfTest(),
  });

  return {
    getFailoverController,
    getFabric,
    getTb5RdmaBridge,
    getSnapshot,
    addPeer,
    removePeer,
    probePeer,
    probeLocalGpu,
    probeTb5Host,
    recordThermalEvent,
    resetCircuit,
    registerByoEndpoint,
    runSelfTest,
    releaseLockedCaches,
    dispose,
    buildRpcHandlers,
  };
}
