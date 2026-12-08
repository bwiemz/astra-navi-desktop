import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ipcMain } from "electron";
import type { ConfigStore } from "../core/config.ts";
import { writeFileDurably } from "../core/durableFile.ts";
import {
  MAX_MCP_SERVERS,
  McpServerConfigSchema,
  type McpHub,
  type McpServerConfig,
  type McpToolDescriptor,
} from "../core/mcpClient.ts";
import {
  buildPresetServerConfig,
  canonicalizePresetPath,
  containsShellInjection,
  FORBIDDEN_ENV_KEYS,
  getMcpDirectoryPreset,
  hasControlChars,
  isSecretEnvKey,
  listMcpDirectoryPresets,
  MCP_DIRECTORY_CATEGORIES,
  redactMcpServerConfig,
  renderPinnedCommandPreview,
  scrubMcpSecretText,
} from "../core/mcpDirectory.ts";
import type { McpLockfileStore, McpLockfileToolInput } from "../core/mcpLockfile.ts";
import {
  approveAndPinMcpServer,
  createApprovalToken,
  inspectAndDiffMcpTools,
  McpApprovalLedger,
  probeStdioMcpTools,
  resolvePinnedMcpCommand,
  validateMcpLauncherCommand,
} from "../core/mcpPinResolver.ts";
import {
  MCP_DIRECTORY_IPC,
  type McpDirectoryApproveAndInstallResponse,
  type McpDirectoryInspectSchemaDiffResponse,
  type McpDirectoryListPresetsResponse,
  type McpDirectoryPreviewPresetResponse,
  type McpDirectoryResolvePinResponse,
  type McpPresetCategory,
  type McpPresetConfigInputs,
  type RedactedMcpServerConfigPreview,
} from "../shared/mcpDirectoryIpc.ts";

/**
 * Trusted Settings-window IPC wiring for Astra Navi's Curated 1-Click MCP Directory,
 * Auto-Pinning Command Resolver (OWASP MCP04), and Pre-Run Tool-Schema Diff Approval (OWASP MCP03).
 *
 * Security invariants:
 * - Every handler enforces `fromSettingsWindow(event)` (never callable from chat/LLM windows).
 * - All mutating actions (`approveAndInstall`) fail closed when `encryptionLockState()?.locked === true`.
 * - Secret environment variable values are never echoed back in previews, responses, logs, or audit entries.
 * - All durable persistence routes exclusively through `McpLockfileStore`, `ConfigStore`, and `writeFileDurably`.
 */

export interface McpDirectoryEncryptionLockState {
  locked: boolean;
  reason?: string | null;
  message?: string | null;
}

export interface McpDirectoryIpcDeps {
  config: Pick<ConfigStore, "value" | "update">;
  /** Returns the active sealed `McpLockfileStore`, or `null` when unavailable (fail-closed). */
  lockfileStore(): McpLockfileStore | null;
  mcpHub?(): McpHub | null;
  mcpServersToConnect?(servers: readonly McpServerConfig[]): Promise<McpServerConfig[]>;
  fromSettingsWindow(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean;
  encryptionLockState?(): McpDirectoryEncryptionLockState | null;
  /** Optional Hands-Off check (defaults to `deps.config.value.handsOff === true`). */
  isHandsOff?(): boolean;
  /** Optional injectable fetch implementation for registry pin resolution in tests. */
  fetchImpl?: typeof fetch;
  /** Optional injectable tool discovery probe (defaults to live stdio `probeStdioMcpTools`). */
  discoverTools?: (
    config: McpServerConfig,
  ) => Promise<{
    tools: readonly McpToolDescriptor[];
    rawByToolName?: ReadonlyMap<string, McpLockfileToolInput>;
  }>;
  /** Optional path for durable redacted approval audit JSON written via `writeFileDurably`. */
  auditLogPath?: string;
  /** Optional clock override for deterministic expiration testing. */
  now?: () => number;
}

interface PendingInstallSession {
  serverId: string;
  config: McpServerConfig;
  secretEnvKeys: string[];
  secretValues: string[];
  rawTools: McpLockfileToolInput[];
  toolHashesSha256: string;
  preview: RedactedMcpServerConfigPreview;
  expiresAt: number;
}

const VALID_CATEGORIES = new Set<string>(MCP_DIRECTORY_CATEGORIES);
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_PENDING_SESSIONS = 64;
const MAX_AUDIT_ENTRIES = 100;

function asRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  return raw as Record<string, unknown>;
}

