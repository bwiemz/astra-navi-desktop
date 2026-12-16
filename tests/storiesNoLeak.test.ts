/**
 * C1 shared stories, Task 9: a saved story's words never reach her words, her history, the phone,
 * the vouching of addresses or the scrapbook file (A4, A7, G45 (4), G46 (5)).
 *
 * The chain is the real one up to her window. A `BuildWatchSupervisor` over a real `StoriesStore`
 * raises its tells to a real `Brain`'s `announce`, as the runtime's Initiative delivers a single
 * tell: its text and its items, unchanged (initiative.ts:1554-1567, runtime.ts:4138). The
 * Initiative itself is left out: its 20 s gap between tells (MIN_GAP_MS) runs on performance.now.
 * The calls the window and settings make are `createStoriesCalls` (R2). Her engine is a stand-in
 * that keeps the conversation as node-llama-cpp's session does, his prompt and then her reply (as
 * in tests/noticesBrain.test.ts).
 *
 * The callback line is drawn only by the renderer, which asks main `stories.line(id)`: it never
 * passes through the brain, a tell's text or her history. So these pins pass by construction, and
 * each names the production change that would make it fail.
 *
 * Address vouching (A7, G46 (5)). Each call site, and why no story field can reach it:
 *  1. src/core/brain.ts:3586-3591: his own words in a turn (`ownerWordsOf`, or `queuedWordsOf` for
 *     a queued job) are learned with `learnAddress`. A tell is an event (`announce`), whose text
 *     is not, and the line is in no turn's text: only the renderer draws it.
 *  2. src/core/brain.ts:3509-3514: the same words kept in `ownerWordsThisConversation`, which
 *     `ToolHost.ownerWords` (brain.ts:7466) hands to remember's provenance (agentTools.ts:1756).
 *     It is filled from site 1's words, so a story reaches it no more than site 1.
 *  3. src/core/brain.ts:7285, from src/core/agentTools.ts:1541: a web search's result addresses.
 *     It takes only the addresses a search answers, never a text she was given.
 *  4. src/core/brain.ts:7143: `isKnownAddress`, over the set 1 and 3 fill. The permission rules
 *     consult it for read_web_page (permissions.ts:2339), open (permissions.ts:2368) and a watch
 *     on an address (permissions.ts:2150). It holds only what sites 1 and 3 put in it.
 *  5. src/core/research.ts:292-297: a research job's own set, filled by its own searches
 *     (research.ts:323) and with the links of the pages it read (research.ts:349). Both are what
 *     the web answers for her query, and her query cannot carry the fix: nothing she is given,
 *     her instructions included, holds it.
 *  6. src/core/workflowRunner.ts:5311-5354: a saved task's run keeps its own set, filled only by
 *     its searches' result addresses (agentTools.ts:1541, as site 3), and else asks the policy,
 *     which is site 4. Its searches are a saved task's own, and no story is in a saved task.
 *  7. src/core/workflowRunner.ts:950-953: `mergePolicyContext` joins a step's policy to the base
 *     one, an address known only when both know it. It holds no set and takes no text.
 * Site 2 is asserted through `ownerWords()`, and sites 1 and 4 through `isKnownAddress`, once the
 * save, the callback tell and the line are done. Then she asks to read both addresses, and
 * read_web_page puts each to him as not his (site 4's rule), while the address he typed is read
 * unasked. Site 3 is not exercised, as the stand-in `web.search` answers [] (line 248): it takes
 * only search results. Sites 5-7 are not in this chain; for site 5 the test asserts the fix is in
 * nothing she is given. No stories module imports a vouching module.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolHost, WebAccess } from "../src/core/agentTools.ts";
import { Brain } from "../src/core/brain.ts";
import { BuildWatchSupervisor } from "../src/core/buildWatchSupervisor.ts";
import { CommitmentLedger, type CommitmentSubject } from "../src/core/commitments.ts";
import { ConfigStore } from "../src/core/config.ts";
import { DAILY_RITUALS_SEALED_FILE, DailyRitualsManager } from "../src/core/dailyRituals.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import type { ShipEvent } from "../src/core/initiative.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { toStationEvent } from "../src/core/reach.ts";
import { errorSignature } from "../src/core/stories.ts";
import { STORIES_SEALED_FILE, StoriesStore, type StoryDraft } from "../src/core/storiesStore.ts";
import { StoryOffers, type Stories } from "../src/core/storyOffers.ts";
import { parseUnrealBuildLog, type UnrealWatchedBuildEvent } from "../src/core/unrealBuildWatch.ts";
import { createStoriesCalls, type StoriesCalls } from "../src/daemon/handlers/storiesHandlers.ts";
import type { BrainEvent, DetailItem, PermissionRequest } from "../src/shared/ipc.ts";

const roots: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await Promise.all(
    roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10 })),
  );
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-stories-no-leak-"));
  roots.push(dir);
  return dir;
}

const T0 = Date.parse("2026-12-11T09:00:00Z");
const MINUTE = 60_000;
/** Marker words in his goal and fix, so "none of the words" is a plain substring check. */
const GOAL = "get ZEPHYR-GOAL-5520 building again";
const FIX_WORDS = "ZEPHYR-FIX-7731";
const FIX = `${FIX_WORDS}: declared Bar in Foo.h`;
/** The fixed opening of every callback line (storyLine, stories.ts). */
const LINE_HEAD = "You've hit this before";
/** The error the tell quotes: she told him about it, so it may be in her history. */
const ERROR_WORDS = "use of undeclared identifier 'Bar'";
const ITEM_URL = "https://item.example/bar-4410";
const FIX_URL = "https://fix.example/zephyr-7731";
const TYPED_URL = "https://typed.example/control";
const DESK = "[[worried]] Captain, there is news about the Orbit build.";

