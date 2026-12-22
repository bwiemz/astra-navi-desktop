import { redactDataImageUris } from "../continuity.ts";
import { DataRoutingPolicy } from "../dataRoutingPolicy.ts";
import { extractMemoryPathRefs, getCrossSlashAtPlusVariants } from "../exclusionPolicy.ts";
import { hashApprovalCommand } from "../missionApproval.ts";
import {
  isPrivatePath,
  isSensitivePath,
  resolveToolPath,
  type PolicyContext,
} from "../permissions.ts";
import { canonicalJsonBytes } from "../pluginSdk.ts";
import {
  classifyToolSequenceRole,
  decodeFileUriInput,
  safePercentDecode,
  type ToolSequenceClassification,
} from "../riskRules.ts";
import { hidePrivateKeyBlocks, withoutSecrets } from "../secrets.ts";

/** Names a device may send. One with no registered handler is refused, not run (501 at the Station). */
export const DEFAULT_ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  "ping",
  "status",
  "chat",
  "say",
  "stop",
  "cancel",
  "approve",
  "mission_list",
  "mission_status",
  "mission_steer",
  "mission_stop",
  "workflow_list",
  "workflow_run",
  "queue_list",
  "queue_cancel",
  "export",
  "export_memory",
  "export_render",
  "wake_node",
  "sync_memory",
  "coach_start",
  "coach_next",
  "coach_stop",
]);

/**
 * While he practises a lesson only the PC drives the coach (its overlay buttons, his voice and
 * `coach.action`); the station's, the phone's and the daemon's coach calls are refused (D-14).
 */
export const PRACTICE_RUNNING = "A practice is running on the PC.";

export const DESTRUCTIVE_COMMANDS: ReadonlySet<string> = new Set([
  "mission_stop",
  "workflow_run",
  "queue_cancel",
  "cancel",
  "export",
  "export_memory",
  "export_render",
  "sync_memory",
]);

export const CONFIRMATION_TOKEN_TTL_MS = 2 * 60_000;

export const COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
// eslint-disable-next-line no-control-regex
export const UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const AWS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;

const FORBIDDEN_OUTBOUND_KEYS: ReadonlySet<string> = new Set([
  "credentials",
  "credential",
  "secrets",
  "secret",
  "apikey",
  "authtoken",
  "privatekey",
  "password",
  "passwd",
  "privatememory",
  "memories",
  "memorydump",
  "vault",
  "vaultitems",
  "screencapture",
  "screenshot",
  "desktopchat",
  "notifications",
  "rawnotice",
  "cookies",
  "sessiontoken",
  "accesstoken",
  "refreshtoken",
  "database64",
]);

export function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function scrubString(text: string): string {
  return withoutSecrets(
    hidePrivateKeyBlocks(redactDataImageUris(text), "[redacted-private-key]").replace(
      AWS_KEY_RE,
      "[hidden]",
    ),
  );
}

/** Canonical 64-hex SHA-256 digest binding a cross-device command name and its params. */
export function canonicalCommandActionDigest(
  command: string,
  params: Record<string, unknown>,
): string {
  return hashApprovalCommand(canonicalJsonBytes({ command, params }).toString("utf8"));
}

/** Strips forbidden private/secret keys and inline secrets/base64 images from outbound payloads. */
export function sanitizeOutboundPayload<T>(payload: T, depth = 0): T {
  if (depth > 16) return "[truncated]" as unknown as T;
  if (typeof payload === "string") {
    return scrubString(payload) as unknown as T;
  }
  if (Array.isArray(payload)) {
    return payload.map((item) => sanitizeOutboundPayload(item, depth + 1)) as unknown as T;
  }
  if (typeof payload === "object" && payload !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
      if (FORBIDDEN_OUTBOUND_KEYS.has(normalizeKey(key))) continue;
      if (value === undefined) continue;
      out[key] = sanitizeOutboundPayload(value, depth + 1);
    }
    return out as T;
  }
  return payload;
}

