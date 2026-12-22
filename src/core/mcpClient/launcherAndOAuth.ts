import { basename as pathBasename, win32 as win32Path } from "node:path";
import { z } from "zod";
import { isPrivateIpv4 } from "../netAddress.ts";
import { isPrivateLanHost } from "../workerMesh.ts";
import {
  BLOCKED_METADATA_HOSTS,
  EXACT_NPM_VERSION_RE,
  EXACT_PYTHON_PIN_RE,
  LAUNCHER_PREFIX_BINARIES,
  NODE_EPHEMERAL_RUNNERS,
  POSIX_SHELL_BINARIES,
  WINDOWS_SHELL_BINARIES,
} from "./constants.ts";
import type { McpLauncherFinding, McpLauncherValidationResult } from "./types.ts";

function normalizeBinaryName(command: string): string {
  const trimmed = command.trim();
  const winBase = win32Path.basename(trimmed);
  const base = pathBasename(winBase).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com|ps1)$/i, "");
}

function isPinnedNpmSpecifier(spec: string): boolean {
  const trimmed = spec.trim();
  if (!trimmed || trimmed.startsWith("-")) return false;
  if (/^(?:https?:|git\+|file:|github:|gitlab:)/i.test(trimmed)) {
    const hashIdx = trimmed.lastIndexOf("#");
    return hashIdx > 0 && /^[0-9a-f]{40}$/i.test(trimmed.slice(hashIdx + 1));
  }
  const searchFrom = trimmed.startsWith("@") ? trimmed.indexOf("/") + 1 : 0;
  if (trimmed.startsWith("@") && searchFrom <= 0) return false;
  const atIdx = trimmed.indexOf("@", searchFrom);
  if (atIdx <= searchFrom) return false;
  const version = trimmed.slice(atIdx + 1);
  return EXACT_NPM_VERSION_RE.test(version);
}

function isPinnedPythonSpecifier(spec: string): boolean {
  const trimmed = spec.trim();
  if (!trimmed || trimmed.startsWith("-")) return false;
  if (/^(?:https?:|git\+)/i.test(trimmed)) {
    const atIdx = trimmed.lastIndexOf("@");
    return atIdx > 0 && /^[0-9a-f]{40}$/i.test(trimmed.slice(atIdx + 1));
  }
  return EXACT_PYTHON_PIN_RE.test(trimmed);
}

/**
 * Validates stdio MCP launcher commands against OWASP MCP04/MCP05 risks:
 * - Blocks shell wrappers (`sh -c`, `bash -c`, `cmd /c`, `powershell -Command`, etc.)
 * - Blocks unpinned `npx -y` / `npx` / `uvx` / `bunx` / `pnpx` package executions
 * - Allows opt-in override ONLY when `allowUnsafeLauncher: true` is explicitly set,
 *   surfacing explicit risk warnings for every bypassed finding.
 */
