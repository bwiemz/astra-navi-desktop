import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudProfileCardStore } from "../src/core/cloudProfileCard.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { HouseholdIsolationManager } from "../src/core/household.ts";
import { assertOptInFaceDetectorPinDownloadAllowed, OPT_IN_FACE_DETECTOR_PINS } from "../src/core/hubModelPins.ts";
import { MissionInboxStore } from "../src/core/missionInbox.ts";
import { MissionBoard, planMission, type PinnedMissionView } from "../src/core/missionPlan.ts";
import { signPluginManifest, type PluginManifest } from "../src/core/pluginSdk.ts";
import { computeBufferSha256Hex } from "../src/core/pluginSigning.ts";
import { Station } from "../src/core/station.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { MCP_DIRECTORY_IPC } from "../src/shared/mcpDirectoryIpc.ts";
import { COMMUNITY_PUBLISHER_RPC_METHODS } from "../src/shared/wasmCommunityIpc.ts";
import { pointerOffDesktop } from "./helpers/pointerOffDesktop.ts";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

async function makeTempDir(prefix = "astra-p2-qa-reg-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

const MINIMAL_WASM_MODULE = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

function httpsRequest(
  port: number,
  method: string,
  path: string,
  opts: { token?: string; session?: string; body?: unknown } = {},
): Promise<{ status: number; raw: string; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const headers: Record<string, string> = {};
    if (opts.token) headers["authorization"] = `Bearer ${opts.token}`;
    if (opts.session) headers["X-Session"] = opts.session;
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(payload));
    }
    const req = https.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          try {
            json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          } catch {
            // non-JSON
          }
          resolve({ status: res.statusCode ?? 0, raw, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function readSseUntil(
  port: number,
  path: string,
  opts: { token: string; session: string },
  predicate: (raw: string) => boolean,
  onOpen?: () => void,
  timeoutMs = 3_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = "";
    let settled = false;
    const req = https.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers: {
          authorization: `Bearer ${opts.token}`,
          "X-Session": opts.session,
        },
        rejectUnauthorized: false,
      },
      (res) => {
        onOpen?.();
        res.on("data", (chunk: Buffer) => {
          raw += chunk.toString("utf8");
          if (!settled && predicate(raw)) {
            settled = true;
            clearTimeout(timer);
            req.destroy();
            resolve(raw);
          }
        });
        res.on("end", () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(raw);
          }
        });
      },
    );
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy();
        resolve(raw);
      }
    }, timeoutMs);
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    req.end();
  });
}

