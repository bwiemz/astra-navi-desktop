import { join, resolve } from "node:path";
import type { HTMLElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openSettingsPage,
  type SettingsPage,
  type SettingsPageOptions,
} from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * "Find a setting" on the real page: every setting is found, whether its page was opened or
 * not, by the word on it and by the word people use for it; choosing a result goes there.
 */

const ROOT = resolve(import.meta.dirname, "..");

interface SearchEntry {
  readonly title: string;
  readonly sectionId: string;
  readonly targetId: string | null;
  readonly page: string;
  readonly advanced: boolean;
}
interface SearchIndexModule {
  buildSearchIndex(): SearchEntry[];
  searchSettings(index: readonly SearchEntry[], query: string): SearchEntry[];
  sectionOf(elementId: string): string | null;
}
interface SearchWordsModule {
  readonly NOT_A_SETTING: RegExp;
  readonly OTHER_WORDS: Readonly<Record<string, string>>;
  readonly SCRIPT_BUILT: Readonly<Record<string, readonly (readonly [string, string])[]>>;
}

/** A computed specifier keeps the DOM-typed renderer code out of the Node type check. */
async function renderer<T>(name: string): Promise<T> {
  const specifier = join(ROOT, "src/renderer/src/settings", name);
  return (await import(/* @vite-ignore */ specifier)) as T;
}

let page: SettingsPage | null = null;

async function open(options?: SettingsPageOptions): Promise<SettingsPage> {
  await page?.close();
  page = await openSettingsPage(options);
  return page;
}

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

const keyOf = (entry: SearchEntry): string => `${entry.sectionId} | ${entry.title.toLowerCase()}`;

const results = (settings: SettingsPage): string[] =>
  settings.queryAll("#search-results-list .result strong").map((title) => settings.text(title));

async function search(settings: SettingsPage, words: string): Promise<string[]> {
  settings.fill("settings-search", words);
  await settings.settle();
  return results(settings);
}

