import "./style.css";
import { formatAttachedPrompt } from "../../shared/dropPrompt.ts";
import type { AiReportCategory } from "../../core/aiReport.ts";
import {
  BUILT_IN_EMOTE_PACKS,
  type IdleLoopPreset,
} from "../../shared/avatarMotion.ts";
import type {
  AichanBridge,
  AppState,
  BrainEvent,
  CustomBrainDebugTelemetry,
  DetailItem,
  DroppedAttachment,
  LiveSubtitlesTelemetry,
  MarksView,
  Mood,
  PastExchange,
  PerchTelemetry,
  PermissionRequest,
  PermissionRiskLevel,
  PluginSandboxPlatformSummary,
  Presence,
  Senses,
  TacticalOfficerStatus,
  VoiceEvent,
  VoiceState,
  WebcamPauseReason,
  WebcamPresenceStatus,
  WindowLayout,
  WindowsAgentPlatformStatus,
} from "../../shared/ipc.ts";
import {
  computeDragPan,
  computeWheelZoom,
  DEFAULT_MODEL_FRAMING,
  type ModelFraming,
} from "../../shared/spatialStage.ts";
import {
  Latest,
  type LogItemKind,
  type Origin,
  type SaidWaiting,
  type Step,
  computeStatusPill,
  computeWakeUpGreetingState,
  dayKey,
  dayLabel,
  dropWaiting,
  mayAnswer,
  saidCaption,
  scrollHint,
  settleWaiting,
  stepAnswer,
  stepAnswered,
  stepAsked,
  stepDone,
  stepEnded,
  takeSaid,
  trimOldest,
  waitingLabel,
  worthLogging,
} from "./conversation.ts";
import { detailCard, refreshDetailCards, refreshStoryLines } from "./detailCard.ts";
import { herItem } from "./logEntry.ts";
import {
  NOTHING_HEARD,
  marksAnnouncement,
  marksAskedWith,
  marksAskedWithElement,
  marksPanel,
  marksPanelDeps,
  marksPanelShown,
  noteInMarksPanel,
  type MarksAskedWith,
  type MarksHeard,
} from "./marksPanel.ts";
import { renderMarkdown } from "./markdown.ts";
import { ReplyStartTally } from "./replyStartOutcome.ts";
import {
  deserializeMagneticChatState,
  MagneticChatController,
} from "./magneticChat.ts";
import {
  mountControlsIslandQuickPills,
  type ControlsIslandController,
  type StageLightingMood,
} from "./controlsIsland.ts";
import {
  createLiveUndoChipsController,
  createMissionHudController,
  createStatusPillGrantShield,
  type LiveUndoChipsController,
  type MissionHudController,
  type MissionHudUpdate,
  type SnapshotCapturedEvent,
  type SnapshotUndoResult,
  type StatusPillGrantShieldController,
} from "./stageHud.ts";
import type { CortanaHologramOptions } from "./hologramShader.ts";
import { HologramWebcamDriver, type WebcamWorkerPortLike } from "./hologramWebcam.ts";
import { getBundledYield2DOptions } from "./bundled2dRig.ts";
import { renderCoachPracticeCard, wireCoachPracticeButtons } from "./coachPracticeCard.ts";
import {
  computeComposedIgnoreMouseEvents,
  setCoachGuideState,
  Stage,
  type StageCompanionStateEnums,
  type StagePeripheralCueSignal,
} from "./stage.ts";
import {
  awayAfterCue,
  BALLOON_FOLD_CAP_MS,
  balloonBelowAfterCue,
  balloonBelowNow,
  balloonFoldForWindow,
  balloonFoldStep,
  stageAnchorFor,
} from "./avatarTravel.ts";
import type { StageUiOpenState, StageWorkPresence } from "../../shared/workPresence.ts";
import type { StageCropState } from "../../shared/stageCrop.ts";
import { UserAttention } from "./userAttention.ts";
import type { SharedAttentionGazeSignal } from "./oculesicsGaze.ts";
import {
  createToolReceiptsBadgeController,
  isToolReceiptsBrainEvent,
  type ToolReceiptsBadgeController,
} from "./toolReceiptsHud.ts";
import { VoiceIO } from "./voice.ts";
import { WindowBoxTracker } from "./windowBox.ts";

interface RendererStageEmbodimentConfig {
  oculesicsGaze: boolean;
  neuralFaceGesture: boolean;
  gpuVramGb?: number;
  gpuFreeVramGb?: number | null;
  gpuName?: string | null;
  audio2FaceEndpointUrl?: string;
  gestureEndpointUrl?: string;
}

/**
 * Optional Phase 1 / Phase 3 / Phase 4 preload bridge hooks wired in `src/preload/index.ts`.
 * Kept optional here so `main.ts` compiles cleanly both standalone and after integration.
 */
interface Phase1StageBridgeHooks {
  onDesktopCursorDirection?: (listener: (dir: { dx: number; dy: number }) => void) => unknown;
  onMusicSpectrum?: (listener: (bins: ArrayLike<number>) => void) => unknown;
  onMusicReactiveEnabled?: (listener: (enabled: boolean) => void) => unknown;
  onFocusCompanyMode?: (listener: (active: boolean) => void) => unknown;
  onHologramShader?: (
    listener: (config: { enabled: boolean; options?: CortanaHologramOptions }) => void,
  ) => unknown;
  onStageYield2D?: (listener: (req: { yield: boolean }) => void) => unknown;
  onStageSuspend?: (listener: (suspended: boolean) => void) => unknown;
  setHologramShaderEnabled?: (enabled: boolean) => void;
  setLiveSubtitlesEnabled?: (enabled: boolean) => void;
  onCompanionStateEnums?: (listener: (state: Partial<StageCompanionStateEnums>) => void) => unknown;
  onMissionUpdate?: (listener: (update: MissionHudUpdate | null) => void) => unknown;
  missionAction?: (action: "pause" | "resume" | "cancel", missionId: string) => void | Promise<void>;
  onSnapshotCaptured?: (listener: (event: SnapshotCapturedEvent) => void) => unknown;
  undoSnapshot?: (snapshotId: string) => Promise<SnapshotUndoResult>;
  revokeAllGrants?: () => Promise<{
    ok: boolean;
    revokedCount: number;
    activeCount: number;
    elapsedMs: number;
  }>;
  onGrantsChanged?: (listener: (payload: { activeCount: number; reason?: string }) => void) => unknown;
  onPeripheralCue?: (listener: (cue: StagePeripheralCueSignal) => void) => unknown;
  onSharedAttentionGaze?: (listener: (signal: SharedAttentionGazeSignal | null) => void) => unknown;
  onStageEmbodimentConfig?: (listener: (cfg: RendererStageEmbodimentConfig) => void) => unknown;
}

declare global {
  interface Window {
    aichan: AichanBridge;
    /** Developer aid used by AI_CHAN_DEBUG_CAPTURE. */
    aichanDebug?: () => unknown;
  }
}

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing element #${id}`);
  return found as T;
}

const bridge = window.aichan;
const balloon = element<HTMLElement>("balloon");
const live = element<HTMLElement>("live");
const liveScroll = element<HTMLElement>("live-scroll");
const heard = element<HTMLElement>("heard");
const caution = element<HTMLElement>("caution");
const reply = element<HTMLElement>("reply");
const trail = element<HTMLOListElement>("trail");
const toolReceiptsEl =
  document.getElementById("tool-receipts") ??
  (() => {
    const el = document.createElement("div");
    el.id = "tool-receipts";
    trail.insertAdjacentElement("afterend", el);
    return el;
  })();
const toolReceiptsHud: ToolReceiptsBadgeController = createToolReceiptsBadgeController(toolReceiptsEl);
const activity = element<HTMLElement>("activity");
const activityLabel = element<HTMLElement>("activity-label");
const permissionCard = element<HTMLElement>("permission");
const permissionTitle = element<HTMLElement>("permission-title");
const permissionRisk = element<HTMLElement>("permission-risk");
const permissionFlag = element<HTMLElement>("permission-flag");
const permissionDetail = element<HTMLElement>("permission-detail");
const permissionDetailMore = element<HTMLElement>("permission-detail-more");
const permissionPreview = element<HTMLDetailsElement>("permission-preview");
const permissionPreviewSummary = element<HTMLElement>("permission-preview-summary");
const permissionPreviewBody = element<HTMLElement>("permission-preview-body");
const permissionNote = element<HTMLElement>("permission-note");
const permissionNoteMore = element<HTMLElement>("permission-note-more");
const permissionGuardHint = element<HTMLElement>("permission-guard-hint");
const permissionAsk = element<HTMLElement>("permission-ask");
const replyAloud = element<HTMLElement>("reply-aloud");
const permissionSession = element<HTMLButtonElement>("permission-session");
const askForm = element<HTMLFormElement>("ask");
const askInput = element<HTMLTextAreaElement>("ask-input");
const attachmentsContainer = element<HTMLElement>("attachments");
const chips = element<HTMLElement>("chips");
const canvas = element<HTMLCanvasElement>("stage");
const canvas2d = document.getElementById("stage-2d") as HTMLCanvasElement | null;
const standIn = element<HTMLElement>("stand-in");
const firstRun = element<HTMLElement>("first-run");
const grip = element<HTMLElement>("grip");
const micButton = element<HTMLButtonElement>("mic");
const badges = element<HTMLElement>("badges");
const logPanel = element<HTMLElement>("log");
const logList = element<HTMLOListElement>("log-list");
const logLive = element<HTMLElement>("log-live");
const logAsk = element<HTMLElement>("log-ask");
const logToggle = element<HTMLButtonElement>("log-toggle");
const marksRegion = element<HTMLElement>("marks-panel");
const marksAnnounce = element<HTMLElement>("marks-announce");
const liveFooter = element<HTMLElement>("live-footer");
const liveOverflowToggle = document.getElementById("live-overflow-toggle") as HTMLButtonElement | null;
const liveOverflowMenu = document.getElementById("live-overflow-menu");
const liveForgetLast = element<HTMLButtonElement>("live-forget-last");
const taintContextPill = document.getElementById("taint-context-pill");
const taintStartFreshBtn = document.getElementById("taint-start-fresh") as HTMLButtonElement | null;
const wakeupCard = document.getElementById("wakeup-card");
const wakeupTitle = document.getElementById("wakeup-title");
const wakeupBody = document.getElementById("wakeup-body");
const wakeupProgress = document.getElementById("wakeup-progress") as HTMLProgressElement | null;
const wakeupStatus = document.getElementById("wakeup-status");
const wakeupDismiss = document.getElementById("wakeup-dismiss") as HTMLButtonElement | null;
const tbPtt = element<HTMLButtonElement>("tb-ptt");
const tbAvatarOnly = element<HTMLButtonElement>("tb-avatar-only");
const tbQuietTuck = document.getElementById("tb-quiet-tuck") as HTMLButtonElement | null;
const tbClickThrough = element<HTMLButtonElement>("tb-click-through");
const tbHandsOff = element<HTMLButtonElement>("tb-hands-off");
const autoFrameBtn = element<HTMLButtonElement>("auto-frame");
const framingTuneToggle = element<HTMLButtonElement>("framing-tune-toggle");
const framingPopover = element<HTMLElement>("framing-popover");
const framingRim = element<HTMLInputElement>("framing-rim");
const framingOutline = element<HTMLInputElement>("framing-outline");
const framingReset = element<HTMLButtonElement>("framing-reset");
const statusPill = element<HTMLElement>("status-pill");
const statusPillLabel = element<HTMLElement>("status-pill-label");
const statusStop = element<HTMLButtonElement>("status-stop");
const windowBoxElement = element<HTMLElement>("window-box");

const IDLE_FACE_RESET_MS = 25_000;
const PERMISSION_CLICK_GUARD_MS = 450;
/** The most exchanges kept on the page; older ones stay in her archive. */
const MAX_LOG_ENTRIES = 160;

let stage: Stage | null = null;
let replyText = "";
let renderQueued = false;
let busy = false;
/** Her work waits for his words (8B-1): since when, and whether her brain runs in her daemon. */
let held = false;
let heldSince = 0;
let attachedToDaemon = false;
let notice = "";
let faceResetTimer: number | undefined;
const permissionQueue: PermissionRequest[] = [];
const answeredPermissions = new Map<string, "allow" | "allow-session" | "deny">();
let permissionShownAt = 0;
/** When one of the question's buttons last took the focus, since the question appeared. */
let permissionButtonFocusedAt: number | null = null;
/** When a pointer last went down on one of the question's buttons, since the question appeared. */
let permissionPointerDownAt: number | null = null;
let shownPermissionId: string | null = null;
let lastTypedAt: number | null = null;
let lastPermissionKey: string | undefined;
let voiceState: VoiceState = "off";
/** When he speaks or types to her, so she looks at him (booleans only, never his words). */
const userAttention = new UserAttention((source, active) =>
  stage?.setUserAttention?.(source, active),
);
let fixedSize = false;
let senses: Senses | null = null;
let asleep = false;
/** The game her brain was put away for, while that is why she is asleep. */
let asleepFor: string | null = null;
let activeJobsCount = 0;
let currentActivityLabel: string | null = null;
/** What the status line said before a long read took it over; undefined while none is shown. */
let labelBeforeWaiting: string | null | undefined;
/** What this turn's tools really did, for the nod as her reply opens (G32). */
const replyStartTally = new ReplyStartTally();
let avatarOnly = false;
let missionHud: MissionHudController | null = null;
let liveUndoChips: LiveUndoChipsController | null = null;
let grantShield: StatusPillGrantShieldController | null = null;
let clickThrough = false;
let windowMode: "floating" | "solid-docked" = "floating";
let quietMode = false;
let quietTimer: number | null = null;
let contextTainted = false;
let wakeupDismissed = false;
let wakeupChimePlayed = false;
let hasReceivedReply = false;
let latestSetupState: {
  stage: "downloading" | "loading" | "ready";
  label?: string;
  progress: number | null;
} | null = null;
let lastSilhouettePassThrough: boolean | null = null;
let lastSilhouetteCheckAt = 0;
let webcamPresenceEnabled = false;
let hologramModeEnabled = false;
let stageVisible = true;
let docHidden = false;
let stageUnloading = false;
let webcamPausedReason: WebcamPauseReason = null;
let webcamActiveDesired = false;
let hologramWebcamDriver: HologramWebcamDriver | null = null;
let webcamResourcePressure = false;
let hologramShaderEnabled = false;
let stageLightingMood: StageLightingMood = "studio";
let liveSubtitlesActive = false;
let stageYieldedTo2D = false;
let stageSuspended = false;
let controlsIsland: ControlsIslandController | null = null;

function syncControlsIsland(): void {
  controlsIsland?.syncState({
    hologramShader: hologramShaderEnabled,
    lightingMood: stageLightingMood,
    liveSubtitles: liveSubtitlesActive,
    clickThrough,
    antiCheatActive: webcamPausedReason === "game-mode" || (asleep && asleepFor !== null),
    yieldedTo2D: stageYieldedTo2D,
    suspended: stageSuspended,
    handsOff: senses?.handsOff === true,
  });
}

function ensureHologramWebcamDriver(): HologramWebcamDriver {
  if (!hologramWebcamDriver) {
    hologramWebcamDriver = new HologramWebcamDriver({
      createWorker: (): WebcamWorkerPortLike => {
        const w = new Worker(new URL("./webcamFaceWorker.ts", import.meta.url), {
          type: "module",
        });
        let onMessageHandler: WebcamWorkerPortLike["onmessage"] = null;
        let onErrorHandler: WebcamWorkerPortLike["onerror"] = null;
        return {
          postMessage: (message, transfer) =>
            transfer ? w.postMessage(message, transfer) : w.postMessage(message),
          get onmessage() {
            return onMessageHandler;
          },
          set onmessage(fn) {
            onMessageHandler = fn;
            w.onmessage = fn ? (ev) => fn({ data: ev.data }) : null;
          },
          get onerror() {
            return onErrorHandler;
          },
          set onerror(fn) {
            onErrorHandler = fn;
            w.onerror = fn ? (ev) => fn(ev) : null;
          },
          terminate: () => w.terminate(),
        };
      },
      onnxConsentGranted: false,
    });
  }
  return hologramWebcamDriver;
}
let lastReportedWebcamKey = "";
const pendingAttachments: DroppedAttachment[] = [];
let loadedModelHash: string | null = null;
let framingSaveTimer: number | null = null;
/** What the live area shows is a finished reply that is already in the conversation list. */
let liveIsLogged = false;
/** The reply the live area shows, by its id, and the card of her tools' words under it (8B-3b). */
let liveReplyId: string | null = null;
let liveCard: HTMLElement | null = null;
/** His marks' panel as drawn now (8A), null while it shows nothing; and the view it was drawn from. */
let marksCard: HTMLElement | null = null;
let marksDrawnFrom = "";
/** What #marks-announce has said of his marks so far (R71): never their text. */
let marksHeard: MarksHeard = NOTHING_HEARD;
let lastProactiveReplyAt: number | null = null;
let magneticChat: MagneticChatController | null = null;
let magneticDragActive = false;
let magneticDragPointerId: number | null = null;

// ---------- the part of her page that her window shows ----------

/**
 * On Linux her page keeps one fixed size and her window shows a moving crop of it (`stage:crop`);
 * everything shown is laid out in `#window-box`, that crop. Elsewhere the box is the viewport.
 * What used the window's size uses the box, and its size changes stand in for `resize`.
 */
const windowBox = new WindowBoxTracker(window);
/** Her window at most this tall is short: the log's message box steps aside for a question. */
const SHORT_WINDOW_PX = 760;

