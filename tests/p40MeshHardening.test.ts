import { createHash, generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer, type PeerCertificate } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { sendFederationEnvelope, signFederationEnvelope } from "../src/core/federation.ts";
import {
  generatePeerKeypair,
  parseSyncEndpointTarget,
  PeerStateSyncEngine,
  syncWithLanPeer,
} from "../src/core/peerSync.ts";
import { shownCertificate, trustOnly } from "../src/core/pinnedCertificate.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { classifyCompanionTransport, isAllowedClient, Station } from "../src/core/station.ts";
import {
  normalizeSyncEndpoint,
  postSyncJson,
  type PairedDeviceInfo,
  type PairingCodeInfo,
} from "../src/core/sync/syncPairing.ts";
import {
  isPrivateUlaIpv6,
  isTailscaleIpv6,
  isWireGuardPrivateIp,
  validatePrivateMeshEndpoint,
} from "../src/core/tailscaleMesh.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createSyncConnectorsHandlers } from "../src/daemon/handlers/syncConnectorsHandlers.ts";
import { trustedOn, trustStation } from "./helpers/stationTrust.ts";

const cleanupCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

function certPinHex(certPem: string): string {
  return createHash("sha256").update(new X509Certificate(certPem).raw).digest("hex");
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanupCallbacks.push(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/**
 * Starts a raw Node `tls.createServer` MITM listener with its own self-signed certificate and
 * records every TCP connection, completed TLS handshake, and decrypted application byte
 * transmitted by the client.
 */
async function startRawTlsMitmServer(options?: { maxVersion?: "TLSv1.2" | "TLSv1.3" }): Promise<{
  port: number;
  certPin: string;
  getConnectionCount: () => number;
  getHandshakeCount: () => number;
  getReceivedBytes: () => number;
  getReceivedText: () => string;
  close: () => Promise<void>;
}> {
  const mitmCert = generateSelfSignedCertPem({ commonName: "MITM Attacker" });
  const certPin = certPinHex(mitmCert.certPem);
  let connections = 0;
  let handshakes = 0;
  const receivedChunks: Buffer[] = [];
  const server = createTlsServer(
    {
      cert: mitmCert.certPem,
      key: mitmCert.keyPem,
      minVersion: "TLSv1.2",
      ...(options?.maxVersion ? { maxVersion: options.maxVersion } : {}),
    },
    (tlsSocket) => {
      handshakes += 1;
      tlsSocket.on("data", (chunk: Buffer) => {
        receivedChunks.push(Buffer.from(chunk));
      });
      tlsSocket.on("error", () => undefined);
    },
  );
  server.on("connection", () => {
    connections += 1;
  });
  server.on("tlsClientError", () => undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanupCallbacks.push(close);
  return {
    port,
    certPin,
    getConnectionCount: () => connections,
    getHandshakeCount: () => handshakes,
    getReceivedBytes: () => receivedChunks.reduce((sum, buf) => sum + buf.byteLength, 0),
    getReceivedText: () => Buffer.concat(receivedChunks).toString("utf8"),
    close,
  };
}

function stationRequest(
  port: number,
  method: string,
  path: string,
  opts: {
    token?: string;
    session?: string;
    body?: unknown;
    headers?: Record<string, string>;
    cert?: string;
    key?: string;
  } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const bodyStr = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        ...trustedOn(port),
        agent: false,
        ...(opts.cert ? { cert: opts.cert } : {}),
        ...(opts.key ? { key: opts.key } : {}),
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(bodyStr ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(bodyStr)) } : {}),
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.session ? { "X-Session": opts.session } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          let parsed: Record<string, unknown> = {};
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            // empty or non-JSON
          }
          resolve({ status: res.statusCode ?? 0, json: parsed });
        });
      },
    );
    req.on("error", reject);
    req.end(bodyStr);
  });
}

async function rpc<T>(
  daemon: AstraDaemon,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  const handler = daemon.getRegisteredRpcHandler(method);
  if (!handler) throw new Error(`RPC ${method} is not registered`);
  return (await handler(params, { emitEvent: () => undefined })) as T;
}

