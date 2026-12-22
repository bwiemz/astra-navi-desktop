import type { AttentionItem } from "../attention.ts";
import { onBranch, type PendingTell, type TellMoment, type WatchPolicyState } from "../buildWatchPolicy.ts";
import {
  sanitizeNotificationDelivery,
  type Commitment,
  type WatchNotificationDeliveryRecord,
} from "../commitments.ts";
import {
  normalizeBuildNotificationOutcome,
  type BuildNotificationDispatchOutcome,
} from "../projectWatchLedger.ts";
import {
  clockTime,
  DECISION_OPTIONS,
  inboxStatus,
  lineageId,
  PHONE_BODY_MAX,
  suppressionReasonFor,
  TASK_PREFIX,
} from "./helpers.ts";
import { buildStoryCard, settleStoryCardImpl } from "./storyCards.ts";
import type { BuildWatchNotificationHost, InboxChange } from "./types.ts";

export async function recordPendingSuppressionImpl(
  host: BuildWatchNotificationHost,
  c: Commitment,
  state: WatchPolicyState,
  ctx: { now: number; moment: TellMoment; phone: boolean; handsOff: boolean; dnd: boolean },
): Promise<void> {
  const pending = state.pendingTell;
  if (!pending) return;
  const reason = suppressionReasonFor(ctx.moment, ctx.phone, ctx.handsOff, ctx.dnd);
  if (
    c.lastNotification?.tellKey === pending.key &&
    c.notificationDeliveryStatus === "suppressed" &&
    c.notificationDeliveryReason === reason
  ) {
    return;
  }
  const delivery: WatchNotificationDeliveryRecord = sanitizeNotificationDelivery({
    status: "suppressed",
    delivered: false,
    channel: "none",
    reason,
    tellKey: pending.key,
    tellReason: pending.reason,
    recordedAt: new Date(ctx.now).toISOString(),
  });
  await host.ledger.recordNotificationDelivery(c.id, delivery);
  host.safely("report notification delivery", () => {
    host.deps.onNotificationDelivery?.(c.id, delivery);
  });
}

/** The failure goes to the phone, and a line in the digest tells Captain on return. */
export async function deliverPhoneImpl(
  host: BuildWatchNotificationHost,
  c: Commitment,
  tell: PendingTell,
  label: string,
  handsOff: boolean,
): Promise<{ delivery: WatchNotificationDeliveryRecord; digestItem: AttentionItem | null }> {
  const nowMs = host.now();
  const recordedAt = new Date(nowMs).toISOString();
  if (handsOff || host.isHandsOff()) {
    return {
      delivery: sanitizeNotificationDelivery({
        status: "suppressed",
        delivered: false,
        channel: "none",
        reason: "Hands-Off mode active.",
        tellKey: tell.key,
        tellReason: tell.reason,
        recordedAt,
      }),
      digestItem: null,
    };
  }
  const lineage = tell.lineage ? { ...tell.lineage, label } : undefined;
  let delivery: WatchNotificationDeliveryRecord;
  if (!host.deps.phone) {
    delivery = sanitizeNotificationDelivery({
      status: "not_attempted",
      delivered: false,
      channel: "phone",
      reason: "Phone transport is not configured.",
      tellKey: tell.key,
      tellReason: tell.reason,
      recordedAt,
    });
  } else {
    let rawOutcome: BuildNotificationDispatchOutcome | Error | undefined;
    try {
      rawOutcome = await host.deps.phone.alert({
        title: `The ${label} build failed`,
        body: tell.text.slice(0, PHONE_BODY_MAX),
      });
    } catch (error) {
      console.warn("[build-watch] could not send a build failure to the phone:", error);
      rawOutcome = error instanceof Error ? error : new Error(String(error));
    }
    const norm = normalizeBuildNotificationOutcome(rawOutcome, { nowMs });
    delivery = sanitizeNotificationDelivery({
      status: norm.notificationDeliveryStatus,
      delivered: norm.delivered,
      channel: "phone",
      ...(norm.reason !== undefined ? { reason: norm.reason } : {}),
      tellKey: tell.key,
      tellReason: tell.reason,
      recordedAt,
    });
  }
  if (delivery.delivered && host.deps.notify) {
    const hookDelivery = await invokeNotifyHookImpl(host, c, tell, label, nowMs, recordedAt);
    if (!hookDelivery.delivered) delivery = hookDelivery;
  }
  const sent = delivery.delivered;
  // The digest reaches the brain untainted, and the failure line quotes the compiler, which
  // quotes the project's source: so the line names the build, never the error. Only claim the
  // send when it actually succeeded.
  const when = tell.lineage ? ` at ${clockTime(tell.lineage.sequence)}` : "";
  const named = `The ${label} build failed${onBranch(tell.lineage?.branch ?? "-")}${when}`;
  const text = sent
    ? `${named}. I sent it to your phone.`
    : host.deps.inbox
      ? `${named}; the error is on its Mission Inbox item.`
      : `${named}.`;
  const digestItem: AttentionItem = {
    id: lineage ? lineageId(c.id, lineage) : `${TASK_PREFIX}${c.id}:phone`,
    kind: "mission",
    urgency: "digestible",
    text,
    plain: text,
    ...(lineage ? { buildLineage: lineage } : {}),
  };
  return { delivery, digestItem };
}