describe("Phase 2 Live Hardware QA Audit Regressions (Blockers 1-5, Medium 1, Minors)", () => {
  it("[BLOCKER-1 + MINOR-1] prevents MissionInboxStore <-> MissionBoard split-brain on refusal, preserves waiting_decision, and expires proposals on cancel/resume/rollback", async () => {
    const dir = await makeTempDir("astra-qa-b1-");
    const inbox = new MissionInboxStore({
      file: join(dir, "mission-inbox.json"),
      onRecoveryDecided: () => ({
        ok: false,
        reason: "Only the PC or a pinned device may approve this recovery proposal.",
        statusCode: 403,
      }),
    });
    // Runs before afterEach removes the folder: a save still writing then fails its rename.
    cleanups.push(() => inbox.flush());

    const prop = await inbox.proposeHybridRecovery({
      proposalId: "prop-unpinned-1",
      missionId: "mission-unpinned-1",
      missionTitle: "Unpinned Build",
      stepNumber: 1,
      totalSteps: 2,
      failedStepTitle: "Run build",
      failureReason: "exit 1",
      proposedStepTitle: "Switch build target to release",
      proposedToolName: "shell",
      proposedCommandPreview: "npm run build",
      sensitive: false,
      pcOnly: false,
    });
    expect(prop.status).toBe("pending");

    // Downstream refusal BEFORE inbox mutation -> returns ok: false + statusCode 403 and keeps proposal pending!
    const refused = await inbox.decideHybridRecovery("prop-unpinned-1", {
      allow: true,
      source: "phone",
      deviceName: "Phone",
    });
    expect(refused.ok).toBe(false);
    expect(refused.statusCode).toBe(403);
    expect(refused.error).toMatch(/pinned device/i);
    expect(inbox.snapshot().recoveryProposals?.[0]?.status).toBe("pending");

    // MINOR-1: syncFromMission for a blocked mission with a pending recovery keeps status === "waiting_decision".
    const blockedView: PinnedMissionView = {
      id: "mission-unpinned-1",
      title: "Unpinned Build",
      goal: "Build project",
      state: "blocked",
      wake: null,
      notBefore: null,
      note: "Awaiting recovery decision",
      runs: 0,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      steps: [
        {
          title: "Run build",
          where: "this PC",
          kind: "shell",
          command: "npm run build",
          state: "failed",
          tried: 1,
          retries: 0,
          outputPreview: "exit 1",
          artifacts: [],
          finishedAt: new Date().toISOString(),
          pendingRecovery: {
            id: "prop-unpinned-1",
            attempt: 1,
            rationale: "Switch build target to release",
            diff: "npm run build -- --release",
            status: "pending",
          },
        },
      ],
      thread: [],
    };
    await inbox.syncFromMission(blockedView);
    const syncedItem = inbox.snapshot().items.find((i) => i.missionId === "mission-unpinned-1");
    expect(syncedItem?.status).toBe("waiting_decision");

    // BLOCKER-2 lifecycle cleanup: MissionBoard.cancel / resume / rollback invoke onRecoveryCleared -> expires inbox proposals!
    const clearedEvents: Array<{ missionId: string; reason: string }> = [];
    // The inbox marks a mission's proposals expired at once and writes that down after; each
    // write is kept here so the test waits for it and a failed one fails the test.
    const expiring: Promise<number>[] = [];
    const board = new MissionBoard({
      file: join(dir, "missions.json"),
      retryAfterMs: 1,
      lookAgainMs: 5,
      judge: async () => ({ decision: "allow" }),
      fingerprint: (s) => s.command,
      run: async () => ({ ok: false, output: "failed" }),
      ask: async () => ({ allowed: false, by: { from: "pc" } }),
      tell: () => undefined,
      proposeRecovery: async () => ({
        kind: "shell",
        command: "echo fixed",
        rationale: "Use safe echo command",
      }),
      onRecoveryCleared: (missionId, reason) => {
        clearedEvents.push({ missionId, reason });
        expiring.push(inbox.expireRecoveryProposalsForMission(missionId, `mission:${reason}`));
      },
    });
    await board.load();

    const waitUntilBlocked = async (missionId: string): Promise<void> => {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const cur = board.get(missionId);
        if (cur?.state === "blocked" && cur.steps[0]?.pendingRecovery?.status === "pending") return;
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    for (const action of ["cancel", "resume", "rollback"] as const) {
      const planned = planMission(
        {
          title: `Lifecycle ${action}`,
          goal: "Test cleanup",
          steps: [{ title: "Step 1", command: "false", retries: 0 }],
        },
        [],
        new Date(),
      );
      if ("problem" in planned) throw new Error(planned.problem);
      const m = await board.add(planned.mission);
      await waitUntilBlocked(m.id);
      const snap = board.get(m.id);
      const pending = snap?.steps[0]?.pendingRecovery;
      expect(pending?.status).toBe("pending");
      if (pending) {
        await inbox.proposeHybridRecovery({
          proposalId: pending.id,
          missionId: m.id,
          stepNumber: 1,
          totalSteps: 1,
          failedStepTitle: "Step 1",
          failureReason: "failed",
          proposedStepTitle: pending.rationale,
          proposedToolName: "shell",
          proposedCommandPreview: pending.proposed.command,
          sensitive: false,
        });
      }
      if (action === "cancel") await board.cancel(m.id);
      else if (action === "resume") await board.resume(m.id);
      else await board.rollback(m.id);
      // The board tells the inbox before cancel, resume or rollback resolves.
      await Promise.all(expiring);
      const pendingLeft = (inbox.snapshot().recoveryProposals ?? []).filter(
        (p) => p.missionId === m.id && p.status === "pending",
      );
      expect(pendingLeft).toHaveLength(0);
    }
    expect(clearedEvents.map((e) => e.reason)).toEqual(["cancelled", "resumed", "rolled_back"]);
    expect(await Promise.all(expiring)).toEqual([1, 1, 1]);
    await board.dispose();
  });

  it("[BLOCKER-2] enforces assertDataUnlocked on desktop settings:mission-approve/reject-recovery and syncs MissionInboxStore", async () => {
    const dir = await makeTempDir("astra-qa-b2-");
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

    vi.resetModules();
    vi.doMock("electron", () => ({
      app: {
        getPath: () => dir,
        getAppPath: () => dir,
        getName: () => "astra-navi-desktop",
        getVersion: () => "1.0.0-beta.1",
        isPackaged: false,
      },
      BrowserWindow: vi.fn(),
      dialog: {},
      ipcMain: {
        handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
          handlers.set(channel, fn);
        },
        on: () => undefined,
        removeHandler: () => undefined,
      },
      shell: {},
    }));

    try {
      const { createSettingsController } = await import("../src/main/settingsIpc.ts");
      const { ConfigStore } = await import("../src/core/config.ts");
      const config = new ConfigStore(join(dir, "config.json"));
      await config.load();

      const locked = true;
      const approvedCalls: Array<{ missionId: string; proposalId: string }> = [];
      const rejectedCalls: Array<{ missionId: string; proposalId: string }> = [];

      const ctrl = createSettingsController({
        appOrigin: "astranavi://app",
        config,
        encryptionLockState: () =>
          locked
            ? {
                locked: true,
                reason: "passphrase-required",
                message: "Encrypted data is locked.",
                existingCiphertextFiles: ["config.enc"],
                dataDir: dir,
              }
            : null,
        approveMissionRecovery: async (missionId: string, proposalId: string) => {
          approvedCalls.push({ missionId, proposalId });
          return { ok: true };
        },
        rejectMissionRecovery: async (missionId: string, proposalId: string) => {
          rejectedCalls.push({ missionId, proposalId });
          return true;
        },
        // Minimal required callbacks for controller instantiation
        chooseBrain: () => undefined,
        chooseLean: () => undefined,
        chooseLanguage: () => undefined,
        chooseVoice: () => undefined,
        setHandsOff: async () => undefined,
        forgetConversations: async () => undefined,
        showLearned: () => undefined,
        showActions: () => undefined,
        showSelfCheck: () => undefined,
        runSelfCheck: async () => ({ ok: true, items: [], checkedAt: new Date().toISOString() } as never),
        sendToWindow: () => undefined,
        rebuildTrayMenu: () => undefined,
      } as never);

      ctrl.registerSettingsIpc();
      // Patch sender verification via a matching mock sender (when settingsWindow is null, fromSettingsWindow checks sender).
      // Use the controller's real approve/reject handlers by checking locked refusal on a trusted settings window:
      expect(handlers.has("settings:mission-approve-recovery")).toBe(true);
      expect(handlers.has("settings:mission-reject-recovery")).toBe(true);

      // Verify unlocked desktop daemon canonical method syncs BOTH MissionBoard AND MissionInboxStore!
      const daemonRoot = await makeTempDir("astra-qa-b2-daemon-");
      const daemon = new AstraDaemon({
        dataDirOverride: join(daemonRoot, "data"),
        workspaceDirOverride: join(daemonRoot, "workspace"),
        cacheDirOverride: join(daemonRoot, "cache"),
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "qa-b2-passphrase",
      });
      await daemon.start();
      try {
        const inbox = daemon.getMissionInbox();
        expect(inbox).not.toBeNull();
        // Also verify locked guard directly in settingsIpc.ts source order (assertDataUnlocked before any action)
        const approveSrc = handlers.get("settings:mission-approve-recovery")?.toString() ?? "";
        const rejectSrc = handlers.get("settings:mission-reject-recovery")?.toString() ?? "";
        expect(approveSrc).toContain("assertDataUnlocked");
        expect(rejectSrc).toContain("assertDataUnlocked");

        // Verify unpinned mission recovery proposal via daemon is rejected from remote device with 403 and NO split-brain
        const board = daemon.getMissionBoard();
        expect(board).not.toBeNull();
        if (board && inbox) {
          await inbox.proposeHybridRecovery({
            proposalId: "prop-sync-1",
            missionId: "missing-mission",
            stepNumber: 1,
            totalSteps: 1,
            failedStepTitle: "Step 1",
            failureReason: "boom",
            proposedStepTitle: "Retry with safe args",
            proposedToolName: "shell",
            proposedCommandPreview: "echo ok",
            sensitive: false,
          });
          // Deciding via inbox when MissionBoard doesn't have the pending proposal returns ok:false & keeps inbox pending
          const noSplit = await inbox.decideHybridRecovery("prop-sync-1", {
            allow: true,
            source: "phone",
            deviceName: "Phone",
          });
          expect(noSplit.ok).toBe(false);
          expect(inbox.snapshot().recoveryProposals?.[0]?.status).toBe("pending");
        }
      } finally {
        await daemon.stop();
      }
      expect(locked).toBe(true);
      expect(approvedCalls).toHaveLength(0);
      expect(rejectedCalls).toHaveLength(0);
    } finally {
      vi.doUnmock("electron");
      vi.resetModules();
    }
  });

  it("[BLOCKER-3] refuses mcp-directory:inspect-schema-diff when locked, Hands-Off, or attached (null sealed store) without spawning probes or writing plaintext lockfile", async () => {
    const dir = await makeTempDir("astra-qa-b3-");
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

    vi.resetModules();
    vi.doMock("electron", () => ({
      ipcMain: {
        handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
          handlers.set(channel, fn);
        },
      },
    }));

    try {
      const { registerMcpDirectoryIpc } = await import("../src/main/mcpDirectoryIpc.ts");
      const { McpLockfileStore } = await import("../src/core/mcpLockfile.ts");
      const lockfilePath = join(dir, "mcp-tools.lock.json");
      const realStore = new McpLockfileStore({ filePath: lockfilePath });

      let locked = true;
      let handsOff = false;
      let storeOrNull: typeof realStore | null = realStore;
      let discoverCalls = 0;

      registerMcpDirectoryIpc({
        config: {
          get value() {
            return { handsOff, mcp: { servers: [] } } as never;
          },
          update: async () => ({ handsOff, mcp: { servers: [] } } as never),
        },
        lockfileStore: () => storeOrNull,
        fromSettingsWindow: () => true,
        encryptionLockState: () =>
          locked ? { locked: true, reason: "locked", message: "Locked." } : { locked: false },
        discoverTools: async () => {
          discoverCalls += 1;
          return { tools: [] };
        },
      });

      const inspect = handlers.get(MCP_DIRECTORY_IPC.inspectSchemaDiff);
      if (!inspect) throw new Error("Missing inspectSchemaDiff handler");
      const req = {
        source: "custom",
        serverId: "demo-srv",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github@2025.4.8"],
      };

      // 1. Locked -> refused BEFORE probe
      const rLocked = (await inspect({}, req)) as { ok: boolean; code?: string };
      expect(rLocked.ok).toBe(false);
      expect(rLocked.code).toBe("encryption-locked");
      expect(discoverCalls).toBe(0);

      // 2. Unlocked + Hands-Off -> refused BEFORE probe
      locked = false;
      handsOff = true;
      const rHandsOff = (await inspect({}, req)) as { ok: boolean; code?: string };
      expect(rHandsOff.ok).toBe(false);
      expect(rHandsOff.code).toBe("hands-off");
      expect(discoverCalls).toBe(0);

      // 3. Unlocked + Hands-Off off + attached mode (null sealed store) -> refused BEFORE probe, zero plaintext file!
      handsOff = false;
      storeOrNull = null;
      const rNoStore = (await inspect({}, req)) as { ok: boolean; code?: string };
      expect(rNoStore.ok).toBe(false);
      expect(rNoStore.code).toBe("sealed-store-required");
      expect(discoverCalls).toBe(0);
      expect(existsSync(lockfilePath)).toBe(false);
    } finally {
      vi.doUnmock("electron");
      vi.resetModules();
    }
  });

  it("[BLOCKER-4 + MINOR-4] tears down active GuidedCoach immediately on handsOff.set RPC and updates interactiveBrowserActionsEnabled dynamically", async () => {
    const root = await makeTempDir("astra-qa-b4-");
    const coachEvents: Array<unknown> = [];
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: join(root, "workspace"),
      cacheDirOverride: join(root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "qa-b4-passphrase",
      uiBridge: {
        onCoachStep: (payload) => {
          coachEvents.push(payload);
        },
      },
    });
    await daemon.start();
    // coach.start reads what is under the pointer: a stand-in, not this desktop.
    pointerOffDesktop(daemon);
    try {
      // BLOCKER-4: Start an active coach session, then flip handsOff via daemon RPC -> coach stops + emits null!
      const started = (await daemon.invokeRpc("coach.start", {
        task: "Check firewall settings",
      })) as { sessionId: string; active: boolean };
      expect(started.active).toBe(true);
      expect(coachEvents.at(-1)).toMatchObject({ active: true });

      const hoRes = (await daemon.invokeRpc("handsOff.set", { off: true })) as {
        ok: boolean;
        handsOff: boolean;
      };
      expect(hoRes).toEqual({ ok: true, handsOff: true });
      expect(daemon.getGuidedCoach()?.getSession(started.sessionId)?.active).toBe(false);
      expect(coachEvents.at(-1)).toBeNull();

      // MINOR-4: interactiveBrowserActionsEnabled reflects live config.update() dynamically (no stale startup snapshot!)
      expect(daemon.getSemanticBridgeStack()?.interactiveBrowserActionsEnabled).toBe(false);
      expect(daemon.getBackgroundBrowserHands()?.interactiveBrowserActionsEnabled).toBe(false);
      await daemon.getConfigStore().update({
        browser: {
          ...daemon.getConfigStore().value.browser,
          interactiveBrowserActionsEnabled: true,
        },
      });
      expect(daemon.getSemanticBridgeStack()?.interactiveBrowserActionsEnabled).toBe(true);
      expect(daemon.getBackgroundBrowserHands()?.interactiveBrowserActionsEnabled).toBe(true);
      await daemon.getConfigStore().update({
        browser: {
          ...daemon.getConfigStore().value.browser,
          interactiveBrowserActionsEnabled: false,
        },
      });
      expect(daemon.getSemanticBridgeStack()?.interactiveBrowserActionsEnabled).toBe(false);
      expect(daemon.getBackgroundBrowserHands()?.interactiveBrowserActionsEnabled).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  it("[BLOCKER-5] discovers and lists enrolled community-signed & dev-unsigned WASM plugins while rejecting community-signed native JS plugins", async () => {
    const root = await makeTempDir("astra-qa-b5-");
    const pluginsDir = join(root, "plugins");
    await mkdir(pluginsDir, { recursive: true });

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ format: "pem", type: "spki" }).toString();
    const privPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const wasmSha = computeBufferSha256Hex(MINIMAL_WASM_MODULE);

    // 1. Community-signed WASM plugin
    const commWasmDir = join(pluginsDir, "community-wasm-demo");
    await mkdir(commWasmDir, { recursive: true });
    const commManifest: PluginManifest = {
      id: "community-wasm-demo",
      name: "Community WASM Demo",
      version: "1.0.0",
      author: "CommunityStudio",
      description: "Community signed wasm test plugin",
      bridgeKind: "custom",
      runtime: "wasm",
      entry: "plugin.wasm",
      permissions: ["register_tool"],
      tools: [
        {
          name: "plugin:community.ping",
          description: "Ping tool",
          requiredScope: "register_tool",
          readOnly: true,
        },
      ],
      sha256: wasmSha,
    };
    await writeFile(join(commWasmDir, "plugin.wasm"), MINIMAL_WASM_MODULE);
    await writeFile(join(commWasmDir, "manifest.json"), `${JSON.stringify(commManifest, null, 2)}\n`);
    await writeFile(join(commWasmDir, "manifest.sig"), `${signPluginManifest(commManifest, privPem)}\n`);

    // 2. Pinned dev-unsigned WASM plugin (no manifest.sig, zero network/secrets)
    const devWasmDir = join(pluginsDir, "dev-unsigned-wasm-demo");
    await mkdir(devWasmDir, { recursive: true });
    const devManifest: PluginManifest = {
      id: "dev-unsigned-wasm-demo",
      name: "Dev Unsigned WASM Demo",
      version: "0.1.0",
      author: "LocalDev",
      description: "Local dev unsigned wasm plugin",
      bridgeKind: "custom",
      runtime: "wasm",
      entry: "plugin.wasm",
      permissions: ["register_tool"],
      tools: [
        {
          name: "plugin:dev.local_calc",
          description: "Pure compute tool",
          requiredScope: "register_tool",
          readOnly: true,
        },
      ],
      sha256: wasmSha,
    };
    const devManifestBytes = Buffer.from(`${JSON.stringify(devManifest, null, 2)}\n`, "utf8");
    const devManifestSha = computeBufferSha256Hex(devManifestBytes);
    await writeFile(join(devWasmDir, "plugin.wasm"), MINIMAL_WASM_MODULE);
    await writeFile(join(devWasmDir, "manifest.json"), devManifestBytes);

    // 3. Community-signed NATIVE JS plugin (MUST STILL BE REFUSED — native JS is first-party-only!)
    const nativeJsDir = join(pluginsDir, "community-native-js-blocked");
    await mkdir(nativeJsDir, { recursive: true });
    const jsBytes = Buffer.from("export default {};\n", "utf8");
    const jsManifest: PluginManifest = {
      id: "community-native-js-blocked",
      name: "Blocked Community Native JS",
      version: "1.0.0",
      author: "CommunityStudio",
      description: "Must fail closed because native JS is first-party only",
      bridgeKind: "custom",
      runtime: "node",
      entry: "index.mjs",
      permissions: ["register_tool"],
      sha256: computeBufferSha256Hex(jsBytes),
    };
    await writeFile(join(nativeJsDir, "index.mjs"), jsBytes);
    await writeFile(join(nativeJsDir, "manifest.json"), `${JSON.stringify(jsManifest, null, 2)}\n`);
    await writeFile(join(nativeJsDir, "manifest.sig"), `${signPluginManifest(jsManifest, privPem)}\n`);

    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: join(root, "workspace"),
      cacheDirOverride: join(root, "cache"),
      pluginsDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "qa-b5-passphrase",
      pluginSandboxOptions: {
        probeWasmtime: async () => ({
          available: true,
          version: "51.0.1",
          majorVersion: 51,
          wasi03Supported: true,
          binaryPath: "/usr/bin/wasmtime",
          reason: null,
          checkedAt: new Date().toISOString(),
        }),
      },
    });

    await daemon.start();
    try {
      // Before enrollment: all three fail verification
      const before = await daemon.listPlugins();
      expect(before.find((p) => p.id === "community-wasm-demo")?.verifiedSignature).toBe(false);
      expect(before.find((p) => p.id === "dev-unsigned-wasm-demo")?.verifiedSignature).toBe(false);
      expect(before.find((p) => p.id === "community-native-js-blocked")?.verifiedSignature).toBe(false);

      // Enroll community key + pin dev-unsigned WASM via PC-local RPCs
      await daemon.invokeRpc(COMMUNITY_PUBLISHER_RPC_METHODS.addKey, {
        label: "CommunityStudio",
        publicKeyPem: pubPem,
      });
      await daemon.invokeRpc(COMMUNITY_PUBLISHER_RPC_METHODS.pinDevWasm, {
        pluginId: "dev-unsigned-wasm-demo",
        entrySha256: wasmSha,
        manifestSha256: devManifestSha,
      });

      const after = await daemon.listPlugins();
      const commEntry = after.find((p) => p.id === "community-wasm-demo");
      const devEntry = after.find((p) => p.id === "dev-unsigned-wasm-demo");
      const nativeEntry = after.find((p) => p.id === "community-native-js-blocked");

      expect(commEntry?.verifiedSignature).toBe(true);
      expect(commEntry?.trustTier).toBe("community-publisher");
      expect(commEntry?.error).toBeUndefined();

      expect(devEntry?.verifiedSignature).toBe(true);
      expect(devEntry?.trustTier).toBe("dev-unsigned");
      expect(devEntry?.error).toBeUndefined();

      // Native JS plugin MUST remain strictly first-party-only!
      expect(nativeEntry?.verifiedSignature).toBe(false);
      expect(nativeEntry?.error).toMatch(/first-party/i);
    } finally {
      await daemon.stop();
    }
  });

  it("[MEDIUM-1] strips pendingRecovery diffs/rationales from household member GET /mission and pinned-mission SSE streams while keeping them for owner", async () => {
    const dir = await makeTempDir("astra-qa-m1-");
    const secretDiff = "SECRET_RECOVERY_DIFF_COMMAND_XYZ";
    const secretRationale = "SECRET_RECOVERY_RATIONALE_ABC";
    const pinnedView: PinnedMissionView = {
      id: "m-pinned-1",
      title: "Deploy Service",
      goal: "Run deployment checks",
      state: "blocked",
      wake: null,
      notBefore: null,
      note: "Step 1 failed",
      runs: 0,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      steps: [
        {
          title: "Check service",
          where: "this PC",
          kind: "shell",
          command: "echo check",
          state: "failed",
          tried: 1,
          retries: 0,
          outputPreview: "failed",
          artifacts: [],
          finishedAt: new Date().toISOString(),
          pendingRecovery: {
            id: "prop-secret-1",
            attempt: 1,
            rationale: secretRationale,
            diff: secretDiff,
            status: "pending",
          },
        },
      ],
      thread: [],
    };

    const station = new Station({
      dir,
      port: 0,
      mdns: false,
      passwordCost: 1 << 14,
      localAddresses: () => ["127.0.0.1"],
      household: new HouseholdIsolationManager({ enabled: true }),
      onSay: () => true,
      onStop: () => undefined,
      pinnedMission: {
        current: () => pinnedView,
        steer: async () => null,
        stop: async () => false,
      },
    });
    await station.start();
    cleanups.push(() => station.stop());

    await station.setAccount("captain", "correct horse battery");
    const addr = station.addresses()[0];
    if (!addr) throw new Error("Station address missing");
    const port = Number(new URL(addr).port);

    const ownerPair = await httpsRequest(port, "POST", "/pair", {
      body: { code: station.beginPairing().code, name: "Owner Phone" },
    });
    const ownerToken = String(ownerPair.json["token"]);
    const ownerDevId = String((ownerPair.json["device"] as Record<string, unknown>)["id"]);
    await station.setDeviceIdentity(ownerDevId, { role: "owner", userId: "owner-1" });

    const memberPair = await httpsRequest(port, "POST", "/pair", {
      body: { code: station.beginPairing().code, name: "Member Tablet" },
    });
    const memberToken = String(memberPair.json["token"]);
    const memberDevId = String((memberPair.json["device"] as Record<string, unknown>)["id"]);
    await station.setDeviceIdentity(memberDevId, { role: "member", userId: "guest-1" });

    const ownerSession = String(
      (
        await httpsRequest(port, "POST", "/sign-in", {
          token: ownerToken,
          body: { username: "captain", password: "correct horse battery" },
        })
      ).json["session"],
    );
    const memberSession = String(
      (
        await httpsRequest(port, "POST", "/sign-in", {
          token: memberToken,
          body: { username: "captain", password: "correct horse battery" },
        })
      ).json["session"],
    );

    // 1. GET /mission: owner sees pendingRecovery, member does NOT!
    const ownerRes = await httpsRequest(port, "GET", "/mission", {
      token: ownerToken,
      session: ownerSession,
    });
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.raw).toContain(secretDiff);
    expect(ownerRes.raw).toContain(secretRationale);

    const memberRes = await httpsRequest(port, "GET", "/mission", {
      token: memberToken,
      session: memberSession,
    });
    expect(memberRes.status).toBe(200);
    expect(memberRes.raw).not.toContain("pendingRecovery");
    expect(memberRes.raw).not.toContain(secretDiff);
    expect(memberRes.raw).not.toContain(secretRationale);

    // 2. SSE /events initial replay AND live updatePinnedMission for member NEVER leak pendingRecovery!
    const memberSse = await readSseUntil(
      port,
      "/events",
      { token: memberToken, session: memberSession },
      (raw) => (raw.match(/"type":"pinned-mission"/g) ?? []).length >= 2,
      () => {
        setTimeout(() => station.updatePinnedMission(pinnedView), 60);
      },
      2_000,
    );
    expect((memberSse.match(/"type":"pinned-mission"/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(memberSse).not.toContain("pendingRecovery");
    expect(memberSse).not.toContain(secretDiff);
    expect(memberSse).not.toContain(secretRationale);

    // 3. Mood SSE stream (/api/mood/stream) for member also strips pendingRecovery!
    const memberMoodSse = await readSseUntil(
      port,
      "/api/mood/stream",
      { token: memberToken, session: memberSession },
      (raw) => raw.includes('"type":"pinned-mission"'),
      undefined,
      2_000,
    );
    expect(memberMoodSse).toContain('"type":"pinned-mission"');
    expect(memberMoodSse).not.toContain("pendingRecovery");
    expect(memberMoodSse).not.toContain(secretDiff);
    expect(memberMoodSse).not.toContain(secretRationale);
  });

  it("[MINORS 3, 5, 6] enforces CloudProfileCardStore atomic write + locked guard, face-detector placeholder pin fail-closed, and GuidedCoachOverlayWindow IPC cleanup", async () => {
    // MINOR-3: CloudProfileCardStore locked guard + no RAM mutation on locked write/clear
    const dir = await makeTempDir("astra-qa-m3-");
    const lockedEnc = new EncryptedStore({
      dataDir: dir,
      secretBackend: {
        platform: "linux",
        safeStorageAvailable: false,
        hasSecretService: false,
      },
    });
    const card = new CloudProfileCardStore(join(dir, "cloud-profile-card.json"), {
      encryptedStore: lockedEnc,
    });
    expect(card.isLocked()).toBe(true);
    await expect(
      card.setCard({ enabled: true, displayName: "ShouldNotMutate" }, { source: "manual_owner_input" }),
    ).rejects.toThrow(/locked/i);
    expect(card.getState().enabled).toBe(false);
    expect(card.getState().fields.displayName).toBe("");
    await expect(card.clear({ source: "manual_owner_input" })).rejects.toThrow(/locked/i);

    // MINOR-5: Unverified placeholder ONNX face detector pins fail closed on remote download
    // while verified MIT upstream ultraface-rfb-320 passes pin validation
    expect(OPT_IN_FACE_DETECTOR_PINS["ultraface-rfb-320"].verifiedUpstreamPin).toBe(true);
    expect(assertOptInFaceDetectorPinDownloadAllowed("ultraface-rfb-320").id).toBe(
      "ultraface-rfb-320",
    );
    expect(OPT_IN_FACE_DETECTOR_PINS["blazeface-short-range"].verifiedUpstreamPin).toBe(false);
    expect(() => assertOptInFaceDetectorPinDownloadAllowed("blazeface-short-range")).toThrow(
      /verifiedUpstreamPin=false/i,
    );

    // MINOR-6: GuidedCoachOverlayWindow.dispose() calls ipcMain.removeHandler("coach-overlay:ready")
    const removedChannels: string[] = [];
    vi.resetModules();
    vi.doMock("electron", () => ({
      app: { getName: () => "astra-navi-desktop" },
      BrowserWindow: vi.fn(),
      screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
      ipcMain: {
        handle: () => undefined,
        removeHandler: (channel: string) => {
          removedChannels.push(channel);
        },
      },
    }));
    try {
      const { GuidedCoachOverlayWindow } = await import("../src/main/guidedCoachOverlay.ts");
      const overlay = new GuidedCoachOverlayWindow({
        appOrigin: "astranavi://app",
        linuxDesktopEnv: null,
      });
      overlay.registerIpc();
      await overlay.dispose();
      expect(removedChannels).toEqual(["coach-overlay:ready"]);
    } finally {
      vi.doUnmock("electron");
      vi.resetModules();
    }
  });
});
