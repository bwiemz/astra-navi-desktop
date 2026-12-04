import { randomUUID } from "node:crypto";
import type { AstraDaemon, DaemonSubsystemContext } from "../daemon/runtime.ts";
import { AttentionArbiter, detectFocusContext, type AttentionSignals } from "./attention.ts";
import {
  derivePresence,
  redactDataImageUris,
  sanitizeHandoff,
  SessionContinuityManager,
  type HandoffTicket,
} from "./continuity.ts";
import { DataRoutingPolicy } from "./dataRoutingPolicy.ts";
import { extractMemoryPathRefs, getCrossSlashAtPlusVariants } from "./exclusionPolicy.ts";
import { PRIVATE_KEY_BLOCK_RE } from "./secrets.ts";
import {
  sendFederationEnvelope,
  StationFederation,
} from "./federation.ts";
import type { Fleet } from "./fleet.ts";
import { GuidedCoach } from "./guidedCoach.ts";
import {
  HouseholdIsolationManager,
  type HouseholdAuthSource,
  type HouseholdProfile,
  type HouseholdRole,
} from "./household.ts";
import {
  hashApprovalCommand,
  mintCrossDeviceApprovalToken,
  verifyCrossDeviceApprovalToken,
  type CrossDeviceApprovalToken,
  type CrossDeviceAttestationType,
  type MintCrossDeviceApprovalTokenInput,
  type VerifyCrossDeviceApprovalTokenContext,
} from "./missionApproval.ts";
import {
  isPrivatePath,
  isSensitivePath,
  resolveToolPath,
  type PolicyContext,
} from "./permissions.ts";
import {
  borrowPhoneCamera,
  type CameraBorrowPurpose,
  type PhoneCameraTransport,
} from "./phone.ts";
import type { Reach } from "./reach.ts";
import { decodeFileUriInput, safePercentDecode } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import { SpatialContextBinder } from "./spatialBinding.ts";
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

export interface CrossDeviceCommandRequest {
  command: string;
  params?: Record<string, unknown>;
  args?: Record<string, unknown>;
  deviceId?: string;
  role?: HouseholdRole;
  userId?: string;
  authSource?: HouseholdAuthSource;
  approved?: boolean;
}

export interface CrossDeviceCommandContext {
  commandId: string;
  command: string;
  deviceId: string;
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
  dataRoutingPolicy?: DataRoutingPolicy;
  household?: HouseholdIsolationManager;
  continuity?: SessionContinuityManager;
  federation?: StationFederation;
  workerMesh?: WorkerMesh;
  reach?: Reach;
  fleet?: Fleet;
  commandHandlers?: Record<string, CrossDeviceCommandHandler>;
  allowedCommands?: readonly string[];
  cameraTransport?: PhoneCameraTransport;
  onProgress?: (event: CrossDeviceProgressEvent) => void;
  now?: () => number;
}

/** Names a device may send. One with no registered handler is refused, not run (501 at the Station). */
const DEFAULT_ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  "export_render",
  "status",
  "mission_steer",
  "mission_stop",
  "wake_node",
  "sync_memory",
  "ping",
  "coach_start",
  "coach_next",
  "coach_stop",
]);

const DESTRUCTIVE_COMMANDS: ReadonlySet<string> = new Set([
  "mission_stop",
  "export_render",
  "sync_memory",
]);

const COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const PEM_KEY_RE = PRIVATE_KEY_BLOCK_RE;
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
    redactDataImageUris(text)
      .replace(PEM_KEY_RE, "[redacted-private-key]")
      .replace(AWS_KEY_RE, "[hidden]"),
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

export class CrossDeviceDispatcher {
  private readonly policySource: PolicyContext | (() => PolicyContext);
  private readonly dataRoutingPolicy?: DataRoutingPolicy;
  private readonly household: HouseholdIsolationManager;
  private readonly continuity: SessionContinuityManager;
  private readonly federation?: StationFederation;
  private readonly workerMesh?: WorkerMesh;
  private readonly reach?: Reach;
  private readonly fleet?: Fleet;
  private readonly handlers = new Map<string, CrossDeviceCommandHandler>();
  private readonly allowedCommands: Set<string>;
  private readonly cameraTransport?: PhoneCameraTransport;
  private readonly onProgress?: (event: CrossDeviceProgressEvent) => void;
  private readonly now: () => number;