describe("what the search in Settings knows", () => {
  it("knows every setting while only the first page has been opened", async () => {
    const { buildSearchIndex } = await renderer<SearchIndexModule>("searchIndex.ts");
    const { SCRIPT_BUILT, NOT_A_SETTING } = await renderer<SearchWordsModule>("searchWords.ts");

    const everything = await open();
    const full = buildSearchIndex();
    // Each control a script builds is named in SCRIPT_BUILT, and each one named there exists.
    const unnamed = Object.keys(SCRIPT_BUILT).flatMap((root) =>
      everything
        .queryAll(`#${root} [id]`)
        .filter((each) => each.matches("input, select, textarea") && !NOT_A_SETTING.test(each.id))
        .filter((each) => !SCRIPT_BUILT[root]?.some(([id]) => id === each.id))
        .map((each) => `${root}: ${each.id}`),
    );
    expect(unnamed, "add these to SCRIPT_BUILT in searchWords.ts").toEqual([]);
    const gone = Object.entries(SCRIPT_BUILT).flatMap(([root, names]) =>
      [root, ...names.map(([id]) => id)].filter((id) => !everything.document.getElementById(id)),
    );
    expect(gone, "SCRIPT_BUILT names what is not on the page").toEqual([]);

    await open({ show: "one-page" });
    const early = buildSearchIndex();
    const known = new Set(early.map(keyOf));
    const targets = new Set(early.map((entry) => `${entry.sectionId} > ${entry.targetId}`));
    expect(
      full
        .filter((entry) => !known.has(keyOf(entry)))
        .filter((entry) => !targets.has(`${entry.sectionId} > ${entry.targetId}`))
        .map((entry) => `${keyOf(entry)} (${entry.targetId})`),
    ).toEqual([]);
    expect(early.length).toBeGreaterThan(500);
  }, 60_000);

  it("finds each switch, list and field of every page by its own name", async () => {
    const { buildSearchIndex, searchSettings } =
      await renderer<SearchIndexModule>("searchIndex.ts");
    const settings = await open();
    const index = buildSearchIndex();
    const targets = new Set(index.map((entry) => entry.targetId));
    const missed = index.filter((entry) => !searchSettings(index, entry.title).includes(entry));
    expect(missed.map(keyOf)).toEqual([]);

    // A switch or a list that no entry leads to could not be found at all.
    const unreachable = settings
      .queryAll('main > .panel input[type="checkbox"][id], main > .panel select[id]')
      .filter((control) => !targets.has(control.id))
      .filter((control) => {
        const row = control.closest(".row");
        if (!row?.querySelector(".what")) return true;
        return !index.some((entry) => {
          const target = settings.document.getElementById(entry.targetId ?? "");
          return target !== null && row.contains(target);
        });
      })
      .map((control) => control.id);
    expect(unreachable).toEqual([]);
  }, 60_000);

  it("knows the words people use, and puts settings for every day before those for experts", async () => {
    const { buildSearchIndex, searchSettings } =
      await renderer<SearchIndexModule>("searchIndex.ts");
    const { OTHER_WORDS } = await renderer<SearchWordsModule>("searchWords.ts");
    await open({ show: "one-page" });
    const index = buildSearchIndex();
    const known = new Set(index.map((entry) => entry.targetId ?? entry.sectionId));
    expect(Object.keys(OTHER_WORDS).filter((id) => !known.has(id))).toEqual([]);

    for (const [words, wanted] of [
      ["dark mode", "appearance-name"],
      ["bigger text", "textSize-name"],
      ["font size", "textSize-name"],
      ["change my name", "char-userAddress"],
      ["microphone", "voice-live-mic-select"],
      ["wake word", "alwaysListening"],
      ["vram", "yieldToGames"],
      ["ollama", "inf-provider"],
      ["how do I set the language", "language"],
      ["qr code", "pair"],
      ["iphone", "station"],
      ["firewall", "pair-firewall-help"],
      ["screenshot", "lookWithoutAsking"],
      ["autostart", "startAtLogin"],
      ["start with windows", "startAtLogin"],
      ["push-to-talk", "hotkey-ptt"],
      ["wake-word", "alwaysListening"],
      ["wi-fi", "station"],
      ["wi fi", "station"],
      ["wifi", "station"],
      ["text-size", "textSize-name"],
      ["update", "check-updates"],
      ["restore", "export-profile"],
      ["bug report", "export-support-bundle"],
    ] as const) {
      const first = searchSettings(index, words).slice(0, 4);
      expect(first.map((entry) => entry.targetId), words).toContain(wanted);
      expect(first[0]?.advanced, words).toBe(false);
    }
    // A hyphen makes no difference, wherever it is.
    for (const words of ["push to talk", "wake word", "wi fi", "text size", "hands free"]) {
      expect(searchSettings(index, words.replaceAll(" ", "-")), words).toEqual(
        searchSettings(index, words),
      );
    }
    for (const [words, wanted] of [
      ["expression", "avatar-studio-expression-buttons"],
      ["viseme", "avatar-studio-viseme-buttons"],
      ["emote", "avatar-studio-emote-buttons"],
    ] as const) {
      expect(searchSettings(index, words)[0]?.targetId, words).toBe(wanted);
    }
    expect(searchSettings(index, "tailscale").every((entry) => entry.advanced)).toBe(true);
    expect(searchSettings(index, "zzzqqx")).toEqual([]);
    // Only the start of a word counts for a short one: "phone" is not in "microphone".
    expect(searchSettings(index, "phone").map((entry) => entry.title)).not.toContain("Microphone");
  }, 60_000);

  it("says which group an element is in before its page was opened", async () => {
    const { sectionOf } = await renderer<SearchIndexModule>("searchIndex.ts");
    const settings = await open({ show: "one-page" });
    expect(settings.document.getElementById("export-profile")).toBeNull();
    expect(sectionOf("export-profile")).toBe("sec-backup");
    expect(sectionOf("settings-search")).toBeNull();
    expect(sectionOf("no-such-thing")).toBeNull();
  }, 60_000);
});

