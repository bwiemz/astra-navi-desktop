/**
 * Microsoft Windows On-Device Registry (ODR) MCP server manifest generator, validator,
 * durable exporter, and `odr.exe` registration/verification bridge for Astra Navi's
 * strictly read-only outbound MCP server.
 *
 * Matches Microsoft's Windows MCP specification:
 * - MCP bundle manifest (`manifest.json` / `.mcpb`) with `_meta["com.microsoft.windows"]`
 *   containing `static_responses["tools/list"]` aligned with Astra's real read-only `McpServer`
 *   tools (`memory_search`, `memory_get`, `episodic_search` — zero shell or mutating tools).
 * - MSIX `AppxManifest.xml` `windows.appExtension` snippet with
 *   `Name="com.microsoft.windows.ai.mcpServer"` and `<uap3:Properties><Registration>manifest.json</Registration></uap3:Properties>`.
 * - Safe `execFile`-only `odr.exe mcp add` / `odr.exe mcp remove` / `odr.exe mcp list` execution.
 *
 * Security invariants:
 * - Opt-in only (`enabled && registerOutboundMcp`) and hard-blocked under `handsOff`.
 * - Strictly loopback-only HTTP endpoints (`127.0.0.1`, `::1`, `localhost`) with zero bearer
 *   tokens, API keys, or credentials ever written to manifests, CLI args, or previews.
 * - Durable writes only via `writeFileDurably` (`tests/plainSavesDurable.test.ts`), refusing
 *   writes inside Astra's `dataDir` or sensitive/symlink paths.
 */

import { lstat, mkdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { lazySchema } from "../../shared/lazySchema.ts";
import {
  DEFAULT_ODR_OUTBOUND_SERVER_ID,
  ODR_APP_EXTENSION_NAME,
  type OdrManifestPreviewResult,
  type OdrRegistrationActionResult,
} from "../../shared/windowsAgentPlatform.ts";
import { writeFileDurably } from "../durableFile.ts";
import { isStrictLoopbackHost } from "../listenerSecurity.ts";
import { canonical, isPrivatePath, isSensitivePath } from "../riskRules.ts";
import {
  defaultOdrExec,
  isOdrFeatureDisabledError,
  probeWindowsOdr,
  resolveOdrExecutablePath,
  runOdrListRaw,
  type OdrDiscoveryOptions,
  type OdrExecFn,
} from "./odrDiscovery.ts";

export interface AstraOdrToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: {
    readonly readOnlyHint: true;
    readonly destructiveHint: false;
  };
}

/**
 * Exact read-only tool contract exposed by Astra's outbound `McpServer` (`src/core/mcpServer.ts`).
 * Declared in `_meta["com.microsoft.windows"].static_responses["tools/list"]` so Windows ODR
 * containment can audit Astra's exposed capabilities without granting shell or UI write access.
 */
export const ASTRA_OUTBOUND_ODR_TOOLS: readonly AstraOdrToolDefinition[] = [
  {
    name: "memory_search",
    description: "Search active, non-excluded user memories and episodes (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text." },
        limit: { type: "number", description: "Maximum results to return (1-25)." },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "memory_get",
    description: "Read a single active, non-excluded memory record by ID (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Memory record identifier." },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "episodic_search",
    description: "Query active, non-excluded contextual episodes (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        participant: { type: "string" },
        filePattern: { type: "string" },
        app: { type: "string" },
        limit: { type: "number" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
] as const;

const FORBIDDEN_MANIFEST_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "BASH_ENV",
  "ENV",
  "ASTRA_NAVI_PASSPHRASE",
]);

const FORBIDDEN_SHELL_COMMANDS = new Set([
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "sh",
  "bash",
  "zsh",
  "wscript",
  "wscript.exe",
  "cscript",
  "cscript.exe",
  "mshta",
  "mshta.exe",
]);

const SECRET_PATTERN_RE =
  /(?:astra_tok_[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{12,}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,})/;

const OdrStaticToolSchema = lazySchema(() => z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  description: z.string().min(1).max(300),
  inputSchema: z.record(z.string(), z.unknown()),
  annotations: z.object({
    readOnlyHint: z.literal(true),
    destructiveHint: z.literal(false),
  }),
}));

