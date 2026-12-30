import { readFileSync } from "node:fs";
import { copyFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPANION_STATE_SEALED_FILE, CompanionStateStore } from "../src/core/companionState.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  previewLiveErasureSurfaces,
  purgeLiveErasureSurfaces,
} from "../src/core/erasureLiveSurfaces.ts";
import { Learner, type JournalTurn } from "../src/core/learner.ts";
import type { MemoryStore } from "../src/core/memory.ts";
import type { Recall } from "../src/core/recall.ts";
import type { DaemonIpcServer } from "../src/daemon/ipcServer.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  asideCopies,
  damageSealedFile,
  expectKeptAsideOnce,
  sealedRig,
} from "./helpers/sealedAside.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { dataKeysOf, makeRig, newDaemon, rpc, scriptModel, type Rig } from "./helpers/zpDataDir.ts";

const NAME = "Marten Holt";
const JOURNAL = "journal.enc";
const CONVERSATION = "conversation.enc";
const clean = { readOutsideText: false, turnOfferedMcp: false, visualTaint: false };

/** The sealed files another program has open: neither read nor written until taken out again. */
const busy = new Set<string>();
const dirs: string[] = [];
const cleanups: (() => Promise<unknown>)[] = [];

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

async function sealedFolder(): Promise<{ dir: string; enc: EncryptedStore }> {
  const rig = await sealedRig();
  cleanups.push(rig.cleanup);
  return rig;
}

function textOf(enc: EncryptedStore, name: string): string {
  return enc.readEncryptedSync(name).toString("utf8");
}

const turn = (said: string, more: Partial<JournalTurn> = {}): JournalTurn => ({
  at: new Date().toISOString(),
  said,
  reply: "Noted.",
  did: [],
  readOutsideText: false,
  ...more,
});

