import type {
  ChatHistoryItem,
  ChatSessionModelFunctions,
} from "node-llama-cpp";
import type { BrainEvent, DetailItem } from "../../shared/ipc.ts";
import type { WorkPresencePort } from "../../shared/workPresence.ts";
import type { ActionLog } from "../actionLog.ts";
import type { PluginToolExecutor, ToolHost, WebAccess } from "../agentTools.ts";
import type { ConversationArchive } from "../archive.ts";
import type { CapabilityGrantStore } from "../capabilityGrants.ts";
import type { LoopbackHttpHealthProbe } from "../coactRouter.ts";
import type { CompanionStateStore } from "../companionState.ts";
import type { ConfigStore } from "../config.ts";
import type { ConformalCalibrationStore } from "../conformalCalibration.ts";
import type { ExecutionEngineController } from "../executionEngineProfile.ts";
import type { SemanticContextPulse } from "../contextPulse.ts";
import type { CostAuditLog } from "../costAudit.ts";
import type { DataRoutingPolicy } from "../dataRoutingPolicy.ts";
import type { DesktopServices } from "../desktopTools.ts";
import type { DirectHandsServices } from "../directHands.ts";
import type { CausalDryRunner } from "../dryRun.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { LocalEngine } from "../engine.ts";
import type { EnvironmentFacts } from "../environment.ts";
import type { EpistemicDecisionRecord } from "../epistemicPolicySeam.ts";
import type { EpisodicGraph } from "../episodic.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import type { Fleet } from "../fleet.ts";
import type { HandsServices } from "../handsTools.ts";
import type { Learner } from "../learner.ts";
import type { LessonServices } from "../lessonTools.ts";
import type { LlamaHiddenStateProbeClient } from "../llamaHiddenStateProbe.ts";
import type { OmniAudioTransportEnvelope } from "../llamaServerBackend.ts";
import type { WhiteBoxProbeMonitor } from "../whiteBoxProbes.ts";
import type { McpHub } from "../mcpClient.ts";
import type { MemoryStore } from "../memory.ts";
import type { MemoryConnectorManager } from "../memoryConnectors/index.ts";
import type { MemoryDreamer } from "../memoryDreamer.ts";
import type { NoticeWatch } from "../notices.ts";
import type { OfflineCoordinator } from "../offlineCoordinator.ts";
import type { OpenLoopTracker } from "../openLoops.ts";
import type { OrchestrationToolsServices } from "../orchestrationTools.ts";
import type { PhoneCameraTransport } from "../phone.ts";
import type { PluginRegistry } from "../pluginSdk.ts";
import type { ProceduralSkillStore } from "../proceduralSkillStore.ts";
import type { SkillOnlyDgmEngine } from "../skillOnlyDgm.ts";
import type { ProviderKind, ProviderLocality } from "../providers/types.ts";
import type { QuarantinedReader } from "../quarantinedReader.ts";
import type { Recall } from "../recall.ts";
import type {
  PluginActionTraits,
  ToolSequenceGuard,
  VisualCaptureTarget,
} from "../riskRules.ts";
import type { RlmToolServices } from "../rlmPythonRepl.ts";
import type { OnnxSpanVerifierAdapter } from "../runtimeTruth.ts";
import type { SavedTaskFailure } from "../savedTaskRun.ts";
import type { SemanticResolver } from "../semanticBridge.ts";
import type { SemanticCommandCache } from "../semanticCache.ts";
import type { PlaceEraser } from "../erasurePlaces.ts";
import type { ShipServices } from "../shipTools.ts";
import type { CompiledSkillStore } from "../skillCompiler.ts";
import type { SkillMdLoader } from "../skillMdLoader.ts";
import type { SnapshotUndoManager } from "../snapshotUndo.ts";
import type { HoldTimers } from "../talkOverHold.ts";
import type { MarkedTurn } from "../theseTwo/markedPrompt.ts";
import type { ToldInWords } from "../toldInWords.ts";
import type { TracedCall, TurnTrace } from "../trace.ts";
import type { CarryOnQueue, TurnBudgetLimits } from "../turnBudget.ts";
import type { UserVocalTone } from "../voice/expressiveAudio.ts";
import type { WorkflowRecorder } from "../workflowRecorder.ts";
import type { WorkflowRunner } from "../workflowRunner.ts";
import type { TapProofTicketGate } from "../vharnessKernel.ts";
import type { SharedGroundLedger } from "../sharedGroundLedger.ts";
import type { DualHeadOmniPartitionController } from "../dualHeadOmniPartition.ts";
import type { FastWeightShadowStateManager } from "../fastWeightShadowState.ts";
import type { RoomDigitalTwin } from "../roomDigitalTwin.ts";

