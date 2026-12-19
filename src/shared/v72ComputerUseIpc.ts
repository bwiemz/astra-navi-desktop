/**
 * Browser-safe shared IPC contract for the Phase v7.2 Track 1 Workbench
 * *Computer Use & Grounding* inspector (`src/main/computerUseIpc.ts` ->
 * `src/preload/workbench.ts` -> `src/renderer/src/workbench/computerUsePanel.ts`).
 *
 * Strictly zero Node builtins so both `tsconfig.node.json` and `tsconfig.web.json` import cleanly.
 */

export const COMPUTER_USE_IPC_CHANNELS = {
  snapshot: "computer-use:snapshot",
  setGroundingTier: "computer-use:set-grounding-tier",
  probeNativeHands: "computer-use:probe-native-hands",
  runSelfTest: "computer-use:run-self-test",
} as const;

export type ComputerUseIpcChannel =
  (typeof COMPUTER_USE_IPC_CHANNELS)[keyof typeof COMPUTER_USE_IPC_CHANNELS];

export type GroundingTierIdView = "brain-mmproj-2pass" | "gta1-7b" | "ui-tars-1.5-7b";

export interface GroundingTierOptionView {
  id: GroundingTierIdView;
  label: string;
  spdxLicense: string;
  extraVramGb: number;
  defaultEnabled: boolean;
  description: string;
  modelRepo?: string;
  modelRevision?: string;
  ggufRepo?: string;
  ggufRevision?: string;
  installedOnDisk: boolean;
  active: boolean;
}

export interface NativeLinuxHandsStatusView {
  platform: string;
  selectedBackend: "native" | "python" | "non-linux";
  nativeBinaryAvailable: boolean;
  nativeBinaryPath: string | null;
  atspiDbusSupported: boolean;
  waylandEisSupported: boolean;
  waylandEisAvailable: boolean;
  uinputSupported: boolean;
  uinputWritable: boolean;
  hidBackend: string;
  summary: string;
}

export interface GroundingTelemetryRunView {
  at: string;
  modelUsed: string;
  coordinateSpace: string;
  twoPassUsed: boolean;
  confidence: number;
  latencyMs: number;
  scaleFactor: number;
}

export interface GroundingTelemetryView {
  maxPass1EdgePx: number;
  nativeDpiCropEdgePx: number;
  wideCropEdgePx: number;
  recentRunsCount: number;
  twoPassCropRunsCount: number;
  recentRuns: GroundingTelemetryRunView[];
}

export interface ActionTransactionCowRollbackView {
  backend: string;
  verifiedByteIdentical: boolean;
  filesRestored: number;
  filesRemoved: number;
  treeSha256: string;
}

export interface ActionTransactionReceiptView {
  id: string;
  at: string;
  actionName: string;
  tier: string;
  ok: boolean;
  attempts: number;
  actionExecuted?: boolean;
  executedClicks?: number;
  hidInjectionsExecuted: number;
  focusChangedAfterClick?: boolean;
  classification: string;
  replanAction: string;
  preActLatencyMs: number;
  postActLatencyMs: number;
  visualTaintLatched: boolean;
  requiresUserConfirmation: boolean;
  cowRollback?: ActionTransactionCowRollbackView;
  summary: string;
}

export interface ActionTransactionTelemetryView {
  preActBudgetMs: number;
  postActBudgetMs: number;
  totalTransactions: number;
  succeededCount: number;
  blockedPreActCount: number;
  unexpectedModalPauses: number;
  autoZoomRecoveries: number;
  boundsRequeryRecoveries: number;
  cowRollbacksTriggered: number;
  cowRollbacksVerifiedByteIdentical: number;
  bbonDisagreementsBlocked: number;
  p95PreActLatencyMs: number;
  p95PostActLatencyMs: number;
  recentReceipts: ActionTransactionReceiptView[];
}

export interface ComputerUseSnapshotView {
  activeGroundingTier: GroundingTierIdView;
  nativeVisionEnabled: boolean;
  groundingTiers: GroundingTierOptionView[];
  spdxHardBanCount: number;
  spdxHardBans: string[];
  nativeHands: NativeLinuxHandsStatusView;
  groundingTelemetry: GroundingTelemetryView;
  actionTransaction: ActionTransactionTelemetryView;
  lastUpdatedAtMs: number;
}

export interface ComputerUseMutationResult {
  ok: boolean;
  message: string;
  snapshot: ComputerUseSnapshotView;
}

export interface ComputerUseWorkbenchBridge {
  getSnapshot(): Promise<ComputerUseSnapshotView>;
  setGroundingTier(tier: GroundingTierIdView): Promise<ComputerUseMutationResult>;
  probeNativeHands(): Promise<ComputerUseSnapshotView>;
  runSelfTest(): Promise<ComputerUseMutationResult>;
}