export const OdrServerManifestSchema = lazySchema(() => z
  .object({
    $schema: z.string().url().optional(),
    manifest_version: z.enum(["0.1", "0.2", "0.3"]),
    name: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
    display_name: z.string().min(1).max(100),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
    description: z.string().min(1).max(400),
    author: z.union([
      z.string().min(1).max(100),
      z.object({
        name: z.string().min(1).max(100),
        url: z.string().url().max(240).optional(),
      }),
    ]),
    server: z.object({
      type: z.enum(["node", "binary", "http"]),
      entry_point: z.string().min(1).max(260).optional(),
      url: z.string().url().max(260).optional(),
      mcp_config: z
        .object({
          command: z.string().min(1).max(260),
          args: z.array(z.string().max(400)).max(32),
          env: z.record(z.string(), z.string().max(400)).optional(),
        })
        .optional(),
    }),
    _meta: z.object({
      "com.microsoft.windows": z.object({
        static_responses: z.object({
          "tools/list": z.object({
            tools: z.array(OdrStaticToolSchema).min(1).max(32),
          }),
        }),
        containment: z
          .object({
            readOnly: z.literal(true),
            requiresBearerAuth: z.boolean(),
            enforcesHandsOff: z.literal(true),
            enforcesExclusionPolicy: z.literal(true),
          })
          .optional(),
      }),
    }),
  })
  .superRefine((manifest, ctx) => {
    const rawSerialized = JSON.stringify(manifest);
    if (SECRET_PATTERN_RE.test(rawSerialized)) {
      ctx.addIssue({
        code: "custom",
        message: "Windows ODR manifest must never contain embedded tokens, API keys, or private keys.",
      });
    }
    if (manifest.server.type === "http") {
      if (!manifest.server.url) {
        ctx.addIssue({
          code: "custom",
          path: ["server", "url"],
          message: 'HTTP ODR manifest requires a loopback "server.url".',
        });
      } else {
        try {
          const parsed = new URL(manifest.server.url);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            ctx.addIssue({
              code: "custom",
              path: ["server", "url"],
              message: "ODR server URL must use http:// or https://.",
            });
          }
          if (parsed.username || parsed.password || parsed.search || parsed.hash) {
            ctx.addIssue({
              code: "custom",
              path: ["server", "url"],
              message: "ODR server URL must not contain embedded credentials, query parameters, or fragments.",
            });
          }
          const hostClean = parsed.hostname.replace(/^\[|\]$/g, "");
          if (!isStrictLoopbackHost(hostClean)) {
            ctx.addIssue({
              code: "custom",
              path: ["server", "url"],
              message: `ODR outbound MCP URL must bind strictly to loopback (got "${parsed.hostname}").`,
            });
          }
        } catch {
          ctx.addIssue({
            code: "custom",
            path: ["server", "url"],
            message: "Invalid ODR server URL.",
          });
        }
      }
    } else {
      const cfg = manifest.server.mcp_config;
      if (!cfg) {
        ctx.addIssue({
          code: "custom",
          path: ["server", "mcp_config"],
          message: "Local ODR server manifest requires server.mcp_config.",
        });
      } else {
        const cmdBase = basename(cfg.command.replace(/\\/g, "/")).toLowerCase();
        if (FORBIDDEN_SHELL_COMMANDS.has(cmdBase) || /[\0\r\n;|&`$<>]/.test(cfg.command)) {
          ctx.addIssue({
            code: "custom",
            path: ["server", "mcp_config", "command"],
            message: `Refused unsafe shell or metacharacter command in ODR manifest: "${cfg.command}".`,
          });
        }
        if (cfg.args.some((a) => a.includes("\0"))) {
          ctx.addIssue({
            code: "custom",
            path: ["server", "mcp_config", "args"],
            message: "ODR manifest args must not contain NUL bytes.",
          });
        }
        for (const [k, v] of Object.entries(cfg.env ?? {})) {
          if (FORBIDDEN_MANIFEST_ENV_KEYS.has(k.toUpperCase()) || k.includes("\0") || v.includes("\0")) {
            ctx.addIssue({
              code: "custom",
              path: ["server", "mcp_config", "env", k],
              message: `Forbidden environment override "${k}" in ODR manifest.`,
            });
          }
        }
      }
    }
  }));

export type OdrServerManifest = z.infer<typeof OdrServerManifestSchema>;

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * Generates the official Microsoft MSIX `AppxManifest.xml` extension block registering
 * Astra's outbound MCP server under `com.microsoft.windows.ai.mcpServer`.
 */
export function buildMsixAppExtensionSnippet(options: {
  extensionId?: string;
  displayName?: string;
  manifestFilename?: string;
  publicFolder?: string;
} = {}): string {
  const id = (options.extensionId ?? "AstraNaviMcpServer").replace(/[^A-Za-z0-9._-]/g, "") || "AstraNaviMcpServer";
  const displayName = options.displayName?.trim() || "Astra Navi Read-Only Memory MCP Server";
  const manifestFile = (options.manifestFilename ?? "manifest.json").replace(/[^A-Za-z0-9._-]/g, "") || "manifest.json";
  const publicFolder = (options.publicFolder ?? "Assets").replace(/[^A-Za-z0-9._-]/g, "") || "Assets";

  return [
    '<!-- Add xmlns:uap3="http://schemas.microsoft.com/appx/manifest/uap/windows10/3" to <Package> -->',
    "<Extensions>",
    '  <uap3:Extension Category="windows.appExtension">',
    `    <uap3:AppExtension Name="${ODR_APP_EXTENSION_NAME}"`,
    `                       Id="${escapeXmlAttr(id)}"`,
    `                       DisplayName="${escapeXmlAttr(displayName)}"`,
    `                       PublicFolder="${escapeXmlAttr(publicFolder)}">`,
    "      <uap3:Properties>",
    `        <Registration>${escapeXmlAttr(manifestFile)}</Registration>`,
    "      </uap3:Properties>",
    "    </uap3:AppExtension>",
    "  </uap3:Extension>",
    "</Extensions>",
  ].join("\n");
}

export interface BuildAstraOdrManifestOptions {
  serverId?: string;
  appVersion?: string;
  /** Outbound MCP HTTP listener host (must be strict loopback). */
  mcpHost?: string;
  /** Outbound MCP HTTP listener port. */
  mcpPort?: number;
  /** Whether Astra's outbound HTTP MCP listener is currently enabled with a strong bearer token. */
  outboundMcpEnabled?: boolean;
  outboundMcpHasToken?: boolean;
  /** Optional local bridge executable path (when building a packaged local manifest). */
  localBridgeCommand?: string;
  localBridgeArgs?: readonly string[];
}

export function formatLoopbackMcpEndpoint(host: string, port: number): string {
  const trimmed = host.trim() || "127.0.0.1";
  if (!isStrictLoopbackHost(trimmed)) {
    throw new Error(`Refused non-loopback ODR outbound MCP host "${trimmed}".`);
  }
  const safePort = Math.max(1, Math.min(65535, Math.trunc(port || 47823)));
  const formattedHost =
    trimmed.includes(":") && !trimmed.startsWith("[") ? `[${trimmed}]` : trimmed;
  return `http://${formattedHost}:${safePort}/mcp`;
}

/**
 * Builds and validates Astra's official Windows On-Device Registry MCP server manifest,
 * MSIX `AppxManifest.xml` snippet, and exact `odr.exe` CLI commands.
 * Never embeds bearer tokens or secrets into any returned field.
 */
export function buildAstraOdrManifest(
  options: BuildAstraOdrManifestOptions = {},
): OdrManifestPreviewResult & {
  manifest: OdrServerManifest;
  mode: "loopback-http" | "local-manifest";
  endpoint: string | null;
} {
  const serverId =
    options.serverId && /^[a-z0-9][a-z0-9._-]{1,63}$/.test(options.serverId.trim())
      ? options.serverId.trim()
      : DEFAULT_ODR_OUTBOUND_SERVER_ID;
  const version =
    options.appVersion && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(options.appVersion.trim())
      ? options.appVersion.trim()
      : "1.0.0-beta.8";

  const useLocal = Boolean(options.localBridgeCommand?.trim());
  const endpoint = useLocal
    ? null
    : formatLoopbackMcpEndpoint(options.mcpHost ?? "127.0.0.1", options.mcpPort ?? 47823);

  const candidate: OdrServerManifest = {
    $schema: "https://raw.githubusercontent.com/anthropics/mcpb/main/schemas/mcpb-manifest-latest.schema.json",
    manifest_version: "0.3",
    name: serverId,
    display_name: "Astra Navi Read-Only Memory MCP Server",
    version,
    description:
      "Read-only local memory & episode search bridge for Astra Navi Desktop. Enforces Bearer token auth, ExclusionPolicy, Hands-Off, visual-taint blocks, and zero shell/write tools.",
    author: {
      name: "Astra Navi Desktop",
    },
    server:
      useLocal && options.localBridgeCommand
        ? {
            type: "binary",
            entry_point: basename(options.localBridgeCommand.replace(/\\/g, "/")),
            mcp_config: {
              command: options.localBridgeCommand.trim(),
              args: [...(options.localBridgeArgs ?? [])],
            },
          }
        : {
            type: "http",
            url:
              endpoint ??
              formatLoopbackMcpEndpoint(options.mcpHost ?? "127.0.0.1", options.mcpPort ?? 47823),
          },
    _meta: {
      "com.microsoft.windows": {
        static_responses: {
          "tools/list": {
            tools: ASTRA_OUTBOUND_ODR_TOOLS.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: structuredClone(tool.inputSchema),
              annotations: { ...tool.annotations },
            })),
          },
        },
        containment: {
          readOnly: true,
          requiresBearerAuth: !useLocal,
          enforcesHandsOff: true,
          enforcesExclusionPolicy: true,
        },
      },
    },
  };

  const manifest = OdrServerManifestSchema.parse(candidate);
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const filename = `${serverId}.odr-manifest.json`;
  const msixExtensionXml = buildMsixAppExtensionSnippet({
    extensionId: "AstraNaviMcpServer",
    displayName: manifest.display_name,
    manifestFilename: filename,
  });

  const outboundMcpReady =
    useLocal || (options.outboundMcpEnabled === true && options.outboundMcpHasToken === true);
  const cliRegisterCommand = useLocal
    ? `odr.exe mcp add <path-to-${filename}>`
    : `odr.exe mcp add --uri ${endpoint}`;
  const cliUnregisterCommand = `odr.exe mcp remove ${serverId}`;

  const note = useLocal
    ? "Local manifest mode ready. Register with `odr.exe mcp add <manifest-path>` or bundle in MSIX under com.microsoft.windows.ai.mcpServer."
    : outboundMcpReady
      ? `Loopback outbound MCP HTTP server is ready at ${endpoint}. Bearer tokens are never written to ODR manifests; configure client auth separately in Settings -> Add-ons & connections -> Local & LAN Listeners.`
      : `Turn on the outbound MCP server in Settings -> Add-ons & connections -> Local & LAN Listeners with a 32+ character bearer token before registering ${endpoint} in Windows ODR. Bearer tokens are never embedded in this manifest.`;

  return {
    ok: true,
    serverId,
    filename,
    manifest,
    manifestJson,
    msixExtensionXml,
    cliRegisterCommand,
    cliUnregisterCommand,
    requiresLoopbackMcpServer: !useLocal,
    outboundMcpReady,
    mode: useLocal ? "local-manifest" : "loopback-http",
    endpoint,
    note,
  };
}

/** Validates an arbitrary parsed or raw JSON ODR manifest against Microsoft's schema and Astra's safety bounds. */
export function validateOdrManifest(
  raw: unknown,
): { ok: true; manifest: OdrServerManifest } | { ok: false; errors: string[] } {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch (err) {
      return {
        ok: false,
        errors: [`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`],
      };
    }
  }
  const parsed = OdrServerManifestSchema.safeParse(obj);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join(".") || "manifest"}: ${i.message}`),
    };
  }
  return { ok: true, manifest: parsed.data };
}

function isInsideDir(targetPath: string, dirPath: string): boolean {
  const normTarget = resolve(targetPath).replace(/\\/g, "/").toLowerCase();
  let normDir = resolve(dirPath).replace(/\\/g, "/").toLowerCase();
  while (normDir.length > 1 && normDir.endsWith("/")) {
    normDir = normDir.slice(0, -1);
  }
  return normTarget === normDir || normTarget.startsWith(`${normDir}/`);
}

/**
 * Durably writes an ODR manifest JSON file using `writeFileDurably` (`src/core/durableFile.ts`),
 * refusing writes inside Astra's `dataDir`, sensitive paths, or symlink targets/parents.
 */
export async function writeOdrManifestDurably(
  filePath: string,
  manifest: OdrServerManifest,
  options: { dataDir?: string; homeDir?: string } = {},
): Promise<{ path: string; bytes: number }> {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes("\0") || !isAbsolute(trimmed)) {
    throw new Error("ODR manifest export requires an absolute target file path.");
  }
  const validated = OdrServerManifestSchema.parse(manifest);
  const absPath = resolve(trimmed);
  const parentDir = dirname(absPath);
  const canonParent = await canonical(parentDir);
  const canonTarget = resolve(canonParent, basename(absPath));

  if (options.dataDir) {
    const canonData = await canonical(options.dataDir);
    if (isInsideDir(absPath, options.dataDir) || isInsideDir(canonTarget, canonData)) {
      throw new Error(
        "Refused saving ODR manifest inside Astra's private data folder; pick a folder outside dataDir.",
      );
    }
  }
  const policyCtx = {
    workspace: parentDir,
    ...(options.homeDir ? { home: options.homeDir } : {}),
    ...(options.dataDir ? { privateDirs: [options.dataDir] } : {}),
  };
  if (
    isSensitivePath(absPath) ||
    isSensitivePath(canonTarget) ||
    isPrivatePath(absPath, policyCtx) ||
    isPrivatePath(canonTarget, policyCtx)
  ) {
    throw new Error("Refused saving ODR manifest to a sensitive or private location.");
  }
  const existingParent = await lstat(parentDir).catch(() => null);
  if (existingParent?.isSymbolicLink()) {
    throw new Error("Refused saving ODR manifest through a symbolic link parent directory.");
  }
  const existing = await lstat(absPath).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new Error("Refused overwriting a symbolic link with an ODR manifest.");
  }

  await mkdir(parentDir, { recursive: true, mode: 0o700 });
  const canonAfter = await canonical(parentDir);
  const canonTargetAfter = resolve(canonAfter, basename(absPath));
  if (
    (options.dataDir && isInsideDir(canonTargetAfter, await canonical(options.dataDir))) ||
    isSensitivePath(canonTargetAfter) ||
    isPrivatePath(canonTargetAfter, policyCtx)
  ) {
    throw new Error("Refused saving ODR manifest to a sensitive or private location.");
  }

  const content = `${JSON.stringify(validated, null, 2)}\n`;
  await writeFileDurably(absPath, content, 0o600);
  return { path: absPath, bytes: Buffer.byteLength(content, "utf8") };
}

export interface OdrRegistrationOptions extends OdrDiscoveryOptions {
  enabled: boolean;
  registerOutboundMcp: boolean;
  handsOff: boolean;
  serverId?: string;
  mcpHost?: string;
  mcpPort?: number;
  outboundMcpEnabled?: boolean;
  outboundMcpHasToken?: boolean;
  /** Optional exported manifest file path for `odr.exe mcp add <manifestPath>`. */
  manifestPath?: string;
}

/**
 * Registers Astra's strictly read-only outbound MCP server in Windows ODR via `execFile`
 * (`odr.exe mcp add`). Fails closed when disabled, Hands-Off, non-Windows, missing `odr.exe`,
 * Experimental agentic features disabled, or outbound MCP server unconfigured.
 */
export async function registerAstraInOdr(
  options: OdrRegistrationOptions,
): Promise<OdrRegistrationActionResult> {
  const serverId = options.serverId?.trim() || DEFAULT_ODR_OUTBOUND_SERVER_ID;
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return {
      ok: false,
      action: "register",
      registered: false,
      serverId,
      packagedMsix: false,
      detail: `Windows ODR registration is only available on Windows 11 (current platform: ${platform}). You can still preview or export the manifest JSON.`,
    };
  }
  if (!options.enabled || !options.registerOutboundMcp) {
    return {
      ok: false,
      action: "register",
      registered: false,
      serverId,
      packagedMsix: false,
      detail:
        "Refused: Windows Agent Platform and outbound ODR registration are opt-in and currently disabled.",
    };
  }
  if (options.handsOff) {
    return {
      ok: false,
      action: "register",
      registered: false,
      serverId,
      packagedMsix: false,
      detail: "Blocked: Hands-Off mode prevents registering or modifying Windows ODR entries.",
    };
  }

  const probe = await probeWindowsOdr(options);
  if (!probe.available || !probe.odrPath || !probe.featureEnabled) {
    return {
      ok: false,
      action: "register",
      registered: false,
      serverId,
      packagedMsix: probe.packagedMsix,
      detail: probe.reason,
    };
  }

  const exec: OdrExecFn = options.exec ?? defaultOdrExec;
  const env = options.env ?? process.env;
  let args: string[];
  let commandPreview: string;

  if (options.manifestPath?.trim()) {
    const manifestPath = options.manifestPath.trim();
    if (manifestPath.includes("\0") || !/^[A-Za-z]:[\\/]/.test(manifestPath)) {
      return {
        ok: false,
        action: "register",
        registered: false,
        serverId,
        packagedMsix: probe.packagedMsix,
        detail: "Manifest path for Windows ODR registration must be a local absolute Windows path.",
      };
    }
    args = ["mcp", "add", manifestPath];
    commandPreview = `odr.exe mcp add "${manifestPath}"`;
  } else {
    if (!options.outboundMcpEnabled || !options.outboundMcpHasToken) {
      return {
        ok: false,
        action: "register",
        registered: false,
        serverId,
        packagedMsix: probe.packagedMsix,
        detail:
          "Enable Astra's outbound MCP HTTP listener (with a 32+ char bearer token) in Settings -> Add-ons & connections -> Local & LAN Listeners before registering its loopback URI in Windows ODR.",
      };
    }
    const endpoint = formatLoopbackMcpEndpoint(options.mcpHost ?? "127.0.0.1", options.mcpPort ?? 47823);
    args = ["mcp", "add", "--uri", endpoint];
    commandPreview = `odr.exe mcp add --uri ${endpoint}`;
  }

  try {
    await exec(probe.odrPath, args, { timeoutMs: 8_000, env });
    const unpackagedNote = probe.packagedMsix
      ? ""
      : " (Note: unpackaged install registered via ODR CLI; MSIX com.microsoft.windows.ai.mcpServer auto-registration applies to packaged builds.)";
    return {
      ok: true,
      action: "register",
      registered: true,
      serverId,
      packagedMsix: probe.packagedMsix,
      commandPreview,
      detail: `Registered "${serverId}" in Windows On-Device Registry via odr.exe.${unpackagedNote}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action: "register",
      registered: false,
      serverId,
      packagedMsix: probe.packagedMsix,
      commandPreview,
      detail: isOdrFeatureDisabledError(msg)
        ? "Windows Experimental agentic features are disabled. Turn them on in Windows Settings -> System -> AI components."
        : `odr.exe mcp add failed: ${msg.slice(0, 260)}`,
    };
  }
}

