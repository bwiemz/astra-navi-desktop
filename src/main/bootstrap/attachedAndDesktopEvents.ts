import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { globalShortcut, screen, type BaseWindow } from "electron";
import type { ConfigStore } from "../../core/config.ts";
import type { KeyUnavailableError } from "../../core/encryptedStore.ts";
import { autoStartIdeBridge, type IdeBridgeServer } from "../../core/ideBridge.ts";
import { dataDir, workspaceDir } from "../../core/paths.ts";
import type { TurnTrace } from "../../core/trace.ts";
import type { AttachedDaemonClient } from "../../daemon/attachedClient.ts";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import { BRAIN_DOWNLOAD_EVENT, type ModelDownloadStatusView } from "../../shared/brainDownload.ts";
import type { CustomBrainDownloadProgressView } from "../../shared/customBrainIpc.ts";
import type {
  AppState,
  StageNeuralAnimationTelemetry,
  WebcamPauseReason,
  WebcamPresenceStatus,
} from "../../shared/ipc.ts";
import { NATIVE_VOICE_IPC_CHANNELS, type MicHotplugState } from "../../shared/nativeVoiceIpc.ts";
import { undoWords } from "../../shared/undoWords.ts";
import type { StageReachGeometry, StageUiOpenState } from "../../shared/workPresence.ts";
import type { DesktopIpcDeps } from "../desktopIpc.ts";
import { TAINT_LINEAGE_EVENT_CHANNEL } from "../approvalPreviewIpc.ts";
import type { LiveSubtitlesController } from "../liveSubtitles.ts";
import type { SettingsController } from "../settingsIpc.ts";
import type { UpdateInhibitorKind } from "../signedUpdater.ts";
import { markKeyBindings, registerShortcuts, type TheseTwoDesktop } from "../theseTwoDesktop.ts";
import { forwardedCuePlayer, type VoiceController, type VoiceControllerDeps } from "../voiceControl.ts";
import type { WindowPerchController } from "../windowPerching.ts";
import type { WorkPresenceController } from "../workPresence.ts";
import {
  sanitizeMainPeripheralCue,
  sanitizeMainSharedAttentionGaze,
  type MainStageEmbodimentConfig,
} from "./stageRuntimeHelpers.ts";

export function applyDesktopHotkeys(deps: {
  config: ConfigStore;
  voice: VoiceController;
  theseTwo: TheseTwoDesktop;
  getMainWindow: () => BaseWindow | null;
  sendToWindow: (channel: string, payload?: unknown) => void;
  showWindow: (focusInput: boolean) => void;
  getClickThrough: () => boolean;
  setClickThrough: (on: boolean) => void;
}): { failed: string[] } {
  globalShortcut.unregisterAll();
  const bindings: [string, () => void][] = [
    [
      deps.config.value.hotkeys.pushToTalk.trim(),
      () => {
        const next = !deps.voice.listening();
        const win = deps.getMainWindow();
        if (win && !win.isVisible()) win.showInactive();
        deps.sendToWindow("ui:listen", next);
      },
    ],
    [
      deps.config.value.hotkeys.summonHide.trim(),
      () => {
        const win = deps.getMainWindow();
        if (win && win.isVisible() && win.isFocused()) {
          win.hide();
        } else {
          deps.showWindow(true);
        }
      },
    ],
    [
      deps.config.value.hotkeys.clickThrough.trim(),
      () => {
        deps.setClickThrough(!deps.getClickThrough());
      },
    ],
    ...markKeyBindings(deps.config.value.hotkeys, deps.theseTwo),
  ];
  return registerShortcuts(bindings, globalShortcut);
}

export function buildVoiceAuxCallbacks(deps: {
  config: ConfigStore;
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  isScreenLocked: () => boolean;
  getMainWindow: () => BaseWindow | null;
  getWindowPerchController: () => WindowPerchController | null;
  getVoice: () => VoiceController;
  syncUpdaterInhibitor: (kind: UpdateInhibitorKind, active: boolean, detail?: string) => void;
  sendToWindow: (channel: string, ...args: unknown[]) => void;
}): Pick<
  VoiceControllerDeps,
  | "onSpokenSend"
  | "onSpatialCaptured"
  | "stopAttachedTask"
  | "sendToWindow"
  | "onCallHushingChange"
  | "onControlCommandReceipt"
