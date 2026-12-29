import type { ChatHistoryItem, ChatSessionModelFunctions } from "node-llama-cpp";
import type {
  DetailItem,
  HoldEnd,
  InferenceLocalityView,
  PermissionDecision,
} from "../../shared/ipc.ts";
import type { QuestionFacts } from "../../shared/questionFacts.ts";
import type { WorkPresencePort } from "../../shared/workPresence.ts";
import type { WhiteBoxTurnProbeEventView } from "../../shared/v90WhiteBoxProbesIpc.ts";
import type { ToolHost } from "../agentTools.ts";
import type { AgentSpecMonitor } from "../agentSpecMonitor.ts";
import type { CapabilityGrantStore } from "../capabilityGrants.ts";
import type { ClockTeller } from "../clock.ts";
import type { ClusterTurnLedger } from "../clusterTurnLedger.ts";
import type { CoActTierSelection, PostActionHealthReport } from "../coactRouter.ts";
import type { ConformalAbstentionDecision } from "../conformalCalibration.ts";
import type { SemanticContextPulseAside } from "../contextPulse.ts";
import type { NotesUnderWay } from "../compaction.ts";
import type { CostAuditLog } from "../costAudit.ts";
import type { TwoTierCounterfactualSimulator } from "../counterfactualWorldModel.ts";
import type { DataRoutingPolicy } from "../dataRoutingPolicy.ts";
import type { DeferredToolCatalog } from "../deferredToolCatalog.ts";
import type { CausalDryRunner } from "../dryRun.ts";
import type { LocalEngine } from "../engine.ts";
import type { EpistemicDecisionRecord } from "../epistemicPolicySeam.ts";
import type {
  AiChaperoneEvaluation,
  EvidenceAnchoredStanceController,
  StanceEvaluationResult,
} from "../evidenceStancePolicy.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import type { ToolLoopGuard } from "../grammarGuard.ts";
import type { InterruptionRecordInput } from "../interruptionRecord.ts";
import type { ToolRecord } from "../learner.ts";
import type {
  HiddenStateProbeEvaluation,
  LlamaHiddenStateProbeClient,
} from "../llamaHiddenStateProbe.ts";
import type { ManagedLlamaStepTelemetry, TokenLogprobEntry } from "../llamaServerBackend.ts";
import type { ProvenanceClass } from "../memory.ts";
import type { ModelCallPurpose } from "../modelCallGate.ts";
import type { MoodStream } from "../moodStream.ts";
import type { OfflineCoordinator } from "../offlineCoordinator.ts";
import type { AudioTaintContext } from "../omniAudioInput.ts";
import type { InferenceScope, RepeatedCallRules } from "../openaiBackend.ts";
import type { Abilities, PromptProfileTier } from "../persona.ts";
import type {
  ActionPreview,
  ApprovalBudgetCircuitBreaker,
  RequestSummary,
} from "../permissions.ts";
import type { ProviderKind, ProviderLocality } from "../providers/types.ts";
import type { TalkFiles } from "../talkFiles.ts";
import type { QuarantinedReader } from "../quarantinedReader.ts";
import type {
  PermissionRiskLevel,
  ToolSequenceGuard,
  VisualCaptureTarget,
} from "../riskRules.ts";
import type {
  CpuSpanVerifier,
  OnnxSpanVerifierAdapter,
  VerifiedToolReceipt,
} from "../runtimeTruth.ts";
import type { LatchState, SavedTaskJournal } from "../savedTaskJournal.ts";
import type { SealedDocument } from "../sealedFile.ts";
import type { RepairHint, RepairHintSink } from "../selfRepair/supervisor.ts";
import type {
  IfcEnforcementMode,
  ShadowIfcTracker,
  TaintLineageSnapshot,
} from "../shadowIfc.ts";
import type { SnapshotUndoManager } from "../snapshotUndo.ts";
import type { StillThinking } from "../stillThinking.ts";
import type { InterruptionHold } from "../talkOverHold.ts";
import type { MarkedTurn } from "../theseTwo/markedPrompt.ts";
import type { ToldInWords } from "../toldInWords.ts";
import type { ToolRouter } from "../toolRouter.ts";
import type { TracedCall, TracedCheck } from "../trace.ts";
import type { TtcRouteDecision, TurnInferenceTelemetry } from "../ttcRouter.ts";
import type { CarryOnSettled, TurnBudget } from "../turnBudget.ts";
import type { TurnHookContext, TurnHookPipeline } from "../turnHooks.ts";
import type { WorkflowRecorder } from "../workflowRecorder.ts";
import type { VHarnessTurnHandle } from "../vharnessKernel.ts";
import type { ToolPresence } from "../workPresenceHost.ts";
import type { characterOverrideFromConfig } from "../characterLayer.ts";
import type { FittingToolsState } from "./brainPromptAssembly.ts";
import type { createBeforeModelStepHelper } from "./brainToolLoopHelpers.ts";
import type {
  BrainDeps,
  MarksHold,
  OffMachineCall,
  OwnerWordsEntry,
  QueuedMessage,
  TaintSnapshot,
  TurnConsent,
  TurnModelOverride,
  TurnTaintProvenance,
  TurnTicket,
  UntracedRun,
} from "./brainTypes.ts";