export interface OmniShadowBrainPorts {
  readonly dualHeadPartition: DualHeadOmniPartitionController;
  readonly fastWeightShadow: FastWeightShadowStateManager;
}

export interface BrainDeps {
  config: ConfigStore;
  memory: MemoryStore;
  environment: EnvironmentFacts;
  engine: LocalEngine;
  /** Where the conversation is kept between launches. */
  historyFile: string;
  /**
   * Seals the kept conversation (as `conversation.enc` beside the store's other files) instead
   * of writing it as plain JSON; a plaintext file an older version left is sealed and deleted.
   */
  encryptedStore?: EncryptedStore | null;
  /** Finds her notes by meaning, so the related ones come back when a subject returns. */
  recall?: Recall;
  /** Opt-in local-only untrusted memory connector manager (F18a/F18b). */
  connectors?: MemoryConnectorManager;
  /** Progressive SKILL.md loader (F19b). */
  skillLoader?: SkillMdLoader;
  /** Writes up conversations into lasting notes once things go quiet. */
  learner?: Learner;
  /** Keeps what was said, word for word, so she can look back. */
  archive?: ConversationArchive;
  /** Contextual episodic memory graph exposed via `recall(where="episodes")`. */
  episodic?: EpisodicGraph;
  /** Hardened, sealed affective continuity store (`S-1`, strictly local-only). */
  companionState?: CompanionStateStore;
  /** Sealed soft open-loop tracker (`S-4`, strictly local-only, max 5 active). */
  openLoops?: OpenLoopTracker;
  /** Optional locked-down semantic cache dispatched strictly through `guarded()` (`R-3`). */
  semanticCache?: SemanticCommandCache;
  /** The places that keep words of a turn beside the conversation, and take them out again. */
  wordPlaces?: Pick<PlaceEraser, "empty" | "keptSince" | "stopWork">;
  /** What tidies her memory at night: it rests while a message is forgotten. */
  memoryDreamer?: () => Pick<MemoryDreamer, "whileStill"> | null;
  /** Optional closed allowlist of user-configured weather towns for MCP10 (`T-1`). */
  weatherAllowedPlaces?: () => readonly string[];
  /** Optional per-segment tool-step ceiling override (defaults to `DEFAULT_MAX_TOOL_STEPS = 14`). */
  maxToolSteps?: number;
  /** Time a reply may spend before it declines to start new tool calls; absent means no budget. */
  turnBudgets?: TurnBudgetLimits;
  /** Clocks for the turn budget; tests only, production omits it. */
  budgetClock?: { now(): number; wallNow(): number };
  /** Timers for the hold for his words; tests only, production omits it. */
  holdTimers?: Partial<HoldTimers>;
  /**
   * Where the background job "carry on" starts after a budget stop is queued. Without it, or
   * while it has no queue, she does not offer to carry on.
   */
  continueInBackground?: CarryOnQueue;
  /** Optional cap on bounded automatic continuation segments (`0` disables; defaults to `4`). */
  maxAutoContinuations?: number;
  /** The record of every tool call. */
  actions?: ActionLog;
  /** Where her own settings, memory and records are kept; she may not touch these unasked. */
  privateDirs?: readonly string[];
  /** How the web is reached; see `WebAccess`. */
  web?: WebAccess;
  /** Her eyes and her hands on the desktop. Without these she can only run commands. */
  desktop?: DesktopServices;
  /** Reminders, background jobs and the Deck Log. Without these she has only her basic tools. */
  ship?: ShipServices;
  /** Her practice lessons: the `lesson_practice` tool is offered when these are given. */
  lessons?: LessonServices;
  /** Her hands inside other programs. */
  hands?: HandsServices;
  /**
   * True while he has taken his mouse and keyboard back ("leave my mouse alone", until "resume
   * hands"): her tools that work them are refused, and her hands check again before acting.
   */
  isPointerTakenOver?: () => boolean;
  /** Optional SA-6 direct safe read-only chat hands (`ide_context`, `browser_tab`, `summarize_lecture`). */
  directHands?: DirectHandsServices;
  /** True when the phone link (KDE Connect) is installed. */
  phone?: boolean;
  /** Optional phone camera-borrow transport (Station TLS + optional KDE Connect handoff). */
  cameraTransport?: PhoneCameraTransport;
  /** The user's other machines, reached over SSH. */
  fleet?: Fleet;
  /** External local/LAN Model Context Protocol (MCP) server hub. */
  mcp?: McpHub;
  /** Signed, explicitly approved bundled/third-party plugin registry (F16b). */
  pluginRegistry?: PluginRegistry;
  /** Sandboxed tool executors keyed by declared `plugin:*` tool name. */
  pluginExecutors?: ReadonlyMap<string, PluginToolExecutor>;
  /**
   * The sequence guard every call of hers is put to and written down in: her own tools,
   * MCP tools, plugin actions and the steps of a workflow she runs. The daemon hands in the
   * one its background runs use too. Left out, the MCP hub's is used, or one of her own.
   */
  sequenceGuard?: ToolSequenceGuard;
  /** What a plugin action is given when it runs, for the sequence guard (see `PolicyContext.pluginAction`). */
  pluginAction?: (toolName: string) => PluginActionTraits | undefined;
  /** Tells her which program the user is in, while she keeps watch. */
  screen?: { next(): string; reset(): void };
  /** The desktop's notifications, while the user lets her read them; null while not. */
  notices?: () => NoticeWatch | null;
  /** Task-scoped, time-limited capability grants (F6.1). */
  capabilityGrants?: CapabilityGrantStore;
  /** Authenticated principal identity for capability grants issued or evaluated by Brain. */
  principal?: string;
  /** Zero-tool quarantined reader isolating untrusted web/external content (F6.2). */
  quarantinedReader?: QuarantinedReader;
  /** Pre-mutation filesystem snapshot & undo manager (F6.3). */
  snapshotUndo?: SnapshotUndoManager;
  /** Tamper-evident cost, disclosure & seen-content audit log (F6.5). */
  costAudit?: CostAuditLog;
  /** Copy-on-Write causal dry-run simulator (F6.5). */
  dryRunner?: CausalDryRunner;
  /** Initial global dry-run mode (default false). */
  dryRunMode?: boolean;
  /** Compiled skill store for selective ToolRouter workflow routing (R4). */
  compiledSkills?: CompiledSkillStore;
  /** Encrypted SQLite Memp procedural skill store for `< 15 ms` planning recall (v7.1). */
  proceduralSkills?: ProceduralSkillStore;
  /** Phase v9.1 Owner-ratified Skill-Only DGM engine supplying live procedural skills & routing heuristics. */
  skillDgm?: SkillOnlyDgmEngine | (() => SkillOnlyDgmEngine | null);
  /** Workflow recorder providing ratified deterministic workflows for `workflow:*` tools. */
  workflowRecorder?: WorkflowRecorder | (() => WorkflowRecorder | undefined);
  /** Told when a saved task fails on a step, so a later step can offer to repair it. */
  onSavedTaskFailure?: (failure: SavedTaskFailure) => void;
  /** Workflow runner executing ratified `skill:*` and `workflow:*` tools. */
  workflowRunner?: WorkflowRunner | (() => WorkflowRunner | undefined);
  /** Strict-priority semantic UI resolver (OS API -> connector/MCP -> accessibility -> screenshot). */
  semanticResolver?: SemanticResolver;
  /** Default-OFF gated Semantic Context Pulse injected strictly into per-turn local user `aside` (`O-4`). */
  contextPulse?: SemanticContextPulse | (() => SemanticContextPulse | undefined);
  /** Whether an interactive UI permission responder is attached for off-machine consent prompts. */
  canPromptOffMachineConsent?: boolean;
  /** Called whenever Brain grants per-session off-machine consent for a target key. */
  onOffMachineConsentGranted?: (targetKey: string) => void;
  /** Called whenever Brain clears per-session off-machine consent (e.g. clear/newConversation). */
  onOffMachineConsentCleared?: () => void;
  /** Called when a turn's own model override starts or ends, so the route shown is current. */
  onRouteChanged?: () => void;
  /** Optional exclusion policy enforced before off-machine requests & tool steps. */
  exclusionPolicy?: ExclusionPolicy;
  /** Optional data routing policy enforced before off-machine requests & tool steps. */
  dataRoutingPolicy?: DataRoutingPolicy;
  /** Optional offline reduced-mode coordinator checked before off-machine requests. */
  offlineCoordinator?: OfflineCoordinator;
  /** Optional orchestration services (`spawn_scout` & `spawn_isolated_worker`). Falls back to `ship.missions`. */
  orchestration?: OrchestrationToolsServices;
  /** Optional RLM Python REPL sandbox overrides (`rlm_python_repl`). */
  rlm?: RlmToolServices;
  /** Optional local CPU ONNX span-entailment adapter for `CpuSpanVerifier.verifyAsync`. */
  onnxSpanVerifier?: OnnxSpanVerifierAdapter | null;
  /** Optional loopback HTTP health probes verified by CoAct-1 after mutating shell commands. */
  postActionHealthProbes?: () => readonly LoopbackHttpHealthProbe[] | null;
  /** Optional pre-configured conformal calibration store (`H2.2`). */
  conformalCalibrationStore?: ConformalCalibrationStore;
  /** Optional custom loopback `llama.cpp` hidden-state probe client (`H2.2`). */
  hiddenStateProbeClient?: LlamaHiddenStateProbeClient | null;
  /** Optional Phase v9.0 Track 2 calibrated quantized white-box probe advisory monitor. */
  whiteBoxProbeMonitor?: WhiteBoxProbeMonitor | null;
  /** Optional Phase v8.2 `ExecutionEngineController` wiring profile resolution, Second Thought & Lumine 2 shortlist into live turns. */
  executionEngine?: ExecutionEngineController | (() => ExecutionEngineController | null);
  /** Optional Roadmap v9 Verus-verified `astra-vharness-kernel` causal & TAP proof ticket gate. */
  vharnessGate?: TapProofTicketGate | (() => TapProofTicketGate | null);
  /** Optional Phase v9.1 Track 2 Selective CMI, CausalCompose, Shared Ground & Agency ledger. */
  causalGround?: SharedGroundLedger | (() => SharedGroundLedger | null);
  /** Optional Phase v9.2 Track 1 Dual-Head Native Omni partition + IFC Fast-Weight Shadow-State ports. */
  omniShadow?: OmniShadowBrainPorts | (() => OmniShadowBrainPorts | null);
  /** Optional Phase v9.3 Track 1 Local Encrypted 3D Room Digital Twin (`room-digital-twin.enc`) for live spatial recall. */
  roomTwin?: RoomDigitalTwin | (() => RoomDigitalTwin | null);
  /** Optional explicit Strict Verified Mode override (`H2.2`). */
  strictVerifiedMode?: boolean | (() => boolean);
  /** Optional observer notified on every H3 Seam 2 `EpistemicDecisionRecord`. */
  onEpistemicDecision?: (record: EpistemicDecisionRecord) => void;
  /** For her test suite only; the app never sets it. */
  lab?: BrainLab;
  /** Lets tools tell the desktop app where they are about to act. Left out: they do not. */
  presence?: WorkPresencePort;
  /**
   * "These two" (8A): the marks A and B one turn of his own carries, re-checked first, or null
   * with none held. The block reaches that turn's model call only, as outside text; every saved
   * form keeps `stub`.
   */
  marksForTurn?: () => Promise<MarkedTurn | null>;
  /**
   * The same marks as held now, with no re-check: what his turn takes when `marksForTurn` has
   * not answered within `marksWaitMs`.
   */
  marksAsHeld?: () => MarkedTurn | null;
  /** How long his turn waits for `marksForTurn` (3 s when left out). */
  marksWaitMs?: number;
  /**
   * Called once a reply is finished with the record of it: what was asked, the tools on
   * offer, each call and its ending, what she said, which checks stepped in. See `trace.ts`.
   */
  onTrace?(trace: TurnTrace): void;
  emit(event: BrainEvent): void;
}

