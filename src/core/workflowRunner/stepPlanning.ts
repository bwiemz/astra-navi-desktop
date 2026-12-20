import { createHash } from "node:crypto";
import { OPERATE_ACTIONS } from "../operateRules.ts";
import { TOOLS, type PolicyContext } from "../permissions.ts";
import type { WorkflowStep } from "../workflowRecorder.ts";
import {
  canonicalBytes,
  substituteTemplateString,
  validateAndSubstituteArgs,
} from "./bundleSanitization.ts";
import type { StepApprovalFn, WorkflowStepInvocation } from "./types.ts";

export const OPERATE_ACTION_SET: ReadonlySet<string> = new Set(OPERATE_ACTIONS);

export function normalizeOperateStepInput(
  step: WorkflowStep,
  renderedArgs: Readonly<Record<string, unknown>>,
  action: string,
): Record<string, unknown> {
  const selStr = typeof step.selector === "string" ? step.selector.trim() : "";
  const selObj: Record<string, unknown> =
    typeof step.selector === "object" && step.selector !== null
      ? (step.selector as Record<string, unknown>)
      : {};

  const pickStr = (...candidates: unknown[]): string | undefined => {
    for (const c of candidates) {
      if (typeof c === "string" && c.trim().length > 0) {
        return c.trim();
      }
    }
    return undefined;
  };
  const pickRawStr = (...candidates: unknown[]): string | undefined => {
    for (const c of candidates) {
      if (typeof c === "string" && c.length > 0) {
        return c;
      }
    }
    return undefined;
  };
  const pickNum = (...candidates: unknown[]): number | undefined => {
    for (const c of candidates) {
      if (typeof c === "number" && Number.isFinite(c)) {
        return Math.trunc(c);
      }
    }
    return undefined;
  };

  const windowFromSel = selStr.startsWith("win:") ? selStr.slice(4).trim() : undefined;
  const nameFromSel =
    selStr && !selStr.startsWith("win:") && !selStr.startsWith("mcp:") ? selStr : undefined;

  const windowVal = pickStr(
    renderedArgs["window"],
    selObj["window"],
    selObj["app"],
    selObj["title"],
    windowFromSel,
  );
  const nameVal = pickStr(
    renderedArgs["name"],
    selObj["name"],
    selObj["label"],
    selObj["text"],
    selObj["targetId"],
    selObj["id"],
    renderedArgs["targetId"],
    nameFromSel,
  );
  const whichVal = pickNum(renderedArgs["which"], selObj["which"]);
  const keysVal = pickStr(renderedArgs["keys"], selObj["keys"]);
  const amountVal = pickNum(renderedArgs["amount"], selObj["amount"]);
  const howVal = pickStr(renderedArgs["how"], selObj["how"]);

  let textVal = pickRawStr(renderedArgs["text"]);
  if (textVal === undefined && (action === "fill" || action === "type")) {
    const metadataKeys = new Set([
      "action",
      "window",
      "name",
      "which",
      "keys",
      "amount",
      "how",
      "targetId",
      "x",
      "y",
      "value",
    ]);
    if (textVal === undefined) {
      for (const [k, v] of Object.entries(renderedArgs)) {
        if (metadataKeys.has(k)) continue;
        if (typeof v === "string" && v.length > 0) {
          textVal = v;
          break;
        }
        if (typeof v === "number" || typeof v === "boolean") {
          textVal = String(v);
          break;
        }
      }
    }
    if (textVal === undefined) {
      textVal = pickRawStr(renderedArgs["value"], selObj["value"]);
    }
  }

  return {
    action,
    ...(windowVal !== undefined ? { window: windowVal } : {}),
    ...(nameVal !== undefined ? { name: nameVal } : {}),
    ...(whichVal !== undefined ? { which: whichVal } : {}),
    ...(textVal !== undefined ? { text: textVal } : {}),
    ...(keysVal !== undefined ? { keys: keysVal } : {}),
    ...(amountVal !== undefined ? { amount: amountVal } : {}),
    ...(howVal !== undefined ? { how: howVal } : {}),
  };
}

export const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set<string>(Object.values(TOOLS));

/**
 * Decides exactly which tool a step calls and with what input. The runner judges and asks
 * about this invocation, and the daemon executor runs this same object: nothing is merged
 * into it afterwards, so what was approved is what runs. Steps whose tool or action is not
 * known are refused here rather than handed on. A step that names nothing to run at all
 * (no tool, command or action) is marked `nothingToRun`: the runner lets its executor decide
 * (the daemon's refuses it; a simulating one does nothing).
 */
