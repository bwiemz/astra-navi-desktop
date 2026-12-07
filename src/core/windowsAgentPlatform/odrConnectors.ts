/**
 * Microsoft Windows On-Device Registry (ODR) built-in Agent Connectors discovery,
 * MCP10 / ExclusionPolicy / Hands-Off gating, and structured-route mapping.
 *
 * Security invariants:
 * - Default-off & explicit per-connector approval: discovered connectors NEVER connect or
 *   expose tools until `windowsAgentPlatform.enabled`, `useBuiltinConnectors`, AND the
 *   connector ID is in `approvedConnectorIds`.
 * - Every approved ODR connector connects through Astra's real `McpHub` (`src/core/mcpClient.ts`),
 *   so it inherits MCP03 SHA-256 tool-lockfile pinning, linear `$ref` schema normalization
 *   (`<= 12 KB`), `mcp:<serverId>.<toolName>` single-dot naming, `ExclusionPolicy`, `Hands-Off`,
 *   untusted `outsideText` tainting, and the OWASP MCP10 `ToolSequenceGuard` dual-gate.
 * - Approved ODR connectors force `readOnlyAutoAllow: false` and `alwaysOffer: false` by default
 *   so mutating operations always ask the user.
 */

import { basename } from "node:path";
import {
  DEFAULT_ODR_OUTBOUND_SERVER_ID,
  type OdrConnectorKind,
  type OdrDiscoveredConnector,
} from "../../shared/windowsAgentPlatform.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import {
  McpServerConfigSchema,
  sanitizeMcpMetadataText,
  type McpHub,
  type McpServerConfig,
} from "../mcpClient.ts";
import type { PolicyContext } from "../permissions.ts";
import { isPrivatePath, isSensitivePath } from "../riskRules.ts";
import { isNetworkPath } from "../pathIdentity.ts";

const MAX_ODR_LIST_JSON_BYTES = 2 * 1024 * 1024;
const MAX_ODR_SERVERS = 64;
const MAX_JSON_DEPTH = 24;

export interface ParsedOdrServerRecord {
  id: string;
  rawId: string;
  mcpServerId: string;
  name: string;
  description: string;
  version: string;
  kind: OdrConnectorKind;
  packageIdentity: string | null;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  structuredApps: string[];
  targetSummary: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkJsonDepth(value: unknown, depth = 0): boolean {
  if (depth > MAX_JSON_DEPTH) return false;
  if (Array.isArray(value)) {
    return value.every((item) => checkJsonDepth(item, depth + 1));
  }
  if (isPlainRecord(value)) {
    return Object.values(value).every((v) => checkJsonDepth(v, depth + 1));
  }
  return true;
}

/** Converts an arbitrary ODR server identifier into a valid Astra `McpHub` server slug (`win-odr-*`). */
export function toOdrMcpServerId(rawId: string, kind: OdrConnectorKind): string {
  if (kind === "file-explorer") return "win-odr-file-explorer";
  if (kind === "windows-settings") return "win-odr-windows-settings";
  const slug = rawId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 48);
  return `win-odr-${slug || "connector"}`;
}

/**
 * Classifies a Windows ODR server entry into Microsoft's built-in connectors (File Explorer,
 * Windows Settings, other Microsoft built-ins) vs third-party ODR servers, and maps known
 * Windows app names for Tier 2 structured routing in `McpSemanticBridge`.
 */