/**
 * What her test suite may change about a reply so that it can be measured: stand-ins for
 * tools that would otherwise reach outside the test, and the dice she rolls. Nothing
 * here is used unless a caller passes it in.
 */
export interface BrainLab {
  /** Given the tools she would have this turn, returns the ones she gets instead. */
  tools?(functions: ChatSessionModelFunctions, host: ToolHost): ChatSessionModelFunctions;
  /** Makes her choice of words repeatable from one run to the next. */
  seed?(): number | undefined;
  /** How freely she chooses words. Left out: as in the app. */
  temperature?: number;
  /** Called with each message exactly as it is put to her, ship's lines and notes included. */
  onPrompt?(prompt: string): void;
  /** True to leave her choice of words alone, so the leaning away from "I" can be measured. */
  plainWords?: boolean;
  /**
   * The time she is told it is. Her suite gives the same hour of the day whenever it is
   * run: told it is the small hours she remarks on it, as she is meant to once in a
   * conversation, and every case is the start of one.
   */
  now?(): Date;
  /** Offer her only the tools each message looks to need, whatever the settings say. */
  fittingTools?: boolean;
  /** Called with the tools she is offered for a message, and why each one beyond the core. */
  onOffered?(offered: readonly string[], why: Readonly<Record<string, string>>): void;
  /** Called with how sure her second look was that a reply claimed an action it did not take. */
  onClaimCheck?(sureness: number, reply: string): void;
}

