import type { AichanBridge, DetailItem, IdeCanOpenAnswer } from "../../shared/ipc.ts";
import { itemWords, storyCard } from "./storyCard.ts";

/**
 * The card under her reply (8B-3b): what her tools read, word for word. Each item shows where it
 * is in code font, its exact words, Copy, and an "Open in …" button while an editor can open it.
 * Item text is tool output, so everything here is set as text, never as markup.
 *
 * Shared stories (C1): a fixed item is marked "Fixed", and a card whose fixed items carry an
 * offer has one "Save what fixed it", which opens the review card under it. An item that matched
 * a saved story shows the line main gives for it, with "Don't bring this up again".
 */

/**
 * What a card needs of the desktop app: the clipboard, the editor jump by id, and the story
 * calls for its offer and its callback lines.
 */
export type DetailCardDeps = Pick<
  AichanBridge,
  | "copyText"
  | "ideCanOpen"
  | "ideOpenLocation"
  | "storyDraft"
  | "storySave"
  | "storyLine"
  | "storyCallbacksOff"
>;

/** How long a refused open says why under its item. */
export const REFUSAL_SHOWN_MS = 4_000;

/** As long as the code blocks' Copy says "Copied". */
const COPIED_SHOWN_MS = 1_400;

/** Said for an open that failed with no reason from main (its call itself failed). */
const COULD_NOT_OPEN = "Her editor could not open that file.";

/** Said beside "Don't bring this up again" when it was refused or failed; settings says it too. */
const COULD_NOT_CHANGE = "Could not change that story.";

/** Each card on the page with jumps, and how it asks main again which of them can be opened. */
const askAgain = new WeakMap<Element, () => void>();

/** Each item on the page showing a story's line, and how it asks main for that line again. */
const askLineAgain = new WeakMap<Element, () => void>();

/** The button's words for the editor a session named. */
function openLabel(ide: string): string {
  if (ide === "vscode") return "Open in VS Code";
  if (ide === "rider") return "Open in Rider";
  return "Open in editor";
}

/** Where an item is, as shown: `file:line`, or `file:line:column`; null when it names no file. */
function locationOf(item: DetailItem): string | null {
  if (item.file === undefined) return null;
  if (item.line === undefined) return item.file;
  const column = item.column === undefined ? "" : `:${item.column}`;
  return `${item.file}:${item.line}${column}`;
}

/** What Copy puts on the clipboard: `file:line: words`, or the words alone when no file is named. */
function copiedText(item: DetailItem): string {
  const words = itemWords(item);
  if (item.file === undefined) return words;
  const at = item.line === undefined ? item.file : `${item.file}:${item.line}`;
  return `${at}: ${words}`;
}

function button(className: string, label: string): HTMLButtonElement {
  const made = document.createElement("button");
  made.type = "button";
  made.className = className;
  made.textContent = label;
  return made;
}

/** One item; its open button, when it has a jump, is kept in `opens` under that id. */
function itemElement(
  item: DetailItem,
  deps: DetailCardDeps,
  opens: Map<string, HTMLButtonElement>,
): HTMLLIElement {
  const row = document.createElement("li");
  row.className = "detail-item";
  if (item.severity !== undefined) row.dataset["severity"] = item.severity;
  const head = document.createElement("div");
  head.className = "detail-head";
  if (item.resolved === true) {
    row.dataset["resolved"] = "";
    const fixed = document.createElement("span");
    fixed.className = "detail-fixed";
    fixed.textContent = "Fixed";
    head.append(fixed);
  }
  const where = locationOf(item);
  if (where !== null) {
    const place = document.createElement("code");
    place.className = "detail-location";
    place.textContent = where;
    head.append(place);
  }
  const copy = button("code-copy-btn detail-copy", "Copy");
  copy.setAttribute("aria-label", where === null ? "Copy these words" : `Copy ${where}`);
  copy.addEventListener("click", () => {
    deps.copyText(copiedText(item));
    copy.textContent = "Copied";
    setTimeout(() => (copy.textContent = "Copy"), COPIED_SHOWN_MS);
  });
  head.append(copy);

  const words = document.createElement("pre");
  words.className = "detail-text";
  words.textContent = itemWords(item);
  row.append(head, words);
  if (item.storyId !== undefined) showStoryLine(row, words, item.storyId, deps);

  const { jumpId } = item;
  if (jumpId !== undefined) {
    // Shown once main says an editor can open it now.
    const open = button("code-copy-btn detail-open", "Open in editor");
    open.hidden = true;
    let refusal: HTMLParagraphElement | null = null;
    let refusalTimer: ReturnType<typeof setTimeout> | undefined;
    const refuse = (reason: string): void => {
      if (refusal === null) {
        refusal = document.createElement("p");
        refusal.className = "detail-refusal";
        refusal.setAttribute("role", "status");
      }
      refusal.textContent = reason;
      row.append(refusal);
      clearTimeout(refusalTimer);
      refusalTimer = setTimeout(() => refusal?.remove(), REFUSAL_SHOWN_MS);
    };
    open.addEventListener("click", () => {
      deps.ideOpenLocation(jumpId).then(
        (answer) => {
          if (!answer.ok) refuse(answer.reason);
        },
        () => refuse(COULD_NOT_OPEN),
      );
    });
    opens.set(jumpId, open);
    head.append(open);
  }
  return row;
}

