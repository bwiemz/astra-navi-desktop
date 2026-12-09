import { existsSync } from "node:fs";
import { join } from "node:path";
import { AMBIENT_HA_SECRET_KEY } from "./ambientPresence.ts";
import type { EncryptedStore } from "./encryptedStore.ts";

/**
 * Which of her settings are secrets, by their path in the config
 * ("listeners.localApi.bearerToken"); see `secretPaths` for how the paths of MCP servers and
 * plugin connections are written. The whole config is sealed now (`sealedConfig.ts`), so this
 * no longer decides what is kept from disk. It decides what `astra config show` hides, and it
 * reads the tokens an older version sealed apart from config.json (`config-secrets.enc`).
 */

/**
 * How an older version wrote a secret to config.json in its place: `"string"` as `""`,
 * `"nullable"` as `null`, and `"optional"` left out.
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
  "tacticalOfficer.valveGsi.authToken": "string",
  "routing.cascadeTarget.apiKey": "optional",
  "routing.gameModeLanFailover.apiKey": "string",
  "routing.gameModeLanFailover.clientKeyPem": "optional",
  "voice.expressiveGpuTts.authToken": "string",
  "liveConnectors.email.password": "string",
  "liveConnectors.email.bearerToken": "string",
  "liveConnectors.caldav.password": "string",
  "liveConnectors.caldav.bearerToken": "string",
  "liveConnectors.github.token": "string",
  [AMBIENT_HA_SECRET_KEY]: "string",
};

/**
 * Where an older version sealed the tokens it blanked from config.json. Read once, when the
 * settings are moved into `config.enc`, then removed.
 */
export const CONFIG_SECRETS_FILE = "config-secrets.enc";

/** What `astra config show` prints in place of a secret that is set. */
export const MASKED_SECRET = "********";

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

function rpcTunnelSecretPath(selector: string): string {
  return `inference.managedLlamaServer.rpcTunnels.${selector}.clientKeyPem`;
}

