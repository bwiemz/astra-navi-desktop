import { createPublicKey, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isBroadPath, isSensitivePath } from "../src/core/riskRules.ts";
import {
  generateSelfSignedCertPem,
  writeSelfSignedCertFiles,
} from "../src/core/selfSignedCert.ts";
import { normalizeIpcSocketPath } from "../src/daemon/ipcServer.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Cross-platform self-signed X.509 generator & macOS/Windows hardening", () => {
  it("generates RFC 5280 ECDSA P-256 certificates with IPv4/IPv6/DNS SANs that pass Node X509Certificate + live TLS", async () => {
    const { keyPem, certPem } = generateSelfSignedCertPem({
      commonName: "Astra Navi station",
      ipAddresses: ["127.0.0.1", "192.0.2.10", "::1"],
      dnsNames: ["astra.local"],
      days: 3650,
    });

    const x509 = new X509Certificate(certPem);
    expect(x509.subject).toContain("CN=Astra Navi station");
    expect(x509.issuer).toBe(x509.subject);
    expect(x509.checkIP("127.0.0.1")).toBe("127.0.0.1");
    expect(x509.checkIP("192.0.2.10")).toBe("192.0.2.10");
    expect(x509.checkIP("::1")).toBe("::1");
    expect(x509.checkHost("astra.local")).toBe("astra.local");
    expect(x509.verify(createPublicKey(keyPem))).toBe(true);
    expect(x509.fingerprint256).toMatch(/^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/);

    // Verify real Node TLS handshake succeeds using generated cert + key
    const server = createHttpsServer({ key: keyPem, cert: certPem }, (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("tls-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const body = await new Promise<string>((resolve, reject) => {
        const req = httpsRequest(
          { host: "127.0.0.1", port, path: "/", ca: certPem, rejectUnauthorized: true },
          (res) => {
            let data = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              data += chunk;
            });
            res.on("end", () => resolve(data));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(body).toBe("tls-ok");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("writes 0o600 private key and valid cert atomically via writeSelfSignedCertFiles", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-self-cert-"));
    tempDirs.push(dir);
    const keyFile = join(dir, "key.pem");
    const certFile = join(dir, "cert.pem");

    await writeSelfSignedCertFiles(keyFile, certFile, { ipAddresses: ["127.0.0.1"] });
    const certPem = await readFile(certFile, "utf8");
    const x509 = new X509Certificate(certPem);
    expect(x509.checkIP("127.0.0.1")).toBe("127.0.0.1");
    if (process.platform !== "win32") {
      expect((await stat(keyFile)).mode & 0o777).toBe(0o600);
    }
  });

  it("treats macOS /private/etc sensitive files and /private/{etc,var} broad directories identically to /etc and /var", () => {
    expect(isSensitivePath("/private/etc/shadow")).toBe(true);
    expect(isSensitivePath("/private/etc/sudoers")).toBe(true);
    expect(isSensitivePath("/private/etc/sudoers.d/wheel")).toBe(true);
    expect(isSensitivePath("/private/etc/master.passwd")).toBe(true);
    expect(isBroadPath("/private/etc", "/Users/astra")).toBe(true);
    expect(isBroadPath("/private/var", "/Users/astra")).toBe(true);
  });

  it("normalizes macOS >96B Unix socket paths and Windows filesystem .sock paths deterministically", () => {
    // Short POSIX path stays untouched
    expect(normalizeIpcSocketPath("/tmp/astra/daemon.sock", "linux")).toBe("/tmp/astra/daemon.sock");
    expect(normalizeIpcSocketPath("/tmp/astra/daemon.sock", "darwin")).toBe("/tmp/astra/daemon.sock");

    // macOS >96B path hashes into short /tmp socket under 96B deterministically
    const longMacPath =
      "/var/folders/xz/p32x1l2j47q74745th7q0pg80000gn/T/astra-e2e-r1-t1-f11-inproc-AHoClS/runtime/astranavi/daemon.sock";
    const mappedMac1 = normalizeIpcSocketPath(longMacPath, "darwin");
    const mappedMac2 = normalizeIpcSocketPath(longMacPath, "darwin");
    expect(mappedMac1).toBe(mappedMac2);
    expect(Buffer.byteLength(mappedMac1, "utf8")).toBeLessThanOrEqual(96);
    expect(mappedMac1.endsWith(".sock")).toBe(true);

    // Windows existing Named Pipe stays untouched; filesystem .sock maps deterministically to Named Pipe
    expect(normalizeIpcSocketPath("\\\\.\\pipe\\astranavi-custom", "win32")).toBe(
      "\\\\.\\pipe\\astranavi-custom",
    );
    const winPipe1 = normalizeIpcSocketPath("C:\\Users\\astra\\Temp\\daemon.sock", "win32");
    const winPipe2 = normalizeIpcSocketPath("c:\\users\\astra\\temp\\daemon.sock", "win32");
    expect(winPipe1).toMatch(/^\\\\\.\\pipe\\astranavi-[0-9a-f]{20}$/);
    expect(winPipe1).toBe(winPipe2);
  });
});
