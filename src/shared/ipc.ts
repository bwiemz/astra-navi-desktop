import type { AiReportCategory } from "../core/aiReport.ts";
import type { StagePresenceEnums } from "../core/companionState.ts";
import type { PeripheralCueSignal } from "../core/innerThoughts.ts";
import type { VerifiedToolReceipt } from "../core/runtimeTruth.ts";
import type { AvatarEventKind } from "./avatarMotion.ts";
import type { ComingBrain, ModelDownloadStatusView } from "./brainDownload.ts";
import type { FailureWords } from "./plainWords.ts";
import type { QuestionFacts } from "./questionFacts.ts";
import type { SnapshotCapturedEvent } from "./snapshotUndoEvents.ts";
import type { McpElicitationBridge } from "./v6MountedIpc.ts";
import type { ApprovalPreviewBridge } from "./v61IfcWebMcpIpc.ts";
import type {
  RealtimeReflexActionResult,
  ReflexHudOverlayPayload,
} from "./v75RealtimeReflexIpc.ts";
import type {
  ActionPreview,
  ApprovalBudgetSnapshot,
  PermissionRiskLevel,
} from "../core/riskRules.ts";
import type { TaintLineageSnapshot } from "../core/shadowIfc.ts";
import type { DroppedAttachment } from "../core/dropRouter.ts";
import type {
  CallHushingState,
  MicDevicePreference,
  MicHotplugState,
} from "./nativeVoiceIpc.ts";
import type { ModelFraming } from "./spatialStage.ts";
import type { ExpressiveCueFrame, VisemeFrame } from "./visemes.ts";
import type {
  LiveSubtitlesConfig,
  LiveSubtitlesMode,
  LiveSubtitlesOverlayBackend,
  LiveSubtitlesOverlayPayload,
  LiveSubtitlesPauseReason,
  LiveSubtitlesSpeaker,
  LiveSubtitlesState,
  LiveSubtitlesStatus,
  LiveSubtitlesTelemetry,
  SubtitleCaptionItem,
} from "./liveSubtitles.ts";
import type {
  PerchAnchor,
  PerchBackend,
  PerchPauseReason,
  PerchState,
  PerchStatus,
  PerchTelemetry,
} from "./windowPerching.ts";
import type { StageCropState, StageDrawnSide } from "./stageCrop.ts";
import type {
  StageAnchor,
  StageReachGeometry,
  StageUiOpenState,
  StageWorkPresence,
} from "./workPresence.ts";
import type {
  TacticalCalloutView,
  TacticalGameId,
  TacticalGsiConfigResult,
  TacticalOfficerConfig,
  TacticalOfficerSettingsPatch,
  TacticalOfficerSettingsView,
  TacticalOfficerStatus,
  TacticalSimRacingFormat,
} from "./tacticalOfficer.ts";
import type {
  AgentWorkspaceProbeStatus,
  IsolatedWorkspaceSummaryView,
  OdrAvailabilityStatus,
  OdrConnectorKind,
  OdrDiscoveredConnector,
  OdrManifestPreviewResult,
  OdrOutboundRegistrationStatus,
  OdrRegistrationActionResult,
  WindowsAgentPlatformConfig,
  WindowsAgentPlatformSettingsPatch,
  WindowsAgentPlatformSettingsView,
  WindowsAgentPlatformState,
  WindowsAgentPlatformStatus,
  WorkspaceBackendCapabilityView,
  WorkspaceIsolationLevel,
} from "./windowsAgentPlatform.ts";
import type {
  NativeBwrapSandboxStatus,
  PluginRuntimeKind,
  PluginSandboxPlatformSummary,
  WasmtimeProbeStatus,
} from "./wasmPluginSandbox.ts";
import type {
  CustomBrainBindEndpointRequest,
  CustomBrainBindEndpointResponse,
  CustomBrainBindLocalRequest,
  CustomBrainBindLocalResponse,
  CustomBrainDebugTelemetry,
  CustomBrainDownloadProgressView,
  CustomBrainImportHfRequest,
  CustomBrainImportHfResponse,
  CustomBrainInspectHfRequest,
  CustomBrainInspectHfResponse,
  CustomBrainIpcEnvelope,
  CustomBrainListItemView,
  CustomBrainListRequest,
  CustomBrainListResponse,
  CustomBrainModelEntryView,
  CustomBrainModelKind,
  CustomBrainRemoveRequest,
  CustomBrainRemoveResponse,
  CustomBrainRpcMap,
  CustomBrainRpcMethod,
  CustomBrainSetActiveRequest,
  CustomBrainSetActiveResponse,
  CustomModelFitStatusView,
  CustomModelPreflightReportView,
  CustomModelShardPreflightView,
  EndpointLocalityInfo,
  EndpointLocalityScope,
  HardwareBudgetSettingsPatch,
  HardwareBudgetSettingsView,
  HardwareRecommendProfileRequest,
  HardwareRecommendProfileResponse,
  ResourceGovernorProfileRecommendationView,
  ResourceGovernorSnapshotView,
  VramBudgetProfileSettingView,
  VramBudgetTierIdView,
  VramTierBudgetProfileView,
} from "./customBrainIpc.ts";

export type {
  AgentWorkspaceProbeStatus,
  CustomBrainBindEndpointRequest,
  CustomBrainBindEndpointResponse,
  CustomBrainBindLocalRequest,
  CustomBrainBindLocalResponse,
  CustomBrainDebugTelemetry,
  CustomBrainDownloadProgressView,
  CustomBrainImportHfRequest,
  CustomBrainImportHfResponse,
  CustomBrainInspectHfRequest,
  CustomBrainInspectHfResponse,
  CustomBrainIpcEnvelope,
  CustomBrainListItemView,
  CustomBrainListRequest,
  CustomBrainListResponse,
  CustomBrainModelEntryView,
  CustomBrainModelKind,
  CustomBrainRemoveRequest,
  CustomBrainRemoveResponse,
  CustomBrainRpcMap,
  CustomBrainRpcMethod,
  CustomBrainSetActiveRequest,
  CustomBrainSetActiveResponse,
  CustomModelFitStatusView,
  CustomModelPreflightReportView,
  CustomModelShardPreflightView,
  DroppedAttachment,
  EndpointLocalityInfo,
  EndpointLocalityScope,
  HardwareBudgetSettingsPatch,
  HardwareBudgetSettingsView,
  HardwareRecommendProfileRequest,
  HardwareRecommendProfileResponse,
  IsolatedWorkspaceSummaryView,
  LiveSubtitlesConfig,
  LiveSubtitlesMode,
  NativeBwrapSandboxStatus,
  PluginRuntimeKind,
  PluginSandboxPlatformSummary,
  ResourceGovernorProfileRecommendationView,
  ResourceGovernorSnapshotView,
  VramBudgetProfileSettingView,
  VramBudgetTierIdView,
  VramTierBudgetProfileView,
  WasmtimeProbeStatus,
  LiveSubtitlesOverlayBackend,
  LiveSubtitlesOverlayPayload,
  LiveSubtitlesPauseReason,
  LiveSubtitlesSpeaker,
  OdrAvailabilityStatus,
  OdrConnectorKind,
  OdrDiscoveredConnector,
  OdrManifestPreviewResult,
  OdrOutboundRegistrationStatus,
  OdrRegistrationActionResult,
  TacticalCalloutView,
  TacticalGameId,
  TacticalGsiConfigResult,
  TacticalOfficerConfig,
  TacticalOfficerSettingsPatch,
  TacticalOfficerSettingsView,
  TacticalOfficerStatus,
  TacticalSimRacingFormat,
  WindowsAgentPlatformConfig,
  WindowsAgentPlatformSettingsPatch,
  WindowsAgentPlatformSettingsView,
  WindowsAgentPlatformState,
  WindowsAgentPlatformStatus,
  WorkspaceBackendCapabilityView,
  WorkspaceIsolationLevel,
  LiveSubtitlesState,
  LiveSubtitlesStatus,
  LiveSubtitlesTelemetry,
  ModelFraming,
  PerchAnchor,
  PerchBackend,
  PerchPauseReason,
  PerchState,
  PerchStatus,
  PerchTelemetry,
  PeripheralCueSignal,
  PermissionRiskLevel,
  SnapshotCapturedEvent,
  StagePresenceEnums,
  SubtitleCaptionItem,
  VerifiedToolReceipt,
};

