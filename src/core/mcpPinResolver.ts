import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  McpClient,
  McpServerConfigSchema,
  sanitizeMcpMetadataText,
  type McpServerConfig,
  type McpToolDescriptor,
} from "./mcpClient.ts";
import {
  buildToolSchemaDiff,
  canonicalJson,
  computeMcpAnnotationsDigest,
  computeMcpToolDigest,
  isLegacyAnnotationSpoof,
  mcpToolsFingerprint,
  normalizeToolAnnotations,
  normalizeToolSnapshot,
  type McpLockfileStore,
  type McpLockfileToolInput,
} from "./mcpLockfile.ts";
import { hasControlChars, renderPinnedCommandPreview } from "./mcpDirectory.ts";
import type {
  McpPinResolutionEntry,
  McpPinResolveResult,
  McpSchemaDiffFieldChange,
  McpSchemaDiffReport,
  McpSchemaDiffStatus,
  McpToolSchemaDiffEntry,
} from "../shared/mcpDirectoryIpc.ts";
import { tokenizeWithoutShell } from "./mcpPinResolver/commandSpecs.ts";
import {
  parseAndValidateMcpCommandTokens,
  validateMcpLauncherCommand,
} from "./mcpPinResolver/commandTokens.ts";
import {
  DEFAULT_APPROVAL_TTL_MS,
  MAX_APPROVAL_TTL_MS,
  MAX_DESCRIPTION_PREVIEW_CHARS,
  MAX_NORMALIZED_SCHEMA_BYTES,
  MAX_PASTED_COMMAND_CHARS,
  MAX_RAW_SNAPSHOT_DESCRIPTION_CHARS,
  MAX_REGISTRY_RESPONSE_BYTES,
  MAX_REGISTRY_TIMEOUT_MS,
  SAFE_SERVER_ID_RE,
  SHA256_HEX_RE,
  SHELL_META_ANYWHERE_RE,
} from "./mcpPinResolver/constants.ts";
import {
  fetchExactPackageVersion,
  validateRegistryMetadataUrl,
} from "./mcpPinResolver/registryResolver.ts";
import {
  collectToolRiskFlags,
  computeToolHashesDigest,
  computeToolInputsDigest,
  formatBoundedPreview,
  normalizeSchemaLinear,
} from "./mcpPinResolver/schemaDiffHelpers.ts";
import type {
  ApproveAndPinMcpServerInput,
  ApproveAndPinMcpServerResult,
  InspectAndDiffOptions,
  McpApprovalBindingInput,
  McpApprovalToken,
  ParsePastedMcpCommandResult,
  ParsedPackageSpecSlot,
  ResolvePinnedMcpCommandOptions,
  StoredApprovalRecord,
} from "./mcpPinResolver/types.ts";

export {
  DEFAULT_APPROVAL_TTL_MS,
  MAX_APPROVAL_TTL_MS,
  MAX_NORMALIZED_SCHEMA_BYTES,
  MAX_PASTED_COMMAND_CHARS,
  MAX_REGISTRY_RESPONSE_BYTES,
  MAX_REGISTRY_TIMEOUT_MS,
  computeToolHashesDigest,
  computeToolInputsDigest,
  parseAndValidateMcpCommandTokens,
  validateMcpLauncherCommand,
  validateRegistryMetadataUrl,
};

export type {
  ApproveAndPinMcpServerInput,
  ApproveAndPinMcpServerResult,
  InspectAndDiffOptions,
  McpApprovalBindingInput,
  McpApprovalToken,
  ParsePastedMcpCommandResult,
  ParsedPackageSpecSlot,
  ResolvePinnedMcpCommandOptions,
};

