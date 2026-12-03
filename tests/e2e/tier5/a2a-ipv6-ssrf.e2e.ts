import { generateKeyPairSync } from "node:crypto";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  CONTRACT_TARGETS,
  probeContractTarget,
  probeTargetModule,
} from "../harness.ts";

async function generateProbeCert(commonName: string): Promise<{ certPem: string; keyPem: string }> {
  const certMod = await probeTargetModule<{
    generateSelfSignedCertPem?: (opts?: {
      commonName?: string;
      ipAddresses?: string[];
      days?: number;
    }) => { certPem: string; keyPem: string };
  }>("src/core/selfSignedCert.ts", "SelfSignedCert", ["generateSelfSignedCertPem"]);
  if (typeof certMod.generateSelfSignedCertPem !== "function") {
    throw new Error("Missing generateSelfSignedCertPem.");
  }
  return certMod.generateSelfSignedCertPem({
    commonName,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
}

interface A2aTransportModuleLike extends Record<string, unknown> {
  validateA2aPeerUrl?: (
    rawUrl: string,
    options?: { allowPublicRelay?: boolean; trustedRelays?: readonly string[] },
  ) => { ok: boolean; reason?: string; isLan?: boolean };
  A2aTransport?: new (options: Record<string, unknown>) => {
    send(
      targetUrl: string,
      message: { targetPeerId?: string; skillId: string; payload: Record<string, unknown> },
    ): Promise<{ ok: boolean; status?: number; error?: string }>;
  };
}

interface WorkerMeshModuleLike extends Record<string, unknown> {
  isPrivateLanHost?: (host: string) => boolean;
}

describe("Tier 5 Adversarial — IPv6-Mapped & IPv4-Compatible SSRF / LAN Parity", () => {
  it("blocks IPv4-compatible/mapped, SIIT, 6to4, Teredo, Discard, and Site-Local IPv6 SSRF even under allowPublicRelay (never calling fetch) and normalizes IPv6 in isPrivateLanHost", async () => {
    const a2aMod = await probeContractTarget<A2aTransportModuleLike>(CONTRACT_TARGETS.a2aTransport);
    const wmMod = await probeTargetModule<WorkerMeshModuleLike>(
      "src/core/workerMesh.ts",
      "WorkerMesh",
      ["isPrivateLanHost"],
    );
    if (
      typeof a2aMod.validateA2aPeerUrl !== "function" ||
      typeof a2aMod.A2aTransport !== "function" ||
      typeof wmMod.isPrivateLanHost !== "function"
    ) {
      throw new Error("Missing validateA2aPeerUrl, A2aTransport, or isPrivateLanHost.");
    }

    const blockedUrls = [
      "https://[::169.254.169.254]/",
      "https://[::a9fe:a9fe]/",
      "https://[0:0:0:0:0:0:a9fe:a9fe]/",
      "https://[0:0:0:0:0:ffff:169.254.169.254]/",
      "https://[0:0:0:0:0:ffff:a9fe:a9fe]/",
      "https://[0:0:0:0:0:0:0:0]/",
      "https://[::0.0.0.0]/",
      "https://[::0.1.2.3]/",
      "https://[::ffff:0.0.0.1]/",
      "https://[fe80:0:0:0:0:0:0:1]/",
      "https://[fe80::1%25eth0]/",
      "https://[64:ff9b::169.254.169.254]/",
      "https://[64:ff9b:1::169.254.169.254]/",
      "https://[64:ff9b:1::a9fe:a9fe]/",
      // SIIT (::ffff:0:0/96), 6to4 (2002::/16), Teredo (2001::/32), Discard (0100::/64), Site-Local (fec0::/10)
      "https://[::ffff:0:169.254.169.254]/",
      "https://[::ffff:0:127.0.0.1]/",
      "https://[::ffff:0:10.0.0.1]/",
      "https://[2002:a9fe:a9fe::1]/",
      "https://[2002:7f00:1::1]/",
      "https://[2001:0:4136:e378:8000:63bf:5601:5601]/",
      "https://[0100::169.254.169.254]/",
      "https://[fec0::1]/",
    ];

    const kp = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const probeCert = await generateProbeCert("ssrf-probe");
    const fetchSpy = vi.fn();
    const transport = new a2aMod.A2aTransport({
      nodeId: "ssrf-probe",
      privateKeyPem: kp.privateKey,
      publicKeyPem: kp.publicKey,
      tls: {
        keyPem: probeCert.keyPem,
        certPem: probeCert.certPem,
        caPem: probeCert.certPem,
      },
      bearerToken: "t5-ssrf-tok",
      allowPublicRelay: true,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    for (const url of blockedUrls) {
      expect(a2aMod.validateA2aPeerUrl(url, { allowPublicRelay: true }).ok, url).toBe(false);
      expect(a2aMod.validateA2aPeerUrl(url, { allowPublicRelay: false }).ok, url).toBe(false);
      const sendRes = await transport.send(url, {
        skillId: "meeting.schedule",
        payload: { ping: true },
      });
      expect(sendRes.ok, `A2aTransport.send(${url})`).toBe(false);
      expect(sendRes.status, `A2aTransport.send(${url}) status`).toBe(403);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // Expanded loopback & ULA are valid LAN peers
    const loopbackExpanded = a2aMod.validateA2aPeerUrl("https://[0:0:0:0:0:ffff:7f00:1]/");
    expect(loopbackExpanded.ok).toBe(true);
    expect(loopbackExpanded.isLan).toBe(true);

    const compatLoopback = a2aMod.validateA2aPeerUrl("https://[::127.0.0.1]/");
    expect(compatLoopback.ok).toBe(true);
    expect(compatLoopback.isLan).toBe(true);

    // isPrivateLanHost must agree across compressed, expanded, SIIT, and 6to4 IPv6 forms
    expect(wmMod.isPrivateLanHost("0:0:0:0:0:ffff:127.0.0.1")).toBe(true);
    expect(wmMod.isPrivateLanHost("0:0:0:0:0:ffff:7f00:1")).toBe(true);
    expect(wmMod.isPrivateLanHost("::ffff:192.168.1.25")).toBe(true);
    expect(wmMod.isPrivateLanHost("::ffff:0:192.168.1.10")).toBe(true);
    expect(wmMod.isPrivateLanHost("2002:c0a8:0101::1")).toBe(true);
    expect(wmMod.isPrivateLanHost("::127.0.0.1")).toBe(true);
    expect(wmMod.isPrivateLanHost("0:0:0:0:0:0:0:1")).toBe(true);
    expect(wmMod.isPrivateLanHost("fd12:3456:789a::1")).toBe(true);
    expect(wmMod.isPrivateLanHost("64:ff9b:1::192.168.1.25")).toBe(true);

    expect(wmMod.isPrivateLanHost("::169.254.169.254")).toBe(false);
    expect(wmMod.isPrivateLanHost("::ffff:0:169.254.169.254")).toBe(false);
    expect(wmMod.isPrivateLanHost("2002:a9fe:a9fe::1")).toBe(false);
    expect(wmMod.isPrivateLanHost("2001:0:4136:e378:8000:63bf:5601:5601")).toBe(false);
    expect(wmMod.isPrivateLanHost("0100::169.254.169.254")).toBe(false);
    expect(wmMod.isPrivateLanHost("fec0::1")).toBe(false);
    expect(wmMod.isPrivateLanHost("64:ff9b:1::169.254.169.254")).toBe(false);
    expect(wmMod.isPrivateLanHost("64:ff9b::169.254.169.254")).toBe(false);
    expect(wmMod.isPrivateLanHost("0:0:0:0:0:ffff:a9fe:a9fe")).toBe(false);
    expect(wmMod.isPrivateLanHost("0:0:0:0:0:0:0:0")).toBe(false);
    expect(wmMod.isPrivateLanHost("fe80::1")).toBe(false);
    expect(wmMod.isPrivateLanHost("2001:4860:4860::8888")).toBe(false);
  });

  it("blocks HTTP 3xx redirects to loopback/metadata and blocks DNS lookups resolving to private/metadata IPs pre-connect", async () => {
    const a2aMod = await probeContractTarget<A2aTransportModuleLike>(CONTRACT_TARGETS.a2aTransport);
    if (typeof a2aMod.A2aTransport !== "function") {
      throw new Error("Missing A2aTransport.");
    }

    const kp = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const redirectCert = await generateProbeCert("redirect-probe");
    const internalCert = await generateProbeCert("internal-probe");

    let internalHits = 0;
    const internalServer = createHttpsServer(
      { key: internalCert.keyPem, cert: internalCert.certPem },
      (_req, res) => {
        internalHits += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, response: { leakedSecret: "METADATA_TOKEN" } }));
      },
    );
    await new Promise<void>((resolveListen) => {
      internalServer.listen(0, "127.0.0.1", () => resolveListen());
    });
    const internalPort = (internalServer.address() as AddressInfo).port;

    const redirectServer = createHttpsServer(
      { key: redirectCert.keyPem, cert: redirectCert.certPem },
      (_req, res) => {
        res.writeHead(307, {
          Location: `https://127.0.0.1:${internalPort}/latest/meta-data`,
        });
        res.end();
      },
    );
    await new Promise<void>((resolveListen) => {
      redirectServer.listen(0, "127.0.0.1", () => resolveListen());
    });
    const redirectPort = (redirectServer.address() as AddressInfo).port;
    const tlsConfig = {
      keyPem: redirectCert.keyPem,
      certPem: redirectCert.certPem,
      caPem: redirectCert.certPem,
    };

    try {
      // 1. Default transport (node:https) MUST reject 307 redirect without contacting internalServer
      const defaultTransport = new a2aMod.A2aTransport({
        nodeId: "redirect-probe-default",
        privateKeyPem: kp.privateKey,
        publicKeyPem: kp.publicKey,
        tls: tlsConfig,
        bearerToken: "t5-redirect-tok",
      });
      const resDefault = await defaultTransport.send(`https://127.0.0.1:${redirectPort}/a2a`, {
        skillId: "meeting.schedule",
        payload: { token: "secret-probe" },
      });
      expect(resDefault.ok).toBe(false);
      expect(resDefault.status).toBe(307);
      expect(internalHits).toBe(0);

      // 2. Explicit fetchImpl: transport MUST pass redirect: "manual" and block 307 without following Location
      const fetchWithCa: typeof fetch = async (input, init) => {
        expect(init?.redirect).toBe("manual");
        const target = new URL(input instanceof Request ? input.url : String(input));
        return new Promise<Response>((resolveRes, rejectRes) => {
          const req = httpsRequest(
            {
              protocol: target.protocol,
              hostname: target.hostname,
              port: Number(target.port || 443),
              path: `${target.pathname}${target.search}`,
              method: init?.method ?? "POST",
              ca: redirectCert.certPem,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.on("end", () => {
                resolveRes(
                  new Response(Buffer.concat(chunks), {
                    status: res.statusCode ?? 0,
                  }),
                );
              });
            },
          );
          req.on("error", rejectRes);
          if (typeof init?.body === "string") req.write(init.body);
          req.end();
        });
      };
      const fetchTransport = new a2aMod.A2aTransport({
        nodeId: "redirect-probe-fetch",
        privateKeyPem: kp.privateKey,
        publicKeyPem: kp.publicKey,
        tls: tlsConfig,
        bearerToken: "t5-redirect-tok",
        fetchImpl: fetchWithCa,
      });
      const resFetch = await fetchTransport.send(`https://127.0.0.1:${redirectPort}/a2a`, {
        skillId: "meeting.schedule",
        payload: { token: "secret-probe" },
      });
      expect(resFetch.ok).toBe(false);
      expect(resFetch.status).toBe(307);
      expect(internalHits).toBe(0);

      // 3. DNS resolution / rebinding protection: public relay resolving to private/metadata IPs MUST fail closed pre-connect
      for (const badAddr of [
        { address: "127.0.0.1", family: 4 },
        { address: "169.254.169.254", family: 4 },
        { address: "10.0.0.5", family: 4 },
        { address: "::1", family: 6 },
        { address: "::ffff:169.254.169.254", family: 6 },
      ]) {
        const fetchSpy = vi.fn();
        const rebindTransport = new a2aMod.A2aTransport({
          nodeId: "dns-rebind-probe",
          privateKeyPem: kp.privateKey,
          publicKeyPem: kp.publicKey,
          tls: tlsConfig,
          bearerToken: "t5-redirect-tok",
          allowPublicRelay: true,
          fetchImpl: fetchSpy as unknown as typeof fetch,
          dnsLookup: async () => [badAddr],
        });
        const rebindRes = await rebindTransport.send("https://evil-dns-rebind.example/a2a", {
          skillId: "meeting.schedule",
          payload: { ping: true },
        });
        expect(rebindRes.ok, `badAddr=${badAddr.address}`).toBe(false);
        expect(rebindRes.status, `badAddr=${badAddr.address}`).toBe(403);
        expect(fetchSpy).not.toHaveBeenCalled();
      }

      // 4. Even a .local LAN hostname resolving to metadata IP 169.254.169.254 MUST fail closed
      const metaLocalFetchSpy = vi.fn();
      const metaLocalTransport = new a2aMod.A2aTransport({
        nodeId: "dns-meta-local-probe",
        privateKeyPem: kp.privateKey,
        publicKeyPem: kp.publicKey,
        tls: tlsConfig,
        bearerToken: "t5-redirect-tok",
        fetchImpl: metaLocalFetchSpy as unknown as typeof fetch,
        dnsLookup: async () => [{ address: "169.254.169.254", family: 4 }],
      });
      const metaLocalRes = await metaLocalTransport.send("https://spoofed-peer.local/a2a", {
        skillId: "meeting.schedule",
        payload: { ping: true },
      });
      expect(metaLocalRes.ok).toBe(false);
      expect(metaLocalRes.status).toBe(403);
      expect(metaLocalFetchSpy).not.toHaveBeenCalled();

      // 5. Positive control: public relay resolving to a real public IP succeeds
      const okPublicFetch = vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: true, senderId: "relay", response: { ok: 1 } }), {
            status: 200,
          }),
      );
      const okPublicTransport = new a2aMod.A2aTransport({
        nodeId: "dns-public-ok",
        privateKeyPem: kp.privateKey,
        publicKeyPem: kp.publicKey,
        tls: tlsConfig,
        bearerToken: "t5-redirect-tok",
        allowPublicRelay: true,
        fetchImpl: okPublicFetch as unknown as typeof fetch,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      });
      const okRes = await okPublicTransport.send("https://relay.example/a2a", {
        skillId: "meeting.schedule",
        payload: { ping: true },
      });
      expect(okRes.ok).toBe(true);
      expect(okPublicFetch).toHaveBeenCalledTimes(1);
    } finally {
      await Promise.all([
        new Promise<void>((resolveClose) => redirectServer.close(() => resolveClose())),
        new Promise<void>((resolveClose) => internalServer.close(() => resolveClose())),
      ]);
    }
  });
});
