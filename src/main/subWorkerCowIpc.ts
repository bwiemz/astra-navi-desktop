import { ipcMain } from "electron";
import type { ConfigStore } from "../core/config.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { SubWorkerCowController } from "../daemon/handlers/subWorkerCowHandlers.ts";
import {
  asGitPrograms,
  SUBWORKER_COW_IPC_CHANNELS,
  type SubWorkerCowAcceptProgramsRequest,
  type SubWorkerCowActionResult,
  type SubWorkerCowApproveApplyRequest,
  type SubWorkerCowCodeActRequest,
  type SubWorkerCowDispatchRequest,
  type SubWorkerCowMergeWorktreeRequest,
  type SubWorkerCowSnapshot,
} from "../shared/v72SubWorkerCowIpc.ts";

/**
 * Main-process IPC controller for the Workbench *Sub-Worker & CoW Diff* tab
 * (`src/main/subWorkerCowIpc.ts`).
 *
 * Security Invariants:
 * - Every `ipcMain.handle` validates `assertWorkbenchWindow(event)` (`isAuthorizedSender(event)`).
 * - Every mutating handler (`dispatch`, `approveApply`, `discardWorktree`, `runCodeAct`, and
 *   those for a worker's copy: `mergeIsolatedWorktree`, `cleanupIsolatedWorktree`,
 *   `acceptProjectPrograms`)
 *   enforces `assertDataUnlocked(...)` fail-closed before executing.
 * - Read-only `snapshot` and fail-safe `abortAll` remain ALWAYS reachable even while locked.
 * - Routes seamlessly through embedded daemon (`deps.subWorkerCow()`) or attached daemon IPC RPC.
 */

export { SUBWORKER_COW_IPC_CHANNELS };

export interface SubWorkerCowIpcDeps {
  readonly config: ConfigStore;
  readonly subWorkerCow?: () => SubWorkerCowController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface SubWorkerCowIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<SubWorkerCowSnapshot>;
  dispatch(rawInput: unknown): Promise<SubWorkerCowActionResult>;
  approveApply(rawInput: unknown): Promise<SubWorkerCowActionResult>;
  discardWorktree(rawProposalId: unknown): Promise<SubWorkerCowActionResult>;
  mergeIsolatedWorktree(rawInput: unknown): Promise<SubWorkerCowActionResult>;
  cleanupIsolatedWorktree(rawMissionId: unknown): Promise<SubWorkerCowActionResult>;
  acceptProjectPrograms(rawInput: unknown): Promise<SubWorkerCowActionResult>;
  runCodeAct(rawInput: unknown): Promise<SubWorkerCowActionResult>;
  abortAll(rawReason?: unknown): Promise<SubWorkerCowActionResult>;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function fallbackSnapshot(config: ConfigStore): SubWorkerCowSnapshot {
  return {
    handsOff: config.value.handsOff === true,
    vaultLocked: false,
    vramTier: "16gb",
    maxLocalDecodeSlots: 1,
    decodeSerialized: true,
    constrainedVramMaxDecodeSlots: 1,
    activeWorkers: 0,
    activeChildProcesses: 0,
    pendingCowProposals: 0,
    linuxBwrapAvailable: false,
    wasi03Available: false,
    wasmtimeVersion: null,
    workers: [],
    cowProposals: [],
    isolatedWorktrees: [],
    codeActRuns: [],
    lastAbort: null,
    lastUpdatedAtMs: Date.now(),
  };
}

export function createSubWorkerCowIpc(deps: SubWorkerCowIpcDeps): SubWorkerCowIpcController {
  let registered = false;

  const assertWorkbenchWindow = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.isAuthorizedSender(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const assertDataUnlocked = (actionLabel: string): void => {
    deps.assertDataUnlocked?.(actionLabel);
  };

  const getSnapshot = async (): Promise<SubWorkerCowSnapshot> => {
    const ctrl = deps.subWorkerCow?.();
    if (ctrl) return ctrl.getSnapshot();
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<SubWorkerCowSnapshot>("subWorkerCow.snapshot", {});
    }
    return fallbackSnapshot(deps.config);
  };

  const dispatch = async (rawInput: unknown): Promise<SubWorkerCowActionResult> => {
    if (!isPlainRecord(rawInput)) {
      return { ok: false, code: "INVALID_REQUEST", message: "Invalid sub-worker dispatch payload." };
    }
    const role = rawInput["role"];
    if (role !== "research" && role !== "build_fix" && role !== "ui_verify") {
      return { ok: false, code: "INVALID_ROLE", message: "Expected role: research | build_fix | ui_verify." };
    }
    const request: SubWorkerCowDispatchRequest = {
      role,
      title: typeof rawInput["title"] === "string" ? rawInput["title"] : "",
      ...(typeof rawInput["repoDir"] === "string" ? { repoDir: rawInput["repoDir"] } : {}),
      ...(Array.isArray(rawInput["edits"])
        ? { edits: rawInput["edits"] as SubWorkerCowDispatchRequest["edits"] }
        : {}),
      ...(isPlainRecord(rawInput["command"])
        ? { command: rawInput["command"] as unknown as SubWorkerCowDispatchRequest["command"] }
        : {}),
      ...(isPlainRecord(rawInput["testCommand"])
        ? { testCommand: rawInput["testCommand"] as unknown as SubWorkerCowDispatchRequest["testCommand"] }
        : {}),
      ...(typeof rawInput["stagingOrigin"] === "string"
        ? { stagingOrigin: rawInput["stagingOrigin"] }
        : {}),
      ...(typeof rawInput["stagingWindowPid"] === "number"
        ? { stagingWindowPid: rawInput["stagingWindowPid"] }
        : {}),
      ...(typeof rawInput["probePath"] === "string" ? { probePath: rawInput["probePath"] } : {}),
      ...(typeof rawInput["researchQuery"] === "string"
        ? { researchQuery: rawInput["researchQuery"] }
        : {}),
    };
    const ctrl = deps.subWorkerCow?.();
    if (ctrl) return ctrl.dispatch(request);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<SubWorkerCowActionResult>("subWorkerCow.dispatch", { ...request });
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "Sub-Worker & CoW controller is unavailable.",
    };
  };

