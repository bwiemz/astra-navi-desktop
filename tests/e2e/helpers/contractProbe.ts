import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ContractMismatchError, ContractNotReadyError } from "./errors.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");

export interface ContractTargetSpec {
  readonly key: string;
  readonly milestone: "M1" | "M2" | "M3" | "M4" | "M5" | "M6" | "baseline";
  readonly contractName: string;
  readonly relPath: string;
  readonly kind: "module" | "file";
  readonly requiredExports: readonly string[];
}

export const CONTRACT_TARGETS = {
  // M1
  daemonRuntime: {
    key: "daemonRuntime",
    milestone: "M1",
    contractName: "AstraDaemon",
    relPath: "src/daemon/runtime.ts",
    kind: "module",
    requiredExports: ["AstraDaemon"],
  },
  daemonIpcServer: {
    key: "daemonIpcServer",
    milestone: "M1",
    contractName: "DaemonIpcServer",
    relPath: "src/daemon/ipcServer.ts",
    kind: "module",
    requiredExports: [
      "DaemonIpcServer",
      "DaemonIpcClient",
      "resolveDaemonSocketPath",
      "resolveDaemonTokenFile",
    ],
  },
  daemonServiceUnits: {
    key: "daemonServiceUnits",
    milestone: "M1",
    contractName: "DaemonServiceUnits",
    relPath: "src/daemon/serviceUnits.ts",
    kind: "module",
    requiredExports: ["generateServiceUnit", "installServiceUnit", "uninstallServiceUnit"],
  },
  cliEntry: {
    key: "cliEntry",
    milestone: "M1",
    contractName: "AstraCli",
    relPath: "src/cli/index.ts",
    kind: "file",
    requiredExports: [],
  },
  providersIndex: {
    key: "providersIndex",
    milestone: "M1",
    contractName: "ProvidersIndex",
    relPath: "src/core/providers/index.ts",
    kind: "module",
    requiredExports: [
      "LocalLlamaAdapter",
      "MlxAdapter",
      "OpenAiAdapter",
      "AnthropicAdapter",
      "GeminiAdapter",
    ],
  },
  modelRouter: {
    key: "modelRouter",
    milestone: "M1",
    contractName: "ModelRouter",
    relPath: "src/core/modelRouter.ts",
    kind: "module",
    requiredExports: ["ModelRouter"],
  },
  dataRoutingPolicy: {
    key: "dataRoutingPolicy",
    milestone: "M1",
    contractName: "DataRoutingPolicy",
    relPath: "src/core/dataRoutingPolicy.ts",
    kind: "module",
    requiredExports: ["DataRoutingPolicy"],
  },
  hybridPipeline: {
    key: "hybridPipeline",
    milestone: "M1",
    contractName: "HybridPipeline",
    relPath: "src/core/hybridPipeline.ts",
    kind: "module",
    requiredExports: ["HybridPipeline"],
  },
  offlineCoordinator: {
    key: "offlineCoordinator",
    milestone: "M1",
    contractName: "OfflineCoordinator",
    relPath: "src/core/offlineCoordinator.ts",
    kind: "module",
    requiredExports: ["OfflineCoordinator"],
  },
  platformAdapter: {
    key: "platformAdapter",
    milestone: "M1",
    contractName: "PlatformAdapterFactory",
    relPath: "src/core/platform/adapter.ts",
    kind: "module",
    requiredExports: ["createPlatformAdapter"],
  },
  linuxPlatform: {
    key: "linuxPlatform",
    milestone: "M1",
    contractName: "LinuxPlatformAdapter",
    relPath: "src/core/platform/linux.ts",
    kind: "module",
    requiredExports: ["LinuxPlatformAdapter"],
  },
  xdgPortal: {
    key: "xdgPortal",
    milestone: "M1",
    contractName: "XdgDesktopPortalAdapter",
    relPath: "src/core/platform/xdgPortal.ts",
    kind: "module",
    requiredExports: ["XdgDesktopPortalAdapter"],
  },
  mobilePlatform: {
    key: "mobilePlatform",
    milestone: "M1",
    contractName: "MobileRuntimeAdapter",
    // A phone-client stand-in for the Android/iOS companions (not shipped desktop code).
    relPath: "tests/helpers/mobileStandIn.ts",
    kind: "module",
    requiredExports: ["BridgeMobileRuntimeAdapter", "createMobileRuntimeAdapter"],
  },
  architecturePlan: {
    key: "architecturePlan",
    milestone: "M1",
    contractName: "ArchitectureUpgradePlan",
    relPath: "docs/ARCHITECTURE_UPGRADE_PLAN.md",
    kind: "file",
    requiredExports: [],
  },

  // M2
  encryptedStore: {
    key: "encryptedStore",
    milestone: "M2",
    contractName: "EncryptedStore",
    relPath: "src/core/encryptedStore.ts",
    kind: "module",
    requiredExports: ["EncryptedStore"],
  },
  exclusionPolicy: {
    key: "exclusionPolicy",
    milestone: "M2",
    contractName: "ExclusionPolicy",
    relPath: "src/core/exclusionPolicy.ts",
    kind: "module",
    requiredExports: ["ExclusionPolicy"],
  },
  episodic: {
    key: "episodic",
    milestone: "M2",
    contractName: "EpisodicGraph",
    relPath: "src/core/episodic.ts",
    kind: "module",
    requiredExports: ["EpisodicGraph"],
  },
  memorySyncBridge: {
    key: "memorySyncBridge",
    milestone: "M2",
    contractName: "MemorySyncBridge",
    relPath: "src/core/sync/memorySyncBridge.ts",
    kind: "module",
    requiredExports: ["MemorySyncBridge"],
  },
  memoryExport: {
    key: "memoryExport",
    milestone: "M2",
    contractName: "MemoryExport",
    relPath: "src/core/memoryExport.ts",
    kind: "module",
    requiredExports: ["exportMemoryBundle", "importMemoryBundle"],
  },

  // M3
  capabilityGrants: {
    key: "capabilityGrants",
    milestone: "M3",
    contractName: "CapabilityGrants",
    relPath: "src/core/capabilityGrants.ts",
    kind: "module",
    requiredExports: [],
  },
  quarantinedReader: {
    key: "quarantinedReader",
    milestone: "M3",
    contractName: "QuarantinedReader",
    relPath: "src/core/quarantinedReader.ts",
    kind: "module",
    requiredExports: ["QuarantinedReader"],
  },
  snapshotUndo: {
    key: "snapshotUndo",
    milestone: "M3",
    contractName: "SnapshotUndoManager",
    relPath: "src/core/snapshotUndo.ts",
    kind: "module",
    requiredExports: ["SnapshotUndoManager"],
  },
  costAudit: {
    key: "costAudit",
    milestone: "M3",
    contractName: "CostAudit",
    relPath: "src/core/costAudit.ts",
    kind: "module",
    requiredExports: [],
  },
  permissions: {
    key: "permissions",
    milestone: "M3",
    contractName: "Permissions",
    relPath: "src/core/permissions.ts",
    kind: "module",
    requiredExports: ["toolVerdict"],
  },
  dryRun: {
    key: "dryRun",
    milestone: "M3",
    contractName: "CausalDryRunner",
    relPath: "src/core/dryRun.ts",
    kind: "module",
    requiredExports: ["CausalDryRunner"],
  },

  // M4
  semanticBridge: {
    key: "semanticBridge",
    milestone: "M4",
    contractName: "SemanticResolver",
    relPath: "src/core/semanticBridge.ts",
    kind: "module",
    requiredExports: ["SemanticResolver"],
  },
  isolatedWorkspace: {
    key: "isolatedWorkspace",
    milestone: "M4",
    contractName: "IsolatedWorkspaceManager",
    relPath: "src/core/isolatedWorkspace.ts",
    kind: "module",
    requiredExports: ["IsolatedWorkspaceManager"],
  },
  agentQueue: {
    key: "agentQueue",
    milestone: "M4",
    contractName: "AgentQueueManager",
    relPath: "src/core/agentQueue.ts",
    kind: "module",
    requiredExports: ["AgentQueueManager"],
  },
  workflowRecorder: {
    key: "workflowRecorder",
    milestone: "M4",
    contractName: "WorkflowRecorder",
    relPath: "src/core/workflowRecorder.ts",
    kind: "module",
    requiredExports: ["WorkflowRecorder"],
  },
  workflowRunner: {
    key: "workflowRunner",
    milestone: "M4",
    contractName: "WorkflowRunner",
    relPath: "src/core/workflowRunner.ts",
    kind: "module",
    requiredExports: ["WorkflowRunner"],
  },

  // M5
  crossDevice: {
    key: "crossDevice",
    milestone: "M5",
    contractName: "CrossDeviceDispatcher",
    relPath: "src/core/crossDevice.ts",
    kind: "module",
    requiredExports: ["CrossDeviceDispatcher"],
  },
  station: {
    key: "station",
    milestone: "M5",
    contractName: "Station",
    relPath: "src/core/station.ts",
    kind: "module",
    requiredExports: ["Station"],
  },
  continuity: {
    key: "continuity",
    milestone: "M5",
    contractName: "SessionContinuityManager",
    relPath: "src/core/continuity.ts",
    kind: "module",
    requiredExports: ["SessionContinuityManager"],
  },
  spatialBinding: {
    key: "spatialBinding",
    milestone: "M5",
    contractName: "SpatialContextBinder",
    relPath: "src/core/spatialBinding.ts",
    kind: "module",
    requiredExports: ["SpatialContextBinder"],
  },
  guidedCoach: {
    key: "guidedCoach",
    milestone: "M5",
    contractName: "GuidedCoach",
    relPath: "src/core/guidedCoach.ts",
    kind: "module",
    requiredExports: ["GuidedCoach"],
  },
  attention: {
    key: "attention",
    milestone: "M5",
    contractName: "AttentionArbiter",
    relPath: "src/core/attention.ts",
    kind: "module",
    requiredExports: ["AttentionArbiter"],
  },

  // M6
  mcpServer: {
    key: "mcpServer",
    milestone: "M6",
    contractName: "McpServer",
    relPath: "src/core/mcpServer.ts",
    kind: "module",
    requiredExports: [],
  },
  mcpClient: {
    key: "mcpClient",
    milestone: "M6",
    contractName: "McpHub",
    relPath: "src/core/mcpClient.ts",
    kind: "module",
    requiredExports: ["McpHub", "StdioMcpTransport", "HttpMcpTransport"],
  },
  a2aPolicyEngine: {
    key: "a2aPolicyEngine",
    milestone: "M6",
    contractName: "A2aPolicyEngine",
    relPath: "src/core/a2aPolicyEngine.ts",
    kind: "module",
    requiredExports: ["A2aPolicyEngine"],
  },
  a2aTransport: {
    key: "a2aTransport",
    milestone: "M6",
    contractName: "A2aTransport",
    relPath: "src/core/a2aTransport.ts",
    kind: "module",
    requiredExports: [],
  },
  pluginSandbox: {
    key: "pluginSandbox",
    milestone: "M6",
    contractName: "PluginSandbox",
    relPath: "src/core/pluginSandbox.ts",
    kind: "module",
    requiredExports: ["PluginSandbox"],
  },
  localApiServer: {
    key: "localApiServer",
    milestone: "M6",
    contractName: "LocalApiServer",
    relPath: "src/core/localApiServer.ts",
    kind: "module",
    requiredExports: ["LocalApiServer"],
  },
  openApiSpec: {
    key: "openApiSpec",
    milestone: "M6",
    contractName: "OpenApiSpec",
    relPath: "docs/api/openapi.yaml",
    kind: "file",
    requiredExports: [],
  },
  openSpec: {
    key: "openSpec",
    milestone: "M6",
    contractName: "OpenSpec",
    relPath: "docs/OPEN_SPEC.md",
    kind: "file",
    requiredExports: [],
  },

  // Baseline live surfaces
  paths: {
    key: "paths",
    milestone: "baseline",
    contractName: "Paths",
    relPath: "src/core/paths.ts",
    kind: "module",
    requiredExports: ["dataDir", "workspaceDir", "modelsDir", "storeFile"],
  },
  store: {
    key: "store",
    milestone: "baseline",
    contractName: "HerStore",
    relPath: "src/core/store.ts",
    kind: "module",
    requiredExports: ["HerStore", "LAYOUT_VERSION"],
  },
  memory: {
    key: "memory",
    milestone: "baseline",
    contractName: "MemoryStore",
    relPath: "src/core/memory.ts",
    kind: "module",
    requiredExports: ["MemoryStore", "MemoryContractError"],
  },
  actionLog: {
    key: "actionLog",
    milestone: "baseline",
    contractName: "ActionLog",
    relPath: "src/core/actionLog.ts",
    kind: "module",
    requiredExports: ["ActionLog", "verifyActionChain"],
  },
  microSandbox: {
    key: "microSandbox",
    milestone: "baseline",
    contractName: "MicroSandbox",
    relPath: "src/core/microSandbox.ts",
    kind: "module",
    requiredExports: ["runMicroSandbox"],
  },
  secrets: {
    key: "secrets",
    milestone: "baseline",
    contractName: "Secrets",
    relPath: "src/core/secrets.ts",
    kind: "module",
    requiredExports: ["withoutSecrets", "resolveLocalSecretBackend"],
  },
  riskRules: {
    key: "riskRules",
    milestone: "baseline",
    contractName: "RiskRules",
    relPath: "src/core/riskRules.ts",
    kind: "module",
    requiredExports: ["ToolSequenceGuard"],
  },
} as const satisfies Record<string, ContractTargetSpec>;

