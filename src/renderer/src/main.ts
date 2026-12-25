import "./style.css";
import type { AiReportCategory } from "../../core/aiReport.ts";
import type {
  AichanBridge,
  AppState,
  BrainEvent,
  DroppedAttachment,
  MarksView,
  Mood,
  PermissionRequest,
  Presence,
  Senses,
  VoiceState,
  WebcamPauseReason,
  WindowLayout,
} from "../../shared/ipc.ts";
import { FAILURE_WORDS, REFUSAL_WORDS, type FailureWords } from "../../shared/plainWords.ts";
import { DEFAULT_MODEL_FRAMING, overHerPx, type ModelFraming } from "../../shared/spatialStage.ts";
import {
  type Origin,
  type SaidWaiting,
  type Step,
  computeStatusPill,
  computeWakeUpGreetingState,
  dropWaiting,
  settleWaiting,
  stepAnswer,
  stepAnswered,
  stepAsked,
  stepDone,
  stepEnded,
  takeSaid,
  waitingLabel,
} from "./conversation.ts";
import { refreshDetailCards, refreshStoryLines } from "./detailCard.ts";
import {
  NOTHING_HEARD,
  marksAnnouncement,
  marksAskedWith,
  marksPanel,
  marksPanelDeps,
  marksPanelShown,
  noteInMarksPanel,
  type MarksHeard,
} from "./marksPanel.ts";
import { renderMarkdown } from "./markdown.ts";
import { ReplyStartTally } from "./replyStartOutcome.ts";
import type { ControlsIslandController, StageLightingMood } from "./controlsIsland.ts";
import type {
  LiveUndoChipsController,
  StatusPillGrantShieldController,
} from "./stageHud.ts";
import { getBundledYield2DOptions } from "./bundled2dRig.ts";
import { renderCoachPracticeCard, wireCoachPracticeButtons } from "./coachPracticeCard.ts";
import { setCoachGuideState, Stage } from "./stage.ts";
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
import {
  createToolReceiptsBadgeController,
  isToolReceiptsBrainEvent,
  type ToolReceiptsBadgeController,
} from "./toolReceiptsHud.ts";
import { VoiceIO } from "./voice.ts";
import { WindowBoxTracker } from "./windowBox.ts";
import {
  createLogController,
  enhanceCodeBlocks,
  type Detail,
  type EntryInProgress,
} from "./main/logController.ts";
import { icon } from "./main/icons.ts";
import { createLogSearch } from "./main/logSearch.ts";
import { createPermissionController } from "./main/permissionController.ts";
import {
  clearContextTaintSafely,
  createTaintProvenanceDrawer,
} from "./main/taintProvenanceDrawer.ts";
import {
  wireStageTelemetryAndHud,
  type Phase1StageBridgeHooks,
  type RendererStageEmbodimentConfig,
} from "./main/stageBootstrap.ts";
import { wireStageInteractions } from "./main/stageInteraction.ts";
import { mountMcpElicitationModal } from "./main/mcpElicitationModal.ts";
import { mountReflexHudOverlay } from "./main/reflexHudOverlay.ts";
import { createWebcamPresenceManager } from "./main/webcamPresence.ts";
import { createWhatsOn } from "./main/whatsOn.ts";
import {
  createInputAndDropController,
  createVoiceUiController,
} from "./main/inputAndVoiceController.ts";
import {
  createMagneticChatPanelController,
  renderWindowBoxDom,
} from "./main/windowLayoutHelpers.ts";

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
const hello = element<HTMLElement>("hello");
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
const failure = element<HTMLElement>("failure");
const failureButton = element<HTMLButtonElement>("failure-button");
const failureDetails = element<HTMLDetailsElement>("failure-details");
const failureText = element<HTMLElement>("failure-text");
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
const micButton = element<HTMLButtonElement>("mic");
const logPanel = element<HTMLElement>("log");
const logList = element<HTMLOListElement>("log-list");
const logLive = element<HTMLElement>("log-live");
const logAsk = element<HTMLElement>("log-ask");
const logToggle = element<HTMLButtonElement>("log-toggle");
const marksRegion = element<HTMLElement>("marks-panel");
const marksAnnounce = element<HTMLElement>("marks-announce");
const liveFooter = element<HTMLElement>("live-footer");
const liveActions = element<HTMLElement>("live-actions");
const liveCopy = element<HTMLButtonElement>("live-copy");
const liveOverflowToggle = document.getElementById("live-overflow-toggle") as HTMLButtonElement | null;
const liveOverflowMenu = document.getElementById("live-overflow-menu");
const liveForgetLast = element<HTMLButtonElement>("live-forget-last");
const taintContextPill = document.getElementById("taint-context-pill");
const taintProvenanceToggle = document.getElementById("taint-provenance-toggle") as HTMLButtonElement | null;
const taintPillLabel = taintContextPill?.querySelector(".taint-pill-label") as HTMLElement | null;
const taintStartFreshBtn = document.getElementById("taint-start-fresh") as HTMLButtonElement | null;
const taintProvenanceDrawerEl = document.getElementById("taint-provenance-drawer");
const taintProvenanceSummary = document.getElementById("taint-provenance-summary");
const taintProvenanceMode = document.getElementById("taint-provenance-mode");
const taintProvenanceList = document.getElementById("taint-provenance-list");
const approvalBudgetCard = document.getElementById("approval-budget-card");
const approvalBudgetTitle = document.getElementById("approval-budget-title");
const approvalBudgetDetail = document.getElementById("approval-budget-detail");
const approvalBudgetFresh = document.getElementById("approval-budget-fresh") as HTMLButtonElement | null;
const approvalBudgetDismiss = document.getElementById("approval-budget-dismiss") as HTMLButtonElement | null;
const wakeupCard = document.getElementById("wakeup-card");
const wakeupTitle = document.getElementById("wakeup-title");
const wakeupBody = document.getElementById("wakeup-body");
const wakeupProgress = document.getElementById("wakeup-progress") as HTMLProgressElement | null;
const wakeupStatus = document.getElementById("wakeup-status");
const wakeupDismiss = document.getElementById("wakeup-dismiss") as HTMLButtonElement | null;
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
const coachOverlay = element<HTMLElement>("coach-overlay");
const mcpQuestion = element<HTMLElement>("mcp-elicitation-modal");

