import type { IncomingMessage, ServerResponse } from "node:http";
import {
  emptyMissionInboxSnapshot,
  type HybridRecoveryProposal,
  type MissionInboxActRequest,
  type MissionInboxSnapshot,
} from "../../shared/missionInbox.ts";
import {
  isPcOnlyRecoveryProposal as isPcOnlyRecoveryProposalContent,
  mayBeCutShort,
} from "../missionInbox.ts";
import { cardFacts } from "../questionFacts.ts";
import { isXrHighImpactCommand, type StationContinuityHub } from "../stationContinuityWs.ts";
import { field, publicView, readJson, Refusal, sendJson, type Tally } from "./httpShared.ts";
import {
  isPcOnlyApprovalCard,
  PC_ONLY_APPROVAL_REASON,
  type StationApprovalCard,
  type StationDeps,
  type StoredDevice,
} from "./types.ts";

export interface ApprovalsInboxHost {
  readonly deps: StationDeps;
  readonly knownPcOnlyApprovalIds: Set<string>;
  readonly knownPcOnlyRecoveryIds: Set<string>;
  readonly continuityHub: StationContinuityHub;
  readonly says: Tally;
  hasMissionInboxSubscription(): boolean;
  now(): number;
  requireOwnerRole(device: StoredDevice): void;
  requireFreshAuth(request: IncomingMessage, device: StoredDevice): void;
  pushMissionInbox(inbox: MissionInboxSnapshot): void;
}

export function findApprovalCardById(
  host: Pick<ApprovalsInboxHost, "deps">,
  id: string,
): StationApprovalCard | undefined {
  const all = host.deps.approvals?.allCards?.() ?? [];
  const fromAll = all.find((entry) => entry.id === id);
  if (fromAll) return fromAll;
  const offered = host.deps.approvals?.cards() ?? [];
  return offered.find((entry) => entry.id === id);
}

export function rememberPcOnlyRecoveryId(
  knownPcOnlyRecoveryIds: Set<string>,
  id: string | undefined,
): void {
  const clean = id?.trim();
  if (!clean) return;
  if (knownPcOnlyRecoveryIds.size >= 500) {
    const oldest = knownPcOnlyRecoveryIds.values().next().value;
    if (oldest) knownPcOnlyRecoveryIds.delete(oldest);
  }
  knownPcOnlyRecoveryIds.add(clean);
}

export function isPcOnlyRecoveryProposal(
  host: Pick<ApprovalsInboxHost, "deps" | "knownPcOnlyApprovalIds" | "knownPcOnlyRecoveryIds">,
  proposal: Partial<HybridRecoveryProposal> | null | undefined,
): boolean {
  if (!proposal) return false;
  if (proposal.pcOnly === true || proposal.sensitive === true) return true;
  if (proposal.proposalId && host.knownPcOnlyRecoveryIds.has(proposal.proposalId)) return true;
  if (proposal.approvalId) {
    if (
      host.knownPcOnlyApprovalIds.has(proposal.approvalId) ||
      isPcOnlyApprovalCard(findApprovalCardById(host, proposal.approvalId))
    ) {
      return true;
    }
  }
  return isPcOnlyRecoveryProposalContent(proposal);
}

export function annotateRecoveryProposal(
  host: Pick<ApprovalsInboxHost, "deps" | "knownPcOnlyApprovalIds" | "knownPcOnlyRecoveryIds">,
  proposal: HybridRecoveryProposal,
): HybridRecoveryProposal {
  const pcOnly = isPcOnlyRecoveryProposal(host, proposal);
  if (pcOnly) {
    rememberPcOnlyRecoveryId(host.knownPcOnlyRecoveryIds, proposal.proposalId);
    if (proposal.approvalId) {
      if (host.knownPcOnlyApprovalIds.size >= 500) {
        const oldest = host.knownPcOnlyApprovalIds.values().next().value;
        if (oldest) host.knownPcOnlyApprovalIds.delete(oldest);
      }
      host.knownPcOnlyApprovalIds.add(proposal.approvalId);
    }
  }
  const facts = cardFacts({
    title: proposal.proposedStepTitle,
    command: proposal.proposedCommandPreview,
    pcOnly,
  });
  return {
    ...proposal,
    pcOnly,
    // A command that is not shown whole cannot be allowed from the screen that cut it.
    facts: mayBeCutShort(proposal.proposedCommandPreview)
      ? {
          ...facts,
          pcOnly: true,
          pcOnlyReason: "The command is too long to be shown whole here.",
        }
      : facts,
  };
}

