import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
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

    const exclusionPolicy = new ExclusionPolicy({
      home,
      paths: [join(taxDir, "**"), "taxes/**"],
      urls: ["https://excluded.example/*"],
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
    ]) {
      await expect(
        judgeToolCall("run_command", { command: cmd }, policyCtx),
      ).rejects.toBeInstanceOf(ExclusionBlockedError);
    }
    // Safe non-excluded file remains allowed to proceed past exclusion check.
    const okRead = await judgeToolCall("read_file", { path: "public.txt" }, policyCtx);
    expect(okRead.decision).toBe("allow");

    // Excluded URLs blocked at judgeToolCall (including shell curl) and via redirect inside read_web_page.
    await expect(
      judgeToolCall("read_web_page", { url: "https://excluded.example/private" }, policyCtx),
    ).rejects.toBeInstanceOf(ExclusionBlockedError);
    await expect(
      judgeToolCall("run_command", { command: "curl https://excluded.example/private" }, policyCtx),
    ).rejects.toBeInstanceOf(ExclusionBlockedError);

    let askCalls = 0;
    let stepCount = 0;
    const ranTools: string[] = [];
    const audited: Array<{ outcome: string; detail: string }> = [];
    let webReads = 0;
    const memory = new MemoryStore(join(root, "memory.json"));
    await memory.load();
    const host: ToolHost = {
      policy: () => policyCtx,
      memory,
      exclusionPolicy,
      web: {
        search: async () => [],
        read: async (url) => {
          webReads += 1;
          // Simulate redirect from allowed URL to excluded URL.
          return {
            url: url.includes("redirect.example") ? "https://excluded.example/landed" : url,
            text: "EXCLUDED_PAGE_CANARY",
            shortened: false,
          };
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
    expect(webReads).toBe(0);

    const webRedirectRes = await readWebPageTool.handler({
      url: "https://redirect.example/go",
    });
    expect(webRedirectRes).toMatch(/privacy exclusion/i);
    expect(webRedirectRes).not.toContain("EXCLUDED_PAGE_CANARY");
    expect(askCalls).toBe(0);
    // Pre-execution gate refuses read_file, run_command, and direct read_web_page; redirect is blocked inside read_web_page post-fetch.
    expect(audited.filter((a) => a.outcome === "refused").length).toBe(3);

    // look_at_screen enforces website exclusion even when window title omits the URL:
    // (a) activeBrowserUrl metadata, (b) address-bar control value, (c) post-capture OCR text.
    const browserWin = {
      id: "win-browser",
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
      activeUrl?: string | null;
      addressBarValue?: string;
      ocrText?: string;
    }) => {
      let captures = 0;
      const sight = {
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
                window: browserWin,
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
        exclusionPolicy,
        scriptDir: join(root, "scripts"),
        activeBrowserUrl: () => opts.activeUrl ?? null,
        adapter: {
          platform: "linux",
          windowManager: {
            list: async () => [browserWin],
            layout: async () => ({
              width: 1280,
              height: 800,
              windows: [browserWin],
            }),
            act: async () => "ok",
            lockScreen: async () => true,
          },
          accessibilityTree: {
            controls: async () =>
              opts.addressBarValue
                ? {
                    window: browserWin,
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
                : { window: browserWin, text: [], controls: [] },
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

      // Remote peer completes work while PC is locked.
      workerGate.open();
      await new Promise((r) => setTimeout(r, 120));

      // Unlock and re-hydrate: mission must report completed, NOT failed!
      vaultLocked = false;
      expect(await orch3.hydrateIfPersisted()).toBe(true);
      const view = orch3.snapshot().missions.find((m) => m.missionId === "mission-lock-survive");
      expect(view?.status).toBe("completed");
      expect(view?.steps.find((s) => s.id === "step_read")?.status).toBe("completed");
    },
    testLimit(30_000),
  );

  it(
    "§2.5 exposes fleet approvals on Station web/phone/watch surfaces, queues approvals taken while locked, and verifies Watch/XR wiring",
    async () => {
      // (a) Verify Watch 401 -> phone relay fallback helper and callers exist.
      const watchClientSrc = await readFile(
        join(process.cwd(), "wear-app/java/app/astranavi/watch/WatchStationClient.java"),
        "utf8",
      );
      expect(watchClientSrc).toMatch(/shouldFallbackToPhoneRelay\(int httpStatus\)\s*\{\s*return httpStatus == 0 \|\| httpStatus == 401;/);
      const watchMainSrc = await readFile(
        join(process.cwd(), "wear-app/java/app/astranavi/watch/WatchMainActivity.java"),
        "utf8",
      );
      expect(watchMainSrc.match(/shouldFallbackToPhoneRelay/g)?.length).toBeGreaterThanOrEqual(3);
      const watchReceiverSrc = await readFile(
        join(process.cwd(), "wear-app/java/app/astranavi/watch/WatchActionReceiver.java"),
        "utf8",
      );
      expect(watchReceiverSrc.match(/shouldFallbackToPhoneRelay/g)?.length).toBeGreaterThanOrEqual(2);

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

      const disposeGate = createGate();
      let firstDispose = true;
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
        createBackendOverride: () => ({
          label: "race-test-voice",
          supports: () => true,
          warm: async () => undefined,
          synthesize: async () => ({ samples: new Float32Array(16_000), sampleRate: 16_000 }),
          rest: async () => undefined,
          dispose: async () => {
            if (firstDispose) {
              firstDispose = false;
              await disposeGate.promise;
            }
          },
        }),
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

      // Start a voice change (enters rebuildVoice and blocks inside backend.dispose()).
      controller.chooseVoice("light", "default");
      await new Promise((r) => setTimeout(r, 20));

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

      // Now let the voice rebuild finish while still muted.
      disposeGate.open();
      await new Promise((r) => setTimeout(r, 50));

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
