import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addToDeckLog } from "../src/core/deckLog.ts";
import { DreamingJournal } from "../src/core/dreamingJournal.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import type { ErasureCascadeExecutionResult } from "../src/core/erasureCascade.ts";
import { PlaceEraser, type WordStores } from "../src/core/erasurePlaces.ts";
import { erasedHolding } from "../src/core/erasureLiveSurfaces.ts";
import type { DreamingWindowState } from "../src/core/memoryDreamer.ts";
import { planMission } from "../src/core/missionPlan.ts";
import { PureStringMemo } from "../src/core/pathCheckMemo.ts";
import { deckLogFile } from "../src/core/paths.ts";
import { RetryWhenFree, SealedDocument } from "../src/core/sealedFile.ts";
import type { StoryDraft } from "../src/core/storiesStore.ts";
import { quarantineVisualObservation } from "../src/core/vpiQuarantine.ts";
import { EVERYTHING, listOfWords, type Erased, type WordsKept } from "../src/core/wordsKept.ts";
import { WORKER_COPIES_SEALED_FILE, WorkerNotes } from "../src/core/worktreeNotes.ts";
import type { StartSettings } from "../src/core/worktreeSettings.ts";
import type { DaemonIpcServer } from "../src/daemon/ipcServer.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import { daemonWordStores } from "../src/daemon/runtime/wordStores.ts";
import type { DaemonRuntimeHost } from "../src/daemon/runtime/types.ts";
import { describeKeptPlaces } from "../src/shared/erasureSurfaceSummary.ts";
import {
  placeOf,
  WORD_PLACE_IDS,
  WORD_PLACES,
  type WordPlace,
  type WordPlaceId,
} from "../src/shared/wordPlaces.ts";
import { eachHeld, heldStrings } from "./helpers/heldStrings.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { dataKeysOf, makeRig, newDaemon, rpc, scriptModel, type Rig } from "./helpers/zpDataDir.ts";

/**
 * "Erase everything about ..." over the whole of a running daemon: every place of the one list
 * (`shared/wordPlaces.ts`) is filled with words of two people, and one of them is erased.
 */

const GONE = "Marten Holt";
const STAYS = "Anna Berg";
/** Kept on purpose, in the table of his rules and beside her notes in `memory.enc`. */
const RULE = `Never mention ${GONE} at dinner.`;

/** The sealed files another program has open: neither read nor written until taken out again. */
const busy = new Set<string>();
const dirs: string[] = [];
const cleanups: (() => Promise<unknown>)[] = [];
/** What the disk holds is looked at past the other program. */
const readPastOthers = EncryptedStore.prototype.readEncrypted;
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