/**
 * Unregisters Astra's outbound MCP server from Windows ODR via `execFile` (`odr.exe mcp remove`).
 */
export async function unregisterAstraFromOdr(
  options: Pick<OdrRegistrationOptions, "platform" | "env" | "exists" | "exec" | "odrPathOverride" | "skipMsixProbe" | "handsOff" | "serverId">,
): Promise<OdrRegistrationActionResult> {
  const serverId = options.serverId?.trim() || DEFAULT_ODR_OUTBOUND_SERVER_ID;
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(serverId)) {
    return {
      ok: false,
      action: "unregister",
      registered: false,
      serverId,
      packagedMsix: false,
      detail: `Invalid ODR server identifier "${serverId}".`,
    };
  }
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return {
      ok: false,
      action: "unregister",
      registered: false,
      serverId,
      packagedMsix: false,
      detail: `Windows ODR unregister is only available on Windows 11 (current platform: ${platform}).`,
    };
  }
  if (options.handsOff) {
    return {
      ok: false,
      action: "unregister",
      registered: false,
      serverId,
      packagedMsix: false,
      detail: "Blocked: Hands-Off mode prevents modifying Windows ODR entries.",
    };
  }

  const odrPath = resolveOdrExecutablePath(options);
  if (!odrPath) {
    return {
      ok: false,
      action: "unregister",
      registered: false,
      serverId,
      packagedMsix: false,
      detail: "odr.exe is not installed on this Windows machine.",
    };
  }
  const exec = options.exec ?? defaultOdrExec;
  try {
    await exec(odrPath, ["mcp", "remove", serverId], { timeoutMs: 8_000, env: options.env });
    return {
      ok: true,
      action: "unregister",
      registered: false,
      serverId,
      packagedMsix: false,
      commandPreview: `odr.exe mcp remove ${serverId}`,
      detail: `Removed "${serverId}" from Windows On-Device Registry.`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action: "unregister",
      registered: false,
      serverId,
      packagedMsix: false,
      commandPreview: `odr.exe mcp remove ${serverId}`,
      detail: `odr.exe mcp remove failed: ${msg.slice(0, 260)}`,
    };
  }
}