function splitPath(path: string): string[] {
  return path
    .split(".")
    .map((segment, index, all) =>
      (index === 2 && all[0] === "mcp" && segment.startsWith("@")) ||
      (index === 3 &&
        all[0] === "inference" &&
        all[1] === "managedLlamaServer" &&
        all[2] === "rpcTunnels" &&
        segment.startsWith("@"))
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
  if (top === "inference" && list === "managedLlamaServer" && owner === "rpcTunnels") {
    return (
      (map?.startsWith("@") === true || /^#\d+$/.test(map ?? "")) &&
      key === "clientKeyPem"
    );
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
  const inference = config["inference"];
  const managedLlama = isRecord(inference) ? inference["managedLlamaServer"] : undefined;
  const rpcTunnels = isRecord(managedLlama) ? managedLlama["rpcTunnels"] : undefined;
  if (Array.isArray(rpcTunnels)) {
    const seenIds = new Set<string>();
    for (let index = 0; index < rpcTunnels.length; index += 1) {
      const tunnel = rpcTunnels[index];
      if (!isRecord(tunnel)) continue;
      const rawId = tunnel["id"];
      const hasUniqueId = typeof rawId === "string" && rawId.length > 0 && !seenIds.has(rawId);
      if (hasUniqueId) seenIds.add(rawId);
      const selector = hasUniqueId ? `@${escapeSegment(rawId)}` : `#${index}`;
      if (typeof tunnel["clientKeyPem"] === "string" || tunnel["mode"] === "mtls") {
        out.push([rpcTunnelSecretPath(selector), "optional"]);
      }
    }
  }
  return out;
}

/** Reads the tokens an older version kept in `config-secrets.enc`. Nothing writes that file now. */
export class SealedConfigSecrets {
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
}

function parentOf(root: Record<string, unknown>, path: string): Record<string, unknown> | null {
  let node: unknown = root;
  for (const part of splitPath(path).slice(0, -1)) {
    if (Array.isArray(node) && part.startsWith("@")) {
      const id = part.slice(1);
      node = node.find((entry) => isRecord(entry) && entry["id"] === id);
      continue;
    }
    if (Array.isArray(node) && /^#\d+$/.test(part)) {
      const idx = Number.parseInt(part.slice(1), 10);
      node = idx >= 0 && idx < node.length ? node[idx] : undefined;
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

/** A setting or flag whose name says it holds a secret ("api-key", "TOKEN", "pin"). */
const SECRET_NAME = /token|secret|passw|passphrase|credential|api[-_]?key|auth|\bpin\b/i;
/** The user and password of a URL ("https://user:pass@host"), up to the `@`. */
const URL_USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#@\s]+@/i;
/** A query value whose name says it holds a secret ("?api_key=..."). */
const URL_SECRET_QUERY = /([?&][^=&#]*(?:token|secret|passw|key|auth|sig)[^=&#]*=)[^&#]+/gi;

/** A text with a URL's user and password, and its secret-named query values, hidden. */
export function maskUrlCredentials(text: string): string {
  if (!text.includes("://")) return text;
  return text
    .replace(URL_USERINFO, (_match, scheme: string) => `${scheme}${MASKED_SECRET}@`)
    .replace(URL_SECRET_QUERY, (_match, name: string) => `${name}${MASKED_SECRET}`);
}

/** A server's command line with what follows a secret-named flag hidden ("--token x"). */
function maskSecretArgs(args: readonly unknown[]): unknown[] {
  const out: unknown[] = [];
  let hideNext = false;
  for (const arg of args) {
    if (typeof arg !== "string") {
      out.push(arg);
      hideNext = false;
      continue;
    }
    if (hideNext) {
      out.push(MASKED_SECRET);
      hideNext = false;
      continue;
    }
    const equals = arg.indexOf("=");
    if (arg.startsWith("-") && equals > 0 && SECRET_NAME.test(arg.slice(0, equals))) {
      out.push(`${arg.slice(0, equals + 1)}${MASKED_SECRET}`);
    } else {
      out.push(arg);
      hideNext = arg.startsWith("-") && equals < 0 && SECRET_NAME.test(arg);
    }
  }
  return out;
}

/**
 * Restores masked secrets inside an MCP server's `args` array strictly by matching the same
 * secret flag name (`--flag=********` or `--flag` followed by `********`) or exact masked URL
 * within the same server's existing `args` — never by raw positional index, so adding,
 * removing, or reordering flags can never bleed a secret into an unrelated argument.
 */
export function restoreMaskedSecretArgs(
  incomingArgs: readonly unknown[],
  existingArgs: readonly unknown[],
): unknown[] {
  const inlineByFlag = new Map<string, string[]>();
  const nextValByFlag = new Map<string, string[]>();
  const urlByMasked = new Map<string, string[]>();

  let prevSecretFlag: string | null = null;
  for (const existing of existingArgs) {
    if (typeof existing !== "string") {
      prevSecretFlag = null;
      continue;
    }
    if (prevSecretFlag !== null) {
      const bucket = nextValByFlag.get(prevSecretFlag) ?? [];
      bucket.push(existing);
      nextValByFlag.set(prevSecretFlag, bucket);
      prevSecretFlag = null;
    } else {
      const eq = existing.indexOf("=");
      if (existing.startsWith("-") && eq > 0 && SECRET_NAME.test(existing.slice(0, eq))) {
        const prefix = existing.slice(0, eq + 1);
        const bucket = inlineByFlag.get(prefix) ?? [];
        bucket.push(existing);
        inlineByFlag.set(prefix, bucket);
      } else if (existing.startsWith("-") && eq < 0 && SECRET_NAME.test(existing)) {
        prevSecretFlag = existing;
      }
    }
    if (existing.includes("://")) {
      const masked = maskUrlCredentials(existing);
      if (masked !== existing) {
        const bucket = urlByMasked.get(masked) ?? [];
        bucket.push(existing);
        urlByMasked.set(masked, bucket);
      }
    }
  }

  const inlineUsed = new Map<string, number>();
  const nextValUsed = new Map<string, number>();
  const urlUsed = new Map<string, number>();
  const out: unknown[] = [];
  let expectingFlag: string | null = null;

  for (const arg of incomingArgs) {
    if (typeof arg !== "string") {
      out.push(arg);
      expectingFlag = null;
      continue;
    }
    if (expectingFlag !== null) {
      const flag = expectingFlag;
      expectingFlag = null;
      const list = nextValByFlag.get(flag);
      const idx = nextValUsed.get(flag) ?? 0;
      nextValUsed.set(flag, idx + 1);
      if (arg === MASKED_SECRET) {
        out.push(list && idx < list.length ? list[idx] : arg);
        continue;
      }
      if (arg.includes(MASKED_SECRET) && arg.includes("://")) {
        const urls = urlByMasked.get(arg);
        const uIdx = urlUsed.get(arg) ?? 0;
        if (urls && uIdx < urls.length) {
          urlUsed.set(arg, uIdx + 1);
          out.push(urls[uIdx]);
          continue;
        }
      }
      out.push(arg);
      continue;
    }

    const eq = arg.indexOf("=");
    if (arg.startsWith("-") && eq > 0 && SECRET_NAME.test(arg.slice(0, eq))) {
      const prefix = arg.slice(0, eq + 1);
      const list = inlineByFlag.get(prefix);
      const idx = inlineUsed.get(prefix) ?? 0;
      inlineUsed.set(prefix, idx + 1);
      if (arg.slice(eq + 1) === MASKED_SECRET) {
        out.push(list && idx < list.length ? list[idx] : arg);
      } else {
        out.push(arg);
      }
      continue;
    }
    if (arg.startsWith("-") && eq < 0 && SECRET_NAME.test(arg)) {
      expectingFlag = arg;
      out.push(arg);
      continue;
    }
    if (arg.includes(MASKED_SECRET) && arg.includes("://")) {
      const urls = urlByMasked.get(arg);
      const uIdx = urlUsed.get(arg) ?? 0;
      if (urls && uIdx < urls.length) {
        urlUsed.set(arg, uIdx + 1);
        out.push(urls[uIdx]);
        continue;
      }
    }
    out.push(arg);
  }
  return out;
}

/** Every text in `node`, in place, with a URL's credentials hidden. */
function maskUrlsIn(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach((entry, index) => {
      if (typeof entry === "string") node[index] = maskUrlCredentials(entry);
      else maskUrlsIn(entry);
    });
  } else if (isRecord(node)) {
    for (const [key, entry] of Object.entries(node)) {
      if (typeof entry === "string") node[key] = maskUrlCredentials(entry);
      else maskUrlsIn(entry);
    }
  }
}

/**
 * A deep copy of the config with every secret that is set replaced by `MASKED_SECRET`: the
 * fixed ones, each value of an MCP server's `env` and `headers`, and each text (or list of
 * texts) a plugin was connected with. Also hidden, since people write secrets there: what
 * follows a secret-named flag in an MCP server's `args`, a plugin's number under a
 * secret-like name (a PIN), and the user, password and secret-named query values of any
 * URL. For showing the settings, never for saving them.
 */
export function maskConfigSecrets<T extends Record<string, unknown>>(config: T): T {
  const copy = structuredClone(config);
  for (const [path] of secretPaths(copy)) {
    const parent = parentOf(copy, path);
    if (!parent) continue;
    const leaf = leafOf(path);
    const value = parent[leaf];
    if (typeof value === "string" && value !== "") parent[leaf] = MASKED_SECRET;
  }
  const wave2 = copy["wave2"];
  const connections = isRecord(wave2) ? wave2["pluginConnections"] : undefined;
  if (isRecord(connections)) {
    for (const connection of Object.values(connections)) {
      const settings = isRecord(connection) ? connection["settings"] : undefined;
      if (!isRecord(settings)) continue;
      for (const [key, value] of Object.entries(settings)) {
        if (Array.isArray(value)) settings[key] = value.map(() => MASKED_SECRET);
        else if (typeof value === "number" && SECRET_NAME.test(key)) settings[key] = MASKED_SECRET;
      }
    }
  }
  const mcp = copy["mcp"];
  const servers = isRecord(mcp) ? mcp["servers"] : undefined;
  if (Array.isArray(servers)) {
    for (const server of servers) {
      if (isRecord(server) && Array.isArray(server["args"])) {
        server["args"] = maskSecretArgs(server["args"]);
      }
    }
  }
  maskUrlsIn(copy);
  return copy;
}

/**
 * Puts sealed values back where the config has none, and reports whether it held any in
 * plain text. The secret of an MCP server or plugin goes back only to a server and a name
 * the config still has.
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
