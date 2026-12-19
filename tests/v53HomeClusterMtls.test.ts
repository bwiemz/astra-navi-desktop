import { X509Certificate } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import {
  HomeClusterFabricError,
  HomeClusterFabricManager,
  isAllowedHomeClusterAddress,
  probeExoTb5RdmaCapability,
  sendPinnedMtlsClusterFrame,
  validateExoTb5ControlPlaneConfig,
} from "../src/core/homeClusterFabric.ts";
import { startPrimaCppRingNodeServer } from "./helpers/clusterTestPeers.ts";
import { certDerSha256, encodePairMdnsAnnouncement } from "../src/core/lanOffload.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

function makeCert(cn: string): { certPem: string; keyPem: string; sha256: string } {
  const { certPem, keyPem } = generateSelfSignedCertPem({
    commonName: cn,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  const x509 = new X509Certificate(certPem);
  return { certPem, keyPem, sha256: certDerSha256(x509.raw) };
}

describe("Phase v5.3 Track 2: Pinned-mTLS Prima.cpp Wi-Fi LAN + exo 1.0 TB5 RDMA Home-Cluster Fabric", () => {
  it("dispatches multi-node Prima.cpp piped-ring inference strictly over pre-transmit pinned mTLS", async () => {
    const client = makeCert("astra-client");
    const node1Cert = makeCert("prima-node-1");
    const node2Cert = makeCert("prima-node-2");

    const node1 = await startPrimaCppRingNodeServer({
      nodeId: "prima-1",
      host: "127.0.0.1",
      layerRange: [0, 15],
      vramFreeMb: 12_000,
      serverCertPem: node1Cert.certPem,
      serverKeyPem: node1Cert.keyPem,
      allowedClientCertSha256: [client.sha256],
    });
    cleanups.push(() => node1.close());

    const node2 = await startPrimaCppRingNodeServer({
      nodeId: "prima-2",
      host: "127.0.0.1",
      layerRange: [16, 31],
      vramFreeMb: 16_000,
      serverCertPem: node2Cert.certPem,
      serverKeyPem: node2Cert.keyPem,
      allowedClientCertSha256: [client.sha256],
    });
    cleanups.push(() => node2.close());

    const fabric = new HomeClusterFabricManager({
      profile: "prima_cpp_lan",
      credentials: { clientCertPem: client.certPem, clientKeyPem: client.keyPem },
    });
    fabric.registerPinnedPeer({
      id: "prima-1",
      address: "127.0.0.1",
      port: node1.port,
      expectedServerCertSha256: node1Cert.sha256,
      fullMirrorTrusted: true,
      layerRange: [0, 15],
      vramFreeMb: 12_000,
    });
    fabric.registerPinnedPeer({
      id: "prima-2",
      address: "127.0.0.1",
      port: node2.port,
      expectedServerCertSha256: node2Cert.sha256,
      fullMirrorTrusted: true,
      layerRange: [16, 31],
      vramFreeMb: 16_000,
    });

    const health1 = await fabric.probePeerHealth("prima-1");
    expect(health1.ok).toBe(true);
    expect(health1.serverCertSha256).toBe(node1Cert.sha256);

    const router = new ModelRouter({ homeClusterFabric: fabric });
    const result = await router.dispatchPrimaClusterInference(
      { modelId: "qwen3.5-27b", prompt: "Verify pinned mTLS ring" },
      () => "should-not-fallback",
    );
    expect(result.ok).toBe(true);
    expect(result.executedOn).toBe("prima_cpp_lan");
    expect(result.failoverTriggered).toBe(false);
    expect(result.stages).toHaveLength(2);
    expect(result.stages[0]?.serverCertSha256).toBe(node1Cert.sha256);
    expect(result.stages[1]?.serverCertSha256).toBe(node2Cert.sha256);
    expect(fabric.status().activeNodes).toHaveLength(2);
    expect(fabric.resolveCliArgs().ok).toBe(true);
  });

  it("proves 0 cleartext/application bytes transmitted to a rogue MITM TLS server with wrong certificate", async () => {
    const client = makeCert("astra-client");
    const legitimateCert = makeCert("legit-node");
    const rogueCert = makeCert("rogue-mitm");

    let rogueReceivedBytes = 0;
    const rogueServer: TlsServer = createTlsServer(
      {
        cert: rogueCert.certPem,
        key: rogueCert.keyPem,
        requestCert: true,
        rejectUnauthorized: false,
      },
      (sock) => {
        sock.on("data", (chunk: Buffer) => {
          rogueReceivedBytes += chunk.length;
        });
        sock.on("error", () => undefined);
      },
    );
    rogueServer.unref();
    await new Promise<void>((resolve, reject) => {
      rogueServer.once("error", reject);
      rogueServer.listen(0, "127.0.0.1", () => {
        rogueServer.off("error", reject);
        resolve();
      });
    });
    cleanups.push(() => new Promise<void>((r) => rogueServer.close(() => r())));
    const roguePort = (rogueServer.address() as AddressInfo).port;

    let caughtErr: unknown = null;
    try {
      await sendPinnedMtlsClusterFrame({
        host: "127.0.0.1",
        port: roguePort,
        profile: "prima_cpp_lan",
        expectedServerCertSha256: legitimateCert.sha256,
        credentials: { clientCertPem: client.certPem, clientKeyPem: client.keyPem },
        payload: { type: "ring_stage", prompt: "SECRET_ZERO_LEAK_CANARY_PAYLOAD" },
        timeoutMs: 3_000,
        peerId: "rogue-node",
      });
    } catch (err) {
      caughtErr = err;
    }

    await new Promise((r) => setTimeout(r, 30));

    expect(caughtErr).toBeInstanceOf(HomeClusterFabricError);
    expect((caughtErr as HomeClusterFabricError).code).toBe("MITM_CERT_PIN_MISMATCH");
    expect((caughtErr as HomeClusterFabricError).applicationBytesWritten).toBe(0);
    expect(rogueReceivedBytes).toBe(0);
  });

  it("never trusts unauthenticated mDNS TXT fp= hints and fails closed with UNPINNED_MDNS_PEER", async () => {
    const client = makeCert("astra-client");
    const advertised = makeCert("mdns-peer");
    const fabric = new HomeClusterFabricManager({
      profile: "prima_cpp_lan",
      credentials: { clientCertPem: client.certPem, clientKeyPem: client.keyPem },
    });

    const packet = encodePairMdnsAnnouncement({
      instanceName: "LAN GPU Box",
      hostName: "lan-gpu.local",
      port: 54443,
      addresses: ["192.168.1.55"],
      models: ["qwen3.5-9b"],
      vramFreeMb: 16_000,
      fingerprintTail: advertised.sha256,
    });
    const peer = fabric.ingestMdnsDiscoveryPacket(packet);
    expect(peer).not.toBeNull();
    if (!peer) throw new Error("Expected mDNS packet to parse.");
    expect(peer.pinned).toBe(false);
    expect(peer.expectedServerCertSha256).toBeUndefined();
    expect(peer.advertisedFingerprintSha256).toBe(advertised.sha256);

    const probe = await fabric.probePeerHealth(peer.id);
    expect(probe.ok).toBe(false);
    expect(probe.code).toBe("UNPINNED_MDNS_PEER");
    expect(probe.applicationBytesWritten).toBe(0);
  });

  it("automatically fails over cleanly to local execution on mid-request/mid-stream LAN drop and honors Hands-Off/kill-switch", async () => {
    const client = makeCert("astra-client");
    const nodeCert = makeCert("dropping-node");

    let fault: "none" | "drop_mid_request" | "drop_partial_frame" = "drop_mid_request";
    const node = await startPrimaCppRingNodeServer({
      nodeId: "flaky-lan-node",
      host: "127.0.0.1",
      layerRange: [0, 31],
      vramFreeMb: 8_192,
      serverCertPem: nodeCert.certPem,
      serverKeyPem: nodeCert.keyPem,
      allowedClientCertSha256: [client.sha256],
      faultInjection: () => fault,
    });
    cleanups.push(() => node.close());

    const fabric = new HomeClusterFabricManager({
      profile: "prima_cpp_lan",
      credentials: { clientCertPem: client.certPem, clientKeyPem: client.keyPem },
    });
    fabric.registerPinnedPeer({
      id: "flaky-lan-node",
      address: "127.0.0.1",
      port: node.port,
      expectedServerCertSha256: nodeCert.sha256,
      fullMirrorTrusted: true,
      layerRange: [0, 31],
      vramFreeMb: 8_192,
    });

    const dropRes = await fabric.dispatchPrimaRingInference(
      { modelId: "qwen3.5-9b", prompt: "hello" },
      { localFallback: (_req, f) => `fallback:${f.code}:${f.failedPeerId}` },
    );
    expect(dropRes.ok).toBe(true);
    expect(dropRes.executedOn).toBe("local_fallback");
    expect(dropRes.failoverTriggered).toBe(true);
    expect(dropRes.failureCode).toBe("PEER_SOCKET_DROPPED");
    expect(dropRes.content).toBe("fallback:PEER_SOCKET_DROPPED:flaky-lan-node");
    expect(fabric.getPeer("flaky-lan-node")?.healthy).toBe(false);

    // Re-register healthy and test partial frame drop
    fault = "drop_partial_frame";
    fabric.registerPinnedPeer({
      id: "flaky-lan-node",
      address: "127.0.0.1",
      port: node.port,
      expectedServerCertSha256: nodeCert.sha256,
      fullMirrorTrusted: true,
      layerRange: [0, 31],
      vramFreeMb: 8_192,
    });
    const partialRes = await fabric.dispatchPrimaRingInference(
      { modelId: "qwen3.5-9b", prompt: "hello2" },
      { localFallback: (_req, f) => `fallback-partial:${f.code}` },
    );
    expect(partialRes.executedOn).toBe("local_fallback");
    expect(partialRes.failureCode).toBe("PEER_SOCKET_DROPPED");

    // Privacy boundary kill-switch locks fabric immediately in < 100 ms
    const kill = await fabric.onPrivacyBoundary("hands-off");
    expect(kill.durationMs).toBeLessThan(100);
    expect(fabric.isLocked()).toBe(true);
    expect(fabric.listNodes()).toEqual([]);
  });

  it("honestly probes exo 1.0 TB5 RDMA hardware and enforces local-only pinned-mTLS control plane validation", () => {
    const linuxProbe = probeExoTb5RdmaCapability({ platform: "linux", arch: "x64" });
    expect(linuxProbe.available).toBe(false);
    expect(linuxProbe.status).toBe("unavailable");
    expect(linuxProbe.reason).toContain("linux/x64");

    const macTb5Probe = probeExoTb5RdmaCapability({
      platform: "darwin",
      arch: "arm64",
      hasThunderbolt5Interface: true,
      hasRdmaTransport: true,
    });
    expect(macTb5Probe.available).toBe(true);
    expect(macTb5Probe.status).toBe("available");
    expect(macTb5Probe.maxTheoreticalBandwidthGbps).toBe(80);

    const client = makeCert("exo-client");
    const server = makeCert("exo-server");
    const valid = validateExoTb5ControlPlaneConfig({
      nodeId: "mac-studio-tb5",
      fabricAddress: "169.254.42.10",
      controlPort: 52415,
      expectedServerCertSha256: server.sha256,
      credentials: { clientCertPem: client.certPem, clientKeyPem: client.keyPem },
      fullMirrorTrusted: true,
    });
    expect(valid.ok).toBe(true);

    // Reject cloud metadata, IPv4-mapped IPv6, public IPs, Tailscale overlay, wildcards, and hostnames!
    for (const badAddr of [
      "169.254.169.254",
      "169.254.170.2",
      "::ffff:169.254.169.254",
      "::ffff:127.0.0.1",
      "1.1.1.1",
      "0.0.0.0",
      "100.64.5.10",
      "mac-studio.local",
    ]) {
      expect(isAllowedHomeClusterAddress(badAddr, "exo_tb5_rdma"), `Expected reject for ${badAddr}`).toBe(false);
      const res = validateExoTb5ControlPlaneConfig({
        nodeId: "bad",
        fabricAddress: badAddr,
        controlPort: 52415,
        expectedServerCertSha256: server.sha256,
        credentials: { clientCertPem: client.certPem, clientKeyPem: client.keyPem },
        fullMirrorTrusted: true,
      });
      expect(res.ok).toBe(false);
    }

    // Reject untrusted peer
    const untrusted = validateExoTb5ControlPlaneConfig({
      nodeId: "untrusted",
      fabricAddress: "192.168.1.90",
      controlPort: 52415,
      expectedServerCertSha256: server.sha256,
      credentials: { clientCertPem: client.certPem, clientKeyPem: client.keyPem },
      fullMirrorTrusted: false,
    });
    expect(untrusted.ok).toBe(false);
    expect(untrusted.code).toBe("UNTRUSTED_PEER_SENSITIVE");
  });
});
