import { join } from "node:path";
import { z } from "zod";
import type { EncryptedStore } from "../encryptedStore.ts";
import { SealedDocument } from "../sealedFile.ts";
import { withoutSecrets } from "../secrets.ts";
import { BusError, sessionBusAddress } from "../sessionBus.ts";
import {
  IMPL_PORTAL_INTERFACES,
  PORTAL_BUS_NAME,
  PORTAL_INTERFACES,
  PORTAL_OBJECT_PATH,
  PORTAL_REQUEST_INTERFACE,
  PORTAL_SESSION_INTERFACE,
  REMOTE_DESKTOP_DEVICE_TYPES,
  SCREENCAST_CURSOR_MODES,
  SCREENCAST_SOURCE_TYPES,
  defaultRunner,
} from "./xdgPortal/constants.ts";
import {
  PortalDbusConnection,
  dbusVariant,
  decodePortalDbusMessage,
  encodePortalDbusMessage,
  portalDbusMessageLength,
  predictPortalRequestPath,
  probePortalBusReachable,
  splitDbusCompleteTypes,
} from "./xdgPortal/dbusWire.ts";
import {
  detectWaylandCompositor,
  parseDbusIntrospectInterfaces,
  parseDbusObjectPathReply,
  parseDbusUint32Reply,
  parsePipeWireNodeId,
  parsePortalBackendNames,
  probeWaylandPortalCapabilitiesImpl,
  probeXdgDesktopPortal,
  resolveWaylandDesktopSessionId,
  resolveWaylandTokenStorageKey,
} from "./xdgPortal/probe.ts";
import {
  bindGlobalShortcutsOp,
  connectToEisOp,
  createCombinedRemoteDesktopScreenCastSessionOp,
  createRemoteDesktopSessionOp,
} from "./xdgPortal/remoteDesktopOps.ts";
import {
  captureScreenFrameOp,
  createScreenCastSessionOp,
  requestBackgroundOp,
  startScreenCastSessionOp,
} from "./xdgPortal/screenCastOps.ts";
import type {
  BackgroundRequestOptions,
  BackgroundRequestResult,
  CombinedRemoteDesktopScreenCastResult,
  ConnectToEisResult,
  DbusCommandRunner,
  DbusDict,
  DbusValue,
  DbusVariant,
  GlobalShortcutsBindResult,
  GlobalShortcutSpec,
  PortalAdapterOpsHost,
  PortalDbusClient,
  PortalDbusMessage,
  PortalInterfaceCapability,
  PortalInterfaceName,
  PortalOperationResult,
  PortalOutgoingDbusMessage,
  PortalRequestResponse,
  PortalSignalEvent,
  RemoteDesktopSessionResult,
  ScreenCastSessionResult,
  ScreenCastStartResult,
  WaylandCompositor,
  WaylandPortalCapabilities,
  XdgPortalCapabilities,
} from "./xdgPortal/types.ts";

/** Sealed encrypted Wayland XDG Desktop Portal `restore_token` store (`dataDir/portal-tokens.enc`). */
export const PORTAL_TOKENS_SEALED_FILE = "portal-tokens.enc" as const;

export {
  BusError,
  IMPL_PORTAL_INTERFACES,
  PORTAL_BUS_NAME,
  PORTAL_INTERFACES,
  PORTAL_OBJECT_PATH,
  PORTAL_REQUEST_INTERFACE,
  PORTAL_SESSION_INTERFACE,
  PortalDbusConnection,
  REMOTE_DESKTOP_DEVICE_TYPES,
  SCREENCAST_CURSOR_MODES,
  SCREENCAST_SOURCE_TYPES,
  dbusVariant,
  decodePortalDbusMessage,
  detectWaylandCompositor,
  encodePortalDbusMessage,
  parseDbusIntrospectInterfaces,
  parseDbusObjectPathReply,
  parseDbusUint32Reply,
  parsePipeWireNodeId,
  parsePortalBackendNames,
  portalDbusMessageLength,
  predictPortalRequestPath,
  probePortalBusReachable,
  probeXdgDesktopPortal,
  resolveWaylandDesktopSessionId,
  resolveWaylandTokenStorageKey,
  splitDbusCompleteTypes,
};

