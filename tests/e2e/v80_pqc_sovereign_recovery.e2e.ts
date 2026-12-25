import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AstraDaemon } from "../../src/daemon/runtime.ts";
import { testLimit } from "../helpers/testLimit.ts";
import { REPO_ROOT } from "./helpers/contractProbe.ts";
import { openSettingsPages } from "./helpers/settingsPages.ts";

/**
 * Phase v8.0 Track 1 Dual-Mode E2E Proof (`tests/e2e/v80_pqc_sovereign_recovery.e2e.ts`).
 *
 * Exercises Settings -> *Sovereign Recovery & PQC Transport* end-to-end across BOTH:
 *   1. Real built Electron 45 CDP execution on `127.0.0.1` (default when built Electron exists):
 *      - Verifies `out/main/index.js`, `out/preload/settings.cjs`, `0` `out/preload/chunks/`,
 *        and `out/renderer/settings.html` mounting `#slot-sovereign-recovery`.
 *      - Connects via loopback CDP to `settings.html`, waits for `window.aichanSettings.sovereignRecovery`
 *        and `#sovereign-recovery-root` hydration.
 *      - Clicks **Run Live X25519MLKEM768 Diagnostic** and asserts `PASS — Negotiated TLSv1.3 / X25519MLKEM768`,
 *        ClientHello wire bytes `>= 1,300`, multi-segment traversal, and `classical downgrade rejected: YES`.
 *      - Runs live two-level **SLIP-0039** generate -> copy quorum -> RS1024 checksum verify ->
 *        test-restore (`RESTORE OK` + `exact fingerprint match!`) in the live UI.
 *      - Asserts `0` console errors and `0` page exceptions.
 *   2. Forced offline headless CI fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`):
 *      - Boots real `AstraDaemon`, runs `sovereignRecovery.status`, `sovereignRecovery.pqcDiagnostic`,
 *        `sovereignRecovery.anlifeExportHybrid` + `anlifeVerifyHybrid` (`X25519+ML-KEM-768`, `1,088 B` ct),
 *        and `sovereignRecovery.slip39Generate` + `slip39VerifyShare` + `slip39TestRestore` (plus `t - 1` fail-closed).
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
  readonly consoleErrors: string[] = [];
  readonly pageExceptions: string[] = [];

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
      } else if (msg.method === "Runtime.consoleAPICalled") {
        if (msg.params?.["type"] === "error") {
          const args = Array.isArray(msg.params["args"]) ? msg.params["args"] : [];
          this.consoleErrors.push(
            args
              .map((a: { value?: unknown; description?: string }) =>
                String(a.value ?? a.description ?? ""),
              )
              .join(" "),
          );
        }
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
  const res = await fetch(`http://127.0.0.1:${port}/json`);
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

let activeChild: ChildProcess | null = null;
let activeDaemon: AstraDaemon | null = null;
let activeTmpRoot: string | null = null;

afterEach(async () => {
  if (activeDaemon) {
    await activeDaemon.stop().catch(() => undefined);
    activeDaemon = null;
  }
  if (activeChild && activeChild.exitCode === null) {
    try {
      activeChild.kill("SIGTERM");
    } catch {
      // ignore
    }
    await new Promise<void>((done) => {
      const t = setTimeout(() => {
        try {
          activeChild?.kill("SIGKILL");
        } catch {
          // ignore
        }
        done();
      }, 4_000);
      activeChild?.once("exit", () => {
        clearTimeout(t);
        done();
      });
    });
  }
  activeChild = null;
  if (activeTmpRoot) {
    await rm(activeTmpRoot, { recursive: true, force: true }).catch(() => undefined);
    activeTmpRoot = null;
  }
});

describe("Phase v8.0 Track 1 Dual-Mode E2E: Settings Sovereign Recovery & PQC Transport", () => {
  it(
    "[Tier 2][v8.0] verifies X25519MLKEM768 fragmented ClientHello diagnostic, hybrid .anlife v2, and two-level SLIP-0039 round-trip end-to-end",
    async () => {
      const electronBin = resolve(
        REPO_ROOT,
        "node_modules/electron/dist",
        process.platform === "win32" ? "electron.exe" : "electron",
      );
      const mainEntry = resolve(REPO_ROOT, "out/main/index.js");
      const preloadSettings = resolve(REPO_ROOT, "out/preload/settings.cjs");
      const rendererSettings = resolve(REPO_ROOT, "out/renderer/settings.html");

      expect(existsSync(mainEntry), "Built out/main/index.js must exist").toBe(true);
      expect(existsSync(preloadSettings), "Built out/preload/settings.cjs must exist").toBe(true);
      expect(existsSync(rendererSettings), "Built out/renderer/settings.html must exist").toBe(true);
      expect(
        existsSync(resolve(REPO_ROOT, "out/preload/chunks")),
        "out/preload/chunks must NOT exist (0 preload chunks invariant)",
      ).toBe(false);

      const builtSettingsHtml = await readFile(rendererSettings, "utf8");
      expect(builtSettingsHtml).toContain("slot-sovereign-recovery");

      const tmpRoot = join(
        tmpdir(),
        `astra-v80-e2e-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      );
      activeTmpRoot = tmpRoot;
      const fakeHome = join(tmpRoot, "home");
      const xdgConfig = join(tmpRoot, "xdg-config");
      const xdgData = join(tmpRoot, "xdg-data");
      const xdgCache = join(tmpRoot, "xdg-cache");
      const dataDir = join(tmpRoot, "data");
      const workspaceDir = join(tmpRoot, "workspace");
      const exportsOutDir = join(tmpRoot, "exports");
      const daemonSocket = join(tmpRoot, "daemon.sock");
      await Promise.all(
        [fakeHome, xdgConfig, xdgData, xdgCache, dataDir, workspaceDir, exportsOutDir].map((d) =>
          mkdir(d, { recursive: true }),
        ),
      );

      const forceHeadless = process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1";
      const hasElectron = !forceHeadless && existsSync(electronBin);

      if (!hasElectron) {
        // ── Forced Offline Headless Daemon Fallback Path ──────────────────────
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v80-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const requireRpc = (name: string) => {
          const fn = daemon.getRegisteredRpcHandler(name);
          if (!fn) throw new Error(`Missing registered RPC handler: ${name}`);
          return fn;
        };
        const noEvents = { emitEvent: () => undefined };

        const statusRes = (await requireRpc("sovereignRecovery.status")({}, noEvents)) as {
          pqcTls: { tlsHybridGroupSupported: boolean; fips203MlKem768Supported: boolean; requiredGroup: string };
          stationTls: { mode: string; strictPqcOnly: boolean; ecdhCurve: string };
          anlifeCipherSuite: string;
          mlKemCiphertextBytes: number;
          slip39WordlistCount: number;
          zeroCloudEscrow: boolean;
        };
        expect(statusRes.pqcTls.tlsHybridGroupSupported).toBe(true);
        expect(statusRes.pqcTls.fips203MlKem768Supported).toBe(true);
        expect(statusRes.pqcTls.requiredGroup).toBe("X25519MLKEM768");
        expect(statusRes.stationTls.mode).toBe("hybrid-compatible");
        expect(statusRes.stationTls.strictPqcOnly).toBe(false);
        expect(statusRes.stationTls.ecdhCurve).toBe("X25519MLKEM768:X25519:P-256");
        expect(statusRes.anlifeCipherSuite).toBe("x25519+ml-kem-768+hkdf-sha256+aes-256-gcm");
        expect(statusRes.mlKemCiphertextBytes).toBe(1088);
        expect(statusRes.slip39WordlistCount).toBe(1024);
        expect(statusRes.zeroCloudEscrow).toBe(true);

        const diagRes = (await requireRpc("sovereignRecovery.pqcDiagnostic")(
          { segmentSizeBytes: 680 },
          noEvents,
        )) as {
          ok: boolean;
          negotiatedProtocol: string;
          negotiatedGroup: string;
          clientHelloBytes: number;
          segmentsSent: number;
          classicalDowngradeRejected: boolean;
        };
        expect(diagRes.ok).toBe(true);
        expect(diagRes.negotiatedProtocol).toBe("TLSv1.3");
        expect(diagRes.negotiatedGroup).toBe("X25519MLKEM768");
        expect(diagRes.clientHelloBytes).toBeGreaterThanOrEqual(1_300);
        expect(diagRes.segmentsSent).toBeGreaterThanOrEqual(2);
        expect(diagRes.classicalDowngradeRejected).toBe(true);

        const anlifePath = join(exportsOutDir, "headless-pqc.anlife");
        const expRes = (await requireRpc("sovereignRecovery.anlifeExportHybrid")(
          { passphrase: "v80-hybrid-backup-pass", outputPath: anlifePath },
          noEvents,
        )) as { ok: boolean; summary?: { pqcHybrid: boolean; mlKemCiphertextBytes: number } };
        expect(expRes.ok).toBe(true);
        expect(expRes.summary?.pqcHybrid).toBe(true);
        expect(expRes.summary?.mlKemCiphertextBytes).toBe(1088);

        const verRes = (await requireRpc("sovereignRecovery.anlifeVerifyHybrid")(
          { passphrase: "v80-hybrid-backup-pass", inputPath: anlifePath },
          noEvents,
        )) as { ok: boolean; pqcHybrid?: boolean; mlKemCiphertextBytes?: number };
        expect(verRes.ok).toBe(true);
        expect(verRes.pqcHybrid).toBe(true);
        expect(verRes.mlKemCiphertextBytes).toBe(1088);

        const genRes = (await requireRpc("sovereignRecovery.slip39Generate")(
          {
            groupThreshold: 2,
            groups: [
              { label: "Vault", memberThreshold: 1, memberCount: 1 },
              { label: "Circle", memberThreshold: 2, memberCount: 3 },
            ],
            passphrase: "headless-slip-pass",
            iterationExponent: 0,
          },
          noEvents,
        )) as {
          ok: boolean;
          result?: {
            masterSecretFingerprintSha256: string;
            groups: Array<{ shares: Array<{ mnemonic: string }> }>;
          };
        };
        expect(genRes.ok).toBe(true);
        const generatedResult = genRes.result;
        expect(generatedResult).toBeDefined();
        const s0 = generatedResult?.groups[0]?.shares[0]?.mnemonic ?? "";
        const s1a = generatedResult?.groups[1]?.shares[0]?.mnemonic ?? "";
        const s1b = generatedResult?.groups[1]?.shares[2]?.mnemonic ?? "";
        expect(s0.length).toBeGreaterThan(0);
        expect(s1a.length).toBeGreaterThan(0);
        expect(s1b.length).toBeGreaterThan(0);

        const shareOk = (await requireRpc("sovereignRecovery.slip39VerifyShare")(
          { mnemonic: s0 },
          noEvents,
        )) as { valid: boolean };
        expect(shareOk.valid).toBe(true);

        // t - 1 fails closed
        const failRes = (await requireRpc("sovereignRecovery.slip39TestRestore")(
          { mnemonics: [s0, s1a], passphrase: "headless-slip-pass" },
          noEvents,
        )) as { ok: boolean; errorCode?: string };
        expect(failRes.ok).toBe(false);
        expect(failRes.errorCode).toBe("INSUFFICIENT_MEMBERS");

        // Full quorum restores exact fingerprint AND unlocks real vault recovery envelope
        const okRes = (await requireRpc("sovereignRecovery.slip39TestRestore")(
          {
            mnemonics: [s0, s1a, s1b],
            passphrase: "headless-slip-pass",
            expectedFingerprintSha256: generatedResult?.masterSecretFingerprintSha256,
          },
          noEvents,
        )) as { ok: boolean; unlocksRealVault?: boolean; recoveredBits?: number; matchesExpected?: boolean };
        expect(okRes.ok).toBe(true);
        expect(okRes.unlocksRealVault).toBe(true);
        expect(okRes.recoveredBits).toBe(256);
        expect(okRes.matchesExpected).toBe(true);
        return;
      }

      // ── Live Built Electron 45 CDP E2E Path ─────────────────────────────────
      const cdpPort = await pickEphemeralLoopbackPort();
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        XDG_CACHE_HOME: xdgCache,
        ASTRA_NAVI_DATA_DIR: dataDir,
        ASTRA_NAVI_WORKSPACE: workspaceDir,
        ASTRA_NAVI_DAEMON_SOCKET: daemonSocket,
        ASTRA_NAVI_PASSPHRASE: "v80-e2e-isolated-test-passphrase",
        ASTRA_NAVI_DISABLE_VOICE_BOOTSTRAP: "1",
      };
      delete childEnv["ELECTRON_RUN_AS_NODE"];

      const child = spawn(
        electronBin,
        [
          mainEntry,
          "--no-sandbox",
          "--disable-gpu",
          `--remote-debugging-port=${cdpPort}`,
          "--remote-debugging-address=127.0.0.1",
        ],
        {
          cwd: REPO_ROOT,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      activeChild = child;

      const stageTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("index.html"),
      );
      if (!stageTarget.webSocketDebuggerUrl) {
        throw new Error("Stage CDP target missing webSocketDebuggerUrl");
      }
      const stageCdp = await LoopbackCdpClient.connect(stageTarget.webSocketDebuggerUrl);

      await stageCdp.waitFor<boolean>("Boolean(window.aichan && window.aichan.openSettings)");

      let settingsTarget: CdpTarget;
      try {
        settingsTarget = await waitForCdpTarget(
          cdpPort,
          (t) => t.type === "page" && t.url.includes("settings.html"),
          8_000,
        );
      } catch {
        await stageCdp.eval("window.aichan.openSettings()");
        settingsTarget = await waitForCdpTarget(
          cdpPort,
          (t) => t.type === "page" && t.url.includes("settings.html"),
          15_000,
        );
      }
      if (!settingsTarget.webSocketDebuggerUrl) {
        throw new Error("Settings CDP target missing webSocketDebuggerUrl");
      }
      const settingsCdp = await LoopbackCdpClient.connect(settingsTarget.webSocketDebuggerUrl);

      try {
        await openSettingsPages(settingsCdp, "stores");
        // 1. Wait for Settings hydration & Sovereign Recovery panel mount
        await settingsCdp.waitFor<boolean>(
          "Boolean(window.aichanSettings && window.aichanSettings.sovereignRecovery && document.getElementById('sovereign-recovery-root') && document.getElementById('sovereign-pqc-diag-btn'))",
        );

        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('sovereign-status-summary')?.textContent || '').includes('1088 B ML-KEM-768')",
        );

        // 2. Run live fragmented X25519MLKEM768 ClientHello diagnostic via real UI click
        await settingsCdp.eval("document.getElementById('sovereign-pqc-diag-btn').click()");
        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('sovereign-pqc-diag-output')?.textContent || '').includes('PASS — Negotiated TLSv1.3 / X25519MLKEM768')",
        );
        const diagText = await settingsCdp.eval<string>(
          "document.getElementById('sovereign-pqc-diag-output')?.textContent || ''",
        );
        expect(diagText).toContain("classical downgrade rejected: YES");
        expect(diagText).toMatch(/ClientHello 1[3-9]\d\d B/);

        // 3. Export & verify live hybrid .anlife v2 backup via UI controls
        const electronAnlifePath = join(exportsOutDir, "electron-cdp-pqc.anlife");
        await settingsCdp.eval(`(() => {
          document.getElementById('sovereign-anlife-passphrase').value = 'electron-pqc-pass-2026';
          document.getElementById('sovereign-anlife-path').value = ${JSON.stringify(electronAnlifePath)};
          document.getElementById('sovereign-anlife-export-btn').click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('sovereign-anlife-status')?.textContent || '').includes('Exported hybrid .anlife v2')",
        );
        await settingsCdp.eval("document.getElementById('sovereign-anlife-verify-btn').click()");
        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('sovereign-anlife-status')?.textContent || '').includes('PQC hybrid: YES')",
        );

        // 4. Generate two-level SLIP-0039 shards -> copy quorum -> verify RS1024 -> test-restore via UI clicks
        await settingsCdp.eval("document.getElementById('sovereign-slip39-generate-btn').click()");
        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('sovereign-slip39-gen-status')?.textContent || '').includes('2-of-2 group SLIP-0039 shards')",
        );
        await settingsCdp.eval("document.getElementById('sovereign-slip39-load-quorum-btn').click()");
        await settingsCdp.eval("document.getElementById('sovereign-slip39-verify-btn').click()");
        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('sovereign-slip39-restore-status')?.textContent || '').includes('RS1024 checksum verified')",
        );
        await settingsCdp.eval("document.getElementById('sovereign-slip39-restore-btn').click()");
        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('sovereign-slip39-restore-status')?.textContent || '').includes('RESTORE OK')",
        );
        const restoreText = await settingsCdp.eval<string>(
          "document.getElementById('sovereign-slip39-restore-status')?.textContent || ''",
        );
        expect(restoreText).toContain("unlocks real vault: YES");
        expect(restoreText).toContain("exact fingerprint match!");

        // 5. Assert zero console errors and zero uncaught page exceptions
        expect(settingsCdp.consoleErrors).toEqual([]);
        expect(settingsCdp.pageExceptions).toEqual([]);
        expect(stageCdp.pageExceptions).toEqual([]);
      } finally {
        settingsCdp.close();
        stageCdp.close();
      }
    },
    testLimit(55_000),
  );
});
