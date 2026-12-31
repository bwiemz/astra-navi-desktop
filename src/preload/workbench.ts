import { contextBridge, ipcRenderer } from "electron";
import type { WorkspaceFrame, WorkspaceInputEvent } from "../core/isolatedWorkspace.ts";
import type { Config } from "../core/config.ts";
import type { MemoryKind } from "../core/memory.ts";
import type {
  ActivityPage,
  EverydayBridge,
  EverydayResult,
  OrderList,
  ReminderList,
} from "../shared/everyday.ts";
import type {
  MissionControlAction,
  MissionControlActionResult,
  MissionControlBridge,
  MissionControlSnapshot,
  PolicyConflictGraph,
  ReplayInspectResult,
} from "../shared/missionControl.ts";
import type {
  AvatarStudioConfigPatch,
  AvatarStudioSnapshot,
  PolicyComposerSnapshot,
  RoomCalibrationReport,
  RoomCalibrationRequest,
  StandingOrderDraft,
  StandingOrderPreviewResult,
  StudioToolsBridge,
  TurnXraySnapshot,
  TurnXrayTtcKvTelemetrySnapshot,
} from "../shared/studioTools.ts";
import type {
  LanPeerPairInput,
  Wave2ActionResult,
  Wave2Bridge,
  Wave2Snapshot,
} from "../shared/wave2Control.ts";
import type { ActionPreview } from "../core/riskRules.ts";
import type {
  WebMcpInspectorSnapshot,
  WebMcpPreviewActionRequest,
  WebMcpRegisterRequest,
  WebMcpWorkbenchBridge,
} from "../shared/v61IfcWebMcpIpc.ts";
import type {
  ProjectGraphEraseRequest,
  ProjectGraphEraseResponse,
  ProjectGraphIndexWorkspaceRequest,
  ProjectGraphMatchFailureRequest,
  ProjectGraphMcpCallRequest,
  ProjectGraphPracticeTurnRequest,
  ProjectGraphQuerySymbolsRequest,
  ProjectGraphRecordEpisodeRequest,
  ProjectGraphRecordFactRequest,
  ProjectGraphResetMasteryRequest,
  ProjectGraphSetMasteryRequest,
  ProjectGraphShowFullSolutionRequest,
  ProjectGraphWorkbenchBridge,
  ProjectGraphWorkbenchSnapshot,
} from "../shared/v64ProjectGraphIpc.ts";
import type { ProjectFactQueryInput } from "../core/projectKnowledgeGraph.ts";
import type {
  WebMcpKillSwitchState,
  WebMcpRegisterPageToolsResult,
} from "../core/webMcpBridge.ts";
import type {
  A2aFleetActionResult,
  A2aFleetApproveStepRequest,
  A2aFleetDispatchRequest,
  A2aFleetEnrollRequest,
  A2aFleetSnapshot,
  A2aFleetWorkbenchBridge,
} from "../shared/v64A2aFleetIpc.ts";
import type {
  ToolCatalogSearchRequest,
  ToolCatalogSearchResponse,
  ToolCatalogSnapshotView,
  ToolCatalogWorkbenchBridge,
} from "../shared/v70ToolCatalogIpc.ts";
import type {
  SubWorkerCowAcceptProgramsRequest,
  SubWorkerCowActionResult,
  SubWorkerCowApproveApplyRequest,
  SubWorkerCowCodeActRequest,
  SubWorkerCowDispatchRequest,
  SubWorkerCowMergeWorktreeRequest,
  SubWorkerCowSnapshot,
  SubWorkerCowWorkbenchBridge,
} from "../shared/v72SubWorkerCowIpc.ts";
import type {
  ComputerUseMutationResult,
  ComputerUseSnapshotView,
  ComputerUseWorkbenchBridge,
  GroundingTierIdView,
} from "../shared/v72ComputerUseIpc.ts";
import type {
  VisionVpiActionResult,
  VisionVpiSnapshotView,
  VisionVpiWorkbenchBridge,
} from "../shared/v73VisionVpiIpc.ts";
import type {
  HardwareAuthBeginAssertionRequest,
  HardwareAuthBeginRegistrationRequest,
  HardwareAuthEnrollRequest,
  HardwareAuthSdJwtActionResult,
  HardwareAuthSdJwtSnapshotView,
  HardwareAuthSdJwtWorkbenchBridge,
  HardwareAuthVerifyPresenceRequest,
  SdJwtIssueCredentialRequest,
  SdJwtPresentCredentialRequest,
  SdJwtPreviewDisclosureRequest,
  SdJwtVerifyPresentationRequest,
} from "../shared/v80HardwareAuthSdJwtIpc.ts";
import type {
  HomeClusterActionResult,
  HomeClusterAddPeerRequest,
  HomeClusterByoEndpointRequest,
  HomeClusterSnapshotView,
  HomeClusterWorkbenchBridge,
} from "../shared/v82HomeClusterIpc.ts";
import type {
  DurableHtnActionResult,
  DurableHtnCreateMissionRequest,
  DurableHtnLookaheadPreviewRequest,
  DurableHtnRecordOutcomeRequest,
  DurableHtnResolveApprovalRequest,
  DurableHtnSnapshotView,
  DurableHtnWorkbenchBridge,
} from "../shared/v83DurableHtnIpc.ts";
import type {
  WhiteBoxProbeActionResult,
  WhiteBoxProbeCalibrateRequest,
  WhiteBoxProbeEscalationMode,
  WhiteBoxProbeEvaluateRequest,
  WhiteBoxProbeSnapshotView,
  WhiteBoxProbeWorkbenchBridge,
} from "../shared/v90WhiteBoxProbesIpc.ts";
import type {
  VHarnessActionResult,
  VHarnessSnapshotView,
  VHarnessWorkbenchBridge,
} from "../shared/v90VharnessIpc.ts";
import type {
  ProjectLoraDgmActionResult,
  ProjectLoraDgmSnapshotView,
  ProjectLoraDgmWorkbenchBridge,
  ProjectLoraForgetParams,
  ProjectLoraHotSwapParams,
  ProjectLoraRegisterParams,
  SkillDgmRatifyParams,
} from "../shared/v91ProjectLoraDgmIpc.ts";
import type {
  AgencyMode,
  AgencyOutcomeRecordRequest,
  CausalGroundActionResult,
  CausalGroundSnapshotView,
  CausalGroundWorkbenchBridge,
  SharedGroundEditRequest,
  SharedGroundUpsertRequest,
} from "../shared/v91CausalGroundIpc.ts";
import type {
  Sel4EdgeActionResult,
  Sel4EdgeClearHaltRequest,
  Sel4EdgeSnapshotView,
  Sel4EdgeWorkbenchBridge,
} from "../shared/v92Sel4EdgeIpc.ts";
import type {
  OmniShadowActionResult,
  OmniShadowEngineProfileId,
  OmniShadowSnapshotView,
  OmniShadowWorkbenchBridge,
} from "../shared/v92OmniShadowIpc.ts";
import type {
  RoomTwinActionResult,
  RoomTwinConfigureRequest,
  RoomTwinEraseRequest,
  RoomTwinListRequest,
  RoomTwinSnapshotView,
  RoomTwinWorkbenchBridge,
} from "../shared/v93RoomTwinIpc.ts";
import type {
  RoboticsConfigureSmolVlaRequest,
  RoboticsOwnerResetRequest,
  RoboticsSafetyActionResult,
  RoboticsSafetySnapshotView,
  RoboticsSafetyWorkbenchBridge,
  RoboticsUpdateBoundsRequest,
} from "../shared/v93RoboticsCbfIpc.ts";
import { WORKBENCH_TABS, type WorkbenchBridge, type WorkbenchTab } from "../shared/workbench.ts";

