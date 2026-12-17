import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import {
  CoActHybridRouter,
  verifyPostActionHealth,
  type CoActActionCandidate,
  type CoActExecutionTier,
  type LocalProcessHealthProbe,
  type LoopbackHttpHealthProbe,
  type LoopbackTcpHealthProbe,
  type MutatingOperationKind,
} from "../../core/coactRouter.ts";
import type { ControlList } from "../../core/hands.ts";
import type { MissionInboxActRequest } from "../../core/missionInbox.ts";
import {
  describeCancelOutcome,
  type AnsweredFrom,
  type DurableMission,
} from "../../core/missionPlan.ts";
import { executeRlmPythonRepl } from "../../core/rlmPythonRepl.ts";
import {
  CompiledSkillSchema,
  type ObservedStep,
  type ObservedTrajectory,
} from "../../core/skillCompiler.ts";
import {
  scanSkillForEvomal,
  type PostMissionSkillDistiller,
  type SkillEvolutionAdmissionController,
} from "../../core/skillEvolution.ts";
import { TacticalOfficerController } from "../../core/tacticalOfficer.ts";
import type { PermissionDecision } from "../../shared/ipc.ts";
import {
  MIN_TACTICAL_GSI_TOKEN_LENGTH,
  TACTICAL_GAMES,
  type TacticalGameId,
} from "../../shared/tacticalOfficer.ts";
import {
  DEFAULT_ODR_OUTBOUND_SERVER_ID,
  MAX_APPROVED_ODR_CONNECTORS,
} from "../../shared/windowsAgentPlatform.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";
import type {
  AgencyMissionController,
  AgencyMissionHandlerDeps,
} from "./agencyMissionHandlers.ts";
import { createOrchestrationRpcHandlers } from "./orchestrationRpcHandlers.ts";

export interface AgencyMissionRpcContext {
  deps: AgencyMissionHandlerDeps;
  ensurePlanConsensusHookRegistered: () => void;
  resolveEvolutionController: () => SkillEvolutionAdmissionController | null;
  resolveSkillDistiller: () => PostMissionSkillDistiller | null;
  approveMissionRecoveryProposal: (
    missionId: string,
    proposalId: string,
    by?: AnsweredFrom,
  ) => Promise<{ ok: boolean; reason?: string; mission?: DurableMission }>;
  rejectMissionRecoveryProposal: (
    missionId: string,
    proposalId: string,
    by?: AnsweredFrom,
  ) => Promise<boolean>;
  mcpPendingDrift: AgencyMissionController["mcpPendingDrift"];
  approveMcpDrift: AgencyMissionController["approveMcpDrift"];
  resetMcpPins: AgencyMissionController["resetMcpPins"];
}

