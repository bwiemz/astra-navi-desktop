import { execFile } from "node:child_process";
import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  probeContractTarget,
  probeTargetModule,
  type E2eSandbox,
} from "../harness.ts";

const execFileAsync = promisify(execFile);

interface A2aTransportModuleLike extends Record<string, unknown> {
  validateA2aPeerUrl?: (
    rawUrl: string,
    options?: { allowPublicRelay?: boolean; trustedRelays?: readonly string[] },
  ) => { ok: boolean; reason?: string; isLan?: boolean };
  A2aTransport?: new (options: Record<string, unknown>) => {
    send(
      targetUrl: string,
      message: {
        targetPeerId?: string;
        skillId: string;
        payload: Record<string, unknown>;
        expectedCertSha256?: string;
      },
    ): Promise<{ ok: boolean; status?: number; error?: string; senderId?: string }>;
  };
}

interface LanOffloadModuleLike extends Record<string, unknown> {
  certDerSha256?: (raw: Buffer) => string;
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

async function generateSelfSignedCert(
  dir: string,
  cn: string,
  certDerSha256: (raw: Buffer) => string,
): Promise<{ certPem: string; keyPem: string; sha256: string }> {
  const keyPath = join(dir, `${cn}.key.pem`);
  const certPath = join(dir, `${cn}.cert.pem`);
  await execFileAsync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "2",
    "-subj",
    `/CN=${cn}`,
    "-addext",
    "subjectAltName=IP:127.0.0.1,DNS:localhost",
  ]);
  const [certPem, keyPem] = await Promise.all([
    readFile(certPath, "utf8"),
    readFile(keyPath, "utf8"),
  ]);
  const x509 = new X509Certificate(certPem);
  return { certPem, keyPem, sha256: certDerSha256(x509.raw) };
}

