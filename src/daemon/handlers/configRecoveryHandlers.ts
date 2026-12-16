import type { Brain } from "../../core/brain.ts";
import { ConfigSchema, type Config, type ConfigStore } from "../../core/config.ts";
import {
  MASKED_SECRET,
  maskUrlCredentials,
  restoreMaskedSecretArgs,
} from "../../core/configSecrets.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import { moveLegacyExports } from "../../core/exportFiles.ts";
import type { IdeBridgeRedactionConfig, IdeBridgeServer } from "../../core/ideBridge.ts";
import { shouldPromptRecoveryKey } from "../../core/keyRecovery.ts";
import { moveLegacySkills, removeLegacyImportStaging } from "../../core/migrationImport.ts";
import { skillsDir } from "../../core/paths.ts";
import type { RejectedConfig } from "../../core/sealedConfig.ts";
import type { ConfigRedactionSource } from "../../core/supportBundle.ts";
import {
  removeLegacyTransientFolders,
  type LeftBehind,
} from "../../core/transientDirs.ts";
import { addVocabularyEntry, forgetVocabularyEntry } from "../../core/vocabularyBook.ts";
import { herFullName } from "../../shared/interruptionPhrases.ts";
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
    };
  }

  return {
    getRedactionConfigExtras,
    clearLegacyReadableFiles,
    buildRpcHandlers,
  };
}