export type ContractTargetKey = keyof typeof CONTRACT_TARGETS;

export function assertFileExists(relPath: string, contractName: string): string {
  const absPath = resolve(REPO_ROOT, relPath);
  if (!existsSync(absPath)) {
    throw new ContractNotReadyError(contractName, relPath, "Target file does not exist yet.");
  }
  return absPath;
}

export function assertContractExports(
  mod: Record<string, unknown>,
  contractName: string,
  relPath: string,
  requiredExports: readonly string[],
): void {
  const missing = requiredExports.filter((exportName) => mod[exportName] === undefined);
  if (missing.length > 0) {
    throw new ContractMismatchError(
      contractName,
      relPath,
      `Missing required export(s): ${missing.join(", ")}`,
    );
  }
}

export async function probeTargetModule<TModule extends Record<string, unknown>>(
  relPath: string,
  contractName: string,
  requiredExports: readonly string[] = [],
): Promise<TModule> {
  const absPath = assertFileExists(relPath, contractName);
  const moduleUrl = pathToFileURL(absPath).href;
  let loaded: unknown;
  try {
    loaded = await import(moduleUrl);
  } catch (error) {
    throw new ContractMismatchError(
      contractName,
      relPath,
      `Failed to load module: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof loaded !== "object" || loaded === null) {
    throw new ContractMismatchError(
      contractName,
      relPath,
      "Loaded module namespace is not an object.",
    );
  }
  const mod = loaded as Record<string, unknown>;
  assertContractExports(mod, contractName, relPath, requiredExports);
  return mod as TModule;
}

export async function probeContractTarget<TModule extends Record<string, unknown>>(
  target: ContractTargetSpec | ContractTargetKey,
): Promise<TModule> {
  const spec = typeof target === "string" ? CONTRACT_TARGETS[target] : target;
  if (spec.kind === "file") {
    const absPath = assertFileExists(spec.relPath, spec.contractName);
    return { path: absPath } as unknown as TModule;
  }
  return probeTargetModule<TModule>(spec.relPath, spec.contractName, spec.requiredExports);
}
