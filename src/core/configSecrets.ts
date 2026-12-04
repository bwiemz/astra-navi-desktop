import { existsSync } from "node:fs";
import { join } from "node:path";
import type { EncryptedStore } from "./encryptedStore.ts";

/**
 * Where a ConfigStore keeps the settings that are secrets, instead of config.json.
 * Values are keyed by their path in the config ("listeners.localApi.bearerToken"); see
 * `secretPaths` for how the paths of MCP servers and plugin connections are written.
 */
export interface ConfigSecretVault {
  read(): Record<string, string>;
  write(values: Record<string, string>): void;
}

/**
 * How a secret is written to config.json in its place: `"string"` as `""`, `"nullable"` as
 * `null`, and `"optional"` left out.
 */
export type SecretKind = "string" | "nullable" | "optional";

/**
 * Config settings that are secrets at a fixed place: model-provider and search API keys,
 * listener tokens and a user-supplied A2A TLS key. Besides these, every value of an MCP
 * server's `env` and `headers` and every text setting of a plugin connection is sealed (see
 * `secretPaths`): they are where users put tokens and passwords.
 */
export const SEALED_CONFIG_PATHS: Readonly<Record<string, SecretKind>> = {
  "inference.apiKey": "string",
  "search.braveApiKey": "nullable",
  "providers.openai.apiKey": "string",
  "providers.anthropic.apiKey": "string",
  "providers.gemini.apiKey": "string",
  "listeners.localApi.bearerToken": "string",
  "listeners.mcpServer.bearerToken": "string",
  "listeners.a2a.bearerToken": "string",
  "listeners.a2a.keyPem": "optional",
  "listeners.wyoming.authToken": "string",
};

/** Sealed with the daemon's EncryptedStore; top-level so key rotation re-seals it. */
export const CONFIG_SECRETS_FILE = "config-secrets.enc";

const MCP_SECRET_MAPS = ["env", "headers"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A path is its segments joined by dots. A dot, a percent sign or a leading `@` inside a
 * segment (an env name, a header, a plugin id) is percent-escaped, so it stays one segment.
 * In an MCP server's path the third segment is `@<id>`: the server in the list with that id.
 */
function escapeSegment(segment: string): string {
  return segment.replace(/[%.]|^@/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function unescapeSegment(segment: string): string {
  return segment.replace(/%(25|2E|40)/gi, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function mcpSecretPath(serverId: string, mapName: string, key: string): string {
  return `mcp.servers.@${escapeSegment(serverId)}.${mapName}.${escapeSegment(key)}`;
}

function pluginSecretPath(pluginId: string, key: string): string {
  return ["wave2", "pluginConnections", pluginId, "settings", key].map(escapeSegment).join(".");
}

function splitPath(path: string): string[] {
  return path
    .split(".")
    .map((segment, index, all) =>
      index === 2 && all[0] === "mcp" && segment.startsWith("@")
        ? `@${unescapeSegment(segment.slice(1))}`
        : unescapeSegment(segment),
    );
}

/** Whether a stored path names a place where a secret may be kept. */
function isSealedConfigPath(path: string): boolean {
  if (path in SEALED_CONFIG_PATHS) return true;
  const [top, list, owner, map, key, ...rest] = splitPath(path);
  if (key === undefined || rest.length > 0) return false;
  if (top === "mcp" && list === "servers") {
    return owner?.startsWith("@") === true && (map === "env" || map === "headers");
  }
  return top === "wave2" && list === "pluginConnections" && map === "settings";
}

/**
 * Every place in `config` that holds, or may hold, a secret: the fixed ones, then one for each
 * value of an MCP server's `env` and `headers`, and each text setting of a plugin connection.
 */
function secretPaths(config: Record<string, unknown>): [string, SecretKind][] {
  const out: [string, SecretKind][] = Object.entries(SEALED_CONFIG_PATHS);
  const mcp = config["mcp"];
  const servers = isRecord(mcp) ? mcp["servers"] : undefined;
  if (Array.isArray(servers)) {
    for (const server of servers) {
      if (!isRecord(server) || typeof server["id"] !== "string") continue;
      for (const mapName of MCP_SECRET_MAPS) {
        const map = server[mapName];
        if (!isRecord(map)) continue;
        for (const [key, value] of Object.entries(map)) {
          if (typeof value === "string") {
            out.push([mcpSecretPath(server["id"], mapName, key), "string"]);
          }
        }
      }
    }
  }
  const wave2 = config["wave2"];
  const connections = isRecord(wave2) ? wave2["pluginConnections"] : undefined;
  if (isRecord(connections)) {
    for (const [pluginId, connection] of Object.entries(connections)) {
      const settings = isRecord(connection) ? connection["settings"] : undefined;
      if (!isRecord(settings)) continue;
      for (const [key, value] of Object.entries(settings)) {
        if (typeof value === "string") out.push([pluginSecretPath(pluginId, key), "string"]);
      }
    }
  }
  return out;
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
      if (isSealedConfigPath(path) && typeof value === "string" && value) out[path] = value;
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
  let node: unknown = root;
  for (const part of splitPath(path).slice(0, -1)) {
    if (Array.isArray(node) && part.startsWith("@")) {
      const id = part.slice(1);
      node = node.find((entry) => isRecord(entry) && entry["id"] === id);
      continue;
    }
    if (!isRecord(node)) return null;
    node = node[part];
  }
  return isRecord(node) ? node : null;
}

function leafOf(path: string): string {
  return splitPath(path).at(-1) ?? path;
}

/** Reads the secret values present in a config object, by path. */
export function collectConfigSecrets(config: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path] of secretPaths(config)) {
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
  for (const [path, kind] of secretPaths(copy)) {
    const parent = parentOf(copy, path);
    if (!parent) continue;
    const leaf = leafOf(path);
    const kept = keepAsOnDisk[path];
    if (kept !== undefined && parent[leaf] === kept) continue;
    // An optional key set to undefined is left out of the JSON entirely.
    if (kind === "optional") parent[leaf] = undefined;
    else if (typeof parent[leaf] === "string") parent[leaf] = kind === "nullable" ? null : "";
  }
  return copy;
}

/**
 * Puts sealed values back where config.json has none, and reports which it filled. The secret
 * of an MCP server or plugin goes back only to a server and a name config.json still has.
 */
export function mergeConfigSecrets<T extends Record<string, unknown>>(
  config: T,
  sealed: Record<string, string>,
): { config: T; plaintextFound: boolean } {
  const copy = structuredClone(config);
  let plaintextFound = false;
  for (const [path] of secretPaths(copy)) {
    const parent = parentOf(copy, path);
    if (!parent) continue;
    const leaf = leafOf(path);
    const onDisk = parent[leaf];
    if (typeof onDisk === "string" && onDisk.trim()) {
      // An earlier version (or a hand edit) left it in plain text: it wins, and is sealed.
      plaintextFound = true;
      continue;
    }
    const value = sealed[path];
    if (value) parent[leaf] = value;
  }
  return { config: copy, plaintextFound };
}
