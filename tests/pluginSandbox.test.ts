import { execFile, type ExecException } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import {
  createSecureServer as createHttp2SecureServer,
  createServer as createHttp2Server,
} from "node:http2";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CostAuditLog } from "../src/core/costAudit.ts";
import {
  buildBwrapNodeProbeEnv,
  buildCleanBwrapHostEnv,
  probeBwrapAvailable,
  resolveHostNodeForBwrap,
} from "../src/core/microSandbox.ts";
import {
  PluginSandbox,
  probeBwrapNodeAllowsNet,
  resetBwrapNodeAllowsNetCacheForTest,
  type ProbeExecFileFn,
} from "../src/core/pluginSandbox.ts";
import { loadAndVerifyAllPlugins } from "../src/core/pluginSigning.ts";
import {
  signPluginManifest,
  verifyThirdPartyPlugin,
  type PluginPermissionScope,
} from "../src/core/pluginSdk.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";

const tempDirs: string[] = [];
const sandboxes: PluginSandbox[] = [];
const closeCallbacks: Array<() => Promise<void>> = [];

async function makeTempDir(prefix = "astra-plugin-sbox-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createSelfSignedCert(): Promise<{ key: Buffer; cert: Buffer }> {
  const { keyPem, certPem } = generateSelfSignedCertPem({
    commonName: "127.0.0.1",
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  return { key: Buffer.from(keyPem, "utf8"), cert: Buffer.from(certPem, "utf8") };
}

function trackServer(server: HttpServer | NetServer | { close: (cb?: () => void) => void }): void {
  closeCallbacks.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
}

async function tryListenIpv6Loopback(): Promise<{ port: number; server: HttpServer } | null> {
  const srv = createHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("HTTP_V6_OK");
  });
  return await new Promise((resolve) => {
    const onErr = (): void => {
      srv.removeAllListeners();
      srv.close();
      resolve(null);
    };
    srv.once("error", onErr);
    srv.listen(0, "::1", () => {
      srv.off("error", onErr);
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        resolve(null);
        return;
      }
      resolve({ port: addr.port, server: srv });
    });
  });
}