describe("Phase 4.0 H-1: Station real mTLS & strict IPv6/Tailscale client gating", () => {
  it("rejects spoofed x-client-cert-sha256 headers (401), accepts matching real TLS client certs (200), and keeps non-mTLS PWAs working (200)", async () => {
    const dir = await makeTempDir("astra-p40-mtls-");
    const station = new Station({
      dir,
      port: 0,
      mdns: false,
      passwordCost: 1 << 14,
      localAddresses: () => ["127.0.0.1"],
      onSay: () => true,
      onStop: () => undefined,
    });
    await station.start();
    cleanupCallbacks.push(() => station.stop());
    await trustStation(station);

    const port = Number(new URL(station.addresses()[0] ?? "").port);
    await station.setAccount("captain", "correct horse battery staple");

    // 1. Pair an mTLS-pinned device and a normal non-mTLS PWA device.
    const pairMtls = await stationRequest(port, "POST", "/pair", {
      body: { code: station.beginPairing().code, name: "mTLS Phone" },
    });
    expect(pairMtls.status).toBe(200);
    const mtlsToken = String(pairMtls.json["token"]);
    const mtlsDeviceId = String((pairMtls.json["device"] as { id: string }).id);

    const pairPwa = await stationRequest(port, "POST", "/pair", {
      body: { code: station.beginPairing().code, name: "Browser PWA" },
    });
    expect(pairPwa.status).toBe(200);
    const pwaToken = String(pairPwa.json["token"]);

    const realClientCert = generateSelfSignedCertPem({ commonName: "mTLS Phone" });
    const wrongClientCert = generateSelfSignedCertPem({ commonName: "Wrong Phone" });
    const realPinHex = certPinHex(realClientCert.certPem);

    await station.setDeviceIdentity(mtlsDeviceId, { certSha256: realPinHex });

    // 2. Spoofed x-client-cert-sha256 header WITHOUT a live TLS client cert MUST return 401.
    const spoofedSignIn = await stationRequest(port, "POST", "/sign-in", {
      token: mtlsToken,
      headers: { "x-client-cert-sha256": realPinHex },
      body: { username: "captain", password: "correct horse battery staple" },
    });
    expect(spoofedSignIn.status).toBe(401);

    // 3. Wrong TLS client cert (even with spoofed matching header!) MUST return 401.
    const wrongCertSignIn = await stationRequest(port, "POST", "/sign-in", {
      token: mtlsToken,
      cert: wrongClientCert.certPem,
      key: wrongClientCert.keyPem,
      headers: { "x-client-cert-sha256": realPinHex },
      body: { username: "captain", password: "correct horse battery staple" },
    });
    expect(wrongCertSignIn.status).toBe(401);

    // 4. Matching real TLS client cert succeeds with 200 on /sign-in and /mission.
    const realSignIn = await stationRequest(port, "POST", "/sign-in", {
      token: mtlsToken,
      cert: realClientCert.certPem,
      key: realClientCert.keyPem,
      body: { username: "captain", password: "correct horse battery staple" },
    });
    expect(realSignIn.status).toBe(200);
    const mtlsSession = String(realSignIn.json["session"]);

    const realMission = await stationRequest(port, "GET", "/mission", {
      token: mtlsToken,
      session: mtlsSession,
      cert: realClientCert.certPem,
      key: realClientCert.keyPem,
    });
    expect(realMission.status).toBe(200);

    // Reusing valid bearer + session WITHOUT the real client cert (spoofing header) MUST return 401.
    const spoofedMission = await stationRequest(port, "GET", "/mission", {
      token: mtlsToken,
      session: mtlsSession,
      headers: { "x-client-cert-sha256": realPinHex },
    });
    expect(spoofedMission.status).toBe(401);

    // 5. Non-mTLS paired device (no certSha256 configured) connects seamlessly without a client cert.
    const pwaSignIn = await stationRequest(port, "POST", "/sign-in", {
      token: pwaToken,
      body: { username: "captain", password: "correct horse battery staple" },
    });
    expect(pwaSignIn.status).toBe(200);
    const pwaSession = String(pwaSignIn.json["session"]);

    const pwaMission = await stationRequest(port, "GET", "/mission", {
      token: pwaToken,
      session: pwaSession,
    });
    expect(pwaMission.status).toBe(200);
  });

  it("allows Tailscale IPv6 (fd7a:115c:a1e0::/48), RFC 4193 ULA (fc00::/7), loopback, and private IPv4 while rejecting link-local, multicast, and public addresses", () => {
    for (const allowed of [
      "fd7a:115c:a1e0::1",
      "fd12:3456::1",
      "fc00::1",
      "::1",
      "100.64.0.1",
      "192.168.1.5",
      "10.0.0.1",
      "172.16.0.1",
      "127.0.0.1",
      "::ffff:192.168.1.5",
    ]) {
      expect(isAllowedClient(allowed), `expected allowed: ${allowed}`).toBe(true);
    }

    for (const rejected of [
      "fe80::1",
      "febf::1",
      "fec0::1",
      "ff02::1",
      "2001:4860:4860::8888",
      "2001:db8::1",
      "169.254.1.1",
      "169.254.169.254",
      "::ffff:169.254.169.254",
      "8.8.8.8",
      "::",
    ]) {
      expect(isAllowedClient(rejected), `expected rejected: ${rejected}`).toBe(false);
    }

    // Companion transport classification & tailscaleMesh alignment
    expect(
      classifyCompanionTransport({
        callerAddress: "fd7a:115c:a1e0::1",
        hostHeader: "[fd7a:115c:a1e0::1]:47821",
      }),
    ).toBe("tailscale");

    const validFp = "a".repeat(64);
    expect(isTailscaleIpv6("fd7a:115c:a1e0::1")).toBe(true);
    expect(isPrivateUlaIpv6("fd12:3456::1")).toBe(true);
    expect(isWireGuardPrivateIp("fd12:3456::1")).toBe(true);
    expect(isWireGuardPrivateIp("fe80::1")).toBe(false);
    expect(isWireGuardPrivateIp("ff02::1")).toBe(false);

    expect(
      validatePrivateMeshEndpoint({
        addr: "https://[fd7a:115c:a1e0::1]:47821",
        certFingerprintSha256: validFp,
      }),
    ).toMatchObject({ ok: true, mesh: "tailscale" });
    expect(
      validatePrivateMeshEndpoint({
        addr: "https://[fd12:3456::1]:47821",
        certFingerprintSha256: validFp,
      }),
    ).toMatchObject({ ok: true, mesh: "wireguard" });
    for (const badHost of ["[fe80::1]", "[ff02::1]", "[2001:4860:4860::8888]", "169.254.1.1"]) {
      expect(
        validatePrivateMeshEndpoint({
          addr: `https://${badHost}:47821`,
          certFingerprintSha256: validFp,
        }),
        badHost,
      ).toMatchObject({ ok: false, code: "disallowed-host" });
    }
  });
});

