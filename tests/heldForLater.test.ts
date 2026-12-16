import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AttentionArbiter,
  lineageKey,
  type AttentionSignals,
  type BuildLineage,
} from "../src/core/attention.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  HELD_MAX_AGE_MS,
  HeldForLater,
  LEFT_OUT_ID,
  heldDocumentSchema,
  leftOutText,
  planRestore,
  type HeldDocument,
  type HeldDocumentItem,
} from "../src/core/heldForLater.ts";
import {
  HELD_FOR_LATER_FILE,
  HELD_FOR_LATER_PLAIN,
  isHeldForLaterSetAside,
} from "../src/core/heldForLaterFiles.ts";
import { Initiative, type InitiativeDeps } from "../src/core/initiative.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { testLimit } from "./helpers/testLimit.ts";

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const MARKER = "HeldMarkerPelican";

const IDLE: AttentionSignals = {
  gameActive: false,
  voiceActive: false,
  screenLocked: false,
  gameKnown: true,
  lockKnown: true,
  idleSeconds: 0,
  phoneOnLan: false,
};
const AWAY: AttentionSignals = { ...IDLE, screenLocked: true };

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function heldItem(id: string, overrides: Partial<HeldDocumentItem> = {}): HeldDocumentItem {
  return {
    id,
    kind: "alert",
    category: "alert",
    urgency: "digestible",
    text: `the words of ${id}`,
    plain: `the plain words of ${id}`,
    heldAt: iso(NOW - HOUR),
    outsideText: false,
    seenOnScreen: [],
    keys: [],
    from: "digest",
    ...overrides,
  };
}

function heldDoc(items: HeldDocumentItem[], extra: Partial<HeldDocument> = {}): HeldDocument {
  return {
    v: 1,
    savedAt: iso(NOW - HOUR),
    baseline: "away_from_desk",
    returnFrom: "away_from_desk",
    lineages: [],
    items,
    ...extra,
  };
}

const INPUT = { nowMs: NOW, alertsRaised: {}, doNotDisturb: false, maxDigest: 40 };

