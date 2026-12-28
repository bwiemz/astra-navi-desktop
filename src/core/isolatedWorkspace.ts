import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type {
  AgentWorkspaceProbeStatus,
  IsolatedWorkspaceSummaryView,
} from "../shared/windowsAgentPlatform.ts";
import {
  MacOsWorkspaceDriver,
  WindowsWorkspaceDriver,
} from "./isolatedWorkspace/desktopDrivers.ts";
import {
  buildIsolatedInputPythonScript as buildIsolatedInputPythonScriptImpl,
  mapBrowserKeyToX11Keysym as mapBrowserKeyToX11KeysymImpl,
} from "./isolatedWorkspace/inputAndX11.ts";
import { LinuxVirtualDisplayDriver } from "./isolatedWorkspace/linuxDriver.ts";
import { validateWorkspaceMounts } from "./isolatedWorkspace/mountValidation.ts";
import {
  WorkspaceProgramError,
  assertValidAppCommand,
  buildWorkspaceSandboxArgs as buildWorkspaceSandboxArgsImpl,
  validateContainerPath as validateContainerPathImpl,
} from "./isolatedWorkspace/sandboxAndProcess.ts";
import type {
  CreateWorkspaceOptions,
  InternalWorkspaceEntry,
  IsolatedWorkspaceInfo,
  IsolatedWorkspaceManagerOptions,
  WorkspaceControl,
  WorkspaceControlListener,
  WorkspaceDriver,
  WorkspaceDriverHandle,
  WorkspaceFrame,
  WorkspaceInputEvent,
  WorkspaceMountSpec,
  WorkspaceSandboxOptions,
} from "./isolatedWorkspace/types.ts";
import {
  MissionWorktreeManager,
  type CreateMissionWorktreeOptions,
  type IssuePcOnlyMergeApprovalOptions,
  type MissionWorktreeInfo,
  type PcOnlyMergeApprovalToken,
  type WorktreeCleanupOptions,
  type WorktreeCleanupResult,
  type WorktreeDiffPreview,
  type WorktreeMergeRequest,
  type WorktreeMergeResult,
} from "./missionWorktree.ts";
import {
  WindowsAgentWorkspaceDriver,
  WindowsConstrainedWorkspaceDriver,
} from "./windowsAgentPlatform/agentWorkspace.ts";
import {
  WorkspaceUnavailableError,
  checkWorkspaceBackend,
  createWorkspaceHostProbe,
  describeCrossOsWorkspaceSummary,
  describeWorkspaceAvailability,
  describeWorkspaceBackendCapability,
  isSelectableWorkspaceBackend,
  type SelectableWorkspaceBackend,
  type WorkspaceAvailability,
  type WorkspaceHostProbe,
} from "./workspaceBackendSelect.ts";
import type { StopAnswer, WorkerState } from "./worktreeWorkers.ts";

export {
  MissionWorktreeManager,
  validateGitRefName,
  validateMissionWorktreeId,
  type CreateMissionWorktreeOptions,
  type GitExecRunner,
  type IssuePcOnlyMergeApprovalOptions,
  type MissionWorktreeInfo,
  type MissionWorktreeManagerOptions,
  type PcOnlyMergeApprovalToken,
  type WorktreeCleanupOptions,
  type WorktreeCleanupResult,
  type WorktreeDiffPreview,
  type WorktreeMergeBlockReason,
  type WorktreeMergeRequest,
  type WorktreeMergeResult,
} from "./missionWorktree.ts";

export {
  DEFAULT_WORKSPACE_BACKENDS,
  SELECTABLE_WORKSPACE_BACKENDS,
  TEST_DOUBLE_WORKSPACE_BACKEND,
  WorkspaceUnavailableError,
  type SelectableWorkspaceBackend,
  type WorkspaceAvailability,
  type WorkspaceBackend,
  type WorkspaceHostProbe,
} from "./workspaceBackendSelect.ts";