export function annotateInboxSnapshot(
  host: Pick<ApprovalsInboxHost, "deps" | "knownPcOnlyApprovalIds" | "knownPcOnlyRecoveryIds">,
  inbox: MissionInboxSnapshot,
): MissionInboxSnapshot {
  const rawList = Array.isArray(inbox.recoveryProposals) ? inbox.recoveryProposals : [];
  const annotated = rawList.map((proposal) => annotateRecoveryProposal(host, proposal));
  return {
    ...inbox,
    recoveryProposals: annotated,
  };
}

export function pendingRecoveryProposals(
  host: Pick<ApprovalsInboxHost, "deps" | "knownPcOnlyApprovalIds" | "knownPcOnlyRecoveryIds">,
): HybridRecoveryProposal[] {
  const snap = host.deps.missionInbox?.snapshot();
  if (!snap || !Array.isArray(snap.recoveryProposals)) return [];
  return snap.recoveryProposals
    .filter((proposal) => proposal.status === "pending")
    .map((proposal) => annotateRecoveryProposal(host, proposal));
}

export function findPendingRecoveryProposal(
  host: Pick<ApprovalsInboxHost, "deps" | "knownPcOnlyApprovalIds" | "knownPcOnlyRecoveryIds">,
  id: string,
): HybridRecoveryProposal | undefined {
  const needle = id.trim();
  if (!needle) return undefined;
  const stripped = needle.startsWith("approval:") ? needle.slice("approval:".length) : needle;
  return pendingRecoveryProposals(host).find(
    (proposal) =>
      proposal.proposalId === needle ||
      proposal.proposalId === stripped ||
      proposal.approvalId === needle ||
      proposal.approvalId === stripped,
  );
}

/**
 * A yes or no to a mission's step, from a device that is freshly signed in (<= 5m).
 * Sensitive, key/recovery, and mission-resume/crash-recovery approvals are strictly PC-only
 * and rejected with HTTP 403 `pc-only-approval` even with a fresh biometric `X-Session`.
 */
