import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ChatHistoryItem, ChatSessionModelFunctions } from "node-llama-cpp";
import type {
  DetailItem,
  HoldEnd,
  HoldForWordsResult,
  HoldListenerState,
  InferenceLocalityView,
  PermissionDecision,
  VoiceHoldRelease,
} from "../shared/ipc.ts";
import { herFullName, herShortName, isWorkPhrase } from "../shared/interruptionPhrases.ts";
import type { WorkPresencePort } from "../shared/workPresence.ts";
import type { WhiteBoxTurnProbeEventView } from "../shared/v90WhiteBoxProbesIpc.ts";
import type { ToolPresence } from "./workPresenceHost.ts";
import { defineChatSessionFunction } from "./toolFunction.ts";
import type { ToolHost } from "./agentTools.ts";
import { isQueueTaskId, queueJobIdOf } from "./queueTaskId.ts";
import type {
  CapabilityGrant,
  CapabilityGrantStore,
  GrantRevokeAllResult,
  IssueCapabilityGrantInput,
} from "./capabilityGrants.ts";
import {
  EvidenceAnchoredStanceController,
  type AiChaperoneEvaluation,
  type StanceEvaluationResult,
} from "./evidenceStancePolicy.ts";
import type { VerifiedToolReceipt } from "./runtimeTruth.ts";
import {
  CoActHybridRouter,
  type CoActRouteAndExecuteRequest,
  type CoActRouteAndExecuteResult,
  type CoActTierSelection,
  type PostActionHealthReport,
} from "./coactRouter.ts";
import {
  ConformalCalibrationStore,
  type ConformalAbstentionDecision,
  type ConformalModelTier,
} from "./conformalCalibration.ts";
import {
  AsyncAcseCalibrator,
  type AcseSampleInput,
  type AcseTurnMode,
  type AcseVerificationOutcome,
} from "./asyncAcseCalibration.ts";
import {
  TwoTierCounterfactualSimulator,
  type Tier2PredictionRequest,
  type TwoTierCounterfactualVerdict,
} from "./counterfactualWorldModel.ts";
import type { EpistemicDecisionRecord } from "./epistemicPolicySeam.ts";
import type {
  HiddenStateProbeEvaluation,
  LlamaHiddenStateProbeClient,
} from "./llamaHiddenStateProbe.ts";
import { createMultiStepPlanConsensusHook } from "./orchestrationTools.ts";
import type {
  EncryptedSemanticContextDelta,
  SessionStateHandle,
} from "./sentinelFabricSeam.ts";
import { ClockTeller, daysAboard } from "./clock.ts";
import { disclosedKindsForTool, type CostAuditLog } from "./costAudit.ts";
import type { DataRoutingPolicy } from "./dataRoutingPolicy.ts";
import type { CausalDryRunner } from "./dryRun.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import type { InterruptionHold } from "./talkOverHold.ts";
import {
  historyWithMarksStubbed,
  markedPromptPart,
  staysOnThisPc,
  withMarksStubbed,
  type MarkedTurn,
} from "./theseTwo/markedPrompt.ts";
import type { InterruptionRecordInput } from "./interruptionRecord.ts";
import type { ToolRecord } from "./learner.ts";
import type {
  ManagedLlamaStepTelemetry,
  Slot0PrewarmSpec,
  TokenLogprobEntry,
} from "./llamaServerBackend.ts";
import type { SecondThoughtCandidate, SpeculationSandbox } from "./lumineSecondThought.ts";
import {
  buildBrainLumineActionShortlist,
  resolveBrainExecutionEngineState,
  scheduleBrainSecondThoughtSpeculation,
} from "./brain/brainExecutionEngine.ts";
import type { ProvenanceClass } from "./memory.ts";
import { carriesFiles, ownerWordsOf } from "./memoryProvenance.ts";
import type { MoodStream } from "./moodStream.ts";
import { BRAIN_MODELS } from "./models.ts";
import {
  AgentSpecMonitor,
  type AgentSpecAuditEntry,
  type AgentSpecStats,
} from "./agentSpecMonitor.ts";
import {
  resolveEffectiveIfcMode,
  ShadowIfcTracker,
  type IfcEnforcementMode,
  type IfcKillSwitchState,
  type ShadowIfcEvaluation,
  type ShadowIfcSummary,
  type TaintLineageSnapshot,
} from "./shadowIfc.ts";
import type { OfflineCoordinator } from "./offlineCoordinator.ts";
import {
  ApprovalBudgetCircuitBreaker,
  type ApprovalBudgetSnapshot,
  LOCAL_ONLY_RESULT_TOOLS,
  type PolicyContext,
} from "./permissions.ts";
import {
  OffMachineRefusedError,
  type ModelCallPurpose,
} from "./modelCallGate.ts";
import { stripThinkingBlocks, type InferenceScope } from "./openaiBackend.ts";
import type { ProviderKind, ProviderLocality } from "./providers/types.ts";
import type { QuarantinedReader } from "./quarantinedReader.ts";
import {
  ToolSequenceGuard,
  type VisualCaptureTarget,
} from "./riskRules.ts";
import { brainLatchState, SavedTaskJournal, type LatchState } from "./savedTaskJournal.ts";
import { SealedDocument } from "./sealedFile.ts";
import { resolveMaxToolSteps } from "./sharedToolLoop.ts";
import type { SnapshotUndoManager } from "./snapshotUndo.ts";
import type { StillThinking } from "./stillThinking.ts";
import type { ToolRouter } from "./toolRouter.ts";
import { DeferredToolCatalog } from "./deferredToolCatalog.ts";
import { isOfferableWorkflow, isSavedTask } from "./savedTasks.ts";
import type { RepairHint, RepairHintSink } from "./selfRepair/supervisor.ts";
import type { WorkflowRecorder } from "./workflowRecorder.ts";
import type { WorkflowRunner } from "./workflowRunner.ts";
import {
  budgetKindOf,
  type CarryOnSettled,
  createTurnBudget,
  cutWhole,
  type TurnBudget,
} from "./turnBudget.ts";
import type { TracedCall, TracedCheck } from "./trace.ts";
import {
  routeTestTimeCompute,
  type TtcRouteDecision,
  type TurnInferenceTelemetry,
} from "./ttcRouter.ts";
import {
  createConformalCalibrationTurnHook,
  TurnHookPipeline,
  type TurnHookContext,
} from "./turnHooks.ts";
import { buildAgencyModeSystemPromptSection } from "./agencyScaffolding.ts";
import {
  buildSystemPrompt,
  resolvePromptProfileTier,
  type Abilities,
  type PromptProfileTier,
} from "./persona.ts";
import {
  characterOverrideFromConfig,
  replaceInternalCaptain,
} from "./characterLayer.ts";
import { createNoticeTools } from "./noticeTools.ts";

import {
  ACTION_TOOLS,
  adaptBuiltInToolsForAddress,
  DETAIL_SHOWN_NOTE,
  inferConformalModelTierFromHint,
  MAX_AWAY_WAITING,
  NEVER_SAVED,
  offersNoTools,
  readFromOutside,
  withoutUnsavedResults as withoutUnsavedResultsHelper,
  wordsForRawChecks,
} from "./brain/brainHelpers.ts";
import {
  buildBrainSlot0PrewarmSpecHelper,
  buildStandingPolicyHelper,
  buildTurnNotesHelper,
  makeRoomInHistoryHelper,
  recordJournalHelper,
  selectFittingToolsHelper,
  type FittingToolsState,
} from "./brain/brainPromptAssembly.ts";
import {
  authorizeBrainOffMachine,
  clearBrainContextTaintWithExcision,
  forgetBrainLastTurn,
  getBrainHistoryMutationVersion,
  getBrainTaintLineageSnapshot,
  finishBrainSaves,
  holdBrainForWords,
  issueBrainSingleTargetDeclassification,
  loadBrainHistory,
  loadBrainSavedConversationOnce,
  previewBrainConversationErasure,
  purgeBrainConversationForErasure,
  resetBrainNewConversation,
  saveBrainHistory,
  takeUpBrainCarryOnOffer,
  waitForBrainPendingSave,
} from "./brain/brainSessionAndHistory.ts";
import { createSkillAndWorkflowToolsHelper } from "./brain/brainSkillDispatchHelpers.ts";
import {
  attachBrainSafetyServices,
  createBrainMoodStream,
  getBrainContextTaintState,
  getBrainGrantIssuanceContext,
  getBrainSessionPrivacyState,
  getBrainTaintSnapshot,
  grantBrainCapability,
  latchBrainScreenSeen,
  latchBrainTaint,
  noteBrainSubWorkerTaint,
} from "./brain/brainTaintAndGrants.ts";
import {
  createBrainToolHost,
  createBrainToolPresence,
  putBrainPermissionQuestion,
} from "./brain/brainToolHost.ts";
import {
  executePromptStreamPhase,
  verifyAndCommitReplyPhase,
} from "./brain/brainTurnExecuteAndVerifyPhase.ts";
import {
  cleanupTurnFinallyPhase,
  handleTurnErrorPhase,
  recordTurnTelemetryAndCarryOnPhase,
  runFollowThroughAndRecoveriesPhase,
} from "./brain/brainTurnFinalizePhase.ts";
import {
  beginTurnPhase,
  prepareTurnIngressPhase,
  runPreRouteAndCachePhase,
} from "./brain/brainTurnInitPhase.ts";
import {
  assembleToolsAndPromptPhase,
  authorizeRouteAndOpenSessionPhase,
} from "./brain/brainTurnRouteAndPromptPhase.ts";
import {
  normalizeKnownAddressKey,
  type BrainLastTurnRecord,
  type BrainPendingOffer,
  type BrainPermissionQuestionRequest,
  type BrainTurnAsk,
  type BrainTurnRuntime,
} from "./brain/brainTurnRuntime.ts";
import {
  buildCoreBuiltInToolsMap,
  marksForBrainTurn,
  noteBrainCutCall,
  noteBrainSegmentForEdit,
  offerBrainToCarryOn,
  openBrainReply,
  recordBrainOffMachineCall,
  sendBrainDetail,
} from "./brain/brainTurnSupport.ts";
import {
  TurnTicket,
  type BrainDeps,
  type BrainLab,
  type ContextTaintExcisionResult,
  type MarksHold,
  type OffMachineCall,
  type OwnerWordsEntry,
  type QueuedMessage,
  type SendOptions,
  type TaintSnapshot,
  type TurnConsent,
  type TurnModelOverride,
  type TurnOutcome,
  type TurnTaintProvenance,
  type UntracedRun,
} from "./brain/brainTypes.ts";
import { toolsForTurn } from "./brain/turnTools.ts";
import type { VHarnessTurnHandle } from "./vharnessKernel.ts";
import {
  buildTurnEvidenceTextHelper,
  evaluateTurnConformalPreEmissionHelper,
  exportSemanticContextDeltaHelper,
  inferConformalModelTierHelper,
  readStrictVerifiedConfigHelper,
  runAsyncAcseVerificationHelper,
} from "./brain/brainVerificationHelpers.ts";

