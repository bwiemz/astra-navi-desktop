import type { ActionEntry } from "../core/actionLog.ts";

/** What the everyday pages of the Workbench read from her daemon and ask of it. */

/** Her daemon's RPCs behind these pages. */
export type EverydayMethod =
  | "question.answer"
  | "reminders.list"
  | "reminders.snooze"
  | "reminders.cancel"
  | "orders.list"
  | "orders.setPaused"
  | "orders.cancel"
  | "activity.list"
  | "activity.undo"
  | "activity.undoing"
  | "memory.list"
  | "memory.add"
  | "memory.edit"
  | "memory.forget";

export interface EverydayResult {
  readonly ok: boolean;
  readonly message: string;
}

/** By how much a reminder is put off: ten minutes, an hour, the same time tomorrow. */
export const SNOOZE_CHOICES = ["10m", "1h", "1d"] as const;
export type SnoozeChoice = (typeof SNOOZE_CHOICES)[number];

export interface ReminderItem {
  readonly id: string;
  readonly text: string;
  /** When it comes next, which for a daily one that was put off is not its usual time. */
  readonly dueAt: string;
  readonly daily: boolean;
  /** For a daily one, "HH:MM". Missing from a background service of an older version. */
  readonly usualTime?: string;
}

/** `ok` is false when they could not be read, which is not the same as there being none. */
export interface ReminderList {
  readonly ok: boolean;
  readonly reminders: readonly ReminderItem[];
}

/** Something she keeps watch on: a look every so often, and word when a thing comes true. */
export interface OrderItem {
  readonly id: string;
  readonly title: string;
  /** How often, what she looks at and when she speaks, as one sentence. */
  readonly sentence: string;
  /** It ends by itself after a week at most. */
  readonly endsAt: string;
  readonly lastCheckedAt: string | null;
  readonly paused: boolean;
}

export interface OrderList {
  readonly ok: boolean;
  readonly orders: readonly OrderItem[];
}

/** How many entries of her record come at first, and the most that are ever kept and shown. */
export const ACTIVITY_PAGE = 100;
export const MAX_ACTIVITY = 3_000;

/**
 * `underWay`: it is being taken back right now. `cutOff`: that was broken off, and the next try
 * goes on from there. `partly`: some of it is back, and the rest can be tried again.
 * `undoneInPart`: some of it is back, and the rest never can be.
 */
export const ACTIVITY_UNDO_STATES = [
  "possible",
  "underWay",
  "cutOff",
  "partly",
  "undoneInPart",
  "undone",
] as const;
export type ActivityUndoState = (typeof ACTIVITY_UNDO_STATES)[number];

export interface ActivityEntry {
  readonly key: string;
  readonly at: string;
  readonly tool: string;
  /** What exactly, as her record keeps it: a command, a file, a search. */
  readonly detail: string;
  readonly outcome: ActionEntry["outcome"];
  readonly asked: boolean;
  readonly by: ActionEntry["by"];
  readonly dryRun?: boolean;
  /** There, when a copy from before the change is kept. */
  readonly undo?: { readonly id: string; readonly state: ActivityUndoState };
}

export interface ActivityPage {
  readonly ok: boolean;
  readonly entries: readonly ActivityEntry[];
  readonly more: boolean;
}

export interface EverydayBridge {
  listReminders(): Promise<ReminderList>;
  snoozeReminder(id: string, by: SnoozeChoice): Promise<EverydayResult>;
  deleteReminder(id: string): Promise<EverydayResult>;
  listOrders(): Promise<OrderList>;
  setOrderPaused(id: string, paused: boolean): Promise<EverydayResult>;
  deleteOrder(id: string): Promise<EverydayResult>;
  listActivity(limit: number): Promise<ActivityPage>;
  undoActivity(id: string): Promise<EverydayResult>;
  /** How far the undo of this change is, in words; `ok` is false when none is at work. */
  undoingActivity(id: string): Promise<EverydayResult>;
  /** His answer to the question he was shown, by its own id: never to another one. */
  answerQuestion(id: string, allowed: boolean): Promise<EverydayResult>;
}