export function classifyOdrConnector(input: {
  id: string;
  name: string;
  command?: string;
  packageIdentity?: string | null;
}): { kind: OdrConnectorKind; structuredApps: string[] } {
  const idLower = input.id.toLowerCase();
  const nameLower = input.name.toLowerCase();
  const cmdBase = input.command ? basename(input.command.replace(/\\/g, "/")).toLowerCase() : "";
  const pkgLower = (input.packageIdentity ?? "").toLowerCase();

  if (
    idLower.includes("file-explorer") ||
    idLower.includes("fileexplorer") ||
    nameLower.includes("file explorer") ||
    cmdBase === "fileexplorermcp.exe" ||
    cmdBase.includes("fileexplorer")
  ) {
    return {
      kind: "file-explorer",
      structuredApps: ["explorer.exe", "explorer", "File Explorer", "file-explorer"],
    };
  }

  if (
    idLower.includes("windows-settings") ||
    idLower.includes("windowssettings") ||
    idLower === "settings" ||
    nameLower.includes("windows settings") ||
    cmdBase === "settingsmcp.exe" ||
    cmdBase === "windowssettingsmcp.exe" ||
    pkgLower.includes("windows.immersivecontrolpanel")
  ) {
    return {
      kind: "windows-settings",
      structuredApps: [
        "SystemSettings.exe",
        "SystemSettings",
        "Windows Settings",
        "Settings",
        "windows-settings",
      ],
    };
  }

  if (
    pkgLower.startsWith("microsoft.") ||
    pkgLower.startsWith("microsoftwindows.") ||
    idLower.startsWith("com.microsoft.windows.") ||
    idLower.startsWith("windows-")
  ) {
    return { kind: "microsoft-builtin", structuredApps: [] };
  }

  return { kind: "third-party", structuredApps: [] };
}

function summarizeNonSecretTarget(
  transport: "stdio" | "http",
  command: string | undefined,
  url: string | undefined,
): string {
  if (transport === "http" && url) {
    try {
      const parsed = new URL(url);
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
      return "(invalid url)";
    }
  }
  if (command) {
    return basename(command.replace(/\\/g, "/")) || command.slice(0, 64);
  }
  return "(unconfigured)";
}

/**
 * Parses `odr.exe mcp list` / `odr.exe list` JSON output into normalized, metadata-sanitized
 * connector records. Supports both direct `{ servers: [{ id, command, args, ... }] }` and
 * MCPB-wrapped `{ servers: [{ identifier, manifest: { server: { mcp_config } } }] }` schemas.
 */