export function planWorkflowStepInvocation(
  workflowId: string,
  step: WorkflowStep,
  renderedArgs: Readonly<Record<string, string | number | boolean>>,
  renderedAction: string | undefined,
  renderedCommand: string | undefined,
):
  | { ok: true; invocation: WorkflowStepInvocation }
  | { ok: false; reason: string; nothingToRun?: true } {
  const why = `workflow:${workflowId}:${step.id}`;
  const toolName = step.tool;
  if (toolName?.startsWith("mcp:") || toolName?.startsWith("plugin:")) {
    return { ok: true, invocation: { tool: toolName, input: { ...renderedArgs } } };
  }
  if (toolName) {
    if (!KNOWN_TOOL_NAMES.has(toolName)) {
      return {
        ok: false,
        reason: `Workflow step "${step.id}" cannot execute: unknown tool "${toolName}".`,
      };
    }
    const input: Record<string, unknown> = { ...renderedArgs };
    if (toolName === TOOLS.runCommand) {
      if (typeof input["command"] !== "string" && renderedCommand) {
        input["command"] = renderedCommand;
      }
      if (typeof input["why"] !== "string" || !input["why"].trim()) {
        input["why"] = why;
      }
      return { ok: true, invocation: { tool: toolName, input } };
    }
    if (toolName === TOOLS.operate) {
      const actionStr =
        typeof input["action"] === "string" && input["action"].trim()
          ? input["action"].trim()
          : renderedAction?.trim();
      if (!actionStr) {
        return {
          ok: false,
          reason: `Workflow step "${step.id}" cannot execute: operate step has no action.`,
        };
      }
      if (!OPERATE_ACTION_SET.has(actionStr)) {
        return {
          ok: false,
          reason: `Workflow step "${step.id}" cannot execute: unsupported action "${actionStr}" for ${TOOLS.operate}.`,
        };
      }
      return {
        ok: true,
        invocation: {
          tool: toolName,
          input: normalizeOperateStepInput(step, renderedArgs, actionStr),
        },
      };
    }
    if (renderedAction && typeof input["action"] !== "string") {
      input["action"] = renderedAction;
    }
    return { ok: true, invocation: { tool: toolName, input } };
  }
  if (renderedCommand && renderedCommand.trim().length > 0) {
    return {
      ok: true,
      invocation: {
        tool: TOOLS.runCommand,
        input: {
          ...renderedArgs,
          command: renderedCommand,
          why:
            typeof renderedArgs["why"] === "string" && renderedArgs["why"].trim()
              ? renderedArgs["why"]
              : why,
        },
      },
    };
  }
  const effectiveAction = renderedAction?.trim();
  if (effectiveAction && OPERATE_ACTION_SET.has(effectiveAction)) {
    return {
      ok: true,
      invocation: {
        tool: TOOLS.operate,
        input: normalizeOperateStepInput(step, renderedArgs, effectiveAction),
      },
    };
  }
  if (effectiveAction) {
    return {
      ok: false,
      reason: `Workflow step "${step.id}" cannot execute: unsupported action "${effectiveAction}" without a tool or command.`,
    };
  }
  return {
    ok: false,
    nothingToRun: true,
    reason: `Workflow step "${step.id}" cannot execute: missing tool, command, or supported UI action.`,
  };
}