export function validateMcpStdioLauncher(
  command: string,
  args: readonly string[] = [],
  options: { allowUnsafeLauncher?: boolean } = {},
): McpLauncherValidationResult {
  const violations: McpLauncherFinding[] = [];
  let bin = normalizeBinaryName(command);
  let effectiveArgs = [...args];

  // Unwrap `env KEY=VAL <cmd> ...` or privilege wrappers so `env bash -c` cannot evade checks.
  if (LAUNCHER_PREFIX_BINARIES.has(bin)) {
    if (bin !== "env") {
      violations.push({
        code: "MCP_PRIVILEGE_WRAPPER",
        severity: "critical",
        message: `Stdio MCP server uses privilege wrapper "${bin}" (blocked by default; MCP02/MCP05).`,
        remediation: "Run MCP servers as an unprivileged local executable without sudo/pkexec/doas.",
      });
    }
    let idx = 0;
    while (idx < effectiveArgs.length) {
      const tok = effectiveArgs[idx] ?? "";
      if (tok === "--") {
        idx += 1;
        break;
      }
      if (tok.startsWith("-") || (bin === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok))) {
        idx += 1;
        continue;
      }
      break;
    }
    if (idx < effectiveArgs.length) {
      bin = normalizeBinaryName(effectiveArgs[idx] ?? "");
      effectiveArgs = effectiveArgs.slice(idx + 1);
    }
  }

  if (POSIX_SHELL_BINARIES.has(bin)) {
    const usesInlineExec = effectiveArgs.some((arg) => /^-[A-Za-z]*c$/.test(arg));
    violations.push({
      code: "MCP_SHELL_WRAPPER",
      severity: "critical",
      message: usesInlineExec
        ? `Stdio MCP server invokes shell wrapper "${bin} -c" (blocked by default; OWASP MCP05).`
        : `Stdio MCP server spawns interactive/shell interpreter "${bin}" directly (blocked by default; OWASP MCP05).`,
      remediation:
        'Configure the direct executable path (e.g. "node", "python3", or a pinned binary) without shell wrappers, or set allowUnsafeLauncher: true with explicit review.',
    });
  } else if (WINDOWS_SHELL_BINARIES.has(bin)) {
    const usesInlineExec = effectiveArgs.some((arg) =>
      /^(?:\/[ck]|-(?:c|command|encodedcommand|enc))$/i.test(arg),
    );
    violations.push({
      code: "MCP_SHELL_WRAPPER",
      severity: "critical",
      message: usesInlineExec
        ? `Stdio MCP server invokes Windows shell wrapper "${bin}" with command execution flag (blocked by default; OWASP MCP05).`
        : `Stdio MCP server spawns Windows shell/script host "${bin}" directly (blocked by default; OWASP MCP05).`,
      remediation:
        'Point the MCP command directly at a native executable (such as "node" or a version-pinned runner) without cmd /c or PowerShell wrappers.',
    });
  } else if (NODE_EPHEMERAL_RUNNERS.has(bin)) {
    const packageSpecs: string[] = [];
    let sawYesFlag = false;
    let foundPositional = false;
    for (let i = 0; i < effectiveArgs.length; i += 1) {
      const tok = effectiveArgs[i] ?? "";
      if (tok === "--") {
        const next = effectiveArgs[i + 1];
        if (next && !foundPositional) {
          packageSpecs.push(next);
        }
        break;
      }
      if (tok === "-y" || tok === "--yes") {
        sawYesFlag = true;
        continue;
      }
      if (tok === "-p" || tok === "--package") {
        const next = effectiveArgs[i + 1];
        if (next) {
          packageSpecs.push(next);
          i += 1;
        }
        continue;
      }
      if (tok.startsWith("--package=")) {
        packageSpecs.push(tok.slice("--package=".length));
        continue;
      }
      if (tok.startsWith("-")) continue;
      if (!foundPositional) {
        // If `-p`/`--package` already pinned the package(s), the positional arg is the bin command inside them.
        if (packageSpecs.length === 0) {
          packageSpecs.push(tok);
        }
        foundPositional = true;
      }
    }
    const unpinned = packageSpecs.filter((spec) => !isPinnedNpmSpecifier(spec));
    if (packageSpecs.length === 0 || unpinned.length > 0) {
      const targetDesc = unpinned.length > 0 ? unpinned.join(", ") : "(missing package specifier)";
      violations.push({
        code: "MCP_UNPINNED_PACKAGE",
        severity: "critical",
        message: `Unpinned ${bin}${sawYesFlag ? " -y" : ""} launcher "${targetDesc}" is blocked by default (OWASP MCP04 supply-chain hygiene).`,
        remediation: `Pin an exact immutable package version (e.g. "${bin} ${unpinned[0] ?? "@scope/server"}@1.2.3") or run a locally installed binary.`,
      });
    }
  } else if (
    bin === "uvx" ||
    (bin === "uv" &&
      ((effectiveArgs[0] === "tool" && effectiveArgs[1] === "run") || effectiveArgs[0] === "run"))
  ) {
    const startIdx =
      bin === "uv" ? (effectiveArgs[0] === "tool" ? 2 : 1) : 0;
    const packageSpecs: string[] = [];
    let foundPositional = false;
    for (let i = startIdx; i < effectiveArgs.length; i += 1) {
      const tok = effectiveArgs[i] ?? "";
      if (tok === "--") {
        const next = effectiveArgs[i + 1];
        if (next && !foundPositional) {
          packageSpecs.push(next);
        }
        break;
      }
      if (tok === "--from" || tok === "--with") {
        const next = effectiveArgs[i + 1];
        if (next) {
          packageSpecs.push(next);
          i += 1;
        }
        continue;
      }
      if (tok.startsWith("--from=")) {
        packageSpecs.push(tok.slice("--from=".length));
        continue;
      }
      if (tok.startsWith("--with=")) {
        packageSpecs.push(tok.slice("--with=".length));
        continue;
      }
      if (tok === "-p" || tok === "--python") {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) continue;
      if (!foundPositional) {
        // If `--from pkg==1.2.3` was already provided, the positional entry is the console script name inside that pinned package.
        if (packageSpecs.length === 0) {
          packageSpecs.push(tok);
        }
        foundPositional = true;
      }
    }
    const unpinned = packageSpecs.filter((spec) => !isPinnedPythonSpecifier(spec));
    if (packageSpecs.length === 0 || unpinned.length > 0) {
      const targetDesc = unpinned.length > 0 ? unpinned.join(", ") : "(missing package specifier)";
      violations.push({
        code: "MCP_UNPINNED_PACKAGE",
        severity: "critical",
        message: `Unpinned uvx launcher "${targetDesc}" is blocked by default (OWASP MCP04 supply-chain hygiene).`,
        remediation: `Pin an exact immutable version (e.g. "uvx ${unpinned[0] ?? "mcp-server"}==1.2.3" or "uvx --from pkg==1.2.3 entry").`,
      });
    }
  }

  if (violations.length === 0) {
    return { ok: true, blocked: false, violations: [], warnings: [] };
  }

  if (options.allowUnsafeLauncher === true) {
    return {
      ok: true,
      blocked: false,
      violations,
      warnings: violations.map(
        (v) => `[UNSAFE LAUNCHER OVERRIDE] ${v.message} (${v.remediation})`,
      ),
    };
  }

  return { ok: false, blocked: true, violations, warnings: [] };
}