const VALID_TABS = new Set<string>(WORKBENCH_TABS.map((t) => t.id));

const everyday: EverydayBridge = {
  listReminders: () => ipcRenderer.invoke("everyday:reminders") as Promise<ReminderList>,
  snoozeReminder: (id, by) =>
    ipcRenderer.invoke("everyday:reminder-snooze", { id, by }) as Promise<EverydayResult>,
  deleteReminder: (id) =>
    ipcRenderer.invoke("everyday:reminder-delete", { id }) as Promise<EverydayResult>,
  listOrders: () => ipcRenderer.invoke("everyday:orders") as Promise<OrderList>,
  setOrderPaused: (id, paused) =>
    ipcRenderer.invoke("everyday:order-pause", { id, paused }) as Promise<EverydayResult>,
  deleteOrder: (id) =>
    ipcRenderer.invoke("everyday:order-delete", { id }) as Promise<EverydayResult>,
  listActivity: (limit) => ipcRenderer.invoke("everyday:activity", limit) as Promise<ActivityPage>,
  undoActivity: (id) =>
    ipcRenderer.invoke("everyday:activity-undo", { id }) as Promise<EverydayResult>,
  undoingActivity: (id) =>
    ipcRenderer.invoke("everyday:activity-undoing", { id }) as Promise<EverydayResult>,
  answerQuestion: (id, allowed) =>
    ipcRenderer.invoke("everyday:question-answer", { id, allowed }) as Promise<EverydayResult>,
};

const missionControl: MissionControlBridge & {
  captureWorkspaceFrame: (
    id: string,
  ) => Promise<{ ok: boolean; frame?: WorkspaceFrame; message?: string }>;
  sendWorkspaceInput: (
    id: string,
    inputEvent: WorkspaceInputEvent,
  ) => Promise<{ ok: boolean; message: string }>;
} = {
  getSnapshot: () => ipcRenderer.invoke("mc:snapshot") as Promise<MissionControlSnapshot>,
  actMission: (id: string, action: MissionControlAction) =>
    ipcRenderer.invoke("mc:mission-action", id, action) as Promise<MissionControlActionResult>,
  upsertMemory: (input: { id?: string; kind: MemoryKind; text: string }) =>
    ipcRenderer.invoke("mc:memory-upsert", input) as Promise<{ ok: boolean; message: string }>,
  pinMemory: (id: string, pinned: boolean) =>
    ipcRenderer.invoke("mc:memory-pin", id, pinned) as Promise<{ ok: boolean; message: string }>,
  deleteMemory: (id: string) =>
    ipcRenderer.invoke("mc:memory-delete", id) as Promise<{ ok: boolean; message: string }>,
  deleteEpisode: (id: number) =>
    ipcRenderer.invoke("mc:episode-delete", id) as Promise<{ ok: boolean; message: string }>,
  cancelStandingOrder: (id: string) =>
    ipcRenderer.invoke("mc:order-cancel", id) as Promise<{ ok: boolean; message: string }>,
  setSkillStatus: (id: string, action: "ratify" | "revoke") =>
    ipcRenderer.invoke("mc:skill-action", id, action) as Promise<{ ok: boolean; message: string }>,
  verifyPolicies: () => ipcRenderer.invoke("mc:policy-verify") as Promise<PolicyConflictGraph>,
  inspectReplay: (bundlePath?: string) =>
    ipcRenderer.invoke("mc:replay-inspect", bundlePath) as Promise<ReplayInspectResult>,
  retryBrainServer: () =>
    ipcRenderer.invoke("mc:brain-server-retry") as Promise<{ ok: boolean; message: string }>,
  applyCodeFix: (jobId: string, digest: string) =>
    ipcRenderer.invoke("mc:code-fix-apply", { jobId, digest }) as Promise<{
      ok: boolean;
      message: string;
    }>,
  undoCodeFix: (jobId: string) =>
    ipcRenderer.invoke("mc:code-fix-undo", { jobId }) as Promise<{ ok: boolean; message: string }>,
  discardCodeFix: (jobId: string) =>
    ipcRenderer.invoke("mc:code-fix-discard", { jobId }) as Promise<{
      ok: boolean;
      message: string;
    }>,
  stopCodeFix: (jobId: string) =>
    ipcRenderer.invoke("mc:code-fix-stop", { jobId }) as Promise<{ ok: boolean; message: string }>,
  tryCodeFixAgain: (jobId: string) =>
    ipcRenderer.invoke("mc:code-fix-try-again", { jobId }) as Promise<{
      ok: boolean;
      message: string;
    }>,
  restartAfterCodeFix: () =>
    ipcRenderer.invoke("mc:code-fix-restart") as Promise<{ ok: boolean; message: string }>,
  captureWorkspaceFrame: (id: string) =>
    ipcRenderer.invoke("mc:workspace-frame", id) as Promise<{
      ok: boolean;
      frame?: WorkspaceFrame;
      message?: string;
    }>,
  sendWorkspaceInput: (id: string, inputEvent: WorkspaceInputEvent) =>
    ipcRenderer.invoke("mc:workspace-input", id, inputEvent) as Promise<{
      ok: boolean;
      message: string;
    }>,
};

