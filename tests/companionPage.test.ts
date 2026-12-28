import type { HTMLButtonElement, HTMLElement, HTMLInputElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrainEvent, PastExchange } from "../src/shared/ipc.ts";
import { FAILURE_WORDS, REFUSAL_WORDS } from "../src/shared/plainWords.ts";
import { openCompanionPage, type CompanionPage, type CompanionPageOptions } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

/** What he sees and presses in her window, on her real page. */

const MODEL = { url: "astra-model://model/1/test-character.pmx", hash: "companion1234567" };

let page: CompanionPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

async function open(options: CompanionPageOptions = {}): Promise<CompanionPage> {
  page = await openCompanionPage({
    model: MODEL,
    seed: async ({ config }) => {
      await config.update({ noticeShown: true });
    },
    ...options,
  });
  return page;
}

async function brain(companion: CompanionPage, event: BrainEvent): Promise<void> {
  companion.push("brain:event", event);
  await companion.settle();
}

function thinking(reply: string): BrainEvent {
  return { type: "status", state: "thinking", spoken: false, initiated: false, reply };
}

/** Only this test's events answer what he says: the page's real daemon would look for a brain. */
function answerNothing(companion: CompanionPage): void {
  companion.electron.onHandlers.set("chat:send", [() => undefined]);
}

const said = (companion: CompanionPage): unknown[] =>
  companion.calls("chat:send").map((call) => call.args[0]);

function layout(companion: CompanionPage): unknown {
  return companion.calls("window:layout").at(-1)?.args[0];
}

describe("an answer that failed", { timeout: testLimit(30_000) }, () => {
  it("says it in one plain sentence, folds the exact text away and asks again on the button", async () => {
    const companion = await open();
    answerNothing(companion);
    companion.push("voice:event", { type: "heard", text: "How is my PC doing?" });
    await brain(companion, thinking("r1"));
    await brain(companion, {
      type: "error",
      message: "llama_decode: failed to decode, ret = 1",
      failure: FAILURE_WORDS.oom,
    });
    expect(companion.text("reply")).toContain(FAILURE_WORDS.oom.sentence);
    expect(companion.text("reply")).not.toContain("llama_decode");
    expect(companion.byId("failure-details").hasAttribute("open")).toBe(false);
    expect(companion.byId("failure-text").textContent).toBe(
      "llama_decode: failed to decode, ret = 1",
    );
    expect(companion.text("failure-button")).toBe(FAILURE_WORDS.oom.button);
    await brain(companion, { type: "status", state: "idle" });
    companion.click("failure-button");
    await companion.settle();
    expect(said(companion)).toEqual(["How is my PC doing?"]);
  });

  it("opens the settings where a smaller brain helps", async () => {
    const companion = await open();
    await brain(companion, {
      type: "error",
      message: "0.4 tokens a second",
      failure: FAILURE_WORDS["too-slow"],
    });
    companion.click("failure-button");
    await companion.settle();
    expect(companion.calls("ui:open-settings")).toHaveLength(1);
    expect(said(companion)).toEqual([]);
  });

  it("starts a new conversation where the old one does not fit any more, and only on the press", async () => {
    const companion = await open();
    let started = 0;
    companion.electron.invokeHandlers.set("chat:new", () => {
      started += 1;
    });
    await brain(companion, {
      type: "error",
      message: "n_ctx exceeded",
      failure: REFUSAL_WORDS["too-long"],
    });
    expect(started).toBe(0);
    expect(companion.text("failure-button")).toBe(REFUSAL_WORDS["too-long"].button);
    companion.click("failure-button");
    await companion.settle();
    expect(started).toBe(1);
    expect(companion.isShown("failure")).toBe(false);
    expect(companion.isShown("ask")).toBe(true);
  });

  it("goes with the next answer", async () => {
    const companion = await open();
    await brain(companion, { type: "error", message: "boom" });
    expect(companion.text("reply")).toContain(FAILURE_WORDS.other.sentence);
    expect(companion.isShown("failure")).toBe(true);
    await brain(companion, thinking("r2"));
    await brain(companion, { type: "text", delta: "All good." });
    await brain(companion, { type: "reply-end" });
    await brain(companion, { type: "status", state: "idle" });
    expect(companion.isShown("failure")).toBe(false);
  });
});

