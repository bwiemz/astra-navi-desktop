import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionLog, type ActionEntry } from "../src/core/actionLog.ts";
import { ApprovalDesk } from "../src/core/missionApproval.ts";
import type { MissionStep } from "../src/core/missionPlan/types.ts";
import type { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { taskStop } from "../src/core/missionWords.ts";
import { ReminderStore, type Reminder } from "../src/core/reminders.ts";
import { SnapshotUndoManager } from "../src/core/snapshotUndo.ts";
import { makeOrder, orderSentence, StandingOrders } from "../src/core/standingOrders.ts";
import { HerStore } from "../src/core/store.ts";
import {
  buildEverydayRpcHandlers,
  snoozedUntil,
  type EverydayRpcDeps,
} from "../src/daemon/handlers/everydayRpc.ts";
import type { ActivityPage } from "../src/shared/everyday.ts";

const CTX = { emitEvent: () => undefined };

function entry(change: Partial<ActionEntry>): ActionEntry {
  return {
    at: "2026-12-24T10:00:00.000Z",
    tool: "read_file",
    detail: "notes.txt",
    outcome: "done",
    asked: false,
    by: "her",
    ...change,
  };
}

describe("the everyday pages' own RPCs", () => {
  let dir: string;
  let stores: ReminderStore[];
  let logs: ActionLog[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-everyday-"));
    stores = [];
    logs = [];
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const store of stores) {
      store.stop();
      await store.flush();
    }
    // What a log was given last is still being written, into the folder that goes now.
    for (const log of logs) await log.flush();
    await rm(dir, { recursive: true, force: true });
  });

  function rpc(deps: Partial<EverydayRpcDeps>) {
    const handlers = buildEverydayRpcHandlers({
      getReminders: () => null,
      getStandingOrders: () => null,
      getActionLog: () => null,
      getSnapshotUndo: () => null,
      getApprovalDesk: () => null,
      getMemory: () => null,
      notesChanged: () => undefined,
      verifyHardwareApprovalGate: () => Promise.resolve(true),
      broadcast: () => undefined,
      ...deps,
    });
    return (method: keyof typeof handlers, params: Record<string, unknown> = {}): Promise<unknown> =>
      Promise.resolve(handlers[method](params, CTX));
  }

  function actionLog(file = "actions.jsonl"): ActionLog {
    const log = new ActionLog(join(dir, file));
    logs.push(log);
    return log;
  }

  function reminderStore(onDue: (reminder: Reminder) => void = () => undefined): ReminderStore {
    const store = new ReminderStore(join(dir, "reminders.json"), onDue);
    stores.push(store);
    return store;
  }

  describe("reminders", () => {
    it("lists what is coming, soonest first, and nothing else about them", async () => {
      const store = reminderStore();
      await store.add("water the plants", new Date(Date.now() + 2 * 3_600_000));
      await store.add("call home", new Date(Date.now() + 3_600_000));
      const list = (await rpc({ getReminders: () => store })("reminders.list")) as {
        ok: boolean;
        reminders: Record<string, unknown>[];
      };
      expect(list.ok).toBe(true);
      expect(list.reminders.map((item) => item["text"])).toEqual(["call home", "water the plants"]);
      expect(Object.keys(list.reminders[0] ?? {}).sort()).toEqual(["daily", "dueAt", "id", "text"]);
    });

    it("says the usual time of a daily one, also while it is put off this once", async () => {
      const store = reminderStore();
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      tomorrow.setHours(18, 0, 0, 0);
      const { id } = await store.add("water the plants", tomorrow, true);
      const call = rpc({ getReminders: () => store });
      const listed = async () =>
        ((await call("reminders.list")) as { reminders: { usualTime?: string; dueAt: string }[] }).reminders[0];
      expect(await listed()).toMatchObject({ usualTime: "18:00", dueAt: tomorrow.toISOString() });
      await call("reminders.snooze", { id, by: "10m" });
      tomorrow.setMinutes(10);
      expect(await listed()).toMatchObject({ usualTime: "18:00", dueAt: tomorrow.toISOString() });
    });

    it("keeps the one it could not delete, and says so", async () => {
      let full = false;
      const store = new ReminderStore(join(dir, "reminders.json"), () => undefined, {
        write: () => (full ? Promise.reject(new Error("ENOSPC")) : Promise.resolve()),
      });
      stores.push(store);
      const { id } = await store.add("lock up", new Date(Date.now() + 3_600_000), true);
      const usual = store.usualTime(id);
      full = true;
      const call = rpc({ getReminders: () => store });
      expect(await call("reminders.cancel", { id })).toEqual({
        ok: false,
        message: "That could not be saved, so nothing was changed.",
      });
      expect(store.list().map((item) => item.id)).toEqual([id]);
      expect(store.usualTime(id)).toBe(usual);
      full = false;
      expect(await call("reminders.cancel", { id })).toMatchObject({ ok: true });
      expect(store.list()).toEqual([]);
    });

    it("says it could not read them, which is not the same as none", async () => {
      expect(await rpc({})("reminders.list")).toEqual({ ok: false, reminders: [] });
      expect(await rpc({ getReminders: () => reminderStore() })("reminders.list")).toEqual({
        ok: true,
        reminders: [],
      });
    });

    it("tells a page that shows them of each change: set, put off, said and deleted", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      let changes = 0;
      const seen: string[][] = [];
      const said: string[] = [];
      const store: ReminderStore = new ReminderStore(join(dir, "reminders.json"), (due) => said.push(due.text), {
        write: () => Promise.resolve(),
        onChange: () => {
          changes += 1;
          seen.push(store.list().map((item) => item.text));
        },
      });
      stores.push(store);
      await store.start();
      expect(changes, "reading them is no change").toBe(0);
      const { id } = await store.add("take the pills", new Date(Date.now() + 20_000));
      await store.add("lock up", new Date(Date.now() + 600_000));
      await vi.advanceTimersByTimeAsync(0);
      expect(seen).toEqual([["take the pills"], ["take the pills", "lock up"]]);
      await rpc({ getReminders: () => store })("reminders.snooze", { id, by: "10m" });
      await vi.advanceTimersByTimeAsync(0);
      expect(seen.at(-1)).toEqual(["lock up", "take the pills"]);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(said).toEqual(["lock up"]);
      expect(seen.at(-1), "one that was said leaves the list").toEqual(["take the pills"]);
      await store.cancel(id);
      await vi.advanceTimersByTimeAsync(0);
      expect(seen.at(-1)).toEqual([]);
      expect(changes).toBe(5);
    });

    it("tells of one that was said also when the list could not be saved", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      let full = false;
      let left: string[] | null = null;
      const store: ReminderStore = new ReminderStore(join(dir, "reminders.json"), () => undefined, {
        write: () => (full ? Promise.reject(new Error("ENOSPC")) : Promise.resolve()),
        onChange: () => {
          left = store.list().map((item) => item.text);
        },
      });
      stores.push(store);
      await store.start();
      await store.add("take the pills", new Date(Date.now() + 1_000));
      full = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(left).toEqual([]);
    });

    it("puts one off from when it was due, or from now when that is over", () => {
      const now = new Date(2026, 11, 24, 12, 0, 0);
      const due = new Date(2026, 11, 24, 15, 0, 0).toISOString();
      expect(snoozedUntil(due, "10m", now)).toEqual(new Date(2026, 11, 24, 15, 10, 0));
      expect(snoozedUntil(due, "1h", now)).toEqual(new Date(2026, 11, 24, 16, 0, 0));
      expect(snoozedUntil(due, "1d", now)).toEqual(new Date(2026, 11, 25, 15, 0, 0));
      const late = new Date(2026, 11, 24, 9, 0, 0).toISOString();
      expect(snoozedUntil(late, "10m", now)).toEqual(new Date(2026, 11, 24, 12, 10, 0));
    });

    it("moves and deletes the one that was named, and says when it is gone", async () => {
      const store = reminderStore();
      const keep = await store.add("keep me", new Date(Date.now() + 3_600_000));
      const { id, dueAt } = await store.add("call home", new Date(Date.now() + 7_200_000));
      const call = rpc({ getReminders: () => store });
      expect(await call("reminders.snooze", { id, by: "1h" })).toMatchObject({ ok: true });
      const moved = store.list().find((item) => item.id === id);
      expect(Date.parse(moved?.dueAt ?? "")).toBe(Date.parse(dueAt) + 3_600_000);

      expect(await call("reminders.snooze", { id, by: "a week" })).toMatchObject({ ok: false });
      expect(await call("reminders.cancel", { id })).toMatchObject({ ok: true });
      expect(await call("reminders.cancel", { id })).toMatchObject({ ok: false });
      expect(await call("reminders.snooze", { id, by: "1h" })).toMatchObject({ ok: false });
      expect(store.list().map((item) => item.id)).toEqual([keep.id]);
    });

    it("puts a daily one off this once: past midnight, and still back that same evening", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      vi.setSystemTime(new Date(2026, 11, 24, 22, 0, 0));
      const due: string[] = [];
      const store = reminderStore((reminder) => due.push(reminder.dueAt));
      await store.start();
      const { id } = await store.add("lock the door", new Date(2026, 11, 24, 23, 30, 0), true);
      expect(
        await rpc({ getReminders: () => store })("reminders.snooze", { id, by: "1h" }),
      ).toMatchObject({ ok: true });

      await vi.advanceTimersByTimeAsync(2 * 3_600_000 + 31 * 60_000);
      expect(due).toEqual([new Date(2026, 11, 25, 0, 30, 0).toISOString()]);
      expect(store.list()[0]?.dueAt).toBe(new Date(2026, 11, 25, 23, 30, 0).toISOString());
    });

    it("a daily one that he moves for good keeps its new time", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      vi.setSystemTime(new Date(2026, 11, 24, 8, 0, 0));
      const store = reminderStore();
      await store.start();
      const { id } = await store.add("vitamins", new Date(2026, 11, 24, 9, 0, 0), true);
      await store.reschedule(id, { due: new Date(2026, 11, 24, 10, 0, 0) });
      await vi.advanceTimersByTimeAsync(2 * 3_600_000 + 60_000);
      expect(store.list()[0]?.dueAt).toBe(new Date(2026, 11, 25, 10, 0, 0).toISOString());
    });
  });

  describe("what she keeps watch on", () => {
    const order = (change: { everyMinutes?: number; repeat?: boolean } = {}) => {
      const made = makeOrder(
        { title: "disk nearly full", command: "df -h /", tellWhen: "above", value: "90", ...change },
        [],
        new Date(),
      );
      if ("problem" in made) throw new Error(made.problem);
      return made.order;
    };

    it("reads as a sentence", () => {
      expect(orderSentence(order({ everyMinutes: 30 }))).toBe(
        "Every 30 minutes she runs `df -h /` on this PC and tells you once the number in the answer goes above 90.",
      );
      expect(orderSentence(order({ everyMinutes: 60, repeat: true }))).toContain("Every hour she");
      expect(orderSentence(order({ everyMinutes: 60, repeat: true }))).toContain(
        "tells you each time",
      );
      expect(orderSentence(order({ everyMinutes: 1440 }))).toContain("Once a day she");
    });

    it("pauses, goes on and is deleted by its id", async () => {
      const orders = new StandingOrders(join(dir, "orders.json"), {
        read: () => Promise.resolve({ ok: true, text: "10" }),
        onNews: () => undefined,
      });
      const kept = order();
      await orders.add(kept);
      const call = rpc({ getStandingOrders: () => orders });
      expect(await call("orders.setPaused", { id: kept.id, paused: true })).toMatchObject({
        ok: true,
      });
      expect(await call("orders.list")).toMatchObject({
        ok: true,
        orders: [{ id: kept.id, paused: true, endsAt: kept.expiresAt }],
      });
      expect(await call("orders.setPaused", { id: kept.id, paused: "no" })).toMatchObject({
        ok: false,
      });
      expect(await call("orders.setPaused", { id: kept.id, paused: false })).toMatchObject({
        ok: true,
      });
      expect(orders.list()[0]?.paused).toBe(false);
      expect(await call("orders.cancel", { id: kept.id })).toMatchObject({ ok: true });
      expect(await call("orders.setPaused", { id: kept.id, paused: true })).toMatchObject({
        ok: false,
      });
      expect(await call("orders.list")).toEqual({ ok: true, orders: [] });
    });
  });

  it("tells a page that shows them of each change to a watch, and of each look", async () => {
    let now = Date.now();
    for (const saved of ["her.db", "a file of its own"]) {
      const store = saved === "her.db" ? new HerStore(join(dir, saved)) : undefined;
      try {
        const seen: string[] = [];
        const orders: StandingOrders = new StandingOrders(join(dir, "orders.json"), {
          ...(store ? { store } : {}),
          read: () => Promise.resolve({ ok: true, text: "10" }),
          onNews: () => undefined,
          now: () => new Date(now),
          onChange: () => {
            const [first] = orders.list();
            seen.push(first ? `${first.paused ? "paused" : "watching"} ${first.lastCheckedAt}` : "none");
          },
        });
        await orders.ensureLoaded();
        const made = makeOrder({ title: "disk", command: "df -h /", tellWhen: "above", value: "90" }, [], new Date(now));
        if ("problem" in made) throw new Error(made.problem);
        const at = (): string => new Date(now).toISOString();
        const looked = at();
        await orders.add(made.order);
        await orders.setPaused(made.order.id, true);
        await orders.setPaused(made.order.id, true);
        await orders.setPaused(made.order.id, false);
        now += 3_600_000;
        await orders.tick();
        await orders.whenQuiet();
        await orders.cancel(made.order.id);
        expect(seen, saved).toEqual([
          `watching ${looked}`,
          `paused ${looked}`,
          `watching ${looked}`,
          `watching ${at()}`,
          "none",
        ]);
      } finally {
        store?.close();
      }
    }
  });

  it("leaves a watch as it was when a change to it could not be saved", async () => {
    const store = new HerStore(join(dir, "her.db"));
    try {
      const orders = new StandingOrders(join(dir, "orders.json"), {
        store,
        read: () => Promise.resolve({ ok: true, text: "10" }),
        onNews: () => undefined,
      });
      const ids: string[] = [];
      for (const title of ["first", "second"]) {
        const made = makeOrder({ title, command: "df -h /", tellWhen: "above", value: "90" }, [], new Date());
        if ("problem" in made) throw new Error(made.problem);
        await orders.add(made.order);
        ids.push(made.order.id);
      }
      const [id] = ids;
      const call = rpc({ getStandingOrders: () => orders });
      const said = { ok: false, message: "That could not be saved, so nothing was changed." };
      const saving = vi.spyOn(store, "together").mockImplementation(() => {
        throw new Error("database or disk is full");
      });
      expect(await call("orders.setPaused", { id, paused: true })).toEqual(said);
      expect(await call("orders.cancel", { id })).toEqual(said);
      expect(orders.list().map((order) => [order.id, order.paused])).toEqual(ids.map((one) => [one, false]));
      saving.mockRestore();
      expect(await call("orders.setPaused", { id, paused: true })).toMatchObject({ ok: true });
      expect(orders.list()[0]?.paused).toBe(true);
      expect(await call("orders.cancel", { id })).toMatchObject({ ok: true });
      expect(orders.list().map((order) => order.id)).toEqual([ids[1]]);
    } finally {
      store.close();
    }
  });

  describe("what she did", () => {
    async function withOneChange() {
      const home = join(dir, "home");
      await mkdir(home, { recursive: true });
      const log = actionLog();
      const undo = new SnapshotUndoManager({
        snapshotRoot: join(dir, "snapshots"),
        unsealedForTestsOnly: true,
        enableNativeSnapshots: false,
        home,
        actionLog: log,
      });
      const file = join(home, "list.txt");
      await writeFile(file, "before");
      const taken = await undo.capturePreChange({
        tool: "write_file",
        paths: [file],
        reason: "write list.txt",
        workspace: home,
      });
      await writeFile(file, "after");
      await undo.recordPostChange(taken.snapshotId);
      log.add(entry({ tool: "write_file", detail: file, snapshotId: taken.snapshotId }));
      return { log, undo, file, snapshotId: taken.snapshotId };
    }

    it("shows her record newest first, a page at a time, and says when there is more", async () => {
      const log = actionLog();
      for (let n = 1; n <= 5; n += 1) log.add(entry({ detail: `file ${n}` }));
      const call = rpc({ getActionLog: () => log });
      const page = (await call("activity.list", { limit: 2 })) as {
        entries: { detail: string; undo?: unknown }[];
        more: boolean;
      };
      expect(page.entries.map((item) => item.detail)).toEqual(["file 5", "file 4"]);
      expect(page.more).toBe(true);
      expect(page.entries.every((item) => item.undo === undefined)).toBe(true);
      expect(await call("activity.list", { limit: 50 })).toMatchObject({ more: false });
      expect(await rpc({})("activity.list")).toEqual({ ok: false, entries: [], more: false });
      // What is still being written would keep the folder from being removed.
      await log.flush();
    });

    it("offers undo only where a copy from before is kept, once, and does it", async () => {
      const { log, undo, file, snapshotId } = await withOneChange();
      const call = rpc({ getActionLog: () => log, getSnapshotUndo: () => undo });
      expect(await call("activity.list")).toMatchObject({
        entries: [{ tool: "write_file", undo: { id: snapshotId, state: "possible" } }],
      });
      expect(await call("activity.undo", { id: snapshotId })).toEqual({
        ok: true,
        message: "Undone. One file is as before.",
      });
      expect(await readFile(file, "utf8")).toBe("before");
      const after = (await call("activity.list")) as { entries: { tool: string; undo?: unknown }[] };
      expect(after.entries.find((item) => item.tool === "write_file")?.undo).toEqual({
        id: snapshotId,
        state: "undone",
      });
      expect(after.entries.find((item) => item.tool === "snapshot_undo")?.undo).toBeUndefined();
    });

    it("leaves a file alone that he changed since, and says so", async () => {
      const { log, undo, file, snapshotId } = await withOneChange();
      await writeFile(file, "his own words");
      const call = rpc({ getActionLog: () => log, getSnapshotUndo: () => undo });
      expect(await call("activity.undo", { id: snapshotId })).toEqual({
        ok: false,
        message: "Nothing was undone: the files were changed again since then.",
      });
      expect(await readFile(file, "utf8")).toBe("his own words");
    });

    it("says what is not as before when only some of it could be put back", async () => {
      const { log, undo, file } = await withOneChange();
      const other = join(dir, "home", "other.txt");
      await writeFile(other, "before");
      const { snapshotId } = await undo.capturePreChange({
        tool: "run_command",
        paths: [file, other],
        leftOut: [{ path: join(dir, "home", "link"), reason: "It is a link." }],
        reason: "tidy",
        workspace: join(dir, "home"),
      });
      await writeFile(file, "changed");
      await writeFile(other, "changed");
      await undo.recordPostChange(snapshotId);
      await writeFile(other, "his");
      log.add(entry({ tool: "run_command", detail: "tidy", snapshotId }));
      const call = rpc({ getActionLog: () => log, getSnapshotUndo: () => undo });
      expect(await call("activity.undo", { id: snapshotId })).toEqual({
        ok: false,
        message:
          'Only partly undone: 1 put back. Not as before: "other.txt" (changed again since then), "link" (there was no copy of it).',
      });
      expect(await readFile(file, "utf8")).toBe("after");
      expect(await readFile(other, "utf8")).toBe("his");
      // The rest of it is still there to be undone, and it is not called taken back.
      expect(await call("activity.list")).toMatchObject({
        entries: expect.arrayContaining([
          expect.objectContaining({ detail: "tidy", undo: { id: snapshotId, state: "partly" } }),
        ]),
      });
      await writeFile(other, "changed");
      expect(await call("activity.undo", { id: snapshotId })).toEqual({
        ok: false,
        message:
          'Only partly undone: 1 put back. Not as before: "link" (there was no copy of it).',
      });
      expect(await readFile(other, "utf8")).toBe("before");
      // The link will never be: nothing more is offered, and it is not called taken back.
      const now = { state: "undoneInPart", id: snapshotId };
      expect(await call("activity.list")).toMatchObject({
        entries: expect.arrayContaining([expect.objectContaining({ detail: "tidy", undo: now })]),
      });
      expect(await call("activity.undo", { id: snapshotId })).toEqual({
        ok: false,
        message: 'Nothing was undone. Not as before: "link" (there was no copy of it).',
      });
    });

    it("offers no undo any more where nothing could be put back, and nothing ever can", async () => {
      const { log, undo, file } = await withOneChange();
      const { snapshotId } = await undo.capturePreChange({
        tool: "run_command",
        paths: [file],
        leftOut: [{ path: join(dir, "home", "link"), reason: "It is a link." }],
        reason: "tidy",
        workspace: join(dir, "home"),
      });
      await undo.recordPostChange(snapshotId);
      log.add(entry({ tool: "run_command", detail: "tidy", snapshotId }));
      const call = rpc({ getActionLog: () => log, getSnapshotUndo: () => undo });
      const row = async (): Promise<unknown> =>
        ((await call("activity.list")) as ActivityPage).entries.find((e) => e.detail === "tidy");
      expect(await row()).toMatchObject({ undo: { state: "possible" } });
      await call("activity.undo", { id: snapshotId });
      expect(await row()).not.toHaveProperty("undo");
    });

    it("says how far an undo is, that it was cut off, and finishes it at the next press", async () => {
      const { log, undo, file } = await withOneChange();
      const two = [file, join(dir, "home", "other.txt")];
      for (const path of two) await writeFile(path, "before");
      const { snapshotId } = await undo.capturePreChange({
        tool: "run_command",
        paths: two,
        reason: "tidy",
        workspace: join(dir, "home"),
      });
      for (const path of two) await writeFile(path, "after");
      await undo.recordPostChange(snapshotId);
      log.add(entry({ tool: "run_command", detail: "tidy", snapshotId }));
      const call = rpc({ getActionLog: () => log, getSnapshotUndo: () => undo });
      const row = async (from = call): Promise<unknown> =>
        ((await from("activity.list")) as ActivityPage).entries.find((e) => e.detail === "tidy")?.undo;
      expect(await call("activity.undoing", { id: snapshotId })).toEqual({ ok: false, message: "" });

      let far: unknown;
      let closed: Promise<void> | undefined;
      const result = await undo.undo(snapshotId, {
        onProgress: () => {
          far ??= call("activity.undoing", { id: snapshotId });
          closed ??= undo.stopUndoing();
        },
      });
      await closed;
      expect(result.stopped).toBe("cutOff");
      expect(await far).toEqual({ ok: true, message: "Putting back 1 of 2" });
      expect(await row()).toEqual({ id: snapshotId, state: "cutOff" });

      const next = new SnapshotUndoManager({
        unsealedForTestsOnly: true,
        snapshotRoot: join(dir, "snapshots"),
        home: join(dir, "home"),
        enableNativeSnapshots: false,
      });
      const again = rpc({ getActionLog: () => log, getSnapshotUndo: () => next });
      expect(await row(again)).toEqual({ id: snapshotId, state: "cutOff" });
      const last = vi.spyOn(next, "undoing").mockReturnValue({ done: 1, total: 2 });
      expect(await row(again)).toEqual({ id: snapshotId, state: "underWay" });
      last.mockRestore();
      expect(await again("activity.undo", { id: snapshotId })).toEqual({
        ok: true,
        message: "Undone. 2 files are as before.",
      });
      for (const path of two) expect(await readFile(path, "utf8")).toBe("before");
    });

    it("undoes nothing that is not on her record", async () => {
      const { undo, file, snapshotId } = await withOneChange();
      const empty = actionLog("other.jsonl");
      const call = rpc({ getActionLog: () => empty, getSnapshotUndo: () => undo });
      expect(await call("activity.undo", { id: snapshotId })).toMatchObject({ ok: false });
      expect(await call("activity.undo", { id: "../../etc" })).toMatchObject({ ok: false });
      expect(await readFile(file, "utf8")).toBe("after");
    });
  });

  describe("her notes, for a window that is not on her own computer", () => {
    it("lists them and leaves out what his privacy rules hide", async () => {
      const memory = new MemoryStore(join(dir, "memory.json"));
      await memory.load();
      const seen = await memory.save({ kind: "fact", text: "The router stands in the hall." });
      const hidden = await memory.save({ kind: "fact", text: "A private thing." });
      const list = async (): Promise<string[]> => {
        const answer = (await rpc({ getMemory: () => memory })("memory.list")) as {
          ok: boolean;
          memories: { id: string }[];
        };
        expect(answer.ok).toBe(true);
        return answer.memories.map((note) => note.id);
      };
      expect((await list()).sort()).toEqual([seen.memory.id, hidden.memory.id].sort());
      memory.setExclusionPolicy({
        isMemoryExcluded: (note: { id?: string }) => note.id === hidden.memory.id,
      } as unknown as ExclusionPolicy);
      expect(await list()).toEqual([seen.memory.id]);
      expect(await rpc({})("memory.list")).toEqual({ ok: false, memories: [] });
    });

    it("adds one, says when she knew it already, and refuses an empty one or an unknown kind", async () => {
      const memory = new MemoryStore(join(dir, "memory.json"));
      await memory.load();
      let told = 0;
      const call = rpc({ getMemory: () => memory, notesChanged: () => (told += 1) });
      expect(await call("memory.add", { kind: "fact", text: "The bin goes out on Tuesday." })).toMatchObject({ ok: true });
      expect(memory.all().map((note) => note.text)).toEqual(["The bin goes out on Tuesday."]);
      expect(told, "she must read her notes again").toBe(1);
      expect(await call("memory.add", { kind: "fact", text: "The bin goes out on Tuesday." })).toMatchObject({ ok: true });
      expect(memory.all()).toHaveLength(1);
      expect(await call("memory.add", { kind: "fact", text: "  " })).toMatchObject({ ok: false });
      expect(await call("memory.add", { kind: "skill", text: "x" })).toMatchObject({ ok: false });
      expect(memory.all()).toHaveLength(1);
    });
  });

  describe("his answer to a task's question", () => {
    const step: MissionStep = {
      title: "Copy the photos",
      where: "here",
      whereName: "this PC",
      command: "cp -r photos /mnt/backup",
      state: "asking",
      retries: 0,
      tried: 0,
      output: "",
      finishedAt: null,
      approved: null,
    } as unknown as MissionStep;

    function put(sensitive: boolean) {
      const desk = new ApprovalDesk({ showAtPc: () => new Promise(() => undefined) });
      const answered = desk.ask(
        {
          mission: { id: "m-1", title: "Photos", steps: [step, step] },
          step,
          index: 0,
          reason: "It writes files.",
          sensitive,
        } as unknown as Parameters<ApprovalDesk["ask"]>[0],
        new AbortController().signal,
      );
      const id = desk.allCards()[0]?.id ?? "";
      return { desk, answered, id };
    }

    it("goes to the question he was shown, yes or no, and only once", async () => {
      for (const allowed of [true, false]) {
        const { desk, answered, id } = put(false);
        const told: string[] = [];
        const call = rpc({ getApprovalDesk: () => desk, broadcast: (event) => told.push(event) });
        expect(await call("question.answer", { id: "another", allowed })).toMatchObject({
          ok: false,
        });
        expect(await call("question.answer", { id, allowed: "yes" })).toMatchObject({ ok: false });
        expect(desk.allCards()).toHaveLength(1);
        expect(await call("question.answer", { id, allowed })).toMatchObject({ ok: true });
        expect(await answered).toEqual({ allowed, by: { from: "pc" } });
        expect(told).toContain("approval:answered");
        expect(await call("question.answer", { id, allowed })).toMatchObject({ ok: false });
      }
    });

    it("needs his security key for a yes to a sensitive step, not for a no", async () => {
      const refused = put(true);
      const verifyHardwareApprovalGate = vi.fn(() => Promise.resolve(false));
      const call = rpc({ getApprovalDesk: () => refused.desk, verifyHardwareApprovalGate });
      expect(await call("question.answer", { id: refused.id, allowed: true })).toMatchObject({
        ok: false,
      });
      expect(refused.desk.allCards()).toHaveLength(1);
      expect(verifyHardwareApprovalGate).toHaveBeenCalledWith(refused.id);
      expect(await call("question.answer", { id: refused.id, allowed: false })).toMatchObject({
        ok: true,
      });
      expect(await refused.answered).toMatchObject({ allowed: false });
    });
  });
});

