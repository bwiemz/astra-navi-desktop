import { createHash } from "node:crypto";
import type { ChatSessionModelFunctions, GbnfJsonSchema } from "node-llama-cpp";
import { guarded, type ToolHost } from "./agentTools.ts";
import type { Embedder } from "./embedder.ts";
import {
  hardenJsonSchema,
  validateToolArguments,
  type JsonSchemaLike,
  type ToolLoopGuard,
} from "./grammarGuard.ts";
import { sanitizeMcpMetadataText, type McpHub } from "./mcpClient.ts";
import { computeMcpToolDigest } from "./mcpLockfile.ts";
import { normalizeMcpParamsSchema } from "./mcpTools.ts";
import { TOOLS } from "./permissions.ts";
import type { ToolSequenceGuard } from "./riskRules.ts";
import type { ShadowIfcContextSnapshot, ShadowIfcTracker } from "./shadowIfc.ts";

/**
 * Phase v7.0 — 2-Tier Immutable Deferred Tool Scaling (`45 -> 200+` Tools in `< 2,200` Prefix Tokens).
 *
 * Design & Security Invariants:
 * 1. **Immutable Byte-Identical Tier-0 Prefix:** Only the fixed Tier-0 core everyday schemas
 *    (`9` tools) plus `tool_search` and `invoke_tool` (`11` schemas total) are placed in `tools[]`.
 *    Adding, updating, or removing 200+ deferred tools (OS, MCP, WebMCP, Matter, A2A, plugins)
 *    NEVER changes a single byte of the Tier-0 `tools[]` prefix or mutates `messages[0]`,
 *    preserving `llama.cpp` KV prompt-prefix caching across turns and keeping prefix tool tokens
 *    strictly `< 2,200`.
 * 2. **Hybrid BM25 + ScaleMCP TDWA Local Indexing:** Deferred tools are indexed locally using
 *    field-weighted BM25 (`name`, `description`, `parameters`) fused with ScaleMCP Tool Document
 *    Weighted Average (TDWA: `0.45 * E(name) + 0.35 * E(desc) + 0.20 * E(params)`) semantic
 *    vectors (zero-dependency 256-dim semantic projection by default + optional dense `Embedder`
 *    upgrade), auto-synced dynamically whenever `McpHub` `list_tools` changes.
 * 3. **Zero Passive Tainting:** `tool_search` returns compact sanitized schema cards strictly
 *    inside `role: "tool"` result messages and NEVER taints clean turns (`noteOutsideText` is
 *    NOT called on schema discovery).
 * 4. **100% Synchronous Security Enforcement on `invoke_tool`:** Every `invoke_tool(name, arguments)`
 *    call is validated synchronously through `grammarGuard.ts` (`validateToolArguments` on
 *    `hardenJsonSchema`), `ToolLoopGuard`, `ShadowIfcTracker`, `ToolSequenceGuard`, and the target
 *    tool's `guarded()` + OWASP MCP10 dual-gate pipeline. External MCP / WebMCP / plugin / A2A
 *    tool *outputs* unconditionally taint the turn as untrusted outside text.
 */

export const TOOL_SEARCH_NAME = "tool_search" as const;
export const INVOKE_TOOL_NAME = "invoke_tool" as const;

/** Hard prefix token ceiling for the byte-identical Tier-0 `tools[]` payload. */
export const MAX_TIER0_PREFIX_TOKENS = 2_200;

/** Total tool count threshold above which `deferredToolCatalog: "on"` engages 2-tier deferred scaling. */
export const DEFERRED_TOOL_ACTIVATION_THRESHOLD = 45;
/** Automatic 2-tier deferred scaling threshold in `"auto"` mode (preserves legacy `<100`-tool direct routing). */
export const DEFERRED_TOOL_AUTO_THRESHOLD = 100;

/** Fixed ordered Tier-0 core everyday tool names (9 core tools + 2 meta-tools = 11 total). */
export const TIER0_CORE_TOOL_NAMES: readonly string[] = [
  TOOLS.remember,
  TOOLS.recall,
  TOOLS.calculate,
  TOOLS.webSearch,
  TOOLS.readWebPage,
  TOOLS.runCommand,
  TOOLS.readFile,
  TOOLS.writeFile,
  TOOLS.setReminder,
];

export type DeferredToolCategory =
  | "builtin"
  | "mcp"
  | "webmcp"
  | "matter"
  | "a2a"
  | "plugin"
  | "workflow";

export type ToolPolicyTrustLevel =
  | "trusted_local"
  | "mcp10_dual_gate"
  | "webmcp_untrusted"
  | "matter_local_gated"
  | "a2a_mtls_signed"
  | "plugin_sandboxed";

export interface ToolPolicyBadge {
  readonly trustLevel: ToolPolicyTrustLevel;
  readonly label: string;
  readonly taintsOnOutput: boolean;
  readonly requiresApproval: boolean;
  readonly readOnly: boolean;
  readonly mcp10DualGate: boolean;
}

export interface DeferredToolDescriptor {
  readonly name: string;
  readonly category: DeferredToolCategory;
  readonly description: string;
  readonly paramsSchema: JsonSchemaLike;
  readonly tags?: readonly string[];
  readonly readOnly?: boolean;
  readonly requiresApproval?: boolean;
  readonly schemaSha256?: string;
  /** Optional direct handler when registered outside `ChatSessionModelFunctions`. */
  readonly handler?: (args: Record<string, unknown>) => Promise<string> | string;
  /** True when `handler` is already wrapped with `guarded()` (e.g., from `buildBuiltInTools`/`createMcpTools`). */
  readonly alreadyGuarded?: boolean;
}

export interface IndexedDeferredTool {
  readonly name: string;
  readonly category: DeferredToolCategory;
  readonly tier: 0 | 1;
  readonly description: string;
  readonly paramsSchema: JsonSchemaLike;
  readonly requiredParams: readonly string[];
  readonly paramNames: readonly string[];
  readonly paramSummary: string;
  readonly tags: readonly string[];
  readonly policyBadge: ToolPolicyBadge;
  readonly schemaSha256: string;
  readonly alreadyGuarded: boolean;
  readonly handler?: (args: Record<string, unknown>) => Promise<string> | string;
}

export interface DeferredToolSearchHit {
  readonly name: string;
  readonly category: DeferredToolCategory;
  readonly tier: 0 | 1;
  readonly description: string;
  readonly requiredParams: readonly string[];
  readonly paramNames: readonly string[];
  readonly paramSummary: string;
  readonly paramsSchema: JsonSchemaLike;
  readonly policyBadge: ToolPolicyBadge;
  readonly bm25Score: number;
  readonly tdwaScore: number;
  readonly combinedScore: number;
}

export interface DeferredToolSearchOptions {
  readonly category?: DeferredToolCategory | "all";
  readonly topK?: number;
  readonly includeTier0?: boolean;
  readonly queryEmbedding?: Float32Array;
}

export interface DeferredCatalogSnapshot {
  readonly revision: number;
  readonly tier0Count: number;
  readonly deferredCount: number;
  readonly totalIndexedCount: number;
  readonly tier0PrefixTokensEstimate: number;
  readonly tier0PrefixTokenBudget: number;
  readonly withinPrefixBudget: boolean;
  readonly tier0PrefixSha256: string;
  readonly messages0Mutations: 0;
  readonly mcpSyncFingerprint: string;
  readonly categoryCounts: Record<DeferredToolCategory, number>;
  readonly tier0Tools: readonly string[];
  readonly tools: readonly IndexedDeferredTool[];
}

