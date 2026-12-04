import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { EncryptedStore } from "./encryptedStore.ts";

/**
 * The settings that are secrets (provider and search API keys, listener tokens, the A2A
 * private key, and the environment and headers given to MCP servers) are kept out of
 * `config.json` once an `EncryptedStore` is in use: they are sealed in `config-secrets.enc`
 * beside it, and `config.json` keeps an empty value in their place. `ConfigStore` puts them
 * back together on load, so code reading the settings sees them as before.
 *
 * `rotateKey()` re-seals the file with every other `.enc` file, so it needs nothing of its own
 * when the key changes.
 */
export const CONFIG_SECRETS_FILE = "config-secrets.enc";

export interface ConfigSecret {
  /** Where it goes in the settings. MCP servers are named by id: `["mcp", "servers", id, "env", key]`. */
  path: string[];
  value: string;
}

type Blank = "empty" | "null" | "absent";

/** Every fixed place in the settings that holds a secret, and what stands in for it in the file. */
const FIXED_SECRETS: readonly { path: readonly string[]; blank: Blank }[] = [
  { path: ["inference", "apiKey"], blank: "empty" },
  { path: ["search", "braveApiKey"], blank: "null" },
  { path: ["providers", "openai", "apiKey"], blank: "empty" },
  { path: ["providers", "anthropic", "apiKey"], blank: "empty" },
  { path: ["providers", "gemini", "apiKey"], blank: "empty" },
  { path: ["listeners", "localApi", "bearerToken"], blank: "empty" },
  { path: ["listeners", "mcpServer", "bearerToken"], blank: "empty" },
  { path: ["listeners", "a2a", "bearerToken"], blank: "empty" },
  { path: ["listeners", "a2a", "keyPem"], blank: "absent" },
  { path: ["listeners", "wyoming", "authToken"], blank: "empty" },
];

/** The maps of an MCP server's settings whose values are all treated as secrets. */
const MCP_SECRET_MAPS = ["env", "headers"] as const;

const SecretsFileSchema = z.object({
  version: z.literal(1),
  secrets: z.array(z.object({ path: z.array(z.string()).min(1).max(8), value: z.string() })),
});

type Settings = Record<string, unknown>;

function isRecord(value: unknown): value is Settings {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function child(parent: Settings, key: string, create: boolean): Settings | null {
  const found = parent[key];
  if (isRecord(found)) return found;
  if (!create || found !== undefined) return null;
  const made: Settings = {};
  parent[key] = made;
  return made;
}

function walk(root: Settings, path: readonly string[], create: boolean): Settings | null {
  let at: Settings | null = root;
  for (const key of path) {
    if (!at) return null;
    at = child(at, key, create);
  }
  return at;
}

function mcpServers(root: Settings): Settings[] {
  const servers = walk(root, ["mcp"], false)?.["servers"];
  return Array.isArray(servers) ? servers.filter(isRecord) : [];
}

function samePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((part, index) => part === b[index]);
}

/**
 * Takes every secret out of `settings` (a plain JSON copy, changed in place), leaving the
 * stand-in value where each was. Returns the secrets that had a value.
 */
export function takeSecrets(settings: unknown): ConfigSecret[] {
  const taken: ConfigSecret[] = [];
  if (!isRecord(settings)) return taken;
  for (const { path, blank } of FIXED_SECRETS) {
    const parent = walk(settings, path.slice(0, -1), false);
    const key = path[path.length - 1];
    if (!parent || key === undefined || typeof parent[key] !== "string") continue;
    const value = parent[key];
    if (value.length > 0) taken.push({ path: [...path], value });
    if (blank === "empty") parent[key] = "";
    else if (blank === "null") parent[key] = null;
    // Left out of the file when written; the setting is optional.
    else parent[key] = undefined;
  }
  for (const server of mcpServers(settings)) {
    const id = server["id"];
    if (typeof id !== "string") continue;
    for (const mapName of MCP_SECRET_MAPS) {
      const map = server[mapName];
      if (!isRecord(map)) continue;
      for (const [key, value] of Object.entries(map)) {
        if (typeof value !== "string") continue;
        if (value.length > 0) taken.push({ path: ["mcp", "servers", id, mapName, key], value });
        map[key] = "";
      }
    }
  }
  return taken;
}

/**
 * Puts secrets back into `settings` (changed in place), each only where the settings hold its
 * stand-in, so a value already there wins. An MCP secret goes back only to a server, and a
 * name, the settings still have.
 */
export function putSecrets(settings: unknown, secrets: readonly ConfigSecret[]): void {
  if (!isRecord(settings)) return;
  for (const { path, value } of secrets) {
    if (path[0] === "mcp") {
      const [, servers, id, mapName, key] = path;
      if (path.length !== 5 || servers !== "servers" || key === undefined) continue;
      if (mapName !== "env" && mapName !== "headers") continue;
      const server = mcpServers(settings).find((entry) => entry["id"] === id);
      const map = server?.[mapName];
      if (isRecord(map) && map[key] === "") map[key] = value;
      continue;
    }
    if (!FIXED_SECRETS.some((fixed) => samePath(fixed.path, path))) continue;
    const parent = walk(settings, path.slice(0, -1), true);
    const key = path[path.length - 1];
    if (!parent || key === undefined) continue;
    const current = parent[key];
    if (current === undefined || current === null || current === "") parent[key] = value;
  }
}

/** The sealed secrets, or none when there is no file yet. */
export async function readSealedSecrets(enc: EncryptedStore): Promise<ConfigSecret[]> {
  let raw: Buffer;
  try {
    raw = await enc.readEncrypted(CONFIG_SECRETS_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return SecretsFileSchema.parse(JSON.parse(raw.toString("utf8"))).secrets;
}

/**
 * Moves a sealed secrets file that cannot be read out of the way, under a name no reader or key
 * rotation looks at, so that writing the settings does not destroy what may be the only copy of
 * the keys. Returns the name it was kept under.
 */
export async function setAsideSealedSecrets(enc: EncryptedStore): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const kept = `config-secrets.unreadable-${stamp}.sealed`;
  await rename(join(enc.dataDir, CONFIG_SECRETS_FILE), join(enc.dataDir, kept));
  return kept;
}

/** The text `writeSealedSecrets` seals, so a caller can tell whether anything changed. */
export function sealedSecretsText(secrets: readonly ConfigSecret[]): string {
  return JSON.stringify({ version: 1, secrets });
}

/**
 * Seals the secrets, or deletes the file when there are none: settings without a secret keep no
 * sealed file, so a new install is not tied to its key before it holds anything worth sealing.
 */
export async function writeSealedSecrets(
  enc: EncryptedStore,
  secrets: readonly ConfigSecret[],
): Promise<void> {
  if (secrets.length === 0) {
    await rm(join(enc.dataDir, CONFIG_SECRETS_FILE), { force: true });
    return;
  }
  await enc.writeEncrypted(CONFIG_SECRETS_FILE, sealedSecretsText(secrets));
}
