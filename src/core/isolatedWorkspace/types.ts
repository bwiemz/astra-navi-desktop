import type { WorkspaceIsolationLevel } from "../../shared/windowsAgentPlatform.ts";
import type { GitExecRunner, NoteStore } from "../missionWorktree.ts";
import type {
  SelectableWorkspaceBackend,
  WorkspaceBackend,
  WorkspaceHostProbe,
} from "../workspaceBackendSelect.ts";

export type WorkspaceState =
  | "idle"
  | "running_isolated"
  | "user_watching"
  | "user_takeover"
  | "handed_back"
  | "stopped";

export type WorkspaceControl = "agent_control" | "user_control" | "none";

export type WorkspaceStatus = "ready" | "running" | "stopped" | "error";

export interface WorkspaceMountSpec {
  hostPath: string;
  containerPath?: string;
  readOnly?: boolean;
}

export interface WorkspaceFrame {
  mimeType: "image/png";
  base64: string;
  width: number;
  height: number;
  capturedAt: string;
}

export interface WorkspaceInputEvent {
  kind:
    | "pointer_move"
    | "pointer_click"
    | "pointer_down"
    | "pointer_up"
    | "scroll"
    | "key"
    | "type";
  x?: number;
  y?: number;
  button?: "left" | "right" | "middle";
  clicks?: number;
  deltaY?: number;
  key?: string;
  keys?: string[];
  text?: string;
  source?: "user" | "agent";
}

export interface CreateWorkspaceOptions {
  id?: string;
  name?: string;
  backend?: string;
  width?: number;
  height?: number;
  mounts?: readonly (string | WorkspaceMountSpec)[];
  appCommand?: string;
  appArgs?: readonly string[];
}

export interface IsolatedWorkspaceInfo {
  id: string;
  name: string;
  backend: WorkspaceBackend;
  isolationLevel?: WorkspaceIsolationLevel;
  isolationNote?: string;
  status: WorkspaceStatus;
  state: WorkspaceState;
  control: WorkspaceControl;
  display?: string;
  waylandDisplay?: string;
  atSpiBusAddress?: string;
  socketDir?: string;
  profileDir?: string;
  width: number;
  height: number;
  mounts: readonly { hostPath: string; containerPath: string; readOnly: boolean }[];
  env: Readonly<Record<string, string>>;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
}

export interface WorkspaceDriverHandle {
  backend: WorkspaceBackend;
  display?: string;
  waylandDisplay?: string;
  atSpiBusAddress?: string;
  socketDir?: string;
  profileDir: string;
  env: Record<string, string>;
  captureFrame(): Promise<WorkspaceFrame>;
  sendInput(event: WorkspaceInputEvent): Promise<void>;
  stop(): Promise<void>;
}

export interface WorkspaceDriver {
  readonly backend: WorkspaceBackend;
  start(config: {
    id: string;
    name: string;
    width: number;
    height: number;
    runtimeDir: string;
    mounts: readonly { hostPath: string; containerPath: string; readOnly: boolean }[];
    appCommand?: string;
    appArgs?: readonly string[];
  }): Promise<WorkspaceDriverHandle>;
}

export interface IsolatedWorkspaceManagerOptions {
  /**
   * Where each workspace keeps its profile folder. The caller decides: there is no default, so
   * nothing lands in a shared, guessable place by accident.
   */
  runtimeDir: string;
  workspaceDir?: string;
  dataDir?: string;
  homeDir?: string;
  /** Use this backend when none is named, instead of the first real one the host can run. */
  defaultBackend?: SelectableWorkspaceBackend;
  /**
   * A driver of the caller's own, used for every workspace that does not name another backend.
   * The tests pass their in-process stand-in here; the app passes nothing.
   */
  driver?: WorkspaceDriver;
  /** What the host has. Asked each time a workspace is created without naming a backend. */
  hostProbe?: WorkspaceHostProbe;
  /** Builds the driver for a named backend. For tests of the selection. */
  driverFactory?: (backend: SelectableWorkspaceBackend) => WorkspaceDriver;
  execRunner?: (
    program: string,
    args: readonly string[],
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  /** Optional custom git runner for isolated mission worktrees (`SA-7a`). */
  gitExec?: GitExecRunner;
  /** Where a worker can't write, for what decides what is run on its files; null while locked. */
  worktreeNotes?: () => NoteStore | null;
  /** Optional HMAC secret for `pcOnly` worktree merge approval tokens (`SA-7a`). */
  worktreeApprovalSecret?: Buffer;
  /** Platform override for cross-platform path validation tests. */
  platform?: NodeJS.Platform;
  /** When true, `dispose()` leaves unmerged active mission worktrees intact for restart recovery. The app always sets it. */
  preservePendingWorktreesOnDispose?: boolean;
  /** Optional persistent absolute directory outside `dataDir` for isolated mission git worktrees (defaults to `runtimeDir`). */
  worktreesDir?: string;
  now?: () => Date;
}

export type WorkspaceControlListener = (event: {
  workspaceId: string;
  state: WorkspaceState;
  control: WorkspaceControl;
  status: WorkspaceStatus;
}) => void;

export interface WorkspaceSandboxOptions {
  /** The host folder the program sees as /work, its home. */
  workDir: string;
  mounts: readonly { hostPath: string; containerPath: string; readOnly: boolean }[];
  /** The isolated X display the program may draw on. Left out: it gets no display at all. */
  xDisplay?: { number: number; xauthorityPath: string };
}

export interface InternalWorkspaceEntry {
  info: IsolatedWorkspaceInfo;
  handle: WorkspaceDriverHandle;
  lastFrame?: WorkspaceFrame;
}
