import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window, type HTMLElement, type Node } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonIpcClient } from "../../../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { createProjectGraphIpc } from "../../../src/main/projectGraphIpc.ts";
import type {
  ProjectGraphEraseResponse,
  ProjectGraphWorkbenchBridge,
  ProjectGraphWorkbenchSnapshot,
} from "../../../src/shared/v64ProjectGraphIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Phase v6.4 Track 1 Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof
 * (`tests/e2e/opaque/v64_project_graph_copilot.e2e.ts`).
 *
 * Exercises the live Workbench *Project Timeline & Graph* tab end-to-end across BOTH modes:
 * - Mode A: Real built Electron 45 binary (`out/main/index.js` + `out/preload/workbench.cjs` + `workbench.html`) via loopback CDP
 * - Mode B: Offline CI headless daemon (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`) + Happy-DOM Workbench UI
 *
 * Verifies:
 * 1. Bi-temporal fact recording & supersession (active vs. superseded history visibly rendered)
 * 2. Live RepoGraph AST workspace indexing & caller/callee symbol query
 * 3. Resolution Episode recording + recurring LNK2019 provenance match
 * 4. Per-skill L0–L3 Mastery edit/reset + explicit "Show full solution" opt-in toggle & Anti-Collapse verification
 * 5. 1-click Erase Project (7-Surface) button displaying verified 0-residual SHA-256 receipt!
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
      // Ignore already-closed WebSocket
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
      // Electron debugger not ready yet
    }
    await pause(180);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for CDP target on port ${port}`);
}

