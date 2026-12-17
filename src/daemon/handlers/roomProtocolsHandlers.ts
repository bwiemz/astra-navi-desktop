import type { ConfigStore } from "../../core/config.ts";
import type { ExclusionPolicy } from "../../core/exclusionPolicy.ts";
import {
  Matter14LocalController,
  type Matter14CommandName,
  type Matter14DeviceSpec,
} from "../../core/matter14Local.ts";
import type { McpHub } from "../../core/mcpClient.ts";
import { McpElicitationController } from "../../core/mcpElicitation.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import type { ToolSequenceGuard } from "../../core/riskRules.ts";
import { evaluateWasi03RuntimeCapability } from "../../core/wasi03Streams.ts";
import { probeWasmtime } from "../../core/wasmPluginHost.ts";
import {
  WebMcpPolicyBridge,
  type RawWebMcpToolDescriptor,
  type WebMcpSessionBinding,
} from "../../core/webMcpBridge.ts";
import {
  normalizeHardwareMuteState,
  WyomingMultiRoomRouter,
} from "../../core/wyomingMultiRoom.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Phase v5.2 Track 2 Daemon RPC Controller (`src/daemon/handlers/roomProtocolsHandlers.ts`).
 *
 * Keeps `src/daemon/runtime.ts` slim and cycle-free while exposing live runtime control for:
 * - Multi-Room Home Assistant Voice PE (`WyomingMultiRoomRouter` + electrical mute telemetry)
 * - Mature Matter 1.4 Local-LAN Controller (`Matter14LocalController`, Matter 1.5 cameras blocked)
 * - MCP `2026-07-28` Form & URL Elicitation (`McpElicitationController`)
 * - `WebMCP` (`navigator.modelContext`) Untrusted Policy Bridge (`WebMcpPolicyBridge`)
 * - WASI 0.3 (`Wasmtime 46+`) Chained Untrusted Connector Streams (`evaluateWasi03RuntimeCapability`)
 *
 * Strictly zero cold-boot side effects: all controllers instantiate lazily with zero network
 * sockets, zero timers, and zero subprocess probes at startup.
 */

export interface RoomProtocolsHandlerDeps {
  readonly config: ConfigStore;
  readonly getResourceGovernor: () => ResourceGovernor | null;
  readonly getMcpHub: () => McpHub | null;
  readonly getSequenceGuard: () => ToolSequenceGuard;
  readonly getExclusionPolicy: () => ExclusionPolicy | undefined;
}

