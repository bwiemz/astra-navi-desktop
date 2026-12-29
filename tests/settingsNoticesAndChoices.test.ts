import type { Element } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GAMING_PC } from "./helpers/gamingPcHardware.ts";
import { NO_BRAIN_DOWNLOAD } from "../src/shared/brainDownload.ts";
import {
  openSettingsPage,
  type SettingsPage,
  type SettingsPageOptions,
} from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * What stands above every page, the choice of her brain, and what a screen reader is told, on
 * the real Settings page (`tests/helpers/rendererHarness.ts`).
 */

let page: SettingsPage | null = null;

async function open(options?: SettingsPageOptions): Promise<SettingsPage> {
  page = await openSettingsPage(options);
  return page;
}

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

describe("Settings: what stands above every page", () => {
  it("shows the most urgent thing, keeps the rest behind one button, and lets each be settled", async () => {
    let careful = true;
    const settings = await open({
      show: "one-page",
      deps: () => ({
        safeModeStatus: () => ({
          active: careful,
          consecutiveCrashes: careful ? 3 : 0,
          reason: careful ? "She stopped three times while starting." : null,
        }),
        clearSafeMode: async () => {
          careful = false;
        },
        restoreMixedStateWarning: () => ({
          detectedAt: "2026-01-01T00:00:00.000Z",
          reason: "A restore was cut off.",
          failedFiles: ["missions.enc"],
          journalFile: null,
          recoveryCopiesDir: null,
        }),
      }),
    });
    const inSight = (): string[] =>
      settings
        .queryAll("#notices > .banner")
        .filter((notice) => !notice.hidden && !notice.classList.contains("notice-later"))
        .map((notice) => notice.id);
    expect(inSight()).toEqual(["safe-mode-banner"]);
    expect(settings.text("safe-mode-reason")).toBe("She stopped three times while starting.");
    expect(settings.text("notices-more")).toBe("1 more thing to know");
    expect(settings.byId("notices-more").getAttribute("aria-expanded")).toBe("false");

    settings.click("notices-more");
    expect(inSight()).toEqual(["safe-mode-banner", "restore-mixed-state-banner"]);
    expect(settings.byId("notices-more").getAttribute("aria-expanded")).toBe("true");
    settings.click("notices-more");
    expect(inSight()).toEqual(["safe-mode-banner"]);

    // A download that runs stays in sight below it: its Pause is looked for.
    const coming = { ...NO_BRAIN_DOWNLOAD, tier: "standard", state: "downloading", received: 1e9, total: 5.7e9 } as const;
    settings.push("settings:download-progress", coming);
    await settings.settle();
    expect(inSight()).toEqual(["safe-mode-banner", "download-banner"]);
    expect(settings.text("notices-more")).toBe("1 more thing to know");
    settings.push("settings:download-progress", { ...NO_BRAIN_DOWNLOAD, tier: "auto" });
    await settings.settle();

    // They stand above every page, and go once they are settled.
    settings.click("cc-tab-memory");
    expect(inSight()).toEqual(["safe-mode-banner"]);
    settings.click("clear-safe-mode");
    await settings.settle();
    expect(careful).toBe(false);
    expect(inSight()).toEqual(["restore-mixed-state-banner"]);
    expect(settings.isShown("notices-more")).toBe(false);
    expect(settings.text("restore-mixed-state-message")).toBe(
      "A restore was cut off. Files: missions.enc.",
    );
    expect(settings.strayErrors).toEqual([]);
  }, testLimit(30_000));

  it("shows nothing when there is nothing to say", async () => {
    const settings = await open({ show: "one-page" });
    expect(settings.queryAll("#notices > .banner").filter((notice) => !notice.hidden)).toEqual([]);
    expect(settings.isShown("notices-more")).toBe(false);
  }, testLimit(30_000));
});

describe("Settings: her brain as one choice of three", () => {
  it("does not download or change anything when a brain that is not here is chosen, only when its button is pressed", async () => {
    const settings = await open({ hardwareProfile: GAMING_PC });
    const card = (id: string): Element =>
      settings.query(`#brain-choices input[value="${id}"]`);
    const before = settings.config.value.brain;
    settings.click(card("small"));
    await settings.settle();
    expect(settings.config.value.brain).toEqual(before);
    expect(settings.calls("settings:download-brain")).toEqual([]);
    expect(settings.isShown("brain-offer")).toBe(true);
    expect(settings.text("brain-choice-note")).toMatch(
      /^This brain is not on this PC yet\. It is 2\.7 GB, from Hugging Face\./,
    );
    expect(settings.text("brain-get")).toBe("Download 2.7 GB");

    // Refused here, so that nothing is fetched: what is asked for is what counts.
    settings.failNext("settings:download-brain", "The models folder is read-only.");
    settings.click("brain-get");
    await settings.settle();
    expect(settings.calls("settings:download-brain").map((call) => call.args)).toEqual([["small"]]);
    expect(settings.refusedRequests).toEqual([]);
  }, testLimit(30_000));
});

describe("Settings: for a screen reader", () => {
  it("gives every control on every page a name of its own, and points at nothing that is not there", async () => {
    const settings = await open();
    const { document } = settings;
    const words = (node: Element | null): string => (node?.textContent ?? "").trim();
    const nameOf = (control: Element): string => {
      const by = (control.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
      const byWords = by.map((id) => words(document.getElementById(id))).join(" ").trim();
      if (byWords) return byWords;
      const label = control.getAttribute("aria-label")?.trim();
      if (label) return label;
      if (control.tagName === "BUTTON" || control.tagName === "SUMMARY") return words(control);
      return words(
        document.querySelector(`label[for="${control.id}"]`) ?? control.closest("label"),
      );
    };
    const controls = settings.queryAll<Element & { hidden: boolean }>(
      "button, input, select, textarea, summary",
    );
    expect(controls.length).toBeGreaterThan(500);
    const nameless = controls
      // An empty button is one that is not offered now: it gets its words when it is shown.
      .filter((control) => !(control.tagName === "BUTTON" && control.hidden))
      .filter((control) => nameOf(control) === "")
      .map((control) => control.id || control.className);
    expect(nameless).toEqual([]);

    const astray = [];
    for (const attribute of ["aria-labelledby", "aria-describedby", "aria-controls", "for"]) {
      for (const node of settings.queryAll<Element>(`[${attribute}]`)) {
        for (const id of (node.getAttribute(attribute) ?? "").split(/\s+/).filter(Boolean)) {
          if (!document.getElementById(id)) astray.push(`${node.id} ${attribute}=${id}`);
        }
      }
    }
    expect(astray).toEqual([]);
    const ids = settings.queryAll<Element>("[id]").map((node) => node.id);
    expect(ids.filter((id, at) => ids.indexOf(id) !== at)).toEqual([]);
  }, testLimit(60_000));
});
