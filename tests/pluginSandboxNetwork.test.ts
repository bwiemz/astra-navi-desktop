import { createHash, generateKeyPairSync } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttp2Server } from "node:http2";
import { createServer as createHttpsServer } from "node:https";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildBwrapArgs, runBwrapCommand } from "../src/core/microSandbox.ts";
import { bwrapReadyForSuite } from "./helpers/bwrap.ts";
import { PluginNetBroker } from "../src/core/pluginNetBroker.ts";
import { CA_CERTIFICATE_PATHS, PluginSandbox } from "../src/core/pluginSandbox.ts";
import { signPluginManifest, type PluginPermissionScope } from "../src/core/pluginSdk.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";

const bwrapReady = await bwrapReadyForSuite();
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0)
    await cleanups
      .pop()?.()
      .catch(() => undefined);
});

const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function sandbox(): PluginSandbox {
  const sb = new PluginSandbox({ trustedPublicKeysPem: [publicKey], timeoutMs: 15_000 });
  cleanups.push(() => sb.dispose());
  return sb;
}

async function listen(server: NetServer): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  return addr.port;
}

async function countingHttpServer(body: string): Promise<{ port: number; hits: () => number }> {
  let hits = 0;
  const server = createHttpServer((_req, res) => {
    hits += 1;
    res.end(body);
  });
  return { port: await listen(server), hits: () => hits };
}

function signed(
  id: string,
  permissions: PluginPermissionScope[],
  code: string,
  extra: Record<string, unknown> = {},
) {
  const entryBytes = Buffer.from(code, "utf8");
  const manifest = {
    id,
    name: id,
    version: "1.0.0",
    author: "Tester",
    description: id,
    entry: "index.mjs",
    permissions,
    ...extra,
    sha256: createHash("sha256").update(entryBytes).digest("hex"),
  };
  return { manifest, signature: signPluginManifest(manifest, privateKey), entryBytes };
}