describe("planRestore (G44 §4)", () => {
  it("drops what is older than 24 h and keeps what is 23 h old", () => {
    const plan = planRestore(
      heldDoc([
        heldItem("old", { heldAt: iso(NOW - HELD_MAX_AGE_MS - 1) }),
        heldItem("young", { heldAt: iso(NOW - 23 * HOUR) }),
      ]),
      INPUT,
    );
    expect(plan.arbiter.items.map((item) => item.id)).toEqual(["young", LEFT_OUT_ID]);
    expect(plan.dropped).toEqual({ tooOld: 1, superseded: 0, toldSince: 0, overflow: 0 });
    // Its original time goes back with it: a restart never makes it younger.
    expect(plan.arbiter.items[0]?.queuedAt).toBe(iso(NOW - 23 * HOUR));
  });

  it("drops a build result whose lineage has a newer result", () => {
    const failed: BuildLineage = {
      workspace: "/work/app",
      branch: "main",
      target: "app",
      run: "r1",
      outcome: "failed",
      sequence: 1,
    };
    const passed: BuildLineage = { ...failed, outcome: "passed", sequence: 2 };
    const key = lineageKey(passed);
    if (key === null) throw new Error("the lineage has no key");
    const plan = planRestore(
      heldDoc(
        [
          heldItem("build-1", { kind: "build_result", buildLineage: failed }),
          heldItem("build-2", { kind: "build_result", buildLineage: passed }),
        ],
        { lineages: [[key, { sequence: 2, outcome: "passed", id: "build-2" }]] },
      ),
      INPUT,
    );
    expect(plan.arbiter.items.map((item) => item.id)).toEqual(["build-2"]);
    expect(plan.arbiter.items[0]?.buildLineage).toEqual(passed);
    expect(plan.arbiter.lineages).toEqual([
      [key, { sequence: 2, outcome: "passed", id: "build-2" }],
    ]);
    expect(plan.dropped).toEqual({ tooOld: 0, superseded: 1, toldSince: 0, overflow: 0 });
  });

  it("drops an item whose key was told since it was held, keeps one told before", () => {
    const heldAt = NOW - 2 * HOUR;
    const plan = planRestore(
      heldDoc([
        heldItem("disk", { keys: ["disk-full"], heldAt: iso(heldAt) }),
        heldItem("net", { keys: ["net-down"], heldAt: iso(heldAt) }),
      ]),
      { ...INPUT, alertsRaised: { "disk-full": heldAt + 1, "net-down": heldAt - 1 } },
    );
    expect(plan.arbiter.items.map((item) => item.id)).toEqual(["net"]);
    expect(plan.dropped).toEqual({ tooOld: 0, superseded: 0, toldSince: 1, overflow: 0 });
    // The kept item's key goes back in the told ledger at its own time.
    expect(plan.raised).toEqual([["net-down", heldAt]]);
  });

  it("keeps an item held in the future (clock moved back)", () => {
    const plan = planRestore(
      heldDoc([heldItem("ahead", { heldAt: iso(NOW + 2 * HOUR), keys: ["ahead"] })]),
      { ...INPUT, alertsRaised: { ahead: NOW - HOUR } },
    );
    expect(plan.arbiter.items.map((item) => item.id)).toEqual(["ahead"]);
    expect(plan.dropped).toEqual({ tooOld: 0, superseded: 0, toldSince: 0, overflow: 0 });
    // Its key goes back in the told ledger at now, not ahead of it: a time ahead would stretch the
    // 6 h repeat window past what it was.
    expect(plan.raised).toEqual([["ahead", NOW]]);
  });

  it("sends dnd-held items to held only while do-not-disturb is on, and game-held items to the digest with armGaming", () => {
    const seen = { source: "front_window" as const, app: "kdialog", title: "Update" };
    const items = [
      heldItem("held-1", { from: "held", heldFor: "dnd", heldAt: iso(NOW - 3 * HOUR) }),
      heldItem("held-2", {
        from: "held",
        heldFor: "game",
        heldAt: iso(NOW - 2 * HOUR),
        outsideText: true,
        seenOnScreen: [seen],
        keys: ["patch"],
        category: "routine",
      }),
      heldItem("held-3", { from: "held", heldFor: "threshold", heldAt: iso(NOW - HOUR) }),
    ];

    const quiet = planRestore(heldDoc(items), { ...INPUT, doNotDisturb: true });
    expect(quiet.held.map((record) => record.id)).toEqual(["held-1"]);
    // Moved items keep their own ids, and each has its marks.
    expect(quiet.arbiter.items.map((item) => item.id)).toEqual(["held-2", "held-3"]);
    expect(quiet.digestMarks).toEqual([
      ["held-2", { outsideText: true, seenOnScreen: [seen], keys: ["patch"], category: "routine" }],
      ["held-3", { outsideText: false, seenOnScreen: [], keys: [], category: "alert" }],
    ]);
    expect(quiet.armGaming).toBe(true);

    const free = planRestore(heldDoc(items), INPUT);
    expect(free.held).toEqual([]);
    expect(free.arbiter.items.map((item) => item.id)).toEqual(["held-1", "held-2", "held-3"]);
    expect(free.digestMarks.map(([id]) => id)).toEqual(["held-1", "held-2", "held-3"]);
    expect(free.armGaming).toBe(true);

    const noGame = planRestore(heldDoc([items[0], items[2]].flatMap((item) => item ?? [])), INPUT);
    expect(noGame.armGaming).toBe(false);
  });

  it("counts what it drops into one left-out line, pushed last", () => {
    const two = planRestore(
      heldDoc([
        heldItem("old-1", { heldAt: iso(NOW - 30 * HOUR) }),
        heldItem("kept", { heldAt: iso(NOW - HOUR) }),
        heldItem("old-2", { heldAt: iso(NOW - 26 * HOUR) }),
      ]),
      INPUT,
    );
    expect(two.arbiter.items.at(-1)).toEqual({
      id: LEFT_OUT_ID,
      kind: "briefing",
      urgency: "digestible",
      text: "2 older updates were left out.",
      plain: "2 older updates were left out.",
      queuedAt: iso(NOW),
    });
    expect(two.arbiter.items.map((item) => item.id)).toEqual(["kept", LEFT_OUT_ID]);
    expect(two.digestMarks.at(-1)).toEqual([
      LEFT_OUT_ID,
      { outsideText: false, seenOnScreen: [], keys: [], category: "briefing" },
    ]);

    const one = planRestore(heldDoc([heldItem("old", { heldAt: iso(NOW - 30 * HOUR) })]), INPUT);
    expect(one.arbiter.items).toHaveLength(1);
    expect(one.arbiter.items[0]).toMatchObject({
      id: LEFT_OUT_ID,
      plain: "1 older update was left out.",
    });
    expect(leftOutText(1)).toBe("1 older update was left out.");
    expect(leftOutText(5)).toBe("5 older updates were left out.");

    // An earlier restart's line is never too old itself, and its count is carried into one line.
    const carried = planRestore(
      heldDoc([
        heldItem(LEFT_OUT_ID, {
          kind: "briefing",
          category: "briefing",
          text: "3 older updates were left out.",
          plain: "3 older updates were left out.",
          heldAt: iso(NOW - 48 * HOUR),
        }),
        heldItem("old", { heldAt: iso(NOW - 30 * HOUR) }),
      ]),
      INPUT,
    );
    expect(carried.arbiter.items.map((item) => [item.id, item.plain])).toEqual([
      [LEFT_OUT_ID, "4 older updates were left out."],
    ]);

    // Past the cap the oldest go, counted; the line takes one place in it.
    const full = planRestore(
      heldDoc([1, 2, 3, 4].map((n) => heldItem(`item-${n}`, { heldAt: iso(NOW - n * HOUR) }))),
      { ...INPUT, maxDigest: 3 },
    );
    expect(full.arbiter.items.map((item) => item.id)).toEqual(["item-2", "item-1", LEFT_OUT_ID]);
    expect(full.arbiter.items.at(-1)?.plain).toBe("2 older updates were left out.");
    expect(full.dropped.overflow).toBe(2);
    // Exactly at the cap, with nothing left out, nothing is dropped for a line.
    const exact = planRestore(
      heldDoc([1, 2, 3].map((n) => heldItem(`item-${n}`, { heldAt: iso(NOW - n * HOUR) }))),
      { ...INPUT, maxDigest: 3 },
    );
    expect(exact.arbiter.items.map((item) => item.id)).toEqual(["item-3", "item-2", "item-1"]);
  });

  it("passes on a return only from a state that has a lead", () => {
    expect(planRestore(heldDoc([heldItem("a")]), INPUT).arbiter.returnFrom).toBe("away_from_desk");
    expect(
      planRestore(heldDoc([heldItem("a")], { returnFrom: "idle_at_desk" }), INPUT).arbiter
        .returnFrom,
    ).toBeNull();
    expect(
      planRestore(heldDoc([heldItem("a")], { returnFrom: "conversational" }), INPUT).arbiter
        .returnFrom,
    ).toBeNull();
  });
});