/** Every string in `value`, however deep. */
function textsIn(value: unknown, seen = new WeakSet<object>()): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null || seen.has(value)) return [];
  seen.add(value);
  return Object.values(value).flatMap((inner) => textsIn(inner, seen));
}

interface Prompted {
  text: string;
  functions: Record<string, { handler(input: unknown): Promise<string> }>;
  say(words: string): void;
}

interface Chain {
  store: StoriesStore;
  calls: StoriesCalls;
  /** What her engine holds of the conversation, as `getHistory()` answers it. */
  history(): ChatHistoryItem[];
  /**
   * The words of every argument of every call on her engine and on the session it opens: her
   * instructions (the session's first argument, brain.ts:4259), each prompt with its options,
   * the history she is set, and the rest.
   */
  given(): string;
  events: BrainEvent[];
  asked: PermissionRequest[];
  read: string[];
  hosts: ToolHost[];
  script: { reply(prompt: Prompted): Promise<void> | void };
  /** A build of the watched project logged at `atMs`, its tell (if any) told and answered. */
  build(outcome: "failed" | "passed", atMs: number): Promise<ShipEvent | undefined>;
  /** His message, answered. */
  say(text: string): Promise<void>;
  /** Waits until her last reply is saved to `historyFile` (Brain.hold's contract). */
  saved(): Promise<string>;
}

function editorLog(
  stamp: string,
  outcome: "failed" | "passed",
  projectDir: string,
  errorTail: string,
): string {
  const prefix = (s: string): string => `[2026.12.11-${s}:000][  0]LogLiveCoding: Display: `;
  const error = `${projectDir}/Source/Orbit/Foo.cpp:12:5: error: ${ERROR_WORDS}${errorTail}`;
  return [
    `${prefix(stamp)}Starting Live Coding compile.`,
    ...(outcome === "failed"
      ? [`${prefix(stamp)}${error}`, `${prefix(stamp)}Live coding failed`]
      : [`${prefix(stamp)}Live coding succeeded`]),
  ].join("\n");
}

