/**
 * C1 shared stories: the calls the window and settings make on his saved stories and on the
 * offers the build watch made.
 *
 * `createStoriesCalls` is their one implementation. The daemon's `stories.*` handlers only read
 * their params and call it, and desktop main calls it in-process when the daemon runs inside it
 * (R2), so this module imports nothing from the daemon.
 *
 * A caller only ever sends an offer id or a story id, with his own words. The draft a save keeps
 * is the one the offers hold, never anything sent (A6, D-4), and no part of a story's match key
 * (its project folder and its error signatures) is ever answered (R25).
 */
import { whenWords } from "../../core/stories.ts";
import { STORIES_LOCKED_REASON, type StoryDraft, type StoryView } from "../../core/storiesStore.ts";
import { STORY_OFFER_ENDED, STORY_SAVE_FAILED, type Stories } from "../../core/storyOffers.ts";

/** A draft as the review card shows it: no match key, and the words for when it comes back. */
export type StoryDraftView = Omit<StoryDraft, "match"> & { when: string };

/** His two text fields. A field he did not send is left out. */
export interface StoryText {
  goal?: string;
  fix?: string;
}

export type StorySaveAnswer = { ok: true; id: string } | { ok: false; reason: string };

export interface StoriesCalls {
  /** `readable` is whether the store can read now: false is "Unlock to save." on the card (R48). */
  draft(params: {
    offerId: string;
  }): { draft: StoryDraftView; readable: boolean } | { ended: true };
  save(params: { offerId: string } & StoryText): Promise<StorySaveAnswer>;
  update(params: { id: string } & StoryText): Promise<{ ok: boolean }>;
  callbacks(params: { id: string; off: boolean }): Promise<{ ok: boolean }>;
  delete(params: { id: string }): Promise<{ deleted: boolean }>;
  line(params: { id: string }): { text: string } | null;
  list(): { stories: StoryView[]; readable: boolean };
  /** "Forget today": how many stories went. */
  forgetSince(sinceMs: number): Promise<number>;
  /**
   * Clear-all: true once no story is left, for an empty store too; false while their file can't
   * be opened, or when there is no store.
   */
  clear(): Promise<boolean>;
}

/** Only his text: a goal or a fix that is not a string is as if he did not send it. */
function textOf(goal: unknown, fix: unknown): StoryText {
  return {
    ...(typeof goal === "string" ? { goal } : {}),
    ...(typeof fix === "string" ? { fix } : {}),
  };
}

/**
 * The calls over the stories `get` answers at each call (the runtime's `getStories()`); with
 * none, every call answers as locked or empty (R26). An empty id is refused.
 */
export function createStoriesCalls(get: () => Stories | null): StoriesCalls {
  // One save at a time per offer: a second Save while the first is under way gets its answer,
  // so a double press never keeps the same story twice.
  const saving = new Map<string, Promise<StorySaveAnswer>>();

  const saveOnce = async (offerId: string, his: StoryText): Promise<StorySaveAnswer> => {
    let saved: StorySaveAnswer | null = null;
    try {
      const stories = get();
      if (!stories) return { ok: false, reason: STORIES_LOCKED_REASON };
      const draft = stories.offers.get(offerId);
      if (!draft) return { ok: false, reason: STORY_OFFER_ENDED };
      // Excluded since the offer: no new memory of that project, not a hidden one (R32).
      if (stories.store.excludesProject(draft.match.root)) {
        stories.offers.take(offerId);
        return { ok: false, reason: STORY_OFFER_ENDED };
      }
      saved = await stories.store.add(draft, his);
      // Taken only once it is saved: "Delete a story first." or "Unlock to save." leaves the
      // offer for another try (R27).
      if (saved.ok) stories.offers.take(offerId);
      return saved;
    } catch {
      // A save never fails the call, and the offer stays for another try (R33). The error is not
      // logged: a write error can quote what was being written.
      console.warn("[stories] a story could not be saved; its offer is kept");
      return saved?.ok ? saved : { ok: false, reason: STORY_SAVE_FAILED };
    }
  };

  return {
    draft({ offerId }) {
      const stories = get();
      const draft = stories?.offers.get(offerId) ?? null;
      if (!stories || !draft) return { ended: true };
      // Excluded since the offer: a card opened now shows none of that project's errors (R32).
      if (stories.store.excludesProject(draft.match.root)) {
        stories.offers.take(offerId);
        return { ended: true };
      }
      // Field by field, so nothing of the match key leaves, nor a field added to drafts later.
      const { goal, items, redForMs, failedRuns, steps, evidence } = draft;
      const when = whenWords(evidence.project, evidence.target);
      return {
        draft: { goal, items, redForMs, failedRuns, steps, evidence, when },
        readable: stories.store.canRead(),
      };
    },
    save({ offerId, goal, fix }) {
      const under = saving.get(offerId);
      if (under) return under;
      const answer = saveOnce(offerId, textOf(goal, fix)).finally(() => saving.delete(offerId));
      saving.set(offerId, answer);
      return answer;
    },
    async update({ id, goal, fix }) {
      const his = textOf(goal, fix);
      const store = get()?.store;
      if (!store || id === "" || (his.goal === undefined && his.fix === undefined)) {
        return { ok: false };
      }
      return { ok: await store.editText(id, his) };
    },
    async callbacks({ id, off }) {
      const store = get()?.store;
      if (!store || id === "") return { ok: false };
      return { ok: await store.setCallbacksOff(id, off) };
    },
    async delete({ id }) {
      const store = get()?.store;
      if (!store || id === "") return { deleted: false };
      return { deleted: await store.delete(id) };
    },
    line({ id }) {
      const text = id === "" ? null : (get()?.store.line(id) ?? null);
      return text === null ? null : { text };
    },
    list() {
      const store = get()?.store;
      if (!store) return { stories: [], readable: false };
      return { stories: store.listForSettings(), readable: store.canRead() };
    },
    async forgetSince(sinceMs) {
      return (await get()?.store.forgetSince(sinceMs)) ?? 0;
    },
    async clear() {
      return (await get()?.store.clear()) ?? false;
    },
  };
}

/** A daemon call's handler. It reads only its params. */
export type StoriesRpcHandler = (params: Record<string, unknown>) => unknown;

/** An id as the companion handlers read one: anything but a string is "" and refused. */
function idParam(params: Record<string, unknown>, name: "id" | "offerId"): string {
  const value = params[name];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * The daemon's `stories.*` calls, spread into the companion handlers' map. They read their
 * params and nothing more: a save reads the offer id, the goal and the fix, and no other param.
 */
export function storiesHandlers(calls: StoriesCalls): Record<string, StoriesRpcHandler> {
  return {
    "stories.draft": (params) => calls.draft({ offerId: idParam(params, "offerId") }),
    "stories.save": (params) =>
      calls.save({ offerId: idParam(params, "offerId"), ...textOf(params["goal"], params["fix"]) }),
    "stories.update": (params) =>
      calls.update({ id: idParam(params, "id"), ...textOf(params["goal"], params["fix"]) }),
    "stories.callbacks": (params) => {
      const off = params["off"];
      if (typeof off !== "boolean") return { ok: false };
      return calls.callbacks({ id: idParam(params, "id"), off });
    },
    "stories.delete": (params) => calls.delete({ id: idParam(params, "id") }),
    "stories.line": (params) => calls.line({ id: idParam(params, "id") }),
    "stories.list": () => calls.list(),
  };
}
