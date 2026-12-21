import type { Brain } from "../../core/brain.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { ExclusionPolicy } from "../../core/exclusionPolicy.ts";
import {
  CAMPP_MODEL_ID,
  HouseholdIsolationManager,
  type RoomPrivacyRule,
  type RoomSpeakerAttribution,
} from "../../core/household.ts";
import {
  HouseholdMemoryVault,
  memberPartitionName,
  validateHouseholdMemberId,
} from "../../core/householdMemoryVault.ts";
import { dataDir } from "../../core/paths.ts";
import {
  Matter14LocalController,
  type Matter14CommandName,
  type Matter14DeviceSpec,
  type Matter15WebRtcSignalRequest,
  type MatterCapabilityScope,
} from "../../core/matter14Local.ts";
import type { McpHub } from "../../core/mcpClient.ts";
import { McpElicitationController } from "../../core/mcpElicitation.ts";
import { isBankingOrFinancialOrigin } from "../../core/operateRules.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import type { ToolSequenceGuard } from "../../core/riskRules.ts";
import type { ShadowIfcTracker } from "../../core/shadowIfc.ts";
import { evaluateWasi03RuntimeCapability } from "../../core/wasi03Streams.ts";
import { probeWasmtime } from "../../core/wasmPluginHost.ts";
import {
  buildWebMcpActionPreview,
  canonicalizeExactOrigin,
  WebMcpPolicyBridge,
  type RawWebMcpToolDescriptor,
  type WebMcpApiSurface,
  type WebMcpSessionBinding,
} from "../../core/webMcpBridge.ts";
import {
  normalizeHardwareMuteState,
  WyomingMultiRoomRouter,
} from "../../core/wyomingMultiRoom.ts";
import type {
  HouseholdMemberSummaryView,
  HouseholdRoomsActionResult,
  HouseholdRoomsStatusView,
} from "../../shared/v63HouseholdRoomsIpc.ts";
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
  readonly getBrain?: () => Brain | null;
  readonly getShadowIfc?: () => ShadowIfcTracker | undefined;
  readonly getDataDir?: () => string;
  readonly getEncryptedStore?: () => EncryptedStore | null;
  readonly isLocked?: () => boolean;
  readonly getResourceGovernor: () => ResourceGovernor | null;
  readonly getMcpHub: () => McpHub | null;
  readonly getSequenceGuard: () => ToolSequenceGuard;
  readonly getExclusionPolicy: () => ExclusionPolicy | undefined;
}

export interface RoomProtocolsController {
  getWyomingRouter(): WyomingMultiRoomRouter;
  getMatterController(): Matter14LocalController;
  getHouseholdManager(): HouseholdIsolationManager;
  getHouseholdVault(): HouseholdMemoryVault;
  getWebMcpBridge(): WebMcpPolicyBridge;
  getElicitationController(): McpElicitationController;
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function synthCalibrationClip(pitchHz: number, durationSec = 0.5, sampleRate = 16_000): Float32Array {
  const f0 = Math.max(85, Math.min(720, Number.isFinite(pitchHz) ? pitchHz : 180));
  const len = Math.max(1600, Math.round(sampleRate * durationSec));
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    const t = i / sampleRate;
    const env = 0.7 + 0.3 * Math.sin(2 * Math.PI * 3.2 * t);
    out[i] =
      env *
      (0.32 * Math.sin(2 * Math.PI * f0 * t) +
        0.18 * Math.sin(2 * Math.PI * f0 * 2.15 * t) +
        0.09 * Math.sin(2 * Math.PI * f0 * 3.4 * t));
  }
  return out;
}

function defaultMemberPitch(userId: string): number {
  let hash = 0;
  for (let i = 0; i < userId.length; i += 1) {
    hash = (hash * 31 + userId.charCodeAt(i)) >>> 0;
  }
  const bands = [125, 195, 285, 390, 510, 630];
  return bands[hash % bands.length] ?? 220;
}

function toPcmFloat32(raw: unknown): Float32Array | null {
  if (!Array.isArray(raw) || raw.length < 256 || raw.length > 160_000) return null;
  const out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const n = Number(raw[i]);
    out[i] = Number.isFinite(n) ? Math.max(-1, Math.min(1, n)) : 0;
  }
  return out;
}