/** How a message sent with a `TurnTicket` ended: answered, or dropped before its turn. */
export type TurnOutcome = "finished" | "dropped";

/**
 * Follows one message given to `Brain.send`: `settled` resolves when that message's own turn
 * has ended, or when it is dropped unanswered (interrupted, its task cancelled, shut down).
 * Unlike `whenIdle`, it does not wait for anyone else's turn.
 */
export class TurnTicket {
  private resolveOutcome: (how: TurnOutcome) => void = () => undefined;
  readonly settled: Promise<TurnOutcome> = new Promise<TurnOutcome>((resolve) => {
    this.resolveOutcome = resolve;
  });

  /** Called by the brain. Only the first call counts. */
  settle(how: TurnOutcome): void {
    this.resolveOutcome(how);
  }
}

export interface SendOptions {
  /** Followed through its turn; see `TurnTicket` and `Brain.isCurrentTurn`. */
  ticket?: TurnTicket;
  /** The message was spoken, so the reply should be short and speakable. */
  spoken?: boolean;
  /** The message came from one of the user's other devices, not from this PC. */
  away?: boolean;
  /** Milliseconds spent transcribing speech to text before sending. */
  sttMs?: number;
  /** Pure-CPU vocal tone classification for spoken turns (`V-5a`, KV-safe local-only aside). */
  vocalTone?: UserVocalTone;
  /** Optional confidence [0..1] for `vocalTone`. */
  vocalToneConfidence?: number;
  /** Optional task ID for per-task routing and CapabilityGrant scoping (F6.1). */
  taskId?: string;
  /** When true, runs this turn in zero-side-effect dry-run mode (F6.5). */
  dryRun?: boolean;
  /**
   * Explicit consent to send this message's turn to its off-machine route. It covers this
   * turn only; consent for the rest of the session is given at the prompt ("allow-session").
   * It covers one model: `cloudConsentTarget` when given, else the route the turn starts on.
   * A model the turn escalates to is asked about in its own right.
   */
  cloudConsent?: boolean;
  /** The off-machine target (`offMachineConsentKey`) that `cloudConsent` was given for. */
  cloudConsentTarget?: string;
  /** Explicit consent to transfer sanitized prior conversation history when switching to off-machine. */
  allowHistoryTransfer?: boolean;
  /** Use this model for this message's turn only; the task's own binding is back afterwards. */
  modelOverride?: TurnModelOverride;
  /** Optional RAM-only `libmtmd` omni audio input (`VO-8a`). Always latches `audioTaint` and stays local-only. */
  omniAudio?: OmniAudioTransportEnvelope | null;
  /** Explicitly latches WhisperInject `audioTaint` on this turn (e.g. ambient/voice audio input). */
  audioTaint?: boolean;
  /**
   * What he said may be her own read-out heard back (the mic caught its tail). It is then not
   * his words and has no tools. This only ever takes trust away.
   */
  overReadOut?: boolean;
  /**
   * The message as it would read without the words he taught, when they changed it. Checks that
   * act without the model read this; she never does.
   */
  heardRaw?: string;
  /**
   * Sent from a surface that draws the detail card (the desktop window, typed or spoken at the
   * PC): a tool result that made one tells the model it is on his screen (`DETAIL_SHOWN_NOTE`).
   */
  showsCards?: boolean;
}