/** The invocation in full, for the approval question: tool, then every field as JSON. */
export function describeWorkflowInvocation(invocation: WorkflowStepInvocation): string {
  const fields = Object.entries(invocation.input).map(
    ([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`,
  );
  return fields.length > 0 ? `${invocation.tool}: ${fields.join(" ")}` : invocation.tool;
}

/** What the user is shown for a step: its invocation, or for an empty step, its bare args. */
export function describeStepSubject(subject: WorkflowStepInvocation): string {
  if (subject.tool) return describeWorkflowInvocation(subject);
  const fields = Object.entries(subject.input).map(
    ([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`,
  );
  return `(no tool, command or supported action)${fields.length > 0 ? `: ${fields.join(" ")}` : ""}`;
}

export function invocationFingerprint(invocation: WorkflowStepInvocation): string {
  return createHash("sha256")
    .update(canonicalBytes({ tool: invocation.tool, input: invocation.input }))
    .digest("hex");
}

/** Same call, same input: the tool name and the input in canonical JSON. */
export function invocationCallKey(tool: string, input: unknown): string {
  return `${tool}\u0000${canonicalBytes(input).toString("utf8")}`;
}

/**
 * An approval function that allows exactly the steps whose content-bound key is listed, and
 * asks `fallback` about every other step. A step's `approvalKey` is always a content-bound
 * key, so a bare step id in the list matches nothing.
 */
export function approveStepForKeys(
  keys: readonly string[],
  fallback: StepApprovalFn,
): StepApprovalFn {
  const allowedKeys = new Set(keys);
  return async (ctx) => (allowedKeys.has(ctx.approvalKey) ? true : fallback(ctx));
}

/** True for a key from `workflow.preview` (`<index>:<stepId>@<digest>`), not a bare step id. */
export function isStepApprovalKey(value: string): boolean {
  return /^\d+:.+@[0-9a-f]{24}$/.test(value);
}

/**
 * Renders a step with these parameters and plans what it would run. `subject` is what an
 * approval key is computed over: the planned invocation, or for a step that names nothing to
 * run, its bare args. `subject` is null when the step is refused outright.
 */
export function renderStepPlan(
  workflowId: string,
  step: WorkflowStep,
  params: Readonly<Record<string, unknown>>,
): {
  renderedArgs: Record<string, string | number | boolean>;
  renderedAction?: string;
  renderedCommand?: string;
  plan: ReturnType<typeof planWorkflowStepInvocation>;
  invocation: WorkflowStepInvocation | null;
  subject: WorkflowStepInvocation | null;
} {
  const renderedArgs = validateAndSubstituteArgs(step, params);
  const renderedAction = step.action
    ? substituteTemplateString(step.action, step.id, params)
    : undefined;
  const renderedCommand = step.command
    ? substituteTemplateString(step.command, step.id, params)
    : undefined;
  const plan = planWorkflowStepInvocation(
    workflowId,
    step,
    renderedArgs,
    renderedAction,
    renderedCommand,
  );
  const invocation = plan.ok ? plan.invocation : null;
  const subject =
    invocation ?? (plan.ok || plan.nothingToRun ? { tool: "", input: { ...renderedArgs } } : null);
  return {
    renderedArgs,
    ...(renderedAction !== undefined ? { renderedAction } : {}),
    ...(renderedCommand !== undefined ? { renderedCommand } : {}),
    plan,
    invocation,
    subject,
  };
}

/**
 * Names one step of one workflow with one exact content: `<index>:<stepId>@<digest>`. An
 * approval given with this key covers that step and no other, and stops covering it as soon
 * as what it would run changes (other parameters, an edited or repaired step).
 */
export function workflowStepApprovalKey(
  workflowId: string,
  stepIndex: number,
  stepId: string,
  invocation: WorkflowStepInvocation,
): string {
  const digest = createHash("sha256")
    .update(
      canonicalBytes({
        workflowId,
        stepIndex,
        stepId,
        invocation: invocationFingerprint(invocation),
      }),
    )
    .digest("hex")
    .slice(0, 24);
  return `${stepIndex}:${stepId}@${digest}`;
}

export function mergeStringArrayUnion(
  a?: readonly string[],
  b?: readonly string[],
): string[] | undefined {
  if (!a && !b) return undefined;
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}

export function mergePolicyContext(
  base: PolicyContext,
  override?: PolicyContext,
  extraReadOutsideText = false,
  fallbackWorkspace?: string,
): PolicyContext {
  const handsOff = Boolean(base.handsOff || override?.handsOff);
  const readOutsideText = Boolean(
    base.readOutsideText || override?.readOutsideText || extraReadOutsideText,
  );
  const visualTaint = Boolean(base.visualTaint || override?.visualTaint);
  const away = Boolean(base.away || override?.away);
  const mcpSchemasOffered = Boolean(base.mcpSchemasOffered || override?.mcpSchemasOffered);
  const maySeeScreen = away
    ? false
    : override?.maySeeScreen !== undefined && base.maySeeScreen !== undefined
      ? base.maySeeScreen && override.maySeeScreen
      : (override?.maySeeScreen ?? base.maySeeScreen);
  const privateDirs = mergeStringArrayUnion(base.privateDirs, override?.privateDirs);
  const protectedFiles = mergeStringArrayUnion(base.protectedFiles, override?.protectedFiles);
  const ownApps = mergeStringArrayUnion(base.ownApps, override?.ownApps);
  const isKnownAddress =
    base.isKnownAddress && override?.isKnownAddress
      ? (url: string) => Boolean(base.isKnownAddress?.(url) && override.isKnownAddress?.(url))
      : (override?.isKnownAddress ?? base.isKnownAddress);
  const sight =
    base.sight && override?.sight
      ? {
          isVisuallyTainted: () =>
            Boolean(base.sight?.isVisuallyTainted() || override.sight?.isVisuallyTainted()),
        }
      : (override?.sight ?? base.sight);

  return {
    ...base,
    ...override,
    workspace: base.workspace || override?.workspace || fallbackWorkspace || "",
    home: override?.home ?? base.home,
    handsOff,
    readOutsideText,
    visualTaint,
    away,
    mcpSchemasOffered,
    ...(maySeeScreen !== undefined ? { maySeeScreen } : {}),
    ...(privateDirs ? { privateDirs } : {}),
    ...(protectedFiles ? { protectedFiles } : {}),
    ...(ownApps ? { ownApps } : {}),
    ...(isKnownAddress ? { isKnownAddress } : {}),
    ...(sight ? { sight } : {}),
  };
}
