import { ipcMain } from "electron";
import type { ConfigStore } from "../core/config.ts";
import type { EncryptedStore } from "../core/encryptedStore.ts";
import type { AntiCollapseTurnDecision } from "../core/lessonFading.ts";
import type {
  ProjectFactNode,
  RecurringFailureResolutionOffer,
  ResolutionEpisode,
} from "../core/projectKnowledgeGraph.ts";
import type { RepoSymbolQueryResult } from "../core/repoAstGraph.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { ProjectGraphController } from "../daemon/handlers/projectGraphHandlers.ts";
import {
  PROJECT_GRAPH_IPC_CHANNELS,
  type ProjectGraphAstSummary,
  type ProjectGraphErasePreviewResponse,
  type ProjectGraphEraseResponse,
  type ProjectGraphMasteryView,
  type ProjectGraphWorkbenchSnapshot,
} from "../shared/v64ProjectGraphIpc.ts";

/**
 * Main-process IPC controller for the Phase v6.4 Workbench *Project Timeline & Graph* tab.
 *
 * Security invariants:
 * - Every `ipcMain.handle` strictly enforces `assertWorkbenchWindow(event)` (`isAuthorizedSender` / `fromTrustedWindow`).
 * - Every mutating IPC handler strictly enforces `assertDataUnlocked(actionLabel)` fail-closed.
 */

export { PROJECT_GRAPH_IPC_CHANNELS };