  constructor(deps: CrossDeviceDispatcherDeps = {}) {
    this.policySource = deps.policyContext ?? { workspace: process.cwd() };
    this.dataRoutingPolicy = deps.dataRoutingPolicy;
    this.household = deps.household ?? new HouseholdIsolationManager({ enabled: false });
    this.continuity =
      deps.continuity ??
      new SessionContinuityManager({
        enabled: true,
        now: deps.now,
      });
    this.federation = deps.federation;
    this.workerMesh = deps.workerMesh;
    this.reach = deps.reach;
    this.fleet = deps.fleet;
    this.cameraTransport = deps.cameraTransport;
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
    if (this.household.enabled && profile?.role !== "owner") {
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
    if (policy.sequenceGuard) {
      const seq = policy.sequenceGuard.evaluate(`cross_device:${command}`, params, {
        context: policy,
      });
      if (seq.blocked || (seq.stepUpRequired && !req.approved)) {
        throw new CrossDevicePolicyError(
          seq.reason ?? `Blocked cross-tool sequence [MCP10] for "${command}".`,
        );
      }
    }
    await this.enforcePathParams(params, policy);

    // A known name with nothing behind it used to come back "completed" with
    // `{ dispatched: true }` while nothing ran. After the policy checks above (so a
    // refusal they owe still comes first), it is refused before anything is accepted.
    const handler = this.handlers.get(command);
    if (!handler) {
      throw new CrossDeviceNotImplementedError(command);
    }

    const commandId = randomUUID();
    const deviceId = req.deviceId?.trim() || "paired-device";
    this.onProgress?.({ commandId, command, status: "accepted" });

    try {
      this.onProgress?.({ commandId, command, status: "running" });
      const rawResult: unknown = await handler(params, {
        commandId,
        command,
        deviceId,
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
      if (err instanceof CrossDeviceValidationError || err instanceof CrossDevicePolicyError) {
        throw err;
      }
      throw new Error(safeMsg, { cause: err });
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
      ticket = this.continuity.createHandoff({
        from,
        to,
        summary: scrubbed.summary || "Task handoff",
        ...(scrubbed.missionId ? { missionId: scrubbed.missionId } : {}),
      });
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

export interface ContinuityAndUxSubsystemDeps {
  dispatcher?: CrossDeviceDispatcher;
  continuity?: SessionContinuityManager;
  federation?: StationFederation;
  workerMesh?: WorkerMesh;
  coach?: GuidedCoach;
  spatialBinder?: SpatialContextBinder;
  attentionArbiter?: AttentionArbiter;
  getSignals?: () => Promise<AttentionSignals> | AttentionSignals;
  commandHandlers?: Record<string, CrossDeviceCommandHandler>;
  cameraTransport?: PhoneCameraTransport;
  enableFocusPolling?: boolean;
  focusPollMs?: number;
}

/**
 * Registers the M5 `"continuity-ux"` subsystem on `AstraDaemon`, wiring CrossDeviceDispatcher,
 * SessionContinuityManager, GuidedCoach, SpatialContextBinder, and AttentionArbiter without
 * editing daemon/main files outside M5 ownership.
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

  const dispatcher =
    deps.dispatcher ??
    new CrossDeviceDispatcher({
      policyContext: () => ({
        workspace: daemon.getEnvironment()?.workspace ?? process.cwd(),
        home: daemon.getEnvironment()?.home,
        handsOff: daemon.getConfigStore().value.handsOff,
        sight: daemon.getSight() ?? undefined,
      }),
      continuity,
      federation,
      workerMesh,
      reach: daemon.getReach() ?? undefined,
      fleet: daemon.getFleet() ?? undefined,
      commandHandlers: deps.commandHandlers,
      cameraTransport: deps.cameraTransport,
    });

  let focusTimer: NodeJS.Timeout | null = null;
  let focusPollingInFlight = false;
  let lastSignals: AttentionSignals | null = null;
  let started = false;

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
      const initiative = ctx.daemon.getInitiative();
      if (initiative) {
        initiative.attachAttentionArbiter(attentionArbiter, probeSignals);
      }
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
        const receipt = await dispatcher.dispatchCommand({
          command,
          params: rawArgs,
          deviceId: typeof params["deviceId"] === "string" ? params["deviceId"] : "daemon-ipc",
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
          summary: typeof params["summary"] === "string" ? params["summary"] : undefined,
          missionId: typeof params["missionId"] === "string" ? params["missionId"] : undefined,
          taskId: typeof params["taskId"] === "string" ? params["taskId"] : undefined,
          reason: typeof params["reason"] === "string" ? params["reason"] : undefined,
          targetHost: typeof params["targetHost"] === "string" ? params["targetHost"] : undefined,
          targetNode: typeof params["targetNode"] === "string" ? params["targetNode"] : undefined,
        });
      },
      "continuity.claim": (params) => {
        const ticketId = typeof params["ticketId"] === "string" ? params["ticketId"] : "";
        const endpoint = params["endpoint"] === "desktop" ? "desktop" : "mobile";
        const ticket = continuity.claimHandoff(ticketId, endpoint);
        return sanitizeOutboundPayload({ ok: ticket !== null, ticket });
      },
      "continuity.wake": async (params) => {
        const presence = derivePresence({
          screenLocked: params["screenLocked"] === true,
          idleSeconds: typeof params["idleSeconds"] === "number" ? params["idleSeconds"] : 0,
          phoneOnLan: (daemon.getReach()?.station?.devices().length ?? 0) > 0,
        });
        const flushed = daemon.getInitiative()?.flushAttentionDigest("While you were away:") ?? {
          count: 0,
          summary: "",
          items: [],
        };
        return sanitizeOutboundPayload({
          ok: true,
          presence,
          activeTickets: continuity.activeTickets().length,
          flushedDigestCount: flushed.count,
        });
      },
      "coach.start": async (params) => {
        const task = typeof params["task"] === "string" ? params["task"] : "Guided walkthrough";
        return coach.start(task);
      },
      "coach.nextStep": async (params) => {
        const sessionId =
          typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;
        const step = await coach.nextStep(sessionId);
        return { step, currentStep: step };
      },
      "coach.prevStep": async (params) => {
        const sessionId =
          typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;
        const step = await coach.prevStep(sessionId);
        return { step, currentStep: step };
      },
      "coach.stop": async (params) => {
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
    },
  });

  return { dispatcher, continuity, coach, spatialBinder, attentionArbiter };
}
