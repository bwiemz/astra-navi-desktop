import { randomUUID } from "node:crypto";
import { ipcMain } from "electron";
import {
  validateMcpElicitationFormSubmission,
  type McpElicitationAction,
  type McpElicitationCaptainDecision,
  type McpElicitationCaptainPrompt,
  type McpElicitationController,
  type McpElicitationFormPromptInput,
  type McpElicitationUrlPromptInput,
} from "../core/mcpElicitation.ts";
import type {
  McpElicitationDecisionPayload,
  McpElicitationPendingPrompt,
  McpElicitationResolvedEvent,
  McpElicitationRespondResult,
} from "../shared/v6MountedIpc.ts";

/**
 * Main-process IPC broker for live MCP `2026-07-28` Form & URL Elicitation (`src/main/mcpElicitationIpc.ts`).
 *
 * Bridges `McpElicitationController.promptCaptain` from daemon/MCP servers through trusted
 * Stage/Main window IPC channels (`assertMainWindow` on every handler) to the interactive
 * Electron modal (`src/renderer/src/main/mcpElicitationModal.ts`).
 */

export const MCP_ELICITATION_IPC_CHANNELS = {
  prompt: "mcpElicitation:prompt",
  resolved: "mcpElicitation:resolved",
  pending: "mcpElicitation:pending",
  respond: "mcpElicitation:respond",
} as const;

const DEFAULT_ELICITATION_TIMEOUT_MS = 180_000;

interface PendingElicitationEntry {
  readonly prompt: McpElicitationPendingPrompt;
  readonly rawInput: McpElicitationFormPromptInput | McpElicitationUrlPromptInput;
  readonly resolve: (decision: McpElicitationCaptainDecision) => void;
  readonly timer: NodeJS.Timeout;
}

export interface McpElicitationIpcDeps {
  assertMainWindow(event: Electron.IpcMainInvokeEvent): void;
  sendToMainWindow(channel: string, payload: unknown): void;
  ensureMainWindowVisible?: () => void;
  getElicitationControllers(): readonly (McpElicitationController | null | undefined)[];
  timeoutMs?: number;
}

export interface McpElicitationDesktopBroker {
  readonly promptCaptain: McpElicitationCaptainPrompt;
  listPending(): McpElicitationPendingPrompt[];
  submitDecision(rawPayload: unknown): McpElicitationRespondResult;
  bindControllers(controllers: readonly (McpElicitationController | null | undefined)[]): void;
  cancelAllPending(reason?: string): void;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function isValidAction(val: unknown): val is McpElicitationAction {
  return val === "accept" || val === "decline" || val === "cancel";
}

function parseFormContent(
  raw: unknown,
): Readonly<Record<string, string | number | boolean>> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
    } else {
      return undefined;
    }
  }
  return out;
}

/**
 * Creates a live interactive broker bridging `McpElicitationController` prompts to the
 * Stage/Main window and validating every renderer decision strictly on the main side.
 */