// ---------- MCP 2026-07-28 Sampling Rejection & OAuth 2.1 / RFC 8707 (MCP07) ----------

/** True for deprecated/unsafe server-initiated MCP Sampling methods (`sampling/createMessage`, etc.). */
export function isDeprecatedSamplingMethod(method: string): boolean {
  const norm = method.trim().toLowerCase();
  return norm === "sampling/createmessage" || norm.startsWith("sampling/");
}

export const McpOAuthMetadataSchema = z.object({
  issuer: z.string().url().max(512),
  authorizationEndpoint: z.string().url().max(512),
  tokenEndpoint: z.string().url().max(512),
  /** RFC 8707 Resource Indicator URI binding tokens strictly to this MCP server audience. */
  resource: z.string().url().max(512),
  /** OAuth 2.1 requires PKCE with `S256`. */
  codeChallengeMethodsSupported: z.array(z.string().min(1).max(32)).min(1),
  scopes: z.array(z.string().min(1).max(128)).max(32).optional(),
  requireAudienceBinding: z.boolean().default(true),
});

export type McpOAuthMetadata = z.infer<typeof McpOAuthMetadataSchema>;
export type McpOAuthMetadataInput = z.input<typeof McpOAuthMetadataSchema>;

/** Canonicalizes an RFC 8707 resource URI for strict audience comparison. */
export function canonicalizeMcpResourceUri(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const scheme = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const defaultPort =
    (scheme === "https:" && parsed.port === "443") ||
    (scheme === "http:" && parsed.port === "80");
  const portPart = parsed.port && !defaultPort ? `:${parsed.port}` : "";
  const cleanPath = parsed.pathname.replace(/(?<!\/)\/+$/, "") || "/";
  return `${scheme}//${host}${portPart}${cleanPath}`;
}

/** True when an HTTP(S) MCP endpoint sits outside localhost and private RFC1918/LAN addresses. */
export function isRemoteHttpMcpUrl(rawUrl: string): boolean {
  const checked = validateMcpHttpUrl(rawUrl);
  if (!checked.ok) return true;
  const rawHost = checked.url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const host = (rawHost.split("%")[0] ?? rawHost).replace(/(?<!\.)\.+$/, "");
  const mappedV4 = normalizeMappedIpv4(host);
  const isLoopback = mappedV4 === "localhost" || mappedV4 === "127.0.0.1" || host === "::1";
  const isLan = isLoopback || isPrivateLanHost(mappedV4) || isPrivateIpv4(mappedV4);
  return !isLan;
}

/** Decodes a JWT payload segment safely (without verifying signatures) to inspect `aud`/`exp`. */
export function extractJwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replaceAll("-", "+").replaceAll("_", "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const json = Buffer.from(`${b64}${pad}`, "base64").toString("utf8");
    const parsed = JSON.parse(json) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractBearerToken(headers: Record<string, string> | undefined): string | undefined {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization") {
      const m = /^Bearer\s+(.+)$/i.exec(value.trim());
      if (m?.[1]) return m[1].trim();
    }
  }
  return undefined;
}