export async function handleApproveRoute(
  host: ApprovalsInboxHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireOwnerRole(device);
  const body = await readJson(request);
  const id = String(
    field(body, "id") ?? field(body, "approvalId") ?? field(body, "proposalId") ?? "",
  ).trim();
  const rawAllow = field(body, "allow");
  const rawDecision = field(body, "decision");
  const allow =
    typeof rawAllow === "boolean"
      ? rawAllow
      : rawDecision === "approve"
        ? true
        : rawDecision === "deny"
          ? false
          : null;
  const matchingRecovery = findPendingRecoveryProposal(host, id);
  const validApprovalId = /^[A-Za-z0-9_-]{16,40}$/.test(id);
  const validRecoveryId =
    /^[A-Za-z0-9_:-]{6,80}$/.test(id) &&
    (matchingRecovery !== undefined || host.knownPcOnlyRecoveryIds.has(id));
  if ((!validApprovalId && !validRecoveryId) || allow === null) {
    throw new Refusal(400, "That is not an answer to a question.");
  }
  const matchingCard = findApprovalCardById(host, id);
  const matchingQueued = host.continuityHub.getQueuedAction(id);
  if (
    host.knownPcOnlyApprovalIds.has(id) ||
    host.knownPcOnlyRecoveryIds.has(id) ||
    isPcOnlyApprovalCard(matchingCard) ||
    isPcOnlyRecoveryProposal(host, matchingRecovery) ||
    matchingQueued?.pcOnly === true ||
    (matchingCard &&
      host.continuityHub.isXrOnlyRegisteredDevice(device.id) &&
      isXrHighImpactCommand(matchingCard.command, matchingCard.title)) ||
    (matchingQueued &&
      host.continuityHub.isXrOnlyRegisteredDevice(device.id) &&
      isXrHighImpactCommand(matchingQueued.command, matchingQueued.title))
  ) {
    throw new Refusal(403, "pc-only-approval", null, {
      ok: false,
      reason: PC_ONLY_APPROVAL_REASON,
    });
  }
  const rawApprovalToken = field(body, "approvalToken");
  if (rawApprovalToken !== undefined) {
    const cardCommand = matchingCard?.command ?? matchingQueued?.command ?? id;
    const tokenCheck = host.continuityHub.verifySuppliedApprovalToken({
      approvalId: id,
      command: cardCommand,
      pcOnly: false,
      deviceId: device.id,
      approvalToken: rawApprovalToken,
    });
    if (!tokenCheck.ok) {
      throw new Refusal(403, tokenCheck.error ?? "invalid-approval-token", null, {
        ok: false,
        code: tokenCheck.code,
        reason: tokenCheck.reason,
      });
    }
  }
  host.requireFreshAuth(request, device);
  if (matchingRecovery && host.deps.missionInbox) {
    const result = await host.deps.missionInbox.act(
      { action: "decide_recovery", proposalId: matchingRecovery.proposalId, allow },
      publicView(device),
    );
    if (!host.hasMissionInboxSubscription()) {
      host.pushMissionInbox(result.snapshot);
    }
    if (!result.ok) {
      throw new Refusal(409, result.message);
    }
    host.continuityHub.leaseLedger.dismissNotification(
      matchingRecovery.proposalId,
      "phone",
      host.now(),
    );
    sendJson(response, 200, {
      ok: true,
      id: matchingRecovery.proposalId,
      proposalId: matchingRecovery.proposalId,
      allow,
    });
    return;
  }
  if (matchingQueued && matchingQueued.status === "pending") {
    const queuedResult = host.continuityHub.resolveQueuedActionByVerifiedOwner({
      id: matchingQueued.approvalId,
      allow,
      device: publicView(device),
    });
    if (queuedResult && !queuedResult.ok) {
      throw new Refusal(queuedResult.status, queuedResult.error ?? "approval-rejected", null, {
        ok: false,
        code: queuedResult.code,
        reason: queuedResult.reason,
      });
    }
    if (queuedResult?.ok) {
      sendJson(response, 200, {
        ok: true,
        id: matchingQueued.approvalId,
        allow,
        reason: queuedResult.reason,
      });
      return;
    }
  }
  // Legacy `/approve` is gated by paired device token, owner role, PC-only guard, and <= 5m fresh
  // auth above (cryptographic `CrossDeviceApprovalToken` verification is enforced unconditionally
  // on `/api/continuity/approve` and WS `/api/continuity/stream`).
  if (!host.deps.approvals?.answer(id, allow, publicView(device))) {
    throw new Refusal(409, "That question has been answered already, or is no longer asked.");
  }
  host.continuityHub.leaseLedger.dismissNotification(id, "phone", host.now());
  sendJson(response, 200, { ok: true, id, allow });
}

export function handleMissionInboxGetRoute(
  host: ApprovalsInboxHost,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const taskId =
    new URL(request.url ?? "/api/mission/inbox", "https://local").searchParams.get("taskId") ??
    undefined;
  if (taskId && taskId.length > 120) {
    throw new Refusal(400, "That taskId is too long.");
  }
  const rawInbox =
    host.deps.missionInbox?.snapshot() ??
    emptyMissionInboxSnapshot(new Date(host.now()).toISOString());
  const inbox = annotateInboxSnapshot(host, rawInbox);
  const whereWereWe = host.deps.missionInbox?.whereWereWe(taskId) ?? {
    taskId: null,
    objective: null,
    verified: [],
    nextDecision: null,
    spokenSummary: "Nothing is currently active in the Mission Inbox.",
  };
  sendJson(response, 200, { ok: true, inbox, whereWereWe });
}

