import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import { isBrowserWindow, judgeToolbar } from "../src/core/browserAddress.ts";
import {
  parseAtspiWindowsJson,
  parseHyprlandClientsJson,
  type DesktopLayout,
  type WindowDetail,
} from "../src/core/desktop.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import type { CloseUp, SeenWord } from "../src/core/sight/types.ts";
import { pageTitle, startsTitle, titleSpan } from "../src/core/tabTitle.ts";
import { measureGrowth, superLinear } from "./helpers/growth.ts";

const isAddress = (word: string): boolean => /^[a-z0-9.-]+\.[a-z]{2,}(?:\/|$)/i.test(word);

/** Words ten units a letter, one space apart. */
function row(text: string): (SeenWord & { isAddress: boolean })[] {
  let left = 0;
  return text.split(" ").map((word) => {
    const right = left + word.length * 10;
    const seen = { text: word, left, top: 0, right, bottom: 14, isAddress: isAddress(word) };
    left = seen.right + 10;
    return seen;
  });
}

/** The words of `read` that are the title. */
function titleIn(read: string, title: string): string | null {
  const words = row(read);
  const span = titleSpan(words, pageTitle(title, isAddress));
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
    /** A second monitor on the right. */
    twoMonitors?: boolean;
    /** The browser, by its class and by its name behind the title of the page. */
    browser?: readonly [string, string];
    fullScreen?: boolean;
    /** What is read elsewhere on the desktop. */
    beside?: string;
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
    const [app, name] = desk.browser ?? ["google-chrome", " - Google Chrome"];
    const y = desk.y ?? (gnome ? 32 : 0);
    const window: WindowDetail = {
      id: "1",
      pid: 5,
      app,
      title: `${title}${name}`,
      active: true,
      minimized: false,
      fullScreen: desk.fullScreen ?? false,
      dialog: false,
      ...{ x, y, width, height: 1080 - y },
    };
    const monitors = { width: desk.twoMonitors ? 3840 : 1920, height: 1080 };
    const layout: DesktopLayout =
      desk.layout ??
      (gnome
        ? {
            ...parseAtspiWindowsJson(
              JSON.stringify({
                windows: [{ ...window, x: 0, y: 0 }],
                ...(desk.twoMonitors ? {} : { onlyMonitor: monitors }),
              }),
            ),
            ...monitors,
          }
        : { windows: [{ ...window, order: 1 }], ...monitors, stackingOrderReliable: true });
    const above = gnome ? clock : desk.titleBar ? `${title}${name}@880,16` : "";
    const [words = [], closer = []] = reads.map((read) => [
      ...(above ? placed(above, 0, 0) : []),
      ...(desk.beside ? placed(desk.beside, 0, 0) : []),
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

  it.each(desks.filter(([, { titleBar, x }]) => !titleBar && !x))(
    "is read behind a button taken for a word, with the tabs at the side: %s",
    async (_, desk) => {
      const read = (address: string): [string, string] => [
        `=@25,24 EIEN@174,23 3@382,24 ${address}@403,24 x4@1669,25 :@1761,24 x@1895,24 Find@257,64 your@291,67 next@328,64 stay@362,66`,
        `Bm@174,23 «>@261,24 C@332,23 -@377,26 5@383,26 ${address}@403,25 Find@257,64 your@291,67 next@328,65 stay@362,66`,
      ];
      expect(await judged("Booking.com | Official site", read("booking.com"), desk)).toBe("read");
      expect(await judged("PayPal", read("paypal.com"), desk)).toBe("refused");
    },
  );

  // Chrome, whose own tab is the last of these; one reader loses the buttons before the address.
  const ownTabLast = (tab: string, title: string, address: string): [string, string] => [
    `@@53,20 ${tab}@77,20 x@258,20 @@291,20 ${title.slice(0, 22)}@315,20 x@496,20 +@530,20 <@21,65 →@55,65 C@89,65 ${address}@163,65 ☆@763,65 Search@17,103 Home@17,125`,
    `${tab}@77,20 X@258,20 &@291,20 ${title.slice(0, 22)}@315,20 +@530,20 ${address}@163,65 Search@17,103 Home@17,125`,
  ];
  const besideAnother: [string, Desk][] = [
    ["GNOME, on half the screen", { gnome: true, width: 960 }],
    ["GNOME, with two monitors", { gnome: true, twoMonitors: true }],
    [
      "GNOME, an editor on the second monitor",
      { gnome: true, twoMonitors: true, beside: "File Edit View@1964,17 bank.ts@2250,52" },
    ],
    ["GNOME, filling the screen", { gnome: true }],
    ["half of a desktop that tells places", { width: 960 }],
  ];

  it.each(besideAnother)(
    "counts though it is the title of its page as well: %s",
    async (_, desk) => {
      for (const [title, address] of [
        ["YouTube", "youtube.com"],
        ["Facebook", "facebook.com"],
        ["ChatGPT", "chatgpt.com"],
        ["NU.nl - Het laatste nieuws het eerst op NU.nl", "nu.nl"],
        ["Booking.com | Official site", "booking.com"],
      ] as const) {
        const said = await judged(title, ownTabLast("Gmail - Inbox (3)", title, address), desk);
        expect(said, address).toBe("read");
      }
      for (const [title, address] of [
        ["PayPal", "paypal.com"],
        ["Wise", "wise.com"],
        ["ing.nl - Inloggen", "ing.nl"],
      ] as const) {
        for (const tab of ["YouTube", "Booking.com", "github.com"]) {
          const said = await judged(title, ownTabLast(tab, title, address), desk);
          expect(said, `${tab} before ${address}`).toBe("refused");
        }
      }
    },
  );

  // GNOME Web: the address is on the first line, with the window's own button, and the tabs below.
  const aboveTabs = (address: string, title: string, other?: string): [string, string] => [
    `<@22,23 >@58,23 ${address}@440,23 =@893,23 x@938,23 ${other ? `${other}@211,63 x@455,63 ${title}@633,63 x@935,63 ` : ""}Home World Business@16,110`,
    `>@58,23 ${address}@440,23 x@938,23 ${other ? `${other}@211,63 ${title}@633,63 x@935,63 ` : ""}Home World Business@16,110`,
  ];

  it.each(besideAnother.slice(0, 2))("counts above the tabs: %s", async (_, desk) => {
    const web: Desk = { ...desk, browser: ["org.gnome.Epiphany", ""] };
    const title = "The New York Times - Breaking News";
    for (const other of [undefined, "wise.com", "Startseite - Chefkoch.de"]) {
      const site = aboveTabs("nytimes.com", title, other);
      expect(await judged(title, site, web), String(other)).toBe("read");
    }
    for (const other of [undefined, "github.com"]) {
      const bank = aboveTabs("paypal.com", "Overview", other);
      expect(await judged("Overview", bank, web), String(other)).toBe("refused");
    }
  });

  it("is not made out where only the tabs of a window of unknown place are on show", async () => {
    const tabsOnly = "@@53,20 github.com@77,20 x@258,20 @@291,20 Overview@315,20 x@496,20";
    const half: Desk = { gnome: true, width: 960 };
    expect(await judged("Overview", [tabsOnly, tabsOnly], half)).toBe("unsure");
  });

  it("is below the tabs under a title bar, wherever the window's own tab is", async () => {
    const below = (address: string): [string, string] => [
      `YouTube@79,13 x@211,13 invoice.pdf@654,13 localhost:3000@1010,13 Home@1611,13 x@1743,13 +@1777,13 <@21,54 C@89,54 ${address}@158,54 ☆@1723,54 Accounts@16,99`,
      `YouTube@79,13 invoice.pdf@654,13 localhost:3000@1010,13 Home@1611,13 ${address}@158,54 Accounts@16,99`,
    ];
    for (const bank of ["wise.com", "app.revolut.com/home"]) {
      expect(await judged("Home", below(bank), { titleBar: true }), bank).toBe("refused");
    }
    for (const site of ["nos.nl", "github.com/acme/app"]) {
      expect(await judged("Home", below(site), { titleBar: true }), site).toBe("read");
    }
  });

  describe("of a window told as full-screen", () => {
    const chromeTabs = (address: string): [string, string] => {
      const read = `Gmail@77,22 Overview@315,22 Agenda@553,22 ${address}@163,65 Accounts@16,105 Payments@88,105 Balance 4,210.55@16,133`;
      return [read, read];
    };
    const alone = (address: string): [string, string] => {
      const read = `${address}@900,26 Accounts@16,80 Balance 4,210.55@16,110`;
      return [read, read];
    };
    /** What Hyprland tells of a browser in one of its modes. */
    const hyprland = (mode: object): DesktopLayout => {
      const layout = parseHyprlandClientsJson(
        JSON.stringify([
          {
            ...{ address: "0x1", mapped: true, hidden: false, at: [0, 0], size: [1920, 1080] },
            ...{ workspace: { id: 1, name: "1" }, floating: false, pinned: false, pid: 5 },
            ...{ class: "google-chrome", title: "Overview - Google Chrome", focusHistoryID: 0 },
            ...mode,
          },
        ]),
        JSON.stringify([
          { id: 0, width: 1920, height: 1080, x: 0, y: 0, scale: 1, activeWorkspace: { id: 1 } },
        ]),
        "0x1",
      );
      if (!layout) throw new Error("not read");
      return layout;
    };
    const safari: Desk = { fullScreen: true, browser: ["Safari", ""] };

    it("holds back a bank whose toolbar stays on show", async () => {
      for (const mode of [
        { fullscreen: 1 },
        { fullscreen: 2 },
        { fullscreen: true, fullscreenMode: 1 },
      ]) {
        const said = await judged("Overview", chromeTabs("paypal.com"), { layout: hyprland(mode) });
        expect(said, JSON.stringify(mode)).toBe("refused");
      }
      expect(await judged("Accounts", alone("chase.com"), safari)).toBe("refused");
      expect(await judged("Accounts", chromeTabs("chase.com"), { fullScreen: true })).toBe(
        "refused",
      );
    });

    it("reads other sites there, and a page that only names a bank", async () => {
      expect(await judged("Overview", alone("github.com"), safari)).toBe("read");
      const page = (line: string): [string, string] => [
        `${line} Weather@16,97 More text@60,130`,
        `${line} Weather@16,97 More text@60,130`,
      ];
      for (const line of [
        "paypal.com@60,56 Donate with a card@160,56",
        "Read more on paypal.com today@60,26",
        "const host = wise.com@60,26",
      ]) {
        for (const desk of [
          safari,
          { fullScreen: true },
          { layout: hyprland({ fullscreen: 2 }) },
        ]) {
          expect(await judged("Overview", page(line), desk), line).toBe("read");
        }
      }
    });

    it("tells maximised and full-screen apart where Hyprland does", () => {
      const isMaximized = (mode: object): boolean | undefined =>
        hyprland(mode).windows[0]?.maximized;
      expect(isMaximized({ fullscreen: 1 })).toBe(true);
      expect(isMaximized({ fullscreen: true, fullscreenMode: 1 })).toBe(true);
      expect(isMaximized({ fullscreen: 2 })).toBeUndefined();
      expect(isMaximized({ fullscreen: true, fullscreenMode: 0 })).toBeUndefined();
      expect(isMaximized({ fullscreen: 0 })).toBeUndefined();
    });
  });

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

  it("is judged in time that grows with the number of words", () => {
    const box = { x: 0, y: 0, width: 1920, height: 210 };
    const places = [{ ...box, width: 960 }, box].map((there) => {
      const boxes = { strip: [there], address: [there] };
      return { ...boxes, x: 0, width: there.width, isKnown: false, margin: null };
    });
    const title = `${"Overview - ".repeat(12)}Google Chrome`;
    const kinds: [string, (i: number) => string][] = [
      ["tabs", (i) => ["Overview", "-", "x", `site${i}.org/a`, "C"][i % 5] ?? ""],
      ["one title", (i) => (i % 2 ? "-" : "Overview")],
      ["no address", (i) => ["Overview", "x", `word${i}`, "C"][i % 4] ?? ""],
    ];
    const growths = kinds.map(([label, textOf]) =>
      measureGrowth(
        label,
        (size) =>
          Array.from({ length: size }, (_, i): SeenWord => {
            const left = (i * 1900) / size;
            return { text: textOf(i), left, top: 60, right: left + 40, bottom: 74 };
          }),
        (words) => judgeToolbar([words, words], places, { title }, "window", () => false),
        { small: 2_000, large: 8_000 },
      ),
    );
    expect(superLinear(growths)).toEqual([]);
  });
});
