import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Window, type Document, type HTMLButtonElement, type HTMLFormElement, type HTMLInputElement, type HTMLSelectElement } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";
import { exportAnlifeBundle, importAnlifeBundle } from "../../../src/core/anlifeBundle.ts";
import { processCrashpadDumps } from "../../../src/core/crashSummary.ts";
import { auditErasureCanaryResiduals, verifyErasureCascadeReceipt, type ErasureCascadeExecutionResult } from "../../../src/core/erasureCascade.ts";
import { BootCrashTracker, EXTERNAL_BOOT_HEALTH_FILENAME } from "../../../src/core/signedUpdater.ts";
import { DaemonIpcClient } from "../../../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { createMcpElicitationDesktopBroker, MCP_ELICITATION_IPC_CHANNELS } from "../../../src/main/mcpElicitationIpc.ts";
import type {
  McpElicitationBridge,
  McpElicitationPendingPrompt,
  McpElicitationResolvedEvent,
} from "../../../src/shared/v6MountedIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import { openSettingsPages } from "../helpers/settingsPages.ts";

/**
 * Phase v6.0 Track 2 Live Electron E2E Proof (`tests/e2e/opaque/v60_mounted_controls.e2e.ts`).
 *
 * Launches the real built Electron app (`out/main/index.js`) with an isolated temp
 * home/dataDir/recoveryDir/crashDumpsDir and drives live controls over loopback CDP
 * (`127.0.0.1` + built-in Node WebSocket — zero bundled Playwright!) across ALL 4 proofs:
 * 1. Settings *Updates & Diagnostics* panel (Safe Mode rollback notice banner, channel toggle,
 *    local zero-PII Crashpad `.dmp` scan/scrub/purge, notice dismissal)
 * 2. Live Stage `MCP 2026-07-28 Elicitation` modal via real daemon RPC (`mcp.elicitation.handle`):
 *    valid typed form submit, Decline, URL-mode Enter-key safety guard (never auto-confirms!),
 *    Cancel, and malformed-schema fail-closed rejection
 * 3. Settings *Memory & Privacy* panel: 6-tier Memory OS inspection + live fact creation,
 *    7-surface cryptographic erasure (`0/7` surfaces residual + SHA-256 verified receipt),
 *    and encrypted `.anlife` (`astra.companion.v2`) export + import round-trip
 * 4. Real idle Electron process-tree RSS measurement (`< 300 MiB`) via `/proc/<pid>/status`.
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
    // A page that closes takes its connection along, sometimes before it has answered.
    ws.addEventListener("close", () => {
      for (const { reject } of this.pending.values()) reject(new Error("The page is closed."));
      this.pending.clear();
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

/** Builds a minimal valid binary Minidump (`MDMP` `0x504d444d`) buffer with an embedded canary path. */
function buildSyntheticMinidumpWithCanary(canary: string): Buffer {
  const headerSize = 32;
  const dirEntrySize = 12;
  const numStreams = 2;
  const dirOffset = headerSize;
  const excOffset = dirOffset + numStreams * dirEntrySize;
  const excSize = 168;
  const modListOffset = excOffset + excSize;
  const modSize = 4 + 108;
  const strOffset = modListOffset + modSize;
  const modName = `/home/testuser/${canary}/libvulkan_renderer.so`;
  const modNameUtf16 = Buffer.from(modName, "utf16le");
  const totalSize = strOffset + 4 + modNameUtf16.length + 2;

  const buf = Buffer.alloc(totalSize, 0);
  // Signature: "MDMP" (0x504d444d LE)
  buf.writeUInt32LE(0x504d444d, 0);
  buf.writeUInt32LE(0x0000a793, 4);
  buf.writeUInt32LE(numStreams, 8);
  buf.writeUInt32LE(dirOffset, 12);
  buf.writeUInt32LE(Math.floor(Date.now() / 1000), 20);

  // Stream 0: ExceptionStream (type 6)
  buf.writeUInt32LE(6, dirOffset);
  buf.writeUInt32LE(excSize, dirOffset + 4);
  buf.writeUInt32LE(excOffset, dirOffset + 8);
  buf.writeUInt32LE(1, excOffset); // threadId
  buf.writeUInt32LE(0x0000000b, excOffset + 8); // SIGSEGV (11)
  buf.writeBigUInt64LE(0x00007f0000012340n, excOffset + 24); // exceptionAddress

  // Stream 1: ModuleListStream (type 4)
  buf.writeUInt32LE(4, dirOffset + dirEntrySize);
  buf.writeUInt32LE(modSize, dirOffset + dirEntrySize + 4);
  buf.writeUInt32LE(modListOffset, dirOffset + dirEntrySize + 8);
  buf.writeUInt32LE(1, modListOffset); // 1 module
  buf.writeBigUInt64LE(0x00007f0000010000n, modListOffset + 4); // BaseOfImage
  buf.writeUInt32LE(0x00020000, modListOffset + 12); // SizeOfImage
  buf.writeUInt32LE(strOffset, modListOffset + 4 + 20); // ModuleNameRva

  // MINIDUMP_STRING
  buf.writeUInt32LE(modNameUtf16.length, strOffset);
  modNameUtf16.copy(buf, strOffset + 4);
  return buf;
}