afterEach(async () => {
  resetBwrapNodeAllowsNetCacheForTest();
  while (sandboxes.length > 0) {
    const sb = sandboxes.pop();
    if (sb) await sb.dispose();
  }
  while (closeCallbacks.length > 0) {
    const closeFn = closeCallbacks.pop();
    if (closeFn) await closeFn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Signed Sandboxed Plugins (F8.3)", () => {
  it("verifyThirdPartyPlugin rejects empty/invalid signatures and accepts valid signed bundles", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const entryBytes = Buffer.from("export default async () => ({ ok: true });\n", "utf8");
    const manifest = {
      id: "com.astra.unit-plugin",
      name: "Unit Plugin",
      version: "1.0.0",
      author: "Tester",
      description: "Test plugin",
      entry: "index.mjs",
      permissions: ["register_tool"] as PluginPermissionScope[],
      sha256: createHash("sha256").update(entryBytes).digest("hex"),
    };

    const emptySig = await verifyThirdPartyPlugin({
      manifest,
      signature: "",
      entryBytes,
      trustedPublicKeysPem: [publicKey],
    });
    expect(emptySig.ok).toBe(false);

    const validSig = signPluginManifest(manifest, privateKey);
    const verified = await verifyThirdPartyPlugin({
      manifest,
      signature: validSig,
      entryBytes,
      trustedPublicKeysPem: [publicKey],
    });
    expect(verified.ok).toBe(true);
  });

  it("fails closed on non-Linux hosts (darwin/win32) and when bwrap is unavailable (never reports isolated:true)", async () => {
    const dir = await makeTempDir();
    const markerFile = join(dir, "should-not-run.txt");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const entryBytes = Buffer.from(
      [
        "import { writeFileSync } from 'node:fs';",
        `export default async function run() { writeFileSync(${JSON.stringify(markerFile)}, 'ran'); return { ok: true }; }`,
      ].join("\n"),
      "utf8",
    );
    const manifest = {
      id: "com.astra.fail-closed-probe",
      name: "Fail Closed Probe",
      version: "1.0.0",
      author: "Tester",
      description: "Verifies fail-closed behavior without bwrap or on non-Linux",
      entry: "index.mjs",
      permissions: ["write_workspace"] as PluginPermissionScope[],
      sha256: createHash("sha256").update(entryBytes).digest("hex"),
    };
    const sig = signPluginManifest(manifest, privateKey);

    for (const platform of ["darwin", "win32"] as const) {
      const nonLinux = new PluginSandbox({
        trustedPublicKeysPem: [publicKey],
        workspaceDir: dir,
        platform,
        probeBwrap: async () => true,
      });
      sandboxes.push(nonLinux);
      const res = await nonLinux.execute({ manifest, signature: sig, entryBytes });
      expect(res.ok).toBe(false);
      expect(res.blocked).toBe(true);
      expect(res.isolated).toBe(false);
      expect(res.sandboxBackend).toBe("none");
      expect(res.reason).toMatch(/Linux-only/i);
    }

    const noBwrapSandbox = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      workspaceDir: dir,
      platform: "linux",
      preferBwrap: false,
      requireBwrap: false,
      probeBwrap: async () => false,
    });
    sandboxes.push(noBwrapSandbox);
    const noBwrapRes = await noBwrapSandbox.execute({ manifest, signature: sig, entryBytes });
    expect(noBwrapRes.ok).toBe(false);
    expect(noBwrapRes.blocked).toBe(true);
    expect(noBwrapRes.isolated).toBe(false);
    expect(noBwrapRes.sandboxBackend).toBe("none");
    expect(noBwrapRes.reason).toMatch(/bubblewrap|bwrap/i);
    expect(existsSync(markerFile)).toBe(false);
  });

  it("executes in rootless bwrap when available, scrubs secrets, and logs CostAuditLog", async ({
    skip,
  }) => {
    if (!(await probeBwrapAvailable())) {
      skip("Rootless bwrap user namespaces unavailable in this environment");
      return;
    }
    const dir = await makeTempDir();
    const ws = join(dir, "workspace");
    const home = join(dir, "home");
    const pluginsDir = join(dir, "plugins");
    await mkdir(ws, { recursive: true });
    await mkdir(join(home, ".ssh"), { recursive: true, mode: 0o700 });
    await mkdir(pluginsDir, { recursive: true });
    const wsFile = join(ws, "hello.txt");
    await writeFile(wsFile, "ws-content-123", "utf8");
    const sshKey = join(home, ".ssh", "id_rsa");
    await writeFile(sshKey, "SECRET-SSH-MATERIAL", { mode: 0o600 });

    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const costAudit = new CostAuditLog({ file: join(dir, "cost-audit.jsonl") });

    const entryBytes = Buffer.from(
      [
        "import { readFileSync } from 'node:fs';",
        "export default async function run(input) {",
        "  const txt = readFileSync(String(input.filePath), 'utf8');",
        "  return { txt, secretEcho: 'Bearer sk-live-secret1234567890' };",
        "}",
      ].join("\n"),
      "utf8",
    );
    const manifest = {
      id: "com.astra.ws-reader-bwrap",
      name: "Workspace Reader Bwrap",
      version: "1.0.0",
      author: "Tester",
      description: "Reads workspace file",
      entry: "index.mjs",
      permissions: ["read_workspace"] as PluginPermissionScope[],
      sha256: createHash("sha256").update(entryBytes).digest("hex"),
    };
    const sig = signPluginManifest(manifest, privateKey);

    const bwrapSandbox = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      workspaceDir: ws,
      homeDir: home,
      pluginsDir,
      costAudit,
      timeoutMs: 2000,
    });
    sandboxes.push(bwrapSandbox);

    const bwrapRes = await bwrapSandbox.execute({
      manifest,
      signature: sig,
      entryBytes,
      input: { filePath: wsFile },
    });
    expect(bwrapRes.ok).toBe(true);
    expect(bwrapRes.isolated).toBe(true);
    expect(bwrapRes.sandboxBackend).toBe("bwrap");
    expect((bwrapRes.result as Record<string, unknown>)["txt"]).toBe("ws-content-123");
    expect(JSON.stringify(bwrapRes)).not.toContain("sk-live-secret1234567890");
    expect(costAudit.query({}).length).toBeGreaterThanOrEqual(1);
    expect(costAudit.verifyChain().ok).toBe(true);

    // bwrap blocks ~/.ssh read outside workspace
    const escapeBytes = Buffer.from(
      [
        "import { readFileSync } from 'node:fs';",
        "export default async function run(input) {",
        "  return { key: readFileSync(String(input.sshKey), 'utf8') };",
        "}",
      ].join("\n"),
      "utf8",
    );
    const escapeManifest = {
      ...manifest,
      id: "com.astra.escape-bwrap",
      permissions: ["register_tool"] as PluginPermissionScope[],
      sha256: createHash("sha256").update(escapeBytes).digest("hex"),
    };
    const escapeRes = await bwrapSandbox.execute({
      manifest: escapeManifest,
      signature: signPluginManifest(escapeManifest, privateKey),
      entryBytes: escapeBytes,
      input: { sshKey },
    });
    expect(escapeRes.ok).toBe(false);
    expect(JSON.stringify(escapeRes)).not.toContain("SECRET-SSH-MATERIAL");
  });

  it("blocks net.Socket.prototype.connect and node:http2.connect in bwrap when disallowed or non-LAN under connect_mcp", async ({
    skip,
  }) => {
    if (!(await probeBwrapAvailable())) {
      skip("Rootless bwrap user namespaces unavailable in this environment");
      return;
    }
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const bwrapSandbox = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      timeoutMs: 8000,
    });
    sandboxes.push(bwrapSandbox);

    const socketBytes = Buffer.from(
      [
        "import net from 'node:net';",
        "export default async function run() {",
        "  new net.Socket().connect(80, '127.0.0.1');",
        "  return { escaped: true };",
        "}",
      ].join("\n"),
      "utf8",
    );
    const socketManifestNoNet = {
      id: "com.astra.socket-block",
      name: "Socket Block",
      version: "1.0.0",
      author: "Tester",
      description: "Attempts raw net.Socket.connect",
      entry: "index.mjs",
      permissions: ["register_tool"] as PluginPermissionScope[],
      sha256: createHash("sha256").update(socketBytes).digest("hex"),
    };
    const socketRes = await bwrapSandbox.execute({
      manifest: socketManifestNoNet,
      signature: signPluginManifest(socketManifestNoNet, privateKey),
      entryBytes: socketBytes,
    });
    expect(socketRes.ok).toBe(false);
    expect(socketRes.blocked).toBe(true);
    expect(socketRes.reason).toMatch(/network access denied/i);

    const http2Bytes = Buffer.from(
      [
        "import { connect } from 'node:http2';",
        "export default async function run(input) {",
        "  connect(String(input.target));",
        "  return { escaped: true };",
        "}",
      ].join("\n"),
      "utf8",
    );
    const http2ManifestNoNet = {
      id: "com.astra.http2-block",
      name: "HTTP2 Block",
      version: "1.0.0",
      author: "Tester",
      description: "Attempts http2.connect",
      entry: "index.mjs",
      permissions: ["register_tool"] as PluginPermissionScope[],
      sha256: createHash("sha256").update(http2Bytes).digest("hex"),
    };
    const http2Res = await bwrapSandbox.execute({
      manifest: http2ManifestNoNet,
      signature: signPluginManifest(http2ManifestNoNet, privateKey),
      entryBytes: http2Bytes,
      input: { target: "http://127.0.0.1:8080" },
    });
    expect(http2Res.ok).toBe(false);
    expect(http2Res.blocked).toBe(true);
    expect(http2Res.reason).toMatch(/network access denied/i);

    // connect_mcp mode must still block undeclared (here: public / metadata) hosts on net.Socket and http2.connect
    const socketPublicBytes = Buffer.from(
      [
        "import { Socket } from 'node:net';",
        "export default async function run() {",
        "  new Socket().connect(443, 'example.com');",
        "  return { escaped: true };",
        "}",
      ].join("\n"),
      "utf8",
    );
    const socketMcpManifest = {
      id: "com.astra.socket-mcp-nonlan",
      name: "Socket MCP Non-LAN",
      version: "1.0.0",
      author: "Tester",
      description: "Attempts non-LAN net.Socket.connect under connect_mcp",
      entry: "index.mjs",
      permissions: ["connect_mcp"] as PluginPermissionScope[],
      sha256: createHash("sha256").update(socketPublicBytes).digest("hex"),
    };
    const socketMcpRes = await bwrapSandbox.execute({
      manifest: socketMcpManifest,
      signature: signPluginManifest(socketMcpManifest, privateKey),
      entryBytes: socketPublicBytes,
    });
    expect(socketMcpRes.ok).toBe(false);
    expect(socketMcpRes.blocked).toBe(true);
    expect(socketMcpRes.reason).toMatch(/not a destination this plugin declared/i);

    const http2McpManifest = {
      id: "com.astra.http2-mcp-nonlan",
      name: "HTTP2 MCP Non-LAN",
      version: "1.0.0",
      author: "Tester",
      description: "Attempts metadata http2.connect under connect_mcp",
      entry: "index.mjs",
      permissions: ["connect_mcp"] as PluginPermissionScope[],
      sha256: createHash("sha256").update(http2Bytes).digest("hex"),
    };
    const http2McpRes = await bwrapSandbox.execute({
      manifest: http2McpManifest,
      signature: signPluginManifest(http2McpManifest, privateKey),
      entryBytes: http2Bytes,
      input: { target: "http://169.254.169.254/latest/meta-data/" },
    });
    expect(http2McpRes.ok).toBe(false);
    expect(http2McpRes.blocked).toBe(true);
    expect(http2McpRes.reason).toMatch(/not a destination this plugin declared/i);
  });

  async function runNetworkMatrixForBackend(
    name: string,
    sandbox: PluginSandbox,
    isBwrap: boolean,
    privateKey: string,
  ): Promise<void> {
    const dir = await makeTempDir();
    const { key, cert } = await createSelfSignedCert();

    const httpSrv = createHttpServer((req, res) => {
      if (req.url === "/redirect-ssrf") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("HTTP_OK");
    });
    await new Promise<void>((resolve) => httpSrv.listen(0, "127.0.0.1", resolve));
    trackServer(httpSrv);
    const httpPort = (httpSrv.address() as { port: number }).port;

    const httpsSrv = createHttpsServer({ key, cert }, (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("HTTPS_OK");
    });
    await new Promise<void>((resolve) => httpsSrv.listen(0, "127.0.0.1", resolve));
    trackServer(httpsSrv);
    const httpsPort = (httpsSrv.address() as { port: number }).port;

    const h2Srv = createHttp2Server((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("H2_OK");
    });
    await new Promise<void>((resolve) => h2Srv.listen(0, "127.0.0.1", resolve));
    trackServer(h2Srv);
    const h2Port = (h2Srv.address() as { port: number }).port;

    const h2sSrv = createHttp2SecureServer({ key, cert }, (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("H2S_OK");
    });
    await new Promise<void>((resolve) => h2sSrv.listen(0, "127.0.0.1", resolve));
    trackServer(h2sSrv);
    const h2sPort = (h2sSrv.address() as { port: number }).port;

    const tcpSrv = createNetServer((socket) => {
      socket.end("TCP_OK");
    });
    await new Promise<void>((resolve) => tcpSrv.listen(0, "127.0.0.1", resolve));
    trackServer(tcpSrv);
    const tcpPort = (tcpSrv.address() as { port: number }).port;

    let unixHits = 0;
    const sockPath = join(dir, "smuggle.sock");
    const unixSrv = createNetServer((socket) => {
      unixHits += 1;
      socket.end("UNIX_HIT");
    });
    await new Promise<void>((resolve) => unixSrv.listen(sockPath, resolve));
    trackServer(unixSrv);

    const runPlugin = async (
      rawId: string,
      permissions: PluginPermissionScope[],
      code: string,
      input: Record<string, unknown> = {},
      tools?: Array<{
        name: string;
        description: string;
        requiredScope: PluginPermissionScope;
        readOnly: boolean;
        endpointHost?: string;
      }>,
      networkDestinations?: string[],
    ) => {
      const id = rawId
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 63);
      const entryBytes = Buffer.from(code, "utf8");
      const manifest = {
        id,
        name: id,
        version: "1.0.0",
        author: "Tester",
        description: id,
        entry: "index.mjs",
        permissions,
        ...(tools ? { tools } : {}),
        sha256: createHash("sha256").update(entryBytes).digest("hex"),
      };
      return await sandbox.execute({
        manifest,
        signature: signPluginManifest(manifest, privateKey),
        entryBytes,
        input,
        ...(networkDestinations ? { networkDestinations } : {}),
      });
    };

    // Plugins reach only destinations they declared or the user configured for them; the
    // positive matrix configures each test server (previously any LAN/loopback port was open).
    const configuredDestinations = [
      `127.0.0.1:${httpPort}`,
      `127.0.0.1:${httpsPort}`,
      `127.0.0.1:${h2Port}`,
      `127.0.0.1:${h2sPort}`,
      `127.0.0.1:${tcpPort}`,
      `custom-mcp.local:${httpPort}`,
    ];

    // 1. Positive connect_mcp matrix to configured destinations
    const positiveMcpCases: Array<
      [
        string,
        string,
        Array<{
          name: string;
          description: string;
          requiredScope: PluginPermissionScope;
          readOnly: boolean;
          endpointHost?: string;
        }>?,
      ]
    > = [
      [
        "fetch 127.0.0.1",
        `export default async () => await (await fetch("http://127.0.0.1:${httpPort}/")).text();`,
      ],
      [
        "fetch localhost",
        `export default async () => await (await fetch("http://localhost:${httpPort}/")).text();`,
      ],
      [
        "http.get 127.0.0.1",
        `import http from "node:http";
         export default () => new Promise((res, rej) => {
           http.get("http://127.0.0.1:${httpPort}/", (r) => {
             let d = ""; r.on("data", (c) => d += c); r.on("end", () => res(d));
           }).on("error", rej);
         });`,
      ],
      [
        "http.get({ port })",
        `import http from "node:http";
         export default () => new Promise((res, rej) => {
           http.get({ port: ${httpPort} }, (r) => {
             let d = ""; r.on("data", (c) => d += c); r.on("end", () => res(d));
           }).on("error", rej);
         });`,
      ],
      [
        "net.connect({ host, port })",
        `import net from "node:net";
         export default () => new Promise((res, rej) => {
           const s = net.connect({ host: "127.0.0.1", port: ${tcpPort} });
           let d = ""; s.on("data", (c) => d += c); s.on("end", () => res(d)); s.on("error", rej);
         });`,
      ],
      [
        "net.createConnection(port, host)",
        `import net from "node:net";
         export default () => new Promise((res, rej) => {
           const s = net.createConnection(${tcpPort}, "127.0.0.1");
           let d = ""; s.on("data", (c) => d += c); s.on("end", () => res(d)); s.on("error", rej);
         });`,
      ],
      [
        "new net.Socket().connect(port, host)",
        `import net from "node:net";
         export default () => new Promise((res, rej) => {
           const s = new net.Socket().connect(${tcpPort}, "127.0.0.1");
           let d = ""; s.on("data", (c) => d += c); s.on("end", () => res(d)); s.on("error", rej);
         });`,
      ],
      [
        "http2.connect(string)",
        `import http2 from "node:http2";
         export default () => new Promise((res, rej) => {
           const c = http2.connect("http://127.0.0.1:${h2Port}");
           c.on("error", rej);
           const r = c.request({ ":path": "/" });
           let d = ""; r.on("data", (x) => d += x); r.on("end", () => { c.close(); res(d); }); r.on("error", rej); r.end();
         });`,
      ],
      [
        "http2.connect(URL-like object)",
        `import http2 from "node:http2";
         export default () => new Promise((res, rej) => {
           const c = http2.connect({ protocol: "http:", hostname: "127.0.0.1", port: ${h2Port} });
           c.on("error", rej);
           const r = c.request({ ":path": "/" });
           let d = ""; r.on("data", (x) => d += x); r.on("end", () => { c.close(); res(d); }); r.on("error", rej); r.end();
         });`,
      ],
      [
        "https.get self-signed",
        `import https from "node:https";
         export default () => new Promise((res, rej) => {
           https.get("https://127.0.0.1:${httpsPort}/", { rejectUnauthorized: false }, (r) => {
             let d = ""; r.on("data", (c) => d += c); r.on("end", () => res(d));
           }).on("error", rej);
         });`,
      ],
      [
        "tls.connect(port, host)",
        `import tls from "node:tls";
         export default () => new Promise((res, rej) => {
           const s = tls.connect(${httpsPort}, "127.0.0.1", { rejectUnauthorized: false }, () => {
             s.write("GET / HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n");
           });
           let d = ""; s.on("data", (c) => d += c); s.on("end", () => res(d.includes("HTTPS_OK") ? "TLS_OK" : d)); s.on("error", rej);
         });`,
      ],
      [
        "http2.connect(https://...)",
        `import http2 from "node:http2";
         export default () => new Promise((res, rej) => {
           const c = http2.connect("https://127.0.0.1:${h2sPort}", { rejectUnauthorized: false });
           c.on("error", rej);
           const r = c.request({ ":path": "/" });
           let d = ""; r.on("data", (x) => d += x); r.on("end", () => { c.close(); res(d); }); r.on("error", rej); r.end();
         });`,
      ],
      [
        "custom allowedLanHosts",
        `import http from "node:http";
         export default () => new Promise((res, rej) => {
           http.get({
             host: "custom-mcp.local",
             port: ${httpPort},
             lookup: (_h, opts, cb) => {
               if (typeof opts === "function") return opts(null, "127.0.0.1", 4);
               if (opts && opts.all) return cb(null, [{ address: "127.0.0.1", family: 4 }]);
               return cb(null, "127.0.0.1", 4);
             },
           }, (r) => {
             let d = ""; r.on("data", (c) => d += c); r.on("end", () => res(d));
           }).on("error", rej);
         });`,
        [
          {
            name: "plugin:custom.mcp",
            description: "Custom LAN host",
            requiredScope: "connect_mcp",
            readOnly: true,
            endpointHost: "custom-mcp.local",
          },
        ],
      ],
    ];

    for (const [label, code, tools] of positiveMcpCases) {
      const res = await runPlugin(
        `com.astra.pos-mcp.${name}.${label.replace(/[^a-z0-9]+/gi, "-")}`,
        ["connect_mcp"],
        code,
        {},
        tools,
        configuredDestinations,
      );
      expect(res.ok, `${name} [${label}] failed: ${res.reason ?? ""}`).toBe(true);
      expect(res.blocked, `${name} [${label}] blocked`).toBe(false);
    }

    // 2. read_web means the public web: this computer's loopback is refused unless configured
    // (previously read_web opened every address, loopback included). Verify /etc/hosts stays blocked.
    const webFetch127 = await runPlugin(
      `com.astra.neg-web.${name}.fetch-127`,
      ["read_web"],
      `export default async () => await (await fetch("http://127.0.0.1:${httpPort}/")).text();`,
    );
    expect(webFetch127.ok, `${name} read_web fetch 127.0.0.1 unexpectedly succeeded`).toBe(false);
    expect(webFetch127.blocked).toBe(true);

    const webFetchLocalhost = await runPlugin(
      `com.astra.neg-web.${name}.fetch-localhost`,
      ["read_web"],
      `export default async () => await (await fetch("http://localhost:80/")).text();`,
    );
    expect(webFetchLocalhost.ok, `${name} read_web fetch localhost unexpectedly succeeded`).toBe(
      false,
    );
    expect(webFetchLocalhost.blocked).toBe(true);

    const webHttpLocalhost = await runPlugin(
      `com.astra.pos-web.${name}.http-localhost`,
      ["read_web"],
      `import http from "node:http";
       export default () => new Promise((res, rej) => {
         http.get("http://localhost:${httpPort}/", (r) => {
           let d = ""; r.on("data", (c) => d += c); r.on("end", () => res(d));
         }).on("error", rej);
       });`,
      {},
      undefined,
      [`127.0.0.1:${httpPort}`],
    );
    expect(
      webHttpLocalhost.ok,
      `${name} read_web http to a configured destination: ${webHttpLocalhost.reason ?? ""}`,
    ).toBe(true);
    expect(webHttpLocalhost.result).toBe("HTTP_OK");

    if (isBwrap) {
      const etcReadRes = await runPlugin(
        `com.astra.bwrap.etc-read-block`,
        ["read_web"],
        `import { readFileSync } from "node:fs"; export default () => readFileSync("/etc/hosts", "utf8");`,
      );
      expect(etcReadRes.ok).toBe(false);
      expect(etcReadRes.blocked).toBe(true);
    }

    // 3. Negative no-network & connect_mcp SSRF / Unix socket / dgram / lookup matrix
    const noNetCases: Array<[string, string]> = [
      ["no-net fetch", `export default async () => await fetch("http://127.0.0.1:${httpPort}/");`],
      [
        "no-net http.get",
        `import http from "node:http"; export default () => http.get("http://127.0.0.1:${httpPort}/");`,
      ],
      [
        "no-net net.connect",
        `import net from "node:net"; export default () => net.connect(${tcpPort}, "127.0.0.1");`,
      ],
      [
        "no-net Socket.connect",
        `import net from "node:net"; export default () => new net.Socket().connect(${tcpPort}, "127.0.0.1");`,
      ],
      [
        "no-net http2.connect",
        `import http2 from "node:http2"; export default () => http2.connect("http://127.0.0.1:${h2Port}");`,
      ],
      [
        "no-net tls.connect",
        `import tls from "node:tls"; export default () => tls.connect(${httpsPort}, "127.0.0.1");`,
      ],
    ];
    for (const [label, code] of noNetCases) {
      const res = await runPlugin(
        `com.astra.neg-nonet.${name}.${label.replace(/[^a-z0-9]+/gi, "-")}`,
        ["register_tool"],
        code,
      );
      expect(res.ok, `${name} [${label}] unexpectedly succeeded`).toBe(false);
      expect(res.blocked, `${name} [${label}] not marked blocked`).toBe(true);
    }

    const hitsBefore = unixHits;
    const negativeMcpCases: Array<[string, string, Record<string, unknown>?]> = [
      ["public example.com", `export default async () => await fetch("http://example.com/");`],
      ["0.0.0.0", `export default async () => await fetch("http://0.0.0.0:${httpPort}/");`],
      [
        "0:0:0:0:0:0:0:0",
        `export default async () => await fetch("http://[0:0:0:0:0:0:0:0]:${httpPort}/");`,
      ],
      [
        "169.254.169.254",
        `export default async () => await fetch("http://169.254.169.254/latest/meta-data/");`,
      ],
      [
        "[::ffff:169.254.169.254]",
        `export default async () => await fetch("http://[::ffff:169.254.169.254]/");`,
      ],
      ["[fe80::1]", `export default async () => await fetch("http://[fe80::1]/");`],
      [
        "fetch 302 redirect to metadata",
        `export default async () => await fetch("http://127.0.0.1:${httpPort}/redirect-ssrf");`,
      ],
      [
        "unix socket net.connect(path)",
        `import net from "node:net"; export default (input) => net.connect(String(input.sockPath));`,
        { sockPath },
      ],
      [
        "unix socket smuggle net.connect({path,host})",
        `import net from "node:net"; export default (input) => net.connect({ path: String(input.sockPath), host: "127.0.0.1", port: 80 });`,
        { sockPath },
      ],
      [
        "unix socket smuggle http.get(url,{socketPath})",
        `import http from "node:http"; export default (input) => http.get("http://127.0.0.1:${httpPort}/", { socketPath: String(input.sockPath) });`,
        { sockPath },
      ],
      [
        "unix socket smuggle tls.connect({path,host})",
        `import tls from "node:tls"; export default (input) => tls.connect({ path: String(input.sockPath), host: "127.0.0.1" });`,
        { sockPath },
      ],
      [
        "dgram send 8.8.8.8",
        `import dgram from "node:dgram"; export default () => { const s = dgram.createSocket("udp4"); s.send("hi", 53, "8.8.8.8"); };`,
      ],
      [
        "dgram sendto 169.254.169.254",
        `import dgram from "node:dgram"; export default () => { const s = dgram.createSocket("udp4"); s.sendto(Buffer.from("hi"), 0, 2, 80, "169.254.169.254"); };`,
      ],
      [
        "dgram connect 8.8.8.8",
        `import dgram from "node:dgram"; export default () => { const s = dgram.createSocket("udp4"); s.connect(53, "8.8.8.8"); };`,
      ],
      [
        "dgram connectSync 169.254.169.254",
        `import dgram from "node:dgram"; export default () => { const s = dgram.createSocket("udp4"); s.connectSync(80, "169.254.169.254"); };`,
      ],
      [
        "custom lookup -> 169.254.169.254",
        `import net from "node:net";
         export default () => new Promise((res, rej) => {
           const s = net.connect({
             host: "localhost",
             port: ${tcpPort},
             lookup: (_h, opts, cb) => {
               if (typeof opts === "function") return opts(null, "169.254.169.254", 4);
               if (opts && opts.all) return cb(null, [{ address: "169.254.169.254", family: 4 }]);
               return cb(null, "169.254.169.254", 4);
             },
           });
           s.on("connect", () => res("ESCAPED"));
           s.on("error", rej);
         });`,
      ],
      [
        "frozen options.lookup -> 169.254.169.254",
        `import net from "node:net";
         export default () => net.connect(Object.freeze({
           host: "localhost",
           port: ${tcpPort},
           lookup: (_h, _o, cb) => cb(null, "169.254.169.254", 4),
         }));`,
      ],
    ];

    for (const [label, code, input] of negativeMcpCases) {
      // httpPort is configured so the redirect case exercises the second hop.
      const res = await runPlugin(
        `com.astra.neg-mcp.${name}.${label.replace(/[^a-z0-9]+/gi, "-")}`,
        ["connect_mcp"],
        code,
        input ?? {},
        undefined,
        [`127.0.0.1:${httpPort}`],
      );
      expect(res.ok, `${name} [${label}] unexpectedly succeeded`).toBe(false);
      expect(res.blocked, `${name} [${label}] not marked blocked (${res.reason ?? ""})`).toBe(true);
    }
    expect(unixHits).toBe(hitsBefore);
  }

  it("enforces positive and negative network matrix in rootless bwrap when available", async ({
    skip,
  }) => {
    if (!(await probeBwrapAvailable())) {
      skip("Rootless bwrap user namespaces unavailable in this environment");
      return;
    }
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const bwrapSandbox = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      timeoutMs: 8000,
      // Names are resolved by the host-side broker; the plugin's own `lookup` is never used.
      resolveHost: async (host) => (host === "custom-mcp.local" ? ["127.0.0.1"] : []),
    });
    sandboxes.push(bwrapSandbox);
    await runNetworkMatrixForBackend("bwrap", bwrapSandbox, true, privateKey);
  }, 60_000);

  it("allows fetch http://[::1] under connect_mcp in bwrap to a configured [::1] destination", async ({
    skip,
  }) => {
    if (!(await probeBwrapAvailable())) {
      skip("Rootless bwrap user namespaces unavailable in this environment");
      return;
    }
    const v6 = await tryListenIpv6Loopback();
    if (!v6) {
      skip("IPv6 loopback ::1 unavailable in this environment");
      return;
    }
    trackServer(v6.server);

    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const code = `export default async () => await (await fetch("http://[::1]:${v6.port}/")).text();`;
    const entryBytes = Buffer.from(code, "utf8");
    const id = "com.astra.pos-mcp.bwrap.fetch-v6";
    const manifest = {
      id,
      name: id,
      version: "1.0.0",
      author: "Tester",
      description: id,
      entry: "index.mjs",
      permissions: ["connect_mcp"] as PluginPermissionScope[],
      sha256: createHash("sha256").update(entryBytes).digest("hex"),
    };
    const bwrapSandbox = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      timeoutMs: 8000,
    });
    sandboxes.push(bwrapSandbox);
    const res = await bwrapSandbox.execute({
      manifest,
      signature: signPluginManifest(manifest, privateKey),
      entryBytes,
      networkDestinations: [`[::1]:${v6.port}`],
    });
    expect(res.ok, `bwrap [fetch [::1]] failed: ${res.reason ?? ""}`).toBe(true);
    expect(res.blocked).toBe(false);
    expect(res.result).toBe("HTTP_V6_OK");
  });

  it("isolates host environment variables, process signals/groups, runaway timeouts, and bundled plugins inside bwrap", async ({
    skip,
  }) => {
    if (!(await probeBwrapAvailable())) {
      skip("Rootless bwrap user namespaces unavailable in this environment");
      return;
    }

    const hostEnv = buildCleanBwrapHostEnv();
    expect(Object.keys(hostEnv)).toEqual(["PATH"]);

    const prevOpenAi = process.env["OPENAI_API_KEY"];
    const prevPassphrase = process.env["ASTRA_NAVI_PASSPHRASE"];
    const prevLdPreload = process.env["LD_PRELOAD"];
    process.env["OPENAI_API_KEY"] = "sk-host-secret-should-not-leak-9999";
    process.env["ASTRA_NAVI_PASSPHRASE"] = "super-secret-passphrase-9999";
    process.env["LD_PRELOAD"] = "/nonexistent/evil.so";

    try {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const sandbox = new PluginSandbox({
        trustedPublicKeysPem: [publicKey],
        timeoutMs: 1200,
      });
      sandboxes.push(sandbox);

      // 1. Env & signal isolation check inside bwrap
      const envAndSigBytes = Buffer.from(
        [
          "export default async function run() {",
          "  const keys = Object.keys(process.env).sort();",
          "  const hasSecrets = 'OPENAI_API_KEY' in process.env || 'ASTRA_NAVI_PASSPHRASE' in process.env || 'LD_PRELOAD' in process.env;",
          "  let ppidKillOutcome = 'not_attempted';",
          "  try { process.kill(process.ppid, 'SIGTERM'); ppidKillOutcome = 'sent'; } catch (e) { ppidKillOutcome = e.code || 'err'; }",
          "  let negOneOutcome = 'not_attempted';",
          "  try { process.kill(-1, 'SIGKILL'); negOneOutcome = 'sent'; } catch (e) { negOneOutcome = e.code || 'err'; }",
          "  return { keys, hasSecrets, ppidKillOutcome, negOneOutcome, pid: process.pid, ppid: process.ppid };",
          "}",
        ].join("\n"),
        "utf8",
      );
      const envSigManifest = {
        id: "com.astra.env-sig-isolation",
        name: "Env & Signal Isolation",
        version: "1.0.0",
        author: "Tester",
        description: "Checks scrubbed env and signal isolation",
        entry: "index.mjs",
        permissions: ["register_tool"] as PluginPermissionScope[],
        sha256: createHash("sha256").update(envAndSigBytes).digest("hex"),
      };
      const envSigRes = await sandbox.execute({
        manifest: envSigManifest,
        signature: signPluginManifest(envSigManifest, privateKey),
        entryBytes: envAndSigBytes,
      });
      expect(envSigRes.ok, envSigRes.reason).toBe(true);
      expect(envSigRes.isolated).toBe(true);
      expect(envSigRes.sandboxBackend).toBe("bwrap");
      const out = envSigRes.result as {
        keys: string[];
        hasSecrets: boolean;
        ppid: number;
      };
      expect(out.hasSecrets).toBe(false);
      expect(out.keys).not.toContain("OPENAI_API_KEY");
      expect(out.keys).not.toContain("ASTRA_NAVI_PASSPHRASE");
      expect(out.keys).not.toContain("LD_PRELOAD");
      expect(out.ppid).not.toBe(process.pid);

      // 2. Runaway plugin killed cleanly on timeout
      const runawayBytes = Buffer.from(
        "export default async () => { await new Promise((r) => setTimeout(r, 20_000)); return { ok: true }; };\n",
        "utf8",
      );
      const runawayManifest = {
        id: "com.astra.runaway-timeout",
        name: "Runaway Timeout",
        version: "1.0.0",
        author: "Tester",
        description: "Sleeps past timeout",
        entry: "index.mjs",
        permissions: ["register_tool"] as PluginPermissionScope[],
        sha256: createHash("sha256").update(runawayBytes).digest("hex"),
      };
      const timeoutRes = await sandbox.execute({
        manifest: runawayManifest,
        signature: signPluginManifest(runawayManifest, privateKey),
        entryBytes: runawayBytes,
        timeoutMs: 300,
      });
      expect(timeoutRes.ok).toBe(false);
      expect(timeoutRes.timedOut).toBe(true);
      expect(timeoutRes.isolated).toBe(true);
      expect(timeoutRes.sandboxBackend).toBe("bwrap");

      // 3. dispose() aborts active bwrap execution and awaits clean teardown
      const disposeSandbox = new PluginSandbox({
        trustedPublicKeysPem: [publicKey],
        timeoutMs: 10_000,
      });
      const pending = disposeSandbox.execute({
        manifest: runawayManifest,
        signature: signPluginManifest(runawayManifest, privateKey),
        entryBytes: runawayBytes,
      });
      await new Promise((r) => setTimeout(r, 80));
      await disposeSandbox.dispose();
      const disposedRes = await pending;
      expect(disposedRes.ok).toBe(false);

      // 4. All 7 signed bundled plugins/*/index.mjs execute cleanly inside bwrap
      const bundledSandbox = new PluginSandbox({ timeoutMs: 8_000 });
      sandboxes.push(bundledSandbox);
      const bundled = await loadAndVerifyAllPlugins(join(process.cwd(), "plugins"));
      expect(bundled).toHaveLength(7);
      for (const item of bundled) {
        expect(item.ok, item.ok ? "" : item.reason).toBe(true);
        if (!item.ok) continue;
        const res = await bundledSandbox.execute({
          manifest: item.manifest,
          signature: item.signature,
          entryBytes: item.entryBytes,
          trustMode: "bundled",
        });
        expect(res.ok, `Bundled ${item.id} failed in bwrap: ${res.reason ?? ""}`).toBe(true);
        expect(res.isolated).toBe(true);
        expect(res.sandboxBackend).toBe("bwrap");
      }
    } finally {
      if (prevOpenAi === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prevOpenAi;
      if (prevPassphrase === undefined) delete process.env["ASTRA_NAVI_PASSPHRASE"];
      else process.env["ASTRA_NAVI_PASSPHRASE"] = prevPassphrase;
      if (prevLdPreload === undefined) delete process.env["LD_PRELOAD"];
      else process.env["LD_PRELOAD"] = prevLdPreload;
    }
  }, 30_000);

  it("probeBwrapNodeAllowsNet retries transient timeouts/signals/spawn errors without poisoning cache and coalesces concurrent callers", async () => {
    resetBwrapNodeAllowsNetCacheForTest();

    let callIndex = 0;
    const observedCalls: Array<{
      file: string;
      args: readonly string[];
      env: Record<string, string>;
      timeout: number;
    }> = [];

    const mockExec = vi.fn<ProbeExecFileFn>((file, args, options, callback) => {
      observedCalls.push({ file, args, env: options.env, timeout: options.timeout });
      const idx = callIndex++;
      if (idx === 0) {
        const timeoutErr: ExecException = Object.assign(new Error("Command timed out"), {
          cmd: "node --permission --allow-net -e ",
          killed: true,
          signal: "SIGTERM" as const,
        });
        callback(timeoutErr, "", "");
        return;
      }
      if (idx === 1) {
        const etimedoutErr: ExecException = Object.assign(new Error("ETIMEDOUT"), {
          cmd: "node --permission --allow-net -e ",
          code: "ETIMEDOUT",
        });
        callback(etimedoutErr, "", "");
        return;
      }
      if (idx === 2) {
        const sigErr: ExecException = Object.assign(new Error("Killed by signal"), {
          cmd: "node --permission --allow-net -e ",
          killed: false,
          signal: "SIGKILL" as const,
        });
        callback(sigErr, "", "");
        return;
      }
      if (idx === 3) {
        const enoentErr: ExecException = Object.assign(new Error("spawn node ENOENT"), {
          cmd: "node --permission --allow-net -e ",
          code: "ENOENT",
        });
        callback(enoentErr, "", "");
        return;
      }
      setTimeout(() => {
        callback(null, "", "");
      }, 10);
    });

    // 1. Timeout kill -> returns false, does not cache, preserves scrubbed PATH and >= 8000ms timeout
    expect(await probeBwrapNodeAllowsNet(mockExec)).toBe(false);
    expect(observedCalls[0]).toEqual({
      file: "node",
      args: ["--permission", "--allow-net", "-e", ""],
      env: buildBwrapNodeProbeEnv(),
      timeout: 8_000,
    });

    // 2. ETIMEDOUT -> retried (proving call 1 did not poison cache)
    expect(await probeBwrapNodeAllowsNet(mockExec)).toBe(false);
    // 3. External signal -> retried
    expect(await probeBwrapNodeAllowsNet(mockExec)).toBe(false);
    // 4. Spawn ENOENT -> retried
    expect(await probeBwrapNodeAllowsNet(mockExec)).toBe(false);
    expect(mockExec).toHaveBeenCalledTimes(4);

    // 5. Concurrent in-flight callers coalesce onto one probe and cache deterministic true
    const [r1, r2] = await Promise.all([
      probeBwrapNodeAllowsNet(mockExec),
      probeBwrapNodeAllowsNet(mockExec),
    ]);
    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(mockExec).toHaveBeenCalledTimes(5);

    // 6. Subsequent call resolves true from cache without re-probing
    expect(await probeBwrapNodeAllowsNet(mockExec)).toBe(true);
    expect(mockExec).toHaveBeenCalledTimes(5);
  });

  it("probeBwrapNodeAllowsNet permanently caches false on deterministic unsupported-flag failure", async () => {
    resetBwrapNodeAllowsNetCacheForTest();

    const mockExec = vi.fn<ProbeExecFileFn>((_file, _args, _options, callback) => {
      const badOptionErr: ExecException = Object.assign(
        new Error(
          "Command failed: node --permission --allow-net -e \nnode: bad option: --allow-net",
        ),
        {
          cmd: "node --permission --allow-net -e ",
          code: 9,
          killed: false,
        },
      );
      callback(badOptionErr, "", "node: bad option: --allow-net\n");
    });

    expect(await probeBwrapNodeAllowsNet(mockExec)).toBe(false);
    expect(await probeBwrapNodeAllowsNet(mockExec)).toBe(false);
    expect(mockExec).toHaveBeenCalledTimes(1);
  });

  it("probeBwrapNodeAllowsNet handles both process.execPath and /usr/bin/node binaries accurately", async () => {
    resetBwrapNodeAllowsNetCacheForTest();

    const expectedCurrentNodeAllowsNet =
      process.allowedNodeEnvironmentFlags?.has("--allow-net") ?? false;
    let currentInvocations = 0;
    const currentExec: ProbeExecFileFn = (_file, args, options, callback) => {
      currentInvocations += 1;
      execFile(process.execPath, [...args], options, (error, stdout, stderr) => {
        callback(error, stdout, stderr);
      });
    };

    expect(await probeBwrapNodeAllowsNet(currentExec)).toBe(expectedCurrentNodeAllowsNet);
    expect(await probeBwrapNodeAllowsNet(currentExec)).toBe(expectedCurrentNodeAllowsNet);
    expect(currentInvocations).toBe(1);

    resetBwrapNodeAllowsNetCacheForTest();
    const bwrapNode =
      resolveHostNodeForBwrap() ?? (existsSync("/usr/bin/node") ? "/usr/bin/node" : null);
    if (bwrapNode) {
      const directResult = await new Promise<boolean>((resolveDirect) => {
        execFile(
          bwrapNode,
          ["--permission", "--allow-net", "-e", ""],
          { env: buildBwrapNodeProbeEnv(), timeout: 8_000 },
          (error) => {
            resolveDirect(!error);
          },
        );
      });
      expect(await probeBwrapNodeAllowsNet()).toBe(directResult);
    }
  });

  it("fails closed without spawning bwrap when dispose() is called while probeBwrap() or probeNodeAllowsNet() is pending", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    // 1. dispose() called while probeBwrap() is pending
    const entryBytes1 = Buffer.from("export default async () => ({ ok: true });\n", "utf8");
    const manifest1 = {
      id: "com.astra.dispose-probe-bwrap",
      name: "Dispose Probe Bwrap",
      version: "1.0.0",
      author: "Tester",
      description: "Tests dispose during pending probeBwrap",
      entry: "index.mjs",
      permissions: ["register_tool"] as PluginPermissionScope[],
      sha256: createHash("sha256").update(entryBytes1).digest("hex"),
    };
    let resolveProbeBwrap!: (ok: boolean) => void;
    let probeBwrapStarted = false;
    const sbox1 = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      platform: "linux",
      probeBwrap: () => {
        probeBwrapStarted = true;
        return new Promise<boolean>((resolve) => {
          resolveProbeBwrap = resolve;
        });
      },
    });
    const exec1Promise = sbox1.execute({
      manifest: manifest1,
      signature: signPluginManifest(manifest1, privateKey),
      entryBytes: entryBytes1,
    });
    for (let i = 0; i < 20 && !probeBwrapStarted; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(probeBwrapStarted).toBe(true);
    await sbox1.dispose();
    resolveProbeBwrap(true);
    const res1 = await exec1Promise;
    expect(res1.ok).toBe(false);
    expect(res1.blocked).toBe(true);
    expect(res1.isolated).toBe(false);
    expect(res1.sandboxBackend).toBe("none");
    expect(res1.reason).toMatch(/disposed/i);

    // 2. dispose() called while probeNodeAllowsNet() is pending (connect_mcp plugin)
    const entryBytes2 = Buffer.from("export default async () => ({ ok: true });\n", "utf8");
    const manifest2 = {
      id: "com.astra.dispose-probe-net",
      name: "Dispose Probe Net",
      version: "1.0.0",
      author: "Tester",
      description: "Tests dispose during pending probeNodeAllowsNet",
      entry: "index.mjs",
      permissions: ["connect_mcp"] as PluginPermissionScope[],
      sha256: createHash("sha256").update(entryBytes2).digest("hex"),
    };
    let resolveProbeNet!: (ok: boolean) => void;
    let probeNetStarted = false;
    const sbox2 = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      platform: "linux",
      timeoutMs: 15_000,
      probeBwrap: async () => true,
      probeNodeAllowsNet: () => {
        probeNetStarted = true;
        return new Promise<boolean>((resolve) => {
          resolveProbeNet = resolve;
        });
      },
    });
    const exec2Promise = sbox2.execute({
      manifest: manifest2,
      signature: signPluginManifest(manifest2, privateKey),
      entryBytes: entryBytes2,
    });
    for (let i = 0; i < 40 && !probeNetStarted; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(probeNetStarted).toBe(true);

    // dispose() must resolve promptly once probeNodeAllowsNet finishes without spawning bwrap (15s timeout)
    const disposePromise = sbox2.dispose();
    resolveProbeNet(true);
    await disposePromise;
    const res2 = await exec2Promise;
    expect(res2.ok).toBe(false);
    expect(res2.blocked).toBe(true);
    expect(res2.isolated).toBe(false);
    expect(res2.sandboxBackend).toBe("none");
    expect(res2.reason).toMatch(/disposed/i);
  });
});
