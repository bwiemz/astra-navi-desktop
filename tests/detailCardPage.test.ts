import type { Document, Element, HTMLButtonElement, HTMLElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrainEvent, DetailItem, IdeCanOpenAnswer, IdeOpenAnswer } from "../src/shared/ipc.ts";
import type { StageWorkPresence, WorkPresencePhase } from "../src/shared/workPresence.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

/**
 * Her tools' exact words in a card under her reply (8B-3b), on her real page
 * (`tests/helpers/rendererHarness.ts`): in the balloon and in the log entry, straight under her
 * words; each item's place, its words and Copy; the "Open in …" button that follows her editor;
 * and a refused open. Desktop main sends the window a reply's `detail` only after an async step,
 * so it can come after `reply-end` and after the entry was drawn: the page finds it by reply id.
 */

const MODEL = { url: "astra-model://model/1/test-character.pmx", hash: "detailcard123456" };

const ERROR: DetailItem = {
  source: "build",
  file: "Source/Inv.cpp",
  line: 142,
  text: "error C2065: 'Slots': undeclared identifier",
  severity: "error",
  jumpId: "jump-1",
};
const FAILED_TEST: DetailItem = {
  source: "tests",
  text: "Expected 3 slots, got 2 <b>not bold</b>",
  severity: "error",
};
const WARNING: DetailItem = {
  source: "diagnostics",
  file: "Source/Bag.h",
  line: 7,
  column: 12,
  text: "unused variable 'spare'",
  severity: "warning",
};

let page: CompanionPage | null = null;