const studioTools: StudioToolsBridge = {
  getAvatarStudioSnapshot: () =>
    ipcRenderer.invoke("studio:avatar-snapshot") as Promise<AvatarStudioSnapshot>,
  updateAvatarStudioConfig: (patch: AvatarStudioConfigPatch) =>
    ipcRenderer.invoke("studio:avatar-update", patch) as Promise<{ ok: boolean; message: string }>,
  getTurnXraySnapshot: (contextLimit?: number) =>
    ipcRenderer.invoke("studio:xray-snapshot", contextLimit) as Promise<TurnXraySnapshot>,
  getTtcKvTelemetry: () =>
    ipcRenderer.invoke("studio:xray-ttc-kv-telemetry") as Promise<TurnXrayTtcKvTelemetrySnapshot>,
  resolveMemoryConflict: (keepId: string, dropIds: string[]) =>
    ipcRenderer.invoke("studio:xray-resolve-conflict", keepId, dropIds) as Promise<{
      ok: boolean;
      message: string;
    }>,
  getPolicyComposerSnapshot: () =>
    ipcRenderer.invoke("studio:policy-snapshot") as Promise<PolicyComposerSnapshot>,
  previewStandingOrder: (draft: StandingOrderDraft) =>
    ipcRenderer.invoke("studio:policy-preview-order", draft) as Promise<StandingOrderPreviewResult>,
  createStandingOrder: (draft: StandingOrderDraft) =>
    ipcRenderer.invoke("studio:policy-create-order", draft) as Promise<{
      ok: boolean;
      message: string;
    }>,
  cancelStandingOrder: (id: string) =>
    ipcRenderer.invoke("studio:policy-cancel-order", id) as Promise<{
      ok: boolean;
      message: string;
    }>,
  setExperimentalFlag: (flag: keyof Config["tier10"], enabled: boolean) =>
    ipcRenderer.invoke("studio:policy-set-flag", flag, enabled) as Promise<{
      ok: boolean;
      message: string;
    }>,
  runRoomCalibration: (request: RoomCalibrationRequest) =>
    ipcRenderer.invoke("studio:run-room-calibration", request) as Promise<RoomCalibrationReport>,
};

const wave2: Wave2Bridge = {
  getSnapshot: () => ipcRenderer.invoke("wave2:snapshot") as Promise<Wave2Snapshot>,
  addVaultRoot: (dirPath: string) =>
    ipcRenderer.invoke("wave2:vault-add", dirPath) as Promise<Wave2ActionResult>,
  removeVaultRoot: (dirPath: string) =>
    ipcRenderer.invoke("wave2:vault-remove", dirPath) as Promise<Wave2ActionResult>,
  reindexVault: () => ipcRenderer.invoke("wave2:vault-reindex") as Promise<Wave2ActionResult>,
  pairLanPeer: (input: LanPeerPairInput) =>
    ipcRenderer.invoke("wave2:peer-pair", input) as Promise<Wave2ActionResult>,
  removeLanPeer: (peerId: string) =>
    ipcRenderer.invoke("wave2:peer-remove", peerId) as Promise<Wave2ActionResult>,
  probeLanPeer: (peerId: string) =>
    ipcRenderer.invoke("wave2:peer-probe", peerId) as Promise<Wave2ActionResult>,
  togglePlugin: (pluginId: string, enabled: boolean, fingerprint?: string) =>
    ipcRenderer.invoke(
      "wave2:plugin-toggle",
      pluginId,
      enabled,
      fingerprint,
    ) as Promise<Wave2ActionResult>,
};