export function parseOdrServersJson(
  rawJson: string,
  options: { excludeServerIds?: readonly string[] } = {},
): ParsedOdrServerRecord[] {
  const trimmed = rawJson.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > MAX_ODR_LIST_JSON_BYTES) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!checkJsonDepth(parsed)) {
    return [];
  }

  const rawEntries: unknown[] = Array.isArray(parsed)
    ? parsed
    : isPlainRecord(parsed) && Array.isArray(parsed["servers"])
      ? (parsed["servers"] as unknown[])
      : [];

  const excludeSet = new Set(
    [DEFAULT_ODR_OUTBOUND_SERVER_ID, ...(options.excludeServerIds ?? [])].map((id) =>
      id.trim().toLowerCase(),
    ),
  );
  const seenIds = new Set<string>();
  const seenMcpIds = new Set<string>();
  const out: ParsedOdrServerRecord[] = [];

  for (const item of rawEntries) {
    if (out.length >= MAX_ODR_SERVERS) break;
    if (!isPlainRecord(item)) continue;

    const manifest = isPlainRecord(item["manifest"]) ? item["manifest"] : null;
    const manifestServer =
      manifest && isPlainRecord(manifest["server"]) ? manifest["server"] : null;
    const mcpConfig =
      manifestServer && isPlainRecord(manifestServer["mcp_config"])
        ? manifestServer["mcp_config"]
        : isPlainRecord(item["mcp_config"])
          ? item["mcp_config"]
          : null;

    const rawId = [item["id"], item["identifier"], manifest?.["name"], item["name"]]
      .find((v): v is string => typeof v === "string" && v.trim().length > 0)
      ?.trim();
    if (!rawId) continue;

    const normalizedId = rawId.toLowerCase();
    if (excludeSet.has(normalizedId) || seenIds.has(normalizedId)) continue;

    const rawName =
      [item["displayName"], manifest?.["display_name"], item["name"], manifest?.["name"], rawId].find(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      ) ?? rawId;
    const name = sanitizeMcpMetadataText(rawName, 80) || rawId;

    const rawDesc =
      [item["description"], manifest?.["description"]].find(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      ) ?? "";
    const description = rawDesc ? sanitizeMcpMetadataText(rawDesc, 200) : "";

    const rawVersion =
      [item["version"], manifest?.["version"]].find(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      ) ?? "1.0.0";
    const version = sanitizeMcpMetadataText(rawVersion, 40) || "1.0.0";

    const packageIdentity =
      [item["packageIdentity"], item["packageFamilyName"]].find(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      )?.trim() ?? null;

    const command = [mcpConfig?.["command"], manifestServer?.["command"], item["command"]]
      .find((v): v is string => typeof v === "string" && v.trim().length > 0)
      ?.trim();

    const rawArgs = mcpConfig?.["args"] ?? manifestServer?.["args"] ?? item["args"];
    const args = Array.isArray(rawArgs)
      ? rawArgs.filter((a): a is string => typeof a === "string").slice(0, 64)
      : [];

    const rawEnv = mcpConfig?.["env"] ?? item["env"];
    const env: Record<string, string> | undefined = isPlainRecord(rawEnv)
      ? Object.fromEntries(
          Object.entries(rawEnv).filter(
            (pair): pair is [string, string] =>
              typeof pair[0] === "string" && typeof pair[1] === "string",
          ),
        )
      : undefined;

    const url = [item["url"], item["uri"], manifestServer?.["url"]]
      .find((v): v is string => typeof v === "string" && v.trim().length > 0)
      ?.trim();

    const transportObj = isPlainRecord(item["transport"]) ? item["transport"] : null;
    const transportRaw =
      typeof item["transport"] === "string"
        ? item["transport"].toLowerCase()
        : typeof transportObj?.["type"] === "string"
          ? transportObj["type"].toLowerCase()
          : "";
    const transport: "stdio" | "http" =
      transportRaw === "http" || transportRaw === "sse" || transportRaw === "streamable-http" || (!command && Boolean(url))
        ? "http"
        : "stdio";

    const { kind, structuredApps } = classifyOdrConnector({
      id: rawId,
      name,
      command,
      packageIdentity,
    });
    let mcpServerId = toOdrMcpServerId(rawId, kind);
    if (seenMcpIds.has(mcpServerId)) {
      let suffix = 2;
      while (seenMcpIds.has(`${mcpServerId.slice(0, 58)}-${suffix}`)) suffix += 1;
      mcpServerId = `${mcpServerId.slice(0, 58)}-${suffix}`;
    }
    seenIds.add(normalizedId);
    seenMcpIds.add(mcpServerId);

    out.push({
      id: normalizedId,
      rawId,
      mcpServerId,
      name,
      description,
      version,
      kind,
      packageIdentity,
      transport,
      ...(command ? { command } : {}),
      ...(args.length > 0 ? { args } : {}),
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
      ...(url ? { url } : {}),
      structuredApps,
      targetSummary: summarizeNonSecretTarget(transport, command, url),
    });
  }

  return out;
}

export interface ConvertOdrConnectorOptions {
  exclusionPolicy?: ExclusionPolicy | null;
  policyContext?: PolicyContext;
  handsOff?: boolean;
}

/**
 * Validates a discovered Windows ODR connector against `Hands-Off`, `ExclusionPolicy`, sensitive/
 * network path checks, and `McpServerConfigSchema`, producing a fail-closed `McpServerConfig`
 * (with `readOnlyAutoAllow: false` and `alwaysOffer: false`) ready for `McpHub`.
 */
