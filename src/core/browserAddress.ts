import type { WindowDetail } from "./desktop.ts";
import type { Control } from "./hands.ts";
import { groupBoxesIntoLines } from "./ocr.ts";
import {
  isBankPageWithoutDots,
  lacksFirstLetterOf,
  mayBeMisreadBankPage,
} from "./misreadAddress.ts";
import type { CloseUp, SeenWord } from "./sight/types.ts";
import { startsTitle, titleSpan } from "./tabTitle.ts";
import { withoutBorder, type ScreenRect } from "./windowStacking.ts";

/**
 * Where a browser window is, told from its address field or, when its controls cannot be read,
 * from the text in the top rows of the window. Nothing else counts: a page, a file list or a
 * chat may name any site without being on it.
 */

/**
 * Names no other kind of program carries, wherever they stand in a window's class. An unknown
 * "browser" is taken for one unless it says what else it browses.
 */
const BROWSER_NAME_RE =
  /chrome|chromium|firefox|brave|msedge|microsoft[- ]edge|vivaldi|safari|librewolf|waterfox|floorp|epiphany|gnome[-. ]?web|falkon|konqueror|qutebrowser|midori|pale ?moon|seamonkey|icecat|opera ?gx|thorium|cromite|duckduckgo|ladybird|maxthon|iexplore|chatgpt atlas|(?<!(?:db|sqlite|file|image|photo|data|object)[-_. ]?)browser(?![a-z])/i;

/**
 * Browsers with an everyday word for a name: only as the whole of it, but for the maker before it
 * and the edition behind ("com.opera.Opera", "zen-beta"). "Mirror's Edge" and "Arc Raiders" are
 * games.
 */
const BROWSER_WORD_RE =
  /^(?:[\w-]+\.)*(?:naver[-_ ])?(?:arc|comet|dia|edge|helium|min|opera|orion|whale|zen)(?:[-_. ](?:air|alpha|beta|bin|browser|canary|dev|developer|exe|gx|neon|next|nightly|one|rc|stable|twilight))*$/i;

/** What the diagram editor Dia has open: it goes by the name of a browser. */
const DIAGRAM_TITLE_RE = /\.dia(?![\p{L}\p{N}])/iu;

const BROWSER_TITLE_SUFFIX_RE =
  /(?: - | — | \| )(?:Google Chrome|Chromium|Mozilla Firefox|Firefox|Microsoft\u200b? Edge|Brave|Vivaldi|Opera|Safari|LibreWolf|Waterfox|Zen Browser)\s*$/i;

export function isBrowserWindow(win: { app: string; title: string }): boolean {
  const app = win.app.trim();
  if (BROWSER_NAME_RE.test(app) || BROWSER_TITLE_SUFFIX_RE.test(win.title)) return true;
  return BROWSER_WORD_RE.test(app) && !DIAGRAM_TITLE_RE.test(win.title);
}

/** Browsers built on Chromium: they can open a page as an app, in a window without a toolbar. */
const CHROMIUM_NAME_RE = /chrome|chromium|msedge|microsoft[- ]edge|brave|vivaldi|opera/i;

/** The name of such a browser in the title of its ordinary windows; its app windows have none. */
const CHROMIUM_TITLE_RE =
  /(?: - | – | — | \| )(?:Google Chrome|Chromium|Microsoft\u200b? Edge|Brave|Vivaldi|Opera)/i;

/** Titles this long may have been cut short, and the browser's name with them. */
const CUT_TITLE = 150;

/** A page opened as an app, by the class Chromium gives its window: "chrome-<id>-Default". */
export function isWebApp(win: { app: string }): boolean {
  return /(?:^|\.)(?:chrome|chromium|msedge|brave|vivaldi|opera)-.+-(?:Default|Profile[ _]?\d+)$/i.test(
    win.app.trim(),
  );
}

/** Whether a browser window may be without a toolbar: a page in full screen, or opened as an app. */
export function mayLackToolbar(win: { app: string; title: string; fullScreen: boolean }): boolean {
  if (win.fullScreen || isWebApp(win)) return true;
  return (
    CHROMIUM_NAME_RE.test(win.app) &&
    win.title.length > 0 &&
    win.title.length < CUT_TITLE &&
    !CHROMIUM_TITLE_RE.test(win.title)
  );
}

const NOT_A_FIELD_KIND_RE =
  /^(?:link|hyperlink|anchor|button|push button|toggle button|menu|menu item|menuitem|checkbox|check box|radio|radio button|slider|scrollbar|scroll bar|separator|image|graphic|icon)$/i;

/** "address" as browsers write it in the name of their address field. */
const ADDRESS_WORD_RE =
  /addres|adres|alamat|indirizz|direcci|endere[çc]|osoite|cím|адрес|διευθ|διεύθ|địa chỉ|عنوان|عناوين|כתובת|כתובות|ที่อยู่|주소|पता|アドレス|地址|网址|網址|位址/iu;

/** Other names for it. Tools for testing or designing pages have fields named so as well. */
const URL_WORD_RE = /\burls?\b|\buri\b|omnibox|\blocation\b/iu;