export async function handleMissionInboxActRoute(
  host: ApprovalsInboxHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  if (!host.deps.missionInbox) {
    throw new Refusal(503, "Mission Inbox is not available right now.");
  }
  const body = await readJson(request);
  const actionRaw = String(field(body, "action") ?? "").trim();
  if (
    actionRaw !== "where_were_we" &&
    actionRaw !== "stop" &&
    actionRaw !== "undo" &&
    actionRaw !== "decide" &&
    actionRaw !== "decide_recovery"
  ) {
    throw new Refusal(
      400,
      'Mission Inbox action must be "where_were_we", "stop", "undo", "decide", or "decide_recovery".',
    );
  }
  const rawTaskId = field(body, "taskId");
  const rawDecisionId = field(body, "decisionId");
  const rawProposalId = field(body, "proposalId");
  const rawAllow = field(body, "allow");
  const rawOption = field(body, "option");
  if (rawTaskId !== undefined && (typeof rawTaskId !== "string" || rawTaskId.length > 120)) {
    throw new Refusal(400, "Invalid taskId.");
  }
  if (
    rawDecisionId !== undefined &&
    (typeof rawDecisionId !== "string" || rawDecisionId.length > 120)
  ) {
    throw new Refusal(400, "Invalid decisionId.");
  }
  if (
    rawProposalId !== undefined &&
    (typeof rawProposalId !== "string" ||
      rawProposalId.trim().length === 0 ||
      rawProposalId.length > 120)
  ) {
    throw new Refusal(400, "Invalid proposalId.");
  }
  if (rawAllow !== undefined && typeof rawAllow !== "boolean") {
    throw new Refusal(400, "allow must be a boolean.");
  }
  if (rawOption !== undefined && (typeof rawOption !== "string" || rawOption.length > 80)) {
    throw new Refusal(400, "Invalid option.");
  }

  const reqPayload: MissionInboxActRequest = {
    action: actionRaw,
    ...(typeof rawTaskId === "string" && rawTaskId.trim() ? { taskId: rawTaskId.trim() } : {}),
    ...(typeof rawDecisionId === "string" && rawDecisionId.trim()
      ? { decisionId: rawDecisionId.trim() }
      : {}),
    ...(typeof rawProposalId === "string" && rawProposalId.trim()
      ? { proposalId: rawProposalId.trim() }
      : {}),
    ...(typeof rawAllow === "boolean" ? { allow: rawAllow } : {}),
    ...(typeof rawOption === "string" && rawOption.trim() ? { option: rawOption.trim() } : {}),
  };

  if (actionRaw === "decide_recovery") {
    const targetProposalId = reqPayload.proposalId ?? reqPayload.decisionId ?? "";
    if (!targetProposalId || typeof reqPayload.allow !== "boolean") {
      throw new Refusal(400, "decide_recovery requires a proposalId and boolean allow.");
    }
    reqPayload.proposalId = targetProposalId;

    const snap = annotateInboxSnapshot(host, host.deps.missionInbox.snapshot());
    const strippedId = targetProposalId.startsWith("approval:")
      ? targetProposalId.slice("approval:".length)
      : targetProposalId;
    const proposal = (snap.recoveryProposals ?? []).find(
      (entry) =>
        entry.proposalId === targetProposalId ||
        entry.proposalId === strippedId ||
        entry.approvalId === targetProposalId ||
        entry.approvalId === strippedId,
    );
    const linkedItem = snap.items.find(
      (entry) =>
        entry.nextDecision?.proposalId === targetProposalId ||
        entry.nextDecision?.id === targetProposalId ||
        entry.nextDecision?.approvalId === targetProposalId ||
        (proposal && entry.taskId === proposal.taskId),
    );
    const linkedDecision =
      linkedItem?.nextDecision && !linkedItem.nextDecision.resolvedAt
        ? linkedItem.nextDecision
        : undefined;
    const linkedApprovalId = proposal?.approvalId ?? linkedDecision?.approvalId;
    const isPcOnly =
      host.knownPcOnlyRecoveryIds.has(targetProposalId) ||
      host.knownPcOnlyRecoveryIds.has(strippedId) ||
      host.knownPcOnlyApprovalIds.has(targetProposalId) ||
      host.knownPcOnlyApprovalIds.has(strippedId) ||
      isPcOnlyApprovalCard(findApprovalCardById(host, targetProposalId)) ||
      isPcOnlyApprovalCard(findApprovalCardById(host, strippedId)) ||
      isPcOnlyRecoveryProposal(host, proposal) ||
      (linkedApprovalId !== undefined &&
        (host.knownPcOnlyApprovalIds.has(linkedApprovalId) ||
          isPcOnlyApprovalCard(findApprovalCardById(host, linkedApprovalId)))) ||
      linkedDecision?.pcOnly === true ||
      linkedDecision?.sensitive === true;
    if (isPcOnly) {
      throw new Refusal(403, "pc-only-approval", null, {
        ok: false,
        reason: PC_ONLY_APPROVAL_REASON,
      });
    }
  }

  if (actionRaw === "decide") {
    const snap = annotateInboxSnapshot(host, host.deps.missionInbox.snapshot());
    const proposals = snap.recoveryProposals ?? [];

    // 1. Check caller-supplied decisionId directly against known/open PC-only approval & recovery IDs
    //    (including MissionInbox's `approval:<cardId>` convention and recovery `proposalId`).
    if (reqPayload.decisionId) {
      const rawDecId = reqPayload.decisionId;
      const strippedDecId = rawDecId.startsWith("approval:")
        ? rawDecId.slice("approval:".length)
        : rawDecId;
      const matchedProposal = proposals.find(
        (entry) =>
          entry.proposalId === rawDecId ||
          entry.proposalId === strippedDecId ||
          entry.approvalId === rawDecId ||
          entry.approvalId === strippedDecId,
      );
      if (
        host.knownPcOnlyApprovalIds.has(rawDecId) ||
        host.knownPcOnlyApprovalIds.has(strippedDecId) ||
        host.knownPcOnlyRecoveryIds.has(rawDecId) ||
        host.knownPcOnlyRecoveryIds.has(strippedDecId) ||
        isPcOnlyApprovalCard(findApprovalCardById(host, rawDecId)) ||
        isPcOnlyApprovalCard(findApprovalCardById(host, strippedDecId)) ||
        isPcOnlyRecoveryProposal(host, matchedProposal)
      ) {
        throw new Refusal(403, "pc-only-approval", null, {
          ok: false,
          reason: PC_ONLY_APPROVAL_REASON,
        });
      }
    }

    // 2. Resolve the target item/decision with the exact same precedence as
    //    `MissionInboxStore.resolveDecision` across ALL `snap.items`.
    const findSnapItem = (id?: string | null) => {
      const trimmed = id?.trim();
      if (!trimmed) return undefined;
      return snap.items.find((entry) => entry.taskId === trimmed || entry.missionId === trimmed);
    };
    const isActiveStatus = (status: string): boolean =>
      status === "running" || status === "waiting_decision" || status === "paused";

    let targetItem = reqPayload.decisionId
      ? snap.items.find(
          (entry) =>
            entry.nextDecision?.id === reqPayload.decisionId ||
            entry.nextDecision?.proposalId === reqPayload.decisionId ||
            entry.nextDecision?.approvalId === reqPayload.decisionId,
        )
      : undefined;
    if (!targetItem) {
      targetItem =
        findSnapItem(reqPayload.taskId) ??
        findSnapItem(snap.lastActionableTaskId) ??
        snap.items.find((entry) => isActiveStatus(entry.status)) ??
        snap.items[0];
    }

    const decision =
      (targetItem?.nextDecision && !targetItem.nextDecision.resolvedAt
        ? targetItem.nextDecision
        : undefined) ??
      (snap.items.length === 0 ? (snap.nextDecision ?? undefined) : undefined);

    if (decision) {
      const decisionRecord = decision as unknown as Record<string, unknown>;
      const linkedProposal = decision.proposalId
        ? proposals.find((entry) => entry.proposalId === decision.proposalId)
        : proposals.find(
            (entry) =>
              entry.proposalId === decision.id ||
              (decision.approvalId !== undefined && entry.approvalId === decision.approvalId),
          );
      const linkedCard = decision.approvalId
        ? findApprovalCardById(host, decision.approvalId)
        : undefined;
      const linkedPcOnly =
        (decision.approvalId !== undefined &&
          host.knownPcOnlyApprovalIds.has(decision.approvalId)) ||
        (decision.proposalId !== undefined &&
          host.knownPcOnlyRecoveryIds.has(decision.proposalId)) ||
        isPcOnlyRecoveryProposal(host, linkedProposal) ||
        isPcOnlyApprovalCard(linkedCard) ||
        isPcOnlyApprovalCard({
          sensitive: decisionRecord["sensitive"] === true,
          pcOnly: decisionRecord["pcOnly"] === true,
          missionResume: decisionRecord["missionResume"] === true,
          kind: typeof decisionRecord["kind"] === "string" ? decisionRecord["kind"] : undefined,
          category:
            typeof decisionRecord["category"] === "string"
              ? decisionRecord["category"]
              : undefined,
          reason: decision.prompt,
          title: decision.prompt,
        });
      if (linkedPcOnly) {
        throw new Refusal(403, "pc-only-approval", null, {
          ok: false,
          reason: PC_ONLY_APPROVAL_REASON,
        });
      }
    }
  }

  if (actionRaw === "decide" || actionRaw === "decide_recovery" || actionRaw === "undo") {
    host.requireFreshAuth(request, device);
  }

  const result = await host.deps.missionInbox.act(reqPayload, publicView(device));
  const annotatedSnap = annotateInboxSnapshot(host, result.snapshot);
  if (!host.hasMissionInboxSubscription() && actionRaw !== "where_were_we") {
    host.pushMissionInbox(annotatedSnap);
  }
  sendJson(response, result.ok ? 200 : (result.statusCode ?? 409), {
    ...result,
    snapshot: annotatedSnap,
    inbox: annotatedSnap,
  });
}

