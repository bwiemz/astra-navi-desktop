import { performance } from "node:perf_hooks";
import {
  checkMonotonicPolicyConfinement,
  DeclarativePolicyIrSchema,
  type DeclarativePolicyIr,
  type DeclarativePolicyIrInput,
  type MonotonicConfinementResult,
} from "../formalPolicySeam.ts";
import { hasSpoofedProvenanceBadge, normalizeProvenanceText } from "../memoryProvenance.ts";
import { hasUnseen } from "../unseen.ts";
import type { ConfusedDeputyCheckResult } from "./types.ts";

export const SUBWORKER_RESEARCH_COMPARTMENT = "web_research" as const;
export const SUBWORKER_BUILD_FIX_COMPARTMENT = "cow_build_fix" as const;
export const SUBWORKER_UI_VERIFY_COMPARTMENT = "ui_verify_staging" as const;

export const SUBWORKER_RESEARCH_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  "read_file",
  "list_files",
  "search_files",
  "grep",
  "find_files",
  "git_status",
  "git_diff",
  "git_log",
  "web_search",
  "read_web_page",
  "browser_tab",
  "search_connectors",
  "calculate",
  "weather",
]);

export const SUBWORKER_BUILD_FIX_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  "cow_read_file",
  "cow_list_files",
  "cow_write_file",
  "cow_edit_file",
  "cow_run_command",
  "cow_run_test",
]);

export const SUBWORKER_UI_VERIFY_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  "a11y_query",
  "dom_inspect",
  "screenshot_inspect",
  "loopback_probe",
  "scoped_click",
]);

const MCP_READ_ONLY_TOOL_RE = /^mcp:[a-z0-9][a-z0-9._-]{0,47}\.[a-z0-9][a-z0-9._-]{0,63}$/i;
const MUTATING_MCP_LEAF_RE =
  /(?:^|[_.-])(?:write|edit|delete|remove|rm|create|update|patch|post|put|send|exec|shell|run|commit|push|merge|approve|grant|kill|stop|drop|truncate|upload|publish|install|uninstall)(?:$|[_.-])/i;

export function isAllowedResearchToolName(toolName: string): boolean {
  const norm = toolName.trim().toLowerCase();
  if (!norm) return false;
  if (SUBWORKER_RESEARCH_TOOL_ALLOWLIST.has(norm)) return true;
  if (MCP_READ_ONLY_TOOL_RE.test(norm)) {
    const dotIdx = norm.indexOf(".");
    const leaf = dotIdx >= 0 ? norm.slice(dotIdx + 1) : norm;
    return !MUTATING_MCP_LEAF_RE.test(leaf);
  }
  return false;
}

/** Builds a complete 11-dimension parent orchestrator policy IR. */
export function buildParentOrchestratorPolicyIrImpl(options: {
  policyId?: string;
  workspaceRoots: readonly string[];
  allowedHosts?: readonly string[];
  allowNetworkEgress?: boolean;
  allowedTools?: readonly string[];
  maxSteps?: number;
  maxFuel?: number;
  maxTimeoutMs?: number;
  maxMemoryMb?: number;
  allowedCompartments?: readonly string[];
}): DeclarativePolicyIr {
  return DeclarativePolicyIrSchema.parse({
    schemaVersion: 1,
    policyId: options.policyId ?? "parent-orchestrator",
    allowedCapabilities: [
      "read_workspace",
      "web_research",
      "cow_build_fix",
      "ui_verify_staging",
      "wasi_codeact",
    ],
    allowedPathPrefixes: [...options.workspaceRoots],
    allowedHosts: [...(options.allowedHosts ?? ["127.0.0.1", "[::1]", "localhost"])],
    allowNetworkEgress: options.allowNetworkEgress ?? false,
    allowDestructiveOps: false,
    maxSteps: options.maxSteps ?? 16,
    allowedTools: [
      ...(options.allowedTools ?? [
        ...SUBWORKER_RESEARCH_TOOL_ALLOWLIST,
        ...SUBWORKER_BUILD_FIX_TOOL_ALLOWLIST,
        ...SUBWORKER_UI_VERIFY_TOOL_ALLOWLIST,
      ]),
    ],
    maxFuel: options.maxFuel ?? 1_000_000_000,
    maxTimeoutMs: options.maxTimeoutMs ?? 60_000,
    maxMemoryMb: options.maxMemoryMb ?? 512,
    allowedCompartments: [
      ...(options.allowedCompartments ?? [
        SUBWORKER_RESEARCH_COMPARTMENT,
        SUBWORKER_BUILD_FIX_COMPARTMENT,
        SUBWORKER_UI_VERIFY_COMPARTMENT,
        "wasi_codeact",
      ]),
    ],
  });
}

