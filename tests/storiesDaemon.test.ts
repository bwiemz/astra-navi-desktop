import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { CommitmentSubject } from "../src/core/commitments.ts";
import { EncryptedStore, KeyUnavailableError } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { quarantineLockedDataDir } from "../src/core/keyRecovery.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { errorSignature, whenWords } from "../src/core/stories.ts";
import {
  MAX_STORIES,
  STORIES_FULL_REASON,
  STORIES_LOCKED_REASON,
  STORIES_SEALED_FILE,
  StoriesStore,
  type StoryDraft,
  type StoryRecord,
  type StoryView,
} from "../src/core/storiesStore.ts";
import {
  STORY_OFFER_ENDED,
  STORY_OFFER_TTL_MS,
  STORY_SAVE_FAILED,
  StoryOffers,
  type Stories,
} from "../src/core/storyOffers.ts";
import {
  createCompanionHandlers,
  type CompanionHandlerDeps,
} from "../src/daemon/handlers/companionHandlers.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import { boot, cleanUpRigs, makeRig, newDaemon, type Rig } from "./helpers/keysAndCopiesRig.ts";

/**
 * C1 shared stories, Task 5: the daemon's `stories.*` calls and every daemon wipe that must reach
 * `stories.enc`. Two rigs: a real `AstraDaemon` on a temporary folder (with a keyring kept in
 * memory), driven by `invokeRpc` as the other companion handler tests drive it; and the companion
 * handler map alone over a real `StoriesStore`, for what a running daemon can't be made to do (a
 * clock moved a day on, no daily rituals, a store that fails or can't be opened).
 */

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanUpRigs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const ITEM = {
  code: "C2065",
  file: "Foo.cpp",
  line: 12,
  column: 5,
  text: "'Bar': undeclared identifier",
};
const SIG = errorSignature(ITEM) ?? "";
const OTHER_ITEM = { ...ITEM, text: "'Qux': undeclared identifier" };
const OTHER_SIG = errorSignature(OTHER_ITEM) ?? "";
const PREFILL = "the Orbit Editor build";

function draftFor(root: string, over: Partial<StoryDraft> = {}): StoryDraft {
  return {
    goal: PREFILL,
    items: [{ ...ITEM }],
    redForMs: 5 * 60_000,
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
    match: { root, target: "Editor", signatures: [SIG] },
    ...over,
  };
}

// ---------- The companion handler map alone ----------

type Rpc = (name: string, params?: Record<string, unknown>) => Promise<unknown>;

/** The two daily-rituals calls the wipes make. */
interface Rituals {
  forgetScrapbookSince: Mock<(sinceMs: number) => Promise<number>>;
  clearScrapbook: Mock<() => Promise<void>>;
}

function rituals(fail = false): Rituals {
  return {
    forgetScrapbookSince: vi.fn<(sinceMs: number) => Promise<number>>(() =>
      fail ? Promise.reject(new Error("scrapbook")) : Promise.resolve(0),
    ),
    clearScrapbook: vi.fn<() => Promise<void>>(() =>
      fail ? Promise.reject(new Error("scrapbook")) : Promise.resolve(),
    ),
  };
}

interface HandlerRig {
  dir: string;
  root: string;
  policy: ExclusionPolicy;
  clock: { ms: number };
  /** The sealed store `store` writes through. */
  enc: EncryptedStore;
  store: StoriesStore;
  offers: StoryOffers;
  /** What the handlers' `getStories` answers; null is a daemon with no stories. */
  held: { stories: Stories | null };
  rituals: Rituals | null;
  /** The start of the window the fake episodic graph says it forgot. */
  forgotSince: { iso: string };
  rpc: Rpc;
  /** A store over the same folder, opened with another key: it can't be read. */
  lockedStore: () => Promise<StoriesStore>;
}

const T0 = Date.parse("2026-12-15T12:00:00.000Z");

async function handlerRig(): Promise<HandlerRig> {
  const base = await mkdtemp(join(tmpdir(), "astra-stories-daemon-"));
  dirs.push(base);
  const dir = join(base, "data");
  const root = join(base, "Unreal Projects", "Orbit");
  await mkdir(dir, { recursive: true });
  await mkdir(root, { recursive: true });
  const clock = { ms: T0 };
  const policy = new ExclusionPolicy({ home: base });
  // A raw key: a passphrase would run scrypt for every seal.
  const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
  const open = async (encryptedStore: EncryptedStore): Promise<StoriesStore> => {
    const opened = new StoriesStore(join(dir, "stories.json"), {
      encryptedStore,
      exclusionPolicy: policy,
      now: () => new Date(clock.ms),
    });
    await opened.load();
    return opened;
  };
  const store = await open(enc);
  const offers = new StoryOffers({ now: () => clock.ms });
  const held: { stories: Stories | null } = { stories: { store, offers } };
  const forgotSince = { iso: new Date(T0 - 3_600_000).toISOString() };
  const rig: HandlerRig = {
    dir,
    root,
    policy,
    clock,
    enc,
    store,
    offers,
    held,
    rituals: rituals(),
    forgotSince,
    rpc: () => Promise.reject(new Error("not ready")),
    lockedStore: () => open(new EncryptedStore({ dataDir: dir, key: randomBytes(32) })),
  };
  const forgot = () => ({ deletedCount: 0, deletedIds: [], sinceIso: forgotSince.iso });
  // Only what the wipe and stories handlers read; the rest of the map is built but never called.
  const deps = {
    getEpisodicGraph: () => ({ forgetToday: forgot, forgetLastHour: forgot }),
    getOpenLoops: () => null,
    getDailyRituals: () => rig.rituals,
    getStories: () => held.stories,
  } as unknown as CompanionHandlerDeps;
  const handlers = createCompanionHandlers(deps).buildRpcHandlers();
  rig.rpc = (name, params = {}) => {
    const handler = handlers[name];
    if (!handler) return Promise.reject(new Error(`${name} is not registered`));
    return Promise.resolve(handler(params, { emitEvent: () => undefined }));
  };
  return rig;
}