export {
  ACTION_TOOLS,
  DETAIL_SHOWN_NOTE,
  inferConformalModelTierFromHint,
  TurnTicket,
};
export const withoutUnsavedResults = withoutUnsavedResultsHelper;

/** Whether this is a background job's turn (`queue`, or `queue:<job id>`). */
function isQueuedTurn(message: Pick<QueuedMessage, "taskId">): boolean {
  return isQueueTaskId(message.taskId);
}
export type {
  BrainDeps,
  BrainLab,
  ContextTaintExcisionResult,
  SendOptions,
  TurnModelOverride,
  TurnOutcome,
  TurnTaintProvenance,
};

// Kept here for those who read it from the brain (the suite checks its own copy against it).
export { CLAIM_THRESHOLD } from "./followThrough.ts";

export class Brain implements BrainTurnRuntime {
  /** @internal */ readonly deps: BrainDeps;
  /** @internal */ readonly moodStream: MoodStream;
  /** @internal */ readonly pendingPermissions = new Map<
    string,
    (decision: PermissionDecision, why?: "spoke-over" | "said-no") => void
  >();
  /** @internal */ readonly spokenOver = new WeakSet<object>();
  /** @internal */ readonly allowedForChat = new Set<string>();
  /** @internal */ replyOpen = false;
  /** @internal */ replyHasText = false;
  /** @internal */ stillThinkingNote: StillThinking | null = null;
  /** @internal */ replyText = "";
  /** @internal */ turnActive = false;
  /** @internal */ backlog: QueuedMessage[] = [];
  /** @internal */ abort: AbortController | null = null;
  /** @internal */ steps = 0;
  /** @internal */ turnAway = false;
  /** @internal */ toolPresenceMember: ToolPresence | undefined;
  /** @internal */ presenceTurn = new AbortController();
  /** @internal */ turnBudget: TurnBudget | null = null;
  /** @internal */ wordsHold: InterruptionHold | null = null;
  /** @internal */ unlinkHoldSegment: (() => void) | null = null;
  /** @internal */ answerIsHis = false;
  /** @internal */ currentMessage: QueuedMessage | null = null;
  /** @internal */ segmentHolds: { endedBy: HoldEnd; ms: number }[] = [];
  /** @internal */ turnAsk: BrainTurnAsk | null = null;
  /** @internal */ turnMarks: MarkedTurn | null = null;
  /** @internal */ turnMarksSent = false;
  /** @internal */ readonly marksKeptHere = new WeakMap<AbortSignal, MarksHold>();
  /** @internal */ inFlight: { tool: string; startedAt: number } | null = null;
  /** @internal */ cutCall: { tool: string; result: string; traced?: TracedCall } | null = null;
  /** @internal */ pendingOffer: BrainPendingOffer | null = null;
  /** @internal */ sent = 0;
  /** @internal */ readonly continuations = new Map<
    string,
    { ownerWords: string; taint: TaintSnapshot }
  >();
  /** @internal */ readonly jobWords = new Map<string, string>();
  /** @internal */ actionsRun = 0;
  /** @internal */ turnTools: ToolRecord[] = [];
  /** @internal */ router: ToolRouter | null = null;
  /** @internal */ sessionReadReceipts: VerifiedToolReceipt[] = [];
  /** @internal */ readonly toolsOfLate: string[][] = [];
  /** @internal */ readonly pinnedBuiltinOrder: string[] = [];
  /** @internal */ readonly pinnedBuiltinSet = new Set<string>();
  /** @internal */ readonly usedMcpOfLate: string[][] = [];
  /** @internal */ pickedMcpLastTurn: string[] = [];
  /** @internal */ exchangeTaints: TurnTaintProvenance[] = [];
  /** @internal */ saidBefore: string | undefined;
  /** @internal */ offeredFewer = false;
  /** @internal */ pickedOut: string[] = [];
  /** @internal */ readonly notesGiven = new Set<string>();
  /** @internal */ readonly clock = new ClockTeller();
  /** @internal */ readonly knownAddresses = new Set<string>();
  /** @internal */ readOutsideText = false;
  /** @internal */ externalOutsideText = false;
  /** @internal */ visualTaint: { source: string } | null = null;
  /** @internal */ idleWaiters: (() => void)[] = [];
  /** @internal */ currentTicket: TurnTicket | null = null;
  /** @internal */ savedConversationLoad: Promise<void> | null = null;
  /** @internal */ conversationsStarted = 0;
  /** @internal */ turnsBegun = 0;
  /** @internal */ makingRoom: AbortController | null = null;
  /** @internal */ saidBeforeLastTool = 0;
  /** @internal */ ownerWordsThisConversation: OwnerWordsEntry[] = [];
  /** @internal */ lastTurnOwnWords: OwnerWordsEntry | null = null;
  /** @internal */ requestOwnWords = "";
  /** @internal */ repairHints: RepairHintSink | null = null;
  /** @internal */ repairAsideTaken: string | null = null;
  /** @internal */ repairAsideAgain: string | null = null;
  /** @internal */ callAlreadyRan: string | null = null;
  /** @internal */ turnsSinceTool = 99;
  /** @internal */ turnRefused = false;
  /** @internal */ toolsDone = 0;
  /** @internal */ turnReadUnsaved = false;
  /** @internal */ turnReadLocalOnly = false;
  /** @internal */ sessionReadLocalOnly = false;
  /** @internal */ sessionReadUntrustedLocalOnly = false;
  /** @internal */ lanOwnerHandoffBlocked = false;
  /** @internal */ nonPulseOutsideText = false;
  /** @internal */ nonPulseLanHandoffBlocked = false;
  /** @internal */ audioTaint = false;
  /** @internal */ contextPulseTaint = false;
  /** @internal */ mcpTaint = false;
  /** @internal */ exclusionPolicyHit = false;
  /** @internal */ readonly sessionLocalOnlySources = new Set<string>();
  /** @internal */ tracedCalls: TracedCall[] = [];
  /** @internal */ untracedRuns: UntracedRun[] = [];
  /** @internal */ readonly savedTasks = new SavedTaskJournal();
  /** @internal */ tracedChecks: TracedCheck[] = [];
  /** @internal */ firstWordAt: number | null = null;
  /** @internal */ offeredNow: string[] = [];
  /** @internal */ pickedFor: Record<string, string> | null = null;
  /** @internal */ savedTaskPicks: { name: string; toolName: string }[] = [];
  /** @internal */ instructedFor: string | null = null;
  /** @internal */ instructionsDirty = false;
  /** @internal */ disposed = false;
  /** @internal */ held = false;
  /** @internal */ saveChain: Promise<void> = Promise.resolve();
  /** @internal */ historyDocument: SealedDocument | null = null;
  /** @internal */ lastTurnRecord: BrainLastTurnRecord | null = null;
  /** @internal */ capabilityGrants: CapabilityGrantStore | null;
  /** @internal */ readonly principal: string;
  /** @internal */ quarantinedReader: QuarantinedReader | null;
  /** @internal */ snapshotUndo: SnapshotUndoManager | null;
  /** @internal */ costAudit: CostAuditLog | null;
  /** @internal */ dryRunner: CausalDryRunner | null;
  /** @internal */ dryRunMode: boolean;
  /** @internal */ exclusionPolicy: ExclusionPolicy | null;
  /** @internal */ dataRoutingPolicy: DataRoutingPolicy | null;
  /** @internal */ offlineCoordinator: OfflineCoordinator | null;
  /** @internal */ activeTaskId = "default";
  /** @internal */ readonly sessionTaskIds = new Set<string>(["default"]);
  /** @internal */ readonly offMachineConsentedTargets = new Set<string>();
  /** @internal */ turnConsent: TurnConsent | null = null;
  /** @internal */ turnDryRun = false;
  /** @internal */ saveOfferPending = false;
  /** @internal */ savedTaskRanOwnMachine = false;
  /** @internal */ outsideNotes = 0;
  /** @internal */ turnDetail: DetailItem[] = [];
  /** @internal */ segmentFollowUps: QueuedMessage[] = [];
  /** @internal */ turnSavedTask = false;
  /** @internal */ readonly turnRepairActed = new Set<string>();
  /** @internal */ readonly turnRepairDeclined = new Set<string>();
  /** @internal */ readonly sequenceGuard: ToolSequenceGuard;
  /** @internal */ readonly shadowIfc: ShadowIfcTracker;
  /** @internal */ readonly agentSpecMonitor = new AgentSpecMonitor();
  /** @internal */ readonly approvalBudget = new ApprovalBudgetCircuitBreaker();
  /** @internal */ readonly deferredCatalog = new DeferredToolCatalog();
  /** @internal */ lastEmittedBudgetTripGen = 0;
  /** @internal */ activeTurnApprovalBudgetPaused = false;
  /** @internal */ readonly evidenceStancePolicy = new EvidenceAnchoredStanceController();
  /** @internal */ readonly counterfactualSimulator = new TwoTierCounterfactualSimulator();
  private readonly asyncAcseCalibrator: AsyncAcseCalibrator;
  /** @internal */ lastStanceEvaluation: StanceEvaluationResult | null = null;
  /** @internal */ lastChaperoneEvaluation: AiChaperoneEvaluation | null = null;
  /** @internal */ noteOutsideTextInActiveCall = false;
  /** @internal */ readonly ownTurnHooks = new TurnHookPipeline();
  private readonly coActRouter = new CoActHybridRouter();
  private conformalCalibrationStore: ConformalCalibrationStore | null = null;
  private conformalStorePath: string | null = null;
  private conformalCalibrationLoaded = false;
  /** @internal */ turnProbeClient: LlamaHiddenStateProbeClient | null = null;
  /** @internal */ currentTurnIsEvent = false;
  /** @internal */ conformalEvaluatedInTurn = false;
  /** @internal */ activeTurnLeavesMachine = false;
  /** @internal */ currentTurnMessageText = "";
  /** @internal */ readonly turnEphemeralToolOutputs: { tool: string; text: string }[] = [];
  /** @internal */ lastTurnReceipts: VerifiedToolReceipt[] = [];
  /** @internal */ lastConformalDecision: ConformalAbstentionDecision | null = null;
  /** @internal */ lastHiddenStateProbeEval: HiddenStateProbeEvaluation | null = null;
  /** @internal */ lastTurnProbeEscalated = false;
  /** @internal */ lastWhiteBoxProbeEvent: WhiteBoxTurnProbeEventView | null = null;
  /** @internal */ lastStepTelemetries: ManagedLlamaStepTelemetry[] = [];
  /** @internal */ lastTtcDecision: TtcRouteDecision | null = null;
  /** @internal */ lastTurnEntropyMean: number | null = null;
  /** @internal */ lastTurnUncertaintyScore: number | null = null;
  /** @internal */ lastTurnUncertaintySpike = false;
  /** @internal */ lastTurnInferenceTelemetry: TurnInferenceTelemetry | null = null;
  /** @internal */ readonly coActDecisions: CoActTierSelection[] = [];
  /** @internal */ lastPostActionHealth: PostActionHealthReport | null = null;
  /** @internal */ activeVHarnessTurn: VHarnessTurnHandle | null = null;
  /** @internal */ activeVHarnessTurnPromise: Promise<VHarnessTurnHandle | null> | null = null;
  private readonly epistemicDecisions: EpistemicDecisionRecord[] = [];

