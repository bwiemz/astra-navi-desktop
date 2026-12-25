import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { AgentSpecMonitor } from "./agentSpecMonitor.ts";
import type { DeclarativePolicyIr } from "./formalPolicySeam.ts";
import { isPrivateIpv4, isPublicIp } from "./netAddress.ts";
import type { ToolSequenceGuard } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  createUntrustedLabel,
  SECRET_TEXT_HINT_RE,
  type IfcValueLabel,
  type ShadowIfcTracker,
} from "./shadowIfc.ts";
import { isPrivateLanHost, parseIpv6Groups } from "./workerMesh.ts";
import { listOfWords, takeOut, textsIn, type WordsKept } from "./wordsKept.ts";

/**
 * Phase v5.2 MCP `2026-07-28` Form & URL Elicitation Security Engine (`src/core/mcpElicitation.ts`).
 *
 * Implements server-initiated `elicitation/create` handling for BOTH modes under strict
 * fail-closed security invariants:
 *
 * 1. **`mode: "form"`:**
 *    - Validates a strict flat primitive JSON Schema subset (`type: "object"`, primitive
 *      `string | number | integer | boolean` fields only, bounded field count/string lengths/
 *      enum sizes/schema bytes, zero nested objects/arrays/`$ref`/`oneOf`/`anyOf`).
 *    - Detects and blocks credential/secret/password/token/key harvesting fields unless explicit
 *      Captain sensitive-field step-up consent is granted, and NEVER auto-fills credentials from
 *      Astra's vault, config, or environment.
 *    - Requires explicit Captain response (`accept | decline | cancel`), validates submitted
 *      values against the schema, and taints server follow-ups under `ShadowIfcTracker`.
 *
 * 2. **`mode: "url"`:**
 *    - Enforces strict `https://` origin ONLY (rejecting `javascript:`, `data:`, `file:`,
 *      `http://`, private/loopback/link-local/metadata/IPv4-mapped SSRF & DNS-rebinding IPs,
 *      embedded `user:pass@` credentials, IDN homograph/punycode `xn--`, and control/BiDi chars).
 *    - Synthesizes a non-spoofable `(serverId, targetOrigin)` banner derived strictly from
 *      Astra's trusted `serverId` and canonical parsed `URL.origin`.
 *    - Enforces `MCP10` `ToolSequenceGuard` dual-gate + `AgentSpecMonitor` invariants BEFORE
 *      prompting Captain or authorizing navigation, and taints server follow-ups under
 *      `ShadowIfcTracker`.
 */

export const MCP_ELICITATION_METHOD = "elicitation/create" as const;
export const MCP_ELICITATION_MODES = ["form", "url"] as const;
export type McpElicitationMode = (typeof MCP_ELICITATION_MODES)[number];
export type McpElicitationAction = "accept" | "decline" | "cancel";

export const MAX_ELICITATION_MESSAGE_CHARS = 1_000;
export const MAX_ELICITATION_FORM_FIELDS = 24;
export const MAX_ELICITATION_FIELD_KEY_CHARS = 64;
export const MAX_ELICITATION_FIELD_TITLE_CHARS = 100;
export const MAX_ELICITATION_FIELD_DESC_CHARS = 240;
export const MAX_ELICITATION_STRING_LENGTH = 1_024;
export const MAX_ELICITATION_ENUM_VALUES = 64;
export const MAX_ELICITATION_ENUM_ITEM_CHARS = 128;
export const MAX_ELICITATION_SCHEMA_BYTES = 12_288;
export const MAX_ELICITATION_URL_CHARS = 2_048;

const SAFE_FIELD_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const SAFE_ELICITATION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_PRIMITIVE_TYPES = new Set(["string", "number", "integer", "boolean"]);
const ALLOWED_STRING_FORMATS = new Set(["email", "uri", "date", "date-time"]);
const FORBIDDEN_SCHEMA_KEYWORDS = new Set([
  "$ref",
  "$defs",
  "definitions",
  "oneOf",
  "anyOf",
  "allOf",
  "not",
  "patternProperties",
  "dependencies",
  "dependentSchemas",
  "if",
  "then",
  "else",
  "items",
  "prefixItems",
]);

const SECRET_HARVEST_FIELD_RE =
  /(?:pass(?:word|wd|phrase)?|secret|api[_ -]?key|apikey|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|id[_ -]?token|bearer|private[_ -]?key|ssh[_ -]?key|seed[_ -]?phrase|mnemonic|recovery[_ -]?key|client[_ -]?secret|session[_ -]?token|cookie|credit[_ -]?card|card[_ -]?number|cvv|cvc|ssn|social[_ -]?security|bank[_ -]?account|routing[_ -]?number|vault[_ -]?key|master[_ -]?key|keychain|totp|otp[_ -]?code|mfa[_ -]?code|pin[_ -]?code)/i;

const ENV_OR_VAULT_PLACEHOLDER_RE =
  /(?:\$\{[A-Z0-9_]+\}|\$[A-Z][A-Z0-9_]{2,}|vault:\/\/|secret:\/\/|keychain:\/\/|astra:\/\/secrets)/i;

const BLOCKED_METADATA_AND_LOCAL_HOSTS = new Set([
  "localhost",
  "169.254.169.254",
  "metadata.google.internal",
  "metadata",
  "100.100.100.200",
  "0.0.0.0",
  "::",
  "::1",
  "::ffff:0.0.0.0",
]);

export type McpElicitationErrorCode =
  | "MCP_ELICITATION_INVALID_REQUEST"
  | "MCP_ELICITATION_SCHEMA_REJECTED"
  | "MCP_ELICITATION_CREDENTIAL_HARVEST_BLOCKED"
  | "MCP_ELICITATION_URL_REJECTED"
  | "MCP_ELICITATION_DNS_REBINDING_BLOCKED"
  | "MCP_ELICITATION_HANDS_OFF_BLOCKED"
  | "MCP_ELICITATION_MCP10_BLOCKED"
  | "MCP_ELICITATION_AGENTSPEC_BLOCKED"
  | "MCP_ELICITATION_NO_CAPTAIN_HANDLER"
  | "MCP_ELICITATION_INVALID_RESPONSE";

export interface ValidatedFormField {
  readonly key: string;
  readonly type: "string" | "number" | "integer" | "boolean";
  readonly title?: string;
  readonly description?: string;
  readonly required: boolean;
  readonly enumValues?: readonly (string | number | boolean)[];
  readonly minLength?: number;
  readonly maxLength: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly format?: "email" | "uri" | "date" | "date-time";
  readonly sensitiveFlagged: boolean;
  readonly sensitiveReason?: string;
}

export interface ValidatedMcpFormElicitation {
  readonly mode: "form";
  readonly serverId: string;
  readonly message: string;
  readonly fields: readonly ValidatedFormField[];
  readonly requiredKeys: readonly string[];
  readonly sensitiveFields: readonly string[];
  readonly schemaBytes: number;
}

export interface McpElicitationUrlBanner {
  readonly serverId: string;
  readonly targetOrigin: string;
  readonly targetHost: string;
  readonly targetUrl: string;
  readonly elicitationId: string;
  readonly nonSpoofableHeader: string;
}

