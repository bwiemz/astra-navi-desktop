import type { ActionEntry, ActionLog } from "../../core/actionLog.ts";
import type { ApprovalDesk } from "../../core/missionApproval.ts";
import { memoryInspectorItem } from "../../core/learned.ts";
import { NOTE_KINDS, type MemoryKind, type MemoryStore } from "../../core/memory.ts";
import type { ReminderStore } from "../../core/reminders.ts";
import type { SnapshotUndoManager } from "../../core/snapshotUndo.ts";
import { orderSentence, type StandingOrders } from "../../core/standingOrders.ts";
import {
  ACTIVITY_PAGE,
  MAX_ACTIVITY,
  SNOOZE_CHOICES,
  type ActivityPage,
  type ActivityUndoState,
  type EverydayMethod,
  type EverydayResult,
  type OrderList,
  type ReminderList,
  type SnoozeChoice,
} from "../../shared/everyday.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/** What these answer themselves; correcting and forgetting a note is the memory subsystem's. */
type OwnMethod = Exclude<EverydayMethod, "memory.edit" | "memory.forget">;

/**
 * What the Workbench's everyday pages read and change: coming reminders, the things she keeps
 * watch on, her notes, and the record of what she did. The same handlers answer the app that carries the
 * daemon and one attached to it, so both show the same.
 */
export interface EverydayRpcDeps {
  getReminders(): ReminderStore | null;
  getStandingOrders(): StandingOrders | null;
  getActionLog(): ActionLog | null;
  getSnapshotUndo(): Pick<SnapshotUndoManager, "undo" | "listSnapshots"> | null;
  getApprovalDesk(): ApprovalDesk | null;
  getMemory(): MemoryStore | null;
  /** A note is new or gone: her search and what she has in mind read it again. */
  notesChanged(): void;
  /** The security key asked for before a sensitive step is allowed, when he set one up. */
  verifyHardwareApprovalGate(cardId: string): Promise<boolean>;
  /** Tells every window and phone that a question is settled. */
  broadcast(event: string, params: Record<string, unknown>): void;
}

const GONE_QUESTION = "This question was answered already.";
const GONE_REMINDER = "This reminder is not there any more.";
const GONE_ORDER = "She is not watching this any more.";
const REMEMBERED = "She will remember that.";
const ALREADY_KNOWN = "She knew this already, and has put the two together.";
const NOT_SAVED = "That could not be saved, so nothing was changed.";

function text(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  return typeof value === "string" ? value.trim() : "";
}

function isSnooze(value: string): value is SnoozeChoice {
  return (SNOOZE_CHOICES as readonly string[]).includes(value);
}

/** Later than it was due, and never in the past: one that is late is put off from now. */
export function snoozedUntil(dueAt: string, by: SnoozeChoice, now: Date): Date {
  const until = new Date(Math.max(Date.parse(dueAt), now.getTime()));
  // The same time tomorrow by the clock on the wall, also when the clocks change overnight.
  if (by === "1d") until.setDate(until.getDate() + 1);
  else until.setTime(until.getTime() + (by === "1h" ? 60 : 10) * 60_000);
  return until;
}

/** Which of these changes can be taken back: a copy from before is still kept and not used yet. */
async function undoStates(
  entries: readonly ActionEntry[],
  undo: Pick<SnapshotUndoManager, "listSnapshots"> | null,
): Promise<Map<string, ActivityUndoState>> {
  const states = new Map<string, ActivityUndoState>();
  const wanted = new Set(entries.flatMap((entry) => (entry.snapshotId ? [entry.snapshotId] : [])));
  if (wanted.size === 0 || !undo) return states;
  // Without her data opened no copy is kept, and none can be listed: then nothing is offered.
  for (const record of await undo.listSnapshots(MAX_ACTIVITY).catch(() => [])) {
    if (!wanted.has(record.snapshotId)) continue;
    states.set(record.snapshotId, record.undoneAt ? "undone" : "possible");
  }
  return states;
}