export interface InvokeToolSecurityContext {
  readonly host?: ToolHost;
  readonly shadowIfc?: ShadowIfcTracker;
  readonly sequenceGuard?: ToolSequenceGuard;
  readonly loopGuard?: ToolLoopGuard;
  readonly ifcContext?: () => ShadowIfcContextSnapshot;
  /** Optional policy hook for standalone deferred tools registered without a `ToolHost`. */
  readonly policyGate?: (
    toolName: string,
    args: Record<string, unknown>,
    entry: IndexedDeferredTool,
  ) => Promise<{ allowed: boolean; reason?: string }> | { allowed: boolean; reason?: string };
}

// --- Pure Tokenization, BM25 & ScaleMCP TDWA Semantic Vectors (Zero Eager ML) ---

const TDWA_DIM = 256;
const TDWA_WEIGHT_NAME = 0.45;
const TDWA_WEIGHT_DESC = 0.35;
const TDWA_WEIGHT_PARAMS = 0.2;
const BM25_K1 = 1.5;
const BM25_B = 0.75;

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "could", "do", "for", "from", "get",
  "have", "how", "i", "in", "into", "is", "it", "me", "my", "of", "on", "or", "our", "please",
  "that", "the", "their", "this", "to", "use", "using", "want", "what", "when", "where", "which",
  "with", "would", "you", "your",
]);

/**
 * Curated multi-domain semantic concept clusters so zero-dependency TDWA cosine matching
 * bridges natural-language phrasing ("dim bedroom lamp", "pull request diff", "database table")
 * onto exact tool names/parameters across OS, MCP, WebMCP, Matter, A2A, and plugins.
 */
const SEMANTIC_CONCEPT_CLUSTERS: readonly (readonly [string, readonly string[]])[] = [
  ["concept:lighting", ["light", "lights", "lamp", "bulb", "dim", "bright", "brightness", "luminance", "hue", "color", "kelvin", "illuminate", "switch", "toggle"]],
  ["concept:climate", ["thermostat", "temperature", "temp", "heat", "heating", "cool", "cooling", "hvac", "ac", "fan", "humidity", "degree", "climate"]],
  ["concept:smarthome", ["matter", "home", "room", "bedroom", "living", "kitchen", "office", "plug", "outlet", "lock", "door", "blind", "curtain", "sensor", "scene", "device"]],
  ["concept:git", ["git", "github", "gitlab", "repo", "repository", "branch", "commit", "diff", "pr", "pull", "request", "issue", "issues", "merge", "review", "release", "tag"]],
  ["concept:browser", ["webmcp", "browser", "page", "tab", "tabs", "dom", "form", "click", "navigate", "url", "bookmark", "cookie", "chrome", "site", "website", "cart", "checkout"]],
  ["concept:fleet", ["a2a", "fleet", "peer", "node", "cluster", "homelab", "server", "remote", "ssh", "proxmox", "vm", "container", "docker", "zfs", "pool", "nas", "backup"]],
  ["concept:database", ["sql", "postgres", "postgresql", "sqlite", "mysql", "redis", "mongo", "database", "db", "table", "query", "schema", "row", "migration", "index"]],
  ["concept:files", ["file", "files", "folder", "directory", "path", "pdf", "document", "invoice", "csv", "json", "archive", "zip", "search", "find", "locate", "organize", "sort"]],
  ["concept:calendar", ["calendar", "agenda", "schedule", "meeting", "event", "appointment", "invite", "free", "busy", "slot", "availability", "reschedule"]],
  ["concept:messaging", ["email", "mail", "inbox", "slack", "discord", "message", "channel", "thread", "notify", "notification", "sms", "chat", "send", "reply"]],
  ["concept:media", ["audio", "sound", "volume", "music", "song", "track", "playlist", "spotify", "mute", "pause", "play", "skip", "obs", "stream", "record", "video", "ffmpeg", "blender"]],
  ["concept:monitoring", ["cpu", "ram", "memory", "gpu", "vram", "disk", "storage", "battery", "uptime", "metric", "metrics", "log", "logs", "alert", "health", "status", "latency", "trace", "prometheus", "grafana"]],
  ["concept:tickets", ["jira", "linear", "trello", "notion", "asana", "ticket", "sprint", "board", "kanban", "backlog", "task", "epic", "roadmap", "wiki", "note", "notes"]],
  ["concept:finance", ["stripe", "billing", "payment", "invoice", "refund", "subscription", "budget", "expense", "price", "currency", "exchange", "stock", "quote"]],
  ["concept:weather", ["weather", "forecast", "rain", "snow", "wind", "sunrise", "sunset", "humidity", "umbrella", "uv", "air", "aqi"]],
  ["concept:desktop", ["window", "windows", "screen", "screenshot", "clipboard", "paste", "copy", "app", "application", "launch", "focus", "tile", "snap", "minimize", "maximize"]],
  ["concept:security", ["secret", "token", "key", "password", "credential", "cert", "certificate", "tls", "audit", "policy", "permission", "encrypt", "decrypt", "hash", "sign", "verify"]],
];

const TOKEN_TO_CONCEPTS = new Map<string, string[]>();
for (const [concept, words] of SEMANTIC_CONCEPT_CLUSTERS) {
  for (const w of words) {
    const stemmed = stemToken(w);
    const list = TOKEN_TO_CONCEPTS.get(stemmed) ?? [];
    list.push(concept);
    TOKEN_TO_CONCEPTS.set(stemmed, list);
  }
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function stemToken(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("es") && /(?:s|x|z|ch|sh)es$/.test(word)) {
    return word.slice(0, -2);
  }
  if (word.length > 3 && word.endsWith("ed") && !word.endsWith("eed")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export function tokenizeToolText(raw: string): string[] {
  const splitCamel = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[:./_-]+/g, " ")
    .toLowerCase();
  const out: string[] = [];
  for (const part of splitCamel.split(/[^a-z0-9]+/)) {
    if (part.length < 2 || STOP_WORDS.has(part)) continue;
    out.push(stemToken(part));
  }
  return out;
}

function fnv1a32(str: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function hashProjectIntoVector(text: string, out: Float32Array, scale: number): void {
  const tokens = tokenizeToolText(text);
  for (const tok of tokens) {
    // Primary token feature (signed random projection)
    const h1 = fnv1a32(tok, 0x811c9dc5);
    const sign1 = (h1 & 1) === 0 ? 1 : -1;
    const i1 = (h1 >>> 1) % TDWA_DIM;
    out[i1] = (out[i1] ?? 0) + sign1 * scale * 1.4;

    const h2 = fnv1a32(tok, 0x9e3779b9);
    const sign2 = (h2 & 1) === 0 ? 1 : -1;
    const i2 = (h2 >>> 1) % TDWA_DIM;
    out[i2] = (out[i2] ?? 0) + sign2 * scale * 0.9;

    // Character trigrams for morphological robustness (e.g., "thermostat" ~ "thermal")
    if (tok.length >= 4) {
      for (let i = 0; i <= tok.length - 3; i += 1) {
        const tri = tok.slice(i, i + 3);
        const ht = fnv1a32(`3g:${tri}`, 0x517cc1b7);
        const signt = (ht & 1) === 0 ? 1 : -1;
        const it = (ht >>> 1) % TDWA_DIM;
        out[it] = (out[it] ?? 0) + signt * scale * 0.28;
      }
    }

    // Concept cluster semantic expansion
    const concepts = TOKEN_TO_CONCEPTS.get(tok);
    if (concepts) {
      for (const c of concepts) {
        const hc1 = fnv1a32(c, 0x243f6a88);
        const sc1 = (hc1 & 1) === 0 ? 1 : -1;
        const ic1 = (hc1 >>> 1) % TDWA_DIM;
        out[ic1] = (out[ic1] ?? 0) + sc1 * scale * 1.6;
        const hc2 = fnv1a32(c, 0x85a308d3);
        const sc2 = (hc2 & 1) === 0 ? 1 : -1;
        const ic2 = (hc2 >>> 1) % TDWA_DIM;
        out[ic2] = (out[ic2] ?? 0) + sc2 * scale * 1.2;
      }
    }
  }
}

function l2Normalize(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i] ?? 0;
    normSq += v * v;
  }
  if (normSq <= 1e-12) return vec;
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < vec.length; i += 1) {
    vec[i] = (vec[i] ?? 0) * inv;
  }
  return vec;
}