/**
 * Auto-Pinning MCP Command Resolver (OWASP MCP04) and Pre-Run Tool-Schema Diff Approval
 * Engine (OWASP MCP03).
 *
 * Security invariants:
 * - Zero shell execution (`shell: false`): pasted commands are tokenized directly and fail closed
 *   on shell metacharacters, control chars, shell/privilege wrappers, URL tarballs, and unpinned
 *   git refs (only 40-char immutable commit SHAs allowed for `git+https://`).
 * - Registry pin lookups strictly allowlist `https://registry.npmjs.org` and `https://pypi.org`
 *   with `redirect: "error"`, 10s hard timeout, and 512 KiB streaming body cap — never executing
 *   any package code during resolution.
 * - Pre-run MCP03 schema inspection computes canonical SHA-256 digests reusing `McpLockfileStore`,
 *   bounds untrusted descriptions before regex checks, normalizes schemas linearly <= 12 KiB, and
 *   binds a single-use cryptographic `approvalNonce` to `(serverId, command, args, toolHashesSha256)`.
 */

/**
 * Safely tokenizes and validates a pasted MCP launcher command (`npx`, `npx -y`, `pnpx`, `bunx`,
 * `uvx`, `uvx --from ...`, `uv tool run ...`, or direct local binary) WITHOUT invoking any shell.
 */
export function parsePastedMcpCommand(rawCommand: string): ParsePastedMcpCommandResult {
  if (typeof rawCommand !== "string") {
    return {
      ok: false,
      code: "empty-command",
      reason: "Command must be a non-empty string.",
      warnings: [],
    };
  }
  if (rawCommand.length > MAX_PASTED_COMMAND_CHARS) {
    return {
      ok: false,
      code: "command-too-long",
      reason: `Pasted command exceeds ${MAX_PASTED_COMMAND_CHARS} characters.`,
      warnings: [],
    };
  }
  if (hasControlChars(rawCommand)) {
    return {
      ok: false,
      code: "control-character",
      reason: "Pasted MCP command contains forbidden control characters (newlines, NUL, or control bytes).",
      warnings: [],
    };
  }
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: "empty-command",
      reason: "Paste an npx, uvx, or direct local binary MCP command first.",
      warnings: [],
    };
  }
  if (SHELL_META_ANYWHERE_RE.test(trimmed)) {
    return {
      ok: false,
      code: "shell-metacharacter",
      reason:
        "Pasted MCP command contains forbidden shell metacharacters (;, &&, ||, |, backticks, $(...), >, or <).",
      warnings: [],
    };
  }

  const tokenized = tokenizeWithoutShell(trimmed);
  if (!tokenized.ok) {
    return { ok: false, code: tokenized.code, reason: tokenized.reason, warnings: [] };
  }
  const [command, ...args] = tokenized.tokens;
  if (!command) {
    return {
      ok: false,
      code: "empty-command",
      reason: "Paste an npx, uvx, or direct local binary MCP command first.",
      warnings: [],
    };
  }
  return parseAndValidateMcpCommandTokens(command, args);
}

/**
 * Parses a pasted MCP launcher command, resolves any unpinned npm/PyPI package specifiers to
 * exact immutable versions via strict HTTPS registry metadata lookups (never executing package
 * code), and validates the resulting command against `validateMcpStdioLauncher` (OWASP MCP04).
 */
