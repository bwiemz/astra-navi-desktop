import { ipcMain } from "electron";
import { z } from "zod";
import {
  ACTIVITY_UNDO_STATES,
  SNOOZE_CHOICES,
  type ActivityPage,
  type EverydayMethod,
  type EverydayResult,
  type OrderList,
  type ReminderList,
} from "../shared/everyday.ts";

/**
 * The Workbench's everyday pages: reminders, what she keeps watch on, what she did, and his
 * answer to a task's question. All of it is her daemon's; this only passes it on, from the
 * Workbench window alone.
 */
export interface EverydayIpcDeps {
  /** Her daemon's RPCs, in this process or in the background service the app is attached to. */
  readonly everydayCall?: (
    method: EverydayMethod,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly isAuthorizedSender: (event: Electron.IpcMainInvokeEvent) => boolean;
}

const UNAUTHORIZED: EverydayResult = { ok: false, message: "Unauthorized caller." };
const NOT_UNDERSTOOD: EverydayResult = { ok: false, message: "That did not work. Try again." };
const NO_ANSWER: EverydayResult = {
  ok: false,
  message: "Her background service did not answer. Try again in a moment.",
};

const id = z.string().min(1).max(200);
const result = z.object({ ok: z.boolean(), message: z.string() });
const reminders = z.object({
  ok: z.boolean(),
  reminders: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      dueAt: z.string(),
      daily: z.boolean(),
      usualTime: z.string().optional(),
    }),
  ),
});
const orders = z.object({
  ok: z.boolean(),
  orders: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      sentence: z.string(),
      endsAt: z.string(),
      lastCheckedAt: z.string().nullable(),
      paused: z.boolean(),
    }),
  ),
});
const activity = z.object({
  ok: z.boolean(),
  more: z.boolean(),
  entries: z.array(
    z.object({
      key: z.string(),
      at: z.string(),
      tool: z.string(),
      detail: z.string(),
      outcome: z.enum(["done", "skipped", "failed", "declined", "refused", "cancelled"]),
      asked: z.boolean(),
      by: z.enum(["her", "research", "mission", "user", "system"]),
      dryRun: z.boolean().optional(),
      undo: z
        .object({ id: z.string(), state: z.enum(ACTIVITY_UNDO_STATES) })
        .optional(),
    }),
  ),
});

export function createEverydayIpc(deps: EverydayIpcDeps): { registerIpc(): void } {
  /** Her daemon's answer when it is one of this shape; null for anything else. */
  async function ask<T>(
    method: EverydayMethod,
    params: Record<string, unknown>,
    shape: z.ZodType<T>,
  ): Promise<T | null> {
    try {
      const read = shape.safeParse(await deps.everydayCall?.(method, params));
      return read.success ? read.data : null;
    } catch {
      return null;
    }
  }

  function onAct<T>(
    channel: string,
    method: EverydayMethod,
    input: z.ZodType<T & Record<string, unknown>>,
  ): void {
    ipcMain.handle(channel, async (event, raw: unknown): Promise<EverydayResult> => {
      if (!deps.isAuthorizedSender(event)) return UNAUTHORIZED;
      const params = input.safeParse(raw);
      if (!params.success) return NOT_UNDERSTOOD;
      return (await ask(method, params.data, result)) ?? NO_ANSWER;
    });
  }

  return {
    registerIpc() {
      ipcMain.handle("everyday:reminders", async (event): Promise<ReminderList> => {
        const list = deps.isAuthorizedSender(event)
          ? await ask("reminders.list", {}, reminders)
          : null;
        return list ?? { ok: false, reminders: [] };
      });
      ipcMain.handle("everyday:orders", async (event): Promise<OrderList> => {
        const list = deps.isAuthorizedSender(event) ? await ask("orders.list", {}, orders) : null;
        return list ?? { ok: false, orders: [] };
      });
      ipcMain.handle("everyday:activity", async (event, limit: unknown): Promise<ActivityPage> => {
        const page = deps.isAuthorizedSender(event)
          ? await ask("activity.list", typeof limit === "number" ? { limit } : {}, activity)
          : null;
        return page ?? { ok: false, entries: [], more: false };
      });
      onAct(
        "everyday:reminder-snooze",
        "reminders.snooze",
        z.object({ id, by: z.enum(SNOOZE_CHOICES) }),
      );
      onAct("everyday:reminder-delete", "reminders.cancel", z.object({ id }));
      onAct("everyday:order-pause", "orders.setPaused", z.object({ id, paused: z.boolean() }));
      onAct("everyday:order-delete", "orders.cancel", z.object({ id }));
      onAct("everyday:activity-undo", "activity.undo", z.object({ id }));
      onAct("everyday:activity-undoing", "activity.undoing", z.object({ id }));
      onAct("everyday:question-answer", "question.answer", z.object({ id, allowed: z.boolean() }));
    },
  };
}
