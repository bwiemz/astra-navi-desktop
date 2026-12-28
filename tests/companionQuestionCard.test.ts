import type { HTMLButtonElement, HTMLElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commandFacts } from "../src/core/questionFacts.ts";
import type { PermissionRequest } from "../src/shared/ipc.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

/**
 * Her question on her real page: the facts and the whole command stand above the answers, a yes
 * waits until the end of the command was on show, and a no never waits.
 */

const COMMAND = "gio trash ~/Pictures/doubles/a.jpg ~/Pictures/doubles/b.jpg\nrm -rf ~/Pictures/doubles";

function question(id: string, extra: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id,
    title: "Run this command?",
    detail: COMMAND,
    note: "To remove the doubles I found.",
    sensitive: false,
    canRemember: true,
    risk: "modify",
    rawCommand: COMMAND,
    toolName: "run_command",
    facts: commandFacts(
      COMMAND,
      { startsIn: "/home/sam", home: "/home/sam", platform: "linux" },
      { title: "Run this command?", herWords: "To remove the doubles I found." },
    ),
    ...extra,
  };
}

let page: CompanionPage | null = null;
let now = 1_000_000;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
  vi.restoreAllMocks();
});

async function open(): Promise<CompanionPage> {
  const companion = await openCompanionPage({
    model: { url: "astra-model://model/1/test-character.pmx", hash: "question12345678" },
    seed: async ({ config }) => {
      await config.update({ noticeShown: true });
    },
  });
  page = companion;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(companion.window.performance, "now").mockImplementation(() => now);
  return companion;
}

/** Where the lower edge of something is on the page: happy-dom lays nothing out by itself. */
function lowerEdge(companion: CompanionPage, id: string, bottom: number): void {
  const element = companion.byId(id);
  element.getBoundingClientRect = () => new companion.window.DOMRect(0, 0, 300, bottom);
}

async function ask(companion: CompanionPage, request: PermissionRequest): Promise<void> {
  companion.push("brain:event", { type: "permission", request });
  await companion.settle();
}

function press(companion: CompanionPage, id: string): void {
  const button = companion.byId<HTMLButtonElement>(id);
  button.dispatchEvent(new companion.window.Event("pointerdown", { bubbles: true }));
  button.dispatchEvent(new companion.window.MouseEvent("click", { bubbles: true, detail: 1 }));
}

const answers = (companion: CompanionPage): unknown[][] =>
  companion.calls("permission:answer").map((call) => call.args);

const readState = (companion: CompanionPage): string | undefined =>
  companion.byId("permission").dataset["read"];

/** It is looked whether the end is on show once her window and the card stand still for two frames. */
async function untilRead(companion: CompanionPage): Promise<void> {
  await companion.until(() => readState(companion) === "yes", "the end to have been on show");
}

/** Until it has been looked, and the end was not there. */
async function untilLooked(companion: CompanionPage): Promise<void> {
  await companion.until(() => companion.isShown("permission-detail-more"), "the hint to scroll");
  expect(readState(companion)).toBe("no");
}

const frames = async (companion: CompanionPage, count: number): Promise<void> => {
  for (let i = 0; i < count; i += 1) {
    await new Promise((done) => companion.window.requestAnimationFrame(done));
  }
};

const facts = (companion: CompanionPage): string[] =>
  companion
    .queryAll<HTMLElement>("#permission-facts .fact")
    .map((row) => `${row.querySelector("dt")?.textContent} ${row.querySelector("dd")?.textContent}`);