  const approveApply = async (rawInput: unknown): Promise<SubWorkerCowActionResult> => {
    if (!isPlainRecord(rawInput)) {
      return { ok: false, code: "INVALID_REQUEST", message: "Invalid CoW approveApply payload." };
    }
    const request: SubWorkerCowApproveApplyRequest = {
      proposalId: typeof rawInput["proposalId"] === "string" ? rawInput["proposalId"].trim() : "",
      expectedDiffDigest:
        typeof rawInput["expectedDiffDigest"] === "string"
          ? rawInput["expectedDiffDigest"].trim()
          : "",
      ownerConfirmed: rawInput["ownerConfirmed"] === true,
    };
    if (!request.proposalId) {
      return { ok: false, code: "INVALID_REQUEST", message: "Missing proposalId." };
    }
    const ctrl = deps.subWorkerCow?.();
    if (ctrl) return ctrl.approveApply(request);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<SubWorkerCowActionResult>("subWorkerCow.approveApply", { ...request });
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "Sub-Worker & CoW controller is unavailable.",
    };
  };

  const discardWorktree = async (rawProposalId: unknown): Promise<SubWorkerCowActionResult> => {
    const proposalId = typeof rawProposalId === "string" ? rawProposalId.trim() : "";
    if (!proposalId) {
      return { ok: false, code: "INVALID_REQUEST", message: "Missing proposalId to discard." };
    }
    const ctrl = deps.subWorkerCow?.();
    if (ctrl) return ctrl.discardWorktree(proposalId);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<SubWorkerCowActionResult>("subWorkerCow.discardWorktree", {
        proposalId,
      });
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "Sub-Worker & CoW controller is unavailable.",
    };
  };

  const mergeIsolatedWorktree = async (rawInput: unknown): Promise<SubWorkerCowActionResult> => {
    if (!isPlainRecord(rawInput)) {
      return {
        ok: false,
        code: "INVALID_REQUEST",
        message: "Invalid isolated worktree merge payload.",
      };
    }
    const request: SubWorkerCowMergeWorktreeRequest = {
      missionId: typeof rawInput["missionId"] === "string" ? rawInput["missionId"].trim() : "",
      expectedDiffDigest:
        typeof rawInput["expectedDiffDigest"] === "string"
          ? rawInput["expectedDiffDigest"].trim()
          : "",
      ownerConfirmed: rawInput["ownerConfirmed"] === true,
      ...(rawInput["mergeInspectedCommit"] === true ? { mergeInspectedCommit: true } : {}),
      ...(rawInput["mergeNotShownInFull"] === true ? { mergeNotShownInFull: true } : {}),
      ...(typeof rawInput["commitMessage"] === "string" && rawInput["commitMessage"].trim()
        ? { commitMessage: rawInput["commitMessage"].trim() }
        : {}),
    };
    if (!request.missionId) {
      return { ok: false, code: "INVALID_REQUEST", message: "Missing missionId to merge." };
    }
    const ctrl = deps.subWorkerCow?.();
    if (ctrl) return ctrl.mergeIsolatedWorktree(request);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<SubWorkerCowActionResult>("subWorkerCow.mergeIsolatedWorktree", {
        ...request,
      });
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "Sub-Worker & CoW controller is unavailable.",
    };
  };

  const cleanupIsolatedWorktree = async (
    rawMissionId: unknown,
  ): Promise<SubWorkerCowActionResult> => {
    const missionId = typeof rawMissionId === "string" ? rawMissionId.trim() : "";
    if (!missionId) {
      return { ok: false, code: "INVALID_REQUEST", message: "Missing missionId to discard." };
    }
    const ctrl = deps.subWorkerCow?.();
    if (ctrl) return ctrl.cleanupIsolatedWorktree(missionId);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<SubWorkerCowActionResult>("subWorkerCow.cleanupIsolatedWorktree", {
        missionId,
      });
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "Sub-Worker & CoW controller is unavailable.",
    };
  };

  const acceptProjectPrograms = async (rawInput: unknown): Promise<SubWorkerCowActionResult> => {
    const input = isPlainRecord(rawInput) ? rawInput : {};
    const missionId = typeof input["missionId"] === "string" ? input["missionId"].trim() : "";
    const programs = asGitPrograms(input["programs"]);
    if (!missionId || programs === null) {
      return { ok: false, code: "INVALID_REQUEST", message: "Missing missionId or programs." };
    }
    const request: SubWorkerCowAcceptProgramsRequest = {
      missionId,
      programs,
      ownerConfirmed: input["ownerConfirmed"] === true,
    };
    const ctrl = deps.subWorkerCow?.();
    if (ctrl) return ctrl.acceptProjectPrograms(request);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<SubWorkerCowActionResult>("subWorkerCow.acceptProjectPrograms", {
        ...request,
      });
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "Sub-Worker & CoW controller is unavailable.",
    };
  };

  const runCodeAct = async (rawInput: unknown): Promise<SubWorkerCowActionResult> => {
    if (!isPlainRecord(rawInput)) {
      return { ok: false, code: "INVALID_REQUEST", message: "Invalid WASI CodeAct payload." };
    }
    const request: SubWorkerCowCodeActRequest = {
      script: typeof rawInput["script"] === "string" ? rawInput["script"] : "",
      ...(isPlainRecord(rawInput["params"]) ? { params: rawInput["params"] } : {}),
      ...(typeof rawInput["workspaceDir"] === "string"
        ? { workspaceDir: rawInput["workspaceDir"] }
        : {}),
      ...(typeof rawInput["fuelBudget"] === "number"
        ? { fuelBudget: rawInput["fuelBudget"] }
        : {}),
      ...(typeof rawInput["memoryMb"] === "number" ? { memoryMb: rawInput["memoryMb"] } : {}),
      ...(typeof rawInput["timeoutMs"] === "number" ? { timeoutMs: rawInput["timeoutMs"] } : {}),
      ...(Array.isArray(rawInput["allowedLoopbackOrigins"])
        ? {
            allowedLoopbackOrigins: rawInput["allowedLoopbackOrigins"].filter(
              (x): x is string => typeof x === "string",
            ),
          }
        : {}),
    };
    const ctrl = deps.subWorkerCow?.();
    if (ctrl) return ctrl.runCodeAct(request);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<SubWorkerCowActionResult>("subWorkerCow.runCodeAct", { ...request });
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "Sub-Worker & CoW controller is unavailable.",
    };
  };

  const abortAll = async (rawReason?: unknown): Promise<SubWorkerCowActionResult> => {
    const reason =
      typeof rawReason === "string" && rawReason.trim()
        ? rawReason.trim().slice(0, 200)
        : "Workbench Abort All Workers (<100ms)";
    const ctrl = deps.subWorkerCow?.();
    if (ctrl) return ctrl.abortAll(reason);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<SubWorkerCowActionResult>("subWorkerCow.abortAll", { reason });
    }
    return {
      ok: true,
      code: "ABORTED",
      message: "No active daemon sub-workers to abort.",
    };
  };

  const registerIpc = (): void => {
    if (registered) return;
    registered = true;

    ipcMain.handle(SUBWORKER_COW_IPC_CHANNELS.snapshot, (event) => {
      assertWorkbenchWindow(event);
      return getSnapshot();
    });
    ipcMain.handle(SUBWORKER_COW_IPC_CHANNELS.dispatch, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("dispatching a confined sub-worker");
      return dispatch(rawInput);
    });
    ipcMain.handle(SUBWORKER_COW_IPC_CHANNELS.approveApply, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("approving and applying a CoW build_fix diff");
      return approveApply(rawInput);
    });
    ipcMain.handle(SUBWORKER_COW_IPC_CHANNELS.discardWorktree, (event, rawProposalId: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("discarding a CoW build_fix worktree");
      return discardWorktree(rawProposalId);
    });
    ipcMain.handle(
      SUBWORKER_COW_IPC_CHANNELS.mergeIsolatedWorktree,
      (event, rawInput: unknown) => {
        assertWorkbenchWindow(event);
        assertDataUnlocked("merging an isolated worker worktree");
        return mergeIsolatedWorktree(rawInput);
      },
    );
    ipcMain.handle(
      SUBWORKER_COW_IPC_CHANNELS.cleanupIsolatedWorktree,
      (event, rawMissionId: unknown) => {
        assertWorkbenchWindow(event);
        assertDataUnlocked("discarding an isolated worker worktree");
        return cleanupIsolatedWorktree(rawMissionId);
      },
    );
    ipcMain.handle(
      SUBWORKER_COW_IPC_CHANNELS.acceptProjectPrograms,
      (event, rawInput: unknown) => {
        assertWorkbenchWindow(event);
        assertDataUnlocked("accepting the programs of a project's git settings");
        return acceptProjectPrograms(rawInput);
      },
    );
    ipcMain.handle(SUBWORKER_COW_IPC_CHANNELS.runCodeAct, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("executing a WASI-0.3 CodeAct script");
      return runCodeAct(rawInput);
    });
    // Fail-safe emergency kill switch: strictly assertWorkbenchWindow, ALWAYS reachable when locked!
    ipcMain.handle(SUBWORKER_COW_IPC_CHANNELS.abortAll, (event, rawReason?: unknown) => {
      assertWorkbenchWindow(event);
      return abortAll(rawReason);
    });
  };

  return {
    registerIpc,
    getSnapshot,
    dispatch,
    approveApply,
    discardWorktree,
    mergeIsolatedWorktree,
    cleanupIsolatedWorktree,
    acceptProjectPrograms,
    runCodeAct,
    abortAll,
  };
}
