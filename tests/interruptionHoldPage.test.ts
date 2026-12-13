import type { HTMLElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrainEvent, VoiceEvent } from "../src/shared/ipc.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

/**
 * Her work paused for his words (phase 8B-1), on her real page
 * (`tests/helpers/rendererHarness.ts`): the status pill while the work is held, an approval he
 * spoke over, the captions of what was waiting, and the "Not read aloud" mark on a reply whose
 * speech was dropped before its end. The events are the ones her brain and voice send the
 * window; the page's own code draws what they mean.
 */

const MARK = "Not read aloud";
const WAIT_MS = 4_000;

let page: CompanionPage | null = null;

afterEach(async () => {
  vi.useRealTimers();
  const closing = page;
  page = null;
  await closing?.close();
});

/** Her window, with one exchange from an earlier session in her archive when asked. */
async function open(options: { earlier?: boolean } = {}): Promise<CompanionPage> {
  const companion = await openCompanionPage({
    beforeLoad: async ({ daemon }) => {
      if (!options.earlier) return;
      await daemon.getArchive()?.add({
        at: new Date(Date.now() - 3_600_000).toISOString(),
        said: "An earlier question",
        reply: "An earlier answer",
        outside: false,
      });
    },
  });
  page = companion;
  return companion;
}

function brain(companion: CompanionPage, event: BrainEvent): void {
  companion.push("brain:event", event);
}

function voice(companion: CompanionPage, event: VoiceEvent): void {
  companion.push("voice:event", event);
}

function thinking(reply: string): BrainEvent {
  return { type: "status", state: "thinking", spoken: true, initiated: false, reply };
}

const IDLE: BrainEvent = { type: "status", state: "idle" };

/** One reply of hers, from its start up to (not including) the idle that ends it. */
function startReply(companion: CompanionPage, reply: string, text: string): void {
  brain(companion, thinking(reply));
  brain(companion, { type: "reply-start" });
  brain(companion, { type: "text", delta: text });
  brain(companion, { type: "reply-end" });
}

/** The log element of her reply with this id, if it has been drawn. */
function herElement(companion: CompanionPage, reply: string): HTMLElement | undefined {
  return companion
    .queryAll<HTMLElement>("#log-list .log-her")
    .find((element) => element.dataset["replyId"] === reply);
}

function marksIn(element: HTMLElement | undefined): HTMLElement[] {
  return element ? [...element.querySelectorAll<HTMLElement>(".not-read-aloud")] : [];
}

function pill(companion: CompanionPage): { label: string; stop: boolean } {
  return { label: companion.text("status-pill-label"), stop: companion.isShown("status-stop") };
}

