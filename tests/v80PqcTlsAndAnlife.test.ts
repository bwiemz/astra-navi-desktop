import { generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import {
  connect as tcpConnect,
  createServer as createTcpServer,
  type AddressInfo,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  connect as tlsConnect,
  createServer as createTlsServer,
  type TLSSocket,
} from "node:tls";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { A2aTransport } from "../src/core/a2aTransport.ts";
import {
  ANLIFE_PQC_HYBRID_CIPHER_SUITE,
  ANLIFE_SCHEMA_VERSION,
  ML_KEM_768_CIPHERTEXT_BYTES,
  exportAnlifeBundle,
  generateAnlifeHybridKeyPair,
  importAnlifeBundle,
  verifyAnlifeBundle,
} from "../src/core/anlifeBundle.ts";
import {
  connectPinnedTlsSocket,
  pinnedHttpsRequest,
} from "../src/core/connectors/connectorTransport.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ErasureReceiptStore } from "../src/core/erasureCascade.ts";
import { sendPinnedMtlsClusterFrame } from "../src/core/homeClusterFabric.ts";
import { startPrimaCppRingNodeServer } from "./helpers/clusterTestPeers.ts";
import {
  recoverEncryptedStoreAccess,
  splitRecoveryKeyToSlip39Shards,
} from "../src/core/keyRecovery.ts";
import { certDerSha256, PairMtlsClient, startPairMtlsServer } from "../src/core/lanOffload.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { MEMORY_OS_SEALED_FILE, MemoryOsStore } from "../src/core/memoryOs.ts";
import {
  PQC_TLS_CLIENT_HELLO_MIN_EXPECTED_BYTES,
  PQC_TLS_HYBRID_GROUP,
  PQC_TLS_MIN_VERSION,
  assertPqcTlsHandshake,
  buildPqcTlsClientOptions,
  getPqcTlsRuntimeCapabilities,
  inspectPqcTlsSocket,
  runPqcClientHelloDiagnostic,
} from "../src/core/pqcTls.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import {
  Slip39Error,
  combineSlip39Shares,
  fingerprintMasterSecret,
  generateSlip39Shares,
  gf256Interpolate,
  parseSlip39Mnemonic,
  verifySlip39Mnemonic,
} from "../src/core/slip39Recovery.ts";
import { SLIP39_WORDLIST } from "../src/core/slip39Wordlist.ts";
import { Station } from "../src/core/station.ts";
import { testLimit } from "./helpers/testLimit.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
  }
});

