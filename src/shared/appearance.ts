import { TEXT_SIZES, THEMED_TOKENS, type TextSize } from "./designTokens.ts";

/** How the desktop windows look: dark, light, or whichever the computer is set to. */
export const APPEARANCES = ["system", "dark", "light"] as const;
export type Appearance = (typeof APPEARANCES)[number];

export interface PageLook {
  readonly appearance: Appearance;
  readonly textSize: TextSize;
}

/** The built pages carry this look in their `<html>` tag. */
export const DEFAULT_PAGE_LOOK: PageLook = { appearance: "dark", textSize: 100 };

/** The words the settings page shows for each choice, in the order it lists them. */
export const APPEARANCE_NAMES: Readonly<Record<Appearance, string>> = {
  system: "Match my computer",
  dark: "Dark",
  light: "Light",
};

export { TEXT_SIZES, type TextSize };

/**
 * The attributes of `<html>` that tokens.css reads. `data-theme="system"` matches neither
 * fixed theme, so `prefers-color-scheme` decides.
 */
export function pageLookAttributes(look: PageLook): Readonly<Record<string, string>> {
  // Written into a page as it is served, so only ever one of the known words.
  const known = <T>(choices: readonly T[], value: T, otherwise: T): string =>
    String(choices.includes(value) ? value : otherwise);
  return {
    "data-theme": known(APPEARANCES, look.appearance, DEFAULT_PAGE_LOOK.appearance),
    "data-text": known(TEXT_SIZES, look.textSize, DEFAULT_PAGE_LOOK.textSize),
  };
}

/** What a window is filled with before its page has painted: the page's own ground. */
export function pageGroundColour(look: PageLook, computerIsDark: boolean): string {
  const dark = look.appearance === "system" ? computerIsDark : look.appearance === "dark";
  return THEMED_TOKENS.bg[dark ? "dark" : "light"];
}