describe("what she is doing", { timeout: testLimit(30_000) }, () => {
  it("is said on the plate, and by its step in the balloon while that runs", async () => {
    const companion = await open();
    const plate = (): string => companion.text("status-pill-label");
    const step = (): HTMLElement => companion.query<HTMLElement>("#trail .step");
    await brain(companion, thinking("r1"));
    // Nothing is said yet: no empty balloon stands above her.
    expect(plate()).toBe("Thinking");
    expect(companion.isShown("balloon")).toBe(false);
    expect(companion.isShown("status-stop")).toBe(true);

    await brain(companion, { type: "activity", label: "Looking through your Downloads folder" });
    expect(companion.isShown("balloon")).toBe(true);
    expect(step().textContent).toBe("Looking through your Downloads folder");
    expect(step().dataset["runs"]).toBe("true");
    expect(plate()).toBe("Working");
    // With her balloon closed, only the plate can say what it is.
    companion.click("balloon-close");
    await companion.settle();
    expect(plate()).toBe("Looking through your Downloads folder");

    await brain(companion, { type: "activity-ended", ok: true });
    expect(step().dataset["runs"]).toBeUndefined();
    expect(companion.isShown("balloon")).toBe(false);
    expect(plate()).toBe("Thinking");
    await brain(companion, { type: "text", delta: "There are 12 files." });
    expect(plate()).toBe("Answering");
    await brain(companion, { type: "reply-end" });
    await brain(companion, { type: "status", state: "idle" });
    expect(plate()).toBe("Ready");
  });

  it("ends a step that never said so at her next word, and marks one that did nothing", async () => {
    const companion = await open();
    const steps = (): (string | undefined)[][] =>
      companion
        .queryAll<HTMLElement>("#trail .step")
        .map((item) => [item.dataset["runs"], item.dataset["ended"]]);
    await brain(companion, thinking("r1"));
    await brain(companion, { type: "activity", label: "Looking at your calendar" });
    expect(steps()).toEqual([["true", undefined]]);
    await brain(companion, { type: "text", delta: "You are free." });
    expect(steps()).toEqual([[undefined, undefined]]);
    await brain(companion, { type: "activity", label: "Clicking on Save" });
    await brain(companion, { type: "activity-ended", ok: false });
    expect(steps()).toEqual([
      [undefined, undefined],
      [undefined, "didnt-work"],
    ]);
  });
});

describe("the button under a failed answer", { timeout: testLimit(30_000) }, () => {
  it("asks once, however often it is pressed, and is back when that failed too", async () => {
    const companion = await open();
    const fails = async (reply: string): Promise<void> => {
      await brain(companion, thinking(reply));
      await brain(companion, { type: "error", message: "x", failure: FAILURE_WORDS.other });
      await brain(companion, { type: "status", state: "idle" });
    };
    answerNothing(companion);
    companion.push("voice:event", { type: "heard", text: "Order one pizza" });
    await fails("r1");
    const button = companion.byId<HTMLButtonElement>("failure-button");
    const press = (detail: number): void => {
      button.dispatchEvent(new companion.window.MouseEvent("click", { bubbles: true, detail }));
    };
    press(1);
    press(2);
    press(1);
    press(0);
    await companion.settle();
    expect(said(companion)).toEqual(["Order one pizza"]);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    await fails("r2");
    expect(button.hasAttribute("aria-disabled")).toBe(false);
    press(1);
    expect(said(companion)).toEqual(["Order one pizza", "Order one pizza"]);
  });
});

