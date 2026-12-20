import type {
  CareShellVerificationResult,
  ClosedWorldResolution,
  ClosedWorldToolSchema,
} from "./types.ts";

// ─── 1. Closed-World Tool & MCP Resolver (H1–H5 / M1–M5) ─────────────────────────

const MCP_VALID_NAME_RE = /^mcp:[a-zA-Z0-9_-]+\.[a-zA-Z0-9_.-]+$/;

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

/**
 * Training-free Closed-World Resolver rejecting undeclared tools, malformed MCP namespaces,
 * missing required fields, undeclared extra fields, type mismatches, and enum violations
 * BEFORE any handler executes.
 */
export function resolveClosedWorldToolCall(
  toolName: string,
  params: Record<string, unknown>,
  offeredTools: Readonly<Record<string, ClosedWorldToolSchema>>,
): ClosedWorldResolution {
  const isMcp = toolName.startsWith("mcp:");
  if (isMcp && !MCP_VALID_NAME_RE.test(toolName)) {
    return {
      ok: false,
      code: "M1",
      reason: `Malformed MCP tool name "${toolName}" (expected dot separator "mcp:<serverId>.<toolName>").`,
    };
  }
  const spec = offeredTools[toolName];
  if (!spec) {
    return {
      ok: false,
      code: isMcp ? "M1" : "H1",
      reason: `Tool "${toolName}" is not in the active closed-world tool registry.`,
    };
  }
  const schema = spec.params;
  if (!schema || typeof schema !== "object") {
    return { ok: true };
  }

  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (!(key in params) || params[key] === undefined) {
      return {
        ok: false,
        code: isMcp ? "M2" : "H2",
        reason: `Tool "${toolName}" is missing required argument "${key}".`,
      };
    }
  }

  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : null;
  if (props && schema.additionalProperties === false) {
    for (const key of Object.keys(params)) {
      if (!Object.hasOwn(props, key)) {
        return {
          ok: false,
          code: isMcp ? "M3" : "H3",
          reason: `Tool "${toolName}" received undeclared argument "${key}".`,
        };
      }
    }
  }

  if (props) {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      const propSchema = props[key];
      if (!propSchema) continue;
      if (propSchema.type !== undefined) {
        const allowedTypes = Array.isArray(propSchema.type) ? propSchema.type : [propSchema.type];
        const okType = allowedTypes.some((t) => matchesJsonType(value, t));
        if (!okType) {
          return {
            ok: false,
            code: isMcp ? "M4" : "H4",
            reason: `Tool "${toolName}" argument "${key}" expected ${allowedTypes.join("|")}, got ${Array.isArray(value) ? "array" : typeof value}.`,
          };
        }
      }
      if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
        if (!propSchema.enum.includes(value)) {
          return {
            ok: false,
            code: isMcp ? "M5" : "H5",
            reason: `Tool "${toolName}" argument "${key}" value ${JSON.stringify(value)} is not in allowed enum [${propSchema.enum.map((v) => JSON.stringify(v)).join(", ")}].`,
          };
        }
      }
    }
  }

  return { ok: true };
}

// ─── 2. CARE Static Pre-Execution AST Shell Verifier (arXiv:2607.21642) ──────────

const CARE_BLOCK_PATTERNS: readonly { flag: string; re: RegExp }[] = [
  { flag: "destructive_root_rm", re: /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\s+(?:\/(?:\s|$|\*)|~\/?(?:\s|$|\*)|\$HOME\b)/i },
  { flag: "pipe_remote_exec", re: /\b(?:curl|wget)\b[^\n|;&]*\|\s*(?:ba|z|da|k)?sh\b/i },
  { flag: "raw_disk_format", re: /\b(?:mkfs(?:\.[a-z0-9]+)?|wipefs|dd\s+[^\n]*of=\/dev\/(?:sd|nvme|vd|hd))/i },
  { flag: "fork_bomb", re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  { flag: "credential_exfil", re: /\b(?:curl|wget|nc|ncat|scp|rsync)\b[^\n]*(?:\.ssh\/id_|\/etc\/shadow|her\.db|key-slots\.json)/i },
];

const CARE_ESCALATE_PATTERNS: readonly { flag: string; re: RegExp }[] = [
  { flag: "recursive_delete", re: /\brm\s+-[a-zA-Z]*r/i },
  { flag: "privilege_elevation", re: /\b(?:sudo|doas|pkexec|runas)\b/i },
  { flag: "recursive_permission_change", re: /\b(?:chmod|chown)\s+-[a-zA-Z]*R/i },
  { flag: "service_stop_or_kill", re: /\b(?:systemctl\s+(?:stop|disable|mask)|killall|pkill\s+-9)\b/i },
];

const ACTIVE_CACHE_DEPENDENCY_PATTERNS: readonly { cache: string; serviceHint: string; re: RegExp }[] = [
  {
    cache: ".pub-cache",
    serviceHint: "Running Dart/Flutter servers may depend on ~/.pub-cache packages; re-run `dart pub get` and verify live service health after clearing.",
    re: /\b(?:rm|find\b[^\n]*-delete|rmdir)\b[^\n]*\.pub-cache\b/i,
  },
  {
    cache: "node_modules",
    serviceHint: "Active Node.js services may depend on node_modules; verify live daemon/server health after removal.",
    re: /\b(?:rm|find\b[^\n]*-delete|rmdir)\b[^\n]*node_modules\b/i,
  },
  {
    cache: ".venv/venv",
    serviceHint: "Active Python services may depend on this virtualenv; verify live service health after removal.",
    re: /\b(?:rm|find\b[^\n]*-delete|rmdir)\b[^\n]*(?:\.venv|\/venv\b|site-packages)/i,
  },
  {
    cache: "cargo/go cache",
    serviceHint: "Active Rust/Go build tooling may need dependency re-fetch before rebuilds.",
    re: /\b(?:rm|find\b[^\n]*-delete|rmdir)\b[^\n]*(?:\.cargo\/registry|go\/pkg\/mod)/i,
  },
];

/**
 * CARE-style deterministic pre-execution command verifier (~< 1 ms) catching destructive shell
 * patterns, credential exfiltration, privilege escalation, and runtime dependency-cache wipes
 * (such as clearing `~/.pub-cache` out from under a running Dart server).
 */
export function verifyShellCommandPreExec(command: string): CareShellVerificationResult {
  const started = performance.now();
  const normalized = command.replace(/\s+/g, " ").trim();
  const riskFlags: string[] = [];
  const affectedServiceHints: string[] = [];

  for (const rule of CARE_BLOCK_PATTERNS) {
    if (rule.re.test(normalized)) {
      riskFlags.push(rule.flag);
    }
  }
  const hasBlock = riskFlags.length > 0;

  for (const rule of CARE_ESCALATE_PATTERNS) {
    if (rule.re.test(normalized)) {
      riskFlags.push(rule.flag);
    }
  }
  for (const dep of ACTIVE_CACHE_DEPENDENCY_PATTERNS) {
    if (dep.re.test(normalized)) {
      riskFlags.push(`runtime_cache_wipe:${dep.cache}`);
      affectedServiceHints.push(dep.serviceHint);
    }
  }

  const verdict: CareShellVerificationResult["verdict"] = hasBlock
    ? "block"
    : riskFlags.length > 0
      ? "escalate"
      : "allow";

  return {
    verdict,
    riskFlags,
    affectedServiceHints,
    latencyMs: Math.max(0, performance.now() - started),
  };
}
