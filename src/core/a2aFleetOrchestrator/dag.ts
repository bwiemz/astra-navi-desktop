import type {
  A2aFleetMissionView,
  A2aFleetNodeView,
  A2aFleetStepView,
  FleetCardVerificationStatus,
  MissionDagNodeInput,
} from "../../shared/v64A2aFleetIpc.ts";
import type { FourDeviceLeaseLedger } from "../continuity.ts";
import { verifySignedAaifAgentCardImpl } from "./cards.ts";
import { NODE_ID_RE } from "./constants.ts";
import type { InternalEnrolledNode, InternalMissionState } from "./types.ts";

/** Validates that a Mission DAG is non-empty, acyclic, and references valid step IDs. */
export function validateMissionDagTopology(
  nodes: readonly MissionDagNodeInput[],
): { ok: true } | { ok: false; reason: string } {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return { ok: false, reason: "Mission DAG requires at least one step node." };
  }
  if (nodes.length > 32) {
    return { ok: false, reason: "Mission DAG supports at most 32 steps per mission." };
  }
  const byId = new Map<string, MissionDagNodeInput>();
  for (const node of nodes) {
    const id = node.id?.trim();
    if (!id || !NODE_ID_RE.test(id)) {
      return { ok: false, reason: `Invalid Mission DAG step id "${String(node.id)}".` };
    }
    if (byId.has(id)) {
      return { ok: false, reason: `Duplicate Mission DAG step id "${id}".` };
    }
    byId.set(id, node);
  }
  for (const node of nodes) {
    for (const dep of node.dependsOn ?? []) {
      if (!byId.has(dep)) {
        return {
          ok: false,
          reason: `Step "${node.id}" depends on unknown step "${dep}".`,
        };
      }
      if (dep === node.id) {
        return { ok: false, reason: `Step "${node.id}" cannot depend on itself.` };
      }
    }
  }
  // Kahn's topological cycle detection
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node.id, (node.dependsOn ?? []).length);
    for (const dep of node.dependsOn ?? []) {
      const list = dependents.get(dep) ?? [];
      list.push(node.id);
      dependents.set(dep, list);
    }
  }
  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) continue;
    visited += 1;
    for (const next of dependents.get(current) ?? []) {
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }
  if (visited !== nodes.length) {
    return { ok: false, reason: "Mission DAG contains a dependency cycle." };
  }
  return { ok: true };
}

export function buildNodeView(entry: InternalEnrolledNode, nowMs: number): A2aFleetNodeView {
  let status: FleetCardVerificationStatus = entry.revoked ? "revoked" : entry.cardStatus;
  let cardError = entry.cardError;
  if (!entry.revoked && status === "verified") {
    const check = verifySignedAaifAgentCardImpl(entry.card, {
      expectedCertSha256: entry.card.pinnedCertSha256,
      nowMs,
    });
    if (!check.ok) {
      status = check.status;
      cardError = check.reason;
    }
  }
  return {
    nodeId: entry.card.nodeId,
    displayName: entry.card.displayName,
    endpoint: entry.card.endpoint,
    pinnedCertSha256: entry.card.pinnedCertSha256,
    cardStatus: status,
    cardVerified: !entry.revoked && status === "verified",
    ...(cardError ? { cardError } : {}),
    issuedAt: entry.card.issuedAt,
    expiresAt: entry.card.expiresAt,
    vramTotalMb: entry.card.vramTotalMb,
    vramFreeMb: entry.card.vramFreeMb,
    ...(entry.card.gpuModel ? { gpuModel: entry.card.gpuModel } : {}),
    skills: entry.card.capabilities,
    mcpTools: entry.card.mcpTools,
    enrolledAt: entry.enrolledAt,
    ...(entry.lastSeenAt ? { lastSeenAt: entry.lastSeenAt } : {}),
    revoked: entry.revoked,
  };
}