describe("the message box", { timeout: testLimit(30_000) }, () => {
  it("opens with examples, which fold away and say themselves when pressed", async () => {
    const companion = await open();
    answerNothing(companion);
    companion.push("ui:focus-input");
    await companion.settle();
    expect(companion.isShown("chips")).toBe(true);
    companion.click("ask-ideas-title");
    expect(companion.isShown("chips")).toBe(false);
    expect(companion.byId("ask-ideas-title").getAttribute("aria-expanded")).toBe("false");
    companion.click("ask-ideas-title");
    companion.click(companion.button("What's on my screen?", "chips"));
    await companion.settle();
    expect(said(companion)).toEqual(["What's on my screen?"]);
  });

  it("offers only what works with what he has set up", async () => {
    const companion = await open();
    companion.push("ui:focus-input");
    const offered = async (senses: Record<string, unknown>): Promise<string> => {
      companion.pushPresence({ senses: senses as never });
      await companion.settle();
      return companion.queryAll("#chips .chip").map((chip) => chip.textContent).join("|");
    };
    const bare = await offered({ machines: [], hasCalendar: false, hearingPc: false });
    expect(bare).toContain("How is my PC doing?");
    expect(bare).not.toMatch(/schedule|did they just say|nas/);
    const all = await offered({ machines: ["nas"], hasCalendar: true, hearingPc: true });
    expect(all).toContain("What's on my schedule today?");
    expect(all).toContain("What did they just say?");
    expect(all).toContain("How is nas doing?");
    // Asking the other PC runs a command there.
    expect(await offered({ machines: ["nas"], handsOff: true })).not.toContain("nas");
  });

  it("puts what still wants an end into the box instead of sending it", async () => {
    const companion = await open();
    companion.push("ui:focus-input");
    await companion.settle();
    companion.click(companion.button("Remind me in 20 minutes to…", "chips"));
    await companion.settle();
    expect(said(companion)).toEqual([]);
    expect(companion.textarea("ask-input").value).toBe("Remind me in 20 minutes to ");
  });

  it("takes a file he chooses the same way as one he drops on her", async () => {
    const companion = await open();
    const taken: unknown[] = [];
    companion.electron.invokeHandlers.set("files:drop", (_event: unknown, paths: unknown) => {
      taken.push(paths);
      return {
        attachments: [{ kind: "document", name: "notes.txt", path: "/home/sam/notes.txt" }],
        avatarsLoaded: [],
        calendarAdded: [],
        ignoredPaths: [],
      };
    });
    companion.push("ui:focus-input");
    await companion.settle();
    const picker = companion.byId<HTMLInputElement>("ask-files");
    let opened = 0;
    picker.click = () => {
      opened += 1;
    };
    companion.click("ask-attach");
    expect(opened).toBe(1);
    Object.defineProperty(picker, "files", {
      configurable: true,
      value: [{ path: "/home/sam/notes.txt", name: "notes.txt" }],
    });
    companion.fire("ask-files", "change");
    await companion.settle();
    expect(taken).toEqual([["/home/sam/notes.txt"]]);
    expect(companion.text("attachments")).toContain("notes.txt");
    // Nothing is sent before he does it.
    expect(said(companion)).toEqual([]);
  });

  it("takes a pasted file, says so of a copied picture, and leaves pasted words alone", async () => {
    const companion = await open();
    const taken: unknown[] = [];
    companion.electron.invokeHandlers.set("files:drop", (_event: unknown, paths: unknown) => {
      taken.push(paths);
      return { attachments: [], avatarsLoaded: [], calendarAdded: [], ignoredPaths: [] };
    });
    companion.push("ui:focus-input");
    await companion.settle();
    const paste = (files: { path?: string; name: string }[], types: string[]): boolean => {
      const event = new companion.window.Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { files, types } });
      companion.byId("ask-input").dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(paste([{ name: "cells.png" }], ["text/plain", "Files"])).toBe(false);
    expect(taken).toEqual([]);
    expect(paste([{ path: "/home/sam/plan.pdf", name: "plan.pdf" }], ["Files"])).toBe(true);
    await companion.settle();
    expect(taken).toEqual([["/home/sam/plan.pdf"]]);
    expect(paste([{ name: "image.png" }], ["Files"])).toBe(true);
    await companion.settle();
    expect(taken).toHaveLength(1);
    expect(companion.text("caution")).toContain("Save it first");
  });
});