// --- The owner -------------------------------------------------------------------------------

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
let keyringBefore: string | undefined;

beforeEach(() => {
  keyringBefore = process.env["ASTRA_NAVI_NO_OS_KEYRING"];
  process.env["ASTRA_NAVI_NO_OS_KEYRING"] = "1";
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  if (keyringBefore === undefined) delete process.env["ASTRA_NAVI_NO_OS_KEYRING"];
  else process.env["ASTRA_NAVI_NO_OS_KEYRING"] = keyringBefore;
  vi.restoreAllMocks();
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-held-for-later-"));
  dirs.push(dir);
  return dir;
}

interface Gate {
  promise: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

interface Clock {
  ms: number;
}

/** One start of hers: an arbiter, the owner opened on it, then Initiative attached. */
interface World {
  arbiter: AttentionArbiter;
  owner: HeldForLater;
  initiative: Initiative;
  deliver: ReturnType<typeof vi.fn<InitiativeDeps["deliver"]>>;
  warn: ReturnType<typeof vi.fn<(message: string) => void>>;
  state: { dnd: boolean; signals: AttentionSignals };
  /** Holds Initiative's drain at `whenFree` until `free()`. */
  busy(): void;
  free(): void;
}

async function start(
  document: SealedDocument,
  dataDir: string,
  options: {
    clock?: Clock;
    dnd?: boolean;
    focusFlushDelayMs?: number;
    alertsRaised?: Record<string, number>;
    attach?: boolean;
    /** Where Initiative reads the desk from; by default `state.signals`, at once. */
    signals?: () => Promise<AttentionSignals> | AttentionSignals;
  } = {},
): Promise<World> {
  const clock = options.clock ?? { ms: NOW };
  const state = { dnd: options.dnd ?? false, signals: AWAY };
  const arbiter = new AttentionArbiter({
    now: () => new Date(clock.ms),
    ...(options.focusFlushDelayMs !== undefined
      ? { focusFlushDelayMs: options.focusFlushDelayMs }
      : {}),
  });
  const warn = vi.fn<(message: string) => void>();
  const owner = await HeldForLater.open({
    document,
    dataDir,
    arbiter,
    alertsRaised: () => options.alertsRaised ?? {},
    doNotDisturb: () => state.dnd,
    now: () => clock.ms,
    warn,
  });
  cleanups.push(() => owner.stop());
  let busy: Gate | null = null;
  const deliver = vi.fn<InitiativeDeps["deliver"]>();
  const initiative = new Initiative({
    deliver,
    whenFree: () => busy?.promise ?? Promise.resolve(),
    doNotDisturb: () => state.dnd,
    now: () => clock.ms,
  });
  initiative.attachAttentionArbiter(arbiter, options.signals ?? (() => state.signals));
  if (options.attach !== false) owner.attachInitiative(initiative);
  return {
    arbiter,
    owner,
    initiative,
    deliver,
    warn,
    state,
    busy(): void {
      busy = gate();
    },
    free(): void {
      const held = busy;
      busy = null;
      held?.open();
    },
  };
}

function plainDocument(dir: string): SealedDocument {
  return new SealedDocument(join(dir, HELD_FOR_LATER_PLAIN));
}

async function readDoc(document: SealedDocument): Promise<HeldDocument | null> {
  const text = await document.read();
  return text === null ? null : heldDocumentSchema.parse(JSON.parse(text));
}

async function seed(document: SealedDocument, doc: HeldDocument): Promise<void> {
  await document.write(JSON.stringify(doc));
}

/** Lets every queued microtask and immediate run, so a write that would start has started. */
async function settle(): Promise<void> {
  for (let n = 0; n < 5; n += 1) await new Promise((resolve) => setImmediate(resolve));
}

function raiseAway(world: World, text: string, extra: { key?: string } = {}): void {
  world.state.signals = AWAY;
  world.initiative.raise({
    kind: "alert",
    requested: false,
    urgency: "digestible",
    outsideText: true,
    text,
    ...extra,
  });
}

/** Every byte of every file under `dir`, folders included. */
function everyByte(dir: string): string {
  const parts: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) parts.push(everyByte(path));
    else parts.push(readFileSync(path).toString("latin1"));
  }
  return parts.join("\n");
}

function sealedStore(dir: string): EncryptedStore {
  return new EncryptedStore({ dataDir: dir, passphrase: "held-for-later-pass-not-a-secret" });
}

