import { existsSync } from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionLog } from "../src/core/actionLog.ts";
import { Agenda } from "../src/core/agenda.ts";
import { ConversationArchive } from "../src/core/archive.ts";
import { CostAuditLog } from "../src/core/costAudit.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { MissionBoard, planMission } from "../src/core/missionPlan.ts";
import { ReminderStore } from "../src/core/reminders.ts";
import { RoutineWatch } from "../src/core/routines.ts";
import { makeOrder, StandingOrders } from "../src/core/standingOrders.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { plantDecoyLink } from "./helpers/decoyLink.ts";
import { refuseRenamesOnto, renameRefusals, stopRefusingRenames } from "./helpers/refusedRename.ts";

/**
 * Her records kept in plain files (the record of what she did, the cost log, past
 * conversations, memories, her own agenda, reminders, routines, standing orders, missions
 * and workflows) were each written to a temporary file and renamed over the file once. On a
 * busy Windows PC a rename onto a file another program holds open is refused for a moment
 * (EPERM), and that save was lost; and those written to a fixed `.tmp` name wrote through a
 * link put at that name. They are saved as her other durable files are now.
 */

vi.mock("node:fs/promises", async (importOriginal) => {
  const { withRefusedRenames } = await import("./helpers/refusedRename.ts");
  return withRefusedRenames(await importOriginal<typeof NodeFsPromises>());
});

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-plain-records-"));
});

afterEach(async () => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  stopRefusingRenames();
  await rm(dir, { recursive: true, force: true });
});

const onWindows = (): void => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
};