/** Writes the box to the page: whether her window is short; in crop mode also its place and size. */
function renderWindowBox(): void {
  // In both modes, as `@media (max-height: 760px)` did when the viewport was always her window.
  if (windowBox.size().height <= SHORT_WINDOW_PX) {
    document.body.dataset["windowShort"] = "true";
  } else {
    delete document.body.dataset["windowShort"];
  }
  const { style } = windowBoxElement;
  if (!windowBox.isCrop()) {
    for (const name of ["left", "top", "width", "height", "--window-height"]) {
      style.removeProperty(name);
    }
    return;
  }
  const box = windowBox.box();
  style.left = `${box.x}px`;
  style.top = `${box.y}px`;
  style.width = `${box.width}px`;
  style.height = `${box.height}px`;
  style.setProperty("--window-height", `${box.height}px`);
}
// First, so that what runs on a size change finds the box already in its new place.
windowBox.onSizeChange(renderWindowBox);
renderWindowBox();

/** Main's word on which part of the page her window shows: `stage:crop`, and each app state. */
function applyStageCrop(state: StageCropState | null): void {
  windowBox.applyCrop(state);
  renderWindowBox();
}

/** Her stage, in the window box's coordinates (the magnetic chat's). */
function currentStageRect(): { x: number; y: number; width: number; height: number } {
  const rect = canvas.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    const box = windowBox.box();
    return {
      x: Math.round(rect.left - box.x),
      y: Math.round(rect.top - box.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }
  const size = windowBox.size();
  const winW = Math.max(280, size.width || 760);
  const winH = Math.max(430, size.height || 820);
  return { x: Math.max(0, winW - 280), y: Math.max(0, winH - 430), width: 280, height: 430 };
}

function currentWorkAreas(): { id: string; x: number; y: number; width: number; height: number }[] {
  const size = windowBox.size();
  const width = Math.max(320, size.width || 1280);
  const height = Math.max(430, size.height || 820);
  return [{ id: "viewport", x: 0, y: 0, width, height }];
}

function applyMagneticChatToLogPanel(): void {
  if (!magneticChat) return;
  const snap = magneticChat.snapshot();
  logPanel.dataset["magneticMode"] = snap.mode;
  logPanel.dataset["magneticEdge"] = snap.snappedEdge ?? "";
  if (snap.previewEdge) {
    logPanel.dataset["magneticPreviewEdge"] = snap.previewEdge;
  } else {
    delete logPanel.dataset["magneticPreviewEdge"];
  }
  if (snap.mode === "detached" || snap.dragging) {
    logPanel.style.left = `${snap.drawerBounds.x}px`;
    logPanel.style.top = `${snap.drawerBounds.y}px`;
    logPanel.style.width = `${snap.drawerBounds.width}px`;
    logPanel.style.right = "auto";
    logPanel.style.bottom = "auto";
  } else {
    logPanel.style.left = "";
    logPanel.style.top = "";
    logPanel.style.width = "";
    logPanel.style.right = "";
    logPanel.style.bottom = "";
  }
}

function initMagneticChat(rawSaved?: unknown): void {
  const restored = deserializeMagneticChatState(rawSaved ?? null);
  const drawerW = logPanel.offsetWidth > 0 ? logPanel.offsetWidth : 340;
  const drawerH = logPanel.offsetHeight > 0 ? logPanel.offsetHeight : 420;
  magneticChat = new MagneticChatController({
    stageBounds: currentStageRect(),
    drawerSize: { width: drawerW, height: drawerH },
    workAreas: currentWorkAreas(),
    restored,
  });
  applyMagneticChatToLogPanel();
}

// ---------- window size: small around her, larger only while something is open ----------

let logOpen = false;
let layout: WindowLayout | null = null;
/** From a visit's first cue until `done`, `return` or `home` (RB21): her window stays compact. */
let workingAway = false;
/** Her balloon had something to show while she was away: it opens where she is at `done`. */
let balloonHeld = false;
let reportedUiOpen: StageUiOpenState | null = null;
/** The CSS `--stage-height`: her body's box, and her window's height while compact. */
const STAGE_HEIGHT_PX = 430;
/** RB45: the app wants her balloon below her at this visit spot; `home` wants it above again. */
let balloonBelowWanted = false;
/**
 * RB46: after a visit with her balloon below her, it stays folded until `home` or the cap; RB52:
 * at home, also while her window shrinks about its bottom with her body still drawn at the top.
 */
let foldingHome = false;
let foldTimer: number | null = null;

/** Away, her reply waits; an approval question never does, as her turn waits on his answer. */
function holdingBalloon(): boolean {
  return (workingAway || foldingHome) && permissionQueue.length === 0;
}

/** RB45: her body is drawn at the top of her window, and her balloon opens below her. */
function balloonBelowApplied(): boolean {
  return document.body.dataset["balloonBelow"] === "true";
}

/**
 * RB45: her body changes side only while her window is really compact (its size, and no larger
 * size asked for since), where the top and the bottom of it are the same place.
 */
function syncBalloonSide(): void {
  const compact =
    (layout === null || layout === "compact") && windowBox.size().height <= STAGE_HEIGHT_PX + 1;
  const below = balloonBelowNow(balloonBelowApplied(), balloonBelowWanted, compact);
  if (below === balloonBelowApplied()) return;
  if (below) {
    document.body.dataset["balloonBelow"] = "true";
  } else {
    delete document.body.dataset["balloonBelow"];
  }
  // The box follows her stage in the same task, so her body keeps its place on the page.
  windowBox.setDrawn(below ? "top" : "bottom");
  renderWindowBox();
}

/** RB52: a fold kept for the shrink home ends once her body is back at the bottom of it. */
function onWindowResize(): void {
  syncBalloonSide();
  if (!foldingHome || balloonBelowWanted || balloonBelowApplied()) return;
  releaseFold();
  updateLayout();
}
windowBox.onSizeChange(onWindowResize);

function updateLayout(): void {
  // His marks' panel shows in every mode, and grows her window as the ask box does (R70).
  const marksUp = !marksRegion.hidden;
  // RB52: she always lands at her real home, drawn at the bottom of her window.
  const fold = balloonFoldForWindow({
    folding: foldingHome,
    belowApplied: balloonBelowApplied(),
    belowWanted: balloonBelowWanted,
    layout,
    opensWindow:
      (!avatarOnly && (permissionQueue.length > 0 || !askForm.hidden || logOpen)) || marksUp,
    balloonOpen: !balloon.hidden,
    workingAway,
  });
  if (fold === "release") releaseFold();
  else if (fold === "start") startFold();
  if (holdingBalloon() && !balloon.hidden) {
    // What was up when she set off, or after a question was answered, waits for `done` too.
    balloon.hidden = true;
    balloonHeld = true;
  }
  // The ask box, the log and his marks' panel are not held back.
  const away = holdingBalloon() && askForm.hidden && !logOpen && !marksUp;
  const wanted: WindowLayout =
    avatarOnly || away
      ? marksUp
        ? "balloon"
        : "compact"
      : logOpen && !fixedSize
        ? "log"
        : logOpen || !balloon.hidden || !askForm.hidden || marksUp
          ? "balloon"
          : "compact";
  document.body.dataset["layout"] = avatarOnly ? "compact" : logOpen ? "log" : wanted;
  document.body.dataset["avatarOnly"] = String(avatarOnly);
  // The badges move up out of the way of the message box while it floats at her feet.
  const floating = !avatarOnly && !askForm.hidden && !logOpen;
  document.body.style.setProperty(
    "--ask-clear",
    floating ? `${askForm.offsetHeight + 24}px` : "0px",
  );
  // Her balloon and the conversation keep clear of his marks' panel, never under it (R70).
  document.body.style.setProperty(
    "--marks-room",
    marksUp ? `${marksRegion.offsetHeight + 8}px` : "0px",
  );
  reportUiOpen();
  // Before asking for a new size: the request names the corner her body is drawn at.
  syncBalloonSide();
  if (wanted === layout) return;
  layout = wanted;
  // The corner the window keeps (RB52) and the side her body is drawn on can differ.
  bridge.setLayout(
    wanted,
    stageAnchorFor(balloonBelowApplied(), balloonBelowWanted, workingAway),
    balloonBelowApplied() ? "top" : "bottom",
  );
}

/** What he can see open; in avatar-only mode none of them shows (style.css hides them). */
function uiOpenState(): StageUiOpenState {
  const shown = !avatarOnly;
  return {
    askOpen: shown && !askForm.hidden,
    logOpen: shown && logOpen,
    balloonOpen: shown && !balloon.hidden,
  };
}

/** RB20: each open or close of the ask box, the log and her balloon, told to the app once. */
function reportUiOpen(force = false): void {
  const state = uiOpenState();
  const last = reportedUiOpen;
  const same =
    last !== null &&
    last.askOpen === state.askOpen &&
    last.logOpen === state.logOpen &&
    last.balloonOpen === state.balloonOpen;
  if (same && !force) return;
  reportedUiOpen = state;
  bridge.reportUiOpenState?.(state);
}

/**
 * A work-presence cue: away from a visit's first cue; what she held back opens when it ends.
 * After a visit with her balloon below her, it stays folded for the flight home (RB46).
 */
function onWorkPresenceCue(msg: StageWorkPresence): void {
  const wasAway = workingAway;
  const before = reportedUiOpen;
  workingAway = awayAfterCue(workingAway, msg);
  balloonBelowWanted = balloonBelowAfterCue(balloonBelowWanted, msg);
  const fold = balloonFoldStep(foldingHome, balloonBelowApplied(), msg);
  if (fold === "start") startFold();
  else if (fold === "cancel") stopFold();
  if (fold === "release") {
    releaseFoldOnceCompact();
  } else if (wasAway && !workingAway && balloonHeld && !foldingHome) {
    balloonHeld = false;
    if (liveHasContent()) showBalloon();
  }
  updateLayout();
  // The app keeps her at her work only for a balloon reported open after `done`: it hears of an
  // open balloon then, even when nothing changed.
  if (msg.phase === "done" && uiOpenState().balloonOpen && reportedUiOpen === before) {
    reportUiOpen(true);
  }
}

/** RB46, RB52: folds her balloon for the way home, until she is home or the renderer's cap. */
function startFold(): void {
  stopFold();
  foldingHome = true;
  foldTimer = window.setTimeout(() => {
    foldTimer = null;
    if (balloonFoldStep(foldingHome, balloonBelowApplied(), "cap") !== "release") return;
    releaseFold();
    updateLayout();
  }, BALLOON_FOLD_CAP_MS);
}

function stopFold(): void {
  foldingHome = false;
  if (foldTimer !== null) {
    window.clearTimeout(foldTimer);
    foldTimer = null;
  }
}

/**
 * RB46, RB52: at `home` her body goes back to the bottom of a compact window, and what was folded
 * opens above her; a window not compact yet keeps it folded until it is (or the cap).
 */
function releaseFoldOnceCompact(): void {
  syncBalloonSide();
  if (!balloonBelowApplied()) releaseFold();
}

/** RB46: she has landed: her body goes back to the bottom, and what was held opens above her. */
function releaseFold(): void {
  stopFold();
  balloonBelowWanted = false;
  syncBalloonSide();
  if (balloonHeld) {
    balloonHeld = false;
    if (liveHasContent()) showBalloon();
  }
}

function updateStatusPill(): void {
  const pill = computeStatusPill({
    handsOff: senses?.handsOff ?? false,
    busy,
    activityLabel: currentActivityLabel,
    voiceState,
    activeJobs: activeJobsCount,
    asleep,
    asleepFor,
    quietMode,
    quietLabel: "Quiet for 1h",
    held,
  });
  statusPill.dataset["kind"] = pill.kind;
  statusPillLabel.textContent = pill.label;
  statusStop.hidden = !pill.showStop;
  tbPtt.setAttribute("aria-pressed", String(voiceState !== "off"));
  tbAvatarOnly.setAttribute("aria-pressed", String(avatarOnly));
  tbQuietTuck?.setAttribute("aria-pressed", String(quietMode));
  tbClickThrough.setAttribute("aria-pressed", String(clickThrough));
  tbHandsOff.setAttribute("aria-pressed", String(senses?.handsOff ?? false));
}

function closeLiveOverflowMenu(): void {
  if (liveOverflowMenu) liveOverflowMenu.hidden = true;
  liveOverflowToggle?.setAttribute("aria-expanded", "false");
}

function setContextTainted(tainted: boolean): void {
  contextTainted = tainted;
  document.body.dataset["contextTainted"] = String(tainted);
  if (taintContextPill) {
    taintContextPill.hidden = !tainted;
  }
  if (tainted) showBalloon();
  else if (!liveHasContent() && !logOpen) hideBalloon();
}

function renderWakeUpGreeting(): void {
  if (!wakeupCard) return;
  const view = computeWakeUpGreetingState(latestSetupState, {
    dismissed: wakeupDismissed,
    hasReplied: hasReceivedReply,
  });
  wakeupCard.hidden = !view.visible;
  if (!view.visible) {
    if (!liveHasContent() && !logOpen) hideBalloon();
    return;
  }
  if (wakeupTitle) wakeupTitle.textContent = view.title;
  if (wakeupBody) wakeupBody.textContent = view.body;
  if (wakeupProgress) {
    if (view.progressPercent === null) {
      wakeupProgress.removeAttribute("value");
    } else {
      wakeupProgress.value = view.progressPercent;
    }
  }
  if (wakeupStatus) wakeupStatus.textContent = view.statusLine;
  showBalloon();
}

function setQuietOneHour(active: boolean): void {
  quietMode = active;
  if (quietTimer !== null) {
    window.clearTimeout(quietTimer);
    quietTimer = null;
  }
  if (active) {
    avatarOnly = true;
    stage?.setAsleep(true);
    quietTimer = window.setTimeout(() => {
      setQuietOneHour(false);
    }, 60 * 60_000);
  } else {
    avatarOnly = false;
    stage?.setAsleep(asleep);
  }
  document.body.dataset["quietMode"] = String(active);
  bridge.setQuietForOneHour?.(active);
  updateLayout();
  updateStatusPill();
}

// ---------- the balloon ----------

/** True when the live area has something in it worth a balloon. */
function liveHasContent(): boolean {
  return (
    replyText !== "" ||
    liveCard !== null ||
    !heard.hidden ||
    !caution.hidden ||
    !trail.hidden ||
    !permissionCard.hidden ||
    !activity.hidden ||
    contextTainted ||
    (taintContextPill !== null && !taintContextPill.hidden) ||
    (wakeupCard !== null && !wakeupCard.hidden) ||
    (liveUndoChips !== null && liveUndoChips.count() > 0) ||
    toolReceiptsHud.count() > 0
  );
}

function syncLiveFooterVisibility(): void {
  const hasReplyActions = replyText !== "" && !reply.classList.contains("is-error");
  const hasUndoChips = (liveUndoChips?.count() ?? 0) > 0;
  liveFooter.hidden = !hasReplyActions && !hasUndoChips;
}

function showBalloon(): void {
  if (logOpen) {
    // With the conversation open, what is live is shown at its foot, not in a balloon.
    logLive.hidden = !liveHasContent();
    return;
  }
  if (holdingBalloon()) {
    // She is working away from home: what she has to say opens where she is at `done`.
    balloonHeld = true;
    return;
  }
  balloon.hidden = false;
  updateLayout();
}

function hideBalloon(): void {
  if (permissionQueue.length > 0) return; // a pending question must stay visible
  balloon.hidden = true;
  updateLayout();
}

function setReply(text: string, isError = false): void {
  replyText = text;
  if (text) liveIsLogged = false;
  caution.hidden = true; // a caution belongs to the reply it was raised about
  reply.classList.toggle("is-error", isError);
  reply.innerHTML = renderMarkdown(text);
  enhanceCodeBlocks(reply, (code) => bridge.copyText(code));
  syncLiveFooterVisibility();
  closeLiveOverflowMenu();
  // Something put up whole (an error, the notice) is read out once; a reply that is
  // being written is read out when it is finished, not as each word lands.
  if (text && (isError || !busy)) replyAloud.textContent = reply.textContent ?? "";
  if (text) showBalloon();
}

/** What was said as the live line shows it: a message from another device says which. */
function heardLine(said: string | null, origin: Origin): string | null {
  if (said === null) return null;
  return origin.kind === "away" && origin.from !== null ? `${origin.from}: ${said}` : said;
}

/** What the recognizer wrote, quietly. Text only, never markup. */
function heardAsNote(raw: string): HTMLSpanElement {
  const note = document.createElement("span");
  note.className = "heard-raw";
  note.textContent = ` heard as "${raw}"`;
  return note;
}

function setHeard(text: string | null, raw?: string): void {
  heard.hidden = text === null;
  heard.textContent = text ?? ""; // the page's style puts "You said:" before it in the balloon
  if (text !== null && raw !== undefined) {
    heard.append(heardAsNote(raw));
  }
  if (text !== null) showBalloon();
}

function queueRender(): void {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    const pinned = liveScroll.scrollTop + liveScroll.clientHeight >= liveScroll.scrollHeight - 24;
    reply.innerHTML = renderMarkdown(replyText);
    enhanceCodeBlocks(reply, (code) => bridge.copyText(code));
    if (pinned) liveScroll.scrollTop = liveScroll.scrollHeight;
  });
}

function setActivity(label: string | null): void {
  currentActivityLabel = label;
  activity.hidden = label === null;
  if (label !== null) {
    activityLabel.textContent = label;
    showBalloon();
  } else if (logOpen) {
    logLive.hidden = !liveHasContent();
  }
  updateStatusPill();
  updateLayout();
}

// ---------- the steps she takes in a reply ----------

let steps: Step[] = [];
/** The step of the tool running now, until her brain says how it ended. */
let runningStep: Step | null = null;

function stepElement(step: Step): HTMLLIElement {
  const item = document.createElement("li");
  item.className = "step";
  item.dataset["kind"] = step.kind;
  // A tool that did nothing: the page draws a cross in place of the tick.
  if (step.didNotWork === true) item.dataset["ended"] = "didnt-work";
  const label = document.createElement("span");
  label.className = "step-label";
  label.textContent = step.label;
  item.append(label);
  const answer = stepAnswer(step);
  if (answer !== null) {
    // How a question ended is a mark of the page's own: no words in a step can draw one.
    const mark = document.createElement("span");
    mark.className = "step-answer";
    mark.textContent = answer;
    item.append(mark);
  }
  return item;
}

