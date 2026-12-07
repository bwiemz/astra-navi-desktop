/**
 * Shared IPC contract and types for Astra Navi's Curated 1-Click MCP Directory,
 * Auto-Pinning Command Resolver (OWASP MCP04), and Pre-Run Tool-Schema Diff Approval (OWASP MCP03).
 *
 * Pure TypeScript (zero Node-only runtime imports) so both `tsconfig.node.json` and
 * `tsconfig.web.json` compile cleanly.
 */

export const MCP_DIRECTORY_ROOT_ID = "mcp-directory-root";

export const MCP_DIRECTORY_IPC = {
  listPresets: "mcp-directory:list-presets",
  resolvePin: "mcp-directory:resolve-pin",
  previewPreset: "mcp-directory:preview-preset",
  inspectSchemaDiff: "mcp-directory:inspect-schema-diff",
  approveAndInstall: "mcp-directory:approve-and-install",
} as const;

export type McpPresetCategory =
  | "local-files"
  | "developer"
  | "knowledge"
  | "smart-home"
  | "data"
  | "web";

export type McpPresetRiskBadge = "read-only-default" | "approval-gated" | "network";

export type McpDirectoryToolPolicy = "auto-read-only" | "ask" | "deny";

export type McpPackageEcosystem = "npm" | "pypi" | "binary";

export interface McpPresetArgSlot {
  id: string;
  label: string;
  description: string;
  required: boolean;
  kind: "path" | "string" | "url";
  placeholder?: string;
  defaultValue?: string;
  /** Optional CLI flag prepended before the value (e.g. `--repository`, `--db-path`). */
  flag?: string;
  /** When true, accepts multiple newline-separated values (e.g. multiple allowed folders). */
  multiple?: boolean;
}

export interface McpPresetEnvSlot {
  key: string;
  label: string;
  description: string;
  required: boolean;
  /** When true, UI renders masked password input and IPC redacts values in logs/responses. */
  secret: boolean;
  placeholder?: string;
  defaultValue?: string;
  format?: "string" | "url" | "token" | "path";
}

export interface McpDirectoryPreset {
  id: string;
  name: string;
  tagline: string;
  description: string;
  category: McpPresetCategory;
  riskBadge: McpPresetRiskBadge;
  ecosystem: McpPackageEcosystem;
  /** Exact immutable package specifier (e.g. `@scope/pkg@1.2.3` or `pkg==1.2.3`). */
  packageSpec: string;
  command: string;
  baseArgs: readonly string[];
  argSlots: readonly McpPresetArgSlot[];
  envSlots: readonly McpPresetEnvSlot[];
  defaultToolPolicy: McpDirectoryToolPolicy;
  defaultToolPermissions?: Readonly<Record<string, McpDirectoryToolPolicy>>;
  readOnlyAutoAllow: boolean;
  alwaysOffer?: boolean;
  setupNotes: string;
}

export interface McpPresetConfigInputs {
  serverId?: string;
  name?: string;
  args?: Readonly<Record<string, string | readonly string[]>>;
  env?: Readonly<Record<string, string>>;
  cwd?: string;
  readOnlyAutoAllow?: boolean;
  alwaysOffer?: boolean;
}

/** Redacted MCP server configuration preview safe for IPC responses, logs, and UI display. */
export interface RedactedMcpServerConfigPreview {
  id: string;
  name: string;
  transport: "stdio";
  enabled: boolean;
  command: string;
  args: string[];
  cwd?: string;
  envKeys: string[];
  secretEnvKeys: string[];
  /** Secret values are ALWAYS replaced with `"[redacted]"`. */
  redactedEnv: Record<string, string>;
  readOnlyAutoAllow: boolean;
  alwaysOffer: boolean;
  toolPermissions?: Record<string, McpDirectoryToolPolicy>;
}

export type McpPinErrorCode =
  | "empty-command"
  | "command-too-long"
  | "control-character"
  | "shell-metacharacter"
  | "unterminated-quote"
  | "shell-wrapper"
  | "privilege-wrapper"
  | "inline-code-exec"
  | "url-tarball-forbidden"
  | "unpinned-git-ref"
  | "floating-version-specifier"
  | "missing-package"
  | "invalid-package-name"
  | "registry-disallowed-host"
  | "registry-redirect-blocked"
  | "registry-timeout"
  | "registry-response-too-large"
  | "registry-error"
  | "launcher-validation-failed";

export interface McpPinResolutionEntry {
  packageName: string;
  ecosystem: "npm" | "pypi";
  requestedSpec: string;
  pinnedSpec: string;
  resolvedVersion: string;
  wasAlreadyPinned: boolean;
  source: "already-pinned" | "npm-registry" | "pypi-json";
}

export type McpPinResolveResult =
  | {
      ok: true;
      ecosystem: McpPackageEcosystem;
      pinnedCommand: string;
      pinnedArgs: string[];
      renderedCommand: string;
      resolutions: McpPinResolutionEntry[];
      warnings: string[];
    }
  | {
      ok: false;
      code: McpPinErrorCode;
      reason: string;
      warnings: string[];
    };