  constructor(deps: BrainDeps) {
    this.deps = deps;
    this.sequenceGuard = deps.sequenceGuard ?? deps.mcp?.sequenceGuard ?? new ToolSequenceGuard();
    this.shadowIfc = new ShadowIfcTracker({ mode: deps.config.value.ifcEnforcementMode });
    this.capabilityGrants = deps.capabilityGrants ?? null;
    this.principal =
      deps.principal?.trim() ||
      (typeof process.getuid === "function" ? `ipc:uid:${process.getuid()}` : "brain:local");
    this.quarantinedReader = deps.quarantinedReader ?? null;
    this.snapshotUndo = deps.snapshotUndo ?? null;
    this.costAudit = deps.costAudit ?? null;
    this.dryRunner = deps.dryRunner ?? null;
    this.dryRunMode = deps.dryRunMode === true;
    this.exclusionPolicy =
      deps.exclusionPolicy ??
      deps.memory?.getExclusionPolicy?.() ??
      deps.engine.getExclusionPolicy?.() ??
      null;
    this.dataRoutingPolicy =
      deps.dataRoutingPolicy ??
      deps.engine.getDataRoutingPolicy?.() ??
      deps.engine.getModelRouter?.()?.getDataRoutingPolicy() ??
      null;
    this.offlineCoordinator = deps.offlineCoordinator ?? null;
    this.conformalCalibrationStore = deps.conformalCalibrationStore ?? null;
    this.asyncAcseCalibrator = new AsyncAcseCalibrator({
      embedder: deps.recall?.embedder ?? null,
    });
    this.moodStream = createBrainMoodStream(this);
  }

  wouldTake(text: string, options: SendOptions = {}): boolean {
    if (text.trim().length === 0 || this.disposed || this.held) return false;
    return !(
      options.away === true &&
      this.backlog.filter((message) => message.away).length >= MAX_AWAY_WAITING
    );
  }

  attachSafetyServices(services: Parameters<typeof attachBrainSafetyServices>[1]): void {
    attachBrainSafetyServices(this, services);
  }

  setDryRunMode(enabled: boolean): void {
    this.dryRunMode = enabled;
  }

  isDryRunMode(): boolean {
    return this.dryRunMode;
  }

  getPrincipal(): string {
    return this.principal;
  }

  getSafetyServices(): {
    dryRunner: CausalDryRunner | null;
    costAudit: CostAuditLog | null;
    snapshotUndo: SnapshotUndoManager | null;
  } {
    return {
      dryRunner: this.dryRunner,
      costAudit: this.costAudit,
      snapshotUndo: this.snapshotUndo,
    };
  }

  getQuarantinedReader(): QuarantinedReader | null {
    return this.quarantinedReader;
  }

  getLastTurnReceipts(): readonly VerifiedToolReceipt[] {
    return [...this.lastTurnReceipts];
  }

  getLastConformalDecision(): ConformalAbstentionDecision | null {
    return this.lastConformalDecision;
  }

  getCounterfactualSimulator(): TwoTierCounterfactualSimulator {
    return this.counterfactualSimulator;
  }

  async evaluateCounterfactualAction(
    request: Tier2PredictionRequest,
  ): Promise<TwoTierCounterfactualVerdict> {
    if (this.dryRunner && (request.actionDomain === "shell" || request.actionDomain === "git")) {
      const res = await this.dryRunner.evaluateTwoTierCounterfactual({
        request,
        simulator: this.counterfactualSimulator,
      });
      return res.verdict;
    }
    return this.counterfactualSimulator.evaluate(request);
  }

  getAsyncAcseCalibrator(): AsyncAcseCalibrator {
    return this.asyncAcseCalibrator;
  }

  async runAsyncAcseVerification(input: {
    turnMode: AcseTurnMode;
    prompt: string;
    primaryReply?: string;
    sampleCount?: number;
    alpha?: number;
    prebuiltSamples?: readonly (string | AcseSampleInput)[];
    sampleCandidate?: (sampleIndex: number) => Promise<string | AcseSampleInput>;
    signal?: AbortSignal;
  }): Promise<AcseVerificationOutcome> {
    return runAsyncAcseVerificationHelper(this.deps, this.asyncAcseCalibrator, input);
  }

  getLastHiddenStateProbeEval(): HiddenStateProbeEvaluation | null {
    return this.lastHiddenStateProbeEval;
  }

  isLastTurnProbeEscalated(): boolean {
    return this.lastTurnProbeEscalated;
  }

  getLastWhiteBoxProbeEvent(): WhiteBoxTurnProbeEventView | null {
    return this.lastWhiteBoxProbeEvent;
  }

  getLastStepTelemetries(): readonly ManagedLlamaStepTelemetry[] {
    return [...this.lastStepTelemetries];
  }

  getLastTtcDecision(): TtcRouteDecision | null {
    return this.lastTtcDecision;
  }

  getLastTurnInferenceTelemetry(): TurnInferenceTelemetry | null {
    return this.lastTurnInferenceTelemetry;
  }

  getRecentCoActDecisions(): readonly CoActTierSelection[] {
    return [...this.coActDecisions];
  }

  getLastPostActionHealth(): PostActionHealthReport | null {
    return this.lastPostActionHealth;
  }

  routeCoActAction(request: CoActRouteAndExecuteRequest): Promise<CoActRouteAndExecuteResult> {
    const antiCheatLocked =
      this.deps.desktop?.antiCheatGuard?.isVirtualHidLocked?.() === true ||
      this.deps.hands?.antiCheatGuard?.isVirtualHidLocked?.() === true;
    return this.coActRouter.routeAndExecute({
      ...request,
      safety: {
        handsOff: this.deps.config.value.handsOff,
        antiCheatLocked,
        ...(request.safety ?? {}),
      },
    });
  }

  recordEpistemicDecision(record: EpistemicDecisionRecord): void {
    this.epistemicDecisions.push(record);
    if (this.epistemicDecisions.length > 100) {
      this.epistemicDecisions.splice(0, this.epistemicDecisions.length - 100);
    }
    this.deps.onEpistemicDecision?.(record);
  }

  getRecentEpistemicDecisions(): readonly EpistemicDecisionRecord[] {
    return [...this.epistemicDecisions];
  }