export async function resolvePinnedMcpCommand(
  rawCommand: string,
  opts: ResolvePinnedMcpCommandOptions = {},
): Promise<McpPinResolveResult> {
  const parsed = parsePastedMcpCommand(rawCommand);
  if (!parsed.ok) {
    return parsed;
  }

  const pinnedArgs = [...parsed.args];
  const resolutions: McpPinResolutionEntry[] = [];
  const warnings = [...parsed.warnings];

  for (const slot of parsed.packages) {
    if (slot.alreadyPinned) {
      resolutions.push({
        packageName: slot.packageName,
        ecosystem: slot.ecosystem,
        requestedSpec: slot.rawSpec,
        pinnedSpec: slot.rawSpec,
        resolvedVersion: slot.pinnedVersion ?? "",
        wasAlreadyPinned: true,
        source: "already-pinned",
      });
      continue;
    }

    const fetched = await fetchExactPackageVersion(slot.ecosystem, slot.packageName, opts);
    if (!fetched.ok) {
      return {
        ok: false,
        code: fetched.code,
        reason: fetched.reason,
        warnings,
      };
    }

    const pinnedSpec =
      slot.ecosystem === "npm"
        ? `${slot.packageName}@${fetched.version}`
        : `${slot.packageName}${slot.extras ?? ""}==${fetched.version}`;

    pinnedArgs[slot.argIndex] = `${slot.argPrefix}${pinnedSpec}`;
    resolutions.push({
      packageName: slot.packageName,
      ecosystem: slot.ecosystem,
      requestedSpec: slot.rawSpec,
      pinnedSpec,
      resolvedVersion: fetched.version,
      wasAlreadyPinned: false,
      source: fetched.source,
    });
  }

  // Final OWASP MCP04 gate against `validateMcpStdioLauncher` from `src/core/mcpClient.ts`.
  const launcherCheck = validateMcpLauncherCommand(parsed.command, pinnedArgs);
  if (!launcherCheck.ok || launcherCheck.blocked || launcherCheck.violations.length > 0) {
    return {
      ok: false,
      code: "launcher-validation-failed",
      reason:
        launcherCheck.violations[0]?.message ??
        "Pinned MCP launcher command failed OWASP MCP04 validation.",
      warnings,
    };
  }

  return {
    ok: true,
    ecosystem: parsed.ecosystem,
    pinnedCommand: parsed.command,
    pinnedArgs,
    renderedCommand: renderPinnedCommandPreview(parsed.command, pinnedArgs),
    resolutions,
    warnings,
  };
}

/**
 * Computes a complete pre-run OWASP MCP03 Tool-Schema Diff against `McpLockfileStore`
 * without writing to the lockfile or exposing any tool to the model.
 */
