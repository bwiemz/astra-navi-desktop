import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../../src/core/config.ts";
import { CAUSAL_GROUND_SEALED_FILE } from "../../../src/core/sharedGroundLedger.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type {
  CausalGroundActionResult,
  CausalGroundSnapshotView,
} from "../../../src/shared/v91CausalGroundIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof for Phase v9.1 Track 2:
 * Selective `CMI` Causal Memory Gating, `CausalCompose` Tool-Effect Graph, Inspectable
 * Symbolic Shared-Ground Ledger & Adaptive Anti-Deskilling Agency Slider
 * (`tests/e2e/opaque/v91_causal_ground_workbench.e2e.ts`).
 *
 * Exercises the REAL Workbench *Shared Ground & Causality* surface end-to-end:
 * - Zero preload chunks (`out/preload/chunks` absent) and all `causal-ground:*` channels present
 * - Cold-boot `0` writes to `causal-ground.enc`
 * - Adding a Shared-Ground row, inline Editing it, Deleting it, running live CMI + CausalCompose
 *   verification, switching Agency mode (`socratic_mentor`), verifying `0` plaintext bytes on disk
 * - Restart recovery + fail-closed vault-lock redaction (`VAULT_LOCKED`)
 *
 * Supports BOTH:
 * - Mode A: Live built Electron 45 CDP execution on `127.0.0.1` (`0` console/page errors)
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