export interface BrainTurnAsk {
  words: string;
  done: string[];
  keptOut: boolean;
  calls: Pick<TracedCall, "tool" | "result" | "outcome">[];
  shown: string;
  readUnsaved: boolean;
  readLocalOnly: boolean;
  readOutside: boolean;
  /** What was done for it: it goes along into every follow-up of hers and every edit of his. */
  ledger: ClusterTurnLedger;
}

export interface BrainPendingOffer {
  words: string;
  done: string;
  endedAt: number;
  taint: TaintSnapshot;
  after: number;
}

/** His last message, from when its turn begins: what "forget that last message" takes. */
export interface BrainLastTurnRecord {
  turnId: string;
  startedAtIso: string;
  userText: string;
  /**
   * Its turn was not finished: he stopped it, it failed, or it was answered without her model.
   * Of its words only the conversation can hold any, and only if her model was given them.
   */
  unfinished?: boolean;
}

export interface BrainPermissionQuestionRequest extends RequestSummary {
  sensitive: boolean;
  rememberable: boolean;
  risk?: PermissionRiskLevel;
  toolName?: string;
  actionPreview?: ActionPreview;
  facts?: QuestionFacts;
  notRememberedForChat?: boolean;
}

export interface StrictVerifiedConfigView {
  enabled: boolean;
  conformalAlpha: number;
  enableHiddenStateProbe: boolean;
  calibrationPath: string;
  hiddenStateProbeUrl: string;
}

export interface BrainFollowUpEntry {
  found: TracedCheck["found"];
  did: TracedCheck["did"];
  notice?: string;
  correction?: { text: string; lookup: boolean; keep?: boolean; hintTool?: string };
}

/**
 * Shared structural contract implemented by `Brain` so cohesive phase and subsystem helpers in
 * `src/core/brain/*` operate with full TypeScript safety and zero value back-imports into `brain.ts`.
 */
