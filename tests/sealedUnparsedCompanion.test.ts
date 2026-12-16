import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPANION_STATE_SEALED_FILE, CompanionStateStore } from "../src/core/companionState.ts";
import { DAILY_RITUALS_SEALED_FILE, DailyRitualsManager } from "../src/core/dailyRituals.ts";
import { OPEN_LOOPS_SEALED_FILE, OpenLoopTracker } from "../src/core/openLoops.ts";
import { asideCopies, expectKeptAsideOnce, sealedRig } from "./helpers/sealedAside.ts";

type Rig = Awaited<ReturnType<typeof sealedRig>>;

const clean = { readOutsideText: false, turnOfferedMcp: false, visualTaint: false };
const NOW = new Date("2026-12-10T12:00:00.000Z");
const now = (): Date => NOW;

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

describe("dailyRituals sealed file that won't parse", () => {
  const make = (): DailyRitualsManager =>
    new DailyRitualsManager(join(rig.dir, "daily-rituals.json"), { encryptedStore: rig.enc, now });
  const doc = (version: number): string =>
    JSON.stringify({
      version,
      scrapbook: [],
      lastMorningHelloDate: null,
      lastEodWrapUpDate: null,
      celebratedMilestoneDays: [],
      updatedAt: NOW.toISOString(),
    });

  async function exercise(text: string): Promise<void> {
    await rig.enc.writeEncrypted(DAILY_RITUALS_SEALED_FILE, text);
    const original = readFileSync(join(rig.dir, DAILY_RITUALS_SEALED_FILE));
    const store = make();
    expect(await store.load()).toEqual([]);
    await store.addMilestone({ title: "First", summary: "A first thing" });
    await store.flush();
    expectKeptAsideOnce(rig.dir, DAILY_RITUALS_SEALED_FILE, original);
    expect(JSON.parse(liveText(DAILY_RITUALS_SEALED_FILE)).scrapbook).toHaveLength(1);
    await store.addMilestone({ title: "Second", summary: "A second thing" });
    await store.flush();
    expectKeptAsideOnce(rig.dir, DAILY_RITUALS_SEALED_FILE, original);
  }

  it("dailyRituals: a file that opens but won't parse is kept aside, and she starts empty", async () => {
    await exercise("{not json");
  });
  it("dailyRituals: a newer version is kept aside, not read as hers", async () => {
    await exercise(doc(2));
  });
  it("dailyRituals: a file that parses is never set aside", async () => {
    await rig.enc.writeEncrypted(DAILY_RITUALS_SEALED_FILE, doc(1));
    const store = make();
    await store.load();
    await store.addMilestone({ title: "First", summary: "A first thing" });
    await store.flush();
    expect(asideCopies(rig.dir, DAILY_RITUALS_SEALED_FILE)).toEqual([]);
    expect(JSON.parse(liveText(DAILY_RITUALS_SEALED_FILE)).scrapbook).toHaveLength(1);
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe("openLoops sealed file that won't parse", () => {
  const make = (): OpenLoopTracker =>
    new OpenLoopTracker(join(rig.dir, "open-loops.json"), { encryptedStore: rig.enc, now });
  const doc = (version: number): string =>
    JSON.stringify({ version, loops: [], updatedAt: NOW.toISOString() });

  async function exercise(text: string): Promise<void> {
    await rig.enc.writeEncrypted(OPEN_LOOPS_SEALED_FILE, text);
    const original = readFileSync(join(rig.dir, OPEN_LOOPS_SEALED_FILE));
    const store = make();
    expect(await store.load()).toEqual([]);
    await store.recordLoop("finish the garden fence", clean);
    await store.flush();
    expectKeptAsideOnce(rig.dir, OPEN_LOOPS_SEALED_FILE, original);
    expect(JSON.parse(liveText(OPEN_LOOPS_SEALED_FILE)).loops).toHaveLength(1);
    await store.recordLoop("call the plumber about the sink", clean);
    await store.flush();
    expectKeptAsideOnce(rig.dir, OPEN_LOOPS_SEALED_FILE, original);
  }

  it("openLoops: a file that opens but won't parse is kept aside, and she starts empty", async () => {
    await exercise("{not json");
  });
  it("openLoops: a newer version is kept aside, not read as hers", async () => {
    await exercise(doc(2));
  });
  it("openLoops: a file that parses is never set aside", async () => {
    await rig.enc.writeEncrypted(OPEN_LOOPS_SEALED_FILE, doc(1));
    const store = make();
    await store.load();
    await store.recordLoop("finish the garden fence", clean);
    await store.flush();
    expect(asideCopies(rig.dir, OPEN_LOOPS_SEALED_FILE)).toEqual([]);
    expect(JSON.parse(liveText(OPEN_LOOPS_SEALED_FILE)).loops).toHaveLength(1);
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe("companionState sealed file that won't parse", () => {
  const make = (): CompanionStateStore =>
    new CompanionStateStore(join(rig.dir, "companion-state.json"), {
      encryptedStore: rig.enc,
      now,
    });
  const doc = (version: number): string =>
    JSON.stringify({
      version,
      localOnly: true,
      mood: "warm",
      energy: "steady",
      trustTier: "new",
      recentTopic: null,
      rapportStyle: null,
      recentHighlights: [],
      runningJokes: [],
      lastJokeUsedDate: null,
      cleanTurnCount: 0,
      updatedAt: NOW.toISOString(),
    });

  async function exercise(text: string): Promise<void> {
    await rig.enc.writeEncrypted(COMPANION_STATE_SEALED_FILE, text);
    const original = readFileSync(join(rig.dir, COMPANION_STATE_SEALED_FILE));
    const store = make();
    expect((await store.load()).mood).toBe("calm");
    await store.update({ ...clean, mood: "playful" });
    await store.flush();
    expectKeptAsideOnce(rig.dir, COMPANION_STATE_SEALED_FILE, original);
    expect(JSON.parse(liveText(COMPANION_STATE_SEALED_FILE)).mood).toBe("playful");
    await store.update({ ...clean, mood: "warm" });
    await store.flush();
    expectKeptAsideOnce(rig.dir, COMPANION_STATE_SEALED_FILE, original);
  }

  it("companionState: a file that opens but won't parse is kept aside, and she starts empty", async () => {
    await exercise("{not json");
  });
  it("companionState: a newer version is kept aside, not read as hers", async () => {
    await exercise(doc(2));
  });
  it("companionState: a file that parses is never set aside", async () => {
    await rig.enc.writeEncrypted(COMPANION_STATE_SEALED_FILE, doc(1));
    const store = make();
    expect((await store.load()).mood).toBe("warm");
    await store.update({ ...clean, mood: "playful" });
    await store.flush();
    expect(asideCopies(rig.dir, COMPANION_STATE_SEALED_FILE)).toEqual([]);
    expect(JSON.parse(liveText(COMPANION_STATE_SEALED_FILE)).mood).toBe("playful");
    expect(console.warn).not.toHaveBeenCalled();
  });
});
