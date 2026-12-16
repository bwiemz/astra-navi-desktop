/**
 * C1 shared stories in desktop main: her main window's calls on a card's story offer and on a
 * saved story's line, and the one route every stories call in main takes.
 *
 * A call runs in process, through the shared `createStoriesCalls`, when the daemon runs inside
 * the app and has its stories; otherwise it goes to the attached daemon's `stories.*` calls
 * (R34), the choice companionSoulIpc makes for the scrapbook. Every id and every text is checked
 * here before it goes on (R41), and only named fields are sent on (R37). Her window only ever
 * sends an offer id or a story id with his own words: never an item, a step or a project path.
 */
import { ipcMain } from "electron";
import { STORY_OFFER_ENDED, STORY_SAVE_FAILED, type Stories } from "../core/storyOffers.ts";
import type { StoriesCalls, StoryText } from "../daemon/handlers/storiesHandlers.ts";
import type { StoryDraftAnswer, StoryDraftView, StorySaveResult } from "../shared/ipc.ts";
import type { StoryView } from "../shared/settings.ts";

/** The daemon's stories when it runs inside the app, and the shared calls over them (R34). */
export interface StoriesAccess {
  /** Null when main is attached to a daemon, or still starting. */
  get(): Stories | null;
  /** `createStoriesCalls(get)`, built once in desktop main. */
  calls: StoriesCalls;
}

