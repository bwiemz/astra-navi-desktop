import { ipcMain } from "electron";
import type { ConfigStore } from "../../core/config.ts";
import type { MissionBoard } from "../../core/missionPlan.ts";
import { buildPairingUri, encodeQrMatrix, type QrMatrix } from "../../core/qrCode.ts";
import type { Reach } from "../../core/reach.ts";
import { whyNotThese, type StationAccount } from "../../core/stationAccount.ts";
import {
  NATIVE_VOICE_IPC_CHANNELS,
  type CallHushingState,
  type ExpressiveGpuTtsStatus,
  type MicDevicePreference,
  type MicHotplugState,
} from "../../shared/nativeVoiceIpc.ts";
import type { SettingsView } from "../../shared/settings.ts";
import { StationAccountSchema } from "../settingsSchema.ts";

export interface VoiceHardwareIpcDeps {
  config: ConfigStore;
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  settingsView: () => SettingsView;
  reach: () => Reach | null;
  board?: () => MissionBoard | null;
  getStationAccountAtRest: () => StationAccount | null;
  rereadStationAccount: () => Promise<void>;
  clearResetAsked: () => void;
  micHotplugState?: () => MicHotplugState | null;
  selectMicDevice?: (pref: Partial<MicDevicePreference>) => Promise<void> | void;
  callHushingState?: () => CallHushingState | null;
  expressiveTtsStatus?: () => ExpressiveGpuTtsStatus | null;
}

export function registerVoiceHardwareIpc(deps: VoiceHardwareIpcDeps): void {
  const { config, assertSettingsWindow, settingsView } = deps;

  ipcMain.handle(
    "settings:pair-device",
    (event): { code: string; expiresAt: number; pairingUri: string; qrMatrix: QrMatrix } => {
      assertSettingsWindow(event);
      const station = deps.reach()?.station;
      if (!station?.running) throw new Error("Switch the station on first.");
      const pairing = station.beginPairing();
      const address =
        station.addresses()[0] ?? `https://127.0.0.1:${config.value.devices.stationPort}`;
      const fingerprint = station.fingerprint() ?? "";
      const pairingUri = buildPairingUri({
        address,
        fingerprint,
        code: pairing.code,
      });
      return {
        ...pairing,
        pairingUri,
        qrMatrix: encodeQrMatrix(pairingUri),
      };
    },
  );

  ipcMain.handle(
    "settings:pin-mission",
    async (event, id: unknown): Promise<SettingsView> => {
      assertSettingsWindow(event);
      const board = deps.board?.();
      if (!board) return settingsView();
      if (id === null) {
        await board.unpinFromDevices();
      } else if (typeof id === "string" && /^m-[a-f0-9]{6}$/.test(id.trim())) {
        await board.pinToDevices(id.trim());
      } else {
        throw new Error("Give a valid mission id to pin.");
      }
      return settingsView();
    },
  );

  ipcMain.handle("settings:forget-device", async (event, id: unknown): Promise<SettingsView> => {
    assertSettingsWindow(event);
    if (typeof id === "string") await deps.reach()?.station?.forget(id.slice(0, 80));
    return settingsView();
  });

  ipcMain.handle(
    "settings:set-station-account",
    async (
      event,
      given: unknown,
    ): Promise<{ ok: true; view: SettingsView } | { ok: false; why: string }> => {
      assertSettingsWindow(event);
      const parsed = StationAccountSchema.safeParse(given);
      if (!parsed.success) return { ok: false, why: "That name or password is too long." };
      const username = parsed.data.username.trim();
      const { password } = parsed.data;
      const problem = whyNotThese(username, password);
      if (problem) return { ok: false, why: problem };
      try {
        const station = deps.reach()?.station;
        if (station) await station.setAccount(username, password);
        else {
          await deps.rereadStationAccount();
          const atRest = deps.getStationAccountAtRest();
          if (!atRest) {
            return {
              ok: false,
              why: "Her data is locked, so the name and password cannot be saved yet.",
            };
          }
          await atRest.set(username, password);
        }
        await deps.rereadStationAccount();
      } catch (error) {
        const why = error instanceof Error ? error.message : "";
        return {
          ok: false,
          why: why && !why.includes(password) ? why : "The name and password could not be saved.",
        };
      }
      deps.clearResetAsked();
      return { ok: true, view: settingsView() };
    },
  );

  ipcMain.handle("settings:dismiss-reset", (event): SettingsView => {
    assertSettingsWindow(event);
    deps.clearResetAsked();
    return settingsView();
  });

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.micHotplugState,
    (event): MicHotplugState | null => {
      assertSettingsWindow(event);
      return deps.micHotplugState?.() ?? null;
    },
  );

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.micDevicePreference,
    async (event, raw?: unknown): Promise<{ ok: boolean }> => {
      assertSettingsWindow(event);
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const pref: Partial<MicDevicePreference> = {};
      if (typeof rec["preferredDeviceId"] === "string") {
        pref.preferredDeviceId = rec["preferredDeviceId"].trim().slice(0, 200);
      }
      if (typeof rec["preferredLabel"] === "string") {
        pref.preferredLabel = rec["preferredLabel"].trim().slice(0, 200);
      }
      if (typeof rec["preferredGroupId"] === "string") {
        pref.preferredGroupId = rec["preferredGroupId"].trim().slice(0, 200);
      }
      if (typeof rec["autoRebind"] === "boolean") {
        pref.autoRebind = rec["autoRebind"];
      }
      await deps.selectMicDevice?.(pref);
      return { ok: true };
    },
  );

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.callHushingState,
    (event): CallHushingState | null => {
      assertSettingsWindow(event);
      return deps.callHushingState?.() ?? null;
    },
  );

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.expressiveTtsStatus,
    (event): ExpressiveGpuTtsStatus | null => {
      assertSettingsWindow(event);
      return deps.expressiveTtsStatus?.() ?? null;
    },
  );
}