describe("her question", { timeout: testLimit(30_000) }, () => {
  it("shows what it touches, whether it can be undone, what is sent and the whole command", async () => {
    const companion = await open();
    await ask(companion, question("q1"));
    expect(companion.isShown("permission")).toBe(true);
    const rows = facts(companion);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatch(/^What it touches /);
    expect(rows[1]).toMatch(/^Can it be undone\? /);
    expect(rows[2]).toMatch(/^Is anything sent\? /);
    expect(companion.byId("permission-detail").textContent).toBe(COMMAND);
    expect(companion.text("permission-note")).toBe("To remove the doubles I found.");
    // Why, once more in the terms of the checker, is one step further.
    expect(companion.isShown("permission-choices")).toBe(false);
    expect(companion.isShown("permission-session")).toBe(false);
    companion.click("permission-choices-toggle");
    expect(companion.isShown("permission-session")).toBe(true);
    expect(companion.byId("permission-choices-toggle").getAttribute("aria-expanded")).toBe("true");
    // The facts are read out with the question.
    await companion.until(
      () => (companion.byId("permission-ask").textContent ?? "") !== "",
      "the question to be announced",
    );
    expect(companion.byId("permission-ask").textContent).toContain("Can it be undone");
  });

  it("takes no yes before the end of the command was on show, and one after it", async () => {
    const companion = await open();
    lowerEdge(companion, "permission-body", 300);
    lowerEdge(companion, "permission-detail", 900);
    await ask(companion, question("q1"));
    await untilLooked(companion);
    for (const id of ["permission-allow", "permission-session"]) {
      expect(companion.byId(id).getAttribute("aria-disabled"), id).toBe("true");
    }
    now += 5_000;
    press(companion, "permission-allow");
    expect(answers(companion)).toEqual([]);

    // The end scrolls into view: only now does the short wait for a yes begin.
    lowerEdge(companion, "permission-detail", 299);
    companion.fire("permission-body", "scroll");
    await untilRead(companion);
    expect(companion.isShown("permission-detail-more")).toBe(false);
    expect(companion.byId("permission-allow").hasAttribute("aria-disabled")).toBe(false);
    now += 100;
    press(companion, "permission-allow");
    expect(answers(companion)).toEqual([]);
    now += 500;
    press(companion, "permission-allow");
    expect(answers(companion)).toEqual([["q1", "allow"]]);
  });

  it("counts no part that was jumped over, and leads back to it", async () => {
    const companion = await open();
    const body = companion.byId("permission-body");
    const rect = (top: number, height: number) => new companion.window.DOMRect(0, top, 300, height);
    // A view of 300 px on a text of 1,000 px, with the choices below it.
    let at = 0;
    Object.defineProperty(body, "clientHeight", { get: () => 300 });
    Object.defineProperty(body, "scrollTop", { get: () => at, set: (to: number) => (at = to) });
    body.getBoundingClientRect = () => rect(0, 300);
    companion.byId("permission-detail").getBoundingClientRect = () => rect(-at, 1000);
    body.scrollBy = ((by: { top: number }) => void (at += by.top)) as typeof body.scrollBy;
    const scrollTo = async (to: number): Promise<void> => {
      at = to;
      companion.fire("permission-body", "scroll");
      await frames(companion, 5);
    };
    await ask(companion, question("q1"));
    await untilLooked(companion);
    // "More choices" brings the choices into view, and the end of the text with them.
    companion.byId("permission-choices").scrollIntoView = () => void (at = 800);
    companion.click("permission-choices-toggle");
    await scrollTo(800);
    expect(readState(companion)).toBe("no");
    expect(companion.byId("permission-session").getAttribute("aria-disabled")).toBe("true");
    now += 5_000;
    press(companion, "permission-session");
    expect(answers(companion)).toEqual([]);
    // The hint leads back to where the reading stopped, and from there page by page to the end.
    companion.click("permission-detail-more");
    expect(at).toBeGreaterThan(200);
    expect(at).toBeLessThanOrEqual(300);
    await scrollTo(at);
    for (let i = 0; i < 4 && readState(companion) === "no"; i += 1) {
      companion.click("permission-detail-more");
      await scrollTo(at);
    }
    expect(readState(companion)).toBe("yes");
  });

  it("stays read once it was read, and locks again for the next question", async () => {
    const companion = await open();
    await ask(companion, question("q1"));
    await untilRead(companion);
    lowerEdge(companion, "permission-body", 300);
    lowerEdge(companion, "permission-detail", 900);
    companion.fire("permission-body", "scroll");
    await frames(companion, 4);
    expect(companion.byId("permission").dataset["read"]).toBe("yes");

    companion.click("permission-choices-toggle");
    await ask(companion, question("q2"));
    expect(companion.text("permission-count")).toBe("1 of 2");
    expect(companion.byId("permission").dataset["read"]).toBe("yes");
    companion.push("brain:event", { type: "permission-resolved", id: "q1", allowed: false });
    await companion.settle();
    expect(companion.isShown("permission-count")).toBe(false);
    expect(companion.byId("permission").dataset["read"]).toBe("no");
    expect(companion.isShown("permission-choices")).toBe(false);
  });

  it("takes a no at any time, from its button and from Escape", async () => {
    const companion = await open();
    lowerEdge(companion, "permission-body", 300);
    lowerEdge(companion, "permission-detail", 900);
    await ask(companion, question("q1"));
    now += 500;
    press(companion, "permission-deny");
    expect(answers(companion)).toEqual([["q1", "deny"]]);
    companion.push("brain:event", { type: "permission-resolved", id: "q1", allowed: false });
    await ask(companion, question("q2"));
    now += 500;
    companion.press("permission", "Escape");
    expect(answers(companion).at(-1)).toEqual(["q2", "deny"]);
  });

  it("says that it does not know when a question comes without facts, and guesses none", async () => {
    const companion = await open();
    const bare = question("q1");
    delete bare.facts;
    await ask(companion, bare);
    const rows = facts(companion);
    expect(rows[1]).toBe("Can it be undone? I can't tell. Treat it as a no.");
    expect(rows[2]).toBe("Is anything sent? I can't tell. Treat it as a yes.");
    expect(companion.byId("permission-detail").textContent).toBe(COMMAND);
  });

  it("shows the app's own reasons as the app's, and hers as hers", async () => {
    const companion = await open();
    const base = question("q1");
    const hooks = "This repository has git hooks, programs git runs by itself: post-commit.";
    const told = { ...(base.facts as NonNullable<typeof base.facts>), reasons: [hooks] };
    await ask(companion, { ...base, note: `x\n${hooks}`, facts: told });
    expect(companion.text("permission-reasons")).toBe(hooks);
    expect(companion.text("permission-words")).toBe(
      "Why, in her own words To remove the doubles I found.",
    );
    await companion.until(
      () => (companion.byId("permission-ask").textContent ?? "").includes(hooks),
      "the reason to be announced",
    );
    companion.push("brain:event", { type: "permission-resolved", id: "q1", allowed: false });

    // A question about something she gave no reason for has no words of hers.
    await ask(companion, { ...base, id: "q2", note: hooks, facts: { ...told, herWords: null } });
    expect(companion.isShown("permission-reasons")).toBe(true);
    expect(companion.isShown("permission-words")).toBe(false);
    companion.push("brain:event", { type: "permission-resolved", id: "q2", allowed: false });

    // Where nobody told them apart, all of it is there and passes for neither.
    const bare = { ...base, id: "q3", note: `To tidy up.\n${hooks}` };
    delete bare.facts;
    await ask(companion, bare);
    expect(companion.isShown("permission-reasons")).toBe(false);
    expect(companion.text("permission-words")).toBe(
      `What came with the question To tidy up. ${hooks}`,
    );
  });

  it("does not open for a yes while another panel lies over it", async () => {
    const companion = await open();
    const cover = companion.byId("coach-overlay");
    let covered = true;
    const card = companion.byId("permission-body");
    companion.window.document.elementFromPoint = () => (covered ? cover : card);
    await ask(companion, question("q1"));
    expect(companion.byId("permission").dataset["read"]).toBe("no");
    now += 5_000;
    press(companion, "permission-allow");
    expect(answers(companion)).toEqual([]);
    covered = false;
    await companion.until(
      () => companion.byId("permission").dataset["read"] === "yes",
      "the question to be looked at again",
    );
  });

  it("does not open for a yes while anything small lies over a part of the words", async () => {
    const companion = await open();
    lowerEdge(companion, "permission-body", 400);
    lowerEdge(companion, "permission-detail", 380);
    // A badge as wide as a few letters and one line high, away from the middle.
    const badge = companion.byId("remote-inference-badge");
    const card = companion.byId("permission-body");
    let at: { left: number; top: number } | null = { left: 215, top: 130 };
    companion.window.document.elementFromPoint = (x: number, y: number) =>
      at && x >= at.left && x < at.left + 40 && y >= at.top && y < at.top + 16 ? badge : card;
    await ask(companion, question("q1"));
    expect(companion.byId("permission").dataset["read"]).toBe("no");
    now += 5_000;
    press(companion, "permission-allow");
    expect(answers(companion)).toEqual([]);
    at = null;
    await companion.until(
      () => companion.byId("permission").dataset["read"] === "yes",
      "the question to be looked at again",
    );
  });

  it("speaks of passwords only for a private place, and says the rules' own reason loudly", async () => {
    const companion = await open();
    const PRIVATE = "It touches a place where passwords or keys are kept.";
    const base = question("q1");
    const known = base.facts as NonNullable<typeof base.facts>;
    const reason = "This changes git's settings. Allow it only if you asked for it.";
    await ask(companion, {
      ...base,
      sensitive: true,
      facts: { ...known, pcOnly: true, reasons: [reason] },
    });
    expect(companion.text("permission")).not.toContain(PRIVATE);
    expect(companion.text("permission-reasons")).toBe(reason);
    expect(companion.byId("permission-reasons").dataset["tone"]).toBe("care");
    companion.push("brain:event", { type: "permission-resolved", id: "q1", allowed: false });

    await ask(companion, {
      ...base,
      id: "q2",
      sensitive: true,
      facts: { ...known, pcOnly: true, privateData: true },
    });
    expect(companion.text("permission-warnings")).toContain(PRIVATE);
    companion.push("brain:event", { type: "permission-resolved", id: "q2", allowed: false });

    await ask(companion, { ...base, id: "q3", facts: { ...known, reasons: ["It changes a file."] } });
    expect(companion.byId("permission-reasons").dataset["tone"]).toBe("plain");
  });

  it("is shown by a press on the plate or the conversation button while only she is on show", async () => {
    for (const button of ["status-pill", "log-toggle"]) {
      for (const mode of ["tb-avatar-only", "tb-quiet-tuck"]) {
        const companion = await open();
        if (mode === "tb-avatar-only") companion.click("tb-more");
        companion.click(mode);
        await ask(companion, question("q1"));
        const hidden = (): string | undefined =>
          companion.window.document.body.dataset["avatarOnly"];
        expect(hidden(), mode).toBe("true");
        now += 5_000;
        companion.click(button);
        expect(hidden(), `${mode}, ${button}`).toBe("false");
        await untilRead(companion);
        // The press that brought it up answers nothing, and neither does its double click.
        press(companion, "permission-allow");
        expect(answers(companion)).toEqual([]);
        now += 500;
        press(companion, "permission-allow");
        expect(answers(companion)).toEqual([["q1", "allow"]]);
        page = null;
        await companion.close();
      }
    }
  });

  it("gives the focus back to what had it before he went to the answers", async () => {
    const companion = await open();
    const focused = (): string | undefined => companion.window.document.activeElement?.id;
    const answered = async (id: string): Promise<void> => {
      companion.push("brain:event", { type: "permission-resolved", id, allowed: true });
      await companion.settle();
    };
    await ask(companion, question("q1"));
    companion.byId("mic").focus();
    companion.byId("permission-allow").focus();
    await answered("q1");
    expect(focused()).toBe("mic");

    // What had it is gone from sight: the next thing he can use.
    companion.push("ui:focus-input");
    await companion.settle();
    expect(focused()).toBe("ask-input");
    await ask(companion, question("q2"));
    companion.byId("permission-allow").focus();
    companion.byId("ask-input").remove();
    await answered("q2");
    expect(focused()).toBe("log-toggle");

    // Nothing is taken from him when he was somewhere else all along.
    companion.byId("mic").focus();
    await ask(companion, question("q3"));
    await answered("q3");
    expect(focused()).toBe("mic");
  });

  it("gives the focus back to the message box that made way for it", async () => {
    const companion = await open();
    companion.window.document.body.dataset["windowShort"] = "true";
    companion.push("ui:focus-input");
    await companion.settle();
    const { document } = companion.window;
    const box = companion.byId("ask-input");
    expect(document.activeElement).toBe(box);
    // happy-dom keeps the styles it worked out before; the page's own question gets fresh ones.
    box.checkVisibility = () => companion.isShown(box);
    await ask(companion, question("q1"));
    expect(companion.isShown("ask")).toBe(false);
    // A browser takes the focus from what is no longer on show.
    box.blur();
    companion.push("brain:event", { type: "permission-resolved", id: "q1", allowed: false });
    await companion.settle();
    expect(document.activeElement).toBe(box);
  });

  it("shows what would change, unless that only repeats the command", async () => {
    const companion = await open();
    const same = `--- a\n+++ b\n@@ -1,0 +1,2 @@\n${COMMAND.split("\n").map((line) => `+$ ${line}`).join("\n")}`;
    await ask(companion, question("q1", { diff: same }));
    expect(companion.byId("permission-preview").hidden).toBe(true);
    companion.push("brain:event", { type: "permission-resolved", id: "q1", allowed: false });
    await ask(companion, question("q2", { diff: "--- a\n+++ b\n@@ -1 +1 @@\n-milk\n+bread" }));
    expect(companion.byId("permission-preview").hidden).toBe(false);
    expect(companion.byId("permission-preview-body").textContent).toContain("+bread");
  });

  it("is what the plate at her feet says while it waits, and never a way around it", async () => {
    const companion = await open();
    await ask(companion, question("q1"));
    expect(companion.text("status-pill-label")).toBe("Waiting for you");
    expect(companion.byId("status-pill").dataset["kind"]).toBe("asking");
    expect(companion.isShown("status-stop")).toBe(false);
  });
});