function parsePresetInputs(raw: unknown): McpPresetConfigInputs {
  const obj = asRecord(raw);
  const out: McpPresetConfigInputs = {};
  if (typeof obj["serverId"] === "string") out.serverId = obj["serverId"];
  if (typeof obj["name"] === "string") out.name = obj["name"];
  if (typeof obj["cwd"] === "string") out.cwd = obj["cwd"];
  if (typeof obj["readOnlyAutoAllow"] === "boolean") out.readOnlyAutoAllow = obj["readOnlyAutoAllow"];
  if (typeof obj["alwaysOffer"] === "boolean") out.alwaysOffer = obj["alwaysOffer"];

  const rawArgs = asRecord(obj["args"]);
  const argsOut: Record<string, string | readonly string[]> = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    if (typeof v === "string") {
      argsOut[k] = v;
    } else if (Array.isArray(v) && v.every((item) => typeof item === "string")) {
      argsOut[k] = [...v];
    }
  }
  if (Object.keys(argsOut).length > 0) out.args = argsOut;

  const rawEnv = asRecord(obj["env"]);
  const envOut: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawEnv)) {
    if (typeof v === "string") envOut[k] = v;
  }
  if (Object.keys(envOut).length > 0) out.env = envOut;

  return out;
}

function buildCustomStdioConfig(raw: Record<string, unknown>):
  | {
      ok: true;
      config: McpServerConfig;
      secretEnvKeys: string[];
      preview: RedactedMcpServerConfigPreview;
    }
  | { ok: false; reason: string; fieldErrors?: Record<string, string> } {
  const serverId = typeof raw["serverId"] === "string" ? raw["serverId"].trim().toLowerCase() : "";
  const name = typeof raw["name"] === "string" ? raw["name"].trim() : "";
  const command = typeof raw["command"] === "string" ? raw["command"].trim() : "";
  const args = Array.isArray(raw["args"])
    ? raw["args"].filter((a): a is string => typeof a === "string")
    : [];
  const rawCwd = typeof raw["cwd"] === "string" ? raw["cwd"].trim() : "";

  if (!command || hasControlChars(command)) {
    return { ok: false, reason: "Custom MCP server requires a clean executable command." };
  }
  if (args.some((a) => hasControlChars(a))) {
    return { ok: false, reason: "Custom MCP arguments contain forbidden control characters." };
  }
  if (rawCwd && (hasControlChars(rawCwd) || containsShellInjection(rawCwd) || rawCwd.startsWith("-"))) {
    return { ok: false, reason: "Working directory contains forbidden characters." };
  }

  const launcher = validateMcpLauncherCommand(command, args);
  if (!launcher.ok || launcher.blocked) {
    return {
      ok: false,
      reason: launcher.violations[0]?.message ?? "Blocked unsafe MCP stdio launcher (OWASP MCP04).",
    };
  }

  const rawEnv = asRecord(raw["env"]);
  const env: Record<string, string> = {};
  const secretEnvKeys: string[] = [];
  for (const [rawKey, rawVal] of Object.entries(rawEnv)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (FORBIDDEN_ENV_KEYS.has(key.toUpperCase())) {
      return { ok: false, reason: `Environment variable "${key}" is blocked for security.` };
    }
    if (!SAFE_ENV_KEY_RE.test(key) || typeof rawVal !== "string" || hasControlChars(rawVal)) {
      return { ok: false, reason: `Invalid environment variable "${key}".` };
    }
    env[key] = rawVal;
    if (isSecretEnvKey(key)) secretEnvKeys.push(key);
  }

  const candidate = {
    id: serverId,
    ...(name ? { name } : {}),
    transport: "stdio" as const,
    enabled: true,
    command,
    args,
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(rawCwd ? { cwd: canonicalizePresetPath(rawCwd) } : {}),
    readOnlyAutoAllow: raw["readOnlyAutoAllow"] === true,
    alwaysOffer: raw["alwaysOffer"] === true,
  };

  const parsed = McpServerConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      reason: parsed.error.issues[0]?.message ?? "Invalid MCP server configuration.",
    };
  }

  return {
    ok: true,
    config: parsed.data,
    secretEnvKeys,
    preview: redactMcpServerConfig(parsed.data, secretEnvKeys),
  };
}

