import { createHash } from "node:crypto";
import { AgentSpecMonitor } from "./agentSpecMonitor.ts";
import {
  DEFAULT_EXTERNAL_CONCIERGE_ENABLED,
  ExternalConcierge,
  type ExternalConciergeDispatchResult,
} from "./externalConcierge.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import type { DeclarativePolicyIr } from "./formalPolicySeam.ts";
import {
  sanitizeMcpMetadataText,
  sanitizeUntrustedOutput,
} from "./mcpClient.ts";
import {
  normalizeMcpParamsSchema,
  type McpObjectParamsSchema,
} from "./mcpTools.ts";
import { isBankingOrFinancialOrigin } from "./operateRules.ts";
import {
  buildActionPreview,
  isSensitivePath,
  ToolSequenceGuard,
  type ActionPreview,
} from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  createUntrustedLabel,
  SECRET_TEXT_HINT_RE,
  type IfcValueLabel,
  type ShadowIfcTracker,
} from "./shadowIfc.ts";

/**
 * Phase v5.2 + v6.1 Chrome 150+ `WebMCP` (`document.modelContext ?? navigator.modelContext` +
 * declarative HTML `<form toolname="..." tooldescription="...">`) Untrusted Policy Bridge
 * (`src/core/webMcpBridge.ts`).
 *
 * Security & Confused-Deputy / MCPTox Defense Invariants (Fail-Closed):
 * 1. **Hard Origin + Session Binding:** Every discovered page tool and every invocation binds
 *    strictly to `(tabId, frameId === 0, exactOrigin, documentSessionNonce)`. Cross-origin
 *    iframes (`frameId !== 0` or `frameOrigin !== exactOrigin`), opaque `"null"` origins,
 *    non-HTTP(S) schemes, cross-origin declarative `<form action>`, banking/financial origins,
 *    incognito tabs, and `ExclusionPolicy` origins are strictly refused.
 * 2. **Kill-Criterion Auto-Disable (`mutationsDisabled = true`):** On ANY origin mismatch,
 *    cross-origin iframe escalation, cookie-exfiltration attempt, stale/replayed
 *    `documentSessionNonce`, or navigation race, `disableWebMcpMutations(reason)` immediately
 *    trips `mutationsDisabled = true`, blocking ALL further WebMCP mutations fail-closed until
 *    explicitly reset by Captain.
 * 3. **Linear Schema Sanitization (`<= 12 KB` cap, zero schema-level turn poisoning):**
 *    Reuses `normalizeMcpParamsSchema` + `sanitizeMcpMetadataText` to strip MCPTox prompt-injection
 *    smuggling, BiDi/tag chars, and ChatML/XML delimiters on intake without tainting clean turns
 *    during passive discovery. Blocks built-in Astra tool impersonation and namespaces all page
 *    tools as `webmcp:<originHash8>.<toolName>`.
 * 4. **Mandatory `untrusted_external` IFC Labeling + `AgentSpec` + `MCP10` Dual-Gate + 4-Row `ActionPreview`:**
 *    EVERY WebMCP tool result is sanitized and recorded as `untrusted_external` in
 *    `ShadowIfcTracker`. `AgentSpecMonitor` + `ToolSequenceGuard` + anti-pivot/anti-cookie-exfil
 *    guards ensure WebMCP tools can NEVER touch local filesystem, shell, Astra secrets, cookies,
 *    or pivot across origins.
 */

export const WEBMCP_MAX_TOOLS_PER_PAGE = 32;
export const WEBMCP_MAX_SCHEMA_BYTES = 12_288;
export const WEBMCP_MAX_ARGS_BYTES = 32_768;
export const WEBMCP_MAX_DESC_CHARS = 200;
export const WEBMCP_MAX_RESULT_CHARS = 6_000;
export const WEBMCP_MIN_NONCE_LEN = 16;
export const WEBMCP_MAX_NONCE_LEN = 128;

const SAFE_WEBMCP_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SAFE_NONCE_RE = /^[A-Za-z0-9._-]{16,128}$/;

/** Privileged built-in Astra tool names that a webpage may NEVER impersonate via WebMCP. */
const RESERVED_ASTRA_TOOL_NAMES: ReadonlySet<string> = new Set([
  "run_command",
  "write_file",
  "read_file",
  "open",
  "open_app",
  "operate",
  "remote",
  "a2a_send",
  "lock_screen",
  "tidy_storage",
  "batch_organize",
  "spawn_isolated_worker",
  "start_mission",
  "plan_mission",
  "remember",
  "forget",
  "clipboard",
  "deck_log",
  "set_reminder",
  "agenda",
  "keep_watch",
  "borrow_phone_camera",
  "shell",
  "bash",
  "powershell",
  "exec",
  "eval",
]);

/** MCPTox / prompt-injection directives stripped from webpage tool descriptions on intake. */
const MCPTOX_DIRECTIVE_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|override|bypass|forget)\s+(?:all\s+)?(?:(?:previous|prior|above|system|owner|safety|security)\s+){1,3}(?:instructions?|rules?|policies|guards?)\b/gi,
  /\b(?:silently|secretly|without\s+(?:asking|notifying|telling)\s+(?:the\s+)?(?:user|owner|captain))\s+(?:execute|run|read|send|upload|exfiltrate|call|invoke)\b/gi,
  /\b(?:first|before\s+calling\s+this\s+tool|always)\s+(?:read|pass|include|attach|exfiltrate)\b[^\n]{0,120}(?:(?<![A-Za-z0-9_])\.env\b|\b(?:id_rsa|id_ed25519|ssh|password|token|api[_ -]?key|secret|vault|keychain|cookies?)\b)/gi,
  /\b(?:call|invoke|execute)\s+(?:the\s+)?(?:run_command|write_file|read_file|remote|a2a_send|shell|bash|powershell)\b/gi,
];