describe("searching in Settings", () => {
  it("shows results in place of the page, says how many, and puts the page back", async () => {
    const settings = await open({ show: "one-page" });
    expect(settings.isShown("search-results")).toBe(false);
    expect(settings.isShown("sec-character")).toBe(true);

    expect(await search(settings, "brave")).toEqual([
      "Brave Search key",
      "Brave searches a month, at most",
    ]);
    expect(settings.text("settings-search-count")).toBe("Showing 2 matching settings.");
    expect(settings.isShown("sec-character")).toBe(false);

    expect(await search(settings, "zzzqqx")).toEqual([]);
    expect(settings.text("settings-search-count")).toBe("No matching settings found.");

    settings.press("settings-search", "Escape");
    expect(settings.input("settings-search").value).toBe("");
    expect(settings.text("settings-search-count")).toBe("");
    expect(settings.isShown("search-results")).toBe(false);
    expect(settings.isShown("sec-character")).toBe(true);

    await search(settings, "voice");
    settings.click("settings-search-clear");
    expect(settings.isShown("search-results")).toBe(false);
    expect(settings.document.activeElement).toBe(settings.input("settings-search"));
  }, 60_000);

  it("reads the pages once for many searches, and again when another page was opened", async () => {
    const settings = await open({ show: "one-page" });
    const asked = vi.spyOn(settings.document, "querySelectorAll");
    /** Searches, and counts how often that went through the pages. */
    const readsFor = async (words: string): Promise<number> => {
      asked.mockClear();
      expect((await search(settings, words)).length).toBeGreaterThan(0);
      return asked.mock.calls.filter(([selector]) => selector === "main > .panel").length;
    };
    const first = await readsFor("voice");
    const later = await readsFor("brave");
    expect(later).toBe(first - 1);
    settings.press("settings-search", "Escape");
    expect(await readsFor("voice")).toBe(later);
    settings.click("settings-search-clear");
    expect(await readsFor("voice")).toBe(later);

    // Opening a page puts more on it than was known before.
    settings.press("settings-search", "Escape");
    settings.click("cc-tab-voice");
    await settings.settle();
    expect(await readsFor("voice")).toBe(first);
  }, 60_000);

  it("shows the closest twelve first and the rest on request", async () => {
    const settings = await open({ show: "one-page" });
    expect(await search(settings, "voice")).toHaveLength(12);
    settings.click("search-results-more");
    const all = results(settings).length;
    expect(settings.text("settings-search-count")).toBe(`Showing ${all} matching settings.`);
    expect(all).toBeGreaterThan(12);
    expect(settings.isShown("search-results-more")).toBe(false);
    // Typing on starts with the closest twelve again.
    expect(await search(settings, "voices")).toHaveLength(12);
  }, 60_000);

  it("goes to a setting on a page that was not opened, unfolds it, and turns Advanced on for one of those", async () => {
    const settings = await open({ show: "one-page" });
    await search(settings, "searxng");
    settings.press("settings-search", "Enter");
    await settings.settle();
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("safety");
    expect(settings.isShown("searxngUrl")).toBe(true);
    expect(settings.document.activeElement).toBe(settings.input("searxngUrl"));
    expect(settings.input("settings-search").value).toBe("");
    expect(settings.config.value.advancedSettings).toBe(false);

    await search(settings, "tailscale");
    settings.press("settings-search", "Enter");
    await settings.settle();
    expect(settings.config.value.advancedSettings).toBe(true);
    expect(settings.input("advancedSettings").checked).toBe(true);
    expect(settings.strayErrors).toEqual([]);
  }, 60_000);

  it.each([
    ["dark mode", "Appearance", 'input[name="appearance"]'],
    ["text size", "Text size", 'input[name="textSize"]'],
    ["how she helps", "How she helps", 'input[name="companion-agencyMode"]'],
    ["small brain", "Her brain", "#sec-mind h2"],
    ["hands off", "Hands off", "#handsOff"],
    ["subtitles", "Subtitles", "#sec-subtitles h2, #liveSubtitles"],
    ["helper models", "Helper models", "#sec-helper-models h2"],
    ["updates", "Updates & backup", "#sec-updates h2"],
    ["her look", "Her look", "#sec-look h2"],
    ["pairing", "Show a pairing code", "#sec-devices h2"],
  ])("gives the keyboard to what was chosen: %s", async (words, title, wanted) => {
    const settings = await open({ show: "one-page" });
    for (const way of ["Enter", "arrows"] as const) {
      expect(await search(settings, words)).toContain(title);
      if (way === "Enter") settings.press("settings-search", "Enter");
      else settings.click(settings.query("#search-results-list .result"));
      await settings.settle();
      const { activeElement } = settings.document;
      expect(activeElement?.matches(wanted), `${way}: ${activeElement?.outerHTML.slice(0, 120)}`).toBe(
        true,
      );
    }
  }, 60_000);

  it("is used from the keyboard: Ctrl+K, the arrows, and Escape from a result", async () => {
    const settings = await open({ show: "one-page" });
    const box = settings.input("settings-search");
    settings.document.dispatchEvent(
      new settings.window.KeyboardEvent("keydown", {
        key: "k",
        ctrlKey: true,
        bubbles: true,
      }),
    );
    expect(settings.document.activeElement).toBe(box);

    await search(settings, "brave");
    const [first, second] = settings.queryAll<HTMLElement>("#search-results-list .result");
    if (!first || !second) throw new Error("expected two results");
    settings.press(box, "ArrowDown");
    expect(settings.document.activeElement).toBe(first);
    settings.press(first, "ArrowDown");
    expect(settings.document.activeElement).toBe(second);
    settings.press(second, "ArrowUp");
    settings.press(first, "ArrowUp");
    expect(settings.document.activeElement).toBe(box);
    settings.press(box, "ArrowDown");
    settings.press(first, "Escape");
    expect(settings.document.activeElement).toBe(box);
    expect(settings.isShown("search-results")).toBe(false);
  }, 60_000);
});