export interface BrainTurnRuntime {
  readonly deps: BrainDeps;
  readonly moodStream: MoodStream;
  readonly pendingPermissions: Map<
    string,
    (decision: PermissionDecision, why?: "spoke-over" | "said-no") => void
  >;
  readonly spokenOver: WeakSet<object>;
  readonly allowedForChat: Set<string>;
  replyOpen: boolean;
  replyHasText: boolean;
  stillThinkingNote: StillThinking | null;
  replyText: string;
  turnActive: boolean;
  backlog: QueuedMessage[];
  abort: AbortController | null;
  steps: number;
  turnAway: boolean;
  toolPresenceMember: ToolPresence | undefined;
  presenceTurn: AbortController;
  turnBudget: TurnBudget | null;
  wordsHold: InterruptionHold | null;
  unlinkHoldSegment: (() => void) | null;
  answerIsHis: boolean;
  currentMessage: QueuedMessage | null;
  segmentHolds: { endedBy: HoldEnd; ms: number }[];
  turnAsk: BrainTurnAsk | null;
  turnMarks: MarkedTurn | null;
  turnMarksSent: boolean;
  readonly marksKeptHere: WeakMap<AbortSignal, MarksHold>;
  inFlight: { tool: string; startedAt: number } | null;
  cutCall: { tool: string; result: string; traced?: TracedCall } | null;
  pendingOffer: BrainPendingOffer | null;
  sent: number;
  readonly continuations: Map<string, { ownerWords: string; taint: TaintSnapshot }>;
  readonly jobWords: Map<string, string>;
  actionsRun: number;
  turnTools: ToolRecord[];
  router: ToolRouter | null;
  sessionReadReceipts: VerifiedToolReceipt[];
  readonly toolsOfLate: string[][];
  readonly pinnedBuiltinOrder: string[];
  readonly pinnedBuiltinSet: Set<string>;
  readonly usedMcpOfLate: string[][];
  pickedMcpLastTurn: string[];
  exchangeTaints: TurnTaintProvenance[];
  toldAsleep: ToldInWords[];
  saidBefore: string | undefined;
  offeredFewer: boolean;
  pickedOut: string[];
  readonly notesGiven: Set<string>;
  readonly notesUnderWay: NotesUnderWay;
  readonly clock: ClockTeller;
  readonly knownAddresses: Set<string>;
  readOutsideText: boolean;
  externalOutsideText: boolean;
  visualTaint: { source: string } | null;
  idleWaiters: (() => void)[];
  currentTicket: TurnTicket | null;
  savedConversationLoad: Promise<void> | null;
  conversationsStarted: number;
  turnsBegun: number;
  makingRoom: AbortController | null;
  saidBeforeLastTool: number;
  ownerWordsThisConversation: OwnerWordsEntry[];
  lastTurnOwnWords: OwnerWordsEntry | null;
  requestOwnWords: string;
  repairHints: RepairHintSink | null;
  repairAsideTaken: string | null;
  repairAsideAgain: string | null;
  /** What the user is told about the call being made now, when it already ran in this reply. */
  callAlreadyRan: string | null;
  turnsSinceTool: number;
  turnRefused: boolean;
  toolsDone: number;
  turnReadUnsaved: boolean;
  turnReadLocalOnly: boolean;
  sessionReadLocalOnly: boolean;
  sessionReadUntrustedLocalOnly: boolean;
  lanOwnerHandoffBlocked: boolean;
  nonPulseOutsideText: boolean;
  nonPulseLanHandoffBlocked: boolean;
  audioTaint: boolean;
  contextPulseTaint: boolean;
  mcpTaint: boolean;
  exclusionPolicyHit: boolean;
  readonly sessionLocalOnlySources: Set<string>;
  tracedCalls: TracedCall[];
  untracedRuns: UntracedRun[];
  readonly savedTasks: SavedTaskJournal;
  tracedChecks: TracedCheck[];
  firstWordAt: number | null;
  offeredNow: string[];
  pickedFor: Record<string, string> | null;
  savedTaskPicks: { name: string; toolName: string }[];
  instructedFor: string | null;
  instructionsDirty: boolean;
  disposed: boolean;
  readonly held: boolean;
  holds: number;
  closing: boolean;
  saveChain: Promise<void>;
  historyDocument: SealedDocument | null;
  lastTurnRecord: BrainLastTurnRecord | null;
  capabilityGrants: CapabilityGrantStore | null;
  readonly principal: string;
  quarantinedReader: QuarantinedReader | null;
  snapshotUndo: SnapshotUndoManager | null;
  costAudit: CostAuditLog | null;
  dryRunner: CausalDryRunner | null;
  dryRunMode: boolean;
  exclusionPolicy: ExclusionPolicy | null;
  dataRoutingPolicy: DataRoutingPolicy | null;
  offlineCoordinator: OfflineCoordinator | null;
  activeTaskId: string;
  readonly sessionTaskIds: Set<string>;
  readonly offMachineConsentedTargets: Set<string>;
  turnConsent: TurnConsent | null;
  turnDryRun: boolean;
  saveOfferPending: boolean;
  savedTaskRanOwnMachine: boolean;
  outsideNotes: number;
  turnDetail: DetailItem[];
  segmentFollowUps: QueuedMessage[];
  turnSavedTask: boolean;
  readonly turnRepairActed: Set<string>;
  readonly turnRepairDeclined: Set<string>;
  readonly sequenceGuard: ToolSequenceGuard;
  readonly shadowIfc: ShadowIfcTracker;
  readonly agentSpecMonitor: AgentSpecMonitor;
  readonly approvalBudget: ApprovalBudgetCircuitBreaker;
  readonly deferredCatalog: DeferredToolCatalog;
  /** Tools of the last turn which the catalogue has not taken up: it does when it is read. */
  uncataloguedTools: ChatSessionModelFunctions | null;
  lastEmittedBudgetTripGen: number;
  activeTurnApprovalBudgetPaused: boolean;
  readonly evidenceStancePolicy: EvidenceAnchoredStanceController;
  readonly counterfactualSimulator: TwoTierCounterfactualSimulator;
  lastStanceEvaluation: StanceEvaluationResult | null;
  lastChaperoneEvaluation: AiChaperoneEvaluation | null;
  noteOutsideTextInActiveCall: boolean;
  readonly ownTurnHooks: TurnHookPipeline;
  turnProbeClient: LlamaHiddenStateProbeClient | null;
  currentTurnIsEvent: boolean;
  conformalEvaluatedInTurn: boolean;
  activeTurnLeavesMachine: boolean;
  currentTurnMessageText: string;
  readonly turnEphemeralToolOutputs: { tool: string; text: string }[];
  lastTurnReceipts: VerifiedToolReceipt[];
  lastConformalDecision: ConformalAbstentionDecision | null;
  lastHiddenStateProbeEval: HiddenStateProbeEvaluation | null;
  lastTurnProbeEscalated: boolean;
  lastWhiteBoxProbeEvent: WhiteBoxTurnProbeEventView | null;
  lastStepTelemetries: ManagedLlamaStepTelemetry[];
  lastTtcDecision: TtcRouteDecision | null;
  lastTurnEntropyMean: number | null;
  lastTurnUncertaintyScore: number | null;
  lastTurnUncertaintySpike: boolean;
  lastTurnInferenceTelemetry: TurnInferenceTelemetry | null;
  readonly coActDecisions: CoActTierSelection[];
  lastPostActionHealth: PostActionHealthReport | null;
  activeVHarnessTurn: VHarnessTurnHandle | null;
  activeVHarnessTurnPromise: Promise<VHarnessTurnHandle | null> | null;

