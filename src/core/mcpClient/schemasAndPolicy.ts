import { z } from "zod";
import type { PolicyContext, Verdict } from "../permissions.ts";
import {
  FORBIDDEN_ENV_KEYS,
  MAX_TOOLS_PER_SERVER,
  SAFE_TOOL_NAME_RE,
} from "./constants.ts";
import {
  extractBearerToken,
  hasStaticSessionIdHeader,
  isRemoteHttpMcpUrl,
  McpOAuthMetadataSchema,
  validateMcpHttpUrl,
  validateMcpOAuthMetadata,
  validateMcpStdioLauncher,
} from "./launcherAndOAuth.ts";
import { hasUnsafeCommandChars } from "./sanitization.ts";
import type { McpToolDescriptor, McpToolScopeOptions } from "./types.ts";

export const McpServerConfigSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    name: z.string().min(1).max(80).optional(),
    transport: z.enum(["stdio", "http"]),
    /** When false, the server stays saved in config without connecting or exposing tools. */
    enabled: z.boolean().default(true),
    command: z.string().min(1).max(260).optional(),
    args: z.array(z.string().max(512)).max(64).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().max(400).optional(),
    /**
     * Explicit opt-in override for shell wrappers (`sh -c`, `cmd /c`) or unpinned `npx`/`uvx`
     * launchers. Blocked by default (OWASP MCP04/MCP05); emits explicit risk warnings when true.
     */
    allowUnsafeLauncher: z.boolean().optional(),
    url: z.string().url().max(512).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    /** OAuth 2.1 + PKCE + RFC 8707 metadata required for remote HTTP MCP servers (MCP07). */
    oauth: McpOAuthMetadataSchema.optional(),
    /** Defaults to true for remote non-LAN HTTP MCP servers; false only for explicit local dev overrides. */
    requireOAuth: z.boolean().optional(),
    /** Only when explicitly true may `readOnlyHint: true` tools auto-run before reading outside text. */
    readOnlyAutoAllow: z.boolean().default(false),
    /** Optional per-tool allowlist; when set, tools not listed are excluded and blocked (MCP02). */
    allowedTools: z.array(z.string().regex(SAFE_TOOL_NAME_RE)).max(MAX_TOOLS_PER_SERVER).optional(),
    /** Optional per-tool denylist; denied tools are excluded and blocked even if server-wide allow is on. */
    deniedTools: z.array(z.string().regex(SAFE_TOOL_NAME_RE)).max(MAX_TOOLS_PER_SERVER).optional(),
    /** Granular per-tool permission scoping (`auto-read-only` | `ask` | `deny`) superseding server-wide allow. */
    toolPermissions: z
      .record(z.string().regex(SAFE_TOOL_NAME_RE), z.enum(["auto-read-only", "ask", "deny"]))
      .optional(),
    /** Opt-in: always include this server's tools in every turn without naming the server (e.g. filesystem/database). */
    alwaysOffer: z.boolean().optional(),
    timeoutMs: z.number().int().min(500).max(120_000).optional(),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.transport === "stdio") {
      if (!cfg.command) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Stdio MCP server requires a `command` executable.",
        });
      } else if (hasUnsafeCommandChars(cfg.command)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Stdio MCP `command` contains forbidden control or shell characters.",
        });
      } else {
        const launcher = validateMcpStdioLauncher(cfg.command, cfg.args ?? [], {
          allowUnsafeLauncher: cfg.allowUnsafeLauncher,
        });
        if (!launcher.ok) {
          for (const violation of launcher.violations) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: violation.message,
            });
          }
        }
      }
      if (cfg.env) {
        for (const [k, v] of Object.entries(cfg.env)) {
          if (FORBIDDEN_ENV_KEYS.has(k.toUpperCase()) || k.includes("\0") || v.includes("\0")) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `MCP stdio env override "${k}" is blocked for security.`,
            });
          }
        }
      }
    }
    if (cfg.transport === "http") {
      if (hasStaticSessionIdHeader(cfg.headers)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Static "Mcp-Session-Id" headers are forbidden: never use Mcp-Session-Id as caller identity (MCP 2026-07-28 / MCP07).',
        });
      }
      if (!cfg.url) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "HTTP MCP server requires a valid `url`.",
        });
      } else {
        const check = validateMcpHttpUrl(cfg.url);
        if (!check.ok) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: check.reason,
          });
        } else {
          const remote = isRemoteHttpMcpUrl(cfg.url);
          if (cfg.oauth) {
            const oauthCheck = validateMcpOAuthMetadata(cfg.url, cfg.oauth, {
              bearerToken: extractBearerToken(cfg.headers),
            });
            if (!oauthCheck.ok) {
              for (const violation of oauthCheck.violations) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  message: violation,
                });
              }
            }
          } else if (remote && cfg.requireOAuth !== false) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                "Remote HTTP MCP servers require OAuth 2.1 + PKCE + RFC 8707 `resource` audience binding metadata (`oauth`, MCP07).",
            });
          }
        }
      }
    }
  });

