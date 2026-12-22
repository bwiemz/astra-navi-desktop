import { isIP } from "node:net";
import { isStrictTailscaleIp } from "../tailscaleMesh.ts";
import { isPrivateLanHost } from "../workerMesh.ts";

export const AAIF_AGENT_CARD_PATH = "/.well-known/aaif-agent.json" as const;
export const AAIF_FLEET_EXECUTE_PATH = "/a2a/fleet/execute" as const;
export const MAX_FLEET_CARD_SKEW_MS = 120_000;
export const MAX_FLEET_ENVELOPE_SKEW_MS = 120_000;
export const MAX_FLEET_PAYLOAD_BYTES = 128 * 1024;
export const DEFAULT_FLEET_STEP_TIMEOUT_MS = 15_000;

export const NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SKILL_ID_RE = /^[a-z0-9][a-z0-9._:-]{1,63}$/;
export const MCP_TOOL_RE = /^mcp:[a-z0-9][a-z0-9._-]{0,63}\.[a-z0-9][a-z0-9._-]{0,63}$/i;

export const CLOUD_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "169.254.169.253",
  "metadata.google.internal",
  "metadata.goog",
]);

export const FORBIDDEN_ISOLATION_KEYS = new Set([
  "ownervault",
  "vault",
  "vaultitems",
  "vaultsecrets",
  "conversationhistory",
  "rawconversation",
  "rawchat",
  "chathistory",
  "memories",
  "memorydump",
  "privatememory",
  "privatememories",
  "credentials",
  "credential",
  "secrets",
  "secret",
  "apikey",
  "apikeys",
  "authtoken",
  "privatekey",
  "sshprivatekey",
  "password",
  "passwords",
  "passwd",
  "sessiontoken",
  "accesstoken",
  "refreshtoken",
  "cookies",
  "screencapture",
  "notifications",
  "tainted",
]);

export function normalizeKey(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function stripTrailingDotsLinear(host: string): string {
  let end = host.length;
  while (end > 0 && host.charCodeAt(end - 1) === 46) {
    end -= 1;
  }
  return end === host.length ? host : host.slice(0, end);
}

export function stripTrailingSlashesLinear(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === raw.length ? raw : raw.slice(0, end);
}

export function normalizeHostName(raw: string): string {
  const unbracketed = raw.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  return stripTrailingDotsLinear(unbracketed);
}

export function isTailscaleDnsName(host: string): boolean {
  return (
    host.endsWith(".ts.net") &&
    host.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)
  );
}

export function isAllowedRemoteSocketAddress(rawIp: string | undefined): boolean {
  if (!rawIp) return false;
  const cleaned = rawIp.trim().replace(/^::ffff:/i, "").replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!cleaned || CLOUD_METADATA_HOSTS.has(cleaned) || cleaned.startsWith("169.254.")) return false;
  if (cleaned === "0.0.0.0" || cleaned === "::") return false;
  if (isIP(cleaned) === 0) return false;
  return isPrivateLanHost(cleaned) || isStrictTailscaleIp(cleaned);
}
