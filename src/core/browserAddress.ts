import type { WindowDetail } from "./desktop.ts";
import type { Control } from "./hands.ts";
import { groupBoxesIntoLines } from "./ocr.ts";
import type { SeenWord } from "./sight/types.ts";
import type { ScreenRect } from "./windowStacking.ts";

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

/** Browsers with an everyday word for a name: only as a word of its own ("arc", not "search"). */
const BROWSER_WORD_RE =
  /(?:^|[^\p{L}\p{N}])(?:arc|comet|dia|edge|helium|min|opera|orion|whale|zen)(?:$|[^\p{L}\p{N}])/iu;

const BROWSER_TITLE_SUFFIX_RE =
  /(?: - | — | \| )(?:Google Chrome|Chromium|Mozilla Firefox|Firefox|Microsoft\u200b? Edge|Brave|Vivaldi|Opera|Safari|LibreWolf|Waterfox|Zen Browser)\s*$/i;

export function isBrowserWindow(win: { app: string; title: string }): boolean {
  const app = win.app.trim();
  return (
    BROWSER_NAME_RE.test(app) || BROWSER_WORD_RE.test(app) || BROWSER_TITLE_SUFFIX_RE.test(win.title)
  );
}

const NOT_A_FIELD_KIND_RE =
  /^(?:link|hyperlink|anchor|button|push button|toggle button|menu|menu item|menuitem|checkbox|check box|radio|radio button|slider|scrollbar|scroll bar|separator|image|graphic|icon)$/i;

/** "address" as browsers write it in the name of their address field. */
const ADDRESS_WORD_RE =
  /addres|adres|alamat|indirizz|direcci|endere[çc]|osoite|cím|адрес|διευθ|διεύθ|địa chỉ|عنوان|عناوين|כתובת|כתובות|ที่อยู่|주소|アドレス|地址|网址|網址|位址/iu;

/** Other names for it. Tools for testing or designing pages have fields named so as well. */
const URL_WORD_RE = /\burls?\b|\buri\b|omnibox|\blocation\b/iu;

/**
 * The other half of such a name ("Address **bar**", "**Search** or enter address"). Without it
 * the field is one of a page or a form: "Email address", "Button URL", "Location".
 */
const ADDRESS_FIELD_WORD_RE =
  /\b(?:bar|bara|barra|barre|field)\b|leiste|balk\b|bilah|kolom|omnibox|search|such|zoek|recherch|busca|pesquis|cerca|căut|sök|søk|søg|haku|\bhae\b|hled|szuk|keres|строк|поиск|пошук|αναζήτ|tìm|\baram?a|çubu|بحث|חיפוש|ค้นหา|검색|検索|バー|搜索|搜尋|搜寻|栏|欄|列/iu;

/** How far below the top of a browser window its address field can be, in unscaled pixels. */
const TOOLBAR_DEPTH = 140;