export interface QueuedMessage {
  text: string;
  spoken: boolean;
  sttMs?: number;
  vocalTone?: UserVocalTone;
  vocalToneConfidence?: number;
  /** Not typed or said by the user: the app telling her something happened. */
  event: boolean;
  /** Sent from another device; the user is not at this PC. */
  away?: boolean;
  /** She was just told that a claim of hers had nothing behind it; this is her second attempt. */
  correction?: boolean;
  /** This event was cut off before she said anything and is being told again. */
  retold?: boolean;
  /** A second attempt at something she said she had looked up, or answered without looking. */
  lookup?: boolean;
  /** A second attempt at something she said she had kept for him, with no `remember` behind it. */
  keep?: boolean;
  /**
   * What already ran for this request, before this second go at it. Her claims are held to these
   * calls too: a message sent then is sent, and a switch that failed then has not moved.
   */
  earlierCalls?: readonly TracedCall[];
  /** When follow-through already identified the exact tool to call on a correction retry. */
  hintTool?: string;
  /** Bounded 1-shot recovery turn after a normal user turn produced no visible text. */
  emptyRetry?: boolean;
  /** True when the original empty user turn already succeeded with a tool call. */
  emptyRetryHadTools?: boolean;
  /** The one tool-free answer a turn gets after its time budget stopped it. */
  wrapUp?: boolean;
  /** True when queued automatically after a productive turn hit the per-segment step ceiling. */
  continuation?: boolean;
  /**
   * His words that settled a hold as an edit of her answer. Set only by `send`, on that settle:
   * never from `SendOptions` or the wire.
   */
  interruption?: boolean;
  /** 1-based auto-continuation segment index (`1..maxAutoContinuations`). */
  continuationIndex?: number;
  /** Announcement carrying untrusted external text (e.g. email/notice) requiring quarantine (F6.2). */
  outsideText?: boolean;
  /**
   * An event that reports on work he asked for in the talk, at this time (ms): it goes with the
   * message that asked, and with the conversation.
   */
  askedAtMs?: number;
  /** Announcement carrying text read off pictures of these windows (her screen watch). */
  seenOnScreen?: readonly VisualCaptureTarget[];
  taskId?: string;
  dryRun?: boolean;
  cloudConsent?: boolean;
  cloudConsentTarget?: string;
  allowHistoryTransfer?: boolean;
  /** A one-off model for this message's turn only (`--model`). */
  modelOverride?: TurnModelOverride;
  /** Optional RAM-only `libmtmd` omni audio clip (`VO-8a`), scrubbed in `finally`. */
  omniAudio?: OmniAudioTransportEnvelope | null;
  /** Explicit WhisperInject `audioTaint` latch on this turn. */
  audioTaint?: boolean;
  /** He may have been heard over her read-out: see `SendOptions.overReadOut`. */
  overReadOut?: boolean;
  /** His words without the ones he taught: see `SendOptions.heardRaw`. Never in her prompt. */
  heardRaw?: string;
  /** From a surface that draws the detail card: see `SendOptions.showsCards`. */
  showsCards?: boolean;
  /**
   * An event's items for the card under the reply that tells it (a build tell's errors), or the
   * items a segment of the same message noted, carried to this follow-up told after it.
   */
  detail?: readonly DetailItem[];
  /** `text` is told as it is written, with no model asked (`tellWrittenWords`): what it tells. */
  told?: readonly ToldInWords[];
  /**
   * His words that a background job "carry on" started is finishing. Set only by the brain,
   * at that job's turn, from what it kept when it queued the job: nothing from outside sets it.
   */
  ownerWords?: string;
  ticket?: TurnTicket;
  /**
   * Set only by the brain, on a follow-up queued from a segment whose call on this PC carried his
   * marks (8A): the message's hold, shared by every segment of it, so none of them leaves this PC
   * and its line is logged once for the whole message (R67, R68).
   */
  marksHold?: MarksHold;
  /**
   * Which of the messages `send` took this is, counted from 1; the brain's own messages have
   * none. Only one sent after her offer to carry on was made can answer it.
   */
  seq?: number;
}

