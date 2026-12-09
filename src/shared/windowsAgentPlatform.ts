/**
 * Shared types, defaults, and renderer-safe views for Astra Navi's opt-in Windows Agent Platform
 * integration (Windows On-Device Registry `odr.exe`, Microsoft built-in Agent Connectors, and
 * cross-OS Isolated Workspace / Windows 11 Agent Workspace preview backend).
 *
 * Security & privacy invariants:
 * - Strictly opt-in (`enabled: false` by default) — zero `odr.exe` or PowerShell probes run on
 *   default boot, zero ODR registrations happen automatically, and zero built-in connectors connect
 *   until explicitly enabled and individually approved by the user.
 * - Zero bearer tokens, API keys, or session secrets are ever embedded in ODR manifests,
 *   settings views, daemon status payloads, or `window.aichanDebug()` telemetry.
 * - Every isolation level is described honestly (never claiming a separate Windows session or
 *   virtual display when only a constrained directory / Job Object or non-Windows host is present).
 */

export const ODR_SETTINGS_URI = "ms-settings:ai" as const;
export const ODR_APP_EXTENSION_NAME = "com.microsoft.windows.ai.mcpServer" as const;
export const ODR_MIN_WINDOWS_BUILD = 26220 as const;
export const DEFAULT_ODR_OUTBOUND_SERVER_ID = "astra-navi-mcp" as const;
export const MAX_APPROVED_ODR_CONNECTORS = 32 as const;

export type OdrConnectorKind =
  | "file-explorer"
  | "windows-settings"
  | "microsoft-builtin"
  | "third-party";

export type WorkspaceIsolationLevel =
  | "linux-display-bwrap"
  | "linux-bwrap-headless"
  | "windows-agent-workspace-detection-only"
  | "windows-job-object-directory"
  | "windows-secondary-desktop-probe"
  | "macos-seatbelt-profile"
  | "unavailable";

export type WindowsAgentPlatformState =
  | "off"
  | "paused-hands-off"
  | "ready"
  | "preview-unavailable"
  | "unsupported-platform"
  | "error";

export interface WindowsAgentPlatformConfig {
  /** Master opt-in switch. Strictly false by default (zero probes/registrations/connectors on boot). */
  enabled: boolean;
  /** Opt-in: allow registering Astra's strictly read-only outbound MCP server in Windows ODR. */
  registerOutboundMcp: boolean;
  /** Server identifier used in the Windows ODR manifest (lowercase slug). */
  outboundServerId: string;
  /** Opt-in: discover & bridge approved Microsoft Windows built-in Agent Connectors via ODR. */
  useBuiltinConnectors: boolean;
  /** Explicit per-connector approval allowlist (connector IDs from ODR). Empty by default. */
  approvedConnectorIds: string[];
  /** Prefer approved structured ODR MCP connectors over brittle GUI scraping in SemanticResolver. */
  preferStructuredRoute: boolean;
  /** Explicit opt-in for Windows 11 Agent Workspace detection-only preview probing on the host. */
  agentWorkspaceOptIn: boolean;
  /**
   * Explicit opt-in for Windows constrained-directory + Win32 Job Object fallback backend when
   * Windows 11 Agent Workspace preview is unavailable (honestly non-display, same user session).
   */
  fallbackConstrainedWorkspace: boolean;
}

export type WindowsAgentPlatformSettingsView = WindowsAgentPlatformConfig;

export type WindowsAgentPlatformSettingsPatch = Partial<WindowsAgentPlatformConfig>;

export interface OdrAvailabilityStatus {
  platform: NodeJS.Platform;
  available: boolean;
  odrPath: string | null;
  version: string | null;
  featureEnabled: boolean;
  packagedMsix: boolean;
  settingsUri: typeof ODR_SETTINGS_URI;
  reason: string;
}

export interface OdrDiscoveredConnector {
  /** Stable normalized ODR connector identifier. */
  id: string;
  /** Original identifier reported by `odr.exe`. */
  rawId: string;
  /** Astra `McpHub` server id (`win-odr-<slug>`, producing `mcp:win-odr-<slug>.<tool>`). */
  mcpServerId: string;
  name: string;
  description: string;
  version: string;
  kind: OdrConnectorKind;
  packageIdentity: string | null;
  transport: "stdio" | "http";
  /** Non-secret display target (executable basename or loopback host; never env/header secrets). */
  targetSummary: string;
  approved: boolean;
  connected: boolean;
  toolCount: number;
  /** Windows app names/aliases this connector structures (e.g. `explorer.exe`, `SystemSettings.exe`). */
  structuredApps: string[];
  blockedReason: string | null;
}

