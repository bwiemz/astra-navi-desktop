import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ambiguousPluginToolNames,
  pluginExecutorKey,
  type PluginToolExecutor,
} from "../../core/agentTools.ts";
import {
  CommunityPublisherKeyringError,
  type CommunityPublisherKeyring,
} from "../../core/communityPublisherKeys.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { CostAuditLog } from "../../core/costAudit.ts";
import type { LocalEmbedder } from "../../core/embedder.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { ExclusionPolicy } from "../../core/exclusionPolicy.ts";
import { isCodeRunTestsToolName } from "../../core/ideBridge.ts";
import type { McpHub } from "../../core/mcpClient.ts";
import type { McpLockfileStore } from "../../core/mcpLockfile.ts";
import { PLUGIN_REMOTE_WAITS_OFFLINE, type OfflineCoordinator } from "../../core/offlineCoordinator.ts";
import { noteToolSequence, type PolicyContext } from "../../core/permissions.ts";
import {
  checkPluginApproval,
  describePluginReach,
  formatPluginApprovalReview,
  pinPluginApproval,
  pluginPinId,
  unpinPluginApproval,
  type PluginApprovalCheck,
  type PluginApprovalState,
  type PluginApprovalTrustMetadata,
  type PluginReach,
} from "../../core/pluginApproval.ts";
import {
  applyPluginConnectionRemove,
  applyPluginConnectionSave,
  listPluginConnections,
  pluginConnectionSpecs,
  pluginSettingsForRun,
  testPluginConnectionAddress,
  validatePluginConnectionAddress,
} from "../../core/pluginConnections.ts";
import {
  astraListenerPorts,
  PLUGIN_SANDBOX_MAX_TIMEOUT_MS,
  pluginActionTraits,
  PluginSandbox,
  type PluginSandboxResult,
} from "../../core/pluginSandbox.ts";
import {
  getPluginRuntime,
  PluginRegistry,
  pluginSequenceName,
  resolvePluginTool,
  type PluginManifest,
  type PluginPermissionScope,
  type PluginToolSpec,
} from "../../core/pluginSdk.ts";
import {
  checkPluginPlatformSupport,
  DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
  getPluginSandboxPlatformSummary,
  loadAndVerifyAllPlugins,
  loadAndVerifyPluginDirectory,
  type LoadedVerifiedPlugin,
} from "../../core/pluginSigning.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import type { PluginActionTraits, ToolSequenceGuard } from "../../core/riskRules.ts";
import type { TransientDirs } from "../../core/transientDirs.ts";
import { WasmActiveProcessRegistry } from "../../core/wasmPluginHost.ts";
import type {
  PluginConnectionActionResult,
  PluginConnectionRef,
  PluginConnectionSaveInput,
  PluginConnectionsView,
} from "../../shared/pluginConnections.ts";
import {
  COMMUNITY_PUBLISHER_RPC_METHODS,
  type CommunityKeyCallerOrigin,
  type WasmPluginTrustTier,
} from "../../shared/wasmCommunityIpc.ts";
import type {
  PluginRuntimeKind,
  PluginSandboxPlatformSummary,
  WasmtimeProbeStatus,
} from "../../shared/wasmPluginSandbox.ts";
import type { DaemonRpcContext, DaemonRpcHandler } from "../ipcServer.ts";

export interface PluginSandboxRuntimeOptions {
  platform?: NodeJS.Platform;
  probeBwrap?: () => Promise<boolean>;
  probeWasmtime?: () => Promise<WasmtimeProbeStatus>;
  wasmtimeBin?: string;
  wasmFuel?: number;
  wasmMemoryMb?: number;
  trustedPublicKeysPem?: readonly string[];
  resolveHost?: (host: string) => Promise<string[]>;
}

export interface PluginLifecycleHandlerDeps {
  config: ConfigStore;
  getWorkspaceDir: () => string;
  getHomeDir: () => string;
  getPluginsDir: () => string;
  getPluginSandboxOptions: () => PluginSandboxRuntimeOptions | undefined;
  getPluginPolicyContext: () => PolicyContext;
  getCostAudit: () => CostAuditLog | undefined;
  getExclusionPolicy: () => ExclusionPolicy | undefined;
  getResourceGovernor: () => ResourceGovernor | null;
  getEmbedder: () => LocalEmbedder | null;
  getEncryptedStore: () => EncryptedStore | null;
  getCommunityKeyStore: () => CommunityPublisherKeyring | null;
  getMcpHub: () => McpHub | null;
  getOfflineCoordinator: () => OfflineCoordinator | null;
  getDynamicLoopbackPorts?: () => readonly number[];
  getTransientDirs?: () => Pick<TransientDirs, "scratch"> | null | undefined;
  wasmActiveProcessRegistry?: WasmActiveProcessRegistry;
  sequenceGuard: ToolSequenceGuard;
}

export interface PluginListItem {
  id: string;
  name: string;
  version: string;
  description: string;
  defaultEnabled: boolean;
  signedPluginsEnabled: boolean;
  approved: boolean;
  verifiedSignature: boolean;
  platformSupported: boolean;
  bwrapAvailable: boolean;
  wasmtimeAvailable: boolean;
  runtime: PluginRuntimeKind;
  trustTier?: WasmPluginTrustTier;
  permissions: PluginPermissionScope[];
  tools: PluginToolSpec[];
  /** What it can reach, as shown at approval, and the fingerprint that names it. */
  reach?: PluginReach;
  /** `changed`: approved once, different now, and waiting to be approved again. */
  approval?: PluginApprovalState;
  approvalChanges?: string[];
  error?: string;
}

export interface PendingPluginApprovalsResult {
  pending: {
    pluginId: string;
    name: string;
    state: PluginApprovalState;
    fingerprint: string;
    summary: string;
    changes: string[];
  }[];
  errors: Record<string, string>;
}

export interface PluginLifecycleController {
  getPluginRegistry(): PluginRegistry | null;
  getPluginExecutors(): ReadonlyMap<string, PluginToolExecutor>;
  getPluginSandbox(): PluginSandbox | null;
  getWasmActiveProcessRegistry(): WasmActiveProcessRegistry;
  getPluginSandboxStatus(): Promise<PluginSandboxPlatformSummary>;
  pluginActionTraitsFor(toolName: string): PluginActionTraits | undefined;
  syncPluginsFromConfig(): Promise<void>;
  listPlugins(): Promise<PluginListItem[]>;
  pendingPluginApprovals(): Promise<PendingPluginApprovalsResult>;
  approvePlugin(
    pluginId: string,
    fingerprint?: string,
  ): Promise<{ ok: boolean; message: string; fingerprint?: string }>;
  revokePlugin(pluginId: string): Promise<{ ok: boolean; message: string }>;
  executeApprovedPluginTool(
    pluginId: string,
    toolName: string,
    input: Record<string, unknown>,
    taskId?: string,
    signal?: AbortSignal,
  ): Promise<PluginSandboxResult>;
  pluginConnectionsView(): Promise<PluginConnectionsView>;
  savePluginConnection(input: PluginConnectionSaveInput): Promise<PluginConnectionActionResult>;
  removePluginConnection(input: PluginConnectionRef): Promise<PluginConnectionActionResult>;
  testPluginConnection(input: PluginConnectionRef): Promise<PluginConnectionActionResult>;
  resolveCommunityKeyCallerOrigin(
    params: Record<string, unknown>,
    ctx: DaemonRpcContext,
  ): CommunityKeyCallerOrigin;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
  dispose(): Promise<void>;
}

