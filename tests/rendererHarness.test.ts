import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import type { Element } from "happy-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * The renderer harness itself (`tests/helpers/rendererHarness.ts`): what it promises the
 * tests built on it. A page and the daemon behind it stay on this computer and out of the
 * home folder of whoever runs the tests, and nothing of a page outlives it.
 */

let page: SettingsPage | null = null;

// The first page of a file also loads the daemon's and the page's whole code. On a busy computer
// that alone can take the 5 s one test has.
beforeAll(async () => {
  await (await openSettingsPage({ daemon: true })).close();
}, 60_000);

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

  it("is closed only once every change of a setting is saved, also one nobody waits for", async () => {
    page = await openSettingsPage();
    const dataDir = process.env["ASTRA_NAVI_DATA_DIR"] ?? "";
    // The save before this one takes its time, longer than the page needs to close.
    const chain = page.config as unknown as { writeChain: Promise<void> };
    chain.writeChain = new Promise((done) => setTimeout(done, 1_500));
    let saved = false;
    const saving = page.config.update({ doNotDisturb: true }).then(() => void (saved = true));
    const closing = page;
    page = null;
    await closing.close();
    expect(saved).toBe(true);
    await saving;
    expect(existsSync(dataDir)).toBe(false);
  }, 60_000);

  it("reads what a section shows judging each element once, not its whole chain again for each", async () => {
    const settings = await openSettingsPage();
    page = settings;
    const section = settings.byId("sec-memory");
    const inside = section.querySelectorAll("*").length;
    let chain = 0;
    for (let node: Element | null = section; node !== null; node = node.parentElement) chain += 1;
    // Each style reading starts afresh (the harness resets happy-dom's cache first), so how
    // many there are is what the reading costs: judging every element's chain again took 2 s
    // for this section on Linux, and pushed a page test past 60 s on a busy Windows PC.
    const styles = vi.spyOn(settings.window, "getComputedStyle");
    try {
      expect(settings.section("sec-memory").text()).toContain("Tell her something to remember");
      expect(styles.mock.calls.length).toBeGreaterThan(0);
      expect(styles.mock.calls.length).toBeLessThanOrEqual(chain + inside);
    } finally {
      styles.mockRestore();
    }
  });

  it("finds every style sheet of the page without going through the whole page for it", async () => {
    const settings = await openSettingsPage();
    page = settings;
    const { document } = settings;
    // What happy-dom asks for, and the same in other words, which the harness leaves alone.
    const found = [...document.querySelectorAll('style,link[rel="stylesheet"]')];
    expect(found.length).toBeGreaterThan(0);
    expect(found).toEqual([...document.querySelectorAll('link[rel="stylesheet"], style')]);

    // It is asked for in the head when a style is worked out: a happy-dom that asks in other
    // words would search all of the page again, and nothing but the time would show it.
    const inHead = vi.spyOn(document.head, "querySelectorAll");
    try {
      expect(settings.isShown("sec-memory")).toBe(true);
      expect(inHead).toHaveBeenCalled();
    } finally {
      inHead.mockRestore();
    }
  });
});