/** Types shared by the main process and the window. No runtime code lives here. */

export const MOODS = [
  "neutral",
  "happy",
  "excited",
  "thinking",
  "surprised",
  "worried",
  "smug",
  "sad",
] as const;
export type Mood = (typeof MOODS)[number];

export type PermissionDecision = "allow" | "allow-session" | "deny";

/** What "forget that last message" came to. */
export interface ForgotLastTurn {
  /** Whether a message went from the conversation just now. */
  removed: boolean;
  userText: string | null;
  forgottenMemories: number;
  /** Where something was put since that message and is left alone on purpose, in plain words. */
  kept?: string[];
  /**
   * Where it still is because the file is busy, in plain words; it goes as soon as the file is
   * free. Without `removed`: no other message was taken, as this one was not finished before
   * (and is now, when the list is empty).
   */
  waiting?: string[];
  /** That could not be noted for her next start: closing her before then leaves it there. */
  endsWithHer?: boolean;
}

/** What "forget all past conversations" came to. */
export interface ConversationsForgotten {
  /** Copies of her notes, set aside as damaged, that could not be looked through. */
  readonly damagedNotes: number;
}

/** What a voice-side "hold for his words" request answers (phase 8B-1). */
export type HoldForWordsResult = "held" | "interrupted" | "none";
/** What the listener is doing while a hold is open. */
export type HoldListenerState = "busy" | "idle" | "called";
/** How the voice side releases a hold. */
export type VoiceHoldRelease = "words" | "no-words" | "not-for-her" | "answered-here";
/** Every way a hold can end. */
export type HoldEnd =
  | VoiceHoldRelease
  | "limit"
  | "cap"
  | "link-closed"
  | "edit"
  | "aborted"
  | "turn-ended";

export interface PermissionRequest {
  id: string;
  /** Plain question shown to the user, e.g. "Run this command?" */
  title: string;
  /** The exact thing that would happen: a command, a file path, a URL. */
  detail: string;
  /** Extra context from the assistant about why, when it gave one. */
  note: string | null;
  /** The rules ask with care: for a private place, for her own settings, for what reaches far. */
  sensitive: boolean;
  /** Whether "allow for this session" can be offered. */
  canRemember: boolean;
  /** Risk classification badge for the approval card. */
  risk?: PermissionRiskLevel;
  /** Optional unified diff preview when overwriting or creating files. */
  diff?: string | null;
  /** Optional raw command or script text for collapsible preview. */
  rawCommand?: string | null;
  /** Underlying tool name for exact single-target declassification binding (`v6.1`). */
  toolName?: string;
  /** Enriched 4-row impact & counterfactual dry-run preview (`F6.4` + `v6.1`). */
  actionPreview?: ActionPreview;
  /** The checker's plain facts: what it touches, whether it can be undone, what is sent. */
  facts?: QuestionFacts;
}

/** One error word for word, shown in a card under her reply. Desktop main strips `openPath` and `root`. */
export interface DetailItem {
  source: "build" | "diagnostics" | "tests";
  /** As the project names it, shown. */
  file?: string;
  line?: number;
  column?: number;
  /** The tool's words, cleaned, at most 500 characters. */
  text: string;
  severity?: "error" | "warning";
  /** Absolute; stripped by desktop main. */
  openPath?: string;
  /** The approved build-watch root it lies under; stripped likewise. */
  root?: string;
  /** Added by desktop main for the renderer. */
  jumpId?: string;
  /** The compiler's own code (MSVC's `C2065`), which the build parser takes out of the text. */
  code?: string;
  /** The failure this item belonged to has since passed; it no longer counts as a held error. */
  resolved?: true;
  /** The story offer this card carries, when one was made. */
  offerId?: string;
  /** The saved story this card calls back, when one matched. */
  storyId?: string;
}

/** Whether a card holds an error: any item that isn't a warning (one naming no severity is one) or resolved. */
export function cardHoldsError(items: readonly DetailItem[]): boolean {
  return items.some((item) => item.severity !== "warning" && item.resolved !== true);
}

/** For each jump id asked about: the editor that would open it now, or null. */
export type IdeCanOpenAnswer = Record<string, { ide: string } | null>;

/** How opening a jump id ended; a refusal is in plain words, never a path or a stack. */
export type IdeOpenAnswer = { ok: true } | { ok: false; reason: string };

/** Why a mark may no longer point at what he marked ("these two", 8A). */
export type StaleReasonView =
  | { moved: { from: number; to: number } }
  | { gone: true }
  | { branch: { was: string; now: string } };

/**
 * One of his marks as the panel shows it. Never more of its text than `preview`, and none when
 * `hidden` (its window is excluded now). Desktop main strips `openPath` and `root`, as for DetailItem.
 */
export interface MarkView {
  label: "A" | "B";
  source: string;
  route: "ide" | "atspi" | "clipboard";
  takenAt: number;
  /** "Source/Shooter/MyActor.cpp:118-131" or "ShooterGame.log:4212"; null when unanchored or hidden. */
  place: string | null;
  /** "main @ 3f2a91c · committed" or "16:04:33 · Warning · LogShooter"; null when unknown or hidden. */
  revision: string | null;
  /**
   * "appears 7 times; I took the one at 16:04:33": a log line found more than once in his logs
   * (spec §3, R74). Absent when it was found once, for any other mark, and when hidden.
   */
  repeats?: string;
  /** The first 3 lines of the redacted text, at most 400 characters; "" when hidden. */
  preview: string;
  moreLines: number;
  cut: boolean;
  stale: StaleReasonView | null;
  hidden: boolean;
  /** Absolute; stripped by desktop main. */
  openPath?: string;
  /** Stripped by desktop main. */
  root?: string;
  /** Added by desktop main for the renderer. */
  jumpId?: string;
}

/** One fact worked out before the question goes to the model, and shown on the card whatever it says. */
export interface EvidenceLine {
  tag: "for" | "against" | "neutral";
  text: string;
}

/** One mark a reply was asked with, as its log entry names it: never the mark's text (R66a). */
export interface MarkedAsk {
  label: "A" | "B";
  place: string | null;
}

/** What the page is told when the panel's change failed: never the daemon's words (a path, say). */
export const MARKS_NOT_CHANGED = "Her marks could not be changed.";

/** Both marks, the evidence between them, and what she says about them now (said once). */
export interface MarksView {
  marks: MarkView[];
  evidence: EvidenceLine[];
  notice: string | null;
  /** A first press is waiting for him to copy and press again. */
  awaitingCopy: boolean;
}

/** One error the build watch saw, as a story or its draft keeps it (C1). */
export interface StoryErrorItemView {
  code?: string;
  file?: string;
  line?: number;
  column?: number;
  text: string;
}

/** One run of a failure chain, up to the run that passed. */
export interface StoryStepView {
  at: string;
  outcome: "failed" | "passed";
  branch: string;
}

/** The pass a story was offered for. */
export interface StoryEvidenceView {
  project: string;
  target: string;
  branch: string;
  run: string;
  passedAt: string;
}

