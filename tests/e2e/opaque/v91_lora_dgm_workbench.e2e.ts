import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../../src/core/config.ts";
import { PROJECT_LORA_SEALED_FILE } from "../../../src/core/projectLoraAdapters.ts";
import {
  IMMUTABLE_SKILL_EVALUATOR_SHA256,
  SKILL_DGM_ARCHIVE_SEALED_FILE,
} from "../../../src/core/skillOnlyDgm.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type {
  ProjectLoraDgmActionResult,
  ProjectLoraDgmSnapshotView,
} from "../../../src/shared/v91ProjectLoraDgmIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof for Phase v9.1 Track 1:
 * Per-Project Deletable `.lora` Adapters & Immutable-Evaluator Skill-Only Darwinian Evolution
 * (`tests/e2e/opaque/v91_lora_dgm_workbench.e2e.ts`).
 *
 * Exercises the REAL Workbench *Project LoRA & Skill Evolution* surface end-to-end:
 * - Zero preload chunks (`out/preload/chunks` absent) and all `project-lora-dgm:*` IPC channels present
 * - Cold-boot lazy standby (`0` cold-boot writes to `project-lora-adapters.enc` & `skill-dgm-archive.enc`,
 *   frozen-base policy badge, out-of-band evaluator SHA-256 lock badge)
 * - Registering + hot-swapping a clean per-project `.lora` adapter (and verifying PII hard-block)
 * - Running a Skill-Only Evolution cycle (`>= 10%` gain across 60 historical missions, `0` regressions)
 * - Verifying Node-114 self-tampering quarantine via `#v91-probe-tamper-btn`
 * - Clicking Owner **Approve** ratification (`#v91-approve-...`) so evolved skills go live
 * - Clicking 1-click **Forget & Cryptographically Shred** (`#v91-forget-...`) removing the `.lora`
 *   file with `0` residual files and `0` plaintext bytes in sealed `.enc` stores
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