const IDLE_FACE_RESET_MS = 25_000;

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
let lastTypedAt: number | null = null;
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
let webcamPresenceEnabled = false;
let hologramModeEnabled = false;
let stageVisible = true;
let docHidden = false;
let stageUnloading = false;
let webcamPausedReason: WebcamPauseReason = null;
let webcamResourcePressure = false;
let hologramShaderEnabled = false;
let stageLightingMood: StageLightingMood = "studio";
let liveSubtitlesActive = false;
let liveSubtitlesError: string | null = null;
let stageYieldedTo2D = false;
let stageSuspended = false;
let controlsIsland: ControlsIslandController | null = null;

function syncControlsIsland(): void {
  controlsIsland?.syncState({
    hologramShader: hologramShaderEnabled,
    lightingMood: stageLightingMood,
    liveSubtitles: liveSubtitlesActive,
    subtitlesError: liveSubtitlesError,
    clickThrough,
    antiCheatActive: webcamPausedReason === "game-mode" || (asleep && asleepFor !== null),
    yieldedTo2D: stageYieldedTo2D,
    suspended: stageSuspended,
    handsOff: senses?.handsOff === true,
  });
}

const webcamPresence = createWebcamPresenceManager({
  bridge,
  getStage: () => stage,
  getSenses: () => senses,
  getWebcamPausedReason: () => webcamPausedReason,
  isStageVisible: () => stageVisible,
  isDocHidden: () => docHidden,
  isStageUnloading: () => stageUnloading,
  isWebcamPresenceEnabled: () => webcamPresenceEnabled,
  isHologramModeEnabled: () => hologramModeEnabled,
  isWebcamResourcePressure: () => webcamResourcePressure,
});
const pendingAttachments: DroppedAttachment[] = [];
let loadedModelHash: string | null = null;
/** What the live area shows is a finished reply that is already in the conversation list. */
let liveIsLogged = false;
/** The reply the live area shows, by its id, and the card of her tools' words under it (8B-3b). */
let liveReplyId: string | null = null;
/** His marks' panel as drawn now (8A), null while it shows nothing; and the view it was drawn from. */
let marksCard: HTMLElement | null = null;
let marksDrawnFrom = "";
/** What #marks-announce has said of his marks so far (R71): never their text. */
let marksHeard: MarksHeard = NOTHING_HEARD;
let lastProactiveReplyAt: number | null = null;

// ---------- the part of her page that her window shows ----------

/**
 * On Linux her page keeps one fixed size and her window shows a moving crop of it (`stage:crop`);
 * everything shown is laid out in `#window-box`, that crop. Elsewhere the box is the viewport.
 * What used the window's size uses the box, and its size changes stand in for `resize`.
 */
const windowBox = new WindowBoxTracker(window);

/** Writes the box to the page: whether her window is short; in crop mode also its place and size. */
function renderWindowBox(): void {
  renderWindowBoxDom(windowBox, windowBoxElement);
}
// First, so that what runs on a size change finds the box already in its new place.
windowBox.onSizeChange(renderWindowBox);
renderWindowBox();

/** Main's word on which part of the page her window shows: `stage:crop`, and each app state. */
function applyStageCrop(state: StageCropState | null): void {
  windowBox.applyCrop(state);
  renderWindowBox();
}

