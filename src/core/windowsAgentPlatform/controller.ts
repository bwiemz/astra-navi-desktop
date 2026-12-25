/**
 * Runtime controller for Astra Navi's opt-in Windows Agent Platform integration:
 * - Windows On-Device Registry (`odr.exe`) probe & outbound MCP manifest/registration
 * - Built-in Windows Agent Connectors (File Explorer, Windows Settings, etc.) synced through
 *   Astra's existing `McpHub`, MCP03 lockfile pinning, MCP10 dual-gate, `ExclusionPolicy`,
 *   and `Hands-Off`, plus structured Tier 2 routing aliases in `McpSemanticBridge`
 * - Cross-OS Isolated Workspace & Windows 11 Agent Workspace preview status / readiness
 *
 * Strictly default-off: on default boot (`config.enabled === false`), zero subprocesses,
 * zero ODR queries, zero PowerShell scripts, and zero MCP connections run.
 */

import {
  createOffWindowsAgentPlatformStatus,
  DEFAULT_ODR_OUTBOUND_SERVER_ID,
  DEFAULT_WINDOWS_AGENT_PLATFORM_CONFIG,
  DEFAULT_WINDOWS_AGENT_PLATFORM_OFF_DETAIL,
  type AgentWorkspaceProbeStatus,
  type IsolatedWorkspaceSummaryView,
  type OdrAvailabilityStatus,
  type OdrManifestPreviewResult,
  type OdrRegistrationActionResult,
  type WindowsAgentPlatformConfig,
  type WindowsAgentPlatformStatus,
} from "../../shared/windowsAgentPlatform.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import type { McpHub, McpServerConfig } from "../mcpClient.ts";
import type { PolicyContext } from "../permissions.ts";
import {
  createWorkspaceHostProbe,
  describeCrossOsWorkspaceSummary,
  type WorkspaceHostProbe,
} from "../workspaceBackendSelect.ts";
import { probeWindowsAgentWorkspace } from "./agentWorkspace.ts";
import {
  buildOdrConnectorViews,
  buildOdrStructuredAppAliases,
  odrConnectorToMcpServerConfig,
  parseOdrServersJson,
  type ParsedOdrServerRecord,
} from "./odrConnectors.ts";
import {
  defaultOdrExec,
  probeWindowsOdr,
  runOdrListRaw,
  type OdrExecFn,
} from "./odrDiscovery.ts";
import {
  buildAstraOdrManifest,
  registerAstraInOdr,
  unregisterAstraFromOdr,
  verifyAstraInOdr,
  writeOdrManifestDurably,
} from "./odrManifest.ts";

export interface OutboundMcpListenerSnapshot {
  enabled: boolean;
  host: string;
  port: number;
  hasToken: boolean;
}

export interface WindowsAgentPlatformControllerDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  exec?: OdrExecFn;
  odrPathOverride?: string;
  skipMsixProbe?: boolean;
  appVersion?: string;
  dataDir?: string;
  homeDir?: string;
  now?: () => Date;
  hostProbe?: WorkspaceHostProbe;
  isHandsOff: () => boolean;
  getConfig: () => WindowsAgentPlatformConfig;
  getOutboundMcpListener: () => OutboundMcpListenerSnapshot;
  getMcpHub?: () => McpHub | null;
  getExclusionPolicy?: () => ExclusionPolicy | null;
  getPolicyContext?: () => PolicyContext;
  /** Optional list of user-configured MCP servers so ODR sync preserves them untouched. */
  getUserMcpServers?: () => readonly McpServerConfig[];
  onStatusChange?: (status: WindowsAgentPlatformStatus) => void;
}

export class WindowsAgentPlatformController {
  private readonly deps: WindowsAgentPlatformControllerDeps;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => Date;
  private readonly hostProbe: WorkspaceHostProbe;
  private status: WindowsAgentPlatformStatus;
  private discoveredRecords: ParsedOdrServerRecord[] = [];
  private odrManagedServerIds = new Set<string>();
  private lastOdrProbe: OdrAvailabilityStatus | null = null;
  private lastAgentWorkspaceProbe: AgentWorkspaceProbeStatus | null = null;
  private lastWorkspaceSummary: IsolatedWorkspaceSummaryView | null = null;
  private registeredOutbound = false;
  private outboundVerifiedAt: string | null = null;
  private outboundManifestPath: string | null = null;
  private outboundDetail: string | null = null;
  private lastProbedAt: string | null = null;
  private lastError: string | null = null;

