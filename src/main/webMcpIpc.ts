import { ipcMain } from "electron";
import type { ConfigStore } from "../core/config.ts";
import type { ExclusionPolicy } from "../core/exclusionPolicy.ts";
import { isBankingOrFinancialOrigin } from "../core/operateRules.ts";
import type { ActionPreview } from "../core/riskRules.ts";
import {
  buildWebMcpActionPreview,
  canonicalizeExactOrigin,
  type RawWebMcpToolDescriptor,
  type WebMcpApiSurface,
  type WebMcpKillSwitchState,
  type WebMcpRegisterPageToolsResult,
  type WebMcpSessionBinding,
} from "../core/webMcpBridge.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { RoomProtocolsController } from "../daemon/handlers/roomProtocolsHandlers.ts";
import type {
  WebMcpInspectorSnapshot,
  WebMcpPreviewActionRequest,
  WebMcpRegisterRequest,
} from "../shared/v61IfcWebMcpIpc.ts";

/**
 * Main-process IPC controller for the Workbench *Browser Tools* Inspector (`WebMCP` Chrome 150+).
 *
 * Guards every `ipcMain.handle` strictly with `isAuthorizedSender` (`fromWorkbenchWindow`),
 * routes through the daemon's `WebMcpPolicyBridge` (embedded or attached RPC), and enforces
 * banking/financial, `ExclusionPolicy`, and `handsOff` gates on origin approval changes.
 */

export const WEBMCP_IPC_CHANNELS = {
  status: "webmcp:status",
  registerPageTools: "webmcp:register-page-tools",
  disableMutations: "webmcp:disable-mutations",
  resetMutations: "webmcp:reset-mutations",
  setOriginApproved: "webmcp:set-origin-approved",
  previewToolAction: "webmcp:preview-tool-action",
} as const;

