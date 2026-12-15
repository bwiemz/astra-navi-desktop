import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agenda } from "../src/core/agenda.ts";
import { FastVoiceTimerManager } from "../src/core/fastVoiceCommands.ts";
import { ReminderStore } from "../src/core/reminders.ts";
import { RoutineWatch } from "../src/core/routines.ts";
import { SearchBudget } from "../src/core/searchBudget.ts";
import { asideCopies, expectKeptAsideOnce, sealedRig } from "./helpers/sealedAside.ts";

type Rig = Awaited<ReturnType<typeof sealedRig>>;

const NOW = new Date("2026-12-10T12:00:00.000Z");
const DAY = 86_400_000;

let rig: Rig;
beforeEach(async () => {
  rig = await sealedRig();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rig.cleanup();
});

function liveText(name: string): string {
  return rig.enc.readEncryptedSync(name).toString("utf8");
}
async function put(name: string, text: string): Promise<Buffer> {
  await rig.enc.writeEncrypted(name, text);
  return readFileSync(join(rig.dir, name));
}

describe("agenda sealed file that won't parse", () => {
  const NAME = "agenda.enc";
  const make = (): Agenda =>
    new Agenda({
      file: join(rig.dir, "agenda.json"),
      sources: () => [],
      encryptedStore: rig.enc,
      now: () => NOW,
    });
  const entry = (id: string, startsAt: Date): object => ({
    id,
    title: id,
    start: startsAt.toISOString(),
    end: null,
    allDay: false,
  });
  const doc = (version: number, entries: object[] = []): string =>
    JSON.stringify({ version, entries });
  const titles = async (agenda: Agenda): Promise<string[]> =>
    (await agenda.between(new Date(NOW.getTime() - DAY), new Date(NOW.getTime() + 30 * DAY))).items
      .map((item) => item.title)
      .sort();

  async function exercise(text: string): Promise<void> {
    const original = await put(NAME, text);
    const agenda = make();
    expect(await titles(agenda)).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("[agenda]"));
    await agenda.add("First", new Date(NOW.getTime() + DAY), null, false);
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(JSON.parse(liveText(NAME)).entries).toHaveLength(1);
    await agenda.add("Second", new Date(NOW.getTime() + 2 * DAY), null, false);
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(JSON.parse(liveText(NAME)).entries).toHaveLength(2);
  }

  it("agenda: a file that opens but won't parse is kept aside, and she starts empty", async () => {
    await exercise("{not json");
  });
  it("agenda: a newer version is kept aside, not read as hers", async () => {
    await exercise(doc(2, [entry("Future", new Date(NOW.getTime() + DAY))]));
  });
  it("agenda: a file that parses is never set aside", async () => {
    await put(NAME, doc(1, [entry("Kept", new Date(NOW.getTime() + DAY))]));
    const agenda = make();
    expect(await titles(agenda)).toEqual(["Kept"]);
    await agenda.add("First", new Date(NOW.getTime() + 2 * DAY), null, false);
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(JSON.parse(liveText(NAME)).entries).toHaveLength(2);
    expect(console.warn).not.toHaveBeenCalled();
  });
  it("agenda: what is long over is still let go on load, and copies nothing", async () => {
    await put(
      NAME,
      doc(1, [
        entry("Old", new Date(NOW.getTime() - 400 * DAY)),
        entry("Kept", new Date(NOW.getTime() + DAY)),
      ]),
    );
    const agenda = make();
    expect(await titles(agenda)).toEqual(["Kept"]);
    expect(JSON.parse(liveText(NAME)).entries).toHaveLength(1);
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
  });
});

describe("reminders sealed file that won't parse", () => {
  const NAME = "reminders.enc";
  const make = (): ReminderStore =>
    new ReminderStore(join(rig.dir, "reminders.json"), () => undefined, {
      encryptedStore: rig.enc,
    });
  const reminder = (id: string): object => ({
    id,
    text: id,
    dueAt: new Date(Date.now() + DAY).toISOString(),
    daily: false,
    createdAt: NOW.toISOString(),
  });
  const doc = (version: number, reminders: object[] = []): string =>
    JSON.stringify({ version, reminders });

  async function exercise(text: string): Promise<void> {
    const original = await put(NAME, text);
    const store = make();
    await store.start();
    try {
      expect(store.list()).toEqual([]);
      await store.add("First", new Date(Date.now() + DAY));
      await store.flush();
      expectKeptAsideOnce(rig.dir, NAME, original);
      expect(JSON.parse(liveText(NAME)).reminders).toHaveLength(1);
      await store.add("Second", new Date(Date.now() + 2 * DAY));
      await store.flush();
      expectKeptAsideOnce(rig.dir, NAME, original);
    } finally {
      store.stop();
    }
  }

  it("reminders: a file that opens but won't parse is kept aside, and she starts empty", async () => {
    await exercise("{not json");
  });
  it("reminders: a newer version is kept aside, not read as hers", async () => {
    await exercise(doc(2, [reminder("future")]));
  });
  it("reminders: a file that parses is never set aside", async () => {
    await put(NAME, doc(1, [reminder("kept")]));
    const store = make();
    await store.start();
    try {
      expect(store.list()).toHaveLength(1);
      await store.add("First", new Date(Date.now() + 2 * DAY));
      await store.flush();
      expect(asideCopies(rig.dir, NAME)).toEqual([]);
      expect(JSON.parse(liveText(NAME)).reminders).toHaveLength(2);
      expect(console.warn).not.toHaveBeenCalled();
    } finally {
      store.stop();
    }
  });
});