const webMcp: WebMcpWorkbenchBridge = {
  getStatus: () => ipcRenderer.invoke("webmcp:status") as Promise<WebMcpInspectorSnapshot>,
  registerPageTools: (input: WebMcpRegisterRequest) =>
    ipcRenderer.invoke("webmcp:register-page-tools", input) as Promise<WebMcpRegisterPageToolsResult>,
  disableMutations: (reason?: string) =>
    ipcRenderer.invoke("webmcp:disable-mutations", reason) as Promise<WebMcpKillSwitchState>,
  resetMutations: (input: { captainConfirmed: boolean; auditReason?: string }) =>
    ipcRenderer.invoke("webmcp:reset-mutations", input) as Promise<WebMcpKillSwitchState>,
  setOriginApproved: (input: { origin: string; approved: boolean }) =>
    ipcRenderer.invoke("webmcp:set-origin-approved", input) as Promise<{
      ok: boolean;
      allowedOrigins: string[];
      error?: string;
    }>,
  previewToolAction: (input: WebMcpPreviewActionRequest) =>
    ipcRenderer.invoke("webmcp:preview-tool-action", input) as Promise<{
      ok: boolean;
      actionPreview?: ActionPreview;
      error?: string;
    }>,
};

const projectGraph: ProjectGraphWorkbenchBridge = {
  getSnapshot: (projectId?: string) =>
    ipcRenderer.invoke("project-graph:snapshot", projectId) as Promise<ProjectGraphWorkbenchSnapshot>,
  recordFact: (input: ProjectGraphRecordFactRequest) =>
    ipcRenderer.invoke("project-graph:record-fact", input),
  queryFacts: (input: ProjectFactQueryInput) =>
    ipcRenderer.invoke("project-graph:query-facts", input),
  indexWorkspace: (input: ProjectGraphIndexWorkspaceRequest) =>
    ipcRenderer.invoke("project-graph:index-workspace", input),
  querySymbols: (input: ProjectGraphQuerySymbolsRequest) =>
    ipcRenderer.invoke("project-graph:query-symbols", input),
  recordEpisode: (input: ProjectGraphRecordEpisodeRequest) =>
    ipcRenderer.invoke("project-graph:record-episode", input),
  matchFailure: (input: ProjectGraphMatchFailureRequest) =>
    ipcRenderer.invoke("project-graph:match-failure", input),
  setMastery: (input: ProjectGraphSetMasteryRequest) =>
    ipcRenderer.invoke("project-graph:set-mastery", input),
  resetMastery: (input: ProjectGraphResetMasteryRequest) =>
    ipcRenderer.invoke("project-graph:reset-mastery", input),
  setShowFullSolution: (input: ProjectGraphShowFullSolutionRequest) =>
    ipcRenderer.invoke("project-graph:set-show-full-solution", input),
  evaluatePracticeTurn: (input: ProjectGraphPracticeTurnRequest) =>
    ipcRenderer.invoke("project-graph:evaluate-practice-turn", input),
  previewEraseProject: (input: { projectId: string }) =>
    ipcRenderer.invoke("project-graph:preview-erase-project", input),
  eraseProject: (input: ProjectGraphEraseRequest) =>
    ipcRenderer.invoke("project-graph:erase-project", input) as Promise<ProjectGraphEraseResponse>,
  mcpCall: (input: ProjectGraphMcpCallRequest) =>
    ipcRenderer.invoke("project-graph:mcp-call", input),
};

const a2aFleet: A2aFleetWorkbenchBridge = {
  getStatus: () => ipcRenderer.invoke("a2a-fleet:status") as Promise<A2aFleetSnapshot>,
  enrollNode: (request: A2aFleetEnrollRequest) =>
    ipcRenderer.invoke("a2a-fleet:enroll-node", request) as Promise<A2aFleetActionResult>,
  revokeNode: (nodeId: string) =>
    ipcRenderer.invoke("a2a-fleet:revoke-node", nodeId) as Promise<A2aFleetActionResult>,
  dispatchMission: (request: A2aFleetDispatchRequest) =>
    ipcRenderer.invoke("a2a-fleet:dispatch-mission", request) as Promise<A2aFleetActionResult>,
  approveStep: (request: A2aFleetApproveStepRequest) =>
    ipcRenderer.invoke("a2a-fleet:approve-step", request) as Promise<A2aFleetActionResult>,
  abortMission: (missionId: string, reason?: string) =>
    ipcRenderer.invoke("a2a-fleet:abort-mission", missionId, reason) as Promise<A2aFleetActionResult>,
};

const toolCatalog: ToolCatalogWorkbenchBridge = {
  getSnapshot: () =>
    ipcRenderer.invoke("tool-catalog:snapshot") as Promise<ToolCatalogSnapshotView>,
  search: (request: ToolCatalogSearchRequest) =>
    ipcRenderer.invoke("tool-catalog:search", request) as Promise<ToolCatalogSearchResponse>,
  sync: () => ipcRenderer.invoke("tool-catalog:sync") as Promise<ToolCatalogSnapshotView>,
};