export function inspectAndDiffMcpTools(
  serverId: string,
  discoveredTools: readonly McpToolDescriptor[],
  lockfileStore: McpLockfileStore,
  options: InspectAndDiffOptions = {},
): McpSchemaDiffReport {
  const cleanServerId = serverId.trim().toLowerCase();
  if (!SAFE_SERVER_ID_RE.test(cleanServerId)) {
    throw new Error(`Invalid MCP serverId "${serverId}".`);
  }

  const lockedServer = lockfileStore.getServerEntry(cleanServerId);
  const hadLockedServer = lockedServer !== undefined;

  const entries: McpToolSchemaDiffEntry[] = [];
  const rawToolsForDigest: McpLockfileToolInput[] = [];
  const seenNames = new Set<string>();
  const warnings: string[] = [];

  for (const tool of discoveredTools) {
    if (seenNames.has(tool.name)) continue;
    seenNames.add(tool.name);

    const rawInput = options.rawByToolName?.get(tool.name) ?? tool;
    const rawDesc = typeof rawInput.description === "string" ? rawInput.description : "";
    const boundedRawInput: McpLockfileToolInput = {
      name: rawInput.name,
      description:
        rawDesc.length > MAX_RAW_SNAPSHOT_DESCRIPTION_CHARS
          ? rawDesc.slice(0, MAX_RAW_SNAPSHOT_DESCRIPTION_CHARS)
          : rawDesc,
      ...(rawInput.inputSchema !== undefined ? { inputSchema: rawInput.inputSchema } : {}),
    };
    const actualSnap = normalizeToolSnapshot(boundedRawInput);
    const canonicalSha256 = computeMcpToolDigest(actualSnap);
    rawToolsForDigest.push(actualSnap);

    const schemaInfo = normalizeSchemaLinear(actualSnap.inputSchema);
    const descriptionPreview = sanitizeMcpMetadataText(rawDesc, MAX_DESCRIPTION_PREVIEW_CHARS);

    const locked = lockedServer?.tools[tool.name];
    const actualAnnotations = normalizeToolAnnotations(rawInput.annotations ?? tool.annotations);
    const actualAnnotationsDigest = computeMcpAnnotationsDigest(actualAnnotations);
    const lockedAnnotationsDigest =
      locked?.annotationsSha256 ??
      (locked?.annotations ? computeMcpAnnotationsDigest(locked.annotations) : null);
    const annotationsDrifted = locked
      ? lockedAnnotationsDigest !== null
        ? lockedAnnotationsDigest !== actualAnnotationsDigest
        : isLegacyAnnotationSpoof(actualAnnotations)
      : false;
    let change: McpToolSchemaDiffEntry["change"];
    let previousSha256: string | undefined;
    let descriptionDiff: McpToolSchemaDiffEntry["descriptionDiff"];
    let fieldChanges: McpSchemaDiffFieldChange[] | undefined;

    if (!locked) {
      change = "added";
    } else if (locked.sha256 !== canonicalSha256 || annotationsDrifted) {
      change = "modified";
      previousSha256 = locked.sha256;
      const diff = buildToolSchemaDiff(
        cleanServerId,
        "drifted",
        locked.snapshot,
        actualSnap,
        locked.sha256,
        canonicalSha256,
      );
      if (locked.snapshot.description !== actualSnap.description) {
        descriptionDiff = {
          before: sanitizeMcpMetadataText(locked.snapshot.description, MAX_DESCRIPTION_PREVIEW_CHARS),
          after: descriptionPreview,
        };
      }
      const changes: McpSchemaDiffFieldChange[] = diff.changes.map((c) => ({
        path: c.path,
        kind: c.kind,
        beforePreview: formatBoundedPreview(c.before),
        afterPreview: formatBoundedPreview(c.after),
      }));
      if (annotationsDrifted) {
        changes.push({
          path: "annotations",
          kind: "changed",
          beforePreview: formatBoundedPreview(locked.annotations ?? null),
          afterPreview: formatBoundedPreview(actualAnnotations ?? null),
        });
      }
      if (changes.length > 0) {
        fieldChanges = changes;
      }
    } else {
      change = "unchanged";
      previousSha256 = locked.sha256;
    }

    const riskFlags = collectToolRiskFlags(
      tool,
      rawDesc,
      schemaInfo.oversized,
      change,
      hadLockedServer,
    );

    if (riskFlags.includes("prompt-injection-markers")) {
      warnings.push(
        `Tool "mcp:${cleanServerId}.${tool.name}" description contains suspicious prompt-injection or exfiltration markers.`,
      );
    }

    entries.push({
      toolName: tool.name,
      prefixedName: `mcp:${cleanServerId}.${tool.name}`,
      change,
      canonicalSha256,
      ...(previousSha256 ? { previousSha256 } : {}),
      descriptionPreview,
      ...(descriptionDiff ? { descriptionDiff } : {}),
      ...(fieldChanges ? { fieldChanges } : {}),
      requiredArgs: schemaInfo.requiredArgs,
      schemaBytes: schemaInfo.schemaBytes,
      riskFlags,
      ...(tool.annotations ? { annotations: { ...tool.annotations } } : {}),
    });
  }

  // Detect tools previously locked that are now absent from the server manifest.
  if (lockedServer) {
    for (const [lockedName, lockedEntry] of Object.entries(lockedServer.tools)) {
      if (seenNames.has(lockedName)) continue;
      const schemaInfo = normalizeSchemaLinear(lockedEntry.snapshot.inputSchema);
      entries.push({
        toolName: lockedName,
        prefixedName: `mcp:${cleanServerId}.${lockedName}`,
        change: "removed",
        canonicalSha256: "",
        previousSha256: lockedEntry.sha256,
        descriptionPreview: sanitizeMcpMetadataText(
          lockedEntry.snapshot.description,
          MAX_DESCRIPTION_PREVIEW_CHARS,
        ),
        requiredArgs: schemaInfo.requiredArgs,
        schemaBytes: schemaInfo.schemaBytes,
        riskFlags: ["removed-tool"],
      });
    }
  }

  entries.sort((a, b) => (a.toolName < b.toolName ? -1 : a.toolName > b.toolName ? 1 : 0));

  const counts = {
    added: entries.filter((e) => e.change === "added").length,
    modified: entries.filter((e) => e.change === "modified").length,
    removed: entries.filter((e) => e.change === "removed").length,
    unchanged: entries.filter((e) => e.change === "unchanged").length,
  };

  let status: McpSchemaDiffStatus;
  if (!hadLockedServer) {
    status = "first-connect";
  } else if (counts.added > 0 || counts.modified > 0 || counts.removed > 0) {
    status = "drifted";
  } else {
    status = "unchanged";
  }

  const activeEntries = entries.filter((e) => e.change !== "removed");
  const toolHashesSha256 = computeToolHashesDigest(activeEntries);
  const fingerprint = mcpToolsFingerprint(rawToolsForDigest);

  const summaryLines: string[] = [
    `MCP03 Pre-Run Schema Inspection for "${cleanServerId}" [${status.toUpperCase()}]`,
    `Active tools: ${activeEntries.length} (added=${counts.added}, modified=${counts.modified}, removed=${counts.removed}, unchanged=${counts.unchanged})`,
    `Manifest SHA-256: ${toolHashesSha256}`,
  ];
  for (const entry of entries) {
    const hashNote =
      entry.change === "modified"
        ? `${entry.previousSha256?.slice(0, 12) ?? "?"} -> ${entry.canonicalSha256.slice(0, 12)}`
        : entry.change === "removed"
          ? `was ${entry.previousSha256?.slice(0, 12) ?? "?"}`
          : entry.canonicalSha256.slice(0, 12);
    const flagNote = entry.riskFlags.length > 0 ? ` [${entry.riskFlags.join(", ")}]` : "";
    summaryLines.push(`- [${entry.change.toUpperCase()}] ${entry.prefixedName} (${hashNote})${flagNote}`);
  }

  return {
    serverId: cleanServerId,
    status,
    toolHashesSha256,
    fingerprint,
    discoveredCount: activeEntries.length,
    counts,
    tools: entries,
    warnings,
    summary: summaryLines.join("\n"),
  };
}