export type {
  BackgroundRequestOptions,
  BackgroundRequestResult,
  CombinedRemoteDesktopScreenCastResult,
  ConnectToEisResult,
  DbusCommandRunner,
  DbusDict,
  DbusValue,
  DbusVariant,
  GlobalShortcutsBindResult,
  GlobalShortcutSpec,
  PortalDbusClient,
  PortalDbusMessage,
  PortalInterfaceCapability,
  PortalInterfaceName,
  PortalOperationResult,
  PortalOutgoingDbusMessage,
  PortalRequestResponse,
  PortalSignalEvent,
  RemoteDesktopSessionResult,
  ScreenCastSessionResult,
  ScreenCastStartResult,
  WaylandCompositor,
  WaylandPortalCapabilities,
  XdgPortalCapabilities,
};

/** Probes Wayland compositor and xdg-desktop-portal capabilities including EIS and InputCapture. */
export async function probeWaylandPortalCapabilities(options?: {
  env?: NodeJS.ProcessEnv;
  runner?: DbusCommandRunner;
  exists?: (path: string) => boolean;
  portalBus?: PortalDbusClient;
  desktopSessionId?: string;
}): Promise<WaylandPortalCapabilities> {
  return probeWaylandPortalCapabilitiesImpl(options);
}

const PortalTokenRecordSchema = z.object({
  token: z.string().min(1).max(2048),
  updatedAt: z.string().min(1).max(64),
});

const PortalSessionTokensSchema = z.object({
  ScreenCast: PortalTokenRecordSchema.optional(),
  RemoteDesktop: PortalTokenRecordSchema.optional(),
});

const PortalTokenStoreStateSchema = z.object({
  schemaVersion: z.literal(1),
  entries: z.record(z.string().min(1).max(160), PortalSessionTokensSchema),
  updatedAt: z.string().min(1).max(64),
});

type PortalSessionTokens = z.infer<typeof PortalSessionTokensSchema>;
type PortalTokenStoreState = z.infer<typeof PortalTokenStoreStateSchema>;

/**
 * Persistent encrypted Wayland XDG Desktop Portal `restore_token` store (`portal-tokens.enc`)
 * keyed by `${compositor}:${desktopSessionId}`.
 *
 * Strictly obeys `CLM-60`: NEVER creates or writes `portal-tokens.enc` on virgin cold boot;
 * writes lazily ONLY when a token is saved, rotated, or deleted.
 */
export class PortalTokenStore {
  private readonly enc: EncryptedStore;
  private readonly doc: SealedDocument;
  private readonly nowMs: () => number;
  private state: PortalTokenStoreState | null = null;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(options: { encryptedStore: EncryptedStore; nowMs?: () => number }) {
    this.enc = options.encryptedStore;
    this.nowMs = options.nowMs ?? Date.now;
    this.doc = new SealedDocument(
      join(this.enc.dataDir, "portal-tokens.json"),
      this.enc,
      PORTAL_TOKENS_SEALED_FILE,
    );
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.opQueue.then(fn);
    this.opQueue = res.then(
      () => undefined,
      () => undefined,
    );
    return res;
  }

  private emptyState(): PortalTokenStoreState {
    return {
      schemaVersion: 1,
      entries: {},
      updatedAt: new Date(this.nowMs()).toISOString(),
    };
  }

