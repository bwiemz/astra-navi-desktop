import { join } from "node:path";
import { ipcMain } from "electron";
import type { Config, ConfigStore } from "../../core/config.ts";
import { SMART_TURN_V3_PIN } from "../../core/hubModelPins.ts";
import type { MissionBoard } from "../../core/missionPlan.ts";
import { dataDir as defaultDataDir, modelsDir } from "../../core/paths.ts";
import { resolveSmartTurnV3ModelPath } from "../../core/voice/smartTurnOnnx.ts";
import { OsSpeechVoice } from "../../core/voice/osSpeechVoice.ts";
import { ThinkerTalkerDuplexCoordinator } from "../../core/voice/thinkerTalkerDuplex.ts";
import { buildBrowserPairingUrl, buildPairingUri, encodeQrMatrix } from "../../core/qrCode.ts";
import type { Reach } from "../../core/reach.ts";
import { whyNotThese, type StationAccount } from "../../core/stationAccount.ts";
import {
  inspectPipeWireAecStatus,
  runLiveRoomCalibration,
  togglePipeWireAec,
} from "../../core/voice/aec3.ts";
import {
  normalizeSha256Pin,
  validateExpressiveGpuTtsEndpoint,
} from "../../core/voice/expressiveGpuTts.ts";
import {
  NATIVE_VOICE_IPC_CHANNELS,
  type CallHushingState,
  type ExpressiveGpuTtsMode,
  type ExpressiveGpuTtsStatus,
  type LiveRoomCalibrationView,
  type MicDevicePreference,
  type MicHotplugState,
  type PipeWireAecStatusView,
  type PipeWireAecToggleRequest,
  type SmartTurnConfigureRequest,
  type SmartTurnStatusView,
  type DuplexTaskResolveRequest,
  type DuplexTaskResolveResult,
  type DuplexVoiceConfigureRequest,
  type DuplexVoiceProbeResult,
  type DuplexVoiceStatusView,
  type VoiceStudioPackBuildRequest,
  type VoiceStudioPackResultView,
} from "../../shared/nativeVoiceIpc.ts";
import type {
  ExpressiveGpuTtsSettingsPatch,
  ExpressiveGpuTtsSettingsView,
  PairingView,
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
  /** Optional VO-5 PipeWire AEC status probe override. */
  inspectPipeWireAec?: () => Promise<PipeWireAecStatusView>;
  /** Optional VO-5 PipeWire AEC 1-click toggle override. */
  togglePipeWireAec?: (req: PipeWireAecToggleRequest) => Promise<PipeWireAecStatusView>;
  /** Optional VO-5 Live-Room AEC3 calibration runner override. */
  runLiveRoomCalibration?: () => Promise<LiveRoomCalibrationView> | LiveRoomCalibrationView;
  /** Optional VO-7 Voice Studio `.anpack` builder override. */
  buildVoiceStudioPack?: (req: VoiceStudioPackBuildRequest) => Promise<VoiceStudioPackResultView>;
  /** Optional VO-7 Voice Studio `.anpack` validator override. */
  validateVoiceStudioPack?: (packDir: string) => Promise<VoiceStudioPackResultView>;
  /** Optional Phase v7.0 live Smart Turn v3 ONNX status provider. */
  smartTurnStatus?: () => SmartTurnStatusView | null;
  /** Optional Phase v7.0 live Smart Turn v3 threshold / hold-nod configurator. */
  configureSmartTurn?: (
    patch: SmartTurnConfigureRequest,
  ) => Promise<SmartTurnStatusView> | SmartTurnStatusView;
  /** Optional Phase v8.1 live Thinker-Talker full-duplex status provider. */
  duplexVoiceStatus?: () => Promise<DuplexVoiceStatusView> | DuplexVoiceStatusView | null;
  /** Optional Phase v8.1 live Thinker-Talker full-duplex configurator. */
  configureDuplexVoice?: (
    patch: DuplexVoiceConfigureRequest,
  ) => Promise<DuplexVoiceStatusView> | DuplexVoiceStatusView;
  /** Optional Phase v8.1 live `/v1/audio/speech` endpoint probe provider. */
  probeDuplexSpeechEndpoint?: (endpointUrl?: string) => Promise<DuplexVoiceProbeResult>;
  /** Optional Phase v8.1 `Gander` `task_resolve` executor over `ShmemControlPlane`. */
  resolveDuplexTask?: (
    req: DuplexTaskResolveRequest,
  ) => Promise<DuplexTaskResolveResult> | DuplexTaskResolveResult;
  /** Optional sealed `dataDir` provider (refuses writing plaintext `.anpack` inside sealed `dataDir`). */
  dataDir?: () => string;
}