export type McpSchemaDiffStatus = "first-connect" | "unchanged" | "drifted";
export type McpToolChangeKind = "added" | "modified" | "removed" | "unchanged";

export interface McpToolDescriptionDiff {
  before: string;
  after: string;
}

export interface McpSchemaDiffFieldChange {
  path: string;
  kind: "changed" | "added" | "removed";
  beforePreview: string;
  afterPreview: string;
}

export interface McpToolSchemaDiffEntry {
  toolName: string;
  prefixedName: string;
  change: McpToolChangeKind;
  canonicalSha256: string;
  previousSha256?: string;
  descriptionPreview: string;
  descriptionDiff?: McpToolDescriptionDiff;
  fieldChanges?: McpSchemaDiffFieldChange[];
  requiredArgs: string[];
  schemaBytes: number;
  riskFlags: string[];
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface McpSchemaDiffReport {
  serverId: string;
  status: McpSchemaDiffStatus;
  /** Full 64-hex SHA-256 digest over sorted `(toolName, canonicalSha256)` pairs of discovered tools. */
  toolHashesSha256: string;
  /** Short 16-hex compatibility fingerprint matching `mcpToolsFingerprint`. */
  fingerprint: string;
  discoveredCount: number;
  counts: {
    added: number;
    modified: number;
    removed: number;
    unchanged: number;
  };
  tools: McpToolSchemaDiffEntry[];
  warnings: string[];
  summary: string;
}

export interface McpDirectoryListPresetsRequest {
  category?: McpPresetCategory;
  query?: string;
}

export interface McpDirectoryListPresetsResponse {
  ok: true;
  presets: McpDirectoryPreset[];
}

export interface McpDirectoryResolvePinRequest {
  rawCommand: string;
}

export type McpDirectoryResolvePinResponse = McpPinResolveResult;

export interface McpDirectoryPreviewPresetRequest {
  presetId: string;
  inputs?: McpPresetConfigInputs;
}

export type McpDirectoryPreviewPresetResponse =
  | {
      ok: true;
      preset: McpDirectoryPreset;
      preview: RedactedMcpServerConfigPreview;
      renderedCommand: string;
    }
  | {
      ok: false;
      reason: string;
      fieldErrors?: Record<string, string>;
    };

export type McpDirectoryInspectSchemaDiffRequest =
  | {
      source: "preset";
      presetId: string;
      inputs?: McpPresetConfigInputs;
    }
  | {
      source: "custom";
      serverId: string;
      name?: string;
      command: string;
      args?: readonly string[];
      env?: Readonly<Record<string, string>>;
      cwd?: string;
      readOnlyAutoAllow?: boolean;
      alwaysOffer?: boolean;
    };

export type McpDirectoryInspectSchemaDiffResponse =
  | {
      ok: true;
      serverId: string;
      preview: RedactedMcpServerConfigPreview;
      diff: McpSchemaDiffReport;
      approvalNonce: string;
      expiresAt: number;
    }
  | {
      ok: false;
      code: string;
      reason: string;
      fieldErrors?: Record<string, string>;
    };

export interface McpDirectoryApproveAndInstallRequest {
  serverId: string;
  approvalNonce: string;
  humanConfirmed: boolean;
  toolHashesSha256?: string;
}

export type McpDirectoryApproveAndInstallCode =
  | "encryption-locked"
  | "hands-off"
  | "sealed-store-required"
  | "human-confirmation-required"
  | "invalid-approval"
  | "expired-approval"
  | "approval-already-used"
  | "approval-digest-mismatch"
  | "server-limit-reached"
  | "validation-failed"
  | "install-failed";

export type McpDirectoryApproveAndInstallResponse =
  | {
      ok: true;
      serverId: string;
      pinnedToolCount: number;
      toolHashesSha256: string;
      preview: RedactedMcpServerConfigPreview;
      warning?: string;
    }
  | {
      ok: false;
      code: McpDirectoryApproveAndInstallCode;
      reason: string;
    };

/** Renderer-side API passed into `mountMcpDirectoryPanel(container, api)`. */
export interface McpDirectoryApi {
  listPresets(req?: McpDirectoryListPresetsRequest): Promise<McpDirectoryListPresetsResponse>;
  resolvePin(req: McpDirectoryResolvePinRequest): Promise<McpDirectoryResolvePinResponse>;
  previewPreset(req: McpDirectoryPreviewPresetRequest): Promise<McpDirectoryPreviewPresetResponse>;
  inspectSchemaDiff(
    req: McpDirectoryInspectSchemaDiffRequest,
  ): Promise<McpDirectoryInspectSchemaDiffResponse>;
  approveAndInstall(
    req: McpDirectoryApproveAndInstallRequest,
  ): Promise<McpDirectoryApproveAndInstallResponse>;
}