afterEach(async () => {
  vi.useRealTimers();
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

function thinking(reply: string): BrainEvent {
  return { type: "status", state: "thinking", spoken: false, initiated: false, reply };
}

const IDLE: BrainEvent = { type: "status", state: "idle" };

function detail(reply: string, items: DetailItem[], more = 0): BrainEvent {
  return { type: "detail", reply, items, more };
}

/** One reply of hers, from its start up to its `reply-end`; with no words, her card opened it. */
function reply(companion: CompanionPage, id: string, words: string | null): void {
  brain(companion, thinking(id));
  brain(companion, { type: "reply-start" });
  if (words !== null) brain(companion, { type: "text", delta: words });
  brain(companion, { type: "reply-end" });
}

/** Main's answer to `ide-bridge:can-open`: every id asked about gets `answer()` as it is now. */
function canOpen(companion: CompanionPage, answer: () => { ide: string } | null): void {
  companion.electron.invokeHandlers.set(
    "ide-bridge:can-open",
    (_event, ids: unknown): IdeCanOpenAnswer =>
      Object.fromEntries((ids as string[]).map((id) => [id, answer()])),
  );
}

function openAnswer(companion: CompanionPage, answer: IdeOpenAnswer): void {
  companion.electron.invokeHandlers.set("ide-bridge:open-location", () => answer);
}

/** The log element of her reply with this id, if it has been drawn. */
function herElement(companion: CompanionPage, id: string): HTMLElement | undefined {
  return companion
    .queryAll<HTMLElement>("#log-list .log-her")
    .find((element) => element.dataset["replyId"] === id);
}

/**
 * What her log balloon holds, in order. The newest exchange also carries its turn actions after
 * all of it, as every entry does; they are not part of the order checked here.
 */
function order(her: HTMLElement | undefined): string[] {
  if (!her) return [];
  return [...her.children]
    .map((child) => child.classList[0] ?? child.tagName)
    .filter((name) => name !== "log-turn-actions");
}

function cardsIn(companion: CompanionPage, selector: string): HTMLElement[] {
  return companion.queryAll<HTMLElement>(`${selector} .detail-card`);
}

function balloonShown(companion: CompanionPage): boolean {
  return !companion.byId("balloon").hidden;
}

function layout(companion: CompanionPage): unknown {
  return companion.calls("window:layout").at(-1)?.args[0];
}

function cue(phase: WorkPresencePhase, patch: Partial<StageWorkPresence> = {}): StageWorkPresence {
  return {
    phase,
    targetId: null,
    kind: null,
    side: "right",
    handTarget: null,
    modelShiftPx: 0,
    lookDir: null,
    ...patch,
  };
}

async function presence(companion: CompanionPage, msg: StageWorkPresence): Promise<void> {
  companion.push("stage:work-presence", msg);
  await companion.settle();
}

/** Her window as the app has sized it: the harness's window does not resize on its own. */
async function windowIs(
  companion: CompanionPage,
  size: { width: number; height: number },
): Promise<void> {
  const win = companion.window as unknown as {
    happyDOM: { setViewport(viewport: { width: number; height: number }): void };
  };
  win.happyDOM.setViewport(size);
  await companion.settle();
}

const ORDER = ["reply", "detail-card", "caution", "not-read-aloud", "log-meta"];

describe("her tools' exact words in a card under her reply", () => {
  it(
    "the card sits under her words, before the caution, the mark and the meta",
    async () => {
      const companion = await open();
      reply(companion, "r1", "The build failed.");
      brain(companion, { type: "caution", message: "She said it built; it did not." });
      brain(companion, detail("r1", [ERROR]));
      companion.push("voice:event", { type: "unspoken", reply: "r1" });
      await companion.settle();
      brain(companion, IDLE);
      await companion.settle();

      expect(order(herElement(companion, "r1"))).toEqual(ORDER);
      // In the balloon too, under her words.
      const [live] = cardsIn(companion, "#live");
      expect(live?.previousElementSibling?.id).toBe("reply");
    },
    testLimit(30_000),
  );

  it(
    "the balloon shows it, and a card-only reply still opens",
    async () => {
      const companion = await open();
      // She wrote nothing: once her turn is over there is nothing to show yet.
      reply(companion, "r1", null);
      brain(companion, IDLE);
      await companion.settle();
      expect(balloonShown(companion)).toBe(false);
      expect(layout(companion)).toBe("compact");

      // Her card comes after it all, as desktop main sends it: it opens the balloon, sized.
      brain(companion, detail("r1", [ERROR, FAILED_TEST]));
      await companion.settle();
      expect(balloonShown(companion)).toBe(true);
      expect(layout(companion)).toBe("balloon");
      expect(cardsIn(companion, "#balloon")).toHaveLength(1);
      expect(companion.text("reply")).toBe("");

      // A card that comes before her turn ends keeps the balloon open past it.
      reply(companion, "r2", null);
      brain(companion, detail("r2", [ERROR]));
      brain(companion, IDLE);
      await companion.settle();
      expect(balloonShown(companion)).toBe(true);
      expect(cardsIn(companion, "#balloon")).toHaveLength(1);
    },
    testLimit(30_000),
  );

  it(
    "each item: location in code font, the exact words, Copy",
    async () => {
      const companion = await open();
      const items = [{ ...ERROR, jumpId: undefined }, FAILED_TEST, WARNING];
      reply(companion, "r1", "Here is what it said.");
      brain(companion, detail("r1", items));
      await companion.settle();

      const [card] = cardsIn(companion, "#balloon");
      const rows = [...(card?.querySelectorAll<HTMLElement>(".detail-item") ?? [])];
      expect(rows).toHaveLength(3);
      const location = (row: HTMLElement | undefined): Element | null =>
        row?.querySelector(".detail-location") ?? null;
      expect(location(rows[0])?.tagName).toBe("CODE");
      expect(location(rows[0])?.textContent).toBe("Source/Inv.cpp:142");
      expect(location(rows[1])).toBeNull();
      expect(location(rows[2])?.textContent).toBe("Source/Bag.h:7:12");
      // The theme's code font: the page here has style.css without the theme it imports.
      companion.document.documentElement.style.setProperty("--font-code", "ThemeCodeFont");
      const font = (element: Element | null | undefined): string =>
        element ? companion.window.getComputedStyle(element).fontFamily : "";
      expect(font(location(rows[0]))).toBe("ThemeCodeFont");
      expect(font(rows[0]?.querySelector(".detail-text"))).toBe("ThemeCodeFont");
      // The tool's words exactly as they came, as text: nothing in them is markup.
      expect(rows.map((row) => row.querySelector(".detail-text")?.textContent)).toEqual(
        items.map((item) => item.text),
      );
      expect(card?.querySelector("b")).toBeNull();
      // With no jump ids there is nothing to ask main about.
      expect(companion.calls("ide-bridge:can-open")).toEqual([]);

      const copy = (row: HTMLElement | undefined): HTMLElement => {
        const button = row?.querySelector<HTMLElement>(".code-copy-btn.detail-copy");
        if (!button) throw new Error("The item has no Copy button.");
        return button;
      };
      companion.click(copy(rows[0]));
      await companion.settle();
      expect(companion.electron.clipboard.writes.at(-1)).toBe(
        "Source/Inv.cpp:142: error C2065: 'Slots': undeclared identifier",
      );
      // An item with no file copies its words alone.
      companion.click(copy(rows[1]));
      await companion.settle();
      expect(companion.electron.clipboard.writes.at(-1)).toBe(FAILED_TEST.text);
    },
    testLimit(30_000),
  );

  it(
    "the open button is named for the editor and follows it",
    async () => {
      const companion = await open();
      let editor: { ide: string } | null = { ide: "vscode" };
      canOpen(companion, () => editor);
      reply(companion, "r1", "It failed here.");
      brain(companion, detail("r1", [ERROR, FAILED_TEST]));
      brain(companion, IDLE);
      await companion.settle();

      // Only the item with a jump id is asked about, and only it can have the button.
      for (const call of companion.calls("ide-bridge:can-open")) {
        expect(call.args).toEqual([["jump-1"]]);
      }
      const buttons = (): HTMLElement[] => companion.queryAll<HTMLElement>(".detail-open");
      // One in the log entry (the log is closed), one in the balloon.
      expect(buttons()).toHaveLength(2);
      const labels = (): string[] =>
        buttons().map((button) => (button.hidden ? "hidden" : button.textContent));
      expect(labels()).toEqual(["Open in VS Code", "Open in VS Code"]);

      editor = { ide: "rider" };
      companion.push("ide-bridge:clients-changed");
      await companion.settle();
      expect(labels()).toEqual(["Open in Rider", "Open in Rider"]);

      editor = { ide: "zed" };
      companion.push("ide-bridge:clients-changed");
      await companion.settle();
      expect(labels()).toEqual(["Open in editor", "Open in editor"]);

      editor = null;
      companion.push("ide-bridge:clients-changed");
      await companion.settle();
      expect(labels()).toEqual(["hidden", "hidden"]);
    },
    testLimit(30_000),
  );

  it(
    "a refused open says why, for 4 s",
    async () => {
      const companion = await open();
      const reason = "Her editor could not open that file.";
      canOpen(companion, () => ({ ide: "vscode" }));
      openAnswer(companion, { ok: false, reason });
      reply(companion, "r1", "It failed here.");
      brain(companion, detail("r1", [ERROR, FAILED_TEST]));
      await companion.settle();

      const [card] = cardsIn(companion, "#balloon");
      const [row, other] = [...(card?.querySelectorAll<HTMLElement>(".detail-item") ?? [])];
      const button = row?.querySelector<HTMLElement>(".detail-open");
      if (!button) throw new Error("The item has no open button.");
      // The page's own timers only; `settle()` waits on immediates and the real clock.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      companion.click(button);
      await companion.settle();
      expect(companion.calls("ide-bridge:open-location").map((call) => call.args)).toEqual([
        ["jump-1"],
      ]);
      const refusal = (): Element | null => row?.querySelector(".detail-refusal") ?? null;
      expect(refusal()?.textContent).toBe(reason);
      expect(refusal()?.previousElementSibling?.classList.contains("detail-text")).toBe(true);
      expect(other?.querySelector(".detail-refusal")).toBeNull();

      vi.advanceTimersByTime(3_999);
      expect(refusal()?.textContent).toBe(reason);
      vi.advanceTimersByTime(1);
      expect(refusal()).toBeNull();
    },
    testLimit(30_000),
  );

  it(
    "a late detail finds its entry; a stray one is dropped",
    async () => {
      const companion = await open();
      // Words for a reply that was never shown draw nothing, and open nothing.
      brain(companion, detail("r-never", [ERROR]));
      await companion.settle();
      expect(companion.queryAll(".detail-card")).toEqual([]);
      expect(balloonShown(companion)).toBe(false);
      canOpen(companion, () => null);

      reply(companion, "r1", "The build failed.");
      brain(companion, IDLE);
      await companion.settle();
      expect(order(herElement(companion, "r1"))).toEqual(["reply", "log-meta"]);
      // After her turn and its entry: the card still finds both.
      brain(companion, detail("r1", [ERROR]));
      await companion.settle();
      expect(order(herElement(companion, "r1"))).toEqual(["reply", "detail-card", "log-meta"]);
      expect(cardsIn(companion, "#live")).toHaveLength(1);

      // Her next reply clears the live card; a late one for a reply with no entry is dropped.
      reply(companion, "r2", "Trying again.");
      brain(companion, detail("r-gone", [ERROR]));
      brain(companion, IDLE);
      await companion.settle();
      expect(cardsIn(companion, "#live")).toEqual([]);
      expect(order(herElement(companion, "r2"))).toEqual(["reply", "log-meta"]);
      expect(companion.queryAll(".detail-card")).toHaveLength(1);

      // A reply that was her card alone: its entry was drawn with none of her words, and the
      // late card gives it her balloon, after her steps, with the turn's actions moved onto it.
      companion.push("voice:event", { type: "heard", text: "Did it build?" });
      brain(companion, thinking("r3"));
      brain(companion, { type: "activity", label: "Checking the build" });
      brain(companion, { type: "reply-start" });
      brain(companion, { type: "reply-end" });
      brain(companion, IDLE);
      await companion.settle();
      expect(herElement(companion, "r3")).toBeUndefined();
      brain(companion, detail("r3", [ERROR]));
      await companion.settle();
      const her = herElement(companion, "r3");
      expect(order(her)).toEqual(["reply", "detail-card", "log-meta"]);
      expect(her?.previousElementSibling?.classList.contains("log-steps-holder")).toBe(true);
      expect(her?.querySelector(":scope > .log-turn-actions")).not.toBeNull();
      expect(companion.queryAll("#log-list .log-turn-actions")).toHaveLength(1);
    },
    testLimit(30_000),
  );

  it(
    "a card-only segment's card, sent with her empty-reply retry, is drawn once under the retry",
    async () => {
      const companion = await open();
      canOpen(companion, () => null);
      // Her card-only segment, then the retry of the same turn: the brain sends the card with
      // the retry, the last segment, whose id the entry is logged under.
      reply(companion, "r1", null);
      brain(companion, thinking("r2"));
      brain(companion, { type: "reply-start" });
      brain(companion, detail("r2", [ERROR]));
      brain(companion, { type: "text", delta: "One error stopped the build." });
      brain(companion, { type: "reply-end" });
      brain(companion, IDLE);
      await companion.settle();

      expect(companion.queryAll("#log-list .detail-card")).toHaveLength(1);
      expect(herElement(companion, "r1")).toBeUndefined();
      expect(order(herElement(companion, "r2"))).toEqual(["reply", "detail-card", "log-meta"]);
    },
    testLimit(30_000),
  );

  it(
    "an entry that is her card alone has no Copy of its own; the card's items keep theirs",
    async () => {
      const companion = await open();
      canOpen(companion, () => null);
      const entryCopy = (id: string): Element | null =>
        herElement(companion, id)?.querySelector(":scope > .log-meta > .copy") ?? null;
      // A card that came before the entry was drawn, and one that came after it.
      reply(companion, "r1", null);
      brain(companion, detail("r1", [ERROR]));
      brain(companion, IDLE);
      await companion.settle();
      // Asked aloud, so its entry is drawn wordless and the late card gives it her balloon.
      companion.push("voice:event", { type: "heard", text: "Did it build?" });
      reply(companion, "r2", null);
      brain(companion, IDLE);
      await companion.settle();
      brain(companion, detail("r2", [ERROR]));
      await companion.settle();
      for (const id of ["r1", "r2"]) {
        expect(order(herElement(companion, id))).toEqual(["reply", "detail-card", "log-meta"]);
        expect(entryCopy(id)).toBeNull();
        expect(herElement(companion, id)?.querySelector(".detail-copy")).not.toBeNull();
      }
      // Her words still have their Copy.
      reply(companion, "r3", "The build failed.");
      brain(companion, IDLE);
      await companion.settle();
      expect(entryCopy("r3")).not.toBeNull();
    },
    testLimit(30_000),
  );

  it(
    "a detail after the mark still sits straight under her words",
    async () => {
      const companion = await open();
      canOpen(companion, () => null);
      reply(companion, "r1", "The build failed.");
      brain(companion, { type: "caution", message: "She said it built; it did not." });
      brain(companion, IDLE);
      await companion.settle();
      companion.push("voice:event", { type: "unspoken", reply: "r1" });
      await companion.settle();
      expect(order(herElement(companion, "r1"))).toEqual([
        "reply",
        "caution",
        "not-read-aloud",
        "log-meta",
      ]);

      brain(companion, detail("r1", [ERROR]));
      await companion.settle();
      expect(order(herElement(companion, "r1"))).toEqual(ORDER);
    },
    testLimit(30_000),
  );

  it(
    "a card that comes while she works away waits, and opens where she lands",
    async () => {
      const companion = await open();
      await windowIs(companion, { width: 280, height: 430 });
      // A visit near the top of the screen: her balloon would open below her there.
      await presence(
        companion,
        cue("travel", { targetId: "t-top", kind: "press", balloonBelow: true }),
      );
      reply(companion, "r1", null);
      brain(companion, IDLE);
      brain(companion, detail("r1", [ERROR, FAILED_TEST]));
      await companion.settle();
      expect(balloonShown(companion)).toBe(false);
      expect(layout(companion)).toBe("compact");

      // Folded for the flight home, then opened above her once she has landed.
      await presence(companion, cue("return"));
      expect(balloonShown(companion)).toBe(false);
      await presence(companion, cue("home"));
      expect(balloonShown(companion)).toBe(true);
      expect(layout(companion)).toBe("balloon");
      expect(cardsIn(companion, "#balloon")).toHaveLength(1);
    },
    testLimit(30_000),
  );

  it(
    "and 2 more",
    async () => {
      const companion = await open();
      reply(companion, "r1", "Five of them, and more.");
      brain(companion, detail("r1", [FAILED_TEST], 2));
      brain(companion, IDLE);
      await companion.settle();
      for (const card of companion.queryAll<HTMLElement>(".detail-card")) {
        expect(card.querySelector(".detail-more")?.textContent).toBe("and 2 more");
      }
      expect(companion.queryAll(".detail-more")).toHaveLength(2);
    },
    testLimit(30_000),
  );
});

/** C1 shared stories: the error code, the fixed card and the callback line. */

const CODED: DetailItem = {
  source: "build",
  file: "Source/Inv.cpp",
  line: 142,
  code: "C2065",
  text: "'FInventorySlot': undeclared identifier",
  severity: "error",
};
const CODED_NO_FILE: DetailItem = {
  source: "build",
  code: "LNK2019",
  text: "unresolved external symbol",
  severity: "error",
};
const FIXED_JUMP: DetailItem = { ...ERROR, resolved: true, offerId: "offer-1" };
const FIXED_CODED: DetailItem = { ...CODED, resolved: true, offerId: "offer-1" };
const FIXED_NO_OFFER: DetailItem = {
  source: "build",
  file: "Source/Bag.cpp",
  line: 9,
  text: "'Count': is not a member of 'FBag'",
  severity: "error",
  resolved: true,
};
const OFFER_NOT_FIXED: DetailItem = { ...WARNING, offerId: "offer-2" };
const SEEN_BEFORE: DetailItem = { ...ERROR, jumpId: undefined, storyId: "story-1" };
const LINE = `You've hit this before (Dec 15, feat/ui). What got it passing, in your words: "<b>forward-declared</b> X"`;
const OTHER_LINE = `You've hit this before (Dec 15, main): it passed 40 minutes later. What fixed it wasn't recorded.`;
const NEVER_AGAIN = "Don't bring this up again";
const COULD_NOT_CHANGE = "Could not change that story.";

/** Main's answer to `stories:line`, for each story id asked about, as it is now. */
function storyLines(
  companion: CompanionPage,
  answer: (id: string) => { text: string } | null,
): void {
  companion.electron.invokeHandlers.set("stories:line", (_event, id: unknown) =>
    answer(id as string),
  );
}

function rowsOf(card: HTMLElement | undefined): HTMLElement[] {
  return [...(card?.querySelectorAll<HTMLElement>(".detail-item") ?? [])];
}

/** Each shown callback line's words, in page order (her balloon's card, then her log's). */
function callbackLines(companion: CompanionPage): string[] {
  return companion.queryAll(".detail-callback-line").map((line) => line.textContent ?? "");
}

function buttonsLabelled(
  root: Element | Document | null | undefined,
  label: string,
): HTMLElement[] {
  return [...(root?.querySelectorAll<HTMLElement>("button") ?? [])].filter(
    (button) => button.textContent === label,
  );
}

function focusWindow(companion: CompanionPage): void {
  companion.window.dispatchEvent(new companion.window.Event("focus"));
}

describe("the fixed card and the callback line (C1)", () => {
  it(
    "the error code shows before its words, and Copy copies what is shown (R44)",
    async () => {
      const companion = await open();
      reply(companion, "r1", "The build failed.");
      brain(companion, detail("r1", [CODED, CODED_NO_FILE, FAILED_TEST]));
      await companion.settle();

      const rows = rowsOf(cardsIn(companion, "#balloon")[0]);
      expect(rows.map((row) => row.querySelector(".detail-text")?.textContent)).toEqual([
        "C2065 'FInventorySlot': undeclared identifier",
        "LNK2019 unresolved external symbol",
        FAILED_TEST.text,
      ]);
      const copied: string[] = [];
      for (const row of rows) {
        const copy = row.querySelector<HTMLElement>(".detail-copy");
        if (!copy) throw new Error("The item has no Copy button.");
        companion.click(copy);
        await companion.settle();
        copied.push(companion.electron.clipboard.writes.at(-1) ?? "");
      }
      expect(copied).toEqual([
        "Source/Inv.cpp:142: C2065 'FInventorySlot': undeclared identifier",
        "LNK2019 unresolved external symbol",
        FAILED_TEST.text,
      ]);
    },
    testLimit(30_000),
  );

  it(
    'resolved items show "Fixed" and the card has one "Save what fixed it" button',
    async () => {
      const companion = await open();
      canOpen(companion, () => ({ ide: "vscode" }));
      reply(companion, "r1", "It builds again.");
      brain(companion, detail("r1", [FIXED_JUMP, FIXED_CODED]));
      brain(companion, IDLE);
      await companion.settle();

      const cards = companion.queryAll<HTMLElement>(".detail-card");
      // Her balloon's card and her log entry's.
      expect(cards).toHaveLength(2);
      for (const card of cards) {
        const rows = rowsOf(card);
        expect(
          rows.map((row) => row.querySelector(".detail-head .detail-fixed")?.textContent),
        ).toEqual(["Fixed", "Fixed"]);
        // One button for the whole card: every item shares the offer.
        expect(buttonsLabelled(card, "Save what fixed it")).toHaveLength(1);
        // A fixed item keeps its Copy and its "Open in …".
        expect(rows.map((row) => row.querySelector(".detail-copy") !== null)).toEqual([true, true]);
        const open = rows[0]?.querySelector<HTMLElement>(".detail-open");
        expect(open?.hidden).toBe(false);
        expect(open?.textContent).toBe("Open in VS Code");
      }
      expect(companion.button("Save what fixed it", "balloon")).toBeTruthy();
      // Nothing is asked of main until he presses it.
      expect(companion.calls("stories:draft")).toEqual([]);

      // A fixed item with no offer is marked, and an offer on an item that isn't fixed is no
      // offer: no button.
      reply(companion, "r2", "Some of it.");
      brain(companion, detail("r2", [FIXED_NO_OFFER, OFFER_NOT_FIXED]));
      brain(companion, IDLE);
      await companion.settle();
      const [live] = cardsIn(companion, "#balloon");
      expect(
        rowsOf(live).map((row) => row.querySelector(".detail-fixed")?.textContent ?? null),
      ).toEqual(["Fixed", null]);
      expect(buttonsLabelled(live, "Save what fixed it")).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "an item with storyId shows the line main gives, set as text",
    async () => {
      const companion = await open();
      storyLines(companion, (id) => {
        if (id === "story-1") return { text: LINE };
        if (id === "story-broken") throw new Error("The daemon link was lost.");
        return null;
      });
      const gone: DetailItem = { ...FAILED_TEST, storyId: "story-gone" };
      const broken: DetailItem = { ...CODED, storyId: "story-broken" };
      reply(companion, "r1", "The build failed.");
      brain(companion, detail("r1", [SEEN_BEFORE, gone, broken, WARNING]));
      brain(companion, IDLE);
      await companion.settle();

      const [card] = cardsIn(companion, "#balloon");
      const rows = rowsOf(card);
      const line = rows[0]?.querySelector(".detail-callback-line");
      // Main's words exactly, as text: nothing in them is markup.
      expect(line?.textContent).toBe(LINE);
      expect(line?.tagName).toBe("P");
      expect(card?.querySelector("b")).toBeNull();
      // Under the item's words, with its control under the line.
      const callback = line?.closest(".detail-callback");
      expect(callback?.previousElementSibling?.classList.contains("detail-text")).toBe(true);
      expect(buttonsLabelled(callback, NEVER_AGAIN)).toHaveLength(1);
      // Null, a failed call, and an item with no story: no line and no control.
      for (const row of rows.slice(1)) {
        expect(row.querySelector(".detail-callback")).toBeNull();
        expect(buttonsLabelled(row, NEVER_AGAIN)).toEqual([]);
      }
      // Only the items with a story are asked about, by its id; once per card.
      const asked = companion.calls("stories:line").map((call) => call.args);
      expect(asked).toHaveLength(6);
      expect(new Set(asked.map((args) => args[0]))).toEqual(
        new Set(["story-1", "story-gone", "story-broken"]),
      );
      expect(asked.every((args) => args.length === 1)).toBe(true);
      expect(callbackLines(companion)).toEqual([LINE, LINE]);
    },
    testLimit(30_000),
  );

  it(
    '"Don\'t bring this up again" calls storyCallbacksOff and the line goes',
    async () => {
      const companion = await open();
      const off = new Set<string>();
      storyLines(companion, (id) => (off.has(id) ? null : { text: `${LINE} ${id}` }));
      companion.electron.invokeHandlers.set("stories:callbacks-off", (_event, id: unknown) => {
        off.add(id as string);
        return { ok: true };
      });
      reply(companion, "r1", "The build failed.");
      brain(companion, detail("r1", [SEEN_BEFORE]));
      brain(companion, IDLE);
      await companion.settle();
      expect(callbackLines(companion)).toEqual([`${LINE} story-1`, `${LINE} story-1`]);
      const askedBefore = companion.calls("stories:line").length;

      companion.click(companion.button(NEVER_AGAIN, "balloon"));
      await companion.settle();
      expect(companion.calls("stories:callbacks-off").map((call) => call.args)).toEqual([
        ["story-1"],
      ]);
      // Gone from this card at once, and from her log's card by the re-ask right after.
      expect(companion.queryAll(".detail-callback")).toEqual([]);
      expect(companion.calls("stories:line").length).toBe(askedBefore + 1);
    },
    testLimit(30_000),
  );

  it(
    'a refused or failed "Don\'t bring this up again" says so beside the button, and the line stays (R63)',
    async () => {
      const companion = await open();
      storyLines(companion, () => ({ text: LINE }));
      let toggle: () => { ok: boolean } = () => ({ ok: false });
      companion.electron.invokeHandlers.set("stories:callbacks-off", () => toggle());
      reply(companion, "r1", "The build failed.");
      brain(companion, detail("r1", [SEEN_BEFORE]));
      brain(companion, IDLE);
      await companion.settle();
      const [card] = cardsIn(companion, "#balloon");
      const button = (): HTMLButtonElement => companion.button(NEVER_AGAIN, "balloon");
      const said = (): Element | null => card?.querySelector(".detail-callback-status") ?? null;
      const line = (): string | null =>
        card?.querySelector(".detail-callback-line")?.textContent ?? null;

      // Refused: the words beside the button, as text; the line stays and he can press again.
      companion.click(button());
      await companion.settle();
      expect(said()?.textContent).toBe(COULD_NOT_CHANGE);
      expect(said()?.previousElementSibling).toBe(button());
      expect(line()).toBe(LINE);
      expect(button().disabled).toBe(false);

      // A call that fails: the same words.
      toggle = () => {
        throw new Error("The daemon link was lost.");
      };
      companion.click(button());
      await companion.settle();
      expect(said()?.textContent).toBe(COULD_NOT_CHANGE);
      expect(card?.querySelectorAll(".detail-callback-status")).toHaveLength(1);
      expect(line()).toBe(LINE);
      expect(button().disabled).toBe(false);
      // Only the card he pressed in says it.
      expect(companion.queryAll("#log-list .detail-callback-status")).toEqual([]);

      // A press that works takes the words away with the line.
      toggle = () => ({ ok: true });
      companion.click(button());
      await companion.settle();
      expect(said()).toBeNull();
      expect(line()).toBeNull();
      expect(companion.calls("stories:callbacks-off")).toHaveLength(3);
    },
    testLimit(30_000),
  );

  it(
    "focus re-asks and removes an excluded story's line",
    async () => {
      const companion = await open();
      let answer: { text: string } | null = { text: LINE };
      storyLines(companion, () => answer);
      reply(companion, "r1", "The build failed.");
      brain(companion, detail("r1", [SEEN_BEFORE]));
      brain(companion, IDLE);
      await companion.settle();
      expect(callbackLines(companion)).toEqual([LINE, LINE]);

      // A new text replaces it.
      answer = { text: OTHER_LINE };
      focusWindow(companion);
      await companion.settle();
      expect(callbackLines(companion)).toEqual([OTHER_LINE, OTHER_LINE]);

      // Excluded in settings since: main answers null, and the line and its control go.
      answer = null;
      focusWindow(companion);
      await companion.settle();
      expect(companion.queryAll(".detail-callback")).toEqual([]);
      expect(buttonsLabelled(companion.document, NEVER_AGAIN)).toEqual([]);

      // A line that went is not asked about again.
      const asked = companion.calls("stories:line").length;
      answer = { text: LINE };
      focusWindow(companion);
      await companion.settle();
      expect(companion.calls("stories:line")).toHaveLength(asked);
      expect(callbackLines(companion)).toEqual([]);
    },
    testLimit(30_000),
  );
});
