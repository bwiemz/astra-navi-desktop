import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutionEngineStatusView } from "../../src/core/executionEngineProfile.ts";
import { RWKV_STATE_SNAPSHOTS_SEALED_FILE } from "../../src/core/rwkvRecurrentProfile.ts";
import { AstraDaemon } from "../../src/daemon/runtime.ts";
import { testLimit } from "../helpers/testLimit.ts";
import { REPO_ROOT } from "./helpers/contractProbe.ts";
import { openSettingsPages } from "./helpers/settingsPages.ts";

/**
 * Phase v8.2 Track 1 Dual-Mode E2E Proof (`tests/e2e/v82_execution_engines.e2e.ts`).
 *
 * Exercises Settings -> *Compute -> Execution Engine* end-to-end across BOTH:
 *   1. Real built Electron 45 CDP execution on `127.0.0.1`:
 *      - Verifies `out/main/index.js`, `out/preload/settings.cjs`, `0` `out/preload/chunks/`,
 *        and `out/renderer/settings.html` mounting `#execution-engine-root`.
 *      - Connects via loopback CDP to `settings.html`, waits for
 *        `window.aichanSettings.computeAudio.executionEngine` and `#execution-engine-root`.
 *      - Probes the installed `llama-server` right from Settings (`#ee-probe-btn`), selects
 *        `block-diffusion-optin` -> verifies gated fallback to `speculative-ar-default` with
 *        explicit fallback badge & reason, tests `Second Thought` toggle + isolation self-test
 *        (`0` committed side effects), and tests RWKV-7 snapshot clear (`0` plaintext bytes).
 *      - Asserts `0` console errors and `0` page exceptions.
 *   2. Forced offline headless CI fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`):
 *      - Boots real `AstraDaemon`, exercises `executionEngine.status`, `executionEngine.probe`,
 *        `executionEngine.select` (gated block-diffusion fallback + Lumine 2 profile),
 *        `executionEngine.secondThought` (toggle + read-only isolation self-test), and encrypted
 *        `RWKV-7` state snapshot save -> 0 plaintext byte check -> `executionEngine.rwkvClearSnapshots`.
 */

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function pickEphemeralLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer();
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