const subWorkerCow: SubWorkerCowWorkbenchBridge = {
  getSnapshot: () =>
    ipcRenderer.invoke("subworker-cow:snapshot") as Promise<SubWorkerCowSnapshot>,
  dispatch: (request: SubWorkerCowDispatchRequest) =>
    ipcRenderer.invoke("subworker-cow:dispatch", request) as Promise<SubWorkerCowActionResult>,
  approveApply: (request: SubWorkerCowApproveApplyRequest) =>
    ipcRenderer.invoke("subworker-cow:approve-apply", request) as Promise<SubWorkerCowActionResult>,
  discardWorktree: (proposalId: string) =>
    ipcRenderer.invoke("subworker-cow:discard-worktree", proposalId) as Promise<SubWorkerCowActionResult>,
  mergeIsolatedWorktree: (request: SubWorkerCowMergeWorktreeRequest) =>
    ipcRenderer.invoke(
      "subworker-cow:merge-isolated-worktree",
      request,
    ) as Promise<SubWorkerCowActionResult>,
  cleanupIsolatedWorktree: (missionId: string) =>
    ipcRenderer.invoke(
      "subworker-cow:cleanup-isolated-worktree",
      missionId,
    ) as Promise<SubWorkerCowActionResult>,
  acceptProjectPrograms: (request: SubWorkerCowAcceptProgramsRequest) =>
    ipcRenderer.invoke(
      "subworker-cow:accept-project-programs",
      request,
    ) as Promise<SubWorkerCowActionResult>,
  runCodeAct: (request: SubWorkerCowCodeActRequest) =>
    ipcRenderer.invoke("subworker-cow:run-codeact", request) as Promise<SubWorkerCowActionResult>,
  abortAll: (reason?: string) =>
    ipcRenderer.invoke("subworker-cow:abort-all", reason) as Promise<SubWorkerCowActionResult>,
};

const computerUse: ComputerUseWorkbenchBridge = {
  getSnapshot: () =>
    ipcRenderer.invoke("computer-use:snapshot") as Promise<ComputerUseSnapshotView>,
  setGroundingTier: (tier: GroundingTierIdView) =>
    ipcRenderer.invoke("computer-use:set-grounding-tier", tier) as Promise<ComputerUseMutationResult>,
  probeNativeHands: () =>
    ipcRenderer.invoke("computer-use:probe-native-hands") as Promise<ComputerUseSnapshotView>,
  runSelfTest: () =>
    ipcRenderer.invoke("computer-use:run-self-test") as Promise<ComputerUseMutationResult>,
};

const visionVpi: VisionVpiWorkbenchBridge = {
  getSnapshot: () =>
    ipcRenderer.invoke("vision-vpi:snapshot") as Promise<VisionVpiSnapshotView>,
  setWatching: (enabled: boolean) =>
    ipcRenderer.invoke("vision-vpi:set-watching", enabled) as Promise<VisionVpiActionResult>,
  pause: (reason?: string) =>
    ipcRenderer.invoke("vision-vpi:pause", reason) as Promise<VisionVpiActionResult>,
  clearTaint: () =>
    ipcRenderer.invoke("vision-vpi:clear-taint") as Promise<VisionVpiActionResult>,
  setGameMode: (active: boolean, gameName?: string) =>
    ipcRenderer.invoke("vision-vpi:set-game-mode", active, gameName) as Promise<VisionVpiActionResult>,
  runSelfTest: () =>
    ipcRenderer.invoke("vision-vpi:run-self-test") as Promise<VisionVpiActionResult>,
};

const credentials: HardwareAuthSdJwtWorkbenchBridge = {
  getSnapshot: () =>
    ipcRenderer.invoke("hardware-auth-sdjwt:snapshot") as Promise<HardwareAuthSdJwtSnapshotView>,
  probeHardware: () =>
    ipcRenderer.invoke("hardware-auth-sdjwt:probe-hardware") as Promise<HardwareAuthSdJwtActionResult>,
  beginRegistration: (request?: HardwareAuthBeginRegistrationRequest) =>
    ipcRenderer.invoke(
      "hardware-auth-sdjwt:begin-registration",
      request,
    ) as Promise<HardwareAuthSdJwtActionResult>,
  beginAssertion: (request?: HardwareAuthBeginAssertionRequest) =>
    ipcRenderer.invoke(
      "hardware-auth-sdjwt:begin-assertion",
      request,
    ) as Promise<HardwareAuthSdJwtActionResult>,
  runPackagedRegistration: (request?: { readonly label?: string; readonly platform?: string }) =>
    ipcRenderer.invoke(
      "hardware-auth-sdjwt:run-packaged-registration",
      request,
    ) as Promise<HardwareAuthSdJwtActionResult>,
  runPackagedAssertion: (request?: {
    readonly purpose?: "vault-unlock" | "approval-elevation" | "voice-elevation" | "sdjwt-holder-binding";
    readonly contextId?: string;
    readonly fallbackCredentialIdB64u?: string;
  }) =>
    ipcRenderer.invoke(
      "hardware-auth-sdjwt:run-packaged-assertion",
      request,
    ) as Promise<HardwareAuthSdJwtActionResult>,
  enrollAuthenticator: (request?: HardwareAuthEnrollRequest) =>
    ipcRenderer.invoke(
      "hardware-auth-sdjwt:enroll-authenticator",
      request,
    ) as Promise<HardwareAuthSdJwtActionResult>,
  revokeAuthenticator: (credentialIdB64u: string) =>
    ipcRenderer.invoke(
      "hardware-auth-sdjwt:revoke-authenticator",
      credentialIdB64u,
    ) as Promise<HardwareAuthSdJwtActionResult>,
  setHardwareLock: (required: boolean) =>
    ipcRenderer.invoke(
      "hardware-auth-sdjwt:set-hardware-lock",
      required,
    ) as Promise<HardwareAuthSdJwtActionResult>,
  verifyPresence: (request?: HardwareAuthVerifyPresenceRequest) =>
    ipcRenderer.invoke(
      "hardware-auth-sdjwt:verify-presence",
      request,
    ) as Promise<HardwareAuthSdJwtActionResult>,
  issueCredential: (request?: SdJwtIssueCredentialRequest) =>
    ipcRenderer.invoke(
      "hardware-auth-sdjwt:issue-credential",
      request,
    ) as Promise<HardwareAuthSdJwtActionResult>,
  previewDisclosure: (request: SdJwtPreviewDisclosureRequest) =>
    ipcRenderer.invoke(
      "hardware-auth-sdjwt:preview-disclosure",
      request,
    ) as Promise<HardwareAuthSdJwtActionResult>,
  presentCredential: (request: SdJwtPresentCredentialRequest) =>
    ipcRenderer.invoke(
      "hardware-auth-sdjwt:present-credential",
      request,
    ) as Promise<HardwareAuthSdJwtActionResult>,
  verifyPresentation: (request: SdJwtVerifyPresentationRequest) =>
    ipcRenderer.invoke(
      "hardware-auth-sdjwt:verify-presentation",
      request,
    ) as Promise<HardwareAuthSdJwtActionResult>,
  deleteCredential: (credentialId: string) =>
    ipcRenderer.invoke(
      "hardware-auth-sdjwt:delete-credential",
      credentialId,
    ) as Promise<HardwareAuthSdJwtActionResult>,
  runSelfTest: () =>
    ipcRenderer.invoke("hardware-auth-sdjwt:run-self-test") as Promise<HardwareAuthSdJwtActionResult>,
};

