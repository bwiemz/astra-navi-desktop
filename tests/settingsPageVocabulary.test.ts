import { afterEach, describe, expect, it, vi } from "vitest";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";
import { addVocabularyEntry } from "../src/core/vocabularyBook.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * "Words she knows" on the Settings page, driven on the real page and the real Settings IPC:
 * the list, adding, the reason for a refusal, Listen and Forget.
 */

let page: SettingsPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

async function open(
  words: { term: string; heardAs: string[]; sayAs?: string }[] = [],
  sayWord?: (shown: string, voiceText: string) => Promise<string | null>,
): Promise<SettingsPage> {
  page = await openSettingsPage({
    seed: async ({ config }) => {
      for (const word of words) {
        await addVocabularyEntry(config, word, { herName: "", otherNames: [] });
      }
    },
    ...(sayWord ? { deps: () => ({ sayWord }) } : {}),
  });
  return page;
}

function rows(settings: SettingsPage) {
  return settings.queryAll("#vocabulary-list li");
}

const NSL = { term: "NSL", heardAs: ["en es el"], sayAs: "N S L" };

describe("Settings: Words she knows", () => {
  it("shows the title, the intro and the add row, and nothing else, when no word is taught", async () => {
    const settings = await open();
    expect(settings.document.getElementById("vocabulary-title")?.textContent).toBe(
      "Words she knows",
    );
    expect(settings.document.getElementById("vocabulary-intro")?.textContent?.trim()).toBe(
      "Teach her how a word is spelled and said. Only what you add here is used.",
    );
    expect(rows(settings)).toHaveLength(0);
    expect(settings.byId("vocabulary-add")).toBeTruthy();
  });

  it("shows a taught word with how she hears and says it, and that he set it", async () => {
    const settings = await open([NSL]);
    const [row] = rows(settings);
    expect(row?.textContent).toContain("NSL");
    expect(row?.textContent).toContain("heard as: en es el");
    expect(row?.textContent).toContain("say: N S L");
    expect(row?.textContent).toContain("You set this");
  });

  it("adds a word from the three fields, leaving say-as out when empty, then clears them", async () => {
    const settings = await open();
    settings.fill("vocabulary-term", "QNF");
    settings.fill("vocabulary-heard", "queue en ef, cue en ef");
    settings.click(settings.byId("vocabulary-add"));
    await settings.settle();
    expect(settings.calls("settings:vocabulary-add").map((call) => call.args)).toEqual([
      [{ term: "QNF", heardAs: ["queue en ef", "cue en ef"] }],
    ]);
    expect(rows(settings)).toHaveLength(1);
    expect(rows(settings)[0]?.textContent).toContain("QNF");
    expect(settings.input("vocabulary-term").value).toBe("");
    expect(settings.input("vocabulary-heard").value).toBe("");
    expect(settings.input("vocabulary-say").value).toBe("");
  });

  it("sends say-as when it is typed, and trims and drops empty heard-as parts", async () => {
    const settings = await open();
    settings.fill("vocabulary-term", "ABC");
    settings.fill("vocabulary-heard", "a, , b ,");
    settings.fill("vocabulary-say", "  A B C ");
    settings.click(settings.byId("vocabulary-add"));
    await settings.settle();
    expect(settings.calls("settings:vocabulary-add").map((call) => call.args)).toEqual([
      [{ term: "ABC", heardAs: ["a", "b"], sayAs: "A B C" }],
    ]);
  });

  it("shows the reason for a refused add, and keeps what was typed", async () => {
    const settings = await open();
    settings.fill("vocabulary-term", "stop");
    settings.fill("vocabulary-heard", "stahp");
    settings.fill("vocabulary-say", "stop it");
    settings.click(settings.byId("vocabulary-add"));
    await settings.settle();
    expect(settings.text("vocabulary-note")).toBe(
      "That's one of her stop words; it always keeps its meaning.",
    );
    expect(settings.input("vocabulary-term").value).toBe("stop");
    expect(settings.input("vocabulary-heard").value).toBe("stahp");
    expect(settings.input("vocabulary-say").value).toBe("stop it");
    expect(rows(settings)).toHaveLength(0);
  });

  it("forgets a word at once, by its id", async () => {
    const settings = await open([NSL]);
    const id = settings.config.value.voice.vocabulary[0]?.id ?? "";
    settings.click(settings.query('button[aria-label="Forget NSL"]'));
    await settings.settle();
    expect(settings.calls("settings:vocabulary-forget").map((call) => call.args)).toEqual([[id]]);
    expect(rows(settings)).toHaveLength(0);
    expect(settings.config.value.voice.vocabulary).toEqual([]);
  });

  it("plays what Listen returns, and says her voice is not ready when it returns nothing", async () => {
    const played: string[] = [];
    let answer: string | null = "data:audio/wav;base64,AAAA";
    const settings = await open([NSL], async () => answer);
    const win = settings.window as unknown as Record<string, unknown>;
    win["Audio"] = class {
      readonly src: string;
      constructor(src: string) {
        this.src = src;
      }
      play(): Promise<void> {
        played.push(this.src);
        return Promise.resolve();
      }
      pause(): void {}
    };
    const id = settings.config.value.voice.vocabulary[0]?.id ?? "";
    settings.click(settings.query('button[aria-label="Listen to NSL"]'));
    await settings.settle();
    expect(settings.calls("settings:say-word").map((call) => call.args)).toEqual([[id]]);
    expect(played).toEqual(["data:audio/wav;base64,AAAA"]);

    answer = null;
    settings.click(settings.query('button[aria-label="Listen to NSL"]'));
    await settings.settle();
    expect(played).toHaveLength(1);
    expect(rows(settings)[0]?.textContent).toContain("Her voice isn't ready yet.");
  });

  it("shows his words as text, never as markup", async () => {
    const settings = await open([{ term: "<b>x</b>", heardAs: ["<i>y</i>"] }]);
    const [row] = rows(settings);
    expect(row?.textContent).toContain("<b>x</b>");
    expect(row?.querySelector("b, i")).toBeNull();
  });
});