const magneticChatPanel = createMagneticChatPanelController({
  bridge,
  logPanel,
  canvas,
  windowBox,
});
const initMagneticChat = (rawSaved?: unknown): void => magneticChatPanel.init(rawSaved);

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
/** Kept free between the card that offers her a body and what stands above it: her dock fits in. */
const ABOVE_FIRST_RUN = 40;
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
  if (!standIn.hidden) placeOverHer();
  // His marks' panel shows in every mode, and grows her window as the ask box does (R70). So do
  // a guided step and what a connected app asks: they wait for him, whatever else she does.
  const marksUp = !marksRegion.hidden;
  const waitsForHim = marksUp || !coachOverlay.hidden || !mcpQuestion.hidden;
  // RB52: she always lands at her real home, drawn at the bottom of her window.
  const fold = balloonFoldForWindow({
    folding: foldingHome,
    belowApplied: balloonBelowApplied(),
    belowWanted: balloonBelowWanted,
    layout,
    opensWindow:
      (!avatarOnly && (permissionQueue.length > 0 || !askForm.hidden || logOpen)) || waitsForHim,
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
  const away = holdingBalloon() && askForm.hidden && !logOpen && !waitsForHim;
  const wanted: WindowLayout =
    avatarOnly || away
      ? waitsForHim
        ? "balloon"
        : "compact"
      : logOpen && !fixedSize
        ? "log"
        : logOpen || !balloon.hidden || !askForm.hidden || waitsForHim
          ? "balloon"
          : "compact";
  document.body.dataset["layout"] = avatarOnly ? "compact" : logOpen ? "log" : wanted;
  document.body.dataset["avatarOnly"] = String(avatarOnly);
  // Her balloon stands on the message box while that floats over her head.
  const floating = !avatarOnly && !askForm.hidden && !logOpen;
  document.body.dataset["asking"] = String(floating);
  document.body.style.setProperty("--ask-room", floating ? `${askForm.offsetHeight + 8}px` : "0px");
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

/** What stands over her head keeps to her height, or to the card that offers her a body. */
function placeOverHer(): void {
  const herTop = overHerPx(stage?.getFraming());
  const card = !standIn.hidden && firstRun.offsetHeight > 0;
  const above = card ? standIn.offsetHeight - firstRun.offsetTop + ABOVE_FIRST_RUN : 0;
  document.body.style.setProperty("--over-her", `${Math.max(herTop, above)}px`);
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
    // Her words name the step in full; the plate has no room for it, and says it is running.
    activityLabel: stepRuns && (logOpen || !balloon.hidden) ? "Working" : currentActivityLabel,
    voiceState,
    activeJobs: activeJobsCount,
    asleep,
    asleepFor,
    quietMode,
    held,
    asking: permissionQueue.length > 0,
    setup: latestSetupState,
  });
  statusPill.dataset["kind"] = pill.kind;
  statusPillLabel.textContent = pill.label;
  // A long one is cut on the plate. In a call the title says why she is quiet instead.
  if (statusPill.dataset["callHushing"] !== "true") statusPill.title = pill.more ?? pill.label;
  statusStop.hidden = !pill.showStop;
  tbAvatarOnly.setAttribute("aria-pressed", String(avatarOnly));
  tbQuietTuck?.setAttribute("aria-pressed", String(quietMode));
  tbClickThrough.setAttribute("aria-pressed", String(clickThrough));
  tbHandsOff.setAttribute("aria-pressed", String(senses?.handsOff ?? false));
}

function closeLiveOverflowMenu(): void {
  if (liveOverflowMenu) liveOverflowMenu.hidden = true;
  liveOverflowToggle?.setAttribute("aria-expanded", "false");
}

const taintProvenance = createTaintProvenanceDrawer({
  bridge,
  pill: taintContextPill,
  toggleBtn: taintProvenanceToggle,
  labelEl: taintPillLabel,
  startFreshBtn: taintStartFreshBtn,
  drawer: taintProvenanceDrawerEl,
  summaryEl: taintProvenanceSummary,
  modeEl: taintProvenanceMode,
  listEl: taintProvenanceList,
  onVisibilityChange: (tainted) => {
    contextTainted = tainted;
    if (tainted) showBalloon();
    else if (!liveHasContent() && !logOpen) hideBalloon();
  },
  onClearTaint: () =>
    clearContextTaintSafely(bridge, () => permissionCtrl.clearApprovalBudgetPaused()),
});

function showCaution(message: string): void {
  caution.textContent = message;
  caution.hidden = false;
  showBalloon();
}

/** What went wrong in plain words, the one button that helps, and the exact text folded away. */
function showFailure(words: FailureWords, detail: string, act: (() => void) | null): void {
  setReply(words.suggestion ? `${words.sentence}\n\n${words.suggestion}` : words.sentence, true);
  failureButton.textContent = words.button;
  failureButton.hidden = act === null;
  failureButton.removeAttribute("aria-disabled");
  failureButton.onclick = (event) => {
    // The second press of a double click means no second go.
    if (event.detail <= 1 && failureButton.getAttribute("aria-disabled") !== "true") act?.();
  };
  failureText.textContent = detail;
  failureDetails.hidden = detail === "";
  failureDetails.open = false;
  failure.hidden = act === null && detail === "";
}

