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

/** "address" and "URL" as browsers write them in the name of their address field. */
const ADDRESS_WORD_RE =
  /addres|adres|alamat|indirizz|direcci|endere[çc]|osoite|cím|адрес|διευθ|διεύθ|địa chỉ|عنوان|عناوين|כתובת|כתובות|ที่อยู่|주소|アドレス|地址|网址|網址|位址|\burls?\b|\buri\b|omnibox|\blocation\b/iu;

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
const TRAILING_MARKS_RE = /[^\p{L}\p{N}/=&#%_~-]+$/u;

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

function isInToolbar(control: Control, win: WindowDetail): boolean {
  const rect = control.rect;
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  const middle = rect.y + rect.height / 2;
  const top = win.clientY ?? win.y;
  return (
    middle >= win.y &&
    middle <= top + TOOLBAR_DEPTH * (win.dpiScale ?? 1) &&
    rect.x >= win.x &&
    rect.x + rect.width <= win.x + win.width
  );
}

/**
 * The address in a window's address field, or null when there is no such field, or it holds
 * nothing or words being typed. The field is known by its name, or by its place at the top of a
 * browser window. The browser's own bar comes before the page's controls, so of several fields
 * with such a name ("Search or type URL" in an editor) the first is the one that counts.
 */
export function addressFromControls(
  controls: readonly Control[],
  win: WindowDetail,
): string | null {
  const fields = controls.filter((control) => !NOT_A_FIELD_KIND_RE.test(control.kind.trim()));
  const field =
    fields.find((c) => ADDRESS_WORD_RE.test(c.name) && ADDRESS_FIELD_WORD_RE.test(c.name)) ??
    (isBrowserWindow(win)
      ? fields
          .filter((c) => isInToolbar(c, win) && c.value !== undefined && addressIn(c.value) !== null)
          .sort((a, b) => (a.rect?.y ?? 0) - (b.rect?.y ?? 0))[0]
      : undefined);
  const value = field?.value?.replace(LEADING_MARKS_RE, "").trim() ?? "";
  if (!value || /\s/.test(value)) return null;
  return unwrapped(value);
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

/** Tabs, address, bookmarks: an address further down is the page's. */
const TOOLBAR_ROWS = 3;

type Judge = (address: string) => boolean;

/**
 * Whether the rows of a toolbar hold an address that `isExcluded`. The reader joins icons, the
 * address and buttons into one row, so each word is judged by itself. The bare name of a site
 * does not count beside a full address: that is the browser's, the name a tab's or bookmark's.
 */
function rowsNameExcluded(rows: readonly (readonly string[])[], isExcluded: Judge): boolean {
  const found = rows.flatMap((words) =>
    words.flatMap((word, i) => {
      // "paypal. com/home": the reader puts a gap after a dot now and then.
      const next = words[i + 1];
      const joined = word.endsWith(".") && next?.includes("/") ? word + next : word;
      return addressIn(joined) ?? [];
    }),
  );
  const elsewhere = found.some((address) => address.full && !isExcluded(address.text));
  return found.some((address) => (address.full || !elsewhere) && isExcluded(address.text));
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
  read: readonly SeenWord[],
  strip: readonly ScreenRect[],
  isExcluded: Judge,
): boolean {
  const inStrip = read.flatMap(splitWords).filter((word) => {
    const x = (word.left + word.right) / 2;
    const y = (word.top + word.bottom) / 2;
    return strip.some((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
  });
  const rows = groupBoxesIntoLines(inStrip)
    .map((row) => row.map((word) => word.text))
    .filter(isReadable)
    .slice(0, TOOLBAR_ROWS);
  return rowsNameExcluded(rows, isExcluded);
}

/** A word long enough to be part of a sentence, unlike the icons and buttons around an address. */
const PROSE_WORD_RE = /^[\p{Ll}]{5,}$/u;

/**
 * The same for text without positions, as some readers give it: its first lines stand in for the
 * toolbar. A bare site name counts there only outside a sentence.
 */
export function topLinesNameExcluded(text: string, isExcluded: Judge): boolean {
  const rows = text
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter(isReadable)
    .slice(0, TOOLBAR_ROWS + 1)
    .map((words) =>
      words.some((word) => PROSE_WORD_RE.test(word))
        ? words.filter((word) => addressIn(word)?.full)
        : words,
    );
  return rowsNameExcluded(rows, isExcluded);
}

/** Whether any line is an excluded address and nothing else, for when no window is known at all. */
export function anyLineIsExcludedAddress(text: string, isExcluded: Judge): boolean {
  return text.split(/\r?\n/).some((line) => {
    const address = addressIn(line);
    return address !== null && isExcluded(address.text);
  });
}
