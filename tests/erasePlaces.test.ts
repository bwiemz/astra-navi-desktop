import { readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DreamingJournal } from "../src/core/dreamingJournal.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import type { ErasureCascadeExecutionResult } from "../src/core/erasureCascade.ts";
import { PlaceEraser, type WordStores } from "../src/core/erasurePlaces.ts";
import { erasedHolding } from "../src/core/erasureLiveSurfaces.ts";
import { planMission } from "../src/core/missionPlan.ts";
import { EVERYTHING, listOfWords, type Erased, type WordsKept } from "../src/core/wordsKept.ts";
import type { DaemonIpcServer } from "../src/daemon/ipcServer.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import { daemonWordStores } from "../src/daemon/runtime/wordStores.ts";
import type { DaemonRuntimeHost } from "../src/daemon/runtime/types.ts";
import {
  KEPT_PLACES,
  placeOf,
  WORD_PLACE_IDS,
  WORD_PLACES,
  type WordPlace,
  type WordPlaceId,
} from "../src/shared/wordPlaces.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { dataKeysOf, makeRig, newDaemon, rpc, scriptModel, type Rig } from "./helpers/zpDataDir.ts";

/**
 * "Erase everything about ..." over the whole of a running daemon: every place of the one list
 * (`shared/wordPlaces.ts`) is filled with words of two people, and one of them is erased.
 */

const GONE = "Marten Holt";
const STAYS = "Anna Berg";

/** The sealed files another program has open: neither read nor written until taken out again. */
const busy = new Set<string>();
const dirs: string[] = [];
const cleanups: (() => Promise<unknown>)[] = [];
/** What the model of each daemon answers. */
const scripts = new WeakMap<AstraDaemon, ReturnType<typeof scriptModel>>();

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const refusal = (): Promise<never> =>
    Promise.reject(Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }));
  const { readEncrypted, writeEncrypted } = EncryptedStore.prototype;
  vi.spyOn(EncryptedStore.prototype, "readEncrypted").mockImplementation(function (
    this: EncryptedStore,
    ...args
  ) {
    return busy.has(args[0]) ? refusal() : readEncrypted.apply(this, args);
  });
  vi.spyOn(EncryptedStore.prototype, "writeEncrypted").mockImplementation(function (
    this: EncryptedStore,
    ...args
  ) {
    return busy.has(args[0]) ? refusal() : writeEncrypted.apply(this, args);
  });
});