export function buildAgencyMissionRpcHandlers(
  ctx: AgencyMissionRpcContext,
): Record<string, DaemonRpcHandler> {
  const {
    deps,
    ensurePlanConsensusHookRegistered,
    resolveEvolutionController,
    resolveSkillDistiller,
    approveMissionRecoveryProposal,
    rejectMissionRecoveryProposal,
    mcpPendingDrift,
    approveMcpDrift,
    resetMcpPins,
  } = ctx;

  ensurePlanConsensusHookRegistered();

  return {
    "mission.list": () => ({
      missions: deps.getBoard()?.list() ?? [],
      pendingApprovals: deps.getApprovalDesk()?.allCards() ?? [],
      activeMissions: deps.getMissions()?.running ?? 0,
    }),
    "mission.action": async (params) => {
      const id = typeof params["id"] === "string" ? params["id"].trim() : "";
      const action = typeof params["action"] === "string" ? params["action"].trim() : "";
      if (!id) return { ok: false, message: "Invalid mission ID." };
      const board = deps.getBoard();
      if (!board) return { ok: false, message: "Mission board not initialized." };
      const ipcServer = deps.getIpcServer();
      switch (action) {
        case "approve": {
          const desk = deps.getApprovalDesk();
          const card = desk?.allCards().find((c) => c.missionId === id);
          if (!desk || !card) {
            return { ok: false, message: "No open approval question for this mission." };
          }
          const ok = desk.answerFromPc(card.id, true);
          ipcServer?.broadcastEvent("approval:answered", {
            id: card.id,
            missionId: id,
            allowed: true,
          });
          ipcServer?.broadcastEvent("presence:changed", {});
          return {
            ok,
            message: ok
              ? "Approved step from Mission Control."
              : "Approval card was already answered.",
          };
        }
        case "pause": {
          const ok = await board.pause(id);
          ipcServer?.broadcastEvent("mission:changed", { id, action });
          ipcServer?.broadcastEvent("presence:changed", {});
          return { ok, message: ok ? "Mission paused at checkpoint." : "Mission cannot be paused." };
        }
        case "resume": {
          const ok = await board.resume(id);
          ipcServer?.broadcastEvent("mission:changed", { id, action });
          ipcServer?.broadcastEvent("presence:changed", {});
          return { ok, message: ok ? "Mission resumed." : "Mission is not blocked/paused." };
        }
        case "cancel": {
          const outcome = await board.cancel(id, { from: "pc" });
          ipcServer?.broadcastEvent("mission:changed", { id, action });
          ipcServer?.broadcastEvent("presence:changed", {});
          return { ok: outcome === "cancelled", message: describeCancelOutcome(outcome) };
        }
        case "rollback": {
          const ok = await board.rollback(id);
          ipcServer?.broadcastEvent("mission:changed", { id, action });
          ipcServer?.broadcastEvent("presence:changed", {});
          return { ok, message: ok ? "Rolled back to checkpoint." : "Nothing to roll back." };
        }
        default:
          return { ok: false, message: `Unknown mission action "${action}".` };
      }
    },
    "mission.approveRecoveryProposal": async (params) => {
      const missionId = typeof params["missionId"] === "string" ? params["missionId"].trim() : "";
      const proposalId =
        typeof params["proposalId"] === "string" ? params["proposalId"].trim() : "";
      if (!missionId || !proposalId) {
        return { ok: false, reason: 'Requires "missionId" and "proposalId".' };
      }
      const board = deps.getBoard();
      if (!board) return { ok: false, reason: "Mission board not initialized." };
      const rawBy = params["by"];
      const by: AnsweredFrom =
        rawBy &&
        typeof rawBy === "object" &&
        (rawBy as Record<string, unknown>)["from"] === "device" &&
        typeof (rawBy as Record<string, unknown>)["name"] === "string"
          ? {
              from: "device",
              name: String((rawBy as Record<string, unknown>)["name"]).slice(0, 60),
            }
          : { from: "pc" };
      return approveMissionRecoveryProposal(missionId, proposalId, by);
    },
    "mission.rejectRecoveryProposal": async (params) => {
      const missionId = typeof params["missionId"] === "string" ? params["missionId"].trim() : "";
      const proposalId =
        typeof params["proposalId"] === "string" ? params["proposalId"].trim() : "";
      if (!missionId || !proposalId) {
        return { ok: false, reason: 'Requires "missionId" and "proposalId".' };
      }
      const rawBy = params["by"];
      const by: AnsweredFrom =
        rawBy &&
        typeof rawBy === "object" &&
        (rawBy as Record<string, unknown>)["from"] === "device" &&
        typeof (rawBy as Record<string, unknown>)["name"] === "string"
          ? {
              from: "device",
              name: String((rawBy as Record<string, unknown>)["name"]).slice(0, 60),
            }
          : { from: "pc" };
      const rejected = await rejectMissionRecoveryProposal(missionId, proposalId, by);
      return { ok: rejected };
    },
    "mission.inbox.get": (params) => {
      const taskId = typeof params["taskId"] === "string" ? params["taskId"] : undefined;
      const missionInbox = deps.getMissionInbox();
      return {
        ok: true,
        inbox: missionInbox?.snapshot() ?? null,
        whereWereWe: missionInbox?.whereWereWe(taskId) ?? null,
      };
    },
    "mission.inbox.act": async (params) => {
      const missionInbox = deps.getMissionInbox();
      if (!missionInbox) throw new Error("Mission Inbox is not initialized.");
      const action = String(params["action"] ?? "");
      if (
        action !== "where_were_we" &&
        action !== "stop" &&
        action !== "undo" &&
        action !== "decide"
      ) {
        throw new Error(
          'mission.inbox.act requires action "where_were_we", "stop", "undo", or "decide".',
        );
      }
      const req: MissionInboxActRequest = {
        action,
        ...(typeof params["taskId"] === "string" ? { taskId: params["taskId"] } : {}),
        ...(typeof params["decisionId"] === "string" ? { decisionId: params["decisionId"] } : {}),
        ...(typeof params["allow"] === "boolean" ? { allow: params["allow"] } : {}),
        ...(typeof params["option"] === "string" ? { option: params["option"] } : {}),
      };
      const asked = params["source"];
      const source = asked === "voice" || asked === "desktop" ? asked : "cli";
      return missionInbox.act(req, { source });
    },
    "mission.rlm.exec": async (params) => {
      if (deps.config.value.handsOff) {
        throw new Error('Refused mission.rlm.exec: "Hands off the controls" is enabled.');
      }
      const missionSafety = deps.getMissions()?.getEffectiveSafetyState();
      if (missionSafety?.handsOff) {
        throw new Error('Refused mission.rlm.exec: "Hands off the controls" is enabled.');
      }
      if (missionSafety?.locked) {
        throw new Error("Refused mission.rlm.exec: vault is locked.");
      }
      const code = typeof params["code"] === "string" ? params["code"] : "";
      if (!code.trim()) {
        throw new Error('mission.rlm.exec requires non-empty "code".');
      }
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
            // Non-existent dir fails in mount validation.
          }
        }
        if (escapes) {
          throw new Error(
            `Refused mission.rlm.exec workspaceDir "${requestedRaw}": must stay inside daemon workspace.`,
          );
        }
        workspaceDir = requested;
      }
      const files = Array.isArray(params["files"])
        ? params["files"].filter((f): f is string => typeof f === "string" && f.trim().length > 0)
        : [];
      return executeRlmPythonRepl({
        code,
        files,
        workspaceDir,
        policyContext: {
          workspace: workspaceDir,
          home: deps.getHomeDir() || homedir(),
          privateDirs: deps.getPrivateDirs(),
          handsOff: deps.config.value.handsOff,
          sequenceGuard: deps.sequenceGuard,
        },
        handsOff: deps.config.value.handsOff,
        // Never allow RPC callers on Linux to downgrade out of OS kernel bubblewrap confinement.
        useBubblewrap: process.platform === "linux",
        requireBubblewrap: process.platform === "linux",
        ...(typeof params["timeoutMs"] === "number" && Number.isFinite(params["timeoutMs"])
          ? { timeoutMs: Math.trunc(params["timeoutMs"]) }
          : {}),
        ...(typeof params["memoryMb"] === "number" && Number.isFinite(params["memoryMb"])
          ? { memoryMb: Math.trunc(params["memoryMb"]) }
          : {}),
        ...(typeof params["maxOutputChars"] === "number" &&
        Number.isFinite(params["maxOutputChars"])
          ? { maxOutputChars: Math.trunc(params["maxOutputChars"]) }
          : {}),
      });
    },
    "mission.coact.route": async (params) => {
      const intent = typeof params["intent"] === "string" ? params["intent"].trim() : "";
      if (!intent) {
        throw new Error('mission.coact.route requires non-empty "intent".');
      }
      const router = deps.getSemanticBridgeStack()?.coact ?? new CoActHybridRouter();
      const isControlList = (val: unknown): val is ControlList => {
        if (!val || typeof val !== "object" || Array.isArray(val)) return false;
        const obj = val as Record<string, unknown>;
        return (
          typeof obj["window"] === "string" &&
          Array.isArray(obj["controls"]) &&
          Array.isArray(obj["text"])
        );
      };
      const rawSafety =
        params["safety"] && typeof params["safety"] === "object" && !Array.isArray(params["safety"])
          ? (params["safety"] as Record<string, unknown>)
          : {};
      const rawWindow =
        params["window"] && typeof params["window"] === "object" && !Array.isArray(params["window"])
          ? (params["window"] as Record<string, unknown>)
          : null;
      const parsedWindow =
        rawWindow &&
        typeof rawWindow["x"] === "number" &&
        typeof rawWindow["y"] === "number" &&
        typeof rawWindow["width"] === "number" &&
        typeof rawWindow["height"] === "number"
          ? {
              x: rawWindow["x"],
              y: rawWindow["y"],
              width: rawWindow["width"],
              height: rawWindow["height"],
              ...(typeof rawWindow["clientX"] === "number"
                ? { clientX: rawWindow["clientX"] }
                : {}),
              ...(typeof rawWindow["clientY"] === "number"
                ? { clientY: rawWindow["clientY"] }
                : {}),
            }
          : undefined;
      const rawBbon =
        params["bbon"] && typeof params["bbon"] === "object" && !Array.isArray(params["bbon"])
          ? (params["bbon"] as Record<string, unknown>)
          : null;
      const bbonCandidates: CoActActionCandidate[] =
        rawBbon && Array.isArray(rawBbon["candidates"])
          ? rawBbon["candidates"]
              .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
              .map((c) => {
                const coord =
                  c["coordinate"] && typeof c["coordinate"] === "object"
                    ? (c["coordinate"] as Record<string, unknown>)
                    : null;
                return {
                  tier: String(c["tier"] ?? "") as CoActExecutionTier,
                  action: typeof c["action"] === "string" ? c["action"] : "",
                  target: typeof c["target"] === "string" ? c["target"] : "",
                  ...(coord && typeof coord["x"] === "number" && typeof coord["y"] === "number"
                    ? { coordinate: { x: coord["x"], y: coord["y"] } }
                    : {}),
                  ...(typeof c["confidence"] === "number" ? { confidence: c["confidence"] } : {}),
                };
              })
          : [];
      return router.routeAndExecute({
        intent,
        ...(typeof params["targetDescription"] === "string"
          ? { targetDescription: params["targetDescription"] }
          : {}),
        ...(typeof params["action"] === "string"
          ? {
              action: params["action"] as
                | "inspect"
                | "press"
                | "click"
                | "fill"
                | "type"
                | "key"
                | "scroll"
                | "code",
            }
          : {}),
        safety: {
          handsOff:
            deps.config.value.handsOff ||
            Boolean(deps.getMissions()?.getEffectiveSafetyState().handsOff) ||
            rawSafety["handsOff"] === true,
          locked:
            Boolean(deps.getMissions()?.getEffectiveSafetyState().locked) ||
            rawSafety["locked"] === true,
          antiCheatLocked:
            Boolean(deps.getAntiCheatGuard()?.isVirtualHidLocked()) ||
            rawSafety["antiCheatLocked"] === true,
          ...(typeof rawSafety["windowTitle"] === "string"
            ? { windowTitle: rawSafety["windowTitle"] }
            : {}),
          ...(typeof rawSafety["windowApp"] === "string"
            ? { windowApp: rawSafety["windowApp"] }
            : {}),
        },
        codeActionAvailable: params["codeActionAvailable"] === true,
        semanticApiAvailable: params["semanticApiAvailable"] === true,
        visualGroundingAvailable: params["visualGroundingAvailable"] === true,
        supportsSemanticPress: params["supportsSemanticPress"] === true,
        requiresVisualCanvas: params["requiresVisualCanvas"] === true,
        wayland: params["wayland"] === true,
        ...(isControlList(params["a11yList"]) ? { a11yList: params["a11yList"] } : {}),
        ...(parsedWindow ? { window: parsedWindow } : {}),
        ...(typeof params["scaleFactor"] === "number" && Number.isFinite(params["scaleFactor"])
          ? { scaleFactor: params["scaleFactor"] }
          : {}),
        ...(rawBbon
          ? {
              bbon: {
                candidates: bbonCandidates,
                ...(typeof rawBbon["minConsensusRatio"] === "number"
                  ? { minConsensusRatio: rawBbon["minConsensusRatio"] }
                  : {}),
                ...(typeof rawBbon["coordinateTolerancePx"] === "number"
                  ? { coordinateTolerancePx: rawBbon["coordinateTolerancePx"] }
                  : {}),
              },
            }
          : {}),
      });
    },
    "mission.health.verify": async (params) => {
      const VALID_OPS = new Set<MutatingOperationKind>([
        "cleanup",
        "cache_purge",
        "package_remove",
        "config_edit",
        "deploy",
        "file_mutation",
        "gui_action",
      ]);
      const rawOp = typeof params["operationKind"] === "string" ? params["operationKind"].trim() : "";
      const operationKind: MutatingOperationKind = VALID_OPS.has(rawOp as MutatingOperationKind)
        ? (rawOp as MutatingOperationKind)
        : "file_mutation";
      const httpProbes: LoopbackHttpHealthProbe[] = Array.isArray(params["httpProbes"])
        ? params["httpProbes"]
            .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
            .map((p) => ({
              name: typeof p["name"] === "string" ? p["name"] : "http-probe",
              url: typeof p["url"] === "string" ? p["url"] : "",
              ...(typeof p["expectedStatusMin"] === "number"
                ? { expectedStatusMin: p["expectedStatusMin"] }
                : {}),
              ...(typeof p["expectedStatusMax"] === "number"
                ? { expectedStatusMax: p["expectedStatusMax"] }
                : {}),
              ...(typeof p["expectBodyContains"] === "string"
                ? { expectBodyContains: p["expectBodyContains"] }
                : {}),
              ...(typeof p["timeoutMs"] === "number" ? { timeoutMs: p["timeoutMs"] } : {}),
            }))
        : [];
      const tcpProbes: LoopbackTcpHealthProbe[] = Array.isArray(params["tcpProbes"])
        ? params["tcpProbes"]
            .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
            .map((p) => ({
              name: typeof p["name"] === "string" ? p["name"] : "tcp-probe",
              ...(typeof p["host"] === "string"
                ? { host: p["host"] as "127.0.0.1" | "::1" | "localhost" }
                : {}),
              port: typeof p["port"] === "number" ? Math.trunc(p["port"]) : 0,
              ...(typeof p["timeoutMs"] === "number" ? { timeoutMs: p["timeoutMs"] } : {}),
            }))
        : [];
      const processProbes: LocalProcessHealthProbe[] = Array.isArray(params["processProbes"])
        ? params["processProbes"]
            .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
            .map((p) => ({
              name: typeof p["name"] === "string" ? p["name"] : "process-probe",
              pid: typeof p["pid"] === "number" ? Math.trunc(p["pid"]) : -1,
            }))
        : [];
      const isControlList = (val: unknown): val is ControlList => {
        if (!val || typeof val !== "object" || Array.isArray(val)) return false;
        const obj = val as Record<string, unknown>;
        return (
          typeof obj["window"] === "string" &&
          Array.isArray(obj["controls"]) &&
          Array.isArray(obj["text"])
        );
      };
      return verifyPostActionHealth({
        operationKind,
        ...(typeof params["operationSummary"] === "string"
          ? { operationSummary: params["operationSummary"] }
          : {}),
        httpProbes,
        tcpProbes,
        processProbes,
        ...(isControlList(params["a11yBefore"]) ? { a11yBefore: params["a11yBefore"] } : {}),
        ...(isControlList(params["a11yAfter"]) ? { a11yAfter: params["a11yAfter"] } : {}),
        ...(typeof params["expectA11yText"] === "string"
          ? { expectA11yText: params["expectA11yText"] }
          : {}),
      });
    },
    ...createOrchestrationRpcHandlers(deps, ensurePlanConsensusHookRegistered),
    "approval.pending": () => ({
      cards: deps.getApprovalDesk()?.allCards() ?? [],
    }),
    "approval.answer": (params) => {
      const desk = deps.getApprovalDesk();
      if (!desk) return { ok: false, message: "Approval desk not initialized." };
      const allowed = params["allowed"] === true;
      const explicitId = typeof params["id"] === "string" ? params["id"].trim() : "";
      const missionId = typeof params["missionId"] === "string" ? params["missionId"].trim() : "";
      const card = explicitId
        ? desk.allCards().find((c) => c.id === explicitId)
        : missionId
          ? desk.allCards().find((c) => c.missionId === missionId)
          : undefined;
      if (!card) {
        return { ok: false, message: "No matching open approval card." };
      }
      const ok = desk.answerFromPc(card.id, allowed);
      const ipcServer = deps.getIpcServer();
      ipcServer?.broadcastEvent("approval:answered", {
        id: card.id,
        missionId: card.missionId,
        allowed,
      });
      ipcServer?.broadcastEvent("presence:changed", {});
      return { ok, id: card.id, missionId: card.missionId };
    },
    "coach.action": async (params) => {
      const action = params["action"];
      const coach = deps.getGuidedCoach();
      if (!coach) return { ok: false };
      if (action === "prev") await coach.prevStep();
      else if (action === "next") await coach.nextStep();
      else if (action === "stop") await coach.stop();
      else throw new Error('coach.action requires "prev" | "next" | "stop".');
      return { ok: true };
    },
    "permission.answer": (params) => {
      const id = typeof params["id"] === "string" ? params["id"].trim() : "";
      const decision = params["decision"];
      const valid: readonly unknown[] = ["allow", "allow-session", "deny"];
      if (!id || !valid.includes(decision)) {
        throw new Error(
          'permission.answer requires "id" and decision ("allow"|"allow-session"|"deny").',
        );
      }
      deps.getBrain()?.answerPermission(id, decision as PermissionDecision);
      return { ok: true };
    },
    "mcp.drift.list": (params) => mcpPendingDrift({ refresh: params["refresh"] === true }),
    "mcp.drift.approve": (params) =>
      approveMcpDrift(
        typeof params["serverId"] === "string" ? params["serverId"] : "",
        typeof params["fingerprint"] === "string" ? params["fingerprint"] : "",
      ),
    "mcp.pins.reset": () => resetMcpPins(),
    "skill.evolution.status": () => {
      const controller = resolveEvolutionController();
      const distiller = resolveSkillDistiller();
      return {
        ok: true,
        enabled: deps.config.value.tier10.skillCompiler,
        controller: controller?.status() ?? null,
        generations: controller?.listGenerations() ?? [],
        bufferedTasks: distiller?.bufferedTaskCounts() ?? {},
      };
    },
    "skill.evolution.scan": (params) => {
      const store = deps.getCompiledSkills?.() ?? null;
      const skillId = typeof params["skillId"] === "string" ? params["skillId"].trim() : "";
      const rawSkill =
        skillId && store
          ? store.get(skillId)
          : params["skill"] !== undefined
            ? CompiledSkillSchema.parse(params["skill"])
            : undefined;
      if (!rawSkill) {
        throw new Error(
          skillId
            ? `Unknown compiled skill "${skillId}".`
            : 'skill.evolution.scan requires "skillId" or "skill".',
        );
      }
      const rawSourceCode =
        typeof params["rawSourceCode"] === "string" ? params["rawSourceCode"] : undefined;
      const sourceOrigin =
        params["sourceOrigin"] === "local_verified_trajectory" ||
        params["sourceOrigin"] === "external_import" ||
        params["sourceOrigin"] === "web_scraped" ||
        params["sourceOrigin"] === "third_party_raw"
          ? params["sourceOrigin"]
          : undefined;
      return scanSkillForEvomal(rawSkill, {
        ...(rawSourceCode ? { rawSourceCode } : {}),
        ...(sourceOrigin ? { sourceOrigin } : {}),
        context: {
          readOutsideText: deps.getBrain()?.hasReadOutsideText() === true,
        },
      });
    },
    "skill.evolution.observe": async (params) => {
      const distiller = resolveSkillDistiller();
      if (!distiller) {
        throw new Error("Compiled skill distiller is not initialized in this daemon.");
      }
      const taskKey = typeof params["taskKey"] === "string" ? params["taskKey"].trim() : "";
      const title = typeof params["title"] === "string" ? params["title"].trim() : taskKey;
      const rawSteps = Array.isArray(params["steps"]) ? params["steps"] : [];
      if (!taskKey || rawSteps.length === 0) {
        throw new Error('skill.evolution.observe requires "taskKey" and non-empty "steps".');
      }
      const steps: ObservedStep[] = rawSteps
        .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
        .map((item) => ({
          tool: typeof item["tool"] === "string" ? item["tool"] : "",
          args:
            typeof item["args"] === "object" && item["args"] !== null && !Array.isArray(item["args"])
              ? (item["args"] as Record<string, string | number | boolean>)
              : {},
          ok: item["ok"] === true,
          grantedCapabilities: Array.isArray(item["grantedCapabilities"])
            ? item["grantedCapabilities"].filter((c): c is string => typeof c === "string")
            : [],
          ...(typeof item["outputSample"] === "string"
            ? { outputSample: item["outputSample"].slice(0, 240) }
            : {}),
        }));
      const trajectory: ObservedTrajectory = {
        taskKey,
        title: title || taskKey,
        steps,
        at: new Date().toISOString(),
        readOutsideText:
          params["readOutsideText"] === true || deps.getBrain()?.hasReadOutsideText() === true,
        ownerConfirmed: params["ownerConfirmed"] === true,
        provenanceClass:
          params["provenanceClass"] === "outside_tainted" ||
          params["provenanceClass"] === "imported" ||
          params["provenanceClass"] === "agent_inferred" ||
          params["provenanceClass"] === "owner_direct"
            ? params["provenanceClass"]
            : "owner_direct",
      };
      return distiller.observeTrajectory(trajectory, {
        readOutsideText: trajectory.readOutsideText === true,
        ownerConfirmed: trajectory.ownerConfirmed === true,
        provenanceClass: trajectory.provenanceClass,
      });
    },
    "skill.evolution.rollback": async (params) => {
      const controller = resolveEvolutionController();
      if (!controller) {
        throw new Error("Skill evolution admission controller is not initialized.");
      }
      const skillId = typeof params["skillId"] === "string" ? params["skillId"].trim() : "";
      if (!skillId) throw new Error('skill.evolution.rollback requires "skillId".');
      const targetGen =
        typeof params["targetGeneration"] === "number" && Number.isInteger(params["targetGeneration"])
          ? params["targetGeneration"]
          : undefined;
      return controller.rollback(skillId, targetGen);
    },
    "tactical.status": () => deps.getTacticalOfficerStatus(),
    "tactical.configure": async (params) => {
      const cur = deps.config.value.tacticalOfficer;
      const ed =
        typeof params["eliteDangerous"] === "object" && params["eliteDangerous"] !== null
          ? (params["eliteDangerous"] as Record<string, unknown>)
          : null;
      const gsi =
        typeof params["valveGsi"] === "object" && params["valveGsi"] !== null
          ? (params["valveGsi"] as Record<string, unknown>)
          : null;
      const sim =
        typeof params["simRacing"] === "object" && params["simRacing"] !== null
          ? (params["simRacing"] as Record<string, unknown>)
          : null;

      const nextGsiEnabled =
        typeof gsi?.["enabled"] === "boolean" ? gsi["enabled"] : cur.valveGsi.enabled;
      const nextToken = cur.valveGsi.authToken;
      if (nextGsiEnabled && nextToken.trim().length < MIN_TACTICAL_GSI_TOKEN_LENGTH) {
        throw new Error(
          `Generate a Valve GSI auth token (${MIN_TACTICAL_GSI_TOKEN_LENGTH}+ chars) before enabling the Valve GSI listener.`,
        );
      }

      const nextCfg = {
        enabled: typeof params["enabled"] === "boolean" ? params["enabled"] : cur.enabled,
        eliteDangerous: {
          enabled:
            typeof ed?.["enabled"] === "boolean" ? ed["enabled"] : cur.eliteDangerous.enabled,
          journalDir:
            typeof ed?.["journalDir"] === "string"
              ? ed["journalDir"].trim().slice(0, 400)
              : cur.eliteDangerous.journalDir,
          pollMs:
            typeof ed?.["pollMs"] === "number" && Number.isFinite(ed["pollMs"])
              ? Math.max(200, Math.min(10_000, Math.trunc(ed["pollMs"])))
              : cur.eliteDangerous.pollMs,
        },
        valveGsi: {
          enabled: nextGsiEnabled,
          port:
            typeof gsi?.["port"] === "number" && Number.isFinite(gsi["port"])
              ? Math.max(1024, Math.min(65535, Math.trunc(gsi["port"])))
              : cur.valveGsi.port,
          authToken: nextToken,
        },
        simRacing: {
          enabled: typeof sim?.["enabled"] === "boolean" ? sim["enabled"] : cur.simRacing.enabled,
          port:
            typeof sim?.["port"] === "number" && Number.isFinite(sim["port"])
              ? Math.max(1024, Math.min(65535, Math.trunc(sim["port"])))
              : cur.simRacing.port,
          format:
            sim?.["format"] === "auto" ||
            sim?.["format"] === "forza" ||
            sim?.["format"] === "f1" ||
            sim?.["format"] === "json"
              ? sim["format"]
              : cur.simRacing.format,
        },
        calloutCooldownSeconds:
          typeof params["calloutCooldownSeconds"] === "number" &&
          Number.isFinite(params["calloutCooldownSeconds"])
            ? Math.max(3, Math.min(120, Math.trunc(params["calloutCooldownSeconds"])))
            : cur.calloutCooldownSeconds,
        maxCalloutsPerFiveMinutes:
          typeof params["maxCalloutsPerFiveMinutes"] === "number" &&
          Number.isFinite(params["maxCalloutsPerFiveMinutes"])
            ? Math.max(1, Math.min(30, Math.trunc(params["maxCalloutsPerFiveMinutes"])))
            : cur.maxCalloutsPerFiveMinutes,
      };
      await deps.config.update({ tacticalOfficer: nextCfg });
      return deps.syncTacticalOfficerFromConfig();
    },
    "tactical.generateGsiToken": async () => {
      const token = TacticalOfficerController.generateGsiAuthToken();
      const cur = deps.config.value.tacticalOfficer;
      await deps.config.update({
        tacticalOfficer: {
          ...cur,
          valveGsi: { ...cur.valveGsi, authToken: token },
        },
      });
      const status = await deps.syncTacticalOfficerFromConfig();
      return { ok: true, token, status };
    },
    "tactical.clearGsiToken": async () => {
      const cur = deps.config.value.tacticalOfficer;
      await deps.config.update({
        tacticalOfficer: {
          ...cur,
          valveGsi: { ...cur.valveGsi, enabled: false, authToken: "" },
        },
      });
      const status = await deps.syncTacticalOfficerFromConfig();
      return { ok: true, status };
    },
    "tactical.generateGsiConfig": (params) => {
      const game = params["game"] === "dota2" ? "dota2" : "cs2";
      const includeSavedToken = params["includeSavedToken"] === true;
      const tacticalOfficer = deps.getTacticalOfficer();
      if (!tacticalOfficer) {
        throw new Error("Tactical Officer is not initialized.");
      }
      return tacticalOfficer.generateGsiConfig(game, { includeSavedToken });
    },
    "tactical.ingestSnapshot": (params) => {
      const rawGame =
        typeof params["game"] === "string" ? params["game"].trim().toLowerCase() : "";
      if (!(TACTICAL_GAMES as readonly string[]).includes(rawGame)) {
        return { ok: false, reason: `Unknown tactical game "${rawGame}".` };
      }
      const tacticalOfficer = deps.getTacticalOfficer();
      if (!tacticalOfficer) {
        return { ok: false, reason: "Tactical Officer is not initialized." };
      }
      return tacticalOfficer.ingestGameSnapshot(rawGame as TacticalGameId, params["payload"]);
    },
    "windowsAgent.status": () => deps.getWindowsAgentPlatformStatus(),
    "windowsAgent.probe": async () => {
      const wap = deps.getWindowsAgentPlatform();
      if (!wap) {
        return deps.getWindowsAgentPlatformStatus();
      }
      return wap.probe();
    },
    "windowsAgent.configure": async (params) => {
      const cur = deps.config.value.windowsAgentPlatform;
      const rawServerId =
        typeof params["outboundServerId"] === "string"
          ? params["outboundServerId"].trim().toLowerCase()
          : cur.outboundServerId;
      if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(rawServerId)) {
        throw new Error(
          `Invalid outboundServerId "${rawServerId}": must be 2–64 lowercase letters, digits, '.', '-', or '_'.`,
        );
      }
      const approvedConnectorIds = Array.isArray(params["approvedConnectorIds"])
        ? [
            ...new Set(
              params["approvedConnectorIds"]
                .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
                .map((id) => id.trim().toLowerCase().slice(0, 120)),
            ),
          ].slice(0, MAX_APPROVED_ODR_CONNECTORS)
        : cur.approvedConnectorIds;

      const nextCfg = {
        enabled: typeof params["enabled"] === "boolean" ? params["enabled"] : cur.enabled,
        registerOutboundMcp:
          typeof params["registerOutboundMcp"] === "boolean"
            ? params["registerOutboundMcp"]
            : cur.registerOutboundMcp,
        outboundServerId: rawServerId || DEFAULT_ODR_OUTBOUND_SERVER_ID,
        useBuiltinConnectors:
          typeof params["useBuiltinConnectors"] === "boolean"
            ? params["useBuiltinConnectors"]
            : cur.useBuiltinConnectors,
        approvedConnectorIds,
        preferStructuredRoute:
          typeof params["preferStructuredRoute"] === "boolean"
            ? params["preferStructuredRoute"]
            : cur.preferStructuredRoute,
        agentWorkspaceOptIn:
          typeof params["agentWorkspaceOptIn"] === "boolean"
            ? params["agentWorkspaceOptIn"]
            : cur.agentWorkspaceOptIn,
        fallbackConstrainedWorkspace:
          typeof params["fallbackConstrainedWorkspace"] === "boolean"
            ? params["fallbackConstrainedWorkspace"]
            : cur.fallbackConstrainedWorkspace,
      };
      await deps.config.update({ windowsAgentPlatform: nextCfg });
      return deps.syncWindowsAgentPlatformFromConfig();
    },
    "windowsAgent.discoverConnectors": async () => {
      const wap = deps.getWindowsAgentPlatform();
      if (!wap) {
        return deps.getWindowsAgentPlatformStatus();
      }
      return wap.discoverConnectors();
    },
    "windowsAgent.setConnectorApproval": async (params) => {
      const rawId =
        typeof params["connectorId"] === "string" ? params["connectorId"].trim().toLowerCase() : "";
      if (!rawId || rawId.length > 120) {
        throw new Error("Invalid connectorId.");
      }
      const approved = params["approved"] === true;
      const cur = deps.config.value.windowsAgentPlatform;
      const nextSet = new Set(cur.approvedConnectorIds.map((id) => id.trim().toLowerCase()));
      if (approved) {
        if (nextSet.size >= MAX_APPROVED_ODR_CONNECTORS && !nextSet.has(rawId)) {
          throw new Error(
            `At most ${MAX_APPROVED_ODR_CONNECTORS} Windows ODR connectors may be approved.`,
          );
        }
        nextSet.add(rawId);
      } else {
        nextSet.delete(rawId);
      }
      await deps.config.update({
        windowsAgentPlatform: {
          ...cur,
          approvedConnectorIds: [...nextSet],
        },
      });
      return deps.syncWindowsAgentPlatformFromConfig();
    },
    "windowsAgent.previewManifest": () => {
      const wap = deps.getWindowsAgentPlatform();
      if (!wap) {
        throw new Error("Windows Agent Platform controller is not initialized.");
      }
      return wap.previewManifest();
    },
    "windowsAgent.registerOutbound": async (params) => {
      const wap = deps.getWindowsAgentPlatform();
      if (!wap) {
        throw new Error("Windows Agent Platform controller is not initialized.");
      }
      const manifestPath =
        typeof params["manifestPath"] === "string" && params["manifestPath"].trim()
          ? params["manifestPath"].trim()
          : undefined;
      return wap.registerOutbound(manifestPath);
    },
    "windowsAgent.unregisterOutbound": async () => {
      const wap = deps.getWindowsAgentPlatform();
      if (!wap) {
        throw new Error("Windows Agent Platform controller is not initialized.");
      }
      return wap.unregisterOutbound();
    },
    "windowsAgent.verifyOutbound": async () => {
      const wap = deps.getWindowsAgentPlatform();
      if (!wap) {
        throw new Error("Windows Agent Platform controller is not initialized.");
      }
      return wap.verifyOutbound();
    },
  };
}