/**
 * The other half of such a name ("Address **bar**", "**Search** or enter address"). Without it
 * the field is one of a page or a form: "Email address", "Button URL", "Location".
 */
const ADDRESS_FIELD_WORD_RE =
  /\b(?:bar|bara|barra|barre|field)\b|leiste|balk\b|bilah|kolom|omnibox|search|such|zoek|recherch|busca|pesquis|cerca|căut|sök|søk|søg|haku|\bhae\b|hled|szuk|keres|строк|поиск|пошук|αναζήτ|tìm|\baram?a|çubu|بحث|חיפוש|ค้นหา|खोज|검색|検索|バー|搜索|搜尋|搜寻|栏|欄|列/iu;

/** How far below the top of a browser window its address field can be, in unscaled pixels. */
const TOOLBAR_DEPTH = 140;

/** Glyphs and stray marks around an address; what is inside it stays. */
const LEADING_MARKS_RE = /^[^\p{L}\p{Nd}]+/u;
const TRAILING_MARKS_RE = /(?<![^\p{L}\p{N}/=&#%_~-])[^\p{L}\p{N}/=&#%_~-]+$/u;

const ADDRESS_SHAPE_RE =
  /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:\p{L}{2,24}|xn--[a-z0-9-]{2,59})(?::\d{1,5})?(?:[/?#]\S*)?$/iu;

/** The two that need no name with a dot in it: this computer, and one told by its number. */
const NAMELESS_HOST_RE = /^(?:localhost(?::\d{1,5}|(?=[/?#]))|(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?)(?:[/?#]\S*)?$/i;

/** The browser's own pages, a file, and a page in its reader or source view. */
const BROWSER_PAGE_RE =
  /^(?:(?:about|view-source):|(?:brave|chrome|chrome-extension|edge|file|moz-extension|opera|read|vivaldi):\/\/)\S+$/i;

interface SpottedAddress {
  text: string;
  /** Written with a scheme or a path: an address, not just the name of a site. */
  full: boolean;
}

function addressIn(word: string): SpottedAddress | null {
  if (word.length > 2048) return null;
  const bare = word.replace(LEADING_MARKS_RE, "").replace(TRAILING_MARKS_RE, "");
  const scheme = /^https?:[/\\]*/i.exec(bare)?.[0] ?? "";
  const rest = bare.slice(scheme.length);
  if (!scheme && BROWSER_PAGE_RE.test(bare)) return { text: unwrapped(bare), full: true };
  if (!ADDRESS_SHAPE_RE.test(rest) && !NAMELESS_HOST_RE.test(rest)) return null;
  return { text: scheme ? `https://${rest}` : rest, full: scheme !== "" || /[/?]/.test(rest) };
}

/**
 * What an address field shows, as the address it is: `bank.md` is a site there, never a file, though
 * the browser leaves the scheme out. "localhost:3000" has none either.
 */
export function withScheme(address: string): string {
  return /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(address) ? address : `https://${address}`;
}

/** The page behind a reader or source view, which stands in the field with the browser's prefix. */
function unwrapped(address: string): string {
  const reader = /^about:reader\?url=(.+)$/i.exec(address)?.[1];
  if (reader) {
    try {
      return decodeURIComponent(reader);
    } catch {
      return reader;
    }
  }
  const source = /^view-source:(.+)$/i.exec(address)?.[1];
  if (source) return source;
  const edgeReader = /^read:\/\/https?_([^/]+)\//i.exec(address)?.[1];
  return edgeReader ? `https://${edgeReader}/` : address;
}

function rectOf(control: Control): ScreenRect | null {
  const rect = control.rect;
  return rect && rect.width > 0 && rect.height > 0 ? rect : null;
}

/** How far below the top of its window a control stands; null when that is not told. */
function depthOf(control: Control, win: WindowDetail): number | null {
  const rect = rectOf(control);
  if (!rect) return null;
  const middle = rect.y + rect.height / 2;
  const fits = (box: ScreenRect): boolean =>
    rect.x >= box.x &&
    rect.x + rect.width <= box.x + box.width &&
    middle >= box.y &&
    middle <= box.y + box.height;
  if (fits(win)) return middle - (win.clientY ?? win.y);
  // Some toolkits tell places from the window's own corner.
  return fits({ x: 0, y: 0, width: win.width, height: win.height }) ? middle : null;
}

/** Fields whose middles are this close, in unscaled pixels, stand in the same row. */
const SAME_ROW = 16;

/** The highest of these fields; of those in its row, one that `isNamed` for an address. */
function topmost(
  fields: readonly Control[],
  win: WindowDetail,
  isNamed: (field: Control) => boolean,
): Control | undefined {
  const middle = (field: Control): number => {
    const rect = rectOf(field);
    return rect ? rect.y + rect.height / 2 : Number.POSITIVE_INFINITY;
  };
  const top = Math.min(...fields.map(middle));
  const row = fields.filter((field) => middle(field) <= top + SAME_ROW * (win.dpiScale ?? 1));
  return row.find(isNamed) ?? row[0];
}

/** What an address field says, or null for nothing, a word or words being typed. */
function placeIn(field: Control | undefined): string | null {
  const value = field?.value?.replace(LEADING_MARKS_RE, "").trim() ?? "";
  return /[.:/]/.test(value) && !/\s/.test(value) ? unwrapped(value) : null;
}

/**
 * The address in a window's address field, or null when there is no such field, or it holds
 * nothing or words being typed. The field is known by its place at the top of a browser window
 * and by its name. A page may have fields with such a name as well ("Search address book",
 * "Search or type URL"), and may list them before the browser's: the one at the top counts. The
 * bar can also be told at the bottom of the window (a setting of Vivaldi) or, under rows of tab
 * previews, lower than usual. The page then lies on one side of it only, so the field nearest the
 * window's edge counts. Of fields without a place, only what all of them agree on does.
 */
export function addressFromControls(
  controls: readonly Control[],
  win: WindowDetail,
): string | null {
  const fields = controls.filter((control) => !NOT_A_FIELD_KIND_RE.test(control.kind.trim()));
  const isBrowser = isBrowserWindow(win);
  const isNamed = ({ name }: Control): boolean =>
    (ADDRESS_WORD_RE.test(name) || (isBrowser && URL_WORD_RE.test(name))) &&
    ADDRESS_FIELD_WORD_RE.test(name);
  if (!isBrowser) return placeIn(topmost(fields.filter(isNamed), win, isNamed));

  const inToolbar = fields.filter((field) => {
    const depth = depthOf(field, win);
    return (
      depth !== null &&
      depth <= TOOLBAR_DEPTH * (win.dpiScale ?? 1) &&
      (isNamed(field) || (field.value !== undefined && addressIn(field.value) !== null))
    );
  });
  if (inToolbar.length > 0) return placeIn(topmost(inToolbar, win, isNamed));
  const named = fields.filter(isNamed);
  const placed = named.flatMap((field) => {
    const depth = depthOf(field, win);
    return depth === null ? [] : [{ field, fromEdge: Math.min(depth, win.height - depth) }];
  });
  const outermost = placed.sort((a, b) => a.fromEdge - b.fromEdge)[0]?.field;
  const candidates = [
    ...(outermost ? [outermost] : []),
    ...named.filter((field) => depthOf(field, win) === null),
  ];
  const places = new Set(candidates.flatMap((field) => placeIn(field) ?? []));
  return places.size === 1 ? ([...places][0] ?? null) : null;
}

/**
 * Whether `address`, taken from these controls, may only be typed and not gone to: the cursor is
 * still in its field. A browser takes it out of there when it opens the page.
 */
export function mayBeTyped(address: string, controls: readonly Control[]): boolean {
  return controls.some((control) => control.focused === true && placeIn(control) === address);
}

/** Where a browser window keeps its tabs, address and bookmarks. */
export function toolbarStrip(win: WindowDetail): ScreenRect {
  const y = win.clientY ?? win.y;
  const height = Math.min(
    TOOLBAR_DEPTH * 1.5 * (win.dpiScale ?? 1),
    Math.max(0, win.y + win.height - y),
  );
  return { x: win.x, y, width: win.width, height };
}

/** The first buttons of a toolbar, which no address starts before, in unscaled pixels. */
const FIRST_BUTTONS = 60;

/** What a browser window tells about its toolbar. */
type ToolbarWindow = Pick<WindowDetail, "x" | "width" | "dpiScale" | "title">;

function firstButtonsEnd(win: Omit<ToolbarWindow, "title">): number {
  return win.x + Math.min(FIRST_BUTTONS * (win.dpiScale ?? 1), win.width / 8);
}

/**
 * Where in that strip the address itself starts: not among the first buttons, nor in the last
 * third, which holds buttons as well, nor below the row of the address. Covered, it cannot be read
 * from the picture.
 */
export function addressArea(win: WindowDetail): ScreenRect {
  const strip = toolbarStrip(win);
  const scale = win.dpiScale ?? 1;
  const y = withoutBorder(strip, scale).y;
  const x = firstButtonsEnd(win);
  return {
    x,
    y,
    width: strip.x + (strip.width * 2) / 3 - x,
    height: strip.y + Math.min(strip.height, TOOLBAR_DEPTH * scale) - y,
  };
}

/** Up to this width, in unscaled pixels, the address may reach into the last third of a toolbar. */
const NARROW = 900;

/**
 * The part of a toolbar that has to be read letter by letter for its address. Its last third holds
 * buttons, except in a narrow window.
 */
export function addressCloseUp(win: WindowDetail): CloseUp {
  const strip = toolbarStrip(win);
  const scale = win.dpiScale ?? 1;
  return {
    ...strip,
    width: Math.max((strip.width * 2) / 3, Math.min(strip.width, NARROW * scale)),
    height: Math.min(strip.height, TOOLBAR_DEPTH * scale),
    dpiScale: scale,
  };
}

/** Tabs, address, bookmarks: an address further down is the page's. */
const TOOLBAR_ROWS = 3;

type Judge = (address: string) => boolean;

/** Whether an address may be a bank's with a letter misread or a dot not seen. */
const mayBeBankPage: Judge = (address) =>
  mayBeMisreadBankPage(address) || isBankPageWithoutDots(address);

/** Judges an address once, however often it was read. */
function judgeOnce(judge: Judge): Judge {
  const judged = new Map<string, boolean>();
  return (address) => {
    const known = judged.get(address) ?? judge(address);
    judged.set(address, known);
    return known;
  };
}

/** Part of a tab's or bookmark's title, or of a sentence, unlike the icons around an address. */
const TITLE_WORD_RE = /\p{L}{3,}|\p{Lo}{2,}/u;

/** The same before an address, where only icons stand: "go to" is no icon there, nor is a time. */
const LEAD_WORD_RE = /\p{L}{2}|\d\D?\d\D?\d/u;

/** The reload arrow, and the marks beside it, as readers take them: "C", "CG", "CC", "C@", "og". */
const ROUND_ICON_RE = /^\(?[CcGOQEeo0@©®¢][CGOQEcego0-9@©®]{0,2}\)?$/u;

const isLeadWord = (word: string): boolean => LEAD_WORD_RE.test(word) && !ROUND_ICON_RE.test(word);

/** What starts a line of a list; a line's number does so as well. */
const LIST_MARK_RE = /^(?:[-–—•·*+]|\d+[.):]?)$/u;

/** What the button that closes a tab, and the one that opens another, are read as. */
const TAB_BUTTON_RE = /^(?:[x×✕]+|\+)$/i;

/** Which word of a row stands first behind two buttons or more, or -1. */
function behindButtons(words: readonly string[]): number {
  const at = words.findIndex(isLeadWord);
  return at < 2 ? -1 : at;
}

/** Whether a word is an address, or ends in one: "secure|example.com/a". */
const isAddress = (word: string): boolean => addressIn(word.split(/[|¦]/).at(-1) ?? "") !== null;

/** At most so many words are the browser's own warning before an address: "Not secure". */
const WARNING_WORDS = 3;

/** An address in a row, and which of its words that is. */
interface AddressWord extends SpottedAddress {
  at: number;
}

/** Text that stands together in a row: a toolbar's icons and address, a tab, a sentence. */
interface RowPart {
  addresses: AddressWord[];
  /**
   * How much it reads like a toolbar's own address: 3 with the browser's buttons before it; 2 with
   * one icon and no words around it; 1 by itself or beside other words; 0 in a title or a sentence.
   */
  likeness: 0 | 1 | 2 | 3;
  /** Beside the buttons of a tab. */
  inTab: boolean;
  /** After something other than a list's mark: a button, the reader may only have read one. */
  afterButton: boolean;
}

type ToolbarRow = readonly RowPart[];

/** The reader joins icons, the address and buttons into one row, so each word is taken by itself. */
function rowPart(read: readonly string[]): RowPart {
  // "Not secure|example.com/a": the mark between the browser's warning and the address.
  const pieces = read.flatMap((word, at) =>
    word.split(/[|¦]/).flatMap((text) => (text ? [{ text, at }] : [])),
  );
  const words = pieces.map(({ text }) => text);
  const spotted = pieces.map(({ text, at }, i): AddressWord | null => {
    // "paypal. com/home": the reader puts a gap after a dot now and then.
    const next = words[i + 1];
    const address = addressIn(text.endsWith(".") && next?.includes("/") ? text + next : text);
    return address && { ...address, at };
  });
  const addresses = spotted.filter((address) => address !== null);
  const at = spotted.findIndex((address) => address !== null);
  const before = words.slice(0, at);
  const after = words.slice(at + 1);
  const inTab = after.some((word) => TAB_BUTTON_RE.test(word));
  const afterButton = before.some((word) => !LIST_MARK_RE.test(word));
  const likeness = (): RowPart["likeness"] => {
    if (addresses.length !== 1) return 0;
    const firstWord = before.findIndex(isLeadWord);
    if (firstWord >= 0) {
      const warning = before.slice(firstWord);
      const isWarning =
        firstWord >= 2 &&
        warning.length <= WARNING_WORDS &&
        warning.every(isLeadWord);
      return isWarning ? 1 : 0;
    }
    if (before.length >= 2) return 3;
    return before.length === 1 && !after.some((word) => TITLE_WORD_RE.test(word)) ? 2 : 1;
  };
  return { addresses, likeness: likeness(), inTab, afterButton };
}

const isFull = (part: RowPart): boolean => part.addresses.some((address) => address.full);

/** Whether a part is sure enough to be the address of the page to tell what the others are. */
const isAddressBar = (part: RowPart): boolean =>
  !part.inTab && (part.likeness >= 2 || (part.likeness === 1 && isFull(part)));

/** The row without the bare names of sites, which any sentence may hold. */
function onlyFull(row: ToolbarRow): ToolbarRow {
  return row.map((part) => ({
    ...part,
    addresses: part.addresses.filter((address) => address.full),
  }));
}

/** The rows of the toolbar among those read at the top of a window. */
function toolbarRows(read: readonly ToolbarRow[]): ToolbarRow[] {
  const rows = read.slice(0, TOOLBAR_ROWS);
  // With a title bar and a menu above the tabs, the address is one row further down.
  const next = read[TOOLBAR_ROWS];
  if (next && !rows.some((row) => row.some(isAddressBar))) {
    rows.push(next.some((part) => !part.inTab && part.likeness >= 2) ? next : onlyFull(next));
  }
  return rows;
}

/**
 * Whether `address`, in row `at`, is plainly not where the page is, seeing that `bar` in row `row`
 * looks like the address: above that row are the title, the menu and the tabs, below it the
 * bookmarks and the page. The very first row may itself be the title of a tab. The more an
 * address looks like the bar, the surer the other one has to be.
 */
function isBeside(
  bar: RowPart,
  row: number,
  part: RowPart,
  at: number,
  address: SpottedAddress,
): boolean {
  const sure = bar.likeness === 3 && isFull(bar);
  if (row < at) {
    if (row === 0 && !sure) return false;
    if (bar.likeness > part.likeness) return !address.full || isFull(bar);
    return bar.likeness === part.likeness && !address.full && isFull(bar);
  }
  if (address.full) return false;
  if (part.likeness > 0 && !part.inTab) return sure && part.likeness < 3;
  return at === 0 || part.inTab || sure;
}

/**
 * Whether the rows of a toolbar, top to bottom, hold an address that `isExcluded`. Where the rows
 * may be something else than the browser's toolbar (`!areToolbar`), only text that stands by
 * itself, as an address does in its bar, counts: not one in a sentence or a line of code.
 */
function rowsNameExcluded(
  rows: readonly ToolbarRow[],
  isExcluded: Judge,
  areToolbar: boolean,
): boolean {
  const bars = rows.flatMap((row, i) =>
    row
      .filter((part) => isAddressBar(part) && !part.addresses.some((a) => isExcluded(a.text)))
      .map((part) => ({ part, row: i })),
  );
  return rows.some((row, at) =>
    row.some((part) =>
      part.addresses.some((address) => {
        if (!isExcluded(address.text)) return false;
        if (!areToolbar) {
          if (part.likeness === 0) return false;
          if (address.full) return true;
          if (!part.afterButton) return false;
        }
        return !bars.some(
          (bar) => bar.row !== at && isBeside(bar.part, bar.row, part, at, address),
        );
      }),
    ),
  );
}

function isReadable(words: readonly string[]): boolean {
  return (words.join("").match(/[\p{L}\p{N}]/gu) ?? []).length >= 3;
}

/** Splits a read line into words, each at its share of the line's width. */
function splitWords(piece: SeenWord): SeenWord[] {
  const perChar = (piece.right - piece.left) / Math.max(1, piece.text.length);
  return [...piece.text.matchAll(/\S+/g)].map((m) => ({
    text: m[0],
    left: piece.left + m.index * perChar,
    top: piece.top,
    right: piece.left + (m.index + m[0].length) * perChar,
    bottom: piece.bottom,
  }));
}

/** A gap of more than so many times the height of the text sets words apart. */
const WIDE_GAP = 3;

/**
 * Cuts a row at its wide gaps: beside a toolbar there may be the text of another window, or a
 * list of the page. Icons stay with what follows them, however wide the gap to the address is.
 */
function cutAtGaps(row: readonly SeenWord[]): SeenWord[][] {
  const parts: SeenWord[][] = [];
  let onlyIcons = false;
  let last: SeenWord | undefined;
  for (const word of row) {
    const height = Math.max(10, last ? last.bottom - last.top : 0, word.bottom - word.top);
    const apart = last !== undefined && word.left - last.right > WIDE_GAP * height;
    const part = parts.at(-1);
    if (!part || (apart && !onlyIcons)) {
      parts.push([word]);
      onlyIcons = true;
    } else {
      part.push(word);
    }
    if (isLeadWord(word.text) || addressIn(word.text)) onlyIcons = false;
    last = word;
  }
  return parts;
}

/** The words whose middle is in one of these boxes, row by row. */
function rowsWithin(words: readonly SeenWord[], boxes: readonly ScreenRect[]): SeenWord[][] {
  const inside = words.flatMap(splitWords).filter((word) => {
    const x = (word.left + word.right) / 2;
    const y = (word.top + word.bottom) / 2;
    return boxes.some((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
  });
  return groupBoxesIntoLines(inside).filter((row) => isReadable(row.map((word) => word.text)));
}

/** No line of a toolbar is as high, in unscaled pixels: icons of two rows read as one letter are. */
const ONE_LINE = 40;

/** Two readings of one line of a toolbar are no further apart than this, in unscaled pixels. */
const SAME_LINE = 10;

/** The words of one line of a toolbar, left to right, as each reading has them. */
interface ToolbarLine {
  middle: number;
  readings: readonly SeenWord[][];
}

const middleOf = (row: readonly SeenWord[]): number =>
  row.reduce((sum, word) => sum + (word.top + word.bottom) / 2, 0) / row.length;

/**
 * The lines of a toolbar, top to bottom, brought together from all readings by where they stand:
 * what one reading missed, a line or the button that tells a tab, another one has.
 */
function toolbarLines(
  reads: readonly (readonly SeenWord[])[],
  toolbar: readonly ScreenRect[],
  scale: number,
): ToolbarLine[] {
  const lines: ToolbarLine[] = [];
  for (const [i, words] of reads.entries()) {
    const small = words.filter((word) => word.bottom - word.top <= ONE_LINE * scale);
    for (const row of rowsWithin(small, toolbar)) {
      const middle = middleOf(row);
      const known = lines.find((line) => Math.abs(line.middle - middle) <= SAME_LINE * scale);
      const line = known ?? { middle, readings: reads.map((): SeenWord[] => []) };
      if (!known) lines.push(line);
      line.readings[i]?.push(...row);
    }
  }
  for (const { readings } of lines) for (const row of readings) row.sort((a, b) => a.left - b.left);
  return lines.sort((a, b) => a.middle - b.middle);
}

/** An address on a line of a toolbar, and where it stands there. */
interface PlacedAddress {
  text: string;
  left: number;
  right: number;
}

/**
 * Whether `one` is but a piece of `other`, another reading of the same place: its first letter is
 * missing, or all up to somewhere in its path is ("google.com/search?q=example.com").
 */
function isPieceOf(one: PlacedAddress, other: PlacedAddress): boolean {
  if (other.left >= one.right || one.left >= other.right) return false;
  if (lacksFirstLetterOf(one.text, other.text)) return true;
  const path = other.text.replace(/^https?:\/\//i, "").search(/[/?]/);
  const letter = (other.right - other.left) / other.text.replace(/^https?:\/\//i, "").length;
  return path > 0 && one.left > other.left + path * letter;
}

/** The addresses on one line of a toolbar, as each reading has them, and what stands beside them. */
interface AddressLine {
  readings: readonly (readonly PlacedAddress[])[];
  /** One of the readings shows it to be the bar: behind the browser's buttons, with a path. */
  isSureBar: boolean;
  /** Where the first tab's title would be, the window's own title stands. */
  startsWithTitle: boolean;
  /** There is no other address here than that title. */
  hasOnlyTitle: boolean;
  /** Nothing but buttons stands where the first tab's title would be. */
  startsWithButtons: boolean;
  /** There is no word at all, and the window's title is nowhere on the line. */
  hasNoTab: boolean;
}

/**
 * The first tab's title starts further left than this, in unscaled pixels, and no address does. In
 * a narrow window an address may.
 */
const FIRST_TAB = 110;

/** Lines of a toolbar are further apart than this, in unscaled pixels; a page's need not be. */
const TOOLBAR_LINE = 30;

/** The words left of `end` on a line, by reading. */
const startOf = ({ readings }: ToolbarLine, end: number): SeenWord[][] =>
  readings.map((row) => row.filter((word) => word.left < end));

/** Whether nothing but buttons stands left of `end` on a line, by one of its readings. */
const startsWithButtons = (line: ToolbarLine, end: number): boolean =>
  startOf(line, end).some((row) => row.length > 0 && !row.some(({ text }) => isLeadWord(text)));

/**
 * Whether `line`, the one below a line with an address, is a page's or a list of tabs' at the side,
 * so that the one above is the bar: words start where a toolbar has its buttons (left of `end`), or
 * the line after it (`next`) follows closer than those of a toolbar do.
 */
function isBelowBar(
  line: ToolbarLine,
  next: ToolbarLine | undefined,
  end: number,
  scale: number,
): boolean {
  if (startsWithButtons(line, end)) return false;
  // Not "→Cexample.com", an address read as one word with the buttons before it.
  const words = startOf(line, end)
    .flat()
    .filter(({ text }) => /^[\p{L}\p{N}]/u.test(text));
  if (words.some(({ text }) => isLeadWord(text))) return true;
  return next !== undefined && next.middle - line.middle < TOOLBAR_LINE * scale;
}

/**
 * Whether `first`, the line above the one of `bar`, is that of the tabs, going by the window's own
 * title: it has no address but that, or the browser's buttons start the line below.
 */
const isTabLine = (first: AddressLine, bar: AddressLine): boolean =>
  first.startsWithTitle && (first.hasOnlyTitle || bar.startsWithButtons);

/**
 * The address read in the `toolbar` of `win`, told by its place: it is on the first line with one that
 * starts after the first buttons and has no title or sentence before it. Nothing below that counts.
 * That first line may be the one of the tabs instead, unless what stands around it shows it to be
 * the bar: then the next one with an address is given as well, or alone if that is sure to be the
 * bar, or the first is sure to be a title. Tabs are on the very first line, on the one with the
 * window's title, or, where the desktop does not tell the window's place, on the one below a
 * panel's; a line of tabs alone is not given there. Empty when no line has an address: then its
 * place is not where it should be, or the readers made out none. A bank's without its dots is given
 * too. `end` is where the bar ends that has a word in it, but no address: what stands below is the
 * page's.
 */
function addressesByPlace(
  reads: readonly (readonly SeenWord[])[],
  win: ToolbarWindow,
  { address: toolbar, isPlaceKnown, margin }: ToolbarPlaces,
): { found: readonly AddressLine[]; end: number } {
  const scale = win.dpiScale ?? 1;
  const start = firstButtonsEnd(win);
  const firstTab = win.x + (margin ?? 0) + Math.min(FIRST_TAB * scale, win.width / 8);
  const titleHasAddress = win.title.split(/\s+/).some(isAddress);
  const lines = toolbarLines(reads, toolbar, scale);
  let onTabLine: AddressLine | undefined;
  let isTitleAbove = false;
  let end = Infinity;
  for (const [i, toolbarLine] of lines.entries()) {
    const { readings } = toolbarLine;
    const titles = readings
      .flatMap(cutAtGaps)
      .flatMap((part) => titleSpan(part, win.title, isAddress) ?? []);
    /** Whether an address that starts left of `edge` starts the window's title. */
    const isTitledBefore = (edge: number): boolean =>
      startOf(toolbarLine, edge)
        .flat()
        .some(({ text }) => isAddress(text) && startsTitle(text, win.title));
    const hasTitle = titles.length > 0 || isTitledBefore(margin === null ? Infinity : firstTab);
    const next = lines[i + 1];
    const hasNoTab =
      margin !== null &&
      !hasTitle &&
      !startOf(toolbarLine, firstTab)
        .flat()
        .some(({ text }) => isLeadWord(text));
    const isBarByPlace =
      hasNoTab && next !== undefined && isBelowBar(next, lines[i + 2], firstTab, scale);
    const mayBeTabs =
      !onTabLine &&
      !isBarByPlace &&
      (i === 0 || hasTitle || (i === 1 && !isPlaceKnown && !isTitleAbove));
    isTitleAbove ||= hasTitle;
    // On any line but that of the tabs a reading speaks for itself.
    const isInTab = (word: SeenWord, row: readonly SeenWord[]): boolean =>
      !isBarByPlace &&
      (mayBeTabs ? readings.flat() : row).some(
        (other) => other.left > word.left && TAB_BUTTON_RE.test(other.text),
      );
    const isTitle = (word: SeenWord): boolean => {
      const middle = (word.left + word.right) / 2;
      return titleHasAddress && titles.some(({ left, right }) => middle > left && middle < right);
    };
    const rows = readings.map((row) => row.filter((word) => !isTitle(word)));
    let isSureBar = false;
    const addressesOn = (row: readonly SeenWord[]): PlacedAddress[] => {
      const found: PlacedAddress[] = [];
      for (const part of cutAtGaps(row)) {
        const { addresses, likeness } = rowPart(part.map((word) => word.text));
        const first = part[addresses[0]?.at ?? -1];
        const from = part.find((word) => isLeadWord(word.text) || word === first);
        if (!first || !from || from.left < start || isInTab(first, row)) continue;
        const isWarned =
          !mayBeTabs &&
          end === Infinity &&
          part.indexOf(first) - part.indexOf(from) <= WARNING_WORDS;
        if (likeness === 0 && !isWarned) continue;
        // On the tabs' line it may be a title, and after the first address a piece of its path:
        // there it can be the name of a file.
        for (const { text, at } of addresses) {
          const isSite = !mayBeTabs && found.length === 0;
          found.push({ ...(part[at] ?? first), text: isSite ? withScheme(text) : text });
        }
        isSureBar ||= likeness === 3 && addresses.some((address) => address.full);
      }
      return found;
    };
    const found = rows.map(addressesOn);
    const inFirstTab = found.flat().filter(({ left }) => left < firstTab);
    const line: AddressLine = {
      readings: found,
      isSureBar,
      startsWithTitle: titles.some(({ left }) => left < firstTab) || isTitledBefore(firstTab),
      hasOnlyTitle:
        inFirstTab.length === found.flat().length && found.every(({ length }) => length <= 1),
      startsWithButtons: startsWithButtons(toolbarLine, firstTab),
      hasNoTab,
    };
    const isBar = found.some((addresses) => addresses.length > 0);
    if (isBar && mayBeTabs) {
      onTabLine = line;
      continue;
    }
    if (isBar) {
      const areTabsAbove =
        onTabLine && ((isSureBar && !onTabLine.isSureBar) || isTabLine(onTabLine, line));
      return { found: onTabLine && !areTabsAbove ? [line, onTabLine] : [line], end };
    }
    if (i === 0) continue;
    // The bar after all, if a word stands behind its buttons: only the dots were not seen.
    const undotted = rows.map((row): PlacedAddress[] => {
      const word = row[behindButtons(row.map(({ text }) => text))];
      if (!word || word.left < start || isInTab(word, row)) return [];
      if (!mayBeTabs) end = Math.min(end, Math.max(...row.map((other) => other.bottom)));
      return isBankPageWithoutDots(word.text) ? [word] : [];
    });
    if (undotted.some((found) => found.length > 0)) {
      return { found: [{ ...line, readings: undotted }], end };
    }
  }
  const isBarAfterAll = isPlaceKnown || onTabLine?.hasNoTab || onTabLine?.isSureBar;
  return { found: onTabLine && isBarAfterAll ? [onTabLine] : [], end };
}

/**
 * Whether the text read inside `strip` (the parts of a toolbar on show) names an excluded address.
 * `areToolbar` is false when the text there may not be the browser's own toolbar.
 */
function toolbarNamesExcluded(
  words: readonly SeenWord[],
  strip: readonly ScreenRect[],
  isExcluded: Judge,
  areToolbar = true,
): boolean {
  const read = rowsWithin(words, strip).map((row) =>
    cutAtGaps(row).map((part) => rowPart(part.map((word) => word.text))),
  );
  return rowsNameExcluded(toolbarRows(read), isExcluded, areToolbar);
}

/**
 * What the address read in a toolbar says: it is excluded; it may be a bank's with a letter misread;
 * it is neither; or no address was made out.
 */
export type ToolbarVerdict = "excluded" | "unsure" | "other" | "none";

/** Where the toolbar of a window can be read. */
interface ToolbarPlaces {
  /** The parts on show of the toolbar, and of its address's place. */
  strip: readonly ScreenRect[];
  address: readonly ScreenRect[];
  /** False when they are but where most toolbars are, as the desktop does not tell the window's. */
  isPlaceKnown: boolean;
  /** How much further to the right the window may start, beside a dock. Null when not known. */
  margin: number | null;
}

/**
 * Judges the toolbar of `win` by `reads`, the same words read in more than one way, the surest
 * first. `strip` and `address` are the parts on show of its toolbar and of its address's place.
 * `isOwnToolbar` is false when the text there may not be the browser's own toolbar.
 */
export function judgeToolbar(
  reads: readonly (readonly SeenWord[])[],
  places: ToolbarPlaces,
  win: ToolbarWindow,
  isOwnToolbar: boolean,
  isExcluded: Judge,
): ToolbarVerdict {
  const { found, end } = isOwnToolbar
    ? addressesByPlace(reads, win, places)
    : { found: [], end: Infinity };
  // Where two readings of one address differ, the one that has more of its start is right.
  const lines = found.map(({ readings }) =>
    readings.map((read) =>
      read.filter((one) => !readings.flat().some((other) => isPieceOf(one, other))),
    ),
  );
  // Letters are seldom misread into a bank's name, so one reading of it is enough.
  if (lines.flat(2).some(({ text }) => isExcluded(text))) return "excluded";
  // For any other address the surest reading of its line counts.
  const surest = lines.flatMap((readings) => readings.find((read) => read.length > 0) ?? []);
  if (surest.length > 0) return surest.some(({ text }) => mayBeBankPage(text)) ? "unsure" : "other";
  const names = (test: Judge): boolean =>
    reads.some((words) => {
      const above = words.filter((word) => word.top < end);
      return toolbarNamesExcluded(above, places.strip, test, isOwnToolbar);
    });
  if (names(isExcluded)) return "excluded";
  if (names(mayBeBankPage)) return "unsure";
  return places.isPlaceKnown && names(() => true) ? "other" : "none";
}

/** A word long enough to be part of a sentence, unlike the icons and buttons around an address. */
const PROSE_WORD_RE = /^[\p{Ll}]{5,}$/u;

/**
 * The same for text without positions, as some readers give it: its first lines stand in for the
 * toolbar. A bare site name counts there only outside a sentence, or after a button. `areToolbar`
 * is false when no browser is known to be there: then only text that stands by itself counts.
 */
export function judgeTopLines(text: string, isExcluded: Judge, areToolbar = true): ToolbarVerdict {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter(isReadable);
  const read = lines.map((words) => {
    const part = rowPart(words);
    const inSentence =
      words.some((word) => PROSE_WORD_RE.test(word)) && !(part.afterButton && part.likeness > 0);
    return inSentence ? onlyFull([part]) : [part];
  });
  const rows = toolbarRows(read);
  if (rowsNameExcluded(rows, judgeOnce(isExcluded), areToolbar)) return "excluded";
  if (rowsNameExcluded(rows, judgeOnce(mayBeBankPage), areToolbar)) return "unsure";
  const undotted = lines.slice(0, TOOLBAR_ROWS).map((words) => words[behindButtons(words)] ?? "");
  if (undotted.some(isBankPageWithoutDots)) return "unsure";
  return rowsNameExcluded(rows, () => true, areToolbar) ? "other" : "none";
}

/** Whether any line is an excluded address and nothing else, for when no window is known at all. */
export function anyLineIsExcludedAddress(text: string, isExcluded: Judge): boolean {
  return text.split(/\r?\n/).some((line) => {
    const address = addressIn(line);
    return address !== null && isExcluded(address.text);
  });
}