describe("Phase v8.2 Track 1 Dual-Mode E2E: Settings Compute -> Execution Engine", () => {
  it(
    "[Tier 2][v8.2] exercises Settings Compute -> Execution Engine capability probe, block-diffusion fallback, Second Thought isolation, and encrypted RWKV-7 snapshots end-to-end",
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
      expect(existsSync(resolve(REPO_ROOT, "out/preload/chunks"))).toBe(false);

      const forceHeadless = process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1";
      const hasDisplay = Boolean(process.env["DISPLAY"] || process.env["WAYLAND_DISPLAY"]);
      const runRealElectron =
        !forceHeadless && existsSync(electronBin) && (hasDisplay || process.platform !== "linux");

      activeTmpRoot = join(tmpdir(), `astra-v82-engines-e2e-${Date.now()}`);
      await mkdir(activeTmpRoot, { recursive: true });

      if (!runRealElectron) {
        const dataDir = join(activeTmpRoot, "data");
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: join(activeTmpRoot, "workspace"),
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v82-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        // 1. Cold-boot status: speculative-ar-default active, zero cold-boot rwkv file writes.
        const initial = (await daemon.invokeRpc(
          "executionEngine.status",
          {},
        )) as ExecutionEngineStatusView;
        expect(initial.activeProfile).toBe("speculative-ar-default");
        expect(initial.fallbackOccurred).toBe(false);
        expect(initial.rwkv.snapshots.sealedFileExists).toBe(false);
        expect(initial.rwkv.snapshots.plaintextBytesOnDisk).toBe(0);
        expect(initial.rwkv.constantStateInvariant).toBe(true);

        // 2. Live capability probe against host llama-server (if present).
        const probed = (await daemon.invokeRpc("executionEngine.probe", {})) as {
          ok: boolean;
          status: ExecutionEngineStatusView;
        };
        expect(probed.ok).toBe(true);
        expect(probed.status.capabilities.supportsBlockDiffusion).toBe(false);
        expect(probed.status.capabilities.supportsRwkv7).toBe(false);

        // 3. Selecting block-diffusion-optin MUST fall back cleanly to speculative-ar-default.
        const gated = (await daemon.invokeRpc("executionEngine.select", {
          profile: "block-diffusion-optin",
        })) as { ok: boolean; fallbackOccurred: boolean; status: ExecutionEngineStatusView };
        expect(gated.ok).toBe(true);
        expect(gated.fallbackOccurred).toBe(true);
        expect(gated.status.requestedProfile).toBe("block-diffusion-optin");
        expect(gated.status.activeProfile).toBe("speculative-ar-default");
        expect(gated.status.fallbackReason).toContain("speculative-ar-default");

        // 4. Second Thought toggle + ShadowIfc zero-side-effect isolation self-test.
        const stRes = (await daemon.invokeRpc("executionEngine.secondThought", {
          enabled: true,
          selfTest: true,
        })) as {
          ok: boolean;
          selfTest: {
            hitCommitted: boolean;
            mismatchAborted: boolean;
            blockedSideEffects: number;
            readOnlyToolCalls: number;
            committedSideEffects: number;
          };
          status: ExecutionEngineStatusView;
        };
        expect(stRes.ok).toBe(true);
        expect(stRes.status.secondThought.enabled).toBe(true);
        expect(stRes.selfTest).toMatchObject({
          hitCommitted: true,
          mismatchAborted: true,
          committedSideEffects: 0,
        });
        expect(stRes.selfTest.blockedSideEffects).toBeGreaterThanOrEqual(4);

        // 5. Encrypted RWKV-7 state snapshot save -> 0 plaintext bytes on disk -> clear via RPC.
        const canary = "V82_E2E_RWKV_CANARY_99182";
        const blob = Buffer.alloc(16_384, 0x42);
        Buffer.from(canary).copy(blob, 512);
        await daemon.getExecutionEngine().getController().getSnapshotStore().save({
          label: "e2e-checkpoint",
          modelId: "rwkv7-g1-0.4b",
          tokenCount: 262_144,
          stateBytes: 6_488_064,
          blob,
        });
        const sealedPath = join(dataDir, RWKV_STATE_SNAPSHOTS_SEALED_FILE);
        expect(existsSync(sealedPath)).toBe(true);
        const diskBytes = await readFile(sealedPath);
        expect(diskBytes.includes(Buffer.from(canary))).toBe(false);

        const cleared = (await daemon.invokeRpc("executionEngine.rwkvClearSnapshots", {})) as {
          ok: boolean;
          removed: boolean;
          status: ExecutionEngineStatusView;
        };
        expect(cleared.ok).toBe(true);
        expect(cleared.removed).toBe(true);
        expect(cleared.status.rwkv.snapshots.snapshotCount).toBe(0);
        expect(existsSync(sealedPath)).toBe(false);
        return;
      }

      // Live built Electron 45 CDP execution on loopback
      const cdpPort = await pickEphemeralLoopbackPort();
      const userDataDir = join(activeTmpRoot, "electron-user-data");
      const dataDir = join(activeTmpRoot, "data");
      const workspaceDir = join(activeTmpRoot, "workspace");
      await mkdir(userDataDir, { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await mkdir(workspaceDir, { recursive: true });

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        AI_CHAN_DATA_DIR: dataDir,
        AI_CHAN_WORKSPACE_DIR: workspaceDir,
        AI_CHAN_NO_AUTO_DOWNLOAD: "1",
        AI_CHAN_OPEN_SETTINGS_ON_START: "1",
        ASTRA_NAVI_PASSPHRASE: "v82-e2e-electron-passphrase",
        ELECTRON_ENABLE_LOGGING: "1",
      };
      delete env["ELECTRON_RUN_AS_NODE"];

      const child = spawn(
        electronBin,
        [
          mainEntry,
          `--remote-debugging-port=${cdpPort}`,
          `--user-data-dir=${userDataDir}`,
          "--no-sandbox",
          "--disable-gpu-sandbox",
        ],
        {
          cwd: REPO_ROOT,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      activeChild = child;

      const settingsTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("settings.html"),
        35_000,
      );
      const wsUrl = settingsTarget.webSocketDebuggerUrl;
      if (!wsUrl) throw new Error("CDP target missing webSocketDebuggerUrl");
      const cdp = await LoopbackCdpClient.connect(wsUrl);
      try {
        await openSettingsPages(cdp, "engine");
        await cdp.waitFor<boolean>(
          `Boolean(window.aichanSettings && window.aichanSettings.computeAudio && window.aichanSettings.computeAudio.executionEngine && document.getElementById("execution-engine-root"))`,
          20_000,
          "Settings executionEngine bridge & #execution-engine-root",
        );

        // 1. Default state before probe: Speculative AR active, no fallback, Second Thought off.
        await cdp.waitFor<boolean>(
          `(document.getElementById("ee-active-badge")?.dataset?.activeProfile ?? "") === "speculative-ar-default"`,
          15_000,
          "Initial execution engine hydration",
        );
        const initialDom = await cdp.eval<{
          activeText: string;
          fallback: string;
          stChecked: boolean;
          rwkvLine: string;
          auditItems: number;
        }>(`(() => ({
          activeText: document.getElementById("ee-active-badge")?.textContent ?? "",
          fallback: document.getElementById("ee-fallback-badge")?.dataset?.fallback ?? "",
          stChecked: Boolean(document.getElementById("ee-second-thought-toggle")?.checked),
          rwkvLine: document.getElementById("ee-rwkv-line")?.textContent ?? "",
          auditItems: document.querySelectorAll("#ee-audit-list li").length,
        }))()`);
        expect(initialDom.activeText).toContain("Speculative AR (default)");
        expect(initialDom.fallback).toBe("false");
        expect(initialDom.stChecked).toBe(false);
        expect(initialDom.rwkvLine).toContain("0 plaintext bytes on disk");
        expect(initialDom.auditItems).toBeGreaterThanOrEqual(4);

        // 2. Click Probe llama-server in live UI and wait for capability list hydration.
        await cdp.eval<unknown>(`document.getElementById("ee-probe-btn").click()`);
        await cdp.waitFor<boolean>(
          `(document.getElementById("ee-status-line")?.textContent ?? "").includes("Probe complete") || (document.getElementById("ee-caps-list")?.dataset?.probed === "true")`,
          15_000,
          "Live llama-server capability probe completion",
        );

        // 3. Request gated block-diffusion-optin -> confirm fallback badge & Speculative AR active.
        await cdp.eval<unknown>(`(() => {
          const sel = document.getElementById("ee-profile-select");
          sel.value = "block-diffusion-optin";
          document.getElementById("ee-apply-btn").click();
        })()`);
        await cdp.waitFor<boolean>(
          `(document.getElementById("ee-fallback-badge")?.dataset?.fallback ?? "") === "true"`,
          10_000,
          "Block-diffusion gated fallback badge",
        );
        const gatedDom = await cdp.eval<{ active: string; fallbackText: string }>(`(() => ({
          active: document.getElementById("ee-active-badge")?.dataset?.activeProfile ?? "",
          fallbackText: document.getElementById("ee-fallback-badge")?.textContent ?? "",
        }))()`);
        expect(gatedDom.active).toBe("speculative-ar-default");
        expect(gatedDom.fallbackText).toContain("Fallback from Block-diffusion (gated)");

        // 4. Enable Second Thought + run read-only isolation self-test right from Settings UI.
        await cdp.eval<unknown>(`(() => {
          const cb = document.getElementById("ee-second-thought-toggle");
          cb.checked = true;
          cb.dispatchEvent(new Event("change", { bubbles: true }));
        })()`);
        await cdp.waitFor<boolean>(
          `Boolean(document.getElementById("ee-second-thought-toggle")?.checked)`,
          5_000,
          "Second Thought toggle enabled",
        );
        await cdp.eval<unknown>(`document.getElementById("ee-second-thought-selftest-btn").click()`);
        await cdp.waitFor<boolean>(
          `(document.getElementById("ee-second-thought-line")?.textContent ?? "").includes("hit committed")`,
          10_000,
          "Second Thought self-test pass",
        );
        const stLine = await cdp.eval<string>(
          `document.getElementById("ee-second-thought-line")?.textContent ?? ""`,
        );
        expect(stLine).toContain("mismatch aborted");
        expect(stLine).toContain("0 committed side effects");

        // 5. Click Clear Snapshots button and confirm 0 plaintext bytes invariant.
        await cdp.eval<unknown>(`document.getElementById("ee-rwkv-clear-btn").click()`);
        await cdp.waitFor<boolean>(
          `(document.getElementById("ee-rwkv-line")?.textContent ?? "").includes("0 snapshots")`,
          10_000,
          "RWKV snapshot clear status",
        );

        expect(cdp.consoleErrors).toEqual([]);
        expect(cdp.pageExceptions).toEqual([]);
      } finally {
        cdp.close();
      }
    },
    testLimit(90_000),
  );
});