/**
 * A story offer's draft as her review card shows it: built by code from what the watch saw, with
 * no match key, and the words for when it comes back. Only the goal and the fix are his to write.
 */
export interface StoryDraftView {
  goal: string;
  items: StoryErrorItemView[];
  redForMs: number;
  failedRuns: number;
  steps: StoryStepView[];
  evidence: StoryEvidenceView;
  when: string;
}

/**
 * The review card's draft, and whether the store can read now: false is "Unlock to save." with
 * Save disabled. `ended` once the offer is no longer held.
 */
export type StoryDraftAnswer = { draft: StoryDraftView; readable: boolean } | { ended: true };

/** How saving a story ended; a refusal's `reason` is the card's own words. */
export type StorySaveResult = { ok: true } | { ok: false; reason: string };

export type BrainEvent =
  | { type: "status"; state: "idle" }
  /** `spoken` is true when the message being answered was said aloud. */
  /** `initiated` is true when she is speaking first, about something that happened. */
  /** `away` is true when the message came from one of the user's other devices. */
  /** `correction` is true when she is putting right a reply of her own, not telling of an event. */
  /** `reply` names this reply segment, so her voice and the window agree on what went unspoken. */
  /** `otherLanguage` is true when he wrote or spoke in another language than the one she is set to. */
  | {
      type: "status";
      state: "thinking";
      spoken: boolean;
      initiated: boolean;
      away?: boolean;
      correction?: boolean;
      reply?: string;
      otherLanguage?: boolean;
    }
  /**
   * Getting her language model ready: fetching it, then loading it. "none": the download was
   * given up.
   */
  | ({ type: "setup"; stage: "downloading" | "loading" | "ready" | "none" } & ComingBrain)
  /**
   * Her reply opens. `cardError`: the items its card holds so far include an error, so the page
   * plays no success nod beside it (G37). Sent only when true; an error noted after this comes
   * with the card itself. `marked` ("these two", 8A): the model call behind this reply segment,
   * on this PC, carried his marks. Each mark's label and shown place (as the panel shows it, null
   * when unanchored) and the evidence lines the call was given, which the page keeps in the
   * reply's log entry. Never a mark's text. Sent only then.
   */
  | {
      type: "reply-start";
      cardError?: true;
      marked?: { marks: MarkedAsk[]; evidence: EvidenceLine[] };
    }
  | { type: "text"; delta: string }
  | { type: "reply-end" }
  | { type: "mood"; mood: Mood }
  | { type: "activity"; label: string }
  /**
   * The tool behind the last `activity` has ended: `ok` false when it did nothing ("No control
   * matches", "Nothing was clicked", "That failed"), as the tool gate judges it. Sent once per
   * call whose step was shown, and only while its reply is still running; the steps of skills
   * and workflows, and progress notes, never get one.
   */
  | { type: "activity-ended"; ok: boolean }
  /**
   * Her brain is still reading a long request, as one on the processor alone does for a minute or
   * more before it writes anything: `progress` is the share read, 0 to 1. `label` null: the wait
   * is over and her reply has begun. Never a step of the trail.
   */
  | { type: "waiting"; label: string | null; progress: number | null }
  | { type: "permission"; request: PermissionRequest }
  /**
   * `allowed` is how the question really ended, whatever was pressed in the window. `reason`
   * "spoke-over": he talked over the question, which closed it unapproved. "said-no": the no was
   * his own answer, given wherever he gave it (this window, another one, the daemon), not one
   * made for him by her reply being stopped.
   */
  | {
      type: "permission-resolved";
      id: string;
      allowed: boolean;
      reason?: "spoke-over" | "said-no";
    }
  /** Something she said does not match what actually happened; shown beneath her reply. */
  | { type: "caution"; message: string }
  /** Structured SHA-256 verified tool receipts decoupled from free-form LLM prose (H1.2). */
  | {
      type: "tool-receipts";
      receipts: VerifiedToolReceipt[];
      /** What ran before this second go at the same request, shown already: only her words are held to it. */
      earlier?: VerifiedToolReceipt[];
    }
  /**
   * What her tools read word for word in reply `reply` (its `status: thinking` id), for the card
   * under it: at most 5 items, errors first; `more` counts the rest. Sent once, before `reply-end`.
   */
  | { type: "detail"; reply: string; items: DetailItem[]; more: number }
  /** Pre-change snapshot captured for 1-click Quick-Undo chips in `#live-footer`. */
  | SnapshotCapturedEvent
  /** His marks A and B as they are now ("these two", 8A). Stays on this PC: never sent on. */
  | { type: "marks"; view: MarksView }
  /** Her work paused while his words are made out (8B-1), and how that pause ended. */
  | { type: "hold"; state: "held" }
  | { type: "hold"; state: "settled"; how: HoldEnd }
  /** Deterministic per-turn / per-episode approval budget tripped (`v6.1`). */
  | { type: "approval-budget-paused"; summary: ApprovalBudgetSnapshot }
  /** `failure`: the same in everyday words, with the one thing to do about it. */
  | { type: "error"; message: string; failure?: FailureWords };

export type VoiceState = "off" | "starting" | "listening" | "hearing" | "transcribing";

export interface VoicePlaybackAck {
  chunkId?: number;
  text?: string;
  startedAtMs: number;
  durationMs: number;
  /** "scheduled" when queued for playback, "started" when the audio really began. */
  phase?: "scheduled" | "started";
}

export type VoiceEvent =
  /** `forHer`: speech heard now counts as said to her (no name needed, or a talk is open). */
  | { type: "state"; state: VoiceState; forHer?: boolean }
  /** What was just heard began with her name. Carries no text: it only turns her gaze. */
  | { type: "addressed" }
  /** Subtle non-interrupting avatar backchannel nod on Smart Turn v3 hesitation hold (`> 600 ms`). */
  | { type: "hold-nod"; silenceMs: number; probability: number; amplitude: number }
  /** What the user was understood to have said. */
  /** `from` names the device, for a message sent from one of the user's other devices. */
  /** `noReply` is true for something heard that she will not answer (her name alone). */
  /** `raw` is what the recognizer wrote, when the words he taught changed `text`. */
  | { type: "heard"; text: string; from?: string; noReply?: boolean; raw?: string }
  /** A sentence/clause of her speech, ready to play, with time-aligned visemes & expressive cues. */
  | {
      type: "audio";
      samples: Float32Array;
      sampleRate: number;
      visemes?: VisemeFrame[];
      cues?: ExpressiveCueFrame[];
      text?: string;
      chunkId?: number;
      streaming?: boolean;
      gainScale?: number;
      isFiller?: boolean;
      voiced?: boolean;
      fillerVariantId?: string;
    }
  /** Stop talking now and drop anything queued (optional smooth crossfade abort in ms). */
  | { type: "stop"; fadeOutMs?: number }
  /** Her speech for this reply (the `reply` of its `status thinking`) was dropped before its end. */
  | { type: "unspoken"; reply: string }
  | { type: "error"; message: string };

export interface AvatarReactionEvent {
  event: AvatarEventKind;
  detail?: string;
}

export type PickedMotionClip =
  | {
      ok: true;
      canceled: false;
      name: string;
      format: "vrma" | "vmd";
      bytesBase64: string;
    }
  | { ok: false; canceled: boolean; error?: string };

export interface AiReportSubmission {
  category: AiReportCategory;
  note: string;
  includeExcerpt: boolean;
  replyExcerpt?: string;
  userPromptExcerpt?: string;
}

export type AiReportResult =
  | { ok: true; filePath: string; issueUrl: string }
  | { ok: false; error: string };

export interface DropFilesResult {
  avatarsLoaded: string[];
  attachments: DroppedAttachment[];
  calendarAdded: string[];
  notes: string[];
}