function renderSteps(): void {
  // A step she is still asking about is not listed yet: the question itself is on show.
  const settled = steps.filter((step) => step.kind !== "asking");
  trail.replaceChildren(...settled.map((step) => stepElement(step)));
  trail.hidden = settled.length === 0;
}

/** Draws the trail again after a step was added or changed, and keeps its end in view. */
function stepsChanged(): void {
  renderSteps();
  if (trail.hidden) return;
  showBalloon();
  liveScroll.scrollTop = liveScroll.scrollHeight;
}

function clearSteps(): void {
  steps = [];
  runningStep = null;
  renderSteps();
}

// ---------- asking before she changes something ----------

/** How many lines the question's command and its reason have, as written. */
let permissionLines = { detail: 1, note: 1 };

/** Says in words when the command or the reason is longer than its box shows. */
function updatePermissionHints(): void {
  if (permissionCard.hidden) return;
  const boxes = [
    [permissionDetail, permissionDetailMore, permissionLines.detail],
    [permissionNote, permissionNoteMore, permissionLines.note],
  ] as const;
  for (const [box, more, lines] of boxes) {
    const hint = scrollHint(lines, box);
    more.hidden = hint === null;
    if (hint !== null && more.textContent !== hint) more.textContent = hint;
  }
}
permissionDetail.addEventListener("scroll", updatePermissionHints, { passive: true });
permissionNote.addEventListener("scroll", updatePermissionHints, { passive: true });
new ResizeObserver(updatePermissionHints).observe(permissionDetail);
new ResizeObserver(updatePermissionHints).observe(permissionNote);

const RISK_LABELS: Record<PermissionRiskLevel, string> = {
  "read-only": "Read-Only",
  modify: "Modify",
  "high-impact": "High-Impact",
};

function renderDiffPreview(body: HTMLElement, text: string): void {
  body.replaceChildren(
    ...text.split("\n").map((line) => {
      const div = document.createElement("div");
      div.className =
        line.startsWith("+") && !line.startsWith("+++")
          ? "diff-line diff-add"
          : line.startsWith("-") && !line.startsWith("---")
            ? "diff-line diff-del"
            : line.startsWith("@@")
              ? "diff-line diff-hunk"
              : "diff-line";
      div.textContent = line === "" ? " " : line;
      return div;
    }),
  );
}

function showNextPermission(): void {
  const request = permissionQueue[0];
  permissionCard.hidden = request === undefined;
  const isNew = request !== undefined && request.id !== shownPermissionId;
  if (isNew) permissionShownAt = performance.now();
  shownPermissionId = request?.id ?? null;
  if (isNew || !request) {
    // No button of the card keeps the focus from one question into the next, so a key
    // pressed for the last one has nothing here to land on.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && permissionCard.contains(focused)) focused.blur();
    permissionButtonFocusedAt = null;
    // Nor does a button held down since the last one: letting go of it answers nothing.
    permissionPointerDownAt = null;
    permissionGuardHint.hidden = true;
    permissionGuardHint.textContent = "";
    // Emptied first, so that a question worded like the one before it is still said.
    permissionAsk.textContent = "";
  }
  if (request && isNew) {
    const risk: PermissionRiskLevel = request.risk ?? (request.sensitive ? "high-impact" : "modify");
    permissionTitle.textContent = request.title;
    permissionRisk.dataset["risk"] = risk;
    permissionRisk.textContent = RISK_LABELS[risk];
    permissionDetail.textContent = request.detail;
    permissionDetail.scrollTop = 0;
    permissionNote.textContent = request.note ?? "";
    permissionNote.scrollTop = 0;
    if (request.diff) {
      permissionPreviewSummary.textContent = "View file diff";
      renderDiffPreview(permissionPreviewBody, request.diff);
      permissionPreview.open = false;
      permissionPreview.hidden = false;
    } else if (request.rawCommand) {
      permissionPreviewSummary.textContent = "View raw command";
      renderDiffPreview(permissionPreviewBody, request.rawCommand);
      permissionPreview.open = false;
      permissionPreview.hidden = false;
    } else {
      permissionPreviewBody.replaceChildren();
      permissionPreview.open = false;
      permissionPreview.hidden = true;
    }
    permissionLines = {
      detail: request.detail.split("\n").length,
      note: (request.note ?? "").split("\n").length,
    };
    permissionCard.classList.toggle("is-sensitive", request.sensitive);
    permissionFlag.hidden = !request.sensitive;
    permissionSession.hidden = !request.canRemember;
    // Said once to a screen reader, without taking the focus from what the user is doing.
    const firstLine = request.detail.split("\n")[0] ?? "";
    const rest = permissionLines.detail - 1;
    const asking =
      `She is asking before she acts (${RISK_LABELS[risk]}). ${request.title} ${firstLine.slice(0, 300)}` +
      `${rest > 0 ? ` (and ${rest} more ${rest === 1 ? "line" : "lines"})` : ""}. ` +
      "Answer with the buttons in her window, or press Escape for no.";
    window.setTimeout(() => {
      if (shownPermissionId === request.id) permissionAsk.textContent = asking;
    }, 60);
    showBalloon();
    // The question takes room from her reply: keep the end of it, which led to the question, in view.
    liveScroll.scrollTop = liveScroll.scrollHeight;
  } else if (request) {
    showBalloon(); // the same question, still waiting: leave it as the user is reading it
  } else if (logOpen) {
    logLive.hidden = !liveHasContent();
    // The answer was given with a button that is gone now: typing goes on where it was.
    if (document.activeElement === document.body) askInput.focus();
  }
  updateLayout();
  updatePermissionHints();
}

function answerPermission(
  decision: "allow" | "allow-session" | "deny",
  by: "pointer" | "key-on-button" | "escape",
  key?: string,
): void {
  const request = permissionQueue[0];
  if (!request || answeredPermissions.has(request.id)) return;
  const risk: PermissionRiskLevel = request.risk ?? (request.sensitive ? "high-impact" : "modify");
  // A second click (or key) meant for another question must not land on this one,
  // and Enter never confirms high-impact actions automatically.
  const counts = mayAnswer({
    now: performance.now(),
    shownAt: permissionShownAt,
    guardMs: PERMISSION_CLICK_GUARD_MS,
    by,
    buttonFocusedAt: permissionButtonFocusedAt,
    pointerDownAt: permissionPointerDownAt,
    risk,
    decision,
    lastTypedAt,
    inputFocused: document.activeElement === askInput,
    ...(key ? { key } : {}),
  });
  if (!counts) {
    if (by === "key-on-button" && risk === "high-impact" && decision !== "deny") {
      permissionGuardHint.textContent =
        "High-impact action: click the button to confirm, or press Esc to deny.";
      permissionGuardHint.hidden = false;
    }
    return;
  }
  answeredPermissions.set(request.id, decision);
  bridge.answerPermission(request.id, decision);
}

permissionCard.addEventListener("focusin", (event) => {
  if (event.target instanceof HTMLButtonElement) permissionButtonFocusedAt = performance.now();
});
permissionCard.addEventListener("keydown", (event) => {
  if (event.target instanceof HTMLButtonElement && (event.key === "Enter" || event.key === " ")) {
    lastPermissionKey = event.key;
    window.setTimeout(() => {
      if (lastPermissionKey === event.key) lastPermissionKey = undefined;
    }, 300);
  }
});
permissionCard.addEventListener("pointerdown", (event) => {
  if (event.target instanceof Element && event.target.closest("button")) {
    permissionPointerDownAt = performance.now();
  }
});

/** A click made with Space or Enter on a focused button carries no click count. */
function answerWith(decision: "allow" | "allow-session" | "deny"): (event: MouseEvent) => void {
  return (event) => {
    const key = lastPermissionKey;
    lastPermissionKey = undefined;
    answerPermission(decision, event.detail === 0 ? "key-on-button" : "pointer", key);
  };
}

element("permission-allow").addEventListener("click", answerWith("allow"));
permissionSession.addEventListener("click", answerWith("allow-session"));
element("permission-deny").addEventListener("click", answerWith("deny"));
element("balloon-close").addEventListener("click", () => {
  if (lastProactiveReplyAt !== null) {
    bridge.reportProactiveReaction?.("quick-dismiss", {
      delayMs: Math.max(0, Date.now() - lastProactiveReplyAt),
    });
    lastProactiveReplyAt = null;
  }
  hideBalloon();
});
element("stop").addEventListener("click", () => bridge.interrupt());

function openLinkIn(container: HTMLElement): void {
  container.addEventListener("click", (event) => {
    const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[data-href]");
    if (!link) return;
    event.preventDefault();
    if (link.dataset["href"]) bridge.openLink(link.dataset["href"]);
  });
}
openLinkIn(reply);
openLinkIn(logList);

// ---------- his marks ("these two", 8A) ----------

const marksDeps = marksPanelDeps(bridge, (said) => {
  if (marksCard !== null) noteInMarksPanel(marksCard, said);
});

/**
 * The daemon's marks as desktop main sends them: on each change, and again on attach, on load and
 * after a restart. Drawn afresh only when the view changed. The panel is a region of its own above
 * the conversation and her balloon (R70): shown from the first mark (or a copy awaited) until both
 * are cleared, whatever the balloon and the conversation show, and neither opens nor closes them.
 * What changed is said once by #marks-announce (R71). Nothing here takes focus.
 */
function showMarks(view: MarksView): void {
  const drawnFrom = JSON.stringify(view);
  if (drawnFrom === marksDrawnFrom) return;
  marksDrawnFrom = drawnFrom;
  marksCard = marksPanelShown(view) ? marksPanel(view, marksDeps) : null;
  marksRegion.replaceChildren(...(marksCard === null ? [] : [marksCard]));
  marksRegion.hidden = marksCard === null;
  const { said, heard } = marksAnnouncement(marksHeard, view);
  marksHeard = heard;
  if (said !== "") marksAnnounce.textContent = said;
  updateLayout();
}

// ---------- the conversation so far ----------

interface LogEntry {
  at: number;
  /** What was said to her; null when she spoke first, or when it was not caught. */
  said: string | null;
  /** What the recognizer wrote, when the words he taught changed `said`. */
  raw?: string;
  /** Whether this answers the PC or another device, or is her own doing. */
  origin: Origin;
  reply: string;
  steps: Step[];
  caution: string | null;
  isError: boolean;
  /** Names her reply, as her brain and voice do, so a reply not read aloud can be marked. */
  replyId?: string;
  /** Her tools' words under her reply, when they came before the entry was drawn. */
  detail?: Detail;
  /** The labels, shown places and evidence a reply asked with his marks was given (8A, R66a). */
  marked?: MarksAskedWith;
}

/** Her tools' words under one reply (8B-3b): at most five items, and how many more there were. */
interface Detail {
  items: DetailItem[];
  more: number;
}

/** Things said to her that she has not started answering yet. */
const saidWaiting: SaidWaiting = { here: [], away: [] };
let entryInProgress: {
  at: number;
  said: string | null;
  raw?: string;
  origin: Origin;
  replyId?: string;
  marked?: MarksAskedWith;
} | null = null;
/** An edit cut her answer off: its entry is made when the edit's turn starts, as no idle comes. */
let editCutIn = false;
/** Replies whose speech was dropped before its end, newest last, kept for entries not drawn yet. */
const unspokenReplies = new Set<string>();
const MAX_UNSPOKEN_REPLIES = 50;
/** Cards by reply id, newest last, kept for entries not drawn yet. */
const detailsByReply = new Map<string, Detail>();
/** Entries drawn with none of her words, by reply id, newest last: a late card adds them. */
const wordlessEntries = new Map<string, { entry: LogEntry; nodes: HTMLLIElement[] }>();
/** How many of each are kept: a card comes moments after its reply. */
const MAX_KEPT_CARDS = 50;
let entriesShown = 0;
/** The day of the newest exchange in the list, as a calendar day and never as a label. */
let lastDayKey = "";
let historyLoaded = false;
/** Tells an answer about past conversations that came back too late to be used. */
const historyAsked = new Latest();
const sessionStartedAt = Date.now();

/** A line that names a day. It carries the day itself, so its words can be put right later. */
function dayLine(key: string): HTMLLIElement {
  const line = logItem("log-day");
  line.dataset["day"] = key;
  line.textContent = dayLabel(key, Date.now());
  return line;
}

/** "Today" stops being true at midnight: every day line is named afresh as of now. */
function relabelDays(): void {
  const now = Date.now();
  for (const line of logList.querySelectorAll<HTMLElement>(".log-day[data-day]")) {
    const label = dayLabel(line.dataset["day"] ?? "", now);
    if (line.textContent !== label) line.textContent = label;
  }
}
window.setInterval(() => {
  if (logOpen) relabelDays();
}, 60_000);

function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function logItem(className: string): HTMLLIElement {
  const item = document.createElement("li");
  item.className = className;
  return item;
}

let latestTurnNodes: HTMLElement[] = [];
let latestTurnActionsBar: HTMLElement | null = null;
let forgettingInProgress = false;

async function handleForgetLastTurn(putInInput: boolean): Promise<void> {
  forgettingInProgress = true;
  // Reset & close the AI report dialog IMMEDIATELY before awaiting forget IPC so a concurrent
  // Save click during Forget cannot write the forgotten turn's excerpt to disk.
  resetAiReportDialog();
  if (lastProactiveReplyAt !== null) {
    bridge.reportProactiveReaction?.("undo", {
      delayMs: Math.max(0, Date.now() - lastProactiveReplyAt),
    });
    lastProactiveReplyAt = null;
  }
  try {
    const res = await bridge.forgetLastTurn();
    if (!res.removed) return;
    if (latestTurnNodes.length > 0) {
      for (const node of latestTurnNodes) node.remove();
      latestTurnNodes = [];
      entriesShown = Math.max(0, entriesShown - 1);
      if (logList.lastElementChild?.classList.contains("log-day")) {
        logList.lastElementChild.remove();
      }
      const lastSaid = [...logList.querySelectorAll<HTMLElement>(".log-said[data-day]")].at(-1);
      lastDayKey = lastSaid?.dataset["day"] ?? "";
    }
    latestTurnActionsBar?.remove();
    latestTurnActionsBar = null;
    clearLive();
    if (!logOpen) hideBalloon();
    if (putInInput && res.userText) {
      openAsk();
      askInput.value = res.userText;
      growInput();
      askInput.focus();
      askInput.setSelectionRange(askInput.value.length, askInput.value.length);
    }
  } finally {
    forgettingInProgress = false;
  }
}

liveOverflowToggle?.addEventListener("click", (event) => {
  event.stopPropagation();
  if (!liveOverflowMenu) return;
  const opening = liveOverflowMenu.hidden;
  liveOverflowMenu.hidden = !opening;
  liveOverflowToggle.setAttribute("aria-expanded", String(opening));
});

document.addEventListener("click", (event) => {
  if (!liveOverflowMenu || liveOverflowMenu.hidden) return;
  const target = event.target as Node | null;
  if (target && (liveOverflowMenu.contains(target) || liveOverflowToggle?.contains(target))) return;
  closeLiveOverflowMenu();
});

liveForgetLast.addEventListener("click", () => {
  closeLiveOverflowMenu();
  void handleForgetLastTurn(false);
});

taintStartFreshBtn?.addEventListener("click", () => {
  setContextTainted(false);
  void Promise.resolve(bridge.clearContextTaint?.()).catch(() => undefined);
});

wakeupDismiss?.addEventListener("click", () => {
  wakeupDismissed = true;
  renderWakeUpGreeting();
});

/** The list items for one exchange: a day line when the day changes, the caption, her steps, her balloon. */
function entryElements(entry: LogEntry): HTMLLIElement[] {
  const items: HTMLLIElement[] = [];
  const day = dayKey(entry.at);
  if (day !== lastDayKey) {
    lastDayKey = day;
    items.push(dayLine(day));
  }
  const caption = saidCaption(entry.said, entry.origin);
  const said = logItem(caption.isEvent ? "log-said is-event" : "log-said");
  if (caption.from !== null) {
    const from = document.createElement("small");
    from.className = "log-from";
    from.textContent = caption.from;
    said.append(from);
  }
  said.append(caption.text);
  if (entry.raw !== undefined) said.append(heardAsNote(entry.raw));
  // Kept on the caption, so a day line can be put above it if the one it stood under goes.
  said.dataset["day"] = day;
  said.title = new Date(entry.at).toLocaleString();
  items.push(said);
  const wordless = entry.reply === "" && entry.caution === null && entry.detail === undefined;
  if (wordless && entry.steps.length === 0) {
    // Stopped before she said or did anything: what was asked is still part of the record.
    const stopped = logItem("log-note");
    stopped.textContent = "Stopped before she answered.";
    items.push(stopped);
  }
  if (entry.steps.length > 0) {
    const list = document.createElement("ol");
    list.className = "log-steps";
    list.append(...entry.steps.map((step) => stepElement(step)));
    const holder = logItem("log-steps-holder");
    holder.append(list);
    items.push(holder);
  }
  if (!wordless) {
    items.push(herElement(entry));
  } else if (entry.replyId !== undefined) {
    // Her card can still come for it, after the entry was drawn.
    keepNewest(wordlessEntries, entry.replyId, { entry, nodes: items });
  }
  return items;
}