export interface RoomProtocolsController {
  getWyomingRouter(): WyomingMultiRoomRouter;
  getMatterController(): Matter14LocalController;
  getWebMcpBridge(): WebMcpPolicyBridge;
  getElicitationController(): McpElicitationController;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

export function createRoomProtocolsHandlers(
  deps: RoomProtocolsHandlerDeps,
): RoomProtocolsController {
  let wyomingRouter: WyomingMultiRoomRouter | null = null;
  let matterController: Matter14LocalController | null = null;
  let webMcpBridge: WebMcpPolicyBridge | null = null;
  let fallbackElicitation: McpElicitationController | null = null;

  const getWyomingRouter = (): WyomingMultiRoomRouter => {
    if (!wyomingRouter) {
      const sentinel = deps.getResourceGovernor()?.tier1Sentinel;
      wyomingRouter = new WyomingMultiRoomRouter({
        ...(sentinel ? { sentinelPlane: sentinel } : {}),
      });
    }
    return wyomingRouter;
  };

  const getMatterController = (): Matter14LocalController => {
    if (!matterController) {
      matterController = new Matter14LocalController({
        isHandsOff: () => deps.config.value.handsOff === true,
      });
    }
    return matterController;
  };

  const getWebMcpBridge = (): WebMcpPolicyBridge => {
    if (!webMcpBridge) {
      webMcpBridge = new WebMcpPolicyBridge({
        allowedOrigins: () => deps.config.value.browser?.allowlist ?? [],
        exclusionPolicy: deps.getExclusionPolicy(),
        sequenceGuard: deps.getSequenceGuard(),
        isHandsOff: () => deps.config.value.handsOff === true,
      });
    }
    return webMcpBridge;
  };

  const getElicitationController = (): McpElicitationController => {
    const hub = deps.getMcpHub();
    if (hub) return hub.elicitationController;
    if (!fallbackElicitation) {
      fallbackElicitation = new McpElicitationController({
        sequenceGuard: deps.getSequenceGuard(),
        checkDnsRebinding: true,
        isHandsOff: () => deps.config.value.handsOff === true,
      });
    }
    return fallbackElicitation;
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "wyoming.multiRoom.snapshot": () => getWyomingRouter().snapshot(),
    "wyoming.multiRoom.register": (params) => {
      const satelliteId = typeof params["satelliteId"] === "string" ? params["satelliteId"] : "";
      const roomId = typeof params["roomId"] === "string" ? params["roomId"] : "";
      const hasMuteField = params["hardwareMuteState"] !== undefined;
      const mute = hasMuteField
        ? (normalizeHardwareMuteState(params["hardwareMuteState"]) ?? "unknown")
        : undefined;
      return getWyomingRouter().registerSatellite({
        satelliteId,
        roomId,
        ...(typeof params["deviceModel"] === "string" ? { deviceModel: params["deviceModel"] } : {}),
        ...(typeof params["rssiDbm"] === "number" ? { rssiDbm: params["rssiDbm"] } : {}),
        ...(typeof params["doaDegrees"] === "number" ? { doaDegrees: params["doaDegrees"] } : {}),
        ...(mute !== undefined ? { hardwareMuteState: mute } : {}),
      });
    },
    "wyoming.multiRoom.hardwareMute": (params) => {
      const satelliteId = typeof params["satelliteId"] === "string" ? params["satelliteId"] : "";
      const state = normalizeHardwareMuteState(params["hardwareMuteState"]);
      if (!state) {
        throw new Error('wyoming.multiRoom.hardwareMute requires "muted" | "unmuted" | "unknown".');
      }
      return getWyomingRouter().reportHardwareMute(satelliteId, state, "rpc");
    },
    "wyoming.multiRoom.handoff": (params) => {
      const satelliteId = typeof params["satelliteId"] === "string" ? params["satelliteId"] : "";
      return getWyomingRouter().requestRoomHandoff(satelliteId, {
        ...(typeof params["rssiDbm"] === "number" ? { rssiDbm: params["rssiDbm"] } : {}),
        ...(typeof params["speechEnergyDb"] === "number"
          ? { speechEnergyDb: params["speechEnergyDb"] }
          : {}),
        ...(typeof params["doaDegrees"] === "number" ? { doaDegrees: params["doaDegrees"] } : {}),
        ...(typeof params["wakeWordConfidence"] === "number"
          ? { wakeWordConfidence: params["wakeWordConfidence"] }
          : {}),
        ...(params["force"] === true ? { force: true } : {}),
      });
    },

    "matter14.listDevices": () => ({
      devices: getMatterController().listDevices(),
    }),
    "matter14.commission": async (params) => {
      const spec: Matter14DeviceSpec = {
        nodeId: typeof params["nodeId"] === "string" ? params["nodeId"] : "",
        name: typeof params["name"] === "string" ? params["name"] : "",
        ...(typeof params["roomId"] === "string" ? { roomId: params["roomId"] } : {}),
        host: typeof params["host"] === "string" ? params["host"] : "",
        ...(typeof params["port"] === "number" ? { port: params["port"] } : {}),
        ...(typeof params["endpointId"] === "number" ? { endpointId: params["endpointId"] } : {}),
        ...(typeof params["deviceType"] === "number" || typeof params["deviceType"] === "string"
          ? { deviceType: params["deviceType"] }
          : {}),
        clusters: Array.isArray(params["clusters"])
          ? (params["clusters"] as (number | string)[])
          : [],
      };
      return getMatterController().commissionDevice(spec);
    },
    "matter14.readCluster": async (params) => {
      const nodeId = typeof params["nodeId"] === "string" ? params["nodeId"] : "";
      const cluster =
        typeof params["cluster"] === "number" || typeof params["cluster"] === "string"
          ? params["cluster"]
          : "";
      return getMatterController().readCluster(nodeId, cluster);
    },
    "matter14.invokeCommand": async (params) => {
      const nodeId = typeof params["nodeId"] === "string" ? params["nodeId"] : "";
      const cluster =
        typeof params["cluster"] === "number" || typeof params["cluster"] === "string"
          ? params["cluster"]
          : "";
      const command = (
        typeof params["command"] === "string" ? params["command"] : ""
      ) as Matter14CommandName;
      const args =
        params["args"] && typeof params["args"] === "object" && !Array.isArray(params["args"])
          ? (params["args"] as Record<string, unknown>)
          : {};
      const captainConfirmed = params["captainConfirmed"] === true;
      return getMatterController().invokeCommand(nodeId, cluster, command, args, {
        confirm: () => captainConfirmed,
        handsOff: deps.config.value.handsOff === true,
      });
    },
    "matter14.auditLog": () => ({
      entries: getMatterController().getAuditLog(),
    }),

    "mcp.elicitation.handle": async (params) => {
      const serverId = typeof params["serverId"] === "string" ? params["serverId"] : "unknown";
      return getElicitationController().handleElicitationCreate(params["request"], {
        serverId,
        handsOff: deps.config.value.handsOff === true,
        sequenceGuard: deps.getSequenceGuard(),
      });
    },
    "mcp.elicitation.history": () => ({
      history: getElicitationController().getHistory(),
    }),

    "webmcp.status": () => {
      const bridge = getWebMcpBridge();
      return {
        killSwitch: bridge.getKillSwitchState(),
        registeredTools: bridge.listRegisteredTools(),
      };
    },
    "webmcp.registerPageTools": (params) => {
      const binding = params["binding"] as WebMcpSessionBinding;
      const tools = Array.isArray(params["tools"])
        ? (params["tools"] as RawWebMcpToolDescriptor[])
        : [];
      return getWebMcpBridge().registerPageTools(binding, tools);
    },
    "webmcp.disableMutations": (params) => {
      const reason =
        typeof params["reason"] === "string" ? params["reason"] : "rpc_disable_mutations";
      return getWebMcpBridge().disableWebMcpMutations(reason);
    },
    "webmcp.resetMutations": (params) =>
      getWebMcpBridge().resetWebMcpMutationsByCaptain({
        captainConfirmed: params["captainConfirmed"] === true,
        ...(typeof params["auditReason"] === "string"
          ? { auditReason: params["auditReason"] }
          : {}),
      }),

    "wasi03.runtimeStatus": async () => {
      const probe = await probeWasmtime();
      return evaluateWasi03RuntimeCapability(probe);
    },
  });

  return {
    getWyomingRouter,
    getMatterController,
    getWebMcpBridge,
    getElicitationController,
    buildRpcHandlers,
  };
}