export interface InferenceLocalityView {
  provider: "local" | "openai-compatible" | "local-llama" | "mlx" | "openai" | "anthropic" | "gemini";
  scope: "local-gguf" | "local-loopback" | "private-lan" | "remote-internet";
  host: string | null;
  leavesMachine: boolean;
  label: string;
}

export type WebcamPresenceState =
  | "off"
  | "starting"
  | "active"
  | "paused"
  | "unavailable"
  | "denied"
  | "error";

export type WebcamPauseReason = "hidden" | "game-mode" | "hands-off" | "screen-locked" | null;

/** Live non-pixel status metadata for opt-in local webcam presence tracking. */
export interface WebcamPresenceStatus {
  enabled: boolean;
  state: WebcamPresenceState;
  detail: string;
  present: boolean;
  pauseReason: WebcamPauseReason;
}

/**
 * Purely geometric normalized vector from Astra's stage window center to the currently focused
 * non-Astra work window center (`[-1, 1]`). Carries zero window titles, app names, or PIDs.
 */
export interface ActiveWindowDirection {
  /** Horizontal screen-relative direction: -1 = left of Astra, +1 = right of Astra. */
  dx: number;
  /** Vertical screen-relative direction: +1 = above Astra, -1 = below Astra. */
  dy: number;
  /** Monotonic sequence counter incremented whenever focus changes to a different window. */
  windowSeq: number;
}

export type SharedAttentionGazeTargetKind =
  | "none"
  | "viewer"
  | "active_window"
  | "text_caret"
  | "failing_terminal";

/**
 * Strictly geometry-and-enum-only gaze hint bridged from `SharedAttention` / `SpatialContextBinder`.
 * Contains ZERO window titles, file paths, app names, or raw text (`H1.4c`).
 */
export interface SharedAttentionGazeSignal {
  targetKind: SharedAttentionGazeTargetKind;
  /** Normalized horizontal screen direction in `[-1, 1]` (-1 = left of stage, +1 = right). */
  dx: number;
  /** Normalized vertical screen direction in `[-1, 1]` (+1 = above stage, -1 = below). */
  dy: number;
  /** Confidence in `[0, 1]`. */
  confidence: number;
  /** Optional glance duration in seconds (default `1.2 s`, clamped to `[0.35, 3.0]`). */
  holdSec?: number;
}

/** Embodied 3D stage settings shared between Settings, main process, and 60 FPS stage renderer. */
export interface StageEmbodimentConfig {
  /** Procedural 0-VRAM oculesics gaze & physiological blink/saccade controller (0 Hz idle settle). */
  oculesicsGaze: boolean;
  /** Opt-in GPU neural facial lip-sync / streaming co-speech gesture adapters (0-VRAM heuristic default). */
  neuralFaceGesture: boolean;
  /** Real detected primary GPU total VRAM in GiB from main-process hardware probe (never fabricated). */
  gpuVramGb?: number;
  /** Real detected primary GPU free VRAM in GiB when available, or null. */
  gpuFreeVramGb?: number | null;
  /** Real detected primary GPU device name when available, or null. */
  gpuName?: string | null;
  /** Optional loopback Audio2Face-3D ONNX/HTTP inference endpoint (`http://127.0.0.1:<port>/...`). */
  audio2FaceEndpointUrl?: string;
  /** Optional loopback DiffSHEG/GestureLSM inference endpoint (`http://127.0.0.1:<port>/...`). */
  gestureEndpointUrl?: string;
  /** FLAME-free ICT-FaceKit (MIT) L2 9-band SH ambient room-probe relighting toggle (default ON). */
  ambientRelightingEnabled?: boolean;
  /** Prosody-coupled co-speech head/eyebrow/gesture choreography toggle (default ON). */
  prosodyChoreographyEnabled?: boolean;
}

export type StageNeuralFaceProvider =
  | "heuristic-zero-vram"
  | "audio-dsp-arkit52"
  | "loopback-neural"
  | "onnx-local";

export type StageNeuralGestureProvider =
  | "heuristic-zero-vram"
  | "prosody-smplx-stream"
  | "loopback-neural"
  | "onnx-local";

/** Live neural facial & gesture animation telemetry reported by the 3D stage (`H2.3b`). */
export interface StageNeuralAnimationTelemetry {
  enabled: boolean;
  gpuVramGb: number;
  gpuFreeVramGb: number | null;
  gpuName: string | null;
  eligible: boolean;
  reason: string;
  faceProvider: StageNeuralFaceProvider;
  faceFramesProcessed: number;
  gestureProvider: StageNeuralGestureProvider;
  gestureFramesProcessed: number;
  audio2faceEndpoint: string;
  gestureLsmEndpoint: string;
  updatedAtMs: number;
}

/** Public view of one paired E2E sync peer (never includes private keys or shared secrets). */
export interface SyncPairedPeerView {
  nodeId: string;
  label: string;
  endpoint: string;
  fingerprint: string;
  pairedAt: string;
  lastSyncedAt: string | null;
}

/** Active one-time pairing code displayed to the local Settings window while open. */
export interface SyncActiveCodeView {
  code: string;
  endpoint: string;
  nodeId: string;
  fingerprint: string;
  expiresAt: string;
  failedAttempts: number;
  lockedOutSources: number;
}

/** Incoming peer awaiting explicit local fingerprint confirmation on the host device. */
export interface SyncPendingIncomingView {
  nodeId: string;
  label: string;
  endpoint: string;
  fingerprint: string;
  expiresAt: string;
  localApproval: "pending" | "approved";
  joinerConfirmed: boolean;
}

/** Verified remote peer awaiting explicit user fingerprint confirmation on the joining device. */
export interface SyncPendingOutgoingView {
  ticket: string;
  nodeId: string;
  label: string;
  endpoint: string;
  fingerprint: string;
  expiresAt: string;
}

/** Result summary of a manual E2E sync run triggered from Settings or RPC. */
export interface SyncRunResultView {
  exported: number;
  skipped: number;
  tombstones: number;
  episodesExported: number;
  episodeTombstones: number;
  syncedPeers: number;
  appliedFromPeers: number;
  memoryApplied: number;
  memoryRejected: number;
  errors: string[];
}

/** Lazy E2E encrypted LAN sync status metadata for Settings (zero private keys or secrets). */
export interface SyncSettingsSummaryView {
  initialized: boolean;
  nodeId: string | null;
  fingerprint?: string | null;
  pairedPeers: number;
  peers?: SyncPairedPeerView[];
  recordCount: number;
  lastSyncAt?: string | null;
  listenerEnabled: boolean;
  listenerRunning: boolean;
  listenerUrl: string | null;
  listenerHost?: string;
  listenerPort?: number;
  listenerLanOptIn?: boolean;
  listenerError?: string | null;
  activeCode?: SyncActiveCodeView | null;
  pendingIncoming?: SyncPendingIncomingView | null;
  pendingOutgoing?: SyncPendingOutgoingView | null;
}

/** Serialized magnetic chat snap/detach geometry shared across main/preload/renderer (`R-4b`). */
export interface MagneticChatStatePayload {
  version: 1;
  mode: "snapped" | "detached";
  snappedEdge: "left" | "right" | "top" | "bottom" | null;
  cornerAlign: "start" | "center" | "end";
  offsetAlongEdge: number;
  drawerBounds: { x: number; y: number; width: number; height: number };
  displayId: string | null;
}

