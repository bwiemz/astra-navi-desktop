import { join } from "node:path";
import {
  ANLIFE_EXTENSION,
  ANLIFE_PQC_HYBRID_CIPHER_SUITE,
  ANLIFE_SCHEMA_VERSION,
  ML_KEM_768_CIPHERTEXT_BYTES,
  exportAnlifeBundle,
  openAnlifeStoresForDataDir,
  verifyAnlifeBundle,
} from "../../core/anlifeBundle.ts";
import type { Brain } from "../../core/brain.ts";
import { ConfigSchema, type Config, type ConfigStore } from "../../core/config.ts";
import {
  MASKED_SECRET,
  maskUrlCredentials,
  restoreMaskedSecretArgs,
} from "../../core/configSecrets.ts";
import {
  hasActiveSlip39KeySlot,
  keySlotsStateFor,
  openSlip39KeySlot,
  type EncryptedStore,
  type KeyringSecretBackend,
} from "../../core/encryptedStore.ts";
import type { ErasureReceiptStore } from "../../core/erasureCascade.ts";
import { assertExportTargetOutsideDataDir, moveLegacyExports } from "../../core/exportFiles.ts";
import type { IdeBridgeRedactionConfig, IdeBridgeServer } from "../../core/ideBridge.ts";
import {
  recoverEncryptedStoreAccess,
  shouldPromptRecoveryKey,
  verifySlip39ShardsAgainstVault,
} from "../../core/keyRecovery.ts";
import type { MemoryOsStore } from "../../core/memoryOs.ts";
import { moveLegacySkills, removeLegacyImportStaging } from "../../core/migrationImport.ts";
import { skillsDir } from "../../core/paths.ts";
import {
  PQC_TLS_HYBRID_COMPAT_GROUPS,
  PQC_TLS_HYBRID_GROUP,
  PQC_TLS_MIN_VERSION,
  PQC_TLS_PUBLIC_FALLBACK_GROUPS,
  getPqcTlsRuntimeCapabilities,
  runPqcClientHelloDiagnostic,
  type PqcClientHelloDiagnosticResult,
} from "../../core/pqcTls.ts";
import type { Reach } from "../../core/reach.ts";
import type { RejectedConfig } from "../../core/sealedConfig.ts";
import type { LocalSecretBackendProbe } from "../../core/secrets.ts";
import {
  Slip39Error,
  combineSlip39Shares,
  generateSlip39Shares,
  verifySlip39Mnemonic,
  type Slip39GroupSpec,
} from "../../core/slip39Recovery.ts";
import { SLIP39_WORDLIST } from "../../core/slip39Wordlist.ts";
import type { StationTlsTelemetry } from "../../core/station/types.ts";
import type { ConfigRedactionSource } from "../../core/supportBundle.ts";
import {
  removeLegacyTransientFolders,
  type LeftBehind,
} from "../../core/transientDirs.ts";
import { addVocabularyEntry, forgetVocabularyEntry } from "../../core/vocabularyBook.ts";
import { herFullName } from "../../shared/interruptionPhrases.ts";
import type {
  AnlifeHybridExportResult,
  AnlifeHybridVerifyResult,
  PqcTransportPolicyEntry,
  Slip39BackupMetadataView,
  Slip39GenerateActionResult,
  Slip39RecoverVaultResult,
  Slip39TestRestoreResult,
  SovereignRecoveryStatusView,
} from "../../shared/v80SovereignRecoveryIpc.ts";
import type { DaemonIpcServer, DaemonRpcHandler } from "../ipcServer.ts";