async function addOk(store: StoriesStore, draft: StoryDraft): Promise<string> {
  const result = await store.add(draft, {});
  if (!result.ok) throw new Error(`add refused: ${result.reason}`);
  return result.id;
}

function mustGet(store: StoriesStore, id: string): StoryRecord {
  const record = store.get(id);
  if (!record) throw new Error(`no story ${id}`);
  return record;
}

function savedId(answer: unknown): string {
  const saved = answer as { ok?: boolean; id?: unknown; reason?: unknown };
  if (saved.ok !== true || typeof saved.id !== "string") {
    throw new Error(`not saved: ${JSON.stringify(answer)}`);
  }
  return saved.id;
}

// ---------- A real daemon ----------

function storiesOf(daemon: AstraDaemon): Stories {
  const stories = daemon.getStories();
  if (!stories) throw new Error("The daemon did not start its stories.");
  return stories;
}

function projectRoot(rig: Rig): string {
  return join(rig.root, "Unreal Projects", "Orbit");
}

/** Offers `draft` on the daemon's own offers and saves it through `stories.save`, as the card does. */
async function saveThroughDaemon(
  daemon: AstraDaemon,
  draft: StoryDraft,
  his: { goal?: string; fix?: string } = {},
): Promise<string> {
  const offerId = storiesOf(daemon).offers.create(draft);
  return savedId(await daemon.invokeRpc("stories.save", { offerId, ...his }));
}

async function listedIds(daemon: AstraDaemon): Promise<string[]> {
  const listed = (await daemon.invokeRpc("stories.list")) as {
    stories: { id: string }[];
    readable: boolean;
  };
  return listed.stories.map((story) => story.id).sort();
}

