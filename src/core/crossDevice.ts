import { randomBytes, randomUUID } from "node:crypto";
import { loadSharp } from "./lazySharp.ts";
import type { AstraDaemon, DaemonSubsystemContext } from "../daemon/runtime.ts";
import { AttentionArbiter, detectFocusContext, type AttentionSignals } from "./attention.ts";
import { takeAwayMessage } from "./awayMessage.ts";
import type { CapabilityGrantStore } from "./capabilityGrants.ts";
import {
  derivePresence,
  isContinuityEndpoint,
  redactDataImageUris,
  sanitizeHandoff,
  SessionContinuityManager,
  type ContinuityEndpoint,
  type HandoffTicket,
} from "./continuity.ts";
import { DataRoutingPolicy } from "./dataRoutingPolicy.ts";
import { extractMemoryPathRefs, getCrossSlashAtPlusVariants } from "./exclusionPolicy.ts";
import {
  sendFederationEnvelope,
  StationFederation,
} from "./federation.ts";
import type { Fleet } from "./fleet.ts";
import { GuidedCoach } from "./guidedCoachCore.ts";
import type { HandoffContinuityManager } from "./handoffContinuity.ts";
import {
  HouseholdIsolationManager,
  type HouseholdAuthSource,
  type HouseholdProfile,
  type HouseholdRole,
} from "./household.ts";
import { exportMemoryBundle, type MemoryExportFormat } from "./memoryExport.ts";
import {
  hashApprovalCommand,
  mintCrossDeviceApprovalToken,
  verifyCrossDeviceApprovalToken,
  type CrossDeviceApprovalToken,
  type CrossDeviceAttestationType,
  type MintCrossDeviceApprovalTokenInput,
  type VerifyCrossDeviceApprovalTokenContext,
} from "./missionApproval.ts";
import { pinnedMissionView } from "./missionPlan.ts";
import {
  isPrivatePath,
  isSensitivePath,
  resolveToolPath,
  type PolicyContext,
} from "./permissions.ts";
import {
  borrowPhoneCamera,
  notifyKdeConnectCameraRequest,
  type CameraBorrowPurpose,
  type PhoneCameraBorrowResult,
  type PhoneCameraTransport,
  type PhoneRunner,
} from "./phone.ts";
import { canonicalJsonBytes } from "./pluginSdk.ts";
import type { Reach } from "./reach.ts";
import {
  classifyToolSequenceRole,
  decodeFileUriInput,
  safePercentDecode,
  sanitizeVisualText,
  type ToolSequenceClassification,
  type ToolSequenceGuard,
} from "./riskRules.ts";
import { hidePrivateKeyBlocks, withoutSecrets } from "./secrets.ts";
import type { Sight } from "./sight.ts";
import { SpatialContextBinder } from "./spatialBinding.ts";
import type { Station } from "./station.ts";
import { isPrivateLanHost, WorkerMesh } from "./workerMesh.ts";

export {
  hashApprovalCommand,
  mintCrossDeviceApprovalToken,
  verifyCrossDeviceApprovalToken,
  type CrossDeviceApprovalToken,
  type CrossDeviceAttestationType,
  type MintCrossDeviceApprovalTokenInput,
  type VerifyCrossDeviceApprovalTokenContext,
};

export class CrossDeviceValidationError extends Error {
  constructor(message: string) {
    super(scrubString(message));
    this.name = "CrossDeviceValidationError";
  }
}

export class CrossDevicePolicyError extends Error {
  constructor(message: string) {
    super(scrubString(message));
    this.name = "CrossDevicePolicyError";
  }
}

/**
 * Thrown when a destructive/irreversible cross-device command needs explicit cryptographic
 * confirmation via a short-lived single-use `CrossDeviceApprovalToken` bound to the device
 * and canonical command digest.
 */
export class CrossDeviceConfirmationRequiredError extends Error {
  readonly approvalToken: CrossDeviceApprovalToken;
  readonly approvalId: string;
  readonly actionDigest: string;
  readonly command: string;
  readonly summary: string;
  readonly expiresAt: number;

  constructor(input: {
    approvalToken: CrossDeviceApprovalToken;
    command: string;
    summary: string;
  }) {
    super(
      scrubString(
        `Confirmation required before running "${input.command}": ${input.summary}`,
      ),
    );
    this.name = "CrossDeviceConfirmationRequiredError";
    this.approvalToken = input.approvalToken;
    this.approvalId = input.approvalToken.approvalId;
    this.actionDigest = input.approvalToken.actionDigest;
    this.command = input.command;
    this.summary = scrubString(input.summary);
    this.expiresAt = input.approvalToken.expiresAt;
  }
}

/**
 * A command whose name is known but which nothing on this machine carries out: no handler
 * was registered for it. It is refused, never reported as done.
 */
export class CrossDeviceNotImplementedError extends Error {
  constructor(command: string) {
    super(
      scrubString(
        `Nothing on this PC carries out "${command}" yet, so it was not run. No handler is registered for it.`,
      ),
    );
    this.name = "CrossDeviceNotImplementedError";
  }
}

/** Canonical 64-hex SHA-256 digest binding a cross-device command name and its params. */
export function canonicalCommandActionDigest(
  command: string,
  params: Record<string, unknown>,
): string {
  return hashApprovalCommand(canonicalJsonBytes({ command, params }).toString("utf8"));
}

export interface CrossDeviceCommandRequest {
  command: string;
  params?: Record<string, unknown>;
  args?: Record<string, unknown>;
  deviceId?: string;
  deviceName?: string;
  role?: HouseholdRole;
  userId?: string;
  authSource?: HouseholdAuthSource;
  approved?: boolean;
  /** Cryptographic confirmation token minted for an irreversible command action digest. */
  approvalToken?: CrossDeviceApprovalToken;
  /** Optional task ID for CapabilityGrantStore scoping. */
  taskId?: string;
  /** Optional explicit CapabilityGrant ID to evaluate & consume. */
  grantId?: string;
}

export interface CrossDeviceCommandContext {
  commandId: string;
  command: string;
  deviceId: string;
  deviceName?: string;
  taskId?: string;
  approvedByToken?: boolean;
  policyContext: PolicyContext;
}

export type CrossDeviceCommandHandler = (
  params: Record<string, unknown>,
  ctx: CrossDeviceCommandContext,
) => Promise<unknown> | unknown;

export interface CrossDeviceCommandReceipt {
  ok: true;
  commandId: string;
  command: string;
  status: "accepted" | "completed";
  acceptedAt: string;
  result?: unknown;
}

export interface CrossDeviceProgressEvent {
  commandId: string;
  command: string;
  status: "accepted" | "running" | "completed" | "failed";
  detail?: string;
}

export interface CameraBorrowRequest {
  purpose: CameraBorrowPurpose;
  facing?: "back" | "front";
  maxDimensionPx?: number;
  timeoutMs?: number;
  deviceId?: string;
  role?: HouseholdRole;
  authSource?: HouseholdAuthSource;
}

export interface HandoffDispatchRequest {
  from?: "desktop" | "mobile";
  to?: "desktop" | "mobile";
  title?: string;
  summary?: string;
  missionId?: string;
  taskId?: string;
  reason?: string;
  targetHost?: string;
  targetNode?: string;
  peerId?: string;
  senderId?: string;
  privateKeyPem?: string;
  sensitive?: boolean;
  allowMinimalPinnedMissionOnly?: boolean;
  sessionReadLocalOnly?: boolean;
  tainted?: boolean;
  readOutsideText?: boolean;
  visualTaint?: boolean;
  deviceId?: string;
  role?: HouseholdRole;
  authSource?: HouseholdAuthSource;
}

export interface HandoffDispatchResult {
  ok: true;
  ticketId: string;
  ticket: HandoffTicket;
  from: "desktop" | "mobile";
  to: "desktop" | "mobile";
  summary: string;
  missionId?: string;
  expiresAt: number;
  federationStatus?: number;
}

export interface CrossDeviceDispatcherDeps {
  policyContext?: PolicyContext | (() => PolicyContext);
  sequenceGuard?: ToolSequenceGuard;
  dataRoutingPolicy?: DataRoutingPolicy;
  capabilityGrants?: CapabilityGrantStore | (() => CapabilityGrantStore | null | undefined);
  household?: HouseholdIsolationManager;
  continuity?: SessionContinuityManager;
  handoffContinuity?: HandoffContinuityManager;
  federation?: StationFederation;
  workerMesh?: WorkerMesh;
  reach?: Reach;
  fleet?: Fleet;
  commandHandlers?: Record<string, CrossDeviceCommandHandler>;
  allowedCommands?: readonly string[];
  cameraTransport?: PhoneCameraTransport;
  /** Optional HMAC secret for CrossDeviceApprovalToken verification (defaults to CSPRNG per instance). */
  approvalSecret?: string | Buffer;
  /**
   * When true, destructive commands without `approved: true` require a single-use
   * `CrossDeviceApprovalToken` bound to `(deviceId, actionDigest)`.
   */
  requireApprovalTokenForDestructive?: boolean;
  onProgress?: (event: CrossDeviceProgressEvent) => void;
  now?: () => number;
}

/** Names a device may send. One with no registered handler is refused, not run (501 at the Station). */
const DEFAULT_ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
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
const PRACTICE_RUNNING = "A practice is running on the PC.";

const DESTRUCTIVE_COMMANDS: ReadonlySet<string> = new Set([
  "mission_stop",
  "workflow_run",
  "queue_cancel",
  "cancel",
  "export",
  "export_memory",
  "export_render",
  "sync_memory",
]);

const CONFIRMATION_TOKEN_TTL_MS = 2 * 60_000;

const COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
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

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function scrubString(text: string): string {
  return withoutSecrets(
    hidePrivateKeyBlocks(redactDataImageUris(text), "[redacted-private-key]").replace(
      AWS_KEY_RE,
      "[hidden]",
    ),
  );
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

function containsUnsafeControlChars(value: unknown, depth = 0): boolean {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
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

export class CrossDeviceDispatcher {
  private readonly policySource: PolicyContext | (() => PolicyContext);
  private readonly sequenceGuardOverride?: ToolSequenceGuard;
  private readonly dataRoutingPolicy?: DataRoutingPolicy;
  private readonly capabilityGrantsSource?:
    | CapabilityGrantStore
    | (() => CapabilityGrantStore | null | undefined);
  private readonly household: HouseholdIsolationManager;
  private readonly continuity: SessionContinuityManager;
  private readonly handoffContinuity?: HandoffContinuityManager;
  private readonly federation?: StationFederation;
  private readonly workerMesh?: WorkerMesh;
  private readonly reach?: Reach;
  private readonly fleet?: Fleet;
  private readonly handlers = new Map<string, CrossDeviceCommandHandler>();
  private readonly allowedCommands: Set<string>;
  private readonly cameraTransport?: PhoneCameraTransport;
  private readonly approvalSecret: Buffer;
  private readonly requireApprovalTokenForDestructive: boolean;
  private readonly seenApprovalTokenIds = new Map<string, number>();
  private readonly onProgress?: (event: CrossDeviceProgressEvent) => void;
  private readonly now: () => number;

  constructor(deps: CrossDeviceDispatcherDeps = {}) {
    this.policySource = deps.policyContext ?? { workspace: process.cwd() };
    this.sequenceGuardOverride = deps.sequenceGuard;
    this.dataRoutingPolicy = deps.dataRoutingPolicy;
    this.capabilityGrantsSource = deps.capabilityGrants;
    this.household = deps.household ?? new HouseholdIsolationManager({ enabled: false });
    this.continuity =
      deps.continuity ??
      deps.handoffContinuity?.continuity ??
      new SessionContinuityManager({
        enabled: true,
        now: deps.now,
      });
    this.handoffContinuity = deps.handoffContinuity;
    this.federation = deps.federation;
    this.workerMesh = deps.workerMesh;
    this.reach = deps.reach;
    this.fleet = deps.fleet;
    this.cameraTransport = deps.cameraTransport;
    this.approvalSecret =
      Buffer.isBuffer(deps.approvalSecret) && deps.approvalSecret.length > 0
        ? deps.approvalSecret
        : typeof deps.approvalSecret === "string" && deps.approvalSecret.length > 0
          ? Buffer.from(deps.approvalSecret, "utf8")
          : randomBytes(32);
    this.requireApprovalTokenForDestructive = deps.requireApprovalTokenForDestructive === true;
    this.onProgress = deps.onProgress;
    this.now = deps.now ?? (() => Date.now());
    this.allowedCommands = new Set([
      ...DEFAULT_ALLOWED_COMMANDS,
      ...(deps.allowedCommands ?? []),
      ...Object.keys(deps.commandHandlers ?? {}),
    ]);
    for (const [name, fn] of Object.entries(deps.commandHandlers ?? {})) {
      this.handlers.set(name, fn);
    }
  }

  private resolveCapabilityGrants(): CapabilityGrantStore | null {
    if (!this.capabilityGrantsSource) return null;
    return typeof this.capabilityGrantsSource === "function"
      ? (this.capabilityGrantsSource() ?? null)
      : this.capabilityGrantsSource;
  }

  /** Mints a single-use cryptographic approval token for a command + params on this dispatcher. */
  mintCommandApprovalToken(input: {
    command: string;
    params?: Record<string, unknown>;
    deviceId: string;
    attestationType?: CrossDeviceAttestationType;
    ttlMs?: number;
  }): CrossDeviceApprovalToken {
    const command = input.command.trim();
    const params = input.params ?? {};
    return mintCrossDeviceApprovalToken({
      approvalId: `cmd_${randomBytes(12).toString("base64url")}`,
      actionDigest: canonicalCommandActionDigest(command, params),
      deviceId: input.deviceId.trim() || "paired-device",
      attestationType: input.attestationType ?? "pin",
      ttlMs: input.ttlMs ?? CONFIRMATION_TOKEN_TTL_MS,
      secret: this.approvalSecret,
      now: this.now(),
    });
  }

  private resolvePolicy(): PolicyContext {
    return typeof this.policySource === "function" ? this.policySource() : this.policySource;
  }

  private resolveProfile(req: {
    deviceId?: string;
    role?: HouseholdRole;
    userId?: string;
  }): HouseholdProfile | null {
    const devId = req.deviceId?.trim() || "local-device";
    const registered = this.household.resolveDeviceUser(devId);
    if (registered) return registered;
    if (this.household.enabled) {
      return null;
    }
    if (req.role) {
      const uid = req.userId?.trim() || devId;
      return {
        userId: uid,
        displayName: uid,
        role: req.role,
        deviceIds: [devId],
        memoryNamespace: uid,
        calendarIds: [],
      };
    }
    return {
      userId: devId,
      displayName: devId,
      role: "owner",
      deviceIds: [devId],
      memoryNamespace: devId,
      calendarIds: [],
    };
  }

  private enforceHousehold(
    req: {
      deviceId?: string;
      role?: HouseholdRole;
      userId?: string;
      authSource?: HouseholdAuthSource;
    },
    toolName: string,
    isDestructive: boolean,
  ): void {
    const profile = this.resolveProfile(req);
    const decision = this.household.authorizeAction(profile, {
      tool: toolName,
      isDestructive,
      requiresCryptographicAuth: true,
      authSource: req.authSource ?? "paired_device",
    });
    if (!decision.allowed) {
      throw new CrossDevicePolicyError(
        decision.reason ?? `Cross-device action "${toolName}" denied by household policy.`,
      );
    }
    if (profile?.role === "member" || (this.household.enabled && profile?.role !== "owner")) {
      throw new CrossDevicePolicyError(`Cross-device action "${toolName}" requires owner privileges.`);
    }
  }

  private async checkCandidatePath(
    raw: string,
    keyLabel: string,
    policy: PolicyContext,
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
        throw new CrossDevicePolicyError(
          `Cross-device command cannot access private path for "${keyLabel}".`,
        );
      }
    }
    const routingPolicy =
      this.dataRoutingPolicy ??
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
      throw new CrossDevicePolicyError(
        `Cross-device command blocked by data routing policy for "${keyLabel}".`,
      );
    }
  }

  private async enforcePathParams(
    params: Record<string, unknown>,
    policy: PolicyContext,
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
          await this.checkCandidatePath(c, keyLabel, policy);
        }
      }
      for (const src of candidates) {
        for (const { ref, isUrlField } of extractMemoryPathRefs({ sourceExcerpt: src })) {
          if (isUrlField) continue;
          await this.checkCandidatePath(ref, keyLabel, policy);
          const decodedRef = safePercentDecode(ref).trim();
          if (decodedRef && decodedRef !== ref) {
            await this.checkCandidatePath(decodedRef, keyLabel, policy);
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
        throw new CrossDevicePolicyError("Cross-device command params exceed maximum nesting depth.");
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

  async dispatchCommand(req: CrossDeviceCommandRequest): Promise<CrossDeviceCommandReceipt> {
    if (typeof req !== "object" || req === null || Array.isArray(req)) {
      throw new CrossDeviceValidationError("Cross-device command request must be an object.");
    }
    const command = typeof req.command === "string" ? req.command.trim() : "";
    if (!command || !COMMAND_NAME_RE.test(command) || UNSAFE_CHARS_RE.test(command)) {
      throw new CrossDeviceValidationError("Cross-device command name is empty or malformed.");
    }
    if (!this.allowedCommands.has(command)) {
      throw new CrossDeviceValidationError(`Unknown or disallowed cross-device command "${command}".`);
    }

    const rawParams = req.params ?? req.args;
    if (rawParams !== undefined && !isPlainObject(rawParams)) {
      throw new CrossDeviceValidationError("Cross-device command params/args must be a plain object.");
    }
    const params: Record<string, unknown> = rawParams ?? {};
    if (containsUnsafeControlChars(params)) {
      throw new CrossDeviceValidationError("Cross-device command params contain unsafe control characters.");
    }

    const isDestructive = DESTRUCTIVE_COMMANDS.has(command);
    this.enforceHousehold(req, isDestructive ? "start_mission" : command, isDestructive);

    const policy = this.resolvePolicy();
    if (policy.handsOff) {
      throw new CrossDevicePolicyError('Blocked: "Hands off the controls" mode is enabled.');
    }
    const visuallyTainted =
      policy.visualTaint === true || policy.sight?.isVisuallyTainted() === true;
    if (visuallyTainted && !req.approved) {
      throw new CrossDevicePolicyError(
        "Blocked: active visual prompt-injection taint requires explicit confirmation.",
      );
    }
    if (policy.away && (command === "look_at_screen" || command === "listen_to_pc")) {
      throw new CrossDevicePolicyError(`Command "${command}" is blocked while away from PC.`);
    }
    const sequenceGuard = this.sequenceGuardOverride ?? policy.sequenceGuard;
    const seqClassified = sequenceGuard
      ? classifyCrossDeviceSequenceRole(command, params, policy)
      : undefined;
    const seqEval = sequenceGuard
      ? sequenceGuard.evaluate(`cross_device:${command}`, params, {
          context: policy,
          classified: seqClassified,
        })
      : undefined;
    if (seqEval?.blocked) {
      throw new CrossDevicePolicyError(
        seqEval.reason ?? `Blocked cross-tool sequence [MCP10] for "${command}".`,
      );
    }
    if (seqEval?.stepUpRequired && !req.approved && req.approvalToken === undefined) {
      throw new CrossDevicePolicyError(
        seqEval.reason ?? `Blocked cross-tool sequence [MCP10] for "${command}".`,
      );
    }
    await this.enforcePathParams(params, policy);

    const deviceId = req.deviceId?.trim() || "paired-device";
    const principal = req.userId?.trim() || deviceId;
    const grants = this.resolveCapabilityGrants();
    let grantToConsume: string | null = null;
    if (grants && (req.grantId || req.taskId)) {
      const nowMs = this.now();
      if (req.grantId) {
        const grant = grants.get(req.grantId);
        if (
          !grant ||
          grant.revoked ||
          grant.expiresAt <= nowMs ||
          grant.remainingInvocations <= 0 ||
          (grant.principal && grant.principal !== principal) ||
          (!grant.tools.includes(command) && !grant.tools.includes(`cross_device:${command}`)) ||
          (policy.readOutsideText && grant.allowUnderReadOutsideText !== true)
        ) {
          throw new CrossDevicePolicyError(
            `Capability grant "${scrubString(req.grantId)}" does not authorize "${command}".`,
          );
        }
        grantToConsume = grant.grantId;
      } else if (req.taskId) {
        const activeForTask = grants.listActive(req.taskId, nowMs);
        if (activeForTask.length > 0) {
          const matched =
            grants.match(
              {
                taskId: req.taskId,
                principal,
                toolName: command,
                readOutsideText: policy.readOutsideText,
                home: policy.home,
                workspace: policy.workspace,
                now: nowMs,
              },
              nowMs,
            ) ??
            grants.match(
              {
                taskId: req.taskId,
                principal,
                toolName: `cross_device:${command}`,
                readOutsideText: policy.readOutsideText,
                home: policy.home,
                workspace: policy.workspace,
                now: nowMs,
              },
              nowMs,
            );
          if (!matched) {
            throw new CrossDevicePolicyError(
              `No active capability grant for task "${scrubString(req.taskId)}" authorizes "${command}".`,
            );
          }
          grantToConsume = matched.grantId;
        }
      }
    }

    // A known name with nothing behind it used to come back "completed" with
    // `{ dispatched: true }` while nothing ran. After the policy checks above (so a
    // refusal they owe still comes first), it is refused before anything is accepted.
    const handler = this.handlers.get(command);
    if (!handler) {
      throw new CrossDeviceNotImplementedError(command);
    }

    const actionDigest = canonicalCommandActionDigest(command, params);
    let approvedByToken = false;
    if (req.approvalToken !== undefined) {
      const valid = verifyCrossDeviceApprovalToken(req.approvalToken, {
        expectedDeviceId: deviceId,
        expectedActionDigest: actionDigest,
        secret: this.approvalSecret,
        seenTokenIds: this.seenApprovalTokenIds,
        consume: true,
        now: this.now(),
      });
      if (!valid) {
        throw new CrossDevicePolicyError(
          "Invalid, expired, mismatched, or already-used cross-device approval token.",
        );
      }
      approvedByToken = true;
    } else if (isDestructive && this.requireApprovalTokenForDestructive && req.approved !== true) {
      const token = this.mintCommandApprovalToken({
        command,
        params,
        deviceId,
      });
      const paramPreview = Object.keys(params).length > 0
        ? scrubString(JSON.stringify(params)).slice(0, 140)
        : "no parameters";
      throw new CrossDeviceConfirmationRequiredError({
        approvalToken: token,
        command,
        summary: `${command} (${paramPreview})`,
      });
    }

    if (seqEval?.stepUpRequired && !req.approved && !approvedByToken) {
      throw new CrossDevicePolicyError(
        seqEval.reason ?? `Blocked cross-tool sequence [MCP10] for "${command}".`,
      );
    }

    if (grantToConsume && grants && !grants.consume(grantToConsume, this.now())) {
      throw new CrossDevicePolicyError(
        `Capability grant "${scrubString(grantToConsume)}" is exhausted or revoked.`,
      );
    }

    const commandId = randomUUID();
    this.onProgress?.({ commandId, command, status: "accepted" });

    const writtenSeq = sequenceGuard?.record(`cross_device:${command}`, params, {
      context: policy,
      classified: seqClassified,
    });

    try {
      this.onProgress?.({ commandId, command, status: "running" });
      const rawResult: unknown = await handler(params, {
        commandId,
        command,
        deviceId,
        ...(req.deviceName ? { deviceName: req.deviceName } : {}),
        ...(req.taskId ? { taskId: req.taskId } : {}),
        approvedByToken,
        policyContext: policy,
      });
      const sanitizedResult = sanitizeOutboundPayload(rawResult);
      this.onProgress?.({ commandId, command, status: "completed" });
      return {
        ok: true,
        commandId,
        command,
        status: "completed",
        acceptedAt: new Date(this.now()).toISOString(),
        ...(sanitizedResult !== undefined ? { result: sanitizedResult } : {}),
      };
    } catch (err) {
      const safeMsg = scrubString(err instanceof Error ? err.message : String(err));
      this.onProgress?.({ commandId, command, status: "failed", detail: safeMsg });
      if (
        err instanceof CrossDeviceValidationError ||
        err instanceof CrossDevicePolicyError ||
        err instanceof CrossDeviceConfirmationRequiredError
      ) {
        throw err;
      }
      throw new Error(safeMsg, { cause: err });
    } finally {
      if (writtenSeq) sequenceGuard?.refresh(writtenSeq);
    }
  }

  async borrowCamera(req: CameraBorrowRequest): Promise<Record<string, unknown>> {
    if (typeof req !== "object" || req === null || Array.isArray(req)) {
      throw new CrossDeviceValidationError("Camera borrow request must be an object.");
    }
    this.enforceHousehold(req, "borrow_phone_camera", true);

    const policy = this.resolvePolicy();
    if (policy.handsOff) {
      throw new CrossDevicePolicyError('Blocked: "Hands off the controls" mode is enabled.');
    }
    if (policy.away) {
      throw new CrossDevicePolicyError("Camera borrow is blocked when policy context is away.");
    }
    const visuallyTainted =
      policy.visualTaint === true || policy.sight?.isVisuallyTainted() === true;
    if (visuallyTainted) {
      throw new CrossDevicePolicyError("Camera borrow is blocked while turn is visually tainted.");
    }

    const result = await borrowPhoneCamera(
      {
        purpose: req.purpose,
        ...(req.facing ? { facing: req.facing } : {}),
        ...(req.maxDimensionPx !== undefined ? { maxDimensionPx: req.maxDimensionPx } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.deviceId ? { deviceId: req.deviceId } : {}),
      },
      {
        ...(this.cameraTransport ? { transport: this.cameraTransport } : {}),
      },
    );

    return sanitizeOutboundPayload({ ...result });
  }

  async handoff(req: HandoffDispatchRequest): Promise<HandoffDispatchResult> {
    if (typeof req !== "object" || req === null || Array.isArray(req)) {
      throw new CrossDeviceValidationError("Handoff request must be an object.");
    }
    this.enforceHousehold(req, "start_mission", true);

    const policy = this.resolvePolicy();
    if (policy.handsOff) {
      throw new CrossDevicePolicyError('Blocked: "Hands off the controls" mode is enabled.');
    }

    if (req.targetHost !== undefined) {
      const cleanHost = req.targetHost.trim();
      if (!cleanHost || !isPrivateLanHost(cleanHost)) {
        throw new CrossDevicePolicyError(
          `Refused cross-device handoff to non-LAN or untrusted host "${scrubString(cleanHost)}".`,
        );
      }
    }

    if (req.targetNode !== undefined && this.workerMesh?.enabled) {
      const node = this.workerMesh.nodes().find((n) => n.id === req.targetNode);
      if (!node) {
        throw new CrossDevicePolicyError(
          `Refused handoff: target worker node "${scrubString(req.targetNode)}" is unknown or unreachable.`,
        );
      }
      if (!node.healthy || node.onBattery || node.thermalThrottled) {
        throw new CrossDevicePolicyError(
          `Refused handoff: worker node "${scrubString(node.name)}" is unhealthy, on battery, or thermally throttled.`,
        );
      }
      if (req.sensitive && !node.fullMirrorTrusted) {
        throw new CrossDevicePolicyError(
          `Refused handoff: worker node "${scrubString(node.name)}" is not fullMirrorTrusted for sensitive scope.`,
        );
      }
    }

    const from = req.from ?? "desktop";
    const to = req.to ?? (from === "desktop" ? "mobile" : "desktop");
    const rawSummary =
      typeof req.summary === "string" && req.summary.trim().length > 0
        ? req.summary
        : `Task handoff (${req.reason ?? "suspend"}): ${req.taskId ?? req.missionId ?? "active-session"}`;

    const scrubbed = sanitizeHandoff({
      ...(req as Record<string, unknown>),
      summary: scrubString(rawSummary),
    });

    let ticket: HandoffTicket;
    try {
      const createInput = {
        from,
        to,
        summary: scrubbed.summary || "Task handoff",
        ...(typeof req.title === "string" && req.title.trim()
          ? { title: scrubString(req.title) }
          : {}),
        ...(scrubbed.missionId ? { missionId: scrubbed.missionId } : {}),
        ...(req.allowMinimalPinnedMissionOnly === true
          ? { allowMinimalPinnedMissionOnly: true }
          : {}),
        ...(req.sessionReadLocalOnly === true ? { sessionReadLocalOnly: true } : {}),
        ...(req.tainted === true ? { tainted: true } : {}),
        ...(req.readOutsideText === true ? { readOutsideText: true } : {}),
        ...(req.visualTaint === true ? { visualTaint: true } : {}),
      };
      ticket = this.handoffContinuity
        ? this.handoffContinuity.createHandoff(createInput)
        : this.continuity.createHandoff(createInput);
    } catch (err) {
      throw new CrossDevicePolicyError(
        scrubString(err instanceof Error ? err.message : String(err)),
      );
    }

    let federationStatus: number | undefined;
    if (req.peerId && this.federation?.enabled && req.privateKeyPem && req.senderId) {
      const peer = this.federation.listPeers().find((p) => p.id === req.peerId && p.enabled);
      if (!peer) {
        throw new CrossDevicePolicyError(
          `Refused handoff: unknown or disabled federation peer "${scrubString(req.peerId)}".`,
        );
      }
      const envelope = this.federation.prepareOutgoing(
        peer.id,
        {
          kind: "task_handoff",
          title: `Handoff ${ticket.id}`,
          summary: ticket.summary,
          requestedBy: req.senderId,
        },
        req.senderId,
        req.privateKeyPem,
        this.now(),
      );
      const fedRes = await sendFederationEnvelope(peer, envelope);
      federationStatus = fedRes.status;
    }

    return sanitizeOutboundPayload({
      ok: true as const,
      ticketId: ticket.id,
      ticket,
      from: ticket.from,
      to: ticket.to,
      summary: ticket.summary,
      ...(ticket.missionId ? { missionId: ticket.missionId } : {}),
      expiresAt: ticket.expiresAt,
      ...(federationStatus !== undefined ? { federationStatus } : {}),
    });
  }

  getContinuityManager(): SessionContinuityManager {
    return this.continuity;
  }

  getReach(): Reach | undefined {
    return this.reach;
  }

  getFleet(): Fleet | undefined {
    return this.fleet;
  }
}

export interface StationCameraTransportDeps {
  /** Returns the currently running Station, or null when Station is off. */
  getStation(): Station | null | undefined;
  /** Optional Sight instance for RAM-only OCR/vision inspection + visual taint latch. */
  getSight?(): Sight | null | undefined;
  /** Optional policy source checked before opening a camera request. */
  getPolicy?(): PolicyContext;
  /** Optional KDE Connect runner override (defaults to system `kdeconnect-cli`). */
  phoneRunner?: PhoneRunner;
  /** Enable best-effort KDE Connect URL/notification handoff when paired on Linux (default true). */
  enableKdeConnectHandoff?: boolean;
  /** Optional AbortSignal source (e.g., active Brain turn interruption). */
  getSignal?(): AbortSignal | undefined;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return true;
  }
}

function pickKdeConnectStationUrl(
  addresses: readonly string[],
  allowLoopbackForTest: boolean,
  fallbackPort?: number,
): string | null {
  for (const addr of addresses) {
    if (!isLoopbackUrl(addr)) return addr;
  }
  if (!allowLoopbackForTest) return null;
  if (addresses[0]) return addresses[0];
  return fallbackPort && fallbackPort > 0 ? `https://127.0.0.1:${fallbackPort}` : null;
}

function purposeVisionQuestion(purpose: CameraBorrowPurpose): string {
  if (purpose === "document_scan") {
    return "Read and summarize the document shown in this photo, including headings and key text.";
  }
  if (purpose === "two_factor_qr") {
    return "Describe what code or QR prompt is shown in this photo without inventing characters.";
  }
  return "Briefly describe what is shown in this phone camera photo.";
}

/**
 * Primary phone camera-borrow transport over Station TLS, with optional best-effort
 * KDE Connect URL handoff on Linux and strictly RAM-only visual/OCR inspection via `Sight`.
 */
export function createStationCameraTransport(
  deps: StationCameraTransportDeps,
): PhoneCameraTransport {
  return async (req): Promise<PhoneCameraBorrowResult> => {
    const policy = deps.getPolicy?.();
    if (policy?.handsOff) {
      return {
        ok: false,
        requestId: req.requestId,
        purpose: req.purpose,
        capturedAt: new Date().toISOString(),
        summary: 'Phone camera borrow blocked: "Hands off the controls" mode is enabled.',
        error: 'Blocked: "Hands off the controls" mode is enabled.',
      };
    }
    if (policy?.away) {
      return {
        ok: false,
        requestId: req.requestId,
        purpose: req.purpose,
        capturedAt: new Date().toISOString(),
        summary: "Phone camera borrow is blocked while away from the PC.",
        error: "Camera borrow is blocked when policy context is away.",
      };
    }

    const station = deps.getStation();
    if (!station || !station.running) {
      return {
        ok: false,
        requestId: req.requestId,
        purpose: req.purpose,
        capturedAt: new Date().toISOString(),
        summary:
          "Phone camera borrow could not reach a phone: her Station is not running. Turn on Station in Settings -> Devices and pair your phone.",
        error: "Station is not running.",
      };
    }

    const paired = station.devices();
    if (paired.length === 0) {
      return {
        ok: false,
        requestId: req.requestId,
        purpose: req.purpose,
        capturedAt: new Date().toISOString(),
        summary:
          "Phone camera borrow could not reach a phone: no phone is paired with her Station yet. Pair your phone in Settings -> Devices.",
        error: "No phone paired with Station.",
      };
    }

    let targetDeviceId = "local";
    if (req.deviceId && req.deviceId !== "local") {
      const exact = paired.find((d) => d.id === req.deviceId);
      if (!exact) {
        return {
          ok: false,
          requestId: req.requestId,
          purpose: req.purpose,
          capturedAt: new Date().toISOString(),
          summary: "Phone camera borrow failed: that device is not paired with Station.",
          error: "Requested device is not paired with Station.",
        };
      }
      if (exact.role === "member") {
        return {
          ok: false,
          requestId: req.requestId,
          purpose: req.purpose,
          capturedAt: new Date().toISOString(),
          summary: "Phone camera borrow failed: only an owner device may answer camera requests.",
          error: "Only owner devices may answer camera borrow requests.",
        };
      }
      targetDeviceId = exact.id;
    } else if (req.phone) {
      const needle = req.phone.trim().toLowerCase();
      const matched = paired.find((d) => d.name.toLowerCase().includes(needle));
      if (matched) {
        if (matched.role === "member") {
          return {
            ok: false,
            requestId: req.requestId,
            purpose: req.purpose,
            capturedAt: new Date().toISOString(),
            summary: "Phone camera borrow failed: only an owner device may answer camera requests.",
            error: "Only owner devices may answer camera borrow requests.",
          };
        }
        targetDeviceId = matched.id;
      }
    }

    const timeoutMs = req.timeoutMs ?? 60_000;
    const created = station.createCameraRequest({
      purpose: req.purpose,
      ...(req.facing ? { facing: req.facing } : {}),
      timeoutMs,
      deviceId: targetDeviceId,
    });
    const waitPromise = station.waitForCameraUpload(
      created.requestId,
      timeoutMs,
      deps.getSignal?.(),
    );

    let kdeConnectNotified = false;
    if (deps.enableKdeConnectHandoff !== false) {
      const baseAddress = pickKdeConnectStationUrl(
        station.addresses(),
        deps.phoneRunner !== undefined,
        station.port,
      );
      if (baseAddress) {
        const cameraUrl = `${baseAddress}/#camera=${encodeURIComponent(created.requestId)}`;
        void notifyKdeConnectCameraRequest({
          stationCameraUrl: cameraUrl,
          purpose: req.purpose,
          ...(req.phone ? { phone: req.phone } : {}),
          ...(deps.phoneRunner ? { run: deps.phoneRunner } : {}),
        })
          .then((res) => {
            if (res.notified) kdeConnectNotified = true;
          })
          .catch(() => undefined);
      }
    }

    const uploaded = await waitPromise;
    if (uploaded.cancelled) {
      return {
        ok: false,
        requestId: created.requestId,
        purpose: req.purpose,
        cancelled: true,
        ...(kdeConnectNotified ? { kdeConnectNotified: true } : {}),
        capturedAt: new Date().toISOString(),
        summary: `Phone camera borrow (${req.purpose}) was cancelled: ${uploaded.reason ?? "declined on phone"}.`,
        error: uploaded.reason ?? "Cancelled on phone.",
      };
    }

    const sight = deps.getSight?.();
    let width: number | undefined;
    let height: number | undefined;
    let description = "";
    let ocrText = "";

    if (sight) {
      const seen = await sight.readImageBuffer(uploaded.data, {
        source: "phone_camera",
        question: purposeVisionQuestion(req.purpose),
        maxDimensionPx: req.maxDimensionPx,
        signal: deps.getSignal?.(),
      });
      width = seen.width;
      height = seen.height;
      description = seen.description;
      ocrText = seen.text;
    } else {
      const sharp = await loadSharp();
      const meta = await sharp(uploaded.data, { limitInputPixels: 25_000_000 }).metadata();
      width = meta.width && meta.width > 0 ? meta.width : undefined;
      height = meta.height && meta.height > 0 ? meta.height : undefined;
      if (!width || !height) {
        throw new Error("Uploaded camera image has invalid or unreadable dimensions.");
      }
    }

    const safeDevice = sanitizeVisualText(uploaded.deviceName || "paired phone", 60);
    const dims = width && height ? `${width}x${height}, ` : "";
    const parts = [
      `Captured ${req.purpose} frame (${uploaded.mimeType}, ${dims}${uploaded.data.length} bytes) from ${safeDevice}.`,
    ];
    if (description) parts.push(`Scene (untrusted visual input): ${description}`);
    if (ocrText) parts.push(`Text read from image (untrusted visual input):\n${ocrText}`);
    if (!description && !ocrText) {
      parts.push("Frame verified in RAM (no readable text detected).");
    }

    return {
      ok: true,
      requestId: created.requestId,
      purpose: req.purpose,
      mimeType: uploaded.mimeType,
      bytes: uploaded.data.length,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(description ? { description } : {}),
      ...(ocrText ? { ocrText } : {}),
      ...(kdeConnectNotified ? { kdeConnectNotified: true } : {}),
      capturedAt: new Date().toISOString(),
      summary: parts.join("\n"),
    };
  };
}

const MISSION_ID_RE = /^m-[a-f0-9]{6}$/;
const APPROVAL_ID_RE = /^[A-Za-z0-9_-]{16,40}$/;

/**
 * Builds real desktop command handlers wired to `AstraDaemon`'s live Brain, MissionBoard,
 * ApprovalDesk, WorkflowRecorder/WorkflowRunner, AgentQueueManager, MemoryExport, Sync,
 * WorkerMesh/Fleet, and GuidedCoach.
 *
 * Intentionally leaves `export_render` unhandled so Station/RPC continue to return honest 501
 * (`CrossDeviceNotImplementedError`) unless an actual render handler is registered.
 */
export function createDaemonCommandHandlers(
  daemon: AstraDaemon,
  deps: { coach?: GuidedCoach; workerMesh?: WorkerMesh } = {},
): Record<string, CrossDeviceCommandHandler> {
  const deviceLabel = (ctx: CrossDeviceCommandContext): string =>
    (ctx.deviceName?.trim() || ctx.deviceId || "paired device").slice(0, 60);

  const handleChat: CrossDeviceCommandHandler = (params, ctx) => {
    const raw = params["text"] ?? params["message"] ?? params["prompt"];
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text.length === 0 || text.length > 2000) {
      throw new CrossDeviceValidationError('Command requires "text" (1 to 2000 characters).');
    }
    const brain = daemon.getBrain();
    if (!brain) {
      throw new CrossDevicePolicyError("Astra's brain is not ready yet.");
    }
    const from = deviceLabel(ctx);
    const accepted = takeAwayMessage(brain, text, () =>
      daemon.getUiBridge().onVoiceSpeak?.(text, from),
    );
    if (!accepted) {
      throw new Error("She already has a few messages waiting. Give her a moment.");
    }
    // His phone turn reached the brain: a "make that fifteen" after it is not about her timer.
    if (!brain.isDryRunMode()) daemon.getFastFollowUps()?.clear();
    return {
      accepted: true,
      queued: true,
      from,
      textLength: text.length,
    };
  };

  const handleExportMemory: CrossDeviceCommandHandler = async (params) => {
    const rawFmt = typeof params["format"] === "string" ? params["format"].trim().toLowerCase() : "jsonld";
    const format: MemoryExportFormat =
      rawFmt === "yaml" || rawFmt === "markdown" || rawFmt === "jsonld"
        ? rawFmt
        : rawFmt === "json-ld" || rawFmt === "json"
          ? "jsonld"
          : (() => {
              throw new CrossDeviceValidationError(
                'Export format must be "jsonld", "yaml", or "markdown".',
              );
            })();
    const memoryStore = daemon.getMemoryStore();
    if (!memoryStore) {
      throw new CrossDevicePolicyError("Memory store is not initialized.");
    }
    const bundle = await exportMemoryBundle({
      dataDir: daemon.getDataDir(),
      format,
      store: daemon.getStore() ?? undefined,
      memoryStore,
      episodicGraph: daemon.getEpisodicGraph() ?? undefined,
      exclusionPolicy: memoryStore.getExclusionPolicy() ?? undefined,
      encryptedStore: daemon.getEncryptedStore() ?? undefined,
    });
    const rawMemories = Array.isArray(bundle["memories"]) ? bundle["memories"] : [];
    const rawEpisodes = Array.isArray(bundle["episodes"]) ? bundle["episodes"] : [];
    const serialized =
      typeof bundle["markdown"] === "string"
        ? bundle["markdown"]
        : typeof bundle["yaml"] === "string"
          ? bundle["yaml"]
          : JSON.stringify(bundle);
    // Never dump private memories over LAN; return strictly metadata + counts.
    return {
      exported: true,
      format,
      memoryCount: rawMemories.length,
      episodeCount: rawEpisodes.length,
      bytes: Buffer.byteLength(serialized, "utf8"),
      localOnlyExcluded: true,
    };
  };

  return {
    ping: async (_params, ctx) => {
      const h = await daemon.health();
      return {
        pong: true,
        at: new Date().toISOString(),
        deviceId: ctx.deviceId,
        daemonOk: h.ok,
        uptimeMs: h.uptimeMs,
      };
    },

    status: async () => {
      const st = await daemon.status();
      const pinned = daemon.getMissionBoard()?.pinnedView() ?? null;
      return {
        ok: st.health.ok,
        uptimeMs: st.health.uptimeMs,
        safeMode: st.health.safeMode,
        handsOff: daemon.getConfigStore().value.handsOff,
        offline: st.health.offline?.mode ?? "online",
        activeTasks: st.activeTasks,
        memoryCount: st.memoryCount,
        station: st.reach?.station ?? { running: false, addresses: [], devices: 0 },
        brain: st.brain
          ? {
              loaded: st.brain.loaded,
              onDisk: st.brain.onDisk,
              model: st.brain.label,
            }
          : null,
        routing: st.routing
          ? {
              activeTaskId: st.routing.activeTaskId,
              provider: st.routing.binding?.provider ?? "local-llama",
              modelId: st.routing.binding?.modelId ?? null,
            }
          : null,
        pendingApprovals: daemon.getApprovalDesk()?.cards().length ?? 0,
        pinnedMission: pinned ? { id: pinned.id, title: pinned.title, state: pinned.state } : null,
      };
    },

    chat: handleChat,
    say: handleChat,

    stop: () => {
      daemon.getUiBridge().onAwayStop?.();
      daemon.getBrain()?.interrupt();
      daemon.getUiBridge().onVoiceStopSpeaking?.();
      return { stopped: true };
    },

    cancel: async (params, ctx) => {
      const jobId = typeof params["jobId"] === "string" ? params["jobId"].trim() : "";
      if (jobId) {
        const queue = daemon.getAgentQueue();
        if (!queue) throw new CrossDevicePolicyError("Agent queue is not initialized.");
        const job = await queue.cancel(jobId);
        return { cancelled: true, target: "job", jobId: job.id, state: job.state };
      }
      const missionId = typeof params["missionId"] === "string" ? params["missionId"].trim() : "";
      if (missionId) {
        if (!MISSION_ID_RE.test(missionId)) {
          throw new CrossDeviceValidationError("Give a valid mission id (m-xxxxxx).");
        }
        const stopped =
          (await daemon.getMissionBoard()?.cancelPinned(missionId, {
            from: "device",
            name: deviceLabel(ctx),
          })) ?? false;
        if (!stopped) {
          throw new CrossDevicePolicyError(
            "That mission is not pinned to devices or has already ended.",
          );
        }
        return { cancelled: true, target: "mission", missionId };
      }
      const runId = typeof params["runId"] === "string" ? params["runId"].trim() : "";
      if (runId) {
        const cancelRpc = daemon.getRegisteredRpcHandler("workflow.cancel");
        if (!cancelRpc) throw new CrossDevicePolicyError("Workflow subsystem is not active.");
        const res = await cancelRpc({ runId }, { emitEvent: () => undefined });
        return { cancelled: true, target: "workflow", runId, detail: res };
      }
      daemon.getUiBridge().onAwayStop?.();
      daemon.getBrain()?.interrupt();
      daemon.getUiBridge().onVoiceStopSpeaking?.();
      return { cancelled: true, target: "chat" };
    },

    approve: (params, ctx) => {
      const id = typeof params["id"] === "string" ? params["id"].trim() : "";
      const allow = params["allow"];
      if (!APPROVAL_ID_RE.test(id) || typeof allow !== "boolean") {
        throw new CrossDeviceValidationError('approve requires valid "id" and boolean "allow".');
      }
      const desk = daemon.getApprovalDesk();
      if (!desk) throw new CrossDevicePolicyError("Approval desk is not initialized.");
      const settled = desk.answerFromDevice(id, allow, deviceLabel(ctx));
      if (!settled) {
        throw new CrossDevicePolicyError(
          "That question has been answered already, does not exist, or requires approval at the PC.",
        );
      }
      return { answered: true, id, allow };
    },

    mission_list: () => {
      const board = daemon.getMissionBoard();
      const pinned = board?.pinnedView() ?? null;
      const items = (board?.list() ?? []).slice(0, 20).map((m) => ({
        id: m.id,
        title: m.title,
        state: m.state,
        pinned: pinned?.id === m.id,
        stepCount: m.steps.length,
        doneSteps: m.steps.filter((s) => s.state === "done").length,
      }));
      return { missions: items, pinnedMission: pinned };
    },

    mission_status: (params) => {
      const board = daemon.getMissionBoard();
      const missionId = typeof params["missionId"] === "string" ? params["missionId"].trim() : "";
      if (missionId) {
        if (!MISSION_ID_RE.test(missionId)) {
          throw new CrossDeviceValidationError("Give a valid mission id (m-xxxxxx).");
        }
        const found = board?.get(missionId) ?? null;
        if (!found) {
          throw new CrossDeviceValidationError(`No mission found with id "${missionId}".`);
        }
        const pinned = board?.pinnedView();
        return {
          mission: {
            id: found.id,
            title: found.title,
            state: found.state,
            pinned: pinned?.id === found.id,
            stepCount: found.steps.length,
            doneSteps: found.steps.filter((s) => s.state === "done").length,
          },
        };
      }
      return { pinnedMission: board?.pinnedView() ?? null };
    },

    mission_steer: async (params, ctx) => {
      const board = daemon.getMissionBoard();
      const missionId =
        typeof params["missionId"] === "string" && params["missionId"].trim()
          ? params["missionId"].trim()
          : (board?.pinnedView()?.id ?? "");
      const note = typeof params["note"] === "string" ? params["note"].trim() : "";
      if (!MISSION_ID_RE.test(missionId) || note.length === 0 || note.length > 600) {
        throw new CrossDeviceValidationError(
          "Give a valid mission id and a steering note of 1 to 600 characters.",
        );
      }
      const updated = await board?.steer(missionId, note, {
        from: "device",
        name: deviceLabel(ctx),
      });
      if (!updated) {
        throw new CrossDevicePolicyError(
          "That mission is not pinned to devices or has already ended.",
        );
      }
      return { mission: pinnedMissionView(updated) };
    },

    mission_stop: async (params, ctx) => {
      const board = daemon.getMissionBoard();
      const missionId =
        typeof params["missionId"] === "string" && params["missionId"].trim()
          ? params["missionId"].trim()
          : (board?.pinnedView()?.id ?? "");
      if (!MISSION_ID_RE.test(missionId)) {
        throw new CrossDeviceValidationError("No pinned mission is active and no valid missionId was given.");
      }
      const stopped =
        (await board?.cancelPinned(missionId, {
          from: "device",
          name: deviceLabel(ctx),
        })) ?? false;
      if (!stopped) {
        throw new CrossDevicePolicyError(
          "That mission is not pinned to devices or has already ended.",
        );
      }
      return { stopped: true, missionId };
    },

    workflow_list: async () => {
      const rec = daemon.getWorkflowRecorder();
      if (!rec) return { workflows: [] };
      const all = await rec.list();
      const workflows = all
        .filter((wf) => wf.status === "active" && wf.untrusted !== true)
        .slice(0, 50)
        .map((wf) => ({
          id: wf.id,
          name: wf.name,
          description: wf.description,
          version: wf.version,
          stepCount: wf.steps.length,
        }));
      return { workflows };
    },

    workflow_run: async (params) => {
      const workflowId =
        typeof params["workflowId"] === "string"
          ? params["workflowId"].trim()
          : typeof params["id"] === "string"
            ? params["id"].trim()
            : "";
      if (!workflowId || workflowId.length > 128) {
        throw new CrossDeviceValidationError('workflow_run requires "workflowId".');
      }
      const rec = daemon.getWorkflowRecorder();
      const runner = daemon.getWorkflowRunner();
      if (!rec || !runner) {
        throw new CrossDevicePolicyError("Workflow subsystem is not initialized.");
      }
      const spec = await rec.load(workflowId);
      if (!spec) {
        throw new CrossDeviceValidationError(`Workflow "${workflowId}" was not found.`);
      }
      if (spec.status !== "active" || spec.untrusted === true || spec.provenanceClass === "outside_tainted") {
        throw new CrossDevicePolicyError(
          `Workflow "${workflowId}" is not ratified/trusted and cannot be triggered remotely.`,
        );
      }
      const wfParams = isPlainObject(params["params"]) ? params["params"] : {};
      // Default to dryRun from remote devices unless explicitly set to false; never auto-approve mutating steps.
      const dryRun = params["dryRun"] !== false;
      if (!dryRun && params["enqueue"] === true) {
        const queue = daemon.getAgentQueue();
        if (!queue) throw new CrossDevicePolicyError("Agent queue is not initialized.");
        const job = await queue.enqueue({
          title: `Workflow: ${spec.name}`,
          task: `Run workflow ${spec.id}`,
          workflowId: spec.id,
          requiresApproval: true,
        });
        return {
          queued: true,
          jobId: job.id,
          workflowId: spec.id,
          state: job.state,
          requiresPcApproval: true,
        };
      }
      const res = await runner.execute(spec.id, wfParams, {
        dryRun,
        approveStep: () => Promise.resolve(false),
      });
      return {
        workflowId: spec.id,
        dryRun,
        ok: res.ok,
        stepsCompleted: res.stepResults.filter((s) => s.ok).length,
        totalSteps: spec.steps.length,
        ...(res.reason ? { reason: res.reason } : {}),
        ...(res.cancelled ? { cancelled: true } : {}),
      };
    },

    queue_list: () => {
      const queue = daemon.getAgentQueue();
      const jobs = (queue?.listSync() ?? [])
        .filter((j) => j.readOutsideText !== true)
        .slice(0, 30)
        .map((j) => ({
          id: j.id,
          state: j.state,
          ...(j.workflowId ? { workflowId: j.workflowId } : {}),
          createdAt: j.createdAt,
          startedAt: j.startedAt,
          finishedAt: j.finishedAt,
        }));
      return { jobs };
    },

    queue_cancel: async (params) => {
      const jobId = typeof params["jobId"] === "string" ? params["jobId"].trim() : "";
      if (!jobId) throw new CrossDeviceValidationError('queue_cancel requires "jobId".');
      const queue = daemon.getAgentQueue();
      if (!queue) throw new CrossDevicePolicyError("Agent queue is not initialized.");
      const job = await queue.cancel(jobId);
      return { cancelled: true, jobId: job.id, state: job.state };
    },

    export: handleExportMemory,
    export_memory: handleExportMemory,

    sync_memory: async () => {
      const st = daemon.getSyncStatus();
      if (!st.initialized || st.pairedPeers === 0) {
        return {
          synced: false,
          pairedPeers: st.pairedPeers,
          reason: "No paired sync peers configured.",
        };
      }
      const syncRpc = daemon.getRegisteredRpcHandler("sync.syncPeers");
      if (!syncRpc) {
        return {
          synced: false,
          pairedPeers: st.pairedPeers,
          reason: "Sync RPC is not available.",
        };
      }
      const outcome = await syncRpc({}, { emitEvent: () => undefined });
      return { synced: true, outcome };
    },

    wake_node: (params) => {
      const nodeId = typeof params["nodeId"] === "string" ? params["nodeId"].trim() : "";
      const meshNodes = (deps.workerMesh?.nodes() ?? []).map((n) => ({
        id: n.id,
        name: n.name,
        healthy: n.healthy,
        onBattery: n.onBattery,
        thermalThrottled: n.thermalThrottled,
      }));
      const fleetNodes = (daemon.getFleet()?.machines() ?? []).map((m) => ({
        id: m.id,
        name: m.name,
      }));
      if (nodeId) {
        const meshHit = meshNodes.find((n) => n.id === nodeId || n.name === nodeId);
        if (meshHit) return { found: true, kind: "worker_mesh", node: meshHit };
        const fleetHit = fleetNodes.find((m) => m.id === nodeId || m.name === nodeId);
        if (fleetHit) return { found: true, kind: "fleet", node: fleetHit };
        throw new CrossDeviceValidationError(`No worker or fleet node matches "${nodeId}".`);
      }
      return {
        workerMeshEnabled: deps.workerMesh?.enabled ?? false,
        workerNodes: meshNodes,
        fleetNodes,
      };
    },

    coach_start: async (params) => {
      const coach = deps.coach ?? daemon.getGuidedCoach();
      if (!coach) throw new CrossDevicePolicyError("Guided coach is not initialized.");
      if (coach.isPracticeActive()) throw new CrossDevicePolicyError(PRACTICE_RUNNING);
      const task =
        typeof params["task"] === "string" && params["task"].trim()
          ? params["task"].trim().slice(0, 200)
          : "Guided walkthrough";
      const session = await coach.start(task);
      return { session };
    },

    coach_next: async (params) => {
      const coach = deps.coach ?? daemon.getGuidedCoach();
      if (!coach) throw new CrossDevicePolicyError("Guided coach is not initialized.");
      if (coach.isPracticeActive()) throw new CrossDevicePolicyError(PRACTICE_RUNNING);
      const sessionId =
        typeof params["sessionId"] === "string" && params["sessionId"].trim()
          ? params["sessionId"].trim()
          : undefined;
      const step = await coach.nextStep(sessionId);
      return { step };
    },

    coach_stop: async (params) => {
      const coach = deps.coach ?? daemon.getGuidedCoach();
      if (!coach) throw new CrossDevicePolicyError("Guided coach is not initialized.");
      if (coach.isPracticeActive()) throw new CrossDevicePolicyError(PRACTICE_RUNNING);
      const sessionId =
        typeof params["sessionId"] === "string" && params["sessionId"].trim()
          ? params["sessionId"].trim()
          : undefined;
      const session = await coach.stop(sessionId);
      return { stopped: true, active: session?.active ?? false };
    },
  };
}