export interface OdrOutboundRegistrationStatus {
  registered: boolean;
  serverId: string;
  mode: "loopback-http" | "local-manifest" | "unconfigured";
  /** Loopback URL (zero credentials/tokens) when HTTP mode is configured, else null. */
  endpoint: string | null;
  manifestPath: string | null;
  verifiedAt: string | null;
  packagedMsix: boolean;
  detail: string;
}

export interface WorkspaceBackendCapabilityView {
  backend: string;
  platform: NodeJS.Platform;
  isolationLevel: WorkspaceIsolationLevel;
  available: boolean;
  hasRealDisplay: boolean;
  hasSessionIsolation: boolean;
  hasProcessIsolation: boolean;
  hasFilesystemIsolation: boolean;
  hasNetworkIsolation: boolean;
  previewOnly: boolean;
  summary: string;
  honestLimitation: string;
}

export interface AgentWorkspaceProbeStatus {
  platform: NodeJS.Platform;
  /** True when Windows 11 Build 26220+ Experimental Agentic Features preview is detected on the host (detection-only). */
  detected: boolean;
  /** Strictly false while Windows Agent Workspace remains detection-only (cannot launch isolated sessions). */
  available: boolean;
  previewSupported: boolean;
  /** Explicitly false until verified restricted Windows identity + filesystem scope is implemented and verified on Windows. */
  executionSupported: boolean;
  /** Honest operating mode for Windows Agent Workspace preview (strictly detection-only). */
  previewMode: "detection-only";
  experimentalAgenticEnabled: boolean;
  agentAccountDetected: boolean;
  policyBlocked: boolean;
  windowsBuild: number | null;
  sessionIsolationLevel: WorkspaceIsolationLevel;
  recommendedBackend: string | null;
  fallbackConstrainedAvailable: boolean;
  reason: string;
}

export interface IsolatedWorkspaceSummaryView {
  platform: NodeJS.Platform;
  defaultBackend: string | null;
  available: boolean;
  isolationLevel: WorkspaceIsolationLevel;
  summary: string;
  backends: WorkspaceBackendCapabilityView[];
}

export interface WindowsAgentPlatformStatus {
  enabled: boolean;
  state: WindowsAgentPlatformState;
  pauseReason: "hands-off" | null;
  platform: NodeJS.Platform;
  odr: OdrAvailabilityStatus;
  outbound: OdrOutboundRegistrationStatus;
  connectors: {
    enabled: boolean;
    preferStructuredRoute: boolean;
    discoveredCount: number;
    approvedCount: number;
    connectedCount: number;
    items: OdrDiscoveredConnector[];
  };
  agentWorkspace: AgentWorkspaceProbeStatus;
  isolatedWorkspace: IsolatedWorkspaceSummaryView;
  lastProbedAt: string | null;
  detail: string;
}

export interface OdrManifestPreviewResult {
  ok: true;
  serverId: string;
  filename: string;
  manifestJson: string;
  msixExtensionXml: string;
  cliRegisterCommand: string;
  cliUnregisterCommand: string;
  requiresLoopbackMcpServer: boolean;
  outboundMcpReady: boolean;
  note: string;
}

export interface OdrRegistrationActionResult {
  ok: boolean;
  action: "register" | "unregister" | "verify";
  registered: boolean;
  serverId: string;
  packagedMsix: boolean;
  detail: string;
  commandPreview?: string;
}

export const DEFAULT_WINDOWS_AGENT_PLATFORM_OFF_DETAIL =
  "Off (opt-in Windows 11 ODR & Agent Workspace integration; zero probes, registrations, or connectors active).";

export const DEFAULT_WINDOWS_AGENT_PLATFORM_CONFIG: Readonly<WindowsAgentPlatformConfig> =
  Object.freeze({
    enabled: false,
    registerOutboundMcp: false,
    outboundServerId: DEFAULT_ODR_OUTBOUND_SERVER_ID,
    useBuiltinConnectors: false,
    approvedConnectorIds: [],
    preferStructuredRoute: true,
    agentWorkspaceOptIn: false,
    fallbackConstrainedWorkspace: false,
  });