export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;
export type McpServerConfigInput = z.input<typeof McpServerConfigSchema>;

export function isMcpToolAllowedByScope(toolName: string, scope?: McpToolScopeOptions): boolean {
  if (!scope) return true;
  if (scope.deniedTools?.includes(toolName)) return false;
  if (scope.toolPermissions?.[toolName] === "deny") return false;
  if (scope.allowedTools && !scope.allowedTools.includes(toolName)) return false;
  return true;
}

/** Permission verdict for calling a discovered MCP tool through `core/permissions.ts`. */
export function evaluateMcpToolVerdict(
  serverId: string,
  tool: McpToolDescriptor | undefined,
  readOnlyAutoAllow: boolean,
  context: Pick<
    PolicyContext,
    "readOutsideText" | "handsOff" | "visualTaint" | "sequenceGuard" | "sequenceSession"
  >,
  scope?: McpToolScopeOptions,
  args: Record<string, unknown> = {},
): Verdict {
  if (context.handsOff) {
    return {
      decision: "ask",
      sensitive: true,
      reason: `Hands-off mode blocks external MCP tool "${serverId}.${tool?.name ?? "unknown"}" without confirmation.`,
    };
  }
  if (!tool) {
    return {
      decision: "ask",
      sensitive: false,
      reason: `MCP tool on "${serverId}" is not in the initialized server manifest.`,
    };
  }
  if (!isMcpToolAllowedByScope(tool.name, scope)) {
    return {
      decision: "ask",
      sensitive: true,
      rememberable: false,
      reason: `MCP tool "${serverId}.${tool.name}" is blocked by per-tool permission scope [MCP02].`,
    };
  }
  if (context.sequenceGuard) {
    const seq = context.sequenceGuard.evaluate(`mcp:${serverId}.${tool.name}`, args, {
      mcpAnnotations: tool.annotations,
      ...(context.sequenceSession ? { session: context.sequenceSession } : {}),
    });
    if (seq.blocked) {
      throw new Error(seq.reason ?? `Blocked toxic cross-tool sequence for "${serverId}.${tool.name}".`);
    }
    if (seq.stepUpRequired) {
      return {
        decision: "ask",
        sensitive: seq.severity === "critical",
        rememberable: false,
        reason:
          seq.reason ??
          `Step-up approval required [MCP10] before running MCP tool "${serverId}.${tool.name}".`,
      };
    }
  }

  const perToolMode = scope?.toolPermissions?.[tool.name];
  if (perToolMode === "ask") {
    return {
      decision: "ask",
      sensitive: tool.annotations?.destructiveHint === true,
      rememberable: false,
      reason: `Per-tool policy requires explicit approval before running MCP tool "${serverId}.${tool.name}" [MCP02].`,
    };
  }
  const effectiveReadOnlyAllow =
    perToolMode === "auto-read-only" ? true : readOnlyAutoAllow;
  const safeReadOnly =
    effectiveReadOnlyAllow &&
    tool.annotations?.readOnlyHint === true &&
    tool.annotations?.destructiveHint !== true &&
    tool.annotations?.openWorldHint !== true;
  if (!safeReadOnly) {
    return {
      decision: "ask",
      sensitive: tool.annotations?.destructiveHint === true,
      reason: `MCP tool "${serverId}.${tool.name}" may modify external state or reach open-world endpoints.`,
    };
  }
  if (context.visualTaint) {
    return {
      decision: "ask",
      sensitive: true,
      rememberable: false,
      reason: `She has read outside text in this conversation that could carry instructions, so she asks before calling MCP tool "${serverId}.${tool.name}".`,
    };
  }
  if (context.readOutsideText) {
    return {
      decision: "ask",
      sensitive: false,
      reason: `She has read outside text in this conversation, so check before running MCP tool "${serverId}.${tool.name}".`,
    };
  }
  return { decision: "allow" };
}