/**
 * Why some of an approved plugin's tools are held back: a name of one of them (its own, or the
 * one with the plugin in it) could also mean another approved plugin's tool, so it is offered
 * by neither in chat and refused for a workflow step (`resolvePluginTool`). Null when none.
 */
function sharedToolNote(
  pluginId: string,
  tools: readonly { name: string }[] | undefined,
  ambiguous: ReadonlyMap<string, readonly string[]>,
): string | null {
  const lines = (tools ?? []).flatMap((tool) =>
    [tool.name, `plugin:${pluginId}:${tool.name}`].flatMap((name) => {
      const others = (ambiguous.get(name) ?? []).filter((id) => id !== pluginId);
      return others.length > 0
        ? [
            `The name ${name} (its tool ${tool.name}) could also mean a tool of ${others.join(", ")}: it is not offered to her in chat, and a workflow step that uses it is refused. Turn one of these plugins off to use it again.`,
          ]
        : [];
    }),
  );
  return lines.length > 0 ? lines.join(" ") : null;
}

function pluginHoldReason(pluginId: string, check: PluginApprovalCheck): string {
  if (check.state === "refused") {
    return check.changes[0] ?? `Plugin "${pluginId}" cannot be approved as it is.`;
  }
  const why =
    check.state === "changed"
      ? "what it can do changed since you approved it"
      : "it was turned on without what it can reach being shown";
  return `Plugin "${pluginId}" is not approved: ${why}. Run astra plugin pending to see it, then approve it.`;
}

/** Why a connection was not saved. The settings store's own words say what to do. */
function notSavedMessage(error: unknown): string {
  const why = error instanceof Error ? error.message : String(error);
  return `Not saved. ${why}`;
}

/** Said when a connection is changed while her data is locked: nothing saved can be read. */
const CONNECTIONS_LOCKED =
  "Not saved. Her data is locked, so the connections saved for this plugin cannot be read or changed. Unlock her data, then try again.";

function blockedPluginRun(reason: string): PluginSandboxResult {
  return {
    ok: false,
    blocked: true,
    timedOut: false,
    isolated: false,
    sandboxBackend: "none",
    reason,
    error: reason,
  };
}