/**
 * The line main gives for the saved story `storyId`, under the item's words, with "Don't bring
 * this up again" under it. It is asked for now; once shown, `refreshStoryLines` asks again, and
 * a null answer (or a call that fails) takes the line and its button away.
 */
function showStoryLine(
  row: HTMLLIElement,
  words: HTMLElement,
  storyId: string,
  deps: DetailCardDeps,
): void {
  let shown: { callback: HTMLDivElement; line: HTMLParagraphElement } | null = null;
  // Only the newest answer counts: a re-ask may pass one still on its way.
  let asked = 0;
  const drop = (): void => {
    asked += 1;
    shown?.callback.remove();
    shown = null;
    askLineAgain.delete(row);
  };
  const show = (text: string): void => {
    if (shown === null) {
      const callback = document.createElement("div");
      callback.className = "detail-callback";
      const line = document.createElement("p");
      line.className = "detail-callback-line";
      const off = button("code-copy-btn detail-callback-off", "Don't bring this up again");
      const actions = document.createElement("div");
      actions.className = "detail-callback-actions";
      actions.append(off);
      let said: HTMLSpanElement | null = null;
      // Refused or failed: the line stays, he can press again, and the card says so (R63).
      const couldNot = (): void => {
        off.disabled = false;
        if (said === null) {
          said = document.createElement("span");
          said.className = "detail-callback-status";
          said.setAttribute("role", "status");
          actions.append(said);
        }
        said.textContent = COULD_NOT_CHANGE;
      };
      off.addEventListener("click", () => {
        off.disabled = true;
        said?.remove();
        said = null;
        deps.storyCallbacksOff(storyId).then((answer) => {
          if (!answer.ok) {
            couldNot();
            return;
          }
          drop();
          // Her other cards showing this story's line ask again, and it goes from them too.
          refreshStoryLines(document);
        }, couldNot);
      });
      callback.append(line, actions);
      words.after(callback);
      shown = { callback, line };
      askLineAgain.set(row, ask);
    }
    shown.line.textContent = text;
  };
  const ask = (): void => {
    asked += 1;
    const ticket = asked;
    deps.storyLine(storyId).then(
      (answer) => {
        if (ticket !== asked) return;
        if (answer === null) drop();
        else show(answer.text);
      },
      () => {
        if (ticket === asked) drop();
      },
    );
  };
  ask();
}

/** Each open button as main answered: named for the editor that would open it, or hidden. */
function showOpens(opens: Map<string, HTMLButtonElement>, answer: IdeCanOpenAnswer): void {
  for (const [jumpId, open] of opens) {
    const editor = answer[jumpId] ?? null;
    open.hidden = editor === null;
    if (editor !== null) open.textContent = openLabel(editor.ide);
  }
}

/**
 * The card for one reply's items, for her balloon and for her log entry alike. `more` counts the
 * items her brain left out. Only items with a jump id are asked about, and only they get a button.
 */
export function detailCard(
  items: readonly DetailItem[],
  more: number,
  deps: DetailCardDeps,
): HTMLElement {
  // A group, not a landmark: the log can hold many cards.
  const card = document.createElement("div");
  card.className = "detail-card";
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", "Exact words from her tools");
  const list = document.createElement("ol");
  list.className = "detail-items";
  const opens = new Map<string, HTMLButtonElement>();
  list.append(...items.map((item) => itemElement(item, deps, opens)));
  card.append(list);
  if (more > 0) {
    const rest = document.createElement("p");
    rest.className = "detail-more";
    rest.textContent = `and ${more} more`;
    card.append(rest);
  }
  // Every fixed item of a green-again card shares one offer: one button for the card.
  const offerId = items.find(
    (item) => item.resolved === true && item.offerId !== undefined,
  )?.offerId;
  if (offerId !== undefined) card.append(offerFoot(card, offerId, deps));
  if (opens.size > 0) {
    // Only the newest answer counts: an editor may come or go while one is on its way.
    let asked = 0;
    const ask = (): void => {
      asked += 1;
      const ticket = asked;
      deps.ideCanOpen([...opens.keys()]).then(
        (answer) => {
          if (ticket === asked) showOpens(opens, answer);
        },
        () => {
          if (ticket === asked) showOpens(opens, {});
        },
      );
    };
    askAgain.set(card, ask);
    ask();
  }
  return card;
}