export interface WebMcpIpcDeps {
  readonly config: ConfigStore;
  readonly roomProtocols?: () => RoomProtocolsController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly exclusionPolicy?: () => ExclusionPolicy | null;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface WebMcpIpcController {
  registerIpc(): void;
  getStatus(): Promise<WebMcpInspectorSnapshot>;
  registerPageTools(rawInput: unknown): Promise<WebMcpRegisterPageToolsResult>;
  disableMutations(rawReason?: unknown): Promise<WebMcpKillSwitchState>;
  resetMutations(rawInput: unknown): Promise<WebMcpKillSwitchState>;
  setOriginApproved(rawInput: unknown): Promise<{
    ok: boolean;
    allowedOrigins: string[];
    error?: string;
  }>;
  previewToolAction(rawInput: unknown): Promise<{
    ok: boolean;
    actionPreview?: ActionPreview;
    error?: string;
  }>;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function emptyInspectorSnapshot(config: ConfigStore): WebMcpInspectorSnapshot {
  const allowedOrigins = (config.value.browser?.allowlist ?? [])
    .map((o) => canonicalizeExactOrigin(o))
    .filter((o): o is string => o !== null);
  return {
    killSwitch: {
      mutationsDisabled: false,
      reason: null,
      disabledAtMs: null,
      incidentCount: 0,
    },
    origins: [],
    registeredTools: [],
    allowedOrigins,
    taintState: {
      tainted: false,
      summary: "All WebMCP outputs are labeled untrusted_external in ShadowIfcTracker.",
      webMcpTaintEntries: 0,
    },
    handsOff: config.value.handsOff === true,
  };
}

export function createWebMcpIpc(deps: WebMcpIpcDeps): WebMcpIpcController {
  let registered = false;

  const assertTrusted = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.isAuthorizedSender(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const getStatus = async (): Promise<WebMcpInspectorSnapshot> => {
    const controller = deps.roomProtocols?.();
    if (controller) {
      return controller.getWebMcpBridge().getInspectorSnapshot();
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<WebMcpInspectorSnapshot>("webmcp.status", {});
    }
    return emptyInspectorSnapshot(deps.config);
  };

  const registerPageTools = async (rawInput: unknown): Promise<WebMcpRegisterPageToolsResult> => {
    if (!isPlainRecord(rawInput)) {
      return {
        ok: false,
        registeredTools: [],
        rejectedTools: [],
        schemaLevelTurnTaint: false,
        errorCode: "WEBMCP_ORIGIN_FORBIDDEN",
        reason: "Invalid WebMCP registration payload.",
      };
    }
    const req = rawInput as Partial<WebMcpRegisterRequest>;
    const binding = req.binding as WebMcpSessionBinding;
    const tools = Array.isArray(req.tools) ? (req.tools as RawWebMcpToolDescriptor[]) : [];
    const apiSurface =
      typeof req.apiSurface === "string" ? (req.apiSurface as WebMcpApiSurface) : undefined;
    const mergedBinding =
      binding && typeof binding === "object" && apiSurface && !binding.apiSurface
        ? { ...binding, apiSurface }
        : binding;

    const controller = deps.roomProtocols?.();
    if (controller) {
      return controller.getWebMcpBridge().registerPageTools(mergedBinding, tools);
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<WebMcpRegisterPageToolsResult>("webmcp.registerPageTools", {
        binding: mergedBinding,
        tools,
        ...(apiSurface ? { apiSurface } : {}),
      });
    }
    return {
      ok: false,
      registeredTools: [],
      rejectedTools: [],
      schemaLevelTurnTaint: false,
      errorCode: "WEBMCP_ORIGIN_FORBIDDEN",
      reason: "WebMCP daemon bridge is unavailable.",
    };
  };

  const disableMutations = async (rawReason?: unknown): Promise<WebMcpKillSwitchState> => {
    const reason =
      typeof rawReason === "string" && rawReason.trim()
        ? rawReason.trim().slice(0, 200)
        : "workbench_kill_switch";
    const controller = deps.roomProtocols?.();
    if (controller) {
      return controller.getWebMcpBridge().disableWebMcpMutations(reason);
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<WebMcpKillSwitchState>("webmcp.disableMutations", { reason });
    }
    return {
      mutationsDisabled: true,
      reason,
      disabledAtMs: Date.now(),
      incidentCount: 1,
    };
  };

  const resetMutations = async (rawInput: unknown): Promise<WebMcpKillSwitchState> => {
    const rec = isPlainRecord(rawInput) ? rawInput : {};
    const captainConfirmed = rec["captainConfirmed"] === true;
    const auditReason =
      typeof rec["auditReason"] === "string" && rec["auditReason"].trim()
        ? rec["auditReason"].trim().slice(0, 200)
        : "workbench_captain_reset";
    if (!captainConfirmed) {
      throw new Error("Refused WebMCP kill-switch reset without explicit Captain confirmation.");
    }
    const controller = deps.roomProtocols?.();
    if (controller) {
      return controller.getWebMcpBridge().resetWebMcpMutationsByCaptain({
        captainConfirmed: true,
        auditReason,
      });
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<WebMcpKillSwitchState>("webmcp.resetMutations", {
        captainConfirmed: true,
        auditReason,
      });
    }
    return {
      mutationsDisabled: false,
      reason: null,
      disabledAtMs: null,
      incidentCount: 0,
    };
  };

  const setOriginApproved = async (
    rawInput: unknown,
  ): Promise<{ ok: boolean; allowedOrigins: string[]; error?: string }> => {
    const rec = isPlainRecord(rawInput) ? rawInput : {};
    const rawOrigin = typeof rec["origin"] === "string" ? rec["origin"] : "";
    const approved = rec["approved"] === true;

    const attached = !deps.roomProtocols?.() ? deps.attachedClient?.() : null;
    if (attached) {
      return attached.call<{ ok: boolean; allowedOrigins: string[]; error?: string }>(
        "webmcp.setOriginApproved",
        { origin: rawOrigin, approved },
      );
    }

    if (deps.config.value.handsOff === true) {
      return {
        ok: false,
        allowedOrigins: [...(deps.config.value.browser?.allowlist ?? [])],
        error: "Hands-off mode is active; refusing to change WebMCP origin approval.",
      };
    }
    const canonical = canonicalizeExactOrigin(rawOrigin);
    if (!canonical) {
      return {
        ok: false,
        allowedOrigins: [...(deps.config.value.browser?.allowlist ?? [])],
        error: `Invalid WebMCP origin "${rawOrigin}". Only http:// or https:// origins are allowed.`,
      };
    }
    if (approved) {
      const parsed = new URL(canonical);
      if (isBankingOrFinancialOrigin(parsed.hostname)) {
        return {
          ok: false,
          allowedOrigins: [...(deps.config.value.browser?.allowlist ?? [])],
          error: `Refused banking/financial origin "${canonical}" for WebMCP.`,
        };
      }
      if (deps.exclusionPolicy?.()?.isExcluded({ url: canonical })) {
        return {
          ok: false,
          allowedOrigins: [...(deps.config.value.browser?.allowlist ?? [])],
          error: `Origin "${canonical}" is blocked by ExclusionPolicy.`,
        };
      }
    }
    const current = (deps.config.value.browser?.allowlist ?? [])
      .map((o) => canonicalizeExactOrigin(o) ?? o)
      .filter((o) => o.length > 0);
    const nextSet = new Set(current);
    if (approved) nextSet.add(canonical);
    else nextSet.delete(canonical);
    const nextAllowlist = [...nextSet];
    await deps.config.update({
      browser: {
        ...deps.config.value.browser,
        allowlist: nextAllowlist,
      },
    });
    return { ok: true, allowedOrigins: nextAllowlist };
  };

  const previewToolAction = async (
    rawInput: unknown,
  ): Promise<{ ok: boolean; actionPreview?: ActionPreview; error?: string }> => {
    const rec = isPlainRecord(rawInput) ? (rawInput as Partial<WebMcpPreviewActionRequest>) : {};
    const fullName = typeof rec.fullName === "string" ? rec.fullName.trim() : "";
    const args = isPlainRecord(rec.args) ? rec.args : {};
    if (!fullName) {
      return { ok: false, error: 'Missing WebMCP tool "fullName".' };
    }
    const controller = deps.roomProtocols?.();
    if (controller) {
      const tool = controller
        .getWebMcpBridge()
        .listRegisteredTools()
        .find((t) => t.fullName === fullName);
      if (!tool) {
        return { ok: false, error: `WebMCP tool "${fullName}" is not currently registered.` };
      }
      return { ok: true, actionPreview: buildWebMcpActionPreview(tool, args) };
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<{ ok: boolean; actionPreview?: ActionPreview; error?: string }>(
        "webmcp.previewAction",
        { fullName, args },
      );
    }
    return { ok: false, error: "WebMCP daemon bridge is unavailable." };
  };

  const registerIpc = (): void => {
    if (registered) return;
    registered = true;
    ipcMain.handle(WEBMCP_IPC_CHANNELS.status, (event) => {
      assertTrusted(event);
      return getStatus();
    });
    ipcMain.handle(WEBMCP_IPC_CHANNELS.registerPageTools, (event, rawInput: unknown) => {
      assertTrusted(event);
      return registerPageTools(rawInput);
    });
    ipcMain.handle(WEBMCP_IPC_CHANNELS.disableMutations, (event, rawReason?: unknown) => {
      assertTrusted(event);
      return disableMutations(rawReason);
    });
    ipcMain.handle(WEBMCP_IPC_CHANNELS.resetMutations, (event, rawInput: unknown) => {
      assertTrusted(event);
      return resetMutations(rawInput);
    });
    ipcMain.handle(WEBMCP_IPC_CHANNELS.setOriginApproved, (event, rawInput: unknown) => {
      assertTrusted(event);
      return setOriginApproved(rawInput);
    });
    ipcMain.handle(WEBMCP_IPC_CHANNELS.previewToolAction, (event, rawInput: unknown) => {
      assertTrusted(event);
      return previewToolAction(rawInput);
    });
  };

  return {
    registerIpc,
    getStatus,
    registerPageTools,
    disableMutations,
    resetMutations,
    setOriginApproved,
    previewToolAction,
  };
}