const homeCluster: HomeClusterWorkbenchBridge = {
  getSnapshot: () => ipcRenderer.invoke("home-cluster:snapshot") as Promise<HomeClusterSnapshotView>,
  addPeer: (request: HomeClusterAddPeerRequest) =>
    ipcRenderer.invoke("home-cluster:add-peer", request) as Promise<HomeClusterActionResult>,
  removePeer: (peerId: string) =>
    ipcRenderer.invoke("home-cluster:remove-peer", peerId) as Promise<HomeClusterActionResult>,
  probePeer: (peerId: string) =>
    ipcRenderer.invoke("home-cluster:probe-peer", peerId) as Promise<HomeClusterActionResult>,
  probeLocalGpu: () =>
    ipcRenderer.invoke("home-cluster:probe-local-gpu") as Promise<HomeClusterActionResult>,
  probeTb5Host: () =>
    ipcRenderer.invoke("home-cluster:probe-tb5-host") as Promise<HomeClusterActionResult>,
  recordThermalEvent: (nodeId: string) =>
    ipcRenderer.invoke("home-cluster:record-thermal-event", nodeId) as Promise<HomeClusterActionResult>,
  resetCircuit: (nodeId: string) =>
    ipcRenderer.invoke("home-cluster:reset-circuit", nodeId) as Promise<HomeClusterActionResult>,
  registerByoEndpoint: (request: HomeClusterByoEndpointRequest) =>
    ipcRenderer.invoke("home-cluster:register-byo-endpoint", request) as Promise<HomeClusterActionResult>,
  runSelfTest: () => ipcRenderer.invoke("home-cluster:run-self-test") as Promise<HomeClusterActionResult>,
};

const durableHtn: DurableHtnWorkbenchBridge = {
  getSnapshot: () => ipcRenderer.invoke("durable-htn:snapshot") as Promise<DurableHtnSnapshotView>,
  createMission: (request?: DurableHtnCreateMissionRequest) =>
    ipcRenderer.invoke("durable-htn:create-mission", request) as Promise<DurableHtnActionResult>,
  stepMission: (missionId: string) =>
    ipcRenderer.invoke("durable-htn:step-mission", missionId) as Promise<DurableHtnActionResult>,
  resolveApproval: (request: DurableHtnResolveApprovalRequest) =>
    ipcRenderer.invoke("durable-htn:resolve-approval", request) as Promise<DurableHtnActionResult>,
  reconcileMission: (missionId: string) =>
    ipcRenderer.invoke("durable-htn:reconcile-mission", missionId) as Promise<DurableHtnActionResult>,
  runLookaheadPreview: (request?: DurableHtnLookaheadPreviewRequest) =>
    ipcRenderer.invoke("durable-htn:run-lookahead-preview", request) as Promise<DurableHtnActionResult>,
  recordLookaheadOutcome: (request: DurableHtnRecordOutcomeRequest) =>
    ipcRenderer.invoke("durable-htn:record-lookahead-outcome", request) as Promise<DurableHtnActionResult>,
  resetLookaheadCalibration: () =>
    ipcRenderer.invoke("durable-htn:reset-lookahead-calibration") as Promise<DurableHtnActionResult>,
  runChaosSelfTest: () =>
    ipcRenderer.invoke("durable-htn:run-chaos-self-test") as Promise<DurableHtnActionResult>,
};

const whiteBoxProbes: WhiteBoxProbeWorkbenchBridge = {
  getSnapshot: () =>
    ipcRenderer.invoke("whitebox-probes:snapshot") as Promise<WhiteBoxProbeSnapshotView>,
  setMode: (mode: WhiteBoxProbeEscalationMode) =>
    ipcRenderer.invoke("whitebox-probes:set-mode", mode) as Promise<WhiteBoxProbeActionResult>,
  calibrate: (request?: WhiteBoxProbeCalibrateRequest) =>
    ipcRenderer.invoke("whitebox-probes:calibrate", request) as Promise<WhiteBoxProbeActionResult>,
  evaluate: (request?: WhiteBoxProbeEvaluateRequest) =>
    ipcRenderer.invoke("whitebox-probes:evaluate", request) as Promise<WhiteBoxProbeActionResult>,
  clearHistory: () =>
    ipcRenderer.invoke("whitebox-probes:clear-history") as Promise<WhiteBoxProbeActionResult>,
  runBenchmark: () =>
    ipcRenderer.invoke("whitebox-probes:bench") as Promise<WhiteBoxProbeActionResult>,
};

