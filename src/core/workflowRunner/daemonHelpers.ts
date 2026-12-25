import { AsyncLocalStorage } from "node:async_hooks";
import { homedir } from "node:os";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import { desktopLayout } from "../desktop.ts";
import type { Machine } from "../fleet.ts";
import { forgetListed } from "../operateRules.ts";
import { deckLogFile } from "../paths.ts";
import type { PolicyContext } from "../permissions.ts";
import { resolvePluginTool } from "../pluginSdk.ts";
import {
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "../privacyDefaults.ts";
import { isLocalOnlyLocality } from "../providers/types.ts";
import { cardFacts } from "../questionFacts.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  proposeMemoryRepairPatch,
  type ObservedGuiState,
  type ObservedUiElement,
} from "../vigilEfsmRepair.ts";
import type { WorkflowSpec, WorkflowStep } from "../workflowRecorder.ts";
import {
  RepairModelUnavailableError,
  type ExternalStepRecord,
  type RepairApprovalFn,
  type RepairModelFn,
  type StepApprovalFn,
  type WorkflowRunnerOptions,
} from "./types.ts";

export const principalContextStore = new AsyncLocalStorage<{ principal?: string }>();

export const DAEMON_STEP_FAILED_RE =
  /^(?:That failed:|Not saved\b|Not run\b|Not done\.|The user said no|Too many steps|Refused\b|Exit code \S+ \(failed\)|It was stopped after running too long|No open window matches|That window is gone|Nothing was (?:set|added|removed|listed|closed|changed|copied|pressed|clicked|typed|filled in|sent|scrolled|heard)|That time could not be understood|No player is open|No running mission|Nothing running has the id|No memory has the id|No installed application matches|There is nothing unused|No phone is (?:paired|in reach)|No machine is called|No other machines have been added|No control matches|Several controls match|This program does not describe)/;

export function buildDaemonPolicyContext(daemon: AstraDaemon): PolicyContext {
  const cfg = daemon.getConfigStore().value;
  const env = daemon.getEnvironment();
  const fleet = daemon.getFleet();
  const mcpHub = daemon.getMcpHub();
  const safety = daemon.getSafetyHandle();
  const adapter = daemon.getPlatformAdapter();
  const reach = daemon.getReach();
  const principal = principalContextStore.getStore()?.principal;
  const workspace = daemon.getWorkspaceDir();
  const home = env?.home ?? homedir();
  const handsOff = cfg.handsOff;

  return {
    workspace,
    home,
    privateDirs: daemon.getPrivateDirs(),
    handsOff,
    sight: daemon.getSight() ?? undefined,
    maySeeScreen: cfg.sight.withoutAsking,
    pictureModel: () => daemon.getSight()?.pictureModelState() ?? "here",
    userAddress: cfg.character.userAddress,
    protectedFiles: [deckLogFile(workspace)],
    // The daemon's one sequence guard, under no session: a step of a run in the background
    // is judged against everything read of late, and what it reads stands against her
    // conversation too (see `ToolSequenceGuard`).
    sequenceGuard: daemon.getSequenceGuard(),
    pluginAction: (toolName: string) => daemon.pluginActionTraitsFor(toolName),
    ...(adapter
      ? { windows: async () => (await adapter.windowManager.layout()).windows }
      : reach
        ? { windows: async () => (await desktopLayout(reach.handsServices.scriptDir)).windows }
        : {}),
    ownApps: reach?.handsServices.ownApps ?? ["Astra Navi", "astra-navi-desktop", "ai-chan-desktop"],
    ...(fleet
      ? {
          findMachine: (name: string) => fleet.find(name) as Machine,
          machines: () => fleet.machines(),
        }
      : {}),
    ...(mcpHub
      ? {
          mcpAnnotations: (toolName: string) => mcpHub.annotationsForTool(toolName),
          // Judged in the context of the call: a step after outside text, or after a picture
          // of the screen, is asked about as the same call is in her conversation.
          mcpPolicy: mcpHub.policyHook(() => ({
            workspace,
            handsOff,
            sequenceGuard: daemon.getSequenceGuard(),
            ...(principal ? { principal } : {}),
            ...(safety?.grantStore ? { capabilityGrants: safety.grantStore } : {}),
          })),
        }
      : {}),
    ...(safety?.grantStore ? { capabilityGrants: safety.grantStore } : {}),
    ...(principal ? { principal } : {}),
  };
}

