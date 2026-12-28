import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import { isBankPage } from "../src/core/bankingSites.ts";
import {
  addressFromControls,
  isBrowserWindow,
  isWebApp,
  mayLackToolbar,
} from "../src/core/browserAddress.ts";
import {
  actOnWindow,
  desktopLayout,
  hitTestFromLayout,
  listWindows,
  parseAtspiWindowsJson,
  parseHyprlandClientsJson,
  parseSwayTreeJson,
  type DesktopLayout,
  type DesktopRunner,
  type WindowDetail,
} from "../src/core/desktop.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import type { Control } from "../src/core/hands.ts";
import { parseWin32WindowsJson } from "../src/core/platform/windows.ts";
import type { CloseUp, SeenWord } from "../src/core/sight/types.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * What counts as being on a bank's page, which windows are known, and which one takes a click.
 * Each rule is held from both sides: what it must catch, and its everyday look-alikes.
 */

let dir = "";
let policy: ExclusionPolicy;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-sixth-screen-"));
  policy = new ExclusionPolicy({ home: dir, workspace: dir });
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const REFUSED = /privacy exclusion rules/i;
const PAYPAL = "www.paypal.com/myaccount/summary";

function win(o: Partial<WindowDetail> & { app: string }): WindowDetail {
  return {
    id: o.app,
    title: o.app,
    active: false,
    minimized: false,
    pid: 1,
    fullScreen: false,
    dialog: false,
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    ...o,
  };
}
const ordered = (...windows: WindowDetail[]): DesktopLayout => ({
  windows: windows.map((w, i) => ({ order: windows.length - i, ...w })),
  width: 1920,
  height: 1080,
  stackingOrderReliable: true,
});
const field = (name: string, value?: string, kind = "text"): Control => ({
  n: 1,
  kind,
  name,
  ...(value !== undefined ? { value } : {}),
});
/** A piece of read text, 10 units a letter wide, with its middle at `y`. */
const word = (text: string, x: number, y: number): SeenWord => ({
  text,
  left: x,
  top: y - 8,
  right: x + text.length * 10,
  bottom: y + 8,
});

/** Whether a spot is blacked out in a picture that starts at the desktop's corner. */
function isMasked(masks: unknown, x: number, y: number): boolean {
  return ((masks ?? []) as { x: number; y: number; width: number; height: number }[]).some(
    (r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height,
  );
}

interface LookOptions {
  controls?: (title: string) => { controls: Control[]; text: string[] } | null;
  /** How long a window's controls take, for every window or by title. */
  delayMs?: number | Readonly<Record<string, number>>;
  text?: string;
  words?: SeenWord[];
  /** What the reader made of the toolbar when it read that once more, letter by letter. */
  closeUpWords?: SeenWord[];
  /** Without the window reader every look is at the whole screen. */
  wholeScreen?: boolean;
  window?: string;
}

interface Looked {
  said: string;
  masks: unknown;
  read: string[];
  atOnce: number;
  pictures: number;
  /** The strips the reader was told to read letter by letter. */
  closeUps: readonly CloseUp[];
}

async function look(layout: DesktopLayout, o: LookOptions = {}): Promise<Looked> {
  const read: string[] = [];
  let reading = 0;
  let atOnce = 0;
  const pictures: unknown[] = [];
  const closeUps: CloseUp[] = [];
  const seen = {
    description: "",
    text: o.text ?? "ordinary text on the page",
    ...(o.words ? { words: o.words } : {}),
    ...(o.closeUpWords ? { closeUpWords: o.closeUpWords } : {}),
    marks: [],
    ocrMs: 1,
    engine: "tesseract",
  };
  const take = (options: { maskRects?: unknown; closeUps?: readonly CloseUp[] }) => {
    pictures.push(options.maskRects ?? null);
    closeUps.push(...(options.closeUps ?? []));
    return seen;
  };
  const sight = {
    lookAtScreen: async (_signal: unknown, options: object) => take(options),
    ...(o.wholeScreen ? {} : { lookAtWindowWithSom: async (options: object) => take(options) }),
  };
  const tools = createDesktopTools(toolHost(), {
    exclusionPolicy: policy,
    ownApps: ["astra-navi"],
    scriptDir: dir,
    sight: sight as never,
    adapter: {
      windowManager: { layout: async () => layout },
      accessibilityTree: {
        controls: async ({ title }: { title: string }) => {
          read.push(title);
          atOnce = Math.max(atOnce, (reading += 1));
          const wait = typeof o.delayMs === "object" ? (o.delayMs[title] ?? 0) : (o.delayMs ?? 0);
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait).unref());
          reading -= 1;
          return o.controls?.(title) ?? null;
        },
      },
    } as never,
  });
  const said = String(
    await tools["look_at_screen"]?.handler?.((o.window ? { window: o.window } : {}) as never),
  );
  return { said, masks: pictures[0] ?? null, read, atOnce, pictures: pictures.length, closeUps };
}