const vharness: VHarnessWorkbenchBridge = {
  getSnapshot: () => ipcRenderer.invoke("vharness:snapshot") as Promise<VHarnessSnapshotView>,
  probeKernel: () => ipcRenderer.invoke("vharness:probe-kernel") as Promise<VHarnessActionResult>,
  cancelActiveTurn: (reason?: string) =>
    ipcRenderer.invoke("vharness:cancel-active-turn", reason) as Promise<VHarnessActionResult>,
  runSelfTest: () => ipcRenderer.invoke("vharness:run-self-test") as Promise<VHarnessActionResult>,
};

const projectLoraDgm: ProjectLoraDgmWorkbenchBridge = {
  getSnapshot: () =>
    ipcRenderer.invoke("project-lora-dgm:snapshot") as Promise<ProjectLoraDgmSnapshotView>,
  registerAdapter: (params: ProjectLoraRegisterParams) =>
    ipcRenderer.invoke(
      "project-lora-dgm:register-adapter",
      params,
    ) as Promise<ProjectLoraDgmActionResult>,
  hotSwapAdapter: (params: ProjectLoraHotSwapParams) =>
    ipcRenderer.invoke(
      "project-lora-dgm:hot-swap-adapter",
      params,
    ) as Promise<ProjectLoraDgmActionResult>,
  forgetAdapter: (params: ProjectLoraForgetParams) =>
    ipcRenderer.invoke(
      "project-lora-dgm:forget-adapter",
      params,
    ) as Promise<ProjectLoraDgmActionResult>,
  runEvolutionCycle: () =>
    ipcRenderer.invoke("project-lora-dgm:run-evolution-cycle") as Promise<ProjectLoraDgmActionResult>,
  ratifyCandidate: (params: SkillDgmRatifyParams) =>
    ipcRenderer.invoke(
      "project-lora-dgm:ratify-candidate",
      params,
    ) as Promise<ProjectLoraDgmActionResult>,
  probeTamperRejection: () =>
    ipcRenderer.invoke(
      "project-lora-dgm:probe-tamper-rejection",
    ) as Promise<ProjectLoraDgmActionResult>,
};

const causalGround: CausalGroundWorkbenchBridge = {
  getSnapshot: () =>
    ipcRenderer.invoke("causal-ground:snapshot") as Promise<CausalGroundSnapshotView>,
  upsertEntry: (request: SharedGroundUpsertRequest) =>
    ipcRenderer.invoke("causal-ground:upsert-entry", request) as Promise<CausalGroundActionResult>,
  editEntry: (request: SharedGroundEditRequest) =>
    ipcRenderer.invoke("causal-ground:edit-entry", request) as Promise<CausalGroundActionResult>,
  deleteEntry: (id: string) =>
    ipcRenderer.invoke("causal-ground:delete-entry", id) as Promise<CausalGroundActionResult>,
  markFindingsSeen: (ids: readonly string[]) =>
    ipcRenderer.invoke("causal-ground:mark-seen", ids) as Promise<CausalGroundActionResult>,
  setAgencyMode: (mode: AgencyMode) =>
    ipcRenderer.invoke("causal-ground:set-agency-mode", mode) as Promise<CausalGroundActionResult>,
  recordAgencyOutcome: (request: AgencyOutcomeRecordRequest) =>
    ipcRenderer.invoke(
      "causal-ground:record-agency-outcome",
      request,
    ) as Promise<CausalGroundActionResult>,
  runSelfTest: () =>
    ipcRenderer.invoke("causal-ground:run-self-test") as Promise<CausalGroundActionResult>,
};

const sel4Edge: Sel4EdgeWorkbenchBridge = {
  getSnapshot: () => ipcRenderer.invoke("sel4-edge:snapshot") as Promise<Sel4EdgeSnapshotView>,
  probeSupervisor: () =>
    ipcRenderer.invoke("sel4-edge:probe-supervisor") as Promise<Sel4EdgeActionResult>,
  sendHeartbeat: () =>
    ipcRenderer.invoke("sel4-edge:send-heartbeat") as Promise<Sel4EdgeActionResult>,
  triggerPolicyHalt: (reason?: string) =>
    ipcRenderer.invoke("sel4-edge:trigger-policy-halt", reason) as Promise<Sel4EdgeActionResult>,
  clearPolicyHalt: (request: Sel4EdgeClearHaltRequest) =>
    ipcRenderer.invoke("sel4-edge:clear-policy-halt", request) as Promise<Sel4EdgeActionResult>,
  runSelfTest: () =>
    ipcRenderer.invoke("sel4-edge:run-self-test") as Promise<Sel4EdgeActionResult>,
};

const omniShadow: OmniShadowWorkbenchBridge = {
  getSnapshot: () =>
    ipcRenderer.invoke("omni-shadow:snapshot") as Promise<OmniShadowSnapshotView>,
  rollbackShadow: (reason?: string) =>
    ipcRenderer.invoke("omni-shadow:rollback-shadow", reason) as Promise<OmniShadowActionResult>,
  zeroizeState: (reason?: string) =>
    ipcRenderer.invoke("omni-shadow:zeroize-state", reason) as Promise<OmniShadowActionResult>,
  selectEngineProfile: (profile: OmniShadowEngineProfileId) =>
    ipcRenderer.invoke(
      "omni-shadow:select-engine-profile",
      profile,
    ) as Promise<OmniShadowActionResult>,
  runSelfTest: () =>
    ipcRenderer.invoke("omni-shadow:run-self-test") as Promise<OmniShadowActionResult>,
};