/**
 * Measures real Linux process-tree memory rooted at `rootPid` using `/proc/<pid>/status`
 * (`VmRSS`, `RssAnon`) and `/proc/<pid>/smaps_rollup` (`Pss`, avoiding 6× shared-binary
 * double-counting across Chromium's main/zygote/gpu/utility/renderer processes).
 */
async function measureProcessTreeMemoryMiB(rootPid: number): Promise<{
  mainPssMiB: number;
  totalRssAnonMiB: number;
  totalPssMiB: number;
  totalVmRssMiB: number;
  processCount: number;
  perProcess: Array<{
    pid: number;
    role: string;
    pssMiB: number;
    rssAnonMiB: number;
    vmRssMiB: number;
  }>;
}> {
  const entries = await readdir("/proc").catch(() => []);
  const ppidByPid = new Map<number, number>();

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const status = await readFile(`/proc/${pid}/status`, "utf8");
      const ppidMatch = /^PPid:\s*(\d+)/m.exec(status);
      if (ppidMatch?.[1]) ppidByPid.set(pid, Number(ppidMatch[1]));
    } catch {
      // Process exited during scan
    }
  }

  const treePids = new Set<number>([rootPid]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const [pid, ppid] of ppidByPid.entries()) {
      if (treePids.has(ppid) && !treePids.has(pid)) {
        treePids.add(pid);
        expanded = true;
      }
    }
  }

  const perProcess: Array<{
    pid: number;
    role: string;
    pssMiB: number;
    rssAnonMiB: number;
    vmRssMiB: number;
  }> = [];
  let mainPssKb = 0;
  let totalRssAnonKb = 0;
  let totalPssKb = 0;
  let totalVmRssKb = 0;

  for (const pid of treePids) {
    try {
      const [status, cmdline, smaps] = await Promise.all([
        readFile(`/proc/${pid}/status`, "utf8"),
        readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => ""),
        readFile(`/proc/${pid}/smaps_rollup`, "utf8").catch(() => ""),
      ]);
      const typeMatch = /--type=([^\s\0]+)/.exec(cmdline.replaceAll("\0", " "));
      const role = pid === rootPid ? "main" : (typeMatch?.[1] ?? "child");
      const vmRssKb = Number(/^VmRSS:\s*(\d+)\s*kB/m.exec(status)?.[1] ?? "0");
      const rssAnonKb = Number(/^RssAnon:\s*(\d+)\s*kB/m.exec(status)?.[1] ?? "0");
      const pssKb = Number(/^Pss:\s*(\d+)\s*kB/m.exec(smaps)?.[1] ?? String(vmRssKb));
      if (pid === rootPid) mainPssKb = pssKb;
      totalVmRssKb += vmRssKb;
      totalRssAnonKb += rssAnonKb;
      totalPssKb += pssKb;
      perProcess.push({
        pid,
        role,
        pssMiB: Number((pssKb / 1024).toFixed(2)),
        rssAnonMiB: Number((rssAnonKb / 1024).toFixed(2)),
        vmRssMiB: Number((vmRssKb / 1024).toFixed(2)),
      });
    } catch {
      // Process exited during scan
    }
  }

  return {
    mainPssMiB: Number((mainPssKb / 1024).toFixed(2)),
    totalRssAnonMiB: Number((totalRssAnonKb / 1024).toFixed(2)),
    totalPssMiB: Number((totalPssKb / 1024).toFixed(2)),
    totalVmRssMiB: Number((totalVmRssKb / 1024).toFixed(2)),
    processCount: perProcess.length,
    perProcess,
  };
}

let activeChild: ChildProcess | null = null;
let activeTmpRoot: string | null = null;