export interface StepCardRequest {
  workflow: WorkflowSpec;
  step: WorkflowStep;
  stepIndex: number;
  title: string;
  command: string;
  reason: string;
  sensitive: boolean;
  signal?: AbortSignal;
}

/**
 * The same question, with who answered: `nobody` when it could not be shown or nobody gave an
 * answer (her action record then says refused, not that the user said no).
 */
export async function putStepToUser(
  daemon: AstraDaemon,
  card: StepCardRequest,
): Promise<"yes" | "no" | "nobody"> {
  const uiBridge = daemon.getUiBridge();
  if (!uiBridge.onAskUserStep) {
    return "nobody";
  }
  const answer = await uiBridge.onAskUserStep(
    {
      id: `wf-${card.workflow.id}-${card.step.id}-${card.stepIndex}`,
      missionId: card.workflow.id,
      mission: card.workflow.name,
      step: card.stepIndex + 1,
      steps: card.workflow.steps.length,
      title: card.title,
      where: "here",
      command: card.command,
      reason: card.reason,
      askedAt: new Date().toISOString(),
      facts: cardFacts(card),
    },
    card.sensitive,
    card.signal ?? new AbortController().signal,
  );
  return answer === true ? "yes" : answer === false ? "no" : "nobody";
}

/**
 * Puts one workflow action to the user through the daemon's approval card. Only an explicit
 * yes allows; no card handler, an away caller, or any other answer is a no.
 */
export async function askDaemonUserAboutStep(
  daemon: AstraDaemon,
  card: StepCardRequest,
): Promise<boolean> {
  return (await putStepToUser(daemon, card)) === "yes";
}