/** Her balloon in an exchange: her words, the card under them, the caution, the mark, the meta. */
function herElement(entry: LogEntry): HTMLLIElement {
  const words = document.createElement("div");
  words.className = entry.isError ? "reply is-error" : "reply";
  words.innerHTML = renderMarkdown(entry.reply);
  enhanceCodeBlocks(words, (code) => bridge.copyText(code));
  const meta = document.createElement("div");
  meta.className = "log-meta";
  const time = document.createElement("time");
  time.dateTime = new Date(entry.at).toISOString();
  time.textContent = clockTime(entry.at);
  meta.append(time);
  // Her words' Copy: an entry that is her card alone has none to copy, and its items have theirs.
  if (entry.reply.trim() !== "") {
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "copy";
    copy.textContent = "Copy";
    copy.addEventListener("click", () => {
      bridge.copyText(entry.reply);
      copy.textContent = "Copied";
      window.setTimeout(() => (copy.textContent = "Copy"), 1400);
    });
    meta.append(copy);
  }
  // Her words, the card, the caution, then the Not read aloud mark, then the time and Copy line.
  const her = herItem(words, entry.caution, meta);
  if (entry.detail !== undefined) words.after(cardFor(entry.detail));
  // What a reply asked with his marks weighed (8A, R66a), after her card: a card that comes later
  // goes straight under her words, so the order holds.
  if (entry.marked !== undefined) {
    (her.querySelector(":scope > .detail-card") ?? words).after(
      marksAskedWithElement(entry.marked),
    );
  }
  if (entry.replyId !== undefined) {
    her.dataset["replyId"] = entry.replyId;
    if (unspokenReplies.has(entry.replyId)) her.insertBefore(notReadAloudMark(), meta);
  }
  return her;
}

function notReadAloudMark(): HTMLParagraphElement {
  const mark = document.createElement("p");
  mark.className = "not-read-aloud";
  mark.textContent = "Not read aloud";
  return mark;
}

/** Her speech for a reply was dropped before its end: its entry says so, under the reply, once. */
function markNotReadAloud(replyId: string): void {
  unspokenReplies.add(replyId);
  for (const oldest of unspokenReplies) {
    if (unspokenReplies.size <= MAX_UNSPOKEN_REPLIES) break;
    unspokenReplies.delete(oldest);
  }
  const her = logHerFor(replyId);
  if (!her || her.querySelector(":scope > .not-read-aloud")) return;
  her.insertBefore(notReadAloudMark(), her.querySelector(":scope > .log-meta"));
}

/** Her balloon in the log for the reply with this id, if it has been drawn. */
function logHerFor(replyId: string): HTMLElement | undefined {
  return [...logList.querySelectorAll<HTMLElement>(".log-her")].find(
    (element) => element.dataset["replyId"] === replyId,
  );
}

/** Keeps `value` under `key`, and only the newest MAX_KEPT_CARDS of them. */
function keepNewest<T>(kept: Map<string, T>, key: string, value: T): void {
  kept.set(key, value);
  for (const oldest of kept.keys()) {
    if (kept.size <= MAX_KEPT_CARDS) break;
    kept.delete(oldest);
  }
}

function cardFor(detail: Detail): HTMLElement {
  return detailCard(detail.items, detail.more, bridge);
}

/**
 * Her tools' words for reply `replyId` (8B-3b). Desktop main sends them after an async step, so
 * they can come after `reply-end` and after the entry was drawn: they find the reply by its id,
 * under her live words while it is shown, and in its log entry, now or when it is drawn. Words for
 * a reply that is neither are dropped.
 */
function showDetail(replyId: string, detail: Detail): void {
  if (detail.items.length === 0) return;
  if (entryInProgress?.replyId === replyId) keepNewest(detailsByReply, replyId, detail);
  else cardInLog(replyId, detail);
  if (replyId !== liveReplyId || liveCard !== null) return;
  liveCard = cardFor(detail);
  reply.after(liveCard);
  showBalloon();
}

/** A card for an entry already drawn: straight under her words, or as her balloon if she had none. */
function cardInLog(replyId: string, detail: Detail): void {
  const her = logHerFor(replyId);
  if (her) {
    if (her.querySelector(":scope > .detail-card")) return;
    her.querySelector(":scope > .reply")?.after(cardFor(detail));
  } else {
    const drawn = wordlessEntries.get(replyId);
    const last = drawn?.nodes.at(-1);
    if (!drawn || !last?.isConnected) return;
    wordlessEntries.delete(replyId);
    const added = herElement({ ...drawn.entry, detail });
    last.after(added);
    drawn.nodes.push(added);
    // The newest exchange's actions go on her balloon, as for any entry.
    if (latestTurnNodes === drawn.nodes) attachLatestTurnActions(drawn.nodes);
  }
  if (logPinned) logList.scrollTop = logList.scrollHeight;
}

function dropLiveCard(): void {
  liveCard?.remove();
  liveCard = null;
}

function attachLatestTurnActions(nodes: HTMLLIElement[]): void {
  latestTurnActionsBar?.remove();
  latestTurnActionsBar = null;
  latestTurnNodes = nodes;
  const target = [...nodes].reverse().find((n) => n.classList.contains("log-her") || n.classList.contains("log-said"));
  if (!target || target.classList.contains("is-event")) return;
  const bar = document.createElement("div");
  bar.className = "log-turn-actions";
  const wrap = document.createElement("div");
  wrap.className = "reply-overflow-wrap";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "copy reply-overflow-btn";
  toggle.textContent = "⋯";
  toggle.setAttribute("aria-haspopup", "menu");
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-label", "Turn actions");
  const menu = document.createElement("div");
  menu.className = "reply-overflow-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  toggle.addEventListener("click", (event) => {
    event.stopPropagation();
    const opening = menu.hidden;
    menu.hidden = !opening;
    toggle.setAttribute("aria-expanded", String(opening));
  });
  const editResend = document.createElement("button");
  editResend.type = "button";
  editResend.className = "copy";
  editResend.setAttribute("role", "menuitem");
  editResend.textContent = "Edit & Resend";
  editResend.addEventListener("click", () => {
    menu.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    void handleForgetLastTurn(true);
  });
  const forgetBtn = document.createElement("button");
  forgetBtn.type = "button";
  forgetBtn.className = "copy";
  forgetBtn.setAttribute("role", "menuitem");
  forgetBtn.textContent = "Forget Last Turn";
  forgetBtn.addEventListener("click", () => {
    menu.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    void handleForgetLastTurn(false);
  });
  menu.append(editResend, forgetBtn);
  wrap.append(toggle, menu);
  bar.append(wrap);
  target.append(bar);
  latestTurnActionsBar = bar;
}

/**
 * Whether the list is following its newest entry. Only the user scrolling back up stops
 * that. The list is also squeezed, sometimes to nothing, while a question is up: that
 * leaves it short of its end without anyone having scrolled, and it must come back
 * showing its end. Being squeezed never moves the list up, which is how the two are told apart.
 */
let logPinned = true;
let logLastTop = 0;
logList.addEventListener(
  "scroll",
  () => {
    const top = logList.scrollTop;
    if (logList.clientHeight > 0) {
      if (top + logList.clientHeight >= logList.scrollHeight - 40) logPinned = true;
      else if (top < logLastTop) logPinned = false;
    }
    logLastTop = top;
  },
  { passive: true },
);
new ResizeObserver(() => {
  if (logPinned) logList.scrollTop = logList.scrollHeight;
}).observe(logList);

/** Shows the newest entry, and keeps to it. */
function logToEnd(): void {
  logPinned = true;
  logList.scrollTop = logList.scrollHeight;
}

function logItemKind(item: Element): LogItemKind {
  if (item.classList.contains("log-day")) return { kind: "day" };
  if (!item.classList.contains("log-said")) return { kind: "other" };
  const day = item instanceof HTMLElement ? item.dataset["day"] : undefined;
  return day === undefined ? { kind: "said" } : { kind: "said", day };
}

function appendEntry(entry: LogEntry): void {
  relabelDays();
  const nodes = entryElements(entry);
  logList.append(...nodes);
  attachLatestTurnActions(nodes);
  entriesShown += 1;
  // The page holds the recent ones; her archive holds the rest.
  while (entriesShown > MAX_LOG_ENTRIES) {
    // The oldest exchange goes whole. If the next one was on the same day it stood under
    // the same day line, which has just gone: it gets one of its own.
    const { remove, dayLineFor } = trimOldest([...logList.children].map(logItemKind));
    if (remove === 0) break;
    for (let gone = 0; gone < remove; gone++) logList.firstElementChild?.remove();
    if (dayLineFor !== null) logList.prepend(dayLine(dayLineFor));
    entriesShown -= 1;
  }
  if (logPinned) logList.scrollTop = logList.scrollHeight;
}

/** Puts the latest exchanges of earlier sessions above this one's, the first time the log is opened. */
async function loadHistory(): Promise<void> {
  if (historyLoaded) return;
  historyLoaded = true;
  const ticket = historyAsked.begin();
  let past: PastExchange[] = [];
  try {
    past = await bridge.history();
  } catch (error) {
    console.error(error);
  }
  // Asked for before the conversations were forgotten: it holds what was just erased.
  if (!historyAsked.isLatest(ticket)) return;
  const earlier = past.filter((exchange) => Date.parse(exchange.at) < sessionStartedAt);
  if (earlier.length === 0) return;
  const sessionItems = [...logList.children];
  const sessionLastDay = lastDayKey;
  logList.replaceChildren();
  lastDayKey = "";
  entriesShown = 0;
  let lastPastNodes: HTMLLIElement[] = [];
  for (const exchange of earlier) {
    lastPastNodes = entryElements({
      at: Date.parse(exchange.at),
      said: exchange.said,
      origin: { kind: "here" },
      reply: exchange.reply,
      steps: [],
      caution: null,
      isError: false,
    });
    logList.append(...lastPastNodes);
    entriesShown += 1;
  }
  // Then a line, and what has been said since she was started. That line stands in for
  // the day line this session began with.
  const line = logItem("log-day");
  line.textContent = "This session";
  const firstSaid = sessionItems.findIndex((item) => !item.classList.contains("log-day"));
  logList.append(line, ...(firstSaid === -1 ? [] : sessionItems.slice(firstSaid)));
  const sessionEntries = sessionItems.filter((item) => item.classList.contains("log-said"));
  if (sessionEntries.length === 0 && lastPastNodes.length > 0) {
    attachLatestTurnActions(lastPastNodes);
  }
  entriesShown += sessionEntries.length;
  // The line stands for today until something is said on another day.
  lastDayKey = sessionEntries.length > 0 ? sessionLastDay : dayKey(Date.now());
  relabelDays();
  logToEnd();
}

/** Past conversations were erased on purpose: nothing of them stays on the page either. */
function forgetLog(): void {
  resetAiReportDialog();
  historyAsked.callOff();
  latestTurnNodes = [];
  latestTurnActionsBar = null;
  logList.replaceChildren();
  detailsByReply.clear();
  wordlessEntries.clear();
  entriesShown = 0;
  lastDayKey = "";
  historyLoaded = false;
  if (logOpen) void loadHistory();
}

/** Called when a reply is over: what was said, what she did and what she answered become one entry. */
function finishEntry(): void {
  const started = entryInProgress;
  entryInProgress = null;
  if (!started) return;
  const cautionText = caution.hidden ? null : (caution.textContent ?? "");
  // A question still open when the reply ended was never settled, so it is no step.
  const settled = steps.filter((step) => step.kind !== "asking");
  const worth = worthLogging({
    said: started.said,
    reply: replyText,
    steps: settled.length,
    caution: cautionText,
  });
  const detail = started.replyId === undefined ? undefined : detailsByReply.get(started.replyId);
  if (!worth && detail === undefined) return;
  appendEntry({
    at: started.at,
    said: started.said,
    ...(started.raw === undefined ? {} : { raw: started.raw }),
    origin: started.origin,
    reply: replyText,
    steps: settled,
    caution: cautionText,
    isError: reply.classList.contains("is-error"),
    replyId: started.replyId,
    detail,
    marked: started.marked,
  });
  liveIsLogged = true;
}

let resetAiReportDialog: () => void = () => undefined;
let refreshAiReportOnNewReply: () => void = () => undefined;

/** Clears what is live. In the panel a finished reply is already in the list above. */
function clearLive(): void {
  // Never wipe an open AI report dialog on log-panel idle or log open; explicit Forget handles hard resets.
  refreshAiReportOnNewReply();
  setReply("");
  setHeard(null);
  clearSteps();
  toolReceiptsHud.clear();
  dropLiveCard();
  liveReplyId = null;
  logLive.hidden = !liveHasContent();
}

function openLog(): void {
  if (logOpen) return;
  logOpen = true;
  logToggle.setAttribute("aria-pressed", "true");
  logPanel.hidden = false;
  // What is live moves to the foot of the panel, and so does the message box.
  logLive.append(live);
  logAsk.append(askForm);
  balloon.hidden = true;
  askForm.hidden = false;
  grip.hidden = false;
  // A finished reply is in the list above, so it is not shown twice. Anything else that is
  // up (her reply in progress, a question, the notice) comes along to the foot of the panel.
  if (liveIsLogged && !busy && permissionQueue.length === 0) clearLive();
  else if (entryInProgress?.said) {
    setHeard(heardLine(entryInProgress.said, entryInProgress.origin), entryInProgress.raw);
  }
  logLive.hidden = !liveHasContent();
  updateLayout();
  relabelDays();
  void loadHistory();
  logToEnd();
  askInput.focus();
}

function closeLog(): void {
  if (!logOpen) return;
  logOpen = false;
  logToggle.setAttribute("aria-pressed", "false");
  logPanel.hidden = true;
  balloon.append(live);
  windowBoxElement.append(askForm);
  askForm.hidden = true;
  balloon.hidden = !liveHasContent();
  updateLayout();
}

logToggle.addEventListener("click", () => (logOpen ? closeLog() : openLog()));
element("log-close").addEventListener("click", closeLog);

const logHead = logPanel.querySelector<HTMLElement>(".log-head");
logHead?.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || (event.target as Element | null)?.closest("button")) return;
  if (!magneticChat) initMagneticChat();
  magneticDragActive = true;
  magneticDragPointerId = event.pointerId;
  magneticChat?.beginDrag(
    event.clientX,
    event.clientY,
    event.timeStamp || performance.now(),
  );
  applyMagneticChatToLogPanel();
});
window.addEventListener("pointermove", (event) => {
  if (!magneticDragActive || !magneticChat) return;
  if (magneticDragPointerId !== null && event.pointerId !== magneticDragPointerId) return;
  magneticChat.updateDrag(
    event.clientX,
    event.clientY,
    event.timeStamp || performance.now(),
    currentStageRect(),
    currentWorkAreas(),
  );
  applyMagneticChatToLogPanel();
});
const finishMagneticDrag = (event: PointerEvent): void => {
  if (!magneticDragActive || !magneticChat) return;
  if (magneticDragPointerId !== null && event.pointerId !== magneticDragPointerId) return;
  magneticDragActive = false;
  magneticDragPointerId = null;
  magneticChat.endDrag(currentStageRect(), currentWorkAreas());
  applyMagneticChatToLogPanel();
  bridge.saveMagneticChatState?.(magneticChat.serialize());
};
window.addEventListener("pointerup", finishMagneticDrag);
window.addEventListener("pointercancel", finishMagneticDrag);
windowBox.onSizeChange(() => {
  if (!magneticChat) return;
  magneticChat.onStageMoved(currentStageRect(), currentWorkAreas());
  applyMagneticChatToLogPanel();
});

// ---------- typing to her ----------

const sentBefore: string[] = [];
let recallIndex = -1;
/** How many messages this window has sent her. The app counts them as they arrive. */
let typedSent = 0;

function growInput(): void {
  askInput.style.height = "auto";
  askInput.style.height = `${Math.min(askInput.scrollHeight, 116)}px`;
  askForm.dataset["typing"] = String(askInput.value.trim() !== "");
  updateLayout();
}

function openAsk(): void {
  if (!logOpen) {
    askForm.hidden = false;
    grip.hidden = true;
  }
  growInput();
  askInput.focus();
  updateLayout();
}

function closeAsk(): void {
  if (logOpen) return; // in the panel the box is always there
  askForm.hidden = true;
  grip.hidden = false;
  updateLayout();
}

function renderAttachments(): void {
  attachmentsContainer.hidden = pendingAttachments.length === 0;
  attachmentsContainer.replaceChildren(
    ...pendingAttachments.map((att, idx) => {
      const chip = document.createElement("span");
      chip.className = "attachment-chip";
      chip.title = att.path;
      const label = document.createElement("span");
      label.textContent = `${att.kind === "image" ? "Img:" : "Doc:"} ${att.name}`;
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "attachment-remove";
      rm.textContent = "×";
      rm.setAttribute("aria-label", `Remove ${att.name}`);
      rm.addEventListener("click", () => {
        pendingAttachments.splice(idx, 1);
        renderAttachments();
      });
      chip.append(label, rm);
      return chip;
    }),
  );
  updateLayout();
}

function sendMessage(text: string): void {
  const message =
    pendingAttachments.length > 0 ? formatAttachedPrompt(text, pendingAttachments) : text.trim();
  if (!message) return;
  pendingAttachments.length = 0;
  renderAttachments();
  if (sentBefore[sentBefore.length - 1] !== message) sentBefore.push(message);
  if (sentBefore.length > 50) sentBefore.shift();
  recallIndex = -1;
  askInput.value = "";
  growInput();
  setHeard(null);
  typedSent += 1;
  saidWaiting.here.push({ text: message, at: Date.now(), typed: typedSent });
  if (lastProactiveReplyAt !== null) {
    const delayMs = Math.max(0, Date.now() - lastProactiveReplyAt);
    if (delayMs <= 60_000) {
      bridge.reportProactiveReaction?.("reply", { delayMs });
    }
    lastProactiveReplyAt = null;
  }
  bridge.send(message);
}

askForm.addEventListener("submit", (event) => {
  event.preventDefault();
  sendMessage(askInput.value);
});

askInput.addEventListener("input", () => {
  lastTypedAt = performance.now();
  recallIndex = -1;
  growInput();
  userAttention.typed();
});
askInput.addEventListener("blur", () => userAttention.typingEnded());

askInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== "Escape") lastTypedAt = performance.now();
  // Enter sends; Shift+Enter makes a new line. Composing text (Japanese, Chinese) is left alone.
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendMessage(askInput.value);
    return;
  }
  // Up and Down walk back and forth through what was sent before, while the box holds
  // nothing of its own or something recalled.
  const recalling = recallIndex !== -1 && askInput.value === sentBefore[recallIndex];
  if (event.key === "ArrowUp" && (askInput.value === "" || recalling) && sentBefore.length > 0) {
    event.preventDefault();
    recallIndex = recallIndex === -1 ? sentBefore.length - 1 : Math.max(0, recallIndex - 1);
    askInput.value = sentBefore[recallIndex] ?? "";
    growInput();
  } else if (event.key === "ArrowDown" && recalling) {
    event.preventDefault();
    recallIndex += 1;
    if (recallIndex >= sentBefore.length) recallIndex = -1;
    askInput.value = recallIndex === -1 ? "" : (sentBefore[recallIndex] ?? "");
    growInput();
  }
});

/** A suggestion that is sent as it stands, or (ending in a space) put in the box to be finished. */
function renderChips(): void {
  const offered = [
    "How's the ship?",
    "What's on my screen?",
    "Summarize my clipboard",
    "Check my schedule today",
    "Remind me in 20 minutes to ",
  ];
  const machine = senses?.machines[0];
  if (machine) offered.push(`How is ${machine} doing?`);
  chips.replaceChildren(
    ...offered.map((text) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "chip";
      chip.textContent = text.endsWith(" ") ? `${text.trim()}…` : text;
      chip.addEventListener("click", () => {
        if (text.endsWith(" ")) {
          askInput.value = text;
          growInput();
          askInput.focus();
          askInput.setSelectionRange(text.length, text.length);
        } else {
          sendMessage(text);
        }
      });
      return chip;
    }),
  );
}

// A file dropped on her window puts its path in the message box, ready to be asked about.
function carriesFiles(event: DragEvent): boolean {
  return event.dataTransfer?.types.includes("Files") ?? false;
}
window.addEventListener("dragover", (event) => {
  if (!carriesFiles(event)) return;
  event.preventDefault();
  document.body.dataset["dropping"] = "true";
});
window.addEventListener("dragleave", (event) => {
  if (event.relatedTarget === null) delete document.body.dataset["dropping"];
});
window.addEventListener("drop", (event) => {
  delete document.body.dataset["dropping"];
  if (!carriesFiles(event)) return;
  event.preventDefault();
  const paths = [...(event.dataTransfer?.files ?? [])]
    .map((file) => bridge.pathForFile(file))
    .filter((path) => path !== "")
    .slice(0, 8);
  if (paths.length === 0) return;
  void bridge.handleDroppedFiles(paths).then((res) => {
    for (const att of res.attachments) {
      if (!pendingAttachments.some((existing) => existing.path === att.path) && pendingAttachments.length < 6) {
        pendingAttachments.push(att);
      }
    }
    renderAttachments();
    if (res.attachments.length > 0) {
      openAsk();
      askInput.focus();
    }
    const notices: string[] = [];
    if (res.avatarsLoaded.length > 0) {
      notices.push(`Loaded avatar: ${res.avatarsLoaded.join(", ")}.`);
    }
    if (res.calendarAdded.length > 0) {
      notices.push(`Added calendar to agenda: ${res.calendarAdded.join(", ")}.`);
    }
    if (res.notes.length > 0) {
      notices.push(...res.notes);
    }
    if (notices.length > 0) {
      if (busy || permissionQueue.length > 0) {
        caution.textContent = notices.join(" ");
        caution.hidden = false;
        showBalloon();
      } else {
        setReply(notices.join("\n\n"));
      }
    }
  });
});

window.addEventListener("keydown", (event) => {
  if (event.key.toLowerCase() === "l" && event.ctrlKey && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    if (logOpen) closeLog();
    else openLog();
    return;
  }
  if (event.key !== "Escape") return;
  // While text is being composed (Japanese, Chinese), Escape belongs to the composing: it
  // closes the list of candidates, and must not also turn down a question.
  if (event.isComposing || event.keyCode === 229) return;
  // One press, one step back. A key held down must not go on to turn down the next
  // question, or stop the reply that follows the one it was pressed for.
  if (event.repeat) return;
  // Escape always means "no" or "less": the question, then her reply, then whatever is open.
  if (permissionQueue.length > 0) answerPermission("deny", "escape");
  else if (busy) bridge.interrupt();
  else if (logOpen) closeLog();
  else if (!askForm.hidden) closeAsk();
  else hideBalloon();
});

// ---------- what she is sensing ----------