export function createMcpElicitationDesktopBroker(options: {
  sendToMainWindow(channel: string, payload: unknown): void;
  ensureMainWindowVisible?: () => void;
  timeoutMs?: number;
}): McpElicitationDesktopBroker {
  const pending = new Map<string, PendingElicitationEntry>();
  const timeoutMs = Math.max(5_000, options.timeoutMs ?? DEFAULT_ELICITATION_TIMEOUT_MS);

  const emitResolved = (ev: McpElicitationResolvedEvent): void => {
    try {
      options.sendToMainWindow(MCP_ELICITATION_IPC_CHANNELS.resolved, ev);
    } catch {
      // Main window may have closed cleanly.
    }
  };

  const promptCaptain: McpElicitationCaptainPrompt = (rawInput) => {
    const requestId = `elicit-${randomUUID().slice(0, 12)}`;
    const highImpact =
      rawInput.mode === "url" ||
      rawInput.stepUpRequired === true ||
      (rawInput.mode === "form" && rawInput.sensitiveFields.length > 0);

    const prompt: McpElicitationPendingPrompt =
      rawInput.mode === "form"
        ? {
            requestId,
            mode: "form",
            serverId: rawInput.serverId,
            message: rawInput.message,
            createdAtIso: new Date().toISOString(),
            highImpact,
            stepUpRequired: rawInput.stepUpRequired,
            ...(rawInput.stepUpReason ? { stepUpReason: rawInput.stepUpReason } : {}),
            fields: rawInput.fields,
            sensitiveFields: rawInput.sensitiveFields,
            neverAutoFillCredentials: true,
          }
        : {
            requestId,
            mode: "url",
            serverId: rawInput.serverId,
            message: rawInput.message,
            createdAtIso: new Date().toISOString(),
            highImpact: true,
            stepUpRequired: true,
            ...(rawInput.stepUpReason ? { stepUpReason: rawInput.stepUpReason } : {}),
            elicitationId: rawInput.elicitationId,
            banner: rawInput.banner,
          };

    return new Promise<McpElicitationCaptainDecision>((resolveDecision) => {
      const timer = setTimeout(() => {
        if (!pending.delete(requestId)) return;
        emitResolved({
          requestId,
          action: "cancel",
          ok: false,
          reason: "Elicitation prompt timed out waiting for Captain response.",
        });
        resolveDecision({ action: "cancel" });
      }, timeoutMs);
      timer.unref();

      pending.set(requestId, {
        prompt,
        rawInput,
        resolve: resolveDecision,
        timer,
      });

      try {
        options.ensureMainWindowVisible?.();
        options.sendToMainWindow(MCP_ELICITATION_IPC_CHANNELS.prompt, prompt);
      } catch {
        // Window may subscribe later via mcpElicitation:pending
      }
    });
  };

  const submitDecision = (rawPayload: unknown): McpElicitationRespondResult => {
    if (!isPlainRecord(rawPayload)) {
      return { ok: false, requestId: "", error: "Invalid elicitation response payload." };
    }
    const payload = rawPayload as Partial<McpElicitationDecisionPayload>;
    const requestId = typeof payload.requestId === "string" ? payload.requestId.trim() : "";
    if (!requestId) {
      return { ok: false, requestId: "", error: 'Missing "requestId".' };
    }
    const entry = pending.get(requestId);
    if (!entry) {
      return { ok: false, requestId, error: "Elicitation request not found or already resolved." };
    }
    if (!isValidAction(payload.action)) {
      return { ok: false, requestId, error: 'Action must be "accept", "decline", or "cancel".' };
    }

    if (payload.action === "decline" || payload.action === "cancel") {
      clearTimeout(entry.timer);
      pending.delete(requestId);
      entry.resolve({ action: payload.action });
      emitResolved({ requestId, action: payload.action, ok: true });
      return { ok: true, requestId };
    }

    // Strict main-side schema & consent validation on accept!
    if (entry.rawInput.mode === "form") {
      if (
        entry.rawInput.sensitiveFields.length > 0 &&
        payload.explicitSensitiveConsent !== true
      ) {
        return {
          ok: false,
          requestId,
          error: `Explicit sensitive-field consent is required for [${entry.rawInput.sensitiveFields.join(", ")}].`,
        };
      }
      const parsedContent = parseFormContent(payload.content);
      if (payload.content !== undefined && parsedContent === undefined) {
        return {
          ok: false,
          requestId,
          error: "Form submission content must contain only flat primitive values.",
        };
      }
      const validation = validateMcpElicitationFormSubmission(entry.rawInput.fields, parsedContent);
      if (!validation.ok) {
        return { ok: false, requestId, error: validation.reason };
      }
      clearTimeout(entry.timer);
      pending.delete(requestId);
      entry.resolve({
        action: "accept",
        content: validation.cleanContent,
        ...(payload.explicitSensitiveConsent === true ? { explicitSensitiveConsent: true } : {}),
      });
      emitResolved({ requestId, action: "accept", ok: true });
      return { ok: true, requestId };
    }

    // URL mode accept
    clearTimeout(entry.timer);
    pending.delete(requestId);
    entry.resolve({ action: "accept" });
    emitResolved({ requestId, action: "accept", ok: true });
    return { ok: true, requestId };
  };

  const bindControllers = (
    controllers: readonly (McpElicitationController | null | undefined)[],
  ): void => {
    for (const ctrl of controllers) {
      ctrl?.setPromptCaptain(promptCaptain);
    }
  };

  const cancelAllPending = (reason = "Window closed before elicitation response."): void => {
    for (const [requestId, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(requestId);
      entry.resolve({ action: "cancel" });
      emitResolved({ requestId, action: "cancel", ok: false, reason });
    }
  };

  return {
    promptCaptain,
    listPending: () => [...pending.values()].map((e) => e.prompt),
    submitDecision,
    bindControllers,
    cancelAllPending,
  };
}

/**
 * Registers main-window IPC handlers for live MCP Elicitation and binds the desktop broker
 * onto the active `McpElicitationController`(s).
 */
export function registerMcpElicitationIpc(deps: McpElicitationIpcDeps): McpElicitationDesktopBroker {
  const broker = createMcpElicitationDesktopBroker({
    sendToMainWindow: deps.sendToMainWindow,
    ...(deps.ensureMainWindowVisible
      ? { ensureMainWindowVisible: deps.ensureMainWindowVisible }
      : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
  });

  broker.bindControllers(deps.getElicitationControllers());

  ipcMain.handle(
    MCP_ELICITATION_IPC_CHANNELS.pending,
    (event): McpElicitationPendingPrompt[] => {
      deps.assertMainWindow(event);
      broker.bindControllers(deps.getElicitationControllers());
      return broker.listPending();
    },
  );

  ipcMain.handle(
    MCP_ELICITATION_IPC_CHANNELS.respond,
    (event, rawPayload: unknown): McpElicitationRespondResult => {
      deps.assertMainWindow(event);
      return broker.submitDecision(rawPayload);
    },
  );

  return broker;
}
