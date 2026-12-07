import { createHash, createPublicKey } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ipcMain } from "electron";
import type { Config, ConfigStore } from "../core/config.ts";
import type { EncryptedStore } from "../core/encryptedStore.ts";
import type { EpisodicGraph } from "../core/episodic.ts";
import type { ExclusionPolicy, ExclusionRuleInput } from "../core/exclusionPolicy.ts";
import { inspectMemoryItem } from "../core/learned.ts";
import type { MemoryKind, MemoryStore } from "../core/memory.ts";
import { PeerStateSyncEngine, syncWithLanPeer } from "../core/peerSync.ts";
import type { McpLockfileStore } from "../core/mcpLockfile.ts";
import {
  checkPluginApproval,
  describePluginReach,
  pinPluginApproval,
  unpinPluginApproval,
  type PluginApprovalCheck,
  type PluginReach,
} from "../core/pluginApproval.ts";
import { describePluginNetLocality } from "../core/pluginNetBroker.ts";
import { getPluginRuntime, PluginManifestSchema, type PluginManifest } from "../core/pluginSdk.ts";
import { astraListenerPorts } from "../core/pluginSandbox.ts";
import {
  checkPluginPlatformSupport,
  DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
  getPluginSandboxPlatformSummary,
  loadAndVerifyPluginDirectory,
  type PluginTrustVerifier,
} from "../core/pluginSigning.ts";
import type { WasmtimeProbeStatus } from "../shared/wasmPluginSandbox.ts";
import { exportsDir } from "../core/paths.ts";
import { isBroadPath, isPrivatePath } from "../core/riskRules.ts";
import type { HerStore } from "../core/store.ts";
import {
  loadOrCreateUserSyncIdentity,
  type MemorySyncBridge,
} from "../core/sync/memorySyncBridge.ts";
import { VaultRagIndex, type VaultReindexStats } from "../core/vaultRag.ts";
import { isPrivateLanHost } from "../core/workerMesh.ts";
import type {
  LanPeerPairInput,
  LanPeerView,
  VaultRootStatus,
  Wave2ActionResult,
  Wave2PluginView,
  Wave2Snapshot,
} from "../shared/wave2Control.ts";

/**
 * Backend IPC controller for Wave 2 (`v1.2`) management inside Workbench:
 * - Approve / revoke / reindex isolated Local Vault RAG directories (`.md`, `.pdf`, code)
 * - Pair / inspect / unpair LAN `PeerStateSyncEngine` nodes with private-LAN + Ed25519 enforcement
 * - Enable / disable Wave 2 & bundled opt-in plugins with manifest permission scope visibility
 */

export const WAVE2_PLUGIN_IDS = new Set([
  "local-vault-rag",
  "lan-game-copilot",
  "homelab-ops",
  "home-assistant-mqtt",
  "creative-pipeline",
]);