async function chain(options: { errorTail?: string } = {}): Promise<Chain> {
  const root = await tempRoot();
  const dataDir = join(root, "data");
  const projectDir = join(root, "Unreal Projects", "Orbit");
  const logsDir = join(projectDir, "Saved", "Logs");
  await mkdir(dataDir, { recursive: true });
  await mkdir(logsDir, { recursive: true });
  await mkdir(join(projectDir, ".git"), { recursive: true });
  await writeFile(join(projectDir, "Orbit.uproject"), "{}\n");
  await writeFile(join(projectDir, ".git", "HEAD"), "ref: refs/heads/main\n");
  const subject: CommitmentSubject = {
    projectName: "Orbit",
    projectPath: join(projectDir, "Orbit.uproject"),
    projectDir,
    logsDir,
  };

  // The stories, as the runtime makes them (runtime.ts:2768), sealed with a raw key.
  const encryptedStore = new EncryptedStore({ dataDir, key: randomBytes(32) });
  const store = new StoriesStore(join(dataDir, "stories.json"), {
    encryptedStore,
    exclusionPolicy: new ExclusionPolicy({ home: root }),
  });
  await store.load();
  const stories: Stories = { store, offers: new StoryOffers() };
  const calls = createStoriesCalls(() => stories);

  // Her brain, on an engine that keeps the conversation as the real one does.
  let history: ChatHistoryItem[] = [];
  const given: unknown[] = [];
  const script: Chain["script"] = { reply: (prompt) => prompt.say(DESK) };
  const session = {
    prompt: async (
      text: string,
      opts: { functions: Prompted["functions"]; onTextChunk(chunk: string): void },
    ): Promise<string> => {
      given.push(text, opts);
      history.push({ type: "user", text });
      let said = "";
      await script.reply({
        text,
        functions: opts.functions,
        say: (words) => {
          said += words;
          opts.onTextChunk(words);
        },
      });
      history.push({ type: "model", response: [said] });
      return said;
    },
    decide: (...args: unknown[]) => {
      given.push(args);
      return Promise.resolve({ claimed: { value: 0 } });
    },
  };
  const engine = new Proxy(
    {
      getHistory: () => history,
      setHistory: (items: ChatHistoryItem[]) => {
        history = items;
      },
      session: () => Promise.resolve(session),
      meter: () => null,
      brainInfo: () =>
        Promise.resolve({ label: "Test brain", fileName: null, onDisk: true, loaded: true }),
    } as Record<string, unknown>,
    {
      // Every call is kept with its arguments, a method the stand-in lacks doing nothing else.
      get: (target, key: string) => {
        if (key === "then") return undefined;
        const found = target[key];
        return (...args: unknown[]): unknown => {
          given.push(args);
          return typeof found === "function"
            ? (found as (...a: unknown[]) => unknown)(...args)
            : undefined;
        };
      },
    },
  );
  const environment: EnvironmentFacts = {
    userName: "tester",
    home: root,
    workspace: join(root, "workspace"),
    osName: "Linux",
    desktop: "KDE Plasma",
    commands: new Set(),
  };
  const read: string[] = [];
  const web: WebAccess = {
    search: () => Promise.resolve([]),
    read: (url) => {
      read.push(url);
      return Promise.resolve({ url, text: "A page.", shortened: false });
    },
  };
  const events: BrainEvent[] = [];
  const asked: PermissionRequest[] = [];
  const hosts: ToolHost[] = [];
  const config = new ConfigStore(join(dataDir, "config.json"));
  await config.load();
  const historyFile = join(dataDir, "conversation.json");
  const brain: Brain = new Brain({
    config,
    memory: new MemoryStore(join(dataDir, "memory.json")),
    environment,
    engine: engine as unknown as LocalEngine,
    historyFile,
    web,
    emit: (event) => {
      events.push(event);
      if (event.type !== "permission") return;
      // He says no to each question, so a read that asks is a read that does not happen.
      asked.push(event.request);
      brain.answerPermission(event.request.id, "deny");
    },
    lab: {
      tools: (functions, host) => {
        hosts.push(host);
        return functions;
      },
    },
  });

  // The build watch, its stories asked at each tell, and each tell it raises told to her as the
  // runtime's Initiative tells one (runtime.ts:4138).
  const time = { now: T0 };
  const raised: ShipEvent[] = [];
  let onBuild: (event: UnrealWatchedBuildEvent) => void = () => undefined;
  const sup = new BuildWatchSupervisor({
    ledger: new CommitmentLedger({
      file: join(dataDir, "commitments.json"),
      now: () => new Date(time.now),
    }),
    raise: (event) => {
      raised.push(event);
      brain.announce(event.text, {
        outsideText: event.outsideText === true,
        ...(event.detail ? { detail: event.detail } : {}),
      });
      return true;
    },
    holdInDigest: () => undefined,
    noteBuildResult: () => undefined,
    moment: () => "free",
    inbox: {
      upsertTask: async () => ({}),
      setNextDecision: async () => ({}),
      clearTaskDecision: async () => true,
    },
    publishInbox: () => undefined,
    ubtLogPaths: () => [join(root, "ubt", "Log.txt")],
    watchEditorLogs: async (_projectPath, cb) => {
      onBuild = cb;
      return { stop: () => undefined, checkNow: async () => [] };
    },
    stories: () => stories,
    now: () => time.now,
    graceMs: 50,
    tickMs: 60_000,
    pollIntervalMs: 60_000,
  });
  cleanups.push(async () => {
    await sup.stop();
    await brain.dispose();
    await store.flush();
  });
  await sup.start();
  const started = await sup.watch({ subject });
  if (!started.ok) throw new Error(started.message);

  const errorTail = options.errorTail ?? "";
  return {
    store,
    calls,
    history: () => history,
    given: () => textsIn(given).join("\n"),
    events,
    asked,
    read,
    hosts,
    script,
    async build(outcome, atMs) {
      const before = raised.length;
      const stamp = new Date(atMs).toISOString().slice(11, 19).replaceAll(":", ".");
      const text = editorLog(stamp, outcome, projectDir, errorTail);
      const logFile = join(logsDir, `Orbit-${atMs}.log`);
      await writeFile(logFile, text);
      await utimes(logFile, new Date(atMs), new Date(atMs));
      onBuild({
        project: { ...subject, source: "explicit" },
        logFile,
        parseResult: parseUnrealBuildLog(text, { projectDir }),
      });
      time.now = atMs + 1_000;
      await sup.tick();
      await sup.tick();
      // A tell's turn starts as it is announced: once she is idle, it is answered.
      await brain.whenIdle();
      return raised[before];
    },
    async say(text) {
      expect(brain.send(text)).toBe(true);
      await brain.whenIdle();
    },
    async saved() {
      await brain.hold();
      brain.release();
      return readFile(historyFile, "utf8");
    },
  };
}

