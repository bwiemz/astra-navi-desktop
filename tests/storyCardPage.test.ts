import { readFile } from "node:fs/promises";
import type {
  Element,
  HTMLButtonElement,
  HTMLElement,
  HTMLInputElement,
  HTMLTextAreaElement,
} from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STORIES_LOCKED_REASON } from "../src/core/storiesStore.ts";
import { STORY_OFFER_ENDED, STORY_SAVE_FAILED } from "../src/core/storyOffers.ts";
import type {
  BrainEvent,
  DetailItem,
  StoryDraftAnswer,
  StoryDraftView,
  StorySaveResult,
} from "../src/shared/ipc.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

/**
 * The review card a green-again card opens (C1 shared stories), on her real page
 * (`tests/helpers/rendererHarness.ts`): "Save what fixed it" opens it inline under the card; it
 * shows the draft main holds, read-only but for the goal and the fix; Save sends only the offer
 * id and those two fields; and every answer main gives is shown as text.
 */

const MODEL = { url: "astra-model://model/1/test-character.pmx", hash: "storycard1234567" };

const OFFER = "offer-1";
const FIX_HINT = "Only what you know fixed it. Leave it empty if you're not sure.";
const SAVE_OFFER = "Save what fixed it";

const FIXED: DetailItem[] = [
  {
    source: "build",
    file: "Source/Inv.cpp",
    line: 142,
    code: "C2065",
    text: "'FInventorySlot': undeclared identifier",
    severity: "error",
    resolved: true,
    offerId: OFFER,
  },
  {
    source: "build",
    file: "Source/Bag.cpp",
    line: 9,
    text: "'Count': is not a member of 'FBag'",
    severity: "error",
    resolved: true,
    offerId: OFFER,
  },
];

const DRAFT: StoryDraftView = {
  goal: "get the Orbit Editor building",
  items: [
    {
      code: "C2065",
      file: "Source/Inv.cpp",
      line: 142,
      text: "'FInventorySlot': undeclared identifier",
    },
    { text: "Expected 3 slots, got 2" },
  ],
  redForMs: 40 * 60_000,
  failedRuns: 2,
  steps: [
    { at: "2026-12-15T13:02:00.000Z", outcome: "failed", branch: "feat/ui" },
    { at: "2026-12-15T13:20:00.000Z", outcome: "failed", branch: "feat/ui" },
    { at: "2026-12-15T13:42:00.000Z", outcome: "passed", branch: "main" },
  ],
  evidence: {
    project: "Orbit",
    target: "Editor",
    branch: "main",
    run: "run-3",
    passedAt: "2026-12-15T13:42:00.000Z",
  },
  when: "When the Orbit Editor build fails with one of these errors again. The branch and the toolchain don't matter.",
};

let page: CompanionPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  if (!closing) return;
  // The page looks for `#tool-receipts` and makes it when it is not there, by design.
  const missing = closing.missingIds.filter((id) => id !== "tool-receipts");
  await closing.close();
  expect(missing).toEqual([]);
});

async function open(): Promise<CompanionPage> {
  const companion = await openCompanionPage({
    model: MODEL,
    seed: async ({ config }) => {
      await config.update({ noticeShown: true });
    },
  });
  page = companion;
  return companion;
}

function brain(companion: CompanionPage, event: BrainEvent): void {
  companion.push("brain:event", event);
}

/** Her reply `id`, with its card of fixed items, as desktop main sends a green-again tell. */
async function fixedCard(
  companion: CompanionPage,
  id: string,
  items: DetailItem[] = FIXED,
): Promise<void> {
  brain(companion, {
    type: "status",
    state: "thinking",
    spoken: false,
    initiated: true,
    reply: id,
  });
  brain(companion, { type: "reply-start" });
  brain(companion, { type: "text", delta: "It builds again." });
  brain(companion, { type: "reply-end" });
  brain(companion, { type: "detail", reply: id, items, more: 0 });
  brain(companion, { type: "status", state: "idle" });
  await companion.settle();
}