export function registerVoiceHardwareIpc(deps: VoiceHardwareIpcDeps): void {
  const { config, assertSettingsWindow, assertDataUnlocked, settingsView } = deps;

  ipcMain.handle(
    "settings:pair-device",
    (event): PairingView => {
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
      const browserUrl = buildBrowserPairingUrl({ address, code: pairing.code });
      return {
        ...pairing,
        pairingUri,
        qrMatrix: encodeQrMatrix(pairingUri),
        browserUrl,
        browserQrMatrix: encodeQrMatrix(browserUrl),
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

  ipcMain.handle("settings:end-device-talk", (event, id: unknown): SettingsView => {
    assertSettingsWindow(event);
    if (typeof id === "string") deps.reach()?.station?.endTalk(id.slice(0, 80));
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

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.pipewireAecStatus,
    async (event): Promise<PipeWireAecStatusView> => {
      assertSettingsWindow(event);
      if (deps.inspectPipeWireAec) return deps.inspectPipeWireAec();
      const res = await inspectPipeWireAecStatus();
      return {
        ok: res.ok,
        supported: res.supported,
        enabled: res.enabled,
        canonicalTrack: true,
        moduleId: res.moduleId,
        alreadyLoaded: res.alreadyLoaded,
        deduplicated: res.deduplicated,
        duplicateNativeAecDetected: res.duplicateNativeAecDetected,
        activeCount: res.activeEchoCancelModules.length,
        message: res.message,
      };
    },
  );

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.pipewireAecToggle,
    async (event, raw?: unknown): Promise<PipeWireAecStatusView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("toggling PipeWire echo cancellation");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const req: PipeWireAecToggleRequest = {
        enabled: rec["enabled"] === true,
        ...(typeof rec["nodeName"] === "string"
          ? { nodeName: rec["nodeName"].trim().slice(0, 64) }
          : {}),
        ...(typeof rec["captureTarget"] === "string"
          ? { captureTarget: rec["captureTarget"].trim().slice(0, 64) }
          : {}),
        ...(typeof rec["playbackTarget"] === "string"
          ? { playbackTarget: rec["playbackTarget"].trim().slice(0, 64) }
          : {}),
      };
      if (deps.togglePipeWireAec) return deps.togglePipeWireAec(req);
      const res = await togglePipeWireAec(req);
      return {
        ok: res.ok,
        supported: res.supported,
        enabled: res.enabled,
        canonicalTrack: true,
        moduleId: res.moduleId,
        alreadyLoaded: res.alreadyLoaded,
        deduplicated: res.deduplicated,
        duplicateNativeAecDetected: res.duplicateNativeAecDetected,
        activeCount: res.activeEchoCancelModules.length,
        message: res.message,
      };
    },
  );

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.liveRoomCalibrationRun,
    async (event): Promise<LiveRoomCalibrationView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("running live-room voice calibration");
      if (deps.runLiveRoomCalibration) {
        return deps.runLiveRoomCalibration();
      }
      return runLiveRoomCalibration({
        otherNames: config.value.voice.otherNames,
      });
    },
  );

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.voiceStudioPackValidate,
    async (event, raw?: unknown): Promise<VoiceStudioPackResultView> => {
      assertSettingsWindow(event);
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const packDir = typeof rec["packDir"] === "string" ? rec["packDir"].trim().slice(0, 400) : "";
      if (!packDir) {
        return {
          ok: false,
          packDir: "",
          packId: null,
          signed: false,
          filesWritten: [],
          violations: ["packDir is required to validate a Voice Studio .anpack."],
          message: "Provide a local Voice Studio .anpack folder path to validate.",
        };
      }
      if (deps.validateVoiceStudioPack) return deps.validateVoiceStudioPack(packDir);
      const { validateVoiceStudioAnpack } = await import("../../core/voice/voiceStudioPack.ts");
      const res = await validateVoiceStudioAnpack(packDir);
      return {
        ok: res.ok,
        packDir: res.packDir,
        packId: res.manifest?.id ?? null,
        signed: res.audit.signatureStatus === "verified",
        filesWritten: [],
        violations: res.violations,
        message: res.ok
          ? `Validated consent-gated Voice Studio .anpack "${res.manifest?.name ?? packDir}".`
          : `Voice Studio .anpack validation failed (${res.violations.length} violation(s)).`,
      };
    },
  );

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.voiceStudioPackBuild,
    async (event, raw?: unknown): Promise<VoiceStudioPackResultView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("building a Voice Studio .anpack");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const packDir = typeof rec["packDir"] === "string" ? rec["packDir"].trim().slice(0, 400) : "";
      const id = typeof rec["id"] === "string" ? rec["id"].trim().slice(0, 64) : "";
      const name = typeof rec["name"] === "string" ? rec["name"].trim().slice(0, 64) : "";
      const author = typeof rec["author"] === "string" ? rec["author"].trim().slice(0, 64) : "";
      const license =
        typeof rec["license"] === "string" && rec["license"].trim()
          ? rec["license"].trim().slice(0, 64)
          : "MIT";
      const targetEngine =
        rec["targetEngine"] === "kokoro-82m" ||
        rec["targetEngine"] === "qwen3-tts-0.6b" ||
        rec["targetEngine"] === "qwen3-tts-1.7b"
          ? rec["targetEngine"]
          : "pocket-tts";
      if (!packDir) {
        return {
          ok: false,
          packDir: "",
          packId: null,
          signed: false,
          filesWritten: [],
          violations: ["packDir is required."],
          message: "Specify a local folder path for the Voice Studio .anpack.",
        };
      }
      try {
        const {
          assertSafeVoiceStudioPackDir,
          assertValidSpeakerConsent,
          buildVoiceStudioAnpack,
        } = await import("../../core/voice/voiceStudioPack.ts");
        const sealedDataDir = deps.dataDir?.() ?? defaultDataDir();
        const safePackDir = await assertSafeVoiceStudioPackDir(packDir, sealedDataDir);
        const consent = assertValidSpeakerConsent(rec["consent"]);
        const req: VoiceStudioPackBuildRequest = {
          packDir: safePackDir,
          id,
          name,
          author,
          license,
          targetEngine,
          ...(typeof rec["description"] === "string"
            ? { description: rec["description"].trim().slice(0, 400) }
            : {}),
          ...(typeof rec["voiceDesignPrompt"] === "string"
            ? { voiceDesignPrompt: rec["voiceDesignPrompt"].trim().slice(0, 400) }
            : {}),
          ...(typeof rec["defaultSpeed"] === "number" && Number.isFinite(rec["defaultSpeed"])
            ? { defaultSpeed: rec["defaultSpeed"] }
            : {}),
          consent,
        };
        if (deps.buildVoiceStudioPack) return deps.buildVoiceStudioPack(req);
        const built = await buildVoiceStudioAnpack({
          packDir: req.packDir,
          id: req.id,
          name: req.name,
          author: req.author,
          license: req.license,
          description: req.description,
          targetEngine: req.targetEngine,
          defaultSpeed: req.defaultSpeed,
          voiceDesignPrompt: req.voiceDesignPrompt,
          consent,
          dataDir: sealedDataDir,
        });
        return {
          ok: true,
          packDir: built.packDir,
          packId: built.manifest.id,
          signed: built.signed,
          filesWritten: built.filesWritten,
          violations: [],
          message: `Built data-only Voice Studio .anpack "${built.manifest.name}" (${built.filesWritten.length} files).`,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          packDir,
          packId: id || null,
          signed: false,
          filesWritten: [],
          violations: [msg],
          message: msg,
        };
      }
    },
  );

  const fallbackSmartTurnStatus = (): SmartTurnStatusView => ({
    modelId: SMART_TURN_V3_PIN.hfRepo,
    revision: SMART_TURN_V3_PIN.hfRevision,
    spdxLicense: SMART_TURN_V3_PIN.spdxLicense,
    onnxOnDisk: resolveSmartTurnV3ModelPath({ cacheDir: join(modelsDir(), "speech") }) !== null,
    onnxSessionLoaded: false,
    activeSource: "prosody-lexical-fallback",
    p50CpuMs: null,
    p95CpuMs: null,
    lastInferenceMs: null,
    inferenceCount: 0,
    completeThreshold: config.value.voice.smartTurnThreshold ?? 0.65,
    hesitationThreshold: 0.4,
    holdNodEnabled: config.value.voice.smartTurnHoldNod !== false,
    holdNodTriggerMs: 600,
    holdEventsCount: 0,
    commitCount: 0,
    lastDecision: null,
    lastProbability: null,
  });

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.smartTurnStatus,
    (event): SmartTurnStatusView => {
      assertSettingsWindow(event);
      return deps.smartTurnStatus?.() ?? fallbackSmartTurnStatus();
    },
  );

  let smartTurnConfigQueue: Promise<unknown> = Promise.resolve();

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.smartTurnConfigure,
    async (event, raw?: unknown): Promise<SmartTurnStatusView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating Smart Turn v3 endpointing settings");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const patch: SmartTurnConfigureRequest = {};
      if (typeof rec["completeThreshold"] === "number" && Number.isFinite(rec["completeThreshold"])) {
        patch.completeThreshold = Number(
          Math.max(0.35, Math.min(0.95, rec["completeThreshold"])).toFixed(2),
        );
      }
      if (typeof rec["holdNodEnabled"] === "boolean") {
        patch.holdNodEnabled = rec["holdNodEnabled"];
      }
      const run = async (): Promise<SmartTurnStatusView> => {
        if (patch.completeThreshold !== undefined || patch.holdNodEnabled !== undefined) {
          await config.update({
            voice: {
              ...config.value.voice,
              ...(patch.completeThreshold !== undefined
                ? { smartTurnThreshold: patch.completeThreshold }
                : {}),
              ...(patch.holdNodEnabled !== undefined
                ? { smartTurnHoldNod: patch.holdNodEnabled }
                : {}),
            },
          });
        }
        if (deps.configureSmartTurn) {
          return deps.configureSmartTurn(patch);
        }
        return deps.smartTurnStatus?.() ?? fallbackSmartTurnStatus();
      };
      const next = smartTurnConfigQueue.then(run, run);
      smartTurnConfigQueue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  );

  // --- Phase v8.1 Track 1: Policy-Split Thinker-Talker Full-Duplex Voice ---
  const initialDuplex = config.value.voice.duplexVoice;
  let cachedFallbackOsVoice: OsSpeechVoice | null | undefined;
  const fallbackDuplex = new ThinkerTalkerDuplexCoordinator({
    enabled: initialDuplex?.enabled ?? true,
    bargeIn: initialDuplex?.bargeIn !== false,
    speechEndpointUrl: initialDuplex?.speechEndpointUrl ?? "",
    hibikiMimiByoOptIn: initialDuplex?.hibikiMimiByoOptIn === true,
    noisyRoomAutoFallback: initialDuplex?.noisyRoomAutoFallback !== false,
    preferredTalkerMode: initialDuplex?.preferredTalkerMode ?? "auto",
    getVoiceBackend: () => {
      if (cachedFallbackOsVoice === undefined) {
        cachedFallbackOsVoice = OsSpeechVoice.detect();
      }
      return cachedFallbackOsVoice;
    },
  });

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.duplexVoiceStatus,
    async (event): Promise<DuplexVoiceStatusView> => {
      assertSettingsWindow(event);
      const live = await deps.duplexVoiceStatus?.();
      return live ?? fallbackDuplex.getStatus();
    },
  );

  let duplexConfigQueue: Promise<unknown> = Promise.resolve();

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.duplexVoiceConfigure,
    async (event, raw?: unknown): Promise<DuplexVoiceStatusView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating Full-Duplex Thinker-Talker Voice settings");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const patch: DuplexVoiceConfigureRequest = {};
      if (typeof rec["enabled"] === "boolean") patch.enabled = rec["enabled"];
      if (typeof rec["bargeIn"] === "boolean") patch.bargeIn = rec["bargeIn"];
      if (typeof rec["speechEndpointUrl"] === "string") {
        patch.speechEndpointUrl = rec["speechEndpointUrl"].trim().slice(0, 240);
      }
      if (typeof rec["hibikiMimiByoOptIn"] === "boolean") {
        patch.hibikiMimiByoOptIn = rec["hibikiMimiByoOptIn"];
      }
      if (typeof rec["noisyRoomAutoFallback"] === "boolean") {
        patch.noisyRoomAutoFallback = rec["noisyRoomAutoFallback"];
      }
      if (
        rec["preferredTalkerMode"] === "auto" ||
        rec["preferredTalkerMode"] === "http-audio-speech" ||
        rec["preferredTalkerMode"] === "apache2-pcm-cascade"
      ) {
        patch.preferredTalkerMode = rec["preferredTalkerMode"];
      }
      const run = async (): Promise<DuplexVoiceStatusView> => {
        fallbackDuplex.configure(patch);
        if (deps.configureDuplexVoice) {
          return deps.configureDuplexVoice(patch);
        }
        const cur = fallbackDuplex.getStatus();
        await config.update({
          voice: {
            ...config.value.voice,
            duplexVoice: {
              enabled: cur.enabled,
              bargeIn: cur.bargeInEnabled,
              speechEndpointUrl: cur.speechEndpointUrl,
              hibikiMimiByoOptIn: cur.hibikiMimiByoOptIn,
              noisyRoomAutoFallback: cur.noisyRoomAutoFallback,
              preferredTalkerMode: cur.preferredTalkerMode,
            },
          },
        });
        return cur;
      };
      const next = duplexConfigQueue.then(run, run);
      duplexConfigQueue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  );

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.duplexVoiceProbe,
    async (event, raw?: unknown): Promise<DuplexVoiceProbeResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("probing /v1/audio/speech endpoints");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const endpointUrl =
        typeof rec["endpointUrl"] === "string"
          ? rec["endpointUrl"].trim().slice(0, 240)
          : undefined;
      if (deps.probeDuplexSpeechEndpoint) {
        return deps.probeDuplexSpeechEndpoint(endpointUrl);
      }
      return fallbackDuplex.probeSpeechEndpoint(endpointUrl);
    },
  );

  ipcMain.handle(
    NATIVE_VOICE_IPC_CHANNELS.duplexVoiceTaskResolve,
    async (event, raw?: unknown): Promise<DuplexTaskResolveResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("resolving active Full-Duplex voice tasks");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const rawAction = rec["action"];
      const action =
        rawAction === "cancel" || rawAction === "supersede" || rawAction === "keep_reflex"
          ? rawAction
          : "keep_reflex";
      const req: DuplexTaskResolveRequest = {
        action,
        ...(typeof rec["reason"] === "string"
          ? { reason: rec["reason"].trim().slice(0, 160) }
          : {}),
        ...(typeof rec["supersedeReflex"] === "boolean"
          ? { supersedeReflex: rec["supersedeReflex"] }
          : {}),
      };
      if (deps.resolveDuplexTask) {
        return deps.resolveDuplexTask(req);
      }
      return fallbackDuplex.resolveTask(req);
    },
  );
}