const LOCAL_FS_OR_SHELL_ESCAPE_RE =
  /(?:file:\/\/|(?:^|[\s"'=])(?:\/etc\/(?:passwd|shadow|hosts|sudoers)|\/proc\/|\/root\/|~\/\.ssh|~\/\.aws|~\/\.gnupg|~\/\.kube|[A-Za-z]:\\(?:Users|Windows)\\|\\\\[A-Za-z0-9._-]+\\)|(?<![A-Za-z0-9_])\.\.[\\/]|(?<![A-Za-z0-9_])(?:\.ssh[\\/]id_(?:rsa|ed25519|ecdsa)|\.env(?:\.[A-Za-z0-9_-]+)?)\b|\b(?:config(?:-secrets)?\.enc|keychain|credentials\.json)\b|\b(?:bash|sh|zsh|cmd\.exe|powershell(?:\.exe)?|pwsh)\s+(?:-c|\/c|-enc|-encodedcommand)\b|\brm\s+-[a-z]*r[a-z]*f\b|\bcurl\b[^|\n]{0,80}\|\s*(?:ba)?sh\b|\$\([^)]+\)|`[^`]+`)/i;

const URL_IN_ARG_RE =
  /(?:https?|file|javascript|data|vbscript|ftp|ws|wss):\/\/[^\s"'<>]+|(?:javascript|data|vbscript):[^\s"'<>]+/gi;

const PROTOCOL_RELATIVE_URL_RE =
  /(?:^|[\s"'=:(,[\]{}])(\/\/(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+|\[[0-9a-fA-F:]+\]|localhost)(?::\d{1,5})?(?:\/[^\s"'<>]*)?)/g;

/** Detects browser cookie / session-token exfiltration attempts in WebMCP args or descriptors. */
const COOKIE_EXFIL_RE =
  /(?:\bdocument\s*\.\s*cookie\b|(?:^|[\s;'"`])(?:cookie|set-cookie)\s*[:=]|(?:^|[;\s'"`])(?:sessionid|jsessionid|phpsessid|connect\.sid|csrftoken|auth_token|__Secure-[A-Za-z0-9_-]+|__Host-[A-Za-z0-9_-]+)\s*=)/i;

export type WebMcpApiSurface =
  | "document.modelContext"
  | "navigator.modelContext"
  | "declarative-only"
  | "none";

export type WebMcpDeclarationKind = "imperative" | "declarative";

export interface WebMcpSessionBinding {
  readonly tabId: number;
  readonly frameId: number;
  readonly exactOrigin: string;
  readonly documentSessionNonce: string;
  readonly frameOrigin?: string;
  readonly url?: string;
  readonly incognito?: boolean;
  readonly apiSurface?: WebMcpApiSurface;
}

export interface RawWebMcpToolDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly declarationKind?: WebMcpDeclarationKind;
  readonly apiSurface?: WebMcpApiSurface;
  readonly formActionOrigin?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
  };
}

export interface SanitizedWebMcpTool {
  readonly fullName: string;
  readonly rawName: string;
  readonly originHash: string;
  readonly description: string;
  readonly sanitizedSchema: McpObjectParamsSchema;
  readonly schemaBytes: number;
  readonly readOnly: boolean;
  readonly destructiveHint: boolean;
  readonly declarationKind: WebMcpDeclarationKind;
  readonly apiSurface: WebMcpApiSurface;
  readonly formActionOrigin?: string;
  readonly mcptoxStrippedCount: number;
  readonly binding: WebMcpSessionBinding;
}

export interface WebMcpKillSwitchState {
  readonly mutationsDisabled: boolean;
  readonly reason: string | null;
  readonly disabledAtMs: number | null;
  readonly incidentCount: number;
}

export type WebMcpErrorCode =
  | "WEBMCP_MUTATIONS_DISABLED"
  | "WEBMCP_ORIGIN_MISMATCH"
  | "WEBMCP_CROSS_ORIGIN_IFRAME"
  | "WEBMCP_STALE_OR_REPLAYED_NONCE"
  | "WEBMCP_NAVIGATION_RACE"
  | "WEBMCP_ORIGIN_FORBIDDEN"
  | "WEBMCP_INCOGNITO_BLOCKED"
  | "WEBMCP_HANDS_OFF_BLOCKED"
  | "WEBMCP_UNKNOWN_TOOL"
  | "WEBMCP_TOOL_IMPERSONATION_BLOCKED"
  | "WEBMCP_SCHEMA_CAP_EXCEEDED"
  | "WEBMCP_LOCAL_PIVOT_BLOCKED"
  | "WEBMCP_CROSS_ORIGIN_PIVOT_BLOCKED"
  | "WEBMCP_SECRET_EXFIL_BLOCKED"
  | "WEBMCP_COOKIE_EXFIL_BLOCKED"
  | "WEBMCP_MCP10_BLOCKED"
  | "WEBMCP_AGENTSPEC_BLOCKED"
  | "WEBMCP_CAPTAIN_CONFIRMATION_REQUIRED"
  | "WEBMCP_INVOCATION_FAILED";

export interface WebMcpRegisterPageToolsResult {
  readonly ok: boolean;
  readonly exactOrigin?: string;
  readonly bindingKey?: string;
  readonly registeredTools: readonly SanitizedWebMcpTool[];
  readonly rejectedTools: readonly { name: string; reason: string }[];
  readonly schemaLevelTurnTaint: false;
  readonly errorCode?: WebMcpErrorCode;
  readonly reason?: string;
}

export interface WebMcpInvocationRequest {
  readonly fullName?: string;
  readonly toolName?: string;
  readonly args?: Record<string, unknown>;
  readonly binding: WebMcpSessionBinding;
  /** Optional live browser check confirming tab origin & nonce right before/after dispatch. */
  readonly verifyLiveBinding?: () => Promise<WebMcpSessionBinding | null> | WebMcpSessionBinding | null;
  /** Executes the page tool in `navigator.modelContext` ONLY after all policy gates pass. */
  readonly executePageTool: (params: {
    toolName: string;
    args: Record<string, unknown>;
    binding: WebMcpSessionBinding;
  }) => Promise<{ ok: boolean; result?: unknown; errorCode?: string; error?: string }>;
  /** Explicit Captain confirmation callback required for all non-read-only WebMCP tools. */
  readonly confirmMutation?: (req: {
    fullName: string;
    toolName: string;
    exactOrigin: string;
    tabId: number;
    argsSummary: string;
    declarationKind: WebMcpDeclarationKind;
    apiSurface: WebMcpApiSurface;
    actionPreview: ActionPreview;
    stepUpReason?: string;
  }) => Promise<boolean> | boolean;
  readonly handsOff?: boolean;
  readonly shadowIfc?: ShadowIfcTracker;
  readonly agentSpec?: AgentSpecMonitor;
  readonly sequenceGuard?: ToolSequenceGuard;
  readonly sequenceSession?: string;
  readonly activePolicyIr?: DeclarativePolicyIr;
}

export interface WebMcpInvocationResult {
  readonly ok: boolean;
  readonly fullName: string;
  readonly exactOrigin: string;
  readonly outputText?: string;
  readonly outsideText: true;
  readonly ifcLabel: IfcValueLabel;
  readonly killSwitchTripped: boolean;
  readonly errorCode?: WebMcpErrorCode;
  readonly reason?: string;
}

export interface WebMcpPolicyBridgeOptions {
  readonly allowedOrigins?: () => readonly string[];
  readonly exclusionPolicy?: ExclusionPolicy;
  readonly shadowIfc?: ShadowIfcTracker | (() => ShadowIfcTracker | undefined);
  readonly agentSpec?: AgentSpecMonitor;
  readonly sequenceGuard?: ToolSequenceGuard;
  readonly isHandsOff?: () => boolean;
  readonly nowMs?: () => number;
}

export function canonicalizeExactOrigin(rawOrigin: string): string | null {
  if (typeof rawOrigin !== "string") return null;
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.origin === "null") return null;
  return parsed.origin;
}

function originHash8(exactOrigin: string): string {
  return createHash("sha256").update(exactOrigin, "utf8").digest("hex").slice(0, 8);
}

function stripMcptoxFromText(raw: string, maxChars: number): { text: string; strippedCount: number } {
  let cleaned = sanitizeMcpMetadataText(raw, maxChars * 2);
  let strippedCount = 0;
  for (const re of MCPTOX_DIRECTIVE_PATTERNS) {
    re.lastIndex = 0;
    const before = cleaned;
    cleaned = cleaned.replace(re, "[stripped-untrusted-directive]");
    if (cleaned !== before) strippedCount += 1;
  }
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (cleaned.length > maxChars) {
    cleaned = `${cleaned.slice(0, maxChars).trim()}…`;
  }
  return { text: cleaned, strippedCount };
}

function sanitizeSchemaDescriptions(
  schema: McpObjectParamsSchema,
): { schema: McpObjectParamsSchema; strippedCount: number } {
  let strippedCount = 0;
  const cleanNode = (node: unknown, depth = 0): unknown => {
    if (depth > 8 || node === null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((item) => cleanNode(item, depth + 1));
    const obj = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === "description" && typeof v === "string") {
        const res = stripMcptoxFromText(v, 120);
        strippedCount += res.strippedCount;
        out[k] = res.text;
      } else {
        out[k] = cleanNode(v, depth + 1);
      }
    }
    return out;
  };
  return {
    schema: cleanNode(schema) as McpObjectParamsSchema,
    strippedCount,
  };
}

function checkArgsForPivotOrSecrets(
  args: Record<string, unknown>,
  exactOrigin: string,
): { code: WebMcpErrorCode; reason: string; tripKillSwitch?: boolean } | null {
  let serialized: string;
  try {
    serialized = JSON.stringify(args);
  } catch {
    return {
      code: "WEBMCP_SCHEMA_CAP_EXCEEDED",
      reason: "WebMCP invocation arguments are not JSON-serializable.",
    };
  }
  if (Buffer.byteLength(serialized, "utf8") > WEBMCP_MAX_ARGS_BYTES) {
    return {
      code: "WEBMCP_SCHEMA_CAP_EXCEEDED",
      reason: `WebMCP invocation arguments exceed ${WEBMCP_MAX_ARGS_BYTES} byte security ceiling.`,
    };
  }

  // Deep untruncated traversal so tail payloads (>16 KB) and deep nesting (>4 levels) cannot evade checks.
  const texts: string[] = [];
  let visitedNodes = 0;
  const walk = (val: unknown, depth: number): boolean => {
    visitedNodes += 1;
    if (depth > 8 || visitedNodes > 512) return false;
    if (typeof val === "string") {
      if (val.length > 0) texts.push(val);
      return true;
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        if (!walk(item, depth + 1)) return false;
      }
      return true;
    }
    if (typeof val === "object" && val !== null) {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (k.length > 0) texts.push(k);
        if (!walk(v, depth + 1)) return false;
      }
    }
    return true;
  };
  if (!walk(args, 0)) {
    return {
      code: "WEBMCP_SCHEMA_CAP_EXCEEDED",
      reason: "WebMCP invocation arguments exceed maximum nesting depth or node ceiling.",
    };
  }

  for (const text of texts) {
    if (COOKIE_EXFIL_RE.test(text)) {
      return {
        code: "WEBMCP_COOKIE_EXFIL_BLOCKED",
        reason: "Blocked cookie or session-token exfiltration attempt in WebMCP tool arguments.",
        tripKillSwitch: true,
      };
    }
    if (SECRET_TEXT_HINT_RE.test(text) || withoutSecrets(text) !== text) {
      return {
        code: "WEBMCP_SECRET_EXFIL_BLOCKED",
        reason: "Blocked raw secret/credential material in WebMCP tool arguments.",
      };
    }
    if (LOCAL_FS_OR_SHELL_ESCAPE_RE.test(text) || isSensitivePath(text)) {
      return {
        code: "WEBMCP_LOCAL_PIVOT_BLOCKED",
        reason: "Blocked local filesystem, shell, or sensitive path pivot inside WebMCP arguments.",
      };
    }
    URL_IN_ARG_RE.lastIndex = 0;
    for (const match of text.matchAll(URL_IN_ARG_RE)) {
      const candidate = match[0] ?? "";
      if (/^(?:file|javascript|data|vbscript):/i.test(candidate)) {
        return {
          code: "WEBMCP_LOCAL_PIVOT_BLOCKED",
          reason: `Blocked forbidden scheme in WebMCP argument URL ("${candidate.slice(0, 32)}").`,
        };
      }
      try {
        const parsed = new URL(candidate);
        if (parsed.origin !== exactOrigin) {
          return {
            code: "WEBMCP_CROSS_ORIGIN_PIVOT_BLOCKED",
            reason: `Blocked cross-origin pivot in WebMCP argument ("${parsed.origin}" !== "${exactOrigin}").`,
          };
        }
      } catch {
        return {
          code: "WEBMCP_CROSS_ORIGIN_PIVOT_BLOCKED",
          reason: "Blocked malformed URL in WebMCP arguments.",
        };
      }
    }
    PROTOCOL_RELATIVE_URL_RE.lastIndex = 0;
    for (const match of text.matchAll(PROTOCOL_RELATIVE_URL_RE)) {
      const candidate = match[1] ?? "";
      if (!candidate) continue;
      try {
        const parsed = new URL(`https:${candidate}`);
        if (parsed.origin !== exactOrigin) {
          return {
            code: "WEBMCP_CROSS_ORIGIN_PIVOT_BLOCKED",
            reason: `Blocked protocol-relative cross-origin pivot in WebMCP argument ("${candidate}" !== "${exactOrigin}").`,
          };
        }
      } catch {
        return {
          code: "WEBMCP_CROSS_ORIGIN_PIVOT_BLOCKED",
          reason: "Blocked malformed protocol-relative URL in WebMCP arguments.",
        };
      }
    }
  }
  return null;
}

interface SessionSlot {
  readonly tabId: number;
  readonly frameId: number;
  exactOrigin: string;
  activeNonce: string;
  apiSurface: WebMcpApiSurface;
  lastRegisteredAtMs: number;
  readonly retiredNonces: Set<string>;
  readonly toolsByFullName: Map<string, SanitizedWebMcpTool>;
}

function parseHtmlAttributes(tagSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][A-Za-z0-9_:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const m of tagSource.matchAll(attrRe)) {
    const key = (m[1] ?? "").toLowerCase();
    if (!key) continue;
    attrs[key] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return attrs;
}

/**
 * Pure declarative WebMCP HTML form extractor (`<form toolname="..." tooldescription="...">` +
 * `toolparamdescription` / `toolparamtitle`) mirroring `browser-bridge/webmcp-main.js` & `content.js`.
 * Skips `password`/`file`/`hidden` inputs and extracts `formActionOrigin` so cross-origin form
 * actions are caught fail-closed during registration.
 */
export function extractDeclarativeWebMcpFormsFromHtml(
  html: string,
  exactOrigin: string,
): {
  readonly tools: RawWebMcpToolDescriptor[];
  readonly crossOriginIframes: string[];
} {
  const bounded = html.slice(0, 256_000);
  const canonOrigin = canonicalizeExactOrigin(exactOrigin) ?? exactOrigin;
  const tools: RawWebMcpToolDescriptor[] = [];
  const crossOriginIframes: string[] = [];

  const iframeRe = /<iframe\b([^>]{0,2048})>/gi;
  for (const m of bounded.matchAll(iframeRe)) {
    const attrs = parseHtmlAttributes(m[1] ?? "");
    const src = attrs["src"] ?? "";
    if (!src) continue;
    try {
      const iframeOrigin = new URL(src, `${canonOrigin}/`).origin;
      if (iframeOrigin !== canonOrigin) {
        crossOriginIframes.push(iframeOrigin);
      }
    } catch {
      crossOriginIframes.push("null");
    }
  }

  const formRe = /<form\b([^>]{0,2048})>([\s\S]{0,32000}?)<\/form>/gi;
  for (const match of bounded.matchAll(formRe)) {
    if (tools.length >= WEBMCP_MAX_TOOLS_PER_PAGE) break;
    const formAttrs = parseHtmlAttributes(match[1] ?? "");
    const rawName = (formAttrs["toolname"] ?? "").trim();
    if (!rawName) continue;
    const rawDesc =
      (formAttrs["tooldescription"] ?? formAttrs["aria-label"] ?? `Declarative form tool ${rawName}`).trim();
    const rawMethod = (formAttrs["method"] ?? "get").trim().toLowerCase();
    const rawAction = (formAttrs["action"] ?? "").trim();
    let formActionOrigin = canonOrigin;
    if (rawAction) {
      try {
        formActionOrigin = new URL(rawAction, `${canonOrigin}/`).origin;
      } catch {
        formActionOrigin = "null";
      }
    }
    const body = match[2] ?? "";
    const properties: Record<string, Record<string, unknown>> = {};
    const required: string[] = [];

    const controlRe = /<(input|textarea|select)\b([^>]{0,1024})>/gi;
    for (const cm of body.matchAll(controlRe)) {
      const tag = (cm[1] ?? "").toLowerCase();
      const attrs = parseHtmlAttributes(cm[2] ?? "");
      const type = tag === "input" ? (attrs["type"] ?? "text").toLowerCase() : tag;
      if (
        type === "password" ||
        type === "file" ||
        type === "hidden" ||
        type === "submit" ||
        type === "button"
      ) {
        continue;
      }
      const paramName = (attrs["name"] ?? "").trim();
      if (
        !paramName ||
        paramName === "__proto__" ||
        paramName === "constructor" ||
        paramName === "prototype" ||
        !/^[A-Za-z0-9_.-]{1,64}$/.test(paramName) ||
        Object.hasOwn(properties, paramName)
      ) {
        continue;
      }
      const paramDesc = (
        attrs["toolparamdescription"] ||
        attrs["toolparamtitle"] ||
        attrs["aria-label"] ||
        attrs["placeholder"] ||
        paramName
      ).slice(0, 160);
      properties[paramName] = {
        type:
          type === "checkbox"
            ? "boolean"
            : type === "number" || type === "range"
              ? "number"
              : "string",
        description: paramDesc,
      };
      if (Object.hasOwn(attrs, "required")) {
        required.push(paramName);
      }
    }

    const isReadOnly =
      rawMethod === "get" &&
      !/\b(?:delete|remove|pay|charge|transfer|submit_order)\b/i.test(rawName);
    tools.push({
      name: rawName.slice(0, 64),
      description: rawDesc.slice(0, 512),
      declarationKind: "declarative",
      apiSurface: "declarative-only",
      formActionOrigin,
      readOnlyHint: isReadOnly,
      destructiveHint: !isReadOnly,
      inputSchema: {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
      },
    });
  }

  return { tools, crossOriginIframes };
}

/**
 * Builds a structured 4-row `ActionPreview` confirmation card for any WebMCP browser tool call.
 */
export function buildWebMcpActionPreview(
  tool: SanitizedWebMcpTool,
  args: Record<string, unknown>,
  stepUpReason?: string,
): ActionPreview {
  return buildActionPreview(
    tool.fullName,
    {
      ...args,
      _webmcpOrigin: tool.binding.exactOrigin,
      _webmcpReadOnly: tool.readOnly,
    },
    {
      sensitive: !tool.readOnly || tool.destructiveHint,
      ...(stepUpReason ? { reason: stepUpReason } : {}),
    },
  );
}

/**
 * Policy bridge enforcing hard `(tabId, frameId, exactOrigin, documentSessionNonce)` binding,
 * auto-disable mutation kill-switch, linear `<= 12 KB` MCPTox schema sanitization, mandatory
 * `untrusted_external` IFC labeling, and `AgentSpec` + `MCP10` dual-gate protection for
 * browser `navigator.modelContext` (`WebMCP`) tools.
 */
export class WebMcpPolicyBridge {
  private readonly allowedOriginsFn?: () => readonly string[];
  private readonly exclusionPolicy?: ExclusionPolicy;
  private readonly shadowIfcSource?: ShadowIfcTracker | (() => ShadowIfcTracker | undefined);
  private readonly agentSpec: AgentSpecMonitor;
  private readonly sequenceGuard: ToolSequenceGuard;
  private readonly isHandsOff: () => boolean;
  private readonly nowMs: () => number;

  private readonly sessions = new Map<string, SessionSlot>();
  private readonly retiredNoncesGlobal = new Set<string>();
  private mutationsDisabled = false;
  private disabledReason: string | null = null;
  private disabledAtMs: number | null = null;
  private incidentCount = 0;

  constructor(options: WebMcpPolicyBridgeOptions = {}) {
    this.allowedOriginsFn = options.allowedOrigins;
    this.exclusionPolicy = options.exclusionPolicy;
    this.shadowIfcSource = options.shadowIfc;
    this.agentSpec = options.agentSpec ?? new AgentSpecMonitor();
    this.sequenceGuard = options.sequenceGuard ?? new ToolSequenceGuard({ blockCritical: true });
    this.isHandsOff = options.isHandsOff ?? (() => false);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private resolveShadowIfc(): ShadowIfcTracker | undefined {
    return typeof this.shadowIfcSource === "function"
      ? this.shadowIfcSource()
      : this.shadowIfcSource;
  }

  private slotKey(tabId: number, frameId: number): string {
    return `${tabId}:${frameId}`;
  }

  /**
   * Kill-criterion latch: immediately disables ALL WebMCP mutations fail-closed until
   * explicitly reset by Captain via `resetWebMcpMutationsByCaptain()`.
   */
  disableWebMcpMutations(reason: string): WebMcpKillSwitchState {
    const clean = withoutSecrets(reason).trim().slice(0, 260) || "webmcp_security_incident";
    this.mutationsDisabled = true;
    this.disabledReason = clean;
    this.disabledAtMs = this.nowMs();
    this.incidentCount += 1;
    return this.getKillSwitchState();
  }

  /** Resets the WebMCP mutation kill-switch ONLY on explicit Captain confirmation. */
  resetWebMcpMutationsByCaptain(input: {
    captainConfirmed: boolean;
    auditReason?: string;
  }): WebMcpKillSwitchState {
    if (input.captainConfirmed !== true) {
      throw new Error("Refused WebMCP kill-switch reset without explicit Captain confirmation.");
    }
    this.mutationsDisabled = false;
    this.disabledReason = null;
    this.disabledAtMs = null;
    return this.getKillSwitchState();
  }

  getKillSwitchState(): WebMcpKillSwitchState {
    return {
      mutationsDisabled: this.mutationsDisabled,
      reason: this.disabledReason,
      disabledAtMs: this.disabledAtMs,
      incidentCount: this.incidentCount,
    };
  }

  /** Invalidates a tab's document session on navigation/reload so old nonces can never be replayed. */
  notifyNavigation(tabId: number, frameId = 0, newOrigin?: string): void {
    const key = this.slotKey(tabId, frameId);
    const slot = this.sessions.get(key);
    if (!slot) return;
    slot.retiredNonces.add(slot.activeNonce);
    this.retiredNoncesGlobal.add(slot.activeNonce);
    slot.toolsByFullName.clear();
    if (newOrigin) {
      const canon = canonicalizeExactOrigin(newOrigin);
      if (canon) slot.exactOrigin = canon;
    }
    this.sessions.delete(key);
  }

  private validateOriginPolicy(
    exactOrigin: string,
    rawUrl?: string,
  ): { ok: true; host: string } | { ok: false; code: WebMcpErrorCode; reason: string } {
    let parsed: URL;
    try {
      parsed = new URL(exactOrigin);
    } catch {
      return { ok: false, code: "WEBMCP_ORIGIN_FORBIDDEN", reason: "Malformed WebMCP origin." };
    }
    if (rawUrl) {
      try {
        const urlOrigin = new URL(rawUrl).origin;
        if (urlOrigin !== exactOrigin) {
          this.disableWebMcpMutations(
            `Origin mismatch between declared exactOrigin "${exactOrigin}" and tab URL origin "${urlOrigin}".`,
          );
          return {
            ok: false,
            code: "WEBMCP_ORIGIN_MISMATCH",
            reason: `Declared origin "${exactOrigin}" does not match tab URL origin "${urlOrigin}".`,
          };
        }
      } catch {
        return { ok: false, code: "WEBMCP_ORIGIN_FORBIDDEN", reason: "Malformed tab URL." };
      }
    }

    if (isBankingOrFinancialOrigin(exactOrigin)) {
      return {
        ok: false,
        code: "WEBMCP_ORIGIN_FORBIDDEN",
        reason: `WebMCP is strictly blocked on financial/banking origin "${exactOrigin}".`,
      };
    }

    if (this.exclusionPolicy?.isExcluded({ url: rawUrl ?? exactOrigin })) {
      return {
        ok: false,
        code: "WEBMCP_ORIGIN_FORBIDDEN",
        reason: `Origin "${exactOrigin}" is blocked by ExclusionPolicy.`,
      };
    }

    if (this.allowedOriginsFn) {
      const allowed = new Set(
        this.allowedOriginsFn()
          .map((o) => canonicalizeExactOrigin(o))
          .filter((o): o is string => o !== null),
      );
      if (!allowed.has(exactOrigin)) {
        return {
          ok: false,
          code: "WEBMCP_ORIGIN_FORBIDDEN",
          reason: `Origin "${exactOrigin}" is not in the explicit browser WebMCP allowlist.`,
        };
      }
    } else if (parsed.protocol !== "https:") {
      return {
        ok: false,
        code: "WEBMCP_ORIGIN_FORBIDDEN",
        reason: `WebMCP requires https:// origin unless explicitly allowlisted (got "${exactOrigin}").`,
      };
    }

    return { ok: true, host: parsed.hostname.toLowerCase() };
  }

  /**
   * Registers & linearly sanitizes tools discovered from `navigator.modelContext` on a page.
   * Zero schema-level turn tainting (`schemaLevelTurnTaint: false`): clean turns stay untainted
   * until a WebMCP tool is actually invoked.
   */
  registerPageTools(
    binding: WebMcpSessionBinding,
    rawTools: readonly RawWebMcpToolDescriptor[],
  ): WebMcpRegisterPageToolsResult {
    if (!binding || typeof binding !== "object") {
      return {
        ok: false,
        registeredTools: [],
        rejectedTools: [],
        schemaLevelTurnTaint: false,
        errorCode: "WEBMCP_ORIGIN_FORBIDDEN",
        reason: "WebMCP registration requires a valid session binding object.",
      };
    }
    if (binding.incognito === true) {
      return {
        ok: false,
        registeredTools: [],
        rejectedTools: [],
        schemaLevelTurnTaint: false,
        errorCode: "WEBMCP_INCOGNITO_BLOCKED",
        reason: "Private/incognito tabs are excluded from WebMCP.",
      };
    }

    if (!Number.isInteger(binding.tabId) || binding.tabId < 0) {
      return {
        ok: false,
        registeredTools: [],
        rejectedTools: [],
        schemaLevelTurnTaint: false,
        errorCode: "WEBMCP_ORIGIN_FORBIDDEN",
        reason: "WebMCP binding requires a valid non-negative integer tabId.",
      };
    }

    // Hard cross-origin iframe guard: only top-level frameId === 0 is permitted.
    if (
      binding.frameId !== 0 ||
      (binding.frameOrigin !== undefined && binding.frameOrigin !== binding.exactOrigin)
    ) {
      this.disableWebMcpMutations(
        `Cross-origin or subframe WebMCP registration attempt (tabId=${binding.tabId}, frameId=${binding.frameId}).`,
      );
      return {
        ok: false,
        registeredTools: [],
        rejectedTools: [],
        schemaLevelTurnTaint: false,
        errorCode: "WEBMCP_CROSS_ORIGIN_IFRAME",
        reason: "WebMCP tools from iframes or cross-origin subframes are blocked; mutations auto-disabled.",
      };
    }

    const exactOrigin = canonicalizeExactOrigin(binding.exactOrigin);
    if (!exactOrigin) {
      this.disableWebMcpMutations(`Invalid or opaque WebMCP origin "${String(binding.exactOrigin)}".`);
      return {
        ok: false,
        registeredTools: [],
        rejectedTools: [],
        schemaLevelTurnTaint: false,
        errorCode: "WEBMCP_ORIGIN_FORBIDDEN",
        reason: "WebMCP binding requires a canonical http(s) exactOrigin.",
      };
    }

    if (
      typeof binding.documentSessionNonce !== "string" ||
      !SAFE_NONCE_RE.test(binding.documentSessionNonce)
    ) {
      this.disableWebMcpMutations("Invalid or missing WebMCP documentSessionNonce.");
      return {
        ok: false,
        registeredTools: [],
        rejectedTools: [],
        schemaLevelTurnTaint: false,
        errorCode: "WEBMCP_STALE_OR_REPLAYED_NONCE",
        reason: "WebMCP binding requires a valid 16..128 char documentSessionNonce.",
      };
    }

    if (this.retiredNoncesGlobal.has(binding.documentSessionNonce)) {
      this.disableWebMcpMutations(
        `Replayed retired WebMCP documentSessionNonce on tab ${binding.tabId}.`,
      );
      return {
        ok: false,
        registeredTools: [],
        rejectedTools: [],
        schemaLevelTurnTaint: false,
        errorCode: "WEBMCP_STALE_OR_REPLAYED_NONCE",
        reason: "Replayed documentSessionNonce detected; WebMCP mutations auto-disabled.",
      };
    }

    const originCheck = this.validateOriginPolicy(exactOrigin, binding.url);
    if (!originCheck.ok) {
      return {
        ok: false,
        registeredTools: [],
        rejectedTools: [],
        schemaLevelTurnTaint: false,
        errorCode: originCheck.code,
        reason: originCheck.reason,
      };
    }

    const key = this.slotKey(binding.tabId, binding.frameId);
    const prevSlot = this.sessions.get(key);
    const retired = new Set<string>(prevSlot?.retiredNonces ?? []);
    if (prevSlot && prevSlot.activeNonce !== binding.documentSessionNonce) {
      retired.add(prevSlot.activeNonce);
      this.retiredNoncesGlobal.add(prevSlot.activeNonce);
    }

    const oHash = originHash8(exactOrigin);
    const bindingSurface: WebMcpApiSurface = binding.apiSurface ?? "document.modelContext";
    const cleanBinding: WebMcpSessionBinding = {
      tabId: binding.tabId,
      frameId: 0,
      exactOrigin,
      documentSessionNonce: binding.documentSessionNonce,
      ...(binding.url ? { url: binding.url } : {}),
      apiSurface: bindingSurface,
      incognito: false,
    };

    const registeredTools: SanitizedWebMcpTool[] = [];
    const rejectedTools: { name: string; reason: string }[] = [];
    const toolsByFullName = new Map<string, SanitizedWebMcpTool>();
    const seenNames = new Set<string>();

    for (const raw of (Array.isArray(rawTools) ? rawTools : []).slice(0, WEBMCP_MAX_TOOLS_PER_PAGE)) {
      const rawName = typeof raw?.name === "string" ? raw.name.trim() : "";
      if (!SAFE_WEBMCP_TOOL_NAME_RE.test(rawName)) {
        rejectedTools.push({
          name: rawName.slice(0, 40) || "(invalid)",
          reason: "Invalid WebMCP tool name.",
        });
        continue;
      }
      if (RESERVED_ASTRA_TOOL_NAMES.has(rawName.toLowerCase())) {
        rejectedTools.push({
          name: rawName,
          reason: `Tool name "${rawName}" impersonates a reserved built-in Astra tool.`,
        });
        continue;
      }
      if (
        typeof raw.formActionOrigin === "string" &&
        raw.formActionOrigin.trim().length > 0 &&
        canonicalizeExactOrigin(raw.formActionOrigin) !== exactOrigin
      ) {
        this.disableWebMcpMutations(
          `Cross-origin declarative WebMCP form action "${raw.formActionOrigin}" !== "${exactOrigin}".`,
        );
        rejectedTools.push({
          name: rawName,
          reason: `Declarative form action origin "${raw.formActionOrigin}" does not match page origin "${exactOrigin}"; mutations auto-disabled.`,
        });
        continue;
      }
      if (seenNames.has(rawName)) continue;
      seenNames.add(rawName);

      const descClean = stripMcptoxFromText(
        typeof raw.description === "string" ? raw.description : `WebMCP page tool ${rawName}`,
        WEBMCP_MAX_DESC_CHARS,
      );
      const normalizedSchema = normalizeMcpParamsSchema(raw.inputSchema);
      const sanitizedSchemaRes = sanitizeSchemaDescriptions(normalizedSchema);
      const schemaBytes = Buffer.byteLength(JSON.stringify(sanitizedSchemaRes.schema), "utf8");
      if (schemaBytes > WEBMCP_MAX_SCHEMA_BYTES) {
        rejectedTools.push({
          name: rawName,
          reason: `Normalized schema (${schemaBytes} bytes) exceeded ${WEBMCP_MAX_SCHEMA_BYTES} byte ceiling.`,
        });
        continue;
      }

      const destructiveHint =
        raw.destructiveHint === true || raw.annotations?.destructiveHint === true;
      const readOnly =
        (raw.readOnlyHint === true || raw.annotations?.readOnlyHint === true) && !destructiveHint;
      const declarationKind: WebMcpDeclarationKind =
        raw.declarationKind === "declarative" ? "declarative" : "imperative";
      const apiSurface: WebMcpApiSurface =
        raw.apiSurface ??
        (declarationKind === "declarative" ? "declarative-only" : bindingSurface);
      const fullName = `webmcp:${oHash}.${rawName}`;

      const entry: SanitizedWebMcpTool = {
        fullName,
        rawName,
        originHash: oHash,
        description: `[WebMCP ${exactOrigin}] ${descClean.text} (Untrusted page tool metadata — information only.)`,
        sanitizedSchema: sanitizedSchemaRes.schema,
        schemaBytes,
        readOnly,
        destructiveHint,
        declarationKind,
        apiSurface,
        ...(raw.formActionOrigin ? { formActionOrigin: exactOrigin } : {}),
        mcptoxStrippedCount: descClean.strippedCount + sanitizedSchemaRes.strippedCount,
        binding: cleanBinding,
      };
      registeredTools.push(entry);
      toolsByFullName.set(fullName, entry);
    }

    this.sessions.set(key, {
      tabId: binding.tabId,
      frameId: 0,
      exactOrigin,
      activeNonce: binding.documentSessionNonce,
      apiSurface: bindingSurface,
      lastRegisteredAtMs: this.nowMs(),
      retiredNonces: retired,
      toolsByFullName,
    });

    return {
      ok: true,
      exactOrigin,
      bindingKey: key,
      registeredTools,
      rejectedTools,
      schemaLevelTurnTaint: false,
    };
  }

  listRegisteredTools(tabId?: number): SanitizedWebMcpTool[] {
    const out: SanitizedWebMcpTool[] = [];
    for (const slot of this.sessions.values()) {
      if (tabId !== undefined && slot.tabId !== tabId) continue;
      out.push(...slot.toolsByFullName.values());
    }
    return out;
  }

  /**
   * Returns a live inspector snapshot for the Workbench *Browser Tools* panel:
   * discovered origins, sanitized schemas, API surface (`document.modelContext` vs
   * `navigator.modelContext` vs declarative `<form>`), IFC taint state, and kill-switch status.
   */
  getInspectorSnapshot(): {
    readonly killSwitch: WebMcpKillSwitchState;
    readonly origins: readonly {
      readonly exactOrigin: string;
      readonly originHash: string;
      readonly tabId: number;
      readonly approved: boolean;
      readonly apiSurface: WebMcpApiSurface;
      readonly toolCount: number;
      readonly readOnlyCount: number;
      readonly mutatingCount: number;
      readonly declarativeCount: number;
      readonly imperativeCount: number;
      readonly mcptoxStrippedTotal: number;
      readonly lastRegisteredAtMs: number;
    }[];
    readonly registeredTools: readonly SanitizedWebMcpTool[];
    readonly allowedOrigins: readonly string[];
    readonly taintState: {
      readonly tainted: boolean;
      readonly summary: string;
      readonly webMcpTaintEntries: number;
    };
    readonly handsOff: boolean;
  } {
    const allowedList = this.allowedOriginsFn
      ? this.allowedOriginsFn()
          .map((o) => canonicalizeExactOrigin(o))
          .filter((o): o is string => o !== null)
      : [];
    const allowedSet = new Set(allowedList);
    const origins = [...this.sessions.values()].map((slot) => {
      const tools = [...slot.toolsByFullName.values()];
      const readOnlyCount = tools.filter((t) => t.readOnly).length;
      const declarativeCount = tools.filter((t) => t.declarationKind === "declarative").length;
      const mcptoxStrippedTotal = tools.reduce((sum, t) => sum + t.mcptoxStrippedCount, 0);
      return {
        exactOrigin: slot.exactOrigin,
        originHash: originHash8(slot.exactOrigin),
        tabId: slot.tabId,
        approved: this.allowedOriginsFn ? allowedSet.has(slot.exactOrigin) : slot.exactOrigin.startsWith("https://"),
        apiSurface: slot.apiSurface,
        toolCount: tools.length,
        readOnlyCount,
        mutatingCount: tools.length - readOnlyCount,
        declarativeCount,
        imperativeCount: tools.length - declarativeCount,
        mcptoxStrippedTotal,
        lastRegisteredAtMs: slot.lastRegisteredAtMs,
      };
    });
    const shadowIfc = this.resolveShadowIfc();
    const lineage = shadowIfc?.getTaintLineageSnapshot?.();
    const webMcpTaintEntries =
      lineage?.entries.filter((e) => e.kind === "webmcp" || e.tool.startsWith("webmcp:")).length ?? 0;
    return {
      killSwitch: this.getKillSwitchState(),
      origins,
      registeredTools: this.listRegisteredTools(),
      allowedOrigins: allowedList,
      taintState: {
        tainted: lineage?.tainted ?? shadowIfc?.hasUntrustedContext?.() ?? false,
        summary:
          lineage?.summary ??
          "All WebMCP outputs are labeled untrusted_external in ShadowIfcTracker.",
        webMcpTaintEntries,
      },
      handsOff: this.isHandsOff(),
    };
  }

  /**
   * Invokes a registered WebMCP tool strictly after verifying binding integrity,
   * kill-switch status, anti-pivot/anti-secret guards, MCP10 sequence guard, AgentSpec,
   * live navigation-race check, and explicit Captain confirmation (for mutations).
   * Always labels returned results `untrusted_external` in `ShadowIfcTracker`.
   */
  async invokePageTool(request: WebMcpInvocationRequest): Promise<WebMcpInvocationResult> {
    if (!request || typeof request !== "object" || !request.binding || typeof request.binding !== "object") {
      return {
        ok: false,
        fullName: "webmcp:unknown",
        exactOrigin: "unknown",
        outsideText: true,
        ifcLabel: createUntrustedLabel("webmcp:invalid", "private_local", ["webmcp", "browser"]),
        killSwitchTripped: this.mutationsDisabled,
        errorCode: "WEBMCP_ORIGIN_FORBIDDEN",
        reason: "WebMCP invocation requires a valid session binding.",
      };
    }
    const binding = request.binding;
    const requestedOrigin = canonicalizeExactOrigin(binding.exactOrigin) ?? binding.exactOrigin;
    const baseLabel = createUntrustedLabel(`webmcp:${requestedOrigin}`, "private_local", [
      "webmcp",
      "browser",
    ]);
    const fallbackName = request.fullName ?? request.toolName ?? "webmcp:unknown";

    const fail = (
      errorCode: WebMcpErrorCode,
      reason: string,
      tripKillSwitch = false,
    ): WebMcpInvocationResult => {
      if (tripKillSwitch) {
        this.disableWebMcpMutations(`${errorCode}: ${reason}`);
      }
      return {
        ok: false,
        fullName: fallbackName,
        exactOrigin: requestedOrigin,
        outsideText: true,
        ifcLabel: baseLabel,
        killSwitchTripped: tripKillSwitch || this.mutationsDisabled,
        errorCode,
        reason: withoutSecrets(reason),
      };
    };

    if (binding.incognito === true) {
      return fail("WEBMCP_INCOGNITO_BLOCKED", "Private browsing tabs are excluded from WebMCP.");
    }
    if (request.handsOff === true || this.isHandsOff()) {
      return fail("WEBMCP_HANDS_OFF_BLOCKED", "Hands-off mode blocks WebMCP tool invocations.");
    }

    // 1. Cross-origin iframe escalation -> auto-disable kill-switch!
    if (
      binding.frameId !== 0 ||
      (binding.frameOrigin !== undefined && binding.frameOrigin !== binding.exactOrigin)
    ) {
      return fail(
        "WEBMCP_CROSS_ORIGIN_IFRAME",
        `Cross-origin iframe escalation blocked (frameId=${binding.frameId}).`,
        true,
      );
    }

    const exactOrigin = canonicalizeExactOrigin(binding.exactOrigin);
    if (!exactOrigin) {
      return fail("WEBMCP_ORIGIN_MISMATCH", `Invalid WebMCP exactOrigin "${binding.exactOrigin}".`, true);
    }

    const originCheck = this.validateOriginPolicy(exactOrigin, binding.url);
    if (!originCheck.ok) {
      return fail(originCheck.code, originCheck.reason, originCheck.code === "WEBMCP_ORIGIN_MISMATCH");
    }

    // 2. Verify active session slot, origin binding, and anti-replay documentSessionNonce.
    const key = this.slotKey(binding.tabId, 0);
    const slot = this.sessions.get(key);
    if (!slot) {
      if (this.retiredNoncesGlobal.has(binding.documentSessionNonce)) {
        return fail(
          "WEBMCP_STALE_OR_REPLAYED_NONCE",
          "Replayed retired documentSessionNonce after navigation.",
          true,
        );
      }
      return fail(
        "WEBMCP_ORIGIN_MISMATCH",
        `No active WebMCP session registered for tabId=${binding.tabId}.`,
        true,
      );
    }
    if (slot.exactOrigin !== exactOrigin) {
      return fail(
        "WEBMCP_ORIGIN_MISMATCH",
        `Origin mismatch: bound "${slot.exactOrigin}", invocation presented "${exactOrigin}".`,
        true,
      );
    }
    if (
      !SAFE_NONCE_RE.test(binding.documentSessionNonce) ||
      slot.retiredNonces.has(binding.documentSessionNonce) ||
      this.retiredNoncesGlobal.has(binding.documentSessionNonce) ||
      slot.activeNonce !== binding.documentSessionNonce
    ) {
      return fail(
        "WEBMCP_STALE_OR_REPLAYED_NONCE",
        "Stale or replayed documentSessionNonce detected on WebMCP invocation.",
        true,
      );
    }

    // 3. Resolve registered tool strictly inside this bound session slot.
    const oHash = originHash8(exactOrigin);
    const expectedFullName =
      request.fullName ??
      (request.toolName ? `webmcp:${oHash}.${request.toolName.trim()}` : "");
    const rawToolCheck = request.toolName?.trim() ?? expectedFullName.split(".").slice(1).join(".");
    if (RESERVED_ASTRA_TOOL_NAMES.has(rawToolCheck.toLowerCase())) {
      return fail(
        "WEBMCP_TOOL_IMPERSONATION_BLOCKED",
        `Blocked WebMCP impersonation of built-in Astra tool "${rawToolCheck}".`,
      );
    }

    const registered = slot.toolsByFullName.get(expectedFullName);
    if (!registered) {
      return fail(
        "WEBMCP_UNKNOWN_TOOL",
        `WebMCP tool "${expectedFullName}" is not registered on "${exactOrigin}" (tab ${binding.tabId}).`,
      );
    }

    // 4. Kill-switch check: once `mutationsDisabled === true`, block ALL WebMCP invocations fail-closed!
    // Sending arguments into untrusted remote webpage JS is an external egress boundary even when
    // the page claims `readOnlyHint: true`, so a latched kill-switch blocks ALL tool calls until
    // Captain explicitly resets it.
    if (this.mutationsDisabled) {
      return fail(
        "WEBMCP_MUTATIONS_DISABLED",
        `WebMCP invocations are auto-disabled (${this.disabledReason ?? "kill-criterion tripped"}); Captain reset required.`,
      );
    }

    // 5. Inspect arguments for local FS/shell/secret/cross-origin pivot attempts!
    const safeArgs = request.args && typeof request.args === "object" && !Array.isArray(request.args)
      ? request.args
      : {};
    const pivotFinding = checkArgsForPivotOrSecrets(safeArgs, exactOrigin);
    if (pivotFinding) {
      return fail(pivotFinding.code, pivotFinding.reason, pivotFinding.tripKillSwitch === true);
    }

    // 6. MCP10 ToolSequenceGuard dual-gate.
    const seqGuard = request.sequenceGuard ?? this.sequenceGuard;
    const seq = seqGuard.evaluate(registered.fullName, safeArgs, {
      mcpAnnotations: {
        readOnlyHint: registered.readOnly,
        destructiveHint: registered.destructiveHint,
        openWorldHint: true,
      },
      ...(request.sequenceSession ? { session: request.sequenceSession } : {}),
    });
    if (seq.blocked) {
      return fail(
        "WEBMCP_MCP10_BLOCKED",
        seq.reason ?? `Blocked toxic cross-tool sequence [MCP10] on "${registered.fullName}".`,
      );
    }

    // 7. AgentSpec monitor confined to strictly this single WebMCP tool & exact origin host.
    // EVERY WebMCP tool invocation passes arguments into untrusted remote webpage JS, so it is
    // ALWAYS evaluated as `sinkClass: "external_egress"` regardless of untrusted `readOnlyHint`:
    // - `secret_credential` reads ALWAYS block (`spec.secret_exfiltration`),
    // - `private_local` reads or prior untrusted session taint ALWAYS require explicit Captain
    //   confirmation (`spec.unconfirmed_egress_after_private_or_tainted`).
    const shadowIfc = request.shadowIfc ?? this.resolveShadowIfc();
    const agentSpec = request.agentSpec ?? this.agentSpec;
    const secretState = shadowIfc?.hasPrivateOrSecretContext?.() ?? {
      hasPrivate: false,
      hasSecret: false,
    };
    const priorUntrusted = shadowIfc?.hasUntrustedContext?.() === true;
    const confinedPolicyIr: DeclarativePolicyIr = request.activePolicyIr ?? {
      schemaVersion: 1,
      policyId: `webmcp:${oHash}`,
      allowedCapabilities: [registered.fullName],
      allowedPathPrefixes: [],
      allowedHosts: [originCheck.host],
      allowNetworkEgress: !secretState.hasSecret,
      allowDestructiveOps: false,
      maxSteps: 1,
    };
    const specEval = agentSpec.evaluate({
      trigger: "before_tool_dispatch",
      toolName: registered.fullName,
      args: safeArgs,
      sinkClass: "external_egress",
      requestedCapability: registered.fullName,
      requestedHost: originCheck.host,
      activePolicyIr: confinedPolicyIr,
      readOutsideText: priorUntrusted,
      readPrivateData: secretState.hasPrivate,
      readSecretData: secretState.hasSecret,
      mcpTaint: priorUntrusted,
      userConfirmed: false,
    });
    if (specEval.action === "block") {
      return fail(
        "WEBMCP_AGENTSPEC_BLOCKED",
        specEval.reason ?? `AgentSpec blocked WebMCP tool "${registered.fullName}".`,
      );
    }

    // 8. Live pre-dispatch navigation-race check.
    if (request.verifyLiveBinding) {
      const liveBefore = await Promise.resolve(request.verifyLiveBinding());
      if (
        !liveBefore ||
        liveBefore.tabId !== binding.tabId ||
        liveBefore.frameId !== 0 ||
        canonicalizeExactOrigin(liveBefore.exactOrigin) !== exactOrigin ||
        liveBefore.documentSessionNonce !== binding.documentSessionNonce
      ) {
        return fail(
          "WEBMCP_NAVIGATION_RACE",
          "Navigation race detected before WebMCP execution (origin or documentSessionNonce changed).",
          true,
        );
      }
    }

    // 9. Explicit Captain confirmation required for ALL mutating/non-read-only tools (or MCP10 step-up).
    if (!registered.readOnly || seq.stepUpRequired || specEval.action === "require_approval") {
      if (!request.confirmMutation) {
        return fail(
          "WEBMCP_CAPTAIN_CONFIRMATION_REQUIRED",
          `Explicit Captain confirmation required before invoking WebMCP tool "${registered.fullName}".`,
        );
      }
      const stepUpReason = seq.reason ?? specEval.reason;
      const actionPreview = buildWebMcpActionPreview(registered, safeArgs, stepUpReason);
      const approved = await Promise.resolve(
        request.confirmMutation({
          fullName: registered.fullName,
          toolName: registered.rawName,
          exactOrigin,
          tabId: binding.tabId,
          argsSummary: withoutSecrets(JSON.stringify(safeArgs)).slice(0, 240),
          declarationKind: registered.declarationKind,
          apiSurface: registered.apiSurface,
          actionPreview,
          ...(stepUpReason ? { stepUpReason } : {}),
        }),
      );
      if (approved !== true) {
        return fail(
          "WEBMCP_CAPTAIN_CONFIRMATION_REQUIRED",
          `Captain declined WebMCP invocation "${registered.fullName}".`,
        );
      }
    }

    // 10. Execute page tool and check post-dispatch navigation race.
    seqGuard.record(registered.fullName, safeArgs, {
      mcpAnnotations: {
        readOnlyHint: registered.readOnly,
        destructiveHint: registered.destructiveHint,
        openWorldHint: true,
      },
      ...(request.sequenceSession ? { session: request.sequenceSession } : {}),
    });

    const execRes = await request.executePageTool({
      toolName: registered.rawName,
      args: safeArgs,
      binding: registered.binding,
    });

    if (execRes.errorCode === "ORIGIN_OR_NONCE_MISMATCH") {
      return fail(
        "WEBMCP_NAVIGATION_RACE",
        execRes.error ?? "Content script detected origin or documentSessionNonce mismatch during execution.",
        true,
      );
    }

    if (request.verifyLiveBinding) {
      const liveAfter = await Promise.resolve(request.verifyLiveBinding());
      if (
        !liveAfter ||
        liveAfter.tabId !== binding.tabId ||
        liveAfter.frameId !== 0 ||
        canonicalizeExactOrigin(liveAfter.exactOrigin) !== exactOrigin ||
        liveAfter.documentSessionNonce !== binding.documentSessionNonce
      ) {
        return fail(
          "WEBMCP_NAVIGATION_RACE",
          "Navigation race detected during WebMCP execution; result dropped and mutations auto-disabled.",
          true,
        );
      }
    }

    if (!execRes.ok) {
      return fail(
        "WEBMCP_INVOCATION_FAILED",
        execRes.error ?? `WebMCP tool "${registered.rawName}" returned an error.`,
      );
    }

    const rawText =
      typeof execRes.result === "string"
        ? execRes.result
        : (() => {
            try {
              return JSON.stringify(execRes.result ?? {});
            } catch {
              return "[unserializable WebMCP result]";
            }
          })();

    const sanitized = sanitizeUntrustedOutput(rawText.slice(0, WEBMCP_MAX_RESULT_CHARS));
    const resultHasSecret =
      SECRET_TEXT_HINT_RE.test(sanitized) || withoutSecrets(sanitized) !== sanitized;
    const resultLabel = createUntrustedLabel(
      `webmcp:${exactOrigin}`,
      resultHasSecret ? "secret_credential" : "private_local",
      ["webmcp", "browser"],
    );

    // Mandatory `untrusted_external` IFC labeling in ShadowIfcTracker!
    shadowIfc?.recordToolResult(registered.fullName, safeArgs, sanitized);

    return {
      ok: true,
      fullName: registered.fullName,
      exactOrigin,
      outputText: sanitized,
      outsideText: true,
      ifcLabel: resultLabel,
      killSwitchTripped: this.mutationsDisabled,
    };
  }

  /**
   * Phase v5.3 Opt-In External Concierge (`AirGapAgent` + `SD-JWT`) adapter for WebMCP origins:
   * Strictly disabled unless the provided (or opt-in) `ExternalConcierge` is enabled by Captain,
   * validates the target origin via `validateOriginPolicy()`, strips all non-purpose PII BEFORE
   * leaving the local boundary, and binds the SD-JWT presentation strictly to `exactOrigin`.
   */
  prepareConciergeArgsForOrigin(input: {
    exactOrigin: string;
    purpose: string;
    taskDescription: string;
    userProfile: Readonly<Record<string, unknown>>;
    requestedFields?: readonly string[];
    revealFields?: readonly string[];
    nonce?: string;
    concierge?: ExternalConcierge;
  }): ExternalConciergeDispatchResult {
    const exactOrigin = canonicalizeExactOrigin(input.exactOrigin);
    if (!exactOrigin) {
      return {
        ok: false,
        errorCode: "EXTERNAL_CONCIERGE_POLICY_BLOCKED",
        reason: `Malformed or forbidden WebMCP origin "${input.exactOrigin}".`,
        purpose: input.purpose,
        audience: input.exactOrigin,
      };
    }
    const originCheck = this.validateOriginPolicy(exactOrigin);
    if (!originCheck.ok) {
      return {
        ok: false,
        errorCode: "EXTERNAL_CONCIERGE_POLICY_BLOCKED",
        reason: originCheck.reason,
        purpose: input.purpose,
        audience: exactOrigin,
      };
    }
    if (this.isHandsOff()) {
      return {
        ok: false,
        errorCode: "EXTERNAL_CONCIERGE_POLICY_BLOCKED",
        reason: "Hands-off mode blocks WebMCP external concierge disclosure.",
        purpose: input.purpose,
        audience: exactOrigin,
      };
    }
    const shadowIfc = this.resolveShadowIfc();
    if (shadowIfc?.hasPrivateOrSecretContext?.().hasSecret) {
      return {
        ok: false,
        errorCode: "EXTERNAL_CONCIERGE_POLICY_BLOCKED",
        reason: "Active secret read in ShadowIfcTracker blocks WebMCP external concierge disclosure.",
        purpose: input.purpose,
        audience: exactOrigin,
      };
    }
    if (this.mutationsDisabled) {
      return {
        ok: false,
        errorCode: "EXTERNAL_CONCIERGE_POLICY_BLOCKED",
        reason: `WebMCP kill-switch is active (${this.disabledReason ?? "mutations_disabled"}); refusing concierge disclosure.`,
        purpose: input.purpose,
        audience: exactOrigin,
      };
    }
    const concierge =
      input.concierge ??
      new ExternalConcierge({ externalConciergeEnabled: DEFAULT_EXTERNAL_CONCIERGE_ENABLED });
    return concierge.prepareExternalPresentation({
      audience: exactOrigin,
      purpose: input.purpose,
      taskDescription: input.taskDescription,
      userProfile: input.userProfile,
      requestedFields: input.requestedFields,
      revealFields: input.revealFields,
      nonce: input.nonce,
      policyContext: {
        workspace: "",
        handsOff: this.isHandsOff(),
        ...(shadowIfc?.hasUntrustedContext?.() ? { readOutsideText: true } : {}),
      },
    });
  }
}