> {
  return {
    onSpokenSend: (text, opts) => {
      const remote = deps.getAttachedClient();
      if (!remote) return;
      if (!deps.config.value.handsOff && !deps.isScreenLocked()) {
        try {
          const pt = screen.getCursorScreenPoint();
          void remote.call("spatial.updateCursor", { x: pt.x, y: pt.y }).catch(() => undefined);
        } catch {
          // Headless display may not expose cursor coordinates.
        }
      }
      void remote
        .sendChat(
          {
            text,
            spoken: opts.spoken,
            ...(opts.dryRun ? { dryRun: true } : {}),
            ...(opts.vocalTone ? { vocalTone: opts.vocalTone } : {}),
            ...(opts.vocalToneConfidence !== undefined
              ? { vocalToneConfidence: opts.vocalToneConfidence }
              : {}),
            ...(opts.overReadOut ? { overReadOut: true } : {}),
            ...(opts.heardRaw !== undefined ? { heardRaw: opts.heardRaw } : {}),
            showsCards: true,
          },
          forwardedCuePlayer(
            () => deps.isScreenLocked(),
            (cue) => deps.getVoice().sendVoice(cue),
          ),
        )
        .catch((error: unknown) => {
          console.warn("[attached-daemon] spoken chat.send failed:", error);
        });
    },
    onSpatialCaptured: (ctx) => {
      if (!ctx || deps.config.value.handsOff || deps.isScreenLocked()) return;
      const win = deps.getMainWindow();
      const stageBounds =
        deps.getWindowPerchController()?.getLiveStageBounds() ??
        (win && !win.isDestroyed() ? win.getBounds() : null);
      if (!stageBounds) return;
      const binder = deps.getDaemon()?.getSpatialBinder();
      if (!binder) return;
      const gazeSignal = binder.toGeometryOnlyGazeSignal(ctx, stageBounds);
      if (gazeSignal.targetKind !== "none") {
        deps.sendToWindow("stage:shared-attention-gaze", gazeSignal);
      }
    },
    stopAttachedTask: (actionCtx) => {
      const remote = deps.getAttachedClient();
      if (!remote) return Promise.reject(new Error("Not attached to her daemon."));
      return remote.actMissionInbox(
        { action: "stop" },
        actionCtx.source ? { source: actionCtx.source } : {},
      );
    },
    sendToWindow: (channel, ...args) => {
      if (channel === "voice:event" && args[0] && typeof args[0] === "object") {
        const ev = args[0] as { type?: string; state?: string };
        if (ev.type === "state") {
          deps.syncUpdaterInhibitor("voice-session", ev.state !== "off", ev.state);
        }
      }
      deps.sendToWindow(channel, ...args);
    },
    onCallHushingChange: (_sig, state) => {
      deps.syncUpdaterInhibitor("call-hushing", Boolean(state?.active), state?.appName ?? undefined);
      if (state) deps.sendToWindow(NATIVE_VOICE_IPC_CHANNELS.callHushingState, state);
    },
    onControlCommandReceipt: (receipt) => {
      const telemetry = deps.getDaemon()?.getInterruptionTelemetry();
      if (!telemetry) return;
      if (receipt.command === "silence_voice") {
        void telemetry.recordReaction({ reaction: "silenced" }).catch(() => undefined);
      } else if (receipt.command === "cancel_task") {
        void telemetry.recordReaction({ reaction: "cancelled" }).catch(() => undefined);
      }
    },
  };
}