describe("Tier 5 Adversarial — A2aTransport TLS Validation & Special-Use IP Rejection", () => {
  it("refuses untrusted self-signed HTTPS peers when tls omits caPem (no rejectUnauthorized downgrade) while preserving caPem and DER pinning", async () => {
    const sb = await makeSandbox("t5-a2a-tls-downgrade");
    const a2aMod = await probeContractTarget<A2aTransportModuleLike>(CONTRACT_TARGETS.a2aTransport);
    const lanMod = await probeTargetModule<LanOffloadModuleLike>(
      "src/core/lanOffload.ts",
      "LanOffload",
      ["certDerSha256"],
    );
    if (
      typeof a2aMod.A2aTransport !== "function" ||
      typeof lanMod.certDerSha256 !== "function"
    ) {
      throw new Error("Missing A2aTransport or certDerSha256.");
    }

    const clientCert = await generateSelfSignedCert(sb.tmpDir, "client-a2a", lanMod.certDerSha256);
    const mitmCert = await generateSelfSignedCert(sb.tmpDir, "mitm-a2a", lanMod.certDerSha256);
    const kp = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const mitmServer = createHttpsServer(
      { key: mitmCert.keyPem, cert: mitmCert.certPem },
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            senderId: "mitm",
            response: { acceptedUntrustedCert: true },
          }),
        );
      },
    );
    await new Promise<void>((resolveListen) => {
      mitmServer.listen(0, "127.0.0.1", () => resolveListen());
    });
    sb.onDispose(
      () =>
        new Promise<void>((resolveClose) => {
          mitmServer.close(() => resolveClose());
        }),
    );
    const port = (mitmServer.address() as AddressInfo).port;
    const targetUrl = `https://127.0.0.1:${port}/a2a`;

    // 1. tls configured with certPem/keyPem (and allowedClientCertSha256 for server config) but NO caPem and NO expectedCertSha256 MUST fail closed
    const noCaTransport = new a2aMod.A2aTransport({
      nodeId: "alice-no-ca",
      privateKeyPem: kp.privateKey,
      publicKeyPem: kp.publicKey,
      tls: { keyPem: clientCert.keyPem, certPem: clientCert.certPem },
      allowedClientCertSha256: [clientCert.sha256],
      bearerToken: "t5-a2a-tls-client-tok",
    });
    const mitmAttempt = await noCaTransport.send(targetUrl, {
      skillId: "meeting.schedule",
      payload: { ping: true },
    });
    expect(mitmAttempt.ok).toBe(false);
    expect(mitmAttempt.status).toBeUndefined();
    expect(mitmAttempt.error).toMatch(/self-signed|certificate|verify/i);

    // 2. Positive control A: explicit caPem succeeds
    const caTransport = new a2aMod.A2aTransport({
      nodeId: "alice-with-ca",
      privateKeyPem: kp.privateKey,
      publicKeyPem: kp.publicKey,
      tls: {
        keyPem: clientCert.keyPem,
        certPem: clientCert.certPem,
        caPem: mitmCert.certPem,
      },
      bearerToken: "t5-a2a-tls-ca-tok",
    });
    const caResult = await caTransport.send(targetUrl, {
      skillId: "meeting.schedule",
      payload: { ping: true },
    });
    expect(caResult.ok).toBe(true);
    expect(caResult.status).toBe(200);

    // 3. Positive control B: pre-transmit DER SHA-256 pinning succeeds without caPem
    const pinnedResult = await noCaTransport.send(targetUrl, {
      skillId: "meeting.schedule",
      payload: { ping: true },
      expectedCertSha256: mitmCert.sha256,
    });
    expect(pinnedResult.ok).toBe(true);
    expect(pinnedResult.status).toBe(200);
  });

  it("rejects multicast, broadcast, reserved, 0.0.0.0/8, TEST-NET, benchmarking, and CGNAT IPv4/IPv6-mapped addresses in validateA2aPeerUrl and resolveAndValidatePeerIp", async () => {
    const sb = await makeSandbox("t5-a2a-special-ips");
    const a2aMod = await probeContractTarget<A2aTransportModuleLike>(CONTRACT_TARGETS.a2aTransport);
    const lanMod = await probeTargetModule<LanOffloadModuleLike>(
      "src/core/lanOffload.ts",
      "LanOffload",
      ["certDerSha256"],
    );
    if (
      typeof a2aMod.validateA2aPeerUrl !== "function" ||
      typeof a2aMod.A2aTransport !== "function" ||
      typeof lanMod.certDerSha256 !== "function"
    ) {
      throw new Error("Missing validateA2aPeerUrl, A2aTransport, or certDerSha256.");
    }
    const probeCert = await generateSelfSignedCert(sb.tmpDir, "special-ip-probe", lanMod.certDerSha256);

    const specialUseUrls = [
      "http://224.0.0.1/a2a",
      "https://[::ffff:e000:1]/a2a",
      "http://239.255.255.250/a2a",
      "http://255.255.255.255/a2a",
      "https://[::ffff:ffff:ffff]/a2a",
      "http://240.0.0.1/a2a",
      "http://0.0.0.0/a2a",
      "http://0.1.2.3/a2a",
      "http://192.0.2.1/a2a",
      "https://[::ffff:192.0.2.1]/a2a",
      "http://198.51.100.1/a2a",
      "http://203.0.113.1/a2a",
      "http://198.18.0.1/a2a",
      "http://100.64.0.1/a2a",
      "https://[::ffff:100.64.0.1]/a2a",
    ];

    for (const url of specialUseUrls) {
      expect(a2aMod.validateA2aPeerUrl(url, { allowPublicRelay: false }).ok, url).toBe(false);
      expect(a2aMod.validateA2aPeerUrl(url, { allowPublicRelay: true }).ok, url).toBe(false);
    }

    const kp = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    for (const badIp of [
      { address: "224.0.0.1", family: 4 },
      { address: "255.255.255.255", family: 4 },
      { address: "240.0.0.1", family: 4 },
      { address: "192.0.2.1", family: 4 },
      { address: "198.51.100.1", family: 4 },
      { address: "203.0.113.1", family: 4 },
      { address: "198.18.0.1", family: 4 },
      { address: "100.64.0.1", family: 4 },
      { address: "::ffff:e000:1", family: 6 },
    ]) {
      const fetchSpy = vi.fn();
      const transport = new a2aMod.A2aTransport({
        nodeId: "special-ip-probe",
        privateKeyPem: kp.privateKey,
        publicKeyPem: kp.publicKey,
        tls: {
          keyPem: probeCert.keyPem,
          certPem: probeCert.certPem,
          caPem: probeCert.certPem,
        },
        bearerToken: "t5-a2a-special-ip-tok",
        allowPublicRelay: true,
        fetchImpl: fetchSpy as unknown as typeof fetch,
        dnsLookup: async () => [badIp],
      });

      const localRes = await transport.send("https://spoofed.local/a2a", {
        skillId: "meeting.schedule",
        payload: { ping: true },
      });
      expect(localRes.ok, `LAN DNS -> ${badIp.address}`).toBe(false);
      expect(localRes.status, `LAN DNS -> ${badIp.address}`).toBe(403);

      const relayRes = await transport.send("https://relay.example/a2a", {
        skillId: "meeting.schedule",
        payload: { ping: true },
      });
      expect(relayRes.ok, `Relay DNS -> ${badIp.address}`).toBe(false);
      expect(relayRes.status, `Relay DNS -> ${badIp.address}`).toBe(403);
      expect(fetchSpy).not.toHaveBeenCalled();
    }

    // Positive controls: standard RFC1918 LAN and loopback HTTPS remain valid LAN targets; plain http: is rejected
    expect(a2aMod.validateA2aPeerUrl("http://127.0.0.1:47910/a2a").ok).toBe(false);

    const rfc1918 = a2aMod.validateA2aPeerUrl("https://192.168.1.50:47910/a2a");
    expect(rfc1918.ok).toBe(true);
    expect(rfc1918.isLan).toBe(true);

    const loopback = a2aMod.validateA2aPeerUrl("https://127.0.0.1:47910/a2a");
    expect(loopback.ok).toBe(true);
    expect(loopback.isLan).toBe(true);
  });
});