/** What main asks of an attached daemon. */
export interface StoriesRemote {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

export interface StoriesRouteDeps {
  stories?: StoriesAccess;
  attachedClient?: () => StoriesRemote | null;
}

/** Longer than any story id the store or offer id the offers make. */
export const MAX_STORY_ID_CHARS = 128;
/** His text crossing from a window; the store cuts a goal or a fix to 200 anyway. */
export const MAX_STORY_TEXT_CHARS = 2_000;

const STILL_STARTING = "Stories are unavailable while Astra is still starting.";

/** A story id or an offer id as a window may send one. */
export function isStoryId(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length > 0 && raw.length <= MAX_STORY_ID_CHARS;
}

/**
 * His goal and fix from what a window sent. A field that is not a string is left out; null
 * refuses the call when either is longer than `MAX_STORY_TEXT_CHARS`.
 */
export function storyTextOf(raw: unknown): StoryText | null {
  const sent = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const text: StoryText = {};
  for (const name of ["goal", "fix"] as const) {
    const value = sent[name];
    if (typeof value !== "string") continue;
    if (value.length > MAX_STORY_TEXT_CHARS) return null;
    text[name] = value;
  }
  return text;
}

/** His two fields by name, so nothing else rides along to the daemon. */
function namedText(his: StoryText): StoryText {
  return {
    ...(his.goal !== undefined ? { goal: his.goal } : {}),
    ...(his.fix !== undefined ? { fix: his.fix } : {}),
  };
}

/** The stories calls desktop main makes, each in process or on the attached daemon. */
export interface MainStoriesCalls {
  draft(offerId: string): Promise<StoryDraftAnswer>;
  save(offerId: string, his: StoryText): Promise<StorySaveResult>;
  update(id: string, his: StoryText): Promise<{ ok: boolean }>;
  callbacks(id: string, off: boolean): Promise<{ ok: boolean }>;
  delete(id: string): Promise<{ deleted: boolean }>;
  line(id: string): Promise<{ text: string } | null>;
  list(): Promise<{ stories: StoryView[]; readable: boolean }>;
}

/**
 * The route for every stories call: in process when the daemon's stories are here, else the
 * attached daemon. With neither, a read answers as no store does (ended, null, or nothing
 * readable) and a write throws, as the scrapbook's do while she is starting.
 */
export function mainStoriesCalls(deps: StoriesRouteDeps): MainStoriesCalls {
  const here = (): StoriesCalls | null => (deps.stories?.get() ? deps.stories.calls : null);
  const remote = (): StoriesRemote | null => deps.attachedClient?.() ?? null;
  /** A read on the attached daemon: null with none, or when the link fails (fail closed). */
  const read = async <T>(method: string, params: Record<string, unknown>): Promise<T | null> => {
    const client = remote();
    return client ? client.call<T | null>(method, params).catch(() => null) : null;
  };
  /** A write on the attached daemon; with none, she is still starting. */
  const write = async <T>(method: string, params: Record<string, unknown>): Promise<T | null> => {
    const client = remote();
    if (!client) throw new Error(STILL_STARTING);
    return client.call<T | null>(method, params);
  };

  return {
    async draft(offerId) {
      const calls = here();
      if (calls) {
        const answer = calls.draft({ offerId });
        return "draft" in answer
          ? { draft: answer.draft, readable: answer.readable }
          : { ended: true };
      }
      // By name, and readable only on the daemon's own yes: anything else can't be saved (R48).
      const answer = await read<{ draft?: StoryDraftView; readable?: unknown }>("stories.draft", {
        offerId,
      });
      const draft = answer?.draft;
      return draft !== null && typeof draft === "object" && !Array.isArray(draft)
        ? { draft, readable: answer?.readable === true }
        : { ended: true };
    },
    async save(offerId, his) {
      const calls = here();
      // The reason is the store's or the daemon's own words, passed on unchanged (R42).
      if (calls) {
        const saved = await calls.save({ offerId, ...namedText(his) });
        return saved.ok ? { ok: true } : { ok: false, reason: saved.reason };
      }
      const saved = await write<{ ok?: unknown; reason?: unknown }>("stories.save", {
        offerId,
        ...namedText(his),
      });
      if (saved?.ok === true) return { ok: true };
      return {
        ok: false,
        reason: typeof saved?.reason === "string" ? saved.reason : STORY_SAVE_FAILED,
      };
    },
    async update(id, his) {
      const calls = here();
      if (calls) return calls.update({ id, ...namedText(his) });
      const answer = await write<{ ok?: unknown }>("stories.update", { id, ...namedText(his) });
      return { ok: answer?.ok === true };
    },
    async callbacks(id, off) {
      const calls = here();
      if (calls) return calls.callbacks({ id, off });
      const answer = await write<{ ok?: unknown }>("stories.callbacks", { id, off });
      return { ok: answer?.ok === true };
    },
    async delete(id) {
      const calls = here();
      if (calls) return calls.delete({ id });
      const answer = await write<{ deleted?: unknown }>("stories.delete", { id });
      return { deleted: answer?.deleted === true };
    },
    async line(id) {
      const calls = here();
      if (calls) return calls.line({ id });
      const text = (await read<{ text?: unknown }>("stories.line", { id }))?.text;
      return typeof text === "string" ? { text } : null;
    },
    async list() {
      const calls = here();
      if (calls) return calls.list();
      const answer = await read<{ stories?: StoryView[]; readable?: unknown }>("stories.list", {});
      const stories = answer?.stories;
      return Array.isArray(stories)
        ? { stories, readable: answer?.readable === true }
        : { stories: [], readable: false };
    },
  };
}

export interface StoriesIpcDeps extends StoriesRouteDeps {
  /** Her own window: the only one these channels answer (R38). */
  fromMainWindow(event: Electron.IpcMainInvokeEvent): boolean;
  assertDataUnlocked(actionLabel: string): void;
}

/**
 * Her main window's story channels. Each checks for itself that the call is from her window, as
 * the IDE bridge's jump channels do; a write checks the lock next, before anything else (R36).
 */
export function registerStoriesIpc(deps: StoriesIpcDeps): void {
  const stories = mainStoriesCalls(deps);

  ipcMain.handle("stories:draft", async (event, offerId: unknown): Promise<StoryDraftAnswer> => {
    if (!deps.fromMainWindow(event)) throw new Error("Not allowed from here.");
    return isStoryId(offerId) ? stories.draft(offerId) : { ended: true };
  });

  ipcMain.handle(
    "stories:save",
    async (event, offerId: unknown, his: unknown): Promise<StorySaveResult> => {
      if (!deps.fromMainWindow(event)) throw new Error("Not allowed from here.");
      deps.assertDataUnlocked("saving a story");
      // An offer id that could not be one names no held offer, as an unknown one does.
      if (!isStoryId(offerId)) return { ok: false, reason: STORY_OFFER_ENDED };
      const text = storyTextOf(his);
      if (!text) return { ok: false, reason: STORY_SAVE_FAILED };
      return stories.save(offerId, text);
    },
  );

  ipcMain.handle("stories:line", async (event, id: unknown): Promise<{ text: string } | null> => {
    if (!deps.fromMainWindow(event)) throw new Error("Not allowed from here.");
    return isStoryId(id) ? stories.line(id) : null;
  });

  ipcMain.handle("stories:callbacks-off", async (event, id: unknown): Promise<{ ok: boolean }> => {
    if (!deps.fromMainWindow(event)) throw new Error("Not allowed from here.");
    deps.assertDataUnlocked("turning off a story's callbacks");
    return isStoryId(id) ? stories.callbacks(id, true) : { ok: false };
  });
}