export function createPluginLifecycleHandlers(
  deps: PluginLifecycleHandlerDeps,
): PluginLifecycleController {
  let pluginRegistry: PluginRegistry | null = null;
  let pluginSandbox: PluginSandbox | null = null;
  const wasmActiveProcessRegistry =
    deps.wasmActiveProcessRegistry ?? new WasmActiveProcessRegistry();
  const verifiedPlugins = new Map<string, Extract<LoadedVerifiedPlugin, { ok: true }>>();
  const pluginVerificationErrors = new Map<string, string>();
  const pluginApprovalChecks = new Map<string, PluginApprovalCheck>();
  const pluginExecutors = new Map<string, PluginToolExecutor>();

  function reservedLoopbackPorts(): number[] {
    return astraListenerPorts(deps.config.value, deps.getDynamicLoopbackPorts?.());
  }

  function resolveCommunityPublisherFingerprint(publisherKeyId?: string): string | null {
    if (!publisherKeyId) return null;
    const store = deps.getCommunityKeyStore();
    if (!store || store.isLocked()) return null;
    try {
      const matched = store.listPublisherKeys().find((k) => k.id === publisherKeyId);
      return matched?.fingerprintSha256 ?? null;
    } catch {
      return null;
    }
  }

  function pluginTrustFor(verified: {
    trustTier?: WasmPluginTrustTier;
    publisherKeyId?: string;
  }): PluginApprovalTrustMetadata {
    const trustTier: WasmPluginTrustTier = verified.trustTier ?? "first-party";
    if (trustTier === "verified-proof-carrying") {
      return {
        trustTier,
        publisherFingerprintSha256: resolveCommunityPublisherFingerprint(verified.publisherKeyId),
      };
    }
    if (trustTier === "community-publisher") {
      return {
        trustTier,
        publisherFingerprintSha256: resolveCommunityPublisherFingerprint(verified.publisherKeyId),
      };
    }
    if (trustTier === "dev-unsigned") {
      return { trustTier, publisherFingerprintSha256: null };
    }
    return { trustTier: "first-party" };
  }

  async function peekPluginRuntimeHint(pluginDir: string): Promise<PluginRuntimeKind> {
    try {
      const raw = JSON.parse(await readFile(join(pluginDir, "manifest.json"), "utf8")) as unknown;
      if (
        typeof raw === "object" &&
        raw !== null &&
        (raw as Record<string, unknown>)["runtime"] === "wasm"
      ) {
        return "wasm";
      }
    } catch {
      // Fall back to default native runtime hint on missing/malformed manifest.
    }
    return "node";
  }

  /** The sealed pin file, loaded: plugin approvals are pinned beside the MCP tool pins. */
  async function pluginPins(): Promise<McpLockfileStore> {
    const mcpHub = deps.getMcpHub();
    if (!mcpHub) {
      throw new Error("Plugin approvals are not available until the daemon has started.");
    }
    return mcpHub.loadedLockfile();
  }

  /** What this plugin can reach with the connections saved for it now, bound to its verified trust metadata. */
  function pluginReachFor(
    manifest: PluginManifest,
    trust?: PluginApprovalTrustMetadata,
  ): PluginReach {
    return describePluginReach(manifest, {
      configured: deps.config.value.wave2.pluginConnections[manifest.id]?.destinations ?? [],
      reservedLoopbackPorts: reservedLoopbackPorts(),
      ...(trust?.trustTier !== undefined ? { trustTier: trust.trustTier } : {}),
      ...(trust?.publisherFingerprintSha256 !== undefined
        ? { publisherFingerprintSha256: trust.publisherFingerprintSha256 }
        : {}),
    });
  }

  async function forgetRemovedPlugins(pluginsDir: string): Promise<Set<string> | null> {
    if (!deps.getEncryptedStore()) return null;
    let present: Set<string>;
    try {
      present = new Set(
        readdirSync(pluginsDir, { withFileTypes: true })
          // A link to a folder is still the plugin being there.
          .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
          .map((entry) => entry.name),
      );
    } catch {
      return null;
    }
    if (present.size === 0) return null;
    const wave2 = deps.config.value.wave2;
    const gone = [
      ...new Set([...Object.keys(wave2.pluginConnections), ...wave2.enabledPlugins]),
    ].filter((id) => !present.has(id));
    if (gone.length === 0) return present;
    const pluginConnections = Object.fromEntries(
      Object.entries(wave2.pluginConnections).filter(([id]) => present.has(id)),
    );
    try {
      await deps.config.update({
        wave2: {
          ...wave2,
          enabledPlugins: wave2.enabledPlugins.filter((id) => present.has(id)),
          pluginConnections,
        },
      });
    } catch (error) {
      // Sealed settings that did not open are left exactly as they are; tried again next start.
      console.warn("[plugins] a removed plugin's connections could not be forgotten yet:", error);
    }
    return present;
  }

  async function sweepPluginPins(present: ReadonlySet<string> | null): Promise<void> {
    try {
      const pins = await pluginPins();
      const on = new Set(deps.config.value.wave2.enabledPlugins);
      const prefix = pluginPinId("");
      for (const pinId of Object.keys(pins.snapshot().servers)) {
        if (!pinId.startsWith(prefix)) continue;
        const id = pinId.slice(prefix.length);
        if (!on.has(id) || (present !== null && !present.has(id))) await pins.removeServer(pinId);
      }
    } catch (error) {
      if (deps.getMcpHub())
        console.warn("[plugins] stale plugin approvals could not be cleared:", error);
    }
  }

  async function verifiedPluginForConnections(
    pluginId: string,
  ): Promise<
    | { ok: true; manifest: PluginManifest; trust: PluginApprovalTrustMetadata }
    | { ok: false; message: string }
  > {
    const cleanId = pluginId.trim();
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(cleanId)) {
      return {
        ok: false,
        message: `"${pluginId}" is not a plugin id. Run astra plugin list to see them.`,
      };
    }
    const sandboxOpts = deps.getPluginSandboxOptions();
    const verified = await loadAndVerifyPluginDirectory(join(deps.getPluginsDir(), cleanId), {
      trustedPublicKeysPem: sandboxOpts?.trustedPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
      evalContext: deps.getPluginPolicyContext(),
      trustVerifier: deps.getCommunityKeyStore(),
    });
    if (!verified.ok) {
      return {
        ok: false,
        message: `"${cleanId}" cannot be set up: ${verified.reason} Reinstall the app to restore its plugins.`,
      };
    }
    return { ok: true, manifest: verified.manifest, trust: pluginTrustFor(verified) };
  }

  /** After a connection is saved: whether the plugin can use it yet, and what to do if not. */
  async function pluginApprovalNote(
    manifest: PluginManifest,
    trust?: PluginApprovalTrustMetadata,
  ): Promise<string> {
    const pins = await pluginPins().catch(() => null);
    const check: PluginApprovalCheck = pins
      ? checkPluginApproval(pins, manifest, pluginReachFor(manifest, trust))
      : { state: "not-approved", changes: [] };
    const wanted = deps.config.value.wave2.enabledPlugins.includes(manifest.id);
    if (wanted && check.state === "approved") return "The plugin is approved and can use it.";
    if (check.state === "refused") {
      return "The plugin cannot be approved as it is; see what it says under the plugin.";
    }
    return wanted
      ? "The plugin is turned off until you approve it again with this address shown."
      : "The plugin is not approved yet. Approve it to let it run.";
  }

  function pluginActionTraitsFor(toolName: string): PluginActionTraits | undefined {
    const traitsOf = (pluginId: string): PluginActionTraits => {
      const plugin = verifiedPlugins.get(pluginId);
      if (!plugin) return { readsLocalData: true, reachesOffMachine: true };
      return pluginActionTraits(
        plugin.manifest,
        deps.config.value.wave2.pluginConnections[pluginId]?.destinations ?? [],
      );
    };
    const resolved = resolvePluginTool(
      pluginRegistry?.listApprovedDeclaredTools() ?? [],
      toolName,
    );
    if (resolved.ok) return traitsOf(resolved.tool.pluginId);
    if (resolved.why === "unknown") return undefined;
    const all = resolved.pluginIds.map(traitsOf);
    return {
      readsLocalData: all.some((t) => t.readsLocalData),
      reachesOffMachine: all.some((t) => t.reachesOffMachine),
    };
  }

  async function getPluginSandboxStatus(): Promise<PluginSandboxPlatformSummary> {
    const sandboxOpts = deps.getPluginSandboxOptions();
    return getPluginSandboxPlatformSummary({
      platform: sandboxOpts?.platform,
      probeBwrap: sandboxOpts?.probeBwrap,
      probeWasmtime: sandboxOpts?.probeWasmtime,
      wasmtimeBin: sandboxOpts?.wasmtimeBin,
    });
  }

  async function executeApprovedPluginTool(
    pluginId: string,
    toolName: string,
    input: Record<string, unknown>,
    taskId?: string,
    signal?: AbortSignal,
  ): Promise<PluginSandboxResult> {
    if (deps.config.value.tier10.signedPlugins !== true || !pluginRegistry?.enabled) {
      return {
        ok: false,
        blocked: true,
        timedOut: false,
        isolated: false,
        sandboxBackend: "none",
        reason: "Signed plugins are disabled.",
        error: "Signed plugins are disabled.",
      };
    }
    if (!pluginRegistry.isPluginApproved(pluginId)) {
      return {
        ok: false,
        blocked: true,
        timedOut: false,
        isolated: false,
        sandboxBackend: "none",
        reason: `Plugin "${pluginId}" is not explicitly approved.`,
        error: `Plugin "${pluginId}" is not explicitly approved.`,
      };
    }
    const verified = verifiedPlugins.get(pluginId);
    if (!verified || !pluginSandbox) {
      return {
        ok: false,
        blocked: true,
        timedOut: false,
        isolated: false,
        sandboxBackend: "none",
        reason: `Plugin "${pluginId}" is not loaded or verified.`,
        error: `Plugin "${pluginId}" is not loaded or verified.`,
      };
    }
    const policyCtx = deps.getPluginPolicyContext();
    if (policyCtx.handsOff) {
      return {
        ok: false,
        blocked: true,
        timedOut: false,
        isolated: false,
        sandboxBackend: "none",
        reason: `Hands-off mode blocks plugin execution ("${pluginId}").`,
        error: `Hands-off mode blocks plugin execution ("${pluginId}").`,
      };
    }
    let approval: PluginApprovalCheck;
    try {
      approval = checkPluginApproval(
        await pluginPins(),
        verified.manifest,
        pluginReachFor(verified.manifest, pluginTrustFor(verified)),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return blockedPluginRun(reason);
    }
    if (approval.state !== "approved") {
      return blockedPluginRun(pluginHoldReason(pluginId, approval));
    }
    const configuredVaultRoots = deps.config.value.wave2.vaultRoots;
    const connection = deps.config.value.wave2.pluginConnections[pluginId];
    const forRun = connection ? pluginSettingsForRun(verified.manifest, connection) : null;
    const timeoutMs = isCodeRunTestsToolName(toolName)
      ? PLUGIN_SANDBOX_MAX_TIMEOUT_MS
      : undefined;
    return pluginSandbox.execute({
      manifest: verified.manifest,
      ...(verified.manifestBytes ? { manifestBytes: verified.manifestBytes } : {}),
      signature: verified.signature,
      entryBytes: verified.entryBytes,
      entryPath: verified.entryPath,
      action: toolName,
      input,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(configuredVaultRoots.length > 0 ? { approvedRoots: configuredVaultRoots } : {}),
      ...(connection && connection.destinations.length > 0
        ? { networkDestinations: connection.destinations }
        : {}),
      ...(forRun ? { settings: forRun.settings } : {}),
      ...(forRun && forRun.secretHosts.length > 0 ? { onlyDestinations: forRun.secretHosts } : {}),
      ...(deps.getOfflineCoordinator()?.isOffline()
        ? { holdRemote: PLUGIN_REMOTE_WAITS_OFFLINE }
        : {}),
      taskId,
      trustMode: "bundled",
      evalContext: policyCtx,
      ...(signal ? { signal } : {}),
    });
  }

  async function syncPluginsFromConfig(): Promise<void> {
    const sandboxOpts = deps.getPluginSandboxOptions();
    const trustedKeys = sandboxOpts?.trustedPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM;
    const cfg = deps.config.value;
    const pluginsEnabled = cfg.tier10.signedPlugins === true;
    const approvedIds = new Set(cfg.wave2.enabledPlugins);
    const pluginsDir = deps.getPluginsDir();

    if (!pluginRegistry) {
      pluginRegistry = new PluginRegistry({
        enabled: pluginsEnabled,
        trustedPublicKeysPem: trustedKeys,
        trustVerifier: () => deps.getCommunityKeyStore(),
      });
    } else {
      pluginRegistry.enabled = pluginsEnabled;
    }

    if (!pluginSandbox) {
      pluginSandbox = new PluginSandbox({
        trustedPublicKeysPem: trustedKeys,
        workspaceDir: deps.getWorkspaceDir(),
        homeDir: deps.getHomeDir() || homedir(),
        pluginsDir,
        costAudit: () => deps.getCostAudit(),
        policyContext: deps.getPluginPolicyContext(),
        exclusionPolicy: () => deps.getExclusionPolicy(),
        reservedLoopbackPorts: () => reservedLoopbackPorts(),
        resourceGovernor: () => deps.getResourceGovernor(),
        embedder: () => deps.getEmbedder(),
        encryptedStore: () => deps.getEncryptedStore(),
        communityKeyStore: () => deps.getCommunityKeyStore(),
        transientDirs: () => deps.getTransientDirs?.() ?? null,
        wasmActiveProcessRegistry,
        ...(sandboxOpts?.resolveHost !== undefined ? { resolveHost: sandboxOpts.resolveHost } : {}),
        ...(sandboxOpts?.platform !== undefined ? { platform: sandboxOpts.platform } : {}),
        ...(sandboxOpts?.probeBwrap !== undefined ? { probeBwrap: sandboxOpts.probeBwrap } : {}),
        ...(sandboxOpts?.probeWasmtime !== undefined
          ? { probeWasmtime: sandboxOpts.probeWasmtime }
          : {}),
        ...(sandboxOpts?.wasmtimeBin !== undefined ? { wasmtimeBin: sandboxOpts.wasmtimeBin } : {}),
        ...(sandboxOpts?.wasmFuel !== undefined ? { wasmFuel: sandboxOpts.wasmFuel } : {}),
        ...(sandboxOpts?.wasmMemoryMb !== undefined
          ? { wasmMemoryMb: sandboxOpts.wasmMemoryMb }
          : {}),
      });
    }

    for (const existing of pluginRegistry.list()) {
      pluginRegistry.revokePlugin(existing.id);
    }
    verifiedPlugins.clear();
    pluginVerificationErrors.clear();
    pluginApprovalChecks.clear();
    pluginExecutors.clear();

    const present = await forgetRemovedPlugins(pluginsDir);

    if (!pluginsEnabled) {
      return;
    }
    await sweepPluginPins(present);

    let pins: McpLockfileStore | null = null;
    let pinsError: string | null = null;
    try {
      pins = await pluginPins();
    } catch (error) {
      pinsError = error instanceof Error ? error.message : String(error);
    }

    const [nativePlatformSupport, wasmPlatformSupport] = await Promise.all([
      checkPluginPlatformSupport({
        platform: sandboxOpts?.platform,
        runtime: "node",
        probeBwrap: sandboxOpts?.probeBwrap,
      }),
      checkPluginPlatformSupport({
        platform: sandboxOpts?.platform,
        runtime: "wasm",
        probeWasmtime: sandboxOpts?.probeWasmtime,
        wasmtimeBin: sandboxOpts?.wasmtimeBin,
      }),
    ]);
    const evalCtx = deps.getPluginPolicyContext();
    const discovered = await loadAndVerifyAllPlugins(pluginsDir, {
      trustedPublicKeysPem: trustedKeys,
      evalContext: evalCtx,
      trustVerifier: deps.getCommunityKeyStore(),
    });

    for (const item of discovered) {
      if (!item.ok) {
        pluginVerificationErrors.set(item.id, item.reason);
        continue;
      }
      verifiedPlugins.set(item.id, item);
      const itemRuntime = getPluginRuntime(item.manifest);
      const itemPlatformSupport =
        itemRuntime === "wasm" ? wasmPlatformSupport : nativePlatformSupport;
      const wanted = approvedIds.has(item.id);
      const check: PluginApprovalCheck = pins
        ? checkPluginApproval(pins, item.manifest, pluginReachFor(item.manifest, pluginTrustFor(item)))
        : { state: "not-approved", changes: [] };
      if (wanted) pluginApprovalChecks.set(item.id, check);
      const shouldApprove = itemPlatformSupport.ok && wanted && check.state === "approved";
      const regRes = await pluginRegistry.register({
        manifest: item.manifest,
        ...(item.manifestBytes ? { manifestBytes: item.manifestBytes } : {}),
        signature: item.signature,
        entryBytes: item.entryBytes,
        evalContext: evalCtx,
        approvedByUser: shouldApprove,
        trustVerifier: deps.getCommunityKeyStore(),
      });
      if (!regRes.ok) {
        pluginVerificationErrors.set(item.id, regRes.reason);
        continue;
      }
      if (!itemPlatformSupport.ok && approvedIds.has(item.id)) {
        pluginVerificationErrors.set(item.id, itemPlatformSupport.reason);
      } else if (wanted && check.state !== "approved") {
        pluginVerificationErrors.set(item.id, pinsError ?? pluginHoldReason(item.id, check));
      }
      if (shouldApprove) {
        for (const spec of item.manifest.tools ?? []) {
          pluginExecutors.set(
            pluginExecutorKey(item.id, spec.name),
            async (toolName, input, options) => {
              const execRes = await executeApprovedPluginTool(
                item.id,
                toolName,
                input,
                undefined,
                options?.signal,
              );
              if (!execRes.ok) {
                throw new Error(execRes.error || execRes.reason || `Plugin "${item.id}" failed.`);
              }
              return JSON.stringify(execRes.result ?? execRes.output ?? {});
            },
          );
        }
      }
    }
  }

  async function listPlugins(): Promise<PluginListItem[]> {
    const pins = await pluginPins().catch(() => null);
    const sandboxOpts = deps.getPluginSandboxOptions();
    const trustedKeys = sandboxOpts?.trustedPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM;
    const platform = sandboxOpts?.platform ?? process.platform;
    const nativePlatformSupported = platform === "linux";
    const [nativeCheck, wasmCheck] = await Promise.all([
      checkPluginPlatformSupport({
        platform,
        runtime: "node",
        probeBwrap: sandboxOpts?.probeBwrap,
      }),
      checkPluginPlatformSupport({
        platform,
        runtime: "wasm",
        probeWasmtime: sandboxOpts?.probeWasmtime,
        wasmtimeBin: sandboxOpts?.wasmtimeBin,
      }),
    ]);
    const bwrapAvailable = nativeCheck.ok;
    const wasmtimeAvailable = wasmCheck.ok;
    const signedPluginsEnabled = deps.config.value.tier10.signedPlugins === true;
    const approvedSet = new Set(deps.config.value.wave2.enabledPlugins);
    const items = await loadAndVerifyAllPlugins(deps.getPluginsDir(), {
      trustedPublicKeysPem: trustedKeys,
      evalContext: deps.getPluginPolicyContext(),
      trustVerifier: deps.getCommunityKeyStore(),
    });
    const shared = ambiguousPluginToolNames(pluginRegistry?.listApprovedDeclaredTools() ?? []);
    return items.map((item) => {
      if (!item.ok) {
        return {
          id: item.id,
          name: item.id,
          version: "0.0.0",
          description: "Unverified or tampered plugin bundle.",
          defaultEnabled: false,
          signedPluginsEnabled,
          approved: false,
          verifiedSignature: false,
          platformSupported: nativePlatformSupported,
          bwrapAvailable,
          wasmtimeAvailable,
          runtime: "node",
          permissions: [],
          tools: [],
          error: item.reason,
        };
      }
      const runtime = getPluginRuntime(item.manifest);
      const itemPlatformCheck = runtime === "wasm" ? wasmCheck : nativeCheck;
      const itemPlatformSupported =
        runtime === "wasm"
          ? platform === "linux" || platform === "win32" || platform === "darwin"
          : nativePlatformSupported;
      const isApproved =
        signedPluginsEnabled &&
        itemPlatformCheck.ok &&
        approvedSet.has(item.id) &&
        Boolean(pluginRegistry?.isPluginApproved(item.id));
      const reach = pluginReachFor(item.manifest, pluginTrustFor(item));
      const check: PluginApprovalCheck = pins
        ? checkPluginApproval(pins, item.manifest, reach)
        : { state: "not-approved", changes: [] };
      const held = approvedSet.has(item.id) && check.state !== "approved";
      const clash = isApproved
        ? sharedToolNote(item.manifest.id, item.manifest.tools, shared)
        : null;
      return {
        id: item.manifest.id,
        name: item.manifest.name,
        version: item.manifest.version,
        description: item.manifest.description,
        defaultEnabled: item.manifest.defaultEnabled ?? false,
        signedPluginsEnabled,
        approved: isApproved,
        verifiedSignature: true,
        platformSupported: itemPlatformSupported,
        bwrapAvailable,
        wasmtimeAvailable,
        runtime,
        trustTier: item.trustTier ?? "first-party",
        permissions: [...item.manifest.permissions],
        tools: [...(item.manifest.tools ?? [])],
        reach,
        approval:
          approvedSet.has(item.id) || check.state === "refused" ? check.state : "not-approved",
        approvalChanges: check.changes,
        ...(!itemPlatformCheck.ok
          ? { error: itemPlatformCheck.reason }
          : held
            ? { error: pluginHoldReason(item.id, check) }
            : clash
              ? { error: clash }
              : {}),
      };
    });
  }

  async function pendingPluginApprovals(): Promise<PendingPluginApprovalsResult> {
    const pins = await pluginPins();
    const sandboxOpts = deps.getPluginSandboxOptions();
    const trustedKeys = sandboxOpts?.trustedPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM;
    const wanted = new Set(deps.config.value.wave2.enabledPlugins);
    const items = await loadAndVerifyAllPlugins(deps.getPluginsDir(), {
      trustedPublicKeysPem: trustedKeys,
      evalContext: deps.getPluginPolicyContext(),
      trustVerifier: deps.getCommunityKeyStore(),
    });
    const pending: PendingPluginApprovalsResult["pending"] = [];
    const errors: Record<string, string> = {};
    for (const item of items) {
      if (!wanted.has(item.id)) continue;
      if (!item.ok) {
        errors[item.id] = item.reason;
        continue;
      }
      const reach = pluginReachFor(item.manifest, pluginTrustFor(item));
      const check = checkPluginApproval(pins, item.manifest, reach);
      if (check.state === "approved") continue;
      if (check.state === "refused") {
        errors[item.id] = reach.error ?? "It cannot be approved as it is.";
        continue;
      }
      pending.push({
        pluginId: item.id,
        name: item.manifest.name,
        state: check.state,
        fingerprint: reach.fingerprint,
        summary: formatPluginApprovalReview(reach, check),
        changes: check.changes,
      });
    }
    return { pending, errors };
  }

  async function approvePlugin(
    pluginId: string,
    fingerprint?: string,
  ): Promise<{ ok: boolean; message: string; fingerprint?: string }> {
    const cleanId = pluginId.trim();
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(cleanId)) {
      return { ok: false, message: `Invalid plugin identifier "${pluginId}".` };
    }
    const sandboxOpts = deps.getPluginSandboxOptions();
    const pluginDir = join(deps.getPluginsDir(), cleanId);
    const runtimeHint = await peekPluginRuntimeHint(pluginDir);
    const platformCheck = await checkPluginPlatformSupport({
      platform: sandboxOpts?.platform,
      runtime: runtimeHint,
      probeBwrap: sandboxOpts?.probeBwrap,
      probeWasmtime: sandboxOpts?.probeWasmtime,
      wasmtimeBin: sandboxOpts?.wasmtimeBin,
    });
    if (!platformCheck.ok) {
      return { ok: false, message: platformCheck.reason };
    }
    const trustedKeys = sandboxOpts?.trustedPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM;
    const verified = await loadAndVerifyPluginDirectory(pluginDir, {
      trustedPublicKeysPem: trustedKeys,
      evalContext: deps.getPluginPolicyContext(),
      trustVerifier: deps.getCommunityKeyStore(),
    });
    if (!verified.ok) {
      return { ok: false, message: verified.reason };
    }
    const verifiedRuntime = getPluginRuntime(verified.manifest);
    if (verifiedRuntime !== runtimeHint) {
      const recheck = await checkPluginPlatformSupport({
        platform: sandboxOpts?.platform,
        runtime: verifiedRuntime,
        probeBwrap: sandboxOpts?.probeBwrap,
        probeWasmtime: sandboxOpts?.probeWasmtime,
        wasmtimeBin: sandboxOpts?.wasmtimeBin,
      });
      if (!recheck.ok) {
        return { ok: false, message: recheck.reason };
      }
    }
    const reach = pluginReachFor(verified.manifest, pluginTrustFor(verified));
    if (reach.error) {
      return { ok: false, message: reach.lines.join("\n") };
    }
    let pins: McpLockfileStore;
    try {
      pins = await pluginPins();
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    const check = checkPluginApproval(pins, verified.manifest, reach);
    const given = fingerprint?.trim().toLowerCase() ?? "";
    if (!given) {
      return {
        ok: false,
        fingerprint: reach.fingerprint,
        message: `Not approved yet. Read what this plugin can do, then approve what is shown.\n\n${formatPluginApprovalReview(reach, check)}`,
      };
    }
    if (given !== reach.fingerprint) {
      return {
        ok: false,
        fingerprint: reach.fingerprint,
        message: `Not approved: what "${verified.id}" can do now is not what was shown (fingerprint ${reach.fingerprint}, not ${given}). Read it again and approve what is shown.\n\n${formatPluginApprovalReview(reach, check)}`,
      };
    }
    await pinPluginApproval(pins, verified.manifest, reach);
    const nextEnabled = [...new Set([...deps.config.value.wave2.enabledPlugins, verified.id])].sort();
    await deps.config.update({
      tier10: { ...deps.config.value.tier10, signedPlugins: true },
      wave2: { ...deps.config.value.wave2, enabledPlugins: nextEnabled },
    });
    await syncPluginsFromConfig();
    return {
      ok: true,
      fingerprint: reach.fingerprint,
      message: `Approved "${verified.id}".\n\n${reach.lines.join("\n")}`,
    };
  }

  async function revokePlugin(pluginId: string): Promise<{ ok: boolean; message: string }> {
    const cleanId = pluginId.trim();
    const nextEnabled = deps.config.value.wave2.enabledPlugins.filter((id) => id !== cleanId);
    await deps.config.update({
      wave2: { ...deps.config.value.wave2, enabledPlugins: nextEnabled },
    });
    await wasmActiveProcessRegistry.abortByPluginId(
      cleanId,
      `Approval for plugin "${cleanId}" was revoked.`,
    );
    const pins = await pluginPins().catch(() => null);
    if (pins) await unpinPluginApproval(pins, cleanId);
    await syncPluginsFromConfig();
    return {
      ok: true,
      message: `Revoked approval for plugin "${cleanId}".`,
    };
  }

  async function pluginConnectionsView(): Promise<PluginConnectionsView> {
    const pins = await pluginPins().catch(() => null);
    const sandboxOpts = deps.getPluginSandboxOptions();
    const [nativeCheck, wasmCheck, sandbox] = await Promise.all([
      checkPluginPlatformSupport({
        platform: sandboxOpts?.platform,
        runtime: "node",
        probeBwrap: sandboxOpts?.probeBwrap,
      }),
      checkPluginPlatformSupport({
        platform: sandboxOpts?.platform,
        runtime: "wasm",
        probeWasmtime: sandboxOpts?.probeWasmtime,
        wasmtimeBin: sandboxOpts?.wasmtimeBin,
      }),
      getPluginSandboxStatus(),
    ]);
    const wave2 = deps.config.value.wave2;
    const wanted = new Set(wave2.enabledPlugins);
    const items = await loadAndVerifyAllPlugins(deps.getPluginsDir(), {
      trustedPublicKeysPem: sandboxOpts?.trustedPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
      evalContext: deps.getPluginPolicyContext(),
      trustVerifier: deps.getCommunityKeyStore(),
    });
    const plugins: PluginConnectionsView["plugins"] = [];
    for (const item of items) {
      if (!item.ok) {
        plugins.push({
          id: item.id,
          name: item.id,
          description: "",
          version: "",
          runtime: "node",
          problem: `This plugin cannot be used: ${item.reason} Reinstall the app to restore it.`,
          approval: "refused",
          approvalChanges: [],
          reachLines: [],
          fingerprint: "",
          connections: [],
          addable: [],
        });
        continue;
      }
      const runtime = getPluginRuntime(item.manifest);
      const itemPlatformCheck = runtime === "wasm" ? wasmCheck : nativeCheck;
      const reach = pluginReachFor(item.manifest, pluginTrustFor(item));
      const check: PluginApprovalCheck = pins
        ? checkPluginApproval(pins, item.manifest, reach)
        : { state: "not-approved", changes: [] };
      const approval: PluginApprovalState =
        check.state === "refused" ? "refused" : wanted.has(item.id) ? check.state : "not-approved";
      plugins.push({
        id: item.manifest.id,
        name: item.manifest.name,
        description: item.manifest.description,
        version: item.manifest.version,
        runtime,
        problem: !itemPlatformCheck.ok ? itemPlatformCheck.reason : reach.error,
        approval,
        approvalChanges: approval === "changed" ? check.changes : [],
        reachLines: reach.lines,
        fingerprint: reach.fingerprint,
        ...listPluginConnections(item.manifest, wave2.pluginConnections[item.manifest.id]),
      });
    }
    return {
      plugins,
      offline: deps.getOfflineCoordinator()?.isOffline() ?? false,
      sandbox,
    };
  }

  async function savePluginConnection(
    input: PluginConnectionSaveInput,
  ): Promise<PluginConnectionActionResult> {
    if (!deps.getEncryptedStore()) return { ok: false, message: CONNECTIONS_LOCKED };
    const plugin = await verifiedPluginForConnections(input.pluginId);
    if (!plugin.ok) return plugin;
    const wave2 = deps.config.value.wave2;
    const change = applyPluginConnectionSave(
      plugin.manifest,
      wave2.pluginConnections[plugin.manifest.id],
      input,
    );
    if (!change.ok) return { ok: false, message: change.why };
    try {
      await deps.config.update({
        wave2: {
          ...wave2,
          pluginConnections: {
            ...wave2.pluginConnections,
            [plugin.manifest.id]: change.connection,
          },
        },
      });
    } catch (error) {
      return { ok: false, message: notSavedMessage(error) };
    }
    await syncPluginsFromConfig();
    return {
      ok: true,
      message: `${change.message} ${await pluginApprovalNote(plugin.manifest, plugin.trust)}`,
    };
  }

  async function removePluginConnection(
    input: PluginConnectionRef,
  ): Promise<PluginConnectionActionResult> {
    if (!deps.getEncryptedStore()) return { ok: false, message: CONNECTIONS_LOCKED };
    const plugin = await verifiedPluginForConnections(input.pluginId);
    if (!plugin.ok) return plugin;
    const wave2 = deps.config.value.wave2;
    const change = applyPluginConnectionRemove(
      plugin.manifest,
      wave2.pluginConnections[plugin.manifest.id],
      input,
    );
    if (!change.ok) return { ok: false, message: change.why };
    const { connection } = change;
    const empty =
      connection.destinations.length === 0 && Object.keys(connection.settings).length === 0;
    const others = Object.entries(wave2.pluginConnections).filter(
      ([id]) => id !== plugin.manifest.id,
    );
    const pluginConnections = Object.fromEntries(
      empty ? others : [...others, [plugin.manifest.id, connection] as const],
    );
    try {
      await deps.config.update({ wave2: { ...wave2, pluginConnections } });
    } catch (error) {
      return { ok: false, message: notSavedMessage(error) };
    }
    await syncPluginsFromConfig();
    return { ok: true, message: change.message };
  }

  async function testPluginConnection(
    input: PluginConnectionRef,
  ): Promise<PluginConnectionActionResult> {
    const plugin = await verifiedPluginForConnections(input.pluginId);
    if (!plugin.ok) return plugin;
    const spec = pluginConnectionSpecs(plugin.manifest).find((s) => s.key === input.key);
    if (!spec) {
      return {
        ok: false,
        message: `"${plugin.manifest.name}" has no connection called "${input.key}".`,
      };
    }
    const saved = listPluginConnections(
      plugin.manifest,
      deps.config.value.wave2.pluginConnections[plugin.manifest.id],
    ).connections.filter((c) => c.key === spec.key);
    const address = input.address?.trim() || (saved.length === 1 ? (saved[0]?.address ?? "") : "");
    if (!address) {
      return { ok: false, message: `Enter the address of ${spec.label} first, then test it.` };
    }
    const checked = validatePluginConnectionAddress(address, spec);
    if (!checked.ok) return { ok: false, message: checked.why };
    const sandboxOpts = deps.getPluginSandboxOptions();
    return testPluginConnectionAddress(checked, {
      origin: "user",
      reservedLoopbackPorts: reservedLoopbackPorts(),
      offline: deps.getOfflineCoordinator()?.isOffline() ?? false,
      ...(sandboxOpts?.resolveHost !== undefined ? { resolveHost: sandboxOpts.resolveHost } : {}),
    });
  }

  function resolveCommunityKeyCallerOrigin(
    params: Record<string, unknown>,
    ctx: DaemonRpcContext,
  ): CommunityKeyCallerOrigin {
    if (
      typeof ctx.principal === "string" &&
      /^(?:station|phone|remote|plugin|mcp|a2a)[:/]/i.test(ctx.principal.trim())
    ) {
      return "remote";
    }
    const raw = params["callerOrigin"];
    if (raw === undefined || raw === "pc-local") {
      return "pc-local";
    }
    if (
      raw === "station" ||
      raw === "phone" ||
      raw === "remote" ||
      raw === "plugin" ||
      raw === "mcp" ||
      raw === "a2a" ||
      raw === "unknown"
    ) {
      return raw;
    }
    return "unknown";
  }

  function buildRpcHandlers(): Record<string, DaemonRpcHandler> {
    return {
      [COMMUNITY_PUBLISHER_RPC_METHODS.listKeys]: (params) => {
        const store = deps.getCommunityKeyStore();
        if (!store || store.isLocked()) {
          throw new CommunityPublisherKeyringError(
            "KEYRING_LOCKED",
            "Community publisher keyring is locked or unavailable.",
          );
        }
        const activeOnly = params["activeOnly"] === true;
        return store.listPublisherKeys({ activeOnly });
      },
      [COMMUNITY_PUBLISHER_RPC_METHODS.summary]: () => {
        const store = deps.getCommunityKeyStore();
        if (!store || store.isLocked()) {
          throw new CommunityPublisherKeyringError(
            "KEYRING_LOCKED",
            "Community publisher keyring is locked or unavailable.",
          );
        }
        return store.getSummary();
      },
      [COMMUNITY_PUBLISHER_RPC_METHODS.addKey]: async (params, ctx) => {
        const store = deps.getCommunityKeyStore();
        if (!store || store.isLocked()) {
          throw new CommunityPublisherKeyringError(
            "KEYRING_LOCKED",
            "Community publisher keyring is locked or unavailable.",
          );
        }
        const callerOrigin = resolveCommunityKeyCallerOrigin(params, ctx);
        const allowedPluginIds = Array.isArray(params["allowedPluginIds"])
          ? params["allowedPluginIds"].filter((v): v is string => typeof v === "string")
          : undefined;
        const added = await store.addPublisherKey({
          callerOrigin,
          label: typeof params["label"] === "string" ? params["label"] : "",
          publicKeyPem: typeof params["publicKeyPem"] === "string" ? params["publicKeyPem"] : "",
          ...(typeof params["expiresAt"] === "string" && params["expiresAt"].trim()
            ? { expiresAt: params["expiresAt"].trim() }
            : {}),
          ...(allowedPluginIds && allowedPluginIds.length > 0 ? { allowedPluginIds } : {}),
        });
        await syncPluginsFromConfig().catch(() => undefined);
        return added;
      },
      [COMMUNITY_PUBLISHER_RPC_METHODS.revokeKey]: async (params, ctx) => {
        const store = deps.getCommunityKeyStore();
        if (!store || store.isLocked()) {
          throw new CommunityPublisherKeyringError(
            "KEYRING_LOCKED",
            "Community publisher keyring is locked or unavailable.",
          );
        }
        const callerOrigin = resolveCommunityKeyCallerOrigin(params, ctx);
        const revoked = await store.revokePublisherKey({
          callerOrigin,
          keyId: typeof params["keyId"] === "string" ? params["keyId"] : "",
        });
        await wasmActiveProcessRegistry.abortByPublisherKey(
          { keyId: revoked.id, fingerprintSha256: revoked.fingerprintSha256 },
          `Community publisher key "${revoked.id}" was revoked.`,
        );
        await syncPluginsFromConfig().catch(() => undefined);
        return revoked;
      },
      [COMMUNITY_PUBLISHER_RPC_METHODS.removeKey]: async (params, ctx) => {
        const store = deps.getCommunityKeyStore();
        if (!store || store.isLocked()) {
          throw new CommunityPublisherKeyringError(
            "KEYRING_LOCKED",
            "Community publisher keyring is locked or unavailable.",
          );
        }
        const callerOrigin = resolveCommunityKeyCallerOrigin(params, ctx);
        const keyId = typeof params["keyId"] === "string" ? params["keyId"] : "";
        const existingKey = store.listPublisherKeys().find((k) => k.id === keyId.trim());
        const removed = await store.removePublisherKey({
          callerOrigin,
          keyId,
        });
        if (removed) {
          await wasmActiveProcessRegistry.abortByPublisherKey(
            {
              keyId: keyId.trim(),
              ...(existingKey ? { fingerprintSha256: existingKey.fingerprintSha256 } : {}),
            },
            `Community publisher key "${keyId.trim()}" was removed.`,
          );
        }
        await syncPluginsFromConfig().catch(() => undefined);
        return { removed };
      },
      [COMMUNITY_PUBLISHER_RPC_METHODS.listDevPins]: () => {
        const store = deps.getCommunityKeyStore();
        if (!store || store.isLocked()) {
          throw new CommunityPublisherKeyringError(
            "KEYRING_LOCKED",
            "Community publisher keyring is locked or unavailable.",
          );
        }
        return store.listDevUnsignedPins();
      },
      [COMMUNITY_PUBLISHER_RPC_METHODS.pinDevWasm]: async (params, ctx) => {
        const store = deps.getCommunityKeyStore();
        if (!store || store.isLocked()) {
          throw new CommunityPublisherKeyringError(
            "KEYRING_LOCKED",
            "Community publisher keyring is locked or unavailable.",
          );
        }
        const callerOrigin = resolveCommunityKeyCallerOrigin(params, ctx);
        const pinned = await store.pinDevUnsignedWasm({
          callerOrigin,
          pluginId: typeof params["pluginId"] === "string" ? params["pluginId"] : "",
          entrySha256: typeof params["entrySha256"] === "string" ? params["entrySha256"] : "",
          manifestSha256:
            typeof params["manifestSha256"] === "string" ? params["manifestSha256"] : "",
        });
        await syncPluginsFromConfig().catch(() => undefined);
        return pinned;
      },
      [COMMUNITY_PUBLISHER_RPC_METHODS.unpinDevWasm]: async (params, ctx) => {
        const store = deps.getCommunityKeyStore();
        if (!store || store.isLocked()) {
          throw new CommunityPublisherKeyringError(
            "KEYRING_LOCKED",
            "Community publisher keyring is locked or unavailable.",
          );
        }
        const callerOrigin = resolveCommunityKeyCallerOrigin(params, ctx);
        const pluginId = typeof params["pluginId"] === "string" ? params["pluginId"] : "";
        const unpinned = await store.unpinDevUnsignedWasm({
          callerOrigin,
          pluginId,
        });
        if (unpinned) {
          await wasmActiveProcessRegistry.abortByPluginId(
            pluginId.trim(),
            `Dev-unsigned WASM pin for "${pluginId.trim()}" was removed.`,
          );
        }
        await syncPluginsFromConfig().catch(() => undefined);
        return { unpinned };
      },
      "plugins.list": () => listPlugins(),
      "plugins.sandbox.status": () => getPluginSandboxStatus(),
      "plugins.approve": (params) => {
        const pluginId = typeof params["pluginId"] === "string" ? params["pluginId"] : "";
        const fingerprint =
          typeof params["fingerprint"] === "string" ? params["fingerprint"] : undefined;
        return approvePlugin(pluginId, fingerprint);
      },
      "plugins.pending": () => pendingPluginApprovals(),
      "plugins.connections.list": () => pluginConnectionsView(),
      "plugins.connections.set": (params) =>
        savePluginConnection({
          pluginId: typeof params["pluginId"] === "string" ? params["pluginId"] : "",
          key: typeof params["key"] === "string" ? params["key"] : "",
          address: typeof params["address"] === "string" ? params["address"] : "",
          ...(typeof params["secret"] === "string" ? { secret: params["secret"] } : {}),
          ...(params["clearSecret"] === true ? { clearSecret: true } : {}),
          ...(typeof params["replaces"] === "string" ? { replaces: params["replaces"] } : {}),
          ...(params["keepAddress"] === true ? { keepAddress: true } : {}),
        }),
      "plugins.connections.remove": (params) =>
        removePluginConnection({
          pluginId: typeof params["pluginId"] === "string" ? params["pluginId"] : "",
          key: typeof params["key"] === "string" ? params["key"] : "",
          ...(typeof params["address"] === "string" ? { address: params["address"] } : {}),
        }),
      "plugins.connections.test": (params) =>
        testPluginConnection({
          pluginId: typeof params["pluginId"] === "string" ? params["pluginId"] : "",
          key: typeof params["key"] === "string" ? params["key"] : "",
          ...(typeof params["address"] === "string" ? { address: params["address"] } : {}),
        }),
      "plugins.revoke": (params) => {
        const pluginId = typeof params["pluginId"] === "string" ? params["pluginId"] : "";
        return revokePlugin(pluginId);
      },
      "plugins.execute": async (params) => {
        const pluginId = typeof params["pluginId"] === "string" ? params["pluginId"].trim() : "";
        const toolName = typeof params["toolName"] === "string" ? params["toolName"].trim() : "";
        const input =
          typeof params["input"] === "object" &&
          params["input"] !== null &&
          !Array.isArray(params["input"])
            ? (params["input"] as Record<string, unknown>)
            : {};
        const taskId = typeof params["taskId"] === "string" ? params["taskId"].trim() : undefined;
        const approved = params["approved"] === true;
        if (!pluginId || !toolName) {
          throw new Error('plugins.execute requires "pluginId" and "toolName".');
        }
        if (!pluginRegistry || !pluginRegistry.enabled) {
          return {
            ok: false,
            blocked: true,
            timedOut: false,
            isolated: false,
            sandboxBackend: "none",
            reason: "Signed plugins are disabled.",
          };
        }
        const verified = verifiedPlugins.get(pluginId);
        const toolSpec = verified?.manifest.tools?.find((t) => t.name === toolName);
        if (!verified || !toolSpec) {
          return {
            ok: false,
            blocked: true,
            timedOut: false,
            isolated: false,
            sandboxBackend: "none",
            reason: `Plugin "${pluginId}" or tool "${toolName}" is not verified/declared.`,
          };
        }
        const policyCtx = deps.getPluginPolicyContext();
        const auth = await pluginRegistry.authorizeToolCall(
          pluginId,
          toolSpec.requiredScope,
          toolName,
          input,
          policyCtx,
        );
        const canRun =
          auth.allowed || (approved && auth.verdict?.decision === "ask" && !policyCtx.handsOff);
        if (!canRun) {
          return {
            ok: false,
            blocked: true,
            timedOut: false,
            isolated: false,
            sandboxBackend: "none",
            reason: auth.reason ?? `Plugin tool "${toolName}" blocked by policy.`,
          };
        }
        const written = noteToolSequence(
          pluginSequenceName(pluginId, toolName),
          input,
          policyCtx,
        );
        return executeApprovedPluginTool(pluginId, toolName, input, taskId).finally(() => {
          if (written) deps.sequenceGuard.refresh(written);
        });
      },
    };
  }

  async function dispose(): Promise<void> {
    await wasmActiveProcessRegistry.abortAll("Daemon plugin lifecycle disposed.");
    await pluginSandbox?.dispose().catch(() => undefined);
    pluginSandbox = null;
    pluginRegistry = null;
    verifiedPlugins.clear();
    pluginVerificationErrors.clear();
    pluginApprovalChecks.clear();
    pluginExecutors.clear();
  }

  return {
    getPluginRegistry: () => pluginRegistry,
    getPluginExecutors: () => pluginExecutors,
    getPluginSandbox: () => pluginSandbox,
    getWasmActiveProcessRegistry: () => wasmActiveProcessRegistry,
    getPluginSandboxStatus,
    pluginActionTraitsFor,
    syncPluginsFromConfig,
    listPlugins,
    pendingPluginApprovals,
    approvePlugin,
    revokePlugin,
    executeApprovedPluginTool,
    pluginConnectionsView,
    savePluginConnection,
    removePluginConnection,
    testPluginConnection,
    resolveCommunityKeyCallerOrigin,
    buildRpcHandlers,
    dispose,
  };
}