export function buildEverydayRpcHandlers(
  deps: EverydayRpcDeps,
): Record<OwnMethod, DaemonRpcHandler> {
  return {
    "question.answer": async (params): Promise<EverydayResult> => {
      const allowed = params["allowed"];
      const desk = deps.getApprovalDesk();
      const id = text(params, "id");
      const card = desk?.allCards().find((entry) => entry.id === id);
      if (!desk || !card || typeof allowed !== "boolean") {
        return { ok: false, message: GONE_QUESTION };
      }
      // The same bar as in the question's own window: a sensitive step needs his key as well.
      if (allowed && card.sensitive === true && !(await deps.verifyHardwareApprovalGate(card.id))) {
        return { ok: false, message: "Your security key did not confirm it, so nothing runs." };
      }
      if (!desk.answerFromPc(card.id, allowed)) return { ok: false, message: GONE_QUESTION };
      deps.broadcast("approval:answered", { id: card.id, missionId: card.missionId, allowed });
      deps.broadcast("presence:changed", {});
      return { ok: true, message: allowed ? "Allowed once. She goes on." : "Not allowed. She stopped there." };
    },
    "reminders.list": async (): Promise<ReminderList> => {
      const store = deps.getReminders();
      if (!store) return { ok: false, reminders: [] };
      await store.ensureLoaded();
      return {
        ok: true,
        reminders: store.list().map(({ id, text: words, dueAt, daily }) => {
          const usualTime = daily ? store.usualTime(id) : undefined;
          return { id, text: words, dueAt, daily, ...(usualTime ? { usualTime } : {}) };
        }),
      };
    },
    "reminders.snooze": async (params): Promise<EverydayResult> => {
      const store = deps.getReminders();
      const by = text(params, "by");
      if (!store || !isSnooze(by)) return { ok: false, message: GONE_REMINDER };
      await store.ensureLoaded();
      const id = text(params, "id");
      const reminder = store.list().find((entry) => entry.id === id);
      if (!reminder) return { ok: false, message: GONE_REMINDER };
      const due = snoozedUntil(reminder.dueAt, by, store.now());
      const moved = await store.reschedule(id, { due, onlyNext: true });
      if (moved.ok) return { ok: true, message: "Put off." };
      return { ok: false, message: moved.reason === "not-saved" ? NOT_SAVED : GONE_REMINDER };
    },
    "reminders.cancel": async (params): Promise<EverydayResult> => {
      const removed = await deps.getReminders()?.cancel(text(params, "id")).catch(() => null);
      if (removed === null) return { ok: false, message: NOT_SAVED };
      return removed
        ? { ok: true, message: "Reminder deleted." }
        : { ok: false, message: GONE_REMINDER };
    },
    "orders.list": async (): Promise<OrderList> => {
      const orders = deps.getStandingOrders();
      if (!orders) return { ok: false, orders: [] };
      await orders.ensureLoaded();
      return {
        ok: true,
        orders: orders.list().map((order) => ({
          id: order.id,
          title: order.title,
          sentence: orderSentence(order),
          endsAt: order.expiresAt,
          lastCheckedAt: order.lastCheckedAt,
          paused: order.paused,
        })),
      };
    },
    "orders.setPaused": async (params): Promise<EverydayResult> => {
      const paused = params["paused"];
      if (typeof paused !== "boolean") return { ok: false, message: GONE_ORDER };
      const order = await deps
        .getStandingOrders()
        ?.setPaused(text(params, "id"), paused)
        .catch(() => undefined);
      if (order === undefined) return { ok: false, message: NOT_SAVED };
      if (!order) return { ok: false, message: GONE_ORDER };
      return { ok: true, message: paused ? "Paused. She does not look." : "She is watching again." };
    },
    "orders.cancel": async (params): Promise<EverydayResult> => {
      const removed = await deps.getStandingOrders()?.cancel(text(params, "id")).catch(() => null);
      if (removed === null) return { ok: false, message: NOT_SAVED };
      return removed
        ? { ok: true, message: "Deleted. She stops watching." }
        : { ok: false, message: GONE_ORDER };
    },
    "activity.list": async (params): Promise<ActivityPage> => {
      const log = deps.getActionLog();
      if (!log) return { ok: false, entries: [], more: false };
      const asked = params["limit"];
      const limit =
        typeof asked === "number" && Number.isFinite(asked)
          ? Math.min(MAX_ACTIVITY, Math.max(1, Math.floor(asked)))
          : ACTIVITY_PAGE;
      const found = log.recent(limit + 1);
      const entries = found.slice(0, limit);
      const states = await undoStates(entries, deps.getSnapshotUndo());
      return {
        ok: true,
        more: found.length > limit,
        entries: entries.map((entry, index) => {
          const undo = entry.snapshotId ? states.get(entry.snapshotId) : undefined;
          return {
            key: entry.seq === undefined ? `${entry.at}-${index}` : String(entry.seq),
            at: entry.at,
            tool: entry.tool,
            detail: entry.detail,
            outcome: entry.outcome,
            asked: entry.asked,
            by: entry.by,
            ...(entry.dryRun === true ? { dryRun: true } : {}),
            // The record of an undo names the copy it used: that is not a change of its own.
            ...(entry.snapshotId && undo && entry.tool !== "snapshot_undo"
              ? { undo: { id: entry.snapshotId, state: undo } }
              : {}),
          };
        }),
      };
    },
    "activity.undo": async (params): Promise<EverydayResult> => {
      const id = text(params, "id");
      const undo = deps.getSnapshotUndo();
      // Only a change on her record can be named here, not any copy the folder holds.
      const known = deps.getActionLog()?.recent(MAX_ACTIVITY).some((entry) => entry.snapshotId === id);
      if (!undo || !id || known !== true) {
        return { ok: false, message: "There is no copy from before this change." };
      }
      const result = await undo.undo(id, { asked: true, by: "user" });
      const back = result.restoredPaths.length + result.removedPaths.length;
      if (result.ok) {
        return {
          ok: true,
          message: `Undone. ${back === 1 ? "One file is" : `${back} files are`} as before.`,
        };
      }
      const changedSince = result.conflicts?.length ?? 0;
      if (back === 0) {
        return {
          ok: false,
          message:
            changedSince > 0
              ? "Nothing was undone: the files were changed again since then."
              : "Nothing was undone: the copy from before can't be used.",
        };
      }
      // Those changed since are among the ones left alone.
      const left = result.skippedPaths.length;
      return {
        ok: false,
        message:
          left === 0
            ? `Only partly undone: ${back} put back. The copy from before did not hold everything.`
            : `Only partly undone: ${back} put back, ${left} left alone${changedSince === left ? " because they were changed again since then" : ""}.`,
      };
    },
    "memory.list": () => {
      const memory = deps.getMemory();
      if (!memory) return { ok: false, memories: [] };
      const hidden = memory.getExclusionPolicy();
      return {
        ok: true,
        memories: memory
          .all()
          .filter((note) => hidden?.isMemoryExcluded(note) !== true)
          .map(memoryInspectorItem),
      };
    },
    "memory.add": async (params): Promise<EverydayResult> => {
      const memory = deps.getMemory();
      const words = text(params, "text");
      const kind = text(params, "kind");
      if (!memory) return { ok: false, message: "Her memory can't be reached right now." };
      if (!words) return { ok: false, message: "Write what she should remember first." };
      if (!(NOTE_KINDS as readonly string[]).includes(kind)) {
        return { ok: false, message: "That did not work. Try again." };
      }
      const saved = await memory.save({
        kind: kind as MemoryKind,
        text: words,
        source: "user-edited",
        reason: "Added directly by you.",
      });
      deps.notesChanged();
      return { ok: true, message: saved.merged ? ALREADY_KNOWN : REMEMBERED };
    },
  };
}
