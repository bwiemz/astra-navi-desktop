import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationArchive } from "../src/core/archive.ts";
import { AttentionArbiter, type AttentionSignals } from "../src/core/attention.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { Initiative, type InitiativeDeps } from "../src/core/initiative.ts";
import { SealedLog } from "../src/core/sealedFile.ts";
import { wordsInText } from "../src/core/wordsInRows.ts";
import {
  allWords,
  goes,
  listOfWords,
  logOfWords,
  textsIn,
  type KeptWords,
} from "../src/core/wordsKept.ts";
import {
  describeKeptPlaces,
  describeUncheckedCopies,
  describeWordPlaceCounts,
  summarizeExecutedErasureSurfaces,
} from "../src/shared/erasureSurfaceSummary.ts";
import { damageSealedFile } from "./helpers/sealedAside.ts";

/** What each kind of store does when words are taken out of it, and what it leaves. */

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function sealedFolder(): Promise<{ dir: string; enc: EncryptedStore }> {
  const dir = await mkdtemp(join(tmpdir(), "astra-words-dropped-"));
  dirs.push(dir);
  return { dir, enc: new EncryptedStore({ dataDir: dir, key: randomBytes(32) }) };
}

const holding = (word: string) => ({
  holds: (text: string) => text.includes(word),
  holdsTool: () => false,
});

describe("goes", () => {
  const at = Date.parse("2026-12-15T10:00:00.000Z");

  it("takes what holds the word and nothing else", () => {
    expect(goes(holding("Marten"), [null, "to Marten"])).toBe(true);
    expect(goes(holding("Marten"), [undefined, "", "to Anna"])).toBe(false);
  });

  it("leaves what was put there after he asked, and takes what has no time", () => {
    const erased = { ...holding("Marten"), until: at };
    expect(goes(erased, ["Marten"], at)).toBe(true);
    expect(goes(erased, ["Marten"], new Date(at + 1).toISOString())).toBe(false);
    expect(goes(erased, ["Marten"])).toBe(true);
  });

  it("for the last message, leaves what is older and what has no time", () => {
    const erased = { ...holding("Marten"), since: at };
    expect(goes(erased, ["Marten"], at)).toBe(true);
    expect(goes(erased, ["Marten"], at - 1)).toBe(false);
    expect(goes(erased, ["Marten"])).toBe(false);
  });

  it("takes what was made of a message that goes", () => {
    const erased = { ...holding("Marten"), messages: ["Call him tomorrow"] };
    const made = (message: string): boolean => message.startsWith("Call him");
    expect(goes(erased, ["call him"], null, [], made)).toBe(true);
    expect(goes(erased, ["call him"], null, [], () => false)).toBe(false);
  });
});

describe("the texts looked through", () => {
  it("are what someone said or was shown, never the app's own values of a field", () => {
    const saved = JSON.stringify({
      kind: "waiting",
      status: "true",
      title: "the comment",
      "Anna Berg": [{ note: "a thought", n: 7 }],
    });
    expect(wordsInText(saved)).toEqual(["the comment", "Anna Berg", "a thought", "7"]);
  });

  it("are every text of what a tool was given", () => {
    expect(textsIn({ command: "ls", nested: [{ to: "Anna" }], "Marten Holt": true })).toEqual([
      "ls",
      "Anna",
      "Marten Holt",
    ]);
  });

  it("are the whole line when it is no record", () => {
    expect(wordsInText('{"title":"one"}\n{"title":"Mart')).toEqual(["one", '{"title":"Mart']);
  });
});

describe("a list of things", () => {
  it("is saved again by the next try when its file was busy, though nothing is left to take", async () => {
    let items = ["Marten", "Anna"];
    let busy = true;
    const saved: string[][] = [];
    const words = listOfWords<string>({
      all: () => items,
      words: (item) => [item],
      at: () => 1,
      remove: (gone) => (items = items.filter((item) => !gone.has(item))),
      save: () => {
        if (busy) return Promise.reject(new Error("EBUSY"));
        saved.push(items);
        return Promise.resolve();
      },
    });
    await expect(words.drop(holding("Marten"))).rejects.toThrow("EBUSY");
    expect(items).toEqual(["Anna"]);
    busy = false;
    expect(await words.drop(holding("Marten"))).toEqual({ dropped: 0 });
    expect(saved).toEqual([["Anna"]]);
    // Nothing to do: the file is not written for nothing.
    await words.drop(holding("Marten"));
    expect(saved).toHaveLength(1);
  });

  it("does not keep the lists beside it from being emptied when it is busy", async () => {
    const other = ["Marten"];
    const failing = {
      find: () => Promise.resolve([]),
      drop: () => Promise.reject(new Error("EBUSY")),
    };
    const both = allWords(
      failing,
      listOfWords<string>({
        all: () => other,
        words: (item) => [item],
        at: () => 1,
        remove: () => void other.pop(),
      }),
    );
    await expect(both.drop(holding("Marten"))).rejects.toThrow("EBUSY");
    expect(other).toEqual([]);
  });
});