  // Methods invoked by phase/subsystem helpers:
  takeInterruptedAnswer(): Omit<InterruptionRecordInput, "offMachine"> | null;
  freshTurnBudget(message: QueuedMessage): TurnBudget | null;
  queuedWordsOf(message: QueuedMessage): string;
  currentLatchState(): LatchState;
  learnAddress(url: string): void;
  resetPresenceTurn(): void;
  linkHoldToSegment(hold: InterruptionHold, signal: AbortSignal | undefined): void;
  takeUpOffer(message: QueuedMessage, dryRun: boolean): Promise<boolean>;
  carryOverContinuation(message: QueuedMessage): void;
  beginTurnModelOverride(taskId: string, override: TurnModelOverride): () => void;
  ensureWorkspaceDir(): Promise<void>;
  loadSavedConversationOnce(): Promise<void>;
  loadHistory(): Promise<{
    items: ChatHistoryItem[];
    localOnly: boolean;
    lanOwnerHandoffBlocked?: boolean;
    turnTaints: TurnTaintProvenance[] | null;
    transientReadFailed?: boolean;
  }>;
  latchScreenSeen(windows: readonly VisualCaptureTarget[]): void;
  marksForThisTurn(
    marksFor: () => Promise<MarkedTurn | null>,
    signal: AbortSignal,
  ): Promise<MarkedTurn | null>;
  openReply(cardError?: boolean): void;
  replyDelta(delta: string): void;
  buildBuiltInTools(
    host: ToolHost,
    message: QueuedMessage,
    turnTaskId: string,
    signal: AbortSignal,
    turnDataKinds: Set<string>,
    turnProvenance: Set<ProvenanceClass>,
    getAssertOffMachineClipboardAllowed: () => ((sanitizedText: string) => Promise<void>) | null,
  ): ChatSessionModelFunctions;
  waitWhileHeld(signal: AbortSignal | undefined): Promise<void>;
  toolHost(maxToolSteps?: number): ToolHost;
  ensureRuntimeTurnHooks(pipeline: TurnHookPipeline): void;
  noteMarkedOutsideText(): void;
  abilities(): Abilities;
  instructions(activeLocality?: InferenceLocalityView): string;
  resolvePromptTier(activeLocality?: InferenceLocalityView): PromptProfileTier;
  authorizeOffMachine(
    view: { provider: string; scope: InferenceScope; host?: string | null; label?: string },
    call?: { signal?: AbortSignal; purpose?: ModelCallPurpose },
  ): Promise<string>;
  recordOffMachineCall(
    taskId: string,
    call: { provider: ProviderKind; modelId: string; locality: ProviderLocality },
    kind: "model_call" | "model_call_blocked" | "model_call_aborted",
    reason: string,
    dataKinds: readonly string[],
  ): void;
  createSkillAndWorkflowTools(
    host: ToolHost,
    builtInTools: ChatSessionModelFunctions,
  ): Promise<ChatSessionModelFunctions>;
  fitting(
    all: ChatSessionModelFunctions,
    message: QueuedMessage,
    ahead?: FittingToolsState,
  ): Promise<ChatSessionModelFunctions>;
  isBeingWritten(turn: AbortSignal | undefined): boolean;
  noteCutCall(
    tool: string,
    signal: AbortSignal,
    tracedBefore: number,
    untracedBefore: number,
    returned: unknown,
  ): void;
  savedTaskTools(): Promise<{ toolName: string; name: string }[]>;
  resolveWorkflowRecorder(): WorkflowRecorder | undefined;
  notesFor(
    text: string,
    options?: { leavesMachine?: boolean; tainted?: boolean },
  ): Promise<{ text: string; keys: string[]; usedLocalOpenLoops?: boolean; usedLocalRoomTwin?: boolean } | null>;
  continuationOf(
    message: QueuedMessage,
  ): { ownerWords: string; taint: TaintSnapshot } | undefined;
  takeRepairAside(): string | null;
  keepTurnOnThisPc(signal: AbortSignal): never;
  offMachineDataKinds(call: OffMachineCall): string[];
  readStrictVerifiedConfig(): StrictVerifiedConfigView;
  toRepairs<T>(tell: (sink: RepairHintSink) => T): T | null;
  buildTurnEvidenceText(currentMessage: string, options?: { forMemoryWrite?: boolean }): string;
  evaluateTurnConformalPreEmission(input: {
    candidateReply: string;
    userText: string;
    tokenLogprobs: readonly TokenLogprobEntry[];
    strictVerified: boolean;
    isVoiceTurn?: boolean;
    hiddenStateProbeUrl: string;
    session: unknown;
    hookCtx: TurnHookContext | null;
    signal: AbortSignal;
  }): Promise<{
    decision: ConformalAbstentionDecision | null;
    probeEval: HiddenStateProbeEvaluation | null;
  }>;
  recordEpistemicDecision(record: EpistemicDecisionRecord): void;
  queueFollowUp(followUp: QueuedMessage): void;
  journal(message: QueuedMessage, falseClaim: boolean): void;
  ensureConformalCalibrationLoaded(): Promise<void>;
  getGrantIssuanceContext(): {
    away: boolean;
    handsOff: boolean;
    readOutsideText: boolean;
    audioTaint: boolean;
    contextPulseTaint: boolean;
    visualTaint: boolean;
    mcpTaint: boolean;
  };
  settleHoldAtAnswerEnd(): void;
  taintSnapshot(): TaintSnapshot;
  offerToCarryOn(signal: AbortSignal, wrapUpQueued: boolean): void;
  repairHint(hint: RepairHint, turn?: AbortSignal): void;
  leaveMarksStub(stub: string): void;
  denyAllPending(why?: "spoke-over"): void;
  keepUnsaidRepairAside(stopped: boolean): void;
  noteSegmentForEdit(): void;
  sendDetail(reply: string, finished: boolean): void;
  finishReply(skipPersist?: boolean): void;
  interrupt(): void;
  whenIdle(): Promise<void>;
  hold(): Promise<void>;
  release(): void;
  saveHistory(): Promise<void>;
  getSessionPrivacyState(): {
    cloudEgressBlocked: boolean;
    lanOwnerHandoffBlocked: boolean;
    readOutsideText: boolean;
    visualTaint: boolean;
    audioTaint: boolean;
    contextPulseTaint: boolean;
    exclusionPolicyHit: boolean;
    localOnlySources: readonly string[];
  };
  getIfcEnforcementMode(): IfcEnforcementMode;
  turnOwnerWords(): string;
  askUser(request: BrainPermissionQuestionRequest): Promise<boolean>;
  askUserDecision(request: BrainPermissionQuestionRequest): Promise<PermissionDecision>;
  putQuestion(request: BrainPermissionQuestionRequest): Promise<PermissionDecision>;
  toolPresence(port: WorkPresencePort): ToolPresence;
  getTaintLineageSnapshot(): TaintLineageSnapshot;
  answerPermission(id: string, decision: PermissionDecision): void;
  revokeAllSessionGrants(): void;
  grantOffMachineConsent(targetKey: string): void;
  offerClock(): number;
  herName(): string;
  reportContinuation(
    job: { title: string; taint: TaintSnapshot; askedAtMs: number },
    outcome: CarryOnSettled,
  ): void;
  getHistoryDocument(): SealedDocument;
}

