import { randomBytes } from "node:crypto";
import type { AstraDaemon, DaemonSubsystemContext } from "../../daemon/runtime.ts";
import { AttentionArbiter, detectFocusContext, type AttentionSignals } from "../attention.ts";
import {
  derivePresence,
  isContinuityEndpoint,
  SessionContinuityManager,
  type ContinuityEndpoint,
} from "../continuity.ts";
import { StationFederation } from "../federation.ts";
import { GuidedCoach } from "../guidedCoachCore.ts";
import type { CrossDeviceApprovalToken } from "../missionApproval.ts";
import type { PolicyContext } from "../permissions.ts";
import type { PhoneCameraTransport } from "../phone.ts";
import { SpatialContextBinder } from "../spatialBinding.ts";
import { WorkerMesh } from "../workerMesh.ts";
import {
  isPlainObject,
  PRACTICE_RUNNING,
  sanitizeOutboundPayload,
  scrubString,
} from "./sanitizationAndPolicy.ts";
import type {
  CameraBorrowRequest,
  ContinuityAndUxSubsystemDeps,
  CrossDeviceCommandHandler,
  CrossDeviceCommandReceipt,
  CrossDeviceCommandRequest,
  CrossDeviceDispatcherDeps,
  HandoffDispatchRequest,
  HandoffDispatchResult,
  StationCameraTransportDeps,
} from "./types.ts";

export interface ContinuityDispatcherLike {
  dispatchCommand(req: CrossDeviceCommandRequest): Promise<CrossDeviceCommandReceipt>;
  borrowCamera(req: CameraBorrowRequest): Promise<Record<string, unknown>>;
  handoff(req: HandoffDispatchRequest): Promise<HandoffDispatchResult>;
}

/**
 * Registers the M5 `"continuity-ux"` subsystem on `AstraDaemon`, wiring CrossDeviceDispatcher,
 * SessionContinuityManager, GuidedCoach, SpatialContextBinder, AttentionArbiter, real daemon
 * command handlers, and the Station + KDE Connect `borrow_phone_camera` transport.
 */
export function registerContinuityAndUxSubsystemImpl<TDispatcher extends ContinuityDispatcherLike>(
  daemon: AstraDaemon,
  deps: ContinuityAndUxSubsystemDeps<TDispatcher>,
  factories: {
    createCameraTransport: (d: StationCameraTransportDeps) => PhoneCameraTransport;
    createDaemonHandlers: (
      d: AstraDaemon,
      hDeps: { coach?: GuidedCoach; workerMesh?: WorkerMesh },
    ) => Record<string, CrossDeviceCommandHandler>;
    createDispatcher: (d: CrossDeviceDispatcherDeps) => TDispatcher;
    validationError: (message: string) => Error;
    policyError: (message: string) => Error;
  },
): {
  dispatcher: TDispatcher;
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
    factories.createCameraTransport({
      getStation: () => daemon.getReach()?.station ?? null,
      getSight: () => daemon.getSight(),
      getPolicy: resolvePolicy,
      ...(deps.phoneRunner ? { phoneRunner: deps.phoneRunner } : {}),
    });

  const daemonHandlers = factories.createDaemonHandlers(daemon, { coach, workerMesh });
  const mergedHandlers: Record<string, CrossDeviceCommandHandler> = {
    ...daemonHandlers,
    ...(deps.commandHandlers ?? {}),
  };

  const dispatcher =
    deps.dispatcher ??
    factories.createDispatcher({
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

  daemon.setCrossDeviceDispatcher?.(dispatcher as never);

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
      ctx.daemon.setCrossDeviceDispatcher?.(dispatcher as never);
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
          ...(typeof params["deviceName"] === "string"
            ? { deviceName: params["deviceName"] }
            : {}),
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
            throw factories.policyError(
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
        const rawEp =
          typeof params["endpoint"] === "string" ? params["endpoint"].trim().toLowerCase() : "";
        if (!isContinuityEndpoint(rawEp)) {
          throw factories.validationError(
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
          ...(typeof params["idleSeconds"] === "number"
            ? { idleSeconds: params["idleSeconds"] }
            : {}),
          ...(typeof params["roomId"] === "string" ? { roomId: params["roomId"] } : {}),
          ...(typeof params["satelliteId"] === "string"
            ? { satelliteId: params["satelliteId"] }
            : {}),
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
          throw factories.validationError("notificationId is required.");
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
        if (coach.isPracticeActive()) throw factories.policyError(PRACTICE_RUNNING);
        const task = typeof params["task"] === "string" ? params["task"] : "Guided walkthrough";
        return coach.start(task);
      },
      "coach.nextStep": async (params) => {
        if (coach.isPracticeActive()) throw factories.policyError(PRACTICE_RUNNING);
        const sessionId =
          typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;
        const step = await coach.nextStep(sessionId);
        return { step, currentStep: step };
      },
      "coach.prevStep": async (params) => {
        if (coach.isPracticeActive()) throw factories.policyError(PRACTICE_RUNNING);
        const sessionId =
          typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;
        const step = await coach.prevStep(sessionId);
        return { step, currentStep: step };
      },
      "coach.stop": async (params) => {
        if (coach.isPracticeActive()) throw factories.policyError(PRACTICE_RUNNING);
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