describe("Phase 4.0 H-2: Pre-transmit zero-byte MITM TLS pinning for Federation, PeerSync & SyncPairing", () => {
  it("sendFederationEnvelope transmits 0 application bytes to a raw TLS MITM on pin mismatch and succeeds on matching pin", async () => {
    const mitm12 = await startRawTlsMitmServer({ maxVersion: "TLSv1.2" });
    const mitm13 = await startRawTlsMitmServer();
    const keys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const env = signFederationEnvelope(
      { kind: "availability", status: "free", note: "SENSITIVE_FEDERATION_SECRET_DO_NOT_LEAK" },
      "sender-a",
      "peer-b",
      keys.privateKey,
    );
    const wrongPin12 = mitm12.certPin.startsWith("0")
      ? `1${mitm12.certPin.slice(1)}`
      : `0${mitm12.certPin.slice(1)}`;
    const wrongPin13 = mitm13.certPin.startsWith("0")
      ? `1${mitm13.certPin.slice(1)}`
      : `0${mitm13.certPin.slice(1)}`;

    // TLS 1.2 MITM: full server handshake completes, 0 HTTP bytes transmitted!
    await expect(
      sendFederationEnvelope(
        {
          id: "peer-b",
          name: "MITM Peer 1.2",
          host: "127.0.0.1",
          port: mitm12.port,
          fingerprintSha256: wrongPin12,
          publicKeyPem: keys.publicKey,
          enabled: true,
        },
        env,
      ),
    ).rejects.toThrow(/fingerprint mismatch/i);

    // TLS 1.3 MITM: client aborts inside secureConnect, 0 HTTP bytes transmitted!
    await expect(
      sendFederationEnvelope(
        {
          id: "peer-b",
          name: "MITM Peer 1.3",
          host: "127.0.0.1",
          port: mitm13.port,
          fingerprintSha256: wrongPin13,
          publicKeyPem: keys.publicKey,
          enabled: true,
        },
        env,
      ),
    ).rejects.toThrow(/fingerprint mismatch/i);

    await new Promise((r) => setTimeout(r, 50));
    expect(mitm12.getConnectionCount()).toBe(1);
    expect(mitm12.getHandshakeCount()).toBe(1);
    expect(mitm12.getReceivedBytes()).toBe(0);
    expect(mitm12.getReceivedText()).toBe("");
    expect(mitm13.getConnectionCount()).toBe(1);
    expect(mitm13.getReceivedBytes()).toBe(0);
    expect(mitm13.getReceivedText()).toBe("");

    // Matching pin succeeds over HTTPS and delivers the envelope.
    const goodCert = generateSelfSignedCertPem({ commonName: "Good Fed Peer" });
    const goodPin = certPinHex(goodCert.certPem);
    let receivedBody = "";
    const goodServer = createHttpsServer(
      { cert: goodCert.certPem, key: goodCert.keyPem },
      (req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          receivedBody = Buffer.concat(chunks).toString("utf8");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
      },
    );
    await new Promise<void>((resolve) => goodServer.listen(0, "127.0.0.1", resolve));
    cleanupCallbacks.push(async () => new Promise((r) => goodServer.close(() => r())));
    const goodPort = (goodServer.address() as AddressInfo).port;

    const okRes = await sendFederationEnvelope(
      {
        id: "peer-b",
        name: "Good Peer",
        host: "127.0.0.1",
        port: goodPort,
        fingerprintSha256: goodPin,
        publicKeyPem: keys.publicKey,
        enabled: true,
      },
      env,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.body["ok"]).toBe(true);
    expect(receivedBody).toContain("SENSITIVE_FEDERATION_SECRET_DO_NOT_LEAK");
  });

  it("syncWithLanPeer transmits 0 bytes to a TLS MITM, merges cleanly over pinned HTTPS, never downgrades https:// to HTTP, and rejects non-loopback http://", async () => {
    const secret = randomBytes(32);
    const kpA = generatePeerKeypair("node-a");
    const kpB = generatePeerKeypair("node-b");
    const trusted = { [kpA.nodeId]: kpA.publicKeyPem, [kpB.nodeId]: kpB.publicKeyPem };

    const engineA = new PeerStateSyncEngine({
      nodeId: kpA.nodeId,
      sharedSecret: secret,
      privateKeyPem: kpA.privateKeyPem,
      publicKeyPem: kpA.publicKeyPem,
      trustedPeers: trusted,
    });
    const engineB = new PeerStateSyncEngine({
      nodeId: kpB.nodeId,
      sharedSecret: secret,
      privateKeyPem: kpB.privateKeyPem,
      publicKeyPem: kpB.publicKeyPem,
      trustedPeers: trusted,
    });
    engineA.put("note", "sync", "FROM_A_CONFIDENTIAL");
    engineB.put("reply", "sync", "FROM_B_CONFIDENTIAL");

    // 1. Raw TLS MITM (TLS 1.2 + TLS 1.3) receives 0 application bytes on pin mismatch.
    const mitm = await startRawTlsMitmServer({ maxVersion: "TLSv1.2" });
    const mitm13 = await startRawTlsMitmServer();
    const wrongPin = mitm.certPin.startsWith("a") ? `b${mitm.certPin.slice(1)}` : `a${mitm.certPin.slice(1)}`;
    const wrongPin13 = mitm13.certPin.startsWith("a")
      ? `b${mitm13.certPin.slice(1)}`
      : `a${mitm13.certPin.slice(1)}`;
    await expect(
      syncWithLanPeer({
        engine: engineA,
        protocol: "https:",
        host: "127.0.0.1",
        port: mitm.port,
        tlsCertSha256: wrongPin,
      }),
    ).rejects.toThrow(/TLS fingerprint mismatch/i);
    await expect(
      syncWithLanPeer({
        engine: engineA,
        protocol: "https:",
        host: "127.0.0.1",
        port: mitm13.port,
        tlsCertSha256: wrongPin13,
      }),
    ).rejects.toThrow(/TLS fingerprint mismatch/i);

    await new Promise((r) => setTimeout(r, 50));
    expect(mitm.getConnectionCount()).toBe(1);
    expect(mitm.getHandshakeCount()).toBe(1);
    expect(mitm.getReceivedBytes()).toBe(0);
    expect(mitm.getReceivedText()).toBe("");
    expect(mitm13.getConnectionCount()).toBe(1);
    expect(mitm13.getReceivedBytes()).toBe(0);
    expect(mitm13.getReceivedText()).toBe("");

    // 2. Pinned HTTPS server succeeds and merges CRDT state both ways.
    const tlsCert = generateSelfSignedCertPem({ commonName: "Peer B Sync" });
    const tlsPin = certPinHex(tlsCert.certPem);
    const httpsServer = createHttpsServer({ cert: tlsCert.certPem, key: tlsCert.keyPem }, (req, res) => {
      void engineB.handleHttpRequest(req, res);
    });
    await new Promise<void>((resolve) => httpsServer.listen(0, "127.0.0.1", resolve));
    cleanupCallbacks.push(async () => new Promise((r) => httpsServer.close(() => r())));
    const httpsPort = (httpsServer.address() as AddressInfo).port;

    const synced = await syncWithLanPeer({
      engine: engineA,
      protocol: "https:",
      host: "127.0.0.1",
      port: httpsPort,
      tlsCertSha256: tlsPin,
    });
    expect(synced.ok).toBe(true);
    expect(engineA.get("sync", "reply")?.value).toBe("FROM_B_CONFIDENTIAL");
    expect(engineB.get("sync", "note")?.value).toBe("FROM_A_CONFIDENTIAL");

    // 3. https:// NEVER downgrades to plaintext HTTP (even against a listening plaintext server).
    let plainHttpRequests = 0;
    const plainServer = createHttpServer((_req, res) => {
      plainHttpRequests += 1;
      res.writeHead(200);
      res.end("{}");
    });
    await new Promise<void>((resolve) => plainServer.listen(0, "127.0.0.1", resolve));
    cleanupCallbacks.push(async () => new Promise((r) => plainServer.close(() => r())));
    const plainPort = (plainServer.address() as AddressInfo).port;

    await expect(
      syncWithLanPeer({
        engine: engineA,
        protocol: "https:",
        host: "127.0.0.1",
        port: plainPort,
        tlsCertSha256: tlsPin,
      }),
    ).rejects.toThrow();
    expect(plainHttpRequests).toBe(0);

    // 4. Unpinned https:// and non-loopback plaintext http:// fail closed.
    await expect(
      syncWithLanPeer({ engine: engineA, protocol: "https:", host: "127.0.0.1", port: httpsPort }),
    ).rejects.toThrow(/fingerprint pin/i);
    await expect(
      syncWithLanPeer({ engine: engineA, protocol: "http:", host: "192.168.1.50", port: 47825 }),
    ).rejects.toThrow(/non-loopback/i);
    await expect(
      syncWithLanPeer({ engine: engineA, protocol: "http:", host: "100.64.0.5", port: 47825 }),
    ).rejects.toThrow(/non-loopback/i);
    await expect(
      syncWithLanPeer({ engine: engineA, host: "192.168.1.50", port: 47825 }),
    ).rejects.toThrow(/fingerprint pin/i);

    expect(parseSyncEndpointTarget("http://192.168.1.50:47825")).toMatchObject({
      ok: false,
      code: "insecure-non-loopback-http",
    });
    expect(parseSyncEndpointTarget("https://192.168.1.50:47825")).toMatchObject({
      ok: false,
      code: "missing-or-invalid-tls-pin",
    });
  });

  it("syncWithLanPeer has TLS verify every round: a certificate exchanged after the first look, one that is out of date, and a name that leads off the LAN get 0 bytes", async () => {
    const keys = generatePeerKeypair("node-a");
    const engine = new PeerStateSyncEngine({
      nodeId: keys.nodeId,
      sharedSecret: randomBytes(32),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
      trustedPeers: { [keys.nodeId]: keys.publicKeyPem },
    });
    engine.put("note", "sync", "FROM_A_CONFIDENTIAL");
    const pinned = generateSelfSignedCertPem({ commonName: "Peer" });
    const other = generateSelfSignedCertPem({ commonName: "Peer" });

    // The pinned certificate is shown to the first look only, another one to the request.
    for (const maxVersion of ["TLSv1.2", "TLSv1.3"] as const) {
      let connections = 0;
      let received = 0;
      const server = createTlsServer(
        { cert: pinned.certPem, key: pinned.keyPem, minVersion: "TLSv1.2", maxVersion },
        (socket) => {
          socket.on("data", (chunk: Buffer) => (received += chunk.byteLength));
          socket.on("error", () => undefined);
        },
      );
      server.on("tlsClientError", () => undefined);
      server.prependListener("connection", () => {
        connections += 1;
        if (connections === 2) {
          server.setSecureContext({ cert: other.certPem, key: other.keyPem, minVersion: "TLSv1.2", maxVersion });
        }
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      cleanupCallbacks.push(async () => new Promise((r) => server.close(() => r())));
      await expect(
        syncWithLanPeer({
          engine,
          protocol: "https:",
          host: "127.0.0.1",
          port: (server.address() as AddressInfo).port,
          tlsCertSha256: certPinHex(pinned.certPem),
        }),
      ).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
      await new Promise((r) => setTimeout(r, 50));
      expect({ connections, received }).toEqual({ connections: 2, received: 0 });
    }

    // The right certificate, on a day it is not good for.
    const peer = await startRawTlsMitmServer();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 365 * 86_400_000);
    try {
      await expect(
        syncWithLanPeer({
          engine,
          protocol: "https:",
          host: "127.0.0.1",
          port: peer.port,
          tlsCertSha256: peer.certPin,
        }),
      ).rejects.toThrow(/clock is outside of/);
    } finally {
      clock.mockRestore();
    }
    expect(peer.getConnectionCount()).toBe(1);
    expect(peer.getReceivedBytes()).toBe(0);
  });

  it("shownCertificate reads a certificate without trusting it or sending anything, and trustOnly accepts that one alone", async () => {
    const server = await startRawTlsMitmServer({ maxVersion: "TLSv1.2" });
    const at = { host: "127.0.0.1", port: server.port, timeoutMs: 5_000 };
    const shown = await shownCertificate(at);
    expect(createHash("sha256").update(shown?.raw ?? "").digest("hex")).toBe(server.certPin);
    await expect(
      shownCertificate({ ...at, refuseAddress: (address) => new Error(`not ${address}`) }),
    ).rejects.toThrow("not 127.0.0.1");
    await expect(
      shownCertificate({ ...at, host: "localhost", refuseAddress: () => new Error("not there") }),
    ).rejects.toThrow("not there");
    // The refused name was never called: only the first two connections came.
    expect(server.getConnectionCount()).toBe(2);
    expect(server.getReceivedBytes()).toBe(0);

    // Nobody answers, and one that takes the call and never speaks TLS.
    const silent = createNetServer((socket) => socket.on("error", () => undefined).resume());
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const silentPort = (silent.address() as AddressInfo).port;
    await expect(shownCertificate({ ...at, port: silentPort, timeoutMs: 100 })).rejects.toThrow(/timed out/);
    await new Promise<void>((resolve) => silent.close(() => resolve()));
    await expect(shownCertificate({ ...at, port: silentPort })).rejects.toMatchObject({ code: "ECONNREFUSED" });

    const one = new X509Certificate(generateSelfSignedCertPem({ commonName: "same name" }).certPem);
    const two = new X509Certificate(generateSelfSignedCertPem({ commonName: "same name" }).certPem);
    const trust = trustOnly(one);
    const judged = (raw: Buffer) => trust.checkServerIdentity("127.0.0.1", { raw } as PeerCertificate);
    expect(judged(one.raw)).toBeUndefined();
    expect(judged(two.raw)).toBeInstanceOf(Error);
    expect(judged(Buffer.alloc(0))).toBeInstanceOf(Error);
  });

  it("SyncPairing postSyncJson & startJoin transmit 0 bytes to a TLS MITM, pair over pinned HTTPS, never downgrade https://, and reject non-loopback http://", async () => {
    // 1. Raw TLS MITM receives 0 application bytes on pin mismatch for postSyncJson.
    const mitm = await startRawTlsMitmServer({ maxVersion: "TLSv1.2" });
    const wrongPin = mitm.certPin.startsWith("c") ? `d${mitm.certPin.slice(1)}` : `c${mitm.certPin.slice(1)}`;

    await expect(
      postSyncJson(
        `https://127.0.0.1:${mitm.port}`,
        "/sync/pair",
        { secret: "PAIRING_PAYLOAD_MUST_NOT_LEAK" },
        5_000,
        wrongPin,
      ),
    ).rejects.toThrow(/TLS fingerprint mismatch/i);

    await new Promise((r) => setTimeout(r, 50));
    expect(mitm.getConnectionCount()).toBe(1);
    expect(mitm.getHandshakeCount()).toBe(1);
    expect(mitm.getReceivedBytes()).toBe(0);
    expect(mitm.getReceivedText()).toBe("");

    // 2. Non-loopback plaintext http:// and unpinned https:// fail closed.
    expect(normalizeSyncEndpoint("http://192.168.1.50:47825")).toBeNull();
    expect(normalizeSyncEndpoint("http://100.64.0.5:47825")).toBeNull();
    expect(normalizeSyncEndpoint("https://192.168.1.50:47825")).toBeNull();
    expect(normalizeSyncEndpoint(`https://192.168.1.50:47825#pin=${wrongPin}`)).toBe(
      `https://192.168.1.50:47825#pin=${wrongPin}`,
    );
    await expect(
      postSyncJson("http://192.168.1.50:47825", "/sync/pair", { ok: true }, 2_000),
    ).rejects.toThrow(/non-loopback/i);
    await expect(
      postSyncJson("https://192.168.1.50:47825", "/sync/pair", { ok: true }, 2_000),
    ).rejects.toThrow(/fingerprint pin/i);

    // 3. https:// NEVER downgrades to plaintext HTTP.
    let plainHits = 0;
    const plainServer = createHttpServer((_req, res) => {
      plainHits += 1;
      res.writeHead(200);
      res.end("{}");
    });
    await new Promise<void>((resolve) => plainServer.listen(0, "127.0.0.1", resolve));
    cleanupCallbacks.push(async () => new Promise((r) => plainServer.close(() => r())));
    const plainPort = (plainServer.address() as AddressInfo).port;
    await expect(
      postSyncJson(`https://127.0.0.1:${plainPort}`, "/sync/pair", { ok: true }, 2_000, wrongPin),
    ).rejects.toThrow();
    expect(plainHits).toBe(0);

    // 4. Full SyncPairing.join() over pinned HTTPS succeeds and persists #pin= for subsequent pinned sync!
    const ws = await makeTempDir("astra-p40-https-pair-ws-");
    const dirA = await makeTempDir("astra-p40-https-pair-a-");
    const dirB = await makeTempDir("astra-p40-https-pair-b-");
    const cfgA = new ConfigStore(join(dirA, "config.json"));
    const cfgB = new ConfigStore(join(dirB, "config.json"));
    const daemonA = new AstraDaemon({
      dataDirOverride: dirA,
      workspaceDirOverride: ws,
      config: cfgA,
      encryptionPassphrase: "p40-https-pair-a",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    const daemonB = new AstraDaemon({
      dataDirOverride: dirB,
      workspaceDirOverride: ws,
      config: cfgB,
      encryptionPassphrase: "p40-https-pair-b",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemonA.start();
    cleanupCallbacks.push(() => daemonA.stop());
    await daemonB.start();
    cleanupCallbacks.push(() => daemonB.stop());

    // Turn on A's sync listener briefly so sync.pairBegin has a listener URL, then serve A's pairing+engine over HTTPS.
    await cfgA.update({
      listeners: {
        ...cfgA.value.listeners,
        sync: { enabled: true, lanOptIn: false, host: "127.0.0.1", port: 0 },
      },
    });
    await daemonA.syncListenersFromConfig();
    const { engine: engA, bridge: bridgeA } = daemonA.ensureSyncSubsystem();
    const pairingA = daemonA.getSyncPairing();

    const tlsCert = generateSelfSignedCertPem({ commonName: "Daemon A Sync TLS" });
    const tlsPin = certPinHex(tlsCert.certPem);
    const httpsSyncServer = createHttpsServer({ cert: tlsCert.certPem, key: tlsCert.keyPem }, (req, res) => {
      const handled =
        req.url === "/sync/pair" || req.url === "/sync/pair/confirm"
          ? pairingA.handleHttp(req, res)
          : engA.handleHttpRequest(req, res, {
              beforeExport: async () => {
                await bridgeA.pushLocalChanges();
              },
              onMerged: async (_applied, senderNodeId) => {
                await bridgeA.applyRemoteChanges();
                daemonA.noteSyncPeerMerged(senderNodeId);
              },
            });
      void handled.catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    await new Promise<void>((resolve) => httpsSyncServer.listen(0, "127.0.0.1", resolve));
    cleanupCallbacks.push(async () => new Promise((r) => httpsSyncServer.close(() => r())));
    const httpsPort = (httpsSyncServer.address() as AddressInfo).port;

    const begun = await rpc<PairingCodeInfo>(daemonA, "sync.pairBegin");

    // Joining MITM via SyncPairing.startJoin sends 0 application bytes.
    await expect(
      rpc(daemonB, "sync.pairJoin", {
        endpoint: `https://127.0.0.1:${mitm.port}`,
        code: begun.code,
        tlsCertSha256: wrongPin,
      }),
    ).rejects.toThrow(/TLS fingerprint mismatch/i);
    await new Promise((r) => setTimeout(r, 50));
    expect(mitm.getReceivedBytes()).toBe(0);

    // Joining Daemon A's HTTPS listener with matching TLS pin succeeds!
    const joined = await rpc<PairedDeviceInfo>(daemonB, "sync.pairJoin", {
      endpoint: `https://127.0.0.1:${httpsPort}`,
      code: begun.code,
      label: "HTTPS Laptop",
      tlsCertSha256: tlsPin,
    });
    expect(joined.nodeId).toBe(begun.nodeId);
    expect(cfgB.value.wave2.lanPeers[0]?.endpoint).toBe(`https://127.0.0.1:${httpsPort}#pin=${tlsPin}`);

    // Now sync over pinned HTTPS via sync.run!
    const savedOnA = await daemonA.getMemoryStore()?.save({
      kind: "fact",
      text: "Synced cleanly over pinned TLS HTTPS",
      provenanceClass: "owner_direct",
    });
    const runRes = await rpc<{ syncedPeers: number; errors: string[] }>(daemonB, "sync.run");
    expect(runRes.errors).toEqual([]);
    expect(runRes.syncedPeers).toBe(1);
    expect(daemonB.getMemoryStore()?.get(savedOnA?.memory.id ?? "")?.text).toBe(
      "Synced cleanly over pinned TLS HTTPS",
    );
  }, 60_000);

  it("runSyncNow() lazy-initializes syncEngine before checking isPeerTrusted() immediately after daemon restart", async () => {
    const ws = await makeTempDir("astra-p40-lazy-ws-");
    const dirA = await makeTempDir("astra-p40-lazy-a-");
    const dirB = await makeTempDir("astra-p40-lazy-b-");

    const startDevice = async (dir: string, pass: string): Promise<{ daemon: AstraDaemon; cfg: ConfigStore }> => {
      const cfg = new ConfigStore(join(dir, "config.json"));
      const daemon = new AstraDaemon({
        dataDirOverride: dir,
        workspaceDirOverride: ws,
        config: cfg,
        encryptionPassphrase: pass,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      await daemon.start();
      cleanupCallbacks.push(() => daemon.stop());
      return { daemon, cfg };
    };

    const devA = await startDevice(dirA, "lazy-pass-a");
    const devB1 = await startDevice(dirB, "lazy-pass-b");

    await devA.cfg.update({
      listeners: {
        ...devA.cfg.value.listeners,
        sync: { enabled: true, lanOptIn: false, host: "127.0.0.1", port: 0 },
      },
    });
    await devA.daemon.syncListenersFromConfig();

    const begun = await rpc<PairingCodeInfo>(devA.daemon, "sync.pairBegin");
    await rpc<PairedDeviceInfo>(devB1.daemon, "sync.pairJoin", {
      endpoint: begun.endpoint,
      code: begun.code,
      label: "Restarting Laptop",
    });

    // Save a fresh memory on A, then restart B and create a fresh lazy-uninitialized
    // SyncConnectorsController (syncEngine === null) pointing at B's persisted stores/config.
    const freshMemory = await devA.daemon.getMemoryStore()?.save({
      kind: "fact",
      text: "Must sync immediately on first runSyncNow after restart",
      provenanceClass: "owner_direct",
    });
    await devB1.daemon.stop();

    const devB2 = await startDevice(dirB, "lazy-pass-b");
    const lazyController = createSyncConnectorsHandlers({
      config: devB2.cfg,
      dataPath: dirB,
      getWorkspaceDir: () => ws,
      getStore: () => devB2.daemon.getStore(),
      getMemoryStore: () => devB2.daemon.getMemoryStore(),
      getEncryptedStore: () => devB2.daemon.getStore()?.getEncryptedStore() ?? null,
      getEpisodicGraph: () => devB2.daemon.getEpisodicGraph(),
      getBrain: () => null,
      getEngine: () => null,
      getRecall: () => null,
      getGameWatch: () => null,
      getPlatformAdapter: () => null,
      getConnectorManager: () => null,
      getScreenTimeline: () => null,
      getMemoryDreamer: () => null,
      getSkillLoader: () => null,
      getImportedSkillRecord: () => null,
      getListenersStatus: () => devB2.daemon.getListenersStatus(),
      getStopSignal: () => new AbortController().signal,
      getLastTurnEndedAtMs: () => 0,
      syncDreamingTimer: () => undefined,
    });
    expect(lazyController.getSyncEngine()).toBeNull();
    expect(lazyController.getSyncStatus().initialized).toBe(false);

    // Calling runSyncNow() while syncEngine is still null MUST initialize syncEngine
    // BEFORE checking isPeerTrusted() and sync without returning "No paired devices"!
    const res = await lazyController.runSyncNow();
    expect(res.errors).toEqual([]);
    expect(res.syncedPeers).toBe(1);
    expect(lazyController.getSyncEngine()).not.toBeNull();
    expect(lazyController.getSyncStatus().initialized).toBe(true);
    expect(devB2.daemon.getMemoryStore()?.get(freshMemory?.memory.id ?? "")?.text).toBe(
      "Must sync immediately on first runSyncNow after restart",
    );
  }, 60_000);
});