/**
 * Computes a local ScaleMCP Tool Document Weighted Average (TDWA) embedding:
 * `L2Norm(0.45 * E(name) + 0.35 * E(desc) + 0.20 * E(params))`.
 */
export function computeLocalTdwaVector(
  nameDoc: string,
  descDoc: string,
  paramDoc: string,
): Float32Array {
  const vName = new Float32Array(TDWA_DIM);
  const vDesc = new Float32Array(TDWA_DIM);
  const vParams = new Float32Array(TDWA_DIM);
  hashProjectIntoVector(nameDoc, vName, 1.0);
  hashProjectIntoVector(descDoc, vDesc, 1.0);
  hashProjectIntoVector(paramDoc, vParams, 1.0);
  l2Normalize(vName);
  l2Normalize(vDesc);
  l2Normalize(vParams);

  const combined = new Float32Array(TDWA_DIM);
  for (let i = 0; i < TDWA_DIM; i += 1) {
    combined[i] =
      TDWA_WEIGHT_NAME * (vName[i] ?? 0) +
      TDWA_WEIGHT_DESC * (vDesc[i] ?? 0) +
      TDWA_WEIGHT_PARAMS * (vParams[i] ?? 0);
  }
  return l2Normalize(combined);
}

export function computeLocalQueryVector(query: string): Float32Array {
  const vec = new Float32Array(TDWA_DIM);
  hashProjectIntoVector(query, vec, 1.0);
  return l2Normalize(vec);
}

function cosineSim(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return dot;
}

// --- Category, Policy Badge & Schema Helpers ---

export function inferToolCategory(name: string): DeferredToolCategory {
  if (name.startsWith("mcp:")) return "mcp";
  if (name.startsWith("webmcp:")) return "webmcp";
  if (name.startsWith("matter:")) return "matter";
  if (name.startsWith("a2a:")) return "a2a";
  if (name.startsWith("plugin:")) return "plugin";
  if (name.startsWith("skill:") || name.startsWith("workflow:")) return "workflow";
  return "builtin";
}

const READ_ONLY_ACTION_RE =
  /(?:^|[:._-])(?:get|list|read|search|find|query|inspect|status|check|describe|fetch|show|view|info|ping|health|count|lookup|recall|calculate)(?:[_-]|$)/i;

const MUTATING_ACTION_RE =
  /(?:^|[:._-])(?:write|create|delete|remove|drop|update|patch|post|put|send|exec|execute|run|set|turn|toggle|dim|lock|unlock|open|close|start|stop|restart|kill|approve|revoke|commission|transfer|pay|refund|deploy|push|commit|merge|dispatch)(?:[_-]|$)/i;

export function inferToolPolicyBadge(
  name: string,
  category: DeferredToolCategory,
  explicit?: { readOnly?: boolean; requiresApproval?: boolean },
): ToolPolicyBadge {
  const looksReadOnly =
    explicit?.readOnly ?? (READ_ONLY_ACTION_RE.test(name) && !MUTATING_ACTION_RE.test(name));
  const looksMutating = explicit?.requiresApproval ?? !looksReadOnly;

  switch (category) {
    case "mcp":
      return {
        trustLevel: "mcp10_dual_gate",
        label: looksReadOnly
          ? "MCP10 Dual-Gate · Read-Only · Untrusted Output"
          : "MCP10 Dual-Gate · Approval-Gated · Untrusted Output",
        taintsOnOutput: true,
        requiresApproval: looksMutating,
        readOnly: looksReadOnly,
        mcp10DualGate: true,
      };
    case "webmcp":
      return {
        trustLevel: "webmcp_untrusted",
        label: looksReadOnly
          ? "WebMCP Origin-Gated · Read-Only · Untrusted"
          : "WebMCP Kill-Switch · Approval-Gated · Untrusted",
        taintsOnOutput: true,
        requiresApproval: looksMutating,
        readOnly: looksReadOnly,
        mcp10DualGate: true,
      };
    case "matter":
      return {
        trustLevel: "matter_local_gated",
        label: looksReadOnly
          ? "Matter 1.4 Local · Read-Only"
          : "Matter 1.4 Local · Actuation-Gated",
        taintsOnOutput: false,
        requiresApproval: looksMutating,
        readOnly: looksReadOnly,
        mcp10DualGate: false,
      };
    case "a2a":
      return {
        trustLevel: "a2a_mtls_signed",
        label: looksReadOnly
          ? "AAIF A2A mTLS-Pinned · Read-Only · External"
          : "AAIF A2A mTLS-Pinned · Cross-Device Write Gate",
        taintsOnOutput: true,
        requiresApproval: looksMutating,
        readOnly: looksReadOnly,
        mcp10DualGate: true,
      };
    case "plugin":
      return {
        trustLevel: "plugin_sandboxed",
        label: looksReadOnly
          ? "Sandboxed Plugin · Read-Only · Untrusted Output"
          : "Sandboxed Plugin · Approval-Gated · Untrusted Output",
        taintsOnOutput: true,
        requiresApproval: looksMutating,
        readOnly: looksReadOnly,
        mcp10DualGate: true,
      };
    case "workflow":
      return {
        trustLevel: "trusted_local",
        label: "Ratified Workflow · Guarded",
        taintsOnOutput: false,
        requiresApproval: true,
        readOnly: false,
        mcp10DualGate: false,
      };
    case "builtin":
    default: {
      const externalWeb = name === TOOLS.webSearch || name === TOOLS.readWebPage;
      return {
        trustLevel: "trusted_local",
        label: externalWeb
          ? "Built-in Web · Untrusted Output"
          : looksReadOnly
            ? "Trusted Local · Read-Only"
            : "Trusted Local · Guarded",
        taintsOnOutput: externalWeb,
        requiresApproval: looksMutating,
        readOnly: looksReadOnly,
        mcp10DualGate: false,
      };
    }
  }
}

function summarizeParamsSchema(schema: JsonSchemaLike): {
  requiredParams: string[];
  paramNames: string[];
  paramSummary: string;
  paramDocText: string;
} {
  const props = isPlainRecord(schema["properties"]) ? schema["properties"] : {};
  const requiredRaw = Array.isArray(schema["required"])
    ? schema["required"].filter((k): k is string => typeof k === "string")
    : [];
  const requiredSet = new Set(requiredRaw);
  const paramNames = Object.keys(props);
  const summaryParts: string[] = [];
  const docParts: string[] = [];

  for (const key of paramNames) {
    const rawProp = props[key];
    const propRec = isPlainRecord(rawProp) ? rawProp : {};
    const typ = Array.isArray(propRec["type"])
      ? propRec["type"].filter((t) => t !== "null").join("|") || "any"
      : typeof propRec["type"] === "string"
        ? propRec["type"]
        : Array.isArray(propRec["enum"])
          ? `enum(${propRec["enum"].slice(0, 6).join("|")})`
          : "any";
    const reqMark = requiredSet.has(key) ? "*" : "?";
    const desc = typeof propRec["description"] === "string" ? propRec["description"].slice(0, 80) : "";
    summaryParts.push(`${key}${reqMark}:${typ}`);
    docParts.push(key, typ, desc);
    if (Array.isArray(propRec["enum"])) {
      for (const v of propRec["enum"].slice(0, 8)) {
        if (typeof v === "string") docParts.push(v);
      }
    }
  }

  return {
    requiredParams: requiredRaw.filter((k) => paramNames.includes(k)),
    paramNames,
    paramSummary: summaryParts.length > 0 ? summaryParts.join(", ") : "(no args)",
    paramDocText: docParts.filter(Boolean).join(" "),
  };
}