export interface ContinuityAndUxSubsystemDeps {
  dispatcher?: CrossDeviceDispatcher;
  continuity?: SessionContinuityManager;
  handoffContinuity?: HandoffContinuityManager;
  federation?: StationFederation;
  workerMesh?: WorkerMesh;
  coach?: GuidedCoach;
  spatialBinder?: SpatialContextBinder;
  attentionArbiter?: AttentionArbiter;
  getSignals?: () => Promise<AttentionSignals> | AttentionSignals;
  commandHandlers?: Record<string, CrossDeviceCommandHandler>;
  cameraTransport?: PhoneCameraTransport;
  /** Optional override for KDE Connect runner in camera borrow handoff (for tests). */
  phoneRunner?: PhoneRunner;
  /** Require cryptographic CrossDeviceApprovalToken for destructive remote commands (default true). */
  requireApprovalTokenForDestructive?: boolean;
  enableFocusPolling?: boolean;
  focusPollMs?: number;
}

/**
 * Registers the M5 `"continuity-ux"` subsystem on `AstraDaemon`, wiring CrossDeviceDispatcher,
 * SessionContinuityManager, GuidedCoach, SpatialContextBinder, AttentionArbiter, real daemon
 * command handlers, and the Station + KDE Connect `borrow_phone_camera` transport.
 */
