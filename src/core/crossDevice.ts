import { randomBytes, randomUUID } from "node:crypto";
import type { AstraDaemon } from "../daemon/runtime.ts";
import type { AttentionArbiter } from "./attention.ts";
import type { CapabilityGrantStore } from "./capabilityGrants.ts";
import {
  sanitizeHandoff,
  SessionContinuityManager,
  type HandoffTicket,
} from "./continuity.ts";
import type { DataRoutingPolicy } from "./dataRoutingPolicy.ts";
import { sendFederationEnvelope, type StationFederation } from "./federation.ts";
import type { Fleet } from "./fleet.ts";
import type { GuidedCoach } from "./guidedCoachCore.ts";
import type { HandoffContinuityManager } from "./handoffContinuity.ts";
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
import type { PolicyContext } from "./permissions.ts";
import { borrowPhoneCamera, type PhoneCameraTransport } from "./phone.ts";
import type { Reach } from "./reach.ts";
import type { ToolSequenceGuard } from "./riskRules.ts";
import type { SpatialContextBinder } from "./spatialBinding.ts";
import { isPrivateLanHost, type WorkerMesh } from "./workerMesh.ts";
import { createStationCameraTransportImpl } from "./crossDevice/cameraTransport.ts";
import { registerContinuityAndUxSubsystemImpl } from "./crossDevice/continuitySubsystem.ts";
import { createDaemonCommandHandlersImpl } from "./crossDevice/daemonHandlers.ts";
import {
  canonicalCommandActionDigest,
  checkCandidatePathAgainstPolicy,
  classifyCrossDeviceSequenceRole,
  COMMAND_NAME_RE,
  CONFIRMATION_TOKEN_TTL_MS,
  containsUnsafeControlChars,
  CROSS_DEVICE_EGRESS_COMMANDS,
  DEFAULT_ALLOWED_COMMANDS,
  DESTRUCTIVE_COMMANDS,
  enforceCommandPathParams,
  isPlainObject,
  sanitizeOutboundPayload,
  scrubString,
  UNSAFE_CHARS_RE,
} from "./crossDevice/sanitizationAndPolicy.ts";
import type {
  CameraBorrowRequest,
  ContinuityAndUxSubsystemDeps as RawContinuityAndUxSubsystemDeps,
  CrossDeviceCommandContext,
  CrossDeviceCommandHandler,
  CrossDeviceCommandReceipt,
  CrossDeviceCommandRequest,
  CrossDeviceDispatcherDeps,
  CrossDeviceProgressEvent,
  HandoffDispatchRequest,
  HandoffDispatchResult,
  StationCameraTransportDeps,
} from "./crossDevice/types.ts";

export {
  canonicalCommandActionDigest,
  classifyCrossDeviceSequenceRole,
  CROSS_DEVICE_EGRESS_COMMANDS,
  hashApprovalCommand,
  mintCrossDeviceApprovalToken,
  sanitizeOutboundPayload,
  verifyCrossDeviceApprovalToken,
  type CameraBorrowRequest,
  type CrossDeviceApprovalToken,
  type CrossDeviceAttestationType,
  type CrossDeviceCommandContext,
  type CrossDeviceCommandHandler,
  type CrossDeviceCommandReceipt,
  type CrossDeviceCommandRequest,
  type CrossDeviceDispatcherDeps,
  type CrossDeviceProgressEvent,
  type HandoffDispatchRequest,
  type HandoffDispatchResult,
  type MintCrossDeviceApprovalTokenInput,
  type StationCameraTransportDeps,
  type VerifyCrossDeviceApprovalTokenContext,
};

export type ContinuityAndUxSubsystemDeps = RawContinuityAndUxSubsystemDeps<CrossDeviceDispatcher>;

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
      throw new CrossDevicePolicyError(
        `Cross-device action "${toolName}" requires owner privileges.`,
      );
    }
  }

  private async checkCandidatePath(
    raw: string,
    keyLabel: string,
    policy: PolicyContext,
  ): Promise<void> {
    await checkCandidatePathAgainstPolicy(
      raw,
      keyLabel,
      policy,
      this.dataRoutingPolicy,
      (msg) => new CrossDevicePolicyError(msg),
    );
  }

  private async enforcePathParams(
    params: Record<string, unknown>,
    policy: PolicyContext,
  ): Promise<void> {
    await enforceCommandPathParams(
      params,
      (raw, keyLabel) => this.checkCandidatePath(raw, keyLabel, policy),
      (msg) => new CrossDevicePolicyError(msg),
    );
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
      throw new CrossDeviceValidationError(
        `Unknown or disallowed cross-device command "${command}".`,
      );
    }

    const rawParams = req.params ?? req.args;
    if (rawParams !== undefined && !isPlainObject(rawParams)) {
      throw new CrossDeviceValidationError(
        "Cross-device command params/args must be a plain object.",
      );
    }
    const params: Record<string, unknown> = rawParams ?? {};
    if (containsUnsafeControlChars(params)) {
      throw new CrossDeviceValidationError(
        "Cross-device command params contain unsafe control characters.",
      );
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
      const paramPreview =
        Object.keys(params).length > 0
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

/**
 * Primary phone camera-borrow transport over Station TLS, with optional best-effort
 * KDE Connect URL handoff on Linux and strictly RAM-only visual/OCR inspection via `Sight`.
 */
export function createStationCameraTransport(
  deps: StationCameraTransportDeps,
): PhoneCameraTransport {
  return createStationCameraTransportImpl(deps);
}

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
  return createDaemonCommandHandlersImpl(daemon, deps, {
    validation: (msg) => new CrossDeviceValidationError(msg),
    policy: (msg) => new CrossDevicePolicyError(msg),
  });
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
  return registerContinuityAndUxSubsystemImpl(daemon, deps, {
    createCameraTransport: createStationCameraTransport,
    createDaemonHandlers: createDaemonCommandHandlers,
    createDispatcher: (d) => new CrossDeviceDispatcher(d),
    validationError: (msg) => new CrossDeviceValidationError(msg),
    policyError: (msg) => new CrossDevicePolicyError(msg),
  });
}
