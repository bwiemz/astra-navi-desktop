import { X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CIRCUIT_MAX_EVENTS_PER_WINDOW,
  CLUSTER_FAILOVER_SEALED_FILE,
  ClusterFailoverController,
  type ClusterToolCallRequest,
} from "../src/core/clusterFailover.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  connectPinnedPqcMtlsSocket,
  HomeClusterFabricError,
  HomeClusterFabricManager,
} from "../src/core/homeClusterFabric.ts";
import { certDerSha256, encodePairMdnsAnnouncement } from "../src/core/lanOffload.ts";
import { LlamaRpcTunnelManager } from "../src/core/llamaRpcTunnel.ts";
import { buildPqcTlsServerOptions, PQC_TLS_HYBRID_GROUP } from "../src/core/pqcTls.ts";
import {
  ClusterAdapterError,
  planHaldaLayerAssignment,
  PrimaPrpClusterAdapter,
  probeGgmlRpcViaLoopbackTunnel,
  validateClusterBackendConfig,
  validateHaldaLayerPlan,
} from "../src/core/primaClusterAdapter.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import {
  HOME_CLUSTER_LOCAL_ONLY_NOTICE,
  type HomeClusterSnapshotView,
} from "../src/shared/v82HomeClusterIpc.ts";
import {
  startGgmlRpcPinnedNodeServer,
  startOpenAiPinnedPqcTestPeer,
  startPrimaCppRingNodeServer,
  type PrimaRingNodeServerHandle,
} from "./helpers/clusterTestPeers.ts";
import { findCanaries, listFiles, memoryKeyring, textNeedles } from "./helpers/zpDataDir.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * Roadmap v8 Phase `v8.2` Track 2 live proofs (`CLM-199`): real `127.0.0.1` TLS 1.3 `X25519MLKEM768`
 * DER-pinned mTLS sockets, real `node:sqlite`, real `EncryptedStore` — no mocked transports.
 * (Only `electron.ipcMain` is stubbed for the main-process IPC guard test, as Electron is absent.)
 */

const ipcHandlers = new Map<string, (event: { sender: unknown }, ...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: {
    handle: (ch: string, fn: (event: { sender: unknown }, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(ch, fn);
    },
    removeHandler: (ch: string) => {
      ipcHandlers.delete(ch);
    },
  },
}));

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await Promise.resolve(cleanups.pop()?.()).catch(() => undefined);
  ipcHandlers.clear();
});

interface Cert {
  certPem: string;
  keyPem: string;
  sha256: string;
}
function makeCert(cn: string): Cert {
  const { certPem, keyPem } = generateSelfSignedCertPem({ commonName: cn, ipAddresses: ["127.0.0.1"], days: 2 });
  return { certPem, keyPem, sha256: certDerSha256(new X509Certificate(certPem).raw) };
}

const MODEL = { modelId: "llama-3.3-70b-q4_k_m", totalLayers: 80, layerSizeMb: 240, kvPerLayerMb: 16 };
const NODE_SPECS = [
  { id: "prima-node-1", vramFreeMb: 22_000, computeTflops: 1.6 },
  { id: "prima-node-2", vramFreeMb: 14_500, computeTflops: 1.0 },
  { id: "prima-node-3", vramFreeMb: 10_800, computeTflops: 0.7 },
] as const;

interface Ring {
  client: Cert;
  fabric: HomeClusterFabricManager;
  nodes: Map<string, PrimaRingNodeServerHandle>;
  throttle: Map<string, boolean>;
}

async function startRing(opts: { tokenMs?: number } = {}): Promise<Ring> {
  const client = makeCert("astra-v82-client");
  const fabric = new HomeClusterFabricManager({
    profile: "prima_cpp_lan",
    credentials: { clientCertPem: client.certPem, clientKeyPem: client.keyPem },
  });
  const nodes = new Map<string, PrimaRingNodeServerHandle>();
  const throttle = new Map<string, boolean>();
  for (const spec of NODE_SPECS) {
    const cert = makeCert(spec.id);
    const handle = await startPrimaCppRingNodeServer({
      nodeId: spec.id,
      host: "127.0.0.1",
      layerRange: [0, 0],
      vramFreeMb: spec.vramFreeMb,
      serverCertPem: cert.certPem,
      serverKeyPem: cert.keyPem,
      allowedClientCertSha256: [client.sha256],
      streamTokenIntervalMs: opts.tokenMs ?? 8,
      thermalTelemetry: () => ({ gpuTempC: throttle.get(spec.id) ? 93 : 60, throttling: throttle.get(spec.id) === true }),
    });
    cleanups.push(() => handle.close());
    nodes.set(spec.id, handle);
    fabric.registerPinnedPeer({
      id: spec.id,
      address: "127.0.0.1",
      port: handle.port,
      expectedServerCertSha256: handle.serverCertSha256,
      fullMirrorTrusted: true,
      vramFreeMb: spec.vramFreeMb,
    });
  }
  cleanups.push(() => fabric.killAll("test-cleanup").then(() => undefined));
  return { client, fabric, nodes, throttle };
}