describe("the window while her work waits for his words", () => {
  it("the Not read aloud mark is on the right reply's element", async () => {
    const companion = await open();
    startReply(companion, "r1", "The first answer.");
    brain(companion, IDLE);
    startReply(companion, "r2", "The second answer.");
    brain(companion, IDLE);
    await companion.settle();
    voice(companion, { type: "unspoken", reply: "r1" });
    await companion.settle();

    const first = herElement(companion, "r1");
    expect(marksIn(first).map((mark) => mark.textContent)).toEqual([MARK]);
    expect(marksIn(herElement(companion, "r2"))).toEqual([]);
    expect(companion.queryAll(".not-read-aloud")).toHaveLength(1);
    // Never on the balloon: only the reply's own element in the log carries it.
    expect(companion.byId("reply").querySelector(".not-read-aloud")).toBeNull();

    // Its speech was dropped before its entry was finished: the mark is there once it is drawn.
    startReply(companion, "r3", "The third answer.");
    voice(companion, { type: "unspoken", reply: "r3" });
    await companion.settle();
    expect(herElement(companion, "r3")).toBeUndefined();
    brain(companion, IDLE);
    await companion.settle();
    expect(marksIn(herElement(companion, "r3")).map((mark) => mark.textContent)).toEqual([MARK]);
    expect(companion.queryAll(".not-read-aloud")).toHaveLength(2);
  });

  it("the mark sits right before the time and Copy line, and appears once after a re-render", async () => {
    const companion = await open({ earlier: true });
    startReply(companion, "r1", "An answer she had doubts about.");
    brain(companion, { type: "caution", message: "That file was not saved." });
    brain(companion, IDLE);
    startReply(companion, "r2", "A plain answer.");
    brain(companion, IDLE);
    await companion.settle();
    voice(companion, { type: "unspoken", reply: "r1" });
    voice(companion, { type: "unspoken", reply: "r2" });
    await companion.settle();

    const [withCaution] = marksIn(herElement(companion, "r1"));
    expect(withCaution?.previousElementSibling?.classList.contains("caution")).toBe(true);
    expect(withCaution?.nextElementSibling?.classList.contains("log-meta")).toBe(true);
    const [plain] = marksIn(herElement(companion, "r2"));
    expect(plain?.previousElementSibling?.classList.contains("reply")).toBe(true);
    expect(plain?.nextElementSibling?.classList.contains("log-meta")).toBe(true);

    // The same word twice adds nothing.
    voice(companion, { type: "unspoken", reply: "r1" });
    await companion.settle();
    expect(marksIn(herElement(companion, "r1"))).toHaveLength(1);

    // Opening the log puts the earlier session above this one and lays the list out again.
    companion.click("log-toggle");
    await companion.until(
      () => companion.text("log-list").includes("An earlier answer"),
      "the earlier session in the log",
      WAIT_MS,
    );
    const marks = marksIn(herElement(companion, "r1"));
    expect(marks).toHaveLength(1);
    expect(marks[0]?.nextElementSibling?.classList.contains("log-meta")).toBe(true);
    expect(companion.queryAll(".not-read-aloud")).toHaveLength(2);
  });

  it("an edited reply is logged and carries the mark", async () => {
    const companion = await open();
    startReply(companion, "r1", "Booking the flight to Rome now.");
    brain(companion, { type: "hold", state: "held" });
    brain(companion, { type: "hold", state: "settled", how: "edit" });
    voice(companion, { type: "unspoken", reply: "r1" });
    // The edit's own turn follows the cut-off answer with no idle between them.
    brain(companion, thinking("r2"));
    await companion.settle();

    const edited = herElement(companion, "r1");
    expect(edited?.textContent).toContain("Booking the flight to Rome now.");
    expect(marksIn(edited).map((mark) => mark.textContent)).toEqual([MARK]);
    brain(companion, { type: "text", delta: "Paris it is." });
    brain(companion, IDLE);
    await companion.settle();
    expect(herElement(companion, "r2")?.textContent).toContain("Paris it is.");
    expect(companion.queryAll("#log-list .log-her")).toHaveLength(2);
  });

  it("the pill reads Paused, listening while held and Thinking after release", async () => {
    const companion = await open();
    brain(companion, thinking("r1"));
    await companion.settle();
    expect(pill(companion)).toEqual({ label: "Thinking", stop: true });

    brain(companion, { type: "hold", state: "held" });
    await companion.settle();
    expect(pill(companion)).toEqual({ label: "Paused, listening", stop: true });

    brain(companion, { type: "hold", state: "settled", how: "words" });
    await companion.settle();
    expect(pill(companion)).toEqual({ label: "Thinking", stop: true });

    // A reply that ends while held leaves nothing paused behind it.
    brain(companion, { type: "hold", state: "held" });
    brain(companion, IDLE);
    await companion.settle();
    expect(pill(companion).label).toBe("Ready");
  });

  it("a spoken-over approval shows its step text", async () => {
    const companion = await open();
    brain(companion, thinking("r1"));
    brain(companion, {
      type: "permission",
      request: {
        id: "q1",
        title: "Run this command?",
        detail: "npm run build",
        note: null,
        sensitive: false,
        canRemember: false,
      },
    });
    brain(companion, { type: "hold", state: "held" });
    brain(companion, {
      type: "permission-resolved",
      id: "q1",
      allowed: false,
      reason: "spoke-over",
    });
    await companion.settle();

    const steps = (within: string): [string, string][] =>
      companion
        .queryAll<HTMLElement>(`${within} .step`)
        .map((item) => [
          item.querySelector(".step-label")?.textContent ?? "",
          item.querySelector(".step-answer")?.textContent ?? "",
        ]);
    const spokenOver: [string, string][] = [
      ["Run this command", "Not approved: you spoke over the question"],
    ];
    expect(steps("#trail")).toEqual(spokenOver);

    brain(companion, { type: "hold", state: "settled", how: "edit" });
    brain(companion, IDLE);
    await companion.settle();
    expect(steps("#log-list")).toEqual(spokenOver);
  });

  it("after an edit the next caption is his new words, and attached the queued one follows", async () => {
    const companion = await open();
    // The page's clock only: each thing is said at a known moment, before or during the pause.
    vi.useFakeTimers({ toFake: ["Date"] });
    let now = Date.now();
    const at = (ms: number): void => {
      now += ms;
      vi.setSystemTime(now);
    };
    // The log is closed, so its captions are read as written rather than as shown.
    const captions = (): string[] =>
      companion.queryAll<HTMLElement>("#log-list .log-said").map((said) => said.textContent ?? "");

    const editOver = async (round: string): Promise<void> => {
      voice(companion, { type: "heard", text: `Book a flight ${round}` });
      startReply(companion, `${round}-1`, "Booking it.");
      voice(companion, { type: "heard", text: `Queued before ${round}` });
      await companion.settle();
      at(1_000);
      brain(companion, { type: "hold", state: "held" });
      await companion.settle();
      at(500);
      voice(companion, { type: "heard", text: `Make it Paris ${round}` });
      brain(companion, { type: "hold", state: "settled", how: "edit" });
      brain(companion, thinking(`${round}-2`));
      brain(companion, { type: "text", delta: "Paris it is." });
      brain(companion, IDLE);
      await companion.settle();
      at(1_000);
    };

    await editOver("one");
    expect(captions()).toEqual(["Book a flight one", "Make it Paris one"]);

    // Attached, her daemon keeps what was queued before the pause and answers it after the edit.
    companion.pushPresence({ attached: true });
    await companion.settle();
    await editOver("two");
    brain(companion, thinking("two-3"));
    brain(companion, { type: "text", delta: "And the queued one." });
    brain(companion, IDLE);
    await companion.settle();
    expect(captions().slice(2)).toEqual([
      "Book a flight two",
      "Make it Paris two",
      "Queued before two",
    ]);
  });

  it("a pause that ends without having begun here leaves the captions as they were", async () => {
    // The window was reloaded while her work was held: it saw the end of the pause, not its start.
    const companion = await open();
    voice(companion, { type: "heard", text: "What is the weather" });
    await companion.settle();
    brain(companion, { type: "hold", state: "settled", how: "words" });
    brain(companion, thinking("r1"));
    brain(companion, { type: "text", delta: "Sunny." });
    brain(companion, IDLE);
    await companion.settle();
    expect(
      companion.queryAll<HTMLElement>("#log-list .log-said").map((said) => said.textContent),
    ).toEqual(["What is the weather"]);
  });

  it("remembers the newest 50 replies not read aloud, and lets the oldest go", async () => {
    const companion = await open();
    // Their speech was dropped before any of their entries was drawn.
    for (let index = 0; index <= 50; index++) {
      voice(companion, { type: "unspoken", reply: `u${index}` });
    }
    await companion.settle();
    for (const reply of ["u0", "u1", "u50"]) {
      startReply(companion, reply, `Answer ${reply}.`);
      brain(companion, IDLE);
    }
    await companion.settle();
    expect(marksIn(herElement(companion, "u0"))).toEqual([]);
    expect(marksIn(herElement(companion, "u1"))).toHaveLength(1);
    expect(marksIn(herElement(companion, "u50"))).toHaveLength(1);
  });
});
