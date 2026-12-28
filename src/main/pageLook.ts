import { nativeTheme, webContents } from "electron";
import type { ConfigStore } from "../core/config.ts";
import { pageGroundColour, pageLookAttributes, type PageLook } from "../shared/appearance.ts";

/**
 * Appearance and text size of the app's own windows. A page gets them written into its `<html>`
 * tag as it is served, so its first paint is already right, with no inline style and no script;
 * pages that are open when the setting changes are told by `apply`.
 */

/** The page with the look in its `<html>` tag. A page without one is served as it is. */
export function withPageLook(html: string, look: PageLook): string {
  return html.replace(/<html\b[^>]*>/, (tag) =>
    Object.entries(pageLookAttributes(look)).reduce((out, [name, value]) => {
      const attribute = `${name}="${value}"`;
      const there = new RegExp(`\\b${name}="[^"]*"`);
      return there.test(out) ? out.replace(there, attribute) : out.replace(/>$/, ` ${attribute}>`);
    }, tag),
  );
}

interface OpenPage {
  isDestroyed(): boolean;
  getURL(): string;
  executeJavaScript(code: string): Promise<unknown>;
}

/** Sets the look on the open pages of the app itself, and never on a web page she has open. */
export function applyPageLook(look: PageLook, appOrigin: string, pages: readonly OpenPage[]): void {
  const code = Object.entries(pageLookAttributes(look))
    .map(
      ([name, value]) =>
        `document.documentElement.setAttribute(${JSON.stringify(name)}, ${JSON.stringify(value)});`,
    )
    .join("");
  for (const page of pages) {
    if (page.isDestroyed() || !page.getURL().startsWith(`${appOrigin}/`)) continue;
    // A page that closes at this moment has nothing left to show.
    void page.executeJavaScript(code).catch(() => undefined);
  }
}

export interface PageLookController {
  look(): PageLook;
  /** The colour a window is filled with until its page has painted. */
  ground(): string;
  /** Tells the open pages that the setting changed. */
  apply(): void;
}

export function createPageLook(config: ConfigStore, appOrigin: string): PageLookController {
  const look = (): PageLook => ({
    appearance: config.value.appearance,
    textSize: config.value.textSize,
  });
  return {
    look,
    ground: () => pageGroundColour(look(), nativeTheme.shouldUseDarkColors),
    apply: () => applyPageLook(look(), appOrigin, webContents.getAllWebContents()),
  };
}