function makeCert(cn: string): { certPem: string; keyPem: string; sha256: string } {
  const { certPem, keyPem } = generateSelfSignedCertPem({
    commonName: cn,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  return { certPem, keyPem, sha256: certDerSha256(new X509Certificate(certPem).raw) };
}

function genEd25519() {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

/**
 * Transparent loopback TCP wire-sniffer capturing the raw TLS ClientHello bytes
 * transmitted by a live client toward a live server.
 */
async function startClientHelloSniffer(upstreamPort: number): Promise<{
  port: number;
  getClientHelloBytes: () => Buffer;
  close: () => Promise<void>;
}> {
  let captured = Buffer.alloc(0);
  const sockets = new Set<Socket>();
  const server = createTcpServer((clientSock) => {
    sockets.add(clientSock);
    clientSock.once("close", () => sockets.delete(clientSock));
    const upstream = tcpConnect(upstreamPort, "127.0.0.1");
    sockets.add(upstream);
    upstream.once("close", () => sockets.delete(upstream));
    let first = true;
    clientSock.on("data", (chunk: Buffer) => {
      if (first) {
        captured = Buffer.from(chunk);
        first = false;
      }
      if (!upstream.destroyed) upstream.write(chunk);
    });
    upstream.on("data", (chunk: Buffer) => {
      if (!clientSock.destroyed) clientSock.write(chunk);
    });
    clientSock.on("error", () => upstream.destroy());
    upstream.on("error", () => clientSock.destroy());
    clientSock.on("end", () => upstream.end());
    upstream.on("end", () => clientSock.end());
  });
  server.unref();
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rej);
      res();
    });
  });
  return {
    port: (server.address() as AddressInfo).port,
    getClientHelloBytes: () => captured,
    close: async () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe("Phase v8.0 Track 1 — Hybrid PQC TLS 1.3 (X25519MLKEM768), Hybrid .anlife v2 & Two-Level SLIP-0039", () => {
  it(
    "1. live wire capture proves X25519MLKEM768 TLS 1.3 (1,300+ B ClientHello) across Station, HomeCluster, A2A, PAIR LAN offload, and fragmented diagnostic",
    async () => {
      const caps = getPqcTlsRuntimeCapabilities();
      expect(caps.tlsHybridGroupSupported).toBe(true);
      expect(caps.fips203MlKem768Supported).toBe(true);
      expect(caps.requiredGroup).toBe(PQC_TLS_HYBRID_GROUP);
      expect(caps.minVersion).toBe(PQC_TLS_MIN_VERSION);

      // (a) Live fragmented ClientHello middlebox diagnostic (2+ segments)
      const diag = await runPqcClientHelloDiagnostic({ segmentSizeBytes: 650, segmentDelayMs: 1 });
      expect(diag.ok, diag.guidance).toBe(true);
      expect(diag.negotiatedProtocol).toBe("TLSv1.3");
      expect(diag.negotiatedGroup).toBe("X25519MLKEM768");
      expect(diag.tlsRecordType).toBe(0x16);
      expect(diag.clientHelloBytes).toBeGreaterThanOrEqual(PQC_TLS_CLIENT_HELLO_MIN_EXPECTED_BYTES);
      expect(diag.clientHelloBytes).toBeGreaterThanOrEqual(1_300);
      expect(diag.segmentsSent).toBeGreaterThanOrEqual(2);
      expect(diag.fragmentedTraversalOk).toBe(true);
      expect(diag.classicalDowngradeRejected).toBe(true);

      // (b) Live Station wire capture
      const root = await mkdtemp(join(tmpdir(), "astra-v80-wire-"));
      tempDirs.push(root);
      const stationDir = join(root, "station");
      const stationCert = makeCert("station-pqc.local");
      const station = new Station({
        dir: stationDir,
        port: 0,
        onSay: () => true,
        onStop: () => undefined,
        passwordCost: 1 << 14,
        localAddresses: () => ["127.0.0.1"],
        makeCertificate: async (targetDir) => {
          await writeFile(join(targetDir, "cert.pem"), stationCert.certPem, "utf8");
          await writeFile(join(targetDir, "key.pem"), stationCert.keyPem, "utf8");
        },
      });
      await station.start();
      cleanups.push(() => station.stop());

      const stationSniff = await startClientHelloSniffer(station.port);
      cleanups.push(() => stationSniff.close());

      const stationResp = await new Promise<{ status: number; proto: string | null; group: string | null }>(
        (resolveReq, rejectReq) => {
          const req = httpsRequest(
            {
              host: "127.0.0.1",
              port: stationSniff.port,
              path: "/",
              method: "GET",
              rejectUnauthorized: false,
              agent: false,
              ...buildPqcTlsClientOptions(),
            },
            (res) => {
              const tlsSock = res.socket as TLSSocket;
              const info = assertPqcTlsHandshake(tlsSock, { role: "client", context: "Station test" });
              res.resume();
              res.on("end", () =>
                resolveReq({ status: res.statusCode ?? 0, proto: info.protocol, group: info.groupName }),
              );
            },
          );
          req.on("error", rejectReq);
          req.end();
        },
      );
      expect(stationResp.status).toBe(200);
      expect(stationResp.proto).toBe("TLSv1.3");
      expect(stationResp.group).toBe("X25519MLKEM768");
      const stationHello = stationSniff.getClientHelloBytes();
      expect(stationHello[0]).toBe(0x16);
      expect(stationHello.length).toBeGreaterThanOrEqual(1_300);

      // (c) Live HomeCluster Fabric mTLS wire capture
      const hcClientCert = makeCert("hc-client");
      const hcServerCert = makeCert("hc-server");
      const ringNode = await startPrimaCppRingNodeServer({
        nodeId: "hc-pqc-1",
        host: "127.0.0.1",
        layerRange: [0, 31],
        vramFreeMb: 16_000,
        serverCertPem: hcServerCert.certPem,
        serverKeyPem: hcServerCert.keyPem,
        allowedClientCertSha256: [hcClientCert.sha256],
      });
      cleanups.push(() => ringNode.close());
      const hcSniff = await startClientHelloSniffer(ringNode.port);
      cleanups.push(() => hcSniff.close());

      const hcRes = await sendPinnedMtlsClusterFrame({
        profile: "prima_cpp_lan",
        host: "127.0.0.1",
        port: hcSniff.port,
        expectedServerCertSha256: hcServerCert.sha256,
        credentials: { clientCertPem: hcClientCert.certPem, clientKeyPem: hcClientCert.keyPem },
        payload: { type: "health_probe" },
        peerId: "hc-pqc-1",
      });
      expect(hcRes.response["type"]).toBe("health_ok");
      expect(hcRes.serverCertSha256).toBe(hcServerCert.sha256);
      const hcHello = hcSniff.getClientHelloBytes();
      expect(hcHello[0]).toBe(0x16);
      expect(hcHello.length).toBeGreaterThanOrEqual(1_300);

      // (d) Live A2A mTLS wire capture
      const a2aEdA = genEd25519();
      const a2aEdB = genEd25519();
      const a2aCertA = makeCert("a2a-peer-a");
      const a2aCertB = makeCert("a2a-peer-b");
      const tokenA = generateListenerToken();
      const tokenB = generateListenerToken();
      let receivedCount = 0;

      const peerB = new A2aTransport({
        nodeId: "peer-b",
        privateKeyPem: a2aEdB.privateKey,
        publicKeyPem: a2aEdB.publicKey,
        host: "127.0.0.1",
        port: 0,
        bearerToken: tokenB,
        tls: { certPem: a2aCertB.certPem, keyPem: a2aCertB.keyPem },
        allowedClientCertSha256: [a2aCertA.sha256],
        onMessage: () => {
          receivedCount += 1;
          return { ok: true, status: 200, body: { accepted: true } };
        },
      });
      peerB.addTrustedPeer("peer-a", a2aEdA.publicKey, a2aCertA.sha256, tokenA);
      const startedB = await peerB.start();
      cleanups.push(() => peerB.close());

      const a2aSniff = await startClientHelloSniffer(startedB.port);
      cleanups.push(() => a2aSniff.close());

      const peerA = new A2aTransport({
        nodeId: "peer-a",
        privateKeyPem: a2aEdA.privateKey,
        publicKeyPem: a2aEdA.publicKey,
        bearerToken: tokenA,
        pinnedPeersOnly: true,
        tls: { certPem: a2aCertA.certPem, keyPem: a2aCertA.keyPem },
      });
      peerA.addTrustedPeer("peer-b", a2aEdB.publicKey, a2aCertB.sha256, tokenB);

      const sendRes = await peerA.send(`https://127.0.0.1:${a2aSniff.port}/a2a`, {
        targetPeerId: "peer-b",
        skillId: "status.ping",
        payload: { hello: "pqc" },
      });
      expect(sendRes.ok, JSON.stringify(sendRes)).toBe(true);
      expect(receivedCount).toBe(1);
      const a2aHello = a2aSniff.getClientHelloBytes();
      expect(a2aHello[0]).toBe(0x16);
      expect(a2aHello.length).toBeGreaterThanOrEqual(1_300);

      // (e) Live PAIR LAN offload wire capture
      const pairClientCert = makeCert("pair-client");
      const pairServerCert = makeCert("pair-server");
      const pairSrv = await startPairMtlsServer({
        host: "127.0.0.1",
        serverCertPem: pairServerCert.certPem,
        serverKeyPem: pairServerCert.keyPem,
        allowedClientCertSha256: [pairClientCert.sha256],
        models: ["qwen3.5-9b"],
        onChatCompletion: async () => "ok",
      });
      cleanups.push(() => pairSrv.close());
      const pairSniff = await startClientHelloSniffer(pairSrv.port);
      cleanups.push(() => pairSniff.close());

      const pairClient = new PairMtlsClient({
        clientCertPem: pairClientCert.certPem,
        clientKeyPem: pairClientCert.keyPem,
        expectedServerCertSha256: pairServerCert.sha256,
      });
      const probe = await pairClient.probePeer({
        address: "127.0.0.1",
        port: pairSniff.port,
        certFingerprintSha256: pairServerCert.sha256,
      });
      expect(probe.ok).toBe(true);
      expect(pairSniff.getClientHelloBytes().length).toBeGreaterThanOrEqual(1_300);
    },
    testLimit(30_000),
  );

  it(
    "2. fails closed with 0 application bytes on classical-only X25519 / P-256 / TLSv1.2 downgrades across Station, HomeCluster, A2A, PAIR LAN, and Connectors",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "astra-v80-downgrade-"));
      tempDirs.push(root);

      // (a) Default Station accepts BOTH X25519MLKEM768 and classical TLS 1.3 (X25519 / P-256)
      // phone/browser clients while rejecting TLSv1.2; opt-in strictPqcOnly Station rejects classical too!
      const stationCert = makeCert("station-reject.local");
      const station = new Station({
        dir: join(root, "station"),
        port: 0,
        onSay: () => true,
        onStop: () => undefined,
        passwordCost: 1 << 14,
        localAddresses: () => ["127.0.0.1"],
        makeCertificate: async (targetDir) => {
          await writeFile(join(targetDir, "cert.pem"), stationCert.certPem, "utf8");
          await writeFile(join(targetDir, "key.pem"), stationCert.keyPem, "utf8");
        },
      });
      await station.start();
      cleanups.push(() => station.stop());

      // Default Station MUST allow classical TLS 1.3 phone/browser clients (X25519 & P-256)
      for (const compatCurve of ["X25519", "P-256"]) {
        const res = await new Promise<{ proto: string | null }>((resolveConn, rejectConn) => {
          const s = tlsConnect({
            host: "127.0.0.1",
            port: station.port,
            minVersion: "TLSv1.3",
            ecdhCurve: compatCurve,
            rejectUnauthorized: false,
          });
          s.once("secureConnect", () => {
            const proto = s.getProtocol();
            s.destroy();
            resolveConn({ proto });
          });
          s.once("error", rejectConn);
        });
        expect(res.proto).toBe("TLSv1.3");
      }
      // Default Station MUST STILL reject TLSv1.2 fail-closed
      await expect(
        new Promise<void>((resolveConn, rejectConn) => {
          const s = tlsConnect({
            host: "127.0.0.1",
            port: station.port,
            rejectUnauthorized: false,
            minVersion: "TLSv1.2",
            maxVersion: "TLSv1.2",
            ecdhCurve: "X25519",
          });
          s.once("secureConnect", () => {
            s.destroy();
            resolveConn();
          });
          s.once("error", rejectConn);
        }),
      ).rejects.toThrow();

      // Opt-in strictPqcOnly: true Station MUST reject classical-only X25519 / P-256 / TLSv1.2
      const strictStation = new Station({
        dir: join(root, "station-strict"),
        port: 0,
        strictPqcOnly: true,
        onSay: () => true,
        onStop: () => undefined,
        passwordCost: 1 << 14,
        localAddresses: () => ["127.0.0.1"],
        makeCertificate: async (targetDir) => {
          await writeFile(join(targetDir, "cert.pem"), stationCert.certPem, "utf8");
          await writeFile(join(targetDir, "key.pem"), stationCert.keyPem, "utf8");
        },
      });
      await strictStation.start();
      cleanups.push(() => strictStation.stop());

      for (const badOpts of [
        { minVersion: "TLSv1.3" as const, ecdhCurve: "X25519" },
        { minVersion: "TLSv1.3" as const, ecdhCurve: "P-256" },
        { minVersion: "TLSv1.2" as const, maxVersion: "TLSv1.2" as const, ecdhCurve: "X25519" },
      ]) {
        await expect(
          new Promise<void>((resolveConn, rejectConn) => {
            const s = tlsConnect({
              host: "127.0.0.1",
              port: strictStation.port,
              rejectUnauthorized: false,
              ...badOpts,
            });
            s.once("secureConnect", () => {
              s.destroy();
              resolveConn();
            });
            s.once("error", rejectConn);
          }),
        ).rejects.toThrow();
      }

      // (b) HomeCluster server rejects classical clients (0 app bytes received) AND HomeCluster client rejects classical server (0 app bytes sent)
      const clientCert = makeCert("hc-client-down");
      const serverCert = makeCert("hc-server-down");
      const ringNode = await startPrimaCppRingNodeServer({
        nodeId: "hc-pqc-only",
        host: "127.0.0.1",
        layerRange: [0, 15],
        vramFreeMb: 8_000,
        serverCertPem: serverCert.certPem,
        serverKeyPem: serverCert.keyPem,
        allowedClientCertSha256: [clientCert.sha256],
      });
      cleanups.push(() => ringNode.close());

      await expect(
        new Promise<void>((res, rej) => {
          const s = tlsConnect({
            host: "127.0.0.1",
            port: ringNode.port,
            cert: clientCert.certPem,
            key: clientCert.keyPem,
            minVersion: "TLSv1.3",
            ecdhCurve: "X25519",
            rejectUnauthorized: false,
          });
          s.once("secureConnect", () => {
            s.write(Buffer.from("SHOULD_NEVER_ARRIVE"));
            s.end();
            res();
          });
          s.once("error", rej);
        }),
      ).rejects.toThrow();
      expect(ringNode.getReceivedApplicationBytes()).toBe(0);

      let classicalHcBytes = 0;
      const classicalHcServer = createTlsServer(
        {
          cert: serverCert.certPem,
          key: serverCert.keyPem,
          minVersion: "TLSv1.3",
          ecdhCurve: "X25519",
          requestCert: true,
          rejectUnauthorized: false,
        },
        (sock) => {
          sock.on("data", (chunk: Buffer) => {
            classicalHcBytes += chunk.length;
          });
        },
      );
      await new Promise<void>((r) => classicalHcServer.listen(0, "127.0.0.1", r));
      cleanups.push(() => new Promise<void>((r) => classicalHcServer.close(() => r())));

      await expect(
        sendPinnedMtlsClusterFrame({
          profile: "prima_cpp_lan",
          host: "127.0.0.1",
          port: (classicalHcServer.address() as AddressInfo).port,
          expectedServerCertSha256: serverCert.sha256,
          credentials: { clientCertPem: clientCert.certPem, clientKeyPem: clientCert.keyPem },
          payload: { type: "health_probe", secret: "ZERO_BYTES_ON_DOWNGRADE" },
        }),
      ).rejects.toThrow();
      expect(classicalHcBytes).toBe(0);

      // (c) A2A server rejects classical client AND A2A client rejects classical server (0 app bytes)
      const edA = genEd25519();
      const edB = genEd25519();
      const certA = makeCert("a2a-down-a");
      const certB = makeCert("a2a-down-b");
      const tokA = generateListenerToken();
      const tokB = generateListenerToken();
      let a2aAccepted = 0;

      const a2aSrv = new A2aTransport({
        nodeId: "a2a-srv",
        privateKeyPem: edB.privateKey,
        publicKeyPem: edB.publicKey,
        host: "127.0.0.1",
        port: 0,
        bearerToken: tokB,
        tls: { certPem: certB.certPem, keyPem: certB.keyPem },
        allowedClientCertSha256: [certA.sha256],
        onMessage: () => {
          a2aAccepted += 1;
          return { ok: true, status: 200, body: {} };
        },
      });
      a2aSrv.addTrustedPeer("a2a-cli", edA.publicKey, certA.sha256, tokA);
      const a2aListen = await a2aSrv.start();
      cleanups.push(() => a2aSrv.close());

      await expect(
        new Promise<void>((res, rej) => {
          const s = tlsConnect({
            host: "127.0.0.1",
            port: a2aListen.port,
            cert: certA.certPem,
            key: certA.keyPem,
            minVersion: "TLSv1.3",
            ecdhCurve: "P-256",
            rejectUnauthorized: false,
          });
          s.once("secureConnect", () => {
            s.destroy();
            res();
          });
          s.once("error", rej);
        }),
      ).rejects.toThrow();
      expect(a2aAccepted).toBe(0);

      let classicalA2aHits = 0;
      const classicalA2aSrv = createHttpsServer(
        {
          cert: certB.certPem,
          key: certB.keyPem,
          minVersion: "TLSv1.2",
          maxVersion: "TLSv1.2",
          ecdhCurve: "X25519",
          requestCert: true,
          rejectUnauthorized: false,
        },
        (_req, res) => {
          classicalA2aHits += 1;
          res.writeHead(200);
          res.end("{}");
        },
      );
      await new Promise<void>((r) => classicalA2aSrv.listen(0, "127.0.0.1", r));
      cleanups.push(() => new Promise<void>((r) => classicalA2aSrv.close(() => r())));

      const a2aCli = new A2aTransport({
        nodeId: "a2a-cli",
        privateKeyPem: edA.privateKey,
        publicKeyPem: edA.publicKey,
        bearerToken: tokA,
        pinnedPeersOnly: true,
        tls: { certPem: certA.certPem, keyPem: certA.keyPem },
      });
      a2aCli.addTrustedPeer("a2a-srv", edB.publicKey, certB.sha256, tokB);
      const a2aSendRes = await a2aCli.send(
        `https://127.0.0.1:${(classicalA2aSrv.address() as AddressInfo).port}/a2a`,
        { targetPeerId: "a2a-srv", skillId: "ping", payload: { secret: "DO_NOT_SEND" } },
      );
      expect(a2aSendRes.ok).toBe(false);
      expect(classicalA2aHits).toBe(0);

      // (d) Connector transport: pinned LAN peer refuses classical-only X25519 & TLSv1.2 with 0 bytes
      const connCert = makeCert("conn-classical");
      let connClassicalHits = 0;
      const classicalConnSrv = createHttpsServer(
        {
          cert: connCert.certPem,
          key: connCert.keyPem,
          minVersion: "TLSv1.3",
          ecdhCurve: "X25519",
        },
        (_req, res) => {
          connClassicalHits += 1;
          res.writeHead(200);
          res.end("ok");
        },
      );
      await new Promise<void>((r) => classicalConnSrv.listen(0, "127.0.0.1", r));
      cleanups.push(() => new Promise<void>((r) => classicalConnSrv.close(() => r())));
      const connPort = (classicalConnSrv.address() as AddressInfo).port;

      await expect(
        pinnedHttpsRequest({
          url: `https://127.0.0.1:${connPort}/v1/data`,
          method: "POST",
          body: JSON.stringify({ secret: "PINNED_PEER_NO_CLASSICAL" }),
          allowPrivateLanPinned: true,
          pinnedCertSha256: connCert.sha256,
        }),
      ).rejects.toThrow();
      expect(connClassicalHits).toBe(0);

      await expect(
        connectPinnedTlsSocket({
          host: "127.0.0.1",
          port: connPort,
          allowPrivateLanPinned: true,
          pinnedCertSha256: connCert.sha256,
        }),
      ).rejects.toThrow();
      expect(connClassicalHits).toBe(0);

      // (e) Direct assertPqcTlsHandshake unit check on a real classical socket confirms PqcTlsDowngradeError
      await new Promise<void>((resolveCheck, rejectCheck) => {
        const sock = tlsConnect({
          host: "127.0.0.1",
          port: connPort,
          minVersion: "TLSv1.3",
          ecdhCurve: "X25519",
          rejectUnauthorized: false,
        });
        sock.once("secureConnect", () => {
          try {
            const info = inspectPqcTlsSocket(sock);
            expect(info.isTls13).toBe(true);
            expect(info.groupName).toBe("X25519");
            expect(info.isPqcHybrid).toBe(false);
            expect(() => assertPqcTlsHandshake(sock, { role: "client" })).toThrow(
              /Refused classical-only TLS key exchange/i,
            );
            sock.destroy();
            resolveCheck();
          } catch (err) {
            sock.destroy();
            rejectCheck(err);
          }
        });
        sock.once("error", rejectCheck);
      });
    },
    testLimit(30_000),
  );

  it("3. static AST gate forbids TLSv1.2 caps or classical-only ecdhCurve overrides across Astra PQC transports", () => {
    const pqcTransportFiles = [
      "src/core/station.ts",
      "src/core/homeClusterFabric.ts",
      "src/core/a2aTransport.ts",
      "src/core/lanOffload.ts",
      "src/core/connectors/connectorTransport.ts",
    ];
    const forbiddenProtocols = new Set(["TLSv1.2", "TLSv1.1", "TLSv1", "SSLv3"]);
    const forbiddenClassicalCurves = new Set([
      "X25519",
      "prime256v1",
      "P-256",
      "secp384r1",
      "P-384",
      "auto",
    ]);

    for (const relPath of pqcTransportFiles) {
      const absPath = join(REPO_ROOT, relPath);
      const source = readFileSync(absPath, "utf8");
      const sf = ts.createSourceFile(absPath, source, ts.ScriptTarget.Latest, true);

      let importsPqcTls = false;
      let callsAssertPqc = false;
      let callsBuilder = false;

      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          if (node.moduleSpecifier.text.endsWith("pqcTls.ts")) {
            importsPqcTls = true;
          }
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
          if (node.expression.text === "assertPqcTlsHandshake") callsAssertPqc = true;
          if (
            node.expression.text === "buildPqcTlsServerOptions" ||
            node.expression.text === "buildHybridCompatibleTlsServerOptions" ||
            node.expression.text === "buildPqcTlsClientOptions"
          ) {
            callsBuilder = true;
          }
        }
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          expect(
            forbiddenProtocols.has(node.text),
            `${relPath} must not contain downgraded TLS protocol string "${node.text}"`,
          ).toBe(false);
        }
        if (
          ts.isPropertyAssignment(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === "ecdhCurve" &&
          (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer))
        ) {
          expect(
            forbiddenClassicalCurves.has(node.initializer.text),
            `${relPath} must not hardcode classical-only ecdhCurve "${node.initializer.text}"`,
          ).toBe(false);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);

      expect(importsPqcTls, `${relPath} must import src/core/pqcTls.ts`).toBe(true);
      expect(callsBuilder, `${relPath} must use buildPqcTlsServerOptions/ClientOptions`).toBe(true);
      expect(callsAssertPqc, `${relPath} must call assertPqcTlsHandshake`).toBe(true);
    }
  });

  it(
    "4. Hybrid X25519 + FIPS 203 ML-KEM-768 .anlife v2 archive: zero plaintext leak, tamper rejection across every KEM field, and clean-directory restore via passphrase & SLIP-0039 recovery master secret",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "astra-v80-anlife-"));
      tempDirs.push(root);
      const srcDir = join(root, "src-data");
      const dstPassDir = join(root, "dst-pass-data");
      const dstSlipDir = join(root, "dst-slip-data");
      const dstAsymDir = join(root, "dst-asym-data");
      const exportDir = join(root, "exports");
      await Promise.all(
        [srcDir, dstPassDir, dstSlipDir, dstAsymDir, exportDir].map((d) =>
          mkdir(d, { recursive: true }),
        ),
      );

      const srcEnc = new EncryptedStore({ dataDir: srcDir, key: randomBytes(32) });
      const srcMem = new MemoryOsStore({ encryptedStore: srcEnc });
      const srcReceipts = new ErasureReceiptStore({ encryptedStore: srcEnc });
      const CANARY_FACT = "QUANTUM_RESILIENT_SECRET_CANARY_V80_7719";
      await srcMem.upsertCoreFact({
        id: "pqc-fact-1",
        key: "sovereign_motto",
        value: CANARY_FACT,
        pinned: true,
      });
      await srcMem.addSemanticNote({
        id: "pqc-note-1",
        title: "FIPS 203 ML-KEM-768 Hybrid Archive",
        content: "Combined with X25519 via HKDF-SHA256.",
        tags: ["pqc", "anlife"],
      });

      // (a) Export passphrase-hybrid .anlife v2 WITH SLIP-0039 recovery master secret slot
      const recoveryMasterSecret = randomBytes(32);
      const slipShards = generateSlip39Shares({
        masterSecret: recoveryMasterSecret,
        groupThreshold: 2,
        groups: [
          { label: "Vault", memberThreshold: 1, memberCount: 1 },
          { label: "Guardians", memberThreshold: 2, memberCount: 3 },
        ],
        passphrase: "sovereign-slip-pass",
        iterationExponent: 0,
      });

      const hybridPath = join(exportDir, "hybrid-v2.anlife");
      const exported = await exportAnlifeBundle({
        outputPath: hybridPath,
        passphrase: "hybrid-pqc-passphrase-2026",
        recoveryMasterSecret,
        memoryOs: srcMem,
        receiptStore: srcReceipts,
        personaSoul: {
          characterName: "Astra Navi",
          userAddress: "Captain",
          toneSummary: "Sovereign post-quantum companion",
        },
        dataDir: srcDir,
      });
      expect(exported.schema).toBe(ANLIFE_SCHEMA_VERSION);
      expect(exported.pqcHybrid).toBe(true);
      expect(exported.cipherSuite).toBe(ANLIFE_PQC_HYBRID_CIPHER_SUITE);
      expect(exported.mlKemCiphertextBytes).toBe(ML_KEM_768_CIPHERTEXT_BYTES);

      // Verify raw archive structure & ZERO plaintext canary leakage
      const rawText = await readFile(hybridPath, "utf8");
      expect(rawText).not.toContain(CANARY_FACT);
      expect(rawText).not.toContain("FIPS 203 ML-KEM-768 Hybrid Archive");
      expect(rawText).not.toContain("Sovereign post-quantum companion");
      const rawEnv = JSON.parse(rawText) as {
        cipherSuite: string;
        pqcHybrid: {
          mode: string;
          kem: string;
          dh: string;
          combiner: string;
          mlKem768CiphertextB64: string;
          ephemeralX25519PublicKeyB64: string;
          wrappedDekB64: string;
        };
      };
      expect(rawEnv.cipherSuite).toBe(ANLIFE_PQC_HYBRID_CIPHER_SUITE);
      expect(rawEnv.pqcHybrid.kem).toBe("ml-kem-768");
      expect(rawEnv.pqcHybrid.dh).toBe("x25519");
      expect(rawEnv.pqcHybrid.combiner).toBe("hkdf-sha256");
      expect(Buffer.from(rawEnv.pqcHybrid.mlKem768CiphertextB64, "base64").length).toBe(1088);

      // Tamper tests: flipping 1 bit in ML-KEM ciphertext, ephemeral X25519 pubkey, wrapped DEK, or ciphertext MUST fail closed
      const tamperFields: Array<["mlKem768CiphertextB64" | "ephemeralX25519PublicKeyB64" | "wrappedDekB64", string]> = [
        ["mlKem768CiphertextB64", "tampered-mlkem.anlife"],
        ["ephemeralX25519PublicKeyB64", "tampered-x25519.anlife"],
        ["wrappedDekB64", "tampered-dek.anlife"],
      ];
      for (const [field, fileName] of tamperFields) {
        const mutated = JSON.parse(rawText) as { pqcHybrid: Record<string, string> };
        const buf = Buffer.from(mutated.pqcHybrid[field] ?? "", "base64");
        buf[buf.length - 1] = (buf[buf.length - 1] ?? 0) ^ 0x01;
        mutated.pqcHybrid[field] = buf.toString("base64");
        const badPath = join(exportDir, fileName);
        await writeFile(badPath, JSON.stringify(mutated), "utf8");
        await expect(
          verifyAnlifeBundle(badPath, "hybrid-pqc-passphrase-2026"),
        ).rejects.toThrow();
      }

      // Clean-directory restore via passphrase
      const dstPassEnc = new EncryptedStore({ dataDir: dstPassDir, key: randomBytes(32) });
      const dstPassMem = new MemoryOsStore({ encryptedStore: dstPassEnc });
      const impPass = await importAnlifeBundle({
        inputPath: hybridPath,
        passphrase: "hybrid-pqc-passphrase-2026",
        targetMemoryOs: dstPassMem,
      });
      expect(impPass.ok).toBe(true);
      expect(impPass.pqcHybrid).toBe(true);
      expect(impPass.cipherSuite).toBe(ANLIFE_PQC_HYBRID_CIPHER_SUITE);
      expect(impPass.importedStats.coreFactCount).toBe(1);
      expect(existsSync(join(dstPassDir, MEMORY_OS_SEALED_FILE))).toBe(true);
      expect(existsSync(join(dstPassDir, "memory-os.json"))).toBe(false);

      // Clean-directory restore via SLIP-0039 reconstructed recovery master secret (NO passphrase needed!)
      const quorumMnemonics = [
        slipShards.groups[0]?.shares[0]?.mnemonic ?? "",
        slipShards.groups[1]?.shares[0]?.mnemonic ?? "",
        slipShards.groups[1]?.shares[2]?.mnemonic ?? "",
      ];
      const recovered = combineSlip39Shares(quorumMnemonics, "sovereign-slip-pass");
      const dstSlipEnc = new EncryptedStore({ dataDir: dstSlipDir, key: randomBytes(32) });
      const dstSlipMem = new MemoryOsStore({ encryptedStore: dstSlipEnc });
      const impSlip = await importAnlifeBundle({
        inputPath: hybridPath,
        recoveryMasterSecret: recovered.masterSecret,
        targetMemoryOs: dstSlipMem,
      });
      expect(impSlip.ok).toBe(true);
      expect(impSlip.importedStats.coreFactCount).toBe(1);
      expect((await dstSlipMem.getInspectionSnapshot({ limit: 5 })).tiers.coreFacts[0]?.value).toBe(
        CANARY_FACT,
      );

      // (b) Pure asymmetric recipient-keypair mode (ZERO private keys anywhere in archive!)
      const recipientKp = generateAnlifeHybridKeyPair();
      const wrongKp = generateAnlifeHybridKeyPair();
      const asymPath = join(exportDir, "hybrid-asymmetric.anlife");
      await exportAnlifeBundle({
        outputPath: asymPath,
        recipientPublicKey: recipientKp.publicKey,
        memoryOs: srcMem,
        dataDir: srcDir,
      });
      const asymRaw = JSON.parse(await readFile(asymPath, "utf8")) as {
        pqcHybrid: { mode: string; sealedRecipientKeys?: unknown };
      };
      expect(asymRaw.pqcHybrid.mode).toBe("recipient-keypair");
      expect(asymRaw.pqcHybrid.sealedRecipientKeys).toBeUndefined();

      await expect(
        verifyAnlifeBundle(asymPath, "", { recipientPrivateKey: wrongKp.privateKey }),
      ).rejects.toThrow();
      const dstAsymEnc = new EncryptedStore({ dataDir: dstAsymDir, key: randomBytes(32) });
      const dstAsymMem = new MemoryOsStore({ encryptedStore: dstAsymEnc });
      const impAsym = await importAnlifeBundle({
        inputPath: asymPath,
        recipientPrivateKey: recipientKp.privateKey,
        targetMemoryOs: dstAsymMem,
      });
      expect(impAsym.ok).toBe(true);
      expect(impAsym.importedStats.semanticNoteCount).toBe(1);
    },
    testLimit(30_000),
  );

  it(
    "5. Two-level SLIP-0039: official SatoshiLabs vectors, RS1024 typo rejection, full recovery into locked EncryptedStore, t-1 failure, and GF(256) 0-bit information-theoretic independence proof",
    async () => {
      // Official 1,024-word unique 4-char prefix wordlist invariants
      expect(SLIP39_WORDLIST).toHaveLength(1024);
      expect(new Set(SLIP39_WORDLIST.map((w) => w.slice(0, 4))).size).toBe(1024);

      // Official SatoshiLabs SLIP-0039 interoperability vectors (passphrase: "TREZOR")
      // Vector #17 (two-level 128-bit), #41 (modular arithmetic check), #45 (extendable 256-bit 2-of-3)
      const vec17 = combineSlip39Shares(
        [
          "eraser senior decision roster beard treat identify grumpy salt index fake aviation theater cubic bike cause research dragon emphasis counter",
          "eraser senior ceramic snake clay various huge numb argue hesitate auction category timber browser greatest hanger petition script leaf pickup",
          "eraser senior ceramic shaft dynamic become junior wrist silver peasant force math alto coal amazing segment yelp velvet image paces",
          "eraser senior ceramic round column hawk trust auction smug shame alive greatest sheriff living perfect corner chest sled fumes adequate",
          "eraser senior decision smug corner ruin rescue cubic angel tackle skin skunk program roster trash rumor slush angel flea amazing",
        ],
        "TREZOR",
      );
      expect(vec17.masterSecret.toString("hex")).toBe("7c3397a292a5941682d7a4ae2d898d11");

      const vec41 = combineSlip39Shares(
        [
          "herald flea academic cage avoid space trend estate dryer hairy evoke eyebrow improve airline artwork garlic premium duration prevent oven",
          "herald flea academic client blue skunk class goat luxury deny presence impulse graduate clay join blanket bulge survive dish necklace",
          "herald flea academic acne advance fused brother frozen broken game ranked ajar already believe check install theory angry exercise adult",
        ],
        "TREZOR",
      );
      expect(vec41.masterSecret.toString("hex")).toBe("ad6f2ad8b59bbbaa01369b9006208d9a");

      const vec45 = combineSlip39Shares(
        [
          "western apart academic always artist resident briefing sugar woman oven coding club ajar merit pecan answer prisoner artist fraction amount desktop mild false necklace muscle photo wealthy alpha category unwrap spew losing making",
          "western apart academic acid answer ancient auction flip image penalty oasis beaver multiple thunder problem switch alive heat inherit superior teaspoon explain blanket pencil numb lend punish endless aunt garlic humidity kidney observe",
        ],
        "TREZOR",
      );
      expect(vec45.masterSecret.toString("hex")).toBe(
        "8dc652d6d6cd370d8c963141f6d79ba440300f25c467302c1d966bff8f62300d",
      );

      // Official negative vector #2 (invalid RS1024 checksum) & #3 (non-zero padding)
      const badChecksum = verifySlip39Mnemonic(
        "duckling enlarge academic academic agency result length solution fridge kidney coal piece deal husband erode duke ajar critical decision kidney",
      );
      expect(badChecksum.valid).toBe(false);
      expect(badChecksum.errorCode).toBe("INVALID_CHECKSUM");

      const badPadding = verifySlip39Mnemonic(
        "duckling enlarge academic academic email result length solution fridge kidney coal piece deal husband erode duke ajar music cargo fitness",
      );
      expect(badPadding.valid).toBe(false);
      expect(badPadding.errorCode).toBe("INVALID_PADDING");

      // Full two-level split + locked EncryptedStore recovery drill
      const root = await mkdtemp(join(tmpdir(), "astra-v80-slip39-"));
      tempDirs.push(root);
      const dataDir = join(root, "data");
      await mkdir(dataDir, { recursive: true });
      const origKey = randomBytes(32);
      const store = new EncryptedStore({ dataDir, key: origKey });
      await store.writeEncrypted("config.enc", Buffer.from(JSON.stringify({ sovereign: true }), "utf8"));
      const recoveryKeyStr = store.createNewRecoveryKey();

      const generated = splitRecoveryKeyToSlip39Shards({
        recoveryKey: recoveryKeyStr,
        groupThreshold: 2,
        groups: [
          { label: "Home Safe", memberThreshold: 1, memberCount: 1 },
          { label: "Family", memberThreshold: 2, memberCount: 3 },
          { label: "Friends", memberThreshold: 2, memberCount: 3 },
        ],
        passphrase: "captain-sovereign-pass",
        iterationExponent: 0,
      });
      expect(generated.zeroCloudEscrow).toBe(true);
      expect(generated.secretBits).toBe(256);
      expect(generated.groups).toHaveLength(3);
      const g0s0 = generated.groups[0]?.shares[0];
      const g1s0 = generated.groups[1]?.shares[0];
      const g1s2 = generated.groups[1]?.shares[2];
      const g2s1 = generated.groups[2]?.shares[1];
      const g2s2 = generated.groups[2]?.shares[2];
      expect(g0s0?.wordCount).toBe(33);

      // Single-word typo in any share MUST fail RS1024 checksum immediately
      const goodShare = g1s0?.mnemonic ?? "";
      const words = goodShare.split(" ");
      words[10] = words[10] === "academic" ? "acid" : "academic";
      const typoCheck = verifySlip39Mnemonic(words.join(" "));
      expect(typoCheck.valid).toBe(false);
      expect(typoCheck.errorCode).toBe("INVALID_CHECKSUM");

      // t - 1 failures: 1 group alone fails; 2 groups with only 1-of-2 in Family fails
      expect(() =>
        combineSlip39Shares([g0s0?.mnemonic ?? ""], "captain-sovereign-pass"),
      ).toThrow(Slip39Error);
      expect(() =>
        combineSlip39Shares(
          [g0s0?.mnemonic ?? "", g1s0?.mnemonic ?? ""],
          "captain-sovereign-pass",
        ),
      ).toThrow(/requires at least 2 member share/i);

      // Recover real locked EncryptedStore from Family (2/3) + Friends (2/3) shards!
      const quorum = [
        g1s0?.mnemonic ?? "",
        g1s2?.mnemonic ?? "",
        g2s1?.mnemonic ?? "",
        g2s2?.mnemonic ?? "",
      ];
      const recoveredStore = await recoverEncryptedStoreAccess({
        dataDir,
        slip39Shards: quorum,
        slip39Passphrase: "captain-sovereign-pass",
        rebindKeyring: false,
      });
      expect(recoveredStore.method).toBe("slip39");
      const decryptedCfg = await recoveredStore.store.readEncrypted("config.enc");
      expect(decryptedCfg).not.toBeNull();
      expect(JSON.parse(decryptedCfg?.toString("utf8") ?? "{}")).toEqual({ sovereign: true });

      // Information-theoretic 0-bit proof for t - 1 Shamir shares over GF(256):
      // For a 3-of-5 share set (degree <= 2 polynomial) and ANY 2 shares (t - 1 = 2),
      // EVERY arbitrary candidate 256-bit secret S* (all zeros, all ones, random) is equally
      // consistent with those exact t - 1 shares by choosing the unique completing share y_2*!
      const rawSecret = randomBytes(32);
      const t3Gen = generateSlip39Shares({
        masterSecret: rawSecret,
        groupThreshold: 1,
        groups: [{ label: "InfoTheory", memberThreshold: 3, memberCount: 5 }],
        iterationExponent: 0,
      });
      const s0 = parseSlip39Mnemonic(t3Gen.groups[0]?.shares[0]?.mnemonic ?? "");
      const s1 = parseSlip39Mnemonic(t3Gen.groups[0]?.shares[1]?.mnemonic ?? "");
      const candidateSecrets = [
        Buffer.alloc(32, 0x00),
        Buffer.alloc(32, 0xff),
        randomBytes(32),
      ];
      for (const candidateS of candidateSecrets) {
        // Given ONLY (s0, s1) and ANY target secret candidateS at x=255, compute the unique
        // completing share y_2* at x=2: interpolating (0, s0), (1, s1), (2, y_2*) at x=255
        // yields EXACTLY candidateS! Thus (s0, s1) constrain 0 bits of S.
        const completingShare = gf256Interpolate(2, [
          [s0.memberIndex, s0.value],
          [s1.memberIndex, s1.value],
          [255, candidateS],
        ]);
        const interpolatedAt255 = gf256Interpolate(255, [
          [s0.memberIndex, s0.value],
          [s1.memberIndex, s1.value],
          [2, completingShare],
        ]);
        expect(interpolatedAt255.equals(candidateS)).toBe(true);
      }
      expect(fingerprintMasterSecret(rawSecret)).toHaveLength(64);
    },
    testLimit(30_000),
  );
});