export async function invokeNotifyHookImpl(
  host: BuildWatchNotificationHost,
  c: Commitment,
  tell: PendingTell,
  label: string,
  nowMs: number,
  recordedAt: string,
): Promise<WatchNotificationDeliveryRecord> {
  const notify = host.deps.notify;
  if (!notify) {
    return sanitizeNotificationDelivery({
      status: "not_attempted",
      delivered: false,
      channel: "callback",
      reason: "Notification callback is not configured.",
      tellKey: tell.key,
      tellReason: tell.reason,
      recordedAt,
    });
  }
  let rawOutcome: BuildNotificationDispatchOutcome | Error | undefined;
  try {
    rawOutcome = await notify({
      projectId: c.id,
      projectName: label,
      targetName: tell.lineage?.target ?? `${label}Editor`,
      status: tell.reason,
      title: `Build watch: ${label}`,
      summary: tell.text,
      alertId: tell.key,
      branch: tell.lineage?.branch ?? null,
    });
  } catch (error) {
    console.warn("[build-watch] notification callback rejected:", error);
    rawOutcome = error instanceof Error ? error : new Error(String(error));
  }
  const norm = normalizeBuildNotificationOutcome(rawOutcome, { nowMs });
  return sanitizeNotificationDelivery({
    status: norm.notificationDeliveryStatus,
    delivered: norm.delivered,
    channel: "callback",
    ...(norm.reason !== undefined ? { reason: norm.reason } : {}),
    tellKey: tell.key,
    tellReason: tell.reason,
    recordedAt,
  });
}

export async function deliverTellImpl(
  host: BuildWatchNotificationHost,
  c: Commitment,
  tell: PendingTell,
  label: string,
  asNotice = false,
  handsOff = false,
): Promise<WatchNotificationDeliveryRecord> {
  const nowMs = host.now();
  const recordedAt = new Date(nowMs).toISOString();
  if (handsOff || host.isHandsOff()) {
    return sanitizeNotificationDelivery({
      status: "suppressed",
      delivered: false,
      channel: "none",
      reason: "Hands-Off mode active.",
      tellKey: tell.key,
      tellReason: tell.reason,
      recordedAt,
    });
  }
  const lineage = tell.lineage ? { ...tell.lineage, label } : undefined;
  const showNotice = host.deps.showNotice;
  let primary: WatchNotificationDeliveryRecord | null = null;
  if (asNotice && showNotice) {
    // In a game a voice would talk over it: the line goes on screen, and the card is in the inbox.
    try {
      const res = await showNotice.call(host.deps, tell.text);
      if (res === undefined) {
        primary = sanitizeNotificationDelivery({
          status: "delivered",
          delivered: true,
          channel: "notice",
          tellKey: tell.key,
          tellReason: tell.reason,
          recordedAt,
        });
      } else {
        const norm = normalizeBuildNotificationOutcome(res, { nowMs });
        primary = sanitizeNotificationDelivery({
          status: norm.notificationDeliveryStatus,
          delivered: norm.delivered,
          channel: "notice",
          ...(norm.reason !== undefined ? { reason: norm.reason } : {}),
          tellKey: tell.key,
          tellReason: tell.reason,
          recordedAt,
        });
      }
    } catch (error) {
      console.warn("[build-watch] could not show a build result:", error);
      const norm = normalizeBuildNotificationOutcome(
        error instanceof Error ? error : new Error(String(error)),
        { nowMs },
      );
      primary = sanitizeNotificationDelivery({
        status: norm.notificationDeliveryStatus,
        delivered: norm.delivered,
        channel: "notice",
        ...(norm.reason !== undefined ? { reason: norm.reason } : {}),
        tellKey: tell.key,
        tellReason: tell.reason,
        recordedAt,
      });
    }
  } else if (host.deps.raise) {
    // The card's items. Only this path reads the stories: a notice, the phone and the digest
    // never match one, note a callback or make an offer.
    const card = buildStoryCard(c, tell, host.deps.stories);
    let rawOutcome: BuildNotificationDispatchOutcome | Error | undefined;
    try {
      rawOutcome = await host.deps.raise({
        kind: "mission",
        urgency: "timely",
        requested: true,
        key: tell.key,
        text: tell.text,
        plain: tell.text,
        // A failure line quotes the compiler, which quotes the project's source.
        ...(tell.reason === "failure" ? { outsideText: true } : {}),
        ...(card.detail ? { detail: card.detail } : {}),
        ...(lineage ? { buildLineage: lineage } : {}),
      });
    } catch (error) {
      console.warn("[build-watch] could not tell a build result:", error);
      rawOutcome = error instanceof Error ? error : new Error(String(error));
    }
    const norm = normalizeBuildNotificationOutcome(rawOutcome, { nowMs });
    if (!norm.delivered) console.warn(`[build-watch] a ${tell.reason} line was not told`);
    const storyId = settleStoryCardImpl(c, card, norm.delivered);
    primary = sanitizeNotificationDelivery({
      status: norm.notificationDeliveryStatus,
      delivered: norm.delivered,
      channel: "desktop",
      ...(norm.reason !== undefined ? { reason: norm.reason } : {}),
      tellKey: tell.key,
      tellReason: tell.reason,
      ...(storyId !== undefined ? { storyId } : {}),
      recordedAt,
    });
  }

  if (host.deps.notify) {
    const hookDelivery = await invokeNotifyHookImpl(host, c, tell, label, nowMs, recordedAt);
    if (primary === null) return hookDelivery;
    if (primary.delivered && !hookDelivery.delivered) return hookDelivery;
    return primary;
  }

  if (primary !== null) return primary;
  return sanitizeNotificationDelivery({
    status: "not_attempted",
    delivered: false,
    channel: "none",
    reason: "No notification transport configured.",
    tellKey: tell.key,
    tellReason: tell.reason,
    recordedAt,
  });
}