/** A message of his as it waits for its turn, the `seq`th he sent. */
export function messageOf(text: string, options: SendOptions, seq: number): QueuedMessage {
  return {
    text,
    spoken: options.spoken === true,
    ...(options.sttMs === undefined ? {} : { sttMs: options.sttMs }),
    ...(options.vocalTone === undefined ? {} : { vocalTone: options.vocalTone }),
    ...(options.vocalToneConfidence === undefined
      ? {}
      : { vocalToneConfidence: options.vocalToneConfidence }),
    event: false,
    away: options.away === true,
    ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
    ...(options.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
    ...(options.cloudConsent !== undefined ? { cloudConsent: options.cloudConsent } : {}),
    ...(options.cloudConsentTarget !== undefined
      ? { cloudConsentTarget: options.cloudConsentTarget }
      : {}),
    ...(options.allowHistoryTransfer !== undefined
      ? { allowHistoryTransfer: options.allowHistoryTransfer }
      : {}),
    ...(options.modelOverride !== undefined ? { modelOverride: options.modelOverride } : {}),
    ...(options.omniAudio ? { omniAudio: options.omniAudio } : {}),
    ...(options.audioTaint === true ? { audioTaint: true } : {}),
    ...(options.overReadOut === true ? { overReadOut: true } : {}),
    ...(options.heardRaw !== undefined ? { heardRaw: options.heardRaw } : {}),
    ...(options.showsCards === true ? { showsCards: true } : {}),
    ...(options.ticket ? { ticket: options.ticket } : {}),
    seq,
  };
}

/** A message whose call on this PC carried his marks (8A), and whether its line was logged. */
export interface MarksHold {
  said: boolean;
}

/** What he said in one of his own turns, and the turn it was (`turnsBegun` then). */
export interface OwnerWordsEntry {
  words: string;
  turn: number;
}

/**
 * Every restriction what a conversation read puts on a turn, as `newConversation` clears
 * them: kept with a background job "carry on" starts, which may run after a new one began.
 */
export interface TaintSnapshot {
  readOutsideText: boolean;
  nonPulseOutsideText: boolean;
  nonPulseLanHandoffBlocked: boolean;
  lanOwnerHandoffBlocked: boolean;
  visualTaint: boolean;
  visualTaintSource: string | null;
  audioTaint: boolean;
  contextPulseTaint: boolean;
  mcpTaint: boolean;
  exclusionPolicyHit: boolean;
  /** Read local-only data, so nothing may leave this machine (`sessionReadLocalOnly`). */
  cloudEgressBlocked: boolean;
  untrustedLocalOnly: boolean;
  localOnlySources: readonly string[];
}

/** A saved task or skill that went through in a turn. Its handler writes no trace record. */
export type UntracedRun = Pick<TracedCall, "tool" | "result" | "outcome"> & {
  /** How many traced calls of the turn came before it. */
  after: number;
};

/** A model to use for one turn instead of the task's binding. */
export interface TurnModelOverride {
  provider: ProviderKind;
  modelId: string;
}

/** A turn's call to a model off this machine, followed until the cost audit has it. */
export interface OffMachineCall {
  provider: ProviderKind;
  modelId: string;
  locality: ProviderLocality;
  /** What the turn carries; it grows as the turn reads more. */
  dataKinds: ReadonlySet<string>;
  /** A step's prompt was handed to it. */
  sent: boolean;
  /** Its entry is written (or will be, as a `model_call`). */
  settled: boolean;
  /** The consent key (`offMachineConsentKey`) of the model it goes to. */
  consentKey: string;
  /** Where it goes (host, or locality when it has none), for its attempt in the cost log. */
  host: string | null;
  /** The cost-log entry of its attempt, written before its first prompt left. */
  attemptSeq?: number;
}

/**
 * The consent state of the turn being written: what consent covers it, and whether it stays
 * on this computer. A summary her tools ask for in the turn is covered by the same, and kept
 * here when the turn is; see `Brain.authorizeOffMachine`.
 */
export interface TurnConsent {
  /** The turn's abort signal: a call made with it is made in the turn. */
  signal: AbortSignal;
  /** Each off-machine target the turn may send to, and how the user consented to it. */
  targets: Map<string, string>;
  /** The target the message's own consent names, if it came with one. */
  messageTarget: string | null;
  /** The turn's own route stays on this computer (bound there, kept there, or a one-off model). */
  staysLocal: boolean;
}

/** Per-exchange taint provenance persisted alongside conversation history (`T-1`). */
export interface TurnTaintProvenance {
  outsideText: boolean;
  /** True when outside text came from external/untrusted sources (web/MCP/visual) rather than local workspace reads. */
  externalOutsideText?: boolean;
  visualTaint: boolean;
  visualTaintSource?: string;
  compactedSummary?: boolean;
  /**
   * How much of the exchange's user message is the owner's own words (and the mark before them);
   * the app's notes follow. An erase tells the two apart by it. Absent when that is not known.
   */
  ownChars?: number;
  /** When the turn of his message began: "forget that last message" goes back to there. */
  began?: string;
  /** The turn of a background job: its text is a task, and no message of his. */
  job?: true;
}

/** Result returned by `Brain.clearContextTaintWithExcision()` (`T-1`). */
export interface ContextTaintExcisionResult {
  cleared: boolean;
  excisedExchanges: number;
  keptExchanges: number;
  hadOutsideText: boolean;
  hadVisualTaint: boolean;
  hadCompactionSummaryExcised: boolean;
}

export interface PersistedConversationEnvelope {
  version: 2;
  localOnly: boolean;
  lanOwnerHandoffBlocked?: boolean;
  items: ChatHistoryItem[];
  turnTaints: TurnTaintProvenance[];
}