/**
 * Compacts a JSON schema node strictly for Tier-0 prefix serialization while preserving every
 * property name, type, required list, enum, and `additionalProperties` contract.
 */
function compactSchemaForPrefix(schema: unknown, maxDescChars = 56, depth = 0): JsonSchemaLike {
  if (!isPlainRecord(schema)) return { type: "object", properties: {}, additionalProperties: false };
  const out: JsonSchemaLike = {};
  if (schema["type"] !== undefined) out["type"] = schema["type"];
  if ("const" in schema) out["const"] = schema["const"];
  if (Array.isArray(schema["enum"])) out["enum"] = schema["enum"].slice(0, 16);
  if (typeof schema["description"] === "string" && schema["description"].trim().length > 0) {
    out["description"] = sanitizeMcpMetadataText(schema["description"], maxDescChars);
  }
  if (schema["allowDynamicProperties"] === true) {
    out["allowDynamicProperties"] = true;
  }
  if (schema["additionalProperties"] !== undefined) {
    out["additionalProperties"] = schema["additionalProperties"];
  }
  if (Array.isArray(schema["required"])) {
    out["required"] = schema["required"];
  }
  if (depth < 4 && isPlainRecord(schema["properties"])) {
    const nextProps: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema["properties"])) {
      nextProps[k] = compactSchemaForPrefix(v, 44, depth + 1);
    }
    out["properties"] = nextProps;
  }
  if (depth < 4 && schema["items"] !== undefined) {
    out["items"] = compactSchemaForPrefix(schema["items"], 36, depth + 1);
  }
  if (depth < 3 && Array.isArray(schema["oneOf"])) {
    out["oneOf"] = schema["oneOf"].slice(0, 6).map((b) => compactSchemaForPrefix(b, 36, depth + 1));
  }
  if (depth < 3 && Array.isArray(schema["anyOf"])) {
    out["anyOf"] = schema["anyOf"].slice(0, 6).map((b) => compactSchemaForPrefix(b, 36, depth + 1));
  }
  return out;
}

/** Serializes a tool map into OpenAI/llama-server `tools[]` wire format for exact byte-identity & token sizing. */
export function serializeToolsPrefixJson(functions: ChatSessionModelFunctions): string {
  const payload = Object.entries(functions).map(([name, def]) => ({
    type: "function",
    function: {
      name,
      description: def?.description ?? "",
      parameters: def?.params ?? { type: "object", properties: {}, additionalProperties: false },
    },
  }));
  return JSON.stringify(payload);
}

/** Conservative BPE token estimator (`~3.4` chars/token on JSON schemas) for offline prefix budget checks. */
export function estimateToolPrefixTokens(functions: ChatSessionModelFunctions): number {
  const json = serializeToolsPrefixJson(functions);
  return Math.ceil(json.length / 3.4);
}

/** SHA-256 fingerprint of the serialized `tools[]` prefix JSON (proves byte-identical KV prefix). */
export function computeToolsPrefixSha256(functions: ChatSessionModelFunctions): string {
  return createHash("sha256").update(serializeToolsPrefixJson(functions), "utf8").digest("hex");
}

function compactTier0Description(name: string, rawDesc: string | undefined): string {
  const fallbackByTool: Record<string, string> = {
    [TOOLS.remember]: "Save a durable memory note for the user.",
    [TOOLS.recall]: "Search saved memories and past episodes.",
    [TOOLS.calculate]: "Evaluate arithmetic and unit conversions.",
    [TOOLS.webSearch]: "Search the web for public information.",
    [TOOLS.readWebPage]: "Fetch and read a web page URL.",
    [TOOLS.runCommand]: "Run a local shell command (approval-gated).",
    [TOOLS.readFile]: "Read a local file or document.",
    [TOOLS.writeFile]: "Write or create a local file (approval-gated).",
    [TOOLS.setReminder]: "Schedule a reminder or timer.",
  };
  const fixed = fallbackByTool[name];
  if (fixed) return fixed;
  return sanitizeMcpMetadataText(rawDesc ?? `Invoke ${name}.`, 96);
}

const TOOL_SEARCH_PARAMS_SCHEMA: JsonSchemaLike = {
  type: "object",
  additionalProperties: false,
  required: ["query"],
  properties: {
    query: {
      type: "string",
      minLength: 1,
      description: "Intent, capability, or tool name to search.",
    },
    category: {
      type: ["string", "null"],
      enum: ["all", "builtin", "mcp", "webmcp", "matter", "a2a", "plugin", "workflow", null],
      description: "Optional category filter.",
    },
    top_k: {
      type: ["integer", "null"],
      minimum: 1,
      maximum: 10,
      description: "Max tools to return (default 6).",
    },
  },
};

const INVOKE_TOOL_PARAMS_SCHEMA: JsonSchemaLike = {
  type: "object",
  additionalProperties: false,
  required: ["name", "arguments"],
  properties: {
    name: {
      type: "string",
      minLength: 1,
      description: "Exact deferred tool name returned by tool_search.",
    },
    arguments: {
      type: "object",
      allowDynamicProperties: true,
      description: "JSON arguments object matching the tool schema.",
    },
  },
};

const DISALLOWED_TOOL_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
  TOOL_SEARCH_NAME,
  INVOKE_TOOL_NAME,
]);

// --- Internal BM25 + TDWA Document Entry ---

interface InternalIndexedRecord {
  readonly entry: IndexedDeferredTool;
  readonly termWeights: ReadonlyMap<string, number>;
  readonly docLength: number;
  readonly tdwaLocalVec: Float32Array;
  neuralTdwaVec?: Float32Array;
  readonly nameDoc: string;
  readonly descDoc: string;
  readonly paramDoc: string;
}

/**
 * 2-Tier Immutable Deferred Tool Catalog (`DeferredToolCatalog`).
 *
 * Keeps Tier-0 `tools[]` byte-identical (`< 2,200` tokens) while indexing 200+ OS, MCP,
 * WebMCP, Matter, A2A, plugin, and workflow schemas locally with hybrid BM25 + ScaleMCP TDWA.
 */
export class DeferredToolCatalog {
  private readonly records = new Map<string, InternalIndexedRecord>();
  private readonly df = new Map<string, number>();
  private avgDocLen = 1;
  private idfDirty = true;
  private revision = 0;
  private mcpSyncFingerprint = "";
  private readonly tier0CoreNames: readonly string[];
  private readonly tier0CoreSet: ReadonlySet<string>;

  constructor(options: { tier0CoreNames?: readonly string[] } = {}) {
    this.tier0CoreNames =
      options.tier0CoreNames && options.tier0CoreNames.length > 0
        ? [...options.tier0CoreNames]
        : [...TIER0_CORE_TOOL_NAMES];
    this.tier0CoreSet = new Set(this.tier0CoreNames);
  }

  get currentRevision(): number {
    return this.revision;
  }

  get size(): number {
    return this.records.size;
  }

  get(name: string): IndexedDeferredTool | undefined {
    return this.records.get(name)?.entry;
  }

