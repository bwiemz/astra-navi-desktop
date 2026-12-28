import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import type { MissionControlM4Snapshot } from "../src/main/missionControlIpc.ts";
import { ACTIVITY_UNDO_STATES, type EverydayMethod } from "../src/shared/everyday.ts";

/**
 * Between the Workbench page and her daemon: only the Workbench window is answered, only what is
 * well formed is passed on, and an app attached to her background service reads and changes the
 * notes that live there.
 */

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, fn: Handler) => void handlers.set(channel, fn) },
}));

interface Said {
  ok: boolean;
  message: string;
}
const HIS_WINDOW = { sender: { id: 1 } };
const ANOTHER = { sender: { id: 2 } };
const isAuthorizedSender = (event: unknown): boolean => event === HIS_WINDOW;

let calls: { method: EverydayMethod; params: Record<string, unknown> }[];
let answer: (method: EverydayMethod) => unknown;
const everydayCall = (method: EverydayMethod, params: Record<string, unknown>): Promise<unknown> => {
  calls.push({ method, params });
  return Promise.resolve().then(() => answer(method));
};

async function ask<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`Nothing answers ${channel}`);
  return (await handler(HIS_WINDOW, ...args)) as T;
}

beforeEach(() => {
  handlers.clear();
  calls = [];
  answer = () => ({ ok: true, message: "Done." });
});

describe("the everyday pages' channels", () => {
  beforeEach(async () => {
    const { createEverydayIpc } = await import("../src/main/everydayIpc.ts");
    createEverydayIpc({ everydayCall, isAuthorizedSender }).registerIpc();
  });

  it("answers the Workbench window and no other", async () => {
    for (const [channel, input] of [
      ["everyday:question-answer", { id: "a", allowed: true }],
      ["everyday:reminder-delete", { id: "a" }],
      ["everyday:order-pause", { id: "a", paused: true }],
      ["everyday:activity-undo", { id: "a" }],
      ["everyday:activity-undoing", { id: "a" }],
      ["everyday:activity", 60],
      ["everyday:reminders", undefined],
      ["everyday:orders", undefined],
    ] as const) {
      const said = (await handlers.get(channel)?.(ANOTHER, input)) as { ok: boolean };
      expect(said.ok, channel).toBe(false);
    }
    expect(calls).toEqual([]);
    expect(await ask<Said>("everyday:question-answer", { id: "a", allowed: false })).toEqual({
      ok: true,
      message: "Done.",
    });
    expect(calls).toEqual([{ method: "question.answer", params: { id: "a", allowed: false } }]);
  });

  it("passes on nothing that is not well formed", async () => {
    for (const [channel, input] of [
      ["everyday:question-answer", { id: "a" }],
      ["everyday:question-answer", { id: "a", allowed: "yes" }],
      ["everyday:question-answer", { id: "", allowed: true }],
      ["everyday:reminder-snooze", { id: "a", by: "2y" }],
      ["everyday:activity-undo", "a"],
    ] as const) {
      expect((await ask<Said>(channel, input)).ok, `${channel} ${JSON.stringify(input)}`).toBe(false);
    }
    expect(calls).toEqual([]);
  });

  it("lets her record through with every state an undo can be in", async () => {
    const entries = ACTIVITY_UNDO_STATES.map((state) => ({
      key: state,
      at: "2026-12-01T10:00:00.000Z",
      tool: "write_file",
      detail: "a.txt",
      outcome: "done",
      asked: true,
      by: "her",
      undo: { id: `snap-${state}`, state },
    }));
    answer = () => ({ ok: true, entries, more: false });
    expect(await ask("everyday:activity", 60)).toEqual({ ok: true, entries, more: false });
  });

  it("says so when she does not answer, or answers something else, instead of showing an empty list as true", async () => {
    answer = () => {
      throw new Error("gone");
    };
    expect(await ask<Said>("everyday:reminder-delete", { id: "a" })).toMatchObject({
      ok: false,
      message: expect.stringMatching(/did not answer/),
    });
    expect(await ask("everyday:reminders")).toEqual({ ok: false, reminders: [] });
    answer = () => ({ ok: true, reminders: [{ id: 7 }], orders: "none" });
    expect(await ask("everyday:reminders")).toEqual({ ok: false, reminders: [] });
    expect(await ask("everyday:orders")).toEqual({ ok: false, orders: [] });
    expect(await ask("everyday:activity", 60)).toEqual({ ok: false, entries: [], more: false });
  });
});