describe("a sealed log", () => {
  const line = (said: string): string => `${JSON.stringify({ said })}\n`;

  async function filled(): Promise<{ dir: string; enc: EncryptedStore; log: SealedLog }> {
    const { dir, enc } = await sealedFolder();
    // Two records fill a segment.
    const log = new SealedLog(join(dir, "traces.jsonl"), { segmentChars: 40 });
    await log.useEncryptedStore(enc);
    for (const said of ["Marten one", "Anna one", "Marten two", "Anna two", "Marten three"]) {
      await log.append(line(said));
    }
    await log.whenWritten();
    return { dir, enc, log };
  }
  const wordsOf = (log: SealedLog) =>
    logOfWords<{ said: string }>(() => log, { words: ({ said }) => [said] });

  it("loses the records that hold it from every segment, and keeps the rest in order", async () => {
    const { dir, enc, log } = await filled();
    expect(existsSync(join(dir, "traces-0000000001.enc"))).toBe(true);
    const words = wordsOf(log);
    expect(await words.find(holding("Marten"))).toHaveLength(3);
    expect(await words.drop(holding("Marten"))).toMatchObject({ dropped: 3, unopened: 0 });
    await log.append(line("Anna three"));
    expect(await log.readAll()).toEqual([
      { said: "Anna one" },
      { said: "Anna two" },
      { said: "Anna three" },
    ]);
    const again = new SealedLog(join(dir, "traces.jsonl"), { segmentChars: 40 });
    await again.useEncryptedStore(enc);
    expect(await again.readAll()).toEqual(await log.readAll());
  });

  it("looks through a line that is no record, and through a copy that was set aside", async () => {
    const { dir, enc } = await sealedFolder();
    await enc.writeEncrypted("traces.enc", '{"said":"Mar');
    await copyFile(join(dir, "traces.enc"), join(dir, "traces.enc.unopened-00aa11bb"));
    await enc.writeEncrypted("traces.enc", `#sealed-log seq=1\n${line("Anna")}{"said":"Marten cut`);
    const log = new SealedLog(join(dir, "traces.jsonl"));
    await log.useEncryptedStore(enc);
    expect(await wordsOf(log).drop(holding("Mar"))).toMatchObject({ dropped: 2, unopened: 0 });
    expect(existsSync(join(dir, "traces.enc.unopened-00aa11bb"))).toBe(false);
    expect((await enc.readEncrypted("traces.enc")).toString("utf8")).not.toContain("Mar");
    expect(await log.readAll()).toEqual([{ said: "Anna" }]);
  });

  it("counts a segment that does not open, and leaves it as it is", async () => {
    const { dir, log } = await filled();
    damageSealedFile(dir, "traces-0000000001.enc");
    const bytes = readFileSync(join(dir, "traces-0000000001.enc"));
    const done = await wordsOf(log).drop(holding("Marten"));
    expect(done.unopened).toBe(1);
    expect(readFileSync(join(dir, "traces-0000000001.enc")).equals(bytes)).toBe(true);
  });
});

describe("the newest exchange of the archive", () => {
  it("is the one found, whatever is kept meanwhile and however often it is taken out", async () => {
    const { dir, enc } = await sealedFolder();
    const embedder = {
      embed: (texts: string[]) => Promise.resolve(texts.map(() => Float32Array.from([1, 0]))),
    };
    const archive = new ConversationArchive(
      join(dir, "conversations.jsonl"),
      embedder as unknown as Embedder,
      undefined,
      undefined,
      { encryptedStore: enc },
    );
    await archive.load();
    const add = (said: string): Promise<unknown> =>
      archive.add({ at: new Date().toISOString(), said, reply: "Noted.", outside: false });
    await add("one");
    await add("two");
    const newest = archive.newest();
    await add("three");
    expect(await newest?.remove()).toMatchObject({ said: "two" });
    expect(await newest?.remove()).toMatchObject({ said: "two" });
    expect(archive.latest(9).map(({ said }) => said)).toEqual(["one", "three"]);
  });
});

