import { existsSync } from "node:fs";
import { join } from "node:path";
import type { EncryptedStore } from "./encryptedStore.ts";

/**
 * Where a ConfigStore keeps the settings that are secrets, instead of config.json.
 * Values are keyed by their dotted path in the config ("listeners.localApi.bearerToken").
 */
export interface ConfigSecretVault {
  read(): Record<string, string>;
  write(values: Record<string, string>): void;
}

/**
 * Config settings that are secrets: listener tokens and a user-supplied A2A TLS key.
 * `"string"` paths are written to config.json as `""`; `"optional"` paths are left out.
 */
export const SEALED_CONFIG_PATHS: Readonly<Record<string, "string" | "optional">> = {
  "listeners.localApi.bearerToken": "string",
  "listeners.mcpServer.bearerToken": "string",
  "listeners.a2a.bearerToken": "string",
  "listeners.a2a.keyPem": "optional",
  "listeners.wyoming.authToken": "string",
};

/** Sealed with the daemon's EncryptedStore; top-level so key rotation re-seals it. */
export const CONFIG_SECRETS_FILE = "config-secrets.enc";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class SealedConfigSecrets implements ConfigSecretVault {
  private readonly store: EncryptedStore;

  constructor(store: EncryptedStore) {
    this.store = store;
  }

  read(): Record<string, string> {
    if (!existsSync(join(this.store.dataDir, CONFIG_SECRETS_FILE))) return {};
    const parsed: unknown = JSON.parse(
      this.store.readEncryptedSync(CONFIG_SECRETS_FILE).toString("utf8"),
    );
    const values = isRecord(parsed) && isRecord(parsed["values"]) ? parsed["values"] : {};
    const out: Record<string, string> = {};
    for (const [path, value] of Object.entries(values)) {
      if (path in SEALED_CONFIG_PATHS && typeof value === "string" && value) out[path] = value;
    }
    return out;
  }

  write(values: Record<string, string>): void {
    const exists = existsSync(join(this.store.dataDir, CONFIG_SECRETS_FILE));
    if (!exists && Object.keys(values).length === 0) return;
    this.store.writeEncryptedSync(CONFIG_SECRETS_FILE, JSON.stringify({ version: 1, values }));
  }
}

function parentOf(root: Record<string, unknown>, path: string): Record<string, unknown> | null {
  const parts = path.split(".");
  let node: unknown = root;
  for (const part of parts.slice(0, -1)) {
    if (!isRecord(node)) return null;
    node = node[part];
  }
  return isRecord(node) ? node : null;
}

function leafOf(path: string): string {
  return path.split(".").at(-1) ?? path;
}

/** Reads the secret values present in a config object, by path. */
export function collectConfigSecrets(config: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const path of Object.keys(SEALED_CONFIG_PATHS)) {
    const value = parentOf(config, path)?.[leafOf(path)];
    if (typeof value === "string" && value.trim()) out[path] = value;
  }
  return out;
}

/**
 * Returns a deep copy of the config with every secret blanked, ready for config.json.
 * A path whose value still equals `keepAsOnDisk[path]` is left as it is (it is already
 * there in plain text, and blanking it with no sealed copy would lose it).
 */
export function withoutConfigSecrets<T extends Record<string, unknown>>(
  config: T,
  keepAsOnDisk: Record<string, string> = {},
): T {
  const copy = structuredClone(config);
  for (const [path, kind] of Object.entries(SEALED_CONFIG_PATHS)) {
    const parent = parentOf(copy, path);
    if (!parent) continue;
    const kept = keepAsOnDisk[path];
    if (kept !== undefined && parent[leafOf(path)] === kept) continue;
    // An optional key set to undefined is left out of the JSON entirely.
    if (kind === "optional") parent[leafOf(path)] = undefined;
    else if (typeof parent[leafOf(path)] === "string") parent[leafOf(path)] = "";
  }
  return copy;
}

/** Puts sealed values back where config.json has none, and reports which it filled. */
export function mergeConfigSecrets<T extends Record<string, unknown>>(
  config: T,
  sealed: Record<string, string>,
): { config: T; plaintextFound: boolean } {
  const copy = structuredClone(config);
  let plaintextFound = false;
  for (const path of Object.keys(SEALED_CONFIG_PATHS)) {
    const parent = parentOf(copy, path);
    if (!parent) continue;
    const onDisk = parent[leafOf(path)];
    if (typeof onDisk === "string" && onDisk.trim()) {
      // An earlier version (or a hand edit) left it in plain text: it wins, and is sealed.
      plaintextFound = true;
      continue;
    }
    const value = sealed[path];
    if (value) parent[leafOf(path)] = value;
  }
  return { config: copy, plaintextFound };
}