describe("HeldForLater (G44)", () => {
  it("writes nothing before attachInitiative, then one write", async () => {
    const dir = await makeDir();
    const document = plainDocument(dir);
    await seed(document, heldDoc([heldItem("kept", { heldAt: iso(NOW - HOUR) })]));
    const write = vi.spyOn(document, "write");
    const world = await start(document, dir, { attach: false });
    expect(world.arbiter.queuedDigest().map((item) => item.id)).toEqual(["kept"]);

    // Changes before Initiative exists are not saved yet.
    world.arbiter.holdInDigest({
      id: "agenda-1",
      kind: "agenda",
      urgency: "digestible",
      text: "the agenda",
    });
    world.arbiter.observeSignals(AWAY);
    await settle();
    expect(write).not.toHaveBeenCalled();

    world.owner.attachInitiative(world.initiative);
    await world.owner.stop();
    expect(write).toHaveBeenCalledTimes(1);
    const saved = await readDoc(document);
    expect(saved?.items.map((item) => item.id)).toEqual(["kept", "agenda-1"]);
    // The restored item kept its marks; one no record describes is outside text.
    expect(saved?.items.map((item) => item.outsideText)).toEqual([false, true]);
    expect(world.deliver).not.toHaveBeenCalled();
  });

  it("a first start with no document and nothing held makes no file", async () => {
    const dir = await makeDir();
    const document = plainDocument(dir);
    const write = vi.spyOn(document, "write");
    const world = await start(document, dir);
    // A moved baseline with nothing held is still nothing to save.
    world.arbiter.observeSignals(AWAY);
    await settle();
    await world.owner.stop();
    expect(write).not.toHaveBeenCalled();
    expect(readdirSync(dir).filter((name) => name.startsWith("held-for-later"))).toEqual([]);

    // The file appears at the first real hold.
    const next = await start(document, dir);
    raiseAway(next, "the first thing held");
    await next.owner.stop();
    expect(write).toHaveBeenCalledTimes(1);
    expect((await readDoc(document))?.items.map((item) => item.text)).toEqual([
      "the first thing held",
    ]);
  });

  it("coalesces a burst of changes into at most two writes", async () => {
    const dir = await makeDir();
    const document = plainDocument(dir);
    // A document from an earlier start, so attaching writes at once.
    await seed(document, heldDoc([]));
    const first = gate();
    const write = vi.spyOn(document, "write");
    const original = SealedDocument.prototype.write;
    write.mockImplementationOnce(async (text: string) => {
      await first.promise;
      await original.call(document, text);
    });
    const world = await start(document, dir);
    await settle();
    expect(write).toHaveBeenCalledTimes(1);

    for (let n = 1; n <= 5; n += 1) raiseAway(world, `update ${n}`);
    await settle();
    // One write in flight; the burst waits as one more.
    expect(write).toHaveBeenCalledTimes(1);
    first.open();
    await world.owner.stop();
    expect(write).toHaveBeenCalledTimes(2);
    expect((await readDoc(document))?.items.map((item) => item.text)).toEqual([
      "update 1",
      "update 2",
      "update 3",
      "update 4",
      "update 5",
    ]);
  });

  it("skips a write whose content is what was last written, and retries a failed one at the next change", async () => {
    const dir = await makeDir();
    const document = plainDocument(dir);
    // A document from an earlier start, so attaching writes at once.
    await seed(document, heldDoc([]));
    const write = vi.spyOn(document, "write");
    const world = await start(document, dir);
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    await write.mock.results[0]?.value;

    // With nothing held, a moved baseline is saved as nothing: no write.
    world.arbiter.observeSignals(AWAY);
    world.arbiter.observeSignals(IDLE);
    await settle();
    expect(write).toHaveBeenCalledTimes(1);

    write.mockRejectedValueOnce(Object.assign(new Error(MARKER), { code: "ENOSPC" }));
    raiseAway(world, `${MARKER} first`);
    await vi.waitFor(() => expect(world.warn).toHaveBeenCalledTimes(1));
    expect(world.warn.mock.calls[0]?.[0]).toContain("ENOSPC");
    expect(world.warn.mock.calls[0]?.[0]).not.toContain(MARKER);
    raiseAway(world, "second");
    await world.owner.stop();
    expect(write).toHaveBeenCalledTimes(3);
    expect((await readDoc(document))?.items.map((item) => item.text)).toEqual([
      `${MARKER} first`,
      "second",
    ]);
  });

  it("a stop tries a failed last write once more, and never throws", async () => {
    const dir = await makeDir();
    const document = plainDocument(dir);
    const write = vi.spyOn(document, "write");
    const world = await start(document, dir);
    write.mockRejectedValueOnce(Object.assign(new Error("full"), { code: "ENOSPC" }));
    raiseAway(world, "held when the disk was full");
    await vi.waitFor(() => expect(world.warn).toHaveBeenCalledTimes(1));
    expect(await readDoc(document)).toBeNull();

    // No change comes after the failure: the stop itself tries again.
    await world.owner.stop();
    expect(write).toHaveBeenCalledTimes(2);
    expect((await readDoc(document))?.items.map((item) => item.text)).toEqual([
      "held when the disk was full",
    ]);

    // A retry that fails too is warned about, and the stop still resolves.
    const dir2 = await makeDir();
    const document2 = plainDocument(dir2);
    const write2 = vi.spyOn(document2, "write");
    const failing = await start(document2, dir2);
    write2.mockRejectedValue(Object.assign(new Error("full"), { code: "ENOSPC" }));
    raiseAway(failing, "still held");
    await vi.waitFor(() => expect(failing.warn).toHaveBeenCalledTimes(1));
    await expect(failing.owner.stop()).resolves.toBeUndefined();
    expect(write2).toHaveBeenCalledTimes(2);
    expect(failing.warn).toHaveBeenCalledTimes(2);
  });

  it("an item stays until its telling reaches deliver: a stop between the flush and the telling keeps it", async () => {
    // A flush tells the arbiter's listeners before Initiative makes the telling's records (a
    // manual flush), or after (the return flush): the saved document has it either way.
    const dir = await makeDir();
    const document = plainDocument(dir);
    const world = await start(document, dir);
    raiseAway(world, "the disk is full", { key: "disk" });
    await vi.waitFor(async () => {
      expect((await readDoc(document))?.items.map((item) => item.text)).toEqual([
        "the disk is full",
      ]);
    });
    const write = vi.spyOn(document, "write");
    world.busy();
    world.initiative.flushAttentionDigest("While you were away:");
    expect(world.arbiter.queuedCount).toBe(0);
    await settle();
    expect(world.owner.currentDocument().items.map((item) => item.text)).toEqual([
      "the disk is full",
    ]);
    await vi.waitFor(async () => {
      expect((await readDoc(document))?.items.map((item) => item.text)).toEqual([
        "the disk is full",
      ]);
    });
    // No write after the flush ever left it out, not even for a moment.
    for (const [text] of write.mock.calls) expect(text).toContain("the disk is full");
    write.mockRestore();
    world.free();
    await vi.waitFor(() => expect(world.deliver).toHaveBeenCalledTimes(1));
    // Told: it leaves, and the empty document keeps nothing of the moment.
    await vi.waitFor(async () => {
      expect(await readDoc(document)).toMatchObject({
        baseline: null,
        returnFrom: null,
        lineages: [],
        items: [],
      });
    });
    await world.owner.stop();

    // The return flush, stopped before its telling is delivered.
    const dir2 = await makeDir();
    const document2 = plainDocument(dir2);
    const returned = await start(document2, dir2, { focusFlushDelayMs: 0 });
    raiseAway(returned, "the build failed", { key: "build" });
    await vi.waitFor(async () => expect((await readDoc(document2))?.items).toHaveLength(1));
    const write2 = vi.spyOn(document2, "write");
    returned.busy();
    returned.arbiter.observeSignals(AWAY);
    returned.arbiter.observeSignals(IDLE);
    await vi.waitFor(() => expect(returned.arbiter.queuedCount).toBe(0));
    expect(returned.initiative.heldState().records).toHaveLength(1);
    await returned.owner.stop();
    const saved = await readDoc(document2);
    expect(saved?.items.map((item) => [item.text, item.from, item.outsideText])).toEqual([
      ["the build failed", "digest", true],
    ]);
    expect(saved?.returnFrom).toBe("away_from_desk");
    expect(write2).toHaveBeenCalled();
    for (const [text] of write2.mock.calls) expect(text).toContain("the build failed");
    expect(returned.deliver).not.toHaveBeenCalled();
    returned.free();
  });

  it("a restart loop before the return tells nothing at either start and keeps heldAt", async () => {
    const dir = await makeDir();
    const document = plainDocument(dir);
    const clock: Clock = { ms: NOW };
    await seed(
      document,
      heldDoc([
        heldItem("a", { heldAt: iso(NOW - HOUR) }),
        heldItem("b", { heldAt: iso(NOW - HOUR / 2) }),
        heldItem("old-1", { heldAt: iso(NOW - 30 * HOUR) }),
        heldItem("old-2", { heldAt: iso(NOW - 40 * HOUR) }),
      ]),
    );

    const first = await start(document, dir, { clock, focusFlushDelayMs: 0 });
    first.arbiter.observeSignals(AWAY);
    await settle();
    await first.owner.stop();
    expect(first.deliver).not.toHaveBeenCalled();
    expect(first.arbiter.hasPendingAutoFlush()).toBe(false);
    const afterFirst = await readDoc(document);
    expect(afterFirst?.items.map((item) => [item.id, item.heldAt])).toEqual([
      ["a", iso(NOW - HOUR)],
      ["b", iso(NOW - HOUR / 2)],
      [LEFT_OUT_ID, iso(NOW)],
    ]);
    expect(afterFirst?.items.at(-1)?.plain).toBe("2 older updates were left out.");

    // Nearly a day later, still away: "a" is now too old, and its count joins the line.
    clock.ms = NOW + 23 * HOUR + HOUR / 4;
    const second = await start(document, dir, { clock, focusFlushDelayMs: 0 });
    second.arbiter.observeSignals(AWAY);
    await settle();
    await second.owner.stop();
    expect(second.deliver).not.toHaveBeenCalled();
    const afterSecond = await readDoc(document);
    expect(afterSecond?.items.map((item) => [item.id, item.heldAt])).toEqual([
      ["b", iso(NOW - HOUR / 2)],
      [LEFT_OUT_ID, iso(clock.ms)],
    ]);
    expect(afterSecond?.items.filter((item) => item.id === LEFT_OUT_ID)).toHaveLength(1);
    expect(afterSecond?.items.at(-1)?.plain).toBe("3 older updates were left out.");
  });

  it("a flushed summary held for do-not-disturb is restored after a restart", async () => {
    const dir = await makeDir();
    const document = plainDocument(dir);
    const first = await start(document, dir, { focusFlushDelayMs: 0 });
    raiseAway(first, "a web page says the build is broken", { key: "page" });
    first.arbiter.observeSignals(AWAY);
    first.arbiter.observeSignals(IDLE);
    // Do-not-disturb goes on inside the return's short wait.
    first.state.dnd = true;
    await vi.waitFor(() => expect(first.arbiter.queuedCount).toBe(0));
    expect(first.initiative.heldCount).toBe(1);
    await first.owner.stop();
    expect(first.deliver).not.toHaveBeenCalled();

    const second = await start(document, dir, { dnd: true });
    expect(second.arbiter.queuedDigest().map((item) => item.text)).toEqual([
      "a web page says the build is broken",
    ]);
    await settle();
    expect(second.deliver).not.toHaveBeenCalled();

    second.state.dnd = false;
    second.initiative.release();
    await vi.waitFor(() => expect(second.deliver).toHaveBeenCalledTimes(1));
    const [text, options] = second.deliver.mock.calls[0] ?? [];
    expect(text).toContain("a web page says the build is broken");
    expect(options?.outsideText).toBe(true);
    await vi.waitFor(async () => expect((await readDoc(document))?.items).toEqual([]));
  });

  it(
    "a document that will not open: a warning without item text, an empty start, and a set-aside at the next write",
    async () => {
      const dir = await makeDir();
      const enc = sealedStore(dir);
      await writeFile(join(dir, HELD_FOR_LATER_FILE), `${MARKER} these bytes are not sealed`);
      const document = new SealedDocument(join(dir, HELD_FOR_LATER_PLAIN), enc);
      const world = await start(document, dir);
      expect(world.warn).toHaveBeenCalled();
      for (const [message] of world.warn.mock.calls) expect(message).not.toContain(MARKER);
      expect(world.arbiter.queuedDigest()).toEqual([]);

      raiseAway(world, "after the start");
      await world.owner.stop();
      const asides = readdirSync(dir).filter(isHeldForLaterSetAside);
      expect(asides).toHaveLength(1);
      expect(readFileSync(join(dir, asides[0] ?? "")).toString()).toContain(MARKER);
      const reread = new SealedDocument(join(dir, HELD_FOR_LATER_PLAIN), enc);
      expect((await readDoc(reread))?.items.map((item) => item.text)).toEqual(["after the start"]);
    },
    testLimit(20_000),
  );

  it(
    "any read error keeps the saved copy aside before the first write, and a missing one is no error",
    async () => {
      // The sweep of stray temporaries, or the check of a plain copy brought in, can fail while
      // the sealed copy itself is fine: it is never written over.
      const dir = await makeDir();
      const enc = sealedStore(dir);
      const document = new SealedDocument(join(dir, HELD_FOR_LATER_PLAIN), enc);
      await seed(document, heldDoc([heldItem("kept", { text: MARKER })]));
      vi.spyOn(document, "read").mockRejectedValueOnce(
        Object.assign(new Error(MARKER), { code: "EACCES" }),
      );
      const world = await start(document, dir);
      expect(world.warn).toHaveBeenCalled();
      for (const [message] of world.warn.mock.calls) expect(message).not.toContain(MARKER);
      expect(world.arbiter.queuedDigest()).toEqual([]);

      raiseAway(world, "after the read failed");
      await world.owner.stop();
      const asides = readdirSync(dir).filter(isHeldForLaterSetAside);
      expect(asides).toHaveLength(1);
      const keptBytes = readFileSync(join(dir, asides[0] ?? "")).toString("utf8");
      expect(enc.unseal(keptBytes, HELD_FOR_LATER_FILE).toString()).toContain(MARKER);
      const reread = new SealedDocument(join(dir, HELD_FOR_LATER_PLAIN), enc);
      expect((await readDoc(reread))?.items.map((item) => item.text)).toEqual([
        "after the read failed",
      ]);

      // The same error with no saved copy at all: nothing to keep aside, and the write goes on.
      const empty = await makeDir();
      const fresh = new SealedDocument(join(empty, HELD_FOR_LATER_PLAIN), sealedStore(empty));
      vi.spyOn(fresh, "read").mockRejectedValueOnce(
        Object.assign(new Error("sweep"), { code: "EACCES" }),
      );
      const second = await start(fresh, empty);
      raiseAway(second, "the first thing held");
      await second.owner.stop();
      expect(readdirSync(empty).filter(isHeldForLaterSetAside)).toEqual([]);
      for (const [message] of second.warn.mock.calls) expect(message).not.toContain("not saved");
      expect((await readDoc(fresh))?.items.map((item) => item.text)).toEqual([
        "the first thing held",
      ]);
    },
    testLimit(20_000),
  );

  it(
    "an unknown version or bad shape is treated as will-not-open",
    async () => {
      // Sealed and opened, but not a version this one reads: kept aside, never written over.
      const dir = await makeDir();
      const enc = sealedStore(dir);
      const document = new SealedDocument(join(dir, HELD_FOR_LATER_PLAIN), enc);
      await seed(document, { ...heldDoc([heldItem("x", { text: MARKER })]), v: 2 } as never);
      const world = await start(document, dir);
      expect(world.warn).toHaveBeenCalled();
      for (const [message] of world.warn.mock.calls) expect(message).not.toContain(MARKER);
      expect(world.arbiter.queuedDigest()).toEqual([]);
      await world.owner.stop();
      const asides = readdirSync(dir).filter(isHeldForLaterSetAside);
      expect(asides).toHaveLength(1);
      // Kept as it was, sealed under the name it was written as.
      const keptBytes = readFileSync(join(dir, asides[0] ?? "")).toString("utf8");
      expect(enc.unseal(keptBytes, HELD_FOR_LATER_FILE).toString()).toContain(MARKER);
      expect((await readDoc(document))?.items).toEqual([]);

      // A bad shape, and text that is not JSON at all (a parse error quotes what it read).
      for (const bad of [
        JSON.stringify({ ...heldDoc([]), items: [{ id: "x", text: MARKER }] }),
        `{ "v": 1, "text": "${MARKER}`,
      ]) {
        const plainDir = await makeDir();
        await writeFile(join(plainDir, HELD_FOR_LATER_PLAIN), bad);
        const plain = await start(plainDocument(plainDir), plainDir);
        expect(plain.warn).toHaveBeenCalled();
        for (const [message] of plain.warn.mock.calls) expect(message).not.toContain(MARKER);
        expect(plain.arbiter.queuedDigest()).toEqual([]);
        await plain.owner.stop();
        const kept = readdirSync(plainDir).filter((name) =>
          /^held-for-later\.json\.unopened-[0-9a-f]+$/.test(name),
        );
        expect(kept).toHaveLength(1);
        expect(readFileSync(join(plainDir, kept[0] ?? "")).toString()).toBe(bad);
      }
    },
    testLimit(20_000),
  );

  it(
    "with a real store the file is sealed: no item text in any file's bytes, no held-for-later.json",
    async () => {
      const dir = await makeDir();
      const enc = sealedStore(dir);
      const document = new SealedDocument(join(dir, HELD_FOR_LATER_PLAIN), enc);
      const world = await start(document, dir);
      raiseAway(world, `${MARKER} is what the page said`, { key: "page" });
      await world.owner.stop();
      expect(existsSync(join(dir, HELD_FOR_LATER_FILE))).toBe(true);
      expect(existsSync(join(dir, HELD_FOR_LATER_PLAIN))).toBe(false);
      expect(everyByte(dir)).not.toContain(MARKER);

      const again = await start(new SealedDocument(join(dir, HELD_FOR_LATER_PLAIN), enc), dir);
      expect(again.arbiter.queuedDigest().map((item) => item.text)).toEqual([
        `${MARKER} is what the page said`,
      ]);
      expect(again.deliver).not.toHaveBeenCalled();
      await again.owner.stop();
      expect(everyByte(dir)).not.toContain(MARKER);
    },
    testLimit(20_000),
  );

  it("forget() empties both holds, removes the file and its set-asides, and a write in flight does not bring it back", async () => {
    const dir = await makeDir();
    const document = plainDocument(dir);
    const world = await start(document, dir);
    raiseAway(world, "in the digest", { key: "digest" });
    world.state.dnd = true;
    world.initiative.raise({ kind: "alert", requested: false, text: "held back", key: "held" });
    await vi.waitFor(async () => {
      expect((await readDoc(document))?.items.map((item) => item.text)).toEqual([
        "in the digest",
        "held back",
      ]);
    });
    expect(world.arbiter.queuedCount).toBe(1);
    expect(world.initiative.heldCount).toBe(1);

    // The next write is held in flight.
    const inFlight = gate();
    const write = vi.spyOn(document, "write");
    const original = SealedDocument.prototype.write;
    write.mockImplementation(async (text: string) => {
      await inFlight.promise;
      await original.call(document, text);
    });
    world.initiative.raise({ kind: "alert", requested: false, text: "held too", key: "too" });
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    await writeFile(join(dir, `${HELD_FOR_LATER_FILE}.unopened-0123abcd`), "kept aside");
    await writeFile(join(dir, `${HELD_FOR_LATER_FILE}.unopened-89ef`), "kept aside");
    await writeFile(join(dir, "conversation.enc.unopened-0123abcd"), "not this one");

    const forgetting = world.owner.forget();
    expect(world.arbiter.queuedCount).toBe(0);
    expect(world.initiative.heldCount).toBe(0);
    expect(world.initiative.heldState()).toEqual({
      digestMarks: [],
      records: [],
      tellingFrom: null,
    });
    // A removal that did not wait for the write in flight would be done by now.
    await settle();
    inFlight.open();
    await forgetting;
    // The write in flight has landed, and the file is still gone.
    await write.mock.results[0]?.value;
    expect(write).toHaveBeenCalledTimes(1);
    expect(existsSync(join(dir, HELD_FOR_LATER_PLAIN))).toBe(false);
    expect(readdirSync(dir).filter(isHeldForLaterSetAside)).toEqual([]);
    expect(existsSync(join(dir, "conversation.enc.unopened-0123abcd"))).toBe(true);
    await settle();
    expect(existsSync(join(dir, HELD_FOR_LATER_PLAIN))).toBe(false);

    // Later changes are saved as usual.
    write.mockRestore();
    world.state.dnd = false;
    raiseAway(world, "after forgetting");
    await world.owner.stop();
    expect((await readDoc(document))?.items.map((item) => item.text)).toEqual(["after forgetting"]);
  });

  it("the restore line goes to stderr, and only when something came back or was left out", async () => {
    /** Opens the document as the daemon does: no `warn` given, so the owner's own channel. */
    const openPlain = async (dir: string, alertsRaised: Record<string, number> = {}) => {
      const owner = await HeldForLater.open({
        document: plainDocument(dir),
        dataDir: dir,
        arbiter: new AttentionArbiter({ now: () => new Date(NOW) }),
        alertsRaised: () => alertsRaised,
        doNotDisturb: () => false,
        now: () => NOW,
      });
      await owner.stop();
    };
    const stdout = vi.spyOn(process.stdout, "write");
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const ours = (spy: { mock: { calls: unknown[][] } }): string[] =>
      spy.mock.calls
        .map((call) => call.map(String).join(" "))
        .filter((line) => line.includes("[held-for-later]"));

    // Everything was told: the document was rewritten empty. A CLI's `--json` reads stdout.
    const empty = await makeDir();
    await seed(plainDocument(empty), heldDoc([]));
    await openPlain(empty);
    // Everything in it was told since it was held.
    const allTold = await makeDir();
    await seed(
      plainDocument(allTold),
      heldDoc([heldItem("told", { keys: ["told"], text: MARKER })]),
    );
    await openPlain(allTold, { told: NOW });
    expect(ours(stdout)).toEqual([]);
    expect(ours(info)).toEqual([]);
    expect(ours(log)).toEqual([]);
    expect(ours(warn)).toHaveLength(1);
    expect(ours(warn)[0]).toContain("1 told since");

    // One restored: its counts on stderr, never its words.
    const restoring = await makeDir();
    await seed(
      plainDocument(restoring),
      heldDoc([heldItem("kept", { text: MARKER, plain: MARKER })]),
    );
    await openPlain(restoring);
    expect(ours(stdout)).toEqual([]);
    expect(ours(info)).toEqual([]);
    expect(ours(log)).toEqual([]);
    expect(ours(warn)).toHaveLength(2);
    expect(ours(warn)[1]).toContain("restored 1 held for later in the digest");
    for (const line of ours(warn)) expect(line).not.toContain(MARKER);
  });

  it("forget() is not undone by a held summary still on its way to be told", async () => {
    const dir = await makeDir();
    const document = plainDocument(dir);
    const world = await start(document, dir, { dnd: true });
    world.initiative.raise({
      kind: "alert",
      requested: false,
      outsideText: true,
      text: `${MARKER} a page said so`,
    });
    expect(world.initiative.heldCount).toBe(1);
    await vi.waitFor(async () => expect((await readDoc(document))?.items).toHaveLength(1));

    // Do-not-disturb goes off: what was held is handed on as one telling, which waits for her to
    // be free. Meanwhile he steps away, and asks her to forget.
    world.busy();
    world.state.dnd = false;
    world.initiative.release();
    world.state.signals = AWAY;
    await world.owner.forget();
    expect(existsSync(join(dir, HELD_FOR_LATER_PLAIN))).toBe(false);

    // The telling goes nowhere: not into the digest for his return, not held again.
    world.free();
    await settle();
    expect(world.arbiter.queuedCount).toBe(0);
    expect(world.initiative.heldCount).toBe(0);
    await world.owner.stop();
    expect((await readDoc(document))?.items ?? []).toEqual([]);
    expect(everyByte(dir)).not.toContain(MARKER);
    expect(world.deliver).not.toHaveBeenCalled();
  });

  describe("forget() while a telling already taken waits for the desk's reading", () => {
    /**
     * Do-not-disturb goes off: what was held is handed on as one telling, and the drain takes it
     * out of the queue, then waits for the desk's reading. He asks her to forget while it waits.
     */
    async function takenAndWaiting(key?: string): Promise<{
      world: World;
      dir: string;
      document: SealedDocument;
      answer: (signals: AttentionSignals) => void;
    }> {
      const dir = await makeDir();
      const document = plainDocument(dir);
      let reading: {
        promise: Promise<AttentionSignals>;
        answer: (s: AttentionSignals) => void;
      } | null = null;
      let asked = 0;
      const world = await start(document, dir, {
        dnd: true,
        signals: () => {
          asked += 1;
          return reading?.promise ?? world.state.signals;
        },
      });
      world.initiative.raise({
        kind: "alert",
        requested: false,
        outsideText: true,
        text: `${MARKER} a page said so`,
        ...(key !== undefined ? { key } : {}),
      });
      expect(world.initiative.heldCount).toBe(1);
      await vi.waitFor(async () => expect((await readDoc(document))?.items).toHaveLength(1));

      let answer: (signals: AttentionSignals) => void = () => undefined;
      const promise = new Promise<AttentionSignals>((resolve) => {
        answer = resolve;
      });
      reading = { promise, answer };
      const before = asked;
      world.state.dnd = false;
      world.initiative.release();
      await vi.waitFor(() => expect(asked).toBeGreaterThan(before));
      await settle();
      await world.owner.forget();
      expect(existsSync(join(dir, HELD_FOR_LATER_PLAIN))).toBe(false);
      return { world, dir, document, answer };
    }

    it("he is away when the reading comes: nothing goes back into the digest or onto disk", async () => {
      const { world, dir, document, answer } = await takenAndWaiting();
      answer(AWAY);
      await settle();
      expect(world.arbiter.queuedCount).toBe(0);
      expect(world.initiative.heldCount).toBe(0);
      await world.owner.stop();
      expect((await readDoc(document))?.items ?? []).toEqual([]);
      expect(everyByte(dir)).not.toContain(MARKER);
      expect(world.deliver).not.toHaveBeenCalled();
    });

    it("he is at the desk when the reading comes: what was forgotten is not told", async () => {
      const { world, answer } = await takenAndWaiting();
      answer(IDLE);
      await settle();
      expect(world.deliver).not.toHaveBeenCalled();
      expect(world.arbiter.queuedCount).toBe(0);
      expect(world.initiative.heldCount).toBe(0);
    });

    it("what was forgotten may be raised again: its told-ledger key is let go", async () => {
      const { world, answer } = await takenAndWaiting("page:42");
      answer(IDLE);
      await settle();
      expect(world.deliver).not.toHaveBeenCalled();
      // Never told, so the same page coming back is not taken for a repeat.
      world.state.signals = IDLE;
      expect(
        world.initiative.raise({
          kind: "alert",
          requested: false,
          outsideText: true,
          text: "the page came back",
          key: "page:42",
        }),
      ).toBe(true);
    });
  });

  it("forget() before attachInitiative drops what was still to be restored", async () => {
    const dir = await makeDir();
    const document = plainDocument(dir);
    await seed(
      document,
      heldDoc([
        heldItem("a"),
        heldItem("held-1", { from: "held", heldFor: "dnd", keys: ["quiet"] }),
      ]),
    );
    const world = await start(document, dir, { dnd: true, attach: false });
    expect(world.arbiter.queuedCount).toBe(1);
    expect(world.owner.currentDocument().items.map((item) => item.id)).toEqual(["a", "held-1"]);
    await world.owner.forget();
    expect(world.arbiter.queuedCount).toBe(0);
    expect(existsSync(join(dir, HELD_FOR_LATER_PLAIN))).toBe(false);
    world.owner.attachInitiative(world.initiative);
    expect(world.initiative.heldCount).toBe(0);
    await world.owner.stop();
    expect((await readDoc(document))?.items ?? []).toEqual([]);
  });
});