export function containsUnsafeControlChars(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === "string") return UNSAFE_CHARS_RE.test(value);
  if (Array.isArray(value)) return value.some((item) => containsUnsafeControlChars(item, depth + 1));
  if (typeof value === "object" && value !== null) {
    return Object.entries(value as Record<string, unknown>).some(
      ([k, v]) => UNSAFE_CHARS_RE.test(k) || containsUnsafeControlChars(v, depth + 1),
    );
  }
  return false;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const PATH_PARAM_KEYS: ReadonlySet<string> = new Set([
  "path",
  "paths",
  "outpath",
  "outpaths",
  "file",
  "files",
  "fileuri",
  "filepath",
  "filepaths",
  "target",
  "targets",
  "source",
  "sources",
  "sourcepath",
  "sourcepaths",
  "output",
  "outputs",
  "outputpath",
  "dest",
  "destination",
  "dir",
  "dirs",
  "directory",
  "cwd",
  "uri",
  "uris",
]);

const PATH_SHAPED_VALUE_RE =
  /^(?:~(?:[\\/]|$)|\/|\.\.?[\\/]|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$))|file:(?:\/\/|\/|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$))))/i;

const CROSS_DEVICE_PRIVATE_READ_COMMANDS: ReadonlySet<string> = new Set([
  "look_at_screen",
  "listen_to_pc",
  "borrow_phone_camera",
  "notifications",
  "agenda",
  "search_connectors",
  "recall",
  "read_file",
  "clipboard",
  "memory_search",
  "memory_get",
  "episodic_search",
]);

export const CROSS_DEVICE_EGRESS_COMMANDS: ReadonlySet<string> = new Set([
  "export",
  "export_memory",
  "export_render",
  "sync_memory",
  "workflow_run",
  "wake_node",
  "web_search",
  "read_web_page",
  "research",
  "phone",
  "remote",
  "open",
  "weather",
  "keep_watch",
]);

const CROSS_DEVICE_EGRESS_NAME_RE =
  /(?:^|_)(?:export|sync|send|post|upload|publish|share|webhook|http|fetch|email|mail|notify|push|wake|exfil)(?:$|_)/i;
const CROSS_DEVICE_READ_NAME_RE =
  /(?:^|_)(?:read|get|search|query|inspect|dump|listen|look|camera|clipboard|recall|memory|notice|agenda)(?:$|_)/i;

/**
 * Classifies a cross-device command for OWASP MCP10 `ToolSequenceGuard` enforcement (`T-5b`).
 * Built-in tool names delegate directly to `classifyToolSequenceRole`; cross-device read and
 * outbound/export/sync commands map cleanly into `private_read` / `exfil_egress`.
 */
export function classifyCrossDeviceSequenceRole(
  command: string,
  params: Record<string, unknown>,
  policy: PolicyContext,
): ToolSequenceClassification {
  const builtin = classifyToolSequenceRole(command, params, { context: policy });
  if (builtin.role !== "neutral") {
    return builtin;
  }
  const lower = command.trim().toLowerCase();
  const isExportMemory = lower === "export_memory" || lower === "sync_memory";
  if (isExportMemory) {
    return {
      role: "exfil_egress",
      sensitive: true,
      reads: true,
      target: command,
      what: `cross-device "${command}"`,
    };
  }
  if (CROSS_DEVICE_EGRESS_COMMANDS.has(lower) || CROSS_DEVICE_EGRESS_NAME_RE.test(lower)) {
    return {
      role: "exfil_egress",
      sensitive: true,
      target: command,
    };
  }
  if (CROSS_DEVICE_PRIVATE_READ_COMMANDS.has(lower) || CROSS_DEVICE_READ_NAME_RE.test(lower)) {
    return {
      role: "private_read",
      sensitive: true,
      target: command,
      what: `cross-device "${command}"`,
    };
  }
  return { role: "neutral", sensitive: false };
}