export function restoreMaskedConfigPatch(
  incoming: unknown,
  existing: unknown,
  path: readonly string[] = [],
): unknown {
  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

  if (incoming === MASKED_SECRET && existing !== undefined) return existing;
  if (
    typeof incoming === "string" &&
    typeof existing === "string" &&
    incoming.includes(MASKED_SECRET)
  ) {
    return maskUrlCredentials(existing) === incoming ? existing : incoming;
  }
  if (Array.isArray(incoming)) {
    if (!Array.isArray(existing)) {
      return incoming.map((entry) => restoreMaskedConfigPatch(entry, undefined, path));
    }
    if (path.length === 3 && path[0] === "mcp" && path[1] === "servers" && path[2] === "args") {
      return restoreMaskedSecretArgs(incoming, existing);
    }
    if (
      path.length === 5 &&
      path[0] === "wave2" &&
      path[1] === "pluginConnections" &&
      path[3] === "settings" &&
      incoming.every((e) => typeof e === "string") &&
      existing.every((e) => typeof e === "string")
    ) {
      return incoming.map((entry, idx) =>
        entry === MASKED_SECRET && idx < existing.length ? existing[idx] : entry,
      );
    }
    const hasObjects = incoming.some(isPlainRecord) || existing.some(isPlainRecord);
    if (hasObjects) {
      const existingById = new Map<string, Record<string, unknown>>();
      for (const item of existing) {
        if (
          isPlainRecord(item) &&
          Object.hasOwn(item, "id") &&
          typeof item["id"] === "string" &&
          item["id"].length > 0 &&
          !existingById.has(item["id"])
        ) {
          existingById.set(item["id"], item);
        }
      }
      const isRpcTunnels =
        path.length === 3 &&
        path[0] === "inference" &&
        path[1] === "managedLlamaServer" &&
        path[2] === "rpcTunnels";
      return incoming.map((entry, idx) => {
        if (
          isPlainRecord(entry) &&
          Object.hasOwn(entry, "id") &&
          typeof entry["id"] === "string" &&
          entry["id"].length > 0
        ) {
          return restoreMaskedConfigPatch(entry, existingById.get(entry["id"]), path);
        }
        if (
          isPlainRecord(entry) &&
          Object.hasOwn(entry, "name") &&
          typeof entry["name"] === "string"
        ) {
          const matchedByName = existing.find(
            (item) =>
              isPlainRecord(item) &&
              Object.hasOwn(item, "name") &&
              item["name"] === entry["name"],
          );
          return restoreMaskedConfigPatch(entry, matchedByName, path);
        }
        if (isRpcTunnels && isPlainRecord(entry)) {
          const remoteHost = typeof entry["remoteHost"] === "string" ? entry["remoteHost"] : null;
          const remotePort = typeof entry["remotePort"] === "number" ? entry["remotePort"] : null;
          const matchedByHostPort =
            remoteHost !== null && remotePort !== null
              ? existing.find(
                  (item) =>
                    isPlainRecord(item) &&
                    item["remoteHost"] === remoteHost &&
                    item["remotePort"] === remotePort,
                )
              : undefined;
          const fallbackByIndex =
            matchedByHostPort === undefined && idx < existing.length && isPlainRecord(existing[idx])
              ? existing[idx]
              : undefined;
          return restoreMaskedConfigPatch(entry, matchedByHostPort ?? fallbackByIndex, path);
        }
        return restoreMaskedConfigPatch(entry, undefined, path);
      });
    }
    const existingByMaskedUrl = new Map<string, string>();
    for (const item of existing) {
      if (typeof item === "string" && item.includes("://")) {
        const masked = maskUrlCredentials(item);
        if (masked !== item && !existingByMaskedUrl.has(masked)) {
          existingByMaskedUrl.set(masked, item);
        }
      }
    }
    return incoming.map((entry) => {
      if (typeof entry === "string" && entry.includes(MASKED_SECRET) && entry.includes("://")) {
        return existingByMaskedUrl.get(entry) ?? entry;
      }
      return entry;
    });
  }
  if (isPlainRecord(incoming)) {
    const prevRec = isPlainRecord(existing) ? existing : null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(incoming)) {
      if (FORBIDDEN_KEYS.has(k)) {
        throw new Error(`Invalid config key "${k}".`);
      }
      const prevVal = prevRec && Object.hasOwn(prevRec, k) ? prevRec[k] : undefined;
      out[k] = restoreMaskedConfigPatch(v, prevVal, [...path, k]);
    }
    return out;
  }
  return incoming;
}

export interface ConfigRecoveryHandlerDeps {
  config: ConfigStore;
  dataPath: string;
  cacheDirOverride?: string;
  trustedPublicKeysPem?: readonly string[];
  getWorkspaceDir: () => string;
  getExportsDir: () => string;
  getIdeBridgeServer: () => IdeBridgeServer | null;
  getIdeBridgeRedaction: () => IdeBridgeRedactionConfig | null;
  getEncryptedStore: () => EncryptedStore | null;
  getMemoryOs?: () => MemoryOsStore | null;
  getErasureReceiptStore?: () => ErasureReceiptStore | null;
  getReach?: () => Reach | null;
  getKeyring?: () => KeyringSecretBackend | undefined;
  getSecretBackend?: () => LocalSecretBackendProbe | undefined;
  onUnlockedStore?: (store: EncryptedStore) => Promise<void>;
  isLockedErrorPresent: () => boolean;
  hasSavedUserData: () => boolean;
  configView: (options?: { showSecrets?: boolean }) => Config;
  configGet: (path: string, options?: { showSecrets?: boolean }) => unknown;
  configSet: (
    path: string,
    value: unknown,
    options?: { applyLive?: boolean },
  ) => Promise<{ path: string; value: unknown }>;
  rejectedConfig: (options?: {
    showText?: boolean;
  }) => Promise<Array<Omit<RejectedConfig, "text"> & { text?: string }>>;
  syncRoutingAndOfflineFromConfig: () => void;
  syncListenersFromConfig: () => Promise<void>;
  syncConnectorsFromConfig: () => Promise<void>;
  syncAmbientFromConfig?: () => void;
  setHandsOff?: (off: boolean) => Promise<void>;
  getBrain: () => Brain | null;
  getIpcServer: () => DaemonIpcServer | null;
  setLegacyLeftBehind: (left: readonly LeftBehind[]) => void;
}