export function buildMissionView(mission: InternalMissionState): A2aFleetMissionView {
  const steps: A2aFleetStepView[] = [];
  let completedSteps = 0;
  let totalVramPeakMb = 0;
  let totalCostUsd = 0;
  for (const id of mission.stepOrder) {
    const st = mission.steps.get(id);
    if (!st) continue;
    if (st.status === "completed") completedSteps += 1;
    if (typeof st.vramUsedMb === "number" && st.vramUsedMb > totalVramPeakMb) {
      totalVramPeakMb = st.vramUsedMb;
    }
    if (typeof st.costUsd === "number") {
      totalCostUsd += st.costUsd;
    }
    steps.push({
      id: st.input.id,
      title: st.input.title,
      targetNodeId: st.input.targetNodeId,
      skill: st.input.skill,
      dependsOn: st.dependsOn,
      accessClass: st.input.accessClass,
      status: st.status,
      requiresOwnerApproval: st.requiresOwnerApproval,
      ...(st.approvalId ? { approvalId: st.approvalId } : {}),
      ...(st.approvedBy ? { approvedBy: st.approvedBy } : {}),
      ...(st.approvalTokenId ? { approvalTokenId: st.approvalTokenId } : {}),
      ...(st.startedAtMs !== undefined ? { startedAtMs: st.startedAtMs } : {}),
      ...(st.finishedAtMs !== undefined ? { finishedAtMs: st.finishedAtMs } : {}),
      ...(st.durationMs !== undefined ? { durationMs: st.durationMs } : {}),
      ...(st.vramUsedMb !== undefined ? { vramUsedMb: st.vramUsedMb } : {}),
      ...(st.costUsd !== undefined ? { costUsd: st.costUsd } : {}),
      ...(st.artifactSha256 ? { artifactSha256: st.artifactSha256 } : {}),
      ...(st.artifactBytes !== undefined ? { artifactBytes: st.artifactBytes } : {}),
      ...(st.artifactName ? { artifactName: st.artifactName } : {}),
      ...(st.outputSummary ? { outputSummary: st.outputSummary } : {}),
      ...(st.error ? { error: st.error } : {}),
    });
  }
  return {
    missionId: mission.missionId,
    title: mission.title,
    status: mission.status,
    createdAtMs: mission.createdAtMs,
    updatedAtMs: mission.updatedAtMs,
    completedSteps,
    totalSteps: steps.length,
    totalVramPeakMb,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    activeSubprocessPids: [...mission.trackedSubprocesses].filter(
      (cp) => cp.exitCode === null && cp.signalCode === null,
    ).length,
    steps,
    ...(mission.error ? { error: mission.error } : {}),
  };
}

export function cancelDownstreamSteps(
  mission: InternalMissionState,
  failedStepId: string,
  reason: string,
  ledger: FourDeviceLeaseLedger | null,
  nowMs: number,
): void {
  const failedOrCancelled = new Set<string>([failedStepId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of mission.steps.values()) {
      if (
        step.status === "pending" ||
        step.status === "ready" ||
        step.status === "awaiting_owner_approval"
      ) {
        if (step.dependsOn.some((dep) => failedOrCancelled.has(dep))) {
          if (step.approvalId) {
            ledger?.dismissNotification(step.approvalId, "desktop", nowMs);
          }
          step.status = "cancelled";
          step.error = reason;
          step.finishedAtMs = nowMs;
          failedOrCancelled.add(step.input.id);
          changed = true;
        }
      }
    }
  }
}

export function recomputeMissionStatus(mission: InternalMissionState, nowMs: number): void {
  mission.updatedAtMs = nowMs;
  const statuses = [...mission.steps.values()].map((s) => s.status);
  if (statuses.some((s) => s === "running" || s === "ready")) {
    mission.status = "running";
    return;
  }
  if (statuses.some((s) => s === "awaiting_owner_approval")) {
    mission.status = "awaiting_owner_approval";
    return;
  }
  if (statuses.every((s) => s === "completed")) {
    mission.status = "completed";
    return;
  }
  if (statuses.some((s) => s === "failed" || s === "rejected")) {
    mission.status = "failed";
    const firstErr = [...mission.steps.values()].find((s) => s.error)?.error;
    if (firstErr) mission.error = firstErr;
    return;
  }
  if (statuses.some((s) => s === "cancelled")) {
    mission.status = "cancelled";
    return;
  }
  mission.status = "running";
}