describe("her journal, when its file is damaged or in use", () => {
  const journalist = async (rig: { dir: string; enc: EncryptedStore }): Promise<Learner> => {
    const learner = new Learner({
      memory: {} as MemoryStore,
      recall: {} as Recall,
      ask: async () => null,
      journalFile: join(rig.dir, "journal.json"),
      encryptedStore: rig.enc,
      quietMs: 60_000,
    });
    cleanups.push(() => learner.dispose());
    await learner.load();
    return learner;
  };
  const journal = (...turns: JournalTurn[]): string => JSON.stringify({ version: 1, turns });

  it("sets a file that does not open aside, and later sessions read the new one back", async () => {
    const rig = await sealedFolder();
    await writeFile(join(rig.dir, JOURNAL), "not one of her sealed files");
    const original = readFileSync(join(rig.dir, JOURNAL));

    const first = await journalist(rig);
    first.record(turn("Anna Berg visits on Friday"));
    first.record(turn(`${NAME} is diabetic`));
    await first.flush();
    expectKeptAsideOnce(rig.dir, JOURNAL, original);

    const second = await journalist(rig);
    expect(second.waiting).toBe(2);
    expect(await second.purgeJournalForErasure([NAME])).toMatchObject({
      executed: true,
      purgedCount: 1,
      // The copy that does not open may hold it as well.
      residualCount: 1,
      uncheckedCopies: 1,
      erasedTexts: [`${NAME} is diabetic`],
    });
    expect(textOf(rig.enc, JOURNAL)).toContain("Anna Berg");
    expect(textOf(rig.enc, JOURNAL)).not.toContain(NAME);
    // It stays his to look into, until he forgets the journal.
    expectKeptAsideOnce(rig.dir, JOURNAL, original);
    await second.clear();
    expect(asideCopies(rig.dir, JOURNAL)).toEqual([]);
    const after = await second.purgeJournalForErasure([NAME]);
    expect(after).toMatchObject({ executed: true, purgedCount: 0, residualCount: 0 });
    expect(after).not.toHaveProperty("uncheckedCopies");
  });

  it("does not count a copy that a power cut left without anything in it", async () => {
    for (const nothing of [Buffer.alloc(0), Buffer.alloc(4096)]) {
      const rig = await sealedFolder();
      await writeFile(join(rig.dir, JOURNAL), nothing);
      const learner = await journalist(rig);
      learner.record(turn("Good morning"));
      await learner.flush();
      expect(asideCopies(rig.dir, JOURNAL)).toHaveLength(1);
      expect(await learner.purgeJournalForErasure([NAME])).toEqual({
        executed: true,
        purgedCount: 0,
        residualCount: 0,
        erasedTexts: [],
      });
    }
  });

  it("previews the turn it kept the beginning of, as the erase takes it", async () => {
    const rig = await sealedFolder();
    const learner = await journalist(rig);
    const long = `${"Please write a friendly invitation. ".repeat(20)}It is for ${NAME}.`;
    learner.record(turn(long));
    learner.record(turn(`${"Please write a formal invitation. ".repeat(20)}It is for Anna.`));
    await learner.flush();
    const surfaces = {
      brain: {
        previewConversationErasure: () => ({ count: 1, excerpts: [], erasedTexts: [long] }),
        purgeConversationForErasure: () =>
          Promise.resolve({
            executed: true,
            purgedCount: 1,
            residualCount: 0,
            erasedTexts: [long],
          }),
      },
      encryptedStore: rig.enc,
      dataDir: rig.dir,
    };
    // The same whether she runs or only her files are there.
    for (const input of [surfaces, { ...surfaces, learner }]) {
      expect(await previewLiveErasureSurfaces(input, [NAME])).toMatchObject({ journalTurns: 1 });
    }
    expect(await purgeLiveErasureSurfaces({ ...surfaces, learner }, [NAME])).toMatchObject({
      journal: { executed: true, purgedCount: 1, residualCount: 0 },
    });
    expect(textOf(rig.enc, JOURNAL)).not.toContain("friendly invitation");
    expect(textOf(rig.enc, JOURNAL)).toContain("formal invitation");
  });

  it("takes a piece that may be the name's out of what it cut, and writes that", async () => {
    const rig = await sealedFolder();
    const learner = await journalist(rig);
    const words = "word ".repeat(200);
    learner.record(turn(`${words.slice(0, 495)}and Marten Holt too`));
    learner.record(turn("I made coffee and…"));
    await learner.flush();
    expect(textOf(rig.enc, JOURNAL)).toContain("word and M…");
    learner.record(turn("Go on", { reply: `${words.slice(0, 393)} Marten Hill did` }));
    await learner.flush();
    expect(textOf(rig.enc, JOURNAL)).toContain("wor Marten…");
    expect(learner.previewJournalErasure([NAME]).count).toBe(0);
    expect(await learner.purgeJournalForErasure([NAME])).toMatchObject({
      executed: true,
      purgedCount: 0,
      residualCount: 0,
    });
    expect(learner.waiting).toBe(3);
    expect(textOf(rig.enc, JOURNAL)).not.toContain("Marten");
    expect(textOf(rig.enc, JOURNAL)).toContain("wor…");
    expect(textOf(rig.enc, JOURNAL)).toContain("coffee and…");
  });

  it("does the same with one that opens but does not parse, and erases inside the copy", async () => {
    for (const [saved, stays] of [
      [`{"version":1,"turns":[{"said":"${NAME} is diabetic"`, false],
      [JSON.stringify({ version: 99, turns: [], about: "Anna Berg" }), true],
    ] as const) {
      const rig = await sealedFolder();
      await rig.enc.writeEncrypted(JOURNAL, saved);
      const learner = await journalist(rig);
      learner.record(turn("Good morning"));
      await learner.flush();
      expect(asideCopies(rig.dir, JOURNAL)).toHaveLength(1);
      expect(await learner.purgeJournalForErasure([NAME])).toMatchObject({
        executed: true,
        purgedCount: stays ? 0 : 1,
        residualCount: 0,
      });
      expect(asideCopies(rig.dir, JOURNAL)).toHaveLength(stays ? 1 : 0);
      expect(textOf(rig.enc, JOURNAL)).toContain("Good morning");
    }
  });

  it("erases right after a start on a damaged file, before anything was written", async () => {
    const rig = await sealedFolder();
    await rig.enc.writeEncrypted(JOURNAL, `{"turns": "${NAME}"`);
    const learner = await journalist(rig);
    expect(await learner.purgeJournalForErasure([NAME])).toMatchObject({
      executed: true,
      residualCount: 0,
    });
    expect(asideCopies(rig.dir, JOURNAL)).toEqual([]);
  });

  it("never sets a good one aside, and leaves it alone when nothing in it is erased", async () => {
    const rig = await sealedFolder();
    await rig.enc.writeEncrypted(JOURNAL, journal(turn("Anna Berg visits on Friday")));
    const before = readFileSync(join(rig.dir, JOURNAL));
    const learner = await journalist(rig);
    expect(await learner.purgeJournalForErasure([NAME])).toMatchObject({
      executed: true,
      purgedCount: 0,
      residualCount: 0,
    });
    expect(readFileSync(join(rig.dir, JOURNAL)).equals(before)).toBe(true);
    expect(asideCopies(rig.dir, JOURNAL)).toEqual([]);
  });

  it(
    "only waits while the file is in use: nothing is lost, and the erase is finished",
    async () => {
      const rig = await sealedFolder();
      await rig.enc.writeEncrypted(
        JOURNAL,
        journal(turn("Anna Berg visits on Friday"), turn(`${NAME} is diabetic`)),
      );
      const before = readFileSync(join(rig.dir, JOURNAL));
      busy.add(JOURNAL);
      const learner = await journalist(rig);
      learner.record(turn("How do I boil an egg?"));
      await learner.flush();
      expect(await learner.purgeJournalForErasure([NAME])).toMatchObject({
        executed: false,
        residualCount: 1,
      });
      expect(readFileSync(join(rig.dir, JOURNAL)).equals(before)).toBe(true);

      busy.clear();
      await vi.waitFor(() => expect(textOf(rig.enc, JOURNAL)).not.toContain(NAME), 5_000);
      expect(textOf(rig.enc, JOURNAL)).toContain("Anna Berg");
      expect(textOf(rig.enc, JOURNAL)).toContain("boil an egg");
      expect(asideCopies(rig.dir, JOURNAL)).toEqual([]);
    },
    testLimit(20_000),
  );

  it("erases a turn where only what she did names him", async () => {
    const rig = await sealedFolder();
    const learner = await journalist(rig);
    learner.record(
      turn("Look it up", { did: [{ tool: "recall", detail: `about ${NAME}`, ok: true }] }),
    );
    learner.record(turn("Thanks"));
    await learner.flush();
    expect(learner.previewJournalErasure([NAME]).count).toBe(1);
    expect(await learner.purgeJournalForErasure([NAME])).toMatchObject({ purgedCount: 1 });
    expect(textOf(rig.enc, JOURNAL)).not.toContain(NAME);
    expect(textOf(rig.enc, JOURNAL)).toContain("Thanks");
  });
});