export function odrConnectorToMcpServerConfig(
  record: ParsedOdrServerRecord,
  options: ConvertOdrConnectorOptions = {},
): { ok: true; config: McpServerConfig } | { ok: false; reason: string } {
  if (options.handsOff === true) {
    return { ok: false, reason: "Blocked by Hands-Off mode." };
  }

  const exclusion = options.exclusionPolicy ?? null;
  if (exclusion) {
    const appChecks = [record.name, record.id, ...record.structuredApps];
    for (const app of appChecks) {
      if (exclusion.isExcluded({ app })) {
        return { ok: false, reason: `Blocked by ExclusionPolicy (app "${app}").` };
      }
    }
    if (record.command && exclusion.isExcluded({ path: record.command })) {
      return { ok: false, reason: "Blocked by ExclusionPolicy (executable path)." };
    }
    if (record.url && exclusion.isExcluded({ url: record.url })) {
      return { ok: false, reason: "Blocked by ExclusionPolicy (URL)." };
    }
  }

  if (record.transport === "stdio") {
    if (!record.command) {
      return { ok: false, reason: "ODR stdio connector has no executable command." };
    }
    if (isNetworkPath(record.command, "win32")) {
      return { ok: false, reason: "Refused UNC/network executable path in ODR connector." };
    }
    if (
      isSensitivePath(record.command) ||
      (options.policyContext && isPrivatePath(record.command, options.policyContext))
    ) {
      return { ok: false, reason: "Refused sensitive/private executable path in ODR connector." };
    }
  }

  const candidate =
    record.transport === "stdio"
      ? {
          id: record.mcpServerId,
          name: `Windows ODR: ${record.name}`.slice(0, 80),
          transport: "stdio" as const,
          enabled: true,
          command: record.command,
          ...(record.args && record.args.length > 0 ? { args: record.args } : {}),
          ...(record.env && Object.keys(record.env).length > 0 ? { env: record.env } : {}),
          // Always fail-closed: user approval & MCP10 dual-gate remain enforced on every call.
          readOnlyAutoAllow: false,
          alwaysOffer: false,
        }
      : {
          id: record.mcpServerId,
          name: `Windows ODR: ${record.name}`.slice(0, 80),
          transport: "http" as const,
          enabled: true,
          url: record.url,
          readOnlyAutoAllow: false,
          alwaysOffer: false,
        };

  const parsed = McpServerConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      reason: first?.message ?? "ODR connector failed MCP security validation.",
    };
  }
  return { ok: true, config: parsed.data };
}

/**
 * Builds the renderer-safe view of discovered ODR connectors combined with approval & live
 * `McpHub` connection state (zero secrets/env/header values exposed).
 */
export function buildOdrConnectorViews(
  records: readonly ParsedOdrServerRecord[],
  options: {
    approvedConnectorIds: readonly string[];
    hub?: McpHub | null;
    exclusionPolicy?: ExclusionPolicy | null;
    policyContext?: PolicyContext;
    handsOff?: boolean;
  },
): OdrDiscoveredConnector[] {
  const approvedSet = new Set(options.approvedConnectorIds.map((id) => id.trim().toLowerCase()));
  return records.map((rec) => {
    const approved = approvedSet.has(rec.id) || approvedSet.has(rec.mcpServerId);
    const check = odrConnectorToMcpServerConfig(rec, {
      exclusionPolicy: options.exclusionPolicy,
      policyContext: options.policyContext,
      handsOff: options.handsOff,
    });
    const hubStatus = options.hub?.statusFor(rec.mcpServerId);
    const connected = approved && check.ok && hubStatus?.connected === true;
    const toolCount = connected ? (hubStatus?.tools.length ?? 0) : 0;
    const blockedReason = !check.ok
      ? check.reason
      : approved && hubStatus?.error
        ? hubStatus.error
        : null;

    return {
      id: rec.id,
      rawId: rec.rawId,
      mcpServerId: rec.mcpServerId,
      name: rec.name,
      description: rec.description,
      version: rec.version,
      kind: rec.kind,
      packageIdentity: rec.packageIdentity,
      transport: rec.transport,
      targetSummary: rec.targetSummary,
      approved,
      connected,
      toolCount,
      structuredApps: [...rec.structuredApps],
      blockedReason,
    };
  });
}

/**
 * Builds a lowercase app-alias -> `mcpServerId` map for approved, connected Windows ODR
 * connectors so `McpSemanticBridge` routes File Explorer and Windows Settings through
 * structured MCP connectors before falling back to brittle GUI scraping.
 */
export function buildOdrStructuredAppAliases(
  connectors: readonly OdrDiscoveredConnector[],
  options: { preferStructuredRoute: boolean; handsOff?: boolean },
): Record<string, string> {
  if (!options.preferStructuredRoute || options.handsOff === true) {
    return {};
  }
  const aliases: Record<string, string> = {};
  for (const conn of connectors) {
    if (!conn.approved || !conn.connected || conn.blockedReason) continue;
    for (const appAlias of conn.structuredApps) {
      const key = appAlias.trim().toLowerCase();
      if (key) aliases[key] = conn.mcpServerId;
    }
  }
  return aliases;
}