export interface AppState {
  /** URL of the imported model on the private in-app protocol, or null when none is imported. */
  modelUrl: string | null;
  /** Short hash of the active model file for per-model framing persistence. */
  modelHash: string | null;
  /** Saved per-model camera zoom/offset and lighting/outline framing, if any. */
  modelFraming: ModelFraming | null;
  /** The imported model's own name and usage notes, shown under About. */
  modelCredit: { name: string; terms: string } | null;
  /** Shown once on first launch and from the tray's About item. */
  notice: string;
  showNotice: boolean;
  /** Switch the microphone on straight away (the "listen for her name" setting). */
  autoListen: boolean;
  /**
   * The window cannot change its size on this desktop, so it is always the middle size
   * and the conversation log opens over the balloon's place, not beside her.
   */
  fixedSize: boolean;
  /** How the stage window shows her page; null or absent means it fills the window. */
  stageCrop?: StageCropState | null;
  /** Desktop window mode (`floating` overlay or `solid-docked` window). */
  windowMode: "floating" | "solid-docked";
  /** Battery-conscious 3D stage mode (reduced FPS and scaled pixel density). */
  lowPowerStage: boolean;
  /** Average frame pacing for the stage (G28); off means strict, the default. */
  stageFullFrameRate: boolean;
  /** Opt-in local webcam presence & head-parallax tracking (off by default, RAM-only). */
  webcamPresence: boolean;
  /** Opt-in Hologram Mode: off-axis 3D projection camera + eye contact / active-window glancing (off by default). */
  hologramMode: boolean;
  /** Opt-in Cortana-inspired Fresnel hologram visual shader (off by default). */
  hologramShader?: boolean;
  /** Opt-in music-reactive co-listening avatar sway (off by default). */
  musicReactive?: boolean;
  /** Persisted magnetic snap-and-detach chat drawer geometry (`R-4b`). */
  magneticChatState?: MagneticChatStatePayload | null;
  /** Opt-in Window Perching: Astra sits on the active desktop window's title bar and dodges the cursor (off by default). */
  windowPerching: boolean;
  /** Opt-in live subtitles & translation click-through overlay (off by default, RAM-only). */
  liveSubtitles?: boolean;
  /** Embodied 3D stage settings (`oculesicsGaze`, opt-in `neuralFaceGesture`). */
  stageEmbodiment?: StageEmbodimentConfig;
  /** Whether mouse clicks currently pass through the overlay window. */
  clickThrough: boolean;
  /** Active inference locality so the UI clearly shows whenever inference leaves this machine. */
  inferenceBackend?: InferenceLocalityView;
  /** Optional Day-1 background brain download state so the avatar greets immediately. */
  brainDownloading?: ComingBrain | null;
}

/** What she is taking in or held back from right now. Each is shown as a small badge when true. */
export interface Senses {
  /** She keeps an eye on which window is in front. */
  watching: boolean;
  /** She keeps the last stretch of what the PC played. */
  hearingPc: boolean;
  /** Opt-in live subtitles & translation overlay is currently enabled and active. */
  liveSubtitles?: boolean;
  /** Opt-in local webcam presence tracking is currently enabled and active. */
  webcamPresence?: boolean;
  /** Opt-in Hologram Mode (off-axis 3D camera + eye contact) is currently enabled and active. */
  hologramMode?: boolean;
  /** Opt-in Window Perching (sitting on the active window's title bar) is currently enabled and active. */
  windowPerching?: boolean;
  /** The station for other devices is open, and how many devices are paired with it. */
  station: { open: boolean; paired: number };
  handsOff: boolean;
  doNotDisturb: boolean;
  /** The microphone is on all the time, waiting for her name. */
  waitingForName: boolean;
  /** The names of the user's other machines, for a suggestion in the message box. */
  machines: string[];
  /** A calendar was added, so that she can say what is on it. */
  hasCalendar?: boolean;
}

/** What the page needs to know to draw her as little as possible and in the right state. */
export interface Presence {
  visible: boolean;
  asleep: boolean;
  /** The game her brain was put away for, when that is why she is asleep. */
  asleepFor?: string;
  /** When non-null, webcam capture must pause and release camera tracks immediately. */
  webcamPausedReason?: WebcamPauseReason;
  /** Count of background missions/research/board jobs currently active. */
  activeJobs?: number;
  /** Count of active pc-local scoped CapabilityGrants (`SA-5b`). */
  activeGrants?: number;
  /** True when the active conversation context carries untrusted screen/outside text (`T-1`). */
  contextTainted?: boolean;
  /** Live `ShadowIfcTracker` plain-English taint lineage metadata for the provenance drawer (`v6.1`). */
  taintLineage?: TaintLineageSnapshot;
  /** True when the window's brain runs in her daemon, which the desktop is attached to. */
  attached?: boolean;
  senses: Senses;
}

/**
 * How much room the window takes: just her; her with a balloon or the message box; or
 * her with the conversation log open beside her.
 */
export type WindowLayout = "compact" | "balloon" | "log";

/** One past exchange as the conversation log shows it. */
export interface PastExchange {
  at: string;
  said: string;
  reply: string;
}

/**
 * The window is as small as it can be around the character, and grows up and to the
 * left (its bottom-right corner stays put) while the balloon or the message box is open.
 */
export const WINDOW_COMPACT = { width: 280, height: 430 } as const;
export const WINDOW_EXPANDED = { width: 440, height: 820 } as const;
/** With the conversation log open: the same height, and a panel's width more to the left. */
export const WINDOW_LOG = { width: 760, height: 820 } as const;

/**
 * The size a layout gets on a screen with this much room: its own size where that fits,
 * and otherwise as much as the screen has, less a margin. Never smaller than she is.
 */
export function fitWindow(
  size: { width: number; height: number },
  room: { width: number; height: number },
  margin = 24,
): { width: number; height: number } {
  return {
    width: Math.max(WINDOW_COMPACT.width, Math.min(size.width, room.width - margin)),
    height: Math.max(WINDOW_COMPACT.height, Math.min(size.height, room.height - margin)),
  };
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A window's bottom-right corner: the part of her window that stays put as it grows. */
export interface Corner {
  right: number;
  bottom: number;
}

/**
 * Where a window of this size goes when its bottom-right corner belongs at `corner`:
 * there, unless part of it would then be off the work area, in which case it is moved
 * in just far enough to be whole. (She may stand near the left or top edge; the panel
 * that opens beside her must still be on the screen.) Where the area is smaller than
 * the window, its left and top edges are the ones kept in view.
 */
export function placeByCorner(
  corner: Corner,
  size: { width: number; height: number },
  area: Box,
): Box {
  const x = Math.max(area.x, Math.min(corner.right - size.width, area.x + area.width - size.width));
  const y = Math.max(
    area.y,
    Math.min(corner.bottom - size.height, area.y + area.height - size.height),
  );
  return { x, y, width: size.width, height: size.height };
}

/** The corner a window was moved away from to fit, and where it was put instead. */
export interface HeldCorner {
  corner: Corner;
  placed: Box;
}

/**
 * Resizes a window about its bottom-right corner, keeping it on the work area. When it
 * had to be moved in from an edge, the corner it left is handed back as `held`: pass it
 * in again at the next resize and, as long as nobody moved the window meanwhile, it
 * shrinks back to where the user had put it and not to where it was pushed.
 */
export function resizeAboutCorner(
  bounds: Box,
  size: { width: number; height: number },
  area: Box,
  held: HeldCorner | null,
): { bounds: Box; held: HeldCorner | null } {
  const untouched =
    held !== null &&
    held.placed.x === bounds.x &&
    held.placed.y === bounds.y &&
    held.placed.width === bounds.width &&
    held.placed.height === bounds.height;
  const corner = untouched
    ? held.corner
    : { right: bounds.x + bounds.width, bottom: bounds.y + bounds.height };
  const placed = placeByCorner(corner, size, area);
  const moved =
    placed.x + placed.width !== corner.right || placed.y + placed.height !== corner.bottom;
  return { bounds: placed, held: moved ? { corner, placed } : null };
}

/**
 * RB45: resizes a window about its top-right corner, keeping it on the work area. While her
 * balloon opens below her at a work spot her body is drawn at the window's top, so that corner
 * is the part that must not move. Where the area is smaller than the window, its left and top
 * edges are the ones kept in view, as `placeByCorner` does.
 */
export function resizeAboutTopRight(
  bounds: Box,
  size: { width: number; height: number },
  area: Box,
): Box {
  const right = bounds.x + bounds.width;
  const x = Math.max(area.x, Math.min(right - size.width, area.x + area.width - size.width));
  const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - size.height));
  return { x, y, width: size.width, height: size.height };
}