/** Main's answer to `stories:draft`, as it is at each call. */
function drafts(companion: CompanionPage, answer: () => StoryDraftAnswer): void {
  companion.electron.invokeHandlers.set("stories:draft", () => answer());
}

/** Main's answer to `stories:save`, as it is at each call. */
function saves(companion: CompanionPage, answer: () => StorySaveResult): void {
  companion.electron.invokeHandlers.set("stories:save", () => answer());
}

function liveCard(companion: CompanionPage): HTMLElement {
  return companion.query<HTMLElement>("#balloon .detail-card");
}

function reviews(companion: CompanionPage): HTMLElement[] {
  return companion.queryAll<HTMLElement>("#balloon .story-review");
}

/** Presses her balloon card's "Save what fixed it" and finds the review card it opened. */
async function openReview(companion: CompanionPage): Promise<HTMLElement> {
  companion.click(companion.button(SAVE_OFFER, "balloon"));
  await companion.settle();
  const [review, ...more] = reviews(companion);
  if (!review || more.length > 0) throw new Error("Expected one review card in her balloon.");
  return review;
}

function goalOf(review: HTMLElement): HTMLInputElement {
  return review.querySelector<HTMLInputElement>("input.story-goal") ?? fail("goal");
}

function fixOf(review: HTMLElement): HTMLTextAreaElement {
  return review.querySelector<HTMLTextAreaElement>("textarea.story-fix") ?? fail("fix");
}

function statusOf(review: HTMLElement): string {
  return review.querySelector(".story-actions .story-status")?.textContent ?? "";
}

function fail(what: string): never {
  throw new Error(`The review card has no ${what} field.`);
}

/** The ended line's only control is its Close (R71). */
function onlyClose(review: HTMLElement): boolean {
  const controls = [...review.querySelectorAll("button, input, textarea")];
  return controls.length === 1 && controls[0]?.textContent === "Close";
}

/** Each element's words, in order. */
function texts(root: HTMLElement, selector: string): string[] {
  return [...root.querySelectorAll(selector)].map((element) => element.textContent ?? "");
}