function itemsOf(event: ShipEvent | undefined): DetailItem[] {
  return event?.detail ?? [];
}

const details = (events: readonly BrainEvent[]): Extract<BrainEvent, { type: "detail" }>[] =>
  events.filter(
    (event): event is Extract<BrainEvent, { type: "detail" }> => event.type === "detail",
  );

/**
 * A failure told, its pass with the offer, the story saved through the window's call with his
 * goal and fix, and the same failure again: its card names the story. Answers the story and the
 * line the renderer would draw for it.
 */
async function toldWithStory(
  c: Chain,
  his: { goal: string; fix: string } = { goal: GOAL, fix: FIX },
): Promise<{ id: string; line: string; callback: ShipEvent }> {
  const failure = await c.build("failed", T0 + 10_000);
  expect(itemsOf(failure)).toHaveLength(1);
  const green = await c.build("passed", T0 + 20_000);
  const offerId = itemsOf(green)[0]?.offerId ?? "";
  expect(offerId).not.toBe("");
  const saved = await c.calls.save({ offerId, ...his });
  if (!saved.ok) throw new Error(`the story was not saved: ${saved.reason}`);
  const callback = await c.build("failed", T0 + 40 * MINUTE);
  // The control: the callback is on the card, and on the card the window gets.
  expect(itemsOf(callback)[0]?.storyId).toBe(saved.id);
  expect(details(c.events).at(-1)?.items[0]?.storyId).toBe(saved.id);
  await vi.waitFor(() => expect(c.store.get(saved.id)?.callbacks).toHaveLength(1));
  const line = c.calls.line({ id: saved.id })?.text ?? "";
  expect(line).toContain(LINE_HEAD);
  expect(line).toContain(his.fix);
  return { id: saved.id, line, callback: callback as ShipEvent };
}