export const APP_NOTICE =
  "Astra Navi Desktop is an open-source, local-first AI desktop companion. " +
  "Local LLM inference, local voice, local memory, and explicit user approvals run on your own hardware by default; " +
  "data leaves this computer only when you explicitly opt into a LAN or cloud provider, public web lookup, or paired device.";

/** Alias retained for existing imports across main/station/tests. */
export const UNOFFICIAL_NOTICE = APP_NOTICE;

export interface CoachOverlayStepState {
  title: string;
  instruction: string;
  stepIndex: number;
  totalSteps: number;
  ariaAnnouncement?: string;
  /** Present while the card walks a practice lesson (phase 9 E1). */
  practice?: CoachPracticeCardState;
}

/** A practice on the main window's coach card: her line, the question asked, and its parts. */
export interface CoachPracticeCardState {
  say?: string;
  asking?: "which-part" | "did-it-work";
  /** While "Which part?" is asked: one button per step, by number. */
  parts?: { number: number; title: string }[];
  /** Her end line is on the card and nothing more is asked: no practice buttons. */
  over: boolean;
}

/** What a practice button on the main window's coach card sends (`coach:practice`). */
export type CoachPracticeCardAction = "hint" | "again" | "done" | "yes" | "no" | "pick";

/** The API the preload script exposes to the window as `window.aichan`. */
export interface AichanBridge {
  ready(): Promise<AppState>;
  send(text: string): void;
  /** The ask box was opened or typed into: her brain may be got ready for what comes. */
  messageComing?(): void;
  /** His press on "Go on with the download". Says how it stands then. */
  goOnWithBrainDownload?(): Promise<ModelDownloadStatusView>;
  interrupt(): void;
  answerPermission(id: string, decision: PermissionDecision): void;
  /**
   * `anchor`: the corner the window keeps as it resizes, bottom-right or top-right while her
   * balloon opens below her at a work spot (RB45). `drawn`: the side her body is drawn at, which
   * picks the crop of the fixed page.
   */
  setLayout(layout: WindowLayout, anchor?: StageAnchor, drawn?: StageDrawnSide): void;
  /**
   * The most recent exchanges from earlier sessions, oldest first. Empty when none are kept.
   * With `before` (the time of an exchange) the latest ones said earlier than that.
   */
  history(limit?: number, before?: string): Promise<PastExchange[]>;
  /** Puts text on the clipboard: used by the log's copy control. */
  copyText(text: string): void;
  openSettings(): void;
  /** Starts importing a character model, as the tray menu's entry does. */
  importModel(): void;
  /** Persists per-model zoom, pan, rim light, and outline thickness overrides. */
  saveModelFraming(modelHash: string, framing: ModelFraming): void;
  /** Opens a local file picker for a `.vrma` (VRM) or `.vmd` (MMD) animation clip. */
  pickMotionClip(): Promise<PickedMotionClip>;
  /** Toggles click-through lock on the overlay window. */
  setClickThrough(on: boolean): void;
  /** Toggles the Hands-Off kill switch immediately from the hover mini-toolbar. */
  setHandsOff(off: boolean): void;
  /** Handles dropped `.vrm`/`.pmx`, documents/images, or `.ics` files. */
  handleDroppedFiles(paths: string[]): Promise<DropFilesResult>;
  /** Removes the last user turn and its reply/memories cleanly. */
  forgetLastTurn(): Promise<ForgotLastTurn>;
  /** Saves a local redacted AI output report (Microsoft Store 11.16 compliance) and returns an optional issue URL. */
  reportAiOutput(input: AiReportSubmission): Promise<AiReportResult>;
  /** The full path of a file dropped onto the window, or "" when it has none. */
  pathForFile(file: File): string;
  openLink(url: string): void;
  reportModelError(message: string): void;
  /** Turns the microphone conversation on or off. */
  setListening(on: boolean): void;
  /** Microphone audio: mono, 16 kHz. */
  sendAudio(samples: Float32Array): void;
  /** Tells the app whether her voice is coming out of the speakers right now. */
  setSpeaking(speaking: boolean): void;
  /** Reports exact `AudioContext` `source.start()` wall-clock scheduling ACK to sync `BargeInController`. */
  reportPlaybackAck?(ack: VoicePlaybackAck): void;
  reportPlaybackStopped?(s: { at: number }): void;
  /** Updates automatic CPU silhouette click-through without altering the user's Click-Through Lock. */
  setSilhouettePassThrough?(passThrough: boolean): void;
  /** Toggles calm 1-hour Quiet / Tuck posture from the hover Controls Island. */
  setQuietForOneHour?(active: boolean): void;
  /** Excises tainted screen/outside turns and starts a clean topic (`T-1`). */
  clearContextTaint?(): Promise<{ cleared: boolean }>;
  /** Starts a new conversation: she no longer has the old one in mind, but it is not erased. */
  newConversation?(): Promise<void>;
  /** Receives live updates when the conversation context taint state changes (`T-1`). */
  onContextTaintChange?(listener: (tainted: boolean) => void): void;
  /** Receives live `ShadowIfcTracker` plain-English taint lineage updates (`v6.1`). */
  onTaintLineageChange?(listener: (lineage: TaintLineageSnapshot) => void): void;
  onVoiceEvent(listener: (event: VoiceEvent) => void): void;
  onBrainEvent(listener: (event: BrainEvent) => void): void;
  onAppState(listener: (state: AppState) => void): void;
  onShowNotice(listener: () => void): void;
  onFocusInput(listener: () => void): void;
  /** The app asks for the microphone to be switched on or off (from the tray menu). */
  onListenRequest(listener: (on: boolean) => void): void;
  /** Whether her window can be seen, and whether her brain is put away (she sleeps). */
  onPresence(listener: (presence: Presence) => void): void;
  /** Past conversations were erased on purpose: the log must drop what it shows of them. */
  onForgotten(listener: () => void): void;
  /**
   * Her reply was stopped, and what was waiting behind it will get no answer.
   * `typedTaken` is how many typed messages the app had received from this window by then.
   */
  onDropped(listener: (typedTaken: number) => void): void;
  /** Real-time desktop/companion event reactions driving avatar mood + gesture animations. */
  onAvatarReaction(listener: (payload: AvatarReactionEvent) => void): void;
  /** Reports live webcam presence state/errors (metadata only; never pixels) to main/Settings. */
  reportWebcamStatus(status: WebcamPresenceStatus): void;
  /** Receives normalized active-window relative direction vectors (geometry-only; zero titles) for Hologram Mode glancing. */
  onActiveWindowDirection?(listener: (dir: ActiveWindowDirection | null) => void): void;
  /** Receives geometry-only Window Perching telemetry (zero window titles, app names, or PIDs). */
  onPerchTelemetry?(listener: (telemetry: PerchTelemetry) => void): void;
  /** Receives RAM-only Live Subtitles telemetry for stage diagnostics (`window.aichanDebug()`). */
  onSubtitlesTelemetry?(listener: (telemetry: LiveSubtitlesTelemetry) => void): void;
  /** Receives non-secret Tactical Officer status telemetry for stage diagnostics (`window.aichanDebug()`). */
  onTacticalTelemetry?(listener: (status: TacticalOfficerStatus) => void): void;
  /** Receives non-secret Windows Agent Platform & Isolated Workspace telemetry for `window.aichanDebug()`. */
  onWindowsAgentTelemetry?(listener: (status: WindowsAgentPlatformStatus) => void): void;
  /** Receives non-secret plugin sandbox (Wasmtime + WASI 0.3 / bwrap) telemetry for `window.aichanDebug()`. */
  onPluginSandboxTelemetry?(listener: (status: PluginSandboxPlatformSummary) => void): void;
  /** Receives non-secret BYO custom brain & VRAM budget telemetry for `window.aichanDebug()`. */
  onCustomBrainTelemetry?(listener: (status: CustomBrainDebugTelemetry) => void): void;
  /** Sends a guided coach navigation action ("prev" | "next" | "stop") from the overlay controls. */
  coachAction(action: "prev" | "next" | "stop"): void;
  /** Sends a practice action from the coach card's practice buttons; `pick` is a part's number. */
  coachPractice(action: CoachPracticeCardAction, pick?: string): void;
  /** Updates the "Show Me How" coach overlay step (or clears it when null). */
  onCoachStep(listener: (step: CoachOverlayStepState | null) => void): void;
  /** The stage window's crop of the fixed page (Linux); sent when it changes. */
  onStageCrop?(listener: (state: StageCropState) => void): void;
  /** Electron-local 12 Hz geometry-only screen cursor direction (`A-5`; never over `R-1` JSON-RPC). */
  onDesktopCursorDirection?(listener: (dir: { dx: number; dy: number }) => void): void;
  /** Opt-in music spectrum FFT bins (`0..255` or `0..1`) driving co-listening sway (`A-5`). */
  onMusicSpectrum?(listener: (bins: ArrayLike<number>) => void): void;
  /** Toggles opt-in music-reactive co-listening mode (`A-5`). */
  onMusicReactiveEnabled?(listener: (enabled: boolean) => void): void;
  /** Switches Astra into calm 15 FPS `focused-stand` quiet company during `deep_focus` (`S-3`/`A-5`). */
  onFocusCompanyMode?(listener: (active: boolean) => void): void;
  /** Toggles the Cortana Hologram visual shader (`A-4`). */
  onHologramShader?(
    listener: (config: { enabled: boolean; options?: Record<string, unknown> }) => void,
  ): void;
  /** Persists & broadcasts Cortana Hologram Shader (`A-5`) toggle from the Controls Island. */
  setHologramShaderEnabled?(enabled: boolean): void;
  /** Persists & syncs RAM-only Live Subtitles (`V-6b`) toggle from the Controls Island. */
  setLiveSubtitlesEnabled?(enabled: boolean): void;
  /** Yields or restores the 3D GPU stage to the dedicated `#stage-2d` canvas (`R-2`/`A-7`). */
  onStageYield2D?(listener: (req: { yield: boolean }) => void): void;
  /** Hard-suspends or resumes stage rendering during fullscreen occlusion / game yield (`A-5`). */
  onStageSuspend?(listener: (suspended: boolean) => void): void;
  /** Persists magnetic chat snap/detach drawer geometry durably (`R-4b`). */
  saveMagneticChatState?(state: MagneticChatStatePayload | null): void;
  /** Reports proactive toast/bubble reaction (`quick-dismiss` / `undo` / `reply`) to `Initiative` (`S-3`). */
  reportProactiveReaction?(
    kind: "quick-dismiss" | "undo" | "reply",
    meta?: { delayMs?: number },
  ): void;
  /** Reports live USB mic hot-plug & device status (`V-6a`) from renderer `VoiceIO` to main/Settings. */
  reportMicHotplugState?(state: MicHotplugState): void;
  /** Receives preferred microphone device selection updates (`V-6a`) from Settings. */
  onMicDevicePreference?(listener: (pref: Partial<MicDevicePreference>) => void): void;
  /** Receives live OS-mic call-hushing state (`A-3b`). */
  onCallHushingState?(listener: (state: CallHushingState) => void): void;
  /** Receives strictly enum-only `CompanionState` presence cues (`mood`, `energy`, `trustTier` — NEVER `recentTopic`). */
  onCompanionStateEnums?(listener: (state: Partial<StagePresenceEnums>) => void): void;
  /** Receives active-only Mission Progress HUD updates (`P4-5` Stage HUD). */
  onMissionUpdate?(
    listener: (
      update: {
        missionId: string;
        status: "idle" | "active" | "running" | "paused" | "completed" | "cancelled";
        title?: string;
        activeStepTitle?: string;
        stepIndex?: number;
        totalSteps?: number;
      } | null,
    ) => void,
  ): void;
  /** Sends a Pause / Resume / Cancel action from the Stage Mission Progress HUD pill. */
  missionAction?(action: "pause" | "resume" | "cancel", missionId: string): Promise<void> | void;
  /** Receives pre-change `SnapshotCapturedEvent` notifications for 1-click `#live-footer` Undo chips. */
  onSnapshotCaptured?(listener: (event: SnapshotCapturedEvent) => void): void;
  /** Invokes `SnapshotUndoManager.undo(snapshotId)` from a `#live-footer` Quick-Undo chip. */
  undoSnapshot?(snapshotId: string): Promise<{
    ok: boolean;
    restoredCount?: number;
    /** Everything was as before already. */
    nothing?: boolean;
    message?: string;
  }>;
  /** Synchronously revokes all active scoped capability grants (`SA-5b`). */
  revokeAllGrants?(): Promise<{
    ok: boolean;
    revokedCount: number;
    activeCount: number;
    elapsedMs: number;
  }>;
  /** Receives live active scoped grant count updates for the `#status-pill` shield dot (`SA-5b`). */
  onGrantsChanged?(listener: (payload: { activeCount: number; reason?: string }) => void): void;
  /** Where she is in going to her work and back (geometry and enums only). */
  onWorkPresence?(listener: (msg: StageWorkPresence) => void): void;
  /** Her hand is in place for the work target `targetId`. */
  reportWorkPresenceReady?(targetId: string): void;
  /** Her shoulders and arm reach on the canvas, after a model load or framing change. */
  reportReachGeometry?(geometry: StageReachGeometry): void;
  /** Whether her ask box, log and reply balloon are open, on every change. */
  reportUiOpenState?(state: StageUiOpenState): void;
  /** Receives strictly enum-only Level-1 `InnerThoughts` peripheral cues (`H1.4a`, 0 text/audio). */
  onPeripheralCue?(listener: (cue: PeripheralCueSignal) => void): void;
  /** Receives geometry-and-enum-only `SharedAttention` gaze hints (`H1.4c`, zero titles/text). */
  onSharedAttentionGaze?(listener: (signal: SharedAttentionGazeSignal) => void): void;
  /** Receives live updates to embodied 3D stage toggles (`oculesicsGaze`, `neuralFaceGesture`). */
  onStageEmbodimentConfig?(listener: (cfg: StageEmbodimentConfig) => void): void;
  /** For each card item's `jumpId`: the editor that would open it now, or null (8B-3b). */
  ideCanOpen(ids: string[]): Promise<IdeCanOpenAnswer>;
  /** Opens a card item in his editor, by the `jumpId` desktop main gave it; never by a path. */
  ideOpenLocation(id: string): Promise<IdeOpenAnswer>;
  /** Forgets one of his marks, or both ("these two", 8A). A mark opens by its `jumpId`, as an item does. */
  marksForget(which: "A" | "B" | "both"): Promise<void>;
  /** His answer to a stale mark: true moves it to where it is now, false keeps it as taken. */
  marksReanchor(label: "A" | "B", accept: boolean): Promise<void>;
  /** IDE sessions came or went: ask `ideCanOpen` again. Returns a function that stops it. */
  onIdeClientsChanged(listener: () => void): () => void;
  /** The draft of a card's story offer (C1) and whether it can be saved now, or `ended`. */
  storyDraft(offerId: string): Promise<StoryDraftAnswer>;
  /** Saves the offer's story with his own words only: the draft is the one main holds. */
  storySave(
    offerId: string,
    his: { goal?: string; fix?: string },
  ): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** The line under a card item for its saved story; null when there is none to show now. */
  storyLine(id: string): Promise<{ text: string } | null>;
  /** "Don't bring this up again": turns the story's callbacks off. */
  storyCallbacksOff(id: string): Promise<{ ok: boolean }>;
  /** Reports live neural animation provider & processed frame count telemetry to main/Settings (`H2.3b`). */
  reportNeuralTelemetry?(telemetry: StageNeuralAnimationTelemetry): void;
  /** Executes a strictly loopback-only, config-authoritative neural animation POST in Main (preserving strict renderer CSP). */
  requestNeuralLoopback?(
    kind: "audio2face" | "gesturelsm",
    bodyJson: string,
  ): Promise<{ ok: boolean; status: number; bodyJson: string }>;
  /** Roadmap v6.0 Track 2: Live MCP 2026-07-28 interactive form & URL elicitation modal bridge. */
  mcpElicitation?: McpElicitationBridge;
  /** Roadmap v6.1 Track 1: 4-row ActionPreview, taint lineage, 2m/1-use declassification & approval budget bridge. */
  approvalPreview?: ApprovalPreviewBridge;
  /** Phase v7.5 Track 2: Stage Real-Time Reflex HUD latency telemetry overlay & fail-safe E-Stop bridge. */
  reflexHud?: {
    onTelemetry(listener: (payload: ReflexHudOverlayPayload) => void): () => void;
    estop(reason?: string): Promise<RealtimeReflexActionResult>;
  };
}