export async function handleSteerMissionRoute(
  host: ApprovalsInboxHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireOwnerRole(device);
  const now = host.now();
  if (host.says.over(device.id, now)) {
    throw new Refusal(429, "That is a lot of messages. Give her a minute.");
  }
  host.says.add(device.id, now);
  const body = await readJson(request);
  const missionId = String(field(body, "missionId") ?? "").trim();
  const rawNote = field(body, "note");
  const note = typeof rawNote === "string" ? rawNote.trim() : "";
  if (!/^m-[a-f0-9]{6}$/.test(missionId) || note.length === 0 || note.length > 600) {
    throw new Refusal(400, "Give a valid mission id and a note of 1 to 600 characters.");
  }
  const updated = await host.deps.pinnedMission?.steer(missionId, note, publicView(device));
  if (!updated) {
    throw new Refusal(409, "That mission is not pinned to devices or has already ended.");
  }
  sendJson(response, 200, { mission: updated });
}

export async function handleStopPinnedMissionRoute(
  host: ApprovalsInboxHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireOwnerRole(device);
  const body = await readJson(request);
  const missionId = String(field(body, "missionId") ?? "").trim();
  if (!/^m-[a-f0-9]{6}$/.test(missionId)) {
    throw new Refusal(400, "Give a valid mission id.");
  }
  const stopped = await host.deps.pinnedMission?.stop(missionId, publicView(device));
  if (!stopped) {
    throw new Refusal(409, "That mission is not pinned to devices or has already ended.");
  }
  sendJson(response, 200, { ok: true });
}