function hasStaticSessionIdHeader(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((key) => key.toLowerCase() === "mcp-session-id");
}

function isLoopbackHost(url: URL): boolean {
  const rawHost = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const host = (rawHost.split("%")[0] ?? rawHost).replace(/(?<!\.)\.+$/, "");
  const mappedV4 = normalizeMappedIpv4(host);
  return mappedV4 === "localhost" || mappedV4 === "127.0.0.1" || host === "::1";
}

/**
 * Validates OAuth 2.1 + PKCE (`S256`) + RFC 8707 `resource` audience binding metadata
 * for remote HTTP MCP servers (OWASP MCP07 / MCP 2026-07-28).
 */
export function validateMcpOAuthMetadata(
  serverUrl: string,
  metadata: McpOAuthMetadataInput,
  options: { bearerToken?: string; nowSec?: number } = {},
): { ok: true; resource: string } | { ok: false; violations: string[] } {
  const violations: string[] = [];
  const parsedMeta = McpOAuthMetadataSchema.safeParse(metadata);
  if (!parsedMeta.success) {
    return {
      ok: false,
      violations: parsedMeta.error.issues.map((i) => `${i.path.join(".") || "oauth"}: ${i.message}`),
    };
  }
  const meta = parsedMeta.data;

  const serverCheck = validateMcpHttpUrl(serverUrl);
  if (!serverCheck.ok) {
    return { ok: false, violations: [serverCheck.reason] };
  }

  for (const [field, endpoint] of [
    ["issuer", meta.issuer],
    ["authorizationEndpoint", meta.authorizationEndpoint],
    ["tokenEndpoint", meta.tokenEndpoint],
    ["resource", meta.resource],
  ] as const) {
    const check = validateMcpHttpUrl(endpoint);
    if (!check.ok) {
      violations.push(`OAuth ${field} is unsafe: ${check.reason}`);
      continue;
    }
    if (check.url.protocol !== "https:" && !isLoopbackHost(check.url)) {
      violations.push(`OAuth 2.1 ${field} must use https:// (got "${check.url.protocol}").`);
    }
    if (field === "resource" && check.url.hash) {
      violations.push("RFC 8707 resource indicator URI must not contain a fragment (#...).");
    }
  }

  const pkceMethods = meta.codeChallengeMethodsSupported.map((m) => m.trim());
  if (!pkceMethods.includes("S256")) {
    violations.push(
      'OAuth 2.1 requires PKCE with code_challenge_method "S256" (MCP07).',
    );
  }
  if (pkceMethods.length === 1 && pkceMethods[0]?.toLowerCase() === "plain") {
    violations.push('Insecure PKCE method "plain" is forbidden under OAuth 2.1.');
  }

  let canonicalResource = "";
  try {
    canonicalResource = canonicalizeMcpResourceUri(meta.resource);
    const canonicalServer = canonicalizeMcpResourceUri(serverUrl);
    const resourceUrl = new URL(canonicalResource);
    const serverParsed = new URL(canonicalServer);
    const sameOrigin = resourceUrl.origin === serverParsed.origin;
    const resPath = resourceUrl.pathname;
    const srvPath = serverParsed.pathname;
    const pathMatches =
      resPath === "/" || srvPath === resPath || srvPath.startsWith(`${resPath}/`);
    if (!sameOrigin || !pathMatches) {
      violations.push(
        `RFC 8707 resource audience "${canonicalResource}" does not match MCP server endpoint "${canonicalServer}" (prevents cross-server token passthrough).`,
      );
    }
  } catch {
    violations.push("Failed to canonicalize RFC 8707 resource URI.");
  }

  if (options.bearerToken) {
    const claims = extractJwtClaims(options.bearerToken);
    if (claims) {
      const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
      if (typeof claims["exp"] === "number" && claims["exp"] <= nowSec) {
        violations.push("OAuth Bearer JWT token is expired.");
      }
      if (meta.requireAudienceBinding !== false) {
        const rawAud = claims["aud"];
        const audList =
          typeof rawAud === "string"
            ? [rawAud]
            : Array.isArray(rawAud)
              ? rawAud.filter((v): v is string => typeof v === "string")
              : [];
        const normalizedAuds = audList.flatMap((a) => {
          try {
            return [canonicalizeMcpResourceUri(a)];
          } catch {
            return [a];
          }
        });
        if (!canonicalResource || !normalizedAuds.includes(canonicalResource)) {
          violations.push(
            `Bearer JWT "aud" claim does not bind to RFC 8707 resource "${canonicalResource}".`,
          );
        }
      }
    }
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }
  return { ok: true, resource: canonicalResource };
}