export function handleAttachedAuxEvent(
  ev: { event: string; params: unknown },
  deps: {
    config: ConfigStore;
    isScreenLocked: () => boolean;
    getLatestContextTainted: () => boolean;
    setLatestContextTainted: (tainted: boolean) => void;
    sendToWindow: (channel: string, payload?: unknown) => void;
    sendPresence: () => void;
    settings: SettingsController;
    readStageEmbodimentConfig: (overrides?: {
      oculesicsGaze?: boolean;
      neuralFaceGesture?: boolean;
      audio2FaceEndpointUrl?: string;
      gestureEndpointUrl?: string;
    }) => MainStageEmbodimentConfig;
    getLiveSubtitlesController: () => LiveSubtitlesController | null;
    voice: VoiceController;
    repairChanged: (change: unknown) => void;
    /** A task or a question about one changed: the Workbench reads them again. */
    workChanged: () => void;
    noteBrainDownload: (now: ModelDownloadStatusView) => void;
    refreshAttachedSnapshots: () => Promise<void>;
  },
): void {
  if (ev.event === "chat:context-taint" && ev.params && typeof ev.params === "object") {
    const p = ev.params as { tainted?: unknown; lineage?: unknown };
    const tainted = p.tainted === true;
    if (tainted !== deps.getLatestContextTainted()) {
      deps.setLatestContextTainted(tainted);
      deps.sendToWindow("chat:context-taint", tainted);
      deps.sendPresence();
    }
    if (p.lineage && typeof p.lineage === "object") {
      deps.sendToWindow(TAINT_LINEAGE_EVENT_CHANNEL, p.lineage);
    }
  } else if (
    ev.event === "models:custom:progress" &&
    ev.params &&
    typeof ev.params === "object"
  ) {
    deps.settings.sendCustomBrainDownloadProgress(ev.params as CustomBrainDownloadProgressView);
  } else if (ev.event === BRAIN_DOWNLOAD_EVENT && ev.params && typeof ev.params === "object") {
    deps.noteBrainDownload(ev.params as ModelDownloadStatusView);
  } else if (ev.event === "stage:reaction" && ev.params && typeof ev.params === "object") {
    deps.sendToWindow("stage:reaction", ev.params);
  } else if (ev.event === "proactivity:peripheral-cue") {
    if (!deps.config.value.handsOff && !deps.isScreenLocked()) {
      const clean = sanitizeMainPeripheralCue(ev.params);
      if (clean) deps.sendToWindow("stage:peripheral-cue", clean);
    }
  } else if (ev.event === "shared-attention:gaze") {
    if (deps.config.value.handsOff || deps.isScreenLocked()) {
      deps.sendToWindow("stage:shared-attention-gaze", null);
    } else {
      deps.sendToWindow("stage:shared-attention-gaze", sanitizeMainSharedAttentionGaze(ev.params));
    }
  } else if (ev.event === "stage:embodiment-config" && ev.params && typeof ev.params === "object") {
    const rec = ev.params as Record<string, unknown>;
    deps.sendToWindow(
      "stage:embodiment-config",
      deps.readStageEmbodimentConfig({
        oculesicsGaze: rec["oculesicsGaze"] !== false,
        neuralFaceGesture: rec["neuralFaceGesture"] === true,
        ...(typeof rec["audio2FaceEndpointUrl"] === "string"
          ? { audio2FaceEndpointUrl: rec["audio2FaceEndpointUrl"] }
          : {}),
        ...(typeof rec["gestureEndpointUrl"] === "string"
          ? { gestureEndpointUrl: rec["gestureEndpointUrl"] }
          : {}),
      }),
    );
  } else if (ev.event === "voice:muteChanged") {
    const p = ev.params as { mic?: unknown; voice?: unknown } | undefined;
    const next: { mic?: boolean; voice?: boolean } = {};
    if (typeof p?.mic === "boolean") {
      next.mic = p.mic;
      deps.getLiveSubtitlesController()?.setMicMuted(p.mic);
    }
    if (typeof p?.voice === "boolean") next.voice = p.voice;
    deps.voice.setMuted(next);
  } else if (ev.event === "chat:forgotten") {
    deps.sendToWindow("chat:forgotten");
  } else if (ev.event === "work:changed") {
    deps.workChanged();
  } else if (ev.event === "repair:changed") {
    deps.repairChanged(ev.params);
  } else if (
    ev.event === "presence:changed" ||
    ev.event === "mission:changed" ||
    ev.event === "approval:offered" ||
    ev.event === "approval:withdrawn" ||
    ev.event === "approval:answered" ||
    ev.event === "config:changed" ||
    ev.event === "offline:state"
  ) {
    void deps.refreshAttachedSnapshots();
  }
}

