import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../src/core/config.ts";
import { AstraDaemon } from "../../src/daemon/runtime.ts";
import type {
  HardwareAuthSdJwtActionResult,
  HardwareAuthSdJwtSnapshotView,
} from "../../src/shared/v80HardwareAuthSdJwtIpc.ts";
import { testLimit } from "../helpers/testLimit.ts";
import { VirtualCtap2Authenticator } from "../helpers/virtualCtap2TestHelper.ts";
import { REPO_ROOT } from "./helpers/contractProbe.ts";

/**
 * Roadmap v8 Phase `v8.0` Track 2 Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof
 * (`tests/e2e/v80_webauthn_sdjwt_workbench.e2e.ts`).
 *
 * Exercises the mounted Workbench *Credentials & Presence* surface end-to-end:
 * - `#tab-credentials`, `#panel-credentials`, `#credential-disclosure-root`
 * - `#hw-presence-mode-badge`, `#hw-lock-badge`, `#hw-enroll-btn`, `#hw-lock-toggle-btn`,
 *   `#hw-verify-presence-btn`, `#hw-selftest-btn`
 * - `#sdjwt-issue-sample-btn`, per-claim checkboxes (`#sdjwt-claim-chk-*`),
 *   `#sdjwt-shared-fields-preview`, `#sdjwt-withheld-fields-preview`, `#sdjwt-kbjwt-preview`,
 *   `#sdjwt-present-btn`, `#sdjwt-verify-btn`, `#sdjwt-leak-audit-badge`, `#sdjwt-verify-badge`
 *
 * Supports BOTH:
 * - Mode A: Live built Electron 45 CDP execution on `127.0.0.1`
 * - Mode B: Forced offline headless daemon fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`)
 */

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function pickEphemeralLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        rejectPort(new Error("Could not allocate loopback port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
  });
}

interface CdpTarget {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly url: string;
  readonly webSocketDebuggerUrl?: string;
}

class LoopbackCdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (err: Error) => void }
  >();
  readonly pageExceptions: string[] = [];
  readonly consoleErrors: string[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
      let msg: {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string };
      };
      try {
        msg = JSON.parse(raw) as typeof msg;
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.["exceptionDetails"] as { text?: string } | undefined;
        this.pageExceptions.push(details?.text ?? JSON.stringify(msg.params));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.["type"] === "error") {
        this.consoleErrors.push(JSON.stringify(msg.params?.["args"] ?? []));
      }
    });
  }

  static async connect(wsUrl: string): Promise<LoopbackCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.addEventListener("open", () => resolveOpen(), { once: true });
      ws.addEventListener(
        "error",
        () => rejectOpen(new Error(`Failed to open loopback CDP socket: ${wsUrl}`)),
        { once: true },
      );
    });
    const client = new LoopbackCdpClient(ws);
    await client.send("Runtime.enable");
    return client;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolveSend, rejectSend) => {
      this.pending.set(id, { resolve: resolveSend, reject: rejectSend });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ??
          res.exceptionDetails.text ??
          "CDP evaluate exception",
      );
    }
    return res.result?.value as T;
  }

  async waitFor<T>(expr: string, timeoutMs = 20_000, label = expr): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await this.eval<T>(expr);
      if (value) return value;
      await pause(120);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function listCdpTargets(port: number): Promise<CdpTarget[]> {
  const res = await fetch(`http://127.0.0.1:${port}/json`, { redirect: "error" });
  if (!res.ok) throw new Error(`CDP /json HTTP ${res.status}`);
  return (await res.json()) as CdpTarget[];
}