export function createRoomProtocolsHandlers(
  deps: RoomProtocolsHandlerDeps,
): RoomProtocolsController {
  let wyomingRouter: WyomingMultiRoomRouter | null = null;
  let matterController: Matter14LocalController | null = null;
  let boundMatterEnc: EncryptedStore | null = null;
  let householdManager: HouseholdIsolationManager | null = null;
  let householdVault: HouseholdMemoryVault | null = null;
  let boundHouseholdEnc: EncryptedStore | null = null;
  let householdSynced = false;
  let lastHouseholdTest: RoomSpeakerAttribution | null = null;
  const householdPitches = new Map<string, number>();
  let webMcpBridge: WebMcpPolicyBridge | null = null;
  let fallbackElicitation: McpElicitationController | null = null;

  const resetHouseholdRamState = (): void => {
    if (householdVault) {
      householdVault.zeroizeInMemory();
      householdVault = null;
    }
    if (householdManager) {
      const staleMgr = householdManager;
      householdManager = null;
      void staleMgr.dispose().catch(() => undefined);
    }
    boundHouseholdEnc = null;
    householdSynced = false;
    lastHouseholdTest = null;
    householdPitches.clear();
  };

  const getHouseholdManager = (): HouseholdIsolationManager => {
    if (deps.isLocked?.()) {
      resetHouseholdRamState();
    }
    if (!householdManager) {
      householdManager = new HouseholdIsolationManager({
        enabled: deps.config.value.tier10?.householdIsolation === true,
      });
    }
    return householdManager;
  };

  const getHouseholdVault = (): HouseholdMemoryVault => {
    const locked = deps.isLocked?.() === true;
    const currentEnc = locked ? null : (deps.getEncryptedStore?.() ?? null);
    if (locked || !householdVault || boundHouseholdEnc !== currentEnc) {
      resetHouseholdRamState();
      boundHouseholdEnc = currentEnc;
      householdVault = new HouseholdMemoryVault({
        dataDir: deps.getDataDir?.() || dataDir(),
        encryptedStore: currentEnc,
        isolationManager: getHouseholdManager(),
      });
    }
    return householdVault;
  };

  const buildLockedHouseholdStatus = (): HouseholdRoomsStatusView => {
    resetHouseholdRamState();
    const mgr = getHouseholdManager();
    const wyomingSnap = getWyomingRouter().snapshot();
    return {
      householdEnabled: false,
      guestMode: false,
      camppProvider: "cpu",
      camppOnnxModelPresent: mgr.hasCamppOnnxModelOnDisk(),
      camppModelId: CAMPP_MODEL_ID,
      voiceAuthInvariantNotice:
        "Vault is locked — household members and partitions are cleared from RAM until unlocked.",
      members: [],
      roomRules: [],
      wyomingSatellites: wyomingSnap.satellites,
      activeRoomId: wyomingSnap.activeRoomId,
      diarization: mgr.diarization.status(),
      wipeReceipts: [],
      lastConfidenceTest: null,
    };
  };

  const ensureHouseholdSynced = async (): Promise<{
    manager: HouseholdIsolationManager;
    vault: HouseholdMemoryVault;
    router: WyomingMultiRoomRouter;
  }> => {
    const vault = getHouseholdVault();
    const manager = getHouseholdManager();
    const router = getWyomingRouter();
    if (!householdSynced && !deps.isLocked?.()) {
      const summary = await vault.getStateSummary();
      manager.enabled =
        summary.householdEnabled || deps.config.value.tier10?.householdIsolation === true;
      manager.guestMode = summary.guestMode;
      manager.diarization.recordCcBy40Consent(summary.diarizationCcBy40Consent);
      if (summary.diarizationEnabled && summary.diarizationCcBy40Consent) {
        manager.diarization.setEnabled(true);
      }
      for (const m of summary.members) {
        manager.registerProfile({
          userId: m.userId,
          displayName: m.displayName,
          role: m.role,
          deviceIds: [...m.deviceIds],
          calendarIds: [...m.calendarIds],
          memoryNamespace: memberPartitionName(m.userId),
          ...(m.camppEmbedding ? { camppEmbedding: [...m.camppEmbedding] } : {}),
        });
      }
      for (const r of summary.roomRules) {
        manager.setRoomPrivacyRule(r);
        if (r.satelliteId) {
          router.registerSatellite({
            satelliteId: r.satelliteId,
            roomId: r.roomId,
            hardwareMuteState: "unmuted",
            connected: true,
          });
        }
      }
      householdSynced = true;
    }
    return { manager, vault, router };
  };

  const buildHouseholdStatus = async (): Promise<HouseholdRoomsStatusView> => {
    if (deps.isLocked?.()) {
      return buildLockedHouseholdStatus();
    }
    const { manager, vault, router } = await ensureHouseholdSynced();
    const summary = await vault.getStateSummary();
    const members: HouseholdMemberSummaryView[] = summary.members.map((m) => {
      const live = manager.getProfile(m.userId);
      const embLen = live?.camppEmbedding?.length ?? m.camppEmbedding?.length ?? 0;
      return {
        userId: m.userId,
        displayName: m.displayName,
        role: m.role,
        partition: memberPartitionName(m.userId),
        voiceEnrolled: embLen > 0,
        embeddingDim: embLen,
        deviceCount: m.deviceIds.length,
        enrolledAt: m.enrolledAt,
      };
    });
    const wyomingSnap = router.snapshot();
    return {
      householdEnabled: manager.enabled,
      guestMode: manager.guestMode,
      camppProvider: "cpu",
      camppOnnxModelPresent: manager.hasCamppOnnxModelOnDisk(),
      camppModelId: CAMPP_MODEL_ID,
      voiceAuthInvariantNotice:
        "Voiceprints (CAM++ CPU) are strictly AAL0 routing hints only — they NEVER unlock Owner Vault, private work memory, or destructive tools.",
      members,
      roomRules: manager.listRoomPrivacyRules(),
      wyomingSatellites: wyomingSnap.satellites,
      activeRoomId: wyomingSnap.activeRoomId,
      diarization: manager.diarization.status(),
      wipeReceipts: summary.wipeReceipts,
      lastConfidenceTest: lastHouseholdTest,
    };
  };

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
    const currentEnc = deps.getEncryptedStore?.() ?? null;
    if (!matterController || (boundMatterEnc === null && currentEnc !== null)) {
      const prev = matterController;
      if (prev) void prev.close().catch(() => undefined);
      boundMatterEnc = currentEnc;
      matterController = new Matter14LocalController({
        isHandsOff: () => deps.config.value.handsOff === true,
        encryptedStore: currentEnc,
      });
    }
    return matterController;
  };

  const getWebMcpBridge = (): WebMcpPolicyBridge => {
    if (!webMcpBridge) {
      webMcpBridge = new WebMcpPolicyBridge({
        allowedOrigins: () => deps.config.value.browser?.allowlist ?? [],
        exclusionPolicy: deps.getExclusionPolicy(),
        shadowIfc: () => deps.getShadowIfc?.() ?? deps.getBrain?.()?.getShadowIfcTracker(),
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

    "matter14.status": async () => {
      const ctrl = getMatterController();
      await ctrl.load();
      return ctrl.status();
    },
    "matter14.listDevices": async () => {
      const ctrl = getMatterController();
      await ctrl.load();
      return { devices: ctrl.listDevices() };
    },
    "matter14.commission": async (params) => {
      if (deps.isLocked?.()) {
        throw new Error("Vault is locked: refusing Matter device commissioning.");
      }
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
        ...(typeof params["pairingCode"] === "string" ? { pairingCode: params["pairingCode"] } : {}),
        ...(typeof params["passcode"] === "number" ? { passcode: params["passcode"] } : {}),
        ...(typeof params["discriminator"] === "number"
          ? { discriminator: params["discriminator"] }
          : {}),
        ...(Array.isArray(params["capabilityScopes"])
          ? {
              capabilityScopes: params["capabilityScopes"].filter(
                (s): s is MatterCapabilityScope =>
                  s === "read" || s === "actuate" || s === "camera_webrtc_ram_only",
              ),
            }
          : {}),
        clusters: Array.isArray(params["clusters"])
          ? (params["clusters"] as (number | string)[])
          : [],
      };
      return getMatterController().commissionDevice(spec);
    },
    "matter14.commissionWithCode": async (params) => {
      if (deps.isLocked?.()) {
        throw new Error("Vault is locked: refusing Matter pairing code commissioning.");
      }
      return getMatterController().commissionWithPairingCode({
        pairingCode: typeof params["pairingCode"] === "string" ? params["pairingCode"] : "",
        ...(typeof params["nodeId"] === "string" ? { nodeId: params["nodeId"] } : {}),
        name: typeof params["name"] === "string" ? params["name"] : "Matter Device",
        host: typeof params["host"] === "string" ? params["host"] : "",
        ...(typeof params["port"] === "number" ? { port: params["port"] } : {}),
        ...(typeof params["roomId"] === "string" ? { roomId: params["roomId"] } : {}),
        ...(Array.isArray(params["clusters"])
          ? { clusters: params["clusters"] as (number | string)[] }
          : {}),
      });
    },
    "matter14.removeDevice": async (params) => {
      if (deps.isLocked?.()) {
        throw new Error("Vault is locked: refusing Matter device removal.");
      }
      const nodeId = typeof params["nodeId"] === "string" ? params["nodeId"].trim() : "";
      const removed = await getMatterController().removeDevice(nodeId);
      return { removed, status: getMatterController().status() };
    },
    "matter14.setExperimentalCameras": async (params) => {
      if (deps.isLocked?.()) {
        throw new Error("Vault is locked: refusing Matter camera flag update.");
      }
      const enabled = params["enabled"] === true;
      const captainOptIn = params["captainOptIn"] === true;
      const next = await getMatterController().setExperimentalMatterCameras(enabled, {
        captainOptIn,
      });
      return { experimentalMatterCameras: next, status: getMatterController().status() };
    },
    "matter14.signalExperimentalCameraWebRtc": async (params) => {
      if (deps.isLocked?.()) {
        throw new Error("Vault is locked: refusing Matter 1.5.1 camera WebRTC signaling.");
      }
      const req: Matter15WebRtcSignalRequest = {
        nodeId: typeof params["nodeId"] === "string" ? params["nodeId"] : "",
        action: (typeof params["action"] === "string"
          ? params["action"]
          : "solicitOffer") as Matter15WebRtcSignalRequest["action"],
        ...(params["streamUsage"] === "liveView" || params["streamUsage"] === "analysis"
          ? { streamUsage: params["streamUsage"] }
          : {}),
        ...(typeof params["webRtcSessionId"] === "number"
          ? { webRtcSessionId: params["webRtcSessionId"] }
          : {}),
      };
      return getMatterController().signalExperimentalCameraWebRtc(req, {
        confirm: () => params["captainConfirmed"] === true,
        handsOff: deps.config.value.handsOff === true,
      });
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
      if (deps.isLocked?.()) {
        throw new Error("Vault is locked: refusing Matter device command invocation.");
      }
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

    "webmcp.status": () => getWebMcpBridge().getInspectorSnapshot(),
    "webmcp.registerPageTools": (params) => {
      const rawBinding = params["binding"] as WebMcpSessionBinding;
      const apiSurface =
        typeof params["apiSurface"] === "string"
          ? (params["apiSurface"] as WebMcpApiSurface)
          : undefined;
      const binding =
        rawBinding && typeof rawBinding === "object" && apiSurface && !rawBinding.apiSurface
          ? { ...rawBinding, apiSurface }
          : rawBinding;
      const tools = Array.isArray(params["tools"])
        ? (params["tools"] as RawWebMcpToolDescriptor[])
        : [];
      return getWebMcpBridge().registerPageTools(binding, tools);
    },
    "webmcp.setOriginApproved": async (params) => {
      if (deps.config.value.handsOff === true) {
        return {
          ok: false,
          allowedOrigins: [...(deps.config.value.browser?.allowlist ?? [])],
          error: "Hands-off mode is active; refusing to change WebMCP origin approval.",
        };
      }
      const rawOrigin = typeof params["origin"] === "string" ? params["origin"] : "";
      const approved = params["approved"] === true;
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
        if (deps.getExclusionPolicy()?.isExcluded({ url: canonical })) {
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
    },
    "webmcp.previewAction": (params) => {
      const fullName = typeof params["fullName"] === "string" ? params["fullName"].trim() : "";
      const args =
        params["args"] && typeof params["args"] === "object" && !Array.isArray(params["args"])
          ? (params["args"] as Record<string, unknown>)
          : {};
      const tool = getWebMcpBridge()
        .listRegisteredTools()
        .find((t) => t.fullName === fullName);
      if (!tool) {
        return { ok: false, error: `WebMCP tool "${fullName}" is not currently registered.` };
      }
      return { ok: true, actionPreview: buildWebMcpActionPreview(tool, args) };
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

    "ifc.taintLineage": () => {
      const brain = deps.getBrain?.();
      if (brain) return brain.getTaintLineageSnapshot();
      const shadow = deps.getShadowIfc?.();
      if (shadow) return shadow.getTaintLineageSnapshot();
      return {
        tainted: false,
        enforcementMode: "enforced" as const,
        killSwitchActive: false,
        currentTurn: 0,
        entries: [],
        summary: "No untrusted external content is active in this chat.",
        chipLabel: "Using screen info",
      };
    },
    "ifc.declassifyTargetOnce": (params) => {
      if (deps.config.value.handsOff === true) {
        return {
          ok: false,
          sessionTaintIntact: true as const,
          error: "Hands-off mode is active; refusing single-target declassification.",
        };
      }
      const brain = deps.getBrain?.();
      if (!brain) {
        return { ok: false, sessionTaintIntact: true as const, error: "Brain is not active." };
      }
      const permissionId =
        typeof params["permissionId"] === "string" && params["permissionId"].trim()
          ? params["permissionId"].trim()
          : undefined;
      const toolName = typeof params["toolName"] === "string" ? params["toolName"].trim() : "";
      const target = typeof params["target"] === "string" ? params["target"].trim() : "";
      const ttlMs =
        typeof params["ttlMs"] === "number" && Number.isFinite(params["ttlMs"])
          ? params["ttlMs"]
          : undefined;
      return brain.issueSingleTargetDeclassification({
        ...(permissionId ? { permissionId } : {}),
        toolName,
        target,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
      });
    },
    "ifc.approvalBudgetStatus": () => {
      const brain = deps.getBrain?.();
      if (brain) return brain.getApprovalBudgetSnapshot();
      return {
        turnEscalations: 0,
        episodeEscalations: 0,
        maxPerTurn: 3,
        maxPerEpisode: 6,
        tripped: false,
        trippedScope: null,
        pausedMessage: null,
        blockedAttemptsAfterTrip: 0,
        recentTools: [],
        tripGeneration: 0,
      };
    },
    "ifc.approvalBudgetReset": (params) => {
      const fallbackSnap = {
        turnEscalations: 0,
        episodeEscalations: 0,
        maxPerTurn: 3,
        maxPerEpisode: 6,
        tripped: false,
        trippedScope: null,
        pausedMessage: null,
        blockedAttemptsAfterTrip: 0,
        recentTools: [],
        tripGeneration: 0,
      };
      if (deps.config.value.handsOff === true || params["ownerConfirmed"] !== true) {
        return { ok: false, snapshot: deps.getBrain?.()?.getApprovalBudgetSnapshot() ?? fallbackSnap };
      }
      const brain = deps.getBrain?.();
      if (!brain) {
        return { ok: false, snapshot: fallbackSnap };
      }
      return { ok: true, snapshot: brain.resetApprovalBudgetByOwner() };
    },

    "wasi03.runtimeStatus": async () => {
      const probe = await probeWasmtime();
      return evaluateWasi03RuntimeCapability(probe);
    },

    "household.status": async (): Promise<HouseholdRoomsStatusView> => buildHouseholdStatus(),
    "household.setEnabled": async (params): Promise<HouseholdRoomsActionResult> => {
      if (deps.isLocked?.()) throw new Error("Vault is locked: refusing Household toggle.");
      const enabled = params["enabled"] === true;
      const { manager, vault } = await ensureHouseholdSynced();
      manager.enabled = enabled;
      await vault.updateSettings({ householdEnabled: enabled });
      return { ok: true, status: await buildHouseholdStatus() };
    },
    "household.setGuestMode": async (params): Promise<HouseholdRoomsActionResult> => {
      if (deps.isLocked?.()) throw new Error("Vault is locked: refusing Guest Mode toggle.");
      const enabled = params["enabled"] === true;
      const { manager, vault } = await ensureHouseholdSynced();
      manager.guestMode = enabled;
      await vault.updateSettings({ guestMode: enabled });
      return { ok: true, status: await buildHouseholdStatus() };
    },
    "household.enrollMember": async (params): Promise<HouseholdRoomsActionResult> => {
      if (deps.isLocked?.()) throw new Error("Vault is locked: refusing household member enrollment.");
      try {
        const safeId = validateHouseholdMemberId(String(params["userId"] ?? ""));
        const displayName = String(params["displayName"] ?? "").trim();
        if (!displayName) throw new Error("Member display name is required.");
        const role: "owner" | "member" = params["role"] === "owner" ? "owner" : "member";
        const { manager, vault } = await ensureHouseholdSynced();
        manager.registerProfile({
          userId: safeId,
          displayName,
          role,
          deviceIds: [],
          calendarIds: [],
          memoryNamespace: memberPartitionName(safeId),
        });
        const pitch =
          typeof params["calibrationPitchHz"] === "number" && Number.isFinite(params["calibrationPitchHz"])
            ? params["calibrationPitchHz"]
            : defaultMemberPitch(safeId);
        householdPitches.set(safeId, pitch);
        const clip = toPcmFloat32(params["samplePcm"]) ?? synthCalibrationClip(pitch);
        const res = await manager.enrollCamppVoice(safeId, [clip], 16_000);
        const updated = manager.getProfile(safeId);
        await vault.upsertMemberMeta({
          userId: safeId,
          displayName,
          role,
          ...(updated?.camppEmbedding ? { camppEmbedding: updated.camppEmbedding } : {}),
        });
        return {
          ok: res.ok,
          ...(res.ok ? {} : { error: "Could not extract CPU speaker embedding from audio sample." }),
          status: await buildHouseholdStatus(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          status: await buildHouseholdStatus(),
        };
      }
    },
    "household.removeMember": async (params): Promise<HouseholdRoomsActionResult> => {
      if (deps.isLocked?.()) throw new Error("Vault is locked: refusing member removal.");
      try {
        const safeId = validateHouseholdMemberId(String(params["userId"] ?? ""));
        const { manager, vault } = await ensureHouseholdSynced();
        manager.removeProfile(safeId);
        householdPitches.delete(safeId);
        const removed = await vault.removeMemberMeta(safeId);
        return {
          ok: removed,
          ...(removed ? {} : { error: `Member "${safeId}" was not found.` }),
          status: await buildHouseholdStatus(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          status: await buildHouseholdStatus(),
        };
      }
    },
    "household.testSpeaker": async (params): Promise<HouseholdRoomsActionResult> => {
      if (deps.isLocked?.()) {
        return {
          ok: false,
          error: "Vault is locked: refusing household speaker confidence test.",
          status: buildLockedHouseholdStatus(),
        };
      }
      const { manager } = await ensureHouseholdSynced();
      const roomId =
        typeof params["roomId"] === "string" && params["roomId"].trim()
          ? params["roomId"].trim()
          : "desktop-local";
      let clip = toPcmFloat32(params["samplePcm"]);
      if (!clip) {
        if (
          typeof params["calibrationPitchHz"] === "number" &&
          Number.isFinite(params["calibrationPitchHz"])
        ) {
          clip = synthCalibrationClip(params["calibrationPitchHz"]);
        } else if (
          typeof params["probeTarget"] === "string" &&
          params["probeTarget"].trim() &&
          params["probeTarget"].trim().toLowerCase() !== "unknown"
        ) {
          const targetId = params["probeTarget"].trim().toLowerCase();
          clip = synthCalibrationClip(householdPitches.get(targetId) ?? defaultMemberPitch(targetId));
        } else {
          clip = synthCalibrationClip(715);
        }
      }
      const res = await manager.attributeRoomAudio(roomId, clip, 16_000);
      lastHouseholdTest = res.attribution;
      return { ok: true, attribution: res.attribution, status: await buildHouseholdStatus() };
    },
    "household.upsertRoom": async (params): Promise<HouseholdRoomsActionResult> => {
      if (deps.isLocked?.()) throw new Error("Vault is locked: refusing room configuration.");
      try {
        const { manager, vault, router } = await ensureHouseholdSynced();
        const rule: RoomPrivacyRule = {
          roomId: String(params["roomId"] ?? "").trim(),
          ...(typeof params["label"] === "string" && params["label"].trim()
            ? { label: params["label"].trim() }
            : {}),
          guestModeOnly: params["guestModeOnly"] === true,
          allowMemberMemories:
            params["allowMemberMemories"] !== false && params["guestModeOnly"] !== true,
          ...(typeof params["satelliteId"] === "string" && params["satelliteId"].trim()
            ? { satelliteId: params["satelliteId"].trim() }
            : {}),
        };
        const saved = await vault.upsertRoomRule(rule);
        manager.setRoomPrivacyRule(saved);
        if (saved.satelliteId) {
          router.registerSatellite({
            satelliteId: saved.satelliteId,
            roomId: saved.roomId,
            hardwareMuteState: "unmuted",
            connected: true,
          });
        }
        return { ok: true, status: await buildHouseholdStatus() };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          status: await buildHouseholdStatus(),
        };
      }
    },
    "household.removeRoom": async (params): Promise<HouseholdRoomsActionResult> => {
      if (deps.isLocked?.()) throw new Error("Vault is locked: refusing room removal.");
      const roomId = String(params["roomId"] ?? "").trim();
      const { manager, vault } = await ensureHouseholdSynced();
      manager.removeRoomPrivacyRule(roomId);
      const removed = await vault.removeRoomRule(roomId);
      return {
        ok: removed,
        ...(removed ? {} : { error: `Room "${roomId}" was not found.` }),
        status: await buildHouseholdStatus(),
      };
    },
    "household.inspectPartition": async (params): Promise<HouseholdRoomsActionResult> => {
      if (deps.isLocked?.()) {
        return {
          ok: false,
          error: "Vault is locked: refusing household partition inspection.",
          status: buildLockedHouseholdStatus(),
        };
      }
      try {
        const { vault } = await ensureHouseholdSynced();
        const inspection = await vault.inspectPartition(String(params["partition"] ?? ""));
        return { ok: true, inspection, status: await buildHouseholdStatus() };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          status: await buildHouseholdStatus(),
        };
      }
    },
    "household.wipePartition": async (params): Promise<HouseholdRoomsActionResult> => {
      if (deps.isLocked?.()) throw new Error("Vault is locked: refusing member partition wipe.");
      try {
        const { vault } = await ensureHouseholdSynced();
        const wipeReceipt = await vault.wipeMemberPartition(
          String(params["userId"] ?? ""),
          typeof params["reason"] === "string" && params["reason"].trim()
            ? params["reason"].trim()
            : "Owner 1-click household member partition wipe",
        );
        return { ok: true, wipeReceipt, status: await buildHouseholdStatus() };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          status: await buildHouseholdStatus(),
        };
      }
    },
    "household.setDiarizationConsent": async (params): Promise<HouseholdRoomsActionResult> => {
      if (deps.isLocked?.()) throw new Error("Vault is locked: refusing diarization consent update.");
      const accepted = params["accepted"] === true;
      const { manager, vault } = await ensureHouseholdSynced();
      const status = manager.diarization.recordCcBy40Consent(accepted);
      await vault.updateSettings({
        diarizationCcBy40Consent: status.ccBy40ConsentAccepted,
        diarizationEnabled: status.enabled,
      });
      return { ok: true, status: await buildHouseholdStatus() };
    },
    "household.setDiarizationEnabled": async (params): Promise<HouseholdRoomsActionResult> => {
      if (deps.isLocked?.()) throw new Error("Vault is locked: refusing diarization toggle.");
      const enabled = params["enabled"] === true;
      const licenseOverride =
        typeof params["licenseOverride"] === "string" ? params["licenseOverride"] : undefined;
      const { manager, vault } = await ensureHouseholdSynced();
      const res = manager.diarization.setEnabled(enabled, licenseOverride);
      await vault.updateSettings({
        diarizationCcBy40Consent: res.status.ccBy40ConsentAccepted,
        diarizationEnabled: res.status.enabled,
      });
      return {
        ok: res.ok,
        ...(res.ok ? {} : { error: res.reason }),
        status: await buildHouseholdStatus(),
      };
    },
  });

  return {
    getWyomingRouter,
    getMatterController,
    getHouseholdManager,
    getHouseholdVault,
    getWebMcpBridge,
    getElicitationController,
    async dispose(): Promise<void> {
      if (matterController) {
        const current = matterController;
        matterController = null;
        boundMatterEnc = null;
        await current.close();
      }
      if (householdVault) {
        householdVault.zeroizeInMemory();
        householdVault = null;
        boundHouseholdEnc = null;
        householdSynced = false;
      }
      if (householdManager) {
        const currentMgr = householdManager;
        householdManager = null;
        await currentMgr.dispose();
      }
    },
    buildRpcHandlers,
  };
}
