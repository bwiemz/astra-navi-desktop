import { dirname } from "node:path";
import type { z } from "zod";
import { MAX_MCP_SERVERS, McpServerConfigSchema, type McpServerConfig } from "../mcpClient.ts";
import { CONFIG_SEALED_FILE } from "../sealedConfig.ts";

/** Shown in Settings when a setting is changed while her data is locked. */
export const SETTINGS_LOCKED_NOTHING_SAVED = `Her settings are kept sealed in ${CONFIG_SEALED_FILE}, and her data is locked, so they could not be opened. What is shown are the built-in defaults; saving them would replace her settings. Nothing was saved. Unlock or recover her data, then change it again.`;

/** Why a plain settings file is neither read nor written beside sealed settings. */
export function sealedBesideMessage(file: string): string {
  return `The settings in ${dirname(file)} are sealed (${CONFIG_SEALED_FILE}). This tool keeps plain files and cannot open them: reading would show the built-in defaults, and saving would replace her settings at the next start. Nothing was read or saved. Use "astra config show" and "astra config set", or point ASTRA_NAVI_DATA_DIR at a folder of this tool's own.`;
}

/** Which settings failed, by name only: what a log may say of a file that is the owner's. */
export function issuePaths(error: z.ZodError): string {
  const paths = [
    ...new Set(error.issues.map((issue) => issue.path.join(".") || "(the whole file)")),
  ];
  return `not valid at ${paths.slice(0, 8).join(", ")}${paths.length > 8 ? ", ..." : ""}`;
}

/**
 * Which settings failed and why, in the schema's words. Those name types and limits, and at
 * most a listener's host; it is shown to the owner and sealed with the file, never logged.
 */
export function issueText(error: z.ZodError): string {
  return error.issues
    .slice(0, 8)
    .map((issue) => `${issue.path.join(".") || "(the whole file)"}: ${issue.message}`)
    .join("; ");
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** How many entries of the lists in `given` are missing from `kept`, the same value once checked. */
export function droppedEntries(given: unknown, kept: unknown): number {
  if (Array.isArray(given)) {
    if (!Array.isArray(kept)) return 0;
    return (
      Math.max(0, given.length - kept.length) +
      given.reduce<number>((sum, entry, index) => sum + droppedEntries(entry, kept[index]), 0)
    );
  }
  if (isPlainObject(given) && isPlainObject(kept)) {
    return Object.entries(given).reduce(
      (sum, [key, entry]) => sum + droppedEntries(entry, kept[key]),
      0,
    );
  }
  return 0;
}

/**
 * MCP server entries as the hub takes them (`McpServerConfigSchema`, at most
 * `MAX_MCP_SERVERS`, ids unique), or why they will not do.
 */
export function checkMcpServers(
  given: unknown,
): { ok: true; servers: McpServerConfig[] } | { ok: false; why: string } {
  if (!Array.isArray(given)) return { ok: false, why: "MCP servers must be a list." };
  if (given.length > MAX_MCP_SERVERS) {
    return { ok: false, why: `At most ${MAX_MCP_SERVERS} MCP servers may be configured.` };
  }
  const servers: McpServerConfig[] = [];
  const ids = new Set<string>();
  for (const [index, entry] of given.entries()) {
    const parsed = McpServerConfigSchema.safeParse(entry);
    if (!parsed.success) {
      const given = (entry as { id?: unknown } | null)?.id;
      const id = typeof given === "string" ? `"${given}"` : `#${index + 1}`;
      return {
        ok: false,
        why: `MCP server ${id} is not valid: ${parsed.error.issues[0]?.message ?? "unknown problem"}`,
      };
    }
    if (ids.has(parsed.data.id)) {
      return { ok: false, why: `Two MCP servers share the id "${parsed.data.id}".` };
    }
    ids.add(parsed.data.id);
    servers.push(parsed.data);
  }
  return { ok: true, servers };
}

/** Said when a config path or call tries to change the words she knows. */
export const VOCABULARY_SETTINGS_ONLY = "The words she knows are changed only from Settings.";
