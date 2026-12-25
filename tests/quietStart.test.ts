/**
 * Starting the app loads no model: what she brings up by herself before he has turned to her is
 * told in the app's own words, and her brain is asked for it only from then on.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { Brain } from "../src/core/brain.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { Initiative, ShipEvent } from "../src/core/initiative.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Started {
  daemon: AstraDaemon;
  engine: LocalEngine;
  brain: Brain;
  initiative: Initiative;
  events: BrainEvent[];
  announce: MockInstance<Brain["announce"]>;
  /** What was told as a reply of hers. */
  told: () => string[];
}

async function start(): Promise<Started> {
  const dir = await mkdtemp(join(tmpdir(), "astra-quiet-start-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const events: BrainEvent[] = [];
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "quiet-start",
    uiBridge: { onBrainEvent: (event) => void events.push(event) },
  });
  cleanups.push(() => daemon.stop());
  await daemon.start();
  const engine = daemon.getEngine();
  const brain = daemon.getBrain();
  const initiative = daemon.getInitiative();
  if (!engine || !brain || !initiative) throw new Error("Expected a started daemon");
  // Her brain is on the disk, and asleep.
  vi.spyOn(engine, "isDownloaded").mockResolvedValue(true);
  vi.spyOn(engine, "hasLocalModelSync").mockReturnValue(true);
  const announce = vi.spyOn(brain, "announce").mockImplementation(() => undefined);
  return {
    daemon,
    engine,
    brain,
    initiative,
    events,
    announce,
    told: () => events.flatMap((event) => (event.type === "text" ? [event.delta] : [])),
  };
}

const alert: ShipEvent = {
  kind: "alert",
  requested: false,
  text: "Noticed a problem: Disk / is 97% full.",
  plain: "Disk / is 97% full.",
};

describe("what she tells by herself before he has turned to her", () => {
  it("is the morning briefing in the app's words, shown as a reply of hers", async () => {
    const { daemon, engine, announce, events, told } = await start();
    const session = vi.spyOn(engine, "session");
    await daemon.morningBriefing();
    await vi.waitFor(() => expect(told()).toHaveLength(1));
    expect(told()[0]).toMatch(/^Good (morning|afternoon|evening), /);
    expect(told()[0]).not.toContain("This is the first start today");
    expect(events.map((event) => event.type)).toEqual([
      "status",
      "reply-start",
      "text",
      "reply-end",
      "status",
    ]);
    expect(events[0]).toMatchObject({ state: "thinking", initiated: true, spoken: false });
    expect(events.at(-1)).toMatchObject({ state: "idle" });
    expect(announce).not.toHaveBeenCalled();
    expect(session).not.toHaveBeenCalled();
    expect(engine.isLocalModelLoadingOrLoaded()).toBe(false);
    // Once a day, as ever.
    await daemon.morningBriefing();
    expect(told()).toHaveLength(1);
  });

  const reminder: ShipEvent = {
    kind: "reminder",
    requested: true,
    text: 'A reminder is due: "tea"',
    plain: "Reminder: tea",
  };

  it.each<[string, ShipEvent, (started: Started) => void]>([
    [
      "he has begun a message since the start",
      alert,
      ({ daemon }) => daemon.getBrainWarmUp().soon(),
    ],
    [
      "he has said something to her since the start",
      alert,
      ({ daemon }) =>
        (daemon as unknown as { emitBrainEvent(event: BrainEvent): void }).emitBrainEvent({
          type: "status",
          state: "thinking",
          spoken: false,
          initiated: false,
        }),
    ],
    ["it is awake", alert, ({ engine }) => void vi.spyOn(engine, "isLoaded").mockReturnValue(true)],
    [
      "it is away from this PC",
      alert,
      ({ engine }) => {
        const here = engine.effectiveLocality();
        vi.spyOn(engine, "effectiveLocality").mockReturnValue({ ...here, leavesMachine: true });
      },
    ],
    [
      "a reply is being written",
      alert,
      ({ brain }) => void vi.spyOn(brain, "isTurnActive").mockReturnValue(true),
    ],
    ["he asked to be told", reminder, () => undefined],
    [
      "there are no words but those written for her",
      { kind: "alert", requested: false, text: "Tell him you saw a window." },
      () => undefined,
    ],
  ])("goes to her brain when %s", async (_when, event, prepare) => {
    const started = await start();
    prepare(started);
    started.initiative.raise(event);
    await vi.waitFor(() => expect(started.announce).toHaveBeenCalledTimes(1));
    expect(started.announce.mock.calls[0]?.[0]).toBe(event.text);
    expect(started.told()).toEqual([]);
  });

  it("is a reminder that was missed while the app was closed, too", async () => {
    const { initiative, announce, told } = await start();
    initiative.raise({ ...reminder, plainWhileAsleep: true });
    await vi.waitFor(() => expect(told()).toEqual(["Reminder: tea"]));
    expect(announce).not.toHaveBeenCalled();
  });

  it("is her greeting when his phone comes home, and her brain sleeps", async () => {
    const { daemon, announce, told } = await start();
    const senses = daemon.getCompanionSenses();
    if (!senses) throw new Error("Expected the daemon's companion senses");
    senses.configure({ presenceEnabled: true, lockOnAway: false, awayHysteresisMs: 0 });
    for (const state of ["away", "home"] as const) {
      await senses.updatePresence({ state, source: "combined", deviceName: "Phone" });
    }
    await vi.waitFor(() => expect(told()).toHaveLength(1));
    expect(announce).not.toHaveBeenCalled();
  });

  it("is no report about her own brain, which has a way of its own", async () => {
    const { initiative, events, told } = await start();
    initiative.raise({ ...alert, target: "brain", plain: "Her brain could not be mended." });
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        type: "caution",
        message: "Her brain could not be mended.",
      }),
    );
    expect(told()).toEqual([]);
  });

  it("is a report about another part of the app, like any other thing she noticed", async () => {
    const { initiative, announce, told } = await start();
    initiative.raise({ ...alert, target: "reminders", plain: "Reminders work again." });
    await vi.waitFor(() => expect(told()).toEqual(["Reminders work again."]));
    expect(announce).not.toHaveBeenCalled();
  });
});
