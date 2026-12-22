import { ipcMain } from "electron";
import type { Brain } from "../core/brain.ts";
import {
  buildActionPreview,
  DEFAULT_MAX_TAINTED_ESCALATIONS_PER_EPISODE,
  DEFAULT_MAX_TAINTED_ESCALATIONS_PER_TURN,
  type ApprovalBudgetSnapshot,
} from "../core/riskRules.ts";
import {
  buildPreviewWorkflow,
  deriveStepPreview,
  formatPreviewSummary,
  type PreviewSummaryItem,
} from "../core/savedTaskPreview.ts";
import type { TaintLineageSnapshot } from "../core/shadowIfc.ts";
import {
  computeWorkflowDigest,
  WorkflowSpecSchema,
  WorkflowStepSchema,
  type WorkflowSpec,
  type WorkflowStep,
} from "../core/workflowRecorder.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type {
  DeclassifyTargetOnceRequest,
  DeclassifyTargetOnceResult,
  SavedTaskActionPreviewInput,
  SavedTaskActionPreviewResult,
} from "../shared/v61IfcWebMcpIpc.ts";

/**
 * Main-process IPC controller for Phase v6.1 Track 1 Stage Approval Preview, IFC Taint Lineage,
 * 1-Click Single-Target Declassification (2m / 1 use), and Per-Episode Approval Budget Controls
 * (`src/main/approvalPreviewIpc.ts`).
 *
 * Every IPC handler enforces `assertMainWindow(event)`, refuses grants while `handsOff` or
 * locked, and guarantees single-target declassification NEVER clears session-wide IFC taint.
 */

export const APPROVAL_PREVIEW_IPC_CHANNELS = {
  taintLineage: "approvalPreview:taint-lineage",
  declassifyTargetOnce: "approvalPreview:declassify-target-once",
  previewSavedTask: "approvalPreview:preview-saved-task",
  budgetStatus: "approvalPreview:budget-status",
  budgetReset: "approvalPreview:budget-reset",
} as const;

export const TAINT_LINEAGE_EVENT_CHANNEL = "chat:context-taint-lineage" as const;

export interface ApprovalPreviewIpcDeps {
  readonly assertMainWindow: (event: Electron.IpcMainInvokeEvent) => void;
  readonly getBrain: () => Brain | null;
  readonly getAttachedClient?: () => AttachedDaemonClient | null;
  readonly isHandsOff: () => boolean;
  readonly isLocked: () => boolean;
  readonly answerPermission?: (id: string, decision: "allow" | "deny") => void;
  readonly sendToMainWindow?: (channel: string, payload?: unknown) => void;
}