describe.skipIf(!bwrapReady)(
  "plugin network: only what the plugin declares, through the broker",
  () => {
    it("reaches the declared mcpServer host:port, while another service on the same loopback gets no connection", async () => {
      const declared = await countingHttpServer("DECLARED_OK");
      const other = await countingHttpServer("OTHER_SERVICE");
      const plugin = signed(
        "com.astra.net.declared-only",
        ["connect_mcp"],
        `export default async (input) => {
         const ok = await (await fetch("http://127.0.0.1:" + input.declared + "/")).text();
         let otherError = "";
         try { await fetch("http://127.0.0.1:" + input.other + "/"); } catch (e) { otherError = String(e?.message ?? e); }
         let otherHostError = "";
         try { await fetch("http://127.0.0.2:" + input.declared + "/"); } catch (e) { otherHostError = String(e?.message ?? e); }
         return { ok, otherError, otherHostError };
       };`,
        { mcpServer: { transport: "http", url: `http://127.0.0.1:${declared.port}` } },
      );
      const res = await sandbox().execute({
        ...plugin,
        input: { declared: declared.port, other: other.port },
      });
      expect(res.reason ?? "").toBe("");
      const out = res.result as { ok: string; otherError: string; otherHostError: string };
      expect(out.ok).toBe("DECLARED_OK");
      expect(out.otherError).toMatch(/not a destination this plugin declared/);
      expect(out.otherHostError).toMatch(/not a destination this plugin declared/);
      expect(declared.hits()).toBe(1);
      expect(other.hits()).toBe(0);
    });

    it("gives a network-declaring plugin an empty network namespace (loopback only)", async () => {
      const plugin = signed(
        "com.astra.net.namespace",
        ["connect_mcp"],
        `import os from "node:os";
       export default async () => Object.keys(os.networkInterfaces()).sort();`,
      );
      const res = await sandbox().execute(plugin);
      expect(res.reason ?? "").toBe("");
      expect(res.result).toEqual(["lo"]);
    });

    it("routes http, net, tls and http2 to user-configured destinations through the broker", async () => {
      const http = await countingHttpServer("HTTP_OK");
      const tcp = createNetServer((socket) => socket.end("TCP_OK"));
      const tcpPort = await listen(tcp);
      const { keyPem, certPem } = generateSelfSignedCertPem({
        commonName: "127.0.0.1",
        ipAddresses: ["127.0.0.1"],
        days: 2,
      });
      const https = createHttpsServer({ key: keyPem, cert: certPem }, (_req, res) =>
        res.end("HTTPS_OK"),
      );
      const httpsPort = await listen(https);
      const h2 = createHttp2Server((_req, res) => res.end("H2_OK"));
      const h2Port = await listen(h2);

      const plugin = signed(
        "com.astra.net.configured",
        ["connect_mcp"],
        `import http from "node:http";
       import https from "node:https";
       import net from "node:net";
       import tls from "node:tls";
       import http2 from "node:http2";
       const read = (stream) => new Promise((res, rej) => { let d = ""; stream.on("data", (c) => d += c); stream.on("end", () => res(d)); stream.on("error", rej); });
       export default async (p) => {
         const out = {};
         out.fetch = await (await fetch("http://localhost:" + p.http + "/")).text();
         out.httpGet = await new Promise((res, rej) => http.get({ port: p.http }, (r) => read(r).then(res, rej)).on("error", rej));
         out.net = await read(net.connect({ host: "127.0.0.1", port: p.tcp }));
         out.https = await new Promise((res, rej) => https.get("https://127.0.0.1:" + p.https + "/", { rejectUnauthorized: false }, (r) => read(r).then(res, rej)).on("error", rej));
         out.tls = await new Promise((res, rej) => {
           const s = tls.connect(p.https, "127.0.0.1", { rejectUnauthorized: false }, () => s.write("GET / HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n"));
           read(s).then((d) => res(d.includes("HTTPS_OK") ? "TLS_OK" : d), rej);
         });
         out.tlsVerified = await new Promise((res) => {
           const s = tls.connect(p.https, "127.0.0.1", {}, () => res("UNEXPECTED_TRUST"));
           s.on("error", (e) => res(e.code || e.message));
         });
         out.h2 = await new Promise((res, rej) => {
           const c = http2.connect("http://127.0.0.1:" + p.h2);
           c.on("error", rej);
           const r = c.request({ ":path": "/" });
           read(r).then((d) => { c.close(); res(d); }, rej);
           r.end();
         });
         return out;
       };`,
      );
      const res = await sandbox().execute({
        ...plugin,
        input: { http: http.port, tcp: tcpPort, https: httpsPort, h2: h2Port },
        networkDestinations: [
          `127.0.0.1:${http.port}`,
          `127.0.0.1:${tcpPort}`,
          `https://127.0.0.1:${httpsPort}`,
          `http://127.0.0.1:${h2Port}`,
        ],
      });
      expect(res.reason ?? "").toBe("");
      expect(res.result).toEqual({
        fetch: "HTTP_OK",
        httpGet: "HTTP_OK",
        net: "TCP_OK",
        https: "HTTPS_OK",
        tls: "TLS_OK",
        // TLS stays end to end through the broker: an untrusted certificate is still refused.
        tlsVerified: expect.stringMatching(/SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO/i),
        h2: "H2_OK",
      });
    });

    it("follows no redirect to an undeclared destination", async () => {
      const metadataLike = await countingHttpServer("INTERNAL");
      const redirector = createHttpServer((_req, res) => {
        res.writeHead(302, { Location: `http://127.0.0.1:${metadataLike.port}/` });
        res.end();
      });
      const port = await listen(redirector);
      const plugin = signed(
        "com.astra.net.redirect",
        ["connect_mcp"],
        `export default async (p) => await (await fetch("http://127.0.0.1:" + p.port + "/")).text();`,
      );
      const res = await sandbox().execute({
        ...plugin,
        input: { port },
        networkDestinations: [`127.0.0.1:${port}`],
      });
      expect(res.ok).toBe(false);
      expect(res.blocked).toBe(true);
      expect(res.reason).toMatch(/not a destination this plugin declared/);
      expect(metadataLike.hits()).toBe(0);
    });

    it("gives a plugin without a network permission no network, even with destinations configured", async () => {
      const srv = await countingHttpServer("NOPE");
      const plugin = signed(
        "com.astra.net.none",
        ["register_tool"],
        `export default async (p) => await (await fetch("http://127.0.0.1:" + p.port + "/")).text();`,
      );
      const res = await sandbox().execute({
        ...plugin,
        input: { port: srv.port },
        networkDestinations: [`127.0.0.1:${srv.port}`],
      });
      expect(res.ok).toBe(false);
      expect(res.blocked).toBe(true);
      expect(res.reason).toMatch(/did not declare network access/);
      expect(srv.hits()).toBe(0);
    });

    it("refuses UDP, DNS and local sockets inside the sandbox", async () => {
      const plugin = signed(
        "com.astra.net.other-transports",
        ["connect_mcp"],
        `import dgram from "node:dgram";
       import dns from "node:dns/promises";
       import net from "node:net";
       export default async () => {
         const out = {};
         try { dgram.createSocket("udp4"); out.udp = "allowed"; } catch (e) { out.udp = e.code; }
         try { await dns.lookup("example.com"); out.dns = "allowed"; } catch (e) { out.dns = e.code; }
         try { net.connect("/work/.net.sock"); out.unix = "allowed"; } catch (e) { out.unix = e.code; }
         return out;
       };`,
      );
      const res = await sandbox().execute(plugin);
      expect(res.result).toEqual({
        udp: "ERR_ACCESS_DENIED",
        dns: "ERR_ACCESS_DENIED",
        unix: "ERR_ACCESS_DENIED",
      });
    });

    it("fails closed when a configured destination cannot be parsed", async () => {
      const plugin = signed("com.astra.net.bad-config", ["connect_mcp"], `export default () => 1;`);
      const res = await sandbox().execute({ ...plugin, networkDestinations: ["192.168.1.0/24"] });
      expect(res.ok).toBe(false);
      expect(res.blocked).toBe(true);
      expect(res.reason).toMatch(/not host:port/);
    });

    it("hands the user's settings to the plugin as context.settings, separate from tool input", async () => {
      const plugin = signed(
        "com.astra.net.settings",
        ["register_tool"],
        `export default (input, context) => ({ settings: context.settings, input });`,
      );
      const res = await sandbox().execute({
        ...plugin,
        input: { haToken: "from-the-model" },
        settings: { haUrl: "http://192.168.50.10:8123", haToken: "from-settings", port: 8123 },
      });
      expect(res.reason ?? "").toBe("");
      expect(res.result).toEqual({
        settings: { haUrl: "http://192.168.50.10:8123", haToken: "from-settings", port: 8123 },
        input: { haToken: "from-the-model" },
      });
      const none = await sandbox().execute(plugin);
      expect((none.result as { settings: unknown }).settings).toEqual({});
    });

    it("still reaches the network when TMPDIR is too long for a unix socket path", async () => {
      const srv = await countingHttpServer("LONG_TMPDIR_OK");
      const base = await mkdtemp(join(tmpdir(), "astra-longtmp-"));
      cleanups.push(() => rm(base, { recursive: true, force: true }));
      const longDir = join(base, "x".repeat(60), "y".repeat(60));
      await mkdir(longDir, { recursive: true });
      const saved = process.env["TMPDIR"];
      process.env["TMPDIR"] = longDir;
      try {
        const plugin = signed(
          "com.astra.net.long-tmpdir",
          ["connect_mcp"],
          `export default async (p) => await (await fetch("http://127.0.0.1:" + p.port + "/")).text();`,
        );
        const res = await sandbox().execute({
          ...plugin,
          input: { port: srv.port },
          networkDestinations: [`127.0.0.1:${srv.port}`],
        });
        expect(res.reason ?? "").toBe("");
        expect(res.result).toBe("LONG_TMPDIR_OK");
      } finally {
        if (saved === undefined) delete process.env["TMPDIR"];
        else process.env["TMPDIR"] = saved;
      }
    });

    it("binds certificate bundles for TLS, never the whole of /etc/ssl or /etc/pki", () => {
      // /etc/ssl/private (and /etc/pki/tls/private) hold private keys; only bundles are bound.
      expect(CA_CERTIFICATE_PATHS).toContain("/etc/ssl/certs");
      for (const path of CA_CERTIFICATE_PATHS) {
        expect(["/etc/ssl", "/etc/pki", "/etc/pki/tls"]).not.toContain(path);
        expect("/etc/ssl/private".startsWith(`${path}/`), path).toBe(false);
        expect("/etc/pki/tls/private".startsWith(`${path}/`), path).toBe(false);
      }
    });
  },
);