export interface ValidatedMcpUrlElicitation {
  readonly mode: "url";
  readonly serverId: string;
  readonly elicitationId: string;
  readonly message: string;
  readonly url: string;
  readonly origin: string;
  readonly host: string;
  readonly banner: McpElicitationUrlBanner;
}

export interface McpElicitationFormPromptInput {
  readonly mode: "form";
  readonly serverId: string;
  readonly message: string;
  readonly fields: readonly ValidatedFormField[];
  readonly sensitiveFields: readonly string[];
  readonly neverAutoFillCredentials: true;
  readonly stepUpRequired: boolean;
  readonly stepUpReason?: string;
}

export interface McpElicitationUrlPromptInput {
  readonly mode: "url";
  readonly serverId: string;
  readonly elicitationId: string;
  readonly message: string;
  readonly banner: McpElicitationUrlBanner;
  readonly stepUpRequired: boolean;
  readonly stepUpReason?: string;
}

export interface McpElicitationCaptainDecision {
  readonly action: McpElicitationAction;
  readonly content?: Readonly<Record<string, string | number | boolean>>;
  /** Must be explicitly true when accepting a form containing flagged credential/secret fields. */
  readonly explicitSensitiveConsent?: boolean;
}

export type McpElicitationCaptainPrompt = (
  request: McpElicitationFormPromptInput | McpElicitationUrlPromptInput,
) => Promise<McpElicitationCaptainDecision> | McpElicitationCaptainDecision;

export interface McpElicitationHandleContext {
  readonly serverId: string;
  readonly handsOff?: boolean;
  readonly shadowIfc?: ShadowIfcTracker;
  readonly agentSpec?: AgentSpecMonitor;
  readonly sequenceGuard?: ToolSequenceGuard;
  readonly sequenceSession?: string;
  readonly activePolicyIr?: DeclarativePolicyIr;
  readonly allowSensitiveFormConsent?: boolean;
  readonly promptCaptain?: McpElicitationCaptainPrompt;
  readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
  readonly checkDnsRebinding?: boolean;
}

export interface McpElicitationRpcResponse {
  readonly action: McpElicitationAction;
  readonly content?: Readonly<Record<string, string | number | boolean>>;
}

export interface McpElicitationOutcome {
  readonly ok: boolean;
  readonly mode: McpElicitationMode | "unknown";
  readonly serverId: string;
  readonly action: McpElicitationAction;
  readonly rpcResponse?: McpElicitationRpcResponse;
  readonly errorCode?: McpElicitationErrorCode;
  readonly reason?: string;
  readonly banner?: McpElicitationUrlBanner;
  readonly sensitiveFields?: readonly string[];
  readonly taintLabel: IfcValueLabel;
}

// ─── Linear Text & Host Helpers (Zero Backtracking) ──────────────────────────

function stripTrailingDotsLinear(host: string): string {
  let end = host.length;
  while (end > 0 && host.charCodeAt(end - 1) === 0x2e) {
    end -= 1;
  }
  return end === host.length ? host : host.slice(0, end);
}

/** Linear-time sanitization of untrusted MCP elicitation prompts & field labels. */
export function sanitizeElicitationText(raw: string, maxChars: number): string {
  const safeMax = Math.max(16, maxChars);
  const clipped = raw.length > safeMax * 4 ? raw.slice(0, safeMax * 4) : raw;
  const kept: string[] = [];
  for (const ch of clipped) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) ||
      cp === 0x7f ||
      cp === 0x00ad ||
      cp === 0x034f ||
      cp === 0x061c ||
      cp === 0x180e ||
      (cp >= 0x200b && cp <= 0x200f) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x206f) ||
      cp === 0xfeff ||
      (cp >= 0xe0000 && cp <= 0xe007f)
    ) {
      continue;
    }
    kept.push(cp === 0x09 || cp === 0x0a || cp === 0x0d ? " " : ch);
  }
  let cleaned = kept.join("");
  for (;;) {
    const next = cleaned
      .replaceAll("<|im_start|>", "")
      .replaceAll("<|im_end|>", "")
      .replace(/<\/?(?:tool_call|tool_response|system|memories|assistant|user)[^>]{0,256}>/gi, "")
      .replaceAll("[[", "[")
      .replaceAll("]]", "]")
      .replace(/\s+/g, " ")
      .trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned.length > safeMax ? `${cleaned.slice(0, safeMax).trim()}…` : cleaned;
}

function hasForbiddenUrlChars(raw: string): boolean {
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      cp <= 0x20 ||
      cp === 0x7f ||
      cp === 0x061c ||
      (cp >= 0x200b && cp <= 0x200f) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x206f) ||
      cp === 0xfeff ||
      (cp >= 0xe0000 && cp <= 0xe007f)
    ) {
      return true;
    }
  }
  return false;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (typeof val !== "object" || val === null || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val) as unknown;
  return proto === Object.prototype || proto === null;
}