export interface ApprovalPreviewIpcController {
  getTaintLineage(): Promise<TaintLineageSnapshot>;
  declassifyTargetOnce(rawInput: unknown): Promise<DeclassifyTargetOnceResult>;
  previewSavedTask(rawInput: unknown): Promise<SavedTaskActionPreviewResult>;
  getApprovalBudget(): Promise<ApprovalBudgetSnapshot>;
  resetApprovalBudget(): Promise<{ ok: boolean; snapshot: ApprovalBudgetSnapshot }>;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function createCleanTaintLineageSnapshot(): TaintLineageSnapshot {
  return {
    tainted: false,
    enforcementMode: "enforced",
    killSwitchActive: false,
    currentTurn: 0,
    entries: [],
    summary: "No untrusted external content is active in this chat.",
    chipLabel: "Using screen info",
  };
}

function createCleanBudgetSnapshot(): ApprovalBudgetSnapshot {
  return {
    turnEscalations: 0,
    episodeEscalations: 0,
    maxPerTurn: DEFAULT_MAX_TAINTED_ESCALATIONS_PER_TURN,
    maxPerEpisode: DEFAULT_MAX_TAINTED_ESCALATIONS_PER_EPISODE,
    tripped: false,
    trippedScope: null,
    pausedMessage: null,
    blockedAttemptsAfterTrip: 0,
    recentTools: [],
    tripGeneration: 0,
  };
}

/**
 * Pure helper computing a 4-row `ActionPreview` breakdown + `savedTaskPreview.ts` pre-flight
 * summary for a saved task / workflow step list without executing any mutating command.
 */
export function buildSavedTaskActionPreview(
  rawInput: unknown,
): SavedTaskActionPreviewResult {
  const input = isPlainRecord(rawInput) ? (rawInput as SavedTaskActionPreviewInput) : {};
  const taskName =
    typeof input.taskName === "string" && input.taskName.trim()
      ? input.taskName.trim().slice(0, 120)
      : typeof input.workflowId === "string" && input.workflowId.trim()
        ? input.workflowId.trim().slice(0, 120)
        : "Saved task";

  const rawSteps = Array.isArray(input.steps) ? input.steps : [];
  if (rawSteps.length === 0) {
    return {
      ok: true,
      taskName,
      previewSummary: formatPreviewSummary(taskName, []),
      stepPreviews: [],
    };
  }

  const parsedSteps: WorkflowStep[] = [];
  for (let i = 0; i < Math.min(rawSteps.length, 32); i += 1) {
    const raw = rawSteps[i];
    if (!isPlainRecord(raw)) continue;
    const id =
      typeof raw["id"] === "string" && raw["id"].trim() ? raw["id"].trim() : `step-${i + 1}`;
    const args: Record<string, string | number | boolean> = {};
    if (isPlainRecord(raw["args"])) {
      for (const [k, v] of Object.entries(raw["args"])) {
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
          args[k] = v;
        }
      }
    }
    const parsed = WorkflowStepSchema.safeParse({
      id,
      ...(typeof raw["tool"] === "string" ? { tool: raw["tool"] } : {}),
      ...(typeof raw["command"] === "string" ? { command: raw["command"] } : {}),
      ...(typeof raw["action"] === "string" ? { action: raw["action"] } : {}),
      args,
    });
    if (parsed.success) parsedSteps.push(parsed.data);
  }

  const nowIso = new Date().toISOString();
  let slug = taskName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .slice(0, 48);
  while (slug.startsWith("-")) slug = slug.slice(1);
  while (slug.endsWith("-")) slug = slug.slice(0, -1);
  if (!slug) slug = "task";
  if (parsedSteps.length > 0) {
    const draft = {
      id: `preview-${slug}`,
      slug,
      name: taskName,
      description: "Pre-flight action preview",
      mode: "agent_run" as const,
      preChecks: [],
      steps: parsedSteps,
      params: [],
      paramsSchema: { type: "object", properties: {}, required: [] },
      requiredCapabilities: [],
    };
    const digest = computeWorkflowDigest(draft);
    const syntheticSpec: WorkflowSpec = WorkflowSpecSchema.parse({
      schemaVersion: 2,
      id: draft.id,
      slug: draft.slug,
      name: draft.name,
      description: draft.description,
      mode: draft.mode,
      status: "active",
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      params: [],
      preChecks: [],
      steps: parsedSteps,
      requiredCapabilities: [],
      revisions: [
        {
          version: 1,
          createdAt: nowIso,
          digest,
          reason: "Pre-flight action preview",
          createdBy: "agent",
          preChecks: [],
          steps: parsedSteps,
          requiredCapabilities: [],
        },
      ],
    });
    // Verify read-only listing derivation via savedTaskPreview.ts without mutating anything.
    buildPreviewWorkflow(syntheticSpec);
  }

  const summaryItems: PreviewSummaryItem[] = [];
  const stepPreviews: {
    stepId: string;
    toolName: string;
    previewKind: "listing" | "none" | "read_only";
    actionPreview: ReturnType<typeof buildActionPreview>;
  }[] = [];

  for (const step of parsedSteps) {
    const toolName = step.tool ?? (step.command ? "run_command" : "unknown");
    const stepArgs: Record<string, unknown> = { ...step.args };
    if (toolName === "run_command" && typeof stepArgs["command"] !== "string" && step.command) {
      stepArgs["command"] = step.command;
    }
    if (toolName === "remote" && typeof stepArgs["action"] !== "string" && step.action) {
      stepArgs["action"] = step.action;
    }
    const derived = deriveStepPreview(step);
    const previewKind: "listing" | "none" | "read_only" =
      derived === null ? "read_only" : derived.kind;
    const actionPreview = buildActionPreview(toolName, stepArgs, {
      sensitive: previewKind !== "read_only",
      ...(derived?.kind === "none" ? { reason: derived.reason } : {}),
    });
    stepPreviews.push({
      stepId: step.id,
      toolName,
      previewKind,
      actionPreview,
    });
    summaryItems.push({
      stepId: step.id,
      exactAction: actionPreview.impactCard
        ? `${actionPreview.impactCard.actionLabel}: ${actionPreview.impactCard.exactTarget}`
        : actionPreview.summary,
      preview: "none",
      ...(previewKind === "read_only" ? { onlyLooks: true } : {}),
    });
  }

