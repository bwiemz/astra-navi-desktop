import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { defineChatSessionFunction } from "./toolFunction.ts";
import { listApps, openApp, openTarget, rankApps } from "./apps.ts";
import { resolveToolPath, TOOLS } from "./permissions.ts";
import type { PluginRegistry } from "./pluginSdk.ts";
import {
  BATCH_ORGANIZE_SCOPES,
  createBridgeOfficerTools,
  executeBatchOrganize,
  planBatchOrganize,
} from "./agentTools/batchOrganize.ts";
import {
  describeLinks,
  looksLikeFailedResult,
  SPOKE_OVER_GATE_REASON,
} from "./agentTools/constants.ts";
import {
  guardedImpl,
  noteScreenSeenImpl,
} from "./agentTools/gate.ts";
import { createMemoryAndSkillTools } from "./agentTools/memoryAndDesktopTools.ts";
import {
  ambiguousPluginToolNames,
  createPluginToolsImpl,
  pluginExecutorKey,
} from "./agentTools/pluginTools.ts";
import type {
  BatchOrganizeMove,
  BatchOrganizeOptions,
  BatchOrganizePlan,
  BatchOrganizeResult,
  BatchOrganizeScope,
  BatchOrganizeSkipped,
  BridgeOfficerToolDeps,
  PluginToolExecutor,
  ToolHost,
  WebAccess,
} from "./agentTools/types.ts";
import { createWorkspaceAndWebTools } from "./agentTools/workspaceTools.ts";

export {
  ambiguousPluginToolNames,
  BATCH_ORGANIZE_SCOPES,
  createBridgeOfficerTools,
  describeLinks,
  executeBatchOrganize,
  looksLikeFailedResult,
  planBatchOrganize,
  pluginExecutorKey,
  SPOKE_OVER_GATE_REASON,
};

export type {
  BatchOrganizeMove,
  BatchOrganizeOptions,
  BatchOrganizePlan,
  BatchOrganizeResult,
  BatchOrganizeScope,
  BatchOrganizeSkipped,
  BridgeOfficerToolDeps,
  PluginToolExecutor,
  ToolHost,
  WebAccess,
};

export function noteScreenSeen(
  ...args: Parameters<typeof noteScreenSeenImpl>
): ReturnType<typeof noteScreenSeenImpl> {
  return noteScreenSeenImpl(...args);
}

export function guarded<Input>(
  host: ToolHost,
  toolName: string,
  activity: (input: Input) => string,
  run: (input: Input) => Promise<string>,
): (input: Input) => Promise<string> {
  return guardedImpl<Input>(host, toolName, activity, run);
}

export function createTools(host: ToolHost): ChatSessionModelFunctions {
  return {
    ...createWorkspaceAndWebTools(host),
    ...createMemoryAndSkillTools(host),
    [TOOLS.findApps]: defineChatSessionFunction({
      description:
        "Look up applications installed on this computer by name or purpose. Returns ids for open_app.",
      params: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      handler: guarded<{ query: string }>(
        host,
        TOOLS.findApps,
        () => "Looking through your apps",
        async (input) => {
          const matches = rankApps(await listApps(), input.query);
          if (matches.length === 0) return "No installed application matches that.";
          return matches
            .map((app) => `${app.id}: ${app.name}${app.description ? ` (${app.description})` : ""}`)
            .join("\n");
        },
      ),
    }),

    [TOOLS.openApp]: defineChatSessionFunction({
      description: "Start an installed application. Takes an id returned by find_apps.",
      params: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      handler: guarded<{ id: string }>(
        host,
        TOOLS.openApp,
        () => "Opening an app",
        async (input) => {
          const run = () => openApp(input.id);
          const app = await (host.presence?.launch({ appId: input.id }, run) ?? run());
          return `Started ${app.name}.`;
        },
      ),
    }),

    [TOOLS.open]: defineChatSessionFunction({
      description:
        "Open a file, a folder or a web address with the desktop's default application for it.",
      params: {
        type: "object",
        properties: {
          target: { type: "string", description: "An absolute path or an http(s) address." },
        },
        required: ["target"],
      },
      handler: guarded<{ target: string }>(
        host,
        TOOLS.open,
        () => "Opening that",
        async (input) => {
          const resolved = /^https?:\/\//i.test(input.target)
            ? input.target
            : await resolveToolPath(input.target, host.policy());
          await (host.presence?.launch({}, () => openTarget(resolved)) ?? openTarget(resolved));
          return `Opened ${resolved}.`;
        },
      ),
    }),
  };
}

export function createPluginTools(
  host: ToolHost,
  registry: PluginRegistry,
  executors: ReadonlyMap<string, PluginToolExecutor>,
): ChatSessionModelFunctions {
  return createPluginToolsImpl(host, registry, executors);
}
