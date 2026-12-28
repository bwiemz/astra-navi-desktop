import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openSettingsPage,
  type SettingsPage,
  type SettingsPageOptions,
} from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * The frame of Settings: seven pages for every day, the rest under Advanced, one page at a
 * time, built when it is first opened.
 */

const ROOT = resolve(import.meta.dirname, "..");
const SETTINGS_HTML = readFileSync(join(ROOT, "src/renderer/settings.html"), "utf8");

interface ControlCenterTabsModule {
  CONTROL_CENTER_TABS: readonly {
    id: string;
    buttonId: string;
    label: string;
    intro: string;
    advancedOnly: boolean;
    sections: readonly string[];
  }[];
  resolveTabForSection(sectionId: string): string | null;
}

async function importControlCenterTabs(): Promise<ControlCenterTabsModule> {
  // Computed specifier keeps DOM-typed renderer code out of tsconfig.node.json.
  const specifier = join(ROOT, "src/renderer/src/settings/controlCenterTabs.ts");
  return (await import(/* @vite-ignore */ specifier)) as ControlCenterTabsModule;
}

const EVERY_DAY = ["companion", "voice", "brain", "memory", "devices", "safety", "updates"];
const FOR_EXPERTS = [
  "engine",
  "hearing",
  "stores",
  "tools",
  "home",
  "network",
  "rules",
  "developer",
];

let page: SettingsPage | null = null;

async function open(options?: SettingsPageOptions): Promise<SettingsPage> {
  page = await openSettingsPage(options);
  return page;
}

const shownPage = (settings: SettingsPage): string | null =>
  settings.document.body.getAttribute("data-control-tab");

const shownSections = (settings: SettingsPage): string[] =>
  settings
    .queryAll("main > .panel")
    .filter((panel) => settings.isShown(panel))
    .map((panel) => panel.id);

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