describe("stories calls in the daemon (C1 Task 5)", () => {
  it("save ignores items, steps, evidence and root sent by the caller (A6, D-4)", async () => {
    const rig = await makeRig("astra-stories-a6-");
    const daemon = await boot(rig);
    const { store, offers } = storiesOf(daemon);
    const root = projectRoot(rig);
    const draft = draftFor(root);
    const offerId = offers.create(draft);

    // An offer is not a story: nothing exists until stories.save (A6).
    expect(await daemon.invokeRpc("stories.list")).toEqual({ stories: [], readable: true });
    expect(await daemon.invokeRpc("stories.draft", { offerId })).toHaveProperty("draft");
    expect(await daemon.invokeRpc("stories.list")).toEqual({ stories: [], readable: true });

    const forged = join(rig.root, "forged-elsewhere");
    const answer = await daemon.invokeRpc("stories.save", {
      offerId,
      goal: "get the Orbit editor building",
      fix: "declared Bar in Foo.h",
      items: [{ code: "X999", file: "forged.cpp", text: "forged item" }],
      steps: [{ at: "2020-01-01T00:00:00.000Z", outcome: "passed", branch: "forged-branch" }],
      evidence: {
        project: "ForgedProject",
        target: "ForgedTarget",
        branch: "forged-branch",
        run: "forged-run",
        passedAt: "2020-01-01T00:00:00.000Z",
      },
      root: forged,
      match: { root: forged, target: "ForgedTarget", signatures: ["forged-signature"] },
      hard: { items: [], redForMs: 1, failedRuns: 99 },
      redForMs: 1,
      failedRuns: 99,
      callbacks: [{ at: "2020-01-01T00:00:00.000Z", watchId: "forged-watch", run: "forged-run" }],
      callbacksOff: true,
      provenance: { goal: "owner_direct", hard: "owner_direct" },
      id: "story-forged",
      savedAt: "2020-01-01T00:00:00.000Z",
    });
    const id = savedId(answer);
    expect(id).not.toBe("story-forged");

    const record = mustGet(store, id);
    expect(record).toMatchObject({
      goal: "get the Orbit editor building",
      fix: "declared Bar in Foo.h",
      hard: { items: draft.items, redForMs: draft.redForMs, failedRuns: draft.failedRuns },
      steps: draft.steps,
      evidence: draft.evidence,
      match: draft.match,
      callbacksOff: false,
      callbacks: [],
      provenance: { hard: "outside_tainted", steps: "passive_os_event" },
    });
    expect(record.savedAt).not.toBe("2020-01-01T00:00:00.000Z");
    expect(JSON.stringify(record)).not.toMatch(/forged|Forged|X999/);
    // Saved, the offer is taken: the same card can't save it twice.
    expect(offers.get(offerId)).toBeNull();
    expect(await daemon.invokeRpc("stories.save", { offerId })).toEqual({
      ok: false,
      reason: STORY_OFFER_ENDED,
    });
    expect(await listedIds(daemon)).toEqual([id]);
  });

  it("save after the draft expired answers ended", async () => {
    expect(STORY_OFFER_ENDED).toBe("This offer has ended.");
    const rig = await handlerRig();
    const offerId = rig.offers.create(draftFor(rig.root));

    // A moment before the day is out the card can still show and save it.
    rig.clock.ms += STORY_OFFER_TTL_MS - 1;
    expect(await rig.rpc("stories.draft", { offerId })).toHaveProperty("draft");

    rig.clock.ms += 1;
    expect(await rig.rpc("stories.draft", { offerId })).toEqual({ ended: true });
    expect(await rig.rpc("stories.save", { offerId, fix: "declared Bar" })).toEqual({
      ok: false,
      reason: STORY_OFFER_ENDED,
    });
    expect(rig.store.listForSettings()).toEqual([]);
  });

  it("the draft view leaves out the match key and adds the when-words (R25)", async () => {
    const rig = await handlerRig();
    const draft = draftFor(rig.root, {
      match: { root: rig.root, target: "Editor", signatures: [SIG, OTHER_SIG] },
    });
    const offerId = rig.offers.create(draft);

    const answer = await rig.rpc("stories.draft", { offerId });
    expect(answer).toStrictEqual({
      draft: {
        goal: draft.goal,
        items: draft.items,
        redForMs: draft.redForMs,
        failedRuns: draft.failedRuns,
        steps: draft.steps,
        evidence: draft.evidence,
        when: whenWords("Orbit", "Editor"),
      },
      readable: true,
    });
    const text = JSON.stringify(answer);
    expect(text).not.toContain(rig.root);
    expect(text).not.toContain(SIG);
    expect(text).not.toContain(OTHER_SIG);
    // Reading the draft takes nothing and saves nothing (A6).
    expect(rig.offers.get(offerId)).not.toBeNull();
    expect(rig.store.listForSettings()).toEqual([]);
  });

  it("the draft says whether the store can read now, so the card can say to unlock (R48)", async () => {
    const rig = await handlerRig();
    // A story on disk, so a store with another key has a sealed file it can't open.
    await addOk(rig.store, draftFor(rig.root));
    const offerId = rig.offers.create(draftFor(rig.root));
    expect(await rig.rpc("stories.draft", { offerId })).toMatchObject({
      draft: { goal: PREFILL },
      readable: true,
    });

    const locked = await rig.lockedStore();
    expect(locked.canRead()).toBe(false);
    rig.held.stories = { store: locked, offers: rig.offers };
    // Still shown, and the offer is kept: he can unlock and save it.
    expect(await rig.rpc("stories.draft", { offerId })).toMatchObject({
      draft: { goal: PREFILL },
      readable: false,
    });
    const { createStoriesCalls } = await import("../src/daemon/handlers/storiesHandlers.ts");
    expect(createStoriesCalls(() => rig.held.stories).draft({ offerId })).toMatchObject({
      readable: false,
    });
    expect(rig.offers.get(offerId)).not.toBeNull();
  });

  it("with no stories every call answers as locked or empty (R26)", async () => {
    const rig = await handlerRig();
    const id = await addOk(rig.store, draftFor(rig.root));
    const offerId = rig.offers.create(draftFor(rig.root));

    // With stories: list and line answer from the store.
    expect(await rig.rpc("stories.list")).toEqual({
      stories: rig.store.listForSettings(),
      readable: true,
    });
    expect(await rig.rpc("stories.line", { id })).toEqual({ text: rig.store.line(id) });
    expect(await rig.rpc("stories.line", { id: "story-unknown" })).toBeNull();

    rig.held.stories = null;
    expect(await rig.rpc("stories.draft", { offerId })).toEqual({ ended: true });
    expect(await rig.rpc("stories.save", { offerId, fix: "declared Bar" })).toEqual({
      ok: false,
      reason: STORIES_LOCKED_REASON,
    });
    expect(await rig.rpc("stories.update", { id, fix: "declared Bar" })).toEqual({ ok: false });
    expect(await rig.rpc("stories.callbacks", { id, off: true })).toEqual({ ok: false });
    expect(await rig.rpc("stories.delete", { id })).toEqual({ deleted: false });
    expect(await rig.rpc("stories.line", { id })).toBeNull();
    expect(await rig.rpc("stories.list")).toEqual({ stories: [], readable: false });

    // Desktop main's in-process path calls the same functions, with the same answers.
    const { createStoriesCalls } = await import("../src/daemon/handlers/storiesHandlers.ts");
    const calls = createStoriesCalls(() => null);
    expect(calls.draft({ offerId })).toEqual({ ended: true });
    expect(await calls.save({ offerId })).toEqual({ ok: false, reason: STORIES_LOCKED_REASON });
    expect(await calls.update({ id, fix: "x" })).toEqual({ ok: false });
    expect(await calls.callbacks({ id, off: true })).toEqual({ ok: false });
    expect(await calls.delete({ id })).toEqual({ deleted: false });
    expect(calls.line({ id })).toBeNull();
    expect(calls.list()).toEqual({ stories: [], readable: false });
    expect(await calls.forgetSince(0)).toBe(0);
    expect(await calls.clear()).toBe(false);

    // Nothing was touched while they were away.
    expect(rig.offers.get(offerId)).not.toBeNull();
    expect(mustGet(rig.store, id).fix).toBeNull();
  });

  it("save takes the offer only once it saved; full or locked leaves it for another try (R27)", async () => {
    const rig = await handlerRig();
    const firstId = await addOk(rig.store, draftFor(rig.root));
    for (let i = 1; i < MAX_STORIES; i += 1) await addOk(rig.store, draftFor(rig.root));
    const offerId = rig.offers.create(draftFor(rig.root));

    expect(await rig.rpc("stories.save", { offerId })).toEqual({
      ok: false,
      reason: STORIES_FULL_REASON,
    });
    expect(rig.offers.get(offerId)).not.toBeNull();
    expect(await rig.rpc("stories.delete", { id: firstId })).toEqual({ deleted: true });

    // Locked: the store's sealed file won't open with the key it has now.
    rig.held.stories = { store: await rig.lockedStore(), offers: rig.offers };
    expect(await rig.rpc("stories.save", { offerId })).toEqual({
      ok: false,
      reason: STORIES_LOCKED_REASON,
    });
    expect(rig.offers.get(offerId)).not.toBeNull();
    const kept = rig.store.listForSettings()[0]?.id ?? "";
    expect(rig.store.line(kept)).not.toBeNull();
    expect(await rig.rpc("stories.list")).toEqual({ stories: [], readable: false });
    expect(await rig.rpc("stories.line", { id: kept })).toBeNull();

    rig.held.stories = { store: rig.store, offers: rig.offers };
    // A goal or fix that is not text is as if it was not sent.
    const id = savedId(await rig.rpc("stories.save", { offerId, goal: 42, fix: ["Bar"] }));
    expect(mustGet(rig.store, id)).toMatchObject({
      goal: PREFILL,
      fix: null,
      provenance: { goal: "agent_inferred" },
    });
    expect(mustGet(rig.store, id).provenance).not.toHaveProperty("fix");
    expect(rig.offers.get(offerId)).toBeNull();
    expect(await rig.rpc("stories.save", { offerId })).toEqual({
      ok: false,
      reason: STORY_OFFER_ENDED,
    });
    expect(rig.store.listForSettings()).toHaveLength(MAX_STORIES);
  });

  it("a double press on Save keeps one story: the second gets the first's answer", async () => {
    const rig = await handlerRig();
    const offerId = rig.offers.create(draftFor(rig.root));
    const his = { offerId, fix: "declared Bar in Foo.h" };

    const [first, second] = await Promise.all([
      rig.rpc("stories.save", his),
      rig.rpc("stories.save", his),
    ]);
    expect(second).toEqual(first);
    expect(rig.store.listForSettings().map((story) => story.id)).toEqual([savedId(first)]);
    expect(await rig.rpc("stories.save", his)).toEqual({ ok: false, reason: STORY_OFFER_ENDED });
  });

  it("save refuses a project excluded since the offer, and the offer ends (R32)", async () => {
    const rig = await handlerRig();
    const offerId = rig.offers.create(draftFor(rig.root));
    rig.policy.addRule({ paths: [rig.root] });

    const his = { offerId, goal: "get Orbit building", fix: "declared Bar in Foo.h" };
    expect(await rig.rpc("stories.save", his)).toEqual({ ok: false, reason: STORY_OFFER_ENDED });
    expect(rig.offers.get(offerId)).toBeNull();
    expect(await rig.rpc("stories.save", his)).toEqual({ ok: false, reason: STORY_OFFER_ENDED });
    // No new memory of that project, not a hidden one: nothing is stored, even raw.
    expect(existsSync(join(rig.dir, STORIES_SEALED_FILE))).toBe(false);
    expect(
      rig.store.get(rig.store.match({ root: rig.root, target: "Editor", signature: SIG }) ?? ""),
    ).toBeNull();
  });

  it("a card opened after the project was excluded shows none of it, and the offer ends (R32)", async () => {
    const rig = await handlerRig();
    const offerId = rig.offers.create(draftFor(rig.root));
    expect(await rig.rpc("stories.draft", { offerId })).toHaveProperty("draft");
    rig.policy.addRule({ paths: [rig.root] });

    expect(await rig.rpc("stories.draft", { offerId })).toEqual({ ended: true });
    expect(rig.offers.get(offerId)).toBeNull();
    expect(await rig.rpc("stories.save", { offerId, fix: "declared Bar in Foo.h" })).toEqual({
      ok: false,
      reason: STORY_OFFER_ENDED,
    });
    expect(existsSync(join(rig.dir, STORIES_SEALED_FILE))).toBe(false);
  });

  it("a save that could not be written answers so, keeps the offer, and saves once on a retry (R33)", async () => {
    expect(STORY_SAVE_FAILED).toBe("It didn't save. Try again.");
    const rig = await handlerRig();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const offerId = rig.offers.create(draftFor(rig.root));
    const his = { offerId, goal: "get Orbit building", fix: "declared Bar in Foo.h" };

    vi.spyOn(rig.enc, "writeEncrypted").mockRejectedValueOnce(
      new Error("the disk is full: get Orbit building / declared Bar in Foo.h"),
    );
    expect(await rig.rpc("stories.save", his)).toEqual({ ok: false, reason: STORY_SAVE_FAILED });
    expect(rig.offers.get(offerId)).not.toBeNull();
    expect(rig.store.listForSettings()).toEqual([]);

    // Any other fault in a save is answered the same way, and the offer is kept.
    vi.spyOn(rig.store, "excludesProject").mockImplementationOnce(() => {
      throw new Error("policy fault: declared Bar in Foo.h");
    });
    expect(await rig.rpc("stories.save", his)).toEqual({ ok: false, reason: STORY_SAVE_FAILED });
    expect(rig.offers.get(offerId)).not.toBeNull();

    // The store has recovered: the retry saves exactly once.
    const id = savedId(await rig.rpc("stories.save", his));
    expect(rig.store.listForSettings().map((story) => story.id)).toEqual([id]);
    expect(mustGet(rig.store, id)).toMatchObject({ fix: "declared Bar in Foo.h" });
    expect(rig.offers.get(offerId)).toBeNull();

    // Warned, with none of the story's words: not his, not the draft's, not the error's.
    expect(warn).toHaveBeenCalled();
    const logged = inspect(warn.mock.calls, { depth: 8 });
    for (const words of [
      "Orbit building",
      "declared Bar",
      "Foo.h",
      "Foo.cpp",
      "undeclared",
      PREFILL,
    ]) {
      expect(logged, words).not.toContain(words);
    }
  });

  it("update and callbacks refuse what they can't read, and a non-string id is refused (R28)", async () => {
    const rig = await handlerRig();
    const id = await addOk(rig.store, draftFor(rig.root));
    const before = mustGet(rig.store, id);

    // Neither goal nor fix as text: refused, nothing changed.
    expect(await rig.rpc("stories.update", { id })).toEqual({ ok: false });
    expect(await rig.rpc("stories.update", { id, goal: 5, fix: null })).toEqual({ ok: false });
    expect(mustGet(rig.store, id)).toStrictEqual(before);

    expect(await rig.rpc("stories.update", { id, fix: "declared Bar", goal: 7 })).toEqual({
      ok: true,
    });
    expect(mustGet(rig.store, id)).toMatchObject({ fix: "declared Bar", goal: PREFILL });
    expect(await rig.rpc("stories.update", { id, goal: "get Orbit building" })).toEqual({
      ok: true,
    });
    expect(mustGet(rig.store, id)).toMatchObject({
      goal: "get Orbit building",
      fix: "declared Bar",
      provenance: { goal: "owner_direct", fix: "owner_direct" },
    });
    // An empty fix is text: it clears the fix.
    expect(await rig.rpc("stories.update", { id, fix: "" })).toEqual({ ok: true });
    expect(mustGet(rig.store, id).fix).toBeNull();

    for (const off of [undefined, "true", 1, null]) {
      expect(await rig.rpc("stories.callbacks", { id, off }), String(off)).toEqual({ ok: false });
    }
    expect(mustGet(rig.store, id).callbacksOff).toBe(false);
    expect(await rig.rpc("stories.callbacks", { id, off: true })).toEqual({ ok: true });
    expect(mustGet(rig.store, id).callbacksOff).toBe(true);
    expect(await rig.rpc("stories.line", { id })).toBeNull();
    expect(await rig.rpc("stories.callbacks", { id, off: false })).toEqual({ ok: true });
    expect(await rig.rpc("stories.line", { id })).toEqual({ text: rig.store.line(id) });

    // An id that is not text is "" and refused, even one that would print as the id.
    const offerId = rig.offers.create(draftFor(rig.root));
    const kept = mustGet(rig.store, id);
    for (const bad of [7, null, [id], { toString: () => id }]) {
      const label = JSON.stringify(bad) ?? "undefined";
      expect(await rig.rpc("stories.update", { id: bad, fix: "x" }), label).toEqual({ ok: false });
      expect(await rig.rpc("stories.callbacks", { id: bad, off: true }), label).toEqual({
        ok: false,
      });
      expect(await rig.rpc("stories.delete", { id: bad }), label).toEqual({ deleted: false });
      expect(await rig.rpc("stories.line", { id: bad }), label).toBeNull();
      const offer = bad === null || typeof bad !== "object" ? bad : [offerId];
      expect(await rig.rpc("stories.draft", { offerId: offer }), label).toEqual({ ended: true });
      expect(await rig.rpc("stories.save", { offerId: offer }), label).toEqual({
        ok: false,
        reason: STORY_OFFER_ENDED,
      });
    }
    expect(mustGet(rig.store, id)).toStrictEqual(kept);
    expect(rig.offers.get(offerId)).not.toBeNull();
  });

  it("forget today and clear-all reach stories, at both call sites each", async () => {
    const rig = await makeRig("astra-stories-wipes-");
    const daemon = await boot(rig);
    const root = projectRoot(rig);

    // Forget today: only with the rituals, as the scrapbook's forget.
    const a = await saveThroughDaemon(daemon, draftFor(root));
    await daemon.invokeRpc("episodic.forgetToday", { includeRituals: false });
    expect(await listedIds(daemon)).toEqual([a]);
    await daemon.invokeRpc("episodic.forgetToday", { includeRituals: true });
    expect(await listedIds(daemon)).toEqual([]);

    // Forget the last hour, the other forget call site.
    const b = await saveThroughDaemon(daemon, draftFor(root));
    await daemon.invokeRpc("episodic.forgetLastHour", { includeRituals: false });
    expect(await listedIds(daemon)).toEqual([b]);
    await daemon.invokeRpc("episodic.forgetLastHour", { includeRituals: true });
    expect(await listedIds(daemon)).toEqual([]);

    // Clear-all.
    const c = await saveThroughDaemon(daemon, draftFor(root));
    const d = await saveThroughDaemon(
      daemon,
      draftFor(root, { match: { root, target: "Editor", signatures: [OTHER_SIG] } }),
    );
    expect(await listedIds(daemon)).toEqual([c, d].sort());
    expect(await daemon.invokeRpc("dailyRituals.clearScrapbook", {})).toEqual({ cleared: true });
    expect(await listedIds(daemon)).toEqual([]);

    // On disk too: the next start lists none.
    await daemon.stop();
    const next = await boot(rig);
    expect(await next.invokeRpc("stories.list")).toEqual({ stories: [], readable: true });
  });

  it("a wipe reaches stories without daily rituals or when they fail, and a failing stories store stops neither (R24)", async () => {
    const rig = await handlerRig();
    const sinceMs = Date.parse(rig.forgotSince.iso);
    rig.clock.ms = sinceMs - 1;
    const older = await addOk(rig.store, draftFor(rig.root));
    rig.clock.ms = sinceMs;
    await addOk(rig.store, draftFor(rig.root));
    const ids = (): string[] => rig.store.listForSettings().map((story) => story.id);

    // No daily rituals: stories are still forgotten, from the same moment the episodes were.
    rig.rituals = null;
    await rig.rpc("episodic.forgetToday", { includeRituals: true });
    expect(ids()).toEqual([older]);
    await rig.rpc("dailyRituals.clearScrapbook");
    expect(ids()).toEqual([]);

    // Daily rituals that fail: stories are forgotten and cleared all the same. The scrapbook's
    // clear failing still fails the call, as before: it is never answered as cleared.
    const failing = rituals(true);
    rig.rituals = failing;
    await addOk(rig.store, draftFor(rig.root));
    await rig.rpc("episodic.forgetLastHour", { includeRituals: true });
    expect(failing.forgetScrapbookSince).toHaveBeenCalledWith(sinceMs);
    expect(ids()).toEqual([]);
    await addOk(rig.store, draftFor(rig.root));
    await expect(rig.rpc("dailyRituals.clearScrapbook")).rejects.toThrow("scrapbook");
    expect(ids()).toEqual([]);

    // A stories store that fails: the scrapbook is forgotten and cleared, and the calls answer.
    const working = rituals();
    rig.rituals = working;
    vi.spyOn(rig.store, "forgetSince").mockRejectedValue(new Error("stories"));
    vi.spyOn(rig.store, "clear").mockRejectedValue(new Error("stories"));
    for (const call of ["episodic.forgetToday", "episodic.forgetLastHour"]) {
      expect(await rig.rpc(call, { includeRituals: true }), call).toMatchObject({
        sinceIso: rig.forgotSince.iso,
      });
    }
    expect(working.forgetScrapbookSince).toHaveBeenCalledTimes(2);
    expect(await rig.rpc("dailyRituals.clearScrapbook")).toEqual({ cleared: true });
    expect(working.clearScrapbook).toHaveBeenCalledTimes(1);

    // And with no stories at all, the scrapbook's wipes go on.
    rig.held.stories = null;
    await rig.rpc("episodic.forgetToday", { includeRituals: true });
    expect(await rig.rpc("dailyRituals.clearScrapbook")).toEqual({ cleared: true });
    expect(working.forgetScrapbookSince).toHaveBeenCalledTimes(3);
    expect(working.clearScrapbook).toHaveBeenCalledTimes(2);
  });

  it("delete removes the story and its callbacks", async () => {
    const rig = await makeRig("astra-stories-delete-");
    const daemon = await boot(rig);
    const { store } = storiesOf(daemon);
    const root = projectRoot(rig);
    const keep = await saveThroughDaemon(
      daemon,
      draftFor(root, { match: { root, target: "Editor", signatures: [OTHER_SIG] } }),
    );
    const gone = await saveThroughDaemon(daemon, draftFor(root), { fix: "declared Bar" });
    await store.noteCallback(gone, {
      watchId: "watch-callback-marker",
      run: "run-callback-marker",
    });
    expect(mustGet(store, gone).callbacks).toHaveLength(1);
    expect(await daemon.invokeRpc("stories.line", { id: gone })).toHaveProperty("text");

    expect(await daemon.invokeRpc("stories.delete", { id: gone })).toEqual({ deleted: true });
    expect(await listedIds(daemon)).toEqual([keep]);
    expect(await daemon.invokeRpc("stories.line", { id: gone })).toBeNull();
    expect(store.match({ root, target: "Editor", signature: SIG })).toBeNull();
    expect(await daemon.invokeRpc("stories.delete", { id: gone })).toEqual({ deleted: false });

    // The sealed file holds neither the story nor its callbacks.
    const sealed = await new SealedDocument(
      join(rig.dataDir, "stories.json"),
      daemon.getEncryptedStore(),
      STORIES_SEALED_FILE,
    ).read();
    expect(sealed).toContain(keep);
    expect(sealed).not.toContain(gone);
    expect(sealed).not.toContain("callback-marker");
  });

  it("a story saved, then a new runtime on the same data dir, still matches", async () => {
    const rig = await makeRig("astra-stories-restart-");
    const watching = {
      cacheDirOverride: join(rig.root, "cache"),
      buildWatchOverrides: {
        graceMs: 50,
        tickMs: 60_000,
        pollIntervalMs: 40,
        ubtLogPaths: [join(rig.root, "ubt", "Log.txt")],
      },
    };
    const subject = await makeProject(rig, "Orbit");
    const log = join(subject.logsDir, "Orbit.log");

    const first = newDaemon(rig, watching);
    await first.start();
    const firstRaise = raiseOf(first);
    const firstWatch = await watchOn(first, subject);

    // Told, then passed: the green-again card offers the story, and he saves it from the card.
    await logBuild(log, editorRun("09.00.10", "failed", subject.projectDir), 0);
    await tellsUntil(first, firstRaise, 1);
    await logBuild(log, editorRun("09.05.10", "passed", subject.projectDir), 1_000, true);
    await tellsUntil(first, firstRaise, 2);
    const offerId = cardItems(firstRaise, 1)[0]?.offerId ?? "";
    expect(offerId).toMatch(/^offer-/);
    const storyId = savedId(
      await first.invokeRpc("stories.save", { offerId, fix: "declared Bar in Foo.h" }),
    );
    expect(mustGet(storiesOf(first).store, storyId).callbacks).toEqual([]);
    // That watch ends; a failure on it is told at most every 30 minutes, so the one that comes
    // back is caught by another watch, as on another day.
    expect(await first.invokeRpc("watches.cancel", { id: firstWatch })).toMatchObject({ ok: true });
    await first.stop();

    // A new runtime on the same folder: the same failure's tell carries the saved story, and one
    // callback with that watch's id is noted on it.
    const second = newDaemon(rig, watching);
    await second.start();
    const secondRaise = raiseOf(second);
    const secondWatch = await watchOn(second, subject);
    expect(secondWatch).not.toBe(firstWatch);
    await logBuild(log, editorRun("09.20.10", "failed", subject.projectDir), 1_000, true);
    await tellsUntil(second, secondRaise, 1);
    expect(cardItems(secondRaise, 0)).toEqual([expect.objectContaining({ storyId })]);
    const { store } = storiesOf(second);
    await vi.waitFor(() => expect(store.get(storyId)?.callbacks).toHaveLength(1));
    const callbacks = [{ at: expect.any(String), watchId: secondWatch, run: expect.any(String) }];
    expect(mustGet(store, storyId).callbacks).toEqual(callbacks);
    expect(await second.invokeRpc("stories.line", { id: storyId })).toEqual({
      text: store.line(storyId),
    });
    await second.stop();

    // And the callback itself is kept across the next restart.
    const third = await boot(rig);
    const listed = (await third.invokeRpc("stories.list")) as { stories: StoryView[] };
    expect(listed.stories).toEqual([expect.objectContaining({ id: storyId, callbacks })]);
  }, 60_000);

  it("Start fresh moves stories.enc with the locked data and the next start lists none", async () => {
    const rig = await makeRig("astra-stories-fresh-");
    const daemon = await boot(rig);
    const id = await saveThroughDaemon(daemon, draftFor(projectRoot(rig)), { fix: "declared Bar" });
    expect(await listedIds(daemon)).toEqual([id]);
    await daemon.stop();
    expect(existsSync(join(rig.dataDir, STORIES_SEALED_FILE))).toBe(true);

    // Her key is lost; she does not start, and the user chooses to start fresh.
    rig.keyring.map.clear();
    await expect(newDaemon(rig).start()).rejects.toBeInstanceOf(KeyUnavailableError);
    const moved = await quarantineLockedDataDir(rig.dataDir, { confirmQuarantine: true });
    const setAside = moved.quarantineDir;
    if (!setAside) throw new Error("Nothing was set aside.");
    expect(moved.movedFiles).toContain(STORIES_SEALED_FILE);
    expect(existsSync(join(rig.dataDir, STORIES_SEALED_FILE))).toBe(false);
    expect(existsSync(join(setAside, STORIES_SEALED_FILE))).toBe(true);

    const fresh = await boot(rig);
    expect(await fresh.invokeRpc("stories.list")).toEqual({ stories: [], readable: true });
    expect(await fresh.invokeRpc("stories.line", { id })).toBeNull();
  }, 120_000);

  it("at stop the stories are flushed and the getter answers null (R31)", async () => {
    const rig = await makeRig("astra-stories-stop-");
    const daemon = await boot(rig);
    const flush = vi.spyOn(storiesOf(daemon).store, "flush");
    await daemon.stop();
    expect(flush).toHaveBeenCalledTimes(1);
    expect(daemon.getStories()).toBeNull();
  });

  it("the calls desktop main shares import nothing daemon-only (R2)", () => {
    const source = readFileSync(
      join(import.meta.dirname, "../src/daemon/handlers/storiesHandlers.ts"),
      "utf8",
    );
    const imported = [...source.matchAll(/\bfrom\s+"([^"]+)"/g)].map((found) => found[1] ?? "");
    expect(imported.length).toBeGreaterThan(0);
    for (const specifier of imported) {
      expect(specifier).toMatch(/^(?:node:|\.\.\/\.\.\/core\/|\.\.\/\.\.\/shared\/)/);
    }
  });
});

