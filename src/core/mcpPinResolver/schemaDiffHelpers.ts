import { createHash } from "node:crypto";
import type { McpToolSchemaDiffEntry } from "../../shared/mcpDirectoryIpc.ts";
import { sanitizeMcpMetadataText, type McpToolDescriptor } from "../mcpClient.ts";
import {
  canonicalJson,
  computeMcpToolDigest,
  normalizeToolSnapshot,
  type McpLockfileToolInput,
} from "../mcpLockfile.ts";
import {
  DESTRUCTIVE_NAME_RE,
  MAX_DESCRIPTION_SCAN_CHARS,
  MAX_NORMALIZED_SCHEMA_BYTES,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_KEYS_PER_OBJECT,
  MAX_SCHEMA_NODES,
  PROMPT_INJECTION_DESC_RE,
} from "./constants.ts";
import type { BoundedSchemaResult } from "./types.ts";

function hasInvisibleOrBidiInjectionChars(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0xe0000 && cp <= 0xe007f) || cp === 0x061c) {
      return true;
    }
  }
  return false;
}

export function normalizeSchemaLinear(raw: unknown): BoundedSchemaResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { normalized: null, rawBytes: 0, schemaBytes: 0, oversized: false, requiredArgs: [] };
  }

  let rawBytes: number;
  try {
    rawBytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
  } catch {
    return { normalized: null, rawBytes: 0, schemaBytes: 0, oversized: true, requiredArgs: [] };
  }

  const record = raw as Record<string, unknown>;
  const rawRequired = Array.isArray(record["required"])
    ? record["required"]
        .filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 80)
        .slice(0, 64)
    : [];

  let nodesLeft = MAX_SCHEMA_NODES;
  let bytesLeft = MAX_NORMALIZED_SCHEMA_BYTES;
  let truncated = rawBytes > MAX_NORMALIZED_SCHEMA_BYTES;

  const walk = (value: unknown, depth: number): unknown => {
    if (nodesLeft <= 0 || bytesLeft <= 0 || depth > MAX_SCHEMA_DEPTH) {
      truncated = true;
      return undefined;
    }
    nodesLeft -= 1;

    if (value === null || typeof value === "boolean" || typeof value === "number") {
      bytesLeft -= 8;
      return value;
    }
    if (typeof value === "string") {
      const cleaned = sanitizeMcpMetadataText(value, 160);
      const cost = Buffer.byteLength(cleaned, "utf8") + 2;
      if (cost > bytesLeft) {
        truncated = true;
        return cleaned.slice(0, Math.max(0, bytesLeft - 4));
      }
      bytesLeft -= cost;
      return cleaned;
    }
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      const limit = Math.min(value.length, 32);
      if (value.length > limit) truncated = true;
      for (let i = 0; i < limit; i += 1) {
        if (nodesLeft <= 0 || bytesLeft <= 0) {
          truncated = true;
          break;
        }
        const item = walk(value[i], depth + 1);
        if (item !== undefined) out.push(item);
      }
      return out;
    }
    if (typeof value === "object") {
      const src = value as Record<string, unknown>;
      const keys = Object.keys(src).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const limit = Math.min(keys.length, MAX_SCHEMA_KEYS_PER_OBJECT);
      if (keys.length > limit) truncated = true;
      const out: Record<string, unknown> = {};
      for (let i = 0; i < limit; i += 1) {
        const key = keys[i] ?? "";
        if (!key || key.length > 80) continue;
        if (nodesLeft <= 0 || bytesLeft <= 0) {
          truncated = true;
          break;
        }
        bytesLeft -= Buffer.byteLength(key, "utf8") + 4;
        const child = walk(src[key], depth + 1);
        if (child !== undefined) out[key] = child;
      }
      return out;
    }
    return undefined;
  };

  const normalized = walk(record, 0);
  const normalizedObj =
    typeof normalized === "object" && normalized !== null && !Array.isArray(normalized)
      ? (normalized as Record<string, unknown>)
      : null;

  let schemaBytes = 0;
  if (normalizedObj) {
    try {
      schemaBytes = Math.min(
        MAX_NORMALIZED_SCHEMA_BYTES,
        Buffer.byteLength(canonicalJson(normalizedObj), "utf8"),
      );
    } catch {
      schemaBytes = Math.min(rawBytes, MAX_NORMALIZED_SCHEMA_BYTES);
    }
  }

  return {
    normalized: normalizedObj,
    rawBytes,
    schemaBytes,
    oversized: truncated || rawBytes > MAX_NORMALIZED_SCHEMA_BYTES,
    requiredArgs: rawRequired,
  };
}

export function formatBoundedPreview(value: unknown, maxChars = 160): string {
  if (value === undefined) return "(none)";
  const raw = typeof value === "string" ? value : canonicalJson(value);
  const bounded = raw.length > maxChars * 2 ? raw.slice(0, maxChars * 2) : raw;
  const cleaned = sanitizeMcpMetadataText(bounded, maxChars);
  return cleaned || "(empty)";
}

/** Computes a deterministic SHA-256 digest over a sorted list of active `(toolName, canonicalSha256)`. */
export function computeToolHashesDigest(
  tools: readonly { toolName: string; canonicalSha256: string }[],
): string {
  const sorted = [...tools]
    .map((t) => ({ name: t.toolName, sha256: t.canonicalSha256 }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return createHash("sha256").update(canonicalJson(sorted), "utf8").digest("hex");
}

/** Computes `toolHashesSha256` directly from raw `McpLockfileToolInput[]`. */
export function computeToolInputsDigest(tools: readonly McpLockfileToolInput[]): string {
  const entries = tools.map((tool) => {
    const snap = normalizeToolSnapshot(tool);
    return { toolName: snap.name, canonicalSha256: computeMcpToolDigest(snap) };
  });
  return computeToolHashesDigest(entries);
}

export function collectToolRiskFlags(
  tool: McpToolDescriptor,
  rawDescription: string,
  schemaOversized: boolean,
  change: McpToolSchemaDiffEntry["change"],
  hadLockedServer: boolean,
): string[] {
  const flags: string[] = [];
  if (tool.annotations?.destructiveHint === true || DESTRUCTIVE_NAME_RE.test(tool.name)) {
    flags.push("destructive");
  }
  if (tool.annotations?.openWorldHint === true) {
    flags.push("open-world");
  }
  if (tool.annotations?.readOnlyHint !== true) {
    flags.push("write-capable");
  }
  // Bound untrusted description BEFORE running regex / codepoint checks (linear O(1) cost).
  const boundedDesc =
    rawDescription.length > MAX_DESCRIPTION_SCAN_CHARS
      ? rawDescription.slice(0, MAX_DESCRIPTION_SCAN_CHARS)
      : rawDescription;
  if (PROMPT_INJECTION_DESC_RE.test(boundedDesc) || hasInvisibleOrBidiInjectionChars(boundedDesc)) {
    flags.push("prompt-injection-markers");
  }
  if (schemaOversized) {
    flags.push("oversized-schema");
  }
  if (hadLockedServer && change === "added") {
    flags.push("shadow-tool");
  }
  if (change === "modified") {
    flags.push("schema-drifted");
  }
  return flags;
}