function toolHost(): ToolHost {
  return {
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
}

describe("which pages are a bank's", () => {
  it.each([
    "https://mijn.ing.nl/banking/overzicht",
    "www.rabobank.nl",
    "abnamro.nl/mijn",
    "sparkasse.de",
    "https://www.sparkasse-bochum.de/de/home.html",
    "kreissparkasse-verden.de",
    "stadtsparkasse-muenchen.de",
    "www.vrbank-example.de",
    "n26.com",
    "dkb.de",
    "commerzbank.de",
    "mabanque.bnpparibas/fr/connexion",
    "https://www.credit-agricole.fr/",
    "particuliers.sg.fr",
    "caixabank.es",
    "bbva.es",
    "unicredit.it",
    "intesasanpaolo.com",
    "nordea.fi",
    "danskebank.dk",
    "dnb.no",
    "seb.se",
    "handelsbanken.se",
    "swedbank.se",
    "starlingbank.com",
    "nationwide.co.uk",
    "lloydsbank.co.uk",
    "commbank.com.au",
    "westpac.com.au",
    "nab.com.au",
    "anz.com",
    "smbc.co.jp",
    "bk.mufg.jp",
    "direct.jp-bank.japanpost.jp",
    "rakuten-bank.co.jp",
    "kbstar.com",
    "shinhan.com",
    "dbs.com.sg",
    "ocbc.com",
    "uob.com.sg",
    "itau.com.br",
    "banco.bradesco",
    "nubank.com.br",
    "www2.bancobrasil.com.br",
    "icbc.com.cn",
    "ccb.com",
    "ibsbjstar.ccb.com.cn",
    "hdfcbank.com",
    "onlinesbi.sbi",
    "www2.hsbcnet.com",
    "hsbc.de",
    "fnc.asbbank.co.nz",
    "rbcroyalbank.com",
    "royalbank.com",
    "td.com",
    "tdcanadatrust.com",
    "barclaycard.co.uk",
    "privat24.ua",
    "www.sns.nl/mijnsns",
    "bancopostaimpresaonline.poste.it",
    "www.openbank.de",
    "meine.santanderconsumer.de",
    "www.tdbank.ca",
    "www.citibank.com.au",
    "www.hsbc.com.mo",
    "bank.pingan.com",
    "www.psd-nuernberg.de",
    "www.psd-rhein-ruhr.de",
    "ksk-koeln.de",
    "olui2.fs.ml.com",
    "netbank.sparnord.dk",
    "www.nordjyskebank.dk",
    "www.mysynchrony.com",
    "mijn.brandnewday.nl",
    "online.citihandlowy.pl",
    "www.brubank.com",
    "www.paragonbank.co.uk",
    "login.questrade.com",
    "www.troweprice.com",
    "www.fintro.be",
    "www.palatine.fr",
    "bank.example.com",
    "https://bank.md/login",
    "secret.bank.local",
    "accounts.first.bank",
  ])("%s is one", (address) => {
    expect(isBankPage(address)).toBe(true);
    expect(policy.isExcluded({ browserAt: address })).toBe(true);
  });

  it.each([
    // Files, which look like an address when nothing stands before them.
    "bank.ts",
    "bank.pdf",
    "bank.py",
    "banking.md",
    "bank-account.service.ts",
    "question-bank.xlsx",
    "piggy-bank.tsx",
    "Bank.cs",
    "bank.spec.py",
    "bank.tf",
    // Banks that hold no money.
    "https://food-bank.org/donate",
    "blood-bank.org",
    "databank.worldbank.org",
    "left-bank.fr",
    "south-bank.london",
    "west-bank.org",
    "phrase-bank.com",
    "bank-holidays.co.uk",
    // Names that only end or begin like a bank's.
    "https://www.psd-tutorials.de/forum",
    "psd-vorlagen.de",
    "programming.nl",
    "https://www.hosting.nl/plans",
    "mystd.com",
    "seb.se.example.org",
    // The letter post; its bank has addresses of its own.
    "https://www.poste.it/cerca",
    "https://embankment.example/map",
    "ing.dev",
    // The car insurer of British Columbia; the bank of these letters is at icbc.com.cn.
    "https://www.icbc.com/insurance",
    "vrbankrobbery.example.org",
    "https://developer.paypal.com/docs",
  ])("%s is not", (address) => {
    expect(isBankPage(address)).toBe(false);
    expect(policy.isExcluded({ browserAt: address })).toBe(false);
  });
});

describe("where a browser window is", () => {
  const firefox = win({ app: "firefox", title: "Page - Mozilla Firefox", active: true });

  it.each([
    "Address and search bar",
    "Address bar",
    "Search with Google or enter address",
    "Adress- und Suchleiste",
    "Mit Google suchen oder Adresse eingeben",
    "Barre d'adresse et de recherche",
    "Barra de direcciones y de búsqueda",
    "Barra de endereço e pesquisa",
    "Barra degli indirizzi e di ricerca",
    "Adres- en zoekbalk",
    "Адресная строка и строка поиска",
    "アドレス検索バー",
    "Google で検索、または URL を入力します",
    "地址和搜索栏",
    "使用 Google 搜索，或者输入网址",
    "주소창 및 검색창",
  ])("is told by the field named %s", (name) => {
    expect(addressFromControls([field(name, PAYPAL)], firefox)).toBe(PAYPAL);
  });

  it.each([
    ["Button link", "https://www.paypal.com/donate/?id=1"],
    ["Email address", "service@paypal.com"],
    ["Input line", "paypal.com"],
    ["Rename input", "bank.ts"],
    ["Enter request", "https://api-m.paypal.com/v1"],
    ["Message to general", "https://www.chase.com"],
    ["B4", "wise.com"],
    ["Name", "bank.csv"],
  ])("is not told by a field named %s", async (name, value) => {
    expect(addressFromControls([field(name, value)], firefox)).toBeNull();
    const { said } = await look(ordered(firefox), {
      controls: () => ({ controls: [field(name, value)], text: [] }),
    });
    expect(said).not.toMatch(REFUSED);
  });

  it("is told by a field at the top of the window whose name says nothing, not by one in the page", () => {
    const at = (y: number, value: string): Control => ({
      ...field("Zoek of typ", value),
      name: "???",
      rect: { x: 200, y, width: 900, height: 30 },
    });
    expect(addressFromControls([at(600, "wise.com"), at(50, PAYPAL)], firefox)).toBe(PAYPAL);
    expect(addressFromControls([at(600, "wise.com")], firefox)).toBeNull();
    expect(addressFromControls([at(50, PAYPAL)], win({ app: "Code" }))).toBeNull();
  });

  describe("takes the browser's own bar, not a field of the page with a like name", () => {
    const at = (y: number, name: string, value: string): Control => ({
      ...field(name, value),
      rect: { x: 200, y, width: 900, height: 30 },
    });
    const bar = (value: string): Control => at(50, "Address and search bar", value);

    // Chrome on Windows lists the page before its own toolbar.
    it.each([
      ["further down", 600],
      ["just below the toolbar", 118],
    ])("wherever it is listed: a field %s", (_where, y) => {
      for (const [there, inPage] of [
        ["blog.example.org/wp-admin", at(y, "Search or type URL", "https://www.paypal.com/donate")],
        [PAYPAL, at(y, "Search or type URL", "docs.example.org")],
        [PAYPAL, at(y, "Search by address or ZIP", "Berlin")],
        [PAYPAL, at(y, "Search address", "")],
      ] as const) {
        expect(addressFromControls([bar(there), inPage], firefox)).toBe(there);
        expect(addressFromControls([inPage, bar(there)], firefox)).toBe(there);
      }
    });

    it("also where controls are told from the window's own corner", () => {
      const away = win({ ...firefox, x: 700, y: 300, width: 1200, height: 700 });
      const inPage = at(500, "Search or type URL", "docs.example.org");
      expect(addressFromControls([inPage, bar(PAYPAL)], away)).toBe(PAYPAL);
    });

    it("and knows no address where neither place is told and the two differ", async () => {
      const inPage = field("Search or type URL", "docs.example.org");
      const own = field("Address and search bar", PAYPAL);
      expect(addressFromControls([inPage, own], firefox)).toBeNull();
      expect(addressFromControls([own, { ...inPage, value: PAYPAL }], firefox)).toBe(PAYPAL);
      // Its toolbar in the picture then tells.
      for (const [address, refused] of [
        [PAYPAL, true],
        ["docs.example.org/a", false],
      ] as const) {
        const { said } = await look(ordered(firefox), {
          controls: () => ({ controls: [inPage, own], text: [] }),
          words: [word(`< > C ${address}`, 20, 65)],
        });
        expect(REFUSED.test(said), address).toBe(refused);
      }
    });
  });

  describe("is told by its own bar wherever that stands", () => {
    const vivaldi = win({ app: "vivaldi-stable", title: "Summary - Vivaldi", active: true });
    const at = (y: number, value: string, name = "Address and search bar"): Control => ({
      ...field(name, value),
      rect: { x: 200, y, width: 600, height: 30 },
    });

    it.each([
      ["at the bottom", 1040],
      ["under tab previews", 200],
      ["under a title bar, a menu and tabs on a scaled screen", 223],
    ])("%s", async (_where, y) => {
      for (const [address, refused] of [
        [PAYPAL, true],
        ["news.example.org/today", false],
      ] as const) {
        const controls = () => ({ controls: [at(y, address)], text: [] });
        for (const wholeScreen of [false, true]) {
          const { said, pictures } = await look(ordered(vivaldi), { controls, wholeScreen });
          expect(REFUSED.test(said), address).toBe(refused);
          expect(pictures).toBe(refused ? 0 : 1);
        }
        const editor = win({ app: "Code", title: "notes.md", active: true, width: 960 });
        const beside = { ...vivaldi, active: false, x: 960, width: 960 };
        const { masks } = await look(ordered(editor, beside), {
          wholeScreen: true,
          controls: (title) => ({
            controls: title.endsWith("Vivaldi")
              ? [{ ...at(y, address), rect: { x: 1000, y, width: 600, height: 30 } }]
              : [],
            text: [],
          }),
        });
        expect(isMasked(masks, 1200, 500), address).toBe(refused);
      }
    });

    it("not by a field of the page with a like name", () => {
      const inPage = (y: number, value: string): Control => at(y, value, "Search or type URL");
      for (const [bar, page] of [
        [at(1040, PAYPAL), inPage(500, "docs.example.org/a")],
        [at(200, PAYPAL), inPage(600, "docs.example.org/a")],
        [at(1040, "docs.example.org/a"), inPage(500, PAYPAL)],
        [at(200, "docs.example.org/a"), inPage(600, PAYPAL)],
      ] as const) {
        for (const list of [
          [bar, page],
          [page, bar],
        ]) {
          expect(addressFromControls(list, vivaldi)).toBe(bar.value);
        }
      }
      // One that does not say where it stands may be the browser's own: the two have to agree.
      const placeless = field("Address and search bar", PAYPAL);
      expect(addressFromControls([placeless, at(600, "docs.example.org")], vivaldi)).toBeNull();
      expect(addressFromControls([placeless, at(600, PAYPAL)], vivaldi)).toBe(PAYPAL);
    });
  });

  it("is not told by a field of a program that is no browser: tools for testing and design", async () => {
    for (const [app, name] of [
      ["Insomnia", "Request URL field"],
      ["Postman", "Enter URL or paste text"],
      ["Figma", "Search or type URL"],
    ] as const) {
      const tool = win({ app, title: "Payments", active: true });
      const controls = [field(name, "https://api-m.paypal.com/v1")];
      expect(addressFromControls(controls, tool), app).toBeNull();
      const { said } = await look(ordered(tool), { controls: () => ({ controls, text: [] }) });
      expect(said, app).not.toMatch(REFUSED);
    }
  });

  it("sees through reader and source views, and reads typed words as no address", () => {
    const of = (value: string): string | null =>
      addressFromControls([field("Search or enter address", value)], firefox);
    expect(of("about:reader?url=https%3A%2F%2Fwww.paypal.com%2Fhome")).toBe(
      "https://www.paypal.com/home",
    );
    expect(of("view-source:https://bank.example.com/")).toBe("https://bank.example.com/");
    expect(of("how to close a paypal.com account")).toBeNull();
    expect(of("")).toBeNull();
  });

  it("knows browsers by name, and not every program with such letters in it", () => {
    const names = ["google-chrome", "org.mozilla.firefox", "Arc", "zen", "org.gnome.Epiphany"];
    for (const app of [...names, "Opera", "msedge", "brave-browser", "Mullvad Browser"]) {
      expect(isBrowserWindow({ app, title: "x" }), app).toBe(true);
    }
    const others = ["Code", "org.kde.plasmasearch", "Marchive", "Operator", "sqlitebrowser"];
    for (const app of [...others, "DB Browser for SQLite", "File Browser", "Terminal"]) {
      expect(isBrowserWindow({ app, title: "x" }), app).toBe(false);
    }
  });

  it.each([
    ["a file list", ["Code", "bank.ts", "index.ts"]],
    ["search results", ["PayPal", "https://www.paypal.com", "Create a payment button"]],
    ["a list of sites", ["paypal.com", "wikipedia.org"]],
    ["a shared file", ["question-bank.xlsx"]],
  ])("does not follow from the text of a page: %s", async (_what, text) => {
    const { said, pictures } = await look(ordered(firefox), {
      controls: () => ({
        controls: [field("Search with Google or enter address", "example.org/page")],
        text,
      }),
      text: text.join("\n"),
    });
    expect(said).not.toMatch(REFUSED);
    expect(pictures).toBe(1);
  });

  it("still follows from the address field", async () => {
    const { said, pictures } = await look(ordered(firefox), {
      controls: () => ({
        controls: [field("Search with Google or enter address", "mijn.ing.nl/overzicht")],
        text: ["Welkom"],
      }),
    });
    expect(said).toMatch(REFUSED);
    expect(pictures).toBe(0);
  });
});

describe("a toolbar read from the picture, when the browser's controls cannot be read", () => {
  const chrome = win({ app: "google-chrome", title: "Summary - Google Chrome", active: true });
  // As the reader gives a real Chrome toolbar: icons and buttons share the address's row.
  const toolbar = (address: string, x = 0): SeenWord[] => [
    word("@ Summary", x + 49, 20),
    word(`¢ > C 25 ${address} Pd`, x + 18, 65),
    word("Balance $4,210.55", x + 10, 185),
  ];

  it.each([PAYPAL, "bank.example.com/accounts/summary", "paypal.com", "https://n26.com/"])(
    "refuses the page at %s",
    async (address) => {
      for (const wholeScreen of [false, true]) {
        const { said } = await look(ordered(chrome), { words: toolbar(address), wholeScreen });
        expect(said, String(wholeScreen)).toMatch(REFUSED);
        expect(said).not.toContain("4,210.55");
      }
    },
  );

  describe("told row by row, with positions or without", () => {
    const looked = async (rows: readonly string[]): Promise<string[]> => {
      const read = [...rows, "Balance $4,210.55", "more text"];
      const words = read.map((row, i) => word(row, 20, i < rows.length ? 14 + i * 34 : 300 + i * 40));
      const asLines = await look(ordered(chrome), { text: read.join("\n") });
      return [(await look(ordered(chrome), { words })).said, asLines.said];
    };
    it.each([
      ["a tab named like a path", ["ING x node.js/express guide x +", "< > C 25 mijn.ing.nl Pd"]],
      ["a tab named like a page", ["ING x github.com/acme/app x +", "< > C 25 mijn.ing.nl Pd"]],
      ["a harmless tab above it", ["example.org x +", "< > C 25 mijn.ing.nl Pd", "News Mail"]],
      ["the mark of an unsafe page", ["x +", "Not secure|bank.example.com/accounts"]],
      ["a gap in the address", ["x +", "C paypal. com/myaccount/summary"]],
      ["vertical tabs", ["< C paypal.com/myaccount/summary", "Bookmarks News"]],
      ["a menu", ["File Edit View History Tools Help", "Summary x +", `< > C ${PAYPAL}`]],
      [
        "a title bar and a menu",
        ["Summary - Mozilla Firefox", "File Edit View Help", "Summary x +", `< > C ${PAYPAL}`],
      ],
      [
        "a title bar, a menu and a warning",
        ["Accounts", "File Edit View Help", "Accounts x +", "Not secure bank.example.com/accounts"],
      ],
    ])("refuses a bank's address beside %s", async (_what, rows) => {
      for (const said of await looked(rows)) expect(said).toMatch(REFUSED);
    });
    it.each([
      ["tab", ["paypal.com x News x +", "C news.example.org", "News Mail"]],
      ["bookmark", ["News x +", "C news.example.org", "Mail chase.com Weather"]],
      ["search", ["paypal.com - Google Search x +", "C google.com/search?q=paypal.com", "News"]],
      ["file in a tab", ["bank.ts x +", "C localhost:3000/bank", "News Mail"]],
      ["fourth row", ["News x +", "C news.example.org/today", "News Mail", "C paypal.com"]],
      ["heading, on a page without an address", ["News", "Today", "Shops", "Where paypal.com works"]],
      ["link at the top of a page", ["raw x +", "< > C raw.example.org/a", "https://paypal.com/x"]],
    ])("reads a harmless page with a bank's name in a %s", async (_what, rows) => {
      for (const said of await looked(rows)) expect(said).not.toMatch(REFUSED);
    });

    // Buttons with words, and the browser's own warning, stand in the row of the address.
    const buttons = ["", "Work", "Finish update", "Relaunch to update", "Sign in", "Paused"];
    it.each(buttons)('tells the address with the button "%s" beside it', async (button) => {
      const bar = (address: string, before = "") => `< > C ${before}${address} * ${button} :`;
      const harmless = [
        ["wise.com fees - Search x +", bar("google.com/search?q=wise.com+fees"), "wise.com fees x"],
        ["app x +", bar("github.com/acme/app"), "paypal.com Netflix Docs"],
        ["app x +", bar("github.com/acme/app"), "* paypal.com Netflix Docs"],
        ["Fees x +", bar("blog.example.org/fees"), "Compare wise.com fees"],
        ["Fees x +", bar("blog.example.org/fees", "Not secure "), "Compare wise.com fees"],
        ["app x +", `github.com/acme/app ${button}`, "paypal.com Netflix Docs"],
      ];
      for (const rows of harmless) {
        for (const said of await looked(rows)) expect(said, rows.join(" | ")).not.toMatch(REFUSED);
      }
      const bank = [
        ["app x +", bar("mijn.ing.nl"), "* github.com"],
        ["app x +", `C mijn.ing.nl * ${button}`, "* github.com Docs"],
        ["app x +", `mijn.ing.nl/accounts ${button}`, "* github.com"],
        ["app x +", bar("mijn.ing.nl", "Not secure "), "* github.com"],
        ["github.com x Docs x +", bar("mijn.ing.nl"), "News Mail"],
        ["News", "github.com x Docs x +", bar(PAYPAL)],
      ];
      for (const rows of bank) {
        for (const said of await looked(rows)) expect(said, rows.join(" | ")).toMatch(REFUSED);
      }
    });
  });

  describe("where there may be no toolbar", () => {
    const slide = win({ ...chrome, title: "Slides - Google Chrome", fullScreen: true });
    const whatsApp = "chrome-hnpfjngllnobngcgfapefoaidbinmjnm-Default";
    const appWindows = [
      win({ ...chrome, title: "WhatsApp", app: whatsApp }),
      win({ ...chrome, title: "WhatsApp", app: "chrome" }),
      win({ ...chrome, title: "Outlook", app: "msedge" }),
    ];
    const rows = (...text: string[]): SeenWord[] => text.map((row, i) => word(row, 60, 20 + i * 45));

    it("reads the text of a page in full screen, or of one opened as an app", async () => {
      const button = { controls: [field("Next slide", undefined, "button")], text: [] };
      for (const [windows, words] of [
        [[slide], rows("Getting paid online", "Sign up at paypal.com to get paid", "1. Click")],
        [[slide], rows("Getting paid online", "Sign up at paypal.com/business today", "1. Click")],
        [appWindows, rows("WhatsApp", "Jo online", "pay me here https://paypal.com/paypalme/jo thanks")],
        [appWindows, rows("Outlook", "Search", "Your wise.com card is on its way")],
      ] as const) {
        for (const window of windows) {
          for (const controls of [() => null, () => button]) {
            for (const wholeScreen of [false, true]) {
              const { said, pictures } = await look(ordered(window), { words, controls, wholeScreen });
              expect(said, window.title).not.toMatch(REFUSED);
              expect(pictures).toBe(1);
            }
          }
        }
      }
    });

    it("refuses when an address stands there by itself all the same", async () => {
      for (const window of [slide, ...appWindows]) {
        for (const row of [`< > C ${PAYPAL} * :`, `x ${PAYPAL}`, "C mijn.ing.nl"]) {
          const { said } = await look(ordered(window), { words: rows("Summary", row) });
          expect(said, `${window.title}: ${row}`).toMatch(REFUSED);
        }
      }
    });

    it("knows those windows, and no ordinary one", () => {
      for (const window of [slide, ...appWindows]) expect(mayLackToolbar(window)).toBe(true);
      for (const [app, title] of [
        ["google-chrome", "News - Google Chrome"],
        ["chrome", "News - Google Chrome - Work"],
        ["msedge", "News - Work - Microsoft\u200b Edge"],
        ["brave-browser", "News - Brave"],
        ["firefox", "News"],
        ["chrome", "a title cut short ".repeat(9)],
      ] as const) {
        expect(mayLackToolbar(win({ app, title })), title).toBe(false);
      }
      expect(isWebApp({ app: whatsApp })).toBe(true);
      expect(isWebApp({ app: "chromium-browser" })).toBe(false);
    });

    it("looks at an app whose top is covered: it has no address to check", async () => {
      const over = win({ app: "kitty", title: "shell", active: true, height: 300, width: 1500 });
      for (const [app, pictures] of [
        [whatsApp, 1],
        ["google-chrome", 0],
      ] as const) {
        const page = win({ app, title: "WhatsApp", active: false });
        const seen = await look(ordered(over, page), { window: "WhatsApp" });
        expect(seen.pictures, app).toBe(pictures);
      }
    });
  });

  // The round arrow and the marks beside it, as the reader gives them from a real Chrome.
  it.each(["C", "CG", "CC", "Cc", "CE", "(C", "C@", "og"])(
    "takes the reload button for no word when it is read as %s",
    async (icon) => {
      const bar = (address: string): SeenWord[] => [
        word("Summary", 73, 20),
        word("¢ >", 18, 64),
        word(icon, 88, 64),
        word("2%", 131, 64),
        word(address, 159, 64),
        word("Pd ® :", 1801, 64),
      ];
      const page = [
        word("Compare revolut.com and n26.com", 13, 105),
        word("https://www.paypal.com/donate", 13, 130),
        word("wise.com 12.00", 13, 155),
      ];
      for (const address of ["github.com/acme/app", "docs.google.com/spreadsheets/d/1/edit?gid=0#gid=0"]) {
        const { said } = await look(ordered(chrome), { words: [...bar(address), ...page] });
        expect(said, address).toMatch(/^What is on the screen/);
      }
      const bank = await look(ordered(chrome), { words: [...bar("mijn.ing.nl/banking"), ...page] });
      expect(bank.said).toMatch(REFUSED);
    },
  );

  it("reads a page of this computer or of the browser itself that names banks", async () => {
    const page = [word("Compare revolut.com and n26.com", 13, 105), word("paypal.com", 13, 130)];
    for (const address of [
      "localhost:3000/accounts",
      "192.168.1.20:8080/shop",
      "chrome://settings/payments",
      "file:///home/jo/bank.html",
    ]) {
      const words = [word("(A &", 85, 64), word(address, 159, 64), ...page];
      const { said } = await look(ordered(chrome), { words });
      expect(said, address).toMatch(/^What is on the screen/);
    }
    const reader = [word("C &", 85, 64), word("about:reader?url=https%3A%2F%2Fpaypal.com%2Fa", 159, 64)];
    expect((await look(ordered(chrome), { words: reader })).said).toMatch(REFUSED);
  });

  it("takes what stands in the address bar for a site, though a tab of that name is a file", async () => {
    const rows = (tab: string, address: string): SeenWord[] => [
      word(tab, 73, 20),
      word("¢ > C", 18, 64),
      word(address, 159, 64),
    ];
    const bank = { controls: [field("Address and search bar", "bank.md")], text: [] };
    expect((await look(ordered(chrome), { controls: () => bank })).said).toMatch(REFUSED);
    expect((await look(ordered(chrome), { words: rows("Home", "bank.md") })).said).toMatch(REFUSED);
    const file = await look(ordered(chrome), { words: rows("bank.md", "github.com/acme/app") });
    expect(file.said).toMatch(/^What is on the screen/);
    // A long address may be read in pieces, and the last of them name a file.
    const inPieces = [...rows("Home", "docs.example.org/"), word("read", 350, 64), word("~bank.ts", 700, 64)];
    expect((await look(ordered(chrome), { words: inPieces })).said).toMatch(/^What is on the screen/);
  });

  it("knows the bar whose dots were not seen, and takes no line of the page for it", async () => {
    const rows = (address: string): SeenWord[] => [
      word("Overview", 37, 13),
      word("<>", 17, 55),
      word("CG", 85, 55),
      word("8", 132, 55),
      word(address, 157, 56),
      word("Compare", 61, 113),
      word("paypal.com", 158, 113),
      word("and", 281, 113),
      word("wise.com", 324, 113),
    ];
    const news = await look(ordered(chrome), { words: rows("newsexampleorg") });
    expect(news.said).toMatch(/^What is on the screen/);
    const bank = await look(ordered(chrome), { words: rows("wwwingnl/particulier") });
    expect(bank.said).toMatch(/could not be read for certain/);
    // The bar that tells nothing but a warning is still one.
    const warned = rows("").filter((seen) => seen.top < 50);
    const warning = [...warned, word("Dangerous", 157, 56), word("paypal.com", 250, 56)];
    expect((await look(ordered(chrome), { words: warning })).said).toMatch(REFUSED);
  });

  describe("read once more, letter by letter", () => {
    const bar = (address: string): SeenWord[] => [
      word("Summary", 73, 20),
      word("¢ > C", 18, 64),
      word(address, 159, 64),
      word("Balance 4,210.55", 13, 105),
    ];
    const UNSURE = /could not be read for certain, so what the picture shows is not told/;

    it("is asked for when the controls do not tell the address, and only there", async () => {
      const at = (value: string) => () => ({
        controls: [field("Address and search bar", value)],
        text: [],
      });
      const editor = win({ app: "Code", title: "notes.md", active: true, width: 960 });
      const beside = win({ ...chrome, active: false, x: 960, width: 960, dpiScale: 1.5 });
      const words = [word("< > C example.org/weather", 980, 65)];
      const strip = { x: 960, y: 0, width: 960, height: 210, dpiScale: 1.5 };
      for (const wholeScreen of [false, true]) {
        const own = await look(ordered(chrome), { words, wholeScreen });
        expect(own.closeUps).toEqual([{ x: 0, y: 0, width: 1280, height: 140, dpiScale: 1 }]);
        const told = await look(ordered(chrome), { wholeScreen, controls: at("example.org/a") });
        expect([told.pictures, told.closeUps]).toEqual([1, []]);
        const alone = await look(ordered(editor), { wholeScreen });
        expect([alone.pictures, alone.closeUps]).toEqual([1, []]);
      }
      const both = await look(ordered(editor, beside), { words, wholeScreen: true });
      expect(both.closeUps).toEqual([strip]);
      // GNOME does not tell places: most windows are at the top of the screen.
      const gnome = parseAtspiWindowsJson(JSON.stringify({ windows: [win({ ...chrome, y: 300 })] }));
      expect((await look(gnome, { words })).closeUps.map(({ y }) => y)).toEqual([300, 0]);
    });

    it("counts before the first reading, which gets more letters wrong", async () => {
      const harmless = await look(ordered(chrome), {
        words: bar("ups.con/track"),
        closeUpWords: bar("ups.com/track"),
      });
      expect(harmless.said).toMatch(/^What is on the screen/);
      const bank = await look(ordered(chrome), {
        words: bar("mijning.ni/banking"),
        closeUpWords: bar("mijn.ing.nl/banking"),
      });
      expect(bank.said).toMatch(REFUSED);
      // A bank's name is not read by chance: either reading of it is enough.
      const slash = await look(ordered(chrome), {
        words: bar("online.nordea.fi/accounts"),
        closeUpWords: bar("online.nordea.example"),
      });
      expect(slash.said).toMatch(REFUSED);
    });

    it("goes by the reading that has the first letter, when the other one lost it", async () => {
      const read = async (words: string, closeUpWords: string): Promise<string> => {
        const o = { words: bar(words), closeUpWords: bar(closeUpWords) };
        return (await look(ordered(chrome), o)).said;
      };
      for (const [whole, cut] of [
        ["bing.com/maps", "ing.com/maps"],
        ["ring.com/products/doorbell", "ing.com/products/doorbell"],
      ] as const) {
        expect(await read(cut, whole), whole).toMatch(/^What is on the screen/);
        expect(await read(whole, cut), whole).toMatch(/^What is on the screen/);
        expect(await read(cut, cut), cut).toMatch(REFUSED);
      }
      // A letter that is an icon: the bank's own page.
      expect(await read("cing.com/login", "ing.com/login")).toMatch(REFUSED);
      expect(await read("ing.com/login", "2ing.com/login")).toMatch(REFUSED);
    });

    it("takes the title of a tab for no address, though one reading did not see that it is one", async () => {
      const page = word("Balance 4,210.55", 13, 105);
      const tab = [word("rabobank.nl", 73, 20)];
      const closeButton = [word("x", 253, 20), word("+", 288, 20)];
      const seen = { closeUpWords: [...tab, ...closeButton, word("nu.nl", 159, 64), page] };
      const { said } = await look(ordered(chrome), { ...seen, words: [...tab, word("unl", 159, 64), page] });
      expect(said).toMatch(/^What is on the screen/);
      // An address and a tab of the same name: the page is there.
      const both = { closeUpWords: [...tab, ...closeButton, word("rabobank.nl/a", 159, 64), page] };
      expect((await look(ordered(chrome), { ...both, words: [...tab, page] })).said).toMatch(REFUSED);
      // Two readings of one address that differ in its first letter do not cancel each other.
      const archived = await look(ordered(chrome), {
        words: [word("paypal.com/home", 73, 20), ...closeButton, ...bar("veb.archive.org/web/2020").slice(2)],
        closeUpWords: [word("paypal.com/home", 73, 20), ...bar("web.archive.org/web/2020").slice(1)],
      });
      expect(archived.said).toMatch(/^What is on the screen/);
    });

    describe("with a tab that shows an address for its title", () => {
      const balance = word("Balance 4,210.55", 9, 124);
      /** The window's `title`, and what each reader made of the picture, as "text@left,middle". */
      const judged = async (
        title: string,
        words: string,
        closeUpWords: string,
      ): Promise<string> => {
        const placed = (read: string): SeenWord[] => [
          ...read.split(/ (?=\S+@)/).map((piece) => {
            const [, text = "", x, y] = /^(.*)@(\d+),(\d+)$/.exec(piece) ?? [];
            const seen = word(text, Number(x), Number(y));
            return { ...seen, right: seen.left + text.length * 7.3 };
          }),
          balance,
        ];
        const window = win({ ...chrome, title: `${title} - Google Chrome` });
        const { said } = await look(ordered(window), {
          words: placed(words),
          closeUpWords: placed(closeUpWords),
        });
        if (/^What is on the screen/.test(said)) return "read";
        return REFUSED.test(said) ? "refused" : UNSURE.test(said) ? "unsure" : said;
      };

      // As both readers gave them for real Chrome windows, where they lost the buttons of the tabs.
      it.each([
        [
          "Overview",
          "Overview@46,22 bing.com/seconc@277,23 Cing.com@49,65",
          "Overview@69,21 5@289,21 bing.com/second@307,21 8@255,21 c@89,64 ing.com@153,65",
        ],
        [
          "Overview",
          "@@49,20 Overview@73,22 @@287,20 bing.com/second@311,22 +@526,22 ing.com/personal@158,65",
          "&@@49,20 Overview@73,22 @@287,20 bing.com/second@311,22 ing.com/personal@158,65",
        ],
        [
          "king.com",
          "king.con@47,22 Cing.con@62,65",
          "5@51,21 king.com@67,20 c@89,64 ing.com@153,65",
        ],
        [
          "rally.com",
          "@@49,21 rally.com@73,22 ally.com@159,65",
          "&@50,21 rally.com@73,22 +@288,23 ally.com@159,65",
        ],
        ["ing.com", "ing.com@73,22 ing.com@159,65", "ing.com@73,22 x@253,22 ing.com@159,65"],
        // The bank's page is called by its own address, or by one that starts it.
        [
          "ing.nl - Sparen",
          "ing.nl@73,22 - Sparen@120,22 mijn.ing.nl/login@159,65",
          "mijn.ing.nl/login@159,65",
        ],
        [
          "ing.nl/inloggen",
          "ing.nl/inloggen@73,22 ing.nl/inloggen@159,65",
          "ing.nl/inloggen@159,65",
        ],
        // A button of the browser further along the bar is no part of the title.
        ["ing.nl - Relaunch", "ing.nl@159,65 Relaunch@900,65", "ing.nl@159,65 Relaunch@900,65"],
      ])("refuses the bank of a window called %s", async (title, words, closeUpWords) => {
        expect(await judged(title, words, closeUpWords)).toBe("refused");
      });

      it.each([
        [
          "dkb.de - Google Search",
          "dkb.de - Google Search@47,24 C google.com/search?q=dkb.de@43,66",
          "dkb.de - Google Search@68,20 8@255,24 c@89,64 google.com/search?q=dkb.de@154,63",
        ],
        [
          "wise.com - Google Search",
          "@@@49,20 wise.com@73,21 -@135,20 Google@145,21 Search@193,20 +@288,20 google.com/search?q=wise.com@158,65",
          "&@49,20 wise.com@73,20 -@135,20 Google@145,21 Search@193,20 google.com/search?q=wise.com@158,65",
        ],
        [
          "td.com at DuckDuckGo",
          "td.com at DuckDuckGo@72,22 +@288,22 duckduckgo.com/?g=td.com@158,65",
          "td.com at DuckDuckGo@72,22 duckduckgo.com/?q=td.com@158,65",
        ],
        [
          "ing.nl inloggen - Search",
          "@@@49,20 ing.nl@73,21 inloggen@110,21 -@166,20 Search@176,20 +@288,20 bing.com/search?q=ing.nl+inloggen@159,65",
          "@@@49,20 ing.nlinloggen@73,21 -@166,20 Search@176,20 bing.com/search?q=ing.nl+inloggen@159,65",
        ],
        // One reader has the start of the title only, or a path in pieces.
        [
          "revolut.com - Search",
          "5re@51,23 lut.c@99,23 - Search@147,23 Cbing.com/search?q=revolut.con@49,65",
          "5@51,21 revolut.com - Search@68,20 c@89,64 bing.com/search?q=revolut.com@155,63",
        ],
        [
          "rabobank.nl at DuckDuckGo",
          "rabobank.nl at DuckDuck@73,22 duckduckgo.com/?@158,65 =rabobank.nl@294,65",
          "rabobank.nl at DuckDuck@73,22 duckduckgo.com/?q=rabobank.nl@158,65",
        ],
        // Another tab shows the address of a bank for its title.
        [
          "Issues",
          "Issue@47,22 < ing.com/seconc@257,24 >e@55,66 github.com/acme/app@126,65",
          "5@51,21 Issues@68,20 5@289,21 ing.com/second@303,20 X@253,24 c@89,64 github.com/acme/app@154,63",
        ],
        [
          "News",
          "New@47,22 dkb.de/secono@279,23 →e@49,66 nos.n@127,65",
          "5@51,21 News@67,20 dkb.de/second@308,20 8@255,24 nos.nl@155,63",
        ],
        // A page that is called like a bank's address, with bookmarks of banks below the bar.
        [
          "n26.com",
          "n26.com@73,22 wikipedia.@194,65 9@274,68 ing.nl@191,102 Rabobank@263,102",
          "n26.com@73,22 wikipedia.org@194,65 paypal.com@81,102 ing.nl@191,102 Rabobank@263,102",
        ],
      ])("reads the ordinary page of a window called %s", async (title, words, closeUpWords) => {
        expect(await judged(title, words, closeUpWords)).toBe("read");
      });

      it("takes the bar for no title, though it stands on the first line", async () => {
        // Tabs at the side, or below: the bar comes first, and a page or a tab may show an address.
        const bar = "< > C@18,22 ing.nl@159,22 github.com@159,65";
        for (const title of ["ing.nl", "ing.nl - Sparen", "github.com"]) {
          expect(await judged(title, bar, bar), title).toBe("refused");
        }
        // Tabs in a column beside it: their titles stand on the lines of the bar and of the page.
        for (const first of ["Overview", "ing.nl", "ing.nl - Sparen"]) {
          const beside = `${first}@44,22 < > C@258,22 ing.nl@399,22 Weather@44,65 github.com@399,65`;
          expect(await judged(first, beside, beside), first).toBe("refused");
        }
      });

      it("says that it is not certain when a letter of the bar is wrong, whatever the tab says", async () => {
        const words = "king.com@73,22 cch.com/login@159,65";
        expect(await judged("king.com", words, "king.com@73,22")).toBe("unsure");
        expect(await judged("king.com", words, words)).toBe("unsure");
      });
    });

    it("gives nothing out when an address may be a bank's, and does not call it one", async () => {
      for (const [address, bank] of [
        ["easyweb.tdcom/waw/idp", false],
        ["app.n26com/account", false],
        ["secure.bnz.conz/auth", false],
        ["126.cor/account", false],
        ["cch.com/login", false],
        ["bunq.con/home", false],
        ["wwwcommbank.com.au/netbank", false],
        ["online.nordea.fifaccounts", false],
        ["n26.com/account", true],
      ] as const) {
        for (const wholeScreen of [false, true]) {
          for (const o of [{ closeUpWords: bar(address) }, { words: bar(address) }]) {
            const { said } = await look(ordered(chrome), { words: bar("no address"), ...o, wholeScreen });
            expect(said, address).toMatch(bank ? REFUSED : UNSURE);
            expect(said, address).not.toContain("4,210.55");
            if (!bank) expect(said, address).not.toMatch(REFUSED);
          }
        }
        const asLines = await look(ordered(chrome), { text: `< > C ${address}\nBalance 4,210.55` });
        expect(asLines.said, address).toMatch(bank ? REFUSED : UNSURE);
      }
    });

    it("takes the page's own first lines for no toolbar, however alike they look", async () => {
      const page = [word("126.cor", 13, 105), word("https://cch.com/a", 13, 130)];
      for (const o of [{ words: [...bar("example.org/a"), ...page] }, { closeUpWords: [...bar("example.org/a"), ...page] }]) {
        const { said } = await look(ordered(chrome), { words: bar("example.org/a"), ...o });
        expect(said).toMatch(/^What is on the screen/);
      }
    });
  });

  it("reads a page that names banks below the toolbar, in its tabs or its bookmarks", async () => {
    const { said } = await look(ordered(chrome), {
      text: "a page",
      words: [
        word("paypal.com", 60, 20),
        word("¢ > C github.com/acme/app/pull/3/files *", 18, 65),
        word("wise.com", 20, 100),
        word("https://www.paypal.com/donate", 300, 400),
        word("bank.ts", 20, 430),
      ],
    });
    expect(said).not.toMatch(REFUSED);
  });

  it("looks for the address only where a browser window is", async () => {
    const editor = win({ app: "Code", title: "notes.md", active: true, width: 960 });
    const beside = win({ ...chrome, active: false, x: 960, width: 960 });
    const code = [word("https://www.paypal.com/donate", 20, 60), word("bank.ts", 20, 90)];
    const harmless = [...code, word("< > C example.org/weather", 980, 65)];
    const both = ordered(editor, beside);
    expect((await look(both, { words: harmless, wholeScreen: true })).said).not.toMatch(REFUSED);
    // The same row of the screen, but the address stands in the browser.
    const bank = [...code, ...toolbar(PAYPAL, 960)];
    expect((await look(both, { words: bank, wholeScreen: true })).said).toMatch(REFUSED);
  });

  it("does not take the editor's text for the toolbar of a browser window behind it", async () => {
    const editor = win({ app: "Code", title: "notes.md", active: true });
    const behind = win({ ...chrome, active: false, x: 100, y: 40, width: 800, height: 600 });
    const words = [word("https://www.paypal.com/donate", 120, 70)];
    const known = ordered(editor, behind);
    const unknown = { ...known, stackingOrderReliable: false };
    for (const layout of [known, unknown]) {
      expect((await look(layout, { words, wholeScreen: true })).said).not.toMatch(REFUSED);
    }
  });

  describe("behind or beside the window in use", () => {
    const editor = win({ app: "Code", title: "notes.md", active: true });
    const behind = win({ ...chrome, title: "News - Google Chrome", active: false, width: 1500 });
    const layout = ordered({ ...editor, mayBeSeeThrough: true }, behind);

    it.each([
      ["code", ["File Edit View", "api.ts x", "src > api.ts", "const API = 'https://paypal.com/v1';"]],
      ["a command", ["me@pc: ~", "$ curl https://api-m.paypal.com/v1/oauth2/token", "{}"]],
      ["a chat", ["Search acme", "# payments", "Ana: checkout is at https://paypal.com/checkout"]],
      ["a list", ["list.txt", "- renew paypal.com password", "- milk", "- wise.com"]],
      ["numbered lines", ["list.txt", "11 paypal.com", "12 wise.com"]],
      ["a harmless page", ["News x +", "< > C news.example.org/a * :", "* paypal.com Netflix"]],
    ])("does not take the text of the window in use for a toolbar: %s", async (_what, rows) => {
      const words = rows.map((row, i) => word(row, 20, 20 + i * 45));
      for (const wholeScreen of [false, true]) {
        const { said, pictures } = await look(layout, { words, wholeScreen });
        expect(said).not.toMatch(REFUSED);
        expect(pictures).toBe(1);
      }
    });
  });

  describe("on GNOME, which does not tell where its windows stand", () => {
    const gnome = (windows: readonly WindowDetail[], onlyMonitor?: object): DesktopLayout =>
      parseAtspiWindowsJson(JSON.stringify({ windows, onlyMonitor }));
    const editor = win({ app: "Code", title: "notes.md", active: true, width: 960 });
    const beside = win({ ...chrome, title: "News - Google Chrome", active: false, width: 960 });
    const words = [word("File Edit View", 20, 20), word("notes for today", 20, 200)];
    const text = "notes for today\nBalance 4,210.55";
    const at = (value: string) => (title: string) =>
      title === "notes.md"
        ? { controls: [field("Find", "a")], text: [] }
        : { controls: [field("Address and search bar", value)], text: [] };
    /** The three ways to look: at the window in use, at one by its name, at the whole screen. */
    const looks = (name: string): LookOptions[] => [{}, { window: name }, { wholeScreen: true }];

    it("shows nothing while a private window may be on show: a mask would miss it", async () => {
      // Side by side, and both told at 0,0: the box of the one is where the other stands.
      const vault = win({ app: "KeePassXC", title: "vault", width: 960 });
      for (const [other, controls, program] of [
        [beside, at("https://mijn.ing.nl/banking"), "google-chrome"],
        [vault, at(""), "KeePassXC"],
        [{ ...vault, x: 960, y: 200, height: 400 }, at(""), "KeePassXC"],
      ] as const) {
        const layout = gnome([editor, other]);
        for (const how of looks("notes.md")) {
          const { said, pictures } = await look(layout, { ...how, controls, words, text });
          expect(pictures, program).toBe(0);
          expect(said).toMatch(
            new RegExp(`could not be told whether .* ${program} can be seen here.*minimizes it`),
          );
        }
        const away = gnome([editor, { ...other, minimized: true }]);
        for (const how of looks("notes.md")) {
          expect((await look(away, { ...how, controls, words, text })).said).toContain("notes for today");
        }
      }
    });

    it("shows nothing while a browser that did not say where it is may be on show", async () => {
      const layout = gnome([editor, beside]);
      for (const how of looks("notes.md")) {
        const { said, pictures } = await look(layout, { ...how, words, text });
        expect(pictures).toBe(0);
        expect(said).toMatch(/window of google-chrome may be private: the address could not be checked/);
        expect(said).toMatch(/minimizes it/);

        // Once the address is known, or that window is minimized, all is told again.
        const told = await look(layout, { ...how, words, text, controls: at("example.org/a") });
        expect(told.said).toContain("notes for today");
        const away = gnome([editor, { ...beside, minimized: true }]);
        expect((await look(away, { ...how, words, text })).said).toContain("notes for today");
      }
      // Asked for by name, it may lie under the window in use.
      const named = await look(layout, { window: "News", words, text });
      expect(named.pictures).toBe(0);
      expect(named.said).toMatch(/could not be checked which site "News.*minimizes the others/);
    });

    it("does not mind a browser behind a maximised window, nor a page opened as an app", async () => {
      const small = { ...beside, height: 700 };
      const maximised = { ...editor, width: 1920, height: 1048 };
      const monitor = { width: 1920, height: 1080 };
      const app = win({ app: "chrome-abcdefgh-Default", title: "Tasks", active: false, width: 700 });
      for (const layout of [gnome([maximised, small], monitor), gnome([editor, app])]) {
        for (const how of looks("notes.md")) {
          const { said, pictures } = await look(layout, { ...how, words, text });
          expect([pictures, said]).toEqual([1, expect.stringContaining("notes for today")]);
        }
      }
      // It may be kept above all others, so of a private one that is not enough.
      const vault = win({ app: "KeePassXC", title: "vault", width: 700, height: 500 });
      for (const how of looks("notes.md")) {
        expect((await look(gnome([maximised, vault], monitor), { ...how, words, text })).pictures).toBe(0);
      }
    });

    it("takes no two windows of one size for one over the other, unless both are maximised", async () => {
      const monitor = { width: 1920, height: 1080 };
      const pair = (width: number, height: number, onlyMonitor = monitor): DesktopLayout =>
        gnome(
          [
            { ...editor, width, height },
            { ...beside, width, height },
          ],
          onlyMonitor,
        );
      const text = "notes for today";
      for (const [width, height] of [
        [1760, 1000],
        [1800, 1000],
        [1900, 960],
        [1700, 1048],
      ] as const) {
        for (const how of looks("notes.md")) {
          const { said, pictures } = await look(pair(width, height), { ...how, words, text });
          expect(pictures, `${width}x${height}`).toBe(0);
          expect(said).toMatch(/may be private: the address could not be checked/);
        }
      }
      // Under the panel alone, with a dock at the left, with one at the bottom, and a small monitor.
      for (const layout of [
        pair(1920, 1048),
        pair(1850, 1048),
        pair(1920, 970),
        pair(1296, 736, { width: 1366, height: 768 }),
      ]) {
        for (const how of looks("notes.md")) {
          expect((await look(layout, { ...how, words, text })).said).toContain(text);
        }
      }
    });

    it("looks at the only window there is while her own is in use", async () => {
      const hers = win({ app: "astra-navi", title: "Astra", active: true, width: 400, height: 600 });
      const page = [word("< > C news.example.org/a * :", 20, 65), word("notes for today", 20, 300)];
      const bank = [word("< > C mijn.ing.nl/banking * :", 20, 65), word("notes for today", 20, 300)];
      for (const how of looks("News")) {
        const alone = gnome([hers, beside]);
        expect((await look(alone, { ...how, words: page, text })).said).toContain("notes for today");
        expect((await look(alone, { ...how, words: bank, text })).said).toMatch(REFUSED);
        const two = gnome([hers, beside, { ...editor, active: false }]);
        expect((await look(two, { ...how, words: page, text })).pictures).toBe(0);
      }
    });

    it("reads the browser in use by the address in the picture, if it can be only that one's", async () => {
      const front = win({ ...chrome, title: "News - Google Chrome" });
      const other = win({ ...front, id: "2", title: "Mail - Google Chrome", active: false });
      const story = "the story of the day";
      const seen = {
        words: [word("< > C news.example.org/a * :", 20, 65), word(story, 20, 300)],
        text: story,
      };
      const controls = (title: string) =>
        title.startsWith("Mail") ? at("news.example.org/a")(title) : null;
      for (const how of looks("News")) {
        expect((await look(gnome([front]), { ...how, ...seen })).said).toContain(story);
        const both = await look(gnome([front, other]), { ...how, ...seen, controls });
        expect(both.said).toMatch(/could not be checked/);
        expect(both.said).not.toContain(story);
        const none = await look(gnome([front]), { ...how, words: [word(story, 20, 300)], text: story });
        expect(none.said).toMatch(/could not be read for certain/);
        expect(none.said).not.toContain(story);
      }
    });

    it("finds the address of the browser in use, though the reader joins its row with another's", async () => {
      const layout = gnome([{ ...editor, active: false }, { ...beside, active: true }]);
      for (const address of [
        "bank.example.com/accounts/summary",
        "C 2 bank.example.com/accounts/summary",
        "< > C mijn.ing.nl * Work",
        "< > C Not secure bank.example.com/accounts",
      ]) {
        const words = [
          word("File Edit Selection View Go", 11, 15),
          word("@ summary x +", 1009, 15),
          word("notes.md todo.txt", 11, 58),
          word(address, 1040, 58),
        ];
        for (const how of looks("News")) {
          expect((await look(layout, { ...how, words })).said, address).toMatch(REFUSED);
        }
      }
    });
  });

  it("leaves out a browser window whose toolbar is covered, and says so", async () => {
    const lower = win({ ...chrome, active: false, x: 0, y: 0, width: 1920, height: 1080 });
    const upper = win({ app: "Code", title: "notes.md", active: true, height: 500 });
    const { said, masks } = await look(ordered(upper, lower), { wholeScreen: true });
    expect(masks).toEqual([{ x: 0, y: 500, width: 1920, height: 580 }]);
    expect(said).toMatch(/address could not be checked/);
    const told = await look(ordered(upper, lower), {
      wholeScreen: true,
      controls: () => ({ controls: [field("Address and search bar", "example.org/a")], text: [] }),
    });
    expect(told.masks).toBeNull();
    expect(told.said).not.toMatch(/address could not be checked/);
  });

  it("leaves out one whose address lies under another window, though its buttons do not", async () => {
    const bank = win({ ...chrome, active: false, x: 700, y: 100, width: 1100, height: 800 });
    const code = win({ app: "Code", title: "notes.md" });
    const terminal = (x: number, width: number) =>
      win({ app: "kitty", title: "shell", active: true, x, y: 60, width, height: 200 });
    // What stays readable of a toolbar without its address: no reason to refuse, nor to trust it.
    const words = [word("Pd * :", 1720, 165), word("Balance $4,210.55", 720, 500)];
    for (const wholeScreen of [false, true]) {
      const over = ordered(terminal(300, 900), bank, code);
      const { said, masks } = await look(over, { window: "Code", words, wholeScreen });
      expect(isMasked(masks, 720, 500), String(wholeScreen)).toBe(true);
      expect(isMasked(masks, 100, 500)).toBe(false);
      expect(said).toMatch(/address could not be checked/);

      // With only the buttons covered the address can be read: nothing to leave out.
      const beside = await look(ordered(terminal(1500, 400), bank, code), {
        window: "Code",
        words: [word("< > C example.org/weather", 720, 165)],
        wholeScreen,
      });
      expect(beside.masks).toBeNull();
      expect(beside.said).not.toMatch(/could not be checked|privacy/);
    }
  });

  it("leaves out one whose address another window may lie over, where the order is not known", async () => {
    const [bank, code] = [
      win({ ...chrome, id: "bank", active: false }),
      win({ app: "Code", title: "notes.md", active: true, y: 600, height: 480 }),
    ];
    const news = win({ ...chrome, id: "news", title: "News - Google Chrome", active: false, width: 1300 });
    const words = [word("< > C news.example.org/a * :", 20, 65), word("Balance $4,210.55", 1500, 400)];
    const unordered = (...windows: WindowDetail[]): DesktopLayout => ({
      ...ordered(...windows),
      stackingOrderReliable: false,
    });
    const controls = (title: string) =>
      title === news.title
        ? { controls: [field("Address and search bar", "news.example.org/a")], text: [] }
        : null;
    // The toolbar in the picture is that of the one on top, whichever that is.
    const { said, masks } = await look(unordered(code, news, bank), { words, controls, wholeScreen: true });
    expect(said).toMatch(/address could not be checked/);
    expect([isMasked(masks, 1500, 400), isMasked(masks, 1500, 800)]).toEqual([true, false]);
    // Told that the bank's is above, or with nothing over it, the picture shows where it is.
    for (const layout of [ordered(code, bank, news), unordered(code, bank)]) {
      const told = await look(layout, { words, controls, wholeScreen: true });
      expect(told.masks).toBeNull();
      expect(told.said).toMatch(/^What is on the screen/);
    }
  });

  it("does not read the window asked for when something lies over its address", async () => {
    const page = win({ ...chrome, active: false });
    const top = (y: number) =>
      win({ app: "kitty", title: "shell", active: true, y, height: 300, width: 1500 });
    const covered = await look(ordered(top(0), page), { window: "chrome" });
    expect(covered.pictures).toBe(0);
    expect(covered.said).toMatch(/^Something lies over the address bar of "Summary - Google Chrome"/);
    // Lower down it covers no address; and one that the controls tell needs no picture.
    const words = [word("< > C example.org/weather", 20, 65)];
    expect((await look(ordered(top(600), page), { window: "chrome", words })).pictures).toBe(1);
    const told = await look(ordered(top(0), page), {
      window: "chrome",
      controls: () => ({ controls: [field("Address and search bar", "example.org/a")], text: [] }),
    });
    expect(told.pictures).toBe(1);
  });

  it("does not take the address of a window dragged off the screen for shown", async () => {
    const page = (x: number, y = 100): WindowDetail => win({ ...chrome, x, y, width: 900, height: 700 });
    const words = [word("Balance $4,210.55", 200, 500)];
    for (const at of [page(-300), page(1700), page(200, -80)]) {
      const own = await look(ordered(at), { words });
      expect([own.pictures, own.said]).toEqual([0, expect.stringMatching(/partly off the screen/)]);
      const screen = await look(ordered(at), { words, wholeScreen: true });
      expect(isMasked(screen.masks, Math.max(at.x, 0) + 100, 500)).toBe(true);
      expect(screen.said).toMatch(/address could not be checked/);
    }
    // The border of a maximised window lies beyond the screen, and only the first buttons do here.
    for (const at of [win({ ...chrome, x: -8, y: -8, width: 1936, height: 1056 }), page(-50)]) {
      expect((await look(ordered(at), { words: [word("< > C example.org/a", 20, 140)] })).pictures).toBe(1);
    }
    // A monitor to the left is part of the desktop.
    const left = { ...ordered(page(-1500)), originX: -1920, width: 3840 };
    expect((await look(left, { words })).pictures).toBe(1);
  });

  it("leaves out one whose address is hidden by leaving out another", async () => {
    const editor = win({ app: "Code", title: "notes.md", active: true, x: -300, y: 100, width: 900, height: 700 });
    const bank = win({ ...chrome, active: false, id: "bank", x: 960, width: 960, mayBeSeeThrough: true });
    const under = win({ ...chrome, active: false, id: "under", height: 540 });
    const words = [word("Balance $4,210.55", 1000, 800)];
    const { masks } = await look(ordered(editor, bank, under), { words, wholeScreen: true });
    expect(isMasked(masks, 1100, 60)).toBe(true);
    expect(isMasked(masks, 1100, 800)).toBe(true);
  });

  it("does not read a window whose address her own masks black out", async () => {
    // Either of the two may be on top.
    const withVault = (y: number): DesktopLayout => ({
      windows: [chrome, win({ app: "KeePassXC", title: "vault", y, width: 900, height: 200 })],
      width: 1920,
      height: 1080,
      stackingOrderReliable: false,
    });
    const { said, pictures } = await look(withVault(0));
    expect(said).toMatch(/lies over the address bar/);
    expect(pictures).toBe(0);
    expect((await look(withVault(500))).masks).toEqual([{ x: 0, y: 500, width: 900, height: 200 }]);
  });

  it("uses the first lines when a reader gives no positions", async () => {
    const lines = (text: string) => look(ordered(chrome), { text });
    expect((await lines(`< > C ${PAYPAL} *\nBalance $900`)).said).toMatch(REFUSED);
    expect((await lines("(5) paypal.com\nBalance $900")).said).toMatch(REFUSED);
    const article = `Donations\nGo to paypal.com and press the button.\n${"text\n".repeat(5)}${PAYPAL}`;
    expect((await lines(article)).said).not.toMatch(REFUSED);
  });
});

describe("a look answered by a connected app's own tool", () => {
  const answer = async (text: string): Promise<string> => {
    const own = new ExclusionPolicy({ home: join(dir, "own"), workspace: dir });
    own.addRule({ urls: ["intranet.example.org"], reason: "mine" });
    const window = win({ app: "excel", title: "Suppliers.xlsx", active: true });
    const tools = createDesktopTools(toolHost(), {
      exclusionPolicy: own,
      ownApps: ["astra-navi"],
      scriptDir: dir,
      sight: {} as never,
      adapter: { windowManager: { layout: async () => ordered(window) } } as never,
      mcpBridge: {
        resolveTool: () => "mcp__sheets__read",
        execute: async () => ({ content: [{ type: "text", text }] }),
      } as never,
    });
    return String(await tools["look_at_screen"]?.handler?.({} as never));
  };

  it("is text that mentions sites: the short list and the user's own rules decide", async () => {
    for (const text of [
      "A2 Santander | santander.com | 12.00",
      "const api = 'https://api.santander.com/v1';",
      "src/bank.ts",
    ]) {
      expect(await answer(text)).toContain(text);
    }
    for (const text of [
      "A2 Wise | wise.com | 12.00",
      "Jan: the PayPal link is https://www.paypal.com/donate",
      "See https://intranet.example.org/pay",
    ]) {
      expect(await answer(text), text).toMatch(REFUSED);
    }
  });
});

describe("the title of a page", () => {
  const PRIVATE = /That window is private/;
  const titled = (title: string, o: Partial<WindowDetail> = {}): WindowDetail =>
    win({ app: "google-chrome", title: `${title} - Google Chrome`, active: true, ...o });
  const at = (value: string) => () => ({
    controls: [field("Address and search bar", value)],
    text: [],
  });

  it.each([
    ["How to open a bank account - YouTube", "youtube.com/watch?v=1"],
    ["Chase Bank - Wikipedia", "en.wikipedia.org/wiki/Chase_Bank"],
    ["Online banking security tips | Which?", "which.co.uk/tips"],
  ])("does not make it a bank's when the address is another: %s", async (title, address) => {
    for (const wholeScreen of [false, true]) {
      const known = await look(ordered(titled(title)), { controls: at(address), wholeScreen });
      expect(known.said).toMatch(/^What is on the screen/);
      const bank = await look(ordered(titled(title)), { controls: at(PAYPAL), wholeScreen });
      expect([bank.pictures, bank.said]).toEqual([0, expect.stringMatching(REFUSED)]);
      // Nothing but the title tells where the browser is.
      const unknown = await look(ordered(titled(title)), { wholeScreen });
      expect([unknown.pictures, unknown.said]).toEqual([0, expect.stringMatching(PRIVATE)]);
    }
  });

  it("counts while another address is only being typed: the page on show is still the old one", async () => {
    const typing = (value: string) => () => ({
      controls: [{ ...field("Address and search bar", value), focused: true }],
      text: [],
    });
    const editor = win({ app: "Code", title: "notes.md", active: true, width: 960 });
    for (const wholeScreen of [false, true]) {
      const bank = ordered(titled("Online banking"));
      const typed = await look(bank, { controls: typing("youtube.com"), wholeScreen });
      expect([typed.pictures, typed.said]).toEqual([0, expect.stringMatching(PRIVATE)]);
      expect((await look(bank, { controls: at("youtube.com"), wholeScreen })).pictures).toBe(1);
      // A page whose title names no bank is read as ever.
      const other = await look(ordered(titled("Weather")), { controls: typing("youtube.com"), wholeScreen });
      expect(other.said).toMatch(/^What is on the screen/);
    }
    const beside = titled("Online banking", { active: false, x: 960, width: 960 });
    const { masks } = await look(ordered(editor, beside), {
      controls: (title) => (title === beside.title ? typing("youtube.com")() : null),
      wholeScreen: true,
    });
    expect(masks).toEqual([{ x: 960, y: 0, width: 960, height: 1080 }]);
  });

  it("counts for the browser beside the window looked at only while its address is not known", async () => {
    const code = win({ app: "Code", title: "notes.md", active: true, width: 960 });
    const beside = titled("How to open a bank account", { active: false, x: 960, width: 960 });
    const layout = ordered(code, beside);
    const masked = [{ x: 960, y: 0, width: 960, height: 1080 }];
    const masks = async (address?: string): Promise<unknown> => {
      const controls = (title: string) =>
        address && title === beside.title ? at(address)() : null;
      const seen = await look(layout, { wholeScreen: true, controls });
      expect(seen.pictures).toBe(1);
      return seen.masks;
    };
    expect(await masks("youtube.com/watch?v=1")).toBeNull();
    expect(await masks()).toEqual(masked);
    expect(await masks(PAYPAL)).toEqual(masked);
  });

  it("keeps private windows and those with a password in them closed, whatever the address", async () => {
    for (const window of [
      win({ app: "firefox", title: "Banking tips - Private Browsing", active: true }),
      titled("Enter your password - bank account"),
      win({ app: "Banking", title: "bank account", active: true }),
    ]) {
      const { said, pictures } = await look(ordered(window), { controls: at("example.org/a") });
      expect([pictures, said], window.title).toEqual([0, expect.stringMatching(PRIVATE)]);
    }
  });
});

describe("other browser windows during a look", () => {
  const editor = win({ app: "Code", title: "notes.md", active: true });
  const chromes = (n: number, o: Partial<WindowDetail> = {}): WindowDetail[] =>
    Array.from({ length: n }, (_, i) =>
      win({ app: "google-chrome", id: `c${i}`, title: `Page ${i} - Google Chrome`, ...o }),
    );
  /** The controls of a browser on PayPal, for the window titled so; none for the others. */
  const controls = (title: string) => ({
    controls: title.startsWith("PayPal") ? [field("Address and search bar", PAYPAL)] : [],
    text: [],
  });

  it("reads those on show at the same time", async () => {
    const small = chromes(6).map((w, i) => ({ ...w, x: i * 300, width: 290, y: 0, height: 400 }));
    const { read, atOnce } = await look(ordered(...small, editor), {
      delayMs: 50,
      controls: () => ({ controls: [field("Address and search bar", "example.org/a")], text: [] }),
    });
    expect(read).toHaveLength(7);
    expect(atOnce).toBe(7);
  });

  it("does not wait for one that never answers", async () => {
    const beside = win({ app: "google-chrome", title: "Page - Google Chrome", x: 960, width: 960 });
    const half = { ...editor, width: 960 };
    const words = (address: string) => [word(`< > C ${address}`, 980, 65)];
    for (const [address, refused] of [
      ["example.org/weather", false],
      [PAYPAL, true],
    ] as const) {
      const at = performance.now();
      const { said, pictures } = await look(ordered(half, beside), {
        wholeScreen: true,
        delayMs: { "Page - Google Chrome": 60_000 },
        words: words(address),
      });
      expect(performance.now() - at).toBeLessThan(20_000);
      expect(pictures).toBe(1);
      // What it would not say, its toolbar in the picture does.
      expect(REFUSED.test(said)).toBe(refused);
    }
  }, testLimit(60_000));

  it("neither reads nor masks those behind a maximised editor: KWin, Windows, GNOME", async () => {
    const raw = [
      { id: "1", app: "Code", title: "notes.md", active: true },
      { id: "2", app: "chrome", title: "PayPal: Summary - Google Chrome", active: false },
      { id: "3", app: "KeePassXC", title: "vault", active: false },
    ].map((w) => ({
      ...w,
      minimized: false,
      pid: 9,
      fullScreen: false,
      dialog: false,
      x: 0,
      y: 0,
      width: 1920,
      height: 1040,
    }));
    const told = { width: 1920, height: 1080, windows: raw };
    const oneMonitor = { ...told, onlyMonitor: { width: 1920, height: 1080 } };
    const layouts = {
      kwin: { ...ordered(...raw), stackingOrderReliable: true },
      windows: parseWin32WindowsJson(JSON.stringify(told)),
      gnome: parseAtspiWindowsJson(JSON.stringify(oneMonitor)),
    };
    for (const [name, layout] of Object.entries(layouts)) {
      for (const wholeScreen of [false, true]) {
        const { said, masks, read } = await look(layout, { controls, wholeScreen });
        expect(read, name).toEqual(["notes.md"]);
        expect(masks, name).toBeNull();
        expect(said, name).not.toMatch(REFUSED);
      }
    }
  });

  it("does not look past those that may stand beside the editor where GNOME gives every window one place", async () => {
    // Wayland tells a program its size, not where it stands: halves of a screen are both at 0,0.
    const gnome = (code: object, other: object, onlyMonitor: object | null): DesktopLayout =>
      parseAtspiWindowsJson(
        JSON.stringify({
          onlyMonitor,
          windows: [
            win({ app: "Code", title: "notes.md", active: true, ...code }),
            win({ app: "KeePassXC", title: "vault", ...other }),
          ],
        }),
      );
    const small = { width: 1920, height: 1080 };
    const half = { width: 960 };
    const maybe = /could not be told whether .* KeePassXC .* minimizes it/;
    for (const [name, layout] of [
      ["halves of one screen", gnome(half, half, small)],
      ["larger than the editor", gnome(half, { width: 1200 }, small)],
      ["two monitors, or not known", gnome({}, {}, null)],
      ["windows that fill less than the screen", gnome({}, {}, { width: 2560, height: 1440 })],
    ] as const) {
      const { said, pictures } = await look(layout);
      expect(pictures, name).toBe(0);
      expect(said, name).toMatch(maybe);
      expect(hitTestFromLayout(layout, 500, 400)?.app, name).toBe("KeePassXC");
    }
    for (const [name, layout] of [
      ["both maximised", gnome({ height: 1048 }, { height: 1048 }, small)],
      ["the vault full-screen", gnome({ height: 1048 }, {}, small)],
      ["minimised", gnome(half, { ...half, minimized: true }, null)],
    ] as const) {
      const { masks, pictures } = await look(layout);
      expect([masks, pictures], name).toEqual([null, 1]);
      expect(hitTestFromLayout(layout, 500, 400)?.app, name).toBe("Code");
    }
  });

  it("finds an address at the top of the screen for a window told elsewhere", async () => {
    const chrome = win({ app: "google-chrome", title: "Summary", active: true, x: 0, y: 400, height: 600 });
    const layout = parseAtspiWindowsJson(JSON.stringify({ windows: [chrome] }));
    const at = (address: string) => ({ words: [word(`< > C ${address}`, 20, 65)] });
    expect((await look(layout, at(PAYPAL))).said).toMatch(REFUSED);
    expect((await look(layout, at("example.org/weather"))).said).not.toMatch(REFUSED);
  });

  it("masks one on PayPal that lies above or beside the editor", async () => {
    const json = (front: object, back: object): string =>
      JSON.stringify({
        width: 1920,
        height: 1080,
        windows: [front, back].map((w) => ({
          minimized: false,
          pid: 9,
          fullScreen: false,
          dialog: false,
          y: 0,
          height: 1080,
          ...w,
        })),
      });
    const code = { id: "1", app: "Code", title: "notes.md", active: true, x: 0, width: 1920 };
    const pay = { id: "2", app: "chrome", title: "PayPal - Google Chrome", active: false };
    // Topmost first: the small window is kept above the editor in use.
    const above = parseWin32WindowsJson(
      json({ ...pay, x: 100, y: 100, width: 400, height: 300 }, code),
    );
    expect((await look(above, { controls })).masks).toEqual([
      { x: 100, y: 100, width: 400, height: 300 },
    ]);
    const beside = parseWin32WindowsJson(
      json({ ...code, width: 960 }, { ...pay, x: 960, width: 960 }),
    );
    expect((await look(beside, { controls, wholeScreen: true })).masks).toEqual([
      { x: 960, y: 0, width: 960, height: 1080 },
    ]);
  });

  it("does not count on a Windows overlay to hide what is under it", async () => {
    // Topmost, as big as the screen and see-through: game and driver overlays are listed like this.
    const layout = parseWin32WindowsJson(
      JSON.stringify({
        width: 1920,
        height: 1080,
        windows: [
          { id: "0", app: "NVIDIA Overlay", title: "Overlay", active: false, width: 1920 },
          { id: "1", app: "Code", title: "notes.md", active: true, width: 960 },
          { id: "2", app: "KeePassXC", title: "vault", active: false, x: 960, width: 960 },
        ].map((w) => ({ pid: 9, x: 0, y: 0, height: 1080, ...w })),
      }),
    );
    expect((await look(layout, { wholeScreen: true })).masks).toEqual([
      { x: 960, y: 0, width: 960, height: 1080 },
    ]);
  });

  it("counts on a solid window to hide what is under it, in use or not", async () => {
    // Topmost first, as Windows lists them, with the helper's word on which can be seen through.
    const list = (editorSeeThrough: boolean | undefined, chat: object = {}): DesktopLayout =>
      parseWin32WindowsJson(
        JSON.stringify({
          width: 1920,
          height: 1080,
          windows: [
            { id: "0", app: "astra-navi", title: "Chat", active: true, x: 1500, width: 400, ...chat },
            { id: "1", app: "Code", title: "notes.md", seeThrough: editorSeeThrough },
            { id: "2", app: "KeePassXC", title: "vault", seeThrough: false },
            { id: "3", app: "chrome", title: "PayPal - Google Chrome", seeThrough: false },
          ].map((w) => ({ pid: 9, active: false, x: 0, y: 0, width: 1920, height: 1080, ...w })),
        }),
      );
    for (const chat of [{}, { app: "Calculator" }]) {
      const { masks, pictures, read } = await look(list(false, chat), { controls, window: "notes" });
      expect([masks, pictures]).toEqual([null, 1]);
      expect(read).toEqual(["notes.md"]);
    }
    // A see-through editor, or a helper that does not tell: what is under it may show.
    for (const told of [true, undefined]) {
      expect((await look(list(told), { controls, window: "notes" })).pictures).toBe(0);
    }
  });

  describe("a window in use on Windows that the helper calls see-through", () => {
    const layout = (seeThrough: boolean | undefined, under: object): DesktopLayout =>
      parseWin32WindowsJson(
        JSON.stringify({
          width: 1920,
          height: 1080,
          windows: [
            { id: "1", app: "WindowsTerminal", title: "PowerShell", active: true, seeThrough },
            { id: "2", active: false, seeThrough: false, ...under },
          ].map((w) => ({ pid: 9, x: 0, y: 0, width: 1920, height: 1080, ...w })),
        }),
      );

    it("does not hide a private window beneath it; a solid one does", async () => {
      for (const under of [
        { app: "KeePassXC", title: "vault" },
        { app: "chrome", title: "PayPal - Google Chrome" },
      ]) {
        for (const wholeScreen of [false, true]) {
          const seen = await look(layout(true, under), { controls, wholeScreen });
          expect(seen.pictures, under.app).toBe(0);
          // It cannot be told whether it shows, so she says what to put away.
          expect(seen.said).toMatch(/could not be told/);
          expect(seen.said).toContain(under.app);
          expect(seen.said).toContain("minimizes it");
          expect(seen.said).not.toMatch(/vault|PayPal/);
          for (const solid of [false, undefined]) {
            const { pictures, masks } = await look(layout(solid, under), { controls, wholeScreen });
            expect([pictures, masks], String(solid)).toEqual([1, null]);
          }
        }
      }
    });

    it("shows nothing over a browser whose address is not in the picture, and says why", async () => {
      const lower = { y: 540, height: 540 };
      const page = { app: "chrome", title: "Summary - Google Chrome" };
      for (const [seeThrough, pictures] of [
        [true, 0],
        [false, 1],
      ] as const) {
        const over = layout(seeThrough, page);
        over.windows = over.windows.map((w) => (w.active ? { ...w, ...lower } : w));
        const seen = await look(over, { words: [word("Balance $4,210.55", 200, 700)] });
        expect(seen.pictures).toBe(pictures);
        if (!seeThrough) continue;
        expect(seen.said).toMatch(/window of chrome may be private: the address could not be checked/);
        expect(seen.said).not.toMatch(/Summary/);
        // The whole screen shows the address, so it can be checked there.
        const words = (address: string): SeenWord[] => [word(`< > C ${address} * :`, 20, 60)];
        const harmless = await look(over, { words: words("example.org/a"), wholeScreen: true });
        expect(harmless.pictures).toBe(1);
        expect(harmless.said).not.toMatch(REFUSED);
        const bank = await look(over, { words: words(PAYPAL), wholeScreen: true });
        expect(bank.said).toMatch(REFUSED);
      }
    });

    it("has a browser beneath it judged by an address that shows through, not by its own text", async () => {
      const over = layout(true, { app: "chrome", title: "Summary - Google Chrome" });
      for (const [row, refused] of [
        ["PS C:\\> curl https://api-m.paypal.com/v1", false],
        [`< > C ${PAYPAL} * :`, true],
      ] as const) {
        const { said } = await look(over, { words: [word(row, 20, 60)] });
        expect(REFUSED.test(said), row).toBe(refused);
      }
    });
  });

  it("does not take an overlay above a maximised browser for something over its address", async () => {
    // Maximised, a window reaches past the screen by its border: 11 pixels at 150%.
    for (const [width, height, dpiScale, border] of [
      [1920, 1080, 1.5, 11],
      [1366, 768, 1, 8],
    ] as const) {
      const box = { x: -border, y: -border, width: width + 2 * border, height: height - 40 };
      const layout = (overlay: object): DesktopLayout =>
        parseWin32WindowsJson(
          JSON.stringify({
            width,
            height,
            windows: [
              { id: "1", app: "NVIDIA Overlay", title: "Overlay", x: 0, y: 0, width, height, ...overlay },
              { id: "2", app: "chrome", title: "New Tab - Google Chrome", active: true, ...box },
            ].map((w) => ({ pid: 9, active: false, seeThrough: w.id === "1", dpiScale, ...w })),
          }),
        );
      const words = [word("< > C example.org/a", 20, 60)];
      expect((await look(layout({}), { words })).pictures, String(width)).toBe(1);
      // A chat bubble over the address is another matter.
      const bubble = await look(layout({ x: 100, width: 500, height: 200 }), { words });
      expect([bubble.pictures, bubble.said]).toEqual([0, expect.stringMatching(/^Something lies over/)]);
    }
  });

  it("is told by both of the Windows helpers which windows can be seen through", async () => {
    const [native, script] = await Promise.all(
      ["win-hands-native/Program.cs", "win_hands.ps1"].map((file) =>
        readFile(join(import.meta.dirname, "..", "hands", file), "utf8"),
      ),
    );
    const has = (source: string | undefined, rule: RegExp): boolean => rule.test(source ?? "");
    expect(has(native, /IsIconic\(hwnd\) \|\| IsCloaked\(hwnd\),/)).toBe(true);
    expect(has(native, /MayBeSeenThrough\(hwnd\)\)/)).toBe(true);
    expect(has(script, /minimized = \(.*IsIconic\(\$hwnd\) -or .*IsCloaked\(\$hwnd\)\)/)).toBe(true);
    expect(has(script, /seeThrough = \[WinAiBridge\]::MayBeSeenThrough\(\$hwnd\)/)).toBe(true);
    // And where the desktop starts: a monitor to the left of the first has places below 0.
    expect(has(native, /new DesktopLayoutResult\(items\.ToArray\(\), deskW, deskH, deskX, deskY\)/)).toBe(true);
    expect(has(script, /originX = \$bounds\.X; originY = \$bounds\.Y/)).toBe(true);
  });
});

const MONITOR = JSON.stringify([
  { x: 0, y: 0, width: 1920, height: 1080, activeWorkspace: { id: 1, name: "1" } },
]);
interface Client {
  address: string;
  class: string;
  title?: string;
  workspace?: number | string;
  at?: [number, number];
  size?: [number, number];
  floating?: boolean;
  pinned?: boolean;
  fullscreen?: number;
}
const clients = (list: readonly Client[]): string =>
  JSON.stringify(
    list.map((c, i) => ({
      mapped: true,
      hidden: false,
      pid: 100 + i,
      title: c.class,
      at: [0, 0],
      size: [1920, 1080],
      floating: false,
      focusHistoryID: i,
      ...c,
      workspace:
        typeof c.workspace === "string"
          ? { id: -98, name: c.workspace }
          : { id: c.workspace ?? 1, name: String(c.workspace ?? 1) },
    })),
  );

describe("windows on another workspace", () => {
  const open: Client[] = [
    { address: "0x1", class: "Code", title: "notes.md" },
    { address: "0x2", class: "Spotify", title: "Spotify Premium", workspace: 3 },
    { address: "0x3", class: "KeePassXC", title: "vault", workspace: 5 },
  ];

  it("stay in the Hyprland list, can be focused and closed, and are looked at honestly", async () => {
    const told: string[] = [];
    let showing = 1;
    const runner: DesktopRunner = async (_program, args) => {
      if (args[1] === "clients") return clients(open);
      if (args[1] === "monitors") {
        return JSON.stringify([
          { x: 0, y: 0, width: 1920, height: 1080, activeWorkspace: { id: showing, name: "" } },
        ]);
      }
      if (args[1] === "activewindow") {
        return JSON.stringify({ address: showing === 1 ? "0x1" : "0x2" });
      }
      told.push(args.join(" "));
      if (args.includes("address:0x2") && args.includes("focuswindow")) showing = 3;
      return "ok";
    };
    const env = { HYPRLAND_INSTANCE_SIGNATURE: "sig" };
    const pictures = vi.fn(async () => ({ description: "", text: "music", marks: [] }));
    const tools = createDesktopTools(toolHost(), {
      exclusionPolicy: policy,
      ownApps: ["astra-navi"],
      scriptDir: dir,
      sight: { lookAtWindowWithSom: pictures, lookAtScreen: pictures } as never,
      adapter: {
        windowManager: {
          layout: () => desktopLayout(dir, { env, runner }),
          act: (id: string, action: "focus" | "close" | "minimize") =>
            actOnWindow(dir, id, action, { env, runner }),
        },
        accessibilityTree: { controls: async () => null },
      } as never,
    });
    const windows = async (input: object): Promise<string> =>
      String(await tools["windows"]?.handler?.(input as never));
    const lookAt = async (window: string): Promise<string> =>
      String(await tools["look_at_screen"]?.handler?.({ window } as never));

    expect(await listWindows(dir, { env, runner })).toMatchObject([
      { app: "Code", minimized: false },
      { app: "Spotify", minimized: true, otherWorkspace: true },
      { app: "KeePassXC", minimized: true, otherWorkspace: true },
    ]);
    const list = await windows({ action: "list" });
    expect(list).toContain("[in front] notes.md");
    expect(list).toContain("[on another workspace] Spotify Premium");

    expect(await lookAt("spotify")).toMatch(/Spotify.* is open on another workspace/);
    expect(pictures).not.toHaveBeenCalled();
    expect(await windows({ action: "minimize", window: "spotify" })).toMatch(/does not let you/);
    expect(await windows({ action: "focus", window: "spotify" })).toMatch(/^Done: focus/);
    expect(await lookAt("spotify")).toContain("music");
    expect(await windows({ action: "close", window: "keepass" })).toMatch(/^Done: close/);
    expect(told).toEqual([
      "dispatch focuswindow address:0x2",
      "dispatch closewindow address:0x3",
    ]);
  });

  it("are skipped for masks and clicks, unlike a window on the same or a pinned one", async () => {
    const small = { at: [300, 200] as [number, number], size: [700, 500] as [number, number] };
    const away = parseHyprlandClientsJson(clients(open), MONITOR);
    expect(hitTestFromLayout(away, 500, 400)?.app).toBe("Code");
    expect((await look(away)).masks).toBeNull();
    for (const vault of [
      { address: "0x3", class: "KeePassXC", floating: true, ...small },
      { address: "0x3", class: "KeePassXC", floating: true, pinned: true, workspace: 5, ...small },
    ]) {
      const here = parseHyprlandClientsJson(
        clients([{ address: "0x1", class: "Code" }, vault]),
        MONITOR,
      );
      expect(here.windows.map((w) => w.otherWorkspace)).toEqual([undefined, undefined]);
      expect(hitTestFromLayout(here, 500, 400)?.app).toBe("KeePassXC");
      expect((await look(here)).masks).toEqual([{ x: 300, y: 200, width: 700, height: 500 }]);
    }
  });

  it("are found on monitors that are scaled, turned, or left of the first one", async () => {
    const hypr = (...monitors: object[]): DesktopLayout =>
      parseHyprlandClientsJson(
        clients([{ address: "0x1", class: "Code" }]),
        JSON.stringify(monitors.map((m) => ({ x: 0, y: 0, activeWorkspace: { id: 1, name: "" }, ...m }))),
      );
    const size = ({ width, height, originX, originY }: DesktopLayout): unknown[] => [
      width,
      height,
      originX,
      originY,
    ];
    // Hyprland tells a monitor's own pixels, and everything else in scaled ones.
    const uhd = { width: 3840, height: 2160, scale: 1.5 };
    expect(size(hypr(uhd))).toEqual([2560, 1440, undefined, undefined]);
    expect(size(hypr({ ...uhd, transform: 1 }))).toEqual([1440, 2560, undefined, undefined]);
    expect(size(hypr({ ...uhd, transform: 2 }))).toEqual([2560, 1440, undefined, undefined]);
    const plain = { width: 1920, height: 1080, scale: 1, transform: 0 };
    expect(size(hypr(plain, { ...plain, x: 1920 }))).toEqual([3840, 1080, undefined, undefined]);
    expect(size(hypr(plain, { ...plain, x: -1920 }))).toEqual([3840, 1080, -1920, undefined]);
    expect(size(hypr(plain, { ...uhd, x: 0, y: -1440 }))).toEqual([2560, 2520, undefined, -1440]);
    expect(size(hypr())).toEqual([1920, 1080, undefined, undefined]);
    // Sway tells every size as it is used.
    const outputs = [{ rect: { x: 0, y: 0, width: 1920, height: 1080 } }];
    const left = { rect: { x: -1280, y: 0, width: 1280, height: 720 } };
    expect(size(parseSwayTreeJson("{}", JSON.stringify(outputs)))).toEqual([
      1920,
      1080,
      undefined,
      undefined,
    ]);
    expect(size(parseSwayTreeJson("{}", JSON.stringify([...outputs, left])))).toEqual([
      3200,
      1080,
      -1280,
      undefined,
    ]);

    // A window there is on the desktop, and one that ends beyond its edge is not all to be seen.
    const vault: Client = { address: "0x2", class: "KeePassXC", at: [-900, 200], size: [700, 500], workspace: 2 };
    const beside = parseHyprlandClientsJson(
      clients([{ address: "0x1", class: "Code" }, vault]),
      JSON.stringify([
        { ...plain, x: 0, y: 0, activeWorkspace: { id: 1, name: "" } },
        { ...plain, x: -1920, y: 0, activeWorkspace: { id: 2, name: "" } },
      ]),
    );
    const { masks } = await look(beside, { wholeScreen: true });
    expect(masks).toEqual([{ x: -900, y: 200, width: 700, height: 500 }]);
    const page: Client = { address: "0x1", class: "firefox", title: "News", floating: true, size: [900, 700] };
    for (const [x, monitors, pictures] of [
      [-300, [plain], 0],
      [-300, [plain, { ...plain, x: -1920 }], 1],
      [2000, [{ ...uhd, scale: 1.5 }], 0],
      [2000, [{ ...uhd, scale: 1 }], 1],
    ] as const) {
      const told = parseHyprlandClientsJson(
        clients([{ ...page, at: [x, 100] }]),
        JSON.stringify(monitors.map((m) => ({ x: 0, y: 0, ...m }))),
      );
      const words = [word("Balance $4,210.55", x + 400, 500)];
      expect((await look(told, { words })).pictures, String(x)).toBe(pictures);
    }
  });

  it("picks the one on the screen when several windows fit the words", async () => {
    const two = parseHyprlandClientsJson(
      clients([
        { address: "0x1", class: "kitty", title: "logs", workspace: 4 },
        { address: "0x2", class: "kitty", title: "shell" },
      ]),
      MONITOR,
    );
    expect((await look(two, { window: "kitty" })).said).toContain('"shell"');
  });

  it("are told apart from hidden tabs and the scratchpad on Sway", () => {
    const con = (id: number, app: string, o: object = {}): object => ({
      id,
      type: "con",
      pid: id,
      app_id: app,
      name: app,
      visible: true,
      rect: { x: 0, y: 0, width: 1920, height: 1080 },
      ...o,
    });
    const tree = {
      type: "root",
      nodes: [
        {
          type: "output",
          name: "__i3",
          nodes: [
            {
              type: "workspace",
              name: "__i3_scratch",
              floating_nodes: [con(9, "notes", { type: "floating_con", visible: false })],
            },
          ],
        },
        {
          type: "output",
          name: "DP-1",
          nodes: [
            {
              type: "workspace",
              name: "1",
              nodes: [con(1, "code", { focused: true }), con(2, "tab", { visible: false })],
              floating_nodes: [con(3, "slack", { type: "floating_con" })],
            },
            { type: "workspace", name: "5", nodes: [con(4, "spotify", { visible: false })] },
          ],
        },
      ],
    };
    const outputs = [{ rect: { x: 0, y: 0, width: 1920, height: 1080 }, current_workspace: "1" }];
    const layout = parseSwayTreeJson(JSON.stringify(tree), JSON.stringify(outputs));
    expect(layout.windows.map((w) => [w.app, w.minimized, w.otherWorkspace])).toEqual([
      ["notes", true, undefined],
      ["code", false, undefined],
      ["tab", true, undefined],
      ["slack", false, undefined],
      ["spotify", true, true],
    ]);
    expect(hitTestFromLayout(layout, 10, 10)?.app).toBe("slack");
  });

  it("GNOME's minimised windows stay in the list, windows never opened do not", async (context) => {
    // The desktop's accessibility tree, stood in for by a module of the same name.
    const stub = join(dir, "gi-stub");
    await mkdir(join(stub, "gi"), { recursive: true });
    await writeFile(
      join(stub, "gi", "__init__.py"),
      "def require_version(*_): pass\nfrom . import repository\n",
    );
    await writeFile(
      join(stub, "gi", "repository.py"),
      `
import json, os
class Node:
    def __init__(self, name, role="application", states=(), kids=()):
        self.name, self.role, self.states, self.kids = name, role, states, kids
    def get_child_count(self): return len(self.kids)
    def get_child_at_index(self, i): return self.kids[i]
    def get_name(self): return self.name
    def get_role_name(self): return self.role
    def get_process_id(self): return 7
    def get_state_set(self): return self
    def contains(self, state): return state in self.states
    def get_component_iface(self): return None
class Atspi:
    class StateType:
        SHOWING, VISIBLE, ACTIVE, ICONIFIED = "showing", "visible", "active", "iconified"
    class CoordType:
        SCREEN = 0
    @staticmethod
    def get_desktop(_):
        return Node("desktop", kids=[
            Node("code", kids=[Node("notes.md", "frame", ("showing", "visible", "active"))]),
            Node("spotify", kids=[Node("Spotify Premium", "frame", ("visible", "iconified"))]),
            Node("files", kids=[Node("Downloads", "frame", ("visible",))]),
            Node("gimp", kids=[Node("Preferences", "dialog", ())]),
        ])
class Gio:
    class BusType:
        SESSION = 0
    class DBusCallFlags:
        NO_AUTO_START = 0
    @staticmethod
    def bus_get_sync(*_): return Gio
    @staticmethod
    def call_sync(*_): return Gio
    @staticmethod
    def unpack(): return json.loads(os.environ["MONITORS"])
`,
    );
    let python = "";
    await desktopLayout(dir, {
      env: { XDG_CURRENT_DESKTOP: "GNOME", WAYLAND_DISPLAY: "wayland-0" },
      runner: async (_program, args) => {
        python = args.at(-1) ?? "";
        return "{}";
      },
    });
    const run = `import sys\nsys.path.insert(0, ${JSON.stringify(stub)})\n${python}`;
    /** What the script tells, given GNOME's answer to which monitors there are. */
    const tell = (monitors: unknown): DesktopLayout =>
      parseAtspiWindowsJson(
        execFileSync("python3", ["-c", run], {
          encoding: "utf8",
          env: { ...process.env, MONITORS: JSON.stringify(monitors) },
        }),
      );
    let layout: DesktopLayout;
    try {
      layout = tell(null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return context.skip();
      throw error;
    }
    expect(layout.windows.map((w) => [w.app, w.minimized])).toEqual([
      ["code", false],
      ["spotify", true],
      ["files", true],
    ]);
    // Same place as the editor, yet in the way of nothing.
    expect(hitTestFromLayout(layout, 10, 10)?.app).toBe("code");
    expect((await look(layout, { window: "spotify" })).said).toMatch(/is minimized, so it is not/);

    // The monitor, in the units windows are told in, and only where there is just the one.
    const spec = (name: string) => [name, "maker", "panel", "1"];
    const mode = (w: number, h: number, now: boolean) => [
      `${w}x${h}`, w, h, 60, 1, [1, 2], now ? { "is-current": true } : {},
    ];
    const panel = (name: string) => [spec(name), [mode(1920, 1080, false), mode(3840, 2160, true)], {}];
    const shown = (name: string, x: number, scale: number, turned: number) => [
      x, 0, scale, turned, true, [spec(name)], {},
    ];
    const size = (monitors: unknown): unknown => {
      const { width, height, oneMonitor } = tell(monitors);
      return [width, height, oneMonitor];
    };
    const one = [panel("DP-1")];
    expect(size([1, one, [shown("DP-1", 0, 2, 0)], { "layout-mode": 1 }])).toEqual([1920, 1080, true]);
    expect(size([1, one, [shown("DP-1", 0, 2, 1)], { "layout-mode": 1 }])).toEqual([1080, 1920, true]);
    expect(size([1, one, [shown("DP-1", 0, 2, 0)], { "layout-mode": 2 }])).toEqual([3840, 2160, true]);
    const two = [shown("DP-1", 0, 1, 0), shown("DP-2", 3840, 1, 0)];
    expect(size([1, [...one, panel("DP-2")], two, {}])).toEqual([1920, 1080, undefined]);
    expect(size("no such answer")).toEqual([1920, 1080, undefined]);
  });
});

describe("the window that takes a click, where the desktop tells no order", () => {
  const gnome = (...windows: Partial<WindowDetail>[]): DesktopLayout =>
    parseAtspiWindowsJson(
      JSON.stringify({
        onlyMonitor: { width: 1920, height: 1080 },
        windows: windows.map((w) => win({ app: "Code", ...w })),
      }),
    );
  const code = { app: "Code", title: "notes.md", active: true };
  const at = (layout: DesktopLayout): string | undefined => hitTestFromLayout(layout, 500, 400)?.app;

  it.each([
    ["How to open a bank account - YouTube - Google Chrome", "google-chrome"],
    ["Mail - Mozilla Firefox Private Browsing", "firefox"],
    ["Weather - Google Chrome", "google-chrome"],
  ])("is the editor in use, not %s behind it", (title, app) => {
    for (const size of [{}, { x: 200, y: 100, width: 900, height: 700 }]) {
      expect(at(gnome({ app, title, ...size }, code))).toBe("Code");
      expect(at(gnome(code, { app, title, ...size }))).toBe("Code");
    }
  });

  it("is a password manager that may lie above the editor, not one that must be hidden", () => {
    const vault = { app: "KeePassXC", title: "vault" };
    expect(at(gnome(code, { ...vault, x: 300, y: 200, width: 600, height: 400 }))).toBe("KeePassXC");
    expect(at(gnome(code, vault))).toBe("Code");
    // With the editor not in use nothing tells which is on top.
    expect(at(gnome({ ...code, active: false }, vault))).toBe("KeePassXC");
  });

  it("is a bank's page when no window at that spot is in use", () => {
    const bank = { app: "firefox", title: "Accounts | Chase Bank - Mozilla Firefox" };
    expect(at(gnome({ ...code, active: false }, bank))).toBe("firefox");
  });

  const hypr = (...list: Client[]): DesktopLayout =>
    parseHyprlandClientsJson(clients(list), MONITOR, "0x1");
  const editor: Client = { address: "0x1", class: "Code" };
  const over = { at: [300, 200] as [number, number], size: [700, 500] as [number, number] };

  it("is what floats, is pinned or opens over a tiled editor on Hyprland", () => {
    const slack = { address: "0x2", class: "Slack", ...over };
    expect(at(hypr(editor, { ...slack, floating: true }))).toBe("Slack");
    expect(at(hypr({ ...slack, floating: true }, editor))).toBe("Slack");
    expect(at(hypr(editor, { ...slack, floating: true, pinned: true }))).toBe("Slack");
    const special = JSON.stringify([
      {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
        activeWorkspace: { id: 1, name: "1" },
        specialWorkspace: { id: -98, name: "special:chat" },
      },
    ]);
    const chat = clients([editor, { ...slack, workspace: "special:chat" }]);
    expect(at(parseHyprlandClientsJson(chat, special, "0x1"))).toBe("Slack");
  });

  it("is the floating editor itself, or the one of two floating windows listed last", () => {
    const floating = { ...editor, floating: true };
    expect(at(hypr(floating, { address: "0x2", class: "Slack" }))).toBe("Code");
    const mpv: Client = { address: "0x3", class: "mpv", floating: true, ...over };
    expect(at(hypr(floating, mpv))).toBe("mpv");
    expect(at(hypr(mpv, floating))).toBe("Code");
  });

  it("is a full-screen editor, whatever is tiled underneath", () => {
    const vault = { address: "0x2", class: "KeePassXC" };
    for (const fullscreen of [1, 2]) {
      expect(at(hypr({ ...editor, fullscreen }, vault))).toBe("Code");
    }
    // Floating beside a full-screen window: it may have been opened over it.
    expect(at(hypr({ ...editor, fullscreen: 2 }, { ...vault, floating: true, ...over }))).toBe("KeePassXC");
  });
});