/**
 * The card's "Save what fixed it". It opens the review card under the card, once: a press while
 * one is open does nothing. Saved, the button becomes "Saved.", and so does every other copy of
 * the offer's button in her window (R71).
 */
interface OpenReviewEntry {
  el: HTMLElement;
  close: () => void;
}
const openReviewsByOffer = new Map<string, Set<OpenReviewEntry>>();

function pruneDisconnectedReviews(offerId?: string): void {
  const ids = offerId !== undefined ? [offerId] : [...openReviewsByOffer.keys()];
  for (const id of ids) {
    const set = openReviewsByOffer.get(id);
    if (!set) continue;
    for (const entry of [...set]) {
      if (!entry.el.isConnected) set.delete(entry);
    }
    if (set.size === 0) openReviewsByOffer.delete(id);
  }
}

function offerFoot(card: HTMLElement, offerId: string, deps: DetailCardDeps): HTMLDivElement {
  const foot = document.createElement("div");
  foot.className = "detail-offer";
  const save = button("code-copy-btn detail-offer-save", "Save what fixed it");
  // The offer's id, never his words: a save from another copy finds this button by it.
  save.dataset["offerId"] = offerId;
  let review: HTMLElement | null = null;
  let reviewEntry: OpenReviewEntry | null = null;
  const unregisterReview = (): void => {
    if (!reviewEntry) return;
    const set = openReviewsByOffer.get(offerId);
    if (set) {
      set.delete(reviewEntry);
      if (set.size === 0) openReviewsByOffer.delete(offerId);
    }
    reviewEntry = null;
  };
  save.addEventListener("click", () => {
    if (review !== null && review.isConnected) return;
    if (review !== null) {
      review = null;
      unregisterReview();
    }
    pruneDisconnectedReviews();
    const opened = storyCard(offerId, deps, {
      drawn: () => scrollCardTo(card, opened),
      close: (how) => {
        opened.remove();
        if (review === opened) {
          review = null;
          unregisterReview();
        }
        if (how !== "saved") return;
        // A save that answers after Not now still saved: no other review of the offer stays open.
        review?.remove();
        review = null;
        unregisterReview();
        const saved = document.createElement("span");
        saved.className = "detail-saved";
        saved.setAttribute("role", "status");
        saved.textContent = "Saved.";
        save.replaceWith(saved);
        markOfferSaved(offerId);
      },
    });
    opened.dataset["offerId"] = offerId;
    review = opened;
    reviewEntry = {
      el: opened,
      close: () => {
        if (review === opened) {
          opened.remove();
          review = null;
        }
        unregisterReview();
      },
    };
    let set = openReviewsByOffer.get(offerId);
    if (!set) {
      set = new Set();
      openReviewsByOffer.set(offerId, set);
    }
    set.add(reviewEntry);
    card.append(opened);
  });
  foot.append(save);
  return foot;
}

/**
 * The offer `offerId` was saved from one copy of its card: every other copy's button in her
 * window, in her balloon and her log alike, becomes a disabled "Saved." (R71), and any other
 * already-open review card for the same offer closes so Save cannot re-submit a taken offer.
 */
function markOfferSaved(offerId: string): void {
  pruneDisconnectedReviews();
  const entries = openReviewsByOffer.get(offerId);
  if (entries) {
    for (const entry of [...entries]) entry.close();
  }
  for (const reviewEl of document.querySelectorAll<HTMLElement>(".story-review")) {
    if (reviewEl.dataset["offerId"] === offerId) reviewEl.remove();
  }
  for (const other of document.querySelectorAll<HTMLButtonElement>(".detail-offer-save")) {
    if (other.dataset["offerId"] !== offerId) continue;
    other.textContent = "Saved.";
    other.disabled = true;
  }
}

/**
 * Brings `review` into view by scrolling the card, the element that scrolls (at most 40% of her
 * window), and nothing around it: a window or a panel around her card is never moved (R62). The
 * card is the review card's offset parent (style.css), so its offsetTop is its place in the
 * card's content. A review card already wholly in view stays where it is.
 */
function scrollCardTo(card: HTMLElement, review: HTMLElement): void {
  const top = review.offsetTop;
  const inView =
    top >= card.scrollTop && top + review.offsetHeight <= card.scrollTop + card.clientHeight;
  if (!inView) card.scrollTop = top;
}

/** An editor came or went: every card in `root` asks main again which items it can open. */
export function refreshDetailCards(root: ParentNode): void {
  for (const card of root.querySelectorAll(".detail-card")) askAgain.get(card)?.();
}

/**
 * Her window has his attention again, or he just turned a story's callbacks off: every story
 * line shown in `root` asks main again. A null answer takes it away; a new text replaces it.
 */
export function refreshStoryLines(root: ParentNode): void {
  for (const row of root.querySelectorAll(".detail-item")) askLineAgain.get(row)?.();
}