const roomTwin: RoomTwinWorkbenchBridge = {
  getSnapshot: () =>
    ipcRenderer.invoke("room-twin:snapshot") as Promise<RoomTwinSnapshotView>,
  configure: (request: RoomTwinConfigureRequest) =>
    ipcRenderer.invoke("room-twin:configure", request) as Promise<RoomTwinActionResult>,
  listObjects: (request?: RoomTwinListRequest) =>
    ipcRenderer.invoke("room-twin:list-objects", request ?? {}) as ReturnType<
      RoomTwinWorkbenchBridge["listObjects"]
    >,
  queryRecall: (query: string) =>
    ipcRenderer.invoke("room-twin:query-recall", query) as Promise<RoomTwinActionResult>,
  erase: (request: RoomTwinEraseRequest) =>
    ipcRenderer.invoke("room-twin:erase", request) as Promise<RoomTwinActionResult>,
  runDiagnostic: () =>
    ipcRenderer.invoke("room-twin:run-diagnostic") as Promise<RoomTwinActionResult>,
};

const roboticsSafety: RoboticsSafetyWorkbenchBridge = {
  getSnapshot: () =>
    ipcRenderer.invoke("robotics-safety:snapshot") as Promise<RoboticsSafetySnapshotView>,
  probeKernel: () =>
    ipcRenderer.invoke("robotics-safety:probe-kernel") as Promise<RoboticsSafetyActionResult>,
  updateWorkspaceBounds: (request: RoboticsUpdateBoundsRequest) =>
    ipcRenderer.invoke(
      "robotics-safety:update-workspace-bounds",
      request,
    ) as Promise<RoboticsSafetyActionResult>,
  configureSmolvla: (request: RoboticsConfigureSmolVlaRequest) =>
    ipcRenderer.invoke(
      "robotics-safety:configure-smolvla",
      request,
    ) as Promise<RoboticsSafetyActionResult>,
  runAdversarialSelfTest: () =>
    ipcRenderer.invoke(
      "robotics-safety:run-adversarial-self-test",
    ) as Promise<RoboticsSafetyActionResult>,
  triggerEstop: (reason?: string) =>
    ipcRenderer.invoke("robotics-safety:trigger-estop", reason) as Promise<RoboticsSafetyActionResult>,
  ownerReset: (request: RoboticsOwnerResetRequest) =>
    ipcRenderer.invoke("robotics-safety:owner-reset", request) as Promise<RoboticsSafetyActionResult>,
};

const workbench: WorkbenchBridge = {
  everyday,
  missionControl,
  studioTools,
  wave2,
  webMcp,
  projectGraph,
  a2aFleet,
  toolCatalog,
  subWorkerCow,
  computerUse,
  visionVpi,
  credentials,
  homeCluster,
  durableHtn,
  whiteBoxProbes,
  vharness,
  projectLoraDgm,
  causalGround,
  sel4Edge,
  omniShadow,
  roomTwin,
  roboticsSafety,
  onSelectTab: (cb: (tab: WorkbenchTab, opening: boolean) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, tab: string, opening?: boolean): void => {
      if (VALID_TABS.has(tab)) cb(tab as WorkbenchTab, opening === true);
    };
    ipcRenderer.on("workbench:select-tab", listener);
    return () => ipcRenderer.off("workbench:select-tab", listener);
  },
  onWorkChanged: (cb: () => void) => {
    const listener = (): void => cb();
    ipcRenderer.on("workbench:work-changed", listener);
    return () => ipcRenderer.off("workbench:work-changed", listener);
  },
  onRepairsChanged: (cb: () => void) => {
    const listener = (): void => cb();
    ipcRenderer.on("workbench:repairs-changed", listener);
    return () => ipcRenderer.off("workbench:repairs-changed", listener);
  },
};

contextBridge.exposeInMainWorld("workbench", workbench);
contextBridge.exposeInMainWorld("missionControl", missionControl);
contextBridge.exposeInMainWorld("studioTools", studioTools);
contextBridge.exposeInMainWorld("wave2Control", wave2);
contextBridge.exposeInMainWorld("webMcpControl", webMcp);
contextBridge.exposeInMainWorld("projectGraphControl", projectGraph);
contextBridge.exposeInMainWorld("a2aFleetControl", a2aFleet);
contextBridge.exposeInMainWorld("toolCatalogControl", toolCatalog);
contextBridge.exposeInMainWorld("subWorkerCowControl", subWorkerCow);
contextBridge.exposeInMainWorld("computerUseControl", computerUse);
contextBridge.exposeInMainWorld("visionVpiControl", visionVpi);
contextBridge.exposeInMainWorld("credentialsControl", credentials);
contextBridge.exposeInMainWorld("homeClusterControl", homeCluster);
contextBridge.exposeInMainWorld("durableHtnControl", durableHtn);
contextBridge.exposeInMainWorld("whiteBoxProbesControl", whiteBoxProbes);
contextBridge.exposeInMainWorld("vharnessControl", vharness);
contextBridge.exposeInMainWorld("projectLoraDgmControl", projectLoraDgm);
contextBridge.exposeInMainWorld("causalGroundControl", causalGround);
contextBridge.exposeInMainWorld("sel4EdgeControl", sel4Edge);
contextBridge.exposeInMainWorld("omniShadowControl", omniShadow);
contextBridge.exposeInMainWorld("roomTwinControl", roomTwin);
contextBridge.exposeInMainWorld("roboticsSafetyControl", roboticsSafety);