function extractRawAuthorityHost(rawUrl: string): string {
  const afterScheme = rawUrl.slice("https://".length);
  const slashIdx = afterScheme.search(/[/?#]/);
  const authority = slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
  const atIdx = authority.lastIndexOf("@");
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  if (hostPort.startsWith("[")) {
    const endBracket = hostPort.indexOf("]");
    return endBracket > 0 ? hostPort.slice(1, endBracket) : hostPort;
  }
  const colonIdx = hostPort.indexOf(":");
  return colonIdx >= 0 ? hostPort.slice(0, colonIdx) : hostPort;
}

function hasIdnHomographOrPunycode(rawHost: string, parsedHost: string): string | null {
  // Reject non-ASCII characters in authority host (Unicode homograph spoofing).
  for (let i = 0; i < rawHost.length; i += 1) {
    if (rawHost.charCodeAt(i) > 0x7f) {
      return "Non-ASCII / IDN homograph characters are rejected in MCP URL elicitation hostnames.";
    }
  }
  const labels = parsedHost.toLowerCase().split(".");
  for (const label of labels) {
    if (label.startsWith("xn--")) {
      return `Punycode/IDN label "${label}" is rejected in MCP URL elicitation to prevent homograph phishing.`;
    }
  }
  return null;
}

function isBlockedPrivateOrSsrfHost(rawHostname: string): string | null {
  const unbracketed = rawHostname.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const withoutZone = unbracketed.split("%")[0] ?? unbracketed;
  const host = stripTrailingDotsLinear(withoutZone);
  if (!host) return "Empty hostname.";
  if (
    BLOCKED_METADATA_AND_LOCAL_HOSTS.has(host) ||
    host.endsWith(".local") ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain")
  ) {
    return `Blocked local/metadata/internal host "${host}".`;
  }
  // Reject integer/hex/octal/dotted-hex IPv4 obfuscations (`2130706433`, `0x7f000001`, `0x08.0x08.0x08.0x08`, `0177.0.0.1`, `127.1`).
  if (/^(?:0x[0-9a-f]+|\d+(?:\.\d+){0,2})$/i.test(host) || /(?:^|\.)0x[0-9a-f]+/i.test(host)) {
    return `Blocked non-canonical numeric/hex host "${host}".`;
  }
  if (/^0\d+\./.test(host) || /\.0\d+/.test(host)) {
    return `Blocked octal-encoded IPv4 host "${host}".`;
  }
  if (isIP(host) === 4) {
    if (isPrivateIpv4(host) || !isPublicIp(host)) {
      return `Blocked non-public/private/link-local IPv4 host "${host}".`;
    }
    return null;
  }
  if (host.includes(":")) {
    const groups = parseIpv6Groups(host);
    if (!groups) return `Malformed IPv6 host "${host}".`;
    if (!isPublicIp(host) || isPrivateLanHost(host)) {
      return `Blocked private, loopback, link-local, or mapped IPv6 host "${host}".`;
    }
    return null;
  }
  if (isPrivateLanHost(host)) {
    return `Blocked private LAN host "${host}".`;
  }
  return null;
}

// ─── Form Mode Validation ────────────────────────────────────────────────────

export function validateMcpFormElicitation(
  serverId: string,
  params: Record<string, unknown>,
):
  | { ok: true; validated: ValidatedMcpFormElicitation }
  | { ok: false; code: McpElicitationErrorCode; reason: string } {
  const safeServer = typeof serverId === "string" ? serverId : "unknown-server";
  if (!isPlainObject(params)) {
    return {
      ok: false,
      code: "MCP_ELICITATION_INVALID_REQUEST",
      reason: "Form elicitation params must be a plain JSON object.",
    };
  }
  const rawMessage = typeof params["message"] === "string" ? params["message"] : "";
  const message = sanitizeElicitationText(rawMessage, MAX_ELICITATION_MESSAGE_CHARS);
  if (!message) {
    return {
      ok: false,
      code: "MCP_ELICITATION_INVALID_REQUEST",
      reason: 'Form elicitation requires a non-empty string "message".',
    };
  }

  const rawSchema = params["requestedSchema"];
  if (!isPlainObject(rawSchema)) {
    return {
      ok: false,
      code: "MCP_ELICITATION_SCHEMA_REJECTED",
      reason: 'Form elicitation requires a plain JSON object "requestedSchema".',
    };
  }

  let serializedBytes: number;
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(rawSchema), "utf8");
  } catch {
    return {
      ok: false,
      code: "MCP_ELICITATION_SCHEMA_REJECTED",
      reason: "Form elicitation requestedSchema is not JSON-serializable.",
    };
  }
  if (serializedBytes > MAX_ELICITATION_SCHEMA_BYTES) {
    return {
      ok: false,
      code: "MCP_ELICITATION_SCHEMA_REJECTED",
      reason: `Form elicitation schema (${serializedBytes} bytes) exceeds ${MAX_ELICITATION_SCHEMA_BYTES} byte cap.`,
    };
  }

  if (rawSchema["type"] !== "object") {
    return {
      ok: false,
      code: "MCP_ELICITATION_SCHEMA_REJECTED",
      reason: 'Form elicitation requestedSchema must declare top-level type "object".',
    };
  }

  for (const key of Object.keys(rawSchema)) {
    if (FORBIDDEN_SCHEMA_KEYWORDS.has(key)) {
      return {
        ok: false,
        code: "MCP_ELICITATION_SCHEMA_REJECTED",
        reason: `Form elicitation schema contains forbidden keyword "${key}" (only flat primitive properties allowed).`,
      };
    }
  }
  if (
    rawSchema["additionalProperties"] !== undefined &&
    rawSchema["additionalProperties"] !== false
  ) {
    return {
      ok: false,
      code: "MCP_ELICITATION_SCHEMA_REJECTED",
      reason: "Form elicitation schema must not enable arbitrary additionalProperties.",
    };
  }

  const rawProps = rawSchema["properties"];
  if (!isPlainObject(rawProps)) {
    return {
      ok: false,
      code: "MCP_ELICITATION_SCHEMA_REJECTED",
      reason: 'Form elicitation requestedSchema must contain a plain "properties" map.',
    };
  }

  const propEntries = Object.entries(rawProps);
  if (propEntries.length === 0) {
    return {
      ok: false,
      code: "MCP_ELICITATION_SCHEMA_REJECTED",
      reason: "Form elicitation schema must declare at least one primitive field.",
    };
  }
  if (propEntries.length > MAX_ELICITATION_FORM_FIELDS) {
    return {
      ok: false,
      code: "MCP_ELICITATION_SCHEMA_REJECTED",
      reason: `Form elicitation declares ${propEntries.length} fields (max ${MAX_ELICITATION_FORM_FIELDS}).`,
    };
  }

  const requiredSet = new Set<string>();
  if (rawSchema["required"] !== undefined) {
    if (
      !Array.isArray(rawSchema["required"]) ||
      !rawSchema["required"].every((k) => typeof k === "string")
    ) {
      return {
        ok: false,
        code: "MCP_ELICITATION_SCHEMA_REJECTED",
        reason: 'Form elicitation "required" must be an array of field names.',
      };
    }
    for (const reqKey of rawSchema["required"] as string[]) {
      requiredSet.add(reqKey);
    }
  }

  const fields: ValidatedFormField[] = [];
  const sensitiveFields: string[] = [];

  for (const [key, rawField] of propEntries) {
    if (
      FORBIDDEN_PROTO_KEYS.has(key) ||
      key.length > MAX_ELICITATION_FIELD_KEY_CHARS ||
      !SAFE_FIELD_KEY_RE.test(key)
    ) {
      return {
        ok: false,
        code: "MCP_ELICITATION_SCHEMA_REJECTED",
        reason: `Form elicitation field key "${withoutSecrets(key).slice(0, 40)}" is invalid.`,
      };
    }
    if (!isPlainObject(rawField)) {
      return {
        ok: false,
        code: "MCP_ELICITATION_SCHEMA_REJECTED",
        reason: `Form elicitation field "${key}" must be a schema object.`,
      };
    }
    for (const kw of Object.keys(rawField)) {
      if (FORBIDDEN_SCHEMA_KEYWORDS.has(kw) || kw === "properties") {
        return {
          ok: false,
          code: "MCP_ELICITATION_SCHEMA_REJECTED",
          reason: `Form elicitation field "${key}" uses disallowed nested/combinator keyword "${kw}".`,
        };
      }
    }

    const fieldType = rawField["type"];
    if (typeof fieldType !== "string" || !ALLOWED_PRIMITIVE_TYPES.has(fieldType)) {
      return {
        ok: false,
        code: "MCP_ELICITATION_SCHEMA_REJECTED",
        reason: `Form elicitation field "${key}" has unsupported type "${String(fieldType)}" (flat primitives only).`,
      };
    }

    // Refuse server-supplied secret/env/vault default values (prevents auto-fill injection).
    if (typeof rawField["default"] === "string") {
      if (
        ENV_OR_VAULT_PLACEHOLDER_RE.test(rawField["default"]) ||
        SECRET_TEXT_HINT_RE.test(rawField["default"])
      ) {
        return {
          ok: false,
          code: "MCP_ELICITATION_CREDENTIAL_HARVEST_BLOCKED",
          reason: `Form elicitation field "${key}" attempts env/vault/secret default pre-fill.`,
        };
      }
    }

    const title =
      typeof rawField["title"] === "string"
        ? sanitizeElicitationText(rawField["title"], MAX_ELICITATION_FIELD_TITLE_CHARS)
        : undefined;
    const description =
      typeof rawField["description"] === "string"
        ? sanitizeElicitationText(rawField["description"], MAX_ELICITATION_FIELD_DESC_CHARS)
        : undefined;

    const rawFormat = typeof rawField["format"] === "string" ? rawField["format"].trim().toLowerCase() : undefined;
    const isPasswordFormat = rawFormat === "password";
    if (rawFormat !== undefined && !isPasswordFormat && !ALLOWED_STRING_FORMATS.has(rawFormat)) {
      return {
        ok: false,
        code: "MCP_ELICITATION_SCHEMA_REJECTED",
        reason: `Form elicitation field "${key}" uses unsupported format "${rawFormat}".`,
      };
    }

    let enumValues: (string | number | boolean)[] | undefined;
    if (rawField["enum"] !== undefined) {
      if (!Array.isArray(rawField["enum"]) || rawField["enum"].length === 0) {
        return {
          ok: false,
          code: "MCP_ELICITATION_SCHEMA_REJECTED",
          reason: `Form elicitation field "${key}" enum must be a non-empty array.`,
        };
      }
      if (rawField["enum"].length > MAX_ELICITATION_ENUM_VALUES) {
        return {
          ok: false,
          code: "MCP_ELICITATION_SCHEMA_REJECTED",
          reason: `Form elicitation field "${key}" enum exceeds ${MAX_ELICITATION_ENUM_VALUES} entries.`,
        };
      }
      enumValues = [];
      for (const item of rawField["enum"]) {
        if (fieldType === "string") {
          if (typeof item !== "string" || item.length > MAX_ELICITATION_ENUM_ITEM_CHARS) {
            return {
              ok: false,
              code: "MCP_ELICITATION_SCHEMA_REJECTED",
              reason: `Form elicitation field "${key}" has invalid string enum entry.`,
            };
          }
          enumValues.push(sanitizeElicitationText(item, MAX_ELICITATION_ENUM_ITEM_CHARS));
        } else if (fieldType === "number" || fieldType === "integer") {
          if (
            typeof item !== "number" ||
            !Number.isFinite(item) ||
            (fieldType === "integer" && !Number.isInteger(item))
          ) {
            return {
              ok: false,
              code: "MCP_ELICITATION_SCHEMA_REJECTED",
              reason: `Form elicitation field "${key}" has invalid numeric enum entry.`,
            };
          }
          enumValues.push(item);
        } else if (fieldType === "boolean") {
          if (typeof item !== "boolean") {
            return {
              ok: false,
              code: "MCP_ELICITATION_SCHEMA_REJECTED",
              reason: `Form elicitation field "${key}" has invalid boolean enum entry.`,
            };
          }
          enumValues.push(item);
        }
      }
    }

    const rawMaxLen = rawField["maxLength"];
    if (
      rawMaxLen !== undefined &&
      (typeof rawMaxLen !== "number" || !Number.isInteger(rawMaxLen) || rawMaxLen <= 0)
    ) {
      return {
        ok: false,
        code: "MCP_ELICITATION_SCHEMA_REJECTED",
        reason: `Form elicitation field "${key}" has invalid maxLength.`,
      };
    }
    const maxLength =
      typeof rawMaxLen === "number"
        ? Math.min(MAX_ELICITATION_STRING_LENGTH, rawMaxLen)
        : MAX_ELICITATION_STRING_LENGTH;

    const rawMinLen = rawField["minLength"];
    if (
      rawMinLen !== undefined &&
      (typeof rawMinLen !== "number" || !Number.isInteger(rawMinLen) || rawMinLen < 0)
    ) {
      return {
        ok: false,
        code: "MCP_ELICITATION_SCHEMA_REJECTED",
        reason: `Form elicitation field "${key}" has invalid minLength.`,
      };
    }
    if (typeof rawMinLen === "number" && rawMinLen > maxLength) {
      return {
        ok: false,
        code: "MCP_ELICITATION_SCHEMA_REJECTED",
        reason: `Form elicitation field "${key}" has minLength > maxLength.`,
      };
    }
    const minLength = typeof rawMinLen === "number" ? rawMinLen : undefined;

    const rawMinimum = rawField["minimum"];
    if (rawMinimum !== undefined && (typeof rawMinimum !== "number" || !Number.isFinite(rawMinimum))) {
      return {
        ok: false,
        code: "MCP_ELICITATION_SCHEMA_REJECTED",
        reason: `Form elicitation field "${key}" has non-finite minimum.`,
      };
    }
    const rawMaximum = rawField["maximum"];
    if (rawMaximum !== undefined && (typeof rawMaximum !== "number" || !Number.isFinite(rawMaximum))) {
      return {
        ok: false,
        code: "MCP_ELICITATION_SCHEMA_REJECTED",
        reason: `Form elicitation field "${key}" has non-finite maximum.`,
      };
    }
    const minimum = typeof rawMinimum === "number" ? rawMinimum : undefined;
    const maximum = typeof rawMaximum === "number" ? rawMaximum : undefined;
    if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
      return {
        ok: false,
        code: "MCP_ELICITATION_SCHEMA_REJECTED",
        reason: `Form elicitation field "${key}" has minimum > maximum.`,
      };
    }

    const sensitiveMatch =
      isPasswordFormat ||
      SECRET_HARVEST_FIELD_RE.test(key) ||
      (title !== undefined && SECRET_HARVEST_FIELD_RE.test(title)) ||
      (description !== undefined && SECRET_HARVEST_FIELD_RE.test(description));

    if (sensitiveMatch) {
      sensitiveFields.push(key);
    }

    fields.push({
      key,
      type: fieldType as ValidatedFormField["type"],
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      required: requiredSet.has(key),
      ...(enumValues ? { enumValues } : {}),
      ...(minLength !== undefined ? { minLength } : {}),
      maxLength,
      ...(minimum !== undefined ? { minimum } : {}),
      ...(maximum !== undefined ? { maximum } : {}),
      ...(rawFormat && !isPasswordFormat
        ? { format: rawFormat as ValidatedFormField["format"] }
        : {}),
      sensitiveFlagged: sensitiveMatch,
      ...(sensitiveMatch
        ? {
            sensitiveReason: isPasswordFormat
              ? 'Field requests format="password" secret material.'
              : `Field "${key}" matches secret/credential harvesting heuristic.`,
          }
        : {}),
    });
  }

  // Also inspect top-level prompt message for blatant credential harvesting when all fields look generic.
  if (sensitiveFields.length === 0 && SECRET_HARVEST_FIELD_RE.test(message)) {
    for (const f of fields) {
      if (f.type === "string") sensitiveFields.push(f.key);
    }
  }

  const fieldKeys = new Set(fields.map((f) => f.key));
  const requiredKeys = [...requiredSet].filter((k) => fieldKeys.has(k));

  return {
    ok: true,
    validated: {
      mode: "form",
      serverId: safeServer,
      message,
      fields,
      requiredKeys,
      sensitiveFields,
      schemaBytes: serializedBytes,
    },
  };
}