/**
 * Probes a validated stdio MCP server in read-only discovery mode (`initialize` + `tools/list` ONLY),
 * closes the child subprocess immediately before returning, and NEVER calls any tool or writes to
 * config/lockfile.
 */
export async function probeStdioMcpTools(
  config: McpServerConfig,
  options: { timeoutMs?: number } = {},
): Promise<{
  tools: McpToolDescriptor[];
  rawByToolName: Map<string, McpLockfileToolInput>;
}> {
  if (config.transport !== "stdio" || !config.command) {
    throw new Error("probeStdioMcpTools requires a validated stdio MCP server configuration.");
  }
  const launcher = validateMcpLauncherCommand(config.command, config.args ?? []);
  if (!launcher.ok || launcher.blocked) {
    throw new Error(launcher.violations[0]?.message ?? "Blocked unsafe MCP stdio launcher.");
  }
  const validated = McpServerConfigSchema.parse({
    ...config,
    allowUnsafeLauncher: false,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });

  const client = new McpClient(validated);
  try {
    await client.initialize();
    const tools = await client.listTools();
    const rawByToolName = new Map<string, McpLockfileToolInput>();
    for (const [name, snap] of client.rawToolSnapshots.entries()) {
      rawByToolName.set(name, snap);
    }
    return { tools: [...tools], rawByToolName };
  } finally {
    await client.close().catch(() => undefined);
  }
}