  private async loadInternal(): Promise<PortalTokenStoreState> {
    if (this.state) return this.state;
    try {
      const raw = await this.enc.readEncrypted(PORTAL_TOKENS_SEALED_FILE);
      const parsed = PortalTokenStoreStateSchema.safeParse(JSON.parse(raw.toString("utf8")));
      if (!parsed.success) {
        throw new Error(`Invalid schema in ${PORTAL_TOKENS_SEALED_FILE}: ${parsed.error.message}`);
      }
      this.state = parsed.data;
      return this.state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.state = this.emptyState();
        return this.state;
      }
      throw new Error(
        `Failed to unseal ${PORTAL_TOKENS_SEALED_FILE} (fail-closed): ${withoutSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { cause: error },
      );
    }
  }

  private async saveInternal(state: PortalTokenStoreState): Promise<void> {
    state.updatedAt = new Date(this.nowMs()).toISOString();
    const validated = PortalTokenStoreStateSchema.parse(state);
    await this.doc.write(`${JSON.stringify(validated, null, 2)}\n`);
    this.state = validated;
  }

  /** Reads a persisted restore_token without writing anything on cold boot. */
  getToken(storageKey: string, portal: "ScreenCast" | "RemoteDesktop"): Promise<string | null> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      return state.entries[storageKey]?.[portal]?.token ?? null;
    });
  }

  /** Lazily persists or rotates a `restore_token` sealed inside `portal-tokens.enc`. */
  setToken(
    storageKey: string,
    portal: "ScreenCast" | "RemoteDesktop",
    token: string | null,
  ): Promise<void> {
    return this.runSerialized(async () => {
      const trimmed = token?.trim() ?? "";
      const state = await this.loadInternal();
      if (!trimmed) {
        const entry = state.entries[storageKey];
        if (!entry || !entry[portal]) return;
        const nextEntry: PortalSessionTokens = {
          ...(portal !== "ScreenCast" && entry.ScreenCast ? { ScreenCast: entry.ScreenCast } : {}),
          ...(portal !== "RemoteDesktop" && entry.RemoteDesktop
            ? { RemoteDesktop: entry.RemoteDesktop }
            : {}),
        };
        if (!nextEntry.ScreenCast && !nextEntry.RemoteDesktop) {
          const nextEntries: Record<string, PortalSessionTokens> = {};
          for (const [k, v] of Object.entries(state.entries)) {
            if (k !== storageKey) nextEntries[k] = v;
          }
          state.entries = nextEntries;
        } else {
          state.entries[storageKey] = nextEntry;
        }
        await this.saveInternal(state);
        return;
      }
      const existing = state.entries[storageKey] ?? {};
      if (existing[portal]?.token === trimmed) return;
      state.entries[storageKey] = {
        ...existing,
        [portal]: {
          token: trimmed,
          updatedAt: new Date(this.nowMs()).toISOString(),
        },
      };
      await this.saveInternal(state);
    });
  }

  listKeys(): Promise<string[]> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      return Object.keys(state.entries).sort();
    });
  }

  async flush(): Promise<void> {
    await this.opQueue;
  }
}

/**
 * Persistent capability-gated Linux `xdg-desktop-portal` adapter for `ScreenCast`,
 * `GlobalShortcuts`, `RemoteDesktop`, `InputCapture`, and `Background`.
 *
 * Maintains a single persistent D-Bus session connection for the portal session lifetime
 * (so `xdg-desktop-portal` does not tear down sessions on connection close), subscribes to
 * `org.freedesktop.portal.Request::Response` BEFORE issuing every portal method call,
 * and persists/rotates encrypted `restore_token`s in `portal-tokens.enc` keyed by
 * `${compositor}:${desktopSessionId}` (lazy write ONLY on save/rotation).
 */
export class XdgDesktopPortalAdapter {
  private readonly env: NodeJS.ProcessEnv;
  private readonly runner: DbusCommandRunner;
  private readonly hasExplicitRunner: boolean;
  private readonly exists?: (path: string) => boolean;
  private readonly openPortalBusOverride?: () => Promise<PortalDbusClient>;
  private readonly tokenStore: PortalTokenStore | null;
  private readonly desktopSessionIdOverride?: string;
  private persistentBus: PortalDbusClient | null = null;
  private ownsPersistentBus = false;
  private cachedCapabilities: XdgPortalCapabilities | null = null;
  private readonly activeSessions = new Set<string>();
  private readonly restoreTokens = new Map<"ScreenCast" | "RemoteDesktop", string>();
  private persistedTokensLoaded = false;
  private pendingTokenSave: Promise<void> = Promise.resolve();
  private readonly signalUnsubscribers = new Set<() => void>();

  constructor(options?: {
    env?: NodeJS.ProcessEnv;
    runner?: DbusCommandRunner;
    exists?: (path: string) => boolean;
    portalBus?: PortalDbusClient;
    openPortalBus?: () => Promise<PortalDbusClient>;
    encryptedStore?: EncryptedStore | null;
    tokenStore?: PortalTokenStore | null;
    desktopSessionId?: string;
    nowMs?: () => number;
  }) {
    this.env = options?.env ?? process.env;
    this.runner = options?.runner ?? defaultRunner;
    this.hasExplicitRunner = options?.runner !== undefined;
    this.exists = options?.exists;
    this.openPortalBusOverride = options?.openPortalBus;
    this.desktopSessionIdOverride = options?.desktopSessionId;
    this.tokenStore =
      options?.tokenStore ??
      (options?.encryptedStore
        ? new PortalTokenStore({
            encryptedStore: options.encryptedStore,
            ...(options.nowMs ? { nowMs: options.nowMs } : {}),
          })
        : null);
    if (options?.portalBus) {
      this.persistentBus = options.portalBus;
      this.ownsPersistentBus = false;
    }
  }

  tokenStorageKey(): string {
    const session = detectWaylandCompositor(this.env, this.exists);
    return resolveWaylandTokenStorageKey(
      session.compositor,
      this.env,
      this.desktopSessionIdOverride,
    );
  }

  invalidateCache(): void {
    this.cachedCapabilities = null;
  }

  isPersistentBusConnected(): boolean {
    return this.persistentBus !== null && this.persistentBus.isOpen;
  }

  persistentBusUniqueName(): string | null {
    return this.persistentBus && this.persistentBus.isOpen ? this.persistentBus.uniqueName : null;
  }

  getRestoreToken(portal: "ScreenCast" | "RemoteDesktop"): string | null {
    return this.restoreTokens.get(portal) ?? null;
  }

  async loadPersistedRestoreTokens(): Promise<void> {
    if (!this.tokenStore || this.persistedTokensLoaded) return;
    this.persistedTokensLoaded = true;
    const key = this.tokenStorageKey();
    const [sc, rd] = await Promise.all([
      this.tokenStore.getToken(key, "ScreenCast"),
      this.tokenStore.getToken(key, "RemoteDesktop"),
    ]);
    if (sc && !this.restoreTokens.has("ScreenCast")) this.restoreTokens.set("ScreenCast", sc);
    if (rd && !this.restoreTokens.has("RemoteDesktop")) this.restoreTokens.set("RemoteDesktop", rd);
  }

  async getPersistedRestoreToken(portal: "ScreenCast" | "RemoteDesktop"): Promise<string | null> {
    await this.loadPersistedRestoreTokens();
    return this.restoreTokens.get(portal) ?? null;
  }

  private persistRestoreToken(
    portal: "ScreenCast" | "RemoteDesktop",
    token: string | null,
  ): Promise<void> {
    const trimmed = token?.trim() ?? "";
    if (trimmed) {
      this.restoreTokens.set(portal, trimmed);
    } else {
      this.restoreTokens.delete(portal);
    }
    const store = this.tokenStore;
    if (!store) return Promise.resolve();
    const key = this.tokenStorageKey();
    const task = this.pendingTokenSave
      .catch(() => undefined)
      .then(() => store.setToken(key, portal, trimmed || null));
    this.pendingTokenSave = task.catch(() => undefined);
    return task;
  }

  setRestoreToken(portal: "ScreenCast" | "RemoteDesktop", token: string | null): void {
    void this.persistRestoreToken(portal, token);
  }

  async saveRestoreToken(
    portal: "ScreenCast" | "RemoteDesktop",
    token: string | null,
  ): Promise<void> {
    await this.persistRestoreToken(portal, token);
  }

  async flushRestoreTokens(): Promise<void> {
    await this.pendingTokenSave;
    await this.tokenStore?.flush();
  }

  activeSessionHandles(): string[] {
    return [...this.activeSessions];
  }

  private shouldPreferPersistentBus(): boolean {
    if (this.persistentBus || this.openPortalBusOverride) return true;
    // Keep explicit mock-runner callers deterministic when they pass an env without a bus address.
    if (this.hasExplicitRunner && sessionBusAddress(this.env) === null) return false;
    return sessionBusAddress(this.env) !== null;
  }

  private async ensurePersistentBus(timeoutMs = 3_000): Promise<PortalDbusClient | null> {
    if (this.persistentBus && this.persistentBus.isOpen) {
      return this.persistentBus;
    }
    this.persistentBus = null;
    if (!this.shouldPreferPersistentBus()) return null;
    try {
      const bus = this.openPortalBusOverride
        ? await this.openPortalBusOverride()
        : await PortalDbusConnection.openFromEnv(this.env, timeoutMs);
      this.persistentBus = bus;
      this.ownsPersistentBus = true;
      if (bus instanceof PortalDbusConnection) {
        bus.onClose(() => {
          if (this.persistentBus === bus) {
            this.persistentBus = null;
            this.activeSessions.clear();
          }
        });
      }
      return bus;
    } catch {
      return null;
    }
  }

  async probe(force = false): Promise<XdgPortalCapabilities> {
    if (!force && this.cachedCapabilities) {
      return this.cachedCapabilities;
    }
    const bus = await this.ensurePersistentBus(2_500);
    const caps = await probeXdgDesktopPortal({
      env: this.env,
      runner: this.runner,
      exists: this.exists,
      ...(bus ? { portalBus: bus } : {}),
    });
    this.cachedCapabilities = caps;
    return caps;
  }

  /**
   * Creates a persistent portal `ScreenCast` session (`CreateSession`, plus `SelectSources`
   * with optional `restore_token` handoff when connected over the persistent D-Bus client).
   */
  createScreenCastSession(options?: {
    sourceTypes?: number;
    cursorMode?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
    restoreToken?: string;
    selectSources?: boolean;
    parentWindow?: string;
    timeoutMs?: number;
  }): Promise<PortalOperationResult<ScreenCastSessionResult>> {
    return createScreenCastSessionOp(this.opsHost(), options);
  }

  /** Starts an active persistent `ScreenCast` session, returning PipeWire node IDs and `restore_token`. */
  startScreenCastSession(
    sessionHandle: string,
    options?: { parentWindow?: string; timeoutMs?: number },
  ): Promise<PortalOperationResult<ScreenCastStartResult>> {
    return startScreenCastSessionOp(this.opsHost(), sessionHandle, options);
  }

  /** Captures a single PNG screen frame via the `ScreenCast` portal + PipeWire (`gst-launch-1.0`). */
  captureScreenFrame(
    outPath: string,
    options?: { timeoutMs?: number; sessionToken?: string; restoreToken?: string },
  ): Promise<PortalOperationResult<{ nodeId?: number; outPath: string; restoreToken?: string }>> {
    return captureScreenFrameOp(this.opsHost(), outPath, options);
  }

  /** Creates a persistent `GlobalShortcuts` portal session and binds hotkeys on Hyprland/KDE/GNOME 48+. */
  bindGlobalShortcuts(
    shortcuts: readonly GlobalShortcutSpec[],
    options?: {
      sessionToken?: string;
      parentWindow?: string;
      timeoutMs?: number;
      onActivated?: (shortcutId: string, timestamp: bigint) => void;
      onDeactivated?: (shortcutId: string, timestamp: bigint) => void;
    },
  ): Promise<PortalOperationResult<GlobalShortcutsBindResult>> {
    return bindGlobalShortcutsOp(this.opsHost(), shortcuts, options);
  }

  /** Creates a persistent `RemoteDesktop` portal session on GNOME/KDE. */
  createRemoteDesktopSession(options?: {
    deviceTypes?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
    restoreToken?: string;
    selectDevices?: boolean;
    start?: boolean;
    parentWindow?: string;
    timeoutMs?: number;
  }): Promise<PortalOperationResult<RemoteDesktopSessionResult>> {
    return createRemoteDesktopSessionOp(this.opsHost(), options);
  }

  /** Preflights and prepares a `RemoteDesktop` portal session cleanly without throwing on unsupported compositors. */
  async ensureRemoteDesktopReady(options?: {
    deviceTypes?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
    restoreToken?: string;
  }): Promise<PortalOperationResult<RemoteDesktopSessionResult>> {
    return this.createRemoteDesktopSession(options);
  }

  /** Starts a combined `RemoteDesktop` + `ScreenCast` Wayland portal session per Freedesktop spec. */
  createCombinedRemoteDesktopScreenCastSession(options?: {
    deviceTypes?: number;
    sourceTypes?: number;
    cursorMode?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
    restoreToken?: string;
    parentWindow?: string;
    timeoutMs?: number;
  }): Promise<PortalOperationResult<CombinedRemoteDesktopScreenCastResult>> {
    return createCombinedRemoteDesktopScreenCastSessionOp(this.opsHost(), options);
  }

  /** Connects an active `RemoteDesktop` session to the compositor's libei EIS socket. */
  connectToEis(
    sessionHandle: string,
    options?: { timeoutMs?: number },
  ): Promise<PortalOperationResult<ConnectToEisResult>> {
    return connectToEisOp(this.opsHost(), sessionHandle, options);
  }

  /** Invokes `org.freedesktop.portal.Background::RequestBackground` over the persistent D-Bus client. */
  requestBackground(
    options: BackgroundRequestOptions = {},
  ): Promise<PortalOperationResult<BackgroundRequestResult>> {
    return requestBackgroundOp(this.opsHost(), options);
  }

  private opsHost(): PortalAdapterOpsHost {
    return {
      runner: this.runner,
      activeSessions: this.activeSessions,
      restoreTokens: this.restoreTokens,
      signalUnsubscribers: this.signalUnsubscribers,
      tokenStorageKey: () => this.tokenStorageKey(),
      isPersistentBusConnected: () => this.isPersistentBusConnected(),
      loadPersistedRestoreTokens: () => this.loadPersistedRestoreTokens(),
      persistRestoreToken: (portal, token) => this.persistRestoreToken(portal, token),
      ensurePersistentBus: (timeoutMs) => this.ensurePersistentBus(timeoutMs),
      probe: (force) => this.probe(force),
      createScreenCastSession: (options) => this.createScreenCastSession(options),
      startScreenCastSession: (sessionHandle, options) =>
        this.startScreenCastSession(sessionHandle, options),
      closeSession: (sessionHandle) => this.closeSession(sessionHandle),
    };
  }

  /** Closes an active portal session (`org.freedesktop.portal.Session.Close`) on the persistent bus. */
  async closeSession(sessionHandle: string): Promise<void> {
    this.activeSessions.delete(sessionHandle);
    const bus = this.persistentBus;
    if (!bus || !bus.isOpen) return;
    await bus
      .call(PORTAL_BUS_NAME, sessionHandle, PORTAL_SESSION_INTERFACE, "Close", "", [], {
        timeoutMs: 2_000,
      })
      .catch(() => undefined);
  }

  /** Closes all active portal sessions and tears down the persistent D-Bus connection. */
  async dispose(): Promise<void> {
    for (const unsub of [...this.signalUnsubscribers]) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors.
      }
    }
    this.signalUnsubscribers.clear();

    const handles = [...this.activeSessions];
    this.activeSessions.clear();
    for (const handle of handles) {
      await this.closeSession(handle);
    }

    if (this.ownsPersistentBus && this.persistentBus) {
      this.persistentBus.close();
    }
    this.persistentBus = null;
    this.ownsPersistentBus = false;
  }
}

/** Formats a concise human-readable diagnostic line summarizing portal readiness for UI/selfCheck. */
export function summarizeXdgPortalCapabilities(caps: XdgPortalCapabilities): string {
  if (!caps.portalDaemonAvailable) {
    return `Wayland portal (${caps.compositor}): xdg-desktop-portal unreachable`;
  }
  const tag = (cap: PortalInterfaceCapability): string =>
    cap.available ? `${cap.name}=v${cap.version ?? "?"}` : `${cap.name}=unavailable`;
  const parts = [tag(caps.screenCast), tag(caps.globalShortcuts), tag(caps.remoteDesktop)];
  return `Wayland portal (${caps.compositor}): ${parts.join(", ")}`;
}