export function wireEmbeddedDaemonRuntimeCallbacks(deps: {
  daemon: AstraDaemon;
  config: ConfigStore;
  settings: SettingsController;
  voice: VoiceController;
  isScreenLocked: () => boolean;
  isFullscreenGameActive: () => boolean;
  isAvatarStudioStageYielded: () => boolean;
  setStageYieldLowPower: (on: boolean) => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
  appState: (showNotice: boolean) => AppState;
  syncDesktopCursorGazeTimer: () => void;
  refreshPluginSandboxTelemetry: () => void;
}): (() => void) | null {
  const { daemon, config, settings, voice } = deps;
  const unsubscribeGrants =
    daemon.getSafetyHandle()?.grantStore.onStateChange((ev) => {
      deps.sendToWindow("stage:grants-changed", {
        activeCount: ev.activeCount,
        ...(ev.reason ? { reason: ev.reason } : {}),
      });
    }) ?? null;
  daemon.onSyncStateChange(() => settings.sendSyncStatus());
  voice.attachCallHushingMonitor(daemon.getCallHushingMonitor());
  daemon.getResourceGovernor()?.setStageYieldCallbacks({
    onStageYield: (req) => {
      deps.setStageYieldLowPower(true);
      deps.sendToWindow("stage:yield-2d", { yield: true });
      deps.sendToWindow("app:state", deps.appState(false));
      deps.syncDesktopCursorGazeTimer();
      return {
        yielded: true,
        mode: req.mode,
        // Renderer yield currently hides the WebGL canvas and clears caches without
        // a cross-process GPU VRAM measurement; never fabricate 512 MiB freed.
        freedVramBytes: 0,
      };
    },
    onStageRestore: () => {
      deps.setStageYieldLowPower(false);
      if (
        !deps.isAvatarStudioStageYielded() &&
        !(deps.isFullscreenGameActive() && config.value.yieldToGames)
      ) {
        deps.sendToWindow("stage:yield-2d", { yield: false });
      }
      deps.sendToWindow("app:state", deps.appState(false));
      deps.syncDesktopCursorGazeTimer();
    },
  });
  daemon.getSpatialBinder()?.setCursorProvider(() => {
    if (config.value.handsOff || deps.isScreenLocked()) return null;
    try {
      const pt = screen.getCursorScreenPoint();
      return { x: pt.x, y: pt.y };
    } catch {
      return null;
    }
  });
  deps.refreshPluginSandboxTelemetry();
  return unsubscribeGrants;
}

export function buildDesktopIpcExtraHandlers(deps: {
  config: ConfigStore;
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  isAttachedMode: () => boolean;
  getLockedEncryptionError: () => KeyUnavailableError | null;
  isFullscreenGameActive: () => boolean;
  isCameraPipelineEnabled: () => boolean;
  currentWebcamPauseReason: () => WebcamPauseReason;
  syncMainWebcamStatus: () => void;
  setWebcamStatus: (status: WebcamPresenceStatus) => void;
  setLatestNeuralTelemetry: (telemetry: StageNeuralAnimationTelemetry) => void;
  getStageNeuralAnimationStatus: () => StageNeuralAnimationTelemetry;
  setLatestContextTainted: (tainted: boolean) => void;
  setLatestMicHotplugState: (state: MicHotplugState) => void;
  setLatestReachGeometry: (geometry: StageReachGeometry) => void;
  setLatestUiOpenState: (state: StageUiOpenState) => void;
  getWorkPresence: () => WorkPresenceController | null;
  syncLiveSubtitles: () => void;
  setLiveSubtitlesEnabled: (on: boolean) => Promise<void>;
  grantKillSwitchRevokeNow: (reason: string) => {
    revokedCount: number;
    activeCount: number;
    elapsedMs: number;
  };
  settings: SettingsController;
  appState: (showNotice: boolean) => AppState;
  sendToWindow: (channel: string, payload?: unknown) => void;
  sendPresence: () => void;
}): Pick<
  DesktopIpcDeps,
  | "onDropOutsideText"
  | "onDropVisualTaint"
  | "onMicHotplugState"
  | "setHologramShaderEnabled"
  | "setLiveSubtitlesEnabled"
  | "onWebcamStatus"
  | "onNeuralTelemetry"
  | "coachAction"
  | "undoSnapshot"
  | "revokeAllGrants"
  | "missionAction"
  | "onWorkPresenceReady"
  | "onReachGeometry"
  | "onUiOpenState"
