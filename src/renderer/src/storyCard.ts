import { isPlaceholderBranch } from "../../shared/branchPlaceholder.ts";
import type {
  AichanBridge,
  StoryDraftAnswer,
  StoryErrorItemView,
  StoryStepView,
} from "../../shared/ipc.ts";

/**
 * The review card (C1 shared stories): what a green-again card's "Save what fixed it" opens,
 * inline under the card. It shows the draft main holds, read-only but for his goal and fix, and
 * Save sends only the offer id and those two fields: main builds the story from the draft it
 * holds, never from anything the window sends (D-4). Every word from main is set as text.
 */

/** What the review card needs of the desktop app. */
export type StoryCardDeps = Pick<AichanBridge, "storyDraft" | "storySave">;

/** How a review card closed: saved, or put away with Not now (or Close on its ended line). */
export type StoryCardClose = "saved" | "closed";

/** What a review card tells the card it opened under. */
export interface StoryCardHooks {
  /** It saved, or he pressed Not now or Close: the caller takes the review card away. */
  close(how: StoryCardClose): void;
  /** It is drawn, the draft or the ended line: the caller brings it into view (R62). */
  drawn(): void;
}

/** The fix hint, shown as words under the fix and not only as a placeholder. */
const FIX_HINT = "Only what you know fixed it. Leave it empty if you're not sure.";
/** The store's and the offers' own words (storiesStore.ts, storyOffers.ts), as the card shows them. */
const OFFER_ENDED = "This offer has ended.";
const UNLOCK_TO_SAVE = "Unlock to save.";
const SAVE_FAILED = "It didn't save. Try again.";

/** The store keeps a goal or a fix to this many characters. */
const TEXT_MAX_CHARS = 200;

/** Ties each review card's fix to its hint for a screen reader. */
let hintsMade = 0;

/**
 * His goal and fix words per offer, so a card redrawn (her next reply, the log opening, a
 * take-back) keeps what he typed (R64). In this window's memory only; never stored or sent.
 */
const typed = new Map<string, { goal: string; fix: string }>();
/** As many as the offers held; the oldest goes first. */
const MAX_TYPED = 20;

function keepTyped(offerId: string, goal: string, fix: string): void {
  typed.set(offerId, { goal, fix });
  for (const oldest of typed.keys()) {
    if (typed.size <= MAX_TYPED) break;
    typed.delete(oldest);
  }
}

/** An item's words as a card shows them: the compiler's code first, when it has one (R44). */
export function itemWords(item: { code?: string; text: string }): string {
  return item.code ? `${item.code} ${item.text}` : item.text;
}

/** Where an item is, as shown: `file:line`, or `file:line:column`; null when it names no file. */
export function placeOf(item: StoryErrorItemView): string | null {
  if (item.file === undefined) return null;
  if (item.line === undefined) return item.file;
  const column = item.column === undefined ? "" : `:${item.column}`;
  return `${item.file}:${item.line}${column}`;
}

/** A step's time in his own time zone; what main sent, as it came, if it is not a time. */
function stepTime(at: string): string {
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) return at;
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function made<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function button(className: string, label: string): HTMLButtonElement {
  const pressed = made("button", `code-copy-btn ${className}`, label);
  pressed.type = "button";
  return pressed;
}

/** A read-only part: its label, then what it shows. */
function part(label: string, ...shown: HTMLElement[]): HTMLDivElement {
  const block = made("div", "story-part");
  block.append(made("p", "story-label", label), ...shown);
  return block;
}

function itemsList(items: readonly StoryErrorItemView[]): HTMLUListElement {
  const list = made("ul", "story-items");
  for (const item of items) {
    const row = made("li", "story-item");
    const place = placeOf(item);
    if (place !== null) row.append(made("code", "story-item-location", place));
    row.append(made("pre", "story-item-text", itemWords(item)));
    list.append(row);
  }
  return list;
}

function stepsList(steps: readonly StoryStepView[]): HTMLOListElement {
  const list = made("ol", "story-steps");
  for (const step of steps) {
    const row = made("li", "story-step");
    row.dataset["outcome"] = step.outcome;
    row.append(
      made("span", "story-step-time", stepTime(step.at)),
      made("span", "story-step-outcome", step.outcome),
    );
    // A branch the watch did not know ("-", "unknown") is no name to show (R68).
    if (!isPlaceholderBranch(step.branch)) {
      row.append(made("span", "story-step-branch", step.branch));
    }
    list.append(row);
  }
  return list;
}