/**
 * The control for `given()`: her instructions are in it. The rig's desktop is named only there
 * ("System: Linux, KDE Plasma"), so a capture that missed the session's opening arguments fails.
 */
function expectInstructionsGiven(c: Chain): void {
  expect(c.given()).toContain("KDE Plasma");
}

/** None of the story's words, nor its id, in `text`. */
function expectNoStory(text: string, story: { id: string; line: string }, where: string): void {
  for (const words of [FIX_WORDS, "ZEPHYR-GOAL-5520", LINE_HEAD, story.line, story.id]) {
    expect(text.includes(words), `${where} holds "${words}"`).toBe(false);
  }
}

describe("a story's words never reach her words or her history (A4)", () => {
  // Fails if the supervisor put storyLine() into the tell's text (buildWatchSupervisor.ts:1315,
  // `text: tell.text`): the line and his fix would reach her prompt, her history and its file.
  it("getHistory() and the saved history file hold none of the line's or fix's words", async () => {
    const c = await chain();
    const story = await toldWithStory(c);
    await c.say("What does it mean?");
    const file = await c.saved();

    // The controls: the conversation is kept and saved, the tells' words in it.
    const kept = textsIn(c.history()).join("\n");
    expect(kept).toContain(ERROR_WORDS);
    expect(kept).toContain("What does it mean?");
    expect(file).toContain(ERROR_WORDS);
    expect(file).toContain("there is news about the Orbit build");

    expectNoStory(kept, story, "getHistory()");
    expectNoStory(file, story, "the saved history file");
    // Parsed too, so a line written with escaped quotes is still seen.
    expectNoStory(textsIn(JSON.parse(file)).join("\n"), story, "the saved history");
    expectInstructionsGiven(c);
    expectNoStory(c.given(), story, "what her model was given");
  });

  // The supervisor is the honest seam here, not the store's `match` alone: it is what attaches
  // `storyId` to a tell (buildWatchSupervisor.ts storyCard), so an id it carried past the delete
  // would be on this tell. Fails if it did (an id kept and reused when `match` answers null), if
  // StoriesStore.delete kept the record (its line would still answer), and, for the history, on
  // the change the test above names.
  it("after delete, the next matching tell has none and history still has none", async () => {
    const c = await chain();
    const story = await toldWithStory(c);
    expect(await c.calls.delete({ id: story.id })).toEqual({ deleted: true });
    expect(c.calls.line({ id: story.id })).toBeNull();

    await c.build("passed", T0 + 41 * MINUTE);
    const before = details(c.events).length;
    const again = await c.build("failed", T0 + 80 * MINUTE);
    // The same error the callback tell carried, now with no story on it.
    expect(itemsOf(again)).toHaveLength(1);
    expect(itemsOf(again)[0]?.text).toBe(itemsOf(story.callback)[0]?.text);
    expect(itemsOf(again)[0]).not.toHaveProperty("storyId");
    const after = details(c.events).slice(before);
    expect(after).toHaveLength(1);
    expect(after[0]?.items[0]).not.toHaveProperty("storyId");

    await c.say("Is it the same one?");
    const file = await c.saved();
    expect(file).toContain("Is it the same one?");
    expectNoStory(textsIn(c.history()).join("\n"), story, "getHistory()");
    expectNoStory(file, story, "the saved history file");
    expectInstructionsGiven(c);
    expectNoStory(c.given(), story, "what her model was given");
  });
});