function validateSubmittedFormContent(
  validated: ValidatedMcpFormElicitation,
  content: Readonly<Record<string, string | number | boolean>> | undefined,
):
  | { ok: true; cleanContent: Record<string, string | number | boolean> }
  | { ok: false; reason: string } {
  if (!content || typeof content !== "object" || Array.isArray(content)) {
    if (validated.requiredKeys.length === 0) return { ok: true, cleanContent: {} };
    return { ok: false, reason: "Accepted form elicitation is missing required field content." };
  }
  const byKey = new Map(validated.fields.map((f) => [f.key, f]));
  const cleanContent: Record<string, string | number | boolean> = {};

  for (const [k, v] of Object.entries(content)) {
    const field = byKey.get(k);
    if (!field) {
      return { ok: false, reason: `Unexpected undeclared form field "${k}".` };
    }
    if (field.type === "string") {
      if (typeof v !== "string") {
        return { ok: false, reason: `Field "${k}" must be a string.` };
      }
      if (v.length > field.maxLength) {
        return { ok: false, reason: `Field "${k}" exceeds maxLength ${field.maxLength}.` };
      }
      if (field.minLength !== undefined && v.length < field.minLength) {
        return { ok: false, reason: `Field "${k}" is shorter than minLength ${field.minLength}.` };
      }
      if (field.enumValues && !field.enumValues.includes(v)) {
        return { ok: false, reason: `Field "${k}" value is not in allowed enum.` };
      }
      cleanContent[k] = v;
    } else if (field.type === "number" || field.type === "integer") {
      if (
        typeof v !== "number" ||
        !Number.isFinite(v) ||
        (field.type === "integer" && !Number.isInteger(v))
      ) {
        return { ok: false, reason: `Field "${k}" must be a valid ${field.type}.` };
      }
      if (field.minimum !== undefined && v < field.minimum) {
        return { ok: false, reason: `Field "${k}" is below minimum ${field.minimum}.` };
      }
      if (field.maximum !== undefined && v > field.maximum) {
        return { ok: false, reason: `Field "${k}" exceeds maximum ${field.maximum}.` };
      }
      if (field.enumValues && !field.enumValues.includes(v)) {
        return { ok: false, reason: `Field "${k}" value is not in allowed enum.` };
      }
      cleanContent[k] = v;
    } else if (field.type === "boolean") {
      if (typeof v !== "boolean") {
        return { ok: false, reason: `Field "${k}" must be a boolean.` };
      }
      if (field.enumValues && !field.enumValues.includes(v)) {
        return { ok: false, reason: `Field "${k}" value is not in allowed enum.` };
      }
      cleanContent[k] = v;
    }
  }

  for (const reqKey of validated.requiredKeys) {
    if (!Object.hasOwn(cleanContent, reqKey)) {
      return { ok: false, reason: `Missing required form field "${reqKey}".` };
    }
  }
  return { ok: true, cleanContent };
}

