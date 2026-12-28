import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;
const ipcHandlers = new Map<string, IpcHandler>();

vi.mock("electron", () => ({
  app: {
    getVersion: () => "1.0.0-test",
    getPath: () => tmpdir(),
    isPackaged: false,
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s, "utf8"),
    decryptString: (b: Buffer) => b.toString("utf8"),
  },
  clipboard: {
    readText: () => "",
    writeText: () => undefined,
  },
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => {
      ipcHandlers.set(channel, handler);
    },
    on: () => undefined,
    removeHandler: (channel: string) => {
      ipcHandlers.delete(channel);
    },
  },
}));

const tempDirs: string[] = [];
afterEach(async () => {
  ipcHandlers.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("audit-core batch 1 regressions", () => {
  it("rejects concurrent chat:forget-last calls without prematurely clearing forgetInFlight", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-forget-guard-"));
    tempDirs.push(dir);
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    let releaseFirst!: () => void;
    let calls = 0;
    const forgetReply = vi.fn();
    const { registerDesktopIpc } = await import("../src/main/desktopIpc.ts");
    registerDesktopIpc({
      config,
      fromMainWindow: () => true,
      brain: () =>
        ({
          forgetLastTurn: async () => {
            calls += 1;
            if (calls === 1) {
              await new Promise<void>((resolve) => {
                releaseFirst = resolve;
              });
            }
            return { removed: true, userText: `turn-${calls}`, forgottenMemories: 0 };
          },
        }) as never,
      ask: async () => undefined,
      reset: async () => undefined,
      stop: () => undefined,
      setHandsOff: async () => undefined,
      toggleMute: () => false,
      toggleSubtitles: () => undefined,
      voice: { forgetReply },
      openSettings: () => undefined,
      openWorkbench: () => undefined,
      sendToWindow: () => undefined,
      appState: () => ({}) as never,
      showWindow: () => undefined,
      hideWindow: () => undefined,
      getClickThrough: () => false,
      setClickThrough: () => undefined,
      resizeToFit: () => undefined,
      moveBy: () => undefined,
      saveNote: async () => undefined,
    } as never);

    const forgetHandler = ipcHandlers.get("chat:forget-last");
    const reportHandler = ipcHandlers.get("ai:report-output");
    if (!forgetHandler || !reportHandler) {
      throw new Error("Expected chat:forget-last and ai:report-output handlers");
    }

    const first = forgetHandler({ sender: { id: 1 } }) as Promise<{
      removed: boolean;
      userText: string | null;
    }>;
    // Wait a tick so the first call has entered forgetLastTurn
    await Promise.resolve();

    await expect(forgetHandler({ sender: { id: 1 } })).rejects.toThrow(/Already forgetting/i);
    // Guard must still be held while the first call is active
    expect(await reportHandler({ sender: { id: 1 } }, { category: "other" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/forgetting a turn/i),
    });

    releaseFirst();
    expect(forgetReply).not.toHaveBeenCalled();
    expect(await first).toMatchObject({ removed: true, userText: "turn-1" });
    expect(forgetReply).toHaveBeenCalledOnce();
    // After the first call completes, a subsequent call succeeds
    expect(await forgetHandler({ sender: { id: 1 } })).toMatchObject({
      removed: true,
      userText: "turn-2",
    });
    expect(calls).toBe(2);
  });

  it("returns explicit fail-closed unavailable snapshot from a2aFleetIpc when no daemon is running", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-a2a-unavail-"));
    tempDirs.push(dir);
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    const { createA2aFleetIpc } = await import("../src/main/a2aFleetIpc.ts");
    const ctrl = createA2aFleetIpc({
      config,
      a2aFleet: () => null,
      attachedClient: () => null,
      isAuthorizedSender: () => true,
    });
    const snap = await ctrl.getStatus();
    expect(snap.available).toBe(false);
    expect(snap.unavailableReason).toMatch(/unavailable/i);
    expect(snap.localNodeId).toBe("");
    expect(snap.localNodeId).not.toBe("astra-fleet-standby");
    expect(snap.vaultLocked).toBe(true);
  });

  it("routes Settings sync operations to attached daemon RPCs and strips identity secrets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-sync-attached-"));
    tempDirs.push(dir);
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    let attached: AttachedDaemonClient | null = {
      call: async (method: string, params?: Record<string, unknown>) => {
        rpcCalls.push({ method, params });
        switch (method) {
          case "sync.status":
            return {
              initialized: true,
              nodeId: "node-remote-1",
              fingerprint: "AA:BB",
              pairedPeers: 1,
              peers: [
                {
                  nodeId: "peer-1",
                  label: "Laptop",
                  endpoint: "https://127.0.0.1:9443/sync",
                  fingerprint: "CC:DD",
                  pairedAt: "2026-12-19T00:00:00.000Z",
                  lastSyncedAt: null,
                },
              ],
              recordCount: 42,
              lastSyncAt: "2026-12-19T01:00:00.000Z",
              listenerEnabled: true,
              listenerRunning: true,
              listenerUrl: "https://127.0.0.1:9443/sync",
              listenerHost: "127.0.0.1",
              listenerPort: 9443,
              listenerLanOptIn: false,
              listenerError: null,
              activeCode: null,
              pendingIncoming: null,
              pendingOutgoing: null,
              identity: { ed25519PrivateKeyPem: "SECRET-MUST-NOT-LEAK" },
            };
          case "sync.pairBegin":
            return { code: "ABCD-EFGH-IJKL" };
          case "sync.pairCancel":
          case "sync.pairJoinCancel":
            return { cancelled: true };
          case "sync.pairRejectIncoming":
            return { rejected: true };
          case "sync.pairConfirmIncoming":
            return { status: "awaiting_peer" };
          case "sync.pairJoinStart":
            return { ticket: "tkt-1" };
          case "sync.pairJoinConfirm":
            return { nodeId: "peer-2" };
          case "sync.run":
            return { memoryApplied: 2, memoryRejected: 0, errors: [] };
          case "sync.revokePeer":
            return { ok: true, peerId: "peer-1" };
          default:
            throw new Error(`Unexpected RPC: ${method}`);
        }
      },
    } as unknown as AttachedDaemonClient;

    const { buildSettingsControllerDeps } = await import(
      "../src/main/bootstrap/settingsControllerDeps.ts"
    );
    const deps = buildSettingsControllerDeps({
      config,
      getDaemon: () => null,
      getAttachedClient: () => attached,
      isAttachedMode: () => true,
    } as never);

    const refreshed = await deps.refreshSyncStatus?.();
    expect(refreshed?.initialized).toBe(true);
    expect(refreshed?.nodeId).toBe("node-remote-1");
    expect(refreshed?.recordCount).toBe(42);
    expect(JSON.stringify(refreshed)).not.toContain("SECRET-MUST-NOT-LEAK");
    expect(JSON.stringify(refreshed)).not.toContain("identity");
    expect(deps.syncStatus?.()).toMatchObject({ initialized: true, nodeId: "node-remote-1" });

    await deps.syncPairBegin?.();
    expect(await deps.syncPairCancel?.()).toBe(true);
    await deps.syncPairConfirmIncoming?.("peer-x");
    expect(await deps.syncPairRejectIncoming?.("peer-y")).toBe(true);
    await deps.syncPairJoinStart?.({ endpoint: "https://127.0.0.1:9443/sync", code: "1234-5678-9012", label: "Phone" });
    await deps.syncPairJoinConfirm?.("tkt-1");
    expect(await deps.syncPairJoinCancel?.("tkt-1")).toBe(true);
    await deps.syncRunNow?.();
    await deps.syncUnpairPeer?.("peer-1");

    expect(rpcCalls).toEqual([
      { method: "sync.status", params: undefined },
      { method: "sync.pairBegin", params: { requireLocalConfirm: true } },
      { method: "sync.pairCancel", params: undefined },
      { method: "sync.pairConfirmIncoming", params: { nodeId: "peer-x" } },
      { method: "sync.pairRejectIncoming", params: { nodeId: "peer-y" } },
      {
        method: "sync.pairJoinStart",
        params: { endpoint: "https://127.0.0.1:9443/sync", code: "1234-5678-9012", label: "Phone" },
      },
      { method: "sync.pairJoinConfirm", params: { ticket: "tkt-1" } },
      { method: "sync.pairJoinCancel", params: { ticket: "tkt-1" } },
      { method: "sync.run", params: undefined },
      { method: "sync.revokePeer", params: { peerId: "peer-1" } },
    ]);

    // Disconnect clears cached status so UI doesn't display stale attached state
    attached = null;
    expect(deps.syncStatus?.()).toMatchObject({ initialized: false, nodeId: null, peers: [] });
  });
});
