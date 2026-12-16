import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, expectTypeOf, it, type Mock, vi } from "vitest";

const { ipcHandlers } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (event: { sender: unknown }, ...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: { sender: unknown }, ...args: unknown[]) => unknown,
    ) => {
      ipcHandlers.set(channel, handler);
    },
    on: () => undefined,
  },
  dialog: {
    showOpenDialog: () => Promise.reject(new Error("No dialogs in this test.")),
  },
}));

import { ConfigStore } from "../src/core/config.ts";
import type { DailyRitualsManager } from "../src/core/dailyRituals.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import type { EpisodicGraph } from "../src/core/episodic.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { errorSignature, whenWords } from "../src/core/stories.ts";
import {
  STORIES_FULL_REASON,
  STORIES_LOCKED_REASON,
  STORIES_POISONED_REASON,
  StoriesStore,
  type StoryDraft,
  type StoryErrorItem,
  type StoryEvidence,
  type StoryStep,
  type StoryView as CoreStoryView,
} from "../src/core/storiesStore.ts";
import {
  STORY_OFFER_ENDED,
  STORY_SAVE_FAILED,
  StoryOffers,
  type Stories,
} from "../src/core/storyOffers.ts";
import {
  createCompanionHandlers,
  type CompanionHandlerDeps,
} from "../src/daemon/handlers/companionHandlers.ts";
import {
  createStoriesCalls,
  type StoriesCalls,
  type StoryDraftView as CoreStoryDraftView,
} from "../src/daemon/handlers/storiesHandlers.ts";
import { registerCompanionSoulIpc } from "../src/main/settingsHandlers/companionSoulIpc.ts";
import { registerStoriesSettingsIpc } from "../src/main/settingsHandlers/storiesIpc.ts";
import { registerStoriesIpc, type StoriesAccess } from "../src/main/storiesIpc.ts";
import type {
  AichanBridge,
  StoryDraftView,
  StoryErrorItemView,
  StoryEvidenceView,
  StoryStepView,
} from "../src/shared/ipc.ts";
import type { SettingsBridge, StoryView } from "../src/shared/settings.ts";

/**
 * C1 shared stories, Task 6: desktop main's calls for her window and the settings page, in
 * process (the shared `createStoriesCalls` over a real `StoriesStore`) and attached (a stand-in
 * daemon client that records every call), and the settings wipes that must reach stories.
 *
 * The handlers are driven as the IDE bridge's tests drive theirs: `ipcMain.handle` is replaced by
 * a map, and each call passes an event whose `sender` names the window it came from.
 */

const MAIN = { id: 1 };
const SETTINGS = { id: 2 };
const OTHER = { id: 3 };

const dirs: string[] = [];

