import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const electronFake = vi.hoisted(() => ({
  dark: false,
  pages: [] as {
    isDestroyed(): boolean;
    getURL(): string;
    executeJavaScript(code: string): Promise<unknown>;
  }[],
}));
vi.mock("electron", () => ({
  nativeTheme: {
    get shouldUseDarkColors() {
      return electronFake.dark;
    },
  },
  webContents: { getAllWebContents: () => electronFake.pages },
}));

import { ConfigSchema, ConfigStore } from "../src/core/config.ts";
import { createPageLook, withPageLook } from "../src/main/pageLook.ts";
import {
  APPEARANCES,
  DEFAULT_PAGE_LOOK,
  TEXT_SIZES,
  pageGroundColour,
  pageLookAttributes,
} from "../src/shared/appearance.ts";
import { THEMED_TOKENS } from "../src/shared/designTokens.ts";

const ORIGIN = "astranavi://app";
const folders: string[] = [];

afterEach(async () => {
  electronFake.pages = [];
  while (folders.length > 0) await rm(folders.pop() ?? "", { recursive: true, force: true });
});

async function configWith(saved: Record<string, unknown> | null): Promise<ConfigStore> {
  const dir = await mkdtemp(join(tmpdir(), "astra-look-"));
  folders.push(dir);
  const file = join(dir, "config.json");
  if (saved) await writeFile(file, JSON.stringify(saved));
  const config = new ConfigStore(file);
  await config.load();
  return config;
}

describe("appearance and text size", () => {
  it("is dark at 100 % for someone new and for someone who never chose", async () => {
    for (const saved of [null, { windowMode: "solid-docked" }]) {
      const config = await configWith(saved);
      expect(createPageLook(config, ORIGIN).look()).toEqual({ appearance: "dark", textSize: 100 });
    }
    expect(DEFAULT_PAGE_LOOK).toEqual({ appearance: "dark", textSize: 100 });
  });

  it("writes only a size and an appearance that the pages know", () => {
    const odd = { appearance: '"><script>' as never, textSize: 110 as never };
    expect(pageLookAttributes(odd)).toEqual({ "data-theme": "dark", "data-text": "100" });
    expect(ConfigSchema.shape.textSize.safeParse(110).success).toBe(false);
    expect(ConfigSchema.shape.appearance.safeParse("blue").success).toBe(false);
  });

  it("is in the <html> tag of all five pages, where the built page already has the default", async () => {
    for (const page of ["index", "settings", "workbench", "subtitles", "coach"]) {
      const html = await readFile(
        join(import.meta.dirname, `../src/renderer/${page}.html`),
        "utf8",
      );
      expect(withPageLook(html, DEFAULT_PAGE_LOOK), page).toBe(html);
      const light = withPageLook(html, { appearance: "light", textSize: 150 });
      expect(light, page).toMatch(/<html [^>]*data-theme="light" data-text="150">/);
      expect(light.length - html.length, page).toBe("light".length - "dark".length);
      expect(light, page).not.toMatch(/<html [^>]*style=/);
    }
  });

  it("has a rule in the stylesheet for every choice", async () => {
    const css = await readFile(join(import.meta.dirname, "../src/renderer/src/tokens.css"), "utf8");
    expect(css).toContain('[data-theme="light"]');
    // "system" is left to the computer, and must match neither fixed theme.
    expect(css).toContain("prefers-color-scheme: light");
    expect(css).not.toContain('[data-theme="system"]');
    for (const size of TEXT_SIZES) {
      if (size !== 100) expect(css).toContain(`[data-text="${size}"]`);
    }
    for (const appearance of APPEARANCES) {
      const look = pageLookAttributes({ appearance, textSize: 115 });
      expect(look).toEqual({ "data-theme": appearance, "data-text": "115" });
    }
  });

  it("fills a new window with the ground of the page it will show", async () => {
    const config = await configWith({ appearance: "system" });
    const look = createPageLook(config, ORIGIN);
    electronFake.dark = true;
    expect(look.ground()).toBe(THEMED_TOKENS.bg.dark);
    electronFake.dark = false;
    expect(look.ground()).toBe(THEMED_TOKENS.bg.light);
    expect(pageGroundColour({ appearance: "dark", textSize: 100 }, false)).toBe(
      THEMED_TOKENS.bg.dark,
    );
  });

  it("tells the app's own open pages, and no web page, nor one that is gone", async () => {
    const told: string[] = [];
    const page = (url: string, gone = false): (typeof electronFake.pages)[number] => ({
      isDestroyed: () => gone,
      getURL: () => {
        if (gone) throw new Error("Object has been destroyed");
        return url;
      },
      executeJavaScript: (code) => {
        told.push(`${url} ${code}`);
        return Promise.reject(new Error("closing"));
      },
    });
    electronFake.pages = [
      page(`${ORIGIN}/index.html`),
      page("https://example.com/"),
      page(`${ORIGIN}.example.com/`),
      page("astranavi://model/x"),
      page(`${ORIGIN}/settings.html`, true),
    ];
    const config = await configWith({ appearance: "light", textSize: 115 });
    createPageLook(config, ORIGIN).apply();
    expect(told).toEqual([
      `${ORIGIN}/index.html document.documentElement.setAttribute("data-theme", "light");` +
        `document.documentElement.setAttribute("data-text", "115");`,
    ]);
  });
});