describe("her sense of how things stand, when its file is in use at start", () => {
  const FILE = COMPANION_STATE_SEALED_FILE;
  const open = (
    rig: { dir: string; enc: EncryptedStore },
    loadRetryDelaysMs = [60_000],
  ): CompanionStateStore => {
    const store = new CompanionStateStore(join(rig.dir, "companion-state.json"), {
      encryptedStore: rig.enc,
      loadRetryDelaysMs,
    });
    cleanups.push(() => {
      store.dispose();
      return store.flush();
    });
    return store;
  };
  const saved = (enc: EncryptedStore): Record<string, unknown> =>
    JSON.parse(textOf(enc, FILE)) as Record<string, unknown>;
  /** A folder with a state of some weeks in it, and a store that found it in use. */
  async function startWhileBusy(loadRetryDelaysMs?: number[]): Promise<{
    rig: { dir: string; enc: EncryptedStore };
    store: CompanionStateStore;
  }> {
    const rig = await sealedFolder();
    const earlier = open(rig);
    await earlier.load();
    await earlier.update({
      ...clean,
      recentTopic: `visiting ${NAME}`,
      rapportStyle: "dry humour",
      trustTier: "trusted",
    });
    busy.add(FILE);
    const store = open(rig, loadRetryDelaysMs);
    await store.load();
    expect(store.isLoadDeferred).toBe(true);
    return { rig, store };
  }

  it(
    "writes what it joined once the file is free, without waiting for another message",
    async () => {
      const { rig, store } = await startWhileBusy([20]);
      await store.update({ ...clean, recentTopic: "a new bicycle" }).catch(() => undefined);
      busy.clear();
      await vi.waitFor(() => expect(saved(rig.enc)["recentTopic"]).toBe("a new bicycle"), 5_000);
      expect(saved(rig.enc)).toMatchObject({ trustTier: "trusted", rapportStyle: "dry humour" });
    },
    testLimit(20_000),
  );

  it("takes back only the last message on 'forget that'", async () => {
    const { rig, store } = await startWhileBusy();
    await store
      .update({ ...clean, recentTopic: "a new bicycle", turnId: "t1" })
      .catch(() => undefined);
    busy.clear();
    await store.load();
    expect(await store.rollbackLastTurn("t1")).toBe(true);
    const after = {
      recentTopic: `visiting ${NAME}`,
      trustTier: "trusted",
      rapportStyle: "dry humour",
    };
    expect(store.snapshot()).toMatchObject(after);
    expect(saved(rig.enc)).toMatchObject(after);
  });

  it("erases from the file and from what 'forget that' brings back, and keeps the rest", async () => {
    const { rig, store } = await startWhileBusy();
    await store
      .update({ ...clean, recentTopic: "a new bicycle", turnId: "t1" })
      .catch(() => undefined);
    busy.clear();
    expect(await store.purgeForErasure([NAME])).toEqual({
      executed: true,
      purgedCount: 1,
      residualCount: 0,
    });
    expect(textOf(rig.enc, FILE)).not.toContain(NAME);
    await store.rollbackLastTurn("t1");
    expect(textOf(rig.enc, FILE)).not.toContain(NAME);
    expect(saved(rig.enc)).toMatchObject({ trustTier: "trusted", rapportStyle: "dry humour" });
  });

  it(
    "says an erase is not done while the file is in use, and finishes it after",
    async () => {
      const { rig, store } = await startWhileBusy([20]);
      expect(await store.purgeForErasure([NAME])).toMatchObject({
        executed: false,
        residualCount: 1,
      });
      expect(saved(rig.enc)["recentTopic"]).toContain(NAME);
      busy.clear();
      await vi.waitFor(() => expect(textOf(rig.enc, FILE)).not.toContain(NAME), 5_000);
      expect(saved(rig.enc)).toMatchObject({ trustTier: "trusted", rapportStyle: "dry humour" });
    },
    testLimit(20_000),
  );

  it("does not write a state it never read over the saved one", async () => {
    const { rig } = await startWhileBusy();
    busy.clear();
    const store = open(rig);
    expect(await store.purgeForErasure([NAME])).toMatchObject({ executed: true, purgedCount: 1 });
    expect(saved(rig.enc)).toMatchObject({ trustTier: "trusted", recentTopic: null });
  });

  it("counts a copy it had set aside among what it erased, and leaves one about others", async () => {
    for (const [about, purgedCount] of [
      [NAME, 1],
      ["Anna Berg", 0],
    ] as const) {
      const rig = await sealedFolder();
      await rig.enc.writeEncrypted(FILE, `{"version":1,"recentTopic":"visiting ${about}"`);
      const store = open(rig);
      await store.load();
      await store.update({ ...clean, recentTopic: "a new bicycle" });
      expect(asideCopies(rig.dir, FILE)).toHaveLength(1);
      expect(await store.purgeForErasure([NAME])).toEqual({
        executed: true,
        purgedCount,
        residualCount: 0,
      });
      expect(asideCopies(rig.dir, FILE)).toHaveLength(1 - purgedCount);
      expect(saved(rig.enc)["recentTopic"]).toBe("a new bicycle");
    }
  });

  it(
    "forgets all of it once the file is free, whatever it holds",
    async () => {
      const { rig, store } = await startWhileBusy([20]);
      await expect(store.forget()).rejects.toThrow("EBUSY");
      expect(store.snapshot()).toMatchObject({ trustTier: "new", recentTopic: null });
      busy.clear();
      await vi.waitFor(() => expect(saved(rig.enc)["trustTier"]).toBe("new"), 5_000);
      expect(textOf(rig.enc, FILE)).not.toContain(NAME);
    },
    testLimit(20_000),
  );

  it("tries once more at her stop", async () => {
    const { rig, store } = await startWhileBusy();
    await expect(store.forget()).rejects.toThrow("EBUSY");
    store.dispose();
    busy.clear();
    await store.flush();
    expect(saved(rig.enc)["trustTier"]).toBe("new");
  });
});

