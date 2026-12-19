import { ipcMain } from "electron";
import type { CommunityPublisherKeyring } from "../../core/communityPublisherKeys.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore, KeyringSecretBackend } from "../../core/encryptedStore.ts";
import {
  quarantineLockedDataDir,
  recoverEncryptedStoreAccess,
} from "../../core/keyRecovery.ts";
import { generateListenerToken } from "../../core/listenerSecurity.ts";
import { dataDir } from "../../core/paths.ts";
import type { LocalSecretBackendProbe } from "../../core/secrets.ts";
import type {
  EncryptionRecoveryStatusView,
  ListenerTargetId,
  SettingsView,
} from "../../shared/settings.ts";
import {
  COMMUNITY_PUBLISHER_IPC_CHANNELS,
  COMMUNITY_PUBLISHER_RPC_METHODS,
  type CommunityKeyringSummaryView,
  type CommunityPublisherKeyView,
  type DevUnsignedWasmPinView,
} from "../../shared/wasmCommunityIpc.ts";
import {
  AcknowledgeRecoveryKeySchema,
  ListenerTargetSchema,
  QuarantineLockedDataSchema,
  RecoverEncryptionSchema,
  RecoveryPassphraseSchema,
} from "../settingsSchema.ts";

export interface SecurityGrantsIpcDeps {
  config: ConfigStore;
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked: (actionLabel: string) => void;
  settingsView: () => SettingsView;
  encryptionStatusNow: () => EncryptionRecoveryStatusView;
  encryptedStore?: () => EncryptedStore | null;
  encryptionLockState?: () => {
    locked: boolean;
    reason: string | null;
    message: string | null;
    existingCiphertextFiles: string[];
    dataDir: string;
  } | null;
  retryUnlockEncryption?: () => Promise<{ ok: true } | { ok: false; error: string }>;
  recoverEncryptionAccess?: (input: {
    recoveryKey?: string;
    recoveryPassphrase?: string;
    newPassphrase?: string;
  }) => Promise<
    | {
        ok: true;
        method: "recovery-key" | "recovery-envelope" | "passphrase" | "slip39";
        reboundToKeyring: boolean;
        passphraseSet?: boolean;
        setAside?: { name: string; why: string }[];
      }
    | { ok: false; error: string }
  >;
  quarantineLockedData?: (confirmText: string) => Promise<
    | { ok: true; quarantineDir: string | null; movedFiles: string[] }
    | { ok: false; error: string }
  >;
  recoveryTargetKeyring?: () => {
    keyring?: KeyringSecretBackend;
    secretBackend?: LocalSecretBackendProbe;
  } | null;
  relaunchAfterRestore?: () => void;
  onListenersChanged?: () => Promise<void>;
  communityKeyStore?: () => CommunityPublisherKeyring | null;
  attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
}