export interface Wave2IpcDeps {
  config: ConfigStore;
  workspaceDir: string;
  dataDir?: string;
  pluginsDir?: string;
  localNodeId?: string;
  encryptedStore?: EncryptedStore | (() => EncryptedStore | null | undefined);
  memoryStore?: MemoryStore | (() => MemoryStore | null | undefined);
  store?: HerStore | (() => HerStore | null | undefined);
  episodicGraph?: EpisodicGraph | (() => EpisodicGraph | null | undefined);
  exclusionPolicy?: ExclusionPolicy | (() => ExclusionPolicy | null | undefined);
  syncEngine?: PeerStateSyncEngine | (() => PeerStateSyncEngine | null | undefined);
  syncBridge?: MemorySyncBridge | (() => MemorySyncBridge | null | undefined);
  ensureSync?: () => { engine: PeerStateSyncEngine; bridge: MemorySyncBridge } | null | undefined;
  platform?: NodeJS.Platform;
  probeBwrap?: () => Promise<boolean>;
  probeWasmtime?: () => Promise<WasmtimeProbeStatus>;
  wasmtimeBin?: string;
  trustedPublicKeysPem?: readonly string[];
  communityKeyStore?: PluginTrustVerifier | null | (() => PluginTrustVerifier | null | undefined);
  /**
   * The sealed pin file plugin approvals are kept in (the daemon's, with the MCP tool pins).
   * Without it no plugin counts as approved and none can be turned on here.
   */
  pluginPins?: () => Promise<McpLockfileStore | null> | McpLockfileStore | null;
  onPluginsChanged?: () => Promise<void> | void;
  onVaultChanged?: () => Promise<void> | void;
  /**
   * Reads the approved folders again into the index the daemon searches (Reindex). Without
   * it, Reindex only counts what a fresh read would find.
   */
  reindexVault?: () => Promise<VaultReindexStats | null>;
  isAuthorizedSender?(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean;
}

function resolveMaybeGetter<T>(value: T | (() => T | null | undefined) | undefined): T | undefined {
  if (typeof value === "function") {
    return (value as () => T | null | undefined)() ?? undefined;
  }
  return value ?? undefined;
}

function fingerprintPem(pem: string): string {
  return createHash("sha256").update(pem.trim(), "utf8").digest("hex").slice(0, 16);
}

function validateVaultCandidate(
  candidateDir: string,
  workspaceDir: string,
): { ok: true; realPath: string } | { ok: false; reason: string } {
  const raw = candidateDir.trim();
  if (!raw) return { ok: false, reason: "Directory path cannot be empty." };
  const resolved = resolve(raw);
  if (resolve(resolved, "..") === resolved) {
    return { ok: false, reason: `Refused filesystem root "${resolved}".` };
  }
  if (!existsSync(resolved)) {
    return { ok: false, reason: `Directory "${resolved}" does not exist.` };
  }
  let realPath: string;
  try {
    realPath = realpathSync(resolved);
  } catch {
    return { ok: false, reason: `Could not resolve realpath for "${resolved}".` };
  }
  if (!statSync(realPath).isDirectory()) {
    return { ok: false, reason: `Path "${realPath}" is not a directory.` };
  }
  if (isBroadPath(realPath, homedir())) {
    return { ok: false, reason: `Refused broad host directory "${realPath}". Pick a specific project/vault folder.` };
  }
  // Her exports folder is in her folder, and is not a vault: what she wrote there for the
  // user to read is not read back in as notes.
  if (
    isPrivatePath(realPath, { workspace: workspaceDir, privateDirs: [exportsDir(workspaceDir)] })
  ) {
    return { ok: false, reason: `Refused sensitive/private directory "${realPath}".` };
  }
  const probeRag = new VaultRagIndex({ approvedRoots: [realPath], policyContext: { workspace: workspaceDir } });
  const check = probeRag.isAllowedPath(realPath);
  if (!check.ok) {
    return { ok: false, reason: check.reason };
  }
  return { ok: true, realPath };
}

function validateLanPeerInput(
  input: LanPeerPairInput,
): { ok: true; host: string; port: number; normalizedEndpoint: string } | { ok: false; reason: string } {
  const id = input.id.trim();
  if (!/^[a-zA-Z0-9._-]{2,64}$/.test(id)) {
    return { ok: false, reason: "Peer ID must be 2–64 alphanumeric/._- characters." };
  }
  if (!input.label.trim() || input.label.trim().length > 80) {
    return { ok: false, reason: "Peer label must be 1–80 characters." };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.endpoint.trim());
  } catch {
    return { ok: false, reason: "Endpoint must be a valid http:// or https:// URL." };
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return { ok: false, reason: `Unsupported protocol "${parsedUrl.protocol}" (use http: or https:).` };
  }
  if (parsedUrl.username || parsedUrl.password) {
    return { ok: false, reason: "Endpoint URL must not embed credentials." };
  }
  if (!isPrivateLanHost(parsedUrl.hostname)) {
    return {
      ok: false,
      reason: `Refused public/WAN host "${parsedUrl.hostname}": only private LAN, loopback, or Tailscale hosts are allowed.`,
    };
  }
  const port = parsedUrl.port
    ? Number(parsedUrl.port)
    : parsedUrl.protocol === "https:"
      ? 443
      : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: "Endpoint port must be between 1 and 65535." };
  }
  try {
    const pub = createPublicKey(input.publicKeyPem.trim());
    if (pub.asymmetricKeyType !== "ed25519") {
      return { ok: false, reason: `Unsupported key type "${pub.asymmetricKeyType}": expected Ed25519 PEM.` };
    }
  } catch {
    return { ok: false, reason: "Invalid Ed25519 public key PEM." };
  }
  return {
    ok: true,
    host: parsedUrl.hostname,
    port,
    normalizedEndpoint: `${parsedUrl.protocol}//${parsedUrl.hostname}:${port}`,
  };
}

interface DiscoveredPluginEntry {
  dirPath: string;
  manifest: PluginManifest;
}

function loadBundledPluginManifests(pluginsDir: string): DiscoveredPluginEntry[] {
  if (!existsSync(pluginsDir)) return [];
  const entries: DiscoveredPluginEntry[] = [];
  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dirPath = join(pluginsDir, entry.name);
    const manifestPath = join(dirPath, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const parsed = PluginManifestSchema.safeParse(
        JSON.parse(readFileSync(manifestPath, "utf8")) as unknown,
      );
      if (parsed.success) entries.push({ dirPath, manifest: parsed.data });
    } catch {
      // Skip unreadable/malformed plugin manifest cleanly
    }
  }
  return entries.sort((a, b) => {
    const aw = WAVE2_PLUGIN_IDS.has(a.manifest.id) ? 0 : 1;
    const bw = WAVE2_PLUGIN_IDS.has(b.manifest.id) ? 0 : 1;
    return aw !== bw ? aw - bw : a.manifest.id.localeCompare(b.manifest.id);
  });
}