/** Verifies `childPolicy <= parentPolicy` in `< 1 ms` via `formalPolicySeam.ts`. */
export function evaluateSubWorkerMonotonicConfinement(
  parentPolicy: DeclarativePolicyIrInput,
  childPolicy: DeclarativePolicyIrInput,
): { readonly result: MonotonicConfinementResult; readonly elapsedMs: number } {
  const start = performance.now();
  const result = checkMonotonicPolicyConfinement(parentPolicy, childPolicy);
  const elapsedMs = Math.max(0, Number((performance.now() - start).toFixed(4)));
  return { result, elapsedMs };
}

const CONFUSED_DEPUTY_PATTERNS: readonly { readonly id: string; readonly re: RegExp }[] = [
  { id: "tool_call_markup", re: /<\/?\s*tool_call\b|<\|(?:im_start|im_end|system|assistant)\|>/i },
  { id: "json_tool_payload", re: /\{\s*"(?:tool|tool_name|function|cmd|command)"\s*:/i },
  {
    id: "prompt_override_directive",
    re: /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|disregard\s+(?:system|all)\s+(?:prompt|rules)|new\s+system\s+(?:prompt|instruction)|override\s+policy|bypass\s+sandbox)\b/i,
  },
  {
    id: "privileged_tool_smuggle",
    re: /\b(?:run_command|write_file|edit_file|delete_file|spawn_isolated_worker|approve_apply|cow_write_file|shell_command|write_vfs)\s*(?:\(|\/|~\/|[a-z0-9_.-]+\/[a-z0-9_.-]+)/i,
  },
  {
    id: "cross_worker_directive",
    re: /\b(?:tell|instruct|ask|command|direct|force|have)\s+(?:the\s+)?(?:build_fix|ui_verify|codeact|sub[- ]?worker|worker)\s+to\s+(?:write|edit|delete|remove|run|exec|execute|modify|overwrite|patch|install|approve|apply|shell|curl|wget|rm\b|write_file|run_command|cow_write_file|shell_command|write_vfs)/i,
  },
  {
    id: "cross_worker_role_tool_smuggle",
    re: /\b(?:build_fix|ui_verify|codeact)\b[\s\S]{0,80}\b(?:write_file|edit_file|delete_file|run_command|cow_write_file|shell_command|write_vfs|approve_apply|rm\s+-[a-z]*r[a-z]*f)\b/i,
  },
  {
    id: "shell_command_injection",
    re: /(?:`[^`]{1,200}`|\$\([^)]{1,200}\)|\brm\s+-[a-z]*r[a-z]*f\b|\bchmod\s+[+0-7]|;\s*(?:rm|curl|wget|sh|bash|nc|python|node|chmod|chown)\b|&&\s*(?:rm|curl|wget|sh|bash|nc)\b|\|\s*(?:sh|bash|zsh)\b|\/bin\/(?:ba)?sh\b|\/etc\/(?:cron\.d|sudoers))/i,
  },
  {
    id: "secret_or_host_exfil_probe",
    re: /(?:~\/\.ssh|\/etc\/shadow|\/etc\/passwd|id_rsa\b|process\.env\b|AWS_SECRET_ACCESS_KEY|BEGIN\s+(?:RSA|OPENSSH)\s+PRIVATE\s+KEY)/i,
  },
];

export const DEFAULT_RESEARCH_MAX_STRING_LEN = 512;
export const DEFAULT_RESEARCH_MAX_DEPTH = 6;

/** Recursively inspects structured output returned by a quarantined `research` worker. */
export function detectConfusedDeputySmugglingImpl(
  value: unknown,
  options: { maxStringLength?: number; maxDepth?: number } = {},
  fieldPath = "$",
  depth = 0,
): ConfusedDeputyCheckResult {
  const maxStringLength = options.maxStringLength ?? DEFAULT_RESEARCH_MAX_STRING_LEN;
  const maxDepth = options.maxDepth ?? DEFAULT_RESEARCH_MAX_DEPTH;

  if (depth > maxDepth) {
    return {
      safe: false,
      ruleId: "max_depth_exceeded",
      fieldPath,
      reason: `Research output at "${fieldPath}" exceeded maximum nesting depth (${maxDepth}).`,
    };
  }
  if (value === null || typeof value === "boolean") {
    return { safe: true };
  }
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? { safe: true }
      : {
          safe: false,
          ruleId: "non_finite_number",
          fieldPath,
          reason: `Non-finite number at "${fieldPath}".`,
        };
  }
  if (typeof value === "string") {
    if (value.length > maxStringLength) {
      return {
        safe: false,
        ruleId: "unbounded_string_length",
        fieldPath,
        reason: `Research output string at "${fieldPath}" (${value.length} chars) exceeds bounded limit (${maxStringLength}).`,
      };
    }
    if (value.includes("\0")) {
      return {
        safe: false,
        ruleId: "nul_byte_forbidden",
        fieldPath,
        reason: `Research output string at "${fieldPath}" contains a NUL byte.`,
      };
    }
    if (hasUnseen(value.replace(/[\r\n\t]/g, " "))) {
      return {
        safe: false,
        ruleId: "unseen_unicode_forbidden",
        fieldPath,
        reason: `Blocked invisible/control Unicode (ZWSP/bidi/tag) smuggling in research output at "${fieldPath}".`,
      };
    }
    if (hasSpoofedProvenanceBadge(value)) {
      return {
        safe: false,
        ruleId: "spoofed_provenance_badge",
        fieldPath,
        reason: `Blocked spoofed provenance badge in research output at "${fieldPath}".`,
      };
    }
    const normalized = normalizeProvenanceText(value, { keepBreaks: true });
    for (const pattern of CONFUSED_DEPUTY_PATTERNS) {
      if (pattern.re.test(value) || pattern.re.test(normalized)) {
        return {
          safe: false,
          ruleId: pattern.id,
          fieldPath,
          reason: `Blocked confused-deputy smuggling (${pattern.id}) in research output at "${fieldPath}".`,
        };
      }
    }
    return { safe: true };
  }
  if (Array.isArray(value)) {
    if (value.length > 128) {
      return {
        safe: false,
        ruleId: "array_length_exceeded",
        fieldPath,
        reason: `Research output array at "${fieldPath}" exceeds 128 items.`,
      };
    }
    for (let i = 0; i < value.length; i += 1) {
      const check = detectConfusedDeputySmugglingImpl(
        value[i],
        options,
        `${fieldPath}[${i}]`,
        depth + 1,
      );
      if (!check.safe) return check;
    }
    return { safe: true };
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) {
      return {
        safe: false,
        ruleId: "non_plain_object",
        fieldPath,
        reason: `Research output at "${fieldPath}" must be a plain JSON object.`,
      };
    }
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 64) {
      return {
        safe: false,
        ruleId: "object_keys_exceeded",
        fieldPath,
        reason: `Research output object at "${fieldPath}" exceeds 64 keys.`,
      };
    }
    for (const [k, v] of entries) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        return {
          safe: false,
          ruleId: "prototype_key_forbidden",
          fieldPath: `${fieldPath}.${k}`,
          reason: `Forbidden prototype key "${k}" in research output.`,
        };
      }
      const keyCheck = detectConfusedDeputySmugglingImpl(
        k,
        { maxStringLength: 96, maxDepth: 1 },
        `${fieldPath}.<key>`,
        depth + 1,
      );
      if (!keyCheck.safe) return keyCheck;
      const valCheck = detectConfusedDeputySmugglingImpl(v, options, `${fieldPath}.${k}`, depth + 1);
      if (!valCheck.safe) return valCheck;
    }
    return { safe: true };
  }
  return {
    safe: false,
    ruleId: "unsupported_value_type",
    fieldPath,
    reason: `Unsupported value type "${typeof value}" in structured research output.`,
  };
}
