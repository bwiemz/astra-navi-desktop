import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { ModelDownloadStatusView } from "../shared/brainDownload.ts";
import type {
  ActiveWindowDirection,
  AiReportResult,
  AiReportSubmission,
  AichanBridge,
  AppState,
  AvatarReactionEvent,
  BrainEvent,
  CoachOverlayStepState,
  CustomBrainDebugTelemetry,
  DropFilesResult,
  ForgotLastTurn,
  IdeCanOpenAnswer,
  IdeOpenAnswer,
  LiveSubtitlesTelemetry,
  MagneticChatStatePayload,
  ModelFraming,
  PastExchange,
  PerchTelemetry,
  PeripheralCueSignal,
  PickedMotionClip,
  PluginSandboxPlatformSummary,
  Presence,
  SharedAttentionGazeSignal,
  SnapshotCapturedEvent,
  StageEmbodimentConfig,
  StageNeuralAnimationTelemetry,
  StagePresenceEnums,
  StoryDraftAnswer,
  StorySaveResult,
  TacticalOfficerStatus,
  VoiceEvent,
  VoicePlaybackAck,
  WebcamPresenceStatus,
  WindowsAgentPlatformStatus,
} from "../shared/ipc.ts";
import type {
  CallHushingState,
  MicDevicePreference,
  MicHotplugState,
} from "../shared/nativeVoiceIpc.ts";
import type { StageCropState } from "../shared/stageCrop.ts";
import type {
  StageReachGeometry,
  StageUiOpenState,
  StageWorkPresence,
} from "../shared/workPresence.ts";
import type { ApprovalBudgetSnapshot } from "../core/riskRules.ts";
import type { TaintLineageSnapshot } from "../core/shadowIfc.ts";
import type {
  McpElicitationDecisionPayload,
  McpElicitationPendingPrompt,
  McpElicitationResolvedEvent,
  McpElicitationRespondResult,
} from "../shared/v6MountedIpc.ts";
import type {
  DeclassifyTargetOnceRequest,
  DeclassifyTargetOnceResult,
  SavedTaskActionPreviewInput,
  SavedTaskActionPreviewResult,
} from "../shared/v61IfcWebMcpIpc.ts";
import type {
  RealtimeReflexActionResult,
  ReflexHudOverlayPayload,
} from "../shared/v75RealtimeReflexIpc.ts";