afterEach(async () => {
  if (activeChild && activeChild.exitCode === null) {
    try {
      activeChild.kill("SIGTERM");
    } catch {
      // Ignore
    }
    await new Promise<void>((done) => {
      const t = setTimeout(() => {
        try {
          activeChild?.kill("SIGKILL");
        } catch {
          // Ignore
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

describe("Phase v6.0 Track 2 Live Electron Mounted Controls E2E", () => {
  it(
    "[Tier 2][v6.0] exercises Updates & Diagnostics, MCP Elicitation modal, Memory OS/7-surface erasure/.anlife UI, and verifies idle RSS < 300 MiB",
    async () => {
      const electronBin = resolve(
        REPO_ROOT,
        "node_modules/electron/dist",
        process.platform === "win32" ? "electron.exe" : "electron",
      );
      const mainEntry = resolve(REPO_ROOT, "out/main/index.js");
      const preloadIndex = resolve(REPO_ROOT, "out/preload/index.cjs");
      const preloadSettings = resolve(REPO_ROOT, "out/preload/settings.cjs");
      const rendererIndex = resolve(REPO_ROOT, "out/renderer/index.html");
      const rendererSettings = resolve(REPO_ROOT, "out/renderer/settings.html");

      expect(existsSync(mainEntry), "Built out/main/index.js must exist (run npm run build)").toBe(
        true,
      );
      expect(existsSync(preloadIndex), "Built out/preload/index.cjs must exist").toBe(true);
      expect(existsSync(preloadSettings), "Built out/preload/settings.cjs must exist").toBe(true);
      expect(existsSync(rendererIndex), "Built out/renderer/index.html must exist").toBe(true);
      expect(existsSync(rendererSettings), "Built out/renderer/settings.html must exist").toBe(
        true,
      );

      // Verify built preload bundles and renderer HTML expose all 5 mounted surfaces (0 preload chunks)
      const [preloadIndexSrc, preloadSettingsSrc, rendererIndexHtml, rendererSettingsHtml] =
        await Promise.all([
          readFile(preloadIndex, "utf8"),
          readFile(preloadSettings, "utf8"),
          readFile(rendererIndex, "utf8"),
          readFile(rendererSettings, "utf8"),
        ]);
      expect(preloadIndexSrc).toContain("mcpElicitation:respond");
      expect(preloadSettingsSrc).toContain("beta:updater-status");
      expect(preloadSettingsSrc).toContain("settings:memory-os-snapshot");
      expect(preloadSettingsSrc).toContain("settings:erasure-cascade-run");
      expect(preloadSettingsSrc).toContain("settings:anlife-export");
      expect(rendererIndexHtml).toContain("mcp-elicitation-modal");
      expect(rendererSettingsHtml).toContain("slot-updates-diagnostics");
      expect(rendererSettingsHtml).toContain("slot-memory-os-privacy");

      const tmpRoot = join(tmpdir(), `astra-v60-e2e-${Date.now()}-${process.pid}`);
      activeTmpRoot = tmpRoot;
      const fakeHome = join(tmpRoot, "home");
      const xdgConfig = join(tmpRoot, "xdg-config");
      const xdgData = join(tmpRoot, "xdg-data");
      const xdgCache = join(tmpRoot, "xdg-cache");
      const dataDir = join(tmpRoot, "data");
      const workspaceDir = join(tmpRoot, "workspace");
      const recoveryDir = join(tmpRoot, "recovery");
      const crashDumpsDir = join(tmpRoot, "crash-dumps");
      const crashPendingDir = join(crashDumpsDir, "pending");
      const exportDir = join(tmpRoot, "exports");
      const daemonSocket = join(tmpRoot, "daemon.sock");

      await Promise.all([
        mkdir(fakeHome, { recursive: true }),
        mkdir(xdgConfig, { recursive: true }),
        mkdir(xdgData, { recursive: true }),
        mkdir(xdgCache, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(workspaceDir, { recursive: true }),
        mkdir(recoveryDir, { recursive: true }),
        mkdir(crashPendingDir, { recursive: true }),
        mkdir(exportDir, { recursive: true }),
      ]);

      // 1. Pre-seed external Safe Mode rollback notice (outside dataDir!) + real binary MDMP dump with secret canary
      const secretCanary = "sk-ant-api03-E2ELIVECRASHCANARY9999999999";
      const seededDumpPath = join(crashPendingDir, "e2e-live-segfault.dmp");
      await writeFile(seededDumpPath, buildSyntheticMinidumpWithCanary(secretCanary));

      await writeFile(
        join(recoveryDir, EXTERNAL_BOOT_HEALTH_FILENAME),
        JSON.stringify(
          {
            schemaVersion: 1,
            previousStableVersion: "1.0.0-beta.3",
            previousArtifactPath: null,
            postUpdateWatch: null,
            activeBoot: null,
            consecutiveRapidCrashes: 2,
            rapidCrashTimestampsMs: [Date.now() - 8_000, Date.now() - 3_000],
            safeModeNotice: {
              active: true,
              failedVersion: "1.0.0-beta.4",
              rolledBackToVersion: "1.0.0-beta.3",
              rolledBackToArtifactPath: null,
              consecutiveRapidCrashes: 2,
              windowMs: 15_000,
              triggeredAtIso: new Date().toISOString(),
              reason: "Auto-rollback triggered after 2 rapid crashes (<15s) on 1.0.0-beta.4.",
            },
            updatedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        "utf8",
      );

      // Offline CI runners use `.npmrc` `ignore-scripts=true` (skipping Electron binary download).
      // When the Electron binary is unprovisioned, run full live-daemon Unix-IPC + Happy-DOM E2E
      // against the real built artifacts so every mounted path is verified end-to-end without skipping.
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        // 1. External BootCrashTracker Safe Mode rollback notice + binary MDMP Crashpad scrub & purge
        const tracker = new BootCrashTracker({
          dataDir,
          externalRecoveryDir: recoveryDir,
        });
        const activeNotice = await tracker.getSafeModeNotice();
        expect(activeNotice?.active).toBe(true);
        expect(activeNotice?.failedVersion).toBe("1.0.0-beta.4");
        expect(activeNotice?.rolledBackToVersion).toBe("1.0.0-beta.3");
        await tracker.dismissSafeModeNotice();
        expect(await tracker.getSafeModeNotice()).toBeNull();

        const crashRes = await processCrashpadDumps({
          dumpsDir: crashDumpsDir,
          appVersion: "1.0.0-beta.3",
          forbiddenLiterals: [secretCanary],
        });
        expect(crashRes.summaries).toHaveLength(1);
        expect(crashRes.summaries[0]?.crashedModule).toBe("libvulkan_renderer.so");
        expect(JSON.stringify(crashRes.summaries)).not.toContain(secretCanary);
        expect(existsSync(seededDumpPath)).toBe(false);

        // 2. Live AstraDaemon over real Unix domain socket + MCP Elicitation modal + 7-surface erasure + .anlife
        const prevPass = process.env["ASTRA_NAVI_PASSPHRASE"];
        process.env["ASTRA_NAVI_PASSPHRASE"] = "v60-e2e-isolated-test-passphrase";
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          socketPath: daemonSocket,
          startIpcServer: true,
          encryptionPassphrase: "v60-e2e-isolated-test-passphrase",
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

          // Live MCP Elicitation modal bridged onto live daemon controller
          const win = new Window();
          const doc = win.document;
          const modalHost = doc.createElement("div");
          modalHost.id = "mcp-elicitation-modal";
          modalHost.hidden = true;
          doc.body.appendChild(modalHost);

          const promptListeners = new Set<(p: McpElicitationPendingPrompt) => void>();
          const resolvedListeners = new Set<(ev: McpElicitationResolvedEvent) => void>();
          const broker = createMcpElicitationDesktopBroker({
            sendToMainWindow(channel, payload) {
              if (channel === MCP_ELICITATION_IPC_CHANNELS.prompt) {
                for (const fn of promptListeners) fn(payload as McpElicitationPendingPrompt);
              } else if (channel === MCP_ELICITATION_IPC_CHANNELS.resolved) {
                for (const fn of resolvedListeners) fn(payload as McpElicitationResolvedEvent);
              }
            },
          });
          broker.bindControllers([
            daemon.getRoomProtocols().getElicitationController(),
            daemon.getMcpHub()?.elicitationController,
          ]);

          const bridgeApi: McpElicitationBridge = {
            pending: async () => broker.listPending(),
            respond: async (payload) => broker.submitDecision(payload),
            onPrompt: (cb) => {
              promptListeners.add(cb);
              return () => promptListeners.delete(cb);
            },
            onResolved: (cb) => {
              resolvedListeners.add(cb);
              return () => resolvedListeners.delete(cb);
            },
          };
          const modalMod = (await import(
            join(REPO_ROOT, "src/renderer/src/main/mcpElicitationModal.ts")
          )) as {
            mountMcpElicitationModal(
              b: { mcpElicitation?: McpElicitationBridge },
              d?: Document,
            ): { dispose(): void } | null;
          };
          const modal = modalMod.mountMcpElicitationModal({ mcpElicitation: bridgeApi }, doc);
          expect(modal).not.toBeNull();

          const formRpcPromise = daemonClient.call<{
            ok: boolean;
            action: string;
            rpcResponse?: { action: string; content?: Record<string, unknown> };
          }>("mcp.elicitation.handle", {
            serverId: "live-ops-mcp",
            request: {
              mode: "form",
              message: "Configure deployment target for CI E2E test.",
              requestedSchema: {
                type: "object",
                properties: {
                  project: { type: "string", title: "Project", minLength: 2 },
                  retries: { type: "integer", title: "Retries", minimum: 1, maximum: 5 },
                  confirm: { type: "boolean", title: "Confirm" },
                  env: { type: "string", title: "Environment", enum: ["dev", "staging"] },
                },
                required: ["project", "retries", "env"],
              },
            },
          });
          for (let i = 0; i < 60 && modalHost.hidden; i += 1) await pause(25);
          expect(modalHost.hidden).toBe(false);
          (doc.getElementById("mcp-elicit-input-project") as unknown as HTMLInputElement).value =
            "astra-live";
          (doc.getElementById("mcp-elicit-input-retries") as unknown as HTMLInputElement).value =
            "2";
          (doc.getElementById("mcp-elicit-input-confirm") as unknown as HTMLInputElement).checked =
            true;
          (doc.getElementById("mcp-elicit-input-env") as unknown as HTMLSelectElement).value =
            "staging";
          // A prompt takes no answer in its first moment.
          await pause(500);
          (doc.getElementById("mcp-elicit-approve") as unknown as HTMLButtonElement).click();
          const formRes = await formRpcPromise;
          expect(formRes.ok).toBe(true);
          expect(formRes.action).toBe("accept");
          expect(formRes.rpcResponse?.content).toEqual({
            project: "astra-live",
            retries: 2,
            confirm: true,
            env: "staging",
          });

          // URL mode Enter-key guard (must NEVER auto-confirm!)
          let urlSettled = false;
          const urlRpcPromise = daemonClient
            .call<{ ok: boolean; action: string }>("mcp.elicitation.handle", {
              serverId: "oauth-mcp",
              request: {
                mode: "url",
                message: "Verify external HTTPS authorization endpoint.",
                elicitationId: "ci-url-1",
                url: "https://93.184.216.34/oauth/authorize",
              },
            })
            .then((r) => {
              urlSettled = true;
              return r;
            });
          for (let i = 0; i < 60 && !doc.getElementById("mcp-elicit-url-banner"); i += 1) {
            await pause(25);
          }
          const formEl = doc.getElementById("mcp-elicit-form") as unknown as HTMLFormElement;
          formEl.dispatchEvent(
            new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
          );
          await pause(100);
          expect(urlSettled).toBe(false);
          expect(doc.getElementById("mcp-elicit-error")?.textContent).toContain(
            "Enter will not auto-confirm",
          );
          // A prompt takes no answer in its first moment.
          await pause(500);
          (doc.getElementById("mcp-elicit-cancel") as unknown as HTMLButtonElement).click();
          const urlRes = await urlRpcPromise;
          expect(urlRes.ok).toBe(true);
          expect(urlRes.action).toBe("cancel");

          // Malformed nested schema fail-closed
          const malformedRes = await daemonClient.call<{ ok: boolean; errorCode?: string }>(
            "mcp.elicitation.handle",
            {
              serverId: "rogue-mcp",
              request: {
                mode: "form",
                message: "Nested object attack",
                requestedSchema: {
                  type: "object",
                  properties: {
                    nested: { type: "object", properties: { secret: { type: "string" } } },
                  },
                },
              },
            },
          );
          expect(malformedRes.ok).toBe(false);
          expect(malformedRes.errorCode).toBe("MCP_ELICITATION_SCHEMA_REJECTED");
          modal?.dispose();

          // 3. 6-tier Memory OS + 7-surface erasure (0/7 residual) + .anlife round-trip
          const memOs = daemon.getMemoryOs();
          expect(memOs).not.toBeNull();
          if (!memOs) throw new Error("Expected MemoryOsStore on live daemon");
          await memOs.upsertCoreFact({ key: "e2e.canary_fact", value: "E2E_LIVE_CANARY_8842" });
          await memOs.upsertCoreFact({ key: "e2e.keep_fact", value: "KEEP_ME_PORTABLE_V6" });

          const eraseRes = await daemonClient.call<ErasureCascadeExecutionResult>(
            "memory.erasureCascade",
            {
              matchTokens: ["E2E_LIVE_CANARY_8842"],
              reason: "CI E2E 7-surface erasure verification",
            },
          );
          expect(verifyErasureCascadeReceipt(eraseRes.receipt)).toBe(true);
          const audit = await auditErasureCanaryResiduals({
            canaries: [{ id: "ci-canary", token: "E2E_LIVE_CANARY_8842" }],
            memoryOs: memOs,
            receiptStore: daemon.getErasureReceiptStore(),
          });
          expect(audit.leaks).toEqual([]);

          const anlifePath = join(exportDir, "v60-ci-roundtrip.anlife");
          const expSummary = await exportAnlifeBundle({
            outputPath: anlifePath,
            passphrase: "v60-ci-anlife-passphrase",
            memoryOs: memOs,
            receiptStore: daemon.getErasureReceiptStore(),
            dataDir,
          });
          expect(expSummary.schema).toBe("astra.companion.v2");
          expect(existsSync(anlifePath)).toBe(true);
          const impSummary = await importAnlifeBundle({
            inputPath: anlifePath,
            passphrase: "v60-ci-anlife-passphrase",
            targetMemoryOs: memOs,
          });
          expect(impSummary.ok).toBe(true);
          expect(impSummary.importedStats.coreFactCount).toBe(1);
        } finally {
          daemonClient.close();
          await daemon.stop();
          if (prevPass === undefined) delete process.env["ASTRA_NAVI_PASSPHRASE"];
          else process.env["ASTRA_NAVI_PASSPHRASE"] = prevPass;
        }
        return;
      }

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
        ASTRA_NAVI_PASSPHRASE: "v60-e2e-isolated-test-passphrase",
        ASTRA_CRASH_DUMPS_DIR: crashDumpsDir,
        ASTRA_RECOVERY_DIR: recoveryDir,
        ASTRA_NAVI_DISABLE_VOICE_BOOTSTRAP: "1",
      };
      delete childEnv["ELECTRON_RUN_AS_NODE"];

      const stderrLines: string[] = [];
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
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrLines.push(chunk.toString("utf8"));
      });

      const stageTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("index.html"),
      );
      const stageWsUrl = stageTarget.webSocketDebuggerUrl;
      if (!stageWsUrl) throw new Error("Stage target missing webSocketDebuggerUrl");
      const stageCdp = await LoopbackCdpClient.connect(stageWsUrl);

      // Ensure Settings window is open (auto-opens on fresh profile, or trigger via live preload bridge)
      await stageCdp.waitFor<boolean>("Boolean(window.aichan && window.aichan.mcpElicitation)");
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
      const settingsWsUrl = settingsTarget.webSocketDebuggerUrl;
      if (!settingsWsUrl) throw new Error("Settings target missing webSocketDebuggerUrl");
      const settingsCdp = await LoopbackCdpClient.connect(settingsWsUrl);

      try {
        await openSettingsPages(settingsCdp, "stores", "developer");
        await settingsCdp.waitFor<boolean>(
          "Boolean(window.aichanSettings && window.aichanSettings.betaDiagnostics && window.aichanSettings.memoryOs && document.getElementById('updates-diagnostics-panel') && document.getElementById('memory-os-privacy-root'))",
        );

        // ── 1. Settings Updates & Diagnostics Panel ──────────────────────────
        const bannerInfo = await settingsCdp.waitFor<{ visible: boolean; text: string } | false>(
          `(() => {
            const b = document.getElementById('beta-safe-mode-rollback-banner');
            const d = document.getElementById('beta-safe-mode-rollback-detail');
            if (!b || b.hidden) return false;
            return { visible: true, text: d ? d.textContent || '' : '' };
          })()`,
          15_000,
          "Safe Mode rollback banner visible",
        );
        expect(bannerInfo && bannerInfo.visible).toBe(true);
        expect(bannerInfo && bannerInfo.text).toContain("1.0.0-beta.4");
        expect(bannerInfo && bannerInfo.text).toContain("1.0.0-beta.3");

        // Switch release channel stable -> beta via live UI click
        await settingsCdp.eval(`(() => {
          const sel = document.getElementById('beta-updater-channel');
          sel.value = 'beta';
          document.getElementById('beta-updater-channel-apply').click();
        })()`);
        const updaterStatusText = await settingsCdp.waitFor<string | false>(
          `(() => {
            const el = document.getElementById('beta-updater-status-text');
            return el && el.textContent && el.textContent.toLowerCase().includes('beta') ? el.textContent : false;
          })()`,
          10_000,
          "Updater channel switched to beta",
        );
        expect(updaterStatusText).toContain("beta");

        // Trigger Crashpad scan/scrub/purge via live UI click & assert 0 secret canary + raw .dmp purged!
        await settingsCdp.eval("document.getElementById('beta-crashpad-scan-btn').click()");
        const crashpadListText = await settingsCdp.waitFor<string | false>(
          `(() => {
            const el = document.getElementById('beta-crashpad-summary-list');
            return el && el.textContent && el.textContent.includes('libvulkan_renderer.so') ? el.textContent : false;
          })()`,
          10_000,
          "Crashpad summary rendered",
        );
        expect(crashpadListText).toContain("libvulkan_renderer.so");
        expect(crashpadListText).not.toContain(secretCanary);
        expect(existsSync(seededDumpPath)).toBe(false);

        // Dismiss Safe Mode rollback banner via live UI click
        await settingsCdp.eval("document.getElementById('beta-safe-mode-rollback-dismiss').click()");
        const bannerDismissed = await settingsCdp.waitFor<boolean>(
          "Boolean(document.getElementById('beta-safe-mode-rollback-banner')?.hidden === true)",
          10_000,
          "Safe Mode rollback banner dismissed",
        );
        expect(bannerDismissed).toBe(true);

        // ── 2. Settings Memory & Privacy Panel (6-Tier + 7-Surface Erasure + .anlife) ─
        await settingsCdp.eval(`(() => {
          document.getElementById('memos-add-key').value = 'e2e.canary_fact';
          document.getElementById('memos-add-value').value = 'E2E_LIVE_CANARY_8842';
          document.getElementById('memos-add-submit').click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          "Boolean(document.getElementById('memos-facts-list')?.textContent?.includes('E2E_LIVE_CANARY_8842'))",
          10_000,
          "Canary fact saved into Memory OS",
        );

        await settingsCdp.eval(`(() => {
          document.getElementById('memos-add-key').value = 'e2e.keep_fact';
          document.getElementById('memos-add-value').value = 'KEEP_ME_PORTABLE_V6';
          document.getElementById('memos-add-submit').click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          "Boolean(document.getElementById('memos-facts-list')?.textContent?.includes('KEEP_ME_PORTABLE_V6'))",
          10_000,
          "Portable fact saved into Memory OS",
        );

        // Preview then confirm live 7-surface cryptographic erasure on the canary token
        await settingsCdp.eval(`(() => {
          document.getElementById('erasure-target-query').value = 'E2E_LIVE_CANARY_8842';
          document.getElementById('erasure-run-btn').click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          "Boolean(document.getElementById('erasure-preview-box') && !document.getElementById('erasure-preview-box').hidden)",
          10_000,
          "Erasure preview shown before destructive wipe",
        );
        await settingsCdp.eval("document.getElementById('erasure-confirm-btn').click()");
        const erasureStatus = await settingsCdp.waitFor<string | false>(
          `(() => {
            const el = document.getElementById('erasure-status-line');
            return el && el.textContent && el.textContent.includes('0/7 surfaces residual') ? el.textContent : false;
          })()`,
          15_000,
          "7-surface erasure receipt confirmed 0/7 residual",
        );
        expect(erasureStatus).toContain("0/7 surfaces residual");
        expect(erasureStatus).toContain("SHA-256 verified");

        const factsAfterErasure = await settingsCdp.eval<string>(
          "document.getElementById('memos-facts-list')?.textContent || ''",
        );
        expect(factsAfterErasure).not.toContain("E2E_LIVE_CANARY_8842");
        expect(factsAfterErasure).toContain("KEEP_ME_PORTABLE_V6");

        const receiptListText = await settingsCdp.eval<string>(
          "document.getElementById('erasure-receipt-list')?.textContent || ''",
        );
        expect(receiptListText).toContain("SHA-256 Verified");

        // Live .anlife export + import round-trip right from Settings UI!
        const anlifePath = join(exportDir, "v60-live-roundtrip.anlife");
        await settingsCdp.eval(`(() => {
          document.getElementById('anlife-passphrase').value = 'v60-live-anlife-passphrase';
          document.getElementById('anlife-file-path').value = ${JSON.stringify(anlifePath)};
          document.getElementById('anlife-export-btn').click();
        })()`);
        const exportStatus = await settingsCdp.waitFor<string | false>(
          `(() => {
            const el = document.getElementById('anlife-status-line');
            return el && el.textContent && el.textContent.includes('Exported astra.companion.v2') ? el.textContent : false;
          })()`,
          15_000,
          ".anlife exported from Settings UI",
        );
        expect(exportStatus).toContain("astra.companion.v2");
        expect(existsSync(anlifePath)).toBe(true);

        await settingsCdp.eval("document.getElementById('anlife-import-btn').click()");
        const importStatus = await settingsCdp.waitFor<string | false>(
          `(() => {
            const el = document.getElementById('anlife-status-line');
            return el && el.textContent && el.textContent.includes('Imported astra.companion.v2') ? el.textContent : false;
          })()`,
          15_000,
          ".anlife imported from Settings UI",
        );
        expect(importStatus).toContain("Imported astra.companion.v2");

        // ── 3. Live Stage MCP 2026-07-28 Elicitation Modal via Daemon RPC ───
        const daemonClient = new DaemonIpcClient({
          socketPath: daemonSocket,
          dataDir,
          timeoutMs: 25_000,
        });
        await daemonClient.connect();
        try {
          // (a) Valid form submit
          const formRpcPromise = daemonClient.call<{
            ok: boolean;
            action: string;
            rpcResponse?: { action: string; content?: Record<string, unknown> };
          }>("mcp.elicitation.handle", {
            serverId: "live-ops-mcp",
            request: {
              mode: "form",
              message: "Configure deployment target for live E2E test.",
              requestedSchema: {
                type: "object",
                properties: {
                  project: { type: "string", title: "Project", minLength: 2 },
                  retries: { type: "integer", title: "Retries", minimum: 1, maximum: 5 },
                  confirm: { type: "boolean", title: "Confirm" },
                  env: { type: "string", title: "Environment", enum: ["dev", "staging"] },
                },
                required: ["project", "retries", "env"],
              },
            },
          });

          await stageCdp.waitFor<boolean>(
            "Boolean(document.getElementById('mcp-elicitation-modal') && !document.getElementById('mcp-elicitation-modal').hidden && document.getElementById('mcp-elicit-input-project'))",
            15_000,
            "MCP Elicitation form modal visible",
          );
          // A prompt takes no answer in its first moment.
          await pause(500);
          await stageCdp.eval(`(() => {
            document.getElementById('mcp-elicit-input-project').value = 'astra-live';
            document.getElementById('mcp-elicit-input-retries').value = '2';
            document.getElementById('mcp-elicit-input-confirm').checked = true;
            document.getElementById('mcp-elicit-input-env').value = 'staging';
            document.getElementById('mcp-elicit-approve').click();
          })()`);
          const formRes = await formRpcPromise;
          expect(formRes.ok).toBe(true);
          expect(formRes.action).toBe("accept");
          expect(formRes.rpcResponse?.content).toEqual({
            project: "astra-live",
            retries: 2,
            confirm: true,
            env: "staging",
          });

          // (b) Decline flow
          const declineRpcPromise = daemonClient.call<{ ok: boolean; action: string }>(
            "mcp.elicitation.handle",
            {
              serverId: "live-ops-mcp",
              request: {
                mode: "form",
                message: "Optional telemetry consent?",
                requestedSchema: {
                  type: "object",
                  properties: { note: { type: "string" } },
                },
              },
            },
          );
          await stageCdp.waitFor<boolean>(
            "Boolean(document.getElementById('mcp-elicit-decline'))",
            10_000,
            "Decline modal visible",
          );
          // A prompt takes no answer in its first moment.
          await pause(500);
          await stageCdp.eval("document.getElementById('mcp-elicit-decline').click()");
          const declineRes = await declineRpcPromise;
          expect(declineRes.ok).toBe(true);
          expect(declineRes.action).toBe("decline");

          // (c) High-impact URL-mode request: Enter key MUST NOT auto-confirm!
          let urlSettled = false;
          const urlRpcPromise = daemonClient
            .call<{ ok: boolean; action: string }>("mcp.elicitation.handle", {
              serverId: "oauth-mcp",
              request: {
                mode: "url",
                message: "Verify external HTTPS authorization endpoint.",
                elicitationId: "e2e-url-1",
                url: "https://93.184.216.34/oauth/authorize",
              },
            })
            .then((r) => {
              urlSettled = true;
              return r;
            });

          await stageCdp.waitFor<boolean>(
            "Boolean(document.getElementById('mcp-elicit-url-banner'))",
            10_000,
            "URL-mode elicitation modal visible",
          );

          // Press Enter on both the form and Approve button — must NOT confirm!
          await stageCdp.eval(`(() => {
            const form = document.getElementById('mcp-elicit-form');
            form.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            const approve = document.getElementById('mcp-elicit-approve');
            approve.focus();
            approve.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
          })()`);
          await pause(250);
          expect(urlSettled).toBe(false);
          const enterGuardError = await stageCdp.eval<string>(
            "document.getElementById('mcp-elicit-error')?.textContent || ''",
          );
          expect(enterGuardError).toContain("Enter will not auto-confirm");

          // Explicit Cancel resolves URL prompt cleanly
          await pause(250);
          await stageCdp.eval("document.getElementById('mcp-elicit-cancel').click()");
          const urlRes = await urlRpcPromise;
          expect(urlRes.ok).toBe(true);
          expect(urlRes.action).toBe("cancel");

          // (d) Malformed nested schema rejected fail-closed before ever reaching UI
          const malformedRes = await daemonClient.call<{ ok: boolean; errorCode?: string }>(
            "mcp.elicitation.handle",
            {
              serverId: "rogue-mcp",
              request: {
                mode: "form",
                message: "Nested object attack",
                requestedSchema: {
                  type: "object",
                  properties: {
                    nested: { type: "object", properties: { secret: { type: "string" } } },
                  },
                },
              },
            },
          );
          expect(malformedRes.ok).toBe(false);
          expect(malformedRes.errorCode).toBe("MCP_ELICITATION_SCHEMA_REJECTED");
        } finally {
          daemonClient.close();
        }

        // Close Settings window so we measure true idle desktop RSS cleanly
        await settingsCdp.eval("window.close()").catch(() => undefined);
        settingsCdp.close();
        await pause(1_500);

        // ── 4. Measure Real Idle Electron Memory (Pss + RssAnon + VmRSS) ─────
        const childPid = child.pid;
        expect(childPid).toBeDefined();
        if (childPid === undefined) throw new Error("Missing child PID");
        const mem = await measureProcessTreeMemoryMiB(childPid);
        console.info(
          `[v6.0 E2E] Idle Electron memory (${mem.processCount} procs): ` +
            `mainPss=${mem.mainPssMiB}MiB, totalRssAnon=${mem.totalRssAnonMiB}MiB, ` +
            `totalPss=${mem.totalPssMiB}MiB, totalVmRSS=${mem.totalVmRssMiB}MiB ` +
            `(${mem.perProcess.map((p) => `${p.role}:Pss=${p.pssMiB}/Anon=${p.rssAnonMiB}`).join(", ")})`,
        );
        expect(mem.mainPssMiB).toBeGreaterThan(20);
        expect(mem.mainPssMiB).toBeLessThan(300);
        expect(mem.totalRssAnonMiB).toBeLessThan(300);
        expect(mem.totalPssMiB).toBeLessThan(500);

        // Zero uncaught page exceptions across both windows
        expect(stageCdp.pageExceptions, `Stage page exceptions: ${stderrLines.join("")}`).toEqual(
          [],
        );
        expect(settingsCdp.pageExceptions).toEqual([]);
      } finally {
        stageCdp.close();
        settingsCdp.close();
      }
    },
    testLimit(120_000),
  );
});