  constructor(deps: WindowsAgentPlatformControllerDeps) {
    this.deps = deps;
    this.platform = deps.platform ?? process.platform;
    this.now = deps.now ?? (() => new Date());
    this.hostProbe =
      deps.hostProbe ??
      createWorkspaceHostProbe({
        platform: this.platform,
        env: deps.env,
      });
    this.status = createOffWindowsAgentPlatformStatus(
      deps.getConfig() ?? DEFAULT_WINDOWS_AGENT_PLATFORM_CONFIG,
      this.platform,
    );
  }

  private discoveryOpts() {
    return {
      platform: this.platform,
      env: this.deps.env,
      exists: this.deps.exists,
      exec: this.deps.exec,
      odrPathOverride: this.deps.odrPathOverride,
      skipMsixProbe: this.deps.skipMsixProbe,
    };
  }

  getStatus(): WindowsAgentPlatformStatus {
    return structuredClone(this.status);
  }

  /**
   * Returns active lowercase Windows app aliases -> approved & connected `win-odr-*` server IDs
   * for `McpSemanticBridge` Tier 2 structured routing. Empty whenever disabled, Hands-Off, or
   * no connectors are approved and connected.
   */
  getStructuredAppAliases(): Readonly<Record<string, string>> {
    const cfg = this.deps.getConfig();
    if (!cfg.enabled || !cfg.useBuiltinConnectors || this.deps.isHandsOff()) {
      return {};
    }
    return buildOdrStructuredAppAliases(this.status.connectors.items, {
      preferStructuredRoute: cfg.preferStructuredRoute,
      handsOff: this.deps.isHandsOff(),
    });
  }

  /** Returns the currently synced ODR-managed `McpServerConfig` entries (only approved, safe connectors). */
  getManagedMcpServerConfigs(): McpServerConfig[] {
    const cfg = this.deps.getConfig();
    if (!cfg.enabled || !cfg.useBuiltinConnectors || this.deps.isHandsOff()) {
      return [];
    }
    const approvedSet = new Set(cfg.approvedConnectorIds.map((id) => id.trim().toLowerCase()));
    const exclusion = this.deps.getExclusionPolicy?.() ?? null;
    const policyContext = this.deps.getPolicyContext?.();
    const out: McpServerConfig[] = [];
    for (const rec of this.discoveredRecords) {
      if (!approvedSet.has(rec.id) && !approvedSet.has(rec.mcpServerId)) continue;
      const converted = odrConnectorToMcpServerConfig(rec, {
        exclusionPolicy: exclusion,
        policyContext,
        handsOff: false,
      });
      if (converted.ok) {
        out.push(converted.config);
      }
    }
    return out;
  }