/** Glyphs and stray marks around an address; what is inside it stays. */
const LEADING_MARKS_RE = /^[^\p{L}\p{N}]+/u;
const TRAILING_MARKS_RE = /(?<![^\p{L}\p{N}/=&#%_~-])[^\p{L}\p{N}/=&#%_~-]+$/u;

const ADDRESS_SHAPE_RE =
  /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:\p{L}{2,24}|xn--[a-z0-9-]{2,59})(?::\d{1,5})?(?:[/?#]\S*)?$/iu;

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
  if (!ADDRESS_SHAPE_RE.test(rest)) return null;
  return { text: scheme ? `https://${rest}` : rest, full: scheme !== "" || /[/?]/.test(rest) };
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
 * "Search or type URL"), and may list them before the browser's: the one at the top counts, and
 * where no place is told, only what all of them agree on.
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
  const places = new Set(
    fields
      .filter((field) => depthOf(field, win) === null && isNamed(field))
      .flatMap((field) => placeIn(field) ?? []),
  );
  return places.size === 1 ? ([...places][0] ?? null) : null;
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

/** The border of a window, in unscaled pixels: beyond the screen when it is maximised. */
const WINDOW_BORDER = 12;

/**
 * Where in that strip the address itself starts: not in the last third, which holds buttons, nor
 * below the row of the address. Covered, it cannot be read from the picture.
 */
export function addressArea(win: WindowDetail): ScreenRect {
  const strip = toolbarStrip(win);
  const scale = win.dpiScale ?? 1;
  const border = Math.min(WINDOW_BORDER * scale, strip.width / 4, strip.height / 4);
  return {
    x: strip.x + border,
    y: strip.y + border,
    width: (strip.width * 2) / 3 - border,
    height: Math.min(strip.height, TOOLBAR_DEPTH * scale) - border,
  };
}

/** Tabs, address, bookmarks: an address further down is the page's. */
const TOOLBAR_ROWS = 3;

type Judge = (address: string) => boolean;

/** Part of a tab's or bookmark's title, or of a sentence, unlike the icons around an address. */
const TITLE_WORD_RE = /\p{L}{3,}|\p{Lo}{2,}/u;

interface ToolbarRow {
  addresses: SpottedAddress[];
  /** Reads like the row of the address: icons, then the one address, and no title beside it. */
  isAddressRow: boolean;
}

/** The reader joins icons, the address and buttons into one row, so each word is taken by itself. */
function toolbarRow(read: readonly string[]): ToolbarRow {
  // "Not secure|example.com/a": the mark between the browser's warning and the address.
  const words = read.flatMap((word) => word.split(/[|¦]/)).filter(Boolean);
  const spotted = words.map((word, i) => {
    // "paypal. com/home": the reader puts a gap after a dot now and then.
    const next = words[i + 1];
    return addressIn(word.endsWith(".") && next?.includes("/") ? word + next : word);
  });
  const addresses = spotted.filter((address) => address !== null);
  return {
    addresses,
    isAddressRow:
      addresses.length === 1 &&
      spotted[0] === null &&
      !words.some((word, i) => spotted[i] === null && TITLE_WORD_RE.test(word)),
  };
}

/** The row without the bare names of sites, which any sentence may hold. */
function onlyFull(row: ToolbarRow): ToolbarRow {
  return { ...row, addresses: row.addresses.filter((address) => address.full) };
}

/** The rows of the toolbar among those read at the top of a window. */
function toolbarRows(read: readonly ToolbarRow[]): ToolbarRow[] {
  const rows = read.slice(0, TOOLBAR_ROWS);
  // With a title bar and a menu above the tabs, the address is one row further down.
  const next = read[TOOLBAR_ROWS];
  if (next && !rows.some((row) => row.isAddressRow)) {
    rows.push(next.isAddressRow ? next : onlyFull(next));
  }
  return rows;
}

/**
 * Whether the rows of a toolbar, top to bottom, hold an address that `isExcluded`. The bare name
 * of a site may be the title of a tab or bookmark. It passes as one only beside a row that is
 * plainly the address, and a harmless one: above that row are the tabs, below it the bookmarks.
 * Below the very first row, though, may be the address itself, and the first row a tab's title.
 */
function rowsNameExcluded(rows: readonly ToolbarRow[], isExcluded: Judge): boolean {
  const harmless = rows.findIndex(
    (row) => row.isAddressRow && !row.addresses.some((address) => isExcluded(address.text)),
  );
  return rows.some((row, i) => {
    const maybeTitle = !row.isAddressRow && harmless >= 0 && (i < harmless || harmless > 0);
    return row.addresses.some(
      (address) => (address.full || !maybeTitle) && isExcluded(address.text),
    );
  });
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

/** Whether the text read inside `strip` (the parts of a toolbar on show) names an excluded address. */
export function toolbarNamesExcluded(
  words: readonly SeenWord[],
  strip: readonly ScreenRect[],
  isExcluded: Judge,
): boolean {
  const inStrip = words.flatMap(splitWords).filter((word) => {
    const x = (word.left + word.right) / 2;
    const y = (word.top + word.bottom) / 2;
    return strip.some((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
  });
  const read = groupBoxesIntoLines(inStrip)
    .map((row) => row.map((word) => word.text))
    .filter(isReadable)
    .map(toolbarRow);
  return rowsNameExcluded(toolbarRows(read), isExcluded);
}

/** A word long enough to be part of a sentence, unlike the icons and buttons around an address. */
const PROSE_WORD_RE = /^[\p{Ll}]{5,}$/u;

/**
 * The same for text without positions, as some readers give it: its first lines stand in for the
 * toolbar. A bare site name counts there only outside a sentence.
 */
export function topLinesNameExcluded(text: string, isExcluded: Judge): boolean {
  const read = text
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter(isReadable)
    .map((words) => {
      const row = toolbarRow(words);
      return words.some((word) => PROSE_WORD_RE.test(word)) ? onlyFull(row) : row;
    });
  return rowsNameExcluded(toolbarRows(read), isExcluded);
}

/** Whether any line is an excluded address and nothing else, for when no window is known at all. */
export function anyLineIsExcludedAddress(text: string, isExcluded: Judge): boolean {
  return text.split(/\r?\n/).some((line) => {
    const address = addressIn(line);
    return address !== null && isExcluded(address.text);
  });
}