export interface ConfigRecoveryController {
  getRedactionConfigExtras(): Pick<
    ConfigRedactionSource,
    "ideBridge" | "wasmPlugins" | "station" | "publisherKeys"
  >;
  clearLegacyReadableFiles(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

export function createConfigRecoveryHandlers(
  deps: ConfigRecoveryHandlerDeps,
): ConfigRecoveryController {
  let lastPqcDiagnostic: PqcClientHelloDiagnosticResult | null = null;

  function buildStationTlsTelemetry(): StationTlsTelemetry {
    const liveStation = deps.getReach?.()?.station ?? null;
    if (liveStation) return liveStation.tlsTelemetry();
    const strictPqcOnly = deps.config.value.devices.stationStrictPqcOnly === true;
    return {
      mode: strictPqcOnly ? "strict-pqc-only" : "hybrid-compatible",
      modeLabel: strictPqcOnly
        ? "Strict PQC-only (X25519MLKEM768 exclusively; older phones without ML-KEM cannot connect)"
        : "TLS 1.3 Hybrid PQC Preferred (X25519MLKEM768 + phone-compatible X25519/P-256 fallback)",
      strictPqcOnly,
      minVersion: PQC_TLS_MIN_VERSION,
      ecdhCurve: strictPqcOnly ? PQC_TLS_HYBRID_GROUP : PQC_TLS_HYBRID_COMPAT_GROUPS,
      pqcConnections: 0,
      classicalTls13Connections: 0,
      rejectedConnections: 0,
      lastNegotiatedGroup: null,
    };
  }

  function buildTransportPolicies(stationTls: StationTlsTelemetry): readonly PqcTransportPolicyEntry[] {
    return Object.freeze([
      {
        transport: "Station Companion Server",
        minVersion: "TLSv1.3",
        ecdhCurve: stationTls.strictPqcOnly
          ? `${PQC_TLS_HYBRID_GROUP} (strict PQC-only)`
          : `${PQC_TLS_HYBRID_COMPAT_GROUPS} (PQC preferred + phone/browser TLS 1.3 fallback)`,
        failClosedOnDowngrade: true,
        preTransmitCertPinning: true,
      },
      {
        transport: "HomeCluster Fabric mTLS",
        minVersion: "TLSv1.3",
        ecdhCurve: PQC_TLS_HYBRID_GROUP,
        failClosedOnDowngrade: true,
        preTransmitCertPinning: true,
      },
      {
        transport: "AAIF A2A Agent Transport mTLS",
        minVersion: "TLSv1.3",
        ecdhCurve: PQC_TLS_HYBRID_GROUP,
        failClosedOnDowngrade: true,
        preTransmitCertPinning: true,
      },
      {
        transport: "PAIR LAN Offload mTLS",
        minVersion: "TLSv1.3",
        ecdhCurve: PQC_TLS_HYBRID_GROUP,
        failClosedOnDowngrade: true,
        preTransmitCertPinning: true,
      },
      {
        transport: "Connectors (Pinned LAN / Public SaaS)",
        minVersion: "TLSv1.3",
        ecdhCurve: `${PQC_TLS_HYBRID_GROUP} (pinned) / ${PQC_TLS_PUBLIC_FALLBACK_GROUPS} (public SaaS)`,
        failClosedOnDowngrade: true,
        preTransmitCertPinning: true,
      },
    ]);
  }

  function sovereignRecoveryStatus(): SovereignRecoveryStatusView {
    const stationTls = buildStationTlsTelemetry();
    const configuredBackup = deps.config.value.sovereignRecovery?.slip39Backup ?? null;
    const backupValid = configuredBackup
      ? hasActiveSlip39KeySlot(deps.dataPath, configuredBackup.fingerprintSha256)
      : false;
    return {
      pqcTls: getPqcTlsRuntimeCapabilities(),
      transports: buildTransportPolicies(stationTls),
      stationTls,
      anlifeSchema: ANLIFE_SCHEMA_VERSION,
      anlifeCipherSuite: ANLIFE_PQC_HYBRID_CIPHER_SUITE,
      mlKemCiphertextBytes: ML_KEM_768_CIPHERTEXT_BYTES,
      slip39WordlistCount: SLIP39_WORDLIST.length,
      slip39Backup: backupValid ? configuredBackup : null,
      slip39BackupValid: backupValid,
      slip39BackupStale: Boolean(configuredBackup && !backupValid),
      zeroCloudEscrow: true,
      hasEncryptedStore: Boolean(deps.getEncryptedStore()),
      dataLocked: deps.isLockedErrorPresent(),
      lastDiagnostic: lastPqcDiagnostic,
    };
  }

  function resolveAnlifeStores(): { memoryOs: MemoryOsStore; receiptStore: ErasureReceiptStore } {
    const existingMem = deps.getMemoryOs?.() ?? null;
    const existingRec = deps.getErasureReceiptStore?.() ?? null;
    if (existingMem && existingRec) {
      return { memoryOs: existingMem, receiptStore: existingRec };
    }
    return openAnlifeStoresForDataDir({
      dataDir: deps.dataPath,
      encryptedStore: deps.getEncryptedStore(),
    });
  }

  function getRedactionConfigExtras(): Pick<
    ConfigRedactionSource,
    "ideBridge" | "wasmPlugins" | "station" | "publisherKeys"
  > {
    const pluginConnections = Object.values(deps.config.value.wave2.pluginConnections ?? {});
    const kvSecrets: string[] = [];
    const wsTokens: string[] = [];
    for (const conn of pluginConnections) {
      for (const [k, v] of Object.entries(conn.settings ?? {})) {
        const vals = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
        for (const item of vals) {
          if (typeof item !== "string" || !item.trim()) continue;
          if (/ws[_-]?token|socket/i.test(k)) wsTokens.push(item.trim());
          else if (/secret|token|key|pass/i.test(k)) kvSecrets.push(item.trim());
        }
      }
    }
    const publisherKeys = [...(deps.trustedPublicKeysPem ?? [])];
    const stationHost = process.env["ASTRA_STATION_TAILSCALE_HOST"]?.trim() || null;
    const stationIp = process.env["ASTRA_STATION_TAILSCALE_IP"]?.trim() || null;
    const liveIdeRedaction =
      deps.getIdeBridgeServer()?.getRedactionConfig().ideBridge ??
      deps.getIdeBridgeRedaction()?.ideBridge ??
      null;
    const ideToken =
      liveIdeRedaction?.token ?? process.env["ASTRA_IDE_BRIDGE_TOKEN"]?.trim() ?? null;
    const ideBearerToken = liveIdeRedaction?.bearerToken ?? null;
    const ideEndpoint =
      liveIdeRedaction?.endpoint ?? process.env["ASTRA_IDE_BRIDGE_ENDPOINT"]?.trim() ?? null;
    return {
      ...(ideToken || ideBearerToken || ideEndpoint
        ? {
            ideBridge: {
              ...(ideToken ? { token: ideToken } : {}),
              ...(ideBearerToken ? { bearerToken: ideBearerToken } : {}),
              ...(ideEndpoint ? { endpoint: ideEndpoint } : {}),
            },
          }
        : {}),
      wasmPlugins: {
        wsTokens,
        kvSecrets,
        publisherKeys,
      },
      ...(stationHost || stationIp
        ? {
            station: {
              ...(stationHost ? { tailscaleHostname: stationHost } : {}),
              ...(stationIp ? { tailscaleIp: stationIp } : {}),
            },
          }
        : {}),
      publisherKeys,
    };
  }

  async function clearLegacyReadableFiles(): Promise<void> {
    const left: LeftBehind[] = [];
    try {
      const cleared = await removeLegacyTransientFolders(deps.dataPath, {
        cacheDir: deps.cacheDirOverride,
      });
      left.push(...cleared.left);
      for (const { from, to } of cleared.moved) {
        console.info(`[daemon] moved "${from}" out of the data folder to "${to}".`);
      }
    } catch (error) {
      console.warn("[daemon] could not clear older transient files from the data folder:", error);
    }
    try {
      left.push(...(await removeLegacyImportStaging(deps.dataPath)));
    } catch (error) {
      console.warn("[daemon] could not clear an older import's staging folder:", error);
    }
    const skills = skillsDir(deps.getWorkspaceDir());
    try {
      const { moved, left: skillsLeft } = await moveLegacySkills(deps.dataPath, skills);
      left.push(...skillsLeft);
      if (moved.length > 0) {
        console.info(
          `[daemon] moved ${moved.length} imported skill(s) out of the data folder to "${skills}".`,
        );
      }
    } catch (error) {
      console.warn("[daemon] could not move imported skills out of the data folder:", error);
    }
    const exports = deps.getExportsDir();
    try {
      const { moved, left: exportsLeft } = await moveLegacyExports(deps.dataPath, exports);
      left.push(...exportsLeft);
      if (moved.length > 0) {
        console.info(
          `[daemon] moved ${moved.length} readable export(s) out of the data folder to "${exports}".`,
        );
      }
    } catch (error) {
      console.warn("[daemon] could not move readable exports out of the data folder:", error);
    }
    deps.setLegacyLeftBehind(left);
    if (left.length > 0) {
      console.warn(
        `[daemon] left where they are in the data folder (not recognisably this program's own, or with nowhere to go): ${left.map((entry) => `${entry.path} (${entry.why})`).join(", ")}.`,
      );
    }
  }

  function buildRpcHandlers(): Record<string, DaemonRpcHandler> {
    return {
      "config.show": (params) => deps.configView({ showSecrets: params["showSecrets"] === true }),
      "config.get": (params) => {
        const path = typeof params["path"] === "string" ? params["path"] : "";
        if (!path.trim()) throw new Error('config.get requires "path".');
        return {
          path,
          value: deps.configGet(path, { showSecrets: params["showSecrets"] === true }),
        };
      },
      "config.set": (params) => {
        const path = typeof params["path"] === "string" ? params["path"] : "";
        if (!path.trim() || !Object.hasOwn(params, "value")) {
          throw new Error('config.set requires "path" and "value".');
        }
        return deps.configSet(path, params["value"], { applyLive: true });
      },
      "config.patch": async (params) => {
        const rawPatch = params["patch"];
        if (typeof rawPatch !== "object" || rawPatch === null || Array.isArray(rawPatch)) {
          throw new Error('config.patch requires a "patch" object.');
        }
        const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
        const current = deps.config.value as Record<string, unknown>;
        const restored = Object.create(null) as Record<string, unknown>;
        for (const [key, value] of Object.entries(rawPatch as Record<string, unknown>)) {
          if (FORBIDDEN_KEYS.has(key) || !Object.hasOwn(current, key)) {
            throw new Error(`Unknown config key "${key}".`);
          }
          restored[key] = restoreMaskedConfigPatch(value, current[key], [key]);
        }
        // 8A: a settings save sends his switch alone; the Chrome note's flag is hers, kept here.
        const theseTwo = restored["theseTwo"];
        if (typeof theseTwo === "object" && theseTwo !== null && !Array.isArray(theseTwo)) {
          restored["theseTwo"] = { ...(current["theseTwo"] as object), ...theseTwo };
        }
        const candidate = { ...current, ...restored };
        const checked = ConfigSchema.safeParse(candidate);
        if (!checked.success) {
          throw new Error(
            `Invalid config patch: ${checked.error.issues[0]?.message ?? "schema check failed"}`,
          );
        }
        const sanitizedPatch: Partial<Config> = {};
        for (const key of Object.keys(restored) as (keyof Config)[]) {
          (sanitizedPatch as Record<string, unknown>)[key] = checked.data[key];
        }
        const hasHandsOff = Object.hasOwn(sanitizedPatch, "handsOff");
        const handsOffTarget = hasHandsOff ? sanitizedPatch.handsOff === true : null;
        if (hasHandsOff && deps.setHandsOff) {
          const restPatch: Partial<Config> = {};
          for (const [k, v] of Object.entries(sanitizedPatch)) {
            if (k !== "handsOff") (restPatch as Record<string, unknown>)[k] = v;
          }
          if (handsOffTarget === true) {
            await deps.setHandsOff(true);
            if (Object.keys(restPatch).length > 0) await deps.config.update(restPatch);
          } else {
            if (Object.keys(restPatch).length > 0) await deps.config.update(restPatch);
            await deps.setHandsOff(false);
          }
        } else {
          await deps.config.update(sanitizedPatch);
        }
        deps.syncRoutingAndOfflineFromConfig();
        await deps.syncListenersFromConfig();
        await deps.syncConnectorsFromConfig();
        deps.syncAmbientFromConfig?.();
        deps.getBrain()?.markInstructionsDirty();
        const ipcServer = deps.getIpcServer();
        ipcServer?.broadcastEvent("config:changed", { keys: Object.keys(restored) });
        ipcServer?.broadcastEvent("presence:changed", {});
        return deps.configView({ showSecrets: false });
      },
      "vocabulary.add": async (params) => {
        const { term, heardAs, sayAs } = params;
        if (typeof term !== "string") throw new Error('vocabulary.add requires a "term" string.');
        if (!Array.isArray(heardAs) || !heardAs.every((form) => typeof form === "string")) {
          throw new Error('vocabulary.add requires "heardAs" as a list of strings.');
        }
        if (sayAs !== undefined && typeof sayAs !== "string") {
          throw new Error('vocabulary.add: "sayAs" must be a string.');
        }
        const { character, voice } = deps.config.value;
        const entry = await addVocabularyEntry(
          deps.config,
          { term, heardAs: heardAs as string[], ...(sayAs !== undefined ? { sayAs } : {}) },
          // Her name as the voice gates read it ("Astra Navi" when none is set), and as her wake
          // gate is given it.
          {
            herName: herFullName(character),
            otherNames: voice.otherNames,
            wakeName: character.displayName,
          },
        );
        deps.getIpcServer()?.broadcastEvent("config:changed", { keys: ["voice"] });
        return entry;
      },
      "vocabulary.forget": async (params) => {
        const { id } = params;
        if (typeof id !== "string") throw new Error('vocabulary.forget requires an "id" string.');
        const forgotten = await forgetVocabularyEntry(deps.config, id);
        if (forgotten) deps.getIpcServer()?.broadcastEvent("config:changed", { keys: ["voice"] });
        return { forgotten };
      },
      "config.rejected": (params) =>
        deps.rejectedConfig({ showText: params["showSecrets"] === true }),
      "recoveryKey.status": () => {
        const pending = deps.getEncryptedStore()?.isRecoveryKeyPending() === true;
        const hasSavedUserData = deps.hasSavedUserData();
        return {
          pending,
          hasSavedUserData,
          shouldPrompt: shouldPromptRecoveryKey(hasSavedUserData, {
            recoveryKeyPending: pending,
            locked: deps.isLockedErrorPresent(),
          }),
        };
      },
      "recoveryKey.new": () => {
        const encryptedStore = deps.getEncryptedStore();
        if (!encryptedStore) throw new Error("Encrypted storage is not available.");
        return { recoveryKey: encryptedStore.createNewRecoveryKey() };
      },
      "recoveryKey.ack": (params) => {
        const recoveryKey = typeof params["recoveryKey"] === "string" ? params["recoveryKey"] : "";
        const encryptedStore = deps.getEncryptedStore();
        if (!encryptedStore || !recoveryKey) {
          throw new Error('recoveryKey.ack requires "recoveryKey".');
        }
        return { acknowledged: encryptedStore.acknowledgeRecoveryKey(recoveryKey) };
      },
      "sovereignRecovery.status": () => sovereignRecoveryStatus(),
      "sovereignRecovery.pqcDiagnostic": async (params) => {
        const segmentSizeBytes =
          typeof params["segmentSizeBytes"] === "number" ? params["segmentSizeBytes"] : undefined;
        const timeoutMs = typeof params["timeoutMs"] === "number" ? params["timeoutMs"] : undefined;
        const res = await runPqcClientHelloDiagnostic({
          ...(segmentSizeBytes !== undefined ? { segmentSizeBytes } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        lastPqcDiagnostic = res;
        return res;
      },
      "sovereignRecovery.setStationStrictPqcOnly": async (params): Promise<SovereignRecoveryStatusView> => {
        if (typeof params["strictPqcOnly"] !== "boolean") {
          throw new Error('sovereignRecovery.setStationStrictPqcOnly requires boolean "strictPqcOnly".');
        }
        const strictPqcOnly = params["strictPqcOnly"];
        await deps.config.update({
          devices: {
            ...deps.config.value.devices,
            stationStrictPqcOnly: strictPqcOnly,
          },
        });
        const reach = deps.getReach?.() ?? null;
        if (reach?.station?.running) {
          await reach.setStation(false);
          await reach.setStation(true);
        }
        deps.getIpcServer()?.broadcastEvent("config:changed", { keys: ["devices"] });
        return sovereignRecoveryStatus();
      },
      "sovereignRecovery.slip39Generate": async (params): Promise<Slip39GenerateActionResult> => {
        try {
          if (
            params["secretSource"] !== undefined &&
            params["secretSource"] !== "current-recovery-key"
          ) {
            return {
              ok: false,
              error:
                "Unsupported secretSource: SLIP-0039 shards must always split the active encrypted vault recovery key.",
            };
          }
          const encryptedStore = deps.getEncryptedStore();
          if (deps.isLockedErrorPresent() || !encryptedStore) {
            return {
              ok: false,
              error: "Unlock your encrypted vault before generating SLIP-0039 recovery shards.",
            };
          }
          const groupThreshold =
            typeof params["groupThreshold"] === "number" ? Math.trunc(params["groupThreshold"]) : 2;
          const rawGroups = Array.isArray(params["groups"]) ? params["groups"] : [];
          const groups: Slip39GroupSpec[] = rawGroups
            .filter((g): g is Record<string, unknown> => Boolean(g && typeof g === "object"))
            .map((g, idx) => ({
              memberThreshold:
                typeof g["memberThreshold"] === "number" ? Math.trunc(g["memberThreshold"]) : 1,
              memberCount:
                typeof g["memberCount"] === "number" ? Math.trunc(g["memberCount"]) : 1,
              label:
                typeof g["label"] === "string" && g["label"].trim()
                  ? g["label"].trim().slice(0, 64)
                  : `Group ${idx + 1}`,
            }));
          if (groups.length === 0) {
            return { ok: false, error: "Specify at least one SLIP-0039 recovery group." };
          }
          const passphrase = typeof params["passphrase"] === "string" ? params["passphrase"] : "";
          const iterationExponent =
            typeof params["iterationExponent"] === "number"
              ? Math.trunc(params["iterationExponent"])
              : 0;
          const extendable = params["extendable"] !== false;

          const secretBuf = encryptedStore.createSlip39RecoverySecret();
          let verifiedMaster: Buffer | null = null;
          try {
            verifiedMaster = openSlip39KeySlot(deps.dataPath, secretBuf);
            if (!verifiedMaster || keySlotsStateFor(deps.dataPath, verifiedMaster) !== "match") {
              return {
                ok: false,
                error:
                  "Failed to verify sealed vault SLIP-0039 recovery slot on disk before generating shards.",
              };
            }
            const result = generateSlip39Shares({
              masterSecret: secretBuf,
              groupThreshold,
              groups,
              passphrase,
              iterationExponent,
              extendable,
            });
            const backupMetadata: Slip39BackupMetadataView = {
              fingerprintSha256: result.masterSecretFingerprintSha256,
              identifier: result.identifier,
              groupThreshold: result.groupThreshold,
              groupCount: result.groupCount,
              groups: result.groups.map((g) => ({
                label: g.label,
                memberThreshold: g.memberThreshold,
                memberCount: g.memberCount,
              })),
              extendable: result.extendable,
              hasPassphrase: passphrase.length > 0,
              createdAt: new Date().toISOString(),
            };
            await deps.config.update({
              sovereignRecovery: {
                ...deps.config.value.sovereignRecovery,
                slip39Backup: backupMetadata,
              },
            });
            deps.getIpcServer()?.broadcastEvent("config:changed", { keys: ["sovereignRecovery"] });
            return { ok: true, secretSource: "current-recovery-key", result, backupMetadata };
          } finally {
            secretBuf.fill(0);
            verifiedMaster?.fill(0);
          }
        } catch (err: unknown) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      "sovereignRecovery.slip39VerifyShare": (params) => {
        const mnemonic = typeof params["mnemonic"] === "string" ? params["mnemonic"] : "";
        return verifySlip39Mnemonic(mnemonic);
      },
      "sovereignRecovery.slip39TestRestore": async (params): Promise<Slip39TestRestoreResult> => {
        const rawMnemonics = Array.isArray(params["mnemonics"]) ? params["mnemonics"] : [];
        const mnemonics = rawMnemonics
          .filter((m): m is string => typeof m === "string")
          .map((m) => m.trim())
          .filter(Boolean);
        const passphrase = typeof params["passphrase"] === "string" ? params["passphrase"] : "";
        const expectedFingerprintSha256 =
          typeof params["expectedFingerprintSha256"] === "string"
            ? params["expectedFingerprintSha256"].trim()
            : null;
        return verifySlip39ShardsAgainstVault({
          dataDir: deps.dataPath,
          mnemonics,
          passphrase,
          expectedFingerprintSha256,
          secretBackend: deps.getSecretBackend?.(),
        });
      },
      "sovereignRecovery.slip39RecoverVault": async (params): Promise<Slip39RecoverVaultResult> => {
        const rawMnemonics = Array.isArray(params["mnemonics"]) ? params["mnemonics"] : [];
        const mnemonics = rawMnemonics
          .filter((m): m is string => typeof m === "string")
          .map((m) => m.trim())
          .filter(Boolean);
        const passphrase = typeof params["passphrase"] === "string" ? params["passphrase"] : "";
        const newPassphrase =
          typeof params["newPassphrase"] === "string" && params["newPassphrase"].length > 0
            ? params["newPassphrase"]
            : undefined;
        if (mnemonics.length === 0) {
          return {
            ok: false,
            errorCode: "EMPTY_SHARES",
            error: "Paste at least one SLIP-0039 recovery share mnemonic.",
          };
        }
        try {
          const keyring = deps.getKeyring?.();
          const secretBackend = deps.getSecretBackend?.();
          const recovered = await recoverEncryptedStoreAccess({
            dataDir: deps.dataPath,
            slip39Shards: mnemonics,
            slip39Passphrase: passphrase,
            ...(newPassphrase !== undefined ? { newPassphrase } : {}),
            ...(keyring ? { keyring } : {}),
            ...(secretBackend ? { secretBackend } : {}),
          });
          let unlocked = false;
          if (deps.onUnlockedStore) {
            await deps.onUnlockedStore(recovered.store);
            unlocked = true;
          }
          return {
            ok: true,
            method: "slip39",
            unlocked,
            reboundToKeyring: recovered.reboundToKeyring,
            passphraseSet: recovered.passphraseSet,
          };
        } catch (err: unknown) {
          return {
            ok: false,
            errorCode: err instanceof Slip39Error ? err.code : "VAULT_RECOVERY_FAILED",
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
      "sovereignRecovery.anlifeExportHybrid": async (params): Promise<AnlifeHybridExportResult> => {
        const passphrase = typeof params["passphrase"] === "string" ? params["passphrase"] : "";
        if (passphrase.trim().length < 8) {
          return {
            ok: false,
            canceled: false,
            error: "Passphrase must be at least 8 characters for hybrid X25519+ML-KEM-768 .anlife export.",
          };
        }
        const rawSlipMnemonics = Array.isArray(params["slip39Mnemonics"])
          ? params["slip39Mnemonics"]
              .filter((m): m is string => typeof m === "string")
              .map((m) => m.trim())
              .filter(Boolean)
          : [];
        const slip39Passphrase =
          typeof params["slip39Passphrase"] === "string" ? params["slip39Passphrase"] : "";
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        let outputPath =
          typeof params["outputPath"] === "string" && params["outputPath"].trim()
            ? params["outputPath"].trim()
            : join(deps.getExportsDir(), `astra-sovereign-pqc-${stamp}${ANLIFE_EXTENSION}`);
        if (!outputPath.endsWith(ANLIFE_EXTENSION)) outputPath = `${outputPath}${ANLIFE_EXTENSION}`;
        let recoveryMasterSecret: Buffer | undefined;
        try {
          if (rawSlipMnemonics.length > 0) {
            recoveryMasterSecret = combineSlip39Shares(rawSlipMnemonics, slip39Passphrase).masterSecret;
          }
          await assertExportTargetOutsideDataDir(outputPath, deps.dataPath);
          const { memoryOs, receiptStore } = resolveAnlifeStores();
          const characterName = deps.config.value.character.displayName?.trim() || "Astra Navi";
          const summary = await exportAnlifeBundle({
            outputPath,
            passphrase,
            ...(recoveryMasterSecret ? { recoveryMasterSecret } : {}),
            memoryOs,
            receiptStore,
            personaSoul: {
              characterName,
              userAddress: deps.config.value.character.userAddress?.trim() || "Captain",
              toneSummary: "Local-first sovereign companion",
              ownerRules: [],
            },
            dataDir: deps.dataPath,
          });
          return { ok: true, canceled: false, summary };
        } catch (err: unknown) {
          return {
            ok: false,
            canceled: false,
            error: err instanceof Error ? err.message : String(err),
          };
        } finally {
          recoveryMasterSecret?.fill(0);
        }
      },
      "sovereignRecovery.anlifeVerifyHybrid": async (params): Promise<AnlifeHybridVerifyResult> => {
        const passphrase = typeof params["passphrase"] === "string" ? params["passphrase"] : "";
        const rawSlipMnemonics = Array.isArray(params["slip39Mnemonics"])
          ? params["slip39Mnemonics"]
              .filter((m): m is string => typeof m === "string")
              .map((m) => m.trim())
              .filter(Boolean)
          : [];
        const slip39Passphrase =
          typeof params["slip39Passphrase"] === "string" ? params["slip39Passphrase"] : "";
        const inputPath = typeof params["inputPath"] === "string" ? params["inputPath"].trim() : "";
        if (!inputPath) {
          return { ok: false, canceled: false, error: "Provide the path to a .anlife archive to verify." };
        }
        if (rawSlipMnemonics.length === 0 && passphrase.trim().length < 8) {
          return {
            ok: false,
            canceled: false,
            error:
              "Enter the archive passphrase (at least 8 characters) or SLIP-0039 recovery shards to verify .anlife.",
          };
        }
        let recoveryMasterSecret: Buffer | undefined;
        try {
          if (rawSlipMnemonics.length > 0) {
            recoveryMasterSecret = combineSlip39Shares(rawSlipMnemonics, slip39Passphrase).masterSecret;
          }
          const verified = await verifyAnlifeBundle(inputPath, passphrase, {
            ...(recoveryMasterSecret ? { recoveryMasterSecret } : {}),
          });
          return {
            ok: true,
            canceled: false,
            schema: verified.schema,
            bundleId: verified.bundleId,
            exportedAt: verified.exportedAt,
            manifestSha256: verified.manifestSha256,
            cipherSuite: verified.cipherSuite,
            pqcHybrid: verified.pqcHybrid,
            mlKemCiphertextBytes: verified.mlKemCiphertextBytes,
            counts: verified.counts,
          };
        } catch (err: unknown) {
          return {
            ok: false,
            canceled: false,
            error: err instanceof Error ? err.message : String(err),
          };
        } finally {
          recoveryMasterSecret?.fill(0);
        }
      },
    };
  }

  return {
    getRedactionConfigExtras,
    clearLegacyReadableFiles,
    buildRpcHandlers,
  };
}
