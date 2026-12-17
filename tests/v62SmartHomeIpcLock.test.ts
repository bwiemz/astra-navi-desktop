import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type IpcHandler = (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>;

const registeredHandlers = new Map<string, IpcHandler>();

vi.mock("electron", () => ({
  app: {
    getAppPath: () => process.cwd(),
  },
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => {
      registeredHandlers.set(channel, handler);
    },
  },
}));

import {
  registerSmartHomeDreamingIpc,
  SMART_HOME_DREAMING_IPC_CHANNELS,
} from "../src/main/settingsHandlers/smartHomeDreamingIpc.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  registeredHandlers.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Phase v6.2 Track 2 — Smart Home & Dreaming Settings IPC Vault-Lock Gates", () => {
  it("enforces assertSettingsWindow and assertDataUnlocked on settings:matter-signal-camera-webrtc and all mutating Matter/Dreaming channels", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-v62-ipc-lock-"));
    tempDirs.push(dir);

    let vaultLocked = true;
    const windowChecks: string[] = [];
    const unlockChecks: string[] = [];

    registerSmartHomeDreamingIpc({
      config: { value: { handsOff: false } } as never,
      assertSettingsWindow: () => {
        windowChecks.push("ok");
      },
      assertDataUnlocked: (actionLabel: string) => {
        unlockChecks.push(actionLabel);
        if (vaultLocked) {
          throw new Error(`Vault is locked while ${actionLabel}`);
        }
      },
      getDataDir: () => dir,
      getEncryptedStore: () => null,
      attachedClient: () => null,
    });

    const fakeEvent = {} as Electron.IpcMainInvokeEvent;
    const mutatingChannels: Array<[string, Record<string, unknown>]> = [
      [
        SMART_HOME_DREAMING_IPC_CHANNELS.matterSignalCameraWebRtc,
        { nodeId: "porch-cam", action: "solicitOffer", captainConfirmed: true },
      ],
      [
        SMART_HOME_DREAMING_IPC_CHANNELS.matterCommission,
        { pairingCode: "34970112332", name: "Lamp", host: "127.0.0.1" },
      ],
      [
        SMART_HOME_DREAMING_IPC_CHANNELS.matterInvoke,
        { nodeId: "lamp-1", cluster: "OnOff", command: "Toggle", captainConfirmed: true },
      ],
      [SMART_HOME_DREAMING_IPC_CHANNELS.matterRemove, { nodeId: "lamp-1" }],
      [
        SMART_HOME_DREAMING_IPC_CHANNELS.matterSetExperimentalCameras,
        { enabled: true, captainOptIn: true },
      ],
      [
        SMART_HOME_DREAMING_IPC_CHANNELS.dreaming3SetEnabled,
        { enabled: true, captainOptIn: true },
      ],
      [
        SMART_HOME_DREAMING_IPC_CHANNELS.dreaming3AdmitRecord,
        { compartmentId: "style-a", domain: "style", title: "T", prompt: "P", response: "R" },
      ],
      [SMART_HOME_DREAMING_IPC_CHANNELS.dreaming3Retrain, { compartmentId: "style-a" }],
      [SMART_HOME_DREAMING_IPC_CHANNELS.dreaming3Wipe, { compartmentId: "style-a" }],
      [SMART_HOME_DREAMING_IPC_CHANNELS.dreaming3RecordAuditReceipt, {}],
    ];

    for (const [channel, payload] of mutatingChannels) {
      const handler = registeredHandlers.get(channel);
      expect(handler, `Missing handler for ${channel}`).toBeDefined();
      if (!handler) continue;
      await expect(handler(fakeEvent, payload), `Expected ${channel} to reject when locked`).rejects.toThrow(
        /Vault is locked/,
      );
    }

    expect(windowChecks.length).toBe(mutatingChannels.length);
    expect(unlockChecks.length).toBe(mutatingChannels.length);
    expect(unlockChecks[0]).toContain("Matter 1.5.1 camera WebRTC");

    // Verify unlocking lets matterSignalCameraWebRtc proceed past the lock gate (still fails closed on flag=false)
    vaultLocked = false;
    const signalHandler = registeredHandlers.get(
      SMART_HOME_DREAMING_IPC_CHANNELS.matterSignalCameraWebRtc,
    );
    if (!signalHandler) throw new Error("Missing signal handler");
    const unlockedRes = (await signalHandler(fakeEvent, {
      nodeId: "porch-cam",
      action: "solicitOffer",
      captainConfirmed: true,
    })) as { ok: boolean; error?: string };
    expect(unlockedRes.ok).toBe(false);
    expect(unlockedRes.error).toMatch(/experimental/i);
  });
});