  return {
    ok: true,
    taskName,
    previewSummary: formatPreviewSummary(taskName, summaryItems),
    stepPreviews,
  };
}

/**
 * Syncs both legacy boolean `"chat:context-taint"` and rich `"chat:context-taint-lineage"`
 * from `Brain` to the Stage renderer whenever taint status or lineage changes.
 */
export function syncContextTaintAndLineage(ctx: {
  brain: Brain | null;
  latestContextTainted: boolean;
  latestLineageKey: string;
  setLatestContextTainted: (tainted: boolean) => void;
  setLatestLineageKey: (key: string) => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
  sendPresence: () => void;
}): void {
  const taint = ctx.brain?.getContextTaintState();
  if (!taint) return;
  const nextTainted = taint.readOutsideText || taint.visualTaint;
  const lineage = taint.lineage;
  const nextKey = `${nextTainted ? 1 : 0}:${lineage.currentTurn}:${lineage.entries.length}:${lineage.entries[0]?.id ?? ""}:${lineage.summary}`;
  const taintChanged = nextTainted !== ctx.latestContextTainted;
  const lineageChanged = nextKey !== ctx.latestLineageKey;
  if (taintChanged) {
    ctx.setLatestContextTainted(nextTainted);
    ctx.sendToWindow("chat:context-taint", nextTainted);
  }
  if (taintChanged || lineageChanged) {
    ctx.setLatestLineageKey(nextKey);
    ctx.sendToWindow(TAINT_LINEAGE_EVENT_CHANNEL, lineage);
    if (taintChanged) ctx.sendPresence();
  }
}

