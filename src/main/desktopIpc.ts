import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename } from "node:path";
import { clipboard, dialog, ipcMain, shell } from "electron";
import {
  AI_REPORT_CATEGORIES,
  buildAiOutputReport,
  buildGithubReportIssueUrl,
  saveAiOutputReport,
  type AiReportCategory,
} from "../core/aiReport.ts";
import { type Agenda, MAX_CALENDARS, readCalendar, whyNotThisCalendar } from "../core/agenda.ts";
import { historyBefore, type ConversationArchive } from "../core/archive.ts";
import type { Brain } from "../core/brain.ts";
import type { ConfigStore } from "../core/config.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import { classifyDroppedPath, deriveCalendarNameFromPath, inspectDroppedFile } from "../core/dropRouter.ts";
import { drawnSideOf, type StageDrawnSide } from "../shared/stageCrop.ts";
import type { ExclusionPolicy } from "../core/exclusionPolicy.ts";
import type { Initiative } from "../core/initiative.ts";
import type { QuarantinedReader } from "../core/quarantinedReader.ts";
import type { Sight } from "../core/sight.ts";
import { isLoopbackProbeUrl } from "../core/llamaHiddenStateProbe.ts";
import { canonical, isPrivatePath, type VisualCaptureSource } from "../core/riskRules.ts";
import type { MicHotplugState } from "../shared/nativeVoiceIpc.ts";
import type {
  AiReportResult,
  AppState,
  DropFilesResult,
  ForgotLastTurn,
  PastExchange,
  PermissionDecision,
  PickedMotionClip,
  StageNeuralAnimationTelemetry,
  StageNeuralFaceProvider,
  StageNeuralGestureProvider,
  WebcamPauseReason,
  WebcamPresenceState,
  WebcamPresenceStatus,
  WindowLayout,
} from "../shared/ipc.ts";
import { detectMotionClipFormat } from "../shared/avatarMotion.ts";
import { clampModelFraming } from "../shared/spatialStage.ts";
import {
  parseStageReachGeometry,
  parseStageUiOpenState,
  type StageAnchor,
  type StageReachGeometry,
  type StageUiOpenState,
} from "../shared/workPresence.ts";
import { registerApprovalPreviewIpc } from "./approvalPreviewIpc.ts";
import type { BrainDownloadDoor } from "./brainDownloadDoor.ts";
import type { VoiceController } from "./voiceControl.ts";
import { sanitizeExternalOpenUrl } from "./windowSecurity.ts";

/**
 * What her own desktop window may ask of the main process. Only messages coming from
 * the stage page's contents are accepted, channel by channel.
 */