> {
  const { config, settings } = deps;
  return {
    onDropOutsideText: () => {
      const brain = deps.getDaemon()?.getBrain();
      brain?.noteDroppedOutsideText();
      deps.setLatestContextTainted(true);
      deps.sendToWindow("chat:context-taint", true);
      if (brain) deps.sendToWindow(TAINT_LINEAGE_EVENT_CHANNEL, brain.getTaintLineageSnapshot());
      deps.sendPresence();
    },
    onDropVisualTaint: (ev) => {
      const brain = deps.getDaemon()?.getBrain();
      brain?.noteDroppedVisualTaint(ev);
      deps.setLatestContextTainted(true);
      deps.sendToWindow("chat:context-taint", true);
      if (brain) deps.sendToWindow(TAINT_LINEAGE_EVENT_CHANNEL, brain.getTaintLineageSnapshot());
      deps.sendPresence();
    },
    onMicHotplugState: (state) => {
      deps.setLatestMicHotplugState(state);
    },
    setHologramShaderEnabled: async (enabled) => {
      if (deps.getLockedEncryptionError()) {
        deps.sendToWindow("app:state", deps.appState(false));
        return;
      }
      await config.update({ hologramShader: enabled });
      deps.sendToWindow("stage:hologram-shader", { enabled });
      deps.sendToWindow("app:state", deps.appState(false));
      deps.sendPresence();
    },
    setLiveSubtitlesEnabled: async (enabled) => {
      if (deps.getLockedEncryptionError()) {
        deps.sendToWindow("app:state", deps.appState(false));
        return;
      }
      if (enabled && (config.value.handsOff || deps.isFullscreenGameActive())) {
        deps.syncLiveSubtitles();
        deps.sendToWindow("app:state", deps.appState(false));
        deps.sendPresence();
        return;
      }
      await deps.setLiveSubtitlesEnabled(enabled);
    },
    onWebcamStatus: (status) => {
      if (!deps.isCameraPipelineEnabled()) {
        deps.syncMainWebcamStatus();
        return;
      }
      const pauseReason = deps.currentWebcamPauseReason();
      if (pauseReason !== null && status.state !== "paused") {
        deps.syncMainWebcamStatus();
        return;
      }
      const next: WebcamPresenceStatus = {
        ...status,
        enabled: true,
        pauseReason,
      };
      deps.setWebcamStatus(next);
      settings.sendWebcamStatus(next);
    },
    onNeuralTelemetry: (telemetry) => {
      deps.setLatestNeuralTelemetry(telemetry);
      settings.sendNeuralAnimationStatus(deps.getStageNeuralAnimationStatus());
    },
    coachAction: async (action) => {
      const coach = deps.getDaemon()?.getGuidedCoach();
      if (coach) {
        if (action === "prev") await coach.prevStep();
        else if (action === "next") await coach.nextStep();
        else if (action === "stop") await coach.stop();
        return;
      }
      const attachedClient = deps.getAttachedClient();
      if (attachedClient) {
        await attachedClient.coachAction(action);
      }
    },
    undoSnapshot: async (snapshotId) => {
      const daemon = deps.getDaemon();
      const undoMgr =
        daemon?.getBrain()?.getSafetyServices().snapshotUndo ??
        daemon?.getSafetyHandle()?.snapshotUndo ??
        null;
      if (!undoMgr) return { ok: false, message: "Snapshot undo unavailable." };
      const res = await undoMgr.undo(snapshotId);
      return {
        ok: res.ok,
        restoredCount: res.restoredPaths.length + res.removedPaths.length,
        ...(res.unchanged ? { nothing: true } : {}),
        message: undoWords([res]),
      };
    },
    revokeAllGrants: async () => {
      const attachedClient = deps.getAttachedClient();
      if (deps.isAttachedMode() && attachedClient) {
        const res = (await attachedClient
          .call("safety.revokeAll", { reason: "stage-shield-click" })
          .catch(() => null)) as
          | { ok?: boolean; revokedCount?: number; activeCount?: number; elapsedMs?: number }
          | null;
        deps.sendToWindow("stage:grants-changed", { activeCount: 0, reason: "stage-shield-click" });
        return {
          ok: res?.ok !== false,
          revokedCount: typeof res?.revokedCount === "number" ? res.revokedCount : 0,
          activeCount: 0,
          elapsedMs: typeof res?.elapsedMs === "number" ? res.elapsedMs : 0,
        };
      }
      const res = deps.grantKillSwitchRevokeNow("stage-shield-click");
      return { ok: true, ...res };
    },
    missionAction: async (action, missionId) => {
      const board = deps.getDaemon()?.getMissionBoard();
      if (!board) return;
      if (action === "pause") await board.pause(missionId);
      else if (action === "resume") await board.resume(missionId);
      else if (action === "cancel") await board.cancel(missionId, { from: "pc" });
    },
    onWorkPresenceReady: (targetId) => deps.getWorkPresence()?.onStageReady(targetId),
    onReachGeometry: (geometry) => {
      deps.setLatestReachGeometry(geometry);
    },
    onUiOpenState: (state) => {
      deps.setLatestUiOpenState(state);
      deps.getWorkPresence()?.onUiOpenState(state);
    },
  };
}

