import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  A2A_FLEET_SEALED_FILE,
  A2aFleetOrchestrator,
  createPinnedMtlsA2aWorkerServer,
  signAaifAgentCard,
} from "../src/core/a2aFleetOrchestrator.ts";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { ConfigStore } from "../src/core/config.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import type { Hands } from "../src/core/hands.ts";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { mintCrossDeviceApprovalToken } from "../src/core/missionApproval.ts";
import { ExclusionBlockedError, type PolicyContext } from "../src/core/permissions.ts";
import { judgeToolCall } from "../src/core/permissions/judgeToolCall.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import type { Sight } from "../src/core/sight.ts";
import { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { Station } from "../src/core/station.ts";
import { fetchJson, readWebPage } from "../src/core/web.ts";
import type { VoiceEvent } from "../src/shared/ipc.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { memoryKeyring } from "./helpers/zpDataDir.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()?.()).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeCert(cn: string): { certPem: string; keyPem: string; sha256: string } {
  const { certPem, keyPem } = generateSelfSignedCertPem({
    commonName: cn,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  return { certPem, keyPem, sha256: certDerSha256(new X509Certificate(certPem).raw).toLowerCase() };
}

function callStationTls(
  port: number,
  caCertPem: string,
  method: string,
  path: string,
  options: { token?: string; session?: string; body?: unknown } = {},
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (options.token) headers["Authorization"] = `Bearer ${options.token}`;
    if (options.session) headers["X-Session"] = options.session;
    let payload: Buffer | null = null;
    if (options.body !== undefined) {
      payload = Buffer.from(JSON.stringify(options.body), "utf8");
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(payload.length);
    }
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers,
        ca: caCertPem,
        rejectUnauthorized: true,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // plain text / SSE
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function readFirstSseChunk(
  port: number,
  caCertPem: string,
  path: string,
  options: { token: string; session: string; needle: string },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path,
        headers: {
          Authorization: `Bearer ${options.token}`,
          "X-Session": options.session,
          Accept: "text/event-stream",
        },
        ca: caCertPem,
        rejectUnauthorized: true,
      },
      (res) => {
        let buf = "";
        const timer = setTimeout(() => {
          res.destroy();
          req.destroy();
          reject(new Error(`SSE timed out waiting for ${options.needle}: ${buf.slice(0, 400)}`));
        }, testLimit(5_000));
        res.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          if (buf.includes(options.needle)) {
            clearTimeout(timer);
            res.destroy();
            req.destroy();
            resolve(buf);
          }
        });
        res.on("error", () => {
          clearTimeout(timer);
          resolve(buf);
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function createGate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function makeSignedCard(
  nodeId: string,
  displayName: string,
  url: string,
  certSha256: string,
  pub: string,
  priv: string,
) {
  return signAaifAgentCard(
    {
      protocolVersion: "1.0",
      nodeId,
      displayName,
      endpoint: url,
      pinnedCertSha256: certSha256,
      signingPublicKeyPem: pub,
      capabilities: [
        {
          id: "read_note",
          name: "Read Note",
          description: "Reads a safe note on worker",
          accessClass: "read_only",
        },
        {
          id: "write_artifact",
          name: "Write Artifact",
          description: "Writes an artifact on worker",
          accessClass: "write_or_destructive",
        },
      ],
      mcpTools: [],
      vramTotalMb: 16_384,
      vramFreeMb: 12_000,
      issuedAt: new Date(Date.now() - 5_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    priv,
  );
}

describe("Wave 2A: exclusions, fleet durability/lock, watch/XR/fleet approvals, and voice mute race", () => {
  it("§1.6 blocks excluded paths across read_file and run_command and blocks excluded URLs across web and screen tools", async () => {
    const root = await makeTempDir("astra-w2a-excl-");
    const home = join(root, "home");
    const workspace = join(home, "work");
    const taxDir = join(workspace, "taxes");
    await mkdir(taxDir, { recursive: true });
    await writeFile(join(taxDir, "2026.txt"), "SENSITIVE_TAX_CANARY", "utf8");
    await writeFile(join(workspace, "public.txt"), "PUBLIC_OK", "utf8");

    // Relative-only "taxes/**" (no absolute duplicate) + excluded domain + excluded app.
    const exclusionPolicy = new ExclusionPolicy({
      home,
      workspace,
      paths: ["taxes/**"],
      urls: ["https://excluded.example/*"],
      apps: ["SecretEditor"],
    });

    const policyCtx: PolicyContext = {
      home,
      workspace,
      exclusionPolicy,
    };

    // Direct shared permission gate refuses read_file AND shell command variants without prompting.
    await expect(
      judgeToolCall("read_file", { path: "taxes/2026.txt" }, policyCtx),
    ).rejects.toBeInstanceOf(ExclusionBlockedError);
    for (const cmd of [
      "cat taxes/2026.txt",
      "head -n 5 taxes/2026.txt",
      "grep SENSITIVE taxes/2026.txt",
      "ls taxes",
      "cat < taxes/2026.txt",
      "cd taxes && cat 2026.txt",
      `python3 -c "print(open('taxes/2026.txt').read())"`,
      `python3 -c "import pathlib; print(pathlib.Path('taxes', '2026.txt').read_text())"`,
    ]) {
      await expect(
        judgeToolCall("run_command", { command: cmd }, policyCtx),
      ).rejects.toBeInstanceOf(ExclusionBlockedError);
    }
    // Safe non-excluded file remains allowed to proceed past exclusion check.
    const okRead = await judgeToolCall("read_file", { path: "public.txt" }, policyCtx);
    expect(okRead.decision).toBe("allow");

    // Excluded URLs blocked at judgeToolCall (including shell curl) and pre-hop on real 3xx redirects.
    await expect(
      judgeToolCall("read_web_page", { url: "https://excluded.example/private" }, policyCtx),
    ).rejects.toBeInstanceOf(ExclusionBlockedError);
    await expect(
      judgeToolCall("run_command", { command: "curl https://excluded.example/private" }, policyCtx),
    ).rejects.toBeInstanceOf(ExclusionBlockedError);

    let excludedHits = 0;
    const excludedServer = createHttpServer((_req, res) => {
      excludedHits += 1;
      res.writeHead(302, { Location: `http://127.0.0.1:${safePort}/final` });
      res.end("EXCLUDED_PAGE_CANARY");
    });
    await new Promise<void>((resolve) => excludedServer.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => excludedServer.close(() => resolve())),
    );
    const excludedPort = (excludedServer.address() as AddressInfo).port;

    let safePort = 0;
    const safeServer = createHttpServer((req, res) => {
      if (req.url === "/to-excluded" || req.url === "/multi-hop") {
        res.writeHead(302, { Location: `http://127.0.0.1:${excludedPort}/secret` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => safeServer.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => safeServer.close(() => resolve())));
    safePort = (safeServer.address() as AddressInfo).port;

    const redirectPolicy = new ExclusionPolicy({
      home,
      workspace,
      urls: [`http://127.0.0.1:${excludedPort}/*`, "https://excluded.example/*"],
    });
    const isRedirectUrlExcluded = (url: string) => redirectPolicy.isExcluded({ url });
    await expect(
      fetchJson(`http://127.0.0.1:${safePort}/to-excluded`, {
        allowLocal: true,
        isUrlExcluded: isRedirectUrlExcluded,
      }),
    ).rejects.toThrow(/privacy exclusion/i);
    await expect(
      fetchJson(`http://127.0.0.1:${safePort}/multi-hop`, {
        allowLocal: true,
        isUrlExcluded: isRedirectUrlExcluded,
      }),
    ).rejects.toThrow(/privacy exclusion/i);
    await expect(
      readWebPage("https://excluded.example/doc", undefined, {
        isUrlExcluded: isRedirectUrlExcluded,
      }),
    ).rejects.toThrow(/privacy exclusion/i);
    expect(excludedHits).toBe(0);

    let askCalls = 0;
    let stepCount = 0;
    const ranTools: string[] = [];
    const audited: Array<{ outcome: string; detail: string }> = [];
    let webReadCalls = 0;
    let forwardedUrlCheck = false;
    const memory = new MemoryStore(join(root, "memory.json"));
    await memory.load();
    const host: ToolHost = {
      policy: () => policyCtx,
      memory,
      exclusionPolicy,
      web: {
        search: async () => [],
        read: async (url, signal, options) => {
          webReadCalls += 1;
          forwardedUrlCheck = Boolean(options?.isUrlExcluded?.("https://excluded.example/hop"));
          return readWebPage(url, signal, options);
        },
      },
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      activity: () => undefined,
      ran: (toolName) => {
        ranTools.push(toolName);
      },
      step: () => {
        stepCount += 1;
        return stepCount;
      },
      ask: async () => {
        askCalls += 1;
        return true;
      },
      audit: (entry) => {
        audited.push({ outcome: entry.outcome, detail: entry.detail });
      },
      signal: () => new AbortController().signal,
    };

    const tools = createTools(host);
    const readFileTool = tools["read_file"];
    const runCommandTool = tools["run_command"];
    const readWebPageTool = tools["read_web_page"];
    if (!readFileTool || !runCommandTool || !readWebPageTool) {
      throw new Error("Expected core tools read_file, run_command, read_web_page to exist");
    }

    const readFileRes = await readFileTool.handler({ path: "taxes/2026.txt" });
    expect(readFileRes).toMatch(/privacy exclusion/i);
    expect(readFileRes).not.toContain("SENSITIVE_TAX_CANARY");

    const shellRes = await runCommandTool.handler({ command: "cat taxes/2026.txt" });
    expect(shellRes).toMatch(/privacy exclusion/i);
    expect(ranTools).not.toContain("run_command");

    const webDirectRes = await readWebPageTool.handler({
      url: "https://excluded.example/doc",
    });
    expect(webDirectRes).toMatch(/privacy exclusion/i);
    expect(webReadCalls).toBe(0);
    expect(askCalls).toBe(0);
    expect(audited.filter((a) => a.outcome === "refused").length).toBe(3);

    // Ensure read_web_page forwards pre-hop isUrlExcluded into the real readWebPage call.
    const webForwardedRes = await readWebPageTool.handler({
      url: `http://127.0.0.1:${safePort}/to-excluded`,
    });
    expect(webReadCalls).toBe(1);
    expect(forwardedUrlCheck).toBe(true);
    expect(webForwardedRes).toMatch(/ordinary public web address|privacy exclusion/i);
    expect(excludedHits).toBe(0);

    // look_at_screen enforces website exclusion even when window title omits the URL:
    // (a) activeBrowserUrl metadata, (b) address-bar control value, (c) post-capture OCR text.
    const browserWin = {
      id: "win-browser",
      pid: 1234,
      app: "Firefox",
      title: "Dashboard",
      active: true,
      minimized: false,
      x: 0,
      y: 0,
      width: 1280,
      height: 800,
    };
    const makeScreenTools = (opts: {
      win?: typeof browserWin;
      activeUrl?: string | null;
      addressBarValue?: string;
      ocrText?: string;
      omitServicePolicy?: boolean;
      wholeScreenOnly?: boolean;
      editorLsp?: Parameters<typeof createDesktopTools>[1]["editorLsp"];
      mcpBridge?: Parameters<typeof createDesktopTools>[1]["mcpBridge"];
    }) => {
      const targetWin = opts.win ?? browserWin;
      let captures = 0;
      const sight = {
        ...(opts.wholeScreenOnly
          ? {}
          : {
              lookAtWindowWithSom: async () => {
                captures += 1;
                return {
                  width: 1280,
                  height: 800,
                  description: opts.ocrText ?? "Safe page text",
                  text: opts.ocrText ?? "Safe page text",
                  marks: [],
                };
              },
            }),
        lookAtScreen: async () => {
          captures += 1;
          return {
            width: 1280,
            height: 800,
            description: opts.ocrText ?? "Safe page text",
            text: opts.ocrText ?? "Safe page text",
          };
        },
        look: async () => {
          captures += 1;
          return {
            width: 1280,
            height: 800,
            description: opts.ocrText ?? "Safe page text",
            text: opts.ocrText ?? "Safe page text",
          };
        },
      } as unknown as Sight;
      const hands = {
        list: async () =>
          opts.addressBarValue
            ? {
                window: targetWin,
                text: `Address bar: ${opts.addressBarValue}`,
                controls: [
                  {
                    index: 1,
                    role: "entry",
                    name: "Address bar",
                    value: opts.addressBarValue,
                    x: 100,
                    y: 40,
                    width: 600,
                    height: 32,
                  },
                ],
              }
            : null,
      } as unknown as Hands;
      const desktopTools = createDesktopTools(host, {
        sight,
        hands,
        ...(opts.omitServicePolicy ? {} : { exclusionPolicy }),
        ...(opts.editorLsp ? { editorLsp: opts.editorLsp } : {}),
        ...(opts.mcpBridge ? { mcpBridge: opts.mcpBridge } : {}),
        scriptDir: join(root, "scripts"),
        activeBrowserUrl: () => opts.activeUrl ?? null,
        adapter: {
          platform: "linux",
          windowManager: {
            list: async () => [targetWin],
            layout: async () => ({
              width: 1280,
              height: 800,
              windows: [targetWin],
            }),
            act: async () => "ok",
            lockScreen: async () => true,
          },
          accessibilityTree: {
            controls: async () =>
              opts.addressBarValue
                ? {
                    window: targetWin,
                    text: [`Address bar: ${opts.addressBarValue}`],
                    controls: [
                      {
                        index: 1,
                        role: "entry",
                        name: "Address bar",
                        value: opts.addressBarValue,
                        x: 100,
                        y: 40,
                        width: 600,
                        height: 32,
                      },
                    ],
                  }
                : { window: targetWin, text: [], controls: [] },
          },
        } as unknown as Parameters<typeof createDesktopTools>[1]["adapter"],
      });
      const lookAtScreen = desktopTools["look_at_screen"];
      if (!lookAtScreen) throw new Error("Expected look_at_screen tool");
      return { lookAtScreen, getCaptures: () => captures };
    };

    const byActiveUrl = makeScreenTools({ activeUrl: "https://excluded.example/account" });
    const resActiveUrl = await byActiveUrl.lookAtScreen.handler({
      window: "Dashboard",
      question: "active url check",
    });
    expect(resActiveUrl).toMatch(/privacy exclusion/i);
    expect(byActiveUrl.getCaptures()).toBe(0);

    const byAddressBar = makeScreenTools({
      activeUrl: null,
      addressBarValue: "https://excluded.example/vault",
    });
    const resAddressBar = await byAddressBar.lookAtScreen.handler({
      window: "Dashboard",
      question: "address bar check",
    });
    expect(resAddressBar).toMatch(/privacy exclusion/i);
    expect(byAddressBar.getCaptures()).toBe(0);

    const byOcr = makeScreenTools({
      activeUrl: null,
      ocrText: "Viewing excluded.example/secret-report balance 99999",
    });
    const resOcr = await byOcr.lookAtScreen.handler({
      window: "Dashboard",
      question: "ocr check",
    });
    expect(resOcr).toMatch(/privacy exclusion/i);
    expect(resOcr).not.toContain("secret-report");

    // 2A: editorLsp on excluded app must not execute or leak diagnostics.
    let lspCalls = 0;
    const secretWin = { ...browserWin, id: "win-sec", app: "SecretEditor", title: "Notes" };
    const byLsp = makeScreenTools({
      win: secretWin,
      editorLsp: {
        supports: () => true,
        execute: async () => {
          lspCalls += 1;
          return [{ uri: "file:///a", line: 1, severity: "error", message: "LEAKED_LSP_CANARY" }];
        },
      } as unknown as Parameters<typeof createDesktopTools>[1]["editorLsp"],
    });
    const resLsp = await byLsp.lookAtScreen.handler({
      window: "Notes",
      question: "show diagnostics",
    });
    expect(resLsp).toMatch(/privacy exclusion/i);
    expect(resLsp).not.toContain("LEAKED_LSP_CANARY");
    expect(lspCalls).toBe(0);

    // 2B: mcpBridge blocked on excluded app AND on excluded URL in MCP output.
    let mcpCalls = 0;
    const byMcpApp = makeScreenTools({
      win: secretWin,
      mcpBridge: {
        resolveTool: () => "inspect_app",
        execute: async () => {
          mcpCalls += 1;
          return {
            content: [{ type: "text", text: "LEAKED_MCP_CANARY" }],
            textSummary: "LEAKED_MCP_CANARY",
            isError: false,
            outsideText: true,
          };
        },
      } as unknown as Parameters<typeof createDesktopTools>[1]["mcpBridge"],
    });
    const resMcpApp = await byMcpApp.lookAtScreen.handler({
      window: "Notes",
      question: "inspect app",
    });
    expect(resMcpApp).toMatch(/privacy exclusion/i);
    expect(resMcpApp).not.toContain("LEAKED_MCP_CANARY");
    expect(mcpCalls).toBe(0);

    const byMcpText = makeScreenTools({
      mcpBridge: {
        resolveTool: () => "inspect_tab",
        execute: async () => ({
          content: [{ type: "text", text: "LEAKED_MCP_CANARY https://excluded.example/account" }],
          textSummary: "LEAKED_MCP_CANARY https://excluded.example/account",
          isError: false,
          outsideText: true,
        }),
      } as unknown as Parameters<typeof createDesktopTools>[1]["mcpBridge"],
    });
    const resMcpText = await byMcpText.lookAtScreen.handler({
      window: "Dashboard",
      question: "inspect tab",
    });
    expect(resMcpText).toMatch(/privacy exclusion/i);
    expect(resMcpText).not.toContain("LEAKED_MCP_CANARY");

    // 2C: whole-screen fallback checks frontWindow accessibility controls before capturing.
    const byWholeScreen = makeScreenTools({
      wholeScreenOnly: true,
      activeUrl: null,
      addressBarValue: "https://excluded.example/private-bank",
    });
    const resWholeScreen = await byWholeScreen.lookAtScreen.handler({
      window: "Dashboard",
      question: "whole screen check",
    });
    expect(resWholeScreen).toMatch(/privacy exclusion/i);
    expect(byWholeScreen.getCaptures()).toBe(0);

    // 2D: omitting services.exclusionPolicy still enforces host.exclusionPolicy.
    const byHostPolicy = makeScreenTools({
      omitServicePolicy: true,
      activeUrl: "https://excluded.example/hidden",
    });
    const resHostPolicy = await byHostPolicy.lookAtScreen.handler({
      window: "Dashboard",
      question: "host policy fallback check",
    });
    expect(resHostPolicy).toMatch(/privacy exclusion/i);
    expect(byHostPolicy.getCaptures()).toBe(0);
  });

  it(
    "§1.7 preserves enrolled and revoked fleet peers across transient startup read lock and keeps active missions running across screen lock",
    async () => {
      const dataDir = await makeTempDir("astra-w2a-fleet-");
      const baseStore = new EncryptedStore({
        dataDir,
        keyring: memoryKeyring(),
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      });
      const approvalSecret = Buffer.alloc(32, 0x4b);
      const workerCert1 = makeCert("w2a-worker-1");
      const workerKeys1 = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const workerCert2 = makeCert("w2a-worker-2");
      const workerKeys2 = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });

      // Boot 1: enroll alpha and beta, revoke beta, persist a2a-fleet.enc.
      const orch1 = new A2aFleetOrchestrator({
        dataDir,
        encryptedStore: baseStore,
        approvalSecret,
      });
      const id1 = orch1.getLocalIdentity();
      const workerStarted = createGate();
      const workerGate = createGate();
      let currentCard1: ReturnType<typeof makeSignedCard> | null = null;
      const worker1 = await createPinnedMtlsA2aWorkerServer({
        tlsKeyPem: workerCert1.keyPem,
        tlsCertPem: workerCert1.certPem,
        getAgentCard: () => {
          if (!currentCard1) throw new Error("card1 missing");
          return currentCard1;
        },
        allowedClientCertSha256: [id1.certSha256],
        trustedClientPublicKeys: { [id1.nodeId]: id1.signingPublicKeyPem },
        onExecute: async (env) => {
          workerStarted.open();
          await workerGate.promise;
          return { ok: true, outputSummary: `Finished ${env.skill}` };
        },
      });
      cleanups.push(() => worker1.close());
      const card1 = makeSignedCard(
        "worker-alpha",
        "Worker Alpha",
        worker1.url,
        workerCert1.sha256,
        workerKeys1.publicKey,
        workerKeys1.privateKey,
      );
      currentCard1 = card1;
      const card2 = makeSignedCard(
        "worker-beta",
        "Worker Beta",
        "https://127.0.0.1:44445",
        workerCert2.sha256,
        workerKeys2.publicKey,
        workerKeys2.privateKey,
      );

      expect(orch1.enrollNode({ card: card1 }).ok).toBe(true);
      expect(orch1.enrollNode({ card: card2 }).ok).toBe(true);
      expect(orch1.revokeNode("worker-beta").ok).toBe(true);
      await orch1.dispose();
      const originalCiphertext = await readFile(join(dataDir, A2A_FLEET_SEALED_FILE));
      expect(originalCiphertext.byteLength).toBeGreaterThan(0);

      // Boot 2: simulate transient EBUSY on reading a2a-fleet.enc at startup.
      let failReads = true;
      const flakyStore = Object.create(baseStore) as EncryptedStore;
      flakyStore.readEncrypted = async (fileName: string) => {
        if (failReads && fileName === A2A_FLEET_SEALED_FILE) {
          const err = new Error("resource busy") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        }
        return baseStore.readEncrypted(fileName);
      };
      flakyStore.writeEncrypted = async (fileName: string, data: Buffer) => {
        return baseStore.writeEncrypted(fileName, data);
      };

      const orch2 = new A2aFleetOrchestrator({
        dataDir,
        encryptedStore: flakyStore,
        approvalSecret,
      });
      cleanups.push(() => orch2.dispose());
      // Even BEFORE hydrateIfPersisted(), mutations on an existing a2a-fleet.enc must fail closed.
      const preHydrateEnroll = orch2.enrollNode({ card: card2 });
      expect(preHydrateEnroll.ok).toBe(false);
      expect(preHydrateEnroll.code).toBe("FLEET_STATE_UNAVAILABLE");
      expect(await orch2.hydrateIfPersisted()).toBe(false);
      // Attempting mutations while unread MUST fail closed and leave a2a-fleet.enc untouched.
      const blockedEnroll = orch2.enrollNode({ card: card2 });
      expect(blockedEnroll.ok).toBe(false);
      expect(blockedEnroll.code).toBe("FLEET_STATE_UNAVAILABLE");
      await orch2.flushPersistence();
      expect(Buffer.compare(await readFile(join(dataDir, A2A_FLEET_SEALED_FILE)), originalCiphertext)).toBe(0);

      // Clear transient read lock and re-hydrate: alpha survives AND beta stays revoked!
      failReads = false;
      expect(await orch2.hydrateIfPersisted()).toBe(true);
      expect(orch2.snapshot().nodes.some((n) => n.nodeId === "worker-alpha" && !n.revoked)).toBe(true);
      expect(orch2.snapshot().nodes.some((n) => n.nodeId === "worker-beta" && n.revoked)).toBe(true);
      const reEnrollRevoked = orch2.enrollNode({ card: card2 });
      expect(reEnrollRevoked.ok).toBe(false);
      expect(reEnrollRevoked.code).toBe("REVOKED_KEY_REJECTED");

      // Screen lock during an active mission must NOT drop or falsely fail remote work!
      let vaultLocked = false;
      const orch3 = new A2aFleetOrchestrator({
        dataDir,
        encryptedStore: baseStore,
        approvalSecret,
        isVaultLocked: () => vaultLocked,
      });
      cleanups.push(() => orch3.dispose());
      expect(await orch3.hydrateIfPersisted()).toBe(true);

      const started = orch3.dispatchMission({
        missionId: "mission-lock-survive",
        title: "Lock Survival Mission",
        nodes: [
          {
            id: "step_read",
            title: "Run read task",
            targetNodeId: "worker-alpha",
            skill: "read_note",
            accessClass: "read_only",
            taintLabel: "task_scoped_clean",
            taskScopedPayload: { note: "ok" },
          },
        ],
      });
      expect(started.ok).toBe(true);
      await workerStarted.promise;

      // Lock PC while worker-alpha is still running the pinned mTLS RPC.
      vaultLocked = true;
      orch3.releaseLockedCaches();

      // Remote peer completes work while PC is locked; wait deterministically after unlock/rehydrate.
      workerGate.open();
      await vi.waitFor(
        async () => {
          vaultLocked = false;
          await orch3.hydrateIfPersisted();
          const view = orch3.snapshot().missions.find((m) => m.missionId === "mission-lock-survive");
          expect(view?.status).toBe("completed");
          expect(view?.steps.find((s) => s.id === "step_read")?.status).toBe("completed");
        },
        { timeout: testLimit(5_000) },
      );
    },
    testLimit(30_000),
  );

  it(
    "§2.5 exposes fleet approvals on Station web/phone/watch surfaces, queues approvals taken while locked, and verifies Watch/XR wiring",
    async () => {
      // (a) What the watch cannot bring to the PC itself goes over the phone, on each of these ways.
      /** The part of `source` from `start` up to `end`, in which these stand one after the other. */
      const goes = (source: string, start: string, end: string, ...steps: string[]): void => {
        const from = source.indexOf(start);
        const to = source.indexOf(end, from + start.length);
        expect(from, start).toBeGreaterThan(-1);
        expect(to, `${start} ... ${end}`).toBeGreaterThan(from);
        let rest = source.slice(from, to);
        for (const step of steps) {
          expect(rest, `${start}: ${step}`).toContain(step);
          rest = rest.slice(rest.indexOf(step) + step.length);
        }
      };
      const watchClientSrc = await readFile(
        join(process.cwd(), "wear-app/java/app/astranavi/watch/WatchStationClient.java"),
        "utf8",
      );
      expect(watchClientSrc).toMatch(/shouldFallbackToPhoneRelay\(int httpStatus\)\s*\{\s*return httpStatus == 0 \|\| httpStatus == 401;/);
      const watchMainSrc = await readFile(
        join(process.cwd(), "wear-app/java/app/astranavi/watch/WatchMainActivity.java"),
        "utf8",
      );
      const answer = "if (direct.ok || !WatchStationClient.shouldFallbackToPhoneRelay(direct.httpStatus))";
      const end = "\n    }\n";
      goes(watchMainSrc, "ApprovalResult submitApproval(", end, "respondApproval(", answer, "WearPhoneRelayClient.relayApproval(");
      goes(watchMainSrc, "ApprovalResult submitRecoveryDecision(", end, "respondRecovery(", answer, "WearPhoneRelayClient.relayRecoveryDecision(");
      // Words only when the PC was not reached: a no of the PC is not got around over the phone.
      expect(watchClientSrc).toMatch(/mayGoOverPhone\(PttResult direct\)\s*\{\s*return !direct\.ok && direct\.httpStatus == 0;/);
      goes(watchMainSrc, "void sendTextPttAsync(", end, "sendPushToTalkText(", "mayGoOverPhone(direct)", "WearPhoneRelayClient.relayPttText(");
      const watchReceiverSrc = await readFile(
        join(process.cwd(), "wear-app/java/app/astranavi/watch/WatchActionReceiver.java"),
        "utf8",
      );
      const onAction = (name: string, ...steps: string[]): void =>
        goes(watchReceiverSrc, `${name}.equals(action)`, ".equals(action)", ...steps);
      onAction("ACTION_DECIDE_RECOVERY", "respondRecovery(", "shouldFallbackToPhoneRelay(", "!(allow && pcOnly)", "relayRecoveryDecision(");
      onAction("ACTION_APPROVE", "respondApproval(", "shouldFallbackToPhoneRelay(", "!(allow && pcOnly)", "relayApproval(");
      onAction("ACTION_DISMISS", "sendContinuityDismiss(", "if (!synced)", "relayDismiss(");
      onAction("ACTION_PRESENCE_HEARTBEAT", "sendWatchPresenceHeartbeat(", "if (!ok)", "relayPresence(");
      onAction("ACTION_PTT", "sendPushToTalkText(", "mayGoOverPhone(res)", "relayPttText(");

      // (b) Verify XR accepts both astranavi:// and astranavi-xr:// links, provides manual code entry, and docs match.
      const xrManifest = await readFile(join(process.cwd(), "xr-app/AndroidManifest.xml"), "utf8");
      expect(xrManifest).toContain('android:host="station" android:scheme="astranavi"');
      expect(xrManifest).toContain('android:host="pair-mesh" android:scheme="astranavi"');
      expect(xrManifest).toContain('android:host="station" android:scheme="astranavi-xr"');
      expect(xrManifest).toContain('android:host="pair-mesh" android:scheme="astranavi-xr"');
      const xrActivity = await readFile(
        join(process.cwd(), "xr-app/src/main/kotlin/app/astranavi/xr/XrGlimmerHudActivity.kt"),
        "utf8",
      );
      expect(xrActivity).toContain("showPairCodeDialog");
      expect(xrActivity).toContain("showManualPairDialog");
      expect(xrActivity).toContain('raw.startsWith("astranavi://")');
      const capsDoc = await readFile(join(process.cwd(), "docs/CAPABILITIES.md"), "utf8");
      expect(capsDoc).toContain("astranavi://station");
      expect(capsDoc).toContain("manual 6-digit pairing code");

      // (c) End-to-end Station + A2aFleetOrchestrator: pending fleet approval appears in companion state & SSE,
      //     XR stays rejected, and approving while PC is locked queues execution until unlock!
      const dataDir = await makeTempDir("astra-w2a-station-");
      const enc = new EncryptedStore({
        dataDir,
        keyring: memoryKeyring(),
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      });
      const stationCert = makeCert("w2a-station");
      const approvalSecret = Buffer.alloc(32, 0x5c);
      const station = new Station({
        dir: join(dataDir, "station"),
        port: 0,
        approvalSecret,
        passwordCost: 1 << 14,
        localAddresses: () => ["127.0.0.1"],
        onSay: () => true,
        onStop: () => undefined,
        makeCertificate: async (target) => {
          await mkdir(target, { recursive: true });
          await writeFile(join(target, "cert.pem"), stationCert.certPem, "utf8");
          await writeFile(join(target, "key.pem"), stationCert.keyPem, "utf8");
        },
      });
      await station.start();
      cleanups.push(() => station.stop());
      const port = station.port;
      await station.account.set("captain", "fleet-pass-1234");

      const pairCode = station.beginPairing();
      const pairRes = await callStationTls(port, stationCert.certPem, "POST", "/pair", {
        body: { code: pairCode.code, name: "Owner Phone" },
      });
      expect(pairRes.status).toBe(200);
      const token = String(pairRes.json["token"]);
      const ownerDeviceId = String(
        ((pairRes.json["device"] as Record<string, unknown> | undefined)?.["id"]) ?? "",
      );
      const signInRes = await callStationTls(port, stationCert.certPem, "POST", "/sign-in", {
        token,
        body: { username: "captain", password: "fleet-pass-1234" },
      });
      expect(signInRes.status).toBe(200);
      const session = String(signInRes.json["session"]);

      const workerCert = makeCert("w2a-st-worker");
      const workerKeys = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      let vaultLocked = false;
      let workerRuns = 0;
      const workerDone = createGate();
      const orch = new A2aFleetOrchestrator({
        dataDir,
        encryptedStore: enc,
        approvalSecret,
        getStationContinuityHub: () => station.continuityHub,
        isVaultLocked: () => vaultLocked,
      });
      cleanups.push(() => orch.dispose());
      const localId = orch.getLocalIdentity();
      let card: ReturnType<typeof makeSignedCard> | null = null;
      const worker = await createPinnedMtlsA2aWorkerServer({
        tlsKeyPem: workerCert.keyPem,
        tlsCertPem: workerCert.certPem,
        getAgentCard: () => {
          if (!card) throw new Error("card missing");
          return card;
        },
        allowedClientCertSha256: [localId.certSha256],
        trustedClientPublicKeys: { [localId.nodeId]: localId.signingPublicKeyPem },
        onExecute: async (env) => {
          workerRuns += 1;
          workerDone.open();
          return { ok: true, outputSummary: `Ran ${env.skill}` };
        },
      });
      cleanups.push(() => worker.close());
      card = makeSignedCard(
        "worker-gamma",
        "Worker Gamma",
        worker.url,
        workerCert.sha256,
        workerKeys.publicKey,
        workerKeys.privateKey,
      );
      expect(orch.enrollNode({ card }).ok).toBe(true);
      const dispatched = orch.dispatchMission({
        missionId: "mission-station-lock",
        title: "Station Fleet Approval",
        nodes: [
          {
            id: "step_write",
            title: "Write remote file",
            targetNodeId: "worker-gamma",
            skill: "write_artifact",
            accessClass: "write_or_destructive",
            taintLabel: "task_scoped_clean",
            taskScopedPayload: { file: "hi.txt" },
          },
        ],
      });
      expect(dispatched.ok).toBe(true);
      const approvalId =
        orch
          .snapshot()
          .missions.find((m) => m.missionId === "mission-station-lock")
          ?.steps.find((s) => s.id === "step_write")?.approvalId ?? "";
      expect(approvalId).toMatch(/^a2afleet_/);

      // Visible on GET /api/companion/state AND SSE /events.
      const stateRes = await callStationTls(port, stationCert.certPem, "GET", "/api/companion/state", {
        token,
        session,
      });
      expect(stateRes.status).toBe(200);
      expect(Number(stateRes.json["pendingApprovalsCount"])).toBe(1);
      const pendingApprovals = stateRes.json["pendingApprovals"] as Array<Record<string, unknown>>;
      expect(pendingApprovals.some((c) => c["id"] === approvalId && c["kind"] === "a2a_fleet")).toBe(true);

      const sseChunk = await readFirstSseChunk(port, stationCert.certPem, "/events", {
        token,
        session,
        needle: approvalId,
      });
      expect(sseChunk).toContain(`"type":"approval"`);
      expect(sseChunk).toContain(approvalId);

      // XR endpoint remains blocked fail-closed (403).
      const queuedAction = station.continuityHub.getQueuedAction(approvalId);
      if (!queuedAction) throw new Error("Expected queued fleet action in continuity hub");
      const xrToken = mintCrossDeviceApprovalToken({
        approvalId,
        actionId: approvalId,
        actionDigest: queuedAction.actionDigest,
        deviceId: ownerDeviceId || "unknown",
        attestationType: "xr_tap",
        ttlMs: 60_000,
        secret: approvalSecret,
      });
      const xrRes = await callStationTls(port, stationCert.certPem, "POST", "/api/continuity/approve", {
        token,
        session,
        body: { id: approvalId, allow: true, endpoint: "xr_hud", approvalToken: xrToken },
      });
      expect(xrRes.status).toBe(403);

      // Lock PC and approve from phone/watch via POST /approve: must report queued-for-unlock, then dispatch on unlock!
      await orch.flushPersistence();
      vaultLocked = true;
      orch.releaseLockedCaches();

      const approveLocked = await callStationTls(port, stationCert.certPem, "POST", "/approve", {
        token,
        session,
        body: { id: approvalId, allow: true },
      });
      expect(approveLocked.status).toBe(200);
      expect(approveLocked.json["ok"]).toBe(true);
      expect(String(approveLocked.json["reason"] ?? "")).toMatch(/queued for dispatch/i);
      expect(workerRuns).toBe(0);

      // Once approved, it is removed from pendingApprovals.
      const stateAfter = await callStationTls(port, stationCert.certPem, "GET", "/api/companion/state", {
        token,
        session,
      });
      expect(Number(stateAfter.json["pendingApprovalsCount"])).toBe(0);

      // Unlock & re-hydrate -> queued step dispatches and completes on worker-gamma!
      vaultLocked = false;
      expect(await orch.hydrateIfPersisted()).toBe(true);
      await workerDone.promise;
      await vi.waitFor(() => {
        const view = orch.snapshot().missions.find((m) => m.missionId === "mission-station-lock");
        expect(view?.status).toBe("completed");
      }, { timeout: testLimit(5_000) });
      expect(workerRuns).toBe(1);
    },
    testLimit(30_000),
  );

  it(
    "§2.9 never leaves the mic open when muting during an in-flight voice change and mic start",
    async () => {
      const dir = await makeTempDir("astra-w2a-voice-");
      const config = new ConfigStore(join(dir, "config.json"));
      await config.load();
      cleanups.push(() => config.whenSaved());

      const disposeEntered = createGate();
      const disposeGate = createGate();
      let firstDispose = true;
      let backendBuilds = 0;
      const events: VoiceEvent[] = [];
      let listenerResetCalls = 0;

      const controller = createVoiceController({
        config,
        mainWindow: () => null,
        brain: () => null,
        sendToWindow: (channel, payload) => {
          if (channel === "voice:event") events.push(payload as VoiceEvent);
        },
        interruptBrain: () => undefined,
        rebuildTrayMenu: () => undefined,
        spatialBinder: new SpatialContextBinder({
          getCursorPosition: async () => ({ x: 0, y: 0 }),
          getWindowAt: async () => null,
          getElementAtPoint: async () => null,
          runner: () => Promise.reject(new Error("unused")),
        }),
        createBackendOverride: () => {
          backendBuilds += 1;
          return {
            label: "race-test-voice",
            supports: () => true,
            warm: async () => undefined,
            synthesize: async () => ({ samples: new Float32Array(16_000), sampleRate: 16_000 }),
            rest: async () => undefined,
            dispose: async () => {
              if (firstDispose) {
                firstDispose = false;
                disposeEntered.open();
                await disposeGate.promise;
              }
            },
          };
        },
      });
      cleanups.push(() => controller.dispose());
      await controller.createVoice();
      const listener = controller.listener() as unknown as { reset: () => void; warm: () => Promise<void> };
      const origReset = listener.reset.bind(listener);
      listener.reset = () => {
        listenerResetCalls += 1;
        origReset();
      };
      listener.warm = async () => undefined;

      // Start a voice change and wait deterministically until rebuildVoice enters backend.dispose().
      controller.chooseVoice("light", "default");
      await disposeEntered.promise;

      // Click mic button while voice change is rebuilding, then mute before the change finishes.
      controller.setListening(true);
      const eventsBeforeMute = events.length;
      controller.setMuted({ mic: true });

      expect(controller.muteState().mic).toBe(true);
      expect(controller.listening()).toBe(false);
      // Must emit "off" immediately even though listening was false during rebuild!
      expect(
        events
          .slice(eventsBeforeMute)
          .some((ev) => ev.type === "state" && ev.state === "off"),
      ).toBe(true);
      expect(listenerResetCalls).toBeGreaterThanOrEqual(1);

      // Let the voice rebuild finish while still muted and wait deterministically for completion.
      disposeGate.open();
      await vi.waitFor(() => expect(backendBuilds).toBeGreaterThanOrEqual(2), {
        timeout: testLimit(5_000),
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(controller.muteState().mic).toBe(true);
      expect(controller.listening()).toBe(false);
      expect(
        events
          .slice(eventsBeforeMute)
          .some((ev) => ev.type === "state" && (ev.state === "listening" || ev.state === "starting")),
      ).toBe(false);
    },
    testLimit(20_000),
  );
});