describe("Phase v9.1 Track 2 Dual-Mode E2E: Workbench Shared Ground & Causality", () => {
  it(
    "[Tier 2][v9.1] verifies Selective CMI, CausalCompose edges, Shared-Ground Edit/Delete CRUD, Agency Slider, sealed causal-ground.enc, and vault-lock redaction",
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
      expect(workbenchPreloadSrc).toContain("causal-ground:snapshot");
      expect(workbenchPreloadSrc).toContain("causal-ground:upsert-entry");
      expect(workbenchPreloadSrc).toContain("causal-ground:edit-entry");
      expect(workbenchPreloadSrc).toContain("causal-ground:delete-entry");
      expect(workbenchPreloadSrc).toContain("causal-ground:set-agency-mode");
      expect(workbenchPreloadSrc).toContain("causal-ground:run-self-test");
      expect(workbenchHtml).toContain("tab-shared-ground");
      expect(workbenchHtml).toContain("panel-shared-ground");

      const tmpRoot = join(tmpdir(), `astra-v91-causal-ground-e2e-${Date.now()}-${process.pid}`);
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
          encryptionPassphrase: "v91-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const sealedFile = join(dataDir, CAUSAL_GROUND_SEALED_FILE);
        expect(existsSync(sealedFile)).toBe(false);

        const initial = (await daemon.invokeRpc(
          "causalGround.snapshot",
          {},
        )) as CausalGroundSnapshotView;
        expect(initial.vaultLocked).toBe(false);
        expect(initial.agency.agencyMode).toBe("copilot");
        expect(initial.agency.outboundTelemetryBytes).toBe(0);
        expect(initial.storage.persisted).toBe(false);
        expect(existsSync(sealedFile)).toBe(false);

        const added = (await daemon.invokeRpc("causalGround.upsertEntry", {
          category: "declared_constraints",
          key: "constraint:no-force-push",
          summary: "E2E_CANARY_9918 never force-push main",
          sourceEventId: "e2e-headless-1",
        })) as CausalGroundActionResult;
        expect(added.ok).toBe(true);
        expect(added.entryId).toBeTruthy();

        const edited = (await daemon.invokeRpc("causalGround.editEntry", {
          id: added.entryId,
          summary: "E2E_CANARY_9918 updated constraint verified",
        })) as CausalGroundActionResult;
        expect(edited.ok).toBe(true);
        expect(
          edited.snapshot.sharedGround.entries.some((e) =>
            e.summary.includes("updated constraint verified"),
          ),
        ).toBe(true);

        const selfTest = (await daemon.invokeRpc(
          "causalGround.runSelfTest",
          {},
        )) as CausalGroundActionResult;
        expect(selfTest.ok).toBe(true);
        expect(selfTest.code).toBe("SELF_TEST_PASSED");
        expect(selfTest.snapshot.cmi.rejectedPoisonCount).toBeGreaterThanOrEqual(1);
        expect(selfTest.snapshot.cmi.p95Ms ?? Number.POSITIVE_INFINITY).toBeLessThan(150);
        expect(selfTest.snapshot.causalCompose.edgeCount).toBeGreaterThanOrEqual(3);
        expect(existsSync(sealedFile)).toBe(true);

        const rawSealed = await readFile(sealedFile, "utf8");
        expect(rawSealed).not.toContain("E2E_CANARY_9918");
        expect(rawSealed).not.toContain("constraint:no-force-push");

        const switched = (await daemon.invokeRpc("causalGround.setAgencyMode", {
          mode: "socratic_mentor",
        })) as CausalGroundActionResult;
        expect(switched.ok).toBe(true);
        expect(switched.snapshot.agency.agencyMode).toBe("socratic_mentor");

        const deleted = (await daemon.invokeRpc("causalGround.deleteEntry", {
          id: added.entryId,
        })) as CausalGroundActionResult;
        expect(deleted.ok).toBe(true);
        expect(
          deleted.snapshot.sharedGround.entries.some((e) => e.id === added.entryId),
        ).toBe(false);

        // Vault lock redacts & blocks fail-closed
        daemon.setP6Locked(true);
        const lockedSnap = (await daemon.invokeRpc(
          "causalGround.snapshot",
          {},
        )) as CausalGroundSnapshotView;
        expect(lockedSnap.vaultLocked).toBe(true);
        expect(lockedSnap.sharedGround.entries).toEqual([]);
        expect(lockedSnap.causalCompose.edges).toEqual([]);
        const lockedMut = (await daemon.invokeRpc("causalGround.runSelfTest", {})) as CausalGroundActionResult;
        expect(lockedMut.ok).toBe(false);
        expect(lockedMut.code).toBe("VAULT_LOCKED");

        await daemon.stop();
        activeDaemon = null;

        // Restart recovery proves persistence of CausalCompose edges + Shared Ground findings + sealed config.enc
        const daemon2 = new AstraDaemon({
          dataDirOverride: dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v91-e2e-headless-passphrase",
        });
        activeDaemon = daemon2;
        await daemon2.start();
        const afterRestart = (await daemon2.invokeRpc(
          "causalGround.snapshot",
          {},
        )) as CausalGroundSnapshotView;
        expect(afterRestart.causalCompose.edgeCount).toBeGreaterThanOrEqual(3);
        expect(afterRestart.sharedGround.entryCount).toBeGreaterThanOrEqual(1);
        expect(afterRestart.agency.agencyMode).toBe("socratic_mentor");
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
        ASTRA_NAVI_PASSPHRASE: "v91-e2e-live-electron-passphrase",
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
            window.workbench.causalGround &&
            document.getElementById('tab-shared-ground') &&
            document.getElementById('panel-shared-ground') &&
            document.getElementById('wb-subtitle') &&
            !document.getElementById('wb-subtitle').textContent.includes('Loading')
          )`,
          25_000,
          "Workbench hydration with Shared Ground & Causality bridge",
        );

        await wbCdp.eval(`document.getElementById('tab-shared-ground').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('panel-shared-ground') &&
            !document.getElementById('panel-shared-ground').hidden &&
            document.getElementById('shared-ground-root') &&
            document.getElementById('sg-agency-mode-badge')?.textContent?.includes('Co-Pilot') &&
            document.getElementById('sg-storage-badge')?.textContent?.includes('0 cold-boot writes')
          )`,
          15_000,
          "Shared Ground panel rendered with 0 cold-boot writes and Co-Pilot default",
        );

        // 1. Add a Shared-Ground row via UI form
        await wbCdp.eval(`(() => {
          const key = document.getElementById('sg-add-key');
          const sum = document.getElementById('sg-add-summary');
          key.value = 'constraint:live-cdp-check';
          key.dispatchEvent(new Event('input', { bubbles: true }));
          sum.value = 'CDP_CANARY_4412 initial constraint';
          sum.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('sg-add-submit').click();
        })()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('sg-entries-list')?.textContent?.includes('constraint:live-cdp-check') &&
            document.getElementById('sg-storage-badge')?.textContent?.includes('sealed')
          )`,
          15_000,
          "Shared-Ground row added and sealed in causal-ground.enc",
        );

        // 2. Edit the row inline via UI Edit -> Save
        await wbCdp.eval(`(() => {
          const item = document.querySelector('#sg-entries-list li[data-entry-id]');
          const id = item.getAttribute('data-entry-id');
          document.getElementById('sg-edit-btn-' + id).click();
        })()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.querySelector('[id^="sg-edit-input-"]'))`,
          10_000,
          "Inline Shared-Ground edit input rendered",
        );
        await wbCdp.eval(`(() => {
          const inp = document.querySelector('[id^="sg-edit-input-"]');
          inp.value = 'CDP_CANARY_4412 edited via UI';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('[id^="sg-save-btn-"]').click();
        })()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('sg-entries-list')?.textContent?.includes('edited via UI')`,
          10_000,
          "Inline Shared-Ground edit persisted and rendered",
        );

        // 3. Delete the row via UI Delete button
        await wbCdp.eval(`(() => {
          const item = document.querySelector('#sg-entries-list li[data-entry-id]');
          const id = item.getAttribute('data-entry-id');
          document.getElementById('sg-delete-btn-' + id).click();
        })()`);
        await wbCdp.waitFor<boolean>(
          `!document.getElementById('sg-entries-list')?.textContent?.includes('constraint:live-cdp-check')`,
          10_000,
          "Shared-Ground row deleted via UI",
        );

        // 4. Run live CMI & CausalCompose check via UI
        await wbCdp.eval(`document.getElementById('sg-selftest-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('sg-selftest-line')?.textContent?.startsWith('PASS:') &&
            document.getElementById('sg-cmi-stats-line')?.textContent?.includes('Rejected Poison: 1') &&
            document.getElementById('sg-causal-edges-list')?.children?.length >= 3 &&
            document.getElementById('sg-offloading-badge')?.textContent?.includes('0 outbound telemetry')
          )`,
          15_000,
          "Live CMI & CausalCompose check rendered with poison rejection, learned edges, and local offloading ratio",
        );

        // 5. Switch Agency Mode to Socratic Mentor via UI selector
        await wbCdp.eval(`(() => {
          const sel = document.getElementById('sg-agency-mode-select');
          sel.value = 'socratic_mentor';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('sg-agency-mode-badge')?.textContent?.includes('Socratic Mentor')`,
          10_000,
          "Agency Slider mode switched to Socratic Mentor in Workbench UI",
        );

        // Verify encrypted causal-ground.enc on disk has 0 plaintext
        const sealedPath = join(dataDir, CAUSAL_GROUND_SEALED_FILE);
        expect(existsSync(sealedPath)).toBe(true);
        const rawDisk = await readFile(sealedPath, "utf8");
        expect(rawDisk).not.toContain("CDP_CANARY_4412");
        expect(rawDisk).not.toContain("selftest:causal-check");

        expect(wbCdp.pageExceptions, `Workbench page exceptions: ${stderrLines.join("")}`).toEqual([]);
        expect(wbCdp.consoleErrors, `Workbench console errors: ${stderrLines.join("")}`).toEqual([]);
      } finally {
        wbCdp.close();
      }
    },
    testLimit(90_000),
  );
});