afterEach(async () => {
  busy.clear();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function start(rig: Rig): Promise<AstraDaemon> {
  const daemon = newDaemon(rig);
  cleanups.push(() => daemon.stop());
  await daemon.start();
  const recall = daemon.getRecall() as unknown as {
    embedder: { embed(texts: string[]): Promise<Float32Array[]> };
  };
  recall.embedder.embed = (texts) =>
    Promise.resolve(texts.map(() => Float32Array.from([0.25, -0.5, 0.75, -1])));
  const script = scriptModel(daemon);
  scripts.set(daemon, script);
  // To his own words only: her notes on what he said before stand below them.
  script.onPrompt = ({ text }) => {
    const [said = ""] = text.split("\n");
    return Promise.resolve(`Noted: ${[GONE, STAYS].filter((name) => said.includes(name)).join()}.`);
  };
  return daemon;
}

const present = <T>(value: T | null | undefined): T => {
  if (value === null || value === undefined) throw new Error("The daemon did not start this part.");
  return value;
};

async function say(daemon: AstraDaemon, text: string): Promise<void> {
  const brain = present(daemon.getBrain());
  brain.send(text);
  await brain.whenIdle();
  await brain.saveChain;
}

const storesOf = (daemon: AstraDaemon): WordStores =>
  daemonWordStores(daemon as unknown as DaemonRuntimeHost);

const holding = (name: string): Erased => present(erasedHolding([name]));

async function countIn(daemon: AstraDaemon, name: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const [place, store] of Object.entries(storesOf(daemon))) {
    counts[place] = (await store?.find(holding(name)))?.length ?? 0;
  }
  return counts;
}

/** Puts words of `name` into every place there is, as the parts that fill them do. */
async function fill(daemon: AstraDaemon, name: string): Promise<void> {
  const tomorrow = new Date(Date.now() + 86_400_000);
  const words = `call ${name} about the boat`;
  const matter = name === GONE ? "a job interview with" : "a presentation for";
  await say(daemon, `I have ${matter} ${name} tomorrow`);
  await present(daemon.getReminders()).add(words, tomorrow);
  await present(daemon.getAgenda()).add(words, tomorrow, null, false);
  present(daemon.getFastVoiceTimers()).setTimer(3_600_000, words);
  await present(daemon.getDailyRituals()).addMilestone({ title: words, summary: words });
  await present(daemon.getStories()).store.add(
    {
      goal: words,
      items: [
        {
          file: "Boat.cs",
          line: 7,
          code: "CS0103",
          text: `the name '${name}' does not exist`,
        },
      ],
      redForMs: 40 * 60_000,
      failedRuns: 3,
      steps: [{ at: "2026-12-15T11:00:00.000Z", outcome: "failed", branch: "main" }],
      evidence: {
        project: "Boat",
        target: "Editor",
        branch: "main",
        run: "run-7",
        passedAt: "2026-12-15T11:40:00.000Z",
      },
      match: { root: "/tmp/boat", target: "Editor", signatures: [`CS0103 ${name}`] },
    },
    { goal: `${words}, at last` },
  );
  const planned = planMission(
    { title: words, notBefore: tomorrow.toISOString(), steps: [{ title: words, command: "true" }] },
    [],
    new Date(),
  );
  if ("problem" in planned) throw new Error(planned.problem);
  await present(daemon.getMissionBoard()).add(planned.mission);
  await present(daemon.getMissionBoard()).whenSaved();
  await present(daemon.getMissionInbox()).upsertTask({ title: words, summary: words } as never);
  await present(daemon.getOfflineCoordinator()).enqueueDeferredJob({
    kind: "web_request",
    payload: { note: words },
  });
  const inside = daemon as unknown as DaemonRuntimeHost;
  await present(inside.routines).note(`routine-${name}`, words, new Date().toISOString());
  present(inside.gameWatch);
  new DreamingJournal(daemon.getStore()).record({ kind: "promotion", summary: words });
  const senses = present(inside.companionSenses);
  senses.configure({ notificationsEnabled: true });
  senses.setDndState({ manualDnd: true }); // so that it waits for him, and is not told meanwhile
  senses.receiveNotification(
    { app: "Messages", title: name, text: words },
    { id: "phone-1", name: "His phone" },
  );
  const { bridge } = inside.syncConnectors.ensureSyncSubsystem();
  const id = name.replace(" ", "-");
  const heard = await bridge.ingestOfflinePhoneTurns({
    deviceId: "phone-1",
    turns: [
      { id: `turn-${id}`, said: words, reply: `Yes, ${name}.`, at: new Date().toISOString() },
    ],
  });
  const published = bridge.publishOpenLoop({
    id: `loop-${id}`,
    topic: words,
    expiresAt: tomorrow.toISOString(),
  });
  expect([heard.accepted, published.ok]).toEqual([1, true]);
}

/** The files and tables of a stopped or running data folder that hold `name`, opened. */
async function whereOnDisk(rig: Rig, name: string): Promise<{ files: string[]; tables: string[] }> {
  const [key] = dataKeysOf(rig);
  const enc = new EncryptedStore({ dataDir: rig.dataDir, key: present(key) });
  const files: string[] = [];
  const open = [...busy];
  busy.clear(); // what the disk holds is looked at past the other program
  for (const file of readdirSync(rig.dataDir).filter((other) => other.endsWith(".enc"))) {
    const text = await enc.readEncrypted(file).then(
      (bytes) => bytes.toString("latin1"),
      () => "",
    );
    if (text.includes(name)) files.push(file.replace(/\.enc$/, ""));
  }
  for (const file of open) busy.add(file);
  const tables: string[] = [];
  const db = new DatabaseSync(join(rig.dataDir, "her.db"), { readOnly: true });
  try {
    const all = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    for (const table of all.map((row) => String(row["name"]))) {
      const rows = db.prepare(`SELECT * FROM "${table}"`).all();
      const cells = rows.flatMap((row) => Object.values(row));
      const opened = cells.map((cell) => {
        const context = typeof cell === "string" ? enc.sealedFieldContext(cell) : undefined;
        return context === undefined ? String(cell) : enc.openSealedField(String(cell), context);
      });
      if (opened.some((text) => text.includes(name))) tables.push(table);
    }
  } finally {
    db.close();
  }
  return { files, tables };
}

const erase = (daemon: AstraDaemon, name: string): Promise<ErasureCascadeExecutionResult> =>
  rpc(daemon, "memory.erasureCascade", {
    matchTokens: [name],
    reason: `forget ${name}`,
  }) as Promise<ErasureCascadeExecutionResult>;

async function rigged(): Promise<{ rig: Rig; daemon: AstraDaemon }> {
  const rig = await makeRig("astra-erase-places-", dirs);
  const daemon = await start(rig);
  await daemon.getConfigStore().update({ keepTraces: true });
  return { rig, daemon };
}

describe("an erase of someone, over the whole of a running daemon", () => {
  /** Filled by what the test can't run here: a game, the screen, another computer, a backup. */
  const NOT_FILLED: readonly WordPlaceId[] = [
    "heldForLater",
    "failover",
    "orders",
    "play",
    "screen",
    "olderCopies",
  ];

  it(
    "leaves the words in no place, and everything else where it was",
    async () => {
      const { rig, daemon } = await rigged();
      await fill(daemon, STAYS);
      await fill(daemon, GONE);
      await daemon.getTraceFile().whenWritten();
      await daemon.getTrainingSink().whenWritten();
      const memory = present(daemon.getMemoryStore());
      await memory.addOwnerRule(`Never mention ${GONE} at dinner.`, {
        actor: "human_owner",
        ownerConfirmed: true,
      });
      const [stood, before] = [await countIn(daemon, STAYS), await countIn(daemon, GONE)];
      const filled = WORD_PLACE_IDS.filter((place) => !NOT_FILLED.includes(place));
      for (const place of filled) expect(before[place], place).toBeGreaterThan(0);

      const preview = (await rpc(daemon, "memory.erasureCascadePreview", {
        matchTokens: [GONE],
      })) as { counts: { places: Record<string, number> }; kept: string[] };
      expect(Object.keys(preview.counts.places).sort()).toEqual([...filled].sort());
      expect(preview.kept).toContain("rules");
      // A preview takes nothing.
      expect(await countIn(daemon, GONE)).toEqual(before);

      const events: string[] = [];
      vi.spyOn(daemon, "getIpcServer").mockReturnValue({
        broadcastEvent: (event: string) => events.push(event),
      } as unknown as DaemonIpcServer);
      const { receipt } = await erase(daemon, GONE);
      // An open window reads what was said again.
      expect(events).toEqual(["chat:forgotten"]);
      const report = present(receipt.surfaces.wordPlaces);
      expect(report.places.map(({ place }) => place).sort()).toEqual([...filled].sort());
      expect(report.places.some(({ busy: waiting }) => waiting)).toBe(false);
      expect(report.kept).toContain("rules");
      expect(JSON.stringify(receipt)).not.toContain(GONE);

      expect(Object.values(await countIn(daemon, GONE)).every((count) => count === 0)).toBe(true);
      expect(await countIn(daemon, STAYS)).toEqual(stood);
      const left = async (): Promise<string[]> => {
        const { files, tables } = await whereOnDisk(rig, GONE);
        return [
          ...files.filter((file) => placeOf(KEPT_PLACES, "files", file) === null),
          ...tables.filter((table) => placeOf(KEPT_PLACES, "tables", table) === null),
        ];
      };
      expect(await left()).toEqual([]);
      const { files } = await whereOnDisk(rig, STAYS);
      expect(files).toEqual(expect.arrayContaining(["open-loops", "reminders", "journal"]));

      await daemon.stop();
      expect(await left()).toEqual([]);
      const again = await start(rig);
      expect(Object.values(await countIn(again, GONE)).every((count) => count === 0)).toBe(true);
      expect((await countIn(again, STAYS))["reminders"]).toBe(stood["reminders"]);
    },
    testLimit(60_000),
  );

  it(
    "names what was busy, finishes it once it is free, and leaves what he adds meanwhile",
    async () => {
      const { rig, daemon } = await rigged();
      await fill(daemon, GONE);
      busy.add("reminders.enc").add("open-loops.enc");
      const { receipt } = await erase(daemon, GONE);
      const waiting = present(receipt.surfaces.wordPlaces).places.filter((place) => place.busy);
      expect(waiting.map(({ place }) => place).sort()).toEqual(["reminders", "unfinishedMatters"]);
      expect([...daemon.wordPlaces.unfinished].sort()).toEqual(["reminders", "unfinishedMatters"]);
      // No list in memory has it, whatever the disk still holds.
      expect(await present(storesOf(daemon).reminders).find(holding(GONE))).toEqual([]);
      expect((await whereOnDisk(rig, GONE)).files).toEqual(
        expect.arrayContaining(["open-loops", "reminders"]),
      );
      await expect(daemon.wordPlaces.finish()).rejects.toThrow("EBUSY");

      busy.clear();
      await new Promise((later) => setTimeout(later, 5));
      await present(daemon.getReminders()).add(`write to ${GONE}`, new Date(Date.now() + 9e6));
      await daemon.wordPlaces.finish();
      expect(daemon.wordPlaces.unfinished).toEqual([]);
      expect(await present(storesOf(daemon).reminders).find(holding(GONE))).toEqual([
        `write to ${GONE}`,
      ]);
      expect((await whereOnDisk(rig, GONE)).files).not.toContain("open-loops");
    },
    testLimit(60_000),
  );
});

describe("'Forget our conversations'", () => {
  it(
    "empties every place talk with her fills, and no other",
    async () => {
      const { rig, daemon } = await rigged();
      await fill(daemon, GONE);
      await rpc(daemon, "chat.forgetAll", {});
      const left = await countIn(daemon, GONE);
      for (const place of WORD_PLACE_IDS) {
        const { fromTalk }: WordPlace = WORD_PLACES[place];
        if (fromTalk) expect(left[place], place).toBe(0);
      }
      expect(left).toMatchObject({ reminders: 1, agenda: 1, missions: 1 });
      const { files, tables } = await whereOnDisk(rig, "still have to");
      expect([files, tables]).toEqual([[], []]);
    },
    testLimit(60_000),
  );
});

describe("'forget that last message'", () => {
  const LAST = `I am a diabetic, and only ${GONE} knows about it`;

  it(
    "takes it out of every place that keeps a turn, and no write-up is given it",
    async () => {
      const { rig, daemon } = await rigged();
      await say(daemon, `I still have to call ${STAYS} tomorrow.`);
      const stood = await countIn(daemon, STAYS);
      await new Promise((later) => setTimeout(later, 5));
      await say(daemon, LAST);
      await daemon.getTraceFile().whenWritten();
      const brain = present(daemon.getBrain());
      expect(await brain.forgetLastTurn()).toEqual({
        removed: true,
        userText: LAST,
        forgottenMemories: 0,
      });
      expect(await whereOnDisk(rig, "diabetic")).toEqual({ files: [], tables: [] });
      expect(Object.values(await countIn(daemon, "diabetic")).every((n) => n === 0)).toBe(true);
      // What was made of the message before it stays; that one waits for the next only in memory.
      expect(await countIn(daemon, STAYS)).toEqual({ ...stood, trainingExamples: 0 });

      const learner = present(daemon.getLearner());
      const ask = vi.fn(() => Promise.resolve("PROFILE: He is a diabetic."));
      Object.assign((learner as unknown as { deps: object }).deps, { ask });
      await learner.reflect();
      expect(JSON.stringify(ask.mock.calls)).not.toContain("diabetic");
    },
    testLimit(60_000),
  );

  it(
    "is finished later when a file is busy, and asked again takes no second message",
    async () => {
      const { rig, daemon } = await rigged();
      await say(daemon, "Alpha message");
      await say(daemon, "Beta message");
      await say(daemon, "Gamma message");
      await daemon.getTraceFile().whenWritten();
      const brain = present(daemon.getBrain());
      const said = (): string[] =>
        present(daemon.getArchive())
          .latest(9)
          .map((turn) => turn.said);
      for (const file of ["conversation.enc", "journal.enc", "companion-state.enc", "traces.enc"]) {
        busy.add(file);
      }
      const first = await brain.forgetLastTurn();
      expect(first).toMatchObject({ removed: true, userText: "Gamma message" });
      expect(first.waiting).toEqual(
        expect.arrayContaining([
          "the saved conversation",
          "her journal",
          "the record of her replies",
        ]),
      );
      const second = await brain.forgetLastTurn();
      expect(second).toMatchObject({ removed: false, userText: null });
      expect(second.waiting).not.toEqual([]);
      expect(said()).toEqual(["Alpha message", "Beta message"]);

      busy.clear();
      // Told apart from another message: this one is only finished.
      expect(await brain.forgetLastTurn()).toMatchObject({ removed: false, waiting: [] });
      expect(said()).toEqual(["Alpha message", "Beta message"]);
      expect(await whereOnDisk(rig, "Gamma")).toEqual({ files: [], tables: [] });
      expect((await whereOnDisk(rig, "Beta")).files).toEqual(
        expect.arrayContaining(["conversation", "journal", "traces"]),
      );

      // Now that it is done, the one before it is the last.
      expect(await brain.forgetLastTurn()).toMatchObject({ userText: "Beta message" });
      expect(said()).toEqual(["Alpha message"]);
    },
    testLimit(60_000),
  );

  it(
    "finishes one that waits without taking what he says meanwhile",
    async () => {
      const { rig, daemon } = await rigged();
      await say(daemon, "Alpha message");
      await say(daemon, "Beta message");
      const brain = present(daemon.getBrain());
      busy.add("journal.enc");
      expect((await brain.forgetLastTurn()).waiting).toEqual(["her journal"]);
      await new Promise((later) => setTimeout(later, 5));
      await say(daemon, "Delta message");
      busy.clear();
      // A new message was said since: this asks for that one.
      expect(await brain.forgetLastTurn()).toMatchObject({
        removed: true,
        userText: "Delta message",
      });
      expect(await whereOnDisk(rig, "Beta")).toEqual({ files: [], tables: [] });
      expect(
        present(daemon.getArchive())
          .latest(9)
          .map((turn) => turn.said),
      ).toEqual(["Alpha message"]);
      expect((await whereOnDisk(rig, "Alpha")).files).toContain("journal");
    },
    testLimit(60_000),
  );
});

describe("which message is his last", () => {
  const OLDER = "How do I boil an egg?";
  const LAST = `I have a job interview with ${GONE} tomorrow`;
  const said = (daemon: AstraDaemon): string[] =>
    present(daemon.getArchive())
      .latest(9)
      .map((turn) => turn.said);

  /** The last message is nowhere any more, and the one before it is wherever it was. */
  async function onlyTheLastIsGone(rig: Rig, daemon: AstraDaemon): Promise<void> {
    expect(await whereOnDisk(rig, GONE)).toEqual({ files: [], tables: [] });
    expect(Object.values(await countIn(daemon, GONE)).every((count) => count === 0)).toBe(true);
    const { files, tables } = await whereOnDisk(rig, "boil an egg");
    expect(files).toEqual(expect.arrayContaining(["conversation", "journal", "traces"]));
    expect(tables).toContain("turns");
    expect(said(daemon)).toEqual([OLDER]);
  }

  it(
    "is known after a restart, and what she made of it goes with it",
    async () => {
      const { rig, daemon } = await rigged();
      await say(daemon, OLDER);
      await new Promise((later) => setTimeout(later, 5));
      await say(daemon, LAST);
      const memory = present(daemon.getMemoryStore());
      await memory.save({ kind: "profile", text: "He has an interview soon" });
      await daemon.stop();
      expect((await whereOnDisk(rig, GONE)).files).toContain("open-loops");

      const again = await start(rig);
      const forgot = await present(again.getBrain()).forgetLastTurn();
      expect(forgot).toMatchObject({ removed: true, userText: LAST, forgottenMemories: 1 });
      expect(present(again.getMemoryStore()).all()).toEqual([]);
      await onlyTheLastIsGone(rig, again);
    },
    testLimit(60_000),
  );

  it(
    "is the one before, once the last was forgotten: all of that goes as well",
    async () => {
      const { rig, daemon } = await rigged();
      for (const text of [OLDER, LAST, "Thank you"]) {
        await say(daemon, text);
        await new Promise((later) => setTimeout(later, 5));
      }
      const brain = present(daemon.getBrain());
      expect(await brain.forgetLastTurn()).toMatchObject({ userText: "Thank you" });
      expect(await brain.forgetLastTurn()).toMatchObject({ userText: LAST });
      await onlyTheLastIsGone(rig, daemon);
    },
    testLimit(60_000),
  );

  it(
    "is the one she was stopped at, and no other message goes for it",
    async () => {
      const { rig, daemon } = await rigged();
      await say(daemon, OLDER);
      const brain = present(daemon.getBrain());
      const script = present(scripts.get(daemon));
      let begun = (): void => undefined;
      const answering = new Promise<void>((resolve) => (begun = resolve));
      script.onPrompt = () => {
        begun();
        return new Promise((resolve) => setTimeout(() => resolve("Too late."), 50));
      };
      brain.send(LAST);
      await answering;
      brain.interrupt();
      await brain.whenIdle();
      await brain.saveChain;
      expect(await brain.forgetLastTurn()).toMatchObject({ removed: true, userText: LAST });
      await onlyTheLastIsGone(rig, daemon);
    },
    testLimit(60_000),
  );

  it(
    "is never something she said herself after it",
    async () => {
      const { rig, daemon } = await rigged();
      await say(daemon, OLDER);
      await new Promise((later) => setTimeout(later, 5));
      await say(daemon, LAST);
      const brain = present(daemon.getBrain());
      brain.announce("The build passed.");
      await brain.whenIdle();
      await brain.saveChain;
      expect(await brain.forgetLastTurn()).toMatchObject({ removed: true, userText: LAST });
      await onlyTheLastIsGone(rig, daemon);
    },
    testLimit(60_000),
  );

  it(
    "is the one before, once the last was erased by a word only she had said",
    async () => {
      const { rig, daemon } = await rigged();
      await say(daemon, OLDER);
      await say(daemon, LAST);
      present(scripts.get(daemon)).onPrompt = () => Promise.resolve("Like a zeppelin.");
      await say(daemon, "What does it look like?");
      await erase(daemon, "zeppelin");
      expect(said(daemon)).toEqual([OLDER, LAST]);
      const brain = present(daemon.getBrain());
      expect(await brain.forgetLastTurn()).toMatchObject({ removed: true, userText: LAST });
      await onlyTheLastIsGone(rig, daemon);
    },
    testLimit(60_000),
  );
});

describe("PlaceEraser", () => {
  function eraser(stores: Partial<Record<WordPlaceId, WordsKept>>): PlaceEraser {
    const made = new PlaceEraser({
      dataDir: "/nonexistent",
      stores: () => stores as WordStores,
      encryptedStore: () => null,
      herStore: () => null,
      retryDelaysMs: [60_000],
    });
    cleanups.push(() => made.stop());
    return made;
  }

  it("empties the others when one is busy, and takes nothing said after he asked", async () => {
    const kept = [
      { text: "Marten", at: 1 },
      { text: "Anna", at: 2 },
    ];
    let free = false;
    const reminders = listOfWords<(typeof kept)[number]>({
      all: () => kept,
      words: ({ text }) => [text],
      at: ({ at }) => at,
      remove: (gone) => void kept.splice(0, kept.length, ...kept.filter((item) => !gone.has(item))),
      save: () => (free ? Promise.resolve() : Promise.reject(new Error("EBUSY"))),
    });
    const others = ["Marten's boat"];
    const agenda = listOfWords<string>({
      all: () => others,
      words: (text) => [text],
      remove: () => void others.splice(0),
    });
    const places = eraser({ reminders, agenda });
    expect(await places.erase(holding("Marten"))).toEqual([
      { place: "reminders", purgedCount: 0, busy: true },
      { place: "agenda", purgedCount: 1 },
    ]);
    kept.push({ text: "Marten", at: Date.now() + 60_000 });
    free = true;
    await places.finish();
    expect(kept.map(({ text }) => text)).toEqual(["Anna", "Marten"]);
    expect(places.unfinished).toEqual([]);
  });

  it("with everything to go, takes what has no words of its own as well", async () => {
    const all = [""];
    const outbox = listOfWords<string>({
      all: () => all,
      words: (text) => [text],
      remove: () => void all.splice(0),
    });
    await eraser({ outbox }).erase(EVERYTHING);
    expect(all).toEqual([]);
  });
});