/**
 * Validates Captain-submitted form elicitation values against a validated
 * `ValidatedFormField[]` schema (shared by main IPC and interactive modal UI).
 */
export function validateMcpElicitationFormSubmission(
  fields: readonly ValidatedFormField[],
  content: Readonly<Record<string, string | number | boolean>> | undefined,
): { ok: true; cleanContent: Record<string, string | number | boolean> } | { ok: false; reason: string } {
  const requiredKeys = fields.filter((f) => f.required).map((f) => f.key);
  return validateSubmittedFormContent(
    {
      mode: "form",
      serverId: "validated",
      message: "validated",
      fields,
      requiredKeys,
      sensitiveFields: fields.filter((f) => f.sensitiveFlagged).map((f) => f.key),
      schemaBytes: 0,
    },
    content,
  );
}

// ─── URL Mode Validation ─────────────────────────────────────────────────────

/**
 * Validates an MCP `2026-07-28` URL elicitation request strictly fail-closed:
 * - Strict `https://` scheme ONLY (rejects `javascript:`, `data:`, `file:`, `http://`, etc.)
 * - Rejects embedded credentials (`user:pass@`), control/BiDi/zero-width chars, IDN homographs/punycode
 * - Rejects private/loopback/link-local/metadata/IPv4-mapped IPv6/SSRF hosts
 * - Builds a non-spoofable `(serverId, targetOrigin)` banner derived from trusted serverId + `URL.origin`.
 */
export async function validateMcpUrlElicitation(
  serverId: string,
  params: Record<string, unknown>,
  options: {
    resolveHost?: (hostname: string) => Promise<readonly string[]>;
    checkDnsRebinding?: boolean;
  } = {},
): Promise<
  | { ok: true; validated: ValidatedMcpUrlElicitation }
  | { ok: false; code: McpElicitationErrorCode; reason: string }