describe("the daemon, with a file in use or damaged", () => {
  async function start(rig: Rig): Promise<AstraDaemon> {
    const daemon = newDaemon(rig);
    cleanups.push(() => daemon.stop());
    await daemon.start();
    const recall = daemon.getRecall() as unknown as {
      embedder: { embed(texts: string[]): Promise<Float32Array[]> };
    };
    recall.embedder.embed = (texts) =>
      Promise.resolve(texts.map(() => Float32Array.from([0.25, -0.5, 0.75, -1])));
    return daemon;
  }
  async function rigged(): Promise<{ rig: Rig; daemon: AstraDaemon; enc: EncryptedStore }> {
    const rig = await makeRig("astra-forget-busy-", dirs);
    const daemon = await start(rig);
    const [key] = dataKeysOf(rig);
    if (!key) throw new Error("The daemon made no data key.");
    return { rig, daemon, enc: new EncryptedStore({ dataDir: rig.dataDir, key }) };
  }
  async function say(daemon: AstraDaemon, text: string): Promise<void> {
    const brain = daemon.getBrain();
    if (!brain) throw new Error("The daemon has no brain.");
    const kept = pastTurns(daemon) + 1;
    brain.send(text);
    await brain.whenIdle();
    await brain.saveChain;
    // Her journal is saved beside the reply, which does not wait for it.
    await daemon.getLearner()?.flush();
    await vi.waitFor(() => expect(pastTurns(daemon)).toBe(kept));
  }
  const pastTurns = (daemon: AstraDaemon): number =>
    daemon.getStore()?.one<{ n: number }>("SELECT COUNT(*) AS n FROM turns")?.n ?? -1;

  it(
    "says of each damaged copy that it could not be checked, until he forgets everything",
    async () => {
      const { rig, daemon } = await rigged();
      scriptModel(daemon);
      await say(daemon, `${NAME} is diabetic`);
      await daemon.stop();
      damageSealedFile(rig.dataDir, JOURNAL);
      damageSealedFile(rig.dataDir, COMPANION_STATE_SEALED_FILE);
      // She does not start with a damaged conversation, but a copy of one can be there.
      const copy = `${CONVERSATION}.unopened-0123456789abcdef`;
      await copyFile(join(rig.dataDir, CONVERSATION), join(rig.dataDir, copy));
      damageSealedFile(rig.dataDir, copy);

      const later = await start(rig);
      scriptModel(later);
      await say(later, "How do I boil an egg?");
      const erased = async (): Promise<unknown[]> => {
        const { receipt } = (await rpc(later, "memory.erasureCascade", {
          matchTokens: [NAME],
          reason: "he asked",
        })) as { receipt: { surfaces: Record<string, unknown> } };
        const { liveConversation, journal, companionState } = receipt.surfaces;
        return [liveConversation, journal, companionState];
      };
      const unchecked = { executed: true, residualCount: 1, uncheckedCopies: 1 };
      expect(await erased()).toMatchObject([unchecked, unchecked, unchecked]);
      // Erasing again does not help: the copies are still there.
      expect(await erased()).toMatchObject([unchecked, unchecked, unchecked]);
      const files = [CONVERSATION, JOURNAL, COMPANION_STATE_SEALED_FILE];
      for (const file of files) expect(asideCopies(rig.dataDir, file)).toHaveLength(1);

      await later.forgetPastExchanges();
      const clear = { executed: true, purgedCount: 0, residualCount: 0 };
      expect(await erased()).toEqual([clear, clear, clear]);
      for (const file of files) expect(asideCopies(rig.dataDir, file)).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "forgets everything else when files are in use, names them, and finishes when they are free",
    async () => {
      const { daemon, enc } = await rigged();
      scriptModel(daemon);
      await say(daemon, `${NAME} is diabetic`);
      expect(pastTurns(daemon)).toBe(1);
      const files = [CONVERSATION, JOURNAL, COMPANION_STATE_SEALED_FILE];
      for (const file of files) expect(textOf(enc, file)).toContain(NAME);
      // Where his words end is saved with the message, for an erase to tell them from her notes.
      expect(JSON.parse(textOf(enc, CONVERSATION))).toMatchObject({
        items: [
          { text: expect.stringMatching(new RegExp(`^${NAME} is diabetic\\n`)) as string },
          {},
        ],
        turnTaints: [{ ownChars: `${NAME} is diabetic`.length }],
      });

      const events: string[] = [];
      vi.spyOn(daemon, "getIpcServer").mockReturnValue({
        broadcastEvent: (event: string) => events.push(event),
      } as unknown as DaemonIpcServer);
      for (const file of files) busy.add(file);
      await expect(rpc(daemon, "chat.forgetAll", {})).rejects.toThrow(
        /the conversation, her journal and her sense of how things stand.*finished as soon as/,
      );
      // What a window shows is gone either way.
      expect(events).toContain("chat:forgotten");
      expect(pastTurns(daemon)).toBe(0);

      busy.clear();
      await vi.waitFor(() => {
        for (const file of files) expect(textOf(enc, file)).not.toContain(NAME);
      }, 10_000);
      expect(files.flatMap((file) => asideCopies(enc.dataDir, file))).toEqual([]);
      await expect(daemon.forgetPastExchanges()).resolves.toEqual({ damagedNotes: 0 });
    },
    testLimit(30_000),
  );

  it(
    "finishes an erase in the saved conversation when it is free, and keeps the other turns",
    async () => {
      const { rig, daemon, enc } = await rigged();
      scriptModel(daemon);
      await say(daemon, "Anna Berg visits on Friday");
      await say(daemon, `${NAME} is diabetic`);
      await daemon.stop();

      busy.add(CONVERSATION);
      const later = await start(rig);
      scriptModel(later);
      await say(later, "How do I boil an egg?");
      const brain = later.getBrain();
      expect(await brain?.purgeConversationForErasure([NAME])).toMatchObject({ executed: false });
      busy.clear();
      await vi.waitFor(() => expect(textOf(enc, CONVERSATION)).not.toContain(NAME), 10_000);
      expect(textOf(enc, CONVERSATION)).toContain("Anna Berg");
      expect(textOf(enc, CONVERSATION)).toContain("boil an egg");
    },
    testLimit(30_000),
  );

  it(
    "leaves what he says after the erase alone when it is finished late",
    async () => {
      const { rig, daemon, enc } = await rigged();
      scriptModel(daemon);
      await say(daemon, `${NAME} called about the car`);
      await daemon.stop();

      busy.add(CONVERSATION);
      const later = await start(rig);
      scriptModel(later);
      await say(later, "Good morning");
      expect(await later.getBrain()?.purgeConversationForErasure([NAME])).toMatchObject({
        executed: false,
      });
      await later.getLearner()?.purgeJournalForErasure([NAME]);
      await later.getCompanionState()?.purgeForErasure([NAME]);
      const since = `I finally shipped the site with ${NAME} today!`;
      await say(later, since);
      const moments = (): string =>
        JSON.stringify(later.getCompanionState()?.snapshot().recentHighlights);
      await vi.waitFor(() => expect(moments()).toContain("shipped the site"));

      busy.clear();
      await vi.waitFor(() => {
        expect(textOf(enc, CONVERSATION)).not.toContain("the car");
      }, 10_000);
      await later.getBrain()?.saveChain;
      await later.getLearner()?.flush();
      expect(textOf(enc, CONVERSATION)).toContain(since);
      expect(textOf(enc, JOURNAL)).toContain(since);
      expect(textOf(enc, JOURNAL)).not.toContain("the car");
      expect(moments()).toContain("shipped the site");
    },
    testLimit(30_000),
  );

  it(
    "joins the saved conversation before erasing when the file has become free by then",
    async () => {
      const { rig, daemon, enc } = await rigged();
      scriptModel(daemon);
      await say(daemon, "Anna Berg visits on Friday");
      await say(daemon, `${NAME} is diabetic`);
      await daemon.stop();

      busy.add(CONVERSATION);
      const later = await start(rig);
      scriptModel(later);
      await say(later, "How do I boil an egg?");
      busy.clear();
      expect(await later.getBrain()?.purgeConversationForErasure([NAME])).toMatchObject({
        executed: true,
        residualCount: 0,
      });
      expect(textOf(enc, CONVERSATION)).not.toContain(NAME);
      expect(textOf(enc, CONVERSATION)).toContain("Anna Berg");
      expect(textOf(enc, CONVERSATION)).toContain("boil an egg");
    },
    testLimit(30_000),
  );

  it(
    "erases a message whose reply is still being written, wherever it would have been kept",
    async () => {
      const { daemon, enc } = await rigged();
      const script = scriptModel(daemon);
      let answered: (reply: string) => void = () => undefined;
      const asked = new Promise<void>((resolve) => {
        script.onPrompt = () => {
          resolve();
          return new Promise<string>((done) => {
            answered = done;
          });
        };
      });
      daemon.getBrain()?.send(`${NAME} is diabetic`);
      await asked;
      const erased = rpc(daemon, "memory.erasureCascade", {
        matchTokens: [NAME],
        reason: "he asked",
      });
      answered("Noted.");
      await erased;
      await daemon.getBrain()?.whenIdle();
      expect(pastTurns(daemon)).toBe(0);
      expect(textOf(enc, CONVERSATION)).not.toContain(NAME);
      expect(daemon.getBrain()?.held).toBe(false);
    },
    testLimit(30_000),
  );

  const erase = (daemon: AstraDaemon, ...matchTokens: string[]): Promise<unknown> =>
    rpc(daemon, "memory.erasureCascade", { matchTokens, reason: "he asked" });
  const messages = (enc: EncryptedStore): string[] =>
    (JSON.parse(textOf(enc, CONVERSATION)) as { items: { type: string; text?: string }[] }).items
      .filter(({ type }) => type === "user")
      .map(({ text = "" }) => text.split("\n", 1)[0] ?? "");
  /** Holds `daemon`'s recall model back, as while it loads, until the returned function is called. */
  function modelStillLoading(daemon: AstraDaemon): () => void {
    let loaded: () => void = () => undefined;
    const loading = new Promise<void>((resolve) => {
      loaded = resolve;
    });
    const recall = daemon.getRecall() as unknown as {
      embedder: { embed(texts: string[], kind: string): Promise<Float32Array[]> };
    };
    recall.embedder.embed = async (texts) => {
      await loading;
      return texts.map(() => Float32Array.from([0.25, -0.5, 0.75, -1]));
    };
    return loaded;
  }

  it(
    "answers a message sent while it erases, once every erase under way is done",
    async () => {
      const { daemon, enc } = await rigged();
      const script = scriptModel(daemon);
      await say(daemon, `${NAME} is diabetic`);
      let heldAtAnswer: boolean | undefined;
      script.onPrompt = () => {
        heldAtAnswer = daemon.getBrain()?.held;
        return Promise.resolve("Ten minutes.");
      };
      const erased = [erase(daemon, NAME), erase(daemon, "Anna Berg")];
      expect(daemon.getBrain()?.held).toBe(true);
      const answer = rpc(daemon, "chat.send", { text: "How long do I boil an egg?" });
      await expect(answer).resolves.toMatchObject({ ok: true, reply: "Ten minutes." });
      expect(heldAtAnswer).toBe(false);
      await Promise.all(erased);
      await daemon.getBrain()?.whenIdle();
      await daemon.getBrain()?.saveChain;
      expect(messages(enc)).toEqual(["How long do I boil an egg?"]);
      expect(textOf(enc, CONVERSATION)).not.toContain(NAME);
    },
    testLimit(30_000),
  );

  it(
    "refuses openly a message she will not get to, instead of answering it with nothing",
    async () => {
      const { daemon } = await rigged();
      scriptModel(daemon);
      const brain = daemon.getBrain();
      if (!brain) throw new Error("The daemon has no brain.");
      const question = { text: "How long do I boil an egg?" };
      // A restore or a quit that is let go again: refused while it lasts, and only then.
      await brain.hold({ closing: true });
      await expect(rpc(daemon, "chat.send", question)).rejects.toThrow(/did not take the message/);
      brain.release();
      await expect(rpc(daemon, "chat.send", question)).resolves.toMatchObject({ reply: "Fine." });

      // One that waited for an erase when she was closed.
      await brain.hold();
      const waiting = expect(rpc(daemon, "chat.send", question)).rejects.toThrow(
        "dropped before its turn",
      );
      await vi.waitFor(() => expect(brain.backlog).toHaveLength(1));
      await brain.hold({ closing: true });
      await waiting;
      await brain.dispose();
      await expect(rpc(daemon, "chat.send", { text: "And rice?" })).rejects.toThrow(
        /did not take the message/,
      );
    },
    testLimit(30_000),
  );

  it(
    "does not wait for the recall model to load, and keeps nothing it erased once it has",
    async () => {
      const { daemon, enc } = await rigged();
      scriptModel(daemon);
      const loaded = modelStillLoading(daemon);
      const brain = daemon.getBrain();
      for (const text of [`${NAME} is diabetic`, "Anna Berg visits on Friday"]) {
        brain?.send(text);
        await brain?.whenIdle();
      }
      await erase(daemon, NAME);
      expect(brain?.held).toBe(false);
      expect(textOf(enc, CONVERSATION)).not.toContain(NAME);
      expect(pastTurns(daemon)).toBe(0);
      // What was waiting beside it is kept, and it alone.
      loaded();
      await vi.waitFor(() => expect(pastTurns(daemon)).toBe(1), 5_000);
      expect(
        daemon
          .getArchive()
          ?.latest(5)
          .map(({ said }) => said),
      ).toEqual(["Anna Berg visits on Friday"]);
    },
    testLimit(30_000),
  );

  it(
    "takes back or forgets an exchange that waits for the recall model",
    async () => {
      const { daemon } = await rigged();
      scriptModel(daemon);
      const loaded = modelStillLoading(daemon);
      const archive = daemon.getArchive();
      const adding = ["one", "two", "three"].map((said) =>
        archive?.add({ at: new Date().toISOString(), said, reply: "Noted.", outside: false }),
      );
      expect(await archive?.removeLast()).toMatchObject({ said: "three" });
      loaded();
      await Promise.all(adding);
      expect(archive?.latest(5).map(({ said }) => said)).toEqual(["one", "two"]);
      expect(await archive?.removeLast()).toMatchObject({ said: "two" });

      const loadedAgain = modelStillLoading(daemon);
      const late = archive?.add({
        at: new Date().toISOString(),
        said: "four",
        reply: "Noted.",
        outside: false,
      });
      await archive?.clear();
      loadedAgain();
      await late;
      expect(pastTurns(daemon)).toBe(0);
    },
    testLimit(30_000),
  );

  it(
    "lets her finish a reply when he erases one note by its id",
    async () => {
      const { daemon, enc } = await rigged();
      const script = scriptModel(daemon);
      const memory = daemon.getMemoryStore();
      await memory?.save({ text: "He likes green tea", kind: "preference", source: "explicit" });
      const [note] = memory?.all() ?? [];
      if (!note) throw new Error("The note was not saved.");
      let answered: (reply: string) => void = () => undefined;
      const asked = new Promise<void>((resolve) => {
        script.onPrompt = () => {
          resolve();
          return new Promise<string>((done) => {
            answered = done;
          });
        };
      });
      const brain = daemon.getBrain();
      brain?.send("Write me a long report about eggs");
      await asked;
      const interrupted = vi.spyOn(brain as NonNullable<typeof brain>, "interrupt");
      await rpc(daemon, "memory.erasureCascade", { targetIds: [note.id], reason: "he asked" });
      expect(memory?.all()).toEqual([]);
      expect(brain?.isTurnActive()).toBe(true);
      expect(interrupted).not.toHaveBeenCalled();
      answered("Here is the report.");
      await brain?.whenIdle();
      await brain?.saveChain;
      expect(textOf(enc, CONVERSATION)).toContain("Here is the report.");
    },
    testLimit(30_000),
  );

  it(
    "starts with a damaged journal, and keeps it beside the new one",
    async () => {
      const { rig, daemon, enc } = await rigged();
      scriptModel(daemon);
      await say(daemon, "Anna Berg visits on Friday");
      await daemon.stop();
      await writeFile(join(rig.dataDir, JOURNAL), "not one of her sealed files");

      const later = await start(rig);
      scriptModel(later);
      await say(later, "How do I boil an egg?");
      await later.getLearner()?.flush();
      expect(textOf(enc, JOURNAL)).toContain("boil an egg");
    },
    testLimit(30_000),
  );
});