/**
 * Validates RFC 9728 Protected Resource Metadata paired with RFC 8414 Authorization Server Metadata
 * discovered from a remote HTTP MCP server.
 */
export function validateProtectedResourceMetadata(
  serverUrl: string,
  prm: Record<string, unknown>,
  authServerMeta: Record<string, unknown>,
  options: { bearerToken?: string; nowSec?: number } = {},
): { ok: true; metadata: McpOAuthMetadata } | { ok: false; violations: string[] } {
  const violations: string[] = [];
  const resource = typeof prm["resource"] === "string" ? prm["resource"] : "";
  const authServers = Array.isArray(prm["authorization_servers"])
    ? prm["authorization_servers"].filter((s): s is string => typeof s === "string")
    : [];
  const issuer = typeof authServerMeta["issuer"] === "string" ? authServerMeta["issuer"] : "";
  const authorizationEndpoint =
    typeof authServerMeta["authorization_endpoint"] === "string"
      ? authServerMeta["authorization_endpoint"]
      : "";
  const tokenEndpoint =
    typeof authServerMeta["token_endpoint"] === "string"
      ? authServerMeta["token_endpoint"]
      : "";
  const codeChallengeMethodsSupported = Array.isArray(
    authServerMeta["code_challenge_methods_supported"],
  )
    ? authServerMeta["code_challenge_methods_supported"].filter(
        (m): m is string => typeof m === "string",
      )
    : [];

  if (!resource) violations.push('RFC 9728 Protected Resource Metadata missing "resource".');
  if (authServers.length === 0) {
    violations.push('RFC 9728 Protected Resource Metadata missing "authorization_servers".');
  } else if (issuer && !authServers.includes(issuer)) {
    violations.push(
      `Authorization server issuer "${issuer}" is not listed in Protected Resource Metadata authorization_servers.`,
    );
  }

  const candidate: McpOAuthMetadataInput = {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    resource,
    codeChallengeMethodsSupported,
    requireAudienceBinding: true,
  };
  const checked = validateMcpOAuthMetadata(serverUrl, candidate, options);
  if (!checked.ok) {
    return { ok: false, violations: [...violations, ...checked.violations] };
  }
  if (violations.length > 0) {
    return { ok: false, violations };
  }
  return { ok: true, metadata: McpOAuthMetadataSchema.parse(candidate) };
}


function normalizeMappedIpv4(host: string): string {
  if (!host.startsWith("::ffff:")) return host;
  const rest = host.slice("::ffff:".length);
  const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
  if (!hexPair) return rest;
  const hi = Number.parseInt(hexPair[1] ?? "0", 16);
  const lo = Number.parseInt(hexPair[2] ?? "0", 16);
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

/** Validates HTTP/SSE MCP endpoint URLs against SSRF / metadata / unencrypted non-LAN targets. */
export function validateMcpHttpUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Invalid MCP endpoint URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Unsupported MCP URL scheme "${parsed.protocol}"; use http or https.` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "MCP URLs must not embed credentials." };
  }
  const rawHost = parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const host = (rawHost.split("%")[0] ?? rawHost).replace(/(?<!\.)\.+$/, "");
  const mappedV4 = normalizeMappedIpv4(host);
  if (
    !host ||
    BLOCKED_METADATA_HOSTS.has(host) ||
    BLOCKED_METADATA_HOSTS.has(mappedV4) ||
    mappedV4.startsWith("169.254.") ||
    mappedV4.startsWith("0.") ||
    host.startsWith("fe80:")
  ) {
    return { ok: false, reason: `Blocked cloud metadata, unspecified, or link-local MCP host "${host}".` };
  }
  const isLoopback =
    mappedV4 === "localhost" || mappedV4 === "127.0.0.1" || host === "::1";
  const isLan = isLoopback || isPrivateLanHost(mappedV4) || isPrivateIpv4(mappedV4);
  if (parsed.protocol === "http:" && !isLan) {
    return {
      ok: false,
      reason: `Plaintext http:// MCP endpoints are restricted to localhost/private LAN (got "${host}").`,
    };
  }
  return { ok: true, url: parsed };
}

export { extractBearerToken, hasStaticSessionIdHeader, isLoopbackHost, normalizeMappedIpv4 };