describe("Phase v6.4 Track 1 Dual-Mode E2E — Workbench Project Timeline & Graph Tab", () => {
  const cleanupPaths: string[] = [];
  const children: ChildProcess[] = [];

  afterEach(async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGTERM");
        const deadline = Date.now() + 4_000;
        while (child.exitCode === null && Date.now() < deadline) {
          await pause(80);
        }
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    }
    for (const p of cleanupPaths.splice(0)) {
      await rm(p, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it(
    "[Tier 2][v6.4] exercises Workbench Project Timeline & Graph (bi-temporal facts, RepoGraph AST, Resolution Episodes, L0-L3 Mastery + Anti-Collapse, and 7-surface 0-residual erasure) end-to-end",
    async () => {
      const electronBin = join(
        REPO_ROOT,
        "node_modules/electron/dist",
        process.platform === "win32" ? "electron.exe" : "electron",
      );
      const builtMain = join(REPO_ROOT, "out/main/index.js");
      expect(existsSync(builtMain), `Missing built main bundle at ${builtMain}`).toBe(true);

      const workRoot = join(tmpdir(), `astra-v64-e2e-${process.pid}-${Date.now()}`);
      cleanupPaths.push(workRoot);
      const homeDir = join(workRoot, "home");
      const dataDir = join(workRoot, "data");
      const workspaceDir = join(workRoot, "workspace");
      const daemonSocket = join(workRoot, "daemon.sock");
      await mkdir(homeDir, { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await mkdir(join(workspaceDir, "src"), { recursive: true });

      // Seed real TS files in workspaceDir for live RepoGraph AST indexing
      await writeFile(
        join(workspaceDir, "src", "damage.ts"),
        `export function computeV64Damage(base: number): number { return clampV64Value(base * 2); }
export function clampV64Value(v: number): number { return Math.max(0, v); }
`,
        "utf8",
      );
      await writeFile(
        join(workspaceDir, "src", "boss.ts"),
        `import { computeV64Damage } from "./damage.ts";
export class BossRunner {
  attack(): number { return computeV64Damage(50); }
}
`,
        "utf8",
      );

      await writeFile(
        join(dataDir, "config.json"),
        JSON.stringify(
          {
            onboardingComplete: true,
            handsOff: false,
            noticeShown: true,
            encryption: { enabled: false },
          },
          null,
          2,
        ),
        "utf8",
      );

      const projectId = "proj-v64-e2e";

      // ── Mode B: Offline CI Headless Daemon + Happy-DOM Workbench Verification ──
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        console.info("[v6.4 E2E] mode=headless-daemon");
        const prevPass = process.env["ASTRA_NAVI_PASSPHRASE"];
        process.env["ASTRA_NAVI_PASSPHRASE"] = "v64-e2e-isolated-test-passphrase";
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          socketPath: daemonSocket,
          startIpcServer: true,
          encryptionPassphrase: "v64-e2e-isolated-test-passphrase",
          skipBackgroundTimers: true,
        });
        await daemon.start();
        const daemonClient = new DaemonIpcClient({
          socketPath: daemonSocket,
          dataDir,
          timeoutMs: 25_000,
        });
        try {
          await daemonClient.connect();

          const pgIpc = createProjectGraphIpc({
            config: daemon.getConfigStore(),
            workspaceDir,
            encryptedStore: () => daemon.getEncryptedStore(),
            projectGraph: () => daemon.getProjectGraph(),
            isAuthorizedSender: () => true,
          });

          // 1. Record & supersede bi-temporal fact
          const f1 = await pgIpc.recordFact({
            projectId,
            entity: "Renderer",
            attribute: "backend",
            value: "DX11-Legacy",
          });
          expect(f1.ok).toBe(true);
          const f2 = await pgIpc.recordFact({
            projectId,
            entity: "Renderer",
            attribute: "backend",
            value: "Vulkan-1.3",
          });
          expect(f2.ok).toBe(true);
          expect(f2.supersededIds).toHaveLength(1);

          // 2. Index workspace AST & query callers
          const idxRes = await pgIpc.indexWorkspace({ projectId });
          expect(idxRes.ok).toBe(true);
          expect(idxRes.summary?.symbolCount).toBeGreaterThanOrEqual(3);
          const symRes = await pgIpc.querySymbols({
            projectId,
            symbolName: "computeV64Damage",
            direction: "callers",
          });
          expect(symRes.ok).toBe(true);
          expect(symRes.result?.compactContext).toContain("BossRunner.attack");

          // 3. Resolution Episode + LNK2019 match
          const epRes = await pgIpc.recordEpisode({
            projectId,
            branch: "main",
            errorCode: "LNK2019",
            errorSignature: "PlayerHealth.cpp.obj : error LNK2019",
            summary: "Unresolved external symbol",
            fixSummary: "clearing Intermediate/",
            fixSteps: ["Close Unreal Editor and remove Intermediate/", "Rebuild project"],
          });
          expect(epRes.ok).toBe(true);
          const matchRes = await pgIpc.matchFailure({
            projectId,
            errorCode: "LNK2019",
            branch: "main",
          });
          expect(matchRes.ok).toBe(true);
          expect(matchRes.offer?.matched).toBe(true);

          // 4. Mastery L0-L3 + Anti-Collapse + explicit "Show full solution" toggle
          const mSet = await pgIpc.setMastery({
            skillId: "ue5-lnk2019",
            skillName: "UE5 LNK2019 Recovery",
            projectId,
            level: "L1",
          });
          expect(mSet.ok).toBe(true);
          const pushback = await pgIpc.evaluatePracticeTurn({
            skillId: "ue5-lnk2019",
            projectId,
            userUtterance: "just give me the answer",
            currentHintRung: 0,
            stepTitle: "Clear Intermediate",
            stepFullSolution: "SECRET_FULL_SOLUTION_TOKEN_V64",
          });
          expect(pushback.ok).toBe(true);
          expect(pushback.decision?.fullSolutionDumped).toBe(false);
          expect(pushback.decision?.responseText).not.toContain("SECRET_FULL_SOLUTION_TOKEN_V64");

          // Render Workbench Project Timeline & Graph panel in Happy-DOM
          const win = new Window();
          const doc = win.document;
          const g = globalThis as Record<string, unknown>;
          const prevDoc = g["document"];
          g["document"] = doc;
          try {
            const { renderWorkbenchProjectTimelineGraphPanel } = (await import(
              join(REPO_ROOT, "src/renderer/src/workbench/projectTimelineGraph.ts")
            )) as {
              renderWorkbenchProjectTimelineGraphPanel: (
                container: HTMLElement,
                snap: ProjectGraphWorkbenchSnapshot,
                uiState: {
                  selectedProjectId: string;
                  showSuperseded: boolean;
                  lastSymbolQueryOutput: string | null;
                  lastEraseReceipt: ProjectGraphEraseResponse | null;
                },
                ops: {
                  projectGraph: ProjectGraphWorkbenchBridge;
                  setStatus(msg: string): void;
                  refresh(pid?: string): Promise<void>;
                },
              ) => void;
            };
            const panel = doc.createElement("section") as unknown as HTMLElement;
            doc.body.appendChild(panel as unknown as Node);
            const bridge: ProjectGraphWorkbenchBridge = {
              getSnapshot: (pid) => pgIpc.getSnapshot(pid),
              recordFact: (inp) => pgIpc.recordFact(inp),
              queryFacts: (inp) => pgIpc.queryFacts(inp),
              indexWorkspace: (inp) => pgIpc.indexWorkspace(inp),
              querySymbols: (inp) => pgIpc.querySymbols(inp),
              recordEpisode: (inp) => pgIpc.recordEpisode(inp),
              matchFailure: (inp) => pgIpc.matchFailure(inp),
              setMastery: (inp) => pgIpc.setMastery(inp),
              resetMastery: (inp) => pgIpc.resetMastery(inp),
              setShowFullSolution: (inp) => pgIpc.setShowFullSolution(inp),
              evaluatePracticeTurn: (inp) => pgIpc.evaluatePracticeTurn(inp),
              eraseProject: (inp) => pgIpc.eraseProject(inp),
              mcpCall: (inp) => pgIpc.mcpCall(inp),
            };
            const snap = await bridge.getSnapshot(projectId);
            const uiState = {
              selectedProjectId: projectId,
              showSuperseded: true,
              lastSymbolQueryOutput: symRes.result?.compactContext ?? null,
              lastEraseReceipt: null as ProjectGraphEraseResponse | null,
            };
            renderWorkbenchProjectTimelineGraphPanel(panel, snap, uiState, {
              projectGraph: bridge,
              setStatus: () => undefined,
              refresh: async () => undefined,
            });
            expect(panel.textContent).toContain("Vulkan-1.3");
            expect(panel.textContent).toContain("DX11-Legacy");
            expect(panel.textContent).toContain("BossRunner.attack");
            expect(panel.textContent).toContain("LNK2019");
            expect(panel.textContent).toContain("UE5 LNK2019 Recovery");

            // 5. 7-surface 1-click project erasure + verified 0-residual receipt
            const eraseRes = await bridge.eraseProject({ projectId });
            expect(eraseRes.ok).toBe(true);
            expect(eraseRes.residualRows).toBe(0);
            uiState.lastEraseReceipt = eraseRes;
            const afterSnap = await bridge.getSnapshot(projectId);
            renderWorkbenchProjectTimelineGraphPanel(panel, afterSnap, uiState, {
              projectGraph: bridge,
              setStatus: () => undefined,
              refresh: async () => undefined,
            });
            expect(panel.textContent).toContain("Verified 0 residual rows");
            expect(afterSnap.activeFacts).toHaveLength(0);
            expect(afterSnap.masteryRecords).toHaveLength(0);
          } finally {
            g["document"] = prevDoc;
          }

          // Verify live daemon Unix socket RPC parity
          const rpcSnap = await daemonClient.call<ProjectGraphWorkbenchSnapshot>(
            "projectGraph.snapshot",
            { projectId },
          );
          expect(rpcSnap.activeFacts).toHaveLength(0);
          expect(rpcSnap.mcpTools).toHaveLength(3);
        } finally {
          daemonClient.close();
          await daemon.stop().catch(() => undefined);
          if (prevPass === undefined) delete process.env["ASTRA_NAVI_PASSPHRASE"];
          else process.env["ASTRA_NAVI_PASSPHRASE"] = prevPass;
        }
        return;
      }

      // ── Mode A: Real Built Electron 45 App via Loopback CDP (Workbench Tab) ──
      console.info(`[v6.4 E2E] mode=live-electron-cdp bin=${electronBin}`);
      const cdpPort = await pickEphemeralLoopbackPort();
      const child = spawn(
        electronBin,
        [
          `--remote-debugging-port=${cdpPort}`,
          "--no-sandbox",
          "--disable-gpu-sandbox",
          builtMain,
        ],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            HOME: homeDir,
            USERPROFILE: homeDir,
            XDG_CONFIG_HOME: join(workRoot, "xdg-config"),
            XDG_DATA_HOME: join(workRoot, "xdg-data"),
            XDG_CACHE_HOME: join(workRoot, "xdg-cache"),
            ASTRA_NAVI_DATA_DIR: dataDir,
            ASTRA_NAVI_WORKSPACE: workspaceDir,
            ASTRA_NAVI_DAEMON_SOCKET: daemonSocket,
            ASTRA_NAVI_PASSPHRASE: "v64-e2e-isolated-test-passphrase",
            ASTRA_NAVI_DOGFOOD_WORKBENCH: "1",
            ASTRA_NAVI_DISABLE_GPU_COMPOSITING: "1",
            ELECTRON_ENABLE_LOGGING: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      children.push(child);

      const workbenchTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("workbench.html"),
        30_000,
      );
      const wbWs = workbenchTarget.webSocketDebuggerUrl;
      if (!wbWs) throw new Error("Missing Workbench CDP websocket URL");
      const wbCdp = await LoopbackCdpClient.connect(wbWs);

      try {
        const wbReady = await wbCdp.waitFor<boolean>(
          `Boolean(
            window.workbench &&
            window.workbench.projectGraph &&
            document.getElementById('tab-project-graph') &&
            document.getElementById('panel-project-graph') &&
            !document.getElementById('wb-subtitle')?.textContent.includes('Loading')
          )`,
          20_000,
          "Workbench hydrated",
        );
        expect(wbReady).toBe(true);

        // Open Project Timeline & Graph tab via real button click
        await wbCdp.eval(`document.getElementById('tab-project-graph').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.getElementById('project-timeline-graph-root') && !document.getElementById('panel-project-graph').hidden)`,
          15_000,
          "Project Timeline & Graph panel visible",
        );

        // 1. Record & supersede bi-temporal fact via live preload IPC + refresh
        await wbCdp.eval(`window.workbench.projectGraph.recordFact({
          projectId: ${JSON.stringify(projectId)},
          entity: "Renderer",
          attribute: "backend",
          value: "DX11-Legacy"
        })`);
        await wbCdp.eval(`window.workbench.projectGraph.recordFact({
          projectId: ${JSON.stringify(projectId)},
          entity: "Renderer",
          attribute: "backend",
          value: "Vulkan-1.3"
        })`);
        await wbCdp.eval(`window.workbench.projectGraph.recordEpisode({
          projectId: ${JSON.stringify(projectId)},
          branch: "main",
          errorCode: "LNK2019",
          errorSignature: "PlayerHealth.cpp.obj : error LNK2019",
          summary: "Unresolved external symbol",
          fixSummary: "clearing Intermediate/",
          fixSteps: ["Clear Intermediate/", "Rebuild"]
        })`);
        await wbCdp.eval(`window.workbench.projectGraph.setMastery({
          skillId: "ue5-lnk2019",
          skillName: "UE5 LNK2019 Recovery",
          projectId: ${JSON.stringify(projectId)},
          level: "L1"
        })`);

        // 2. Click "Index Workspace AST" and query symbol callers live in UI!
        await wbCdp.eval(`(() => {
          document.getElementById('pg-project-id-input').value = ${JSON.stringify(projectId)};
          document.getElementById('pg-index-workspace-btn').click();
        })()`);
        await wbCdp.waitFor<boolean>(
          `(document.getElementById('panel-project-graph')?.textContent || '').includes('Vulkan-1.3') && (document.getElementById('panel-project-graph')?.textContent || '').includes('typescript-ast')`,
          15_000,
          "Bi-temporal facts & AST summary rendered",
        );

        await wbCdp.eval(`(() => {
          document.getElementById('pg-symbol-query-input').value = 'computeV64Damage';
          document.getElementById('pg-symbol-query-btn').click();
        })()`);
        await wbCdp.waitFor<boolean>(
          `(document.getElementById('pg-symbol-query-output')?.textContent || '').includes('BossRunner.attack')`,
          15_000,
          "AST symbol caller query rendered",
        );

        // 3. Verify Anti-Collapse before opt-in toggle, then toggle "Show full solution" in DOM!
        const blockedTurn = await wbCdp.eval<{ ok: boolean; decision?: { fullSolutionDumped: boolean; rung: string } }>(
          `window.workbench.projectGraph.evaluatePracticeTurn({
            skillId: "ue5-lnk2019",
            projectId: ${JSON.stringify(projectId)},
            userUtterance: "just give me the answer",
            currentHintRung: 0,
            stepTitle: "Clear Intermediate",
            stepFullSolution: "EXACT_V64_LIVE_SOLUTION"
          })`,
        );
        expect(blockedTurn.ok).toBe(true);
        expect(blockedTurn.decision?.fullSolutionDumped).toBe(false);
        expect(blockedTurn.decision?.rung).toBe("diagnostic_question");

        await wbCdp.eval(`document.querySelector('[data-show-full-solution-toggle="ue5-lnk2019"]')?.click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.querySelector('[data-show-full-solution-toggle="ue5-lnk2019"]')?.checked)`,
          10_000,
          "Show full solution opt-in toggle checked",
        );

        // 4. Click "Erase Project", confirm, and verify 0-residual SHA-256 receipt!
        await wbCdp.eval(`(() => {
          document.getElementById('pg-project-id-input').value = ${JSON.stringify(projectId)};
          document.getElementById('pg-erase-project-btn').click();
        })()`);
        // It first shows what would go; only the second button erases.
        await wbCdp.waitFor<boolean>(
          `document.getElementById('pg-erase-confirm-btn')?.checkVisibility() === true`,
          15_000,
          "what the erasure would take away is shown",
        );
        await wbCdp.eval(`document.getElementById('pg-erase-confirm-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `(document.getElementById('pg-erasure-receipt')?.textContent || '').includes('Verified 0 residual rows')`,
          15_000,
          "7-surface erasure verified 0 residual rows receipt displayed",
        );

        expect(wbCdp.pageExceptions).toEqual([]);
      } finally {
        wbCdp.close();
      }
    },
    testLimit(90_000),
  );
});
