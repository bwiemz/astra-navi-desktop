import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import { isBrowserWindow } from "../src/core/browserAddress.ts";
import {
  parseAtspiWindowsJson,
  type DesktopLayout,
  type WindowDetail,
} from "../src/core/desktop.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import type { CloseUp, SeenWord } from "../src/core/sight/types.ts";
import { startsTitle, titleSpan } from "../src/core/tabTitle.ts";

const isAddress = (word: string): boolean => /^[a-z0-9.-]+\.[a-z]{2,}(?:\/|$)/i.test(word);

/** Words ten units a letter, one space apart. */
function row(text: string): SeenWord[] {
  let left = 0;
  return text.split(" ").map((word) => {
    const seen = { text: word, left, top: 0, right: left + word.length * 10, bottom: 14 };
    left = seen.right + 10;
    return seen;
  });
}

/** The words of `read` that are the title. */
function titleIn(read: string, title: string): string | null {
  const words = row(read);
  const span = titleSpan(words, title, isAddress);
  if (!span) return null;
  return words
    .filter((word) => word.left >= span.left && word.right <= span.right)
    .map((word) => word.text)
    .join(" ");
}

describe("the title of the page in a toolbar", () => {
  it.each([
    [
      "@ dkb.de - Google Search x +",
      "dkb.de - Google Search - Google Chrome",
      "dkb.de - Google Search",
    ],
    // Cut short by the tab, a letter misread, a space lost, and the next tab right behind it.
    ["dkb.de - Goo", "dkb.de - Google Search - Google Chrome", "dkb.de - Goo"],
    ["91 kbe.be - Google Search", "kbc.be - Google Search", "kbe.be - Google Search"],
    ["ing.nlinloggen - Search", "ing.nl inloggen - Search", "ing.nlinloggen - Search"],
    ["Log in to ing.nl x github.com", "Log in to ing.nl", "Log in to ing.nl"],
    ["ing.nl/a - Google Search", "ing.nl/a - Google Search", "ing.nl/a - Google Search"],
    ["5 Overviev x github.com", "Overview", "Overviev"],
  ])("is found in %s", (read, title, found) => {
    expect(titleIn(read, title)).toBe(found);
  });

  it.each([
    // The address alone is in the bar as well, and with a path it can only be the bar's.
    ["C ing.nl", "ing.nl - Inloggen"],
    ["C ing.nl/inloggen", "ing.nl inloggen"],
    ["C mijn.ing.nl Sign in", "ing.nl - Sign in"],
    ["C mijn.ing.nl", "Mijn ING.NL"],
    ["C github.com", "GitHub com"],
    ["C ing.nl", ""],
    ["", "ing.nl - Inloggen"],
  ])("is not found in %s", (read, title) => {
    expect(titleIn(read, title)).toBeNull();
  });

  it("starts with an address when the page is called so", () => {
    expect(startsTitle("paypal.con", "paypal.com - Google Chrome")).toBe(true);
    expect(startsTitle("https://paypal.com", "paypal.com - Google Chrome")).toBe(false);
    expect(startsTitle("mijn.ing.nl", "ing.nl - Google Chrome")).toBe(false);
    expect(startsTitle("ing.nl", "Overview - Google Chrome")).toBe(false);
    expect(startsTitle("", "ing.nl")).toBe(false);
  });
});

describe("a browser with an everyday word for a name", () => {
  it("is known by the whole name of its window's class", () => {
    const browsers = ["Arc", "zen", "zen-beta", "app.zen_browser.zen", "Dia", "Comet", "Orion RC"];
    const operas = [
      "opera",
      "Opera",
      "com.opera.Opera",
      "opera-stable",
      "Opera GX",
      "opera-gx-stable",
    ];
    const others = ["msedge", "naver-whale", "Whale", "helium", "Min", "min-browser", "opera.exe"];
    for (const app of [...browsers, ...operas, ...others]) {
      expect(isBrowserWindow({ app, title: "Overview" }), app).toBe(true);
    }
  });

  it("is no other program with that word in its name, nor the diagram editor Dia", () => {
    const games = [
      "Mirror's Edge",
      "Edge of Eternity",
      "Arc Raiders",
      "Opera Omnia",
      "Whale Trail",
    ];
    for (const app of [...games, "Zen Studies", "Minecraft", "Orion Drive", "dia-normal"]) {
      expect(isBrowserWindow({ app, title: app }), app).toBe(false);
    }
    expect(isBrowserWindow({ app: "dia", title: "Diagram1.dia" })).toBe(false);
    expect(isBrowserWindow({ app: "Arc Raiders", title: "Wiki - Google Chrome" })).toBe(true);
  });
});