async function listenTls(server: TlsServer): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

function byteCountingServer(cert: Cert, extra: Record<string, unknown>): { server: TlsServer; bytes: () => number } {
  let received = 0;
  const server = createTlsServer(
    { cert: cert.certPem, key: cert.keyPem, requestCert: true, rejectUnauthorized: false, ...extra },
    (s) => {
      s.on("data", (c: Buffer) => {
        received += c.length;
      });
      s.on("error", () => undefined);
    },
  );
  server.on("tlsClientError", () => undefined);
  return { server, bytes: () => received };
}

async function makeEnc(): Promise<{ dataDir: string; enc: EncryptedStore; keyring: ReturnType<typeof memoryKeyring> }> {
  const dataDir = await mkdtemp(join(tmpdir(), "astra-v82-cluster-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const keyring = memoryKeyring();
  const enc = new EncryptedStore({
    dataDir,
    keyring,
    secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
  });
  return { dataDir, enc, keyring };
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("Roadmap v8.2 Track 2: zero-Python home-cluster pooling inside X25519MLKEM768 pinned mTLS + <2 s circuit-breaker failover (CLM-199)", () => {
  it(
    "1. 3-node loopback X25519MLKEM768 pinned-mTLS prima.cpp PRP ring + rpc-server framing tunnels with a valid Halda layer plan",
    async () => {
      const ring = await startRing();
      const plan = planHaldaLayerAssignment(NODE_SPECS, MODEL);
      expect(plan.ok).toBe(true);
      expect(validateHaldaLayerPlan(plan)).toEqual({ ok: true, reason: "Valid contiguous Halda layer plan." });
      expect(plan.windows.map((w) => w.nodeId)).toEqual(["prima-node-1", "prima-node-2", "prima-node-3"]);
      expect(plan.windows[0]?.layerStart).toBe(0);
      expect(plan.windows.at(-1)?.layerEnd).toBe(79);
      expect(plan.windows.reduce((s, w) => s + w.layerCount, 0)).toBe(80);
      // Faster node gets the largest window; every window fits its VRAM cap.
      expect(plan.windows[0]?.layerCount).toBeGreaterThan(plan.windows[2]?.layerCount ?? 99);
      for (const w of plan.windows) expect(w.layerCount).toBeLessThanOrEqual(w.capacityLayers);
      // Corrupt plans are refused.
      expect(validateHaldaLayerPlan({ ...plan, windows: plan.windows.slice(1) }).ok).toBe(false);
      expect(planHaldaLayerAssignment([{ id: "tiny", vramFreeMb: 1_000 }], MODEL).ok).toBe(false);

      const adapter = new PrimaPrpClusterAdapter({ fabric: ring.fabric });
      const res = await adapter.runPinnedRing({ modelId: MODEL.modelId, prompt: "pool my home lab VRAM" }, plan);
      expect(res.ok).toBe(true);
      expect(res.stages).toHaveLength(3);
      for (const s of res.stages) {
        expect(s.tlsProtocol).toBe("TLSv1.3");
        expect(s.negotiatedGroup).toBe(PQC_TLS_HYBRID_GROUP);
        expect(s.serverCertSha256).toBe(ring.nodes.get(s.peerId)?.serverCertSha256);
        expect(s.hiddenStateDigest).toMatch(/^[0-9a-f]{64}$/);
      }
      expect(res.stages.map((s) => s.layerRange)).toEqual(plan.windows.map((w) => [w.layerStart, w.layerEnd]));
      for (const n of ring.nodes.values()) expect(n.getCompletedStages()).toBe(1);

      // llama.cpp rpc-server framing: 3 rpc nodes, each reached ONLY through a PQC pinned-mTLS tunnel.
      const tunnels = new LlamaRpcTunnelManager();
      cleanups.push(() => tunnels.onPrivacyBoundary("revoked").then(() => undefined));
      for (let i = 1; i <= 3; i += 1) {
        const cert = makeCert(`rpc-node-${i}`);
        const rpc = await startGgmlRpcPinnedNodeServer({
          nodeId: `rpc-node-${i}`,
          serverCertPem: cert.certPem,
          serverKeyPem: cert.keyPem,
          allowedClientCertSha256: [ring.client.sha256],
          freeMemBytes: i * 4 * 1024 ** 3,
          totalMemBytes: 16 * 1024 ** 3,
        });
        cleanups.push(() => rpc.close());
        expect(rpc.serverCertSha256).toBe(cert.sha256);
        const tunnel = await tunnels.openMtlsTunnel({
          id: `t-${i}`,
          mode: "mtls",
          fullMirrorTrusted: true,
          remoteHost: "127.0.0.1",
          remotePort: rpc.port,
          expectedServerCertSha256: cert.sha256,
          clientCertPem: ring.client.certPem,
          clientKeyPem: ring.client.keyPem,
        });
        const probe = await probeGgmlRpcViaLoopbackTunnel({ host: tunnel.host, port: tunnel.port });
        expect(probe.ok, probe.reason).toBe(true);
        expect(probe.protoVersion).toBe("3.0.0");
        expect(probe.freeMemBytes).toBe(i * 4 * 1024 ** 3);
        const stats = tunnels.getTunnelStats(tunnel.id);
        expect(stats?.lastNegotiatedGroup).toBe(PQC_TLS_HYBRID_GROUP);
        expect(stats?.lastNegotiatedProtocol).toBe("TLSv1.3");
        expect(stats?.pinnedConnections).toBe(1);
        expect(rpc.getHandledCommands()).toBe(2);
      }
    },
    testLimit(30_000),
  );

  it(
    "2. MITM cert mismatch, classical X25519 / TLSv1.2 downgrade, unauthenticated mDNS fp=, and 127.0.0.1.evil.com SSRF all deliver 0 RPC bytes",
    async () => {
      const ring = await startRing();
      const adapter = new PrimaPrpClusterAdapter({ fabric: ring.fabric });
      const legit = makeCert("legit-node");
      const rogue = makeCert("rogue-mitm");

      // A. MITM: hybrid-PQC TLS server with the WRONG certificate.
      const mitm = byteCountingServer(rogue, buildPqcTlsServerOptions());
      const mitmPort = await listenTls(mitm.server);
      ring.fabric.registerPinnedPeer({
        id: "mitm-peer",
        address: "127.0.0.1",
        port: mitmPort,
        expectedServerCertSha256: legit.sha256,
        fullMirrorTrusted: true,
        vramFreeMb: 8_000,
      });
      await expect(
        adapter.streamGeneration("mitm-peer", { modelId: "m", prompt: "SECRET_PROMPT_CANARY" }, { onToken: () => undefined }),
      ).rejects.toMatchObject({ code: "MITM_CERT_PIN_MISMATCH", applicationBytesWritten: 0 });
      // Same MITM through the llama.cpp rpc tunnel: the paused local socket never forwards a byte.
      const tunnels = new LlamaRpcTunnelManager();
      cleanups.push(() => tunnels.onPrivacyBoundary("revoked").then(() => undefined));
      const t = await tunnels.openMtlsTunnel({
        id: "mitm-tunnel",
        mode: "mtls",
        fullMirrorTrusted: true,
        remoteHost: "127.0.0.1",
        remotePort: mitmPort,
        expectedServerCertSha256: legit.sha256,
        clientCertPem: ring.client.certPem,
        clientKeyPem: ring.client.keyPem,
      });
      const mitmProbe = await probeGgmlRpcViaLoopbackTunnel({ host: t.host, port: t.port }, 1_500);
      expect(mitmProbe.ok).toBe(false);
      expect(tunnels.getTunnelStats("mitm-tunnel")).toMatchObject({ pinnedConnections: 0, bytesForwardedToRemote: 0 });

      // B. Classical-only X25519 key exchange and TLSv1.2 caps, even with the CORRECT pinned cert.
      const classical = byteCountingServer(legit, { minVersion: "TLSv1.3", ecdhCurve: "X25519" });
      const classicalPort = await listenTls(classical.server);
      const tls12 = byteCountingServer(legit, { maxVersion: "TLSv1.2" });
      const tls12Port = await listenTls(tls12.server);
      for (const port of [classicalPort, tls12Port]) {
        const err = await connectPinnedPqcMtlsSocket({
          host: "127.0.0.1",
          port,
          profile: "prima_cpp_lan",
          expectedServerCertSha256: legit.sha256,
          credentials: { clientCertPem: ring.client.certPem, clientKeyPem: ring.client.keyPem },
          timeoutMs: 2_000,
        }).then(
          (h) => {
            h.socket.destroy();
            return null;
          },
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(HomeClusterFabricError);
        expect((err as HomeClusterFabricError).code).toBe("PQC_TLS_DOWNGRADE");
        expect((err as HomeClusterFabricError).applicationBytesWritten).toBe(0);
      }

      // C. Unauthenticated mDNS fp= hint advertising the LEGIT node's fingerprint is never trusted.
      const advertised = ring.nodes.get("prima-node-1");
      if (!advertised) throw new Error("missing node");
      const before = advertised.getReceivedApplicationBytes();
      const mdnsPeer = ring.fabric.ingestMdnsDiscoveryPacket(
        encodePairMdnsAnnouncement({
          instanceName: "Rogue mDNS Box",
          hostName: "rogue.local",
          port: advertised.port,
          addresses: ["192.168.50.66"],
          models: ["qwen3.5-27b"],
          vramFreeMb: 24_000,
          fingerprintTail: advertised.serverCertSha256,
        }),
      );
      expect(mdnsPeer?.pinned).toBe(false);
      expect(mdnsPeer?.expectedServerCertSha256).toBeUndefined();
      await expect(
        adapter.streamGeneration(mdnsPeer?.id ?? "", { modelId: "m", prompt: "x" }, { onToken: () => undefined }),
      ).rejects.toMatchObject({ code: "UNPINNED_MDNS_PEER", applicationBytesWritten: 0 });

      // D. SSRF / non-LAN: DNS spoof, cloud metadata, public IP, wildcard, mapped & 127.0.0.2.
      const ssrfHosts = ["127.0.0.1.evil.com", "169.254.169.254", "8.8.8.8", "0.0.0.0", "[::ffff:127.0.0.1]", "127.0.0.2"];
      for (const host of ssrfHosts) {
        expect(() =>
          ring.fabric.registerPinnedPeer({
            id: "ssrf",
            address: host,
            port: 443,
            expectedServerCertSha256: legit.sha256,
            fullMirrorTrusted: true,
            vramFreeMb: 1,
          }),
        ).toThrow(HomeClusterFabricError);
        const byo = validateClusterBackendConfig({
          kind: "exo_byo",
          id: "ssrf-exo",
          endpoint: `https://${host}:52415`,
          expectedServerCertSha256: legit.sha256,
        });
        expect(byo.ok).toBe(false);
        await expect(
          connectPinnedPqcMtlsSocket({
            host,
            port: 443,
            profile: "prima_cpp_lan",
            expectedServerCertSha256: legit.sha256,
            credentials: { clientCertPem: ring.client.certPem, clientKeyPem: ring.client.keyPem },
          }),
        ).rejects.toMatchObject({ code: "DISALLOWED_HOST", applicationBytesWritten: 0 });
      }
      expect(validateClusterBackendConfig({ kind: "exo_byo", id: "u", endpoint: "https://user:pw@192.168.1.4:52415", expectedServerCertSha256: legit.sha256 }).ok).toBe(false);
      expect(validateClusterBackendConfig({ kind: "exo_byo", id: "h", endpoint: "http://192.168.1.4:52415", expectedServerCertSha256: legit.sha256 }).ok).toBe(false);

      await pause(100);
      expect(mitm.bytes()).toBe(0);
      expect(classical.bytes()).toBe(0);
      expect(tls12.bytes()).toBe(0);
      expect(advertised.getReceivedApplicationBytes()).toBe(before);
    },
    testLimit(30_000),
  );

  it(
    "3. forced mid-stream TCP RST during active generation recovers the sealed SQLite checkpoint and completes locally in < 2.0 s with 0 corrupted tool calls and 0 MCP10 violations",
    async () => {
      const ring = await startRing({ tokenMs: 8 });
      const { dataDir, enc } = await makeEnc();
      const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });
      await failover.load();
      const adapter = new PrimaPrpClusterAdapter({ fabric: ring.fabric, isNodeRoutable: (id) => failover.isNodeRoutable(id) });
      const node2 = ring.nodes.get("prima-node-2");
      if (!node2) throw new Error("missing node");

      const executed: string[] = [];
      let forwarded = 0;
      let dropAt = 0;
      let takenOverAt = 0;
      const prompt = "Plan my week; CANARY_V82_PROMPT_7731 must never hit disk in plaintext.";
      const res = await failover.runTurnWithFailover({
        turnId: "turn-rst-1",
        conversationId: "conv-1",
        nodeId: "prima-node-2",
        modelId: MODEL.modelId,
        prompt,
        localModelTier: "27b",
        clusterStream: (cb) =>
          adapter.streamGeneration(
            "prima-node-2",
            {
              modelId: MODEL.modelId,
              prompt,
              maxTokens: 500,
              toolPlan: [
                { afterToken: 3, callId: "call-read", toolName: "mcp:fs.read_file", args: { path: "notes/CANARY_V82_ARG_4410.md", z: 1, a: [1, 2] } },
                { afterToken: 17, callId: "call-shell", toolName: "mcp:shell.run", args: { cmd: "ls" } },
              ],
            },
            {
              signal: cb.signal,
              onToolCall: (c) => cb.onToolCall(c),
              onTelemetry: (x) => cb.onTelemetry(x),
              onToken: (text) => {
                cb.onToken(text);
                forwarded += 1;
                if (forwarded === 20) {
                  dropAt = performance.now();
                  expect(node2.dropActiveConnections("reset")).toBe(1);
                }
              },
            },
          ),
        // MCP10 dual gate: policy verdict + explicit approval; the shell gate is still pending at the drop.
        toolGate: async (c: ClusterToolCallRequest) => {
          if (c.toolName === "mcp:shell.run") await pause(250);
          return { approved: true, policyContextPresent: true };
        },
        executeTool: (c: ClusterToolCallRequest) => {
          executed.push(c.callId);
          return { ok: true };
        },
        localGenerate: (ctx) => {
          takenOverAt = performance.now();
          expect(ctx.modelTier).toBe("27b");
          expect(ctx.completedToolCalls.map((t) => t.callId)).toEqual(["call-read"]);
          expect(ctx.interruptedToolCalls.map((t) => t.callId)).toEqual(["call-shell"]);
          return ` [local-27b continuation after ${ctx.tokensEmitted} tokens]`;
        },
      });
      const wallMs = performance.now() - dropAt;

      expect(res.executedOn).toBe("local_fallback");
      expect(res.failoverTriggered).toBe(true);
      expect(res.failureCode).toBe("PEER_SOCKET_DROPPED");
      expect(res.failoverMs).not.toBeNull();
      expect(res.failoverMs ?? 99_999).toBeLessThan(2_000);
      expect(takenOverAt - dropAt).toBeLessThan(2_000);
      // The record of the turn and of the event are saved after that; CI's Windows disks are slow.
      expect(wallMs).toBeLessThan(process.env.CI ? 6_000 : 2_000);
      expect(res.withinTarget).toBe(true);
      expect(res.recoveredFromSealedCheckpoint).toBe(true);
      expect(res.recoveredTokens).toBe(forwarded);
      expect(res.recoveredToolCalls).toBe(2);
      expect(res.corruptedToolCalls).toBe(0);
      expect(res.mcp10Violations).toBe(0);
      expect(res.interruptedToolCallsRequiringReapproval).toBe(1);
      expect(executed).toEqual(["call-read"]); // interrupted call NEVER silently replayed
      expect(res.content).toContain("[local-27b continuation after 20 tokens]");
      expect(res.content.startsWith("tok")).toBe(true);
      expect(res.circuit.state).toBe("degraded");
      expect(res.circuit.failoversLastHour).toBe(1);

      const cp = await failover.readCheckpointFromSealedFile("turn-rst-1");
      expect(cp.executedOn).toBe("local_fallback");
      expect(cp.status).toBe("completed");
      expect(cp.toolCalls.every((t) => t.integrityOk)).toBe(true);
      expect(cp.toolCalls.find((t) => t.callId === "call-read")).toMatchObject({
        status: "completed",
        policyContextPresent: true,
        callerApproved: true,
      });
      expect(existsSync(join(dataDir, CLUSTER_FAILOVER_SEALED_FILE))).toBe(true);
      const raw = await readFile(join(dataDir, CLUSTER_FAILOVER_SEALED_FILE));
      expect(raw.includes(Buffer.from("CANARY_V82_PROMPT_7731"))).toBe(false);
      expect(raw.includes(Buffer.from("SQLite format 3"))).toBe(false);
    },
    testLimit(30_000),
  );

  it(
    "4. thermal/drop circuit breaker quarantines a node on the 3rd event within 1 hour, refuses routing until an explicit post-cooldown reset, and refuses exo bundle/spawn",
    async () => {
      const ring = await startRing({ tokenMs: 6 });
      const { dataDir, enc } = await makeEnc();
      let fakeNow = 1_800_000_000_000;
      const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc, now: () => fakeNow, cooldownMs: 10 * 60_000 });
      await failover.load();
      const adapter = new PrimaPrpClusterAdapter({ fabric: ring.fabric, isNodeRoutable: (id) => failover.isNodeRoutable(id) });
      const node3 = ring.nodes.get("prima-node-3");
      if (!node3) throw new Error("missing node");

      const runTurn = (turnId: string, mode: "drop" | "thermal" | "clean") => {
        let n = 0;
        ring.throttle.set("prima-node-3", mode === "thermal");
        return failover.runTurnWithFailover({
          turnId,
          conversationId: "conv-cb",
          nodeId: "prima-node-3",
          modelId: MODEL.modelId,
          prompt: "circuit",
          clusterStream: (cb) =>
            adapter.streamGeneration("prima-node-3", { modelId: MODEL.modelId, prompt: "circuit", maxTokens: mode === "clean" ? 10 : 300 }, {
              signal: cb.signal,
              onTelemetry: (x) => cb.onTelemetry(x),
              onToken: (text) => {
                cb.onToken(text);
                n += 1;
                if (mode === "drop" && n === 5) node3.dropActiveConnections("destroy");
              },
            }),
          localGenerate: () => " [local]",
        });
      };

      const r1 = await runTurn("cb-1", "drop");
      fakeNow += 5 * 60_000;
      const r2 = await runTurn("cb-2", "thermal");
      expect(r1.failureCode).toBe("PEER_SOCKET_DROPPED");
      expect(r2.failureCode).toBe("THERMAL_THROTTLE");
      expect(r2.circuit.state).toBe("degraded");
      expect(r2.circuit.eventsLastHour).toBe(CIRCUIT_MAX_EVENTS_PER_WINDOW);
      expect(failover.isNodeRoutable("prima-node-3")).toBe(true);
      fakeNow += 5 * 60_000;
      const r3 = await runTurn("cb-3", "drop");
      expect(r3.circuit.state).toBe("quarantined_circuit_open");
      expect(r3.circuit.eventsLastHour).toBe(3);
      expect(failover.isNodeRoutable("prima-node-3")).toBe(false);

      // Routing refused: 0 new bytes reach the quarantined node; the turn runs locally.
      const bytesBefore = node3.getReceivedApplicationBytes();
      const r4 = await runTurn("cb-4", "clean");
      expect(r4.routedLocalReason).toBe("CIRCUIT_OPEN");
      expect(r4.executedOn).toBe("local_fallback");
      await expect(adapter.streamGeneration("prima-node-3", { modelId: "m", prompt: "x" }, { onToken: () => undefined })).rejects.toBeInstanceOf(ClusterAdapterError);
      expect(node3.getReceivedApplicationBytes()).toBe(bytesBefore);
      const replanned = planHaldaLayerAssignment(
        NODE_SPECS.map((n) => ({ ...n, quarantined: !failover.isNodeRoutable(n.id) })),
        MODEL,
      );
      expect(replanned.ok).toBe(true);
      expect(replanned.excludedNodeIds).toEqual(["prima-node-3"]);
      expect(replanned.windows.map((w) => w.nodeId)).not.toContain("prima-node-3");

      // Explicit reset only after cooldown.
      await expect(failover.resetNodeCircuit("prima-node-3", { userConfirmed: false })).rejects.toMatchObject({ code: "CIRCUIT_RESET_UNCONFIRMED" });
      await expect(failover.resetNodeCircuit("prima-node-3", { userConfirmed: true })).rejects.toMatchObject({ code: "CIRCUIT_COOLDOWN_ACTIVE" });
      fakeNow += 11 * 60_000;
      const reset = await failover.resetNodeCircuit("prima-node-3", { userConfirmed: true });
      expect(reset.state).toBe("closed");
      expect(reset.resetCount).toBe(1);
      expect(failover.isNodeRoutable("prima-node-3")).toBe(true);
      const r5 = await runTurn("cb-5", "clean");
      expect(r5.executedOn).toBe("cluster");

      // Rolling window: events older than 1 hour expire.
      await failover.recordNodeEvent("prima-node-1", "failover", "PEER_TIMEOUT");
      await failover.recordNodeEvent("prima-node-1", "thermal_throttle", "THERMAL_THROTTLE");
      fakeNow += 61 * 60_000;
      expect((await failover.recordNodeEvent("prima-node-1", "failover", "PEER_SOCKET_DROPPED")).state).toBe("degraded");

      // exo / mlx are external-only: bundle & spawn attempts are refused fail-closed.
      const pin = node3.serverCertSha256;
      expect(validateClusterBackendConfig({ kind: "exo_byo", id: "exo", bundled: true, endpoint: "https://192.168.1.40:52415", expectedServerCertSha256: pin })).toMatchObject({ ok: false, code: "EXO_BUNDLE_REFUSED" });
      expect(validateClusterBackendConfig({ kind: "exo_byo", id: "exo", command: "python3 -m exo", endpoint: "https://192.168.1.40:52415", expectedServerCertSha256: pin })).toMatchObject({ ok: false, code: "LOCAL_PYTHON_SPAWN_REFUSED" });
      expect(validateClusterBackendConfig({ kind: "mlx_distributed_byo", id: "mlx", pythonPath: "/usr/bin/python3", endpoint: "https://192.168.1.41:8080", expectedServerCertSha256: pin })).toMatchObject({ ok: false, code: "LOCAL_PYTHON_SPAWN_REFUSED" });
      expect(validateClusterBackendConfig({ kind: "prima_cpp_prp", id: "p", spawn: true, address: "192.168.1.5", port: 9000, expectedServerCertSha256: pin })).toMatchObject({ ok: false, code: "LOCAL_SPAWN_REFUSED" });
      expect(validateClusterBackendConfig({ kind: "exo_byo", id: "exo", endpoint: "https://192.168.1.40:52415" })).toMatchObject({ ok: false, code: "INVALID_CERT_PIN" });

      // A valid external BYO endpoint is probed over pinned TLS 1.3 X25519MLKEM768 (client cert optional).
      const byoCert = makeCert("byo-exo");
      const byoServer = createTlsServer({ cert: byoCert.certPem, key: byoCert.keyPem, ...buildPqcTlsServerOptions() }, (s) => {
        s.on("error", () => undefined);
        s.once("data", () => s.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"));
      });
      const byoPort = await listenTls(byoServer);
      const okCfg = validateClusterBackendConfig({ kind: "exo_byo", id: "exo-ext", endpoint: `https://127.0.0.1:${byoPort}/`, expectedServerCertSha256: byoCert.sha256 });
      expect(okCfg.ok).toBe(true);
      if (!okCfg.ok) throw new Error("expected ok");
      const probe = await adapter.probeByoEndpoint(okCfg.backend);
      expect(probe).toMatchObject({ ok: true, statusLine: "HTTP/1.1 200 OK", negotiatedGroup: PQC_TLS_HYBRID_GROUP });
      const wrongPin = await adapter.probeByoEndpoint({ ...okCfg.backend, expectedServerCertSha256: pin });
      expect(wrongPin.ok).toBe(false);
      expect(wrongPin.reason).toContain("MITM_CERT_PIN_MISMATCH");
    },
    testLimit(40_000),
  );

  it(
    "5. forensic dataDir scan: cluster-failover.enc holds 0 plaintext canary bytes, 0 cold-boot writes, survives restart, and rejects a 1-bit tamper",
    async () => {
      const { dataDir, enc, keyring } = await makeEnc();
      // Cold boot: constructing + loading writes nothing.
      const cold = new ClusterFailoverController({ dataDir, encryptedStore: enc });
      await cold.load();
      expect(cold.isNodeRoutable("prima-node-1")).toBe(true);
      expect(existsSync(join(dataDir, CLUSTER_FAILOVER_SEALED_FILE))).toBe(false);
      expect(listFiles(dataDir).filter((f) => f.includes("cluster-failover"))).toEqual([]);

      const canaries = ["CANARY_PROMPT_9f31c2", "CANARY_TOKEN_b81e44", "CANARY_TOOLARG_77aa10", "node-CANARY_NODE_42d1"];
      await cold.runTurnWithFailover({
        turnId: "forensic-1",
        conversationId: "conv-forensic",
        nodeId: canaries[3] as string,
        modelId: "m",
        prompt: canaries[0] as string,
        clusterStream: async (cb) => {
          cb.onToken(canaries[1] as string);
          cb.onToolCall({ callId: "c1", toolName: "mcp:fs.read_file", args: { path: canaries[2] } });
          await pause(30);
          throw Object.assign(new Error("ECONNRESET"), { code: "PEER_SOCKET_DROPPED" });
        },
        toolGate: () => ({ approved: true, policyContextPresent: true }),
        localGenerate: () => " local",
      });
      for (let i = 0; i < 3; i += 1) await cold.recordNodeEvent("quarantine-me", "thermal_throttle", "THERMAL_THROTTLE");
      expect(cold.isNodeRoutable("quarantine-me")).toBe(false);

      expect(findCanaries(dataDir, textNeedles(canaries))).toEqual([]);
      const sealed = await readFile(join(dataDir, CLUSTER_FAILOVER_SEALED_FILE));
      expect(sealed.includes(Buffer.from("SQLite format 3"))).toBe(false);
      expect(sealed.includes(Buffer.from("turn_checkpoints"))).toBe(false);

      // Restart with a fresh EncryptedStore over the same keyring: checkpoint + quarantine survive.
      const enc2 = new EncryptedStore({
        dataDir,
        keyring,
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      });
      const restarted = new ClusterFailoverController({ dataDir, encryptedStore: enc2 });
      expect(restarted.isNodeRoutable("quarantine-me")).toBe(false); // fail-closed before load
      await restarted.load();
      expect(restarted.isNodeRoutable("quarantine-me")).toBe(false);
      const cp = await restarted.readCheckpointFromSealedFile("forensic-1");
      expect(cp.prompt).toBe(canaries[0]);
      expect(cp.partialOutput).toContain(canaries[1]);
      expect(cp.toolCalls[0]?.integrityOk).toBe(true);
      expect(cp.toolCalls[0]?.args).toEqual({ path: canaries[2] });

      // 1-bit tamper anywhere in the sealed envelope is rejected.
      const tampered = Buffer.from(sealed);
      const idx = Math.floor(tampered.length / 2);
      tampered[idx] = (tampered[idx] ?? 0) ^ 0x01;
      await writeFile(join(dataDir, CLUSTER_FAILOVER_SEALED_FILE), tampered);
      const victim = new ClusterFailoverController({ dataDir, encryptedStore: enc2 });
      await expect(victim.load()).rejects.toMatchObject({ code: "CHECKPOINT_TAMPERED" });
      expect(victim.isNodeRoutable("prima-node-1")).toBe(false);
      // Locked store: no checkpoints at all.
      const locked = new ClusterFailoverController({ dataDir, encryptedStore: null });
      await expect(locked.load()).rejects.toMatchObject({ code: "CHECKPOINT_STORE_LOCKED" });
    },
    testLimit(30_000),
  );

  it(
    "6. Workbench IPC enforces assertWorkbenchWindow + assertDataUnlocked with vault-lock redaction over the live daemon handler",
    async () => {
      const { createHomeClusterIpc, HOME_CLUSTER_IPC_CHANNELS } = await import("../src/main/homeClusterIpc.ts");
      const { createHomeClusterHandlers } = await import("../src/daemon/handlers/homeClusterHandlers.ts");
      const { dataDir, enc } = await makeEnc();
      const config = new ConfigStore(join(dataDir, "config.json"));
      await config.load();
      let locked = false;
      const ctrl = createHomeClusterHandlers({ config, dataPath: dataDir, getEncryptedStore: () => (locked ? null : enc), isLocked: () => locked });
      cleanups.push(() => ctrl.dispose());
      const trusted = { id: 7 };
      createHomeClusterIpc({
        config,
        homeCluster: () => ctrl,
        isLocked: () => locked,
        assertDataUnlocked: (label) => {
          if (locked) throw new Error(`Locked while ${label}`);
        },
        isAuthorizedSender: (ev) => (ev as unknown as { sender: unknown }).sender === trusted,
      }).registerIpc();
      const call = async (ch: string, sender: unknown, ...args: unknown[]) =>
        ipcHandlers.get(ch)?.({ sender }, ...args);

      await expect(call(HOME_CLUSTER_IPC_CHANNELS.snapshot, { id: 1 })).rejects.toThrow("Not allowed from here.");
      await expect(call(HOME_CLUSTER_IPC_CHANNELS.addPeer, { id: 1 }, {})).rejects.toThrow("Not allowed from here.");

      const initial = (await call(HOME_CLUSTER_IPC_CHANNELS.snapshot, trusted)) as HomeClusterSnapshotView;
      expect(initial.mode).toBe("local_only");
      expect(initial.modeNotice).toBe(HOME_CLUSTER_LOCAL_ONLY_NOTICE);
      expect(initial.nodes).toEqual([]);
      expect(initial.checkpoint.persisted).toBe(false);

      const peerCert = makeCert("ipc-pinned-peer");
      const peerServer = await startOpenAiPinnedPqcTestPeer({
        serverCertPem: peerCert.certPem,
        serverKeyPem: peerCert.keyPem,
        models: ["qwen3.5-9b"],
      });
      cleanups.push(() => peerServer.close());

      const added = (await call(HOME_CLUSTER_IPC_CHANNELS.addPeer, trusted, {
        id: "studio-gpu",
        label: "Studio GPU",
        backend: "llama-server",
        host: peerServer.host,
        port: peerServer.port,
        certPinSha256: peerServer.serverCertSha256,
        role: "primary",
        modelId: "qwen3.5-9b",
      })) as { ok: boolean; snapshot: HomeClusterSnapshotView };
      expect(added.ok).toBe(true);
      expect(added.snapshot.mode).toBe("cluster_configured");
      expect(added.snapshot.nodes).toHaveLength(1);
      expect(added.snapshot.checkpoint.persisted).toBe(true);

      const probed = (await call(HOME_CLUSTER_IPC_CHANNELS.probePeer, trusted, "studio-gpu")) as {
        ok: boolean;
        snapshot: HomeClusterSnapshotView;
      };
      expect(probed.ok).toBe(true);
      expect(probed.snapshot.nodes[0]).toMatchObject({
        id: "studio-gpu",
        healthy: true,
        negotiatedGroup: PQC_TLS_HYBRID_GROUP,
        tlsProtocol: "TLSv1.3",
      });

      locked = true;
      ctrl.releaseLockedCaches();
      const redacted = (await call(HOME_CLUSTER_IPC_CHANNELS.snapshot, trusted)) as HomeClusterSnapshotView;
      expect(redacted.vaultLocked).toBe(true);
      expect(redacted.nodes).toEqual([]);
      expect(redacted.lastFailover).toBeNull();
      await expect(call(HOME_CLUSTER_IPC_CHANNELS.probePeer, trusted, "studio-gpu")).rejects.toThrow("Locked while");
      const daemonRefusal = await ctrl.probePeer("studio-gpu");
      expect(daemonRefusal).toMatchObject({ ok: false, code: "VAULT_LOCKED" });
    },
    testLimit(40_000),
  );
});