/** The parts of her brain these tests look into. */
interface Host {
  readonly deps: {
    readonly engine: { getHistory(): unknown[]; setHistory(history: unknown[]): void };
  };
  readonly lastStanceEvaluation: unknown;
  saveHistory(): Promise<void>;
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
  // Her journal is saved beside the reply, which does not wait for it.
  await daemon.getLearner()?.flush();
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

/** A build he put right, as she would offer to keep it. */
const storyAbout = (name: string, words: string): StoryDraft => ({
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
});

/** Told apart by the phone, and taken once each. */
let phoneTurns = 0;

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
  await present(daemon.getStories()).store.add(storyAbout(name, words), {
    goal: `${words}, at last`,
  });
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
  await addToDeckLog(deckLogFile(inside.getWorkspaceDir()), words);
  const queue = present(daemon.getAgentQueue());
  const run = (): Promise<string> => Promise.resolve(`Told ${name}.`);
  await queue.enqueue({ title: words, run });
  await queue.enqueue({ title: words, kind: "workflow", workflowId: "letters", run });
  // Her model is not in this test: the research fails, and stands in her list as he asked for it.
  const research = present(daemon.getResearch());
  vi.spyOn(present(daemon.getInitiative()), "raise").mockReturnValueOnce(true);
  research.start(`Where did ${name} buy the boat?`);
  await vi.waitFor(() => {
    expect(research.busy).toBe(false);
    expect(queue.listSync().every(({ state }) => state === "done")).toBe(true);
  });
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
  const id = String((phoneTurns += 1));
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

/** Puts words of `name` where only the running program has them, by what each part offers for it. */
async function fillMemory(daemon: AstraDaemon, name: string): Promise<void> {
  const inside = daemon as unknown as DaemonRuntimeHost;
  const words = `call ${name} about the boat`;
  present(inside.sharedAttention).observeActiveWindow({ app: "Letters", title: words });
  await present(inside.guidedCoach).start(words, {
    steps: [{ label: "Letter", instruction: `Write to ${name}.` }],
  });
  inside.theseTwo.store.put({
    ...{ label: name === GONE ? "A" : "B", route: "clipboard", source: "Letters", text: words },
    ...{ takenAt: Date.now(), windowRect: null, textRect: null, anchor: null, stale: null },
  });
  const seen = quarantineVisualObservation({ source: "look", windowTitle: words, ocrText: words });
  inside.v5Handlers.visionVpi.getEngine().recordQuarantinedObservation(seen);
  present(daemon.getStories()).offers.create(storyAbout(name, words));
  present(inside.continuity).issueNotificationLease({
    notificationId: `notice-${name}`,
    ...{ category: "reminder", urgency: "timely", title: words, body: words },
  });
  inside.fastFollowUps?.ask({
    ...{ kind: "timer", command: { kind: "cancel" }, candidateIds: ["t1"] },
    ...{ labels: [words], spokenCount: 1 },
  });
}

/** The files and tables of a stopped or running data folder that hold `name` outside of `RULE`. */
async function whereOnDisk(rig: Rig, name: string): Promise<{ files: string[]; tables: string[] }> {
  const [key] = dataKeysOf(rig);
  const enc = new EncryptedStore({ dataDir: rig.dataDir, key: present(key) });
  const files: string[] = [];
  for (const file of readdirSync(rig.dataDir).filter((other) => other.endsWith(".enc"))) {
    const text = await readPastOthers.call(enc, file).then(
      (bytes) => bytes.toString("latin1"),
      () => "",
    );
    if (text.replaceAll(RULE, "").includes(name)) files.push(file.replace(/\.enc$/, ""));
  }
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
      if (opened.some((text) => text.replaceAll(RULE, "").includes(name))) tables.push(table);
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

/** The daemon, and the parts of it that only a function has at hand. */
function allOf(daemon: AstraDaemon): object {
  const { v5Handlers, syncConnectors } = daemon as unknown as DaemonRuntimeHost;
  return {
    daemon,
    vision: v5Handlers.visionVpi.getEngine(),
    questions: v5Handlers.roomProtocols.getElicitationController(),
    failover: v5Handlers.homeCluster.getFailoverController(),
    bridge: syncConnectors.getSyncBridge(),
    exchange: syncConnectors.getSyncEngine(),
  };
}

/** What in the running program holds `name`, whole or cut into words, outside of `RULE`. */
function holdersOf(daemon: AstraDaemon, name: string): string[] {
  const parts = name.toLowerCase().split(" ");
  const found = heldStrings(allOf(daemon), (text) => {
    const lower = text.replaceAll(RULE, "").toLowerCase();
    return parts.every((part) => lower.includes(part));
  });
  return [...new Set(found.map(({ at }) => at))].sort();
}

/** Where `fillMemory` puts them. */
const ONLY_IN_MEMORY = [
  "DeltaVisionEngine.lastObservation",
  "FastFollowUps.held",
  "FourDeviceLeaseLedger.leasePayloads",
  "GuidedCoach.sessions",
  "MarkStore.held",
  "SharedAttention.candidates",
  "StoryOffers.held",
];

async function rigged(): Promise<{ rig: Rig; daemon: AstraDaemon }> {
  const rig = await makeRig("astra-erase-places-", dirs);
  const daemon = await start(rig);
  await daemon.getConfigStore().update({ keepTraces: true });
  return { rig, daemon };
}

describe("an erase of someone, over the whole of a running daemon", () => {
  /**
   * Filled by what the test can't run here: a game, the screen, another computer, a backup; and
   * what an erase by a word takes with the whole note or moment.
   */
  const NOT_FILLED: readonly WordPlaceId[] = [
    "heldForLater",
    "wordForWord",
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
      await memory.addOwnerRule(RULE, {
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
        return [...files, ...tables];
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
    "counts the saved conversation before her first turn after a start, and only once after it",
    async () => {
      const { rig, daemon } = await rigged();
      await say(daemon, `I have a job interview with ${GONE} tomorrow`);
      await daemon.stop();
      const again = await start(rig);
      const counted = async (): Promise<number> => {
        const { counts } = (await rpc(again, "memory.erasureCascadePreview", {
          matchTokens: [GONE],
        })) as { counts: { conversationExchanges: number } };
        return counts.conversationExchanges;
      };
      expect(await counted()).toBe(1);
      await say(again, "Good morning.");
      const inHers = present(again.getBrain()).previewConversationErasure([GONE]).count;
      expect(inHers).toBeGreaterThan(0);
      expect(await counted()).toBe(inHers);
      await erase(again, GONE);
      expect(await counted()).toBe(0);
    },
    testLimit(60_000),
  );

  it(
    "leaves the words nowhere in the running program, whoever keeps them",
    async () => {
      const { daemon } = await rigged();
      for (const name of [STAYS, GONE]) {
        await fill(daemon, name);
        await fillMemory(daemon, name);
      }
      await present(daemon.getMemoryStore()).addOwnerRule(RULE, {
        ...{ actor: "human_owner", ownerConfirmed: true },
      });
      const [stood, before] = [holdersOf(daemon, STAYS), holdersOf(daemon, GONE)];
      expect(before).toEqual(expect.arrayContaining(ONLY_IN_MEMORY));
      expect(before.length).toBeGreaterThan(ONLY_IN_MEMORY.length + 20);

      await erase(daemon, GONE);
      expect(holdersOf(daemon, GONE)).toEqual([]);
      // What is his own word is checked against all of his messages: she forgets them, and trusts
      // less. The look that is left is found first as the last one she had.
      const after = holdersOf(daemon, STAYS);
      expect(stood.filter((at) => !after.includes(at))).toEqual([
        "ShadowIfcTracker.userMessagesLower",
        "VpiQuarantineLedger.entries",
      ]);
      expect(after).toContain("DeltaVisionEngine.lastObservation");
    },
    testLimit(60_000),
  );

  it(
    "asks every part of the running program that offers its words",
    async () => {
      const { daemon } = await rigged();
      const parts = new Map<WordsKept, string>();
      eachHeld(allOf(daemon), (value, at) => {
        const words = value as Partial<WordsKept> | null | undefined;
        if (typeof words?.find === "function" && typeof words.drop === "function") {
          parts.set(value as WordsKept, at);
        }
      });
      expect(parts.size).toBeGreaterThan(30);
      const asked = new Set<WordsKept>();
      for (const words of parts.keys()) {
        const find = words.find.bind(words);
        vi.spyOn(words, "find").mockImplementation((erased) => {
          asked.add(words);
          return find(erased);
        });
      }
      await countIn(daemon, GONE);
      const left = [...parts].filter(([words]) => !asked.has(words)).map(([, at]) => at);
      // The one of the count she keeps by kind of remark, which has no notices to hand on.
      expect(left).toEqual(["FourDeviceLeaseLedger.words"]);
    },
    testLimit(60_000),
  );

  it(
    "names the notes on workers' copies that mention it and why they stay, and leaves them whole",
    async () => {
      const { rig, daemon } = await rigged();
      const store = present(daemon.getEncryptedStore());
      const notes = (): WorkerNotes =>
        new WorkerNotes(
          () => new SealedDocument(join(rig.dataDir, "none.json"), store, WORKER_COPIES_SEALED_FILE),
        );
      const settings: StartSettings = {
        config: [{ key: "filter.up.clean", value: "/home/Jörg Übel/bin/up" }],
        programs: [],
        attributes: "",
        exclude: "",
        userAttributes: "",
      };
      const copy = join(rig.dataDir, "copy");
      mkdirSync(copy);
      await notes().change(({ copies }) => {
        copies.set(copy, { commonDir: "/projects/boat/.git", settings, index: null });
      });
      const kept = async (name: string): Promise<readonly string[]> => {
        const asked = { matchTokens: [name] };
        const preview = (await rpc(daemon, "memory.erasureCascadePreview", asked)) as {
          kept: string[];
        };
        const { receipt } = await erase(daemon, name);
        const report = present(receipt.surfaces.wordPlaces);
        expect(report.kept).toEqual(preview.kept);
        return report.kept;
      };
      expect(await kept(GONE)).not.toContain("workerCopies");
      const named = await kept("Jörg Übel");
      expect(named).toContain("workerCopies");
      expect(describeKeptPlaces(named)).toContain(
        "her notes on the copies of your projects that background workers have (they keep programs",
      );
      expect((await notes().read()).copies.get(copy)?.settings).toEqual(settings);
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

describe("an erase finished late", () => {
  it(
    "leaves in every place that is saved what was put there after he asked",
    async () => {
      const { rig, daemon } = await rigged();
      // Only when this test says so.
      vi.spyOn(RetryWhenFree.prototype, "schedule").mockReturnValue(undefined);
      await fill(daemon, GONE);
      const once = await countIn(daemon, GONE);
      for (const file of readdirSync(rig.dataDir)) {
        if (placeOf(WORD_PLACES, "files", file.replace(/\.enc$/, ""))) busy.add(file);
      }
      await erase(daemon, GONE);
      const waiting = [...daemon.wordPlaces.unfinished];
      expect(waiting).toEqual(
        expect.arrayContaining(["agenda", "missionInbox", "missions", "outbox", "reminders"]),
      );
      expect(waiting).toEqual(expect.arrayContaining(["rituals", "routines", "stories", "timers"]));
      const erased = await countIn(daemon, GONE);
      for (const place of waiting) expect(erased[place], place).toBe(0);

      busy.clear();
      await new Promise((later) => setTimeout(later, 5));
      await fill(daemon, GONE);
      await daemon.wordPlaces.finish();
      expect(daemon.wordPlaces.unfinished).toEqual([]);
      const left = await countIn(daemon, GONE);
      for (const place of waiting) expect(left[place], place).toBe(once[place]);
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

  it(
    "leaves nothing of what was only said in the running program",
    async () => {
      const { daemon } = await rigged();
      await say(daemon, `I have a job interview with ${GONE} tomorrow`);
      await say(daemon, `Was ${GONE} at the harbour? https://harbour.example/boats?of=1`);
      expect(holdersOf(daemon, GONE).length).toBeGreaterThan(8);
      expect(holdersOf(daemon, "harbour.example")).toContain("Brain.knownAddresses");
      await rpc(daemon, "chat.forgetAll", {});
      expect([holdersOf(daemon, GONE), holdersOf(daemon, "harbour.example")]).toEqual([[], []]);
    },
    testLimit(60_000),
  );

  it(
    "leaves no line of a talk beside the notes and moments it keeps",
    async () => {
      const { rig, daemon } = await rigged();
      const setAside = (hex: string): string => join(rig.dataDir, `memory.enc.unopened-${hex}`);
      await rpc(daemon, "memory.add", { text: "The harbour closes at six", kind: "fact" });
      copyFileSync(join(rig.dataDir, "memory.enc"), setAside("aa01"));
      await fill(daemon, GONE); // with a talk on his phone
      const graph = present(daemon.getEpisodicGraph());
      graph.recordEpisode({
        kind: "contextual_event",
        contextBucket: "desk",
        activeApp: "Shipyard",
        mode: "idle",
        summary: "The boat was launched",
      });
      await say(
        daemon,
        `I am building a wooden boat this winter. Between us, ${GONE} is getting a divorce.`,
      );
      const learner = present(daemon.getLearner());
      Object.assign((learner as unknown as { deps: object }).deps, {
        ask: () => Promise.resolve("PROJECT: He is building a wooden boat this winter"),
      });
      await learner.reflect();
      expect((await whereOnDisk(rig, "getting a divorce")).files).toContain("memory");
      expect((await whereOnDisk(rig, `Yes, ${GONE}`)).tables).toContain("episodes");
      copyFileSync(join(rig.dataDir, "memory.enc"), setAside("aa02"));
      writeFileSync(setAside("aa03"), "damaged");

      await rpc(daemon, "chat.forgetAll", {});
      for (const said of ["getting a divorce", `Yes, ${GONE}`]) {
        expect(await whereOnDisk(rig, said), said).toEqual({ files: [], tables: [] });
      }
      expect((await whereOnDisk(rig, "building a wooden boat")).files).toContain("memory");
      expect((await whereOnDisk(rig, "The boat was launched")).tables).toContain("episodes");
      // A copy of her notes goes when a line of a talk is in it, never unread.
      expect(["aa01", "aa02", "aa03"].map((hex) => existsSync(setAside(hex)))).toEqual([
        true,
        false,
        true,
      ]);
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

describe("'forget that last message' that she could not finish before she closed", () => {
  const FIRST = "How do I boil an egg?";
  const LAST = `I have a job interview with ${GONE} tomorrow`;
  const FILES = [
    "conversation.enc",
    "journal.enc",
    "open-loops.enc",
    "companion-state.enc",
    "traces.enc",
  ];
  const NOTED = "forget-later.enc";
  const said = (daemon: AstraDaemon): string[] =>
    present(daemon.getArchive())
      .latest(9)
      .map((turn) => turn.said);

  async function closedUnfinished(rig: Rig, daemon: AstraDaemon): Promise<void> {
    await say(daemon, FIRST);
    await new Promise((later) => setTimeout(later, 5));
    await say(daemon, LAST);
    await daemon.getTraceFile().whenWritten();
    for (const file of FILES) busy.add(file);
    const answer = await present(daemon.getBrain()).forgetLastTurn();
    expect(answer).toMatchObject({ removed: true, userText: LAST });
    expect(answer.waiting).toHaveLength(FILES.length);
    // She goes on with it after a restart, so he is not told to keep her open.
    expect(answer).not.toHaveProperty("endsWithHer");
    await daemon.stop();
    expect((await whereOnDisk(rig, GONE)).files).toEqual(
      expect.arrayContaining(FILES.map((file) => file.replace(".enc", ""))),
    );
  }

  it(
    "is finished at her next start, before anything is said, and takes nothing else",
    async () => {
      const { rig, daemon } = await rigged();
      await closedUnfinished(rig, daemon);
      busy.clear();
      const again = await start(rig);
      expect(await whereOnDisk(rig, GONE)).toEqual({ files: [], tables: [] });
      expect(existsSync(join(rig.dataDir, NOTED))).toBe(false);
      expect((await whereOnDisk(rig, "boil an egg")).files).toEqual(
        expect.arrayContaining(["conversation", "journal", "traces"]),
      );
      expect(said(again)).toEqual([FIRST]);

      const prompts: string[] = [];
      present(scripts.get(again)).onPrompt = ({ text }) => {
        prompts.push(text);
        return Promise.resolve("Good morning.");
      };
      await say(again, "Good morning, what is on today?");
      expect(prompts.join()).not.toContain(GONE);
      const history = JSON.stringify(
        (present(again.getBrain()) as unknown as Host).deps.engine.getHistory(),
      );
      expect(history).toContain("boil an egg");
      expect(history).not.toContain(GONE);
    },
    testLimit(60_000),
  );

  it(
    "is finished at her next start when she ended in the middle of it",
    async () => {
      const { rig, daemon } = await rigged();
      await say(daemon, FIRST);
      await new Promise((later) => setTimeout(later, 5));
      await say(daemon, LAST);
      await daemon.getTraceFile().whenWritten();
      // Everything as it is on the disk when the conversation is done and her journal is next.
      const then = `${rig.dataDir}-then`;
      const learner = present(daemon.getLearner());
      const { forgetTurns } = learner;
      vi.spyOn(learner, "forgetTurns").mockImplementation((...args) => {
        cpSync(rig.dataDir, then, { recursive: true });
        return forgetTurns.apply(learner, args);
      });
      expect(await present(daemon.getBrain()).forgetLastTurn()).toMatchObject({ removed: true });
      expect(existsSync(join(rig.dataDir, NOTED))).toBe(false);
      await daemon.stop();
      await rm(rig.dataDir, { recursive: true });
      renameSync(then, rig.dataDir);
      expect((await whereOnDisk(rig, GONE)).files).toContain("journal");

      const again = await start(rig);
      expect(await whereOnDisk(rig, GONE)).toEqual({ files: [], tables: [] });
      expect(existsSync(join(rig.dataDir, NOTED))).toBe(false);
      expect(said(again)).toEqual([FIRST]);
    },
    testLimit(60_000),
  );

  it(
    "takes no conversation with it when what is left of it can't be read at her start",
    async () => {
      const { rig, daemon } = await rigged();
      await closedUnfinished(rig, daemon);
      busy.clear();
      busy.add(NOTED);
      const again = await start(rig);
      // As long as another program has it, nothing is done without it.
      await new Promise((later) => setTimeout(later, 400));
      expect(existsSync(join(rig.dataDir, NOTED))).toBe(true);
      const prompts: string[] = [];
      present(scripts.get(again)).onPrompt = ({ text }) => {
        prompts.push(text);
        return Promise.resolve("Good morning.");
      };
      await say(again, "Good morning, what is on today?");
      expect((await whereOnDisk(rig, "boil an egg")).files).toContain("conversation");

      busy.clear();
      await vi.waitFor(async () => {
        expect(existsSync(join(rig.dataDir, NOTED))).toBe(false);
        expect(await whereOnDisk(rig, GONE)).toEqual({ files: [], tables: [] });
      }, 10_000);
      await present(again.getBrain()).saveChain;
      // Nor is it in what she recalled for the message he sent before then.
      expect(prompts.join()).toContain(GONE);
      for (const words of ["boil an egg", "what is on today"]) {
        expect((await whereOnDisk(rig, words)).files, words).toContain("conversation");
      }
      expect(said(again)).toEqual([FIRST, "Good morning, what is on today?"]);
    },
    testLimit(60_000),
  );

  it(
    "is still finished when the name in it is erased before she closes",
    async () => {
      const { rig, daemon } = await rigged();
      const earlier = `I have a dentist appointment with ${STAYS} tomorrow`;
      await say(daemon, earlier);
      await new Promise((later) => setTimeout(later, 5));
      await say(daemon, LAST);
      busy.add("open-loops.enc");
      vi.spyOn(RetryWhenFree.prototype, "schedule").mockReturnValue(undefined);
      const { waiting } = await present(daemon.getBrain()).forgetLastTurn();
      expect(waiting).toEqual(["unfinished matters"]);
      await erase(daemon, GONE);
      // What it waits for is told apart by no word of his.
      expect((await whereOnDisk(rig, "interview")).files).toEqual(["open-loops"]);
      await daemon.stop();
      vi.mocked(RetryWhenFree.prototype.schedule).mockRestore();

      busy.clear();
      const again = await start(rig);
      expect(await whereOnDisk(rig, GONE)).toEqual({ files: [], tables: [] });
      expect((await whereOnDisk(rig, STAYS)).files).toEqual(
        expect.arrayContaining(["conversation", "open-loops"]),
      );
      expect(said(again)).toEqual([earlier]);
    },
    testLimit(60_000),
  );

  it(
    "waits on when the files are still busy then, and asked again takes no other message",
    async () => {
      const { rig, daemon } = await rigged();
      await closedUnfinished(rig, daemon);
      vi.spyOn(RetryWhenFree.prototype, "schedule").mockReturnValue(undefined);
      busy.delete("open-loops.enc"); // she does not start without it
      const again = await start(rig);
      const brain = present(again.getBrain());
      const asked = await brain.forgetLastTurn();
      expect(asked).toMatchObject({ removed: false, userText: null });
      expect(asked.waiting).toHaveLength(FILES.length - 1);
      expect((await whereOnDisk(rig, GONE)).files).not.toContain("open-loops");
      expect(said(again)).toEqual([FIRST]);
      expect(existsSync(join(rig.dataDir, NOTED))).toBe(true);

      busy.clear();
      expect(await brain.forgetLastTurn()).toMatchObject({ removed: false, waiting: [] });
      expect(await whereOnDisk(rig, GONE)).toEqual({ files: [], tables: [] });
      expect(existsSync(join(rig.dataDir, NOTED))).toBe(false);
      expect((await whereOnDisk(rig, "boil an egg")).files).toEqual(
        expect.arrayContaining(["conversation", "journal", "traces"]),
      );
      expect(await brain.forgetLastTurn()).toMatchObject({ removed: true, userText: FIRST });
    },
    testLimit(60_000),
  );

  it(
    "is finished for the one note she has, which was made of it, and its second copy",
    async () => {
      for (const file of ["memory.enc", "memory-os.enc"]) {
        const { rig, daemon } = await rigged();
        await say(daemon, FIRST);
        await new Promise((later) => setTimeout(later, 5));
        await say(daemon, LAST);
        const note = `He will see ${GONE} about a job`;
        await present(daemon.getMemoryStore()).save({ kind: "fact", text: note });
        busy.add(file);
        const { waiting } = await present(daemon.getBrain()).forgetLastTurn();
        expect(waiting, file).toEqual(["her notes"]);
        await daemon.stop();
        expect((await whereOnDisk(rig, note)).files).toContain(file.replace(".enc", ""));

        busy.clear();
        const again = present((await start(rig)).getBrain());
        expect(await whereOnDisk(rig, GONE), file).toEqual({ files: [], tables: [] });
        expect(existsSync(join(rig.dataDir, NOTED))).toBe(false);
        // Done before he asked for anything: he means the one before it now.
        expect(await again.forgetLastTurn()).toMatchObject({ removed: true, userText: FIRST });
      }
    },
    testLimit(60_000),
  );

  it(
    "says so when it could not even be noted for the next start",
    async () => {
      const { daemon } = await rigged();
      await say(daemon, LAST);
      busy.add("journal.enc").add(NOTED);
      const brain = present(daemon.getBrain());
      expect(await brain.forgetLastTurn()).toMatchObject({
        removed: true,
        waiting: ["her journal"],
        endsWithHer: true,
      });
      busy.delete(NOTED);
      const asked = await brain.forgetLastTurn();
      expect(asked).toMatchObject({ removed: false, waiting: ["her journal"] });
      expect(asked).not.toHaveProperty("endsWithHer");
    },
    testLimit(60_000),
  );

  it(
    "leaves none of its words there once all conversations, or that word, are forgotten",
    async () => {
      for (const forgetAll of [true, false]) {
        const { rig, daemon } = await rigged();
        await say(daemon, LAST);
        busy.add("open-loops.enc");
        vi.spyOn(RetryWhenFree.prototype, "schedule").mockReturnValue(undefined);
        await present(daemon.getBrain()).forgetLastTurn();
        expect(existsSync(join(rig.dataDir, NOTED))).toBe(true);
        expect((await whereOnDisk(rig, GONE)).files).toEqual(["open-loops"]);
        const again = (): Promise<unknown> =>
          forgetAll ? rpc(daemon, "chat.forgetAll", {}) : erase(daemon, GONE);
        // She took it out of memory with the message; that it is still in the file is said.
        if (forgetAll) await expect(again()).rejects.toThrow("unfinished matters");
        else {
          const { receipt } = (await again()) as ErasureCascadeExecutionResult;
          expect(present(receipt.surfaces.wordPlaces).places).toContainEqual(
            expect.objectContaining({ place: "unfinishedMatters", busy: true }),
          );
        }
        expect((await whereOnDisk(rig, GONE)).files).toEqual(["open-loops"]);
        busy.clear();
        await again();
        expect(await whereOnDisk(rig, GONE)).toEqual({ files: [], tables: [] });
        vi.mocked(RetryWhenFree.prototype.schedule).mockRestore();
        await daemon.stop();
      }
    },
    testLimit(90_000),
  );
});

describe("what 'forget that last message' says of the rest", () => {
  const LAST = `Remind me to call ${GONE}`;

  it(
    "names what is kept on purpose, and nothing that was there before",
    async () => {
      const { daemon } = await rigged();
      const reminders = present(daemon.getReminders());
      const actions = present((daemon as unknown as DaemonRuntimeHost).actions);
      const inAnHour = new Date(Date.now() + 3_600_000);
      const act = (detail: string): void => {
        const at = new Date().toISOString();
        actions.add({ at, tool: "set_reminder", detail, outcome: "done", asked: false, by: "her" });
      };
      await reminders.add("water the plants", inAnHour);
      act("water the plants");
      await new Promise((later) => setTimeout(later, 5));
      await say(daemon, "How do I boil an egg?");
      const brain = present(daemon.getBrain());
      expect(await brain.forgetLastTurn()).not.toHaveProperty("kept");

      await say(daemon, LAST);
      await reminders.add(`call ${GONE}`, inAnHour);
      act(`call ${GONE}`);
      expect((await brain.forgetLastTurn()).kept).toEqual([
        "reminders",
        "the record of what she did and what you allowed",
      ]);
      expect(reminders.list().map(({ text }) => text)).toEqual(["water the plants", `call ${GONE}`]);
    },
    testLimit(60_000),
  );

  it(
    "names only where this message waits, whatever an earlier erase still waits for",
    async () => {
      const { daemon } = await rigged();
      await present(daemon.getReminders()).add(`call ${GONE}`, new Date(Date.now() + 9e7));
      for (const text of ["Alpha message", "Beta message", "Gamma message"]) {
        await say(daemon, text);
        await new Promise((later) => setTimeout(later, 5));
      }
      busy.add("reminders.enc");
      await erase(daemon, GONE);
      const brain = present(daemon.getBrain());
      for (const userText of ["Gamma message", "Beta message"]) {
        const answer = await brain.forgetLastTurn();
        expect(answer).toMatchObject({ removed: true, userText });
        expect(answer).not.toHaveProperty("waiting");
      }
      expect(daemon.wordPlaces.unfinished).toEqual(["reminders"]);
    },
    testLimit(60_000),
  );

  it(
    "holds nothing of it in memory, nor of what was checked of late",
    async () => {
      const { daemon } = await rigged();
      await say(daemon, LAST);
      const brain = present(daemon.getBrain());
      const parts = brain as unknown as Host;
      const checked = { action: "passthrough", replyText: `Noted: ${GONE}.` };
      Object.assign(brain, { lastStanceEvaluation: checked });
      const cleared = vi.spyOn(PureStringMemo.prototype, "clear");
      expect(holdersOf(daemon, GONE).length).toBeGreaterThan(5);
      await brain.forgetLastTurn();
      expect(holdersOf(daemon, GONE)).toEqual([]);
      expect(parts.lastStanceEvaluation).toBeNull();
      expect(cleared).toHaveBeenCalledTimes(2);
      await erase(daemon, STAYS);
      expect(cleared).toHaveBeenCalledTimes(4);
      await rpc(daemon, "chat.forgetAll", {});
      expect(cleared).toHaveBeenCalledTimes(6);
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

  it.each([
    ["that stayed in the conversation", true],
    ["that did not come into the conversation", false],
  ])(
    "is one her model failed at %s, and the one before it stays with its note",
    async (_which, stays) => {
      const { rig, daemon } = await rigged();
      await say(daemon, OLDER);
      const memory = present(daemon.getMemoryStore());
      await memory.save({ kind: "fact", text: "He likes eggs" });
      await new Promise((later) => setTimeout(later, 5));
      const { engine } = (present(daemon.getBrain()) as unknown as Host).deps;
      const before = engine.getHistory();
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      present(scripts.get(daemon)).onPrompt = () => Promise.reject(new Error("ECONNRESET"));
      await say(daemon, LAST);
      const brain = present(daemon.getBrain());
      if (!stays) {
        engine.setHistory(before);
        await (brain as unknown as Host).saveHistory();
      }
      expect(await brain.forgetLastTurn()).toMatchObject({
        removed: true,
        userText: LAST,
        forgottenMemories: 0,
      });
      expect(memory.all().map(({ text }) => text)).toEqual(["He likes eggs"]);
      expect(JSON.stringify(engine.getHistory())).toContain("boil an egg");
      await onlyTheLastIsGone(rig, daemon);
    },
    testLimit(60_000),
  );

  it(
    "is one she answered without her model, and the same words said before stay",
    async () => {
      const { daemon } = await rigged();
      // Alike only when it is the same text.
      const seen: string[] = [];
      const { embedder } = present(daemon.getRecall()) as unknown as {
        embedder: { embed(texts: string[]): Promise<Float32Array[]> };
      };
      embedder.embed = (texts) =>
        Promise.resolve(
          texts.map((text) => {
            if (!seen.includes(text)) seen.push(text);
            return new Float32Array(64).fill(1, seen.indexOf(text), seen.indexOf(text) + 1);
          }),
        );
      const script = present(scripts.get(daemon));
      script.onPrompt = async ({ functions }) => {
        await functions["ship_status"]?.handler({});
        return "All is well.";
      };
      const asks = "How is the ship doing?";
      await say(daemon, asks);
      const model = vi.fn(() => Promise.resolve("Noted."));
      script.onPrompt = model;
      await say(daemon, OLDER);
      await new Promise((later) => setTimeout(later, 5));
      await say(daemon, asks);
      expect(model).toHaveBeenCalledTimes(1);

      const brain = present(daemon.getBrain());
      expect(await brain.forgetLastTurn()).toMatchObject({ removed: true, userText: asks });
      expect(said(daemon)).toEqual([asks, OLDER]);
      expect(await brain.forgetLastTurn()).toMatchObject({ removed: true, userText: OLDER });
      expect(said(daemon)).toEqual([asks]);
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

describe("work she carries on with in the background", () => {
  const OLDER = "How do I boil an egg?";
  const ASKED = `Find out where ${GONE} lived`;

  /** She ran out of steps on `ASKED`, he lets her carry on, and her model is at it. */
  async function carriedOn(): Promise<{
    daemon: AstraDaemon;
    rig: Rig;
    given: string[];
    end: () => Promise<void>;
  }> {
    const { rig, daemon } = await rigged();
    const brain = present(daemon.getBrain());
    present(daemon.getEngine()).isDownloaded = () => Promise.resolve(true);
    const given: string[] = [];
    let open = (): void => undefined;
    const opened = new Promise<void>((resolve) => (open = resolve));
    present(scripts.get(daemon)).onPrompt = async ({ text }) => {
      given.push(text);
      if (!text.includes("Carry on from there")) return "Fine.";
      await opened;
      return `${GONE} lived in Oslo.`;
    };
    await say(daemon, OLDER);
    await say(daemon, ASKED);
    const taint = brain.taintSnapshot();
    const offer = { after: 0, words: ASKED, done: "- web_search", taint, endedAt: brain.offerClock() };
    brain.pendingOffer = offer;
    brain.send("carry on");
    const queue = present(daemon.getAgentQueue());
    await vi.waitFor(() => {
      expect(queue.listSync().map(({ state }) => state)).toEqual(["running"]);
      expect(given.at(-1)).toContain("Carry on from there");
    }, 10_000);
    const end = async (): Promise<void> => {
      open();
      await vi.waitFor(() => expect(queue.listSync().every(({ state }) => state === "done")).toBe(true));
      await new Promise((later) => setTimeout(later, 50));
      await brain.whenIdle();
      await brain.saveChain;
      await queue.flush();
    };
    return { daemon, rig, given, end };
  }

  /** What she found, and nobody said to her. */
  const FOUND = "Oslo";

  it.each([
    ["an erase", (daemon: AstraDaemon) => erase(daemon, GONE), [FOUND, GONE], [OLDER]],
    // His last message is "carry on"; the one it goes on with is the one before.
    [
      "'forget that last message'",
      (daemon: AstraDaemon) => present(daemon.getBrain()).forgetLastTurn(),
      [FOUND, "carry on"],
      [OLDER, ASKED],
    ],
    [
      "'Forget our conversations'",
      (daemon: AstraDaemon) => rpc(daemon, "chat.forgetAll", {}),
      [FOUND, GONE, "carry on"],
      [],
    ],
  ] as const)(
    "is stopped by %s, and nothing of it is told, kept or given to her model",
    async (_, act, goes, stays) => {
      const { daemon, rig, given, end } = await carriedOn();
      const acted = act(daemon);
      given.length = 0;
      await end();
      await acted;
      await end();
      expect(present(daemon.getAgentQueue()).listSync()).toEqual([]);
      expect(given).toEqual([]);
      for (const gone of goes) {
        expect(holdersOf(daemon, gone), gone).toEqual([]);
        expect(await whereOnDisk(rig, gone), gone).toEqual({ files: [], tables: [] });
      }
      expect([OLDER, ASKED].filter((said) => holdersOf(daemon, said).length > 0)).toEqual(stays);
    },
    testLimit(60_000),
  );

  it(
    "tells of what it found when nothing is erased, and that is no message of his",
    async () => {
      const { daemon, given, end } = await carriedOn();
      await end();
      // She tells it by herself, a moment after the work is done.
      await vi.waitFor(() => expect(given.at(-1)).toContain(`${GONE} lived in Oslo.`), 10_000);
      await end();
      const forgot = await present(daemon.getBrain()).forgetLastTurn();
      expect(forgot).toMatchObject({ removed: true, userText: "carry on" });
    },
    testLimit(60_000),
  );
});

describe("while she tidies her memory", () => {
  const WINDOW: DreamingWindowState = {
    enabled: true,
    localOnly: true,
    userAway: true,
    gameActive: false,
    conversationActive: false,
    idleMinutes: 30,
    minIdleMinutes: 15,
    idleSignal: "desktop",
    onAcPower: true,
    gpuTempC: 50,
    cpuThrottled: false,
    vramYielded: false,
  };

  it.each([
    ["an erase", (daemon: AstraDaemon) => erase(daemon, GONE)],
    ["'forget that last message'", (daemon) => present(daemon.getBrain()).forgetLastTurn()],
    ["'Forget our conversations'", (daemon) => rpc(daemon, "chat.forgetAll", {})],
  ] satisfies [string, (daemon: AstraDaemon) => Promise<unknown>][])(
    "%s is not undone by what she had read before it",
    async (_what, forget) => {
      const { rig, daemon } = await rigged();
      await say(daemon, "How do I boil an egg?");
      await new Promise((later) => setTimeout(later, 5));
      await say(daemon, `I'm working on a new site with ${GONE}`);
      const dreamer = present(daemon.getMemoryDreamer());
      // Her local model is given the talk, and does not hear that it is no longer wanted.
      let answer = (): void => undefined;
      const given = new Promise<void>((resolve) => {
        const { deps } = dreamer as unknown as { deps: Record<string, unknown> };
        deps["sleepTimeDistiller"] = () => {
          resolve();
          return new Promise<null>((done) => (answer = () => done(null)));
        };
      });
      const pass = dreamer.dream(WINDOW);
      await given;
      await forget(daemon);
      expect(await whereOnDisk(rig, GONE)).toEqual({ files: [], tables: [] });
      answer();
      expect(await pass).toMatchObject({ ran: true, haltedForGameMode: true });
      expect(await whereOnDisk(rig, GONE)).toEqual({ files: [], tables: [] });
      expect(JSON.stringify(dreamer.latestReport)).not.toContain(GONE);

      // The next one is not held up, and finds what is left.
      const next = dreamer.dream(WINDOW);
      await vi.waitFor(() => answer());
      expect(await next).toMatchObject({ ran: true });
      expect(await whereOnDisk(rig, GONE)).toEqual({ files: [], tables: [] });
    },
    testLimit(60_000),
  );

  it(
    "does not begin until what takes words out of it is done, well or badly",
    async () => {
      const { daemon } = await rigged();
      const dreamer = present(daemon.getMemoryDreamer());
      let done = (): void => undefined;
      const held = dreamer.whileStill(() => new Promise<void>((resolve) => (done = resolve)));
      expect(await dreamer.dream(WINDOW)).toMatchObject({ ran: false });
      done();
      await held;
      expect(await dreamer.dream(WINDOW)).toMatchObject({ ran: true });
      const inUse = (): Promise<never> => Promise.reject(new Error("in use"));
      await expect(dreamer.whileStill(inUse)).rejects.toThrow("in use");
      expect(await dreamer.dream(WINDOW)).toMatchObject({ ran: true });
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
      at: () => 1,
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
      at: () => null,
      remove: () => void all.splice(0),
    });
    await eraser({ outbox }).erase(EVERYTHING);
    expect(all).toEqual([]);
  });
});

describe("a note he has her forget after she dreamt of it", () => {
  it(
    "is nowhere on the disk any more, word for word",
    async () => {
      const { rig, daemon } = await rigged();
      const memory = present(daemon.getMemoryStore());
      const texts = ["He is allergic to Quillonuts", "His sister is called Clara", "He sails"];
      for (const text of texts) await memory.save({ kind: "fact", text });
      // Each its own numbers: she takes notes with the same ones for one.
      const { embedder } = daemon.getRecall() as unknown as {
        embedder: { embed(all: string[]): Promise<Float32Array[]> };
      };
      embedder.embed = (all) =>
        Promise.resolve(
          all.map((text) => Float32Array.from(texts, (own) => (text.includes(own) ? 1 : 0.4))),
        );
      const report = await present(daemon.getMemoryDreamer()).dream({
        ...{ enabled: true, localOnly: true, inferenceLocalityLeavesMachine: false },
        ...{ userAway: true, gameActive: false },
      });
      expect(report).toMatchObject({ ran: true, tier1BriefPrecomputed: true, mergedGroups: [] });
      expect((await whereOnDisk(rig, "Quillonuts")).files.sort()).toEqual(["memory", "memory-os"]);

      const [goes] = memory.all().filter(({ text }) => text.includes("Quillonuts"));
      expect(await memory.forget(present(goes).id)).toBe(true);
      expect(await whereOnDisk(rig, "Quillonuts")).toEqual({ files: [], tables: [] });
      expect((await whereOnDisk(rig, "Clara")).files).toContain("memory");
    },
    testLimit(60_000),
  );
});