describe("the buttons beside her", { timeout: testLimit(30_000) }, () => {
  it("are four with names, and the rest is one step further", async () => {
    const companion = await open();
    const shown = companion
      .queryAll<HTMLButtonElement>("#mini-toolbar button")
      .filter((button) => companion.isShown(button))
      .map((button) => button.textContent?.replace(/\s+/g, " ").trim());
    expect(shown).toHaveLength(4);
    for (const name of shown) expect(name).toMatch(/\w/);
    expect(companion.isShown("controls-more")).toBe(false);
    companion.click("tb-more");
    expect(companion.isShown("controls-more")).toBe(true);
    expect(companion.byId("tb-more").getAttribute("aria-expanded")).toBe("true");
    // Another panel takes its place; both are never up.
    companion.click("emote-popover-toggle");
    expect(companion.isShown("controls-more")).toBe(false);
    expect(companion.isShown("emote-popover")).toBe(true);
    // Pressed with the keyboard, he goes on inside the panel, and back on "More" after it.
    expect(companion.document.activeElement?.closest("#emote-popover") ?? null).not.toBeNull();
    companion.press("emote-popover", "Escape");
    expect(companion.isShown("emote-popover")).toBe(false);
    expect(companion.document.activeElement?.id).toBe("tb-more");
  });

  it("open the settings and nothing else from the gear", async () => {
    const companion = await open();
    companion.click("tb-settings");
    await companion.settle();
    expect(companion.calls("ui:open-settings")).toHaveLength(1);
    expect(said(companion)).toEqual([]);
  });
});

describe("what is switched on", { timeout: testLimit(30_000) }, () => {
  it("has a sign with a name, and every sign opens the list that says what it means", async () => {
    const companion = await open();
    companion.pushPresence({
      senses: { watching: true, waitingForName: true } as never,
    });
    await companion.settle();
    const signs = companion.queryAll<HTMLButtonElement>("#badges button");
    expect(signs.map((sign) => sign.getAttribute("aria-label"))).toEqual([
      "She sees which window you use",
      "The microphone is on",
    ]);
    // She reads the text of small windows as well (src/core/watch.ts).
    expect(companion.byId("whats-on-list").textContent).toMatch(/name.*reads small ones/);
    expect(companion.isShown("whats-on")).toBe(false);
    companion.click(signs[0] as HTMLButtonElement);
    expect(companion.isShown("whats-on")).toBe(true);
    expect(companion.text("whats-on-list")).toContain("She waits for her name");
    companion.press("whats-on", "Escape");
    expect(companion.isShown("whats-on")).toBe(false);

    companion.click(companion.query<HTMLButtonElement>("#badges button"));
    companion.pushPresence({ senses: { watching: false, waitingForName: false } as never });
    await companion.settle();
    expect(companion.queryAll("#badges button")).toHaveLength(0);
    expect(companion.isShown("whats-on")).toBe(false);
  });
});