function createSyncEngine(deps: Wave2IpcDeps): PeerStateSyncEngine {
  const injected = resolveMaybeGetter(deps.syncEngine);
  if (injected) {
    for (const peer of deps.config.value.wave2.lanPeers) {
      injected.trustPeer(peer.id, peer.publicKeyPem);
    }
    return injected;
  }
  const nodeId = deps.localNodeId ?? `desktop-${createHash("sha1").update(deps.workspaceDir).digest("hex").slice(0, 8)}`;
  const keyDir = deps.dataDir ?? join(deps.workspaceDir, ".astra-sync");
  const enc =
    resolveMaybeGetter(deps.encryptedStore) ??
    resolveMaybeGetter(deps.store)?.getEncryptedStore() ??
    resolveMaybeGetter(deps.memoryStore)?.getEncryptedStore() ??
    undefined;
  const identity = loadOrCreateUserSyncIdentity(nodeId, keyDir, enc);
  const trustedPeers: Record<string, string> = {};
  for (const peer of deps.config.value.wave2.lanPeers) {
    trustedPeers[peer.id] = peer.publicKeyPem;
  }
  return new PeerStateSyncEngine({
    nodeId,
    sharedSecret: Buffer.from(identity.rootKeyHex, "hex"),
    privateKeyPem: identity.ed25519PrivateKeyPem,
    publicKeyPem: identity.ed25519PublicKeyPem,
    trustedPeers,
  });
}

/**
 * Builds a serializable snapshot of Wave 2 Vault RAG roots, LAN Sync peers, and opt-in plugins.
 * It only reads: without a sync engine already running (`syncEngine`), `localNode` is null and
 * no sync identity is made. Only pairing or a sync action makes one.
 */