describe("what she is about to tell", () => {
  const IDLE: AttentionSignals = {
    gameActive: false,
    voiceActive: false,
    screenLocked: false,
    idleSeconds: 0,
    phoneOnLan: false,
  };

  function rig(signals: AttentionSignals) {
    const arbiter = new AttentionArbiter();
    const told: string[] = [];
    let free = (): void => undefined;
    const whenFree = new Promise<void>((resolve) => (free = resolve));
    const initiative = new Initiative({
      deliver: (text) => void told.push(text),
      whenFree: () => whenFree,
      doNotDisturb: () => false,
      inGame: () => null,
      calibratedThresholds: () => ({ tauSpeak: 0.5 }),
    } satisfies InitiativeDeps);
    initiative.attachAttentionArbiter(arbiter, () => signals);
    const raise = (text: string): void => {
      initiative.raise({ kind: "reminder", requested: true, key: text, text });
    };
    return { arbiter, initiative, told, raise, free: () => free() };
  }
  const holds = (word: string) => (words: KeptWords) => words.some((text) => text?.includes(word));

  it("is not told once it is erased, and the rest that waited with it is", async () => {
    const { initiative, told, raise, free } = rig(IDLE);
    raise("Call Marten");
    raise("Call Anna");
    await Promise.resolve();
    // A preview names what is only waiting for its turn as well.
    expect(initiative.findHeld(holds("Marten"))).toEqual(["Call Marten"]);
    expect(initiative.dropHeld(holds("Marten"))).toBe(1);
    expect(initiative.findHeld(holds("Marten"))).toEqual([]);
    free();
    await vi.waitFor(() => expect(told.join()).toContain("Call Anna"));
    expect(told.join()).not.toContain("Marten");
    expect(initiative.dropHeld(holds("Marten"))).toBe(0);
    // What he was told is held no longer.
    await vi.waitFor(() => expect(initiative.findHeld(holds("Anna"))).toEqual([]));
  });

  it("goes for the title of a window it was seen in, too", () => {
    const { arbiter, initiative } = rig({ ...IDLE, inMeeting: true });
    const seenOnScreen = [{ source: "front_window" as const, title: "Letter to Marten" }];
    initiative.raise({
      kind: "alert",
      requested: false,
      key: "1",
      text: "It is due",
      seenOnScreen,
    });
    expect(initiative.findHeld(holds("Marten"))).toEqual(["It is due"]);
    expect(initiative.dropHeld(holds("Marten"))).toBe(1);
    expect(arbiter.queuedCount).toBe(0);
  });

  it("leaves the digest without the item, and the others in it", () => {
    const { arbiter, initiative } = rig({ ...IDLE, inMeeting: true });
    for (const name of ["Marten", "Anna"]) {
      initiative.raise({ kind: "alert", requested: false, key: name, text: `${name} wrote` });
    }
    expect(arbiter.queuedCount).toBe(2);
    expect(initiative.findHeld(holds("Marten"))).toEqual(["Marten wrote"]);
    expect(initiative.dropHeld(holds("Marten"))).toBe(1);
    expect(arbiter.queuedDigest().map(({ text }) => text)).toEqual(["Anna wrote"]);
    expect(JSON.stringify(initiative.heldState())).not.toContain("Marten");
    // Never told, so it may be raised again.
    initiative.raise({ kind: "alert", requested: false, key: "Marten", text: "Marten wrote" });
    expect(arbiter.queuedCount).toBe(2);
  });
});

describe("what he is told", () => {
  it("names what was left alone on purpose, and why", () => {
    expect(describeKeptPlaces([])).toBeNull();
    expect(describeKeptPlaces(["rules", "no such place"])).toBe(
      "Left alone on purpose, though they mention it: the rules you gave her (she keeps to them until you take them back).",
    );
  });

  it("counts by place, and names the places something was taken from", () => {
    expect(describeWordPlaceCounts({ reminders: 2, timers: 0, agenda: 1 })).toEqual([
      "2 in reminders",
      "1 in the agenda",
    ]);
    expect(
      summarizeExecutedErasureSurfaces({
        wordPlaces: { places: [{ place: "reminders", purgedCount: 2 }], kept: [] },
      }).executedSurfaces,
    ).toEqual(["reminders"]);
  });

  it("says what helps against a damaged copy of what talk does not fill", () => {
    const copies = (place: string) =>
      describeUncheckedCopies({
        wordPlaces: { places: [{ place, purgedCount: 0, uncheckedCopies: 1 }], kept: [] },
      });
    expect(copies("reminders")).toContain('names hold ".unopened-"');
    expect(copies("unfinishedMatters")).toContain('"Forget all past conversations" deletes it.');
  });
});