export type ProjectWatchTargetStatus =
  | "unknown"
  | "queued"
  | "building"
  | "failed"
  | "succeeded"
  | "cancelled";

export interface ProjectWatchBuildErrorView {
  file: string;
  line: number;
  column?: number;
  code?: string;
  message: string;
}

export interface ProjectWatchTargetView {
  status: ProjectWatchTargetStatus;
  buildRevision: number;
  logTimestampMs: number;
  firstError: ProjectWatchBuildErrorView | null;
  alertId: string | null;
  alertRetired: boolean;
  outcome: string;
  updatedAtMs: number;
  retiredAtMs?: number | null;
  heldDuringGame?: boolean;
}

export interface ProjectWatchEntryView {
  projectId: string;
  displayName: string;
  canonicalPath: string;
  branch: string;
  commitSha: string;
  selectedTarget: string | null;
  targets: Record<string, ProjectWatchTargetView>;
  quietDuringGame: boolean;
  userNotes: string;
  updatedAtMs: number;
}

export interface ProjectWatchListSnapshotView {
  projects: ProjectWatchEntryView[];
  selectedProjectId: string | null;
  gameModeActive: boolean;
  stats: {
    totalProjects: number;
    unresolvedFailures: number;
    heldDuringGame: number;
    retiredAlertsTotal: number;
    duplicateRetirementsSuppressed: number;
  };
}