async function appendDurableAuditRecord(
  auditLogPath: string,
  entry: {
    serverId: string;
    command: string;
    args: readonly string[];
    pinnedToolCount: number;
    toolHashesSha256: string;
    approvedAt: string;
  },
): Promise<void> {
  let existing: unknown[] = [];
  try {
    const text = await readFile(auditLogPath, "utf8");
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) existing = parsed;
  } catch {
    // First write or missing audit file.
  }
  const next = [...existing.slice(-(MAX_AUDIT_ENTRIES - 1)), entry];
  await mkdir(dirname(auditLogPath), { recursive: true });
  await writeFileDurably(auditLogPath, `${JSON.stringify(next, null, 2)}\n`);
}

/**
 * Registers all five Settings-window IPC channels for the MCP Directory & Auto-Pinning flow.
 */
export function registerMcpDirectoryIpc(deps: McpDirectoryIpcDeps): void {
  const nowFn = deps.now ?? (() => Date.now());
  const ledger = new McpApprovalLedger({ now: nowFn });
  const pendingSessions = new Map<string, PendingInstallSession>();

  const assertSettingsWindow = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.fromSettingsWindow(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const prunePendingSessions = (): void => {
    const t = nowFn();
    for (const [nonce, session] of pendingSessions) {
      if (t > session.expiresAt + 60_000) {
        pendingSessions.delete(nonce);
      }
    }
    while (pendingSessions.size >= MAX_PENDING_SESSIONS) {
      const oldest = pendingSessions.keys().next().value;
      if (!oldest) break;
      pendingSessions.delete(oldest);
    }
  };

  ipcMain.handle(
    MCP_DIRECTORY_IPC.listPresets,
    (event, raw: unknown = {}): McpDirectoryListPresetsResponse => {
      assertSettingsWindow(event);
      const req = asRecord(raw);
      const rawCategory = typeof req["category"] === "string" ? req["category"].trim() : "";
      const category = VALID_CATEGORIES.has(rawCategory)
        ? (rawCategory as McpPresetCategory)
        : undefined;
      const query = typeof req["query"] === "string" ? req["query"].slice(0, 120) : undefined;
      return {
        ok: true,
        presets: listMcpDirectoryPresets({
          ...(category ? { category } : {}),
          ...(query ? { query } : {}),
        }),
      };
    },
  );

  ipcMain.handle(
    MCP_DIRECTORY_IPC.resolvePin,
    async (event, raw: unknown = {}): Promise<McpDirectoryResolvePinResponse> => {
      assertSettingsWindow(event);
      const req = asRecord(raw);
      const rawCommand = typeof req["rawCommand"] === "string" ? req["rawCommand"] : "";
      const resolved = await resolvePinnedMcpCommand(rawCommand, {
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
      if (!resolved.ok) {
        return {
          ...resolved,
          reason: scrubMcpSecretText(resolved.reason),
        };
      }
      return resolved;
    },
  );

  ipcMain.handle(
    MCP_DIRECTORY_IPC.previewPreset,
    (event, raw: unknown = {}): McpDirectoryPreviewPresetResponse => {
      assertSettingsWindow(event);
      const req = asRecord(raw);
      const presetId = typeof req["presetId"] === "string" ? req["presetId"].trim() : "";
      const inputs = parsePresetInputs(req["inputs"]);
      const built = buildPresetServerConfig(presetId, inputs);
      if (!built.ok) {
        const secretValues = Object.values(inputs.env ?? {});
        return {
          ok: false,
          reason: scrubMcpSecretText(built.reason, secretValues),
          fieldErrors: built.fieldErrors,
        };
      }
      return {
        ok: true,
        preset: built.preset,
        preview: built.preview,
        renderedCommand: built.renderedCommand,
      };
    },
  );

  ipcMain.handle(
    MCP_DIRECTORY_IPC.inspectSchemaDiff,
    async (event, raw: unknown = {}): Promise<McpDirectoryInspectSchemaDiffResponse> => {
      assertSettingsWindow(event);

      // Fail closed BEFORE reading lockfiles, spawning external stdio probes, or retaining
      // secret env values in pendingSessions whenever encrypted storage is locked or Hands-Off is active.
      const lockState = deps.encryptionLockState?.();
      if (lockState?.locked) {
        return {
          ok: false,
          code: "encryption-locked",
          reason:
            lockState.message ||
            "Encrypted storage is currently locked. Unlock Astra Navi before inspecting or installing MCP servers.",
        };
      }
      const handsOffActive = deps.isHandsOff
        ? deps.isHandsOff()
        : deps.config.value.handsOff === true;
      if (handsOffActive) {
        return {
          ok: false,
          code: "hands-off",
          reason:
            '"Hands off the controls" is switched on. Turn off Hands-Off mode before probing or installing MCP servers.',
        };
      }
      const store = deps.lockfileStore();
      if (!store) {
        return {
          ok: false,
          code: "sealed-store-required",
          reason:
            "Sealed MCP lockfile store is unavailable (attached headless daemon mode). Refusing plaintext lockfile fallback.",
        };
      }

      const req = asRecord(raw);
      const source = req["source"] === "preset" ? "preset" : req["source"] === "custom" ? "custom" : "";

      let config: McpServerConfig;
      let secretEnvKeys: string[];
      let preview: RedactedMcpServerConfigPreview;

      if (source === "preset") {
        const presetId = typeof req["presetId"] === "string" ? req["presetId"].trim() : "";
        const preset = getMcpDirectoryPreset(presetId);
        const inputs = parsePresetInputs(req["inputs"]);
        const built = buildPresetServerConfig(presetId, inputs);
        if (!built.ok) {
          const secretVals = (preset?.envSlots ?? [])
            .filter((s) => s.secret)
            .map((s) => inputs.env?.[s.key] ?? "")
            .filter(Boolean);
          return {
            ok: false,
            code: "validation-failed",
            reason: scrubMcpSecretText(built.reason, secretVals),
            fieldErrors: built.fieldErrors,
          };
        }
        config = built.config;
        secretEnvKeys = built.secretEnvKeys;
        preview = built.preview;
      } else if (source === "custom") {
        const built = buildCustomStdioConfig(req);
        if (!built.ok) {
          return {
            ok: false,
            code: "validation-failed",
            reason: scrubMcpSecretText(built.reason),
            ...(built.fieldErrors ? { fieldErrors: built.fieldErrors } : {}),
          };
        }
        config = built.config;
        secretEnvKeys = built.secretEnvKeys;
        preview = built.preview;
      } else {
        return {
          ok: false,
          code: "validation-failed",
          reason: 'Expected source "preset" or "custom".',
        };
      }

      const secretValues = secretEnvKeys
        .map((key) => config.env?.[key] ?? "")
        .filter((val) => val.length > 0);

      try {
        if (store.filePath) {
          await store.load();
        }
        const discovered = deps.discoverTools
          ? await deps.discoverTools(config)
          : await probeStdioMcpTools(config);

        const diff = inspectAndDiffMcpTools(config.id, discovered.tools, store, {
          ...(discovered.rawByToolName ? { rawByToolName: discovered.rawByToolName } : {}),
        });

        const rawTools: McpLockfileToolInput[] = discovered.tools.map(
          (tool) => discovered.rawByToolName?.get(tool.name) ?? tool,
        );

        const token = createApprovalToken(
          {
            serverId: config.id,
            command: config.command ?? "",
            args: config.args ?? [],
            toolHashesSha256: diff.toolHashesSha256,
          },
          ledger,
        );

        prunePendingSessions();
        pendingSessions.set(token.approvalNonce, {
          serverId: config.id,
          config,
          secretEnvKeys,
          secretValues,
          rawTools,
          toolHashesSha256: diff.toolHashesSha256,
          preview,
          expiresAt: token.expiresAt,
        });

        return {
          ok: true,
          serverId: config.id,
          preview,
          diff,
          approvalNonce: token.approvalNonce,
          expiresAt: token.expiresAt,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          code: "inspection-failed",
          reason: scrubMcpSecretText(msg, secretValues),
        };
      }
    },
  );

  ipcMain.handle(
    MCP_DIRECTORY_IPC.approveAndInstall,
    async (event, raw: unknown = {}): Promise<McpDirectoryApproveAndInstallResponse> => {
      assertSettingsWindow(event);

      // Mutating action: fail closed whenever encrypted storage is locked or Hands-Off is active.
      const lockState = deps.encryptionLockState?.();
      if (lockState?.locked) {
        return {
          ok: false,
          code: "encryption-locked",
          reason:
            lockState.message ||
            "Encrypted storage is currently locked. Unlock Astra Navi before installing or pinning MCP servers.",
        };
      }
      const handsOffActive = deps.isHandsOff
        ? deps.isHandsOff()
        : deps.config.value.handsOff === true;
      if (handsOffActive) {
        return {
          ok: false,
          code: "hands-off",
          reason:
            '"Hands off the controls" is switched on. Turn off Hands-Off mode before installing or pinning MCP servers.',
        };
      }

      const req = asRecord(raw);
      const serverId = typeof req["serverId"] === "string" ? req["serverId"].trim().toLowerCase() : "";
      const approvalNonce = typeof req["approvalNonce"] === "string" ? req["approvalNonce"].trim() : "";
      const humanConfirmed = req["humanConfirmed"] === true;
      const expectedToolHashesSha256 =
        typeof req["toolHashesSha256"] === "string" && req["toolHashesSha256"].trim()
          ? req["toolHashesSha256"].trim()
          : undefined;

      if (!humanConfirmed) {
        return {
          ok: false,
          code: "human-confirmation-required",
          reason: "Explicit human confirmation of the pinned command and MCP03 tool diff is required.",
        };
      }

      const session = approvalNonce ? pendingSessions.get(approvalNonce) : undefined;
      if (!session) {
        const consumed = approvalNonce ? ledger.peek(approvalNonce)?.used === true : false;
        return {
          ok: false,
          code: consumed ? "approval-already-used" : "invalid-approval",
          reason: consumed
            ? "This MCP approval token has already been used. Re-inspect tools for a fresh token."
            : "Unknown or missing approval session. Inspect tools (MCP03) before approving.",
        };
      }

      if (session.serverId !== serverId) {
        return {
          ok: false,
          code: "approval-digest-mismatch",
          reason: `Approval token is bound to "${session.serverId}", not "${serverId || "(empty)"}".`,
        };
      }

      const existingServers = deps.config.value.mcp.servers;
      const isReplacing = existingServers.some((srv) => srv.id === session.serverId);
      if (!isReplacing && existingServers.length >= MAX_MCP_SERVERS) {
        return {
          ok: false,
          code: "server-limit-reached",
          reason: `At most ${MAX_MCP_SERVERS} MCP servers may be configured.`,
        };
      }

      const store = deps.lockfileStore();
      if (!store) {
        return {
          ok: false,
          code: "sealed-store-required",
          reason:
            "Sealed MCP lockfile store is unavailable (attached headless daemon mode). Refusing plaintext lockfile fallback.",
        };
      }
      if (store.filePath) {
        await store.load();
      }

      const pinRes = await approveAndPinMcpServer(
        {
          serverId: session.serverId,
          command: session.config.command ?? "",
          args: session.config.args ?? [],
          approvalNonce,
          humanConfirmed,
          discoveredTools: session.rawTools,
          ...(expectedToolHashesSha256 ? { expectedToolHashesSha256 } : {}),
        },
        { lockfileStore: store, ledger },
      );

      if (!pinRes.ok) {
        return {
          ok: false,
          code: pinRes.code,
          reason: scrubMcpSecretText(pinRes.reason, session.secretValues),
        };
      }

      // Single-use session consumed: purge secrets from main-process pending map immediately.
      pendingSessions.delete(approvalNonce);

      try {
        const nextServers = isReplacing
          ? existingServers.map((srv) => (srv.id === session.serverId ? session.config : srv))
          : [...existingServers, session.config];
        await deps.config.update({ mcp: { servers: nextServers } });

        if (deps.auditLogPath) {
          await appendDurableAuditRecord(deps.auditLogPath, {
            serverId: session.serverId,
            command: session.config.command ?? "",
            args: session.config.args ?? [],
            pinnedToolCount: pinRes.pinnedToolCount,
            toolHashesSha256: pinRes.toolHashesSha256,
            approvedAt: new Date(nowFn()).toISOString(),
          });
        }

        let warning: string | undefined;
        const hub = deps.mcpHub?.() ?? null;
        if (hub) {
          const toConnect = deps.mcpServersToConnect
            ? await deps.mcpServersToConnect(nextServers)
            : nextServers;
          const sync = await hub.syncServers(toConnect);
          const syncError = sync.errors[session.serverId];
          if (syncError) {
            warning = scrubMcpSecretText(
              `Pinned & saved (${renderPinnedCommandPreview(session.config.command ?? "", session.config.args ?? [])}), but live connect reported: ${syncError}`,
              session.secretValues,
            );
          }
        }

        return {
          ok: true,
          serverId: session.serverId,
          pinnedToolCount: pinRes.pinnedToolCount,
          toolHashesSha256: pinRes.toolHashesSha256,
          preview: session.preview,
          ...(warning ? { warning } : {}),
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          code: "install-failed",
          reason: scrubMcpSecretText(msg, session.secretValues),
        };
      }
    },
  );
}