  exportSemanticContextDelta(input: {
    deviceId: string;
    targetDeviceId: string;
    keyBytes32: Buffer;
    activeIntentIds?: readonly string[];
  }): { handle: SessionStateHandle; sealed: EncryptedSemanticContextDelta } {
    return exportSemanticContextDeltaHelper({
      deps: this.deps,
      activeTaskId: this.activeTaskId,
      containsTaintedContext:
        this.readOutsideText || this.audioTaint || this.visualTaint !== null || this.mcpTaint,
      input,
    });
  }

  /** @internal */
  readStrictVerifiedConfig(): ReturnType<typeof readStrictVerifiedConfigHelper> {
    return readStrictVerifiedConfigHelper(this.deps);
  }

  private inferConformalModelTier(): ConformalModelTier {
    return inferConformalModelTierHelper(this.deps, this.activeTaskId);
  }

  private ensureConformalCalibrationStore(): ConformalCalibrationStore {
    const strictCfg = this.readStrictVerifiedConfig();
    const desiredPath =
      strictCfg.calibrationPath || join(dirname(this.deps.historyFile), "conformal-calibration.json");
    if (
      !this.conformalCalibrationStore ||
      (!this.deps.conformalCalibrationStore && this.conformalStorePath !== desiredPath)
    ) {
      this.conformalCalibrationStore = new ConformalCalibrationStore({ filePath: desiredPath });
      this.conformalStorePath = desiredPath;
      this.conformalCalibrationLoaded = false;
    }
    return this.conformalCalibrationStore;
  }

  /** @internal */
  async ensureConformalCalibrationLoaded(): Promise<void> {
    const store = this.ensureConformalCalibrationStore();
    if (!this.conformalCalibrationLoaded) {
      this.conformalCalibrationLoaded = true;
      await store.load().catch(() => undefined);
    } else {
      await store.reloadIfChanged().catch(() => undefined);
    }
  }

