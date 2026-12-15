import type { Element, HTMLElement } from "happy-dom";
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
