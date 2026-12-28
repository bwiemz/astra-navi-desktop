import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { goOnAfterStrayErrors } from "../src/main/bootstrap/strayErrors.ts";

/** What she did about each error, with a way to let one happen. */
function started(): {
  fail: (error: unknown) => void;
  firstPage: () => void;
  boxes: string[];
  kept: string[];
} {
  let fail: (error: unknown) => void = () => undefined;
  let firstPage: () => void = () => undefined;
  const boxes: string[] = [];
  const kept: string[] = [];
  goOnAfterStrayErrors({
    listen: (heard) => (fail = heard),
    onFirstPage: (made) => (firstPage = made),
    showBox: (title, text) => boxes.push(`${title}: ${text}`),
    record: (source, error) => kept.push(`${source}: ${String(error)}`),
  });
  return { fail: (error) => fail(error), firstPage: () => firstPage(), boxes, kept };
}

describe("an error that nothing caught", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is kept for the diagnostics and stops nothing once her page is there", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const her = started();
    her.firstPage();
    her.fail(new Error("connect ENETUNREACH 192.0.2.1:443"));
    her.fail("only words");
    expect(her.boxes).toEqual([]);
    expect(her.kept).toEqual([
      "uncaughtException: Error: connect ENETUNREACH 192.0.2.1:443",
      "uncaughtException: only words",
    ]);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("is shown while she is still starting, when there is no page to tell of it", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const her = started();
    her.fail(new Error("no display"));
    expect(her.boxes).toEqual([expect.stringMatching(/could not start.*no display/s)]);
    expect(her.kept).toHaveLength(1);
  });
});

describe("the sign that her program has started", () => {
  it("comes for every kind of window she can have", async () => {
    // In the mode that crops a larger page she lives in a BaseWindow, for which Electron does
    // not send "browser-window-created"; each page of every window sends this one.
    const main = await readFile(new URL("../src/main/index.ts", import.meta.url), "utf8");
    expect(main).toMatch(/onFirstPage: \(made\) => app\.once\("web-contents-created", made\)/);
  });
});