/** The whole review card becomes the one line, with Close to put it away (R71). */
function showEnded(review: HTMLElement, close: (how: StoryCardClose) => void): void {
  const shut = button("story-close", "Close");
  shut.addEventListener("click", () => close("closed"));
  const actions = made("div", "story-actions");
  actions.append(shut);
  review.replaceChildren(made("p", "story-ended", OFFER_ENDED), actions);
}

/** The draft, the two fields that are his, and Save and Not now; answers the goal's input. */
function drawDraft(
  review: HTMLElement,
  offerId: string,
  answer: Extract<StoryDraftAnswer, { draft: unknown }>,
  deps: StoryCardDeps,
  close: (how: StoryCardClose) => void,
): HTMLInputElement {
  const { draft, readable } = answer;

  const goal = made("input", "story-goal");
  goal.type = "text";
  goal.maxLength = TEXT_MAX_CHARS;
  const kept = typed.get(offerId);
  goal.value = kept?.goal ?? draft.goal;
  const goalField = made("label", "story-part story-field");
  goalField.append(made("span", "story-label", "Goal"), goal);

  hintsMade += 1;
  const hint = made("p", "story-hint", FIX_HINT);
  hint.id = `story-fix-hint-${hintsMade}`;
  const fix = made("textarea", "story-fix");
  fix.maxLength = TEXT_MAX_CHARS;
  fix.rows = 2;
  fix.value = kept?.fix ?? "";
  const keep = (): void => keepTyped(offerId, goal.value, fix.value);
  goal.addEventListener("input", keep);
  fix.addEventListener("input", keep);
  fix.setAttribute("aria-describedby", hint.id);
  const fixField = made("label", "story-part story-field");
  fixField.append(made("span", "story-label", "What fixed it"), fix);

  const save = button("story-save", "Save");
  const notNow = button("story-not-now", "Not now");
  const status = made("span", "story-status");
  status.setAttribute("role", "status");
  if (!readable) {
    save.disabled = true;
    status.textContent = UNLOCK_TO_SAVE;
  }
  const actions = made("div", "story-actions");
  actions.append(save, notNow, status);

  save.addEventListener("click", () => {
    save.disabled = true;
    status.textContent = "";
    // His two fields as they stand, and nothing else: the store decides what he changed.
    deps.storySave(offerId, { goal: goal.value, fix: fix.value }).then(
      (saved) => {
        if (saved.ok) {
          typed.delete(offerId);
          close("saved");
          return;
        }
        if (saved.reason === OFFER_ENDED) {
          showEnded(review, close);
          return;
        }
        status.textContent = saved.reason;
        save.disabled = saved.reason === UNLOCK_TO_SAVE;
      },
      () => {
        status.textContent = SAVE_FAILED;
        save.disabled = false;
      },
    );
  });
  notNow.addEventListener("click", () => {
    typed.delete(offerId);
    close("closed");
  });

  review.replaceChildren(
    goalField,
    part("What was hard", itemsList(draft.items)),
    part("What happened", stepsList(draft.steps)),
    fixField,
    hint,
    part("When it comes back", made("p", "story-when", draft.when)),
    actions,
  );
  return goal;
}

/**
 * A review card for the offer `offerId`. It asks main for the draft and draws it when it comes;
 * an ended offer, or a call that fails, shows only "This offer has ended." and Close. Once it is
 * drawn, `hooks.drawn` brings it into view, then the goal takes his keys. `hooks.close` is called
 * once it saved or he pressed Not now or Close.
 */
export function storyCard(
  offerId: string,
  deps: StoryCardDeps,
  hooks: StoryCardHooks,
): HTMLElement {
  const review = made("div", "story-review");
  review.setAttribute("role", "group");
  review.setAttribute("aria-label", "Save what fixed it");
  const ended = (): void => {
    showEnded(review, (how) => hooks.close(how));
    hooks.drawn();
  };
  deps.storyDraft(offerId).then((answer) => {
    if (!("draft" in answer)) {
      typed.delete(offerId);
      ended();
      return;
    }
    const goal = drawDraft(review, offerId, answer, deps, (how) => hooks.close(how));
    hooks.drawn();
    // The caller has scrolled its card to it: focusing must not scroll anything itself.
    goal.focus({ preventScroll: true });
  }, ended);
  return review;
}
