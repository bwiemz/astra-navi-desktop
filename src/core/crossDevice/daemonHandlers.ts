import type { AstraDaemon } from "../../daemon/runtime.ts";
import { takeAwayMessage } from "../awayMessage.ts";
import type { GuidedCoach } from "../guidedCoachCore.ts";
import { exportMemoryBundle, type MemoryExportFormat } from "../memoryExport.ts";
import { pinnedMissionView } from "../missionPlan.ts";
import type { WorkerMesh } from "../workerMesh.ts";
import { isPlainObject, PRACTICE_RUNNING } from "./sanitizationAndPolicy.ts";
import type { CrossDeviceCommandContext, CrossDeviceCommandHandler } from "./types.ts";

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
export function createDaemonCommandHandlersImpl(
  daemon: AstraDaemon,
  deps: { coach?: GuidedCoach; workerMesh?: WorkerMesh },
  errors: {
    validation: (message: string) => Error;
    policy: (message: string) => Error;
  },
): Record<string, CrossDeviceCommandHandler> {
  const deviceLabel = (ctx: CrossDeviceCommandContext): string =>
    (ctx.deviceName?.trim() || ctx.deviceId || "paired device").slice(0, 60);

  const handleChat: CrossDeviceCommandHandler = (params, ctx) => {
    const raw = params["text"] ?? params["message"] ?? params["prompt"];
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text.length === 0 || text.length > 2000) {
      throw errors.validation('Command requires "text" (1 to 2000 characters).');
    }
    const brain = daemon.getBrain();
    if (!brain) {
      throw errors.policy("Astra's brain is not ready yet.");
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
    const rawFmt =
      typeof params["format"] === "string" ? params["format"].trim().toLowerCase() : "jsonld";
    const format: MemoryExportFormat =
      rawFmt === "yaml" || rawFmt === "markdown" || rawFmt === "jsonld"
        ? rawFmt
        : rawFmt === "json-ld" || rawFmt === "json"
          ? "jsonld"
          : (() => {
              throw errors.validation('Export format must be "jsonld", "yaml", or "markdown".');
            })();
    const memoryStore = daemon.getMemoryStore();
    if (!memoryStore) {
      throw errors.policy("Memory store is not initialized.");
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
        if (!queue) throw errors.policy("Agent queue is not initialized.");
        const job = await queue.cancel(jobId);
        return { cancelled: true, target: "job", jobId: job.id, state: job.state };
      }
      const missionId = typeof params["missionId"] === "string" ? params["missionId"].trim() : "";
      if (missionId) {
        if (!MISSION_ID_RE.test(missionId)) {
          throw errors.validation("Give a valid mission id (m-xxxxxx).");
        }
        const stopped =
          (await daemon.getMissionBoard()?.cancelPinned(missionId, {
            from: "device",
            name: deviceLabel(ctx),
          })) ?? false;
        if (!stopped) {
          throw errors.policy(
            "That mission is not pinned to devices or has already ended.",
          );
        }
        return { cancelled: true, target: "mission", missionId };
      }
      const runId = typeof params["runId"] === "string" ? params["runId"].trim() : "";
      if (runId) {
        const cancelRpc = daemon.getRegisteredRpcHandler("workflow.cancel");
        if (!cancelRpc) throw errors.policy("Workflow subsystem is not active.");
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
        throw errors.validation('approve requires valid "id" and boolean "allow".');
      }
      const desk = daemon.getApprovalDesk();
      if (!desk) throw errors.policy("Approval desk is not initialized.");
      const settled = desk.answerFromDevice(id, allow, deviceLabel(ctx));
      if (!settled) {
        throw errors.policy(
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
          throw errors.validation("Give a valid mission id (m-xxxxxx).");
        }
        const found = board?.get(missionId) ?? null;
        if (!found) {
          throw errors.validation(`No mission found with id "${missionId}".`);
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
        throw errors.validation(
          "Give a valid mission id and a steering note of 1 to 600 characters.",
        );
      }
      const updated = await board?.steer(missionId, note, {
        from: "device",
        name: deviceLabel(ctx),
      });
      if (!updated) {
        throw errors.policy(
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
        throw errors.validation(
          "No pinned mission is active and no valid missionId was given.",
        );
      }
      const stopped =
        (await board?.cancelPinned(missionId, {
          from: "device",
          name: deviceLabel(ctx),
        })) ?? false;
      if (!stopped) {
        throw errors.policy(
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
        throw errors.validation('workflow_run requires "workflowId".');
      }
      const rec = daemon.getWorkflowRecorder();
      const runner = daemon.getWorkflowRunner();
      if (!rec || !runner) {
        throw errors.policy("Workflow subsystem is not initialized.");
      }
      const spec = await rec.load(workflowId);
      if (!spec) {
        throw errors.validation(`Workflow "${workflowId}" was not found.`);
      }
      if (
        spec.status !== "active" ||
        spec.untrusted === true ||
        spec.provenanceClass === "outside_tainted"
      ) {
        throw errors.policy(
          `Workflow "${workflowId}" is not ratified/trusted and cannot be triggered remotely.`,
        );
      }
      const wfParams = isPlainObject(params["params"]) ? params["params"] : {};
      // Default to dryRun from remote devices unless explicitly set to false; never auto-approve mutating steps.
      const dryRun = params["dryRun"] !== false;
      if (!dryRun && params["enqueue"] === true) {
        const queue = daemon.getAgentQueue();
        if (!queue) throw errors.policy("Agent queue is not initialized.");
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
      if (!jobId) throw errors.validation('queue_cancel requires "jobId".');
      const queue = daemon.getAgentQueue();
      if (!queue) throw errors.policy("Agent queue is not initialized.");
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
        throw errors.validation(`No worker or fleet node matches "${nodeId}".`);
      }
      return {
        workerMeshEnabled: deps.workerMesh?.enabled ?? false,
        workerNodes: meshNodes,
        fleetNodes,
      };
    },

    coach_start: async (params) => {
      const coach = deps.coach ?? daemon.getGuidedCoach();
      if (!coach) throw errors.policy("Guided coach is not initialized.");
      if (coach.isPracticeActive()) throw errors.policy(PRACTICE_RUNNING);
      const task =
        typeof params["task"] === "string" && params["task"].trim()
          ? params["task"].trim().slice(0, 200)
          : "Guided walkthrough";
      const session = await coach.start(task);
      return { session };
    },

    coach_next: async (params) => {
      const coach = deps.coach ?? daemon.getGuidedCoach();
      if (!coach) throw errors.policy("Guided coach is not initialized.");
      if (coach.isPracticeActive()) throw errors.policy(PRACTICE_RUNNING);
      const sessionId =
        typeof params["sessionId"] === "string" && params["sessionId"].trim()
          ? params["sessionId"].trim()
          : undefined;
      const step = await coach.nextStep(sessionId);
      return { step };
    },

    coach_stop: async (params) => {
      const coach = deps.coach ?? daemon.getGuidedCoach();
      if (!coach) throw errors.policy("Guided coach is not initialized.");
      if (coach.isPracticeActive()) throw errors.policy(PRACTICE_RUNNING);
      const sessionId =
        typeof params["sessionId"] === "string" && params["sessionId"].trim()
          ? params["sessionId"].trim()
          : undefined;
      const session = await coach.stop(sessionId);
      return { stopped: true, active: session?.active ?? false };
    },
  };
}
