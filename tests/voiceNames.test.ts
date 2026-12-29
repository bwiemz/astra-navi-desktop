import type { HTMLSelectElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExpressiveGpuTtsStatus } from "../src/shared/nativeVoiceIpc.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * Set-up and the Voice page name her voice in the same words, and the one they name is the one
 * that speaks: a designed voice only once "More voices" is there and he chose it.
 */

let page: SettingsPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

type Engine = "auto" | "full" | "light";

async function openWith(
  ready: boolean,
  engine: Engine,
  language: "en" | "ja" = "en",
  refused: ExpressiveGpuTtsStatus["lastFallbackReason"] = "none",
): Promise<SettingsPage> {
  page = await openSettingsPage({
    install: "new",
    deps: () => ({
      designedVoices: () => ["aria", "bright", "perky"],
      fullVoiceReady: () => ready,
      expressiveTtsStatus: () => ({ lastFallbackReason: refused }) as ExpressiveGpuTtsStatus,
    }),
    seed: async ({ config }) => {
      await config.update({ language, voice: { ...config.value.voice, engine, design: "perky" } });
    },
  });
  await page.settle();
  return page;
}

function voicesIn(settings: SettingsPage, id: string): { offered: string[]; chosen: string } {
  const select = settings.document.getElementById(id) as unknown as HTMLSelectElement;
  return {
    offered: [...select.options].map((option) => option.text),
    chosen: select.options[select.selectedIndex]?.text ?? "",
  };
}

const LIGHT = "Light (English only)";
const ALL = ["Aria", "Bright", "Perky", LIGHT];

describe("the name of her voice", () => {
  it.each([
    { ready: false, engine: "auto", offered: [LIGHT], chosen: LIGHT },
    { ready: false, engine: "full", offered: [LIGHT], chosen: LIGHT },
    { ready: true, engine: "auto", offered: ALL, chosen: LIGHT },
    { ready: true, engine: "light", offered: ALL, chosen: LIGHT },
    { ready: true, engine: "full", offered: ALL, chosen: "Perky" },
  ] as const)(
    "is the same in set-up and on the Voice page, and the one that speaks: $engine, more voices: $ready",
    async ({ ready, engine, offered, chosen }) => {
      const settings = await openWith(ready, engine);
      expect(voicesIn(settings, "voice")).toEqual({ offered, chosen });
      expect(voicesIn(settings, "wiz-voice")).toEqual({ offered, chosen });
    },
    60_000,
  );

  it("comes with the same words on both pages when it cannot speak his language", async () => {
    const sentence =
      "This voice speaks only English, so her answers in 日本語 come as text, without sound.";
    const light = await openWith(false, "auto", "ja");
    const noteOf = (settings: SettingsPage, id: string): string =>
      settings.document.getElementById(id)?.textContent ?? "";
    expect(noteOf(light, "voice-note")).toContain(sentence);
    expect(noteOf(light, "wiz-voice-status")).toContain(sentence);
    expect(noteOf(light, "voice-note")).toContain(
      'More voices are an extra download. You find them in "Run set-up again".',
    );
    await light.close();

    // A designed voice speaks every language: neither page warns.
    const designed = await openWith(true, "full", "ja");
    expect(noteOf(designed, "voice-note")).not.toContain("only English");
    expect(noteOf(designed, "wiz-voice-status")).not.toContain("only English");
  }, 60_000);

  it("says on both pages that a card is too small for the chosen voice, and what he hears", async () => {
    const small = "This voice needs a graphics card with 16 GB, so she speaks with the light one";
    const notes = (settings: SettingsPage): string[] =>
      ["voice-note", "wiz-voice-status"].map(
        (id) => settings.document.getElementById(id)?.textContent ?? "",
      );
    const refused = await openWith(true, "full", "ja", "vram-tier-below-16gb");
    for (const note of notes(refused)) {
      expect(note).toContain(small);
      expect(note).toContain("speaks only English");
    }
    await refused.close();

    // The light voice was his own choice, or she only makes room for a game: nothing to say.
    const light = await openWith(true, "light", "en", "vram-tier-below-16gb");
    for (const note of notes(light)) expect(note).not.toContain("16 GB");
    await light.close();
    const game = await openWith(true, "full", "en", "game-mode");
    for (const note of notes(game)) expect(note).not.toContain("16 GB");
  }, 60_000);
});