  private rebuildAndEmitStatus(): WindowsAgentPlatformStatus {
    const cfg = this.deps.getConfig();
    const handsOff = this.deps.isHandsOff();
    const listener = this.deps.getOutboundMcpListener();
    const serverId = cfg.outboundServerId.trim() || DEFAULT_ODR_OUTBOUND_SERVER_ID;
    const hub = this.deps.getMcpHub?.() ?? null;
    const exclusion = this.deps.getExclusionPolicy?.() ?? null;
    const policyContext = this.deps.getPolicyContext?.();

    const base = createOffWindowsAgentPlatformStatus(cfg, this.platform);
    const odr = this.lastOdrProbe ?? base.odr;
    const agentWorkspace = this.lastAgentWorkspaceProbe ?? base.agentWorkspace;
    const isolatedWorkspace = this.lastWorkspaceSummary ?? base.isolatedWorkspace;

    const connectorItems = buildOdrConnectorViews(this.discoveredRecords, {
      approvedConnectorIds: cfg.approvedConnectorIds,
      hub,
      exclusionPolicy: exclusion,
      policyContext,
      handsOff,
    });
    const approvedCount = connectorItems.filter((c) => c.approved).length;
    const connectedCount = connectorItems.filter((c) => c.connected).length;

    let endpoint: string | null;
    try {
      const preview = buildAstraOdrManifest({
        serverId,
        appVersion: this.deps.appVersion,
        mcpHost: listener.host,
        mcpPort: listener.port,
        outboundMcpEnabled: listener.enabled,
        outboundMcpHasToken: listener.hasToken,
      });
      endpoint = preview.endpoint;
    } catch {
      endpoint = null;
    }

    let state: WindowsAgentPlatformStatus["state"];
    let pauseReason: "hands-off" | null = null;
    let detail: string;

    if (!cfg.enabled) {
      state = "off";
      detail =
        this.platform === "win32"
          ? DEFAULT_WINDOWS_AGENT_PLATFORM_OFF_DETAIL
          : base.detail;
    } else if (handsOff) {
      state = "paused-hands-off";
      pauseReason = "hands-off";
      detail =
        "Paused by Hands-Off mode: ODR registrations and Windows built-in Agent Connectors are suspended.";
    } else if (this.lastError) {
      state = "error";
      detail = this.lastError;
    } else if (this.platform !== "win32") {
      state = "unsupported-platform";
      detail = odr.reason;
    } else if (odr.available && odr.featureEnabled) {
      state = "ready";
      const parts = [
        `Windows ODR ready (${odr.version ?? "odr.exe"})`,
        this.registeredOutbound ? `outbound "${serverId}" registered` : "outbound not registered",
        cfg.useBuiltinConnectors
          ? `${connectedCount}/${approvedCount} approved connectors connected (${connectorItems.length} discovered)`
          : "built-in connectors off",
        agentWorkspace.detected
          ? "Agent Workspace preview detected (detection-only; execution disabled)"
          : "Agent Workspace preview unavailable (detection-only)",
      ];
      detail = `${parts.join(" · ")}.`;
    } else {
      state = "preview-unavailable";
      detail = odr.reason;
    }

    const outboundDetail =
      this.outboundDetail ??
      (this.registeredOutbound
        ? `Registered "${serverId}" in Windows ODR.`
        : !cfg.enabled || !cfg.registerOutboundMcp
          ? "Off (opt-in outbound ODR registration disabled)."
          : !listener.enabled || !listener.hasToken
            ? "Waiting for the outbound MCP server in Settings -> Add-ons & connections -> Local & LAN Listeners (loopback + 32+ char token)."
            : `Ready to register "${serverId}" at ${endpoint ?? "loopback"} via odr.exe.`);

    this.status = {
      enabled: cfg.enabled,
      state,
      pauseReason,
      platform: this.platform,
      odr,
      outbound: {
        registered: this.registeredOutbound,
        serverId,
        mode: this.outboundManifestPath
          ? "local-manifest"
          : endpoint
            ? "loopback-http"
            : "unconfigured",
        endpoint,
        manifestPath: this.outboundManifestPath,
        verifiedAt: this.outboundVerifiedAt,
        packagedMsix: odr.packagedMsix,
        detail: outboundDetail,
      },
      connectors: {
        enabled: cfg.enabled && cfg.useBuiltinConnectors && !handsOff,
        preferStructuredRoute: cfg.preferStructuredRoute,
        discoveredCount: connectorItems.length,
        approvedCount,
        connectedCount,
        items: connectorItems,
      },
      agentWorkspace,
      isolatedWorkspace,
      lastProbedAt: this.lastProbedAt,
      detail,
    };
    this.deps.onStatusChange?.(this.getStatus());
    return this.getStatus();
  }

  /**
   * Probes Windows ODR (`odr.exe`), Windows 11 Agent Workspace preview readiness, and cross-OS
   * Isolated Workspace backends on demand. Safe to run on Linux, macOS, and Windows.
   */
  async probe(): Promise<WindowsAgentPlatformStatus> {
    this.lastError = null;
    const odr = await probeWindowsOdr(this.discoveryOpts());
    const agentWs = await probeWindowsAgentWorkspace({
      ...this.discoveryOpts(),
      odrStatus: odr,
    });
    const workspaceSummary = await describeCrossOsWorkspaceSummary(this.hostProbe, agentWs);

    this.lastOdrProbe = odr;
    this.lastAgentWorkspaceProbe = agentWs;
    this.lastWorkspaceSummary = workspaceSummary;
    this.lastProbedAt = this.now().toISOString();

    if (this.platform === "win32" && odr.available && odr.featureEnabled && odr.odrPath) {
      await this.discoverConnectorsInternal(odr.odrPath).catch(() => undefined);
    }
    return this.rebuildAndEmitStatus();
  }