export async function checkCandidatePathAgainstPolicy(
  raw: string,
  keyLabel: string,
  policy: PolicyContext,
  dataRoutingPolicy: DataRoutingPolicy | undefined,
  makePolicyError: (message: string) => Error,
): Promise<void> {
  const trimmed = raw.trim();
  if (!trimmed) return;
  const rawVariants = new Set<string>([trimmed, ...getCrossSlashAtPlusVariants(trimmed)]);
  const allPaths = new Set<string>();
  for (const item of rawVariants) {
    let candidate = item.trim();
    if (!candidate) continue;
    const uriDecoded = decodeFileUriInput(candidate);
    candidate = uriDecoded !== candidate ? uriDecoded : safePercentDecode(candidate);
    const reDecoded = decodeFileUriInput(candidate);
    if (reDecoded !== candidate) {
      candidate = reDecoded;
    }
    const slashNorm = candidate.replace(/\\/g, "/");
    let winNorm = slashNorm.replace(/^\/([a-zA-Z]:\/)/, "$1").replace(/^\/+(?=~(?:\/|$))/, "");
    if (process.platform !== "win32") {
      winNorm = winNorm.replace(/^[A-Za-z]:(?=~(?:\/|$))/, "");
    }
    allPaths.add(candidate);
    allPaths.add(slashNorm);
    allPaths.add(winNorm);
    allPaths.add(await resolveToolPath(winNorm, policy));
    if (process.platform !== "win32" && /^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/.test(winNorm)) {
      const driveStripped = winNorm.replace(/^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/, "");
      allPaths.add(driveStripped);
      allPaths.add(await resolveToolPath(driveStripped, policy));
    }
  }
  for (const p of allPaths) {
    if (isPrivatePath(p, policy)) {
      throw makePolicyError(`Cross-device command cannot access private path for "${keyLabel}".`);
    }
  }
  const routingPolicy =
    dataRoutingPolicy ??
    new DataRoutingPolicy({
      home: policy.home,
      workspace: policy.workspace,
      includeDefaults: true,
    });
  const decision = await routingPolicy.evaluateAsync({
    paths: [...allPaths],
    targetLocality: "remote-internet",
  });
  if (!decision.allowed) {
    throw makePolicyError(
      `Cross-device command blocked by data routing policy for "${keyLabel}".`,
    );
  }
}

export async function enforceCommandPathParams(
  params: Record<string, unknown>,
  checkCandidate: (raw: string, keyLabel: string) => Promise<void>,
  makePolicyError: (message: string) => Error,
): Promise<void> {
  const visited = new WeakSet<object>();
  const checkTextRefs = async (
    rawText: string,
    keyLabel: string,
    isPathKey: boolean,
  ): Promise<void> => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    const decoded = safePercentDecode(trimmed).trim();
    const candidates = decoded && decoded !== trimmed ? [trimmed, decoded] : [trimmed];
    if (
      isPathKey ||
      candidates.some((c) => PATH_SHAPED_VALUE_RE.test(c) || isSensitivePath(c))
    ) {
      for (const c of candidates) {
        await checkCandidate(c, keyLabel);
      }
    }
    for (const src of candidates) {
      for (const { ref, isUrlField } of extractMemoryPathRefs({ sourceExcerpt: src })) {
        if (isUrlField) continue;
        await checkCandidate(ref, keyLabel);
        const decodedRef = safePercentDecode(ref).trim();
        if (decodedRef && decodedRef !== ref) {
          await checkCandidate(decodedRef, keyLabel);
        }
      }
    }
  };
  const visit = async (
    value: unknown,
    keyLabel: string,
    isPathKey: boolean,
    depth: number,
  ): Promise<void> => {
    if (depth > 16) {
      throw makePolicyError("Cross-device command params exceed maximum nesting depth.");
    }
    if (typeof value === "string") {
      await checkTextRefs(value, keyLabel, isPathKey);
      return;
    }
    if (Array.isArray(value)) {
      if (visited.has(value)) return;
      visited.add(value);
      for (let i = 0; i < value.length; i += 1) {
        await visit(value[i], `${keyLabel}[${i}]`, isPathKey, depth + 1);
      }
      return;
    }
    if (typeof value === "object" && value !== null) {
      if (visited.has(value)) return;
      visited.add(value);
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        await checkTextRefs(k, k, false);
        const childLabel = keyLabel ? `${keyLabel}.${k}` : k;
        const childIsPathKey = isPathKey || PATH_PARAM_KEYS.has(normalizeKey(k));
        await visit(v, childLabel, childIsPathKey, depth + 1);
      }
    }
  };

  await visit(params, "", false, 0);
}