describe("routines sealed file that won't parse", () => {
  const NAME = "routines.enc";
  const make = (): RoutineWatch =>
    new RoutineWatch(join(rig.dir, "routines.json"), { encryptedStore: rig.enc });
  const doc = (version: number): string =>
    JSON.stringify({
      version,
      seen: { old: { title: "Old habit", at: [NOW.toISOString()] } },
      offered: ["old"],
    });
  const seenIds = (): string[] => Object.keys(JSON.parse(liveText(NAME)).seen).sort();

  async function exercise(text: string): Promise<void> {
    const original = await put(NAME, text);
    const watch = make();
    await watch.load();
    expect(watch.wasOffered("old")).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("[routines]"));
    await watch.note("a", "First", NOW.toISOString());
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(seenIds()).toEqual(["a"]);
    await watch.note("b", "Second", NOW.toISOString());
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(seenIds()).toEqual(["a", "b"]);
  }

  it("routines: a file that opens but won't parse is kept aside, and she starts empty", async () => {
    await exercise("{not json");
  });
  it("routines: a newer version is kept aside, not read as hers", async () => {
    await exercise(doc(2));
  });
  it("routines: a file that parses is never set aside", async () => {
    await put(NAME, doc(1));
    const watch = make();
    await watch.load();
    expect(watch.wasOffered("old")).toBe(true);
    await watch.note("a", "First", NOW.toISOString());
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(seenIds()).toEqual(["a", "old"]);
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe("fastVoice timers sealed file that won't parse", () => {
  const NAME = "voice-timers.enc";
  let clock = NOW.getTime();
  const make = (): FastVoiceTimerManager =>
    new FastVoiceTimerManager({
      file: join(rig.dir, "voice-timers.json"),
      encryptedStore: rig.enc,
      now: () => clock,
    });
  const timer = (id: string, expiresInMs: number): object => ({
    id,
    label: id,
    durationMs: 60_000,
    createdAt: new Date(clock - 60_000).toISOString(),
    expiresAt: new Date(clock + expiresInMs).toISOString(),
  });
  const doc = (version: number, timers: object[] = []): string =>
    JSON.stringify({ version, timers });
  beforeEach(() => {
    clock = NOW.getTime();
  });

  async function exercise(text: string): Promise<void> {
    const original = await put(NAME, text);
    const timers = make();
    await timers.start();
    try {
      expect(timers.listActive()).toEqual([]);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("[fast-voice-timers]"));
      timers.setTimer(600_000, "first");
      await timers.flush();
      expectKeptAsideOnce(rig.dir, NAME, original);
      expect(JSON.parse(liveText(NAME)).timers).toHaveLength(1);
      timers.setTimer(700_000, "second");
      await timers.flush();
      expectKeptAsideOnce(rig.dir, NAME, original);
      expect(JSON.parse(liveText(NAME)).timers).toHaveLength(2);
    } finally {
      timers.stop();
    }
  }

  it("fastVoice timers: a file that opens but won't parse is kept aside, and she starts empty", async () => {
    await exercise("{not json");
  });
  it("fastVoice timers: a newer version is kept aside, not read as hers", async () => {
    await exercise(doc(2, [timer("future", 600_000)]));
  });
  it("fastVoice timers: a file that parses is never set aside", async () => {
    await put(NAME, doc(1, [timer("kept", 600_000)]));
    const timers = make();
    await timers.start();
    try {
      expect(timers.listActive()).toHaveLength(1);
      timers.setTimer(700_000, "first");
      await timers.flush();
      expect(asideCopies(rig.dir, NAME)).toEqual([]);
      expect(JSON.parse(liveText(NAME)).timers).toHaveLength(2);
      expect(console.warn).not.toHaveBeenCalled();
    } finally {
      timers.stop();
    }
  });
  it("fastVoice timers: one long expired is still let go on load, and copies nothing", async () => {
    await put(NAME, doc(1, [timer("gone", -3_600_000), timer("kept", 600_000)]));
    const timers = make();
    await timers.start();
    try {
      await timers.flush();
      expect(timers.listActive().map((t) => t.id)).toEqual(["kept"]);
      expect(JSON.parse(liveText(NAME)).timers).toHaveLength(1);
      expect(asideCopies(rig.dir, NAME)).toEqual([]);
    } finally {
      timers.stop();
    }
  });
});

describe("searchBudget sealed file that won't parse", () => {
  const NAME = "search-count.enc";
  const month = "2026-12";
  const make = (): SearchBudget =>
    new SearchBudget(
      join(rig.dir, "search-count.json"),
      () => 0,
      () => NOW,
      rig.enc,
    );

  it("searchBudget: a file that opens but won't parse is kept aside, and she starts empty", async () => {
    const original = await put(NAME, "{not json");
    const budget = make();
    await budget.load();
    expect(budget.status().used).toBe(0);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("[search]"));
    budget.take();
    await budget.flush();
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(JSON.parse(liveText(NAME))).toEqual({ month, used: 1 });
    budget.take();
    await budget.flush();
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(JSON.parse(liveText(NAME))).toEqual({ month, used: 2 });
  });
  it("searchBudget: a count in a shape she does not know is kept aside too", async () => {
    const original = await put(NAME, JSON.stringify({ month, used: "many" }));
    const budget = make();
    await budget.load();
    expect(budget.status().used).toBe(0);
    budget.take();
    await budget.flush();
    expectKeptAsideOnce(rig.dir, NAME, original);
  });
  it("searchBudget: a file that parses is never set aside", async () => {
    await put(NAME, JSON.stringify({ month, used: 4 }));
    const budget = make();
    await budget.load();
    expect(budget.status().used).toBe(4);
    budget.take();
    await budget.flush();
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(JSON.parse(liveText(NAME))).toEqual({ month, used: 5 });
    expect(console.warn).not.toHaveBeenCalled();
  });
});