export function registerSecurityGrantsIpc(deps: SecurityGrantsIpcDeps): void {
  const { config, assertSettingsWindow, assertDataUnlocked, settingsView, encryptionStatusNow } =
    deps;

  ipcMain.handle(
    "settings:encryption-status",
    (event): EncryptionRecoveryStatusView => {
      assertSettingsWindow(event);
      return encryptionStatusNow();
    },
  );

  ipcMain.handle(
    "settings:retry-keyring-unlock",
    async (
      event,
    ): Promise<
      | { ok: true; status: EncryptionRecoveryStatusView }
      | { ok: false; error: string; status: EncryptionRecoveryStatusView }
    > => {
      assertSettingsWindow(event);
      if (!deps.retryUnlockEncryption) {
        const st = encryptionStatusNow();
        return st.available
          ? { ok: true, status: st }
          : { ok: false, error: st.message ?? "Encryption store is locked.", status: st };
      }
      const res = await deps.retryUnlockEncryption();
      const st = encryptionStatusNow();
      if (res.ok) {
        setTimeout(() => deps.relaunchAfterRestore?.(), 250);
        return { ok: true, status: st };
      }
      return { ok: false, error: res.error, status: st };
    },
  );

  ipcMain.handle(
    "settings:recover-encryption",
    async (
      event,
      raw: unknown,
    ): Promise<
      | {
          ok: true;
          method: "recovery-key" | "recovery-envelope" | "passphrase" | "slip39";
          reboundToKeyring: boolean;
          passphraseSet?: boolean;
          status: EncryptionRecoveryStatusView;
          setAside?: { name: string; why: string }[];
        }
      | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const parsed = RecoverEncryptionSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error: parsed.error.issues[0]?.message ?? "Provide a recovery key or recovery passphrase.",
        };
      }
      const wasLocked = Boolean(deps.encryptionLockState?.()?.locked);
      if (!wasLocked) {
        return {
          ok: false,
          error: "Encrypted storage is already unlocked; there is nothing to recover.",
        };
      }
      try {
        if (deps.recoverEncryptionAccess) {
          const res = await deps.recoverEncryptionAccess(parsed.data);
          if (!res.ok) return res;
          if (wasLocked) {
            setTimeout(() => deps.relaunchAfterRestore?.(), 250);
          }
          return {
            ok: true,
            method: res.method,
            reboundToKeyring: res.reboundToKeyring,
            passphraseSet: res.passphraseSet === true,
            status: encryptionStatusNow(),
            ...(res.setAside ? { setAside: res.setAside } : {}),
          };
        }
        const targetDir = deps.encryptionLockState?.()?.dataDir || dataDir();
        const keyringCtx = deps.recoveryTargetKeyring?.();
        const recovered = await recoverEncryptedStoreAccess({
          dataDir: targetDir,
          recoveryKey: parsed.data.recoveryKey,
          recoveryPassphrase: parsed.data.recoveryPassphrase,
          ...(parsed.data.newPassphrase ? { newPassphrase: parsed.data.newPassphrase } : {}),
          keyring: keyringCtx?.keyring,
          secretBackend: keyringCtx?.secretBackend,
        });
        if (wasLocked) {
          setTimeout(() => deps.relaunchAfterRestore?.(), 250);
        }
        return {
          ok: true,
          method: recovered.method,
          reboundToKeyring: recovered.reboundToKeyring,
          passphraseSet: recovered.passphraseSet,
          status: encryptionStatusNow(),
          ...(recovered.setAside ? { setAside: recovered.setAside } : {}),
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "settings:quarantine-locked-data",
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; quarantineDir: string | null; movedFiles: string[] } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const parsed = QuarantineLockedDataSchema.safeParse(raw);
      if (!parsed.success || parsed.data.confirmText.trim() !== "RESET") {
        return {
          ok: false,
          error:
            'Type "RESET" exactly to confirm moving locked encrypted files into quarantined-locked/.',
        };
      }
      if (!deps.encryptionLockState?.()?.locked) {
        return {
          ok: false,
          error: "Encrypted storage is unlocked; there are no locked files to move.",
        };
      }
      try {
        if (deps.quarantineLockedData) {
          const res = await deps.quarantineLockedData(parsed.data.confirmText.trim());
          if (!res.ok) return res;
          setTimeout(() => deps.relaunchAfterRestore?.(), 250);
          return res;
        }
        const targetDir = deps.encryptionLockState?.()?.dataDir || dataDir();
        const res = await quarantineLockedDataDir(targetDir, { confirmQuarantine: true });
        setTimeout(() => deps.relaunchAfterRestore?.(), 250);
        return { ok: true, quarantineDir: res.quarantineDir, movedFiles: res.movedFiles };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "settings:reveal-recovery-key",
    (event): { ok: true; recoveryKey: string } | { ok: false; error: string } => {
      assertSettingsWindow(event);
      if (deps.encryptionLockState?.()?.locked) {
        return { ok: false, error: "Encrypted storage is currently locked." };
      }
      const enc = deps.encryptedStore?.() ?? null;
      if (!enc) {
        return { ok: false, error: "Encrypted store is not initialized." };
      }
      try {
        return { ok: true, recoveryKey: enc.createNewRecoveryKey() };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "settings:take-pending-recovery-key",
    (event): { ok: true; recoveryKey: string } | { ok: false; error: string } => {
      assertSettingsWindow(event);
      if (deps.encryptionLockState?.()?.locked) {
        return { ok: false, error: "Encrypted storage is currently locked." };
      }
      const enc = deps.encryptedStore?.() ?? null;
      if (!enc) {
        return { ok: false, error: "Encrypted store is not initialized." };
      }
      try {
        const recoveryKey = enc.takePendingRecoveryKey();
        return recoveryKey === null
          ? { ok: false, error: "The recovery key was already saved." }
          : { ok: true, recoveryKey };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "settings:acknowledge-recovery-key",
    (
      event,
      raw: unknown,
    ): { ok: true; status: EncryptionRecoveryStatusView } | { ok: false; error: string } => {
      assertSettingsWindow(event);
      const parsed = AcknowledgeRecoveryKeySchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: "Missing recovery key." };
      }
      const enc = deps.encryptedStore?.() ?? null;
      if (!enc) {
        return { ok: false, error: "Encrypted store is not initialized." };
      }
      try {
        return enc.acknowledgeRecoveryKey(parsed.data.recoveryKey)
          ? { ok: true, status: encryptionStatusNow() }
          : { ok: false, error: "That recovery key does not match this data." };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "settings:set-recovery-passphrase",
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; status: EncryptionRecoveryStatusView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      if (deps.encryptionLockState?.()?.locked) {
        return { ok: false, error: "Encrypted storage is currently locked." };
      }
      const parsed = RecoveryPassphraseSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error:
            parsed.error.issues[0]?.message ??
            "Recovery passphrase cannot be empty or whitespace-only.",
        };
      }
      const enc = deps.encryptedStore?.() ?? null;
      if (!enc) {
        return { ok: false, error: "Encrypted store is not initialized." };
      }
      try {
        await enc.createRecoveryEnvelope(parsed.data.passphrase);
        return { ok: true, status: encryptionStatusNow() };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "settings:generate-listener-token",
    async (
      event,
      rawTarget: unknown,
    ): Promise<{ ok: true; token: string; view: SettingsView } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      const parsed = ListenerTargetSchema.safeParse(rawTarget);
      if (!parsed.success) {
        return { ok: false, error: "Invalid listener target." };
      }
      const target: ListenerTargetId = parsed.data;
      const token = generateListenerToken();
      const cur = config.value.listeners;
      const updatedListeners =
        target === "localApi"
          ? { ...cur, localApi: { ...cur.localApi, bearerToken: token } }
          : target === "mcpServer"
            ? { ...cur, mcpServer: { ...cur.mcpServer, bearerToken: token } }
            : target === "a2a"
              ? { ...cur, a2a: { ...cur.a2a, bearerToken: token } }
              : { ...cur, wyoming: { ...cur.wyoming, authToken: token } };
      await config.update({ listeners: updatedListeners });
      try {
        await deps.onListenersChanged?.();
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      return { ok: true, token, view: settingsView() };
    },
  );

  ipcMain.handle(
    "settings:clear-listener-token",
    async (event, rawTarget: unknown): Promise<SettingsView> => {
      assertSettingsWindow(event);
      const parsed = ListenerTargetSchema.safeParse(rawTarget);
      if (!parsed.success) {
        throw new Error("Invalid listener target.");
      }
      const target: ListenerTargetId = parsed.data;
      const cur = config.value.listeners;
      const updatedListeners =
        target === "localApi"
          ? { ...cur, localApi: { ...cur.localApi, enabled: false, bearerToken: "" } }
          : target === "mcpServer"
            ? { ...cur, mcpServer: { ...cur.mcpServer, enabled: false, bearerToken: "" } }
            : target === "a2a"
              ? { ...cur, a2a: { ...cur.a2a, enabled: false, bearerToken: "" } }
              : { ...cur, wyoming: { ...cur.wyoming, enabled: false, authToken: "" } };
      await config.update({ listeners: updatedListeners });
      await deps.onListenersChanged?.().catch(() => undefined);
      return settingsView();
    },
  );

  ipcMain.handle(
    COMMUNITY_PUBLISHER_IPC_CHANNELS.listKeys,
    async (event, raw?: unknown): Promise<CommunityPublisherKeyView[]> => {
      assertSettingsWindow(event);
      assertDataUnlocked("listing community publisher keys");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const activeOnly = rec["activeOnly"] === true;
      const store = deps.communityKeyStore?.() ?? null;
      if (store) return store.listPublisherKeys({ activeOnly });
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        return remote.call<CommunityPublisherKeyView[]>(COMMUNITY_PUBLISHER_RPC_METHODS.listKeys, {
          activeOnly,
        });
      }
      return [];
    },
  );

  ipcMain.handle(
    COMMUNITY_PUBLISHER_IPC_CHANNELS.summary,
    async (event): Promise<CommunityKeyringSummaryView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("reading community publisher keyring summary");
      const store = deps.communityKeyStore?.() ?? null;
      if (store) return store.getSummary();
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        return remote.call<CommunityKeyringSummaryView>(COMMUNITY_PUBLISHER_RPC_METHODS.summary, {});
      }
      return {
        sealed: false,
        scope: "wasm-only",
        activeKeyCount: 0,
        revokedKeyCount: 0,
        expiredKeyCount: 0,
        devPinCount: 0,
        keys: [],
        devPins: [],
      };
    },
  );

  ipcMain.handle(
    COMMUNITY_PUBLISHER_IPC_CHANNELS.addKey,
    async (event, raw?: unknown): Promise<CommunityPublisherKeyView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("adding community publisher key");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const label = typeof rec["label"] === "string" ? rec["label"] : "";
      const publicKeyPem = typeof rec["publicKeyPem"] === "string" ? rec["publicKeyPem"] : "";
      const expiresAt =
        typeof rec["expiresAt"] === "string" && rec["expiresAt"].trim()
          ? rec["expiresAt"].trim()
          : undefined;
      const allowedPluginIds = Array.isArray(rec["allowedPluginIds"])
        ? rec["allowedPluginIds"].filter((v): v is string => typeof v === "string")
        : undefined;
      const store = deps.communityKeyStore?.() ?? null;
      if (store) {
        return store.addPublisherKey({
          callerOrigin: "pc-local",
          label,
          publicKeyPem,
          ...(expiresAt ? { expiresAt } : {}),
          ...(allowedPluginIds && allowedPluginIds.length > 0 ? { allowedPluginIds } : {}),
        });
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        return remote.call<CommunityPublisherKeyView>(COMMUNITY_PUBLISHER_RPC_METHODS.addKey, {
          callerOrigin: "pc-local",
          label,
          publicKeyPem,
          ...(expiresAt ? { expiresAt } : {}),
          ...(allowedPluginIds && allowedPluginIds.length > 0 ? { allowedPluginIds } : {}),
        });
      }
      throw new Error("Community publisher keyring is not initialized.");
    },
  );

  ipcMain.handle(
    COMMUNITY_PUBLISHER_IPC_CHANNELS.revokeKey,
    async (event, raw?: unknown): Promise<CommunityPublisherKeyView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("revoking community publisher key");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const keyId = typeof rec["keyId"] === "string" ? rec["keyId"] : "";
      const store = deps.communityKeyStore?.() ?? null;
      if (store) {
        return store.revokePublisherKey({ callerOrigin: "pc-local", keyId });
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        return remote.call<CommunityPublisherKeyView>(COMMUNITY_PUBLISHER_RPC_METHODS.revokeKey, {
          callerOrigin: "pc-local",
          keyId,
        });
      }
      throw new Error("Community publisher keyring is not initialized.");
    },
  );

  ipcMain.handle(
    COMMUNITY_PUBLISHER_IPC_CHANNELS.removeKey,
    async (event, raw?: unknown): Promise<{ removed: boolean }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("removing community publisher key");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const keyId = typeof rec["keyId"] === "string" ? rec["keyId"] : "";
      const store = deps.communityKeyStore?.() ?? null;
      if (store) {
        const removed = await store.removePublisherKey({ callerOrigin: "pc-local", keyId });
        return { removed };
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        return remote.call<{ removed: boolean }>(COMMUNITY_PUBLISHER_RPC_METHODS.removeKey, {
          callerOrigin: "pc-local",
          keyId,
        });
      }
      throw new Error("Community publisher keyring is not initialized.");
    },
  );

  ipcMain.handle(
    COMMUNITY_PUBLISHER_IPC_CHANNELS.listDevPins,
    async (event): Promise<DevUnsignedWasmPinView[]> => {
      assertSettingsWindow(event);
      assertDataUnlocked("listing dev-unsigned WASM pins");
      const store = deps.communityKeyStore?.() ?? null;
      if (store) return store.listDevUnsignedPins();
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        return remote.call<DevUnsignedWasmPinView[]>(
          COMMUNITY_PUBLISHER_RPC_METHODS.listDevPins,
          {},
        );
      }
      return [];
    },
  );

  ipcMain.handle(
    COMMUNITY_PUBLISHER_IPC_CHANNELS.pinDevWasm,
    async (event, raw?: unknown): Promise<DevUnsignedWasmPinView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("pinning dev-unsigned WASM plugin");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const pluginId = typeof rec["pluginId"] === "string" ? rec["pluginId"] : "";
      const entrySha256 = typeof rec["entrySha256"] === "string" ? rec["entrySha256"] : "";
      const manifestSha256 =
        typeof rec["manifestSha256"] === "string" ? rec["manifestSha256"] : "";
      const store = deps.communityKeyStore?.() ?? null;
      if (store) {
        return store.pinDevUnsignedWasm({
          callerOrigin: "pc-local",
          pluginId,
          entrySha256,
          manifestSha256,
        });
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        return remote.call<DevUnsignedWasmPinView>(COMMUNITY_PUBLISHER_RPC_METHODS.pinDevWasm, {
          callerOrigin: "pc-local",
          pluginId,
          entrySha256,
          manifestSha256,
        });
      }
      throw new Error("Community publisher keyring is not initialized.");
    },
  );

  ipcMain.handle(
    COMMUNITY_PUBLISHER_IPC_CHANNELS.unpinDevWasm,
    async (event, raw?: unknown): Promise<{ unpinned: boolean }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("unpinning dev-unsigned WASM plugin");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const pluginId = typeof rec["pluginId"] === "string" ? rec["pluginId"] : "";
      const store = deps.communityKeyStore?.() ?? null;
      if (store) {
        const unpinned = await store.unpinDevUnsignedWasm({
          callerOrigin: "pc-local",
          pluginId,
        });
        return { unpinned };
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        return remote.call<{ unpinned: boolean }>(COMMUNITY_PUBLISHER_RPC_METHODS.unpinDevWasm, {
          callerOrigin: "pc-local",
          pluginId,
        });
      }
      throw new Error("Community publisher keyring is not initialized.");
    },
  );
}
