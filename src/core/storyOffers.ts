/**
 * C1 shared stories: the offers the build watch makes when a failure she told him about passes.
 *
 * An offer holds a draft built by code from what the watch saw, in memory only, until he saves it
 * or it ends: after 24 hours, or when 20 newer offers have pushed it out. Nothing here is written
 * to disk, raises a tell or reads the window: the card sends back only the offer id with his own
 * words, and the draft it names is the one held here (D-4, D-5).
 */
import { randomBytes } from "node:crypto";
import { wordsOfDraft, type StoriesStore, type StoryDraft } from "./storiesStore.ts";
import { listOfWords, type WordsKept } from "./wordsKept.ts";

/** How long an offer is held. */
export const STORY_OFFER_TTL_MS = 24 * 3_600_000;
/** The most offers held; the oldest goes first. */
export const MAX_STORY_OFFERS = 20;
/** What the card says when its offer is no longer held: expired, pushed out, or saved. */
export const STORY_OFFER_ENDED = "This offer has ended.";
/** What the card says when a save could not be written; the offer is kept for another try. */
export const STORY_SAVE_FAILED = "It didn't save. Try again.";

/** The saved stories and the offers made from them: one of each per runtime, read at each use. */
export interface Stories {
  store: StoriesStore;
  offers: StoryOffers;
}

export interface StoryOffersOptions {
  now?: () => number;
  max?: number;
  ttlMs?: number;
}

export class StoryOffers {
  private readonly now: () => number;
  private readonly max: number;
  private readonly ttlMs: number;
  /** By offer id, in the order they were made: the first is the oldest. */
  private readonly held = new Map<string, { draft: StoryDraft; madeAt: number }>();

  readonly words: WordsKept = listOfWords<[string, { draft: StoryDraft; madeAt: number }]>({
    all: () => {
      this.dropExpired();
      return [...this.held];
    },
    words: ([, { draft }]) => wordsOfDraft(draft),
    at: ([, { madeAt }]) => madeAt,
    remove: (gone) => {
      for (const [offerId] of gone) this.held.delete(offerId);
    },
  });

  constructor(options: StoryOffersOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.max = options.max ?? MAX_STORY_OFFERS;
    this.ttlMs = options.ttlMs ?? STORY_OFFER_TTL_MS;
  }

  /** Holds its own copy of the draft; answers the offer id the card carries. */
  create(draft: StoryDraft): string {
    this.dropExpired();
    const offerId = `offer-${randomBytes(9).toString("hex")}`;
    this.held.set(offerId, { draft: structuredClone(draft), madeAt: this.now() });
    for (const oldest of this.held.keys()) {
      if (this.held.size <= this.max) break;
      this.held.delete(oldest);
    }
    return offerId;
  }

  /** A copy of the draft, or null when the offer ended or never was. */
  get(offerId: string): StoryDraft | null {
    const entry = this.live(offerId);
    return entry ? structuredClone(entry.draft) : null;
  }

  /** The draft, which is no longer held; null when the offer ended or never was. */
  take(offerId: string): StoryDraft | null {
    const entry = this.live(offerId);
    if (!entry) return null;
    this.held.delete(offerId);
    return entry.draft;
  }

  private live(offerId: string): { draft: StoryDraft; madeAt: number } | null {
    this.dropExpired();
    return this.held.get(offerId) ?? null;
  }

  private dropExpired(): void {
    const now = this.now();
    for (const [offerId, entry] of this.held) {
      if (now - entry.madeAt >= this.ttlMs) this.held.delete(offerId);
    }
  }
}