describe("the pages of Settings", () => {
  it("has seven pages for every day and puts every group of settings on exactly one page", async () => {
    const { CONTROL_CENTER_TABS, resolveTabForSection } = await importControlCenterTabs();
    const ids = (advanced: boolean): string[] =>
      CONTROL_CENTER_TABS.filter((tab) => tab.advancedOnly === advanced).map((tab) => tab.id);
    expect(ids(false)).toEqual(EVERY_DAY);
    expect(ids(true)).toEqual(FOR_EXPERTS);

    const inHtml = [...SETTINGS_HTML.matchAll(/<section id="([\w-]+)" class="panel\b/g)].map(
      (match) => match[1] ?? "",
    );
    const onPages = CONTROL_CENTER_TABS.flatMap((tab) => tab.sections);
    expect([...onPages].sort()).toEqual([...inHtml].sort());
    expect(new Set(onPages).size).toBe(onPages.length);
    for (const tab of CONTROL_CENTER_TABS) {
      expect(SETTINGS_HTML, tab.id).toContain(`id="${tab.buttonId}"`);
      expect(tab.intro, tab.id).not.toBe("");
    }

    expect(resolveTabForSection("sec-character")).toBe("companion");
    expect(resolveTabForSection("sec-mind")).toBe("brain");
    expect(resolveTabForSection("sec-memory")).toBe("memory");
    expect(resolveTabForSection("sec-devices")).toBe("devices");
    expect(resolveTabForSection("sec-plugins")).toBe("tools");
    expect(resolveTabForSection("sec-developer")).toBe("developer");
    expect(resolveTabForSection("toString")).toBeNull();

    // The places other parts of the app build into.
    for (const anchorId of [
      "daily-rituals-root",
      "anpack-importer-root",
      "memory-forget-quick-root",
      "tailscale-mesh-wizard-root",
      "safety-grants-undo-root",
      "turn-xray-root",
      "audio-calibration-root",
      "doctor-status-root",
    ]) {
      expect(SETTINGS_HTML, `Missing mount anchor #${anchorId}`).toContain(`id="${anchorId}"`);
    }
    expect(SETTINGS_HTML).toMatch(/<section id="sec-plugins" class="panel">/);
    expect(SETTINGS_HTML).toMatch(/linux[- ]only/i);
    expect(SETTINGS_HTML).toContain('id="custom-hf-preview" class="banner banner-column"');
  });

  it("shows one page at a time, with its title, and everything below one another on request", async () => {
    const settings = await open();
    expect(settings.missingIds).toEqual([]);
    expect(settings.strayErrors).toEqual([]);
    const { CONTROL_CENTER_TABS } = await importControlCenterTabs();
    const everything = CONTROL_CENTER_TABS.flatMap((tab) => [...tab.sections]);
    expect(shownPage(settings)).toBe("all");
    expect(shownSections(settings).sort()).toEqual([...everything].sort());

    settings.setChecked("advancedSettings", true);
    await settings.settle();
    for (const tab of CONTROL_CENTER_TABS) {
      settings.click(tab.buttonId);
      expect(shownPage(settings)).toBe(tab.id);
      expect(settings.byId(tab.buttonId).getAttribute("aria-selected")).toBe("true");
      expect(settings.queryAll('[role="tab"][aria-selected="true"]')).toHaveLength(1);
      expect(shownSections(settings).sort(), tab.id).toEqual([...tab.sections].sort());
      expect(settings.text("page-title")).toBe(tab.label);
      expect(settings.text("page-intro")).toBe(tab.intro);
    }

    settings.click("cc-tab-all");
    expect(shownPage(settings)).toBe("all");
    expect(shownSections(settings).sort()).toEqual([...everything].sort());

    // Parts that others build have a page: where they always were, or where their matter went.
    for (const [root, section] of [
      ["memory-forget-quick-root", "sec-conversations"],
      ["tailscale-mesh-wizard-root", "sec-mesh"],
      ["daily-rituals-root", "sec-watch"],
      ["anpack-importer-root", "sec-look"],
      ["turn-xray-root", "sec-developer"],
      ["audio-calibration-root", "sec-developer"],
      ["doctor-status-root", "sec-developer"],
    ] as const) {
      expect(settings.byId(root).closest(`#${section}`), root).not.toBeNull();
    }
  }, testLimit(60_000));

  it("keeps the pages for experts out of sight until Advanced is on, and leaves them when it goes off", async () => {
    const settings = await open({ show: "one-page" });
    for (const id of EVERY_DAY) expect(settings.isShown(`cc-tab-${id}`), id).toBe(true);
    for (const id of FOR_EXPERTS) expect(settings.isShown(`cc-tab-${id}`), id).toBe(false);

    settings.setChecked("advancedSettings", true);
    await settings.settle();
    for (const id of FOR_EXPERTS) expect(settings.isShown(`cc-tab-${id}`), id).toBe(true);
    settings.click("cc-tab-developer");
    expect(shownSections(settings)).toEqual(["sec-developer"]);

    settings.setChecked("advancedSettings", false);
    await settings.settle();
    expect(settings.isShown("cc-tab-developer")).toBe(false);
    expect(shownPage(settings)).toBe("companion");
    expect(settings.isShown("sec-character")).toBe(true);
  });

  it("goes through the pages with the arrow keys, Home and End, over what is in sight", async () => {
    const settings = await open({ show: "one-page" });
    expect(shownPage(settings)).toBe("companion");
    settings.press(settings.byId("cc-tab-companion"), "ArrowDown");
    expect(shownPage(settings)).toBe("voice");
    expect(settings.document.activeElement?.id).toBe("cc-tab-voice");
    settings.press(settings.byId("cc-tab-voice"), "ArrowUp");
    settings.press(settings.byId("cc-tab-companion"), "ArrowUp");
    // Advanced is off: the last page is the last of the everyday ones.
    expect(shownPage(settings)).toBe("updates");
    settings.press(settings.byId("cc-tab-updates"), "Home");
    expect(shownPage(settings)).toBe("companion");
    settings.press(settings.byId("cc-tab-companion"), "End");
    expect(shownPage(settings)).toBe("updates");
    // One stop for the Tab key in the whole list.
    expect(settings.queryAll('[role="tab"][tabindex="0"]').map((tab) => tab.id)).toEqual([
      "cc-tab-updates",
    ]);
  });

  it("goes to a setting on another page, and turns Advanced on for one that is under it", async () => {
    const settings = await open({ show: "one-page" });
    settings.click("cc-tab-devices");
    settings.click("cc-jump-lan-sync");
    await settings.settle();
    expect(shownPage(settings)).toBe("stores");
    expect(settings.isShown("sec-stores")).toBe(true);
    expect(settings.input("advancedSettings").checked).toBe(true);
    expect(settings.config.value.advancedSettings).toBe(true);

    settings.click("cc-tab-developer");
    settings.click("cc-jump-traces");
    expect(settings.query("#traces-block").hasAttribute("open")).toBe(true);
    settings.click("cc-jump-support-bundle");
    expect(shownPage(settings)).toBe("updates");
    expect(settings.document.activeElement?.id).toBe("export-support-bundle");
  });

  it("opens on the page that was open last", async () => {
    const settings = await open({ show: "one-page" });
    settings.click("cc-tab-memory");
    expect(settings.window.localStorage.getItem("astra.controlCenter.lastTab")).toBe("memory");
  });
});

describe("a page is built when it is first opened", () => {
  it("opens the window with its first page only, and reads nothing for the others", async () => {
    const settings = await open({ show: "one-page" });
    // Lines the app writes by itself, on pages that wait: written when the page is opened.
    expect([...new Set(settings.missingIds)].sort()).toEqual([
      "liveSubtitles-status",
      "webcamPresence-status",
    ]);
    expect(settings.strayErrors).toEqual([]);
    expect(settings.document.getElementById("char-userAddress")).not.toBeNull();
    // Rows of pages that were not opened are not on the page, and their panels asked nothing.
    for (const id of ["idleUnloadMinutes", "memory-list", "signin-name", "matter-device-name"]) {
      expect(settings.document.getElementById(id), id).toBeNull();
    }
    const asked = new Set(settings.calls().map((call) => call.channel));
    // Whether a brain is being downloaded, which stands above every page, is asked of the one
    // that downloads it.
    expect(asked.has("settings:download-status")).toBe(true);
    expect([...asked].filter((channel) => !channel.startsWith("settings:"))).toEqual([]);

    settings.click("cc-tab-brain");
    await settings.settle();
    expect(settings.select("idleUnloadMinutes").value).toBe(
      String(settings.config.value.idleUnloadMinutes),
    );
    expect(settings.document.getElementById("signin-name")).toBeNull();
  });

  it("builds a page once: coming back neither reads its panels again nor listens twice", async () => {
    const settings = await open({ show: "one-page" });
    settings.click("cc-tab-brain");
    await settings.settle();
    settings.click("cc-tab-companion");
    settings.click("cc-tab-brain");
    await settings.settle();
    const before = settings.calls("settings:save").length;
    settings.setChecked("quietInGames", !settings.config.value.quietInGames);
    await settings.settle();
    expect(settings.calls("settings:save")).toHaveLength(before + 1);
  });
});