afterEach(async () => {
  ipcHandlers.clear();
  vi.restoreAllMocks();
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
const PREFILL = "the Orbit Editor build";
const T0 = Date.parse("2026-12-15T12:00:00.000Z");

function draftFor(root: string): StoryDraft {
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
  };
}

/** A stand-in for the attached daemon client: every call is recorded, then answered. */
interface FakeRemote {
  sent: { method: string; params: Record<string, unknown> | undefined }[];
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

function fakeRemote(
  answer: (method: string, params: Record<string, unknown>) => unknown = () => null,
): FakeRemote {
  const sent: FakeRemote["sent"] = [];
  return {
    sent,
    call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      sent.push({ method, params });
      return Promise.resolve().then(() => answer(method, params ?? {}) as T);
    },
  };
}

interface Rig {
  root: string;
  store: StoriesStore;
  offers: StoryOffers;
  /** What `stories.get()` answers: null is main attached to a daemon, or still starting. */
  held: { stories: Stories | null };
  access: StoriesAccess;
  /** Her data's lock, as desktop main's `assertDataUnlocked` reads it. */
  lock: { locked: boolean };
  /** What `attachedClient()` answers: null is no attached daemon. */
  attached: { remote: FakeRemote | null };
  config: ConfigStore;
  assertSettingsWindow: (event: { sender: unknown }) => void;
  assertDataUnlocked: (actionLabel: string) => void;
  invoke(channel: string, sender: object, ...args: unknown[]): Promise<unknown>;
  /** A store over the same folder opened with another key: it can't be read. */
  unreadableStore(): Promise<StoriesStore>;
  /** In process: the daemon's stories are the rig's own store and offers. */
  inProcess(): void;
  /** Attached: main has no stories of its own, and `remote` is the daemon. */
  attachedTo(remote: FakeRemote | null): void;
}

async function rig(): Promise<Rig> {
  const base = await mkdtemp(join(tmpdir(), "astra-stories-ipc-"));
  dirs.push(base);
  const dir = join(base, "data");
  const root = join(base, "Unreal Projects", "Orbit");
  await mkdir(dir, { recursive: true });
  await mkdir(root, { recursive: true });
  const policy = new ExclusionPolicy({ home: base });
  const open = async (key: Buffer): Promise<StoriesStore> => {
    // A raw key: a passphrase would run scrypt for every seal.
    const opened = new StoriesStore(join(dir, "stories.json"), {
      encryptedStore: new EncryptedStore({ dataDir: dir, key }),
      exclusionPolicy: policy,
      now: () => new Date(T0),
    });
    await opened.load();
    return opened;
  };
  const store = await open(randomBytes(32));
  const offers = new StoryOffers({ now: () => T0 });
  const held: Rig["held"] = { stories: { store, offers } };
  const getStories = (): Stories | null => held.stories;
  const access: StoriesAccess = { get: getStories, calls: createStoriesCalls(getStories) };
  const lock = { locked: false };
  const attached: Rig["attached"] = { remote: null };
  const config = new ConfigStore(join(base, "config.json"));
  await config.load();
  const assertSettingsWindow = (event: { sender: unknown }): void => {
    if (event.sender !== SETTINGS) throw new Error("Not allowed from here.");
  };
  const assertDataUnlocked = (actionLabel: string): void => {
    if (lock.locked)
      throw new Error(`Her encrypted data is locked; unlock it before ${actionLabel}.`);
  };

  registerStoriesIpc({
    fromMainWindow: (event) => event.sender === MAIN,
    assertDataUnlocked,
    stories: access,
    attachedClient: () => attached.remote,
  });
  registerStoriesSettingsIpc({
    assertSettingsWindow,
    assertDataUnlocked,
    stories: access,
    attachedClient: () => attached.remote,
  });

  return {
    root,
    store,
    offers,
    held,
    access,
    lock,
    attached,
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    invoke: async (channel, sender, ...args) => {
      const handler = ipcHandlers.get(channel);
      if (!handler) throw new Error(`No handler for ${channel}`);
      return handler({ sender }, ...args);
    },
    unreadableStore: () => open(randomBytes(32)),
    inProcess: () => {
      held.stories = { store, offers };
      attached.remote = null;
    },
    attachedTo: (remote) => {
      held.stories = null;
      attached.remote = remote;
    },
  };
}

async function addOk(store: StoriesStore, draft: StoryDraft): Promise<string> {
  const result = await store.add(draft, {});
  if (!result.ok) throw new Error(`add refused: ${result.reason}`);
  return result.id;
}

/** Spies on every shared call, so a test can say none was made. */
function spyOnCalls(calls: StoriesCalls): Mock[] {
  return (Object.keys(calls) as (keyof StoriesCalls)[]).map((name) => vi.spyOn(calls, name));
}

const WINDOW_CHANNELS = ["stories:draft", "stories:save", "stories:line", "stories:callbacks-off"];
const SETTINGS_CHANNELS = [
  "settings:stories-list",
  "settings:story-edit",
  "settings:story-callbacks",
  "settings:story-delete",
];

describe("stories calls in desktop main (C1 Task 6)", () => {
  it("every write asserts data unlocked", async () => {
    const r = await rig();
    const id = await addOk(r.store, draftFor(r.root));
    const offerId = r.offers.create(draftFor(r.root));
    const remote = fakeRemote(() => ({ ok: true, deleted: true }));
    const writes: [string, object, unknown[]][] = [
      ["stories:save", MAIN, [offerId, { goal: "get it building", fix: "declared Bar" }]],
      ["stories:callbacks-off", MAIN, [id]],
      ["settings:story-edit", SETTINGS, [id, { fix: "declared Bar" }]],
      ["settings:story-callbacks", SETTINGS, [id, false]],
      ["settings:story-delete", SETTINGS, [id]],
    ];

    r.lock.locked = true;
    for (const mode of ["in-process", "attached"] as const) {
      if (mode === "in-process") r.inProcess();
      else r.attachedTo(remote);
      for (const [channel, sender, args] of writes) {
        await expect(r.invoke(channel, sender, ...args), channel).rejects.toThrow(/locked/);
        // Before anything else: a malformed call is refused for the lock, not answered.
        await expect(r.invoke(channel, sender, 42, "x".repeat(3_000)), channel).rejects.toThrow(
          /locked/,
        );
      }
    }
    expect(remote.sent).toEqual([]);
    expect(r.store.get(id)).toMatchObject({ fix: null, callbacksOff: false });
    expect(r.offers.get(offerId)).not.toBeNull();

    // Reads are not gated: they answer while her data is locked.
    r.inProcess();
    expect(await r.invoke("stories:draft", MAIN, offerId)).toMatchObject({
      draft: { goal: PREFILL },
      readable: true,
    });
    expect(await r.invoke("stories:line", MAIN, id)).toEqual({
      text: expect.stringContaining("You've hit this before"),
    });
    expect(await r.invoke("settings:stories-list", SETTINGS)).toMatchObject({
      readable: true,
      stories: [{ id }],
    });

    // Unlocked, the same writes go through.
    r.lock.locked = false;
    expect(await r.invoke("settings:story-edit", SETTINGS, id, { fix: "declared Bar" })).toEqual({
      ok: true,
    });
    expect(await r.invoke("stories:callbacks-off", MAIN, id)).toEqual({ ok: true });
    expect(r.store.get(id)).toMatchObject({ fix: "declared Bar", callbacksOff: true });
    expect(await r.invoke("stories:line", MAIN, id)).toBeNull();
    expect(await r.invoke("settings:story-callbacks", SETTINGS, id, true)).toEqual({ ok: true });
    expect(r.store.get(id)?.callbacksOff).toBe(false);
    expect(await r.invoke("stories:save", MAIN, offerId, { goal: "get it building" })).toEqual({
      ok: true,
    });
    expect(await r.invoke("settings:story-delete", SETTINGS, id)).toEqual({ deleted: true });
    expect(r.store.get(id)).toBeNull();
  });

  it("save sends only offerId, goal and fix to the daemon when attached", async () => {
    const r = await rig();
    const remote = fakeRemote((method) =>
      method === "stories.save" ? { ok: true, id: "story-1" } : { ok: true },
    );
    r.attachedTo(remote);

    const forged = {
      goal: "get it building",
      fix: "declared Bar in Foo.h",
      offerId: "offer-forged",
      id: "story-forged",
      items: [{ code: "X999", file: "forged.cpp", text: "forged item" }],
      steps: [{ at: "2020-01-01T00:00:00.000Z", outcome: "passed", branch: "forged" }],
      evidence: { project: "Forged", target: "Forged", branch: "forged", run: "r", passedAt: "" },
      root: "/forged/elsewhere",
      match: { root: "/forged/elsewhere", target: "Forged", signatures: ["forged"] },
      callbacksOff: true,
    };
    // The window gets `{ ok: true }` and nothing more: not the daemon's story id.
    expect(await r.invoke("stories:save", MAIN, "offer-1", forged)).toStrictEqual({ ok: true });
    // A goal or fix that is not a string is left out; so is anything sent that is not an object.
    expect(await r.invoke("stories:save", MAIN, "offer-2", { goal: 42, fix: "f" })).toStrictEqual({
      ok: true,
    });
    expect(await r.invoke("stories:save", MAIN, "offer-3", "not his words")).toStrictEqual({
      ok: true,
    });
    expect(await r.invoke("stories:save", MAIN, "offer-4")).toStrictEqual({ ok: true });
    expect(remote.sent).toStrictEqual([
      {
        method: "stories.save",
        params: { offerId: "offer-1", goal: "get it building", fix: "declared Bar in Foo.h" },
      },
      { method: "stories.save", params: { offerId: "offer-2", fix: "f" } },
      { method: "stories.save", params: { offerId: "offer-3" } },
      { method: "stories.save", params: { offerId: "offer-4" } },
    ]);
  });

  it("sends every other call to the attached daemon with exactly its named params (R37)", async () => {
    const r = await rig();
    const remote = fakeRemote(() => ({ ok: true, deleted: true }));
    r.attachedTo(remote);

    await r.invoke("stories:callbacks-off", MAIN, "story-1");
    await r.invoke("settings:story-callbacks", SETTINGS, "story-1", true);
    await r.invoke("settings:story-callbacks", SETTINGS, "story-1", false);
    await r.invoke("settings:story-edit", SETTINGS, "story-1", {
      goal: "get it building",
      fix: "",
      callbacksOff: true,
      items: [],
    });
    await r.invoke("settings:story-edit", SETTINGS, "story-1", { goal: 7, fix: "only the fix" });
    await r.invoke("settings:story-delete", SETTINGS, "story-1");
    await r.invoke("stories:draft", MAIN, "offer-1");
    await r.invoke("stories:line", MAIN, "story-1");
    await r.invoke("settings:stories-list", SETTINGS);

    expect(remote.sent).toStrictEqual([
      { method: "stories.callbacks", params: { id: "story-1", off: true } },
      { method: "stories.callbacks", params: { id: "story-1", off: false } },
      { method: "stories.callbacks", params: { id: "story-1", off: true } },
      { method: "stories.update", params: { id: "story-1", goal: "get it building", fix: "" } },
      { method: "stories.update", params: { id: "story-1", fix: "only the fix" } },
      { method: "stories.delete", params: { id: "story-1" } },
      { method: "stories.draft", params: { offerId: "offer-1" } },
      { method: "stories.line", params: { id: "story-1" } },
      { method: "stories.list", params: {} },
    ]);
  });

  it("a save passes the store's and the daemon's reasons through unchanged (R42)", async () => {
    const r = await rig();
    const reasons = [
      STORY_OFFER_ENDED,
      STORIES_LOCKED_REASON,
      STORIES_FULL_REASON,
      STORY_SAVE_FAILED,
      STORIES_POISONED_REASON,
    ];
    for (const reason of reasons) {
      r.attachedTo(fakeRemote(() => ({ ok: false, reason })));
      expect(await r.invoke("stories:save", MAIN, "offer-1", { goal: "g" })).toStrictEqual({
        ok: false,
        reason,
      });
    }
    // A daemon answer with no reason is a save that did not happen.
    r.attachedTo(fakeRemote(() => ({ ok: false })));
    expect(await r.invoke("stories:save", MAIN, "offer-1", {})).toEqual({
      ok: false,
      reason: STORY_SAVE_FAILED,
    });

    // In process: an offer that is not held has ended; a store that can't be opened says so.
    r.inProcess();
    expect(await r.invoke("stories:save", MAIN, "offer-none", { goal: "g" })).toEqual({
      ok: false,
      reason: STORY_OFFER_ENDED,
    });
    const offerId = r.offers.create(draftFor(r.root));
    // A sealed file must exist for another key to fail to open it.
    const first = await addOk(r.store, draftFor(r.root));
    r.held.stories = { store: await r.unreadableStore(), offers: r.offers };
    expect(await r.invoke("stories:save", MAIN, offerId, { fix: "declared Bar" })).toEqual({
      ok: false,
      reason: STORIES_LOCKED_REASON,
    });
    expect(r.offers.get(offerId)).not.toBeNull();

    // And a save that keeps it answers ok, with his words kept.
    r.inProcess();
    expect(
      await r.invoke("stories:save", MAIN, offerId, {
        goal: "get it building",
        fix: "declared Bar",
      }),
    ).toStrictEqual({ ok: true });
    await r.store.delete(first);
    expect(r.store.listForSettings()).toMatchObject([
      { kind: "story", goal: "get it building", fix: "declared Bar" },
    ]);
  });

  it("forget today and clear in settings reach stories in-process and attached", async () => {
    const r = await rig();
    const rituals = {
      getConfig: () => ({}),
      listScrapbook: () => [],
      daysTogether: () => 1,
      clearScrapbook: vi.fn(() => Promise.resolve()),
      forgetScrapbookSince: vi.fn<(sinceMs: number) => Promise<number>>(() => Promise.resolve(0)),
    };
    const forgot = (): { deletedCount: number; deletedIds: number[]; sinceIso: string } => ({
      deletedCount: 0,
      deletedIds: [],
      sinceIso: new Date(T0 - 3_600_000).toISOString(),
    });
    const graph = { forgetToday: forgot, forgetLastHour: forgot };
    const register = (inProcess: boolean, stories: StoriesAccess): void =>
      registerCompanionSoulIpc({
        config: r.config,
        assertSettingsWindow: r.assertSettingsWindow,
        assertDataUnlocked: r.assertDataUnlocked,
        getSettingsWindow: () => null,
        settingsView: () => ({}) as never,
        memoryStore: () => null,
        episodicGraph: () => (inProcess ? (graph as unknown as EpisodicGraph) : null),
        dailyRituals: () => (inProcess ? (rituals as unknown as DailyRitualsManager) : null),
        openLoops: () => null,
        attachedClient: () => r.attached.remote,
        stories,
      });

    // In process: each wipe reaches the stories beside the scrapbook.
    r.inProcess();
    register(true, r.access);
    for (const channel of [
      "settings:episodic-forget-today",
      "settings:episodic-forget-last-hour",
    ]) {
      const id = await addOk(r.store, draftFor(r.root));
      await r.invoke(channel, SETTINGS, { includeRituals: true });
      expect(r.store.get(id), channel).toBeNull();
    }
    expect(rituals.forgetScrapbookSince).toHaveBeenCalledTimes(2);
    // Without the rituals the stories stay, as the scrapbook does.
    const kept = await addOk(r.store, draftFor(r.root));
    await r.invoke("settings:episodic-forget-today", SETTINGS, {});
    expect(r.store.get(kept)).not.toBeNull();
    await r.invoke("settings:scrapbook-clear", SETTINGS);
    expect(r.store.listForSettings()).toEqual([]);
    expect(rituals.clearScrapbook).toHaveBeenCalledTimes(1);

    // A stories call that fails never fails the wipe, or keeps the scrapbook.
    const failing: StoriesAccess = {
      get: r.access.get,
      calls: {
        ...r.access.calls,
        forgetSince: () => Promise.reject(new Error("stories")),
        clear: () => Promise.reject(new Error("stories")),
      },
    };
    register(true, failing);
    await expect(
      r.invoke("settings:episodic-forget-today", SETTINGS, { includeRituals: true }),
    ).resolves.toMatchObject({ deleted: 0 });
    await expect(r.invoke("settings:scrapbook-clear", SETTINGS)).resolves.toBeDefined();
    expect(rituals.forgetScrapbookSince).toHaveBeenCalledTimes(3);
    expect(rituals.clearScrapbook).toHaveBeenCalledTimes(2);

    // Attached: the wipes go to the daemon, whose own calls reach its stories (Task 5).
    const daemonStories: Stories = { store: r.store, offers: r.offers };
    const handlers = createCompanionHandlers({
      getEpisodicGraph: () => graph,
      getOpenLoops: () => null,
      getDailyRituals: () => rituals,
      getStories: () => daemonStories,
    } as unknown as CompanionHandlerDeps).buildRpcHandlers();
    r.attachedTo(
      fakeRemote((method, params) => {
        const handler = handlers[method];
        if (!handler) throw new Error(`${method} is not registered`);
        return handler(params, { emitEvent: () => undefined });
      }),
    );
    const [mainForget, mainClear] = [
      vi.spyOn(r.access.calls, "forgetSince"),
      vi.spyOn(r.access.calls, "clear"),
    ];
    register(false, r.access);
    for (const channel of [
      "settings:episodic-forget-today",
      "settings:episodic-forget-last-hour",
    ]) {
      const id = await addOk(r.store, draftFor(r.root));
      await r.invoke(channel, SETTINGS, { includeRituals: true });
      expect(r.store.get(id), channel).toBeNull();
    }
    await addOk(r.store, draftFor(r.root));
    await r.invoke("settings:scrapbook-clear", SETTINGS);
    expect(r.store.listForSettings()).toEqual([]);
    expect(r.attached.remote?.sent.map((sent) => sent.method)).toEqual(
      expect.arrayContaining([
        "episodic.forgetToday",
        "episodic.forgetLastHour",
        "dailyRituals.clearScrapbook",
      ]),
    );
    expect(mainForget).not.toHaveBeenCalled();
    expect(mainClear).not.toHaveBeenCalled();
  });

  it("line answers null when the store can't be read", async () => {
    const r = await rig();
    const id = await addOk(r.store, draftFor(r.root));
    expect(await r.invoke("stories:line", MAIN, id)).toEqual({
      text: expect.stringContaining("What fixed it wasn't recorded."),
    });

    // In process, a store whose file can't be opened.
    r.held.stories = { store: await r.unreadableStore(), offers: r.offers };
    expect(await r.invoke("stories:line", MAIN, id)).toBeNull();
    expect(await r.invoke("settings:stories-list", SETTINGS)).toEqual({
      stories: [],
      readable: false,
    });

    // Attached: the daemon says null, answers something else, or can't be reached.
    for (const answer of [null, { text: 42 }, "You've hit this before", { line: "x" }]) {
      r.attachedTo(fakeRemote(() => answer));
      expect(await r.invoke("stories:line", MAIN, id)).toBeNull();
    }
    r.attachedTo(
      fakeRemote(() => {
        throw new Error("The daemon link was lost.");
      }),
    );
    expect(await r.invoke("stories:line", MAIN, id)).toBeNull();
    expect(await r.invoke("stories:draft", MAIN, "offer-1")).toEqual({ ended: true });
    expect(await r.invoke("settings:stories-list", SETTINGS)).toEqual({
      stories: [],
      readable: false,
    });
    r.attachedTo(fakeRemote(() => ({ text: "You've hit this before (Dec 15, main)." })));
    expect(await r.invoke("stories:line", MAIN, id)).toEqual({
      text: "You've hit this before (Dec 15, main).",
    });

    // Neither in process nor attached: still starting.
    r.attachedTo(null);
    expect(await r.invoke("stories:line", MAIN, id)).toBeNull();
  });

  it("runs in process when the daemon's stories are here, else on the attached daemon (R34)", async () => {
    const r = await rig();
    const id = await addOk(r.store, draftFor(r.root));
    const remote = fakeRemote(() => ({ ok: true, deleted: true }));

    // Both there: in process wins, and the daemon client is never asked.
    r.held.stories = { store: r.store, offers: r.offers };
    r.attached.remote = remote;
    expect(await r.invoke("stories:callbacks-off", MAIN, id)).toEqual({ ok: true });
    expect(r.store.get(id)?.callbacksOff).toBe(true);
    expect(remote.sent).toEqual([]);

    // No stories here: the attached daemon.
    r.attachedTo(remote);
    expect(await r.invoke("settings:story-delete", SETTINGS, id)).toEqual({ deleted: true });
    expect(remote.sent).toStrictEqual([{ method: "stories.delete", params: { id } }]);
    expect(r.store.get(id)).not.toBeNull();
    // A daemon answer that is not a yes is a no.
    r.attachedTo(fakeRemote(() => "yes"));
    expect(await r.invoke("settings:story-delete", SETTINGS, id)).toEqual({ deleted: false });
    expect(await r.invoke("settings:story-callbacks", SETTINGS, id, true)).toEqual({ ok: false });

    // Neither: reads answer as no store does; writes say she is still starting.
    r.attachedTo(null);
    expect(await r.invoke("stories:draft", MAIN, "offer-1")).toEqual({ ended: true });
    expect(await r.invoke("stories:line", MAIN, id)).toBeNull();
    expect(await r.invoke("settings:stories-list", SETTINGS)).toEqual({
      stories: [],
      readable: false,
    });
    const writes: [string, object, unknown[]][] = [
      ["stories:save", MAIN, ["offer-1", { goal: "g" }]],
      ["stories:callbacks-off", MAIN, [id]],
      ["settings:story-edit", SETTINGS, [id, { goal: "g" }]],
      ["settings:story-callbacks", SETTINGS, [id, true]],
      ["settings:story-delete", SETTINGS, [id]],
    ];
    for (const [channel, sender, args] of writes) {
      await expect(r.invoke(channel, sender, ...args), channel).rejects.toThrow(/still starting/);
    }
  });

  it("the window gets the draft and whether it can be saved, with no match key; an ended offer is ended", async () => {
    const r = await rig();
    const offerId = r.offers.create(draftFor(r.root));
    const view = await r.invoke("stories:draft", MAIN, offerId);
    expect(view).toStrictEqual({
      draft: {
        goal: PREFILL,
        items: [ITEM],
        redForMs: 5 * 60_000,
        failedRuns: 2,
        steps: draftFor(r.root).steps,
        evidence: draftFor(r.root).evidence,
        when: whenWords("Orbit", "Editor"),
      },
      readable: true,
    });
    expect(JSON.stringify(view)).not.toContain(r.root);
    expect(await r.invoke("stories:draft", MAIN, "offer-none")).toEqual({ ended: true });

    // Attached: the daemon's draft and its readable, by name; readable is true only when the
    // daemon says so, and any other answer is ended.
    const shown = { ...(view as { draft: object }).draft };
    r.attachedTo(fakeRemote(() => ({ draft: shown, readable: true, extra: "dropped" })));
    expect(await r.invoke("stories:draft", MAIN, offerId)).toStrictEqual({
      draft: shown,
      readable: true,
    });
    for (const readable of [false, undefined, "yes", 1]) {
      r.attachedTo(fakeRemote(() => ({ draft: shown, readable })));
      expect(await r.invoke("stories:draft", MAIN, offerId)).toStrictEqual({
        draft: shown,
        readable: false,
      });
    }
    for (const answer of [{ ended: true }, null, { draft: "x" }, "draft"]) {
      r.attachedTo(fakeRemote(() => answer));
      expect(await r.invoke("stories:draft", MAIN, offerId)).toEqual({ ended: true });
    }
  });

  it("refuses a call from any window but its own (R38)", async () => {
    const r = await rig();
    const id = await addOk(r.store, draftFor(r.root));
    const offerId = r.offers.create(draftFor(r.root));
    const calls = spyOnCalls(r.access.calls);
    const remote = fakeRemote(() => ({ ok: true, deleted: true }));
    // A wrong window is refused before the lock is looked at.
    r.lock.locked = true;

    const windowCalls: [string, unknown[]][] = [
      ["stories:draft", [offerId]],
      ["stories:save", [offerId, { goal: "g" }]],
      ["stories:line", [id]],
      ["stories:callbacks-off", [id]],
    ];
    const settingsCalls: [string, unknown[]][] = [
      ["settings:stories-list", []],
      ["settings:story-edit", [id, { goal: "g" }]],
      ["settings:story-callbacks", [id, false]],
      ["settings:story-delete", [id]],
    ];
    for (const mode of ["in-process", "attached"] as const) {
      if (mode === "in-process") r.inProcess();
      else r.attachedTo(remote);
      for (const [channel, args] of windowCalls) {
        for (const sender of [SETTINGS, OTHER]) {
          await expect(r.invoke(channel, sender, ...args), channel).rejects.toThrow(
            "Not allowed from here.",
          );
        }
      }
      for (const [channel, args] of settingsCalls) {
        for (const sender of [MAIN, OTHER]) {
          await expect(r.invoke(channel, sender, ...args), channel).rejects.toThrow(
            "Not allowed from here.",
          );
        }
      }
    }
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    expect(remote.sent).toEqual([]);
    expect(r.offers.get(offerId)).not.toBeNull();
    expect(r.store.get(id)).toMatchObject({ callbacksOff: false });
  });

  it("refuses a bad id or offer id, and text over 2,000 characters, at the boundary (R41)", async () => {
    const r = await rig();
    const id = await addOk(r.store, draftFor(r.root));
    const offerId = r.offers.create(draftFor(r.root));
    const calls = spyOnCalls(r.access.calls);
    const remote = fakeRemote(() => ({ ok: true, deleted: true }));
    const badIds: unknown[] = ["", 42, null, undefined, { id }, [id], "x".repeat(129)];

    for (const mode of ["in-process", "attached"] as const) {
      if (mode === "in-process") r.inProcess();
      else r.attachedTo(remote);
      for (const bad of badIds) {
        const label = `${mode} ${JSON.stringify(bad)}`;
        expect(await r.invoke("stories:draft", MAIN, bad), label).toEqual({ ended: true });
        expect(await r.invoke("stories:line", MAIN, bad), label).toBeNull();
        expect(await r.invoke("stories:save", MAIN, bad, { goal: "g" }), label).toEqual({
          ok: false,
          reason: STORY_OFFER_ENDED,
        });
        expect(await r.invoke("stories:callbacks-off", MAIN, bad), label).toEqual({ ok: false });
        expect(await r.invoke("settings:story-edit", SETTINGS, bad, { goal: "g" }), label).toEqual({
          ok: false,
        });
        expect(await r.invoke("settings:story-callbacks", SETTINGS, bad, true), label).toEqual({
          ok: false,
        });
        expect(await r.invoke("settings:story-delete", SETTINGS, bad), label).toEqual({
          deleted: false,
        });
      }

      // A goal or a fix over 2,000 characters never crosses.
      const huge = "x".repeat(2_001);
      expect(await r.invoke("stories:save", MAIN, offerId, { goal: huge }), mode).toEqual({
        ok: false,
        reason: STORY_SAVE_FAILED,
      });
      expect(await r.invoke("stories:save", MAIN, offerId, { goal: "g", fix: huge }), mode).toEqual(
        { ok: false, reason: STORY_SAVE_FAILED },
      );
      expect(await r.invoke("settings:story-edit", SETTINGS, id, { fix: huge }), mode).toEqual({
        ok: false,
      });
      expect(await r.invoke("settings:story-edit", SETTINGS, id, { goal: huge }), mode).toEqual({
        ok: false,
      });
    }
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    expect(remote.sent).toEqual([]);
    expect(r.offers.get(offerId)).not.toBeNull();
    expect(r.store.get(id)).toMatchObject({ goal: PREFILL, fix: null, callbacksOff: false });

    // At the limits the call goes through: a 128-character id, and 2,000 characters of text
    // (the store cuts the goal to 200).
    vi.restoreAllMocks();
    const longest = "x".repeat(128);
    r.attachedTo(remote);
    await r.invoke("settings:story-delete", SETTINGS, longest);
    await r.invoke("stories:line", MAIN, longest);
    expect(remote.sent).toStrictEqual([
      { method: "stories.delete", params: { id: longest } },
      { method: "stories.line", params: { id: longest } },
    ]);
    r.inProcess();
    expect(
      await r.invoke("settings:story-edit", SETTINGS, id, { goal: "y".repeat(2_000) }),
    ).toEqual({ ok: true });
    expect(r.store.get(id)?.goal).toBe("y".repeat(200));
  });

  it("set-callbacks refuses an on that is not a boolean (R43)", async () => {
    const r = await rig();
    const id = await addOk(r.store, draftFor(r.root));
    const calls = spyOnCalls(r.access.calls);
    const remote = fakeRemote(() => ({ ok: true }));
    for (const mode of ["in-process", "attached"] as const) {
      if (mode === "in-process") r.inProcess();
      else r.attachedTo(remote);
      for (const on of ["true", "false", 1, 0, null, undefined, {}]) {
        expect(
          await r.invoke("settings:story-callbacks", SETTINGS, id, on),
          `${mode} ${JSON.stringify(on)}`,
        ).toEqual({ ok: false });
      }
    }
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    expect(remote.sent).toEqual([]);
    expect(r.store.get(id)?.callbacksOff).toBe(false);

    // A real boolean turns them off and back on.
    vi.restoreAllMocks();
    r.inProcess();
    expect(await r.invoke("settings:story-callbacks", SETTINGS, id, false)).toEqual({ ok: true });
    expect(r.store.get(id)?.callbacksOff).toBe(true);
    expect(await r.invoke("settings:story-callbacks", SETTINGS, id, true)).toEqual({ ok: true });
    expect(r.store.get(id)?.callbacksOff).toBe(false);
  });

  it("registers each window's channels under the names the preloads use (R40)", async () => {
    await rig();
    const preload = (name: string): Promise<string> =>
      readFile(join(import.meta.dirname, "..", "src", "preload", name), "utf8");
    const [windowPreload, settingsPreload] = await Promise.all([
      preload("index.ts"),
      preload("settings.ts"),
    ]);
    for (const channel of WINDOW_CHANNELS) {
      expect(ipcHandlers.has(channel), channel).toBe(true);
      expect(windowPreload, channel).toContain(`ipcRenderer.invoke("${channel}"`);
      expect(settingsPreload, channel).not.toContain(`"${channel}"`);
    }
    for (const channel of SETTINGS_CHANNELS) {
      expect(ipcHandlers.has(channel), channel).toBe(true);
      expect(settingsPreload, channel).toContain(`ipcRenderer.invoke("${channel}"`);
      expect(windowPreload, channel).not.toContain(`"${channel}"`);
    }
  });

  it("the shared types the renderer sees take what the daemon answers (R35)", () => {
    // Checked by tsc (`npm run typecheck`), not at run time.
    expectTypeOf<CoreStoryDraftView>().toExtend<StoryDraftView>();
    expectTypeOf<CoreStoryView>().toExtend<StoryView>();
    expectTypeOf<StoryErrorItem>().toExtend<StoryErrorItemView>();
    expectTypeOf<StoryStep>().toExtend<StoryStepView>();
    expectTypeOf<StoryEvidence>().toExtend<StoryEvidenceView>();
    expectTypeOf<ReturnType<StoriesCalls["list"]>>().toExtend<
      Awaited<ReturnType<SettingsBridge["listStories"]>>
    >();
    // Nothing of the match key is in what the renderer is told it gets.
    expectTypeOf<StoryDraftView>().not.toHaveProperty("match");
    expectTypeOf<Extract<StoryView, { kind: "story" }>>().not.toHaveProperty("match");

    // The draft answer says whether it can be saved now (R48), as the daemon's does.
    expectTypeOf<AichanBridge["storyDraft"]>().toEqualTypeOf<
      (offerId: string) => Promise<{ draft: StoryDraftView; readable: boolean } | { ended: true }>
    >();
    expectTypeOf<ReturnType<StoriesCalls["draft"]>>().toExtend<
      Awaited<ReturnType<AichanBridge["storyDraft"]>>
    >();
    expectTypeOf<AichanBridge["storySave"]>().toEqualTypeOf<
      (
        offerId: string,
        his: { goal?: string; fix?: string },
      ) => Promise<{ ok: true } | { ok: false; reason: string }>
    >();
    expectTypeOf<AichanBridge["storyLine"]>().toEqualTypeOf<
      (id: string) => Promise<{ text: string } | null>
    >();
    expectTypeOf<AichanBridge["storyCallbacksOff"]>().toEqualTypeOf<
      (id: string) => Promise<{ ok: boolean }>
    >();
    expectTypeOf<SettingsBridge["listStories"]>().toEqualTypeOf<
      () => Promise<{ stories: StoryView[]; readable: boolean }>
    >();
    expectTypeOf<SettingsBridge["editStory"]>().toEqualTypeOf<
      (id: string, his: { goal?: string; fix?: string }) => Promise<{ ok: boolean }>
    >();
    expectTypeOf<SettingsBridge["setStoryCallbacks"]>().toEqualTypeOf<
      (id: string, on: boolean) => Promise<{ ok: boolean }>
    >();
    expectTypeOf<SettingsBridge["deleteStory"]>().toEqualTypeOf<
      (id: string) => Promise<{ deleted: boolean }>
    >();
  });
});
