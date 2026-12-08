import { ipcMain } from "electron";
import type { Config, ConfigStore } from "../../core/config.ts";
import type { MissionBoard } from "../../core/missionPlan.ts";
import { buildPairingUri, encodeQrMatrix, type QrMatrix } from "../../core/qrCode.ts";
import type { Reach } from "../../core/reach.ts";
import { whyNotThese, type StationAccount } from "../../core/stationAccount.ts";
import {
  normalizeSha256Pin,
  validateExpressiveGpuTtsEndpoint,
} from "../../core/voice/expressiveGpuTts.ts";
import {
  NATIVE_VOICE_IPC_CHANNELS,
  type CallHushingState,
  type ExpressiveGpuTtsMode,
  type ExpressiveGpuTtsStatus,
  type MicDevicePreference,
  type MicHotplugState,
} from "../../shared/nativeVoiceIpc.ts";
import type {
  ExpressiveGpuTtsSettingsPatch,
  ExpressiveGpuTtsSettingsView,
  SettingsView,
} from "../../shared/settings.ts";
import { StationAccountSchema } from "../settingsSchema.ts";

type ExpressiveGpuTtsStoredConfig = NonNullable<Config["voice"]["expressiveGpuTts"]>;

const DEFAULT_EXPRESSIVE_STORED: ExpressiveGpuTtsStoredConfig = {
  enabled: false,
  userConsented: false,
  mode: "off",
  engine: "qwen3-tts",
  provider: "qwen3-tts",
  endpointUrl: "",
  model: "qwen3-tts-0.6b",
  voice: "astra",
  sampleRate: 24_000,
  responseFormat: "pcm_s16le",
  pinnedCertSha256: "",
  timeoutMs: 12_000,
  minVramGb: 16,
  minFreeVramGb: 2.0,
  allowBelow16GbOverride: false,
  authToken: "",
};

function normalizeExpressiveMode(
  raw: ExpressiveGpuTtsSettingsPatch["mode"] | undefined,
  fallback: ExpressiveGpuTtsMode,
): ExpressiveGpuTtsMode {
  if (raw === undefined) return fallback;
  if (raw === "local_gpu") return "local-gpu";
  if (raw === "pinned_lan_https") return "lan-pinned";
  return raw;
}

function originOfUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

export function buildExpressiveGpuTtsSettingsView(
  raw?: Partial<ExpressiveGpuTtsStoredConfig>,
): ExpressiveGpuTtsSettingsView {
  return {
    enabled: Boolean(raw?.enabled),
    userConsented: Boolean(raw?.userConsented),
    mode: raw?.mode ?? "off",
    engine: raw?.engine ?? "qwen3-tts",
    endpointUrl: raw?.endpointUrl ?? "",
    pinnedCertSha256: raw?.pinnedCertSha256 ?? "",
    hasAuthToken: typeof raw?.authToken === "string" && raw.authToken.trim().length > 0,
  };
}

export function applyExpressiveGpuTtsPatch(
  rawCurrent: Config["voice"]["expressiveGpuTts"],
  patch: ExpressiveGpuTtsSettingsPatch,
): ExpressiveGpuTtsStoredConfig {
  const current: ExpressiveGpuTtsStoredConfig = {
    ...DEFAULT_EXPRESSIVE_STORED,
    ...rawCurrent,
  };
  const nextMode = normalizeExpressiveMode(patch.mode, current.mode);
  const nextEngine = patch.engine ?? current.engine;
  const nextConsent = patch.userConsented ?? current.userConsented;
  const nextEndpointUrl =
    patch.endpointUrl !== undefined ? patch.endpointUrl.trim() : current.endpointUrl;
  const nextPin =
    patch.pinnedCertSha256 !== undefined
      ? normalizeSha256Pin(patch.pinnedCertSha256)
      : normalizeSha256Pin(current.pinnedCertSha256);
  const nextEnabled =
    nextMode === "off" ? false : patch.enabled !== undefined ? patch.enabled : true;

  if (nextMode !== "off") {
    if (nextEnabled && !nextConsent) {
      throw new Error(
        "Explicit R-2 user consent is required before enabling Expressive GPU Voice.",
      );
    }
    const validation = validateExpressiveGpuTtsEndpoint({
      mode: nextMode,
      endpointUrl: nextEndpointUrl,
      pinnedCertSha256: nextPin,
      endpointPath: current.endpointPath,
    });
    if (!validation.ok) {
      throw new Error(
        validation.error ?? "Expressive GPU Voice endpoint configuration is invalid.",
      );
    }
  }

  const prevOrigin = originOfUrl(current.endpointUrl);
  const nextOrigin = originOfUrl(nextEndpointUrl);
  const originChanged =
    prevOrigin !== null && nextOrigin !== null && prevOrigin !== nextOrigin;

  let nextAuthToken = current.authToken ?? "";
  if (patch.clearAuthToken === true) {
    nextAuthToken = "";
  } else if (typeof patch.authToken === "string" && patch.authToken.trim().length > 0) {
    nextAuthToken = patch.authToken.trim();
  } else if (originChanged) {
    nextAuthToken = "";
  }

  return {
    ...current,
    enabled: nextEnabled,
    userConsented: nextConsent,
    mode: nextMode,
    engine: nextEngine,
    endpointUrl: nextEndpointUrl,
    pinnedCertSha256: nextPin,
    authToken: nextAuthToken,
  };
}

export interface VoiceHardwareIpcDeps {
  config: ConfigStore;
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked: (actionLabel: string) => void;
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
  const { config, assertSettingsWindow, assertDataUnlocked, settingsView } = deps;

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
      assertDataUnlocked("updating microphone preference");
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