describe("why a task stands still", () => {
  const stopped = (change: { note?: string; state?: string; output?: string } = {}) =>
    taskStop({
      state: "blocked",
      note: change.note ?? null,
      steps:
        change.state === undefined
          ? []
          : ([{ state: "done", output: "" }, { state: change.state, output: change.output ?? "" }] as
              unknown as MissionStep[]),
    });

  it("says nothing while it runs, waits for an answer or is over", () => {
    for (const state of ["planned", "awaiting_approval", "running", "completed", "cancelled"]) {
      expect(
        taskStop({ state: state as "running", note: "x", steps: [] }),
      ).toBeNull();
    }
  });

  it("tells a pause from a failure", () => {
    expect(stopped({ note: "Paused from Mission Control." })).toMatchObject({
      kind: "paused",
      name: "Paused",
    });
    expect(stopped({ state: "failed", output: "boom" })).toMatchObject({
      kind: "trouble",
      name: "Did not work",
      button: "Try again",
    });
  });

  it("names the cause it knows, in everyday words, and never the program's own", () => {
    expect(
      stopped({ state: "failed", output: "cp: write error: No space left on device" })?.sentence,
    ).toBe("There is no room left on the disk.");
    expect(
      stopped({ state: "failed", output: "bash: ffmpeg: command not found" })?.sentence,
    ).toContain("not there");
    expect(stopped({ state: "failed", output: "rm: Permission denied" })?.sentence).toContain(
      "did not let her",
    );
    const other = stopped({ state: "failed", output: "segfault at 0x0 secret-token-123" });
    expect(JSON.stringify(other)).not.toContain("0x0");
    expect(JSON.stringify(other)).not.toContain("secret-token");
  });

  it("tells his no from a rule's no, and an interrupted step from both", () => {
    expect(stopped({ state: "refused", note: "You said no to step 2 of …" })).toMatchObject({
      kind: "paused",
      name: "Stopped",
    });
    expect(stopped({ state: "refused", note: "Step 2 … is not allowed: …" })).toMatchObject({
      kind: "trouble",
    });
    expect(
      stopped({ state: "interrupted", note: 'She was closed while "Copy" was running, so …' }),
    ).toMatchObject({ name: "Interrupted", sentence: expect.stringContaining("Astra Navi was closed") });
    // His own pause in the middle of a step: she was not closed, and nothing went wrong.
    expect(stopped({ state: "interrupted", note: "Paused from Mission Control." })).toMatchObject({
      kind: "paused",
      name: "Paused",
      sentence: "She was stopped in the middle of this step, so how far it got is not known.",
    });
  });
});