export type {
  CreateWorkspaceOptions,
  IsolatedWorkspaceInfo,
  IsolatedWorkspaceManagerOptions,
  WorkspaceControl,
  WorkspaceControlListener,
  WorkspaceDriver,
  WorkspaceDriverHandle,
  WorkspaceFrame,
  WorkspaceInputEvent,
  WorkspaceMountSpec,
  WorkspaceSandboxOptions,
  WorkspaceState,
  WorkspaceStatus,
} from "./isolatedWorkspace/types.ts";

export {
  LinuxVirtualDisplayDriver,
  MacOsWorkspaceDriver,
  WindowsWorkspaceDriver,
  WorkspaceProgramError,
};

export const WORKSPACE_INPUT_KINDS = [
  "pointer_move",
  "pointer_click",
  "pointer_down",
  "pointer_up",
  "scroll",
  "key",
  "type",
] as const;

export const WorkspaceInputEventSchema = z.object({
  kind: z.enum(WORKSPACE_INPUT_KINDS),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  button: z.enum(["left", "right", "middle"]).optional(),
  clicks: z.number().int().min(1).max(5).optional(),
  deltaY: z.number().finite().optional(),
  key: z.string().min(1).max(128).optional(),
  keys: z.array(z.string().min(1).max(128)).max(16).optional(),
  text: z.string().max(4096).optional(),
  source: z.enum(["user", "agent"]).optional(),
});

export const WorkspaceMountSpecSchema = z.object({
  hostPath: z.string().min(1),
  containerPath: z.string().min(1).optional(),
  readOnly: z.boolean().optional(),
});

const WORKSPACE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;