export function toWindowsAgentPlatformSettingsView(
  cfg: WindowsAgentPlatformConfig,
): WindowsAgentPlatformSettingsView {
  return {
    enabled: cfg.enabled,
    registerOutboundMcp: cfg.registerOutboundMcp,
    outboundServerId: cfg.outboundServerId,
    useBuiltinConnectors: cfg.useBuiltinConnectors,
    approvedConnectorIds: [...cfg.approvedConnectorIds],
    preferStructuredRoute: cfg.preferStructuredRoute,
    agentWorkspaceOptIn: cfg.agentWorkspaceOptIn,
    fallbackConstrainedWorkspace: cfg.fallbackConstrainedWorkspace,
  };
}

function detectRuntimePlatform(): NodeJS.Platform {
  if (typeof process !== "undefined" && typeof process.platform === "string") {
    return process.platform;
  }
  const nav = (
    globalThis as {
      navigator?: {
        userAgentData?: { platform?: string };
        platform?: string;
        userAgent?: string;
      };
    }
  ).navigator;
  const hint =
    `${nav?.userAgentData?.platform ?? ""} ${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`.toLowerCase();
  if (hint.includes("win")) return "win32";
  if (hint.includes("mac")) return "darwin";
  return "linux";
}

export function createOffWindowsAgentPlatformStatus(
  cfg: WindowsAgentPlatformConfig = DEFAULT_WINDOWS_AGENT_PLATFORM_CONFIG,
  platform: NodeJS.Platform = detectRuntimePlatform(),
): WindowsAgentPlatformStatus {
  const isWin = platform === "win32";
  const nonWinReason =
    platform === "linux"
      ? "Running on Linux: Windows On-Device Registry (odr.exe) and Windows 11 Agent Workspace are Windows-only; Linux uses native Xvfb/KWin + rootless bwrap isolated workspaces."
      : platform === "darwin"
        ? "Running on macOS: Windows On-Device Registry (odr.exe) and Windows 11 Agent Workspace are Windows-only; macOS offers only Seatbelt profile checks without a separate virtual display."
        : `Running on ${platform}: Windows On-Device Registry (odr.exe) and Windows 11 Agent Workspace are Windows-only.`;

  return {
    enabled: false,
    state: "off",
    pauseReason: null,
    platform,
    odr: {
      platform,
      available: false,
      odrPath: null,
      version: null,
      featureEnabled: false,
      packagedMsix: false,
      settingsUri: ODR_SETTINGS_URI,
      reason: isWin
        ? "Disabled (turn on Windows Agent Platform or click Probe to inspect odr.exe)."
        : nonWinReason,
    },
    outbound: {
      registered: false,
      serverId: cfg.outboundServerId || DEFAULT_ODR_OUTBOUND_SERVER_ID,
      mode: "unconfigured",
      endpoint: null,
      manifestPath: null,
      verifiedAt: null,
      packagedMsix: false,
      detail: "Not registered (Windows Agent Platform is off).",
    },
    connectors: {
      enabled: false,
      preferStructuredRoute: cfg.preferStructuredRoute,
      discoveredCount: 0,
      approvedCount: cfg.approvedConnectorIds.length,
      connectedCount: 0,
      items: [],
    },
    agentWorkspace: {
      platform,
      detected: false,
      available: false,
      previewSupported: false,
      executionSupported: false,
      previewMode: "detection-only",
      experimentalAgenticEnabled: false,
      agentAccountDetected: false,
      policyBlocked: false,
      windowsBuild: null,
      sessionIsolationLevel: "unavailable",
      recommendedBackend: null,
      fallbackConstrainedAvailable: false,
      reason: isWin
        ? "Not probed yet (Windows Agent Platform is off; Windows Agent Workspace preview is strictly detection-only)."
        : nonWinReason,
    },
    isolatedWorkspace: {
      platform,
      defaultBackend: null,
      available: false,
      isolationLevel: "unavailable",
      summary: isWin
        ? "Not probed yet. Windows has no default virtual display backend; Agent Workspace preview is strictly detection-only (execution disabled), and Job-Object constrained fallback is process-lifecycle only."
        : platform === "linux"
          ? "Linux supports real virtual displays (Xvfb / KWin-Xwayland) with rootless bubblewrap sandboxing."
          : nonWinReason,
      backends: [],
    },
    lastProbedAt: null,
    detail: isWin ? DEFAULT_WINDOWS_AGENT_PLATFORM_OFF_DETAIL : `${DEFAULT_WINDOWS_AGENT_PLATFORM_OFF_DETAIL} ${nonWinReason}`,
  };
}
