import type {
  McpPackageEcosystem,
  McpPinErrorCode,
} from "../../shared/mcpDirectoryIpc.ts";
import type {
  McpLockfileToolInput,
  McpServerLockEntry,
} from "../mcpLockfile.ts";

export interface ParsedPackageSpecSlot {
  ecosystem: "npm" | "pypi";
  argIndex: number;
  /** Non-empty for `--package=spec`, `--from=spec`, `--with=spec` inline forms. */
  argPrefix: string;
  rawSpec: string;
  packageName: string;
  /** Optional Python extras suffix such as `[sqlite]`. */
  extras?: string;
  alreadyPinned: boolean;
  pinnedVersion?: string;
}

export type ParsePastedMcpCommandResult =
  | {
      ok: true;
      ecosystem: McpPackageEcosystem;
      command: string;
      args: string[];
      packages: ParsedPackageSpecSlot[];
      warnings: string[];
    }
  | {
      ok: false;
      code: McpPinErrorCode;
      reason: string;
      warnings: string[];
    };

export type EntryCommandCheckResult =
  | { ok: true }
  | { ok: false; code: McpPinErrorCode; reason: string };

export interface ResolvePinnedMcpCommandOptions {
  /** Injectable fetch implementation for offline/unit tests (defaults to global `fetch`). */
  fetchImpl?: typeof fetch;
  /** Request timeout in ms (default and hard cap: 10_000 ms). */
  timeoutMs?: number;
  /** Response body cap in bytes (default and hard cap: 512 KiB). */
  maxResponseBytes?: number;
  signal?: AbortSignal;
  /**
   * Optional origin override (validated against strict allowlist; non-allowlisted origins
   * fail closed with `registry-disallowed-host`).
   */
  npmRegistryOrigin?: string;
  pypiRegistryOrigin?: string;
}

export interface BoundedSchemaResult {
  normalized: Record<string, unknown> | null;
  rawBytes: number;
  schemaBytes: number;
  oversized: boolean;
  requiredArgs: string[];
}

export interface InspectAndDiffOptions {
  /** Optional raw pre-truncation tool descriptors keyed by tool name (from `McpClient.rawToolSnapshots`). */
  rawByToolName?: ReadonlyMap<string, McpLockfileToolInput>;
}

export interface McpApprovalBindingInput {
  serverId: string;
  command: string;
  args: readonly string[];
  toolHashesSha256: string;
  ttlMs?: number;
}

export interface McpApprovalToken {
  approvalNonce: string;
  bindingDigest: string;
  serverId: string;
  command: string;
  args: readonly string[];
  toolHashesSha256: string;
  createdAt: number;
  expiresAt: number;
}

export interface StoredApprovalRecord {
  token: McpApprovalToken;
  used: boolean;
}

export interface ApproveAndPinMcpServerInput {
  serverId: string;
  command: string;
  args: readonly string[];
  approvalNonce: string;
  humanConfirmed: boolean;
  discoveredTools: readonly McpLockfileToolInput[];
  expectedToolHashesSha256?: string;
}

export type ApproveAndPinMcpServerResult =
  | {
      ok: true;
      serverId: string;
      pinnedToolCount: number;
      toolHashesSha256: string;
      lockedEntry: McpServerLockEntry;
    }
  | {
      ok: false;
      code:
        | "human-confirmation-required"
        | "validation-failed"
        | "invalid-approval"
        | "approval-already-used"
        | "expired-approval"
        | "approval-digest-mismatch";
      reason: string;
    };
