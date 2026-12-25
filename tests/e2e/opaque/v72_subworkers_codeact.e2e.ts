import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveBuildFixBwrapBinary } from "../../../src/core/buildFixCowSandbox.ts";
import { locateWasmtime } from "../../../src/core/wasmtimeLocator.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type {
  SubWorkerCowActionResult,
  SubWorkerCowSnapshot,
} from "../../../src/shared/v72SubWorkerCowIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Phase v7.2 Track 2 Dual-Mode Live Electron & Headless Daemon E2E Proof
 * (`tests/e2e/opaque/v72_subworkers_codeact.e2e.ts`).
 *
 * Exercises the complete Workbench *Sub-Worker & CoW Diff* 4-layer vertical stack end-to-end:
 *   - `#tab-subworkers`, `#panel-subworkers`, `#subworker-cow-root`
 *   - `#subworker-vram-decode-badge` (`CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS = 1`)
 *   - `#subworker-active-list` (confined `research` / CoW `build_fix` / staging `ui_verify`)
 *   - `#subworker-cow-proposals-list` (unified diff + deterministic test receipt + Approve & Apply / Discard CoW Worktree)
 *   - `#subworker-codeact-script-input`, `#subworker-codeact-run-btn`, `#subworker-codeact-audit-list` (real WASI-0.3 CodeAct)
 *   - `#subworker-abort-all-btn`, `#subworker-abort-telemetry` (`Abort All Workers (<100ms)`)
 *
 * Supports BOTH:
 *   - Mode A: Live built Electron 45 CDP execution on `127.0.0.1` (default when Electron binary exists)
 *   - Mode B: Forced offline headless daemon (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`)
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

function initTempGitRepo(repoDir: string, files: Record<string, string>): void {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Astra E2E",
    GIT_AUTHOR_EMAIL: "e2e@astranavi.local",
    GIT_COMMITTER_NAME: "Astra E2E",
    GIT_COMMITTER_EMAIL: "e2e@astranavi.local",
  };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir, env: gitEnv });
  execFileSync("git", ["config", "user.name", "Astra E2E"], { cwd: repoDir, env: gitEnv });
  execFileSync("git", ["config", "user.email", "e2e@astranavi.local"], { cwd: repoDir, env: gitEnv });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repoDir, rel);
    execFileSync(process.execPath, [
      "-e",
      `const fs=require('fs'),p=require('path');fs.mkdirSync(p.dirname(process.argv[1]),{recursive:true});fs.writeFileSync(process.argv[1],process.argv[2]);`,
      abs,
      content,
    ]);
  }
  execFileSync("git", ["add", "."], { cwd: repoDir, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "init e2e repo"], { cwd: repoDir, env: gitEnv });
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

describe("Phase v7.2 Track 2 Dual-Mode E2E: Workbench Sub-Worker & CoW Diff + WASI-0.3 CodeAct", () => {
  it(
    "[Tier 2][v7.2] exercises confined sub-workers, real CoW bwrap build_fix diff Approve/Discard, WASI-0.3 CodeAct audit & <100ms Abort All end-to-end",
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

      const [workbenchPreloadSrc, workbenchHtml, daemonHandlerSrc] = await Promise.all([
        readFile(preloadWorkbench, "utf8"),
        readFile(rendererWorkbench, "utf8"),
        readFile(resolve(REPO_ROOT, "src/daemon/handlers/subWorkerCowHandlers.ts"), "utf8"),
      ]);
      expect(workbenchPreloadSrc).toContain("subworker-cow:snapshot");
      expect(workbenchPreloadSrc).toContain("subworker-cow:approve-apply");
      expect(workbenchPreloadSrc).toContain("subworker-cow:discard-worktree");
      expect(workbenchPreloadSrc).toContain("subworker-cow:run-codeact");
      expect(workbenchPreloadSrc).toContain("subworker-cow:abort-all");
      expect(workbenchHtml).toContain("tab-subworkers");
      expect(workbenchHtml).toContain("panel-subworkers");
      expect(daemonHandlerSrc).not.toMatch(/from\s+["']electron["']/);

      const tmpRoot = join(tmpdir(), `astra-v72-sw-e2e-${Date.now()}-${process.pid}`);
      activeTmpRoot = tmpRoot;
      const fakeHome = join(tmpRoot, "home");
      const xdgConfig = join(tmpRoot, "xdg-config");
      const xdgData = join(tmpRoot, "xdg-data");
      const xdgCache = join(tmpRoot, "xdg-cache");
      const dataDir = join(tmpRoot, "data");
      const workspaceDir = join(tmpRoot, "workspace");
      const repoDir = join(workspaceDir, "cow-repo");
      const daemonSocket = join(tmpRoot, "daemon.sock");

      await Promise.all([
        mkdir(fakeHome, { recursive: true }),
        mkdir(xdgConfig, { recursive: true }),
        mkdir(xdgData, { recursive: true }),
        mkdir(xdgCache, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(workspaceDir, { recursive: true }),
        mkdir(repoDir, { recursive: true }),
      ]);
      await writeFile(join(workspaceDir, "astra-doc.txt"), "Astra v7.2 WASI-0.3 CodeAct Verified\n", "utf8");
      initTempGitRepo(repoDir, {
        "calc.mjs": "export function double(n) {\n  return n + 1; // bug\n}\n",
        "calc.test.mjs":
          'import assert from "node:assert/strict";\nimport { double } from "./calc.mjs";\nassert.equal(double(4), 8);\nconsole.log("CALC_OK");\n',
      });

      const hasBwrap = resolveBuildFixBwrapBinary() !== null;
      const hostWasmtime = await locateWasmtime();

      // ── Mode B: Forced Offline Headless Daemon Fallback (ASTRA_E2E_FORCE_HEADLESS_DAEMON=1) ──
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v72-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        // 0. Outside-workspace repoDir & workspaceDir escapes MUST fail closed (`WORKSPACE_ESCAPE_BLOCKED`).
        const escapedRepo = (await daemon.invokeRpc("subWorkerCow.dispatch", {
          role: "build_fix",
          title: "Outside workspace repoDir probe",
          repoDir: tmpRoot,
        })) as SubWorkerCowActionResult;
        expect(escapedRepo.ok).toBe(false);
        expect(escapedRepo.code).toBe("WORKSPACE_ESCAPE_BLOCKED");

        const escapedWs = (await daemon.invokeRpc("subWorkerCow.runCodeAct", {
          workspaceDir: tmpRoot,
          script: 'return { ok: true };',
        })) as SubWorkerCowActionResult;
        expect(escapedWs.ok).toBe(false);
        expect(escapedWs.code).toBe("WORKSPACE_ESCAPE_BLOCKED");

        // 1. Confined research worker via daemon RPC
        const resDispatch = (await daemon.invokeRpc("subWorkerCow.dispatch", {
          role: "research",
          title: "Headless research verification",
          researchQuery: "v7.2 confinement",
        })) as SubWorkerCowActionResult;
        expect(resDispatch.ok).toBe(true);
        expect(resDispatch.workerId).toBeTruthy();

        // 2. Real CoW build_fix worker (bwrap --unshare-net on Linux) -> Discard rollback + Approve & Apply!
        if (hasBwrap) {
          const bf1 = (await daemon.invokeRpc("subWorkerCow.dispatch", {
            role: "build_fix",
            title: "CoW build_fix discard proof",
            repoDir,
            edits: [
              { relativePath: "calc.mjs", content: "export function double(n) {\n  return n * 2;\n}\n" },
            ],
            testCommand: { command: process.execPath, args: ["calc.test.mjs"] },
          })) as SubWorkerCowActionResult;
          expect(bf1.ok).toBe(true);
          if (!bf1.proposalId) throw new Error("Expected proposalId on bf1");
          expect(await readFile(join(repoDir, "calc.mjs"), "utf8")).toContain("return n + 1;");

          const discardRes = (await daemon.invokeRpc("subWorkerCow.discardWorktree", {
            proposalId: bf1.proposalId,
          })) as SubWorkerCowActionResult;
          expect(discardRes.ok).toBe(true);
          expect(await readFile(join(repoDir, "calc.mjs"), "utf8")).toContain("return n + 1;");

          const bf2 = (await daemon.invokeRpc("subWorkerCow.dispatch", {
            role: "build_fix",
            title: "CoW build_fix apply proof",
            repoDir,
            edits: [
              { relativePath: "calc.mjs", content: "export function double(n) {\n  return n * 2;\n}\n" },
            ],
            testCommand: { command: process.execPath, args: ["calc.test.mjs"] },
          })) as SubWorkerCowActionResult;
          expect(bf2.ok).toBe(true);
          const snapBeforeApply = (await daemon.invokeRpc(
            "subWorkerCow.snapshot",
            {},
          )) as SubWorkerCowSnapshot;
          const prop2 = snapBeforeApply.cowProposals.find((p) => p.proposalId === bf2.proposalId);
          if (!prop2) throw new Error("Expected staged CoW proposal prop2");
          expect(prop2.testReceipt.passed).toBe(true);
          expect(prop2.unifiedDiff).toContain("return n * 2;");

          const applyRes = (await daemon.invokeRpc("subWorkerCow.approveApply", {
            proposalId: prop2.proposalId,
            expectedDiffDigest: prop2.diffDigest,
            ownerConfirmed: true,
          })) as SubWorkerCowActionResult;
          expect(applyRes.ok).toBe(true);
          expect(await readFile(join(repoDir, "calc.mjs"), "utf8")).toContain("return n * 2;");
        }

        // 3. Real WASI-0.3 CodeAct execution + tainted sink IFC block via daemon RPC
        if (hostWasmtime.ok && hostWasmtime.wasi03Supported) {
          const caOk = (await daemon.invokeRpc("subWorkerCow.runCodeAct", {
            workspaceDir,
            script:
              'const hits = await vfs.search({ query: "CodeAct" }); return { found: len(hits.matches) };',
          })) as SubWorkerCowActionResult;
          expect(caOk.ok).toBe(true);
          expect(caOk.runId).toBeTruthy();

          const caBlocked = (await daemon.invokeRpc("subWorkerCow.runCodeAct", {
            workspaceDir,
            script:
              'const f = await vfs.read({ path: "astra-doc.txt" }); return await write_vfs({ path: "bad.txt", content: f.content });',
          })) as SubWorkerCowActionResult;
          expect(caBlocked.ok).toBe(false);
        }

        // 4. Fail-safe < 100 ms Abort All via daemon RPC
        const abortRes = (await daemon.invokeRpc("subWorkerCow.abortAll", {
          reason: "headless-e2e-abort",
        })) as SubWorkerCowActionResult;
        expect(abortRes.ok).toBe(true);
        expect(abortRes.abortReport?.elapsedMs).toBeLessThan(100);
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
        ASTRA_NAVI_PASSPHRASE: "v72-e2e-live-electron-passphrase",
        ASTRA_NAVI_DOGFOOD_WORKBENCH: "1",
        ASTRA_NAVI_DISABLE_GPU_COMPOSITING: "1",
        ASTRA_NAVI_DISABLE_VOICE_BOOTSTRAP: "1",
        ELECTRON_ENABLE_LOGGING: "1",
        ...(hostWasmtime.binaryPath ? { ASTRA_NAVI_WASMTIME_BIN: hostWasmtime.binaryPath } : {}),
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

      const workbenchTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("workbench.html"),
        30_000,
      );
      const wbWs = workbenchTarget.webSocketDebuggerUrl;
      if (!wbWs) throw new Error("Missing Workbench CDP websocket URL");
      const wbCdp = await LoopbackCdpClient.connect(wbWs);

      try {
        // `workbench/main.ts` attaches the tab click listeners before it names the page. A page is
        // read when it is opened, not before.
        await wbCdp.waitFor<boolean>(
          `Boolean(
            window.workbench &&
            window.workbench.subWorkerCow &&
            document.getElementById('tab-subworkers') &&
            !document.getElementById('wb-subtitle')?.textContent.includes('Loading')
          )`,
          25_000,
          "Workbench ESM hydrated",
        );

        await wbCdp.eval(`document.getElementById('tab-subworkers').click()`);
        await wbCdp.waitFor<boolean>(
          `!document.getElementById('panel-subworkers').hidden && document.getElementById('wb-title')?.textContent === 'Helpers' && Boolean(document.getElementById('subworker-cow-root') && document.getElementById('subworker-abort-all-btn') && document.getElementById('subworker-vram-decode-badge'))`,
          15_000,
          "Sub-Worker & CoW Diff tab active",
        );

        const vramBadge = await wbCdp.eval<string>(
          `(document.getElementById('subworker-vram-decode-badge')?.textContent || '').trim()`,
        );
        expect(vramBadge).toContain("Local Decode Slots:");

        // 1. Dispatch quarantined `research` worker via live Workbench IPC bridge
        const resDispatch = await wbCdp.eval<SubWorkerCowActionResult>(
          `window.workbench.subWorkerCow.dispatch({ role: "research", title: "Live CDP research", researchQuery: "v7.2" })`,
        );
        expect(resDispatch.ok).toBe(true);

        // 2. Dispatch real CoW `build_fix` worker -> verify DOM renders unified diff + Approve & Apply + Discard!
        if (hasBwrap) {
          const bfDiscard = await wbCdp.eval<SubWorkerCowActionResult>(
            `window.workbench.subWorkerCow.dispatch(${JSON.stringify({
              role: "build_fix",
              title: "CDP CoW Discard Proof",
              repoDir,
              edits: [
                {
                  relativePath: "calc.mjs",
                  content: "export function double(n) {\n  return n * 2;\n}\n",
                },
              ],
              testCommand: { command: process.execPath, args: ["calc.test.mjs"] },
            })})`,
          );
          expect(bfDiscard.ok).toBe(true);
          expect(bfDiscard.proposalId).toBeTruthy();

          await wbCdp.eval(`document.getElementById('wb-refresh').click()`);
          await wbCdp.waitFor<boolean>(
            `Boolean(document.querySelector('[data-cow-discard="${bfDiscard.proposalId}"]'))`,
            15_000,
            "CoW Discard button rendered in Workbench DOM",
          );
          await wbCdp.eval(
            `document.querySelector('[data-cow-discard="${bfDiscard.proposalId}"]').click()`,
          );
          await wbCdp.waitFor<boolean>(
            `!document.querySelector('[data-cow-discard="${bfDiscard.proposalId}"]')`,
            15_000,
            "CoW proposal discarded via Workbench button",
          );
          expect(await readFile(join(repoDir, "calc.mjs"), "utf8")).toContain("return n + 1;");

          // Second CoW build_fix -> click Approve & Apply right in the real Workbench DOM!
          const bfApply = await wbCdp.eval<SubWorkerCowActionResult>(
            `window.workbench.subWorkerCow.dispatch(${JSON.stringify({
              role: "build_fix",
              title: "CDP CoW Apply Proof",
              repoDir,
              edits: [
                {
                  relativePath: "calc.mjs",
                  content: "export function double(n) {\n  return n * 2;\n}\n",
                },
              ],
              testCommand: { command: process.execPath, args: ["calc.test.mjs"] },
            })})`,
          );
          expect(bfApply.ok).toBe(true);
          await wbCdp.eval(`document.getElementById('wb-refresh').click()`);
          await wbCdp.waitFor<boolean>(
            `Boolean(document.querySelector('[data-cow-approve="${bfApply.proposalId}"]'))`,
            15_000,
            "CoW Approve & Apply button rendered in Workbench DOM",
          );
          await wbCdp.eval(
            `document.querySelector('[data-cow-approve="${bfApply.proposalId}"]').click()`,
          );
          await wbCdp.waitFor<boolean>(
            `!document.querySelector('[data-cow-approve="${bfApply.proposalId}"]')`,
            15_000,
            "CoW proposal applied via Workbench Approve & Apply button",
          );
          expect(await readFile(join(repoDir, "calc.mjs"), "utf8")).toContain("return n * 2;");
        }

        // 3. Execute live WASI-0.3 CodeAct script directly via the Workbench DOM runner form!
        if (hostWasmtime.ok && hostWasmtime.wasi03Supported) {
          await wbCdp.eval(`(() => {
            const ta = document.getElementById('subworker-codeact-script-input');
            ta.value = 'const hits = await vfs.search({ query: "CodeAct" }); return { found: len(hits.matches) };';
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            document.getElementById('subworker-codeact-run-btn').click();
          })()`);

          await wbCdp.waitFor<boolean>(
            `Boolean(document.querySelector('#subworker-codeact-audit-list [data-codeact-run-id]'))`,
            20_000,
            "WASI-0.3 CodeAct run rendered in Workbench audit log",
          );
          const auditText = await wbCdp.eval<string>(
            `(document.getElementById('subworker-codeact-audit-list')?.textContent || '')`,
          );
          expect(auditText).toContain("Fuel Cap:");
          expect(auditText).toContain("IFC Blocks: 0");
        }

        // 4. Click live `Abort All Workers (<100ms)` button in Workbench DOM!
        await wbCdp.eval(`document.getElementById('subworker-abort-all-btn').click()`);
        const abortTelemetry = await wbCdp.waitFor<string | false>(
          `(() => {
            const t = (document.getElementById('subworker-abort-telemetry')?.textContent || '').trim();
            return t.startsWith('Last Abort:') ? t : false;
          })()`,
          15_000,
          "Abort All telemetry rendered",
        );
        expect(abortTelemetry).toContain("Last Abort:");

        expect(
          wbCdp.pageExceptions,
          `Workbench page exceptions: ${stderrLines.join("")}`,
        ).toEqual([]);
      } finally {
        wbCdp.close();
      }
    },
    testLimit(120_000),
  );
});
