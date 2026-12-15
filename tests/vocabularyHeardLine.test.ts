import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceEvent } from "../src/shared/ipc.ts";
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