/** A check that throws counts as "no": the safe card is the one that always works. */
export function safelyAnswerable(check: (prompt: string) => boolean, prompt: string): boolean {
  try {
    return check(prompt);
  } catch {
    return false;
  }
}

export async function syncInboxImpl(
  host: BuildWatchNotificationHost,
  id: string,
  change: InboxChange,
): Promise<void> {
  const inbox = host.deps.inbox;
  const c = host.ledger.get(id);
  if (!inbox || !c) return;
  const taskId = `${TASK_PREFIX}${id}`;
  let { summary, decision } = change;
  const { phoneCanAnswer } = host.deps;
  if (decision !== undefined && phoneCanAnswer && !safelyAnswerable(phoneCanAnswer, decision)) {
    // The failure's words would make the Station keep this card to the PC. The card says only
    // that the build is failing; the error stays in the item's summary.
    summary = decision;
    const named = `The ${c.subject.projectName} build is failing. The error is in the watch's details.`;
    decision = safelyAnswerable(phoneCanAnswer, named)
      ? named
      : "The build is failing. The error is in the watch's details.";
  }
  try {
    // A watch's own news never makes it the task "stop", "undo that" or "where were we?"
    // mean: that stays whatever the user was last working on.
    await inbox.upsertTask({
      taskId,
      title: `Watching the ${c.subject.projectName} build`,
      source: "mission",
      status: inboxStatus(c),
      ...(summary !== undefined ? { summary } : {}),
      makeActionable: false,
    });
    if (decision !== undefined) {
      await inbox.setNextDecision({
        taskId,
        kind: "review",
        prompt: decision,
        options: [...DECISION_OPTIONS],
        makeActionable: false,
      });
    }
    host.warned.delete(`inbox:${id}`);
  } catch (error) {
    host.warnOnce(`inbox:${id}`, "could not update the Mission Inbox", error);
  }
  host.safely("publish the Mission Inbox", () => {
    host.deps.publishInbox?.();
  });
}

export async function clearInboxDecisionImpl(
  host: BuildWatchNotificationHost,
  id: string,
): Promise<void> {
  const inbox = host.deps.inbox;
  if (!inbox?.clearTaskDecision) return;
  try {
    await inbox.clearTaskDecision(`${TASK_PREFIX}${id}`);
  } catch (error) {
    host.warnOnce(`inbox-card:${id}`, "could not take down a Mission Inbox card", error);
  }
}