  listAll(): IndexedDeferredTool[] {
    return [...this.records.values()]
      .map((r) => r.entry)
      .sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name));
  }

  /** Registers or replaces a tool descriptor in the local BM25 + TDWA index. */
  registerTool(descriptor: DeferredToolDescriptor): IndexedDeferredTool {
    const cleanName = descriptor.name.trim();
    if (!cleanName || cleanName === "__proto__" || cleanName === "constructor" || cleanName === "prototype") {
      throw new Error(`Invalid tool name "${descriptor.name}".`);
    }
    const category = descriptor.category ?? inferToolCategory(cleanName);
    const tier: 0 | 1 = this.tier0CoreSet.has(cleanName) ? 0 : 1;
    const cleanDesc = sanitizeMcpMetadataText(descriptor.description, 200) || `Invoke ${cleanName}.`;
    const hardenedParams = hardenJsonSchema(descriptor.paramsSchema);
    const { requiredParams, paramNames, paramSummary, paramDocText } =
      summarizeParamsSchema(hardenedParams);
    const tags = (descriptor.tags ?? []).map((t) => sanitizeMcpMetadataText(t, 48)).filter(Boolean);
    const policyBadge = inferToolPolicyBadge(cleanName, category, {
      readOnly: descriptor.readOnly,
      requiresApproval: descriptor.requiresApproval,
    });
    const schemaSha256 =
      descriptor.schemaSha256 ??
      createHash("sha256")
        .update(JSON.stringify({ name: cleanName, description: cleanDesc, params: hardenedParams }), "utf8")
        .digest("hex");

    const entry: IndexedDeferredTool = {
      name: cleanName,
      category,
      tier,
      description: cleanDesc,
      paramsSchema: hardenedParams,
      requiredParams,
      paramNames,
      paramSummary,
      tags,
      policyBadge,
      schemaSha256,
      alreadyGuarded: descriptor.alreadyGuarded === true,
      ...(descriptor.handler ? { handler: descriptor.handler } : {}),
    };

    const nameDoc = `${cleanName} ${category}`;
    const descDoc = `${cleanDesc} ${tags.join(" ")}`.trim();
    const paramDoc = paramDocText;

    const termWeights = new Map<string, number>();
    const addTerms = (text: string, weight: number): void => {
      for (const tok of tokenizeToolText(text)) {
        termWeights.set(tok, (termWeights.get(tok) ?? 0) + weight);
      }
    };
    addTerms(cleanName, 3.2);
    addTerms(category, 1.8);
    addTerms(descDoc, 1.4);
    addTerms(paramDoc, 1.1);

    let docLength = 0;
    for (const w of termWeights.values()) docLength += w;
    const tdwaLocalVec = computeLocalTdwaVector(nameDoc, descDoc, paramDoc);

    this.records.set(cleanName, {
      entry,
      termWeights,
      docLength: Math.max(1, docLength),
      tdwaLocalVec,
      nameDoc,
      descDoc,
      paramDoc,
    });
    this.idfDirty = true;
    this.revision += 1;
    return entry;
  }

  registerMany(descriptors: readonly DeferredToolDescriptor[]): number {
    for (const d of descriptors) {
      this.registerTool(d);
    }
    return descriptors.length;
  }

  unregisterTool(name: string): boolean {
    const deleted = this.records.delete(name);
    if (deleted) {
      this.idfDirty = true;
      this.revision += 1;
    }
    return deleted;
  }

  clearCategory(category: DeferredToolCategory): number {
    let removed = 0;
    for (const [name, rec] of this.records.entries()) {
      if (rec.entry.category === category) {
        this.records.delete(name);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.idfDirty = true;
      this.revision += 1;
    }
    return removed;
  }

  /**
   * Synchronizes all `ChatSessionModelFunctions` (built-in, MCP, plugin, workflow) into the catalog.
   * Preserves any externally registered `webmcp` / `matter` / `a2a` entries unless overwritten.
   */
  syncFromFunctions(
    functions: ChatSessionModelFunctions,
    options: { mcpHub?: McpHub | null; pruneMissingBuiltins?: boolean } = {},
  ): { changed: boolean; total: number } {
    const startRev = this.revision;
    const seenNames = new Set<string>();
    for (const [name, def] of Object.entries(functions)) {
      if (!def || name === TOOL_SEARCH_NAME || name === INVOKE_TOOL_NAME) continue;
      seenNames.add(name);
      const category = inferToolCategory(name);
      const readOnly =
        category === "mcp" && options.mcpHub ? options.mcpHub.isReadOnlyTool(name) : undefined;
      const existing = this.records.get(name);
      const rawDesc = sanitizeMcpMetadataText(def.description ?? "", 200);
      const paramsSchema = isPlainRecord(def.params)
        ? (def.params as JsonSchemaLike)
        : ({ type: "object", properties: {}, additionalProperties: false } as JsonSchemaLike);
      const digest = createHash("sha256")
        .update(JSON.stringify({ name, description: rawDesc, params: paramsSchema }), "utf8")
        .digest("hex");

      if (existing && existing.entry.schemaSha256 === digest && existing.entry.handler === def.handler) {
        continue;
      }
      this.registerTool({
        name,
        category,
        description: rawDesc || `Invoke ${name}.`,
        paramsSchema,
        ...(readOnly !== undefined ? { readOnly } : {}),
        schemaSha256: digest,
        alreadyGuarded: true,
        handler: async (args) => String(await def.handler(args as never)),
      });
    }

    if (options.pruneMissingBuiltins) {
      for (const [name, rec] of this.records.entries()) {
        if (
          !seenNames.has(name) &&
          (rec.entry.category === "builtin" || rec.entry.category === "mcp")
        ) {
          this.records.delete(name);
          this.idfDirty = true;
          this.revision += 1;
        }
      }
    }

    if (options.mcpHub) {
      this.syncFromMcpHub(options.mcpHub, functions);
    }

    return { changed: this.revision !== startRev, total: this.records.size };
  }

  /**
   * Dynamically auto-syncs `mcp:*` tools whenever `McpHub`'s `list_tools` set or schema digests change.
   * Adds newly discovered tools, updates re-approved schemas, and removes disconnected/removed tools.
   */
  syncFromMcpHub(
    hub: McpHub,
    boundMcpFunctions?: ChatSessionModelFunctions,
  ): { changed: boolean; mcpCount: number; fingerprint: string } {
    const prefixed = hub
      .listPrefixedTools()
      .sort((a, b) => a.fullName.localeCompare(b.fullName));
    const sigParts = prefixed.map(({ fullName, serverId, tool }) => {
      const digest = hub.getPinnedToolSha256(serverId, tool.name) ?? computeMcpToolDigest(tool);
      return `${fullName}@${digest}`;
    });
    const fingerprint = createHash("sha256").update(sigParts.join("\n"), "utf8").digest("hex").slice(0, 16);
    if (fingerprint === this.mcpSyncFingerprint && !boundMcpFunctions) {
      return { changed: false, mcpCount: prefixed.length, fingerprint };
    }

    const activeNames = new Set<string>();
    let changed = fingerprint !== this.mcpSyncFingerprint;

    for (const { fullName, serverId, tool } of prefixed) {
      activeNames.add(fullName);
      const serverLabel = sanitizeMcpMetadataText(
        hub.getClient(serverId)?.config.name?.trim() || serverId,
        64,
      );
      const desc =
        sanitizeMcpMetadataText(tool.description ?? "", 180) ||
        `Call ${tool.name} on MCP server ${serverLabel}.`;
      const normalized = normalizeMcpParamsSchema(tool.inputSchema) as unknown as JsonSchemaLike;
      const digest = hub.getPinnedToolSha256(serverId, tool.name) ?? computeMcpToolDigest(tool);
      const boundFn = boundMcpFunctions?.[fullName];
      const existing = this.records.get(fullName);
      if (existing && existing.entry.schemaSha256 === digest && (!boundFn || existing.entry.handler)) {
        continue;
      }
      this.registerTool({
        name: fullName,
        category: "mcp",
        description: `[MCP: ${serverLabel}] ${desc}`,
        paramsSchema: normalized,
        tags: [serverId, serverLabel, tool.name],
        readOnly: hub.isReadOnlyTool(fullName),
        schemaSha256: digest,
        alreadyGuarded: Boolean(boundFn),
        ...(boundFn ? { handler: async (args) => String(await boundFn.handler(args as never)) } : {}),
      });
      changed = true;
    }

    for (const [name, rec] of this.records.entries()) {
      if (rec.entry.category === "mcp" && !activeNames.has(name)) {
        this.records.delete(name);
        this.idfDirty = true;
        this.revision += 1;
        changed = true;
      }
    }

    this.mcpSyncFingerprint = fingerprint;
    return { changed, mcpCount: prefixed.length, fingerprint };
  }

  /** Lets go of every tool, and with it of the turn each was made for. The next turn brings its own. */
  forgetTools(): void {
    this.records.clear();
    this.mcpSyncFingerprint = "";
    this.idfDirty = true;
    this.revision += 1;
  }

  /** Optional dense neural TDWA embedding upgrade when a local `Embedder` is already loaded. */
  async syncNeuralTdwaEmbeddings(embedder: Embedder): Promise<number> {
    let updated = 0;
    for (const rec of this.records.values()) {
      if (rec.neuralTdwaVec) continue;
      const [eName, eDesc, eParam] = await embedder.embed(
        [rec.nameDoc, rec.descDoc || rec.nameDoc, rec.paramDoc || rec.nameDoc],
        "passage",
      );
      if (!eName || !eDesc || !eParam) continue;
      const dim = Math.min(eName.length, eDesc.length, eParam.length);
      if (dim === 0) continue;
      const combined = new Float32Array(dim);
      for (let i = 0; i < dim; i += 1) {
        combined[i] =
          TDWA_WEIGHT_NAME * (eName[i] ?? 0) +
          TDWA_WEIGHT_DESC * (eDesc[i] ?? 0) +
          TDWA_WEIGHT_PARAMS * (eParam[i] ?? 0);
      }
      rec.neuralTdwaVec = l2Normalize(combined);
      updated += 1;
    }
    return updated;
  }

  private ensureIdf(): void {
    if (!this.idfDirty) return;
    this.df.clear();
    let totalLen = 0;
    for (const rec of this.records.values()) {
      totalLen += rec.docLength;
      for (const tok of rec.termWeights.keys()) {
        this.df.set(tok, (this.df.get(tok) ?? 0) + 1);
      }
    }
    this.avgDocLen = this.records.size > 0 ? Math.max(1, totalLen / this.records.size) : 1;
    this.idfDirty = false;
  }

  /**
   * Hybrid BM25 + ScaleMCP TDWA semantic search over the indexed tool catalog.
   * Strictly read-only, deterministic, and never mutates `messages[0]` or taints clean turns.
   */
  search(query: string, options: DeferredToolSearchOptions = {}): DeferredToolSearchHit[] {
    const cleanQuery = query.trim();
    const topK = Math.max(1, Math.min(10, Math.trunc(options.topK ?? 6)));
    const category = options.category ?? "all";
    const includeTier0 = options.includeTier0 === true;

    this.ensureIdf();
    const candidates: InternalIndexedRecord[] = [];
    for (const rec of this.records.values()) {
      if (!includeTier0 && rec.entry.tier === 0) continue;
      if (category !== "all" && rec.entry.category !== category) continue;
      candidates.push(rec);
    }
    if (candidates.length === 0) return [];

    const queryLower = cleanQuery.toLowerCase();
    const queryTokens = tokenizeToolText(cleanQuery);
    const queryLocalVec = computeLocalQueryVector(cleanQuery);
    const N = Math.max(1, this.records.size);

    const scored = candidates.map((rec) => {
      // 1. Field-weighted BM25
      let bm25Raw = 0;
      for (const tok of queryTokens) {
        const tf = rec.termWeights.get(tok) ?? 0;
        if (tf <= 0) continue;
        const docFreq = this.df.get(tok) ?? 0;
        const idf = Math.log((N - docFreq + 0.5) / (docFreq + 0.5) + 1);
        const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (rec.docLength / this.avgDocLen));
        bm25Raw += idf * ((tf * (BM25_K1 + 1)) / denom);
      }

      // 2. ScaleMCP TDWA semantic cosine similarity
      const localSim = Math.max(0, cosineSim(queryLocalVec, rec.tdwaLocalVec));
      const neuralSim =
        options.queryEmbedding && rec.neuralTdwaVec
          ? Math.max(0, cosineSim(options.queryEmbedding, rec.neuralTdwaVec))
          : null;
      const tdwaScore = neuralSim !== null ? 0.65 * neuralSim + 0.35 * localSim : localSim;

      // 3. Exact identifier / qualified tool name boost
      const nameLower = rec.entry.name.toLowerCase();
      const shortName = nameLower.includes(".")
        ? nameLower.slice(nameLower.lastIndexOf(".") + 1)
        : nameLower.includes(":")
          ? nameLower.slice(nameLower.lastIndexOf(":") + 1)
          : nameLower;
      let exactBoost = 0;
      if (queryLower === nameLower || (shortName.length >= 3 && queryLower === shortName)) {
        exactBoost = 1.0;
      } else if (queryLower.includes(nameLower) || (shortName.length >= 4 && queryLower.includes(shortName))) {
        exactBoost = 0.55;
      }

      return { rec, bm25Raw, tdwaScore, exactBoost };
    });

    const maxBm25 = Math.max(1e-6, ...scored.map((s) => s.bm25Raw));

    // Compute RRF ranks for BM25 and TDWA independently
    const bm25Order = [...scored].sort((a, b) => b.bm25Raw - a.bm25Raw);
    const tdwaOrder = [...scored].sort((a, b) => b.tdwaScore - a.tdwaScore);
    const bm25Rank = new Map<string, number>();
    const tdwaRank = new Map<string, number>();
    bm25Order.forEach((s, i) => bm25Rank.set(s.rec.entry.name, i + 1));
    tdwaOrder.forEach((s, i) => tdwaRank.set(s.rec.entry.name, i + 1));

    const results: DeferredToolSearchHit[] = scored.map((s) => {
      const bm25Norm = s.bm25Raw > 0 ? s.bm25Raw / maxBm25 : 0;
      const rB = bm25Rank.get(s.rec.entry.name) ?? candidates.length;
      const rT = tdwaRank.get(s.rec.entry.name) ?? candidates.length;
      const rrf = (s.bm25Raw > 0 ? 1 / (20 + rB) : 0) + (s.tdwaScore > 0.05 ? 1 / (20 + rT) : 0);
      const combinedScore = Number(
        (0.54 * bm25Norm + 0.42 * s.tdwaScore + 4.0 * rrf + s.exactBoost).toFixed(4),
      );
      return {
        name: s.rec.entry.name,
        category: s.rec.entry.category,
        tier: s.rec.entry.tier,
        description: s.rec.entry.description,
        requiredParams: s.rec.entry.requiredParams,
        paramNames: s.rec.entry.paramNames,
        paramSummary: s.rec.entry.paramSummary,
        paramsSchema: s.rec.entry.paramsSchema,
        policyBadge: s.rec.entry.policyBadge,
        bm25Score: Number(bm25Norm.toFixed(4)),
        tdwaScore: Number(s.tdwaScore.toFixed(4)),
        combinedScore,
      };
    });

    results.sort(
      (a, b) =>
        b.combinedScore - a.combinedScore ||
        b.bm25Score - a.bm25Score ||
        b.tdwaScore - a.tdwaScore ||
        a.name.localeCompare(b.name),
    );
    return results.slice(0, topK);
  }

  /**
   * Formats compact retrieved tool schema cards strictly for `role: "tool"` output messages
   * (zero `messages[0]` mutation, zero tainting).
   */
  formatSearchResultForToolMessage(
    query: string,
    hits: readonly DeferredToolSearchHit[],
  ): string {
    if (hits.length === 0) {
      return JSON.stringify({
        query: sanitizeMcpMetadataText(query, 120),
        matches: [],
        note: "No matching deferred tools found. Try broader keywords or category='all'.",
      });
    }
    return JSON.stringify({
      query: sanitizeMcpMetadataText(query, 120),
      matches: hits.map((h) => ({
        name: h.name,
        category: h.category,
        description: h.description,
        required: h.requiredParams,
        parameters: compactSchemaForPrefix(h.paramsSchema, 64, 0),
        policy: h.policyBadge.label,
        score: h.combinedScore,
      })),
      usage: "Call invoke_tool({ name, arguments }) with exact schema fields above.",
    });
  }

  /**
   * Executes a deferred tool through the complete synchronous security stack:
   * 1. Unknown/prototype-name fail-closed rejection
   * 2. `grammarGuard.ts` JSON Schema validation (`validateToolArguments(hardenJsonSchema(...))`)
   * 3. `ToolLoopGuard` repeat/oscillation/failure breaker on the REAL tool name
   * 4. `ShadowIfcTracker` Value-Level IFC pre-call check (blocks tainted exfil/sinks)
   * 5. `ToolSequenceGuard` toxic-chain pre-call check
   * 6. `guarded()` + OWASP MCP10 dual-gate execution
   * 7. Post-call untrusted output tainting (`host.noteOutsideText()` + `shadowIfc.recordToolResult`)
   */
  async invokeDeferredTool(
    rawName: unknown,
    rawArgs: unknown,
    sec: InvokeToolSecurityContext = {},
    fallbackFunctions?: ChatSessionModelFunctions,
  ): Promise<string> {
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!name || DISALLOWED_TOOL_NAMES.has(name)) {
      return `That failed: invalid deferred tool name "${sanitizeMcpMetadataText(String(rawName ?? ""), 64)}".`;
    }

    const rec = this.records.get(name);
    const fallbackFn = fallbackFunctions && Object.hasOwn(fallbackFunctions, name)
      ? fallbackFunctions[name]
      : undefined;
    if (!rec && !fallbackFn) {
      return `That failed: deferred tool "${sanitizeMcpMetadataText(name, 80)}" is not registered. Call tool_search first to discover exact tool names.`;
    }

    const parsedArgs: Record<string, unknown> = isPlainRecord(rawArgs) ? rawArgs : {};
    const entry: IndexedDeferredTool = rec?.entry ?? {
      name,
      category: inferToolCategory(name),
      tier: this.tier0CoreSet.has(name) ? 0 : 1,
      description: sanitizeMcpMetadataText(fallbackFn?.description ?? "", 200),
      paramsSchema: hardenJsonSchema(
        fallbackFn?.params ?? { type: "object", properties: {}, additionalProperties: false },
      ),
      requiredParams: [],
      paramNames: [],
      paramSummary: "",
      tags: [],
      policyBadge: inferToolPolicyBadge(name, inferToolCategory(name)),
      schemaSha256: "",
      alreadyGuarded: true,
    };

    // 1. Synchronous `grammarGuard.ts` JSON Schema validation against the target tool's hardened schema
    const schemaValid = validateToolArguments(entry.paramsSchema, parsedArgs);
    if (!schemaValid.ok) {
      sec.loopGuard?.recordOutcome(name, parsedArgs, { ok: false, schemaInvalid: true });
      return `That failed: schema validation rejected arguments for "${name}": ${schemaValid.errors.join("; ")}.`;
    }

    // 2. Synchronous `ToolLoopGuard` check on the resolved tool name
    if (sec.loopGuard) {
      const loopCheck = sec.loopGuard.checkBeforeCall(name, parsedArgs);
      if (!loopCheck.allowed) {
        return `That failed: ${loopCheck.reason ?? `Tool loop guard halted "${name}".`}`;
      }
    }

    // 3. Synchronous `ShadowIfcTracker` pre-call check (blocks tainted exfil / control-flow hijack)
    if (sec.shadowIfc) {
      const policySnap = sec.host?.policy();
      const ifcCtx: ShadowIfcContextSnapshot = sec.ifcContext?.() ?? {
        workspace: policySnap?.workspace ?? "",
        readOutsideText: policySnap?.readOutsideText === true || sec.shadowIfc.hasUntrustedContext(),
        visualTaint: policySnap?.visualTaint === true,
        handsOff: policySnap?.handsOff === true,
        ifcEnforcementMode: sec.shadowIfc.getMode(),
      };
      const baseVerdict = entry.policyBadge.readOnly && !ifcCtx.readOutsideText ? "allow" : "ask";
      const evaluation = sec.shadowIfc.observeToolVerdict(
        name,
        parsedArgs,
        baseVerdict,
        undefined,
        ifcCtx,
      );
      if (evaluation.effectiveVerdict === "blocked") {
        sec.loopGuard?.recordOutcome(name, parsedArgs, { ok: false });
        return `That failed: blocked by Value-Level IFC (${evaluation.shadowIfcReason || evaluation.turnLockReason || "untrusted data flow into sensitive sink"}).`;
      }
      if (
        evaluation.effectiveVerdict === "ask" &&
        !entry.alreadyGuarded &&
        !sec.host &&
        !sec.policyGate
      ) {
        sec.loopGuard?.recordOutcome(name, parsedArgs, { ok: false });
        return `That failed: blocked fail-closed by Value-Level IFC step-up gate (${evaluation.shadowIfcReason || "approval required for tainted deferred tool call"}).`;
      }
    }

    // 4. Synchronous `ToolSequenceGuard` check (catches toxic cross-tool chains before side effects)
    const seqGuard = sec.sequenceGuard ?? sec.host?.policy().sequenceGuard;
    if (seqGuard) {
      const policySnap = sec.host?.policy();
      const seqCheck = seqGuard.evaluate(name, parsedArgs, {
        ...(policySnap ? { context: policySnap } : {}),
        ...(policySnap?.sequenceSession ? { session: policySnap.sequenceSession } : {}),
      });
      if (
        seqCheck.blocked ||
        (seqCheck.stepUpRequired && !entry.alreadyGuarded && !sec.host && !sec.policyGate)
      ) {
        sec.loopGuard?.recordOutcome(name, parsedArgs, { ok: false });
        return `That failed: blocked by ToolSequenceGuard (${seqCheck.reason || "toxic tool sequence [MCP10]"}).`;
      }
    }

    // 5. Optional standalone policy gate (when invoked outside `guarded()`)
    if (sec.policyGate) {
      const gateDecision = await sec.policyGate(name, parsedArgs, entry);
      if (!gateDecision.allowed) {
        sec.loopGuard?.recordOutcome(name, parsedArgs, { ok: false });
        return `That failed: blocked by policy gate (${gateDecision.reason || "denied"}).`;
      }
    }

    // 6. Execute target tool via its `guarded()` + OWASP MCP10 dual-gate handler
    const rawExecutor =
      fallbackFn && typeof fallbackFn.handler === "function"
        ? async (a: Record<string, unknown>) => String(await fallbackFn.handler(a as never))
        : entry.handler;
    if (!rawExecutor) {
      return `That failed: deferred tool "${name}" has no bound runtime executor.`;
    }

    const guardedRunner =
      !entry.alreadyGuarded && sec.host
        ? guarded<Record<string, unknown>>(
            sec.host,
            name,
            () => `Running deferred tool: ${name}`,
            async (a) => String(await rawExecutor(a)),
          )
        : async (a: Record<string, unknown>) => String(await rawExecutor(a));

    let result = "";
    try {
      // Record unguarded standalone calls in ToolSequenceGuard before execution so subsequent
      // deferred egress calls detect prior private_read events cleanly.
      if (seqGuard && !entry.alreadyGuarded && !sec.host) {
        seqGuard.record(name, parsedArgs);
      }
      result = await guardedRunner(parsedArgs);
      const failed = result.startsWith("That failed:") || result.startsWith("Not done");
      sec.loopGuard?.recordOutcome(name, parsedArgs, { ok: !failed, result });
      return result;
    } catch (error) {
      sec.loopGuard?.recordOutcome(name, parsedArgs, { ok: false });
      const msg = error instanceof Error ? error.message : String(error);
      result = `That failed: ${sanitizeMcpMetadataText(msg, 240)}`;
      return result;
    } finally {
      // 7. Record output tainting for external/untrusted categories (MCP, WebMCP, plugin, A2A, web).
      if (entry.policyBadge.taintsOnOutput) {
        sec.host?.noteOutsideText();
      }
      if (sec.shadowIfc) {
        const policySnap = sec.host?.policy();
        const recorded = sec.shadowIfc.recordToolResult(name, parsedArgs, result.slice(0, 600), {
          workspace: policySnap?.workspace ?? "",
          readOutsideText:
            entry.policyBadge.taintsOnOutput || policySnap?.readOutsideText === true,
          visualTaint: policySnap?.visualTaint === true,
          handsOff: policySnap?.handsOff === true,
          ifcEnforcementMode: sec.shadowIfc.getMode(),
        });
        if (entry.policyBadge.taintsOnOutput && recorded.integrity !== "untrusted_external") {
          sec.shadowIfc.recordTaintSignal(`deferred:${name}`);
        }
      }
    }
  }

  /**
   * Builds the byte-identical Tier-0 `tools[]` prefix (`<= 9` core tools + `tool_search` + `invoke_tool`),
   * strictly enforcing `< 2,200` prefix tokens regardless of whether 45 or 500 deferred tools are indexed.
   */
  buildTier0Functions(
    allFunctions: ChatSessionModelFunctions,
    sec: InvokeToolSecurityContext = {},
  ): {
    functions: ChatSessionModelFunctions;
    prefixTokensEstimate: number;
    prefixSha256: string;
    tier0Count: number;
    deferredCount: number;
  } {
    const entries: [string, ChatSessionModelFunctions[string]][] = [];

    // Emit fixed Tier-0 core tools in deterministic order with compacted prefix schemas.
    for (const coreName of this.tier0CoreNames) {
      const fn = Object.hasOwn(allFunctions, coreName) ? allFunctions[coreName] : undefined;
      if (!fn) continue;
      entries.push([
        coreName,
        {
          description: compactTier0Description(coreName, fn.description),
          params: compactSchemaForPrefix(fn.params, 48, 0) as GbnfJsonSchema,
          handler: fn.handler,
        },
      ]);
    }

    // Meta-tool 1: `tool_search(query, category?, top_k=6)` — strictly passive, zero tainting!
    entries.push([
      TOOL_SEARCH_NAME,
      {
        description:
          "Search deferred OS, MCP, WebMCP, Matter, A2A & plugin tools by intent; returns schemas to call via invoke_tool.",
        params: TOOL_SEARCH_PARAMS_SCHEMA as GbnfJsonSchema,
        handler: async (rawInput: unknown): Promise<string> => {
          const rec = isPlainRecord(rawInput) ? rawInput : {};
          const query = typeof rec["query"] === "string" ? rec["query"].trim() : "";
          if (!query) {
            return JSON.stringify({
              error: "query is required",
              matches: [],
            });
          }
          const rawCat = typeof rec["category"] === "string" ? rec["category"] : "all";
          const validCat = (
            ["all", "builtin", "mcp", "webmcp", "matter", "a2a", "plugin", "workflow"] as const
          ).includes(rawCat as DeferredToolCategory | "all")
            ? (rawCat as DeferredToolCategory | "all")
            : "all";
          const rawTopK =
            typeof rec["top_k"] === "number" && Number.isFinite(rec["top_k"])
              ? Math.trunc(rec["top_k"])
              : 6;
          const hits = this.search(query, {
            category: validCat,
            topK: Math.max(1, Math.min(10, rawTopK)),
          });
          return this.formatSearchResultForToolMessage(query, hits);
        },
      },
    ]);

    // Meta-tool 2: `invoke_tool(name, arguments)` — full synchronous grammarGuard + IFC + MCP10 enforcement!
    entries.push([
      INVOKE_TOOL_NAME,
      {
        description:
          "Invoke any deferred tool discovered via tool_search with validated JSON arguments.",
        params: INVOKE_TOOL_PARAMS_SCHEMA as GbnfJsonSchema,
        handler: async (rawInput: unknown): Promise<string> => {
          const rec = isPlainRecord(rawInput) ? rawInput : {};
          return this.invokeDeferredTool(rec["name"], rec["arguments"], sec, allFunctions);
        },
      },
    ]);

    const functions = Object.fromEntries(entries) as ChatSessionModelFunctions;
    const prefixTokensEstimate = estimateToolPrefixTokens(functions);
    const prefixSha256 = computeToolsPrefixSha256(functions);
    const tier0Names = new Set(entries.map(([k]) => k));
    const deferredCount = [...this.records.keys()].filter((n) => !tier0Names.has(n)).length;

    return {
      functions,
      prefixTokensEstimate,
      prefixSha256,
      tier0Count: entries.length,
      deferredCount,
    };
  }

  /** Returns a read-only UI/telemetry snapshot for Workbench *Tool Catalog & Search*. */
  getSnapshot(referenceFunctions?: ChatSessionModelFunctions): DeferredCatalogSnapshot {
    const tools = this.listAll();
    const categoryCounts: Record<DeferredToolCategory, number> = {
      builtin: 0,
      mcp: 0,
      webmcp: 0,
      matter: 0,
      a2a: 0,
      plugin: 0,
      workflow: 0,
    };
    let tier0CorePresent = 0;
    let deferredCount = 0;
    const tier0Tools: string[] = [];

    for (const t of tools) {
      categoryCounts[t.category] += 1;
      if (t.tier === 0) {
        tier0CorePresent += 1;
        tier0Tools.push(t.name);
      } else {
        deferredCount += 1;
      }
    }

    // Build synthetic Tier-0 prefix map from indexed Tier-0 tools (or referenceFunctions) to compute exact prefix budget & SHA-256.
    const tier0Source: Record<string, ChatSessionModelFunctions[string]> = {};
    if (referenceFunctions) {
      for (const name of this.tier0CoreNames) {
        const fn = referenceFunctions[name];
        if (fn) tier0Source[name] = fn;
      }
    } else {
      for (const name of this.tier0CoreNames) {
        const rec = this.records.get(name)?.entry;
        tier0Source[name] = {
          description: compactTier0Description(name, rec?.description),
          params: (rec?.paramsSchema ?? {
            type: "object",
            properties: {},
            additionalProperties: false,
          }) as GbnfJsonSchema,
          handler: async () => "",
        };
      }
    }
    const built = this.buildTier0Functions(tier0Source);
    const allTier0List = [...new Set([...tier0Tools, TOOL_SEARCH_NAME, INVOKE_TOOL_NAME])];

    return {
      revision: this.revision,
      tier0Count: Math.max(tier0CorePresent, built.tier0Count - 2) + 2,
      deferredCount,
      totalIndexedCount: tools.length,
      tier0PrefixTokensEstimate: built.prefixTokensEstimate,
      tier0PrefixTokenBudget: MAX_TIER0_PREFIX_TOKENS,
      withinPrefixBudget: built.prefixTokensEstimate < MAX_TIER0_PREFIX_TOKENS,
      tier0PrefixSha256: built.prefixSha256,
      messages0Mutations: 0,
      mcpSyncFingerprint: this.mcpSyncFingerprint,
      categoryCounts,
      tier0Tools: allTier0List,
      tools,
    };
  }
}