  private async discoverConnectorsInternal(odrPath: string): Promise<void> {
    const cfg = this.deps.getConfig();
    const exec = this.deps.exec ?? defaultOdrExec;
    const { stdout } = await runOdrListRaw(odrPath, exec, {
      timeoutMs: 6_000,
      env: this.deps.env,
    });
    const serverId = cfg.outboundServerId.trim() || DEFAULT_ODR_OUTBOUND_SERVER_ID;
    this.discoveredRecords = parseOdrServersJson(stdout, {
      excludeServerIds: [serverId],
    });
  }

  /** Discovers Windows ODR connectors via `odr.exe mcp list` / `odr.exe list`. */
  async discoverConnectors(): Promise<WindowsAgentPlatformStatus> {
    this.lastError = null;
    const odr = await probeWindowsOdr(this.discoveryOpts());
    this.lastOdrProbe = odr;
    this.lastProbedAt = this.now().toISOString();

    if (!odr.available || !odr.featureEnabled || !odr.odrPath) {
      this.discoveredRecords = [];
      return this.rebuildAndEmitStatus();
    }
    try {
      await this.discoverConnectorsInternal(odr.odrPath);
      await this.syncApprovedConnectorsToMcpHub();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
    return this.rebuildAndEmitStatus();
  }

  /**
   * Synchronizes approved Windows ODR built-in connectors into `McpHub` when enabled and not
   * in Hands-Off mode, or tears down ODR-managed servers immediately when disabled / Hands-Off.
   */
  async syncApprovedConnectorsToMcpHub(): Promise<{ connected: string[]; errors: Record<string, string> }> {
    const hub = this.deps.getMcpHub?.() ?? null;
    if (!hub) {
      return { connected: [], errors: {} };
    }
    const desired = this.getManagedMcpServerConfigs();
    const desiredIds = new Set(desired.map((s) => s.id));

    // Unregister any ODR-managed server no longer approved or when disabled/Hands-Off.
    for (const id of [...this.odrManagedServerIds]) {
      if (!desiredIds.has(id)) {
        await hub.unregisterServer(id).catch(() => undefined);
        this.odrManagedServerIds.delete(id);
      }
    }

    if (desired.length === 0) {
      this.rebuildAndEmitStatus();
      return { connected: [], errors: {} };
    }

    const connected: string[] = [];
    const errors: Record<string, string> = {};
    for (const serverCfg of desired) {
      const existing = hub.getClient(serverCfg.id);
      if (!existing) {
        hub.registerServer(serverCfg);
      }
      this.odrManagedServerIds.add(serverCfg.id);
      const res = await hub.connectServer(serverCfg.id);
      if (res.ok) connected.push(serverCfg.id);
      else if (res.error) errors[serverCfg.id] = res.error;
    }
    this.rebuildAndEmitStatus();
    return { connected, errors };
  }

  /** Reconciles controller runtime state after config or Hands-Off changes. */
  async syncFromConfig(): Promise<WindowsAgentPlatformStatus> {
    const cfg = this.deps.getConfig();
    if (!cfg.enabled || this.deps.isHandsOff()) {
      await this.syncApprovedConnectorsToMcpHub();
      return this.rebuildAndEmitStatus();
    }
    // Only probe on Windows when explicitly enabled (on Linux/macOS returns instant honest status without spawning).
    if (!this.lastProbedAt) {
      await this.probe();
    }
    await this.syncApprovedConnectorsToMcpHub();
    return this.rebuildAndEmitStatus();
  }

  /** Generates a non-secret preview of Astra's ODR manifest JSON + MSIX AppExtension XML. */
  previewManifest(options: { localBridgeCommand?: string; localBridgeArgs?: readonly string[] } = {}): OdrManifestPreviewResult {
    const cfg = this.deps.getConfig();
    const listener = this.deps.getOutboundMcpListener();
    const built = buildAstraOdrManifest({
      serverId: cfg.outboundServerId,
      appVersion: this.deps.appVersion,
      mcpHost: listener.host,
      mcpPort: listener.port,
      outboundMcpEnabled: listener.enabled,
      outboundMcpHasToken: listener.hasToken,
      localBridgeCommand: options.localBridgeCommand,
      localBridgeArgs: options.localBridgeArgs,
    });
    return {
      ok: true,
      serverId: built.serverId,
      filename: built.filename,
      manifestJson: built.manifestJson,
      msixExtensionXml: built.msixExtensionXml,
      cliRegisterCommand: built.cliRegisterCommand,
      cliUnregisterCommand: built.cliUnregisterCommand,
      requiresLoopbackMcpServer: built.requiresLoopbackMcpServer,
      outboundMcpReady: built.outboundMcpReady,
      note: built.note,
    };
  }

  /** Durably writes Astra's validated ODR manifest JSON outside `dataDir`. */
  async exportManifest(
    filePath: string,
    options: { localBridgeCommand?: string; localBridgeArgs?: readonly string[] } = {},
  ): Promise<{ path: string; bytes: number; serverId: string }> {
    const cfg = this.deps.getConfig();
    const listener = this.deps.getOutboundMcpListener();
    const built = buildAstraOdrManifest({
      serverId: cfg.outboundServerId,
      appVersion: this.deps.appVersion,
      mcpHost: listener.host,
      mcpPort: listener.port,
      outboundMcpEnabled: listener.enabled,
      outboundMcpHasToken: listener.hasToken,
      localBridgeCommand: options.localBridgeCommand,
      localBridgeArgs: options.localBridgeArgs,
    });
    const written = await writeOdrManifestDurably(filePath, built.manifest, {
      dataDir: this.deps.dataDir,
      homeDir: this.deps.homeDir,
    });
    this.outboundManifestPath = written.path;
    this.rebuildAndEmitStatus();
    return { ...written, serverId: built.serverId };
  }

  async registerOutbound(manifestPath?: string): Promise<OdrRegistrationActionResult> {
    const cfg = this.deps.getConfig();
    const listener = this.deps.getOutboundMcpListener();
    const res = await registerAstraInOdr({
      ...this.discoveryOpts(),
      enabled: cfg.enabled,
      registerOutboundMcp: cfg.registerOutboundMcp,
      handsOff: this.deps.isHandsOff(),
      serverId: cfg.outboundServerId,
      mcpHost: listener.host,
      mcpPort: listener.port,
      outboundMcpEnabled: listener.enabled,
      outboundMcpHasToken: listener.hasToken,
      ...(manifestPath ? { manifestPath } : {}),
    });
    this.registeredOutbound = res.registered;
    this.outboundDetail = res.detail;
    if (res.ok) {
      this.outboundVerifiedAt = this.now().toISOString();
      if (manifestPath) this.outboundManifestPath = manifestPath;
    }
    this.rebuildAndEmitStatus();
    return res;
  }

  async unregisterOutbound(): Promise<OdrRegistrationActionResult> {
    const cfg = this.deps.getConfig();
    const res = await unregisterAstraFromOdr({
      ...this.discoveryOpts(),
      handsOff: this.deps.isHandsOff(),
      serverId: cfg.outboundServerId,
    });
    if (res.ok) {
      this.registeredOutbound = false;
      this.outboundVerifiedAt = this.now().toISOString();
    }
    this.outboundDetail = res.detail;
    this.rebuildAndEmitStatus();
    return res;
  }

  async verifyOutbound(): Promise<OdrRegistrationActionResult> {
    const cfg = this.deps.getConfig();
    const listener = this.deps.getOutboundMcpListener();
    const res = await verifyAstraInOdr({
      ...this.discoveryOpts(),
      serverId: cfg.outboundServerId,
      mcpHost: listener.host,
      mcpPort: listener.port,
    });
    this.registeredOutbound = res.registered;
    this.outboundDetail = res.detail;
    if (res.ok) {
      this.outboundVerifiedAt = this.now().toISOString();
    }
    this.rebuildAndEmitStatus();
    return res;
  }

  async dispose(): Promise<void> {
    const hub = this.deps.getMcpHub?.() ?? null;
    if (hub) {
      for (const id of [...this.odrManagedServerIds]) {
        await hub.unregisterServer(id).catch(() => undefined);
      }
    }
    this.odrManagedServerIds.clear();
  }
}