/**
 * Verifies whether Astra's outbound MCP server is currently listed in Windows ODR (`odr.exe mcp list`).
 */
export async function verifyAstraInOdr(
  options: Pick<
    OdrRegistrationOptions,
    "platform" | "env" | "exists" | "exec" | "odrPathOverride" | "skipMsixProbe" | "serverId" | "mcpHost" | "mcpPort"
  >,
): Promise<OdrRegistrationActionResult> {
  const serverId = options.serverId?.trim() || DEFAULT_ODR_OUTBOUND_SERVER_ID;
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return {
      ok: false,
      action: "verify",
      registered: false,
      serverId,
      packagedMsix: false,
      detail: `Windows ODR verification is only available on Windows 11 (current platform: ${platform}).`,
    };
  }

  const probe = await probeWindowsOdr(options);
  if (!probe.available || !probe.odrPath || !probe.featureEnabled) {
    return {
      ok: false,
      action: "verify",
      registered: false,
      serverId,
      packagedMsix: probe.packagedMsix,
      detail: probe.reason,
    };
  }

  const exec = options.exec ?? defaultOdrExec;
  try {
    const { stdout } = await runOdrListRaw(probe.odrPath, exec, {
      timeoutMs: 6_000,
      env: options.env,
    });
    const parsed = JSON.parse(stdout) as unknown;
    const rawList: unknown[] = Array.isArray(parsed)
      ? parsed
      : typeof parsed === "object" &&
          parsed !== null &&
          Array.isArray((parsed as Record<string, unknown>)["servers"])
        ? ((parsed as Record<string, unknown>)["servers"] as unknown[])
        : [];
    const expectedUrl =
      options.mcpHost && options.mcpPort
        ? formatLoopbackMcpEndpoint(options.mcpHost, options.mcpPort).toLowerCase()
        : null;
    const found = rawList.some((entry) => {
      if (typeof entry !== "object" || entry === null) return false;
      const rec = entry as Record<string, unknown>;
      const manifest =
        typeof rec["manifest"] === "object" && rec["manifest"] !== null
          ? (rec["manifest"] as Record<string, unknown>)
          : null;
      const candidates = [rec["id"], rec["identifier"], rec["name"], manifest?.["name"]]
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim().toLowerCase());
      if (candidates.includes(serverId.toLowerCase())) return true;
      const entryUrl =
        typeof rec["url"] === "string"
          ? rec["url"].trim().toLowerCase()
          : typeof rec["uri"] === "string"
            ? rec["uri"].trim().toLowerCase()
            : null;
      return Boolean(expectedUrl && entryUrl === expectedUrl);
    });
    return {
      ok: true,
      action: "verify",
      registered: found,
      serverId,
      packagedMsix: probe.packagedMsix,
      commandPreview: "odr.exe mcp list",
      detail: found
        ? `Verified: "${serverId}" is registered in Windows On-Device Registry.`
        : `"${serverId}" is not currently listed in Windows On-Device Registry.`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action: "verify",
      registered: false,
      serverId,
      packagedMsix: probe.packagedMsix,
      detail: `Failed to verify Windows ODR registration: ${msg.slice(0, 260)}`,
    };
  }
}