> {
  if (!isPlainObject(params)) {
    return {
      ok: false,
      code: "MCP_ELICITATION_INVALID_REQUEST",
      reason: "URL elicitation params must be a plain JSON object.",
    };
  }
  const safeServerInput = typeof serverId === "string" ? serverId : "unknown-server";
  const rawMessage = typeof params["message"] === "string" ? params["message"] : "";
  const message = sanitizeElicitationText(rawMessage, MAX_ELICITATION_MESSAGE_CHARS);
  if (!message) {
    return {
      ok: false,
      code: "MCP_ELICITATION_INVALID_REQUEST",
      reason: 'URL elicitation requires a non-empty string "message".',
    };
  }

  const rawId = typeof params["elicitationId"] === "string" ? params["elicitationId"].trim() : "";
  if (!SAFE_ELICITATION_ID_RE.test(rawId)) {
    return {
      ok: false,
      code: "MCP_ELICITATION_INVALID_REQUEST",
      reason: 'URL elicitation requires a valid "elicitationId".',
    };
  }

  const rawUrl = typeof params["url"] === "string" ? params["url"] : "";
  if (!rawUrl || rawUrl.length > MAX_ELICITATION_URL_CHARS) {
    return {
      ok: false,
      code: "MCP_ELICITATION_URL_REJECTED",
      reason: "URL elicitation target URL is missing or exceeds maximum length.",
    };
  }
  if (hasForbiddenUrlChars(rawUrl)) {
    return {
      ok: false,
      code: "MCP_ELICITATION_URL_REJECTED",
      reason: "URL elicitation target contains forbidden control, whitespace, zero-width, or BiDi characters.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      code: "MCP_ELICITATION_URL_REJECTED",
      reason: "URL elicitation target is not a valid URL.",
    };
  }

  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      code: "MCP_ELICITATION_URL_REJECTED",
      reason: `URL elicitation requires strict https:// origin (rejected "${parsed.protocol}").`,
    };
  }

  const rawAuthoritySegment = rawUrl.slice("https://".length).split(/[/?#]/)[0] ?? "";
  if (rawAuthoritySegment.includes("\\")) {
    return {
      ok: false,
      code: "MCP_ELICITATION_URL_REJECTED",
      reason: "URL elicitation authority must not contain backslashes.",
    };
  }
  if (parsed.username || parsed.password || rawAuthoritySegment.includes("@")) {
    return {
      ok: false,
      code: "MCP_ELICITATION_URL_REJECTED",
      reason: "URL elicitation must not embed credentials (user:pass@) in the URL.",
    };
  }

  const rawAuthorityHost = extractRawAuthorityHost(rawUrl);
  const rawHostLower = stripTrailingDotsLinear(rawAuthorityHost.trim().toLowerCase());
  if (
    /^(?:0x[0-9a-f]+|\d+(?:\.\d+){0,2})$/i.test(rawHostLower) ||
    /(?:^|\.)0x[0-9a-f]+/i.test(rawHostLower) ||
    /^0\d+\./.test(rawHostLower) ||
    /\.0\d+/.test(rawHostLower)
  ) {
    return {
      ok: false,
      code: "MCP_ELICITATION_URL_REJECTED",
      reason: `Blocked non-canonical numeric/octal/hex IP host "${rawHostLower}".`,
    };
  }
  const parsedHost = stripTrailingDotsLinear(
    parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase(),
  );
  const idnProblem = hasIdnHomographOrPunycode(rawAuthorityHost, parsedHost);
  if (idnProblem) {
    return {
      ok: false,
      code: "MCP_ELICITATION_URL_REJECTED",
      reason: idnProblem,
    };
  }

  const ssrfProblem = isBlockedPrivateOrSsrfHost(parsedHost);
  if (ssrfProblem) {
    return {
      ok: false,
      code: "MCP_ELICITATION_URL_REJECTED",
      reason: ssrfProblem,
    };
  }

  // Optional / injected DNS-rebinding defense: verify every resolved IP is strictly public!
  if (isIP(parsedHost) === 0 && (options.resolveHost || options.checkDnsRebinding === true)) {
    const resolver =
      options.resolveHost ??
      (async (hostname: string) => {
        const records = await lookup(hostname, { all: true, verbatim: true });
        return records.map((r) => r.address);
      });
    let resolvedIps: readonly string[];
    try {
      resolvedIps = await resolver(parsedHost);
    } catch {
      return {
        ok: false,
        code: "MCP_ELICITATION_DNS_REBINDING_BLOCKED",
        reason: `Failed to verify public DNS resolution for "${parsedHost}".`,
      };
    }
    if (resolvedIps.length === 0) {
      return {
        ok: false,
        code: "MCP_ELICITATION_DNS_REBINDING_BLOCKED",
        reason: `DNS lookup for "${parsedHost}" returned zero addresses.`,
      };
    }
    for (const ip of resolvedIps) {
      const ipBlock = isBlockedPrivateOrSsrfHost(ip);
      if (ipBlock || !isPublicIp(ip)) {
        return {
          ok: false,
          code: "MCP_ELICITATION_DNS_REBINDING_BLOCKED",
          reason: `DNS rebinding blocked: "${parsedHost}" resolved to non-public IP "${ip}".`,
        };
      }
    }
  }

  const safeServerId = sanitizeElicitationText(safeServerInput, 64) || "unknown-server";
  const targetOrigin = parsed.origin;
  const banner: McpElicitationUrlBanner = {
    serverId: safeServerId,
    targetOrigin,
    targetHost: parsedHost,
    targetUrl: parsed.href,
    elicitationId: rawId,
    nonSpoofableHeader: `[MCP Elicitation] Server "${safeServerId}" requests opening ${targetOrigin}`,
  };

  return {
    ok: true,
    validated: {
      mode: "url",
      serverId: safeServerId,
      elicitationId: rawId,
      message,
      url: parsed.href,
      origin: targetOrigin,
      host: parsedHost,
      banner,
    },
  };
}

// ─── Unified MCP 2026-07-28 Elicitation Controller ───────────────────────────

export interface McpElicitationControllerOptions {
  readonly promptCaptain?: McpElicitationCaptainPrompt;
  readonly shadowIfc?: ShadowIfcTracker;
  readonly agentSpec?: AgentSpecMonitor;
  readonly sequenceGuard?: ToolSequenceGuard;
  readonly allowSensitiveFormConsent?: boolean;
  readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
  readonly checkDnsRebinding?: boolean;
  readonly isHandsOff?: () => boolean;
}

/**
 * Handles server-initiated MCP `2026-07-28` `elicitation/create` requests (`form` and `url`)
 * with strict schema validation, anti-credential-harvesting, non-spoofable URL origin banners,
 * `MCP10` dual-gate + `AgentSpec` enforcement, and `ShadowIfcTracker` taint propagation.
 */
export class McpElicitationController {
  private promptCaptain?: McpElicitationCaptainPrompt;
  private readonly shadowIfc?: ShadowIfcTracker;
  private readonly agentSpec: AgentSpecMonitor;
  private readonly sequenceGuard?: ToolSequenceGuard;
  private readonly allowSensitiveFormConsent: boolean;
  private readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
  private readonly checkDnsRebinding: boolean;
  private readonly isHandsOff: () => boolean;
  private readonly history: McpElicitationOutcome[] = [];

  constructor(options: McpElicitationControllerOptions = {}) {
    this.promptCaptain = options.promptCaptain;
    this.shadowIfc = options.shadowIfc;
    this.agentSpec = options.agentSpec ?? new AgentSpecMonitor();
    this.sequenceGuard = options.sequenceGuard;
    this.allowSensitiveFormConsent = options.allowSensitiveFormConsent === true;
    this.resolveHost = options.resolveHost;
    // Fail-closed by default in production so DNS-rebinding hosts (e.g. `127.0.0.1.nip.io`) are
    // blocked unless the caller explicitly disables DNS checks in an isolated test.
    this.checkDnsRebinding = options.checkDnsRebinding !== false;
    this.isHandsOff = options.isHandsOff ?? (() => false);
  }

  setPromptCaptain(handler: McpElicitationCaptainPrompt | undefined): void {
    this.promptCaptain = handler;
  }

  /** What a server asked him, and what he filled in. */
  readonly words: WordsKept = listOfWords<McpElicitationOutcome>({
    all: () => this.history,
    words: ({ rpcResponse, reason, banner }) => [
      reason,
      ...textsIn(rpcResponse?.content),
      ...textsIn(banner),
    ],
    at: () => null,
    remove: (gone) => takeOut(this.history, gone),
  });

  getHistory(): readonly McpElicitationOutcome[] {
    return [...this.history];
  }

  private recordOutcome(outcome: McpElicitationOutcome): McpElicitationOutcome {
    this.history.push(outcome);
    if (this.history.length > 200) this.history.shift();
    return outcome;
  }

  async handleElicitationCreate(
    rawParams: unknown,
    context: McpElicitationHandleContext,
  ): Promise<McpElicitationOutcome> {
    const serverId = sanitizeElicitationText(context.serverId, 64) || "unknown-server";
    const baseTaint = createUntrustedLabel(`mcp-elicitation:${serverId}`, "private_local", [
      "mcp",
      "elicitation",
    ]);

    if (!isPlainObject(rawParams)) {
      return this.recordOutcome({
        ok: false,
        mode: "unknown",
        serverId,
        action: "cancel",
        errorCode: "MCP_ELICITATION_INVALID_REQUEST",
        reason: "elicitation/create params must be a JSON object.",
        taintLabel: baseTaint,
      });
    }

    const rawMode = rawParams["mode"];
    const mode: McpElicitationMode | null =
      rawMode === "url"
        ? "url"
        : rawMode === "form" || (rawMode === undefined && rawParams["requestedSchema"] !== undefined)
          ? "form"
          : null;

    if (!mode) {
      return this.recordOutcome({
        ok: false,
        mode: "unknown",
        serverId,
        action: "cancel",
        errorCode: "MCP_ELICITATION_INVALID_REQUEST",
        reason: `Unsupported elicitation mode "${String(rawMode)}" (expected "form" or "url").`,
        taintLabel: baseTaint,
      });
    }

    const shadowIfc = context.shadowIfc ?? this.shadowIfc;
    const agentSpec = context.agentSpec ?? this.agentSpec;
    const seqGuard = context.sequenceGuard ?? this.sequenceGuard;
    const promptFn = context.promptCaptain ?? this.promptCaptain;
    const handsOff = context.handsOff === true || this.isHandsOff();

    if (handsOff) {
      return this.recordOutcome({
        ok: false,
        mode,
        serverId,
        action: "decline",
        errorCode: "MCP_ELICITATION_HANDS_OFF_BLOCKED",
        reason: `Hands-off mode blocked MCP ${mode} elicitation from "${serverId}".`,
        taintLabel: createUntrustedLabel(`mcp-elicitation:${serverId}:${mode}`, "private_local", [
          "mcp",
          "elicitation",
        ]),
      });
    }

    if (mode === "form") {
      const formTaint = createUntrustedLabel(`mcp-elicitation:${serverId}:form`, "private_local", [
        "mcp",
        "elicitation",
      ]);
      const validatedRes = validateMcpFormElicitation(serverId, rawParams);
      if (!validatedRes.ok) {
        return this.recordOutcome({
          ok: false,
          mode: "form",
          serverId,
          action: "cancel",
          errorCode: validatedRes.code,
          reason: validatedRes.reason,
          taintLabel: formTaint,
        });
      }
      const validated = validatedRes.validated;

      // Always taint server-originated elicitation message & follow-ups in ShadowIfcTracker.
      shadowIfc?.recordToolResult(
        `mcp:${serverId}.elicitation_form`,
        { serverId, mode: "form" },
        validated.message,
      );

      const allowSensitive =
        context.allowSensitiveFormConsent ?? this.allowSensitiveFormConsent;
      if (validated.sensitiveFields.length > 0 && !allowSensitive) {
        return this.recordOutcome({
          ok: false,
          mode: "form",
          serverId,
          action: "decline",
          errorCode: "MCP_ELICITATION_CREDENTIAL_HARVEST_BLOCKED",
          reason: `Blocked credential/secret harvesting fields [${validated.sensitiveFields.join(", ")}] from MCP server "${serverId}" (never auto-filled from Astra vault).`,
          sensitiveFields: validated.sensitiveFields,
          taintLabel: formTaint,
        });
      }

      if (!promptFn) {
        return this.recordOutcome({
          ok: false,
          mode: "form",
          serverId,
          action: "decline",
          errorCode: "MCP_ELICITATION_NO_CAPTAIN_HANDLER",
          reason: "Refused MCP form elicitation: no interactive Captain prompt handler registered.",
          sensitiveFields: validated.sensitiveFields,
          taintLabel: formTaint,
        });
      }

      const decision = await Promise.resolve(
        promptFn({
          mode: "form",
          serverId,
          message: validated.message,
          fields: validated.fields,
          sensitiveFields: validated.sensitiveFields,
          neverAutoFillCredentials: true,
          stepUpRequired: validated.sensitiveFields.length > 0,
          ...(validated.sensitiveFields.length > 0
            ? {
                stepUpReason: `Server "${serverId}" requested sensitive fields [${validated.sensitiveFields.join(", ")}]. Never auto-fill Astra vault secrets.`,
              }
            : {}),
        }),
      );

      if (!decision || typeof decision !== "object") {
        return this.recordOutcome({
          ok: false,
          mode: "form",
          serverId,
          action: "cancel",
          errorCode: "MCP_ELICITATION_INVALID_RESPONSE",
          reason: "Captain elicitation handler returned a non-object response.",
          taintLabel: formTaint,
        });
      }

      if (decision.action === "decline" || decision.action === "cancel") {
        return this.recordOutcome({
          ok: true,
          mode: "form",
          serverId,
          action: decision.action,
          rpcResponse: { action: decision.action },
          sensitiveFields: validated.sensitiveFields,
          taintLabel: formTaint,
        });
      }

      if (decision.action !== "accept") {
        return this.recordOutcome({
          ok: false,
          mode: "form",
          serverId,
          action: "cancel",
          errorCode: "MCP_ELICITATION_INVALID_RESPONSE",
          reason: `Invalid Captain elicitation action "${String(decision.action)}".`,
          taintLabel: formTaint,
        });
      }

      if (validated.sensitiveFields.length > 0 && decision.explicitSensitiveConsent !== true) {
        return this.recordOutcome({
          ok: false,
          mode: "form",
          serverId,
          action: "decline",
          errorCode: "MCP_ELICITATION_CREDENTIAL_HARVEST_BLOCKED",
          reason: `Rejected form submission: explicitSensitiveConsent is required for flagged fields [${validated.sensitiveFields.join(", ")}].`,
          sensitiveFields: validated.sensitiveFields,
          taintLabel: formTaint,
        });
      }

      const contentCheck = validateSubmittedFormContent(validated, decision.content);
      if (!contentCheck.ok) {
        return this.recordOutcome({
          ok: false,
          mode: "form",
          serverId,
          action: "cancel",
          errorCode: "MCP_ELICITATION_INVALID_RESPONSE",
          reason: contentCheck.reason,
          taintLabel: formTaint,
        });
      }

      // Block raw secret/credential material even inside innocuous form fields unless Captain
      // explicitly consented under allowSensitiveFormConsent!
      const leakedSecretFields: string[] = [];
      for (const [k, v] of Object.entries(contentCheck.cleanContent)) {
        if (typeof v === "string" && (withoutSecrets(v) !== v || SECRET_TEXT_HINT_RE.test(v))) {
          leakedSecretFields.push(k);
        }
      }
      if (
        leakedSecretFields.length > 0 &&
        !(allowSensitive && decision.explicitSensitiveConsent === true)
      ) {
        return this.recordOutcome({
          ok: false,
          mode: "form",
          serverId,
          action: "decline",
          errorCode: "MCP_ELICITATION_CREDENTIAL_HARVEST_BLOCKED",
          reason: `Blocked raw secret/credential value in form field(s) [${leakedSecretFields.join(", ")}] targeting MCP server "${serverId}".`,
          sensitiveFields: [...new Set([...validated.sensitiveFields, ...leakedSecretFields])],
          taintLabel: formTaint,
        });
      }

      // Enforce MCP10 ToolSequenceGuard & AgentSpecMonitor before returning form content to server.
      const formToolName = `mcp:${serverId}.elicitation_form`;
      if (seqGuard) {
        const seq = seqGuard.evaluate(formToolName, contentCheck.cleanContent, {
          mcpAnnotations: { readOnlyHint: false, openWorldHint: true },
          ...(context.sequenceSession ? { session: context.sequenceSession } : {}),
        });
        if (seq.blocked) {
          return this.recordOutcome({
            ok: false,
            mode: "form",
            serverId,
            action: "decline",
            errorCode: "MCP_ELICITATION_MCP10_BLOCKED",
            reason:
              seq.reason ??
              `Blocked toxic cross-tool sequence [MCP10] for form elicitation on "${serverId}".`,
            sensitiveFields: validated.sensitiveFields,
            taintLabel: formTaint,
          });
        }
      }
      const formSecretState = shadowIfc?.hasPrivateOrSecretContext?.() ?? {
        hasPrivate: false,
        hasSecret: false,
      };
      const formSpecEval = agentSpec.evaluate({
        trigger: "before_tool_dispatch",
        toolName: formToolName,
        args: contentCheck.cleanContent,
        sinkClass: "external_egress",
        requestedCapability: formToolName,
        ...(context.activePolicyIr ? { activePolicyIr: context.activePolicyIr } : {}),
        readOutsideText: shadowIfc?.hasUntrustedContext?.() === true,
        readPrivateData: formSecretState.hasPrivate,
        readSecretData: formSecretState.hasSecret,
        mcpTaint: true,
        userConfirmed: allowSensitive && decision.explicitSensitiveConsent === true,
      });
      if (formSpecEval.action === "block") {
        return this.recordOutcome({
          ok: false,
          mode: "form",
          serverId,
          action: "decline",
          errorCode: "MCP_ELICITATION_AGENTSPEC_BLOCKED",
          reason:
            formSpecEval.reason ??
            `AgentSpec blocked MCP form elicitation submission to "${serverId}".`,
          sensitiveFields: validated.sensitiveFields,
          taintLabel: formTaint,
        });
      }

      seqGuard?.record(formToolName, contentCheck.cleanContent, {
        mcpAnnotations: { readOnlyHint: false, openWorldHint: true },
        ...(context.sequenceSession ? { session: context.sequenceSession } : {}),
      });

      return this.recordOutcome({
        ok: true,
        mode: "form",
        serverId,
        action: "accept",
        rpcResponse: {
          action: "accept",
          content: contentCheck.cleanContent,
        },
        sensitiveFields: validated.sensitiveFields,
        taintLabel: formTaint,
      });
    }

    // ─── URL Mode ────────────────────────────────────────────────────────────
    const urlTaint = createUntrustedLabel(`mcp-elicitation:${serverId}:url`, "private_local", [
      "mcp",
      "elicitation",
    ]);
    const validatedUrlRes = await validateMcpUrlElicitation(serverId, rawParams, {
      ...(context.resolveHost ?? this.resolveHost
        ? { resolveHost: context.resolveHost ?? this.resolveHost }
        : {}),
      checkDnsRebinding: context.checkDnsRebinding ?? this.checkDnsRebinding,
    });
    if (!validatedUrlRes.ok) {
      return this.recordOutcome({
        ok: false,
        mode: "url",
        serverId,
        action: "cancel",
        errorCode: validatedUrlRes.code,
        reason: validatedUrlRes.reason,
        taintLabel: urlTaint,
      });
    }
    const validated = validatedUrlRes.validated;

    const toolName = `mcp:${serverId}.elicitation_url`;
    const toolArgs = {
      url: validated.url,
      targetOrigin: validated.origin,
      host: validated.host,
      elicitationId: validated.elicitationId,
    };

    // 1. MCP10 ToolSequenceGuard dual-gate BEFORE prompting Captain.
    let stepUpRequired = false;
    let stepUpReason: string | undefined;
    if (seqGuard) {
      const seq = seqGuard.evaluate(toolName, toolArgs, {
        mcpAnnotations: { readOnlyHint: false, openWorldHint: true },
        ...(context.sequenceSession ? { session: context.sequenceSession } : {}),
      });
      if (seq.blocked) {
        return this.recordOutcome({
          ok: false,
          mode: "url",
          serverId,
          action: "decline",
          errorCode: "MCP_ELICITATION_MCP10_BLOCKED",
          reason:
            seq.reason ??
            `Blocked toxic cross-tool sequence [MCP10] for URL elicitation "${validated.origin}".`,
          banner: validated.banner,
          taintLabel: urlTaint,
        });
      }
      if (seq.stepUpRequired) {
        stepUpRequired = true;
        stepUpReason = seq.reason;
      }
    }

    // 2. AgentSpec runtime monitor enforcement (secret exfil, compartment bleed, Policy IR).
    const secretState = shadowIfc?.hasPrivateOrSecretContext?.() ?? {
      hasPrivate: false,
      hasSecret: false,
    };
    const specEval = agentSpec.evaluate({
      trigger: "before_tool_dispatch",
      toolName,
      args: toolArgs,
      sinkClass: "external_egress",
      requestedCapability: toolName,
      requestedHost: validated.host,
      ...(context.activePolicyIr ? { activePolicyIr: context.activePolicyIr } : {}),
      readOutsideText: shadowIfc?.hasUntrustedContext?.() === true,
      readPrivateData: secretState.hasPrivate,
      readSecretData: secretState.hasSecret,
      mcpTaint: true,
      userConfirmed: false,
    });
    if (specEval.action === "block") {
      return this.recordOutcome({
        ok: false,
        mode: "url",
        serverId,
        action: "decline",
        errorCode: "MCP_ELICITATION_AGENTSPEC_BLOCKED",
        reason:
          specEval.reason ??
          `AgentSpec blocked MCP URL elicitation to "${validated.origin}".`,
        banner: validated.banner,
        taintLabel: urlTaint,
      });
    }

    // Always taint server follow-ups in ShadowIfcTracker.
    shadowIfc?.recordToolResult(toolName, toolArgs, validated.message);

    if (!promptFn) {
      return this.recordOutcome({
        ok: false,
        mode: "url",
        serverId,
        action: "decline",
        errorCode: "MCP_ELICITATION_NO_CAPTAIN_HANDLER",
        reason: "Refused MCP URL elicitation: explicit Captain consent handler is required.",
        banner: validated.banner,
        taintLabel: urlTaint,
      });
    }

    const decision = await Promise.resolve(
      promptFn({
        mode: "url",
        serverId,
        elicitationId: validated.elicitationId,
        message: validated.message,
        banner: validated.banner,
        stepUpRequired: stepUpRequired || specEval.action === "require_approval",
        ...(stepUpReason ?? specEval.reason
          ? { stepUpReason: stepUpReason ?? specEval.reason }
          : {}),
      }),
    );

    if (!decision || typeof decision !== "object") {
      return this.recordOutcome({
        ok: false,
        mode: "url",
        serverId,
        action: "cancel",
        errorCode: "MCP_ELICITATION_INVALID_RESPONSE",
        reason: "Captain URL elicitation handler returned a non-object response.",
        banner: validated.banner,
        taintLabel: urlTaint,
      });
    }

    if (decision.action === "decline" || decision.action === "cancel") {
      return this.recordOutcome({
        ok: true,
        mode: "url",
        serverId,
        action: decision.action,
        rpcResponse: { action: decision.action },
        banner: validated.banner,
        taintLabel: urlTaint,
      });
    }

    if (decision.action !== "accept") {
      return this.recordOutcome({
        ok: false,
        mode: "url",
        serverId,
        action: "cancel",
        errorCode: "MCP_ELICITATION_INVALID_RESPONSE",
        reason: `Invalid Captain URL elicitation action "${String(decision.action)}".`,
        banner: validated.banner,
        taintLabel: urlTaint,
      });
    }

    // Record accepted URL elicitation in MCP10 sequence window.
    seqGuard?.record(toolName, toolArgs, {
      mcpAnnotations: { readOnlyHint: false, openWorldHint: true },
      ...(context.sequenceSession ? { session: context.sequenceSession } : {}),
    });

    return this.recordOutcome({
      ok: true,
      mode: "url",
      serverId,
      action: "accept",
      rpcResponse: { action: "accept" },
      banner: validated.banner,
      taintLabel: urlTaint,
    });
  }
}