export async function resolveOrStartMainIdeBridge(
  daemon: AstraDaemon | null,
  config: ConfigStore,
): Promise<{ ideBridge: IdeBridgeServer | null; ownedByMain: boolean }> {
  const daemonIdeBridge = daemon?.getIdeBridgeServer() ?? null;
  if (daemonIdeBridge) {
    return { ideBridge: daemonIdeBridge, ownedByMain: false };
  }
  const ideAuto = await autoStartIdeBridge({
    allowedWorkspaces: () => {
      const roots = [workspaceDir()];
      const daemonWs = daemon?.getEnvironment()?.workspace;
      if (daemonWs && !roots.includes(daemonWs)) roots.push(daemonWs);
      return roots;
    },
    remoteWorkspaceMap: () => config.value.ideBridge?.remoteWorkspaceMap ?? [],
    allowConnectedIdeWorkspaces: false,
  });
  if (ideAuto.ok) {
    return { ideBridge: ideAuto.server, ownedByMain: true };
  }
  console.warn("[ide-bridge] failed to start:", ideAuto.error);
  return { ideBridge: null, ownedByMain: false };
}

export async function seedDogfoodWorkbenchTraces(
  daemon: AstraDaemon,
  openMissionsTab: () => void,
): Promise<void> {
  try {
    const seedTraceFile = join(dataDir(), "dogfood-traces.json");
    if (existsSync(seedTraceFile)) {
      const parsed = JSON.parse(await readFile(seedTraceFile, "utf8")) as unknown;
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (entry && typeof entry === "object") daemon.traces.add(entry as TurnTrace);
        }
      }
    }
  } catch (error) {
    console.warn("[dogfood] could not load seeded traces:", error);
  }
  await daemon.getStandingOrders()?.start().catch(() => undefined);
  await daemon.getMissionBoard()?.load().catch(() => undefined);
  openMissionsTab();
}
