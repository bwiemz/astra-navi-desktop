import type { Element, HTMLElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BrainEvent,
  EvidenceLine,
  IdeOpenAnswer,
  MarksView,
  MarkView,
} from "../src/shared/ipc.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
// No stage stand-in, on purpose: every page here runs as it does where 3D cannot start (no
// WebGL, her stand-in picture in place of her avatar), so the panel is shown working without it.

/**
 * His marks A and B in a panel on her real page ("these two", 8A, spec §8): pinned above the
 * conversation from the first mark until both are cleared; each row with its label, source,
 * place, revision, when it was taken and the first lines of its text; ✕ for each and "Clear
 * both"; a stale mark's two buttons; a hidden mark with no text; the evidence for and against;
 * all of it in a live region, none of it taking focus. A reply asked with marks keeps the
 * evidence it was given in its log entry, never the mark text. The views and events are the ones
 * desktop main sends the window (`tests/helpers/rendererHarness.ts`).
 */

const T_A = Date.UTC(2026, 11, 15, 16, 4, 50);
const T_B = Date.UTC(2026, 11, 15, 16, 6, 10);

/** Only a mark's preview holds this: it must never reach a log entry or a call to main. */
const CANARY = "AmmoPoolCanary7731";

const WARNING_A: MarkView = {
  label: "A",
  source: "Unreal log",
  route: "clipboard",
  takenAt: T_A,
  place: "ShooterGame.log:4212",
  revision: "16:04:33 · Warning · LogShooter",
  preview: `LogShooter: Warning: Ammo pool exhausted in AMyActor::Fire ${CANARY}`,
  moreLines: 0,
  cut: false,
  stale: null,
  hidden: false,
};

const CHANGE_B: MarkView = {
  label: "B",
  source: "VS Code",
  route: "ide",
  takenAt: T_B,
  place: "Source/Shooter/MyActor.cpp:118-131",
  revision: "main @ 3f2a91c · committed",
  preview: "+ if (Ammo <= 0) { UE_LOG(LogShooter, Warning, …); return; } <b>not bold</b>",
  moreLines: 3,
  cut: false,
  stale: null,
  hidden: false,
  jumpId: "jump-b",
};

const EVIDENCE: EvidenceLine[] = [
  { tag: "for", text: '"Ammo" and "Fire" appear in both' },
  { tag: "for", text: "A's category LogShooter is logged in B" },
  { tag: "against", text: "B's lines were committed at 16:10, after A was logged at 16:04" },
];

const NOT_CHANGED = "Her marks could not be changed.";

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

/** Her window, with no model and no stage; main answers the panel's changes and opens. */
async function open(): Promise<CompanionPage> {
  const companion = await openCompanionPage({
    seed: async ({ config }) => {
      await config.update({ noticeShown: true });
    },
  });
  page = companion;
  companion.electron.invokeHandlers.set("marks:forget", () => undefined);
  companion.electron.invokeHandlers.set("marks:reanchor", () => undefined);
  companion.electron.invokeHandlers.set("ide-bridge:open-location", (): IdeOpenAnswer => ({
    ok: true,
  }));
  return companion;
}

function brain(companion: CompanionPage, event: BrainEvent): void {
  companion.push("brain:event", event);
}

function viewOf(marks: MarkView[], over: Partial<MarksView> = {}): MarksView {
  return { marks, evidence: [], notice: null, awaitingCopy: false, ...over };
}

async function showMarks(companion: CompanionPage, view: MarksView): Promise<void> {
  brain(companion, { type: "marks", view });
  await companion.settle();
}

const IDLE: BrainEvent = { type: "status", state: "idle" };

/** One whole reply of hers, up to the idle that ends her turn; `marked` as her brain sends it. */
async function reply(
  companion: CompanionPage,
  id: string,
  words: string,
  marked?: EvidenceLine[],
): Promise<void> {
  brain(companion, {
    type: "status",
    state: "thinking",
    spoken: false,
    initiated: false,
    reply: id,
  });
  brain(companion, {
    type: "reply-start",
    ...(marked === undefined ? {} : { marked: { evidence: marked } }),
  });
  brain(companion, { type: "text", delta: words });
  brain(companion, { type: "reply-end" });
  brain(companion, IDLE);
  await companion.settle();
}