export interface DesktopIpcDeps {
  config: ConfigStore;
  fromMainWindow(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean;
  appState(showNotice: boolean): AppState;
  sendPresence(): void;
  sendToWindow?(channel: string, payload?: unknown): void;
  isLocked?(): boolean;
  resetTyped(): void;
  noteTyped(): void;
  /** A message seems to be coming: her brain may be got ready for it. */
  messageComing?(): void;
  askBrainDownload?: BrainDownloadDoor;
  brain(): Brain | null;
  archive(): ConversationArchive | null;
  agenda?(): Agenda | null;
  sight?(): Sight | null;
  exclusionPolicy?(): ExclusionPolicy | null;
  quarantinedReader?(): QuarantinedReader | null;
  initiative?(): Initiative | null;
  onDropOutsideText?(): void;
  onDropVisualTaint?(event: {
    source: VisualCaptureSource;
    app?: string;
    title?: string;
    path?: string;
  }): void;
  onMicHotplugState?(state: MicHotplugState): void;
  /** Forgets the fast voice memory ("make that fifteen"): he has typed the brain a turn. */
  clearFastFollowUps?(): void;
  attachedClient?(): AttachedDaemonClient | null;
  workspaceDir?: string;
  privateDirs?: readonly string[];
  voice: VoiceController;
  interruptBrain(): void;
  resizeWindow(layout: WindowLayout, anchor?: StageAnchor, drawn?: StageDrawnSide): void;
  setClickThrough?(on: boolean): void;
  setSilhouettePassThrough?(passThrough: boolean): void;
  setQuietForOneHour?(active: boolean): Promise<void> | void;
  setHologramShaderEnabled?(enabled: boolean): Promise<void> | void;
  setLiveSubtitlesEnabled?(enabled: boolean): Promise<void> | void;
  clearContextTaint?(): Promise<{ cleared: boolean }>;
  startNewConversation?(): Promise<void>;
  setHandsOff?(off: boolean): Promise<void>;
  onWebcamStatus?(status: WebcamPresenceStatus): void;
  onNeuralTelemetry?(telemetry: StageNeuralAnimationTelemetry): void;
  coachAction?(action: "prev" | "next" | "stop"): Promise<void>;
  undoSnapshot?(snapshotId: string): Promise<{
    ok: boolean;
    restoredCount?: number;
    nothing?: boolean;
    message?: string;
  }>;
  revokeAllGrants?():
    | Promise<{ ok: boolean; revokedCount: number; activeCount: number; elapsedMs: number }>
    | { ok: boolean; revokedCount: number; activeCount: number; elapsedMs: number };
  triggerReflexHudEstop?(reason?: string): Promise<unknown>;
  missionAction?(action: "pause" | "resume" | "cancel", missionId: string): Promise<void>;
  /** Work presence: her hand is in place, her arm geometry, and what of her window is open. */
  onWorkPresenceReady?(targetId: string): void;
  onReachGeometry?(geometry: StageReachGeometry): void;
  onUiOpenState?(state: StageUiOpenState): void;
  openSettings(): void;
  importModel(): Promise<void>;
  importModelFile?(
    filePath: string,
  ): Promise<{ ok: true; files: number; name: string } | { ok: false; error: string }>;
  aiReportContext?(): {
    appVersion: string;
    reportsDir: string;
    brainLabel: string;
    inferenceScope: string;
    extraSecrets?: readonly string[];
    mcpEnvSecrets?: readonly string[];
    credentialSecrets?: readonly string[];
  };
}

/**
 * Single sanctioned `shell.openExternal` entrypoint for main-process IPC handlers.
 * Always validates `url` through `sanitizeExternalOpenUrl` (blocking non-HTTPS/HTTP,
 * credentials, loopback, link-local, and RFC-1918 targets) before invoking Electron.
 */
export async function openSanitizedExternalUrl(url: unknown): Promise<string | null> {
  const safeUrl = sanitizeExternalOpenUrl(url);
  if (!safeUrl) return null;
  await shell.openExternal(safeUrl);
  return safeUrl;
}

export function registerDesktopIpc(deps: DesktopIpcDeps): void {
  const { config, fromMainWindow } = deps;

  ipcMain.handle("app:ready", async (event): Promise<AppState> => {
    // The window has just loaded, and counts the messages it sends from nothing again.
    if (fromMainWindow(event)) deps.resetTyped();
    const showNotice = !config.value.noticeShown;
    if (showNotice) {
      // Failing to record this only means the notice shows again next time.
      await config
        .update({ noticeShown: true })
        .catch((error: unknown) => console.warn("[config]", error));
    }
    // The page is listening now: tell it what she is sensing, for its badges.
    setTimeout(deps.sendPresence, 0);
    return deps.appState(showNotice);
  });

  // Everything below is for her own window alone. No other page is given this bridge
  // today; the check keeps it so if another window is ever added.
  ipcMain.on("chat:send", (event, text: unknown) => {
    if (!fromMainWindow(event)) return;
    // Counted whatever it holds: the window counts every message it sends the same way.
    deps.noteTyped();
    if (typeof text !== "string") return;
    const bounded = text.slice(0, 20_000);
    const localBrain = deps.brain();
    if (localBrain) {
      // A preview is not his turn, so it leaves the memory. Attached, the daemon clears its own.
      if (deps.clearFastFollowUps && !localBrain.isDryRunMode()) deps.clearFastFollowUps();
      // The window draws the detail card under her reply (8B-3b).
      localBrain.send(bounded, { showsCards: true });
      return;
    }
    const remote = deps.attachedClient?.();
    if (remote) {
      void remote.sendChat({ text: bounded, showsCards: true }).catch((error: unknown) => {
        console.warn("[attached-daemon] chat.send failed:", error);
      });
    }
  });
  ipcMain.on("chat:soon", (event) => {
    if (!fromMainWindow(event)) return;
    deps.messageComing?.();
    deps.voice.messageComing();
  });
  ipcMain.handle("brain:go-on-with-download", async (event) => {
    if (!fromMainWindow(event) || !deps.askBrainDownload) throw new Error("Not allowed from here.");
    return deps.askBrainDownload("resume");
  });
  ipcMain.on("chat:interrupt", (event) => {
    if (!fromMainWindow(event)) return;
    deps.interruptBrain();
    deps.voice.stopSpeaking();
  });
  ipcMain.on("permission:answer", (event, id: unknown, decision: unknown) => {
    if (!fromMainWindow(event)) return;
    const valid: readonly unknown[] = ["allow", "allow-session", "deny"];
    if (typeof id === "string" && valid.includes(decision)) {
      const localBrain = deps.brain();
      if (localBrain) {
        localBrain.answerPermission(id, decision as PermissionDecision);
        return;
      }
      const remote = deps.attachedClient?.();
      if (remote) {
        void remote.answerPermission(id, decision as PermissionDecision).catch((error: unknown) => {
          console.warn("[attached-daemon] permission.answer failed:", error);
        });
      }
    }
  });
  registerApprovalPreviewIpc({
    assertMainWindow: (event) => {
      if (!fromMainWindow(event)) throw new Error("Not allowed from here.");
    },
    getBrain: () => deps.brain(),
    getAttachedClient: () => deps.attachedClient?.() ?? null,
    isHandsOff: () => config.value.handsOff === true,
    isLocked: () => deps.isLocked?.() === true,
    answerPermission: (id, decision) => {
      const localBrain = deps.brain();
      if (localBrain) {
        localBrain.answerPermission(id, decision);
        return;
      }
      const remote = deps.attachedClient?.();
      if (remote) {
        void remote.answerPermission(id, decision).catch((error: unknown) => {
          console.warn("[attached-daemon] permission.answer failed:", error);
        });
      }
    },
    sendToMainWindow: deps.sendToWindow,
  });

  ipcMain.on("voice:listen", (event, on: unknown) => {
    if (fromMainWindow(event) && typeof on === "boolean") deps.voice.setListening(on);
  });
  ipcMain.on("voice:audio", (event, payload: unknown) => {
    if (!fromMainWindow(event)) return;
    deps.voice.feedAudio(payload);
  });
  ipcMain.on("voice:speaking", (event, speaking: unknown) => {
    if (!fromMainWindow(event) || typeof speaking !== "boolean") return;
    deps.voice.setSpeakerPlaying(speaking);
  });
  ipcMain.on("voice:playback-ack", (event, raw: unknown) => {
    if (!fromMainWindow(event) || typeof raw !== "object" || raw === null) return;
    const rec = raw as Record<string, unknown>;
    const startedAtMs = rec["startedAtMs"];
    const durationMs = rec["durationMs"];
    if (
      typeof startedAtMs !== "number" ||
      !Number.isFinite(startedAtMs) ||
      typeof durationMs !== "number" ||
      !Number.isFinite(durationMs) ||
      durationMs < 0
    ) {
      return;
    }
    const chunkId =
      typeof rec["chunkId"] === "number" && Number.isFinite(rec["chunkId"])
        ? Math.trunc(rec["chunkId"])
        : undefined;
    const text = typeof rec["text"] === "string" ? rec["text"].slice(0, 500) : undefined;
    const phase =
      rec["phase"] === "scheduled" || rec["phase"] === "started" ? rec["phase"] : undefined;
    deps.voice.ackPlaybackStart({
      ...(chunkId !== undefined ? { chunkId } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(phase !== undefined ? { phase } : {}),
      startedAtMs,
      durationMs,
    });
  });
  ipcMain.on("voice:playback-stopped", (event, raw: unknown) => {
    if (!fromMainWindow(event) || typeof raw !== "object" || raw === null) return;
    const at = (raw as Record<string, unknown>)["at"];
    if (typeof at !== "number" || !Number.isFinite(at)) return;
    deps.voice.playbackStopped(at);
  });

  ipcMain.on("window:layout", (event, layout: unknown, anchor: unknown, drawn: unknown) => {
    if (!fromMainWindow(event)) return;
    if (layout === "compact" || layout === "balloon" || layout === "log") {
      // RB45: the corner her window keeps; anything but exactly "top" is the usual bottom.
      deps.resizeWindow(layout, anchor === "top" ? "top" : "bottom", drawnSideOf(drawn));
    }
  });
  // The conversation log: the latest exchanges of earlier sessions, when those are kept.
  type Past = PastExchange[] | Promise<PastExchange[]>;
  ipcMain.handle("chat:history", (event, asked: unknown, until: unknown): Past => {
    if (!fromMainWindow(event) || !config.value.keepConversations) return [];
    const count = Number.isInteger(asked) ? Math.min(Math.max(Number(asked), 1), 200) : 40;
    const before = historyBefore(until);
    const archive = deps.archive();
    if (archive) {
      return archive.latest(count, before).map(({ at, said, reply }) => ({ at, said, reply }));
    }
    const remote = deps.attachedClient?.();
    if (remote) {
      return remote.chatHistory(count, before).catch(() => []);
    }
    return [];
  });
  ipcMain.on("clipboard:copy", (event, text: unknown) => {
    if (fromMainWindow(event) && typeof text === "string") {
      clipboard.writeText(text.slice(0, 200_000));
    }
  });
  ipcMain.on("ui:open-settings", (event) => {
    if (fromMainWindow(event)) deps.openSettings();
  });
  ipcMain.on("model:import", (event) => {
    if (fromMainWindow(event)) void deps.importModel();
  });
  ipcMain.on("link:open", (event, url: unknown) => {
    if (!fromMainWindow(event)) return;
    const safeUrl = sanitizeExternalOpenUrl(url);
    if (safeUrl) void shell.openExternal(safeUrl);
  });
  ipcMain.on("model:error", (event, message: unknown) => {
    if (!fromMainWindow(event)) return;
    // Only the start is kept: a page must not be able to fill the log.
    console.error(
      "[model] the window could not show the model:",
      typeof message === "string" ? message.slice(0, 2000) : "(no message)",
    );
  });
  ipcMain.on("stage:save-framing", (event, modelHash: unknown, rawFraming: unknown) => {
    if (!fromMainWindow(event)) return;
    if (typeof modelHash !== "string" || !/^[a-f0-9]{8,64}$/.test(modelHash)) return;
    const framing = clampModelFraming(
      typeof rawFraming === "object" && rawFraming !== null
        ? (rawFraming as Record<string, unknown>)
        : {},
    );
    const next = { ...config.value.avatarFraming, [modelHash]: framing };
    const entries = Object.entries(next);
    const trimmed = entries.length > 64 ? Object.fromEntries(entries.slice(-64)) : next;
    void config.update({ avatarFraming: trimmed }).catch((error: unknown) => console.warn("[config]", error));
  });
  ipcMain.on("stage:save-magnetic-chat", (event, rawState: unknown) => {
    if (!fromMainWindow(event)) return;
    if (rawState === null) {
      void config.update({ magneticChat: null }).catch((error: unknown) => console.warn("[config]", error));
      return;
    }
    if (typeof rawState !== "object" || Array.isArray(rawState)) return;
    const rec = rawState as Record<string, unknown>;
    const mode = rec["mode"];
    const rawEdge = rec["snappedEdge"];
    const rawCorner = rec["cornerAlign"];
    const rawBounds = rec["drawerBounds"];
    if (
      rec["version"] !== 1 ||
      (mode !== "snapped" && mode !== "detached") ||
      (rawEdge !== null &&
        rawEdge !== "left" &&
        rawEdge !== "right" &&
        rawEdge !== "top" &&
        rawEdge !== "bottom") ||
      (rawCorner !== "start" && rawCorner !== "center" && rawCorner !== "end") ||
      typeof rec["offsetAlongEdge"] !== "number" ||
      !Number.isFinite(rec["offsetAlongEdge"]) ||
      typeof rawBounds !== "object" ||
      rawBounds === null ||
      Array.isArray(rawBounds)
    ) {
      return;
    }
    const b = rawBounds as Record<string, unknown>;
    if (
      typeof b["x"] !== "number" ||
      !Number.isFinite(b["x"]) ||
      typeof b["y"] !== "number" ||
      !Number.isFinite(b["y"]) ||
      typeof b["width"] !== "number" ||
      !Number.isFinite(b["width"]) ||
      b["width"] <= 0 ||
      typeof b["height"] !== "number" ||
      !Number.isFinite(b["height"]) ||
      b["height"] <= 0
    ) {
      return;
    }
    const displayId =
      typeof rec["displayId"] === "string" && rec["displayId"].trim().length > 0
        ? rec["displayId"].trim().slice(0, 64)
        : null;
    void config
      .update({
        magneticChat: {
          version: 1,
          mode,
          snappedEdge: mode === "snapped" ? rawEdge : null,
          cornerAlign: rawCorner,
          offsetAlongEdge: Math.round(rec["offsetAlongEdge"]),
          drawerBounds: {
            x: Math.round(b["x"]),
            y: Math.round(b["y"]),
            width: Math.round(b["width"]),
            height: Math.round(b["height"]),
          },
          displayId,
        },
      })
      .catch((error: unknown) => console.warn("[config]", error));
  });
  ipcMain.on("initiative:reaction", (event, kind: unknown, rawMeta: unknown) => {
    if (!fromMainWindow(event)) return;
    if (kind !== "quick-dismiss" && kind !== "undo" && kind !== "reply") return;
    const meta =
      typeof rawMeta === "object" && rawMeta !== null ? (rawMeta as Record<string, unknown>) : {};
    const delayMs =
      typeof meta["delayMs"] === "number" && Number.isFinite(meta["delayMs"])
        ? meta["delayMs"]
        : undefined;
    const init = deps.initiative?.();
    if (init) {
      if (kind === "quick-dismiss") init.recordQuickDismiss({ ...(delayMs !== undefined ? { delayMs } : {}) });
      else if (kind === "undo") init.recordUndoReaction({ ...(delayMs !== undefined ? { delayMs } : {}) });
      else init.recordReplyReaction({ ...(delayMs !== undefined ? { delayMs } : {}) });
      return;
    }
    const remote = deps.attachedClient?.();
    if (remote) {
      const rpcMethod =
        kind === "quick-dismiss"
          ? "initiative.recordQuickDismiss"
          : kind === "undo"
            ? "initiative.recordUndoReaction"
            : "initiative.recordReplyReaction";
      void remote.call(rpcMethod, delayMs !== undefined ? { delayMs } : {}).catch(() => undefined);
    }
  });
  ipcMain.on("voice:mic-hotplug-state", (event, raw: unknown) => {
    if (!fromMainWindow(event) || typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
    deps.onMicHotplugState?.(raw as MicHotplugState);
  });
  ipcMain.handle("stage:pick-motion", async (event): Promise<PickedMotionClip> => {
    if (!fromMainWindow(event)) throw new Error("Not allowed from here.");
    const picked = await dialog.showOpenDialog({
      title: "Play Avatar Motion Clip (.vrma or .vmd)",
      properties: ["openFile"],
      filters: [{ name: "Avatar Animations (.vrma, .vmd)", extensions: ["vrma", "vmd"] }],
    });
    const filePath = picked.filePaths[0];
    if (picked.canceled || !filePath) return { ok: false, canceled: true };
    try {
      const info = await stat(filePath);
      if (info.size > 24 * 1024 * 1024) {
        return { ok: false, canceled: false, error: "Animation file exceeds the 24 MB safety limit." };
      }
      const raw = await readFile(filePath);
      const name = basename(filePath);
      const format = detectMotionClipFormat(raw, name);
      if (format === "unknown") {
        return {
          ok: false,
          canceled: false,
          error: "File is not a valid VRMA (.vrma) or MMD (.vmd) motion clip.",
        };
      }
      return {
        ok: true,
        canceled: false,
        name,
        format,
        bytesBase64: raw.toString("base64"),
      };
    } catch (error) {
      return {
        ok: false,
        canceled: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
  ipcMain.on("window:click-through", (event, on: unknown) => {
    if (!fromMainWindow(event) || typeof on !== "boolean") return;
    deps.setClickThrough?.(on);
  });
  ipcMain.on("window:silhouette-pass-through", (event, passThrough: unknown) => {
    if (!fromMainWindow(event) || typeof passThrough !== "boolean") return;
    deps.setSilhouettePassThrough?.(passThrough);
  });
  ipcMain.on("stage:quiet-1h", (event, active: unknown) => {
    if (!fromMainWindow(event) || typeof active !== "boolean") return;
    void Promise.resolve(deps.setQuietForOneHour?.(active)).catch((error: unknown) =>
      console.warn("[stage] quiet-1h update failed:", error),
    );
  });
  ipcMain.on("stage:set-hologram-shader", (event, enabled: unknown) => {
    if (!fromMainWindow(event) || typeof enabled !== "boolean") return;
    void Promise.resolve(deps.setHologramShaderEnabled?.(enabled)).catch((error: unknown) =>
      console.warn("[stage] hologram-shader update failed:", error),
    );
  });
  ipcMain.on("stage:set-live-subtitles", (event, enabled: unknown) => {
    if (!fromMainWindow(event) || typeof enabled !== "boolean") return;
    void Promise.resolve(deps.setLiveSubtitlesEnabled?.(enabled)).catch((error: unknown) =>
      console.warn("[stage] live-subtitles update failed:", error),
    );
  });
  // Work presence: geometry and booleans only; anything that does not parse is dropped.
  ipcMain.on("stage:work-presence-ready", (event, raw: unknown) => {
    if (!fromMainWindow(event) || typeof raw !== "object" || raw === null) return;
    const { targetId } = raw as { targetId?: unknown };
    if (typeof targetId !== "string" || targetId.length === 0 || targetId.length > 64) return;
    deps.onWorkPresenceReady?.(targetId);
  });
  ipcMain.on("stage:reach-geometry", (event, raw: unknown) => {
    if (!fromMainWindow(event)) return;
    const geometry = parseStageReachGeometry(raw);
    if (geometry) deps.onReachGeometry?.(geometry);
  });
  ipcMain.on("stage:ui-open-state", (event, raw: unknown) => {
    if (!fromMainWindow(event)) return;
    const state = parseStageUiOpenState(raw);
    if (state) deps.onUiOpenState?.(state);
  });
  ipcMain.handle("chat:clear-context-taint", async (event): Promise<{ cleared: boolean }> => {
    if (!fromMainWindow(event)) throw new Error("Not allowed from here.");
    if (deps.clearContextTaint) {
      return deps.clearContextTaint();
    }
    const localBrain = deps.brain();
    if (localBrain) {
      const res = await localBrain.clearContextTaintWithExcision();
      return { cleared: res.cleared };
    }
    const remote = deps.attachedClient?.();
    if (remote) {
      const res = await remote
        .call<{ cleared?: boolean }>("chat.clearContextTaint")
        .catch(() => ({ cleared: false }));
      return { cleared: res?.cleared === true };
    }
    return { cleared: false };
  });
  ipcMain.handle("chat:new", async (event): Promise<void> => {
    if (!fromMainWindow(event)) throw new Error("Not allowed from here.");
    await deps.startNewConversation?.();
  });
  ipcMain.on("hands:off", (event, off: unknown) => {
    if (!fromMainWindow(event) || typeof off !== "boolean") return;
    void deps.setHandsOff?.(off).catch((error: unknown) => console.error(error));
  });
  ipcMain.on("stage:webcam-status", (event, raw: unknown) => {
    if (!fromMainWindow(event) || typeof raw !== "object" || raw === null) return;
    const rec = raw as Record<string, unknown>;
    const validStates: readonly WebcamPresenceState[] = [
      "off",
      "starting",
      "active",
      "paused",
      "unavailable",
      "denied",
      "error",
    ];
    const validReasons: readonly Exclude<WebcamPauseReason, null>[] = [
      "hidden",
      "game-mode",
      "hands-off",
      "screen-locked",
    ];
    const state = validStates.includes(rec["state"] as WebcamPresenceState)
      ? (rec["state"] as WebcamPresenceState)
      : "off";
    const pauseReason = validReasons.includes(rec["pauseReason"] as Exclude<WebcamPauseReason, null>)
      ? (rec["pauseReason"] as Exclude<WebcamPauseReason, null>)
      : null;
    const rawDetail = typeof rec["detail"] === "string" ? rec["detail"] : "";
    const detail = rawDetail.replace(/[\r\n\t]+/g, " ").trim().slice(0, 240);
    deps.onWebcamStatus?.({
      enabled: rec["enabled"] === true,
      state,
      detail,
      present: rec["present"] === true,
      pauseReason,
    });
  });
  ipcMain.on("stage:neural-telemetry", (event, raw: unknown) => {
    if (!fromMainWindow(event) || typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return;
    }
    const rec = raw as Record<string, unknown>;
    const validFace: readonly StageNeuralFaceProvider[] = [
      "heuristic-zero-vram",
      "audio-dsp-arkit52",
      "loopback-neural",
      "onnx-local",
    ];
    const validGesture: readonly StageNeuralGestureProvider[] = [
      "heuristic-zero-vram",
      "prosody-smplx-stream",
      "loopback-neural",
      "onnx-local",
    ];
    const faceProvider = validFace.includes(rec["faceProvider"] as StageNeuralFaceProvider)
      ? (rec["faceProvider"] as StageNeuralFaceProvider)
      : "heuristic-zero-vram";
    const gestureProvider = validGesture.includes(
      rec["gestureProvider"] as StageNeuralGestureProvider,
    )
      ? (rec["gestureProvider"] as StageNeuralGestureProvider)
      : "heuristic-zero-vram";
    const gpuVramGb =
      typeof rec["gpuVramGb"] === "number" &&
      Number.isFinite(rec["gpuVramGb"]) &&
      rec["gpuVramGb"] >= 0
        ? Math.min(1024, Number(rec["gpuVramGb"].toFixed(1)))
        : 0;
    const gpuFreeVramGb =
      typeof rec["gpuFreeVramGb"] === "number" &&
      Number.isFinite(rec["gpuFreeVramGb"]) &&
      rec["gpuFreeVramGb"] >= 0
        ? Math.min(1024, Number(rec["gpuFreeVramGb"].toFixed(1)))
        : null;
    const gpuName =
      typeof rec["gpuName"] === "string" && rec["gpuName"].trim().length > 0
        ? rec["gpuName"].replace(/[\r\n\t]+/g, " ").trim().slice(0, 120)
        : null;
    const reason =
      typeof rec["reason"] === "string"
        ? rec["reason"].replace(/[\r\n\t]+/g, " ").trim().slice(0, 240)
        : "";
    const faceFramesProcessed =
      typeof rec["faceFramesProcessed"] === "number" &&
      Number.isFinite(rec["faceFramesProcessed"]) &&
      rec["faceFramesProcessed"] >= 0
        ? Math.trunc(rec["faceFramesProcessed"])
        : 0;
    const gestureFramesProcessed =
      typeof rec["gestureFramesProcessed"] === "number" &&
      Number.isFinite(rec["gestureFramesProcessed"]) &&
      rec["gestureFramesProcessed"] >= 0
        ? Math.trunc(rec["gestureFramesProcessed"])
        : 0;
    const rawA2f =
      typeof rec["audio2faceEndpoint"] === "string" ? rec["audio2faceEndpoint"].trim().slice(0, 300) : "";
    const rawGlsm =
      typeof rec["gestureLsmEndpoint"] === "string" ? rec["gestureLsmEndpoint"].trim().slice(0, 300) : "";
    const audio2faceEndpoint = rawA2f && isLoopbackProbeUrl(rawA2f) ? rawA2f : "";
    const gestureLsmEndpoint = rawGlsm && isLoopbackProbeUrl(rawGlsm) ? rawGlsm : "";
    const updatedAtMs =
      typeof rec["updatedAtMs"] === "number" &&
      Number.isFinite(rec["updatedAtMs"]) &&
      rec["updatedAtMs"] > 0
        ? Math.trunc(rec["updatedAtMs"])
        : Date.now();
    deps.onNeuralTelemetry?.({
      enabled: rec["enabled"] === true,
      gpuVramGb,
      gpuFreeVramGb,
      gpuName,
      eligible: rec["eligible"] === true,
      reason,
      faceProvider,
      faceFramesProcessed,
      gestureProvider,
      gestureFramesProcessed,
      audio2faceEndpoint,
      gestureLsmEndpoint,
      updatedAtMs,
    });
  });

  ipcMain.handle(
    "stage:neural-loopback-infer",
    async (
      event,
      kind: unknown,
      bodyJson: unknown,
    ): Promise<{ ok: boolean; status: number; bodyJson: string }> => {
      if (!fromMainWindow(event)) {
        throw new Error("Not allowed from here.");
      }
      if (config.value.handsOff === true || config.value.stage.neuralFaceGesture !== true) {
        return { ok: false, status: 403, bodyJson: "" };
      }
      if (kind !== "audio2face" && kind !== "gesturelsm") {
        return { ok: false, status: 400, bodyJson: "" };
      }
      if (kind === "gesturelsm" && config.value.stage.byoGestureBeat2Ack !== true) {
        return { ok: false, status: 403, bodyJson: "" };
      }
      if (typeof bodyJson !== "string" || bodyJson.length === 0 || bodyJson.length > 128 * 1024) {
        return { ok: false, status: 413, bodyJson: "" };
      }
      const targetUrl =
        kind === "audio2face"
          ? config.value.stage.audio2faceEndpoint.trim()
          : config.value.stage.gestureLsmEndpoint.trim();
      if (!targetUrl || !isLoopbackProbeUrl(targetUrl)) {
        return { ok: false, status: 400, bodyJson: "" };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1_500);
      try {
        const res = await globalThis.fetch(targetUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: bodyJson,
          redirect: "error",
          signal: controller.signal,
        });
        const text = (await res.text()).slice(0, 64 * 1024);
        return { ok: res.ok, status: res.status, bodyJson: text };
      } catch {
        return { ok: false, status: 502, bodyJson: "" };
      } finally {
        clearTimeout(timer);
      }
    },
  );
  ipcMain.on("coach:action", (event, action: unknown) => {
    if (!fromMainWindow(event)) return;
    if (action === "prev" || action === "next" || action === "stop") {
      void Promise.resolve(deps.coachAction?.(action)).catch((error: unknown) =>
        console.warn("[coach] action failed:", error),
      );
    }
  });
  let forgetInFlight = false;
  ipcMain.handle(
    "chat:forget-last",
    async (event): Promise<ForgotLastTurn> => {
      if (!fromMainWindow(event)) throw new Error("Not allowed from here.");
      if (forgetInFlight) {
        throw new Error("Already forgetting the last turn.");
      }
      forgetInFlight = true;
      try {
        const localBrain = deps.brain();
        if (localBrain) {
          return await localBrain.forgetLastTurn();
        }
        const remote = deps.attachedClient?.();
        if (remote) {
          return await remote.forgetLastTurn();
        }
        return {
          removed: false,
          userText: null,
          forgottenMemories: 0,
        };
      } finally {
        forgetInFlight = false;
        deps.voice.forgetReply();
      }
    },
  );
  ipcMain.handle("ai:report-output", async (event, raw: unknown): Promise<AiReportResult> => {
    if (!fromMainWindow(event)) throw new Error("Not allowed from here.");
    if (forgetInFlight) {
      return { ok: false, error: "Cannot save a report while forgetting a turn." };
    }
    const ctx = deps.aiReportContext?.();
    if (!ctx) return { ok: false, error: "AI report context is not configured." };
    const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    const rawCat = typeof rec["category"] === "string" ? rec["category"] : "other";
    const category: AiReportCategory = (AI_REPORT_CATEGORIES as readonly string[]).includes(rawCat)
      ? (rawCat as AiReportCategory)
      : "other";
    const note = typeof rec["note"] === "string" ? rec["note"] : "";
    const includeExcerpt = rec["includeExcerpt"] === true;
    const replyExcerpt = typeof rec["replyExcerpt"] === "string" ? rec["replyExcerpt"] : undefined;
    const userPromptExcerpt =
      typeof rec["userPromptExcerpt"] === "string" ? rec["userPromptExcerpt"] : undefined;
    try {
      const report = buildAiOutputReport({
        category,
        note,
        includeExcerpt,
        replyExcerpt,
        userPromptExcerpt,
        appVersion: ctx.appVersion,
        brainLabel: ctx.brainLabel,
        inferenceScope: ctx.inferenceScope,
        extraSecrets: ctx.extraSecrets,
        mcpEnvSecrets: ctx.mcpEnvSecrets,
        credentialSecrets: ctx.credentialSecrets,
      });
      const filePath = await saveAiOutputReport(ctx.reportsDir, report);
      const issueUrl = buildGithubReportIssueUrl(report);
      try {
        shell.showItemInFolder(filePath);
      } catch {
        // Headless or sandboxed environments may lack a file manager portal.
      }
      return { ok: true, filePath, issueUrl };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
  ipcMain.handle("files:drop", async (event, rawPaths: unknown): Promise<DropFilesResult> => {
    if (!fromMainWindow(event)) throw new Error("Not allowed from here.");
    const result: DropFilesResult = {
      avatarsLoaded: [],
      attachments: [],
      calendarAdded: [],
      notes: [],
    };
    if (!Array.isArray(rawPaths)) return result;
    const paths = rawPaths.filter((p): p is string => typeof p === "string" && p.length > 0).slice(0, 8);
    const policyCtx = {
      workspace: deps.workspaceDir ?? process.cwd(),
      home: homedir(),
      privateDirs: deps.privateDirs,
    };

    for (const rawPath of paths) {
      const preKind = classifyDroppedPath(rawPath);
      if (preKind === "image" || preKind === "document") {
        const inspected = await inspectDroppedFile(rawPath, {
          sight: deps.sight?.() ?? undefined,
          exclusionPolicy: deps.exclusionPolicy?.() ?? undefined,
          quarantinedReader: deps.quarantinedReader?.() ?? undefined,
          policyContext: policyCtx,
          onOutsideText: deps.onDropOutsideText,
          onVisualTaint: deps.onDropVisualTaint,
        });
        if (inspected.ok && inspected.attachment) {
          result.attachments.push(inspected.attachment);
        } else if (inspected.blocked) {
          result.notes.push(inspected.reason ?? inspected.summary);
        } else {
          if (inspected.attachment) result.attachments.push(inspected.attachment);
          if (inspected.reason) result.notes.push(inspected.reason);
        }
        continue;
      }

      let resolved: string;
      try {
        resolved = await canonical(rawPath);
      } catch {
        result.notes.push(`Skipped unreadable path: ${basename(rawPath)}`);
        continue;
      }
      const fileInfo = await stat(resolved).catch(() => null);
      if (!fileInfo?.isFile()) {
        result.notes.push(`Skipped "${basename(resolved)}" (not a regular file).`);
        continue;
      }
      if (isPrivatePath(resolved, policyCtx)) {
        result.notes.push(`Blocked private file "${basename(resolved)}".`);
        continue;
      }

      const kind = classifyDroppedPath(resolved);
      if (kind === "avatar") {
        if (deps.importModelFile) {
          const imported = await deps.importModelFile(resolved);
          if (imported.ok) result.avatarsLoaded.push(imported.name);
          else result.notes.push(`Could not load "${basename(resolved)}": ${imported.error}`);
        } else {
          result.notes.push("Avatar import handler unavailable.");
        }
      } else if (kind === "document" || kind === "image") {
        const inspected = await inspectDroppedFile(resolved, {
          sight: deps.sight?.() ?? undefined,
          exclusionPolicy: deps.exclusionPolicy?.() ?? undefined,
          quarantinedReader: deps.quarantinedReader?.() ?? undefined,
          policyContext: policyCtx,
          onOutsideText: deps.onDropOutsideText,
          onVisualTaint: deps.onDropVisualTaint,
        });
        if (inspected.ok && inspected.attachment) {
          result.attachments.push(inspected.attachment);
        } else if (inspected.blocked) {
          result.notes.push(inspected.reason ?? inspected.summary);
        } else {
          if (inspected.attachment) result.attachments.push(inspected.attachment);
          if (inspected.reason) result.notes.push(inspected.reason);
        }
      } else if (kind === "calendar") {
        const invalid = whyNotThisCalendar(resolved);
        if (invalid) {
          result.notes.push(invalid);
          continue;
        }
        const calendars = config.value.agenda.calendars;
        if (calendars.some((c) => c.source === resolved)) {
          result.notes.push(`"${basename(resolved)}" is already in Astra's agenda.`);
          continue;
        }
        if (calendars.length >= MAX_CALENDARS) {
          result.notes.push("Calendar limit reached (max 12). Remove one in Settings first.");
          continue;
        }
        let summaryDetail = `File: ${resolved}`;
        try {
          const rawIcs = await readFile(resolved, "utf8");
          const parsed = readCalendar(rawIcs);
          summaryDetail = `${parsed.events.length} event(s) found.\nFile: ${resolved}`;
        } catch {
          // Still allow confirm dialog if readable by agenda later, or warn cleanly
        }
        const baseName = deriveCalendarNameFromPath(resolved);
        let candidateName = baseName;
        let suffix = 2;
        while (calendars.some((c) => c.name.toLowerCase() === candidateName.toLowerCase())) {
          candidateName = `${baseName.slice(0, 35)} ${suffix}`;
          suffix += 1;
        }
        const { response } = await dialog.showMessageBox({
          type: "question",
          buttons: ["Add to Agenda", "Cancel"],
          defaultId: 0,
          cancelId: 1,
          title: "Add calendar to Astra's agenda?",
          message: `Add "${candidateName}" to Astra Navi's read-only agenda?`,
          detail: summaryDetail,
          noLink: true,
        });
        if (response === 0) {
          await config.update({
            agenda: {
              ...config.value.agenda,
              calendars: [...calendars, { name: candidateName, source: resolved }],
            },
          });
          deps.agenda?.()?.forgetWhatWasRead();
          deps.sendPresence();
          result.calendarAdded.push(candidateName);
        }
      } else {
        result.notes.push(
          `Attached path for "${basename(resolved)}" (unknown type — mention what to do with it).`,
        );
        result.attachments.push({ kind: "document", path: resolved, name: basename(resolved) });
      }
    }
    return result;
  });

  ipcMain.handle(
    "stage:undo-snapshot",
    async (
      event,
      raw: unknown,
    ): Promise<{ ok: boolean; restoredCount?: number; nothing?: boolean; message?: string }> => {
      if (!fromMainWindow(event)) return { ok: false, message: "Not allowed from here." };
      const obj =
        typeof raw === "object" && raw !== null && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const snapshotId =
        typeof obj["snapshotId"] === "string" ? obj["snapshotId"].trim().slice(0, 120) : "";
      if (!snapshotId) return { ok: false, message: "Missing snapshot id." };
      if (!deps.undoSnapshot) return { ok: false, message: "Snapshot undo unavailable." };
      return deps.undoSnapshot(snapshotId);
    },
  );

  ipcMain.handle(
    "stage:mission-action",
    async (event, raw: unknown): Promise<void> => {
      if (!fromMainWindow(event)) return;
      const obj =
        typeof raw === "object" && raw !== null && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const action = obj["action"];
      const missionId =
        typeof obj["missionId"] === "string" ? obj["missionId"].trim().slice(0, 120) : "";
      if (
        (action !== "pause" && action !== "resume" && action !== "cancel") ||
        !missionId
      ) {
        return;
      }
      await deps.missionAction?.(action, missionId);
    },
  );

  ipcMain.handle(
    "stage:revoke-all-grants",
    async (
      event,
    ): Promise<{ ok: boolean; revokedCount: number; activeCount: number; elapsedMs: number }> => {
      if (!fromMainWindow(event)) {
        return { ok: false, revokedCount: 0, activeCount: 0, elapsedMs: 0 };
      }
      if (!deps.revokeAllGrants) {
        return { ok: true, revokedCount: 0, activeCount: 0, elapsedMs: 0 };
      }
      return deps.revokeAllGrants();
    },
  );

  // Stage HUD fail-safe Emergency Reflex E-Stop: strictly gated to the main companion window
  // via `fromMainWindow(event)` and intentionally permitted even while the encrypted vault is locked.
  ipcMain.handle("reflex:hud-estop", async (event, rawReason?: unknown): Promise<unknown> => {
    if (!fromMainWindow(event)) {
      return {
        ok: false,
        code: "UNTRUSTED_WINDOW",
        message: "Refused reflex HUD E-Stop from non-companion window.",
      };
    }
    const safeReason =
      typeof rawReason === "string" && rawReason.trim().length > 0
        ? rawReason.trim().slice(0, 120)
        : "stage_hud_reflex_estop";
    if (!deps.triggerReflexHudEstop) {
      return {
        ok: true,
        code: "REFLEX_ESTOP_ENGAGED",
        message: "Stage HUD fail-safe reflex E-Stop acknowledged.",
      };
    }
    return deps.triggerReflexHudEstop(safeReason);
  });
}
