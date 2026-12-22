import type { WindowsVolumeFsInfo } from "../platform/winSandbox.ts";
import type { CommandResult } from "../shell.ts";
import type { ActionTrajectoryLogStore, ActionTrajectoryRecord, PredictiveWorldModelAdapter, WorldModelPrediction } from "../worldModelSeam.ts";

export type CowBackend = "btrfs" | "zfs" | "refs" | "copy";

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export type ExecFn = (
  program: string,
  args: readonly string[],
  options?: { cwd?: string; timeoutMs?: number },
) => Promise<ExecResult>;

export interface FixedCommandSpec {
  program: string;
  args: string[];
}

export interface ShellDryRunStep {
  title: string;
  command: string;
  allowFailure?: boolean;
  timeoutMs?: number;
}

export interface GuiDryRunStep {
  title: string;
  action: string;
  target?: string;
  value?: string;
}

export type DryRunPostCondition =
  | { kind: "exit_zero" }
  | { kind: "file_exists"; path: string }
  | { kind: "file_missing"; path: string }
  | { kind: "file_contains"; path: string; pattern: string }
  | { kind: "output_matches"; pattern: string };

export interface DryRunFileDiff {
  path: string;
  status: "added" | "removed" | "modified";
  added: number;
  removed: number;
  diff: string;
  binary: boolean;
}

export interface DryRunStepOutcome {
  index: number;
  title: string;
  command: string;
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  ok: boolean;
}

export interface DryRunPostConditionResult {
  condition: DryRunPostCondition;
  passed: boolean;
  detail: string;
}

export interface HeadlessKwinDryRunPlan {
  program: "kwin_wayland";
  args: string[];
  env: Record<string, string>;
  waylandSocket: string;
  cloneProfileDir: string;
}

export interface CausalDryRunResult {
  kind: "shell" | "gui";
  backend: CowBackend | "kwin-virtual";
  targetDir: string;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  steps: DryRunStepOutcome[];
  postConditions: DryRunPostConditionResult[];
  diffs: DryRunFileDiff[];
  summary: string;
  abortedReason?: string;
  kwinPlan?: HeadlessKwinDryRunPlan;
  /** H3 Seam 1: Secret-scrubbed `(preA11yDigest, actionAst, postDelta, reversible)` transition log. */
  trajectoryRecord?: ActionTrajectoryRecord;
  /** H3 Seam 1: Optional `PredictiveWorldModelAdapter` prediction evaluated prior to CoW execution. */
  worldModelPrediction?: WorldModelPrediction;
}

export interface ShellDryRunRequest {
  targetDir: string;
  steps: readonly ShellDryRunStep[];
  postConditions?: readonly DryRunPostCondition[];
  defaultTimeoutMs?: number;
  /** When true, enforces static containment/egress validation and requires verified Linux `bwrap` isolation (no unsandboxed host fallback). */
  isolatedOnly?: boolean;
}

export interface GuiDryRunRequest {
  appCommand: readonly string[];
  profileDir?: string;
  waylandSocket?: string;
  steps: readonly GuiDryRunStep[];
  postConditions?: readonly DryRunPostCondition[];
  width?: number;
  height?: number;
}

export interface CausalDryRunnerDeps {
  exec?: ExecFn;
  runShell?: (
    command: string,
    options: { cwd: string; timeoutMs: number; signal?: AbortSignal },
  ) => Promise<CommandResult>;
  runGuiStep?: (
    step: GuiDryRunStep,
    context: { profileDir: string; plan: HeadlessKwinDryRunPlan },
  ) => Promise<{ ok: boolean; output: string }>;
  /** H3 Seam 1: Optional predictive world-model adapter queried before CoW dry-run execution (defaults to `DeterministicCoWWorldModelAdapter`). */
  worldModelAdapter?: PredictiveWorldModelAdapter;
  /** H3 Seam 1: Optional durable secret-scrubbed trajectory store persisted via `writeFileDurably`. */
  trajectoryLog?: ActionTrajectoryLogStore;
  /** H3 Seam 1: Optional file path used to auto-create an `ActionTrajectoryLogStore` when `trajectoryLog` is omitted. */
  trajectoryLogPath?: string;
  home?: string;
  privateDirs?: readonly string[];
  maxFiles?: number;
  maxFileBytes?: number;
  now?: () => Date;
  /** Optional platform override for cross-OS CoW backend testing (`win32` / `linux` / `darwin`). */
  platform?: NodeJS.Platform;
  /** Optional base folder for ephemeral dry-run clones (defaults to `os.tmpdir()`). */
  tempRoot?: string;
  /** Optional probe override returning whether rootless `bwrap --unshare-all --unshare-net` is available. */
  probeBwrap?: () => Promise<boolean>;
  /** Optional runner override for executing `bwrap` argv inside dry-run isolation. */
  runBwrap?: (
    args: readonly string[],
    options: { cwd: string; timeoutMs: number; signal?: AbortSignal },
  ) => Promise<CommandResult>;
}

export interface CowBackendDetection {
  backend: CowBackend;
  source?: string;
  isDevDrive?: boolean;
  windowsVolume?: WindowsVolumeFsInfo;
}

export type TransactionalCowBackend = "git_worktree" | "btrfs" | "apfs" | "vss" | "copy";

export interface DirectoryTreeManifest {
  readonly rootDir: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly files: Readonly<Record<string, string>>;
  readonly symlinks?: Readonly<Record<string, string>>;
  readonly treeSha256: string;
}

export interface TransactionalCowCheckpoint {
  readonly id: string;
  readonly createdAt: string;
  readonly workspaceDir: string;
  readonly backend: TransactionalCowBackend;
  readonly snapshotDir: string;
  readonly tempRoot: string;
  readonly preManifest: DirectoryTreeManifest;
}

export interface TransactionalCowRollbackReceipt {
  readonly checkpointId: string;
  readonly rolledBackAt: string;
  readonly workspaceDir: string;
  readonly backend: TransactionalCowBackend;
  readonly verifiedByteIdentical: boolean;
  readonly preTreeSha256: string;
  readonly postTreeSha256: string;
  readonly filesRestored: number;
  readonly filesRemoved: number;
  readonly durationMs: number;
  readonly summary: string;
}