export type BrainEngineSession = Awaited<ReturnType<LocalEngine["session"]>>;

export interface TurnRunContext {
  readonly message: QueuedMessage;
  readonly interrupted: Omit<InterruptionRecordInput, "offMachine"> | null;
  readonly turnTaskId: string;
  readonly turnDryRun: boolean;
  readonly ownTurn: boolean;
  readonly ownWords: string;
  readonly ownWordsEntry: OwnerWordsEntry | null;
  readonly offerSaveTask: boolean;
  readonly traceBegan: number;
  readonly meterBefore: ReturnType<LocalEngine["meter"]>;
  readonly isNonCorrectionEvent: boolean;
  readonly signal: AbortSignal;
  readonly replyId: string;
  readonly offMachine: { call: OffMachineCall | null; first: OffMachineCall | null };
  readonly attemptNote: (call: OffMachineCall | null) => string;
  endModelOverride: (() => void) | null;
  turnFailure: unknown;
  paramGuardTrippedReason: string | null;
  historyBeforeDryRun: ChatHistoryItem[] | null;

  // Populated in prepareTurnIngressPhase:
  exchangesBeforeTurn: number;
  taintBeforeTurn: {
    outsideText: boolean;
    externalOutsideText?: boolean;
    visualTaint: boolean;
    visualTaintSource?: string;
  };
  turnRecordId: string;
  effectiveMessageText: string;
  latchOmniAudioTaint: (taint?: AudioTaintContext) => void;
  activeExclusion: ExclusionPolicy | null;
  turnPaths: Set<string>;
  turnUrls: Set<string>;
  turnApps: Set<string>;
  turnTitles: Set<string>;
  turnProvenance: Set<ProvenanceClass>;
  turnDataKinds: Set<string>;
  privacyBuckets: {
    paths: Set<string>;
    urls: Set<string>;
    apps: Set<string>;
    titles: Set<string>;
    dataKinds: Set<string>;
  };
  onScreen: string;
  visualTaintedNow: boolean;
  pendingContextPulseAside: SemanticContextPulseAside | null;
  antiCheatLockedNow: boolean;
  cacheBypassActive: boolean;
  assertOffMachineClipboardAllowed: ((sanitizedText: string) => Promise<void>) | null;

