import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { getDefaultWorkspaceWorkflowRuntime } from "../../core/agentQueueCore.ts";
import {
  createSessionStateHandle,
  openSemanticContextDelta,
  sealSemanticContextDelta,
  type EncryptedSemanticContextDelta,
} from "../../core/llamaRpcTunnel.ts";
import { WORKER_RUNNING_REASON } from "../../core/missions.ts";
import {
  restorePersistedIsolatedWorkers,
  runIsolatedWriteWorker,
  runScoutBatch,
  verifyMultiStepPlanConsensus,
  type ScoutTaskSpec,
} from "../../core/orchestrationTools.ts";
import type { PlanCandidate } from "../../core/planConsensus.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";
import type { AgencyMissionHandlerDeps } from "./agencyMissionHandlers.ts";

function assertContextDeltaSafety(deps: AgencyMissionHandlerDeps, op: "seal" | "open"): void {
  if (deps.config.value.handsOff) {
    throw new Error(`Refused contextDelta.${op}: "Hands off the controls" is enabled.`);
  }
  const missions = deps.getMissions();
  if (!missions) {
    throw new Error(`Refused contextDelta.${op}: MissionControl is not initialized.`);
  }
  const safety = missions.getEffectiveSafetyState();
  if (safety.handsOff) {
    throw new Error(`Refused contextDelta.${op}: "Hands off the controls" is enabled.`);
  }
  if (safety.locked) {
    throw new Error(`Refused contextDelta.${op}: vault is locked.`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * H1.3a orchestration RPC handlers extracted from `agencyMissionHandlers.ts` so every daemon
 * handler module stays well under `HANDLER_MODULE_MAX_LOC` while keeping zero value-import cycles.
 */
export function createOrchestrationRpcHandlers(
  deps: AgencyMissionHandlerDeps,
  ensurePlanConsensusHookRegistered: () => void,
): Record<string, DaemonRpcHandler> {
  return {
    "mission.subworkers.spawnScout": async (params) => {
      ensurePlanConsensusHookRegistered();
      if (deps.config.value.handsOff) {
        throw new Error('Refused spawnScout: "Hands off the controls" is enabled.');
      }
      const missions = deps.getMissions();
      if (!missions) throw new Error("MissionControl is not initialized.");
      const safety = missions.getEffectiveSafetyState();
      if (safety.handsOff) {
        throw new Error('Refused spawnScout: "Hands off the controls" is enabled.');
      }
      if (safety.locked) {
        throw new Error("Refused spawnScout: vault is locked.");
      }
      const rawTasks = Array.isArray(params["tasks"]) ? params["tasks"] : [];
      const tasks: ScoutTaskSpec[] = rawTasks
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
        .map((item, idx) => {
          const steps = Array.isArray(item["steps"])
            ? item["steps"]
                .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
                .map((s) => ({
                  tool: typeof s["tool"] === "string" ? s["tool"].trim() : "",
                  ...(s["input"] && typeof s["input"] === "object" && !Array.isArray(s["input"])
                    ? { input: s["input"] as Record<string, unknown> }
                    : {}),
                }))
                .filter((s) => s.tool.length > 0)
            : undefined;
          return {
            ...(typeof item["id"] === "string" && item["id"].trim() ? { id: item["id"].trim() } : {}),
            title:
              typeof item["title"] === "string" && item["title"].trim()
                ? item["title"].trim()
                : `Scout ${idx + 1}`,
            ...(typeof item["tool"] === "string" && item["tool"].trim()
              ? { tool: item["tool"].trim() }
              : {}),
            ...(item["input"] && typeof item["input"] === "object" && !Array.isArray(item["input"])
              ? { input: item["input"] as Record<string, unknown> }
              : {}),
            ...(steps && steps.length > 0 ? { steps } : {}),
            ...(typeof item["maxToolCalls"] === "number" && Number.isFinite(item["maxToolCalls"])
              ? { maxToolCalls: Math.trunc(item["maxToolCalls"]) }
              : {}),
          };
        });
      const parentMissionId =
        typeof params["parentMissionId"] === "string" && params["parentMissionId"].trim()
          ? params["parentMissionId"].trim()
          : undefined;
      const baseWorkspace = resolve(deps.getWorkspaceDir() || process.cwd());
      let workspaceDir = baseWorkspace;
      if (typeof params["workspaceDir"] === "string" && params["workspaceDir"].trim()) {
        const requestedRaw = params["workspaceDir"].trim();
        const requested = resolve(baseWorkspace, requestedRaw);
        const rel = relative(baseWorkspace, requested);
        let escapes = rel.startsWith("..") || isAbsolute(rel);
        if (!escapes) {
          try {
            const realRel = relative(realpathSync(baseWorkspace), realpathSync(requested));
            if (realRel.startsWith("..") || isAbsolute(realRel)) escapes = true;
          } catch {
            // Non-existent target falls through to scout tool refusal.
          }
        }
        if (escapes) {
          throw new Error(
            `Refused spawnScout workspaceDir "${requestedRaw}": must stay inside daemon workspace.`,
          );
        }
        workspaceDir = requested;
      }
      return runScoutBatch(missions, {
        ...(parentMissionId ? { parentMissionId } : {}),
        tasks,
        workspaceDir,
        policyContext: () => ({
          workspace: workspaceDir,
          home: deps.getHomeDir() || homedir(),
          privateDirs: deps.getPrivateDirs(),
          handsOff: deps.config.value.handsOff,
          sequenceGuard: deps.sequenceGuard,
        }),
      });
    },
    "mission.subworkers.metrics": (params) => {
      const missions = deps.getMissions();
      if (!missions) throw new Error("MissionControl is not initialized.");
      const parentMissionId =
        typeof params["parentMissionId"] === "string" && params["parentMissionId"].trim()
          ? params["parentMissionId"].trim()
          : undefined;
      return {
        ok: true,
        metrics: missions.getSubWorkerMetrics(),
        taint: missions.getSubWorkerTaint(parentMissionId),
      };
    },
    "mission.subworkers.abort": (params) => {
      const missions = deps.getMissions();
      if (!missions) throw new Error("MissionControl is not initialized.");
      const parentMissionId =
        typeof params["parentMissionId"] === "string" && params["parentMissionId"].trim()
          ? params["parentMissionId"].trim()
          : undefined;
      const reason =
        typeof params["reason"] === "string" && params["reason"].trim()
          ? params["reason"].trim().slice(0, 120)
          : "rpc-abort";
      const report = parentMissionId
        ? missions.subWorkers.abortForMission(parentMissionId, reason)
        : missions.abortAllSubWorkers(reason);
      return { ok: true, report };
    },
    "mission.isolatedWorker.spawn": async (params) => {
      ensurePlanConsensusHookRegistered();
      if (deps.config.value.handsOff) {
        throw new Error('Refused isolatedWorker.spawn: "Hands off the controls" is enabled.');
      }
      const missions = deps.getMissions();
      if (!missions) throw new Error("MissionControl is not initialized.");
      const safety = missions.getEffectiveSafetyState();
      if (safety.handsOff) {
        throw new Error('Refused isolatedWorker.spawn: "Hands off the controls" is enabled.');
      }
      if (safety.locked) {
        throw new Error("Refused isolatedWorker.spawn: vault is locked.");
      }
      const title = typeof params["title"] === "string" ? params["title"].trim() : "";
      const command = typeof params["command"] === "string" ? params["command"].trim() : "";
      if (!title || !command) {
        throw new Error('mission.isolatedWorker.spawn requires "title" and "command".');
      }
      const baseWorkspace = resolve(deps.getWorkspaceDir() || process.cwd());
      let cwd: string | undefined;
      if (typeof params["cwd"] === "string" && params["cwd"].trim()) {
        const requestedRaw = params["cwd"].trim();
        const requested = resolve(baseWorkspace, requestedRaw);
        const rel = relative(baseWorkspace, requested);
        let escapes = rel.startsWith("..") || isAbsolute(rel);
        if (!escapes) {
          try {
            const realRel = relative(realpathSync(baseWorkspace), realpathSync(requested));
            if (realRel.startsWith("..") || isAbsolute(realRel)) escapes = true;
          } catch {
            // Non-existent subdir fails in git worktree setup.
          }
        }
        if (escapes) {
          throw new Error(
            `Refused isolatedWorker.spawn cwd "${requestedRaw}": must stay inside daemon workspace.`,
          );
        }
        cwd = requested;
      }
      const agentQueue =
        deps.getAgentQueue?.() ?? getDefaultWorkspaceWorkflowRuntime()?.agentQueue ?? null;
      return runIsolatedWriteWorker(
        {
          missions,
          agentQueue,
          leaseGuard: missions.getLeaseGuard(),
          requireActiveLease: params["requireActiveLease"] === true,
          workspaceDir: baseWorkspace,
        },
        {
          title,
          command,
          ...(typeof params["missionId"] === "string" && params["missionId"].trim()
            ? { missionId: params["missionId"].trim() }
            : {}),
          ...(cwd ? { cwd } : {}),
          ...(typeof params["baseRef"] === "string" && params["baseRef"].trim()
            ? { baseRef: params["baseRef"].trim() }
            : {}),
          ...(typeof params["leaseEpoch"] === "number" && Number.isFinite(params["leaseEpoch"])
            ? { leaseEpoch: Math.trunc(params["leaseEpoch"]) }
            : {}),
          ...(typeof params["useBubblewrap"] === "boolean"
            ? { useBubblewrap: params["useBubblewrap"] }
            : {}),
          ...(typeof params["requireBubblewrap"] === "boolean"
            ? { requireBubblewrap: params["requireBubblewrap"] }
            : {}),
          ...(typeof params["timeoutMs"] === "number" && Number.isFinite(params["timeoutMs"])
            ? { timeoutMs: Math.trunc(params["timeoutMs"]) }
            : {}),
          ...(typeof params["idempotencyKey"] === "string" && params["idempotencyKey"].trim()
            ? { idempotencyKey: params["idempotencyKey"].trim() }
            : {}),
        },
      );
    },
    "mission.isolatedWorker.list": async () => {
      const missions = deps.getMissions();
      if (!missions) throw new Error("MissionControl is not initialized.");
      const safety = missions.getEffectiveSafetyState();
      const agentQueue =
        deps.getAgentQueue?.() ?? getDefaultWorkspaceWorkflowRuntime()?.agentQueue ?? null;
      await restorePersistedIsolatedWorkers(agentQueue, missions.getIsolatedWorkspace());
      const worktrees = await missions.listActiveWorktrees();
      if (safety.locked) {
        return {
          ok: true,
          vaultLocked: true,
          worktrees: worktrees.map((w) => ({
            missionId: w.missionId,
            state: w.state,
            createdAt: w.createdAt,
          })),
        };
      }
      return { ok: true, vaultLocked: false, worktrees };
    },
    "mission.isolatedWorker.diff": async (params) => {
      const missions = deps.getMissions();
      if (!missions) throw new Error("MissionControl is not initialized.");
      const missionId =
        typeof params["missionId"] === "string" ? params["missionId"].trim() : "";
      if (!missionId) throw new Error('mission.isolatedWorker.diff requires "missionId".');
      const agentQueue =
        deps.getAgentQueue?.() ?? getDefaultWorkspaceWorkflowRuntime()?.agentQueue ?? null;
      await restorePersistedIsolatedWorkers(agentQueue, missions.getIsolatedWorkspace());
      await missions.restorePersistedWorktrees(missionId);
      const preview = await missions.inspectWorktreeDiff(missionId);
      return { ok: true, preview };
    },
    "mission.isolatedWorker.merge": async (params) => {
      if (deps.config.value.handsOff) {
        throw new Error('Refused isolatedWorker.merge: "Hands off the controls" is enabled.');
      }
      const missions = deps.getMissions();
      if (!missions) throw new Error("MissionControl is not initialized.");
      const safety = missions.getEffectiveSafetyState();
      if (safety.handsOff) {
        throw new Error('Refused isolatedWorker.merge: "Hands off the controls" is enabled.');
      }
      if (safety.locked) {
        throw new Error("Refused isolatedWorker.merge: vault is locked.");
      }
      if (safety.away || params["away"] === true) {
        throw new Error("Refused isolatedWorker.merge: local PC presence (pcOnly) is required.");
      }
      if (
        safety.remote ||
        params["remote"] === true ||
        (params["channel"] !== undefined && params["channel"] !== "pc_local_console")
      ) {
        throw new Error("Refused isolatedWorker.merge: merge is strictly pcOnly (local PC console).");
      }
      if (params["ownerConfirmed"] !== true) {
        throw new Error(
          'Refused isolatedWorker.merge: explicit local owner confirmation ("ownerConfirmed: true") is required.',
        );
      }
      const missionId =
        typeof params["missionId"] === "string" ? params["missionId"].trim() : "";
      if (!missionId) throw new Error('mission.isolatedWorker.merge requires "missionId".');
      const expectedDiffDigest =
        typeof params["expectedDiffDigest"] === "string"
          ? params["expectedDiffDigest"].trim().toLowerCase()
          : "";
      if (!/^[0-9a-f]{64}$/.test(expectedDiffDigest)) {
        throw new Error(
          'mission.isolatedWorker.merge requires a 64-character hex "expectedDiffDigest" from diff inspection.',
        );
      }
      const agentQueue =
        deps.getAgentQueue?.() ?? getDefaultWorkspaceWorkflowRuntime()?.agentQueue ?? null;
      if ((await missions.workerState(missionId)) === "running") {
        return {
          ok: false,
          merged: false,
          missionId,
          blockedBy: "worker_running",
          reason: WORKER_RUNNING_REASON,
        };
      }
      await restorePersistedIsolatedWorkers(agentQueue, missions.getIsolatedWorkspace());
      await missions.restorePersistedWorktrees(missionId);
      const liveDiff = await missions.inspectWorktreeDiff(missionId);
      const diffChanged = {
        ok: false,
        merged: false,
        missionId,
        branch: liveDiff.branch,
        baseBranch: liveDiff.baseBranch,
        blockedBy: "diff_changed",
        reason:
          "Worktree contents changed since diff inspection; inspect the updated diff and confirm merge again.",
      };
      if (liveDiff.diffDigest.toLowerCase() !== expectedDiffDigest) return diffChanged;
      const approvalToken = await missions.issueMergeApproval(missionId, {
        channel: "pc_local_console",
        away: false,
        remote: false,
        handsOff: false,
      });
      // The approval looked at the copy once more. It counts only for what the owner saw.
      if (approvalToken.diffDigest !== expectedDiffDigest) return diffChanged;
      return missions.mergeWorktree(missionId, {
        approvalToken,
        channel: "pc_local_console",
        ...(params["mergeInspectedCommit"] === true ? { mergeInspectedCommit: true } : {}),
        ...(params["mergeNotShownInFull"] === true ? { mergeNotShownInFull: true } : {}),
        ...(typeof params["commitMessage"] === "string" && params["commitMessage"].trim()
          ? { commitMessage: params["commitMessage"].trim() }
          : {}),
        ...(typeof params["cleanupAfterMerge"] === "boolean"
          ? { cleanupAfterMerge: params["cleanupAfterMerge"] }
          : {}),
        ...(typeof params["leaseEpoch"] === "number" && Number.isFinite(params["leaseEpoch"])
          ? { leaseEpoch: Math.trunc(params["leaseEpoch"]) }
          : {}),
      });
    },
    "mission.isolatedWorker.cleanup": async (params) => {
      const missions = deps.getMissions();
      if (!missions) throw new Error("MissionControl is not initialized.");
      const missionId =
        typeof params["missionId"] === "string" ? params["missionId"].trim() : "";
      if (!missionId) throw new Error('mission.isolatedWorker.cleanup requires "missionId".');
      const agentQueue =
        deps.getAgentQueue?.() ?? getDefaultWorkspaceWorkflowRuntime()?.agentQueue ?? null;
      await restorePersistedIsolatedWorkers(agentQueue, missions.getIsolatedWorkspace());
      await missions.restorePersistedWorktrees(missionId);
      const reason =
        typeof params["reason"] === "string" && params["reason"].trim()
          ? params["reason"].trim().slice(0, 120)
          : "rpc-cleanup";
      return missions.cleanupWorktree(missionId, { reason });
    },
    "mission.planConsensus.verify": async (params) => {
      ensurePlanConsensusHookRegistered();
      const rawCandidates = Array.isArray(params["candidates"]) ? params["candidates"] : [];
      const candidates: PlanCandidate[] = rawCandidates
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
        .map((c) => ({
          commands: Array.isArray(c["commands"])
            ? c["commands"].filter((cmd): cmd is string => typeof cmd === "string")
            : [],
          ...(Array.isArray(c["targetPaths"])
            ? { targetPaths: c["targetPaths"].filter((p): p is string => typeof p === "string") }
            : {}),
          ...(Array.isArray(c["targetControls"])
            ? {
                targetControls: c["targetControls"].filter(
                  (ctrl): ctrl is string => typeof ctrl === "string",
                ),
              }
            : {}),
        }));
      const minAgreement =
        typeof params["minAgreement"] === "number" && Number.isFinite(params["minAgreement"])
          ? Math.max(0.5, Math.min(1, params["minAgreement"]))
          : 1.0;
      const verdict = await verifyMultiStepPlanConsensus({ candidates, minAgreement });
      return { ok: true, verdict };
    },
    "orchestration.contextDelta.seal": (params) => {
      assertContextDeltaSafety(deps, "seal");
      const keyBase64 = typeof params["keyBase64"] === "string" ? params["keyBase64"].trim() : "";
      const keyBytes = Buffer.from(keyBase64, "base64");
      try {
        if (keyBytes.length !== 32) {
          throw new Error("orchestration.contextDelta.seal requires a 32-byte base64 AES-256 key.");
        }
        const sourceDeviceId =
          typeof params["sourceDeviceId"] === "string" && params["sourceDeviceId"].trim()
            ? params["sourceDeviceId"].trim()
            : "desktop-local";
        const targetDeviceId =
          typeof params["targetDeviceId"] === "string" && params["targetDeviceId"].trim()
            ? params["targetDeviceId"].trim()
            : "";
        if (!targetDeviceId) {
          throw new Error('orchestration.contextDelta.seal requires "targetDeviceId".');
        }
        const summaryBullets = Array.isArray(params["summaryBullets"])
          ? params["summaryBullets"].filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          : [];
        const activeIntentIds = Array.isArray(params["activeIntentIds"])
          ? params["activeIntentIds"].filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          : [];
        const sessionId =
          typeof params["sessionId"] === "string" && params["sessionId"].trim()
            ? params["sessionId"].trim()
            : "default";
        const handle = createSessionStateHandle({
          sessionId,
          deviceId: sourceDeviceId,
          modelId: deps.config.value.brain,
          stateKind: "semantic_summary_only",
          stateFingerprintSource: summaryBullets.join("\n") || sessionId,
          tokenCount:
            typeof params["tokenCount"] === "number" && Number.isFinite(params["tokenCount"])
              ? Math.max(0, Math.trunc(params["tokenCount"]))
              : 0,
          containsTaintedContext: params["tainted"] === true,
        });
        const sealed = sealSemanticContextDelta(
          {
            sourceSessionId: handle.sessionId,
            sourceDeviceId: handle.deviceId,
            targetDeviceId,
            baseStateDigestSha256: handle.stateDigestSha256,
            summaryBullets: summaryBullets.length > 0 ? summaryBullets : ["Session state handoff."],
            activeIntentIds,
            tainted: handle.containsTaintedContext,
          },
          keyBytes,
        );
        return { ok: true, handle, sealed };
      } finally {
        keyBytes.fill(0);
      }
    },
    "orchestration.contextDelta.open": (params) => {
      assertContextDeltaSafety(deps, "open");
      const rawSealed = params["sealed"];
      if (!isPlainObject(rawSealed)) {
        throw new Error('orchestration.contextDelta.open requires a non-null plain object "sealed".');
      }
      const keyBase64 = typeof params["keyBase64"] === "string" ? params["keyBase64"].trim() : "";
      const keyBytes = Buffer.from(keyBase64, "base64");
      try {
        if (keyBytes.length !== 32) {
          throw new Error("orchestration.contextDelta.open requires a 32-byte base64 AES-256 key.");
        }
        const sealed = rawSealed as unknown as EncryptedSemanticContextDelta;
        const expectedTargetDeviceId =
          typeof params["expectedTargetDeviceId"] === "string" &&
          params["expectedTargetDeviceId"].trim()
            ? params["expectedTargetDeviceId"].trim()
            : undefined;
        const payload = openSemanticContextDelta(sealed, keyBytes, {
          ...(expectedTargetDeviceId ? { expectedTargetDeviceId } : {}),
        });
        return { ok: true, payload };
      } finally {
        keyBytes.fill(0);
      }
    },
  };
}