describe("the keyboard", { timeout: testLimit(30_000) }, () => {
  const focused = (companion: CompanionPage): string | undefined =>
    companion.window.document.activeElement?.id;

  it("stays on the sign it is on while the app says again what is on", async () => {
    const companion = await open();
    const say = async (senses: Record<string, unknown>): Promise<void> => {
      companion.pushPresence({ senses: senses as never });
      await companion.settle();
    };
    const kinds = (): (string | undefined)[] =>
      companion.queryAll<HTMLElement>("#badges button").map((sign) => sign.dataset["kind"]);
    await say({ watching: true, waitingForName: true, station: { open: true, paired: 1 } });
    expect(kinds()).toEqual(["watching", "station", "waiting-for-name"]);
    const name = companion.query<HTMLButtonElement>('#badges [data-kind="waiting-for-name"]');
    name.focus();
    await say({ watching: false, waitingForName: true, station: { open: true, paired: 2 } });
    expect(kinds()).toEqual(["station", "waiting-for-name"]);
    expect(companion.text(companion.query('#badges [data-kind="station"]'))).toBe("2");
    expect(companion.window.document.activeElement).toBe(name);
    await say({ watching: true, waitingForName: true, station: { open: true, paired: 0 } });
    expect(kinds()).toEqual(["watching", "station", "waiting-for-name"]);
    expect(companion.text(companion.query('#badges [data-kind="station"]'))).toBe("");
    expect(companion.window.document.activeElement).toBe(name);

    // The sign itself is gone: the next one, and with none left the next thing he can use.
    await say({ watching: true, waitingForName: false, station: { open: false, paired: 0 } });
    expect((companion.window.document.activeElement as HTMLElement | null)?.dataset["kind"]).toBe(
      "watching",
    );
    await say({ watching: false, waitingForName: false, station: { open: false, paired: 0 } });
    expect(focused(companion)).toBe("log-toggle");
  });

  it("goes back to the sign that opened the list", async () => {
    const companion = await open();
    companion.pushPresence({ senses: { watching: true, waitingForName: true } as never });
    await companion.settle();
    const name = companion.query<HTMLButtonElement>('#badges [data-kind="waiting-for-name"]');
    companion.click(name);
    companion.byId("whats-on-settings").focus();
    companion.press("whats-on-settings", "Escape");
    expect(companion.isShown("whats-on")).toBe(false);
    expect(companion.window.document.activeElement).toBe(name);
  });

  it("goes back to what opened the conversation, the message box and her reply", async () => {
    const companion = await open();
    const from = companion.byId("mic");
    // The conversation, by its X and by Escape.
    for (const close of ["log-close", null]) {
      companion.byId("log-toggle").focus();
      companion.click("log-toggle");
      await companion.settle();
      expect(companion.byId("log").contains(companion.window.document.activeElement)).toBe(true);
      if (close === null) {
        companion.press("ask-input", "Escape");
      } else {
        companion.byId(close).focus();
        companion.click(close);
      }
      await companion.settle();
      expect(companion.isShown("log")).toBe(false);
      expect(focused(companion), close ?? "Escape").toBe("log-toggle");
    }
    // The message box.
    from.focus();
    companion.push("ui:focus-input");
    await companion.settle();
    expect(focused(companion)).toBe("ask-input");
    companion.press("ask-input", "Escape");
    expect(companion.isShown("ask")).toBe(false);
    expect(focused(companion)).toBe("mic");
    // Her reply.
    await brain(companion, thinking("r1"));
    await brain(companion, { type: "error", message: "x", failure: FAILURE_WORDS.other });
    await brain(companion, { type: "status", state: "idle" });
    companion.byId("balloon-close").focus();
    companion.click("balloon-close");
    expect(companion.isShown("balloon")).toBe(false);
    expect(focused(companion)).toBe("log-toggle");
  });

  it("is left where it is when he was somewhere else", async () => {
    const companion = await open();
    companion.click("log-toggle");
    await companion.settle();
    companion.byId("mic").focus();
    companion.click("log-toggle");
    await companion.settle();
    expect(companion.isShown("log")).toBe(false);
    expect(focused(companion)).toBe("mic");
  });
});

