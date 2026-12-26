import type { HTMLButtonElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrainEvent, ForgotLastTurn } from "../src/shared/ipc.ts";
import { describeForgotLast } from "../src/shared/erasureSurfaceSummary.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

/** "Forget the last message" on the real page: what leaves the log, and what he is told. */

let page: CompanionPage | null = null;
afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

async function open(answers: ForgotLastTurn[]): Promise<CompanionPage> {
  const companion = await openCompanionPage();
  page = companion;
  companion.electron.invokeHandlers.set("chat:forget-last", () => answers.shift());
  return companion;
}

function reply(companion: CompanionPage, id: string, words: string, initiated = false): void {
  const events: BrainEvent[] = [
    { type: "status", state: "thinking", spoken: true, initiated, reply: id },
    { type: "text", delta: words },
    { type: "reply-end" },
    { type: "status", state: "idle" },
  ];
  for (const event of events) companion.push("brain:event", event);
}

function say(companion: CompanionPage, id: string, words: string): void {
  companion.push("voice:event", { type: "heard", text: words });
  reply(companion, id, `The answer to ${words}`);
}

const log = (companion: CompanionPage): string => companion.query("#log-list").textContent ?? "";

async function forget(companion: CompanionPage): Promise<void> {
  companion.click("live-overflow-toggle");
  companion.click("live-forget-last");
  await companion.settle();
}

describe("Forget the last message", { timeout: testLimit(60_000) }, () => {
  it("takes his last message out of the log, with what she told him herself since", async () => {
    const companion = await open([{ removed: true, userText: "Beta", forgottenMemories: 0 }]);
    say(companion, "r1", "Alpha");
    say(companion, "r2", "Beta");
    reply(companion, "r3", "The build passed.", true);
    await companion.settle();
    expect(log(companion)).toContain("Beta");
    expect(log(companion)).toContain("The build passed.");
    await forget(companion);
    expect(log(companion)).toContain("The answer to Alpha");
    expect(log(companion)).not.toContain("Beta");
    expect(log(companion)).not.toContain("The build passed.");
    expect(companion.text("reply-aloud")).toBe("");
    expect(companion.isShown("caution")).toBe(false);
  });

  it("names where it still is, and takes nothing more away when it is only finished", async () => {
    const companion = await open([
      {
        removed: true,
        userText: "Beta",
        forgottenMemories: 0,
        waiting: ["her journal"],
        kept: ["reminders"],
      },
      { removed: false, userText: null, forgottenMemories: 0, waiting: [] },
    ]);
    say(companion, "r1", "Alpha");
    say(companion, "r2", "Beta");
    await companion.settle();
    await forget(companion);
    expect(companion.isShown("caution")).toBe(true);
    expect(companion.text("caution")).toContain("her journal");
    expect(companion.text("caution")).toContain("she goes on with it at the next start");
    expect(companion.text("caution")).toContain("you may still want it: reminders.");
    expect(log(companion)).not.toContain("Beta");

    // The message before it has the menu of the last one now.
    companion.click("log-toggle");
    await companion.settle();
    companion.click(companion.query<HTMLButtonElement>("#log-list .log-turn-actions button"));
    companion.click(companion.button("Forget the last message", "log-list"));
    await companion.settle();
    expect(companion.isShown("caution")).toBe(true);
    expect(companion.text("caution")).toContain("gone everywhere now");
    expect(log(companion)).toContain("The answer to Alpha");
  });
});

describe("what he is told of a forgotten message", () => {
  const done: ForgotLastTurn = { removed: true, userText: "Beta", forgottenMemories: 0 };

  it("is nothing when it is simply gone, or there was none", () => {
    expect(describeForgotLast(done)).toBeNull();
    expect(describeForgotLast({ ...done, removed: false, userText: null })).toBeNull();
  });

  it("is what stays on purpose", () => {
    expect(describeForgotLast({ ...done, kept: ["reminders", "the agenda"] })).toBe(
      "That message is forgotten. What was added since you said it stays, as you may still want it: reminders, the agenda.",
    );
  });

  it("is to keep her open when she can't go on with it after a restart", () => {
    const waiting = ["her journal"];
    expect(describeForgotLast({ ...done, waiting, endsWithHer: true })).toContain(
      "Keep Astra Navi open until then",
    );
    expect(describeForgotLast({ ...done, waiting })).not.toContain("Keep Astra Navi open");
  });
});

describe("an erase while the page is open", { timeout: testLimit(60_000) }, () => {
  it("leaves nothing on show but what is still kept, this session's exchanges too", async () => {
    const companion = await open([]);
    companion.click("log-toggle");
    await companion.settle();
    say(companion, "r1", "Alpha");
    say(companion, "r2", "Beta");
    await companion.settle();
    expect(log(companion)).toContain("The answer to Beta");
    const left = [{ at: new Date().toISOString(), said: "Alpha", reply: "The answer to Alpha" }];
    companion.electron.invokeHandlers.set("chat:history", () => left);
    await new Promise((later) => setTimeout(later, 5));

    companion.push("chat:forgotten");
    await companion.settle();
    expect(log(companion)).toContain("The answer to Alpha");
    expect(companion.document.body.textContent).not.toContain("The answer to Beta");

    say(companion, "r3", "Gamma");
    await companion.settle();
    expect(log(companion).match(/The answer to [A-Z][a-z]+/g)).toEqual([
      "The answer to Alpha",
      "The answer to Gamma",
    ]);
  });
});