const BADGES: {
  kind: string;
  shows(now: Senses, isAsleep: boolean): boolean;
  says(now: Senses, asleepFor: string | null): string;
  icon: string;
}[] = [
  {
    kind: "hands-off",
    shows: (now) => now.handsOff,
    says: () => "Hands off the controls: she can talk and look things up, and change nothing.",
    icon: '<path d="M8 11V6.5a1.5 1.5 0 0 1 3 0V10m0-4.5a1.5 1.5 0 0 1 3 0V10m0-3a1.5 1.5 0 0 1 3 0v6c0 4-2.5 7-6 7-2.6 0-4.3-1.4-5.6-4L4 13.5c-.6-1.2.9-2.4 2-1.4l2 1.9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 4l16 16" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
  },
  {
    kind: "watching",
    shows: (now) => now.watching,
    says: () => "Keeping an eye on the screen: she knows which window you are in.",
    icon: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><circle cx="12" cy="12" r="3" fill="currentColor"/>',
  },
  {
    kind: "hearing-pc",
    shows: (now) => now.hearingPc,
    says: () => "Remembering the last minute and a half of what the PC played.",
    icon: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.6 7.6 0 0 1 0 11" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
  },
  {
    kind: "live-subtitles",
    shows: (now) => now.liveSubtitles === true,
    says: () =>
      "Live subtitles & translation are on: click-through RAM-only captions (zero audio or captions saved).",
    icon: '<rect x="2.5" y="5" width="19" height="14" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M10 10.2a2.2 2.2 0 1 0 0 3.6M16.5 10.2a2.2 2.2 0 1 0 0 3.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  },
  {
    kind: "webcam-presence",
    shows: (now) => now.webcamPresence === true && now.hologramMode !== true,
    says: () =>
      "Webcam presence is on: local RAM-only head parallax (zero frames saved or uploaded).",
    icon: '<path d="M3.5 7.5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1.8l3.5-2.1a.8.8 0 0 1 1.2.7v8.2a.8.8 0 0 1-1.2.7L16.5 14.7v1.8a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/>',
  },
  {
    kind: "hologram-mode",
    shows: (now) => now.hologramMode === true,
    says: () =>
      "Hologram Mode is on: local RAM-only off-axis 3D camera & eye contact (zero frames or titles saved).",
    icon: '<path d="M12 3L4 7.5v9L12 21l8-4.5v-9L12 3z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M4 7.5L12 12l8-4.5M12 12v9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  },
  {
    kind: "window-perching",
    shows: (now) => now.windowPerching === true,
    says: () =>
      "Window Perching is on: sitting on the active window's title bar and dodging the cursor (geometry-only in RAM).",
    icon: '<rect x="3" y="7" width="18" height="13" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M3 11h18M9 7V4.5a1.5 1.5 0 0 1 3 0V7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  },
  {
    kind: "station",
    shows: (now) => now.station.open,
    says: (now) =>
      now.station.paired === 0
        ? "Open to your other devices. None is paired yet."
        : `Open to your other devices: ${now.station.paired} paired.`,
    icon: '<rect x="7" y="3" width="10" height="18" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.9"/><path d="M10.5 17.5h3" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
  },
  {
    kind: "waiting-for-name",
    shows: (now) => now.waitingForName,
    says: () => "The microphone stays on, waiting for her name.",
    icon: '<path d="M7.5 20c2.2 1.4 4.6.3 5.2-2.2.5-2 2.8-2.8 3.6-5A6.2 6.2 0 1 0 4.8 10" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/><path d="M8.2 10a2.8 2.8 0 0 1 5.6 0c0 1.2-1.3 1.5-1.8 2.6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
  },
  {
    kind: "do-not-disturb",
    shows: (now) => now.doNotDisturb,
    says: () => "Do not disturb: she only speaks first about things you asked to be told.",
    icon: '<path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z" fill="currentColor"/>',
  },
  {
    kind: "asleep",
    shows: (_now, isAsleep) => isAsleep,
    says: (_now, forGame) =>
      forGame
        ? `Resting: she gave the graphics card back to ${forGame}. She wakes when spoken to.`
        : "Her brain is put away to free the graphics card. She wakes when spoken to.",
    icon: '<path d="M5 7h6l-6 7h6M13.5 12h5l-5 6h5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  },
];

function renderBadges(): void {
  const now = senses;
  if (!now) {
    badges.replaceChildren();
    return;
  }
  badges.replaceChildren(
    ...BADGES.filter((badge) => badge.shows(now, asleep)).map((badge) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "badge";
      button.dataset["kind"] = badge.kind;
      const words = `${badge.says(now, asleepFor)} Click for Settings.`;
      button.title = words;
      button.setAttribute("aria-label", words);
      // The icons are fixed drawings written above; nothing from outside goes into them.
      button.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">${badge.icon}</svg>`;
      if (badge.kind === "station" && now.station.paired > 0) {
        const count = document.createElement("span");
        count.className = "badge-count";
        count.textContent = String(now.station.paired);
        button.append(count);
      }
      button.addEventListener("click", () => bridge.openSettings());
      return button;
    }),
  );
}

function webcamPauseMessage(reason: Exclude<WebcamPauseReason, null>): string {
  switch (reason) {
    case "hands-off":
      return "Paused while Hands-Off is active (camera released).";
    case "screen-locked":
      return "Paused while the screen is locked or suspended (camera released).";
    case "game-mode":
      return "Paused during Game Mode (camera released).";
    case "hidden":
      return "Paused while the avatar window is hidden (camera released).";
  }
}

function reportWebcamStatus(status: WebcamPresenceStatus): void {
  const key = `${status.enabled}|${status.state}|${status.present}|${status.pauseReason ?? ""}|${status.detail}`;
  if (key === lastReportedWebcamKey) return;
  lastReportedWebcamKey = key;
  bridge.reportWebcamStatus?.(status);
}

function effectiveWebcamPauseReason(): WebcamPauseReason {
  if (senses?.handsOff) return "hands-off";
  if (webcamPausedReason) return webcamPausedReason;
  if (!stageVisible || docHidden) return "hidden";
  return null;
}

function isCameraPipelineDesired(): boolean {
  return webcamPresenceEnabled || hologramModeEnabled;
}

function syncWebcamPresence(): void {
  if (stageUnloading) return;
  const cameraDesired = isCameraPipelineDesired();
  const pauseReason = effectiveWebcamPauseReason();
  const shouldRun = cameraDesired && pauseReason === null;
  if (!stage) {
    if (cameraDesired) {
      reportWebcamStatus({
        enabled: true,
        state: pauseReason ? "paused" : "unavailable",
        detail: pauseReason ? webcamPauseMessage(pauseReason) : "3D stage is unavailable.",
        present: false,
        pauseReason,
      });
    } else if (lastReportedWebcamKey !== "") {
      reportWebcamStatus({
        enabled: false,
        state: "off",
        detail: "Off (RAM-only — zero frames written to disk or uploaded).",
        present: false,
        pauseReason: null,
      });
    }
    return;
  }

  stage.setHologramModeEnabled(hologramModeEnabled && pauseReason === null);
  if (
    hologramModeEnabled &&
    typeof Worker === "function" &&
    typeof stage.getHologramWebcamDriver === "function" &&
    typeof stage.attachHologramWebcamDriver === "function" &&
    !stage.getHologramWebcamDriver()
  ) {
    stage.attachHologramWebcamDriver(ensureHologramWebcamDriver());
  }
  if (hologramWebcamDriver) {
    void hologramWebcamDriver
      .setGuardState({
        handsOff: Boolean(senses?.handsOff),
        gameMode: pauseReason === "game-mode",
        screenLocked: pauseReason === "screen-locked",
        hidden: !stageVisible || docHidden,
        resourcePressure: webcamResourcePressure,
      })
      .catch(() => undefined);
  }

  if (shouldRun) {
    if (!webcamActiveDesired) {
      webcamActiveDesired = true;
      void stage.setWebcamPresenceEnabled(true);
    }
    return;
  }

  const currentStageStatus = stage.getWebcamPresenceStatus();
  const wasActive = webcamActiveDesired || currentStageStatus.state !== "off";
  webcamActiveDesired = false;

  if (cameraDesired && pauseReason !== null) {
    const pauseDetail = webcamPauseMessage(pauseReason);
    if (
      wasActive ||
      currentStageStatus.state !== "paused" ||
      currentStageStatus.pauseReason !== pauseReason
    ) {
      void stage.setWebcamPresenceEnabled(false, { pauseReason, pauseDetail });
    }
    reportWebcamStatus({
      enabled: true,
      state: "paused",
      detail: pauseDetail,
      present: false,
      pauseReason,
    });
  } else {
    if (wasActive) {
      void stage.setWebcamPresenceEnabled(false);
    }
    if (!cameraDesired && (wasActive || lastReportedWebcamKey !== "")) {
      reportWebcamStatus({
        enabled: false,
        state: "off",
        detail: "Off (RAM-only — zero frames written to disk or uploaded).",
        present: false,
        pauseReason: null,
      });
    }
  }
}

function onPresence(presence: Presence): void {
  stageVisible = presence.visible;
  webcamPausedReason = presence.webcamPausedReason ?? null;
  stage?.setVisible(presence.visible);
  stage?.setAsleep(presence.asleep || quietMode);
  asleep = presence.asleep;
  asleepFor = presence.asleep ? (presence.asleepFor ?? null) : null;
  activeJobsCount = presence.activeJobs ?? 0;
  if (presence.activeGrants !== undefined) {
    grantShield?.setActiveCount(presence.activeGrants);
  }
  if (presence.contextTainted !== undefined) {
    setContextTainted(presence.contextTainted);
  }
  attachedToDaemon = presence.attached === true;
  senses = presence.senses;
  liveSubtitlesActive = presence.senses.liveSubtitles === true;
  stage?.setHandsOff?.(presence.senses.handsOff === true);
  voice.setHotplugBlockedState({ handsOff: presence.senses.handsOff });
  syncWebcamPresence();
  syncControlsIsland();
  renderBadges();
  renderChips();
  updateStatusPill();
}

// ---------- her brain's events ----------

function setMood(mood: Mood): void {
  stage?.setMood(mood);
  document.body.dataset["mood"] = mood;
}

function onBrainEvent(event: BrainEvent): void {
  const rawEvent: unknown = event;
  if (isToolReceiptsBrainEvent(rawEvent)) {
    const shown = toolReceiptsHud.setReceipts(rawEvent.receipts);
    if (shown > 0) {
      showBalloon();
      syncLiveFooterVisibility();
    }
    return;
  }
  switch (event.type) {
    case "status":
      busy = event.state === "thinking";
      stage?.setThinking(busy && replyText === "");
      if (event.state === "thinking") {
        if (editCutIn) finishEntry();
        editCutIn = false;
        lastProactiveReplyAt = event.initiated ? Date.now() : null;
        replyStartTally.newReply(event.reply ?? null);
        toolReceiptsHud.clear();
        stage?.resetSpeechChoreography?.();
        stage?.setWhisperPeek?.(false);
        syncLiveFooterVisibility();
        window.clearTimeout(faceResetTimer);
        // What was said to her is matched to this reply: from the PC or from another device,
        // each from its own list. A thing she brings up herself has none.
        entryInProgress = {
          at: Date.now(),
          ...takeSaid(saidWaiting, event, Date.now()),
          replyId: event.reply,
        };
        replyAloud.textContent = "";
        setReply("");
        dropLiveCard();
        liveReplyId = event.reply ?? null;
        clearSteps();
        if (logOpen) {
          setHeard(heardLine(entryInProgress.said, entryInProgress.origin), entryInProgress.raw);
        }
        labelBeforeWaiting = undefined;
        setActivity("Thinking");
      } else {
        held = false;
        editCutIn = false;
        replyStartTally.reset();
        labelBeforeWaiting = undefined;
        stage?.resetSpeechChoreography?.();
        setActivity(null);
        reply.classList.remove("is-streaming");
        finishEntry();
        syncLiveFooterVisibility();
        if (logOpen) clearLive();
        else if (!liveHasContent()) hideBalloon();
        window.clearTimeout(faceResetTimer);
        faceResetTimer = window.setTimeout(() => setMood("neutral"), IDLE_FACE_RESET_MS);
      }
      updateStatusPill();
      break;
    case "setup":
      // Zero-wait Avatar-First Day-1 Wake-Up greeting while the local brain downloads or warms up.
      latestSetupState = {
        stage: event.stage,
        label: event.label,
        progress: event.progress,
      };
      if (event.stage === "downloading") {
        if (!wakeupChimePlayed) {
          wakeupChimePlayed = true;
          stage?.setMood("happy");
          stage?.play("wave");
          voice.playWakeUpChime();
        }
        const percent = event.progress === null ? "" : ` ${Math.floor(event.progress * 100)}%`;
        setActivity(`Downloading her brain${percent}. This happens once.`);
        renderWakeUpGreeting();
      } else if (event.stage === "loading") {
        setActivity("Waking up");
        renderWakeUpGreeting();
      } else {
        if (!hasReceivedReply && wakeupChimePlayed) {
          stage?.play("wave");
          stage?.setMood("happy");
        }
        renderWakeUpGreeting();
        if (busy) setActivity("Thinking");
      }
      break;
    case "reply-start":
      hasReceivedReply = true;
      renderWakeUpGreeting();
      refreshAiReportOnNewReply();
      // A nod only when a tool of hers really did something (G32), and none beside an error card (G37).
      if (replyStartTally.take(event.cardError === true) === "success") {
        stage?.applyToolOutcomeChoreography?.("success");
      }
      stage?.resetSpeechChoreography?.();
      setReply("");
      // Asked with his marks (8A, R66a): the entry keeps their labels, shown places and evidence.
      if (entryInProgress) {
        const marked = marksAskedWith(event.marked);
        if (marked !== null) entryInProgress.marked = marked;
      }
      break;
    case "text":
      replyText += event.delta;
      reply.classList.toggle("is-streaming", busy);
      stage?.setThinking(false);
      stage?.talk();
      stage?.processSpeechTextDelta?.(event.delta);
      showBalloon();
      queueRender();
      break;
    case "reply-end":
      reply.classList.remove("is-streaming");
      // The whole reply, read out once now that it is finished.
      reply.innerHTML = renderMarkdown(replyText);
      enhanceCodeBlocks(reply, (code) => bridge.copyText(code));
      syncLiveFooterVisibility();
      replyAloud.textContent = reply.textContent ?? "";
      break;
    case "mood":
      setMood(event.mood);
      break;
    case "activity":
      // A tool is about to run: it joins the trail, and is what she is doing right now.
      replyStartTally.stepShown();
      runningStep = stepDone(steps, event.label);
      stepsChanged();
      setActivity(event.label);
      stage?.applyToolActivityChoreography?.(event.label);
      break;
    case "activity-ended":
      // How the tool behind that step ended: one that did nothing is not shown as done.
      if (stepEnded(runningStep, event.ok)) stepsChanged();
      runningStep = null;
      replyStartTally.stepEnded(event.ok);
      break;
    case "waiting":
      // A long read of her brain's: the status line says so, and how far she has read. It never
      // joins the trail, and what it said before comes back once her reply begins.
      if (event.label !== null) {
        if (labelBeforeWaiting === undefined) labelBeforeWaiting = currentActivityLabel;
        setActivity(waitingLabel(event.label, event.progress));
      } else if (labelBeforeWaiting !== undefined) {
        const before = labelBeforeWaiting;
        labelBeforeWaiting = undefined;
        setActivity(busy ? before : null);
      }
      break;
    case "permission":
      permissionQueue.push(event.request);
      // A question is a step of its own, and stays off the trail until it is answered.
      stepAsked(steps, event.request.id, event.request.title);
      stage?.triggerEventReaction("approval-needed");
      showNextPermission();
      break;
    case "permission-resolved": {
      const index = permissionQueue.findIndex((request) => request.id === event.id);
      const [resolved] = index === -1 ? [] : permissionQueue.splice(index, 1);
      if (resolved) {
        // How it ended is her brain's word; what was pressed here only tells a no from silence.
        stepAnswered(
          steps,
          resolved.id,
          event.allowed,
          answeredPermissions.get(resolved.id),
          event.reason,
        );
        answeredPermissions.delete(resolved.id);
        stepsChanged();
      }
      // His yes is acknowledged with a nod; his no is a step that did nothing.
      replyStartTally.answered(event.allowed);
      stage?.applyToolOutcomeChoreography?.(event.allowed ? "success" : "denied");
      showNextPermission();
      break;
    }
    case "hold":
      if (event.state === "held") {
        held = true;
        heldSince = Date.now();
      } else {
        // A window reloaded while held never saw the pause begin, so it has no start to go by.
        if (held) settleWaiting(saidWaiting, event.how, heldSince, attachedToDaemon);
        held = false;
        if (event.how === "edit") editCutIn = true;
      }
      updateStatusPill();
      break;
    case "caution":
      caution.textContent = event.message;
      caution.hidden = false;
      showBalloon();
      stage?.play("shake");
      break;
    case "marks":
      showMarks(event.view);
      break;
    case "detail":
      showDetail(event.reply, { items: event.items, more: event.more });
      // An error noted after she nodded: the nod is not her last word beside it (G37).
      if (replyStartTally.lateErrorCard(event.reply, event.items)) {
        stage?.applyToolOutcomeChoreography?.("error");
      }
      break;
    case "error":
      replyStartTally.reset();
      setReply(`Something went wrong: ${event.message}`, true);
      setMood("worried");
      stage?.applyToolOutcomeChoreography?.("error");
      break;
  }
}

// ---------- talking with her ----------

const voice = new VoiceIO({
  onMicAudio: (samples) => bridge.sendAudio(samples),
  onSpeakingChange: (speaking) => {
    bridge.setSpeaking(speaking);
    if (!speaking) stage?.clearVisemes?.();
  },
  onLevel: (level) => stage?.setVoiceLevel(level),
  onPlaybackScheduled: (ack) => bridge.reportPlaybackAck?.(ack),
  onPlaybackStopped: (s) => bridge.reportPlaybackStopped?.(s),
  onMicHotplugState: (state) => bridge.reportMicHotplugState?.(state),
  isHotplugBlocked: () => ({ handsOff: senses?.handsOff === true }),
});

const MIC_LABELS: Record<VoiceState, string> = {
  off: "Talk to her by voice",
  starting: "Getting voice ready (the first time downloads it)",
  listening: "Listening. Click to stop",
  hearing: "Hearing you",
  transcribing: "Working out what you said",
};

function setVoiceState(state: VoiceState, forHer = false): void {
  voiceState = state;
  micButton.dataset["state"] = state;
  micButton.title = MIC_LABELS[state];
  micButton.setAttribute("aria-label", MIC_LABELS[state]);
  micButton.setAttribute("aria-pressed", String(state !== "off"));
  // She leans in while someone is speaking to her, and looks at him when it is for her.
  stage?.setListening(state === "hearing");
  userAttention.voiceState(state, forHer);
  updateStatusPill();
}

/** Switches the microphone to the state asked for, if it is not already there. */
async function setVoice(on: boolean): Promise<void> {
  if (on !== (voiceState !== "off")) await toggleVoice();
}

async function toggleVoice(): Promise<void> {
  if (voiceState !== "off") {
    voice.stopMic();
    voice.stopPlayback();
    bridge.setListening(false);
    setVoiceState("off");
    return;
  }
  try {
    setVoiceState("starting");
    await voice.startMic();
    bridge.setListening(true);
  } catch (error) {
    setVoiceState("off");
    const reason = error instanceof Error ? error.message : String(error);
    setReply(`The microphone could not be opened: ${reason}`, true);
  }
}

micButton.addEventListener("click", () => void toggleVoice());

function onVoiceEvent(event: VoiceEvent): void {
  switch (event.type) {
    case "state":
      // The app may switch voice off by itself, for example when it fails to start.
      if (event.state === "off" && voice.micOn) voice.stopMic();
      setVoiceState(event.state, event.forHer === true);
      break;
    case "addressed":
      userAttention.addressed();
      break;
    case "heard": {
      setHeard(event.from === undefined ? event.text : `${event.from}: ${event.text}`, event.raw);
      // Her name alone gets no reply, so it waits for none.
      if (event.noReply === true) {
        stage?.triggerEventReaction("wake-word");
      } else {
        const queue = event.from === undefined ? saidWaiting.here : saidWaiting.away;
        queue.push({
          text: event.text,
          at: Date.now(),
          ...(event.from === undefined ? {} : { from: event.from }),
          ...(event.raw === undefined ? {} : { raw: event.raw }),
        });
        if (queue.length > 24) queue.shift();
      }
      stage?.play("perk"); // she was spoken to: a small bounce of attention
      break;
    }
    case "audio": {
      const whisperTurn =
        typeof event.gainScale === "number" &&
        Number.isFinite(event.gainScale) &&
        event.gainScale > 0 &&
        event.gainScale <= 0.65;
      stage?.setWhisperPeek?.(whisperTurn);
      const scheduled = voice.play(event.samples, event.sampleRate, {
        ...(event.gainScale !== undefined ? { gainScale: event.gainScale } : {}),
        ...(event.chunkId !== undefined ? { chunkId: event.chunkId } : {}),
        ...(event.text ? { text: event.text } : {}),
        ...(event.streaming ? { streaming: true } : {}),
      });
      if (event.samples.length > 0 && typeof stage?.feedNeuralAudioChunk === "function") {
        void stage.feedNeuralAudioChunk(event.samples, event.sampleRate);
      }
      if (event.samples.length > 0 && typeof stage?.feedNeuralSpeechProsody === "function") {
        let sumSq = 0;
        const stride = Math.max(1, Math.floor(event.samples.length / 256));
        let count = 0;
        for (let i = 0; i < event.samples.length; i += stride) {
          const s = event.samples[i] ?? 0;
          sumSq += s * s;
          count += 1;
        }
        const level = count > 0 ? Math.min(1, Math.sqrt(sumSq / count) * 4.2) : 0.4;
        void stage.feedNeuralSpeechProsody({ speakingLevel: Math.max(0.15, level) });
      }
      if (scheduled && ((event.visemes && event.visemes.length > 0) || (event.cues && event.cues.length > 0))) {
        if (typeof stage?.enqueueVisemeChunk === "function") {
          stage.enqueueVisemeChunk({
            startAtSec: scheduled.startAtSec,
            durationSec: scheduled.durationSec,
            frames: event.visemes ?? [],
            cues: event.cues ?? [],
          });
        } else if (event.visemes && event.visemes.length > 0) {
          stage?.setVisemes?.(event.visemes, scheduled.startAtWallMs, event.cues);
        }
      }
      break;
    }
    case "stop":
      voice.stopPlayback();
      stage?.clearVisemes?.();
      stage?.setWhisperPeek?.(false);
      break;
    case "unspoken":
      markNotReadAloud(event.reply);
      break;
    case "error":
      setReply(event.message, true);
      break;
  }
}

// ---------- hover mini-toolbar, status pill, and per-model framing ----------

function syncFramingInputs(framing: ModelFraming): void {
  framingRim.value = String(framing.rimLight);
  framingOutline.value = String(framing.outlineThickness);
}

/** Her shoulders and arm reach on the canvas, so the app can plan where her hand goes. */
function reportReachGeometry(): void {
  const geometry = stage?.getReachGeometry?.();
  if (geometry) bridge.reportReachGeometry?.(geometry);
}

let reachGeometryQueued = false;
/** At most one report a frame, however fast the wheel, a slider, or a resize fires. */
function queueReachGeometryReport(): void {
  if (reachGeometryQueued) return;
  reachGeometryQueued = true;
  requestAnimationFrame(() => {
    reachGeometryQueued = false;
    reportReachGeometry();
  });
}
// On the next frame, once the stage's own resize listener has resized its engine.
windowBox.onSizeChange(() => queueReachGeometryReport());

function scheduleFramingSave(framing: ModelFraming): void {
  queueReachGeometryReport();
  if (!loadedModelHash) return;
  const targetHash = loadedModelHash;
  if (framingSaveTimer !== null) window.clearTimeout(framingSaveTimer);
  framingSaveTimer = window.setTimeout(() => {
    framingSaveTimer = null;
    bridge.saveModelFraming(targetHash, framing);
  }, 350);
}

tbPtt.addEventListener("click", () => void toggleVoice());
tbAvatarOnly.addEventListener("click", () => {
  avatarOnly = !avatarOnly;
  updateLayout();
  updateStatusPill();
});
tbQuietTuck?.addEventListener("click", () => {
  setQuietOneHour(!quietMode);
});
tbClickThrough.addEventListener("click", () => bridge.setClickThrough(!clickThrough));
tbHandsOff.addEventListener("click", () => bridge.setHandsOff(!(senses?.handsOff ?? false)));
statusStop.addEventListener("click", () => {
  bridge.interrupt();
  if (voiceState !== "off") void setVoice(false);
});

autoFrameBtn.addEventListener("click", () => {
  if (!stage) return;
  const reset = stage.autoFrame();
  syncFramingInputs(reset);
  scheduleFramingSave(reset);
});
framingReset.addEventListener("click", () => {
  if (!stage) return;
  const reset = stage.autoFrame();
  syncFramingInputs(reset);
  scheduleFramingSave(reset);
});
framingTuneToggle.addEventListener("click", () => {
  const open = Boolean(framingPopover.hidden);
  const emotePop = document.getElementById("emote-popover");
  if (open && emotePop) emotePop.hidden = true;
  framingPopover.hidden = !open;
  document.body.dataset["framingOpen"] = String(open);
  controlsIsland?.setPopoverPinned(open);
  framingTuneToggle.setAttribute("aria-expanded", String(open));
});
framingRim.addEventListener("input", () => {
  if (!stage) return;
  const updated = stage.setFraming({ rimLight: Number(framingRim.value) });
  scheduleFramingSave(updated);
});
framingOutline.addEventListener("input", () => {
  if (!stage) return;
  const updated = stage.setFraming({ outlineThickness: Number(framingOutline.value) });
  scheduleFramingSave(updated);
});

// ---------- the character: tactile touch (head-pat/cheek/torso), drag pan & CPU silhouette ----------

let stageDrag: {
  x: number;
  y: number;
  moved: boolean;
  region: "head" | "cheek" | "torso" | "none";
  patTriggered: boolean;
  shiftKey: boolean;
} | null = null;
let suppressNextStageClick = false;
let lastCheekTapAt = 0;

function activeStageCanvas(): HTMLCanvasElement {
  return canvas2d && !canvas2d.hidden ? canvas2d : canvas;
}

function normalizedCanvasCoords(clientX: number, clientY: number): { nx: number; ny: number } {
  const target = activeStageCanvas();
  const rect = target.getBoundingClientRect();
  const width = rect.width > 0 ? rect.width : target.clientWidth || 280;
  const height = rect.height > 0 ? rect.height : target.clientHeight || 430;
  return {
    nx: Math.max(0, Math.min(1, (clientX - rect.left) / width)),
    ny: Math.max(0, Math.min(1, (clientY - rect.top) / height)),
  };
}

const INTERACTIVE_UI_IDS = [
  "marks-panel",
  "balloon",
  "log",
  "ask",
  "controls-island",
  "framing-popover",
  "emote-popover",
  "mission-hud-pill",
  "status-pill",
  "mic",
  "log-toggle",
  "grip",
  "badges",
  "coach-overlay",
  "first-run",
  "remote-inference-badge",
] as const;

function isPointOverInteractiveUi(clientX: number, clientY: number): boolean {
  for (const id of INTERACTIVE_UI_IDS) {
    const el = document.getElementById(id);
    if (!el || el.hidden) continue;
    if (
      id === "controls-island" &&
      el.dataset["dockVisible"] === "false" &&
      document.body.dataset["framingOpen"] !== "true"
    ) {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      return true;
    }
  }
  return false;
}

function updateSilhouetteClickThrough(clientX: number, clientY: number): void {
  if (typeof bridge.setSilhouettePassThrough !== "function") return;
  const now = performance.now();
  if (now - lastSilhouetteCheckAt < 33) return;
  lastSilhouetteCheckAt = now;
  // Keep silhouettePassThrough strictly silhouette/UI-only: main composes userLock & perchDodging
  // independently so unlocking Click-Through Lock or finishing a perch dodge never leaves
  // silhouettePassThrough latched true.
  const decision = computeComposedIgnoreMouseEvents({
    userLock: false,
    perchDodging: false,
    windowMode,
    overInteractiveUi: isPointOverInteractiveUi(clientX, clientY),
    overAvatarSilhouette: Boolean(stage?.hitTestSilhouette?.(clientX, clientY)),
    hasModel: Boolean(stage?.hasModel),
  });
  if (decision.ignore !== lastSilhouettePassThrough) {
    lastSilhouettePassThrough = decision.ignore;
    bridge.setSilhouettePassThrough(decision.ignore);
  }
}

const onStageWheel = (event: WheelEvent): void => {
  if (!stage || !stage.hasModel) return;
  event.preventDefault();
  const scale = computeWheelZoom(stage.getFraming().scale, event.deltaY);
  const updated = stage.setFraming({ scale });
  scheduleFramingSave(updated);
};

const onStagePointerDown = (event: PointerEvent): void => {
  if (event.button !== 0 || !stage?.hasModel) return;
  const { nx, ny } = normalizedCanvasCoords(event.clientX, event.clientY);
  const region =
    typeof stage.handlePointerDown === "function"
      ? stage.handlePointerDown(nx, ny, event.timeStamp || performance.now())
      : "torso";
  stageDrag = {
    x: event.clientX,
    y: event.clientY,
    moved: false,
    region,
    patTriggered: false,
    shiftKey: event.shiftKey,
  };
};

canvas.addEventListener("wheel", onStageWheel, { passive: false });
canvas.addEventListener("pointerdown", onStagePointerDown);
canvas2d?.addEventListener("wheel", onStageWheel, { passive: false });
canvas2d?.addEventListener("pointerdown", onStagePointerDown);

window.addEventListener("pointermove", (event) => {
  const box = windowBox.box();
  const gx = ((event.clientX - box.x) / Math.max(1, box.width)) * 2 - 1;
  const gy = ((event.clientY - box.y) / Math.max(1, box.height)) * 2 - 1;
  stage?.lookAt(gx, gy);
  stage?.setDesktopCursorDirection?.(gx, -gy);
  updateSilhouetteClickThrough(event.clientX, event.clientY);
  if (!stageDrag || !stage) return;

  // Horizontal head-rub triggers tactile head-pat + 照れ blush + chime (never pans or opens chat).
  if (stageDrag.region === "head" && !stageDrag.shiftKey) {
    const { nx, ny } = normalizedCanvasCoords(event.clientX, event.clientY);
    const reaction = stage.handlePointerMove?.(nx, ny, event.timeStamp || performance.now());
    if (reaction?.kind === "head-pat") {
      stageDrag.patTriggered = true;
      suppressNextStageClick = true;
    }
    return;
  }

  const dx = event.clientX - stageDrag.x;
  const dy = event.clientY - stageDrag.y;
  if (!stageDrag.moved && Math.hypot(dx, dy) < 5) return;
  stageDrag.moved = true;
  suppressNextStageClick = true;
  stageDrag.x = event.clientX;
  stageDrag.y = event.clientY;
  const cur = stage.getFraming();
  const panned = computeDragPan(
    { offsetX: cur.offsetX, offsetY: cur.offsetY },
    dx,
    dy,
    activeStageCanvas().clientHeight || 430,
    cur.scale,
  );
  stage.setFraming(panned);
});

const finishStageDrag = (event?: PointerEvent): void => {
  if (!stageDrag) return;
  const drag = stageDrag;
  stageDrag = null;
  if (drag.moved && stage) {
    scheduleFramingSave(stage.getFraming());
    return;
  }
  if (!stage || !event) return;
  const now = event.timeStamp || performance.now();
  const { nx, ny } = normalizedCanvasCoords(event.clientX, event.clientY);
  if (drag.patTriggered) {
    stage.handlePointerUp?.(nx, ny, now);
    suppressNextStageClick = true;
    return;
  }
  if (drag.region === "cheek") {
    stage.handlePointerUp?.(nx, ny, now);
    if (now - lastCheekTapAt <= 420) {
      lastCheekTapAt = 0;
      stage.triggerPlayfulCheekReaction?.();
    } else {
      lastCheekTapAt = now;
    }
    suppressNextStageClick = true;
    return;
  }
  if (drag.region === "head") {
    const reaction = stage.handlePointerUp?.(nx, ny, now);
    if (reaction) suppressNextStageClick = true;
  }
};
window.addEventListener("pointerup", finishStageDrag);
window.addEventListener("pointercancel", () => finishStageDrag());

const onStageClick = (): void => {
  if (suppressNextStageClick) {
    suppressNextStageClick = false;
    return;
  }
  if (quietMode) setQuietOneHour(false);
  if (logOpen) askInput.focus();
  else if (askForm.hidden) openAsk();
  else closeAsk();
};
canvas.addEventListener("click", onStageClick);
canvas2d?.addEventListener("click", onStageClick);
document.documentElement.addEventListener("pointerleave", () => stage?.lookAt(0, 0));

element("import-model").addEventListener("click", () => bridge.importModel());

// ---------- start-up ----------

let loadedModelUrl: string | null = null;

async function applyState(state: AppState): Promise<void> {
  notice = state.modelCredit
    ? `${state.notice}\n\nCharacter model in use: **${state.modelCredit.name}**. Its own notes and terms:\n\n${state.modelCredit.terms}`
    : state.notice;
  fixedSize = state.fixedSize;
  clickThrough = state.clickThrough;
  applyStageCrop(state.stageCrop ?? null);
  if (state.windowMode === "solid-docked" || state.windowMode !== windowMode) {
    if (lastSilhouettePassThrough !== false) {
      lastSilhouettePassThrough = false;
      bridge.setSilhouettePassThrough?.(false);
    }
  }
  windowMode = state.windowMode;
  webcamPresenceEnabled = state.webcamPresence === true;
  hologramModeEnabled = state.hologramMode === true;
  loadedModelHash = state.modelHash;
  if (state.brainDownloading) {
    latestSetupState = {
      stage: "downloading",
      label: state.brainDownloading.label,
      progress: state.brainDownloading.progress,
    };
    if (!wakeupChimePlayed) {
      wakeupChimePlayed = true;
      stage?.setMood("happy");
      stage?.play("wave");
      voice.playWakeUpChime();
    }
    renderWakeUpGreeting();
  }
  document.body.dataset["fixed"] = String(fixedSize);
  document.body.dataset["windowMode"] = state.windowMode;
  document.body.dataset["clickThrough"] = state.clickThrough ? "true" : "false";
  stage?.setLowPowerMode(state.lowPowerStage);
  stage?.setFullFrameRate(state.stageFullFrameRate === true);
  stage?.setSolidBackdrop(state.windowMode === "solid-docked");
  if (typeof state.hologramShader === "boolean") {
    hologramShaderEnabled = state.hologramShader;
    stage?.setHologramShader?.(state.hologramShader);
  }
  syncControlsIsland();
  if (typeof state.musicReactive === "boolean") {
    stage?.setMusicReactiveEnabled?.(state.musicReactive);
  }
  const rawEmbodiment = (state as unknown as Record<string, unknown>)["stageEmbodiment"];
  if (rawEmbodiment && typeof rawEmbodiment === "object") {
    const emb = rawEmbodiment as Partial<RendererStageEmbodimentConfig>;
    if (typeof emb.oculesicsGaze === "boolean") {
      stage?.setOculesicsGazeEnabled?.(emb.oculesicsGaze);
    }
    if (typeof emb.neuralFaceGesture === "boolean") {
      stage?.configureNeuralFaceGesture?.({
        userOptIn: emb.neuralFaceGesture,
        faceEnabled: emb.neuralFaceGesture,
        gestureEnabled: emb.neuralFaceGesture,
        ...(typeof emb.gpuVramGb === "number" ? { totalVramGb: emb.gpuVramGb } : {}),
        ...(emb.gpuFreeVramGb !== undefined ? { freeVramGb: emb.gpuFreeVramGb } : {}),
        ...(emb.gpuName !== undefined ? { gpuName: emb.gpuName } : {}),
        ...(emb.audio2FaceEndpointUrl !== undefined
          ? { audio2FaceEndpointUrl: emb.audio2FaceEndpointUrl }
          : {}),
        ...(emb.gestureEndpointUrl !== undefined
          ? { gestureEndpointUrl: emb.gestureEndpointUrl }
          : {}),
      });
    }
  }
  if (state.magneticChatState !== undefined && !magneticDragActive) {
    initMagneticChat(state.magneticChatState);
  }
  syncWebcamPresence();
  const remoteBadge = document.getElementById("remote-inference-badge");
  if (remoteBadge) {
    const inf = state.inferenceBackend;
    if (inf && inf.leavesMachine) {
      remoteBadge.hidden = false;
      remoteBadge.dataset["scope"] = inf.scope;
      remoteBadge.textContent =
        inf.scope === "private-lan"
          ? `Off-PC LAN: ${inf.host ?? "LAN"}`
          : `External API: ${inf.host ?? "remote"}`;
      remoteBadge.title = `Inference is leaving this machine: ${inf.label}`;
    } else {
      remoteBadge.hidden = true;
      remoteBadge.textContent = "";
    }
  }
  updateStatusPill();
  // The invitation to import a model is only for when there is none, not for one still loading.
  firstRun.hidden = state.modelUrl !== null;
  if (!stage) {
    standIn.hidden = false;
    return;
  }
  if (state.modelUrl === null) {
    loadedModelUrl = null;
    stage.clearModel();
    standIn.hidden = false;
    return;
  }
  if (state.modelUrl === loadedModelUrl) return;
  try {
    // A load that was overtaken by a newer one (or by "Remove") must not touch the stand-in.
    if (await stage.loadModel(state.modelUrl)) {
      loadedModelUrl = state.modelUrl;
      const framing = stage.setFraming(state.modelFraming ?? DEFAULT_MODEL_FRAMING);
      syncFramingInputs(framing);
      reportReachGeometry();
      standIn.hidden = true;
      stage.play("wave"); // hello
    }
  } catch (error) {
    loadedModelUrl = null;
    const message = error instanceof Error ? error.message : String(error);
    console.error(error);
    bridge.reportModelError(message);
    standIn.hidden = false;
    setReply(`The character model could not be shown: ${message}`, true);
  }
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function wireEmotePopover(): void {
  const toggleBtn = document.getElementById("emote-popover-toggle");
  const popover = document.getElementById("emote-popover");
  const idleSelect = document.getElementById("emote-idle-preset") as HTMLSelectElement | null;
  const grid = document.getElementById("emote-grid");
  const loadClipBtn = document.getElementById("emote-load-clip") as HTMLButtonElement | null;
  const stopClipBtn = document.getElementById("emote-stop-clip") as HTMLButtonElement | null;
  const loopClipBox = document.getElementById("emote-loop-clip") as HTMLInputElement | null;
  const statusEl = document.getElementById("emote-status");
  if (!toggleBtn || !popover || !grid) return;

  toggleBtn.addEventListener("click", () => {
    const opening = Boolean(popover.hidden);
    const framingPop = document.getElementById("framing-popover");
    if (opening && framingPop) framingPop.hidden = true;
    popover.hidden = !opening;
    document.body.dataset["framingOpen"] = String(opening);
    controlsIsland?.setPopoverPinned(opening);
    toggleBtn.setAttribute("aria-expanded", String(opening));
  });

  if (idleSelect) {
    idleSelect.addEventListener("change", () => {
      const preset = idleSelect.value as IdleLoopPreset;
      stage?.setIdleLoopPreset(preset);
      if (statusEl) statusEl.textContent = `Idle loop: ${idleSelect.selectedOptions[0]?.textContent ?? preset}`;
    });
  }

  const pack = BUILT_IN_EMOTE_PACKS[0];
  if (pack) {
    grid.replaceChildren(
      ...pack.emotes.map((emote) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "emote-btn";
        btn.textContent = emote.label;
        btn.addEventListener("click", () => {
          stage?.playEmote(emote);
          if (statusEl) statusEl.textContent = `Playing emote: ${emote.label}`;
        });
        return btn;
      }),
    );
  }

  if (loadClipBtn) {
    loadClipBtn.addEventListener("click", () => {
      loadClipBtn.disabled = true;
      if (statusEl) statusEl.textContent = "Choose a .vrma (VRM) or .vmd (MMD) motion clip…";
      void bridge
        .pickMotionClip()
        .then(async (picked) => {
          if (!picked.ok) {
            if (statusEl) statusEl.textContent = picked.canceled ? "" : (picked.error ?? "Could not open clip.");
            return;
          }
          if (!stage) {
            if (statusEl) statusEl.textContent = "3D stage is not active.";
            return;
          }
          const bytes = decodeBase64Bytes(picked.bytesBase64);
          const result = await stage.playMotionBytes(bytes, {
            name: picked.name,
            format: picked.format,
            loop: loopClipBox?.checked === true,
          });
          if (result.ok) {
            if (stopClipBtn) stopClipBtn.hidden = false;
            if (statusEl) statusEl.textContent = `Playing ${result.kind.toUpperCase()}: ${result.name}`;
          } else if (statusEl) {
            statusEl.textContent = result.reason;
          }
        })
        .catch((error: unknown) => {
          if (statusEl) statusEl.textContent = error instanceof Error ? error.message : String(error);
        })
        .finally(() => {
          loadClipBtn.disabled = false;
        });
    });
  }

  if (stopClipBtn) {
    stopClipBtn.addEventListener("click", () => {
      stage?.stopMotionClip();
      stopClipBtn.hidden = true;
      if (statusEl) statusEl.textContent = "Returned to idle loop.";
    });
  }
}

function wireAiReportDialog(): void {
  const openBtn = document.getElementById("live-report-output");
  const dialogEl = document.getElementById("ai-report-dialog");
  const categoryEl = document.getElementById("ai-report-category") as HTMLSelectElement | null;
  const detailsEl = document.getElementById("ai-report-details") as HTMLTextAreaElement | null;
  const includeBox = document.getElementById("ai-report-include-excerpt") as HTMLInputElement | null;
  const saveBtn = document.getElementById("ai-report-save") as HTMLButtonElement | null;
  const githubBtn = document.getElementById("ai-report-github") as HTMLButtonElement | null;
  const closeBtn = document.getElementById("ai-report-close");
  const statusEl = document.getElementById("ai-report-status");
  if (!openBtn || !dialogEl || !categoryEl || !detailsEl || !includeBox || !saveBtn) return;

  let lastIssueUrl = "";
  let snapshotReply = "";
  let snapshotHeard = "";
  let inFlight = false;
  let lastSavedKey = "";
  let reportGeneration = 0;
  const buildReportKey = (): string =>
    `${categoryEl.value}\0${includeBox.checked ? "1" : "0"}\0${detailsEl.value.trim()}\0${snapshotReply}\0${snapshotHeard}`;
  const markReportDirty = (): void => {
    lastSavedKey = "";
    if (!inFlight && !forgettingInProgress) saveBtn.disabled = false;
  };
  detailsEl.addEventListener("input", markReportDirty);
  categoryEl.addEventListener("change", markReportDirty);
  includeBox.addEventListener("change", markReportDirty);

  resetAiReportDialog = (): void => {
    reportGeneration += 1;
    dialogEl.hidden = true;
    snapshotReply = "";
    snapshotHeard = "";
    lastIssueUrl = "";
    lastSavedKey = "";
    detailsEl.value = "";
    if (statusEl) statusEl.textContent = "";
    if (githubBtn) githubBtn.hidden = true;
    if (!inFlight) saveBtn.disabled = forgettingInProgress;
  };
  refreshAiReportOnNewReply = (): void => {
    // Only refresh when the dialog is closed so incoming proactive reminders/events or log-panel
    // idle transitions never close the dialog or wipe a note the user is currently typing. Once
    // closed, also clear any abandoned typed note so it never carries over to the next reply.
    if (!dialogEl.hidden) return;
    snapshotReply = "";
    snapshotHeard = "";
    lastIssueUrl = "";
    lastSavedKey = "";
    detailsEl.value = "";
    if (statusEl) statusEl.textContent = "";
    if (githubBtn) githubBtn.hidden = true;
  };
  openBtn.addEventListener("click", () => {
    closeLiveOverflowMenu();
    if (forgettingInProgress) return;
    dialogEl.hidden = !dialogEl.hidden;
    if (!dialogEl.hidden) {
      // Snapshot the visible reply & prompt when the dialog OPENS so incoming events or
      // new replies arriving while the user types a note never overwrite what they reported.
      snapshotReply = document.getElementById("reply")?.textContent ?? "";
      // His words only: the muted "heard as" note is the window's, not his.
      const heardCopy = document.getElementById("heard")?.cloneNode(true) as
        | HTMLElement
        | undefined;
      heardCopy?.querySelector(".heard-raw")?.remove();
      snapshotHeard = heardCopy?.textContent ?? "";
      lastSavedKey = "";
      if (!inFlight) saveBtn.disabled = false;
      if (statusEl) statusEl.textContent = "";
      if (githubBtn) githubBtn.hidden = true;
      lastIssueUrl = "";
      detailsEl.focus();
    }
  });
  closeBtn?.addEventListener("click", () => {
    dialogEl.hidden = true;
  });
  githubBtn?.addEventListener("click", () => {
    if (lastIssueUrl) bridge.openLink(lastIssueUrl);
  });
  saveBtn.addEventListener("click", () => {
    if (inFlight || forgettingInProgress) return;
    const reportKey = buildReportKey();
    if (lastSavedKey && reportKey === lastSavedKey) {
      if (statusEl) statusEl.textContent = "Already saved locally (edit details to save another report).";
      return;
    }
    const genAtClick = reportGeneration;
    inFlight = true;
    saveBtn.disabled = true;
    if (statusEl) statusEl.textContent = "Saving scrubbed report locally…";
    void bridge
      .reportAiOutput({
        category: categoryEl.value as AiReportCategory,
        note: detailsEl.value.trim(),
        includeExcerpt: includeBox.checked,
        replyExcerpt: snapshotReply,
        userPromptExcerpt: snapshotHeard,
      })
      .then((res) => {
        if (genAtClick !== reportGeneration) return;
        if (res.ok) {
          lastIssueUrl = res.issueUrl;
          lastSavedKey = buildReportKey();
          if (githubBtn) githubBtn.hidden = false;
          if (statusEl) statusEl.textContent = `Saved locally: ${res.filePath}`;
          detailsEl.value = "";
          // Update key after clearing textarea so a second immediate Save click cannot write a duplicate.
          lastSavedKey = buildReportKey();
        } else if (statusEl) {
          statusEl.textContent = res.error;
        }
      })
      .catch((error: unknown) => {
        if (genAtClick !== reportGeneration) return;
        if (statusEl) statusEl.textContent = error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        inFlight = false;
        saveBtn.disabled = forgettingInProgress;
      });
  });
}

async function start(): Promise<void> {
  setVoiceState("off");
  logToggle.title = "The conversation so far (Ctrl+L)";
  logToggle.setAttribute("aria-label", "The conversation so far");
  renderChips();
  bridge.onBrainEvent(onBrainEvent);
  bridge.onVoiceEvent(onVoiceEvent);
  bridge.onAppState((state) => void applyState(state));
  bridge.onStageCrop?.((state) => applyStageCrop(state));
  bridge.onShowNotice(() => setReply(notice));
  bridge.onFocusInput(openAsk);
  bridge.onListenRequest((on) => void setVoice(on));
  bridge.onPresence(onPresence);
  bridge.onContextTaintChange?.((tainted) => setContextTainted(tainted));
  bridge.onForgotten(forgetLog);
  // An editor came or went: each card asks again which of its items can be opened.
  bridge.onIdeClientsChanged(() => refreshDetailCards(document));
  // He is back in her window: each story line asks again, so a delete or an exclusion made in
  // settings is seen now (C1, D-12).
  window.addEventListener("focus", () => refreshStoryLines(document));
  // Her reply was stopped: what was waiting behind it gets no answer, so nothing waits for one.
  bridge.onDropped((typedTaken) => dropWaiting(saidWaiting, typedTaken));
  bridge.onAvatarReaction(({ event }) => {
    stage?.triggerEventReaction(event);
  });
  bridge.onCoachStep((step) => {
    if (stage) stage.showCoachStep(step);
    else setCoachGuideState(step);
    renderCoachPracticeCard(step, (action, pick) => bridge.coachPractice(action, pick));
  });
  bridge.onActiveWindowDirection?.((dir) => {
    stage?.setActiveWindowDirection(dir);
  });
  bridge.onWorkPresence?.((msg) => {
    stage?.setWorkPresence?.(msg);
    onWorkPresenceCue(msg);
  });
  let pendingPerchTelemetry: PerchTelemetry | null = null;
  bridge.onPerchTelemetry?.((telemetry) => {
    pendingPerchTelemetry = telemetry;
    stage?.setPerchTelemetry(telemetry);
  });
  let pendingSubtitlesTelemetry: LiveSubtitlesTelemetry | null = null;
  bridge.onSubtitlesTelemetry?.((telemetry) => {
    pendingSubtitlesTelemetry = telemetry;
    liveSubtitlesActive = telemetry.enabled === true;
    syncControlsIsland();
    stage?.setSubtitlesTelemetry(telemetry);
  });
  let pendingTacticalTelemetry: TacticalOfficerStatus | null = null;
  bridge.onTacticalTelemetry?.((status) => {
    pendingTacticalTelemetry = status;
    stage?.setTacticalTelemetry(status);
  });
  let pendingWindowsAgentTelemetry: WindowsAgentPlatformStatus | null = null;
  bridge.onWindowsAgentTelemetry?.((status) => {
    pendingWindowsAgentTelemetry = status;
    stage?.setWindowsAgentTelemetry(status);
  });
  let pendingPluginSandboxTelemetry: PluginSandboxPlatformSummary | null = null;
  bridge.onPluginSandboxTelemetry?.((status) => {
    pendingPluginSandboxTelemetry = status;
    stage?.setPluginSandboxTelemetry(status);
  });
  let pendingCustomBrainTelemetry: CustomBrainDebugTelemetry | null = null;
  bridge.onCustomBrainTelemetry?.((status) => {
    pendingCustomBrainTelemetry = status;
    stage?.setCustomBrainTelemetry(status);
  });
  const phase1Bridge = bridge as AichanBridge & Phase1StageBridgeHooks;
  const pendingPhase1: {
    hologramShader?: { enabled: boolean; options?: CortanaHologramOptions };
    focusCompany?: boolean;
    musicReactive?: boolean;
    stageYield2D?: boolean;
    stageSuspended?: boolean;
    companionState?: Partial<StageCompanionStateEnums>;
    missionPropActive?: boolean;
    sharedAttentionGaze?: SharedAttentionGazeSignal | null;
    stageEmbodiment?: RendererStageEmbodimentConfig;
  } = {};
  phase1Bridge.onCompanionStateEnums?.((state) => {
    pendingPhase1.companionState = state;
    stage?.setCompanionStateEnums?.(state);
  });
  phase1Bridge.onPeripheralCue?.((cue) => {
    if (senses?.handsOff || asleep) return;
    stage?.applyPeripheralCue?.(cue);
  });
  phase1Bridge.onSharedAttentionGaze?.((signal) => {
    pendingPhase1.sharedAttentionGaze = signal;
    stage?.setSharedAttentionGaze?.(signal);
  });
  phase1Bridge.onStageEmbodimentConfig?.((cfg) => {
    pendingPhase1.stageEmbodiment = cfg;
    stage?.setOculesicsGazeEnabled?.(cfg.oculesicsGaze);
    stage?.configureNeuralFaceGesture?.({
      userOptIn: cfg.neuralFaceGesture,
      faceEnabled: cfg.neuralFaceGesture,
      gestureEnabled: cfg.neuralFaceGesture,
      ...(typeof cfg.gpuVramGb === "number" ? { totalVramGb: cfg.gpuVramGb } : {}),
      ...(cfg.gpuFreeVramGb !== undefined ? { freeVramGb: cfg.gpuFreeVramGb } : {}),
      ...(cfg.gpuName !== undefined ? { gpuName: cfg.gpuName } : {}),
      ...(cfg.audio2FaceEndpointUrl !== undefined
        ? { audio2FaceEndpointUrl: cfg.audio2FaceEndpointUrl }
        : {}),
      ...(cfg.gestureEndpointUrl !== undefined
        ? { gestureEndpointUrl: cfg.gestureEndpointUrl }
        : {}),
    });
  });
  const missionRoot = document.getElementById("mission-hud-pill");
  const missionToggle = document.getElementById("mission-hud-toggle") as HTMLButtonElement | null;
  const missionStep = document.getElementById("mission-hud-step");
  const missionControls = document.getElementById("mission-hud-controls");
  const missionPause = document.getElementById("mission-hud-pause") as HTMLButtonElement | null;
  const missionCancel = document.getElementById("mission-hud-cancel") as HTMLButtonElement | null;
  if (missionRoot && missionToggle && missionStep && missionControls && missionPause && missionCancel) {
    missionHud = createMissionHudController(
      {
        root: missionRoot,
        toggleBtn: missionToggle,
        stepLabel: missionStep,
        controlsWrap: missionControls,
        pauseResumeBtn: missionPause,
        cancelBtn: missionCancel,
      },
      {
        onAction: (action, missionId) => {
          if (typeof phase1Bridge.missionAction === "function") {
            return phase1Bridge.missionAction(action, missionId);
          }
          if (action === "cancel") bridge.interrupt();
        },
        onMissionPropChange: (active) => {
          pendingPhase1.missionPropActive = active;
          stage?.setMissionPropActive?.(active);
        },
      },
    );
    phase1Bridge.onMissionUpdate?.((update) => {
      missionHud?.update(update);
    });
  }
  const liveUndoContainer = document.getElementById("live-undo-chips");
  if (liveUndoContainer) {
    liveUndoChips = createLiveUndoChipsController(liveUndoContainer, {
      onUndo: async (snapshotId) => {
        if (typeof phase1Bridge.undoSnapshot === "function") {
          return phase1Bridge.undoSnapshot(snapshotId);
        }
        return { ok: false, message: "Undo bridge unavailable." };
      },
      onChange: (count) => {
        syncLiveFooterVisibility();
        if (count > 0) showBalloon();
      },
    });
    phase1Bridge.onSnapshotCaptured?.((event) => {
      liveUndoChips?.pushSnapshot(event);
    });
  }
  const grantRevokeBtn = document.getElementById("status-grant-revoke") as HTMLButtonElement | null;
  if (grantRevokeBtn) {
    grantShield = createStatusPillGrantShield(grantRevokeBtn, {
      onRevokeAll: async () => {
        if (typeof phase1Bridge.revokeAllGrants === "function") {
          return phase1Bridge.revokeAllGrants();
        }
        return { ok: true, activeCount: 0 };
      },
    });
    phase1Bridge.onGrantsChanged?.((payload) => {
      grantShield?.setActiveCount(payload.activeCount);
    });
  }
  phase1Bridge.onDesktopCursorDirection?.((dir) => {
    stage?.setDesktopCursorDirection?.(dir.dx, dir.dy);
  });
  phase1Bridge.onMusicSpectrum?.((bins) => {
    stage?.feedMusicSpectrum?.(bins);
  });
  phase1Bridge.onMusicReactiveEnabled?.((enabled) => {
    pendingPhase1.musicReactive = enabled;
    stage?.setMusicReactiveEnabled?.(enabled);
  });
  phase1Bridge.onFocusCompanyMode?.((active) => {
    pendingPhase1.focusCompany = active;
    stage?.setFocusCompanyMode?.(active);
  });
  phase1Bridge.onHologramShader?.((cfg) => {
    pendingPhase1.hologramShader = cfg;
    hologramShaderEnabled = cfg.enabled === true;
    syncControlsIsland();
    stage?.setHologramShader?.(cfg.enabled, cfg.options);
  });
  phase1Bridge.onStageYield2D?.((req) => {
    pendingPhase1.stageYield2D = req.yield;
    stageYieldedTo2D = req.yield === true;
    webcamResourcePressure = req.yield === true;
    syncControlsIsland();
    stage?.setWebcamResourcePressure?.(webcamResourcePressure);
    if (req.yield) {
      void stage?.yieldGpuTo2D?.(getBundledYield2DOptions());
    } else {
      stage?.restoreGpuFrom2D?.();
    }
  });
  phase1Bridge.onStageSuspend?.((suspended) => {
    pendingPhase1.stageSuspended = suspended;
    stageSuspended = suspended === true;
    syncControlsIsland();
    stage?.suspendRender?.(suspended);
  });
  const controlsIslandEl = document.getElementById("controls-island");
  if (controlsIslandEl) {
    controlsIsland = mountControlsIslandQuickPills(controlsIslandEl, {
      initialState: {
        hologramShader: hologramShaderEnabled,
        lightingMood: stageLightingMood,
        liveSubtitles: liveSubtitlesActive,
        clickThrough,
        antiCheatActive: webcamPausedReason === "game-mode" || (asleep && asleepFor !== null),
        yieldedTo2D: stageYieldedTo2D,
        suspended: stageSuspended,
        handsOff: senses?.handsOff === true,
      },
      onToggleHologramShader: (enabled) => {
        hologramShaderEnabled = enabled;
        stage?.setHologramShader?.(enabled);
        phase1Bridge.setHologramShaderEnabled?.(enabled);
      },
      onChangeLightingMood: (mood) => {
        stageLightingMood = mood;
        document.body.dataset["lightingMood"] = mood;
        stage?.setLightingMood?.(mood);
      },
      onToggleLiveSubtitles: (enabled) => {
        liveSubtitlesActive = enabled;
        if (typeof phase1Bridge.setLiveSubtitlesEnabled === "function") {
          phase1Bridge.setLiveSubtitlesEnabled(enabled);
        } else {
          bridge.openSettings();
        }
      },
    });
  }
  bridge.onMicDevicePreference?.((pref) => {
    void voice.selectMicDevice(pref).catch(() => undefined);
  });
  document.getElementById("coach-prev")?.addEventListener("click", () => {
    bridge.coachAction("prev");
  });
  document.getElementById("coach-next")?.addEventListener("click", () => {
    bridge.coachAction("next");
  });
  document.getElementById("coach-stop")?.addEventListener("click", () => {
    bridge.coachAction("stop");
  });
  wireCoachPracticeButtons((action, pick) => bridge.coachPractice(action, pick));
  wireEmotePopover();
  wireAiReportDialog();
  new ResizeObserver(updateLayout).observe(balloon);
  new ResizeObserver(updateLayout).observe(askForm);
  new ResizeObserver(updateLayout).observe(marksRegion);

  // If 3D could not start at all, the stand-in is all there is to show.
  standIn.hidden = false;
  try {
    stage = await Stage.create(canvas, { canvas2d });
    stage.setAudioClock?.(() => voice.currentAudioTime());
    stage.onReachReady?.((targetId) => bridge.reportWorkPresenceReady?.(targetId));
    const requestNeuralLoopback = window.aichan.requestNeuralLoopback;
    if (typeof requestNeuralLoopback === "function") {
      stage.setNeuralLoopbackBridge?.((kind, bodyJson) => requestNeuralLoopback(kind, bodyJson));
    }
    if (pendingPerchTelemetry) {
      stage.setPerchTelemetry(pendingPerchTelemetry);
    }
    if (pendingSubtitlesTelemetry) {
      stage.setSubtitlesTelemetry(pendingSubtitlesTelemetry);
    }
    if (pendingTacticalTelemetry) {
      stage.setTacticalTelemetry(pendingTacticalTelemetry);
    }
    if (pendingWindowsAgentTelemetry) {
      stage.setWindowsAgentTelemetry(pendingWindowsAgentTelemetry);
    }
    if (pendingPluginSandboxTelemetry) {
      stage.setPluginSandboxTelemetry(pendingPluginSandboxTelemetry);
    }
    if (pendingCustomBrainTelemetry) {
      stage.setCustomBrainTelemetry(pendingCustomBrainTelemetry);
    }
    if (pendingPhase1.musicReactive !== undefined) {
      stage.setMusicReactiveEnabled?.(pendingPhase1.musicReactive);
    }
    if (pendingPhase1.focusCompany !== undefined) {
      stage.setFocusCompanyMode?.(pendingPhase1.focusCompany);
    }
    if (pendingPhase1.hologramShader !== undefined) {
      stage.setHologramShader?.(
        pendingPhase1.hologramShader.enabled,
        pendingPhase1.hologramShader.options,
      );
    }
    if (stageLightingMood !== "studio") {
      stage.setLightingMood?.(stageLightingMood);
    }
    if (pendingPhase1.stageYield2D === true) {
      stage.setWebcamResourcePressure?.(true);
      void stage.yieldGpuTo2D?.(getBundledYield2DOptions());
    }
    if (pendingPhase1.stageSuspended !== undefined) {
      stage.suspendRender?.(pendingPhase1.stageSuspended);
    }
    if (pendingPhase1.companionState !== undefined) {
      stage.setCompanionStateEnums?.(pendingPhase1.companionState);
    }
    if (pendingPhase1.missionPropActive !== undefined) {
      stage.setMissionPropActive?.(pendingPhase1.missionPropActive);
    }
    if (pendingPhase1.stageEmbodiment !== undefined) {
      stage.setOculesicsGazeEnabled?.(pendingPhase1.stageEmbodiment.oculesicsGaze);
      stage.configureNeuralFaceGesture?.({
        userOptIn: pendingPhase1.stageEmbodiment.neuralFaceGesture,
        faceEnabled: pendingPhase1.stageEmbodiment.neuralFaceGesture,
        gestureEnabled: pendingPhase1.stageEmbodiment.neuralFaceGesture,
        ...(typeof pendingPhase1.stageEmbodiment.gpuVramGb === "number"
          ? { totalVramGb: pendingPhase1.stageEmbodiment.gpuVramGb }
          : {}),
        ...(pendingPhase1.stageEmbodiment.gpuFreeVramGb !== undefined
          ? { freeVramGb: pendingPhase1.stageEmbodiment.gpuFreeVramGb }
          : {}),
        ...(pendingPhase1.stageEmbodiment.gpuName !== undefined
          ? { gpuName: pendingPhase1.stageEmbodiment.gpuName }
          : {}),
        ...(pendingPhase1.stageEmbodiment.audio2FaceEndpointUrl !== undefined
          ? { audio2FaceEndpointUrl: pendingPhase1.stageEmbodiment.audio2FaceEndpointUrl }
          : {}),
        ...(pendingPhase1.stageEmbodiment.gestureEndpointUrl !== undefined
          ? { gestureEndpointUrl: pendingPhase1.stageEmbodiment.gestureEndpointUrl }
          : {}),
      });
    }
    if (pendingPhase1.sharedAttentionGaze !== undefined) {
      stage.setSharedAttentionGaze?.(pendingPhase1.sharedAttentionGaze);
    }
    if (senses?.handsOff) {
      stage.setHandsOff?.(true);
    }
    stage.onWebcamStatusChange((status) => {
      const pauseReason = effectiveWebcamPauseReason();
      if (isCameraPipelineDesired() && pauseReason !== null && status.state === "off") {
        reportWebcamStatus({
          enabled: true,
          state: "paused",
          detail: webcamPauseMessage(pauseReason),
          present: false,
          pauseReason,
        });
        return;
      }
      reportWebcamStatus(status);
    });
    stage.onNeuralTelemetryChange?.((telemetry) => {
      window.aichan.reportNeuralTelemetry?.(telemetry);
    });
    if (typeof stage.getNeuralAnimationTelemetry === "function") {
      window.aichan.reportNeuralTelemetry?.(stage.getNeuralAnimationTelemetry());
    }
    stage.setOnMotionClipEnded(() => {
      const stopClipBtn = document.getElementById("emote-stop-clip") as HTMLButtonElement | null;
      const statusEl = document.getElementById("emote-status");
      if (stopClipBtn) stopClipBtn.hidden = true;
      if (statusEl) statusEl.textContent = "Clip finished — returned to idle loop.";
    });
  } catch (error) {
    console.error(error);
    bridge.reportModelError(error instanceof Error ? error.message : String(error));
  }

  const disposeStageOnUnload = (): void => {
    if (stageUnloading) return;
    stageUnloading = true;
    webcamActiveDesired = false;
    const closingDriver = hologramWebcamDriver;
    hologramWebcamDriver = null;
    void closingDriver?.dispose().catch(() => undefined);
    const closing = stage;
    stage = null;
    closing?.attachHologramWebcamDriver?.(null);
    closing?.setHologramModeEnabled(false);
    void closing?.setWebcamPresenceEnabled(false);
    closing?.dispose();
    controlsIsland?.unmount();
    controlsIsland = null;
    voice.dispose();
  };
  window.addEventListener("pagehide", disposeStageOnUnload);
  window.addEventListener("beforeunload", disposeStageOnUnload);
  document.addEventListener("visibilitychange", () => {
    if (stageUnloading) return;
    docHidden = document.visibilityState === "hidden";
    stage?.setOccluded?.(docHidden);
    syncWebcamPresence();
  });

  const state = await bridge.ready();
  if (stage && state.modelUrl !== null) standIn.hidden = true;
  await applyState(state);
  // With no model, the card where she will stand says what to do; the notice still gets its turn.
  if (state.showNotice) setReply(state.notice);
  updateLayout();
  if (state.autoListen) void setVoice(true);
}

/** Adds one-click Copy buttons to fenced code blocks without altering renderMarkdown(). */
function enhanceCodeBlocks(container: HTMLElement, onCopy: (code: string) => void): void {
  for (const pre of container.querySelectorAll("pre")) {
    const code = pre.querySelector("code");
    if (!code || pre.parentElement?.classList.contains("code-block-wrap")) continue;
    const wrap = document.createElement("div");
    wrap.className = "code-block-wrap";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "code-copy-btn";
    btn.textContent = "Copy";
    btn.setAttribute("aria-label", "Copy code block");
    btn.addEventListener("click", () => {
      onCopy(code.textContent ?? "");
      btn.textContent = "Copied";
      window.setTimeout(() => {
        btn.textContent = "Copy";
      }, 1400);
    });
    pre.parentNode?.insertBefore(wrap, pre);
    wrap.append(pre, btn);
  }
}

window.aichanDebug = () => stage?.debugSnapshot() ?? null;

void start();