/** The button under a failed answer does what it says; `asked` is what she could not answer. */
function helpFor(words: FailureWords, asked: string | null): () => void {
  switch (words.button) {
    case FAILURE_WORDS["too-slow"].button:
      return () => bridge.openSettings();
    case REFUSAL_WORDS["too-long"].button:
      return () => {
        void bridge
          .newConversation?.()
          .then(() => {
            clearLive();
            openAsk();
          })
          .catch((error: unknown) => {
            showCaution(error instanceof Error ? error.message : String(error));
          });
      };
    default:
      // With nothing asked it was her brain that did not start: a message coming starts it.
      return () => {
        if (asked === null) {
          bridge.messageComing?.();
          return;
        }
        // Asked once; the button is back when she answers with nothing, or fails again.
        failureButton.setAttribute("aria-disabled", "true");
        inputDropCtrl.say(asked);
      };
  }
}

function setContextTainted(tainted: boolean): void {
  taintProvenance.setBooleanTainted(tainted);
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

/** Only she is on show, or everything again; a question that comes back is new under his pointer. */
function setAvatarOnly(on: boolean): void {
  avatarOnly = on;
  updateLayout();
  updateStatusPill();
  permissionCtrl.appearedAgain();
}

function setQuietOneHour(active: boolean): void {
  quietMode = active;
  if (quietTimer !== null) {
    window.clearTimeout(quietTimer);
    quietTimer = null;
  }
  if (active) {
    stage?.setAsleep(true);
    quietTimer = window.setTimeout(() => {
      setQuietOneHour(false);
    }, 60 * 60_000);
  } else {
    stage?.setAsleep(asleep);
  }
  document.body.dataset["quietMode"] = String(active);
  bridge.setQuietForOneHour?.(active);
  setAvatarOnly(active);
}

/** He reaches for what she says: whatever hides it ends. False when nothing did. */
function comeOut(): boolean {
  if (quietMode) {
    setQuietOneHour(false);
    return true;
  }
  if (!avatarOnly) return false;
  setAvatarOnly(false);
  return true;
}

// The plate says she waits for him: a press on it shows what she asks. Its buttons keep their own.
statusPill.addEventListener("click", (event) => {
  if (permissionQueue.length === 0 || (event.target as Element).closest("button")) return;
  comeOut();
});

// ---------- the balloon ----------

/** True when the live area has something in it worth a balloon. */
function liveHasContent(): boolean {
  return (
    replyText !== "" ||
    logCtrl.hasLiveCard() ||
    !heard.hidden ||
    !caution.hidden ||
    !failure.hidden ||
    !trail.hidden ||
    !permissionCard.hidden ||
    (logOpen && !activity.hidden) || // beside her, the plate at her feet says it
    contextTainted ||
    (taintContextPill !== null && !taintContextPill.hidden) ||
    (approvalBudgetCard !== null && !approvalBudgetCard.hidden) ||
    (wakeupCard !== null && !wakeupCard.hidden) ||
    (liveUndoChips !== null && liveUndoChips.count() > 0) ||
    toolReceiptsHud.count() > 0
  );
}

function syncLiveFooterVisibility(): void {
  const hasReplyActions = replyText !== "" && !reply.classList.contains("is-error");
  const hasUndoChips = (liveUndoChips?.count() ?? 0) > 0;
  liveActions.hidden = !hasReplyActions;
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
  if (stepRuns) updateStatusPill(); // the plate names the step now
  updateLayout();
}

function setReply(text: string, isError = false): void {
  replyText = text;
  hello.hidden = true;
  failure.hidden = true;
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
  if (label !== null) activityLabel.textContent = label;
  if (logOpen) logLive.hidden = !liveHasContent();
  // Nothing said yet: an empty balloon would only stand in the way.
  else if (!liveHasContent()) hideBalloon();
  updateStatusPill();
  updateLayout();
}

// ---------- the steps she takes in a reply ----------

let steps: Step[] = [];
/** The step of the tool running now, until her brain says how it ended. */
let runningStep: Step | null = null;
/** True while that tool runs. Some never say that they ended: her next word ends those. */
let stepRuns = false;

function stepElement(step: Step): HTMLLIElement {
  const item = document.createElement("li");
  item.className = "step";
  item.dataset["kind"] = step.kind;
  // Not done yet: a turning ring in place of the tick.
  if (stepRuns && step === runningStep) item.dataset["runs"] = "true";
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
  stepRuns = false;
  renderSteps();
}

function noStepRuns(): void {
  if (!stepRuns) return;
  stepRuns = false;
  renderSteps();
}

// ---------- asking before she changes something ----------

const permissionCtrl = createPermissionController({
  bridge,
  permissionQueue,
  answeredPermissions,
  permissionCard,
  permissionTitle,
  permissionRisk,
  permissionFlag,
  permissionDetail,
  permissionDetailMore,
  permissionPreview,
  permissionPreviewSummary,
  permissionPreviewBody,
  permissionNote,
  permissionBody: element("permission-body"),
  permissionCount: element("permission-count"),
  permissionFacts: element("permission-facts"),
  permissionWarnings: element("permission-warnings"),
  permissionReasons: element("permission-reasons"),
  permissionNoteLabel: element("permission-note-label"),
  permissionExact: element("permission-exact"),
  permissionExactLabel: element("permission-exact-label"),
  permissionWords: element("permission-words"),
  permissionChoices: element("permission-choices"),
  permissionChoicesToggle: element("permission-choices-toggle"),
  permissionGuardHint,
  permissionAsk,
  permissionAllow: element("permission-allow"),
  permissionSession,
  permissionDeny: element("permission-deny"),
  permissionImpactCard: document.getElementById("permission-impact-card"),
  permissionImpactActionTarget: document.getElementById("permission-impact-action-target"),
  permissionImpactReversibility: document.getElementById("permission-impact-reversibility"),
  permissionImpactBlastRadius: document.getElementById("permission-impact-blast-radius"),
  permissionTrustOnce: document.getElementById("permission-trust-target-once") as HTMLButtonElement | null,
  approvalBudgetCard,
  approvalBudgetTitle,
  approvalBudgetDetail,
  approvalBudgetFresh,
  approvalBudgetDismiss,
  onStartFreshFromBudget: () => {
    void clearContextTaintSafely(bridge, () => taintProvenance.setBooleanTainted(false)).then((res) => {
      if (!res.cleared && res.error) showCaution(res.error);
    });
  },
  liveScroll,
  logLive,
  askInput,
  focusAfter: logToggle,
  isLogOpen: () => logOpen,
  liveHasContent,
  getLastTypedAt: () => lastTypedAt,
  showBalloon,
  updateLayout,
});
const showNextPermission = (): void => {
  permissionCtrl.showNextPermission();
  updateStatusPill();
};
const answerPermission = (
  decision: "allow" | "allow-session" | "deny",
  by: "pointer" | "key-on-button" | "escape",
  key?: string,
): void => permissionCtrl.answerPermission(decision, by, key);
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
element("live-reply").addEventListener("click", () => openAsk());
element("hello-ask").addEventListener("click", () => {
  openAsk();
  inputDropCtrl.showIdeas(true);
});
liveCopy.addEventListener("click", () => {
  bridge.copyText(replyText);
  liveCopy.replaceChildren(icon("check"));
  liveCopy.setAttribute("aria-label", "Copied");
  window.setTimeout(() => {
    liveCopy.replaceChildren(icon("copy"));
    liveCopy.setAttribute("aria-label", "Copy this reply");
  }, 1400);
});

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

/** Things said to her that she has not started answering yet. */
const saidWaiting: SaidWaiting = { here: [], away: [] };
let entryInProgress: EntryInProgress | null = null;
/** An edit cut her answer off: its entry is made when the edit's turn starts, as no idle comes. */
let editCutIn = false;
const logCtrl = createLogController({
  bridge,
  logList,
  reply,
  caution,
  heardAsNote,
  stepElement,
  getEntryInProgress: () => entryInProgress,
  setEntryInProgress: (entry) => {
    entryInProgress = entry;
  },
  getLiveReplyId: () => liveReplyId,
  getReplyText: () => replyText,
  getSteps: () => steps,
  setLiveIsLogged: (logged) => {
    liveIsLogged = logged;
  },
  showBalloon,
  onForgetLastTurn: (putInInput) => handleForgetLastTurn(putInInput),
});
const markNotReadAloud = (replyId: string): void => logCtrl.markNotReadAloud(replyId);
const showDetail = (replyId: string, detail: Detail): void => logCtrl.showDetail(replyId, detail);
const dropLiveCard = (): void => logCtrl.dropLiveCard();
const logToEnd = (): void => logCtrl.logToEnd();
const loadHistory = (): Promise<void> => logCtrl.loadHistory();
const finishEntry = (): void => logCtrl.finishEntry();
const relabelDays = (): void => logCtrl.relabelDays();
let forgettingInProgress = false;

async function handleForgetLastTurn(putInInput: boolean): Promise<void> {
  if (forgettingInProgress) return;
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
    logCtrl.removeLatestTurnNodes();
    clearLive();
    if (!logOpen) hideBalloon();
    if (putInInput && res.userText) {
      openAsk();
      askInput.value = res.userText;
      growInput();
      askInput.focus();
      askInput.setSelectionRange(askInput.value.length, askInput.value.length);
    }
  } catch (err) {
    showCaution(
      `I couldn't forget the last message: ${err instanceof Error ? err.message : String(err)}`,
    );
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

wakeupDismiss?.addEventListener("click", () => {
  wakeupDismissed = true;
  renderWakeUpGreeting();
});

/** Past conversations were erased on purpose: nothing of them stays on the page either. */
function forgetLog(): void {
  resetAiReportDialog();
  logCtrl.resetLogState();
  if (logOpen) void loadHistory();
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
  comeOut();
  logOpen = true;
  logToggle.setAttribute("aria-pressed", "true");
  logPanel.hidden = false;
  // What is live moves to the foot of the panel, and so does the message box.
  logLive.append(live);
  logAsk.append(askForm);
  balloon.hidden = true;
  askForm.hidden = false;
  inputDropCtrl.showIdeas(true); // they are only on show while the conversation is empty
  // A finished reply is in the list above, so it is not shown twice. Anything else that is
  // up (her reply in progress, a question, the notice) comes along to the foot of the panel.
  if (liveIsLogged && !busy && permissionQueue.length === 0) clearLive();
  else if (entryInProgress?.said) {
    setHeard(heardLine(entryInProgress.said, entryInProgress.origin), entryInProgress.raw);
  }
  logLive.hidden = !liveHasContent();
  updateStatusPill();
  updateLayout();
  relabelDays();
  void loadHistory();
  logToEnd();
  askInput.focus();
}

function closeLog(): void {
  if (!logOpen) return;
  logOpen = false;
  logSearch.close();
  logToggle.setAttribute("aria-pressed", "false");
  logPanel.hidden = true;
  balloon.append(live);
  windowBoxElement.append(askForm);
  askForm.hidden = true;
  balloon.hidden = !liveHasContent();
  updateStatusPill();
  updateLayout();
}

logToggle.addEventListener("click", () => {
  // Open, but hidden by a mode: then he wants to see it.
  if (logOpen && !comeOut()) closeLog();
  else openLog();
});
element("log-close").addEventListener("click", closeLog);
element("log-settings").addEventListener("click", () => bridge.openSettings());
const logSearch = createLogSearch({
  toggle: element("log-find-toggle"),
  bar: element("log-find"),
  input: element("log-find-input"),
  result: element("log-find-result"),
  list: logList,
});

// ---------- typing to her ----------

/** How many messages this window has sent her. The app counts them as they arrive. */
let typedSent = 0;

const inputDropCtrl = createInputAndDropController({
  bridge,
  askForm,
  askInput,
  askAttach: element("ask-attach"),
  askFiles: element("ask-files"),
  attachmentsContainer,
  chips,
  ideasToggle: element("ask-ideas-title"),
  caution,
  pendingAttachments,
  saidWaiting,
  userAttention,
  isLogOpen: () => logOpen,
  isBalloonOpen: () => !balloon.hidden,
  isBusy: () => busy,
  hasPendingPermission: () => permissionQueue.length > 0,
  getSenses: () => senses,
  getLastProactiveReplyAt: () => lastProactiveReplyAt,
  clearLastProactiveReplyAt: () => {
    lastProactiveReplyAt = null;
  },
  setLastTypedAt: (ms) => {
    lastTypedAt = ms;
  },
  nextTypedSent: () => {
    typedSent += 1;
    return typedSent;
  },
  clearApprovalBudgetPaused: () => permissionCtrl.clearApprovalBudgetPaused(),
  setHeard,
  setReply,
  showBalloon,
  hideBalloon,
  openLog,
  closeLog,
  answerPermission: (decision, via) => answerPermission(decision, via),
  updateLayout,
});
const growInput = (): void => inputDropCtrl.growInput();
const openAsk = (): void => inputDropCtrl.openAsk();
const closeAsk = (): void => inputDropCtrl.closeAsk();
const renderChips = (): void => inputDropCtrl.renderChips();

// ---------- what is on right now ----------

const whatsOn = createWhatsOn({
  signs: element("badges"),
  panel: element("whats-on"),
  list: element("whats-on-list"),
  settings: element("whats-on-settings"),
  openSettings: () => bridge.openSettings(),
});

function syncWebcamPresence(): void {
  webcamPresence.sync();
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
  if (presence.taintLineage) {
    taintProvenance.setLineage(presence.taintLineage);
  } else if (presence.contextTainted !== undefined) {
    setContextTainted(presence.contextTainted);
  }
  attachedToDaemon = presence.attached === true;
  senses = presence.senses;
  liveSubtitlesActive = presence.senses.liveSubtitles === true;
  stage?.setHandsOff?.(presence.senses.handsOff === true);
  voice.setHotplugBlockedState({ handsOff: presence.senses.handsOff });
  syncWebcamPresence();
  syncControlsIsland();
  whatsOn.render(senses, asleep, asleepFor);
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
        noStepRuns();
        setActivity(null);
        reply.classList.remove("is-streaming");
        // She is done, and has nothing of his left to answer: it may be pressed again.
        if (saidWaiting.here.length === 0) failureButton.removeAttribute("aria-disabled");
        finishEntry();
        syncLiveFooterVisibility();
        if (logOpen) {
          // Her answer is in the list above; the button that helps with a failed one stays.
          const helps = !failure.hidden;
          clearLive();
          failure.hidden = !helps;
          logLive.hidden = !liveHasContent();
        } else if (!liveHasContent()) hideBalloon();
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
        // The card counts how far it is, and so does the plate at her feet.
        setActivity("Getting ready");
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
        // Woken ahead of a message, she has nothing to do yet.
        setActivity(busy ? "Thinking" : null);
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
      noStepRuns();
      if (busy && currentActivityLabel !== "Answering") setActivity("Answering");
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
      stepRuns = true;
      stepsChanged();
      setActivity(event.label);
      stage?.applyToolActivityChoreography?.(event.label);
      break;
    case "activity-ended":
      // How the tool behind that step ended: one that did nothing is not shown as done.
      if (stepEnded(runningStep, event.ok)) stepsChanged();
      noStepRuns();
      runningStep = null;
      // She reads what it gave her.
      if (busy && labelBeforeWaiting === undefined) setActivity("Thinking");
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
    case "approval-budget-paused":
      permissionCtrl.showApprovalBudgetPaused(event.summary);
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
      showFailure(
        event.failure ?? FAILURE_WORDS.other,
        event.message,
        helpFor(event.failure ?? FAILURE_WORDS.other, entryInProgress?.said ?? null),
      );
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

const voiceUi = createVoiceUiController({
  setListening: (on) => bridge.setListening(on),
  micButton,
  voice,
  userAttention,
  saidWaiting,
  getStage: () => stage,
  getVoiceState: () => voiceState,
  setVoiceStateVar: (state) => {
    voiceState = state;
  },
  updateStatusPill,
  setHeard,
  showFailure,
  markNotReadAloud,
});
const setVoiceState = voiceUi.setVoiceState;
const setVoice = (on: boolean): Promise<void> => voiceUi.setVoice(on);
const onVoiceEvent = voiceUi.onVoiceEvent;

const stageInteractions = wireStageInteractions({
  bridge,
  windowBox,
  canvas,
  canvas2d,
  askForm,
  askInput,
  tbAvatarOnly,
  tbQuietTuck,
  tbClickThrough,
  tbHandsOff,
  tbSettings: element("tb-settings"),
  tbMore: element("tb-more"),
  controlsMore: element("controls-more"),
  statusStop,
  autoFrameBtn,
  framingTuneToggle,
  framingPopover,
  framingRim,
  framingOutline,
  framingReset,
  importModelBtn: element("import-model"),
  getStage: () => stage,
  getControlsIsland: () => controlsIsland,
  getWindowMode: () => windowMode,
  getClickThrough: () => clickThrough,
  getSenses: () => senses,
  getVoiceState: () => voiceState,
  isLogOpen: () => logOpen,
  isQuietMode: () => quietMode,
  isAvatarOnly: () => avatarOnly,
  comeOut,
  isAsking: () => permissionQueue.length > 0,
  setAvatarOnly,
  setQuietOneHour,
  setVoice,
  openAsk,
  closeAsk,
  onFramed: placeOverHer,
  getLoadedModelHash: () => loadedModelHash,
  getLastSilhouettePassThrough: () => lastSilhouettePassThrough,
  setLastSilhouettePassThrough: (val) => {
    lastSilhouettePassThrough = val;
  },
});
const syncFramingInputs = (framing: ModelFraming): void =>
  stageInteractions.syncFramingInputs(framing);
const reportReachGeometry = (): void => stageInteractions.reportReachGeometry();
const wireEmotePopover = (): void => stageInteractions.wireEmotePopover();

// ---------- start-up ----------

let loadedModelUrl: string | null = null;
let loadingModelUrl: string | null = null;

const NOT_SHOWN: FailureWords = {
  name: "I can't show that character",
  sentence: "I can't show that character.",
  suggestion: "The file may be damaged, or a part of it may be missing.",
  button: "Choose another one",
};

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
    if (typeof emb.ambientRelightingEnabled === "boolean") {
      const relTelemetry = stage?.setAmbientRelightingEnabled?.(emb.ambientRelightingEnabled);
      if (relTelemetry) {
        document.body.dataset["ambientRelighting"] = relTelemetry.enabled ? "on" : "off";
      }
    }
    if (typeof emb.prosodyChoreographyEnabled === "boolean") {
      stage?.setProsodyChoreographyEnabled?.(emb.prosodyChoreographyEnabled);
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
  if (state.magneticChatState !== undefined && !magneticChatPanel.isDragging()) {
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
    placeOverHer();
    return;
  }
  if (state.modelUrl === null) {
    loadedModelUrl = null;
    loadingModelUrl = null;
    stage.clearModel();
    standIn.hidden = false;
    placeOverHer();
    return;
  }
  if (state.modelUrl === loadedModelUrl || state.modelUrl === loadingModelUrl) return;
  const targetUrl = state.modelUrl;
  loadingModelUrl = targetUrl;
  try {
    // A load that was overtaken by a newer one (or by "Remove") must not touch the stand-in.
    if (await stage.loadModel(targetUrl)) {
      if (loadingModelUrl === targetUrl) loadingModelUrl = null;
      loadedModelUrl = targetUrl;
      const framing = stage.setFraming(state.modelFraming ?? DEFAULT_MODEL_FRAMING);
      placeOverHer();
      syncFramingInputs(framing);
      reportReachGeometry();
      standIn.hidden = true;
      stage.play("wave"); // hello
    } else if (loadingModelUrl === targetUrl) {
      loadingModelUrl = null;
    }
  } catch (error) {
    if (loadingModelUrl !== targetUrl) return;
    loadingModelUrl = null;
    loadedModelUrl = null;
    const message = error instanceof Error ? error.message : String(error);
    console.error(error);
    bridge.reportModelError(message);
    standIn.hidden = false;
    showFailure(NOT_SHOWN, message, () => bridge.importModel());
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
      if (statusEl) statusEl.textContent = "Already saved. Change something to save another one.";
      return;
    }
    const genAtClick = reportGeneration;
    inFlight = true;
    saveBtn.disabled = true;
    if (statusEl) statusEl.textContent = "Saving…";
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
          if (statusEl) statusEl.textContent = `Saved on this PC: ${res.filePath}`;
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
  logToggle.title = "Your conversation (Ctrl+L)";
  logToggle.setAttribute("aria-label", "Your conversation");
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
  bridge.onTaintLineageChange?.((lineage) => taintProvenance.setLineage(lineage));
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
  const phase1Bridge = bridge as AichanBridge & Phase1StageBridgeHooks;
  const stageHudBinder = wireStageTelemetryAndHud({
    bridge,
    voice,
    webcamPresence,
    getStage: () => stage,
    getSenses: () => senses,
    isAsleep: () => asleep,
    getAsleepFor: () => asleepFor,
    getWebcamPausedReason: () => webcamPausedReason,
    getClickThrough: () => clickThrough,
    getHologramShaderEnabled: () => hologramShaderEnabled,
    setHologramShaderEnabled: (on) => {
      hologramShaderEnabled = on;
    },
    getStageLightingMood: () => stageLightingMood,
    setStageLightingMood: (mood) => {
      stageLightingMood = mood;
    },
    getLiveSubtitlesActive: () => liveSubtitlesActive,
    setLiveSubtitlesActive: (on) => {
      liveSubtitlesActive = on;
    },
    setLiveSubtitlesError: (err) => {
      liveSubtitlesError = err;
    },
    getStageYieldedTo2D: () => stageYieldedTo2D,
    setStageYieldedTo2D: (on) => {
      stageYieldedTo2D = on;
    },
    getStageSuspended: () => stageSuspended,
    setStageSuspended: (on) => {
      stageSuspended = on;
    },
    setWebcamResourcePressure: (on) => {
      webcamResourcePressure = on;
    },
    setControlsIsland: (ctrl) => {
      controlsIsland = ctrl;
    },
    setMissionHud: () => undefined,
    setLiveUndoChips: (ctrl) => {
      liveUndoChips = ctrl;
    },
    setGrantShield: (ctrl) => {
      grantShield = ctrl;
    },
    syncControlsIsland,
    syncLiveFooterVisibility,
    showBalloon,
    onError: showCaution,
  });
  phase1Bridge.onStageYield2D?.((req) => {
    stageHudBinder.onStageYield2D(req);
    if (req.yield) {
      void stage?.yieldGpuTo2D?.(getBundledYield2DOptions());
    } else {
      stage?.restoreGpuFrom2D?.();
    }
  });
  wireCoachPracticeButtons((action, pick) => bridge.coachPractice(action, pick));
  wireEmotePopover();
  wireAiReportDialog();
  const mcpElicitationModal = mountMcpElicitationModal(bridge);
  const reflexHudOverlay = mountReflexHudOverlay(bridge);
  new ResizeObserver(updateLayout).observe(balloon);
  new ResizeObserver(updateLayout).observe(askForm);
  new ResizeObserver(updateLayout).observe(marksRegion);
  const shownOrGone = new MutationObserver(() => {
    // What a connected app asked may have lain over her own question.
    updateLayout();
    if (mcpQuestion.hidden) permissionCtrl.appearedAgain();
  });
  for (const panel of [coachOverlay, mcpQuestion]) {
    shownOrGone.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  }

  // If 3D could not start at all, the stand-in is all there is to show.
  standIn.hidden = false;
  try {
    stage = await Stage.create(canvas, { canvas2d });
    stageHudBinder.applyPendingToStage(stage);
  } catch (error) {
    console.error(error);
    bridge.reportModelError(error instanceof Error ? error.message : String(error));
  }

  const disposeStageOnUnload = (): void => {
    if (stageUnloading) return;
    stageUnloading = true;
    webcamPresence.disposeDriver();
    const closing = stage;
    stage = null;
    closing?.attachHologramWebcamDriver?.(null);
    closing?.setHologramModeEnabled(false);
    void closing?.setWebcamPresenceEnabled(false);
    closing?.dispose();
    controlsIsland?.unmount();
    controlsIsland = null;
    mcpElicitationModal?.dispose();
    reflexHudOverlay?.dispose();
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
  hello.hidden = !state.showNotice;
  updateLayout();
  if (state.autoListen) void setVoice(true);
}

window.aichanDebug = () => stage?.debugSnapshot() ?? null;

void start();