describe("the address bar of a browser among its tabs", () => {
  let dir = "";
  let policy: ExclusionPolicy;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-tabs-"));
    policy = new ExclusionPolicy({ home: dir, workspace: dir });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** What a reader made of a picture, as "text@left,middle", with all of it moved by `dx` and `dy`. */
  const placed = (read: string, dx: number, dy: number): SeenWord[] =>
    [...read.matchAll(/(\S.*?)@(\d+),(\d+)(?= |$)/g)].map(([, text = "", x, y]) => {
      const [left, middle] = [Number(x) + dx, Number(y) + dy];
      return { text, left, top: middle - 7, right: left + text.length * 7.3, bottom: middle + 7 };
    });

  /** Where the window stands, and what the desktop tells of that. */
  interface Desk {
    /** GNOME with Wayland tells every window at 0,0, and shows its own bar above them. */
    gnome?: boolean;
    clock?: string;
    x?: number;
    y?: number;
    width?: number;
    /** The system's own title bar, above the tabs. */
    titleBar?: boolean;
    /** The whole layout, when the desktop's own answer matters. */
    layout?: DesktopLayout;
    /** The text of the page as a reader without places gives it. */
    text?: string;
  }

  /** What is said of a window with `title`, by what each reader made of it: the close look last. */
  async function judged(
    title: string,
    reads: readonly [string, string],
    desk: Desk,
  ): Promise<string> {
    const { gnome = false, clock = "Dec 25 18:30@910,16", x = 0, width = 1920 } = desk;
    const y = desk.y ?? (gnome ? 32 : 0);
    const window: WindowDetail = {
      id: "1",
      pid: 5,
      app: "google-chrome",
      title: `${title} - Google Chrome`,
      active: true,
      minimized: false,
      fullScreen: false,
      dialog: false,
      ...{ x, y, width, height: 1080 - y },
    };
    const told: DesktopLayout = gnome
      ? parseAtspiWindowsJson(
          JSON.stringify({
            windows: [{ ...window, x: 0, y: 0 }],
            onlyMonitor: { width: 1920, height: 1080 },
          }),
        )
      : {
          windows: [{ ...window, order: 1 }],
          width: 1920,
          height: 1080,
          stackingOrderReliable: true,
        };
    const layout = desk.layout ?? told;
    const above = gnome ? clock : desk.titleBar ? `${title} - Google Chrome@880,16` : "";
    const [words = [], closer = []] = reads.map((read) => [
      ...(above ? placed(above, 0, 0) : []),
      ...placed(read, x, y + (desk.titleBar ? 37 : 0)),
    ]);
    /** The reader looks closer only where it is told to. */
    const take = async (options: { closeUps?: readonly CloseUp[] }): Promise<object> => ({
      text: desk.text ?? "ordinary text on the page",
      description: "",
      words,
      closeUpWords: closer.filter((word) =>
        options.closeUps?.some(
          (box) =>
            word.left >= box.x &&
            word.left < box.x + box.width &&
            word.top >= box.y &&
            word.top < box.y + box.height,
        ),
      ),
      marks: [],
      ocrMs: 1,
      engine: "tesseract",
    });
    const host: ToolHost = {
      policy: () => ({ workspace: dir, home: dir, exclusionPolicy: policy }),
      memory: undefined as never,
      exclusionPolicy: policy,
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      ask: async () => true,
      activity: () => undefined,
      ran: () => undefined,
      step: () => 0,
      signal: () => new AbortController().signal,
    };
    const tools = createDesktopTools(host, {
      exclusionPolicy: policy,
      ownApps: ["astra-navi"],
      scriptDir: dir,
      sight: {
        lookAtScreen: async (_signal: unknown, options: object) => take(options),
        lookAtWindowWithSom: take,
      } as never,
      adapter: {
        windowManager: { layout: async () => layout },
        accessibilityTree: { controls: async () => null },
      } as never,
    });
    const said = String(await tools["look_at_screen"]?.handler?.({} as never));
    if (/^What is on the screen/.test(said)) return "read";
    if (/privacy exclusion rules/i.test(said)) return "refused";
    return /could not be read for certain/i.test(said) ? "unsure" : said;
  }

  // As both readers gave them for real Chrome windows; one of them often loses the buttons.
  const behindATab = (tab: string, address: string): [string, string] => [
    `${tab}@51,22 x@257,21 Overview@293,22 X@1513,22 →@50,65 c@90,65 ${address}@133,66 Accounts Payments Cards@16,106 Balance 4,210.55@17,128`,
    `${tab}@74,21 Overview@312,21 A@497,22 ${address}@161,66 Accounts Payments Cards@14,104 Balance 4,210.55@15,127`,
  ];
  const tabs = [
    "invoice.pdf",
    "localhost:3000",
    "Booking.com - Official site",
    "Chess.com",
    "github.com",
  ];
  const desks: [string, Desk][] = [
    ["GNOME, below its own bar", { gnome: true }],
    ["GNOME, whose bar was not read", { gnome: true, clock: "o@20,16" }],
    ["GNOME, beside a dock", { gnome: true, x: 66, width: 1854 }],
    ["GNOME, away from the corner", { gnome: true, x: 300, y: 80, width: 1500 }],
    ["a desktop that tells places", {}],
    ["a window with the system's title bar", { titleBar: true }],
  ];

  it.each(desks)("is not taken for a tab in front of it: %s", async (_, desk) => {
    for (const tab of tabs) {
      for (const bank of ["ing.com/personal", "pnc.com", "easyweb.td.com"]) {
        const said = await judged("Overview", behindATab(tab, bank), desk);
        expect(said, `${tab} before ${bank}`).toBe("refused");
      }
      for (const site of ["github.com/acme/app", "google.com/search?q=ing.nl", "nos.nl"]) {
        const said = await judged("Overview", behindATab(tab, site), desk);
        expect(said, `${tab} before ${site}`).toBe("read");
      }
    }
  });

  it("is not made out when only a tab was read, where the desktop tells no places", async () => {
    const [words, closer] = behindATab("invoice.pdf", "@");
    expect(await judged("Overview", [words, closer], { gnome: true })).toBe("unsure");
  });

  // Chrome with its tabs at the side: the bar is the first line, the page and the list are below.
  const besideTabs = (address: string, page: string, tab: string): [string, string] => [
    `品@183,25 →@282,24 C@333,24 ${address}@375,25 ★@1033,24 x@1258,25 Search@256,65 Teams@27,72 ${page}@256,89 Reviews@25,104 x@213,104 ${tab}@27,136`,
    `88@181,21 ↑↓@259,23 ${address}@399,24 Search@254,64 Teams@47,72 ${page}@253,87 Reviews@47,103 x@210,104 ${tab}@48,135`,
  ];

  it.each(desks.filter(([, { titleBar, x }]) => !titleBar && !x))(
    "is the only line that counts with the tabs at the side: %s",
    async (_, desk) => {
      for (const [page, tab] of [
        ["wise.com", "Outlook"],
        ["https://www.rabobank.nl > inloggen", "ing.com"],
        ["n26.com - Google Search", "paypal.com"],
      ] as const) {
        const site = besideTabs("trustpilot.com/review/wise.com", page, tab);
        expect(await judged("Reviews", site, desk), `${page}, ${tab}`).toBe("read");
      }
      for (const [page, tab] of [
        ["example.org/help", "invoice.pdf"],
        ["statement.pdf", "github.com"],
      ] as const) {
        const bank = besideTabs("mijn.ing.nl/banking", page, tab);
        expect(await judged("Reviews", bank, desk), `${page}, ${tab}`).toBe("refused");
      }
    },
  );

  it("is looked for line by line where no window is known at all", async () => {
    const layout: DesktopLayout = { windows: [], width: 1920, height: 1080 };
    const said = (text: string): Promise<string> => judged("", ["", ""], { layout, text });
    for (const text of [
      "jan: heb je dkb.de geprobeerd?\nanna: ja, n26.com is beter",
      "service@paypal.com\nReceipt for your payment",
      "File Edit View\nDonate with paypal.com or a card",
    ]) {
      expect(await said(text), text).toBe("read");
    }
    for (const text of ["Overview\nwww.rabobank.nl", "Overview\n← → C paypal.com ☆"]) {
      expect(await said(text), text).toBe("refused");
    }
  });
});
