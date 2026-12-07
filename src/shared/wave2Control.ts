import type { PluginPermissionScope } from "../core/pluginSdk.ts";
import type { PluginRuntimeKind, PluginSandboxPlatformSummary } from "./wasmPluginSandbox.ts";

/**
 * Shared IPC & UI view contracts for Wave 2 (`v1.2`) management inside `workbench.html`:
 * Local Vault RAG folder approval, LAN PeerStateSyncEngine pairing, and opt-in plugin
 * toggling with explicit permission scope visibility.
 */

export interface VaultRootStatus {
  path: string;
  valid: boolean;
  filesIndexed: number;
  totalChunks: number;
  skippedUnsafe: number;
  error?: string;
}

export interface LanPeerView {
  id: string;
  label: string;
  endpoint: string;
  fingerprint: string;
  publicKeyPem: string;
  pairedAt: string;
  lanAllowed: boolean;
}

export interface Wave2PluginToolView {
  name: string;
  description: string;
  requiredScope: PluginPermissionScope;
  readOnly: boolean;
  endpointHost?: string;
}

export interface Wave2PluginView {
  id: string;
  name: string;
  version: string;
  description: string;
  defaultEnabled: boolean;
  enabled: boolean;
  approved?: boolean;
  signedPluginsEnabled?: boolean;
  verifiedSignature?: boolean;
  platformSupported?: boolean;
  bwrapAvailable?: boolean;
  wasmtimeAvailable?: boolean;
  runtime?: PluginRuntimeKind;
  verificationError?: string;
  isWave2: boolean;
  permissions: PluginPermissionScope[];
  tools: Wave2PluginToolView[];
  /**
   * Where the plugin will be able to connect, shown at approval: its manifest's declared
   * destination and the ones the user configured, each with a refusal reason if refused.
   */
  networkDestinations?: Array<{
    destination: string;
    origin: "plugin" | "user";
    /** Where the address is: "this computer", "your local network", "the internet", or a name. */
    where?: string;
    /** How it was written when that says more than host:port (the manifest's full URL). */
    declaredAs?: string;
    refused?: string;
  }>;
  /** The server or command the plugin's manifest names (a command is never started by Astra). */
  declaredServer?: { transport: "http" | "stdio"; target: string };
  /** `changed`: approved once, different now, and waiting to be approved again. */
  approvalState?: "approved" | "not-approved" | "changed" | "refused";
  /** For `changed`: what is new or different since it was approved. */
  approvalChanges?: string[];
  /** Names everything shown here; turning the plugin on sends it back. */
  approvalFingerprint?: string;
  /** Set when the plugin declares read_web: it may reach public internet addresses on 80/443. */
  publicWeb?: boolean;
  /** Set when the plugin's network declaration cannot be used (it will not run). */
  networkError?: string;
}

export interface Wave2Snapshot {
  generatedAt: string;
  vaultRoots: VaultRootStatus[];
  /** This device's sync identity, or null while none exists (made only by pairing or a sync). */
  localNode: {
    nodeId: string;
    publicKeyFingerprint: string;
    publicKeyPem: string;
    recordCount: number;
    protections: string[];
  } | null;
  lanPeers: LanPeerView[];
  plugins: Wave2PluginView[];
  pluginSandbox?: PluginSandboxPlatformSummary;
}

export interface LanPeerPairInput {
  id: string;
  label: string;
  endpoint: string;
  publicKeyPem: string;
}

export interface Wave2ActionResult {
  ok: boolean;
  message: string;
  detail?: unknown;
}

export interface Wave2Bridge {
  getSnapshot(): Promise<Wave2Snapshot>;
  addVaultRoot(dirPath: string): Promise<Wave2ActionResult>;
  removeVaultRoot(dirPath: string): Promise<Wave2ActionResult>;
  reindexVault(): Promise<Wave2ActionResult>;
  pairLanPeer(input: LanPeerPairInput): Promise<Wave2ActionResult>;
  removeLanPeer(peerId: string): Promise<Wave2ActionResult>;
  probeLanPeer(peerId: string): Promise<Wave2ActionResult>;
  /**
   * `fingerprint` (the plugin's `approvalFingerprint`) is needed to turn a plugin on: it says
   * which permissions and destinations were on screen when the user said yes.
   */
  togglePlugin(
    pluginId: string,
    enabled: boolean,
    fingerprint?: string,
  ): Promise<Wave2ActionResult>;
}