describe("the conversation", { timeout: testLimit(30_000) }, () => {
  /** One exchange an hour, the newest last, as her archive gives them. */
  function past(count: number): PastExchange[] {
    const newest = Date.now() - 3_600_000;
    return Array.from({ length: count }, (_, index) => ({
      at: new Date(newest - (count - 1 - index) * 3_600_000).toISOString(),
      said: `Question ${index + 1}`,
      reply: index % 10 === 0 ? "About the graphics card." : "About something else.",
    }));
  }

  async function openLog(companion: CompanionPage, all: PastExchange[]): Promise<unknown[]> {
    const limits: unknown[] = [];
    companion.electron.invokeHandlers.set(
      "chat:history",
      (_event: unknown, limit: unknown, before: unknown) => {
        limits.push(limit);
        return all
          .filter(({ at }) => before === undefined || at < String(before))
          .slice(-Number(limit));
      },
    );
    companion.click("log-toggle");
    await companion.settle();
    await companion.until(
      () => companion.queryAll(".log-said").length > 0,
      "what was said earlier to be on show",
    );
    return limits;
  }

  const questions = (companion: CompanionPage): string[] =>
    companion
      .queryAll<HTMLElement>(".log-said")
      .filter((row) => !row.classList.contains("log-find-off"))
      .map((row) => /Question \d+/.exec(row.textContent ?? "")?.[0] ?? "");

  it("starts with the newest and shows older ones when asked, once and in order", async () => {
    const companion = await open();
    const limits = await openLog(companion, past(55));
    expect(limits).toEqual([40]);
    expect(questions(companion)).toHaveLength(40);
    companion.click(companion.button("Show older messages", "log-list"));
    await companion.settle();
    expect(limits).toHaveLength(2);
    expect(questions(companion)).toEqual(
      Array.from({ length: 55 }, (_, index) => `Question ${index + 1}`),
    );
    expect(companion.queryAll(".log-older")).toHaveLength(0);
    // No day has its line twice.
    const days = companion.queryAll<HTMLElement>(".log-day").map((row) => row.dataset["day"]);
    expect(new Set(days).size).toBe(days.length);
    expect(layout(companion)).toBe("log");
  });

  it("goes on until there is nothing older, and says so while it searches only a part", async () => {
    const companion = await open();
    await openLog(companion, past(260));
    companion.click("log-find-toggle");
    companion.byId<HTMLInputElement>("log-find-input").value = "Question 30";
    companion.fire("log-find-input", "input");
    expect(companion.text("log-find-result")).toBe(
      "Nothing found in what is shown. Show older messages to look further back.",
    );
    for (let press = 0; press < 3; press += 1) {
      expect(companion.queryAll(".log-older"), `after ${press}`).toHaveLength(1);
      companion.click(companion.button("Show older messages", "log-list"));
      await companion.settle();
    }
    expect(companion.queryAll(".log-older")).toHaveLength(0);
    expect(companion.text("log-find-result")).toBe("1 found");
    companion.press("log-find-input", "Escape");
    expect(questions(companion)).toEqual(
      Array.from({ length: 260 }, (_, index) => `Question ${index + 1}`),
    );
    // What he asked to see stays when she answers again.
    companion.push("voice:event", { type: "heard", text: "Question 261" });
    await brain(companion, thinking("r1"));
    await brain(companion, { type: "text", delta: "Yes." });
    await brain(companion, { type: "status", state: "idle" });
    expect(questions(companion)).toHaveLength(261);
    expect(companion.queryAll(".log-older")).toHaveLength(0);
  });

  it("offers nothing older where there is nothing older", async () => {
    const companion = await open();
    await openLog(companion, past(3));
    expect(companion.queryAll(".log-older")).toHaveLength(0);
  });

  it("finds words in it, says how many, and shows all of it again when closed", async () => {
    const companion = await open();
    await openLog(companion, past(12));
    expect(companion.isShown("log-find")).toBe(false);
    companion.click("log-find-toggle");
    expect(companion.isShown("log-find")).toBe(true);
    companion.byId<HTMLInputElement>("log-find-input").value = "GRAPHICS";
    companion.fire("log-find-input", "input");
    expect(questions(companion)).toEqual(["Question 1", "Question 11"]);
    expect(companion.text("log-find-result")).toBe("2 found");
    companion.byId<HTMLInputElement>("log-find-input").value = "nowhere";
    companion.fire("log-find-input", "input");
    expect(questions(companion)).toEqual([]);
    expect(companion.text("log-find-result")).toBe("Nothing found here.");
    companion.press("log-find-input", "Escape");
    expect(companion.isShown("log-find")).toBe(false);
    expect(companion.isShown("log")).toBe(true);
    expect(questions(companion)).toHaveLength(12);
  });
});

describe("what her page may ask of the app", { timeout: testLimit(30_000) }, () => {
  it("gets forty past exchanges unless it names a number, and never more than two hundred", async () => {
    const companion = await open();
    const archive = companion.daemon.getArchive();
    if (!archive) throw new Error("no archive");
    const latest = vi.spyOn(archive, "latest").mockReturnValue([]);
    const bridge = companion.window as unknown as {
      aichan: { history(limit?: unknown): Promise<PastExchange[]> };
    };
    for (const limit of [undefined, 160, 100_000, 0, "all", 2.5]) await bridge.aichan.history(limit);
    expect(latest.mock.calls.map(([count]) => count)).toEqual([40, 160, 200, 1, 40, 40]);
  });

  it("lets only her own window start a new conversation", async () => {
    const companion = await open();
    const handler = companion.electron.invokeHandlers.get("chat:new");
    if (!handler) throw new Error("chat:new is not registered");
    await expect(handler({ sender: {} } as never)).rejects.toThrow("Not allowed from here.");
  });
});

