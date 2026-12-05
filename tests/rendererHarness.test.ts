import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * The renderer harness itself (`tests/helpers/rendererHarness.ts`): what it promises the
 * tests built on it. A page and the daemon behind it stay on this computer and out of the
 * home folder of whoever runs the tests, and nothing of a page outlives it.
 */

let page: SettingsPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

/** What a page changes while it is open, to compare before and after. */
function surroundings(): Record<string, unknown> {
  return {
    home: process.env["HOME"],
    dataDir: process.env["ASTRA_NAVI_DATA_DIR"],
    xdgData: process.env["XDG_DATA_HOME"],
    fetch: globalThis.fetch,
    hasDocument: "document" in globalThis,
    rejectionListeners: process.listenerCount("unhandledRejection"),
    exceptionListeners: process.listenerCount("uncaughtException"),
  };
}

describe("the renderer harness keeps a page to itself", () => {
  it("gives the daemon an empty home folder and a fetch that stays on this computer, and puts both back on close", async () => {
    const before = surroundings();
    const realHome = homedir();

    const settings = await openSettingsPage({ daemon: true });
    page = settings;
    const home = homedir();
    expect(home).not.toBe(realHome);
    expect(home.startsWith(tmpdir())).toBe(true);
    expect(settings.dataDir.startsWith(tmpdir())).toBe(true);
    // The daemon found that home folder when it started, not the real one.
    expect(settings.daemon?.getEnvironment()?.home).toBe(home);

    // A name that resolves nowhere: refused here, before any lookup.
    await expect(fetch("https://astra-navi-harness.invalid/anything")).rejects.toThrow(
      /keeps tests on this computer/,
    );
    expect(settings.refusedRequests).toEqual(["https://astra-navi-harness.invalid/anything"]);

    const dataDir = settings.dataDir;
    page = null;
    await settings.close();
    expect(surroundings()).toEqual(before);
    expect(homedir()).toBe(realHome);
    expect(existsSync(dataDir)).toBe(false);
    expect(existsSync(home)).toBe(false);
  });

  it("leaves nothing behind when a page fails to open, and opens the next one", async () => {
    const before = surroundings();
    let dataDir = "";
    await expect(
      openSettingsPage({
        daemon: true,
        beforeLoad: (context) => {
          dataDir = context.dataDir;
          throw new Error("stopped before the page loaded");
        },
      }),
    ).rejects.toThrow("stopped before the page loaded");
    expect(surroundings()).toEqual(before);
    expect(dataDir).not.toBe("");
    expect(existsSync(dataDir)).toBe(false);

    const settings = await openSettingsPage();
    page = settings;
    expect(settings.isShown("sec-senses")).toBe(true);
  });
});