/** The rename onto `file`, and onto nothing else. */
const renamesOnto = (file: string): RegExp =>
  new RegExp(`${basename(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

/** No numbers for an exchange: it is kept by its words alone. */
const noNumbers: Embedder = { embed: () => Promise.resolve([]) };

/** An hour from now: a reminder or an entry that is still ahead. */
const soon = (): Date => new Date(Date.now() + 60 * 60_000);

interface Writer {
  name: string;
  /** The fixed name it once wrote through before renaming, if it had one. */
  fixedTemp?: (file: string) => string;
  /** Renames onto its file refused, at least as many as it once tried before giving up. */
  refusals?: number;
  /** Made ready before the test stands in Windows: its file, and one save of it. */
  ready(dir: string): Promise<{ file: string; save: () => Promise<void> }>;
  /** What the file holds once that save landed. */
  landed(text: string): void;
}

/**
 * Her plain logs let this many entries past their limit before the file is tidied, which is
 * the save that renames: one entry over that tidies a log kept to one entry.
 */
const PAST_THE_SLACK = 1 + 200 + 1;

const lines = (text: string): unknown[] =>
  text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown);

const WRITERS: Writer[] = [
  {
    name: "ActionLog, the record of what she did, when it is tidied",
    fixedTemp: (file) => `${file}.tmp`,
    ready: async (folder) => {
      const file = join(folder, "actions.jsonl");
      const log = new ActionLog(file, 1);
      await log.load();
      return {
        file,
        save: async () => {
          for (let i = 1; i <= PAST_THE_SLACK; i += 1) {
            log.add({
              at: new Date(Date.UTC(2026, 11, 6, 10, 0, i)).toISOString(),
              tool: "read_file",
              detail: `notes-${i}.txt`,
              outcome: "done",
              asked: false,
              by: "her",
            });
          }
          await log.flush();
        },
      };
    },
    landed: (text) => {
      expect(lines(text)).toEqual([expect.objectContaining({ seq: PAST_THE_SLACK })]);
    },
  },
  {
    name: "CostAuditLog, the plain cost log, when it is tidied",
    fixedTemp: (file) => `${file}.tmp`,
    ready: async (folder) => {
      const file = join(folder, "cost-audit.jsonl");
      const log = new CostAuditLog({ file, limit: 1 });
      await log.load();
      return {
        file,
        save: async () => {
          for (let i = 1; i <= PAST_THE_SLACK; i += 1) {
            log.record({ taskId: `task-${i}`, kind: "content_seen", sourceKind: "file" });
          }
          await log.flush();
        },
      };
    },
    landed: (text) => {
      expect(lines(text)).toEqual([expect.objectContaining({ seq: PAST_THE_SLACK })]);
    },
  },
  {
    name: "ConversationArchive, past conversations, when the last exchange is taken back",
    ready: async (folder) => {
      const file = join(folder, "conversations.jsonl");
      const archive = new ConversationArchive(file, noNumbers, 50);
      await archive.load();
      await archive.add({
        at: "2026-12-06T10:00:00.000Z",
        said: "Kept",
        reply: "Yes.",
        outside: false,
      });
      await archive.add({
        at: "2026-12-06T10:01:00.000Z",
        said: "Taken back",
        reply: "Gone.",
        outside: false,
      });
      return {
        file,
        save: async () => {
          await archive.removeLast();
          await archive.flush();
        },
      };
    },
    landed: (text) => {
      expect(lines(text)).toEqual([expect.objectContaining({ said: "Kept" })]);
    },
  },
  {
    name: "MemoryStore, her memories",
    ready: async (folder) => {
      const file = join(folder, "memory.json");
      const memory = new MemoryStore(file);
      await memory.load();
      return {
        file,
        save: async () => {
          await memory.save({ kind: "fact", text: "The plants are watered on Sundays." });
        },
      };
    },
    landed: (text) => {
      const saved = JSON.parse(text) as { memories: { text: string }[] };
      expect(saved.memories.map((memory) => memory.text)).toEqual([
        "The plants are watered on Sundays.",
      ]);
    },
  },
  {
    name: "Agenda, her own list",
    fixedTemp: (file) => `${file}.tmp`,
    ready: async (folder) => {
      const file = join(folder, "agenda.json");
      const agenda = new Agenda({ file, sources: () => [] });
      return {
        file,
        save: async () => {
          await agenda.add("Dentist", soon(), null, false);
        },
      };
    },
    landed: (text) => {
      const saved = JSON.parse(text) as { entries: { title: string }[] };
      expect(saved.entries.map((entry) => entry.title)).toEqual(["Dentist"]);
    },
  },
  {
    name: "ReminderStore, reminders and timers",
    fixedTemp: (file) => `${file}.tmp`,
    // It already tried its rename again on Windows, four tries in all: refused that often, it
    // gave up, and the reminder was not set.
    refusals: 4,
    ready: async (folder) => {
      const file = join(folder, "reminders.json");
      const reminders = new ReminderStore(file, () => undefined);
      return {
        file,
        save: async () => {
          await reminders.add("Water the plants", soon());
        },
      };
    },
    landed: (text) => {
      const saved = JSON.parse(text) as { reminders: { text: string }[] };
      expect(saved.reminders.map((reminder) => reminder.text)).toEqual(["Water the plants"]);
    },
  },
  {
    name: "RoutineWatch, the habits she noticed",
    fixedTemp: (file) => `${file}.tmp`,
    ready: async (folder) => {
      const file = join(folder, "routines.json");
      const routines = new RoutineWatch(file);
      await routines.load();
      return {
        file,
        save: async () => {
          await routines.note("water-plants", "Water the plants", "2026-12-06T08:00:00.000Z");
        },
      };
    },
    landed: (text) => {
      const saved = JSON.parse(text) as { seen: Record<string, { title: string }> };
      expect(saved.seen["water-plants"]?.title).toBe("Water the plants");
    },
  },
  {
    name: "StandingOrders, the orders she keeps watch under",
    fixedTemp: (file) => `${file}.tmp`,
    ready: async (folder) => {
      const file = join(folder, "orders.json");
      const made = makeOrder(
        { title: "render done", command: "ls renders", tellWhen: "contains", value: "final.mp4" },
        [],
        new Date(),
      );
      if ("problem" in made) throw new Error(made.problem);
      const orders = new StandingOrders(file, {
        read: () => Promise.resolve({ ok: true, text: "not yet" }),
        onNews: () => undefined,
      });
      return {
        file,
        save: async () => {
          try {
            await orders.add(made.order);
          } finally {
            orders.dispose();
          }
        },
      };
    },
    landed: (text) => {
      const saved = JSON.parse(text) as { orders: { title: string }[] };
      expect(saved.orders.map((order) => order.title)).toEqual(["render done"]);
    },
  },
  {
    name: "MissionBoard, her missions",
    ready: async (folder) => {
      const file = join(folder, "missions.json");
      const made = planMission(
        {
          title: "Nightly tidy",
          goal: "keep the box tidy",
          steps: [{ title: "ls", command: "ls" }],
        },
        [],
        new Date(),
      );
      if ("problem" in made) throw new Error(made.problem);
      const board = new MissionBoard({
        file,
        judge: () => Promise.resolve({ decision: "allow" }),
        fingerprint: (step) => step.command,
        run: () => Promise.resolve({ ok: true, output: "ran ls" }),
        ask: () => Promise.resolve({ allowed: false, by: { from: "pc" } }),
        tell: () => undefined,
        lookAgainMs: 20,
        retryAfterMs: 20,
      });
      await board.load();
      return {
        file,
        save: async () => {
          try {
            await board.add(made.mission);
            await board.whenSaved();
          } finally {
            await board.dispose();
          }
        },
      };
    },
    landed: (text) => {
      const saved = JSON.parse(text) as { missions: { title: string }[] };
      expect(saved.missions.map((mission) => mission.title)).toEqual(["Nightly tidy"]);
    },
  },
  {
    name: "WorkflowRecorder, a workflow kept readable",
    ready: async (folder) => {
      const recorder = new WorkflowRecorder({ dataDir: folder });
      await recorder.startRecording({ name: "Water the plants" });
      await recorder.recordStep({
        tier: "os_api",
        selector: "btn:Water",
        preCheck: { kind: "always_pass" },
      });
      const workflow = await recorder.stopRecording();
      return {
        file: join(folder, "workflows", `${workflow.id}.json`),
        save: async () => {
          await recorder.save(workflow);
        },
      };
    },
    landed: (text) => {
      expect(JSON.parse(text)).toMatchObject({ name: "Water the plants" });
    },
  },
];

describe.each(WRITERS)("$name", (writer) => {
  it("is saved though Windows refuses its rename for a moment", async () => {
    const { file, save } = await writer.ready(dir);
    onWindows();
    refuseRenamesOnto(renamesOnto(file), writer.refusals ?? 1);

    await save();

    // The refused rename was tried again, not given up on: the save landed.
    expect(renameRefusals()).toEqual({ left: 0, refused: writer.refusals ?? 1 });
    writer.landed(await readFile(file, "utf8"));
  });

  const { fixedTemp } = writer;
  if (fixedTemp) {
    it("is never written through a link at the fixed temporary name it once used", async () => {
      const { file, save } = await writer.ready(dir);
      const { untouched } = await plantDecoyLink(fixedTemp(file), dir);

      await save();

      expect(await untouched()).toBe(true);
      writer.landed(await readFile(file, "utf8"));
    });
  }
});

describe("WorkflowRecorder, sealing the workflows an older version left readable", () => {
  it("removes the readable copy a save cut short left under its new temporary name", async () => {
    const workflows = join(dir, "workflows");
    await mkdir(workflows, { recursive: true });
    // Where `writeFileDurably` writes a workflow's next contents before renaming it into place.
    const cutShort = join(workflows, "wf-water-the-plants-1a2b3c4d.json.0123456789abcdef.tmp");
    await writeFile(cutShort, JSON.stringify({ name: "Water the plants" }));
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "plain-writers-records" });

    new WorkflowRecorder({ dataDir: dir, encryptedStore: enc }).moveInLegacySync();

    expect(existsSync(cutShort)).toBe(false);
  });
});

describe("her readable copies, once sealed or forgotten, take a cut-short save's leftovers along", () => {
  /** Leftovers of a save of `file` cut short, under this writer's name and older ones. */
  async function leaveLeftovers(file: string): Promise<string[]> {
    const names = [`${file}.0123456789abcdef.tmp`, `${file}.tmp`, `${file}.89abcdef.tmp`];
    for (const name of names) await writeFile(name, "The plants are watered on Sundays.\n");
    return names;
  }

  it("ConversationArchive, when every past conversation is forgotten", async () => {
    const file = join(dir, "conversations.jsonl");
    const archive = new ConversationArchive(file, noNumbers, 50);
    await archive.load();
    await archive.add({ at: "2026-12-06T10:00:00.000Z", said: "Hi", reply: "Hi.", outside: false });
    await archive.flush();
    const leftovers = await leaveLeftovers(file);
    const notOne = `${file}.kept-by-the-user.tmp`;
    await writeFile(notOne, "not a save of hers\n");

    await archive.clear();

    expect(leftovers.filter((name) => existsSync(name))).toEqual([]);
    expect(existsSync(notOne)).toBe(true);
  });

  it("MemoryStore, when an older readable memory.json is sealed", async () => {
    const file = join(dir, "memory.json");
    const plain = new MemoryStore(file);
    await plain.load();
    await plain.save({ kind: "fact", text: "The plants are watered on Sundays." });
    const leftovers = await leaveLeftovers(file);
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "plain-writers-records" });

    const sealed = new MemoryStore(file, undefined, { encryptedStore: enc });
    await sealed.load();

    expect(existsSync(file)).toBe(false);
    expect(leftovers.filter((name) => existsSync(name))).toEqual([]);
  });
});