describe.skipIf(!bwrapReady)(
  "the broker refuses raw requests from inside a real bwrap sandbox",
  () => {
    it("refuses metadata and undeclared destinations written straight to the socket, past any shim", async () => {
      const declared = await countingHttpServer("DECLARED");
      const other = await countingHttpServer("OTHER");
      const scratch = await mkdtemp(join("/tmp", "astra-rawbroker-"));
      cleanups.push(() => rm(scratch, { recursive: true, force: true }));
      const broker = await PluginNetBroker.listen({
        socketPath: join(scratch, ".net.sock"),
        destinations: [{ host: "127.0.0.1", port: declared.port }],
      });
      cleanups.push(() => broker.close());
      // No guard, no --permission: a plugin that got past both still has only this socket.
      await writeFile(
        join(scratch, "probe.mjs"),
        `import net from "node:net";
       const raw = (line) => new Promise((resolve) => {
         const s = net.connect({ path: "/work/.net.sock" });
         let data = "";
         s.on("data", (c) => (data += c));
         s.on("error", (e) => resolve("ERROR:" + e.code));
         s.on("close", () => resolve(data));
         s.write(line + "\\nGET / HTTP/1.0\\r\\n\\r\\n");
       });
       const direct = () => new Promise((resolve) => {
         const s = net.connect(${other.port}, "127.0.0.1");
         s.on("connect", () => { s.destroy(); resolve("connected"); });
         s.on("error", (e) => resolve(e.code));
       });
       const out = {
         metadata: await raw("CONNECT 169.254.169.254 80"),
         metadataMapped: await raw("CONNECT ::ffff:a9fe:a9fe 80"),
         undeclared: await raw("CONNECT 127.0.0.1 ${other.port}"),
         declared: await raw("CONNECT 127.0.0.1 ${declared.port}"),
         directTcp: await direct(),
       };
       console.log(JSON.stringify(out));`,
      );
      const args = buildBwrapArgs({
        runtime: "node",
        scratchDir: scratch,
        scriptFilename: "probe.mjs",
        inputMounts: [],
        cpuSeconds: 10,
        memoryMb: 256,
        extraLimits: { nodeDataBytes: 1024 * 1024 * 1024 },
        workTmpfs: {
          sizeBytes: 8 * 1024 * 1024,
          files: [
            { hostPath: join(scratch, "probe.mjs"), name: "probe.mjs" },
            { hostPath: join(scratch, ".net.sock"), name: ".net.sock", writable: true },
          ],
        },
      });
      expect(args).toContain("--unshare-net");
      const run = await runBwrapCommand(args, { scratchDir: scratch, wallMs: 30_000 });
      expect(run.stdout, `bwrap probe failed: ${run.stderr}`).toContain("{");
      const out = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as Record<
        string,
        string
      >;
      expect(out["metadata"]).toBe("");
      expect(out["metadataMapped"]).toBe("");
      expect(out["undeclared"]).toBe("");
      expect(out["declared"]).toContain("DECLARED");
      // The sandbox's own network namespace has no route to the host's loopback services.
      expect(out["directTcp"]).toBe("ECONNREFUSED");
      expect(other.hits()).toBe(0);
      expect(declared.hits()).toBe(1);
      const refusals = broker.events.filter((e) => !e.allowed).map((e) => e.reason ?? "");
      expect(refusals).toHaveLength(3);
      expect(refusals[0]).toMatch(/not a destination this plugin declared/);
      expect(refusals[2]).toMatch(/not a destination this plugin declared/);
    }, 60_000);
  },
);