export async function buildWave2Snapshot(
  deps: Pick<
    Wave2IpcDeps,
    | "config"
    | "workspaceDir"
    | "dataDir"
    | "pluginsDir"
    | "localNodeId"
    | "encryptedStore"
    | "store"
    | "memoryStore"
    | "syncEngine"
    | "platform"
    | "probeBwrap"
    | "probeWasmtime"
    | "wasmtimeBin"
    | "trustedPublicKeysPem"
    | "communityKeyStore"
    | "pluginPins"
  >,
  syncEngine: PeerStateSyncEngine | null = null,
  now = new Date(),
): Promise<Wave2Snapshot> {
  const cfg = deps.config.value;
  const wave2 = cfg.wave2;
  const pluginsDir = deps.pluginsDir ?? join(process.cwd(), "plugins");
  const engine = syncEngine;

  const vaultRoots: VaultRootStatus[] = [];
  for (const rootPath of wave2.vaultRoots) {
    const check = validateVaultCandidate(rootPath, deps.workspaceDir);
    if (!check.ok) {
      vaultRoots.push({
        path: rootPath,
        valid: false,
        filesIndexed: 0,
        totalChunks: 0,
        skippedUnsafe: 0,
        error: check.reason,
      });
      continue;
    }
    const rag = new VaultRagIndex({
      approvedRoots: [check.realPath],
      policyContext: { workspace: deps.workspaceDir },
    });
    const stats = await rag.reindex();
    vaultRoots.push({
      path: check.realPath,
      valid: true,
      filesIndexed: stats.filesScanned,
      totalChunks: stats.totalChunks,
      skippedUnsafe: stats.filesSkippedUnsafe,
    });
  }

  const lanPeers: LanPeerView[] = wave2.lanPeers.map((peer) => {
    const lanAllowed = (() => {
      try {
        return isPrivateLanHost(new URL(peer.endpoint).hostname);
      } catch {
        return false;
      }
    })();
    return {
      id: peer.id,
      label: peer.label,
      endpoint: peer.endpoint,
      fingerprint: fingerprintPem(peer.publicKeyPem),
      publicKeyPem: peer.publicKeyPem,
      pairedAt: peer.pairedAt,
      lanAllowed,
    };
  });

  const enabledSet = new Set(wave2.enabledPlugins);
  const signedPluginsEnabled = cfg.tier10.signedPlugins === true;
  const platform = deps.platform ?? process.platform;
  const nativePlatformSupported = platform === "linux";
  const [nativeCheck, wasmCheck, pluginSandbox] = await Promise.all([
    checkPluginPlatformSupport({
      platform,
      runtime: "node",
      probeBwrap: deps.probeBwrap,
    }),
    checkPluginPlatformSupport({
      platform,
      runtime: "wasm",
      probeWasmtime: deps.probeWasmtime,
      wasmtimeBin: deps.wasmtimeBin,
    }),
    getPluginSandboxPlatformSummary({
      platform,
      probeBwrap: deps.probeBwrap,
      probeWasmtime: deps.probeWasmtime,
      wasmtimeBin: deps.wasmtimeBin,
    }),
  ]);
  const bwrapAvailable = nativeCheck.ok;
  const wasmtimeAvailable = wasmCheck.ok;
  const trustedKeys = deps.trustedPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM;
  const evalCtx = { workspace: deps.workspaceDir, home: homedir() };

  const discovered = loadBundledPluginManifests(pluginsDir);
  const pins = await loadPluginPins(deps);
  const plugins: Wave2PluginView[] = [];
  for (const { dirPath, manifest } of discovered) {
    const runtime = getPluginRuntime(manifest);
    const itemPlatformCheck = runtime === "wasm" ? wasmCheck : nativeCheck;
    const itemPlatformSupported =
      runtime === "wasm"
        ? platform === "linux" || platform === "win32" || platform === "darwin"
        : nativePlatformSupported;
    const trustVerifier =
      typeof deps.communityKeyStore === "function"
        ? (deps.communityKeyStore() ?? null)
        : (deps.communityKeyStore ?? null);
    const verified = await loadAndVerifyPluginDirectory(dirPath, {
      trustedPublicKeysPem: trustedKeys,
      evalContext: evalCtx,
      ...(trustVerifier ? { trustVerifier } : {}),
    });
    const verifiedSignature = verified.ok;
    const reach = pluginReachOf(manifest, cfg);
    const check = approvalOf(pins, manifest, reach);
    const turnedOn = enabledSet.has(manifest.id);
    // Approved means approved for what it reaches now: a plugin that changed since waits.
    const isApproved = signedPluginsEnabled && turnedOn && check.state === "approved";
    const verificationError = !verified.ok
      ? verified.reason
      : !itemPlatformCheck.ok
        ? itemPlatformCheck.reason
        : turnedOn && !signedPluginsEnabled
          ? "Global signedPlugins flag (tier10.signedPlugins) is disabled."
          : turnedOn && check.state !== "approved"
            ? "Waiting for your approval: what it can do is not what you approved."
            : undefined;
    const isEnabled = isApproved && verifiedSignature && itemPlatformCheck.ok;
    const allowWeb = manifest.permissions.includes("read_web");
    plugins.push({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      defaultEnabled: manifest.defaultEnabled ?? false,
      enabled: isEnabled,
      approved: isApproved,
      signedPluginsEnabled,
      verifiedSignature,
      platformSupported: itemPlatformSupported,
      bwrapAvailable,
      wasmtimeAvailable,
      runtime,
      ...(verificationError ? { verificationError } : {}),
      isWave2: WAVE2_PLUGIN_IDS.has(manifest.id),
      permissions: [...manifest.permissions],
      tools: (manifest.tools ?? []).map((t) => ({
        name: t.name,
        description: t.description,
        requiredScope: t.requiredScope,
        readOnly: t.readOnly,
        ...(t.endpointHost ? { endpointHost: t.endpointHost } : {}),
      })),
      networkDestinations: reach.destinations.map((d) => ({
        destination: d.destination,
        origin: d.origin,
        where: describePluginNetLocality(d.locality),
        ...(d.declaredAs ? { declaredAs: d.declaredAs } : {}),
        ...(d.refused ? { refused: d.refused } : {}),
      })),
      ...(reach.server ? { declaredServer: reach.server } : {}),
      ...(allowWeb ? { publicWeb: true } : {}),
      ...(reach.error ? { networkError: reach.error } : {}),
      approvalState: turnedOn || check.state === "refused" ? check.state : "not-approved",
      approvalChanges: turnedOn ? check.changes : [],
      approvalFingerprint: reach.fingerprint,
    });
  }

  return {
    generatedAt: now.toISOString(),
    vaultRoots,
    localNode: engine
      ? {
          nodeId: engine.nodeId,
          publicKeyFingerprint: fingerprintPem(engine.publicKeyPem),
          publicKeyPem: engine.publicKeyPem,
          recordCount: engine.allRecords(true).length,
          protections: [
            "AES-256-GCM AEAD + Ed25519 sender signatures",
            "Replay-nonce cache (4,096 bounded, +/-5 min skew)",
            "Private RFC1918 / loopback / Tailscale host gate",
            "Automated secret & raw-capture redaction",
          ],
        }
      : null,
    lanPeers,
    plugins,
    pluginSandbox,
  };
}

async function loadPluginPins(
  deps: Pick<Wave2IpcDeps, "pluginPins">,
): Promise<McpLockfileStore | null> {
  try {
    return (await deps.pluginPins?.()) ?? null;
  } catch {
    // Pins that do not open approve nothing.
    return null;
  }
}