export interface ProjectGraphIpcDeps {
  readonly config: ConfigStore;
  readonly workspaceDir: string;
  readonly encryptedStore?: () => EncryptedStore | null;
  readonly projectGraph?: () => ProjectGraphController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface ProjectGraphIpcController {
  registerIpc(): void;
  getSnapshot(projectId?: unknown): Promise<ProjectGraphWorkbenchSnapshot>;
  recordFact(rawInput: unknown): Promise<{
    ok: boolean;
    fact?: ProjectFactNode;
    supersededIds?: string[];
    error?: string;
  }>;
  queryFacts(rawInput: unknown): Promise<{
    ok: boolean;
    facts: ProjectFactNode[];
    error?: string;
  }>;
  indexWorkspace(rawInput: unknown): Promise<{
    ok: boolean;
    summary?: ProjectGraphAstSummary;
    rejectedCount?: number;
    error?: string;
  }>;
  querySymbols(rawInput: unknown): Promise<{
    ok: boolean;
    result?: RepoSymbolQueryResult;
    error?: string;
  }>;
  recordEpisode(rawInput: unknown): Promise<{
    ok: boolean;
    episode?: ResolutionEpisode;
    error?: string;
  }>;
  matchFailure(rawInput: unknown): Promise<{
    ok: boolean;
    offer?: RecurringFailureResolutionOffer;
    error?: string;
  }>;
  setMastery(rawInput: unknown): Promise<{
    ok: boolean;
    record?: ProjectGraphMasteryView;
    error?: string;
  }>;
  resetMastery(rawInput: unknown): Promise<{
    ok: boolean;
    record?: ProjectGraphMasteryView;
    error?: string;
  }>;
  setShowFullSolution(rawInput: unknown): Promise<{
    ok: boolean;
    record?: ProjectGraphMasteryView;
    error?: string;
  }>;
  evaluatePracticeTurn(rawInput: unknown): Promise<{
    ok: boolean;
    decision?: AntiCollapseTurnDecision;
    error?: string;
  }>;
  previewEraseProject(rawInput: unknown): Promise<ProjectGraphErasePreviewResponse>;
  eraseProject(rawInput: unknown): Promise<ProjectGraphEraseResponse>;
  mcpCall(rawInput: unknown): Promise<{
    ok: boolean;
    tool: string;
    result?: unknown;
    error?: string;
  }>;
}

function asRecord(val: unknown): Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

export function createProjectGraphIpc(deps: ProjectGraphIpcDeps): ProjectGraphIpcController {
  let registered = false;

  const assertWorkbenchWindow = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.isAuthorizedSender(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const assertDataUnlocked = (actionLabel: string): void => {
    const attached = !deps.projectGraph?.() ? deps.attachedClient?.() : null;
    if (attached) return;
    if (deps.encryptedStore && deps.encryptedStore() === null) {
      throw new Error(`Encrypted storage is locked; unlock before ${actionLabel}.`);
    }
    const ctrl = deps.projectGraph?.();
    if (ctrl && ctrl.getStoreIfUnlocked() === null) {
      throw new Error(`Encrypted storage is locked; unlock before ${actionLabel}.`);
    }
  };

  const invokeDaemon = async <T>(
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> => {
    const ctrl = deps.projectGraph?.();
    if (ctrl) {
      const handler = ctrl.buildRpcHandlers()[method];
      if (!handler) throw new Error(`Unknown projectGraph daemon RPC "${method}".`);
      return (await handler(params, { emitEvent: () => undefined })) as T;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<T>(method, params);
    }
    throw new Error("Project Knowledge Graph daemon subsystem is unavailable.");
  };

  const getSnapshot = async (rawProjectId?: unknown): Promise<ProjectGraphWorkbenchSnapshot> => {
    const projectId =
      typeof rawProjectId === "string" && rawProjectId.trim().length > 0
        ? rawProjectId.trim()
        : undefined;
    const ctrl = deps.projectGraph?.();
    if (ctrl) {
      return ctrl.getSnapshot(projectId);
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<ProjectGraphWorkbenchSnapshot>("projectGraph.snapshot", {
        ...(projectId ? { projectId } : {}),
      });
    }
    return {
      locked: true,
      handsOff: deps.config.value.handsOff === true,
      workspaceDir: deps.workspaceDir,
      partition: "owner_projects",
      projects: [],
      activeFacts: [],
      supersededFacts: [],
      resolutionEpisodes: [],
      astSummaries: [],
      masteryRecords: [],
      mcpTools: [],
    };
  };

  const recordFact = async (rawInput: unknown) => {
    assertDataUnlocked("recording a project fact");
    return invokeDaemon<{
      ok: boolean;
      fact?: ProjectFactNode;
      supersededIds?: string[];
      error?: string;
    }>("projectGraph.recordFact", asRecord(rawInput));
  };

  const queryFacts = async (rawInput: unknown) => {
    return invokeDaemon<{
      ok: boolean;
      facts: ProjectFactNode[];
      error?: string;
    }>("projectGraph.queryFacts", asRecord(rawInput));
  };

  const indexWorkspace = async (rawInput: unknown) => {
    assertDataUnlocked("indexing workspace AST");
    return invokeDaemon<{
      ok: boolean;
      summary?: ProjectGraphAstSummary;
      rejectedCount?: number;
      error?: string;
    }>("projectGraph.indexWorkspace", asRecord(rawInput));
  };

  const querySymbols = async (rawInput: unknown) => {
    return invokeDaemon<{
      ok: boolean;
      result?: RepoSymbolQueryResult;
      error?: string;
    }>("projectGraph.querySymbols", asRecord(rawInput));
  };

  const recordEpisode = async (rawInput: unknown) => {
    assertDataUnlocked("recording a resolution episode");
    return invokeDaemon<{
      ok: boolean;
      episode?: ResolutionEpisode;
      error?: string;
    }>("projectGraph.recordEpisode", asRecord(rawInput));
  };

  const matchFailure = async (rawInput: unknown) => {
    assertDataUnlocked("matching recurring failures");
    return invokeDaemon<{
      ok: boolean;
      offer?: RecurringFailureResolutionOffer;
      error?: string;
    }>("projectGraph.matchFailure", asRecord(rawInput));
  };

  const setMastery = async (rawInput: unknown) => {
    assertDataUnlocked("updating L0-L3 mastery level");
    return invokeDaemon<{
      ok: boolean;
      record?: ProjectGraphMasteryView;
      error?: string;
    }>("projectGraph.setMastery", asRecord(rawInput));
  };

  const resetMastery = async (rawInput: unknown) => {
    assertDataUnlocked("resetting L0-L3 mastery state");
    return invokeDaemon<{
      ok: boolean;
      record?: ProjectGraphMasteryView;
      error?: string;
    }>("projectGraph.resetMastery", asRecord(rawInput));
  };

  const setShowFullSolution = async (rawInput: unknown) => {
    assertDataUnlocked("toggling Show full solution opt-in");
    return invokeDaemon<{
      ok: boolean;
      record?: ProjectGraphMasteryView;
      error?: string;
    }>("projectGraph.setShowFullSolution", asRecord(rawInput));
  };

  const evaluatePracticeTurn = async (rawInput: unknown) => {
    return invokeDaemon<{
      ok: boolean;
      decision?: AntiCollapseTurnDecision;
      error?: string;
    }>("projectGraph.evaluatePracticeTurn", asRecord(rawInput));
  };

  const previewEraseProject = async (
    rawInput: unknown,
  ): Promise<ProjectGraphErasePreviewResponse> => {
    assertDataUnlocked("previewing project erasure");
    return invokeDaemon<ProjectGraphErasePreviewResponse>(
      "projectGraph.previewEraseProject",
      asRecord(rawInput),
    );
  };

  const eraseProject = async (rawInput: unknown): Promise<ProjectGraphEraseResponse> => {
    assertDataUnlocked("erasing a project across all 7 surfaces");
    return invokeDaemon<ProjectGraphEraseResponse>("projectGraph.eraseProject", asRecord(rawInput));
  };

  const mcpCall = async (rawInput: unknown) => {
    return invokeDaemon<{
      ok: boolean;
      tool: string;
      result?: unknown;
      error?: string;
    }>("projectGraph.mcpCall", asRecord(rawInput));
  };

  const registerIpc = (): void => {
    if (registered) return;
    registered = true;

    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.snapshot, (event, projectId?: unknown) => {
      assertWorkbenchWindow(event);
      return getSnapshot(projectId);
    });
    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.recordFact, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("recording a project fact");
      return recordFact(rawInput);
    });
    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.queryFacts, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      return queryFacts(rawInput);
    });
    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.indexWorkspace, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("indexing workspace AST");
      return indexWorkspace(rawInput);
    });
    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.querySymbols, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      return querySymbols(rawInput);
    });
    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.recordEpisode, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("recording a resolution episode");
      return recordEpisode(rawInput);
    });
    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.matchFailure, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("matching recurring failures");
      return matchFailure(rawInput);
    });
    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.setMastery, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("updating L0-L3 mastery level");
      return setMastery(rawInput);
    });
    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.resetMastery, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("resetting L0-L3 mastery state");
      return resetMastery(rawInput);
    });
    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.setShowFullSolution, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("toggling Show full solution opt-in");
      return setShowFullSolution(rawInput);
    });
    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.evaluatePracticeTurn, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      return evaluatePracticeTurn(rawInput);
    });
    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.previewEraseProject, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("previewing project erasure");
      return previewEraseProject(rawInput);
    });
    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.eraseProject, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("erasing a project across all 7 surfaces");
      return eraseProject(rawInput);
    });
    ipcMain.handle(PROJECT_GRAPH_IPC_CHANNELS.mcpCall, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      return mcpCall(rawInput);
    });
  };

  return {
    registerIpc,
    getSnapshot,
    recordFact,
    queryFacts,
    indexWorkspace,
    querySymbols,
    recordEpisode,
    matchFailure,
    setMastery,
    resetMastery,
    setShowFullSolution,
    evaluatePracticeTurn,
    previewEraseProject,
    eraseProject,
    mcpCall,
  };
}