const bridge: AichanBridge = {
  ready: () => ipcRenderer.invoke("app:ready") as Promise<AppState>,
  send: (text) => ipcRenderer.send("chat:send", text),
  messageComing: () => ipcRenderer.send("chat:soon"),
  goOnWithBrainDownload: () =>
    ipcRenderer.invoke("brain:go-on-with-download") as Promise<ModelDownloadStatusView>,
  interrupt: () => ipcRenderer.send("chat:interrupt"),
  answerPermission: (id, decision) => ipcRenderer.send("permission:answer", id, decision),
  setLayout: (layout, anchor, drawn) => ipcRenderer.send("window:layout", layout, anchor, drawn),
  history: (limit, before) =>
    ipcRenderer.invoke("chat:history", limit, before) as Promise<PastExchange[]>,
  copyText: (text) => ipcRenderer.send("clipboard:copy", text),
  openSettings: () => ipcRenderer.send("ui:open-settings"),
  importModel: () => ipcRenderer.send("model:import"),
  saveModelFraming: (modelHash: string, framing: ModelFraming) =>
    ipcRenderer.send("stage:save-framing", modelHash, framing),
  pickMotionClip: () => ipcRenderer.invoke("stage:pick-motion") as Promise<PickedMotionClip>,
  setClickThrough: (on: boolean) => ipcRenderer.send("window:click-through", on),
  setHandsOff: (off: boolean) => ipcRenderer.send("hands:off", off),
  handleDroppedFiles: (paths: string[]) =>
    ipcRenderer.invoke("files:drop", paths) as Promise<DropFilesResult>,
  forgetLastTurn: () => ipcRenderer.invoke("chat:forget-last") as Promise<ForgotLastTurn>,
  reportAiOutput: (input: AiReportSubmission) =>
    ipcRenderer.invoke("ai:report-output", input) as Promise<AiReportResult>,
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
  openLink: (url) => ipcRenderer.send("link:open", url),
  reportModelError: (message) => ipcRenderer.send("model:error", message),
  setListening: (on) => ipcRenderer.send("voice:listen", on),
  sendAudio: (samples) => ipcRenderer.send("voice:audio", samples),
  setSpeaking: (speaking) => ipcRenderer.send("voice:speaking", speaking),
  reportPlaybackAck: (ack: VoicePlaybackAck) => ipcRenderer.send("voice:playback-ack", ack),
  reportPlaybackStopped: (s: { at: number }) => ipcRenderer.send("voice:playback-stopped", s),
  setSilhouettePassThrough: (passThrough: boolean) =>
    ipcRenderer.send("window:silhouette-pass-through", passThrough),
  setQuietForOneHour: (active: boolean) => ipcRenderer.send("stage:quiet-1h", active),
  clearContextTaint: () =>
    ipcRenderer.invoke("chat:clear-context-taint") as Promise<{ cleared: boolean }>,
  newConversation: () => ipcRenderer.invoke("chat:new") as Promise<void>,
  onContextTaintChange: (listener) => {
    ipcRenderer.on("chat:context-taint", (_event, tainted: boolean) => listener(tainted));
  },
  onTaintLineageChange: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, lineage: TaintLineageSnapshot): void =>
      listener(lineage);
    ipcRenderer.on("chat:context-taint-lineage", handler);
    return () => ipcRenderer.off("chat:context-taint-lineage", handler);
  },
  onVoiceEvent: (listener) => {
    ipcRenderer.on("voice:event", (_event, payload: VoiceEvent) => listener(payload));
  },
  onBrainEvent: (listener) => {
    ipcRenderer.on("brain:event", (_event, payload: BrainEvent) => listener(payload));
  },
  onAppState: (listener) => {
    ipcRenderer.on("app:state", (_event, payload: AppState) => listener(payload));
  },
  onShowNotice: (listener) => {
    ipcRenderer.on("ui:notice", () => listener());
  },
  onPresence: (listener) => {
    ipcRenderer.on("stage:presence", (_event, presence: Presence) => listener(presence));
  },
  onForgotten: (listener) => {
    ipcRenderer.on("chat:forgotten", () => listener());
  },
  onDropped: (listener) => {
    ipcRenderer.on("chat:dropped", (_event, typedTaken: number) => listener(typedTaken));
  },
  onAvatarReaction: (listener) => {
    ipcRenderer.on("stage:reaction", (_event, payload: AvatarReactionEvent) => listener(payload));
  },
  onListenRequest: (listener) => {
    ipcRenderer.on("ui:listen", (_event, on: boolean) => listener(on));
  },
  onFocusInput: (listener) => {
    ipcRenderer.on("ui:focus-input", () => listener());
  },
  reportWebcamStatus: (status: WebcamPresenceStatus) =>
    ipcRenderer.send("stage:webcam-status", status),
  onActiveWindowDirection: (listener) => {
    ipcRenderer.on("stage:active-window-dir", (_event, dir: ActiveWindowDirection | null) =>
      listener(dir),
    );
  },
  onPerchTelemetry: (listener) => {
    ipcRenderer.on("stage:perch-telemetry", (_event, telemetry: PerchTelemetry) =>
      listener(telemetry),
    );
  },
  onSubtitlesTelemetry: (listener) => {
    ipcRenderer.on("stage:subtitles-telemetry", (_event, telemetry: LiveSubtitlesTelemetry) =>
      listener(telemetry),
    );
  },
  onTacticalTelemetry: (listener) => {
    ipcRenderer.on("stage:tactical-telemetry", (_event, status: TacticalOfficerStatus) =>
      listener(status),
    );
  },
  onWindowsAgentTelemetry: (listener) => {
    ipcRenderer.on("stage:windows-agent-telemetry", (_event, status: WindowsAgentPlatformStatus) =>
      listener(status),
    );
  },
  onPluginSandboxTelemetry: (listener) => {
    ipcRenderer.on(
      "stage:plugin-sandbox-telemetry",
      (_event, status: PluginSandboxPlatformSummary) => listener(status),
    );
  },
  onCustomBrainTelemetry: (listener) => {
    ipcRenderer.on(
      "stage:custom-brain-telemetry",
      (_event, status: CustomBrainDebugTelemetry) => listener(status),
    );
  },
  coachAction: (action) => ipcRenderer.send("coach:action", action),
  coachPractice: (action, pick) =>
    ipcRenderer.send("coach:practice", { action, ...(pick === undefined ? {} : { pick }) }),
  onCoachStep: (listener) => {
    ipcRenderer.on("coach:step", (_event, step: CoachOverlayStepState | null) => listener(step));
  },
  onDesktopCursorDirection: (listener) => {
    ipcRenderer.on("stage:desktop-cursor-dir", (_event, dir: { dx: number; dy: number }) =>
      listener(dir),
    );
  },
  onStageCrop: (listener) => {
    ipcRenderer.on("stage:crop", (_event, state: StageCropState) => listener(state));
  },
  onMusicReactiveEnabled: (listener) => {
    ipcRenderer.on("stage:music-reactive", (_event, enabled: boolean) => listener(enabled));
  },
  onFocusCompanyMode: (listener) => {
    ipcRenderer.on("stage:focus-company", (_event, active: boolean) => listener(active));
  },
  onHologramShader: (listener) => {
    ipcRenderer.on(
      "stage:hologram-shader",
      (_event, cfg: { enabled: boolean; options?: Record<string, unknown> }) => listener(cfg),
    );
  },
  setHologramShaderEnabled: (enabled: boolean) =>
    ipcRenderer.send("stage:set-hologram-shader", enabled),
  setLiveSubtitlesEnabled: (enabled: boolean) =>
    ipcRenderer.send("stage:set-live-subtitles", enabled),
  onStageYield2D: (listener) => {
    ipcRenderer.on("stage:yield-2d", (_event, req: { yield: boolean }) => listener(req));
  },
  onStageSuspend: (listener) => {
    ipcRenderer.on("stage:suspend", (_event, suspended: boolean) => listener(suspended));
  },
  saveMagneticChatState: (state: MagneticChatStatePayload | null) =>
    ipcRenderer.send("stage:save-magnetic-chat", state),
  reportProactiveReaction: (kind, meta) => ipcRenderer.send("initiative:reaction", kind, meta),
  reportMicHotplugState: (state: MicHotplugState) =>
    ipcRenderer.send("voice:mic-hotplug-state", state),
  onMicDevicePreference: (listener) => {
    ipcRenderer.on(
      "voice:mic-device-preference",
      (_event, pref: Partial<MicDevicePreference>) => listener(pref),
    );
  },
  onCallHushingState: (listener) => {
    ipcRenderer.on("voice:call-hushing-state", (_event, state: CallHushingState) =>
      listener(state),
    );
  },
  onCompanionStateEnums: (listener) => {
    ipcRenderer.on(
      "stage:companion-state-enums",
      (_event, state: Partial<StagePresenceEnums>) => listener(state),
    );
  },
  onMissionUpdate: (listener) => {
    ipcRenderer.on(
      "stage:mission-update",
      (
        _event,
        update: {
          missionId: string;
          status: "idle" | "active" | "running" | "paused" | "completed" | "cancelled";
          title?: string;
          activeStepTitle?: string;
          stepIndex?: number;
          totalSteps?: number;
        } | null,
      ) => listener(update),
    );
  },
  missionAction: (action, missionId) =>
    ipcRenderer.invoke("stage:mission-action", { action, missionId }) as Promise<void>,
  onSnapshotCaptured: (listener) => {
    ipcRenderer.on("stage:snapshot-captured", (_event, event: SnapshotCapturedEvent) =>
      listener(event),
    );
  },
  undoSnapshot: (snapshotId: string) =>
    ipcRenderer.invoke("stage:undo-snapshot", { snapshotId }) as Promise<{
      ok: boolean;
      restoredCount?: number;
      nothing?: boolean;
      message?: string;
    }>,
  revokeAllGrants: () =>
    ipcRenderer.invoke("stage:revoke-all-grants") as Promise<{
      ok: boolean;
      revokedCount: number;
      activeCount: number;
      elapsedMs: number;
    }>,
  onGrantsChanged: (listener) => {
    ipcRenderer.on(
      "stage:grants-changed",
      (_event, payload: { activeCount: number; reason?: string }) => listener(payload),
    );
  },
  onWorkPresence: (listener) => {
    ipcRenderer.on("stage:work-presence", (_event, msg: StageWorkPresence) => listener(msg));
  },
  reportWorkPresenceReady: (targetId: string) =>
    ipcRenderer.send("stage:work-presence-ready", { targetId }),
  reportReachGeometry: (geometry: StageReachGeometry) =>
    ipcRenderer.send("stage:reach-geometry", geometry),
  reportUiOpenState: (state: StageUiOpenState) => ipcRenderer.send("stage:ui-open-state", state),
  onPeripheralCue: (listener) => {
    ipcRenderer.on("stage:peripheral-cue", (_event, cue: PeripheralCueSignal) => listener(cue));
  },
  onSharedAttentionGaze: (listener) => {
    ipcRenderer.on("stage:shared-attention-gaze", (_event, signal: SharedAttentionGazeSignal) =>
      listener(signal),
    );
  },
  onStageEmbodimentConfig: (listener) => {
    ipcRenderer.on("stage:embodiment-config", (_event, cfg: StageEmbodimentConfig) =>
      listener(cfg),
    );
  },
  ideCanOpen: (ids) => ipcRenderer.invoke("ide-bridge:can-open", ids) as Promise<IdeCanOpenAnswer>,
  ideOpenLocation: (id) =>
    ipcRenderer.invoke("ide-bridge:open-location", id) as Promise<IdeOpenAnswer>,
  marksForget: (which) => ipcRenderer.invoke("marks:forget", which) as Promise<void>,
  marksReanchor: (label, accept) =>
    ipcRenderer.invoke("marks:reanchor", label, accept) as Promise<void>,
  onIdeClientsChanged: (listener) => {
    const heard = (): void => listener();
    ipcRenderer.on("ide-bridge:clients-changed", heard);
    return () => ipcRenderer.off("ide-bridge:clients-changed", heard);
  },
  storyDraft: (offerId) =>
    ipcRenderer.invoke("stories:draft", offerId) as Promise<StoryDraftAnswer>,
  storySave: (offerId, his) =>
    ipcRenderer.invoke("stories:save", offerId, his) as Promise<StorySaveResult>,
  storyLine: (id) => ipcRenderer.invoke("stories:line", id) as Promise<{ text: string } | null>,
  storyCallbacksOff: (id) =>
    ipcRenderer.invoke("stories:callbacks-off", id) as Promise<{ ok: boolean }>,
  reportNeuralTelemetry: (telemetry: StageNeuralAnimationTelemetry) =>
    ipcRenderer.send("stage:neural-telemetry", telemetry),
  requestNeuralLoopback: (kind: "audio2face" | "gesturelsm", bodyJson: string) =>
    ipcRenderer.invoke("stage:neural-loopback-infer", kind, bodyJson) as Promise<{
      ok: boolean;
      status: number;
      bodyJson: string;
    }>,
  mcpElicitation: {
    pending: () =>
      ipcRenderer.invoke("mcpElicitation:pending") as Promise<McpElicitationPendingPrompt[]>,
    respond: (payload: McpElicitationDecisionPayload) =>
      ipcRenderer.invoke("mcpElicitation:respond", payload) as Promise<McpElicitationRespondResult>,
    onPrompt: (listener: (prompt: McpElicitationPendingPrompt) => void) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        prompt: McpElicitationPendingPrompt,
      ): void => listener(prompt);
      ipcRenderer.on("mcpElicitation:prompt", handler);
      return () => ipcRenderer.off("mcpElicitation:prompt", handler);
    },
    onResolved: (listener: (event: McpElicitationResolvedEvent) => void) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        ev: McpElicitationResolvedEvent,
      ): void => listener(ev);
      ipcRenderer.on("mcpElicitation:resolved", handler);
      return () => ipcRenderer.off("mcpElicitation:resolved", handler);
    },
  },
  approvalPreview: {
    getTaintLineage: () =>
      ipcRenderer.invoke("approvalPreview:taint-lineage") as Promise<TaintLineageSnapshot>,
    declassifyTargetOnce: (input: DeclassifyTargetOnceRequest) =>
      ipcRenderer.invoke(
        "approvalPreview:declassify-target-once",
        input,
      ) as Promise<DeclassifyTargetOnceResult>,
    previewSavedTask: (input: SavedTaskActionPreviewInput) =>
      ipcRenderer.invoke(
        "approvalPreview:preview-saved-task",
        input,
      ) as Promise<SavedTaskActionPreviewResult>,
    getApprovalBudget: () =>
      ipcRenderer.invoke("approvalPreview:budget-status") as Promise<ApprovalBudgetSnapshot>,
    resetApprovalBudget: () =>
      ipcRenderer.invoke("approvalPreview:budget-reset") as Promise<{
        ok: boolean;
        snapshot: ApprovalBudgetSnapshot;
      }>,
  },
  reflexHud: {
    onTelemetry: (listener: (payload: ReflexHudOverlayPayload) => void) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        payload: ReflexHudOverlayPayload,
      ): void => listener(payload);
      ipcRenderer.on("reflex:hud-telemetry", handler);
      return () => ipcRenderer.off("reflex:hud-telemetry", handler);
    },
    estop: (reason?: string) =>
      ipcRenderer.invoke("reflex:hud-estop", reason) as Promise<RealtimeReflexActionResult>,
  },
};

contextBridge.exposeInMainWorld("aichan", bridge);