export function createApprovalPreviewController(
  deps: ApprovalPreviewIpcDeps,
): ApprovalPreviewIpcController {
  const getTaintLineage = async (): Promise<TaintLineageSnapshot> => {
    const brain = deps.getBrain();
    if (brain) return brain.getTaintLineageSnapshot();
    const attached = deps.getAttachedClient?.();
    if (attached) {
      return attached
        .call<TaintLineageSnapshot>("ifc.taintLineage", {})
        .catch(() => createCleanTaintLineageSnapshot());
    }
    return createCleanTaintLineageSnapshot();
  };

  const declassifyTargetOnce = async (
    rawInput: unknown,
  ): Promise<DeclassifyTargetOnceResult> => {
    if (!isPlainRecord(rawInput)) {
      return {
        ok: false,
        sessionTaintIntact: true,
        error: "Invalid single-target declassification request.",
      };
    }
    const req = rawInput as Partial<DeclassifyTargetOnceRequest>;
    const toolName = typeof req.toolName === "string" ? req.toolName.trim() : "";
    const target = typeof req.target === "string" ? req.target.trim() : "";
    const permissionId =
      typeof req.permissionId === "string" && req.permissionId.trim()
        ? req.permissionId.trim()
        : undefined;
    const ttlMs =
      typeof req.ttlMs === "number" && Number.isFinite(req.ttlMs) ? req.ttlMs : undefined;

    if (!toolName || !target) {
      return {
        ok: false,
        sessionTaintIntact: true,
        error: "Single-target declassification requires both toolName and exact target.",
      };
    }
    if (deps.isHandsOff()) {
      return {
        ok: false,
        sessionTaintIntact: true,
        error: "Hands-off mode is active; refusing single-target declassification.",
      };
    }
    if (deps.isLocked()) {
      return {
        ok: false,
        sessionTaintIntact: true,
        error: "Screen or vault is locked; refusing single-target declassification.",
      };
    }

    const brain = deps.getBrain();
    if (brain) {
      const issued = brain.issueSingleTargetDeclassification({
        ...(permissionId ? { permissionId } : {}),
        toolName,
        target,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
      });
      if (issued.ok && permissionId && !issued.answeredPendingPermission) {
        deps.answerPermission?.(permissionId, "allow");
        if (issued.grantId) {
          brain.capabilityGrants?.consume(issued.grantId);
        }
      }
      // Keep session taint intact and push updated lineage so the drawer stays honest.
      deps.sendToMainWindow?.(TAINT_LINEAGE_EVENT_CHANNEL, brain.getTaintLineageSnapshot());
      return issued;
    }

    const attached = deps.getAttachedClient?.();
    if (attached) {
      const issued = await attached.call<
        DeclassifyTargetOnceResult & { answeredPendingPermission?: boolean }
      >("ifc.declassifyTargetOnce", {
        ...(permissionId ? { permissionId } : {}),
        toolName,
        target,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
      });
      if (issued.ok && permissionId && !issued.answeredPendingPermission) {
        deps.answerPermission?.(permissionId, "allow");
      }
      return { ...issued, sessionTaintIntact: true };
    }

    return {
      ok: false,
      sessionTaintIntact: true,
      error: "Brain session is unavailable for single-target declassification.",
    };
  };

  const previewSavedTask = async (
    rawInput: unknown,
  ): Promise<SavedTaskActionPreviewResult> => buildSavedTaskActionPreview(rawInput);

  const getApprovalBudget = async (): Promise<ApprovalBudgetSnapshot> => {
    const brain = deps.getBrain();
    if (brain) return brain.getApprovalBudgetSnapshot();
    const attached = deps.getAttachedClient?.();
    if (attached) {
      return attached
        .call<ApprovalBudgetSnapshot>("ifc.approvalBudgetStatus", {})
        .catch(() => createCleanBudgetSnapshot());
    }
    return createCleanBudgetSnapshot();
  };

  const resetApprovalBudget = async (): Promise<{
    ok: boolean;
    snapshot: ApprovalBudgetSnapshot;
  }> => {
    if (deps.isHandsOff() || deps.isLocked()) {
      return { ok: false, snapshot: await getApprovalBudget() };
    }
    const brain = deps.getBrain();
    if (brain) {
      return { ok: true, snapshot: brain.resetApprovalBudgetByOwner() };
    }
    const attached = deps.getAttachedClient?.();
    if (attached) {
      return attached.call<{ ok: boolean; snapshot: ApprovalBudgetSnapshot }>(
        "ifc.approvalBudgetReset",
        { ownerConfirmed: true },
      );
    }
    return { ok: false, snapshot: createCleanBudgetSnapshot() };
  };

  return {
    getTaintLineage,
    declassifyTargetOnce,
    previewSavedTask,
    getApprovalBudget,
    resetApprovalBudget,
  };
}

/**
 * Registers main-window IPC handlers for `ActionPreview`, IFC taint lineage, 1-click
 * single-target declassification, and approval budget controls.
 */
export function registerApprovalPreviewIpc(
  deps: ApprovalPreviewIpcDeps,
): ApprovalPreviewIpcController {
  const controller = createApprovalPreviewController(deps);

  ipcMain.handle(APPROVAL_PREVIEW_IPC_CHANNELS.taintLineage, (event) => {
    deps.assertMainWindow(event);
    return controller.getTaintLineage();
  });

  ipcMain.handle(APPROVAL_PREVIEW_IPC_CHANNELS.declassifyTargetOnce, (event, rawInput: unknown) => {
    deps.assertMainWindow(event);
    return controller.declassifyTargetOnce(rawInput);
  });

  ipcMain.handle(APPROVAL_PREVIEW_IPC_CHANNELS.previewSavedTask, (event, rawInput: unknown) => {
    deps.assertMainWindow(event);
    return controller.previewSavedTask(rawInput);
  });

  ipcMain.handle(APPROVAL_PREVIEW_IPC_CHANNELS.budgetStatus, (event) => {
    deps.assertMainWindow(event);
    return controller.getApprovalBudget();
  });

  ipcMain.handle(APPROVAL_PREVIEW_IPC_CHANNELS.budgetReset, (event) => {
    deps.assertMainWindow(event);
    return controller.resetApprovalBudget();
  });

  return controller;
}