export function buildDaemonInteractiveApproveStep(daemon: AstraDaemon): StepApprovalFn {
  return async (ctx) => {
    const verdictReason =
      "reason" in ctx.verdict ? ctx.verdict.reason : "Step requires explicit approval.";
    const verdictSensitive =
      "sensitive" in ctx.verdict ? Boolean(ctx.verdict.sensitive) : false;
    // The card shows the exact call (tool, target window, text) as `command`, and the
    // plain question the tool itself would ask, so nothing that runs is left out.
    const plain = [ctx.summary.title, ctx.summary.detail, ctx.summary.note]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join(" — ");
    const answer = await putStepToUser(daemon, {
      workflow: ctx.workflow,
      step: ctx.step,
      stepIndex: ctx.stepIndex,
      title: `Workflow step "${ctx.step.id}" (${ctx.invocation?.tool ?? "nothing to run"})`,
      command: ctx.exactAction,
      reason: plain ? `${plain}\n${verdictReason}` : verdictReason,
      sensitive: verdictSensitive,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    if (answer === "nobody") ctx.noteNobodyToAsk?.();
    return answer === "yes";
  };
}

/**
 * Interactive O-5 human diff confirmation gate for daemon-repaired workflow steps.
 * Always fails closed during Hands-Off mode or when no human confirmation surface is open.
 */
export function buildDaemonInteractiveApproveRepair(daemon: AstraDaemon): RepairApprovalFn {
  return async (ctx) => {
    if (daemon.getConfigStore().value.handsOff) {
      return false;
    }
    const stepIndex = Math.max(
      0,
      ctx.workflow.steps.findIndex((s) => s.id === ctx.originalStep.id),
    );
    const safeAction = withoutSecrets(
      ctx.exactAction ??
        ctx.patchedStep.tool ??
        ctx.patchedStep.action ??
        ctx.patchedStep.command ??
        "step",
    ).slice(0, 400);
    const safeDiff = withoutSecrets(
      ctx.diff ??
        `Repaired workflow step "${ctx.originalStep.id}" selector; confirm before executing or persisting.`,
    ).slice(0, 1200);
    const answer = await putStepToUser(daemon, {
      workflow: ctx.workflow,
      step: ctx.patchedStep,
      stepIndex,
      title: `Approve repaired step "${ctx.originalStep.id}"`,
      command: safeAction,
      reason: safeDiff,
      sensitive: true,
    });
    return answer === "yes";
  };
}

/**
 * Default read-only live GUI state observer for `VigilEfsmShield` and zero-LLM `MemoryRepair`
 * (`H2.1b`). Queries `PlatformAdapter.windowManager.layout()` and `accessibilityTree.controls(...)`
 * strictly for GUI steps, failing closed on Hands-Off, vault-lock, `ExclusionPolicy`, or
 * private/banking windows.
 */
export function createDaemonGuiStateObserver(
  daemon: AstraDaemon,
): NonNullable<WorkflowRunnerOptions["observeGuiState"]> {
  return async (ctx) => {
    const hasExecutableAction = Boolean(
      ctx.step.action?.trim() || ctx.step.tool?.trim() || ctx.step.command?.trim(),
    );
    if (!hasExecutableAction) return null;
    const isGuiStep =
      ctx.step.tier === "accessibility" ||
      ctx.step.tier === "screenshot" ||
      ctx.step.selector !== undefined ||
      ctx.step.preCheck?.kind === "selector_present";
    if (!isGuiStep) return null;
    if (daemon.getConfigStore().value.handsOff || daemon.isLocked()) return null;

    const adapter = daemon.getPlatformAdapter();
    if (!adapter) return null;

    try {
      const layout = await adapter.windowManager.layout();
      const openWindows = layout.windows.filter((w) => !w.minimized);
      const selObj =
        typeof ctx.step.selector === "object" && ctx.step.selector !== null
          ? ctx.step.selector
          : null;
      const wantedWin =
        typeof selObj?.["window"] === "string" ? selObj["window"].trim().toLowerCase() : "";
      const wantedApp =
        typeof selObj?.["app"] === "string" ? selObj["app"].trim().toLowerCase() : "";
      let target = openWindows.find((w) => w.active) ?? null;
      if (wantedWin || wantedApp) {
        target =
          openWindows.find((w) => {
            const app = w.app.toLowerCase();
            const title = w.title.toLowerCase();
            const winOk = !wantedWin || title.includes(wantedWin) || app.includes(wantedWin);
            const appOk = !wantedApp || app.includes(wantedApp);
            return winOk && appOk;
          }) ?? null;
      }
      if (!target) return null;

      if (
        isPrivateAppName(target.app) ||
        isPrivateWindowTitle(target.title) ||
        isBankingWindowTitle(target.title)
      ) {
        return null;
      }
      const excl = daemon.getMemoryStore()?.getExclusionPolicy() ?? null;
      if (excl?.isExcluded({ app: target.app, title: target.title })) {
        return null;
      }

      const observed: ObservedGuiState = {
        activeApp: target.app,
        windowTitle: target.title,
      };
      if (typeof target.pid === "number" && target.pid > 0) {
        try {
          const list = await adapter.accessibilityTree
            .controls({
              pid: target.pid,
              title: target.title,
              app: target.app,
            })
            // RB56: a watch's reading, never shown to her, and it renumbered the helper's list.
            .finally(forgetListed);
          if (list && Array.isArray(list.controls)) {
            observed.availableElements = list.controls
              .filter((c) => !c.hidden)
              .slice(0, 120)
              .map(
                (c): ObservedUiElement => ({
                  role: c.kind || "control",
                  name: c.name || "",
                  ...(c.value ? { text: c.value } : {}),
                  window: target.title,
                  app: target.app,
                }),
              );
          }
        } catch {
          // Preserve activeApp + windowTitle for Vigil EFSM app/window checks when AT-SPI/UIA is unavailable.
        }
      }
      return observed;
    } catch {
      return null;
    }
  };
}

/**
 * Bounded H2.1b daemon workflow repair model:
 * 1. Tries zero-LLM deterministic `MemoryRepair` surgical selector patching against live
 *    observed UI accessibility cues first.
 * 2. Falls back ONLY to a strictly local loaded engine (`sideQuestion`) for selector/waitMs
 *    patches on GUI steps — never sending workflow data off-machine and failing closed during
 *    Hands-Off mode. Every returned patch is still validated by `applyValidatedRepairPatch`
 *    and gated by `approveRepair` (O-5).
 */
export function createDaemonBoundedRepairModel(daemon: AstraDaemon): RepairModelFn {
  return async (ctx) => {
    if (daemon.getConfigStore().value.handsOff) {
      throw new RepairModelUnavailableError("Hands-off mode blocks workflow repair.");
    }
    const observed = ctx.observedGuiState?.availableElements;
    if (observed && observed.length > 0) {
      const proposal = proposeMemoryRepairPatch(ctx.step, observed);
      if (proposal.ok && proposal.patchedSelector) {
        return { selector: proposal.patchedSelector };
      }
    }

    const isGuiSelectorStep =
      ctx.step.selector !== undefined ||
      ctx.step.preCheck?.kind === "selector_present" ||
      ctx.step.tier === "accessibility" ||
      ctx.step.tier === "screenshot";
    if (!isGuiSelectorStep) {
      throw new RepairModelUnavailableError(
        "Daemon bounded repair only patches drifted GUI selectors or wait thresholds.",
      );
    }

    const engine = daemon.getEngine();
    if (!engine || !engine.isLoaded()) {
      throw new RepairModelUnavailableError("No local model loaded for bounded workflow repair.");
    }
    const eff = engine.effectiveLocality();
    if (eff.leavesMachine || (!engine.isLocalModelLoaded() && !isLocalOnlyLocality(eff.scope))) {
      throw new RepairModelUnavailableError(
        `Refusing off-machine daemon repair call (scope=${eff.scope}).`,
      );
    }

    const scrubbedStep = withoutSecrets(
      JSON.stringify({
        id: ctx.step.id,
        tier: ctx.step.tier,
        selector: ctx.step.selector ?? null,
        preCheck: ctx.step.preCheck ?? null,
        failureReason: ctx.failureReason,
        rootCause: ctx.rootCause?.recommendation ?? null,
      }),
    ).slice(0, 1500);
    const instructions =
      "You repair ONLY drifted GUI selector cues on a single desktop workflow step. " +
      'Return strict JSON with only allowed key: {"selector": {...}}. ' +
      "Never change tool, action, command, app, window, host, origin, or capability.";
    const reply = await engine.sideQuestion(instructions, scrubbedStep);
    if (!reply || !reply.trim()) {
      throw new RepairModelUnavailableError("Local bounded repair returned an empty patch.");
    }
    return reply;
  };
}

/**
 * How an MCP or plugin step is written in her action record: the server or plugin and the
 * tool, and the names of what it was given. Never the values, which may hold a token.
 */
export function describeExternalStep(
  daemon: AstraDaemon,
  tool: string,
  input: Readonly<Record<string, unknown>>,
): string {
  const names = Object.keys(input)
    .sort()
    .slice(0, 12)
    .map((name) => name.slice(0, 40));
  const given = names.length > 0 ? `given ${names.join(", ")}` : "given nothing";
  if (tool.startsWith("mcp:")) {
    const rest = tool.slice("mcp:".length);
    const dot = rest.indexOf(".");
    const server = dot > 0 ? rest.slice(0, dot) : rest;
    const name = dot > 0 ? rest.slice(dot + 1) : "";
    return `MCP server ${server}, tool ${name || "(none)"}; ${given} (workflow step)`;
  }
  const resolved = resolvePluginTool(
    daemon.getPluginRegistry()?.listApprovedDeclaredTools() ?? [],
    tool,
  );
  return resolved.ok
    ? `plugin ${resolved.tool.pluginId}, tool ${resolved.tool.spec.name}; ${given} (workflow step)`
    : `plugin tool ${tool}, not one approved plugin's; ${given} (workflow step)`;
}

/** Writes an MCP or plugin workflow step to her action record (see `describeExternalStep`). */
export function recordExternalStepIn(daemon: AstraDaemon, record: ExternalStepRecord): void {
  daemon.getActionLog()?.add({
    at: new Date().toISOString(),
    tool: record.tool,
    detail: describeExternalStep(daemon, record.tool, record.input),
    outcome: record.outcome,
    asked: record.asked,
    by: "system",
    ...(record.dryRun === true ? { dryRun: true } : {}),
  });
}
