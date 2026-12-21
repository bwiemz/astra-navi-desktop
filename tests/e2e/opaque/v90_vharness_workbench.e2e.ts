import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../../src/core/config.ts";
import {
  IMMUTABLE_TAP_SPEC_SHA256,
  VHARNESS_AUDIT_SEALED_FILE,
} from "../../../src/core/tapProofTickets.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type {
  VHarnessActionResult,
  VHarnessSnapshotView,
} from "../../../src/shared/v90VharnessIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof for Phase v9.0 Track 1:
 * Verus-Verified `astra-vharness-kernel` Microkernel & Lean 4 `TAP` Proof-Carrying Action Tickets
 * (`tests/e2e/opaque/v90_vharness_workbench.e2e.ts`).
 *
 * Exercises the REAL Workbench *Kernel & Proof Ticket Audit* surface end-to-end:
 * - Zero preload chunks (`out/preload/chunks` absent) and all `vharness:*` IPC channels present
 * - Cold-boot lazy standby (`0` cold-boot writes to `vharness-audit.enc`, Verus proof attestation
 *   badge `44 verified, 0 errors`, Kani harness badge, on-disk Lean 4 SHA-256 verified)
 * - Live kernel probe (`#vh-probe-btn`) starting real compiled `astra-vharness-kernel` binary
 * - Live TAP & cancel-barrier self-test (`#vh-selftest-btn`) proving valid Tier-3 ticket pass,
 *   replay block, forged signature block, immutable `formal/lean/` block, cancel barrier block,
 *   `< 1.5 ms` kernel latency, populated ticket & cancel rejection lists, and encrypted
 *   `vharness-audit.enc` persistence with `0` plaintext bytes
 * - Manual cancel barrier latch (`#vh-cancel-btn`), vault-lock fail-closed redaction, and
 *   zero-orphan teardown on exit
 *
 * Supports BOTH:
 * - Mode A: Live built Electron 45 CDP execution on `127.0.0.1` (`0` console/page errors)
 * - Mode B: Forced offline headless daemon fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`)
 */

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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
      // wait for Electron CDP listener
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

describe("Phase v9.0 Track 1 Dual-Mode E2E: Workbench Kernel & Proof Ticket Audit", () => {
  it(
    "[Tier 2][v9.0] verifies Verus astra-vharness-kernel live probe, TAP self-test, cancel barrier, encrypted audit ledger, and vault-lock redaction",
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
      expect(workbenchPreloadSrc).toContain("vharness:snapshot");
      expect(workbenchPreloadSrc).toContain("vharness:probe-kernel");
      expect(workbenchPreloadSrc).toContain("vharness:cancel-active-turn");
      expect(workbenchPreloadSrc).toContain("vharness:run-self-test");
      expect(workbenchHtml).toContain("tab-vharness");
      expect(workbenchHtml).toContain("panel-vharness");

      const tmpRoot = join(tmpdir(), `astra-v90-vharness-e2e-${Date.now()}-${process.pid}`);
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
          encryptionPassphrase: "v90-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const auditFile = join(dataDir, VHARNESS_AUDIT_SEALED_FILE);
        expect(existsSync(auditFile)).toBe(false);

        const initial = (await daemon.invokeRpc("vharness.snapshot", {})) as VHarnessSnapshotView;
        expect(initial.vaultLocked).toBe(false);
        expect(initial.kernel.binaryFound).toBe(true);
        expect(initial.kernel.running).toBe(false);
        expect(initial.formal.verusVerifiedItems).toBeGreaterThanOrEqual(40);
        expect(initial.formal.verusErrors).toBe(0);
        expect(initial.formal.zeroAdmitAssume).toBe(true);
        expect(initial.formal.kaniHarnessCount).toBeGreaterThanOrEqual(5);
        expect(initial.formal.pinnedSpecSha256).toBe(IMMUTABLE_TAP_SPEC_SHA256);
        expect(initial.formal.onDiskSpecMatched).toBe(true);
        expect(initial.storage.persisted).toBe(false);

        const probed = (await daemon.invokeRpc("vharness.probeKernel", {})) as VHarnessActionResult;
        expect(probed.ok).toBe(true);
        expect(probed.code).toBe("KERNEL_READY");
        expect(probed.snapshot.kernel.running).toBe(true);
        expect(probed.snapshot.kernel.signingKeyArmed).toBe(true);
        const kernelPid = probed.snapshot.kernel.pid ?? 0;
        expect(kernelPid).toBeGreaterThan(0);

        const selfTest = (await daemon.invokeRpc("vharness.runSelfTest", {})) as VHarnessActionResult;
        expect(selfTest.ok).toBe(true);
        expect(selfTest.code).toBe("SELF_TEST_PASSED");
        expect(selfTest.snapshot.latency.hasSamples).toBe(true);
        expect(selfTest.snapshot.latency.p95KernelMs).not.toBeNull();
        expect(selfTest.snapshot.latency.p95KernelMs ?? Number.POSITIVE_INFINITY).toBeLessThan(1.5);
        expect(selfTest.snapshot.recentTickets.length).toBeGreaterThanOrEqual(4);
        expect(selfTest.snapshot.recentCancelRejections.length).toBeGreaterThanOrEqual(1);
        expect(existsSync(auditFile)).toBe(true);
        const rawAudit = await readFile(auditFile, "utf8");
        expect(rawAudit).not.toContain("selftest-release.sh");
        expect(rawAudit).not.toContain("ERR_NONCE_REPLAYED");

        const cancelled = (await daemon.invokeRpc("vharness.cancelActiveTurn", {
          reason: "headless_e2e_barrier",
        })) as VHarnessActionResult;
        expect(cancelled.ok).toBe(true);
        expect(cancelled.code).toBe("CANCEL_BARRIER_LATCHED");
        expect(cancelled.snapshot.kernel.turnCancelled).toBe(true);

        // Vault lock redacts & blocks probes/mutations fail-closed
        daemon.setP6Locked(true);
        const lockedSnap = (await daemon.invokeRpc("vharness.snapshot", {})) as VHarnessSnapshotView;
        expect(lockedSnap.vaultLocked).toBe(true);
        expect(lockedSnap.recentTickets).toEqual([]);
        expect(lockedSnap.recentCancelRejections).toEqual([]);
        expect(lockedSnap.kernel.pid).toBeNull();
        const lockedProbe = (await daemon.invokeRpc("vharness.probeKernel", {})) as VHarnessActionResult;
        expect(lockedProbe.ok).toBe(false);
        expect(lockedProbe.code).toBe("VAULT_LOCKED");

        // Teardown leaves zero orphan microkernel process
        await daemon.stop();
        activeDaemon = null;
        await pause(150);
        expect(isPidAlive(kernelPid)).toBe(false);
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
        ASTRA_NAVI_PASSPHRASE: "v90-e2e-live-electron-passphrase",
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
            window.workbench.vharness &&
            document.getElementById('tab-vharness') &&
            document.getElementById('panel-vharness') &&
            document.getElementById('wb-subtitle') &&
            !document.getElementById('wb-subtitle').textContent.includes('Loading')
          )`,
          25_000,
          "Workbench hydration with Kernel & Proof Ticket Audit bridge",
        );

        await wbCdp.eval(`document.getElementById('tab-vharness').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('panel-vharness') &&
            !document.getElementById('panel-vharness').hidden &&
            document.getElementById('vharness-audit-root') &&
            document.getElementById('vh-verus-badge')?.textContent?.includes('44 verified, 0 errors') &&
            document.getElementById('vh-spec-badge')?.textContent?.includes('SHA-256 verified') &&
            document.getElementById('vh-storage-badge')?.textContent?.includes('0 cold-boot writes')
          )`,
          15_000,
          "Kernel & Proof Ticket Audit panel rendered in lazy standby with verified Verus & Lean 4 badges",
        );

        // 1. Probe live compiled Rust microkernel
        await wbCdp.eval(`document.getElementById('vh-probe-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('vh-kernel-status-badge')?.textContent?.includes('Kernel online') &&
            document.getElementById('vh-signing-key-badge')?.textContent?.includes('armed')
          )`,
          15_000,
          "Real compiled astra-vharness-kernel binary online with stdin HMAC key armed",
        );

        // 2. Run live TAP & cancel-barrier self-test via UI
        await wbCdp.eval(`document.getElementById('vh-selftest-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('vh-selftest-line')?.textContent?.startsWith('PASS:') &&
            document.getElementById('vh-latency-line')?.textContent?.includes('Measured') &&
            document.getElementById('vh-tickets-list')?.children?.length >= 4 &&
            document.getElementById('vh-cancel-rejections-list')?.children?.length >= 1 &&
            document.getElementById('vh-storage-badge')?.textContent?.includes('sealed')
          )`,
          20_000,
          "Live TAP & cancel-barrier self-test PASS rendered with tickets, cancel rejections, and sealed audit file",
        );

        // Verify encrypted vharness-audit.enc on disk has 0 plaintext
        const auditFile = join(dataDir, VHARNESS_AUDIT_SEALED_FILE);
        expect(existsSync(auditFile)).toBe(true);
        const rawAudit = await readFile(auditFile, "utf8");
        expect(rawAudit).not.toContain("selftest-release.sh");
        expect(rawAudit).not.toContain("ERR_NONCE_REPLAYED");

        // 3. Latch manual cancel barrier via UI
        await wbCdp.eval(`document.getElementById('vh-cancel-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('wb-status')?.textContent?.includes('Causal cancel barrier latched')`,
          10_000,
          "Manual cancel barrier latched via Workbench UI",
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