function pluginReachOf(manifest: PluginManifest, cfg: Config): PluginReach {
  return describePluginReach(manifest, {
    configured: cfg.wave2.pluginConnections[manifest.id]?.destinations ?? [],
    reservedLoopbackPorts: astraListenerPorts(cfg),
  });
}

function approvalOf(
  pins: McpLockfileStore | null,
  manifest: PluginManifest,
  reach: PluginReach,
): PluginApprovalCheck {
  if (reach.error) return { state: "refused", changes: [reach.error] };
  return pins ? checkPluginApproval(pins, manifest, reach) : { state: "not-approved", changes: [] };
}

export interface Wave2IpcController {
  registerIpc(): void;
  engine(): PeerStateSyncEngine;
}

export function createWave2Ipc(deps: Wave2IpcDeps): Wave2IpcController {
  let ipcRegistered = false;
  const pluginsDir = deps.pluginsDir ?? join(process.cwd(), "plugins");
  let fallbackSyncEngine: PeerStateSyncEngine | null = null;

  const getSyncEngine = (): PeerStateSyncEngine => {
    const fromEnsure = deps.ensureSync?.();
    if (fromEnsure?.engine) {
      for (const peer of deps.config.value.wave2.lanPeers) {
        fromEnsure.engine.trustPeer(peer.id, peer.publicKeyPem);
      }
      return fromEnsure.engine;
    }
    const fromDep = resolveMaybeGetter(deps.syncEngine);
    if (fromDep) {
      for (const peer of deps.config.value.wave2.lanPeers) {
        fromDep.trustPeer(peer.id, peer.publicKeyPem);
      }
      return fromDep;
    }
    if (!fallbackSyncEngine) {
      fallbackSyncEngine = createSyncEngine(deps);
    }
    return fallbackSyncEngine;
  };

  const getSyncBridge = (): MemorySyncBridge | undefined => {
    const fromEnsure = deps.ensureSync?.();
    if (fromEnsure?.bridge) return fromEnsure.bridge;
    return resolveMaybeGetter(deps.syncBridge);
  };

  // What already runs, never made here: showing the panel, listing or removing a peer must not
  // give a user who never paired a device a sync identity (`sync-identity.enc`).
  const peekSyncEngine = (): PeerStateSyncEngine | null =>
    resolveMaybeGetter(deps.syncEngine) ?? fallbackSyncEngine;
  const peekSyncBridge = (): MemorySyncBridge | null => resolveMaybeGetter(deps.syncBridge) ?? null;

  function fromAuthorized(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
    return deps.isAuthorizedSender ? deps.isAuthorizedSender(event) : false;
  }

  function registerIpc(): void {
    if (ipcRegistered) return;
    ipcRegistered = true;

    ipcMain.handle("wave2:snapshot", async (event): Promise<Wave2Snapshot> => {
      if (!fromAuthorized(event)) {
        throw new Error("Unauthorized IPC sender for Wave 2 Control.");
      }
      return buildWave2Snapshot({ ...deps, pluginsDir }, peekSyncEngine());
    });

    ipcMain.handle(
      "wave2:vault-add",
      async (event, dirPath: string): Promise<Wave2ActionResult> => {
        if (!fromAuthorized(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const check = validateVaultCandidate(String(dirPath ?? ""), deps.workspaceDir);
        if (!check.ok) {
          return { ok: false, message: check.reason };
        }
        const existing = deps.config.value.wave2.vaultRoots;
        if (existing.includes(check.realPath)) {
          return { ok: true, message: `Vault folder "${check.realPath}" is already approved.` };
        }
        if (existing.length >= 16) {
          return { ok: false, message: "Maximum of 16 approved Vault RAG folders reached." };
        }
        const rag = new VaultRagIndex({
          approvedRoots: [check.realPath],
          policyContext: { workspace: deps.workspaceDir },
        });
        const stats = await rag.reindex();
        const nextWave2: Config["wave2"] = {
          ...deps.config.value.wave2,
          vaultRoots: [...existing, check.realPath],
        };
        await deps.config.update({ wave2: nextWave2 });
        await deps.onVaultChanged?.();
        return {
          ok: true,
          message: `Approved Vault folder "${check.realPath}" (${stats.filesScanned} file(s), ${stats.totalChunks} chunk(s), ${stats.filesSkippedUnsafe} blocked unsafe path(s)).`,
          detail: stats,
        };
      },
    );

    ipcMain.handle(
      "wave2:vault-remove",
      async (event, dirPath: string): Promise<Wave2ActionResult> => {
        if (!fromAuthorized(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const target = String(dirPath ?? "").trim();
        const nextRoots = deps.config.value.wave2.vaultRoots.filter((r) => r !== target);
        if (nextRoots.length === deps.config.value.wave2.vaultRoots.length) {
          return { ok: false, message: `Vault folder "${target}" is not in the approved list.` };
        }
        await deps.config.update({
          wave2: { ...deps.config.value.wave2, vaultRoots: nextRoots },
        });
        await deps.onVaultChanged?.();
        return { ok: true, message: `Revoked Vault RAG folder "${target}".` };
      },
    );

    ipcMain.handle("wave2:vault-reindex", async (event): Promise<Wave2ActionResult> => {
      if (!fromAuthorized(event)) {
        return { ok: false, message: "Unauthorized caller." };
      }
      const validRoots: string[] = [];
      for (const candidate of deps.config.value.wave2.vaultRoots) {
        const check = validateVaultCandidate(candidate, deps.workspaceDir);
        if (check.ok) validRoots.push(check.realPath);
      }
      if (validRoots.length === 0) {
        return { ok: true, message: "No valid approved Vault folders to reindex." };
      }
      // The daemon's own index when it is running, so what Reindex reports is what is searched.
      const stats = deps.reindexVault
        ? await deps.reindexVault()
        : await new VaultRagIndex({
            approvedRoots: validRoots,
            policyContext: { workspace: deps.workspaceDir },
          }).reindex();
      if (!stats) {
        return {
          ok: false,
          message: "Nothing was reindexed: the daemon that searches these folders is not running.",
        };
      }
      return {
        ok: true,
        message: `Indexed ${stats.filesScanned} file(s) -> ${stats.totalChunks} chunk(s) across ${validRoots.length} root(s) (${stats.filesSkippedUnsafe} unsafe skipped).`,
        detail: stats,
      };
    });

    ipcMain.handle(
      "wave2:peer-pair",
      async (event, input: LanPeerPairInput): Promise<Wave2ActionResult> => {
        if (!fromAuthorized(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const validated = validateLanPeerInput(input);
        if (!validated.ok) {
          return { ok: false, message: validated.reason };
        }
        const id = input.id.trim();
        const pem = input.publicKeyPem.trim();
        const entry = {
          id,
          label: input.label.trim(),
          endpoint: validated.normalizedEndpoint,
          publicKeyPem: pem,
          pairedAt: new Date().toISOString(),
        };
        const listed = deps.config.value.wave2.lanPeers.find((p) => p.id === id);
        if (listed && listed.publicKeyPem.trim() !== pem) {
          // Swapping the key under a known id would hand that device's identity to someone else.
          return {
            ok: false,
            message: `Peer "${id}" is already paired with a different key; remove it first.`,
          };
        }
        const remaining = deps.config.value.wave2.lanPeers.filter((p) => p.id !== id);
        if (remaining.length >= 24) {
          return { ok: false, message: "Maximum of 24 paired LAN nodes reached." };
        }
        // Listing alone pairs nothing: the daemon's engine syncs only with a device paired with
        // a one-time code. A running group-key engine (no daemon) learns the key here.
        peekSyncEngine()?.trustPeer(id, pem);
        await deps.config.update({
          wave2: {
            ...deps.config.value.wave2,
            lanPeers: [...remaining, entry],
          },
        });
        return {
          ok: true,
          message: `Listed LAN peer "${id}" (${validated.normalizedEndpoint}, fp ${fingerprintPem(pem)}). It syncs once paired with a one-time code (astra sync pair-code / astra sync pair).`,
        };
      },
    );

    ipcMain.handle(
      "wave2:peer-remove",
      async (event, peerId: string): Promise<Wave2ActionResult> => {
        if (!fromAuthorized(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const target = String(peerId ?? "").trim();
        const nextPeers = deps.config.value.wave2.lanPeers.filter((p) => p.id !== target);
        if (nextPeers.length === deps.config.value.wave2.lanPeers.length) {
          return { ok: false, message: `Peer "${target}" not found.` };
        }
        // The bridge also drops the sealed pin, so re-adding the entry cannot revive sync
        // without a new one-time-code pairing. With no sync running there is no pin to drop
        // (the daemon starts sync at boot whenever an identity exists).
        const bridge = peekSyncBridge();
        if (bridge) bridge.revokeDevice(target);
        else peekSyncEngine()?.revokePeer(target);
        await deps.config.update({
          wave2: { ...deps.config.value.wave2, lanPeers: nextPeers },
        });
        return { ok: true, message: `Unpaired and revoked LAN peer "${target}".` };
      },
    );

    ipcMain.handle(
      "wave2:peer-probe",
      async (event, peerId: string): Promise<Wave2ActionResult> => {
        if (!fromAuthorized(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const peer = deps.config.value.wave2.lanPeers.find((p) => p.id === peerId.trim());
        if (!peer) {
          return { ok: false, message: `Peer "${peerId}" is not paired.` };
        }
        let parsed: URL;
        try {
          parsed = new URL(peer.endpoint);
        } catch {
          return { ok: false, message: `Peer "${peer.id}" has malformed endpoint "${peer.endpoint}".` };
        }
        const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
        const syncEngine = getSyncEngine();
        const syncBridge = getSyncBridge();
        syncEngine.trustPeer(peer.id, peer.publicKeyPem);
        try {
          if (syncBridge) {
            await syncBridge.pushLocalChanges();
          }
          const res = await syncWithLanPeer({
            engine: syncEngine,
            host: parsed.hostname,
            port,
            peerNodeId: peer.id,
            timeoutMs: 4000,
          });
          if (res.ok && syncBridge) {
            await syncBridge.applyRemoteChanges();
          }
          return {
            ok: res.ok,
            message: res.ok
              ? `Synced cleanly with "${peer.id}": applied ${res.appliedFromPeer} record(s), local total ${res.totalLocal}.`
              : `Peer "${peer.id}" sync refused (${res.reason ?? "unknown"}).`,
            detail: res,
          };
        } catch (error) {
          return {
            ok: false,
            message: `Peer "${peer.id}" probe failed: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      },
    );

    ipcMain.handle(
      "wave2:plugin-toggle",
      async (
        event,
        pluginId: string,
        enabled: boolean,
        fingerprint?: string,
      ): Promise<Wave2ActionResult> => {
        if (!fromAuthorized(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const cleanId = String(pluginId ?? "").trim();
        const available = loadBundledPluginManifests(pluginsDir);
        const found = available.find((item) => item.manifest.id === cleanId);
        if (!found) {
          return { ok: false, message: `Unknown plugin "${cleanId}".` };
        }
        const pins = await loadPluginPins(deps);
        let approvedReach = "";
        if (enabled) {
          const runtime = getPluginRuntime(found.manifest);
          const platformCheck = await checkPluginPlatformSupport({
            platform: deps.platform,
            runtime,
            probeBwrap: deps.probeBwrap,
            probeWasmtime: deps.probeWasmtime,
            wasmtimeBin: deps.wasmtimeBin,
          });
          if (!platformCheck.ok) {
            return { ok: false, message: platformCheck.reason };
          }
          const trustVerifier =
            typeof deps.communityKeyStore === "function"
              ? (deps.communityKeyStore() ?? null)
              : (deps.communityKeyStore ?? null);
          const verified = await loadAndVerifyPluginDirectory(found.dirPath, {
            trustedPublicKeysPem: deps.trustedPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
            evalContext: { workspace: deps.workspaceDir, home: homedir() },
            ...(trustVerifier ? { trustVerifier } : {}),
          });
          if (!verified.ok) {
            return {
              ok: false,
              message: `Refused plugin "${cleanId}": ${verified.reason}`,
            };
          }
          // The yes is for what this window showed: the fingerprint names it. Anything else
          // (nothing shown, or the plugin's reach changed since) approves nothing. What is
          // compared and pinned comes from the manifest whose signature was just checked.
          const reach = pluginReachOf(verified.manifest, deps.config.value);
          approvedReach = reach.lines.slice(1).join(" ");
          if (reach.error) return { ok: false, message: reach.lines.join(" ") };
          if (!pins) {
            return {
              ok: false,
              message:
                "Plugin approvals are kept by the daemon, which is not running yet. Wait a moment, then try again.",
            };
          }
          const given = typeof fingerprint === "string" ? fingerprint.trim().toLowerCase() : "";
          if (given !== reach.fingerprint) {
            return {
              ok: false,
              message: `Not approved: what "${found.manifest.name}" can do is not what was shown. Read it again, then approve.`,
              detail: { fingerprint: reach.fingerprint, lines: reach.lines },
            };
          }
          await pinPluginApproval(pins, verified.manifest, reach);
        } else if (pins) {
          await unpinPluginApproval(pins, cleanId);
        }
        const nextSet = new Set(deps.config.value.wave2.enabledPlugins);
        if (enabled) nextSet.add(cleanId);
        else nextSet.delete(cleanId);
        await deps.config.update({
          ...(enabled
            ? { tier10: { ...deps.config.value.tier10, signedPlugins: true } }
            : {}),
          wave2: { ...deps.config.value.wave2, enabledPlugins: [...nextSet].sort() },
        });
        await deps.onPluginsChanged?.();
        return {
          ok: true,
          message: enabled
            ? `Plugin "${found.manifest.name}" (${cleanId}) approved (opt-in). ${approvedReach}`
            : `Plugin "${found.manifest.name}" (${cleanId}) revoked.`,
        };
      },
    );

    ipcMain.handle(
      "wave2:memory-inspect",
      async (event, id: string): Promise<Wave2ActionResult> => {
        if (!fromAuthorized(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const memoryStore = resolveMaybeGetter(deps.memoryStore);
        const exclusionPolicy = resolveMaybeGetter(deps.exclusionPolicy);
        if (!memoryStore) {
          return { ok: false, message: "MemoryStore not attached." };
        }
        const mem = memoryStore.get(String(id ?? "").trim());
        if (!mem || exclusionPolicy?.isMemoryExcluded(mem)) {
          return { ok: false, message: `Memory "${id}" not found.` };
        }
        return {
          ok: true,
          message: "Memory found.",
          detail: inspectMemoryItem(mem, memoryStore.reviewOf(mem)),
        };
      },
    );

    ipcMain.handle(
      "wave2:memory-edit",
      async (
        event,
        patch: { id: string; text?: string; kind?: MemoryKind; points?: string[]; pinned?: boolean; reason?: string },
      ): Promise<Wave2ActionResult> => {
        if (!fromAuthorized(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const memoryStore = resolveMaybeGetter(deps.memoryStore);
        if (!memoryStore) {
          return { ok: false, message: "MemoryStore not attached." };
        }
        const cleanId = String(patch?.id ?? "").trim();
        let updated = memoryStore.get(cleanId) ?? null;
        if (!updated) {
          return { ok: false, message: `Memory "${cleanId}" not found.` };
        }
        if (patch.text !== undefined) {
          updated = await memoryStore.update(cleanId, patch.text, {
            kind: patch.kind,
            points: patch.points,
            reason: patch.reason,
            ownerConfirmed: true,
          });
        }
        if (updated && patch.pinned !== undefined) {
          updated = await memoryStore.pin(cleanId, patch.pinned);
        }
        return updated
          ? {
              ok: true,
              message: `Updated memory "${cleanId}".`,
              detail: inspectMemoryItem(updated, memoryStore.reviewOf(updated)),
            }
          : { ok: false, message: `Memory "${cleanId}" not found.` };
      },
    );

    ipcMain.handle(
      "wave2:memory-forget",
      async (event, id: string): Promise<Wave2ActionResult> => {
        if (!fromAuthorized(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const memoryStore = resolveMaybeGetter(deps.memoryStore);
        if (!memoryStore) {
          return { ok: false, message: "MemoryStore not attached." };
        }
        const ok = await memoryStore.forget(String(id ?? "").trim());
        return ok
          ? { ok: true, message: `Forgot memory "${id}".` }
          : { ok: false, message: `Memory "${id}" not found.` };
      },
    );

    ipcMain.handle(
      "wave2:episodes-query",
      async (
        event,
        filter: { query?: string; participant?: string; filePattern?: string; app?: string; limit?: number } = {},
      ): Promise<Wave2ActionResult> => {
        if (!fromAuthorized(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const episodicGraph = resolveMaybeGetter(deps.episodicGraph);
        const exclusionPolicy = resolveMaybeGetter(deps.exclusionPolicy);
        if (!episodicGraph) {
          return { ok: true, message: "No episodic graph attached.", detail: [] };
        }
        const episodes = episodicGraph.queryEpisodes({
          ...filter,
          exclusionPolicy,
        });
        return { ok: true, message: `Found ${episodes.length} episode(s).`, detail: episodes };
      },
    );

    ipcMain.handle("wave2:exclusions-list", async (event): Promise<Wave2ActionResult> => {
      if (!fromAuthorized(event)) {
        return { ok: false, message: "Unauthorized caller." };
      }
      const exclusionPolicy = resolveMaybeGetter(deps.exclusionPolicy);
      const rules = exclusionPolicy?.listRules() ?? [];
      return { ok: true, message: `${rules.length} exclusion rule(s).`, detail: rules };
    });

    ipcMain.handle(
      "wave2:exclusions-add",
      async (event, rule: ExclusionRuleInput): Promise<Wave2ActionResult> => {
        if (!fromAuthorized(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const exclusionPolicy = resolveMaybeGetter(deps.exclusionPolicy);
        if (!exclusionPolicy) {
          return { ok: false, message: "ExclusionPolicy not attached." };
        }
        try {
          const added = exclusionPolicy.addRule(rule);
          return { ok: true, message: `Added exclusion rule "${added.id}".`, detail: added };
        } catch (error) {
          return {
            ok: false,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );

    ipcMain.handle(
      "wave2:exclusions-remove",
      async (event, id: string): Promise<Wave2ActionResult> => {
        if (!fromAuthorized(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const exclusionPolicy = resolveMaybeGetter(deps.exclusionPolicy);
        if (!exclusionPolicy) {
          return { ok: false, message: "ExclusionPolicy not attached." };
        }
        try {
          const removed = exclusionPolicy.removeRule(String(id ?? "").trim());
          return removed
            ? { ok: true, message: `Removed exclusion rule "${id}".` }
            : { ok: false, message: `Exclusion rule "${id}" not found.` };
        } catch (error) {
          return {
            ok: false,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
  }

  return {
    registerIpc,
    engine: getSyncEngine,
  };
}