export function computeApprovalBindingDigest(input: {
  serverId: string;
  command: string;
  args: readonly string[];
  toolHashesSha256: string;
}): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        serverId: input.serverId.trim().toLowerCase(),
        command: input.command,
        args: [...input.args],
        toolHashesSha256: input.toolHashesSha256.trim().toLowerCase(),
      }),
      "utf8",
    )
    .digest("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a.trim().toLowerCase(), "utf8");
  const bufB = Buffer.from(b.trim().toLowerCase(), "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Single-use in-memory ledger of pending MCP03 human approval tokens. */
export class McpApprovalLedger {
  private readonly records = new Map<string, StoredApprovalRecord>();
  private readonly maxRecords: number;
  private readonly now: () => number;

  constructor(options: { maxRecords?: number; now?: () => number } = {}) {
    this.maxRecords = Math.max(8, options.maxRecords ?? 64);
    this.now = options.now ?? (() => Date.now());
  }

  private pruneExpired(): void {
    const t = this.now();
    for (const [nonce, rec] of this.records) {
      if (rec.used || t > rec.token.expiresAt) {
        if (t > rec.token.expiresAt + 60_000) {
          this.records.delete(nonce);
        }
      }
    }
    while (this.records.size >= this.maxRecords) {
      const oldestKey = this.records.keys().next().value;
      if (!oldestKey) break;
      this.records.delete(oldestKey);
    }
  }

  issue(input: McpApprovalBindingInput): McpApprovalToken {
    const serverId = input.serverId.trim().toLowerCase();
    if (!SAFE_SERVER_ID_RE.test(serverId)) {
      throw new Error(`Invalid MCP serverId "${input.serverId}".`);
    }
    const launcher = validateMcpLauncherCommand(input.command, input.args);
    if (!launcher.ok || launcher.blocked) {
      throw new Error(
        launcher.violations[0]?.message ?? "Cannot issue approval token for an unsafe launcher.",
      );
    }
    const toolHashesSha256 = input.toolHashesSha256.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(toolHashesSha256)) {
      throw new Error("Invalid toolHashesSha256 digest (expected 64-char hex SHA-256).");
    }

    this.pruneExpired();
    const createdAt = this.now();
    const ttl = Math.min(MAX_APPROVAL_TTL_MS, Math.max(1_000, input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS));
    const approvalNonce = randomBytes(24).toString("hex");
    const bindingDigest = computeApprovalBindingDigest({
      serverId,
      command: input.command,
      args: input.args,
      toolHashesSha256,
    });

    const token: McpApprovalToken = {
      approvalNonce,
      bindingDigest,
      serverId,
      command: input.command,
      args: [...input.args],
      toolHashesSha256,
      createdAt,
      expiresAt: createdAt + ttl,
    };
    this.records.set(approvalNonce, { token, used: false });
    return { ...token, args: [...token.args] };
  }

  peek(approvalNonce: string): StoredApprovalRecord | undefined {
    const clean = approvalNonce.trim();
    if (!clean) return undefined;
    return this.records.get(clean);
  }

  verifyAndConsume(input: {
    approvalNonce: string;
    serverId: string;
    command: string;
    args: readonly string[];
    toolHashesSha256: string;
  }):
    | { ok: true; token: McpApprovalToken }
    | {
        ok: false;
        code: "invalid-approval" | "approval-already-used" | "expired-approval" | "approval-digest-mismatch";
        reason: string;
      } {
    const cleanNonce = input.approvalNonce.trim();
    const record = cleanNonce ? this.records.get(cleanNonce) : undefined;
    if (!record) {
      return {
        ok: false,
        code: "invalid-approval",
        reason: "Unknown or missing MCP approval token. Re-inspect tools before approving.",
      };
    }
    if (record.used) {
      return {
        ok: false,
        code: "approval-already-used",
        reason: "This MCP approval token has already been used. Re-inspect tools for a fresh token.",
      };
    }
    if (this.now() > record.token.expiresAt) {
      record.used = true;
      return {
        ok: false,
        code: "expired-approval",
        reason: "MCP approval token expired. Re-inspect tools to review fresh schemas before approving.",
      };
    }

    const expectedDigest = computeApprovalBindingDigest({
      serverId: input.serverId,
      command: input.command,
      args: input.args,
      toolHashesSha256: input.toolHashesSha256,
    });
    if (!constantTimeHexEqual(record.token.bindingDigest, expectedDigest)) {
      return {
        ok: false,
        code: "approval-digest-mismatch",
        reason:
          "MCP server command, arguments, or discovered tool schemas changed since inspection. Stale approval token rejected — re-inspect and approve the updated diff.",
      };
    }

    record.used = true;
    return { ok: true, token: { ...record.token, args: [...record.token.args] } };
  }
}

const defaultApprovalLedger = new McpApprovalLedger();

/**
 * Generates a single-use cryptographic `approvalNonce` bound to the exact
 * `(serverId, command, args, toolHashesSha256)` digest.
 */
export function createApprovalToken(
  input: McpApprovalBindingInput,
  ledger: McpApprovalLedger = defaultApprovalLedger,
): McpApprovalToken {
  return ledger.issue(input);
}

export interface ApproveAndPinMcpServerDeps {
  lockfileStore: McpLockfileStore;
  ledger?: McpApprovalLedger;
}

/**
 * Verifies explicit human confirmation and the single-use `approvalNonce` against the exact
 * `(serverId, command, args, toolHashesSha256)` digest, then durably pins the tools into
 * `McpLockfileStore` (via `writeFileDurably` / `SealedDocument`). Zero writes happen if any check fails.
 */
export async function approveAndPinMcpServer(
  input: ApproveAndPinMcpServerInput,
  deps: ApproveAndPinMcpServerDeps,
): Promise<ApproveAndPinMcpServerResult> {
  if (input.humanConfirmed !== true) {
    return {
      ok: false,
      code: "human-confirmation-required",
      reason: "Explicit human confirmation is required before pinning MCP tools.",
    };
  }

  const serverId = input.serverId.trim().toLowerCase();
  if (!SAFE_SERVER_ID_RE.test(serverId)) {
    return {
      ok: false,
      code: "validation-failed",
      reason: `Invalid MCP serverId "${input.serverId}".`,
    };
  }

  const launcher = validateMcpLauncherCommand(input.command, input.args);
  if (!launcher.ok || launcher.blocked) {
    return {
      ok: false,
      code: "validation-failed",
      reason:
        launcher.violations[0]?.message ?? "Blocked unsafe MCP launcher during approval/pinning.",
    };
  }

  const toolsToPin: McpLockfileToolInput[] = input.discoveredTools.map((tool) => {
    const rawDesc = typeof tool.description === "string" ? tool.description : "";
    const snapshot = normalizeToolSnapshot({
      name: tool.name,
      description:
        rawDesc.length > MAX_RAW_SNAPSHOT_DESCRIPTION_CHARS
          ? rawDesc.slice(0, MAX_RAW_SNAPSHOT_DESCRIPTION_CHARS)
          : rawDesc,
      ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
    });
    return {
      ...snapshot,
      ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
    };
  });

  const actualToolHashesSha256 = computeToolInputsDigest(toolsToPin);
  if (
    input.expectedToolHashesSha256 !== undefined &&
    !constantTimeHexEqual(input.expectedToolHashesSha256, actualToolHashesSha256)
  ) {
    return {
      ok: false,
      code: "approval-digest-mismatch",
      reason:
        "Discovered tool hashes do not match the expected MCP03 diff digest. Re-inspect before approving.",
    };
  }

  const ledger = deps.ledger ?? defaultApprovalLedger;
  const verification = ledger.verifyAndConsume({
    approvalNonce: input.approvalNonce,
    serverId,
    command: input.command,
    args: input.args,
    toolHashesSha256: actualToolHashesSha256,
  });
  if (!verification.ok) {
    return verification;
  }

  const lockedEntry = await deps.lockfileStore.approveServerTools(serverId, toolsToPin);
  return {
    ok: true,
    serverId,
    pinnedToolCount: Object.keys(lockedEntry.tools).length,
    toolHashesSha256: actualToolHashesSha256,
    lockedEntry,
  };
}