function clampDimension(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function validateContainerPath(raw: string): string {
  return validateContainerPathImpl(raw);
}

export function mapBrowserKeyToX11Keysym(key: string): { keysym: string; shift: boolean } {
  return mapBrowserKeyToX11KeysymImpl(key);
}

/**
 * A python3 script that sends one input event to the X display named by DISPLAY, through the
 * XTEST extension. Every X call has its argument types declared: without them ctypes passes the
 * display pointer as a 32-bit int and the script crashes before anything is sent. It resolves
 * every key before pressing any, and exits with a reason, having typed nothing, when the
 * display's keyboard has no key for one of them.
 */
export function buildIsolatedInputPythonScript(
  event: WorkspaceInputEvent,
  width: number,
  height: number,
): string {
  return buildIsolatedInputPythonScriptImpl(event, width, height);
}

/**
 * The bubblewrap arguments a program started by a workspace runs under: no network, its own
 * process, IPC and user namespaces, the system folders read-only, the granted mounts, /work as
 * home and a clean environment. With `xDisplay` it also gets the socket and the cookie of that
 * one display, and of no other: the user's own display is not in the sandbox.
 */
export function buildWorkspaceSandboxArgs(options: WorkspaceSandboxOptions): string[] {
  return buildWorkspaceSandboxArgsImpl(options);
}

export class IsolatedWorkspaceManager {
  private readonly runtimeDir: string;
  private readonly workspaceDir: string;
  private readonly dataDir?: string;
  private readonly homeDir: string;
  private readonly defaultBackend?: SelectableWorkspaceBackend;
  private readonly explicitDriver?: WorkspaceDriver;
  private readonly hostProbe: WorkspaceHostProbe;
  private readonly driverFactory?: (backend: SelectableWorkspaceBackend) => WorkspaceDriver;
  private readonly execRunner?: IsolatedWorkspaceManagerOptions["execRunner"];
  private readonly preservePendingWorktreesOnDispose: boolean;
  private readonly now: () => Date;
  private readonly workspaces = new Map<string, InternalWorkspaceEntry>();
  private readonly pendingCreates = new Map<string, Promise<IsolatedWorkspaceInfo>>();
  private readonly controlListeners = new Set<WorkspaceControlListener>();
  private readonly gitWorktrees: MissionWorktreeManager;
  private disposed = false;

  constructor(options: IsolatedWorkspaceManagerOptions) {
    // Checked at run time too: the tests and the contract probes reach this without types.
    const runtimeDir: unknown = (options as { runtimeDir?: unknown } | undefined)?.runtimeDir;
    if (typeof runtimeDir !== "string" || !isAbsolute(runtimeDir)) {
      throw new Error(
        "IsolatedWorkspaceManager needs runtimeDir, an absolute path: where workspaces keep their folders is the caller's decision.",
      );
    }
    if (
      options.defaultBackend !== undefined &&
      !isSelectableWorkspaceBackend(options.defaultBackend)
    ) {
      throw new Error(
        `Unknown or unavailable isolated workspace backend "${String(options.defaultBackend)}".`,
      );
    }
    this.runtimeDir = runtimeDir;
    this.workspaceDir = options.workspaceDir ?? process.cwd();
    this.dataDir = options.dataDir;
    this.homeDir = options.homeDir ?? homedir();
    this.defaultBackend = options.defaultBackend;
    this.explicitDriver = options.driver;
    this.hostProbe = options.hostProbe ?? createWorkspaceHostProbe();
    this.driverFactory = options.driverFactory;
    this.execRunner = options.execRunner;
    this.preservePendingWorktreesOnDispose = options.preservePendingWorktreesOnDispose === true;
    this.now = options.now ?? (() => new Date());
    const worktreesRuntimeDir = options.worktreesDir ?? this.runtimeDir;
    if (typeof worktreesRuntimeDir !== "string" || !isAbsolute(worktreesRuntimeDir)) {
      throw new Error(
        "IsolatedWorkspaceManager worktreesDir must be an absolute path outside the repository.",
      );
    }
    this.gitWorktrees = new MissionWorktreeManager({
      runtimeDir: worktreesRuntimeDir,
      ...(this.dataDir ? { dataDir: this.dataDir } : {}),
      homeDir: this.homeDir,
      now: this.now,
      ...(options.gitExec ? { gitExec: options.gitExec } : {}),
      ...(options.worktreeNotes ? { notes: options.worktreeNotes } : {}),
      ...(options.worktreeApprovalSecret ? { approvalSecret: options.worktreeApprovalSecret } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
    });
  }

  onControlChange(listener: WorkspaceControlListener): () => void {
    this.controlListeners.add(listener);
    return () => {
      this.controlListeners.delete(listener);
    };
  }

  private emitControlChange(info: IsolatedWorkspaceInfo): void {
    for (const listener of this.controlListeners) {
      try {
        listener({
          workspaceId: info.id,
          state: info.state,
          control: info.control,
          status: info.status,
        });
      } catch {
        // listener errors must not break state transitions
      }
    }
  }

  private async validateMounts(
    mounts: readonly (string | WorkspaceMountSpec)[] | undefined,
  ): Promise<{ hostPath: string; containerPath: string; readOnly: boolean }[]> {
    return validateWorkspaceMounts(mounts, {
      runtimeDir: this.runtimeDir,
      workspaceDir: this.workspaceDir,
      ...(this.dataDir !== undefined ? { dataDir: this.dataDir } : {}),
      homeDir: this.homeDir,
    });
  }

  private driverFor(backend: SelectableWorkspaceBackend): WorkspaceDriver {
    if (this.driverFactory) return this.driverFactory(backend);
    switch (backend) {
      case "kwin-xwayland":
      case "kwin-wayland":
      case "xvfb":
      case "bwrap-headless":
        return new LinuxVirtualDisplayDriver({
          backend,
          ...(this.execRunner ? { execRunner: this.execRunner } : {}),
          now: this.now,
        });
      case "windows-agent-workspace":
        return new WindowsAgentWorkspaceDriver({
          ...(this.execRunner ? { execRunner: this.execRunner } : {}),
          platform: this.hostProbe.platform,
        });
      case "windows-constrained":
        return new WindowsConstrainedWorkspaceDriver({
          ...(this.execRunner ? { execRunner: this.execRunner } : {}),
          platform: this.hostProbe.platform,
        });
      case "win-desktop":
      case "win-sandbox":
        return new WindowsWorkspaceDriver({
          backend,
          ...(this.execRunner ? { execRunner: this.execRunner } : {}),
        });
      case "macos-sandbox":
        return new MacOsWorkspaceDriver({
          ...(this.execRunner ? { execRunner: this.execRunner } : {}),
        });
    }
  }

  /**
   * Whether a workspace can be had here without naming a backend, which backend it would be,
   * and if not, why and what to install. Asks the host now; starts nothing.
   */
  async availability(): Promise<WorkspaceAvailability> {
    return describeWorkspaceAvailability(this.hostProbe);
  }

  /** Honest cross-OS capability and isolation summary for UI, RPC, and diagnostics. */
  async crossOsBackendsSummary(
    agentWorkspaceProbe?: AgentWorkspaceProbeStatus | null,
  ): Promise<IsolatedWorkspaceSummaryView> {
    return describeCrossOsWorkspaceSummary(this.hostProbe, agentWorkspaceProbe);
  }

  /**
   * Starts the workspace on the backend that was asked for. With none asked for, on the first
   * real backend the host can run that does start. There is no stand-in at the end of that
   * list: when nothing real starts, this throws and no workspace exists.
   */
  private async startOnBackend(
    backendRaw: string | undefined,
    config: Parameters<WorkspaceDriver["start"]>[0],
  ): Promise<WorkspaceDriverHandle> {
    if (
      this.explicitDriver &&
      (backendRaw === undefined || backendRaw === this.explicitDriver.backend)
    ) {
      return this.explicitDriver.start(config);
    }
    if (backendRaw !== undefined && !isSelectableWorkspaceBackend(backendRaw)) {
      throw new Error(
        `Unknown or unavailable isolated workspace backend "${backendRaw}". Refusing fallback to host display.`,
      );
    }
    const named = backendRaw ?? this.defaultBackend;
    if (named !== undefined) {
      // Asked of the host first, so the refusal says what the backend needs. Not when a test
      // has put its own runner or drivers in place of the host's programs.
      if (this.execRunner === undefined && this.driverFactory === undefined) {
        const check = await checkWorkspaceBackend(named, this.hostProbe);
        if (!check.usable) {
          throw new Error(
            `The isolated workspace backend "${named}" is not available on this system: ${check.reason}.`,
          );
        }
      }
      return this.driverFor(named).start(config);
    }

    // A program that could never be started is refused once, here, not once per backend.
    if (config.appCommand !== undefined || config.appArgs !== undefined) {
      assertValidAppCommand("an isolated", config.appCommand, config.appArgs);
    }
    const availability = await describeWorkspaceAvailability(this.hostProbe);
    const failures: { backend: SelectableWorkspaceBackend; error: string }[] = [];
    for (const backend of availability.candidates) {
      if (this.disposed) {
        throw new Error("IsolatedWorkspaceManager is disposed.");
      }
      try {
        return await this.driverFor(backend).start(config);
      } catch (error) {
        // The display was not the trouble: the next backend would only run the program again.
        if (error instanceof WorkspaceProgramError) throw error;
        failures.push({
          backend,
          error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        });
      }
    }
    throw new WorkspaceUnavailableError(availability, failures);
  }

  async create(options: CreateWorkspaceOptions = {}): Promise<IsolatedWorkspaceInfo> {
    if (this.disposed) {
      throw new Error("IsolatedWorkspaceManager is disposed.");
    }
    const id = options.id?.trim() || `ws-${randomUUID().slice(0, 8)}`;
    if (!WORKSPACE_ID_RE.test(id)) {
      throw new Error(`Invalid workspace id "${id}".`);
    }
    const existing = this.workspaces.get(id);
    if (existing && existing.info.state !== "stopped") {
      throw new Error(`Workspace "${id}" already exists.`);
    }
    if (this.pendingCreates.has(id)) {
      throw new Error(`Workspace "${id}" creation is already in progress.`);
    }

    const createPromise = (async (): Promise<IsolatedWorkspaceInfo> => {
      const name = (options.name ?? id).replace(/\s+/g, " ").trim().slice(0, 100) || id;
      const width = clampDimension(options.width, 1280, 320, 3840);
      const height = clampDimension(options.height, 720, 240, 2160);
      const mounts = await this.validateMounts(options.mounts);
      if (this.disposed) {
        throw new Error("IsolatedWorkspaceManager is disposed.");
      }
      await mkdir(this.runtimeDir, { recursive: true, mode: 0o700 });
      const handle = await this.startOnBackend(options.backend, {
        id,
        name,
        width,
        height,
        runtimeDir: this.runtimeDir,
        mounts,
        ...(options.appCommand ? { appCommand: options.appCommand } : {}),
        ...(options.appArgs ? { appArgs: options.appArgs } : {}),
      });
      if (this.disposed) {
        await handle.stop().catch(() => undefined);
        throw new Error("IsolatedWorkspaceManager is disposed.");
      }

      const ts = this.now().toISOString();
      const cap = describeWorkspaceBackendCapability(handle.backend, true);
      const info: IsolatedWorkspaceInfo = {
        id,
        name,
        backend: handle.backend,
        isolationLevel: cap.isolationLevel,
        isolationNote: `${cap.summary} ${cap.honestLimitation}`,
        status: "ready",
        state: "running_isolated",
        control: "agent_control",
        ...(handle.display ? { display: handle.display } : {}),
        ...(handle.waylandDisplay ? { waylandDisplay: handle.waylandDisplay } : {}),
        ...(handle.atSpiBusAddress ? { atSpiBusAddress: handle.atSpiBusAddress } : {}),
        ...(handle.socketDir ? { socketDir: handle.socketDir } : {}),
        profileDir: handle.profileDir,
        width,
        height,
        mounts,
        env: { ...handle.env, AI_CHAN_NO_VIRTUAL_INPUT: "1" },
        createdAt: ts,
        updatedAt: ts,
      };
      this.workspaces.set(id, { info, handle });
      this.emitControlChange(info);
      return structuredClone(info);
    })();

    this.pendingCreates.set(id, createPromise);
    try {
      return await createPromise;
    } finally {
      this.pendingCreates.delete(id);
    }
  }

  getControlSync(id: string): WorkspaceControl | undefined {
    return this.workspaces.get(id)?.info.control;
  }

  async list(options: { includeStopped?: boolean } = {}): Promise<IsolatedWorkspaceInfo[]> {
    return this.listSync(options);
  }

  listSync(options: { includeStopped?: boolean } = {}): IsolatedWorkspaceInfo[] {
    const out: IsolatedWorkspaceInfo[] = [];
    for (const entry of this.workspaces.values()) {
      if (!options.includeStopped && entry.info.state === "stopped") continue;
      out.push(structuredClone(entry.info));
    }
    return out;
  }

  async get(id: string): Promise<IsolatedWorkspaceInfo | undefined> {
    const entry = this.workspaces.get(id);
    return entry ? structuredClone(entry.info) : undefined;
  }

  private requireActiveEntry(id: string): InternalWorkspaceEntry {
    const entry = this.workspaces.get(id);
    if (!entry) {
      throw new Error(`Unknown isolated workspace "${id}".`);
    }
    if (entry.info.state === "stopped") {
      throw new Error(`Isolated workspace "${id}" is already stopped.`);
    }
    return entry;
  }

  async watch(id: string): Promise<IsolatedWorkspaceInfo> {
    const entry = this.requireActiveEntry(id);
    if (entry.info.state === "user_takeover") {
      throw new Error(
        `Workspace "${id}" is in user_takeover state; call handback() before returning to watch().`,
      );
    }
    entry.info.state = "user_watching";
    entry.info.status = "running";
    entry.info.control = "agent_control";
    entry.info.updatedAt = this.now().toISOString();
    this.emitControlChange(entry.info);
    return structuredClone(entry.info);
  }

  async takeover(id: string): Promise<IsolatedWorkspaceInfo> {
    const entry = this.requireActiveEntry(id);
    if (entry.info.state === "user_takeover" || entry.info.control === "user_control") {
      throw new Error(`Workspace "${id}" is already in user_takeover / user_control state.`);
    }
    entry.info.state = "user_takeover";
    entry.info.control = "user_control";
    entry.info.status = "running";
    entry.info.updatedAt = this.now().toISOString();
    this.emitControlChange(entry.info);
    return structuredClone(entry.info);
  }

  async handback(id: string): Promise<IsolatedWorkspaceInfo> {
    const entry = this.requireActiveEntry(id);
    if (entry.info.state !== "user_takeover" || entry.info.control !== "user_control") {
      throw new Error(
        `Workspace "${id}" cannot handback from state "${entry.info.state}" (must be in user_takeover).`,
      );
    }
    entry.info.state = "handed_back";
    entry.info.control = "agent_control";
    entry.info.status = "ready";
    entry.info.updatedAt = this.now().toISOString();
    this.emitControlChange(entry.info);
    return structuredClone(entry.info);
  }

  async captureFrame(id: string): Promise<WorkspaceFrame> {
    const entry = this.requireActiveEntry(id);
    const frame = await entry.handle.captureFrame();
    entry.lastFrame = frame;
    return { ...frame };
  }

  async sendInput(id: string, event: WorkspaceInputEvent): Promise<void> {
    const entry = this.requireActiveEntry(id);
    const validated = WorkspaceInputEventSchema.parse(event);
    const source = validated.source ?? "user";
    if (source === "user" && entry.info.control !== "user_control") {
      throw new Error(
        `User input rejected for workspace "${id}": call takeover() to acquire user_control first.`,
      );
    }
    if (source === "agent" && entry.info.control !== "agent_control") {
      throw new Error(
        `Agent input rejected for workspace "${id}": workspace is currently under user_control.`,
      );
    }
    await entry.handle.sendInput(validated);
  }

  async stop(id: string): Promise<IsolatedWorkspaceInfo> {
    const entry = this.workspaces.get(id);
    if (!entry) {
      throw new Error(`Unknown isolated workspace "${id}".`);
    }
    if (entry.info.state !== "stopped") {
      await entry.handle.stop().catch(() => undefined);
      entry.info.state = "stopped";
      entry.info.status = "stopped";
      entry.info.control = "none";
      entry.info.updatedAt = this.now().toISOString();
      this.emitControlChange(entry.info);
    }
    return structuredClone(entry.info);
  }

  // ---------- SA-7a Isolated Git Worktrees for Missions 2.0 ----------

  /**
   * Creates an isolated git worktree (`git worktree add -b astra/mission-<id> <path> <baseRef>`)
   * strictly via `execFile("git", ...)` outside the repository source tree.
   */
  async createWorktree(options: CreateMissionWorktreeOptions): Promise<MissionWorktreeInfo> {
    if (this.disposed) {
      throw new Error("IsolatedWorkspaceManager is disposed.");
    }
    return this.gitWorktrees.createWorktree(options);
  }

  getWorktree(missionId: string): MissionWorktreeInfo | undefined {
    return this.gitWorktrees.getWorktree(missionId);
  }

  listWorktrees(options: { includeCleaned?: boolean } = {}): MissionWorktreeInfo[] {
    return this.gitWorktrees.listWorktrees(options);
  }

  /** Re-registers a persisted active worktree after restart when its directory still exists. */
  async restoreWorktree(
    info: Omit<MissionWorktreeInfo, "baseCommit"> & { baseCommit?: string },
  ): Promise<boolean> {
    if (this.disposed) return false;
    return this.gitWorktrees.restoreWorktree(info);
  }

  /** Discovers orphaned `astra/mission-*` worktrees left on disk after a crash. */
  async discoverOrphanedWorktrees(): Promise<MissionWorktreeInfo[]> {
    if (this.disposed) return [];
    return this.gitWorktrees.discoverOrphanedWorktrees();
  }

  /** Inspects diffstat + unified diff preview for an active mission worktree. */
  async inspectWorktreeDiff(missionId: string): Promise<WorktreeDiffPreview> {
    return this.gitWorktrees.inspectWorktreeDiff(missionId);
  }

  /** Mints a single-use, diff-bound `pcOnly` local-console owner approval token for merging. */
  async issuePcOnlyMergeApproval(
    missionId: string,
    options: IssuePcOnlyMergeApprovalOptions,
  ): Promise<PcOnlyMergeApprovalToken> {
    if (this.disposed) {
      throw new Error("IsolatedWorkspaceManager is disposed.");
    }
    return this.gitWorktrees.issuePcOnlyMergeApproval(missionId, options);
  }

  /**
   * Merges an isolated mission worktree into its base branch ONLY with a valid `pcOnly`
   * local-console approval token; blocked on `away`, `remote`, `handsOff`, or any taint.
   */
  async mergeWorktreeIntoBase(
    missionId: string,
    request: WorktreeMergeRequest = {},
  ): Promise<WorktreeMergeResult> {
    if (this.disposed) {
      return {
        ok: false,
        merged: false,
        missionId,
        blockedBy: "not_active",
        reason: "IsolatedWorkspaceManager is disposed.",
      };
    }
    return this.gitWorktrees.mergeWorktreeIntoBase(missionId, request);
  }

  /** Removes a mission worktree (`git worktree remove --force`) and deletes its temp branch. */
  async cleanupWorktree(
    missionId: string,
    options: WorktreeCleanupOptions = {},
  ): Promise<WorktreeCleanupResult> {
    return this.gitWorktrees.cleanupWorktree(missionId, options);
  }

  /** Notes the owner's word that the programs he was shown, which his project's git names, are his. */
  async acceptProjectPrograms(
    missionId: string,
    shown: Parameters<MissionWorktreeManager["acceptProjectPrograms"]>[1],
  ): Promise<boolean> {
    return !this.disposed && this.gitWorktrees.acceptProjectPrograms(missionId, shown);
  }

  /** The programs that he may be asked about, also when the copy itself can't be looked at. */
  async programsInQuestion(
    missionId: string,
  ): ReturnType<MissionWorktreeManager["programsInQuestion"]> {
    return this.gitWorktrees.programsInQuestion(missionId);
  }

  /** Notes which process writes in a mission's worktree, for `leftoverWorkerState` after a crash. */
  async noteWorker(missionId: string, pid: number): Promise<void> {
    return this.gitWorktrees.noteWorker(missionId, pid);
  }

  async workerCommandEnded(missionId: string): Promise<void> {
    return this.gitWorktrees.workerCommandEnded(missionId);
  }

  /** Whether anything of a worker whose command no longer runs here is still at it. */
  async leftoverWorkerState(missionId: string): Promise<WorkerState> {
    return this.gitWorktrees.leftoverWorkerState(missionId);
  }

  /** Leaves the worker of another run of the app that is still open, unless it is `always`. */
  async stopLeftoverWorker(missionId: string, always = false): Promise<StopAnswer> {
    return this.gitWorktrees.stopLeftoverWorker(missionId, always);
  }

  /** Deletes all mission worktrees with the work in them. Not for "Hands off", which keeps them. */
  async cleanupAllWorktrees(reason = "discard-all"): Promise<WorktreeCleanupResult[]> {
    return this.gitWorktrees.cleanupAllWorktrees(reason);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const mergesEnded = this.gitWorktrees.close();
    if (this.pendingCreates.size > 0) {
      await Promise.allSettled([...this.pendingCreates.values()]);
    }
    const ids = [...this.workspaces.keys()];
    for (const id of ids) {
      await this.stop(id).catch(() => undefined);
    }
    this.workspaces.clear();
    await mergesEnded;
    if (!this.preservePendingWorktreesOnDispose) {
      await this.gitWorktrees.cleanupAllWorktrees("dispose").catch(() => undefined);
    }
  }
}