export interface ProjectWatchSelectRequest {
  projectId?: string;
  canonicalPath?: string;
  displayName?: string;
  branch?: string;
  commitSha?: string;
  selectedTarget?: string | null;
  quietDuringGame?: boolean;
  userNotes?: string;
}

export interface ProjectWatchUpdateMemoryRequest {
  projectId: string;
  displayName?: string;
  branch?: string;
  commitSha?: string;
  selectedTarget?: string | null;
  quietDuringGame?: boolean;
  userNotes?: string;
  targetName?: string;
  targetPatch?: {
    outcome?: string;
    status?: ProjectWatchTargetStatus;
    clearError?: boolean;
  };
}

export interface ProjectWatchRetireAlertRequest {
  projectId?: string;
  canonicalPath?: string;
  targetName?: string;
  alertId?: string;
  buildRevision?: number;
  logTimestampMs?: number;
  outcome?: string;
}

export interface ProjectWatchGameSummaryView {
  gameModeActive: boolean;
  selectedProjectId: string | null;
  generatedAtMs: number;
  unresolvedCount: number;
  unresolvedFailures: Array<{
    projectId: string;
    displayName: string;
    canonicalPath: string;
    branch: string;
    commitSha: string;
    targetName: string;
    buildRevision: number;
    logTimestampMs: number;
    firstError: ProjectWatchBuildErrorView | null;
    fileLine: string | null;
    alertId: string | null;
    outcome: string;
    heldDuringGame: boolean;
    updatedAtMs: number;
  }>;
  suppressedSucceededTargets: Array<{
    projectId: string;
    displayName: string;
    targetName: string;
    buildRevision: number;
  }>;
  summaryText: string;
}

export interface ProjectWatchBridge {
  list(): Promise<ProjectWatchListSnapshotView>;
  select(input: ProjectWatchSelectRequest): Promise<{
    ok: boolean;
    project: ProjectWatchEntryView | null;
    selectedProjectId: string | null;
    reason?: string;
  }>;
  updateMemory(input: ProjectWatchUpdateMemoryRequest): Promise<{
    ok: boolean;
    project: ProjectWatchEntryView | null;
    reason?: string;
  }>;
  retireAlert(input: ProjectWatchRetireAlertRequest): Promise<{
    ok: boolean;
    retiredNow: boolean;
    alreadyRetired: boolean;
    duplicateOperations: number;
    alertId: string | null;
    projectId: string | null;
    targetName: string | null;
    reason?: string;
  }>;
  gameSummary(input?: {
    projectId?: string;
    gameActive?: boolean;
    markSurfaced?: boolean;
  }): Promise<ProjectWatchGameSummaryView>;
  forget(input: { projectId: string; targetName?: string }): Promise<{
    ok: boolean;
    removed: boolean;
    projectId: string;
    selectedProjectId: string | null;
    reason?: string;
  }>;
}

export interface MainWindowClickThroughInput {
  platform: NodeJS.Platform;
  windowMode: "floating" | "solid-docked";
  userClickThrough: boolean;
  perchDodging: boolean;
  silhouettePassThrough: boolean;
}

export interface MainWindowClickThroughDecision {
  ignore: boolean;
  forward: boolean;
  /** Effective silhouette pass-through after platform and window-mode guards. */
  effectiveSilhouettePassThrough: boolean;
}

/**
 * Pure main-window `setIgnoreMouseEvents` compositor:
 * - Explicit user Click-Through Lock and Window Perching cursor-dodge work on every OS.
 * - Automatic empty-space silhouette pass-through is disabled in `solid-docked` mode AND on
 *   Linux (`process.platform === "linux"`), where Electron's `{ forward: true }` does not
 *   forward pointer events back to the renderer once ignored (which otherwise deadlocks the
 *   window in permanent click-through on the first empty-space hover).
 */
export function resolveMainWindowIgnoreMouseEvents(
  input: MainWindowClickThroughInput,
): MainWindowClickThroughDecision {
  const effectiveSilhouettePassThrough =
    input.platform !== "linux" &&
    input.windowMode === "floating" &&
    input.silhouettePassThrough;
  const ignore =
    input.userClickThrough || input.perchDodging || effectiveSilhouettePassThrough;
  return {
    ignore,
    forward: ignore,
    effectiveSilhouettePassThrough,
  };
}
