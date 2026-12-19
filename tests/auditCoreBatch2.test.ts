import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { createVisionVpiHandlers } from "../src/daemon/handlers/visionVpiHandlers.ts";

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

describe("audit-core batch 2 regressions", () => {
  it("keeps Vision VPI self-test taint on the engine snapshot without poisoning the live Brain", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-vpi-selftest-"));
    tempDirs.push(dir);
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    const noteVisionSidecarTaint = vi.fn();
    const ctrl = createVisionVpiHandlers({
      config,
      isLocked: () => false,
      getGameWatch: () => null,
      getBrain: () =>
        ({
          noteVisionSidecarTaint,
          clearVisualTaintByOwner: vi.fn(),
          getContextTaintState: () => ({ visualTaint: false }),
          getShadowIfcTracker: () => ({ isVisionTainted: () => false }),
        }) as never,
    });

    const res = await ctrl.runSelfTest();
    expect(res.ok).toBe(true);
    expect(res.snapshot?.visionTainted).toBe(true);
    expect(noteVisionSidecarTaint).not.toHaveBeenCalled();

    await ctrl.clearVisionTaint();
    expect(ctrl.getSnapshot().visionTainted).toBe(false);
    await ctrl.dispose();
  });

  it("wires skillEvolutionController through buildSettingsControllerDeps", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-skillevo-deps-"));
    tempDirs.push(dir);
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    const fakeCtrl = { status: () => ({}) };
    const { buildSettingsControllerDeps } = await import(
      "../src/main/bootstrap/settingsControllerDeps.ts"
    );
    const deps = buildSettingsControllerDeps({
      config,
      getDaemon: () =>
        ({
          getEvolutionSdft: () => ({
            getSkillEvolutionController: () => fakeCtrl,
          }),
        }) as never,
      getAttachedClient: () => null,
      isAttachedMode: () => false,
    } as never);

    expect(deps.skillEvolutionController?.()).toBe(fakeCtrl);
  });

  it("supports mc:mission-action workflow:diff:<from>:<to> and validates versions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-mc-wf-diff-"));
    tempDirs.push(dir);
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    const diffSpy = vi.fn(async (id: string, from: number, to: number) => ({
      workflowId: id,
      fromVersion: from,
      toVersion: to,
      added: ["step-2"],
    }));
    const { createMissionControlIpc } = await import("../src/main/missionControlIpc.ts");
    createMissionControlIpc({
      appOrigin: "astranavi://app",
      config,
      dataDir: () => dir,
      workspaceDir: dir,
      board: () => null,
      approvalDesk: () => null,
      memoryStore: () => null,
      episodic: () => null,
      orders: () => null,
      skills: () => null,
      traces: { list: () => [], clear: () => undefined } as never,
      recall: () => null,
      brain: () => null,
      workflows: () =>
        ({
          list: async () => [],
          run: async () => ({ ok: true }),
          diff: diffSpy,
          exportWorkflow: async () => "{}",
          importWorkflow: async () => ({}),
        }) as never,
      isAuthorizedSender: () => true,
    }).registerIpc();

    const handler = ipcHandlers.get("mc:mission-action");
    if (!handler) throw new Error("Expected mc:mission-action handler");

    const bad = (await handler({ sender: { id: 1 } }, "wf-1", "workflow:diff:0:2")) as {
      ok: boolean;
      message: string;
    };
    expect(bad.ok).toBe(false);
    expect(bad.message).toMatch(/Invalid workflow diff versions/i);
    expect(diffSpy).not.toHaveBeenCalled();

    const good = (await handler({ sender: { id: 1 } }, "wf-1", "workflow:diff:1:3")) as {
      ok: boolean;
      result?: { fromVersion: number; toVersion: number };
    };
    expect(good.ok).toBe(true);
    expect(good.result).toMatchObject({ fromVersion: 1, toVersion: 3 });
    expect(diffSpy).toHaveBeenCalledWith("wf-1", 1, 3);
  });

  it("clears the fake astra-fleet-standby nodeId in a2aFleetHandlers standby snapshot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-a2a-standby-"));
    tempDirs.push(dir);
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    const { createA2aFleetHandlers } = await import("../src/daemon/handlers/a2aFleetHandlers.ts");
    const ctrl = createA2aFleetHandlers({
      config,
      isLocked: () => true,
    });
    const snap = ctrl.getSnapshot();
    expect(snap.localNodeId).toBe("");
    expect(snap.localNodeId).not.toBe("astra-fleet-standby");
    expect(snap.vaultLocked).toBe(true);
  });
});