  // Populated in runPreRouteAndCachePhase:
  hookPipeline: TurnHookPipeline | null;
  hookCtx: TurnHookContext | null;
  routedOfferedOverride: string[] | undefined;
  /** Hold back what this turn did before it was cut off. */
  repeatedCalls: RepeatedCallRules & { readonly ledger: ClusterTurnLedger };
  /** The calls held back in this segment that were made in one before: she may say they are done. */
  readonly heldCalls: TracedCall[];

  // Populated in authorizeRouteAndOpenSessionPhase:
  activeLocality: InferenceLocalityView | null;
  marksKept: { off: boolean };
  keepMarksOff: () => void;
  toProviderKind: (
    p: InferenceLocalityView["provider"] | ProviderKind | undefined,
  ) => ProviderKind | undefined;
  assertOffMachineStepAllowed: (
    target: { provider?: ProviderKind; locality?: ProviderLocality },
    extraValues?: readonly unknown[],
  ) => Promise<void>;
  ensureOffMachineConsent: (loc: {
    provider: string;
    scope: InferenceScope;
    host?: string | null;
    label?: string;
  }) => Promise<void>;
  consentNote: (consentKey: string) => string;
  session: BrainEngineSession | null;

  // Populated in assembleToolsAndPromptPhase:
  effectiveMaxToolSteps: number;
  host: ToolHost | null;
  everyTool: ChatSessionModelFunctions;
  loopGuard: ToolLoopGuard | null;
  functions: ChatSessionModelFunctions;
  notes: { text: string; keys: string[]; usedLocalOpenLoops?: boolean; usedLocalRoomTwin?: boolean } | null;
  isQueuedBackgroundTask: boolean;
  contextPulseAside: SemanticContextPulseAside | null;
  prompt: string;
  promptTokens: number | null;
  beforeModelStep: ReturnType<typeof createBeforeModelStepHelper> | null;