/** A step's time as the card shows it: his local time. */
function localTime(at: string): string {
  return new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

describe("the review card (C1)", () => {
  it(
    "the review card shows the draft read-only except goal and fix; fix starts empty with the hint",
    async () => {
      const companion = await open();
      drafts(companion, () => ({ draft: DRAFT, readable: true }));
      await fixedCard(companion, "r1");
      const review = await openReview(companion);

      expect(companion.calls("stories:draft").map((call) => call.args)).toEqual([[OFFER]]);
      // Inline, under the card's items: not a window of its own.
      expect(review.closest(".detail-card")).toBe(liveCard(companion));
      expect(review.previousElementSibling?.classList.contains("detail-offer")).toBe(true);

      const text = companion.text(review);
      for (const label of [
        "Goal",
        "What was hard",
        "What happened",
        "What fixed it",
        "When it comes back",
      ]) {
        expect(text).toContain(label);
      }
      // Only the goal and the fix can be changed, and only to 200 characters.
      expect(review.querySelectorAll("input, textarea, select, [contenteditable]")).toHaveLength(2);
      const goal = goalOf(review);
      expect(goal.value).toBe(DRAFT.goal);
      expect(goal.maxLength).toBe(200);
      expect(goal.readOnly || goal.disabled).toBe(false);
      const fix = fixOf(review);
      expect(fix.value).toBe("");
      expect(fix.maxLength).toBe(200);
      // The hint is words he can read, not only a placeholder.
      const hint = review.querySelector<HTMLElement>(".story-hint");
      expect(hint?.textContent).toBe(FIX_HINT);
      expect(hint && companion.isShown(hint)).toBe(true);
      expect(fix.getAttribute("aria-describedby")).toBe(hint?.id);

      // What was hard: each error's code before its words.
      expect(texts(review, ".story-item-text")).toEqual([
        "C2065 'FInventorySlot': undeclared identifier",
        "Expected 3 slots, got 2",
      ]);
      expect(texts(review, ".story-item-location")).toEqual(["Source/Inv.cpp:142"]);
      // What happened: his local time, failed or passed, and the branch.
      const steps = [...review.querySelectorAll<HTMLElement>(".story-step")].map((step) => [
        step.querySelector(".story-step-time")?.textContent,
        step.querySelector(".story-step-outcome")?.textContent,
        step.querySelector(".story-step-branch")?.textContent,
      ]);
      expect(steps).toEqual(
        DRAFT.steps.map((step) => [localTime(step.at), step.outcome, step.branch]),
      );
      expect(review.querySelector(".story-when")?.textContent).toBe(DRAFT.when);
      const save: HTMLButtonElement = companion.button("Save", review);
      expect(save.disabled).toBe(false);
      expect(statusOf(review)).toBe("");

      // A second press while it is open does nothing.
      companion.click(companion.button(SAVE_OFFER, "balloon"));
      await companion.settle();
      expect(reviews(companion)).toEqual([review]);
      expect(companion.calls("stories:draft")).toHaveLength(1);

      // Not now closes it and saves nothing; the offer is still there to press.
      companion.fill(goalOf(review), "something else");
      companion.click(companion.button("Not now", review));
      await companion.settle();
      expect(reviews(companion)).toEqual([]);
      expect(companion.calls("stories:save")).toEqual([]);
      const reopened = await openReview(companion);
      expect(companion.calls("stories:draft")).toHaveLength(2);
      expect(goalOf(reopened).value).toBe(DRAFT.goal);
    },
    testLimit(30_000),
  );

  it(
    "Save sends only offerId, goal and fix",
    async () => {
      const companion = await open();
      drafts(companion, () => ({ draft: DRAFT, readable: true }));
      saves(companion, () => ({ ok: true }));
      await fixedCard(companion, "r1");
      const review = await openReview(companion);
      companion.fill(goalOf(review), "get Orbit building on feat/ui");
      companion.fill(fixOf(review), "forward-declared FInventorySlot in Inv.h");
      companion.click(companion.button("Save", review));
      await companion.settle();

      expect(companion.calls("stories:save").map((call) => call.args)).toStrictEqual([
        [
          OFFER,
          {
            goal: "get Orbit building on feat/ui",
            fix: "forward-declared FInventorySlot in Inv.h",
          },
        ],
      ]);
      // Saved: the review card closes and the offer's button becomes "Saved.".
      expect(reviews(companion)).toEqual([]);
      const card = liveCard(companion);
      expect(card.querySelector(".detail-offer .detail-saved")?.textContent).toBe("Saved.");
      expect(
        [...card.querySelectorAll("button")].filter((button) => button.textContent === SAVE_OFFER),
      ).toEqual([]);

      // Untouched, it sends the prefilled goal and an empty fix, as they stand.
      const second: DetailItem[] = FIXED.map((item) => ({ ...item, offerId: "offer-2" }));
      await fixedCard(companion, "r2", second);
      const next = await openReview(companion);
      companion.click(companion.button("Save", next));
      await companion.settle();
      expect(companion.calls("stories:save").at(-1)?.args).toStrictEqual([
        "offer-2",
        { goal: DRAFT.goal, fix: "" },
      ]);
    },
    testLimit(30_000),
  );

  it(
    'an ended draft shows "This offer has ended."; a locked store shows "Unlock to save." with Save disabled',
    async () => {
      expect(STORY_OFFER_ENDED).toBe("This offer has ended.");
      expect(STORIES_LOCKED_REASON).toBe("Unlock to save.");
      const companion = await open();
      let answer: () => StoryDraftAnswer = () => ({ ended: true });
      drafts(companion, () => answer());

      // Ended: the review card is that line and Close (R71), nothing else.
      await fixedCard(companion, "r1");
      const ended = await openReview(companion);
      expect(companion.text(ended)).toBe(`${STORY_OFFER_ENDED} Close`);
      expect(onlyClose(ended)).toBe(true);

      // A call that fails is an offer that ended.
      answer = () => {
        throw new Error("The daemon link was lost.");
      };
      await fixedCard(companion, "r2");
      const failed = await openReview(companion);
      expect(companion.text(failed)).toBe(`${STORY_OFFER_ENDED} Close`);
      expect(onlyClose(failed)).toBe(true);

      // Locked: the draft is shown, and Save is disabled with the reason beside it.
      answer = () => ({ draft: DRAFT, readable: false });
      await fixedCard(companion, "r3");
      const locked = await openReview(companion);
      expect(goalOf(locked).value).toBe(DRAFT.goal);
      expect(texts(locked, ".story-item-text")).toHaveLength(2);
      const save = locked.querySelector<HTMLButtonElement>(".story-actions .story-save");
      expect(save?.textContent).toBe("Save");
      expect(save?.disabled).toBe(true);
      expect(statusOf(locked)).toBe(STORIES_LOCKED_REASON);
      // Not now still closes it.
      companion.click(companion.button("Not now", locked));
      await companion.settle();
      expect(reviews(companion)).toEqual([]);
      expect(companion.calls("stories:save")).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "a save's refusal is shown beside Save; a failed save says try again; an ended one ends the card",
    async () => {
      expect(STORY_SAVE_FAILED).toBe("It didn't save. Try again.");
      const companion = await open();
      drafts(companion, () => ({ draft: DRAFT, readable: true }));
      let answer: () => StorySaveResult = () => ({ ok: false, reason: "Delete a story first." });
      saves(companion, () => answer());
      await fixedCard(companion, "r1");
      const review = await openReview(companion);
      const save = (): HTMLButtonElement => companion.button("Save", review);

      // A refusal: its words beside Save, and he can try again.
      companion.click(save());
      await companion.settle();
      expect(statusOf(review)).toBe("Delete a story first.");
      expect(save().disabled).toBe(false);

      // A call that fails (the lock, a lost link, no daemon): try again.
      answer = () => {
        throw new Error("Her data is locked.");
      };
      companion.click(save());
      await companion.settle();
      expect(statusOf(review)).toBe(STORY_SAVE_FAILED);
      expect(save().disabled).toBe(false);

      // Locked since it opened: Save is disabled.
      answer = () => ({ ok: false, reason: STORIES_LOCKED_REASON });
      companion.click(save());
      await companion.settle();
      expect(statusOf(review)).toBe(STORIES_LOCKED_REASON);
      expect(review.querySelector<HTMLButtonElement>(".story-save")?.disabled).toBe(true);
      expect(reviews(companion)).toEqual([review]);
      // Not saved: the offer's button stays.
      expect(companion.button(SAVE_OFFER, "balloon")).toBeTruthy();

      // Ended since it opened: the whole review card becomes that line and Close (R71).
      answer = () => ({ ok: false, reason: STORY_OFFER_ENDED });
      await fixedCard(companion, "r2");
      const later = await openReview(companion);
      companion.click(companion.button("Save", later));
      await companion.settle();
      expect(companion.text(later)).toBe(`${STORY_OFFER_ENDED} Close`);
      expect(onlyClose(later)).toBe(true);
      expect(companion.calls("stories:save")).toHaveLength(4);
    },
    testLimit(30_000),
  );

  it(
    "item and step text with markup is shown as text",
    async () => {
      const companion = await open();
      const marked: StoryDraftView = {
        ...DRAFT,
        goal: "<b>get it</b> building",
        items: [
          {
            code: "C2065",
            file: "Source/<i>Inv</i>.cpp",
            line: 1,
            text: '<img src="x" onerror="alert(1)">',
          },
          { text: "<script>alert(2)</script> 3 slots" },
        ],
        steps: [{ at: "2026-12-15T13:02:00.000Z", outcome: "passed", branch: "<em>feat</em>/ui" }],
        when: "When the <u>Orbit</u> Editor build fails with one of these errors again.",
      };
      drafts(companion, () => ({ draft: marked, readable: true }));
      saves(companion, () => ({ ok: false, reason: "<b>Not</b> saved." }));
      const items: DetailItem[] = FIXED.map((item) => ({ ...item, text: `<b>${item.text}</b>` }));
      await fixedCard(companion, "r1", items);
      const review = await openReview(companion);
      companion.click(companion.button("Save", review));
      await companion.settle();

      const card = liveCard(companion);
      // Nothing main sent became an element.
      expect(card.querySelectorAll("b, i, img, script, em, u")).toHaveLength(0);
      expect(texts(card, ".detail-text")).toEqual([
        "C2065 <b>'FInventorySlot': undeclared identifier</b>",
        "<b>'Count': is not a member of 'FBag'</b>",
      ]);
      expect(goalOf(review).value).toBe(marked.goal);
      expect(texts(review, ".story-item-text")).toEqual([
        'C2065 <img src="x" onerror="alert(1)">',
        "<script>alert(2)</script> 3 slots",
      ]);
      expect(texts(review, ".story-item-location")).toEqual(["Source/<i>Inv</i>.cpp:1"]);
      expect(texts(review, ".story-step-branch")).toEqual(["<em>feat</em>/ui"]);
      expect(review.querySelector(".story-when")?.textContent).toBe(marked.when);
      expect(statusOf(review)).toBe("<b>Not</b> saved.");
    },
    testLimit(30_000),
  );

  it(
    "opening the review card scrolls the card itself to it and focuses the goal (R62)",
    async () => {
      const companion = await open();
      drafts(companion, () => ({ draft: DRAFT, readable: true }));
      const focus = vi.spyOn(companion.window.HTMLElement.prototype, "focus");
      const scrollIntoView = vi.spyOn(companion.window.Element.prototype, "scrollIntoView");
      try {
        await fixedCard(companion, "r1");
        const card = liveCard(companion);
        // The card is the element that scrolls, and the review card's offset parent: its
        // offsetTop is its place in the card's scrolled content.
        const style = companion.window.getComputedStyle(card);
        expect(style.overflowY).toBe("auto");
        expect(style.position).toBe("relative");
        // happy-dom lays nothing out: the card shows 200 px of its content, and the review
        // card opens 500 px down, out of view.
        Object.defineProperty(card, "clientHeight", { configurable: true, value: 200 });
        const around: Element[] = [];
        for (let up = card.parentElement; up; up = up.parentElement) around.push(up);
        const aroundBefore = around.map((element) => element.scrollTop);

        companion.click(companion.button(SAVE_OFFER, "balloon"));
        const [review] = reviews(companion);
        if (!review) throw new Error("Pressing it opened no review card.");
        Object.defineProperty(review, "offsetTop", { configurable: true, value: 500 });
        expect(card.scrollTop).toBe(0);
        await companion.settle();

        expect(card.scrollTop).not.toBe(0);
        expect(card.scrollTop).toBeLessThanOrEqual(review.offsetTop);
        expect(review.offsetTop).toBeLessThan(card.scrollTop + card.clientHeight);
        // Nothing around the card was scrolled.
        expect(around.map((element) => element.scrollTop)).toEqual(aroundBefore);
        expect(scrollIntoView).not.toHaveBeenCalled();
        // Then the goal has his keys, focused without scrolling anything itself.
        const goal = goalOf(review);
        expect(companion.document.activeElement).toBe(goal);
        const goalFocus = focus.mock.contexts.indexOf(goal);
        expect(goalFocus).toBeGreaterThanOrEqual(0);
        expect(focus.mock.calls[goalFocus]).toEqual([{ preventScroll: true }]);

        // A review card that opens in view leaves the card where it is.
        await fixedCard(
          companion,
          "r2",
          FIXED.map((item) => ({ ...item, offerId: "offer-2" })),
        );
        const roomy = liveCard(companion);
        Object.defineProperty(roomy, "clientHeight", { configurable: true, value: 1_000 });
        companion.click(companion.button(SAVE_OFFER, "balloon"));
        const [inView] = reviews(companion);
        if (!inView) throw new Error("Pressing it opened no review card.");
        Object.defineProperty(inView, "offsetTop", { configurable: true, value: 300 });
        await companion.settle();
        expect(roomy.scrollTop).toBe(0);
        expect(companion.document.activeElement).toBe(goalOf(inView));
      } finally {
        focus.mockRestore();
        scrollIntoView.mockRestore();
      }
    },
    testLimit(30_000),
  );

  it("the card code sets no markup and scrolls nothing around it (R49, R62)", async () => {
    for (const file of ["storyCard.ts", "detailCard.ts"]) {
      const source = await readFile(
        new URL(`../src/renderer/src/${file}`, import.meta.url),
        "utf8",
      );
      expect(source, file).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|scrollIntoView/);
    }
  });
});

/** The fixed card's items, carrying the offer `offerId`. */
function offered(offerId: string): DetailItem[] {
  return FIXED.map((item) => ({ ...item, offerId }));
}

/** He types his own goal and fix into a review card. */
function typeIn(companion: CompanionPage, review: HTMLElement, goal: string, fix: string): void {
  companion.fill(goalOf(review), goal);
  companion.fill(fixOf(review), fix);
}

/** A review card as it first draws: the draft's goal and an empty fix. */
function expectFresh(review: HTMLElement): void {
  expect(goalOf(review).value).toBe(DRAFT.goal);
  expect(fixOf(review).value).toBe("");
}

describe("his words in a review card outlive the card (R64)", () => {
  it(
    "a redrawn card for the same offer keeps the goal and fix he typed",
    async () => {
      const companion = await open();
      drafts(companion, () => ({ draft: DRAFT, readable: true }));
      saves(companion, () => ({ ok: true }));
      await fixedCard(companion, "r1");
      const first = await openReview(companion);
      typeIn(companion, first, "get Orbit building on feat/ui", "forward-declared FInventorySlot");

      // Her next reply carries the same offer: the balloon drops the card, review card and all.
      await fixedCard(companion, "r2");
      expect(first.isConnected).toBe(false);
      expect(reviews(companion)).toEqual([]);
      const again = await openReview(companion);
      expect(goalOf(again).value).toBe("get Orbit building on feat/ui");
      expect(fixOf(again).value).toBe("forward-declared FInventorySlot");

      // Save still sends the two fields as they stand, and only them.
      companion.click(companion.button("Save", again));
      await companion.settle();
      expect(companion.calls("stories:save").map((call) => call.args)).toStrictEqual([
        [OFFER, { goal: "get Orbit building on feat/ui", fix: "forward-declared FInventorySlot" }],
      ]);
    },
    testLimit(30_000),
  );

  it(
    "after Not now, a save, or an ended offer, a new card shows the draft's prefill and an empty fix",
    async () => {
      const companion = await open();
      let answer: () => StoryDraftAnswer = () => ({ draft: DRAFT, readable: true });
      drafts(companion, () => answer());
      saves(companion, () => ({ ok: true }));

      // Not now.
      await fixedCard(companion, "r1");
      const putAway = await openReview(companion);
      typeIn(companion, putAway, "his goal", "his fix");
      companion.click(companion.button("Not now", putAway));
      await companion.settle();
      const reopened = await openReview(companion);
      expectFresh(reopened);

      // Saved.
      typeIn(companion, reopened, "his goal", "his fix");
      companion.click(companion.button("Save", reopened));
      await companion.settle();
      expect(liveCard(companion).querySelector(".detail-saved")?.textContent).toBe("Saved.");
      await fixedCard(companion, "r2");
      const afterSave = await openReview(companion);
      expectFresh(afterSave);

      // The draft answered ended.
      typeIn(companion, afterSave, "his goal", "his fix");
      answer = () => ({ ended: true });
      await fixedCard(companion, "r3");
      expect(companion.text(await openReview(companion))).toBe(`${STORY_OFFER_ENDED} Close`);
      answer = () => ({ draft: DRAFT, readable: true });
      await fixedCard(companion, "r4");
      expectFresh(await openReview(companion));
    },
    testLimit(30_000),
  );

  it(
    "a card for another offer is not prefilled with this offer's words",
    async () => {
      const companion = await open();
      drafts(companion, () => ({ draft: DRAFT, readable: true }));
      await fixedCard(companion, "r1", offered("offer-a"));
      typeIn(companion, await openReview(companion), "his goal for A", "his fix for A");

      await fixedCard(companion, "r2", offered("offer-b"));
      expectFresh(await openReview(companion));

      // A's words are still A's.
      await fixedCard(companion, "r3", offered("offer-a"));
      const backToA = await openReview(companion);
      expect(goalOf(backToA).value).toBe("his goal for A");
      expect(fixOf(backToA).value).toBe("his fix for A");
    },
    testLimit(30_000),
  );

  it(
    "after 21 offers, the first offer's words are gone",
    async () => {
      const companion = await open();
      drafts(companion, () => ({ draft: DRAFT, readable: true }));
      for (let offer = 0; offer <= 20; offer += 1) {
        await fixedCard(companion, `r${offer}`, offered(`offer-${offer}`));
        companion.fill(goalOf(await openReview(companion)), `his goal ${offer}`);
      }

      // Twenty are kept, as many as the offers held: the oldest went first.
      await fixedCard(companion, "r-first", offered("offer-0"));
      expectFresh(await openReview(companion));
      await fixedCard(companion, "r-second", offered("offer-1"));
      expect(goalOf(await openReview(companion)).value).toBe("his goal 1");
    },
    testLimit(30_000),
  );
});

describe("the review card, final fix wave", () => {
  // R68, pins stepsList in storyCard.ts: a branch the watch didn't know is no name to show.
  it(
    "a step on a placeholder branch shows its time and outcome only; a real branch is shown",
    async () => {
      const companion = await open();
      const steps: StoryDraftView["steps"] = [
        { at: "2026-12-15T13:02:00.000Z", outcome: "failed", branch: "-" },
        { at: "2026-12-15T13:10:00.000Z", outcome: "failed", branch: "unknown" },
        { at: "2026-12-15T13:20:00.000Z", outcome: "failed", branch: "historical_mismatch" },
        { at: "2026-12-15T13:42:00.000Z", outcome: "passed", branch: "main" },
      ];
      drafts(companion, () => ({ draft: { ...DRAFT, steps }, readable: true }));
      await fixedCard(companion, "r1");
      const review = await openReview(companion);

      const shown = [...review.querySelectorAll<HTMLElement>(".story-step")].map((step) =>
        [...step.children].map((part) => part.textContent),
      );
      expect(shown).toEqual([
        [localTime(steps[0]?.at ?? ""), "failed"],
        [localTime(steps[1]?.at ?? ""), "failed"],
        [localTime(steps[2]?.at ?? ""), "failed"],
        [localTime(steps[3]?.at ?? ""), "passed", "main"],
      ]);
    },
    testLimit(30_000),
  );
});

/** Her log entry for reply `id`. */
function logEntry(companion: CompanionPage, id: string): HTMLElement {
  const entry = companion
    .queryAll<HTMLElement>("#log-list .log-her")
    .find((element) => element.dataset["replyId"] === id);
  if (!entry) throw new Error(`No log entry for ${id}.`);
  return entry;
}

/** The offer's button in a card, or in a log entry's card. */
function offerButton(root: HTMLElement): HTMLButtonElement {
  const found = root.querySelector<HTMLButtonElement>(".detail-offer button");
  if (!found) throw new Error("The card has no offer button.");
  return found;
}

describe("the ended review card and the copies of an offer (R71)", () => {
  // Pins showEnded's Close in storyCard.ts, and offerFoot's close hook in detailCard.ts.
  it(
    "the ended line has a Close that puts it away, and the offer's button opens it again",
    async () => {
      const companion = await open();
      let draft: () => StoryDraftAnswer = () => ({ ended: true });
      drafts(companion, () => draft());
      saves(companion, () => ({ ok: false, reason: STORY_OFFER_ENDED }));
      await fixedCard(companion, "r1");

      // Ended when it opened.
      const ended = await openReview(companion);
      expect(ended.querySelector(".story-ended")?.textContent).toBe(STORY_OFFER_ENDED);
      const controls = [...ended.querySelectorAll("button, input, textarea")];
      expect(controls.map((control) => control.textContent)).toEqual(["Close"]);
      expect(controls[0]?.classList.contains("code-copy-btn")).toBe(true);
      companion.click(companion.button("Close", ended));
      await companion.settle();
      expect(reviews(companion)).toEqual([]);
      const again = await openReview(companion);
      expect(companion.calls("stories:draft")).toHaveLength(2);
      companion.click(companion.button("Close", again));
      await companion.settle();

      // Ended since it opened: Save answers so, and Close puts that away too.
      draft = () => ({ draft: DRAFT, readable: true });
      const review = await openReview(companion);
      companion.click(companion.button("Save", review));
      await companion.settle();
      expect(review.querySelector(".story-ended")?.textContent).toBe(STORY_OFFER_ENDED);
      companion.click(companion.button("Close", review));
      await companion.settle();
      expect(reviews(companion)).toEqual([]);
      expect(companion.button(SAVE_OFFER, "balloon").disabled).toBe(false);
      await openReview(companion);
      expect(companion.calls("stories:draft")).toHaveLength(4);
    },
    testLimit(30_000),
  );

  // Pins markOfferSaved in detailCard.ts: found by the offer id in a data attribute.
  it(
    'a save from one copy makes every other copy\'s button a disabled "Saved."',
    async () => {
      const companion = await open();
      drafts(companion, () => ({ draft: DRAFT, readable: true }));
      saves(companion, () => ({ ok: true }));
      await fixedCard(companion, "r0", offered("offer-0"));
      await fixedCard(companion, "r1", offered("offer-1"));

      // Saved from her balloon: her log's copy of the same offer says so.
      companion.click(companion.button("Save", await openReview(companion)));
      await companion.settle();
      expect(liveCard(companion).querySelector(".detail-saved")?.textContent).toBe("Saved.");
      const logged = offerButton(logEntry(companion, "r1"));
      expect(logged.textContent).toBe("Saved.");
      expect(logged.disabled).toBe(true);
      // Another offer's button is untouched.
      const other = offerButton(logEntry(companion, "r0"));
      expect(other.textContent).toBe(SAVE_OFFER);
      expect(other.disabled).toBe(false);

      // Saved from her log (open, her balloon's card is put away): her log's other copy of the
      // same offer, from a reply that carried it too, says so.
      await fixedCard(companion, "r2", offered("offer-2"));
      await fixedCard(companion, "r3", offered("offer-2"));
      companion.click("log-toggle");
      await companion.settle();
      companion.click(offerButton(logEntry(companion, "r3")));
      await companion.settle();
      const inLog = logEntry(companion, "r3").querySelector<HTMLElement>(".story-review");
      if (!inLog) throw new Error("Pressing it opened no review card in her log.");
      companion.click(companion.button("Save", inLog));
      await companion.settle();
      expect(companion.calls("stories:save").map((call) => call.args[0])).toEqual([
        "offer-1",
        "offer-2",
      ]);
      expect(logEntry(companion, "r3").querySelector(".detail-saved")?.textContent).toBe("Saved.");
      const earlier = offerButton(logEntry(companion, "r2"));
      expect(earlier.textContent).toBe("Saved.");
      expect(earlier.disabled).toBe(true);
      expect(other.textContent).toBe(SAVE_OFFER);
      expect(other.disabled).toBe(false);
    },
    testLimit(30_000),
  );
});