async function waitForCdpTarget(
  port: number,
  matcher: (t: CdpTarget) => boolean,
  timeoutMs = 25_000,
): Promise<CdpTarget> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await listCdpTargets(port);
      const found = targets.find((t) => t.webSocketDebuggerUrl && matcher(t));
      if (found) return found;
    } catch {
      // Wait for Electron CDP listener
    }
    await pause(180);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for CDP target on port ${port}`);
}

const activeChildren: ChildProcess[] = [];
let activeDaemon: AstraDaemon | null = null;
let activeTmpRoot: string | null = null;

afterEach(async () => {
  if (activeDaemon) {
    await activeDaemon.stop().catch(() => undefined);
    activeDaemon = null;
  }
  while (activeChildren.length > 0) {
    const child = activeChildren.pop();
    if (child && child.exitCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      await new Promise<void>((done) => {
        const t = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          done();
        }, 3_000);
        child.once("exit", () => {
          clearTimeout(t);
          done();
        });
      });
    }
  }
  if (activeTmpRoot) {
    await rm(activeTmpRoot, { recursive: true, force: true }).catch(() => undefined);
    activeTmpRoot = null;
  }
});

describe("Phase v8.0 Track 2 Dual-Mode E2E: Workbench Credentials & Presence (WebAuthn L3 prf + RFC 9901 SD-JWT)", () => {
  it(
    "[Tier 2][v8.0] exercises Workbench Hardware Presence Auth, fail-closed hardware lock, and RFC 9901 SD-JWT minimal-claim disclosure preview end-to-end",
    async () => {
      const electronBin = resolve(
        REPO_ROOT,
        "node_modules/electron/dist",
        process.platform === "win32" ? "electron.exe" : "electron",
      );
      const mainEntry = resolve(REPO_ROOT, "out/main/index.js");
      const preloadWorkbench = resolve(REPO_ROOT, "out/preload/workbench.cjs");
      const rendererWorkbench = resolve(REPO_ROOT, "out/renderer/workbench.html");

      expect(existsSync(mainEntry), "Built out/main/index.js must exist").toBe(true);
      expect(existsSync(preloadWorkbench), "Built out/preload/workbench.cjs must exist").toBe(true);
      expect(existsSync(rendererWorkbench), "Built out/renderer/workbench.html must exist").toBe(true);
      expect(existsSync(resolve(REPO_ROOT, "out/preload/chunks"))).toBe(false);

      const [workbenchPreloadSrc, workbenchHtml] = await Promise.all([
        readFile(preloadWorkbench, "utf8"),
        readFile(rendererWorkbench, "utf8"),
      ]);
      expect(workbenchPreloadSrc).toContain("hardware-auth-sdjwt:snapshot");
      expect(workbenchPreloadSrc).toContain("hardware-auth-sdjwt:begin-registration");
      expect(workbenchPreloadSrc).toContain("hardware-auth-sdjwt:begin-assertion");
      expect(workbenchPreloadSrc).toContain("hardware-auth-sdjwt:enroll-authenticator");
      expect(workbenchPreloadSrc).toContain("hardware-auth-sdjwt:set-hardware-lock");
      expect(workbenchPreloadSrc).toContain("hardware-auth-sdjwt:present-credential");
      expect(workbenchPreloadSrc).toContain("hardware-auth-sdjwt:verify-presentation");
      expect(workbenchHtml).toContain("tab-credentials");
      expect(workbenchHtml).toContain("panel-credentials");

      const tmpRoot = join(tmpdir(), `astra-v80-webauthn-sdjwt-e2e-${Date.now()}-${process.pid}`);
      activeTmpRoot = tmpRoot;
      const fakeHome = join(tmpRoot, "home");
      const xdgConfig = join(tmpRoot, "xdg-config");
      const xdgData = join(tmpRoot, "xdg-data");
      const xdgCache = join(tmpRoot, "xdg-cache");
      const dataDir = join(tmpRoot, "data");
      const workspaceDir = join(tmpRoot, "workspace");
      const daemonSocket = join(tmpRoot, "daemon.sock");

      await Promise.all([
        mkdir(fakeHome, { recursive: true }),
        mkdir(xdgConfig, { recursive: true }),
        mkdir(xdgData, { recursive: true }),
        mkdir(xdgCache, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(workspaceDir, { recursive: true }),
      ]);

      // ── Mode B: Forced Offline Headless Daemon Fallback ──
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        const config = new ConfigStore(join(dataDir, "config.json"));
        await config.load();
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          config,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v80-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        // 1. Snapshot + real OS hardware probe
        const initial = (await daemon.invokeRpc(
          "hardwareAuthSdJwt.snapshot",
          {},
        )) as HardwareAuthSdJwtSnapshotView;
        expect(initial.vaultLocked).toBe(false);
        expect(initial.hardwareProbe.passphraseFallbackAvailable).toBe(true);
        expect(initial.hardwareProbe.capabilities.length).toBeGreaterThanOrEqual(1);

        // 2. Without a physical authenticator, enrollAuthenticator({}) MUST refuse fail-closed (ZERO virtual keypair!)
        const noHwEnroll = (await daemon.invokeRpc("hardwareAuthSdJwt.enrollAuthenticator", {
          label: "Should-Refuse-Without-Hardware",
        })) as HardwareAuthSdJwtActionResult;
        expect(noHwEnroll.ok).toBe(false);
        expect(noHwEnroll.code).toBe("HARDWARE_AUTHENTICATOR_UNAVAILABLE");
        expect(noHwEnroll.message).toContain("No physical hardware authenticator available");

        const lockWithoutHw = (await daemon.invokeRpc("hardwareAuthSdJwt.setHardwareLock", {
          required: true,
        })) as HardwareAuthSdJwtActionResult;
        expect(lockWithoutHw.ok).toBe(false);

        // 2b. Real WebAuthn L3 challenge -> externalSubmission enrollment (test harness strictly in tests/)
        const beginReg = (await daemon.invokeRpc(
          "hardwareAuthSdJwt.beginRegistration",
          {},
        )) as HardwareAuthSdJwtActionResult;
        expect(beginReg.ok).toBe(true);
        expect(beginReg.challenge).toBeDefined();
        if (!beginReg.challenge) throw new Error("Expected registration challenge");

        const testHarnessAuth = new VirtualCtap2Authenticator({
          alg: -7,
          transport: "usb_fido2",
          label: "Headless-E2E-USB-FIDO2",
          prfSupported: true,
        });
        const enrolled = (await daemon.invokeRpc("hardwareAuthSdJwt.enrollAuthenticator", {
          externalSubmission: testHarnessAuth.createRegistration({
            challenge: beginReg.challenge,
          }),
        })) as HardwareAuthSdJwtActionResult;
        expect(enrolled.ok).toBe(true);
        expect(enrolled.snapshot.enrolledCount).toBe(1);

        const lockedPolicy = (await daemon.invokeRpc("hardwareAuthSdJwt.setHardwareLock", {
          required: true,
        })) as HardwareAuthSdJwtActionResult;
        expect(lockedPolicy.ok).toBe(true);
        expect(lockedPolicy.snapshot.hardwareLockRequired).toBe(true);

        const beginAssert = (await daemon.invokeRpc("hardwareAuthSdJwt.beginAssertion", {
          purpose: "vault-unlock",
          contextId: "owner-vault",
        })) as HardwareAuthSdJwtActionResult;
        expect(beginAssert.ok).toBe(true);
        if (!beginAssert.challenge) throw new Error("Expected assertion challenge");

        const presence = (await daemon.invokeRpc("hardwareAuthSdJwt.verifyPresence", {
          requirePrf: true,
          externalSubmission: testHarnessAuth.createAssertion({
            challenge: beginAssert.challenge,
          }),
        })) as HardwareAuthSdJwtActionResult;
        expect(presence.ok).toBe(true);
        expect(presence.receipt?.userVerified).toBe(true);
        expect(presence.receipt?.prfDerivedKeyFingerprintSha256?.length).toBe(64);

        // 3. Issue 6-claim RFC 9901 SD-JWT, preview minimal disclosure, present ONLY membership_tier, verify 0 leaks + kb+jwt
        const issued = (await daemon.invokeRpc("hardwareAuthSdJwt.issueCredential", {
          preset: "identity_membership_6claim",
          alg: "ES256",
        })) as HardwareAuthSdJwtActionResult;
        expect(issued.ok).toBe(true);
        const cred = issued.snapshot.credentials[0];
        expect(cred).toBeDefined();
        if (!cred) throw new Error("Expected issued credential");
        expect(cred.claims.length).toBe(6);

        const preview = (await daemon.invokeRpc("hardwareAuthSdJwt.previewDisclosure", {
          credentialId: cred.id,
          revealClaimNames: ["membership_tier"],
          audience: "https://concierge.example",
          nonce: "headless-nonce-12345678",
        })) as HardwareAuthSdJwtActionResult;
        expect(preview.ok).toBe(true);
        expect(preview.preview?.sharedClaims.map((c) => c.name)).toEqual(["membership_tier"]);
        expect(preview.preview?.withheldClaimNames).toHaveLength(5);

        const presented = (await daemon.invokeRpc("hardwareAuthSdJwt.presentCredential", {
          credentialId: cred.id,
          revealClaimNames: ["membership_tier"],
          audience: "https://concierge.example",
          nonce: "headless-nonce-12345678",
        })) as HardwareAuthSdJwtActionResult;
        expect(presented.ok).toBe(true);
        expect(presented.presentation?.wireLeakAudit.clean).toBe(true);
        expect(presented.presentation?.revealedClaimNames).toEqual(["membership_tier"]);
        expect(presented.presentation?.withheldClaimNames).toHaveLength(5);

        const pres = presented.presentation;
        expect(pres).toBeDefined();
        if (!pres) throw new Error("Expected SD-JWT presentation");
        const verified = (await daemon.invokeRpc("hardwareAuthSdJwt.verifyPresentation", {
          presentation: pres.presentation,
          issuerPublicKeyPem: pres.issuerPublicKeyPem,
          expectedAudience: "https://concierge.example",
          expectedNonce: "headless-nonce-12345678",
        })) as HardwareAuthSdJwtActionResult;
        expect(verified.ok).toBe(true);
        expect(verified.verification?.valid).toBe(true);
        expect(verified.verification?.claims).toEqual({ membership_tier: "platinum_verified" });

        // 4. Live daemon self-test (adversarial replay / UV=0 / passphrase bypass / wrong aud)
        const selfTest = (await daemon.invokeRpc(
          "hardwareAuthSdJwt.runSelfTest",
          {},
        )) as HardwareAuthSdJwtActionResult;
        expect(selfTest.ok).toBe(true);
        expect(selfTest.code).toBe("SELF_TEST_PASSED");

        // 5. Vault lock redacts credentials & authenticators fail-closed
        daemon.setP6Locked(true);
        const lockedSnap = (await daemon.invokeRpc(
          "hardwareAuthSdJwt.snapshot",
          {},
        )) as HardwareAuthSdJwtSnapshotView;
        expect(lockedSnap.vaultLocked).toBe(true);
        expect(lockedSnap.authenticators).toEqual([]);
        expect(lockedSnap.credentials).toEqual([]);
        return;
      }

      // ── Mode A: Live Built Electron 45 CDP Execution on 127.0.0.1 ──
      const cdpPort = await pickEphemeralLoopbackPort();
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        XDG_CACHE_HOME: xdgCache,
        ASTRA_NAVI_DATA_DIR: dataDir,
        ASTRA_NAVI_WORKSPACE: workspaceDir,
        ASTRA_NAVI_DAEMON_SOCKET: daemonSocket,
        ASTRA_NAVI_PASSPHRASE: "v80-e2e-live-electron-passphrase",
        ASTRA_NAVI_DOGFOOD_WORKBENCH: "1",
        ASTRA_NAVI_DISABLE_GPU_COMPOSITING: "1",
        ASTRA_NAVI_DISABLE_VOICE_BOOTSTRAP: "1",
        ELECTRON_ENABLE_LOGGING: "1",
      };
      delete childEnv["ELECTRON_RUN_AS_NODE"];

      const child = spawn(
        electronBin,
        [
          `--remote-debugging-port=${cdpPort}`,
          "--remote-debugging-address=127.0.0.1",
          "--no-sandbox",
          "--disable-gpu-sandbox",
          mainEntry,
        ],
        {
          cwd: REPO_ROOT,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      activeChildren.push(child);

      const stderrLines: string[] = [];
      child.stderr?.on("data", (buf: Buffer) => stderrLines.push(buf.toString("utf8")));

      const wbTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("workbench.html"),
        30_000,
      );
      if (!wbTarget.webSocketDebuggerUrl) {
        throw new Error("Missing workbench CDP websocket URL");
      }
      const wbCdp = await LoopbackCdpClient.connect(wbTarget.webSocketDebuggerUrl);

      try {
        await wbCdp.waitFor<boolean>(
          `Boolean(
            window.workbench &&
            window.workbench.credentials &&
            document.getElementById('tab-credentials') &&
            document.getElementById('panel-credentials') &&
            document.getElementById('wb-subtitle') &&
            !document.getElementById('wb-subtitle').textContent.includes('Loading')
          )`,
          25_000,
          "Workbench hydration with Credentials & Presence bridge",
        );

        await wbCdp.eval(`document.getElementById('tab-credentials').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('panel-credentials') &&
            !document.getElementById('panel-credentials').hidden &&
            document.getElementById('credential-disclosure-root') &&
            document.getElementById('hw-presence-mode-badge') &&
            document.getElementById('hw-enroll-btn') &&
            document.getElementById('sdjwt-issue-sample-btn')
          )`,
          15_000,
          "Credentials & Presence panel rendered",
        );

        // 1. Verify honest hardware availability state (no fake virtual keypair enrollment!)
        const hwState = await wbCdp.eval<{
          enrollDisabled: boolean;
          lockDisabled: boolean;
          unavailableNotice: string;
          enrolledRows: number;
        }>(`({
          enrollDisabled: Boolean(document.getElementById('hw-enroll-btn')?.disabled),
          lockDisabled: Boolean(document.getElementById('hw-lock-toggle-btn')?.disabled),
          unavailableNotice: document.getElementById('hw-unavailable-notice')?.textContent || '',
          enrolledRows: document.querySelectorAll('[data-authenticator-id]').length
        })`);
        expect(hwState.enrolledRows).toBe(0);
        if (hwState.enrollDisabled) {
          expect(hwState.unavailableNotice).toContain(
            "No physical hardware authenticator available on this system — local passphrase unlock remains active.",
          );
          expect(hwState.lockDisabled).toBe(true);
        }

        // 4. Issue 6-claim RFC 9901 SD-JWT credential via UI button & inspect minimal-claim disclosure preview
        await wbCdp.eval(`document.getElementById('sdjwt-issue-sample-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('sdjwt-claim-chk-membership_tier') &&
            document.getElementById('sdjwt-claim-chk-ssn_last4') &&
            document.getElementById('sdjwt-shared-fields-preview') &&
            document.getElementById('sdjwt-withheld-fields-preview')
          )`,
          10_000,
          "6-claim RFC 9901 SD-JWT credential and per-claim disclosure checkboxes rendered",
        );

        const defaultPreview = await wbCdp.eval<{
          sharedText: string;
          withheldText: string;
          kbText: string;
          tierChecked: boolean;
          ssnChecked: boolean;
        }>(`({
          sharedText: document.getElementById('sdjwt-shared-fields-preview')?.textContent || '',
          withheldText: document.getElementById('sdjwt-withheld-fields-preview')?.textContent || '',
          kbText: document.getElementById('sdjwt-kbjwt-preview')?.textContent || '',
          tierChecked: Boolean(document.getElementById('sdjwt-claim-chk-membership_tier')?.checked),
          ssnChecked: Boolean(document.getElementById('sdjwt-claim-chk-ssn_last4')?.checked)
        })`);
        expect(defaultPreview.tierChecked).toBe(true);
        expect(defaultPreview.ssnChecked).toBe(false);
        expect(defaultPreview.sharedText).toContain("membership_tier");
        expect(defaultPreview.withheldText).toContain("ssn_last4");
        expect(defaultPreview.withheldText).toContain("email");
        expect(defaultPreview.kbText).toContain("typ=kb+jwt");

        // 5. Compute live sd_hash preview, Approve & Present minimal SD-JWT, and Verify RFC 9901 + kb+jwt!
        await wbCdp.eval(`document.getElementById('sdjwt-preview-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('sdjwt-kbjwt-preview')?.textContent?.includes('sd_hash=')`,
          10_000,
          "Live kb+jwt sd_hash preview rendered",
        );

        const firstNonce = await wbCdp.eval<string>(
          `document.getElementById('sdjwt-nonce-input')?.value`,
        );
        expect(firstNonce).toMatch(/^nonce_/);
        await wbCdp.eval(`document.getElementById('sdjwt-present-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('sdjwt-leak-audit-badge')?.dataset?.wireLeakClean === 'true'`,
          10_000,
          "Presented RFC 9901 SD-JWT passes 0-undisclosed-leak wire audit",
        );

        await wbCdp.eval(`document.getElementById('sdjwt-verify-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('sdjwt-verify-badge')?.dataset?.sdjwtVerified === 'true'`,
          10_000,
          "Presented RFC 9901 SD-JWT + kb+jwt verified live in Electron Workbench",
        );

        // A nonce counts once. The page has another one ready, so a second round passes as well.
        const secondNonce = await wbCdp.eval<string>(
          `document.getElementById('sdjwt-nonce-input')?.value`,
        );
        expect(secondNonce).not.toBe(firstNonce);
        await wbCdp.eval(`document.getElementById('sdjwt-present-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('sdjwt-result-card') !== null && document.getElementById('sdjwt-verify-badge') === null`,
          10_000,
          "Second presentation, not verified yet",
        );
        await wbCdp.eval(`document.getElementById('sdjwt-verify-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('sdjwt-verify-badge')?.dataset?.sdjwtVerified === 'true'`,
          10_000,
          "Second presentation verified too",
        );

        // 6. Run full adversarial WebAuthn + SD-JWT self-test in UI
        await wbCdp.eval(`document.getElementById('hw-selftest-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('hw-selftest-result')?.textContent?.startsWith('PASS:')`,
          10_000,
          "Adversarial self-test PASS rendered in UI",
        );

        expect(wbCdp.pageExceptions, `Workbench page exceptions: ${stderrLines.join("")}`).toEqual([]);
        expect(wbCdp.consoleErrors, `Workbench console errors: ${stderrLines.join("")}`).toEqual([]);
      } finally {
        wbCdp.close();
      }
    },
    testLimit(90_000),
  );
});