  /** @internal */
  async evaluateTurnConformalPreEmission(input: {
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
  }> {
    this.conformalEvaluatedInTurn = true;
    return evaluateTurnConformalPreEmissionHelper({
      deps: this.deps,
      ensureCalibrationLoaded: async () => {
        await this.ensureConformalCalibrationLoaded();
        return this.ensureConformalCalibrationStore();
      },
      inferTier: () => this.inferConformalModelTier(),
      activeTurnLeavesMachine: this.activeTurnLeavesMachine,
      samplerAsk: (userText) => this.samplerAsk(userText),
      askSampler: (instructions, ask, signal) => this.askSampler(instructions, ask, signal),
      getTurnProbeClient: () => this.turnProbeClient,
      setTurnProbeClient: (client) => {
        this.turnProbeClient = client;
      },
      setLastHiddenStateProbeEval: (ev) => {
        this.lastHiddenStateProbeEval = ev;
      },
      setLastConformalDecision: (decision) => {
        this.lastConformalDecision = decision;
      },
      input,
    });
  }

  /** @internal */
  ensureRuntimeTurnHooks(pipeline: TurnHookPipeline): void {
    const existingIds = new Set(pipeline.list());
    if (!existingIds.has("multi-step-plan-consensus")) {
      pipeline.register(createMultiStepPlanConsensusHook());
    }
    if (!existingIds.has("conformal-kle-calibration")) {
      pipeline.register(
        createConformalCalibrationTurnHook({
          calibrationStore: this.ensureConformalCalibrationStore(),
          modelTier: () => this.inferConformalModelTier(),
          strictVerifiedMode: () => this.readStrictVerifiedConfig().enabled,
          isEnabled: () => !this.conformalEvaluatedInTurn,
          embedder: this.deps.recall?.embedder ?? null,
          probeClient: () => this.deps.hiddenStateProbeClient ?? this.turnProbeClient,
          sampleAlternative: async (ctx, sampleIdx) => {
            if (this.activeTurnLeavesMachine || !this.deps.engine.sideQuestion) return "";
            const ask = this.samplerAsk(ctx.userText);
            if (ask === null) return "";
            const alt = await this.askSampler(
              `Answer concisely and accurately (independent check #${sampleIdx + 1}).`,
              ask,
              this.abort?.signal,
            );
            return typeof alt === "string" ? stripThinkingBlocks(alt).trim() : "";
          },
        }),
      );
    }
  }

  private samplerAsk(userText: string): { text: string; marked: boolean } | null {
    const marks = this.turnMarksSent ? this.turnMarks : null;
    if (marks === null) return { text: userText, marked: false };
    if (!staysOnThisPc(this.deps.engine.sideQuestionRoute?.() ?? null)) return null;
    return { text: `${userText}${markedPromptPart(marks.block)}`, marked: true };
  }

  private askSampler(
    instructions: string,
    ask: { text: string; marked: boolean },
    signal: AbortSignal | undefined,
  ): Promise<string | null> {
    return ask.marked
      ? this.deps.engine.sideQuestion(instructions, ask.text, signal, { onThisPcOnly: true })
      : this.deps.engine.sideQuestion(instructions, ask.text, signal);
  }

  private recentUserItems(): Extract<ChatHistoryItem, { type: "user" }>[] {
    const history = this.deps.engine.getHistory?.() ?? [];
    return history
      .filter((item): item is Extract<ChatHistoryItem, { type: "user" }> => item.type === "user")
      .slice(-3)
      .map((item) => ({ ...item, text: withMarksStubbed(item.text) }));
  }

  /** @internal */
  turnOwnerWords(): string {
    const words = this.ownerWordsThisConversation
      .filter((entry) => entry.turn > this.turnsBegun - 4)
      .map((entry) => entry.words);
    const request = this.requestOwnWords;
    if (request.length > 0 && !words.includes(request)) words.push(request);
    return words.join("\n");
  }

  /** @internal */
  buildTurnEvidenceText(
    currentMessage: string,
    options: { forMemoryWrite?: boolean } = {},
  ): string {
    return buildTurnEvidenceTextHelper({
      currentMessage,
      requestOwnWords: this.requestOwnWords,
      recentUserItems: this.recentUserItems(),
      turnMarks: this.turnMarksSent ? this.turnMarks : null,
      tracedCalls: this.tracedCalls,
      turnEphemeralToolOutputs: this.turnEphemeralToolOutputs,
      forMemoryWrite: options.forMemoryWrite === true,
    });
  }

  getGrantIssuanceContext(): ReturnType<typeof getBrainGrantIssuanceContext> {
    return getBrainGrantIssuanceContext(this);
  }

  /** @internal */
  taintSnapshot(): TaintSnapshot {
    return getBrainTaintSnapshot(this);
  }

  grantCapability(
    input: Omit<IssueCapabilityGrantInput, "taskId"> & { taskId?: string },
  ): CapabilityGrant {
    return grantBrainCapability(this, input);
  }

  /** @internal */
  revokeAllSessionGrants(): void {
    if (this.capabilityGrants) {
      this.sessionTaskIds.add(this.activeTaskId);
      for (const tid of this.sessionTaskIds) {
        this.capabilityGrants.revokeTask(tid, this.principal);
      }
    }
    this.sessionTaskIds.clear();
    this.sessionTaskIds.add("default");
    this.activeTaskId = "default";
  }

  revokeGrant(grantId: string): boolean {
    return this.capabilityGrants?.revokeGrant(grantId, this.principal) ?? false;
  }

  revokeTaskGrants(taskId?: string): number {
    return this.capabilityGrants?.revokeTask(taskId ?? this.activeTaskId, this.principal) ?? 0;
  }

  revokeAllGrants(reason = "manual"): GrantRevokeAllResult {
    this.allowedForChat.clear();
    if (!this.capabilityGrants) {
      return { revokedCount: 0, activeCount: 0, elapsedMs: 0, reason };
    }
    return this.capabilityGrants.revokeAll(reason);
  }

  completeTask(taskId?: string): number {
    return this.revokeTaskGrants(taskId);
  }

  grantOffMachineConsent(targetKey: string): void {
    const clean = targetKey.trim();
    if (!clean) return;
    this.offMachineConsentedTargets.add(clean);
    this.deps.onOffMachineConsentGranted?.(clean);
  }

  hasOffMachineConsent(targetKey: string): boolean {
    return this.offMachineConsentedTargets.has(targetKey.trim());
  }

  clearOffMachineConsent(): void {
    this.offMachineConsentedTargets.clear();
    const turn = this.turnConsent;
    if (turn) {
      for (const [key, basis] of [...turn.targets]) {
        if (basis !== "this message") turn.targets.delete(key);
      }
    }
    this.deps.onOffMachineConsentCleared?.();
  }

  modelCallScope(signal?: AbortSignal): { inTurn: boolean; turnStaysLocal: boolean } {
    const turn = this.turnConsent;
    if (turn === null || signal === undefined || signal !== turn.signal) {
      return { inTurn: false, turnStaysLocal: false };
    }
    return { inTurn: true, turnStaysLocal: turn.staysLocal };
  }

  /** @internal */
  keepTurnOnThisPc(signal: AbortSignal): never {
    const held = this.marksKeptHere.get(signal);
    if (held && !held.said) {
      held.said = true;
      console.warn("[brain] marks: kept this turn on this PC");
    }
    throw new OffMachineRefusedError(
      "Nothing was sent: this turn read his marks on this PC, so the rest of it stays here.",
    );
  }

  async authorizeOffMachine(
    view: { provider: string; scope: InferenceScope; host?: string | null; label?: string },
    call: { signal?: AbortSignal; purpose?: ModelCallPurpose } = {},
  ): Promise<string> {
    return authorizeBrainOffMachine(this, view, call);
  }

  send(text: string, options: SendOptions = {}): boolean {
    const trimmed = text.trim();
    if (!this.wouldTake(text, options)) return false;
    const message: QueuedMessage = {
      text: trimmed,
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
      seq: (this.sent += 1),
    };
    const settle = this.holdSettleFor(trimmed, options);
    if (settle === "released") {
      this.wordsHold?.settle("words");
      options.ticket?.settle("finished");
      return true;
    }
    if (settle === "edit") {
      this.dropWaiting((m) => !m.event && !m.correction && !isQueuedTurn(m));
      this.backlog = this.backlog.filter((m) => !m.correction);
      this.denyAllPending();
      this.wordsHold?.settle("edit");
      this.backlog.unshift({
        ...message,
        interruption: true,
        taskId: options.taskId ?? this.activeTaskId,
      });
      this.abort?.abort();
      return true;
    }
    this.enqueue(message);
    return true;
  }

  holdSettleFor(
    text: string,
    options: Pick<SendOptions, "taskId" | "heardRaw" | "audioTaint"> = {},
  ): "released" | "edit" | null {
    if (!this.wordsHold?.isHeld() || isQueuedTurn(options)) return null;
    const trimmed = wordsForRawChecks(text, options).trim();
    if (carriesFiles(trimmed)) return "edit";
    const name = herFullName(this.deps.config.value.character);
    return isWorkPhrase(ownerWordsOf(trimmed), name) ? "released" : "edit";
  }

  announce(
    text: string,
    options: {
      outsideText?: boolean;
      seenOnScreen?: readonly VisualCaptureTarget[];
      detail?: readonly DetailItem[];
    } = {},
  ): void {
    const trimmed = text.trim();
    if (trimmed.length === 0 || this.disposed) return;
    if (options.outsideText) {
      this.readOutsideText = true;
      this.externalOutsideText = true;
      this.nonPulseOutsideText = true;
      this.nonPulseLanHandoffBlocked = true;
    }
    if (options.seenOnScreen) this.latchScreenSeen(options.seenOnScreen);
    this.enqueue({
      text: trimmed,
      spoken: false,
      event: true,
      ...(options.outsideText ? { outsideText: true } : {}),
      ...(options.seenOnScreen ? { seenOnScreen: options.seenOnScreen } : {}),
      ...(options.detail && options.detail.length > 0 ? { detail: options.detail } : {}),
    });
  }

  /** @internal */
  latchScreenSeen(windows: readonly VisualCaptureTarget[]): void {
    latchBrainScreenSeen(this, windows);
  }

  getShadowIfcSummary(): ShadowIfcSummary {
    return this.shadowIfc.getSummary();
  }

  getShadowIfcEvaluations(): readonly ShadowIfcEvaluation[] {
    return this.shadowIfc.getEvaluations();
  }

  getIfcEnforcementMode(): IfcEnforcementMode {
    return resolveEffectiveIfcMode(this.deps.config.value.ifcEnforcementMode, this.shadowIfc);
  }

  setIfcEnforcementMode(mode: IfcEnforcementMode): void {
    if (mode === "legacy_turn_lock") {
      this.shadowIfc.rollbackToLegacyTurnLock("configured_legacy_turn_lock");
    } else {
      this.shadowIfc.restoreFromKillSwitch(mode);
    }
    void this.deps.config.update({ ifcEnforcementMode: mode }).catch(() => undefined);
  }

  rollbackIfcToLegacyTurnLock(reason = "emergency_ifc_rollback"): IfcKillSwitchState {
    const state = this.shadowIfc.rollbackToLegacyTurnLock(reason);
    void this.deps.config.rollbackIfcToLegacyTurnLock(reason);
    return state;
  }

  getAgentSpecAuditLog(): readonly AgentSpecAuditEntry[] {
    return this.agentSpecMonitor.getAuditLog();
  }

  getAgentSpecStats(): AgentSpecStats {
    return this.agentSpecMonitor.getStats();
  }

  getShadowIfcTracker(): ShadowIfcTracker {
    return this.shadowIfc;
  }

  getDeferredToolCatalog(): DeferredToolCatalog {
    return this.deferredCatalog;
  }

  getAgentSpecMonitor(): AgentSpecMonitor {
    return this.agentSpecMonitor;
  }

  getApprovalBudgetSnapshot(): ApprovalBudgetSnapshot {
    return this.approvalBudget.snapshot();
  }

  resetApprovalBudgetByOwner(): ApprovalBudgetSnapshot {
    const res = this.approvalBudget.resetEpisode({ source: "trusted_owner_reset" });
    this.lastEmittedBudgetTripGen = res.snapshot.tripGeneration;
    return res.snapshot;
  }

  getTaintLineageSnapshot(): TaintLineageSnapshot {
    return getBrainTaintLineageSnapshot(this);
  }

  issueSingleTargetDeclassification(
    input: Parameters<typeof issueBrainSingleTargetDeclassification>[1],
  ): ReturnType<typeof issueBrainSingleTargetDeclassification> {
    return issueBrainSingleTargetDeclassification(this, input);
  }

  getEvidenceStancePolicy(): EvidenceAnchoredStanceController {
    return this.evidenceStancePolicy;
  }

  getLastStanceEvaluation(): StanceEvaluationResult | null {
    return this.lastStanceEvaluation;
  }

  getLastChaperoneEvaluation(): AiChaperoneEvaluation | null {
    return this.lastChaperoneEvaluation;
  }

  noteDroppedOutsideText(): void {
    this.latchOutsideText("file");
  }

  /** @internal */
  noteMarkedOutsideText(): void {
    this.latchOutsideText("text");
  }

  private latchOutsideText(kind: "file" | "text"): void {
    this.readOutsideText = true;
    this.externalOutsideText = true;
    this.nonPulseOutsideText = true;
    this.nonPulseLanHandoffBlocked = true;
    this.savedTasks.noteEvent(kind);
    this.shadowIfc.recordTaintSignal(
      kind === "file" ? "dropped_file" : "marked_text",
      "private_local",
    );
  }

  noteBrowserOutsideText(): void {
    this.readOutsideText = true;
    this.externalOutsideText = true;
    this.nonPulseOutsideText = true;
    this.nonPulseLanHandoffBlocked = true;
    this.savedTasks.noteEvent("browser");
    this.shadowIfc.recordTaintSignal("browser_dom", "private_local", ["browser"]);
  }

  noteDroppedVisualTaint(target: VisualCaptureTarget): void {
    this.readOutsideText = true;
    this.externalOutsideText = true;
    this.nonPulseOutsideText = true;
    this.nonPulseLanHandoffBlocked = true;
    this.visualTaint = { source: target.app ?? target.source };
    this.savedTasks.noteEvent("file");
    this.shadowIfc.recordTaintSignal(
      `visual:${target.app ?? target.source}`,
      "private_local",
      ["screen"],
    );
  }

  noteVisionSidecarTaint(source: string, rawPreview = ""): void {
    this.readOutsideText = true;
    this.visualTaint = { source };
    this.shadowIfc.recordVisionSidecarOutput(source, rawPreview);
  }

  clearVisualTaintByOwner(): void {
    this.visualTaint = null;
    this.shadowIfc.clearVisionTaint();
  }

  noteSubWorkerTaint(
    taint: Parameters<typeof noteBrainSubWorkerTaint>[1],
    source?: string,
  ): void {
    noteBrainSubWorkerTaint(this, taint, source);
  }

  private enqueue(message: QueuedMessage): void {
    if (this.turnActive || this.held) this.backlog.push(message);
    else void this.runTurn(message);
  }

  async hold(): Promise<void> {
    this.held = true;
    this.makingRoom?.abort();
    this.interrupt();
    await this.whenIdle();
    await this.costAudit?.flush().catch(() => undefined);
    await this.saveChain.catch(() => undefined);
    const causalGround =
      typeof this.deps.causalGround === "function"
        ? this.deps.causalGround()
        : (this.deps.causalGround ?? null);
    await causalGround?.flushPersistence?.().catch(() => undefined);
  }

  release(): void {
    if (!this.held) return;
    this.held = false;
    if (this.disposed || this.turnActive) return;
    const next = this.backlog.shift();
    if (next) void this.runTurn(next);
  }

  interrupt(): void {
    resolveBrainExecutionEngineState(this.deps).secondThought?.abortAll("barge-in");
    this.dropWaiting((message) => !message.event || message.continuation === true);
    const corrections = this.backlog.filter((message) => message.correction === true);
    this.backlog = this.backlog.filter((message) => message.correction !== true);
    for (const { ticket } of corrections) {
      if (ticket && ticket !== this.currentTicket) ticket.settle("finished");
    }
    this.denyAllPending();
    this.wordsHold?.settle("aborted");
    const vh = typeof this.deps.vharnessGate === "function" ? this.deps.vharnessGate() : this.deps.vharnessGate;
    void vh?.cancelTurn("owner_interrupt").catch(() => undefined);
    this.abort?.abort();
  }

  holdForWords(link?: AbortSignal): HoldForWordsResult {
    return holdBrainForWords(this, link);
  }

  isHeldForWords(): boolean {
    return this.wordsHold !== null;
  }

  releaseHold(how: VoiceHoldRelease | "link-closed"): boolean {
    return this.wordsHold?.settle(how) ?? false;
  }

  holdListenerState(state: HoldListenerState): void {
    this.wordsHold?.setListener(state);
  }

  /** @internal */
  linkHoldToSegment(hold: InterruptionHold, signal: AbortSignal | undefined): void {
    this.unlinkHoldSegment?.();
    this.unlinkHoldSegment = null;
    if (!signal) return;
    const stopped = (): void => void hold.settle("aborted");
    if (signal.aborted) {
      stopped();
      return;
    }
    signal.addEventListener("abort", stopped, { once: true });
    this.unlinkHoldSegment = () => signal.removeEventListener("abort", stopped);
  }

  /** @internal */
  async waitWhileHeld(signal: AbortSignal | undefined): Promise<void> {
    for (
      let hold = this.wordsHold;
      hold?.isHeld() === true && signal?.aborted !== true;
      hold = this.wordsHold
    ) {
      await hold.wait(signal);
    }
  }

  /** @internal */
  settleHoldAtAnswerEnd(): void {
    const next = this.backlog[0];
    if (next?.correction === true && !offersNoTools(next)) return;
    this.wordsHold?.settle("turn-ended");
  }

  /** @internal */
  noteCutCall(
    tool: string,
    signal: AbortSignal,
    tracedBefore: number,
    untracedBefore: number,
    returned: unknown,
  ): void {
    noteBrainCutCall(this, tool, signal, tracedBefore, untracedBefore, returned);
  }

  /** @internal */
  noteSegmentForEdit(): void {
    noteBrainSegmentForEdit(this);
  }

  isCurrentTurn(ticket: TurnTicket): boolean {
    return this.turnActive && this.currentTicket === ticket;
  }

  private dropWaiting(drop: (message: QueuedMessage) => boolean): void {
    const dropped = this.backlog.filter(drop);
    this.backlog = this.backlog.filter((message) => !drop(message));
    for (const message of dropped) message.ticket?.settle("dropped");
  }

  cancelTask(taskId: string): void {
    this.dropWaiting((message) => message.taskId === taskId);
    if (this.turnActive && this.activeTaskId === taskId) {
      this.denyAllPending();
      this.wordsHold?.settle("aborted");
      const vh = typeof this.deps.vharnessGate === "function" ? this.deps.vharnessGate() : this.deps.vharnessGate;
      void vh?.cancelTurn(`cancel_task:${taskId}`).catch(() => undefined);
      this.abort?.abort();
    }
  }

  answerPermission(id: string, decision: PermissionDecision): void {
    this.pendingPermissions.get(id)?.(decision, decision === "deny" ? "said-no" : undefined);
  }

  async whenIdle(): Promise<void> {
    while (this.turnActive) {
      await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
    }
  }

  async forgetLastTurn(): ReturnType<typeof forgetBrainLastTurn> {
    return forgetBrainLastTurn(this);
  }

  async forgetCompanionState(options: { matchingText?: string } = {}): Promise<boolean> {
    if (!this.deps.companionState) return false;
    return this.deps.companionState.forget(options);
  }

  getContextTaintState(): ReturnType<typeof getBrainContextTaintState> {
    return getBrainContextTaintState(this);
  }

  getSessionPrivacyState(): ReturnType<typeof getBrainSessionPrivacyState> {
    return getBrainSessionPrivacyState(this);
  }

  async clearContextTaintWithExcision(): Promise<ContextTaintExcisionResult> {
    return clearBrainContextTaintWithExcision(this);
  }

  async newConversation(options: { keepLoaded?: boolean; forgetSaved?: boolean } = {}): Promise<void> {
    return resetBrainNewConversation(this, options);
  }

  hasReadOutsideText(): boolean {
    return this.readOutsideText;
  }

  isTurnActive(): boolean {
    return this.turnActive;
  }

  setRepairHints(sink: RepairHintSink | null): void {
    this.repairHints = sink;
  }

  /** @internal */
  repairHint(hint: RepairHint, turn?: AbortSignal): void {
    if (turn?.aborted === true || this.abort?.signal.aborted === true) return;
    this.toRepairs((sink) => sink.hint(hint));
  }

  /** @internal */
  takeRepairAside(): string | null {
    const again = this.repairAsideAgain;
    this.repairAsideAgain = null;
    return this.toRepairs((sink) => sink.takeFixedAside()) ?? again;
  }

  /** @internal */
  keepUnsaidRepairAside(stopped: boolean): void {
    const taken = this.repairAsideTaken;
    this.repairAsideTaken = null;
    if (taken !== null && stopped && this.firstWordAt === null && !this.disposed) {
      this.repairAsideAgain = taken;
    }
  }

  /** @internal */
  toRepairs<T>(tell: (sink: RepairHintSink) => T): T | null {
    if (this.repairHints === null) return null;
    try {
      return tell(this.repairHints);
    } catch {
      return null;
    }
  }

  markInstructionsDirty(): void {
    this.instructionsDirty = true;
  }

  async refreshInstructions(): Promise<void> {
    this.interrupt();
    await this.whenIdle();
    await this.deps.engine.unload();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.jobWords.clear();
    this.makingRoom?.abort();
    this.interrupt();
    await this.whenIdle();
    this.revokeAllSessionGrants();
    await this.costAudit?.flush().catch(() => undefined);
    await finishBrainSaves(this);
    await this.deps.learner?.dispose();
    await this.deps.engine.dispose();
  }

  resolvePromptTier(activeLocality?: InferenceLocalityView): PromptProfileTier {
    const locality =
      activeLocality ??
      this.deps.engine.effectiveLocality?.(this.activeTaskId) ??
      this.deps.engine.inferenceLocality?.();
    if (locality?.leavesMachine) return "frontier";
    const choice = this.deps.config.value.brain;
    const totalParamsB =
      typeof choice === "string" && choice in BRAIN_MODELS
        ? BRAIN_MODELS[choice as keyof typeof BRAIN_MODELS].totalParamsB
        : undefined;
    return resolvePromptProfileTier({
      choice: typeof choice === "string" ? choice : undefined,
      modelId: locality?.label,
      totalParamsB,
      leavesMachine: false,
      provider: locality?.provider,
    });
  }

  instructions(activeLocality?: InferenceLocalityView): string {
    const { deps } = this;
    const locality =
      activeLocality ??
      deps.engine.effectiveLocality?.(this.activeTaskId) ??
      deps.engine.inferenceLocality?.();
    const promptTier = this.resolvePromptTier(locality);
    const memorySnapshot = locality?.leavesMachine
      ? "(excluded — off-machine model)"
      : deps.memory.snapshot(undefined, undefined, deps.config.value.character.userAddress);
    const cg =
      typeof deps.causalGround === "function" ? deps.causalGround() : (deps.causalGround ?? null);
    const agencyMode = deps.config.value.companion?.agencyMode ?? "copilot";
    const userRef =
      deps.config.value.character.userAddress === "Captain" ? "Captain" : "the user";
    const agencyDirective = cg
      ? cg.buildAgencyPromptDirectiveSync(agencyMode, userRef)
      : buildAgencyModeSystemPromptSection(agencyMode, undefined, userRef);
    return buildSystemPrompt(
      deps.environment,
      memorySnapshot,
      deps.config.value.language,
      daysAboard(deps.config.value.firstMetAt, new Date()),
      this.abilities(),
      characterOverrideFromConfig(deps.config.value.character),
      locality,
      promptTier,
      agencyDirective,
    );
  }

  /**
   * What his next message goes on from, for the server to read before he has sent it. It changes
   * nothing of hers: the tools are chosen as for a message that asks for none in particular.
   */
  async buildPrewarmPrefixSpec(): Promise<Slot0PrewarmSpec | null> {
    const { engine, config } = this.deps;
    const locality =
      engine.effectiveLocality?.(this.activeTaskId) ?? engine.inferenceLocality?.();
    if (config.value.handsOff || locality?.leavesMachine) return null;
    await this.loadSavedConversationOnce();
    const open = this.instructionsDirty ? null : engine.startOfNext?.();
    if (open) return open;
    const ahead: FittingToolsState = {
      offeredFewer: false,
      pickedOut: [],
      pickedFor: null,
      savedTaskPicks: [],
      router: this.router,
    };
    const { selected } = await toolsForTurn(this, {
      host: this.toolHost(resolveMaxToolSteps(this.deps.maxToolSteps)),
      message: { text: "", spoken: false, event: false },
      taskId: "default",
      signal: new AbortController().signal,
      dataKinds: new Set<string>(),
      provenance: new Set<ProvenanceClass>(),
      clipboardCheck: () => null,
      ahead,
    });
    const thinking = routeTestTimeCompute({
      text: "",
      offeredToolNames: ahead.pickedFor ? [] : Object.keys(selected),
      configuredThinkingTokens: config.value.thinkingTokens,
    });
    return buildBrainSlot0PrewarmSpecHelper({
      handsOff: config.value.handsOff,
      leavesMachine: locality?.leavesMachine === true,
      instructions: this.instructions(locality),
      tools: selected,
      history: engine.getHistory(),
      options: {
        budgets: { thoughtTokens: thinking.thoughtTokens },
        ttcTier: thinking.tier,
        preferredSlotId: thinking.preferredSlotId,
      },
    });
  }

  /** @internal */
  abilities(): Abilities {
    const { deps } = this;
    const settings = deps.config.value;
    const mcpServers = deps.mcp
      ? [
          ...new Set(
            deps.mcp
              .listPrefixedTools()
              .map(({ serverId }) => deps.mcp?.getClient(serverId)?.config.name?.trim() || serverId),
          ),
        ].sort((a, b) => a.localeCompare(b))
      : [];
    return {
      operate: deps.hands !== undefined && settings.hands.inPrograms,
      watch: deps.screen !== undefined && settings.sight.watch,
      listen: deps.desktop !== undefined && settings.hearing.pcAudio,
      notices: deps.notices !== undefined && settings.notices.read,
      machines: (deps.fleet?.machines().length ?? 0) > 0,
      machineNames: deps.fleet?.machines().map((machine) => machine.name) ?? [],
      phone: deps.phone === true,
      station: settings.devices.station,
      ...(mcpServers.length > 0 ? { mcpServers } : {}),
    };
  }

  /** @internal */
  async fitting(
    all: ChatSessionModelFunctions,
    message: QueuedMessage,
    ahead?: FittingToolsState,
  ): Promise<ChatSessionModelFunctions> {
    const state: FittingToolsState = ahead ?? {
      offeredFewer: this.offeredFewer,
      pickedOut: this.pickedOut,
      pickedFor: this.pickedFor,
      savedTaskPicks: this.savedTaskPicks,
      router: this.router,
    };
    const result = await selectFittingToolsHelper({
      deps: this.deps,
      all,
      message,
      pinnedBuiltinSet: ahead ? new Set(this.pinnedBuiltinSet) : this.pinnedBuiltinSet,
      pinnedBuiltinOrder: ahead ? [...this.pinnedBuiltinOrder] : this.pinnedBuiltinOrder,
      toolsOfLate: this.toolsOfLate,
      usedMcpOfLate: this.usedMcpOfLate,
      pickedMcpLastTurn: this.pickedMcpLastTurn,
      saidBefore: this.saidBefore,
      resolveWorkflowRecorder: () => this.resolveWorkflowRecorder(),
      state,
    });
    if (ahead) return result;
    this.offeredFewer = state.offeredFewer;
    this.pickedOut = state.pickedOut;
    this.pickedFor = state.pickedFor;
    this.savedTaskPicks = state.savedTaskPicks;
    this.router = state.router;
    return result;
  }

  /** @internal */
  denyAllPending(why?: "spoke-over"): void {
    for (const answer of [...this.pendingPermissions.values()]) answer("deny", why);
  }

  savedTaskJournal(): SavedTaskJournal {
    return this.savedTasks;
  }

  /** @internal */
  currentLatchState(): LatchState {
    return brainLatchState({
      readOutsideText: this.readOutsideText,
      visualTaint: this.visualTaint,
      audioTaint: this.audioTaint,
      contextPulseTaint: this.contextPulseTaint,
      mcpTaint: this.mcpTaint,
    });
  }

  /** @internal */
  takeInterruptedAnswer(): Omit<InterruptionRecordInput, "offMachine"> | null {
    const ask = this.turnAsk;
    const cut = this.cutCall ?? (this.inFlight && { tool: this.inFlight.tool, result: null });
    this.inFlight = null;
    this.cutCall = null;
    if (ask === null) return null;
    const userAddress = this.deps.config.value.character.userAddress;
    return {
      request: ask.words,
      said: ask.shown,
      calls: [...ask.calls],
      cut: cut ? { tool: cut.tool, result: cut.result } : null,
      readUnsaved: ask.readUnsaved,
      readLocalOnly: ask.readLocalOnly,
      readOutside: ask.readOutside,
      nameOnly: new Set([...NEVER_SAVED, ...LOCAL_ONLY_RESULT_TOOLS]),
      addressLine: (line) => replaceInternalCaptain(line, userAddress),
    };
  }

  /** @internal */
  async ensureWorkspaceDir(): Promise<void> {
    await mkdir(this.deps.environment.workspace, { recursive: true, mode: 0o700 });
  }

  /** @internal */
  buildBuiltInTools(
    host: ToolHost,
    message: QueuedMessage,
    turnTaskId: string,
    signal: AbortSignal,
    turnDataKinds: Set<string>,
    turnProvenance: Set<ProvenanceClass>,
    getAssertOffMachineClipboardAllowed: () => ((sanitizedText: string) => Promise<void>) | null,
  ): ChatSessionModelFunctions {
    if (offersNoTools(message)) return {};
    const { deps } = this;
    return adaptBuiltInToolsForAddress(
      {
        ...buildCoreBuiltInToolsMap(
          this,
          host,
          turnTaskId,
          signal,
          turnDataKinds,
          turnProvenance,
          getAssertOffMachineClipboardAllowed,
        ),
        ...(deps.notices && deps.config.value.notices.read
          ? createNoticeTools(host, deps.notices)
          : {}),
      },
      deps.config.value.character.userAddress,
    );
  }

  /** Returns the resolved Phase v8.2 execution engine state active for `Brain` turns. */
  getExecutionEngineState() {
    return resolveBrainExecutionEngineState(this.deps);
  }

  /** Schedules read-only ShadowIfc-isolated Second Thought speculation when `lumine2-streaming` is active. */
  scheduleSecondThoughtSpeculation(input: {
    readonly idleMs: number;
    readonly candidates: readonly SecondThoughtCandidate[];
    readonly run: (candidate: SecondThoughtCandidate, sandbox: SpeculationSandbox) => Promise<string>;
  }) {
    return scheduleBrainSecondThoughtSpeculation(this.deps, input);
  }

  /** Returns the Lumine 2 4K action shortlist & GBNF grammar when `lumine2-streaming` is active. */
  getLumineActionShortlist(query: string, k = 48) {
    return buildBrainLumineActionShortlist(this.deps, query, k);
  }

  /**
   * Executes one queued turn across flat, cohesive phase helpers (`src/core/brain/brainTurn*Phase.ts`):
   * init -> ingress -> pre-route/cache -> route/session -> tools/prompt -> execute -> verify/commit
   * -> follow-through/recoveries -> telemetry/carry-on -> error/cleanup.
   */
  private async runTurn(message: QueuedMessage): Promise<void> {
    const ctx = beginTurnPhase(this, message);
    try {
      if ((await prepareTurnIngressPhase(this, ctx)).earlyReturn) return;
      if ((await runPreRouteAndCachePhase(this, ctx)).earlyReturn) return;
      if ((await authorizeRouteAndOpenSessionPhase(this, ctx)).earlyReturn) return;
      if ((await assembleToolsAndPromptPhase(this, ctx)).earlyReturn) return;

      await executePromptStreamPhase(this, ctx);
      await verifyAndCommitReplyPhase(this, ctx);
      await runFollowThroughAndRecoveriesPhase(this, ctx);
      await recordTurnTelemetryAndCarryOnPhase(this, ctx);
    } catch (error) {
      handleTurnErrorPhase(this, ctx, error);
    } finally {
      cleanupTurnFinallyPhase(this, ctx);
    }
  }

  /** @internal */
  async marksForThisTurn(
    marksFor: () => Promise<MarkedTurn | null>,
    signal: AbortSignal,
  ): Promise<MarkedTurn | null> {
    return marksForBrainTurn(this, marksFor, signal);
  }

  /** @internal */
  leaveMarksStub(stub: string): void {
    try {
      const history = this.deps.engine.getHistory();
      const stubbed = historyWithMarksStubbed(history, stub);
      if (stubbed !== history) this.deps.engine.setHistory(stubbed);
    } catch {
      console.warn("[brain] could not take his marks out of the conversation; the save will.");
    }
  }

  /** @internal */
  sendDetail(reply: string, finished: boolean): void {
    sendBrainDetail(this, reply, finished);
  }

  /** @internal */
  queueFollowUp(followUp: QueuedMessage): void {
    const hold = this.abort ? this.marksKeptHere.get(this.abort.signal) : undefined;
    const queued: QueuedMessage = hold ? { ...followUp, marksHold: hold } : followUp;
    this.backlog.unshift(queued);
    this.segmentFollowUps.push(queued);
  }

  /** @internal */
  beginTurnModelOverride(taskId: string, override: TurnModelOverride): () => void {
    const end = this.deps.engine.beginRouteOverride(taskId, {
      provider: override.provider,
      modelId: override.modelId,
    });
    this.deps.onRouteChanged?.();
    return () => {
      end();
      this.deps.onRouteChanged?.();
    };
  }

  /** @internal */
  offMachineDataKinds(call: OffMachineCall): string[] {
    const kinds = new Set<string>(["prompt", ...call.dataKinds]);
    for (const record of this.turnTools) {
      for (const kind of disclosedKindsForTool(record.tool)) kinds.add(kind);
    }
    return [...kinds];
  }

  /** @internal */
  recordOffMachineCall(
    taskId: string,
    call: { provider: ProviderKind; modelId: string; locality: ProviderLocality },
    kind: "model_call" | "model_call_blocked" | "model_call_aborted",
    reason: string,
    dataKinds: readonly string[],
  ): void {
    recordBrainOffMachineCall(this, taskId, call, kind, reason, dataKinds);
  }

  /** @internal */
  openReply(cardError?: boolean): void {
    openBrainReply(this, cardError);
  }

  /** @internal */
  replyDelta(delta: string): void {
    this.replyHasText = true;
    this.firstWordAt ??= Date.now();
    this.replyText += delta;
    this.deps.emit({ type: "text", delta });
  }

  /** @internal */
  finishReply(skipPersist = false): void {
    this.moodStream.flush();
    if (this.replyOpen) {
      this.replyOpen = false;
      this.deps.emit({ type: "reply-end" });
    }
    this.turnActive = false;
    const ticket = this.currentTicket;
    this.currentTicket = null;
    if (ticket && !this.backlog.some((message) => message.ticket === ticket)) {
      ticket.settle("finished");
    }
    if (!skipPersist) void this.saveHistory();
    for (const waiter of this.idleWaiters.splice(0)) waiter();
    const next = this.disposed || this.held ? undefined : this.backlog.shift();
    if (next) {
      void this.runTurn(next);
    } else {
      this.deps.engine.restingNow();
      this.deps.learner?.rest();
      this.deps.emit({ type: "status", state: "idle" });
      if (!skipPersist) void this.makeRoom();
    }
  }

  private async makeRoom(): Promise<void> {
    return makeRoomInHistoryHelper({
      deps: this.deps,
      activeTaskId: this.activeTaskId,
      canStart: () => !this.makingRoom && !this.disposed && !this.held,
      canCommit: () => !this.turnActive && !this.disposed && !this.held,
      getTurnsBegun: () => this.turnsBegun,
      setMakingRoom: (ctrl) => {
        this.makingRoom = ctrl;
      },
      notesGiven: this.notesGiven,
      getExchangeTaints: () => this.exchangeTaints,
      setExchangeTaints: (taints) => {
        this.exchangeTaints = taints;
      },
      getReadOutsideText: () => this.readOutsideText,
      getExternalOutsideText: () => this.externalOutsideText,
      getVisualTaint: () => this.visualTaint,
      waitForPendingSave: () =>
        this.getHistoryDocument().hasTransientReadFailure() ? waitForBrainPendingSave(this) : Promise.resolve(),
      getHistoryMutationVersion: () => getBrainHistoryMutationVersion(this),
      saveHistory: () => this.saveHistory(),
    });
  }

  /** @internal */
  async notesFor(
    text: string,
    options: { leavesMachine?: boolean; tainted?: boolean } = {},
  ): Promise<{ text: string; keys: string[]; usedLocalOpenLoops?: boolean; usedLocalRoomTwin?: boolean } | null> {
    return buildTurnNotesHelper({
      deps: this.deps,
      exclusionPolicy: this.exclusionPolicy,
      saidBefore: this.saidBefore,
      notesGiven: this.notesGiven,
      text,
      options,
    });
  }

  /** @internal */
  journal(message: QueuedMessage, falseClaim: boolean): void {
    recordJournalHelper({
      deps: this.deps,
      message,
      falseClaim,
      turnReadUnsaved: this.turnReadUnsaved,
      turnReadLocalOnly: this.turnReadLocalOnly,
      turnMarks: this.turnMarks,
      readOutsideText: this.readOutsideText,
      visualTaint: this.visualTaint,
      audioTaint: this.audioTaint,
      contextPulseTaint: this.contextPulseTaint,
      replyText: this.replyText,
      turnTools: this.turnTools,
      offeredNow: this.offeredNow,
    });
  }

  standingPolicy(): PolicyContext {
    return buildStandingPolicyHelper(this.deps);
  }

  /** @internal */
  async savedTaskTools(): Promise<{ toolName: string; name: string }[]> {
    const workflows = await this.resolveWorkflowRecorder()
      ?.list()
      .catch(() => []);
    return (workflows ?? [])
      .filter((wf) => isSavedTask(wf) && isOfferableWorkflow(wf))
      .map((wf) => ({ toolName: `workflow:${wf.slug}`, name: wf.name }));
  }

  /** @internal */
  resolveWorkflowRecorder(): WorkflowRecorder | undefined {
    const raw = this.deps.workflowRecorder;
    return typeof raw === "function" ? raw() : raw;
  }

  private resolveWorkflowRunner(): WorkflowRunner | undefined {
    const raw = this.deps.workflowRunner;
    return typeof raw === "function" ? raw() : raw;
  }

  /** @internal */
  async createSkillAndWorkflowTools(
    host: ToolHost,
    builtInTools: ChatSessionModelFunctions,
  ): Promise<ChatSessionModelFunctions> {
    return createSkillAndWorkflowToolsHelper({
      deps: this.deps,
      host,
      builtInTools,
      defineTool: defineChatSessionFunction,
      resolveWorkflowRunner: () => this.resolveWorkflowRunner(),
      resolveWorkflowRecorder: () => this.resolveWorkflowRecorder(),
      waitWhileHeld: (stop) => this.waitWhileHeld(stop),
      setSavedTaskRanOwnMachine: (ran) => {
        this.savedTaskRanOwnMachine = ran;
      },
      repairHint: (hint, stop) => this.repairHint(hint, stop),
      isTurnAway: () => this.turnAway,
      savedTasks: this.savedTasks,
      currentLatchState: () => this.currentLatchState(),
    });
  }

  /** @internal */
  freshTurnBudget(message: QueuedMessage): TurnBudget | null {
    const { turnBudgets, budgetClock } = this.deps;
    const kind = turnBudgets ? budgetKindOf(message) : null;
    if (!turnBudgets || !kind) return null;
    return createTurnBudget({ kind, limitMs: turnBudgets[kind], ...budgetClock });
  }

  /** @internal */
  offerClock(): number {
    return this.deps.budgetClock?.wallNow() ?? Date.now();
  }

  /** @internal */
  herName(): string {
    return herShortName(this.deps.config.value.character);
  }

  /** @internal */
  offerToCarryOn(signal: AbortSignal, wrapUpQueued: boolean): void {
    offerBrainToCarryOn(this, signal, wrapUpQueued);
  }

  /** @internal */
  async takeUpOffer(message: QueuedMessage, dryRun: boolean): Promise<boolean> {
    return takeUpBrainCarryOnOffer(this, message, dryRun);
  }

  /** @internal */
  carryOverContinuation(message: QueuedMessage): void {
    const carried = this.continuationOf(message);
    if (!carried) return;
    latchBrainTaint(this, carried.taint);
    message.ownerWords = carried.ownerWords;
  }

  /** @internal */
  continuationOf(
    message: QueuedMessage,
  ): { ownerWords: string; taint: TaintSnapshot } | undefined {
    const jobId = queueJobIdOf(message.taskId);
    return jobId === undefined ? undefined : this.continuations.get(jobId);
  }

  noteJobWords(jobId: string, task: string): void {
    const words = ownerWordsOf(task);
    if (words.length > 0) this.jobWords.set(jobId, words);
  }

  forgetJobWords(jobId: string): void {
    this.jobWords.delete(jobId);
  }

  /** @internal */
  queuedWordsOf(message: QueuedMessage): string {
    const jobId = queueJobIdOf(message.taskId);
    if (jobId === undefined) return "";
    return this.continuationOf(message)?.ownerWords ?? this.jobWords.get(jobId) ?? "";
  }

  /** @internal */
  reportContinuation(title: string, taint: TaintSnapshot, outcome: CarryOnSettled): void {
    if (outcome.status === "cancelled") return;
    const report =
      outcome.status === "done"
        ? `The background job "${title}" is finished. What it found: ${outcome.output || "nothing was said"}`
        : `The background job "${title}" failed: ${outcome.error || "no reason was given"}`;
    this.announce(cutWhole(report.replace(/\s+/g, " ").trim(), 300), {
      outsideText: outcome.readOutsideText || readFromOutside(taint),
    });
  }

  /** @internal */
  isBeingWritten(turn: AbortSignal | undefined): boolean {
    return turn === undefined || this.abort?.signal === turn;
  }

  /** @internal */
  toolHost(maxToolSteps?: number): ToolHost {
    return createBrainToolHost(this, maxToolSteps);
  }

  /** @internal */
  resetPresenceTurn(): void {
    this.presenceTurn.abort();
    this.presenceTurn = new AbortController();
  }

  /** @internal */
  toolPresence(port: WorkPresencePort): ToolPresence {
    return createBrainToolPresence(this, port);
  }

  /** @internal */
  learnAddress(url: string): void {
    this.knownAddresses.add(normalizeKnownAddressKey(url.replace(/(?<![.,;:!?])[.,;:!?]+$/, "")));
  }

  /** @internal */
  askUserDecision(request: BrainPermissionQuestionRequest): Promise<PermissionDecision> {
    const budget = this.turnBudget;
    budget?.pause();
    try {
      return this.putQuestion(request).finally(() => budget?.resume());
    } catch (error) {
      budget?.resume();
      throw error;
    }
  }

  /** @internal */
  putQuestion(request: BrainPermissionQuestionRequest): Promise<PermissionDecision> {
    return putBrainPermissionQuestion(this, request);
  }

  /** @internal */
  async askUser(request: BrainPermissionQuestionRequest): Promise<boolean> {
    const decision = await this.askUserDecision(request);
    return decision === "allow" || decision === "allow-session";
  }

  /** @internal */
  getHistoryDocument(): SealedDocument {
    this.historyDocument ??= new SealedDocument(this.deps.historyFile, this.deps.encryptedStore);
    return this.historyDocument;
  }

  /** @internal */
  loadSavedConversationOnce(): Promise<void> {
    return loadBrainSavedConversationOnce(this);
  }

  /** @internal */
  loadHistory(): ReturnType<typeof loadBrainHistory> {
    return loadBrainHistory(this);
  }

  /** @internal */
  saveHistory(): Promise<void> {
    return saveBrainHistory(this);
  }

  /** Previews whole-term matches inside live conversation history without mutating. */
  previewConversationErasure(matchTokens: readonly string[]) {
    return previewBrainConversationErasure(this, matchTokens);
  }

  /** Purges matching exchanges from live conversation history and persists `conversation.enc`. */
  purgeConversationForErasure(matchTokens: readonly string[]) {
    return purgeBrainConversationForErasure(this, matchTokens);
  }
}
