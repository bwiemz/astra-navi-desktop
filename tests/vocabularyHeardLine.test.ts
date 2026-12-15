import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrainEvent, VoiceEvent } from "../src/shared/ipc.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

/** The window's "heard" line: the words he taught, then what the recognizer wrote (D1). */

let page: CompanionPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

async function hear(event: Extract<VoiceEvent, { type: "heard" }>): Promise<CompanionPage> {
  const companion = await openCompanionPage();
  page = companion;
  companion.push("voice:event", event);
  return companion;
}

describe("the heard line shows what the recognizer wrote when his words changed it", () => {
  it("shows the corrected words and a muted note of what was heard", async () => {
    const companion = await hear({
      type: "heard",
      text: "open on NSL",
      raw: "open on en es el",
    });
    const line = companion.byId("heard");
    expect(line.textContent).toBe('open on NSL heard as "open on en es el"');
    const note = line.querySelector(".heard-raw");
    expect(note?.textContent).toBe(' heard as "open on en es el"');
  });

  it("shows a raw that looks like markup as plain text", async () => {
    const companion = await hear({ type: "heard", text: "open on NSL", raw: "<b>x</b>" });
    const line = companion.byId("heard");
    expect(line.querySelector("b")).toBeNull();
    expect(line.querySelector(".heard-raw")?.textContent).toBe(' heard as "<b>x</b>"');
  });

  it("shows no note when the words were not changed", async () => {
    const companion = await hear({ type: "heard", text: "open on NSL" });
    const line = companion.byId("heard");
    expect(line.textContent).toBe("open on NSL");
    expect(line.querySelector(".heard-raw")).toBeNull();
  });
});

const THINKING: BrainEvent = {
  type: "status",
  state: "thinking",
  spoken: true,
  initiated: false,
  reply: "r1",
};

describe("the note stays with the words as the exchange goes on", () => {
  it("keeps the note when her reply starts with the log open, and in the log entry", async () => {
    const companion = await hear({ type: "heard", text: "open on NSL", raw: "open on en es el" });
    companion.click("log-toggle");
    await companion.settle();
    companion.push("brain:event", THINKING);
    await companion.settle();
    expect(companion.byId("heard").textContent).toBe('open on NSL heard as "open on en es el"');

    companion.push("brain:event", { type: "text", delta: "It is open." } satisfies BrainEvent);
    companion.push("brain:event", { type: "reply-end" } satisfies BrainEvent);
    companion.push("brain:event", { type: "status", state: "idle" } satisfies BrainEvent);
    await companion.until(
      () => companion.queryAll(".log-said .heard-raw").length > 0,
      "the note in the log entry",
      4_000,
    );
    expect(companion.query(".log-said").textContent).toBe(
      'open on NSL heard as "open on en es el"',
    );
  });

  it("leaves the note out of what the AI-output report takes as his words", async () => {
    const companion = await hear({ type: "heard", text: "open on NSL", raw: "open on en es el" });
    companion.byId("live-report-output").click();
    companion.click("ai-report-save");
    await companion.settle();
    const call = companion.electron.calls.find((c) => c.channel === "ai:report-output");
    expect(call?.args[0]).toMatchObject({ userPromptExcerpt: "open on NSL" });
  });
});