describe("a story's card stays on the PC", () => {
  // Fails if toStationEvent passed the detail event on (reach.ts:724-725, `case "detail": return
  // null`): the phone would get the card's storyId and offerId.
  it("toStationEvent gives the phone nothing for the card", async () => {
    const c = await chain();
    const story = await toldWithStory(c);
    await c.say("What does it mean?");

    const cards = details(c.events);
    const offerId = cards.flatMap((card) => card.items).find((item) => item.offerId)?.offerId;
    expect(offerId).toEqual(expect.any(String));
    expect(cards.some((card) => card.items.some((item) => item.storyId === story.id))).toBe(true);
    for (const card of cards) expect(toStationEvent(card)).toBeNull();

    const station = c.events.map(toStationEvent).filter((event) => event !== null);
    const shown = textsIn(station).join("\n");
    // The control: her words do reach the phone.
    expect(shown).toContain("there is news about the Orbit build");
    expectNoStory(shown, story, "the phone");
    expect(shown).not.toContain(offerId);
  });
});

describe("a story vouches for no address (A7, G46 (5))", () => {
  // Fails if an event's text were taken as his words (brain.ts:3586, `!message.event`): the item's
  // address, which the failure tell quotes, would be learned and read unasked. The fix's address
  // reaches nothing she is given: it would take that change and the one the first test names
  // (the line in the tell's text) to be learned.
  it("a URL in an item and in fix is never vouched", async () => {
    const c = await chain({ errorTail: ` (see ${ITEM_URL})` });
    const known = (url: string): boolean => c.hosts[0]?.policy().isKnownAddress?.(url) ?? false;
    const his = (): string => (c.hosts.at(-1)?.ownerWords?.() ?? []).join("\n");
    const expectUnvouched = (when: string): void => {
      for (const url of [ITEM_URL, FIX_URL]) {
        expect(known(url), `${url} known ${when}`).toBe(false);
        expect(his(), `his words hold ${url} ${when}`).not.toContain(url);
      }
      expect(his()).not.toContain(FIX_WORDS);
    };

    const story = await toldWithStory(c, { goal: GOAL, fix: `${FIX} per ${FIX_URL}` });
    // The controls: the address is in the item, in the fix as saved, and in the line.
    expect(itemsOf(story.callback)[0]?.text).toContain(ITEM_URL);
    expect(c.store.get(story.id)?.fix).toContain(FIX_URL);
    expect(story.line).toContain(FIX_URL);
    expect(c.hosts.length).toBeGreaterThan(0);
    // Nothing in this run forgets a known address or his words, so this one look covers the
    // save, the callback tell and the line alike.
    expectUnvouched("after the save, the callback tell and the line");
    // Site 5: no query of hers can carry the fix, as nothing she has been given holds it, her
    // instructions included.
    expectInstructionsGiven(c);
    expect(c.given()).not.toContain(FIX_URL);
    expect(c.given()).not.toContain(FIX_WORDS);

    c.script.reply = async (prompt) => {
      const readPage = prompt.functions[TOOLS.readWebPage];
      if (!readPage) return prompt.say(DESK);
      for (const url of [TYPED_URL, ITEM_URL, FIX_URL]) await readPage.handler({ url });
      prompt.say("[[thinking]] I looked, Captain.");
    };
    await c.say(`Read ${TYPED_URL} and tell me what to do about that error.`);

    // Only the address he typed is his: it is read unasked, and each of the story's is put to
    // him as an address that did not come from him, and (he says no) never read.
    expect(c.read).toEqual([TYPED_URL]);
    const about = (url: string): PermissionRequest[] =>
      c.asked.filter((request) => `${request.title}\n${request.detail}`.includes(url));
    expect(about(TYPED_URL)).toEqual([]);
    for (const url of [ITEM_URL, FIX_URL]) {
      expect(about(url), url).toHaveLength(1);
      expect(JSON.stringify(about(url)[0])).toContain("did not come from you");
    }
    // The controls of both looks: his address is known, and his words are kept.
    expect(known(TYPED_URL)).toBe(true);
    expect(his()).toContain("tell me what to do about that error");
    expectUnvouched("after his turn");

    // And the stories code calls no vouching site itself.
    for (const file of [
      "src/core/stories.ts",
      "src/core/storiesStore.ts",
      "src/core/storyOffers.ts",
      "src/daemon/handlers/storiesHandlers.ts",
      "src/main/storiesIpc.ts",
      "src/main/settingsHandlers/storiesIpc.ts",
    ]) {
      const source = readFileSync(join(import.meta.dirname, "..", file), "utf8");
      expect(source, file).not.toMatch(/from "[^"]*\/(?:brain|agentTools|research)\.ts"/);
    }
  });
});