export function registerContinuityAndUxSubsystem(
  daemon: AstraDaemon,
  deps: ContinuityAndUxSubsystemDeps = {},
): {
  dispatcher: CrossDeviceDispatcher;
  continuity: SessionContinuityManager;
  coach: GuidedCoach;
  spatialBinder: SpatialContextBinder;
  attentionArbiter: AttentionArbiter;
} {
  const continuity = deps.continuity ?? new SessionContinuityManager({ enabled: true });
  const federation = deps.federation ?? new StationFederation({ enabled: false });
  const workerMesh = deps.workerMesh ?? new WorkerMesh({ enabled: false });
  const coach = deps.coach ?? new GuidedCoach();
  const spatialBinder = deps.spatialBinder ?? new SpatialContextBinder();
  const attentionArbiter = deps.attentionArbiter ?? new AttentionArbiter();

  const resolvePolicy = (): PolicyContext => ({
    workspace: daemon.getEnvironment()?.workspace ?? process.cwd(),
    home: daemon.getEnvironment()?.home,
    handsOff: daemon.getConfigStore().value.handsOff,
    sight: daemon.getSight() ?? undefined,
    sequenceGuard: daemon.getSequenceGuard(),
  });

  const cameraTransport =
    deps.cameraTransport ??
    createStationCameraTransport({
      getStation: () => daemon.getReach()?.station ?? null,
      getSight: () => daemon.getSight(),
      getPolicy: resolvePolicy,
      ...(deps.phoneRunner ? { phoneRunner: deps.phoneRunner } : {}),
    });

  const daemonHandlers = createDaemonCommandHandlers(daemon, { coach, workerMesh });
  const mergedHandlers: Record<string, CrossDeviceCommandHandler> = {
    ...daemonHandlers,
    ...(deps.commandHandlers ?? {}),
  };

  const dispatcher =
    deps.dispatcher ??
    new CrossDeviceDispatcher({
      policyContext: resolvePolicy,
      sequenceGuard: daemon.getSequenceGuard(),
      dataRoutingPolicy: daemon.getDataRoutingPolicy() ?? undefined,
      capabilityGrants: () => daemon.getSafetyHandle()?.grantStore,
      continuity,
      ...(deps.handoffContinuity ? { handoffContinuity: deps.handoffContinuity } : {}),
      federation,
      workerMesh,
      reach: daemon.getReach() ?? undefined,
      fleet: daemon.getFleet() ?? undefined,
      commandHandlers: mergedHandlers,
      cameraTransport,
      requireApprovalTokenForDestructive: deps.requireApprovalTokenForDestructive ?? true,
    });

  daemon.setCrossDeviceDispatcher?.(dispatcher);

  let focusTimer: NodeJS.Timeout | null = null;
  let focusPollingInFlight = false;
  let lastSignals: AttentionSignals | null = null;
  let started = false;
  let unsubscribeKillSwitch: (() => void) | null = null;

  const syncInnerThoughtsKillSwitch = (state?: { handsOff: boolean; locked?: boolean }): void => {
    const fabric = daemon.getCalmProactivityFabric();
    if (!fabric) return;
    const isHandsOff = state?.handsOff ?? daemon.getConfigStore().value.handsOff;
    fabric.innerThoughts.setHandsOff(isHandsOff);
    if (state?.locked !== undefined) {
      fabric.innerThoughts.setLocked(state.locked);
    }
  };
  unsubscribeKillSwitch = daemon.getAmbientContinuity().onKillSwitch((state) => {
    syncInnerThoughtsKillSwitch(state);
  });

  const probeSignals = async (): Promise<AttentionSignals> => {
    if (deps.getSignals) {
      lastSignals = await deps.getSignals();
      return lastSignals;
    }
    const adapter = daemon.getPlatformAdapter() ?? undefined;
    lastSignals = await detectFocusContext({
      adapter,
      gameActive: (daemon.getGameWatch()?.current() ?? null) !== null,
      screenLocked: false,
      idleSeconds: 0,
      phoneOnLan: (daemon.getReach()?.station?.devices().length ?? 0) > 0,
    });
    return lastSignals;
  };

  daemon.registerSubsystem("continuity-ux", {
    start: (ctx: DaemonSubsystemContext) => {
      started = true;
      ctx.daemon.setCrossDeviceDispatcher?.(dispatcher);
      const initiative = ctx.daemon.getInitiative();
      if (initiative) {
        initiative.attachAttentionArbiter(attentionArbiter, probeSignals);
      }
      // Subscribe synchronously to daemon Hands-Off & lock kill-switches so
      // `InnerThoughtsProactivityEngine` suppresses peripheral cues & wipes RAM immediately.
      unsubscribeKillSwitch?.();
      unsubscribeKillSwitch = ctx.daemon.getAmbientContinuity().onKillSwitch((state) => {
        syncInnerThoughtsKillSwitch(state);
      });
      syncInnerThoughtsKillSwitch({ handsOff: ctx.daemon.getConfigStore().value.handsOff });
      // Wire opt-in ANCS (`BluezAncsManager.start()`) + cross-device `AmbientPresenceScheduler`
      // cleanly into daemon startup with graceful non-Linux/no-BlueZ fallback and default-off silence.
      void ctx.daemon
        .getAmbientContinuity()
        .startStartupServices()
        .catch(() => undefined);
      if (deps.enableFocusPolling) {
        const intervalMs = Math.max(5000, deps.focusPollMs ?? 30_000);
        focusTimer = setInterval(() => {
          if (focusPollingInFlight) return;
          focusPollingInFlight = true;
          void probeSignals()
            .catch(() => undefined)
            .finally(() => {
              focusPollingInFlight = false;
            });
        }, intervalMs);
        focusTimer.unref();
      }
    },
    stop: async () => {
      started = false;
      unsubscribeKillSwitch?.();
      unsubscribeKillSwitch = null;
      if (focusTimer) {
        clearInterval(focusTimer);
        focusTimer = null;
      }
      const session = coach.getSession();
      if (session?.active) {
        await coach.stop(session.sessionId);
      }
    },
    health: () => ({
      ok: started,
      detail: `tickets=${continuity.activeTickets().length}, digest=${attentionArbiter.queuedCount}`,
    }),
    rpcHandlers: {
      "crossDevice.dispatch": async (params) => {
        const command = typeof params["command"] === "string" ? params["command"] : "";
        const rawArgs = isPlainObject(params["args"])
          ? params["args"]
          : isPlainObject(params["params"])
            ? params["params"]
            : {};
        const approvalToken =
          params["approvalToken"] !== undefined
            ? (params["approvalToken"] as CrossDeviceApprovalToken)
            : undefined;
        const receipt = await dispatcher.dispatchCommand({
          command,
          params: rawArgs,
          deviceId: typeof params["deviceId"] === "string" ? params["deviceId"] : "daemon-ipc",
          ...(typeof params["deviceName"] === "string" ? { deviceName: params["deviceName"] } : {}),
          ...(params["approved"] === true ? { approved: true } : {}),
          ...(approvalToken !== undefined ? { approvalToken } : {}),
          ...(typeof params["taskId"] === "string" ? { taskId: params["taskId"] } : {}),
          ...(typeof params["grantId"] === "string" ? { grantId: params["grantId"] } : {}),
        });
        return sanitizeOutboundPayload(receipt);
      },
      "crossDevice.camera.borrow": async (params) => {
        const purpose =
          params["purpose"] === "document_scan" ||
          params["purpose"] === "two_factor_qr" ||
          params["purpose"] === "snapshot"
            ? params["purpose"]
            : "document_scan";
        return dispatcher.borrowCamera({
          purpose,
          ...(params["facing"] === "back" || params["facing"] === "front"
            ? { facing: params["facing"] }
            : {}),
          ...(typeof params["timeoutMs"] === "number" ? { timeoutMs: params["timeoutMs"] } : {}),
          ...(typeof params["deviceId"] === "string" ? { deviceId: params["deviceId"] } : {}),
        });
      },
      "continuity.handoff": async (params) => {
        return dispatcher.handoff({
          from:
            params["from"] === "mobile" || params["from"] === "desktop"
              ? params["from"]
              : "desktop",
          to:
            params["to"] === "mobile" || params["to"] === "desktop"
              ? params["to"]
              : "mobile",
          title: typeof params["title"] === "string" ? params["title"] : undefined,
          summary: typeof params["summary"] === "string" ? params["summary"] : undefined,
          missionId: typeof params["missionId"] === "string" ? params["missionId"] : undefined,
          taskId: typeof params["taskId"] === "string" ? params["taskId"] : undefined,
          reason: typeof params["reason"] === "string" ? params["reason"] : undefined,
          targetHost: typeof params["targetHost"] === "string" ? params["targetHost"] : undefined,
          targetNode: typeof params["targetNode"] === "string" ? params["targetNode"] : undefined,
          ...(params["allowMinimalPinnedMissionOnly"] === true
            ? { allowMinimalPinnedMissionOnly: true }
            : {}),
          ...(params["sessionReadLocalOnly"] === true ? { sessionReadLocalOnly: true } : {}),
          ...(params["tainted"] === true ? { tainted: true } : {}),
          ...(params["readOutsideText"] === true ? { readOutsideText: true } : {}),
          ...(params["visualTaint"] === true ? { visualTaint: true } : {}),
        });
      },
      "continuity.claim": (params) => {
        const ticketId = typeof params["ticketId"] === "string" ? params["ticketId"] : "";
        const endpoint = params["endpoint"] === "desktop" ? "desktop" : "mobile";
        if (deps.handoffContinuity) {
          try {
            const claimed = deps.handoffContinuity.claimHandoff(ticketId, endpoint);
            return sanitizeOutboundPayload({
              ok: claimed !== null,
              ticket: claimed?.ticket ?? null,
              ...(claimed
                ? { pinnedMission: claimed.pinnedMission, thread: claimed.thread }
                : {}),
            });
          } catch (err) {
            throw new CrossDevicePolicyError(
              scrubString(err instanceof Error ? err.message : String(err)),
            );
          }
        }
        const ticket = continuity.claimHandoff(ticketId, endpoint);
        return sanitizeOutboundPayload({ ok: ticket !== null, ticket });
      },
      "continuity.wake": async (params) => {
        const presence = derivePresence({
          screenLocked: params["screenLocked"] === true,
          idleSeconds: typeof params["idleSeconds"] === "number" ? params["idleSeconds"] : 0,
          phoneOnLan: (daemon.getReach()?.station?.devices().length ?? 0) > 0,
        });
        if (params["screenLocked"] !== true) {
          continuity.leaseLedger.onDesktopResume();
        }
        // A wake is no sure reading that he is back (the lock screen may still be up): items
        // restored after a restart are left to the arbiter's gated return flush (G44 §5a), and a
        // digest holding one waits with it. One with only live items is told here, as before.
        const initiative = daemon.getInitiative();
        const flushed =
          initiative && initiative.attentionArbiter?.holdsRestored() !== true
            ? initiative.flushAttentionDigest("While you were away:")
            : { count: 0, summary: "", items: [] };
        return sanitizeOutboundPayload({
          ok: true,
          presence,
          activeTickets: continuity.activeTickets().length,
          flushedDigestCount: flushed.count,
          continuity: continuity.continuitySnapshot(),
        });
      },
      "continuity.status": () => {
        const stationHub = daemon.getReach()?.station?.continuityHub ?? null;
        return sanitizeOutboundPayload({
          ok: true,
          snapshot: stationHub ? stationHub.snapshot() : continuity.continuitySnapshot(),
        });
      },
      "continuity.presence": (params) => {
        const rawEp = typeof params["endpoint"] === "string" ? params["endpoint"].trim().toLowerCase() : "";
        if (!isContinuityEndpoint(rawEp)) {
          throw new CrossDeviceValidationError(
            'endpoint must be "desktop", "phone", "watch", "room_voice_pe", or "xr_hud".',
          );
        }
        const resolved = continuity.recordPresence({
          endpoint: rawEp,
          active: params["active"] !== false,
          ...(typeof params["unlocked"] === "boolean" ? { unlocked: params["unlocked"] } : {}),
          ...(typeof params["wristOn"] === "boolean" ? { wristOn: params["wristOn"] } : {}),
          ...(typeof params["glassesWorn"] === "boolean"
            ? { glassesWorn: params["glassesWorn"] }
            : {}),
          ...(typeof params["screenLocked"] === "boolean"
            ? { screenLocked: params["screenLocked"] }
            : {}),
          ...(typeof params["suspended"] === "boolean" ? { suspended: params["suspended"] } : {}),
          ...(typeof params["idleSeconds"] === "number" ? { idleSeconds: params["idleSeconds"] } : {}),
          ...(typeof params["roomId"] === "string" ? { roomId: params["roomId"] } : {}),
          ...(typeof params["satelliteId"] === "string" ? { satelliteId: params["satelliteId"] } : {}),
          ...(typeof params["deviceId"] === "string" ? { deviceId: params["deviceId"] } : {}),
        });
        return sanitizeOutboundPayload({
          ok: true,
          activeEndpoint: resolved.endpoint,
          reason: resolved.reason,
          epoch: resolved.epoch,
          snapshot: continuity.continuitySnapshot(),
        });
      },
      "continuity.dismiss": (params) => {
        const notificationId =
          typeof params["notificationId"] === "string" ? params["notificationId"].trim() : "";
        if (!notificationId || notificationId.length > 128) {
          throw new CrossDeviceValidationError("notificationId is required.");
        }
        const rawEp =
          typeof params["byEndpoint"] === "string"
            ? params["byEndpoint"].trim().toLowerCase()
            : "desktop";
        const byEndpoint: ContinuityEndpoint = isContinuityEndpoint(rawEp) ? rawEp : "desktop";
        const event = continuity.dismissNotification(notificationId, byEndpoint);
        return sanitizeOutboundPayload({
          ok: true,
          event,
          snapshot: continuity.continuitySnapshot(),
        });
      },
      "continuity.issueLease": (params) => {
        const notificationId =
          typeof params["notificationId"] === "string" && params["notificationId"].trim()
            ? params["notificationId"].trim().slice(0, 128)
            : `lease_${randomBytes(6).toString("base64url")}`;
        const rawUrgency = params["urgency"];
        const urgency =
          rawUrgency === "critical" || rawUrgency === "timely" || rawUrgency === "digestible"
            ? rawUrgency
            : "timely";
        const category =
          typeof params["category"] === "string" && params["category"].trim()
            ? params["category"].trim().slice(0, 48)
            : "system";
        const title =
          typeof params["title"] === "string" && params["title"].trim()
            ? params["title"].trim().slice(0, 160)
            : "4-Device Continuity Lease Check";
        const body =
          typeof params["body"] === "string" ? params["body"].slice(0, 512) : undefined;
        const rawPrivacy =
          params["privacy"] && typeof params["privacy"] === "object"
            ? (params["privacy"] as Record<string, unknown>)
            : undefined;
        const issued = continuity.leaseLedger.issueLease({
          notificationId,
          category,
          urgency,
          title,
          ...(body !== undefined ? { body } : {}),
          ...(rawPrivacy
            ? {
                privacy: {
                  ...(typeof rawPrivacy["tainted"] === "boolean"
                    ? { tainted: rawPrivacy["tainted"] }
                    : {}),
                  ...(typeof rawPrivacy["localOnly"] === "boolean"
                    ? { localOnly: rawPrivacy["localOnly"] }
                    : {}),
                  ...(typeof rawPrivacy["sessionReadLocalOnly"] === "boolean"
                    ? { sessionReadLocalOnly: rawPrivacy["sessionReadLocalOnly"] }
                    : {}),
                  ...(typeof rawPrivacy["readOutsideText"] === "boolean"
                    ? { readOutsideText: rawPrivacy["readOutsideText"] }
                    : {}),
                },
              }
            : {}),
        });
        const stationHub = daemon.getReach()?.station?.continuityHub ?? null;
        return sanitizeOutboundPayload({
          ok: issued.ok,
          lease: issued.lease,
          delivered: issued.delivered,
          duplicate: issued.duplicate,
          dismissed: issued.dismissed,
          reason: issued.reason,
          snapshot: stationHub ? stationHub.snapshot() : continuity.continuitySnapshot(),
        });
      },
      "continuity.suspend": (params) => {
        const reason =
          typeof params["reason"] === "string" && params["reason"].trim()
            ? params["reason"].trim().slice(0, 64)
            : "system-suspend";
        const result = continuity.leaseLedger.onDesktopSuspend({
          reason,
          handoffActiveDesktopLeases: params["handoffActiveDesktopLeases"] !== false,
        });
        return sanitizeOutboundPayload({
          ok: true,
          ...result,
          snapshot: continuity.continuitySnapshot(),
        });
      },
      "continuity.resume": () => {
        const result = continuity.leaseLedger.onDesktopResume();
        return sanitizeOutboundPayload({
          ok: true,
          ...result,
          snapshot: continuity.continuitySnapshot(),
        });
      },
      "coach.start": async (params) => {
        if (coach.isPracticeActive()) throw new CrossDevicePolicyError(PRACTICE_RUNNING);
        const task = typeof params["task"] === "string" ? params["task"] : "Guided walkthrough";
        return coach.start(task);
      },
      "coach.nextStep": async (params) => {
        if (coach.isPracticeActive()) throw new CrossDevicePolicyError(PRACTICE_RUNNING);
        const sessionId =
          typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;
        const step = await coach.nextStep(sessionId);
        return { step, currentStep: step };
      },
      "coach.prevStep": async (params) => {
        if (coach.isPracticeActive()) throw new CrossDevicePolicyError(PRACTICE_RUNNING);
        const sessionId =
          typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;
        const step = await coach.prevStep(sessionId);
        return { step, currentStep: step };
      },
      "coach.stop": async (params) => {
        if (coach.isPracticeActive()) throw new CrossDevicePolicyError(PRACTICE_RUNNING);
        const sessionId =
          typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;
        const session = await coach.stop(sessionId);
        return {
          ok: true,
          active: session?.active ?? false,
          ...(sessionId ? { sessionId: session?.sessionId ?? sessionId } : {}),
        };
      },
      "coach.status": (params) => {
        const sessionId =
          typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;
        return { session: coach.getSession(sessionId) };
      },
      "spatial.capture": async (params) => {
        const x = typeof params["x"] === "number" ? params["x"] : undefined;
        const y = typeof params["y"] === "number" ? params["y"] : undefined;
        const utterance =
          typeof params["utterance"] === "string" ? params["utterance"] : undefined;
        return spatialBinder.capture({ x, y, utterance });
      },
      "attention.status": async () => {
        const signals = lastSignals ?? (await probeSignals());
        return sanitizeOutboundPayload({
          signals,
          queuedCount: attentionArbiter.queuedCount,
          queuedDigest: attentionArbiter.queuedDigest(),
        });
      },
      "attention.flush": (params) => {
        const lead = typeof params["lead"] === "string" ? params["lead"] : undefined;
        const initiative = daemon.getInitiative();
        if (initiative?.attentionArbiter) {
          return sanitizeOutboundPayload(initiative.flushAttentionDigest(lead));
        }
        return sanitizeOutboundPayload(attentionArbiter.flushDigest(lead));
      },
      "ambient.status": () => sanitizeOutboundPayload(daemon.getAmbientContinuity().status()),
      "ambient.ancs.start": async () => {
        const availability = await daemon.getAmbientContinuity().startAncs();
        return sanitizeOutboundPayload({ ok: availability.available, availability });
      },
      "ambient.ancs.stop": async () => {
        await daemon.getAmbientContinuity().stopAncs();
        return { ok: true };
      },
      "ambient.presence.update": async (params) => {
        const pcRaw = params["pc"];
        const phoneRaw = params["phone"];
        const watchRaw = params["watch"];
        const result = await daemon.getAmbientContinuity().updateDevicePresence({
          ...(pcRaw === "active" ||
          pcRaw === "focus" ||
          pcRaw === "idle" ||
          pcRaw === "locked" ||
          pcRaw === "gaming"
            ? { pc: pcRaw }
            : {}),
          ...(phoneRaw === "home" || phoneRaw === "away" ? { phone: phoneRaw } : {}),
          ...(typeof params["phoneOnLan"] === "boolean"
            ? { phoneOnLan: params["phoneOnLan"] }
            : {}),
          ...(typeof params["ancsConnected"] === "boolean"
            ? { ancsConnected: params["ancsConnected"] }
            : {}),
          ...(watchRaw === "connected" || watchRaw === "dnd" || watchRaw === "disconnected"
            ? { watch: watchRaw }
            : {}),
        });
        return sanitizeOutboundPayload(result);
      },
      "ambient.scheduler.reconcile": async (params) => {
        const scheduler = daemon.getAmbientContinuity().getScheduler();
        if (!scheduler) return { ok: false, result: null };
        const result = await scheduler.reconcileNow(params["force"] === true);
        return sanitizeOutboundPayload({ ok: true, result, presence: scheduler.snapshot() });
      },
      "proactivity.innerThoughts.status": (params) => {
        syncInnerThoughtsKillSwitch();
        const fabric = daemon.getCalmProactivityFabric();
        const limit = typeof params["limit"] === "number" ? params["limit"] : 20;
        return sanitizeOutboundPayload({
          available: fabric !== null,
          tom: fabric?.innerThoughts.getToM() ?? null,
          pendingBreakpoints: fabric?.innerThoughts.pendingBreakpointCount() ?? 0,
          thoughts: fabric?.listInnerThoughts(limit) ?? [],
        });
      },
      "proactivity.innerThoughts.record": (params) => {
        syncInnerThoughtsKillSwitch();
        const fabric = daemon.getCalmProactivityFabric();
        if (!fabric) throw new Error("CalmProactivityFabric is not initialized.");
        const observation = typeof params["observation"] === "string" ? params["observation"] : "";
        if (!observation.trim()) {
          throw new Error('proactivity.innerThoughts.record requires non-empty "observation".');
        }
        const category = typeof params["category"] === "string" ? params["category"] : "observation";
        const urgencyRaw = params["urgency"];
        const urgency =
          urgencyRaw === "critical" || urgencyRaw === "timely" || urgencyRaw === "digestible"
            ? urgencyRaw
            : undefined;
        const result = fabric.recordThought({
          category,
          observation,
          ...(typeof params["plain"] === "string" ? { plain: params["plain"] } : {}),
          ...(urgency ? { urgency } : {}),
          ...(typeof params["salience"] === "number" ? { salience: params["salience"] } : {}),
          // What a caller hands in was written by a program, not seen by her (a build's
          // compiler output, say): outside text unless the caller says it is this app's own.
          outsideText: params["outsideText"] !== false,
          ...(params["destructiveRisk"] === true ? { destructiveRisk: true } : {}),
          ...(params["criticalSystemFault"] === true ? { criticalSystemFault: true } : {}),
        });
        return sanitizeOutboundPayload(result);
      },
      "proactivity.innerThoughts.breakpoint": (params) => {
        syncInnerThoughtsKillSwitch();
        const fabric = daemon.getCalmProactivityFabric();
        if (!fabric) throw new Error("CalmProactivityFabric is not initialized.");
        const rawKind = params["kind"];
        const kind =
          rawKind === "build_finished" ||
          rawKind === "git_commit" ||
          rawKind === "window_switch" ||
          rawKind === "ten_second_lull"
            ? rawKind
            : "ten_second_lull";
        return sanitizeOutboundPayload({
          kind,
          released: fabric.notifyBreakpoint(kind),
        });
      },
      "proactivity.tom.update": (params) => {
        const fabric = daemon.getCalmProactivityFabric();
        if (!fabric) throw new Error("CalmProactivityFabric is not initialized.");
        const buildRaw = params["buildState"];
        const updated = fabric.observeToM({
          ...(typeof params["activeApp"] === "string" ? { activeApp: params["activeApp"] } : {}),
          ...(typeof params["typingVelocityCpm"] === "number"
            ? { typingVelocityCpm: params["typingVelocityCpm"] }
            : {}),
          ...(typeof params["undoErrorLoopCount"] === "number"
            ? { undoErrorLoopCount: params["undoErrorLoopCount"] }
            : {}),
          ...(buildRaw === "idle" ||
          buildRaw === "running" ||
          buildRaw === "passing" ||
          buildRaw === "failing"
            ? { buildState: buildRaw }
            : {}),
          ...(typeof params["meetingActive"] === "boolean"
            ? { meetingActive: params["meetingActive"] }
            : {}),
          ...(typeof params["gameActive"] === "boolean" ? { gameActive: params["gameActive"] } : {}),
          ...(typeof params["idleSeconds"] === "number"
            ? { idleSeconds: params["idleSeconds"] }
            : {}),
          ...(typeof params["watchConnected"] === "boolean"
            ? { watchConnected: params["watchConnected"] }
            : {}),
        });
        return sanitizeOutboundPayload({ ok: true, tom: updated });
      },
    },
  });

  return { dispatcher, continuity, coach, spatialBinder, attentionArbiter };
}