// ---------- Build-watch helpers for the restart test ----------

async function makeProject(rig: Rig, name: string): Promise<CommitmentSubject> {
  const projectDir = join(rig.root, "Unreal Projects", name);
  const logsDir = join(projectDir, "Saved", "Logs");
  await mkdir(logsDir, { recursive: true });
  const projectPath = join(projectDir, `${name}.uproject`);
  await writeFile(projectPath, "{}\n");
  await mkdir(join(projectDir, ".git"), { recursive: true });
  await writeFile(join(projectDir, ".git", "HEAD"), "ref: refs/heads/main\n");
  return { projectName: name, projectPath, projectDir, logsDir };
}

/** One Live Coding run in the editor's log, its header stamped `stamp` (so each run is its own). */
function editorRun(stamp: string, outcome: "failed" | "passed", projectDir: string): string {
  const prefix = `[2026.12.15-${stamp}:000][  0]LogLiveCoding: Display: `;
  const lines = [`${prefix}Starting Live Coding compile.`];
  if (outcome === "failed") {
    lines.push(
      `${prefix}${projectDir}/Source/Orbit/Foo.cpp:12:5: error: use of undeclared identifier 'Bar'`,
      `${prefix}Live coding failed`,
    );
  } else {
    lines.push(`${prefix}Live coding succeeded`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Writes the log as the editor would have once `run` ended, at once: the new text and its time
 * land together, so a poll never sees the run stamped with the moment it was being written.
 */
async function logBuild(log: string, run: string, laterMs: number, append = false): Promise<void> {
  const text = append ? `${await readFile(log, "utf8")}${run}` : run;
  const next = `${log}.next`;
  await writeFile(next, text);
  const at = new Date(Date.now() + laterMs);
  await utimes(next, at, at);
  await rename(next, log);
}

type RaiseSpy = ReturnType<typeof raiseOf>;

async function watchOn(daemon: AstraDaemon, subject: CommitmentSubject): Promise<string> {
  const started = await daemon.getBuildWatch()?.watch({ subject });
  if (!started?.ok) throw new Error("expected the watch to start");
  return started.commitment.id;
}

/** Initiative's raise, answering that every line was told. */
function raiseOf(daemon: AstraDaemon) {
  const initiative = daemon.getInitiative();
  if (!initiative) throw new Error("expected the initiative");
  return vi.spyOn(initiative, "raise").mockReturnValue(true);
}

async function tellsUntil(daemon: AstraDaemon, raise: RaiseSpy, count: number): Promise<void> {
  await vi.waitFor(
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      await daemon.getBuildWatch()?.tick();
      expect(raise).toHaveBeenCalledTimes(count);
    },
    { timeout: 8_000, interval: 50 },
  );
}

function cardItems(raise: RaiseSpy, call: number): { offerId?: string; storyId?: string }[] {
  const event = raise.mock.calls[call]?.[0] as {
    detail?: { offerId?: string; storyId?: string }[];
  };
  return event.detail ?? [];
}
