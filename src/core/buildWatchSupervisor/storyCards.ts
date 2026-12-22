import type { DetailItem } from "../../shared/ipc.ts";
import type { PendingTell } from "../buildWatchPolicy.ts";
import type { Commitment } from "../commitments.ts";
import { buildName, errorSignature } from "../stories.ts";
import type { StoriesStore, StoryDraft, StoryErrorItem } from "../storiesStore.ts";
import type { Stories } from "../storyOffers.ts";
import type { StoryCard } from "./types.ts";

/**
 * What a raised tell's card carries (C1). A failure card carries its item, with the id of the
 * newest saved story it matches; a green-again card for a told chain carries the items that
 * passed, with one offer to save what fixed them. The tell's words and key are never touched
 * (A4). A fault here is warned about without its text, and the card is the one it was before
 * stories (R22).
 */
export function buildStoryCard(
  c: Commitment,
  tell: PendingTell,
  getStories?: () => Stories | null,
): StoryCard {
  const plain: StoryCard =
    tell.reason === "failure" && tell.detail ? { detail: [tell.detail] } : {};
  if (tell.reason !== "failure" && tell.reason !== "green_again") return plain;
  try {
    const stories = getStories?.() ?? null;
    if (!stories) return plain;
    if (tell.reason === "green_again") return offerCard(c, tell, stories) ?? plain;
    const { detail: item, lineage } = tell;
    const signature = item ? errorSignature(item) : null;
    if (!item || !lineage || signature === null) return plain;
    const root = c.subject.projectDir;
    const storyId = stories.store.match({ root, target: lineage.target, signature });
    if (storyId === null) return plain;
    return {
      detail: [{ ...item, storyId }],
      callback: { store: stories.store, storyId, run: lineage.run },
    };
  } catch {
    console.warn(
      "[build-watch] could not check the saved stories; the tell goes out without them",
    );
    return plain;
  }
}

/**
 * After the raise. A card that was told and named a story notes the callback, without the tell
 * waiting for it, and answers the story's id for the delivery record (R20). An offer whose
 * card was not told is taken back.
 */
export function settleStoryCardImpl(
  c: Commitment,
  card: StoryCard,
  delivered: boolean,
): string | undefined {
  if (!delivered) {
    try {
      if (card.offer) card.offer.offers.take(card.offer.offerId);
    } catch {
      console.warn("[build-watch] could not take back a story offer");
    }
    return undefined;
  }
  if (!card.callback) return undefined;
  const { store, storyId, run } = card.callback;
  void Promise.resolve()
    .then(() => store.noteCallback(storyId, { watchId: c.id, run }))
    .catch(() => {
      console.warn("[build-watch] could not note a story callback");
    });
  return storyId;
}

/** A green-again card with an offer: the items that passed, each resolved and naming the offer. */
function offerCard(c: Commitment, tell: PendingTell, stories: Stories): StoryCard | null {
  const draft = storyDraftOf(c, tell, stories.store);
  if (!draft) return null;
  const offerId = stories.offers.create(draft);
  return {
    detail: (tell.fixed?.items ?? []).map((item): DetailItem => ({
      ...item,
      resolved: true,
      offerId,
    })),
    offer: { offers: stories.offers, offerId },
  };
}

/**
 * The draft a green-again card offers, built by code from the chain's log, the watch's subject and
 * the tell's lineage, never from the window (R19). Null when no offer is made: a chain with no log
 * or no items, the project excluded now, a store that can't be read, no item with a signature, or
 * a story that already covers one of them (D-11).
 */
function storyDraftOf(c: Commitment, tell: PendingTell, store: StoriesStore): StoryDraft | null {
  const { fixed } = tell;
  const run = tell.lineage?.run;
  if (!fixed || fixed.items.length === 0 || run === undefined) return null;
  const root = c.subject.projectDir;
  // Readability is asked before the overlap: an unreadable store answers "no overlap" (R18).
  if (store.excludesProject(root) || !store.canRead()) return null;
  const signatures = [
    ...new Set(
      fixed.items
        .map((item) => errorSignature(item))
        .filter((signature): signature is string => signature !== null),
    ),
  ];
  if (signatures.length === 0) return null;
  const match = { root, target: fixed.target, signatures };
  if (store.hasOverlap(match)) return null;
  const iso = (ms: number): string => new Date(ms).toISOString();
  const passedAt = iso(fixed.passedAt);
  return {
    goal: `the ${buildName(c.subject.projectName, fixed.target)} build`,
    items: fixed.items.map(storyItemOf),
    redForMs: fixed.passedAt - fixed.startedAt,
    failedRuns: fixed.failedRuns,
    steps: [
      ...fixed.steps.map((step) => ({
        at: iso(step.at),
        outcome: "failed" as const,
        branch: step.branch,
      })),
      { at: passedAt, outcome: "passed", branch: fixed.branch },
    ],
    evidence: {
      project: c.subject.projectName,
      target: fixed.target,
      branch: fixed.branch,
      run,
      passedAt,
    },
    match,
  };
}

/** An item as a story keeps it: no absolute path, root, jump id or story field (R19). */
function storyItemOf(item: DetailItem): StoryErrorItem {
  return {
    ...(item.code !== undefined ? { code: item.code } : {}),
    ...(item.file !== undefined ? { file: item.file } : {}),
    ...(item.line !== undefined ? { line: item.line } : {}),
    ...(item.column !== undefined ? { column: item.column } : {}),
    text: item.text,
  };
}