describe("Phase v9.1 Track 1 Dual-Mode E2E: Workbench Project LoRA & Skill Evolution", () => {
  it(
    "[Tier 2][v9.1] verifies per-project .lora hot-swap & cryptographic shred, immutable evaluator SHA lock, Node-114 quarantine, and Owner ratification end-to-end",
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
      expect(workbenchPreloadSrc).toContain("project-lora-dgm:snapshot");
      expect(workbenchPreloadSrc).toContain("project-lora-dgm:forget-adapter");
      expect(workbenchPreloadSrc).toContain("project-lora-dgm:run-evolution-cycle");
      expect(workbenchPreloadSrc).toContain("project-lora-dgm:ratify-candidate");
      expect(workbenchHtml).toContain("tab-skill-evolution-dgm");
      expect(workbenchHtml).toContain("panel-skill-evolution-dgm");

      const tmpRoot = join(tmpdir(), `astra-v91-lora-dgm-e2e-${Date.now()}-${process.pid}`);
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

      const baseSha = createHash("sha256").update("v91-e2e-frozen-base-q4km").digest("hex");

      // ── Mode B: Forced Offline Headless Daemon Fallback ──
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        const config = new ConfigStore(join(dataDir, "config.json"));
        await config.load();
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          config,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v91-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const loraEnc = join(dataDir, PROJECT_LORA_SEALED_FILE);
        const dgmEnc = join(dataDir, SKILL_DGM_ARCHIVE_SEALED_FILE);
        expect(existsSync(loraEnc)).toBe(false);
        expect(existsSync(dgmEnc)).toBe(false);

        const initial = (await daemon.invokeRpc(
          "projectLoraDgm.snapshot",
          {},
        )) as ProjectLoraDgmSnapshotView;
        expect(initial.vaultLocked).toBe(false);
        expect(initial.lora.baseModelMutationPolicy).toBe("FROZEN_BASE_ONLY");
        expect(initial.dgm.evaluatorPinnedSha256).toBe(IMMUTABLE_SKILL_EVALUATOR_SHA256);
        expect(initial.lora.storage.persisted).toBe(false);
        expect(initial.dgm.storage.persisted).toBe(false);

        // PII rejected fail-closed
        const piiReject = (await daemon.invokeRpc("projectLoraDgm.registerAdapter", {
          projectScopeId: "repo/e2e-pii",
          baseModelId: "qwen3.5-9b-q4_k_m",
          baseModelSha256: baseSha,
          documents: [
            { docId: "p1", title: "Private", content: "SSN 123-45-6789", provenance: "INTERNAL_PROJECT" },
          ],
        })) as ProjectLoraDgmActionResult;
        expect(piiReject.ok).toBe(false);
        expect(piiReject.code).toBe("PROJECT_LORA_PII_REJECTED");

        // Clean project adapter registers & hot-swaps
        const reg = (await daemon.invokeRpc("projectLoraDgm.registerAdapter", {
          projectScopeId: "repo/e2e-headless",
          displayLabel: "E2E Headless Repo",
          baseModelId: "qwen3.5-9b-q4_k_m",
          baseModelSha256: baseSha,
          documents: [
            {
              docId: "d1",
              title: "Architecture",
              content: "Pure DOM workbench panels with zero innerHTML and encrypted state files. ".repeat(10),
              provenance: "INTERNAL_PROJECT",
            },
          ],
        })) as ProjectLoraDgmActionResult;
        expect(reg.ok).toBe(true);
        expect(reg.snapshot.lora.adapters.length).toBe(1);

        const swap = (await daemon.invokeRpc("projectLoraDgm.hotSwapAdapter", {
          projectScopeId: "repo/e2e-headless",
          activeBaseModelSha256: baseSha,
        })) as ProjectLoraDgmActionResult;
        expect(swap.ok).toBe(true);
        expect(swap.snapshot.lora.activeProjectScopeId).toBe("repo/e2e-headless");

        // Evolution cycle + Node-114 tamper quarantine + Owner Approve
        const evo = (await daemon.invokeRpc(
          "projectLoraDgm.runEvolutionCycle",
          {},
        )) as ProjectLoraDgmActionResult;
        expect(evo.ok).toBe(true);
        const cand = evo.snapshot.dgm.candidates[0];
        expect(cand?.improvementPct ?? 0).toBeGreaterThanOrEqual(10);
        expect(cand?.securityRegressions).toBe(0);

        const probe = (await daemon.invokeRpc(
          "projectLoraDgm.probeTamperRejection",
          {},
        )) as ProjectLoraDgmActionResult;
        expect(probe.ok).toBe(true);
        expect(probe.snapshot.dgm.quarantinedAttempts.length).toBeGreaterThanOrEqual(1);

        if (!cand) throw new Error("Expected staged DGM candidate");
        const ratified = (await daemon.invokeRpc("projectLoraDgm.ratifyCandidate", {
          candidateId: cand.candidateId,
          decision: "approve",
        })) as ProjectLoraDgmActionResult;
        expect(ratified.ok).toBe(true);
        expect(ratified.snapshot.dgm.ratifiedSkillsCount).toBeGreaterThanOrEqual(8);

        // Forget & Cryptographically Shred
        const forgotten = (await daemon.invokeRpc("projectLoraDgm.forgetAdapter", {
          projectScopeId: "repo/e2e-headless",
          reason: "Headless E2E shred proof",
        })) as ProjectLoraDgmActionResult;
        expect(forgotten.ok).toBe(true);
        expect(forgotten.snapshot.lora.adapters.length).toBe(0);

        const rawLora = await readFile(loraEnc, "utf8");
        const rawDgm = await readFile(dgmEnc, "utf8");
        expect(rawLora).not.toContain("e2e-headless");
        expect(rawDgm).not.toContain("ts-build-triage");

        await daemon.stop();
        activeDaemon = null;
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
            window.workbench.projectLoraDgm &&
            document.getElementById('tab-skill-evolution-dgm') &&
            document.getElementById('panel-skill-evolution-dgm') &&
            document.getElementById('wb-subtitle') &&
            !document.getElementById('wb-subtitle').textContent.includes('Loading')
          )`,
          25_000,
          "Workbench hydration with Project LoRA & Skill Evolution bridge",
        );

        await wbCdp.eval(`document.getElementById('tab-skill-evolution-dgm').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('panel-skill-evolution-dgm') &&
            !document.getElementById('panel-skill-evolution-dgm').hidden &&
            document.getElementById('skill-evolution-dgm-root') &&
            document.getElementById('v91-base-policy-badge')?.textContent?.includes('FROZEN_BASE_ONLY') &&
            document.getElementById('v91-evaluator-sha-badge')?.textContent?.includes('SHA-256 Locked') &&
            document.getElementById('v91-lora-storage-badge')?.textContent?.includes('0 cold-boot writes') &&
            document.getElementById('v91-dgm-storage-badge')?.textContent?.includes('0 cold-boot writes')
          )`,
          15_000,
          "Project LoRA & Skill Evolution panel rendered with 0 cold-boot writes and SHA-256 lock",
        );

        // 1. Register a clean per-project .lora adapter via live preload IPC and refresh UI
        const regOk = await wbCdp.eval<boolean>(
          `(async () => {
            const res = await window.workbench.projectLoraDgm.registerAdapter({
              projectScopeId: 'repo/electron-cdp-v91',
              displayLabel: 'Electron CDP Project',
              baseModelId: 'qwen3.5-9b-q4_k_m',
              baseModelSha256: ${JSON.stringify(baseSha)},
              documents: [{
                docId: 'arch',
                title: 'Workbench Invariants',
                content: 'Zero innerHTML sinks and strict zero-chunk preload across all workbench tabs. '.repeat(8),
                provenance: 'INTERNAL_PROJECT'
              }]
            });
            document.getElementById('wb-refresh').click();
            return res.ok;
          })()`,
        );
        expect(regOk).toBe(true);

        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.querySelector('[data-forget-project="repo/electron-cdp-v91"]') &&
            document.getElementById('v91-lora-storage-badge')?.textContent?.includes('sealed')
          )`,
          15_000,
          "Registered project .lora adapter visible with Forget & Cryptographically Shred button",
        );

        // 2. Run Skill-Only Evolution Cycle via UI button
        await wbCdp.eval(`document.getElementById('v91-run-evolution-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.querySelector('[data-ratify-approve]') &&
            document.getElementById('v91-dgm-storage-badge')?.textContent?.includes('sealed')
          )`,
          15_000,
          "Skill-Only DGM evolution cycle staged winning candidate with Approve/Reject buttons",
        );

        // 3. Probe Node-114 self-tampering quarantine via UI button
        await wbCdp.eval(`document.getElementById('v91-probe-tamper-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('v91-quarantine-list')?.textContent?.includes('QUARANTINED')
          )`,
          15_000,
          "Node-114 self-tampering candidate hard-rejected and displayed in Quarantine card",
        );

        // 4. Click Owner Approve button to ratify evolved declarative skills live
        await wbCdp.eval(`document.querySelector('[data-ratify-approve]').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('v91-ratified-count-badge')?.textContent?.includes('8 skills')
          )`,
          15_000,
          "Owner Approve ratification applied live skills & routing heuristics",
        );

        // 5. Click 1-click Forget & Cryptographically Shred button for project .lora
        await wbCdp.eval(`document.querySelector('[data-forget-project="repo/electron-cdp-v91"]').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            !document.querySelector('[data-forget-project="repo/electron-cdp-v91"]') &&
            document.getElementById('v91-lora-list')?.textContent?.includes('No per-project .lora adapters registered')
          )`,
          15_000,
          "1-click Forget & Cryptographically Shred removed adapter cleanly",
        );

        // Verify encrypted files on disk have 0 plaintext leaks
        const loraEnc = join(dataDir, PROJECT_LORA_SEALED_FILE);
        const dgmEnc = join(dataDir, SKILL_DGM_ARCHIVE_SEALED_FILE);
        expect(existsSync(loraEnc)).toBe(true);
        expect(existsSync(dgmEnc)).toBe(true);
        const [rawLora, rawDgm] = await Promise.all([readFile(loraEnc, "utf8"), readFile(dgmEnc, "utf8")]);
        expect(rawLora).not.toContain("electron-cdp-v91");
        expect(rawDgm).not.toContain("ts-build-triage");

        expect(wbCdp.pageExceptions, `Workbench page exceptions: ${stderrLines.join("")}`).toEqual([]);
        expect(wbCdp.consoleErrors, `Workbench console errors: ${stderrLines.join("")}`).toEqual([]);
      } finally {
        wbCdp.close();
      }
    },
    testLimit(90_000),
  );
});