describe("stories keep out of the scrapbook file (A4, D-1)", () => {
  // Fails if the stories were written into the scrapbook's sealed file, as G45's rejected design
  // would (for instance STORIES_SEALED_FILE = "daily-rituals.enc" in storiesStore.ts).
  it("daily-rituals.enc is untouched by save, edit and delete", async () => {
    const root = await tempRoot();
    const dataDir = join(root, "data");
    const projectDir = join(root, "Unreal Projects", "Orbit");
    await mkdir(dataDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    // Both in one data folder, as the runtime keeps them (runtime.ts:2745, :2768).
    const encryptedStore = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const rituals = new DailyRitualsManager(join(dataDir, "daily-rituals.json"), {
      encryptedStore,
    });
    await rituals.load();
    expect(await rituals.addMilestone({ title: "First flight", summary: "We flew." })).not.toBe(
      null,
    );
    const store = new StoriesStore(join(dataDir, "stories.json"), {
      encryptedStore,
      exclusionPolicy: new ExclusionPolicy({ home: root }),
    });
    await store.load();
    const offers = new StoryOffers();
    const calls = createStoriesCalls(() => ({ store, offers }));
    cleanups.push(() => store.flush());

    const bytes = (name: string): Promise<string> =>
      readFile(join(dataDir, name)).then((data) => createHash("sha256").update(data).digest("hex"));
    const scrapbook = await bytes(DAILY_RITUALS_SEALED_FILE);

    const item = { file: "Foo.cpp", line: 12, column: 5, text: ERROR_WORDS };
    const draft: StoryDraft = {
      goal: "the Orbit Editor build",
      items: [item],
      redForMs: 5 * MINUTE,
      failedRuns: 2,
      steps: [
        { at: "2026-12-15T11:00:00.000Z", outcome: "failed", branch: "main" },
        { at: "2026-12-15T11:05:00.000Z", outcome: "passed", branch: "main" },
      ],
      evidence: {
        project: "Orbit",
        target: "Editor",
        branch: "main",
        run: "run-1",
        passedAt: "2026-12-15T11:05:00.000Z",
      },
      match: { root: projectDir, target: "Editor", signatures: [errorSignature(item) ?? ""] },
    };
    const saved = await calls.save({ offerId: offers.create(draft), goal: GOAL, fix: FIX });
    if (!saved.ok) throw new Error(`the story was not saved: ${saved.reason}`);
    await store.flush();
    const first = await bytes(STORIES_SEALED_FILE);
    expect(await bytes(DAILY_RITUALS_SEALED_FILE)).toBe(scrapbook);

    expect(await calls.update({ id: saved.id, goal: "get it green", fix: "rebuilt it" })).toEqual({
      ok: true,
    });
    expect(await calls.callbacks({ id: saved.id, off: true })).toEqual({ ok: true });
    await store.flush();
    // The control: the edits were written, beside the scrapbook's file.
    expect(await bytes(STORIES_SEALED_FILE)).not.toBe(first);
    expect(await bytes(DAILY_RITUALS_SEALED_FILE)).toBe(scrapbook);

    expect(await calls.delete({ id: saved.id })).toEqual({ deleted: true });
    await store.flush();
    expect(calls.list().stories).toEqual([]);
    expect(await bytes(DAILY_RITUALS_SEALED_FILE)).toBe(scrapbook);
  });
});