describe("her notes, while she runs in the background service", () => {
  let dir: string;
  let tasksAway: boolean;
  let missionAction: (id: string, action: string) => Promise<unknown>;
  const note = {
    id: "m1",
    kind: "fact",
    text: "The router stands in the hall.",
    points: [],
    tags: [],
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    hits: 2,
    pinned: false,
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-attached-notes-"));
    tasksAway = false;
    missionAction = () => Promise.reject(new Error("connect ENOENT /run/her.sock"));
    const { createMissionControlIpc } = await import("../src/main/missionControlIpc.ts");
    createMissionControlIpc({
      appOrigin: "astranavi://app",
      config: new ConfigStore(join(dir, "config.json")),
      dataDir: () => dir,
      workspaceDir: dir,
      board: () => null,
      approvalDesk: () => null,
      memoryStore: () => null,
      episodic: () => null,
      orders: () => null,
      skills: () => null,
      traces: new TraceKeeper(5),
      recall: () => null,
      brain: () => null,
      attachedClient: () =>
        ({
          listMissions: () =>
            tasksAway
              ? Promise.reject(new Error("connect ENOENT /run/her.sock"))
              : Promise.resolve({ missions: [], pendingApprovals: [] }),
          missionAction: (id: string, action: string) => missionAction(id, action),
          getMissionInbox: () => Promise.resolve({ inbox: null }),
        }) as never,
      everydayCall,
      isAuthorizedSender,
    }).registerIpc();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("shows them, and says which lists could not be read instead of passing them off as empty", async () => {
    answer = () => ({ ok: true, memories: [note] });
    const read = await ask<MissionControlM4Snapshot>("mc:snapshot");
    expect(read.memories).toEqual([note]);
    expect(read.unread).toBeUndefined();
    answer = () => ({ ok: true, memories: [] });
    expect((await ask<MissionControlM4Snapshot>("mc:snapshot")).unread, "none is an answer").toBeUndefined();
    answer = () => ({ ok: true, memories: [{ ...note, text: 5 }] });
    expect(await ask<MissionControlM4Snapshot>("mc:snapshot")).toMatchObject({
      memories: [],
      unread: ["memories"],
    });
    tasksAway = true;
    expect((await ask<MissionControlM4Snapshot>("mc:snapshot")).unread).toEqual(["missions", "memories"]);
  });

  it("says in his words what came of a task's button, also when she can't be reached", async () => {
    expect(await ask<Said>("mc:mission-action", "t1", "pause")).toEqual({
      ok: false,
      message: "Her tasks can't be reached right now. Try again in a moment.",
    });
    missionAction = () => Promise.resolve({ ok: true, message: "She goes on." });
    expect(await ask<Said>("mc:mission-action", "t1", "resume")).toEqual({ ok: true, message: "She goes on." });
  });

  it("corrects, keeps and forgets a note there, and says what became of it", async () => {
    answer = () => note;
    expect(await ask<Said>("mc:memory-upsert", { id: "m1", kind: "fact", text: " In the attic. " })).toEqual({
      ok: true,
      message: "Corrected.",
    });
    expect((await ask<Said>("mc:memory-pin", "m1", true)).ok).toBe(true);
    answer = () => ({ removed: true });
    expect(await ask<Said>("mc:memory-delete", "m1")).toEqual({ ok: true, message: "Forgotten." });
    answer = () => ({ removed: false });
    expect((await ask<Said>("mc:memory-delete", "m1")).ok).toBe(false);
    answer = () => ({ ok: true, message: "She will remember that." });
    expect((await ask<Said>("mc:memory-upsert", { kind: "fact", text: "New." })).ok).toBe(true);
    expect(calls).toEqual([
      { method: "memory.edit", params: { id: "m1", text: "In the attic." } },
      { method: "memory.edit", params: { id: "m1", pinned: true } },
      { method: "memory.forget", params: { id: "m1" } },
      { method: "memory.forget", params: { id: "m1" } },
      { method: "memory.add", params: { kind: "fact", text: "New." } },
    ]);
  });

  it("does not claim a change that did not happen", async () => {
    answer = () => {
      throw new Error('Memory "m1" not found.');
    };
    expect(await ask<Said>("mc:memory-pin", "m1", false)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/not there any more/),
    });
    answer = () => {
      throw new Error("socket closed");
    };
    expect(await ask<Said>("mc:memory-delete", "m1")).toMatchObject({
      ok: false,
      message: expect.stringMatching(/can't be reached/),
    });
    expect(await ask<Said>("mc:memory-upsert", { kind: "fact", text: "   " })).toMatchObject({ ok: false });
  });
});