describe("the first run", { timeout: testLimit(30_000) }, () => {
  it("says how to add a character while there is none, and lets him write all the same", async () => {
    const companion = await openCompanionPage({
      seed: async ({ config }) => {
        await config.update({ noticeShown: true });
      },
    });
    page = companion;
    expect(companion.isShown("first-run")).toBe(true);
    companion.push("ui:focus-input");
    await companion.settle();
    expect(companion.isShown("ask")).toBe(true);
    expect(companion.isShown("first-run")).toBe(true);
    companion.click("import-model");
    await companion.settle();
    expect(companion.calls("model:import")).toHaveLength(1);
  });

  it("takes a click on the figure that stands for her, and lets one beside it through", async () => {
    const companion = await openCompanionPage();
    page = companion;
    const figure = companion.byId("stand-in-body");
    figure.getBoundingClientRect = () => new companion.window.DOMRect(84, 272, 112, 112);
    let now = 10_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 1_000));
    const passes = (x: number, y: number): unknown => {
      const event = { bubbles: true, clientX: x, clientY: y };
      companion.window.document.body.dispatchEvent(new companion.window.MouseEvent("mousemove", event));
      companion.window.document.body.dispatchEvent(
        new companion.window.PointerEvent("pointermove", event),
      );
      return companion.calls("window:silhouette-pass-through").at(-1)?.args[0];
    };
    try {
      expect(passes(20, 300)).toBe(true);
      expect(passes(140, 320)).toBe(false);
      expect(passes(240, 300)).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("stands what she says above the card that offers her a body, not on it", async () => {
    const companion = await openCompanionPage();
    page = companion;
    const size = (id: string, name: string, value: number): void => {
      Object.defineProperty(companion.byId(id), name, { configurable: true, get: () => value });
    };
    const overHer = (): string =>
      companion.document.body.style.getPropertyValue("--over-her");
    const usual = overHer();
    // happy-dom lays nothing out: the card begins 86 px below the top of a stage of 430.
    size("stand-in", "offsetHeight", 430);
    size("first-run", "offsetHeight", 170);
    size("first-run", "offsetTop", 86);
    companion.push("ui:focus-input");
    await companion.settle();
    // Her dock takes 8 + 34 px under the message box, and none of the card.
    expect(overHer()).toBe("390px");
    // On a short screen the card makes way while something stands there, and the place is hers.
    size("first-run", "offsetHeight", 0);
    companion.press("ask-input", "Escape");
    await companion.settle();
    expect(overHer()).toBe(usual);
  });

  it("greets him once, with what to press first and the app's own notice under it", async () => {
    const companion = await openCompanionPage({ model: MODEL });
    page = companion;
    expect(companion.isShown("hello")).toBe(true);
    expect(companion.text("reply")).not.toBe("");
    // The notice is no answer of hers: there is nothing to reply to, copy or report.
    expect(companion.isShown("live-actions")).toBe(false);
    companion.click("hello-ask");
    await companion.settle();
    expect(companion.isShown("ask")).toBe(true);
    expect(companion.isShown("chips")).toBe(true);
    await brain(companion, thinking("r1"));
    await brain(companion, { type: "text", delta: "Hello!" });
    expect(companion.isShown("hello")).toBe(false);
  });

  it("does not greet him again once he closed that", async () => {
    const companion = await open({ seed: async () => undefined });
    expect(companion.isShown("hello")).toBe(true);
    // Left open, it is there again when he is back from the conversation.
    companion.click("log-toggle");
    companion.click("log-toggle");
    expect(companion.isShown("hello")).toBe(true);
    companion.click("balloon-close");
    companion.click("log-toggle");
    companion.click("log-toggle");
    await companion.settle();
    expect(companion.isShown("balloon")).toBe(false);
  });

  it("shows her getting ready in the card and on the plate, and says so once", async () => {
    const companion = await open();
    await brain(companion, {
      type: "setup",
      stage: "downloading",
      label: "Standard",
      progress: 0.42,
    });
    expect(companion.isShown("wakeup-card")).toBe(true);
    expect(companion.text("status-pill-label")).toBe("Getting ready 42%");
    companion.click("wakeup-dismiss");
    expect(companion.isShown("wakeup-card")).toBe(false);
    expect(companion.isShown("balloon")).toBe(false);
    await brain(companion, { type: "setup", stage: "ready", label: "Standard", progress: 1 });
    expect(companion.text("status-pill-label")).toBe("Ready");
  });
});