function card(companion: CompanionPage): HTMLElement | null {
  return companion.byId("marks-panel").querySelector<HTMLElement>(".marks-card");
}

function cardShown(companion: CompanionPage): boolean {
  const found = card(companion);
  return found !== null && companion.isShown(found);
}

function row(companion: CompanionPage, label: "A" | "B"): HTMLElement {
  const found = companion
    .byId("marks-panel")
    .querySelector<HTMLElement>(`.marks-row[data-label="${label}"]`);
  if (!found) throw new Error(`The panel has no row for ${label}.`);
  return found;
}

function rows(companion: CompanionPage): string[] {
  return companion
    .queryAll<HTMLElement>("#marks-panel .marks-row")
    .map((element) => element.dataset["label"] ?? "?");
}

/** The log element of her reply with this id, if it has been drawn. */
function herElement(companion: CompanionPage, id: string): HTMLElement | undefined {
  return companion
    .queryAll<HTMLElement>("#log-list .log-her")
    .find((element) => element.dataset["replyId"] === id);
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

describe("his marks in a panel on her page", () => {
  it(
    "the panel shows from the first mark and stays across replies until both are cleared",
    async () => {
      const companion = await open();
      expect(card(companion)).toBeNull();

      await showMarks(companion, viewOf([WARNING_A]));
      expect(cardShown(companion)).toBe(true);
      expect(rows(companion)).toEqual(["A"]);
      // Not in a reply's card slot: pinned in its own region, above her words.
      const region = companion.byId("marks-panel");
      expect(region.closest(".live-scroll")).toBeNull();
      expect(region.compareDocumentPosition(companion.byId("reply")) & 4).toBe(4);

      await reply(companion, "r1", "What would you like to know about it?");
      expect(cardShown(companion)).toBe(true);

      await showMarks(companion, viewOf([WARNING_A, CHANGE_B], { evidence: EVIDENCE }));
      expect(rows(companion)).toEqual(["A", "B"]);
      await reply(companion, "r2", "They may be linked.", EVIDENCE);
      expect(cardShown(companion)).toBe(true);

      // The same view again (desktop main re-sends it on attach and on load) changes nothing.
      const before = card(companion);
      await showMarks(companion, viewOf([WARNING_A, CHANGE_B], { evidence: EVIDENCE }));
      expect(card(companion)).toBe(before);

      // One cleared: the other stays.
      await showMarks(companion, viewOf([CHANGE_B]));
      expect(rows(companion)).toEqual(["B"]);
      await reply(companion, "r3", "B is still marked.");
      expect(cardShown(companion)).toBe(true);

      // Both cleared: the panel goes, and her reply is still there to read.
      await showMarks(companion, viewOf([]));
      expect(card(companion)).toBeNull();
      expect(companion.byId("marks-panel").children).toHaveLength(0);
      expect(companion.isShown("balloon")).toBe(true);
      expect(companion.text("reply")).toBe("B is still marked.");

      // With nothing else to show, the panel alone opens her balloon, and closes it when it goes.
      companion.click("balloon-close");
      await companion.settle();
      expect(companion.isShown("balloon")).toBe(false);
      await showMarks(companion, viewOf([WARNING_A]));
      expect(companion.isShown("balloon")).toBe(true);
      expect(cardShown(companion)).toBe(true);
      await showMarks(companion, viewOf([]));
      expect(card(companion)).toBeNull();

      // With the conversation open, it stays pinned there too.
      companion.click("log-toggle");
      await companion.settle();
      await showMarks(companion, viewOf([WARNING_A]));
      expect(cardShown(companion)).toBe(true);
      await reply(companion, "r4", "Still here.");
      expect(cardShown(companion)).toBe(true);
      companion.click("log-close");
      await companion.settle();
      expect(cardShown(companion)).toBe(true);
    },
    testLimit(30_000),
  );

  it(
    "each row shows label, source, place, revision and the preview",
    async () => {
      const companion = await open();
      await showMarks(companion, viewOf([WARNING_A, CHANGE_B], { evidence: EVIDENCE }));

      const a = row(companion, "A");
      expect(companion.text(a.querySelector(".marks-label") as Element)).toBe("A");
      expect(companion.text(a.querySelector(".marks-where") as Element)).toBe(
        "Unreal log · ShooterGame.log:4212 · 16:04:33 · Warning · LogShooter",
      );
      expect(companion.text(a.querySelector(".marks-preview") as Element)).toBe(WARNING_A.preview);
      // When it was taken, as a time a reader can be given exactly.
      const taken = a.querySelector<HTMLElement>("time.marks-taken");
      expect(taken?.getAttribute("datetime")).toBe(new Date(T_A).toISOString());
      expect(companion.text(taken as Element)).toBe(`taken ${clock(T_A)}`);
      expect(a.querySelector(".marks-more")).toBeNull();
      // A has nowhere to open.
      expect(a.querySelector(".marks-open")).toBeNull();

      const b = row(companion, "B");
      expect(companion.text(b.querySelector(".marks-where") as Element)).toBe(
        "VS Code · Source/Shooter/MyActor.cpp:118-131 · main @ 3f2a91c · committed",
      );
      // Its text is set as text, never as markup.
      const preview = b.querySelector<HTMLElement>(".marks-preview");
      expect(preview?.textContent).toBe(CHANGE_B.preview);
      expect(preview?.querySelector("b")).toBeNull();
      expect(companion.text(b.querySelector(".marks-more") as Element)).toBe("(3 more lines)");

      // B opens by its jump id, as an item of her card does.
      companion.click(companion.button("Open", b));
      await companion.settle();
      expect(companion.calls("ide-bridge:open-location").map((call) => call.args)).toEqual([
        ["jump-b"],
      ]);

      // The evidence, each line with its tag, in order; and what the marks are for.
      const lines = companion
        .queryAll<HTMLElement>("#marks-panel .marks-evidence li")
        .map((line) => companion.text(line));
      expect(lines).toEqual([
        'For "Ammo" and "Fire" appear in both',
        "For A's category LogShooter is logged in B",
        "Against B's lines were committed at 16:10, after A was logged at 16:04",
      ]);
      expect(companion.text("marks-panel")).toContain(
        "A and B go with what you say until you clear them.",
      );
      expect(companion.button("Clear both", card(companion) as Element)).toBeTruthy();

      // A mark cut at 4,000 characters says so; one line more is "line".
      await showMarks(
        companion,
        viewOf([WARNING_A, { ...CHANGE_B, moreLines: 1, cut: true }], { evidence: EVIDENCE }),
      );
      expect(companion.text(row(companion, "B").querySelector(".marks-more") as Element)).toBe(
        "(1 more line; cut at 4,000 characters)",
      );
      // One mark alone: the line names it alone.
      await showMarks(companion, viewOf([CHANGE_B]));
      expect(companion.text("marks-panel")).toContain(
        "B goes with what you say until you clear it.",
      );
      expect(companion.queryAll("#marks-panel .marks-evidence")).toHaveLength(0);
    },
    testLimit(30_000),
  );

  it(
    "✕ A forgets A; Clear both forgets both",
    async () => {
      const companion = await open();
      await showMarks(companion, viewOf([WARNING_A, CHANGE_B], { evidence: EVIDENCE }));

      const forgetA = companion.button("✕", row(companion, "A"));
      expect(forgetA.getAttribute("aria-label")).toBe("Forget A");
      companion.click(forgetA);
      await companion.settle();
      expect(companion.calls("marks:forget").map((call) => call.args)).toEqual([["A"]]);

      companion.click(companion.button("Clear both", card(companion) as Element));
      await companion.settle();
      expect(companion.calls("marks:forget").map((call) => call.args)).toEqual([["A"], ["both"]]);
      // The panel follows the daemon's view, not the press: it is still shown until that comes.
      expect(rows(companion)).toEqual(["A", "B"]);
      await showMarks(companion, viewOf([]));
      expect(card(companion)).toBeNull();
    },
    testLimit(30_000),
  );

  it(
    "a change that fails says only that her marks could not be changed",
    async () => {
      const companion = await open();
      await showMarks(companion, viewOf([WARNING_A, CHANGE_B]));

      // Whatever main's error says (a path, say), the page shows its own fixed line.
      companion.failNext("marks:forget", `Error: ${NOT_CHANGED} /home/him/Shooter/secret.log`);
      companion.click(companion.button("✕", row(companion, "B")));
      await companion.settle();
      const status = companion.byId("marks-panel").querySelector<HTMLElement>(".marks-status");
      expect(status?.getAttribute("role")).toBe("status");
      expect(companion.text(status as Element)).toBe(NOT_CHANGED);
      expect(companion.text("marks-panel")).not.toContain("/home/him");
      expect(companion.text("marks-panel")).not.toContain("secret");

      companion.failNext("marks:reanchor", "Error: nope");
      await showMarks(companion, viewOf([{ ...WARNING_A, stale: { gone: true } }, CHANGE_B]));
      expect(companion.text("marks-panel")).not.toContain(NOT_CHANGED);
      companion.click(companion.button("Look for it again", row(companion, "A")));
      await companion.settle();
      const again = companion.byId("marks-panel").querySelector<HTMLElement>(".marks-status");
      expect(companion.text(again as Element)).toBe(NOT_CHANGED);
      expect(companion.strayErrors).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    'a stale mark shows "Use line 131" and "Keep as taken"; a branch change shows "Find it on main"',
    async () => {
      const companion = await open();
      await showMarks(
        companion,
        viewOf([
          { ...CHANGE_B, label: "A", jumpId: "jump-a", stale: { moved: { from: 120, to: 131 } } },
          { ...CHANGE_B, stale: { branch: { was: "feature/ammo", now: "main" } } },
        ]),
      );

      const a = row(companion, "A");
      expect(companion.text(a.querySelector(".marks-stale") as Element)).toBe(
        "Moved from line 120 to 131.",
      );
      companion.click(companion.button("Use line 131", a));
      await companion.settle();
      companion.click(companion.button("Keep as taken", row(companion, "A")));
      await companion.settle();

      const b = row(companion, "B");
      expect(companion.text(b.querySelector(".marks-stale") as Element)).toBe(
        "Marked on feature/ammo; you're on main now.",
      );
      companion.click(companion.button("Find it on main", b));
      await companion.settle();
      companion.click(companion.button("Keep as taken", row(companion, "B")));
      await companion.settle();

      expect(companion.calls("marks:reanchor").map((call) => call.args)).toEqual([
        ["A", true],
        ["A", false],
        ["B", true],
        ["B", false],
      ]);

      // Gone, and a branch left for a bare commit: each in its own words.
      await showMarks(
        companion,
        viewOf([
          { ...WARNING_A, stale: { gone: true } },
          {
            ...CHANGE_B,
            stale: { branch: { was: "main", now: "detached:3f2a91c0d1e2f3a4b5c6" } },
          },
        ]),
      );
      expect(companion.text(row(companion, "A").querySelector(".marks-stale") as Element)).toBe(
        "No longer where it was marked.",
      );
      expect(companion.button("Look for it again", row(companion, "A"))).toBeTruthy();
      expect(companion.button("Find it on commit 3f2a91c", row(companion, "B"))).toBeTruthy();

      // A mark that is not stale has neither button.
      await showMarks(companion, viewOf([WARNING_A]));
      expect(row(companion, "A").querySelector(".marks-stale-actions")).toBeNull();
    },
    testLimit(30_000),
  );

  it(
    'a hidden mark shows "A is hidden: that window is excluded now" and no text',
    async () => {
      const companion = await open();
      // As the daemon sends a hidden mark, with a jump id it should never have been given.
      const hidden: MarkView = {
        ...WARNING_A,
        source: "Firefox",
        place: null,
        revision: null,
        preview: "",
        hidden: true,
        jumpId: "jump-hidden",
      };
      await showMarks(companion, viewOf([hidden, CHANGE_B]));

      const a = row(companion, "A");
      expect(companion.text(a)).toBe("A A is hidden: that window is excluded now ✕");
      expect(a.querySelector(".marks-preview")).toBeNull();
      expect(a.querySelector(".marks-where")).toBeNull();
      expect(a.querySelector(".marks-taken")).toBeNull();
      expect(a.querySelector(".marks-open")).toBeNull();
      expect(a.textContent).not.toContain("Firefox");
      // It can still be forgotten.
      companion.click(companion.button("✕", a));
      await companion.settle();
      expect(companion.calls("marks:forget").map((call) => call.args)).toEqual([["A"]]);
      // Only B goes with what he says now.
      expect(companion.text("marks-panel")).toContain(
        "B goes with what you say until you clear it.",
      );

      // Both hidden: neither goes with him, and nothing says they do.
      await showMarks(companion, viewOf([hidden, { ...hidden, label: "B" }]));
      expect(companion.text("marks-panel")).not.toContain("go with what you say");
      expect(companion.text("marks-panel")).toContain("B is hidden: that window is excluded now");
    },
    testLimit(30_000),
  );

  it(
    "labels and evidence are announced through the live region",
    async () => {
      const companion = await open();
      const region = companion.byId("marks-panel");
      // A polite live region that is there before anything is put in it.
      expect(region.getAttribute("aria-live")).toBe("polite");
      expect(region.getAttribute("aria-hidden")).toBeNull();

      const notice = "B: your change in MyActor.cpp, lines 118 to 131, committed, on main.";
      await showMarks(companion, viewOf([WARNING_A, CHANGE_B], { evidence: EVIDENCE, notice }));
      const said = region.textContent ?? "";
      for (const part of [notice, "A", "B", ...EVIDENCE.map((line) => line.text)]) {
        expect(said).toContain(part);
      }
      // Nothing inside is kept from a screen reader, or made a region of its own that is off.
      expect(region.querySelectorAll('[aria-live="off"]')).toHaveLength(0);
      const kept = [...region.querySelectorAll<HTMLElement>('[aria-hidden="true"]')].map(
        (element) => (element.textContent ?? "").trim(),
      );
      expect(kept.every((text) => text === "·")).toBe(true);
      // The rows are labelled for him: a list of the marks, the evidence as a list of its own.
      expect(region.querySelector(".marks-card")?.getAttribute("aria-label")).toBe(
        "Your marks A and B",
      );
      expect(region.querySelector(".marks-evidence")?.getAttribute("aria-label")).toBe(
        "What speaks for and against a link",
      );
    },
    testLimit(30_000),
  );

  it(
    "a first press waiting for a copy says to copy the text and press the mark key again",
    async () => {
      const companion = await open();
      const notice =
        "I can't see selections in this program. Copy it, then press the mark key again.";
      await showMarks(companion, viewOf([], { awaitingCopy: true, notice }));
      expect(cardShown(companion)).toBe(true);
      expect(companion.text("marks-panel")).toContain(
        "Copy the text, then press the mark key again.",
      );
      expect(companion.text("marks-panel")).toContain(notice);
      expect(companion.queryAll("#marks-panel .marks-row")).toHaveLength(0);

      // The copy came: the waiting line goes.
      await showMarks(companion, viewOf([WARNING_A]));
      expect(companion.text("marks-panel")).not.toContain("press the mark key again");
    },
    testLimit(30_000),
  );

  it(
    "the panel never takes focus as it appears or changes",
    async () => {
      const companion = await open();
      companion.push("ui:focus-input");
      await companion.settle();
      const input = companion.byId("ask-input");
      expect(companion.document.activeElement).toBe(input);

      await showMarks(companion, viewOf([WARNING_A]));
      await showMarks(companion, viewOf([WARNING_A, { ...CHANGE_B, stale: { gone: true } }]));
      await showMarks(companion, viewOf([CHANGE_B], { evidence: EVIDENCE, notice: "Forgot A." }));
      expect(companion.document.activeElement).toBe(input);

      // He reaches it with Tab like any other control: plain buttons, none put first.
      const panel = companion.byId("marks-panel");
      expect(panel.querySelectorAll("[autofocus]")).toHaveLength(0);
      const order = [...panel.querySelectorAll<HTMLElement>("[tabindex]")].map((element) =>
        element.getAttribute("tabindex"),
      );
      expect(order.every((index) => Number(index) <= 0)).toBe(true);
      for (const button of panel.querySelectorAll<HTMLElement>("button")) {
        expect(button.getAttribute("type")).toBe("button");
      }
    },
    testLimit(30_000),
  );

  it(
    "everything works with no stage",
    async () => {
      const companion = await open();
      // No stage was made (the stand-in stage is not loaded in this file), and her stand-in
      // picture is all there is where she would stand.
      expect(Reflect.get(globalThis, Symbol.for("astra-navi.test.stage"))).toBeUndefined();
      expect(companion.isShown("stand-in")).toBe(true);

      await showMarks(companion, viewOf([WARNING_A, CHANGE_B], { evidence: EVIDENCE }));
      expect(cardShown(companion)).toBe(true);
      await reply(companion, "r1", "They may be linked.", EVIDENCE);
      expect(cardShown(companion)).toBe(true);
      companion.click(companion.button("Open", row(companion, "B")));
      companion.click(companion.button("✕", row(companion, "A")));
      await companion.settle();
      expect(companion.calls("ide-bridge:open-location").map((call) => call.args)).toEqual([
        ["jump-b"],
      ]);
      expect(companion.calls("marks:forget").map((call) => call.args)).toEqual([["A"]]);
      await showMarks(companion, viewOf([CHANGE_B]));
      expect(rows(companion)).toEqual(["B"]);
      expect(herElement(companion, "r1")?.querySelector(".marks-evidence")).not.toBeNull();
      expect(companion.strayErrors).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "a reply asked with marks keeps its evidence lines in the log, never the mark text",
    async () => {
      const companion = await open();
      await showMarks(companion, viewOf([WARNING_A, CHANGE_B], { evidence: EVIDENCE }));
      await reply(
        companion,
        "r1",
        "They may be linked: B touches the ammo pool A warns about.",
        EVIDENCE,
      );
      await reply(companion, "r2", "Anything else?");

      const asked = herElement(companion, "r1");
      const evidence = asked?.querySelector<HTMLElement>(".marks-evidence");
      expect(evidence).toBeTruthy();
      // The log is closed, so the lines are read as they are kept, not as shown.
      expect(
        [...(evidence?.querySelectorAll<HTMLElement>("li") ?? [])].map((line) => [
          line.dataset["tag"],
          (line.textContent ?? "").replace(/\s+/g, " ").trim(),
        ]),
      ).toEqual([
        ["for", 'For "Ammo" and "Fire" appear in both'],
        ["for", "For A's category LogShooter is logged in B"],
        ["against", "Against B's lines were committed at 16:10, after A was logged at 16:04"],
      ]);
      // Under her words, before the meta line.
      expect(evidence?.previousElementSibling?.classList.contains("reply")).toBe(true);
      // Evidence lines only: no mark text, preview, place or source.
      const entry = asked?.textContent ?? "";
      for (const kept of [
        CANARY,
        WARNING_A.preview,
        CHANGE_B.place ?? "",
        "Unreal log",
        "VS Code",
      ]) {
        expect(entry).not.toContain(kept);
      }
      // A reply not asked with marks keeps none.
      expect(herElement(companion, "r2")?.querySelector(".marks-evidence")).toBeNull();

      // Both cleared: the reply scrolled back to still says what it weighed.
      await showMarks(companion, viewOf([]));
      expect(herElement(companion, "r1")?.querySelector(".marks-evidence")).not.toBeNull();
      companion.click("log-toggle");
      await companion.settle();
      expect(companion.text(herElement(companion, "r1") as Element)).toContain(
        "Against B's lines were committed at 16:10",
      );
      expect(companion.text("log-list")).not.toContain(CANARY);

      // Nothing the page sent to main carries the mark text.
      expect(JSON.stringify(companion.calls())).not.toContain(CANARY);
    },
    testLimit(30_000),
  );
});