  // Populated in executePromptStreamPhase:
  budget: TurnBudget | null;
  budgetStop: { ended: boolean };
  promptBegan: number;
  receivedTextChunk: boolean;
  receivedResponseChunk: boolean;
  waiting: StillThinking | null;
  strictCfg: StrictVerifiedConfigView;
  wantsConformalCapture: boolean;
  truthCfg: BrainDeps["config"]["value"]["truthfulness"];
  activeOnnxVerifier: OnnxSpanVerifierAdapter | undefined;
  preFlushVerifier: CpuSpanVerifier | null;
  spokenProseSentencesEmitted: number;
  customCharOverride: ReturnType<typeof characterOverrideFromConfig>;
  speakThird: boolean;
  compactGreeting: boolean;
  turnLogprobs: TokenLogprobEntry[];
  stepTelemetries: ManagedLlamaStepTelemetry[];
  ttcDecision: TtcRouteDecision | null;
  rawPromptReturn: unknown;
  sawFoldedBranchEcho: boolean;
  promptWallMs: number;
  deepVerifierResult: { ran: boolean; pass: boolean; slotId: number } | null;
  probeEscalated: boolean;
  whiteBoxProbeEvent: WhiteBoxTurnProbeEventView | null;
  turnReceipts: VerifiedToolReceipt[];
  /** The files of the talk before this turn. */
  earlierFiles: TalkFiles | undefined;
  /** Receipts of `message.earlierCalls`, for a second go at the same request. */
  earlierReceipts: VerifiedToolReceipt[];

  // Populated in verifyAndCommitReplyPhase:
  /** Why a check changed her words, or would have: for the log. */
  guardReason: string | null;
  /** What she has to add to words that are out already. */
  honestNote: string | null;
  preFlushGuarded: boolean;
  verifiedMutated: boolean;
  spokenSanitized: boolean;
  unmatchedCompletionClaim: boolean;
  conformalAbstained: boolean;
  rawFullReplyForFollowThrough: string;

  // Populated in runFollowThroughAndRecoveriesPhase:
  followUps: BrainFollowUpEntry[];
  falseClaim: boolean;
  wrapUp: boolean;
}

export interface PhaseOutcome {
  readonly earlyReturn: boolean;
}

/** Canonical normalization key for `Brain.knownAddresses`. */
export function normalizeKnownAddressKey(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return url;
  }
}

/** The keys of the addresses in his words. */
export function addressKeysIn(words: string): string[] {
  return (words.match(/https?:\/\/[^\s<>"')\]]+/gi) ?? []).map((url) =>
    normalizeKnownAddressKey(url.replace(/(?<![.,;:!?])[.,;:!?]+$/, "")),
  );
}

/** Canonical permission-memory key for approved shell commands. */
export function approvedCommandMemoryKey(command: string): string {
  return `Run this command?\u0000${command}`;
}
