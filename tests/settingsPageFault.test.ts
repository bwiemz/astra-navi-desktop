import { afterEach, describe, expect, it, vi } from "vitest";
import { FAILURE_WORDS } from "../src/shared/plainWords.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/** A value that one page of Settings cannot draw: it is said there, and nowhere else. */

let page: SettingsPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

/** From now on the app answers with a list of brains that is none. */
async function spoilTheBrains(settings: SettingsPage): Promise<void> {
  const { ipcMain } = await import("electron");
  const spoiled = (): unknown => ({ ...settings.controller.settingsView(), brains: null });
  ipcMain.removeHandler("settings:load");
  ipcMain.handle("settings:load", spoiled);
  ipcMain.removeHandler("settings:save");
  ipcMain.handle("settings:save", spoiled);
}

describe("Settings: a page that cannot be drawn", () => {
  it("says so on that page, with a way to try again, and leaves the others alone", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    page = await openSettingsPage({ show: "one-page" });
    const settings = page;
    await spoilTheBrains(settings);
    settings.window.dispatchEvent(new settings.window.Event("focus"));
    await settings.settle();
    expect(settings.isShown("page-problem")).toBe(false);

    settings.click("cc-tab-brain");
    await settings.settle();
    expect(settings.text("page-title")).toBe("Brain & speed");
    expect(settings.isShown("page-problem")).toBe(true);
    expect(settings.text("page-problem")).toContain("This page could not be shown as it should");
    expect(settings.text("page-problem-why")).toContain(FAILURE_WORDS.programming.sentence);
    expect(settings.text("page-problem-again")).toBe("Try again");
    expect(said).toHaveBeenCalled();

    // Another page works, and what the app saved there is said to be saved.
    settings.click("cc-tab-voice");
    await settings.settle();
    expect(settings.isShown("page-problem")).toBe(false);
    settings.setChecked("needsName", !settings.input("needsName").checked);
    await settings.settle();
    expect(settings.calls("settings:save")).toHaveLength(1);
    expect(settings.stamp()).toMatchObject({ text: "Saved", failed: false });
    expect(settings.strayErrors).toEqual([]);

    settings.click("cc-tab-brain");
    expect(settings.isShown("page-problem")).toBe(true);
  }, 60_000);

  it("shows nothing of the kind on a page that can be drawn", async () => {
    page = await openSettingsPage({ show: "one-page" });
    page.click("cc-tab-brain");
    await page.settle();
    expect(page.isShown("page-problem")).toBe(false);
  }, 60_000);
});
